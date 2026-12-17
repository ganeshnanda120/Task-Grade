const FALLBACK_INTERVAL_CONFIG = {
  faceBaseIntervalMs: 0,
  faceMinIntervalMs: 0,
  faceMaxIntervalMs: 160,
  objectBaseIntervalMs: 0,
  objectMinIntervalMs: 0,
  objectMaxIntervalMs: 100
};

export const computeFaceIntervalMs = (emaFaceMs, config = FALLBACK_INTERVAL_CONFIG) => {
  const inf = Math.max(0, Number(emaFaceMs || 0));
  if (inf <= 28) return config.faceBaseIntervalMs;
  return Math.min(
    config.faceMaxIntervalMs,
    Math.max(config.faceMinIntervalMs, Math.round(inf * 1.5))
  );
};

export const computeObjectIntervalMs = (emaObjectMs, config = FALLBACK_INTERVAL_CONFIG) => {
  const inf = Math.max(0, Number(emaObjectMs || 0));
  // Single-flight gating already prevents overlapping requests; avoid adding
  // artificial post-inference sleep when inference itself takes >= 45ms.
  if (inf >= 45) return config.objectMinIntervalMs ?? 0;
  return Math.min(
    config.objectMaxIntervalMs ?? 100,
    Math.max(config.objectBaseIntervalMs ?? 0, Math.round(45 - inf))
  );
};

export const computeP95 = (samples = []) => {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return Math.round(sorted[idx]);
};

/**
 * Multi-scale overlapping crop regions for adaptive person & smart-device detection:
 * - 0 ('full'): Full frame catches close and edge-of-frame devices/people.
 * - 1 ('zoom_center'): 50% center ROI (~2.0x zoom) enlarges small phones.
 * - 2 ('tile_left'): Overlapping left desk/hand ROI.
 * - 3 ('tile_right'): Overlapping right desk/hand ROI.
 */
export const buildMultiScaleObjectCrop = (videoWidth, videoHeight, cycleOrZoom = 0) => {
  const vw = Math.max(1, Number(videoWidth || 640));
  const vh = Math.max(1, Number(videoHeight || 480));
  const idx =
    typeof cycleOrZoom === 'boolean'
      ? (cycleOrZoom ? 1 : 0)
      : Math.abs(Math.floor(Number(cycleOrZoom || 0))) % 4;

  if (idx === 0) {
    return {
      sx: 0,
      sy: 0,
      sw: vw,
      sh: vh,
      resizeWidth: Math.min(320, vw),
      resizeHeight: Math.min(240, vh),
      scaleLabel: 'full'
    };
  }
  if (idx === 1) {
    const sx = Math.round(vw * 0.25);
    const sy = Math.round(vh * 0.2);
    const sw = Math.max(1, Math.round(vw * 0.5));
    const sh = Math.max(1, Math.round(vh * 0.6));
    return {
      sx,
      sy,
      sw,
      sh,
      resizeWidth: 320,
      resizeHeight: 270,
      scaleLabel: 'zoom_center'
    };
  }
  if (idx === 2) {
    const sw = Math.max(1, Math.round(vw * 0.55));
    return {
      sx: 0,
      sy: 0,
      sw,
      sh: vh,
      resizeWidth: 320,
      resizeHeight: 270,
      scaleLabel: 'tile_left'
    };
  }
  const sx = Math.round(vw * 0.45);
  const sw = Math.max(1, Math.round(vw * 0.55));
  return {
    sx,
    sy: 0,
    sw,
    sh: vh,
    resizeWidth: 320,
    resizeHeight: 270,
    scaleLabel: 'tile_right'
  };
};

/**
 * Overlapping full-height & center ROI crops for adaptive long-range & corner face detection.
 */
export const buildAdaptiveFaceCrop = (videoWidth, videoHeight, tileIndex = 0) => {
  const vw = Math.max(1, Number(videoWidth || 640));
  const vh = Math.max(1, Number(videoHeight || 480));
  const idx = Math.abs(Math.floor(Number(tileIndex || 0))) % 3;

  if (idx === 1) {
    return {
      sx: 0,
      sy: 0,
      sw: Math.max(1, Math.round(vw * 0.58)),
      sh: vh,
      resizeWidth: 384,
      resizeHeight: 288,
      scaleLabel: 'face_zoom_left'
    };
  }
  if (idx === 2) {
    const sw = Math.max(1, Math.round(vw * 0.58));
    return {
      sx: Math.max(0, vw - sw),
      sy: 0,
      sw,
      sh: vh,
      resizeWidth: 384,
      resizeHeight: 288,
      scaleLabel: 'face_zoom_right'
    };
  }
  return {
    sx: Math.round(vw * 0.2),
    sy: 0,
    sw: Math.max(1, Math.round(vw * 0.6)),
    sh: Math.max(1, Math.round(vh * 0.85)),
    resizeWidth: 384,
    resizeHeight: 288,
    scaleLabel: 'face_zoom'
  };
};

/**
 * Maps detections from a cropped/resized canvas back into full-frame pixel coordinates.
 */
export const mapCropDetectionsToFrame = (detections = [], crop) => {
  if (!Array.isArray(detections) || !crop) return [];
  const scaleX = crop.sw / Math.max(1, crop.resizeWidth);
  const scaleY = crop.sh / Math.max(1, crop.resizeHeight);
  return detections.map((det) => {
    const box = det?.boundingBox;
    if (!box) return det;
    return {
      ...det,
      boundingBox: {
        ...box,
        originX: crop.sx + Number(box.originX || 0) * scaleX,
        originY: crop.sy + Number(box.originY || 0) * scaleY,
        width: Number(box.width || 0) * scaleX,
        height: Number(box.height || 0) * scaleY
      }
    };
  });
};
