import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseScheduleTimeMs,
  validateStartTimeUpdate,
  computeRescheduleMetadata
} from '../src/utils/scheduleUtils.js';

test('1. Editing already-started activity at 8:38 AM with unchanged 8:30 AM start time is allowed', () => {
  const start830 = '2026-12-31T08:30';
  const now838 = Date.parse('2026-12-31T08:38');

  const res = validateStartTimeUpdate({
    startTime: start830,
    initialStartTime: start830,
    isEditMode: true,
    nowMs: now838
  });

  assert.equal(res.valid, true);
  assert.equal(res.changed, false);
  assert.equal(res.isReschedule, false);
  assert.equal(res.error, '');
});

test('2. Editing already-started activity and changing start time to a past time is rejected', () => {
  const start830 = '2026-12-31T08:30';
  const changed835 = '2026-12-31T08:35';
  const now838 = Date.parse('2026-12-31T08:38');

  const res = validateStartTimeUpdate({
    startTime: changed835,
    initialStartTime: start830,
    isEditMode: true,
    nowMs: now838
  });

  assert.equal(res.valid, false);
  assert.equal(res.changed, true);
  assert.match(res.error, /future/i);
});

test('3. Rescheduling already-started activity to a future time increments scheduleVersion and marks reschedule', () => {
  const start830 = '2026-12-31T08:30';
  const future900 = '2026-12-31T09:00';
  const now838 = Date.parse('2026-12-31T08:38');
  const nowIso = new Date(now838).toISOString();

  const val = validateStartTimeUpdate({
    startTime: future900,
    initialStartTime: start830,
    isEditMode: true,
    nowMs: now838
  });
  assert.equal(val.valid, true);
  assert.equal(val.isReschedule, true);

  const meta = computeRescheduleMetadata(
    { startTime: start830, scheduleVersion: 1 },
    future900,
    nowIso,
    now838
  );
  assert.equal(meta.isReschedule, true);
  assert.equal(meta.scheduleVersion, 2);
  assert.equal(meta.previousStartTime, start830);
  assert.equal(meta.rescheduledFromActive, true);
  assert.equal(meta.rescheduledAt, nowIso);
});

test('4. Unchanged start time preserves existing scheduleVersion without triggering reschedule', () => {
  const start830 = '2026-12-31T08:30';
  const now838 = Date.parse('2026-12-31T08:38');

  const meta = computeRescheduleMetadata(
    { startTime: start830, scheduleVersion: 3 },
    start830,
    new Date(now838).toISOString(),
    now838
  );
  assert.equal(meta.isReschedule, false);
  assert.equal(meta.scheduleVersion, 3);
  assert.equal(parseScheduleTimeMs(start830), Date.parse(start830));
});

test('5. New activity start time in the past is still rejected', () => {
  const pastTime = '2026-12-31T08:00';
  const now838 = Date.parse('2026-12-31T08:38');

  const res = validateStartTimeUpdate({
    startTime: pastTime,
    initialStartTime: '',
    isEditMode: false,
    nowMs: now838
  });
  assert.equal(res.valid, false);
  assert.match(res.error, /past/i);
});
