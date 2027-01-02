import { useState, useEffect, useCallback, useMemo } from 'react';
import { useRouter } from '../../router';
import { getAdminActivities, getAdminSubmissions, duplicateAdminActivity, deleteAdminActivity, subscribeAdminActivities } from '../../services/adminService';
import {
  ACTIVITY_PERMISSIONS,
  ACTIVITY_PERMISSION_LIST,
  getActivityAdminsRoster,
  getActivityPermissionsForUser,
  hasActivityPermission,
  isActivityOwner,
  isAuthorizedActivityAdmin
} from '../../services/activityPermissionService';
import { getActivityById } from '../../services/activityService';
import { copyTextToClipboard } from '../../services/invitationService';
import { sortNewestFirst } from '../../utils/timeUtils';
import { getActivityTypeDisplayLabel, getNormalizedPurposeCategory } from '../../utils/activityTypeUtils';
import { syncServerTime, getSynchronizedTime } from '../../services/timeSyncService';
import { computeSubAdminActivityState } from '../../utils/subAdminWorkflowUtils';
import {
  subscribeSubAdminStates,
  withdrawSubAdminPermission,
  dismissCompletedSubAdminAssignment
} from '../../services/subAdminService';
import { SubAdminFormPreviewModal, SubAdminViewEditsModal } from './SubAdminReadOnlyModals';
import SubmissionsList from './SubmissionsList';
import ManageAdminsModal from './ManageAdminsModal';
import ActivityAccessDenied from './ActivityAccessDenied';
import ClickableTruncatedText from '../Common/ClickableTruncatedText';

export default function AdminHome({
  user,
  profileData,
  onSelectOption,
  onOpenCreate,
  onEditActivity,
  onOpenShareLink,
  onOpenSubmissions,
  onOpenResults,
  onOpenManageAdmins,
  onCloseModal,
  initialSubmissionsActivityId,
  initialResultsActivityId,
  initialManageAdminsActivityId
}) {
  const { navigate } = useRouter();
  const [activities, setActivities] = useState([]);
  const [submissions, setSubmissions] = useState([]);
  const [loading, setLoading] = useState(true);

  const [searchQuery, setSearchQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('All');

  const [copiedId, setCopiedId] = useState(null);
  const [actionNotice, setActionNotice] = useState(null);
  const [manualSubmissionsActivity, setManualSubmissionsActivity] = useState(null);
  const [manualResultsActivity, setManualResultsActivity] = useState(null);
  const [manualManageAdminsActivity, setManualManageAdminsActivity] = useState(null);
  const [directRouteActivity, setDirectRouteActivity] = useState(null);
  const [deleteTargetActivity, setDeleteTargetActivity] = useState(null);
  const [deletingActivity, setDeletingActivity] = useState(false);
  const [openCompletedMenuId, setOpenCompletedMenuId] = useState(null);
  const [openCompletedMenuUp, setOpenCompletedMenuUp] = useState(false);
  const [openActiveMenuId, setOpenActiveMenuId] = useState(null);
  const [openActiveMenuUp, setOpenActiveMenuUp] = useState(false);
  const [activeDetailsModalAct, setActiveDetailsModalAct] = useState(null);
  const [subAdminStates, setSubAdminStates] = useState({});
  const [syncedNowMs, setSyncedNowMs] = useState(() => getSynchronizedTime());
  const [exitTarget, setExitTarget] = useState(null); // { activity, activePermissions, selectedPerm }
  const [exitingAssignment, setExitingAssignment] = useState(false);
  const [dismissTargetActivity, setDismissTargetActivity] = useState(null);
  const [dismissingAssignment, setDismissingAssignment] = useState(false);
  const [formPreviewActivity, setFormPreviewActivity] = useState(null);
  const [viewEditsTarget, setViewEditsTarget] = useState(null); // { activity, editedSections }

  useEffect(() => {
    let active = true;
    const refreshTime = () => {
      syncServerTime().then(() => {
        if (active) setSyncedNowMs(getSynchronizedTime());
      });
    };
    refreshTime();
    const timer = setInterval(() => {
      if (active) setSyncedNowMs(getSynchronizedTime());
    }, 5000);
    const handleVisibilityOrFocus = () => {
      if (active && document.visibilityState !== 'hidden') {
        setSyncedNowMs(getSynchronizedTime());
      }
    };
    window.addEventListener('online', refreshTime);
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener('online', refreshTime);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
    };
  }, []);

  // Schedule an exact tick when the next upcoming activity endTime arrives
  useEffect(() => {
    let nextDelayMs = null;
    for (const act of activities) {
      if (!act || act.status === 'draft') continue;
      const endMs = act.endTimeMs ?? (act.endTime ? Date.parse(String(act.endTime)) : NaN);
      if (typeof endMs === 'number' && !Number.isNaN(endMs) && endMs > syncedNowMs) {
        const diff = endMs - syncedNowMs + 100;
        if (nextDelayMs === null || diff < nextDelayMs) {
          nextDelayMs = diff;
        }
      }
    }
    if (nextDelayMs === null || nextDelayMs > 2147483647) return undefined;
    const timeoutId = setTimeout(() => {
      setSyncedNowMs(getSynchronizedTime());
    }, Math.max(50, nextDelayMs));
    return () => clearTimeout(timeoutId);
  }, [activities, syncedNowMs]);

  const subAdminActivityIdsKey = useMemo(() => {
    const uid = user?.uid;
    if (!uid) return '';
    return activities
      .filter((a) => a?.activityId && !isActivityOwner(a, uid) && isAuthorizedActivityAdmin(a, uid))
      .map((a) => a.activityId)
      .sort()
      .join(',');
  }, [activities, user]);

  useEffect(() => {
    const uid = user?.uid;
    if (!uid || !subAdminActivityIdsKey) {
      return () => {};
    }
    const ids = subAdminActivityIdsKey.split(',').filter(Boolean);
    return subscribeSubAdminStates(uid, ids, setSubAdminStates);
  }, [user, subAdminActivityIdsKey]);

  useEffect(() => {
    if (!openCompletedMenuId && !openActiveMenuId) return () => {};
    const handleOutsideClick = (e) => {
      if (e.target?.closest?.('.three-dots-menu-wrap')) return;
      setOpenCompletedMenuId(null);
      setOpenActiveMenuId(null);
    };
    document.addEventListener('click', handleOutsideClick, true);
    return () => document.removeEventListener('click', handleOutsideClick, true);
  }, [openCompletedMenuId, openActiveMenuId]);

  // Load direct-routed activity if not yet in activities list
  const directTargetId = initialSubmissionsActivityId && initialSubmissionsActivityId !== 'all'
    ? initialSubmissionsActivityId
    : (initialResultsActivityId || initialManageAdminsActivityId || null);

  useEffect(() => {
    let active = true;
    if (directTargetId && !activities.some((a) => a.activityId === directTargetId)) {
      getActivityById(directTargetId).then((act) => {
        if (active && act) setDirectRouteActivity(act);
      });
    }
    return () => {
      active = false;
    };
  }, [directTargetId, activities]);

  const resolveActivityById = useCallback((id) => {
    if (!id) return null;
    if (id === 'all') return { activityId: 'all', title: 'All Authorized Activities' };
    const found = activities.find((a) => a.activityId === id);
    if (found) return found;
    if (directRouteActivity && directRouteActivity.activityId === id) return directRouteActivity;
    return { activityId: id, title: 'Activity' };
  }, [activities, directRouteActivity]);

  const selectedSubmissionsActivity = useMemo(() => {
    if (manualSubmissionsActivity) return manualSubmissionsActivity;
    if (!initialSubmissionsActivityId) return null;
    return resolveActivityById(initialSubmissionsActivityId);
  }, [manualSubmissionsActivity, initialSubmissionsActivityId, resolveActivityById]);

  const selectedResultsActivity = useMemo(() => {
    if (manualResultsActivity) return manualResultsActivity;
    if (!initialResultsActivityId) return null;
    return resolveActivityById(initialResultsActivityId);
  }, [manualResultsActivity, initialResultsActivityId, resolveActivityById]);

  const selectedManageAdminsActivity = useMemo(() => {
    if (manualManageAdminsActivity) return manualManageAdminsActivity;
    if (!initialManageAdminsActivityId) return null;
    return resolveActivityById(initialManageAdminsActivityId);
  }, [manualManageAdminsActivity, initialManageAdminsActivityId, resolveActivityById]);

  const handleCloseSubmissions = () => {
    setManualSubmissionsActivity(null);
    if (onCloseModal) onCloseModal();
  };

  const handleCloseResults = () => {
    setManualResultsActivity(null);
    if (onCloseModal) onCloseModal();
  };

  const handleCloseManageAdmins = () => {
    setManualManageAdminsActivity(null);
    if (onCloseModal) onCloseModal();
  };

  // Load owned AND shared authorized activities & evaluation-authorized submissions
  const loadData = useCallback(async () => {
    if (!user?.uid) return;
    try {
      const [acts, subs] = await Promise.all([
        getAdminActivities(user.uid),
        getAdminSubmissions(user.uid)
      ]);
      const authorizedActivities = (acts || []).filter((a) => isAuthorizedActivityAdmin(a, user.uid));
      setActivities(authorizedActivities);
      setSubmissions(subs || []);
    } catch (err) {
      console.warn("Error loading admin dashboard data:", err);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    let active = true;
    let unsubscribe = () => {};

    if (user?.uid) {
      Promise.resolve().then(() => {
        if (active) loadData();
      });

      unsubscribe = subscribeAdminActivities(user.uid, (realtimeActs) => {
        if (active) {
          const authorizedActs = (realtimeActs || []).filter((a) => isAuthorizedActivityAdmin(a, user.uid));
          setActivities(authorizedActs);
          setLoading(false);
          // Refresh submissions so newly granted/revoked Evaluation permissions take effect immediately
          getAdminSubmissions(user.uid)
            .then((subs) => {
              if (active) setSubmissions(subs || []);
            })
            .catch(() => {});
        }
      });
    }

    return () => {
      active = false;
      unsubscribe();
    };
  }, [user, loadData]);

  const handleCopyLink = async (act) => {
    const link = act.shareUrl || `${window.location.origin}/activity/${act.activityId}`;
    const copied = await copyTextToClipboard(link);
    if (copied) {
      setCopiedId(act.activityId);
      setActionNotice({ type: 'success', message: `Copied link for "${act.title || 'Activity'}" to clipboard.` });
      setTimeout(() => {
        setCopiedId(null);
        setActionNotice(null);
      }, 3000);
    }
  };

  const handleDuplicate = async (act) => {
    if (!isActivityOwner(act, user.uid)) {
      setActionNotice({ type: 'error', message: "Only the Primary Admin / Owner can duplicate an activity." });
      return;
    }
    try {
      await duplicateAdminActivity(act, user.uid);
      setActionNotice({ type: 'success', message: `Duplicated "${act.title || 'Activity'}" successfully as a new draft.` });
      await loadData();
      setTimeout(() => setActionNotice(null), 4000);
    } catch (err) {
      setActionNotice({ type: 'error', message: err.message || "Failed to duplicate activity." });
      setTimeout(() => setActionNotice(null), 4000);
    }
  };

  const handleConfirmDeleteActivity = async () => {
    if (!deleteTargetActivity || !user?.uid) return;
    if (!isActivityOwner(deleteTargetActivity, user.uid)) {
      setActionNotice({ type: 'error', message: "Only the Primary Admin / Owner can delete an activity." });
      setDeleteTargetActivity(null);
      return;
    }
    setDeletingActivity(true);
    try {
      await deleteAdminActivity(deleteTargetActivity.activityId, user.uid);
      setActivities((prev) => prev.filter((a) => a.activityId !== deleteTargetActivity.activityId));
      setActionNotice({ type: 'success', message: `Activity "${deleteTargetActivity.title || 'Activity'}" deleted successfully.` });
      setTimeout(() => setActionNotice(null), 4000);
      setDeleteTargetActivity(null);
    } catch (err) {
      console.error("Error deleting activity:", err);
      setActionNotice({ type: 'error', message: err.message || "Failed to delete activity. Please try again." });
      setTimeout(() => setActionNotice(null), 4000);
    } finally {
      setDeletingActivity(false);
    }
  };

  const handleConfirmExitAssignment = async () => {
    if (!exitTarget?.activity?.activityId || !exitTarget?.selectedPerm || !user?.uid) return;
    setExitingAssignment(true);
    try {
      await withdrawSubAdminPermission(exitTarget.activity.activityId, user, exitTarget.selectedPerm);
      setActionNotice({
        type: 'success',
        message: `You exited the "${exitTarget.selectedPerm}" responsibility for "${exitTarget.activity.title || 'Activity'}".`
      });
      setTimeout(() => setActionNotice(null), 4000);
      setExitTarget(null);
    } catch (err) {
      console.error('Exit assignment error:', err);
      setActionNotice({
        type: 'error',
        message: err.message || 'Failed to exit assignment. Please try again.'
      });
      setTimeout(() => setActionNotice(null), 4000);
    } finally {
      setExitingAssignment(false);
    }
  };

  const handleConfirmDismissCompleted = async () => {
    if (!dismissTargetActivity?.activityId || !user?.uid) return;
    setDismissingAssignment(true);
    try {
      await dismissCompletedSubAdminAssignment(dismissTargetActivity.activityId, user.uid);
      setActionNotice({
        type: 'success',
        message: `Removed "${dismissTargetActivity.title || 'Activity'}" from your personal completed list.`
      });
      setTimeout(() => setActionNotice(null), 4000);
      setDismissTargetActivity(null);
    } catch (err) {
      console.error('Dismiss completed error:', err);
      setActionNotice({
        type: 'error',
        message: err.message || 'Failed to remove completed assignment.'
      });
      setTimeout(() => setActionNotice(null), 4000);
    } finally {
      setDismissingAssignment(false);
    }
  };

  const isActivityDraft = (act) => act?.status === 'draft';

  const isActivityActive = (act) => {
    if (act.status === 'draft') {
      return false;
    }
    if (act.status === 'completed' || act.status === 'expired' || act.computedStatus === 'Completed' || act.computedStatus === 'Expired') {
      return false;
    }
    const end = act.endTimeMs ? new Date(act.endTimeMs) : (act.endTime ? new Date(act.endTime) : null);
    const isValidEnd = end && !isNaN(end.getTime());
    if (isValidEnd && syncedNowMs >= end.getTime()) {
      return false;
    }
    const isPublished = act.status === 'published' || act.status === 'active' || act.shareUrl || act.computedStatus === 'Active';
    return !!isPublished;
  };

  const isActivityCompleted = (act) => {
    if (act.status === 'draft') return false;
    const end = act.endTimeMs ? new Date(act.endTimeMs) : (act.endTime ? new Date(act.endTime) : null);
    const isValidEnd = end && !isNaN(end.getTime());
    const isExplicitlyCompleted =
      act.status === 'completed' ||
      act.status === 'expired' ||
      act.computedStatus === 'Completed' ||
      act.computedStatus === 'Expired';
    const isEndPassed = isValidEnd && syncedNowMs >= end.getTime();
    return isExplicitlyCompleted || isEndPassed;
  };

  const filterActivityItem = (act) => {
    if (!isAuthorizedActivityAdmin(act, user?.uid)) return false;

    if (searchQuery.trim()) {
      const titleLower = (act.title || '').toLowerCase();
      const subjectLower = (act.subject || '').toLowerCase();
      const queryLower = searchQuery.trim().toLowerCase();
      if (!titleLower.includes(queryLower) && !subjectLower.includes(queryLower)) {
        return false;
      }
    }

    if (typeFilter !== 'All') {
      const normalizedCategory = getNormalizedPurposeCategory(act);
      if (normalizedCategory.toLowerCase() !== typeFilter.toLowerCase()) {
        return false;
      }
    }

    return true;
  };

  const sortedActivities = useMemo(() => {
    return sortNewestFirst(activities);
  }, [activities]);

  const draftActivities = sortedActivities.filter((act) => {
    if (!isActivityDraft(act)) return false;
    if (isActivityOwner(act, user?.uid)) return true;
    if (!isAuthorizedActivityAdmin(act, user?.uid)) return false;
    const permsInfo = getActivityPermissionsForUser(act, user?.uid);
    const subState = computeSubAdminActivityState(act, permsInfo, subAdminStates[act.activityId], syncedNowMs);
    return subState.showInDraft;
  });
  const activeActivities = sortedActivities.filter((act) => {
    if (!isAuthorizedActivityAdmin(act, user?.uid)) return false;
    if (isActivityOwner(act, user?.uid)) {
      return isActivityActive(act);
    }
    const permsInfo = getActivityPermissionsForUser(act, user?.uid);
    const subState = computeSubAdminActivityState(act, permsInfo, subAdminStates[act.activityId], syncedNowMs);
    return subState.showInActive;
  });
  const completedActivities = sortedActivities.filter((act) => {
    if (!filterActivityItem(act)) return false;
    if (isActivityOwner(act, user?.uid)) {
      return !isActivityActive(act) && isActivityCompleted(act);
    }
    const permsInfo = getActivityPermissionsForUser(act, user?.uid);
    const subState = computeSubAdminActivityState(act, permsInfo, subAdminStates[act.activityId], syncedNowMs);
    return subState.showInComplete;
  });

  const submissionsByActivity = useMemo(() => {
    const map = new Map();
    for (const s of submissions) {
      if (!s?.activityId) continue;
      const list = map.get(s.activityId);
      if (list) list.push(s);
      else map.set(s.activityId, [s]);
    }
    return map;
  }, [submissions]);

  const getSubmissionsForActivity = (activityId) => {
    return submissionsByActivity.get(activityId) || [];
  };

  const getAverageScoreText = (activityId) => {
    const subs = getSubmissionsForActivity(activityId);
    const scoredSubs = subs.filter((s) => s.score !== undefined && s.score !== null);
    if (scoredSubs.length === 0) return 'N/A';

    const totalPerc = scoredSubs.reduce((acc, curr) => {
      if (curr.percentage !== undefined && curr.percentage !== null) {
        return acc + Number(curr.percentage);
      }
      if (curr.totalMarks && curr.totalMarks > 0) {
        return acc + (Number(curr.score) / Number(curr.totalMarks)) * 100;
      }
      return acc + Number(curr.score);
    }, 0);

    const avg = Math.round(totalPerc / scoredSubs.length);
    return `${avg}%`;
  };

  const handleCreateClick = () => {
    if (onOpenCreate) {
      onOpenCreate();
    } else if (onSelectOption) {
      onSelectOption('CREATE');
    }
  };

  const renderRoleAndPermissionsBadges = (act) => {
    const permsInfo = getActivityPermissionsForUser(act, user?.uid);
    const roster = getActivityAdminsRoster(act);
    const additionalCount = roster.filter((r) => !r.isOwner).length;

    return (
      <div className="card-admin-role-strip">
        {permsInfo.isOwner ? (
          <span className="badge-owner-pill-sm">
            Primary Owner {additionalCount > 0 ? `• ${additionalCount} Co-Admin${additionalCount === 1 ? '' : 's'}` : ''}
          </span>
        ) : (
          <div className="coadmin-badges-row">
            <span className="badge-coadmin-pill-sm">Additional Admin</span>
            {ACTIVITY_PERMISSION_LIST.filter((p) => permsInfo.permissions[p.key]).map((p) => (
              <span key={p.key} className="perm-mini-tag">{p.shortLabel}</span>
            ))}
          </div>
        )}
      </div>
    );
  };

  const canOpenWorkspace = (permsInfo) => {
    if (!permsInfo?.isAuthorized) return false;
    if (permsInfo.isOwner) return true;
    const p = permsInfo.permissions;
    return p.questionGeneration || p.participantFormGeneration || p.edit;
  };

  const getWorkspaceButtonLabel = (permsInfo, isDraft = false) => {
    if (permsInfo.isOwner) return isDraft ? 'Continue Setup' : 'Edit';
    const p = permsInfo.permissions;
    if (p.edit) return 'Edit';
    if (p.questionGeneration && p.participantFormGeneration) return 'Questions & Form';
    if (p.questionGeneration) return 'Add Questions';
    if (p.participantFormGeneration) return 'Participant Form';
    return 'Open';
  };

  const canEvaluateSelectedSubmissions = useMemo(() => {
    if (!selectedSubmissionsActivity) return false;
    if (selectedSubmissionsActivity.activityId === 'all') return true;
    return hasActivityPermission(selectedSubmissionsActivity, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION);
  }, [selectedSubmissionsActivity, user?.uid]);

  const canViewSelectedResults = useMemo(() => {
    if (!selectedResultsActivity) return false;
    return hasActivityPermission(selectedResultsActivity, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION);
  }, [selectedResultsActivity, user?.uid]);

  const canManageSelectedAdmins = useMemo(() => {
    if (!selectedManageAdminsActivity) return false;
    return isActivityOwner(selectedManageAdminsActivity, user?.uid);
  }, [selectedManageAdminsActivity, user?.uid]);

  return (
    <div className="admin-dashboard-redesign fade-in">
      {actionNotice && (
        <div className={`admin-toast-banner alert-${actionNotice.type} fade-in`}>
          <span>{actionNotice.message}</span>
          <button className="toast-close-btn" onClick={() => setActionNotice(null)}>×</button>
        </div>
      )}

      {/* 1. CREATE SECTION */}
      <section className="create-section mb-8">
        <div className="create-hero-card">
          <div className="create-hero-content">
            <div className="create-badge">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="badge-icon">
                <line x1="12" y1="5" x2="12" y2="19" />
                <line x1="5" y1="12" x2="19" y2="12" />
              </svg>
              <span>Activity Creator</span>
            </div>
            <h1 className="create-hero-title">CREATE</h1>
            <p className="create-hero-desc">
              Create a new Exam, Assignment, Custom Activity or Other Activity.
            </p>
          </div>

          <button
            type="button"
            className="btn btn-create-hero"
            onClick={handleCreateClick}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="btn-plus-icon">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
            <span>Create New Activity</span>
          </button>
        </div>
      </section>

      {/* DRAFTS & COLLABORATIVE WORKSPACE SECTION (Shown when drafts exist) */}
      {!loading && draftActivities.length > 0 && (
        <section className="dashboard-section mb-8">
          <div className="section-header-row">
            <div className="section-title-box">
              <span className="status-draft-indicator"></span>
              <h2 className="section-heading">DRAFTS &amp; COLLABORATION</h2>
            </div>
            <span className="section-count-badge draft-badge">{draftActivities.length} Draft</span>
          </div>

          <div className="activities-grid">
            {draftActivities.map((act) => {
              const permsInfo = getActivityPermissionsForUser(act, user?.uid);
              const showWorkspaceBtn = canOpenWorkspace(permsInfo);
              const subState = !permsInfo.isOwner
                ? computeSubAdminActivityState(act, permsInfo, subAdminStates[act.activityId], syncedNowMs)
                : null;

              return (
                <div key={act.activityId} className="activity-card draft-card-theme">
                  <div className="card-top-bar">
                    <span className={`purpose-tag tag-${(act.purpose || 'Exam').toLowerCase()}`}>
                      {getActivityTypeDisplayLabel(act)}
                    </span>
                    <span className="draft-badge-pill">✎ Draft</span>
                  </div>

                  {renderRoleAndPermissionsBadges(act)}

                  <ClickableTruncatedText
                    as="h3"
                    className="card-activity-title"
                    label="Title"
                    text={act.title || 'Untitled Activity Draft'}
                  />

                  {act.subject && (
                    <p className="card-activity-subject">
                      <ClickableTruncatedText
                        as="span"
                        label="Subject"
                        prefix={<strong>Subject: </strong>}
                        text={act.subject}
                      />
                    </p>
                  )}

                  <div className="card-info-list">
                    <div className="info-item">
                      <span className="info-label">Primary Owner:</span>
                      <ClickableTruncatedText
                        as="span"
                        className="info-value"
                        label="Admin Name"
                        text={act.ownerName || act.adminName || 'Owner'}
                      />
                    </div>
                    <div className="info-item">
                      <span className="info-label">Last Updated:</span>
                      <span className="info-value">
                        {act.updatedAt ? new Date(act.updatedAt).toLocaleString() : 'Recently'}
                      </span>
                    </div>
                  </div>

                  <div className="card-buttons-row">
                    {!permsInfo.isOwner && subState ? (
                      <>
                        {subState.draftActions.map((actionItem) => (
                          <button
                            key={actionItem.permissionKey}
                            type="button"
                            className="btn btn-card-action btn-edit"
                            onClick={() => {
                              const stepNum = actionItem.permissionKey === 'questionGeneration' ? 2 : 3;
                              if (onEditActivity) onEditActivity({ ...act, initialStep: stepNum });
                            }}
                          >
                            <span>{actionItem.label}</span>
                          </button>
                        ))}
                        <button
                          type="button"
                          className="btn btn-card-action btn-delete-activity"
                          onClick={() =>
                            setExitTarget({
                              activity: act,
                              activePermissions: subState.draftActions.map((d) => d.permissionKey),
                              selectedPerm: subState.draftActions[0]?.permissionKey || ''
                            })
                          }
                        >
                          <span>Exit</span>
                        </button>
                      </>
                    ) : (
                      <>
                        {showWorkspaceBtn && (
                          <button
                            type="button"
                            className="btn btn-card-action btn-edit"
                            onClick={() => onEditActivity && onEditActivity(act)}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                            </svg>
                            <span>{getWorkspaceButtonLabel(permsInfo, true)}</span>
                          </button>
                        )}

                    {permsInfo.isOwner && (
                      <button
                        type="button"
                        className="btn btn-card-action btn-manage-admins"
                        onClick={() => {
                          if (onOpenManageAdmins) onOpenManageAdmins(act);
                          else setManualManageAdminsActivity(act);
                        }}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                          <circle cx="9" cy="7" r="4" />
                          <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                          <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                        </svg>
                        <span>Manage Admins</span>
                      </button>
                    )}

                    {permsInfo.isOwner && (
                      <button
                        type="button"
                        className="btn btn-card-action btn-delete-activity"
                        onClick={() => setDeleteTargetActivity(act)}
                        title="Delete Draft"
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                          <polyline points="3 6 5 6 21 6" />
                          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                        </svg>
                        <span>Delete</span>
                      </button>
                    )}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* 2. ACTIVE SECTION */}
      <section className="dashboard-section mb-8">
        <div className="section-header-row">
          <div className="section-title-box">
            <span className="status-live-indicator"></span>
            <h2 className="section-heading">ACTIVE</h2>
          </div>
          <span className="section-count-badge">{activeActivities.length} Active</span>
        </div>

        {loading ? (
          <div className="loading-center py-6">
            <div className="spinner"></div>
            <span>Loading active activities...</span>
          </div>
        ) : activeActivities.length === 0 ? (
          <div className="empty-section-card">
            <div className="empty-icon-circle active-empty">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <polyline points="12 6 12 12 16 14" />
              </svg>
            </div>
            <h3 className="empty-title">No Active Activities</h3>
            <p className="empty-desc">
              {searchQuery || typeFilter !== 'All'
                ? 'No active activities match your search query or filter.'
                : 'There are currently no running exams or assignments.'}
            </p>
          </div>
        ) : (
          <div className="activities-grid admin-active-cards-wrapper">
            {activeActivities.map((act) => {
              const permsInfo = getActivityPermissionsForUser(act, user?.uid);
              const canEval = permsInfo.isOwner || permsInfo.permissions.evaluation;
              const showWorkspaceBtn = canOpenWorkspace(permsInfo);
              const subState = !permsInfo.isOwner
                ? computeSubAdminActivityState(act, permsInfo, subAdminStates[act.activityId], syncedNowMs)
                : null;
              const showShareControls =
                permsInfo.isOwner ||
                permsInfo.permissions.edit ||
                permsInfo.permissions.questionGeneration ||
                permsInfo.permissions.participantFormGeneration;

              const actSubmissions = canEval ? getSubmissionsForActivity(act.activityId) : [];
              const participantCount = actSubmissions.length;
              const link = act.shareUrl || `${window.location.origin}/activity/${act.activityId}`;
              const isCopied = copiedId === act.activityId;
              const isMobileMenuOpen = openActiveMenuId === act.activityId;

              const handleSubAdminAction = (permissionKey) => {
                if (permissionKey === 'questionGeneration') {
                  if (onEditActivity) onEditActivity({ ...act, participantSubmissionsCount: participantCount, initialStep: 2 });
                } else if (permissionKey === 'participantFormGeneration') {
                  if (onEditActivity) onEditActivity({ ...act, participantSubmissionsCount: participantCount, initialStep: 3 });
                } else if (permissionKey === 'evaluation') {
                  if (onOpenSubmissions) onOpenSubmissions(act);
                  else setManualSubmissionsActivity(act);
                } else if (permissionKey === 'edit') {
                  if (onEditActivity) onEditActivity({ ...act, participantSubmissionsCount: participantCount, initialStep: 1 });
                } else if (permissionKey === 'preview') {
                  navigate(`/activity/${act.activityId}?preview=1`);
                }
              };

              return (
                <div key={act.activityId} className="admin-active-item-shell">
                  {/* Mobile-only History-style compact row with Start & End Time */}
                  <div className="history-item-card history-minimal-row admin-active-mobile-row">
                    <div className="admin-active-mobile-content">
                      <div className="history-item-main history-minimal-main">
                        <div className="history-item-top-inline">
                          <span className={`purpose-tag tag-${(act.purpose || 'Exam').toLowerCase()}`}>
                            {act.purpose || 'Exam'}
                          </span>
                          <span className="active-badge-pill">● Active</span>
                        </div>
                        <ClickableTruncatedText
                          as="h4"
                          className="history-item-title history-minimal-title"
                          label="Title"
                          text={act.title || 'Untitled Activity'}
                        />
                      </div>
                      <div className="admin-active-mobile-times">
                        <span>
                          <strong>Start:</strong> {act.startTime ? new Date(act.startTime).toLocaleString() : 'Not Set'}
                        </span>
                        <span>
                          <strong>End:</strong> {act.endTime ? new Date(act.endTime).toLocaleString() : 'Not Set'}
                        </span>
                      </div>
                    </div>

                    <div className="history-item-meta history-minimal-meta">
                      <div className="three-dots-menu-wrap" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="btn-three-dots"
                          aria-label={`Actions for ${act.title || 'Activity'}`}
                          onClick={(e) => {
                            if (isMobileMenuOpen) {
                              setOpenActiveMenuId(null);
                            } else {
                              const rect = e.currentTarget.getBoundingClientRect();
                              setOpenActiveMenuUp(window.innerHeight - rect.bottom < 260);
                              setOpenActiveMenuId(act.activityId);
                            }
                          }}
                        >
                          ⋮
                        </button>

                        {isMobileMenuOpen && (
                          <div className={`three-dots-dropdown ${openActiveMenuUp ? 'open-up' : ''}`}>
                            <button
                              type="button"
                              className="three-dots-item"
                              onClick={() => {
                                setOpenActiveMenuId(null);
                                setActiveDetailsModalAct({ act, participantCount, link, canEval });
                              }}
                            >
                              Details
                            </button>
                            {!permsInfo.isOwner && subState ? (
                              <>
                                {subState.activeActions.map((actionItem) => (
                                  <button
                                    key={actionItem.permissionKey}
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      handleSubAdminAction(actionItem.permissionKey);
                                    }}
                                  >
                                    {actionItem.label}
                                  </button>
                                ))}
                                {showShareControls && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      handleCopyLink(act);
                                    }}
                                  >
                                    {isCopied ? '✓ Copied!' : 'Copy Link'}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="three-dots-item danger"
                                  onClick={() => {
                                    setOpenActiveMenuId(null);
                                    setExitTarget({
                                      activity: act,
                                      activePermissions: subState.activePermissions,
                                      selectedPerm: subState.activePermissions[0] || ''
                                    });
                                  }}
                                >
                                  Exit
                                </button>
                              </>
                            ) : (
                              <>
                                {(permsInfo.isOwner || permsInfo.permissions?.preview === true) && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      navigate(`/activity/${act.activityId}?preview=1`);
                                    }}
                                  >
                                    Preview
                                  </button>
                                )}
                                {showWorkspaceBtn && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      const subsCount = getSubmissionsForActivity(act.activityId).length;
                                      if (onEditActivity) {
                                        onEditActivity({ ...act, participantSubmissionsCount: subsCount });
                                      }
                                    }}
                                  >
                                    {getWorkspaceButtonLabel(permsInfo)}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="three-dots-item"
                                  onClick={() => {
                                    setOpenActiveMenuId(null);
                                    handleCopyLink(act);
                                  }}
                                >
                                  {isCopied ? '✓ Copied!' : 'Copy Link'}
                                </button>
                                <button
                                  type="button"
                                  className="three-dots-item"
                                  onClick={() => {
                                    setOpenActiveMenuId(null);
                                    if (onOpenShareLink) onOpenShareLink(act);
                                  }}
                                >
                                  Share Link
                                </button>
                                {canEval && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      if (onOpenSubmissions) onOpenSubmissions(act);
                                      else setManualSubmissionsActivity(act);
                                    }}
                                  >
                                    View Submissions
                                  </button>
                                )}
                                {permsInfo.isOwner && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      if (onOpenManageAdmins) onOpenManageAdmins(act);
                                      else setManualManageAdminsActivity(act);
                                    }}
                                  >
                                    Manage Admins
                                  </button>
                                )}
                                {permsInfo.isOwner && (
                                  <button
                                    type="button"
                                    className="three-dots-item danger"
                                    onClick={() => {
                                      setOpenActiveMenuId(null);
                                      setDeleteTargetActivity(act);
                                    }}
                                  >
                                    Delete
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Desktop Active Card (unchanged) */}
                  <div className="activity-card active-card-theme admin-active-desktop-card">
                  <div className="card-top-bar">
                    <span className={`purpose-tag tag-${(act.purpose || 'Exam').toLowerCase()}`}>
                      {getActivityTypeDisplayLabel(act)}
                    </span>
                    <span className="active-badge-pill">● Active</span>
                  </div>

                  {renderRoleAndPermissionsBadges(act)}

                  <ClickableTruncatedText
                    as="h3"
                    className="card-activity-title"
                    label="Title"
                    text={act.title || 'Untitled Activity'}
                  />

                  {act.subject && (
                    <p className="card-activity-subject">
                      <ClickableTruncatedText
                        as="span"
                        label="Subject"
                        prefix={<strong>Subject: </strong>}
                        text={act.subject}
                      />
                    </p>
                  )}

                  <div className="card-info-list">
                    <div className="info-item">
                      <span className="info-label">Start Date & Time:</span>
                      <span className="info-value">
                        {act.startTime ? new Date(act.startTime).toLocaleString() : 'Not Set'}
                      </span>
                    </div>

                    <div className="info-item">
                      <span className="info-label">End Date & Time:</span>
                      <span className="info-value">
                        {act.endTime ? new Date(act.endTime).toLocaleString() : 'Not Set'}
                      </span>
                    </div>

                    {canEval && (
                      <div className="info-item highlight-item">
                        <span className="info-label">Participants:</span>
                        <span className="info-value participant-live-count">
                          <svg className="users-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                            <circle cx="9" cy="7" r="4" />
                            <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                          </svg>
                          {participantCount} {participantCount === 1 ? 'Participant' : 'Participants'}
                        </span>
                      </div>
                    )}

                    {showShareControls && (
                      <div className="info-item link-item">
                        <span className="info-label">Activity Link:</span>
                        <a
                          href={link}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="activity-url-link"
                          title={link}
                        >
                          {link}
                        </a>
                      </div>
                    )}
                  </div>

                  {/* ACTIVE CARD BUTTONS */}
                  <div className="card-buttons-row">
                    {!permsInfo.isOwner && subState ? (
                      <>
                        {subState.activeActions.map((actionItem) => (
                          <button
                            key={actionItem.permissionKey}
                            type="button"
                            className={`btn btn-card-action ${
                              actionItem.permissionKey === 'evaluation'
                                ? 'btn-submissions'
                                : actionItem.permissionKey === 'preview'
                                ? 'btn-open'
                                : 'btn-edit'
                            }`}
                            onClick={() => handleSubAdminAction(actionItem.permissionKey)}
                          >
                            <span>{actionItem.label}</span>
                          </button>
                        ))}
                        {showShareControls && (
                          <button
                            type="button"
                            className={`btn btn-card-action btn-copy ${isCopied ? 'copied' : ''}`}
                            onClick={() => handleCopyLink(act)}
                          >
                            <span>{isCopied ? 'Copied!' : 'Copy Link'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-card-action btn-delete-activity"
                          onClick={() =>
                            setExitTarget({
                              activity: act,
                              activePermissions: subState.activePermissions,
                              selectedPerm: subState.activePermissions[0] || ''
                            })
                          }
                        >
                          <span>Exit</span>
                        </button>
                      </>
                    ) : (
                      <>
                        {(permsInfo.isOwner || permsInfo.permissions?.preview === true) && (
                          <button
                            type="button"
                            className="btn btn-card-action btn-open"
                            onClick={() => navigate(`/activity/${act.activityId}?preview=1`)}
                            title="Preview activity questions directly"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                              <circle cx="12" cy="12" r="3" />
                            </svg>
                            <span>Preview</span>
                          </button>
                        )}

                        {showWorkspaceBtn && (
                          <button
                            type="button"
                            className="btn btn-card-action btn-edit"
                            onClick={() => {
                              const subsCount = getSubmissionsForActivity(act.activityId).length;
                              if (onEditActivity) {
                                onEditActivity({ ...act, participantSubmissionsCount: subsCount });
                              }
                            }}
                            title={getWorkspaceButtonLabel(permsInfo)}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                              <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                            </svg>
                            <span>{getWorkspaceButtonLabel(permsInfo)}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          className={`btn btn-card-action btn-copy ${isCopied ? 'copied' : ''}`}
                          onClick={() => handleCopyLink(act)}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            {isCopied ? (
                              <polyline points="20 6 9 17 4 12" />
                            ) : (
                              <>
                                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                              </>
                            )}
                          </svg>
                          <span>{isCopied ? 'Copied!' : 'Copy Link'}</span>
                        </button>

                        <button
                          type="button"
                          className="btn btn-card-action btn-share"
                          onClick={() => onOpenShareLink && onOpenShareLink(act)}
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <circle cx="18" cy="5" r="3" />
                            <circle cx="6" cy="12" r="3" />
                            <circle cx="18" cy="19" r="3" />
                            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                            <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                          </svg>
                          <span>Share Link</span>
                        </button>

                        {canEval && (
                          <button
                            type="button"
                            className="btn btn-card-action btn-submissions"
                            onClick={() => {
                              if (onOpenSubmissions) {
                                onOpenSubmissions(act);
                              } else {
                                setManualSubmissionsActivity(act);
                              }
                            }}
                            title="View student submissions & grade answers"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                              <polyline points="14 2 14 8 20 8" />
                              <line x1="16" y1="13" x2="8" y2="13" />
                              <line x1="16" y1="17" x2="8" y2="17" />
                            </svg>
                            <span>View Submissions</span>
                          </button>
                        )}

                        {permsInfo.isOwner && (
                          <button
                            type="button"
                            className="btn btn-card-action btn-manage-admins"
                            onClick={() => {
                              if (onOpenManageAdmins) onOpenManageAdmins(act);
                              else setManualManageAdminsActivity(act);
                            }}
                            title="Manage Admins & Permissions"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                              <circle cx="9" cy="7" r="4" />
                              <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
                              <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                            </svg>
                            <span>Manage Admins</span>
                          </button>
                        )}

                        {permsInfo.isOwner && (
                          <button
                            type="button"
                            className="btn btn-card-action btn-delete-activity"
                            onClick={() => setDeleteTargetActivity(act)}
                            title="Delete Activity"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                              <line x1="10" y1="11" x2="10" y2="17" />
                              <line x1="14" y1="11" x2="14" y2="17" />
                            </svg>
                            <span>Delete</span>
                          </button>
                        )}
                      </>
                    )}
                  </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* 3. COMPLETED SECTION */}
      <section className="dashboard-section mb-8">
        <div className="section-header-row">
          <div className="section-title-box">
            <svg className="section-icon completed-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
              <polyline points="22 4 12 14.01 9 11.01" />
            </svg>
            <h2 className="section-heading">COMPLETED</h2>
          </div>
          <span className="section-count-badge completed-badge">{completedActivities.length} Completed</span>
        </div>

        {/* COMPLETED SEARCH & CATEGORY FILTERS TOOLBAR CARD */}
        <div className="filters-toolbar-card mb-4">
          <div className="search-input-box">
            <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              className="form-input search-title-input"
              placeholder="Search completed activities by title..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button className="clear-search-btn" onClick={() => setSearchQuery('')}>×</button>
            )}
          </div>

          <div className="category-filter-pills">
            <span className="filter-lbl">Category:</span>
            {['All', 'Exam', 'Assignment', 'Homework', 'Custom'].map((cat) => (
              <button
                key={cat}
                type="button"
                className={`filter-pill-btn ${typeFilter === cat ? 'active' : ''}`}
                onClick={() => setTypeFilter(cat)}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <div className="loading-center py-6">
            <div className="spinner"></div>
            <span>Loading completed activities...</span>
          </div>
        ) : completedActivities.length === 0 ? (
          <div className="empty-section-card">
            <div className="empty-icon-circle completed-empty">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                <polyline points="22 4 12 14.01 9 11.01" />
              </svg>
            </div>
            <h3 className="empty-title">No Completed Activities</h3>
            <p className="empty-desc">
              {searchQuery || typeFilter !== 'All'
                ? 'No completed activities match your search query or filter.'
                : 'There are no finished exams, assignments, or expired activities.'}
            </p>
          </div>
        ) : (
          <div className="history-list">
            {completedActivities.map((act) => {
              const permsInfo = getActivityPermissionsForUser(act, user?.uid);
              const canEval = permsInfo.isOwner || permsInfo.permissions.evaluation;
              const showWorkspaceBtn = canOpenWorkspace(permsInfo);
              const subState = !permsInfo.isOwner
                ? computeSubAdminActivityState(act, permsInfo, subAdminStates[act.activityId], syncedNowMs)
                : null;

              const actSubmissions = canEval ? getSubmissionsForActivity(act.activityId) : [];
              const totalParticipants = actSubmissions.length;
              const avgScore = canEval ? getAverageScoreText(act.activityId) : 'Restricted';

              const completionDate = act.endTime
                ? new Date(act.endTime).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
                : act.updatedAt
                ? new Date(act.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
                : 'Finished';

              const handleCompletedSubAction = (actionType) => {
                if (actionType === 'preview_questions') {
                  navigate(`/activity/${act.activityId}?preview=1`);
                } else if (actionType === 'preview_form') {
                  setFormPreviewActivity(act);
                } else if (actionType === 'view_submissions') {
                  if (onOpenSubmissions) onOpenSubmissions(act);
                  else setManualSubmissionsActivity(act);
                } else if (actionType === 'view_edits') {
                  setViewEditsTarget({
                    activity: act,
                    editedSections: subState?.editedSections || []
                  });
                }
              };

              const handleCompletedBoxClick = () => {
                if (!permsInfo.isOwner && subState?.completeActions?.length) {
                  handleCompletedSubAction(subState.completeActions[0].actionType);
                  return;
                }
                if (canEval) {
                  if (onOpenSubmissions) onOpenSubmissions(act);
                  else setManualSubmissionsActivity(act);
                } else if (showWorkspaceBtn) {
                  if (onEditActivity) onEditActivity({ ...act, participantSubmissionsCount: totalParticipants });
                } else if (permsInfo.permissions?.preview === true) {
                  navigate(`/activity/${act.activityId}?preview=1`);
                }
              };

              return (
                <div
                  key={act.activityId}
                  className="history-item-card admin-completed-history-card cursor-pointer"
                  onClick={handleCompletedBoxClick}
                >
                  <div className="history-item-main">
                    <span className="type-badge admin">
                      {getActivityTypeDisplayLabel(act)}
                    </span>
                    <div className="admin-completed-title-wrap">
                      <ClickableTruncatedText
                        as="h4"
                        label="Title"
                        text={act.title || 'Untitled Activity'}
                      />
                      {act.subject && (
                        <ClickableTruncatedText
                          as="span"
                          className="text-xs text-muted admin-completed-subject"
                          label="Subject"
                          text={act.subject}
                        />
                      )}
                    </div>
                  </div>

                  <div className="history-item-meta admin-completed-meta">
                    <span className="admin-completed-date">{completionDate}</span>
                    {canEval && (
                      <span className="history-role-tag admin-completed-stats">
                        {totalParticipants} {totalParticipants === 1 ? 'Participant' : 'Participants'} • Avg: {avgScore}
                      </span>
                    )}
                    <span className="completed-badge-pill admin-completed-status">✓ Finished</span>
                  </div>

                  <div
                    className="three-dots-menu-wrap admin-completed-dots"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="btn-three-dots"
                      aria-label="More actions"
                      title="Actions"
                      onClick={(e) => {
                        if (openCompletedMenuId === act.activityId) {
                          setOpenCompletedMenuId(null);
                        } else {
                          const rect = e.currentTarget.getBoundingClientRect();
                          const spaceBelow = window.innerHeight - rect.bottom;
                          setOpenCompletedMenuUp(spaceBelow < 280);
                          setOpenCompletedMenuId(act.activityId);
                        }
                      }}
                    >
                      ⋮
                    </button>

                    {openCompletedMenuId === act.activityId && (
                      <div className={`three-dots-dropdown ${openCompletedMenuUp ? 'open-up' : ''}`}>
                        {!permsInfo.isOwner && subState ? (
                          <>
                            {subState.completeActions.map((actionItem) => (
                              <button
                                key={actionItem.actionType}
                                type="button"
                                className="three-dots-item"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  handleCompletedSubAction(actionItem.actionType);
                                }}
                              >
                                {actionItem.label}
                              </button>
                            ))}
                            <button
                              type="button"
                              className="three-dots-item danger"
                              onClick={() => {
                                setOpenCompletedMenuId(null);
                                setDismissTargetActivity(act);
                              }}
                            >
                              Delete
                            </button>
                          </>
                        ) : (
                          <>
                            {canEval && (
                              <button
                                type="button"
                                className="three-dots-item"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  if (onOpenResults) onOpenResults(act);
                                  else setManualResultsActivity(act);
                                }}
                              >
                                Open Results
                              </button>
                            )}
                            {canEval && (
                              <button
                                type="button"
                                className="three-dots-item"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  if (onOpenSubmissions) onOpenSubmissions(act);
                                  else setManualSubmissionsActivity(act);
                                }}
                              >
                                View Submissions
                              </button>
                            )}
                            {(permsInfo.isOwner || permsInfo.permissions?.preview === true) && (
                              <button
                                type="button"
                                className="three-dots-item"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  navigate(`/activity/${act.activityId}?preview=1`);
                                }}
                              >
                                Preview Questions
                              </button>
                            )}
                            {permsInfo.isOwner && (
                              <button
                                type="button"
                                className="three-dots-item"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  if (onOpenManageAdmins) onOpenManageAdmins(act);
                                  else setManualManageAdminsActivity(act);
                                }}
                              >
                                Manage Admins
                              </button>
                            )}
                            {permsInfo.isOwner && (
                              <button
                                type="button"
                                className="three-dots-item"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  handleDuplicate(act);
                                }}
                              >
                                Duplicate Activity
                              </button>
                            )}
                            {permsInfo.isOwner && (
                              <button
                                type="button"
                                className="three-dots-item danger"
                                onClick={() => {
                                  setOpenCompletedMenuId(null);
                                  setDeleteTargetActivity(act);
                                }}
                              >
                                Delete
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* CONFIRM EXIT ASSIGNMENT MODAL (Sub-Admin) */}
      {exitTarget && (
        <div className="modal-backdrop" onClick={() => !exitingAssignment && setExitTarget(null)}>
          <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <h4 className="modal-title-text text-danger font-bold">Exit This Assignment?</h4>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => !exitingAssignment && setExitTarget(null)}
              >
                ×
              </button>
            </div>
            <div className="modal-body-content py-3">
              <p className="text-sm font-semibold mb-2 text-dark">
                Are you sure you do not want to continue this assigned work?
              </p>
              {exitTarget.activePermissions.length > 1 && (
                <div className="mt-3">
                  <label className="form-label text-xs font-bold mb-1 block">
                    Select responsibility to withdraw:
                  </label>
                  <select
                    className="form-input form-input-sm"
                    value={exitTarget.selectedPerm}
                    onChange={(e) => setExitTarget((prev) => ({ ...prev, selectedPerm: e.target.value }))}
                  >
                    {exitTarget.activePermissions.map((permKey) => {
                      const meta = ACTIVITY_PERMISSION_LIST.find((p) => p.key === permKey);
                      return (
                        <option key={permKey} value={permKey}>
                          {meta ? meta.label : permKey}
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}
              <p className="text-xs text-muted mt-2 mb-0">
                This only withdraws your selected responsibility and does not delete the shared activity or participant records.
              </p>
            </div>
            <div className="modal-footer-bar flex-end gap-2 pt-3 border-top">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setExitTarget(null)}
                disabled={exitingAssignment}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleConfirmExitAssignment}
                disabled={exitingAssignment}
              >
                {exitingAssignment ? 'Exiting...' : 'Confirm Exit'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRM PERSONAL COMPLETE-LIST DELETE MODAL (Sub-Admin) */}
      {dismissTargetActivity && (
        <div className="modal-backdrop" onClick={() => !dismissingAssignment && setDismissTargetActivity(null)}>
          <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <h4 className="modal-title-text text-danger font-bold">Remove Completed Assignment?</h4>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => !dismissingAssignment && setDismissTargetActivity(null)}
              >
                ×
              </button>
            </div>
            <div className="modal-body-content py-3">
              <p className="text-sm font-semibold mb-2 text-dark">
                Remove &ldquo;{dismissTargetActivity.title || 'Untitled Activity'}&rdquo; from your personal Complete list?
              </p>
              <p className="text-xs text-muted mb-0">
                This only removes the entry from your personal dashboard. Shared activity questions, participation forms, and participant submissions are preserved.
              </p>
            </div>
            <div className="modal-footer-bar flex-end gap-2 pt-3 border-top">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setDismissTargetActivity(null)}
                disabled={dismissingAssignment}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleConfirmDismissCompleted}
                disabled={dismissingAssignment}
              >
                {dismissingAssignment ? 'Removing...' : 'Remove from My List'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* READ-ONLY FORM PREVIEW & VIEW EDITS MODALS (Sub-Admin Complete List) */}
      {formPreviewActivity && (
        <SubAdminFormPreviewModal
          activity={formPreviewActivity}
          onClose={() => setFormPreviewActivity(null)}
        />
      )}
      {viewEditsTarget && (
        <SubAdminViewEditsModal
          activity={viewEditsTarget.activity}
          editedSections={viewEditsTarget.editedSections}
          onClose={() => setViewEditsTarget(null)}
        />
      )}

      {/* CONFIRM DELETE ACTIVITY MODAL */}
      {deleteTargetActivity && (
        <div className="modal-backdrop" onClick={() => setDeleteTargetActivity(null)}>
          <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <h4 className="modal-title-text text-danger font-bold">⚠️ Confirm Delete Activity</h4>
              <button type="button" className="modal-close-btn" onClick={() => setDeleteTargetActivity(null)}>×</button>
            </div>
            <div className="modal-body-content py-3">
              <p className="text-sm font-semibold mb-2" style={{ color: '#0f172a' }}>
                Are you sure you want to delete this activity?
              </p>
              <p className="text-xs text-muted mb-2">
                <strong>Activity Title:</strong> {deleteTargetActivity.title || 'Untitled Activity'}
              </p>
              <p className="text-xs text-danger">
                This will permanently remove this activity and all student submissions associated with it. This action cannot be undone.
              </p>
            </div>
            <div className="modal-footer-bar flex-end gap-2 pt-3 border-top">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setDeleteTargetActivity(null)}
                disabled={deletingActivity}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleConfirmDeleteActivity}
                disabled={deletingActivity}
              >
                {deletingActivity ? 'Deleting...' : 'Yes, Delete Activity'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* MANAGE ADMINS MODAL (Owner Only) */}
      {selectedManageAdminsActivity && (
        canManageSelectedAdmins ? (
          <ManageAdminsModal
            activity={selectedManageAdminsActivity}
            user={user}
            profileData={profileData}
            onClose={handleCloseManageAdmins}
          />
        ) : (
          <div className="modal-backdrop" onClick={handleCloseManageAdmins}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
              <ActivityAccessDenied
                title="Owner Access Required"
                activityTitle={selectedManageAdminsActivity.title}
                message="Only the Primary Admin and Owner of this activity can manage admins and permissions."
                requiredPermission="Activity Owner"
                onBackToAdmin={handleCloseManageAdmins}
              />
            </div>
          </div>
        )
      )}

      {/* VIEW SUBMISSIONS MODAL */}
      {selectedSubmissionsActivity && (
        <div className="modal-backdrop" onClick={handleCloseSubmissions}>
          <div className="modal-card extra-wide-modal fullscreen-modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <div style={{ minWidth: 0, flex: 1 }}>
                <ClickableTruncatedText
                  as="h3"
                  className="modal-title-text"
                  label="Title"
                  prefix="Submissions: "
                  text={selectedSubmissionsActivity.title || 'Activity'}
                />
                <p className="modal-subtext">Review answers, grade student papers, and update scores.</p>
              </div>
              <button
                className="modal-close-btn"
                onClick={handleCloseSubmissions}
              >
                ×
              </button>
            </div>
            <div className="modal-body-scroll">
              {canEvaluateSelectedSubmissions ? (
                <SubmissionsList
                  user={user}
                  filterActivityId={selectedSubmissionsActivity.activityId}
                  onBack={handleCloseSubmissions}
                />
              ) : (
                <ActivityAccessDenied
                  title="Evaluation Permission Required"
                  activityTitle={selectedSubmissionsActivity.title}
                  message="You do not have the Evaluation permission for this activity. Only the Owner or an admin granted Evaluation permission can access submissions and grade answers."
                  requiredPermission={ACTIVITY_PERMISSIONS.EVALUATION}
                  onBackToAdmin={handleCloseSubmissions}
                />
              )}
            </div>
          </div>
        </div>
      )}

      {/* OPEN RESULTS MODAL */}
      {selectedResultsActivity && (
        <div className="modal-backdrop" onClick={handleCloseResults}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <div>
                <h3 className="modal-title-text">
                  Results Overview: {selectedResultsActivity.title || 'Activity'}
                </h3>
                <span className="modal-type-badge">
                  {selectedResultsActivity.purpose || 'Exam'}
                </span>
              </div>
              <button
                className="modal-close-btn"
                onClick={handleCloseResults}
              >
                ×
              </button>
            </div>

            <div className="modal-body-content">
              {!canViewSelectedResults ? (
                <ActivityAccessDenied
                  title="Evaluation Permission Required"
                  activityTitle={selectedResultsActivity.title}
                  message="You do not have Evaluation permission to view participant results and evaluation records for this activity."
                  requiredPermission={ACTIVITY_PERMISSIONS.EVALUATION}
                  onBackToAdmin={handleCloseResults}
                />
              ) : (() => {
                const subs = getSubmissionsForActivity(selectedResultsActivity.activityId);
                const avg = getAverageScoreText(selectedResultsActivity.activityId);
                const scoredSubs = subs.filter((s) => s.score !== undefined);

                return (
                  <div className="results-summary-box">
                    <div className="results-stats-grid">
                      <div className="results-stat-card">
                        <span className="stat-value">{subs.length}</span>
                        <span className="stat-label">Total Participants</span>
                      </div>
                      <div className="results-stat-card">
                        <span className="stat-value highlight">{avg}</span>
                        <span className="stat-label">Average Score</span>
                      </div>
                      <div className="results-stat-card">
                        <span className="stat-value">{scoredSubs.length}</span>
                        <span className="stat-label">Graded Submissions</span>
                      </div>
                    </div>

                    <div className="results-details-list mt-4">
                      <h4 className="results-list-heading">Participant Score Breakdown</h4>
                      {subs.length === 0 ? (
                        <p className="no-subs-notice py-4 text-center">No submissions submitted for this activity yet.</p>
                      ) : (
                        <div className="results-table-wrapper">
                          <table className="results-table">
                            <thead>
                              <tr>
                                <th>Participant</th>
                                <th>ID / Roll</th>
                                <th>Score</th>
                                <th>Status</th>
                              </tr>
                            </thead>
                            <tbody>
                              {subs.map((s, idx) => (
                                <tr key={s.submissionId || idx}>
                                  <td>{s.participantDetails?.Name || s.participantName || 'Participant'}</td>
                                  <td>{s.participantDetails?.['Roll Number'] || s.participantDetails?.['Registration Number'] || 'N/A'}</td>
                                  <td><strong>{s.score !== undefined ? `${s.score} pts` : 'Pending'}</strong></td>
                                  <td>
                                    <span className={`status-pill ${s.status === 'Checked' ? 'checked' : 'pending'}`}>
                                      {s.status || 'Pending'}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>

            <div className="modal-footer-bar flex-end">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={handleCloseResults}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile Active Activity Details Modal */}
      {activeDetailsModalAct && (
        <div className="modal-backdrop" onClick={() => setActiveDetailsModalAct(null)}>
          <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <h4 className="modal-title-text m-0">
                {activeDetailsModalAct.act?.title || 'Activity Details'}
              </h4>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setActiveDetailsModalAct(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="modal-body-content py-3 flex flex-col gap-2 text-sm">
              <div className="info-detail-row">
                <span className="text-xs font-semibold text-muted">Start Date &amp; Time</span>
                <span className="text-xs font-bold text-dark">
                  {activeDetailsModalAct.act?.startTime
                    ? new Date(activeDetailsModalAct.act.startTime).toLocaleString()
                    : 'Not Set'}
                </span>
              </div>
              <div className="info-detail-row">
                <span className="text-xs font-semibold text-muted">End Date &amp; Time</span>
                <span className="text-xs font-bold text-dark">
                  {activeDetailsModalAct.act?.endTime
                    ? new Date(activeDetailsModalAct.act.endTime).toLocaleString()
                    : 'Not Set'}
                </span>
              </div>
              {activeDetailsModalAct.canEval && (
                <div className="info-detail-row">
                  <span className="text-xs font-semibold text-muted">Participants</span>
                  <span className="text-xs font-bold text-dark">
                    {activeDetailsModalAct.participantCount}{' '}
                    {activeDetailsModalAct.participantCount === 1 ? 'Participant' : 'Participants'}
                  </span>
                </div>
              )}
              <div className="info-detail-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '4px' }}>
                <span className="text-xs font-semibold text-muted">Activity Link</span>
                <a
                  href={activeDetailsModalAct.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="activity-url-link text-xs"
                  style={{ wordBreak: 'break-all' }}
                >
                  {activeDetailsModalAct.link}
                </a>
              </div>
            </div>
            <div className="modal-footer-bar flex-end pt-3 border-top">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setActiveDetailsModalAct(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
