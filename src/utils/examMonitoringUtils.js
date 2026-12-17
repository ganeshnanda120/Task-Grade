/**
 * Exam Monitoring & Restrictions configuration helpers.
 * All three monitoring features default to OFF.
 */

export const TAB_CHANGE_ACTIONS = {
  RESUME_EXISTING: 'resume_existing',
  RESTART_ACTIVITY: 'restart_activity',
  PAUSE_ACTIVITY: 'pause_activity',
  BLOCK_ACTIVITY: 'block_activity'
};

export const TAB_CHANGE_ACTION_OPTIONS = [
  {
    id: TAB_CHANGE_ACTIONS.RESUME_EXISTING,
    label: 'Option 1 – Re-register & Continue from Existing Progress',
    shortLabel: 'Re-register & Continue from Existing Progress',
    description:
      'Participant must complete the required re-registration or verification process and then continue from the exact point where they left the examination.'
  },
  {
    id: TAB_CHANGE_ACTIONS.RESTART_ACTIVITY,
    label: 'Option 2 – Restart Activity',
    shortLabel: 'Restart Activity',
    description:
      'If the participant changes tabs or exits the examination, restart their activity from the registration form without restoring previous answers.'
  },
  {
    id: TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY,
    label: 'Option 3 – Pause Activity for a Configured Duration',
    shortLabel: 'Pause Activity for a Configured Duration',
    description:
      'Automatically pause the participant\'s examination for a specified duration when a tab change or examination exit is detected.'
  },
  {
    id: TAB_CHANGE_ACTIONS.BLOCK_ACTIVITY,
    label: 'Option 4 – Block User from This Activity',
    shortLabel: 'Block User from This Activity',
    description:
      'Immediately block the participant from the current activity if a tab change or examination exit is detected.'
  }
];

export const ATTEMPT_STATUSES = {
  IN_PROGRESS: 'IN_PROGRESS',
  PAUSED: 'PAUSED',
  RE_REGISTRATION_REQUIRED: 'RE_REGISTRATION_REQUIRED',
  RESTART_REQUIRED: 'RESTART_REQUIRED',
  BLOCKED: 'BLOCKED',
  SUBMITTED: 'SUBMITTED'
};

export const DEFAULT_EXAM_MONITORING = {
  faceAndDeviceDetection: false,
  restrictTabChange: false,
  tabChangeAction: TAB_CHANGE_ACTIONS.RESUME_EXISTING,
  pauseDuration: {
    minutes: 0,
    seconds: 0
  },
  turnOffPaste: false
};

const VALID_ACTIONS = new Set(Object.values(TAB_CHANGE_ACTIONS));

/**
 * Normalizes an arbitrary examMonitoring config into the strict canonical shape.
 */
export const normalizeExamMonitoring = (raw) => {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_EXAM_MONITORING,
      pauseDuration: { ...DEFAULT_EXAM_MONITORING.pauseDuration }
    };
  }

  const rawAction = String(raw.tabChangeAction || '').trim();
  const tabChangeAction = VALID_ACTIONS.has(rawAction)
    ? rawAction
    : TAB_CHANGE_ACTIONS.RESUME_EXISTING;

  const rawMinutes = Number(raw.pauseDuration?.minutes ?? 0);
  const rawSeconds = Number(raw.pauseDuration?.seconds ?? 0);
  const minutes = Number.isFinite(rawMinutes) && rawMinutes >= 0 ? Math.floor(rawMinutes) : 0;
  const seconds =
    Number.isFinite(rawSeconds) && rawSeconds >= 0 && rawSeconds <= 59
      ? Math.floor(rawSeconds)
      : 0;

  return {
    faceAndDeviceDetection: raw.faceAndDeviceDetection === true,
    restrictTabChange: raw.restrictTabChange === true,
    tabChangeAction,
    pauseDuration: {
      minutes,
      seconds
    },
    turnOffPaste: raw.turnOffPaste === true
  };
};

/**
 * Validates pause duration when Restrict Tab Change + Pause Activity are active.
 */
export const validateExamMonitoring = (raw) => {
  const normalized = normalizeExamMonitoring(raw);

  if (!normalized.restrictTabChange) {
    return { valid: true, error: '' };
  }

  if (!VALID_ACTIONS.has(normalized.tabChangeAction)) {
    return {
      valid: false,
      error: 'Please select exactly one action after tab change / exit.'
    };
  }

  if (normalized.tabChangeAction === TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY) {
    const rawMin = raw?.pauseDuration?.minutes;
    const rawSec = raw?.pauseDuration?.seconds;
    const minNum = rawMin === '' || rawMin === undefined || rawMin === null ? 0 : Number(rawMin);
    const secNum = rawSec === '' || rawSec === undefined || rawSec === null ? 0 : Number(rawSec);

    if (!Number.isInteger(minNum) || minNum < 0) {
      return {
        valid: false,
        error: 'Pause minutes must be a whole number of 0 or greater.'
      };
    }

    if (!Number.isInteger(secNum) || secNum < 0 || secNum > 59) {
      return {
        valid: false,
        error: 'Pause seconds must be a whole number between 0 and 59.'
      };
    }

    if (minNum * 60 + secNum <= 0) {
      return {
        valid: false,
        error: 'Please set a pause duration greater than 0 seconds (e.g., 0 min 30 sec or 2 min 0 sec).'
      };
    }
  }

  return { valid: true, error: '' };
};

export const getPauseDurationMs = (monitoring) => {
  const norm = normalizeExamMonitoring(monitoring);
  return (norm.pauseDuration.minutes * 60 + norm.pauseDuration.seconds) * 1000;
};
