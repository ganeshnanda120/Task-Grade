import test from 'node:test';
import assert from 'node:assert/strict';
import { WARNING_EVENT_TYPES } from '../src/utils/detection/modelRegistry.js';
import { OBSTRUCTION_STATES } from '../src/utils/detection/obstructionAnalyzer.js';
import {
  DEFAULT_DETECTION_CONFIG,
  createInitialDetectionState,
  evaluateDetectionFrame
} from '../src/utils/detection/warningManager.js';
import { createWarningPopupScheduler } from '../src/utils/detection/warningPopupScheduler.js';

const face = (score = 0.92, box = { originX: 200, originY: 120, width: 140, height: 140 }) => ({
  categories: [{ score }],
  boundingBox: box,
  keypoints: [
    { x: 0.42, y: 0.42 },
    { x: 0.58, y: 0.42 },
    { x: 0.5, y: 0.52 },
    { x: 0.5, y: 0.65 },
    { x: 0.35, y: 0.45 },
    { x: 0.65, y: 0.45 }
  ]
});

const obj = (categoryName, score = 0.85, box = { originX: 280, originY: 200, width: 70, height: 120 }) => ({
  categories: [{ categoryName, score, index: 77 }],
  boundingBox: box
});

const CFG = {
  ...DEFAULT_DETECTION_CONFIG,
  popupDurationMs: 2000,
  reminderAfterDismissMs: 5000 // 2s popup + 5s after disappear = 7s cycle
};

test('Issue 4 Repeating warnings (all 12 scenarios) with fake timers and priority popup scheduler', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });

  const shownPopups = [];
  let visiblePopup = null;
  const scheduler = createWarningPopupScheduler({
    popupDurationMs: 2000,
    onShow: (p) => {
      visiblePopup = p;
      shownPopups.push(p);
    },
    onHide: () => {
      visiblePopup = null;
    }
  });

  // 1. Detect multiple faces -> confirm -> popup appears
  let state = createInitialDetectionState();
  const f1 = face(0.92, { originX: 100, originY: 120, width: 130, height: 130 });
  const f2 = face(0.91, { originX: 360, originY: 120, width: 130, height: 130 });

  let res = evaluateDetectionFrame({
    faces: [f1, f2],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    nowMs: 1000,
    state,
    config: CFG
  });
  state = res.nextState;
  res = evaluateDetectionFrame({
    faces: [f1, f2],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    nowMs: 1450,
    state,
    config: CFG
  });
  state = res.nextState;
  assert.equal(res.shouldWarn, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED);
  scheduler.enqueueWarnings(res.newlyTriggeredWarnings);
  assert.equal(visiblePopup?.eventType, WARNING_EVENT_TYPES.MULTIPLE_FACES_DETECTED);
  const multiEvtId = res.primaryWarning.eventId;

  // 9. Repeated model callbacks while popup is open -> no duplicate popup schedules
  scheduler.enqueueWarnings(res.newlyTriggeredWarnings);
  assert.equal(shownPopups.length, 1);

  // 2. Popup disappears after 2 seconds
  t.mock.timers.tick(2000);
  assert.equal(visiblePopup, null);

  // 3. Multiple faces remain -> before 5s after disappear (at +6s total), no reminder; at +7s total (5s after disappear), reminder fires
  res = evaluateDetectionFrame({
    faces: [f1, f2],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    nowMs: 7450,
    state,
    config: CFG
  });
  state = res.nextState;
  assert.equal(res.shouldWarn, false);

  res = evaluateDetectionFrame({
    faces: [f1, f2],
    objects: [],
    obstruction: { state: OBSTRUCTION_STATES.CLEAR },
    nowMs: 8450,
    state,
    config: CFG
  });
  state = res.nextState;
  assert.equal(res.shouldWarn, true);
  assert.equal(res.primaryWarning.eventId, multiEvtId);
  assert.equal(res.primaryWarning.isReminder, true);
  scheduler.enqueueWarnings(res.newlyTriggeredWarnings);
  assert.equal(shownPopups.length, 2);
  t.mock.timers.tick(2000);
  assert.equal(visiblePopup, null);

  // 4. Multiple faces disappear (>1500ms multiFaceClearHoldMs) -> no more reminders
  res = evaluateDetectionFrame({ faces: [f1], objects: [], nowMs: 11000, state, config: CFG });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [f1], objects: [], nowMs: 13000, state, config: CFG });
  state = res.nextState;
  assert.equal(state.warningEpisodes.MULTIPLE_FACES_DETECTED.status, 'IDLE');

  // Even 10s later, no reminder fires
  res = evaluateDetectionFrame({ faces: [f1], objects: [], nowMs: 23000, state, config: CFG });
  state = res.nextState;
  assert.equal(res.shouldWarn, false);

  // 5 & 7. Detect a phone + multiple faces simultaneously -> independent states, queued deterministically
  const phone = obj('cell phone', 0.86);
  res = evaluateDetectionFrame({ faces: [f1, f2], objects: [phone], nowMs: 24000, state, config: CFG });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [f1, f2], objects: [phone], nowMs: 24500, state, config: CFG });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [f1, f2], objects: [phone], nowMs: 24900, state, config: CFG });
  state = res.nextState;

  // Enqueue both if triggered; verify neither overwrites the other
  scheduler.enqueueWarnings(res.newlyTriggeredWarnings);
  assert.ok(state.warningEpisodes.SMART_DEVICE_DETECTED.active);
  assert.ok(state.warningEpisodes.MULTIPLE_FACES_DETECTED.active);

  // 12. Multiple faces got a NEW eventId after recovery
  assert.notEqual(state.warningEpisodes.MULTIPLE_FACES_DETECTED.eventId, multiEvtId);

  // 8. Resolve multiple faces while phone remains active -> syncActiveWarnings purges resolved condition, phone continues repeating
  t.mock.timers.tick(2000);
  res = evaluateDetectionFrame({ faces: [f1], objects: [phone], nowMs: 28000, state, config: CFG });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [f1], objects: [phone], nowMs: 30000, state, config: CFG });
  state = res.nextState;
  scheduler.syncActiveWarnings(res.activeWarnings);
  assert.equal(state.warningEpisodes.MULTIPLE_FACES_DETECTED.status, 'IDLE');
  assert.equal(state.warningEpisodes.SMART_DEVICE_DETECTED.active, true);

  // Phone reminder fires after 7s cycle
  res = evaluateDetectionFrame({ faces: [f1], objects: [phone], nowMs: 32500, state, config: CFG });
  state = res.nextState;
  assert.equal(res.shouldWarn, true);
  assert.equal(res.primaryWarning.eventType, WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED);

  // 6. Phone disappears -> reminders stop
  res = evaluateDetectionFrame({ faces: [f1], objects: [], nowMs: 35000, state, config: CFG });
  state = res.nextState;
  res = evaluateDetectionFrame({ faces: [f1], objects: [], nowMs: 36500, state, config: CFG });
  state = res.nextState;
  assert.equal(state.warningEpisodes.SMART_DEVICE_DETECTED.status, 'IDLE');

  // 10 & 11. Participant exits (clear) and exam ends (dispose) -> all timers cleaned up, no further popups
  scheduler.enqueueWarnings([{ eventType: WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED, priority: 6, title: 'T', reason: 'R' }]);
  assert.notEqual(visiblePopup, null);
  scheduler.clear();
  assert.equal(visiblePopup, null);

  scheduler.dispose();
  scheduler.enqueueWarnings([{ eventType: WARNING_EVENT_TYPES.SMART_DEVICE_DETECTED, priority: 6, title: 'T', reason: 'R' }]);
  t.mock.timers.tick(5000);
  assert.equal(visiblePopup, null);
});
