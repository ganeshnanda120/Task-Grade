import { useState, useEffect, useRef, useMemo } from 'react';
import { signOut } from 'firebase/auth';
import { auth } from '../firebase';
import { useRouter, matchRoute } from '../router';
import { getTimeBasedGreeting } from '../utils/greetingUtils';
import ProfileModal from '../components/Profile/ProfileModal';
import CreateActivityWizard from '../components/Admin/CreateActivityWizard';
import AdminHome from '../components/Admin/AdminHome';
import Step5FinalizeShare from '../components/Admin/Step5FinalizeShare';
import ActivityAccessDenied from '../components/Admin/ActivityAccessDenied';
import StudentSubmissionResult from '../components/Student/StudentSubmissionResult';
import { getActivityById, subscribeActivityById } from '../services/activityService';
import {
  ACTIVITY_PERMISSIONS,
  getActivityPermissionsForUser,
  hasActivityPermission,
  isActivityOwner,
  isAuthorizedActivityAdmin
} from '../services/activityPermissionService';
import { getStudentHistorySubmissions } from '../services/evaluationService';
import { getAdminActivities, subscribeAdminActivities } from '../services/adminService';
import { extractTimestamp, sortNewestFirst, formatHistoryDateTime } from '../utils/timeUtils';
import logoImg from '../assets/logo.png';

export default function Dashboard({ user, profileData, onProfileUpdated }) {
  const { currentPath, navigate, goBack } = useRouter();

  // Active section derived from URL path
  const activeSection = currentPath.startsWith('/admin') ? 'admin' : 'user';

  const [historyFilter, setHistoryFilter] = useState('all'); // 'all', 'user', 'admin'
  const [showDropdown, setShowDropdown] = useState(false);
  const [shareActivityData, setShareActivityData] = useState(null);

  // Derived router modal states
  const isProfileRoute = currentPath === '/profile' || currentPath === '/profile/edit';
  const modalMode = currentPath === '/profile/edit' ? 'edit' : (currentPath === '/profile' ? 'view' : null);
  const showCreateWizard = currentPath === '/admin/create';

  const submissionsMatch = matchRoute('/admin/submissions/:activityId', currentPath);
  const resultsMatch = matchRoute('/admin/results/:activityId', currentPath);
  const editMatch = matchRoute('/admin/edit/:activityId', currentPath);
  const adminsMatch = matchRoute('/admin/admins/:activityId', currentPath);
  const editingActivityId = editMatch?.activityId || null;
  const [editingActivity, setEditingActivity] = useState(null);
  const editingActivityRef = useRef(null);

  useEffect(() => {
    editingActivityRef.current = editingActivity;
  }, [editingActivity]);

  // Fetch & subscribe in real time to activity payload if navigated directly to /admin/edit/:activityId
  useEffect(() => {
    let isMounted = true;
    let unsubscribe = () => {};

    if (editingActivityId) {
      const currentCached = editingActivityRef.current;
      if (!currentCached || currentCached.activityId !== editingActivityId) {
        getActivityById(editingActivityId)
          .then((act) => {
            if (isMounted) {
              if (act) {
                setEditingActivity(act);
              } else {
                navigate('/admin');
              }
            }
          });
      }

      unsubscribe = subscribeActivityById(editingActivityId, (freshAct) => {
        if (isMounted && freshAct) {
          setEditingActivity(freshAct);
        }
      });
    }

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [editingActivityId, navigate]);

  const loadingEditActivity = Boolean(editingActivityId && (!editingActivity || editingActivity.activityId !== editingActivityId));
  const showEditWizard = Boolean(editingActivityId && editingActivity && editingActivity.activityId === editingActivityId);
  const editPermsInfo = editingActivity
    ? getActivityPermissionsForUser(editingActivity, user?.uid)
    : null;
  const canOpenEditWizard = Boolean(
    editPermsInfo?.isAuthorized &&
      (editPermsInfo.isOwner ||
        editPermsInfo.permissions.questionGeneration ||
        editPermsInfo.permissions.participantFormGeneration ||
        editPermsInfo.permissions.edit)
  );

  // User Dashboard: Paste Exam URL state
  const [examUrl, setExamUrl] = useState('');
  const [joining, setJoining] = useState(false);
  const [urlError, setUrlError] = useState('');
  const [joinedActivity, setJoinedActivity] = useState(null);

  const dropdownRef = useRef(null);

  // Time-based welcome & quote calculations
  const displayName = profileData?.fullName || user?.displayName || user?.email?.split('@')[0] || 'User';
  const { greeting, quote } = getTimeBasedGreeting(displayName);

  const profilePicUrl = profileData?.photoURL || profileData?.profileImageUrl || user?.photoURL || '';

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target)) {
        setShowDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleLogout = async () => {
    try {
      setShowDropdown(false);
      await signOut(auth);
      navigate('/login');
    } catch (error) {
      console.error("Error signing out:", error);
    }
  };

  const getInitials = (name) => {
    if (!name) return 'Q';
    const parts = name.trim().split(' ').filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[1][0]).toUpperCase();
    }
    return parts[0] ? parts[0].slice(0, 2).toUpperCase() : 'Q';
  };

  // Admin Invite URL extraction helper
  const extractAdminInviteParams = (urlInput) => {
    if (!urlInput || !urlInput.trim()) return null;
    const trimmed = urlInput.trim();
    const match = trimmed.match(/\/invite\/admin\/([^/?#]+)(?:\?([^#]*))?/i);
    if (!match || !match[1]) return null;
    const invActivityId = decodeURIComponent(match[1]);
    const params = new URLSearchParams(match[2] || '');
    const token = params.get('token') || '';
    return { activityId: invActivityId, token };
  };

  // URL extraction helper
  const extractExamId = (urlInput) => {
    if (!urlInput || !urlInput.trim()) return '';
    const trimmed = urlInput.trim();
    const match = trimmed.match(/(?:exam|activity)\/([a-zA-Z0-9_-]+)/i);
    if (match && match[1]) {
      return match[1];
    }
    return trimmed.split('/').pop().split('?')[0];
  };

  // Clipboard Paste handler
  const handlePasteFromClipboard = async () => {
    setUrlError('');
    setJoinedActivity(null);
    try {
      if (navigator.clipboard && navigator.clipboard.readText) {
        const text = await navigator.clipboard.readText();
        if (text) {
          setExamUrl(text.trim());
        }
      }
    } catch (err) {
      console.warn("Clipboard read error:", err);
    }
  };

  // Join Exam handler
  const handleJoinExam = async (e) => {
    if (e) e.preventDefault();
    setUrlError('');
    setJoinedActivity(null);

    const inviteParams = extractAdminInviteParams(examUrl);
    if (inviteParams?.activityId) {
      setJoining(true);
      try {
        const activity = await getActivityById(inviteParams.activityId).catch(() => null);
        if (activity) {
          const permsInfo = getActivityPermissionsForUser(activity, user?.uid);
          if (permsInfo.isAuthorized) {
            const perms = permsInfo.permissions || {};
            if (permsInfo.isOwner || perms.questionGeneration || perms.participantFormGeneration || perms.edit) {
              navigate(`/admin/edit/${inviteParams.activityId}`);
            } else if (perms.evaluation) {
              navigate(`/admin/submissions/${inviteParams.activityId}`);
            } else {
              navigate('/admin');
            }
            return;
          }
        }
        const queryStr = inviteParams.token ? `?token=${encodeURIComponent(inviteParams.token)}` : '';
        navigate(`/invite/admin/${encodeURIComponent(inviteParams.activityId)}${queryStr}`);
        return;
      } finally {
        setJoining(false);
      }
    }

    const rawId = extractExamId(examUrl);
    if (!rawId) {
      setUrlError("Please enter or paste a valid Exam / Assignment URL.");
      return;
    }

    setJoining(true);
    try {
      const activity = await getActivityById(rawId);
      if (activity && (activity.status === 'published' || activity.title)) {
        setJoinedActivity(activity);
      } else {
        setUrlError("Invalid or expired exam link.");
      }
    } catch (err) {
      console.error("Join exam error:", err);
      setUrlError("Invalid or expired exam link.");
    } finally {
      setJoining(false);
    }
  };

  const handleAdminOptionSelect = (option) => {
    if (option === 'CREATE') {
      navigate('/admin/create');
    }
  };

  // Participant submissions & admin activities history arranged time-wise
  const [userSubmissions, setUserSubmissions] = useState([]);
  const [adminActivities, setAdminActivities] = useState([]);
  const [selectedResultSub, setSelectedResultSub] = useState(null);

  useEffect(() => {
    let active = true;
    let unsubscribeAdmin = () => {};

    if (user?.uid) {
      getStudentHistorySubmissions(user.uid).then((list) => {
        if (active) setUserSubmissions(list || []);
      });

      getAdminActivities(user.uid).then((acts) => {
        if (active) setAdminActivities(acts || []);
      });

      unsubscribeAdmin = subscribeAdminActivities(user.uid, (acts) => {
        if (active) setAdminActivities(acts || []);
      });
    }

    return () => {
      active = false;
      unsubscribeAdmin();
    };
  }, [user]);

  // History entries list arranged time-wise (newest activity on top)
  const historyData = useMemo(() => {
    const userItems = userSubmissions.map((sub) => {
      const isPublished = sub.isPublished === true || sub.publicationStatus === 'published';
      const ts = extractTimestamp(sub);
      return {
        id: sub.submissionId || `sub_${ts}`,
        title: sub.activityTitle || sub.activity?.title || 'Activity',
        purpose: sub.activity?.purpose || 'Exam',
        date: formatHistoryDateTime(ts),
        timestamp: ts,
        type: 'user',
        status: isPublished
          ? `Results Published: ${sub.score} / ${sub.totalMarks || 100} (${sub.percentage}%)`
          : 'In Evaluation / Submitted',
        isPublished,
        submission: sub
      };
    });

    const adminItems = adminActivities.map((act) => {
      const ts = extractTimestamp(act);
      const isPublished = act.status === 'published' || act.computedStatus === 'Active';
      return {
        id: act.activityId || `act_${ts}`,
        title: act.title || 'Activity',
        purpose: act.purpose || 'Exam',
        date: formatHistoryDateTime(ts),
        timestamp: ts,
        type: 'admin',
        status: act.computedStatus || (isPublished ? 'Active' : (act.status || 'Draft')),
        isPublished: false,
        activity: act
      };
    });

    // Combine and sort time-wise with newest activity at top
    return sortNewestFirst([...userItems, ...adminItems]);
  }, [userSubmissions, adminActivities]);

  const filteredHistory = useMemo(() => {
    return historyData.filter((item) => {
      if (historyFilter === 'all') return true;
      return item.type === historyFilter;
    });
  }, [historyData, historyFilter]);

  return (
    <div className="dashboard-layout">
      {/* DASHBOARD HEADER */}
      <header className="dashboard-header">
        <div className="dashboard-header-inner">
          {/* Left Side: Brand Logo + Greeting with space */}
          <div className="header-left-group">
            <div className="header-brand-box" title="Task Grade">
              <img src={logoImg} alt="Task Grade" className="navbar-logo-img" />
            </div>

            <div className="header-greeting-box">
              <h2 className="header-user-name">{greeting}</h2>
              <div className="header-welcome-line">
                <span className="welcome-greeting">Welcome back!</span>
                <span className="greeting-divider">•</span>
                <span className="welcome-quote">"{quote}"</span>
              </div>
            </div>
          </div>

          {/* User Profile Avatar & Dropdown (Far Right) */}
          <div className="header-right">
            <div className="user-profile-menu" ref={dropdownRef}>
              <button
                className="avatar-btn"
                onClick={() => setShowDropdown(!showDropdown)}
                aria-label="User menu"
                aria-expanded={showDropdown}
              >
                {profilePicUrl ? (
                  <img src={profilePicUrl} alt={displayName} className="user-avatar-img" />
                ) : (
                  <div className="user-avatar-badge">{getInitials(displayName)}</div>
                )}
              </button>

            {/* Profile Dropdown Menu */}
            {showDropdown && (
              <div className="profile-dropdown-menu">
                <div className="dropdown-user-header">
                  {profilePicUrl ? (
                    <img src={profilePicUrl} alt={displayName} className="dropdown-avatar-sm" />
                  ) : (
                    <div className="dropdown-avatar-fallback">{getInitials(displayName)}</div>
                  )}
                  <div className="dropdown-user-info">
                    <span className="dropdown-name">{displayName}</span>
                    <span className="dropdown-email">{user?.email}</span>
                  </div>
                </div>

                <div className="dropdown-divider"></div>

                <button
                  className="dropdown-item"
                  onClick={() => {
                    setShowDropdown(false);
                    navigate('/profile');
                  }}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                    <circle cx="12" cy="7" r="4"/>
                  </svg>
                  <span>View Profile</span>
                </button>

                <button
                  className="dropdown-item"
                  onClick={() => {
                    setShowDropdown(false);
                    navigate('/profile/edit');
                  }}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
                  </svg>
                  <span>Edit Profile</span>
                </button>

                <div className="dropdown-divider"></div>

                <button className="dropdown-item danger" onClick={handleLogout}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
                    <polyline points="16 17 21 12 16 7"/>
                    <line x1="21" y1="12" x2="9" y2="12"/>
                  </svg>
                  <span>Logout</span>
                </button>
              </div>
            )}
            </div>
          </div>
        </div>
      </header>

      {/* Main Dashboard Workspace */}
      <main className="dashboard-main dashboard-container">
        {/* Main Section Navigation Switcher Tabs */}
        <div className="section-tab-container mb-6">
          <div className="section-tabs">
            <button
              className={`section-tab-btn ${activeSection === 'user' ? 'active' : ''}`}
              onClick={() => navigate('/dashboard')}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                <circle cx="12" cy="7" r="4"/>
              </svg>
              <span>USER</span>
            </button>

            <button
              className={`section-tab-btn ${activeSection === 'admin' ? 'active' : ''}`}
              onClick={() => navigate('/admin')}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
              </svg>
              <span>ADMIN</span>
            </button>
          </div>
        </div>

        {/* 1. TWO LARGE CENTRAL CARDS / SELECTOR VIEW */}
        {activeSection === 'selector' && (
          <div className="main-selector-container fade-in">
            <div className="selector-grid">
              {/* USER Card */}
              <div className="selector-card primary-card">
                <div className="selector-card-icon icon-user">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
                    <circle cx="12" cy="7" r="4"/>
                  </svg>
                </div>
                <h2 className="selector-card-title">USER</h2>
                <p className="selector-card-desc">
                  Join and complete exams, assignments and other activities.
                </p>
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  onClick={() => navigate('/dashboard')}
                >
                  <span>Continue as User &rarr;</span>
                </button>
              </div>

              {/* ADMIN Card */}
              <div className="selector-card admin-card">
                <div className="selector-card-icon icon-admin">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
                  </svg>
                </div>
                <h2 className="selector-card-title">ADMIN</h2>
                <p className="selector-card-desc">
                  Create and manage exams, assignments and other activities.
                </p>
                <button
                  type="button"
                  className="btn btn-secondary btn-lg"
                  onClick={() => navigate('/admin')}
                >
                  <span>Continue as Admin &rarr;</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 2. USER DASHBOARD VIEW */}
        {activeSection === 'user' && (
          <div className="dashboard-section-view fade-in">
            {/* PASTE EXAM URL SECTION (Write ONLY Join here) */}
            <div className="join-exam-card">
              <div className="join-card-header">
                <div className="join-icon-box">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/>
                    <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>
                  </svg>
                </div>
                <div>
                  <h2 className="join-card-title">Join</h2>
                  <p className="join-card-desc">Enter or paste the link provided by your Admin to participate.</p>
                </div>
              </div>

              <form onSubmit={handleJoinExam} className="url-join-form">
                <div className="url-input-wrapper">
                  <input
                    type="text"
                    className="form-input large-url-input"
                    placeholder="Paste Exam / Assignment URL here..."
                    value={examUrl}
                    onChange={(e) => {
                      setUrlError('');
                      setExamUrl(e.target.value);
                    }}
                  />
                  <div className="url-btn-group">
                    <button
                      type="button"
                      className="btn btn-secondary btn-paste"
                      onClick={handlePasteFromClipboard}
                      title="Paste from clipboard"
                    >
                      Paste
                    </button>
                    <button
                      type="submit"
                      className="btn btn-primary btn-join"
                      disabled={joining || !examUrl.trim()}
                    >
                      {joining ? (
                        <div className="spinner-container">
                          <div className="spinner spinner-dark"></div>
                          <span>Checking...</span>
                        </div>
                      ) : (
                        <span>Join</span>
                      )}
                    </button>
                  </div>
                </div>
              </form>

              {/* Error State */}
              {urlError && (
                <div className="alert alert-error mt-4 fade-in" role="alert">
                  <svg className="alert-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="10"/>
                    <line x1="12" y1="8" x2="12" y2="12"/>
                    <line x1="12" y1="16" x2="12.01" y2="16"/>
                  </svg>
                  <span>{urlError}</span>
                </div>
              )}

              {/* Found Joined Activity Card Preview */}
              {joinedActivity && (
                <div className="found-activity-card fade-in mt-4">
                  <div className="found-activity-header">
                    <span className="type-tag-badge">{joinedActivity.purpose || 'Exam'}</span>
                    <h3 className="found-title">{joinedActivity.title}</h3>
                  </div>
                  {joinedActivity.institutionName && (
                    <p className="found-institution">Institution: {joinedActivity.institutionName}</p>
                  )}
                  <p className="found-admin">Admin: {joinedActivity.adminName}</p>

                  <div className="found-actions mt-4 pt-3 border-top">
                    <button
                      type="button"
                      className="btn btn-success btn-lg w-full"
                      onClick={() => {
                        navigate(`/activity/${joinedActivity.activityId}`);
                      }}
                    >
                      Start {joinedActivity.purpose || 'Activity'} &rarr;
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* HISTORY SECTION */}
            <div className="history-container mt-6">
              <div className="history-header">
                <div className="history-title-group">
                  <svg className="history-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <circle cx="12" cy="12" r="10"/>
                    <polyline points="12 6 12 12 16 14"/>
                  </svg>
                  <h2 className="history-title">History</h2>
                </div>

                {/* History Filter Tabs: ALL, AS USER, AS ADMIN */}
                <div className="filter-tabs">
                  <button
                    className={`filter-btn ${historyFilter === 'all' ? 'active' : ''}`}
                    onClick={() => setHistoryFilter('all')}
                  >
                    ALL
                  </button>
                  <button
                    className={`filter-btn ${historyFilter === 'user' ? 'active' : ''}`}
                    onClick={() => setHistoryFilter('user')}
                  >
                    AS USER
                  </button>
                  <button
                    className={`filter-btn ${historyFilter === 'admin' ? 'active' : ''}`}
                    onClick={() => setHistoryFilter('admin')}
                  >
                    AS ADMIN
                  </button>
                </div>
              </div>

              {/* History Content / Empty State */}
              {filteredHistory.length > 0 ? (
                <div className="history-list">
                  {filteredHistory.map((item) => (
                    <div
                      key={item.id}
                      className="history-item-card cursor-pointer"
                      onClick={() => {
                        if (item.submission) {
                          setSelectedResultSub(item.submission);
                        } else if (item.activity) {
                          if (hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION)) {
                            navigate(`/admin/submissions/${item.activity.activityId}`);
                          } else if (isAuthorizedActivityAdmin(item.activity, user?.uid)) {
                            navigate(`/admin/edit/${item.activity.activityId}`);
                          }
                        }
                      }}
                    >
                      <div className="history-item-main">
                        <span className={`type-badge ${item.type}`}>
                          {item.purpose || item.type.toUpperCase()}
                        </span>
                        <h4>{item.title}</h4>
                      </div>
                      <div className="history-item-meta">
                        <span>{item.date}</span>
                        <span className="history-role-tag">
                          {item.type === 'admin'
                            ? (isActivityOwner(item.activity, user?.uid) ? 'Created by you (Owner)' : 'Shared Admin')
                            : 'Participated as User'}
                        </span>
                        <span className={`history-status ${item.isPublished ? 'status-published font-bold text-primary' : ''}`}>
                          {item.status}
                        </span>
                        {item.isPublished && (
                          <span className="text-primary font-bold text-xs ml-2">
                            View Result &rarr;
                          </span>
                        )}
                        {item.type === 'admin' && (
                          <span className="text-primary font-bold text-xs ml-2">
                            {hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION)
                              ? 'View Submissions \u2192'
                              : 'Open Activity \u2192'}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="empty-state-card card-3d-layer-info">
                  <div className="empty-icon-box card-3d-layer-badge">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
                      <circle cx="12" cy="12" r="10"/>
                      <path d="M12 8v4l3 3"/>
                      <path d="M16.5 7.5L18 6"/>
                    </svg>
                  </div>
                  <h3 className="empty-title card-3d-layer-title">No activity history available yet.</h3>
                  <p className="empty-desc card-3d-layer-sub">
                    {historyFilter === 'all'
                      ? 'No activity history available yet.'
                      : historyFilter === 'user'
                      ? 'No exam participation history recorded for this account.'
                      : 'No admin creation history recorded for this account.'}
                  </p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 3. ADMIN DASHBOARD VIEW */}
        {activeSection === 'admin' && (
          <div className="dashboard-section-view fade-in">
            <AdminHome
              user={user}
              profileData={profileData}
              onSelectOption={handleAdminOptionSelect}
              onOpenCreate={() => navigate('/admin/create')}
              onEditActivity={(act) => {
                setEditingActivity(act);
                navigate(`/admin/edit/${act.activityId}`);
              }}
              onOpenShareLink={(act) => setShareActivityData(act)}
              onOpenSubmissions={(act) => navigate(`/admin/submissions/${act.activityId}`)}
              onOpenResults={(act) => navigate(`/admin/results/${act.activityId}`)}
              onOpenManageAdmins={(act) => navigate(`/admin/admins/${act.activityId}`)}
              onCloseModal={() => navigate('/admin')}
              initialSubmissionsActivityId={submissionsMatch?.activityId || (currentPath === '/admin/submissions' ? 'all' : null)}
              initialResultsActivityId={resultsMatch?.activityId || null}
              initialManageAdminsActivityId={adminsMatch?.activityId || null}
            />
          </div>
        )}
      </main>

      {/* Profile Modal for View / Edit */}
      {isProfileRoute && (
        <ProfileModal
          user={user}
          profileData={profileData}
          initialMode={modalMode || 'view'}
          onModeChange={(newMode) => {
            navigate(newMode === 'edit' ? '/profile/edit' : '/profile');
          }}
          onClose={() => {
            if (window.history.length > 1) {
              goBack();
            } else {
              navigate('/dashboard');
            }
          }}
          onProfileUpdated={(updated) => {
            if (onProfileUpdated) onProfileUpdated(updated);
          }}
          onLogout={handleLogout}
        />
      )}

      {/* Admin Activity Creation / Edit Wizard Modal */}
      {showCreateWizard && (
        <CreateActivityWizard
          key="create_new"
          user={user}
          profileData={profileData}
          initialActivity={null}
          onClose={() => {
            setEditingActivity(null);
            navigate('/admin');
          }}
        />
      )}

      {editingActivityId && loadingEditActivity && !editingActivity && (
        <div className="fullscreen-wizard-overlay fade-in">
          <div className="full-page-loader">
            <div className="spinner large"></div>
            <p>Loading activity permissions...</p>
          </div>
        </div>
      )}

      {showEditWizard && (
        canOpenEditWizard ? (
          <CreateActivityWizard
            key={`edit_${editingActivityId}`}
            user={user}
            profileData={profileData}
            initialActivity={editingActivity}
            onClose={() => {
              setEditingActivity(null);
              navigate('/admin');
            }}
          />
        ) : (
          <div className="fullscreen-wizard-overlay fade-in" style={{ overflowY: 'auto', padding: '40px 16px' }}>
            <ActivityAccessDenied
              title={editPermsInfo?.isAuthorized ? 'Workspace Section Restricted' : 'Activity Access Revoked or Unauthorized'}
              activityTitle={editingActivity?.title || editingActivityId}
              message={
                editPermsInfo?.isAuthorized
                  ? 'Your current permissions on this activity do not include Question Generation, Participant Form Generation, or Edit. If you hold Evaluation permission, open Submissions from the Admin dashboard.'
                  : 'You do not have administrative permissions for this activity. Your access may have been revoked by the activity owner.'
              }
              requiredPermission={
                editPermsInfo?.isAuthorized
                  ? 'questionGeneration / participantFormGeneration / edit'
                  : 'Activity Admin Membership'
              }
              onBackToAdmin={() => {
                setEditingActivity(null);
                navigate('/admin');
              }}
              onBackToDashboard={() => {
                setEditingActivity(null);
                navigate('/dashboard');
              }}
            />
          </div>
        )
      )}

      {/* Share / Open Modal */}
      {shareActivityData && (
        <div className="modal-backdrop" onClick={() => setShareActivityData(null)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <Step5FinalizeShare
              activityId={shareActivityData.activityId}
              shareUrl={shareActivityData.shareUrl}
              activityData={shareActivityData}
              onClose={() => setShareActivityData(null)}
            />
          </div>
        </div>
      )}

      {/* Student View Published Result Modal (Phase 7) */}
      {selectedResultSub && (
        <div className="modal-backdrop" onClick={() => setSelectedResultSub(null)}>
          <div
            className="modal-card extra-wide-modal p-0"
            style={{ maxHeight: '92vh', overflowY: 'auto' }}
            onClick={(e) => e.stopPropagation()}
          >
            <StudentSubmissionResult
              submission={selectedResultSub}
              activity={selectedResultSub.activity}
              onFinish={() => setSelectedResultSub(null)}
            />
          </div>
        </div>
      )}
    </div>
  );
}
