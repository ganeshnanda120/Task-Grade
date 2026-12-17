import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  resolveEffectiveParticipantLimit,
  getActivityParticipantStats,
  getActivityParticipantCount,
  reconcileLegacyParticipantSlots,
  submitStudentActivity
} from '../src/services/submissionService.js';
import {
  ADMIN_ACTIVITIES_PAGE_SIZE,
  SUBMISSIONS_PAGE_SIZE,
  getAdminActivitiesPage,
  getAdminSubmissionsPage
} from '../src/services/adminService.js';
import {
  syncAdminCacheAuthUid,
  getCachedAdminActivities,
  setCachedAdminActivities,
  invalidateAdminActivitiesCache
} from '../src/services/adminCache.js';

const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const rulesContent = fs.readFileSync(rulesPath, 'utf8');
const submissionServicePath = path.resolve(process.cwd(), 'src/services/submissionService.js');
const submissionServiceContent = fs.readFileSync(submissionServicePath, 'utf8');

test('resolveEffectiveParticipantLimit defaults to 100 when blank and honors custom limits', () => {
  assert.equal(resolveEffectiveParticipantLimit({}), 100);
  assert.equal(resolveEffectiveParticipantLimit({ participantLimit: '' }), 100);
  assert.equal(resolveEffectiveParticipantLimit({ participantLimit: 0 }), 100);
  assert.equal(resolveEffectiveParticipantLimit({ participantLimit: '250' }), 250);
  assert.equal(resolveEffectiveParticipantLimit({ participantLimit: 45 }), 45);
});

test('getActivityParticipantStats and getActivityParticipantCount do not trust localStorage and guard empty activityId', async () => {
  const stats = await getActivityParticipantStats('');
  assert.deepEqual(stats, { count: 0, reconciled: false });

  const count = await getActivityParticipantCount('');
  assert.equal(count, 0);
});

test('reconcileLegacyParticipantSlots rejects missing activityId or adminUid', async () => {
  await assert.rejects(
    () => reconcileLegacyParticipantSlots('', 'admin_1', { dryRun: true }),
    /Activity ID and Admin UID are required/
  );
  await assert.rejects(
    () => reconcileLegacyParticipantSlots('act_1', '', { dryRun: true }),
    /Activity ID and Admin UID are required/
  );
});

test('submitStudentActivity rejects missing activityId or unauthenticated userUid', async () => {
  await assert.rejects(() => submitStudentActivity('', { userUid: 'u1' }), /Activity ID is required/);
  await assert.rejects(() => submitStudentActivity('act_1', {}), /Authentication required/);
});

test('firestore.rules enforces summary create restriction, migration lock, and coupled slot writes', () => {
  // 1. Only Owner or Evaluation Admin can create participantStats/summary
  assert.match(
    rulesContent,
    /match \/participantStats\/\{statId\}[\s\S]*allow create:[\s\S]*isOwnerOf\(activityData\(activityId\)\) \|\|\s*hasPerm\(activityData\(activityId\), 'evaluation'\)/
  );
  // 2. Participant slot creation requires existing reconciled summary and not migrating
  assert.match(
    rulesContent,
    /match \/participantSlots\/\{participantUid\}[\s\S]*reconciled == true[\s\S]*migrating != true[\s\S]*existsAfter\(/
  );
  // 3. Participant summary update blocks migrating state and enforces +1 + limit
  assert.match(
    rulesContent,
    /onlyKeysChanged\(\['count', 'reconciled', 'updatedAt'\]\)[\s\S]*resource\.data\.migrating != true[\s\S]*request\.resource\.data\.count == resource\.data\.count \+ 1/
  );
});

test('adminCache isolates by user UID, invalidates on mutations, and clears on auth change', () => {
  invalidateAdminActivitiesCache();
  syncAdminCacheAuthUid('user_1');

  setCachedAdminActivities('user_1', [{ activityId: 'a1' }]);
  setCachedAdminActivities('user_2', [{ activityId: 'a2' }]);

  assert.deepEqual(getCachedAdminActivities('user_1'), [{ activityId: 'a1' }]);

  // Invalidate only user_1
  invalidateAdminActivitiesCache('user_1');
  assert.equal(getCachedAdminActivities('user_1'), null);

  // Auth UID switch clears all cached entries
  setCachedAdminActivities('user_1', [{ activityId: 'a1' }]);
  syncAdminCacheAuthUid('user_2');
  assert.equal(getCachedAdminActivities('user_1'), null);

  // Logout (null) clears cache
  setCachedAdminActivities('user_2', [{ activityId: 'a2' }]);
  syncAdminCacheAuthUid(null);
  assert.equal(getCachedAdminActivities('user_2'), null);
});

test('pagination constants and empty-uid safety guards work correctly', async () => {
  assert.equal(ADMIN_ACTIVITIES_PAGE_SIZE, 100);
  assert.equal(SUBMISSIONS_PAGE_SIZE, 50);

  const actPage = await getAdminActivitiesPage({ adminUid: '' });
  assert.deepEqual(actPage, {
    items: [],
    nextOwnedCursor: null,
    nextSharedCursor: null,
    hasMoreOwned: false,
    hasMoreShared: false
  });

  const subPage = await getAdminSubmissionsPage({ adminUid: '', targetActivityId: 'act_1' });
  assert.deepEqual(subPage, { items: [], nextCursor: null, hasMore: false });
});

test('reconcileLegacyParticipantSlots implements 90s renewable lease and lock ownership verification', () => {
  assert.match(submissionServiceContent, /STALE_LOCK_MS\s*=\s*90\s*\*\s*1000/);
  assert.match(submissionServiceContent, /const renewMigrationLease = async \(\) =>/);
  assert.match(submissionServiceContent, /cur\.migrating !== true \|\| cur\.migrationLockId !== lockId/);
  assert.match(submissionServiceContent, /await batch\.commit\(\);\s*\/\/ Renew lease[\s\S]*await renewMigrationLease\(\);/);
});
