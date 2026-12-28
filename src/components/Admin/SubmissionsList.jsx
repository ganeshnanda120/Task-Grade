import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { getAdminSubmissionsPage, getAdminActivities, SUBMISSIONS_PAGE_SIZE } from '../../services/adminService';
import { subscribeActivityById } from '../../services/activityService';
import {
  ACTIVITY_PERMISSIONS,
  hasActivityPermission
} from '../../services/activityPermissionService';
import {
  getEvaluationStats,
  getSubmissionEvaluationStatus,
  getSubmissionPublicationStatus,
  quickPublishSubmissionResult,
  unpublishSubmissionResult,
  softDeleteSubmission,
  restoreDeletedSubmission,
  permanentlyDeleteSubmission
} from '../../services/evaluationService';
import { getBlockedAttemptsForActivity, getAttemptsForActivity } from '../../services/examAttemptService';
import SubmissionChecker from './SubmissionChecker';
import ActivityAccessDenied from './ActivityAccessDenied';
import { AnswerSheetShareWizardModal, ShareManagementModal } from './AnswerSheetShareModals';
import { SHARE_TYPES } from '../../services/answerSheetShareService';
import ClickableTruncatedText from '../Common/ClickableTruncatedText';

export default function SubmissionsList({ user, onBack, filterActivityId }) {
  const [submissions, setSubmissions] = useState([]);
  const [activitiesMap, setActivitiesMap] = useState({});
  const [liveFilteredActivity, setLiveFilteredActivity] = useState(null);
  const [loading, setLoading] = useState(true);
  const [accessDeniedMessage, setAccessDeniedMessage] = useState('');

  // Search & Filter state
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState('all'); // 'all', 'pending', 'partially_checked', 'completed', 'published'
  const [sortBy, setSortBy] = useState('Submission Time');
  const [showSearchInput, setShowSearchInput] = useState(false);
  const [showSortMenu, setShowSortMenu] = useState(false);

  // Selected submission for grading
  const [selectedSubmission, setSelectedSubmission] = useState(null);
  const [openSubMenuId, setOpenSubMenuId] = useState(null);
  const [openSubMenuUp, setOpenSubMenuUp] = useState(false);
  const [showTrashModal, setShowTrashModal] = useState(false);
  const [trashSearchQuery, setTrashSearchQuery] = useState('');
  const [actionBusyId, setActionBusyId] = useState('');
  const [actionNotice, setActionNotice] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [blockedAttempts, setBlockedAttempts] = useState([]);
  const [registeredAttempts, setRegisteredAttempts] = useState([]);
  const [selectedRegisteredParticipant, setSelectedRegisteredParticipant] = useState(null);
  const [submissionsCursor, setSubmissionsCursor] = useState(null);
  const [hasMoreSubmissions, setHasMoreSubmissions] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [shareWizardConfig, setShareWizardConfig] = useState(null);
  const [showShareManageModal, setShowShareManageModal] = useState(false);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    if (!openSubMenuId) return () => {};
    const closeMenu = (e) => {
      if (e.target?.closest?.('.three-dots-menu-wrap')) return;
      setOpenSubMenuId(null);
    };
    document.addEventListener('click', closeMenu, true);
    return () => document.removeEventListener('click', closeMenu, true);
  }, [openSubMenuId]);

  const loadSubmissionsData = useCallback(async () => {
    if (!user?.uid) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setSubmissionsCursor(null);
    setHasMoreSubmissions(false);
    setNowMs(Date.now());
    setAccessDeniedMessage('');
    try {
      const [pageResult, actList, blockedList, attemptsList] = await Promise.all([
        getAdminSubmissionsPage({
          adminUid: user.uid,
          targetActivityId: filterActivityId,
          pageSize: SUBMISSIONS_PAGE_SIZE
        }),
        getAdminActivities(user.uid),
        filterActivityId && filterActivityId !== 'all'
          ? getBlockedAttemptsForActivity(filterActivityId)
          : Promise.resolve([]),
        filterActivityId && filterActivityId !== 'all'
          ? getAttemptsForActivity(filterActivityId)
          : Promise.resolve([])
      ]);
      if (seq !== loadSeqRef.current) return;
      setBlockedAttempts(blockedList || []);
      setRegisteredAttempts(attemptsList || []);

      const aMap = {};
      (actList || []).forEach((a) => {
        aMap[a.activityId] = a;
      });

      setSubmissions(pageResult?.items || []);
      setSubmissionsCursor(pageResult?.nextCursor || null);
      setHasMoreSubmissions(Boolean(pageResult?.hasMore));
      setActivitiesMap(aMap);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (err.message?.startsWith('Unauthorized:')) {
        setAccessDeniedMessage(err.message);
      } else {
        console.warn("Load admin submissions error:", err);
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setLoading(false);
      }
    }
  }, [user, filterActivityId]);

  useEffect(() => {
    if (!user?.uid) return () => {};
    const handleVisibilityRefresh = () => {
      if (document.visibilityState === 'visible' && !selectedSubmission) {
        loadSubmissionsData();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityRefresh);
    return () => document.removeEventListener('visibilitychange', handleVisibilityRefresh);
  }, [user?.uid, selectedSubmission, loadSubmissionsData]);

  const handleLoadMoreSubmissions = useCallback(async () => {
    if (!user?.uid || !hasMoreSubmissions || !submissionsCursor || loadingMore) return;
    const seq = loadSeqRef.current;
    setLoadingMore(true);
    try {
      const nextPage = await getAdminSubmissionsPage({
        adminUid: user.uid,
        targetActivityId: filterActivityId,
        pageSize: SUBMISSIONS_PAGE_SIZE,
        cursorDoc: submissionsCursor
      });
      if (seq !== loadSeqRef.current) return;

      setSubmissions((prev) => {
        const merged = new Map(prev.map((item) => [item.submissionId, item]));
        (nextPage?.items || []).forEach((item) => {
          if (item?.submissionId) {
            merged.set(item.submissionId, item);
          }
        });
        return Array.from(merged.values());
      });
      setSubmissionsCursor(nextPage?.nextCursor || null);
      setHasMoreSubmissions(Boolean(nextPage?.hasMore));
    } catch (err) {
      console.warn('Load more submissions error:', err);
    } finally {
      setLoadingMore(false);
    }
  }, [user, filterActivityId, hasMoreSubmissions, submissionsCursor, loadingMore]);

  // When searching, filtering by status, or sorting by non-default field,
  // automatically fetch remaining pages up to a safe cap (250 items) so typical
  // activities filter completely without loading thousands of docs into memory.
  useEffect(() => {
    let active = true;
    const MAX_AUTO_FILTER_ITEMS = 250;
    const needsFullDataset =
      activeFilter !== 'all' ||
      searchQuery.trim() !== '' ||
      sortBy !== 'Submission Time';
    if (
      needsFullDataset &&
      hasMoreSubmissions &&
      !loading &&
      !loadingMore &&
      submissionsCursor &&
      submissions.length < MAX_AUTO_FILTER_ITEMS
    ) {
      Promise.resolve().then(() => {
        if (active) handleLoadMoreSubmissions();
      });
    }
    return () => {
      active = false;
    };
  }, [
    activeFilter,
    searchQuery,
    sortBy,
    hasMoreSubmissions,
    loading,
    loadingMore,
    submissionsCursor,
    submissions.length,
    handleLoadMoreSubmissions
  ]);

  useEffect(() => {
    if (!filterActivityId || filterActivityId === 'all') return () => {};
    const unsub = subscribeActivityById(filterActivityId, (freshAct) => {
      if (freshAct) {
        setLiveFilteredActivity(freshAct);
        if (!hasActivityPermission(freshAct, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION)) {
          setAccessDeniedMessage('Evaluation permission is required (or was revoked) for this activity.');
        } else {
          setAccessDeniedMessage('');
        }
      }
    });
    return () => unsub();
  }, [filterActivityId, user?.uid]);

  useEffect(() => {
    let active = true;
    if (user?.uid) {
      Promise.resolve().then(() => {
        if (active) loadSubmissionsData();
      });
    }
    return () => {
      active = false;
    };
  }, [user, loadSubmissionsData]);

  // Current activity for this review view
  const currentActivity = useMemo(() => {
    if (!filterActivityId || filterActivityId === 'all') return null;
    if (liveFilteredActivity && liveFilteredActivity.activityId === filterActivityId) {
      return liveFilteredActivity;
    }
    return activitiesMap[filterActivityId] || { activityId: filterActivityId, title: 'Activity' };
  }, [filterActivityId, liveFilteredActivity, activitiesMap]);

  // Submissions filtered strictly to this activity (excluding soft-deleted submissions)
  const activitySubmissions = useMemo(() => {
    const base = (!filterActivityId || filterActivityId === 'all')
      ? submissions
      : submissions.filter((s) => s.activityId === filterActivityId);
    return base.filter((s) => s.deletedByAdmin !== true);
  }, [submissions, filterActivityId]);

  const trashedSubmissions = useMemo(() => {
    const base = (!filterActivityId || filterActivityId === 'all')
      ? submissions
      : submissions.filter((s) => s.activityId === filterActivityId);
    return base.filter(
      (s) => s.deletedByAdmin === true && (!s.deleteExpiresAtMs || Number(s.deleteExpiresAtMs) > nowMs)
    );
  }, [submissions, filterActivityId, nowMs]);

  const filteredTrashedSubmissions = useMemo(() => {
    const q = trashSearchQuery.trim().toLowerCase();
    if (!q) return trashedSubmissions;
    return trashedSubmissions.filter((sub) => {
      const pDetails = sub.participantData || sub.participantDetails || {};
      const allVals = Object.values(pDetails).map((v) => String(v || '').toLowerCase()).join(' ');
      const pName = String(sub.participantName || '').toLowerCase();
      return allVals.includes(q) || pName.includes(q);
    });
  }, [trashedSubmissions, trashSearchQuery]);

  const resolveSubmissionIdentity = useCallback((sub, actForSub) => {
    const formFields = Array.isArray(actForSub?.participantForm) ? actForSub.participantForm : [];
    const firstRequiredField = formFields.find((f) => f && f.required !== false && !f.isOptional);
    const requiredIdentityLabel = firstRequiredField?.label || formFields[0]?.label || 'Name';
    const pDetails = sub.participantData || sub.participantDetails || {};
    const rawIdentityVal = pDetails[requiredIdentityLabel];
    return (rawIdentityVal !== undefined && rawIdentityVal !== null && String(rawIdentityVal).trim() !== '')
      ? String(rawIdentityVal)
      : (requiredIdentityLabel === 'Name' && sub.participantName ? sub.participantName : 'N/A');
  }, []);

  const handleQuickPublish = async (sub) => {
    setOpenSubMenuId(null);
    setActionBusyId(sub.submissionId);
    try {
      const updated = await quickPublishSubmissionResult(sub.submissionId, {
        uid: user?.uid,
        name: user?.displayName || currentActivity?.adminName || 'Admin'
      });
      setSubmissions((prev) =>
        prev.map((item) => (item.submissionId === sub.submissionId ? { ...item, ...updated } : item))
      );
      setSelectedSubmission((prev) =>
        prev?.submissionId === sub.submissionId ? { ...prev, ...updated } : prev
      );
      setActionNotice({ type: 'success', message: 'Result published successfully.' });
      setTimeout(() => setActionNotice(null), 3000);
    } catch (err) {
      setActionNotice({ type: 'error', message: err.message || 'Failed to publish result.' });
    } finally {
      setActionBusyId('');
    }
  };

  const handleQuickUnpublish = async (sub) => {
    setOpenSubMenuId(null);
    setActionBusyId(sub.submissionId);
    try {
      const updated = await unpublishSubmissionResult(sub.submissionId, {
        uid: user?.uid,
        name: user?.displayName || currentActivity?.adminName || 'Admin'
      });
      setSubmissions((prev) =>
        prev.map((item) => (item.submissionId === sub.submissionId ? { ...item, ...updated } : item))
      );
      setSelectedSubmission((prev) =>
        prev?.submissionId === sub.submissionId ? { ...prev, ...updated } : prev
      );
      setActionNotice({ type: 'success', message: 'Result unpublished.' });
      setTimeout(() => setActionNotice(null), 3000);
    } catch (err) {
      setActionNotice({ type: 'error', message: err.message || 'Failed to unpublish result.' });
    } finally {
      setActionBusyId('');
    }
  };

  const handleSoftDelete = async (sub) => {
    setOpenSubMenuId(null);
    setActionBusyId(sub.submissionId);
    try {
      const updated = await softDeleteSubmission(sub.submissionId, {
        uid: user?.uid,
        name: user?.displayName || currentActivity?.adminName || 'Admin'
      });
      setSubmissions((prev) =>
        prev.map((item) => (item.submissionId === sub.submissionId ? { ...item, ...updated } : item))
      );
      setSelectedSubmission((prev) =>
        prev?.submissionId === sub.submissionId ? null : prev
      );
      setActionNotice({ type: 'success', message: 'Submission moved to Trash (kept for 30 days).' });
      setTimeout(() => setActionNotice(null), 3000);
    } catch (err) {
      setActionNotice({ type: 'error', message: err.message || 'Failed to delete submission.' });
    } finally {
      setActionBusyId('');
    }
  };

  const handleRestoreFromTrash = async (sub) => {
    setActionBusyId(sub.submissionId);
    try {
      const updated = await restoreDeletedSubmission(sub.submissionId, {
        uid: user?.uid,
        name: user?.displayName || currentActivity?.adminName || 'Admin'
      });
      setSubmissions((prev) =>
        prev.map((item) => (item.submissionId === sub.submissionId ? { ...item, ...updated } : item))
      );
    } catch (err) {
      setActionNotice({ type: 'error', message: err.message || 'Failed to restore submission.' });
    } finally {
      setActionBusyId('');
    }
  };

  const handlePermanentDeleteFromTrash = async (sub) => {
    setActionBusyId(sub.submissionId);
    try {
      await permanentlyDeleteSubmission(sub.submissionId, {
        uid: user?.uid,
        name: user?.displayName || currentActivity?.adminName || 'Admin'
      });
      setSubmissions((prev) => prev.filter((item) => item.submissionId !== sub.submissionId));
      setSelectedSubmission((prev) =>
        prev?.submissionId === sub.submissionId ? null : prev
      );
    } catch (err) {
      setActionNotice({ type: 'error', message: err.message || 'Failed to permanently delete submission.' });
    } finally {
      setActionBusyId('');
    }
  };

  // High-level activity statistics
  const stats = useMemo(() => {
    return getEvaluationStats(currentActivity, activitySubmissions);
  }, [currentActivity, activitySubmissions]);

  // Combined Registered / Expected participant list (merges attempts + submissions)
  const registeredEntries = useMemo(() => {
    const subByUid = new Map();
    activitySubmissions.forEach((sub) => {
      if (sub?.userUid) subByUid.set(sub.userUid, sub);
    });

    const merged = [];
    const seenUids = new Set();

    registeredAttempts.forEach((att, idx) => {
      const uid = att.participantUid || att.userUid || '';
      if (uid) seenUids.add(uid);
      const matchedSub = uid ? subByUid.get(uid) : null;
      const pDetails = matchedSub?.participantData || matchedSub?.participantDetails || att.participantData || {};
      const identity = matchedSub
        ? resolveSubmissionIdentity(matchedSub, currentActivity)
        : (pDetails.Name || att.participantName || att.participantEmail || 'Participant');
      merged.push({
        key: uid || matchedSub?.submissionId || att.startedAtMs || `registered_${idx}`,
        attempt: att,
        submission: matchedSub || null,
        identity,
        pDetails,
        email: pDetails['Email Address'] || matchedSub?.participantEmail || att.participantEmail || '',
        regNo: pDetails['Registration Number'] || pDetails['Student ID'] || pDetails['Roll Number'] || '',
        registeredAtMs: Number(att.startedAtMs || att.updatedAtMs || (matchedSub?.submittedAt ? new Date(matchedSub.submittedAt).getTime() : 0) || 0)
      });
    });

    activitySubmissions.forEach((sub) => {
      if (sub?.userUid && seenUids.has(sub.userUid)) return;
      const pDetails = sub.participantData || sub.participantDetails || {};
      merged.push({
        key: sub.submissionId || sub.userUid,
        attempt: null,
        submission: sub,
        identity: resolveSubmissionIdentity(sub, currentActivity),
        pDetails,
        email: pDetails['Email Address'] || sub.participantEmail || '',
        regNo: pDetails['Registration Number'] || pDetails['Student ID'] || pDetails['Roll Number'] || '',
        registeredAtMs: sub.submittedAt ? new Date(sub.submittedAt).getTime() : 0
      });
    });

    const filtered = searchQuery.trim()
      ? merged.filter((entry) => {
          const q = searchQuery.toLowerCase();
          return (
            String(entry.identity || '').toLowerCase().includes(q) ||
            String(entry.regNo || '').toLowerCase().includes(q) ||
            String(entry.email || '').toLowerCase().includes(q)
          );
        })
      : merged;

    return [...filtered].sort((a, b) => {
      if (sortBy === 'Name') return String(a.identity).localeCompare(String(b.identity));
      if (sortBy === 'Identifier') return String(a.regNo).localeCompare(String(b.regNo));
      if (sortBy === 'Score') return (b.submission?.score || 0) - (a.submission?.score || 0);
      return Number(b.registeredAtMs || 0) - Number(a.registeredAtMs || 0);
    });
  }, [registeredAttempts, activitySubmissions, currentActivity, resolveSubmissionIdentity, searchQuery, sortBy]);

  // Filtered submissions based on active filter and search query
  const filteredSubmissions = useMemo(() => {
    return activitySubmissions.filter((sub) => {
      const evalStatus = getSubmissionEvaluationStatus(sub, currentActivity);
      const pubStatus = getSubmissionPublicationStatus(sub);

      // Status filters
      if (activeFilter === 'pending' && evalStatus !== 'pending') return false;
      if (activeFilter === 'partially_checked' && evalStatus !== 'partially_checked') return false;
      if (activeFilter === 'completed' && evalStatus !== 'completed') return false;
      if (activeFilter === 'published' && pubStatus !== 'published') return false;

      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const pDetails = sub.participantData || sub.participantDetails || {};
        const name = (pDetails.Name || sub.participantName || '').toLowerCase();
        const regNo = (pDetails['Registration Number'] || pDetails['Student ID'] || pDetails['Roll Number'] || '').toLowerCase();
        const email = (pDetails['Email Address'] || sub.participantEmail || '').toLowerCase();

        return name.includes(q) || regNo.includes(q) || email.includes(q);
      }

      return true;
    });
  }, [activitySubmissions, activeFilter, searchQuery, currentActivity]);

  // Sorted submissions
  const sortedSubmissions = useMemo(() => {
    return [...filteredSubmissions].sort((a, b) => {
      if (sortBy === 'Name') {
        const nameA = a.participantData?.Name || a.participantDetails?.Name || a.participantName || '';
        const nameB = b.participantData?.Name || b.participantDetails?.Name || b.participantName || '';
        return nameA.localeCompare(nameB);
      }
      if (sortBy === 'Identifier') {
        const idA = a.participantData?.['Registration Number'] || a.participantData?.['Student ID'] || a.participantData?.['Roll Number'] || '';
        const idB = b.participantData?.['Registration Number'] || b.participantData?.['Student ID'] || b.participantData?.['Roll Number'] || '';
        return idA.localeCompare(idB);
      }
      if (sortBy === 'Score') {
        return (b.score || 0) - (a.score || 0);
      }
      if (sortBy === 'Status') {
        const sA = getSubmissionEvaluationStatus(a);
        const sB = getSubmissionEvaluationStatus(b);
        return sA.localeCompare(sB);
      }
      // Default: Submission Time (newest first)
      const timeA = new Date(a.submittedAt || 0).getTime();
      const timeB = new Date(b.submittedAt || 0).getTime();
      return timeB - timeA;
    });
  }, [filteredSubmissions, sortBy]);

  if (accessDeniedMessage) {
    return (
      <ActivityAccessDenied
        title="Evaluation Access Restricted"
        activityTitle={currentActivity?.title}
        message={accessDeniedMessage}
        requiredPermission={ACTIVITY_PERMISSIONS.EVALUATION}
        onBackToAdmin={onBack}
      />
    );
  }

  return (
    <div className="submissions-list-container evaluation-dashboard-container fade-in">
      {/* View Header with Activity Context */}
      <div className="submissions-top-toolbar mb-4">
        {filterActivityId ? (
          <div className="toolbar-left">
            <span className="badge badge-primary">{currentActivity?.purpose || 'Exam'} Submissions</span>
            {currentActivity?.subject && (
              <ClickableTruncatedText
                as="span"
                className="badge badge-secondary"
                label="Subject"
                text={currentActivity.subject}
              />
            )}
          </div>
        ) : (
          <div className="toolbar-left">
            <button type="button" className="btn btn-ghost btn-sm mb-2" onClick={onBack}>
              ← Back to Admin Home
            </button>
            <div className="flex-align-center gap-2 mb-1 flex-wrap" style={{ minWidth: 0, maxWidth: '100%' }}>
              <span className="badge badge-primary">{currentActivity?.purpose || 'Exam'} Submissions</span>
              {currentActivity?.subject && (
                <ClickableTruncatedText
                  as="span"
                  className="badge badge-secondary"
                  label="Subject"
                  text={currentActivity.subject}
                />
              )}
            </div>
            <ClickableTruncatedText
              as="h2"
              className="view-title m-0"
              label="Title"
              text={currentActivity?.title || 'Participant Submissions Review'}
            />
            <p className="view-subtitle mt-1">
              Review participant answers, evaluate responses, award marks, and publish official results.
            </p>
          </div>
        )}

        <div className="flex-align-center gap-2">
          {currentActivity && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() =>
                setShareWizardConfig({
                  mode: SHARE_TYPES.COMMON,
                  submission: null,
                  statusLabel: 'All'
                })
              }
              title="Share Paper"
            >
              Share Paper
            </button>
          )}
          <button
            type="button"
            className="btn-icon-square"
            onClick={loadSubmissionsData}
            disabled={loading}
            title="Refresh submissions"
            aria-label="Refresh submissions"
          >
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              className={loading ? 'spin-icon' : ''}
            >
              <polyline points="23 4 23 10 17 10" />
              <polyline points="1 20 1 14 7 14" />
              <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
            </svg>
          </button>

          <button
            type="button"
            className="btn-icon-square trash-trigger-btn"
            onClick={() => {
              setNowMs(Date.now());
              setShowTrashModal(true);
            }}
            title="Trash (30-day deleted submissions)"
            aria-label="Open Trash"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <polyline points="3 6 5 6 21 6" />
              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
            </svg>
            {trashedSubmissions.length > 0 && (
              <span className="trash-count-dot">{trashedSubmissions.length}</span>
            )}
          </button>
        </div>
      </div>

      {actionNotice && (
        <div className={`alert ${actionNotice.type === 'error' ? 'alert-error' : 'alert-success'} mb-3 py-2 px-3 text-xs`}>
          <span>{actionNotice.message}</span>
        </div>
      )}

      {/* Activity-Specific Blocked Participants (Tab Change / Exit Restriction) */}
      {blockedAttempts.length > 0 && (
        <div className="blocked-participants-banner mb-4">
          <div className="flex-between align-center mb-2">
            <strong className="text-xs font-extrabold text-danger uppercase">
              Blocked Participants ({blockedAttempts.length})
            </strong>
          </div>
          <div className="flex flex-col gap-2">
            {blockedAttempts.map((b) => (
              <div key={b.participantUid} className="blocked-participant-row">
                <div>
                  <strong className="text-sm text-dark">{b.participantName || 'Participant'}</strong>
                  <span className="text-xs text-muted block">
                    {b.participantEmail || b.participantUid}
                  </span>
                </div>
                <div className="blocked-row-meta">
                  <span className="eval-status-badge-tri eval-pill-not-evaluated">BLOCKED</span>
                  <span className="text-xs text-muted">
                    {b.blockedReason || 'Tab Change / Examination Exit'}
                    {b.blockedAt ? ` • ${new Date(b.blockedAt).toLocaleString()}` : ''}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* PHASE 1: Summary Statistics Cards Bar */}
      <div className="evaluation-stats-banner grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3 mb-5">
        <button
          type="button"
          className={`eval-stat-card card-total clickable-stat-card ${activeFilter === 'registered' ? 'active' : ''}`}
          onClick={() => setActiveFilter('registered')}
        >
          <span className="stat-num">{registeredAttempts.length > 0 ? Math.max(stats.totalRegistered, registeredEntries.length) : stats.totalRegistered}</span>
          <span className="stat-lbl">Registered / Expected</span>
        </button>
        <button
          type="button"
          className={`eval-stat-card card-submitted clickable-stat-card ${activeFilter === 'all' ? 'active' : ''}`}
          onClick={() => setActiveFilter('all')}
        >
          <span className="stat-num">{stats.totalSubmitted}</span>
          <span className="stat-lbl">Total Submitted</span>
        </button>
        <button
          type="button"
          className={`eval-stat-card card-pending clickable-stat-card ${activeFilter === 'pending' ? 'active' : ''}`}
          onClick={() => setActiveFilter('pending')}
        >
          <span className="stat-num">{stats.pendingEvaluations}</span>
          <span className="stat-lbl">Pending Checking</span>
        </button>
        <button
          type="button"
          className={`eval-stat-card card-partial clickable-stat-card ${activeFilter === 'partially_checked' ? 'active' : ''}`}
          onClick={() => setActiveFilter('partially_checked')}
        >
          <span className="stat-num">{stats.partiallyChecked}</span>
          <span className="stat-lbl">Partially Checked</span>
        </button>
        <button
          type="button"
          className={`eval-stat-card card-completed clickable-stat-card ${activeFilter === 'completed' ? 'active' : ''}`}
          onClick={() => setActiveFilter('completed')}
        >
          <span className="stat-num">{stats.completedEvaluations}</span>
          <span className="stat-lbl">Evaluation Complete</span>
        </button>
        <button
          type="button"
          className={`eval-stat-card card-published clickable-stat-card ${activeFilter === 'published' ? 'active' : ''}`}
          onClick={() => setActiveFilter('published')}
        >
          <span className="stat-num">{stats.publishedResults}</span>
          <span className="stat-lbl">Results Published</span>
        </button>
      </div>

      {/* Filter Tabs & Search Toolbar */}
      <div className="evaluation-filter-toolbar mb-4 flex-between flex-wrap gap-3">
        {/* Filter Pills */}
        <div className="filter-pills-row flex gap-1 flex-wrap">
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'all' ? 'active' : ''}`}
            onClick={() => setActiveFilter('all')}
          >
            All Submissions ({activitySubmissions.length})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'pending' ? 'active' : ''}`}
            onClick={() => setActiveFilter('pending')}
          >
            Pending Checking ({stats.pendingEvaluations})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'partially_checked' ? 'active' : ''}`}
            onClick={() => setActiveFilter('partially_checked')}
          >
            Partially Checked ({stats.partiallyChecked})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'completed' ? 'active' : ''}`}
            onClick={() => setActiveFilter('completed')}
          >
            Completed ({stats.completedEvaluations})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'published' ? 'active' : ''}`}
            onClick={() => setActiveFilter('published')}
          >
            Published ({stats.publishedResults})
          </button>
        </div>

        {/* Search & Sort Icon Group */}
        <div className="search-sort-group flex-align-center gap-2" style={{ position: 'relative' }}>
          {showSearchInput && (
            <div className="search-box compact-search-box">
              <input
                type="text"
                className="form-input search-input"
                placeholder="Search..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                autoFocus
              />
              {searchQuery && (
                <button
                  type="button"
                  className="clear-search-btn"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                >
                  ×
                </button>
              )}
            </div>
          )}

          <button
            type="button"
            className={`btn-icon-square ${showSearchInput || searchQuery ? 'active' : ''}`}
            onClick={() => setShowSearchInput((prev) => !prev)}
            title="Search submissions"
            aria-label="Search submissions"
          >
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
          </button>

          <div className="sort-icon-wrap" style={{ position: 'relative' }}>
            <button
              type="button"
              className={`btn-icon-square ${showSortMenu ? 'active' : ''}`}
              onClick={() => setShowSortMenu((prev) => !prev)}
              title={`Sort by: ${sortBy}`}
              aria-label="Sort submissions"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="3" y1="6" x2="21" y2="6" />
                <line x1="6" y1="12" x2="18" y2="12" />
                <line x1="9" y1="18" x2="15" y2="18" />
              </svg>
            </button>

            {showSortMenu && (
              <div className="three-dots-dropdown" style={{ minWidth: '170px' }}>
                {[
                  { value: 'Submission Time', label: 'Newest First' },
                  { value: 'Name', label: 'Name (A-Z)' },
                  { value: 'Identifier', label: 'ID / Roll #' },
                  { value: 'Score', label: 'Score (High-Low)' },
                  { value: 'Status', label: 'Evaluation Status' }
                ].map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`three-dots-item ${sortBy === opt.value ? 'font-bold text-primary' : ''}`}
                    onClick={() => {
                      setSortBy(opt.value);
                      setShowSortMenu(false);
                    }}
                  >
                    {sortBy === opt.value ? `✓ ${opt.label}` : opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Submissions List / Grid */}
      {loading ? (
        <div className="loading-center py-12">
          <div className="spinner large"></div>
          <span className="mt-3 block text-muted text-sm font-semibold">Loading participant submissions...</span>
        </div>
      ) : activeFilter === 'registered' ? (
        registeredEntries.length === 0 ? (
          <div className="empty-state-card text-center p-12 bg-white border rounded-2xl shadow-sm">
            <div className="empty-icon-box mx-auto mb-3 text-muted">
              <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
                <circle cx="9" cy="7" r="4"/>
              </svg>
            </div>
            <h3 className="empty-title font-bold text-lg text-slate-800">No registered participants found</h3>
            <p className="empty-desc text-muted text-sm max-w-md mx-auto mt-1">
              {searchQuery
                ? `No registered participants match "${searchQuery}".`
                : 'No participants have registered for this activity yet.'}
            </p>
          </div>
        ) : (
          <div className="history-list submission-history-list">
            {registeredEntries.map((entry) => {
              if (entry.submission) {
                const sub = entry.submission;
                const actForSub = currentActivity || activitiesMap[sub.activityId] || sub.activity;
                const evalStatus = getSubmissionEvaluationStatus(sub, actForSub);
                const totalMax = sub.totalMarks || sub.totalMarksPossible || actForSub?.totalMarks || '100';
                let evalPillClass = 'eval-pill-not-evaluated';
                let evalLabel = 'Not Evaluated';
                if (evalStatus === 'completed') {
                  evalPillClass = 'eval-pill-evaluated';
                  evalLabel = 'Evaluated';
                } else if (evalStatus === 'partially_checked') {
                  evalPillClass = 'eval-pill-partial';
                  evalLabel = 'Partially Evaluated';
                }
                return (
                  <div
                    key={entry.key}
                    className={`history-item-card submission-history-row cursor-pointer ${evalStatus}`}
                    onClick={() => setSelectedSubmission(sub)}
                  >
                    <div className="submission-row-identity">
                      <h3 className="eval-participant-name font-bold text-base text-slate-900 m-0">
                        {entry.identity}
                      </h3>
                    </div>
                    <div className="submission-row-status-right">
                      <div className="sub-desktop-only-flex flex-align-center gap-2">
                        {evalStatus === 'completed' && sub.score !== undefined && sub.score !== null && (
                          <span className="sub-marks-chip">
                            {sub.score}/{totalMax}
                          </span>
                        )}
                        <span className={`eval-status-badge-tri ${evalPillClass}`}>
                          {evalLabel}
                        </span>
                      </div>
                      <span
                        className={`sub-mobile-only-indicator ${
                          evalStatus === 'completed'
                            ? 'indicator-tick-green'
                            : evalStatus === 'partially_checked'
                            ? 'indicator-dot-orange'
                            : 'indicator-dot-red'
                        }`}
                        title={evalLabel}
                        aria-label={evalLabel}
                      >
                        {evalStatus === 'completed' ? '✓' : '●'}
                      </span>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={entry.key}
                  className="history-item-card submission-history-row cursor-pointer"
                  onClick={() => setSelectedRegisteredParticipant(entry)}
                >
                  <div className="submission-row-identity">
                    <h3 className="eval-participant-name font-bold text-base text-slate-900 m-0">
                      {entry.identity}
                    </h3>
                  </div>
                  <div className="submission-row-status-right">
                    <div className="sub-desktop-only-flex flex-align-center gap-2">
                      <span className="eval-status-badge-tri eval-pill-partial">
                        Registered • Not Submitted
                      </span>
                    </div>
                    <span
                      className="sub-mobile-only-indicator indicator-dot-orange"
                      title="Registered • Not Submitted"
                      aria-label="Registered • Not Submitted"
                    >
                      ●
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : sortedSubmissions.length === 0 ? (
        <div className="empty-state-card text-center p-12 bg-white border rounded-2xl shadow-sm">
          <div className="empty-icon-box mx-auto mb-3 text-muted">
            <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 2 14 8 20 8"/>
              <line x1="16" y1="13" x2="8" y2="13"/>
              <line x1="16" y1="17" x2="8" y2="17"/>
            </svg>
          </div>
          <h3 className="empty-title font-bold text-lg text-slate-800">No submissions found</h3>
          <p className="empty-desc text-muted text-sm max-w-md mx-auto mt-1">
            {searchQuery
              ? `No participant submissions match "${searchQuery}".`
              : activeFilter !== 'all'
              ? `No submissions found with status "${activeFilter.replace(/_/g, ' ')}".`
              : 'No submissions have been received for this activity yet.'}
          </p>
        </div>
      ) : (
        <div className="history-list submission-history-list">
          {sortedSubmissions.map((sub) => {
            const actForSub = currentActivity || activitiesMap[sub.activityId] || sub.activity;
            const studentIdentity = resolveSubmissionIdentity(sub, actForSub);

            const evalStatus = getSubmissionEvaluationStatus(sub, actForSub);
            const pubStatus = getSubmissionPublicationStatus(sub);
            const isPublished = pubStatus === 'published';
            const totalMax = sub.totalMarks || sub.totalMarksPossible || actForSub?.totalMarks || '100';

            let evalPillClass = 'eval-pill-not-evaluated';
            let evalLabel = 'Not Evaluated';
            if (evalStatus === 'completed') {
              evalPillClass = 'eval-pill-evaluated';
              evalLabel = 'Evaluated';
            } else if (evalStatus === 'partially_checked') {
              evalPillClass = 'eval-pill-partial';
              evalLabel = 'Partially Evaluated';
            }

            return (
              <div
                key={sub.submissionId}
                className={`history-item-card submission-history-row cursor-pointer ${evalStatus}`}
                onClick={() => setSelectedSubmission(sub)}
              >
                <div className="submission-row-identity">
                  <h3 className="eval-participant-name font-bold text-base text-slate-900 m-0">
                    {studentIdentity}
                  </h3>
                </div>

                <div className="submission-row-status-right">
                  {/* Desktop: marks (if evaluated) + pill */}
                  <div className="sub-desktop-only-flex flex-align-center gap-2">
                    {evalStatus === 'completed' && sub.score !== undefined && sub.score !== null && (
                      <span className="sub-marks-chip">
                        {sub.score}/{totalMax}
                      </span>
                    )}
                    <span className={`eval-status-badge-tri ${evalPillClass}`}>
                      {evalLabel}
                    </span>
                  </div>

                  {/* Mobile: green tick / red dot / orange dot */}
                  <span
                    className={`sub-mobile-only-indicator ${
                      evalStatus === 'completed'
                        ? 'indicator-tick-green'
                        : evalStatus === 'partially_checked'
                        ? 'indicator-dot-orange'
                        : 'indicator-dot-red'
                    }`}
                    title={evalLabel}
                    aria-label={evalLabel}
                  >
                    {evalStatus === 'completed' ? '✓' : '●'}
                  </span>

                  {/* 3-dots menu */}
                  <div
                    className="three-dots-menu-wrap"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="btn-three-dots"
                      aria-label="Submission actions"
                      disabled={actionBusyId === sub.submissionId}
                      onClick={(e) => {
                        if (openSubMenuId === sub.submissionId) {
                          setOpenSubMenuId(null);
                        } else {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setOpenSubMenuUp(window.innerHeight - rect.bottom < 250);
                          setOpenSubMenuId(sub.submissionId);
                        }
                      }}
                    >
                      ⋮
                    </button>

                    {openSubMenuId === sub.submissionId && (
                      <div className={`three-dots-dropdown ${openSubMenuUp ? 'open-up' : ''}`}>
                        <button
                          type="button"
                          className="three-dots-item sub-menu-blue"
                          onClick={() => {
                            setOpenSubMenuId(null);
                            setSelectedSubmission(sub);
                          }}
                        >
                          View & Check Paper
                        </button>

                        <button
                          type="button"
                          className="three-dots-item sub-menu-black"
                          onClick={() => {
                            setOpenSubMenuId(null);
                            setShareWizardConfig({
                              mode: SHARE_TYPES.INDIVIDUAL,
                              submission: sub,
                              statusLabel: evalStatus === 'completed' ? 'Checked' : 'Unchecked'
                            });
                          }}
                        >
                          Share Answer Sheet
                        </button>

                        {!isPublished ? (
                          <button
                            type="button"
                            className="three-dots-item sub-menu-black"
                            onClick={() => {
                              if (evalStatus === 'completed') {
                                handleQuickPublish(sub);
                              } else {
                                setOpenSubMenuId(null);
                                setSelectedSubmission(sub);
                              }
                            }}
                          >
                            Publish Result
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="three-dots-item danger"
                            onClick={() => handleQuickUnpublish(sub)}
                          >
                            Unpublish
                          </button>
                        )}

                        <button
                          type="button"
                          className="three-dots-item danger"
                          onClick={() => handleSoftDelete(sub)}
                        >
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {hasMoreSubmissions && (
            <div className="flex-center mt-4">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleLoadMoreSubmissions}
                disabled={loadingMore}
              >
                {loadingMore ? 'Loading more...' : 'Load More Submissions'}
              </button>
            </div>
          )}
        </div>
      )}

      {/* 30-Day Trash Modal */}
      {showTrashModal && (
        <div className="modal-backdrop" onClick={() => setShowTrashModal(false)}>
          <div
            className="modal-card wide-modal"
            style={{ maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header-bar flex-between" style={{ padding: '16px 20px', borderBottom: '1px solid #e2e8f0' }}>
              <div>
                <h3 className="modal-title-text m-0">Trash (Deleted Submissions)</h3>
                <p className="modal-subtext m-0">Deleted submissions are kept for 30 days before permanent removal.</p>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowTrashModal(false)}
                aria-label="Close Trash"
              >
                ×
              </button>
            </div>

            <div style={{ padding: '12px 20px', borderBottom: '1px solid #f1f5f9' }}>
              <div className="search-input-box" style={{ width: '100%' }}>
                <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
                <input
                  type="text"
                  className="form-input search-title-input"
                  placeholder="Search deleted submissions..."
                  value={trashSearchQuery}
                  onChange={(e) => setTrashSearchQuery(e.target.value)}
                />
                {trashSearchQuery && (
                  <button
                    type="button"
                    className="clear-search-btn"
                    onClick={() => setTrashSearchQuery('')}
                    aria-label="Clear search"
                  >
                    ×
                  </button>
                )}
              </div>
            </div>

            <div className="modal-body-scroll" style={{ padding: '16px 20px', overflowY: 'auto', flex: 1 }}>
              {filteredTrashedSubmissions.length === 0 ? (
                <div className="text-center py-8 text-sm text-muted">
                  {trashSearchQuery ? 'No deleted submissions match your search.' : 'Trash is empty.'}
                </div>
              ) : (
                <div className="history-list">
                  {filteredTrashedSubmissions.map((sub) => {
                    const actForSub = currentActivity || activitiesMap[sub.activityId] || sub.activity;
                    const identity = resolveSubmissionIdentity(sub, actForSub);
                    const daysLeft = sub.deleteExpiresAtMs
                      ? Math.max(1, Math.ceil((Number(sub.deleteExpiresAtMs) - nowMs) / (24 * 60 * 60 * 1000)))
                      : 30;
                    return (
                      <div key={sub.submissionId} className="history-item-card" style={{ gap: '12px', flexWrap: 'wrap' }}>
                        <div className="history-item-main" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: '2px' }}>
                          <strong className="text-sm text-dark">{identity}</strong>
                          <span className="text-xs text-muted">
                            Deleted {sub.deletedAt ? new Date(sub.deletedAt).toLocaleDateString() : ''} • {daysLeft} day{daysLeft === 1 ? '' : 's'} left
                          </span>
                        </div>
                        <div className="flex-align-center gap-2">
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            disabled={actionBusyId === sub.submissionId}
                            onClick={() => handleRestoreFromTrash(sub)}
                          >
                            Restore
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline-danger btn-xs"
                            disabled={actionBusyId === sub.submissionId}
                            onClick={() => handlePermanentDeleteFromTrash(sub)}
                          >
                            Delete Forever
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Question-wise Answer Checking Modal (Phase 2-8) */}
      {selectedSubmission && (
        <SubmissionChecker
          submission={selectedSubmission}
          activity={currentActivity || activitiesMap[selectedSubmission.activityId] || { title: selectedSubmission.activityTitle }}
          user={user}
          onClose={() => setSelectedSubmission(null)}
          onGraded={() => {
            loadSubmissionsData();
          }}
        />
      )}

      {/* Registered Participant Form Details Modal (for participants who haven't submitted yet) */}
      {selectedRegisteredParticipant && (
        <div className="modal-backdrop" onClick={() => setSelectedRegisteredParticipant(null)}>
          <div className="modal-card medium-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between align-center pb-3 mb-4 border-b">
              <div>
                <h3 className="modal-title m-0">{selectedRegisteredParticipant.identity}</h3>
                <p className="text-xs text-muted m-0 mt-1">Participant Registration Form Details (Not Yet Submitted)</p>
              </div>
              <button
                type="button"
                className="btn-close-modal"
                onClick={() => setSelectedRegisteredParticipant(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="participant-meta-grid">
              {Object.entries(selectedRegisteredParticipant.pDetails || {}).length > 0 ? (
                Object.entries(selectedRegisteredParticipant.pDetails).map(([key, val]) => (
                  <div key={key} className="meta-pair">
                    <span className="meta-label">{key}:</span>
                    <strong className="meta-value">{String(val || 'N/A')}</strong>
                  </div>
                ))
              ) : (
                <div className="meta-pair">
                  <span className="meta-label">Name:</span>
                  <strong className="meta-value">{selectedRegisteredParticipant.identity}</strong>
                </div>
              )}
              {selectedRegisteredParticipant.email && !selectedRegisteredParticipant.pDetails?.['Email Address'] && (
                <div className="meta-pair">
                  <span className="meta-label">Email:</span>
                  <strong className="meta-value">{selectedRegisteredParticipant.email}</strong>
                </div>
              )}
              {selectedRegisteredParticipant.registeredAtMs > 0 && (
                <div className="meta-pair">
                  <span className="meta-label">Registered At:</span>
                  <strong className="meta-value">
                    {new Date(selectedRegisteredParticipant.registeredAtMs).toLocaleString()}
                  </strong>
                </div>
              )}
            </div>
            <div className="modal-footer-bar flex-end mt-5">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setSelectedRegisteredParticipant(null)}
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {shareWizardConfig && currentActivity && (
        <AnswerSheetShareWizardModal
          mode={shareWizardConfig.mode}
          activity={currentActivity}
          submission={shareWizardConfig.submission}
          submissionStatusLabel={shareWizardConfig.statusLabel}
          user={user}
          onClose={() => setShareWizardConfig(null)}
          onOpenManageLinks={() => setShowShareManageModal(true)}
        />
      )}

      {showShareManageModal && currentActivity && (
        <ShareManagementModal
          activity={currentActivity}
          user={user}
          onClose={() => setShowShareManageModal(false)}
        />
      )}
    </div>
  );
}
