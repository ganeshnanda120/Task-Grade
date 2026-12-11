import { useState } from 'react';
import {
  ACTIVITY_PERMISSION_LIST,
  DEFAULT_ADMIN_PERMISSIONS,
  hasAnyPermissionEnabled
} from '../../services/activityPermissionService';
import { createAdminInvitation } from '../../services/invitationService';

const EXPIRATION_OPTIONS = [
  { hours: 24, label: '24 Hours' },
  { hours: 48, label: '48 Hours' },
  { hours: 168, label: '7 Days (Default)' },
  { hours: 336, label: '14 Days' }
];

export default function AdminInviteModal({
  activityId,
  activityData,
  user,
  profileData,
  onClose,
  onInviteCreated
}) {
  const [invitedName, setInvitedName] = useState('');
  const [expiresInHours, setExpiresInHours] = useState(168);
  const [permissions, setPermissions] = useState({ ...DEFAULT_ADMIN_PERMISSIONS });

  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState('');
  const [generatedResult, setGeneratedResult] = useState(null);
  const [copied, setCopied] = useState(false);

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
      setError('Please turn ON at least one of the four permissions before generating an invitation link.');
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
        permissions,
        expiresInHours
      });

      setGeneratedResult(result);
      if (onInviteCreated) {
        onInviteCreated(result);
      }
    } catch (err) {
      setError(err.message || 'Failed to generate invitation link. Please try again.');
    } finally {
      setGenerating(false);
    }
  };

  const handleCopyUrl = async () => {
    if (!generatedResult?.inviteUrl) return;
    try {
      await navigator.clipboard.writeText(generatedResult.inviteUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = generatedResult.inviteUrl;
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    }
  };

  const handleResetForAnother = () => {
    setInvitedName('');
    setPermissions({ ...DEFAULT_ADMIN_PERMISSIONS });
    setGeneratedResult(null);
    setCopied(false);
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
              <div className="invite-success-banner">
                <div className="invite-success-icon">✓</div>
                <div>
                  <h4 className="m-0 font-bold text-dark text-sm">
                    {generatedResult.reused
                      ? `Shared Invitation Link Updated for ${generatedResult.invitation.invitedName}`
                      : `Invitation Link Ready for ${generatedResult.invitation.invitedName}`}
                  </h4>
                  <p className="text-xs text-muted m-0 mt-1">
                    {generatedResult.reused
                      ? 'Same permissions detected — sharing the same link for these admins.'
                      : 'Link bound to this activity. Copy and share it with the admin.'}
                  </p>
                </div>
              </div>

              <div className="form-group mt-4 mb-3">
                <label className="form-label text-xs font-bold">Admin Invitation Link</label>
                <div className="share-input-group">
                  <input
                    type="text"
                    className="form-input share-url-input"
                    value={generatedResult.inviteUrl}
                    onClick={(e) => e.target.select()}
                    readOnly
                  />
                  <button
                    type="button"
                    className={`btn ${copied ? 'btn-success' : 'btn-primary'} btn-sm`}
                    onClick={handleCopyUrl}
                  >
                    {copied ? '✓ Copied!' : 'Copy Link'}
                  </button>
                </div>
                <span className="field-hint text-xs text-muted mt-1 block">
                  Expires on {new Date(generatedResult.invitation.expiresAt).toLocaleString()} • Single-use token
                </span>
              </div>

              <div className="granted-perms-summary">
                <span className="text-xs font-bold text-dark block mb-2">
                  Permissions for {generatedResult.invitation.invitedName}:
                </span>
                <div className="perm-pills-wrap">
                  {ACTIVITY_PERMISSION_LIST.map((p) => {
                    const isOn = generatedResult.invitation.permissions?.[p.key] === true;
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
              <div className="form-grid-2">
                <div className="form-group">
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

                <div className="form-group">
                  <label className="form-label" htmlFor="invite-expiry">
                    Invitation Expiration
                  </label>
                  <select
                    id="invite-expiry"
                    className="form-input select-input"
                    value={expiresInHours}
                    onChange={(e) => setExpiresInHours(Number(e.target.value))}
                    disabled={generating}
                  >
                    {EXPIRATION_OPTIONS.map((opt) => (
                      <option key={opt.hours} value={opt.hours}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              </div>

              {/* 4 Independent Permissions (Headings Only) */}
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
