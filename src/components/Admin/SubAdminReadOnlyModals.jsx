import { normalizeActivityQuestions } from '../../utils/questionUtils';

/**
 * Read-only Participation Form preview modal for sub-admins in the Complete list.
 */
export function SubAdminFormPreviewModal({ activity, onClose }) {
  if (!activity) return null;
  const fields = Array.isArray(activity.participantForm) ? activity.participantForm : [];

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header-bar flex-between align-center">
          <div>
            <span className="preview-mode-tag">READ-ONLY PREVIEW</span>
            <h3 className="modal-title-text m-0 mt-1">
              {activity.title || 'Untitled Activity'} — Participation Form
            </h3>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="modal-body-content py-3" style={{ maxHeight: '65vh', overflowY: 'auto' }}>
          {fields.length === 0 ? (
            <p className="text-sm text-muted">No participant form fields configured.</p>
          ) : (
            <div className="flex flex-col gap-3">
              {fields.map((field, idx) => (
                <div
                  key={field.id || idx}
                  className="p-3 rounded-lg border"
                  style={{ borderColor: 'var(--border-color)', background: 'var(--bg-subtle, rgba(148,163,184,0.06))' }}
                >
                  <div className="flex-between align-center gap-2 flex-wrap">
                    <strong className="text-sm text-dark" style={{ wordBreak: 'break-word' }}>
                      {idx + 1}. {field.label || 'Untitled Field'}
                    </strong>
                    <span className={`badge text-xs ${field.isOptional ? 'badge-outline' : 'badge-primary'}`}>
                      {field.isOptional ? 'Optional' : 'Required'}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="modal-footer-bar flex-end pt-3 border-top">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Read-only View Edits modal for Edit-permitted sub-admins in the Complete list.
 * Displays ONLY the sections genuinely edited by this sub-admin, showing complete current content.
 */
export function SubAdminViewEditsModal({ activity, editedSections = [], onClose }) {
  if (!activity) return null;
  const normalized = normalizeActivityQuestions(activity);
  const editedSet = new Set(Array.isArray(editedSections) ? editedSections : []);
  const hasBasic = editedSet.has('basicInfo');
  const hasQuestions = editedSet.has('questions');
  const hasForm = editedSet.has('participantForm');

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card wide-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header-bar flex-between align-center">
          <div>
            <span className="preview-mode-tag">READ-ONLY EDIT HISTORY</span>
            <h3 className="modal-title-text m-0 mt-1">
              Your Edited Sections — {activity.title || 'Untitled Activity'}
            </h3>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>

        <div className="modal-body-content py-3" style={{ maxHeight: '68vh', overflowY: 'auto' }}>
          {!hasBasic && !hasQuestions && !hasForm ? (
            <div className="p-4 text-center">
              <p className="text-sm text-muted m-0">
                No sections were modified by you on this activity.
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {hasBasic && (
                <div className="p-4 rounded-xl border" style={{ borderColor: 'var(--border-color)' }}>
                  <div className="flex-between align-center mb-3 flex-wrap gap-2">
                    <h4 className="m-0 text-base font-bold text-dark">Basic Information</h4>
                    <span className="badge badge-primary text-xs">Edited by You</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
                    <div><strong>Title:</strong> {activity.title || 'Untitled Activity'}</div>
                    <div><strong>Purpose:</strong> {activity.purpose || 'Exam'}</div>
                    {activity.institutionName && (
                      <div><strong>Institution:</strong> {activity.institutionName}</div>
                    )}
                    {activity.subject && (
                      <div><strong>Subject:</strong> {activity.subject}</div>
                    )}
                    {activity.totalMarks !== undefined && activity.totalMarks !== '' && (
                      <div><strong>Total Marks:</strong> {activity.totalMarks}</div>
                    )}
                    <div>
                      <strong>Start Time:</strong>{' '}
                      {activity.startTime ? new Date(activity.startTime).toLocaleString() : 'Not Set'}
                    </div>
                    <div>
                      <strong>End Time:</strong>{' '}
                      {activity.endTime ? new Date(activity.endTime).toLocaleString() : 'Not Set'}
                    </div>
                    <div>
                      <strong>Participant Limit:</strong> {activity.participantLimit || 100}
                    </div>
                  </div>
                </div>
              )}

              {hasQuestions && (
                <div className="p-4 rounded-xl border" style={{ borderColor: 'var(--border-color)' }}>
                  <div className="flex-between align-center mb-3 flex-wrap gap-2">
                    <h4 className="m-0 text-base font-bold text-dark">Questions</h4>
                    <span className="badge badge-primary text-xs">Edited by You</span>
                  </div>
                  {normalized.allQuestions.length === 0 ? (
                    <p className="text-sm text-muted m-0">No questions saved.</p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {normalized.allQuestions.map((q, idx) => (
                        <div
                          key={q.id || idx}
                          className="p-3 rounded-lg border"
                          style={{ borderColor: 'var(--border-color)' }}
                        >
                          <div className="flex-between align-center gap-2 flex-wrap mb-1">
                            <span className="text-xs font-bold text-primary uppercase">
                              Q{idx + 1} • {(q.type || 'question').toUpperCase()}
                            </span>
                            {q.marks !== undefined && q.marks !== '' && (
                              <span className="text-xs font-semibold text-muted">{q.marks} Marks</span>
                            )}
                          </div>
                          <p className="text-sm text-dark m-0" style={{ wordBreak: 'break-word' }}>
                            {q.questionText || '(Attachment / Upload Question)'}
                          </p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {hasForm && (
                <div className="p-4 rounded-xl border" style={{ borderColor: 'var(--border-color)' }}>
                  <div className="flex-between align-center mb-3 flex-wrap gap-2">
                    <h4 className="m-0 text-base font-bold text-dark">Participation Form</h4>
                    <span className="badge badge-primary text-xs">Edited by You</span>
                  </div>
                  {(activity.participantForm || []).length === 0 ? (
                    <p className="text-sm text-muted m-0">No fields configured.</p>
                  ) : (
                    <div className="flex flex-col gap-2">
                      {(activity.participantForm || []).map((field, idx) => (
                        <div
                          key={field.id || idx}
                          className="flex-between align-center p-2 rounded border text-sm"
                          style={{ borderColor: 'var(--border-color)' }}
                        >
                          <span>{idx + 1}. {field.label || 'Untitled Field'}</span>
                          <span className="text-xs text-muted">
                            {field.isOptional ? 'Optional' : 'Required'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer-bar flex-end pt-3 border-top">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
