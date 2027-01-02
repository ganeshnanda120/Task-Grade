import { useState, useEffect, useRef, useMemo, lazy, Suspense } from 'react';
import { signOut } from 'firebase/auth';
import { auth } from '../firebase';
import { useRouter, matchRoute } from '../router';
import { getTimeBasedGreeting } from '../utils/greetingUtils';
import ActivityAccessDenied from '../components/Admin/ActivityAccessDenied';
import ClickableTruncatedText from '../components/Common/ClickableTruncatedText';

const ProfileModal = lazy(() => import('../components/Profile/ProfileModal'));
const CreateActivityWizard = lazy(() => import('../components/Admin/CreateActivityWizard'));
const AdminHome = lazy(() => import('../components/Admin/AdminHome'));
const Step5FinalizeShare = lazy(() => import('../components/Admin/Step5FinalizeShare'));
const StudentSubmissionResult = lazy(() => import('../components/Student/StudentSubmissionResult'));
import { getActivityById, subscribeActivityById } from '../services/activityService';
import { getActivityTypeDisplayLabel } from '../utils/activityTypeUtils';
import {
  ACTIVITY_PERMISSIONS,
  getActivityPermissionsForUser,
  hasActivityPermission,
  isAuthorizedActivityAdmin
} from '../services/activityPermissionService';
import { getStudentHistorySubmissions } from '../services/evaluationService';
import { getAdminActivities, subscribeAdminActivities } from '../services/adminService';
import { extractTimestamp, sortNewestFirst, formatHistoryDateTime } from '../utils/timeUtils';
import {
  normalizeActivityQuestions,
  getQuestionUploadedFiles,
  getQuestionDescriptionText
} from '../utils/questionUtils';
import logoImg from '../assets/logo.png';

export default function Dashboard({ user, profileData, onProfileUpdated }) {
  const { currentPath, navigate, goBack } = useRouter();

  // Active section derived from URL path
  const activeSection = currentPath.startsWith('/admin') ? 'admin' : 'user';

  const [historyFilter, setHistoryFilter] = useState('all'); // 'all', 'user', 'admin'
  const [openHistoryMenuId, setOpenHistoryMenuId] = useState(null);
  const [openHistoryMenuUp, setOpenHistoryMenuUp] = useState(false);
  const [selectedAnswersSub, setSelectedAnswersSub] = useState(null);
  const [deletedAnswerNotice, setDeletedAnswerNotice] = useState(null);
  const [hiddenHistoryVersion, setHiddenHistoryVersion] = useState(0);

  const hiddenHistoryMap = useMemo(() => {
    void hiddenHistoryVersion;
    if (!user?.uid) return {};
    try {
      const raw = localStorage.getItem(`taskgrade_hidden_history_${user.uid}`);
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  }, [user?.uid, hiddenHistoryVersion]);

  useEffect(() => {
    if (!openHistoryMenuId) return () => {};
    const closeMenu = (e) => {
      if (e.target?.closest?.('.three-dots-menu-wrap')) return;
      setOpenHistoryMenuId(null);
    };
    document.addEventListener('click', closeMenu, true);
    return () => document.removeEventListener('click', closeMenu, true);
  }, [openHistoryMenuId]);

  const handleDeleteHistoryItem = (item) => {
    if (!user?.uid || !item?.id) return;
    const nextMap = {
      ...hiddenHistoryMap,
      [item.id]: {
        deletedAt: Date.now(),
        wasPublished: Boolean(item.isPublished)
      }
    };
    try {
      localStorage.setItem(`taskgrade_hidden_history_${user.uid}`, JSON.stringify(nextMap));
    } catch {
      // Ignore storage quota error
    }
    setHiddenHistoryVersion((v) => v + 1);
    setOpenHistoryMenuId(null);
  };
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

  const userUid = user?.uid;
  const rawProfilePicUrl = profileData?.photoURL || profileData?.profileImageUrl || user?.photoURL || '';
  const profilePicUrl = useMemo(() => {
    if (rawProfilePicUrl) {
      return rawProfilePicUrl;
    }
    if (userUid) {
      try {
        return localStorage.getItem(`taskgrade_avatar_${userUid}`) || '';
      } catch {
        return '';
      }
    }
    return '';
  }, [rawProfilePicUrl, userUid]);

  useEffect(() => {
    if (rawProfilePicUrl && userUid) {
      try {
        localStorage.setItem(`taskgrade_avatar_${userUid}`, rawProfilePicUrl);
      } catch {
        // Ignore
      }
    }
  }, [rawProfilePicUrl, userUid]);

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

  // Shared Answer Sheet URL extraction helper (/shared-papers/:token or /shared-paper/:token)
  const extractSharedPaperRoute = (urlInput) => {
    if (!urlInput || !urlInput.trim()) return null;
    const trimmed = urlInput.trim();
    const commonMatch = trimmed.match(/\/shared-papers\/([^/?#]+)/i);
    if (commonMatch && commonMatch[1]) {
      return `/shared-papers/${encodeURIComponent(decodeURIComponent(commonMatch[1]))}`;
    }
    const individualMatch = trimmed.match(/\/shared-paper\/([^/?#]+)/i);
    if (individualMatch && individualMatch[1]) {
      return `/shared-paper/${encodeURIComponent(decodeURIComponent(individualMatch[1]))}`;
    }
    return null;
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

    const sharedRoute = extractSharedPaperRoute(examUrl);
    if (sharedRoute) {
      navigate(sharedRoute);
      return;
    }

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
            } else if (perms.preview) {
              navigate(`/activity/${inviteParams.activityId}?preview=1`);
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
        purpose: getActivityTypeDisplayLabel(sub.activity),
        date: formatHistoryDateTime(ts),
        timestamp: ts,
        type: 'user',
        status: isPublished
          ? `Results Published: ${sub.score} / ${sub.totalMarks || 100} (${sub.percentage}%)`
          : 'In Evaluation / Submitted',
        isPublished,
        isDeletedByAdmin: sub.deletedByAdmin === true && !isPublished,
        submission: sub
      };
    });

    const adminItems = adminActivities.map((act) => {
      const ts = extractTimestamp(act);
      const isPublished = act.status === 'published' || act.computedStatus === 'Active';
      return {
        id: act.activityId || `act_${ts}`,
        title: act.title || 'Activity',
        purpose: getActivityTypeDisplayLabel(act),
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
      const hiddenEntry = hiddenHistoryMap[item.id];
      if (hiddenEntry) {
        // Re-show if user deleted before admin published, and admin has now published the result
        const reShowAfterPublish = item.type === 'user' && item.isPublished && !hiddenEntry.wasPublished;
        if (!reShowAfterPublish) return false;
      }
      if (historyFilter === 'all') return true;
      return item.type === historyFilter;
    });
  }, [historyData, historyFilter, hiddenHistoryMap]);

  return (
    <div className="dashboard-layout">
      <Suspense fallback={<div className="loading-center py-8"><div className="spinner"></div></div>}>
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
                  <img
                    src={profilePicUrl}
                    alt={displayName}
                    className="user-avatar-img"
                    referrerPolicy="no-referrer"
                    fetchPriority="high"
                    decoding="async"
                  />
                ) : (
                  <div className="user-avatar-badge">{getInitials(displayName)}</div>
                )}
              </button>

            {/* Profile Dropdown Menu */}
            {showDropdown && (
              <div className="profile-dropdown-menu">
                <div className="dropdown-user-header">
                  {profilePicUrl ? (
                    <img
                      src={profilePicUrl}
                      alt={displayName}
                      className="dropdown-avatar-sm"
                      referrerPolicy="no-referrer"
                      decoding="async"
                    />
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
                    placeholder="Enter the URL here"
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
                    <span className="type-tag-badge">{getActivityTypeDisplayLabel(joinedActivity)}</span>
                    <ClickableTruncatedText
                      as="h3"
                      className="found-title"
                      label="Title"
                      text={joinedActivity.title}
                    />
                  </div>
                  {joinedActivity.institutionName && (
                    <p className="found-institution">
                      <ClickableTruncatedText
                        as="span"
                        label="Institution"
                        prefix="Institution: "
                        text={joinedActivity.institutionName}
                      />
                    </p>
                  )}
                  <p className="found-admin">
                    <ClickableTruncatedText
                      as="span"
                      label="Admin Name"
                      prefix="Admin: "
                      text={joinedActivity.adminName}
                    />
                  </p>

                  <div className="found-actions mt-4 pt-3 border-top">
                    <button
                      type="button"
                      className="btn btn-primary btn-lg w-full found-start-btn"
                      onClick={() => {
                        navigate(`/activity/${joinedActivity.activityId}`);
                      }}
                    >
                      Start {getActivityTypeDisplayLabel(joinedActivity)} &rarr;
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
                  {filteredHistory.map((item) => {
                    const handleHistoryItemClick = () => {
                      if (item.submission) {
                        if (item.isDeletedByAdmin) {
                          setDeletedAnswerNotice(item);
                        } else if (item.isPublished) {
                          setSelectedResultSub(item.submission);
                        } else {
                          setSelectedAnswersSub(item.submission);
                        }
                      } else if (item.activity) {
                        if (hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION)) {
                          navigate(`/admin/submissions/${item.activity.activityId}`);
                        } else if (isAuthorizedActivityAdmin(item.activity, user?.uid)) {
                          if (
                            hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.PREVIEW) &&
                            !hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.EDIT) &&
                            !hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.QUESTION_GENERATION) &&
                            !hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.PARTICIPANT_FORM_GENERATION)
                          ) {
                            navigate(`/activity/${item.activity.activityId}?preview=1`);
                          } else {
                            navigate(`/admin/edit/${item.activity.activityId}`);
                          }
                        }
                      }
                    };

                    const isMenuOpen = openHistoryMenuId === item.id;

                    return (
                      <div
                        key={item.id}
                        className="history-item-card cursor-pointer"
                        onClick={handleHistoryItemClick}
                      >
                        <div className="history-item-main">
                          <span className={`type-badge ${item.type}`}>
                            {item.purpose || item.type.toUpperCase()}
                          </span>
                          <ClickableTruncatedText
                            as="h4"
                            label="Title"
                            text={item.title}
                          />
                          {item.isDeletedByAdmin && (
                            <span
                              className="history-deleted-warning"
                              title="Your answer was deleted by the admin"
                              aria-label="Your answer was deleted by the admin"
                            >
                              ⚠️
                            </span>
                          )}
                        </div>

                        <div className="history-item-meta history-minimal-meta">
                          <span className="history-date-text">{item.date}</span>

                          <div
                            className="three-dots-menu-wrap"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              className="btn-three-dots"
                              aria-label="History actions"
                              title="Actions"
                              onClick={(e) => {
                                if (openHistoryMenuId === item.id) {
                                  setOpenHistoryMenuId(null);
                                } else {
                                  const rect = e.currentTarget.getBoundingClientRect();
                                  setOpenHistoryMenuUp(window.innerHeight - rect.bottom < 220);
                                  setOpenHistoryMenuId(item.id);
                                }
                              }}
                            >
                              ⋮
                            </button>

                            {isMenuOpen && (
                              <div className={`three-dots-dropdown ${openHistoryMenuUp ? 'open-up' : ''}`}>
                                {item.submission && !item.isDeletedByAdmin && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenHistoryMenuId(null);
                                      setSelectedAnswersSub(item.submission);
                                    }}
                                  >
                                    View Submitted Answers
                                  </button>
                                )}

                                {item.isDeletedByAdmin && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenHistoryMenuId(null);
                                      setDeletedAnswerNotice(item);
                                    }}
                                  >
                                    ⚠️ View Status
                                  </button>
                                )}

                                {item.submission && item.isPublished && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenHistoryMenuId(null);
                                      setSelectedResultSub(item.submission);
                                    }}
                                  >
                                    View Results
                                  </button>
                                )}

                                {item.type === 'admin' && item.activity && (
                                  <button
                                    type="button"
                                    className="three-dots-item"
                                    onClick={() => {
                                      setOpenHistoryMenuId(null);
                                      handleHistoryItemClick();
                                    }}
                                  >
                                    {hasActivityPermission(item.activity, user?.uid, ACTIVITY_PERMISSIONS.EVALUATION)
                                      ? 'View Submissions'
                                      : 'Open Activity'}
                                  </button>
                                )}

                                <button
                                  type="button"
                                  className="three-dots-item danger"
                                  onClick={() => handleDeleteHistoryItem(item)}
                                >
                                  Delete
                                </button>
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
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
          onReturnToDashboard={() => {
            setEditingActivity(null);
            navigate('/dashboard');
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
            onReturnToDashboard={() => {
              setEditingActivity(null);
              navigate('/dashboard');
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

      {/* Deleted Answer Notice Modal */}
      {deletedAnswerNotice && (
        <div className="modal-backdrop" onClick={() => setDeletedAnswerNotice(null)}>
          <div className="modal-card small-modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header-bar flex-between">
              <h3 className="modal-title-text m-0">⚠️ Answer Deleted</h3>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setDeletedAnswerNotice(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="modal-body-content py-4">
              <p className="text-sm text-dark m-0">
                Your answer for <strong>{deletedAnswerNotice.title}</strong> was deleted by the admin.
              </p>
            </div>
            <div className="modal-footer-bar flex-end pt-3 border-top">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setDeletedAnswerNotice(null)}
              >
                OK
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Student View Submitted Answers Modal */}
      {selectedAnswersSub && (() => {
        const normAns = normalizeActivityQuestions(selectedAnswersSub.activity);
        let ansQuestions = normAns.allQuestions;
        if (selectedAnswersSub.selectedSectionId && normAns.isSectionBased && Array.isArray(normAns.sections)) {
          const sec = normAns.sections.find((s) => String(s.id) === String(selectedAnswersSub.selectedSectionId));
          if (sec) {
            const secQs = [];
            (sec.parts || []).forEach((p) => (p.questions || []).forEach((q) => { if (q) secQs.push(q); }));
            if (secQs.length > 0) ansQuestions = secQs;
          }
        }
        return (
          <div className="modal-backdrop" onClick={() => setSelectedAnswersSub(null)}>
            <div
              className="modal-card student-result-modal-card"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-header-bar flex-between" style={{ padding: '18px 24px', borderBottom: '1px solid #e2e8f0', flexShrink: 0 }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h3 className="modal-title-text m-0">Submitted Answers</h3>
                  <ClickableTruncatedText
                    as="p"
                    className="modal-subtext m-0"
                    label="Title"
                    text={selectedAnswersSub.activityTitle || selectedAnswersSub.activity?.title || 'Activity'}
                  />
                </div>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={() => setSelectedAnswersSub(null)}
                  aria-label="Close"
                >
                  ×
                </button>
              </div>

              <div className="modal-body-content" style={{ padding: '20px 24px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
                {ansQuestions.length === 0 ? (
                  <p className="text-sm text-muted">No questions found for this submission.</p>
                ) : (
                  ansQuestions.map((q, qIdx) => {
                    const ansVal = selectedAnswersSub.answers?.[q.id] ?? selectedAnswersSub.answers?.[`${q.id}_files`];
                    const files = getQuestionUploadedFiles(q.id, selectedAnswersSub.answers);
                    const notes = getQuestionDescriptionText(q.id, selectedAnswersSub.answers);
                    const formatOpt = (idx) => {
                      const numIdx = Number(idx);
                      const opt = q.options?.[numIdx];
                      if (opt && typeof opt === 'object') return opt.text ?? opt.label ?? `Option ${numIdx + 1}`;
                      return opt !== undefined && opt !== null && opt !== '' ? opt : `Option ${numIdx + 1}`;
                    };
                    const hasMcq = ansVal !== undefined && ansVal !== null && ansVal !== '' && (!Array.isArray(ansVal) || ansVal.length > 0);
                    return (
                      <div key={q.id || qIdx} className="student-q-review-card bg-slate-50 border">
                        <div className="flex-between align-center mb-2">
                          <div className="flex-align-center gap-2">
                            <span className="font-bold text-sm text-slate-900">Q{qIdx + 1}.</span>
                            <span className={`q-type-badge ${q.type}`}>{q.type.toUpperCase()}</span>
                          </div>
                        </div>
                        <p className="text-xs text-slate-700 mb-2 font-medium">
                          {q.questionText || q.paperFileName || 'Question'}
                        </p>
                        <div className="student-submitted-pill p-2.5 bg-white border rounded-lg text-xs">
                          <span className="text-muted font-semibold block mb-1">Your Submitted Answer:</span>
                          {q.type === 'mcq' ? (
                            <strong>
                              {hasMcq
                                ? (Array.isArray(ansVal) ? ansVal.map(formatOpt).join(', ') : formatOpt(ansVal))
                                : 'No answer selected'}
                            </strong>
                          ) : q.type === 'upload' ? (
                            <div>
                              {files.length > 0 ? (
                                <div className="flex flex-col gap-1">
                                  {files.map((f, fIdx) => (
                                    <span key={f.id || fIdx} className="font-bold text-slate-800">
                                      📁 {f.name || `Uploaded File ${fIdx + 1}`}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="text-muted italic">No file attached.</span>
                              )}
                              {notes && <p className="mt-1 text-slate-700 whitespace-pre-wrap">{notes}</p>}
                            </div>
                          ) : (
                            <p className="whitespace-pre-wrap m-0 text-slate-800">
                              {ansVal || 'No response submitted.'}
                            </p>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {/* Student View Published Result Modal (Phase 7) */}
      {selectedResultSub && (
        <div className="modal-backdrop" onClick={() => setSelectedResultSub(null)}>
          <div
            className="modal-card student-result-modal-card"
            onClick={(e) => e.stopPropagation()}
          >
            <StudentSubmissionResult
              submission={selectedResultSub}
              activity={selectedResultSub.activity}
              isModal={true}
              onFinish={() => setSelectedResultSub(null)}
            />
          </div>
        </div>
      )}
      </Suspense>
    </div>
  );
}
