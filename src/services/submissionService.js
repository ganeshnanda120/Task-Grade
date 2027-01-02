import {
  doc,
  getDoc,
  setDoc,
  collection,
  query,
  where,
  getDocs,
  runTransaction,
  writeBatch
} from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { db, storage } from '../firebase.js';
import { normalizeActivityQuestions, isQuestionAnswered } from '../utils/questionUtils.js';
import { resolveQuestionNegativeMark } from '../utils/negativeMarkingUtils.js';
import { ACTIVITY_PERMISSIONS, hasActivityPermission } from './activityPermissionService.js';

export const resolveEffectiveParticipantLimit = (activity) => {
  const parsedLimit = parseInt(activity?.participantLimit, 10);
  return !isNaN(parsedLimit) && parsedLimit > 0 ? parsedLimit : 100;
};

/**
 * Reads the aggregate participant count summary (contains no PII/UIDs).
 * Returns { count, reconciled } so enforcement only activates after reconciliation.
 */
export const getActivityParticipantStats = async (activityId) => {
  if (!activityId) return { count: 0, reconciled: false };
  try {
    const summarySnap = await getDoc(
      doc(db, 'activities', activityId, 'participantStats', 'summary')
    );
    if (summarySnap.exists()) {
      const data = summarySnap.data() || {};
      return {
        count: Number(data.count || 0),
        reconciled: data.reconciled === true
      };
    }
  } catch {
    // Ignore if unavailable/offline
  }
  return { count: 0, reconciled: false };
};

/**
 * Returns the authoritative aggregate participant count when reconciled,
 * or 0 before legacy reconciliation is completed.
 */
export const getActivityParticipantCount = async (activityId) => {
  const stats = await getActivityParticipantStats(activityId);
  return stats.reconciled ? stats.count : 0;
};

/**
 * Checks whether a specific user already holds a participant slot for an activity.
 */
export const hasParticipantSlot = async (activityId, userUid) => {
  if (!activityId || !userUid) return false;
  try {
    const slotSnap = await getDoc(
      doc(db, 'activities', activityId, 'participantSlots', userUid)
    );
    return slotSnap.exists();
  } catch {
    return false;
  }
};

/**
 * Atomically claims a participant slot and increments participantStats/summary
 * inside a single Firestore transaction (enforced by Firestore Security Rules).
 * Never trusts localStorage for authoritative limit enforcement.
 */
export const ensureParticipantSlotWithinLimit = async (activityId, userUid, activity) => {
  if (!activityId || !userUid) return { allowed: true };
  const effectiveLimit = resolveEffectiveParticipantLimit(activity);

  const summaryRef = doc(db, 'activities', activityId, 'participantStats', 'summary');
  const slotRef = doc(db, 'activities', activityId, 'participantSlots', userUid);
  const now = new Date().toISOString();

  try {
    return await runTransaction(db, async (tx) => {
      const [summarySnap, slotSnap] = await Promise.all([
        tx.get(summaryRef),
        tx.get(slotRef)
      ]);

      // Do not enforce new slot limits on legacy activities until reconciled,
      // and block registration while a migration is actively running.
      if (summarySnap.exists() && summarySnap.data()?.migrating === true) {
        return { allowed: false, migrationInProgress: true, effectiveLimit };
      }
      if (!summarySnap.exists() || summarySnap.data()?.reconciled !== true) {
        return { allowed: true, enforcementPendingReconciliation: true, effectiveLimit };
      }

      if (slotSnap.exists()) {
        return { allowed: true, alreadyRegistered: true, effectiveLimit };
      }

      const currentCount = Number(summarySnap.data()?.count || 0);
      if (currentCount >= effectiveLimit) {
        return { allowed: false, limitReached: effectiveLimit };
      }

      tx.set(slotRef, {
        participantUid: userUid,
        activityId,
        registeredAt: now
      });
      tx.update(summaryRef, {
        count: currentCount + 1,
        reconciled: true,
        updatedAt: now
      });

      return {
        allowed: true,
        alreadyRegistered: false,
        effectiveLimit,
        count: currentCount + 1
      };
    });
  } catch (err) {
    if (err?.code === 'permission-denied') {
      // Never blindly report limitReached on permission-denied: verify actual summary state first.
      try {
        const verifySnap = await getDoc(summaryRef);
        if (verifySnap.exists()) {
          const vData = verifySnap.data() || {};
          if (vData.migrating === true) {
            return { allowed: false, migrationInProgress: true, effectiveLimit };
          }
          if (vData.reconciled === true && Number(vData.count || 0) >= effectiveLimit) {
            return { allowed: false, limitReached: effectiveLimit };
          }
        }
      } catch (verifyErr) {
        if (verifyErr?.code === 'permission-denied') {
          // Rules for participantStats/participantSlots are not active on this project yet;
          // do not falsely block participants with a misleading "Limit Reached" error.
          return { allowed: true, enforcementUnavailable: true, effectiveLimit };
        }
      }
    }
    throw new Error('Unable to verify activity participant capacity. Please check your connection and try again.', { cause: err });
  }
};

/**
 * Idempotent legacy backfill/reconciliation for an activity's participantSlots & participantStats/summary.
 * Supports dryRun=true to preview how many records would be created, skipped, or removed.
 */
export const reconcileLegacyParticipantSlots = async (activityId, adminUid, { dryRun = false } = {}) => {
  if (!activityId || !adminUid) {
    throw new Error('Activity ID and Admin UID are required for reconciliation.');
  }

  const actSnap = await getDoc(doc(db, 'activities', activityId));
  if (!actSnap.exists()) {
    throw new Error('Activity not found.');
  }
  const activity = { activityId, ...actSnap.data() };
  const canReconcile =
    hasActivityPermission(activity, adminUid, ACTIVITY_PERMISSIONS.EVALUATION) ||
    activity.ownerUid === adminUid ||
    activity.adminUid === adminUid;
  if (!canReconcile) {
    throw new Error('Unauthorized: Evaluation or Owner permission is required to reconcile participant slots.');
  }

  const [subsSnap, slotsSnap] = await Promise.all([
    getDocs(query(collection(db, 'submissions'), where('activityId', '==', activityId))),
    getDocs(collection(db, 'activities', activityId, 'participantSlots'))
  ]);

  const validParticipants = new Map();
  let invalidOrDeletedCount = 0;

  subsSnap.forEach((docSnap) => {
    const sub = docSnap.data() || {};
    const uid = String(sub.userUid || '').trim();
    if (!uid || sub.deletedByAdmin === true) {
      invalidOrDeletedCount++;
      return;
    }
    if (!validParticipants.has(uid)) {
      validParticipants.set(uid, sub.submittedAt || new Date().toISOString());
    }
  });

  const existingSlotUids = new Set();
  slotsSnap.forEach((docSnap) => {
    existingSlotUids.add(docSnap.id);
  });

  const toCreate = [];
  let skippedCount = 0;
  validParticipants.forEach((registeredAt, uid) => {
    if (existingSlotUids.has(uid)) {
      skippedCount++;
    } else {
      toCreate.push({ uid, registeredAt });
    }
  });

  const toRemove = [];
  existingSlotUids.forEach((uid) => {
    if (!validParticipants.has(uid)) {
      toRemove.push(uid);
    }
  });

  if (!dryRun) {
    const summaryRef = doc(db, 'activities', activityId, 'participantStats', 'summary');
    const lockId = `mig_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const lockStartedAt = new Date().toISOString();
    const STALE_LOCK_MS = 90 * 1000; // 90-second renewable lease

    const renewMigrationLease = async () => {
      const renewedAt = new Date().toISOString();
      await runTransaction(db, async (tx) => {
        const summarySnap = await tx.get(summaryRef);
        const cur = summarySnap.exists() ? summarySnap.data() || {} : {};
        if (cur.migrating !== true || cur.migrationLockId !== lockId) {
          throw new Error('Migration lock lost or superseded by a newer migration.');
        }
        tx.set(summaryRef, {
          count: Number(cur.count || 0),
          reconciled: false,
          migrating: true,
          migrationLockId: lockId,
          migrationStartedAt: renewedAt,
          updatedAt: renewedAt
        });
      });
    };

    // Acquire migration lock and mark reconciled: false before any batch writes
    await runTransaction(db, async (tx) => {
      const summarySnap = await tx.get(summaryRef);
      const existing = summarySnap.exists() ? summarySnap.data() || {} : {};
      if (existing.migrating === true && existing.migrationStartedAt) {
        const ageMs = Date.now() - new Date(existing.migrationStartedAt).getTime();
        if (!Number.isNaN(ageMs) && ageMs < STALE_LOCK_MS) {
          throw new Error('Migration already in progress for this activity.');
        }
      }
      tx.set(summaryRef, {
        count: Number(existing.count || 0),
        reconciled: false,
        migrating: true,
        migrationLockId: lockId,
        migrationStartedAt: lockStartedAt,
        updatedAt: lockStartedAt
      });
    });

    try {
      const BATCH_MAX_OPS = 450;
      const ops = [
        ...toCreate.map(({ uid, registeredAt }) => ({
          type: 'set',
          ref: doc(db, 'activities', activityId, 'participantSlots', uid),
          data: { participantUid: uid, activityId, registeredAt }
        })),
        ...toRemove.map((uid) => ({
          type: 'delete',
          ref: doc(db, 'activities', activityId, 'participantSlots', uid)
        }))
      ];

      for (let i = 0; i < ops.length; i += BATCH_MAX_OPS) {
        const batch = writeBatch(db);
        const chunk = ops.slice(i, i + BATCH_MAX_OPS);
        chunk.forEach((op) => {
          if (op.type === 'set') {
            batch.set(op.ref, op.data);
          } else {
            batch.delete(op.ref);
          }
        });
        await batch.commit();
        // Renew lease after every successful 450-op batch while verifying lock ownership
        await renewMigrationLease();
      }

      // Verify actual participantSlots match expected count before finalizing
      const verifySlotsSnap = await getDocs(collection(db, 'activities', activityId, 'participantSlots'));
      const verifiedSlotCount = verifySlotsSnap.size;
      if (verifiedSlotCount !== validParticipants.size) {
        throw new Error(
          `Migration verification mismatch: expected ${validParticipants.size} slots, found ${verifiedSlotCount}.`
        );
      }

      const finalizedAt = new Date().toISOString();
      await runTransaction(db, async (tx) => {
        const summarySnap = await tx.get(summaryRef);
        const cur = summarySnap.exists() ? summarySnap.data() || {} : {};
        if (cur.migrationLockId !== lockId) {
          throw new Error('Migration lock lost before finalization.');
        }
        tx.set(summaryRef, {
          count: verifiedSlotCount,
          reconciled: true,
          migrating: false,
          migrationLockId: null,
          migrationStartedAt: null,
          updatedAt: finalizedAt
        });
      });
    } catch (migErr) {
      // Release lock on failure while keeping reconciled: false so retry is safe
      try {
        await runTransaction(db, async (tx) => {
          const summarySnap = await tx.get(summaryRef);
          const cur = summarySnap.exists() ? summarySnap.data() || {} : {};
          if (cur.migrationLockId === lockId) {
            tx.set(summaryRef, {
              count: Number(cur.count || 0),
              reconciled: false,
              migrating: false,
              migrationLockId: null,
              migrationStartedAt: null,
              updatedAt: new Date().toISOString()
            });
          }
        });
      } catch {
        // Ignore lock cleanup error
      }
      throw migErr;
    }
  }

  return {
    activityId,
    dryRun,
    totalValidParticipants: validParticipants.size,
    invalidOrDeletedSubmissions: invalidOrDeletedCount,
    existingSlotsCount: existingSlotUids.size,
    createdCount: dryRun ? 0 : toCreate.length,
    wouldCreateCount: toCreate.length,
    removedStaleSlotsCount: dryRun ? 0 : toRemove.length,
    wouldRemoveStaleSlotsCount: toRemove.length,
    skippedCount,
    reconciled: !dryRun
  };
};

/**
 * Uploads a student answer file (e.g. photo or PDF of written work) to Firebase Storage
 * @param {string} activityId 
 * @param {File} file 
 * @returns {Promise<{ url: string, name: string, type: string, size: number }>}
 */
export const uploadStudentAnswerFile = async (activityId, file) => {
  if (!file || !activityId) return null;

  const isImage = file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(file.name);
  const fileType = isImage ? 'image' : 'pdf';
  const cleanName = file.name.replace(/[^a-zA-Z0-9.-]/g, '_');
  const filename = `${Date.now()}_${cleanName}`;

  try {
    const storageRef = ref(storage, `submissions/${activityId}/answers/${filename}`);
    const snapshot = await uploadBytes(storageRef, file);
    const downloadURL = await getDownloadURL(snapshot.ref);

    return {
      id: `file_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      url: downloadURL,
      name: file.name,
      type: fileType,
      size: file.size
    };
  } catch (err) {
    console.warn("Storage upload notice (falling back to Data URL for student submission):", err.message);
    const dataUrl = await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result || '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(file);
    });

    return {
      id: `file_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
      url: dataUrl,
      name: file.name,
      type: fileType,
      size: file.size
    };
  }
};

/**
 * Calculate automated MCQ scores & negative marking
 * @param {object} activity 
 * @param {object} answersMap { [questionId]: answerValue }
 * @param {Array|null} targetQuestions Optional isolated list of questions to grade (e.g. for a selected section)
 * @returns {object}
 */
export const calculateMcqAutoGrades = (activity, answersMap = {}, targetQuestions = null) => {
  const isAutoGrade = activity?.autoGradeMCQ === true;

  const autoMcqMarks = {};
  const questionGrades = {};
  let totalMcqMax = 0;
  let totalMcqObtained = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  let unansweredCount = 0;

  const candidateQuestions = Array.isArray(targetQuestions) && targetQuestions.length > 0
    ? targetQuestions
    : normalizeActivityQuestions(activity).allQuestions;

  candidateQuestions.forEach((q) => {
    if (!q || q.type !== 'mcq') return;

    const maxM = parseFloat(q.marks || 0);
    totalMcqMax += maxM;

    const studentAns = answersMap[q.id];
    const correctIndices = q.correctIndices || (q.correctOptionIndex !== undefined ? [q.correctOptionIndex] : [0]);

    if (!isAutoGrade) {
      // Manual grading designated by admin
      return;
    }

    if (studentAns === undefined || studentAns === null || studentAns === '' || (Array.isArray(studentAns) && studentAns.length === 0)) {
      unansweredCount++;
      autoMcqMarks[q.id] = 0;
      questionGrades[q.id] = {
        marksAwarded: 0,
        feedback: '',
        isAutoGraded: true
      };
      return;
    }

    // Single choice vs multiple choice matching
    const isCorrect = Array.isArray(studentAns)
      ? [...studentAns].sort().join(',') === [...correctIndices].sort().join(',')
      : correctIndices.includes(Number(studentAns));

    if (isCorrect) {
      correctCount++;
      totalMcqObtained += maxM;
      autoMcqMarks[q.id] = maxM;
      questionGrades[q.id] = {
        marksAwarded: maxM,
        feedback: '',
        isAutoGraded: true
      };
    } else {
      incorrectCount++;
      const penalty = resolveQuestionNegativeMark(activity, q);
      const finalMarks = penalty > 0 ? -penalty : 0;

      totalMcqObtained += finalMarks;
      autoMcqMarks[q.id] = finalMarks;
      questionGrades[q.id] = {
        marksAwarded: finalMarks,
        feedback: '',
        isAutoGraded: true
      };
    }
  });

  return {
    totalMcqMax,
    totalMcqObtained: Math.max(0, totalMcqObtained),
    correctCount,
    incorrectCount,
    unansweredCount,
    autoMcqMarks,
    questionGrades
  };
};

/**
 * Saves a student's submission to Firestore & local storage
 * @param {string} activityId 
 * @param {object} submissionPayload 
 * @returns {Promise<object>}
 */
export const submitStudentActivity = async (activityId, submissionPayload) => {
  if (!activityId) throw new Error("Activity ID is required");
  if (!submissionPayload?.userUid) {
    throw new Error("Authentication required: submission must include authenticated userUid");
  }

  // Deterministic per-participant-per-activity ID prevents duplicate submissions on retry/double-click
  const submissionId = `sub_${activityId}_${submissionPayload.userUid}`;
  const now = new Date().toISOString();
  const existingSubRef = doc(db, 'submissions', submissionId);

  try {
    const existingSnap = await getDoc(existingSubRef);
    if (existingSnap.exists() && existingSnap.data()?.deletedByAdmin !== true) {
      return { ...existingSnap.data(), submissionId, duplicatePrevented: true };
    }
  } catch {
    // Proceed to standard submission flow if offline
  }

  // Enforce participant slot limit before saving a new submission
  const slotCheck = await ensureParticipantSlotWithinLimit(
    activityId,
    submissionPayload.userUid,
    submissionPayload.activity
  );
  if (slotCheck && slotCheck.allowed === false) {
    if (slotCheck.migrationInProgress) {
      throw new Error('Activity participant records are currently being synchronized. Please try again in a moment.');
    }
    throw new Error(`Participant limit (${slotCheck.limitReached}) reached for this activity.`);
  }

  // Normalize questions & sections
  const normalized = normalizeActivityQuestions(submissionPayload.activity);
  
  // Check if participant attended a specific Section/Group
  let targetQuestions = normalized.allQuestions;
  let selectedSectionMeta = null;

  if (submissionPayload.selectedSectionId && normalized.isSectionBased && Array.isArray(normalized.sections)) {
    const matchedSec = normalized.sections.find((s) => String(s.id) === String(submissionPayload.selectedSectionId));
    if (matchedSec) {
      selectedSectionMeta = matchedSec;
      const secQs = [];
      (matchedSec.parts || []).forEach((p) => {
        (p.questions || []).forEach((q) => {
          if (q) secQs.push(q);
        });
      });
      if (secQs.length > 0) {
        targetQuestions = secQs;
      }
    }
  }

  // Calculate MCQ grades if autoGradeMCQ is on against isolated target questions
  const mcqGrading = calculateMcqAutoGrades(submissionPayload.activity, submissionPayload.answers, targetQuestions);

  // Check if evaluated questions require manual grading (non-MCQ questions or autoGradeMCQ is OFF)
  const isAutoGradeMcq = submissionPayload.activity?.autoGradeMCQ === true;
  const hasManualQuestions = targetQuestions.some((q) => q && q.type !== 'mcq');
  const requiresManualEvaluation = hasManualQuestions || !isAutoGradeMcq;

  // Accurately calculate total unanswered count across target question types (MCQ, written, upload)
  const totalUnanswered = targetQuestions.filter((q) => !isQuestionAnswered(q, submissionPayload.answers)).length;

  const totalPossibleMarks = selectedSectionMeta?.totalMarks
    ? parseFloat(selectedSectionMeta.totalMarks)
    : targetQuestions.reduce((acc, q) => acc + (parseFloat(q.marks) || 0), 0);

  const compactActivityMeta = submissionPayload.activity
    ? {
        activityId: submissionPayload.activity.activityId || activityId,
        title: submissionPayload.activity.title || '',
        purpose: submissionPayload.activity.purpose || 'Exam',
        customPurposeName: submissionPayload.activity.customPurposeName || '',
        adminUid: submissionPayload.activity.adminUid || '',
        autoGradeMCQ: submissionPayload.activity.autoGradeMCQ === true,
        enableNegativeMarking: Boolean(submissionPayload.activity.enableNegativeMarking),
        negativeMarkValue: submissionPayload.activity.negativeMarkValue ?? '',
        allQuestionsNegativeMarkValue: submissionPayload.activity.allQuestionsNegativeMarkValue ?? ''
      }
    : null;

  const finalPayload = {
    ...submissionPayload,
    activity: compactActivityMeta,
    submissionId,
    activityId,
    adminUid: submissionPayload.activity?.adminUid || '',
    submittedAt: now,
    status: requiresManualEvaluation ? 'Submitted' : 'Checked',
    autoMcqMarks: mcqGrading.autoMcqMarks,
    questionGrades: mcqGrading.questionGrades,
    score: mcqGrading.totalMcqObtained,
    totalMarksPossible: totalPossibleMarks,
    correctAnswers: mcqGrading.correctCount,
    incorrectAnswers: mcqGrading.incorrectCount,
    unansweredQuestions: totalUnanswered,
    totalAttemptQuestions: targetQuestions.length,
    selectedSectionId: submissionPayload.selectedSectionId || selectedSectionMeta?.id || null,
    selectedSectionName: submissionPayload.selectedSectionName || selectedSectionMeta?.name || null
  };

  // Cache locally
  try {
    localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(finalPayload));
    // Clear active in-progress student session
    localStorage.removeItem(`quizora_active_session_${activityId}`);
  } catch {
    // Ignore quota
  }

  // Write to Firestore submissions collection
  try {
    const docRef = doc(db, 'submissions', submissionId);
    await setDoc(docRef, finalPayload);
  } catch (err) {
    console.warn("Firestore submission write notice:", err.message);
  }

  return finalPayload;
};
