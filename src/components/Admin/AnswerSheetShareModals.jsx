import { useState, useEffect, useCallback } from 'react';
import {
  EDITING_PERMISSIONS,
  SHARE_STATUS,
  SHARE_TYPES,
  VISIBILITY_MODES,
  createAnswerSheetShare,
  getCachedCreatorShareUrl,
  listActivityAnswerSheetShares,
  resolveEffectiveShareStatus,
  revokeAnswerSheetShare,
  subscribeActivityShareAuditLogs,
  updateAnswerSheetSharePermissions
} from '../../services/answerSheetShareService.js';
import { copyTextToClipboard } from '../../services/invitationService.js';

const VISIBILITY_LABELS = {
  [VISIBILITY_MODES.UNCHECKED]: 'Only Unchecked Answers',
  [VISIBILITY_MODES.CHECKED]: 'Only Checked Answers',
  [VISIBILITY_MODES.BOTH]: 'Both Checked & Unchecked Answers'
};

const EDITING_LABELS = {
  [EDITING_PERMISSIONS.VIEW_ONLY]: 'View Only (Cannot Make Changes)',
  [EDITING_PERMISSIONS.ALLOW_CHANGES]: 'Allow Changes'
};

export function AnswerSheetShareWizardModal({
  mode = SHARE_TYPES.COMMON,
  activity,
  submission = null,
  submissionStatusLabel = 'Unchecked',
  user,
  existingShare = null,
  onClose,
  onShareChanged,
  onOpenManageLinks
}) {
  const isIndividual = mode === SHARE_TYPES.INDIVIDUAL;
  const isEditingExisting = Boolean(existingShare);

  // Common steps: 1=Visibility, 2=Editing, 3=Confirm, 4=Success
  // Individual steps: 1=Editing, 2=Confirm, 3=Success
  const [step, setStep] = useState(() => (isEditingExisting ? (isIndividual ? 1 : 1) : 1));
  const [visibilityMode, setVisibilityMode] = useState(
    existingShare?.visibilityMode || VISIBILITY_MODES.BOTH
  );
  const [editingPermission, setEditingPermission] = useState(
    existingShare?.editingPermission || EDITING_PERMISSIONS.VIEW_ONLY
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [generatedShare, setGeneratedShare] = useState(existingShare);
  const [generatedUrl, setGeneratedUrl] = useState(
    existingShare ? getCachedCreatorShareUrl(existingShare.shareId) : ''
  );
  const [copied, setCopied] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);

  const participantName =
    submission?.participantData?.Name ||
    submission?.participantDetails?.Name ||
    submission?.participantName ||
    existingShare?.participantName ||
    'Participant';

  const activityTitle = activity?.title || existingShare?.activityTitle || 'Activity';

  const handleSelectVisibilityNext = () => {
    if (visibilityMode === VISIBILITY_MODES.CHECKED) {
      setEditingPermission(EDITING_PERMISSIONS.VIEW_ONLY);
    }
    setStep(2);
  };

  const handleGenerateOrSave = async () => {
    setError('');
    setBusy(true);
    try {
      if (isEditingExisting && generatedShare?.shareId) {
        const updated = await updateAnswerSheetSharePermissions(generatedShare.shareId, {
          visibilityMode,
          editingPermission,
          actor: {
            uid: user?.uid,
            name: user?.displayName || user?.email || 'Admin'
          }
        });
        setGeneratedShare(updated);
        setStep(isIndividual ? 3 : 4);
        onShareChanged?.();
      } else {
        const res = await createAnswerSheetShare({
          shareType: isIndividual ? SHARE_TYPES.INDIVIDUAL : SHARE_TYPES.COMMON,
          activity,
          visibilityMode: isIndividual ? VISIBILITY_MODES.BOTH : visibilityMode,
          editingPermission,
          submission,
          creator: {
            uid: user?.uid,
            name: user?.displayName || user?.email || 'Admin'
          }
        });
        setGeneratedShare(res.share);
        setGeneratedUrl(res.shareUrl);
        setStep(isIndividual ? 3 : 4);
        onShareChanged?.();
      }
    } catch (err) {
      setError(err?.message || 'Failed to save sharing settings.');
    } finally {
      setBusy(false);
    }
  };

  const handleCopy = async () => {
    if (!generatedUrl) return;
    const ok = await copyTextToClipboard(generatedUrl);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } else {
      setError('Could not copy automatically. Please copy the link manually.');
    }
  };

  const handleNativeShare = async () => {
    if (!generatedUrl || typeof navigator === 'undefined' || !navigator.share) return;
    try {
      await navigator.share({
        title: `${activityTitle} — Shared Answer Sheets`,
        text: isIndividual
          ? `Shared answer sheet for ${participantName} (${activityTitle})`
          : `Shared answer sheets for ${activityTitle}`,
        url: generatedUrl
      });
    } catch {
      // User cancelled share dialog
    }
  };

  const handleRevoke = async () => {
    if (!generatedShare?.shareId) return;
    setBusy(true);
    setError('');
    try {
      const revoked = await revokeAnswerSheetShare(generatedShare.shareId, {
        uid: user?.uid,
        name: user?.displayName || user?.email || 'Admin'
      });
      setGeneratedShare(revoked);
      setConfirmRevoke(false);
      onShareChanged?.();
    } catch (err) {
      setError(err?.message || 'Failed to revoke link.');
    } finally {
      setBusy(false);
    }
  };

  const isSuccessStep = (isIndividual && step === 3) || (!isIndividual && step === 4);
  const effectiveStatus = generatedShare ? resolveEffectiveShareStatus(generatedShare) : SHARE_STATUS.ACTIVE;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card medium-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header-bar flex-between" style={{ padding: '16px 20px', borderBottom: '1px solid #e2e8f0' }}>
          <div>
            <h3 className="modal-title-text m-0">
              {isSuccessStep
                ? isIndividual
                  ? 'Individual Answer Sheet Link Ready'
                  : 'Common Answer Sheet Link Generated Successfully'
                : isIndividual
                ? step === 1
                  ? 'Share Individual Answer Sheet'
                  : 'Confirm Sharing Settings'
                : step === 1
                ? 'Select Answer Sheets to Share'
                : step === 2
                ? 'Set Editing Permissions'
                : 'Confirm Sharing Settings'}
            </h3>
            <p className="modal-subtext m-0">
              {isIndividual
                ? `Participant: ${participantName} • Activity: ${activityTitle} • Status: ${submissionStatusLabel}`
                : `Activity: ${activityTitle}`}
            </p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="modal-body-scroll" style={{ padding: '18px 20px' }}>
          {error && (
            <div className="alert alert-error mb-3 py-2 px-3 text-xs">
              <span>{error}</span>
            </div>
          )}

          {/* COMMON POPUP 1: Answer Sheet Visibility */}
          {!isIndividual && step === 1 && (
            <div>
              <p className="text-sm text-muted mb-3">
                Choose which participants&apos; answer sheets the recipient can access.
              </p>
              <div className="flex flex-col gap-2">
                {[
                  {
                    value: VISIBILITY_MODES.UNCHECKED,
                    title: 'Only Unchecked Answers',
                    desc: 'Recipient can view and check unchecked answer sheets only. Already checked sheets are hidden.'
                  },
                  {
                    value: VISIBILITY_MODES.CHECKED,
                    title: 'Only Checked Answers',
                    desc: 'Recipient can view already evaluated answer sheets, marks, and feedback (read-only).'
                  },
                  {
                    value: VISIBILITY_MODES.BOTH,
                    title: 'Both Checked & Unchecked Answers',
                    desc: 'Recipient can view all submitted answer sheets (checked and unchecked). Editing depends on the next step.'
                  }
                ].map((opt) => (
                  <label
                    key={opt.value}
                    className={`share-option-card ${visibilityMode === opt.value ? 'selected' : ''}`}
                    style={{
                      display: 'flex',
                      gap: '10px',
                      alignItems: 'flex-start',
                      padding: '12px',
                      borderRadius: '10px',
                      border: visibilityMode === opt.value ? '2px solid #2563eb' : '1px solid #e2e8f0',
                      background: visibilityMode === opt.value ? 'rgba(37, 99, 235, 0.05)' : 'transparent',
                      cursor: 'pointer'
                    }}
                  >
                    <input
                      type="radio"
                      name="share-visibility"
                      checked={visibilityMode === opt.value}
                      onChange={() => setVisibilityMode(opt.value)}
                      style={{ marginTop: '3px' }}
                    />
                    <div>
                      <div className="text-sm font-bold text-dark">{opt.title}</div>
                      <div className="text-xs text-muted mt-1">{opt.desc}</div>
                    </div>
                  </label>
                ))}
              </div>
            </div>
          )}

          {/* POPUP: Set Editing Permissions (Common Step 2 OR Individual Step 1) */}
          {((!isIndividual && step === 2) || (isIndividual && step === 1)) && (
            <div>
              {!isIndividual && (
                <h4 className="text-sm font-bold text-dark mb-1">Set Editing Permissions</h4>
              )}
              {isIndividual && (
                <h4 className="text-sm font-bold text-dark mb-1">Set Editing Permissions</h4>
              )}
              <p className="text-sm text-muted mb-3">
                Decide whether the recipient can make changes to answer sheet evaluations.
              </p>

              {!isIndividual && visibilityMode === VISIBILITY_MODES.CHECKED && (
                <div className="alert alert-info mb-3 py-2 px-3 text-xs">
                  Only Checked Answers is strictly read-only. Editing is disabled for this visibility option.
                </div>
              )}

              <div className="flex flex-col gap-2">
                <label
                  style={{
                    display: 'flex',
                    gap: '10px',
                    alignItems: 'flex-start',
                    padding: '12px',
                    borderRadius: '10px',
                    border: editingPermission === EDITING_PERMISSIONS.VIEW_ONLY ? '2px solid #2563eb' : '1px solid #e2e8f0',
                    background: editingPermission === EDITING_PERMISSIONS.VIEW_ONLY ? 'rgba(37, 99, 235, 0.05)' : 'transparent',
                    cursor: 'pointer'
                  }}
                >
                  <input
                    type="radio"
                    name="share-editing"
                    checked={editingPermission === EDITING_PERMISSIONS.VIEW_ONLY}
                    onChange={() => setEditingPermission(EDITING_PERMISSIONS.VIEW_ONLY)}
                    style={{ marginTop: '3px' }}
                  />
                  <div>
                    <div className="text-sm font-bold text-dark">
                      View Only (Cannot Make Changes) <span className="badge badge-secondary ml-1">Safest Default</span>
                    </div>
                    <div className="text-xs text-muted mt-1">
                      Recipient can read submitted answers, marks, feedback, and evaluation status, but cannot modify anything.
                    </div>
                  </div>
                </label>

                <label
                  style={{
                    display: 'flex',
                    gap: '10px',
                    alignItems: 'flex-start',
                    padding: '12px',
                    borderRadius: '10px',
                    border: editingPermission === EDITING_PERMISSIONS.ALLOW_CHANGES ? '2px solid #2563eb' : '1px solid #e2e8f0',
                    background: editingPermission === EDITING_PERMISSIONS.ALLOW_CHANGES ? 'rgba(37, 99, 235, 0.05)' : 'transparent',
                    opacity: !isIndividual && visibilityMode === VISIBILITY_MODES.CHECKED ? 0.55 : 1,
                    cursor: !isIndividual && visibilityMode === VISIBILITY_MODES.CHECKED ? 'not-allowed' : 'pointer'
                  }}
                >
                  <input
                    type="radio"
                    name="share-editing"
                    disabled={!isIndividual && visibilityMode === VISIBILITY_MODES.CHECKED}
                    checked={editingPermission === EDITING_PERMISSIONS.ALLOW_CHANGES}
                    onChange={() => setEditingPermission(EDITING_PERMISSIONS.ALLOW_CHANGES)}
                    style={{ marginTop: '3px' }}
                  />
                  <div>
                    <div className="text-sm font-bold text-dark">Allow Changes</div>
                    <div className="text-xs text-muted mt-1">
                      Recipient can check answers, enter or modify marks and feedback, and save evaluations. Questions, participant identity, and publishing remain locked.
                    </div>
                  </div>
                </label>
              </div>
            </div>
          )}

          {/* CONFIRMATION STEP (Common Step 3 OR Individual Step 2) */}
          {((!isIndividual && step === 3) || (isIndividual && step === 2)) && (
            <div className="flex flex-col gap-2 text-sm">
              <div className="p-3 rounded border" style={{ borderColor: '#e2e8f0', background: 'rgba(15, 23, 42, 0.02)' }}>
                <div className="mb-2">
                  <span className="text-muted">Share Type:</span>{' '}
                  <strong>{isIndividual ? 'Individual Participant Link' : 'Common Answer Sheet Link'}</strong>
                </div>
                {isIndividual && (
                  <div className="mb-2">
                    <span className="text-muted">Participant:</span> <strong>{participantName}</strong>
                  </div>
                )}
                {isIndividual && (
                  <div className="mb-2">
                    <span className="text-muted">Answer Sheet:</span> <strong>Individual participant only</strong>
                  </div>
                )}
                {!isIndividual && (
                  <div className="mb-2">
                    <span className="text-muted">Answer Sheet Visibility:</span>{' '}
                    <strong>{VISIBILITY_LABELS[visibilityMode]}</strong>
                  </div>
                )}
                <div className="mb-2">
                  <span className="text-muted">Editing Permission:</span>{' '}
                  <strong>{EDITING_LABELS[editingPermission]}</strong>
                </div>
                <div>
                  <span className="text-muted">Activity Name:</span> <strong>{activityTitle}</strong>
                </div>
              </div>
            </div>
          )}

          {/* GENERATED SUCCESS STEP */}
          {isSuccessStep && generatedShare && (
            <div className="flex flex-col gap-3">
              <div className="flex-between flex-wrap gap-2">
                <span
                  className={`eval-status-badge-tri ${
                    effectiveStatus === SHARE_STATUS.ACTIVE
                      ? 'eval-pill-completed'
                      : 'eval-pill-not-evaluated'
                  }`}
                >
                  Status: {effectiveStatus}
                </span>
                <span className="text-xs text-muted">
                  Created: {generatedShare.createdAt ? new Date(generatedShare.createdAt).toLocaleString() : 'Just now'}
                </span>
              </div>

              {generatedUrl ? (
                <div className="flex gap-2 align-center">
                  <input
                    type="text"
                    readOnly
                    value={generatedUrl}
                    className="form-input text-xs"
                    onFocus={(e) => e.target.select()}
                  />
                  <button type="button" className="btn btn-primary btn-sm" onClick={handleCopy}>
                    {copied ? 'Copied!' : 'Copy Link'}
                  </button>
                  {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={handleNativeShare}>
                      Share
                    </button>
                  )}
                </div>
              ) : (
                <div className="alert alert-info py-2 px-3 text-xs">
                  Permissions updated on existing link. The previously generated sharing URL remains unchanged.
                </div>
              )}

              <div className="p-3 rounded border text-xs" style={{ borderColor: '#e2e8f0' }}>
                <div><strong>Activity:</strong> {activityTitle}</div>
                {isIndividual && <div><strong>Participant:</strong> {participantName}</div>}
                {!isIndividual && (
                  <div><strong>Visibility:</strong> {VISIBILITY_LABELS[generatedShare.visibilityMode]}</div>
                )}
                <div><strong>Editing:</strong> {EDITING_LABELS[generatedShare.editingPermission]}</div>
              </div>

              {confirmRevoke ? (
                <div className="alert alert-error py-2 px-3 text-xs flex-between flex-wrap gap-2">
                  <span>Revoke this link immediately? Active recipients will lose access.</span>
                  <div className="flex gap-2">
                    <button type="button" className="btn btn-secondary btn-xs" onClick={() => setConfirmRevoke(false)}>
                      Cancel
                    </button>
                    <button type="button" className="btn btn-danger btn-xs" disabled={busy} onClick={handleRevoke}>
                      Confirm Revoke
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex gap-2 flex-wrap">
                  {typeof onOpenManageLinks === 'function' && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        onClose();
                        onOpenManageLinks();
                      }}
                    >
                      Manage Links
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={effectiveStatus !== SHARE_STATUS.ACTIVE}
                    onClick={() => setStep(1)}
                  >
                    Edit Permissions
                  </button>
                  {effectiveStatus === SHARE_STATUS.ACTIVE && (
                    <button
                      type="button"
                      className="btn btn-outline-danger btn-sm"
                      onClick={() => setConfirmRevoke(true)}
                    >
                      Revoke Link
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer-bar flex-end gap-2" style={{ padding: '12px 20px', borderTop: '1px solid #e2e8f0' }}>
          {!isSuccessStep ? (
            <>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  if (step > 1) setStep(step - 1);
                  else onClose();
                }}
                disabled={busy}
              >
                {step > 1 ? 'Back' : 'Cancel'}
              </button>

              {!isIndividual && step === 1 && (
                <button type="button" className="btn btn-primary btn-sm" onClick={handleSelectVisibilityNext}>
                  Next: Editing Permission
                </button>
              )}

              {((!isIndividual && step === 2) || (isIndividual && step === 1)) && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setStep(step + 1)}>
                  Next: Confirm
                </button>
              )}

              {((!isIndividual && step === 3) || (isIndividual && step === 2)) && (
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={handleGenerateOrSave}>
                  {busy ? 'Saving...' : isEditingExisting ? 'Save Updated Permissions' : 'Generate Link'}
                </button>
              )}
            </>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={onClose}>
              Done
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function ShareManagementModal({ activity, user, onClose }) {
  const [shares, setShares] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [activeTab, setActiveTab] = useState('links'); // 'links' | 'audit'
  const [loading, setLoading] = useState(true);
  const [editingShare, setEditingShare] = useState(null);
  const [revokingId, setRevokingId] = useState('');
  const [copiedId, setCopiedId] = useState('');
  const [error, setError] = useState('');

  const activityId = activity?.activityId;

  const loadShares = useCallback(async () => {
    if (!activityId) return;
    setLoading(true);
    try {
      const list = await listActivityAnswerSheetShares(activityId);
      setShares(list);
    } catch (err) {
      setError(err?.message || 'Failed to load shared links.');
    } finally {
      setLoading(false);
    }
  }, [activityId]);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (active) loadShares();
    });
    if (!activityId) return () => { active = false; };
    const unsub = subscribeActivityShareAuditLogs(activityId, (logs) => {
      if (active) setAuditLogs(logs);
    });
    return () => {
      active = false;
      unsub();
    };
  }, [activityId, loadShares]);

  const handleRevoke = async (shareId) => {
    if (!window.confirm('Revoke this sharing link? Recipients will immediately lose access.')) return;
    setRevokingId(shareId);
    setError('');
    try {
      await revokeAnswerSheetShare(shareId, {
        uid: user?.uid,
        name: user?.displayName || user?.email || 'Admin'
      });
      await loadShares();
    } catch (err) {
      setError(err?.message || 'Failed to revoke sharing link.');
    } finally {
      setRevokingId('');
    }
  };

  const handleCopyCached = async (shareId) => {
    const url = getCachedCreatorShareUrl(shareId);
    if (!url) return;
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedId(shareId);
      setTimeout(() => setCopiedId(''), 2000);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card wide-modal"
        style={{ maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header-bar flex-between" style={{ padding: '16px 20px', borderBottom: '1px solid #e2e8f0' }}>
          <div>
            <h3 className="modal-title-text m-0">Answer Sheet Sharing Management</h3>
            <p className="modal-subtext m-0">{activity?.title || 'Activity'}</p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="flex gap-2" style={{ padding: '10px 20px', borderBottom: '1px solid #e2e8f0' }}>
          <button
            type="button"
            className={`filter-pill-btn ${activeTab === 'links' ? 'active' : ''}`}
            onClick={() => setActiveTab('links')}
          >
            Shared Links ({shares.length})
          </button>
          <button
            type="button"
            className={`filter-pill-btn ${activeTab === 'audit' ? 'active' : ''}`}
            onClick={() => setActiveTab('audit')}
          >
            Audit History ({auditLogs.length})
          </button>
        </div>

        <div className="modal-body-scroll" style={{ padding: '16px 20px', overflowY: 'auto', flex: 1 }}>
          {error && (
            <div className="alert alert-error mb-3 py-2 px-3 text-xs">
              <span>{error}</span>
            </div>
          )}

          {activeTab === 'links' ? (
            loading ? (
              <div className="text-center py-6 text-sm text-muted">Loading shared links...</div>
            ) : shares.length === 0 ? (
              <div className="text-center py-6 text-sm text-muted">No answer sheet sharing links created yet.</div>
            ) : (
              <div className="flex flex-col gap-3">
                {shares.map((sh) => {
                  const status = resolveEffectiveShareStatus(sh);
                  const cachedUrl = getCachedCreatorShareUrl(sh.shareId);
                  return (
                    <div
                      key={sh.shareId}
                      className="p-3 rounded border"
                      style={{ borderColor: '#e2e8f0' }}
                    >
                      <div className="flex-between flex-wrap gap-2 mb-2">
                        <div className="flex-align-center gap-2 flex-wrap">
                          <span className="badge badge-primary">{sh.shareType}</span>
                          {sh.shareType === SHARE_TYPES.INDIVIDUAL && (
                            <strong className="text-sm text-dark">{sh.participantName || 'Participant'}</strong>
                          )}
                          <span
                            className={`eval-status-badge-tri ${
                              status === SHARE_STATUS.ACTIVE
                                ? 'eval-pill-completed'
                                : 'eval-pill-not-evaluated'
                            }`}
                          >
                            {status}
                          </span>
                        </div>
                        <div className="flex gap-2 flex-wrap">
                          {cachedUrl && status === SHARE_STATUS.ACTIVE && (
                            <button
                              type="button"
                              className="btn btn-secondary btn-xs"
                              onClick={() => handleCopyCached(sh.shareId)}
                            >
                              {copiedId === sh.shareId ? 'Copied!' : 'Copy Link'}
                            </button>
                          )}
                          {status === SHARE_STATUS.ACTIVE && (
                            <>
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() => setEditingShare(sh)}
                              >
                                Edit Permissions
                              </button>
                              <button
                                type="button"
                                className="btn btn-outline-danger btn-xs"
                                disabled={revokingId === sh.shareId}
                                onClick={() => handleRevoke(sh.shareId)}
                              >
                                {revokingId === sh.shareId ? 'Revoking...' : 'Revoke'}
                              </button>
                            </>
                          )}
                        </div>
                      </div>
                      <div className="text-xs text-muted flex flex-wrap gap-3">
                        <span>
                          <strong>Visibility:</strong> {VISIBILITY_LABELS[sh.visibilityMode] || sh.visibilityMode}
                        </span>
                        <span>
                          <strong>Editing:</strong> {EDITING_LABELS[sh.editingPermission] || sh.editingPermission}
                        </span>
                        <span>
                          <strong>Created by:</strong> {sh.createdByName || sh.createdBy}
                        </span>
                        <span>
                          <strong>Created:</strong> {sh.createdAt ? new Date(sh.createdAt).toLocaleString() : '—'}
                        </span>
                        <span>
                          <strong>Updated:</strong> {sh.updatedAt ? new Date(sh.updatedAt).toLocaleString() : '—'}
                        </span>
                        {sh.lastAccessedAt && (
                          <span>
                            <strong>Last accessed:</strong> {new Date(sh.lastAccessedAt).toLocaleString()}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )
          ) : auditLogs.length === 0 ? (
            <div className="text-center py-6 text-sm text-muted">No sharing audit events recorded yet.</div>
          ) : (
            <div className="flex flex-col gap-2">
              {auditLogs.map((log) => (
                <div
                  key={log.logId}
                  className="p-2 rounded border text-xs"
                  style={{ borderColor: '#e2e8f0' }}
                >
                  <div className="flex-between flex-wrap gap-2">
                    <strong>{log.eventType}</strong>
                    <span className="text-muted">
                      {log.timestamp ? new Date(log.timestamp).toLocaleString() : ''}
                    </span>
                  </div>
                  <div className="text-muted mt-1">
                    Actor: {log.actorName || log.actorUid}
                    {log.submissionId ? ` • Submission: ${log.submissionId}` : ''}
                    {log.details && Object.keys(log.details).length > 0
                      ? ` • ${JSON.stringify(log.details)}`
                      : ''}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {editingShare && (
          <AnswerSheetShareWizardModal
            mode={editingShare.shareType}
            activity={activity}
            user={user}
            existingShare={editingShare}
            onClose={() => setEditingShare(null)}
            onShareChanged={loadShares}
          />
        )}
      </div>
    </div>
  );
}
