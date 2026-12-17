import { computeBoxOverlapMetrics } from './spatialDeduplication.js';

const DISPLAY_CATEGORIES = new Set(['cell phone', 'tv', 'laptop', 'tablet']);

/**
 * Multi-signal false-person / photo-on-screen verification pipeline.
 *
 * Prevents a face shown inside a phone, laptop, TV, or monitor display from
 * automatically triggering a MULTIPLE_FACES_DETECTED warning.
 *
 * Signals:
 * 1. Screen/display containment: face box falls inside a detected display device.
 * 2. Face-to-person spatial association: whether an independent 'person' body
 *    supports a secondary face when person-detector output is active.
 * 3. Uncertain state: secondary faces inside displays or unverified without
 *    supporting body evidence are marked suspect/uncertain rather than live.
 */
export const verifyLiveFacesAgainstSpoofs = ({
  confirmedFaceTracks = [],
  visiblePersonTracks = [],
  activeDeviceTracks = []
}) => {
  const displayBoxes = (activeDeviceTracks || [])
    .filter((d) => DISPLAY_CATEGORIES.has(d.category) && d.boundingBox && d.missedFrames === 0)
    .map((d) => ({ trackId: d.trackId, category: d.category, box: d.boundingBox }));

  const visiblePersonsWithBoxes = (visiblePersonTracks || []).filter(
    (p) => p.boundingBox && p.missedFrames === 0
  );

  // Sort highest-confidence / longest-lived face first as the primary student face
  const sortedFaces = [...(confirmedFaceTracks || [])].sort(
    (a, b) => (b.hits || 0) - (a.hits || 0) || (b.confidence || 0) - (a.confidence || 0)
  );

  const verifiedLiveFaces = [];
  const spoofSuspectFaces = [];

  for (let idx = 0; idx < sortedFaces.length; idx += 1) {
    const face = sortedFaces[idx];
    const fBox = face?.boundingBox;

    // 1. Check if this face is inside a detected display device (phone/TV/laptop/tablet)
    const insideDisplay = fBox
      ? displayBoxes.find((disp) => {
          const { containment, iou } = computeBoxOverlapMetrics(fBox, disp.box);
          return containment >= 0.45 || iou >= 0.25;
        })
      : null;

    if (insideDisplay) {
      spoofSuspectFaces.push({
        trackId: face.trackId,
        reason: `inside_${insideDisplay.category}(${insideDisplay.trackId})`
      });
      continue;
    }

    // 2. When <= 1 person body is visible, a secondary face fragment (< 0.68)
    // that is either inside that same single person's box or right next to the
    // primary face (centerDistNorm < 1.2) is a covered/split-face artifact.
    if (idx >= 1 && visiblePersonsWithBoxes.length <= 1 && fBox && (face.confidence || 0) < 0.68) {
      const primaryFaceBox = sortedFaces[0]?.boundingBox;
      const { centerDistNorm } = primaryFaceBox
        ? computeBoxOverlapMetrics(fBox, primaryFaceBox)
        : { centerDistNorm: Infinity };

      let sameSinglePerson = false;
      if (visiblePersonsWithBoxes.length === 1) {
        const singlePersonBox = visiblePersonsWithBoxes[0].boundingBox;
        const { containment: secInPerson } = computeBoxOverlapMetrics(fBox, singlePersonBox);
        const { containment: priInPerson } = primaryFaceBox
          ? computeBoxOverlapMetrics(primaryFaceBox, singlePersonBox)
          : { containment: 0 };
        sameSinglePerson = secInPerson >= 0.30 && priInPerson >= 0.30;
      }

      if (sameSinglePerson || centerDistNorm < 1.35) {
        spoofSuspectFaces.push({
          trackId: face.trackId,
          reason: 'covered_or_split_single_face'
        });
        continue;
      }
    }

    verifiedLiveFaces.push(face);
  }

  return {
    verifiedLiveFaces,
    spoofSuspectFaces,
    liveFaceCount: verifiedLiveFaces.length,
    spoofSuspectCount: spoofSuspectFaces.length
  };
};
