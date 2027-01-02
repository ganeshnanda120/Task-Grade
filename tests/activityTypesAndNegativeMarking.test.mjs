import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIVITY_PURPOSE_OPTIONS,
  getActivityTypeDisplayLabel,
  getNormalizedPurposeCategory
} from '../src/utils/activityTypeUtils.js';
import {
  getGlobalDefaultNegativeMark,
  resolveQuestionNegativeMark,
  validateQuestionNegativeMarkInput
} from '../src/utils/negativeMarkingUtils.js';
import {
  normalizeCombinationTree,
  calculateCombinationMarks,
  buildQuestionsByIdMap
} from '../src/utils/questionCombinationUtils.js';
import {
  validateQuestionMarks,
  calculateSubmissionEvaluation
} from '../src/services/evaluationService.js';
import { calculateMcqAutoGrades } from '../src/services/submissionService.js';

test('Activity type options, Homework mapping, and Custom display label', () => {
  assert.deepEqual(ACTIVITY_PURPOSE_OPTIONS, ['Exam', 'Assignment', 'Homework', 'Custom']);

  assert.equal(getNormalizedPurposeCategory({ purpose: 'Other' }), 'Homework');
  assert.equal(getNormalizedPurposeCategory({ purpose: 'Others' }), 'Homework');
  assert.equal(getNormalizedPurposeCategory({ purpose: 'Homework' }), 'Homework');
  assert.equal(getNormalizedPurposeCategory({ purpose: 'Custom', customPurposeName: 'Weekly Test' }), 'Custom');

  assert.equal(getActivityTypeDisplayLabel({ purpose: 'Other' }), 'Homework');
  assert.equal(
    getActivityTypeDisplayLabel({ purpose: 'Custom', customPurposeName: '  Practical Examination  ' }),
    'Practical Examination'
  );
  assert.equal(getActivityTypeDisplayLabel({ purpose: 'Custom', customPurposeName: '   ' }), 'Custom');
});

test('Question total marks calculation respects OR and AND combinations for Total Marks checks', () => {
  const part = {
    partId: 'part_1',
    questions: [
      { id: 'q1', type: 'mcq', marks: 5 },
      { id: 'q2', type: 'written', marks: 5 },
      { id: 'q3', type: 'written', marks: 5 }
    ],
    combinationTree: {
      nodeId: 'root',
      nodeType: 'group',
      operator: 'AND',
      children: [
        {
          nodeId: 'or_1',
          nodeType: 'group',
          operator: 'OR',
          children: [
            { nodeId: 'n1', nodeType: 'question', questionId: 'q1' },
            { nodeId: 'n2', nodeType: 'question', questionId: 'q2' }
          ]
        },
        { nodeId: 'n3', nodeType: 'question', questionId: 'q3' }
      ]
    }
  };
  const tree = normalizeCombinationTree(part);
  const qMap = buildQuestionsByIdMap(part.questions);
  // q1 (5) OR q2 (5) => 5, plus AND q3 (5) => 10
  const calc = calculateCombinationMarks(tree, qMap);
  assert.equal(calc.marks, 10);
  assert.deepEqual(calc.errors, []);
});

test('Global negative marking defaults and fallback precedence', () => {
  // Global ON + Auto-grade MCQ ON: independent MCQ vs all-questions
  const actBoth = {
    enableNegativeMarking: true,
    autoGradeMCQ: true,
    negativeMarkValue: '1',
    allQuestionsNegativeMarkValue: '0.5'
  };
  assert.equal(getGlobalDefaultNegativeMark(actBoth, 'mcq'), 1);
  assert.equal(getGlobalDefaultNegativeMark(actBoth, 'written'), 0.5);
  assert.equal(getGlobalDefaultNegativeMark(actBoth, 'upload'), 0.5);

  // Global ON + Auto-grade MCQ ON, MCQ-specific blank -> falls back to all-questions
  const actFallback = {
    enableNegativeMarking: true,
    autoGradeMCQ: true,
    negativeMarkValue: '',
    allQuestionsNegativeMarkValue: '0.5'
  };
  assert.equal(getGlobalDefaultNegativeMark(actFallback, 'mcq'), 0.5);
  assert.equal(getGlobalDefaultNegativeMark(actFallback, 'written'), 0.5);

  // Global ON + Auto-grade MCQ OFF -> only allQuestionsNegativeMarkValue applies
  const actManualMcq = {
    enableNegativeMarking: true,
    autoGradeMCQ: false,
    negativeMarkValue: '2',
    allQuestionsNegativeMarkValue: '0.75'
  };
  assert.equal(getGlobalDefaultNegativeMark(actManualMcq, 'mcq'), 0.75);
  assert.equal(getGlobalDefaultNegativeMark(actManualMcq, 'written'), 0.75);

  // Blank global values -> null global default, 0 resolved deduction (no hidden 0.25)
  const actBlank = {
    enableNegativeMarking: true,
    autoGradeMCQ: true,
    negativeMarkValue: '',
    allQuestionsNegativeMarkValue: ''
  };
  assert.equal(getGlobalDefaultNegativeMark(actBlank, 'mcq'), null);
  assert.equal(getGlobalDefaultNegativeMark(actBlank, 'written'), null);
  assert.equal(resolveQuestionNegativeMark(actBlank, { type: 'mcq' }), 0);
  assert.equal(resolveQuestionNegativeMark(actBlank, { type: 'written' }), 0);
});

test('Individual question negative marking overrides global default and works when global is OFF', () => {
  const actGlobalOn = {
    enableNegativeMarking: true,
    autoGradeMCQ: true,
    negativeMarkValue: '1',
    allQuestionsNegativeMarkValue: '0.5'
  };
  // Explicit 0 override wins over global 1
  assert.equal(resolveQuestionNegativeMark(actGlobalOn, { type: 'mcq', negativeMark: '0' }), 0);
  // Explicit custom value wins over global 0.5
  assert.equal(resolveQuestionNegativeMark(actGlobalOn, { type: 'written', negativeMark: '1.25' }), 1.25);
  // Blank/undefined inherits global default
  assert.equal(resolveQuestionNegativeMark(actGlobalOn, { type: 'mcq', negativeMark: '' }), 1);

  // Global OFF, individual +Add negative marking set on a question
  const actGlobalOff = {
    enableNegativeMarking: false,
    autoGradeMCQ: true,
    negativeMarkValue: '1',
    allQuestionsNegativeMarkValue: '0.5'
  };
  assert.equal(resolveQuestionNegativeMark(actGlobalOff, { type: 'mcq', negativeMark: '' }), 0);
  assert.equal(resolveQuestionNegativeMark(actGlobalOff, { type: 'written', negativeMark: '0.5' }), 0.5);

  // Validation
  assert.equal(validateQuestionNegativeMarkInput('-0.5', 2).valid, false);
  assert.equal(validateQuestionNegativeMarkInput('3', 2).valid, false);
  assert.equal(validateQuestionNegativeMarkInput('0', 2).valid, true);
  assert.equal(validateQuestionNegativeMarkInput('0.5', 2).valid, true);
});

test('Central marks calculation: auto-graded MCQ, manual Written/Upload, unanswered, and backward compatibility', () => {
  const activity = {
    activityId: 'act_1',
    purpose: 'Custom',
    customPurposeName: 'Weekly Test',
    autoGradeMCQ: true,
    enableNegativeMarking: true,
    negativeMarkValue: '1',
    allQuestionsNegativeMarkValue: '0.5',
    parts: [
      {
        partId: 'p1',
        title: 'Part 1',
        questions: [
          {
            id: 'q_mcq_wrong',
            type: 'mcq',
            marks: 4,
            options: ['A', 'B', 'C', 'D'],
            correctOptionIndices: [0]
          },
          {
            id: 'q_mcq_unanswered',
            type: 'mcq',
            marks: 4,
            options: ['A', 'B'],
            correctOptionIndices: [1]
          },
          {
            id: 'q_written_wrong',
            type: 'written',
            marks: 5
          },
          {
            id: 'q_upload_override',
            type: 'upload',
            marks: 6,
            negativeMark: '0'
          }
        ]
      }
    ]
  };

  const answers = {
    q_mcq_wrong: 1,
    q_written_wrong: 'Some answer',
    q_upload_override: [{ url: 'https://example.com/file.pdf', name: 'ans.pdf' }]
  };

  const autoMcq = calculateMcqAutoGrades(activity, answers);
  assert.equal(autoMcq.autoMcqMarks.q_mcq_wrong, -1);
  assert.equal(autoMcq.autoMcqMarks.q_mcq_unanswered, 0);

  // Manual Wrong validation allows -0.5 for q_written_wrong, and minimum 0 for q_upload_override (override 0)
  assert.equal(validateQuestionMarks('-0.5', activity.parts[0].questions[2], activity).valid, true);
  assert.equal(validateQuestionMarks('-1', activity.parts[0].questions[2], activity).valid, false);
  assert.equal(validateQuestionMarks('-0.5', activity.parts[0].questions[3], activity).valid, false);

  const evalResult = calculateSubmissionEvaluation(
    activity,
    { answers, autoMcqMarks: autoMcq.autoMcqMarks },
    {
      q_written_wrong: { marksAwarded: '-0.5', evaluationStatus: 'wrong', feedback: '' },
      q_upload_override: { marksAwarded: '4', evaluationStatus: 'correct', feedback: 'Good' }
    }
  );

  // Total obtained: -1 (q_mcq_wrong) + 0 (unanswered) + (-0.5) (written) + 4 (upload) = 2.5
  assert.equal(evalResult.totalObtainedMarks, 2.5);
  assert.equal(evalResult.totalMaxMarks, 19);
  assert.equal(evalResult.questionGrades.q_written_wrong.evaluationStatus, 'wrong');
  assert.equal(evalResult.questionGrades.q_upload_override.evaluationStatus, 'correct');

  // Legacy activity without allQuestionsNegativeMarkValue or customPurposeName still works with 0 default when blank
  const legacyActivity = {
    purpose: 'Other',
    autoGradeMCQ: true,
    enableNegativeMarking: false,
    parts: [
      {
        partId: 'p1',
        questions: [{ id: 'lq1', type: 'mcq', marks: 2, options: ['A', 'B'], correctOptionIndices: [0] }]
      }
    ]
  };
  const legacyAuto = calculateMcqAutoGrades(legacyActivity, { lq1: 1 });
  assert.equal(legacyAuto.autoMcqMarks.lq1, 0);
});
