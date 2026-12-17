import {
  computeBoxOverlapMetrics,
  deduplicateDetections,
  getDetectionConfidence
} from './spatialDeduplication.js';

export const FACE_TRACK_STATES = {
  CANDIDATE: 'CANDIDATE',
  CONFIRMED: 'CONFIRMED',
  PARTIALLY_VISIBLE: 'PARTIALLY_VISIBLE',
  TEMPORARILY_OCCLUDED: 'TEMPORARILY_OCCLUDED',
  TEMPORARILY_MISSING: 'TEMPORARILY_MISSING',
  LOST: 'LOST'
};

export const isConfirmedFaceState = (state) =>
  state === FACE_TRACK_STATES.CONFIRMED ||
  state === FACE_TRACK_STATES.PARTIALLY_VISIBLE;

export const isOccludedFaceState = (state) =>
  state === FACE_TRACK_STATES.TEMPORARILY_OCCLUDED ||
  state === FACE_TRACK_STATES.TEMPORARILY_MISSING;

export const DEFAULT_FACE_TRACKER_CONFIG = {
  minCandidateConfidence: 0.36,
  minConfirmConfidence: 0.50,
  minPartialConfirmConfidence: 0.42,
  strongFaceConfidence: 0.68,
  confirmDurationMs: 450,
  fastConfirmDurationMs: 180,
  confirmMinHits: 2,
  lowConfConfirmHits: 4,
  lowConfConfirmDurationMs: 800,
  candidateTtlMs: 450,
  confirmedMissingTtlMs: 1200,
  iouThreshold: 0.25,
  containmentThreshold: 0.45,
  centerDistThreshold: 0.55
};

const toSimpleBox = (box) =>
  box
    ? {
        originX: Number(box.originX || 0),
        originY: Number(box.originY || 0),
        width: Number(box.width || 0),
        height: Number(box.height || 0)
      }
    : null;

const formatShortBox = (box) =>
  box
    ? {
        x: Math.round(box.originX || 0),
        y: Math.round(box.originY || 0),
        w: Math.round(box.width || 0),
        h: Math.round(box.height || 0)
      }
    : null;

/**
 * Checks if a face bounding box is likely a partial / edge-cropped face
 * (e.g. half-visible face entering from left/right edge or low-angle crop).
 */
const isPartialFaceDetection = (det, frameWidth = 640, frameHeight = 480) => {
  const b = det?.boundingBox;
  if (!b) return false;
  const x1 = Number(b.originX || 0);
  const y1 = Number(b.originY || 0);
  const w = Number(b.width || 0);
  const h = Number(b.height || 0);
  const x2 = x1 + w;
  const y2 = y1 + h;
  const touchesEdge =
    x1 <= 8 || y1 <= 8 || x2 >= frameWidth - 8 || y2 >= frameHeight - 8;
  const score = getDetectionConfidence(det);
  return touchesEdge || score < 0.55;
};

const isPlausibleFaceBox = (det, frameWidth = 640, frameHeight = 480) => {
  const b = det?.boundingBox;
  if (!b) return true;
  const w = Number(b.width || 0);
  const h = Number(b.height || 0);
  if (w <= 0 || h <= 0) return false;
  const minDim = Math.max(14, Math.round(Math.min(frameWidth, frameHeight) * 0.035));
  if (w < minDim || h < minDim) return false;
  const aspect = w / h;
  return aspect >= 0.2 && aspect <= 4.0;
};

/**
 * 6-state time-based IoU Face Tracker:
 *   CANDIDATE -> CONFIRMED / PARTIALLY_VISIBLE -> TEMPORARILY_OCCLUDED / TEMPORARILY_MISSING -> LOST
 *
 * - Supports partial/edge-visible faces (>= 0.36) without requiring full oval or all landmarks.
 * - Deduplicates overlapping boxes of the same physical face.
 * - Strictly separates currently visible tracks from occluded/missing holding tracks so
 *   stale tracks never inflate uniqueFaceCount or confirmedFaceCount.
 */
export const updateFaceTracks = ({
  tracks = [],
  nextFaceSeq = 1,
  rawFaces = [],
  nowMs = Date.now(),
  frameWidth = 640,
  frameHeight = 480,
  config = DEFAULT_FACE_TRACKER_CONFIG
}) => {
  const minCandConf = config.minCandidateConfidence ?? 0.36;
  const rejectedFaces = [];
  const filtered = [];

  for (const f of rawFaces || []) {
    const conf = getDetectionConfidence(f);
    if (conf < minCandConf) {
      rejectedFaces.push({
        confidence: Number(conf.toFixed(2)),
        box: formatShortBox(f?.boundingBox),
        reason: `low_confidence(${conf.toFixed(2)}<${minCandConf})`
      });
      continue;
    }
    if (!isPlausibleFaceBox(f, frameWidth, frameHeight)) {
      rejectedFaces.push({
        confidence: Number(conf.toFixed(2)),
        box: formatShortBox(f?.boundingBox),
        reason: 'implausible_box'
      });
      continue;
    }
    filtered.push(f);
  }

  const uniqueDetections = deduplicateDetections(filtered, {
    iouThreshold: 0.35,
    containmentThreshold: 0.55,
    centerDistThreshold: 0.35
  });

  if (uniqueDetections.length < filtered.length) {
    rejectedFaces.push({
      confidence: null,
      box: null,
      reason: `dedup_merged(${filtered.length - uniqueDetections.length})`
    });
  }

  const matchedIdx = new Set();
  const updatedTracks = [];

  // 1. Associate detections with existing tracks
  for (const track of tracks) {
    let bestIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < uniqueDetections.length; i += 1) {
      if (matchedIdx.has(i)) continue;
      const cand = uniqueDetections[i];
      const candBox = cand?.boundingBox;

      if (!track.boundingBox || !candBox) {
        bestIdx = i;
        break;
      }

      const { iou, containment, centerDistNorm } = computeBoxOverlapMetrics(
        track.boundingBox,
        candBox
      );
      const isMatch =
        iou >= (config.iouThreshold ?? 0.25) ||
        containment >= (config.containmentThreshold ?? 0.45) ||
        centerDistNorm < (config.centerDistThreshold ?? 0.55);

      if (isMatch) {
        const matchScore = iou + (1 - Math.min(1, centerDistNorm));
        if (matchScore > bestScore) {
          bestScore = matchScore;
          bestIdx = i;
        }
      }
    }

    if (bestIdx !== -1) {
      matchedIdx.add(bestIdx);
      const det = uniqueDetections[bestIdx];
      const conf = Number(getDetectionConfidence(det).toFixed(2));
      const smoothedConf = Number((track.smoothedConfidence * 0.4 + conf * 0.6).toFixed(2));
      const hits = track.hits + 1;
      const ageMs = nowMs - track.firstSeenMs;
      const partial = isPartialFaceDetection(det, frameWidth, frameHeight);

      const wasConfirmedOrHeld =
        isConfirmedFaceState(track.state) || isOccludedFaceState(track.state);
      const minConfirmConf = partial
        ? (config.minPartialConfirmConfidence ?? 0.42)
        : (config.minConfirmConfidence ?? 0.50);
      const meetsFastConfirm =
        conf >= (config.strongFaceConfidence ?? 0.68) &&
        hits >= (config.confirmMinHits ?? 2) &&
        ageMs >= (config.fastConfirmDurationMs ?? 180);
      const meetsTimeConfirm =
        smoothedConf >= minConfirmConf &&
        hits >= (config.confirmMinHits ?? 2) &&
        ageMs >= (config.confirmDurationMs ?? 450);
      const meetsPersistentLowConf =
        hits >= (config.lowConfConfirmHits ?? 4) &&
        ageMs >= (config.lowConfConfirmDurationMs ?? 800);

      let nextTrackState = FACE_TRACK_STATES.CANDIDATE;
      if (wasConfirmedOrHeld || meetsFastConfirm || meetsTimeConfirm || meetsPersistentLowConf) {
        nextTrackState = partial
          ? FACE_TRACK_STATES.PARTIALLY_VISIBLE
          : FACE_TRACK_STATES.CONFIRMED;
      }

      updatedTracks.push({
        ...track,
        state: nextTrackState,
        confidence: conf,
        smoothedConfidence: smoothedConf,
        peakConfidence: Math.max(track.peakConfidence || 0, conf),
        boundingBox: toSimpleBox(det?.boundingBox) || track.boundingBox,
        shortBox: formatShortBox(det?.boundingBox) || track.shortBox,
        keypoints: det?.keypoints || track.keypoints,
        isPartial: partial,
        hits,
        missedFrames: 0,
        ageMs,
        expirationCountdownMs: 0,
        lastSeenMs: nowMs,
        confirmationDurationMs: ageMs
      });
    } else {
      const missingMs = nowMs - (track.lastSeenMs || nowMs);
      const wasConfirmedOrHeld =
        isConfirmedFaceState(track.state) || isOccludedFaceState(track.state);
      const otherVisibleFaceExists = uniqueDetections.length > 0;
      const confirmedTtl = config.confirmedMissingTtlMs ?? 1200;
      const candidateTtl = config.candidateTtlMs ?? 450;

      if (wasConfirmedOrHeld && missingMs <= confirmedTtl) {
        updatedTracks.push({
          ...track,
          state: otherVisibleFaceExists
            ? FACE_TRACK_STATES.TEMPORARILY_OCCLUDED
            : FACE_TRACK_STATES.TEMPORARILY_MISSING,
          ageMs: nowMs - (track.firstSeenMs || nowMs),
          expirationCountdownMs: Math.max(0, Math.round(confirmedTtl - missingMs)),
          missedFrames: (track.missedFrames || 0) + 1
        });
      } else if (!wasConfirmedOrHeld && missingMs <= candidateTtl) {
        updatedTracks.push({
          ...track,
          ageMs: nowMs - (track.firstSeenMs || nowMs),
          expirationCountdownMs: Math.max(0, Math.round(candidateTtl - missingMs)),
          missedFrames: (track.missedFrames || 0) + 1
        });
      }
      // Otherwise track transitions to LOST and is removed
    }
  }

  // 2. Create new CANDIDATE tracks for unmatched detections
  let seq = nextFaceSeq;
  for (let i = 0; i < uniqueDetections.length; i += 1) {
    if (matchedIdx.has(i)) continue;
    const det = uniqueDetections[i];
    const conf = Number(getDetectionConfidence(det).toFixed(2));
    const partial = isPartialFaceDetection(det, frameWidth, frameHeight);
    updatedTracks.push({
      trackId: `face_${seq++}`,
      state: FACE_TRACK_STATES.CANDIDATE,
      confidence: conf,
      smoothedConfidence: conf,
      peakConfidence: conf,
      boundingBox: toSimpleBox(det?.boundingBox),
      shortBox: formatShortBox(det?.boundingBox),
      keypoints: det?.keypoints || null,
      isPartial: partial,
      hits: 1,
      missedFrames: 0,
      ageMs: 0,
      expirationCountdownMs: 0,
      firstSeenMs: nowMs,
      lastSeenMs: nowMs,
      confirmationDurationMs: 0
    });
  }

  const visibleTracks = updatedTracks.filter((t) => t.missedFrames === 0);
  const occludedTracks = updatedTracks.filter((t) => t.missedFrames > 0);
  const confirmedTracks = visibleTracks.filter((t) => isConfirmedFaceState(t.state));
  const candidateTracks = visibleTracks.filter(
    (t) => t.state === FACE_TRACK_STATES.CANDIDATE
  );

  return {
    tracks: updatedTracks,
    visibleTracks,
    occludedTracks,
    confirmedTracks,
    candidateTracks,
    rejectedFaces,
    rawFaceCount: (rawFaces || []).length,
    validFaceCount: uniqueDetections.length,
    uniqueFaceCount: visibleTracks.length,
    confirmedFaceCount: confirmedTracks.length,
    candidateFaceCount: candidateTracks.length,
    occludedFaceCount: occludedTracks.length,
    hasPartialCandidate: candidateTracks.some((t) => t.isPartial) || confirmedTracks.some((t) => t.isPartial),
    nextFaceSeq: seq
  };
};
