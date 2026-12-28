import test from 'node:test';
import assert from 'node:assert/strict';
import {
  estimateJsonByteSize,
  buildEvaluationChunks
} from '../src/services/evaluationService.js';

test('estimateJsonByteSize accurately measures large UTF-8 evaluation payloads', () => {
  const small = estimateJsonByteSize({ q1: { marksAwarded: 5 } });
  const large = estimateJsonByteSize({ q1: { feedback: 'A'.repeat(100_000) } });
  assert.ok(small > 0 && small < 100);
  assert.ok(large >= 100_000);
});

test('buildEvaluationChunks splits large questionGrades deterministically by question count and byte limit', () => {
  const manyGrades = {};
  for (let i = 0; i < 60; i++) {
    manyGrades[`q_${i}`] = {
      marksAwarded: 2,
      maxMarks: 5,
      feedback: `Feedback ${i}`,
      evalStatus: 'evaluated'
    };
  }

  const chunksByCount = buildEvaluationChunks(manyGrades, {
    submissionId: 'sub_1',
    activityId: 'act_1',
    userUid: 'user_1',
    maxQuestionsPerChunk: 25
  });

  assert.equal(chunksByCount.length, 3);
  assert.equal(chunksByCount[0].chunkId, 'chunk_0');
  assert.equal(chunksByCount[1].chunkId, 'chunk_1');
  assert.equal(chunksByCount[2].chunkId, 'chunk_2');
  assert.equal(Object.keys(chunksByCount[0].questionGrades).length, 25);
  assert.equal(Object.keys(chunksByCount[1].questionGrades).length, 25);
  assert.equal(Object.keys(chunksByCount[2].questionGrades).length, 10);

  // Also test splitting by byte size when feedback is huge
  const hugeGrades = {
    q_a: { marksAwarded: 5, feedback: 'X'.repeat(150_000) },
    q_b: { marksAwarded: 5, feedback: 'Y'.repeat(150_000) }
  };
  const chunksByBytes = buildEvaluationChunks(hugeGrades, {
    submissionId: 'sub_2',
    activityId: 'act_1',
    userUid: 'user_1',
    maxBytesPerChunk: 200_000
  });
  assert.equal(chunksByBytes.length, 2);
  assert.ok(chunksByBytes[0].questionGrades.q_a);
  assert.ok(chunksByBytes[1].questionGrades.q_b);
});
