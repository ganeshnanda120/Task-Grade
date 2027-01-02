import { getGlobalDefaultNegativeMark } from '../../utils/negativeMarkingUtils';

/**
 * Reusable question-level Negative Marking input shared by MCQ, Written, and Upload editors.
 * - When global negative marking is ON: renders the override input (blank uses global default; explicit 0 overrides).
 * - When global negative marking is OFF: renders blue "+Add negative marking" text; clicking reveals input + X button.
 */
export default function QuestionNegativeMarkingField({
  formData,
  questionType = 'mcq',
  value,
  isActive,
  onToggleActive,
  onChange,
  inputId = 'question-negative-mark'
}) {
  const globalEnabled = Boolean(formData?.enableNegativeMarking);
  const globalDefault = getGlobalDefaultNegativeMark(formData, questionType);

  if (!globalEnabled && !isActive) {
    return (
      <div className="question-neg-add-wrap mt-2">
        <button
          type="button"
          className="btn-add-neg-marking"
          onClick={() => onToggleActive(true)}
        >
          +Add negative marking
        </button>
      </div>
    );
  }

  return (
    <div className="form-group mb-0 question-neg-field-wrap">
      <label className="form-label font-semibold text-sm" htmlFor={inputId}>
        Negative Marks <span className="optional-tag">(Optional)</span>
      </label>
      <div className="question-neg-input-row">
        <input
          id={inputId}
          type="text"
          className="form-input mcq-marks-input"
          inputMode="decimal"
          placeholder={
            globalEnabled && globalDefault !== null
              ? `Default: ${globalDefault}`
              : 'e.g. 0 or 0.5'
          }
          value={value}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === '' || /^\d*\.?\d*$/.test(raw)) {
              onChange(raw);
            }
          }}
        />
        {!globalEnabled && (
          <button
            type="button"
            className="btn-remove-neg-marking"
            aria-label="Remove negative marking"
            title="Remove negative marking"
            onClick={() => {
              onChange('');
              onToggleActive(false);
            }}
          >
            ×
          </button>
        )}
      </div>
      {globalEnabled && (
        <span className="text-xs text-muted block mt-1">
          {globalDefault !== null
            ? `Global default: ${globalDefault} (enter 0 to disable for this question)`
            : 'Leave blank for 0, or enter a custom deduction'}
        </span>
      )}
    </div>
  );
}
