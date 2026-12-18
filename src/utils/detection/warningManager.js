import {
  CAMERA_MONITORING_STATES,
  WARNING_EVENT_TYPES,
  WARNING_TEMPLATES
} from './modelRegistry.js';
import { OBSTRUCTION_STATES } from './obstructionAnalyzer.js';
import { HEAD_DIRECTIONS, estimateHorizontalHeadDirection } from './headPoseEstimator.js';
import { FACE_TRACK_STATES, isConfirmedFaceState, updateFaceTracks } from './faceTracker.js';
import { updateObjectTracks } from './objectTracker.js';
import { PERSON_TRACK_STATES, updatePersonTracks } from './personTracker.js';
import { verifyLiveFacesAgainstSpoofs } from './spoofVerifier.js';
import { IDENTITY_STATES } from './identityVerifier.js';

export const DEFAULT_DETECTION_CONFIG = {
  // Face detection & tracking thresholds (supports partial/edge faces >= 0.36)
  minFaceCandidateConfidence: 0.36,
  minFaceConfidence: 0.36,
  strongFaceConfidence: 0.68,
  faceConfirmDurationMs: 350,
  faceFastConfirmDurationMs: 120,
  faceConfirmMinHits: 2,
  faceCandidateTtlMs: 450,
  faceConfirmedMissingTtlMs: 1200,
  faceIouThreshold: 0.25,
  faceContainmentThreshold: 0.45,
  faceCenterDistThreshold: 0.55,
  multiFaceClearHoldMs: 1500,

  // Smart device detection & tracking thresholds
  minDeviceConfidence: 0.50,
  minDeviceEntryConfidence: 0.50,
  backgroundEntryConfidence: 0.60,
  minDeviceKeepConfidence: 0.36,
  highDeviceConfidence: 0.65,
  backgroundClassMinConfidence: 0.60,
  confirmHitsRequired: 3,
  maxMissedFrames: 4,
  trackTtlMs: 1200,
  matchIouThreshold: 0.15,
  matchCenterDistThreshold: 0.85,

  // No-person, face-covered & camera obstruction thresholds
  noPersonHoldMs: 5000,
  faceCoveredHoldMs: 1200,
  obstructionHoldMs: 2000,

  // Abnormal horizontal side-looking threshold (7 seconds continuous)
  sideLookDurationMs: 7000,
  sideLookGraceMs: 400,

  // Episode clear hold, popup visibility & repeating reminder interval
  warningClearHoldMs: 1000,
  popupDurationMs: 2000,
  reminderAfterDismissMs: null,
  warningReminderIntervalMs: 6000,

  // Independent scheduling budgets
  faceBaseIntervalMs: 0,
  faceMinIntervalMs: 0,
  faceMaxIntervalMs: 160,
  objectBaseIntervalMs: 0,
  objectMinIntervalMs: 0,
  objectMaxIntervalMs: 100
};

export const createInitialDetectionState = () => ({
  faceTracks: [],
  nextFaceSeq: 1,
  lastFaceDetectedAtMs: null,
  rawFaceCount: 0,
  validFaceCount: 0,
  uniqueFaceCount: 0,
  candidateFaceCount: 0,
  confirmedFaceCount: 0,
  occludedFaceCount: 0,
  rejectedFaces: [],
  spoofSuspectFaces: [],
  personTracks: [],
  nextPersonSeq: 1,
  rawPersonCount: 0,
  uniquePersonCount: 0,
  confirmedPersonCount: 0,
  hasPartialCandidate: false,
  multiFaceStartedAtMs: null,
  deviceTracks: [],
  rejectedObjects: [],
  nextTrackSeq: 1,
  staleInferenceCount: 0,
  lastDeviceDetectedAtMs: null,
  noFaceSinceMs: null,
  faceCoveredSinceMs: null,
  lastFaceCoveredEvidenceMs: null,
  obstructionSinceMs: null,
  lastObstructionState: OBSTRUCTION_STATES.CLEAR,
  sideLookDirection: null,
  sideLookSinceMs: null,
  lastSideLookSeenMs: null,
  lastHeadDirection: HEAD_DIRECTIONS.UNKNOWN,
  warningEpisodes: {},
  nextEventSeq: 1,
  lastFaceFrameTs: -1,
  lastObjectFrameTs: -1,
  emaFaceMs: 0,
  emaObjectMs: 0
});

const updateEpisodeState = (
  episodes = {},
  eventType,
  isActive,
  nowMs,
  clearHoldMs,
  reminderIntervalMs,
  nextEventSeqRef,
  popupDurationMs = 2000
) => {
  const prev = episodes[eventType] || {
    active: false,
    eventId: null,
    status: 'IDLE',
    startedAtMs: null,
    lastActiveAtMs: null,
    lastNotifiedAtMs: null,
    clearedSinceMs: null
  };

  if (isActive) {
    if (!prev.active) {
      const eventId = `evt_${eventType}_${nextEventSeqRef.value++}`;
      return {
        episode: {
          active: true,
          eventId,
          status: 'POPUP_VISIBLE',
          startedAtMs: nowMs,
          lastActiveAtMs: nowMs,
          lastNotifiedAtMs: nowMs,
          clearedSinceMs: null
        },
        newlyTriggered: true,
        isReminder: false,
        shouldNotify: true
      };
    }
    const isReminder =
      reminderIntervalMs > 0 &&
      prev.lastNotifiedAtMs !== null &&
      nowMs - prev.lastNotifiedAtMs >= reminderIntervalMs;
    const nextNotifiedAtMs = isReminder ? nowMs : prev.lastNotifiedAtMs;
    const isPopupVisible =
      nextNotifiedAtMs !== null && nowMs - nextNotifiedAtMs < popupDurationMs;
    return {
      episode: {
        ...prev,
        status: isPopupVisible ? 'POPUP_VISIBLE' : 'WAITING_FOR_REMINDER',
        lastActiveAtMs: nowMs,
        lastNotifiedAtMs: nextNotifiedAtMs,
        clearedSinceMs: null
      },
      newlyTriggered: false,
      isReminder,
      shouldNotify: isReminder
    };
  }

  if (prev.active) {
    const clearedSinceMs = prev.clearedSinceMs ?? nowMs;
    if (nowMs - clearedSinceMs >= clearHoldMs) {
      return {
        episode: {
          active: false,
          eventId: null,
          status: 'IDLE',
          startedAtMs: null,
          lastActiveAtMs: prev.lastActiveAtMs,
          lastNotifiedAtMs: null,
          clearedSinceMs: null
        },
        newlyTriggered: false,
        isReminder: false,
        shouldNotify: false
      };
    }
    return {
      episode: {
        ...prev,
        status: 'RECOVERING',
        clearedSinceMs
      },
      newlyTriggered: false,
      isReminder: false,
      shouldNotify: false
    };
  }

  return { episode: prev, newlyTriggered: false, isReminder: false, shouldNotify: false };
};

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
 * Uses independent per-event-type episode tracking so a continuous condition
 * triggers ONE popup per episode (no repeated flashing) and clears only after
 * sustained resolution evidence.
 */
export const evaluateDetectionFrame = ({
  faces = null,
  objects = null,
  obstruction = null,
  identity = null,
  cameraReady = true,
  modelReady = true,
  frameWidth = 640,
  frameHeight = 480,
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
  let staleInferenceCount = state.staleInferenceCount || 0;
  if (isStaleFace || isStaleObject) {
    staleInferenceCount += 1;
  }
  nextState.staleInferenceCount = staleInferenceCount;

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
  if (
    cameraReady &&
    (obsState === OBSTRUCTION_STATES.COVERED || obsState === OBSTRUCTION_STATES.PARTIALLY_COVERED)
  ) {
    const since = state.obstructionSinceMs ?? nowMs;
    nextState.obstructionSinceMs = since;
    if (nowMs - since >= (config.obstructionHoldMs ?? 2500)) {
      confirmedCameraCovered = true;
    }
  } else {
    nextState.obstructionSinceMs = null;
  }

  const isPoorLighting = cameraReady && obsState === OBSTRUCTION_STATES.POOR_LIGHTING;
  const confirmedCameraUnavailable = !cameraReady;
  const confirmedModelUnavailable = cameraReady && !modelReady;

  // 2. Face Tracking, Multiple Faces, No Person, and Horizontal Side-Looking
  let faceTracks = state.faceTracks || [];
  let rawFaceCount = state.rawFaceCount || 0;
  let validFaceCount = state.validFaceCount || 0;
  let uniqueFaceCount = state.uniqueFaceCount || 0;
  let candidateFaceCount = state.candidateFaceCount || 0;
  let confirmedFaceCount = state.confirmedFaceCount || 0;
  let occludedFaceCount = state.occludedFaceCount || 0;
  let rejectedFaces = state.rejectedFaces || [];
  let hasPartialCandidate = state.hasPartialCandidate || false;
  let lastFaceDetectedAtMs = state.lastFaceDetectedAtMs || null;
  let multiFaceStartedAtMs = state.multiFaceStartedAtMs || null;

  let confirmedNoPerson = false;
  let confirmedSideLooking = false;
  let sideLookElapsedMs = 0;

  if (hasNewFaceCycle) {
    const tracked = updateFaceTracks({
      tracks: faceTracks,
      nextFaceSeq: state.nextFaceSeq || 1,
      rawFaces: faces,
      nowMs,
      frameWidth,
      frameHeight,
      config: {
        minCandidateConfidence: config.minFaceCandidateConfidence ?? config.minFaceConfidence ?? 0.36,
        strongFaceConfidence: config.strongFaceConfidence ?? 0.68,
        confirmDurationMs: config.faceConfirmDurationMs ?? 350,
        fastConfirmDurationMs: config.faceFastConfirmDurationMs ?? 120,
        confirmMinHits: config.faceConfirmMinHits ?? 2,
        candidateTtlMs: config.faceCandidateTtlMs ?? 450,
        confirmedMissingTtlMs: config.faceConfirmedMissingTtlMs ?? 1200,
        iouThreshold: config.faceIouThreshold ?? 0.25,
        containmentThreshold: config.faceContainmentThreshold ?? 0.45,
        centerDistThreshold: config.faceCenterDistThreshold ?? 0.55
      }
    });

    faceTracks = tracked.tracks;
    rawFaceCount = tracked.rawFaceCount;
    validFaceCount = tracked.validFaceCount;
    uniqueFaceCount = tracked.uniqueFaceCount;
    candidateFaceCount = tracked.candidateFaceCount;
    confirmedFaceCount = tracked.confirmedFaceCount;
    occludedFaceCount = tracked.occludedFaceCount;
    rejectedFaces = tracked.rejectedFaces || [];
    hasPartialCandidate = tracked.hasPartialCandidate;

    if (faceTracks.some((t) => t.missedFrames === 0)) {
      lastFaceDetectedAtMs = nowMs;
    }

    nextState.faceTracks = faceTracks;
    nextState.nextFaceSeq = tracked.nextFaceSeq;
    nextState.rawFaceCount = rawFaceCount;
    nextState.validFaceCount = validFaceCount;
    nextState.uniqueFaceCount = uniqueFaceCount;
    nextState.candidateFaceCount = candidateFaceCount;
    nextState.confirmedFaceCount = confirmedFaceCount;
    nextState.occludedFaceCount = occludedFaceCount;
    nextState.rejectedFaces = rejectedFaces;
    nextState.hasPartialCandidate = hasPartialCandidate;
    nextState.lastFaceDetectedAtMs = lastFaceDetectedAtMs;

    if (confirmedFaceCount >= 2) {
      multiFaceStartedAtMs = state.multiFaceStartedAtMs ?? nowMs;
    } else {
      multiFaceStartedAtMs = null;
    }
    nextState.multiFaceStartedAtMs = multiFaceStartedAtMs;

    // Horizontal side-looking detection (only when exactly 1 face is visible)
    const visibleTracks = faceTracks.filter(
      (t) => t.missedFrames === 0 && t.state !== FACE_TRACK_STATES.TEMPORARILY_MISSING
    );
    if (visibleTracks.length === 1 && uniqueFaceCount === 1) {
      const pose = estimateHorizontalHeadDirection(visibleTracks[0]);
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
        if (sideLookElapsedMs >= (config.sideLookDurationMs ?? 7000)) {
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
    } else if (visibleTracks.length === 0) {
      // Preserve recent side-look direction briefly so turning away doesn't misclassify as FACE_OBSTRUCTED
      const recentSideLook =
        state.lastSideLookSeenMs !== null && nowMs - state.lastSideLookSeenMs <= 2000;
      if (!recentSideLook) {
        nextState.lastHeadDirection = HEAD_DIRECTIONS.UNKNOWN;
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

  // 3. Independent Person Detection & Smart Device Detection
  let activeTracks = state.deviceTracks || [];
  let rejectedObjects = state.rejectedObjects || [];
  let nextTrackSeq = state.nextTrackSeq || 1;
  let lastDeviceDetectedAtMs = state.lastDeviceDetectedAtMs || null;
  let personTracks = state.personTracks || [];
  let nextPersonSeq = state.nextPersonSeq || 1;
  let rawPersonCount = state.rawPersonCount || 0;
  let uniquePersonCount = state.uniquePersonCount || 0;
  let confirmedPersonCount = state.confirmedPersonCount || 0;

  if (hasNewObjectCycle) {
    const trackedPersons = updatePersonTracks({
      tracks: personTracks,
      nextPersonSeq,
      rawObjects: objects,
      nowMs,
      frameWidth,
      frameHeight
    });
    personTracks = trackedPersons.tracks;
    nextPersonSeq = trackedPersons.nextPersonSeq;
    rawPersonCount = trackedPersons.rawPersonCount;
    uniquePersonCount = trackedPersons.uniquePersonCount;
    confirmedPersonCount = trackedPersons.confirmedPersonCount;
    nextState.personTracks = personTracks;
    nextState.nextPersonSeq = nextPersonSeq;
    nextState.rawPersonCount = rawPersonCount;
    nextState.uniquePersonCount = uniquePersonCount;
    nextState.confirmedPersonCount = confirmedPersonCount;

    const tracked = updateObjectTracks({
      tracks: activeTracks,
      nextTrackSeq,
      rawObjects: objects,
      nowMs,
      config: {
        minEntryConfidence: config.minDeviceEntryConfidence ?? config.minDeviceConfidence ?? 0.50,
        backgroundEntryConfidence: config.backgroundEntryConfidence ?? config.backgroundClassMinConfidence ?? 0.60,
        minKeepConfidence: config.minDeviceKeepConfidence ?? 0.36,
        highDeviceConfidence: config.highDeviceConfidence ?? 0.65,
        confirmHitsRequired: config.confirmHitsRequired ?? 3,
        maxMissedFrames: config.maxMissedFrames ?? 4,
        trackTtlMs: config.trackTtlMs ?? 1200,
        matchIouThreshold: config.matchIouThreshold ?? 0.15,
        matchCenterDistThreshold: config.matchCenterDistThreshold ?? 0.85
      }
    });
    activeTracks = tracked.tracks;
    rejectedObjects = tracked.rejectedObjects || [];
    nextTrackSeq = tracked.nextTrackSeq;
    if (activeTracks.some((t) => t.missedFrames === 0)) {
      lastDeviceDetectedAtMs = nowMs;
    }
    nextState.deviceTracks = activeTracks;
    nextState.rejectedObjects = rejectedObjects;
    nextState.nextTrackSeq = nextTrackSeq;
    nextState.lastDeviceDetectedAtMs = lastDeviceDetectedAtMs;
  }

  const confirmedDeviceTracks = activeTracks.filter(
    (t) => t.confirmed && t.isCheatingDevice !== false
  );
  const confirmedSmartDevice = confirmedDeviceTracks.length > 0;

  // 3b. False-Person / Photo-on-Screen Verification Pipeline
  const visibleConfirmedFaces = faceTracks.filter(
    (t) => t.missedFrames === 0 && isConfirmedFaceState(t.state)
  );
  const visiblePersons = personTracks.filter((p) => p.missedFrames === 0);
  const spoofCheck = verifyLiveFacesAgainstSpoofs({
    confirmedFaceTracks: visibleConfirmedFaces,
    visiblePersonTracks: visiblePersons,
    activeDeviceTracks: activeTracks,
    hasPersonDetectorSignal: personTracks.length > 0
  });
  nextState.spoofSuspectFaces = spoofCheck.spoofSuspectFaces;

  const confirmedMultipleFaces = spoofCheck.liveFaceCount >= 2;

  // 3c. Independent NO_PERSON_DETECTED vs FACE_NOT_VISIBLE vs FACE_OBSTRUCTED (FACE_COVERED):
  // - NO_PERSON_DETECTED: 0 currently visible persons and 0 currently visible faces (ignores stale/occluded tracks).
  // - FACE_NOT_VISIBLE: A person is visible, but face is turned away, clipped outside frame, blurry, or poorly lit.
  // - FACE_OBSTRUCTED (FACE_COVERED): A confirmed, currently visible person is inside the frame with clear lighting
  //   and sharp image, yet their face is covered (0 visible faces or degraded centered face) for >= faceCoveredHoldMs.
  const visibleFacesList = faceTracks.filter((t) => t.missedFrames === 0);
  const visibleFacesNow = visibleFacesList.length;
  const visibleConfirmedPersons = visiblePersons.filter(
    (p) =>
      p.state === PERSON_TRACK_STATES.CONFIRMED ||
      p.state === PERSON_TRACK_STATES.PARTIALLY_VISIBLE
  );
  const hasVisiblePersonNow = visiblePersons.length >= 1;
  const hasConfirmedVisiblePersonNow = visibleConfirmedPersons.length >= 1;

  const sceneAllowsFaceCoverNow =
    cameraReady &&
    obsState !== OBSTRUCTION_STATES.COVERED &&
    obsState !== OBSTRUCTION_STATES.PARTIALLY_COVERED &&
    obsState !== OBSTRUCTION_STATES.UNCERTAIN &&
    !isPoorLighting &&
    !obstruction?.isBlurry;

  if (
    cameraReady &&
    obsState !== OBSTRUCTION_STATES.COVERED &&
    obsState !== OBSTRUCTION_STATES.PARTIALLY_COVERED &&
    !isPoorLighting &&
    obsState !== OBSTRUCTION_STATES.UNCERTAIN &&
    visibleFacesNow === 0 &&
    !hasVisiblePersonNow
  ) {
    const noSince = nextState.noFaceSinceMs ?? nowMs;
    nextState.noFaceSinceMs = noSince;
    if (nowMs - noSince >= (config.noPersonHoldMs ?? 5000)) {
      confirmedNoPerson = true;
    }
  } else if (visibleFacesNow > 0 || hasVisiblePersonNow || !cameraReady || isPoorLighting) {
    nextState.noFaceSinceMs = null;
  }

  const primaryVisibleFace =
    spoofCheck.verifiedLiveFaces[0] || visibleFacesList[0] || null;
  const primaryBox = primaryVisibleFace?.boundingBox;
  const primaryTouchesEdge = Boolean(
    primaryBox &&
      (primaryBox.originX <= 8 ||
        primaryBox.originY <= 8 ||
        primaryBox.originX + primaryBox.width >= frameWidth - 8 ||
        primaryBox.originY + primaryBox.height >= frameHeight - 8)
  );
  const hasCoveredSplitFace = spoofCheck.spoofSuspectFaces.some(
    (s) => s.reason === 'covered_or_split_single_face'
  );
  const primaryConf =
    primaryVisibleFace?.smoothedConfidence ?? primaryVisibleFace?.confidence ?? 1;
  const isCenteredFaceDegraded = Boolean(
    spoofCheck.liveFaceCount <= 1 &&
      primaryVisibleFace &&
      !primaryTouchesEdge &&
      (primaryConf < 0.72 || hasCoveredSplitFace) &&
      nextState.lastHeadDirection !== HEAD_DIRECTIONS.LEFT &&
      nextState.lastHeadDirection !== HEAD_DIRECTIONS.RIGHT
  );

  // If the confirmed person's head is likely outside the frame boundary (top/side clipped),
  // classify as FACE_NOT_VISIBLE rather than FACE_OBSTRUCTED.
  const primaryPersonBox = visibleConfirmedPersons[0]?.boundingBox;
  const personHeadOutOfFrame = Boolean(
    primaryPersonBox &&
      (primaryPersonBox.originY <= 2 ||
        primaryPersonBox.originX <= 4 ||
        primaryPersonBox.originX + primaryPersonBox.width >= frameWidth - 4)
  );
  const wasTurnedAway =
    nextState.lastHeadDirection === HEAD_DIRECTIONS.LEFT ||
    nextState.lastHeadDirection === HEAD_DIRECTIONS.RIGHT;

  let confirmedFaceCovered = false;
  const hasFaceCoverEvidence =
    sceneAllowsFaceCoverNow &&
    !confirmedNoPerson &&
    ((visibleFacesNow === 0 &&
      confirmedFaceCount === 0 &&
      hasConfirmedVisiblePersonNow &&
      !personHeadOutOfFrame &&
      !wasTurnedAway) ||
      (isCenteredFaceDegraded && hasVisiblePersonNow));

  if (hasFaceCoverEvidence) {
    const coveredSince = nextState.faceCoveredSinceMs ?? nowMs;
    nextState.faceCoveredSinceMs = coveredSince;
    nextState.lastFaceCoveredEvidenceMs = nowMs;
    nextState.noFaceSinceMs = null;
    if (nowMs - coveredSince >= (config.faceCoveredHoldMs ?? 1200)) {
      confirmedFaceCovered = true;
    }
  } else if (!sceneAllowsFaceCoverNow || confirmedNoPerson || !hasVisiblePersonNow) {
    nextState.faceCoveredSinceMs = null;
    nextState.lastFaceCoveredEvidenceMs = null;
  } else if (
    nextState.faceCoveredSinceMs !== null &&
    nextState.lastFaceCoveredEvidenceMs !== null &&
    nowMs - nextState.lastFaceCoveredEvidenceMs > 400
  ) {
    nextState.faceCoveredSinceMs = null;
    nextState.lastFaceCoveredEvidenceMs = null;
  }

  let cameraMonitoringState = CAMERA_MONITORING_STATES.CLEAR;
  if (!cameraReady) {
    cameraMonitoringState = CAMERA_MONITORING_STATES.CAMERA_UNAVAILABLE;
  } else if (
    confirmedCameraCovered ||
    obsState === OBSTRUCTION_STATES.COVERED ||
    obsState === OBSTRUCTION_STATES.PARTIALLY_COVERED
  ) {
    cameraMonitoringState = CAMERA_MONITORING_STATES.CAMERA_OBSTRUCTED;
  } else if (confirmedNoPerson || (!hasVisiblePersonNow && visibleFacesNow === 0)) {
    cameraMonitoringState = CAMERA_MONITORING_STATES.NO_PERSON_DETECTED;
  } else if (confirmedFaceCovered) {
    cameraMonitoringState = CAMERA_MONITORING_STATES.FACE_OBSTRUCTED;
  } else if (
    (hasVisiblePersonNow && visibleFacesNow === 0) ||
    wasTurnedAway ||
    obstruction?.isBlurry ||
    isPoorLighting
  ) {
    cameraMonitoringState = CAMERA_MONITORING_STATES.FACE_NOT_VISIBLE;
  }

  const confirmedParticipantChanged = Boolean(
    cameraReady &&
      identity?.status === IDENTITY_STATES.PARTICIPANT_CHANGED &&
      visibleFacesNow === 1 &&
      !confirmedMultipleFaces
  );

  // 4. Independent Per-Event Episode Lifecycle (2s popup + configurable repeating reminders)
  const prevEpisodes = state.warningEpisodes || {};
  const nextEpisodes = { ...prevEpisodes };
  const nextEventSeqRef = { value: state.nextEventSeq || 1 };
  const newlyTriggeredWarnings = [];
  const activeWarnings = [];
  const popupDurationMs = config.popupDurationMs ?? 2000;
  const reminderIntervalMs =
    config.reminderAfterDismissMs !== null && config.reminderAfterDismissMs !== undefined
      ? popupDurationMs + Number(config.reminderAfterDismissMs)
      : config.warningReminderIntervalMs ?? 6000;

  const processCondition = (eventType, isActive, clearHoldMs, buildPayload, emitToast = true) => {
    const res = updateEpisodeState(
      prevEpisodes,
      eventType,
      isActive,
      nowMs,
      clearHoldMs,
      reminderIntervalMs,
      nextEventSeqRef,
      popupDurationMs
    );
    nextEpisodes[eventType] = res.episode;
    if (isActive && emitToast) {
      const payload = {
        ...buildPayload(),
        eventId: res.episode.eventId,
        episodeStatus: res.episode.status,
        isReminder: res.isReminder
      };
      activeWarnings.push(payload);
      if (res.shouldNotify) {
        newlyTriggeredWarnings.push(payload);
      }
    }
  };

  processCondition(
    WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE,
    confirmedCameraUnavailable,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.CAMERA_UNAVAILABLE],
      timestamp: nowMs,
      confidence: 1
    }),
    false
  );

  processCondition(
    WARNING_EVENT_TYPES.MODEL_UNAVAILABLE,
    confirmedModelUnavailable,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.MODEL_UNAVAILABLE],
      timestamp: nowMs,
      confidence: 1
    }),
    false
  );

  processCondition(
    WARNING_EVENT_TYPES.POOR_LIGHTING,
    isPoorLighting,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.POOR_LIGHTING],
      timestamp: nowMs,
      confidence: 1
    }),
    false
  );

  processCondition(
    WARNING_EVENT_TYPES.CAMERA_COVERED,
    confirmedCameraCovered,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.CAMERA_COVERED],
      timestamp: nowMs,
      confidence: 1
    })
  );

  processCondition(
    WARNING_EVENT_TYPES.FACE_COVERED,
    confirmedFaceCovered,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.FACE_COVERED],
      timestamp: nowMs,
      confidence: 1
    })
  );

  processCondition(
    WARNING_EVENT_TYPES.PARTICIPANT_CHANGED,
    confirmedParticipantChanged,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.PARTICIPANT_CHANGED],
      similarity: identity?.lastSimilarity ?? null,
      timestamp: nowMs,
      confidence: 1
    })
  );

  processCondition(
    WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED,
    confirmedMultipleFaces,
    config.multiFaceClearHoldMs ?? 1500,
    () => {
      const scores = faceTracks.map((t) => t.confidence || 0);
      return {
        ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED],
        timestamp: nowMs,
        confidence: scores.length > 0 ? Math.max(...scores) : 0
      };
    }
  );

  processCondition(
    WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED,
    confirmedSmartDevice,
    config.warningClearHoldMs ?? 1000,
    () => {
      const topTrack = confirmedDeviceTracks[0];
      const label = topTrack?.displayLabel || 'Smart device';
      return {
        ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED],
        deviceCategory: label,
        trackId: topTrack?.trackId,
        timestamp: nowMs,
        confidence: Number(topTrack?.confidence || 0)
      };
    }
  );

  processCondition(
    WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING,
    confirmedSideLooking,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING],
      direction: nextState.sideLookDirection,
      elapsedMs: sideLookElapsedMs,
      timestamp: nowMs,
      confidence: 1
    })
  );

  processCondition(
    WARNING_EVENT_TYPES.NO_PERSON_DETECTED,
    confirmedNoPerson,
    config.warningClearHoldMs ?? 1000,
    () => ({
      ...WARNING_TEMPLATES[WARNING_EVENT_TYPES.NO_PERSON_DETECTED],
      timestamp: nowMs,
      confidence: 1
    })
  );

  nextState.warningEpisodes = nextEpisodes;
  nextState.nextEventSeq = nextEventSeqRef.value;

  activeWarnings.sort((a, b) => a.priority - b.priority);
  newlyTriggeredWarnings.sort((a, b) => a.priority - b.priority);

  const primaryWarning = newlyTriggeredWarnings[0] || activeWarnings[0] || null;
  const shouldWarn = newlyTriggeredWarnings.length > 0;
  const recoveringEvents = Object.entries(nextEpisodes)
    .filter(([, ep]) => ep?.status === 'RECOVERING')
    .map(([type]) => type);

  const warningDiagnostics = {
    activeReason: primaryWarning ? primaryWarning.reason : 'none',
    eventId: primaryWarning ? primaryWarning.eventId : null,
    confirmationState:
      confirmedMultipleFaces || confirmedSmartDevice || confirmedCameraCovered || confirmedNoPerson || confirmedSideLooking
        ? 'CONFIRMED'
        : candidateFaceCount >= 2 || activeTracks.some((t) => !t.confirmed)
        ? 'CONFIRMING'
        : 'IDLE',
    recoveryState: recoveringEvents.length > 0 ? `RECOVERING(${recoveringEvents.join(',')})` : 'STABLE'
  };

  return {
    nextState,
    rawFaceCount,
    validFaceCount,
    uniqueFaceCount,
    candidateFaceCount,
    confirmedFaceCount,
    occludedFaceCount,
    rejectedFaces,
    spoofSuspectFaces: spoofCheck.spoofSuspectFaces,
    rawPersonCount,
    uniquePersonCount,
    confirmedPersonCount,
    personTracks,
    staleInferenceCount,
    faceCount: uniqueFaceCount,
    faceTracks,
    hasPartialCandidate,
    multiFaceDurationMs: multiFaceStartedAtMs ? nowMs - multiFaceStartedAtMs : 0,
    lastFaceDetectedAtMs,
    faceScores: faceTracks.map((t) => Number((t.confidence || 0).toFixed(2))),
    faceBoxes: faceTracks.map((t) => t.shortBox).filter(Boolean),
    deviceCount: activeTracks.length,
    confirmedDeviceCount: confirmedDeviceTracks.length,
    trackedDevices: activeTracks,
    rejectedObjects,
    lastDeviceDetectedAtMs,
    deviceLabels: activeTracks.map(
      (t) => `${t.category}:${Number(t.confidence || 0).toFixed(2)}`
    ),
    deviceBoxes: activeTracks.map((t) => t.shortBox).filter(Boolean),
    obstructionState: obsState,
    cameraMonitoringState,
    headDirection: nextState.lastHeadDirection,
    sideLookElapsedMs,
    confirmedCameraCovered,
    confirmedFaceCovered,
    confirmedParticipantChanged,
    confirmedMultipleFaces,
    confirmedSmartDevice,
    confirmedSideLooking,
    confirmedNoPerson,
    confirmedCameraUnavailable,
    confirmedModelUnavailable,
    confirmedPoorLighting: isPoorLighting,
    activeWarnings,
    newlyTriggeredWarnings,
    primaryWarning,
    warningDiagnostics,
    cheatingDetected:
      cameraReady &&
      (confirmedMultipleFaces || confirmedSmartDevice || confirmedParticipantChanged),
    warningSource: primaryWarning ? primaryWarning.eventType : 'NONE',
    shouldWarn
  };
};
