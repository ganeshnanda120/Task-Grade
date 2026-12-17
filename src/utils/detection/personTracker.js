import {
  computeBoxOverlapMetrics,
  deduplicateDetections,
  getDetectionCategory,
  getDetectionConfidence
} from './spatialDeduplication.js';

export const PERSON_TRACK_STATES = {
  CANDIDATE: 'CANDIDATE',
  CONFIRMED: 'CONFIRMED',
  PARTIALLY_VISIBLE: 'PARTIALLY_VISIBLE',
  TEMPORARILY_OCCLUDED: 'TEMPORARILY_OCCLUDED',
  LOST: 'LOST'
};

export const DEFAULT_PERSON_TRACKER_CONFIG = {
  minConfidence: 0.42,
  confirmDurationMs: 400,
  confirmMinHits: 2,
  candidateTtlMs: 500,
  occludedTtlMs: 1200,
  iouThreshold: 0.2,
  centerDistThreshold: 0.65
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

const isConfirmedPersonState = (state) =>
  state === PERSON_TRACK_STATES.CONFIRMED ||
  state === PERSON_TRACK_STATES.PARTIALLY_VISIBLE;

/**
 * Independent human-body tracker consuming COCO 'person' detections.
 * Separates currently visible people from temporarily occluded holding tracks.
 */
export const updatePersonTracks = ({
  tracks = [],
  nextPersonSeq = 1,
  rawObjects = [],
  nowMs = Date.now(),
  frameWidth = 640,
  frameHeight = 480,
  config = DEFAULT_PERSON_TRACKER_CONFIG
}) => {
  const minConf = config.minConfidence ?? 0.42;
  const rawPersons = (rawObjects || []).filter(
    (d) => getDetectionCategory(d) === 'person' && getDetectionConfidence(d) >= minConf
  );

  const uniquePersons = deduplicateDetections(rawPersons, {
    iouThreshold: 0.4,
    containmentThreshold: 0.65,
    centerDistThreshold: 0.35
  });

  const matchedIdx = new Set();
  const updatedTracks = [];

  for (const track of tracks) {
    let bestIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < uniquePersons.length; i += 1) {
      if (matchedIdx.has(i)) continue;
      const candBox = uniquePersons[i]?.boundingBox;
      if (!track.boundingBox || !candBox) {
        bestIdx = i;
        break;
      }
      const { iou, containment, centerDistNorm } = computeBoxOverlapMetrics(
        track.boundingBox,
        candBox
      );
      if (
        iou >= (config.iouThreshold ?? 0.2) ||
        containment >= 0.45 ||
        centerDistNorm < (config.centerDistThreshold ?? 0.65)
      ) {
        const score = iou + (1 - Math.min(1, centerDistNorm));
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
    }

    if (bestIdx !== -1) {
      matchedIdx.add(bestIdx);
      const det = uniquePersons[bestIdx];
      const conf = Number(getDetectionConfidence(det).toFixed(2));
      const hits = track.hits + 1;
      const ageMs = nowMs - track.firstSeenMs;
      const b = det?.boundingBox;
      const isPartial =
        Boolean(b) &&
        (b.originX <= 8 ||
          b.originY <= 8 ||
          b.originX + b.width >= frameWidth - 8 ||
          b.originY + b.height >= frameHeight - 8);

      const wasConfirmed =
        isConfirmedPersonState(track.state) ||
        track.state === PERSON_TRACK_STATES.TEMPORARILY_OCCLUDED;
      const meetsConfirm =
        hits >= (config.confirmMinHits ?? 2) &&
        ageMs >= (config.confirmDurationMs ?? 400);

      let nextState = PERSON_TRACK_STATES.CANDIDATE;
      if (wasConfirmed || meetsConfirm) {
        nextState = isPartial
          ? PERSON_TRACK_STATES.PARTIALLY_VISIBLE
          : PERSON_TRACK_STATES.CONFIRMED;
      }

      updatedTracks.push({
        ...track,
        state: nextState,
        confidence: conf,
        boundingBox: toSimpleBox(b) || track.boundingBox,
        shortBox: formatShortBox(b) || track.shortBox,
        isPartial,
        hits,
        missedFrames: 0,
        ageMs,
        expirationCountdownMs: 0,
        lastSeenMs: nowMs
      });
    } else {
      const missingMs = nowMs - (track.lastSeenMs || nowMs);
      const wasConfirmed =
        isConfirmedPersonState(track.state) ||
        track.state === PERSON_TRACK_STATES.TEMPORARILY_OCCLUDED;
      const occludedTtl = config.occludedTtlMs ?? 1200;
      const candidateTtl = config.candidateTtlMs ?? 500;

      if (wasConfirmed && missingMs <= occludedTtl) {
        updatedTracks.push({
          ...track,
          state: PERSON_TRACK_STATES.TEMPORARILY_OCCLUDED,
          ageMs: nowMs - (track.firstSeenMs || nowMs),
          expirationCountdownMs: Math.max(0, Math.round(occludedTtl - missingMs)),
          missedFrames: (track.missedFrames || 0) + 1
        });
      } else if (!wasConfirmed && missingMs <= candidateTtl) {
        updatedTracks.push({
          ...track,
          ageMs: nowMs - (track.firstSeenMs || nowMs),
          expirationCountdownMs: Math.max(0, Math.round(candidateTtl - missingMs)),
          missedFrames: (track.missedFrames || 0) + 1
        });
      }
    }
  }

  let seq = nextPersonSeq;
  for (let i = 0; i < uniquePersons.length; i += 1) {
    if (matchedIdx.has(i)) continue;
    const det = uniquePersons[i];
    const conf = Number(getDetectionConfidence(det).toFixed(2));
    const b = det?.boundingBox;
    const isPartial =
      Boolean(b) &&
      (b.originX <= 8 ||
        b.originY <= 8 ||
        b.originX + b.width >= frameWidth - 8 ||
        b.originY + b.height >= frameHeight - 8);

    updatedTracks.push({
      trackId: `person_${seq++}`,
      state: PERSON_TRACK_STATES.CANDIDATE,
      confidence: conf,
      boundingBox: toSimpleBox(b),
      shortBox: formatShortBox(b),
      isPartial,
      hits: 1,
      missedFrames: 0,
      ageMs: 0,
      expirationCountdownMs: 0,
      firstSeenMs: nowMs,
      lastSeenMs: nowMs
    });
  }

  const visiblePersons = updatedTracks.filter((t) => t.missedFrames === 0);
  const confirmedPersons = visiblePersons.filter((t) => isConfirmedPersonState(t.state));

  return {
    tracks: updatedTracks,
    visiblePersons,
    confirmedPersons,
    rawPersonCount: rawPersons.length,
    uniquePersonCount: visiblePersons.length,
    confirmedPersonCount: confirmedPersons.length,
    nextPersonSeq: seq
  };
};
