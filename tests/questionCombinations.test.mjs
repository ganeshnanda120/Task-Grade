import test from 'node:test';
import assert from 'node:assert/strict';
import {
  COMBINATION_OPERATORS,
  OR_SCOPES,
  applyCombinationOperator,
  calculateCombinationMarks,
  computeDynamicQuestionNumbering,
  getActiveQuestionIdsForAnswers,
  getAndThenOrScopeContext,
  getCombinationProgressCounts,
  normalizeCombinationTree,
  removeQuestionFromPart,
  syncOrGroupMarksForQuestion,
  validatePartCombinations
} from '../src/utils/questionCombinationUtils.js';
import { normalizeActivityQuestions } from '../src/utils/questionUtils.js';
import { calculateSubmissionEvaluation } from '../src/services/evaluationService.js';

const makeQ = (id, type = 'written', marks = 10, extra = {}) => ({
  id,
  type,
  questionText: `Question ${id}`,
  marks,
  attachedFiles: extra.attachedFiles || [],
  ...(type === 'mcq' ? { options: ['A', 'B', 'C'], correctIndices: [0] } : {}),
  ...extra
});

test('Logical combinations: A OR B, A AND B, (A OR B) AND C, A AND (B OR C), (A AND B) OR C, and 3-branch OR', () => {
  const qA = makeQ('qA', 'mcq', 10, { attachedFiles: [{ id: 'fA', url: 'https://example.com/a.png', name: 'a.png', type: 'image' }] });
  const qB = makeQ('qB', 'written', 10, { attachedFiles: [{ id: 'fB', url: 'https://example.com/b.pdf', name: 'b.pdf', type: 'pdf' }] });
  const qC = makeQ('qC', 'upload', 5, { attachedFiles: [{ id: 'fC', url: 'https://example.com/c.pdf', name: 'c.pdf', type: 'pdf' }] });

  // 1. A OR B -> 10 marks (not 20), attachments stay isolated per question
  let partOr = { id: 'p1', title: 'Part 1', questions: [qA] };
  partOr = applyCombinationOperator({
    part: partOr,
    targetQuestionId: 'qA',
    newQuestion: qB,
    operator: COMBINATION_OPERATORS.OR
  });
  let valOr = validatePartCombinations(partOr, 20);
  assert.equal(valOr.valid, true);
  assert.equal(valOr.calculatedMarks, 10);
  assert.equal(valOr.remainingMarks, 10);
  assert.equal(partOr.questions.find((q) => q.id === 'qA').attachedFiles[0].name, 'a.png');
  assert.equal(partOr.questions.find((q) => q.id === 'qB').attachedFiles[0].name, 'b.pdf');

  // 2. Case A: First OR, then AND -> (A OR B) AND C -> 10 + 5 = 15
  const partOrThenAnd = applyCombinationOperator({
    part: partOr,
    targetQuestionId: 'qB',
    newQuestion: qC,
    operator: COMBINATION_OPERATORS.AND
  });
  assert.equal(partOrThenAnd.combinationTree.operator, COMBINATION_OPERATORS.AND);
  assert.equal(partOrThenAnd.combinationTree.children[0].operator, COMBINATION_OPERATORS.OR);
  assert.equal(partOrThenAnd.combinationTree.children[1].questionId, 'qC');
  const valOrThenAnd = validatePartCombinations(partOrThenAnd, 20);
  assert.equal(valOrThenAnd.valid, true);
  assert.equal(valOrThenAnd.calculatedMarks, 15);

  // 3. A AND B (5 + 10 = 15)
  let partAnd = { id: 'p2', title: 'Part 2', questions: [makeQ('qA', 'mcq', 5)] };
  partAnd = applyCombinationOperator({
    part: partAnd,
    targetQuestionId: 'qA',
    newQuestion: makeQ('qB', 'written', 10),
    operator: COMBINATION_OPERATORS.AND
  });
  assert.equal(validatePartCombinations(partAnd, 20).calculatedMarks, 15);

  // Scope context exists when adding OR to qB inside A AND B
  const scopeCtx = getAndThenOrScopeContext(partAnd, 'qB');
  assert.ok(scopeCtx);
  assert.equal(scopeCtx.targetMarks, 10);
  assert.equal(scopeCtx.combinedGroupMarks, 15);

  // 4. Case B Option 1: A AND (B OR C) -> 5 + 10 = 15
  const partAndThenOrB = applyCombinationOperator({
    part: partAnd,
    targetQuestionId: 'qB',
    newQuestion: makeQ('qC', 'upload', 10),
    operator: COMBINATION_OPERATORS.OR,
    orScope: OR_SCOPES.TARGET_ONLY
  });
  assert.equal(partAndThenOrB.combinationTree.operator, COMBINATION_OPERATORS.AND);
  assert.equal(partAndThenOrB.combinationTree.children[1].operator, COMBINATION_OPERATORS.OR);
  assert.equal(validatePartCombinations(partAndThenOrB, 15).calculatedMarks, 15);

  // 5. Case B Option 2: (A AND B) OR C -> 15
  const partAndThenOrBoth = applyCombinationOperator({
    part: partAnd,
    targetQuestionId: 'qB',
    newQuestion: makeQ('qC', 'written', 15),
    operator: COMBINATION_OPERATORS.OR,
    orScope: OR_SCOPES.COMBINED_AND_GROUP
  });
  assert.equal(partAndThenOrBoth.combinationTree.operator, COMBINATION_OPERATORS.OR);
  assert.equal(partAndThenOrBoth.combinationTree.children[0].operator, COMBINATION_OPERATORS.AND);
  assert.equal(partAndThenOrBoth.combinationTree.children[1].questionId, 'qC');
  assert.equal(validatePartCombinations(partAndThenOrBoth, 15).calculatedMarks, 15);

  // 6. Multiple alternative branches: A OR B OR D -> still 10 marks, all 3 branches present
  const part3Or = applyCombinationOperator({
    part: partOr,
    targetQuestionId: 'qB',
    newQuestion: makeQ('qD', 'written', 10),
    operator: COMBINATION_OPERATORS.OR
  });
  assert.equal(part3Or.combinationTree.children.length, 3);
  assert.equal(part3Or.questions.length, 3);
  assert.equal(validatePartCombinations(part3Or, 10).calculatedMarks, 10);

  // 7. 3+ explicit AND questions (A AND B AND C) -> all 3 present in explicit AND group
  const part3And = applyCombinationOperator({
    part: partAnd,
    targetQuestionId: 'qB',
    newQuestion: makeQ('qE', 'mcq', 5),
    operator: COMBINATION_OPERATORS.AND
  });
  assert.equal(part3And.combinationTree.isExplicitGroup, true);
  assert.equal(part3And.combinationTree.children.length, 3);
  assert.equal(part3And.questions.length, 3);
  assert.equal(validatePartCombinations(part3And, 20).calculatedMarks, 20);

  // 8. Normal standalone questions without +AND/+OR keep isExplicitGroup=false on root_and
  const normalPart = { id: 'p_norm', questions: [makeQ('n1', 'mcq', 5), makeQ('n2', 'written', 5), makeQ('n3', 'upload', 5)] };
  const normalTree = normalizeCombinationTree(normalPart);
  assert.equal(normalTree.id, 'root_and');
  assert.equal(normalTree.isExplicitGroup, false);
  assert.equal(normalTree.children.length, 3);
});

test('Marks validation: unequal OR rejected, total exceeded rejected, sync OR marks, delete prunes cleanly', () => {
  // Unequal OR marks rejected
  let part = { id: 'p1', questions: [makeQ('q1', 'written', 10)] };
  part = applyCombinationOperator({
    part,
    targetQuestionId: 'q1',
    newQuestion: makeQ('q2', 'written', 8),
    operator: COMBINATION_OPERATORS.OR
  });
  const unequalVal = validatePartCombinations(part, 20);
  assert.equal(unequalVal.valid, false);
  assert.match(unequalVal.errors[0], /equal marks/i);

  // Sync OR marks fixes unequal branches
  part = syncOrGroupMarksForQuestion(part, 'q1', 10);
  assert.equal(validatePartCombinations(part, 20).valid, true);

  // Total marks exceeded rejected
  part = applyCombinationOperator({
    part,
    targetQuestionId: 'q2',
    newQuestion: makeQ('q3', 'written', 15),
    operator: COMBINATION_OPERATORS.AND
  });
  const exceededVal = validatePartCombinations(part, 20); // 10 + 15 = 25 > 20
  assert.equal(exceededVal.valid, false);
  assert.equal(exceededVal.exceededBy, 5);
  assert.match(exceededVal.errors[0], /Total marks exceeded/i);

  // Deleting q3 brings total back to 10 <= 20
  const afterDel = removeQuestionFromPart(part, 'q3');
  const afterDelVal = validatePartCombinations(afterDel, 20);
  assert.equal(afterDelVal.valid, true);
  assert.equal(afterDelVal.calculatedMarks, 10);
  assert.equal(afterDelVal.remainingMarks, 10);
});

test('Participant selection, progress counts, evaluationService, and backward compatibility', () => {
  // Build (q1[MCQ,10] OR q2[Written,10]) AND q3[Written,5] = 15 max marks
  let part = { id: 'part_1', title: 'Part 1', partTotalMarks: 15, questions: [makeQ('q1', 'mcq', 10)] };
  part = applyCombinationOperator({
    part,
    targetQuestionId: 'q1',
    newQuestion: makeQ('q2', 'written', 10),
    operator: COMBINATION_OPERATORS.OR
  });
  part = applyCombinationOperator({
    part,
    targetQuestionId: 'q2',
    newQuestion: makeQ('q3', 'written', 5),
    operator: COMBINATION_OPERATORS.AND
  });

  const activity = {
    id: 'act_comb_1',
    purpose: 'Exam',
    totalMarks: 15,
    autoGradeMCQ: true,
    partMode: 'parts',
    parts: [part]
  };

  // Participant selects q2 (Written OR branch) and answers q2 + q3 (leaves q1 unanswered)
  const orGroupId = part.combinationTree.children[0].id;
  const q2NodeId = part.combinationTree.children[0].children[1].id;
  const answers = {
    __orSelections: { [orGroupId]: q2NodeId },
    q2: 'Normalization removes redundancy.',
    q3: 'B-tree index speeds up lookups.'
  };

  const progress = getCombinationProgressCounts(part, answers);
  assert.equal(progress.totalRequired, 2); // q2 + q3 (NOT 3!)
  assert.equal(progress.answeredCount, 2);
  assert.equal(progress.unansweredCount, 0);
  assert.equal(progress.allSatisfied, true);

  const activeIds = getActiveQuestionIdsForAnswers(part, answers);
  assert.equal(activeIds.has('q1'), false);
  assert.equal(activeIds.has('q2'), true);
  assert.equal(activeIds.has('q3'), true);

  // Evaluation awards marks ONLY for selected branch (q2) + compulsory q3 (max = 15, NOT 25!)
  const evalRes = calculateSubmissionEvaluation(
    activity,
    { answers, questionGrades: { q2: { marksAwarded: 8 }, q3: { marksAwarded: 4 } } }
  );
  assert.equal(evalRes.totalMaxMarks, 15);
  assert.equal(evalRes.totalObtainedMarks, 12);
  assert.equal(evalRes.totalQuestions, 2);
  assert.equal(evalRes.isComplete, true);
  assert.equal(evalRes.questionGrades.q1.isExcludedAlternative, true);

  // Backward compatibility: legacy activity without combinationTree
  const legacyActivity = {
    id: 'act_legacy',
    purpose: 'Exam',
    totalMarks: 15,
    autoGradeMCQ: true,
    parts: [{ id: 'p1', title: 'Part 1', questions: [makeQ('lq1', 'mcq', 5), makeQ('lq2', 'written', 10)] }]
  };
  const normLegacy = normalizeActivityQuestions(legacyActivity);
  assert.equal(normalizeCombinationTree(normLegacy.parts[0]).operator, COMBINATION_OPERATORS.AND);
  const legacyEval = calculateSubmissionEvaluation(legacyActivity, {
    answers: { lq1: 0, lq2: 'Ans' },
    questionGrades: { lq2: { marksAwarded: 9 } }
  });
  assert.equal(legacyEval.totalMaxMarks, 15);
  assert.equal(legacyEval.totalObtainedMarks, 14);
  assert.equal(legacyEval.isComplete, true);
});

test('Dynamic Question Numbering: OR=same, AND=lettered sub-question, new independent=next main number', () => {
  // 1. A OR B -> 1, 1
  let part1 = { id: 'p1', questions: [makeQ('q1', 'written', 10)] };
  part1 = applyCombinationOperator({
    part: part1,
    targetQuestionId: 'q1',
    newQuestion: makeQ('q2', 'written', 10),
    operator: COMBINATION_OPERATORS.OR
  });
  let num1 = computeDynamicQuestionNumbering(part1);
  assert.equal(num1.labelsByQuestionId.q1, '1');
  assert.equal(num1.labelsByQuestionId.q2, '1');

  // 2. (A OR B) AND C -> 1.a, 1.a, 1.b
  const partOrThenAnd = applyCombinationOperator({
    part: part1,
    targetQuestionId: 'q2',
    newQuestion: makeQ('q3', 'written', 5),
    operator: COMBINATION_OPERATORS.AND
  });
  const numOrThenAnd = computeDynamicQuestionNumbering(partOrThenAnd);
  assert.equal(numOrThenAnd.labelsByQuestionId.q1, '1.a');
  assert.equal(numOrThenAnd.labelsByQuestionId.q2, '1.a');
  assert.equal(numOrThenAnd.labelsByQuestionId.q3, '1.b');

  // 3. (A AND B) OR C -> 1.a, 1.b, 1.a
  let partAnd = { id: 'p2', questions: [makeQ('a', 'written', 5)] };
  partAnd = applyCombinationOperator({
    part: partAnd,
    targetQuestionId: 'a',
    newQuestion: makeQ('b', 'written', 10),
    operator: COMBINATION_OPERATORS.AND
  });
  const partAndOrC = applyCombinationOperator({
    part: partAnd,
    targetQuestionId: 'b',
    newQuestion: makeQ('c', 'written', 15),
    operator: COMBINATION_OPERATORS.OR,
    orScope: OR_SCOPES.COMBINED_AND_GROUP
  });
  const numAndOrC = computeDynamicQuestionNumbering(partAndOrC);
  assert.equal(numAndOrC.labelsByQuestionId.a, '1.a');
  assert.equal(numAndOrC.labelsByQuestionId.b, '1.b');
  assert.equal(numAndOrC.labelsByQuestionId.c, '1.a');

  // 4. Final Acceptance Example:
  //    1.a A (5) AND 1.b B (10) OR 1.b altB (10), 2 C (5) OR 2 altC (5), 3 D (10)
  let accPart = { id: 'p_acc', questions: [makeQ('qA', 'written', 5)] };
  accPart = applyCombinationOperator({
    part: accPart,
    targetQuestionId: 'qA',
    newQuestion: makeQ('qB', 'written', 10),
    operator: COMBINATION_OPERATORS.AND
  });
  accPart = applyCombinationOperator({
    part: accPart,
    targetQuestionId: 'qB',
    newQuestion: makeQ('qAltB', 'written', 10),
    operator: COMBINATION_OPERATORS.OR,
    orScope: OR_SCOPES.TARGET_ONLY
  });
  // Add independent Question C, then OR altC
  accPart = {
    ...accPart,
    questions: [...accPart.questions, makeQ('qC', 'mcq', 5)],
    combinationTree: normalizeCombinationTree({
      ...accPart,
      questions: [...accPart.questions, makeQ('qC', 'mcq', 5)]
    })
  };
  accPart = applyCombinationOperator({
    part: accPart,
    targetQuestionId: 'qC',
    newQuestion: makeQ('qAltC', 'written', 5),
    operator: COMBINATION_OPERATORS.OR
  });
  // Add independent Question D
  accPart = {
    ...accPart,
    questions: [...accPart.questions, makeQ('qD', 'upload', 10)],
    combinationTree: normalizeCombinationTree({
      ...accPart,
      questions: [...accPart.questions, makeQ('qD', 'upload', 10)]
    })
  };

  const accNum = computeDynamicQuestionNumbering(accPart);
  assert.equal(accNum.labelsByQuestionId.qA, '1.a');
  assert.equal(accNum.labelsByQuestionId.qB, '1.b');
  assert.equal(accNum.labelsByQuestionId.qAltB, '1.b');
  assert.equal(accNum.labelsByQuestionId.qC, '2');
  assert.equal(accNum.labelsByQuestionId.qAltC, '2');
  assert.equal(accNum.labelsByQuestionId.qD, '3');
  assert.equal(accNum.topLevelCount, 3);

  // 5. Deleting Question 2 (qC & qAltC) automatically renumbers D from 3 -> 2 without gaps, preserving ID 'qD'
  let afterDel = removeQuestionFromPart(accPart, 'qC');
  afterDel = removeQuestionFromPart(afterDel, 'qAltC');
  const afterDelNum = computeDynamicQuestionNumbering(afterDel);
  assert.equal(afterDelNum.labelsByQuestionId.qD, '2');
  assert.ok(afterDel.questions.some((q) => q.id === 'qD'));
});
