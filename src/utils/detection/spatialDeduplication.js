export const getDetectionConfidence = (detection) => {
  if (!detection) return 0;
  if (Array.isArray(detection.categories) && detection.categories.length > 0) {
    return Number(detection.categories[0]?.score ?? 0);
  }
  return 1;
};

export const getDetectionCategory = (detection) => {
  if (!detection || !Array.isArray(detection.categories) || detection.categories.length === 0) {
    return '';
  }
  return String(detection.categories[0]?.categoryName || '').toLowerCase().trim();
};

export const computeBoxOverlapMetrics = (a, b) => {
  if (!a || !b) return { iou: 0, containment: 0, centerDistNorm: Infinity };
  const ax1 = Number(a.originX ?? 0);
  const ay1 = Number(a.originY ?? 0);
  const aw = Math.max(0, Number(a.width ?? 0));
  const ah = Math.max(0, Number(a.height ?? 0));
  const ax2 = ax1 + aw;
  const ay2 = ay1 + ah;

  const bx1 = Number(b.originX ?? 0);
  const by1 = Number(b.originY ?? 0);
  const bw = Math.max(0, Number(b.width ?? 0));
  const bh = Math.max(0, Number(b.height ?? 0));
  const bx2 = bx1 + bw;
  const by2 = by1 + bh;

  const ix1 = Math.max(ax1, bx1);
  const iy1 = Math.max(ay1, by1);
  const ix2 = Math.min(ax2, bx2);
  const iy2 = Math.min(ay2, by2);

  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;

  const areaA = aw * ah;
  const areaB = bw * bh;
  const union = areaA + areaB - inter;
  const minArea = Math.min(areaA, areaB);

  const acx = ax1 + aw / 2;
  const acy = ay1 + ah / 2;
  const bcx = bx1 + bw / 2;
  const bcy = by1 + bh / 2;
  const maxDim = Math.max(aw, ah, bw, bh, 1);
  const centerDistNorm = Math.hypot(acx - bcx, acy - bcy) / maxDim;

  return {
    iou: union > 0 ? inter / union : 0,
    containment: minArea > 0 ? inter / minArea : 0,
    centerDistNorm
  };
};

/**
 * Non-maximum suppression / deduplication for face, person, or device bounding boxes.
 * Sorts highest-confidence first and merges overlapping or contained boxes.
 */
export const deduplicateDetections = (
  detections = [],
  {
    iouThreshold = 0.35,
    containmentThreshold = 0.55,
    centerDistThreshold = 0.38
  } = {}
) => {
  const sorted = [...detections].sort(
    (a, b) => getDetectionConfidence(b) - getDetectionConfidence(a)
  );
  const kept = [];

  for (const candidate of sorted) {
    const box = candidate?.boundingBox;
    if (!box) {
      kept.push(candidate);
      continue;
    }
    const overlapsExisting = kept.some((existing) => {
      if (!existing?.boundingBox) return false;
      const { iou, containment, centerDistNorm } = computeBoxOverlapMetrics(
        existing.boundingBox,
        box
      );
      return (
        iou >= iouThreshold ||
        containment >= containmentThreshold ||
        (centerDistNorm < centerDistThreshold && (iou > 0.02 || containment > 0.1))
      );
    });
    if (!overlapsExisting) {
      kept.push(candidate);
    }
  }

  return kept;
};
