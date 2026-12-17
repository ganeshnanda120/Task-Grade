import {
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  collection,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  getDocs,
  getCountFromServer,
  onSnapshot,
  documentId
} from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';
import { auth, db } from '../firebase.js';
import { generateActivityId } from './activityService.js';
import {
  hasActivityPermission,
  isActivityOwner,
  isAuthorizedActivityAdmin,
  ACTIVITY_PERMISSIONS
} from './activityPermissionService.js';
import { sortNewestFirst } from '../utils/timeUtils.js';
import {
  syncAdminCacheAuthUid,
  getCachedAdminActivities,
  setCachedAdminActivities,
  getInFlightAdminActivities,
  setInFlightAdminActivities,
  deleteInFlightAdminActivities,
  invalidateAdminActivitiesCache
} from './adminCache.js';

export { invalidateAdminActivitiesCache };

/**
 * Computes activity status based on current time and start/end dates
 * @param {object} activity 
 * @returns {string} 'Draft' | 'Scheduled' | 'Active' | 'Completed' | 'Expired'
 */
export const computeActivityStatus = (activity) => {
  if (!activity) return 'Draft';
  if (activity.status === 'draft') return 'Draft';

  const now = new Date();
  const start = activity.startTime ? new Date(activity.startTime) : null;
  const end = activity.endTime ? new Date(activity.endTime) : null;

  if (start && now < start) {
    return 'Scheduled';
  }

  if (end && now > end) {
    return 'Expired';
  }

  if (start && end && now >= start && now <= end) {
    return 'Active';
  }

  return activity.status === 'published' ? 'Active' : 'Completed';
};

/**
 * Loads locally cached activities where userUid is Owner or active Additional Admin.
 */
const loadLocalAuthorizedActivities = (userUid) => {
  const map = new Map();
  const localKeys = Object.keys(localStorage).filter((k) => k.startsWith('quizora_activity_'));
  localKeys.forEach((key) => {
    try {
      const item = JSON.parse(localStorage.getItem(key) || '{}');
      if (item.activityId && isAuthorizedActivityAdmin(item, userUid)) {
        map.set(item.activityId, {
          ...item,
          computedStatus: computeActivityStatus(item)
        });
      }
    } catch {
      // Ignore parse error
    }
  });
  return map;
};

export const ADMIN_ACTIVITIES_PAGE_SIZE = 100;
export const SUBMISSIONS_PAGE_SIZE = 50;

try {
  if (auth && typeof onAuthStateChanged === 'function') {
    onAuthStateChanged(auth, (currentUser) => {
      syncAdminCacheAuthUid(currentUser?.uid || null);
    });
  }
} catch {
  // Ignore in non-browser/test environments
}

const runPagedActivityQuery = async ({ field, op, value, pageSize, cursor }) => {
  const constraints = [
    where(field, op, value),
    orderBy('createdAt', 'desc'),
    orderBy(documentId(), 'desc'),
    ...(cursor ? [startAfter(cursor)] : []),
    limit(pageSize + 1)
  ];
  try {
    return await getDocs(query(collection(db, 'activities'), ...constraints));
  } catch (indexErr) {
    if (indexErr?.code === 'failed-precondition') {
      const fallbackConstraints = [
        where(field, op, value),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(pageSize + 1)
      ];
      return await getDocs(query(collection(db, 'activities'), ...fallbackConstraints));
    }
    throw indexErr;
  }
};

/**
 * Cursor-paginated admin activities fetcher using startAfter().
 */
export const getAdminActivitiesPage = async ({
  adminUid,
  pageSize = ADMIN_ACTIVITIES_PAGE_SIZE,
  ownedCursor = null,
  sharedCursor = null,
  fetchOwned = true,
  fetchShared = true
}) => {
  if (!adminUid) {
    return { items: [], nextOwnedCursor: null, nextSharedCursor: null, hasMoreOwned: false, hasMoreShared: false };
  }

  const [ownedSnap, sharedSnap] = await Promise.all([
    fetchOwned
      ? runPagedActivityQuery({ field: 'adminUid', op: '==', value: adminUid, pageSize, cursor: ownedCursor })
      : Promise.resolve({ docs: [] }),
    fetchShared
      ? runPagedActivityQuery({ field: 'adminUids', op: 'array-contains', value: adminUid, pageSize, cursor: sharedCursor })
      : Promise.resolve({ docs: [] })
  ]);

  const ownedDocs = ownedSnap.docs || [];
  const sharedDocs = sharedSnap.docs || [];
  const hasMoreOwned = ownedDocs.length > pageSize;
  const hasMoreShared = sharedDocs.length > pageSize;
  const slicedOwned = hasMoreOwned ? ownedDocs.slice(0, pageSize) : ownedDocs;
  const slicedShared = hasMoreShared ? sharedDocs.slice(0, pageSize) : sharedDocs;

  const pageMap = new Map();
  const processDocs = (docs) => {
    docs.forEach((docSnap) => {
      const data = docSnap.data();
      const id = docSnap.id;
      const mergedItem = {
        ...data,
        activityId: id,
        computedStatus: computeActivityStatus(data)
      };
      if (isAuthorizedActivityAdmin(mergedItem, adminUid)) {
        pageMap.set(id, mergedItem);
      }
    });
  };

  processDocs(slicedOwned);
  processDocs(slicedShared);

  return {
    items: Array.from(pageMap.values()),
    nextOwnedCursor: slicedOwned.length > 0 ? slicedOwned[slicedOwned.length - 1] : null,
    nextSharedCursor: slicedShared.length > 0 ? slicedShared[slicedShared.length - 1] : null,
    hasMoreOwned,
    hasMoreShared
  };
};

/**
 * Fetch all activities where current user is Owner OR Additional Admin from Firestore or local cache.
 * Paginates via startAfter() so admins with >100 activities never lose access to older activities,
 * and uses short-TTL user-isolated caching + in-flight request deduplication.
 * @param {string} adminUid 
 * @returns {Promise<Array>}
 */
export const getAdminActivities = async (adminUid) => {
  if (!adminUid) return [];

  const cachedData = getCachedAdminActivities(adminUid);
  if (cachedData) {
    return cachedData;
  }

  const existingInFlight = getInFlightAdminActivities(adminUid);
  if (existingInFlight) {
    return existingInFlight;
  }

  const fetchPromise = (async () => {
    const activityMap = loadLocalAuthorizedActivities(adminUid);
    let hadRemoteError = false;

    try {
      const remoteIds = new Set();
      let ownedCursor = null;
      let sharedCursor = null;
      let fetchOwned = true;
      let fetchShared = true;

      while (fetchOwned || fetchShared) {
        const page = await getAdminActivitiesPage({
          adminUid,
          pageSize: ADMIN_ACTIVITIES_PAGE_SIZE,
          ownedCursor,
          sharedCursor,
          fetchOwned,
          fetchShared
        });

        page.items.forEach((mergedItem) => {
          remoteIds.add(mergedItem.activityId);
          activityMap.set(mergedItem.activityId, mergedItem);
          try {
            localStorage.setItem(`quizora_activity_${mergedItem.activityId}`, JSON.stringify(mergedItem));
          } catch {
            // Ignore quota
          }
        });

        const nextOwned = page.nextOwnedCursor;
        const nextShared = page.nextSharedCursor;
        fetchOwned =
          page.hasMoreOwned &&
          Boolean(nextOwned) &&
          nextOwned?.id !== ownedCursor?.id;
        fetchShared =
          page.hasMoreShared &&
          Boolean(nextShared) &&
          nextShared?.id !== sharedCursor?.id;
        ownedCursor = nextOwned;
        sharedCursor = nextShared;
      }

      // Legacy timestamp compatibility: if any owned/shared activities lack createdAt,
      // sweep via documentId() pagination so historical records are never silently excluded.
      try {
        const [ownedCountSnap, sharedCountSnap] = await Promise.all([
          getCountFromServer(query(collection(db, 'activities'), where('adminUid', '==', adminUid))),
          getCountFromServer(query(collection(db, 'activities'), where('adminUids', 'array-contains', adminUid)))
        ]);
        const expectedOwned = Number(ownedCountSnap.data()?.count || 0);
        const expectedShared = Number(sharedCountSnap.data()?.count || 0);
        const actualOwned = Array.from(activityMap.values()).filter((a) => a.adminUid === adminUid).length;
        const actualShared = Array.from(activityMap.values()).filter(
          (a) => Array.isArray(a.adminUids) && a.adminUids.includes(adminUid)
        ).length;

        const sweepMissingByDocId = async (field, op) => {
          let sweepCursor = null;
          let sweepMore = true;
          while (sweepMore) {
            const sweepSnap = await getDocs(
              query(
                collection(db, 'activities'),
                where(field, op, adminUid),
                orderBy(documentId()),
                ...(sweepCursor ? [startAfter(sweepCursor)] : []),
                limit(ADMIN_ACTIVITIES_PAGE_SIZE + 1)
              )
            );
            const sDocs = sweepSnap.docs || [];
            const hasMoreSweep = sDocs.length > ADMIN_ACTIVITIES_PAGE_SIZE;
            const slice = hasMoreSweep ? sDocs.slice(0, ADMIN_ACTIVITIES_PAGE_SIZE) : sDocs;
            slice.forEach((docSnap) => {
              const data = docSnap.data();
              const item = { ...data, activityId: docSnap.id, computedStatus: computeActivityStatus(data) };
              if (isAuthorizedActivityAdmin(item, adminUid)) {
                remoteIds.add(docSnap.id);
                activityMap.set(docSnap.id, item);
              }
            });
            const nextCursor = slice.length > 0 ? slice[slice.length - 1] : null;
            sweepMore = hasMoreSweep && Boolean(nextCursor) && nextCursor?.id !== sweepCursor?.id;
            sweepCursor = nextCursor;
          }
        };

        if (expectedOwned > actualOwned) {
          await sweepMissingByDocId('adminUid', '==');
        }
        if (expectedShared > actualShared) {
          await sweepMissingByDocId('adminUids', 'array-contains');
        }
      } catch {
        // Ignore if count aggregation is unavailable
      }

      // Prune stale local shared activities if remote Firestore confirms user was revoked
      Array.from(activityMap.keys()).forEach((id) => {
        const cached = activityMap.get(id);
        if (cached && !isActivityOwner(cached, adminUid) && !remoteIds.has(id)) {
          activityMap.delete(id);
        }
      });
    } catch (err) {
      hadRemoteError = true;
      console.warn("Firestore getAdminActivities notice:", err.message);
    }

    const sorted = sortNewestFirst(Array.from(activityMap.values()));
    if (!hadRemoteError) {
      setCachedAdminActivities(adminUid, sorted);
    }
    return sorted;
  })();

  setInFlightAdminActivities(adminUid, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    deleteInFlightAdminActivities(adminUid);
  }
};

/**
 * Real-time subscription to activities where the user is Owner OR active Additional Admin.
 * Permission updates and revocations reflect immediately.
 * @param {string} adminUid 
 * @param {function(Array): void} callback 
 * @returns {function(): void} unsubscribe
 */
export const subscribeAdminActivities = (adminUid, callback) => {
  if (!adminUid) return () => {};

  const ownedMap = new Map();
  const sharedMap = new Map();
  let ownedInitialized = false;
  let sharedInitialized = false;

  const emitMerged = () => {
    const combined = new Map();

    // Seed from localStorage only before initial remote snapshots arrive
    if (!ownedInitialized && !sharedInitialized) {
      const localMap = loadLocalAuthorizedActivities(adminUid);
      localMap.forEach((v, k) => combined.set(k, v));
    }

    ownedMap.forEach((v, k) => {
      if (isAuthorizedActivityAdmin(v, adminUid)) {
        combined.set(k, v);
      }
    });

    sharedMap.forEach((v, k) => {
      if (isAuthorizedActivityAdmin(v, adminUid)) {
        combined.set(k, v);
      }
    });

    callback(sortNewestFirst(Array.from(combined.values())));
  };

  try {
    const ownedQ = query(collection(db, 'activities'), where('adminUid', '==', adminUid));
    const sharedQ = query(collection(db, 'activities'), where('adminUids', 'array-contains', adminUid));

    const unsubOwned = onSnapshot(
      ownedQ,
      (snapshot) => {
        ownedInitialized = true;
        ownedMap.clear();
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          const id = docSnap.id;
          const item = { ...data, activityId: id, computedStatus: computeActivityStatus(data) };
          ownedMap.set(id, item);
          try {
            localStorage.setItem(`quizora_activity_${id}`, JSON.stringify(item));
          } catch {
            // Ignore
          }
        });
        emitMerged();
      },
      (err) => {
        console.warn("Firestore subscribeAdminActivities (owned) notice:", err.message);
      }
    );

    const unsubShared = onSnapshot(
      sharedQ,
      (snapshot) => {
        sharedInitialized = true;
        sharedMap.clear();
        snapshot.forEach((docSnap) => {
          const data = docSnap.data();
          const id = docSnap.id;
          const item = { ...data, activityId: id, computedStatus: computeActivityStatus(data) };
          if (isAuthorizedActivityAdmin(item, adminUid)) {
            sharedMap.set(id, item);
            try {
              localStorage.setItem(`quizora_activity_${id}`, JSON.stringify(item));
            } catch {
              // Ignore
            }
          }
        });
        emitMerged();
      },
      (err) => {
        console.warn("Firestore subscribeAdminActivities (shared) notice:", err.message);
      }
    );

    return () => {
      unsubOwned();
      unsubShared();
    };
  } catch (err) {
    console.warn("Firestore subscribeAdminActivities setup error:", err.message);
    return () => {};
  }
};

/**
 * Security-checked Activity Deletion (Primary Admin / Owner ONLY)
 * @param {string} activityId 
 * @param {string} adminUid 
 */
export const deleteAdminActivity = async (activityId, adminUid) => {
  if (!activityId || !adminUid) return;

  const docRef = doc(db, 'activities', activityId);
  const snap = await getDoc(docRef);
  if (snap.exists()) {
    const data = snap.data();
    if (!isActivityOwner(data, adminUid)) {
      throw new Error("Unauthorized: Only the Primary Admin / Owner can delete this activity.");
    }
    await deleteDoc(docRef);
  } else {
    // Check local cache before deleting locally
    try {
      const cached = JSON.parse(localStorage.getItem(`quizora_activity_${activityId}`) || '{}');
      if (cached?.activityId && !isActivityOwner(cached, adminUid)) {
        throw new Error("Unauthorized: Only the Primary Admin / Owner can delete this activity.");
      }
    } catch (e) {
      if (e.message?.startsWith('Unauthorized:')) throw e;
    }
  }

  localStorage.removeItem(`quizora_activity_${activityId}`);
  invalidateAdminActivitiesCache(adminUid);
};

/**
 * Clones an existing activity into a new draft with fresh activityId (Primary Admin / Owner ONLY)
 * @param {object} sourceActivity 
 * @param {string} adminUid 
 * @returns {Promise<object>} Duplicated activity payload
 */
export const duplicateAdminActivity = async (sourceActivity, adminUid) => {
  if (!sourceActivity || !adminUid) throw new Error("Invalid parameters");
  if (!isActivityOwner(sourceActivity, adminUid)) {
    throw new Error("Unauthorized: Only the Primary Admin / Owner can duplicate this activity.");
  }

  const newId = generateActivityId();
  const now = new Date().toISOString();

  // Do not carry over previous activity's additional admins to duplicated draft
  const clonedPayload = {
    ...sourceActivity,
    activityId: newId,
    ownerUid: adminUid,
    adminUid,
    adminUids: [],
    admins: [],
    adminPermissions: {},
    title: `${sourceActivity.title || 'Activity'} (Copy)`,
    createdAt: now,
    updatedAt: now,
    status: 'draft',
    shareUrl: `${window.location.origin}/activity/${newId}`
  };

  try {
    localStorage.setItem(`quizora_activity_${newId}`, JSON.stringify(clonedPayload));
  } catch {
    // Ignore cache error
  }

  try {
    const docRef = doc(db, 'activities', newId);
    await setDoc(docRef, clonedPayload);
  } catch (err) {
    console.warn("Firestore duplicateAdminActivity notice:", err.message);
  }

  invalidateAdminActivitiesCache(adminUid);
  return clonedPayload;
};

/**
 * Fetch student submissions strictly for activities where the user is Owner OR holds Evaluation permission.
 * @param {string} adminUid 
 * @param {string|null} [targetActivityId]
 * @returns {Promise<Array>}
 */
export const getAdminSubmissions = async (adminUid, targetActivityId = null) => {
  if (!adminUid) return [];

  // 1. Resolve authorized activities where user has Evaluation permission (or is Owner)
  const activities = await getAdminActivities(adminUid);
  const evaluationAuthorizedIds = new Set();

  activities.forEach((act) => {
    if (hasActivityPermission(act, adminUid, ACTIVITY_PERMISSIONS.EVALUATION)) {
      evaluationAuthorizedIds.add(act.activityId);
    }
  });

  if (targetActivityId && targetActivityId !== 'all') {
    if (!evaluationAuthorizedIds.has(targetActivityId)) {
      // Double-check directly against Firestore in case activity was just shared
      try {
        const snap = await getDoc(doc(db, 'activities', targetActivityId));
        if (snap.exists()) {
          const act = { activityId: targetActivityId, ...snap.data() };
          if (!hasActivityPermission(act, adminUid, ACTIVITY_PERMISSIONS.EVALUATION)) {
            throw new Error('Unauthorized: Evaluation permission is required to access submissions for this activity.');
          }
          evaluationAuthorizedIds.add(targetActivityId);
        } else {
          return [];
        }
      } catch (err) {
        if (err.message?.startsWith('Unauthorized:')) throw err;
        return [];
      }
    }
  }

  const targetIds = targetActivityId && targetActivityId !== 'all'
    ? [targetActivityId]
    : Array.from(evaluationAuthorizedIds);

  if (targetIds.length === 0) {
    return [];
  }

  const submissionMap = new Map();

  // 2. Seed from local cache strictly for evaluation-authorized activities
  const localKeys = Object.keys(localStorage).filter((k) => k.startsWith('quizora_sub_'));
  localKeys.forEach((key) => {
    try {
      const item = JSON.parse(localStorage.getItem(key) || '{}');
      if (item.submissionId && targetIds.includes(item.activityId)) {
        submissionMap.set(item.submissionId, item);
      }
    } catch {
      // Ignore
    }
  });

  // 3. Query Firestore per authorized activity (in chunks of 10 using Firestore 'in' operator)
  try {
    const chunks = [];
    for (let i = 0; i < targetIds.length; i += 10) {
      chunks.push(targetIds.slice(i, i + 10));
    }

    await Promise.all(
      chunks.map(async (chunk) => {
        const q = chunk.length === 1
          ? query(collection(db, 'submissions'), where('activityId', '==', chunk[0]))
          : query(collection(db, 'submissions'), where('activityId', 'in', chunk));
        const snap = await getDocs(q);
        snap.forEach((docSnap) => {
          const data = docSnap.data();
          submissionMap.set(docSnap.id, {
            ...data,
            submissionId: docSnap.id
          });
        });
      })
    );
  } catch (err) {
    console.warn("Firestore getAdminSubmissions notice:", err.message);
  }

  return Array.from(submissionMap.values());
};

/**
 * Cursor-paginated submissions fetcher (loads pageSize=50 per page using startAfter).
 * Prevents downloading all submissions simultaneously for large activities.
 */
export const getAdminSubmissionsPage = async ({
  adminUid,
  targetActivityId = null,
  pageSize = SUBMISSIONS_PAGE_SIZE,
  cursorDoc = null
}) => {
  if (!adminUid) return { items: [], nextCursor: null, hasMore: false };

  if (!targetActivityId || targetActivityId === 'all') {
    const allItems = await getAdminSubmissions(adminUid, targetActivityId);
    return { items: allItems, nextCursor: null, hasMore: false };
  }

  const activities = await getAdminActivities(adminUid);
  const authorized = activities.some(
    (act) => act.activityId === targetActivityId && hasActivityPermission(act, adminUid, ACTIVITY_PERMISSIONS.EVALUATION)
  );

  if (!authorized) {
    const snap = await getDoc(doc(db, 'activities', targetActivityId));
    if (!snap.exists()) {
      return { items: [], nextCursor: null, hasMore: false };
    }
    const act = { activityId: targetActivityId, ...snap.data() };
    if (!hasActivityPermission(act, adminUid, ACTIVITY_PERMISSIONS.EVALUATION)) {
      throw new Error('Unauthorized: Evaluation permission is required to access submissions for this activity.');
    }
  }

  const pageMap = new Map();
  let nextCursor = null;
  let hasMore = false;

  if (!cursorDoc) {
    const localKeys = Object.keys(localStorage).filter((k) => k.startsWith('quizora_sub_'));
    localKeys.forEach((key) => {
      try {
        const item = JSON.parse(localStorage.getItem(key) || '{}');
        if (item.submissionId && item.activityId === targetActivityId) {
          pageMap.set(item.submissionId, item);
        }
      } catch {
        // Ignore
      }
    });
  }

  const parsedCursor = cursorDoc?.mode ? cursorDoc : (cursorDoc ? { mode: 'ts', doc: cursorDoc } : null);

  try {
    let snap;
    let activeMode = parsedCursor?.mode || 'ts';

    if (activeMode === 'ts') {
      const constraints = [
        where('activityId', '==', targetActivityId),
        orderBy('submittedAt', 'desc'),
        orderBy(documentId(), 'desc'),
        ...(parsedCursor?.doc ? [startAfter(parsedCursor.doc)] : []),
        limit(pageSize + 1)
      ];
      try {
        snap = await getDocs(query(collection(db, 'submissions'), ...constraints));
      } catch (indexErr) {
        // Fallback if composite index (activityId, submittedAt) is not yet deployed
        if (indexErr?.code === 'failed-precondition') {
          activeMode = 'legacy';
          const fallbackConstraints = [
            where('activityId', '==', targetActivityId),
            ...(parsedCursor?.doc ? [startAfter(parsedCursor.doc)] : []),
            limit(pageSize + 1)
          ];
          snap = await getDocs(query(collection(db, 'submissions'), ...fallbackConstraints));
        } else {
          throw indexErr;
        }
      }
    } else {
      const legacyConstraints = [
        where('activityId', '==', targetActivityId),
        orderBy(documentId(), 'desc'),
        ...(parsedCursor?.doc ? [startAfter(parsedCursor.doc)] : []),
        limit(pageSize + 1)
      ];
      snap = await getDocs(query(collection(db, 'submissions'), ...legacyConstraints));
    }

    const docs = snap.docs || [];
    hasMore = docs.length > pageSize;
    const sliceDocs = hasMore ? docs.slice(0, pageSize) : docs;
    const lastDoc = sliceDocs.length > 0 ? sliceDocs[sliceDocs.length - 1] : null;
    nextCursor = lastDoc ? { mode: activeMode, doc: lastDoc } : null;

    sliceDocs.forEach((docSnap) => {
      const data = docSnap.data();
      pageMap.set(docSnap.id, {
        ...data,
        submissionId: docSnap.id
      });
    });

    // Legacy timestamp compatibility: if timestamp-ordered query finished on page 1 or end
    // with fewer docs than total submissions, seamlessly switch cursor to legacy documentId sweep.
    if (activeMode === 'ts' && !hasMore) {
      try {
        const totalSnap = await getCountFromServer(
          query(collection(db, 'submissions'), where('activityId', '==', targetActivityId))
        );
        const totalSubs = Number(totalSnap.data()?.count || 0);
        if (totalSubs > sliceDocs.length && !parsedCursor) {
          hasMore = true;
          nextCursor = { mode: 'legacy', doc: null };
        } else if (totalSubs > 0 && sliceDocs.length === 0 && parsedCursor?.doc) {
          hasMore = true;
          nextCursor = { mode: 'legacy', doc: null };
        }
      } catch {
        // Ignore count fallback error
      }
    }
  } catch (err) {
    console.warn('Firestore getAdminSubmissionsPage notice:', err.message);
  }

  return {
    items: Array.from(pageMap.values()),
    nextCursor,
    hasMore
  };
};

/**
 * Save checking results and feedback for a submission (requires Evaluation permission).
 * @param {string} submissionId 
 * @param {object} checkPayload 
 * @returns {Promise<object>}
 */
export const saveSubmissionGrade = async (submissionId, checkPayload) => {
  if (!submissionId) throw new Error("Submission ID is required");

  const activeUser = auth.currentUser;
  const actorUid = checkPayload?.evaluatorUid || activeUser?.uid;
  const activityId = checkPayload?.activityId;

  if (activityId && actorUid) {
    const actSnap = await getDoc(doc(db, 'activities', activityId));
    if (actSnap.exists()) {
      const act = { activityId, ...actSnap.data() };
      if (!hasActivityPermission(act, actorUid, ACTIVITY_PERMISSIONS.EVALUATION)) {
        throw new Error('Unauthorized: Evaluation permission is required to grade submissions.');
      }
    }
  }

  const now = new Date().toISOString();
  const finalPayload = {
    ...checkPayload,
    submissionId,
    status: 'Checked',
    checkedAt: now
  };

  try {
    localStorage.setItem(`quizora_sub_${submissionId}`, JSON.stringify(finalPayload));
  } catch {
    // Ignore
  }

  try {
    const docRef = doc(db, 'submissions', submissionId);
    await setDoc(docRef, finalPayload, { merge: true });
  } catch (err) {
    console.warn("Firestore saveSubmissionGrade notice:", err.message);
  }

  return finalPayload;
};
