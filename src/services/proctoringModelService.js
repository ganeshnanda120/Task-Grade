import { FilesetResolver, FaceDetector, ObjectDetector, ImageEmbedder } from '@mediapipe/tasks-vision';
import {
  MEDIAPIPE_WASM_ROOT,
  MODEL_URLS,
  OBJECT_DETECTOR_ALLOWLIST
} from '../utils/detection/modelRegistry.js';
import { DEFAULT_DETECTION_CONFIG } from '../utils/detection/warningManager.js';

let cachedVisionPromise = null;
let cachedFacePromise = null;
let cachedObjectPromise = null;
let cachedEmbedderPromise = null;

const getVisionResolver = async () => {
  if (!cachedVisionPromise) {
    cachedVisionPromise = FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT).catch((err) => {
      cachedVisionPromise = null;
      throw err;
    });
  }
  return cachedVisionPromise;
};

const withVisionModuleFallback = async (createFn) => {
  const vision = await getVisionResolver();
  try {
    return await createFn(vision);
  } catch (err) {
    if (String(err?.message || '').includes('ModuleFactory')) {
      const moduleVision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT, true);
      return await createFn(moduleVision);
    }
    throw err;
  }
};

/**
 * Loads and caches singleton FaceDetector (BlazeFace Full-Range with Short-Range fallback).
 * Benchmarks WebGL GPU delegate on a 480x270 probe; switches to CPU XNNPACK if GPU is slow.
 */
export const createFaceDetectorSingleton = async () => {
  if (cachedFacePromise) return cachedFacePromise;
  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();

  cachedFacePromise = (async () => {
    const makeDetector = async (delegate, runningMode = 'VIDEO') =>
      withVisionModuleFallback(async (vision) => {
        const minDetConf =
          DEFAULT_DETECTION_CONFIG.minFaceCandidateConfidence ??
          DEFAULT_DETECTION_CONFIG.minFaceConfidence;
        try {
          const det = await FaceDetector.createFromOptions(vision, {
            baseOptions: { modelAssetPath: MODEL_URLS.FACE_FULL_RANGE, delegate },
            runningMode,
            minDetectionConfidence: minDetConf,
            minSuppressionThreshold: 0.3
          });
          return { det, modelName: 'blaze_face_full_range' };
        } catch {
          const det = await FaceDetector.createFromOptions(vision, {
            baseOptions: { modelAssetPath: MODEL_URLS.FACE_SHORT_RANGE, delegate },
            runningMode,
            minDetectionConfidence: minDetConf,
            minSuppressionThreshold: 0.3
          });
          return { det, modelName: 'blaze_face_short_range' };
        }
      });

    const createTileDetector = async (delegate) => {
      try {
        const tileRes = await makeDetector(delegate, 'IMAGE');
        return tileRes.det;
      } catch {
        return null;
      }
    };

    try {
      const gpuRes = await makeDetector('GPU', 'VIDEO');
      if (typeof OffscreenCanvas !== 'undefined') {
        const probe = new OffscreenCanvas(480, 270);
        probe.getContext('2d')?.fillRect(0, 0, 480, 270);
        const t0 = performance.now();
        gpuRes.det.detectForVideo(probe, Math.round(t0) + 1);
        const warmupMs = performance.now() - t0;
        if (warmupMs > 16) {
          try {
            const cpuRes = await makeDetector('CPU', 'VIDEO');
            const tileFaceDetector = await createTileDetector('CPU');
            gpuRes.det.close();
            const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
            return {
              faceDetector: cpuRes.det,
              tileFaceDetector,
              faceModelName: cpuRes.modelName,
              delegate: 'CPU',
              initTimeMs: Math.round(endMs - startMs)
            };
          } catch {
            // Keep GPU detector if CPU fallback fails
          }
        }
      }
      const tileFaceDetector = await createTileDetector('GPU');
      const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        faceDetector: gpuRes.det,
        tileFaceDetector,
        faceModelName: gpuRes.modelName,
        delegate: 'GPU',
        initTimeMs: Math.round(endMs - startMs)
      };
    } catch {
      const cpuRes = await makeDetector('CPU', 'VIDEO');
      const tileFaceDetector = await createTileDetector('CPU');
      const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        faceDetector: cpuRes.det,
        tileFaceDetector,
        faceModelName: cpuRes.modelName,
        delegate: 'CPU',
        initTimeMs: Math.round(endMs - startMs)
      };
    }
  })().catch((err) => {
    cachedFacePromise = null;
    throw err;
  });

  return cachedFacePromise;
};

/**
 * Main-thread fallback ObjectDetector (INT8 XNNPACK) for person + smart device detection
 * when Web Worker is unavailable.
 */
export const createObjectDetectorFallback = async () => {
  if (cachedObjectPromise) return cachedObjectPromise;
  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();

  cachedObjectPromise = (async () => {
    const minScore = DEFAULT_DETECTION_CONFIG.minDeviceKeepConfidence ?? 0.36;
    for (const [url, name] of [
      [MODEL_URLS.OBJECT_LITE0_INT8, 'efficientdet_lite0_int8'],
      [MODEL_URLS.OBJECT_LITE0_FP16, 'efficientdet_lite0_fp16'],
      [MODEL_URLS.OBJECT_LITE2_INT8, 'efficientdet_lite2_int8']
    ]) {
      try {
        const det = await withVisionModuleFallback((vision) =>
          ObjectDetector.createFromOptions(vision, {
            baseOptions: { modelAssetPath: url, delegate: 'CPU' },
            runningMode: 'VIDEO',
            scoreThreshold: minScore,
            maxResults: 8,
            categoryAllowlist: OBJECT_DETECTOR_ALLOWLIST
          })
        );
        const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        return {
          objectDetector: det,
          objectModelName: name,
          delegate: 'CPU',
          initTimeMs: Math.round(endMs - startMs)
        };
      } catch {
        // Try next model
      }
    }
    throw new Error('ObjectDetector fallback failed to initialize');
  })().catch((err) => {
    cachedObjectPromise = null;
    throw err;
  });

  return cachedObjectPromise;
};

/**
 * Loads and caches singleton MediaPipe ImageEmbedder (MobileNet-V3-Small, Apache-2.0)
 * for local in-memory participant face-embedding comparison.
 */
export const createFaceEmbedderSingleton = async () => {
  if (cachedEmbedderPromise) return cachedEmbedderPromise;
  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();

  cachedEmbedderPromise = (async () => {
    const embedder = await withVisionModuleFallback((vision) =>
      ImageEmbedder.createFromOptions(vision, {
        baseOptions: { modelAssetPath: MODEL_URLS.IMAGE_EMBEDDER_SMALL, delegate: 'CPU' },
        runningMode: 'IMAGE',
        l2Normalize: true
      })
    );
    const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      faceEmbedder: embedder,
      embedderModelName: 'mobilenet_v3_small_embedder',
      initTimeMs: Math.round(endMs - startMs)
    };
  })().catch((err) => {
    cachedEmbedderPromise = null;
    throw err;
  });

  return cachedEmbedderPromise;
};
