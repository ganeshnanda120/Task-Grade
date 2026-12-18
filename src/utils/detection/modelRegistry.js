/**
 * Verified On-Device Detection Models & Class Registry
 *
 * Platform Note:
 * - Google ML Kit provides official standalone SDKs for Android/iOS/Flutter, NOT React Web.
 * - For this React 19 + Vite 8 web application, Google's MediaPipe Tasks Vision
 *   (FaceDetector + ObjectDetector) is used as the official on-device web alternative,
 *   keeping detection interfaces consistent with ML Kit.
 *
 * Models:
 * 1. Face & Keypoint Detection: MediaPipe FaceDetector
 *    - Primary: blaze_face_full_range (float16, ~229 KB, Apache-2.0, 192x192 input, ~5m range)
 *    - Fallback: blaze_face_short_range (float16, ~229 KB, Apache-2.0, 128x128 input, <=2m range)
 *    - Outputs: boundingBox, confidence score, and 6 facial keypoints (eyes, nose, mouth, ears)
 *      used for horizontal head-pose estimation without an extra model.
 *    - Backends: WebGL GPU (with warmup probe) or WASM XNNPACK CPU.
 *
 * 2. Smart Device Object Detection: MediaPipe ObjectDetector (COCO 80-class)
 *    - Primary: efficientdet_lite0 (int8, ~4.6 MB, Apache-2.0, 320x320 input, XNNPACK CPU)
 *    - Fallback: efficientdet_lite0 (fp16) / efficientdet_lite2 (int8)
 *    - Verified COCO Smart Device Labels:
 *      - 'cell phone' (COCO ID 77) -> Mobile phone
 *      - 'laptop' (COCO ID 73) -> Laptop
 *      - 'tv' (COCO ID 72) -> TV / Monitor
 *      - 'remote' (COCO ID 75) -> Remote
 *
 * Known Model Limitations:
 * - Standard COCO-80 (EfficientDet-Lite0 / Lite2) does NOT include a dedicated 'tablet' class.
 *   Tablets may be classified as 'tv', 'laptop', or 'cell phone', or missed.
 * - 4-6 metre detection distance depends on webcam resolution, lens sharpness, and lighting;
 *   guaranteed accuracy at 4-6m is not claimed without live camera testing.
 */

export const MEDIAPIPE_WASM_ROOT =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm';

export const MODEL_URLS = {
  FACE_FULL_RANGE:
    'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_full_range/float16/1/blaze_face_full_range.tflite',
  FACE_SHORT_RANGE:
    'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
  OBJECT_LITE0_INT8:
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite',
  OBJECT_LITE0_FP16:
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite',
  OBJECT_LITE2_INT8:
    'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/int8/1/efficientdet_lite2.tflite',
  IMAGE_EMBEDDER_SMALL:
    'https://storage.googleapis.com/mediapipe-models/image_embedder/mobilenet_v3_small/float32/1/mobilenet_v3_small.tflite',
  CUSTOM_PHONE_TFLITE:
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_CUSTOM_PHONE_MODEL_URL) || ''
};

export const SUPPORTED_DEVICE_CLASSES = ['cell phone', 'laptop', 'tv', 'remote'];

export const CHEATING_DEVICE_CLASSES = ['cell phone', 'tablet', 'laptop', 'tv'];

// Include 'person' in the single EfficientDet-Lite0 inference pass so independent
// human-body tracking runs without loading a second object-detection model.
export const OBJECT_DETECTOR_ALLOWLIST = [...SUPPORTED_DEVICE_CLASSES, 'person'];

/**
 * Normalizes raw COCO class names without ever cross-mapping one physical
 * class to another (e.g. 'remote' stays 'remote', never 'cell phone').
 */
export const normalizeObjectClass = (rawClass) => {
  const normalized = String(rawClass || '').toLowerCase().trim();
  if (!normalized) return 'unknown';
  return normalized;
};

export const isCheatingDeviceClass = (normalizedClass) =>
  CHEATING_DEVICE_CLASSES.includes(normalizeObjectClass(normalizedClass));

export const DEVICE_DISPLAY_LABELS = {
  'cell phone': 'Mobile phone',
  tablet: 'Tablet',
  laptop: 'Laptop',
  tv: 'TV / Screen',
  remote: 'Remote'
};

export const CAMERA_MONITORING_STATES = {
  CLEAR: 'CLEAR',
  NO_PERSON_DETECTED: 'NO_PERSON_DETECTED',
  FACE_OBSTRUCTED: 'FACE_OBSTRUCTED',
  FACE_NOT_VISIBLE: 'FACE_NOT_VISIBLE',
  CAMERA_OBSTRUCTED: 'CAMERA_OBSTRUCTED',
  CAMERA_UNAVAILABLE: 'CAMERA_UNAVAILABLE'
};

export const WARNING_EVENT_TYPES = {
  CAMERA_COVERED: 'CAMERA_COVERED',
  PARTICIPANT_CHANGED: 'PARTICIPANT_CHANGED',
  MULTIPLE_FACES_DETECTED: 'MULTIPLE_FACES_DETECTED',
  SMART_DEVICE_DETECTED: 'SMART_DEVICE_DETECTED',
  FACE_COVERED: 'FACE_COVERED',
  ABNORMAL_SIDE_LOOKING: 'ABNORMAL_SIDE_LOOKING',
  NO_PERSON_DETECTED: 'NO_PERSON_DETECTED',
  POOR_LIGHTING: 'POOR_LIGHTING',
  CAMERA_UNAVAILABLE: 'CAMERA_UNAVAILABLE',
  MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE'
};

export const WARNING_PRIORITIES = {
  [WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE]: 1,
  [WARNING_EVENT_TYPES.MODEL_UNAVAILABLE]: 2,
  [WARNING_EVENT_TYPES.CAMERA_COVERED]: 3,
  [WARNING_EVENT_TYPES.PARTICIPANT_CHANGED]: 4,
  [WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED]: 5,
  [WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED]: 6,
  [WARNING_EVENT_TYPES.FACE_COVERED]: 7,
  [WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING]: 8,
  [WARNING_EVENT_TYPES.NO_PERSON_DETECTED]: 9,
  [WARNING_EVENT_TYPES.POOR_LIGHTING]: 10
};

export const NON_CHEATING_WARNING_TYPES = new Set([
  WARNING_EVENT_TYPES.CAMERA_COVERED,
  WARNING_EVENT_TYPES.FACE_COVERED,
  WARNING_EVENT_TYPES.NO_PERSON_DETECTED,
  WARNING_EVENT_TYPES.POOR_LIGHTING,
  WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE,
  WARNING_EVENT_TYPES.MODEL_UNAVAILABLE
]);

export const WARNING_TEMPLATES = {
  [WARNING_EVENT_TYPES.PARTICIPANT_CHANGED]: {
    eventType: WARNING_EVENT_TYPES.PARTICIPANT_CHANGED,
    title: 'PARTICIPANT CHANGED',
    reason: 'The person in front of the camera does not match the registered participant.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.PARTICIPANT_CHANGED]
  },
  [WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED]: {
    eventType: WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED,
    title: 'CHEATING DETECTED',
    reason: 'Multiple faces detected.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED]
  },
  [WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED]: {
    eventType: WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED,
    title: 'CHEATING DETECTED',
    reason: 'Smart device detected.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED]
  },
  [WARNING_EVENT_TYPES.NO_PERSON_DETECTED]: {
    eventType: WARNING_EVENT_TYPES.NO_PERSON_DETECTED,
    title: 'NO PERSON DETECTED',
    reason: 'No person detected in front of the camera.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.NO_PERSON_DETECTED]
  },
  [WARNING_EVENT_TYPES.CAMERA_COVERED]: {
    eventType: WARNING_EVENT_TYPES.CAMERA_COVERED,
    title: 'CAMERA WARNING',
    reason: 'Camera appears to be covered.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.CAMERA_COVERED]
  },
  [WARNING_EVENT_TYPES.FACE_COVERED]: {
    eventType: WARNING_EVENT_TYPES.FACE_COVERED,
    title: 'FACE OBSTRUCTED',
    reason: 'Face is covered.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.FACE_COVERED]
  },
  [WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING]: {
    eventType: WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING,
    title: 'ABNORMAL BEHAVIOUR',
    reason: 'Look properly.',
    message: 'Abnormal behaviour detected: Look properly.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING]
  },
  [WARNING_EVENT_TYPES.POOR_LIGHTING]: {
    eventType: WARNING_EVENT_TYPES.POOR_LIGHTING,
    title: 'LIGHTING WARNING',
    reason: 'Poor lighting detected.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.POOR_LIGHTING]
  },
  [WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE]: {
    eventType: WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE,
    title: 'CAMERA UNAVAILABLE',
    reason: 'Camera is unavailable.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE]
  },
  [WARNING_EVENT_TYPES.MODEL_UNAVAILABLE]: {
    eventType: WARNING_EVENT_TYPES.MODEL_UNAVAILABLE,
    title: 'MONITOR UNAVAILABLE',
    reason: 'Detection model is unavailable.',
    priority: WARNING_PRIORITIES[WARNING_EVENT_TYPES.MODEL_UNAVAILABLE]
  }
};

export const DETECTION_LIMITATIONS = [
  'Google ML Kit does not offer an official React Web SDK; MediaPipe Tasks Vision (FaceDetector + ObjectDetector) is used on Web under Apache-2.0.',
  'Standard COCO-80 EfficientDet-Lite models do not include a dedicated "tablet" class; tablets may be detected as "tv", "laptop", or "cell phone", or missed.',
  'COCO-80 pretrained weights have limited coverage of plain rear phone backs, camera modules without visible screens, and thin side-profile orientations.',
  '4-6 metre detection range depends on camera resolution, lens quality, and lighting.'
];
