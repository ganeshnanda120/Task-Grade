const FALLBACK_INTERVAL_CONFIG = {
  faceBaseIntervalMs: 0,
  faceMinIntervalMs: 0,
  faceMaxIntervalMs: 160,
  objectBaseIntervalMs: 65,
  objectMinIntervalMs: 60,
  objectMaxIntervalMs: 400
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
  if (inf <= 60) return config.objectBaseIntervalMs;
  return Math.min(
    config.objectMaxIntervalMs,
    Math.max(config.objectMinIntervalMs, Math.round(inf * 1.35))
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
      resizeWidth: Math.min(448, vw),
      resizeHeight: Math.min(336, vh),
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
      resizeWidth: 416,
      resizeHeight: 352,
      scaleLabel: 'zoom_center'
    };
  }
  if (idx === 2) {
    const sw = Math.max(1, Math.round(vw * 0.55));
    const sh = Math.max(1, Math.round(vh * 0.78));
    return {
      sx: 0,
      sy: Math.round(vh * 0.12),
      sw,
      sh,
      resizeWidth: 416,
      resizeHeight: 352,
      scaleLabel: 'tile_left'
    };
  }
  const sx = Math.round(vw * 0.45);
  const sw = Math.max(1, Math.round(vw * 0.55));
  const sh = Math.max(1, Math.round(vh * 0.78));
  return {
    sx,
    sy: Math.round(vh * 0.12),
    sw,
    sh,
    resizeWidth: 416,
    resizeHeight: 352,
    scaleLabel: 'tile_right'
  };
};

/**
 * Overlapping upper-room ROI crops for adaptive long-range face detection.
 */
export const buildAdaptiveFaceCrop = (videoWidth, videoHeight, tileIndex = 0) => {
  const vw = Math.max(1, Number(videoWidth || 640));
  const vh = Math.max(1, Number(videoHeight || 480));
  const idx = Math.abs(Math.floor(Number(tileIndex || 0))) % 3;
  const sy = Math.round(vh * 0.04);
  const sh = Math.max(1, Math.round(vh * 0.65));

  if (idx === 1) {
    return {
      sx: 0,
      sy,
      sw: Math.max(1, Math.round(vw * 0.55)),
      sh,
      resizeWidth: 320,
      resizeHeight: 240,
      scaleLabel: 'face_zoom_left'
    };
  }
  if (idx === 2) {
    return {
      sx: Math.round(vw * 0.45),
      sy,
      sw: Math.max(1, Math.round(vw * 0.55)),
      sh,
      resizeWidth: 320,
      resizeHeight: 240,
      scaleLabel: 'face_zoom_right'
    };
  }
  return {
    sx: Math.round(vw * 0.2),
    sy,
    sw: Math.max(1, Math.round(vw * 0.6)),
    sh,
    resizeWidth: 320,
    resizeHeight: 240,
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
