import { doc, getDoc, setDoc, updateDoc, deleteDoc, getDocs, collection, query, where, runTransaction, writeBatch } from 'firebase/firestore';
import { resolveQuestionNegativeMark } from '../utils/negativeMarkingUtils.js';

export const EVALUATION_INLINE_BYTE_LIMIT = 850 * 1024; // 850 KB safe inline threshold (< 1 MiB Firestore limit)
export const EVALUATION_CHUNK_MAX_BYTES = 240 * 1024; // ~240 KB per chunk document
export const EVALUATION_CHUNK_MAX_QUESTIONS = 25;

/**
 * Estimates UTF-8 byte size of a JSON-serializable object.
 */
export const estimateJsonByteSize = (value) => {
  try {
    const json = JSON.stringify(value ?? null);
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(json).length;
    }
    return json.length * 2;
  } catch {
    return 0;
  }
};

/**
 * Splits a questionGrades map into deterministic, 1 MiB-safe chunk payloads.
 */
export const buildEvaluationChunks = (
  questionGrades = {},
  {
    submissionId = '',
    activityId = '',
    userUid = '',
    updatedAt = new Date().toISOString(),
    maxBytesPerChunk = EVALUATION_CHUNK_MAX_BYTES,
    maxQuestionsPerChunk = EVALUATION_CHUNK_MAX_QUESTIONS
  } = {}
) => {
  const entries = Object.entries(questionGrades || {});
  if (entries.length === 0) return [];

  const chunks = [];
  let currentGrades = {};
  let currentCount = 0;

  const flushChunk = () => {
    if (currentCount === 0) return;
    const chunkIndex = chunks.length;
    chunks.push({
      chunkId: `chunk_${chunkIndex}`,
      chunkIndex,
      submissionId,
      activityId,
      userUid,
      questionGrades: currentGrades,
      updatedAt
    });
    currentGrades = {};
    currentCount = 0;
  };

  for (const [qId, qGrade] of entries) {
    const candidateGrades = { ...currentGrades, [qId]: qGrade };
    const candidateBytes = estimateJsonByteSize(candidateGrades);
    if (
      currentCount > 0 &&
      (currentCount >= maxQuestionsPerChunk || candidateBytes > maxBytesPerChunk)
    ) {
      flushChunk();
    }
    currentGrades[qId] = qGrade;
    currentCount += 1;
  }

  flushChunk();
  return chunks;
};

/**
 * Loads full questionGrades and overallRemark for a submission, merging external
 * evaluationChunks and evaluationData/summary when hasExternalEvaluationChunks is true.
 */
export const loadSubmissionEvaluationDetails = async (submission) => {
  if (!submission?.submissionId) {
    return {
      questionGrades: submission?.questionGrades || {},
      overallRemark: submission?.overallRemark || ''
    };
  }

  if (!submission.hasExternalEvaluationChunks) {
    return {
      questionGrades: submission.questionGrades || {},
      overallRemark: submission.overallRemark || ''
    };
  }

  const mergedGrades = { ...(submission.questionGrades || {}) };
  let overallRemark = submission.overallRemark || '';

  try {
    const summarySnap = await getDoc(doc(db, 'submissions', submission.submissionId, 'evaluationData', 'summary'));
    if (summarySnap.exists()) {
      const summaryData = summarySnap.data();
      if (summaryData.overallRemark !== undefined) {
        overallRemark = summaryData.overallRemark;
      }
    }

    const chunksSnap = await getDocs(collection(db, 'submissions', submission.submissionId, 'evaluationChunks'));
    const chunkDocs = [];
    chunksSnap.forEach((d) => chunkDocs.push(d.data()));
    chunkDocs.sort((a, b) => Number(a.chunkIndex || 0) - Number(b.chunkIndex || 0));
    chunkDocs.forEach((c) => {
      if (c?.questionGrades && typeof c.questionGrades === 'object') {
        Object.assign(mergedGrades, c.questionGrades);
      }
    });
  } catch (err) {
    console.warn('External evaluation chunk load notice:', err.message);
  }

  return {
    questionGrades: mergedGrades,
    overallRemark
  };
};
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
 * Determines whether a submission has an actual persisted admin evaluation
 * (as opposed to merely being submitted or auto-graded at submission time).
 * @param {object} submission
 * @returns {boolean}
 */
export const hasSavedSubmissionEvaluation = (submission) => {
  if (!submission) return false;
  if (submission.evaluationStatus === 'completed' || submission.evaluationStatus === 'partially_checked') {
    return true;
  }
  if (
    submission.evaluationStatus === 'pending' &&
    !submission.lastEvaluatedAt &&
    !submission.evaluatedByUid
  ) {
    return false;
  }
  if (submission.lastEvaluatedAt || submission.evaluatedByUid || submission.hasExternalEvaluationChunks) {
    return true;
  }
  const grades = submission.questionGrades;
  if (grades && typeof grades === 'object') {
    const hasSavedGradeEntry = Object.values(grades).some((g) => {
      if (!g || typeof g !== 'object') return false;
      const hasMarks = g.marksAwarded !== undefined && g.marksAwarded !== null && g.marksAwarded !== '';
      const hasFeedback = typeof g.feedback === 'string' && g.feedback.trim() !== '';
      return hasMarks || hasFeedback;
    });
    if (hasSavedGradeEntry) return true;
  }
  if (
    submission.status === 'Partially Checked' ||
    submission.status === 'In Review' ||
    submission.status === 'Graded'
  ) {
    return true;
  }
  return false;
};

/**
 * Queries Firestore for persisted submission evaluation/publication counts on an activity.
 * Throws if the Firestore query fails so callers never silently assume zero evaluated sheets.
 * @param {string} activityId
 * @param {object} [activity]
 * @returns {Promise<{ totalSubmissionsCount: number, evaluatedCount: number, publishedCount: number }>}
 */
export const checkActivityMcqEvaluationState = async (activityId, activity = null) => {
  if (!activityId) {
    throw new Error('Activity ID is required to check persisted evaluation status.');
  }
  const q = query(collection(db, 'submissions'), where('activityId', '==', activityId));
  const snap = await getDocs(q);
  let evaluatedCount = 0;
  let publishedCount = 0;
  snap.forEach((docSnap) => {
    const data = docSnap.data();
    if (getSubmissionPublicationStatus(data) === 'published') {
      publishedCount += 1;
    }
    if (hasSavedSubmissionEvaluation(data, activity)) {
      evaluatedCount += 1;
    }
  });
  return {
    totalSubmissionsCount: snap.size,
    evaluatedCount,
    publishedCount
  };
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
  const qNeg = resolveQuestionNegativeMark(activity, question);
  const minAllowed = -qNeg;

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
        const overrideIndices = submission?.mcqAnswerKeyOverrides?.[q.id]?.correctIndices;
        const correctIndices =
          Array.isArray(overrideIndices) && overrideIndices.length > 0
            ? overrideIndices.map((idx) => Number(idx)).filter((idx) => !Number.isNaN(idx))
            : (Array.isArray(q.correctIndices) && q.correctIndices.length > 0
                ? q.correctIndices.map((idx) => Number(idx)).filter((idx) => !Number.isNaN(idx))
                : (q.correctOptionIndex !== undefined && q.correctOptionIndex !== null
                    ? [Number(q.correctOptionIndex)]
                    : [0]));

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
            const penalty = resolveQuestionNegativeMark(activity, q);
            awarded = penalty > 0 ? -penalty : 0;
            if (!feedback) feedback = penalty > 0 ? `Incorrect Answer (-${penalty} marks)` : 'Incorrect Answer';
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
      evaluationStatus: currentGrade.evaluationStatus || null,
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
    evaluationVersion: Number(submission.evaluationVersion || 0) + 1,
    updatedAt: now
  };

  let persistedPayload;
  const opLabel = isPublishing ? 'Publish Result' : 'Save Draft';
  try {
    const docRef = doc(db, 'submissions', submissionId);
    const submissionUserUid = submission.userUid || auth.currentUser?.uid || '';
    const combinedByteEstimate =
      estimateJsonByteSize(submission) +
      estimateJsonByteSize(persistentQuestionGrades) +
      estimateJsonByteSize(overallRemark);
    const useExternalChunks =
      Boolean(submission.hasExternalEvaluationChunks) ||
      combinedByteEstimate > EVALUATION_INLINE_BYTE_LIMIT;

    let externalChunkIds = [];
    let usedExternalChunks = false;
    if (useExternalChunks) {
      try {
        const chunks = buildEvaluationChunks(persistentQuestionGrades, {
          submissionId,
          activityId: evalActivity.activityId || submission.activityId,
          userUid: submissionUserUid,
          updatedAt: now
        });
        externalChunkIds = chunks.map((c) => c.chunkId);

        // Write chunks in controlled batches (max 200 per batch) for 1 MiB safety & idempotency
        const BATCH_SIZE = 200;
        for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
          const batch = writeBatch(db);
          const slice = chunks.slice(i, i + BATCH_SIZE);
          slice.forEach((chunk) => {
            const chunkRef = doc(db, 'submissions', submissionId, 'evaluationChunks', chunk.chunkId);
            batch.set(chunkRef, chunk);
          });
          await batch.commit();
        }

        // Write evaluationData/summary after all chunks succeed
        const summaryRef = doc(db, 'submissions', submissionId, 'evaluationData', 'summary');
        await setDoc(summaryRef, {
          submissionId,
          activityId: evalActivity.activityId || submission.activityId,
          userUid: submissionUserUid,
          overallRemark: updatedPayload.overallRemark,
          score: updatedPayload.score,
          rawScore: updatedPayload.rawScore,
          totalMarks: updatedPayload.totalMarks,
          percentage: updatedPayload.percentage,
          partScores: updatedPayload.partScores,
          sectionScores: updatedPayload.sectionScores,
          correctAnswers: updatedPayload.correctAnswers,
          incorrectAnswers: updatedPayload.incorrectAnswers,
          partialAnswers: updatedPayload.partialAnswers,
          unansweredQuestions: updatedPayload.unansweredQuestions,
          evaluationStatus: updatedPayload.evaluationStatus,
          isPublished: updatedPayload.isPublished,
          publicationStatus: updatedPayload.publicationStatus,
          publishedAt: updatedPayload.publishedAt,
          publishedBy: updatedPayload.publishedBy,
          lastEvaluatedAt: updatedPayload.lastEvaluatedAt,
          lastEvaluatedBy: updatedPayload.lastEvaluatedBy,
          lastEvaluatedByUid: updatedPayload.lastEvaluatedByUid,
          chunkIds: externalChunkIds,
          totalQuestionsEvaluated: Object.keys(persistentQuestionGrades).length,
          updatedAt: now
        }, { merge: true });
        usedExternalChunks = true;
      } catch (chunkErr) {
        // If live Firestore rules have not been deployed for subcollections yet and payload fits inline, fall back gracefully
        if (chunkErr?.code === 'permission-denied' || String(chunkErr?.message || '').toLowerCase().includes('permission')) {
          console.warn('External evaluation subcollection write denied (rules may need deploy); falling back to inline update:', chunkErr.message);
          externalChunkIds = [];
          usedExternalChunks = false;
        } else {
          throw chunkErr;
        }
      }
    }

    const buildTxPayloadAndUpdate = (freshVersion, freshExists) => {
      const nextPayload = {
        ...updatedPayload,
        hasExternalEvaluationChunks: usedExternalChunks,
        evaluationChunkIds: externalChunkIds,
        evaluationVersion: freshVersion + 1
      };
      const evaluationOnlyUpdate = {
        questionGrades: usedExternalChunks ? {} : nextPayload.questionGrades,
        overallRemark: usedExternalChunks ? '' : nextPayload.overallRemark,
        hasExternalEvaluationChunks: usedExternalChunks,
        evaluationChunkIds: externalChunkIds,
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
        evaluationVersion: nextPayload.evaluationVersion,
        updatedAt: nextPayload.updatedAt
      };
      return { nextPayload, evaluationOnlyUpdate, freshExists };
    };

    try {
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

        const { nextPayload, evaluationOnlyUpdate } = buildTxPayloadAndUpdate(freshVersion, freshSnap.exists());

        if (shareTokenHash) {
          tx.update(docRef, evaluationOnlyUpdate);
        } else if (freshSnap.exists()) {
          tx.update(docRef, {
            ...evaluationOnlyUpdate,
            isPublished: nextPayload.isPublished,
            publicationStatus: nextPayload.publicationStatus,
            publishedAt: nextPayload.publishedAt,
            publishedBy: nextPayload.publishedBy
          });
        } else {
          tx.set(docRef, nextPayload, { merge: true });
        }
        return nextPayload;
      });
    } catch (txErr) {
      // If submission only exists in localStorage (not yet in Firestore) and deployed rules reject admin create,
      // persist evaluation locally so Save Draft / Publish does not fail on localStorage-only submissions.
      const isPermErr = txErr?.code === 'permission-denied' || String(txErr?.message || '').toLowerCase().includes('permission');
      if (isPermErr && !shareTokenHash) {
        const checkSnap = await getDoc(docRef).catch(() => null);
        if (!checkSnap || !checkSnap.exists()) {
          console.warn('Submission document missing in Firestore; saving evaluation to local cache:', submissionId);
          persistedPayload = {
            ...updatedPayload,
            hasExternalEvaluationChunks: false,
            evaluationChunkIds: [],
            evaluationVersion: Number(submission.evaluationVersion || 0) + 1
          };
        } else {
          throw txErr;
        }
      } else {
        throw txErr;
      }
    }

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
    throw new Error(`Failed to save evaluation (${opLabel}) for submission ${submissionId}: ${err.message}`, { cause: err });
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

  await updateDoc(doc(db, 'submissions', submissionId), {
    isPublished: true,
    publicationStatus: 'published',
    publishedAt: updatedPayload.publishedAt,
    publishedBy: actorName
  });

  if (submission.hasExternalEvaluationChunks) {
    await setDoc(doc(db, 'submissions', submissionId, 'evaluationData', 'summary'), {
      submissionId,
      activityId: submission.activityId,
      userUid: submission.userUid,
      isPublished: true,
      publicationStatus: 'published',
      publishedAt: updatedPayload.publishedAt,
      publishedBy: actorName,
      updatedAt: now
    }, { merge: true });
  }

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
  const updatedPayload = {
    ...(submission || {}),
    submissionId,
    isPublished: false,
    publicationStatus: 'unpublished',
    unpublishedAt: now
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

/**
 * Fetches all non-deleted submissions for a given activityId (Firestore + localStorage fallback).
 * @param {string} activityId
 * @returns {Promise<Array>}
 */
export const getSubmissionsByActivity = async (activityId) => {
  if (!activityId) return [];

  const submissionMap = new Map();
  try {
    const q = query(collection(db, 'submissions'), where('activityId', '==', activityId));
    const snap = await getDocs(q);
    snap.forEach((docSnap) => {
      const data = docSnap.data();
      if (data && data.isDeleted !== true) {
        submissionMap.set(docSnap.id, {
          ...data,
          submissionId: docSnap.id
        });
      }
    });
  } catch (err) {
    console.warn('Firestore getSubmissionsByActivity notice:', err.message);
  }

  try {
    const localKeys = Object.keys(localStorage).filter((k) => k.startsWith('quizora_sub_'));
    localKeys.forEach((key) => {
      try {
        const item = JSON.parse(localStorage.getItem(key) || '{}');
        if (item && item.activityId === activityId && item.submissionId && item.isDeleted !== true) {
          if (!submissionMap.has(item.submissionId)) {
            submissionMap.set(item.submissionId, item);
          }
        }
      } catch {
        // Ignore malformed cache entries
      }
    });
  } catch {
    // Ignore when localStorage is unavailable (Node/SSR)
  }

  return sortNewestFirst(Array.from(submissionMap.values()));
};

/**
 * Checks if a question is eligible for auto-graded MCQ answer-key editing.
 */
export const isAutoGradedMcqQuestion = (question, activity) => {
  if (!question || !activity) return false;
  return Boolean(
    activity.autoGradeMCQ === true &&
      question.type === 'mcq' &&
      Array.isArray(question.options) &&
      question.options.length > 0
  );
};

/**
 * Returns normalized effective correct option indices for an MCQ (per-participant override takes precedence).
 */
export const getEffectiveMcqCorrectIndices = (question, submission = null) => {
  if (!question) return [];
  const overrideIndices = submission?.mcqAnswerKeyOverrides?.[question.id]?.correctIndices;
  if (Array.isArray(overrideIndices) && overrideIndices.length > 0) {
    return overrideIndices.map((n) => Number(n)).filter((n) => !Number.isNaN(n));
  }
  if (Array.isArray(question.correctIndices) && question.correctIndices.length > 0) {
    return question.correctIndices.map((n) => Number(n)).filter((n) => !Number.isNaN(n));
  }
  if (question.correctOptionIndex !== undefined && question.correctOptionIndex !== null && !Number.isNaN(Number(question.correctOptionIndex))) {
    return [Number(question.correctOptionIndex)];
  }
  if (Array.isArray(question.correctOptions) && question.correctOptions.length > 0) {
    return question.correctOptions.map((n) => Number(n)).filter((n) => !Number.isNaN(n));
  }
  if (question.correctOption !== undefined && question.correctOption !== null && !Number.isNaN(Number(question.correctOption))) {
    return [Number(question.correctOption)];
  }
  return [];
};

/**
 * Immutably updates only the specified auto-graded MCQ's correctIndices & correctOptionIndex
 * inside an activity payload (parts/sections) without altering text, options, marks, or other questions.
 */
export const updateMcqAnswerKeyInActivityPayload = (activity, questionId, newCorrectIndices) => {
  if (!activity || !questionId) {
    return { updatedActivity: activity, originalCorrectIndices: [], questionFound: false };
  }

  const normalizedNew = [...new Set((newCorrectIndices || []).map((n) => Number(n)).filter((n) => !Number.isNaN(n)))];
  let originalCorrectIndices = [];
  let questionFound = false;

  const updateQuestionList = (questions = []) =>
    questions.map((q) => {
      if (!q || String(q.id) !== String(questionId)) return q;
      if (!isAutoGradedMcqQuestion(q, activity)) {
        throw new Error('Only automatically graded MCQ questions can have their answer key edited here.');
      }
      questionFound = true;
      originalCorrectIndices = getEffectiveMcqCorrectIndices(q, null);
      return {
        ...q,
        correctIndices: normalizedNew,
        correctOptionIndex: normalizedNew[0] ?? 0
      };
    });

  const updatePartsList = (parts = []) =>
    parts.map((part) => ({
      ...part,
      questions: updateQuestionList(part?.questions || [])
    }));

  const updatedActivity = { ...activity };
  if (Array.isArray(activity.sections) && activity.sections.length > 0) {
    updatedActivity.sections = activity.sections.map((sec) => ({
      ...sec,
      parts: updatePartsList(sec?.parts || [])
    }));
  }
  if (Array.isArray(activity.parts) && activity.parts.length > 0) {
    updatedActivity.parts = updatePartsList(activity.parts);
  }

  return { updatedActivity, originalCorrectIndices, questionFound };
};

/**
 * Pure recalculation helper for a single submission when an auto-graded MCQ answer key is corrected.
 * Never mutates participant answers, Written/Upload marks, or unrelated questions.
 */
export const recalculateSubmissionForMcqAnswerKey = (
  activity,
  submission,
  questionId,
  newCorrectIndices,
  {
    scope = 'all',
    updateEvaluated = true,
    updatePublished = false,
    actorUid = '',
    actorName = 'Admin',
    timestamp = new Date().toISOString(),
    correctionId = ''
  } = {}
) => {
  if (!activity || !submission || !questionId) {
    return { status: 'skipped_invalid', submission };
  }

  const pubStatus = getSubmissionPublicationStatus(submission);
  const isPublished = pubStatus === 'published';
  const isEvaluated = hasSavedSubmissionEvaluation(submission, activity);

  if (scope === 'all') {
    if (isPublished && !updatePublished) {
      return { status: 'excluded_published', submission };
    }
    if (isEvaluated && !updateEvaluated) {
      return { status: 'excluded_evaluated', submission };
    }
  }

  const normalized = normalizeActivityQuestions(activity);
  const targetQuestion = normalized.allQuestions.find((q) => String(q.id) === String(questionId));
  if (!isAutoGradedMcqQuestion(targetQuestion, activity)) {
    throw new Error('Only automatically graded MCQ questions can be recalculated.');
  }

  const normalizedNew = [...new Set((newCorrectIndices || []).map((n) => Number(n)).filter((n) => !Number.isNaN(n)))];
  if (normalizedNew.length === 0) {
    throw new Error('Please select at least one valid correct option.');
  }

  const prevGrade = submission.questionGrades?.[questionId] || {};
  const oldMarks =
    prevGrade.marksAwarded !== undefined && prevGrade.marksAwarded !== null && prevGrade.marksAwarded !== ''
      ? Number(prevGrade.marksAwarded)
      : (submission.autoMcqMarks?.[questionId] !== undefined ? Number(submission.autoMcqMarks[questionId]) : null);

  const originalCorrectIndices = getEffectiveMcqCorrectIndices(targetQuestion, submission);

  // Build updated submission overrides & effective activity without mutating participant answers
  const nextOverrides = { ...(submission.mcqAnswerKeyOverrides || {}) };
  let evalActivity = activity;
  if (scope === 'single') {
    nextOverrides[questionId] = {
      correctIndices: normalizedNew,
      originalCorrectIndices,
      updatedByUid: actorUid,
      updatedAt: timestamp
    };
  } else {
    delete nextOverrides[questionId];
    evalActivity = updateMcqAnswerKeyInActivityPayload(activity, questionId, normalizedNew).updatedActivity;
  }

  // Build grades map preserving all other questions & clearing any stale override/auto-feedback ONLY on targetQuestion
  const workingGrades = {};
  Object.entries(submission.questionGrades || {}).forEach(([qId, qData]) => {
    if (String(qId) === String(questionId)) {
      const rawFb = qData?.feedback || '';
      const isAutoFb =
        rawFb === 'Unanswered' ||
        rawFb === 'Correct Answer' ||
        rawFb === 'Incorrect Answer' ||
        rawFb === 'Unselected OR alternative' ||
        rawFb.startsWith('Incorrect Answer (');
      workingGrades[qId] = {
        marksAwarded: '',
        feedback: isAutoFb ? '' : rawFb,
        isManuallyOverridden: false
      };
    } else {
      workingGrades[qId] = {
        ...qData,
        isManuallyOverridden: qData?.isAutoGraded === false ? true : Boolean(qData?.isManuallyOverridden)
      };
    }
  });

  const evalInputSubmission = {
    ...submission,
    mcqAnswerKeyOverrides: nextOverrides
  };
  const evaluationResult = calculateSubmissionEvaluation(evalActivity, evalInputSubmission, workingGrades);
  const recalculatedTargetEval = evaluationResult.questionGrades?.[questionId];
  const newMarks =
    recalculatedTargetEval && recalculatedTargetEval.numericAwarded !== null && recalculatedTargetEval.numericAwarded !== undefined
      ? Number(recalculatedTargetEval.numericAwarded)
      : 0;

  const updatedQuestionGrades = { ...(submission.questionGrades || {}) };
  if (recalculatedTargetEval) {
    updatedQuestionGrades[questionId] = {
      marksAwarded: recalculatedTargetEval.marksAwarded,
      maxMarks: recalculatedTargetEval.maxMarks,
      feedback: recalculatedTargetEval.feedback || '',
      isAutoGraded: recalculatedTargetEval.isAutoGraded,
      evalStatus: recalculatedTargetEval.evalStatus,
      evaluatedAt: timestamp,
      evaluatorUid: actorUid || updatedQuestionGrades[questionId]?.evaluatorUid || ''
    };
  }

  const nextAutoMcqMarks = { ...(submission.autoMcqMarks || {}) };
  if (recalculatedTargetEval && !recalculatedTargetEval.isExcludedAlternative) {
    nextAutoMcqMarks[questionId] = newMarks;
  }

  const historyEntry = {
    type: 'mcq_answer_key_correction',
    correctionId: correctionId || `corr_${Date.now()}`,
    questionId,
    oldMarks,
    newMarks,
    previousScore: submission.score ?? null,
    newScore: evaluationResult.totalObtainedMarks,
    originalCorrectIndices,
    correctedIndices: normalizedNew,
    scope,
    wasPublished: isPublished,
    adminUid: actorUid,
    adminName: actorName,
    timestamp
  };

  const nextSubmission = {
    ...submission,
    mcqAnswerKeyOverrides: nextOverrides,
    autoMcqMarks: nextAutoMcqMarks,
    questionGrades: updatedQuestionGrades,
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
    isPublished: isPublished ? true : Boolean(submission.isPublished),
    publicationStatus: isPublished ? 'published' : (submission.publicationStatus || 'unpublished'),
    lastAnswerKeyCorrectionId: correctionId || submission.lastAnswerKeyCorrectionId || null,
    evaluationHistory: [...(Array.isArray(submission.evaluationHistory) ? submission.evaluationHistory : []), historyEntry],
    evaluationVersion: Number(submission.evaluationVersion || 0) + 1,
    updatedAt: timestamp
  };

  return {
    status: 'recalculated',
    submission: nextSubmission,
    oldMarks,
    newMarks
  };
};

/**
 * Persists an auto-graded MCQ answer-key correction for either a single participant or all eligible participants,
 * enforcing Evaluation permissions, transactional concurrency checks, idempotency, and audit logging.
 */
export const applyMcqAnswerKeyCorrection = async ({
  activity,
  questionId,
  newCorrectIndices,
  scope = 'single',
  targetSubmissionId = null,
  updateEvaluated = true,
  updatePublished = false,
  evaluator = {},
  expectedCorrectionVersion = null
}) => {
  const targetActivityId = activity?.activityId;
  if (!targetActivityId || !questionId) {
    throw new Error('Activity ID and Question ID are required.');
  }

  const authoritativeActivity = (await assertEvaluationAuthorization(targetActivityId, activity, evaluator?.uid)) || activity;
  const normalized = normalizeActivityQuestions(authoritativeActivity);
  const targetQuestion = normalized.allQuestions.find((q) => String(q.id) === String(questionId));
  if (!isAutoGradedMcqQuestion(targetQuestion, authoritativeActivity)) {
    throw new Error('Edit Answer is only supported for automatically graded MCQ questions.');
  }

  const actorUid = evaluator.uid || auth.currentUser?.uid || '';
  const actorName = evaluator.name || evaluator.fullName || evaluator.email || 'Admin';
  const timestamp = new Date().toISOString();
  const correctionId = `corr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  const normalizedNew = [...new Set((newCorrectIndices || []).map((n) => Number(n)).filter((n) => !Number.isNaN(n)))];
  if (normalizedNew.length === 0) {
    throw new Error('Please select at least one correct option.');
  }

  let updatedActivityPayload = authoritativeActivity;
  let originalCorrectIndices = getEffectiveMcqCorrectIndices(targetQuestion, null);

  if (scope === 'all') {
    const actRef = doc(db, 'activities', targetActivityId);
    const txRes = await runTransaction(db, async (tx) => {
      const actSnap = await tx.get(actRef);
      const freshActivity = actSnap.exists() ? { activityId: targetActivityId, ...actSnap.data() } : authoritativeActivity;
      const freshVersion = Number(freshActivity.answerKeyCorrectionVersion || 0);

      if (
        expectedCorrectionVersion !== null &&
        expectedCorrectionVersion !== undefined &&
        freshVersion !== Number(expectedCorrectionVersion)
      ) {
        throw new Error('CONFLICT: Another admin recently updated an answer key for this activity. Please reload and try again.');
      }

      const keyUpdate = updateMcqAnswerKeyInActivityPayload(freshActivity, questionId, normalizedNew);
      if (!keyUpdate.questionFound) {
        throw new Error('Target MCQ question was not found in this activity.');
      }

      const nextActivity = {
        ...keyUpdate.updatedActivity,
        answerKeyCorrectionVersion: freshVersion + 1,
        updatedAt: timestamp,
        lastModifiedByUid: actorUid,
        lastModifiedByName: actorName
      };

      const updateFields = {
        answerKeyCorrectionVersion: nextActivity.answerKeyCorrectionVersion,
        updatedAt: timestamp,
        lastModifiedByUid: actorUid,
        lastModifiedByName: actorName
      };
      if (Array.isArray(nextActivity.parts)) updateFields.parts = nextActivity.parts;
      if (Array.isArray(nextActivity.sections)) updateFields.sections = nextActivity.sections;

      if (actSnap.exists()) {
        tx.update(actRef, updateFields);
      }

      return {
        updatedActivity: nextActivity,
        originalCorrectIndices: keyUpdate.originalCorrectIndices
      };
    });

    updatedActivityPayload = txRes.updatedActivity;
    originalCorrectIndices = txRes.originalCorrectIndices;
  }

  // Fetch target submissions
  let targetSubmissions = [];
  if (scope === 'single') {
    if (!targetSubmissionId) {
      throw new Error('Target submission ID is required for single-participant correction.');
    }
    const subSnap = await getDoc(doc(db, 'submissions', targetSubmissionId));
    if (subSnap.exists()) {
      targetSubmissions = [{ submissionId: targetSubmissionId, ...subSnap.data() }];
    } else {
      try {
        const cached = JSON.parse(localStorage.getItem(`quizora_sub_${targetSubmissionId}`) || 'null');
        if (cached) targetSubmissions = [cached];
      } catch {
        // Ignore
      }
    }
  } else {
    targetSubmissions = await getSubmissionsByActivity(targetActivityId);
  }

  let recalculatedCount = 0;
  let excludedEvaluatedCount = 0;
  let excludedPublishedCount = 0;
  const failedSubmissionIds = [];
  let updatedTargetSubmission = null;

  for (const sub of targetSubmissions) {
    try {
      const subRef = doc(db, 'submissions', sub.submissionId);
      const txOutcome = await runTransaction(db, async (tx) => {
        const freshSnap = await tx.get(subRef);
        const freshSub = freshSnap.exists() ? { submissionId: sub.submissionId, ...freshSnap.data() } : sub;

        if (freshSub.lastAnswerKeyCorrectionId === correctionId) {
          return { status: 'already_processed', submission: freshSub };
        }

        const res = recalculateSubmissionForMcqAnswerKey(
          updatedActivityPayload,
          freshSub,
          questionId,
          normalizedNew,
          {
            scope,
            updateEvaluated,
            updatePublished,
            actorUid,
            actorName,
            timestamp,
            correctionId
          }
        );

        if (res.status === 'recalculated' && freshSnap.exists()) {
          tx.update(subRef, {
            mcqAnswerKeyOverrides: res.submission.mcqAnswerKeyOverrides,
            autoMcqMarks: res.submission.autoMcqMarks,
            questionGrades: res.submission.questionGrades,
            score: res.submission.score,
            rawScore: res.submission.rawScore,
            totalMarks: res.submission.totalMarks,
            percentage: res.submission.percentage,
            partScores: res.submission.partScores,
            sectionScores: res.submission.sectionScores,
            correctAnswers: res.submission.correctAnswers,
            incorrectAnswers: res.submission.incorrectAnswers,
            partialAnswers: res.submission.partialAnswers,
            unansweredQuestions: res.submission.unansweredQuestions,
            isPublished: res.submission.isPublished,
            publicationStatus: res.submission.publicationStatus,
            lastAnswerKeyCorrectionId: res.submission.lastAnswerKeyCorrectionId,
            evaluationHistory: res.submission.evaluationHistory,
            evaluationVersion: res.submission.evaluationVersion,
            updatedAt: res.submission.updatedAt
          });
        }

        return res;
      });

      if (txOutcome.status === 'recalculated') {
        recalculatedCount += 1;
        try {
          localStorage.setItem(`quizora_sub_${sub.submissionId}`, JSON.stringify(txOutcome.submission));
        } catch {
          // Ignore quota issues
        }
        if (targetSubmissionId && String(sub.submissionId) === String(targetSubmissionId)) {
          updatedTargetSubmission = txOutcome.submission;
        }
      } else if (txOutcome.status === 'excluded_evaluated') {
        excludedEvaluatedCount += 1;
      } else if (txOutcome.status === 'excluded_published') {
        excludedPublishedCount += 1;
      }
    } catch (err) {
      console.error(`Failed recalculating submission ${sub.submissionId}:`, err);
      failedSubmissionIds.push(sub.submissionId);
    }
  }

  // Record comprehensive immutable audit log
  await recordActivityAuditLog(targetActivityId, {
    action: 'mcq_answer_key_corrected',
    actorUid,
    actorName,
    actorEmail: evaluator.email || '',
    details: `${actorName} corrected auto-graded MCQ answer key (${scope === 'single' ? 'Only This Participant' : 'All Participants'}). Recalculated: ${recalculatedCount}, Excluded Evaluated: ${excludedEvaluatedCount}, Excluded Published: ${excludedPublishedCount}.`,
    metadata: {
      activityId: targetActivityId,
      questionId,
      correctionId,
      originalCorrectIndices,
      correctedIndices: normalizedNew,
      adminUid: actorUid,
      timestamp,
      scope,
      targetSubmissionId: scope === 'single' ? targetSubmissionId : null,
      updateEvaluated: scope === 'all' ? Boolean(updateEvaluated) : null,
      updatePublished: scope === 'all' ? Boolean(updatePublished) : null,
      recalculatedCount,
      excludedEvaluatedCount,
      excludedPublishedCount,
      failedSubmissionIds
    }
  });

  return {
    correctionId,
    updatedActivity: updatedActivityPayload,
    updatedTargetSubmission,
    originalCorrectIndices,
    correctedIndices: normalizedNew,
    scope,
    recalculatedCount,
    excludedEvaluatedCount,
    excludedPublishedCount,
    failedSubmissionIds
  };
};
