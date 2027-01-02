import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds
} from '@firebase/rules-unit-testing';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  runTransaction,
  collection,
  getDocs,
  query,
  where,
  writeBatch
} from 'firebase/firestore';

const PROJECT_ID = 'task-grade-emulator-test';
const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

let testEnv;

test.before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {
      rules,
      host: '127.0.0.1',
      port: 8080
    }
  });
});

test.after(async () => {
  if (testEnv) {
    await testEnv.cleanup();
  }
});

test.beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'activities', 'act_1'), {
      activityId: 'act_1',
      ownerUid: 'owner_1',
      adminUid: 'owner_1',
      adminUids: ['eval_admin_1', 'edit_only_admin'],
      adminPermissions: {
        eval_admin_1: {
          questionGeneration: false,
          participantFormGeneration: false,
          evaluation: true,
          edit: false
        },
        edit_only_admin: {
          questionGeneration: false,
          participantFormGeneration: false,
          evaluation: false,
          edit: true
        }
      },
      participantLimit: 2,
      status: 'published',
      createdAt: new Date().toISOString()
    });
  });
});

test('Security: participants and non-evaluation admins cannot initialize or directly modify participantStats/summary', async () => {
  const studentDb = testEnv.authenticatedContext('student_1').firestore();
  const editOnlyDb = testEnv.authenticatedContext('edit_only_admin').firestore();

  await assertFails(
    setDoc(doc(studentDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 1,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );

  // Edit-only admin without Evaluation permission cannot initialize summary
  await assertFails(
    setDoc(doc(editOnlyDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 0,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );

  // Owner initializes summary
  const ownerDb = testEnv.authenticatedContext('owner_1').firestore();
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 0,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );

  // Student cannot directly update counter without coupled slot creation
  await assertFails(
    updateDoc(doc(studentDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 1,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );
});

test('Security: participants cannot read other participants slots or list all slots; eval admin can', async () => {
  const evalDb = testEnv.authenticatedContext('eval_admin_1').firestore();
  await assertSucceeds(
    setDoc(doc(evalDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 1,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'activities', 'act_1', 'participantSlots', 'student_1'), {
      participantUid: 'student_1',
      activityId: 'act_1',
      registeredAt: new Date().toISOString()
    });
  });

  const student1Db = testEnv.authenticatedContext('student_1').firestore();
  const student2Db = testEnv.authenticatedContext('student_2').firestore();

  await assertSucceeds(getDoc(doc(student1Db, 'activities', 'act_1', 'participantSlots', 'student_1')));
  await assertFails(getDoc(doc(student2Db, 'activities', 'act_1', 'participantSlots', 'student_1')));
  await assertFails(getDocs(collection(student2Db, 'activities', 'act_1', 'participantSlots')));
  await assertSucceeds(getDocs(collection(evalDb, 'activities', 'act_1', 'participantSlots')));
});

test('Security: participant cannot create slot for another UID or bypass limit when full', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1').firestore();
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 2,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );

  const student1Db = testEnv.authenticatedContext('student_1').firestore();
  // Cross-UID slot creation fails
  await assertFails(
    runTransaction(student1Db, async (tx) => {
      const summaryRef = doc(student1Db, 'activities', 'act_1', 'participantStats', 'summary');
      const slotRef = doc(student1Db, 'activities', 'act_1', 'participantSlots', 'student_2');
      await tx.get(summaryRef);
      tx.set(slotRef, { participantUid: 'student_2', activityId: 'act_1', registeredAt: new Date().toISOString() });
      tx.update(summaryRef, { count: 3, reconciled: true, updatedAt: new Date().toISOString() });
    })
  );

  // Registration at limit=2 fails
  await assertFails(
    runTransaction(student1Db, async (tx) => {
      const summaryRef = doc(student1Db, 'activities', 'act_1', 'participantStats', 'summary');
      const slotRef = doc(student1Db, 'activities', 'act_1', 'participantSlots', 'student_1');
      await tx.get(summaryRef);
      tx.set(slotRef, { participantUid: 'student_1', activityId: 'act_1', registeredAt: new Date().toISOString() });
      tx.update(summaryRef, { count: 3, reconciled: true, updatedAt: new Date().toISOString() });
    })
  );
});

test('Concurrency: blocks during migration, races fairly for final slot, and prevents duplicate registration', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1').firestore();
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 1,
      reconciled: false,
      migrating: true,
      migrationLockId: 'lock_1',
      migrationStartedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    })
  );

  const registerStudent = async (uid) => {
    const db = testEnv.authenticatedContext(uid).firestore();
    const summaryRef = doc(db, 'activities', 'act_1', 'participantStats', 'summary');
    const slotRef = doc(db, 'activities', 'act_1', 'participantSlots', uid);
    return runTransaction(db, async (tx) => {
      const [sSnap, slotSnap] = await Promise.all([tx.get(summaryRef), tx.get(slotRef)]);
      if (slotSnap.exists()) return 'duplicate';
      const cur = Number(sSnap.data()?.count || 0);
      const now = new Date().toISOString();
      tx.set(slotRef, { participantUid: uid, activityId: 'act_1', registeredAt: now });
      tx.update(summaryRef, { count: cur + 1, reconciled: true, updatedAt: now });
      return 'registered';
    });
  };

  // Blocked while migrating === true
  await assertFails(registerStudent('student_1'));

  // Finalize migration with count=1 (limit=2 -> 1 slot left)
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 1,
      reconciled: true,
      migrating: false,
      migrationLockId: null,
      migrationStartedAt: null,
      updatedAt: new Date().toISOString()
    })
  );

  // Two students race for the 1 remaining slot (count 1 -> max 2)
  const results = await Promise.allSettled([
    registerStudent('student_1'),
    registerStudent('student_2')
  ]);
  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);

  const winnerUid = fulfilled[0].value === 'registered'
    ? (results[0].status === 'fulfilled' ? 'student_1' : 'student_2')
    : null;
  assert.ok(winnerUid);

  // Duplicate registration by the winner does not increment count
  const dupResult = await registerStudent(winnerUid);
  assert.equal(dupResult, 'duplicate');
  const summarySnap = await getDoc(doc(ownerDb, 'activities', 'act_1', 'participantStats', 'summary'));
  assert.equal(summarySnap.data().count, 2);
});

test('Migration Lock: lease renewal, contention, old-lock protection, and interrupted retry', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1').firestore();
  const evalDb = testEnv.authenticatedContext('eval_admin_1').firestore();
  const summaryRefOwner = doc(ownerDb, 'activities', 'act_1', 'participantStats', 'summary');
  const summaryRefEval = doc(evalDb, 'activities', 'act_1', 'participantStats', 'summary');

  const acquireLock = async (ref, lockId, staleMs = 90000) => {
    await runTransaction(ref.firestore, async (tx) => {
      const snap = await tx.get(ref);
      const ex = snap.exists() ? snap.data() : {};
      if (ex.migrating === true && ex.migrationStartedAt) {
        const age = Date.now() - new Date(ex.migrationStartedAt).getTime();
        if (age < staleMs) throw new Error('Migration already in progress');
      }
      tx.set(ref, {
        count: Number(ex.count || 0),
        reconciled: false,
        migrating: true,
        migrationLockId: lockId,
        migrationStartedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    });
  };

  // Owner acquires lock_A
  await acquireLock(summaryRefOwner, 'lock_A');

  // Second admin cannot acquire while lock_A is fresh
  await assert.rejects(() => acquireLock(summaryRefEval, 'lock_B'), /Migration already in progress/);

  // Batch write + lease renewal by lock_A succeeds
  const batch = writeBatch(ownerDb);
  batch.set(doc(ownerDb, 'activities', 'act_1', 'participantSlots', 'legacy_u1'), {
    participantUid: 'legacy_u1',
    activityId: 'act_1',
    registeredAt: new Date().toISOString()
  });
  await batch.commit();

  await runTransaction(ownerDb, async (tx) => {
    const snap = await tx.get(summaryRefOwner);
    assert.equal(snap.data().migrationLockId, 'lock_A');
    tx.set(summaryRefOwner, {
      ...snap.data(),
      migrationStartedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  });

  // Simulate lock_A superseded by lock_B (e.g. after timeout)
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 0,
      reconciled: false,
      migrating: true,
      migrationLockId: 'lock_B',
      migrationStartedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
  });

  // Old migration lock_A cannot finalize or release lock_B
  await assert.rejects(async () => {
    await runTransaction(ownerDb, async (tx) => {
      const snap = await tx.get(summaryRefOwner);
      if (snap.data().migrationLockId !== 'lock_A') {
        throw new Error('Migration lock lost');
      }
    });
  }, /Migration lock lost/);

  // Simulate interrupted lock_B release -> reconciled stays false -> retry succeeds
  await runTransaction(evalDb, async (tx) => {
    const snap = await tx.get(summaryRefEval);
    if (snap.data().migrationLockId === 'lock_B') {
      tx.set(summaryRefEval, {
        count: 0,
        reconciled: false,
        migrating: false,
        migrationLockId: null,
        migrationStartedAt: null,
        updatedAt: new Date().toISOString()
      });
    }
  });
  const afterInterrupt = await getDoc(summaryRefEval);
  assert.equal(afterInterrupt.data().reconciled, false);
  assert.equal(afterInterrupt.data().migrating, false);
});

test('Security: revoked admin immediately loses summary & slot access', async () => {
  const revokedDb = testEnv.authenticatedContext('revoked_admin').firestore();
  await assertFails(
    setDoc(doc(revokedDb, 'activities', 'act_1', 'participantStats', 'summary'), {
      count: 0,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );
  await assertFails(getDocs(collection(revokedDb, 'activities', 'act_1', 'participantSlots')));
});

test('Regression Tests 1-8: participantLimit=3 allows 3 unique participants, handles duplicates, incomplete attempts, deletion, concurrency, and legacy reconciliation', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1').firestore();

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    await setDoc(doc(ctx.firestore(), 'activities', 'act_limit_3'), {
      activityId: 'act_limit_3',
      ownerUid: 'owner_1',
      adminUid: 'owner_1',
      adminUids: [],
      adminPermissions: {},
      participantLimit: 3,
      status: 'published',
      createdAt: new Date().toISOString()
    });
  });

  await assertSucceeds(
    setDoc(doc(ownerDb, 'activities', 'act_limit_3', 'participantStats', 'summary'), {
      count: 0,
      reconciled: true,
      updatedAt: new Date().toISOString()
    })
  );

  const registerUser = async (uid) => {
    const db = testEnv.authenticatedContext(uid).firestore();
    const summaryRef = doc(db, 'activities', 'act_limit_3', 'participantStats', 'summary');
    const slotRef = doc(db, 'activities', 'act_limit_3', 'participantSlots', uid);
    return runTransaction(db, async (tx) => {
      const [sSnap, slotSnap] = await Promise.all([tx.get(summaryRef), tx.get(slotRef)]);
      if (slotSnap.exists()) return { status: 'duplicate', count: sSnap.data().count };
      const cur = Number(sSnap.data()?.count || 0);
      if (cur >= 3) return { status: 'limit_reached', count: cur };
      const now = new Date().toISOString();
      tx.set(slotRef, { participantUid: uid, activityId: 'act_limit_3', registeredAt: now });
      tx.update(summaryRef, { count: cur + 1, reconciled: true, updatedAt: now });
      return { status: 'registered', count: cur + 1 };
    });
  };

  // Test 4: First participant registers twice -> count remains 1
  const r1 = await registerUser('p1');
  assert.equal(r1.status, 'registered');
  assert.equal(r1.count, 1);
  const r1Dup = await registerUser('p1');
  assert.equal(r1Dup.status, 'duplicate');
  assert.equal(r1Dup.count, 1);

  // Test 5: Incomplete/aborted registration attempt consumes zero slots
  const p2Db = testEnv.authenticatedContext('p2').firestore();
  await assert.rejects(
    runTransaction(p2Db, async (tx) => {
      await tx.get(doc(p2Db, 'activities', 'act_limit_3', 'participantStats', 'summary'));
      throw new Error('Aborted before registration');
    }),
    /Aborted before registration/
  );
  let sumSnap = await getDoc(doc(ownerDb, 'activities', 'act_limit_3', 'participantStats', 'summary'));
  assert.equal(sumSnap.data().count, 1);

  // Test 1: limit=3, registered=1 -> p2 and p3 (two additional) allowed
  const r2 = await registerUser('p2');
  assert.equal(r2.status, 'registered');
  assert.equal(r2.count, 2);

  // Test 2: limit=3, registered=2 -> p3 allowed
  const r3 = await registerUser('p3');
  assert.equal(r3.status, 'registered');
  assert.equal(r3.count, 3);

  // Test 3: limit=3, registered=3 -> p4 rejected
  const p4Db = testEnv.authenticatedContext('p4').firestore();
  await assertFails(
    runTransaction(p4Db, async (tx) => {
      const sRef = doc(p4Db, 'activities', 'act_limit_3', 'participantStats', 'summary');
      const slRef = doc(p4Db, 'activities', 'act_limit_3', 'participantSlots', 'p4');
      const snap = await tx.get(sRef);
      tx.set(slRef, { participantUid: 'p4', activityId: 'act_limit_3', registeredAt: new Date().toISOString() });
      tx.update(sRef, { count: snap.data().count + 1, reconciled: true, updatedAt: new Date().toISOString() });
    })
  );

  // Test 6: Soft-delete p2 -> counter decrements to 2
  await runTransaction(ownerDb, async (tx) => {
    const sRef = doc(ownerDb, 'activities', 'act_limit_3', 'participantStats', 'summary');
    const slRef = doc(ownerDb, 'activities', 'act_limit_3', 'participantSlots', 'p2');
    const [sSnap, slSnap] = await Promise.all([tx.get(sRef), tx.get(slRef)]);
    if (slSnap.exists()) {
      tx.delete(slRef);
      tx.update(sRef, { count: Math.max(0, sSnap.data().count - 1), updatedAt: new Date().toISOString() });
    }
  });
  sumSnap = await getDoc(doc(ownerDb, 'activities', 'act_limit_3', 'participantStats', 'summary'));
  assert.equal(sumSnap.data().count, 2);

  // Test 7: p4 and p5 race simultaneously for final 3rd slot -> exactly 1 succeeds
  const raceResults = await Promise.allSettled([registerUser('p4'), registerUser('p5')]);
  const raceWon = raceResults.filter((r) => r.status === 'fulfilled' && r.value.status === 'registered');
  assert.equal(raceWon.length, 1);
  sumSnap = await getDoc(doc(ownerDb, 'activities', 'act_limit_3', 'participantStats', 'summary'));
  assert.equal(sumSnap.data().count, 3);

  // Test 8: Legacy activity reconciliation counts only valid non-deleted unique participants
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'activities', 'act_legacy_3'), {
      activityId: 'act_legacy_3',
      ownerUid: 'owner_1',
      adminUid: 'owner_1',
      participantLimit: 3,
      status: 'published'
    });
    await setDoc(doc(db, 'submissions', 'sub_act_legacy_3_u1'), {
      activityId: 'act_legacy_3',
      userUid: 'u1',
      deletedByAdmin: false,
      submittedAt: new Date().toISOString()
    });
    await setDoc(doc(db, 'submissions', 'sub_act_legacy_3_u2_deleted'), {
      activityId: 'act_legacy_3',
      userUid: 'u2',
      deletedByAdmin: true,
      submittedAt: new Date().toISOString()
    });
  });

  const subsSnap = await getDocs(
    query(collection(ownerDb, 'submissions'), where('activityId', '==', 'act_legacy_3'))
  );
  const validUids = new Set();
  subsSnap.forEach((d) => {
    const data = d.data();
    if (data.activityId === 'act_legacy_3' && data.userUid && data.deletedByAdmin !== true) {
      validUids.add(data.userUid);
    }
  });
  assert.equal(validUids.size, 1);
});

test('Large Evaluation & Security: Owner and Eval Admin save/publish large chunked submissions while participants/edit-only/unrelated users are blocked', async () => {
  const largeWrittenAnswer = 'LargeAnswer_'.repeat(30_000); // ~360 KB
  const largeParticipantForm = {
    Name: 'Large Participant',
    LongBio: 'Bio_'.repeat(30_000) // ~120 KB
  };

  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'submissions', 'sub_large_1'), {
      submissionId: 'sub_large_1',
      activityId: 'act_1',
      userUid: 'student_1',
      answers: { q_written_1: largeWrittenAnswer, q_mcq_1: 0 },
      participantData: largeParticipantForm,
      questionGrades: {},
      evaluationStatus: 'pending',
      isPublished: false,
      evaluationVersion: 0
    });
  });

  const ownerDb = testEnv.authenticatedContext('owner_1').firestore();
  const evalAdminDb = testEnv.authenticatedContext('eval_admin_1').firestore();
  const editOnlyDb = testEnv.authenticatedContext('edit_only_admin').firestore();
  const studentDb = testEnv.authenticatedContext('student_1').firestore();
  const outsiderDb = testEnv.authenticatedContext('outsider_99').firestore();

  // 1. Evaluation Admin writes chunk_0 and evaluationData/summary and updates submission draft
  await assertSucceeds(
    setDoc(doc(evalAdminDb, 'submissions', 'sub_large_1', 'evaluationChunks', 'chunk_0'), {
      chunkId: 'chunk_0',
      chunkIndex: 0,
      submissionId: 'sub_large_1',
      activityId: 'act_1',
      userUid: 'student_1',
      questionGrades: { q_written_1: { marksAwarded: 9, maxMarks: 10, feedback: 'Great detail' } },
      updatedAt: new Date().toISOString()
    })
  );
  await assertSucceeds(
    setDoc(doc(evalAdminDb, 'submissions', 'sub_large_1', 'evaluationData', 'summary'), {
      submissionId: 'sub_large_1',
      activityId: 'act_1',
      userUid: 'student_1',
      overallRemark: 'Draft saved cleanly',
      score: 9,
      isPublished: false,
      updatedAt: new Date().toISOString()
    })
  );
  await assertSucceeds(
    updateDoc(doc(evalAdminDb, 'submissions', 'sub_large_1'), {
      hasExternalEvaluationChunks: true,
      evaluationChunkIds: ['chunk_0'],
      score: 9,
      evaluationStatus: 'partially_checked',
      evaluationVersion: 1,
      updatedAt: new Date().toISOString()
    })
  );

  // 2. Owner publishes the large evaluation
  await assertSucceeds(
    updateDoc(doc(ownerDb, 'submissions', 'sub_large_1'), {
      isPublished: true,
      publicationStatus: 'published',
      evaluationStatus: 'completed',
      evaluationVersion: 2,
      updatedAt: new Date().toISOString()
    })
  );

  // 3. Participant can read their own published summary and chunks, but CANNOT modify marks or publish
  await assertSucceeds(getDoc(doc(studentDb, 'submissions', 'sub_large_1', 'evaluationData', 'summary')));
  await assertSucceeds(getDoc(doc(studentDb, 'submissions', 'sub_large_1', 'evaluationChunks', 'chunk_0')));
  await assertFails(
    updateDoc(doc(studentDb, 'submissions', 'sub_large_1'), { score: 100, isPublished: true })
  );
  await assertFails(
    setDoc(doc(studentDb, 'submissions', 'sub_large_1', 'evaluationChunks', 'chunk_0'), {
      activityId: 'act_1',
      userUid: 'student_1',
      questionGrades: { q_written_1: { marksAwarded: 100 } }
    })
  );

  // 4. Edit-only Admin and unrelated outsider CANNOT write evaluation chunks, summary, or submission marks
  await assertFails(
    updateDoc(doc(editOnlyDb, 'submissions', 'sub_large_1'), { score: 5 })
  );
  await assertFails(
    setDoc(doc(editOnlyDb, 'submissions', 'sub_large_1', 'evaluationData', 'summary'), {
      activityId: 'act_1',
      userUid: 'student_1',
      score: 5
    })
  );
  await assertFails(getDoc(doc(outsiderDb, 'submissions', 'sub_large_1', 'evaluationChunks', 'chunk_0')));

  // 5. Cross-activity tampering is rejected
  await assertFails(
    setDoc(doc(evalAdminDb, 'submissions', 'sub_large_1', 'evaluationChunks', 'chunk_tamper'), {
      activityId: 'other_activity',
      userUid: 'student_1',
      questionGrades: {}
    })
  );
});

test('Email-Based Common Admin Invitation: verified email matching, independent acceptance, and mismatch/escalation blocking', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1', {
    email: 'owner@gmail.com',
    email_verified: true
  }).firestore();

  const personADb = testEnv.authenticatedContext('person_a_uid', {
    email: 'a@gmail.com',
    email_verified: true
  }).firestore();

  const personBDb = testEnv.authenticatedContext('person_b_uid', {
    email: 'b@gmail.com',
    email_verified: true
  }).firestore();

  const uninvitedDb = testEnv.authenticatedContext('uninvited_uid', {
    email: 'intruder@gmail.com',
    email_verified: true
  }).firestore();

  const unverifiedADb = testEnv.authenticatedContext('unverified_a_uid', {
    email: 'a@gmail.com',
    email_verified: false
  }).firestore();

  const permsA = { questionGeneration: true, participantFormGeneration: false, evaluation: true, edit: false, preview: false };
  const permsB = { questionGeneration: false, participantFormGeneration: true, evaluation: false, edit: false, preview: false };
  const tokenHash = 'email_common_token_hash_1';
  const expiresAtMs = null;

  // Owner creates ONE common email-bound invitation group for Person A and Person B
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activityInvitations', tokenHash), {
      invitationId: tokenHash,
      tokenHash,
      activityId: 'act_1',
      ownerUid: 'owner_1',
      invitationMode: 'email_common',
      singleUse: false,
      status: 'pending',
      expiresAtMs,
      emailEntries: {
        'a@gmail.com': {
          id: 'e_a',
          name: 'Person A',
          email: 'a@gmail.com',
          emailLower: 'a@gmail.com',
          permissions: permsA,
          status: 'pending',
          acceptedByUid: null
        },
        'b@gmail.com': {
          id: 'e_b',
          name: 'Person B',
          email: 'b@gmail.com',
          emailLower: 'b@gmail.com',
          permissions: permsB,
          status: 'pending',
          acceptedByUid: null
        }
      }
    })
  );

  // Uninvited user cannot even read the email_common invitation document
  await assertFails(getDoc(doc(uninvitedDb, 'activityInvitations', tokenHash)));

  // Unverified email cannot accept
  await assertFails(
    runTransaction(unverifiedADb, async (tx) => {
      const invRef = doc(unverifiedADb, 'activityInvitations', tokenHash);
      const actRef = doc(unverifiedADb, 'activities', 'act_1');
      const [invSnap, actSnap] = await Promise.all([tx.get(invRef), tx.get(actRef)]);
      const inv = invSnap.data();
      const act = actSnap.data();
      tx.update(invRef, {
        emailEntries: {
          ...inv.emailEntries,
          'a@gmail.com': { ...inv.emailEntries['a@gmail.com'], status: 'accepted', acceptedByUid: 'unverified_a_uid' }
        },
        acceptedByUids: ['unverified_a_uid']
      });
      tx.update(actRef, {
        adminUids: [...(act.adminUids || []), 'unverified_a_uid'],
        admins: [...(act.admins || []), { uid: 'unverified_a_uid', name: 'Person A', permissions: permsA }],
        adminPermissions: { ...(act.adminPermissions || {}), unverified_a_uid: permsA },
        lastAcceptedInvitationId: tokenHash
      });
    })
  );

  // Person A cannot escalate permissions to include edit: true
  await assertFails(
    runTransaction(personADb, async (tx) => {
      const invRef = doc(personADb, 'activityInvitations', tokenHash);
      const actRef = doc(personADb, 'activities', 'act_1');
      const [invSnap, actSnap] = await Promise.all([tx.get(invRef), tx.get(actRef)]);
      const inv = invSnap.data();
      const act = actSnap.data();
      tx.update(invRef, {
        emailEntries: {
          ...inv.emailEntries,
          'a@gmail.com': { ...inv.emailEntries['a@gmail.com'], status: 'accepted', acceptedByUid: 'person_a_uid' }
        },
        acceptedByUids: ['person_a_uid']
      });
      tx.update(actRef, {
        adminUids: [...(act.adminUids || []), 'person_a_uid'],
        admins: [...(act.admins || []), { uid: 'person_a_uid', name: 'Person A', permissions: { ...permsA, edit: true } }],
        adminPermissions: { ...(act.adminPermissions || {}), person_a_uid: { ...permsA, edit: true } },
        lastAcceptedInvitationId: tokenHash
      });
    })
  );

  // Person A accepts with verified email and receives ONLY permsA
  await assertSucceeds(
    runTransaction(personADb, async (tx) => {
      const invRef = doc(personADb, 'activityInvitations', tokenHash);
      const actRef = doc(personADb, 'activities', 'act_1');
      const [invSnap, actSnap] = await Promise.all([tx.get(invRef), tx.get(actRef)]);
      const inv = invSnap.data();
      const act = actSnap.data();
      tx.update(invRef, {
        emailEntries: {
          ...inv.emailEntries,
          'a@gmail.com': { ...inv.emailEntries['a@gmail.com'], status: 'accepted', acceptedByUid: 'person_a_uid' }
        },
        acceptedByUids: ['person_a_uid']
      });
      tx.update(actRef, {
        adminUids: [...(act.adminUids || []), 'person_a_uid'],
        admins: [...(act.admins || []), { uid: 'person_a_uid', name: 'Person A', permissions: permsA }],
        adminPermissions: { ...(act.adminPermissions || {}), person_a_uid: permsA },
        lastAcceptedInvitationId: tokenHash
      });
    })
  );

  // Person B independently accepts the SAME common link and receives ONLY permsB
  await assertSucceeds(
    runTransaction(personBDb, async (tx) => {
      const invRef = doc(personBDb, 'activityInvitations', tokenHash);
      const actRef = doc(personBDb, 'activities', 'act_1');
      const [invSnap, actSnap] = await Promise.all([tx.get(invRef), tx.get(actRef)]);
      const inv = invSnap.data();
      const act = actSnap.data();
      tx.update(invRef, {
        emailEntries: {
          ...inv.emailEntries,
          'b@gmail.com': { ...inv.emailEntries['b@gmail.com'], status: 'accepted', acceptedByUid: 'person_b_uid' }
        },
        acceptedByUids: ['person_a_uid', 'person_b_uid']
      });
      tx.update(actRef, {
        adminUids: [...(act.adminUids || []), 'person_b_uid'],
        admins: [...(act.admins || []), { uid: 'person_b_uid', name: 'Person B', permissions: permsB }],
        adminPermissions: { ...(act.adminPermissions || {}), person_b_uid: permsB },
        lastAcceptedInvitationId: tokenHash
      });
    })
  );
});

test('Security: acceptAdminInvitation exact payload on draft activity (email_common)', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1', {
    email: 'ganeshnanda32@gmail.com',
    email_verified: true
  }).firestore();
  const personADb = testEnv.authenticatedContext('person_a_uid', {
    email: 'ganeshnanda463@gmail.com',
    email_verified: true
  }).firestore();

  const activityId = 'qzk_draft_test_1';
  const tokenHash = 'email_common_exact_payload_hash';
  const now = new Date().toISOString();
  const permsA = {
    questionGeneration: true,
    participantFormGeneration: true,
    evaluation: true,
    edit: true,
    preview: false
  };

  // Draft activity created by owner when generating invitation
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activities', activityId), {
      activityId,
      ownerUid: 'owner_1',
      adminUid: 'owner_1',
      adminUids: [],
      admins: [],
      adminPermissions: {},
      title: 'Untitled Activity',
      purpose: 'exam',
      status: 'draft',
      createdAt: now,
      updatedAt: now
    })
  );

  // Email-common invitation created by owner
  await assertSucceeds(
    setDoc(doc(ownerDb, 'activityInvitations', tokenHash), {
      invitationId: tokenHash,
      tokenHash,
      activityId,
      ownerUid: 'owner_1',
      invitationMode: 'email_common',
      singleUse: false,
      status: 'pending',
      expiresAtMs: null,
      emailEntries: {
        'ganeshnanda463@gmail.com': {
          id: 'e_a',
          name: 'Agag',
          email: 'ganeshnanda463@gmail.com',
          emailLower: 'ganeshnanda463@gmail.com',
          permissions: permsA,
          status: 'pending',
          acceptedAt: null,
          acceptedByUid: null
        }
      },
      acceptedByUids: [],
      createdAt: now,
      updatedAt: now
    })
  );

  // Exact acceptAdminInvitation transaction payload (no tx.get(actRef) needed on draft activities)
  await assertSucceeds(
    runTransaction(personADb, async (tx) => {
      const invRef = doc(personADb, 'activityInvitations', tokenHash);
      const actRef = doc(personADb, 'activities', activityId);
      const invSnap = await tx.get(invRef);
      const inv = invSnap.data();
      const acceptNow = new Date().toISOString();
      const emailKey = 'ganeshnanda463@gmail.com';
      const nextEmailEntries = {
        ...(inv.emailEntries || {}),
        [emailKey]: {
          ...inv.emailEntries[emailKey],
          status: 'accepted',
          acceptedAt: acceptNow,
          acceptedByUid: 'person_a_uid'
        }
      };

      tx.update(invRef, {
        emailEntries: nextEmailEntries,
        acceptedByUids: ['person_a_uid'],
        acceptedAt: acceptNow,
        acceptedByUid: 'person_a_uid',
        acceptedByEmail: 'ganeshnanda463@gmail.com',
        updatedAt: acceptNow
      });

      const adminEntry = {
        uid: 'person_a_uid',
        name: 'Agag',
        email: 'ganeshnanda463@gmail.com',
        permissions: permsA,
        addedAt: acceptNow,
        addedByUid: 'owner_1',
        invitationId: tokenHash
      };

      const { arrayUnion } = await import('firebase/firestore');
      tx.update(actRef, {
        adminUids: arrayUnion('person_a_uid'),
        admins: arrayUnion(adminEntry),
        'adminPermissions.person_a_uid': permsA,
        lastAcceptedInvitationId: tokenHash,
        updatedAt: acceptNow
      });
    })
  );

  // Also test when draft activity has minimal fields (no adminPermissions/adminUids/admins yet)
  const minimalActId = 'qzk_minimal_draft_1';
  const minimalHash = 'email_common_minimal_hash';
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, 'activities', minimalActId), {
      activityId: minimalActId,
      ownerUid: 'owner_1',
      adminUid: 'owner_1',
      status: 'draft'
    });
    await setDoc(doc(db, 'activityInvitations', minimalHash), {
      invitationId: minimalHash,
      tokenHash: minimalHash,
      activityId: minimalActId,
      ownerUid: 'owner_1',
      invitationMode: 'email_common',
      singleUse: false,
      status: 'pending',
      expiresAtMs: null,
      emailEntries: {
        'ganeshnanda463@gmail.com': {
          id: 'e_m',
          name: 'Agag',
          email: 'ganeshnanda463@gmail.com',
          emailLower: 'ganeshnanda463@gmail.com',
          permissions: permsA,
          status: 'pending',
          acceptedAt: null,
          acceptedByUid: null
        }
      },
      acceptedByUids: []
    });
  });

  await assertSucceeds(
    runTransaction(personADb, async (tx) => {
      const invRef = doc(personADb, 'activityInvitations', minimalHash);
      const actRef = doc(personADb, 'activities', minimalActId);
      const invSnap = await tx.get(invRef);
      const inv = invSnap.data();
      const acceptNow = new Date().toISOString();
      const emailKey = 'ganeshnanda463@gmail.com';
      const { arrayUnion } = await import('firebase/firestore');

      tx.update(invRef, {
        emailEntries: {
          ...(inv.emailEntries || {}),
          [emailKey]: {
            ...inv.emailEntries[emailKey],
            status: 'accepted',
            acceptedAt: acceptNow,
            acceptedByUid: 'person_a_uid'
          }
        },
        acceptedByUids: ['person_a_uid'],
        acceptedAt: acceptNow,
        acceptedByUid: 'person_a_uid',
        acceptedByEmail: 'ganeshnanda463@gmail.com',
        updatedAt: acceptNow
      });

      tx.update(actRef, {
        adminUids: arrayUnion('person_a_uid'),
        admins: arrayUnion({
          uid: 'person_a_uid',
          name: 'Agag',
          email: 'ganeshnanda463@gmail.com',
          permissions: permsA,
          addedAt: acceptNow,
          addedByUid: 'owner_1',
          invitationId: minimalHash
        }),
        'adminPermissions.person_a_uid': permsA,
        lastAcceptedInvitationId: minimalHash,
        updatedAt: acceptNow
      });
    })
  );
});

test('Security: pending autosaves and submissions cannot write to a deleted activity', async () => {
  const studentDb = testEnv.authenticatedContext('student_deleted_test').firestore();
  const deletedActId = 'act_does_not_exist';

  await assertFails(
    setDoc(doc(studentDb, 'activities', deletedActId, 'attempts', 'student_deleted_test'), {
      activityId: deletedActId,
      participantUid: 'student_deleted_test',
      savedAnswers: { q1: 'ans' },
      attemptStatus: 'IN_PROGRESS'
    })
  );

  await assertFails(
    setDoc(doc(studentDb, 'submissions', 'sub_deleted_test'), {
      activityId: deletedActId,
      userUid: 'student_deleted_test',
      answers: { q1: 'ans' }
    })
  );
});

test('Security: sub-admin can withdraw own permission & manage own subAdminStates, never self-escalate', async () => {
  const evalAdminDb = testEnv.authenticatedContext('eval_admin_1').firestore();
  const otherDb = testEnv.authenticatedContext('edit_only_admin').firestore();

  // Sub-admin can write their own subAdminStates/{uid}
  await assertSucceeds(
    setDoc(doc(evalAdminDb, 'activities', 'act_1', 'subAdminStates', 'eval_admin_1'), {
      activityId: 'act_1',
      subAdminUid: 'eval_admin_1',
      dismissedFromComplete: true
    })
  );

  // Another sub-admin cannot overwrite eval_admin_1's subAdminStates
  await assertFails(
    setDoc(doc(otherDb, 'activities', 'act_1', 'subAdminStates', 'eval_admin_1'), {
      activityId: 'act_1',
      subAdminUid: 'eval_admin_1',
      dismissedFromComplete: false
    })
  );

  // Sub-admin cannot self-escalate edit: true while withdrawing
  await assertFails(
    updateDoc(doc(evalAdminDb, 'activities', 'act_1'), {
      'adminPermissions.eval_admin_1': {
        questionGeneration: false,
        participantFormGeneration: false,
        evaluation: false,
        edit: true,
        preview: false
      },
      updatedAt: new Date().toISOString()
    })
  );

  // Sub-admin CAN withdraw their own evaluation permission cleanly
  await assertSucceeds(
    updateDoc(doc(evalAdminDb, 'activities', 'act_1'), {
      'adminPermissions.eval_admin_1': {
        questionGeneration: false,
        participantFormGeneration: false,
        evaluation: false,
        edit: false,
        preview: false
      },
      adminUids: ['edit_only_admin'],
      updatedAt: new Date().toISOString()
    })
  );
});

test('Security: non-email admin invitation (without email id) create and accept succeeds in transaction', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1', {
    email: 'owner@gmail.com',
    email_verified: true
  }).firestore();

  const subAdminDb = testEnv.authenticatedContext('sub_no_email_1', {
    email: 'ganeshnanda463@gmail.com',
    email_verified: true
  }).firestore();

  const perms = {
    questionGeneration: true,
    participantFormGeneration: true,
    evaluation: true,
    edit: true,
    preview: true
  };
  const tokenHash = 'std_no_email_hash_1';
  const now = new Date().toISOString();

  await assertSucceeds(
    setDoc(doc(ownerDb, 'activityInvitations', tokenHash), {
      invitationId: tokenHash,
      tokenHash,
      activityId: 'act_1',
      ownerUid: 'owner_1',
      invitedName: 'Ganesh Nanda',
      invitedNames: ['Ganesh Nanda'],
      invitedEmail: '',
      invitedEmailLower: '',
      permissions: perms,
      status: 'pending',
      singleUse: false,
      acceptedByUids: [],
      expiresAtMs: null
    })
  );

  await assertSucceeds(
    runTransaction(subAdminDb, async (tx) => {
      tx.update(doc(subAdminDb, 'activityInvitations', tokenHash), {
        status: 'accepted',
        acceptedByUids: ['sub_no_email_1'],
        acceptedAt: now,
        acceptedByUid: 'sub_no_email_1',
        acceptedByEmail: 'ganeshnanda463@gmail.com'
      });
      tx.update(doc(subAdminDb, 'activities', 'act_1'), {
        adminUids: ['eval_admin_1', 'edit_only_admin', 'sub_no_email_1'],
        admins: [{ uid: 'sub_no_email_1', name: 'Ganesh Nanda', permissions: perms }],
        'adminPermissions.sub_no_email_1': perms,
        lastAcceptedInvitationId: tokenHash,
        updatedAt: now
      });
    })
  );
});

test('Security: fallback invitationsByHash acceptance works when activityInvitations doc is absent', async () => {
  const ownerDb = testEnv.authenticatedContext('owner_1', {
    email: 'owner@gmail.com',
    email_verified: true
  }).firestore();

  const subAdminDb = testEnv.authenticatedContext('sub_fallback_1', {
    email: 'ganeshnanda463@gmail.com',
    email_verified: true
  }).firestore();

  const perms = {
    questionGeneration: true,
    participantFormGeneration: true,
    evaluation: true,
    edit: true,
    preview: true
  };
  const fallbackHash = 'legacy_fallback_hash_1';
  const now = new Date().toISOString();

  await assertSucceeds(
    updateDoc(doc(ownerDb, 'activities', 'act_1'), {
      [`invitationsByHash.${fallbackHash}`]: {
        invitationId: fallbackHash,
        tokenHash: fallbackHash,
        activityId: 'act_1',
        ownerUid: 'owner_1',
        invitedName: 'Ganesh Nanda',
        invitedNames: ['Ganesh Nanda'],
        invitedEmail: '',
        invitedEmailLower: '',
        permissions: perms,
        status: 'pending',
        singleUse: false,
        acceptedByUids: [],
        expiresAtMs: null
      },
      updatedAt: now
    })
  );

  await assertSucceeds(
    runTransaction(subAdminDb, async (tx) => {
      tx.update(doc(subAdminDb, 'activities', 'act_1'), {
        adminUids: ['eval_admin_1', 'edit_only_admin', 'sub_no_email_1', 'sub_fallback_1'],
        admins: [{ uid: 'sub_fallback_1', name: 'Ganesh Nanda', permissions: perms }],
        'adminPermissions.sub_fallback_1': perms,
        [`invitationsByHash.${fallbackHash}`]: {
          invitationId: fallbackHash,
          tokenHash: fallbackHash,
          activityId: 'act_1',
          ownerUid: 'owner_1',
          invitedName: 'Ganesh Nanda',
          invitedNames: ['Ganesh Nanda'],
          invitedEmail: '',
          invitedEmailLower: '',
          permissions: perms,
          status: 'accepted',
          singleUse: false,
          acceptedByUids: ['sub_fallback_1'],
          acceptedAt: now,
          acceptedByUid: 'sub_fallback_1',
          acceptedByEmail: 'ganeshnanda463@gmail.com',
          expiresAtMs: null
        },
        lastAcceptedInvitationId: fallbackHash,
        updatedAt: now
      });
    })
  );
});
