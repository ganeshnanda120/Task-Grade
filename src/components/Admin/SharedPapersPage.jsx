import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  EDITING_PERMISSIONS,
  SHARE_TYPES,
  VISIBILITY_MODES,
  canEditSubmissionUnderShare,
  canViewSubmissionUnderShare,
  resolveAndLoadSharedPapers,
  revalidateShareAccess
} from '../../services/answerSheetShareService.js';
import { getSubmissionEvaluationStatus } from '../../services/evaluationService.js';
import SubmissionChecker from './SubmissionChecker.jsx';

export default function SharedPapersPage({
  rawToken,
  expectedShareType = SHARE_TYPES.COMMON,
  user,
  onNavigateDashboard
}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [shareData, setShareData] = useState(null); // { tokenHash, share, activity, submissions }
  const [activeFilter, setActiveFilter] = useState('all'); // 'all' | 'unchecked' | 'checked'
  const [selectedSubmission, setSelectedSubmission] = useState(null);

  const loadSharedData = useCallback(async () => {
    if (!user?.uid || !rawToken) return;
    setLoading(true);
    setError('');
    try {
      const res = await resolveAndLoadSharedPapers({
        rawToken,
        expectedShareType,
        user
      });
      setShareData(res);

      // For individual links, automatically open the single authorized submission
      if (res.share.shareType === SHARE_TYPES.INDIVIDUAL && res.submissions.length === 1) {
        setSelectedSubmission(res.submissions[0]);
      }
    } catch (err) {
      setError(err?.message || 'Unable to load shared answer sheets.');
      setShareData(null);
      setSelectedSubmission(null);
    } finally {
      setLoading(false);
    }
  }, [rawToken, expectedShareType, user]);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadSharedData();
    });
    return () => {
      active = false;
    };
  }, [loadSharedData]);

  const handleOpenSubmission = async (sub) => {
    if (!shareData?.tokenHash) return;
    try {
      const freshShare = await revalidateShareAccess(shareData.tokenHash, sub);
      setShareData((prev) => (prev ? { ...prev, share: freshShare } : prev));
      setSelectedSubmission(sub);
    } catch (err) {
      setError(err?.message || 'Access revoked or permissions updated.');
      setSelectedSubmission(null);
    }
  };

  const handleReloadSubmission = async () => {
    await loadSharedData();
  };

  const handleSubmissionGraded = (updatedSub) => {
    if (!updatedSub?.submissionId) return;
    setShareData((prev) => {
      if (!prev) return prev;
      const nextSubs = (prev.submissions || []).map((s) =>
        s.submissionId === updatedSub.submissionId ? { ...s, ...updatedSub } : s
      );
      return { ...prev, submissions: nextSubs };
    });
    setSelectedSubmission((prev) =>
      prev && prev.submissionId === updatedSub.submissionId
        ? { ...prev, ...updatedSub }
        : prev
    );
  };

  const activity = shareData?.activity || null;
  const share = shareData?.share || null;
  const submissions = useMemo(() => {
    if (!shareData?.submissions || !share) return [];
    return shareData.submissions.filter((sub) => canViewSubmissionUnderShare(share, sub, activity));
  }, [shareData, share, activity]);

  const summary = useMemo(() => {
    let checked = 0;
    let unchecked = 0;
    submissions.forEach((sub) => {
      const st = getSubmissionEvaluationStatus(sub, activity);
      if (st === 'completed') checked += 1;
      else unchecked += 1;
    });
    return {
      total: submissions.length,
      checked,
      unchecked,
      remaining: unchecked
    };
  }, [submissions, activity]);

  const filteredSubmissions = useMemo(() => {
    return submissions.filter((sub) => {
      const st = getSubmissionEvaluationStatus(sub, activity);
      if (activeFilter === 'unchecked') return st !== 'completed';
      if (activeFilter === 'checked') return st === 'completed';
      return true;
    });
  }, [submissions, activity, activeFilter]);

  if (loading) {
    return (
      <div className="full-page-loader">
        <div className="spinner large"></div>
        <p>Validating sharing link and loading authorized answer sheets...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="app-viewport" style={{ position: 'relative' }}>
        <button
          type="button"
          className="modal-close-btn"
          onClick={onNavigateDashboard}
          aria-label="Close shared papers"
          title="Close and return to Dashboard"
          style={{ position: 'fixed', top: '16px', right: '16px', zIndex: 40 }}
        >
          ×
        </button>
        <main className="auth-container" style={{ maxWidth: '560px', margin: '48px auto' }}>
          <div className="card p-6 text-center">
            <h2 className="text-danger mb-2">Shared Link Unavailable</h2>
            <p className="text-sm text-muted mb-4">{error}</p>
            <div className="flex-center gap-2">
              <button type="button" className="btn btn-secondary btn-sm" onClick={loadSharedData}>
                Retry
              </button>
              <button type="button" className="btn btn-primary btn-sm" onClick={onNavigateDashboard}>
                Go to Dashboard
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const visibility = share?.visibilityMode || VISIBILITY_MODES.BOTH;
  const canEditAny = share?.editingPermission === EDITING_PERMISSIONS.ALLOW_CHANGES && visibility !== VISIBILITY_MODES.CHECKED;

  return (
    <div style={{ position: 'relative', minHeight: '100vh', width: '100%' }}>
      <button
        type="button"
        className="modal-close-btn"
        onClick={onNavigateDashboard}
        aria-label="Close shared papers"
        title="Close and return to Dashboard"
        style={{
          position: 'fixed',
          top: '16px',
          right: '16px',
          zIndex: 40
        }}
      >
        ×
      </button>

      <div
        className="submissions-list-container evaluation-dashboard-container fade-in"
        style={{ maxWidth: '1120px', margin: '0 auto', padding: '24px 20px 36px' }}
      >
        <div
          className="mb-5"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'flex-start',
            gap: '16px',
            flexWrap: 'wrap',
            paddingBottom: '16px',
            paddingRight: '44px',
            borderBottom: '1px solid #e2e8f0'
          }}
        >
          <div style={{ flex: '1 1 320px', minWidth: 0 }}>
            <div className="flex-align-center gap-2 mb-2 flex-wrap">
              <span className="badge badge-primary">
                {share?.shareType === SHARE_TYPES.INDIVIDUAL ? 'Individual Shared Paper' : 'Shared Answer Sheets'}
              </span>
              <span className="badge badge-secondary">
                {canEditAny ? 'Allow Changes' : 'View Only'}
              </span>
              {share?.shareType === SHARE_TYPES.COMMON && (
                <span className="badge badge-secondary">
                  {visibility === VISIBILITY_MODES.UNCHECKED
                    ? 'Only Unchecked'
                    : visibility === VISIBILITY_MODES.CHECKED
                    ? 'Only Checked'
                    : 'Checked & Unchecked'}
                </span>
              )}
            </div>
            <h2 className="view-title m-0" style={{ fontSize: '1.5rem', lineHeight: 1.25 }}>
              {activity?.title || 'Shared Activity'}
            </h2>
            <p className="view-subtitle mt-1 mb-0">
              {share?.shareType === SHARE_TYPES.INDIVIDUAL
                ? `Participant: ${share?.participantName || 'Participant'}`
                : 'Review authorized participant answer sheets for this activity.'}
            </p>
          </div>

          <div className="flex-align-center gap-2" style={{ flexShrink: 0 }}>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ whiteSpace: 'nowrap' }}
              onClick={loadSharedData}
            >
              Refresh
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              style={{ whiteSpace: 'nowrap' }}
              onClick={onNavigateDashboard}
            >
              Dashboard
            </button>
          </div>
        </div>

        {/* Summary Cards */}
        {share?.shareType === SHARE_TYPES.COMMON && (
          <div
            className="evaluation-stats-banner mb-5"
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
              gap: '12px'
            }}
          >
          <div className="eval-stat-card card-submitted">
            <span className="stat-num">{summary.total}</span>
            <span className="stat-lbl">Total Submitted</span>
          </div>
          <div className="eval-stat-card card-pending">
            <span className="stat-num">{summary.unchecked}</span>
            <span className="stat-lbl">Unchecked</span>
          </div>
          <div className="eval-stat-card card-completed">
            <span className="stat-num">{summary.checked}</span>
            <span className="stat-lbl">Checked</span>
          </div>
          <div className="eval-stat-card card-partial">
            <span className="stat-num">{summary.remaining}</span>
            <span className="stat-lbl">Remaining</span>
          </div>
        </div>
      )}

      {/* Visibility Filters (only show allowed categories) */}
      {share?.shareType === SHARE_TYPES.COMMON && visibility === VISIBILITY_MODES.BOTH && (
        <div className="filter-pills-row flex gap-2 flex-wrap mb-4">
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'all' ? 'active' : ''}`}
            onClick={() => setActiveFilter('all')}
          >
            All Available ({summary.total})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'unchecked' ? 'active' : ''}`}
            onClick={() => setActiveFilter('unchecked')}
          >
            Unchecked ({summary.unchecked})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeFilter === 'checked' ? 'active' : ''}`}
            onClick={() => setActiveFilter('checked')}
          >
            Checked ({summary.checked})
          </button>
        </div>
      )}

      {/* Submissions List */}
      {filteredSubmissions.length === 0 ? (
        <div className="card p-6 text-center text-sm text-muted">
          No answer sheets available under the current sharing permissions.
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {filteredSubmissions.map((sub) => {
            const evalStatus = getSubmissionEvaluationStatus(sub, activity);
            const isChecked = evalStatus === 'completed';
            const participantName =
              sub.participantData?.Name ||
              sub.participantDetails?.Name ||
              sub.participantName ||
              'Participant';
            const subCanEdit = canEditSubmissionUnderShare(share, sub, activity);

            return (
              <div
                key={sub.submissionId}
                className={`history-item-card submission-history-row cursor-pointer ${evalStatus}`}
                style={{ flexWrap: 'wrap', gap: '12px' }}
                onClick={() => handleOpenSubmission(sub)}
              >
                <div className="submission-row-identity">
                  <h3 className="eval-participant-name font-bold text-base text-slate-900 m-0">
                    {participantName}
                  </h3>
                  <span className="text-xs text-muted">
                    Submitted {sub.submittedAt ? new Date(sub.submittedAt).toLocaleString() : '—'}
                  </span>
                </div>

                <div className="submission-row-status-right flex-align-center gap-2">
                  {isChecked && sub.score !== undefined && sub.score !== null && (
                    <span className="sub-marks-chip">
                      {sub.score}/{sub.totalMarks || activity?.totalMarks || 0}
                    </span>
                  )}
                  <span
                    className={`eval-status-badge-tri ${
                      isChecked
                        ? 'eval-pill-completed'
                        : evalStatus === 'partially_checked'
                        ? 'eval-pill-partial'
                        : 'eval-pill-not-evaluated'
                    }`}
                  >
                    {isChecked ? 'Checked' : evalStatus === 'partially_checked' ? 'Partially Checked' : 'Unchecked'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleOpenSubmission(sub);
                    }}
                  >
                    {subCanEdit ? 'View & Check' : 'View Paper'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {selectedSubmission && share && (
        <SubmissionChecker
          submission={selectedSubmission}
          activity={activity}
          user={user}
          shareContext={{
            tokenHash: shareData.tokenHash,
            share,
            canEdit: canEditSubmissionUnderShare(share, selectedSubmission, activity)
          }}
          onClose={() => {
            setSelectedSubmission(null);
            loadSharedData();
          }}
          onReloadSubmission={handleReloadSubmission}
          onGraded={handleSubmissionGraded}
        />
      )}
      </div>
    </div>
  );
}
