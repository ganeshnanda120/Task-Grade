import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVITY_PERMISSIONS,
  ACTIVITY_PERMISSION_LIST
} from '../src/services/activityPermissionService.js';
import {
  buildAdminInvitationUrl,
  copyTextToClipboard,
  createAdminInvitation,
  generateSecureInvitationToken,
  getCachedOwnerSessionInviteUrl,
  hashInvitationToken
} from '../src/services/invitationService.js';

test('Permission headings contain the exact 5 independent permission labels', () => {
  assert.deepEqual(
    ACTIVITY_PERMISSION_LIST.map((p) => p.label),
    [
      'Question Generation',
      'Participant Form Generation',
      'Evaluation',
      'Edit',
      'Preview'
    ]
  );
  assert.deepEqual(
    ACTIVITY_PERMISSION_LIST.map((p) => p.key),
    [
      ACTIVITY_PERMISSIONS.QUESTION_GENERATION,
      ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION,
      ACTIVITY_PERMISSIONS.EVALUATION,
      ACTIVITY_PERMISSIONS.EDIT,
      ACTIVITY_PERMISSIONS.PREVIEW
    ]
  );
});

test('Name-only createAdminInvitation rejects empty name or zero enabled permissions before Firestore calls', async () => {
  await assert.rejects(
    () =>
      createAdminInvitation({
        activityId: 'qzk_test_1',
        ownerUser: { uid: 'owner_1', email: 'owner@example.com' },
        invitedName: '   ',
        permissions: { questionGeneration: true }
      }),
    /enter the admin name/i
  );

  await assert.rejects(
    () =>
      createAdminInvitation({
        activityId: 'qzk_test_1',
        ownerUser: { uid: 'owner_1', email: 'owner@example.com' },
        invitedName: 'Co Admin',
        permissions: {
          questionGeneration: false,
          participantFormGeneration: false,
          evaluation: false,
          edit: false
        }
      }),
    /turn ON at least one permission/i
  );
});

test('Invitation URL generation hides sensitive permissions and credentials while binding activityId', async () => {
  const token = generateSecureInvitationToken();
  const hashA = await hashInvitationToken(token);
  const hashB = await hashInvitationToken(token);
  assert.equal(hashA, hashB);
  assert.equal(hashA.length, 64);

  const url = buildAdminInvitationUrl('qzk_act_987', token);
  assert.ok(url.includes('/invite/admin/qzk_act_987?token='));
  assert.equal(url.includes('questionGeneration'), false);
  assert.equal(url.includes('evaluation'), false);
  assert.equal(url.includes('owner'), false);
});

test('copyTextToClipboard works with Navigator Clipboard API and handles Node/headless safely', async () => {
  assert.equal(await copyTextToClipboard(''), false);

  const origDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  let copiedText = '';
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          copiedText = txt;
        }
      }
    }
  });

  try {
    const ok = await copyTextToClipboard('https://example.com/invite/admin/qzk_1?token=abc');
    assert.equal(ok, true);
    assert.equal(copiedText, 'https://example.com/invite/admin/qzk_1?token=abc');
  } finally {
    if (origDescriptor) {
      Object.defineProperty(globalThis, 'navigator', origDescriptor);
    } else {
      delete globalThis.navigator;
    }
  }
});

test('getCachedOwnerSessionInviteUrl falls back to localStorage when sessionStorage is empty', () => {
  const origSession = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const origLocal = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');

  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: () => null }
  });
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => (key === 'taskgrade_invite_url_hash123' ? 'https://app.test/invite/admin/qzk_1?token=xyz' : null)
    }
  });

  try {
    assert.equal(
      getCachedOwnerSessionInviteUrl('hash123'),
      'https://app.test/invite/admin/qzk_1?token=xyz'
    );
  } finally {
    if (origSession) Object.defineProperty(globalThis, 'sessionStorage', origSession);
    else delete globalThis.sessionStorage;
    if (origLocal) Object.defineProperty(globalThis, 'localStorage', origLocal);
    else delete globalThis.localStorage;
  }
});
