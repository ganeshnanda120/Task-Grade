import { doc, setDoc, collection, query, orderBy, limit, getDocs } from 'firebase/firestore';
import { db } from '../firebase.js';

/**
 * Four strictly independent activity-level permissions.
 * Do NOT group into fixed roles that automatically grant multiple permissions.
 */
export const ACTIVITY_PERMISSIONS = {
  QUESTION_GENERATION: 'questionGeneration',
  PARTICIPANT_FORM_GENERATION: 'participantFormGeneration',
  EVALUATION: 'evaluation',
  EDIT: 'edit',
  PREVIEW: 'preview'
};

export const ACTIVITY_PERMISSION_LIST = [
  {
    key: ACTIVITY_PERMISSIONS.QUESTION_GENERATION,
    label: 'Question Generation',
    shortLabel: 'Questions',
    description: 'Access the Questions section, generate and add new questions (active until Share Link step is completed).'
  },
  {
    key: ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION,
    label: 'Participant Form Generation',
    shortLabel: 'Participant Form',
    description: 'Access the Participant Form section and add or configure participant fields (active until Share Link step is completed).'
  },
  {
    key: ACTIVITY_PERMISSIONS.EVALUATION,
    label: 'Evaluation',
    shortLabel: 'Evaluation',
    description: 'Access participant submissions and answer sheets, check answers, evaluate papers, assign marks, and view evaluation info.'
  },
  {
    key: ACTIVITY_PERMISSIONS.EDIT,
    label: 'Edit',
    shortLabel: 'Edit',
    description: 'Edit existing saved activity content and configurations within authorized sections (active until the activity deadline finishes).'
  },
  {
    key: ACTIVITY_PERMISSIONS.PREVIEW,
    label: 'Preview',
    shortLabel: 'Preview',
    description: 'View and preview activity questions directly without going through the participant start or form screens.'
  }
];

export const DEFAULT_ADMIN_PERMISSIONS = {
  questionGeneration: false,
  participantFormGeneration: false,
  evaluation: false,
  edit: false,
  preview: false
};

export const FULL_OWNER_PERMISSIONS = {
  questionGeneration: true,
  participantFormGeneration: true,
  evaluation: true,
  edit: true,
  preview: true
};

/**
 * Normalizes any permission input object into the exact 5 strict boolean flags.
 * Rejects any role presets or unknown keys.
 * @param {object|null|undefined} raw
 * @returns {{ questionGeneration: boolean, participantFormGeneration: boolean, evaluation: boolean, edit: boolean, preview: boolean }}
 */
export const normalizeAdminPermissions = (raw = {}) => {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_ADMIN_PERMISSIONS };
  }
  return {
    questionGeneration: raw.questionGeneration === true,
    participantFormGeneration: raw.participantFormGeneration === true,
    evaluation: raw.evaluation === true,
    edit: raw.edit === true,
    preview: raw.preview === true
  };
};

/**
 * Applies automatic permission lifecycle rules for secondary admins:
 * - questionGeneration & participantFormGeneration conclude once the activity is published (Share Link step done)
 * - edit concludes once the activity deadline (endTime) finishes
 * - evaluation & preview remain active until the activity is deleted or admin access is revoked
 */
export const applyPermissionLifecycle = (activity, rawPermissions) => {
  const norm = normalizeAdminPermissions(rawPermissions);
  if (!activity || typeof activity !== 'object') return norm;

  const isPublished = activity.status === 'published';
  const endMs = activity.endTime ? new Date(activity.endTime).getTime() : NaN;
  const isDeadlinePassed = Number.isFinite(endMs) && Date.now() > endMs;

  return {
    questionGeneration: norm.questionGeneration && !isPublished,
    participantFormGeneration: norm.participantFormGeneration && !isPublished,
    evaluation: norm.evaluation,
    edit: norm.edit && !isDeadlinePassed,
    preview: norm.preview
  };
};

/**
 * Checks whether at least one of the five permissions is enabled.
 * @param {object} perms
 * @returns {boolean}
 */
export const hasAnyPermissionEnabled = (perms) => {
  const normalized = normalizeAdminPermissions(perms);
  return (
    normalized.questionGeneration ||
    normalized.participantFormGeneration ||
    normalized.evaluation ||
    normalized.edit ||
    normalized.preview
  );
};

/**
 * Returns the canonical owner UID for an activity (preserving legacy single-admin activities).
 * @param {object|null} activity
 * @returns {string}
 */
export const getActivityOwnerUid = (activity) => {
  if (!activity || typeof activity !== 'object') return '';
  return String(activity.ownerUid || activity.adminUid || '').trim();
};

/**
 * Checks whether userUid is the Primary Admin and Owner of the activity.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @returns {boolean}
 */
export const isActivityOwner = (activity, userUid) => {
  if (!activity || !userUid) return false;
  const ownerUid = getActivityOwnerUid(activity);
  return Boolean(ownerUid && ownerUid === String(userUid));
};

/**
 * Checks whether userUid is an active Additional Admin on the activity.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @returns {boolean}
 */
export const isAdditionalAdmin = (activity, userUid) => {
  if (!activity || !userUid || isActivityOwner(activity, userUid)) return false;
  const uid = String(userUid);

  if (activity.adminPermissions && typeof activity.adminPermissions === 'object') {
    if (Object.prototype.hasOwnProperty.call(activity.adminPermissions, uid) && activity.adminPermissions[uid]) {
      return true;
    }
  }

  if (Array.isArray(activity.adminUids) && activity.adminUids.includes(uid)) {
    return true;
  }

  if (Array.isArray(activity.admins)) {
    return activity.admins.some((a) => a && a.uid === uid && a.status !== 'revoked');
  }

  return false;
};

/**
 * Checks whether userUid is either the Owner or an active Additional Admin on the activity.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @returns {boolean}
 */
export const isAuthorizedActivityAdmin = (activity, userUid) => {
  return isActivityOwner(activity, userUid) || isAdditionalAdmin(activity, userUid);
};

/**
 * Resolves the exact 4 permissions and role flags for userUid on an activity.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @returns {{
 *   isOwner: boolean,
 *   isAdditionalAdmin: boolean,
 *   isAuthorized: boolean,
 *   permissions: { questionGeneration: boolean, participantFormGeneration: boolean, evaluation: boolean, edit: boolean }
 * }}
 */
export const getActivityPermissionsForUser = (activity, userUid) => {
  if (!activity || !userUid) {
    return {
      isOwner: false,
      isAdditionalAdmin: false,
      isAuthorized: false,
      permissions: { ...DEFAULT_ADMIN_PERMISSIONS }
    };
  }

  if (isActivityOwner(activity, userUid)) {
    return {
      isOwner: true,
      isAdditionalAdmin: false,
      isAuthorized: true,
      permissions: { ...FULL_OWNER_PERMISSIONS }
    };
  }

  const uid = String(userUid);
  let rawPerms = null;

  if (activity.adminPermissions && typeof activity.adminPermissions === 'object' && activity.adminPermissions[uid]) {
    rawPerms = activity.adminPermissions[uid];
  } else if (Array.isArray(activity.admins)) {
    const entry = activity.admins.find((a) => a && a.uid === uid && a.status !== 'revoked');
    if (entry?.permissions) {
      rawPerms = entry.permissions;
    }
  }

  if (!rawPerms) {
    return {
      isOwner: false,
      isAdditionalAdmin: false,
      isAuthorized: false,
      permissions: { ...DEFAULT_ADMIN_PERMISSIONS }
    };
  }

  const effectivePermissions = applyPermissionLifecycle(activity, rawPerms);
  return {
    isOwner: false,
    isAdditionalAdmin: true,
    isAuthorized: true,
    permissions: effectivePermissions
  };
};

/**
 * Checks whether userUid holds a specific permission on an activity.
 * Owner always has all permissions.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @param {'questionGeneration'|'participantFormGeneration'|'evaluation'|'edit'} permissionKey
 * @returns {boolean}
 */
export const hasActivityPermission = (activity, userUid, permissionKey) => {
  const info = getActivityPermissionsForUser(activity, userUid);
  if (!info.isAuthorized) return false;
  if (info.isOwner) return true;
  return info.permissions[permissionKey] === true;
};

/**
 * Checks whether userUid can edit existing saved content in a given section.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @param {'basicInfo'|'questions'|'participantForm'|'evaluation'} section
 * @returns {boolean}
 */
export const canEditExistingSectionContent = (activity, userUid, section) => {
  const info = getActivityPermissionsForUser(activity, userUid);
  if (!info.isAuthorized) return false;
  if (info.isOwner) return true;

  switch (section) {
    case 'basicInfo':
      return info.permissions.edit === true;
    case 'questions':
      return info.permissions.questionGeneration === true && info.permissions.edit === true;
    case 'participantForm':
      return info.permissions.participantFormGeneration === true && info.permissions.edit === true;
    case 'evaluation':
      return info.permissions.evaluation === true && info.permissions.edit === true;
    default:
      return false;
  }
};

/**
 * Determines which wizard steps are accessible and which step an admin should land on.
 * @param {object|null} activity
 * @param {string|null|undefined} userUid
 * @param {boolean} isEditMode
 * @returns {{
 *   step1Allowed: boolean,
 *   step2Allowed: boolean,
 *   step3Allowed: boolean,
 *   step4Allowed: boolean,
 *   defaultStep: number
 * }}
 */
export const getAuthorizedWizardSteps = (activity, userUid, isEditMode = false) => {
  if (!isEditMode || !activity) {
    return {
      step1Allowed: true,
      step2Allowed: true,
      step3Allowed: true,
      step4Allowed: true,
      defaultStep: 1
    };
  }

  const info = getActivityPermissionsForUser(activity, userUid);
  if (info.isOwner) {
    return {
      step1Allowed: true,
      step2Allowed: true,
      step3Allowed: true,
      step4Allowed: true,
      defaultStep: 1
    };
  }

  if (!info.isAuthorized) {
    return {
      step1Allowed: false,
      step2Allowed: false,
      step3Allowed: false,
      step4Allowed: false,
      defaultStep: 1
    };
  }

  const perms = info.permissions;
  const step1Allowed = perms.edit === true || perms.questionGeneration || perms.participantFormGeneration;
  const step2Allowed = perms.questionGeneration === true;
  const step3Allowed = perms.participantFormGeneration === true;
  const step4Allowed = activity.status === 'published' && (perms.edit || perms.questionGeneration || perms.participantFormGeneration);

  let defaultStep = 1;
  if (step2Allowed) {
    defaultStep = 2;
  } else if (step3Allowed) {
    defaultStep = 3;
  } else if (perms.edit) {
    defaultStep = 1;
  }

  return {
    step1Allowed,
    step2Allowed,
    step3Allowed,
    step4Allowed,
    defaultStep
  };
};

/**
 * Builds a clean list of all admins associated with an activity (Owner first, then active Additional Admins).
 * @param {object|null} activity
 * @returns {Array<object>}
 */
export const getActivityAdminsRoster = (activity) => {
  if (!activity || typeof activity !== 'object') return [];

  const ownerUid = getActivityOwnerUid(activity);
  const roster = [];

  if (ownerUid) {
    roster.push({
      uid: ownerUid,
      name: activity.ownerName || activity.adminName || 'Activity Owner',
      email: activity.ownerEmail || '',
      isOwner: true,
      permissions: { ...FULL_OWNER_PERMISSIONS },
      addedAt: activity.createdAt || null
    });
  }

  const seenUids = new Set(ownerUid ? [ownerUid] : []);
  const permsMap = activity.adminPermissions && typeof activity.adminPermissions === 'object'
    ? activity.adminPermissions
    : {};

  if (Array.isArray(activity.admins)) {
    activity.admins.forEach((adm) => {
      if (!adm || !adm.uid || seenUids.has(adm.uid) || adm.status === 'revoked') return;
      seenUids.add(adm.uid);
      const effectivePerms = applyPermissionLifecycle(
        activity,
        permsMap[adm.uid] || adm.permissions || DEFAULT_ADMIN_PERMISSIONS
      );
      roster.push({
        uid: adm.uid,
        name: adm.name || adm.fullName || adm.email || 'Additional Admin',
        email: adm.email || '',
        isOwner: false,
        permissions: normalizeAdminPermissions(effectivePerms),
        addedAt: adm.addedAt || null,
        invitationId: adm.invitationId || null
      });
    });
  }

  Object.entries(permsMap).forEach(([uid, perms]) => {
    if (!uid || seenUids.has(uid) || !perms) return;
    seenUids.add(uid);
    roster.push({
      uid,
      name: 'Additional Admin',
      email: '',
      isOwner: false,
      permissions: normalizeAdminPermissions(perms),
      addedAt: null
    });
  });

  return roster;
};

/**
 * Extracts a stable comparable representation of a question for append-only checks.
 */
const serializeQuestionForComparison = (q) => {
  if (!q || typeof q !== 'object') return '';
  return JSON.stringify({
    id: q.id || '',
    type: q.type || '',
    questionText: q.questionText || '',
    marks: q.marks ?? null,
    negativeMark: q.negativeMark ?? null,
    options: Array.isArray(q.options) ? q.options : [],
    correctIndices: Array.isArray(q.correctIndices) ? q.correctIndices : [],
    allowMultipleChoices: !!q.allowMultipleChoices,
    enableExplanation: !!q.enableExplanation,
    answerGuidelines: q.answerGuidelines || '',
    description: q.description || '',
    fileUrl: q.fileUrl || '',
    paperFileUrl: q.paperFileUrl || '',
    imageUrl: q.imageUrl || '',
    attachedFiles: Array.isArray(q.attachedFiles)
      ? q.attachedFiles.map((f) => ({ id: f?.id || '', url: f?.url || '', name: f?.name || '', type: f?.type || '' }))
      : []
  });
};

/**
 * Validates that when edit === false, an admin with questionGeneration can ONLY add new questions
 * and NEVER modify, reorder, or delete any existing saved questions or parts/sections structure.
 * @param {object} existingActivity
 * @param {Array} incomingParts
 * @param {Array} incomingSections
 * @returns {{ valid: boolean, error?: string }}
 */
export const validateAppendOnlyQuestionsUpdate = (existingActivity, incomingParts = [], incomingSections = []) => {
  const existingParts = Array.isArray(existingActivity?.parts) ? existingActivity.parts : [];
  const existingSections = Array.isArray(existingActivity?.sections) ? existingActivity.sections : [];

  const checkPartsList = (oldParts, newParts, containerLabel) => {
    if (newParts.length < oldParts.length) {
      return {
        valid: false,
        error: `Edit permission is required to delete parts in ${containerLabel}.`
      };
    }

    for (let i = 0; i < oldParts.length; i++) {
      const oldP = oldParts[i] || {};
      const newP = newParts[i] || {};
      if (String(oldP.id || '') !== String(newP.id || '') || String(oldP.title || '') !== String(newP.title || '')) {
        return {
          valid: false,
          error: `Edit permission is required to modify existing part "${oldP.title || `Part ${i + 1}`}".`
        };
      }

      const oldQs = Array.isArray(oldP.questions) ? oldP.questions : [];
      const newQs = Array.isArray(newP.questions) ? newP.questions : [];

      if (newQs.length < oldQs.length) {
        return {
          valid: false,
          error: `Edit permission is required to delete existing saved questions in ${oldP.title || `Part ${i + 1}`}.`
        };
      }

      for (let qIdx = 0; qIdx < oldQs.length; qIdx++) {
        const oldQ = oldQs[qIdx];
        const newQ = newQs[qIdx];
        if (!newQ || serializeQuestionForComparison(oldQ) !== serializeQuestionForComparison(newQ)) {
          return {
            valid: false,
            error: `Edit permission is required to modify or reorder existing saved question Q${qIdx + 1} in ${oldP.title || `Part ${i + 1}`}.`
          };
        }
      }
    }

    return { valid: true };
  };

  const partsCheck = checkPartsList(existingParts, Array.isArray(incomingParts) ? incomingParts : [], 'Parts');
  if (!partsCheck.valid) return partsCheck;

  const newSecs = Array.isArray(incomingSections) ? incomingSections : [];
  if (newSecs.length < existingSections.length) {
    return { valid: false, error: 'Edit permission is required to delete existing sections.' };
  }

  for (let s = 0; s < existingSections.length; s++) {
    const oldSec = existingSections[s] || {};
    const newSec = newSecs[s] || {};
    if (String(oldSec.id || '') !== String(newSec.id || '') || String(oldSec.name || '') !== String(newSec.name || '')) {
      return {
        valid: false,
        error: `Edit permission is required to modify existing section "${oldSec.name || `Section ${s + 1}`}".`
      };
    }
    const secCheck = checkPartsList(oldSec.parts || [], newSec.parts || [], oldSec.name || `Section ${s + 1}`);
    if (!secCheck.valid) return secCheck;
  }

  return { valid: true };
};

/**
 * Validates that when edit === false, an admin with participantFormGeneration can ONLY add new fields
 * and NEVER modify, reorder, toggle optionality, or delete existing saved participant fields.
 * @param {Array} existingForm
 * @param {Array} incomingForm
 * @returns {{ valid: boolean, error?: string }}
 */
export const validateAppendOnlyParticipantFormUpdate = (existingForm = [], incomingForm = []) => {
  const oldFields = Array.isArray(existingForm) ? existingForm : [];
  const newFields = Array.isArray(incomingForm) ? incomingForm : [];

  if (newFields.length < oldFields.length) {
    return {
      valid: false,
      error: 'Edit permission is required to delete existing saved participant form fields.'
    };
  }

  for (let i = 0; i < oldFields.length; i++) {
    const oldF = oldFields[i] || {};
    const newF = newFields[i] || {};
    const sameField =
      String(oldF.id || '') === String(newF.id || '') &&
      String(oldF.label || '') === String(newF.label || '') &&
      Boolean(oldF.isOptional) === Boolean(newF.isOptional) &&
      Boolean(oldF.required !== false) === Boolean(newF.required !== false);

    if (!sameField) {
      return {
        valid: false,
        error: `Edit permission is required to modify or reorder existing saved field "${oldF.label || `Field ${i + 1}`}".`
      };
    }
  }

  return { valid: true };
};

/**
 * Records an immutable audit log entry under activities/{activityId}/auditLogs/{logId}
 * and caches recent logs locally for offline diagnostics.
 * @param {string} activityId
 * @param {object} entry
 */
export const recordActivityAuditLog = async (activityId, entry = {}) => {
  if (!activityId) return null;

  const now = new Date().toISOString();
  const logId = `log_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const logPayload = {
    logId,
    activityId,
    timestamp: now,
    timestampMs: Date.now(),
    action: entry.action || 'activity_event',
    actorUid: entry.actorUid || '',
    actorName: entry.actorName || '',
    actorEmail: entry.actorEmail || '',
    targetUid: entry.targetUid || null,
    targetEmail: entry.targetEmail || null,
    details: entry.details || '',
    permissions: entry.permissions ? normalizeAdminPermissions(entry.permissions) : null,
    metadata: entry.metadata || null
  };

  try {
    const localKey = `quizora_audit_${activityId}`;
    const existing = JSON.parse(localStorage.getItem(localKey) || '[]');
    const next = [logPayload, ...(Array.isArray(existing) ? existing : [])].slice(0, 100);
    localStorage.setItem(localKey, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }

  try {
    const logRef = doc(db, 'activities', activityId, 'auditLogs', logId);
    await setDoc(logRef, logPayload);
  } catch (err) {
    console.warn('Audit log write notice:', err.message);
  }

  return logPayload;
};

/**
 * Fetches activity audit logs from Firestore (with local cache fallback).
 * @param {string} activityId
 * @returns {Promise<Array>}
 */
export const getActivityAuditLogs = async (activityId) => {
  if (!activityId) return [];

  let localLogs;
  try {
    localLogs = JSON.parse(localStorage.getItem(`quizora_audit_${activityId}`) || '[]');
    if (!Array.isArray(localLogs)) localLogs = [];
  } catch {
    localLogs = [];
  }

  try {
    const logsRef = collection(db, 'activities', activityId, 'auditLogs');
    const q = query(logsRef, orderBy('timestampMs', 'desc'), limit(50));
    const snap = await getDocs(q);
    const remoteLogs = [];
    snap.forEach((docSnap) => {
      remoteLogs.push({ logId: docSnap.id, ...docSnap.data() });
    });
    if (remoteLogs.length > 0) {
      try {
        localStorage.setItem(`quizora_audit_${activityId}`, JSON.stringify(remoteLogs));
      } catch {
        // Ignore
      }
      return remoteLogs;
    }
  } catch (err) {
    console.warn('Firestore getActivityAuditLogs notice:', err.message);
  }

  return localLogs;
};
