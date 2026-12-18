import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  CAMERA_MONITORING_STATES,
  DETECTION_LIMITATIONS,
  OBJECT_DETECTOR_ALLOWLIST,
  SUPPORTED_DEVICE_CLASSES,
  WARNING_EVENT_TYPES
} from '../src/utils/detection/modelRegistry.js';
import { deduplicateDetections } from '../src/utils/detection/spatialDeduplication.js';
import {
  OBSTRUCTION_STATES,
  analyzeFrameObstruction
} from '../src/utils/detection/obstructionAnalyzer.js';
import {
  HEAD_DIRECTIONS,
  estimateHorizontalHeadDirection
} from '../src/utils/detection/headPoseEstimator.js';
import { FACE_TRACK_STATES } from '../src/utils/detection/faceTracker.js';
import {
  buildAdaptiveFaceCrop,
  buildMultiScaleObjectCrop,
  computeObjectIntervalMs,
  mapCropDetectionsToFrame
} from '../src/utils/detection/frameScheduler.js';
import {
  IDENTITY_STATES,
  createInitialIdentityState,
  evaluateIdentitySample,
  isFaceQualitySufficientForIdentity,
  resetIdentityState
} from '../src/utils/detection/identityVerifier.js';
import {
  createInitialDetectionState,
  evaluateDetectionFrame
} from '../src/utils/detection/warningManager.js';

const forwardKeypoints = () => [
  { x: 0.42, y: 0.40 }, // rightEye
  { x: 0.58, y: 0.40 }, // leftEye
  { x: 0.50, y: 0.50 }, // noseTip centered
  { x: 0.50, y: 0.62 }  // mouth
];

const leftLookKeypoints = () => [
  { x: 0.42, y: 0.40 },
  { x: 0.58, y: 0.40 },
  { x: 0.41, y: 0.50 } // yawRatio = (0.41 - 0.50) / 0.16 = -0.5625 <= -0.34
];

const rightLookKeypoints = () => [
  { x: 0.42, y: 0.40 },
  { x: 0.58, y: 0.40 },
  { x: 0.59, y: 0.50 } // yawRatio = (0.59 - 0.50) / 0.16 = +0.5625 >= +0.34
];

const lookingDownKeypoints = () => [
  { x: 0.42, y: 0.42 },
  { x: 0.58, y: 0.42 },
  { x: 0.50, y: 0.59 } // vertical shift only, horizontal yawRatio = 0
];

const lookingUpKeypoints = () => [
  { x: 0.42, y: 0.42 },
  { x: 0.58, y: 0.42 },
  { x: 0.50, y: 0.41 } // vertical shift only, horizontal yawRatio = 0
];

const face = (score = 0.9, box = { originX: 200, originY: 120, width: 120, height: 120 }, keypoints = forwardKeypoints()) => ({
  categories: [{ score }],
  boundingBox: box,
  keypoints
});

const obj = (categoryName, score = 0.8, box = { originX: 300, originY: 220, width: 70, height: 110 }) => ({
  categories: [{ categoryName, score }],
  boundingBox: box
});

const makeSolidFrame = (w, h, r, g, b) => {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
};

const makeTexturedDimFrame = (w, h) => {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      // Dim room (mean ~18) with clear edge/checkerboard texture
      const v = (x + y) % 4 === 0 ? 34 : 10;
      buf[idx] = v;
      buf[idx + 1] = v;
      buf[idx + 2] = v;
      buf[idx + 3] = 255;
    }
  }
  return buf;
};

test('model registry documents React Web MediaPipe alternative and COCO tablet limitation', () => {
  assert.deepEqual(SUPPORTED_DEVICE_CLASSES, ['cell phone', 'laptop', 'tv', 'remote']);
  assert.deepEqual(OBJECT_DETECTOR_ALLOWLIST, ['cell phone', 'laptop', 'tv', 'remote', 'person']);
  assert.ok(DETECTION_LIMITATIONS.some((l) => l.includes('ML Kit')));
  assert.ok(DETECTION_LIMITATIONS.some((l) => l.toLowerCase().includes('tablet')));
});

test('1, 7, 8, 9, 10: one person, normal hand/body movement, looking up, and looking down NEVER warn', () => {
  let state = createInitialDetectionState();
  const frames = [
    face(0.9, { originX: 220, originY: 120, width: 120, height: 120 }, forwardKeypoints()),
    face(0.91, { originX: 190, originY: 100, width: 170, height: 170 }, forwardKeypoints()),
    face(0.84, { originX: 260, originY: 150, width: 80, height: 80 }, forwardKeypoints()),
    face(0.86, { originX: 110, originY: 150, width: 115, height: 115 }, lookingDownKeypoints()),
    face(0.87, { originX: 350, originY: 160, width: 115, height: 115 }, lookingUpKeypoints())
  ];

  frames.forEach((f, idx) => {
    const res = evaluateDetectionFrame({
      faces: [f],
      objects: [],
      obstruction: { state: OBSTRUCTION_STATES.CLEAR },
      cameraReady: true,
      nowMs: 10000 + idx * 1000,
      state
    });
    state = res.nextState;
    assert.equal(res.activeWarnings.length, 0);
    assert.equal(res.shouldWarn, false);
  });
});

test('2, 3: two or more faces trigger MULTIPLE_FACES_DETECTED after time-based confirmation and suppress repeated popups', () => {
  let state = createInitialDetectionState();
  // Frame 1 -> creates CANDIDATE tracks (must NOT trigger yet)
  const frame1 = evaluateDetectionFrame({
    faces: [
      face(0.9, { originX: 50, originY: 100, width: 100, height: 100 }),
      face(0.82, { originX: 340, originY: 110, width: 95, height: 95 })
    ],
    objects: [],
    nowMs: 10000,
    state
  });
  state = frame1.nextState;
  assert.equal(frame1.candidateFaceCount, 2);
  assert.equal(frame1.confirmedMultipleFaces, false);
  assert.equal(frame1.shouldWarn, false);

  // Frame 2 after 150ms (>=120ms fast confirm for >=0.68 faces) -> confirms and warns ONCE
  const frame2 = evaluateDetectionFrame({
    faces: [
      face(0.9, { originX: 50, originY: 100, width: 100, height: 100 }),
      face(0.85, { originX: 340, originY: 110, width: 95, height: 95 }),
      face(0.76, { originX: 480, originY: 120, width: 85, height: 85 })
    ],
    objects: [],
    nowMs: 10150,
    state
  });
  state = frame2.nextState;
  assert.equal(frame2.confirmedFaceCount, 2);
  assert.equal(frame2.confirmedMultipleFaces, true);
  assert.equal(frame2.primaryWarning.eventType, WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED);
  assert.equal(frame2.shouldWarn, true);

  // Continuous frames (at 5s, 10s later) -> MUST NOT re-trigger repeated popups!
  const frame3 = evaluateDetectionFrame({
    faces: [
      face(0.9, { originX: 52, originY: 100, width: 100, height: 100 }),
      face(0.85, { originX: 342, originY: 110, width: 95, height: 95 }),
      face(0.78, { originX: 482, originY: 120, width: 85, height: 85 })
    ],
    objects: [],
    nowMs: 15000,
    state
  });
  assert.equal(frame3.confirmedMultipleFaces, true);
  assert.equal(frame3.shouldWarn, false);
});

test('4, 5, 6: smartphone, tablet, and laptop trigger SMART_DEVICE_DETECTED with exact category; unrelated objects ignored', () => {
  const phoneRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('cell phone', 0.72)],
    nowMs: 10000,
    state: createInitialDetectionState()
  });
  assert.equal(phoneRes.primaryWarning.eventType, WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED);
  assert.equal(phoneRes.primaryWarning.reason, 'Smart device detected.');

  const laptopRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('laptop', 0.68)],
    nowMs: 20000,
    state: createInitialDetectionState()
  });
  assert.equal(laptopRes.primaryWarning.reason, 'Smart device detected.');

  const tabletRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('tablet', 0.70)],
    nowMs: 30000,
    state: createInitialDetectionState()
  });
  assert.equal(tabletRes.primaryWarning.reason, 'Smart device detected.');

  const bookRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('book', 0.95), obj('cup', 0.9)],
    nowMs: 40000,
    state: createInitialDetectionState()
  });
  assert.equal(bookRes.confirmedSmartDevice, false);
  assert.equal(bookRes.activeWarnings.length, 0);
});

test('11, 12, 13: short glances do not warn; continuous 10s left or right looking triggers ABNORMAL_SIDE_LOOKING and resets on forward', () => {
  assert.equal(estimateHorizontalHeadDirection(face(0.9, undefined, leftLookKeypoints())).direction, HEAD_DIRECTIONS.LEFT);
  assert.equal(estimateHorizontalHeadDirection(face(0.9, undefined, rightLookKeypoints())).direction, HEAD_DIRECTIONS.RIGHT);
  assert.equal(estimateHorizontalHeadDirection(face(0.9, undefined, forwardKeypoints())).direction, HEAD_DIRECTIONS.FORWARD);

  // Short 4-second left glance -> resets when returning forward
  let state = createInitialDetectionState();
  let res = evaluateDetectionFrame({ faces: [face(0.9, undefined, leftLookKeypoints())], nowMs: 10000, state });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, leftLookKeypoints())], nowMs: 14000, state });
  state = res.nextState;
  assert.equal(res.confirmedSideLooking, false);

  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, forwardKeypoints())], nowMs: 14500, state });
  state = res.nextState;
  assert.equal(state.sideLookSinceMs, null);

  // Continuous 7s right-looking -> does not warn at 6.9s, triggers ABNORMAL_SIDE_LOOKING at 7.0s
  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, rightLookKeypoints())], nowMs: 20000, state });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, rightLookKeypoints())], nowMs: 26900, state });
  state = res.nextState;
  assert.equal(res.confirmedSideLooking, false);
  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, rightLookKeypoints())], nowMs: 27000, state });
  assert.equal(res.confirmedSideLooking, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING);
  assert.equal(res.primaryWarning.reason, 'Look properly.');
});

test('FACE_COVERED triggers when person body is present, camera is clear, and face is covered for >= 2.5s', () => {
  let state = createInitialDetectionState();
  const personBox = { originX: 180, originY: 60, width: 280, height: 400 };

  // Confirm person body first (2 hits, >= 400ms) while face is covered (0 faces)
  let res = evaluateDetectionFrame({
    faces: [],
    objects: [obj('person', 0.89, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 10000,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedFaceCovered, false);

  res = evaluateDetectionFrame({
    faces: [],
    objects: [obj('person', 0.91, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 10500,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedPersonCount, 1);
  assert.equal(res.confirmedFaceCovered, false);

  // >= 2500ms with person present and 0 faces -> triggers FACE_COVERED (not NO_PERSON_DETECTED)
  res = evaluateDetectionFrame({
    faces: [],
    objects: [obj('person', 0.90, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 13100,
    state
  });
  assert.equal(res.confirmedFaceCovered, true);
  assert.equal(res.confirmedNoPerson, false);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.FACE_COVERED);
  assert.equal(res.primaryWarning.reason, 'Face is covered.');
  assert.equal(res.shouldWarn, true);

  // Split/occluded face fragments inside 1 person body must NOT trigger MULTIPLE_FACES_DETECTED
  let splitState = createInitialDetectionState();
  let sRes = evaluateDetectionFrame({
    faces: [
      face(0.75, { originX: 250, originY: 110, width: 90, height: 110 }),
      face(0.52, { originX: 310, originY: 130, width: 70, height: 95 })
    ],
    objects: [obj('person', 0.90, personBox)],
    nowMs: 1000,
    state: splitState
  });
  splitState = sRes.nextState;
  sRes = evaluateDetectionFrame({
    faces: [
      face(0.76, { originX: 250, originY: 110, width: 90, height: 110 }),
      face(0.53, { originX: 310, originY: 130, width: 70, height: 95 })
    ],
    objects: [obj('person', 0.91, personBox)],
    nowMs: 1500,
    state: splitState
  });
  assert.equal(sRes.confirmedMultipleFaces, false);
  assert.equal(sRes.shouldWarn, false);

  // Hand covering face while BlazeFace still outputs a degraded centered box (0.45) -> FACE_COVERED
  let covState = createInitialDetectionState();
  let covRes = evaluateDetectionFrame({
    faces: [face(0.45, { originX: 250, originY: 120, width: 120, height: 120 })],
    objects: [obj('person', 0.90, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 1000,
    state: covState
  });
  covState = covRes.nextState;
  assert.equal(covRes.confirmedFaceCovered, false);

  covRes = evaluateDetectionFrame({
    faces: [face(0.46, { originX: 250, originY: 120, width: 120, height: 120 })],
    objects: [obj('person', 0.91, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 2300,
    state: covState
  });
  assert.equal(covRes.confirmedFaceCovered, true);
  assert.equal(covRes.primaryWarning.eventType, WARNING_EVENT_TYPES.FACE_COVERED);
  assert.equal(covRes.primaryWarning.reason, 'Face is covered.');
});

test('14, 15, 16, 17, 18: no-person, camera covered by hand/object, poor lighting, and camera-not-ready behave accurately', () => {
  // Hand/finger/paper covering camera -> uniform flat frame
  const handObs = analyzeFrameObstruction(makeSolidFrame(64, 48, 160, 120, 100), 64, 48);
  assert.equal(handObs.state, OBSTRUCTION_STATES.COVERED);

  const darkCoverObs = analyzeFrameObstruction(makeSolidFrame(64, 48, 5, 5, 5), 64, 48);
  assert.equal(darkCoverObs.state, OBSTRUCTION_STATES.COVERED);

  // Poor lighting with scene edges -> POOR_LIGHTING (NOT COVERED)
  const poorLightObs = analyzeFrameObstruction(makeTexturedDimFrame(64, 48), 64, 48);
  assert.equal(poorLightObs.state, OBSTRUCTION_STATES.POOR_LIGHTING);

  // Camera covered for >= 2.5s triggers CAMERA_COVERED
  let state = createInitialDetectionState();
  let res = evaluateDetectionFrame({ faces: [], obstruction: handObs, cameraReady: true, nowMs: 10000, state });
  state = res.nextState;
  assert.equal(res.confirmedCameraCovered, false);
  res = evaluateDetectionFrame({ faces: [], obstruction: handObs, cameraReady: true, nowMs: 12600, state });
  assert.equal(res.confirmedCameraCovered, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.CAMERA_COVERED);
  assert.equal(res.primaryWarning.reason, 'Camera appears to be covered.');

  // Poor lighting with 0 faces must NOT trigger NO_PERSON_DETECTED or CAMERA_COVERED
  state = createInitialDetectionState();
  res = evaluateDetectionFrame({ faces: [], obstruction: poorLightObs, cameraReady: true, nowMs: 10000, state });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [], obstruction: poorLightObs, cameraReady: true, nowMs: 20000, state });
  assert.equal(res.confirmedNoPerson, false);
  assert.equal(res.confirmedCameraCovered, false);

  // Leaving clear camera view for >= 5s triggers NO_PERSON_DETECTED
  state = createInitialDetectionState();
  res = evaluateDetectionFrame({ faces: [], obstruction: { state: OBSTRUCTION_STATES.CLEAR }, cameraReady: true, nowMs: 10000, state });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [], obstruction: { state: OBSTRUCTION_STATES.CLEAR }, cameraReady: true, nowMs: 15100, state });
  assert.equal(res.confirmedNoPerson, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.NO_PERSON_DETECTED);

  // Camera not ready -> never warns
  state = createInitialDetectionState();
  res = evaluateDetectionFrame({ faces: [], obstruction: handObs, cameraReady: false, nowMs: 50000, state });
  assert.equal(res.activeWarnings.length, 0);
});

test('duplicate face boxes, low-confidence 0.43 phone, repeated object cooldown, warning recovery, and ModuleFactory worker config', () => {
  // 1. One face with duplicate overlapping boxes merges to 1 face
  const dupBoxes = [
    face(0.84, { originX: 220, originY: 120, width: 130, height: 130 }),
    face(0.62, { originX: 235, originY: 132, width: 110, height: 110 })
  ];
  assert.equal(deduplicateDetections(dupBoxes).length, 1);

  // 2. One real face (0.84) + 1-frame weak noise (0.34 or single-frame 0.40) never triggers MULTIPLE_FACES_DETECTED
  let state = createInitialDetectionState();
  for (let i = 0; i < 6; i += 1) {
    const res = evaluateDetectionFrame({
      faces: [
        face(0.84, { originX: 220, originY: 120, width: 130, height: 130 }),
        face(0.34, { originX: 40, originY: 60, width: 60, height: 60 }) // below 0.36 candidate threshold
      ],
      objects: [obj('cell phone', 0.43)], // Weak 0.43 phone must also be ignored
      nowMs: 10000 + i * 100,
      state
    });
    state = res.nextState;
    assert.equal(res.confirmedMultipleFaces, false);
    assert.equal(res.confirmedSmartDevice, false);
    assert.equal(res.shouldWarn, false);
  }

  // 3. Repeated phone detections suppress duplicate popups during continuous episode and clear when removed
  state = createInitialDetectionState();
  const r1 = evaluateDetectionFrame({
    faces: [face(0.88)],
    objects: [obj('cell phone', 0.72)],
    nowMs: 20000,
    state
  });
  assert.equal(r1.shouldWarn, true);
  state = r1.nextState;

  const r2 = evaluateDetectionFrame({
    faces: [face(0.88)],
    objects: [obj('cell phone', 0.74)],
    nowMs: 25000, // Even >4s later, same continuous episode must NOT re-trigger popup
    state
  });
  assert.equal(r2.shouldWarn, false);
  state = r2.nextState;

  // Phone removed -> track expires (>1200ms) and episode clears (>1000ms clearHoldMs)
  let cleared = evaluateDetectionFrame({
    faces: [face(0.88)],
    objects: [],
    nowMs: 26500,
    state
  });
  state = cleared.nextState;
  cleared = evaluateDetectionFrame({
    faces: [face(0.88)],
    objects: [],
    nowMs: 27700,
    state
  });
  assert.equal(cleared.activeWarnings.length, 0);
  assert.equal(cleared.nextState.warningEpisodes.SMART_DEVICE_DETECTED.active, false);

  // 4. Verify worker uses ES module WASM loader (second arg `true`) to avoid "ModuleFactory not set"
  const workerSrc = fs.readFileSync(new URL('../src/workers/proctoringWorker.js', import.meta.url), 'utf8');
  assert.ok(workerSrc.includes('FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT, true)'));
  const serviceSrc = fs.readFileSync(new URL('../src/services/proctoringModelService.js', import.meta.url), 'utf8');
  assert.ok(serviceSrc.includes('withVisionModuleFallback'));
});

test('object tracker maintains phone stability across rear-facing confidence dips, movement, missed frames, and clears on removal', () => {
  let state = createInitialDetectionState();

  // Frame 1: Phone enters (front/rear) at 0.56 -> tracking (not confirmed yet until 3 hits or >=0.65)
  let res = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('cell phone', 0.56, { originX: 280, originY: 200, width: 70, height: 120 })],
    nowMs: 10000,
    state
  });
  state = res.nextState;
  assert.equal(res.trackedDevices.length, 1);
  assert.equal(res.trackedDevices[0].trackId, 'dev_1');
  assert.equal(res.confirmedSmartDevice, false);

  // Frame 2: Tilted/rear phone dips to 0.41 -> hysteresis keeps dev_1 alive!
  res = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('cell phone', 0.41, { originX: 290, originY: 205, width: 68, height: 118 })],
    nowMs: 10100,
    state
  });
  state = res.nextState;
  assert.equal(res.trackedDevices[0].trackId, 'dev_1');
  assert.equal(res.trackedDevices[0].consecutiveHits, 2);

  // Frame 3: Phone moves slightly at 0.52 -> 3rd hit confirms SMART_DEVICE_DETECTED
  res = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('cell phone', 0.52, { originX: 302, originY: 210, width: 68, height: 116 })],
    nowMs: 10200,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedSmartDevice, true);
  assert.equal(res.shouldWarn, true);
  assert.equal(res.trackedDevices[0].stability, 'confirmed');

  // Frames 4-5: Temporary missed frames (2 frames) -> track holds steady
  for (let m = 1; m <= 2; m += 1) {
    res = evaluateDetectionFrame({
      faces: [face(0.9)],
      objects: [],
      nowMs: 10200 + m * 100,
      state
    });
    state = res.nextState;
    assert.equal(res.confirmedSmartDevice, true);
    assert.equal(res.trackedDevices[0].stability, 'holding');
  }

  // Frame 6: Phone recovers after missed frames -> stays same trackId dev_1
  res = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('cell phone', 0.48, { originX: 305, originY: 212, width: 66, height: 115 })],
    nowMs: 10500,
    state
  });
  state = res.nextState;
  assert.equal(res.trackedDevices[0].trackId, 'dev_1');
  assert.equal(res.trackedDevices[0].stability, 'confirmed');

  // Phone genuinely disappears (>1200ms TTL) -> track expires and clears cleanly
  res = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [],
    nowMs: 12000,
    state
  });
  assert.equal(res.trackedDevices.length, 0);
  assert.equal(res.confirmedSmartDevice, false);
});

test('ordinary rectangular objects and weak 0.43 detections never start a device track, while multiple devices track separately', () => {
  let state = createInitialDetectionState();
  const ordinary = [
    obj('book', 0.95),
    obj('notebook', 0.9),
    obj('wallet', 0.85),
    obj('calculator', 0.88),
    obj('mirror', 0.8),
    obj('cell phone', 0.43) // below 0.50 entry threshold
  ];
  for (let i = 0; i < 5; i += 1) {
    const res = evaluateDetectionFrame({
      faces: [face(0.9)],
      objects: ordinary,
      nowMs: 30000 + i * 100,
      state
    });
    state = res.nextState;
    assert.equal(res.trackedDevices.length, 0);
    assert.equal(res.confirmedSmartDevice, false);
  }

  // Multiple distinct devices (phone + laptop) track with distinct IDs
  const multi = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [
      obj('cell phone', 0.72, { originX: 60, originY: 200, width: 60, height: 110 }),
      obj('laptop', 0.78, { originX: 360, originY: 160, width: 200, height: 150 })
    ],
    nowMs: 40000,
    state: createInitialDetectionState()
  });
  assert.equal(multi.trackedDevices.length, 2);
  assert.notEqual(multi.trackedDevices[0].trackId, multi.trackedDevices[1].trackId);
  assert.equal(multi.confirmedSmartDevice, true);
});

test('partial half-visible faces from left/right edges are tracked, confirmed, survive brief occlusion, and clear on exit', () => {
  let state = createInitialDetectionState();

  // Primary complete face + half-visible face entering from left edge (x=0, conf=0.44)
  let res = evaluateDetectionFrame({
    faces: [
      face(0.89, { originX: 250, originY: 120, width: 130, height: 130 }),
      face(0.44, { originX: 0, originY: 140, width: 65, height: 110 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 10000,
    state
  });
  state = res.nextState;
  assert.equal(res.uniqueFaceCount, 2);
  assert.equal(res.hasPartialCandidate, true);
  assert.equal(res.shouldWarn, false); // Candidate only on first frame

  // 400ms later (>=350ms confirmDurationMs): partial face from left edge confirms!
  res = evaluateDetectionFrame({
    faces: [
      face(0.90, { originX: 252, originY: 120, width: 130, height: 130 }),
      face(0.46, { originX: 4, originY: 142, width: 68, height: 112 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 10400,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedFaceCount, 2);
  assert.equal(res.confirmedMultipleFaces, true);
  assert.equal(res.shouldWarn, true);

  // Brief occlusion (1 missed frame for 2nd face) -> held as TEMPORARILY_OCCLUDED,
  // MUST NOT count as currently visible face; episode enters RECOVERING without repeat popup
  res = evaluateDetectionFrame({
    faces: [face(0.88, { originX: 252, originY: 120, width: 130, height: 130 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 10800,
    state
  });
  state = res.nextState;
  assert.equal(res.rawFaceCount, 1);
  assert.equal(res.uniqueFaceCount, 1);
  assert.equal(res.confirmedFaceCount, 1);
  assert.equal(res.occludedFaceCount, 1);
  assert.equal(res.confirmedMultipleFaces, false);
  assert.equal(res.shouldWarn, false);
  assert.equal(res.nextState.warningEpisodes.MULTIPLE_FACES_DETECTED.status, 'RECOVERING');

  // Second person leaves (>1200ms missing + >1500ms clearHoldMs) -> episode clears cleanly
  res = evaluateDetectionFrame({
    faces: [face(0.88, { originX: 252, originY: 120, width: 130, height: 130 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 12200,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedFaceCount, 1);

  res = evaluateDetectionFrame({
    faces: [face(0.88, { originX: 252, originY: 120, width: 130, height: 130 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 13800,
    state
  });
  assert.equal(res.nextState.warningEpisodes.MULTIPLE_FACES_DETECTED.active, false);

  // Right-edge partial face (x=585, w=55 -> x2=640) also detected & confirmed
  let rightState = createInitialDetectionState();
  rightState = evaluateDetectionFrame({
    faces: [
      face(0.88, { originX: 220, originY: 120, width: 130, height: 130 }),
      face(0.45, { originX: 585, originY: 135, width: 55, height: 105 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 20000,
    state: rightState
  }).nextState;
  const rightConfirmed = evaluateDetectionFrame({
    faces: [
      face(0.89, { originX: 220, originY: 120, width: 130, height: 130 }),
      face(0.47, { originX: 580, originY: 135, width: 60, height: 108 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 20400,
    state: rightState
  });
  assert.equal(rightConfirmed.confirmedFaceCount, 2);
  assert.equal(rightConfirmed.confirmedMultipleFaces, true);
  assert.equal(rightConfirmed.shouldWarn, true);
});

test('micro-noise boxes are filtered, close shoulder-peeking half-face is preserved, and adaptive face crops cover edges', () => {
  // 1. Tiny micro-noise box (10x10) or sliver (5x80) never creates a second track
  let state = createInitialDetectionState();
  for (let i = 0; i < 4; i += 1) {
    const res = evaluateDetectionFrame({
      faces: [
        face(0.90, { originX: 220, originY: 120, width: 140, height: 140 }),
        face(0.55, { originX: 40, originY: 80, width: 10, height: 10 }),
        face(0.55, { originX: 500, originY: 80, width: 6, height: 90 })
      ],
      frameWidth: 640,
      frameHeight: 480,
      nowMs: 10000 + i * 200,
      state
    });
    state = res.nextState;
    assert.equal(res.uniqueFaceCount, 1);
    assert.equal(res.confirmedMultipleFaces, false);
  }

  // 2. Shoulder-peeking half-face close to large primary face is NOT merged by 0.35 centerDistThreshold
  const closePair = [
    face(0.92, { originX: 220, originY: 120, width: 200, height: 200 }),
    face(0.45, { originX: 130, originY: 170, width: 85, height: 105 })
  ];
  assert.equal(
    deduplicateDetections(closePair, {
      iouThreshold: 0.25,
      containmentThreshold: 0.45,
      centerDistThreshold: 0.35
    }).length,
    2
  );

  // 3. Adaptive left/right face crops cover edge-to-center and 74% upper vertical span
  const leftCrop = buildAdaptiveFaceCrop(640, 480, 1);
  const rightCrop = buildAdaptiveFaceCrop(640, 480, 2);
  assert.equal(leftCrop.sx, 0);
  assert.ok(leftCrop.sw >= 360);
  assert.ok(leftCrop.sh >= 350);
  assert.equal(rightCrop.sx + rightCrop.sw, 640);
  assert.ok(rightCrop.sh >= 350);
});

test('Part 5 & 6: 6-state face tracker (PARTIALLY_VISIBLE, TEMPORARILY_OCCLUDED), independent warning states, and eventId stability', () => {
  let state = createInitialDetectionState();

  // 1. Partial face from left edge transitions CANDIDATE -> PARTIALLY_VISIBLE
  let res = evaluateDetectionFrame({
    faces: [
      face(0.91, { originX: 250, originY: 120, width: 130, height: 130 }),
      face(0.46, { originX: 0, originY: 140, width: 65, height: 110 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 10000,
    state
  });
  state = res.nextState;
  assert.equal(res.faceTracks[1].state, FACE_TRACK_STATES.CANDIDATE);

  res = evaluateDetectionFrame({
    faces: [
      face(0.91, { originX: 250, originY: 120, width: 130, height: 130 }),
      face(0.48, { originX: 2, originY: 140, width: 68, height: 112 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 10400,
    state
  });
  state = res.nextState;
  assert.equal(res.faceTracks[1].state, FACE_TRACK_STATES.PARTIALLY_VISIBLE);
  assert.equal(res.confirmedMultipleFaces, true);
  const firstEventId = res.primaryWarning.eventId;
  assert.ok(firstEventId);

  // 2. Temporary occlusion while primary face remains visible -> TEMPORARILY_OCCLUDED
  // Episode enters RECOVERING and retains eventId during clear-hold without counting occluded track as visible
  res = evaluateDetectionFrame({
    faces: [face(0.90, { originX: 250, originY: 120, width: 130, height: 130 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 10800,
    state
  });
  state = res.nextState;
  const occludedTrack = res.faceTracks.find((t) => t.trackId === 'face_2');
  assert.equal(occludedTrack.state, FACE_TRACK_STATES.TEMPORARILY_OCCLUDED);
  assert.equal(res.confirmedFaceCount, 1);
  assert.equal(res.uniqueFaceCount, 1);
  assert.equal(res.nextState.warningEpisodes.MULTIPLE_FACES_DETECTED.eventId, firstEventId);
  assert.equal(res.nextState.warningEpisodes.MULTIPLE_FACES_DETECTED.status, 'RECOVERING');
  assert.equal(res.shouldWarn, false);

  // 3. Camera unavailable & Model unavailable never classify as cheating
  const camDown = evaluateDetectionFrame({
    faces: [],
    objects: [],
    cameraReady: false,
    modelReady: true,
    nowMs: 20000,
    state: createInitialDetectionState()
  });
  assert.equal(camDown.confirmedCameraUnavailable, true);
  assert.equal(camDown.cheatingDetected, false);
  assert.equal(camDown.activeWarnings.length, 0);

  const modelDown = evaluateDetectionFrame({
    faces: [],
    objects: [],
    cameraReady: true,
    modelReady: false,
    nowMs: 21000,
    state: createInitialDetectionState()
  });
  assert.equal(modelDown.confirmedModelUnavailable, true);
  assert.equal(modelDown.cheatingDetected, false);
  assert.equal(modelDown.activeWarnings.length, 0);
});

test('Recording failure regressions: partial face 0.38, duplicate RawF:2, RawF:1 with occluded track, stale track expiry, remote != cell phone, and scheduler speed', () => {
  // 1 & 3. RawF:2 with duplicate overlapping boxes around ONE face -> ValidF:1, UniqF:1, NEVER warns
  let state = createInitialDetectionState();
  let res = evaluateDetectionFrame({
    faces: [
      face(0.92, { originX: 380, originY: 110, width: 130, height: 135 }),
      face(0.71, { originX: 386, originY: 115, width: 120, height: 128 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 1000,
    state
  });
  state = res.nextState;
  assert.equal(res.rawFaceCount, 2);
  assert.equal(res.validFaceCount, 1);
  assert.equal(res.uniqueFaceCount, 1);
  assert.equal(res.confirmedMultipleFaces, false);
  assert.ok(res.rejectedFaces.some((r) => r.reason.startsWith('dedup_merged')));

  // 1b. Two distinct people where left person is partial (conf=0.38, touching x=0)
  // Must NOT be dropped by a 0.42 mismatch: RawF:2, ValidF:2, UniqF:2
  res = evaluateDetectionFrame({
    faces: [
      face(0.92, { originX: 380, originY: 110, width: 130, height: 135 }),
      face(0.38, { originX: 0, originY: 145, width: 72, height: 115 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 1200,
    state
  });
  state = res.nextState;
  assert.equal(res.rawFaceCount, 2);
  assert.equal(res.validFaceCount, 2);
  assert.equal(res.uniqueFaceCount, 2);

  // Confirm partial face after 400ms when confidence rises to 0.50 -> ConfF:2, warns ONCE
  res = evaluateDetectionFrame({
    faces: [
      face(0.93, { originX: 380, originY: 110, width: 130, height: 135 }),
      face(0.50, { originX: 0, originY: 145, width: 74, height: 115 })
    ],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 1600,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedFaceCount, 2);
  assert.equal(res.shouldWarn, true);
  const faceEvtId = res.primaryWarning.eventId;

  // 2 & 4. RawF:1 with two established tracks -> 2nd track becomes TEMPORARILY_OCCLUDED
  // Must NOT count as currently visible (UniqF:1, ConfF:1, OccF:1) and must NOT repeat popup
  res = evaluateDetectionFrame({
    faces: [face(0.94, { originX: 380, originY: 110, width: 130, height: 135 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 2000,
    state
  });
  state = res.nextState;
  assert.equal(res.rawFaceCount, 1);
  assert.equal(res.uniqueFaceCount, 1);
  assert.equal(res.confirmedFaceCount, 1);
  assert.equal(res.occludedFaceCount, 1);
  assert.equal(res.confirmedMultipleFaces, false);
  assert.equal(res.shouldWarn, false);
  const occTrack = res.faceTracks.find((t) => t.state === FACE_TRACK_STATES.TEMPORARILY_OCCLUDED);
  assert.ok(occTrack);
  assert.ok(occTrack.expirationCountdownMs > 0);

  // 5 & 13. Stale track expires after >1200ms and warning recovers cleanly after clearHoldMs
  res = evaluateDetectionFrame({
    faces: [face(0.94, { originX: 380, originY: 110, width: 130, height: 135 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 3300,
    state
  });
  state = res.nextState;
  assert.equal(res.faceTracks.length, 1);
  assert.equal(res.occludedFaceCount, 0);

  res = evaluateDetectionFrame({
    faces: [face(0.94, { originX: 380, originY: 110, width: 130, height: 135 })],
    frameWidth: 640,
    frameHeight: 480,
    nowMs: 3600,
    state
  });
  state = res.nextState;
  assert.equal(res.nextState.warningEpisodes.MULTIPLE_FACES_DETECTED.status, 'IDLE');
  assert.notEqual(faceEvtId, null);

  // 8 & 9. Remote control raw class (0.67, index 75) MUST preserve 'remote' and NEVER become 'cell phone' or warn
  let objState = createInitialDetectionState();
  const remoteRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [{
      categories: [{ categoryName: 'remote', index: 75, score: 0.67 }],
      boundingBox: { originX: 160, originY: 180, width: 55, height: 110 }
    }],
    nowMs: 5000,
    state: objState
  });
  assert.equal(remoteRes.trackedDevices.length, 1);
  assert.equal(remoteRes.trackedDevices[0].category, 'remote');
  assert.equal(remoteRes.trackedDevices[0].rawClass, 'remote');
  assert.equal(remoteRes.trackedDevices[0].rawClassIndex, 75);
  assert.equal(remoteRes.trackedDevices[0].normalizedClass, 'remote');
  assert.equal(remoteRes.confirmedSmartDevice, false);
  assert.equal(remoteRes.shouldWarn, false);

  // 6, 7, 10, 12. Rear-facing phone confidence fluctuations (0.52 -> 0.39 -> 0.56) keep same track and warn once
  let phoneState = createInitialDetectionState();
  let pRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.52, { originX: 160, originY: 180, width: 65, height: 120 })],
    nowMs: 10000,
    state: phoneState
  });
  phoneState = pRes.nextState;
  assert.equal(pRes.shouldWarn, false);

  pRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.39, { originX: 165, originY: 182, width: 64, height: 118 })],
    nowMs: 10150,
    state: phoneState
  });
  phoneState = pRes.nextState;
  assert.equal(pRes.trackedDevices[0].trackId, 'dev_1');
  assert.equal(pRes.trackedDevices[0].consecutiveHits, 2);

  pRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.56, { originX: 168, originY: 184, width: 64, height: 118 })],
    nowMs: 10300,
    state: phoneState
  });
  phoneState = pRes.nextState;
  assert.equal(pRes.confirmedSmartDevice, true);
  assert.equal(pRes.shouldWarn, true);

  pRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.72, { originX: 170, originY: 184, width: 64, height: 118 })],
    nowMs: 10450,
    state: phoneState
  });
  assert.equal(pRes.confirmedSmartDevice, true);
  assert.equal(pRes.shouldWarn, false); // Repeated popup suppressed

  // 11. Scheduler & worker optimization checks: no 1.35x post-inference sleep, lite0 primary, <=320 crop
  assert.equal(computeObjectIntervalMs(270), 0);
  const fullCrop = buildMultiScaleObjectCrop(640, 480, 0);
  assert.ok(fullCrop.resizeWidth <= 320);
  const workerSrc = fs.readFileSync('src/workers/proctoringWorker.js', 'utf8');
  assert.ok(
    workerSrc.indexOf('MODEL_URLS.OBJECT_LITE0_INT8') <
    workerSrc.indexOf('MODEL_URLS.OBJECT_LITE2_INT8')
  );
});

test('Phase 2-8 redesign: independent person tracking, photo-on-screen spoof suppression, tile coordinate mapping, out-of-order rejection, and partial obstruction', () => {
  // 1. Face inside a detected phone/TV screen must NOT trigger MULTIPLE_FACES_DETECTED
  let state = createInitialDetectionState();
  let res = evaluateDetectionFrame({
    faces: [
      face(0.93, { originX: 300, originY: 110, width: 130, height: 135 }),
      face(0.84, { originX: 85, originY: 170, width: 52, height: 58 })
    ],
    objects: [
      obj('person', 0.88, { originX: 220, originY: 80, width: 260, height: 390 }),
      obj('cell phone', 0.78, { originX: 65, originY: 145, width: 92, height: 155 })
    ],
    nowMs: 1000,
    faceFrameTs: 1000,
    objectFrameTs: 1000,
    state
  });
  state = res.nextState;

  // Confirm faces on second frame while phone display still contains 2nd face
  res = evaluateDetectionFrame({
    faces: [
      face(0.94, { originX: 300, originY: 110, width: 130, height: 135 }),
      face(0.85, { originX: 85, originY: 170, width: 52, height: 58 })
    ],
    objects: [
      obj('person', 0.90, { originX: 220, originY: 80, width: 260, height: 390 }),
      obj('cell phone', 0.80, { originX: 65, originY: 145, width: 92, height: 155 })
    ],
    nowMs: 1500,
    faceFrameTs: 1500,
    objectFrameTs: 1500,
    state
  });
  state = res.nextState;
  assert.equal(res.confirmedFaceCount, 2);
  assert.equal(res.spoofSuspectFaces.length, 1);
  assert.equal(res.confirmedMultipleFaces, false);
  assert.equal(res.confirmedSmartDevice, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED);

  // 2. Out-of-order stale inference frames are rejected and counted
  res = evaluateDetectionFrame({
    faces: [face(0.91), face(0.90, { originX: 40, originY: 100, width: 90, height: 95 })],
    objects: [],
    nowMs: 1600,
    faceFrameTs: 900,
    objectFrameTs: 900,
    state
  });
  assert.equal(res.staleInferenceCount, 1);

  // 3. Tile coordinate conversion & cross-tile duplicate removal across left/right tiles
  const leftTile = buildMultiScaleObjectCrop(640, 480, 2);
  const rightTile = buildMultiScaleObjectCrop(640, 480, 3);
  assert.equal(leftTile.sy, 0);
  assert.equal(leftTile.sh, 480);
  assert.equal(rightTile.sy, 0);
  assert.equal(rightTile.sh, 480);

  const detFromLeft = mapCropDetectionsToFrame([
    obj('cell phone', 0.81, { originX: 270, originY: 100, width: 40, height: 60 })
  ], leftTile);
  const detFromRight = mapCropDetectionsToFrame([
    obj('cell phone', 0.76, { originX: 12, originY: 100, width: 40, height: 60 })
  ], rightTile);
  const mergedCrossTile = deduplicateDetections([...detFromLeft, ...detFromRight], {
    iouThreshold: 0.35,
    containmentThreshold: 0.55,
    centerDistThreshold: 0.35
  });
  assert.equal(mergedCrossTile.length, 1);

  // 4. Partial camera obstruction & blurry frame detection
  const w = 64;
  const h = 48;
  const partialBuf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const idx = (y * w + x) * 4;
      const v = x < 48 ? 15 : (y % 4 === 0 ? 180 : 60);
      partialBuf[idx] = v;
      partialBuf[idx + 1] = v;
      partialBuf[idx + 2] = v;
      partialBuf[idx + 3] = 255;
    }
  }
  const partialObs = analyzeFrameObstruction(partialBuf, w, h);
  assert.ok(
    partialObs.state === OBSTRUCTION_STATES.PARTIALLY_COVERED ||
    partialObs.state === OBSTRUCTION_STATES.COVERED
  );

  // 5. Custom phone detector labels ('phone_back', 'phone_side') normalize to 'cell phone'
  // while preserving rawClass, and COCO 'remote' remains 'remote'
  let customState = createInitialDetectionState();
  const customBackRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [
      {
        detectorSource: 'custom_phone',
        categories: [{ categoryName: 'phone_back', index: 1, score: 0.74 }],
        boundingBox: { originX: 120, originY: 180, width: 65, height: 120 }
      },
      {
        detectorSource: 'coco_efficientdet',
        categories: [{ categoryName: 'remote', index: 75, score: 0.71 }],
        boundingBox: { originX: 420, originY: 180, width: 55, height: 115 }
      }
    ],
    nowMs: 3000,
    state: customState
  });
  const customTrack = customBackRes.trackedDevices.find((t) => t.rawClass === 'phone_back');
  const remoteTrack = customBackRes.trackedDevices.find((t) => t.rawClass === 'remote');
  assert.ok(customTrack);
  assert.equal(customTrack.normalizedClass, 'cell phone');
  assert.equal(customTrack.category, 'cell phone');
  assert.equal(customTrack.isCheatingDevice, true);
  assert.ok(remoteTrack);
  assert.equal(remoteTrack.normalizedClass, 'remote');
  assert.equal(remoteTrack.isCheatingDevice, false);
  assert.equal(customBackRes.confirmedSmartDevice, true);
  assert.equal(customBackRes.shouldWarn, true);
});

test('Feature 1 & 2: Participant identity verification (all 9 scenarios) and repeating cheating warning reminders (all 10 scenarios)', () => {
  const makeEmbedding = (seed, dim = 16) => {
    const vec = new Float32Array(dim);
    for (let i = 0; i < dim; i += 1) {
      vec[i] = Math.sin((i + 1) * seed);
    }
    let norm = 0;
    for (let i = 0; i < dim; i += 1) norm += vec[i] * vec[i];
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < dim; i += 1) vec[i] /= norm;
    return vec;
  };

  const origVec = makeEmbedding(1.0);
  const origMovedVec = makeEmbedding(1.05); // Slight expression/pose variation (high similarity)
  const otherPersonVec = makeEmbedding(4.2); // Orthogonal / different person

  // 1. Multi-sample enrollment (4 good-quality samples) -> stays UNINITIALIZED until 4 samples, then MATCHED
  let idState = createInitialIdentityState();
  idState = evaluateIdentitySample({ state: idState, embedding: origVec, qualityOk: true, nowMs: 1000, trackId: 't1' });
  assert.equal(idState.status, IDENTITY_STATES.UNINITIALIZED);
  assert.equal(idState.referenceEmbedding, null);
  idState = evaluateIdentitySample({ state: idState, embedding: origVec, qualityOk: true, nowMs: 1600, trackId: 't1' });
  idState = evaluateIdentitySample({ state: idState, embedding: origMovedVec, qualityOk: true, nowMs: 2200, trackId: 't1' });
  idState = evaluateIdentitySample({ state: idState, embedding: origVec, qualityOk: true, nowMs: 2800, trackId: 't1' });
  assert.equal(idState.status, IDENTITY_STATES.MATCHED);
  assert.ok(idState.referenceEmbedding);

  // 5. Same participant moving closer / slight movement -> MATCHED
  idState = evaluateIdentitySample({ state: idState, embedding: origMovedVec, qualityOk: true, nowMs: 3400, trackId: 't1' });
  assert.equal(idState.status, IDENTITY_STATES.MATCHED);

  // 2-4, 6-8, 11-12: Quality gates reject left/right turn, looking down (pitch), too far (<64px),
  // poor lighting, blurry image, covered/partial face, low confidence, and 0-face failure without overwriting reference
  const goodBox = { originX: 200, originY: 100, width: 120, height: 120 };
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.9, missedFrames: 0, isPartial: false, boundingBox: goodBox },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.LEFT
    }),
    false
  );
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.9, missedFrames: 0, isPartial: false, boundingBox: goodBox },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.RIGHT
    }),
    false
  );
  // Looking down (steep vertical pitch: nose near bottom of eye-mouth span -> pitchRatio > 0.95)
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: {
        confidence: 0.9,
        missedFrames: 0,
        isPartial: false,
        boundingBox: goodBox,
        keypoints: [
          { x: 240, y: 120 }, // right eye
          { x: 280, y: 120 }, // left eye
          { x: 260, y: 179 }, // nose tip pushed down
          { x: 260, y: 180 }  // mouth
        ]
      },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.FORWARD
    }),
    false
  );
  // Moving farther away (<64px)
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.9, missedFrames: 0, isPartial: false, boundingBox: { originX: 200, originY: 100, width: 48, height: 48 } },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.FORWARD
    }),
    false
  );
  // Different/poor lighting & blurry frame
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.9, missedFrames: 0, isPartial: false, boundingBox: goodBox },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.POOR_LIGHTING,
      headDirection: HEAD_DIRECTIONS.FORWARD
    }),
    false
  );
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.9, missedFrames: 0, isPartial: false, boundingBox: goodBox },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.FORWARD,
      isBlurry: true
    }),
    false
  );
  // Temporarily covering face & poor-quality confidence
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.9, missedFrames: 0, isPartial: true, boundingBox: goodBox },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.FACE_COVERED,
      headDirection: HEAD_DIRECTIONS.FORWARD
    }),
    false
  );
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: { confidence: 0.7, missedFrames: 0, isPartial: false, boundingBox: goodBox },
      faceCount: 1,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.FORWARD
    }),
    false
  );
  // Temporary face detection failure (0 faces)
  assert.equal(
    isFaceQualitySufficientForIdentity({
      faceTrack: null,
      faceCount: 0,
      obstructionState: OBSTRUCTION_STATES.CLEAR,
      headDirection: HEAD_DIRECTIONS.FORWARD
    }),
    false
  );

  idState = evaluateIdentitySample({ state: idState, embedding: null, qualityOk: false, nowMs: 4000 });
  assert.equal(idState.status, IDENTITY_STATES.UNCERTAIN);
  assert.equal(idState.consecutiveMismatches, 0);
  assert.ok(idState.referenceEmbedding); // Original reference preserved

  // 9. Another person replaces participant -> MISMATCH_SUSPECTED until 5 consecutive mismatches over >= 2800ms -> PARTICIPANT_CHANGED
  idState = evaluateIdentitySample({ state: idState, embedding: otherPersonVec, qualityOk: true, nowMs: 5000, trackId: 't2' });
  assert.equal(idState.status, IDENTITY_STATES.MISMATCH_SUSPECTED);
  idState = evaluateIdentitySample({ state: idState, embedding: otherPersonVec, qualityOk: true, nowMs: 5700, trackId: 't2' });
  assert.equal(idState.status, IDENTITY_STATES.MISMATCH_SUSPECTED);
  idState = evaluateIdentitySample({ state: idState, embedding: otherPersonVec, qualityOk: true, nowMs: 6400, trackId: 't2' });
  assert.equal(idState.status, IDENTITY_STATES.MISMATCH_SUSPECTED);
  idState = evaluateIdentitySample({ state: idState, embedding: otherPersonVec, qualityOk: true, nowMs: 7100, trackId: 't2' });
  assert.equal(idState.status, IDENTITY_STATES.MISMATCH_SUSPECTED);
  idState = evaluateIdentitySample({ state: idState, embedding: otherPersonVec, qualityOk: true, nowMs: 7800, trackId: 't2' });
  assert.equal(idState.status, IDENTITY_STATES.PARTICIPANT_CHANGED);

  // 10. Reference is NEVER overwritten by the second person; when original returns, requires 2 consecutive matches to recover
  idState = evaluateIdentitySample({ state: idState, embedding: origVec, qualityOk: true, nowMs: 8500, trackId: 't3' });
  assert.equal(idState.status, IDENTITY_STATES.PARTICIPANT_CHANGED);
  idState = evaluateIdentitySample({ state: idState, embedding: origVec, qualityOk: true, nowMs: 9100, trackId: 't3' });
  assert.equal(idState.status, IDENTITY_STATES.MATCHED);
  assert.equal(idState.consecutiveMismatches, 0);

  // resetIdentityState clears memory cleanly
  const clearedId = resetIdentityState();
  assert.equal(clearedId.referenceEmbedding, null);
  assert.equal(clearedId.status, IDENTITY_STATES.UNINITIALIZED);

  // Repeating Warnings: continuous phone -> initial trigger, reminder after 6000ms, stops on recovery
  let wState = createInitialDetectionState();
  const phoneBox = { originX: 280, originY: 200, width: 70, height: 120 };
  let wRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.78, phoneBox)],
    nowMs: 10000,
    state: wState
  });
  wState = wRes.nextState;
  assert.equal(wRes.shouldWarn, true);
  assert.equal(wRes.primaryWarning.eventType, WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED);
  const evt1 = wRes.primaryWarning.eventId;

  // Before reminder interval (3s later) -> suppressed
  wRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.79, phoneBox)],
    nowMs: 13000,
    state: wState
  });
  wState = wRes.nextState;
  assert.equal(wRes.shouldWarn, false);

  // At reminder interval (6s after 10000 -> 16000) -> reminder fires with SAME eventId
  wRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.80, phoneBox)],
    nowMs: 16000,
    state: wState
  });
  wState = wRes.nextState;
  assert.equal(wRes.shouldWarn, true);
  assert.equal(wRes.primaryWarning.eventId, evt1);
  assert.equal(wRes.primaryWarning.isReminder, true);

  // Phone removed (>1200ms track TTL + >1000ms clearHoldMs) -> stops repeating & clears to IDLE
  wRes = evaluateDetectionFrame({ faces: [face(0.92)], objects: [], nowMs: 18000, state: wState });
  wState = wRes.nextState;
  wRes = evaluateDetectionFrame({ faces: [face(0.92)], objects: [], nowMs: 19500, state: wState });
  wState = wRes.nextState;
  assert.equal(wRes.nextState.warningEpisodes.SMART_DEVICE_DETECTED.status, 'IDLE');
  assert.equal(wRes.shouldWarn, false);

  // Phone reappears -> starts a NEW warning cycle with new eventId
  wRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('cell phone', 0.81, phoneBox)],
    nowMs: 20500,
    state: wState
  });
  assert.equal(wRes.shouldWarn, true);
  assert.notEqual(wRes.primaryWarning.eventId, evt1);

  // PARTICIPANT_CHANGED warning fires when PARTICIPANT_CHANGED with 1 visible face
  const mismatchRes = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [],
    identity: { status: IDENTITY_STATES.PARTICIPANT_CHANGED, lastSimilarity: 0.41 },
    nowMs: 30000,
    state: createInitialDetectionState()
  });
  assert.equal(mismatchRes.confirmedParticipantChanged, true);
  assert.equal(mismatchRes.primaryWarning.eventType, WARNING_EVENT_TYPES.PARTICIPANT_CHANGED);
  assert.equal(mismatchRes.primaryWarning.title, 'PARTICIPANT CHANGED');
  assert.equal(
    mismatchRes.primaryWarning.reason,
    'The person in front of the camera does not match the registered participant.'
  );
});

test('Issue 1 Camera states: NO_PERSON_DETECTED, FACE_OBSTRUCTED, FACE_NOT_VISIBLE, CAMERA_OBSTRUCTED, CAMERA_UNAVAILABLE', () => {
  const personBox = { originX: 180, originY: 60, width: 280, height: 400 };
  const clippedTopPersonBox = { originX: 180, originY: 0, width: 280, height: 400 };

  // 1 & 8. Person leaves -> stale/occluded person track must NEVER trigger FACE_OBSTRUCTED, and after 5s triggers NO_PERSON_DETECTED
  let state = createInitialDetectionState();
  let res = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('person', 0.9, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 1000,
    state
  });
  state = res.nextState;
  res = evaluateDetectionFrame({
    faces: [face(0.92)],
    objects: [obj('person', 0.9, personBox)],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 1500,
    state
  });
  state = res.nextState;
  assert.equal(res.cameraMonitoringState, CAMERA_MONITORING_STATES.CLEAR);

  // Person leaves completely (0 faces, 0 objects). Even during occluded person track TTL (1.2s) and up to 5s, never FACE_OBSTRUCTED
  for (const t of [2000, 2600, 3500, 4500]) {
    res = evaluateDetectionFrame({
      faces: [],
      objects: [],
      obstruction: { state: OBSTRUCTION_STATES.CLEAR },
      cameraReady: true,
      nowMs: t,
      state
    });
    state = res.nextState;
    assert.equal(res.confirmedFaceCovered, false);
  }
  // 5. Temporarily disappears (< 5s) -> grace period (no NO_PERSON_DETECTED yet)
  assert.equal(res.confirmedNoPerson, false);

  // >= 5s with nobody visible -> NO_PERSON_DETECTED (never FACE_OBSTRUCTED)
  res = evaluateDetectionFrame({
    faces: [],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    cameraReady: true,
    nowMs: 7200,
    state
  });
  assert.equal(res.confirmedNoPerson, true);
  assert.equal(res.confirmedFaceCovered, false);
  assert.equal(res.cameraMonitoringState, CAMERA_MONITORING_STATES.NO_PERSON_DETECTED);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.NO_PERSON_DETECTED);

  // 4. Person present, face clipped outside frame / blurry -> FACE_NOT_VISIBLE, NOT FACE_OBSTRUCTED
  let fnvState = createInitialDetectionState();
  for (const t of [1000, 1500, 3200]) {
    const fnvRes = evaluateDetectionFrame({
      faces: [],
      objects: [obj('person', 0.9, clippedTopPersonBox)],
      obstruction: { state: OBSTRUCTION_STATES.CLEAR },
      cameraReady: true,
      nowMs: t,
      state: fnvState
    });
    fnvState = fnvRes.nextState;
    assert.equal(fnvRes.confirmedFaceCovered, false);
    if (t === 3200) {
      assert.equal(fnvRes.cameraMonitoringState, CAMERA_MONITORING_STATES.FACE_NOT_VISIBLE);
    }
  }

  // Blurry scene with person present and 0 faces -> FACE_NOT_VISIBLE, NOT FACE_OBSTRUCTED
  let blurState = createInitialDetectionState();
  for (const t of [1000, 1500, 3200]) {
    const blurRes = evaluateDetectionFrame({
      faces: [],
      objects: [obj('person', 0.9, personBox)],
      obstruction: { state: OBSTRUCTION_STATES.CLEAR, isBlurry: true },
      cameraReady: true,
      nowMs: t,
      state: blurState
    });
    blurState = blurRes.nextState;
    assert.equal(blurRes.confirmedFaceCovered, false);
    if (t === 3200) {
      assert.equal(blurRes.cameraMonitoringState, CAMERA_MONITORING_STATES.FACE_NOT_VISIBLE);
    }
  }

  // 3. Confirmed person inside frame with genuinely covered face -> FACE_OBSTRUCTED
  let obsState = createInitialDetectionState();
  for (const t of [1000, 1500, 3000]) {
    const obsRes = evaluateDetectionFrame({
      faces: [],
      objects: [obj('person', 0.9, personBox)],
      obstruction: { state: OBSTRUCTION_STATES.CLEAR, isBlurry: false },
      cameraReady: true,
      nowMs: t,
      state: obsState
    });
    obsState = obsRes.nextState;
    if (t === 3000) {
      assert.equal(obsRes.confirmedFaceCovered, true);
      assert.equal(obsRes.cameraMonitoringState, CAMERA_MONITORING_STATES.FACE_OBSTRUCTED);
      assert.equal(obsRes.primaryWarning.title, 'FACE OBSTRUCTED');
    }
  }

  // 6. Camera disconnected -> CAMERA_UNAVAILABLE
  const camDown = evaluateDetectionFrame({
    faces: [],
    objects: [],
    cameraReady: false,
    nowMs: 10000,
    state: createInitialDetectionState()
  });
  assert.equal(camDown.confirmedCameraUnavailable, true);
  assert.equal(camDown.cameraMonitoringState, CAMERA_MONITORING_STATES.CAMERA_UNAVAILABLE);

  // 7. Camera covered -> CAMERA_OBSTRUCTED
  let camCovState = createInitialDetectionState();
  let camCovRes = evaluateDetectionFrame({
    faces: [],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.COVERED },
    cameraReady: true,
    nowMs: 10000,
    state: camCovState
  });
  camCovState = camCovRes.nextState;
  camCovRes = evaluateDetectionFrame({
    faces: [],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.COVERED },
    cameraReady: true,
    nowMs: 12600,
    state: camCovState
  });
  assert.equal(camCovRes.confirmedCameraCovered, true);
  assert.equal(camCovRes.cameraMonitoringState, CAMERA_MONITORING_STATES.CAMERA_OBSTRUCTED);
});
