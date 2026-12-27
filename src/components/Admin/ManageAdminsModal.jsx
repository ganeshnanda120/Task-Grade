import { useState, useEffect } from 'react';
import {
  ACTIVITY_PERMISSION_LIST,
  getActivityAdminsRoster,
  getActivityAuditLogs,
  isActivityOwner
} from '../../services/activityPermissionService';
import { subscribeActivityById } from '../../services/activityService';
import {
  copyTextToClipboard,
  getCachedOwnerSessionInviteUrl,
  revokeAdditionalAdminAccess,
  revokeAdminInvitation,
  subscribeActivityInvitations,
  updateAdditionalAdminPermissions
} from '../../services/invitationService';
import AdminInviteModal from './AdminInviteModal';

export default function ManageAdminsModal({
  activity: initialActivity,
  user,
  profileData,
  onClose,
  onActivityUpdated
}) {
  const activityId = initialActivity?.activityId;
  const [activity, setActivity] = useState(initialActivity);
  const [invitations, setInvitations] = useState([]);
  const [createdInvites, setCreatedInvites] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [activeTab, setActiveTab] = useState('admins'); // 'admins' | 'invitations' | 'audit'
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [busyKey, setBusyKey] = useState('');
  const [notice, setNotice] = useState(null);
  const [copiedId, setCopiedId] = useState('');
  const [revokeTarget, setRevokeTarget] = useState(null);
  const [loadingLogs, setLoadingLogs] = useState(false);

  const isOwner = isActivityOwner(activity, user?.uid);

  useEffect(() => {
    if (!activityId) return;
    const unsubAct = subscribeActivityById(activityId, (fresh) => {
      if (fresh) setActivity(fresh);
    });
    let unsubInv = () => {};
    if (user?.uid && isOwner) {
      unsubInv = subscribeActivityInvitations(activityId, user.uid, (list) => {
        setInvitations(list);
      });
    }
    return () => {
      unsubAct();
      unsubInv();
    };
  }, [activityId, user?.uid, isOwner]);

  const handleTabChange = (tab) => {
    setActiveTab(tab);
    if (tab === 'audit' && activityId) {
      setLoadingLogs(true);
      getActivityAuditLogs(activityId)
        .then((logs) => setAuditLogs(logs || []))
        .finally(() => setLoadingLogs(false));
    }
  };

  const roster = getActivityAdminsRoster(activity);
  const ownerEntry = roster.find((r) => r.isOwner);
  const additionalAdmins = roster.filter((r) => !r.isOwner);

  const mergedInvMap = new Map(invitations.map((inv) => [inv.invitationId, inv]));
  createdInvites.forEach((localInv) => {
    if (!localInv?.invitationId) return;
    const existing = mergedInvMap.get(localInv.invitationId);
    if (!existing) {
      mergedInvMap.set(localInv.invitationId, localInv);
    } else if ((existing.effectiveStatus || existing.status) === 'pending' && localInv.inviteUrl && !existing.inviteUrl) {
      mergedInvMap.set(localInv.invitationId, { ...existing, inviteUrl: localInv.inviteUrl });
    }
  });
  const displayedInvitations = Array.from(mergedInvMap.values()).sort(
    (a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0)
  );

  const handleTogglePermission = async (adminEntry, permKey) => {
    if (!isOwner || adminEntry.isOwner || adminEntry.uid === user?.uid) return;
    const key = `${adminEntry.uid}_${permKey}`;
    setBusyKey(key);
    setNotice(null);

    const nextPermissions = {
      ...adminEntry.permissions,
      [permKey]: !adminEntry.permissions[permKey]
    };

    try {
      const updated = await updateAdditionalAdminPermissions(
        activityId,
        adminEntry.uid,
        nextPermissions,
        user
      );
      setActivity(updated);
      if (onActivityUpdated) {
        onActivityUpdated(updated);
      }
      setNotice({ type: 'success', message: `Updated permission for ${adminEntry.name || adminEntry.email}.` });
      setTimeout(() => setNotice(null), 3000);
    } catch (err) {
      setNotice({ type: 'error', message: err.message || 'Failed to update permission.' });
    } finally {
      setBusyKey('');
    }
  };

  const handleConfirmRevokeAdmin = async () => {
    if (!revokeTarget || !isOwner) return;
    setBusyKey(`revoke_${revokeTarget.uid}`);
    setNotice(null);
    try {
      const updated = await revokeAdditionalAdminAccess(activityId, revokeTarget.uid, user);
      setActivity(updated);
      if (onActivityUpdated) {
        onActivityUpdated(updated);
      }
      setNotice({ type: 'success', message: `Access revoked for ${revokeTarget.name || revokeTarget.email}.` });
      setRevokeTarget(null);
      setTimeout(() => setNotice(null), 3500);
    } catch (err) {
      setNotice({ type: 'error', message: err.message || 'Failed to revoke admin access.' });
    } finally {
      setBusyKey('');
    }
  };

  const handleRevokeInvitation = async (inv) => {
    if (!isOwner) return;
    setBusyKey(`inv_${inv.invitationId}`);
    setNotice(null);
    try {
      await revokeAdminInvitation(activityId, inv.invitationId, user);
      setCreatedInvites((prev) =>
        prev.map((item) =>
          item.invitationId === inv.invitationId
            ? { ...item, status: 'revoked', effectiveStatus: 'revoked', revokedAt: new Date().toISOString() }
            : item
        )
      );
      setNotice({ type: 'success', message: `Revoked invitation for ${inv.invitedName || 'admin'}.` });
      setTimeout(() => setNotice(null), 3000);
    } catch (err) {
      setNotice({ type: 'error', message: err.message || 'Failed to revoke invitation.' });
    } finally {
      setBusyKey('');
    }
  };

  const handleCopyInviteUrl = async (invId, explicitUrl = '') => {
    const url = explicitUrl || getCachedOwnerSessionInviteUrl(invId);
    if (!url) {
      setNotice({ type: 'error', message: 'Invitation link is not cached in this browser. Generate a new invitation if needed.' });
      return;
    }
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedId(invId);
      setTimeout(() => setCopiedId(''), 2500);
    } else {
      setNotice({ type: 'error', message: 'Clipboard copy was blocked. Please copy the link manually from the field below.' });
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide-modal manage-admins-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header-bar manage-admins-header flex-between align-center">
          <div className="manage-admins-header-info">
            <h3 className="modal-title-text m-0">Manage Activity Admins</h3>
            <p className="modal-subtext" title={`${activity?.title || 'Activity'} • ${activityId}`}>
              {activity?.title || 'Activity'} • <code>{activityId}</code>
            </p>
          </div>

          <div className="manage-admins-header-actions flex-align-center gap-2">
            {isOwner && (
              <button
                type="button"
                className="btn btn-primary btn-sm manage-add-admin-btn"
                onClick={() => setShowInviteModal(true)}
              >
                + Add More Admin Name
              </button>
            )}
            <button type="button" className="modal-close-btn manage-close-btn" onClick={onClose} aria-label="Close">
              ×
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="manage-admins-tabs">
          <button
            type="button"
            className={`manage-tab-btn ${activeTab === 'admins' ? 'active' : ''}`}
            onClick={() => handleTabChange('admins')}
          >
            Admins ({roster.length})
          </button>
          {isOwner && (
            <button
              type="button"
              className={`manage-tab-btn ${activeTab === 'invitations' ? 'active' : ''}`}
              onClick={() => handleTabChange('invitations')}
            >
              Invitations ({displayedInvitations.length})
            </button>
          )}
          <button
            type="button"
            className={`manage-tab-btn ${activeTab === 'audit' ? 'active' : ''}`}
            onClick={() => handleTabChange('audit')}
          >
            Audit Logs
          </button>
        </div>

        <div className="modal-body-scroll manage-admins-body">
          {notice && (
            <div className={`alert ${notice.type === 'error' ? 'alert-error' : 'alert-success'} mb-3 py-2 px-3 text-xs`}>
              <span>{notice.message}</span>
            </div>
          )}

          {!isOwner && (
            <div className="alert alert-info mb-3 py-2 px-3 text-xs">
              <span>Only the Owner can invite additional admins, modify permissions, or revoke access.</span>
            </div>
          )}

          {activeTab === 'admins' && (
            <div className="manage-admins-tab-content">
              {/* Primary Admin / Owner Card (Protected) */}
              {ownerEntry && (
                <div className="admin-roster-card owner-card mb-4">
                  <div className="admin-roster-top flex-between align-center flex-wrap gap-2">
                    <div className="admin-identity-meta">
                      <div className="flex-align-center gap-2 flex-wrap">
                        <strong className="text-base text-dark">{ownerEntry.name}</strong>
                        <span className="badge-owner-pill">Owner</span>
                      </div>
                      {ownerEntry.email && (
                        <span className="text-xs text-muted block mt-0.5">{ownerEntry.email}</span>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {/* Additional Admins */}
              <h4 className="text-xs font-bold uppercase tracking-wider text-muted mb-2">
                Additional Admins ({additionalAdmins.length})
              </h4>

              {additionalAdmins.length === 0 ? (
                <div className="empty-section-card p-5 text-center">
                  <p className="text-sm font-semibold text-dark m-0">No additional admins yet</p>
                  <p className="text-xs text-muted mt-1 mb-3">
                    Add admin names and grant independent permissions for Question Generation, Participant Form Generation, Evaluation, or Edit.
                  </p>
                  {isOwner && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => setShowInviteModal(true)}
                    >
                      + Add More Admin Name
                    </button>
                  )}
                </div>
              ) : (
                <div className="additional-admins-stack">
                  {additionalAdmins.map((adm) => (
                    <div key={adm.uid} className="admin-roster-card additional-admin-card mb-3">
                      <div className="admin-roster-top flex-between align-center flex-wrap gap-2">
                        <div className="admin-identity-meta">
                          <div className="flex-align-center gap-2 flex-wrap">
                            <strong className="text-sm text-dark">{adm.name}</strong>
                            <span className="badge-coadmin-pill">Additional Admin</span>
                          </div>
                          {adm.email && <span className="text-xs text-muted block mt-0.5">{adm.email}</span>}
                          {adm.addedAt && (
                            <span className="text-xs text-light block">
                              Joined {new Date(adm.addedAt).toLocaleString()}
                            </span>
                          )}
                        </div>

                        {isOwner && (
                          <button
                            type="button"
                            className="btn btn-outline-danger btn-xs"
                            onClick={() => setRevokeTarget(adm)}
                            disabled={busyKey === `revoke_${adm.uid}`}
                          >
                            Revoke Access
                          </button>
                        )}
                      </div>

                      <div className="admin-perm-grid mt-3 pt-3 border-top">
                        {ACTIVITY_PERMISSION_LIST.map((perm) => {
                          const isOn = adm.permissions?.[perm.key] === true;
                          const isBusy = busyKey === `${adm.uid}_${perm.key}`;
                          return (
                            <div key={perm.key} className="admin-perm-cell">
                              <span className="admin-perm-label block">{perm.label}</span>
                              {isOwner ? (
                                <button
                                  type="button"
                                  className={`btn-onoff-toggle btn-onoff-compact ${isOn ? 'on' : 'off'}`}
                                  onClick={() => handleTogglePermission(adm, perm.key)}
                                  disabled={isBusy}
                                  aria-pressed={isOn}
                                >
                                  <span className="onoff-text">{isBusy ? '...' : (isOn ? 'ON' : 'OFF')}</span>
                                  <span className="onoff-slider"></span>
                                </button>
                              ) : (
                                <span className={`perm-status-pill ${isOn ? 'on' : 'off'}`}>
                                  {isOn ? 'ON' : 'OFF'}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {activeTab === 'invitations' && isOwner && (
            <div className="invitations-tab-content">
              {displayedInvitations.length === 0 ? (
                <div className="empty-section-card p-5 text-center">
                  <p className="text-sm font-semibold text-dark m-0">No invitations created yet</p>
                  <p className="text-xs text-muted mt-1 mb-0">
                    Generate an invitation link to grant an admin specific permissions on this activity.
                  </p>
                </div>
              ) : (
                displayedInvitations.map((inv) => {
                  const status = inv.effectiveStatus || inv.status;
                  const inviteUrl = inv.inviteUrl || getCachedOwnerSessionInviteUrl(inv.invitationId);
                  return (
                    <div key={inv.invitationId} className="pending-invite-card mb-3">
                      <div className="flex-between align-center flex-wrap gap-2">
                        <div>
                          <div className="flex-align-center gap-2 flex-wrap">
                            <strong className="text-sm text-dark">{inv.invitedName || 'Invited Admin'}</strong>
                            <span className={`invite-status-badge status-${status}`}>
                              {status.toUpperCase()}
                            </span>
                          </div>
                          <span className="text-xs text-muted block mt-0.5">
                            Created {new Date(inv.createdAt).toLocaleString()}
                          </span>
                          <span className="text-xs text-light block">
                            {status === 'accepted' && inv.acceptedAt
                              ? `Accepted on ${new Date(inv.acceptedAt).toLocaleString()}`
                              : status === 'revoked' && inv.revokedAt
                              ? `Revoked on ${new Date(inv.revokedAt).toLocaleString()}`
                              : (inv.expiresAt
                              ? `Expires on ${new Date(inv.expiresAt).toLocaleString()}`
                              : 'Active per permission lifecycle')}
                          </span>
                        </div>

                        {status === 'pending' && (
                          <div className="flex-align-center gap-2">
                            {inviteUrl && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-xs"
                                onClick={() => handleCopyInviteUrl(inv.invitationId, inviteUrl)}
                              >
                                {copiedId === inv.invitationId ? '✓ Copied' : 'Copy Link'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-outline-danger btn-xs"
                              onClick={() => handleRevokeInvitation(inv)}
                              disabled={busyKey === `inv_${inv.invitationId}`}
                            >
                              {busyKey === `inv_${inv.invitationId}` ? 'Revoking...' : 'Revoke'}
                            </button>
                          </div>
                        )}
                      </div>

                      {status === 'pending' && inviteUrl && (
                        <div className="generated-link-copy-row mt-2">
                          <input
                            type="text"
                            className="form-input generated-link-input text-xs"
                            value={inviteUrl}
                            readOnly
                            aria-label={`Invitation link for ${inv.invitedName || 'Invited Admin'}`}
                            onClick={(e) => e.target.select()}
                          />
                        </div>
                      )}

                      <div className="perm-pills-wrap mt-2 pt-2 border-top">
                        {ACTIVITY_PERMISSION_LIST.map((p) => {
                          const isOn = inv.permissions?.[p.key] === true;
                          return (
                            <span key={p.key} className={`perm-status-pill ${isOn ? 'on' : 'off'}`}>
                              {p.shortLabel}: {isOn ? 'ON' : 'OFF'}
                            </span>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}

          {activeTab === 'audit' && (
            <div className="audit-tab-content">
              {loadingLogs ? (
                <div className="loading-center py-6">
                  <div className="spinner"></div>
                  <span>Loading audit logs...</span>
                </div>
              ) : auditLogs.length === 0 ? (
                <div className="empty-section-card p-5 text-center">
                  <p className="text-sm text-muted m-0">No audit log events recorded yet.</p>
                </div>
              ) : (
                <div className="audit-log-list">
                  {auditLogs.map((log) => (
                    <div key={log.logId} className="audit-log-row">
                      <div className="flex-between align-center flex-wrap gap-2">
                        <span className="audit-action-tag">{String(log.action || '').replace(/_/g, ' ')}</span>
                        <span className="text-xs text-muted">{new Date(log.timestamp).toLocaleString()}</span>
                      </div>
                      <p className="text-xs text-dark font-medium m-0 mt-1">{log.details}</p>
                      <span className="text-xs text-muted block mt-0.5">
                        Actor: {log.actorName || log.actorEmail || log.actorUid}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer-bar flex-end pt-3 border-top">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>
        </div>

        {/* Revoke Admin Confirmation */}
        {revokeTarget && (
          <div className="modal-backdrop" onClick={() => setRevokeTarget(null)}>
            <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header-bar flex-between">
                <h4 className="modal-title-text text-danger font-bold">Confirm Revoke Access</h4>
                <button type="button" className="modal-close-btn" onClick={() => setRevokeTarget(null)}>×</button>
              </div>
              <div className="modal-body-content py-3">
                <p className="text-sm font-semibold text-dark mb-2">
                  Remove <strong>{revokeTarget.name || revokeTarget.email}</strong> from this activity?
                </p>
                <p className="text-xs text-muted m-0">
                  They will immediately lose all permissions on this activity.
                </p>
              </div>
              <div className="modal-footer-bar flex-end gap-2 pt-3 border-top">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRevokeTarget(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={handleConfirmRevokeAdmin}
                  disabled={busyKey === `revoke_${revokeTarget.uid}`}
                >
                  {busyKey === `revoke_${revokeTarget.uid}` ? 'Revoking...' : 'Yes, Revoke Access'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Generate New Invitation Modal */}
        {showInviteModal && isOwner && (
          <AdminInviteModal
            activityId={activityId}
            activityData={activity}
            user={user}
            profileData={profileData}
            onClose={() => setShowInviteModal(false)}
            onInviteCreated={(result) => {
              if (result?.invitation) {
                setCreatedInvites((prev) => [
                  {
                    ...result.invitation,
                    inviteUrl: result.inviteUrl || '',
                    effectiveStatus: 'pending'
                  },
                  ...prev.filter((item) => item.invitationId !== result.invitation.invitationId)
                ]);
              }
              setNotice({ type: 'success', message: 'New invitation link generated.' });
            }}
          />
        )}
      </div>
    </div>
  );
}
