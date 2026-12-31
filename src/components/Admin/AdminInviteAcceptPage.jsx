import { useState, useEffect } from 'react';
import { signOut } from 'firebase/auth';
import { auth } from '../../firebase';
import { useRouter } from '../../router';
import { ACTIVITY_PERMISSION_LIST } from '../../services/activityPermissionService';
import { acceptAdminInvitation, validateAdminInvitation } from '../../services/invitationService';
import ClickableTruncatedText from '../Common/ClickableTruncatedText';
import logoImg from '../../assets/logo.png';

export default function AdminInviteAcceptPage({
  activityId,
  token,
  user,
  profileData,
  onAccepted
}) {
  const { navigate } = useRouter();
  const requestKey = `${activityId}_${token}_${user?.uid || ''}`;
  const [validationState, setValidationState] = useState({ key: '', result: null });
  const [accepting, setAccepting] = useState(false);
  const [acceptError, setAcceptError] = useState('');

  useEffect(() => {
    let mounted = true;
    validateAdminInvitation(activityId, token, user)
      .then((res) => {
        if (!mounted) return;
        if (res?.code === 'already_accepted_by_self') {
          const perms = res.invitation?.permissions || {};
          if (perms.questionGeneration || perms.participantFormGeneration || perms.edit) {
            navigate(`/admin/edit/${activityId}`, { replace: true });
          } else if (perms.evaluation) {
            navigate(`/admin/submissions/${activityId}`, { replace: true });
          } else if (perms.preview) {
            navigate(`/activity/${activityId}?preview=1`, { replace: true });
          } else {
            navigate('/admin', { replace: true });
          }
          return;
        }
        setValidationState({ key: requestKey, result: res });
      })
      .catch((err) => {
        if (mounted) {
          setValidationState({
            key: requestKey,
            result: {
              valid: false,
              code: 'error',
              message: err.message || 'Could not validate invitation.'
            }
          });
        }
      });

    return () => {
      mounted = false;
    };
  }, [activityId, token, user, requestKey, navigate]);

  const validating = validationState.key !== requestKey;
  const validationResult = validationState.result;

  const handleAccept = async () => {
    if (accepting || !validationResult?.valid) return;
    setAccepting(true);
    setAcceptError('');

    try {
      const result = await acceptAdminInvitation(activityId, token, user, profileData);
      if (onAccepted) {
        onAccepted(result);
      }

      const perms = result.grantedPermissions || {};
      if (perms.questionGeneration || perms.participantFormGeneration || perms.edit) {
        navigate(`/admin/edit/${activityId}`, { replace: true });
      } else if (perms.evaluation) {
        navigate(`/admin/submissions/${activityId}`, { replace: true });
      } else if (perms.preview) {
        navigate(`/activity/${activityId}?preview=1`, { replace: true });
      } else {
        navigate('/admin', { replace: true });
      }
    } catch (err) {
      setAcceptError(err.message || 'Failed to accept invitation.');
    } finally {
      setAccepting(false);
    }
  };

  const handleSwitchAccount = async () => {
    const currentTarget = `${window.location.pathname}${window.location.search}`;
    try {
      sessionStorage.setItem('quizora_redirect_after_auth', currentTarget);
    } catch {
      // Ignore
    }
    try {
      await signOut(auth);
      navigate(`/login?redirect=${encodeURIComponent(currentTarget)}`, { replace: true });
    } catch (err) {
      console.error('Sign out error:', err);
    }
  };

  if (validating) {
    return (
      <div className="full-page-loader">
        <div className="loader-brand">
          <img src={logoImg} alt="Task Grade" className="loader-logo" />
        </div>
        <div className="spinner large"></div>
        <p>Validating admin invitation securely...</p>
      </div>
    );
  }

  const inv = validationResult?.invitation;

  return (
    <div className="app-viewport">
      <div className="bg-glow bg-glow-1"></div>
      <div className="bg-glow bg-glow-2"></div>

      <main className="auth-container" style={{ maxWidth: '560px' }}>
        <div className="auth-card invite-accept-card fade-in">
          <div className="auth-header">
            <div className="brand-badge logo-only">
              <img src={logoImg} alt="Task Grade" className="brand-logo-img" />
            </div>

            {validationResult?.valid ? (
              <>
                <span className="invite-badge-pill">Admin Invitation</span>
                <h1 className="auth-title mt-2">Collaborate as Activity Admin</h1>
                <p className="auth-subtitle">
                  Review the activity details and granted permissions before accepting.
                </p>
              </>
            ) : (
              <>
                <span className="invite-badge-pill error">
                  {validationResult?.code === 'already_owner' ? 'Activity Owner' : 'Invitation Unavailable'}
                </span>
                <h1 className="auth-title mt-2">
                  {validationResult?.code === 'wrong_account'
                    ? 'This invitation was created for a different email address.'
                    : validationResult?.code === 'email_not_verified'
                    ? 'Email Verification Required'
                    : validationResult?.code === 'expired'
                    ? 'Invitation Expired'
                    : validationResult?.code === 'revoked'
                    ? 'Invitation Revoked'
                    : validationResult?.code === 'already_accepted'
                    ? 'Invitation Already Used'
                    : validationResult?.code === 'already_owner'
                    ? 'You Own This Activity'
                    : 'Invalid Invitation'}
                </h1>
              </>
            )}
          </div>

          {!validationResult?.valid ? (
            <div className="invite-error-body">
              <div className="alert alert-error mb-4">
                <svg className="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
                <span>{validationResult?.message || 'This invitation cannot be accepted.'}</span>
              </div>

              <div className="invite-account-box mb-4">
                <span className="text-xs text-muted">Currently signed in as:</span>
                <strong className="text-sm text-dark block mt-0.5">{user?.email}</strong>
              </div>

              <div className="flex flex-col gap-2">
                {validationResult?.code === 'wrong_account' && (
                  <button
                    type="button"
                    className="btn btn-primary w-full"
                    onClick={handleSwitchAccount}
                  >
                    Sign Out &amp; Sign In with Invited Account
                  </button>
                )}

                {validationResult?.code === 'already_owner' && (
                  <button
                    type="button"
                    className="btn btn-primary w-full"
                    onClick={() => navigate(`/admin/edit/${activityId}`)}
                  >
                    Open Activity Workspace
                  </button>
                )}

                <button
                  type="button"
                  className="btn btn-secondary w-full"
                  onClick={() => navigate('/dashboard')}
                >
                  Return to Dashboard
                </button>
              </div>
            </div>
          ) : (
            <div className="invite-valid-body">
              {acceptError && (
                <div className="alert alert-error mb-4">
                  <span>{acceptError}</span>
                </div>
              )}

              {/* Activity & Owner Info Card */}
              <div className="invite-summary-box mb-4">
                <div className="invite-summary-row">
                  <span className="text-xs text-muted">Activity Name</span>
                  <ClickableTruncatedText
                    text={inv.activityTitle || 'Untitled Activity'}
                    label="Activity Name"
                    as="strong"
                    className="text-base text-dark invite-summary-value"
                  />
                </div>
                <div className="invite-summary-row">
                  <span className="text-xs text-muted">Activity Type</span>
                  <span className="badge badge-primary text-xs">{inv.activityPurpose || 'Exam'}</span>
                </div>
                {inv.invitedName && (
                  <div className="invite-summary-row">
                    <span className="text-xs text-muted">Admin Name</span>
                    <ClickableTruncatedText
                      text={inv.invitedName}
                      label="Admin Name"
                      as="strong"
                      className="text-xs text-dark invite-summary-value"
                    />
                  </div>
                )}
                <div className="invite-summary-row">
                  <span className="text-xs text-muted">Invited By</span>
                  <ClickableTruncatedText
                    text={inv.ownerName}
                    label="Invited By"
                    as="strong"
                    className="text-xs text-dark invite-summary-value"
                  />
                </div>
                <div className="invite-summary-row">
                  <span className="text-xs text-muted">Signed In As</span>
                  <ClickableTruncatedText
                    text={user?.email}
                    label="Signed In As"
                    as="strong"
                    className="text-xs text-primary invite-summary-value"
                  />
                </div>
              </div>

              {/* Four Independent Permissions (Headings Only) */}
              <div className="invite-perms-review mb-5">
                <h3 className="text-sm font-bold text-dark mb-2">Granted Activity Permissions</h3>
                <div className="permissions-toggle-list">
                  {ACTIVITY_PERMISSION_LIST.map((perm) => {
                    const isGranted = inv.permissions?.[perm.key] === true;
                    return (
                      <div key={perm.key} className={`invite-perm-review-row ${isGranted ? 'granted' : 'denied'}`}>
                        <span className="font-bold text-sm text-dark">{perm.label}</span>
                        <span className={`perm-status-pill ${isGranted ? 'on' : 'off'}`}>
                          {isGranted ? 'ON' : 'OFF'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <button
                  type="button"
                  className="btn btn-primary btn-lg w-full"
                  onClick={handleAccept}
                  disabled={accepting}
                >
                  {accepting ? (
                    <span className="spinner-container">
                      <span className="spinner"></span>
                      <span>Accepting Invitation...</span>
                    </span>
                  ) : (
                    <span>Accept Invitation &amp; Join Activity</span>
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary w-full"
                  onClick={() => navigate('/dashboard')}
                  disabled={accepting}
                >
                  Decline &amp; Return to Dashboard
                </button>
              </div>
            </div>
          )}
        </div>
      </main>

      <footer className="app-footer">
        <p>© {new Date().getFullYear()} Task Grade Web Application.</p>
      </footer>
    </div>
  );
}
