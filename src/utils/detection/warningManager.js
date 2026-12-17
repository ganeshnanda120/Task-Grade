import {
  DEVICE_DISPLAY_LABELS,
  SUPPORTED_DEVICE_CLASSES,
  WARNING_EVENT_TYPES,
  WARNING_TEMPLATES
} from './modelRegistry.js';
import { OBSTRUCTION_STATES } from './obstructionAnalyzer.js';
import { HEAD_DIRECTIONS, estimateHorizontalHeadDirection } from './headPoseEstimator.js';
import {
  deduplicateDetections,
  formatBoundingBoxes,
  getDetectionCategory,
  getDetectionConfidence
} from './spatialDeduplication.js';

export const DEFAULT_DETECTION_CONFIG = {
  // Face detection thresholds
  minFaceConfidence: 0.50,
  minSecondaryFaceConfidence: 0.55,
  highFaceConfidence: 0.75,
  faceIouThreshold: 0.35,
  faceContainmentThreshold: 0.55,
  faceCenterDistThreshold: 0.38,
  multiFaceWindowSize: 5,
  multiFaceRequiredHits: 3,

  // Smart device detection thresholds
  minDeviceConfidence: 0.50,
  highDeviceConfidence: 0.65,
  backgroundClassMinConfidence: 0.60,
  deviceIouThreshold: 0.45,
  deviceContainmentThreshold: 0.60,
  windowSize: 4,
  requiredWindowHits: 3,

  // No-person & camera obstruction thresholds
  noPersonHoldMs: 5000,
  obstructionHoldMs: 2500,

  // Abnormal horizontal side-looking threshold (10 seconds continuous)
  sideLookDurationMs: 10000,
  sideLookGraceMs: 400,

  // Warning stability & cooldown
  warningCooldownMs: 4000,

  // Independent scheduling budgets
  faceBaseIntervalMs: 0,
  faceMinIntervalMs: 0,
  faceMaxIntervalMs: 160,
  objectBaseIntervalMs: 65,
  objectMinIntervalMs: 60,
  objectMaxIntervalMs: 400
};

export const createInitialDetectionState = () => ({
  multiFaceWindow: [],
  deviceWindow: [],
  lastObjects: [],
  noFaceSinceMs: null,
  obstructionSinceMs: null,
  lastObstructionState: OBSTRUCTION_STATES.CLEAR,
  sideLookDirection: null,
  sideLookSinceMs: null,
  lastSideLookSeenMs: null,
  lastHeadDirection: HEAD_DIRECTIONS.UNKNOWN,
  lastWarningAtMs: 0,
  lastWarningType: null,
  lastFaceFrameTs: -1,
  lastObjectFrameTs: -1,
  emaFaceMs: 0,
  emaObjectMs: 0
});

const pushWindowHit = (windowArr = [], hit, maxSize = 4) => {
  const next = [...windowArr, hit ? 1 : 0];
  return next.length > maxSize ? next.slice(next.length - maxSize) : next;
};

const countWindowHits = (windowArr = []) =>
  windowArr.reduce((acc, v) => acc + (v ? 1 : 0), 0);

const getDeviceCategoryMinConf = (name, config) =>
  name === 'tv' || name === 'remote' || name === 'laptop'
    ? (config.backgroundClassMinConfidence ?? 0.58)
    : config.minDeviceConfidence;

const isSupportedDeviceCategory = (name) =>
  SUPPORTED_DEVICE_CLASSES.includes(name) || name === 'tablet';

/**
 * Centralized Detection & Warning Manager.
 *
 * Supported warning reasons:
 * 1. CAMERA_COVERED
 * 2. MULTIPLE_FACES_DETECTED
 * 3. SMART_DEVICE_DETECTED
 * 4. ABNORMAL_SIDE_LOOKING
 * 5. NO_PERSON_DETECTED
 *
 * Normal single-person body/hand/posture movement, looking up/down,
 * blinking, short glances, and poor lighting NEVER trigger warnings.
 */
export const evaluateDetectionFrame = ({
  faces = null,
  objects = null,
  obstruction = null,
  cameraReady = true,
  nowMs = Date.now(),
  faceFrameTs = null,
  objectFrameTs = null,
  state = createInitialDetectionState(),
  config = DEFAULT_DETECTION_CONFIG
}) => {
  const nextState = { ...state };

  const isStaleFace =
    faceFrameTs !== null &&
    state.lastFaceFrameTs >= 0 &&
    faceFrameTs < state.lastFaceFrameTs;
  const isStaleObject =
    objectFrameTs !== null &&
    state.lastObjectFrameTs >= 0 &&
    objectFrameTs < state.lastObjectFrameTs;

  const hasNewFaceCycle = Array.isArray(faces) && !isStaleFace;
  const hasNewObjectCycle = Array.isArray(objects) && !isStaleObject;

  if (hasNewFaceCycle && faceFrameTs !== null) {
    nextState.lastFaceFrameTs = faceFrameTs;
  }
  if (hasNewObjectCycle && objectFrameTs !== null) {
    nextState.lastObjectFrameTs = objectFrameTs;
  }

  // 1. Camera Obstruction & Lighting State
  const obsState = obstruction?.state || state.lastObstructionState || OBSTRUCTION_STATES.CLEAR;
  if (obstruction?.state) {
    nextState.lastObstructionState = obstruction.state;
  }

  let confirmedCameraCovered = false;
  if (cameraReady && obsState === OBSTRUCTION_STATES.COVERED) {
    const since = state.obstructionSinceMs ?? nowMs;
    nextState.obstructionSinceMs = since;
    if (nowMs - since >= (config.obstructionHoldMs ?? 2500)) {
      confirmedCameraCovered = true;
    }
  } else {
    nextState.obstructionSinceMs = null;
  }

  const isPoorLighting = obsState === OBSTRUCTION_STATES.POOR_LIGHTING;

  // 2. Face Detection, Multiple Faces, No Person, and Horizontal Side-Looking
  let faceCount = 0;
  let faceScores = [];
  let faceBoxes = [];
  let confirmedMultipleFaces = false;
  let confirmedNoPerson = false;
  let confirmedSideLooking = false;
  let sideLookElapsedMs = 0;

  if (hasNewFaceCycle) {
    const filteredFaces = faces.filter(
      (f) => getDetectionConfidence(f) >= config.minFaceConfidence
    );
    const uniqueFaces = deduplicateDetections(filteredFaces, {
      iouThreshold: config.faceIouThreshold,
      containmentThreshold: config.faceContainmentThreshold,
      centerDistThreshold: config.faceCenterDistThreshold
    });

    const reliableMultiFaces = uniqueFaces.filter(
      (f) => getDetectionConfidence(f) >= (config.minSecondaryFaceConfidence ?? 0.48)
    );
    const highConfFaces = reliableMultiFaces.filter(
      (f) => getDetectionConfidence(f) >= config.highFaceConfidence
    );

    faceCount = uniqueFaces.length;
    faceScores = uniqueFaces.map((f) => Number(getDetectionConfidence(f).toFixed(2)));
    faceBoxes = formatBoundingBoxes(uniqueFaces);

    const winSize = config.multiFaceWindowSize ?? 4;
    const reqHits = config.multiFaceRequiredHits ?? 2;

    if (reliableMultiFaces.length > 1) {
      nextState.multiFaceWindow = pushWindowHit(state.multiFaceWindow, true, winSize);
      if (
        (highConfFaces.length > 1 && countWindowHits(nextState.multiFaceWindow) >= reqHits) ||
        countWindowHits(nextState.multiFaceWindow) >= reqHits
      ) {
        confirmedMultipleFaces = true;
      }
    } else {
      nextState.multiFaceWindow = pushWindowHit(state.multiFaceWindow, false, winSize);
    }

    // No-person detection (only when camera is ready, not covered, and not poor lighting)
    if (
      uniqueFaces.length === 0 &&
      cameraReady &&
      obsState !== OBSTRUCTION_STATES.COVERED &&
      obsState !== OBSTRUCTION_STATES.UNCERTAIN &&
      !isPoorLighting
    ) {
      const noSince = state.noFaceSinceMs ?? nowMs;
      nextState.noFaceSinceMs = noSince;
      if (nowMs - noSince >= (config.noPersonHoldMs ?? 5000)) {
        confirmedNoPerson = true;
      }
    } else {
      nextState.noFaceSinceMs = null;
    }

    // Horizontal side-looking detection (only when exactly 1 face is visible)
    if (uniqueFaces.length === 1) {
      const pose = estimateHorizontalHeadDirection(uniqueFaces[0]);
      nextState.lastHeadDirection = pose.direction;

      if (pose.direction === HEAD_DIRECTIONS.LEFT || pose.direction === HEAD_DIRECTIONS.RIGHT) {
        if (state.sideLookDirection === pose.direction && state.sideLookSinceMs !== null) {
          nextState.sideLookSinceMs = state.sideLookSinceMs;
        } else {
          nextState.sideLookDirection = pose.direction;
          nextState.sideLookSinceMs = nowMs;
        }
        nextState.lastSideLookSeenMs = nowMs;
        sideLookElapsedMs = nowMs - nextState.sideLookSinceMs;
        if (sideLookElapsedMs >= (config.sideLookDurationMs ?? 10000)) {
          confirmedSideLooking = true;
        }
      } else if (pose.direction === HEAD_DIRECTIONS.FORWARD) {
        nextState.sideLookDirection = null;
        nextState.sideLookSinceMs = null;
        nextState.lastSideLookSeenMs = null;
      } else if (
        state.sideLookSinceMs !== null &&
        state.lastSideLookSeenMs !== null &&
        nowMs - state.lastSideLookSeenMs > (config.sideLookGraceMs ?? 400)
      ) {
        nextState.sideLookDirection = null;
        nextState.sideLookSinceMs = null;
        nextState.lastSideLookSeenMs = null;
      }
    } else {
      nextState.lastHeadDirection = HEAD_DIRECTIONS.UNKNOWN;
      nextState.sideLookDirection = null;
      nextState.sideLookSinceMs = null;
      nextState.lastSideLookSeenMs = null;
    }
  }

  // 3. Smart Device Detection
  const activeObjects = hasNewObjectCycle ? objects : (state.lastObjects || []);
  const candidateDevices = activeObjects.filter((det) =>
    det?.categories?.some((c) => {
      const name = String(c?.categoryName || '').toLowerCase().trim();
      return (
        isSupportedDeviceCategory(name) &&
        Number(c?.score || 0) >= getDeviceCategoryMinConf(name, config)
      );
    })
  );
  const detectedDevices = deduplicateDetections(candidateDevices, {
    iouThreshold: config.deviceIouThreshold ?? 0.45,
    containmentThreshold: config.deviceContainmentThreshold ?? 0.60,
    centerDistThreshold: 0.35
  });
  const highConfDevices = detectedDevices.filter((det) =>
    det?.categories?.some((c) => {
      const name = String(c?.categoryName || '').toLowerCase().trim();
      return (
        isSupportedDeviceCategory(name) &&
        Number(c?.score || 0) >=
          Math.max(config.highDeviceConfidence, getDeviceCategoryMinConf(name, config))
      );
    })
  );

  let confirmedSmartDevice = false;
  if (hasNewObjectCycle) {
    nextState.lastObjects = detectedDevices;
    if (detectedDevices.length > 0) {
      nextState.deviceWindow = pushWindowHit(state.deviceWindow, true, config.windowSize);
      if (
        highConfDevices.length > 0 ||
        countWindowHits(nextState.deviceWindow) >= config.requiredWindowHits
      ) {
        confirmedSmartDevice = true;
      }
    } else {
      nextState.deviceWindow = pushWindowHit(state.deviceWindow, false, config.windowSize);
    }
  }

  // 4. Centralized Warning Assembly (sorted by priority)
  const activeWarnings = [];

  if (confirmedCameraCovered) {
    activeWarnings.push({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.CAMERA_COVERED],
      timestamp: nowMs,
      confidence: 1
    });
  }

  if (confirmedMultipleFaces) {
    const maxScore = faceScores.length > 0 ? Math.max(...faceScores) : 0;
    activeWarnings.push({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED],
      timestamp: nowMs,
      confidence: maxScore
    });
  }

  if (confirmedSmartDevice) {
    const topDet = detectedDevices[0];
    const cat = getDetectionCategory(topDet);
    const label = DEVICE_DISPLAY_LABELS[cat] || 'Smart device';
    const score = Number(getDetectionConfidence(topDet).toFixed(2));
    activeWarnings.push({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED],
      reason: `Smart device detected — ${label}.`,
      deviceCategory: label,
      timestamp: nowMs,
      confidence: score
    });
  }

  if (confirmedSideLooking) {
    activeWarnings.push({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING],
      direction: nextState.sideLookDirection,
      elapsedMs: sideLookElapsedMs,
      timestamp: nowMs,
      confidence: 1
    });
  }

  if (confirmedNoPerson) {
    activeWarnings.push({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.NO_PERSON_DETECTED],
      timestamp: nowMs,
      confidence: 1
    });
  }

  activeWarnings.sort((a, b) => a.priority - b.priority);
  const primaryWarning = activeWarnings[0] || null;
  const anyDetected = activeWarnings.length > 0;

  let shouldWarn = false;
  if (!anyDetected) {
    nextState.lastWarningType = null;
  } else if (
    nowMs - (state.lastWarningAtMs || 0) >= config.warningCooldownMs ||
    primaryWarning.eventType !== state.lastWarningType
  ) {
    if (nowMs - (state.lastWarningAtMs || 0) >= 2000 || !state.lastWarningAtMs) {
      shouldWarn = true;
      nextState.lastWarningAtMs = nowMs;
      nextState.lastWarningType = primaryWarning.eventType;
    }
  }

  return {
    nextState,
    faceCount,
    faceScores,
    faceBoxes,
    deviceCount: detectedDevices.length,
    deviceLabels: detectedDevices.map((d) => {
      const top = d?.categories?.[0];
      return `${top?.categoryName || 'device'}:${Number(top?.score || 0).toFixed(2)}`;
    }),
    deviceBoxes: formatBoundingBoxes(detectedDevices),
    obstructionState: obsState,
    headDirection: nextState.lastHeadDirection,
    sideLookElapsedMs,
    confirmedCameraCovered,
    confirmedMultipleFaces,
    confirmedSmartDevice,
    confirmedSideLooking,
    confirmedNoPerson,
    activeWarnings,
    primaryWarning,
    cheatingDetected: confirmedMultipleFaces || confirmedSmartDevice,
    warningSource: primaryWarning ? primaryWarning.eventType : 'NONE',
    shouldWarn
  };
};
