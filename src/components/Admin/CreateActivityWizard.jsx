import { useState, useEffect, useRef, useMemo } from 'react';
import Step2BasicInfo from './Step2BasicInfo';
import Step3QuestionsSetup from './Step3QuestionsSetup';
import Step4ParticipantForm from './Step4ParticipantForm';
import Step5FinalizeShare from './Step5FinalizeShare';
import ActivityAccessDenied from './ActivityAccessDenied';
import ManageAdminsModal from './ManageAdminsModal';
import {
  generateActivityId,
  saveActivityDraft,
  publishActivity,
  updateExistingActivity,
  subscribeActivityById,
  saveBasicInfoForActivity,
  saveQuestionsForActivity,
  saveParticipantFormForActivity
} from '../../services/activityService';
import {
  ACTIVITY_PERMISSION_LIST,
  getActivityPermissionsForUser,
  getAuthorizedWizardSteps
} from '../../services/activityPermissionService';
import { getValidParticipantFields, isParticipantFormValid } from '../../utils/participantFormUtils';
import logoImg from '../../assets/logo.png';

export default function CreateActivityWizard({
  user,
  profileData,
  onClose,
  initialActivity = null
}) {
  const isEditMode = Boolean(initialActivity);

  const [activityId] = useState(() => initialActivity?.activityId || generateActivityId());
  const [liveActivity, setLiveActivity] = useState(initialActivity);

  const initialStepAccess = getAuthorizedWizardSteps(initialActivity, user?.uid, isEditMode);
  const [currentStep, setCurrentStep] = useState(() => initialStepAccess.defaultStep);
  const [saving, setSaving] = useState(false);
  const [publishingError, setPublishingError] = useState('');
  const [stepNotice, setStepNotice] = useState('');
  const [showManageAdminsModal, setShowManageAdminsModal] = useState(false);

  const [publishedUrl, setPublishedUrl] = useState(() => {
    if (initialActivity?.shareUrl) return initialActivity.shareUrl;
    if (initialActivity?.activityId && typeof window !== 'undefined') {
      return `${window.location.origin}/activity/${initialActivity.activityId}`;
    }
    return '';
  });

  const submissionCount = initialActivity?.participantSubmissionsCount ?? (Array.isArray(initialActivity?.submissions) ? initialActivity.submissions.length : 0);
  const hasSubmissions = isEditMode && submissionCount > 0;

  // Main Activity Form Data State
  const [formData, setFormData] = useState(() => {
    if (initialActivity) {
      return {
        purpose: initialActivity.purpose || 'Exam',
        institutionName: initialActivity.institutionName || initialActivity.organization || '',
        ownerUid: initialActivity.ownerUid || initialActivity.adminUid || user.uid,
        ownerEmail: initialActivity.ownerEmail || '',
        ownerName: initialActivity.ownerName || initialActivity.adminName || 'Admin',
        adminUid: initialActivity.adminUid || user.uid,
        adminName: initialActivity.adminName || profileData?.fullName || user.displayName || user.email?.split('@')[0] || 'Admin',
        adminUids: Array.isArray(initialActivity.adminUids) ? initialActivity.adminUids : [],
        admins: Array.isArray(initialActivity.admins) ? initialActivity.admins : [],
        adminPermissions: initialActivity.adminPermissions || {},
        title: initialActivity.title || '',
        subject: initialActivity.subject || '',
        totalMarks: initialActivity.totalMarks ?? '',
        startTime: initialActivity.startTime || '',
        endTime: initialActivity.endTime || '',
        partMode: initialActivity.partMode || (Array.isArray(initialActivity.sections) && initialActivity.sections.length > 0 ? 'sections' : 'parts'),
        partNavigationMode: initialActivity.partNavigationMode || 'sequential',
        isMultiPart: initialActivity.isMultiPart ?? (Array.isArray(initialActivity.parts) && initialActivity.parts.length > 1),
        parts: (Array.isArray(initialActivity.parts) && initialActivity.parts.length > 0)
          ? initialActivity.parts
          : [
              {
                id: 'part_1',
                title: 'Part 1',
                partTotalMarks: '',
                individualStartTime: '',
                individualEndTime: '',
                questions: []
              }
            ],
        sections: Array.isArray(initialActivity.sections) ? initialActivity.sections : [],
        timeConfiguration: initialActivity.timeConfiguration || 'start_on_begin',
        duration: initialActivity.duration || { months: 0, hours: 1, minutes: 0, seconds: 0 },
        password: initialActivity.password || '',
        participantLimit: initialActivity.participantLimit ?? '',
        autoGradeMCQ: initialActivity.autoGradeMCQ ?? true,
        enableNegativeMarking: initialActivity.enableNegativeMarking ?? false,
        negativeMarkValue: initialActivity.negativeMarkValue ?? '0.25',
        showPercentageScore: initialActivity.showPercentageScore ?? true,
        participantForm: (Array.isArray(initialActivity.participantForm) && initialActivity.participantForm.length > 0)
          ? initialActivity.participantForm
          : [
              { id: 'field_name', label: 'Name', isOptional: false, required: true }
            ],
        createdAt: initialActivity.createdAt,
        shareUrl: initialActivity.shareUrl,
        status: initialActivity.status || 'published'
      };
    }

    const creatorName = profileData?.fullName || user.displayName || user.email?.split('@')[0] || 'Admin';
    return {
      purpose: 'Exam',
      institutionName: '',
      ownerUid: user.uid,
      ownerEmail: user.email || profileData?.email || '',
      ownerName: creatorName,
      adminUid: user.uid,
      adminName: creatorName,
      adminUids: [],
      admins: [],
      adminPermissions: {},
      title: '',
      subject: '',
      totalMarks: '',
      startTime: '',
      endTime: '',
      partMode: 'parts',
      partNavigationMode: 'sequential',
      isMultiPart: false,
      parts: [
        {
          id: 'part_1',
          title: 'Part 1',
          partTotalMarks: '',
          individualStartTime: '',
          individualEndTime: '',
          questions: []
        }
      ],
      sections: [],
      timeConfiguration: 'start_on_begin',
      duration: { months: 0, hours: 1, minutes: 0, seconds: 0 },
      password: '',
      participantLimit: '',
      autoGradeMCQ: true,
      enableNegativeMarking: false,
      negativeMarkValue: '0.25',
      showPercentageScore: true,
      participantForm: [
        { id: 'field_name', label: 'Name', isOptional: false, required: true }
      ]
    };
  });

  const formDataRef = useRef(formData);
  const isSavingRef = useRef(false);

  useEffect(() => {
    formDataRef.current = formData;
  }, [formData]);

  // Real-time activity listener so multi-admin edits & permission changes take effect immediately
  useEffect(() => {
    if (!activityId) return () => {};
    const unsubscribe = subscribeActivityById(activityId, (remoteAct) => {
      if (!remoteAct) return;
      setLiveActivity(remoteAct);
      if (remoteAct.shareUrl) {
        setPublishedUrl(remoteAct.shareUrl);
      }

      setFormData((prev) => {
        const next = {
          ...prev,
          ownerUid: remoteAct.ownerUid || remoteAct.adminUid || prev.ownerUid,
          ownerEmail: remoteAct.ownerEmail || prev.ownerEmail,
          ownerName: remoteAct.ownerName || remoteAct.adminName || prev.ownerName,
          adminUid: remoteAct.adminUid || prev.adminUid,
          adminUids: Array.isArray(remoteAct.adminUids) ? remoteAct.adminUids : (prev.adminUids || []),
          admins: Array.isArray(remoteAct.admins) ? remoteAct.admins : (prev.admins || []),
          adminPermissions: remoteAct.adminPermissions || prev.adminPermissions || {},
          status: remoteAct.status || prev.status,
          shareUrl: remoteAct.shareUrl || prev.shareUrl
        };

        // Sync collaborative content updates from other admins when not mid-save
        if (!isSavingRef.current && remoteAct.lastModifiedByUid && remoteAct.lastModifiedByUid !== user?.uid) {
          if (Array.isArray(remoteAct.parts) && remoteAct.parts.length > 0) {
            next.parts = remoteAct.parts;
          }
          if (Array.isArray(remoteAct.sections)) {
            next.sections = remoteAct.sections;
          }
          if (Array.isArray(remoteAct.participantForm) && remoteAct.participantForm.length > 0) {
            next.participantForm = remoteAct.participantForm;
          }
          if (remoteAct.title !== undefined) next.title = remoteAct.title;
          if (remoteAct.subject !== undefined) next.subject = remoteAct.subject;
          if (remoteAct.totalMarks !== undefined) next.totalMarks = remoteAct.totalMarks;
          if (remoteAct.startTime !== undefined) next.startTime = remoteAct.startTime;
          if (remoteAct.endTime !== undefined) next.endTime = remoteAct.endTime;
          if (remoteAct.partMode !== undefined) next.partMode = remoteAct.partMode;
        }

        formDataRef.current = next;
        return next;
      });
    });

    return () => unsubscribe();
  }, [activityId, user?.uid]);

  // Effective permissions for current user on this activity
  const effectiveActivityForPerms = liveActivity || initialActivity || formData;
  const userPermsInfo = useMemo(() => {
    if (!isEditMode && !liveActivity) {
      return {
        isOwner: true,
        isAdditionalAdmin: false,
        isAuthorized: true,
        permissions: {
          questionGeneration: true,
          participantFormGeneration: true,
          evaluation: true,
          edit: true
        }
      };
    }
    return getActivityPermissionsForUser(effectiveActivityForPerms, user?.uid);
  }, [isEditMode, liveActivity, effectiveActivityForPerms, user?.uid]);

  const isOwner = userPermsInfo.isOwner;
  const permissions = userPermsInfo.permissions;
  const stepAccess = useMemo(
    () => getAuthorizedWizardSteps(effectiveActivityForPerms, user?.uid, isEditMode),
    [effectiveActivityForPerms, user?.uid, isEditMode]
  );

  // Track saved question & field IDs from authoritative Firestore snapshot for Edit=OFF protection
  const savedQuestionIds = useMemo(() => {
    const ids = new Set();
    const source = liveActivity || initialActivity;
    if (!source) return ids;
    (source.parts || []).forEach((p) => {
      (p?.questions || []).forEach((q) => {
        if (q?.id) ids.add(String(q.id));
      });
    });
    (source.sections || []).forEach((s) => {
      (s?.parts || []).forEach((p) => {
        (p?.questions || []).forEach((q) => {
          if (q?.id) ids.add(String(q.id));
        });
      });
    });
    return ids;
  }, [liveActivity, initialActivity]);

  const savedFieldIds = useMemo(() => {
    const ids = new Set();
    const source = liveActivity || initialActivity;
    if (!source) return ids;
    (source.participantForm || []).forEach((f) => {
      if (f?.id) ids.add(String(f.id));
    });
    return ids;
  }, [liveActivity, initialActivity]);

  const updateFormData = (updates) => {
    setFormData((prev) => {
      const next = { ...prev, ...updates };
      formDataRef.current = next;
      return next;
    });
  };

  // Sync state with browser history
  useEffect(() => {
    if (!window.history.state?.wizardOpen) {
      window.history.pushState({ wizardStep: currentStep, wizardOpen: true }, '', window.location.href);
    }

    const handlePopState = (event) => {
      const state = event.state;
      if (state && state.wizardOpen) {
        if (state.wizardStep) {
          setCurrentStep(state.wizardStep);
        }
      } else {
        onClose();
      }
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [onClose, currentStep]);

  const goToStep = (targetStep) => {
    if (targetStep === 1 && !stepAccess.step1Allowed) return;
    if (targetStep === 2 && !stepAccess.step2Allowed) return;
    if (targetStep === 3 && !stepAccess.step3Allowed) return;
    if (targetStep === 4 && !stepAccess.step4Allowed) return;
    setPublishingError('');
    setStepNotice('');
    window.history.pushState({ wizardStep: targetStep, wizardOpen: true }, '', window.location.href);
    setCurrentStep(targetStep);
  };

  // Step 1 (Basic Info) -> Next Authorized Step
  const handleStep1Next = async (customData) => {
    const payload = (customData && typeof customData === 'object' && !customData.nativeEvent) ? customData : formDataRef.current;
    setPublishingError('');
    setStepNotice('');

    // If Additional Admin WITHOUT Edit permission, Basic Info is view-only; just navigate to authorized step
    if (!isOwner && !permissions.edit) {
      if (stepAccess.step2Allowed) goToStep(2);
      else if (stepAccess.step3Allowed) goToStep(3);
      return;
    }

    setSaving(true);
    isSavingRef.current = true;
    try {
      if (isEditMode && liveActivity) {
        const saved = await saveBasicInfoForActivity(activityId, payload, user);
        setLiveActivity(saved);
      } else {
        const saved = await saveActivityDraft(activityId, payload, user);
        setLiveActivity(saved);
      }

      if (stepAccess.step2Allowed) {
        goToStep(2);
      } else if (stepAccess.step3Allowed) {
        goToStep(3);
      } else {
        setStepNotice('Basic Information changes saved successfully.');
      }
    } catch (err) {
      console.error("Save step 1 error:", err);
      setPublishingError(err.message || 'Failed to save Basic Information.');
    } finally {
      isSavingRef.current = false;
      setSaving(false);
    }
  };

  // Step 2 (Questions) -> Next Authorized Step or Save Questions
  const handleStep2Next = async (customData) => {
    const payload = (customData && typeof customData === 'object' && !customData.nativeEvent) ? customData : formDataRef.current;
    setPublishingError('');
    setStepNotice('');

    if (!isOwner && !permissions.questionGeneration) {
      setPublishingError('Unauthorized: Question Generation permission is required.');
      return;
    }

    setSaving(true);
    isSavingRef.current = true;
    try {
      if (isEditMode || liveActivity) {
        const saved = await saveQuestionsForActivity(activityId, {
          parts: payload.parts,
          sections: payload.sections,
          partMode: payload.partMode
        }, user);
        setLiveActivity(saved);
      } else {
        const saved = await saveActivityDraft(activityId, payload, user);
        setLiveActivity(saved);
      }

      if (isOwner || stepAccess.step3Allowed) {
        goToStep(3);
      } else {
        setStepNotice('Questions saved to the shared activity successfully!');
      }
    } catch (err) {
      console.error("Save questions step 2 error:", err);
      setPublishingError(err.message || 'Failed to save questions.');
    } finally {
      isSavingRef.current = false;
      setSaving(false);
    }
  };

  // Step 3 (Participant Form) -> Save / Publish
  const handleStep3Complete = async (customData) => {
    if (saving) return;
    setPublishingError('');
    setStepNotice('');

    const rawPayload = (customData && typeof customData === 'object' && !customData.nativeEvent) ? customData : formDataRef.current;

    const validFields = getValidParticipantFields(rawPayload?.participantForm);
    if (!isParticipantFormValid(validFields)) {
      return;
    }

    const payloadToPersist = {
      ...rawPayload,
      participantForm: validFields
    };

    setSaving(true);
    isSavingRef.current = true;
    try {
      if (!isOwner) {
        if (!permissions.participantFormGeneration) {
          throw new Error('Unauthorized: Participant Form Generation permission is required.');
        }
        const saved = await saveParticipantFormForActivity(activityId, validFields, user);
        setLiveActivity(saved);
        updateFormData({ participantForm: saved.participantForm || validFields });
        if (saved.status === 'published') {
          setPublishedUrl(saved.shareUrl || `${window.location.origin}/activity/${activityId}`);
          goToStep(4);
        } else {
          setStepNotice('Participant form saved to the shared activity successfully!');
        }
      } else {
        let finalPermanentUrl = publishedUrl;
        if (isEditMode) {
          const updatedPayload = await updateExistingActivity(activityId, payloadToPersist, user, profileData);
          setLiveActivity(updatedPayload);
          finalPermanentUrl = updatedPayload.shareUrl || publishedUrl;
          setPublishedUrl(finalPermanentUrl);
        } else {
          const publishedPayload = await publishActivity(activityId, payloadToPersist, user);
          setLiveActivity(publishedPayload);
          finalPermanentUrl = publishedPayload.shareUrl || `${window.location.origin}/activity/${activityId}`;
          setPublishedUrl(finalPermanentUrl);
        }

        updateFormData({ ...payloadToPersist, shareUrl: finalPermanentUrl });
        goToStep(4);
      }
    } catch (err) {
      console.error("Publish/Update activity error:", err);
      setPublishingError(err.message || 'Failed to save activity. Please try again.');
    } finally {
      isSavingRef.current = false;
      setSaving(false);
    }
  };

  const handleResetQuestionsAndGoToStep1 = () => {
    if (isEditMode || !isOwner) {
      if (currentStep > 1 && stepAccess.step1Allowed) {
        setCurrentStep(1);
      } else {
        onClose();
      }
      return;
    }

    const resetParts = (formData.parts || []).map((p) => ({
      ...p,
      questions: []
    }));
    const resetSections = (formData.sections || []).map((sec) => ({
      ...sec,
      parts: (sec.parts || []).map((p) => ({
        ...p,
        questions: []
      }))
    }));
    updateFormData({ parts: resetParts, sections: resetSections });

    if (currentStep > 1 && window.history.state?.wizardOpen) {
      window.history.go(-(currentStep - 1));
    } else {
      setCurrentStep(1);
    }
  };

  const handleHeaderBack = () => {
    if (!isOwner) {
      onClose();
      return;
    }
    if (window.history.state?.wizardOpen) {
      window.history.back();
    } else if (currentStep === 1) {
      onClose();
    } else {
      setCurrentStep((prev) => prev - 1);
    }
  };

  // If access was revoked while editing, block immediately
  if (isEditMode && !userPermsInfo.isAuthorized) {
    return (
      <div className="fullscreen-wizard-overlay fade-in" style={{ overflowY: 'auto', padding: '40px 16px' }}>
        <ActivityAccessDenied
          title="Activity Access Revoked"
          activityTitle={formData?.title || activityId}
          message="Your administrative access to this activity has been revoked by the Primary Admin / Owner."
          onBackToAdmin={onClose}
        />
      </div>
    );
  }

  return (
    <div className="fullscreen-wizard-overlay fade-in">
      <div className="fullscreen-wizard-container">
        {/* Wizard Top Header Bar */}
        <div className="fullscreen-wizard-header">
          <div className="wizard-header-left">
            <button
              type="button"
              className="btn-back-circular"
              onClick={handleHeaderBack}
              title={currentStep === 1 || !isOwner ? "Return to Admin Dashboard" : "Go to previous step"}
              aria-label="Back"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" width="20" height="20">
                <line x1="19" y1="12" x2="5" y2="12" />
                <polyline points="12 19 5 12 12 5" />
              </svg>
            </button>
          </div>

          <div className="wizard-header-right flex-align-center gap-3">
            {isOwner && (isEditMode || liveActivity) && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setShowManageAdminsModal(true)}
              >
                Manage Admins ({(formData.admins || []).length + 1})
              </button>
            )}

            <div className="brand-badge-sm">
              <img src={logoImg} alt="Task Grade" className="brand-logo-img" />
              <span className="wizard-header-title">
                {isEditMode ? `Edit Activity${formData.title ? `: ${formData.title}` : ''}` : 'Activity Creator'}
              </span>
            </div>
          </div>
        </div>

        {/* Additional Admin Active Permissions Banner */}
        {!isOwner && (
          <div className="collaborator-perms-banner">
            <div className="collab-banner-left">
              <span className="badge-coadmin-pill-sm">Additional Admin</span>
              <span className="text-xs font-semibold text-dark">
                Collaborating on shared activity (Owner: {formData.ownerName || formData.adminName})
              </span>
            </div>
            <div className="collab-banner-pills">
              {ACTIVITY_PERMISSION_LIST.map((p) => {
                const isOn = permissions[p.key] === true;
                return (
                  <span key={p.key} className={`perm-status-pill ${isOn ? 'on' : 'off'}`}>
                    {p.shortLabel}: {isOn ? 'ON' : 'OFF'}
                  </span>
                );
              })}
            </div>
          </div>
        )}

        {/* Notice banner if editing an activity with existing submissions */}
        {hasSubmissions && (
          <div
            className="alert alert-warning edit-submission-warning fade-in"
            style={{
              margin: '12px 24px 0',
              padding: '12px 16px',
              borderRadius: '8px',
              backgroundColor: '#fffbeb',
              border: '1px solid #fde68a',
              color: '#92400e',
              display: 'flex',
              alignItems: 'center',
              gap: '10px'
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="20" height="20" style={{ flexShrink: 0 }}>
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/>
              <line x1="12" y1="9" x2="12" y2="13"/>
              <line x1="12" y1="17" x2="12.01" y2="17"/>
            </svg>
            <div style={{ fontSize: '0.875rem' }}>
              <strong>Notice:</strong> This activity already has <strong>{submissionCount} participant submission{submissionCount === 1 ? '' : 's'}</strong>. Modifying questions, choices, or total marks may affect existing evaluation records.
            </div>
          </div>
        )}

        {/* Step Progress Bar */}
        <div className="wizard-progress-bar">
          <div className="wizard-progress-track">
            {[
              { num: 1, label: 'Basic Info', mobileLabel: 'Info', allowed: stepAccess.step1Allowed },
              { num: 2, label: 'Questions', mobileLabel: 'Questions', allowed: stepAccess.step2Allowed },
              { num: 3, label: 'Participant Form', mobileLabel: 'Form', allowed: stepAccess.step3Allowed },
              { num: 4, label: 'Share Link', mobileLabel: 'Share', allowed: stepAccess.step4Allowed }
            ].map((s, index, arr) => {
              const isActive = currentStep === s.num;
              const isDone = currentStep > s.num && s.allowed;
              const isClickable = isEditMode && s.allowed;
              return (
                <div key={s.num} className={`wizard-step-node ${isActive ? 'active' : ''} ${isDone ? 'done' : ''} ${!s.allowed ? 'locked' : ''}`}>
                  <button
                    type="button"
                    className={`step-badge-pill ${isClickable ? 'clickable' : ''}`}
                    onClick={() => isClickable && goToStep(s.num)}
                    disabled={!isClickable && !isActive}
                    title={!s.allowed ? 'Requires permission from Activity Owner' : s.label}
                  >
                    <span className="step-circle">
                      {!s.allowed ? '🔒' : isDone ? (
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" width="13" height="13">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        s.num
                      )}
                    </span>
                    <span className="step-text-desktop">{s.label}</span>
                    <span className="step-text-mobile">{s.mobileLabel}</span>
                  </button>
                  {index < arr.length - 1 && (
                    <div className={`step-connector ${isDone ? 'done' : ''}`} />
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Wizard Content Body */}
        <div className="wizard-body-content fullscreen-wizard-body">
          {stepNotice && (
            <div className="alert alert-success mb-4" style={{ maxWidth: '880px', margin: '0 auto 16px' }}>
              <span>{stepNotice}</span>
            </div>
          )}

          {publishingError && currentStep !== 3 && (
            <div className="alert alert-error mb-4" style={{ maxWidth: '880px', margin: '0 auto 16px' }}>
              <span>{publishingError}</span>
            </div>
          )}

          {currentStep === 1 && (
            stepAccess.step1Allowed ? (
              <Step2BasicInfo
                activityId={activityId}
                user={user}
                profileData={profileData}
                formData={formData}
                updateFormData={updateFormData}
                onNext={handleStep1Next}
                onBack={onClose}
                saving={saving}
                isOwner={isOwner}
                canEditBasicInfo={isOwner || permissions.edit}
                canMoveToQuestions={stepAccess.step2Allowed}
                canMoveToForm={stepAccess.step3Allowed}
                onActivityRosterUpdated={(updated) => {
                  setLiveActivity(updated);
                  updateFormData({
                    admins: updated.admins || [],
                    adminUids: updated.adminUids || [],
                    adminPermissions: updated.adminPermissions || {}
                  });
                }}
              />
            ) : (
              <ActivityAccessDenied
                title="Basic Information Restricted"
                activityTitle={formData.title}
                message="You do not have permission to edit Basic Information on this activity."
                requiredPermission="edit"
                onBackToAdmin={onClose}
              />
            )
          )}

          {currentStep === 2 && (
            stepAccess.step2Allowed ? (
              <Step3QuestionsSetup
                activityId={activityId}
                user={user}
                formData={formData}
                updateFormData={updateFormData}
                onNext={handleStep2Next}
                onBack={() => (stepAccess.step1Allowed ? goToStep(1) : onClose())}
                onResetQuestions={handleResetQuestionsAndGoToStep1}
                saving={saving}
                isOwner={isOwner}
                canEditExisting={isOwner || permissions.edit}
                canAccessParticipantForm={isOwner || permissions.participantFormGeneration}
                savedQuestionIds={savedQuestionIds}
                onActivityUpdated={(saved) => setLiveActivity(saved)}
              />
            ) : (
              <ActivityAccessDenied
                title="Questions Section Restricted"
                activityTitle={formData.title}
                message="You do not have the Question Generation permission for this activity."
                requiredPermission="questionGeneration"
                onBackToAdmin={onClose}
              />
            )
          )}

          {currentStep === 3 && (
            stepAccess.step3Allowed ? (
              <Step4ParticipantForm
                formData={formData}
                updateFormData={updateFormData}
                onNext={handleStep3Complete}
                onBack={() => (stepAccess.step2Allowed ? goToStep(2) : (stepAccess.step1Allowed ? goToStep(1) : onClose()))}
                onResetQuestions={handleResetQuestionsAndGoToStep1}
                saving={saving}
                publishingError={publishingError}
                isEditMode={isEditMode}
                isOwner={isOwner}
                canEditExisting={isOwner || permissions.edit}
                savedFieldIds={savedFieldIds}
              />
            ) : (
              <ActivityAccessDenied
                title="Participant Form Restricted"
                activityTitle={formData.title}
                message="You do not have the Participant Form Generation permission for this activity."
                requiredPermission="participantFormGeneration"
                onBackToAdmin={onClose}
              />
            )
          )}

          {currentStep === 4 && (
            stepAccess.step4Allowed ? (
              <Step5FinalizeShare
                activityId={activityId}
                shareUrl={publishedUrl}
                activityData={formData}
                onClose={onClose}
                isEditMode={isEditMode}
              />
            ) : (
              <ActivityAccessDenied
                title="Share Link Restricted"
                activityTitle={formData.title}
                message="Only the Primary Admin / Owner can finalize and publish this draft activity."
                requiredPermission="Activity Owner"
                onBackToAdmin={onClose}
              />
            )
          )}
        </div>
      </div>

      {showManageAdminsModal && isOwner && (
        <ManageAdminsModal
          activity={liveActivity || { ...formData, activityId }}
          user={user}
          profileData={profileData}
          onClose={() => setShowManageAdminsModal(false)}
        />
      )}
    </div>
  );
}
