import { parseScheduleTimeMs } from './scheduleUtils.js';

export const SUB_ADMIN_PERMISSION_KEYS = [
  'questionGeneration',
  'participantFormGeneration',
  'evaluation',
  'edit',
  'preview'
];

export const ACTION_LABELS = {
  questionGeneration: 'Set Questions',
  participantFormGeneration: 'Set Participation Form',
  evaluation: 'View Submissions',
  edit: 'Edit',
  preview: 'Preview'
};

export const COMPLETE_ACTION_LABELS = {
  questionGeneration: 'Preview Questions',
  participantFormGeneration: 'Preview Participation Form',
  evaluation: 'View Submissions',
  edit: 'View Edits',
  preview: 'Preview Questions'
};

/**
 * Computes independent Active / Complete / Withdrawn states and authorized actions
 * for a sub-admin on a single activity.
 */
export const computeSubAdminActivityState = (
  activity,
  permsInfo,
  subAdminState = null,
  nowMs = Date.now()
) => {
  if (!activity || !permsInfo?.isAuthorized || permsInfo.isOwner) {
    return {
      isSubAdmin: false,
      activePermissions: [],
      completePermissions: [],
      withdrawnPermissions: [],
      showInActive: false,
      showInComplete: false,
      activeActions: [],
      completeActions: [],
      editedSections: []
    };
  }

  const perms = permsInfo.permissions || {};
  const withdrawnMap = subAdminState?.withdrawnPermissions || {};
  const statusLower = String(activity.status || '').toLowerCase();
  const computedLower = String(activity.computedStatus || '').toLowerCase();
  const isDraft = statusLower === 'draft';
  const isExplicitlyCompleted =
    statusLower === 'completed' ||
    statusLower === 'expired' ||
    computedLower === 'completed' ||
    computedLower === 'expired';
  const endMs = parseScheduleTimeMs(activity.endTimeMs ?? activity.endTime);
  const hasEnded = isExplicitlyCompleted || (endMs !== null && nowMs >= endMs);

  const activePermissions = [];
  const completePermissions = [];
  const withdrawnPermissions = [];
  const draftActions = [];

  SUB_ADMIN_PERMISSION_KEYS.forEach((key) => {
    const isWithdrawn = withdrawnMap[key] === true;
    const hasPerm = perms[key] === true;

    if (isWithdrawn) {
      withdrawnPermissions.push(key);
      return;
    }
    if (!hasPerm) return;

    if (isDraft) {
      if (key === 'questionGeneration') {
        draftActions.push({ permissionKey: key, label: 'Make Question' });
      } else if (key === 'participantFormGeneration') {
        draftActions.push({ permissionKey: key, label: 'Make Participation Form' });
      }
      return;
    }

    if (key === 'questionGeneration' || key === 'participantFormGeneration') {
      const isDone = subAdminState?.[key]?.completed === true || hasEnded;
      if (isDone) {
        completePermissions.push(key);
      } else {
        activePermissions.push(key);
      }
    } else {
      // evaluation, edit, preview transition to Complete after configured activity end time
      if (hasEnded) {
        completePermissions.push(key);
      } else {
        activePermissions.push(key);
      }
    }
  });

  if (isDraft) {
    return {
      isSubAdmin: true,
      isDraft: true,
      hasEnded: false,
      activePermissions: [],
      completePermissions: [],
      withdrawnPermissions,
      draftActions,
      showInDraft: draftActions.length > 0,
      showInActive: false,
      showInComplete: false,
      activeActions: [],
      completeActions: [],
      editedSections: Array.isArray(subAdminState?.editedSections) ? subAdminState.editedSections : []
    };
  }

  const activeActions = activePermissions.map((key) => ({
    permissionKey: key,
    label: ACTION_LABELS[key]
  }));

  const seenCompleteTypes = new Set();
  const completeActions = [];
  completePermissions.forEach((key) => {
    const actionType =
      key === 'questionGeneration' || key === 'preview'
        ? 'preview_questions'
        : key === 'participantFormGeneration'
        ? 'preview_form'
        : key === 'evaluation'
        ? 'view_submissions'
        : 'view_edits';

    if (seenCompleteTypes.has(actionType)) return;
    seenCompleteTypes.add(actionType);
    completeActions.push({
      permissionKey: key,
      actionType,
      label: COMPLETE_ACTION_LABELS[key]
    });
  });

  const dismissed = subAdminState?.dismissedFromComplete === true;
  const editedSections = Array.isArray(subAdminState?.editedSections)
    ? subAdminState.editedSections
    : [];

  return {
    isSubAdmin: true,
    isDraft: false,
    hasEnded,
    activePermissions,
    completePermissions,
    withdrawnPermissions,
    draftActions: [],
    showInDraft: false,
    showInActive: activePermissions.length > 0,
    showInComplete: completePermissions.length > 0 && !dismissed,
    activeActions,
    completeActions,
    editedSections
  };
};
