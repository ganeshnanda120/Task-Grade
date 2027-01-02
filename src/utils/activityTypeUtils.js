export const ACTIVITY_PURPOSE_OPTIONS = ['Exam', 'Assignment', 'Homework', 'Custom'];

/**
 * Returns the user-facing activity type label.
 * - Custom activities display their trimmed customPurposeName (never generic "Custom" once named).
 * - Legacy "Other" / "Others" values map cleanly to "Homework".
 */
export const getActivityTypeDisplayLabel = (activity) => {
  if (!activity) return 'Exam';
  const rawPurpose = String(activity.purpose || 'Exam').trim();
  const lower = rawPurpose.toLowerCase();

  if (lower === 'custom') {
    const customName = String(activity.customPurposeName || '').trim();
    return customName || 'Custom';
  }
  if (lower === 'other' || lower === 'others') {
    return 'Homework';
  }
  return rawPurpose || 'Exam';
};

/**
 * Normalizes a purpose value for category filtering (maps legacy Other/Others to Homework).
 */
export const getNormalizedPurposeCategory = (activity) => {
  const raw = String(activity?.purpose || 'Exam').trim();
  const lower = raw.toLowerCase();
  if (lower === 'other' || lower === 'others') return 'Homework';
  if (lower === 'exam') return 'Exam';
  if (lower === 'assignment') return 'Assignment';
  if (lower === 'homework') return 'Homework';
  if (lower === 'custom') return 'Custom';
  return raw || 'Exam';
};
