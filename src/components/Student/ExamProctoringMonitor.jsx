import { useEffect, useRef, useState } from 'react';
import {
  createFaceDetectorSingleton,
  createFaceEmbedderSingleton,
  createObjectDetectorFallback
} from '../../services/proctoringModelService.js';
import {
  createInitialIdentityState,
  evaluateIdentitySample,
  isFaceQualitySufficientForIdentity,
  resetIdentityState
} from '../../utils/detection/identityVerifier.js';
import {
  buildAdaptiveFaceCrop,
  buildMultiScaleObjectCrop,
  computeFaceIntervalMs,
  computeObjectIntervalMs,
  computeP95,
  mapCropDetectionsToFrame
} from '../../utils/detection/frameScheduler.js';
import {
  OBSTRUCTION_STATES,
  analyzeFrameObstruction
} from '../../utils/detection/obstructionAnalyzer.js';
import { deduplicateDetections } from '../../utils/detection/spatialDeduplication.js';
import {
  DEFAULT_DETECTION_CONFIG,
  createInitialDetectionState,
  evaluateDetectionFrame
} from '../../utils/detection/warningManager.js';
import { createWarningPopupScheduler } from '../../utils/detection/warningPopupScheduler.js';
import {
  CAMERA_LIFECYCLE_STATES,
  createCameraLifecycleController
} from '../../utils/cameraLifecycle.js';

const IS_DEV = Boolean(import.meta.env?.DEV);
const SHOW_DEV_DIAGNOSTICS =
  IS_DEV &&
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('proctorDebug') === '1';
const OBSTRUCTION_SAMPLE_W = 64;
const OBSTRUCTION_SAMPLE_H = 48;
const POPUP_DURATION_MS = 2000;

const LIVE_DETECTION_CONFIG = {
  ...DEFAULT_DETECTION_CONFIG,
  minFaceCandidateConfidence: 0.36,
  minFaceConfidence: 0.36,
  faceConfirmDurationMs: 550,
  faceFastConfirmDurationMs: 250,
  faceConfirmMinHits: 3,
  faceCandidateTtlMs: 450,
  multiFaceClearHoldMs: 1500,
  minDeviceEntryConfidence: 0.46,
  confirmHitsRequired: 2,
  objectBaseIntervalMs: 0,
  objectMinIntervalMs: 0,
  objectMaxIntervalMs: 100
};

/**
 * Filters out zoomed-crop detections that touch the inner crop cut line and overlap
 * a full-frame face (prevents slicing the student's own face into a fake 2nd partial face).
 */
const filterInnerCropSplitFaces = (mappedZoom = [], fullFrameFaces = [], crop, videoWidth) => {
  if (!Array.isArray(mappedZoom) || mappedZoom.length === 0) return [];
  if (!Array.isArray(fullFrameFaces) || fullFrameFaces.length === 0 || !crop) return mappedZoom;

  const hasLeftCut = crop.sx > 0;
  const hasRightCut = crop.sx + crop.sw < videoWidth;
  const edgeMargin = 16;

  return mappedZoom.filter((zDet) => {
    const zb = zDet?.boundingBox;
    if (!zb) return true;
    const zx1 = Number(zb.originX || 0);
    const zy1 = Number(zb.originY || 0);
    const zw = Number(zb.width || 0);
    const zh = Number(zb.height || 0);
    const zx2 = zx1 + zw;
    const zy2 = zy1 + zh;

    const touchesLeftCut = hasLeftCut && zx1 <= crop.sx + edgeMargin;
    const touchesRightCut = hasRightCut && zx2 >= crop.sx + crop.sw - edgeMargin;
    if (!touchesLeftCut && !touchesRightCut) return true;

    const isSplitOfFullFace = fullFrameFaces.some((fDet) => {
      const fb = fDet?.boundingBox;
      if (!fb) return false;
      const fx1 = Number(fb.originX || 0);
      const fy1 = Number(fb.originY || 0);
      const fw = Number(fb.width || 0);
      const fh = Number(fb.height || 0);
      const fx2 = fx1 + fw;
      const fy2 = fy1 + fh;

      const yInter = Math.max(0, Math.min(zy2, fy2) - Math.max(zy1, fy1));
      const yMinH = Math.max(1, Math.min(zh, fh));
      if (yInter / yMinH < 0.3) return false;

      const xGap = Math.max(0, Math.max(zx1 - fx2, fx1 - zx2));
      return xGap <= Math.max(fw, zw) * 0.45;
    });

    return !isSplitOfFullFace;
  });
};

/**
 * Local On-Device Examination Monitoring Component:
 * - FaceDetector (MediaPipe BlazeFace Full-Range + 6-keypoint horizontal head-pose)
 * - ObjectDetector (COCO EfficientDet-Lite0 INT8 in Web Worker for smart devices)
 * - Local 64x48 frame analyzer for camera obstruction vs poor lighting
 * - Single-person body/hand/posture movement, looking up/down, and blinking NEVER trigger warnings.
 * - Zero cloud camera processing, zero frame uploads, zero recordings.
 */
export default function ExamProctoringMonitor({
  enabled = false,
  onPermissionStatusChange
}) {
  const videoRef = useRef(null);
  const cameraControllerRef = useRef(null);
  const faceDetectorRef = useRef(null);
  const tileFaceDetectorRef = useRef(null);
  const faceEmbedderRef = useRef(null);
  const identityStateRef = useRef(createInitialIdentityState());
  const lastIdentityAtRef = useRef(0);
  const workerRef = useRef(null);
  const fallbackObjectRef = useRef(null);
  const detectionStateRef = useRef(createInitialDetectionState());

  const isFaceInferringRef = useRef(false);
  const isObjectInferringRef = useRef(false);
  const lastFaceVideoTimeRef = useRef(-1);
  const lastObjVideoTimeRef = useRef(-1);
  const nextFaceAtRef = useRef(0);
  const nextObjectAtRef = useRef(0);
  const popupSchedulerRef = useRef(null);
  const statusCallbackRef = useRef(onPermissionStatusChange);

  useEffect(() => {
    statusCallbackRef.current = onPermissionStatusChange;
  }, [onPermissionStatusChange]);

  const [cameraState, setCameraState] = useState(CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE);
  const [modelState, setModelState] = useState('idle');
  const [activeWarning, setActiveWarning] = useState(null);
  const [extraReasons, setExtraReasons] = useState([]);
  const [devDiagnostics, setDevDiagnostics] = useState(null);

  useEffect(() => {
    if (!enabled) {
      cameraControllerRef.current?.dispose();
      cameraControllerRef.current = null;
      popupSchedulerRef.current?.dispose();
      popupSchedulerRef.current = null;
      return () => {};
    }

    let cancelled = false;
    let rafId = null;
    let vfcId = null;
    let loopActive = false;
    detectionStateRef.current = createInitialDetectionState();
    identityStateRef.current = resetIdentityState();
    lastIdentityAtRef.current = 0;
    popupSchedulerRef.current?.dispose();
    popupSchedulerRef.current = createWarningPopupScheduler({
      popupDurationMs: POPUP_DURATION_MS,
      onShow: (primary, queued) => {
        if (cancelled) return;
        setActiveWarning(primary);
        setExtraReasons(queued || []);
      },
      onHide: () => {
        if (cancelled) return;
        setActiveWarning(null);
        setExtraReasons([]);
      }
    });
    isFaceInferringRef.current = false;
    isObjectInferringRef.current = false;
    lastFaceVideoTimeRef.current = -1;
    lastObjVideoTimeRef.current = -1;
    nextFaceAtRef.current = 0;
    nextObjectAtRef.current = 0;

    const metrics = {
      winStartMs: Date.now(),
      camFrames: 0,
      faceRuns: 0,
      objRuns: 0,
      skippedFrames: 0,
      faceSamples: [],
      objSamples: [],
      lastEmitMs: 0,
      lastCamTime: -1,
      lastFaces: 0,
      rawFaces: 0,
      validFaces: 0,
      candFaces: 0,
      confFaces: 0,
      occludedFaces: 0,
      rejectedFaces: [],
      spoofSuspectFaces: [],
      rawPersons: 0,
      confPersons: 0,
      staleInferenceCount: 0,
      faceTile: 'full',
      objTile: 'full',
      faceTracks: [],
      hasPartialCandidate: false,
      multiFaceDurationMs: 0,
      lastFaceTs: null,
      lastDevices: 0,
      faceScores: [],
      rawObjectClasses: [],
      rawObjectsDetailed: [],
      rejectedObjects: [],
      deviceLabels: [],
      trackedDevices: [],
      lastDeviceTs: null,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: 'UNKNOWN',
      sideLookSec: 0,
      lastWarnSource: 'NONE',
      lastWarnReason: 'none',
      lastWarnEventId: null,
      confirmationState: 'IDLE',
      recoveryState: 'STABLE',
      lastWarnTs: null,
      initTimeMs: 0,
      objInitTimeMs: 0,
      faceDelegate: '...',
      objDelegate: '...',
      faceModel: '...',
      objModel: '...',
      modelError: 'none'
    };

    const stopLoops = () => {
      loopActive = false;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (vfcId && videoRef.current?.cancelVideoFrameCallback) {
        try {
          videoRef.current.cancelVideoFrameCallback(vfcId);
        } catch {
          // Ignore
        }
        vfcId = null;
      }
      popupSchedulerRef.current?.clear();
      isFaceInferringRef.current = false;
      isObjectInferringRef.current = false;
    };

    const stopAll = () => {
      stopLoops();
      popupSchedulerRef.current?.dispose();
      popupSchedulerRef.current = null;
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      faceDetectorRef.current = null;
      tileFaceDetectorRef.current = null;
      faceEmbedderRef.current = null;
      identityStateRef.current = resetIdentityState();
      fallbackObjectRef.current = null;
    };

    const objCycleIndexRef = { current: 0 };
    const lastObjScaleRef = { current: 0 };
    const lockedObjScaleRef = { current: null };
    const faceZoomTileRef = { current: 0 };
    let workerReady = false;
    let lastObjDispatchAt = 0;
    let workerConsecutiveErrors = 0;
    let lastFaceDetectTs = 0;
    let lastObjFallbackTs = 0;
    let lastObstructionAt = 0;
    let lastObstructionSample = null;
    let faceZoomCanvas = null;
    let faceZoomCtx = null;
    let objFallbackCanvas = null;
    let objFallbackCtx = null;
    let obsCanvas = null;
    let obsCtx = null;
    let identityCanvas = null;
    let identityCtx = null;

    const extractAlignedFaceEmbedding = (video, faceTrack) => {
      if (!faceEmbedderRef.current || !faceTrack?.boundingBox || !video) return null;
      try {
        if (!identityCanvas) {
          identityCanvas = document.createElement('canvas');
          identityCanvas.width = 112;
          identityCanvas.height = 112;
          identityCtx = identityCanvas.getContext('2d', { willReadFrequently: false });
        }
        if (!identityCtx) return null;
        const b = faceTrack.boundingBox;
        const cx = b.originX + b.width / 2;
        const cy = b.originY + b.height / 2;
        // Tight inner-face crop (0.82x) excludes background/hair/shirt that skew MobileNet embeddings
        const size = Math.min(b.width, b.height) * 0.82;

        let angle = 0;
        const kp = faceTrack.keypoints;
        if (Array.isArray(kp) && kp.length >= 2 && kp[0] && kp[1]) {
          const dx = (kp[1].x - kp[0].x) * video.videoWidth;
          const dy = (kp[1].y - kp[0].y) * video.videoHeight;
          if (Math.hypot(dx, dy) > 8) {
            angle = Math.atan2(dy, dx);
          }
        }

        identityCtx.save();
        identityCtx.clearRect(0, 0, 112, 112);
        identityCtx.filter = 'contrast(1.12) saturate(0.85)';
        identityCtx.translate(56, 56);
        if (Math.abs(angle) > 0.02 && Math.abs(angle) < 0.65) {
          identityCtx.rotate(-angle);
        }
        const scale = 112 / Math.max(1, size);
        identityCtx.scale(scale, scale);
        identityCtx.drawImage(video, -cx, -cy);
        identityCtx.restore();

        const embedRes = faceEmbedderRef.current.embed(identityCanvas);
        return embedRes?.embeddings?.[0]?.floatEmbedding || null;
      } catch {
        return null;
      }
    };

    const getFaceZoomContext = (w, h) => {
      if (!faceZoomCanvas) {
        faceZoomCanvas = document.createElement('canvas');
        faceZoomCanvas.width = w;
        faceZoomCanvas.height = h;
        faceZoomCtx = faceZoomCanvas.getContext('2d', { willReadFrequently: false });
      }
      if (faceZoomCanvas.width !== w || faceZoomCanvas.height !== h) {
        faceZoomCanvas.width = w;
        faceZoomCanvas.height = h;
      }
      return faceZoomCtx ? { canvas: faceZoomCanvas, ctx: faceZoomCtx } : null;
    };

    const getObjFallbackContext = (w, h) => {
      if (!objFallbackCanvas) {
        objFallbackCanvas = document.createElement('canvas');
        objFallbackCtx = objFallbackCanvas.getContext('2d', { willReadFrequently: false });
      }
      if (objFallbackCanvas.width !== w || objFallbackCanvas.height !== h) {
        objFallbackCanvas.width = w;
        objFallbackCanvas.height = h;
      }
      return objFallbackCtx ? { canvas: objFallbackCanvas, ctx: objFallbackCtx } : null;
    };

    const sampleObstruction = (video, nowPerf) => {
      if (nowPerf - lastObstructionAt < 450) return lastObstructionSample;
      lastObstructionAt = nowPerf;
      try {
        if (!obsCanvas) {
          obsCanvas = document.createElement('canvas');
          obsCanvas.width = OBSTRUCTION_SAMPLE_W;
          obsCanvas.height = OBSTRUCTION_SAMPLE_H;
          obsCtx = obsCanvas.getContext('2d', { willReadFrequently: true });
        }
        if (!obsCtx) return lastObstructionSample;
        obsCtx.drawImage(video, 0, 0, OBSTRUCTION_SAMPLE_W, OBSTRUCTION_SAMPLE_H);
        const img = obsCtx.getImageData(0, 0, OBSTRUCTION_SAMPLE_W, OBSTRUCTION_SAMPLE_H);
        lastObstructionSample = analyzeFrameObstruction(
          img.data,
          OBSTRUCTION_SAMPLE_W,
          OBSTRUCTION_SAMPLE_H
        );
        return lastObstructionSample;
      } catch {
        return lastObstructionSample;
      }
    };

    const nextMonotonicFaceTs = () => {
      const now = Math.round(performance.now());
      lastFaceDetectTs = now > lastFaceDetectTs ? now : lastFaceDetectTs + 1;
      return lastFaceDetectTs;
    };

    const nextMonotonicObjFallbackTs = () => {
      const now = Math.round(performance.now());
      lastObjFallbackTs = now > lastObjFallbackTs ? now : lastObjFallbackTs + 1;
      return lastObjFallbackTs;
    };

    const acquireCameraStream = async () => {
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false
        });
      } catch (hdErr) {
        if (hdErr?.name === 'NotAllowedError' || hdErr?.name === 'PermissionDeniedError') {
          throw hdErr;
        }
        try {
          return await navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
            audio: false
          });
        } catch (vgaErr) {
          if (vgaErr?.name === 'NotAllowedError' || vgaErr?.name === 'PermissionDeniedError') {
            throw vgaErr;
          }
          return navigator.mediaDevices.getUserMedia({
            video: { facingMode: 'user' },
            audio: false
          });
        }
      }
    };

    const attachStream = async (stream) => {
      const videoTrack = stream.getVideoTracks()[0];
      if (videoTrack) {
        videoTrack.onended = () => {
          if (!cancelled) {
            cameraControllerRef.current?.handleTrackEnded(stream);
          }
        };
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    };

    const detachStream = () => {
      if (videoRef.current) {
        try {
          videoRef.current.pause();
        } catch {
          // Ignore
        }
        videoRef.current.srcObject = null;
      }
    };

    const processFaceResult = (
      faceDetections,
      faceMs,
      frameStartPerf = performance.now(),
      obstruction = null,
      frameWidth = 640,
      frameHeight = 480
    ) => {
      const result = evaluateDetectionFrame({
        faces: faceDetections,
        objects: null,
        obstruction,
        identity: identityStateRef.current,
        cameraReady: true,
        frameWidth,
        frameHeight,
        nowMs: Date.now(),
        faceFrameTs: frameStartPerf,
        state: detectionStateRef.current,
        config: LIVE_DETECTION_CONFIG
      });

      // Periodic local participant identity verification (every ~600ms on good-quality frames)
      if (faceEmbedderRef.current && frameStartPerf - lastIdentityAtRef.current >= 600) {
        lastIdentityAtRef.current = frameStartPerf;
        const primaryTrack = result.faceTracks?.find((t) => t.missedFrames === 0) || null;
        const qualityOk = isFaceQualitySufficientForIdentity({
          faceTrack: primaryTrack,
          faceCount: result.uniqueFaceCount,
          obstructionState: result.obstructionState,
          isBlurry: Boolean(obstruction?.isBlurry),
          headDirection: result.headDirection,
          frameWidth,
          frameHeight
        });
        const embedding = qualityOk
          ? extractAlignedFaceEmbedding(videoRef.current, primaryTrack)
          : null;
        identityStateRef.current = evaluateIdentitySample({
          state: identityStateRef.current,
          embedding,
          qualityOk,
          trackId: primaryTrack?.trackId || null,
          nowMs: Date.now()
        });
      }

      const isWarmup = metrics.faceRuns < 2;
      const effectiveFaceMs = isWarmup ? Math.min(faceMs, 25) : faceMs;
      const prevFaceEma = detectionStateRef.current.emaFaceMs || effectiveFaceMs;
      result.nextState.emaFaceMs = prevFaceEma * 0.5 + effectiveFaceMs * 0.5;
      detectionStateRef.current = result.nextState;
      nextFaceAtRef.current =
        frameStartPerf +
        computeFaceIntervalMs(result.nextState.emaFaceMs, LIVE_DETECTION_CONFIG);

      metrics.faceRuns += 1;
      metrics.faceSamples.push(faceMs);
      if (metrics.faceSamples.length > 30) metrics.faceSamples.shift();
      metrics.lastFaces = result.uniqueFaceCount;
      metrics.rawFaces = result.rawFaceCount;
      metrics.validFaces = result.validFaceCount;
      metrics.candFaces = result.candidateFaceCount;
      metrics.confFaces = result.confirmedFaceCount;
      metrics.occludedFaces = result.occludedFaceCount || 0;
      metrics.rejectedFaces = result.rejectedFaces || [];
      metrics.spoofSuspectFaces = result.spoofSuspectFaces || [];
      metrics.staleInferenceCount = result.staleInferenceCount || 0;
      metrics.faceTracks = result.faceTracks || [];
      metrics.hasPartialCandidate = result.hasPartialCandidate;
      metrics.multiFaceDurationMs = result.multiFaceDurationMs || 0;
      if (result.lastFaceDetectedAtMs) {
        metrics.lastFaceTs = new Date(result.lastFaceDetectedAtMs).toLocaleTimeString();
      }
      metrics.faceScores = result.faceScores;
      metrics.obstructionState = result.obstructionState;
      metrics.headDirection = result.headDirection;
      metrics.sideLookSec = Math.round((result.sideLookElapsedMs || 0) / 1000);
      if (result.warningDiagnostics) {
        metrics.confirmationState = result.warningDiagnostics.confirmationState;
        metrics.recoveryState = result.warningDiagnostics.recoveryState;
        metrics.lastWarnEventId = result.warningDiagnostics.eventId;
      }

      popupSchedulerRef.current?.syncActiveWarnings(result.activeWarnings);
      if (result.shouldWarn && result.primaryWarning) {
        metrics.lastWarnSource = result.warningSource;
        metrics.lastWarnReason = result.primaryWarning.reason;
        metrics.lastWarnEventId = result.primaryWarning.eventId || null;
        metrics.lastWarnTs = new Date().toLocaleTimeString();
        popupSchedulerRef.current?.enqueueWarnings(result.newlyTriggeredWarnings);
      }
    };

    const processObjectResult = (objectDetections, objectMs, objectTs = performance.now()) => {
      const result = evaluateDetectionFrame({
        faces: null,
        objects: objectDetections,
        identity: identityStateRef.current,
        cameraReady: true,
        frameWidth: videoRef.current?.videoWidth || 640,
        frameHeight: videoRef.current?.videoHeight || 480,
        nowMs: Date.now(),
        objectFrameTs: objectTs,
        state: detectionStateRef.current,
        config: LIVE_DETECTION_CONFIG
      });

      const prevObjEma = detectionStateRef.current.emaObjectMs || objectMs;
      result.nextState.emaObjectMs = prevObjEma * 0.7 + objectMs * 0.3;
      detectionStateRef.current = result.nextState;
      nextObjectAtRef.current =
        performance.now() +
        computeObjectIntervalMs(result.nextState.emaObjectMs, LIVE_DETECTION_CONFIG);

      metrics.objRuns += 1;
      metrics.lastDevices = result.deviceCount;
      metrics.rawObjectsDetailed = (objectDetections || []).map((d) => {
        const cat = d?.categories?.[0];
        const rawClass = String(cat?.categoryName || 'unknown');
        return {
          rawClass,
          rawClassIndex: typeof cat?.index === 'number' ? cat.index : null,
          rawConfidence: Number(cat?.score || 0).toFixed(2),
          normalizedClass: rawClass.toLowerCase().trim()
        };
      });
      metrics.rawObjectClasses = metrics.rawObjectsDetailed.map(
        (o) => `${o.rawClass}${o.rawClassIndex !== null ? `#${o.rawClassIndex}` : ''}:${o.rawConfidence}->${o.normalizedClass}`
      );
      metrics.rejectedObjects = result.rejectedObjects || [];
      metrics.rawPersons = result.rawPersonCount || 0;
      metrics.confPersons = result.confirmedPersonCount || 0;
      metrics.spoofSuspectFaces = result.spoofSuspectFaces || [];
      metrics.staleInferenceCount = result.staleInferenceCount || 0;
      metrics.deviceLabels = result.deviceLabels;
      metrics.trackedDevices = result.trackedDevices || [];
      if (result.lastDeviceDetectedAtMs) {
        metrics.lastDeviceTs = new Date(result.lastDeviceDetectedAtMs).toLocaleTimeString();
      }
      const hasActiveCheatingDevice = (result.trackedDevices || []).some(
        (t) => t.isCheatingDevice !== false
      );
      lockedObjScaleRef.current = hasActiveCheatingDevice ? lastObjScaleRef.current : null;
      metrics.objSamples.push(objectMs);
      if (metrics.objSamples.length > 30) metrics.objSamples.shift();
      if (result.warningDiagnostics) {
        metrics.confirmationState = result.warningDiagnostics.confirmationState;
        metrics.recoveryState = result.warningDiagnostics.recoveryState;
      }

      popupSchedulerRef.current?.syncActiveWarnings(result.activeWarnings);
      if (result.shouldWarn && result.primaryWarning) {
        metrics.lastWarnSource = result.warningSource;
        metrics.lastWarnReason = result.primaryWarning.reason;
        metrics.lastWarnEventId = result.primaryWarning.eventId || null;
        metrics.lastWarnTs = new Date().toLocaleTimeString();
        popupSchedulerRef.current?.enqueueWarnings(result.newlyTriggeredWarnings);
      }
    };

    const activateObjectFallback = () => {
      createObjectDetectorFallback()
        .then((fb) => {
          if (!cancelled) {
            fallbackObjectRef.current = fb.objectDetector;
            metrics.objDelegate = `Main-${fb.delegate}`;
            metrics.objModel = fb.objectModelName;
            metrics.objInitTimeMs = fb.initTimeMs || 0;
          }
        })
        .catch((err) => {
          if (!cancelled) {
            metrics.modelError = err?.message || 'ObjectDetector fallback failed';
          }
        });
    };

    const startParallelLoop = () => {
      if (loopActive || cancelled || !faceDetectorRef.current) return;
      loopActive = true;

      const scheduleNext = (cb) => {
        if (!loopActive || cancelled) return;
        const video = videoRef.current;
        if (video && typeof video.requestVideoFrameCallback === 'function') {
          vfcId = video.requestVideoFrameCallback(() => cb(true));
        } else {
          rafId = requestAnimationFrame(() => cb(false));
        }
      };

      const tick = (fromVideoFrameCallback = false) => {
        if (cancelled || !loopActive) return;
        const video = videoRef.current;

        if (!document.hidden && video && video.readyState >= 2 && video.videoWidth > 0) {
          const nowPerf = performance.now();

          if (fromVideoFrameCallback || video.currentTime !== metrics.lastCamTime) {
            metrics.camFrames += 1;
            metrics.lastCamTime = video.currentTime;
          }

          // 1. Face, Head-Pose & Camera Obstruction Analysis (Main Thread)
          const hasNewFaceFrame =
            fromVideoFrameCallback || video.currentTime !== lastFaceVideoTimeRef.current;
          if (
            faceDetectorRef.current &&
            !isFaceInferringRef.current &&
            nowPerf >= nextFaceAtRef.current &&
            hasNewFaceFrame
          ) {
            isFaceInferringRef.current = true;
            lastFaceVideoTimeRef.current = video.currentTime;
            const t0 = performance.now();
            try {
              const obstruction = sampleObstruction(video, nowPerf);
              const fullRes = faceDetectorRef.current.detectForVideo(video, nextMonotonicFaceTs());
              let combinedFaces = fullRes?.detections || [];

              try {
                const hadFullFrameFace = combinedFaces.length > 0;
                const tileIdx = faceZoomTileRef.current++ % 3;
                const faceCrop = buildAdaptiveFaceCrop(
                  video.videoWidth,
                  video.videoHeight,
                  tileIdx
                );
                metrics.faceTile = faceCrop.scaleLabel;
                const zoomTarget = getFaceZoomContext(
                  faceCrop.resizeWidth,
                  faceCrop.resizeHeight
                );
                if (zoomTarget) {
                  zoomTarget.ctx.drawImage(
                    video,
                    faceCrop.sx,
                    faceCrop.sy,
                    faceCrop.sw,
                    faceCrop.sh,
                    0,
                    0,
                    faceCrop.resizeWidth,
                    faceCrop.resizeHeight
                  );
                  const zoomRes = tileFaceDetectorRef.current
                    ? tileFaceDetectorRef.current.detect(zoomTarget.canvas)
                    : faceDetectorRef.current.detectForVideo(
                        zoomTarget.canvas,
                        nextMonotonicFaceTs()
                      );
                  const minCand =
                    LIVE_DETECTION_CONFIG.minFaceCandidateConfidence ??
                    LIVE_DETECTION_CONFIG.minFaceConfidence;
                  const rawZoom = (zoomRes?.detections || []).filter(
                    (det) => (det?.categories?.[0]?.score ?? 0) >= minCand
                  );
                  const mappedZoom = filterInnerCropSplitFaces(
                    mapCropDetectionsToFrame(rawZoom, faceCrop),
                    combinedFaces,
                    faceCrop,
                    video.videoWidth
                  );
                  if (hadFullFrameFace) {
                    combinedFaces = deduplicateDetections([...combinedFaces, ...mappedZoom], {
                      iouThreshold: 0.22,
                      containmentThreshold: 0.40,
                      centerDistThreshold: 0.48
                    });
                  } else {
                    combinedFaces = [...combinedFaces, ...mappedZoom];
                  }
                }
              } catch {
                // Ignore transient zoom-crop face errors
              }

              processFaceResult(
                combinedFaces,
                performance.now() - t0,
                t0,
                obstruction,
                video.videoWidth,
                video.videoHeight
              );
            } catch {
              // Ignore transient video frame decode errors
            } finally {
              isFaceInferringRef.current = false;
            }
          }

          // 2. Smart Device Detection (Web Worker + Multi-Scale Tiling)
          const hasNewObjFrame =
            fromVideoFrameCallback || video.currentTime !== lastObjVideoTimeRef.current;
          const objDue = nowPerf >= nextObjectAtRef.current && hasNewObjFrame;

          if (objDue) {
            if (isObjectInferringRef.current) {
              if (workerRef.current && lastObjDispatchAt > 0 && nowPerf - lastObjDispatchAt > 1500) {
                isObjectInferringRef.current = false;
                lastObjDispatchAt = 0;
                const staleWorker = workerRef.current;
                workerRef.current = null;
                staleWorker.terminate();
                activateObjectFallback();
              } else {
                metrics.skippedFrames += 1;
              }
            } else if (workerRef.current && workerReady) {
              isObjectInferringRef.current = true;
              lastObjDispatchAt = nowPerf;
              lastObjVideoTimeRef.current = video.currentTime;
              const objCycle = objCycleIndexRef.current++;
              const scaleIdx =
                lockedObjScaleRef.current !== null && objCycle % 4 !== 0
                  ? lockedObjScaleRef.current
                  : objCycle % 4;
              lastObjScaleRef.current = scaleIdx;
              const crop = buildMultiScaleObjectCrop(
                video.videoWidth,
                video.videoHeight,
                scaleIdx
              );
              metrics.objTile = crop.scaleLabel;
              createImageBitmap(video, crop.sx, crop.sy, crop.sw, crop.sh, {
                resizeWidth: crop.resizeWidth,
                resizeHeight: crop.resizeHeight,
                resizeQuality: 'medium'
              })
                .then((bitmap) => {
                  if (cancelled || !workerRef.current) {
                    bitmap.close();
                    isObjectInferringRef.current = false;
                    return;
                  }
                  workerRef.current.postMessage(
                    { type: 'frame', bitmap, ts: performance.now(), crop },
                    [bitmap]
                  );
                })
                .catch(() => {
                  isObjectInferringRef.current = false;
                });
            } else if (fallbackObjectRef.current) {
              isObjectInferringRef.current = true;
              lastObjVideoTimeRef.current = video.currentTime;
              const t0 = performance.now();
              try {
                const scaleIdx =
                  lockedObjScaleRef.current !== null
                    ? lockedObjScaleRef.current
                    : objCycleIndexRef.current++ % 4;
                lastObjScaleRef.current = scaleIdx;
                const crop = buildMultiScaleObjectCrop(
                  video.videoWidth,
                  video.videoHeight,
                  scaleIdx
                );
                const fbTarget = getObjFallbackContext(crop.resizeWidth, crop.resizeHeight);
                let res;
                if (fbTarget) {
                  fbTarget.ctx.drawImage(
                    video,
                    crop.sx,
                    crop.sy,
                    crop.sw,
                    crop.sh,
                    0,
                    0,
                    crop.resizeWidth,
                    crop.resizeHeight
                  );
                  res = fallbackObjectRef.current.detectForVideo(
                    fbTarget.canvas,
                    nextMonotonicObjFallbackTs()
                  );
                } else {
                  res = fallbackObjectRef.current.detectForVideo(
                    video,
                    nextMonotonicObjFallbackTs()
                  );
                }
                const mapped = mapCropDetectionsToFrame(res?.detections || [], crop);
                processObjectResult(mapped, performance.now() - t0, t0);
              } catch {
                // Ignore transient fallback frame errors
              } finally {
                isObjectInferringRef.current = false;
              }
            }
          }

          if (SHOW_DEV_DIAGNOSTICS) {
            const nowMs = Date.now();
            if (nowMs - metrics.lastEmitMs >= 500) {
              const winSec = Math.max(0.5, (nowMs - metrics.winStartMs) / 1000);
              const camFps = Math.round(metrics.camFrames / winSec);
              const faceFps = Math.round(metrics.faceRuns / winSec);
              const objFps = Math.round(metrics.objRuns / winSec);
              metrics.lastEmitMs = nowMs;
              if (winSec >= 2) {
                metrics.winStartMs = nowMs;
                metrics.camFrames = 0;
                metrics.faceRuns = 0;
                metrics.objRuns = 0;
              }
              setDevDiagnostics({
                camFps,
                faceFps,
                objFps,
                avgFace: Math.round(detectionStateRef.current.emaFaceMs || 0),
                p95Face: computeP95(metrics.faceSamples),
                avgObj: Math.round(detectionStateRef.current.emaObjectMs || 0),
                p95Obj: computeP95(metrics.objSamples),
                skipped: metrics.skippedFrames,
                faces: metrics.lastFaces,
                rawFaces: metrics.rawFaces,
                validFaces: metrics.validFaces,
                candFaces: metrics.candFaces,
                confFaces: metrics.confFaces,
                occludedFaces: metrics.occludedFaces,
                rejectedFaces: metrics.rejectedFaces,
                spoofSuspectFaces: metrics.spoofSuspectFaces,
                rawPersons: metrics.rawPersons,
                confPersons: metrics.confPersons,
                staleInferenceCount: metrics.staleInferenceCount,
                faceTile: metrics.faceTile,
                objTile: metrics.objTile,
                faceTracks: metrics.faceTracks,
                hasPartialCandidate: metrics.hasPartialCandidate,
                multiFaceDurationMs: metrics.multiFaceDurationMs,
                lastFaceTs: metrics.lastFaceTs,
                devices: metrics.lastDevices,
                faceScores: metrics.faceScores,
                rawObjectClasses: metrics.rawObjectClasses,
                rejectedObjects: metrics.rejectedObjects,
                deviceLabels: metrics.deviceLabels,
                trackedDevices: metrics.trackedDevices,
                lastDeviceTs: metrics.lastDeviceTs,
                obstructionState: metrics.obstructionState,
                headDirection: metrics.headDirection,
                sideLookSec: metrics.sideLookSec,
                lastWarnSource: metrics.lastWarnSource,
                lastWarnReason: metrics.lastWarnReason,
                lastWarnEventId: metrics.lastWarnEventId,
                confirmationState: metrics.confirmationState,
                recoveryState: metrics.recoveryState,
                lastWarnTs: metrics.lastWarnTs,
                delegate: `${metrics.faceDelegate}/${metrics.objDelegate}`,
                initTimeMs: metrics.initTimeMs,
                objInitTimeMs: metrics.objInitTimeMs,
                faceModel: metrics.faceModel,
                objModel: metrics.objModel,
                modelError: metrics.modelError,
                resolution: `${video.videoWidth}x${video.videoHeight}`
              });
            }
          }
        }

        if (!cancelled && loopActive) {
          scheduleNext(tick);
        }
      };

      scheduleNext(tick);
    };

    const controller = createCameraLifecycleController({
      acquireStream: acquireCameraStream,
      attachStream,
      detachStream,
      onStartLoops: () => {
        if (!cancelled && faceDetectorRef.current) {
          lastFaceVideoTimeRef.current = -1;
          lastObjVideoTimeRef.current = -1;
          nextFaceAtRef.current = 0;
          nextObjectAtRef.current = 0;
          startParallelLoop();
        }
      },
      onStopLoops: () => {
        stopLoops();
      },
      onStateChange: (nextState) => {
        if (!cancelled) {
          setCameraState(nextState);
          statusCallbackRef.current?.(nextState);
        }
      }
    });
    cameraControllerRef.current = controller;

    const handleVisibilityChange = () => {
      if (cancelled) return;
      if (document.visibilityState === 'hidden') {
        controller.stop('visibility_hidden');
      } else if (document.visibilityState === 'visible') {
        controller.start();
      }
    };

    const handlePageHide = () => {
      if (!cancelled) {
        controller.stop('pagehide');
      }
    };

    const handlePageShow = () => {
      if (!cancelled && document.visibilityState === 'visible') {
        controller.start();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);

    const startProctoring = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        if (!cancelled) {
          setCameraState(CAMERA_LIFECYCLE_STATES.CAMERA_ERROR);
          setModelState('error');
          statusCallbackRef.current?.(CAMERA_LIFECYCLE_STATES.CAMERA_ERROR);
        }
        return;
      }

      setModelState('loading');

      try {
        if (document.visibilityState === 'visible') {
          await controller.start();
          if (cancelled) return;
        }

        const faceInfo = await createFaceDetectorSingleton();
        if (cancelled) return;

        faceDetectorRef.current = faceInfo.faceDetector;
        tileFaceDetectorRef.current = faceInfo.tileFaceDetector || null;
        metrics.initTimeMs = faceInfo.initTimeMs;
        metrics.faceDelegate = faceInfo.delegate;
        metrics.faceModel = faceInfo.faceModelName;
        setModelState('ready');
        createFaceEmbedderSingleton()
          .then((embInfo) => {
            if (!cancelled) {
              faceEmbedderRef.current = embInfo.faceEmbedder;
            }
          })
          .catch(() => {
            // Keep monitoring active if optional identity embedder fails to load
          });
        if (controller.getState() === CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE) {
          startParallelLoop();
        }

        const canUseWorker =
          typeof Worker !== 'undefined' && typeof createImageBitmap === 'function';

        if (canUseWorker) {
          try {
            const worker = new Worker(
              new URL('../../workers/proctoringWorker.js', import.meta.url),
              { type: 'module' }
            );
            workerRef.current = worker;

            worker.onmessage = (e) => {
              if (cancelled) return;
              const msg = e.data || {};
              if (msg.type === 'ready') {
                workerReady = true;
                metrics.objDelegate = `Worker-${msg.delegate || 'CPU'}`;
                metrics.objModel = msg.model || 'efficientdet_lite0_int8';
                metrics.objInitTimeMs = msg.initTimeMs || 0;
              } else if (msg.type === 'result') {
                workerConsecutiveErrors = 0;
                isObjectInferringRef.current = false;
                const mapped = msg.crop
                  ? mapCropDetectionsToFrame(msg.objectDetections || [], msg.crop)
                  : (msg.objectDetections || []);
                processObjectResult(mapped, msg.objectMs || 0, msg.ts || performance.now());
              } else if (msg.type === 'frame_error') {
                isObjectInferringRef.current = false;
                workerConsecutiveErrors += 1;
                metrics.modelError = msg.message || 'Worker frame error';
                if (workerConsecutiveErrors >= 2) {
                  worker.terminate();
                  workerRef.current = null;
                  activateObjectFallback();
                }
              } else if (msg.type === 'error') {
                metrics.modelError = msg.message || 'Worker init error';
                worker.terminate();
                workerRef.current = null;
                activateObjectFallback();
              }
            };

            worker.onerror = () => {
              if (cancelled) return;
              metrics.modelError = 'Worker runtime error';
              worker.terminate();
              workerRef.current = null;
              activateObjectFallback();
            };

            worker.postMessage({
              type: 'init',
              config: {
                minScore: DEFAULT_DETECTION_CONFIG.minDeviceKeepConfidence ?? 0.36
              }
            });
            return;
          } catch {
            // Fall through to main-thread fallback
          }
        }

        activateObjectFallback();
      } catch (err) {
        if (!cancelled) {
          const msg = err?.message || 'Proctoring initialization failed';
          metrics.modelError = msg;
          setModelState('error');
          if (SHOW_DEV_DIAGNOSTICS) {
            setDevDiagnostics((prev) => ({
              ...(prev || {
                delegate: 'none',
                resolution: '0x0',
                camFps: 0,
                faceModel: metrics.faceModel,
                objModel: metrics.objModel,
                initTimeMs: 0,
                objInitTimeMs: 0,
                avgFace: 0,
                faceFps: 0,
                faces: 0,
                avgObj: 0,
                p95Obj: 0,
                objFps: 0,
                devices: 0,
                obstructionState: 'CLEAR',
                headDirection: 'UNKNOWN',
                sideLookSec: 0,
                faceScores: [],
                deviceLabels: [],
                lastWarnReason: 'none',
                lastWarnSource: 'NONE',
                lastWarnTs: null
              }),
              modelError: msg
            }));
          }
        }
      }
    };

    startProctoring();

    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      controller.dispose();
      cameraControllerRef.current = null;
      stopAll();
    };
  }, [enabled]);

  if (!enabled) return null;

  const needsReactivation =
    cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_PERMISSION_REQUIRED ||
    cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_ERROR;

  const statusLabel =
    cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE
      ? modelState === 'ready'
        ? 'Camera Active • Local Monitor'
        : modelState === 'error'
        ? 'Monitor Unavailable'
        : 'Loading Monitor...'
      : cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_RESTARTING
      ? 'Restarting Camera...'
      : cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_STOPPING ||
        cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE
      ? 'Camera Paused (Inactive)'
      : cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_PERMISSION_REQUIRED
      ? 'Camera Reactivation Needed'
      : 'Camera Unavailable';

  return (
    <>
      <div className="exam-proctor-pip" aria-live="polite">
        <div className="proctor-pip-status">
          <span
            className={`proctor-dot ${
              cameraState === CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE && modelState !== 'error'
                ? 'live'
                : 'pending'
            }`}
          />
          <span className="text-xxs font-bold">{statusLabel}</span>
        </div>
        {needsReactivation && (
          <button
            type="button"
            onClick={() => cameraControllerRef.current?.start(true)}
            className="btn btn-primary btn-xs w-full mt-1"
            style={{ fontSize: '11px', padding: '4px 8px' }}
          >
            Reactivate Camera
          </button>
        )}
        <video
          ref={videoRef}
          className="proctor-pip-video"
          muted
          playsInline
          autoPlay
        />
        {SHOW_DEV_DIAGNOSTICS && devDiagnostics && (
          <div
            style={{
              fontSize: '10px',
              lineHeight: 1.35,
              padding: '4px 6px',
              background: 'rgba(15, 23, 42, 0.88)',
              color: '#e2e8f0',
              borderRadius: '0 0 8px 8px'
            }}
          >
            <div>
              DEV {devDiagnostics.delegate} | {devDiagnostics.resolution} | Cam {devDiagnostics.camFps}fps | {modelState}
            </div>
            <div>
              Models: {devDiagnostics.faceModel} ({devDiagnostics.initTimeMs}ms) + {devDiagnostics.objModel} ({devDiagnostics.objInitTimeMs}ms)
            </div>
            <div>
              Face: {devDiagnostics.avgFace}ms (p95 {devDiagnostics.p95Face ?? 0}ms, {devDiagnostics.faceFps}fps) | RawF:{devDiagnostics.rawFaces ?? 0} ValidF:{devDiagnostics.validFaces ?? 0} UniqF:{devDiagnostics.faces} CandF:{devDiagnostics.candFaces ?? 0} ConfF:{devDiagnostics.confFaces ?? 0} OccF:{devDiagnostics.occludedFaces ?? 0} | Pers:{devDiagnostics.rawPersons ?? 0}/{devDiagnostics.confPersons ?? 0} | Spoof:{devDiagnostics.spoofSuspectFaces?.length ?? 0} | Partial:{devDiagnostics.hasPartialCandidate ? 'yes' : 'no'}
            </div>
            <div>
              Obj: {devDiagnostics.avgObj}ms (p95 {devDiagnostics.p95Obj}ms, {devDiagnostics.objFps}fps, {devDiagnostics.devices}) | Tiles: F={devDiagnostics.faceTile || 'full'} O={devDiagnostics.objTile || 'full'} | Drop:{devDiagnostics.skipped ?? 0} Stale:{devDiagnostics.staleInferenceCount ?? 0} | MultiDur:{Math.round((devDiagnostics.multiFaceDurationMs || 0) / 100) / 10}s{devDiagnostics.lastFaceTs ? ` | LastF:${devDiagnostics.lastFaceTs}` : ''}
            </div>
            {devDiagnostics.faceTracks?.length > 0 && (
              <div>
                FTracks: {devDiagnostics.faceTracks.map((t) => `${t.trackId}[${t.state}:${t.confidence}${t.isPartial ? ',P' : ''},age:${Math.round((t.ageMs || 0) / 100) / 10}s,exp:${t.expirationCountdownMs ?? 0}ms,box:${JSON.stringify(t.shortBox)},seen:${t.lastSeenMs ? new Date(t.lastSeenMs).toLocaleTimeString() : '-'}]`).join(' ')}
              </div>
            )}
            {devDiagnostics.rejectedFaces?.length > 0 && (
              <div>
                FRej: {devDiagnostics.rejectedFaces.map((r) => `${r.reason}${r.box ? `@${JSON.stringify(r.box)}` : ''}`).join(', ')}
              </div>
            )}
            <div>
              Obs: {devDiagnostics.obstructionState} | Head: {devDiagnostics.headDirection} ({devDiagnostics.sideLookSec}s)
            </div>
            <div>
              FScores: {devDiagnostics.faceScores?.join(', ') || 'none'} | RawObj: {devDiagnostics.rawObjectClasses?.join(', ') || 'none'}
            </div>
            {devDiagnostics.trackedDevices?.length > 0 && (
              <div>
                OTracks: {devDiagnostics.trackedDevices.map((t) => `${t.trackId}(raw:${t.rawClass ?? t.category}${t.rawClassIndex !== null && t.rawClassIndex !== undefined ? `#${t.rawClassIndex}` : ''},norm:${t.normalizedClass ?? t.category},trk:${t.category}:${t.confidence},hits:${t.consecutiveHits},${t.stability},box:${JSON.stringify(t.shortBox)})`).join(' | ')}{devDiagnostics.lastDeviceTs ? ` | Last:${devDiagnostics.lastDeviceTs}` : ''}
              </div>
            )}
            {devDiagnostics.rejectedObjects?.length > 0 && (
              <div>
                ORej: {devDiagnostics.rejectedObjects.map((r) => `${r.rawClass || 'dup'}${r.rawClassIndex !== null && r.rawClassIndex !== undefined ? `#${r.rawClassIndex}` : ''}:${r.rawConfidence ?? '-'}->${r.reason}`).join(', ')}
              </div>
            )}
            <div>
              Warn: {devDiagnostics.lastWarnReason} ({devDiagnostics.lastWarnSource}{devDiagnostics.lastWarnEventId ? `, ${devDiagnostics.lastWarnEventId}` : ''}) | {devDiagnostics.confirmationState || 'IDLE'} / {devDiagnostics.recoveryState || 'STABLE'} | Popup:{activeWarning ? 'OPEN' : 'CLOSED'}{devDiagnostics.lastWarnTs ? ` @ ${devDiagnostics.lastWarnTs}` : ''}
            </div>
            {devDiagnostics.modelError !== 'none' && (
              <div>Err: {devDiagnostics.modelError}</div>
            )}
          </div>
        )}
      </div>

      {activeWarning && (
        <div className="cheating-warning-toast" role="alert" aria-live="assertive">
          <div className="cheating-warning-icon">⚠️</div>
          <div className="cheating-warning-body">
            <strong className="cheating-warning-title">{activeWarning.title}</strong>
            <p className="cheating-warning-msg">
              <strong>Reason:</strong> {activeWarning.reason}
            </p>
            {extraReasons.map((extra) => (
              <p key={extra.eventType} className="cheating-warning-msg">
                <strong>Also:</strong> {extra.reason}
              </p>
            ))}
          </div>
          <button
            type="button"
            className="cheating-warning-dismiss"
            onClick={() => {
              popupSchedulerRef.current?.dismissCurrent();
            }}
            aria-label="Dismiss warning"
          >
            ×
          </button>
        </div>
      )}
    </>
  );
}
