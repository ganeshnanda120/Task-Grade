import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOCUS_EVENT_TYPES,
  createFocusEventCoordinator
} from '../src/hooks/useTabRestrictionMonitor.js';
import {
  PAUSE_TIMER_STATES,
  createInitialPauseTimerState,
  enterPausedState,
  handlePauseFocusLost,
  handlePauseFocusRestored,
  tickPauseTimer
} from '../src/utils/pauseTimerStateMachine.js';

test('Issue 2 Focus monitoring: tab switch, app switch, minimize, restore, and blur+visibility deduplication', () => {
  const lostEvents = [];
  const restoredEvents = [];
  const coord = createFocusEventCoordinator({
    cooldownMs: 1500,
    onFocusLost: (e) => lostEvents.push(e),
    onFocusRestored: (e) => restoredEvents.push(e)
  });

  // 1 & 6. Simultaneous blur + visibilitychange for tab switch / minimize -> only 1 incident
  const r1 = coord.handleFocusLost(FOCUS_EVENT_TYPES.TAB_SWITCHED, 1000);
  const r2 = coord.handleFocusLost(FOCUS_EVENT_TYPES.WINDOW_FOCUS_LOST, 1010);
  assert.equal(r1.triggered, true);
  assert.equal(r2.triggered, false);
  assert.equal(lostEvents.length, 1);
  assert.equal(lostEvents[0].eventType, FOCUS_EVENT_TYPES.TAB_SWITCHED);
  assert.equal(coord.isAway(), true);

  // 5 & 8. Return to exam -> WINDOW_FOCUS_RESTORED and monitoring resumes
  const res1 = coord.handleFocusRestored(5000);
  assert.equal(res1.triggered, true);
  assert.equal(restoredEvents.length, 1);
  assert.equal(restoredEvents[0].eventType, FOCUS_EVENT_TYPES.WINDOW_FOCUS_RESTORED);
  assert.equal(coord.isAway(), false);

  // Duplicate restore when already focused is ignored
  assert.equal(coord.handleFocusRestored(5100).triggered, false);

  // 3 & 4. Switch to another desktop app or browser window (window.blur, document.hidden=false) -> WINDOW_FOCUS_LOST
  const r3 = coord.handleFocusLost(FOCUS_EVENT_TYPES.WINDOW_FOCUS_LOST, 7000);
  assert.equal(r3.triggered, true);
  assert.equal(lostEvents.length, 2);
  assert.equal(lostEvents[1].eventType, FOCUS_EVENT_TYPES.WINDOW_FOCUS_LOST);

  // 7. Rapidly switching within cooldown (<1500ms) -> deduplicated
  coord.handleFocusRestored(7200);
  const r4 = coord.handleFocusLost(FOCUS_EVENT_TYPES.WINDOW_FOCUS_LOST, 7500);
  assert.equal(r4.triggered, false);
  assert.equal(lostEvents.length, 2);
});

test('Issue 3 Pause timer: 5s countdown starts ONLY after returning to exam, never in background', () => {
  const FIVE_SEC = 5000;

  // Scenario 1 & 7: Leave exam for 60 seconds -> background must NOT expire -> return starts full 5s
  let state = enterPausedState({
    durationMs: FIVE_SEC,
    isFocusedNow: false,
    monotonicNowMs: 1000,
    prevGeneration: 0
  });
  assert.equal(state.status, PAUSE_TIMER_STATES.WAITING_FOR_RETURN);
  assert.equal(state.remainingMs, 5000);

  // Simulate 60,000ms passing in background (stale tick ignored)
  state = tickPauseTimer(state, 61000, state.generation);
  assert.equal(state.status, PAUSE_TIMER_STATES.WAITING_FOR_RETURN);
  assert.equal(state.remainingMs, 5000);

  // Participant returns at 61000ms -> full 5s countdown starts from 5000ms
  state = handlePauseFocusRestored(state, 61000);
  assert.equal(state.status, PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING);
  assert.equal(state.remainingMs, 5000);

  // Scenario 2 & 8: Leave after 2s of countdown -> return -> starts fresh from 5s (NOT 3s)
  state = tickPauseTimer(state, 63000, state.generation);
  assert.equal(state.remainingMs, 3000);

  state = handlePauseFocusLost(state);
  assert.equal(state.status, PAUSE_TIMER_STATES.WAITING_FOR_RETURN);
  assert.equal(state.remainingMs, 5000); // Cancelled & reset to full 5s

  // Away for 10 seconds (Scenario 3)
  state = handlePauseFocusRestored(state, 73000);
  assert.equal(state.status, PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING);
  assert.equal(state.remainingMs, 5000); // Full 5s, NOT 3s or 0s

  // Scenario 4 & 6: Rapidly leave/return repeatedly -> generation increments & stale callbacks are ignored
  const staleGen = state.generation;
  state = handlePauseFocusLost(state);
  state = handlePauseFocusRestored(state, 74000);
  assert.notEqual(state.generation, staleGen);

  // Scenario 9: Stale callback from old generation cannot advance or complete timer
  const afterStaleTick = tickPauseTimer(state, 999999, staleGen);
  assert.equal(afterStaleTick.status, PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING);
  assert.equal(afterStaleTick.remainingMs, 5000);

  // Scenario 5: Remaining focused completes the full 5s countdown cleanly
  state = tickPauseTimer(state, 76500, state.generation);
  assert.equal(state.remainingMs, 2500);
  assert.equal(state.status, PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING);

  state = tickPauseTimer(state, 79000, state.generation);
  assert.equal(state.remainingMs, 0);
  assert.equal(state.status, PAUSE_TIMER_STATES.TIMER_COMPLETED);

  // Initial active state preserves configured duration
  const initActive = createInitialPauseTimerState(5000);
  assert.equal(initActive.status, PAUSE_TIMER_STATES.EXAM_ACTIVE);
  assert.equal(initActive.remainingMs, 5000);
});
