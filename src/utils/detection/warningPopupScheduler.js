/**
 * Deterministic priority-queued popup scheduler for cheating warnings.
 * Guarantees:
 * - Only ONE popup visible at a time for popupDurationMs (default 2000ms).
 * - Concurrent confirmed warnings are queued by priority, never dropped.
 * - Repeated model callbacks for an already-visible or queued eventType are deduplicated.
 * - Resolved conditions are immediately removed from the queue.
 * - Full timer cleanup on dismiss, exam end, participant exit, or monitoring stop.
 */
export const createWarningPopupScheduler = ({
  popupDurationMs = 2000,
  onShow,
  onHide
} = {}) => {
  let currentPopup = null;
  let queue = [];
  let hideTimer = null;
  let disposed = false;

  const clearTimer = () => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const showNext = () => {
    if (disposed || currentPopup !== null || queue.length === 0) return;

    queue.sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99));
    const next = queue.shift();
    currentPopup = next;
    onShow?.(next, queue.slice(0, 2));

    clearTimer();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (disposed) return;
      currentPopup = null;
      onHide?.();
      showNext();
    }, popupDurationMs);
  };

  const enqueueWarnings = (warnings = []) => {
    if (disposed || !Array.isArray(warnings) || warnings.length === 0) return;

    for (const w of warnings) {
      if (!w?.eventType) continue;
      if (currentPopup?.eventType === w.eventType) continue;
      const existingIdx = queue.findIndex((q) => q.eventType === w.eventType);
      if (existingIdx >= 0) {
        queue[existingIdx] = w;
      } else {
        queue.push(w);
      }
    }

    if (currentPopup === null) {
      showNext();
    }
  };

  const syncActiveWarnings = (activeWarnings = []) => {
    if (disposed) return;
    const activeTypes = new Set((activeWarnings || []).map((w) => w.eventType));
    queue = queue.filter((q) => activeTypes.has(q.eventType));
  };

  const dismissCurrent = () => {
    if (disposed) return;
    clearTimer();
    currentPopup = null;
    onHide?.();
    showNext();
  };

  const clear = () => {
    clearTimer();
    currentPopup = null;
    queue = [];
    onHide?.();
  };

  const dispose = () => {
    disposed = true;
    clear();
  };

  return {
    enqueueWarnings,
    syncActiveWarnings,
    dismissCurrent,
    clear,
    dispose,
    getState: () => ({
      currentPopup,
      queue: [...queue],
      disposed
    })
  };
};
