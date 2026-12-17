import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_EXAM_MONITORING,
  TAB_CHANGE_ACTIONS,
  normalizeExamMonitoring,
  validateExamMonitoring,
  getPauseDurationMs
} from '../src/utils/examMonitoringUtils.js';
import { SUBMISSIONS_PAGE_SIZE, getAdminSubmissionsPage } from '../src/services/adminService.js';

test('Exam Monitoring defaults to all 3 toggles OFF and resume_existing action', () => {
  assert.equal(DEFAULT_EXAM_MONITORING.faceAndDeviceDetection, false);
  assert.equal(DEFAULT_EXAM_MONITORING.restrictTabChange, false);
  assert.equal(DEFAULT_EXAM_MONITORING.turnOffPaste, false);
  assert.equal(DEFAULT_EXAM_MONITORING.tabChangeAction, TAB_CHANGE_ACTIONS.RESUME_EXISTING);
  assert.deepEqual(DEFAULT_EXAM_MONITORING.pauseDuration, { minutes: 0, seconds: 0 });
});

test('normalizeExamMonitoring enforces strict single valid action and safe pause bounds', () => {
  const norm = normalizeExamMonitoring({
    faceAndDeviceDetection: true,
    restrictTabChange: true,
    tabChangeAction: 'invalid_action',
    pauseDuration: { minutes: -5, seconds: 90 },
    turnOffPaste: 'yes'
  });

  assert.equal(norm.faceAndDeviceDetection, true);
  assert.equal(norm.restrictTabChange, true);
  assert.equal(norm.tabChangeAction, TAB_CHANGE_ACTIONS.RESUME_EXISTING);
  assert.equal(norm.pauseDuration.minutes, 0);
  assert.equal(norm.pauseDuration.seconds, 0);
  assert.equal(norm.turnOffPaste, false);
});

test('validateExamMonitoring validates pause durations accurately', () => {
  assert.equal(
    validateExamMonitoring({
      restrictTabChange: true,
      tabChangeAction: TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY,
      pauseDuration: { minutes: 2, seconds: 0 }
    }).valid,
    true
  );

  assert.equal(
    validateExamMonitoring({
      restrictTabChange: true,
      tabChangeAction: TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY,
      pauseDuration: { minutes: 0, seconds: 30 }
    }).valid,
    true
  );

  assert.equal(
    validateExamMonitoring({
      restrictTabChange: true,
      tabChangeAction: TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY,
      pauseDuration: { minutes: 1, seconds: 30 }
    }).valid,
    true
  );

  assert.equal(
    validateExamMonitoring({
      restrictTabChange: true,
      tabChangeAction: TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY,
      pauseDuration: { minutes: 0, seconds: 0 }
    }).valid,
    false
  );

  assert.equal(
    validateExamMonitoring({
      restrictTabChange: true,
      tabChangeAction: TAB_CHANGE_ACTIONS.PAUSE_ACTIVITY,
      pauseDuration: { minutes: 0, seconds: 60 }
    }).valid,
    false
  );
});

test('getPauseDurationMs computes exact milliseconds', () => {
  assert.equal(
    getPauseDurationMs({ pauseDuration: { minutes: 1, seconds: 30 } }),
    90000
  );
});

test('getAdminSubmissionsPage defaults to 50 per page and safely guards empty adminUid', async () => {
  assert.equal(SUBMISSIONS_PAGE_SIZE, 50);
  const res = await getAdminSubmissionsPage({ adminUid: '', targetActivityId: 'act_1' });
  assert.deepEqual(res, { items: [], nextCursor: null, hasMore: false });
});
