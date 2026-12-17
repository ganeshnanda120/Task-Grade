import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  runTransaction,
  setDoc,
  updateDoc,
  where
} from 'firebase/firestore';
import { auth, db } from '../firebase.js';
import {
  ACTIVITY_PERMISSIONS,
  hasActivityPermission
} from './activityPermissionService.js';
import { sanitizeFirestorePayload } from './activityService.js';
import { getSubmissionEvaluationStatus } from './evaluationService.js';

export const SHARE_TYPES = {
  COMMON: 'COMMON',
  INDIVIDUAL: 'INDIVIDUAL'
};

export const VISIBILITY_MODES = {
  UNCHECKED: 'UNCHECKED',
  CHECKED: 'CHECKED',
  BOTH: 'BOTH'
};

export const EDITING_PERMISSIONS = {
  VIEW_ONLY: 'VIEW_ONLY',
  ALLOW_CHANGES: 'ALLOW_CHANGES'
};

export const SHARE_STATUS = {
  ACTIVE: 'ACTIVE',
  REVOKED: 'REVOKED',
  EXPIRED: 'EXPIRED'
};

export const EDIT_LEASE_DURATION_MS = 3 * 60 * 1000; // 3 minutes

const LOCAL_SHARE_URL_CACHE_KEY = 'taskgrade_share_urls_v1';

/**
 * Pure-JS SHA-256 fallback when crypto.subtle is unavailable (e.g. non-HTTPS LAN preview).
 */
const sha256FallbackHex = (input) => {
  const utf8 = unescape(encodeURIComponent(input));
  const words = [];
  for (let i = 0; i < utf8.length; i++) {
    words[i >> 2] |= (utf8.charCodeAt(i) & 0xff) << (24 - (i % 4) * 8);
  }
  const bitLen = utf8.length * 8;
  words[bitLen >> 5] |= 0x80 << (24 - (bitLen % 32));
  words[(((bitLen + 64) >> 9) << 4) + 15] = bitLen;

  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ];
  let H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ];
  const rightRotate = (n, x) => (x >>> n) | (x << (32 - n));
  const W = new Array(64);
  for (let i = 0; i < words.length; i += 16) {
    let [a, b, c, d, e, f, g, h] = H;
    for (let t = 0; t < 64; t++) {
      if (t < 16) {
        W[t] = words[i + t] | 0;
      } else {
        const s0 = rightRotate(7, W[t - 15]) ^ rightRotate(18, W[t - 15]) ^ (W[t - 15] >>> 3);
        const s1 = rightRotate(17, W[t - 2]) ^ rightRotate(19, W[t - 2]) ^ (W[t - 2] >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) | 0;
      }
      const S1 = rightRotate(6, e) ^ rightRotate(11, e) ^ rightRotate(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[t] + W[t]) | 0;
      const S0 = rightRotate(2, a) ^ rightRotate(13, a) ^ rightRotate(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    H = [
      (H[0] + a) | 0, (H[1] + b) | 0, (H[2] + c) | 0, (H[3] + d) | 0,
      (H[4] + e) | 0, (H[5] + f) | 0, (H[6] + g) | 0, (H[7] + h) | 0
    ];
  }
  return H.map((v) => (v >>> 0).toString(16).padStart(8, '0')).join('');
};

export const generateSecureShareToken = () => {
  const bytes = new Uint8Array(32);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

export const hashShareToken = async (rawToken) => {
  const normalized = String(rawToken || '').trim();
  if (!normalized) return '';
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle?.digest) {
    try {
      const encoded = new TextEncoder().encode(normalized);
      const digest = await globalThis.crypto.subtle.digest('SHA-256', encoded);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      return sha256FallbackHex(normalized);
    }
  }
  return sha256FallbackHex(normalized);
};

export const buildShareUrl = (shareType, rawToken) => {
  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://taskgrade.app';
  const prefix = shareType === SHARE_TYPES.INDIVIDUAL ? '/shared-paper/' : '/shared-papers/';
  return `${origin}${prefix}${encodeURIComponent(rawToken)}`;
};

const cacheCreatorShareUrl = (tokenHash, shareUrl) => {
  if (typeof window === 'undefined' || !window.localStorage || !tokenHash || !shareUrl) return;
  try {
    const existing = JSON.parse(window.localStorage.getItem(LOCAL_SHARE_URL_CACHE_KEY) || '{}');
    existing[tokenHash] = shareUrl;
    window.localStorage.setItem(LOCAL_SHARE_URL_CACHE_KEY, JSON.stringify(existing));
  } catch {
    // Ignore storage quota errors
  }
};

export const getCachedCreatorShareUrl = (tokenHash) => {
  if (typeof window === 'undefined' || !window.localStorage || !tokenHash) return '';
  try {
    const existing = JSON.parse(window.localStorage.getItem(LOCAL_SHARE_URL_CACHE_KEY) || '{}');
    return String(existing[tokenHash] || '');
  } catch {
    return '';
  }
};

export const normalizeVisibilityMode = (mode) => {
  if (mode === VISIBILITY_MODES.UNCHECKED) return VISIBILITY_MODES.UNCHECKED;
  if (mode === VISIBILITY_MODES.CHECKED) return VISIBILITY_MODES.CHECKED;
  return VISIBILITY_MODES.BOTH;
};

export const normalizeEditingPermission = (perm) => {
  if (perm === EDITING_PERMISSIONS.ALLOW_CHANGES) return EDITING_PERMISSIONS.ALLOW_CHANGES;
  return EDITING_PERMISSIONS.VIEW_ONLY;
};

export const isShareExpired = (share, nowMs = Date.now()) => {
  if (!share) return true;
  if (share.status === SHARE_STATUS.EXPIRED) return true;
  if (share.expiresAtMs && Number(share.expiresAtMs) <= nowMs) return true;
  return false;
};

export const resolveEffectiveShareStatus = (share, nowMs = Date.now()) => {
  if (!share) return SHARE_STATUS.REVOKED;
  if (share.status === SHARE_STATUS.REVOKED) return SHARE_STATUS.REVOKED;
  if (isShareExpired(share, nowMs)) return SHARE_STATUS.EXPIRED;
  return SHARE_STATUS.ACTIVE;
};

export const canViewSubmissionUnderShare = (share, submission, activity = null) => {
  if (!share || !submission) return false;
  if (resolveEffectiveShareStatus(share) !== SHARE_STATUS.ACTIVE) return false;
  if (String(share.activityId) !== String(submission.activityId)) return false;
  if (submission.isDeleted === true || submission.deletedAt) return false;

  if (share.shareType === SHARE_TYPES.INDIVIDUAL) {
    return (
      String(share.submissionId) === String(submission.submissionId) &&
      (!share.participantId || String(share.participantId) === String(submission.userUid))
    );
  }

  const evalStatus = getSubmissionEvaluationStatus(submission, activity);
  const visibility = normalizeVisibilityMode(share.visibilityMode);
  if (visibility === VISIBILITY_MODES.UNCHECKED) {
    return evalStatus !== 'completed';
  }
  if (visibility === VISIBILITY_MODES.CHECKED) {
    return evalStatus === 'completed';
  }
  return true;
};

export const canEditSubmissionUnderShare = (share, submission, activity = null) => {
  if (!canViewSubmissionUnderShare(share, submission, activity)) return false;
  if (normalizeEditingPermission(share.editingPermission) !== EDITING_PERMISSIONS.ALLOW_CHANGES) {
    return false;
  }
  if (
    share.shareType === SHARE_TYPES.COMMON &&
    normalizeVisibilityMode(share.visibilityMode) === VISIBILITY_MODES.CHECKED
  ) {
    return false;
  }
  return true;
};

/**
 * Records an immutable audit event for answer sheet sharing & collaborative evaluation.
 * Never stores raw sharing tokens or passwords.
 */
export const recordShareAuditEvent = async ({
  activityId,
  submissionId = null,
  shareId = null,
  eventType,
  actorUid,
  actorName = '',
  details = {}
}) => {
  if (!activityId || !eventType || !actorUid) return;
  try {
    const logId = `saudit_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const payload = sanitizeFirestorePayload({
      logId,
      activityId,
      submissionId: submissionId || null,
      shareId: shareId || null,
      eventType,
      actorUid,
      actorName: actorName || 'User',
      timestamp: new Date().toISOString(),
      timestampMs: Date.now(),
      details
    });
    await setDoc(doc(db, 'activities', activityId, 'shareAuditLogs', logId), payload);
  } catch (err) {
    console.warn('Share audit log warning:', err?.message || err);
  }
};

const assertAdminEvaluationAuth = async (activityId, fallbackActivity = null) => {
  const uid = auth.currentUser?.uid;
  if (!uid) {
    throw new Error('Unauthorized: Authentication is required.');
  }
  const snap = await getDoc(doc(db, 'activities', activityId));
  const activity = snap.exists() ? { activityId, ...snap.data() } : fallbackActivity;
  if (!activity || !hasActivityPermission(activity, uid, ACTIVITY_PERMISSIONS.EVALUATION)) {
    throw new Error('Unauthorized: Evaluation permission is required to manage sharing links.');
  }
  return activity;
};

/**
 * Creates a COMMON or INDIVIDUAL answer sheet sharing link.
 */
export const createAnswerSheetShare = async ({
  shareType,
  activity,
  visibilityMode = VISIBILITY_MODES.BOTH,
  editingPermission = EDITING_PERMISSIONS.VIEW_ONLY,
  submission = null,
  expiresAtMs = null,
  creator = {}
}) => {
  const activityId = activity?.activityId;
  if (!activityId) throw new Error('Activity ID is required.');
  const authActivity = await assertAdminEvaluationAuth(activityId, activity);

  const normalizedType =
    shareType === SHARE_TYPES.INDIVIDUAL ? SHARE_TYPES.INDIVIDUAL : SHARE_TYPES.COMMON;

  if (normalizedType === SHARE_TYPES.INDIVIDUAL && !submission?.submissionId) {
    throw new Error('A valid participant submission is required for an individual link.');
  }

  const rawToken = generateSecureShareToken();
  const tokenHash = await hashShareToken(rawToken);
  const now = new Date().toISOString();
  const actorUid = creator.uid || auth.currentUser?.uid;
  const actorName = creator.name || auth.currentUser?.displayName || auth.currentUser?.email || 'Admin';

  const normalizedVisibility =
    normalizedType === SHARE_TYPES.INDIVIDUAL
      ? VISIBILITY_MODES.BOTH
      : normalizeVisibilityMode(visibilityMode);

  // Only Checked Answers cannot allow modifications (Part 3 Option 2)
  const normalizedEditing =
    normalizedVisibility === VISIBILITY_MODES.CHECKED
      ? EDITING_PERMISSIONS.VIEW_ONLY
      : normalizeEditingPermission(editingPermission);

  const participantName =
    submission?.participantData?.Name ||
    submission?.participantDetails?.Name ||
    submission?.participantName ||
    'Participant';

  const shareDoc = sanitizeFirestorePayload({
    shareId: tokenHash,
    tokenHash,
    shareType: normalizedType,
    activityId,
    activityTitle: authActivity.title || activity.title || 'Untitled Activity',
    participantId: normalizedType === SHARE_TYPES.INDIVIDUAL ? (submission.userUid || null) : null,
    participantName: normalizedType === SHARE_TYPES.INDIVIDUAL ? participantName : null,
    submissionId: normalizedType === SHARE_TYPES.INDIVIDUAL ? submission.submissionId : null,
    visibilityMode: normalizedVisibility,
    editingPermission: normalizedEditing,
    status: SHARE_STATUS.ACTIVE,
    createdBy: actorUid,
    createdByName: actorName,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: null,
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
    expiresAtMs: expiresAtMs || null
  });

  await setDoc(doc(db, 'answerSheetShares', tokenHash), shareDoc);

  const shareUrl = buildShareUrl(normalizedType, rawToken);
  cacheCreatorShareUrl(tokenHash, shareUrl);

  await recordShareAuditEvent({
    activityId,
    submissionId: shareDoc.submissionId,
    shareId: tokenHash,
    eventType: 'SHARE_LINK_CREATED',
    actorUid,
    actorName,
    details: {
      shareType: normalizedType,
      visibilityMode: normalizedVisibility,
      editingPermission: normalizedEditing
    }
  });

  return {
    share: shareDoc,
    shareUrl
  };
};

/**
 * Updates permissions on an existing share link while keeping the URL/token stable.
 */
export const updateAnswerSheetSharePermissions = async (
  shareId,
  { visibilityMode, editingPermission, actor = {} }
) => {
  if (!shareId) throw new Error('Share ID is required.');
  const shareRef = doc(db, 'answerSheetShares', shareId);
  const snap = await getDoc(shareRef);
  if (!snap.exists()) throw new Error('Sharing link not found.');
  const current = snap.data();

  await assertAdminEvaluationAuth(current.activityId);

  const nextVisibility =
    current.shareType === SHARE_TYPES.INDIVIDUAL
      ? VISIBILITY_MODES.BOTH
      : normalizeVisibilityMode(visibilityMode ?? current.visibilityMode);

  const nextEditing =
    nextVisibility === VISIBILITY_MODES.CHECKED
      ? EDITING_PERMISSIONS.VIEW_ONLY
      : normalizeEditingPermission(editingPermission ?? current.editingPermission);

  const now = new Date().toISOString();
  await updateDoc(shareRef, {
    visibilityMode: nextVisibility,
    editingPermission: nextEditing,
    updatedAt: now
  });

  const actorUid = actor.uid || auth.currentUser?.uid;
  const actorName = actor.name || auth.currentUser?.displayName || 'Admin';

  await recordShareAuditEvent({
    activityId: current.activityId,
    submissionId: current.submissionId || null,
    shareId,
    eventType: 'SHARE_PERMISSIONS_UPDATED',
    actorUid,
    actorName,
    details: {
      previousVisibility: current.visibilityMode,
      newVisibility: nextVisibility,
      previousEditing: current.editingPermission,
      newEditing: nextEditing
    }
  });

  return {
    ...current,
    visibilityMode: nextVisibility,
    editingPermission: nextEditing,
    updatedAt: now
  };
};

/**
 * Revokes an active sharing link immediately.
 */
export const revokeAnswerSheetShare = async (shareId, actor = {}) => {
  if (!shareId) throw new Error('Share ID is required.');
  const shareRef = doc(db, 'answerSheetShares', shareId);
  const snap = await getDoc(shareRef);
  if (!snap.exists()) throw new Error('Sharing link not found.');
  const current = snap.data();

  await assertAdminEvaluationAuth(current.activityId);

  const now = new Date().toISOString();
  await updateDoc(shareRef, {
    status: SHARE_STATUS.REVOKED,
    revokedAt: now,
    revokedBy: actor.uid || auth.currentUser?.uid,
    updatedAt: now
  });

  await recordShareAuditEvent({
    activityId: current.activityId,
    submissionId: current.submissionId || null,
    shareId,
    eventType: 'SHARE_LINK_REVOKED',
    actorUid: actor.uid || auth.currentUser?.uid,
    actorName: actor.name || auth.currentUser?.displayName || 'Admin',
    details: { shareType: current.shareType }
  });

  return { ...current, status: SHARE_STATUS.REVOKED, revokedAt: now, updatedAt: now };
};

/**
 * Lists all sharing links for an activity (for the Sharing Management UI).
 */
export const listActivityAnswerSheetShares = async (activityId) => {
  if (!activityId) return [];
  const q = query(
    collection(db, 'answerSheetShares'),
    where('activityId', '==', activityId)
  );
  const snap = await getDocs(q);
  const items = snap.docs.map((d) => ({ shareId: d.id, ...d.data() }));
  return items.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
};

export const subscribeActivityShareAuditLogs = (activityId, onUpdate) => {
  if (!activityId) return () => {};
  const q = query(collection(db, 'activities', activityId, 'shareAuditLogs'));
  return onSnapshot(
    q,
    (snap) => {
      const items = snap.docs
        .map((d) => ({ logId: d.id, ...d.data() }))
        .sort((a, b) => Number(b.timestampMs || 0) - Number(a.timestampMs || 0));
      onUpdate(items);
    },
    () => onUpdate([])
  );
};

/**
 * Validates a raw sharing token for an authenticated recipient, registers/refreshes their
 * Firestore sharedAccess session grant, and loads authorized activity & submission(s).
 */
export const resolveAndLoadSharedPapers = async ({
  rawToken,
  expectedShareType = null,
  user
}) => {
  if (!user?.uid) {
    throw new Error('Authentication required: Please sign in to Task Grade to view shared answer sheets.');
  }
  const tokenHash = await hashShareToken(rawToken);
  if (!tokenHash) {
    throw new Error('Invalid sharing link: Missing token.');
  }

  const shareRef = doc(db, 'answerSheetShares', tokenHash);
  const shareSnap = await getDoc(shareRef);
  if (!shareSnap.exists()) {
    throw new Error('This sharing link is invalid or does not exist.');
  }

  const share = { shareId: shareSnap.id, ...shareSnap.data() };
  if (expectedShareType && share.shareType !== expectedShareType) {
    throw new Error('This sharing link type does not match the requested view.');
  }

  const effectiveStatus = resolveEffectiveShareStatus(share);
  if (effectiveStatus === SHARE_STATUS.REVOKED) {
    throw new Error('This sharing link has been revoked by the activity administrator.');
  }
  if (effectiveStatus === SHARE_STATUS.EXPIRED) {
    throw new Error('This sharing link has expired.');
  }

  // Register/refresh recipient's Firestore sharedAccess session grant (verified by Firestore Rules)
  const now = new Date().toISOString();
  await setDoc(doc(db, 'activities', share.activityId, 'sharedAccess', user.uid), {
    uid: user.uid,
    activityId: share.activityId,
    shareHash: tokenHash,
    shareType: share.shareType,
    grantedAt: now
  });

  // Update lastAccessedAt best-effort
  updateDoc(shareRef, { lastAccessedAt: now }).catch(() => {});

  const actSnap = await getDoc(doc(db, 'activities', share.activityId));
  if (!actSnap.exists()) {
    throw new Error('The activity associated with this sharing link no longer exists.');
  }
  const activity = { activityId: actSnap.id, ...actSnap.data() };

  let submissions;
  if (share.shareType === SHARE_TYPES.INDIVIDUAL) {
    const subSnap = await getDoc(doc(db, 'submissions', share.submissionId));
    if (!subSnap.exists()) {
      throw new Error('The shared participant submission could not be found.');
    }
    const sub = { submissionId: subSnap.id, ...subSnap.data() };
    if (!canViewSubmissionUnderShare(share, sub, activity)) {
      throw new Error('Access denied: This submission is not authorized by the sharing link.');
    }
    submissions = [sub];
  } else {
    const subQuery = query(
      collection(db, 'submissions'),
      where('activityId', '==', share.activityId)
    );
    const subSnap = await getDocs(subQuery);
    submissions = subSnap.docs
      .map((d) => ({ submissionId: d.id, ...d.data() }))
      .filter((sub) => canViewSubmissionUnderShare(share, sub, activity))
      .sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
  }

  await recordShareAuditEvent({
    activityId: share.activityId,
    submissionId: share.submissionId || null,
    shareId: tokenHash,
    eventType: 'SHARE_RECIPIENT_ACCESSED',
    actorUid: user.uid,
    actorName: user.displayName || user.email || 'Recipient',
    details: { shareType: share.shareType }
  });

  return {
    tokenHash,
    share,
    activity,
    submissions
  };
};

/**
 * Revalidates a share token before any read or write inside an already-open session.
 */
export const revalidateShareAccess = async (tokenHash, submission = null, { requireEdit = false } = {}) => {
  if (!tokenHash) throw new Error('Missing share authorization.');
  const shareSnap = await getDoc(doc(db, 'answerSheetShares', tokenHash));
  if (!shareSnap.exists()) {
    throw new Error('Sharing link no longer exists.');
  }
  const share = { shareId: shareSnap.id, ...shareSnap.data() };
  const status = resolveEffectiveShareStatus(share);
  if (status === SHARE_STATUS.REVOKED) {
    throw new Error('Access denied: This sharing link has been revoked.');
  }
  if (status === SHARE_STATUS.EXPIRED) {
    throw new Error('Access denied: This sharing link has expired.');
  }
  if (submission && !canViewSubmissionUnderShare(share, submission)) {
    throw new Error('Access denied: Visibility permissions no longer allow access to this paper.');
  }
  if (requireEdit && submission && !canEditSubmissionUnderShare(share, submission)) {
    throw new Error('Access denied: Editing permission is View Only or restricted.');
  }
  return share;
};

/**
 * Acquires or renews a temporary editing lease on a submission using a Firestore transaction.
 */
export const acquireSubmissionEditLease = async (
  submissionId,
  actor = {},
  { shareId = null, shareTokenHash = null } = {}
) => {
  if (!submissionId || !actor?.uid) {
    return { acquired: false, conflict: null };
  }
  if (shareTokenHash) {
    await revalidateShareAccess(shareTokenHash, null, { requireEdit: true });
  }

  const subRef = doc(db, 'submissions', submissionId);
  const nowMs = Date.now();
  const lease = {
    uid: actor.uid,
    name: actor.name || actor.email || 'Checker',
    email: actor.email || '',
    shareId: shareId || null,
    acquiredAtMs: nowMs,
    expiresAtMs: nowMs + EDIT_LEASE_DURATION_MS
  };

  return runTransaction(db, async (tx) => {
    const snap = await tx.get(subRef);
    if (!snap.exists()) throw new Error('Submission not found.');
    const data = snap.data();
    const existing = data.activeEditor;
    if (
      existing &&
      existing.uid &&
      existing.uid !== actor.uid &&
      Number(existing.expiresAtMs || 0) > nowMs
    ) {
      return {
        acquired: false,
        conflict: existing,
        evaluationVersion: Number(data.evaluationVersion || 0)
      };
    }
    tx.update(subRef, {
      activeEditor: lease,
      updatedAt: new Date(nowMs).toISOString()
    });
    return {
      acquired: true,
      conflict: null,
      lease,
      evaluationVersion: Number(data.evaluationVersion || 0)
    };
  });
};

/**
 * Releases the current user's editing lease (or force-releases a stale lock if admin).
 */
export const releaseSubmissionEditLease = async (
  submissionId,
  actorUid,
  { forceAdminRelease = false } = {}
) => {
  if (!submissionId || !actorUid) return;
  const subRef = doc(db, 'submissions', submissionId);
  try {
    await runTransaction(db, async (tx) => {
      const snap = await tx.get(subRef);
      if (!snap.exists()) return;
      const data = snap.data();
      const existing = data.activeEditor;
      if (!existing) return;
      if (forceAdminRelease || existing.uid === actorUid || Number(existing.expiresAtMs || 0) <= Date.now()) {
        tx.update(subRef, {
          activeEditor: null,
          updatedAt: new Date().toISOString()
        });
      }
    });
  } catch {
    // Best-effort lease cleanup
  }
};
