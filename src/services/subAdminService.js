import { doc, getDoc, setDoc, onSnapshot, runTransaction } from 'firebase/firestore';
import { db } from '../firebase.js';
import { invalidateAdminActivitiesCache } from './adminCache.js';
import { getSynchronizedTime } from './timeSyncService.js';
import {
  normalizeAdminPermissions,
  hasAnyPermissionEnabled,
  recordActivityAuditLog
} from './activityPermissionService.js';

const subAdminStateCacheKey = (activityId, uid) => `taskgrade_subadmin_state_${activityId}_${uid}`;

const readLocalSubAdminState = (activityId, uid) => {
  if (!activityId || !uid) return null;
  try {
    const raw = localStorage.getItem(subAdminStateCacheKey(activityId, uid));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const writeLocalSubAdminState = (activityId, uid, data) => {
  if (!activityId || !uid || !data) return;
  try {
    localStorage.setItem(subAdminStateCacheKey(activityId, uid), JSON.stringify(data));
  } catch {
    // Ignore storage quota errors
  }
};

/**
 * Subscribes to subAdminStates/{userUid} for a list of activities.
 */
export const subscribeSubAdminStates = (userUid, activityIds = [], callback) => {
  if (!userUid || !Array.isArray(activityIds) || activityIds.length === 0) {
    callback({});
    return () => {};
  }

  const stateMap = {};
  activityIds.forEach((actId) => {
    const cached = readLocalSubAdminState(actId, userUid);
    if (cached) stateMap[actId] = cached;
  });
  callback({ ...stateMap });

  const unsubs = activityIds.map((actId) => {
    const ref = doc(db, 'activities', actId, 'subAdminStates', userUid);
    return onSnapshot(
      ref,
      (snap) => {
        if (snap.exists()) {
          const data = { ...snap.data(), activityId: actId, subAdminUid: userUid };
          stateMap[actId] = data;
          writeLocalSubAdminState(actId, userUid, data);
        } else {
          delete stateMap[actId];
        }
        callback({ ...stateMap });
      },
      (err) => {
        console.warn('subscribeSubAdminStates notice:', err.message);
      }
    );
  });

  return () => {
    unsubs.forEach((u) => {
      try {
        u();
      } catch {
        // Ignore
      }
    });
  };
};

/**
 * Marks specific sub-admin permissions (questionGeneration / participantFormGeneration)
 * as saved or completed (when workflow reaches Share Link).
 */
export const updateSubAdminTaskProgress = async (
  activityId,
  userUid,
  { savedKeys = [], completedKeys = [] } = {}
) => {
  if (!activityId || !userUid) return null;
  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'activities', activityId, 'subAdminStates', userUid);

  const existing = readLocalSubAdminState(activityId, userUid) || {};
  const patch = {
    activityId,
    subAdminUid: userUid,
    updatedAt: nowIso,
    updatedAtMs: nowMs
  };

  savedKeys.forEach((key) => {
    patch[key] = {
      ...(existing[key] || {}),
      saved: true,
      savedAt: nowIso
    };
  });

  completedKeys.forEach((key) => {
    patch[key] = {
      ...(patch[key] || existing[key] || {}),
      saved: true,
      completed: true,
      completedAt: nowIso,
      completedAtMs: nowMs
    };
  });

  const merged = { ...existing, ...patch };
  writeLocalSubAdminState(activityId, userUid, merged);

  try {
    await setDoc(ref, patch, { merge: true });
  } catch (err) {
    console.warn('updateSubAdminTaskProgress notice:', err.message);
  }
  return merged;
};

/**
 * Records which sections (basicInfo, questions, participantForm) a sub-admin genuinely modified.
 */
export const recordSubAdminEditedSections = async (activityId, userUid, sectionKeys = []) => {
  if (!activityId || !userUid || !Array.isArray(sectionKeys) || sectionKeys.length === 0) return null;
  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'activities', activityId, 'subAdminStates', userUid);

  try {
    const snap = await getDoc(ref);
    const existing = snap.exists() ? snap.data() : (readLocalSubAdminState(activityId, userUid) || {});
    const prevSections = Array.isArray(existing.editedSections) ? existing.editedSections : [];
    const nextSections = Array.from(new Set([...prevSections, ...sectionKeys]));
    const payload = {
      activityId,
      subAdminUid: userUid,
      editedSections: nextSections,
      lastEditedAt: nowIso,
      updatedAt: nowIso,
      updatedAtMs: nowMs
    };
    await setDoc(ref, payload, { merge: true });
    writeLocalSubAdminState(activityId, userUid, { ...existing, ...payload });
    return nextSections;
  } catch (err) {
    console.warn('recordSubAdminEditedSections notice:', err.message);
    return null;
  }
};

/**
 * Withdraws a single sub-admin responsibility (or their last remaining responsibility)
 * atomically in Firestore, records an audit log, and updates subAdminStates.
 */
export const withdrawSubAdminPermission = async (activityId, user, permissionKey) => {
  if (!activityId || !user?.uid || !permissionKey) {
    throw new Error('Activity ID, user, and permission key are required.');
  }

  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const actRef = doc(db, 'activities', activityId);
  const stateRef = doc(db, 'activities', activityId, 'subAdminStates', user.uid);

  const result = await runTransaction(db, async (tx) => {
    const actSnap = await tx.get(actRef);
    if (!actSnap.exists()) {
      throw new Error('Activity no longer exists.');
    }

    const act = actSnap.data();
    const curPermsMap = act.adminPermissions && typeof act.adminPermissions === 'object'
      ? { ...act.adminPermissions }
      : {};
    const myPerms = normalizeAdminPermissions(curPermsMap[user.uid] || {});
    const nextMyPerms = {
      ...myPerms,
      [permissionKey]: false
    };

    const stillHasAny = hasAnyPermissionEnabled(nextMyPerms);
    if (stillHasAny) {
      curPermsMap[user.uid] = nextMyPerms;
    } else {
      delete curPermsMap[user.uid];
    }

    const nextAdminUids = Array.isArray(act.adminUids)
      ? (stillHasAny ? act.adminUids : act.adminUids.filter((id) => id !== user.uid))
      : [];

    const nextAdmins = Array.isArray(act.admins)
      ? act.admins.map((adm) => {
          if (!adm || adm.uid !== user.uid) return adm;
          if (!stillHasAny) {
            return { ...adm, status: 'withdrawn', permissions: nextMyPerms, withdrawnAt: nowIso };
          }
          return { ...adm, permissions: nextMyPerms };
        })
      : [];

    tx.update(actRef, {
      adminPermissions: curPermsMap,
      adminUids: nextAdminUids,
      admins: nextAdmins,
      updatedAt: nowIso
    });

    const stateSnap = await tx.get(stateRef);
    const prevState = stateSnap.exists() ? stateSnap.data() : {};
    const nextWithdrawn = {
      ...(prevState.withdrawnPermissions || {}),
      [permissionKey]: true
    };
    const nextState = {
      ...prevState,
      activityId,
      subAdminUid: user.uid,
      withdrawnPermissions: nextWithdrawn,
      updatedAt: nowIso,
      updatedAtMs: nowMs
    };
    tx.set(stateRef, nextState, { merge: true });

    return { nextMyPerms, stillHasAny, nextState };
  });

  writeLocalSubAdminState(activityId, user.uid, result.nextState);
  invalidateAdminActivitiesCache(user.uid);

  await recordActivityAuditLog(activityId, {
    action: 'permission_withdrawn',
    actorUid: user.uid,
    actorName: user.displayName || user.email || 'Sub-Admin',
    actorEmail: user.email || '',
    targetUid: user.uid,
    targetEmail: user.email || '',
    details: `Sub-admin withdrew responsibility: ${permissionKey}`,
    permissions: result.nextMyPerms
  });

  return result;
};

/**
 * Dismisses a completed assignment from ONLY the sub-admin's personal Complete list.
 * Never deletes the shared activity, questions, form, or submissions.
 */
export const dismissCompletedSubAdminAssignment = async (activityId, userUid) => {
  if (!activityId || !userUid) return false;
  const nowMs = getSynchronizedTime();
  const nowIso = new Date(nowMs).toISOString();
  const ref = doc(db, 'activities', activityId, 'subAdminStates', userUid);
  const existing = readLocalSubAdminState(activityId, userUid) || {};
  const payload = {
    ...existing,
    activityId,
    subAdminUid: userUid,
    dismissedFromComplete: true,
    dismissedAt: nowIso,
    updatedAt: nowIso,
    updatedAtMs: nowMs
  };
  writeLocalSubAdminState(activityId, userUid, payload);
  await setDoc(ref, payload, { merge: true });
  return true;
};
