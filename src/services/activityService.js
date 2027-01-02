import { doc, setDoc, getDoc, onSnapshot, runTransaction } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { auth, db, storage } from '../firebase.js';
import { invalidateAdminActivitiesCache } from './adminCache.js';
import { computeRescheduleMetadata } from '../utils/scheduleUtils.js';
import {
  getActivityOwnerUid,
  getActivityPermissionsForUser,
  isActivityOwner,
  isAuthorizedActivityAdmin,
  recordActivityAuditLog,
  validateAppendOnlyParticipantFormUpdate,
  validateAppendOnlyQuestionsUpdate
} from './activityPermissionService.js';

/**
 * Generates a unique permanent activity ID
 */
export const generateActivityId = () => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let result = 'qzk_';
  for (let i = 0; i < 12; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
};

/**
 * Compress an image file using an off-screen HTML canvas
 * @param {File} file 
 * @param {number} maxWidth 
 * @param {number} quality 
 * @returns {Promise<File>}
 */
export const inlineCompressImage = async (file, maxWidth = 1200, quality = 0.8) => {
  if (!file || !file.type?.startsWith('image/') || typeof window === 'undefined') {
    return file;
  }
  return new Promise((resolve) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let { width, height } = img;
      if (width > maxWidth || height > maxWidth) {
        if (width > height) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        } else {
          width = Math.round((width * maxWidth) / height);
          height = maxWidth;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (blob && blob.size < file.size) {
            const compressedFile = new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), {
              type: 'image/jpeg',
              lastModified: Date.now()
            });
            resolve(compressedFile);
          } else {
            resolve(file);
          }
        },
        'image/jpeg',
        quality
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(file);
    };
    img.src = url;
  });
};

/**
 * Upload question paper (PDF/PNG/JPG) or question image to Firebase Storage at activities/{activityId}/questions/...
 * @param {string} activityId 
 * @param {File} file 
 * @param {object|null} [user]
 * @returns {Promise<string>} Download URL or Data URL fallback
 */
export const uploadActivityFile = async (activityId, file, user = null) => {
  if (!file || !activityId) return null;

  const activeUser = user || auth.currentUser;
  if (activeUser?.uid) {
    try {
      const snap = await getDoc(doc(db, 'activities', activityId));
      if (snap.exists()) {
        const activity = { activityId, ...snap.data() };
        const perms = getActivityPermissionsForUser(activity, activeUser.uid);
        if (!perms.isOwner && !perms.permissions.questionGeneration) {
          throw new Error('Unauthorized: Question Generation permission is required to upload question files.');
        }
      }
    } catch (authErr) {
      if (authErr.message?.startsWith('Unauthorized:')) {
        throw authErr;
      }
    }
  }

  // Pre-compress images to maximize speed and ensure small footprint
  let processedFile = file;
  if (file.type?.startsWith('image/')) {
    try {
      processedFile = await inlineCompressImage(file, 1200, 0.8);
    } catch {
      processedFile = file;
    }
  }

  try {
    const filename = `${Date.now()}_${processedFile.name.replace(/[^a-zA-Z0-9.-]/g, '_')}`;
    const storageRef = ref(storage, `activities/${activityId}/questions/${filename}`);
    const snapshot = await uploadBytes(storageRef, processedFile);
    const downloadURL = await getDownloadURL(snapshot.ref);
    return downloadURL;
  } catch (err) {
    console.warn("Storage upload notice (falling back to Data URL preview):", err.message);
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => resolve(e.target.result || '');
      reader.onerror = () => resolve('');
      reader.readAsDataURL(processedFile);
    });
  }
};

/**
 * Recursively cleans and sanitizes any payload for Firestore.
 * Converts 'undefined' values to null and strips raw File objects so setDoc never fails.
 */
export const sanitizeFirestorePayload = (obj) => {
  if (obj === undefined) return null;
  if (obj === null) return null;
  if (typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeFirestorePayload(item));
  }

  const clean = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) {
      clean[key] = null;
    } else if (typeof File !== 'undefined' && value instanceof File) {
      continue;
    } else if (typeof Blob !== 'undefined' && value instanceof Blob) {
      continue;
    } else if (typeof value === 'object' && value !== null) {
      clean[key] = sanitizeFirestorePayload(value);
    } else {
      clean[key] = value;
    }
  }
  return clean;
};

/**
 * Normalizes activity payload with absolute epoch timestamps and timezone metadata
 */
const normalizeTimePayload = (data) => {
  const currentTz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const currentOffset = new Date().getTimezoneOffset();

  const startTimeMs = data.startTime ? new Date(data.startTime).getTime() : null;
  const endTimeMs = data.endTime ? new Date(data.endTime).getTime() : null;

  const normalized = {
    ...data,
    adminTimezone: data.adminTimezone || currentTz,
    adminTimezoneOffset: typeof data.adminTimezoneOffset === 'number' ? data.adminTimezoneOffset : currentOffset,
    startTimeMs: startTimeMs && !isNaN(startTimeMs) ? startTimeMs : null,
    endTimeMs: endTimeMs && !isNaN(endTimeMs) ? endTimeMs : null
  };

  if (Array.isArray(normalized.parts)) {
    normalized.parts = normalized.parts.map((p) => ({
      ...p,
      individualStartTimeMs: p.individualStartTime ? new Date(p.individualStartTime).getTime() : null,
      individualEndTimeMs: p.individualEndTime ? new Date(p.individualEndTime).getTime() : null
    }));
  }

  if (Array.isArray(normalized.sections)) {
    normalized.sections = normalized.sections.map((sec) => ({
      ...sec,
      parts: Array.isArray(sec.parts)
        ? sec.parts.map((p) => ({
            ...p,
            individualStartTimeMs: p.individualStartTime ? new Date(p.individualStartTime).getTime() : null,
            individualEndTimeMs: p.individualEndTime ? new Date(p.individualEndTime).getTime() : null
          }))
        : (sec.parts || [])
    }));
  }

  return normalized;
};

const slimLargeDataUrls = (payload) => {
  return JSON.parse(JSON.stringify(payload), (key, val) => {
    if (typeof val === 'string' && val.startsWith('data:') && val.length > 200000 && (key === 'fileUrl' || key === 'paperFileUrl' || key === 'imageUrl')) {
      return '';
    }
    return val;
  });
};

const BASIC_INFO_KEYS = [
  'purpose',
  'customPurposeName',
  'institutionName',
  'title',
  'subject',
  'totalMarks',
  'startTime',
  'endTime',
  'startTimeMs',
  'endTimeMs',
  'adminTimezone',
  'adminTimezoneOffset',
  'partMode',
  'partNavigationMode',
  'isMultiPart',
  'timeConfiguration',
  'individualQuestionMode',
  'questionTimeSeconds',
  'duration',
  'password',
  'participantLimit',
  'autoGradeMCQ',
  'enableNegativeMarking',
  'negativeMarkValue',
  'allQuestionsNegativeMarkValue',
  'showPercentageScore',
  'examMonitoring'
];

const hasChangedJson = (a, b) => JSON.stringify(a ?? null) !== JSON.stringify(b ?? null);

/**
 * Strips admin roster/ownership fields from arbitrary payload and preserves authoritative Firestore values.
 */
const preserveAuthoritativeAdminFields = (existing, candidate) => {
  const ownerUid = getActivityOwnerUid(existing) || candidate.ownerUid || candidate.adminUid || '';
  return {
    ...candidate,
    activityId: existing?.activityId || candidate.activityId,
    ownerUid,
    ownerEmail: existing?.ownerEmail || candidate.ownerEmail || '',
    ownerName: existing?.ownerName || existing?.adminName || candidate.ownerName || candidate.adminName || '',
    adminUid: existing?.adminUid || ownerUid,
    adminName: existing?.adminName || existing?.ownerName || candidate.adminName || '',
    adminUids: Array.isArray(existing?.adminUids) ? existing.adminUids : (Array.isArray(candidate.adminUids) ? candidate.adminUids : []),
    admins: Array.isArray(existing?.admins) ? existing.admins : (Array.isArray(candidate.admins) ? candidate.admins : []),
    adminPermissions: existing?.adminPermissions && typeof existing.adminPermissions === 'object'
      ? existing.adminPermissions
      : (candidate.adminPermissions && typeof candidate.adminPermissions === 'object' ? candidate.adminPermissions : {}),
    createdAt: existing?.createdAt || candidate.createdAt,
    shareUrl: existing?.shareUrl || candidate.shareUrl
  };
};

/**
 * Validates whether an Additional Admin's changes comply with their exact 4 permissions.
 */
export const validateAdminActivityMutation = (existingActivity, nextData, userUid) => {
  if (!existingActivity) {
    return { allowed: true, isOwner: true };
  }

  const permsInfo = getActivityPermissionsForUser(existingActivity, userUid);
  if (!permsInfo.isAuthorized) {
    return {
      allowed: false,
      error: 'Unauthorized: You do not have administrative access to this activity.'
    };
  }

  if (permsInfo.isOwner) {
    return { allowed: true, isOwner: true, permissions: permsInfo.permissions };
  }

  const perms = permsInfo.permissions;

  // Prevent non-owner from modifying ownership or admin permissions
  if (
    (nextData.ownerUid && nextData.ownerUid !== getActivityOwnerUid(existingActivity)) ||
    (nextData.adminUid && nextData.adminUid !== existingActivity.adminUid)
  ) {
    return {
      allowed: false,
      error: 'Unauthorized: Only the Primary Admin / Owner can manage activity ownership.'
    };
  }

  // Check Basic Info config mutations
  const basicInfoChanged = BASIC_INFO_KEYS.some((key) => {
    if (nextData[key] === undefined) return false;
    return hasChangedJson(existingActivity[key], nextData[key]);
  });

  if (basicInfoChanged && !perms.edit) {
    return {
      allowed: false,
      error: 'Unauthorized: Edit permission is required to modify existing Basic Information or activity settings.'
    };
  }

  // Check Questions mutations (parts / sections)
  const partsChanged = nextData.parts !== undefined && hasChangedJson(existingActivity.parts || [], nextData.parts || []);
  const sectionsChanged = nextData.sections !== undefined && hasChangedJson(existingActivity.sections || [], nextData.sections || []);

  if (partsChanged || sectionsChanged) {
    if (!perms.questionGeneration) {
      return {
        allowed: false,
        error: 'Unauthorized: Question Generation permission is required to add or update questions.'
      };
    }
    if (!perms.edit) {
      const appendCheck = validateAppendOnlyQuestionsUpdate(
        existingActivity,
        nextData.parts !== undefined ? nextData.parts : existingActivity.parts,
        nextData.sections !== undefined ? nextData.sections : existingActivity.sections
      );
      if (!appendCheck.valid) {
        return {
          allowed: false,
          error: `Unauthorized: ${appendCheck.error}`
        };
      }
    }
  }

  // Check Participant Form mutations
  const formChanged =
    nextData.participantForm !== undefined &&
    hasChangedJson(existingActivity.participantForm || [], nextData.participantForm || []);

  if (formChanged) {
    if (!perms.participantFormGeneration) {
      return {
        allowed: false,
        error: 'Unauthorized: Participant Form Generation permission is required to configure the participant form.'
      };
    }
    if (!perms.edit) {
      const formAppendCheck = validateAppendOnlyParticipantFormUpdate(
        existingActivity.participantForm || [],
        nextData.participantForm
      );
      if (!formAppendCheck.valid) {
        return {
          allowed: false,
          error: `Unauthorized: ${formAppendCheck.error}`
        };
      }
    }
  }

  return { allowed: true, isOwner: false, permissions: perms };
};

/**
 * Save activity draft to Firestore and localStorage with backend permission validation.
 * @param {string} activityId 
 * @param {object} activityData 
 * @param {object|null} [user]
 * @returns {Promise<object>} Saved payload
 */
export const saveActivityDraft = async (activityId, activityData, user = null) => {
  if (!activityId) throw new Error("Activity ID is required");

  const activeUser = user || auth.currentUser;
  const now = new Date().toISOString();
  const normalizedData = normalizeTimePayload(activityData);
  const rawPayload = {
    ...normalizedData,
    activityId,
    updatedAt: now,
    status: activityData.status || 'draft'
  };

  if (!rawPayload.createdAt) {
    rawPayload.createdAt = now;
  }

  let payloadToReturn = sanitizeFirestorePayload(rawPayload);

  try {
    const docRef = doc(db, 'activities', activityId);
    const resultPayload = await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      if (snap.exists()) {
        const existing = { activityId, ...snap.data() };
        const actorUid = activeUser?.uid || activityData.adminUid;
        const authCheck = validateAdminActivityMutation(existing, payloadToReturn, actorUid);
        if (!authCheck.allowed) {
          throw new Error(authCheck.error);
        }

        const merged = preserveAuthoritativeAdminFields(existing, {
          ...existing,
          ...payloadToReturn,
          status: existing.status === 'published' ? 'published' : (payloadToReturn.status || existing.status || 'draft'),
          lastModifiedByUid: actorUid || '',
          lastModifiedByName: activeUser?.displayName || activeUser?.email || ''
        });
        const cleanMerged = sanitizeFirestorePayload(merged);
        tx.set(docRef, cleanMerged, { merge: true });
        return cleanMerged;
      } else {
        const ownerUid = activeUser?.uid || payloadToReturn.ownerUid || payloadToReturn.adminUid || '';
        const newDoc = sanitizeFirestorePayload({
          ...payloadToReturn,
          ownerUid,
          ownerEmail: payloadToReturn.ownerEmail || activeUser?.email || '',
          ownerName: payloadToReturn.ownerName || payloadToReturn.adminName || activeUser?.displayName || '',
          adminUid: payloadToReturn.adminUid || ownerUid,
          adminUids: Array.isArray(payloadToReturn.adminUids) ? payloadToReturn.adminUids : [],
          admins: Array.isArray(payloadToReturn.admins) ? payloadToReturn.admins : [],
          adminPermissions: payloadToReturn.adminPermissions || {}
        });
        tx.set(docRef, newDoc, { merge: true });
        return newDoc;
      }
    });

    payloadToReturn = resultPayload;
    if (import.meta.env?.DEV) {
      console.log(`[Task Grade Firebase] Activity draft saved. Activity ID: ${activityId}`);
    }
  } catch (err) {
    if (err.message?.startsWith('Unauthorized:')) {
      throw err;
    }
    console.warn("Firestore activity draft write notice:", err.message);
    if (err.message && err.message.includes('exceeds the maximum allowed size')) {
      try {
        const slimmedPayload = slimLargeDataUrls(payloadToReturn);
        const docRef = doc(db, 'activities', activityId);
        await setDoc(docRef, slimmedPayload, { merge: true });
        payloadToReturn = slimmedPayload;
      } catch (retryErr) {
        console.warn("Firestore draft retry write notice:", retryErr.message);
      }
    }
  }

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(payloadToReturn));
  } catch {
    // Ignore quota issues
  }

  invalidateAdminActivitiesCache();
  return payloadToReturn;
};

/**
 * Merges newly added questions onto existing saved parts/sections without altering existing saved questions.
 */
const mergeAppendOnlyQuestions = (existingActivity, incomingParts = [], incomingSections = []) => {
  const mergePartList = (existingList = [], nextList = []) => {
    const result = existingList.map((oldP, idx) => {
      const matchingNew = nextList.find((p) => p?.id === oldP?.id) || nextList[idx] || {};
      const oldQs = Array.isArray(oldP?.questions) ? oldP.questions : [];
      const newQs = Array.isArray(matchingNew?.questions) ? matchingNew.questions : [];
      const oldIds = new Set(oldQs.map((q) => String(q?.id || '')));
      const appendedQs = newQs.filter((q) => q && !oldIds.has(String(q.id || '')));
      return {
        ...oldP,
        questions: [...oldQs, ...appendedQs]
      };
    });
    return result;
  };

  const mergedParts = mergePartList(existingActivity.parts || [], incomingParts);
  const mergedSections = (existingActivity.sections || []).map((oldSec, sIdx) => {
    const matchingNewSec = incomingSections.find((s) => s?.id === oldSec?.id) || incomingSections[sIdx] || {};
    return {
      ...oldSec,
      parts: mergePartList(oldSec.parts || [], matchingNewSec.parts || [])
    };
  });

  return { mergedParts, mergedSections };
};

/**
 * Scoped, permission-checked API to save Questions (Step 2 / Step 3 setup).
 * Enforces Question Generation permission and Edit permission for modifying/deleting saved questions.
 */
export const saveQuestionsForActivity = async (activityId, { parts, sections, partMode }, user) => {
  if (!activityId) throw new Error('Activity ID is required.');
  const activeUser = user || auth.currentUser;
  if (!activeUser?.uid) throw new Error('Authentication required.');

  const now = new Date().toISOString();
  const docRef = doc(db, 'activities', activityId);

  const saved = await runTransaction(db, async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists()) {
      throw new Error('Activity not found.');
    }

    const existing = { activityId, ...snap.data() };
    const perms = getActivityPermissionsForUser(existing, activeUser.uid);

    if (!perms.isOwner && !perms.permissions.questionGeneration) {
      throw new Error('Unauthorized: Question Generation permission is required to modify questions.');
    }

    let nextParts = Array.isArray(parts) ? parts : (existing.parts || []);
    let nextSections = Array.isArray(sections) ? sections : (existing.sections || []);

    if (!perms.isOwner && !perms.permissions.edit) {
      const check = validateAppendOnlyQuestionsUpdate(existing, nextParts, nextSections);
      if (!check.valid) {
        throw new Error(`Unauthorized: ${check.error}`);
      }
      const merged = mergeAppendOnlyQuestions(existing, nextParts, nextSections);
      nextParts = merged.mergedParts;
      nextSections = merged.mergedSections;
    }

    const normalized = normalizeTimePayload({
      parts: nextParts,
      sections: nextSections,
      partMode: perms.isOwner || perms.permissions.edit ? (partMode || existing.partMode || 'parts') : (existing.partMode || 'parts')
    });

    const updatePayload = sanitizeFirestorePayload({
      parts: normalized.parts,
      sections: normalized.sections,
      partMode: normalized.partMode,
      updatedAt: now,
      lastModifiedByUid: activeUser.uid,
      lastModifiedByName: activeUser.displayName || activeUser.email || 'Admin'
    });

    tx.update(docRef, updatePayload);
    return {
      ...existing,
      ...updatePayload,
      activityId
    };
  });

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(saved));
  } catch {
    // Ignore
  }

  await recordActivityAuditLog(activityId, {
    action: 'questions_saved',
    actorUid: activeUser.uid,
    actorName: activeUser.displayName || activeUser.email || 'Admin',
    actorEmail: activeUser.email || '',
    details: 'Updated activity questions'
  });

  return saved;
};

/**
 * Scoped, permission-checked API to save Participant Form configuration.
 * Enforces Participant Form Generation permission and Edit permission for modifying/deleting saved fields.
 */
export const saveParticipantFormForActivity = async (activityId, participantForm, user) => {
  if (!activityId) throw new Error('Activity ID is required.');
  const activeUser = user || auth.currentUser;
  if (!activeUser?.uid) throw new Error('Authentication required.');

  const now = new Date().toISOString();
  const docRef = doc(db, 'activities', activityId);

  const saved = await runTransaction(db, async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists()) {
      throw new Error('Activity not found.');
    }

    const existing = { activityId, ...snap.data() };
    const perms = getActivityPermissionsForUser(existing, activeUser.uid);

    if (!perms.isOwner && !perms.permissions.participantFormGeneration) {
      throw new Error('Unauthorized: Participant Form Generation permission is required to configure the participant form.');
    }

    const incomingFields = Array.isArray(participantForm) ? participantForm : [];
    let finalFields = incomingFields;

    if (!perms.isOwner && !perms.permissions.edit) {
      const existingFields = Array.isArray(existing.participantForm) ? existing.participantForm : [];
      const incomingMap = new Map(incomingFields.filter(Boolean).map((f) => [String(f.id || ''), f]));
      const existingIds = new Set(existingFields.map((f) => String(f?.id || '')));

      // Preserve all existing fields in place and only validate modifications to ones present in incomingFields
      const mergedExisting = existingFields.map((oldF) => {
        const key = String(oldF?.id || '');
        const match = incomingMap.get(key);
        if (match) {
          const check = validateAppendOnlyParticipantFormUpdate([oldF], [match]);
          if (!check.valid) {
            throw new Error(`Unauthorized: ${check.error}`);
          }
        }
        return oldF;
      });
      const appended = incomingFields.filter((f) => f && !existingIds.has(String(f.id || '')));
      finalFields = [...mergedExisting, ...appended];
    }

    const updatePayload = sanitizeFirestorePayload({
      participantForm: finalFields,
      updatedAt: now,
      lastModifiedByUid: activeUser.uid,
      lastModifiedByName: activeUser.displayName || activeUser.email || 'Admin'
    });

    tx.update(docRef, updatePayload);
    return {
      ...existing,
      ...updatePayload,
      activityId
    };
  });

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(saved));
  } catch {
    // Ignore
  }

  await recordActivityAuditLog(activityId, {
    action: 'participant_form_saved',
    actorUid: activeUser.uid,
    actorName: activeUser.displayName || activeUser.email || 'Admin',
    actorEmail: activeUser.email || '',
    details: 'Updated participant details form'
  });

  return saved;
};

/**
 * Allows a sub-admin with Participant Form Generation permission to move a draft
 * activity to the Share Link stage (published) without granting unrelated edit rights.
 */
export const publishActivityBySubAdmin = async (activityId, user) => {
  if (!activityId) throw new Error('Activity ID is required.');
  const activeUser = user || auth.currentUser;
  if (!activeUser?.uid) throw new Error('Authentication required.');

  const now = new Date().toISOString();
  const docRef = doc(db, 'activities', activityId);
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const shareUrl = origin ? `${origin}/activity/${activityId}` : `/activity/${activityId}`;

  const saved = await runTransaction(db, async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists()) {
      throw new Error('Activity not found.');
    }
    const existing = { activityId, ...snap.data() };
    const perms = getActivityPermissionsForUser(existing, activeUser.uid);
    if (!perms.isOwner && !perms.permissions.participantFormGeneration) {
      throw new Error('Unauthorized: Participation Form Generation permission is required to move to Share Link.');
    }
    if (String(existing.status || '').toLowerCase() === 'published') {
      return existing;
    }

    const patch = sanitizeFirestorePayload({
      status: 'published',
      shareUrl: existing.shareUrl || shareUrl,
      publishedAt: existing.publishedAt || now,
      updatedAt: now,
      lastModifiedByUid: activeUser.uid,
      lastModifiedByName: activeUser.displayName || activeUser.email || 'Admin'
    });
    tx.update(docRef, patch);
    return { ...existing, ...patch, activityId };
  });

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(saved));
  } catch {
    // Ignore
  }

  return saved;
};

/**
 * Scoped, permission-checked API to save Basic Information configuration.
 * Requires Owner or Edit permission. Preserves existing questions if caller lacks Question Generation.
 */
export const saveBasicInfoForActivity = async (activityId, basicInfoData, user) => {
  if (!activityId) throw new Error('Activity ID is required.');
  const activeUser = user || auth.currentUser;
  if (!activeUser?.uid) throw new Error('Authentication required.');

  const now = new Date().toISOString();
  const docRef = doc(db, 'activities', activityId);

  const saved = await runTransaction(db, async (tx) => {
    const snap = await tx.get(docRef);
    if (!snap.exists()) {
      throw new Error('Activity not found.');
    }

    const existing = { activityId, ...snap.data() };
    const perms = getActivityPermissionsForUser(existing, activeUser.uid);

    if (!perms.isOwner && !perms.permissions.edit) {
      throw new Error('Unauthorized: Edit permission is required to modify Basic Information.');
    }

    const normalized = normalizeTimePayload(basicInfoData);
    const updateFields = {};
    BASIC_INFO_KEYS.forEach((key) => {
      if (normalized[key] !== undefined) {
        updateFields[key] = normalized[key];
      }
    });

    // Preserve parts/sections metadata updates without wiping questions
    if (Array.isArray(normalized.parts)) {
      const existingPartsMap = new Map((existing.parts || []).map((p) => [p?.id, p]));
      updateFields.parts = normalized.parts.map((p) => {
        const oldP = existingPartsMap.get(p?.id);
        return {
          ...p,
          questions: oldP?.questions || p?.questions || []
        };
      });
    }
    if (Array.isArray(normalized.sections)) {
      const existingSecMap = new Map((existing.sections || []).map((s) => [s?.id, s]));
      updateFields.sections = normalized.sections.map((s) => {
        const oldSec = existingSecMap.get(s?.id);
        const oldPartMap = new Map((oldSec?.parts || []).map((p) => [p?.id, p]));
        return {
          ...s,
          parts: (s.parts || []).map((p) => {
            const oldP = oldPartMap.get(p?.id);
            return {
              ...p,
              questions: oldP?.questions || p?.questions || []
            };
          })
        };
      });
    }

    // Only Owner can update adminName display field
    if (perms.isOwner && basicInfoData.adminName !== undefined) {
      updateFields.adminName = basicInfoData.adminName;
      updateFields.ownerName = basicInfoData.adminName;
    }

    const rescheduleMeta = computeRescheduleMetadata(existing, normalized.startTime, now);
    updateFields.scheduleVersion = rescheduleMeta.scheduleVersion;
    if (rescheduleMeta.isReschedule) {
      updateFields.rescheduledAt = rescheduleMeta.rescheduledAt;
      updateFields.previousStartTime = rescheduleMeta.previousStartTime;
      updateFields.rescheduledFromActive = true;
    }

    const cleanUpdate = sanitizeFirestorePayload({
      ...updateFields,
      updatedAt: now,
      lastModifiedByUid: activeUser.uid,
      lastModifiedByName: activeUser.displayName || activeUser.email || 'Admin'
    });

    tx.update(docRef, cleanUpdate);
    return {
      ...existing,
      ...cleanUpdate,
      activityId
    };
  });

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(saved));
  } catch {
    // Ignore
  }

  await recordActivityAuditLog(activityId, {
    action: 'basic_info_updated',
    actorUid: activeUser.uid,
    actorName: activeUser.displayName || activeUser.email || 'Admin',
    actorEmail: activeUser.email || '',
    details: 'Updated activity basic information and schedule'
  });

  return saved;
};

/**
 * Finalize activity document with permanent share URL (Owner only).
 * @param {string} activityId 
 * @param {object} fullPayload 
 * @param {object|null} [user]
 * @returns {Promise<object>} Published payload with permanent URL
 */
export const publishActivity = async (activityId, fullPayload, user = null) => {
  const activeUser = user || auth.currentUser;
  const origin = window.location.origin;
  const permanentUrl = `${origin}/activity/${activityId}`;
  const now = new Date().toISOString();
  const normalizedData = normalizeTimePayload(fullPayload);

  const rawPayload = {
    ...normalizedData,
    activityId,
    shareUrl: permanentUrl,
    status: 'published',
    updatedAt: now
  };

  let finalPayload = sanitizeFirestorePayload(rawPayload);

  try {
    const docRef = doc(db, 'activities', activityId);
    finalPayload = await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      if (snap.exists()) {
        const existing = { activityId, ...snap.data() };
        const actorUid = activeUser?.uid || fullPayload.adminUid;
        if (!isActivityOwner(existing, actorUid)) {
          throw new Error('Unauthorized: Only the Primary Admin / Owner can publish this activity.');
        }

        const concludePublishedAdminPerms = (actObj) => {
          const nextPermsMap = {};
          if (actObj.adminPermissions && typeof actObj.adminPermissions === 'object') {
            Object.entries(actObj.adminPermissions).forEach(([uid, perms]) => {
              nextPermsMap[uid] = {
                ...(perms || {}),
                questionGeneration: false,
                participantFormGeneration: false
              };
            });
          }
          const nextAdmins = Array.isArray(actObj.admins)
            ? actObj.admins.map((adm) =>
                adm
                  ? {
                      ...adm,
                      permissions: {
                        ...(adm.permissions || {}),
                        questionGeneration: false,
                        participantFormGeneration: false
                      }
                    }
                  : adm
              )
            : [];
          return { adminPermissions: nextPermsMap, admins: nextAdmins };
        };

        const merged = preserveAuthoritativeAdminFields(existing, {
          ...existing,
          ...finalPayload,
          shareUrl: existing.shareUrl || permanentUrl,
          status: 'published',
          updatedAt: now
        });
        const concluded = concludePublishedAdminPerms(merged);
        const cleanMerged = sanitizeFirestorePayload({
          ...merged,
          adminPermissions: concluded.adminPermissions,
          admins: concluded.admins
        });
        tx.set(docRef, cleanMerged, { merge: true });
        return cleanMerged;
      } else {
        const ownerUid = activeUser?.uid || finalPayload.ownerUid || finalPayload.adminUid || '';
        const newDoc = sanitizeFirestorePayload({
          ...finalPayload,
          ownerUid,
          ownerEmail: finalPayload.ownerEmail || activeUser?.email || '',
          ownerName: finalPayload.ownerName || finalPayload.adminName || activeUser?.displayName || '',
          adminUid: finalPayload.adminUid || ownerUid,
          adminUids: Array.isArray(finalPayload.adminUids) ? finalPayload.adminUids : [],
          admins: Array.isArray(finalPayload.admins) ? finalPayload.admins : [],
          adminPermissions: finalPayload.adminPermissions || {}
        });
        tx.set(docRef, newDoc, { merge: true });
        return newDoc;
      }
    });

    if (import.meta.env?.DEV) {
      console.log(`[Task Grade Firebase] Activity published. Activity ID: ${activityId}`);
    }
  } catch (err) {
    if (err.message?.startsWith('Unauthorized:')) {
      throw err;
    }
    console.warn("Firestore activity publish write notice:", err.message);
    if (err.message && err.message.includes('exceeds the maximum allowed size')) {
      try {
        const slimmedPayload = slimLargeDataUrls(finalPayload);
        const docRef = doc(db, 'activities', activityId);
        await setDoc(docRef, slimmedPayload, { merge: true });
        finalPayload = slimmedPayload;
      } catch (retryErr) {
        console.error("Firestore publish retry failed:", retryErr.message);
        throw new Error("Activity contains documents that are too large for Firestore. Please upload smaller PDFs/images under 1MB.", { cause: retryErr });
      }
    } else if (err.code !== 'unavailable' && !String(err.message || '').toLowerCase().includes('offline')) {
      throw new Error(err.message || 'Failed to publish activity to database. Please try again.', { cause: err });
    }
  }

  try {
    const summaryRef = doc(db, 'activities', activityId, 'participantStats', 'summary');
    const summarySnap = await getDoc(summaryRef);
    if (!summarySnap.exists()) {
      await setDoc(summaryRef, {
        count: 0,
        reconciled: true,
        migrating: false,
        updatedAt: new Date().toISOString()
      });
    }
  } catch {
    // Non-fatal if offline or rules not yet deployed
  }

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(finalPayload));
  } catch {
    // Ignore quota issues
  }

  invalidateAdminActivitiesCache();
  return finalPayload;
};

/**
 * Updates an existing activity in-place while strictly preserving its original ID,
 * permanent share URL, creation metadata, participant submissions, and enforcing
 * per-activity Owner & 4-permission backend authorization.
 * @param {string} activityId 
 * @param {object} updatedData 
 * @param {object} user 
 * @returns {Promise<object>} Updated payload
 */
export const updateExistingActivity = async (activityId, updatedData, user) => {
  if (!activityId) throw new Error("Activity ID is required for updating.");

  const activeUser = user || auth.currentUser;
  if (!activeUser?.uid) {
    throw new Error("Unauthorized: Authentication is required to update an activity.");
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const permanentUrl = updatedData.shareUrl || `${origin}/activity/${activityId}`;
  const now = new Date().toISOString();
  const normalizedData = normalizeTimePayload(updatedData);

  let finalPayload = sanitizeFirestorePayload({
    ...normalizedData,
    activityId,
    shareUrl: permanentUrl,
    updatedAt: now
  });

  try {
    const docRef = doc(db, 'activities', activityId);
    finalPayload = await runTransaction(db, async (tx) => {
      const snap = await tx.get(docRef);
      if (snap.exists()) {
        const existing = { activityId, ...snap.data() };
        const authCheck = validateAdminActivityMutation(existing, finalPayload, activeUser.uid);
        if (!authCheck.allowed) {
          throw new Error(authCheck.error);
        }

        const isOwner = authCheck.isOwner;
        const rescheduleMeta = computeRescheduleMetadata(existing, normalizedData.startTime, now);
        let nextDoc;

        if (isOwner) {
          nextDoc = preserveAuthoritativeAdminFields(existing, {
            ...existing,
            ...finalPayload,
            adminName: updatedData.adminName || existing.adminName,
            ownerName: updatedData.adminName || existing.ownerName || existing.adminName,
            scheduleVersion: rescheduleMeta.scheduleVersion,
            ...(rescheduleMeta.isReschedule
              ? {
                  rescheduledAt: rescheduleMeta.rescheduledAt,
                  previousStartTime: rescheduleMeta.previousStartTime,
                  rescheduledFromActive: true
                }
              : {})
          });
        } else {
          // For additional admins, merge ONLY fields they are permitted to modify onto authoritative doc
          const perms = authCheck.permissions;
          const partialUpdates = {
            updatedAt: now,
            lastModifiedByUid: activeUser.uid,
            lastModifiedByName: activeUser.displayName || activeUser.email || 'Admin'
          };

          if (perms.edit) {
            BASIC_INFO_KEYS.forEach((key) => {
              if (finalPayload[key] !== undefined) {
                partialUpdates[key] = finalPayload[key];
              }
            });
            partialUpdates.scheduleVersion = rescheduleMeta.scheduleVersion;
            if (rescheduleMeta.isReschedule) {
              partialUpdates.rescheduledAt = rescheduleMeta.rescheduledAt;
              partialUpdates.previousStartTime = rescheduleMeta.previousStartTime;
              partialUpdates.rescheduledFromActive = true;
            }
          }

          if (perms.questionGeneration) {
            if (perms.edit) {
              if (finalPayload.parts !== undefined) partialUpdates.parts = finalPayload.parts;
              if (finalPayload.sections !== undefined) partialUpdates.sections = finalPayload.sections;
            } else {
              const merged = mergeAppendOnlyQuestions(existing, finalPayload.parts || [], finalPayload.sections || []);
              partialUpdates.parts = merged.mergedParts;
              partialUpdates.sections = merged.mergedSections;
            }
          }

          if (perms.participantFormGeneration) {
            if (perms.edit) {
              if (finalPayload.participantForm !== undefined) {
                partialUpdates.participantForm = finalPayload.participantForm;
              }
            } else if (finalPayload.participantForm !== undefined) {
              const existingFields = Array.isArray(existing.participantForm) ? existing.participantForm : [];
              const existingIds = new Set(existingFields.map((f) => String(f?.id || '')));
              const appended = (finalPayload.participantForm || []).filter((f) => f && !existingIds.has(String(f.id || '')));
              partialUpdates.participantForm = [...existingFields, ...appended];
            }
          }

          nextDoc = {
            ...existing,
            ...partialUpdates,
            activityId
          };
        }

        const cleanNext = sanitizeFirestorePayload(nextDoc);
        tx.set(docRef, cleanNext, { merge: true });
        return cleanNext;
      } else {
        // Fallback if doc only existed locally
        if (!isAuthorizedActivityAdmin(updatedData, activeUser.uid)) {
          throw new Error('Unauthorized: You do not have permission to modify this activity.');
        }
        const cleanDoc = sanitizeFirestorePayload(finalPayload);
        tx.set(docRef, cleanDoc, { merge: true });
        return cleanDoc;
      }
    });

    if (import.meta.env?.DEV) {
      console.log(`[Task Grade Firebase] Activity updated. Activity ID: ${activityId}`);
    }
  } catch (err) {
    if (err.message?.startsWith('Unauthorized:')) {
      throw err;
    }
    console.warn("Firestore activity update notice:", err.message);
    if (err.message && err.message.includes('exceeds the maximum allowed size')) {
      try {
        const slimmedPayload = slimLargeDataUrls(finalPayload);
        const docRef = doc(db, 'activities', activityId);
        await setDoc(docRef, slimmedPayload, { merge: true });
        finalPayload = slimmedPayload;
      } catch (retryErr) {
        console.error("Firestore update retry failed:", retryErr.message);
        throw new Error("Activity contains documents that are too large for Firestore. Please upload smaller PDFs/images under 1MB.", { cause: retryErr });
      }
    } else {
      throw err;
    }
  }

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(finalPayload));
  } catch {
    // Ignore quota issues
  }

  invalidateAdminActivitiesCache();
  return finalPayload;
};

/**
 * Fetch an activity by ID from Firestore or local cache
 * @param {string} activityId 
 * @returns {Promise<object|null>}
 */
export const getActivityById = async (activityId) => {
  if (!activityId) return null;

  let localData = null;
  try {
    const raw = localStorage.getItem(`quizora_activity_${activityId}`);
    if (raw) localData = JSON.parse(raw);
  } catch {
    // Ignore JSON error
  }

  try {
    const docRef = doc(db, 'activities', activityId);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      const freshData = { activityId, ...snap.data() };
      try {
        localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(freshData));
      } catch {
        // Ignore quota error
      }
      return freshData;
    }
    try {
      localStorage.removeItem(`quizora_activity_${activityId}`);
    } catch {
      // Ignore
    }
    return null;
  } catch (err) {
    console.warn("Firestore getActivityById notice:", err.message);
    return localData;
  }
};

/**
 * Real-time subscription to a single activity document so permission updates and
 * multi-admin changes take effect immediately across all connected admins.
 * @param {string} activityId
 * @param {function(object|null): void} callback
 * @returns {function(): void} unsubscribe
 */
export const subscribeActivityById = (activityId, callback) => {
  if (!activityId || typeof callback !== 'function') return () => {};

  try {
    const docRef = doc(db, 'activities', activityId);
    return onSnapshot(
      docRef,
      (snap) => {
        if (snap.exists()) {
          const freshData = { activityId, ...snap.data() };
          try {
            localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(freshData));
          } catch {
            // Ignore quota
          }
          callback(freshData);
        } else {
          try {
            localStorage.removeItem(`quizora_activity_${activityId}`);
          } catch {
            // Ignore
          }
          callback(null);
        }
      },
      (err) => {
        console.warn('subscribeActivityById notice:', err.message);
      }
    );
  } catch (err) {
    console.warn('subscribeActivityById setup error:', err.message);
    return () => {};
  }
};
