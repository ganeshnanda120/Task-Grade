export const PAUSE_TIMER_STATES = {
  EXAM_ACTIVE: 'EXAM_ACTIVE',
  EXAM_FOCUS_LOST: 'EXAM_FOCUS_LOST',
  WAITING_FOR_RETURN: 'WAITING_FOR_RETURN',
  RETURNED_TIMER_READY: 'RETURNED_TIMER_READY',
  RETURNED_TIMER_RUNNING: 'RETURNED_TIMER_RUNNING',
  TIMER_COMPLETED: 'TIMER_COMPLETED'
};

export const createInitialPauseTimerState = (durationMs = 5000) => {
  const safeDuration = Math.max(1000, Number(durationMs) || 5000);
  return {
    status: PAUSE_TIMER_STATES.EXAM_ACTIVE,
    configuredDurationMs: safeDuration,
    remainingMs: safeDuration,
    startedAtMonotonicMs: null,
    generation: 0
  };
};

/**
 * Transitions into PAUSED mode when a focus-loss / tab-switch violation occurs.
 * Never starts counting down while the participant is away.
 */
export const enterPausedState = ({
  durationMs = 5000,
  isFocusedNow = false,
  monotonicNowMs = 0,
  prevGeneration = 0
} = {}) => {
  const safeDuration = Math.max(1000, Number(durationMs) || 5000);
  const nextGen = prevGeneration + 1;

  if (isFocusedNow) {
    return {
      status: PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING,
      configuredDurationMs: safeDuration,
      remainingMs: safeDuration,
      startedAtMonotonicMs: monotonicNowMs,
      generation: nextGen
    };
  }

  return {
    status: PAUSE_TIMER_STATES.WAITING_FOR_RETURN,
    configuredDurationMs: safeDuration,
    remainingMs: safeDuration,
    startedAtMonotonicMs: null,
    generation: nextGen
  };
};

/**
 * Called immediately when focus/visibility is lost during PAUSED state.
 * Cancels any running countdown, increments generation to invalidate stale callbacks,
 * and resets remainingMs back to the full configured duration so it NEVER resumes partially.
 */
export const handlePauseFocusLost = (state) => {
  if (!state || state.status === PAUSE_TIMER_STATES.EXAM_ACTIVE || state.status === PAUSE_TIMER_STATES.TIMER_COMPLETED) {
    return state;
  }
  return {
    ...state,
    status: PAUSE_TIMER_STATES.WAITING_FOR_RETURN,
    remainingMs: state.configuredDurationMs,
    startedAtMonotonicMs: null,
    generation: (state.generation || 0) + 1
  };
};

/**
 * Called when focus & page visibility are restored.
 * Resets remainingMs to the full configuredDurationMs and starts a fresh monotonic countdown.
 */
export const handlePauseFocusRestored = (state, monotonicNowMs) => {
  if (!state || state.status === PAUSE_TIMER_STATES.EXAM_ACTIVE || state.status === PAUSE_TIMER_STATES.TIMER_COMPLETED) {
    return state;
  }
  // If already running for the current focused session, do not reset unnecessarily
  if (state.status === PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING && state.startedAtMonotonicMs !== null) {
    return state;
  }
  return {
    ...state,
    status: PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING,
    remainingMs: state.configuredDurationMs,
    startedAtMonotonicMs: monotonicNowMs,
    generation: (state.generation || 0) + 1
  };
};

/**
 * Advances the active monotonic countdown.
 * Rejects stale callbacks whose generation does not match the current state.
 */
export const tickPauseTimer = (state, monotonicNowMs, expectedGeneration) => {
  if (!state) return state;
  if (expectedGeneration !== undefined && expectedGeneration !== state.generation) {
    return state;
  }
  if (
    state.status !== PAUSE_TIMER_STATES.RETURNED_TIMER_RUNNING ||
    state.startedAtMonotonicMs === null
  ) {
    return state;
  }

  const elapsedMs = Math.max(0, monotonicNowMs - state.startedAtMonotonicMs);
  const remainingMs = Math.max(0, state.configuredDurationMs - elapsedMs);

  if (remainingMs <= 0) {
    return {
      ...state,
      status: PAUSE_TIMER_STATES.TIMER_COMPLETED,
      remainingMs: 0
    };
  }

  return {
    ...state,
    remainingMs
  };
};
