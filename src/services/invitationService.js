import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  query,
  where,
  getDocs,
  onSnapshot,
  runTransaction,
  arrayUnion
} from 'firebase/firestore';
import { db } from '../firebase.js';
import { invalidateAdminActivitiesCache } from './adminCache.js';
import {
  ACTIVITY_PERMISSIONS,
  getActivityOwnerUid,
  hasAnyPermissionEnabled,
  isActivityOwner,
  normalizeAdminPermissions,
  recordActivityAuditLog
} from './activityPermissionService.js';
import { sanitizeFirestorePayload } from './activityService.js';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Pure-JS SHA-256 fallback when crypto.subtle is unavailable (e.g., non-HTTPS LAN preview).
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

/**
 * Generates a high-entropy URL-safe cryptographic token (256-bit).
 * @returns {string}
 */
export const generateSecureInvitationToken = () => {
  const bytes = new Uint8Array(32);
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * Computes SHA-256 hex digest for an invitation token.
 * @param {string} rawToken
 * @returns {Promise<string>}
 */
export const hashInvitationToken = async (rawToken) => {
  if (!rawToken || typeof rawToken !== 'string') return '';
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle?.digest) {
    const encoded = new TextEncoder().encode(rawToken);
    const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha256FallbackHex(rawToken);
};

export const getPermissionsSignature = (permissions) => {
  const norm = normalizeAdminPermissions(permissions);
  return [
    norm.questionGeneration ? '1' : '0',
    norm.participantFormGeneration ? '1' : '0',
    norm.evaluation ? '1' : '0',
    norm.edit ? '1' : '0',
    norm.preview ? '1' : '0'
  ].join('-');
};

export const buildInvitationAdminEntries = (invitation, inviteUrl = '') => {
  if (!invitation || typeof invitation !== 'object') return [];
  const invId = invitation.invitationId || invitation.tokenHash || '';
  const defaultPerms = normalizeAdminPermissions(invitation.permissions || {});
  const resolvedUrl = inviteUrl || invitation.inviteUrl || '';
  const groupStatus = invitation.effectiveStatus || invitation.status || 'pending';

  if (invitation.invitationMode === 'email_common' && invitation.emailEntries && typeof invitation.emailEntries === 'object') {
    return Object.values(invitation.emailEntries)
      .map((entry, idx) => {
        const name = String(entry?.name || '').trim();
        const emailLower = String(entry?.emailLower || entry?.email || '').trim().toLowerCase();
        if (!name && !emailLower) return null;
        let entryStatus = entry?.status || 'pending';
        if (groupStatus === 'revoked') entryStatus = 'revoked';
        else if (groupStatus === 'expired' && entryStatus === 'pending') entryStatus = 'expired';
        return {
          id: entry.id || `${invId}_email_${idx}`,
          name: name || emailLower,
          email: entry.email || emailLower,
          emailLower,
          entryStatus,
          acceptedAt: entry.acceptedAt || null,
          acceptedByUid: entry.acceptedByUid || null,
          permissions: normalizeAdminPermissions(entry.permissions || defaultPerms),
          invitationId: invId,
          invitationMode: 'email_common',
          inviteUrl: resolvedUrl
        };
      })
      .filter(Boolean);
  }

  if (Array.isArray(invitation.invitedAdmins) && invitation.invitedAdmins.length > 0) {
    const seen = new Set();
    return invitation.invitedAdmins
      .map((entry, idx) => {
        const name = String(entry?.name || '').trim();
        if (!name) return null;
        const emailLower = String(entry?.emailLower || entry?.email || '').trim().toLowerCase();
        const dedupeKey = emailLower || name.toLowerCase();
        if (seen.has(dedupeKey)) return null;
        seen.add(dedupeKey);
        return {
          id: entry.id || `${invId}_adm_${idx}`,
          name,
          email: entry.email || '',
          emailLower,
          entryStatus: entry.status || groupStatus,
          permissions: normalizeAdminPermissions(entry.permissions || defaultPerms),
          invitationId: entry.invitationId || invId,
          invitationMode: invitation.invitationMode || 'standard',
          inviteUrl: resolvedUrl
        };
      })
      .filter(Boolean);
  }

  const rawNames =
    Array.isArray(invitation.invitedNames) && invitation.invitedNames.length > 0
      ? invitation.invitedNames
      : (invitation.invitedName
          ? String(invitation.invitedName)
              .split(',')
              .map((n) => n.trim())
              .filter(Boolean)
          : []);

  const seen = new Set();
  return rawNames
    .map((rawName, idx) => {
      const name = String(rawName || '').trim();
      if (!name) return null;
      const lower = name.toLowerCase();
      if (seen.has(lower)) return null;
      seen.add(lower);
      return {
        id: `${invId}_adm_${idx}`,
        name,
        permissions: defaultPerms,
        invitationId: invId,
        inviteUrl: resolvedUrl
      };
    })
    .filter(Boolean);
};

export const countEnabledPermissions = (permissions) => {
  const norm = normalizeAdminPermissions(permissions);
  return (
    (norm.questionGeneration ? 1 : 0) +
    (norm.participantFormGeneration ? 1 : 0) +
    (norm.evaluation ? 1 : 0) +
    (norm.edit ? 1 : 0) +
    (norm.preview ? 1 : 0)
  );
};

/**
 * Generates an invitation URL without exposing permission data or credentials in the URL.
 * @param {string} activityId
 * @param {string} rawToken
 * @returns {string}
 */
export const buildAdminInvitationUrl = (activityId, rawToken) => {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  return `${origin}/invite/admin/${encodeURIComponent(activityId)}?token=${encodeURIComponent(rawToken)}`;
};

/**
 * Copies text to clipboard using Clipboard API with a hidden-textarea fallback for non-HTTPS origins.
 * @param {string} text
 * @returns {Promise<boolean>}
 */
export const copyTextToClipboard = async (text) => {
  if (!text) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }

  if (typeof document !== 'undefined' && document.body) {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.top = '-9999px';
      textarea.style.left = '-9999px';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      if (typeof textarea.setSelectionRange === 'function') {
        textarea.setSelectionRange(0, text.length);
      }
      const copied = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      document.body.removeChild(textarea);
      return Boolean(copied);
    } catch {
      return false;
    }
  }

  return false;
};

/**
 * Stores generated raw URL on the owner's browser storage (never persisted in Firestore).
 */
const cacheOwnerSessionInviteUrl = (tokenHash, url) => {
  if (!tokenHash || !url) return;
  try {
    sessionStorage.setItem(`taskgrade_invite_url_${tokenHash}`, url);
  } catch {
    // Ignore storage error
  }
  try {
    localStorage.setItem(`taskgrade_invite_url_${tokenHash}`, url);
  } catch {
    // Ignore storage error
  }
};

const clearCachedOwnerSessionInviteUrl = (tokenHash) => {
  if (!tokenHash) return;
  try {
    sessionStorage.removeItem(`taskgrade_invite_url_${tokenHash}`);
  } catch {
    // Ignore
  }
  try {
    localStorage.removeItem(`taskgrade_invite_url_${tokenHash}`);
  } catch {
    // Ignore
  }
};

export const getCachedOwnerSessionInviteUrl = (tokenHash) => {
  if (!tokenHash) return '';
  try {
    const fromSession = sessionStorage.getItem(`taskgrade_invite_url_${tokenHash}`);
    if (fromSession) return fromSession;
  } catch {
    // Ignore
  }
  try {
    return localStorage.getItem(`taskgrade_invite_url_${tokenHash}`) || '';
  } catch {
    return '';
  }
};

const notifyInvitationListeners = (activityId) => {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('taskgrade:invitations-changed', { detail: { activityId } }));
    } catch {
      // Ignore
    }
  }
};

const saveLocalInvitationRecord = (invitationPayload) => {
  if (!invitationPayload?.tokenHash || !invitationPayload?.activityId) return;
  const { tokenHash, activityId } = invitationPayload;
  try {
    localStorage.setItem(`taskgrade_invitation_${tokenHash}`, JSON.stringify(invitationPayload));
    const listKey = `taskgrade_activity_invitations_${activityId}`;
    const existingIds = JSON.parse(localStorage.getItem(listKey) || '[]');
    const nextIds = Array.isArray(existingIds) ? existingIds : [];
    if (!nextIds.includes(tokenHash)) {
      localStorage.setItem(listKey, JSON.stringify([tokenHash, ...nextIds]));
    }
  } catch {
    // Ignore storage quota errors
  }
};

const updateLocalInvitationRecord = (tokenHash, patch = {}) => {
  if (!tokenHash) return;
  try {
    const raw = localStorage.getItem(`taskgrade_invitation_${tokenHash}`);
    if (!raw) return;
    const updated = { ...JSON.parse(raw), ...patch };
    localStorage.setItem(`taskgrade_invitation_${tokenHash}`, JSON.stringify(updated));
  } catch {
    // Ignore storage quota errors
  }
};

const getLocalInvitationByHash = (tokenHash) => {
  if (!tokenHash) return null;
  try {
    const raw = localStorage.getItem(`taskgrade_invitation_${tokenHash}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const getLocalActivityInvitations = (activityId) => {
  if (!activityId) return [];
  try {
    const listKey = `taskgrade_activity_invitations_${activityId}`;
    const ids = JSON.parse(localStorage.getItem(listKey) || '[]');
    if (!Array.isArray(ids)) return [];
    const results = [];
    ids.forEach((id) => {
      const rec = getLocalInvitationByHash(id);
      if (rec && rec.activityId === activityId) {
        results.push(rec);
      }
    });
    return results;
  } catch {
    return [];
  }
};

const normalizeInvitationRecord = (data, source = 'primary', fallbackId = '') => {
  if (!data || typeof data !== 'object') return null;
  const invitationId = data.invitationId || data.tokenHash || fallbackId;
  if (!invitationId) return null;
  const nowMs = Date.now();
  const status = data.status || 'pending';
  const expiresAtMs = Number(data.expiresAtMs || 0);
  const isExpired = status === 'pending' && expiresAtMs > 0 && expiresAtMs <= nowMs;
  return {
    ...data,
    invitationId,
    status,
    effectiveStatus: isExpired ? 'expired' : status,
    _source: source
  };
};

const mergeInvitationLists = (...lists) => {
  const byId = new Map();
  lists.flat().forEach((item) => {
    if (!item?.invitationId) return;
    const prev = byId.get(item.invitationId);
    if (!prev) {
      byId.set(item.invitationId, item);
      return;
    }
    if (prev.status === 'pending' && item.status !== 'pending') {
      byId.set(item.invitationId, item);
      return;
    }
    if (item.status === prev.status) {
      const prevEntries = buildInvitationAdminEntries(prev);
      const itemEntries = buildInvitationAdminEntries(item);
      const bestEntries = itemEntries.length >= prevEntries.length ? itemEntries : prevEntries;
      const bestNames = bestEntries.map((e) => e.name);
      const preferred = item._source === 'primary' ? item : prev;
      byId.set(item.invitationId, {
        ...preferred,
        invitedAdmins: bestEntries.map(({ id, name, permissions, invitationId }) => ({
          id,
          name,
          permissions,
          invitationId
        })),
        invitedNames: bestNames.length > 0 ? bestNames : (preferred.invitedNames || prev.invitedNames),
        invitedName: bestNames.length > 0 ? bestNames.join(', ') : (preferred.invitedName || prev.invitedName)
      });
    }
  });
  return Array.from(byId.values()).sort(
    (a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0)
  );
};

const extractInvitationsFromActivityDoc = (activityData, ownerUid) => {
  if (!activityData || !activityData.invitationsByHash || typeof activityData.invitationsByHash !== 'object') {
    return [];
  }
  if (ownerUid && !isActivityOwner(activityData, ownerUid)) {
    return [];
  }
  return Object.entries(activityData.invitationsByHash)
    .map(([hash, data]) => normalizeInvitationRecord(data, 'activity', hash))
    .filter(Boolean);
};

/**
 * Creates a secure, expiring, single-use admin invitation bound to a specific Activity ID and admin name.
 */
export const createAdminInvitation = async ({
  activityId,
  activityData = null,
  ownerUser,
  ownerProfile = null,
  invitedEmail = '',
  invitedName = '',
  permissions,
  expiresInHours = null
}) => {
  if (!activityId) throw new Error('Activity ID is required.');
  if (!ownerUser?.uid) throw new Error('Authentication required to generate an admin invitation.');

  const cleanEmail = String(invitedEmail || '').trim();
  const cleanEmailLower = cleanEmail.toLowerCase();
  const cleanName = String(invitedName || '').trim();

  if (!cleanName) {
    throw new Error('Please enter the admin name before generating an invitation link.');
  }

  if (cleanEmail && !EMAIL_REGEX.test(cleanEmail)) {
    throw new Error('Please enter a valid email address.');
  }

  const ownerEmailLower = String(ownerUser.email || ownerProfile?.email || '').trim().toLowerCase();
  if (cleanEmailLower && ownerEmailLower && cleanEmailLower === ownerEmailLower) {
    throw new Error('You cannot invite yourself. You are already the Primary Admin and Owner.');
  }

  const normalizedPermissions = normalizeAdminPermissions(permissions);
  if (!hasAnyPermissionEnabled(normalizedPermissions)) {
    throw new Error('Please turn ON at least one permission before generating an invitation link.');
  }

  // Ensure activity exists in Firestore (or draft state) and caller is the Primary Admin / Owner
  const actRef = doc(db, 'activities', activityId);
  let actSnap = null;
  let firestoreReadDenied = false;
  try {
    actSnap = await getDoc(actRef);
  } catch (readErr) {
    firestoreReadDenied = readErr?.code === 'permission-denied';
    console.warn('Activity lookup notice during invite creation:', readErr.message);
  }

  let currentActivity = actSnap?.exists() ? { activityId, ...actSnap.data() } : null;

  if (currentActivity && !isActivityOwner(currentActivity, ownerUser.uid)) {
    throw new Error('Unauthorized: Only the Primary Admin / Owner can invite additional admins.');
  }

  if (!currentActivity) {
    try {
      const localActRaw = localStorage.getItem(`quizora_activity_${activityId}`);
      if (localActRaw) {
        const parsedLocal = JSON.parse(localActRaw);
        if (parsedLocal && (parsedLocal.ownerUid || parsedLocal.adminUid) && !isActivityOwner(parsedLocal, ownerUser.uid)) {
          throw new Error('Unauthorized: Only the Primary Admin / Owner can invite additional admins.');
        }
        currentActivity = parsedLocal;
      }
    } catch (localErr) {
      if (localErr?.message?.startsWith('Unauthorized:')) throw localErr;
    }
  }

  if ((!currentActivity || !actSnap?.exists()) && !firestoreReadDenied) {
    if (!currentActivity || !actSnap?.exists()) {
      // Initialize activity draft owned by current user if Owner is inviting before saving Step 2
      const baseActivity = currentActivity || activityData || {};
      const now = new Date().toISOString();
      const ownerDisplayName =
        activityData?.adminName ||
        ownerProfile?.fullName ||
        ownerUser.displayName ||
        ownerUser.email?.split('@')[0] ||
        'Primary Admin';

      const initialDraft = sanitizeFirestorePayload({
        ...baseActivity,
        activityId,
        ownerUid: ownerUser.uid,
        ownerEmail: ownerUser.email || ownerProfile?.email || '',
        ownerName: ownerDisplayName,
        adminUid: ownerUser.uid,
        adminName: ownerDisplayName,
        adminUids: Array.isArray(baseActivity.adminUids) ? baseActivity.adminUids : [],
        admins: Array.isArray(baseActivity.admins) ? baseActivity.admins : [],
        adminPermissions: baseActivity.adminPermissions || {},
        status: baseActivity.status || 'draft',
        createdAt: baseActivity.createdAt || now,
        updatedAt: now
      });

      try {
        await setDoc(actRef, initialDraft, { merge: true });
      } catch (draftWriteErr) {
        console.warn('Activity draft initialization notice during invite:', draftWriteErr.message);
      }

      try {
        localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(initialDraft));
      } catch {
        // Ignore quota error
      }
      currentActivity = initialDraft;
    }
  }

  if (cleanEmailLower) {
    const existingAdmins = Array.isArray(currentActivity.admins) ? currentActivity.admins : [];
    const alreadyActive = existingAdmins.some(
      (adm) => adm && adm.status !== 'revoked' && String(adm.email || '').trim().toLowerCase() === cleanEmailLower
    );
    if (alreadyActive) {
      throw new Error(`"${cleanEmail}" is already an active admin for this activity.`);
    }
  }

  const permSig = getPermissionsSignature(normalizedPermissions);
  const permCount = countEnabledPermissions(normalizedPermissions);

  // Check if an active invitation with the exact same permissions already exists for this activity
  const candidateMap = new Map();
  const collectCandidate = (inv) => {
    if (!inv || !inv.tokenHash) return;
    if (inv.invitationMode === 'email_common') return;
    const status = inv.status || 'pending';
    const expiresMs = Number(inv.expiresAtMs || 0);
    if (status === 'revoked' || status !== 'pending' || (expiresMs > 0 && expiresMs <= Date.now())) return;
    if (getPermissionsSignature(inv.permissions) !== permSig) return;
    const url = inv.inviteUrl || getCachedOwnerSessionInviteUrl(inv.tokenHash);
    if (!url) return;
    candidateMap.set(inv.tokenHash, { ...inv, inviteUrl: url });
  };

  if (currentActivity.invitationsByHash && typeof currentActivity.invitationsByHash === 'object') {
    Object.values(currentActivity.invitationsByHash).forEach(collectCandidate);
  }
  getLocalActivityInvitations(activityId).forEach(collectCandidate);

  try {
    const existingSnap = await getDocs(
      query(
        collection(db, 'activityInvitations'),
        where('activityId', '==', activityId),
        where('ownerUid', '==', ownerUser.uid)
      )
    );
    existingSnap.forEach((docSnap) => collectCandidate(docSnap.data()));
  } catch {
    // Ignore query errors if offline or rules restrict list
  }

  const existingSamePerm = Array.from(candidateMap.values())
    .sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0))[0];

  if (existingSamePerm) {
    const prevNames =
      Array.isArray(existingSamePerm.invitedNames) && existingSamePerm.invitedNames.length > 0
        ? existingSamePerm.invitedNames
        : (existingSamePerm.invitedName
            ? existingSamePerm.invitedName.split(',').map((n) => n.trim()).filter(Boolean)
            : []);
    const hasName = prevNames.some((n) => n.toLowerCase() === cleanName.toLowerCase());
    const nextNames = hasName ? prevNames : [...prevNames, cleanName];
    const nextInvitedName = nextNames.join(', ');
    const prevAdminEntries = buildInvitationAdminEntries(existingSamePerm);
    const nextAdminEntries = hasName
      ? prevAdminEntries
      : [
          ...prevAdminEntries,
          {
            id: `${existingSamePerm.tokenHash}_adm_${prevAdminEntries.length}`,
            name: cleanName,
            permissions: normalizedPermissions,
            invitationId: existingSamePerm.tokenHash
          }
        ];
    const updatedFields = sanitizeFirestorePayload({
      invitedNames: nextNames,
      invitedName: nextInvitedName,
      invitedAdmins: nextAdminEntries.map(({ id, name, permissions: admPerms, invitationId: admInvId }) => ({
        id,
        name,
        permissions: admPerms,
        invitationId: admInvId
      })),
      permissionsSignature: permSig,
      permissionCount: permCount
    });

    const updatedInvitation = {
      ...existingSamePerm,
      ...updatedFields
    };
    delete updatedInvitation.inviteUrl;

    updateLocalInvitationRecord(existingSamePerm.tokenHash, updatedFields);

    let updatedPrimary = false;
    try {
      const existingInvRef = doc(db, 'activityInvitations', existingSamePerm.tokenHash);
      const existingInvSnap = await getDoc(existingInvRef);
      if (existingInvSnap.exists()) {
        await setDoc(existingInvRef, updatedFields, { merge: true });
      } else {
        await setDoc(existingInvRef, updatedInvitation);
      }
      updatedPrimary = true;
    } catch {
      // Fallback below
    }

    if (!updatedPrimary || currentActivity.invitationsByHash?.[existingSamePerm.tokenHash]) {
      try {
        await setDoc(
          actRef,
          {
            invitationsByHash: {
              [existingSamePerm.tokenHash]: updatedInvitation
            },
            updatedAt: new Date().toISOString()
          },
          { merge: true }
        );
      } catch {
        // Ignore fallback error
      }
    }

    notifyInvitationListeners(activityId);

    const ownerDisplayName =
      currentActivity.ownerName ||
      currentActivity.adminName ||
      ownerProfile?.fullName ||
      ownerUser.displayName ||
      ownerUser.email ||
      'Owner';

    await recordActivityAuditLog(activityId, {
      action: 'invitation_updated',
      actorUid: ownerUser.uid,
      actorName: ownerDisplayName,
      actorEmail: ownerUser.email || '',
      targetEmail: cleanEmail || null,
      details: `Added ${cleanName} to shared permission invitation (${nextInvitedName})`,
      permissions: normalizedPermissions
    });

    return {
      invitation: updatedInvitation,
      inviteUrl: existingSamePerm.inviteUrl,
      reused: true
    };
  }

  const rawToken = generateSecureInvitationToken();
  const tokenHash = await hashInvitationToken(rawToken);
  const hasExplicitExpiry = Number(expiresInHours) > 0;
  const ttlHours = hasExplicitExpiry ? Math.max(1, Math.min(720, Number(expiresInHours))) : null;
  const createdMs = Date.now();
  const expiresAtMs = ttlHours ? createdMs + ttlHours * 60 * 60 * 1000 : null;

  const ownerDisplayName =
    currentActivity.ownerName ||
    currentActivity.adminName ||
    ownerProfile?.fullName ||
    ownerUser.displayName ||
    ownerUser.email ||
    'Owner';

  const invitationPayload = sanitizeFirestorePayload({
    invitationId: tokenHash,
    tokenHash,
    activityId,
    activityTitle: currentActivity.title || activityData?.title || 'Untitled Activity',
    activityPurpose: currentActivity.purpose || activityData?.purpose || 'Exam',
    ownerUid: ownerUser.uid,
    ownerName: ownerDisplayName,
    ownerEmail: ownerUser.email || ownerProfile?.email || '',
    invitedName: cleanName,
    invitedNames: [cleanName],
    invitedAdmins: [
      {
        id: `${tokenHash}_adm_0`,
        name: cleanName,
        permissions: normalizedPermissions,
        invitationId: tokenHash
      }
    ],
    invitedEmail: cleanEmail,
    invitedEmailLower: cleanEmailLower,
    permissions: normalizedPermissions,
    permissionsSignature: permSig,
    permissionCount: permCount,
    status: 'pending',
    singleUse: false,
    acceptedByUids: [],
    createdAt: new Date(createdMs).toISOString(),
    createdAtMs: createdMs,
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
    expiresAtMs,
    acceptedAt: null,
    acceptedByUid: null,
    acceptedByEmail: null,
    revokedAt: null,
    revokedByUid: null
  });

  const inviteUrl = buildAdminInvitationUrl(activityId, rawToken);
  cacheOwnerSessionInviteUrl(tokenHash, inviteUrl);
  saveLocalInvitationRecord(invitationPayload);

  let savedToPrimaryCollection = false;
  try {
    const invRef = doc(db, 'activityInvitations', tokenHash);
    await setDoc(invRef, invitationPayload);
    savedToPrimaryCollection = true;
  } catch (invWriteErr) {
    console.warn('Primary activityInvitations write notice, using activity fallback:', invWriteErr.message);
  }

  if (!savedToPrimaryCollection) {
    try {
      await setDoc(actRef, {
        ownerUid: currentActivity.ownerUid || ownerUser.uid,
        adminUid: currentActivity.adminUid || ownerUser.uid,
        invitationsByHash: {
          [tokenHash]: invitationPayload
        },
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch (fallbackErr) {
      console.warn('Activity fallback invitation write notice:', fallbackErr.message);
    }
  }

  notifyInvitationListeners(activityId);

  await recordActivityAuditLog(activityId, {
    action: 'invitation_created',
    actorUid: ownerUser.uid,
    actorName: ownerDisplayName,
    actorEmail: ownerUser.email || '',
    targetEmail: cleanEmail || null,
    details: `Generated admin invitation for ${cleanName}`,
    permissions: normalizedPermissions
  });

  return {
    invitation: invitationPayload,
    inviteUrl
  };
};

/**
 * Validates a list of email-based admin invitation entries (names, required valid emails,
 * lowercase uniqueness, at least 1 permission per admin, and not already active).
 */
export const validateEmailCommonInviteEntries = (entries = [], existingAdmins = []) => {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('Please add at least one admin with name, email, and permissions.');
  }

  const activeEmails = new Set(
    (Array.isArray(existingAdmins) ? existingAdmins : [])
      .filter((a) => a && a.status !== 'revoked' && a.email)
      .map((a) => String(a.email).trim().toLowerCase())
  );

  const seenEmails = new Set();
  const normalizedEntries = [];

  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i] || {};
    const name = String(raw.name || '').trim();
    const email = String(raw.email || '').trim();
    const emailLower = email.toLowerCase();

    if (!name) {
      throw new Error(`Admin ${i + 1}: Please enter the admin name.`);
    }
    if (!email) {
      throw new Error(`Admin ${i + 1} (${name}): Email address is required.`);
    }
    if (!EMAIL_REGEX.test(emailLower)) {
      throw new Error(`Admin ${i + 1} (${name}): "${email}" is not a valid email address.`);
    }
    if (seenEmails.has(emailLower)) {
      throw new Error(`Duplicate email address "${emailLower}" is not allowed in the same invitation group.`);
    }
    if (activeEmails.has(emailLower)) {
      throw new Error(`"${emailLower}" is already an active admin for this activity.`);
    }

    const perms = normalizeAdminPermissions(raw.permissions || {});
    if (!hasAnyPermissionEnabled(perms)) {
      throw new Error(`Admin ${i + 1} (${name}): Please turn ON at least one permission.`);
    }

    seenEmails.add(emailLower);
    normalizedEntries.push({
      name,
      email,
      emailLower,
      permissions: perms
    });
  }

  return normalizedEntries;
};

/**
 * Creates ONE common invitation link for a group of email-registered secondary admins,
 * or updates the existing active email-common invitation group for this activity while
 * preserving the same link and any already-accepted entries.
 */
export const createEmailCommonAdminInvitation = async ({
  activityId,
  activityData,
  ownerUser,
  ownerProfile,
  invitedEntries = [],
  expiresInHours = 0
}) => {
  if (!activityId) throw new Error('Activity ID is required before generating an invitation link.');
  if (!ownerUser?.uid) throw new Error('You must be signed in as Primary Admin.');

  const actRef = doc(db, 'activities', activityId);
  let currentActivity = activityData ? { ...activityData, activityId } : null;
  let activityExistsInFirestore = false;
  try {
    const actSnap = await getDoc(actRef);
    if (actSnap.exists()) {
      activityExistsInFirestore = true;
      currentActivity = { ...actSnap.data(), activityId };
    }
  } catch {
    // Fallback to local state
  }

  if (currentActivity && (currentActivity.ownerUid || currentActivity.adminUid)) {
    if (!isActivityOwner(currentActivity, ownerUser.uid)) {
      throw new Error('Only the Primary Admin / Owner of this activity can invite admins.');
    }
  }

  const nowIso = new Date().toISOString();
  const ownerDisplayName =
    currentActivity?.ownerName ||
    currentActivity?.adminName ||
    ownerProfile?.fullName ||
    ownerUser.displayName ||
    ownerUser.email ||
    'Owner';

  if (!activityExistsInFirestore) {
    const baseAct = currentActivity || activityData || {};
    const initialDraft = sanitizeFirestorePayload({
      ...baseAct,
      activityId,
      ownerUid: ownerUser.uid,
      ownerEmail: ownerUser.email || ownerProfile?.email || '',
      ownerName: ownerDisplayName,
      adminUid: ownerUser.uid,
      adminName: ownerDisplayName,
      adminUids: Array.isArray(baseAct.adminUids) ? baseAct.adminUids : [],
      admins: Array.isArray(baseAct.admins) ? baseAct.admins : [],
      adminPermissions: baseAct.adminPermissions || {},
      status: baseAct.status || 'draft',
      createdAt: baseAct.createdAt || nowIso,
      updatedAt: nowIso
    });
    try {
      await setDoc(actRef, initialDraft, { merge: true });
      activityExistsInFirestore = true;
    } catch (draftErr) {
      console.error('Activity draft initialization failed during email-common invite:', draftErr);
      throw new Error(draftErr?.message || 'Failed to initialize activity draft before creating invitation.', { cause: draftErr });
    }
    currentActivity = initialDraft;
  }

  const normalizedEntries = validateEmailCommonInviteEntries(invitedEntries, currentActivity.admins);

  // Check if an active email-common group already exists for this activity (to keep ONE common link)
  const candidateMap = new Map();
  const collectEmailGroup = (inv) => {
    if (!inv || !inv.tokenHash || inv.invitationMode !== 'email_common') return;
    const status = inv.status || 'pending';
    const expiresMs = Number(inv.expiresAtMs || 0);
    if (status !== 'pending' || (expiresMs > 0 && expiresMs <= Date.now())) return;
    const url = inv.inviteUrl || getCachedOwnerSessionInviteUrl(inv.tokenHash);
    if (!url) return;
    candidateMap.set(inv.tokenHash, { ...inv, inviteUrl: url });
  };

  if (currentActivity.invitationsByHash && typeof currentActivity.invitationsByHash === 'object') {
    Object.values(currentActivity.invitationsByHash).forEach(collectEmailGroup);
  }
  getLocalActivityInvitations(activityId).forEach(collectEmailGroup);
  try {
    const existingSnap = await getDocs(
      query(
        collection(db, 'activityInvitations'),
        where('activityId', '==', activityId),
        where('ownerUid', '==', ownerUser.uid)
      )
    );
    existingSnap.forEach((docSnap) => collectEmailGroup(docSnap.data()));
  } catch {
    // Ignore query errors if offline
  }

  const existingGroup = Array.from(candidateMap.values())
    .sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0))[0];

  if (existingGroup) {
    const prevMap = { ...(existingGroup.emailEntries || {}) };
    normalizedEntries.forEach((entry, idx) => {
      const existing = prevMap[entry.emailLower];
      if (existing && existing.status === 'accepted') {
        throw new Error(`"${entry.emailLower}" has already accepted this invitation.`);
      }
      if (existing) {
        throw new Error(`"${entry.emailLower}" is already in this email invitation group.`);
      }
      prevMap[entry.emailLower] = {
        id: `${existingGroup.tokenHash}_email_${Object.keys(prevMap).length + idx}`,
        name: entry.name,
        email: entry.email,
        emailLower: entry.emailLower,
        permissions: entry.permissions,
        status: 'pending',
        acceptedAt: null,
        acceptedByUid: null
      };
    });

    const allEntriesList = Object.values(prevMap);
    const updatedFields = sanitizeFirestorePayload({
      emailEntries: prevMap,
      invitedEmails: allEntriesList.map((e) => e.emailLower),
      invitedNames: allEntriesList.map((e) => e.name),
      invitedName: allEntriesList.map((e) => e.name).join(', '),
      invitedAdmins: allEntriesList.map((e) => ({
        id: e.id,
        name: e.name,
        email: e.email,
        emailLower: e.emailLower,
        status: e.status,
        permissions: e.permissions,
        invitationId: existingGroup.tokenHash
      })),
      updatedAt: nowIso
    });

    const updatedInvitation = {
      ...existingGroup,
      ...updatedFields
    };
    delete updatedInvitation.inviteUrl;

    updateLocalInvitationRecord(existingGroup.tokenHash, updatedFields);
    let updatedPrimary = false;
    try {
      await setDoc(doc(db, 'activityInvitations', existingGroup.tokenHash), updatedFields, { merge: true });
      updatedPrimary = true;
    } catch {
      // Fallback below
    }
    if (!updatedPrimary || currentActivity.invitationsByHash?.[existingGroup.tokenHash]) {
      try {
        await setDoc(actRef, {
          invitationsByHash: { [existingGroup.tokenHash]: updatedInvitation },
          updatedAt: nowIso
        }, { merge: true });
      } catch {
        // Ignore fallback error
      }
    }

    notifyInvitationListeners(activityId);
    await recordActivityAuditLog(activityId, {
      action: 'email_common_invitation_updated',
      actorUid: ownerUser.uid,
      actorName: ownerDisplayName,
      actorEmail: ownerUser.email || '',
      details: `Added ${normalizedEntries.length} email-bound admin(s) to common invitation group`
    });

    return {
      invitation: updatedInvitation,
      inviteUrl: existingGroup.inviteUrl,
      reused: true
    };
  }

  // Create new email-common invitation group with ONE shared token
  const rawToken = generateSecureInvitationToken();
  const tokenHash = await hashInvitationToken(rawToken);
  const hasExplicitExpiry = Number(expiresInHours) > 0;
  const ttlHours = hasExplicitExpiry ? Math.max(1, Math.min(720, Number(expiresInHours))) : null;
  const createdMs = Date.now();
  const expiresAtMs = ttlHours ? createdMs + ttlHours * 60 * 60 * 1000 : null;

  const emailEntries = {};
  normalizedEntries.forEach((entry, idx) => {
    emailEntries[entry.emailLower] = {
      id: `${tokenHash}_email_${idx}`,
      name: entry.name,
      email: entry.email,
      emailLower: entry.emailLower,
      permissions: entry.permissions,
      status: 'pending',
      acceptedAt: null,
      acceptedByUid: null
    };
  });

  const invitationPayload = sanitizeFirestorePayload({
    invitationId: tokenHash,
    tokenHash,
    activityId,
    activityTitle: currentActivity.title || activityData?.title || 'Untitled Activity',
    activityPurpose: currentActivity.purpose || activityData?.purpose || 'Exam',
    ownerUid: ownerUser.uid,
    ownerName: ownerDisplayName,
    ownerEmail: ownerUser.email || ownerProfile?.email || '',
    invitationMode: 'email_common',
    singleUse: false,
    emailEntries,
    invitedEmails: normalizedEntries.map((e) => e.emailLower),
    invitedNames: normalizedEntries.map((e) => e.name),
    invitedName: normalizedEntries.map((e) => e.name).join(', '),
    invitedAdmins: Object.values(emailEntries).map((e) => ({
      id: e.id,
      name: e.name,
      email: e.email,
      emailLower: e.emailLower,
      status: e.status,
      permissions: e.permissions,
      invitationId: tokenHash
    })),
    permissions: normalizedEntries[0].permissions,
    status: 'pending',
    acceptedByUids: [],
    createdAt: new Date(createdMs).toISOString(),
    createdAtMs: createdMs,
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
    expiresAtMs,
    revokedAt: null,
    revokedByUid: null,
    updatedAt: nowIso
  });

  const inviteUrl = buildAdminInvitationUrl(activityId, rawToken);
  cacheOwnerSessionInviteUrl(tokenHash, inviteUrl);
  saveLocalInvitationRecord(invitationPayload);

  let savedPrimary = false;
  try {
    await setDoc(doc(db, 'activityInvitations', tokenHash), invitationPayload);
    savedPrimary = true;
  } catch (err) {
    console.warn('Primary email-common invitation write notice:', err.message);
  }
  if (!savedPrimary) {
    try {
      await setDoc(actRef, {
        ownerUid: currentActivity.ownerUid || ownerUser.uid,
        adminUid: currentActivity.adminUid || ownerUser.uid,
        invitationsByHash: { [tokenHash]: invitationPayload },
        updatedAt: nowIso
      }, { merge: true });
    } catch {
      // Ignore fallback error
    }
  }

  notifyInvitationListeners(activityId);
  await recordActivityAuditLog(activityId, {
    action: 'email_common_invitation_created',
    actorUid: ownerUser.uid,
    actorName: ownerDisplayName,
    actorEmail: ownerUser.email || '',
    details: `Created email-based common invitation link for ${normalizedEntries.length} admin(s)`
  });

  return {
    invitation: invitationPayload,
    inviteUrl,
    reused: false
  };
};

/**
 * Fetches all invitations for a specific activity (Owner only).
 * @param {string} activityId
 * @param {string} ownerUid
 * @returns {Promise<Array>}
 */
export const getActivityInvitations = async (activityId, ownerUid) => {
  if (!activityId || !ownerUid) return [];

  const localList = getLocalActivityInvitations(activityId)
    .filter((item) => !item.ownerUid || item.ownerUid === ownerUid)
    .map((item) => normalizeInvitationRecord(item, 'local'))
    .filter(Boolean);

  let primaryList = [];
  try {
    const q = query(
      collection(db, 'activityInvitations'),
      where('activityId', '==', activityId),
      where('ownerUid', '==', ownerUid)
    );
    const snap = await getDocs(q);
    snap.forEach((d) => {
      const norm = normalizeInvitationRecord(d.data(), 'primary', d.id);
      if (norm) primaryList.push(norm);
    });
  } catch (err) {
    console.warn('getActivityInvitations notice:', err.message);
  }

  let activityList = [];
  try {
    const actSnap = await getDoc(doc(db, 'activities', activityId));
    if (actSnap.exists()) {
      activityList = extractInvitationsFromActivityDoc(actSnap.data(), ownerUid);
    }
  } catch {
    // Ignore fallback lookup errors
  }

  return mergeInvitationLists(localList, activityList, primaryList);
};

/**
 * Real-time subscription to invitations for an activity (Owner only).
 */
export const subscribeActivityInvitations = (activityId, ownerUid, callback) => {
  if (!activityId || !ownerUid || typeof callback !== 'function') return () => {};

  let active = true;
  let latestPrimary = [];
  let latestActivityInvites = [];

  const emitMerged = () => {
    if (!active) return;
    const localList = getLocalActivityInvitations(activityId)
      .filter((item) => !item.ownerUid || item.ownerUid === ownerUid)
      .map((item) => normalizeInvitationRecord(item, 'local'))
      .filter(Boolean);
    callback(mergeInvitationLists(localList, latestActivityInvites, latestPrimary));
  };

  getActivityInvitations(activityId, ownerUid).then((initial) => {
    if (active) callback(initial);
  });

  let unsubPrimary = () => {};
  try {
    const q = query(
      collection(db, 'activityInvitations'),
      where('activityId', '==', activityId),
      where('ownerUid', '==', ownerUid)
    );
    unsubPrimary = onSnapshot(
      q,
      (snap) => {
        const list = [];
        snap.forEach((d) => {
          const norm = normalizeInvitationRecord(d.data(), 'primary', d.id);
          if (norm) list.push(norm);
        });
        latestPrimary = list;
        emitMerged();
      },
      (err) => {
        console.warn('subscribeActivityInvitations notice:', err.message);
        emitMerged();
      }
    );
  } catch (err) {
    console.warn('subscribeActivityInvitations setup error:', err.message);
  }

  let unsubActivity = () => {};
  try {
    unsubActivity = onSnapshot(
      doc(db, 'activities', activityId),
      (snap) => {
        latestActivityInvites = snap.exists()
          ? extractInvitationsFromActivityDoc(snap.data(), ownerUid)
          : [];
        emitMerged();
      },
      () => {
        emitMerged();
      }
    );
  } catch {
    // Ignore
  }

  const onLocalEvent = (event) => {
    if (!event?.detail?.activityId || event.detail.activityId === activityId) {
      emitMerged();
    }
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('taskgrade:invitations-changed', onLocalEvent);
  }

  return () => {
    active = false;
    unsubPrimary();
    unsubActivity();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('taskgrade:invitations-changed', onLocalEvent);
    }
  };
};

/**
 * Revokes a pending invitation before it is accepted (Owner only).
 */
export const revokeAdminInvitation = async (activityId, invitationId, ownerUser) => {
  if (!activityId || !invitationId || !ownerUser?.uid) {
    throw new Error('Activity ID, invitation ID, and Owner authentication are required.');
  }

  const actRef = doc(db, 'activities', activityId);
  let actSnap = null;
  try {
    actSnap = await getDoc(actRef);
  } catch (err) {
    console.warn('Activity lookup notice during revoke:', err.message);
  }

  let activity = actSnap?.exists() ? actSnap.data() : null;
  if (!activity) {
    try {
      const localAct = localStorage.getItem(`quizora_activity_${activityId}`);
      if (localAct) activity = JSON.parse(localAct);
    } catch {
      // Ignore
    }
  }

  if (!activity) {
    throw new Error('Activity not found.');
  }
  if (!isActivityOwner(activity, ownerUser.uid)) {
    throw new Error('Unauthorized: Only the Primary Admin / Owner can revoke invitations.');
  }

  const invRef = doc(db, 'activityInvitations', invitationId);
  let primaryInv = null;
  let hasPrimaryDoc = false;
  try {
    const invSnap = await getDoc(invRef);
    if (invSnap.exists()) {
      hasPrimaryDoc = true;
      primaryInv = invSnap.data();
    }
  } catch {
    // Fallback below
  }

  const activityMapInv = activity.invitationsByHash?.[invitationId] || null;
  const localInv = getLocalInvitationByHash(invitationId);
  const inv = primaryInv || activityMapInv || localInv;

  if (!inv) {
    throw new Error('Invitation not found.');
  }

  if (inv.activityId !== activityId) {
    throw new Error('Invitation does not belong to this activity.');
  }
  if (inv.status !== 'pending') {
    throw new Error(`Cannot revoke invitation because it is already ${inv.status}.`);
  }

  const now = new Date().toISOString();
  const revokePatch = {
    status: 'revoked',
    revokedAt: now,
    revokedByUid: ownerUser.uid
  };

  if (hasPrimaryDoc) {
    await updateDoc(invRef, revokePatch);
  }

  if (activityMapInv) {
    try {
      await updateDoc(actRef, {
        [`invitationsByHash.${invitationId}`]: {
          ...activityMapInv,
          ...revokePatch
        },
        updatedAt: now
      });
    } catch (fallbackRevokeErr) {
      console.warn('Activity fallback revoke notice:', fallbackRevokeErr.message);
    }
  }

  updateLocalInvitationRecord(invitationId, revokePatch);
  clearCachedOwnerSessionInviteUrl(invitationId);
  notifyInvitationListeners(activityId);

  await recordActivityAuditLog(activityId, {
    action: 'invitation_revoked',
    actorUid: ownerUser.uid,
    actorName: ownerUser.displayName || ownerUser.email || 'Owner',
    actorEmail: ownerUser.email || '',
    targetEmail: inv.invitedEmail || null,
    details: `Revoked pending invitation for ${inv.invitedName || inv.invitedEmail || 'Invited Admin'}`
  });

  return true;
};

/**
 * Validates an admin invitation token for the currently authenticated user without accepting it yet.
 */
export const validateAdminInvitation = async (activityId, rawToken, currentUser) => {
  if (!activityId || !rawToken) {
    return { valid: false, code: 'invalid', message: 'Invalid or incomplete invitation link.' };
  }
  if (!currentUser?.uid) {
    return { valid: false, code: 'unauthenticated', message: 'You must sign in to view this invitation.' };
  }

  const tokenHash = await hashInvitationToken(rawToken);
  if (!tokenHash) {
    return { valid: false, code: 'invalid', message: 'Invalid invitation token.' };
  }

  let inv = null;
  let primaryPermDenied = false;
  let primaryErr = null;
  try {
    const invSnap = await getDoc(doc(db, 'activityInvitations', tokenHash));
    if (invSnap.exists()) {
      inv = invSnap.data();
    }
  } catch (err) {
    primaryErr = err;
    if (err?.code === 'permission-denied') {
      primaryPermDenied = true;
    }
  }

  if (!inv) {
    try {
      const actSnap = await getDoc(doc(db, 'activities', activityId));
      if (actSnap.exists()) {
        inv = actSnap.data()?.invitationsByHash?.[tokenHash] || null;
      }
    } catch {
      // Ignore fallback lookup errors
    }
  }

  if (!inv) {
    inv = getLocalInvitationByHash(tokenHash);
  }

  if (!inv) {
    if (primaryPermDenied) {
      return {
        valid: false,
        code: 'wrong_account',
        message: 'This invitation was created for a different email address. Please sign in using the email address registered by the Primary Admin.'
      };
    }
    if (primaryErr && primaryErr.code !== 'not-found') {
      return { valid: false, code: 'error', message: primaryErr.message || 'Unable to verify invitation link.' };
    }
    return { valid: false, code: 'invalid', message: 'Invitation link not found or invalid.' };
  }

  if (inv.activityId !== activityId) {
    return { valid: false, code: 'invalid', message: 'Invitation token does not match this activity.' };
  }

  if (inv.ownerUid === currentUser.uid) {
    return {
      valid: false,
      code: 'already_owner',
      invitation: inv,
      message: 'You are already the Primary Admin and Owner of this activity.'
    };
  }

  if (inv.status === 'revoked') {
    return {
      valid: false,
      code: 'revoked',
      invitation: inv,
      message: 'This invitation was revoked by the activity owner before acceptance.'
    };
  }

  if (Number(inv.expiresAtMs || 0) > 0 && Number(inv.expiresAtMs) <= Date.now()) {
    return {
      valid: false,
      code: 'expired',
      invitation: inv,
      message: 'This invitation link has expired. Ask the activity owner for a new invitation.'
    };
  }

  const currentEmailLower = String(currentUser.email || '').trim().toLowerCase();

  // Email-based common invitation group resolution
  if (inv.invitationMode === 'email_common') {
    if (currentUser.emailVerified === false) {
      return {
        valid: false,
        code: 'email_not_verified',
        message: 'Please verify your email address before accepting this email-based admin invitation.'
      };
    }
    const matchedEntry = currentEmailLower ? inv.emailEntries?.[currentEmailLower] : null;
    if (!matchedEntry) {
      return {
        valid: false,
        code: 'wrong_account',
        message: 'This invitation was created for a different email address. Please sign in using the email address registered by the Primary Admin.'
      };
    }
    if (matchedEntry.status === 'accepted') {
      if (matchedEntry.acceptedByUid === currentUser.uid) {
        return {
          valid: 'already_accepted_by_self' === 'valid',
          code: 'already_accepted_by_self',
          invitation: {
            ...inv,
            invitedName: matchedEntry.name,
            invitedEmail: matchedEntry.email,
            permissions: normalizeAdminPermissions(matchedEntry.permissions)
          },
          message: 'You have already joined this activity using this invitation.'
        };
      }
      return {
        valid: false,
        code: 'already_accepted',
        message: 'This email invitation entry has already been accepted.'
      };
    }
    return {
      valid: true,
      code: 'valid',
      invitation: {
        ...inv,
        invitedName: matchedEntry.name,
        invitedEmail: matchedEntry.email,
        permissions: normalizeAdminPermissions(matchedEntry.permissions)
      }
    };
  }

  if (inv.invitedEmailLower && currentEmailLower !== inv.invitedEmailLower) {
    return {
      valid: false,
      code: 'wrong_account',
      message: `This invitation was issued for "${inv.invitedEmail}", not "${currentUser.email || 'your current account'}". Please sign in with the invited account.`
    };
  }

  if (Array.isArray(inv.acceptedByUids) && inv.acceptedByUids.includes(currentUser.uid)) {
    return {
      valid: false,
      code: 'already_accepted_by_self',
      invitation: {
        ...inv,
        permissions: normalizeAdminPermissions(inv.permissions)
      },
      message: 'You have already joined this activity using this invitation.'
    };
  }

  if (inv.status === 'accepted') {
    return {
      valid: false,
      code: 'already_accepted',
      invitation: inv,
      message: 'This invitation has already been accepted.'
    };
  }

  return {
    valid: true,
    code: 'valid',
    invitation: {
      ...inv,
      permissions: normalizeAdminPermissions(inv.permissions)
    }
  };
};

/**
 * Atomically accepts a single-use invitation, binds the authenticated user to the activity
 * with exact assigned permissions, and logs the acceptance audit record.
 */
export const acceptAdminInvitation = async (activityId, rawToken, currentUser, currentProfile = null) => {
  if (!activityId || !rawToken) {
    throw new Error('Invalid invitation parameters.');
  }
  if (!currentUser?.uid) {
    throw new Error('You must be signed in to accept an admin invitation.');
  }

  const tokenHash = await hashInvitationToken(rawToken);
  const invRef = doc(db, 'activityInvitations', tokenHash);
  const actRef = doc(db, 'activities', activityId);
  const now = new Date().toISOString();

  const currentEmail = String(currentUser.email || currentProfile?.email || '').trim();
  const currentEmailLower = currentEmail.toLowerCase();
  const displayName =
    currentProfile?.fullName ||
    currentUser.displayName ||
    currentEmail.split('@')[0] ||
    'Additional Admin';

  const applyAcceptanceToActivity = (inv, activity, nowIso) => {
    if (inv.activityId !== activityId) {
      throw new Error('Invitation does not belong to this activity.');
    }
    if (inv.status === 'revoked') {
      throw new Error('This invitation has been revoked by the activity owner.');
    }
    if (inv.status === 'accepted') {
      throw new Error('This single-use invitation has already been used.');
    }
    if (inv.status !== 'pending') {
      throw new Error('This invitation is no longer active.');
    }
    if (Number(inv.expiresAtMs || 0) > 0 && Number(inv.expiresAtMs) <= Date.now()) {
      throw new Error('This invitation link has expired.');
    }

    const ownerUid = getActivityOwnerUid(activity);
    if (ownerUid === currentUser.uid) {
      throw new Error('You are already the Primary Admin and Owner of this activity.');
    }

    if (inv.invitationMode === 'email_common') {
      if (currentUser.emailVerified === false) {
        throw new Error('Please verify your email address before accepting this invitation.');
      }
      const matchedEntry = currentEmailLower ? inv.emailEntries?.[currentEmailLower] : null;
      if (!matchedEntry) {
        throw new Error('This invitation was created for a different email address. Please sign in using the email address registered by the Primary Admin.');
      }
      if (matchedEntry.status === 'accepted') {
        throw new Error('You have already accepted this invitation.');
      }
      const grantedPermissions = normalizeAdminPermissions(matchedEntry.permissions);
      const prevAccepted = Array.isArray(inv.acceptedByUids) ? inv.acceptedByUids : [];
      const nextAcceptedByUids = prevAccepted.includes(currentUser.uid)
        ? prevAccepted
        : [...prevAccepted, currentUser.uid];
      const nextEmailEntries = {
        ...(inv.emailEntries || {}),
        [currentEmailLower]: {
          ...matchedEntry,
          status: 'accepted',
          acceptedAt: nowIso,
          acceptedByUid: currentUser.uid
        }
      };

      const nextAdminEntry = {
        uid: currentUser.uid,
        name: matchedEntry.name || displayName,
        email: currentEmail,
        permissions: grantedPermissions,
        addedAt: nowIso,
        addedByUid: ownerUid,
        invitationId: tokenHash
      };

      const existingAdminUids = Array.isArray(activity?.adminUids) ? activity.adminUids : [];
      const nextAdminUids = existingAdminUids.includes(currentUser.uid)
        ? existingAdminUids
        : [...existingAdminUids, currentUser.uid];

      const existingAdmins = Array.isArray(activity?.admins) ? activity.admins : [];
      const filteredAdmins = existingAdmins.filter((a) => a && a.uid !== currentUser.uid);
      const nextAdmins = [...filteredAdmins, nextAdminEntry];
      const nextAdminPermissions = {
        ...(activity?.adminPermissions || {}),
        [currentUser.uid]: grantedPermissions
      };

      return {
        isEmailCommon: true,
        grantedPermissions,
        nextAdminEntry,
        nextAdminUids,
        nextAdmins,
        nextAdminPermissions,
        nextAcceptedByUids,
        nextEmailEntries,
        nextStatus: 'pending' // Keep group link active for other invited emails
      };
    }

    if (inv.invitedEmailLower && currentEmailLower !== inv.invitedEmailLower) {
      throw new Error(`Only the invited account (${inv.invitedEmail}) can accept this invitation.`);
    }

    const prevAccepted = Array.isArray(inv.acceptedByUids)
      ? inv.acceptedByUids
      : (inv.acceptedByUid ? [inv.acceptedByUid] : []);
    if (prevAccepted.includes(currentUser.uid)) {
      throw new Error('You have already accepted this invitation.');
    }

    const grantedPermissions = normalizeAdminPermissions(inv.permissions);
    const nextAcceptedByUids = [...prevAccepted, currentUser.uid];
    const targetUses =
      Array.isArray(inv.invitedNames) && inv.invitedNames.length > 0
        ? inv.invitedNames.length
        : 1;
    const nextStatus = nextAcceptedByUids.length >= targetUses ? 'accepted' : 'pending';

    const existingAdminUids = Array.isArray(activity?.adminUids) ? activity.adminUids : [];
    const nextAdminUids = existingAdminUids.includes(currentUser.uid)
      ? existingAdminUids
      : [...existingAdminUids, currentUser.uid];

    const existingAdmins = Array.isArray(activity?.admins) ? activity.admins : [];
    const filteredAdmins = existingAdmins.filter((a) => a && a.uid !== currentUser.uid);
    const resolvedAdminName =
      Array.isArray(inv.invitedNames) && inv.invitedNames.length === 1
        ? inv.invitedNames[0]
        : (displayName || inv.invitedName || 'Additional Admin');
    const nextAdminEntry = {
      uid: currentUser.uid,
      name: resolvedAdminName,
      email: currentEmail,
      permissions: grantedPermissions,
      addedAt: nowIso,
      addedByUid: ownerUid,
      invitationId: tokenHash
    };
    const nextAdmins = [...filteredAdmins, nextAdminEntry];

    const nextAdminPermissions = {
      ...(activity?.adminPermissions || {}),
      [currentUser.uid]: grantedPermissions
    };

    return {
      isEmailCommon: false,
      grantedPermissions,
      nextAdminEntry,
      nextAdminUids,
      nextAdmins,
      nextAdminPermissions,
      nextAcceptedByUids,
      nextEmailEntries: null,
      nextStatus
    };
  };

  let result;
  let txDebug = {};
  try {
    result = await runTransaction(db, async (tx) => {
      const invSnap = await tx.get(invRef);
      if (!invSnap.exists()) {
        const fallbackErr = new Error('FALLBACK_TO_ACTIVITY_INVITATION');
        fallbackErr.useActivityFallback = true;
        throw fallbackErr;
      }

      const inv = invSnap.data();
      txDebug = {
        mode: inv?.invitationMode || 'standard',
        invStatus: inv?.status || '',
        entryStatus: inv?.emailEntries?.[currentEmailLower]?.status || 'none',
        emailVerified: currentUser.emailVerified
      };
      const {
        isEmailCommon,
        grantedPermissions,
        nextAdminEntry,
        nextAcceptedByUids,
        nextEmailEntries,
        nextStatus
      } = applyAcceptanceToActivity(inv, { ownerUid: inv.ownerUid, adminUid: inv.ownerUid }, now);

      if (isEmailCommon) {
        tx.update(invRef, {
          emailEntries: nextEmailEntries,
          acceptedByUids: nextAcceptedByUids,
          acceptedAt: now,
          acceptedByUid: currentUser.uid,
          acceptedByEmail: currentEmail,
          updatedAt: now
        });
      } else {
        tx.update(invRef, {
          status: nextStatus,
          acceptedByUids: nextAcceptedByUids,
          acceptedAt: now,
          acceptedByUid: currentUser.uid,
          acceptedByEmail: currentEmail
        });
      }

      // Update the activity without tx.get(actRef) so draft activities (not yet readable by the
      // invitee before acceptance) can still be atomically updated via isAcceptingValidInvitation.
      tx.update(actRef, {
        adminUids: arrayUnion(currentUser.uid),
        admins: arrayUnion(nextAdminEntry),
        [`adminPermissions.${currentUser.uid}`]: grantedPermissions,
        lastAcceptedInvitationId: tokenHash,
        updatedAt: now
      });

      return {
        activity: {
          activityId,
          title: inv.activityTitle || 'Untitled Activity',
          purpose: inv.activityPurpose || 'exam',
          ownerUid: inv.ownerUid,
          updatedAt: now
        },
        grantedPermissions,
        invitationStatus: nextStatus,
        acceptedByUids: nextAcceptedByUids
      };
    });
  } catch (txErr) {
    if (txErr?.code === 'not-found') {
      throw new Error('The target activity no longer exists. Please ask the Primary Admin to save the activity or generate a new invitation link.', { cause: txErr });
    }
    const canTryActivityFallback = Boolean(txErr?.useActivityFallback);
    if (!canTryActivityFallback) {
      if (txErr?.code === 'permission-denied') {
        try {
          const checkSnap = await getDoc(actRef);
          if (!checkSnap.exists()) {
            throw new Error(
              'This activity draft was not saved to Firestore yet. Please ask the Primary Admin to save the activity or generate a new invitation link.',
              { cause: txErr }
            );
          }
        } catch (checkErr) {
          if (checkErr?.message?.includes('not saved to Firestore')) {
            throw checkErr;
          }
        }
        throw new Error(
          `Missing or insufficient permissions. [mode=${txDebug.mode || 'unknown'}, verified=${String(txDebug.emailVerified)}, entry=${txDebug.entryStatus || 'unknown'}]`,
          { cause: txErr }
        );
      }
      console.error('[acceptAdminInvitation] Primary transaction failed:', {
        code: txErr?.code,
        message: txErr?.message,
        activityId,
        tokenHash,
        uid: currentUser.uid,
        email: currentEmailLower,
        emailVerified: currentUser.emailVerified
      });
      throw txErr;
    }

    result = await runTransaction(db, async (tx) => {
      const actSnap = await tx.get(actRef);
      if (!actSnap.exists()) {
        throw new Error('Invitation link not found or the target activity no longer exists.');
      }

      const activity = actSnap.data();
      const inv = activity.invitationsByHash?.[tokenHash] || null;
      if (!inv) {
        if (txErr?.code === 'permission-denied') {
          throw new Error('Access denied. Unable to accept this invitation with your current account.');
        }
        throw new Error('Invitation link not found or invalid.');
      }

      const {
        isEmailCommon,
        grantedPermissions,
        nextAdminUids,
        nextAdmins,
        nextAdminPermissions,
        nextAcceptedByUids,
        nextEmailEntries,
        nextStatus
      } = applyAcceptanceToActivity(inv, activity, now);

      const updatedInv = {
        ...inv,
        status: nextStatus,
        ...(isEmailCommon && nextEmailEntries ? { emailEntries: nextEmailEntries, updatedAt: now } : {}),
        acceptedByUids: nextAcceptedByUids,
        acceptedAt: now,
        acceptedByUid: currentUser.uid,
        acceptedByEmail: currentEmail
      };

      tx.update(actRef, {
        adminUids: nextAdminUids,
        admins: nextAdmins,
        adminPermissions: nextAdminPermissions,
        [`invitationsByHash.${tokenHash}`]: updatedInv,
        lastAcceptedInvitationId: tokenHash,
        updatedAt: now
      });

      return {
        activity: {
          ...activity,
          activityId,
          adminUids: nextAdminUids,
          admins: nextAdmins,
          adminPermissions: nextAdminPermissions,
          invitationsByHash: {
            ...(activity.invitationsByHash || {}),
            [tokenHash]: updatedInv
          },
          updatedAt: now
        },
        grantedPermissions,
        invitationStatus: nextStatus,
        acceptedByUids: nextAcceptedByUids
      };
    });
  }

  updateLocalInvitationRecord(tokenHash, {
    status: result.invitationStatus || 'accepted',
    acceptedByUids: result.acceptedByUids || [currentUser.uid],
    acceptedAt: now,
    acceptedByUid: currentUser.uid,
    acceptedByEmail: currentEmail
  });
  notifyInvitationListeners(activityId);

  // Update user's collaboratingActivityIds so route access works even if user profile role was 'student'
  try {
    const userRef = doc(db, 'users', currentUser.uid);
    await setDoc(userRef, {
      collaboratingActivityIds: arrayUnion(activityId),
      updatedAt: now
    }, { merge: true });
  } catch (err) {
    console.warn('User collaborator reference notice:', err.message);
  }

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(result.activity));
  } catch {
    // Ignore storage quota errors
  }

  await recordActivityAuditLog(activityId, {
    action: 'invitation_accepted',
    actorUid: currentUser.uid,
    actorName: displayName,
    actorEmail: currentEmail,
    targetUid: currentUser.uid,
    targetEmail: currentEmail,
    details: `${displayName} (${currentEmail}) accepted admin invitation`,
    permissions: result.grantedPermissions
  });

  invalidateAdminActivitiesCache(currentUser.uid);
  return result;
};

/**
 * Updates an additional admin's 4 independent permissions immediately (Owner only).
 * Prevents users from modifying their own permissions or replacing the Owner.
 */
export const updateAdditionalAdminPermissions = async (
  activityId,
  targetAdminUid,
  newPermissions,
  ownerUser
) => {
  if (!activityId || !targetAdminUid || !ownerUser?.uid) {
    throw new Error('Activity ID, target admin UID, and Owner authentication are required.');
  }

  if (ownerUser.uid === targetAdminUid) {
    throw new Error('Users cannot modify their own permissions.');
  }

  const normalized = normalizeAdminPermissions(newPermissions);
  const now = new Date().toISOString();
  const actRef = doc(db, 'activities', activityId);

  const updatedActivity = await runTransaction(db, async (tx) => {
    const actSnap = await tx.get(actRef);
    if (!actSnap.exists()) {
      throw new Error('Activity not found.');
    }

    const activity = actSnap.data();
    const ownerUid = getActivityOwnerUid(activity);

    if (!isActivityOwner(activity, ownerUser.uid)) {
      throw new Error('Unauthorized: Only the Primary Admin / Owner can update admin permissions.');
    }

    if (targetAdminUid === ownerUid) {
      throw new Error('Cannot alter Primary Admin / Owner privileges.');
    }

    const existingAdmins = Array.isArray(activity.admins) ? activity.admins : [];
    const targetAdmin = existingAdmins.find((a) => a && a.uid === targetAdminUid);
    if (!targetAdmin && !activity.adminPermissions?.[targetAdminUid]) {
      throw new Error('Target user is not an additional admin on this activity.');
    }

    const nextAdmins = existingAdmins.map((a) => {
      if (a && a.uid === targetAdminUid) {
        return {
          ...a,
          permissions: normalized,
          updatedAt: now
        };
      }
      return a;
    });

    const nextAdminPermissions = {
      ...(activity.adminPermissions || {}),
      [targetAdminUid]: normalized
    };

    tx.update(actRef, {
      admins: nextAdmins,
      adminPermissions: nextAdminPermissions,
      updatedAt: now
    });

    return {
      ...activity,
      activityId,
      admins: nextAdmins,
      adminPermissions: nextAdminPermissions,
      updatedAt: now,
      _targetAdmin: targetAdmin
    };
  });

  try {
    const cleanAct = { ...updatedActivity };
    delete cleanAct._targetAdmin;
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(cleanAct));
  } catch {
    // Ignore
  }

  await recordActivityAuditLog(activityId, {
    action: 'admin_permissions_updated',
    actorUid: ownerUser.uid,
    actorName: ownerUser.displayName || ownerUser.email || 'Owner',
    actorEmail: ownerUser.email || '',
    targetUid: targetAdminUid,
    targetEmail: updatedActivity._targetAdmin?.email || '',
    details: `Updated permissions for ${updatedActivity._targetAdmin?.name || updatedActivity._targetAdmin?.email || targetAdminUid}`,
    permissions: normalized
  });

  const cleanResult = { ...updatedActivity };
  delete cleanResult._targetAdmin;
  invalidateAdminActivitiesCache(targetAdminUid);
  invalidateAdminActivitiesCache(ownerUser.uid);
  return cleanResult;
};

/**
 * Updates an accepted additional admin's display name and permissions (Owner only).
 */
export const updateAdditionalAdminDetails = async (
  activityId,
  targetAdminUid,
  newName,
  newPermissions,
  ownerUser
) => {
  if (!activityId || !targetAdminUid || !ownerUser?.uid) {
    throw new Error('Activity ID, target admin UID, and Owner authentication are required.');
  }
  const trimmedName = String(newName || '').trim();
  if (!trimmedName) {
    throw new Error('Admin name is required.');
  }
  const normalized = normalizeAdminPermissions(newPermissions);
  const now = new Date().toISOString();
  const actRef = doc(db, 'activities', activityId);

  const updatedActivity = await runTransaction(db, async (tx) => {
    const actSnap = await tx.get(actRef);
    if (!actSnap.exists()) {
      throw new Error('Activity not found.');
    }
    const activity = actSnap.data();
    const ownerUid = getActivityOwnerUid(activity);
    if (!isActivityOwner(activity, ownerUser.uid)) {
      throw new Error('Unauthorized: Only the Primary Admin / Owner can edit admin details.');
    }
    if (targetAdminUid === ownerUid) {
      throw new Error('Cannot alter Primary Admin / Owner privileges.');
    }
    const existingAdmins = Array.isArray(activity.admins) ? activity.admins : [];
    const nextAdmins = existingAdmins.map((a) =>
      a && a.uid === targetAdminUid
        ? { ...a, name: trimmedName, permissions: normalized, updatedAt: now }
        : a
    );
    const nextAdminPermissions = {
      ...(activity.adminPermissions || {}),
      [targetAdminUid]: normalized
    };
    tx.update(actRef, {
      admins: nextAdmins,
      adminPermissions: nextAdminPermissions,
      updatedAt: now
    });
    return {
      ...activity,
      activityId,
      admins: nextAdmins,
      adminPermissions: nextAdminPermissions,
      updatedAt: now
    };
  });

  try {
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(updatedActivity));
  } catch {
    // Ignore
  }
  invalidateAdminActivitiesCache(targetAdminUid);
  invalidateAdminActivitiesCache(ownerUser.uid);
  return updatedActivity;
};

/**
 * Immediately revokes an additional admin's access to the activity (Owner only).
 * Never allows removing or replacing the Owner.
 */
export const revokeAdditionalAdminAccess = async (activityId, targetAdminUid, ownerUser) => {
  if (!activityId || !targetAdminUid || !ownerUser?.uid) {
    throw new Error('Activity ID, target admin UID, and Owner authentication are required.');
  }

  if (ownerUser.uid === targetAdminUid) {
    throw new Error('Primary Admin / Owner cannot be removed.');
  }

  const now = new Date().toISOString();
  const actRef = doc(db, 'activities', activityId);

  const updatedActivity = await runTransaction(db, async (tx) => {
    const actSnap = await tx.get(actRef);
    if (!actSnap.exists()) {
      throw new Error('Activity not found.');
    }

    const activity = actSnap.data();
    const ownerUid = getActivityOwnerUid(activity);

    if (!isActivityOwner(activity, ownerUser.uid)) {
      throw new Error('Unauthorized: Only the Primary Admin / Owner can revoke admin access.');
    }

    if (targetAdminUid === ownerUid) {
      throw new Error('Unauthorized: Primary Admin / Owner cannot be removed or replaced.');
    }

    const existingAdmins = Array.isArray(activity.admins) ? activity.admins : [];
    const targetAdmin = existingAdmins.find((a) => a && a.uid === targetAdminUid);

    const nextAdminUids = (Array.isArray(activity.adminUids) ? activity.adminUids : [])
      .filter((id) => id !== targetAdminUid);
    const nextAdmins = existingAdmins.filter((a) => a && a.uid !== targetAdminUid);
    const nextAdminPermissions = { ...(activity.adminPermissions || {}) };
    delete nextAdminPermissions[targetAdminUid];

    tx.update(actRef, {
      adminUids: nextAdminUids,
      admins: nextAdmins,
      adminPermissions: nextAdminPermissions,
      updatedAt: now
    });

    return {
      ...activity,
      activityId,
      adminUids: nextAdminUids,
      admins: nextAdmins,
      adminPermissions: nextAdminPermissions,
      updatedAt: now,
      _revokedTarget: targetAdmin
    };
  });

  try {
    const cleanAct = { ...updatedActivity };
    delete cleanAct._revokedTarget;
    localStorage.setItem(`quizora_activity_${activityId}`, JSON.stringify(cleanAct));
  } catch {
    // Ignore
  }

  await recordActivityAuditLog(activityId, {
    action: 'admin_access_revoked',
    actorUid: ownerUser.uid,
    actorName: ownerUser.displayName || ownerUser.email || 'Owner',
    actorEmail: ownerUser.email || '',
    targetUid: targetAdminUid,
    targetEmail: updatedActivity._revokedTarget?.email || '',
    details: `Revoked admin access for ${updatedActivity._revokedTarget?.name || updatedActivity._revokedTarget?.email || targetAdminUid}`
  });

  const cleanResult = { ...updatedActivity };
  delete cleanResult._revokedTarget;
  invalidateAdminActivitiesCache(targetAdminUid);
  invalidateAdminActivitiesCache(ownerUser.uid);
  return cleanResult;
};

/**
 * Helper to format enabled permission labels cleanly.
 */
export const formatEnabledPermissionsList = (permissions) => {
  const norm = normalizeAdminPermissions(permissions);
  const labels = [];
  if (norm[ACTIVITY_PERMISSIONS.QUESTION_GENERATION]) labels.push('Question Generation');
  if (norm[ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION]) labels.push('Participant Form Generation');
  if (norm[ACTIVITY_PERMISSIONS.EVALUATION]) labels.push('Evaluation');
  if (norm[ACTIVITY_PERMISSIONS.EDIT]) labels.push('Edit');
  if (norm[ACTIVITY_PERMISSIONS.PREVIEW]) labels.push('Preview');
  return labels;
};
