/**
 * Central Negative Marking resolution, validation, and default-computation utilities.
 *
 * Precedence:
 * 1. Explicit individual question-level negative mark (including explicit 0).
 * 2. Applicable global default when global negative marking is enabled:
 *    - When autoGradeMCQ is ON:
 *      - MCQ -> negativeMarkValue (MCQ-specific), falling back to allQuestionsNegativeMarkValue.
 *      - Written / Upload -> allQuestionsNegativeMarkValue.
 *    - When autoGradeMCQ is OFF:
 *      - All question types -> allQuestionsNegativeMarkValue.
 * 3. 0 when no applicable setting exists.
 */

const isNonEmptyNumeric = (val) => {
  if (val === undefined || val === null) return false;
  const str = String(val).trim();
  if (str === '') return false;
  const num = Number(str);
  return Number.isFinite(num) && num >= 0;
};

/**
 * Returns the applicable global default negative mark (as a number, or null if none set)
 * for a given question type.
 */
export const getGlobalDefaultNegativeMark = (activity, questionType = 'mcq') => {
  if (!activity?.enableNegativeMarking) return null;

  const isAutoGrade = activity?.autoGradeMCQ === true;
  const mcqSpecific = activity?.negativeMarkValue;
  const allQuestions = activity?.allQuestionsNegativeMarkValue;

  if (isAutoGrade && questionType === 'mcq') {
    if (isNonEmptyNumeric(mcqSpecific)) return Number(mcqSpecific);
    if (isNonEmptyNumeric(allQuestions)) return Number(allQuestions);
    return null;
  }

  if (isNonEmptyNumeric(allQuestions)) return Number(allQuestions);
  return null;
};

/**
 * Resolves the effective negative mark deduction (>= 0) for a question.
 * Explicit individual overrides (including 0) always take highest priority.
 */
export const resolveQuestionNegativeMark = (activity, question) => {
  if (!question) return 0;

  const rawOverride =
    question.negativeMark !== undefined && question.negativeMark !== null
      ? question.negativeMark
      : question.negativeMarks;

  if (question.hasExplicitNegativeMark === true) {
    return isNonEmptyNumeric(rawOverride) ? Number(rawOverride) : 0;
  }

  if (question.hasExplicitNegativeMark === undefined && isNonEmptyNumeric(rawOverride)) {
    return Number(rawOverride);
  }

  const globalDefault = getGlobalDefaultNegativeMark(activity, question.type || 'mcq');
  return globalDefault !== null ? globalDefault : 0;
};

/**
 * Validates an individual question-level negative mark input.
 */
export const validateQuestionNegativeMarkInput = (rawValue, maxMarks = null) => {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === '') {
    return { valid: true, numericValue: null, error: '' };
  }

  const str = String(rawValue).trim();
  const num = Number(str);
  if (!Number.isFinite(num) || Number.isNaN(num)) {
    return { valid: false, numericValue: null, error: 'Negative mark must be a valid number.' };
  }
  if (num < 0) {
    return { valid: false, numericValue: null, error: 'Negative mark amount cannot be negative (enter 0 or a positive deduction).' };
  }
  if (maxMarks !== null && maxMarks !== undefined && maxMarks !== '' && Number(maxMarks) > 0 && num > Number(maxMarks)) {
    return {
      valid: false,
      numericValue: null,
      error: `Negative mark (${num}) cannot exceed the question's maximum marks (${Number(maxMarks)}).`
    };
  }
  return { valid: true, numericValue: num, error: '' };
};
