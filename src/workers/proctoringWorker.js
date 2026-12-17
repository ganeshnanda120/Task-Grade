import { FilesetResolver, ObjectDetector } from '@mediapipe/tasks-vision';
import {
  MEDIAPIPE_WASM_ROOT,
  MODEL_URLS,
  OBJECT_DETECTOR_ALLOWLIST
} from '../utils/detection/modelRegistry.js';

let objectDetector = null;
let customPhoneDetector = null;
let initialized = false;
let initializingPromise = null;
let lastWorkerTs = 0;
let scratchCanvas = null;
let scratchCtx = null;
let preferImageData = false;

const nextWorkerTs = () => {
  const now = Math.round(performance.now());
  lastWorkerTs = now > lastWorkerTs ? now : lastWorkerTs + 1;
  return lastWorkerTs;
};

const bitmapToImageData = (bitmap) => {
  if (typeof OffscreenCanvas === 'undefined') return null;
  if (!scratchCanvas) {
    scratchCanvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  } else if (scratchCanvas.width !== bitmap.width || scratchCanvas.height !== bitmap.height) {
    scratchCanvas.width = bitmap.width;
    scratchCanvas.height = bitmap.height;
  }
  if (!scratchCtx) return null;
  scratchCtx.drawImage(bitmap, 0, 0);
  return scratchCtx.getImageData(0, 0, bitmap.width, bitmap.height);
};

async function initObjectDetector(config = {}) {
  if (initialized && objectDetector) return;
  if (initializingPromise) return initializingPromise;

  const minScore = Number(config.minScore ?? 0.40);

  initializingPromise = (async () => {
    const t0 = performance.now();
    // Second argument `true` selects vision_wasm_module_internal.js (ES module)
    // required inside { type: 'module' } Web Workers so globalThis.ModuleFactory is set.
    const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT, true);

    let lastErr = null;
    for (const [url, delegate, name] of [
      [MODEL_URLS.OBJECT_LITE0_INT8, 'CPU', 'efficientdet_lite0_int8'],
      [MODEL_URLS.OBJECT_LITE0_FP16, 'CPU', 'efficientdet_lite0_fp16'],
      [MODEL_URLS.OBJECT_LITE2_INT8, 'CPU', 'efficientdet_lite2_int8']
    ]) {
      try {
        objectDetector = await ObjectDetector.createFromOptions(vision, {
          baseOptions: { modelAssetPath: url, delegate },
          runningMode: 'VIDEO',
          scoreThreshold: minScore,
          maxResults: 8,
          categoryAllowlist: OBJECT_DETECTOR_ALLOWLIST
        });
        initialized = true;
        if (MODEL_URLS.CUSTOM_PHONE_TFLITE) {
          try {
            customPhoneDetector = await ObjectDetector.createFromOptions(vision, {
              baseOptions: { modelAssetPath: MODEL_URLS.CUSTOM_PHONE_TFLITE, delegate },
              runningMode: 'VIDEO',
              scoreThreshold: minScore,
              maxResults: 6
            });
          } catch {
            customPhoneDetector = null;
          }
        }
        self.postMessage({
          type: 'ready',
          initTimeMs: Math.round(performance.now() - t0),
          delegate,
          model: customPhoneDetector ? `${name}+custom_phone` : name
        });
        return;
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('ObjectDetector failed to initialize in worker');
  })().catch((err) => {
    initializingPromise = null;
    self.postMessage({ type: 'error', message: err?.message || 'Worker init failed' });
  });

  return initializingPromise;
}

self.onmessage = async (event) => {
  const { type, bitmap, config, ts, crop } = event.data || {};

  if (type === 'init') {
    await initObjectDetector(config);
    return;
  }

  if (type === 'frame' && bitmap) {
    try {
      if (!initialized) {
        await initObjectDetector(config);
      }
      const t0 = performance.now();
      let res;
      let customDetections = [];
      const workerTs = nextWorkerTs();
      try {
        if (preferImageData) {
          const imageData = bitmapToImageData(bitmap);
          res = imageData
            ? objectDetector.detectForVideo(imageData, workerTs)
            : objectDetector.detectForVideo(bitmap, workerTs);
          if (customPhoneDetector) {
            try {
              const customRes = imageData
                ? customPhoneDetector.detectForVideo(imageData, workerTs)
                : customPhoneDetector.detectForVideo(bitmap, workerTs);
              customDetections = (customRes?.detections || []).map((d) => ({
                ...d,
                detectorSource: 'custom_phone'
              }));
            } catch {
              // Isolate custom phone detector errors from primary COCO detector
            }
          }
        } else {
          try {
            res = objectDetector.detectForVideo(bitmap, workerTs);
            if (customPhoneDetector) {
              try {
                const customRes = customPhoneDetector.detectForVideo(bitmap, workerTs);
                customDetections = (customRes?.detections || []).map((d) => ({
                  ...d,
                  detectorSource: 'custom_phone'
                }));
              } catch {
                // Isolate custom phone detector errors from primary COCO detector
              }
            }
          } catch {
            preferImageData = true;
            const imageData = bitmapToImageData(bitmap);
            if (!imageData) throw new Error('ImageData fallback unavailable');
            res = objectDetector.detectForVideo(imageData, workerTs);
            if (customPhoneDetector) {
              try {
                const customRes = customPhoneDetector.detectForVideo(imageData, workerTs);
                customDetections = (customRes?.detections || []).map((d) => ({
                  ...d,
                  detectorSource: 'custom_phone'
                }));
              } catch {
                // Isolate custom phone detector errors from primary COCO detector
              }
            }
          }
        }
      } finally {
        bitmap.close();
      }
      const primaryDetections = (res?.detections || []).map((d) => ({
        ...d,
        detectorSource: 'coco_efficientdet'
      }));
      const mergedDetections = [...primaryDetections, ...customDetections];
      self.postMessage({
        type: 'result',
        objectDetections: mergedDetections,
        objectMs: performance.now() - t0,
        ts,
        crop
      });
    } catch (err) {
      self.postMessage({
        type: 'frame_error',
        ts,
        message: err?.message || 'Worker frame detection error'
      });
    }
  }
};
