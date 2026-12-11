import { doc, getDoc, setDoc, deleteDoc, collection, query, where, getDocs, onSnapshot } from 'firebase/firestore';
import { auth, db } from '../firebase.js';
import { generateActivityId } from './activityService.js';
import {
  hasActivityPermission,
  isActivityOwner,
  isAuthorizedActivityAdmin,
  ACTIVITY_PERMISSIONS
} from './activityPermissionService.js';
import { sortNewestFirst } from '../utils/timeUtils.js';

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

/**
 * Fetch all activities where current user is Owner OR Additional Admin from Firestore or local cache.
 * @param {string} adminUid 
 * @returns {Promise<Array>}
 */
export const getAdminActivities = async (adminUid) => {
  if (!adminUid) return [];

  const activityMap = loadLocalAuthorizedActivities(adminUid);

  try {
    const ownedQuery = query(collection(db, 'activities'), where('adminUid', '==', adminUid));
    const sharedQuery = query(collection(db, 'activities'), where('adminUids', 'array-contains', adminUid));

    const [ownedSnap, sharedSnap] = await Promise.all([
      getDocs(ownedQuery),
      getDocs(sharedQuery).catch(() => ({ forEach: () => {} }))
    ]);

    const remoteIds = new Set();

    const mergeDoc = (docSnap) => {
      const data = docSnap.data();
      const id = docSnap.id;
      const mergedItem = {
        ...data,
        activityId: id,
        computedStatus: computeActivityStatus(data)
      };
      if (isAuthorizedActivityAdmin(mergedItem, adminUid)) {
        remoteIds.add(id);
        activityMap.set(id, mergedItem);
        try {
          localStorage.setItem(`quizora_activity_${id}`, JSON.stringify(mergedItem));
        } catch {
          // Ignore quota
        }
      }
    };

    ownedSnap.forEach(mergeDoc);
    sharedSnap.forEach(mergeDoc);

    // Prune stale local shared activities if remote Firestore confirms user was revoked
    Array.from(activityMap.keys()).forEach((id) => {
      const cached = activityMap.get(id);
      if (cached && !isActivityOwner(cached, adminUid) && !remoteIds.has(id)) {
        activityMap.delete(id);
      }
    });
  } catch (err) {
    console.warn("Firestore getAdminActivities notice:", err.message);
  }

  return sortNewestFirst(Array.from(activityMap.values()));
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
