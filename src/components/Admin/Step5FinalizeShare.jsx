import { useState, useEffect, useMemo } from 'react';
import { ACTIVITY_PERMISSION_LIST } from '../../services/activityPermissionService';
import {
  copyTextToClipboard,
  countEnabledPermissions,
  getCachedOwnerSessionInviteUrl,
  subscribeActivityInvitations
} from '../../services/invitationService';
import ClickableTruncatedText from '../Common/ClickableTruncatedText';

export default function Step5FinalizeShare({
  activityId,
  shareUrl,
  activityData,
  user,
  isOwner = true,
  onClose,
  isEditMode = false
}) {
  const [copied, setCopied] = useState(false);
  const [shareNotice, setShareNotice] = useState('');
  const [invitations, setInvitations] = useState([]);
  const [copiedAdminInvId, setCopiedAdminInvId] = useState('');

  const finalUrl = shareUrl || `${window.location.origin}/activity/${activityId}`;

  useEffect(() => {
    if (!isOwner || !activityId || !user?.uid) return () => {};
    const unsubscribe = subscribeActivityInvitations(activityId, user.uid, (list) => {
      setInvitations(Array.isArray(list) ? list : []);
    });
    return () => unsubscribe();
  }, [isOwner, activityId, user?.uid]);

  const orderedAdminLinks = useMemo(() => {
    return invitations
      .filter((inv) => {
        const status = inv?.effectiveStatus || inv?.status;
        return status !== 'revoked' && status !== 'expired';
      })
      .map((inv) => {
        const names =
          Array.isArray(inv.invitedNames) && inv.invitedNames.length > 0
            ? inv.invitedNames
            : (inv.invitedName
                ? inv.invitedName.split(',').map((n) => n.trim()).filter(Boolean)
                : ['Invited Admin']);
        const inviteUrl = inv.inviteUrl || getCachedOwnerSessionInviteUrl(inv.invitationId);
        const permCount = countEnabledPermissions(inv.permissions);
        return {
          ...inv,
          displayNames: names.join(', '),
          inviteUrl,
          permCount
        };
      })
      .sort((a, b) => {
        if (b.permCount !== a.permCount) return b.permCount - a.permCount;
        return Number(b.createdAtMs || 0) - Number(a.createdAtMs || 0);
      });
  }, [invitations]);

  const handleCopyAdminLink = async (invId, url) => {
    if (!url) return;
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedAdminInvId(invId);
      setTimeout(() => setCopiedAdminInvId(''), 2500);
    }
  };

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(finalUrl);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 3000);
    } else {
      setShareNotice('Failed to copy. Please copy manually from the link box.');
    }
  };

  const handleShare = async () => {
    setShareNotice('');
    const sharePayload = {
      title: activityData?.title || 'Task Grade Activity',
      text: `Join "${activityData?.title || 'Task Grade Activity'}" on Task Grade:`,
      url: finalUrl
    };

    if (navigator.share) {
      try {
        await navigator.share(sharePayload);
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.warn("Web Share API notice:", err);
        }
      }
    } else {
      // Fallback: Copy link and show social sharing options
      handleCopy();
      setShareNotice('Link copied! You can now paste and share it on WhatsApp, Telegram, Instagram, or email.');
    }
  };

  return (
    <div className="wizard-step-container fade-in text-center">
      <div className="success-icon-badge">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="40" height="40">
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/>
          <polyline points="22 4 12 14.01 9 11.01"/>
        </svg>
      </div>

      <h2 className="wizard-step-title">
        {isEditMode ? 'Activity Updated Successfully!' : 'Activity Created Successfully!'}
      </h2>
      <p className="wizard-step-subtitle">
        {isEditMode
          ? 'Your changes have been saved to this activity. The shared URL below is permanent and unchanged.'
          : 'Your activity is now live and ready. The activity URL below is permanent and will not change.'}
      </p>

      {/* Summary Pill Details */}
      <div className="activity-summary-pill-box">
        <div className="summary-pill">
          <span className="pill-label">Title</span>
          <ClickableTruncatedText
            as="span"
            className="pill-val"
            label="Title"
            text={activityData?.title}
          />
        </div>
        <div className="summary-pill">
          <span className="pill-label">Type</span>
          <span className="pill-val">{activityData?.purpose}</span>
        </div>
        {activityData?.partMode === 'sections' ? (
          <>
            <div className="summary-pill">
              <span className="pill-label">Sections</span>
              <span className="pill-val">{(activityData?.sections || []).length}</span>
            </div>
            <div className="summary-pill">
              <span className="pill-label">Total Parts</span>
              <span className="pill-val">
                {(activityData?.sections || []).reduce(
                  (acc, s) => acc + (s.parts?.length || 0),
                  0
                )}
              </span>
            </div>
          </>
        ) : (
          <div className="summary-pill">
            <span className="pill-label">Parts</span>
            <span className="pill-val">{(activityData?.parts || []).length}</span>
          </div>
        )}
      </div>

      {/* Share Card */}
      <div className="share-card-container">
        <label className="form-label block text-left">Your Activity Permanent Link:</label>

        <div className="share-input-stack">
          <input
            type="text"
            className="form-input share-url-input w-full"
            value={finalUrl}
            readOnly
            onClick={(e) => e.target.select()}
          />
          <div className="share-actions-row">
            <button
              type="button"
              className={`btn ${copied ? 'btn-success' : 'btn-secondary'}`}
              onClick={handleCopy}
            >
              {copied ? '✓ Copied!' : 'Copy'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={handleShare}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
                <circle cx="18" cy="5" r="3"/>
                <circle cx="6" cy="12" r="3"/>
                <circle cx="18" cy="19" r="3"/>
                <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/>
                <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/>
              </svg>
              <span>Share</span>
            </button>
          </div>
        </div>

        {shareNotice && <div className="alert alert-info mt-3">{shareNotice}</div>}

        <div className="share-apps-hint mt-3">
          <span>Supported Apps:</span> WhatsApp • Telegram • Instagram • Email • Web Share
        </div>
      </div>

      {/* Admin Invitation Links Box (Ordered by permission count descending) */}
      {isOwner && orderedAdminLinks.length > 0 && (
        <div className="share-card-container mt-4 text-left">
          <label className="form-label block text-left mb-1">Admin Invitation Links:</label>
          <p className="text-xs text-muted mb-3">
            Ordered from most permissions to fewest. Admins with identical permissions share a single link.
          </p>

          <div className="flex flex-col gap-3">
            {orderedAdminLinks.map((inv) => (
              <div key={inv.invitationId} className="pending-invite-card">
                <div className="flex-between align-center flex-wrap gap-2 mb-2">
                  <strong className="text-sm text-dark">{inv.displayNames}</strong>
                  <span className="badge-coadmin-pill">
                    {inv.permCount} {inv.permCount === 1 ? 'Permission' : 'Permissions'}
                  </span>
                </div>

                <div className="perm-pills-wrap mb-2">
                  {ACTIVITY_PERMISSION_LIST.filter((p) => inv.permissions?.[p.key] === true).map((p) => (
                    <span key={p.key} className="perm-status-pill on">
                      {p.shortLabel}: ON
                    </span>
                  ))}
                </div>

                {inv.inviteUrl ? (
                  <div className="share-input-group">
                    <input
                      type="text"
                      className="form-input share-url-input text-xs"
                      value={inv.inviteUrl}
                      readOnly
                      onClick={(e) => e.target.select()}
                    />
                    <button
                      type="button"
                      className={`btn btn-sm ${copiedAdminInvId === inv.invitationId ? 'btn-success' : 'btn-secondary'}`}
                      onClick={() => handleCopyAdminLink(inv.invitationId, inv.inviteUrl)}
                    >
                      {copiedAdminInvId === inv.invitationId ? '✓ Copied!' : 'Copy'}
                    </button>
                  </div>
                ) : (
                  <p className="text-xs text-muted m-0">
                    Link is not cached in this browser session.
                  </p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="wizard-actions-bar flex-center mt-6">
        <button type="button" className="btn btn-primary btn-lg" onClick={onClose}>
          Return to Dashboard
        </button>
      </div>
    </div>
  );
}
