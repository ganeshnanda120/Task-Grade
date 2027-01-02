import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  isAutoGradedMcqQuestion,
  getEffectiveMcqCorrectIndices,
  updateMcqAnswerKeyInActivityPayload,
  recalculateSubmissionForMcqAnswerKey,
  calculateSubmissionEvaluation,
  hasSavedSubmissionEvaluation
} from '../src/services/evaluationService.js';

const buildActivity = (overrides = {}) => ({
  activityId: 'act_mcq_edit_1',
  ownerUid: 'admin_1',
  adminUid: 'admin_1',
  autoGradeMCQ: true,
  enableNegativeMarking: true,
  negativeMarkValue: '1',
  parts: [
    {
      id: 'part_1',
      title: 'Part 1',
      questions: [
        {
          id: 'q_mcq_1',
          type: 'mcq',
          questionText: 'What is 2 + 2?',
          options: ['3', '4', '5', '6'],
          correctIndices: [0], // Initially wrong key: 0 ('3')
          correctOptionIndex: 0,
          marks: '5',
          negativeMark: '1'
        },
        {
          id: 'q_mcq_2',
          type: 'mcq',
          questionText: 'Capital of France?',
          options: ['London', 'Paris', 'Berlin'],
          correctIndices: [1],
          correctOptionIndex: 1,
          marks: '5',
          negativeMark: '1'
        },
        {
          id: 'q_written_1',
          type: 'written',
          questionText: 'Explain normalization.',
          marks: '10'
        },
        {
          id: 'q_upload_1',
          type: 'upload',
          questionText: 'Upload diagram.',
          marks: '10'
        }
      ]
    }
  ],
  ...overrides
});

const buildSubmission = (id, {
  mcq1Ans = 1,
  mcq2Ans = 1,
  writtenMarks = 8,
  uploadMarks = 9,
  evaluationStatus = 'pending',
  isPublished = false,
  lastEvaluatedAt = null
} = {}) => ({
  submissionId: id,
  activityId: 'act_mcq_edit_1',
  userUid: `user_${id}`,
  answers: {
    q_mcq_1: mcq1Ans,
    q_mcq_2: mcq2Ans,
    q_written_1: 'Normalization reduces redundancy.',
    q_upload_1: 'file_ref'
  },
  autoMcqMarks: {
    q_mcq_1: mcq1Ans === 0 ? 5 : -1,
    q_mcq_2: mcq2Ans === 1 ? 5 : -1
  },
  questionGrades: {
    q_mcq_1: { marksAwarded: mcq1Ans === 0 ? 5 : -1, maxMarks: 5, isAutoGraded: true, evalStatus: 'evaluated', feedback: '' },
    q_mcq_2: { marksAwarded: mcq2Ans === 1 ? 5 : -1, maxMarks: 5, isAutoGraded: true, evalStatus: 'evaluated', feedback: '' },
    q_written_1: { marksAwarded: writtenMarks, maxMarks: 10, isAutoGraded: false, evalStatus: 'evaluated', feedback: 'Good explanation' },
    q_upload_1: { marksAwarded: uploadMarks, maxMarks: 10, isAutoGraded: false, evalStatus: 'evaluated', feedback: 'Clear diagram' }
  },
  score: (mcq1Ans === 0 ? 5 : -1) + (mcq2Ans === 1 ? 5 : -1) + writtenMarks + uploadMarks,
  totalMarks: 30,
  evaluationStatus,
  isPublished,
  publicationStatus: isPublished ? 'published' : 'unpublished',
  lastEvaluatedAt
});

test('Eligibility: only auto-graded MCQ questions are eligible (manual MCQ, Written, Upload excluded)', () => {
  const autoActivity = buildActivity({ autoGradeMCQ: true });
  const manualActivity = buildActivity({ autoGradeMCQ: false });
  const [mcq1, , written1, upload1] = autoActivity.parts[0].questions;

  assert.equal(isAutoGradedMcqQuestion(mcq1, autoActivity), true);
  assert.equal(isAutoGradedMcqQuestion(written1, autoActivity), false);
  assert.equal(isAutoGradedMcqQuestion(upload1, autoActivity), false);
  assert.equal(isAutoGradedMcqQuestion(mcq1, manualActivity), false);
});

test('Single-participant override recalculates only that participant without altering shared key or other answers/marks', () => {
  const activity = buildActivity();
  const subA = buildSubmission('sub_a', { mcq1Ans: 1, writtenMarks: 8, uploadMarks: 9 });
  const subB = buildSubmission('sub_b', { mcq1Ans: 1, writtenMarks: 7, uploadMarks: 6 });

  const resA = recalculateSubmissionForMcqAnswerKey(activity, subA, 'q_mcq_1', [1], {
    scope: 'single',
    actorUid: 'admin_1',
    correctionId: 'corr_1'
  });

  assert.equal(resA.status, 'recalculated');
  assert.equal(resA.oldMarks, -1);
  assert.equal(resA.newMarks, 5);
  assert.equal(resA.submission.questionGrades.q_mcq_1.marksAwarded, 5);
  assert.equal(resA.submission.score, 27); // 5 + 5 + 8 + 9
  // Participant original answer preserved
  assert.equal(resA.submission.answers.q_mcq_1, 1);
  // Written, Upload, and unrelated MCQ preserved
  assert.equal(resA.submission.questionGrades.q_written_1.marksAwarded, 8);
  assert.equal(resA.submission.questionGrades.q_written_1.feedback, 'Good explanation');
  assert.equal(resA.submission.questionGrades.q_upload_1.marksAwarded, 9);
  assert.equal(resA.submission.questionGrades.q_mcq_2.marksAwarded, 5);
  // Participant-specific override stored; shared activity key untouched
  assert.deepEqual(getEffectiveMcqCorrectIndices(activity.parts[0].questions[0], resA.submission), [1]);
  assert.deepEqual(getEffectiveMcqCorrectIndices(activity.parts[0].questions[0], subB), [0]);
  assert.equal(resA.submission.evaluationHistory.length, 1);
  assert.equal(resA.submission.evaluationHistory[0].scope, 'single');
});

test('All-participants policies: respects evaluated & published exclusions and updates eligible submissions', () => {
  const activity = buildActivity();
  const pendingSub = buildSubmission('sub_pending', { mcq1Ans: 1, evaluationStatus: 'pending', isPublished: false });
  const evaluatedSub = buildSubmission('sub_eval', { mcq1Ans: 1, evaluationStatus: 'completed', isPublished: false, lastEvaluatedAt: '2026-12-28T00:00:00Z' });
  const publishedSub = buildSubmission('sub_pub', { mcq1Ans: 1, evaluationStatus: 'completed', isPublished: true, lastEvaluatedAt: '2026-12-28T00:00:00Z' });

  const { updatedActivity, originalCorrectIndices } = updateMcqAnswerKeyInActivityPayload(activity, 'q_mcq_1', [1]);
  assert.deepEqual(originalCorrectIndices, [0]);
  assert.deepEqual(updatedActivity.parts[0].questions[0].correctIndices, [1]);
  // Question text, options, and marks unchanged
  assert.equal(updatedActivity.parts[0].questions[0].questionText, 'What is 2 + 2?');
  assert.equal(updatedActivity.parts[0].questions[0].marks, '5');

  // Policy 1: Keep both evaluated and published unchanged
  assert.equal(
    recalculateSubmissionForMcqAnswerKey(updatedActivity, pendingSub, 'q_mcq_1', [1], {
      scope: 'all',
      updateEvaluated: false,
      updatePublished: false
    }).status,
    'recalculated'
  );
  assert.equal(
    recalculateSubmissionForMcqAnswerKey(updatedActivity, evaluatedSub, 'q_mcq_1', [1], {
      scope: 'all',
      updateEvaluated: false,
      updatePublished: false
    }).status,
    'excluded_evaluated'
  );
  assert.equal(
    recalculateSubmissionForMcqAnswerKey(updatedActivity, publishedSub, 'q_mcq_1', [1], {
      scope: 'all',
      updateEvaluated: true,
      updatePublished: false
    }).status,
    'excluded_published'
  );

  // Policy 2: Update both evaluated and published (keep published status + record history)
  const pubUpdated = recalculateSubmissionForMcqAnswerKey(updatedActivity, publishedSub, 'q_mcq_1', [1], {
    scope: 'all',
    updateEvaluated: true,
    updatePublished: true,
    actorUid: 'admin_1',
    correctionId: 'corr_pub_1'
  });
  assert.equal(pubUpdated.status, 'recalculated');
  assert.equal(pubUpdated.submission.isPublished, true);
  assert.equal(pubUpdated.submission.publicationStatus, 'published');
  assert.equal(pubUpdated.submission.questionGrades.q_mcq_1.marksAwarded, 5);
  assert.equal(pubUpdated.submission.evaluationHistory[0].wasPublished, true);
  assert.equal(pubUpdated.submission.evaluationHistory[0].oldMarks, -1);
  assert.equal(pubUpdated.submission.evaluationHistory[0].newMarks, 5);
});

test('OR/AND combinations & negative marking: recalculation respects active OR branch and negative marking', () => {
  const orActivity = {
    activityId: 'act_or_1',
    autoGradeMCQ: true,
    enableNegativeMarking: true,
    negativeMarkValue: '1',
    parts: [
      {
        id: 'part_1',
        title: 'Part 1',
        combinationTree: {
          id: 'root',
          nodeType: 'group',
          operator: 'AND',
          children: [
            {
              id: 'or_1',
              nodeType: 'group',
              operator: 'OR',
              isExplicitGroup: true,
              children: [
                { id: 'n_a', nodeType: 'question', questionId: 'q_a' },
                { id: 'n_b', nodeType: 'question', questionId: 'q_b' }
              ]
            }
          ]
        },
        questions: [
          { id: 'q_a', type: 'mcq', questionText: 'Alt A', options: ['X', 'Y'], correctIndices: [0], marks: '10', negativeMark: '2' },
          { id: 'q_b', type: 'mcq', questionText: 'Alt B', options: ['M', 'N'], correctIndices: [0], marks: '10', negativeMark: '2' }
        ]
      }
    ]
  };

  // Participant answered q_a with option 1 (initially wrong: -2)
  const sub = {
    submissionId: 'sub_or_1',
    activityId: 'act_or_1',
    answers: { q_a: 1 },
    questionGrades: {
      q_a: { marksAwarded: -2, maxMarks: 10, isAutoGraded: true, evalStatus: 'evaluated' }
    }
  };

  const initialEval = calculateSubmissionEvaluation(orActivity, sub);
  assert.equal(initialEval.rawObtainedMarks, -2);
  assert.equal(initialEval.totalObtainedMarks, 0);
  assert.equal(initialEval.totalMaxMarks, 10);

  // Correct q_a key to [1] -> +10 marks, q_b remains unselected OR alternative
  const res = recalculateSubmissionForMcqAnswerKey(orActivity, sub, 'q_a', [1], { scope: 'single' });
  assert.equal(res.newMarks, 10);
  assert.equal(res.submission.score, 10);
  assert.equal(res.submission.totalMarks, 10);
  const reEval = calculateSubmissionEvaluation(orActivity, res.submission);
  assert.equal(reEval.questionGrades.q_b.evalStatus, 'excluded_alternative');
});

test('Firestore rules enforce evaluation permission and immutability of participant answers', () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(rules, /isAnswerKeyOnlyUpdate && hasPerm\(resource\.data, 'evaluation'\)/);
  assert.match(rules, /!anyKeyChanged\(\['userUid', 'activityId', 'answers', 'participantData'\]\)/);
});

test('Conditional evaluation check: merely submitted auto-graded MCQ sheets are NOT counted as evaluated', () => {
  // 1. Submitted all-MCQ sheet (status: Checked, autoMcqMarks only, no admin evaluation)
  const autoSubmittedOnly = {
    submissionId: 'sub_auto_only',
    status: 'Checked',
    answers: { q_mcq_1: 1 },
    autoMcqMarks: { q_mcq_1: -1 }
  };
  assert.equal(hasSavedSubmissionEvaluation(autoSubmittedOnly), false);

  // 2. Submitted mixed sheet (status: Submitted, no admin evaluation)
  const mixedSubmittedOnly = {
    submissionId: 'sub_mixed_only',
    status: 'Submitted',
    answers: { q_mcq_1: 1, q_written_1: 'Answer' },
    autoMcqMarks: { q_mcq_1: -1 }
  };
  assert.equal(hasSavedSubmissionEvaluation(mixedSubmittedOnly), false);

  // 3. Pending draft with zero evaluated questions
  const untouchedPending = {
    submissionId: 'sub_pending',
    status: 'Submitted',
    evaluationStatus: 'pending',
    questionGrades: {}
  };
  assert.equal(hasSavedSubmissionEvaluation(untouchedPending), false);

  // 4. Partially checked / saved draft evaluation -> IS evaluated (show popup)
  const partialDraft = {
    submissionId: 'sub_partial',
    status: 'Partially Checked',
    evaluationStatus: 'partially_checked',
    questionGrades: { q_written_1: { marksAwarded: 7, feedback: 'Good' } }
  };
  assert.equal(hasSavedSubmissionEvaluation(partialDraft), true);

  // 5. Completed evaluation -> IS evaluated (show popup)
  const completedEval = {
    submissionId: 'sub_done',
    status: 'Checked',
    evaluationStatus: 'completed',
    lastEvaluatedAt: '2027-01-02T10:00:00.000Z',
    questionGrades: { q_mcq_1: { marksAwarded: 5 }, q_written_1: { marksAwarded: 8 } }
  };
  assert.equal(hasSavedSubmissionEvaluation(completedEval), true);

  // 6. Unevaluated submitted sheet still updates when updateEvaluated is false (no popup path or No choice)
  const activity = buildActivity();
  const updatedActivity = updateMcqAnswerKeyInActivityPayload(activity, 'q_mcq_1', [1]).updatedActivity;
  const recalcUnevaluated = recalculateSubmissionForMcqAnswerKey(updatedActivity, autoSubmittedOnly, 'q_mcq_1', [1], {
    scope: 'all',
    updateEvaluated: false,
    updatePublished: false
  });
  assert.equal(recalcUnevaluated.status, 'recalculated');
  assert.equal(recalcUnevaluated.submission.autoMcqMarks.q_mcq_1, 5);
});
