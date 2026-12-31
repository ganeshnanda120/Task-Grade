import { useState } from 'react';
import {
  ACTIVITY_PERMISSION_LIST,
  DEFAULT_ADMIN_PERMISSIONS,
  hasAnyPermissionEnabled
} from '../../services/activityPermissionService';
import {
  buildInvitationAdminEntries,
  copyTextToClipboard,
  createAdminInvitation,
  createEmailCommonAdminInvitation,
  validateEmailCommonInviteEntries
} from '../../services/invitationService';
import ClickableTruncatedText from '../Common/ClickableTruncatedText';

const INITIAL_INVITE_ADMIN_PERMISSIONS = {
  questionGeneration: true,
  participantFormGeneration: true,
  evaluation: true,
  edit: true,
  preview: true
};

export default function AdminInviteModal({
  activityId,
  activityData,
  user,
  profileData,
  onClose,
  onInviteCreated,
  initialPermissions = null,
  initialEmailMode = false
}) {
  const [invitedName, setInvitedName] = useState('');
  const [permissions, setPermissions] = useState(() => ({
    ...INITIAL_INVITE_ADMIN_PERMISSIONS,
    ...(initialPermissions || {})
  }));

  // Optional Email-Based Common Invitation Mode
  const [emailModeEnabled, setEmailModeEnabled] = useState(Boolean(initialEmailMode));
  const [showOptionalEmailInStandard, setShowOptionalEmailInStandard] = useState(false);
  const [optionalEmail, setOptionalEmail] = useState('');
  const [showEmailModePrompt, setShowEmailModePrompt] = useState(false);
  const [emailEntries, setEmailEntries] = useState(() => [
    {
      name: '',
      email: '',
      permissions: {
        ...INITIAL_INVITE_ADMIN_PERMISSIONS,
        ...(initialPermissions || {})
      }
    }
  ]);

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

    const trimmedOptionalEmail = optionalEmail.trim();
    if (showOptionalEmailInStandard && trimmedOptionalEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedOptionalEmail)) {
      setError('Please enter a valid email address or leave the email field blank.');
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
        invitedEmail: showOptionalEmailInStandard ? trimmedOptionalEmail : '',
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

  const handleAddEmailEntryRow = () => {
    setError('');
    setEmailEntries((prev) => [
      ...prev,
      {
        name: '',
        email: '',
        permissions: { ...INITIAL_INVITE_ADMIN_PERMISSIONS }
      }
    ]);
  };

  const handleRemoveEmailEntryRow = (rowIdx) => {
    setError('');
    setEmailEntries((prev) => (prev.length <= 1 ? prev : prev.filter((_, idx) => idx !== rowIdx)));
  };

  const handleUpdateEmailEntry = (rowIdx, field, value) => {
    setError('');
    setEmailEntries((prev) =>
      prev.map((row, idx) => (idx === rowIdx ? { ...row, [field]: value } : row))
    );
  };

  const handleToggleEmailEntryPerm = (rowIdx, permKey) => {
    setError('');
    setEmailEntries((prev) =>
      prev.map((row, idx) =>
        idx === rowIdx
          ? {
              ...row,
              permissions: {
                ...row.permissions,
                [permKey]: !row.permissions?.[permKey]
              }
            }
          : row
      )
    );
  };

  const handleGenerateEmailCommon = async (e) => {
    if (e && typeof e.preventDefault === 'function') {
      e.preventDefault();
      e.stopPropagation();
    }
    if (generating) return;
    setError('');

    try {
      validateEmailCommonInviteEntries(emailEntries, activityData?.admins);
    } catch (valErr) {
      setError(valErr.message || 'Please check the admin names, emails, and permissions.');
      return;
    }

    setGenerating(true);
    try {
      const result = await createEmailCommonAdminInvitation({
        activityId,
        activityData,
        ownerUser: user,
        ownerProfile: profileData,
        invitedEntries: emailEntries
      });

      setGeneratedResult(result);
      setSessionInvites([result]);
      if (onInviteCreated) {
        onInviteCreated(result);
      }
    } catch (err) {
      setError(err.message || 'Failed to generate common invitation link. Please try again.');
    } finally {
      setGenerating(false);
    }
  };

  const handleResetForAnother = () => {
    setInvitedName('');
    setOptionalEmail('');
    setPermissions({ ...INITIAL_INVITE_ADMIN_PERMISSIONS });
    setEmailEntries([
      {
        name: '',
        email: '',
        permissions: { ...INITIAL_INVITE_ADMIN_PERMISSIONS }
      }
    ]);
    setGeneratedResult(null);
    setCopiedId('');
    setError('');
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card admin-invite-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header-bar flex-between">
          <div style={{ minWidth: 0, flex: 1 }}>
            <h3 className="modal-title-text m-0">
              {generatedResult
                ? (generatedResult?.invitation?.invitationMode === 'email_common'
                    ? 'Admin Invitation Link Generated Successfully'
                    : 'Invitation Link Generated')
                : 'Add Admin'}
            </h3>
            <p className="modal-subtext admin-invite-activity-subtext">
              <span>Activity:</span>{' '}
              <ClickableTruncatedText
                as="strong"
                className="admin-invite-activity-title"
                label="Title"
                text={activityData?.title || 'Untitled Activity'}
              />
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
                              <div className="min-w-0" style={{ flex: 1 }}>
                                <ClickableTruncatedText
                                  as="strong"
                                  className="text-xs font-bold text-dark block"
                                  label="Admin Name"
                                  prefix={`Admin ${idx + 1} – `}
                                  text={admEntry.name}
                                />
                                {admEntry.email && (
                                  <span className="text-xs text-muted block email-wrap-text">
                                    Email: {admEntry.email}
                                  </span>
                                )}
                              </div>
                              <div className="flex-align-center gap-2">
                                {admEntry.invitationMode === 'email_common' && (
                                  <span className={`badge ${admEntry.entryStatus === 'accepted' ? 'badge-success' : 'badge-warning'} text-xxs`}>
                                    {admEntry.entryStatus === 'accepted' ? 'Accepted' : 'Pending'}
                                  </span>
                                )}
                                {groups.length > 1 && (
                                  <span className="text-xxs text-muted">
                                    Link {groups.findIndex((g) => (g?.invitation?.invitationId || g?.invitation?.tokenHash) === admEntry.invitationId) + 1}
                                  </span>
                                )}
                              </div>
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
          ) : emailModeEnabled ? (
            <div className="admin-invite-form email-common-invite-form">
              <div className="email-admin-entries-stack">
                {emailEntries.map((row, rowIdx) => (
                  <div key={rowIdx} className="email-admin-entry-card">
                    {emailEntries.length > 1 && (
                      <div className="flex-end mb-2">
                        <button
                          type="button"
                          className="btn btn-ghost btn-xs text-danger"
                          onClick={() => handleRemoveEmailEntryRow(rowIdx)}
                          disabled={generating}
                        >
                          Remove
                        </button>
                      </div>
                    )}

                    <div className="email-entry-inputs-grid">
                      <div className="form-group m-0">
                        <label className="form-label text-xs" htmlFor={`email-admin-name-${rowIdx}`}>
                          Admin Name <span className="req-star">*</span>
                        </label>
                        <input
                          type="text"
                          id={`email-admin-name-${rowIdx}`}
                          className="form-input"
                          placeholder="e.g. Person A"
                          value={row.name}
                          onChange={(e) => handleUpdateEmailEntry(rowIdx, 'name', e.target.value)}
                          disabled={generating}
                          required
                        />
                      </div>

                      <div className="form-group m-0">
                        <label className="form-label text-xs" htmlFor={`email-admin-addr-${rowIdx}`}>
                          Admin Email Address <span className="req-star">*</span>
                        </label>
                        <div className="email-input-with-close-row">
                          <input
                            type="email"
                            id={`email-admin-addr-${rowIdx}`}
                            className="form-input"
                            placeholder="e.g. admin@gmail.com"
                            value={row.email}
                            onChange={(e) => handleUpdateEmailEntry(rowIdx, 'email', e.target.value)}
                            disabled={generating}
                            required
                          />
                          {rowIdx === 0 && emailEntries.length === 1 && (
                            <button
                              type="button"
                              className="btn-remove-email-x"
                              title="Remove email field"
                              aria-label="Remove email field"
                              disabled={generating}
                              onClick={() => {
                                setInvitedName(row.name || '');
                                setPermissions({ ...(row.permissions || DEFAULT_ADMIN_PERMISSIONS) });
                                setOptionalEmail('');
                                setShowOptionalEmailInStandard(false);
                                setEmailModeEnabled(false);
                                setError('');
                              }}
                            >
                              ×
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="invite-permissions-box invite-permissions-spaced">
                      <div className="mb-2">
                        <h4 className="text-xs font-bold text-dark m-0">
                          Permissions for {row.name.trim() || `Admin ${rowIdx + 1}`}
                        </h4>
                      </div>
                      <div className="permissions-toggle-list">
                        {ACTIVITY_PERMISSION_LIST.map((perm) => {
                          const isOn = row.permissions?.[perm.key] === true;
                          return (
                            <div key={perm.key} className={`permission-toggle-card ${isOn ? 'is-on' : ''}`}>
                              <span className="permission-toggle-title">{perm.label}</span>
                              <button
                                type="button"
                                className={`btn-onoff-toggle ${isOn ? 'on' : 'off'}`}
                                onClick={() => handleToggleEmailEntryPerm(rowIdx, perm.key)}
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
                  </div>
                ))}
              </div>

              <div className="mt-3">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleAddEmailEntryRow}
                  disabled={generating}
                >
                  + Add Another Admin
                </button>
              </div>

              <div className="modal-footer-bar invite-modal-footer-spaced flex-end gap-2">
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
                  onClick={handleGenerateEmailCommon}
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
          ) : (
            <div className="admin-invite-form">
              <div className="form-group mb-2">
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
                {!showOptionalEmailInStandard && (
                  <div className="plus-email-below-row">
                    <button
                      type="button"
                      className="btn btn-xs btn-plus-email-blue"
                      onClick={() => setShowEmailModePrompt(true)}
                      disabled={generating}
                      title="Enable optional email-based common invitation link"
                    >
                      + Email
                    </button>
                  </div>
                )}
              </div>

              {showOptionalEmailInStandard && (
                <div className="form-group mb-2">
                  <label className="form-label" htmlFor="invite-optional-email">
                    Admin Email Address
                  </label>
                  <div className="email-input-with-close-row">
                    <input
                      type="email"
                      id="invite-optional-email"
                      className="form-input"
                      placeholder="e.g. admin@gmail.com"
                      value={optionalEmail}
                      onChange={(e) => {
                        setError('');
                        setOptionalEmail(e.target.value);
                      }}
                      disabled={generating}
                    />
                    <button
                      type="button"
                      className="btn-remove-email-x"
                      title="Remove email field"
                      aria-label="Remove email field"
                      disabled={generating}
                      onClick={() => {
                        setOptionalEmail('');
                        setShowOptionalEmailInStandard(false);
                        setError('');
                      }}
                    >
                      ×
                    </button>
                  </div>
                </div>
              )}

              {/* Independent Permissions */}
              <div className="invite-permissions-box invite-permissions-spaced">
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

              <div className="modal-footer-bar invite-modal-footer-spaced flex-end gap-2">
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

      {/* Optional + Email Mode Confirmation Popup */}
      {showEmailModePrompt && (
        <div
          className="modal-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            setShowEmailModePrompt(false);
          }}
        >
          <div className="modal-card small-modal email-mode-confirm-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between align-center">
              <h3 className="modal-title-text m-0">Enable Email-Based Admin Invitations?</h3>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setShowEmailModePrompt(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="modal-body-content py-4">
              <p className="text-sm text-dark m-0 leading-relaxed">
                Would you like to restrict admin invitations to specific registered email addresses and generate one common invitation link for all invited admins?
              </p>
            </div>
            <div className="modal-footer-bar flex-end gap-2 pt-3 border-top">
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => {
                  setShowEmailModePrompt(false);
                  setEmailModeEnabled(false);
                  setShowOptionalEmailInStandard(true);
                }}
              >
                No, Thanks
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => {
                  setShowEmailModePrompt(false);
                  setError('');
                  setEmailEntries((prev) => {
                    const first = prev[0] || { name: '', email: '', permissions: { ...INITIAL_INVITE_ADMIN_PERMISSIONS } };
                    return [
                      {
                        name: invitedName || first.name || '',
                        email: optionalEmail || first.email || '',
                        permissions: { ...permissions }
                      },
                      ...prev.slice(1)
                    ];
                  });
                  setEmailModeEnabled(true);
                }}
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
