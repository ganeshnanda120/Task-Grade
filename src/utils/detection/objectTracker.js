import {
  DEVICE_DISPLAY_LABELS,
  SUPPORTED_DEVICE_CLASSES,
  isCheatingDeviceClass,
  normalizeObjectClass
} from './modelRegistry.js';
import {
  computeBoxOverlapMetrics,
  deduplicateDetections,
  getDetectionCategory,
  getDetectionConfidence
} from './spatialDeduplication.js';

export const DEFAULT_TRACKER_CONFIG = {
  minEntryConfidence: 0.50,
  backgroundEntryConfidence: 0.60,
  minKeepConfidence: 0.36,
  highDeviceConfidence: 0.65,
  confirmHitsRequired: 3,
  maxMissedFrames: 4,
  trackTtlMs: 1200,
  matchIouThreshold: 0.15,
  matchCenterDistThreshold: 0.85
};

const isSupportedDeviceCategory = (name) =>
  SUPPORTED_DEVICE_CLASSES.includes(name) || name === 'tablet';

const getEntryMinConf = (category, config) =>
  category === 'tv' || category === 'remote' || category === 'laptop'
    ? (config.backgroundEntryConfidence ?? 0.60)
    : (config.minEntryConfidence ?? 0.50);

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

const CUSTOM_PHONE_LABELS = new Set([
  'cell phone',
  'phone',
  'mobile_phone',
  'mobile phone',
  'smartphone',
  'phone_front',
  'phone_back',
  'phone_side'
]);

const getRawClassInfo = (det) => {
  const catObj = Array.isArray(det?.categories) && det.categories.length > 0 ? det.categories[0] : null;
  const rawClass = String(det?.rawClass || catObj?.categoryName || 'unknown');
  const rawClassIndex = typeof catObj?.index === 'number' ? catObj.index : null;
  let normalizedClass = normalizeObjectClass(catObj?.categoryName || rawClass);
  // Only map explicit custom-phone-detector labels; never map COCO 'remote' or 'book'.
  if (det?.detectorSource === 'custom_phone' && CUSTOM_PHONE_LABELS.has(normalizedClass)) {
    normalizedClass = 'cell phone';
  }
  const rawConfidence = Number(getDetectionConfidence(det).toFixed(2));
  return { rawClass, rawClassIndex, normalizedClass, rawConfidence };
};

/**
 * Multi-frame IoU + center-distance object tracker with entry/continuation hysteresis.
 *
 * - Entry requires >= minEntryConfidence (0.50 for phones, 0.60 for tv/remote/laptop)
 *   so weak noise (e.g. 0.43) never starts a track.
 * - Strictly preserves the model's actual class (e.g. 'remote' never becomes 'cell phone').
 * - Once tracked, moderate confidence fluctuations (>= 0.36) and brief missed frames
 *   (up to 4 frames / 1200ms) keep the track alive while the device remains visible.
 */
export const updateObjectTracks = ({
  tracks = [],
  nextTrackSeq = 1,
  rawObjects = [],
  nowMs = Date.now(),
  config = DEFAULT_TRACKER_CONFIG
}) => {
  const minKeepConf = config.minKeepConfidence ?? 0.36;
  const rejectedObjects = [];
  const keepPool = [];

  for (const det of rawObjects || []) {
    const info = getRawClassInfo(det);
    if (info.normalizedClass === 'person') {
      continue;
    }
    if (!isSupportedDeviceCategory(info.normalizedClass)) {
      rejectedObjects.push({ ...info, reason: 'unsupported_class' });
      continue;
    }
    if (info.rawConfidence < minKeepConf) {
      rejectedObjects.push({
        ...info,
        reason: `low_confidence(${info.rawConfidence}<${minKeepConf})`
      });
      continue;
    }
    keepPool.push(
      info.normalizedClass !== normalizeObjectClass(info.rawClass)
        ? {
            ...det,
            rawClass: info.rawClass,
            categories: [
              {
                ...(det.categories?.[0] || {}),
                categoryName: info.normalizedClass
              }
            ]
          }
        : det
    );
  }

  const candidates = deduplicateDetections(keepPool, {
    iouThreshold: 0.45,
    containmentThreshold: 0.60,
    centerDistThreshold: 0.35
  });

  if (candidates.length < keepPool.length) {
    rejectedObjects.push({
      rawClass: null,
      rawClassIndex: null,
      normalizedClass: null,
      rawConfidence: null,
      reason: `dedup_merged(${keepPool.length - candidates.length})`
    });
  }

  const matchedCandidateIndices = new Set();
  const updatedTracks = [];

  // 1. Match existing tracks against new detections (hysteresis keeps active tracks stable)
  for (const track of tracks) {
    let bestIdx = -1;
    let bestScore = -1;

    for (let i = 0; i < candidates.length; i += 1) {
      if (matchedCandidateIndices.has(i)) continue;
      const cand = candidates[i];
      const candCat = getDetectionCategory(cand);
      if (candCat !== track.category) continue;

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
        iou >= (config.matchIouThreshold ?? 0.15) ||
        containment >= 0.40 ||
        centerDistNorm < (config.matchCenterDistThreshold ?? 0.85);

      if (isMatch) {
        const matchScore = iou + (1 - Math.min(1, centerDistNorm));
        if (matchScore > bestScore) {
          bestScore = matchScore;
          bestIdx = i;
        }
      }
    }

    if (bestIdx !== -1) {
      matchedCandidateIndices.add(bestIdx);
      const det = candidates[bestIdx];
      const info = getRawClassInfo(det);
      const conf = info.rawConfidence;
      const consecutiveHits = track.consecutiveHits + 1;
      const peakConfidence = Math.max(track.peakConfidence || 0, conf);
      const confirmed =
        track.confirmed ||
        peakConfidence >= (config.highDeviceConfidence ?? 0.65) ||
        consecutiveHits >= (config.confirmHitsRequired ?? 3);

      updatedTracks.push({
        ...track,
        rawClass: info.rawClass,
        rawClassIndex: info.rawClassIndex,
        normalizedClass: info.normalizedClass,
        isCheatingDevice: isCheatingDeviceClass(track.category),
        confidence: conf,
        peakConfidence,
        boundingBox: toSimpleBox(det?.boundingBox) || track.boundingBox,
        shortBox: formatShortBox(det?.boundingBox) || track.shortBox,
        consecutiveHits,
        missedFrames: 0,
        lastSeenMs: nowMs,
        confirmed,
        stability: confirmed ? 'confirmed' : 'tracking'
      });
    } else {
      const missedFrames = (track.missedFrames || 0) + 1;
      const ageSinceSeen = nowMs - (track.lastSeenMs || nowMs);
      if (
        missedFrames <= (config.maxMissedFrames ?? 4) &&
        ageSinceSeen <= (config.trackTtlMs ?? 1200)
      ) {
        updatedTracks.push({
          ...track,
          missedFrames,
          stability: track.confirmed ? 'holding' : 'tracking'
        });
      }
    }
  }

  // 2. Start new tracks ONLY for detections meeting the stricter entry threshold
  let seq = nextTrackSeq;
  for (let i = 0; i < candidates.length; i += 1) {
    if (matchedCandidateIndices.has(i)) continue;
    const det = candidates[i];
    const info = getRawClassInfo(det);
    const cat = info.normalizedClass;
    const conf = info.rawConfidence;
    const entryMin = getEntryMinConf(cat, config);
    if (conf < entryMin) {
      rejectedObjects.push({
        ...info,
        reason: `below_entry_threshold(${conf}<${entryMin})`
      });
      continue;
    }

    const confirmed = conf >= (config.highDeviceConfidence ?? 0.65);
    const trackId = `dev_${seq++}`;
    updatedTracks.push({
      trackId,
      category: cat,
      rawClass: info.rawClass,
      rawClassIndex: info.rawClassIndex,
      normalizedClass: cat,
      displayLabel: DEVICE_DISPLAY_LABELS[cat] || 'Smart device',
      isCheatingDevice: isCheatingDeviceClass(cat),
      confidence: conf,
      peakConfidence: conf,
      boundingBox: toSimpleBox(det?.boundingBox),
      shortBox: formatShortBox(det?.boundingBox),
      consecutiveHits: 1,
      missedFrames: 0,
      firstSeenMs: nowMs,
      lastSeenMs: nowMs,
      confirmed,
      stability: confirmed ? 'confirmed' : 'tracking'
    });
  }

  return {
    tracks: updatedTracks,
    rejectedObjects,
    nextTrackSeq: seq
  };
};
