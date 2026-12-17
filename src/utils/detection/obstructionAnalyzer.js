export const OBSTRUCTION_STATES = {
  CLEAR: 'CLEAR',
  COVERED: 'COVERED',
  PARTIALLY_COVERED: 'PARTIALLY_COVERED',
  POOR_LIGHTING: 'POOR_LIGHTING',
  BLURRY: 'BLURRY',
  UNCERTAIN: 'UNCERTAIN'
};

export const DEFAULT_OBSTRUCTION_CONFIG = {
  maxCoveredVariance: 18,
  maxCoveredEdgeEnergy: 2.2,
  poorLightingMaxMean: 28,
  uncertainMaxVariance: 28,
  uncertainMaxEdgeEnergy: 3.2,
  minSharpnessEdgeEnergy: 3.0,
  partialFlatTileRatio: 0.72
};

/**
 * Pure local image analyzer for camera obstruction vs poor lighting vs clear scene.
 * Operates on a small downsampled RGBA pixel buffer (e.g. 64x48) in memory only.
 */
export const analyzeFrameObstruction = (
  rgbaPixels,
  width,
  height,
  config = DEFAULT_OBSTRUCTION_CONFIG
) => {
  if (!rgbaPixels || !width || !height || rgbaPixels.length < width * height * 4) {
    return {
      state: OBSTRUCTION_STATES.UNCERTAIN,
      meanBrightness: 0,
      brightnessVariance: 0,
      edgeEnergy: 0
    };
  }

  const totalPixels = width * height;
  const luma = new Float32Array(totalPixels);
  let sum = 0;

  for (let i = 0, p = 0; i < totalPixels; i += 1, p += 4) {
    // Rec. 601 luminance
    const y = 0.299 * rgbaPixels[p] + 0.587 * rgbaPixels[p + 1] + 0.114 * rgbaPixels[p + 2];
    luma[i] = y;
    sum += y;
  }

  const meanBrightness = sum / totalPixels;

  let varSum = 0;
  let edgeSum = 0;
  let edgeCount = 0;

  for (let row = 0; row < height; row += 1) {
    const rowOffset = row * width;
    for (let col = 0; col < width; col += 1) {
      const idx = rowOffset + col;
      const diffMean = luma[idx] - meanBrightness;
      varSum += diffMean * diffMean;

      if (col + 1 < width) {
        edgeSum += Math.abs(luma[idx] - luma[idx + 1]);
        edgeCount += 1;
      }
      if (row + 1 < height) {
        edgeSum += Math.abs(luma[idx] - luma[idx + width]);
        edgeCount += 1;
      }
    }
  }

  const brightnessVariance = varSum / totalPixels;
  const edgeEnergy = edgeCount > 0 ? edgeSum / edgeCount : 0;

  // Check 4x4 spatial tiles for partial obstruction (flat covered region + textured region)
  const gridCols = 4;
  const gridRows = 4;
  const tileW = Math.max(1, Math.floor(width / gridCols));
  const tileH = Math.max(1, Math.floor(height / gridRows));
  let flatTiles = 0;
  let totalTiles = 0;

  for (let gy = 0; gy < gridRows; gy += 1) {
    for (let gx = 0; gx < gridCols; gx += 1) {
      const startX = gx * tileW;
      const startY = gy * tileH;
      let tSum = 0;
      let tCount = 0;
      for (let y = startY; y < Math.min(height, startY + tileH); y += 1) {
        const ro = y * width;
        for (let x = startX; x < Math.min(width, startX + tileW); x += 1) {
          tSum += luma[ro + x];
          tCount += 1;
        }
      }
      if (tCount === 0) continue;
      const tMean = tSum / tCount;
      let tVar = 0;
      for (let y = startY; y < Math.min(height, startY + tileH); y += 1) {
        const ro = y * width;
        for (let x = startX; x < Math.min(width, startX + tileW); x += 1) {
          const d = luma[ro + x] - tMean;
          tVar += d * d;
        }
      }
      if (tVar / tCount < config.maxCoveredVariance) {
        flatTiles += 1;
      }
      totalTiles += 1;
    }
  }

  const flatTileRatio = totalTiles > 0 ? flatTiles / totalTiles : 0;

  let state = OBSTRUCTION_STATES.CLEAR;
  if (
    brightnessVariance < config.maxCoveredVariance &&
    edgeEnergy < config.maxCoveredEdgeEnergy
  ) {
    // Uniform flat frame (dark hand/finger/tape or uniform bright paper over lens)
    state = OBSTRUCTION_STATES.COVERED;
  } else if (meanBrightness < config.poorLightingMaxMean) {
    // Dim/dark room that still retains scene edges/texture
    state = OBSTRUCTION_STATES.POOR_LIGHTING;
  } else if (flatTileRatio >= (config.partialFlatTileRatio ?? 0.75)) {
    state = OBSTRUCTION_STATES.PARTIALLY_COVERED;
  } else if (
    brightnessVariance < config.uncertainMaxVariance &&
    edgeEnergy < config.uncertainMaxEdgeEnergy
  ) {
    state = OBSTRUCTION_STATES.UNCERTAIN;
  }

  const isBlurry =
    state === OBSTRUCTION_STATES.CLEAR &&
    edgeEnergy < (config.minSharpnessEdgeEnergy ?? 3.0);

  return {
    state,
    isBlurry,
    flatTileRatio: Number(flatTileRatio.toFixed(2)),
    meanBrightness: Number(meanBrightness.toFixed(1)),
    brightnessVariance: Number(brightnessVariance.toFixed(1)),
    edgeEnergy: Number(edgeEnergy.toFixed(2))
  };
};
