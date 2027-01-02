/**
 * Pure scheduling and reschedule-detection helpers shared by admin editing
 * and participant real-time session handling.
 */

export const parseScheduleTimeMs = (val) => {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val === 'number' && !Number.isNaN(val)) return val;
  if (val instanceof Date) {
    const ms = val.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof val === 'object') {
    if (typeof val.toMillis === 'function') {
      const ms = val.toMillis();
      return typeof ms === 'number' && !Number.isNaN(ms) ? ms : null;
    }
    if (typeof val.seconds === 'number') {
      const nanos = typeof val.nanoseconds === 'number' ? val.nanoseconds : 0;
      return val.seconds * 1000 + Math.floor(nanos / 1e6);
    }
  }
  const ms = Date.parse(String(val));
  return Number.isNaN(ms) ? null : ms;
};

/**
 * Validates startTime during Basic Info editing.
 * - Unchanged startTime on an existing/already-started activity is ALWAYS allowed.
 * - Explicitly changed startTime on an already-started activity must be in the future.
 * - New activity startTime cannot be in the past (1 minute tolerance for current minute).
 */
export const validateStartTimeUpdate = ({
  startTime,
  initialStartTime = '',
  isEditMode = false,
  nowMs = Date.now()
} = {}) => {
  if (!startTime) {
    return {
      valid: false,
      changed: false,
      isReschedule: false,
      error: 'Starting Date & Time is required.'
    };
  }

  const nextMs = parseScheduleTimeMs(startTime);
  if (!nextMs) {
    return {
      valid: false,
      changed: true,
      isReschedule: false,
      error: 'Please enter a valid Starting Date & Time.'
    };
  }

  const initialMs = parseScheduleTimeMs(initialStartTime);
  const isUnchanged = Boolean(isEditMode && initialMs !== null && nextMs === initialMs);

  if (isUnchanged) {
    return {
      valid: true,
      changed: false,
      isReschedule: false,
      error: ''
    };
  }

  if (isEditMode && initialMs !== null && initialMs <= nowMs) {
    if (nextMs <= nowMs) {
      return {
        valid: false,
        changed: true,
        isReschedule: false,
        error: 'New start time must be in the future to reschedule an already-started activity.'
      };
    }
    return {
      valid: true,
      changed: true,
      isReschedule: true,
      error: ''
    };
  }

  if (!isEditMode && nextMs < nowMs - 60 * 1000) {
    return {
      valid: false,
      changed: true,
      isReschedule: false,
      error: 'Starting Date & Time cannot be in the past.'
    };
  }

  return {
    valid: true,
    changed: true,
    isReschedule: false,
    error: ''
  };
};

/**
 * Computes scheduleVersion and reschedule metadata when an activity's start time is updated.
 */
export const computeRescheduleMetadata = (existingActivity, nextStartTime, nowIso = new Date().toISOString(), nowMs = Date.now()) => {
  const currentVersion = Number(existingActivity?.scheduleVersion || 1);
  const existingStartMs = parseScheduleTimeMs(existingActivity?.startTimeMs ?? existingActivity?.startTime);
  const nextStartMs = parseScheduleTimeMs(nextStartTime);

  const isRescheduledFromActive = Boolean(
    existingStartMs !== null &&
    nextStartMs !== null &&
    nextStartMs !== existingStartMs &&
    existingStartMs <= nowMs &&
    nextStartMs > nowMs
  );

  if (isRescheduledFromActive) {
    return {
      isReschedule: true,
      scheduleVersion: currentVersion + 1,
      rescheduledAt: nowIso,
      previousStartTime: existingActivity?.startTime || '',
      rescheduledFromActive: true
    };
  }

  return {
    isReschedule: false,
    scheduleVersion: currentVersion,
    rescheduledAt: existingActivity?.rescheduledAt || null,
    previousStartTime: existingActivity?.previousStartTime || null,
    rescheduledFromActive: Boolean(existingActivity?.rescheduledFromActive)
  };
};
