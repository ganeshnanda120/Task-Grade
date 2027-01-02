import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSubAdminActivityState } from '../src/utils/subAdminWorkflowUtils.js';
import { getActivityPermissionsForUser, getAuthorizedWizardSteps } from '../src/services/activityPermissionService.js';

const baseActivity = (overrides = {}) => ({
  activityId: 'act_sub_1',
  ownerUid: 'owner_1',
  adminUid: 'owner_1',
  status: 'published',
  startTime: '2027-01-01T08:00:00.000Z',
  endTime: '2027-01-01T12:00:00.000Z',
  ...overrides
});

const beforeEnd = Date.parse('2027-01-01T10:00:00.000Z');
const afterEnd = Date.parse('2027-01-01T12:30:00.000Z');

test('1-5. Single permissions produce exact Active and Complete actions', () => {
  const cases = [
    { key: 'questionGeneration', activeLabel: 'Set Questions', completeLabel: 'Preview Questions', endsWithTime: false },
    { key: 'participantFormGeneration', activeLabel: 'Set Participation Form', completeLabel: 'Preview Participation Form', endsWithTime: false },
    { key: 'evaluation', activeLabel: 'View Submissions', completeLabel: 'View Submissions', endsWithTime: true },
    { key: 'edit', activeLabel: 'Edit', completeLabel: 'View Edits', endsWithTime: true },
    { key: 'preview', activeLabel: 'Preview', completeLabel: 'Preview Questions', endsWithTime: true }
  ];

  cases.forEach(({ key, activeLabel, completeLabel, endsWithTime }) => {
    const act = baseActivity({
      adminUids: ['sub_1'],
      adminPermissions: { sub_1: { [key]: true } }
    });
    const permsInfo = getActivityPermissionsForUser(act, 'sub_1');

    const activeState = computeSubAdminActivityState(act, permsInfo, null, beforeEnd);
    assert.equal(activeState.showInActive, true);
    assert.equal(activeState.showInComplete, false);
    assert.deepEqual(activeState.activeActions.map((a) => a.label), [activeLabel]);

    const doneSubState = endsWithTime ? null : { [key]: { saved: true, completed: true } };
    const checkTime = endsWithTime ? afterEnd : beforeEnd;
    const completeState = computeSubAdminActivityState(act, permsInfo, doneSubState, checkTime);
    assert.equal(completeState.showInActive, false);
    assert.equal(completeState.showInComplete, true);
    assert.deepEqual(completeState.completeActions.map((a) => a.label), [completeLabel]);
  });
});

test('6-12. Combined permissions: independent completion, no duplicate actions, and all 5 permissions', () => {
  // Question + Evaluation: completing Question leaves Evaluation Active
  const actQE = baseActivity({
    adminUids: ['sub_qe'],
    adminPermissions: { sub_qe: { questionGeneration: true, evaluation: true } }
  });
  const permsQE = getActivityPermissionsForUser(actQE, 'sub_qe');
  const qeAfterQDone = computeSubAdminActivityState(
    actQE,
    permsQE,
    { questionGeneration: { saved: true, completed: true } },
    beforeEnd
  );
  assert.equal(qeAfterQDone.showInActive, true);
  assert.equal(qeAfterQDone.showInComplete, true);
  assert.deepEqual(qeAfterQDone.activeActions.map((a) => a.label), ['View Submissions']);
  assert.deepEqual(qeAfterQDone.completeActions.map((a) => a.label), ['Preview Questions']);

  // All 5 permissions: Preview Questions is deduplicated between questionGeneration and preview
  const actAll = baseActivity({
    adminUids: ['sub_all'],
    adminPermissions: {
      sub_all: {
        questionGeneration: true,
        participantFormGeneration: true,
        evaluation: true,
        edit: true,
        preview: true
      }
    }
  });
  const permsAll = getActivityPermissionsForUser(actAll, 'sub_all');
  const allActive = computeSubAdminActivityState(actAll, permsAll, null, beforeEnd);
  assert.deepEqual(allActive.activeActions.map((a) => a.label), [
    'Set Questions',
    'Set Participation Form',
    'View Submissions',
    'Edit',
    'Preview'
  ]);

  const allComplete = computeSubAdminActivityState(
    actAll,
    permsAll,
    {
      questionGeneration: { saved: true, completed: true },
      participantFormGeneration: { saved: true, completed: true },
      editedSections: ['basicInfo']
    },
    afterEnd
  );
  assert.deepEqual(allComplete.completeActions.map((a) => a.label), [
    'Preview Questions',
    'Preview Participation Form',
    'View Submissions',
    'View Edits'
  ]);
  assert.deepEqual(allComplete.editedSections, ['basicInfo']);
});

test('Exit one permission preserves others; Complete dismissal hides only Complete list', () => {
  const act = baseActivity({
    adminUids: ['sub_1'],
    adminPermissions: { sub_1: { questionGeneration: true, evaluation: true } }
  });
  const permsInfo = getActivityPermissionsForUser(act, 'sub_1');

  const withdrawnQ = computeSubAdminActivityState(
    act,
    permsInfo,
    { withdrawnPermissions: { questionGeneration: true } },
    beforeEnd
  );
  assert.deepEqual(withdrawnQ.activePermissions, ['evaluation']);
  assert.deepEqual(withdrawnQ.withdrawnPermissions, ['questionGeneration']);

  const dismissed = computeSubAdminActivityState(
    act,
    permsInfo,
    {
      questionGeneration: { saved: true, completed: true },
      dismissedFromComplete: true
    },
    beforeEnd
  );
  assert.equal(dismissed.showInComplete, false);
  assert.equal(dismissed.showInActive, true); // Evaluation still active!
});

test('Direct route step access strictly enforces assigned permissions without inferring Edit', () => {
  const act = baseActivity({
    adminUids: ['sub_q'],
    adminPermissions: { sub_q: { questionGeneration: true } }
  });
  const steps = getAuthorizedWizardSteps(act, 'sub_q', true);
  assert.equal(steps.step2Allowed, true);
  assert.equal(steps.step3Allowed, false);
  assert.equal(steps.defaultStep, 2);
});

test('Draft activities never appear in sub-admin Active list; Draft shows only Make Question, Make Participation Form, and Exit', () => {
  const draftAct = baseActivity({
    status: 'draft',
    adminUids: ['sub_draft', 'sub_eval'],
    adminPermissions: {
      sub_draft: { questionGeneration: true, participantFormGeneration: true, evaluation: true, edit: true, preview: true },
      sub_eval: { evaluation: true }
    }
  });

  const subDraftPerms = getActivityPermissionsForUser(draftAct, 'sub_draft');
  const subDraftState = computeSubAdminActivityState(draftAct, subDraftPerms, null, beforeEnd);
  assert.equal(subDraftState.showInActive, false);
  assert.equal(subDraftState.showInComplete, false);
  assert.equal(subDraftState.showInDraft, true);
  assert.deepEqual(subDraftState.draftActions.map((a) => a.label), [
    'Make Question',
    'Make Participation Form'
  ]);

  const subEvalPerms = getActivityPermissionsForUser(draftAct, 'sub_eval');
  const subEvalState = computeSubAdminActivityState(draftAct, subEvalPerms, null, beforeEnd);
  assert.equal(subEvalState.showInActive, false);
  assert.equal(subEvalState.showInDraft, false);
});

test('Published activity moves from Active to Complete for all sub-admin permissions once endTime arrives or status is completed', () => {
  const actAll = baseActivity({
    adminUids: ['sub_time'],
    adminPermissions: {
      sub_time: {
        questionGeneration: true,
        participantFormGeneration: true,
        evaluation: true,
        edit: true,
        preview: true
      }
    }
  });
  const perms = getActivityPermissionsForUser(actAll, 'sub_time');

  // Before end time without saved sub-admin completion -> Active
  const before = computeSubAdminActivityState(actAll, perms, null, beforeEnd);
  assert.equal(before.showInActive, true);
  assert.equal(before.showInComplete, false);

  // At/after end time -> moves out of Active into Complete even if questionGeneration wasn't saved individually
  const atEnd = computeSubAdminActivityState(actAll, perms, null, Date.parse(actAll.endTime));
  assert.equal(atEnd.showInActive, false);
  assert.equal(atEnd.showInComplete, true);

  // Firestore Timestamp-like endTime object also works
  const actTs = baseActivity({
    endTime: { seconds: Math.floor(Date.parse('2027-01-01T12:00:00.000Z') / 1000), nanoseconds: 0 },
    adminUids: ['sub_ts'],
    adminPermissions: { sub_ts: { evaluation: true } }
  });
  const tsPerms = getActivityPermissionsForUser(actTs, 'sub_ts');
  assert.equal(computeSubAdminActivityState(actTs, tsPerms, null, beforeEnd).showInActive, true);
  assert.equal(computeSubAdminActivityState(actTs, tsPerms, null, afterEnd).showInComplete, true);
});
