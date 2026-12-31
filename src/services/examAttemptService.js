import {
  doc,
  getDoc,
  setDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  runTransaction,
  serverTimestamp
} from 'firebase/firestore';
import { db } from '../firebase.js';
import { getSynchronizedTime } from './timeSyncService.js';
import { recordActivityAuditLog } from './activityPermissionService.js';
import {
  ATTEMPT_STATUSES,
  TAB_CHANGE_ACTIONS,
  getPauseDurationMs,
  normalizeExamMonitoring
} from '../utils/examMonitoringUtils.js';

const attemptCacheKey = (activityId, uid) => `taskgrade_attempt_${activityId}_${uid}`;
const sessionCacheKey = (activityId) => `quizora_active_session_${activityId}`;

const generateAttemptId = () =>
  `att_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

const readLocalAttempt = (activityId, uid) => {
  if (!activityId || !uid) return null;
  try {
    const raw = localStorage.getItem(attemptCacheKey(activityId, uid));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const writeLocalAttempt = (activityId, uid, data) => {
  if (!activityId || !uid || !data) return;
  try {
    localStorage.setItem(attemptCacheKey(activityId, uid), JSON.stringify(data));
  } catch {
    // Ignore storage quota errors
  }
};

export const clearLocalAttemptAndSession = (activityId, uid) => {
  try {
    if (activityId && uid) {
      localStorage.removeItem(attemptCacheKey(activityId, uid));
    }
    if (activityId) {
      localStorage.removeItem(sessionCacheKey(activityId));
    }
  } catch {
    // Ignore
  }
};

/**
 * Reads the authoritative participant attempt from Firestore (with local fallback).
 */
export const getParticipantAttempt = async (activityId, participantUid) => {
  if (!activityId || !participantUid) return null;

  const localAttempt = readLocalAttempt(activityId, participantUid);
  try {
    const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
    const snap = await getDoc(ref);
    if (snap.exists()) {
      const serverData = { ...snap.data(), activityId, participantUid };
      if (serverData.attemptStatus === ATTEMPT_STATUSES.RESTART_REQUIRED) {
        clearLocalAttemptAndSession(activityId, participantUid);
      } else {
        writeLocalAttempt(activityId, participantUid, serverData);
      }
      return serverData;
    }
  } catch (err) {
    console.warn('getParticipantAttempt notice:', err.message);
  }

  return localAttempt;
};

/**
 * Real-time listener for participant attempt state.
 */
export const subscribeParticipantAttempt = (activityId, participantUid, callback) => {
  if (!activityId || !participantUid) return () => {};
  try {
    const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
    return onSnapshot(
      ref,
      (snap) => {
        if (snap.exists()) {
          const data = { ...snap.data(), activityId, participantUid };
          if (data.attemptStatus !== ATTEMPT_STATUSES.RESTART_REQUIRED) {
            writeLocalAttempt(activityId, participantUid, data);
          }
          callback(data);
        } else {
          callback(null);
        }
      },
      (err) => {
        console.warn('subscribeParticipantAttempt notice:', err.message);
      }
    );
  } catch {
    return () => {};
  }
};

/**
 * Autosaves participant answers, question position, section, and timer state.
 * Never overwrites BLOCKED, PAUSED, RE_REGISTRATION_REQUIRED, RESTART_REQUIRED, or SUBMITTED states.
 */
export const saveParticipantAttemptProgress = async (
  activityId,
  participantUid,
  snapshot = {}
) => {
  if (!activityId || !participantUid) return { synced: false };

  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);

  const existingLocal = readLocalAttempt(activityId, participantUid);
  if (
    existingLocal &&
    [
      ATTEMPT_STATUSES.BLOCKED,
      ATTEMPT_STATUSES.PAUSED,
      ATTEMPT_STATUSES.RE_REGISTRATION_REQUIRED,
      ATTEMPT_STATUSES.RESTART_REQUIRED,
      ATTEMPT_STATUSES.SUBMITTED
    ].includes(existingLocal.attemptStatus)
  ) {
    return { synced: false, blockedByStatus: existingLocal.attemptStatus };
  }

  const nextPayload = {
    activityId,
    participantUid,
    attemptId: existingLocal?.attemptId || snapshot.attemptId || generateAttemptId(),
    attemptStatus: ATTEMPT_STATUSES.IN_PROGRESS,
    restrictionStatus: existingLocal?.restrictionStatus || 'NONE',
    participantName: snapshot.participantName || existingLocal?.participantName || '',
    participantEmail: snapshot.participantEmail || existingLocal?.participantEmail || '',
    participantData: snapshot.participantData || existingLocal?.participantData || {},
    selectedSectionId: snapshot.selectedSectionId ?? existingLocal?.selectedSectionId ?? null,
    selectedSectionName: snapshot.selectedSectionName ?? existingLocal?.selectedSectionName ?? null,
    currentQuestionId: snapshot.currentQuestionId ?? existingLocal?.currentQuestionId ?? null,
    currentQuestionIndex: Number(snapshot.currentQuestionIndex ?? existingLocal?.currentQuestionIndex ?? 0),
    activeSecIdx: Number(snapshot.activeSecIdx ?? existingLocal?.activeSecIdx ?? 0),
    activePartIdx: Number(snapshot.activePartIdx ?? existingLocal?.activePartIdx ?? 0),
    savedAnswers: snapshot.savedAnswers || existingLocal?.savedAnswers || {},
    completedParts: snapshot.completedParts || existingLocal?.completedParts || {},
    submittedParts: snapshot.submittedParts || existingLocal?.submittedParts || {},
    visitedQuestions: snapshot.visitedQuestions || existingLocal?.visitedQuestions || {},
    sessionStartTime: snapshot.sessionStartTime ?? existingLocal?.sessionStartTime ?? nowMs,
    remainingExamTimeSec: snapshot.remainingExamTimeSec ?? existingLocal?.remainingExamTimeSec ?? null,
    scheduleVersion: Number(snapshot.scheduleVersion ?? existingLocal?.scheduleVersion ?? 1),
    lastSavedAt: nowIso,
    lastSavedAtMs: nowMs
  };

  writeLocalAttempt(activityId, participantUid, nextPayload);

  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists()) {
        const cur = snap.data();
        if (
          [
            ATTEMPT_STATUSES.BLOCKED,
            ATTEMPT_STATUSES.PAUSED,
            ATTEMPT_STATUSES.RE_REGISTRATION_REQUIRED,
            ATTEMPT_STATUSES.RESTART_REQUIRED,
            ATTEMPT_STATUSES.SUBMITTED
          ].includes(cur.attemptStatus)
        ) {
          return;
        }
        // Do not overwrite newer server state or a rescheduled newer scheduleVersion
        if (Number(cur.lastSavedAtMs || 0) > nowMs + 5000) {
          return;
        }
        if (Number(cur.scheduleVersion || 1) > Number(nextPayload.scheduleVersion || 1)) {
          return;
        }
      }
      tx.set(
        ref,
        {
          ...nextPayload,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    });
    return { synced: true, attempt: nextPayload };
  } catch (err) {
    console.warn('saveParticipantAttemptProgress offline/notice:', err.message);
    return { synced: false, attempt: nextPayload };
  }
};

/**
 * Resets a participant's attempt state (written, MCQ, file-upload answers, timers,
 * navigation, and local caches) when an already-started activity is rescheduled.
 */
export const resetParticipantAttemptForReschedule = async (
  activityId,
  participantUid,
  scheduleVersion = 1
) => {
  if (!activityId) return { reset: false };
  clearLocalAttemptAndSession(activityId, participantUid);
  if (!participantUid) return { reset: true };

  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
  const resetPayload = {
    activityId,
    participantUid,
    scheduleVersion: Number(scheduleVersion || 1),
    savedAnswers: {},
    completedParts: {},
    submittedParts: {},
    visitedQuestions: {},
    currentQuestionIndex: 0,
    activeSecIdx: 0,
    activePartIdx: 0,
    sessionStartTime: null,
    remainingExamTimeSec: null,
    attemptStatus: ATTEMPT_STATUSES.ACTIVE,
    rescheduledResetAt: nowIso,
    lastSavedAt: nowIso,
    lastSavedAtMs: nowMs,
    updatedAt: nowIso
  };

  try {
    await setDoc(ref, resetPayload, { merge: true });
    return { reset: true, attempt: resetPayload };
  } catch (err) {
    console.warn('resetParticipantAttemptForReschedule notice:', err.message);
    return { reset: false, error: err.message };
  }
};

/**
 * Executes the configured tab-change / exit restriction atomically via Firestore transaction.
 */
export const triggerTabRestrictionEvent = async ({
  activityId,
  activity,
  participantUid,
  participantName = '',
  participantEmail = '',
  snapshot = {},
  focusEventType = 'TAB_SWITCHED'
}) => {
  if (!activityId || !participantUid || !activity) return null;

  const monitoring = normalizeExamMonitoring(activity.examMonitoring);
  if (!monitoring.restrictTabChange) {
    return null;
  }

  const action = monitoring.tabChangeAction || TAB_CHANGE_ACTIONS.RESUME_EXISTING;
  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);

  const buildTransitionPayload = (existing = {}) => {
    const base = {
      activityId,
      participantUid,
      attemptId: existing.attemptId || snapshot.attemptId || generateAttemptId(),
      participantName: participantName || existing.participantName || '',
      participantEmail: participantEmail || existing.participantEmail || '',
      selectedAction: action,
      lastFocusEventType: focusEventType,
      lastRestrictionEventAt: nowIso,
      lastRestrictionEventAtMs: nowMs,
      lastSavedAt: nowIso,
      lastSavedAtMs: nowMs
    };

    if (action === TAB_CHANGE_ACTIONS.BLOCK_ACTIVITY) {
      return {
        ...existing,
        ...base,
        attemptStatus: ATTEMPT_STATUSES.BLOCKED,
        restrictionStatus: ATTEMPT_STATUSES.BLOCKED,
        blockedReason: 'Tab Change / Examination Exit',
        blockedAt: nowIso,
        blockedAtMs: nowMs
      };
    }

    if (action === TAB_CHANGE_ACTIONS.RESTART_ACTIVITY) {
      return {
        ...base,
        attemptId: generateAttemptId(),
        attemptStatus: ATTEMPT_STATUSES.RESTART_REQUIRED,
        restrictionStatus: ATTEMPT_STATUSES.RESTART_REQUIRED,
        participantData: {},
        selectedSectionId: null,
        selectedSectionName: null,
        currentQuestionId: null,
        currentQuestionIndex: 0,
        activeSecIdx: 0,
        activePartIdx: 0,
        savedAnswers: {},
        completedParts: {},
        submittedParts: {},
        visitedQuestions: {},
        sessionStartTime: null,
        remainingExamTimeSec: null
      };
    }

    if (action === TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY) {
      const pauseMs = Math.max(1000, getPauseDurationMs(monitoring));
      return {
        ...existing,
        ...base,
        participantData: snapshot.participantData || existing.participantData || {},
        selectedSectionId: snapshot.selectedSectionId ?? existing.selectedSectionId ?? null,
        selectedSectionName: snapshot.selectedSectionName ?? existing.selectedSectionName ?? null,
        currentQuestionId: snapshot.currentQuestionId ?? existing.currentQuestionId ?? null,
        currentQuestionIndex: Number(snapshot.currentQuestionIndex ?? existing.currentQuestionIndex ?? 0),
        activeSecIdx: Number(snapshot.activeSecIdx ?? existing.activeSecIdx ?? 0),
        activePartIdx: Number(snapshot.activePartIdx ?? existing.activePartIdx ?? 0),
        savedAnswers: snapshot.savedAnswers || existing.savedAnswers || {},
        completedParts: snapshot.completedParts || existing.completedParts || {},
        submittedParts: snapshot.submittedParts || existing.submittedParts || {},
        visitedQuestions: snapshot.visitedQuestions || existing.visitedQuestions || {},
        sessionStartTime: snapshot.sessionStartTime ?? existing.sessionStartTime ?? nowMs,
        remainingExamTimeSec: snapshot.remainingExamTimeSec ?? existing.remainingExamTimeSec ?? null,
        attemptStatus: ATTEMPT_STATUSES.PAUSED,
        restrictionStatus: ATTEMPT_STATUSES.PAUSED,
        pauseCountdownState: 'WAITING_FOR_RETURN',
        pauseStartedAt: nowIso,
        pauseStartedAtMs: nowMs,
        pauseEndsAtMs: null,
        pauseDurationMs: pauseMs
      };
    }

    // Default Option 1: RE_REGISTRATION_REQUIRED (resume_existing)
    return {
      ...existing,
      ...base,
      participantData: snapshot.participantData || existing.participantData || {},
      selectedSectionId: snapshot.selectedSectionId ?? existing.selectedSectionId ?? null,
      selectedSectionName: snapshot.selectedSectionName ?? existing.selectedSectionName ?? null,
      currentQuestionId: snapshot.currentQuestionId ?? existing.currentQuestionId ?? null,
      currentQuestionIndex: Number(snapshot.currentQuestionIndex ?? existing.currentQuestionIndex ?? 0),
      activeSecIdx: Number(snapshot.activeSecIdx ?? existing.activeSecIdx ?? 0),
      activePartIdx: Number(snapshot.activePartIdx ?? existing.activePartIdx ?? 0),
      savedAnswers: snapshot.savedAnswers || existing.savedAnswers || {},
      completedParts: snapshot.completedParts || existing.completedParts || {},
      submittedParts: snapshot.submittedParts || existing.submittedParts || {},
      visitedQuestions: snapshot.visitedQuestions || existing.visitedQuestions || {},
      sessionStartTime: snapshot.sessionStartTime ?? existing.sessionStartTime ?? nowMs,
      remainingExamTimeSec: snapshot.remainingExamTimeSec ?? existing.remainingExamTimeSec ?? null,
      attemptStatus: ATTEMPT_STATUSES.RE_REGISTRATION_REQUIRED,
      restrictionStatus: ATTEMPT_STATUSES.RE_REGISTRATION_REQUIRED
    };
  };

  let resultingAttempt;
  try {
    resultingAttempt = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists() ? snap.data() : {};

      // Prevent duplicate incident execution
      if (
        [
          ATTEMPT_STATUSES.BLOCKED,
          ATTEMPT_STATUSES.PAUSED,
          ATTEMPT_STATUSES.RE_REGISTRATION_REQUIRED,
          ATTEMPT_STATUSES.RESTART_REQUIRED,
          ATTEMPT_STATUSES.SUBMITTED
        ].includes(existing.attemptStatus)
      ) {
        return { ...existing, activityId, participantUid };
      }

      if (Number(existing.lastRestrictionEventAtMs || 0) > nowMs - 1500) {
        return { ...existing, activityId, participantUid };
      }

      const next = buildTransitionPayload(existing);
      tx.set(ref, { ...next, updatedAtServer: serverTimestamp() });
      return next;
    });
  } catch (err) {
    console.warn('triggerTabRestrictionEvent fallback:', err.message);
    const existingLocal = readLocalAttempt(activityId, participantUid) || {};
    resultingAttempt = buildTransitionPayload(existingLocal);
  }

  if (action === TAB_CHANGE_ACTIONS.RESTART_ACTIVITY) {
    clearLocalAttemptAndSession(activityId, participantUid);
    writeLocalAttempt(activityId, participantUid, resultingAttempt);
    // Record audit log without retaining discarded answer content
    recordActivityAuditLog(activityId, {
      action: 'tab_change_restart',
      actorUid: participantUid,
      actorName: participantName || 'Participant',
      actorEmail: participantEmail || '',
      details: 'Participant attempt restarted due to tab change / examination exit.'
    }).catch(() => {});
  } else {
    writeLocalAttempt(activityId, participantUid, resultingAttempt);
  }

  return resultingAttempt;
};

/**
 * Completes Option 1 re-registration verification and resumes existing progress.
 */
export const completeReRegistrationAttempt = async (
  activityId,
  participantUid,
  verifiedParticipantData = null
) => {
  if (!activityId || !participantUid) return null;
  const nowMs = getSynchronizedTime();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
  const existingLocal = readLocalAttempt(activityId, participantUid) || {};

  if (existingLocal.attemptStatus === ATTEMPT_STATUSES.BLOCKED) {
    throw new Error('You have been blocked from this activity.');
  }

  const patch = {
    attemptStatus: ATTEMPT_STATUSES.IN_PROGRESS,
    restrictionStatus: 'VERIFIED_RESUMED',
    reRegisteredAt: new Date(nowMs).toISOString(),
    reRegisteredAtMs: nowMs,
    ...(verifiedParticipantData ? { participantData: verifiedParticipantData } : {})
  };

  try {
    const updated = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.exists() ? snap.data() : existingLocal;
      if (cur.attemptStatus === ATTEMPT_STATUSES.BLOCKED) {
        throw new Error('You have been blocked from this activity.');
      }
      const next = { ...cur, ...patch };
      tx.set(ref, { ...next, updatedAtServer: serverTimestamp() }, { merge: true });
      return next;
    });
    writeLocalAttempt(activityId, participantUid, updated);
    return updated;
  } catch (err) {
    if (err.message?.includes('blocked')) throw err;
    const next = { ...existingLocal, ...patch };
    writeLocalAttempt(activityId, participantUid, next);
    return next;
  }
};

/**
 * Completes Option 2 restart flow cleanly.
 */
export const completeRestartAttempt = async (activityId, participantUid) => {
  if (!activityId || !participantUid) return null;
  const nowMs = getSynchronizedTime();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
  const cleanAttempt = {
    activityId,
    participantUid,
    attemptId: generateAttemptId(),
    attemptStatus: ATTEMPT_STATUSES.IN_PROGRESS,
    restrictionStatus: 'RESTARTED',
    savedAnswers: {},
    completedParts: {},
    submittedParts: {},
    visitedQuestions: {},
    currentQuestionIndex: 0,
    activeSecIdx: 0,
    activePartIdx: 0,
    sessionStartTime: nowMs,
    lastSavedAt: new Date(nowMs).toISOString(),
    lastSavedAtMs: nowMs
  };
  writeLocalAttempt(activityId, participantUid, cleanAttempt);
  try {
    await setDoc(ref, { ...cleanAttempt, updatedAtServer: serverTimestamp() });
  } catch {
    // Ignore offline error
  }
  return cleanAttempt;
};

/**
 * Resumes Option 3 paused attempt once server-synchronized pauseEndsAtMs has elapsed.
 * Shifts sessionStartTime forward by the pause duration so the pause does not consume exam time.
 */
export const resumeFromPauseAttempt = async (
  activityId,
  participantUid,
  { completedOnReturn = false } = {}
) => {
  if (!activityId || !participantUid) return null;
  const nowMs = getSynchronizedTime();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
  const existingLocal = readLocalAttempt(activityId, participantUid) || {};

  try {
    const updated = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      const cur = snap.exists() ? snap.data() : existingLocal;
      if (cur.attemptStatus !== ATTEMPT_STATUSES.PAUSED) {
        return cur;
      }
      if (!completedOnReturn && cur.pauseEndsAtMs && Number(cur.pauseEndsAtMs) > nowMs) {
        return cur;
      }
      const actualPauseMs = Math.max(0, nowMs - Number(cur.pauseStartedAtMs || nowMs));
      const shiftedStart = cur.sessionStartTime
        ? Number(cur.sessionStartTime) + actualPauseMs
        : nowMs;
      const next = {
        ...cur,
        attemptStatus: ATTEMPT_STATUSES.IN_PROGRESS,
        restrictionStatus: 'PAUSE_COMPLETED',
        sessionStartTime: shiftedStart,
        pauseResumedAt: new Date(nowMs).toISOString(),
        pauseResumedAtMs: nowMs
      };
      tx.set(ref, { ...next, updatedAtServer: serverTimestamp() }, { merge: true });
      return next;
    });
    writeLocalAttempt(activityId, participantUid, updated);
    return updated;
  } catch {
    if (!completedOnReturn && existingLocal.pauseEndsAtMs && Number(existingLocal.pauseEndsAtMs) > nowMs) {
      return existingLocal;
    }
    const actualPauseMs = Math.max(0, nowMs - Number(existingLocal.pauseStartedAtMs || nowMs));
    const next = {
      ...existingLocal,
      attemptStatus: ATTEMPT_STATUSES.IN_PROGRESS,
      restrictionStatus: 'PAUSE_COMPLETED',
      sessionStartTime: existingLocal.sessionStartTime
        ? Number(existingLocal.sessionStartTime) + actualPauseMs
        : nowMs
    };
    writeLocalAttempt(activityId, participantUid, next);
    return next;
  }
};

export const markAttemptSubmitted = async (activityId, participantUid) => {
  if (!activityId || !participantUid) return;
  const nowMs = getSynchronizedTime();
  const ref = doc(db, 'activities', activityId, 'attempts', participantUid);
  clearLocalAttemptAndSession(activityId, participantUid);
  try {
    await setDoc(
      ref,
      {
        attemptStatus: ATTEMPT_STATUSES.SUBMITTED,
        submittedAtMs: nowMs,
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
  } catch {
    // Ignore
  }
};

/**
 * Fetches activity-specific BLOCKED participants for authorized admins.
 */
export const getBlockedAttemptsForActivity = async (activityId) => {
  if (!activityId) return [];
  try {
    const q = query(
      collection(db, 'activities', activityId, 'attempts'),
      where('attemptStatus', '==', ATTEMPT_STATUSES.BLOCKED)
    );
    const snap = await getDocs(q);
    const list = [];
    snap.forEach((d) => {
      list.push({ ...d.data(), participantUid: d.id, activityId });
    });
    return list.sort((a, b) => Number(b.blockedAtMs || 0) - Number(a.blockedAtMs || 0));
  } catch (err) {
    console.warn('getBlockedAttemptsForActivity notice:', err.message);
    return [];
  }
};

/**
 * Fetches all participant attempt/registration records for an activity.
 */
export const getAttemptsForActivity = async (activityId) => {
  if (!activityId) return [];
  try {
    const snap = await getDocs(collection(db, 'activities', activityId, 'attempts'));
    const list = [];
    snap.forEach((d) => {
      list.push({ ...d.data(), participantUid: d.id, activityId });
    });
    return list.sort((a, b) => Number(b.startedAtMs || b.updatedAtMs || 0) - Number(a.startedAtMs || a.updatedAtMs || 0));
  } catch (err) {
    console.warn('getAttemptsForActivity notice:', err.message);
    return [];
  }
};
