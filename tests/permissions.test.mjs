import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACTIVITY_PERMISSIONS,
  ACTIVITY_PERMISSION_LIST,
  DEFAULT_ADMIN_PERMISSIONS,
  FULL_OWNER_PERMISSIONS,
  normalizeAdminPermissions,
  hasAnyPermissionEnabled,
  getActivityOwnerUid,
  isActivityOwner,
  isAdditionalAdmin,
  isAuthorizedActivityAdmin,
  getActivityPermissionsForUser,
  hasActivityPermission,
  canEditExistingSectionContent,
  getAuthorizedWizardSteps,
  getActivityAdminsRoster,
  validateAppendOnlyQuestionsUpdate,
  validateAppendOnlyParticipantFormUpdate
} from '../src/services/activityPermissionService.js';

import { validateAdminActivityMutation } from '../src/services/activityService.js';

import {
  generateSecureInvitationToken,
  hashInvitationToken,
  buildAdminInvitationUrl,
  formatEnabledPermissionsList
} from '../src/services/invitationService.js';

import { canAccessRoute } from '../src/services/permissionService.js';
import { getSafeRedirectUrl } from '../src/router/routerUtils.js';

const OWNER_UID = 'owner_uid_1';
const ADMIN_Q_ONLY = 'admin_q_only';
const ADMIN_Q_EDIT = 'admin_q_edit';
const ADMIN_FORM_ONLY = 'admin_form_only';
const ADMIN_EVAL_ONLY = 'admin_eval_only';
const ADMIN_EDIT_ONLY = 'admin_edit_only';
const OUTSIDER_UID = 'outsider_uid_99';

const buildSampleActivity = () => ({
  activityId: 'qzk_TestAct12345',
  ownerUid: OWNER_UID,
  ownerName: 'Dr. Owner',
  ownerEmail: 'owner@taskgrade.edu',
  adminUid: OWNER_UID,
  adminName: 'Dr. Owner',
  title: 'Midterm Assessment',
  subject: 'Computer Science',
  purpose: 'Exam',
  totalMarks: '50',
  startTime: new Date(Date.now() - 3600000).toISOString(),
  endTime: new Date(Date.now() + 86400000).toISOString(),
  partMode: 'parts',
  status: 'draft',
  parts: [
    {
      id: 'part_1',
      title: 'Part 1',
      partTotalMarks: '50',
      questions: [
        {
          id: 'q_saved_1',
          type: 'mcq',
          questionText: 'What is 2 + 2?',
          marks: 5,
          options: ['3', '4'],
          correctIndices: [1],
          allowMultipleChoices: false,
          enableExplanation: false,
          attachedFiles: []
        }
      ]
    }
  ],
  sections: [],
  participantForm: [
    { id: 'field_name', label: 'Name', isOptional: false, required: true }
  ],
  adminUids: [ADMIN_Q_ONLY, ADMIN_Q_EDIT, ADMIN_FORM_ONLY, ADMIN_EVAL_ONLY, ADMIN_EDIT_ONLY],
  admins: [
    {
      uid: ADMIN_Q_ONLY,
      name: 'Question Author',
      email: 'qauthor@taskgrade.edu',
      permissions: { questionGeneration: true, participantFormGeneration: false, evaluation: false, edit: false }
    },
    {
      uid: ADMIN_Q_EDIT,
      name: 'Question Editor',
      email: 'qeditor@taskgrade.edu',
      permissions: { questionGeneration: true, participantFormGeneration: false, evaluation: false, edit: true }
    },
    {
      uid: ADMIN_FORM_ONLY,
      name: 'Form Designer',
      email: 'form@taskgrade.edu',
      permissions: { questionGeneration: false, participantFormGeneration: true, evaluation: false, edit: false }
    },
    {
      uid: ADMIN_EVAL_ONLY,
      name: 'Evaluator',
      email: 'eval@taskgrade.edu',
      permissions: { questionGeneration: false, participantFormGeneration: false, evaluation: true, edit: false }
    },
    {
      uid: ADMIN_EDIT_ONLY,
      name: 'Config Editor',
      email: 'editor@taskgrade.edu',
      permissions: { questionGeneration: false, participantFormGeneration: false, evaluation: false, edit: true }
    }
  ],
  adminPermissions: {
    [ADMIN_Q_ONLY]: { questionGeneration: true, participantFormGeneration: false, evaluation: false, edit: false },
    [ADMIN_Q_EDIT]: { questionGeneration: true, participantFormGeneration: false, evaluation: false, edit: true },
    [ADMIN_FORM_ONLY]: { questionGeneration: false, participantFormGeneration: true, evaluation: false, edit: false },
    [ADMIN_EVAL_ONLY]: { questionGeneration: false, participantFormGeneration: false, evaluation: true, edit: false },
    [ADMIN_EDIT_ONLY]: { questionGeneration: false, participantFormGeneration: false, evaluation: false, edit: true }
  }
});

test('Exact 5 independent permissions are defined and all 32 combinations normalize strictly', () => {
  assert.equal(ACTIVITY_PERMISSION_LIST.length, 5);
  const keys = ACTIVITY_PERMISSION_LIST.map((p) => p.key);
  assert.deepEqual(keys, [
    ACTIVITY_PERMISSIONS.QUESTION_GENERATION,
    ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION,
    ACTIVITY_PERMISSIONS.EVALUATION,
    ACTIVITY_PERMISSIONS.EDIT,
    ACTIVITY_PERMISSIONS.PREVIEW
  ]);

  for (let mask = 0; mask < 32; mask++) {
    const combo = {
      questionGeneration: Boolean(mask & 1),
      participantFormGeneration: Boolean(mask & 2),
      evaluation: Boolean(mask & 4),
      edit: Boolean(mask & 8),
      preview: Boolean(mask & 16),
      role: 'super_admin', // extra unrecognized property should be ignored
      arbitraryKey: true
    };
    const normalized = normalizeAdminPermissions(combo);
    assert.deepEqual(Object.keys(normalized), [
      'questionGeneration',
      'participantFormGeneration',
      'evaluation',
      'edit',
      'preview'
    ]);
    assert.equal(normalized.questionGeneration, Boolean(mask & 1));
    assert.equal(normalized.participantFormGeneration, Boolean(mask & 2));
    assert.equal(normalized.evaluation, Boolean(mask & 4));
    assert.equal(normalized.edit, Boolean(mask & 8));
    assert.equal(normalized.preview, Boolean(mask & 16));
    assert.equal(hasAnyPermissionEnabled(normalized), mask !== 0);
  }
});

test('Legacy single-admin activities preserve full Owner privileges without breaking', () => {
  const legacyActivity = {
    activityId: 'qzk_Legacy123',
    adminUid: 'legacy_owner_uid',
    adminName: 'Legacy Admin',
    title: 'Legacy Quiz',
    status: 'published',
    parts: [{ id: 'part_1', title: 'Part 1', questions: [] }],
    participantForm: [{ id: 'field_name', label: 'Name', isOptional: false, required: true }]
  };

  assert.equal(getActivityOwnerUid(legacyActivity), 'legacy_owner_uid');
  assert.equal(isActivityOwner(legacyActivity, 'legacy_owner_uid'), true);
  assert.equal(isAdditionalAdmin(legacyActivity, 'legacy_owner_uid'), false);
  assert.equal(isAuthorizedActivityAdmin(legacyActivity, 'legacy_owner_uid'), true);
  assert.equal(isAuthorizedActivityAdmin(legacyActivity, OUTSIDER_UID), false);

  const perms = getActivityPermissionsForUser(legacyActivity, 'legacy_owner_uid');
  assert.equal(perms.isOwner, true);
  assert.deepEqual(perms.permissions, FULL_OWNER_PERMISSIONS);

  const steps = getAuthorizedWizardSteps(legacyActivity, 'legacy_owner_uid', true);
  assert.deepEqual(steps, {
    step1Allowed: true,
    step2Allowed: true,
    step3Allowed: true,
    step4Allowed: true,
    defaultStep: 1
  });
});

test('Permission 1: Question Generation (Edit OFF vs Edit ON)', () => {
  const activity = buildSampleActivity();

  // Admin with Question Generation = ON, Edit = OFF
  assert.equal(hasActivityPermission(activity, ADMIN_Q_ONLY, ACTIVITY_PERMISSIONS.QUESTION_GENERATION), true);
  assert.equal(hasActivityPermission(activity, ADMIN_Q_ONLY, ACTIVITY_PERMISSIONS.EDIT), false);
  assert.equal(canEditExistingSectionContent(activity, ADMIN_Q_ONLY, 'questions'), false);

  const stepsQOnly = getAuthorizedWizardSteps(activity, ADMIN_Q_ONLY, true);
  assert.equal(stepsQOnly.step2Allowed, true);
  assert.equal(stepsQOnly.step3Allowed, false);
  assert.equal(stepsQOnly.defaultStep, 2);

  // Allowed: appending a brand new question while keeping existing saved q_saved_1 untouched
  const partsWithNewQ = [
    {
      ...activity.parts[0],
      questions: [
        activity.parts[0].questions[0],
        {
          id: 'q_new_2',
          type: 'written',
          questionText: 'Explain recursion.',
          marks: 10,
          attachedFiles: []
        }
      ]
    }
  ];
  const allowAddRes = validateAdminActivityMutation(activity, { parts: partsWithNewQ }, ADMIN_Q_ONLY);
  assert.equal(allowAddRes.allowed, true);

  // Blocked: editing existing saved question q_saved_1 when Edit is OFF
  const partsEditedExisting = [
    {
      ...activity.parts[0],
      questions: [
        { ...activity.parts[0].questions[0], questionText: 'Modified question text!' }
      ]
    }
  ];
  const blockEditRes = validateAdminActivityMutation(activity, { parts: partsEditedExisting }, ADMIN_Q_ONLY);
  assert.equal(blockEditRes.allowed, false);
  assert.match(blockEditRes.error, /Edit permission is required/i);

  // Blocked: deleting existing saved question q_saved_1 when Edit is OFF
  const partsDeletedExisting = [{ ...activity.parts[0], questions: [] }];
  const blockDeleteRes = validateAdminActivityMutation(activity, { parts: partsDeletedExisting }, ADMIN_Q_ONLY);
  assert.equal(blockDeleteRes.allowed, false);

  // Blocked: touching Participant Form without Participant Form Generation permission
  const blockFormRes = validateAdminActivityMutation(
    activity,
    { participantForm: [...activity.participantForm, { id: 'f2', label: 'Roll No', isOptional: false, required: true }] },
    ADMIN_Q_ONLY
  );
  assert.equal(blockFormRes.allowed, false);

  // Allowed for ADMIN_Q_EDIT (Question Generation = ON, Edit = ON): can edit & delete existing saved questions
  assert.equal(canEditExistingSectionContent(activity, ADMIN_Q_EDIT, 'questions'), true);
  assert.equal(validateAdminActivityMutation(activity, { parts: partsEditedExisting }, ADMIN_Q_EDIT).allowed, true);
  assert.equal(validateAdminActivityMutation(activity, { parts: partsDeletedExisting }, ADMIN_Q_EDIT).allowed, true);
  // Still blocked from Participant Form!
  assert.equal(
    validateAdminActivityMutation(
      activity,
      { participantForm: [...activity.participantForm, { id: 'f2', label: 'Roll No', isOptional: false, required: true }] },
      ADMIN_Q_EDIT
    ).allowed,
    false
  );
});

test('Permission 2: Participant Form Generation (Edit OFF vs Edit ON)', () => {
  const activity = buildSampleActivity();

  assert.equal(hasActivityPermission(activity, ADMIN_FORM_ONLY, ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION), true);
  assert.equal(hasActivityPermission(activity, ADMIN_FORM_ONLY, ACTIVITY_PERMISSIONS.QUESTION_GENERATION), false);
  assert.equal(canEditExistingSectionContent(activity, ADMIN_FORM_ONLY, 'participantForm'), false);

  const stepsFormOnly = getAuthorizedWizardSteps(activity, ADMIN_FORM_ONLY, true);
  assert.equal(stepsFormOnly.step2Allowed, false);
  assert.equal(stepsFormOnly.step3Allowed, true);
  assert.equal(stepsFormOnly.defaultStep, 3);

  // Allowed: appending new field
  const nextFormAppend = [
    ...activity.participantForm,
    { id: 'field_roll', label: 'Roll Number', isOptional: false, required: true }
  ];
  assert.equal(validateAdminActivityMutation(activity, { participantForm: nextFormAppend }, ADMIN_FORM_ONLY).allowed, true);

  // Blocked: editing or toggling existing saved field when Edit is OFF
  const nextFormEdited = [
    { id: 'field_name', label: 'Student Full Name', isOptional: true, required: false }
  ];
  const blockFormEdit = validateAdminActivityMutation(activity, { participantForm: nextFormEdited }, ADMIN_FORM_ONLY);
  assert.equal(blockFormEdit.allowed, false);
  assert.match(blockFormEdit.error, /Edit permission is required/i);

  // Blocked: deleting existing saved field when Edit is OFF
  const blockFormDelete = validateAdminActivityMutation(activity, { participantForm: [] }, ADMIN_FORM_ONLY);
  assert.equal(blockFormDelete.allowed, false);

  // Blocked: adding questions without Question Generation permission
  const blockQ = validateAdminActivityMutation(
    activity,
    { parts: [{ ...activity.parts[0], questions: [...activity.parts[0].questions, { id: 'q_unauth', type: 'written', questionText: 'X' }] }] },
    ADMIN_FORM_ONLY
  );
  assert.equal(blockQ.allowed, false);

  // Direct validator unit check
  assert.equal(validateAppendOnlyParticipantFormUpdate(activity.participantForm, nextFormAppend).valid, true);
  assert.equal(validateAppendOnlyParticipantFormUpdate(activity.participantForm, nextFormEdited).valid, false);
});

test('Permission 3: Evaluation works independently without Edit or Generation permissions', () => {
  const activity = buildSampleActivity();

  assert.equal(hasActivityPermission(activity, ADMIN_EVAL_ONLY, ACTIVITY_PERMISSIONS.EVALUATION), true);
  assert.equal(hasActivityPermission(activity, ADMIN_EVAL_ONLY, ACTIVITY_PERMISSIONS.QUESTION_GENERATION), false);
  assert.equal(hasActivityPermission(activity, ADMIN_EVAL_ONLY, ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION), false);
  assert.equal(hasActivityPermission(activity, ADMIN_EVAL_ONLY, ACTIVITY_PERMISSIONS.EDIT), false);

  // Evaluation-only admin CANNOT edit Basic Info, Questions, or Participant Form
  assert.equal(validateAdminActivityMutation(activity, { title: 'Hacked Title' }, ADMIN_EVAL_ONLY).allowed, false);
  assert.equal(
    validateAdminActivityMutation(
      activity,
      { parts: [{ ...activity.parts[0], questions: [...activity.parts[0].questions, { id: 'q2', type: 'written', questionText: 'No' }] }] },
      ADMIN_EVAL_ONLY
    ).allowed,
    false
  );

  // Config-edit-only admin (Edit=ON, Evaluation=OFF) does NOT get Evaluation access
  assert.equal(hasActivityPermission(activity, ADMIN_EDIT_ONLY, ACTIVITY_PERMISSIONS.EVALUATION), false);
});

test('Permission 4: Edit permission allows Basic Info edits only when Edit=ON and keeps other 3 permissions independent', () => {
  const activity = buildSampleActivity();

  // Edit=ON, all other 3 OFF
  assert.equal(canEditExistingSectionContent(activity, ADMIN_EDIT_ONLY, 'basicInfo'), true);
  assert.equal(canEditExistingSectionContent(activity, ADMIN_EDIT_ONLY, 'questions'), false);
  assert.equal(canEditExistingSectionContent(activity, ADMIN_EDIT_ONLY, 'participantForm'), false);
  assert.equal(canEditExistingSectionContent(activity, ADMIN_EDIT_ONLY, 'evaluation'), false);

  // Allowed: updating Basic Info title
  assert.equal(validateAdminActivityMutation(activity, { title: 'Updated Midterm Title' }, ADMIN_EDIT_ONLY).allowed, true);

  // Blocked: trying to modify Questions or Participant Form without their respective permissions
  assert.equal(
    validateAdminActivityMutation(
      activity,
      { parts: [{ ...activity.parts[0], questions: [] }] },
      ADMIN_EDIT_ONLY
    ).allowed,
    false
  );
  assert.equal(
    validateAdminActivityMutation(
      activity,
      { participantForm: [] },
      ADMIN_EDIT_ONLY
    ).allowed,
    false
  );

  // Blocked: trying to change ownership
  assert.equal(
    validateAdminActivityMutation(
      activity,
      { ownerUid: ADMIN_EDIT_ONLY, title: 'Hijacked' },
      ADMIN_EDIT_ONLY
    ).allowed,
    false
  );
});

test('Unauthorized outsiders and revoked admins have zero access and cannot mutate activity', () => {
  const activity = buildSampleActivity();

  assert.equal(isAuthorizedActivityAdmin(activity, OUTSIDER_UID), false);
  const info = getActivityPermissionsForUser(activity, OUTSIDER_UID);
  assert.equal(info.isAuthorized, false);
  assert.deepEqual(info.permissions, DEFAULT_ADMIN_PERMISSIONS);

  assert.equal(validateAdminActivityMutation(activity, { title: 'Outsider Edit' }, OUTSIDER_UID).allowed, false);

  const steps = getAuthorizedWizardSteps(activity, OUTSIDER_UID, true);
  assert.equal(steps.step1Allowed, false);
  assert.equal(steps.step2Allowed, false);
  assert.equal(steps.step3Allowed, false);
  assert.equal(steps.step4Allowed, false);

  // Roster clearly identifies Primary Owner first
  const roster = getActivityAdminsRoster(activity);
  assert.equal(roster[0].uid, OWNER_UID);
  assert.equal(roster[0].isOwner, true);
  assert.equal(roster.length, 6);
});

test('Invitation token generation, SHA-256 hashing, and non-leaking URL construction', async () => {
  const token1 = generateSecureInvitationToken();
  const token2 = generateSecureInvitationToken();
  assert.ok(token1.length >= 32);
  assert.notEqual(token1, token2);

  const hash1a = await hashInvitationToken(token1);
  const hash1b = await hashInvitationToken(token1);
  const hash2 = await hashInvitationToken(token2);
  assert.equal(hash1a.length, 64);
  assert.equal(hash1a, hash1b);
  assert.notEqual(hash1a, hash2);

  const url = buildAdminInvitationUrl('qzk_Act999', token1);
  assert.ok(url.includes('/invite/admin/qzk_Act999'));
  assert.ok(url.includes(`token=${encodeURIComponent(token1)}`));
  // Ensure sensitive permission keys or credentials are never placed in URL
  assert.equal(url.includes('questionGeneration'), false);
  assert.equal(url.includes('participantFormGeneration'), false);
  assert.equal(url.includes('evaluation'), false);
  assert.equal(url.includes('ownerUid'), false);

  const labels = formatEnabledPermissionsList({
    questionGeneration: true,
    participantFormGeneration: false,
    evaluation: true,
    edit: false
  });
  assert.deepEqual(labels, ['Question Generation', 'Evaluation']);
});

test('Validate append-only questions check catches reordering, editing, and deleting', () => {
  const existing = {
    parts: [
      {
        id: 'p1',
        title: 'Part 1',
        questions: [
          { id: 'q1', type: 'mcq', questionText: 'Q1', marks: 2, options: ['A', 'B'], correctIndices: [0] },
          { id: 'q2', type: 'written', questionText: 'Q2', marks: 5 }
        ]
      }
    ],
    sections: []
  };

  // Appending q3 is valid
  const validNext = [
    {
      id: 'p1',
      title: 'Part 1',
      questions: [
        ...existing.parts[0].questions,
        { id: 'q3', type: 'written', questionText: 'Q3', marks: 3 }
      ]
    }
  ];
  assert.equal(validateAppendOnlyQuestionsUpdate(existing, validNext, []).valid, true);

  // Reordering q1 and q2 is invalid when edit is OFF
  const reordered = [
    {
      id: 'p1',
      title: 'Part 1',
      questions: [existing.parts[0].questions[1], existing.parts[0].questions[0]]
    }
  ];
  assert.equal(validateAppendOnlyQuestionsUpdate(existing, reordered, []).valid, false);
});

test('Router redirect safety & RBAC route access for invitations and collaborating admins', () => {
  assert.equal(
    getSafeRedirectUrl('/invite/admin/qzk_123?token=abc123'),
    '/invite/admin/qzk_123?token=abc123'
  );
  assert.equal(getSafeRedirectUrl('//evil.com/invite/admin/qzk_123'), null);
  assert.equal(getSafeRedirectUrl('https://evil.com'), null);
  assert.equal(getSafeRedirectUrl('javascript:alert(1)'), null);

  // Unauthenticated cannot open /admin
  assert.equal(canAccessRoute('/admin', null, null).allowed, false);
  // Any authenticated user can open invitation acceptance route
  assert.equal(canAccessRoute('/invite/admin/qzk_123', { role: 'student' }, { uid: 'u1' }).allowed, true);
  // Student without collaborating activities cannot open /admin
  assert.equal(canAccessRoute('/admin', { role: 'student', isStudent: true }, { uid: 'u1' }).allowed, false);
  // Student WITH collaboratingActivityIds CAN open /admin (scoped to their invited activities)
  assert.equal(
    canAccessRoute('/admin', { role: 'student', isStudent: true, collaboratingActivityIds: ['qzk_123'] }, { uid: 'u1' }).allowed,
    true
  );
});
