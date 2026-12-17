import { useEffect, useRef, useState } from 'react';
import {
  createFaceDetectorSingleton,
  createObjectDetectorFallback
} from '../../services/proctoringModelService.js';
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
import {
  CAMERA_LIFECYCLE_STATES,
  createCameraLifecycleController
} from '../../utils/cameraLifecycle.js';

const IS_DEV = Boolean(import.meta.env?.DEV);
const OBSTRUCTION_SAMPLE_W = 64;
const OBSTRUCTION_SAMPLE_H = 48;
const POPUP_DURATION_MS = 2000;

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
  const workerRef = useRef(null);
  const fallbackObjectRef = useRef(null);
  const detectionStateRef = useRef(createInitialDetectionState());

  const isFaceInferringRef = useRef(false);
  const isObjectInferringRef = useRef(false);
  const lastFaceVideoTimeRef = useRef(-1);
  const lastObjVideoTimeRef = useRef(-1);
  const nextFaceAtRef = useRef(0);
  const nextObjectAtRef = useRef(0);
  const warningTimerRef = useRef(null);
  const statusCallbackRef = useRef(onPermissionStatusChange);

  useEffect(() => {
    statusCallbackRef.current = onPermissionStatusChange;
  }, [onPermissionStatusChange]);

  const [cameraState, setCameraState] = useState(CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE);
  const [modelState, setModelState] = useState('idle');
  const [activeWarning, setActiveWarning] = useState(null);
  const [extraReasons, setExtraReasons] = useState([]);
  const [devDiagnostics, setDevDiagnostics] = useState(null);

  const showWarningToast = (primaryWarning, allWarnings = []) => {
    if (!primaryWarning) return;
    setActiveWarning(primaryWarning);
    setExtraReasons(allWarnings.slice(1));
    if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
    warningTimerRef.current = setTimeout(() => {
      setActiveWarning(null);
      setExtraReasons([]);
    }, POPUP_DURATION_MS);
  };

  useEffect(() => {
    if (!enabled) {
      cameraControllerRef.current?.dispose();
      cameraControllerRef.current = null;
      return () => {};
    }

    let cancelled = false;
    let rafId = null;
    let vfcId = null;
    let loopActive = false;
    detectionStateRef.current = createInitialDetectionState();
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
      objSamples: [],
      lastEmitMs: 0,
      lastCamTime: -1,
      lastFaces: 0,
      lastDevices: 0,
      faceScores: [],
      deviceLabels: [],
      trackedDevices: [],
      lastDeviceTs: null,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: 'UNKNOWN',
      sideLookSec: 0,
      lastWarnSource: 'NONE',
      lastWarnReason: 'none',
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
      if (warningTimerRef.current) {
        clearTimeout(warningTimerRef.current);
        warningTimerRef.current = null;
      }
      setActiveWarning(null);
      setExtraReasons([]);
      isFaceInferringRef.current = false;
      isObjectInferringRef.current = false;
    };

    const stopAll = () => {
      stopLoops();
      if (warningTimerRef.current) clearTimeout(warningTimerRef.current);
      if (workerRef.current) {
        workerRef.current.terminate();
        workerRef.current = null;
      }
      faceDetectorRef.current = null;
      fallbackObjectRef.current = null;
    };

    const objCycleIndexRef = { current: 0 };
    const lastObjScaleRef = { current: 0 };
    const lockedObjScaleRef = { current: null };
    const faceCycleIndexRef = { current: 0 };
    const faceZoomTileRef = { current: 0 };
    let lockFaceZoom = false;
    let workerReady = false;
    let lastObjDispatchAt = 0;
    let workerConsecutiveErrors = 0;
    let lastFaceDetectTs = 0;
    let lastObjFallbackTs = 0;
    let lastObstructionAt = 0;
    let faceZoomCanvas = null;
    let faceZoomCtx = null;
    let objFallbackCanvas = null;
    let objFallbackCtx = null;
    let obsCanvas = null;
    let obsCtx = null;

    const getFaceZoomContext = (w, h) => {
      if (!faceZoomCanvas) {
        faceZoomCanvas = document.createElement('canvas');
        faceZoomCanvas.width = w;
        faceZoomCanvas.height = h;
        faceZoomCtx = faceZoomCanvas.getContext('2d', { willReadFrequently: false });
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
      if (nowPerf - lastObstructionAt < 450) return null;
      lastObstructionAt = nowPerf;
      try {
        if (!obsCanvas) {
          obsCanvas = document.createElement('canvas');
          obsCanvas.width = OBSTRUCTION_SAMPLE_W;
          obsCanvas.height = OBSTRUCTION_SAMPLE_H;
          obsCtx = obsCanvas.getContext('2d', { willReadFrequently: true });
        }
        if (!obsCtx) return null;
        obsCtx.drawImage(video, 0, 0, OBSTRUCTION_SAMPLE_W, OBSTRUCTION_SAMPLE_H);
        const img = obsCtx.getImageData(0, 0, OBSTRUCTION_SAMPLE_W, OBSTRUCTION_SAMPLE_H);
        return analyzeFrameObstruction(img.data, OBSTRUCTION_SAMPLE_W, OBSTRUCTION_SAMPLE_H);
      } catch {
        return null;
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
      obstruction = null
    ) => {
      const result = evaluateDetectionFrame({
        faces: faceDetections,
        objects: null,
        obstruction,
        cameraReady: true,
        nowMs: Date.now(),
        faceFrameTs: frameStartPerf,
        state: detectionStateRef.current,
        config: DEFAULT_DETECTION_CONFIG
      });

      const isWarmup = metrics.faceRuns < 2;
      const effectiveFaceMs = isWarmup ? Math.min(faceMs, 25) : faceMs;
      const prevFaceEma = detectionStateRef.current.emaFaceMs || effectiveFaceMs;
      result.nextState.emaFaceMs = prevFaceEma * 0.5 + effectiveFaceMs * 0.5;
      detectionStateRef.current = result.nextState;
      nextFaceAtRef.current =
        frameStartPerf +
        computeFaceIntervalMs(result.nextState.emaFaceMs, DEFAULT_DETECTION_CONFIG);

      metrics.faceRuns += 1;
      metrics.lastFaces = result.faceCount;
      metrics.faceScores = result.faceScores;
      metrics.obstructionState = result.obstructionState;
      metrics.headDirection = result.headDirection;
      metrics.sideLookSec = Math.round((result.sideLookElapsedMs || 0) / 1000);

      if (result.shouldWarn && result.primaryWarning) {
        metrics.lastWarnSource = result.warningSource;
        metrics.lastWarnReason = result.primaryWarning.reason;
        metrics.lastWarnTs = new Date().toLocaleTimeString();
        showWarningToast(result.primaryWarning, result.activeWarnings);
      }
    };

    const processObjectResult = (objectDetections, objectMs, objectTs = performance.now()) => {
      const result = evaluateDetectionFrame({
        faces: null,
        objects: objectDetections,
        cameraReady: true,
        nowMs: Date.now(),
        objectFrameTs: objectTs,
        state: detectionStateRef.current,
        config: DEFAULT_DETECTION_CONFIG
      });

      const prevObjEma = detectionStateRef.current.emaObjectMs || objectMs;
      result.nextState.emaObjectMs = prevObjEma * 0.7 + objectMs * 0.3;
      detectionStateRef.current = result.nextState;
      nextObjectAtRef.current =
        performance.now() +
        computeObjectIntervalMs(result.nextState.emaObjectMs, DEFAULT_DETECTION_CONFIG);

      metrics.objRuns += 1;
      metrics.lastDevices = result.deviceCount;
      metrics.deviceLabels = result.deviceLabels;
      metrics.trackedDevices = result.trackedDevices || [];
      if (result.lastDeviceDetectedAtMs) {
        metrics.lastDeviceTs = new Date(result.lastDeviceDetectedAtMs).toLocaleTimeString();
      }
      lockedObjScaleRef.current =
        (result.trackedDevices?.length || 0) > 0 ? lastObjScaleRef.current : null;
      metrics.objSamples.push(objectMs);
      if (metrics.objSamples.length > 30) metrics.objSamples.shift();

      if (result.shouldWarn && result.primaryWarning) {
        metrics.lastWarnSource = result.warningSource;
        metrics.lastWarnReason = result.primaryWarning.reason;
        metrics.lastWarnTs = new Date().toLocaleTimeString();
        showWarningToast(result.primaryWarning, result.activeWarnings);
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
              const faceCycle = faceCycleIndexRef.current++;

              if (combinedFaces.length === 0 || lockFaceZoom || faceCycle % 20 === 0) {
                try {
                  const hadFullFrameFace = combinedFaces.length > 0;
                  const tileIdx = faceZoomTileRef.current++ % 3;
                  const faceCrop = buildAdaptiveFaceCrop(
                    video.videoWidth,
                    video.videoHeight,
                    tileIdx
                  );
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
                    const zoomRes = faceDetectorRef.current.detectForVideo(
                      zoomTarget.canvas,
                      nextMonotonicFaceTs()
                    );
                    const rawZoom = (zoomRes?.detections || []).filter((det) => {
                      const score = det?.categories?.[0]?.score ?? 0;
                      if (score < DEFAULT_DETECTION_CONFIG.minFaceConfidence) return false;
                      if (!hadFullFrameFace || !det?.boundingBox) return true;
                      const b = det.boundingBox;
                      const x1 = Number(b.originX ?? 0);
                      const y1 = Number(b.originY ?? 0);
                      const x2 = x1 + Number(b.width ?? 0);
                      const y2 = y1 + Number(b.height ?? 0);
                      // Exclude partial faces clipped by the zoom crop edge when full-frame already sees the user
                      return (
                        x1 > 4 &&
                        y1 > 4 &&
                        x2 < faceCrop.resizeWidth - 4 &&
                        y2 < faceCrop.resizeHeight - 4
                      );
                    });
                    const mappedZoom = mapCropDetectionsToFrame(rawZoom, faceCrop);
                    if (hadFullFrameFace) {
                      combinedFaces = deduplicateDetections([...combinedFaces, ...mappedZoom], {
                        iouThreshold: 0.20,
                        containmentThreshold: 0.35,
                        centerDistThreshold: 0.75
                      });
                    } else {
                      combinedFaces = [...combinedFaces, ...mappedZoom];
                    }
                    const reliableFaces = combinedFaces.filter(
                      (det) =>
                        (det?.categories?.[0]?.score ?? 0) >=
                        DEFAULT_DETECTION_CONFIG.minSecondaryFaceConfidence
                    );
                    const dedupedCount = deduplicateDetections(reliableFaces, {
                      iouThreshold: DEFAULT_DETECTION_CONFIG.faceIouThreshold,
                      containmentThreshold: DEFAULT_DETECTION_CONFIG.faceContainmentThreshold,
                      centerDistThreshold: DEFAULT_DETECTION_CONFIG.faceCenterDistThreshold
                    }).length;
                    lockFaceZoom = dedupedCount > 1;
                  }
                } catch {
                  lockFaceZoom = false;
                }
              } else {
                lockFaceZoom = false;
              }

              processFaceResult(combinedFaces, performance.now() - t0, t0, obstruction);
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
              createImageBitmap(video, crop.sx, crop.sy, crop.sw, crop.sh, {
                resizeWidth: crop.resizeWidth,
                resizeHeight: crop.resizeHeight,
                resizeQuality: scaleIdx === 0 ? 'low' : 'medium'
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

          if (IS_DEV) {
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
                avgObj: Math.round(detectionStateRef.current.emaObjectMs || 0),
                p95Obj: computeP95(metrics.objSamples),
                skipped: metrics.skippedFrames,
                faces: metrics.lastFaces,
                devices: metrics.lastDevices,
                faceScores: metrics.faceScores,
                deviceLabels: metrics.deviceLabels,
                trackedDevices: metrics.trackedDevices,
                lastDeviceTs: metrics.lastDeviceTs,
                obstructionState: metrics.obstructionState,
                headDirection: metrics.headDirection,
                sideLookSec: metrics.sideLookSec,
                lastWarnSource: metrics.lastWarnSource,
                lastWarnReason: metrics.lastWarnReason,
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
        metrics.initTimeMs = faceInfo.initTimeMs;
        metrics.faceDelegate = faceInfo.delegate;
        metrics.faceModel = faceInfo.faceModelName;
        setModelState('ready');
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
          if (IS_DEV) {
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
        {IS_DEV && devDiagnostics && (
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
              Face: {devDiagnostics.avgFace}ms ({devDiagnostics.faceFps}fps, {devDiagnostics.faces}) | Obj: {devDiagnostics.avgObj}ms (p95 {devDiagnostics.p95Obj}ms, {devDiagnostics.objFps}fps, {devDiagnostics.devices})
            </div>
            <div>
              Obs: {devDiagnostics.obstructionState} | Head: {devDiagnostics.headDirection} ({devDiagnostics.sideLookSec}s)
            </div>
            <div>
              FScores: {devDiagnostics.faceScores?.join(', ') || 'none'} | Objs: {devDiagnostics.deviceLabels?.join(', ') || 'none'}
            </div>
            {devDiagnostics.trackedDevices?.length > 0 && (
              <div>
                Track: {devDiagnostics.trackedDevices[0].trackId} ({devDiagnostics.trackedDevices[0].category}:{devDiagnostics.trackedDevices[0].confidence}) | Hits:{devDiagnostics.trackedDevices[0].consecutiveHits} | {devDiagnostics.trackedDevices[0].stability} | Box:{JSON.stringify(devDiagnostics.trackedDevices[0].shortBox)}{devDiagnostics.lastDeviceTs ? ` | Last:${devDiagnostics.lastDeviceTs}` : ''}
              </div>
            )}
            <div>
              Warn: {devDiagnostics.lastWarnReason} ({devDiagnostics.lastWarnSource}){devDiagnostics.lastWarnTs ? ` @ ${devDiagnostics.lastWarnTs}` : ''}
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
              setActiveWarning(null);
              setExtraReasons([]);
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
