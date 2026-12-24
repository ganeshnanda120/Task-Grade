import { useState } from 'react';
import {
  ACTIVITY_PERMISSION_LIST,
  DEFAULT_ADMIN_PERMISSIONS,
  hasAnyPermissionEnabled
} from '../../services/activityPermissionService';
import {
  buildInvitationAdminEntries,
  copyTextToClipboard,
  createAdminInvitation
} from '../../services/invitationService';

export default function AdminInviteModal({
  activityId,
  activityData,
  user,
  profileData,
  onClose,
  onInviteCreated,
  initialPermissions = null
}) {
  const [invitedName, setInvitedName] = useState('');
  const [permissions, setPermissions] = useState(() => ({
    ...DEFAULT_ADMIN_PERMISSIONS,
    ...(initialPermissions || {})
  }));

  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [generatedResult, setGeneratedResult] = useState(null);
  const [sessionInvites, setSessionInvites] = useState([]);
  const [copiedId, setCopiedId] = useState('');

  const togglePermission = (key) => {
    setError('');
    setPermissions((prev) => ({
      ...prev,
      [key]: !prev[key]
    }));
  };

  const handleGenerate = async (e) => {
    if (e && typeof e.preventDefault === 'function') {
      e.preventDefault();
      e.stopPropagation();
    }
    if (generating) return;

    setError('');

    if (!invitedName.trim()) {
      setError('Please enter the admin name.');
      return;
    }

    if (!hasAnyPermissionEnabled(permissions)) {
      setError('Please turn ON at least one permission before generating an invitation link.');
      return;
    }

    setGenerating(true);
    try {
      const result = await createAdminInvitation({
        activityId,
        activityData,
        ownerUser: user,
        ownerProfile: profileData,
        invitedName: invitedName.trim(),
        permissions
      });

      setGeneratedResult(result);
      const resInvId = result?.invitation?.invitationId || result?.invitation?.tokenHash || `inv_${Date.now()}`;
      setSessionInvites((prev) => {
        const filtered = prev.filter(
          (item) => (item?.invitation?.invitationId || item?.invitation?.tokenHash) !== resInvId
        );
        return [...filtered, result];
      });
      if (onInviteCreated) {
        onInviteCreated(result);
      }
    } catch (err) {
      setError(err.message || 'Failed to generate invitation link. Please try again.');
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyUrl = async (urlToCopy, targetId = 'primary') => {
    if (!urlToCopy) return;
    const copiedOk = await copyTextToClipboard(urlToCopy);
    if (copiedOk) {
      setCopiedId(targetId);
      setTimeout(() => setCopiedId(''), 3000);
    }
  };

  const handleResetForAnother = () => {
    setInvitedName('');
    setPermissions({ ...DEFAULT_ADMIN_PERMISSIONS });
    setGeneratedResult(null);
    setCopiedId('');
    setError('');
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card admin-invite-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header-bar flex-between">
          <div>
            <h3 className="modal-title-text m-0">
              {generatedResult ? 'Invitation Link Generated' : 'Add Admin'}
            </h3>
            <p className="modal-subtext">
              Activity: <strong>{activityData?.title || 'Untitled Activity'}</strong> (<code>{activityId}</code>)
            </p>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="modal-body-content py-3">
          {error && (
            <div className="alert alert-error mb-3">
              <svg className="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
              <span>{error}</span>
            </div>
          )}

          {generatedResult ? (
            <div className="invite-success-panel fade-in">
              {(() => {
                const groups = sessionInvites.length > 0 ? sessionInvites : [generatedResult];
                const allAdminEntries = groups.flatMap((grp) =>
                  buildInvitationAdminEntries(grp.invitation, grp.inviteUrl)
                );
                const totalAdmins = allAdminEntries.length;

                return (
                  <>
                    <div className="invite-success-banner">
                      <div className="invite-success-icon">✓</div>
                      <div>
                        <h4 className="m-0 font-bold text-dark text-sm">
                          {totalAdmins > 1
                            ? `Invitation Links & ${totalAdmins} Invited Admins Ready`
                            : 'Invitation Link Ready'}
                        </h4>
                        <p className="text-xs text-muted m-0 mt-1">
                          {groups.some((g) => g.reused)
                            ? 'Admins with identical permissions share the same link. Each admin and their permissions are listed separately below.'
                            : 'Link bound to this activity. Copy and share it with each admin.'}
                        </p>
                      </div>
                    </div>

                    {/* Per-group invitation link(s) */}
                    <div className="flex flex-col gap-3 mt-4 mb-3">
                      {groups.map((grp, grpIdx) => {
                        const grpId = grp?.invitation?.invitationId || grp?.invitation?.tokenHash || `grp_${grpIdx}`;
                        const grpEntries = buildInvitationAdminEntries(grp.invitation, grp.inviteUrl);
                        return (
                          <div key={grpId} className="form-group m-0">
                            <label className="form-label text-xs font-bold">
                              {groups.length > 1 ? `Admin Invitation Link ${grpIdx + 1}` : 'Admin Invitation Link'}
                              {grpEntries.length > 1 && (
                                <span className="text-muted font-normal ml-1">
                                  (Shared by {grpEntries.length} admins with identical permissions)
                                </span>
                              )}
                            </label>
                            <div className="share-input-group">
                              <input
                                type="text"
                                className="form-input share-url-input"
                                value={grp.inviteUrl}
                                onClick={(e) => e.target.select()}
                                readOnly
                              />
                              <button
                                type="button"
                                className={`btn ${copiedId === grpId ? 'btn-success' : 'btn-primary'} btn-sm`}
                                onClick={() => handleCopyUrl(grp.inviteUrl, grpId)}
                              >
                                {copiedId === grpId ? '✓ Copied!' : 'Copy Link'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      <span className="field-hint text-xs text-muted block">
                        Active according to the assigned permission lifecycle
                      </span>
                    </div>

                    {/* Individual Admin Entries with their own Permissions */}
                    <div className="granted-perms-summary">
                      <span className="text-xs font-bold text-dark block mb-2">
                        Invited Admins ({allAdminEntries.length})
                      </span>
                      <div className="flex flex-col gap-2">
                        {allAdminEntries.map((admEntry, idx) => (
                          <div
                            key={admEntry.id || idx}
                            className="p-2.5 bg-light border rounded-lg"
                          >
                            <div className="flex-between align-center flex-wrap gap-2 mb-2">
                              <strong className="text-xs font-bold text-dark">
                                Admin {idx + 1} – {admEntry.name}
                              </strong>
                              {groups.length > 1 && (
                                <span className="text-xxs text-muted">
                                  Link {groups.findIndex((g) => (g?.invitation?.invitationId || g?.invitation?.tokenHash) === admEntry.invitationId) + 1}
                                </span>
                              )}
                            </div>
                            <div className="perm-pills-wrap">
                              {ACTIVITY_PERMISSION_LIST.map((p) => {
                                const isOn = admEntry.permissions?.[p.key] === true;
                                return (
                                  <span
                                    key={p.key}
                                    className={`perm-status-pill ${isOn ? 'on' : 'off'}`}
                                  >
                                    {isOn ? '✓' : '✕'} {p.label}: {isOn ? 'ON' : 'OFF'}
                                  </span>
                                );
                              })}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                );
              })()}

              <div className="modal-footer-bar flex-between gap-2 pt-4 mt-4 border-top">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleResetForAnother}
                >
                  + Add More Admin
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={onClose}
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <div className="admin-invite-form">
              <div className="form-group mb-4">
                <label className="form-label" htmlFor="invite-admin-name">
                  Admin Name <span className="req-star">*</span>
                </label>
                <input
                  type="text"
                  id="invite-admin-name"
                  className="form-input"
                  placeholder="e.g. Prof. Maya Patel"
                  value={invitedName}
                  onChange={(e) => {
                    setError('');
                    setInvitedName(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.stopPropagation();
                      handleGenerate();
                    }
                  }}
                  disabled={generating}
                  required
                  autoFocus
                />
              </div>

              {/* Independent Permissions */}
              <div className="invite-permissions-box">
                <div className="mb-3">
                  <h4 className="text-sm font-bold text-dark m-0">
                    Permissions
                  </h4>
                </div>

                <div className="permissions-toggle-list">
                  {ACTIVITY_PERMISSION_LIST.map((perm) => {
                    const isOn = permissions[perm.key] === true;
                    return (
                      <div key={perm.key} className={`permission-toggle-card ${isOn ? 'is-on' : ''}`}>
                        <span className="permission-toggle-title">{perm.label}</span>
                        <button
                          type="button"
                          className={`btn-onoff-toggle ${isOn ? 'on' : 'off'}`}
                          onClick={() => togglePermission(perm.key)}
                          disabled={generating}
                          aria-pressed={isOn}
                          aria-label={`${perm.label}: ${isOn ? 'ON' : 'OFF'}`}
                        >
                          <span className="onoff-text">{isOn ? 'ON' : 'OFF'}</span>
                          <span className="onoff-slider"></span>
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="modal-footer-bar flex-end gap-2 pt-4 mt-4 border-top">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={onClose}
                  disabled={generating}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={handleGenerate}
                  disabled={generating}
                >
                  {generating ? (
                    <span className="spinner-container">
                      <span className="spinner"></span>
                      <span>Generating Link...</span>
                    </span>
                  ) : (
                    <span>Generate Invitation Link</span>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
