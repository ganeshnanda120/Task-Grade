import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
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
  assert.deepEqual(OBJECT_DETECTOR_ALLOWLIST, ['cell phone', 'laptop', 'tv', 'remote']);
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

test('2, 3: two or more faces trigger MULTIPLE_FACES_DETECTED only after 3-frame confirmation', () => {
  let state = createInitialDetectionState();
  // Frames 1 & 2 -> must NOT trigger yet (temporal confirmation requires 3 of 5)
  for (let i = 0; i < 2; i += 1) {
    const res = evaluateDetectionFrame({
      faces: [
        face(0.9, { originX: 50, originY: 100, width: 100, height: 100 }),
        face(0.82, { originX: 340, originY: 110, width: 95, height: 95 })
      ],
      objects: [],
      nowMs: 10000 + i * 60,
      state
    });
    state = res.nextState;
    assert.equal(res.confirmedMultipleFaces, false);
    assert.equal(res.shouldWarn, false);
  }

  // Frame 3 -> confirms MULTIPLE_FACES_DETECTED
  const frame3 = evaluateDetectionFrame({
    faces: [
      face(0.9, { originX: 50, originY: 100, width: 100, height: 100 }),
      face(0.85, { originX: 340, originY: 110, width: 95, height: 95 }),
      face(0.76, { originX: 480, originY: 120, width: 85, height: 85 })
    ],
    objects: [],
    nowMs: 10120,
    state
  });
  assert.equal(frame3.faceCount, 3);
  assert.equal(frame3.confirmedMultipleFaces, true);
  assert.equal(frame3.primaryWarning.eventType, WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED);
  assert.equal(frame3.primaryWarning.reason, 'Multiple faces detected.');
  assert.equal(frame3.shouldWarn, true);
});

test('4, 5, 6: smartphone, tablet, and laptop trigger SMART_DEVICE_DETECTED with exact category; unrelated objects ignored', () => {
  const phoneRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('cell phone', 0.72)],
    nowMs: 10000,
    state: createInitialDetectionState()
  });
  assert.equal(phoneRes.primaryWarning.eventType, WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED);
  assert.equal(phoneRes.primaryWarning.reason, 'Smart device detected — Mobile phone.');

  const laptopRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('laptop', 0.68)],
    nowMs: 20000,
    state: createInitialDetectionState()
  });
  assert.equal(laptopRes.primaryWarning.reason, 'Smart device detected — Laptop.');

  const tabletRes = evaluateDetectionFrame({
    faces: [face(0.9)],
    objects: [obj('tablet', 0.70)],
    nowMs: 30000,
    state: createInitialDetectionState()
  });
  assert.equal(tabletRes.primaryWarning.reason, 'Smart device detected — Tablet.');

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

  // Continuous 10s right-looking -> triggers ABNORMAL_SIDE_LOOKING
  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, rightLookKeypoints())], nowMs: 20000, state });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [face(0.9, undefined, rightLookKeypoints())], nowMs: 30000, state });
  assert.equal(res.confirmedSideLooking, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.ABNORMAL_SIDE_LOOKING);
  assert.equal(res.primaryWarning.reason, 'Continuous side-looking detected.');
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

  // 2. One real face (0.84) + weak low-confidence noise (0.45) never triggers MULTIPLE_FACES_DETECTED
  let state = createInitialDetectionState();
  for (let i = 0; i < 6; i += 1) {
    const res = evaluateDetectionFrame({
      faces: [
        face(0.84, { originX: 220, originY: 120, width: 130, height: 130 }),
        face(0.45, { originX: 40, originY: 60, width: 60, height: 60 })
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

  // 3. Repeated phone detections respect cooldown and clear when removed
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
    nowMs: 21000, // Within 4000ms cooldown
    state
  });
  assert.equal(r2.shouldWarn, false);
  state = r2.nextState;

  const cleared = evaluateDetectionFrame({
    faces: [face(0.88)],
    objects: [],
    nowMs: 22500, // >1200ms trackTtlMs after last seen at 21000ms
    state
  });
  assert.equal(cleared.activeWarnings.length, 0);
  assert.equal(cleared.nextState.lastWarningType, null);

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
