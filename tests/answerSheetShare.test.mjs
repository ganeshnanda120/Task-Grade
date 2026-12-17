import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EDITING_PERMISSIONS,
  SHARE_STATUS,
  SHARE_TYPES,
  VISIBILITY_MODES,
  buildShareUrl,
  canEditSubmissionUnderShare,
  canViewSubmissionUnderShare,
  generateSecureShareToken,
  hashShareToken,
  normalizeEditingPermission,
  normalizeVisibilityMode,
  resolveEffectiveShareStatus
} from '../src/services/answerSheetShareService.js';

const activity = {
  activityId: 'act_math_101',
  title: 'Mathematics Examination',
  autoGradeMCQ: false
};

const uncheckedSub = {
  submissionId: 'sub_1',
  activityId: 'act_math_101',
  userUid: 'student_1',
  evaluationStatus: 'pending'
};

const checkedSub = {
  submissionId: 'sub_2',
  activityId: 'act_math_101',
  userUid: 'student_2',
  evaluationStatus: 'completed',
  score: 18
};

const otherActivitySub = {
  submissionId: 'sub_other',
  activityId: 'act_physics_202',
  userUid: 'student_1',
  evaluationStatus: 'pending'
};

test('secure random tokens are unique 64-char hex strings and hash deterministically without leaking raw token', async () => {
  const t1 = generateSecureShareToken();
  const t2 = generateSecureShareToken();
  assert.equal(t1.length, 64);
  assert.notEqual(t1, t2);

  const h1 = await hashShareToken(t1);
  const h1Again = await hashShareToken(t1);
  assert.equal(h1.length, 64);
  assert.equal(h1, h1Again);
  assert.notEqual(h1, t1);

  assert.ok(buildShareUrl(SHARE_TYPES.COMMON, t1).includes('/shared-papers/'));
  assert.ok(buildShareUrl(SHARE_TYPES.INDIVIDUAL, t1).includes('/shared-paper/'));
});

test('default visibility is BOTH and default editing permission is VIEW_ONLY', () => {
  assert.equal(normalizeVisibilityMode(undefined), VISIBILITY_MODES.BOTH);
  assert.equal(normalizeEditingPermission(undefined), EDITING_PERMISSIONS.VIEW_ONLY);
});

test('COMMON link visibility modes enforce UNCHECKED, CHECKED, and BOTH with activity isolation', () => {
  const commonUncheckedEdit = {
    shareType: SHARE_TYPES.COMMON,
    activityId: 'act_math_101',
    visibilityMode: VISIBILITY_MODES.UNCHECKED,
    editingPermission: EDITING_PERMISSIONS.ALLOW_CHANGES,
    status: SHARE_STATUS.ACTIVE
  };

  assert.equal(canViewSubmissionUnderShare(commonUncheckedEdit, uncheckedSub, activity), true);
  assert.equal(canEditSubmissionUnderShare(commonUncheckedEdit, uncheckedSub, activity), true);
  assert.equal(canViewSubmissionUnderShare(commonUncheckedEdit, checkedSub, activity), false);
  assert.equal(canEditSubmissionUnderShare(commonUncheckedEdit, checkedSub, activity), false);
  assert.equal(canViewSubmissionUnderShare(commonUncheckedEdit, otherActivitySub, activity), false);

  const commonChecked = {
    shareType: SHARE_TYPES.COMMON,
    activityId: 'act_math_101',
    visibilityMode: VISIBILITY_MODES.CHECKED,
    editingPermission: EDITING_PERMISSIONS.ALLOW_CHANGES, // Even if misconfigured, CHECKED is read-only
    status: SHARE_STATUS.ACTIVE
  };

  assert.equal(canViewSubmissionUnderShare(commonChecked, checkedSub, activity), true);
  assert.equal(canEditSubmissionUnderShare(commonChecked, checkedSub, activity), false);
  assert.equal(canViewSubmissionUnderShare(commonChecked, uncheckedSub, activity), false);

  const commonBothViewOnly = {
    shareType: SHARE_TYPES.COMMON,
    activityId: 'act_math_101',
    visibilityMode: VISIBILITY_MODES.BOTH,
    editingPermission: EDITING_PERMISSIONS.VIEW_ONLY,
    status: SHARE_STATUS.ACTIVE
  };

  assert.equal(canViewSubmissionUnderShare(commonBothViewOnly, uncheckedSub, activity), true);
  assert.equal(canViewSubmissionUnderShare(commonBothViewOnly, checkedSub, activity), true);
  assert.equal(canEditSubmissionUnderShare(commonBothViewOnly, uncheckedSub, activity), false);
  assert.equal(canEditSubmissionUnderShare(commonBothViewOnly, checkedSub, activity), false);
});

test('INDIVIDUAL link strictly isolates a single participant submission and respects View Only vs Allow Changes', () => {
  const individualViewOnly = {
    shareType: SHARE_TYPES.INDIVIDUAL,
    activityId: 'act_math_101',
    participantId: 'student_1',
    submissionId: 'sub_1',
    visibilityMode: VISIBILITY_MODES.BOTH,
    editingPermission: EDITING_PERMISSIONS.VIEW_ONLY,
    status: SHARE_STATUS.ACTIVE
  };

  assert.equal(canViewSubmissionUnderShare(individualViewOnly, uncheckedSub, activity), true);
  assert.equal(canEditSubmissionUnderShare(individualViewOnly, uncheckedSub, activity), false);
  assert.equal(canViewSubmissionUnderShare(individualViewOnly, checkedSub, activity), false);
  assert.equal(canViewSubmissionUnderShare(individualViewOnly, otherActivitySub, activity), false);

  const individualEditable = {
    ...individualViewOnly,
    editingPermission: EDITING_PERMISSIONS.ALLOW_CHANGES
  };
  assert.equal(canEditSubmissionUnderShare(individualEditable, uncheckedSub, activity), true);
  assert.equal(canEditSubmissionUnderShare(individualEditable, checkedSub, activity), false);
});

test('revoked and expired share links immediately block all viewing and editing', () => {
  const revoked = {
    shareType: SHARE_TYPES.COMMON,
    activityId: 'act_math_101',
    visibilityMode: VISIBILITY_MODES.BOTH,
    editingPermission: EDITING_PERMISSIONS.ALLOW_CHANGES,
    status: SHARE_STATUS.REVOKED
  };
  assert.equal(resolveEffectiveShareStatus(revoked), SHARE_STATUS.REVOKED);
  assert.equal(canViewSubmissionUnderShare(revoked, uncheckedSub, activity), false);
  assert.equal(canEditSubmissionUnderShare(revoked, uncheckedSub, activity), false);

  const expired = {
    shareType: SHARE_TYPES.COMMON,
    activityId: 'act_math_101',
    visibilityMode: VISIBILITY_MODES.BOTH,
    editingPermission: EDITING_PERMISSIONS.ALLOW_CHANGES,
    status: SHARE_STATUS.ACTIVE,
    expiresAtMs: Date.now() - 1000
  };
  assert.equal(resolveEffectiveShareStatus(expired), SHARE_STATUS.EXPIRED);
  assert.equal(canViewSubmissionUnderShare(expired, uncheckedSub, activity), false);
});
