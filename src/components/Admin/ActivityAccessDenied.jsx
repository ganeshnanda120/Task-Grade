import logoImg from '../../assets/logo.png';

export default function ActivityAccessDenied({
  title = 'Access Restricted',
  message = 'You do not have the required activity permissions to view or modify this section.',
  activityTitle = '',
  requiredPermission = '',
  onBackToAdmin,
  onBackToDashboard
}) {
  return (
    <div className="activity-access-denied-card fade-in">
      <div className="access-denied-icon-circle">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="32" height="32">
          <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
          <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          <line x1="12" y1="15" x2="12" y2="17" />
        </svg>
      </div>

      <span className="access-denied-tag">403 • Unauthorized</span>
      <h2 className="access-denied-title">{title}</h2>
      {activityTitle && (
        <p className="text-xs font-bold text-primary mb-2">Activity: {activityTitle}</p>
      )}
      <p className="access-denied-message">{message}</p>

      {requiredPermission && (
        <div className="access-denied-perm-pill">
          Required Permission: <code>{requiredPermission}</code>
        </div>
      )}

      <div className="flex-center gap-3 mt-5 flex-wrap">
        {onBackToAdmin && (
          <button type="button" className="btn btn-primary btn-sm" onClick={onBackToAdmin}>
            &larr; Back to Admin Dashboard
          </button>
        )}
        {onBackToDashboard && (
          <button type="button" className="btn btn-secondary btn-sm" onClick={onBackToDashboard}>
            Return to Home
          </button>
        )}
      </div>

      <div className="mt-4 flex-center opacity-60">
        <img src={logoImg} alt="Task Grade" style={{ height: '20px', width: 'auto' }} />
      </div>
    </div>
  );
}
