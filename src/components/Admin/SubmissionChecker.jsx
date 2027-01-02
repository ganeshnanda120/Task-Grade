import { useState, useMemo, useRef, useEffect, useCallback } from 'react';
import {
  calculateSubmissionEvaluation,
  validateQuestionMarks,
  saveEvaluation,
  unpublishSubmissionResult,
  isAutoGradedMcqQuestion,
  getEffectiveMcqCorrectIndices,
  applyMcqAnswerKeyCorrection,
  checkActivityMcqEvaluationState,
  loadSubmissionEvaluationDetails
} from '../../services/evaluationService';
import { subscribeActivityById } from '../../services/activityService';
import {
  acquireSubmissionEditLease,
  recordShareAuditEvent,
  releaseSubmissionEditLease
} from '../../services/answerSheetShareService';
import {
  ACTIVITY_PERMISSIONS,
  hasActivityPermission
} from '../../services/activityPermissionService';
import {
  normalizeActivityQuestions,
  getQuestionUploadedFiles,
  getQuestionDescriptionText
} from '../../utils/questionUtils';
import { resolveQuestionNegativeMark } from '../../utils/negativeMarkingUtils';
import ActivityAccessDenied from './ActivityAccessDenied';
import ClickableTruncatedText from '../Common/ClickableTruncatedText';

export default function SubmissionChecker({
  submission,
  activity: initialActivity,
  user,
  onClose,
  onGraded,
  shareContext = null,
  onReloadSubmission = null
}) {
  const [liveActivity, setLiveActivity] = useState(initialActivity);
  const [liveSubmission, setLiveSubmission] = useState(null);
  const activity = liveActivity || initialActivity;
  const activeSubmission =
    liveSubmission && liveSubmission.submissionId === submission?.submissionId
      ? liveSubmission
      : submission;
  const activityId = activity?.activityId || activeSubmission?.activityId;
  const isSharedSession = Boolean(shareContext?.tokenHash);
  const isReadOnlyShare = isSharedSession && !shareContext?.canEdit;
  const [leaseConflict, setLeaseConflict] = useState(null);
  const [expectedVersion, setExpectedVersion] = useState(() =>
    Number(submission?.evaluationVersion || 0)
  );

  useEffect(() => {
    if (!activityId) return () => {};
    const unsub = subscribeActivityById(activityId, (fresh) => {
      if (fresh) setLiveActivity(fresh);
    });
    return () => unsub();
  }, [activityId]);

  // Record open event & acquire temporary editing lease when editing is allowed
  useEffect(() => {
    if (!submission?.submissionId || !user?.uid) return () => {};
    let active = true;

    if (isSharedSession && activityId) {
      recordShareAuditEvent({
        activityId,
        submissionId: submission.submissionId,
        shareId: shareContext?.tokenHash || null,
        eventType: 'SUBMISSION_OPENED',
        actorUid: user.uid,
        actorName: user.displayName || user.email || 'Recipient',
        details: { canEdit: Boolean(shareContext?.canEdit) }
      });
    }

    if (!isReadOnlyShare) {
      acquireSubmissionEditLease(
        submission.submissionId,
        {
          uid: user.uid,
          name: user.displayName || user.email?.split('@')[0] || 'Checker',
          email: user.email || ''
        },
        {
          shareId: shareContext?.tokenHash || null,
          shareTokenHash: shareContext?.tokenHash || null
        }
      )
        .then((res) => {
          if (!active) return;
          if (res?.evaluationVersion !== undefined) {
            setExpectedVersion(res.evaluationVersion);
          }
          if (!res?.acquired && res?.conflict) {
            setLeaseConflict(res.conflict);
          } else {
            setLeaseConflict(null);
          }
        })
        .catch(() => {});
    }

    return () => {
      active = false;
      if (!isReadOnlyShare) {
        releaseSubmissionEditLease(submission.submissionId, user.uid);
      }
    };
  }, [
    submission?.submissionId,
    user?.uid,
    user?.displayName,
    user?.email,
    activityId,
    isSharedSession,
    isReadOnlyShare,
    shareContext?.tokenHash,
    shareContext?.canEdit
  ]);

  const userUid = user?.uid;
  const canEvaluate = useMemo(() => {
    if (isSharedSession) return true;
    if (!activity || !userUid) return true;
    return hasActivityPermission(activity, userUid, ACTIVITY_PERMISSIONS.EVALUATION);
  }, [activity, userUid, isSharedSession]);

  const normalized = useMemo(() => normalizeActivityQuestions(activity), [activity]);

  // Track initial evaluation state
  const [grades, setGrades] = useState(() => {
    const initMap = {};
    const existingGrades = submission.questionGrades || {};
    const norm = normalizeActivityQuestions(activity);
    const isAutoGradeEnabled = activity?.autoGradeMCQ !== false;

    norm.allQuestions.forEach((q) => {
      const prev = existingGrades[q.id] || {};
      let initialMarks = prev.marksAwarded !== undefined && prev.marksAwarded !== null ? prev.marksAwarded : '';

      // If Auto-Grade is enabled for MCQ and no manual entry yet exists, populate autoMcqMarks
      if (initialMarks === '' && isAutoGradeEnabled && q.type === 'mcq') {
        if (submission.autoMcqMarks?.[q.id] !== undefined) {
          initialMarks = submission.autoMcqMarks[q.id];
        }
      }

      const rawFeedback = prev.feedback || '';
      const isLegacyAutoFeedback =
        !prev.isManuallyOverridden &&
        (rawFeedback === 'Unanswered' ||
          rawFeedback === 'Correct Answer' ||
          rawFeedback === 'Incorrect Answer' ||
          rawFeedback === 'Unselected OR alternative' ||
          rawFeedback.startsWith('Incorrect Answer ('));

      initMap[q.id] = {
        marksAwarded: initialMarks,
        feedback: isLegacyAutoFeedback ? '' : rawFeedback,
        evaluationStatus: prev.evaluationStatus || null,
        isManuallyOverridden: prev.isManuallyOverridden || false
      };
    });
    return initMap;
  });

  const [overallRemark, setOverallRemark] = useState(submission.overallRemark || '');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!activeSubmission?.hasExternalEvaluationChunks) return () => {};
    let active = true;
    loadSubmissionEvaluationDetails(activeSubmission)
      .then((details) => {
        if (!active || !details) return;
        setGrades((prev) => {
          const next = { ...prev };
          Object.entries(details.questionGrades || {}).forEach(([qId, qData]) => {
            if (!next[qId] || next[qId].marksAwarded === '' || next[qId].marksAwarded === undefined) {
              next[qId] = {
                marksAwarded: qData.marksAwarded ?? '',
                feedback: qData.feedback || '',
                evaluationStatus: qData.evaluationStatus || null,
                isManuallyOverridden: qData.isManuallyOverridden || false
              };
            }
          });
          return next;
        });
        if (details.overallRemark) {
          setOverallRemark((prev) => (prev ? prev : details.overallRemark));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [activeSubmission]);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState('');
  const [error, setError] = useState('');
  const [validationErrors, setValidationErrors] = useState({});
  const [activeQuestionIdx, setActiveQuestionIdx] = useState(0);
  const [showPublishModal, setShowPublishModal] = useState(false);
  const [isDirty, setIsDirty] = useState(false);

  // Auto-graded MCQ Answer-Key Edit Modal State
  const [answerKeyModal, setAnswerKeyModal] = useState(null);
  const [answerKeySaving, setAnswerKeySaving] = useState(false);
  const [answerKeyError, setAnswerKeyError] = useState('');

  // Question refs for smooth scrolling navigation
  const questionRefs = useRef({});

  // Isolate evaluated questions to student's selected section if applicable
  const checkerQuestions = useMemo(() => {
    if (submission?.selectedSectionId && normalized.isSectionBased && Array.isArray(normalized.sections)) {
      const sec = normalized.sections.find((s) => String(s.id) === String(submission.selectedSectionId));
      if (sec) {
        const secQs = [];
        (sec.parts || []).forEach((p) => {
          (p.questions || []).forEach((q) => {
            if (q) secQs.push(q);
          });
        });
        if (secQs.length > 0) return secQs;
      }
    }
    return normalized.allQuestions;
  }, [submission, normalized]);

  // Real-time calculation of overall, part-wise, and section-wise results
  const evaluationResult = useMemo(() => {
    return calculateSubmissionEvaluation(activity, activeSubmission, grades);
  }, [activity, activeSubmission, grades]);

  const formatOptionLabel = useCallback((question, idx) => {
    const numIdx = Number(idx);
    const opt = question?.options?.[numIdx];
    if (opt && typeof opt === 'object') {
      return opt.text ?? opt.label ?? `Option ${numIdx + 1}`;
    }
    return opt !== undefined && opt !== null && opt !== '' ? String(opt) : `Option ${numIdx + 1}`;
  }, []);

  const handleOpenEditAnswerModal = async (question) => {
    if (isSharedSession || !canEvaluate || !isAutoGradedMcqQuestion(question, activity)) return;
    setAnswerKeyError('');
    const currentIndices = getEffectiveMcqCorrectIndices(question, activeSubmission);

    // Pre-fetch persisted activity submission stats so we only show relevant confirmation questions
    let evaluatedCount = null;
    let publishedCount = null;
    let totalSubmissionsCount = null;
    let statsError = '';
    try {
      const stats = await checkActivityMcqEvaluationState(activityId, activity);
      evaluatedCount = stats.evaluatedCount;
      publishedCount = stats.publishedCount;
      totalSubmissionsCount = stats.totalSubmissionsCount;
    } catch (err) {
      // Do not assume 0 evaluated sheets if Firestore check fails
      statsError = err?.message || 'Unable to check saved evaluation status from Firestore.';
    }

    setAnswerKeyModal({
      step: 'edit', // 'edit' | 'confirm_scope' | 'confirm_evaluated' | 'confirm_published'
      question,
      oldIndices: currentIndices,
      selectedIndices: [...currentIndices],
      scope: null, // 'single' | 'all' (never auto-selected)
      updateEvaluated: null, // true | false (never auto-selected)
      updatePublished: null, // true | false (never auto-selected)
      evaluatedCount,
      publishedCount,
      totalSubmissionsCount,
      statsError
    });
  };

  const handleToggleAnswerKeyOption = (optIdx) => {
    setAnswerKeyError('');
    setAnswerKeyModal((prev) => {
      if (!prev) return prev;
      const allowMulti = Boolean(prev.question?.allowMultipleChoices);
      if (allowMulti) {
        const exists = prev.selectedIndices.includes(optIdx);
        const next = exists
          ? prev.selectedIndices.filter((i) => i !== optIdx)
          : [...prev.selectedIndices, optIdx].sort((a, b) => a - b);
        return { ...prev, selectedIndices: next };
      }
      return { ...prev, selectedIndices: [optIdx] };
    });
  };

  const handleProceedFromEditStep = () => {
    if (!answerKeyModal) return;
    if (!answerKeyModal.selectedIndices || answerKeyModal.selectedIndices.length === 0) {
      setAnswerKeyError('Please select at least one correct option.');
      return;
    }
    const oldSorted = [...answerKeyModal.oldIndices].sort((a, b) => a - b).join(',');
    const newSorted = [...answerKeyModal.selectedIndices].sort((a, b) => a - b).join(',');
    if (oldSorted === newSorted) {
      setAnswerKeyError('Please select a different option from the current correct answer.');
      return;
    }
    setAnswerKeyError('');
    setAnswerKeyModal((prev) => ({ ...prev, step: 'confirm_scope', scope: null }));
  };

  const executeAnswerKeyCorrection = async ({ scope, updateEvaluated, updatePublished }) => {
    if (!answerKeyModal) return;
    setAnswerKeySaving(true);
    setAnswerKeyError('');
    try {
      const res = await applyMcqAnswerKeyCorrection({
        activity,
        questionId: answerKeyModal.question.id,
        newCorrectIndices: answerKeyModal.selectedIndices,
        scope,
        targetSubmissionId: activeSubmission?.submissionId,
        updateEvaluated: scope === 'all' ? Boolean(updateEvaluated) : true,
        updatePublished: scope === 'all' ? Boolean(updatePublished) : false,
        evaluator: {
          uid: user?.uid || '',
          name: user?.displayName || user?.email?.split('@')[0] || 'Admin',
          email: user?.email || ''
        },
        expectedCorrectionVersion: activity?.answerKeyCorrectionVersion ?? null
      });

      if (scope === 'all' && res.updatedActivity) {
        setLiveActivity(res.updatedActivity);
      }

      if (res.updatedTargetSubmission) {
        setLiveSubmission(res.updatedTargetSubmission);
        const qId = answerKeyModal.question.id;
        const nextQGrade = res.updatedTargetSubmission.questionGrades?.[qId];
        if (nextQGrade) {
          setGrades((prev) => ({
            ...prev,
            [qId]: {
              ...(prev[qId] || {}),
              marksAwarded: nextQGrade.marksAwarded,
              feedback: nextQGrade.feedback || '',
              isManuallyOverridden: false
            }
          }));
        }
        setExpectedVersion(Number(res.updatedTargetSubmission.evaluationVersion || 0));
        if (onGraded) {
          onGraded(res.updatedTargetSubmission);
        }
      } else if (onReloadSubmission) {
        onReloadSubmission();
      }

      const summaryParts = [
        `Answer key updated (${res.recalculatedCount} submission${res.recalculatedCount === 1 ? '' : 's'} recalculated`
      ];
      if (res.excludedEvaluatedCount > 0) {
        summaryParts.push(`${res.excludedEvaluatedCount} evaluated preserved`);
      }
      if (res.excludedPublishedCount > 0) {
        summaryParts.push(`${res.excludedPublishedCount} published preserved`);
      }
      if (res.failedSubmissionIds?.length > 0) {
        summaryParts.push(`${res.failedSubmissionIds.length} failed — please retry`);
      }

      setSaveSuccessMsg(`${summaryParts.join(', ')}).`);
      setAnswerKeyModal(null);
    } catch (err) {
      setAnswerKeyError(err?.message || 'Failed to update MCQ answer key. Please try again.');
    } finally {
      setAnswerKeySaving(false);
    }
  };

  const handleConfirmScopeStep = async () => {
    if (!answerKeyModal || !answerKeyModal.scope) {
      setAnswerKeyError('Please select where to apply this corrected MCQ answer key.');
      return;
    }
    setAnswerKeyError('');
    if (answerKeyModal.scope === 'single') {
      executeAnswerKeyCorrection({
        scope: 'single',
        updateEvaluated: true,
        updatePublished: false
      });
      return;
    }

    // All Participants: always recheck persisted evaluation records before proceeding
    setAnswerKeySaving(true);
    let freshStats;
    try {
      freshStats = await checkActivityMcqEvaluationState(activityId, activity);
    } catch (err) {
      setAnswerKeySaving(false);
      setAnswerKeyError(
        err?.message
          ? `Unable to verify saved evaluation status (${err.message}). Please try again.`
          : 'Unable to verify saved evaluation status from Firestore. Please try again.'
      );
      return;
    }
    setAnswerKeySaving(false);

    const nextEvaluatedCount = freshStats.evaluatedCount;
    const nextPublishedCount = freshStats.publishedCount;
    const nextTotalCount = freshStats.totalSubmissionsCount;

    // Check if Confirmation 2 (previously evaluated) is needed
    if (nextEvaluatedCount > 0) {
      setAnswerKeyModal((prev) => ({
        ...prev,
        evaluatedCount: nextEvaluatedCount,
        publishedCount: nextPublishedCount,
        totalSubmissionsCount: nextTotalCount,
        statsError: '',
        step: 'confirm_evaluated',
        updateEvaluated: null
      }));
      return;
    }
    // Skip Confirmation 2 when no evaluated answer sheets exist; check Confirmation 3 (published results)
    if (nextPublishedCount > 0) {
      setAnswerKeyModal((prev) => ({
        ...prev,
        evaluatedCount: 0,
        publishedCount: nextPublishedCount,
        totalSubmissionsCount: nextTotalCount,
        statsError: '',
        step: 'confirm_published',
        updateEvaluated: true,
        updatePublished: null
      }));
      return;
    }
    // Skip both confirmations and update directly when neither evaluated nor published sheets exist
    setAnswerKeyModal((prev) => ({
      ...prev,
      evaluatedCount: 0,
      publishedCount: 0,
      totalSubmissionsCount: nextTotalCount,
      statsError: ''
    }));
    executeAnswerKeyCorrection({
      scope: 'all',
      updateEvaluated: true,
      updatePublished: false
    });
  };

  const handleConfirmEvaluatedStep = () => {
    if (!answerKeyModal || answerKeyModal.updateEvaluated === null) {
      setAnswerKeyError('Please choose whether previously evaluated answer sheets should be updated.');
      return;
    }
    setAnswerKeyError('');
    if (answerKeyModal.publishedCount > 0) {
      setAnswerKeyModal((prev) => ({ ...prev, step: 'confirm_published', updatePublished: null }));
      return;
    }
    executeAnswerKeyCorrection({
      scope: 'all',
      updateEvaluated: answerKeyModal.updateEvaluated,
      updatePublished: false
    });
  };

  const handleConfirmPublishedStep = () => {
    if (!answerKeyModal || answerKeyModal.updatePublished === null) {
      setAnswerKeyError('Please choose whether published results should be updated.');
      return;
    }
    setAnswerKeyError('');
    executeAnswerKeyCorrection({
      scope: 'all',
      updateEvaluated: answerKeyModal.evaluatedCount > 0 ? answerKeyModal.updateEvaluated : true,
      updatePublished: answerKeyModal.updatePublished
    });
  };

  // Handle individual marks input with validation
  const handleMarksChange = (question, val) => {
    if (isReadOnlyShare) return;
    setIsDirty(true);
    setSaveSuccessMsg('');
    setError('');

    const validation = validateQuestionMarks(val, question, activity);
    if (!validation.valid) {
      setValidationErrors((prev) => ({ ...prev, [question.id]: validation.error }));
    } else {
      setValidationErrors((prev) => {
        const next = { ...prev };
        delete next[question.id];
        return next;
      });
    }

    setGrades((prev) => ({
      ...prev,
      [question.id]: {
        ...(prev[question.id] || {}),
        marksAwarded: val,
        isManuallyOverridden: question.type === 'mcq' && activity?.autoGradeMCQ !== false
      }
    }));
  };

  // Handle quick Correct / Wrong selection for manual questions
  const handleSelectEvalStatus = (question, status) => {
    if (isReadOnlyShare) return;
    setIsDirty(true);
    setSaveSuccessMsg('');

    const maxM = question.marks !== undefined && question.marks !== '' ? parseFloat(question.marks) : 0;
    const negPenalty = resolveQuestionNegativeMark(activity, question);
    const nextMarks =
      status === 'correct'
        ? String(Number.isFinite(maxM) ? maxM : 0)
        : String(negPenalty > 0 ? -negPenalty : 0);

    const validation = validateQuestionMarks(nextMarks, question, activity);
    if (!validation.valid) {
      setValidationErrors((prev) => ({ ...prev, [question.id]: validation.error }));
    } else {
      setValidationErrors((prev) => {
        const next = { ...prev };
        delete next[question.id];
        return next;
      });
    }

    setGrades((prev) => ({
      ...prev,
      [question.id]: {
        ...(prev[question.id] || {}),
        marksAwarded: nextMarks,
        evaluationStatus: status,
        isManuallyOverridden: question.type === 'mcq' && activity?.autoGradeMCQ !== false
      }
    }));
  };

  // Handle individual question feedback
  const handleFeedbackChange = (questionId, val) => {
    if (isReadOnlyShare) return;
    setIsDirty(true);
    setSaveSuccessMsg('');
    setGrades((prev) => ({
      ...prev,
      [questionId]: {
        ...(prev[questionId] || {}),
        feedback: val
      }
    }));
  };

  // Scroll to selected question
  const scrollToQuestion = useCallback((idx) => {
    setActiveQuestionIdx(idx);
    const q = normalized.allQuestions[idx];
    if (q && questionRefs.current[q.id]) {
      questionRefs.current[q.id].scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [normalized.allQuestions]);

  // Save Evaluation (Draft / Progress)
  const handleSaveProgress = async () => {
    if (isReadOnlyShare) {
      setError('View Only permission: You cannot modify marks or feedback.');
      return;
    }
    setError('');
    setSaveSuccessMsg('');

    // Check if any active validation errors
    if (Object.keys(validationErrors).length > 0) {
      setError('Please resolve invalid mark values before saving.');
      return;
    }

    setSaving(true);
    try {
      const updated = await saveEvaluation(submission.submissionId, {
        activity,
        submission,
        grades,
        overallRemark,
        isPublishing: false,
        shareTokenHash: shareContext?.tokenHash || null,
        expectedVersion,
        evaluator: {
          uid: user?.uid,
          name: user?.displayName || user?.email?.split('@')[0] || activity?.adminName || 'Admin',
          email: user?.email
        }
      });

      setExpectedVersion(Number(updated?.evaluationVersion || expectedVersion + 1));
      setLeaseConflict(null);
      setIsDirty(false);
      setSaveSuccessMsg(
        isSharedSession
          ? 'Evaluation saved successfully!'
          : 'Evaluation progress saved successfully!'
      );
      if (onGraded) onGraded(updated);
      setTimeout(() => setSaveSuccessMsg(''), 4000);
    } catch (err) {
      console.error("Save evaluation error:", err);
      setError(err.message || "Failed to save evaluation. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  // Publish Results Action
  const handleConfirmPublish = async () => {
    setError('');
    setSaving(true);
    try {
      const updated = await saveEvaluation(submission.submissionId, {
        activity,
        submission,
        grades,
        overallRemark,
        isPublishing: true,
        evaluator: {
          uid: user?.uid,
          name: user?.displayName || user?.email?.split('@')[0] || activity?.adminName || 'Admin',
          email: user?.email
        }
      });

      setIsDirty(false);
      setShowPublishModal(false);
      setSaveSuccessMsg('Results published successfully! Participant can now view their evaluated marks.');
      if (onGraded) onGraded(updated);
      setTimeout(() => setSaveSuccessMsg(''), 5000);
    } catch (err) {
      console.error("Publish results error:", err);
      setError(err.message || "Failed to publish results. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  // Unpublish Result Action
  const handleUnpublish = async () => {
    if (!window.confirm("Are you sure you want to unpublish this result? The participant will no longer be able to view their marks until republished.")) {
      return;
    }

    setError('');
    setSaving(true);
    try {
      const updated = await unpublishSubmissionResult(submission.submissionId, {
        uid: user?.uid,
        name: user?.displayName || activity?.adminName || 'Admin'
      });
      setIsDirty(false);
      setSaveSuccessMsg('Result unpublished successfully.');
      if (onGraded) onGraded(updated);
    } catch (err) {
      console.error("Unpublish error:", err);
      setError("Failed to unpublish result.");
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return () => {};
    if (!window.history.state?.checkerOpen) {
      window.history.pushState({ ...(window.history.state || {}), checkerOpen: true }, '');
    }
    const handlePopState = () => {
      onClose();
    };
    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, [onClose]);

  // Close with dirty check confirmation
  const handleRequestClose = () => {
    if (isDirty) {
      if (window.confirm("You have unsaved evaluation changes. Are you sure you want to close without saving?")) {
        if (window.history.state?.checkerOpen) {
          window.history.back();
        } else {
          onClose();
        }
      }
    } else if (window.history.state?.checkerOpen) {
      window.history.back();
    } else {
      onClose();
    }
  };

  // Keyboard navigation shortcuts
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
      if (e.key === 'ArrowRight' || e.key === 'j') {
        if (activeQuestionIdx < normalized.allQuestions.length - 1) {
          scrollToQuestion(activeQuestionIdx + 1);
        }
      } else if (e.key === 'ArrowLeft' || e.key === 'k') {
        if (activeQuestionIdx > 0) {
          scrollToQuestion(activeQuestionIdx - 1);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeQuestionIdx, normalized.allQuestions, scrollToQuestion]);

  const participantDetails = useMemo(() => {
    return submission.participantData || submission.participantDetails || {
      Name: submission.participantName || 'Student'
    };
  }, [submission]);

  const filteredParticipantEntries = useMemo(() => {
    const entries = Object.entries(participantDetails || {});
    const formFields = Array.isArray(activity?.participantForm) ? activity.participantForm : [];
    const allowedLabels = new Set(formFields.map((f) => String(f?.label || '').trim()).filter(Boolean));
    if (allowedLabels.size === 0) {
      return entries.filter(([key]) => String(key).trim().toLowerCase() !== 'email address');
    }
    return entries.filter(([key]) => allowedLabels.has(String(key).trim()));
  }, [participantDetails, activity]);

  const isPublished = submission.isPublished === true;
  const isAutoGradeEnabled = activity?.autoGradeMCQ === true;

  if (!canEvaluate) {
    return (
      <div className="modal-backdrop" onClick={onClose}>
        <div className="modal-card" onClick={(e) => e.stopPropagation()}>
          <ActivityAccessDenied
            title="Evaluation Access Revoked"
            activityTitle={activity?.title}
            message="Your Evaluation permission for this activity is no longer active."
            requiredPermission={ACTIVITY_PERMISSIONS.EVALUATION}
            onBackToAdmin={onClose}
          />
        </div>
      </div>
    );
  }

  return (
    <div className="modal-backdrop" onClick={handleRequestClose}>
      <div className="modal-card extra-wide-modal submission-checker-modal fullscreen-modal-card fade-in" onClick={(e) => e.stopPropagation()}>
        
        {/* Sticky Header */}
        <div className="modal-header-bar flex-between checker-top-bar">
          <div className="checker-header-left">
            <div className="checker-badges-row flex-align-center gap-2 mb-1">
              <span className="badge badge-primary">{activity?.purpose || 'Exam'} Evaluation</span>
              <span className={`checking-status-badge ${isPublished ? 'checked' : (evaluationResult.isComplete ? 'partially' : 'pending')}`}>
                {isPublished ? '● Results Published' : (evaluationResult.isComplete ? '✓ Evaluation Complete' : '⏳ Checking in Progress')}
              </span>
              {isAutoGradeEnabled ? (
                <span className="badge badge-success text-xs">⚡ Auto-Grade Active</span>
              ) : (
                <span className="badge badge-secondary text-xs">✍ Manual Evaluation</span>
              )}
            </div>
            <ClickableTruncatedText
              as="h3"
              className="modal-title-text m-0"
              label="Title"
              prefix={`${submission.participantData?.Name || submission.participantDetails?.Name || submission.participantName || 'Participant'} — `}
              text={activity?.title || 'Activity'}
            />
          </div>

          <div className="checker-header-right flex-align-center gap-2">
            {isReadOnlyShare && (
              <span className="badge badge-secondary text-xs">View Only</span>
            )}
            {!isSharedSession && isPublished && (
              <button
                type="button"
                className="btn btn-ghost btn-sm text-danger"
                onClick={handleUnpublish}
                disabled={saving}
                title="Revoke published result"
              >
                Unpublish
              </button>
            )}
            {!isReadOnlyShare && (
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={handleSaveProgress}
                disabled={saving}
              >
                {saving ? 'Saving...' : isSharedSession ? 'Save Evaluation' : 'Save Draft'}
              </button>
            )}
            {!isSharedSession && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => setShowPublishModal(true)}
                disabled={saving || !evaluationResult.isComplete}
                title={!evaluationResult.isComplete ? 'Complete all questions before publishing' : 'Publish result to student'}
              >
                {isPublished ? 'Update & Republish' : 'Publish Result'} &rarr;
              </button>
            )}
            <button className="modal-close-btn" onClick={handleRequestClose} aria-label="Close modal">
              &times;
            </button>
          </div>
        </div>

        {/* Alerts / Feedback Message */}
        {leaseConflict && (
          <div className="alert alert-error m-4 mb-0 flex-between flex-wrap gap-2">
            <span>
              ⚠️ <strong>{leaseConflict.name || 'Another checker'}</strong> is currently editing this paper. Reload to see the latest saved marks before making changes.
            </span>
            <div className="flex gap-2">
              {onReloadSubmission && (
                <button
                  type="button"
                  className="btn btn-secondary btn-xs"
                  onClick={() => onReloadSubmission(submission.submissionId)}
                >
                  Reload Latest
                </button>
              )}
              {!isSharedSession && (
                <button
                  type="button"
                  className="btn btn-danger btn-xs"
                  onClick={async () => {
                    await releaseSubmissionEditLease(submission.submissionId, user?.uid, {
                      forceAdminRelease: true
                    });
                    setLeaseConflict(null);
                  }}
                >
                  Release Stale Lock
                </button>
              )}
            </div>
          </div>
        )}
        {error && (
          <div className="alert alert-error m-4 mb-0 flex-between flex-wrap gap-2">
            <span>{error}</span>
            {String(error).startsWith('CONFLICT:') && onReloadSubmission && (
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                onClick={() => onReloadSubmission(submission.submissionId)}
              >
                Reload Latest
              </button>
            )}
          </div>
        )}
        {saveSuccessMsg && <div className="alert alert-success m-4 mb-0">{saveSuccessMsg}</div>}

        <div className="checker-workspace-layout">
          {/* Main Question & Answer Checking Area */}
          <div className="checker-main-scroll">
            
            {/* Participant Identification Card */}
            <div className="participant-summary-card mb-4">
              <div className="participant-card-header mb-2">
                <h4 className="text-sm font-bold text-slate-800 m-0">Participant Identification & Submission Metadata</h4>
              </div>
              <div className="participant-meta-grid">
                {filteredParticipantEntries.map(([key, val]) => (
                  <div key={key} className="meta-pair">
                    <span className="meta-label">{key}:</span>
                    <strong className="meta-value">{String(val || 'N/A')}</strong>
                  </div>
                ))}
                {submission.selectedSectionName && (
                  <div className="meta-pair">
                    <span className="meta-label">Selected Group / Section:</span>
                    <strong className="meta-value text-primary font-bold">{submission.selectedSectionName}</strong>
                  </div>
                )}
                <div className="meta-pair">
                  <span className="meta-label">Submitted Date/Time:</span>
                  <span className="meta-value">
                    {submission.submittedAt ? new Date(submission.submittedAt).toLocaleString() : 'N/A'}
                  </span>
                </div>
              </div>
            </div>

            {/* Question Quick Jump Bar */}
            <div className="question-nav-strip mb-4">
              <span className="nav-strip-label">Questions:</span>
              <div className="nav-strip-pills">
                {checkerQuestions.map((q, idx) => {
                  const qEval = evaluationResult.questionGrades[q.id];
                  const isChecked = qEval && qEval.evalStatus === 'evaluated';
                  const isAuto = qEval && qEval.isAutoGraded;
                  const isActive = activeQuestionIdx === idx;

                  let pillClass = 'pill-pending';
                  if (isChecked) {
                    pillClass = isAuto ? 'pill-auto' : 'pill-checked';
                  }

                  return (
                    <button
                      key={q.id || idx}
                      type="button"
                      className={`q-nav-pill ${pillClass} ${isActive ? 'active' : ''}`}
                      onClick={() => scrollToQuestion(idx)}
                      title={`Jump to Q${idx + 1} (${q.type}) - ${isChecked ? 'Checked' : 'Pending'}`}
                    >
                      <span>Q{idx + 1}</span>
                      {isChecked && <span className="pill-dot">✓</span>}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Questions List */}
            <div className="questions-evaluation-container">
              {(normalized.isSectionBased && Array.isArray(normalized.sections) && normalized.sections.length > 0
                ? (submission.selectedSectionId
                    ? normalized.sections.filter((s) => String(s.id) === String(submission.selectedSectionId))
                    : normalized.sections)
                : [{ id: 'sec_root', title: '', parts: normalized.parts || [] }]
              ).map((section, sIdx) => (
                <div key={section.id || sIdx} className="section-eval-block mb-6">
                  {normalized.isSectionBased && (section.title || section.name) && (
                    <div className="section-eval-header mb-3 pb-2 border-bottom flex-between">
                      <h4 className="font-extrabold text-primary text-md m-0">
                        📂 Section {sIdx + 1}: {section.title || section.name}
                      </h4>
                      <span className="badge badge-secondary text-xs">
                        Section Score: {evaluationResult.sectionScores[section.id]?.obtainedMarks ?? 0} / {evaluationResult.sectionScores[section.id]?.maxMarks ?? 0} Marks
                      </span>
                    </div>
                  )}

                  {(section.parts || []).map((part, pIdx) => (
                    <div key={part.id || pIdx} className="part-eval-block mb-5">
                      <div className="part-eval-header flex-between align-center mb-3">
                        <h5 className="font-bold text-slate-800 text-sm m-0">
                          {part.title || `Part ${pIdx + 1}`}
                        </h5>
                        <span className="text-xs font-semibold text-slate-600 bg-white px-2 py-1 border rounded">
                          Part Score: {evaluationResult.partScores[part.id]?.obtainedMarks ?? 0} / {evaluationResult.partScores[part.id]?.maxMarks ?? 0}
                        </span>
                      </div>

                      {/* Part Questions */}
                      <div className="questions-card-stack">
                        {part.questions.map((q) => {
                          const globalIdx = checkerQuestions.findIndex((item) => item.id === q.id);
                          const studentAnswer = submission.answers?.[q.id] ?? submission.answers?.[`${q.id}_files`];
                          const studentFiles = getQuestionUploadedFiles(q.id, submission.answers);
                          const studentNotes = getQuestionDescriptionText(q.id, submission.answers);
                          const hasUploadedFiles = studentFiles.length > 0;
                          const hasWrittenNotes = typeof studentNotes === 'string' && studentNotes.trim().length > 0;

                          const qEval = evaluationResult.questionGrades[q.id] || {};
                          const currentMarksAwarded = grades[q.id]?.marksAwarded ?? '';
                          const currentFeedback = grades[q.id]?.feedback ?? '';
                          const err = validationErrors[q.id];

                          return (
                            <div
                              key={q.id}
                              ref={(el) => (questionRefs.current[q.id] = el)}
                              className={`question-eval-card ${activeQuestionIdx === globalIdx ? 'highlighted-q' : ''} ${qEval.evalStatus === 'evaluated' ? 'card-checked' : 'card-pending'}`}
                            >
                              {/* Question Item Header */}
                              <div className="q-card-top flex-between align-center">
                                <div className="flex-align-center gap-2">
                                  <span className="q-badge-num">Q{globalIdx + 1}</span>
                                  <span className={`q-type-badge ${q.type}`}>
                                    {q.type.toUpperCase()}
                                  </span>
                                  <span className="q-marks-pill">
                                    Maximum: <strong>{q.marks || '0'} Marks</strong>
                                  </span>
                                </div>

                                <div className="q-status-indicators flex-align-center gap-2">
                                  {qEval.isAutoGraded && (
                                    <span className="auto-grade-pill text-xs">
                                      ⚡ Auto-Graded
                                    </span>
                                  )}
                                  <span className={`q-eval-state ${qEval.evalStatus}`}>
                                    {qEval.isExcludedAlternative
                                      ? 'OR Alternative (Not Selected)'
                                      : qEval.evalStatus === 'evaluated'
                                      ? '✓ Evaluated'
                                      : '⏳ Pending Check'}
                                  </span>
                                </div>
                              </div>

                              {/* Question Prompt */}
                              <div className="q-prompt-box mt-3">
                                <p className="q-prompt-text">
                                  {q.questionText || q.paperFileName || 'Question Text'}
                                </p>

                                {q.attachedFiles && q.attachedFiles.length > 0 && (
                                  <div className="attached-files-row flex-align-center gap-2 mt-2 flex-wrap">
                                    {q.attachedFiles.map((af, afIdx) => (
                                      <a
                                        key={af.id || afIdx}
                                        href={af.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="btn btn-secondary btn-sm"
                                      >
                                        {af.type === 'image' ? '🖼️' : '📄'} {af.name || 'View Attachment'} ↗
                                      </a>
                                    ))}
                                  </div>
                                )}

                                {q.paperFileUrl && !q.attachedFiles?.length && (
                                  <div className="paper-url-box mt-2">
                                    <a
                                      href={q.paperFileUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="btn btn-secondary btn-sm"
                                    >
                                      📄 View Question Paper Document ↗
                                    </a>
                                  </div>
                                )}

                                {(q.answerGuidelines || q.description) && (
                                  <div className="guidelines-box mt-2 p-2 bg-slate-50 border rounded text-xs text-muted">
                                    <strong>Evaluator Guidelines / Rubric:</strong> {q.answerGuidelines || q.description}
                                  </div>
                                )}
                              </div>

                              {/* Participant Answer Display */}
                              <div className="student-submitted-box mt-4">
                                <span className="submitted-box-title">
                                  Participant's Submitted Answer:
                                </span>

                                <div className="submitted-content-frame">
                                  {/* 1. MCQ Display */}
                                  {q.type === 'mcq' && (() => {
                                    const getOptionLetterAndText = (idx) => {
                                      const numIdx = Number(idx);
                                      const letter = String.fromCharCode(65 + numIdx);
                                      const opt = q.options?.[numIdx];
                                      const text =
                                        opt && typeof opt === 'object'
                                          ? (opt.text ?? opt.label ?? `Option ${letter}`)
                                          : (opt !== undefined && opt !== null && opt !== '' ? opt : `Option ${letter}`);
                                      return { numIdx, letter, text };
                                    };
                                    const renderMcqChoices = (indicesList) =>
                                      indicesList.map((idx, pos) => {
                                        const { numIdx, letter, text } = getOptionLetterAndText(idx);
                                        return (
                                          <span key={`${numIdx}-${pos}`}>
                                            {pos > 0 ? ', ' : null}
                                            <strong className="font-bold">{letter}.</strong> {text}
                                          </span>
                                        );
                                      });
                                    const hasMcqAns =
                                      studentAnswer !== undefined &&
                                      studentAnswer !== null &&
                                      studentAnswer !== '' &&
                                      (!Array.isArray(studentAnswer) || studentAnswer.length > 0);
                                    const selectedIndicesList = hasMcqAns
                                      ? (Array.isArray(studentAnswer) ? studentAnswer : [studentAnswer])
                                      : null;
                                    const validCorrectIndices = getEffectiveMcqCorrectIndices(q, activeSubmission);
                                    const hasParticipantOverride = Boolean(activeSubmission?.mcqAnswerKeyOverrides?.[q.id]);
                                    const canEditThisMcqKey = !isSharedSession && canEvaluate && isAutoGradedMcqQuestion(q, activity);

                                    return (
                                      <div className="mcq-review-display">
                                        <div className="selected-choice-line">
                                          <span className="choice-lbl">Selected Choice:</span>{' '}
                                          <span className="choice-val">
                                            {selectedIndicesList !== null
                                              ? renderMcqChoices(selectedIndicesList)
                                              : <span className="text-danger italic">Unanswered</span>}
                                          </span>
                                        </div>

                                        {/* Correct Answer Display (Only when Auto-Grading MCQ is ON) */}
                                        {isAutoGradeEnabled && (
                                          <div className="correct-choice-reference mt-2 p-2 bg-emerald-50 border border-emerald-200 rounded text-xs text-emerald-800 flex-between align-center flex-wrap gap-2">
                                            <div className="correct-key-text-wrap">
                                              <strong>Correct Key:</strong>{' '}
                                              <span>
                                                {validCorrectIndices.length > 0
                                                  ? renderMcqChoices(validCorrectIndices)
                                                  : 'Not specified'}
                                              </span>
                                              {hasParticipantOverride && (
                                                <span className="badge badge-info text-xxs ml-2">Participant Override</span>
                                              )}
                                            </div>
                                            {canEditThisMcqKey && (
                                              <button
                                                type="button"
                                                className="btn btn-secondary btn-xs btn-edit-mcq-key"
                                                aria-label="Edit Answer"
                                                title="Edit Answer"
                                                onClick={() => handleOpenEditAnswerModal(q)}
                                              >
                                                <svg
                                                  className="edit-mcq-key-icon"
                                                  width="14"
                                                  height="14"
                                                  viewBox="0 0 24 24"
                                                  fill="none"
                                                  stroke="currentColor"
                                                  strokeWidth="2"
                                                  strokeLinecap="round"
                                                  strokeLinejoin="round"
                                                  aria-hidden="true"
                                                >
                                                  <path d="M12 20h9" />
                                                  <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5z" />
                                                </svg>
                                                <span className="edit-mcq-key-label">Edit Answer</span>
                                              </button>
                                            )}
                                          </div>
                                        )}
                                      </div>
                                    );
                                  })()}

                                  {/* 2. Upload Type Display */}
                                  {q.type === 'upload' && (
                                    <div className="upload-review-display">
                                      {hasUploadedFiles ? (
                                        <div className="uploaded-files-stack flex flex-col gap-2 mb-2">
                                          {studentFiles.map((fObj, fIdx) => (
                                            <div key={fObj.id || fIdx} className="file-item-card flex-between align-center p-2 bg-white border rounded">
                                              <div className="flex-align-center gap-2">
                                                <span className="file-icon">{fObj.type === 'image' ? '🖼️' : '📄'}</span>
                                                <div>
                                                  <span className="file-name font-bold text-xs block">{fObj.name || `Uploaded File ${fIdx + 1}`}</span>
                                                  {fObj.size && (
                                                    <span className="file-size text-muted text-xs">{(fObj.size / 1024).toFixed(1)} KB</span>
                                                  )}
                                                </div>
                                              </div>
                                              <a
                                                href={fObj.url}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                className="btn btn-secondary btn-sm"
                                              >
                                                Open / Download File ↗
                                              </a>
                                            </div>
                                          ))}
                                        </div>
                                      ) : !hasWrittenNotes ? (
                                        <p className="text-danger text-xs italic m-0">No file or written answer submitted for this question.</p>
                                      ) : null}

                                      {hasWrittenNotes && (
                                        <div className="written-notes-callout mt-2 p-3 bg-slate-50 border rounded">
                                          <span className="text-xs font-bold text-slate-700 block mb-1">
                                            Accompanying Written Explanation:
                                          </span>
                                          <p className="text-xs text-slate-800 whitespace-pre-wrap m-0">
                                            {studentNotes}
                                          </p>
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {/* 3. Written / Text Type Display */}
                                  {q.type !== 'mcq' && q.type !== 'upload' && (
                                    <div className="written-review-display">
                                      {studentAnswer ? (
                                        <div className="written-text-box p-3 bg-white border rounded whitespace-pre-wrap text-sm text-slate-800">
                                          {studentAnswer}
                                        </div>
                                      ) : (
                                        <p className="text-danger text-xs italic m-0">No written answer submitted.</p>
                                      )}
                                    </div>
                                  )}
                                </div>
                              </div>

                              {/* Evaluator Marks & Feedback Input */}
                              {qEval.isExcludedAlternative ? (
                                <div className="mt-4 p-3 rounded border text-xs text-muted bg-slate-50">
                                  Unselected OR alternative — excluded from total marks and evaluation.
                                </div>
                              ) : (
                              <div className="evaluation-controls-grid mt-4">
                                <div className="form-group marks-field mb-0">
                                  <label className="form-label font-bold text-xs" htmlFor={`marks_${q.id}`}>
                                    Marks Awarded (Max: {q.marks || 0}):
                                  </label>
                                  {!isAutoGradedMcqQuestion(q, activity) &&
                                    (activity?.enableNegativeMarking || resolveQuestionNegativeMark(activity, q) > 0) &&
                                    (() => {
                                      const currentStatus = grades[q.id]?.evaluationStatus || null;
                                      const negPenalty = resolveQuestionNegativeMark(activity, q);
                                      return (
                                        <div className="eval-status-actions">
                                          <button
                                            type="button"
                                            className={`btn-eval-status correct${currentStatus === 'correct' ? ' active' : ''}`}
                                            disabled={isReadOnlyShare}
                                            onClick={() => handleSelectEvalStatus(q, 'correct')}
                                          >
                                            ✓ Correct (+{q.marks || 0})
                                          </button>
                                          <button
                                            type="button"
                                            className={`btn-eval-status wrong${currentStatus === 'wrong' ? ' active' : ''}`}
                                            disabled={isReadOnlyShare}
                                            onClick={() => handleSelectEvalStatus(q, 'wrong')}
                                          >
                                            ✕ Wrong ({negPenalty > 0 ? `-${negPenalty}` : '0'})
                                          </button>
                                        </div>
                                      );
                                    })()}
                                  <div className="marks-input-wrapper">
                                    <input
                                      type="number"
                                      id={`marks_${q.id}`}
                                      className={`form-input marks-num-input ${err ? 'input-error' : ''}`}
                                      placeholder="Enter marks..."
                                      step="0.25"
                                      value={currentMarksAwarded}
                                      disabled={isReadOnlyShare}
                                      onWheel={(e) => e.currentTarget.blur()}
                                      onChange={(e) => handleMarksChange(q, e.target.value)}
                                    />
                                    <span className="marks-suffix">/ {q.marks || 0}</span>
                                  </div>
                                  {err && <span className="text-xs text-danger block mt-1">{err}</span>}
                                </div>

                                <div className="form-group feedback-field mb-0">
                                  <label className="form-label font-bold text-xs" htmlFor={`feedback_${q.id}`}>
                                    Feedback (Optional):
                                  </label>
                                  <input
                                    type="text"
                                    id={`feedback_${q.id}`}
                                    className="form-input feedback-text-input"
                                    placeholder="Add constructive feedback for participant..."
                                    value={currentFeedback}
                                    disabled={isReadOnlyShare}
                                    onChange={(e) => handleFeedbackChange(q.id, e.target.value)}
                                  />
                                </div>
                              </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              ))}

              {/* Overall Participant Remark (Phase 4) */}
              <div className="overall-remark-card p-4 bg-white border rounded-xl mb-6">
                <h4 className="font-bold text-sm text-slate-800 mb-2">Overall Submission Remarks & Feedback:</h4>
                <p className="text-xs text-muted mb-2">
                  This overall evaluation remark will be visible to the participant alongside their score breakdown once results are published.
                </p>
                <textarea
                  className="form-input w-full"
                  rows="3"
                  placeholder="e.g. Excellent conceptual grasp on written questions. Review MCQ options carefully..."
                  value={overallRemark}
                  disabled={isReadOnlyShare}
                  onChange={(e) => {
                    if (isReadOnlyShare) return;
                    setIsDirty(true);
                    setOverallRemark(e.target.value);
                  }}
                ></textarea>
              </div>
            </div>
          </div>

          {/* Right Sidebar: Evaluation Summary & Calculation (Phase 6) */}
          <div className="checker-sidebar-panel">
            <div className="evaluation-summary-box p-4 bg-white border rounded-xl shadow-sm mb-4">
              <h4 className="font-extrabold text-sm text-slate-800 pb-2 border-bottom mb-3">
                Live Result Summary
              </h4>

              {/* Big Score Box */}
              <div className="score-hero-display text-center p-4 bg-gradient-to-b from-blue-50 to-indigo-50 border border-blue-200 rounded-xl mb-4">
                <span className="text-xs font-bold text-primary tracking-wider uppercase block mb-1">Total Score</span>
                <div className="font-black text-3xl text-primary">
                  {evaluationResult.totalObtainedMarks} <span className="text-sm font-semibold text-muted">/ {evaluationResult.totalMaxMarks}</span>
                </div>
                <div className="mt-1 font-bold text-sm text-slate-700">
                  {evaluationResult.percentage}%
                </div>
              </div>

              {/* Progress & Completion Meter */}
              <div className="progress-meter-block mb-4">
                <div className="flex-between text-xs font-semibold mb-1">
                  <span>Evaluation Progress:</span>
                  <span>{evaluationResult.evaluatedCount} / {evaluationResult.totalQuestions} Questions</span>
                </div>
                <div className="progress-bar-track">
                  <div
                    className="progress-bar-fill"
                    style={{
                      width: `${evaluationResult.totalQuestions > 0 ? (evaluationResult.evaluatedCount / evaluationResult.totalQuestions) * 100 : 0}%`
                    }}
                  ></div>
                </div>
                <span className="text-xs text-muted mt-1 block">
                  {evaluationResult.isComplete
                    ? '✓ All questions evaluated. Ready to publish.'
                    : `⏳ ${evaluationResult.totalQuestions - evaluationResult.evaluatedCount} question(s) remaining`}
                </span>
              </div>

              {/* Counts Breakdown */}
              <div className="summary-counts-list text-xs flex flex-col gap-2 pb-3 border-bottom mb-3">
                <div className="flex-between">
                  <span className="text-muted">Correct Answers:</span>
                  <strong className="text-success">{evaluationResult.correctCount}</strong>
                </div>
                <div className="flex-between">
                  <span className="text-muted">Partial Marks:</span>
                  <strong className="text-primary">{evaluationResult.partialCount}</strong>
                </div>
                <div className="flex-between">
                  <span className="text-muted">Incorrect Answers:</span>
                  <strong className="text-danger">{evaluationResult.incorrectCount}</strong>
                </div>
                <div className="flex-between">
                  <span className="text-muted">Unanswered Questions:</span>
                  <strong className="text-slate-600">{evaluationResult.unansweredCount}</strong>
                </div>
              </div>

              {/* Part Breakdown Table */}
              <div className="part-scores-breakdown mb-4">
                <h5 className="font-bold text-xs text-slate-700 mb-2">Part-wise Marks:</h5>
                <div className="flex flex-col gap-1">
                  {Object.entries(evaluationResult.partScores).map(([pId, pData]) => (
                    <div key={pId} className="flex-between text-xs py-1 border-bottom">
                      <span className="text-muted truncate max-w-[140px]">{pData.title || pId}:</span>
                      <strong>{pData.obtainedMarks} / {pData.maxMarks}</strong>
                    </div>
                  ))}
                </div>
              </div>

              {/* Action Buttons */}
              {!isReadOnlyShare && (
                <div className="sidebar-actions-stack flex flex-col gap-2">
                  <button
                    type="button"
                    className="btn btn-secondary w-full"
                    onClick={handleSaveProgress}
                    disabled={saving}
                  >
                    {saving ? 'Saving...' : isSharedSession ? 'Save Evaluation' : 'Save Draft Progress'}
                  </button>

                  {!isSharedSession && (
                    <button
                      type="button"
                      className={`btn ${evaluationResult.isComplete ? 'btn-primary' : 'btn-disabled'} w-full`}
                      onClick={() => setShowPublishModal(true)}
                      disabled={saving || !evaluationResult.isComplete}
                    >
                      {isPublished ? 'Update Published Result' : 'Publish Result'} →
                    </button>
                  )}
                </div>
              )}
            </div>

          </div>
        </div>

        {/* Confirmation Modal Before Result Publication (Phase 7) */}
        {showPublishModal && (
          <div className="modal-backdrop publish-confirm-backdrop" onClick={() => setShowPublishModal(false)}>
            <div className="modal-card small-modal publish-confirm-card fade-in" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header-bar flex-between">
                <h3 className="modal-title-text">Confirm Result Publication</h3>
                <button className="modal-close-btn" onClick={() => setShowPublishModal(false)}>&times;</button>
              </div>

              <div className="publish-modal-body p-4 text-center">
                <div className="publish-icon-box mx-auto mb-3">
                  <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="text-primary">
                    <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
                    <polyline points="22 4 12 14.01 9 11.01" />
                  </svg>
                </div>

                <h4 className="font-bold text-lg text-slate-900 mb-1">
                  Ready to Publish Results?
                </h4>
                <p className="text-xs text-muted mb-4">
                  Once published, <strong>{participantDetails.Name || 'the participant'}</strong> will be able to view their verified score, question-wise breakdown, and constructive feedback.
                </p>

                <div className="p-3 bg-slate-50 border rounded-xl text-left text-xs mb-4">
                  <div className="flex-between py-1 border-bottom">
                    <span className="text-muted">Participant:</span>
                    <strong>{participantDetails.Name || 'Student'}</strong>
                  </div>
                  <div className="flex-between py-1 border-bottom">
                    <span className="text-muted">Total Marks:</span>
                    <strong className="text-primary font-bold">{evaluationResult.totalObtainedMarks} / {evaluationResult.totalMaxMarks}</strong>
                  </div>
                  <div className="flex-between py-1">
                    <span className="text-muted">Percentage:</span>
                    <strong className="text-primary font-bold">{evaluationResult.percentage}%</strong>
                  </div>
                </div>

                <div className="flex gap-2">
                  <button
                    type="button"
                    className="btn btn-secondary w-full"
                    onClick={() => setShowPublishModal(false)}
                    disabled={saving}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary w-full"
                    onClick={handleConfirmPublish}
                    disabled={saving}
                  >
                    {saving ? 'Publishing...' : 'Yes, Publish Result'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* AUTO-GRADED MCQ ANSWER-KEY EDIT & CONFIRMATION MODAL */}
        {answerKeyModal && (
          <div className="modal-backdrop" onClick={() => !answerKeySaving && setAnswerKeyModal(null)}>
            <div className="modal-card wide-modal answer-key-edit-modal" onClick={(e) => e.stopPropagation()}>
              <div className="modal-header-bar flex-between align-center">
                <div className="min-w-0">
                  <h3 className="modal-title-text m-0">
                    {answerKeyModal.step === 'edit' && 'Edit Auto-Graded MCQ Answer Key'}
                    {answerKeyModal.step === 'confirm_scope' && 'Confirm Scope of Answer Key Change'}
                    {answerKeyModal.step === 'confirm_evaluated' && 'Previously Evaluated Answer Sheets'}
                    {answerKeyModal.step === 'confirm_published' && 'Already Published Results'}
                  </h3>
                  <p className="text-xs text-muted m-0 mt-1">
                    Updates only the correct answer key for auto-graded MCQ scoring. Participant-selected answers remain unchanged.
                  </p>
                </div>
                <button
                  type="button"
                  className="modal-close-btn"
                  onClick={() => !answerKeySaving && setAnswerKeyModal(null)}
                  aria-label="Close"
                >
                  &times;
                </button>
              </div>

              <div className="modal-body-scroll answer-key-modal-body">
                {answerKeyError && (
                  <div className="alert alert-error mb-3 text-xs" role="alert">
                    <span>{answerKeyError}</span>
                  </div>
                )}

                {answerKeyModal.step === 'edit' && (
                  <div className="answer-key-edit-step">
                    <div className="p-3 bg-slate-50 border rounded-xl mb-3">
                      <span className="text-xxs font-bold uppercase tracking-wider text-muted block mb-1">Question</span>
                      <p className="text-sm font-semibold text-dark m-0 answer-key-question-text">
                        {answerKeyModal.question.questionText || 'MCQ Question'}
                      </p>
                    </div>

                    <div className="answer-key-comparison-grid mb-3">
                      <div className="p-3 rounded-xl border bg-slate-50">
                        <span className="text-xxs font-bold uppercase tracking-wider text-muted block mb-1">
                          Previous Correct Answer
                        </span>
                        <span className="text-xs text-slate-800 break-words">
                          {answerKeyModal.oldIndices.length > 0
                            ? answerKeyModal.oldIndices.map((idx, pos) => (
                                <span key={`${idx}-${pos}`}>
                                  {pos > 0 ? ', ' : null}
                                  <strong className="font-bold">{String.fromCharCode(65 + Number(idx))}.</strong>{' '}
                                  {formatOptionLabel(answerKeyModal.question, idx)}
                                </span>
                              ))
                            : 'Not specified'}
                        </span>
                      </div>
                      <div className="p-3 rounded-xl border bg-emerald-50 border-emerald-200">
                        <span className="text-xxs font-bold uppercase tracking-wider text-emerald-700 block mb-1">
                          New Correct Answer
                        </span>
                        <span className="text-xs text-emerald-900 break-words">
                          {answerKeyModal.selectedIndices.length > 0
                            ? answerKeyModal.selectedIndices.map((idx, pos) => (
                                <span key={`${idx}-${pos}`}>
                                  {pos > 0 ? ', ' : null}
                                  <strong className="font-bold">{String.fromCharCode(65 + Number(idx))}.</strong>{' '}
                                  {formatOptionLabel(answerKeyModal.question, idx)}
                                </span>
                              ))
                            : 'Select an option below'}
                        </span>
                      </div>
                    </div>

                    <span className="text-xs font-bold text-dark block mb-2">
                      Select New Correct {answerKeyModal.question.allowMultipleChoices ? 'Options' : 'Option'}:
                    </span>
                    <div className="answer-key-options-list">
                      {(answerKeyModal.question.options || []).map((opt, idx) => {
                        const isChecked = answerKeyModal.selectedIndices.includes(idx);
                        const labelText = formatOptionLabel(answerKeyModal.question, idx);
                        return (
                          <label
                            key={idx}
                            className={`answer-key-option-row ${isChecked ? 'selected' : ''}`}
                          >
                            <input
                              type={answerKeyModal.question.allowMultipleChoices ? 'checkbox' : 'radio'}
                              name="mcq-correct-key-edit"
                              checked={isChecked}
                              onChange={() => handleToggleAnswerKeyOption(idx)}
                            />
                            <span className="answer-key-opt-letter">{String.fromCharCode(65 + idx)}.</span>
                            <span className="answer-key-opt-text">{labelText}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}

                {answerKeyModal.step === 'confirm_scope' && (
                  <div className="answer-key-confirm-step">
                    <h4 className="text-sm font-bold text-dark mb-3">
                      Where should this corrected MCQ answer key be applied?
                    </h4>
                    <div className="answer-key-choice-stack">
                      <label className={`answer-key-choice-card ${answerKeyModal.scope === 'single' ? 'selected' : ''}`}>
                        <input
                          type="radio"
                          name="answer-key-scope"
                          checked={answerKeyModal.scope === 'single'}
                          onChange={() => {
                            setAnswerKeyError('');
                            setAnswerKeyModal((prev) => ({ ...prev, scope: 'single' }));
                          }}
                        />
                        <div>
                          <strong className="text-sm text-dark block">Only This Participant</strong>
                        </div>
                      </label>

                      <label className={`answer-key-choice-card ${answerKeyModal.scope === 'all' ? 'selected' : ''}`}>
                        <input
                          type="radio"
                          name="answer-key-scope"
                          checked={answerKeyModal.scope === 'all'}
                          onChange={() => {
                            setAnswerKeyError('');
                            setAnswerKeyModal((prev) => ({ ...prev, scope: 'all' }));
                          }}
                        />
                        <div>
                          <strong className="text-sm text-dark block">All Participants</strong>
                        </div>
                      </label>
                    </div>
                  </div>
                )}

                {answerKeyModal.step === 'confirm_evaluated' && (
                  <div className="answer-key-confirm-step">
                    <h4 className="text-sm font-bold text-dark mb-3">
                      Some participant answer sheets have already been checked/evaluated. Should their auto-graded MCQ marks for this question also be updated?
                    </h4>
                    <div className="answer-key-choice-stack">
                      <label className={`answer-key-choice-card ${answerKeyModal.updateEvaluated === true ? 'selected' : ''}`}>
                        <input
                          type="radio"
                          name="answer-key-eval-policy"
                          checked={answerKeyModal.updateEvaluated === true}
                          onChange={() => {
                            setAnswerKeyError('');
                            setAnswerKeyModal((prev) => ({ ...prev, updateEvaluated: true }));
                          }}
                        />
                        <div>
                          <strong className="text-sm text-dark block">Yes, Update Previously Evaluated Answer Sheets</strong>
                        </div>
                      </label>

                      <label className={`answer-key-choice-card ${answerKeyModal.updateEvaluated === false ? 'selected' : ''}`}>
                        <input
                          type="radio"
                          name="answer-key-eval-policy"
                          checked={answerKeyModal.updateEvaluated === false}
                          onChange={() => {
                            setAnswerKeyError('');
                            setAnswerKeyModal((prev) => ({ ...prev, updateEvaluated: false }));
                          }}
                        />
                        <div>
                          <strong className="text-sm text-dark block">No, Keep Previously Evaluated Answer Sheets Unchanged</strong>
                        </div>
                      </label>
                    </div>
                  </div>
                )}

                {answerKeyModal.step === 'confirm_published' && (
                  <div className="answer-key-confirm-step">
                    <h4 className="text-sm font-bold text-dark mb-3">
                      Some participant results have already been published. Should their auto-graded MCQ marks and published results also be updated?
                    </h4>
                    <div className="answer-key-choice-stack">
                      <label className={`answer-key-choice-card ${answerKeyModal.updatePublished === true ? 'selected' : ''}`}>
                        <input
                          type="radio"
                          name="answer-key-pub-policy"
                          checked={answerKeyModal.updatePublished === true}
                          onChange={() => {
                            setAnswerKeyError('');
                            setAnswerKeyModal((prev) => ({ ...prev, updatePublished: true }));
                          }}
                        />
                        <div>
                          <strong className="text-sm text-dark block">A. Yes, Update Published Results</strong>
                          <span className="text-xs text-muted">
                            Recalculate this auto-graded MCQ, update totals and percentages, keep results published, and record the previous marks in audit history.
                          </span>
                        </div>
                      </label>

                      <label className={`answer-key-choice-card ${answerKeyModal.updatePublished === false ? 'selected' : ''}`}>
                        <input
                          type="radio"
                          name="answer-key-pub-policy"
                          checked={answerKeyModal.updatePublished === false}
                          onChange={() => {
                            setAnswerKeyError('');
                            setAnswerKeyModal((prev) => ({ ...prev, updatePublished: false }));
                          }}
                        />
                        <div>
                          <strong className="text-sm text-dark block">B. No, Keep Published Results Unchanged</strong>
                          <span className="text-xs text-muted">
                            Keep all published results and marks unchanged, and apply the new key only to eligible unpublished submissions.
                          </span>
                        </div>
                      </label>
                    </div>
                  </div>
                )}
              </div>

              <div className="modal-footer-bar answer-key-modal-footer">
                {answerKeyModal.step === 'edit' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => setAnswerKeyModal(null)}
                      disabled={answerKeySaving}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleProceedFromEditStep}
                      disabled={answerKeySaving}
                    >
                      Save
                    </button>
                  </>
                )}

                {answerKeyModal.step === 'confirm_scope' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setAnswerKeyError('');
                        setAnswerKeyModal((prev) => ({ ...prev, step: 'edit' }));
                      }}
                      disabled={answerKeySaving}
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleConfirmScopeStep}
                      disabled={answerKeySaving || !answerKeyModal.scope}
                    >
                      {answerKeySaving ? 'Applying...' : 'Continue'}
                    </button>
                  </>
                )}

                {answerKeyModal.step === 'confirm_evaluated' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setAnswerKeyError('');
                        setAnswerKeyModal((prev) => ({ ...prev, step: 'confirm_scope' }));
                      }}
                      disabled={answerKeySaving}
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleConfirmEvaluatedStep}
                      disabled={answerKeySaving || answerKeyModal.updateEvaluated === null}
                    >
                      {answerKeySaving ? 'Applying...' : 'Continue'}
                    </button>
                  </>
                )}

                {answerKeyModal.step === 'confirm_published' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setAnswerKeyError('');
                        setAnswerKeyModal((prev) => ({
                          ...prev,
                          step: prev.evaluatedCount > 0 ? 'confirm_evaluated' : 'confirm_scope'
                        }));
                      }}
                      disabled={answerKeySaving}
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={handleConfirmPublishedStep}
                      disabled={answerKeySaving || answerKeyModal.updatePublished === null}
                    >
                      {answerKeySaving ? 'Updating Results...' : 'Confirm & Apply'}
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

      </div>
    </div>
  );
}
