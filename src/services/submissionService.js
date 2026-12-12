import { doc, setDoc } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { db, storage } from '../firebase';
import { normalizeActivityQuestions, isQuestionAnswered } from '../utils/questionUtils';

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
  const isNegativeMarking = !!activity?.enableNegativeMarking;
  const defaultNeg = parseFloat(activity?.negativeMarkValue || '0.25') || 0;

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
        feedback: 'Unanswered',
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
        feedback: 'Correct Answer',
        isAutoGraded: true
      };
    } else {
      incorrectCount++;
      const negValue = q.negativeMark !== undefined && q.negativeMark !== null ? parseFloat(q.negativeMark) : defaultNeg;
      const penalty = isNegativeMarking ? negValue : 0;
      const finalMarks = -penalty;

      totalMcqObtained += finalMarks;
      autoMcqMarks[q.id] = finalMarks;
      questionGrades[q.id] = {
        marksAwarded: finalMarks,
        feedback: isNegativeMarking ? `Incorrect Answer (-${penalty} marks)` : 'Incorrect Answer',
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

  const submissionId = `sub_${Date.now()}_${Math.random().toString(36).substr(2, 7)}`;
  const now = new Date().toISOString();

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

  const finalPayload = {
    ...submissionPayload,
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
