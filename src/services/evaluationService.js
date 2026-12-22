import { doc, getDoc, setDoc, deleteDoc, getDocs, collection, query, where, runTransaction } from 'firebase/firestore';
import { auth, db } from '../firebase.js';
import {
  normalizeActivityQuestions,
  isQuestionAnswered
} from '../utils/questionUtils.js';
import { getActiveQuestionIdsForAnswers } from '../utils/questionCombinationUtils.js';
import {
  ACTIVITY_PERMISSIONS,
  hasActivityPermission,
  recordActivityAuditLog
} from './activityPermissionService.js';
import {
  canEditSubmissionUnderShare,
  recordShareAuditEvent,
  revalidateShareAccess
} from './answerSheetShareService.js';
import { sortNewestFirst } from '../utils/timeUtils.js';

/**
 * Verifies Evaluation permission against the authoritative Firestore activity document.
 */
const assertEvaluationAuthorization = async (activityId, fallbackActivity, actorUid) => {
  const uid = actorUid || auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Unauthorized: Authentication is required to evaluate submissions.');
  }

  let authoritativeActivity = fallbackActivity;
  if (activityId) {
    try {
      const actSnap = await getDoc(doc(db, 'activities', activityId));
      if (actSnap.exists()) {
        authoritativeActivity = { activityId, ...actSnap.data() };
      }
    } catch (err) {
      console.warn('Evaluation permission lookup notice:', err.message);
    }
  }

  if (authoritativeActivity && !hasActivityPermission(authoritativeActivity, uid, ACTIVITY_PERMISSIONS.EVALUATION)) {
    throw new Error('Unauthorized: You do not have Evaluation permission for this activity.');
  }

  return authoritativeActivity;
};

/**
 * Normalizes the evaluation status of a submission
 * @param {object} submission 
 * @param {object} [activity] 
 * @returns {'pending'|'partially_checked'|'completed'}
 */
export const getSubmissionEvaluationStatus = (submission, activity = null) => {
  if (!submission) return 'pending';
  if (submission.evaluationStatus) return submission.evaluationStatus;
  const hasGrades = submission.questionGrades && Object.keys(submission.questionGrades).length > 0;
  if ((submission.status === 'Checked' || submission.status === 'Graded') && (activity?.autoGradeMCQ !== false || hasGrades)) {
    return 'completed';
  }
  if (submission.status === 'Partially Checked' || submission.status === 'In Review') return 'partially_checked';

  if (activity) {
    const normalized = normalizeActivityQuestions(activity);
    let targetQuestions = normalized.allQuestions;

    if (submission.selectedSectionId && normalized.isSectionBased && Array.isArray(normalized.sections)) {
      const matchedSec = normalized.sections.find((s) => String(s.id) === String(submission.selectedSectionId));
      if (matchedSec) {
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

    const grades = submission.questionGrades || {};
    let evaluatedCount = 0;
    targetQuestions.forEach((q) => {
      const g = grades[q.id];
      if (g && g.marksAwarded !== undefined && g.marksAwarded !== null && g.marksAwarded !== '') {
        evaluatedCount++;
      }
    });

    if (evaluatedCount === 0) return 'pending';
    if (evaluatedCount === targetQuestions.length) return 'completed';
    return 'partially_checked';
  }

  return 'pending';
};

/**
 * Normalizes the publication status of a submission
 * @param {object} submission 
 * @returns {'published'|'unpublished'}
 */
export const getSubmissionPublicationStatus = (submission) => {
  if (!submission) return 'unpublished';
  if (submission.isPublished === true || submission.publicationStatus === 'published' || submission.resultsPublished === true) {
    return 'published';
  }
  return 'unpublished';
};

/**
 * Calculates high-level evaluation stats for an activity
 * @param {object} activity 
 * @param {Array} submissions 
 * @returns {object}
 */
export const getEvaluationStats = (activity, submissions = []) => {
  const totalSubmitted = submissions.length;
  let totalRegistered = totalSubmitted;

  if (activity?.participantLimit && !isNaN(parseInt(activity.participantLimit, 10))) {
    totalRegistered = parseInt(activity.participantLimit, 10);
  }

  let pendingEvaluations = 0;
  let partiallyChecked = 0;
  let completedEvaluations = 0;
  let publishedResults = 0;

  submissions.forEach((sub) => {
    const evalStatus = getSubmissionEvaluationStatus(sub, activity);
    const pubStatus = getSubmissionPublicationStatus(sub);

    if (pubStatus === 'published') {
      publishedResults++;
    }

    if (evalStatus === 'completed') {
      completedEvaluations++;
    } else if (evalStatus === 'partially_checked') {
      partiallyChecked++;
    } else {
      pendingEvaluations++;
    }
  });

  return {
    totalRegistered: Math.max(totalRegistered, totalSubmitted),
    totalSubmitted,
    pendingEvaluations,
    partiallyChecked,
    completedEvaluations,
    publishedResults
  };
};

/**
 * Validates individual question marks against limits & rules
 * @param {number|string} rawMarks 
 * @param {object} question 
 * @param {object} activity 
 * @returns {{ valid: boolean, error?: string, numericMarks?: number }}
 */
export const validateQuestionMarks = (rawMarks, question, activity = {}) => {
  if (rawMarks === '' || rawMarks === null || rawMarks === undefined) {
    return { valid: true, numericMarks: null };
  }

  const num = parseFloat(rawMarks);
  if (isNaN(num)) {
    return { valid: false, error: 'Marks must be a valid number.' };
  }

  const maxM = question.marks ? parseFloat(question.marks) : 0;
  const isNegEnabled = !!activity.enableNegativeMarking;
  const defaultNeg = parseFloat(activity.negativeMarkValue || '0.25') || 0;
  const qNeg = question.negativeMark !== undefined ? parseFloat(question.negativeMark) : defaultNeg;
  const minAllowed = isNegEnabled ? -qNeg : 0;

  if (num > maxM) {
    return { valid: false, error: `Awarded marks cannot exceed maximum marks (${maxM}).` };
  }

  if (num < minAllowed) {
    return { valid: false, error: `Awarded marks cannot be less than ${minAllowed}.` };
  }

  return { valid: true, numericMarks: num };
};

/**
 * Calculates complete question-wise, part-wise, section-wise, and overall evaluation
 * @param {object} activity 
 * @param {object} submission 
 * @param {object} currentGrades { [qId]: { marksAwarded, feedback, isManuallyOverridden } }
 * @returns {object}
 */
export const calculateSubmissionEvaluation = (activity, submission, currentGrades = {}) => {
  const isAutoGradeEnabled = activity?.autoGradeMCQ !== false;
  const isNegativeMarking = !!activity?.enableNegativeMarking;
  const defaultNeg = parseFloat(activity?.negativeMarkValue || '0.25') || 0;

  const normalized = normalizeActivityQuestions(activity);
  const answersMap = submission.answers || {};

  const activeQuestionIds = new Set();
  const collectPartActiveIds = (part) => {
    getActiveQuestionIdsForAnswers(part, answersMap).forEach((id) => activeQuestionIds.add(String(id)));
  };
  if (normalized.isSectionBased && Array.isArray(normalized.sections)) {
    normalized.sections.forEach((sec) => (sec.parts || []).forEach(collectPartActiveIds));
  } else if (Array.isArray(normalized.parts)) {
    normalized.parts.forEach(collectPartActiveIds);
  }

  const evaluatedQuestionsMap = {};
  let totalMaxMarks = 0;
  let totalObtainedMarks = 0;
  let evaluatedCount = 0;
  let activeQuestionsCount = 0;
  let correctCount = 0;
  let incorrectCount = 0;
  let partialCount = 0;
  let unansweredCount = 0;

  const partScores = {};
  const sectionScores = {};

  normalized.allQuestions.forEach((q) => {
    const maxM = q.marks ? parseFloat(q.marks) : 0;
    const isExcludedAlternative =
      activeQuestionIds.size > 0 && !activeQuestionIds.has(String(q.id));

    if (isExcludedAlternative) {
      evaluatedQuestionsMap[q.id] = {
        questionId: q.id,
        marksAwarded: '',
        numericAwarded: null,
        maxMarks: maxM,
        feedback: 'Unselected OR alternative',
        evalStatus: 'excluded_alternative',
        isExcludedAlternative: true,
        isAutoGraded: false,
        isAnswered: isQuestionAnswered(q, answersMap),
        evaluatedAt: null
      };
      return;
    }

    activeQuestionsCount += 1;
    totalMaxMarks += maxM;

    const answered = isQuestionAnswered(q, answersMap);
    if (!answered) {
      unansweredCount++;
    }

    const currentGrade = currentGrades[q.id] || submission.questionGrades?.[q.id] || {};
    const hasManualEntry = currentGrade.marksAwarded !== undefined &&
      currentGrade.marksAwarded !== null &&
      currentGrade.marksAwarded !== '';

    let awarded;
    let evalStatus;
    let isAutoGraded = false;
    let feedback = currentGrade.feedback || '';

    if (isAutoGradeEnabled && q.type === 'mcq') {
      if (hasManualEntry && currentGrade.isManuallyOverridden) {
        awarded = parseFloat(currentGrade.marksAwarded);
        evalStatus = 'evaluated';
        isAutoGraded = false;
        evaluatedCount++;
      } else {
        isAutoGraded = true;
        evalStatus = 'evaluated';
        evaluatedCount++;

        const studentAns = answersMap[q.id];
        const correctIndices = q.correctIndices || (q.correctOptionIndex !== undefined ? [q.correctOptionIndex] : [0]);

        if (!answered) {
          awarded = 0;
          if (!feedback) feedback = 'Unanswered';
        } else {
          const isCorrect = Array.isArray(studentAns)
            ? [...studentAns].sort().join(',') === [...correctIndices].sort().join(',')
            : correctIndices.includes(Number(studentAns));

          if (isCorrect) {
            awarded = maxM;
            if (!feedback) feedback = 'Correct Answer';
          } else {
            const negVal = q.negativeMark !== undefined && q.negativeMark !== null ? parseFloat(q.negativeMark) : defaultNeg;
            const penalty = isNegativeMarking ? negVal : 0;
            awarded = -penalty;
            if (!feedback) feedback = isNegativeMarking ? `Incorrect Answer (-${penalty} marks)` : 'Incorrect Answer';
          }
        }
      }
    } else {
      if (hasManualEntry) {
        awarded = parseFloat(currentGrade.marksAwarded);
        evalStatus = 'evaluated';
        evaluatedCount++;
      } else {
        evalStatus = 'pending';
        awarded = null;
      }
    }

    if (evalStatus === 'evaluated' && awarded !== null) {
      totalObtainedMarks += awarded;

      if (awarded === maxM && maxM > 0) {
        correctCount++;
      } else if (awarded > 0 && awarded < maxM) {
        partialCount++;
      } else if (awarded <= 0 && answered) {
        incorrectCount++;
      }
    }

    evaluatedQuestionsMap[q.id] = {
      questionId: q.id,
      marksAwarded: awarded !== null ? awarded : '',
      numericAwarded: awarded,
      maxMarks: maxM,
      feedback,
      evalStatus,
      isAutoGraded,
      isAnswered: answered,
      evaluatedAt: currentGrade.evaluatedAt || new Date().toISOString()
    };
  });

  if (normalized.isSectionBased && Array.isArray(normalized.sections)) {
    normalized.sections.forEach((sec) => {
      let secMax = 0;
      let secObtained = 0;

      (sec.parts || []).forEach((part) => {
        let partMax = 0;
        let partObtained = 0;

        (part.questions || []).forEach((q) => {
          const qEval = evaluatedQuestionsMap[q.id];
          if (qEval && !qEval.isExcludedAlternative) {
            partMax += qEval.maxMarks;
            if (qEval.numericAwarded !== null) {
              partObtained += qEval.numericAwarded;
            }
          }
        });

        partScores[part.id] = {
          title: part.title || 'Part',
          maxMarks: partMax,
          obtainedMarks: partObtained
        };

        secMax += partMax;
        secObtained += partObtained;
      });

      sectionScores[sec.id] = {
        title: sec.title || sec.name || 'Section',
        maxMarks: secMax,
        obtainedMarks: secObtained
      };
    });
  } else if (Array.isArray(normalized.parts)) {
    normalized.parts.forEach((part) => {
      let partMax = 0;
      let partObtained = 0;

      (part.questions || []).forEach((q) => {
        const qEval = evaluatedQuestionsMap[q.id];
        if (qEval && !qEval.isExcludedAlternative) {
          partMax += qEval.maxMarks;
          if (qEval.numericAwarded !== null) {
            partObtained += qEval.numericAwarded;
          }
        }
      });

      partScores[part.id] = {
        title: part.title || 'Part',
        maxMarks: partMax,
        obtainedMarks: partObtained
      };
    });
  }

  let finalTotalMaxMarks = totalMaxMarks;
  let finalTotalObtained = totalObtainedMarks;
  let finalTotalQuestions = activeQuestionsCount || normalized.allQuestions.length;
  let finalEvaluatedCount = evaluatedCount;
  let finalCorrectCount = correctCount;
  let finalIncorrectCount = incorrectCount;
  let finalPartialCount = partialCount;
  let finalUnansweredCount = unansweredCount;

  if (submission.selectedSectionId && normalized.isSectionBased && Array.isArray(normalized.sections)) {
    const matchedSec = normalized.sections.find((s) => String(s.id) === String(submission.selectedSectionId));
    if (matchedSec) {
      const secQIds = new Set();
      (matchedSec.parts || []).forEach((p) => {
        (p.questions || []).forEach((q) => {
          if (q) secQIds.add(q.id);
        });
      });

      if (secQIds.size > 0) {
        finalTotalQuestions = secQIds.size;
        finalTotalMaxMarks = matchedSec.totalMarks
          ? parseFloat(matchedSec.totalMarks)
          : (sectionScores[matchedSec.id]?.maxMarks || 0);
        finalTotalObtained = sectionScores[matchedSec.id]?.obtainedMarks || 0;

        let evalC = 0;
        let corrC = 0;
        let incorrC = 0;
        let partC = 0;
        let unansC = 0;

        secQIds.forEach((qId) => {
          const qEval = evaluatedQuestionsMap[qId];
          if (qEval) {
            if (qEval.evalStatus === 'evaluated') evalC++;
            if (!qEval.isAnswered) unansC++;
            if (qEval.numericAwarded === qEval.maxMarks && qEval.maxMarks > 0) corrC++;
            else if (qEval.numericAwarded > 0 && qEval.numericAwarded < qEval.maxMarks) partC++;
            else if (qEval.numericAwarded <= 0 && qEval.isAnswered) incorrC++;
          }
        });

        finalEvaluatedCount = evalC;
        finalCorrectCount = corrC;
        finalIncorrectCount = incorrC;
        finalPartialCount = partC;
        finalUnansweredCount = unansC;
      }
    }
  }

  const isComplete = finalEvaluatedCount === finalTotalQuestions && finalTotalQuestions > 0;
  const percentage = finalTotalMaxMarks > 0
    ? Math.max(0, parseFloat(((Math.max(0, finalTotalObtained) / finalTotalMaxMarks) * 100).toFixed(1)))
    : 100.0;

  return {
    totalMaxMarks: finalTotalMaxMarks,
    totalObtainedMarks: Math.max(0, finalTotalObtained),
    rawObtainedMarks: finalTotalObtained,
    percentage,
    totalQuestions: finalTotalQuestions,
    evaluatedCount: finalEvaluatedCount,
    isComplete,
    correctCount: finalCorrectCount,
    incorrectCount: finalIncorrectCount,
    partialCount: finalPartialCount,
    unansweredCount: finalUnansweredCount,
    partScores,
    sectionScores,
    questionGrades: evaluatedQuestionsMap
  };
};

/**
 * Saves evaluation progress (draft or complete) and maintains audit history.
 * Strictly validates Evaluation permission against the authoritative activity record.
 * @param {string} submissionId 
 * @param {object} params
 * @returns {Promise<object>} Updated submission
 */
export const saveEvaluation = async (submissionId, {
  activity,
  submission,
  grades,
  overallRemark = '',
  isPublishing = false,
  evaluator = {},
  shareTokenHash = null,
  expectedVersion = null,
  forceOverwrite = false
}) => {
  if (!submissionId) throw new Error("Submission ID is required");

  const targetActivityId = activity?.activityId || submission?.activityId;
  let evalActivity = activity;

  if (shareTokenHash) {
    if (isPublishing) {
      throw new Error('Unauthorized: Shared link recipients cannot publish results.');
    }
    await revalidateShareAccess(shareTokenHash, submission, { requireEdit: true });
    if (targetActivityId) {
      const actSnap = await getDoc(doc(db, 'activities', targetActivityId));
      if (actSnap.exists()) {
        evalActivity = { activityId: targetActivityId, ...actSnap.data() };
      }
    }
  } else {
    const authoritativeActivity = await assertEvaluationAuthorization(targetActivityId, activity, evaluator?.uid);
    evalActivity = authoritativeActivity || activity;
  }

  const now = new Date().toISOString();
  const evaluationResult = calculateSubmissionEvaluation(evalActivity, submission, grades);

  if (isPublishing && !evaluationResult.isComplete) {
    const pendingQuestions = evaluationResult.totalQuestions - evaluationResult.evaluatedCount;
    throw new Error(`Cannot publish result: ${pendingQuestions} question(s) are still pending evaluation.`);
  }

  const actorUid = evaluator.uid || auth.currentUser?.uid || submission.adminUid || '';
  const actorName = evaluator.name || evaluator.fullName || evaluator.email || 'Admin';

  const previousScore = submission.score;
  const previousStatus = submission.evaluationStatus || 'pending';
  const newEvalStatus = evaluationResult.isComplete ? 'completed' : (evaluationResult.evaluatedCount > 0 ? 'partially_checked' : 'pending');

  const persistentQuestionGrades = {};
  Object.entries(evaluationResult.questionGrades).forEach(([qId, qData]) => {
    persistentQuestionGrades[qId] = {
      marksAwarded: qData.marksAwarded,
      maxMarks: qData.maxMarks,
      feedback: qData.feedback || '',
      isAutoGraded: qData.isAutoGraded || false,
      evalStatus: qData.evalStatus,
      evaluatedAt: qData.evaluatedAt || now,
      evaluatorUid: actorUid
    };
  });

  const auditAction = isPublishing
    ? (submission.isPublished ? 'republished_with_updates' : 'result_published')
    : (evaluationResult.isComplete ? 'evaluation_completed' : 'evaluation_draft_saved');

  const auditEntry = {
    auditId: `audit_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
    timestamp: now,
    evaluatorUid: actorUid,
    evaluatorName: actorName,
    action: auditAction,
    previousScore: previousScore !== undefined ? previousScore : null,
    newScore: evaluationResult.totalObtainedMarks,
    previousStatus,
    newStatus: newEvalStatus,
    isPublished: isPublishing ? true : Boolean(submission.isPublished)
  };

  const existingHistory = Array.isArray(submission.evaluationHistory) ? submission.evaluationHistory : [];
  const updatedHistory = [...existingHistory, auditEntry];

  const updatedPayload = {
    ...submission,
    submissionId,
    activityId: evalActivity.activityId || submission.activityId,
    adminUid: evalActivity.adminUid || submission.adminUid,
    questionGrades: persistentQuestionGrades,
    overallRemark: overallRemark || submission.overallRemark || '',
    score: evaluationResult.totalObtainedMarks,
    rawScore: evaluationResult.rawObtainedMarks,
    totalMarks: evaluationResult.totalMaxMarks,
    percentage: evaluationResult.percentage,
    partScores: evaluationResult.partScores,
    sectionScores: evaluationResult.sectionScores,
    correctAnswers: evaluationResult.correctCount,
    incorrectAnswers: evaluationResult.incorrectCount,
    partialAnswers: evaluationResult.partialCount,
    unansweredQuestions: evaluationResult.unansweredCount,
    evaluationStatus: newEvalStatus,
    status: evaluationResult.isComplete ? 'Checked' : 'Partially Checked',
    isPublished: isPublishing ? true : Boolean(submission.isPublished),
    publicationStatus: isPublishing ? 'published' : (submission.isPublished ? 'published' : 'unpublished'),
    publishedAt: isPublishing ? (submission.publishedAt || now) : submission.publishedAt || null,
    publishedBy: isPublishing ? actorName : submission.publishedBy || null,
    lastEvaluatedAt: now,
    lastEvaluatedBy: actorName,
    lastEvaluatedByUid: actorUid,
    evaluationHistory: updatedHistory,
    evaluationVersion: Number(submission.evaluationVersion || 0) + 1,
    updatedAt: now
  };

  let persistedPayload;
  try {
    const docRef = doc(db, 'submissions', submissionId);
    persistedPayload = await runTransaction(db, async (tx) => {
      const freshSnap = await tx.get(docRef);
      const freshData = freshSnap.exists() ? freshSnap.data() : null;
      const freshVersion = Number(freshData?.evaluationVersion || 0);

      if (
        expectedVersion !== null &&
        expectedVersion !== undefined &&
        freshVersion !== Number(expectedVersion) &&
        !forceOverwrite
      ) {
        throw new Error(
          'CONFLICT: Another checker updated this paper. Please reload the latest evaluation before saving.'
        );
      }

      const activeEd = freshData?.activeEditor;
      if (
        activeEd?.uid &&
        activeEd.uid !== actorUid &&
        Number(activeEd.expiresAtMs || 0) > Date.now() &&
        !forceOverwrite
      ) {
        throw new Error(
          `CONFLICT: ${activeEd.name || 'Another checker'} is currently editing this paper.`
        );
      }

      const nextPayload = {
        ...updatedPayload,
        evaluationVersion: freshVersion + 1
      };
      if (shareTokenHash) {
        // Shared recipients can only update evaluation fields (enforced by Firestore rules)
        tx.update(docRef, {
          questionGrades: nextPayload.questionGrades,
          overallRemark: nextPayload.overallRemark,
          score: nextPayload.score,
          rawScore: nextPayload.rawScore,
          totalMarks: nextPayload.totalMarks,
          percentage: nextPayload.percentage,
          partScores: nextPayload.partScores,
          sectionScores: nextPayload.sectionScores,
          correctAnswers: nextPayload.correctAnswers,
          incorrectAnswers: nextPayload.incorrectAnswers,
          partialAnswers: nextPayload.partialAnswers,
          unansweredQuestions: nextPayload.unansweredQuestions,
          evaluationStatus: nextPayload.evaluationStatus,
          status: nextPayload.status,
          lastEvaluatedAt: nextPayload.lastEvaluatedAt,
          lastEvaluatedBy: nextPayload.lastEvaluatedBy,
          lastEvaluatedByUid: nextPayload.lastEvaluatedByUid,
          evaluationHistory: nextPayload.evaluationHistory,
          evaluationVersion: nextPayload.evaluationVersion,
          updatedAt: nextPayload.updatedAt
        });
      } else {
        tx.set(docRef, nextPayload, { merge: true });
      }
      return nextPayload;
    });

    try {
      localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(persistedPayload));
    } catch {
      // Ignore quota issues
    }
  } catch (err) {
    if (String(err?.message || '').startsWith('CONFLICT:')) {
      await recordShareAuditEvent({
        activityId: targetActivityId,
        submissionId,
        shareId: shareTokenHash || null,
        eventType: 'CONFLICT_DETECTED',
        actorUid,
        actorName,
        details: { message: err.message }
      });
      throw err;
    }
    console.error("Firestore saveEvaluation error:", err);
    throw new Error(`Failed to save evaluation to Firestore: ${err.message}`, { cause: err });
  }

  if (targetActivityId && !shareTokenHash) {
    await recordActivityAuditLog(targetActivityId, {
      action: auditAction,
      actorUid,
      actorName,
      actorEmail: evaluator.email || '',
      details: `${actorName} ${auditAction.replace(/_/g, ' ')} for submission ${submissionId} (${evaluationResult.totalObtainedMarks}/${evaluationResult.totalMaxMarks})`
    });
  }

  if (targetActivityId && (shareTokenHash || canEditSubmissionUnderShare)) {
    const eventType = previousStatus === 'pending' && newEvalStatus !== 'pending'
      ? 'EVALUATION_CREATED'
      : 'EVALUATION_SAVED';
    await recordShareAuditEvent({
      activityId: targetActivityId,
      submissionId,
      shareId: shareTokenHash || null,
      eventType,
      actorUid,
      actorName,
      details: {
        previousScore: previousScore ?? null,
        newScore: persistedPayload.score,
        previousStatus,
        newStatus: newEvalStatus,
        evaluationVersion: persistedPayload.evaluationVersion
      }
    });
  }

  return persistedPayload;
};

/**
 * Publishes an already-evaluated submission directly from the Submissions list.
 */
export const quickPublishSubmissionResult = async (submissionId, evaluator = {}) => {
  if (!submissionId) throw new Error('Submission ID is required');

  let submission = null;
  try {
    const raw = localStorage.getItem(`quizora_sub_${submissionId}`);
    if (raw) submission = JSON.parse(raw);
  } catch {
    // Ignore
  }

  if (!submission) {
    const subSnap = await getDoc(doc(db, 'submissions', submissionId));
    if (subSnap.exists()) submission = subSnap.data();
  }
  if (!submission) throw new Error('Submission not found.');

  await assertEvaluationAuthorization(submission.activityId, submission.activity, evaluator?.uid);

  const now = new Date().toISOString();
  const actorName = evaluator.name || auth.currentUser?.displayName || 'Admin';
  const updatedPayload = {
    ...submission,
    isPublished: true,
    publicationStatus: 'published',
    publishedAt: submission.publishedAt || now,
    publishedBy: actorName
  };

  try {
    localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(updatedPayload));
  } catch {
    // Ignore
  }

  await setDoc(doc(db, 'submissions', submissionId), {
    isPublished: true,
    publicationStatus: 'published',
    publishedAt: updatedPayload.publishedAt,
    publishedBy: actorName
  }, { merge: true });

  return updatedPayload;
};

/**
 * Soft-deletes a submission into 30-day Admin Trash.
 */
export const softDeleteSubmission = async (submissionId, evaluator = {}) => {
  if (!submissionId) throw new Error('Submission ID is required');

  let submission = null;
  try {
    const raw = localStorage.getItem(`quizora_sub_${submissionId}`);
    if (raw) submission = JSON.parse(raw);
  } catch {
    // Ignore
  }

  if (!submission) {
    const subSnap = await getDoc(doc(db, 'submissions', submissionId));
    if (subSnap.exists()) submission = subSnap.data();
  }
  if (!submission) throw new Error('Submission not found.');

  await assertEvaluationAuthorization(submission.activityId, submission.activity, evaluator?.uid);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const expiresMs = nowMs + 30 * 24 * 60 * 60 * 1000;
  const deleteMeta = {
    deletedByAdmin: true,
    deletedAt: nowIso,
    deletedAtMs: nowMs,
    deleteExpiresAtMs: expiresMs,
    deletedByUid: evaluator.uid || auth.currentUser?.uid || '',
    deletedByName: evaluator.name || auth.currentUser?.displayName || 'Admin'
  };

  const updatedPayload = { ...submission, ...deleteMeta };
  try {
    localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(updatedPayload));
  } catch {
    // Ignore
  }

  await setDoc(doc(db, 'submissions', submissionId), deleteMeta, { merge: true });

  if (submission.activityId && submission.userUid) {
    try {
      const slotRef = doc(db, 'activities', submission.activityId, 'participantSlots', submission.userUid);
      const summaryRef = doc(db, 'activities', submission.activityId, 'participantStats', 'summary');
      await runTransaction(db, async (tx) => {
        const [slotSnap, summarySnap] = await Promise.all([tx.get(slotRef), tx.get(summaryRef)]);
        if (slotSnap.exists()) {
          tx.delete(slotRef);
          if (summarySnap.exists()) {
            const cur = Number(summarySnap.data()?.count || 0);
            tx.update(summaryRef, {
              count: Math.max(0, cur - 1),
              updatedAt: new Date().toISOString()
            });
          }
        }
      });
    } catch {
      // Ignore slot cleanup notice
    }
  }

  return updatedPayload;
};

/**
 * Restores a soft-deleted submission from Admin Trash.
 */
export const restoreDeletedSubmission = async (submissionId, evaluator = {}) => {
  if (!submissionId) throw new Error('Submission ID is required');

  let submission = null;
  try {
    const raw = localStorage.getItem(`quizora_sub_${submissionId}`);
    if (raw) submission = JSON.parse(raw);
  } catch {
    // Ignore
  }

  if (!submission) {
    const subSnap = await getDoc(doc(db, 'submissions', submissionId));
    if (subSnap.exists()) submission = subSnap.data();
  }
  if (!submission) throw new Error('Submission not found.');

  await assertEvaluationAuthorization(submission.activityId, submission.activity, evaluator?.uid);

  const restoreMeta = {
    deletedByAdmin: false,
    deletedAt: null,
    deletedAtMs: null,
    deleteExpiresAtMs: null
  };

  const updatedPayload = { ...submission, ...restoreMeta };
  try {
    localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(updatedPayload));
  } catch {
    // Ignore
  }

  await setDoc(doc(db, 'submissions', submissionId), restoreMeta, { merge: true });

  if (submission.activityId && submission.userUid) {
    try {
      const slotRef = doc(db, 'activities', submission.activityId, 'participantSlots', submission.userUid);
      const summaryRef = doc(db, 'activities', submission.activityId, 'participantStats', 'summary');
      await runTransaction(db, async (tx) => {
        const [slotSnap, summarySnap] = await Promise.all([tx.get(slotRef), tx.get(summaryRef)]);
        if (!slotSnap.exists()) {
          tx.set(slotRef, {
            participantUid: submission.userUid,
            activityId: submission.activityId,
            registeredAt: submission.submittedAt || new Date().toISOString()
          });
          if (summarySnap.exists()) {
            const cur = Number(summarySnap.data()?.count || 0);
            tx.update(summaryRef, {
              count: cur + 1,
              updatedAt: new Date().toISOString()
            });
          }
        }
      });
    } catch {
      // Ignore slot restore notice
    }
  }

  return updatedPayload;
};

/**
 * Permanently deletes a submission from Trash.
 */
export const permanentlyDeleteSubmission = async (submissionId, evaluator = {}) => {
  if (!submissionId) throw new Error('Submission ID is required');

  let submission = null;
  try {
    const raw = localStorage.getItem(`quizora_sub_${submissionId}`);
    if (raw) submission = JSON.parse(raw);
  } catch {
    // Ignore
  }

  if (!submission) {
    const subSnap = await getDoc(doc(db, 'submissions', submissionId));
    if (subSnap.exists()) submission = subSnap.data();
  }

  if (submission) {
    await assertEvaluationAuthorization(submission.activityId, submission.activity, evaluator?.uid);
  }

  try {
    localStorage.removeItem(`quizora_sub_${submissionId}`);
  } catch {
    // Ignore
  }

  try {
    await deleteDoc(doc(db, 'submissions', submissionId));
  } catch (err) {
    console.warn('Permanent submission delete notice:', err.message);
  }

  if (submission?.activityId && submission?.userUid) {
    try {
      const slotRef = doc(db, 'activities', submission.activityId, 'participantSlots', submission.userUid);
      const summaryRef = doc(db, 'activities', submission.activityId, 'participantStats', 'summary');
      await runTransaction(db, async (tx) => {
        const [slotSnap, summarySnap] = await Promise.all([tx.get(slotRef), tx.get(summaryRef)]);
        if (slotSnap.exists()) {
          tx.delete(slotRef);
          if (summarySnap.exists()) {
            const cur = Number(summarySnap.data()?.count || 0);
            tx.update(summaryRef, {
              count: Math.max(0, cur - 1),
              updatedAt: new Date().toISOString()
            });
          }
        }
      });
    } catch {
      // Ignore slot cleanup notice
    }
  }
};

/**
 * Unpublishes a submission result (requires Evaluation permission).
 * @param {string} submissionId 
 * @param {object} evaluator 
 * @returns {Promise<object>}
 */
export const unpublishSubmissionResult = async (submissionId, evaluator = {}) => {
  if (!submissionId) throw new Error("Submission ID is required");

  let submission = null;
  try {
    const raw = localStorage.getItem(`quizora_sub_${submissionId}`);
    if (raw) submission = JSON.parse(raw);
  } catch {
    // Ignore
  }

  if (!submission) {
    const subSnap = await getDoc(doc(db, 'submissions', submissionId));
    if (subSnap.exists()) {
      submission = { submissionId, ...subSnap.data() };
    }
  }

  const targetActivityId = submission?.activityId;
  await assertEvaluationAuthorization(targetActivityId, null, evaluator?.uid);

  const actorUid = evaluator.uid || auth.currentUser?.uid || '';
  const actorName = evaluator.name || evaluator.fullName || evaluator.email || 'Admin';

  const now = new Date().toISOString();
  const auditEntry = {
    auditId: `audit_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
    timestamp: now,
    evaluatorUid: actorUid,
    evaluatorName: actorName,
    action: 'result_unpublished',
    isPublished: false
  };

  const existingHistory = Array.isArray(submission?.evaluationHistory) ? submission.evaluationHistory : [];
  const updatedHistory = [...existingHistory, auditEntry];

  const updatedPayload = {
    ...(submission || {}),
    submissionId,
    isPublished: false,
    publicationStatus: 'unpublished',
    unpublishedAt: now,
    evaluationHistory: updatedHistory
  };

  try {
    localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(updatedPayload));
  } catch {
    // Ignore
  }

  try {
    const docRef = doc(db, 'submissions', submissionId);
    await setDoc(docRef, updatedPayload, { merge: true });
  } catch (err) {
    console.error("Firestore unpublish error:", err);
    throw err;
  }

  if (targetActivityId) {
    await recordActivityAuditLog(targetActivityId, {
      action: 'result_unpublished',
      actorUid,
      actorName,
      actorEmail: evaluator.email || '',
      details: `${actorName} unpublished result for submission ${submissionId}`
    });
  }

  return updatedPayload;
};

/**
 * Fetches all student submissions for a specific participant user
 * @param {string} userUid 
 * @returns {Promise<Array>}
 */
export const getStudentHistorySubmissions = async (userUid) => {
  if (!userUid) return [];

  const submissionMap = new Map();

  try {
    const q = query(collection(db, 'submissions'), where('userUid', '==', userUid));
    const snap = await getDocs(q);
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (data && data.activityId) {
        submissionMap.set(docSnap.id, {
          ...data,
          submissionId: docSnap.id
        });
      }
    });
  } catch (err) {
    console.warn("Firestore getStudentHistorySubmissions notice:", err.message);
  }

  const localKeys = Object.keys(localStorage).filter((k) => k.startsWith('quizora_sub_'));
  localKeys.forEach((key) => {
    try {
      const item = JSON.parse(localStorage.getItem(key) || '{}');
      if (item && item.userUid === userUid && item.activityId && item.submissionId) {
        if (!submissionMap.has(item.submissionId)) {
          submissionMap.set(item.submissionId, item);
        }
      }
    } catch {
      // Ignore
    }
  });

  return sortNewestFirst(Array.from(submissionMap.values()));
};
