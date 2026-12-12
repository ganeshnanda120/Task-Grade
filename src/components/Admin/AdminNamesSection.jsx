import { useState, useEffect } from 'react';
import {
  ACTIVITY_PERMISSION_LIST,
  getActivityAdminsRoster,
  isActivityOwner
} from '../../services/activityPermissionService';
import {
  copyTextToClipboard,
  getCachedOwnerSessionInviteUrl,
  revokeAdditionalAdminAccess,
  revokeAdminInvitation,
  subscribeActivityInvitations,
  updateAdditionalAdminPermissions
} from '../../services/invitationService';
import AdminInviteModal from './AdminInviteModal';

export default function AdminNamesSection({
  activityId,
  activityData,
  user,
  profileData,
  onActivityRosterUpdated
}) {
  const isOwner = activityData?.ownerUid || activityData?.adminUid
    ? isActivityOwner(activityData, user?.uid)
    : true;

  const [showInviteModal, setShowInviteModal] = useState(false);
  const [invitations, setInvitations] = useState([]);
  const [createdInvites, setCreatedInvites] = useState([]);
  const [busyKey, setBusyKey] = useState('');
  const [feedback, setFeedback] = useState(null);
  const [copiedInvId, setCopiedInvId] = useState('');
  const [confirmRevokeAdmin, setConfirmRevokeAdmin] = useState(null);

  useEffect(() => {
    if (!activityId || !user?.uid || !isOwner) return;
    const unsubscribe = subscribeActivityInvitations(activityId, user.uid, (list) => {
      setInvitations(list);
    });
    return () => unsubscribe();
  }, [activityId, user?.uid, isOwner]);

  const ownerDisplayName =
    activityData?.ownerName ||
    activityData?.adminName ||
    profileData?.fullName ||
    user?.displayName ||
    user?.email?.split('@')[0] ||
    'Primary Admin';

  const roster = getActivityAdminsRoster({
    ...activityData,
    ownerUid: activityData?.ownerUid || activityData?.adminUid || user?.uid,
    ownerName: ownerDisplayName
  });

  const additionalAdmins = roster.filter((a) => !a.isOwner);
  const subscribedById = new Map(invitations.map((inv) => [inv.invitationId, inv]));
  const mergedInvitesMap = new Map(subscribedById);
  createdInvites.forEach((localInv) => {
    if (!localInv?.invitationId) return;
    const remote = mergedInvitesMap.get(localInv.invitationId);
    if (!remote) {
      mergedInvitesMap.set(localInv.invitationId, localInv);
    } else if (remote.effectiveStatus === 'pending' && localInv.inviteUrl && !remote.inviteUrl) {
      mergedInvitesMap.set(localInv.invitationId, { ...remote, inviteUrl: localInv.inviteUrl });
    }
  });
  const pendingInvites = Array.from(mergedInvitesMap.values())
    .filter((inv) => (inv.effectiveStatus || inv.status) === 'pending')
    .sort((a, b) => Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0));

  const handleToggleAdminPermission = async (adminEntry, permKey) => {
    if (!isOwner || adminEntry.isOwner || adminEntry.uid === user?.uid) return;
    const opKey = `${adminEntry.uid}_${permKey}`;
    setBusyKey(opKey);
    setFeedback(null);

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
      if (onActivityRosterUpdated) {
        onActivityRosterUpdated(updated);
      }
      setFeedback({ type: 'success', message: `Updated permissions for ${adminEntry.name}.` });
      setTimeout(() => setFeedback(null), 3000);
    } catch (err) {
      setFeedback({ type: 'error', message: err.message || 'Could not update permission.' });
    } finally {
      setBusyKey('');
    }
  };

  const handleRevokeAdmin = async () => {
    if (!confirmRevokeAdmin || !isOwner) return;
    setBusyKey(`revoke_${confirmRevokeAdmin.uid}`);
    setFeedback(null);
    try {
      const updated = await revokeAdditionalAdminAccess(activityId, confirmRevokeAdmin.uid, user);
      if (onActivityRosterUpdated) {
        onActivityRosterUpdated(updated);
      }
      setFeedback({
        type: 'success',
        message: `Revoked admin access for ${confirmRevokeAdmin.name}.`
      });
      setConfirmRevokeAdmin(null);
      setTimeout(() => setFeedback(null), 3500);
    } catch (err) {
      setFeedback({ type: 'error', message: err.message || 'Failed to revoke admin access.' });
    } finally {
      setBusyKey('');
    }
  };

  const handleRevokeInvite = async (inv) => {
    if (!isOwner) return;
    setBusyKey(`inv_${inv.invitationId}`);
    setFeedback(null);
    try {
      await revokeAdminInvitation(activityId, inv.invitationId, user);
      setCreatedInvites((prev) => prev.filter((item) => item.invitationId !== inv.invitationId));
      setFeedback({ type: 'success', message: `Invitation for ${inv.invitedName || 'admin'} revoked.` });
      setTimeout(() => setFeedback(null), 3500);
    } catch (err) {
      setFeedback({ type: 'error', message: err.message || 'Failed to revoke invitation.' });
    } finally {
      setBusyKey('');
    }
  };

  const handleCopyInviteUrl = async (invId, explicitUrl = '') => {
    const targetUrl = explicitUrl || getCachedOwnerSessionInviteUrl(invId);
    if (!targetUrl) {
      setFeedback({ type: 'error', message: 'Invitation link is no longer cached in this browser. Generate a new link if needed.' });
      return;
    }
    const ok = await copyTextToClipboard(targetUrl);
    if (ok) {
      setCopiedInvId(invId);
      setTimeout(() => setCopiedInvId(''), 2500);
    } else {
      setFeedback({ type: 'error', message: 'Automatic copy was blocked by browser permissions. Please copy the link manually from the box below.' });
    }
  };

  return (
    <div className="admin-names-inline-block mt-5 pt-4 border-top">
      <div className="admin-names-inline-header">
        <span className="form-label m-0">Admin Names</span>
      </div>

      {feedback && (
        <div className={`alert ${feedback.type === 'error' ? 'alert-error' : 'alert-success'} mt-2 mb-2 py-2 px-3 text-xs`}>
          <span>{feedback.message}</span>
        </div>
      )}

      {/* Additional Admins List */}
      {additionalAdmins.length > 0 && (
        <div className="additional-admins-list mt-3">
          {additionalAdmins.map((adm) => (
            <div key={adm.uid} className="admin-roster-card additional-admin-card mb-2">
              <div className="admin-roster-top flex-between align-center flex-wrap gap-2">
                <div className="admin-identity-meta">
                  <div className="flex-align-center gap-2 flex-wrap">
                    <strong className="text-sm text-dark">{adm.name}</strong>
                    <span className="badge-coadmin-pill">Additional Admin</span>
                  </div>
                </div>

                {isOwner && (
                  <button
                    type="button"
                    className="btn btn-outline-danger btn-xs"
                    onClick={() => setConfirmRevokeAdmin(adm)}
                    disabled={busyKey === `revoke_${adm.uid}`}
                  >
                    Revoke Access
                  </button>
                )}
              </div>

              <div className="admin-perm-grid mt-2 pt-2 border-top">
                {ACTIVITY_PERMISSION_LIST.map((perm) => {
                  const isOn = adm.permissions?.[perm.key] === true;
                  const isBusy = busyKey === `${adm.uid}_${perm.key}`;
                  return (
                    <div key={perm.key} className="admin-perm-cell">
                      <span className="admin-perm-label">{perm.label}</span>
                      {isOwner ? (
                        <button
                          type="button"
                          className={`btn-onoff-toggle btn-onoff-compact ${isOn ? 'on' : 'off'}`}
                          onClick={() => handleToggleAdminPermission(adm, perm.key)}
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

      {/* Pending Invitations (Owner Only) */}
      {isOwner && pendingInvites.length > 0 && (
        <div className="pending-invitations-list mt-2">
          {pendingInvites.map((inv) => {
            const inviteUrl = inv.inviteUrl || getCachedOwnerSessionInviteUrl(inv.invitationId);
            return (
              <div key={inv.invitationId} className="pending-invite-card mb-2">
                <div className="flex-between align-center flex-wrap gap-2">
                  <div>
                    <div className="flex-align-center gap-2 flex-wrap">
                      <strong className="text-sm text-dark">{inv.invitedName || 'Invited Admin'}</strong>
                      <span className="badge-pending-invite">Pending Acceptance</span>
                    </div>
                    <span className="text-xs text-muted block mt-0.5">
                      {inv.expiresAt
                        ? `Expires ${new Date(inv.expiresAt).toLocaleDateString()}`
                        : 'Active per permission lifecycle'}
                    </span>
                  </div>

                  <div className="flex-align-center gap-2">
                    {inviteUrl && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        onClick={() => handleCopyInviteUrl(inv.invitationId, inviteUrl)}
                      >
                        {copiedInvId === inv.invitationId ? '✓ Copied' : 'Copy Link'}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-outline-danger btn-xs"
                      onClick={() => handleRevokeInvite(inv)}
                      disabled={busyKey === `inv_${inv.invitationId}`}
                    >
                      {busyKey === `inv_${inv.invitationId}` ? 'Revoking...' : 'Revoke'}
                    </button>
                  </div>
                </div>

                {inviteUrl && (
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

                <div className="perm-pills-wrap mt-2">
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
          })}
        </div>
      )}

      {/* Add More Admin Name button placed below created admin boxes */}
      {isOwner && (
        <div className="admin-add-more-below mt-3">
          <button
            type="button"
            className="btn btn-add-part-colored btn-sm btn-add-admin-trigger"
            onClick={() => setShowInviteModal(true)}
          >
            <span className="btn-plus-icon">+</span>
            <span>Add More Admin Name</span>
          </button>
        </div>
      )}

      {/* Revoke Admin Confirmation Modal */}
      {confirmRevokeAdmin && (
        <div className="modal-backdrop" onClick={() => setConfirmRevokeAdmin(null)}>
          <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <h4 className="modal-title-text text-danger font-bold">Revoke Admin Access</h4>
              <button type="button" className="modal-close-btn" onClick={() => setConfirmRevokeAdmin(null)}>×</button>
            </div>
            <div className="modal-body-content py-3">
              <p className="text-sm font-semibold mb-2 text-dark">
                Revoke administrative access for <strong>{confirmRevokeAdmin.name}</strong>?
              </p>
              <p className="text-xs text-muted m-0">
                This takes effect immediately. They will no longer be able to access or manage this activity.
              </p>
            </div>
            <div className="modal-footer-bar flex-end gap-2 pt-3 border-top">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setConfirmRevokeAdmin(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={handleRevokeAdmin}
                disabled={busyKey === `revoke_${confirmRevokeAdmin.uid}`}
              >
                {busyKey === `revoke_${confirmRevokeAdmin.uid}` ? 'Revoking...' : 'Yes, Revoke Access'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Invite Admin Modal */}
      {showInviteModal && isOwner && (
        <AdminInviteModal
          activityId={activityId}
          activityData={activityData}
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
            setFeedback({ type: 'success', message: 'Admin invitation link created.' });
          }}
        />
      )}
    </div>
  );
}
