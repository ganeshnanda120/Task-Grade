import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInitialDetectionState, evaluateDetectionFrame } from '../src/utils/detection/warningManager.js';
import { OBSTRUCTION_STATES } from '../src/utils/detection/obstructionAnalyzer.js';

const DATASET_ROOT = path.resolve('datasets/validation');

const PHONE_CATEGORIES = [
  'front_side',
  'rear_side',
  'plain_back',
  'camera_module',
  'side_profile',
  'tilted',
  'partial_obstruction',
  'varied_backgrounds',
  'varied_lighting',
  'varied_distances'
];

const FACE_CATEGORIES = [
  'single_complete',
  'two_complete',
  'complete_plus_partial',
  'left_edge_partial',
  'right_edge_partial',
  'occluded_face',
  'side_facing',
  'duplicate_detections',
  'normal_movement'
];

const computeMetrics = (tp, fp, fn, tn) => {
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const fpr = fp + tn > 0 ? fp / (fp + tn) : null;
  const fnr = fn + tp > 0 ? fn / (fn + tp) : null;
  const f1 =
    precision !== null && recall !== null && precision + recall > 0
      ? (2 * precision * recall) / (precision + recall)
      : null;
  return { precision, recall, fpr, fnr, f1 };
};

const runPipelineBenchmark = () => {
  const t0 = performance.now();
  const iterations = 1000;
  let state = createInitialDetectionState();

  for (let i = 0; i < iterations; i += 1) {
    const res = evaluateDetectionFrame({
      faces: [
        {
          categories: [{ score: 0.9 }],
          boundingBox: { originX: 240, originY: 120, width: 130, height: 130 },
          keypoints: [
            { x: 0.42, y: 0.4 },
            { x: 0.58, y: 0.4 },
            { x: 0.5, y: 0.5 }
          ]
        }
      ],
      objects:
        i % 3 === 0
          ? [{ categories: [{ categoryName: 'cell phone', score: 0.62 }], boundingBox: { originX: 60, originY: 220, width: 70, height: 110 } }]
          : [],
      obstruction: { state: OBSTRUCTION_STATES.CLEAR },
      cameraReady: true,
      modelReady: true,
      nowMs: 10000 + i * 66,
      state
    });
    state = res.nextState;
  }

  const elapsedMs = performance.now() - t0;
  const avgLatencyMs = elapsedMs / iterations;
  const fps = 1000 / Math.max(0.001, avgLatencyMs);
  const memMb = Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
  return {
    iterations,
    totalMs: Number(elapsedMs.toFixed(2)),
    avgLatencyMs: Number(avgLatencyMs.toFixed(4)),
    throughputFps: Math.round(fps),
    heapUsedMb: memMb
  };
};

const main = () => {
  const hasDataset = fs.existsSync(DATASET_ROOT);
  const benchmark = runPipelineBenchmark();

  console.log('=== Task Grade Detection Validation Harness ===');
  console.log(`Dataset root (${DATASET_ROOT}): ${hasDataset ? 'FOUND' : 'NOT FOUND (no local image/video dataset on disk)'}`);
  console.log('Pipeline state-machine benchmark (Node.js):', benchmark);

  console.log('\n--- Phone Detection Categories ---');
  for (const cat of PHONE_CATEGORIES) {
    const catDir = path.join(DATASET_ROOT, 'phone', cat);
    const count = fs.existsSync(catDir) ? fs.readdirSync(catDir).length : 0;
    const metrics = computeMetrics(0, 0, 0, 0);
    console.log(`${cat}: samples=${count}, metrics=${JSON.stringify(metrics)} (pending physical/real dataset capture)`);
  }

  console.log('\n--- Face Detection Categories ---');
  for (const cat of FACE_CATEGORIES) {
    const catDir = path.join(DATASET_ROOT, 'face', cat);
    const count = fs.existsSync(catDir) ? fs.readdirSync(catDir).length : 0;
    const metrics = computeMetrics(0, 0, 0, 0);
    console.log(`${cat}: samples=${count}, metrics=${JSON.stringify(metrics)} (pending physical/real dataset capture)`);
  }
};

main();
