import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildInvitationAdminEntries,
  validateEmailCommonInviteEntries
} from '../src/services/invitationService.js';

test('validateEmailCommonInviteEntries validates required, format, normalization, and duplicate emails', () => {
  const valid = validateEmailCommonInviteEntries([
    {
      name: 'Person A',
      email: '  A@Gmail.com ',
      permissions: { questionGeneration: true, participantFormGeneration: false, evaluation: true, edit: false }
    },
    {
      name: 'Person B',
      email: 'b@gmail.com',
      permissions: { questionGeneration: false, participantFormGeneration: true, evaluation: false, edit: false }
    }
  ]);

  assert.equal(valid.length, 2);
  assert.equal(valid[0].emailLower, 'a@gmail.com');
  assert.equal(valid[1].emailLower, 'b@gmail.com');

  // Empty email rejected
  assert.throws(
    () => validateEmailCommonInviteEntries([{ name: 'Person A', email: '', permissions: { evaluation: true } }]),
    /Email address is required/
  );

  // Invalid email rejected
  assert.throws(
    () => validateEmailCommonInviteEntries([{ name: 'Person A', email: 'not-an-email', permissions: { evaluation: true } }]),
    /not a valid email address/
  );

  // Duplicate email (case-insensitive) rejected
  assert.throws(
    () =>
      validateEmailCommonInviteEntries([
        { name: 'Person A', email: 'dup@gmail.com', permissions: { evaluation: true } },
        { name: 'Person B', email: 'DUP@GMAIL.COM', permissions: { edit: true } }
      ]),
    /Duplicate email address/
  );

  // Already active admin email rejected
  assert.throws(
    () =>
      validateEmailCommonInviteEntries(
        [{ name: 'Person A', email: 'existing@gmail.com', permissions: { evaluation: true } }],
        [{ uid: 'u_1', email: 'existing@gmail.com', status: 'active' }]
      ),
    /already an active admin/
  );
});

test('buildInvitationAdminEntries preserves individual email, status, and permissions for email_common group', () => {
  const groupInvite = {
    invitationId: 'hash_common_1',
    tokenHash: 'hash_common_1',
    invitationMode: 'email_common',
    status: 'pending',
    emailEntries: {
      'a@gmail.com': {
        id: 'e1',
        name: 'Person A',
        email: 'a@gmail.com',
        emailLower: 'a@gmail.com',
        status: 'accepted',
        permissions: { questionGeneration: true, participantFormGeneration: false, evaluation: true, edit: false }
      },
      'b@gmail.com': {
        id: 'e2',
        name: 'Person B',
        email: 'b@gmail.com',
        emailLower: 'b@gmail.com',
        status: 'pending',
        permissions: { questionGeneration: false, participantFormGeneration: true, evaluation: false, edit: false }
      }
    }
  };

  const entries = buildInvitationAdminEntries(groupInvite, 'https://taskgrade.com/invite/admin/act_1?token=abc');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].email, 'a@gmail.com');
  assert.equal(entries[0].entryStatus, 'accepted');
  assert.equal(entries[0].permissions.questionGeneration, true);
  assert.equal(entries[0].permissions.participantFormGeneration, false);
  assert.equal(entries[1].email, 'b@gmail.com');
  assert.equal(entries[1].entryStatus, 'pending');
  assert.equal(entries[1].permissions.participantFormGeneration, true);
  assert.equal(entries[1].permissions.questionGeneration, false);
  assert.equal(entries[0].inviteUrl, entries[1].inviteUrl);
});

test('Firestore rules enforce email_verified, emailEntries key match, and individual permission isolation', () => {
  const rules = fs.readFileSync('firestore.rules', 'utf8');
  assert.match(rules, /function authEmailVerified\(\)/);
  assert.match(rules, /inv\.invitationMode == 'email_common'/);
  assert.match(rules, /inv\.emailEntries\[emailKey\]\.permissions/);
});
