import { useEffect, useRef } from 'react';

export const FOCUS_EVENT_TYPES = {
  TAB_SWITCHED: 'TAB_SWITCHED',
  WINDOW_FOCUS_LOST: 'WINDOW_FOCUS_LOST',
  WINDOW_FOCUS_RESTORED: 'WINDOW_FOCUS_RESTORED'
};

/**
 * Pure coordinator for deduplicating simultaneous browser focus/visibility events
 * (e.g. window.blur + document.visibilitychange for the same app/tab switch).
 */
export const createFocusEventCoordinator = ({
  cooldownMs = 1500,
  onFocusLost,
  onFocusRestored
} = {}) => {
  let isAway = false;
  let lastLostAtMs = -Infinity;

  const handleFocusLost = (eventType, nowMs = Date.now()) => {
    if (isAway) {
      return { triggered: false, reason: 'already_away' };
    }
    if (nowMs - lastLostAtMs < cooldownMs) {
      isAway = true;
      return { triggered: false, reason: 'cooldown_deduplicated' };
    }
    isAway = true;
    lastLostAtMs = nowMs;
    const payload = {
      eventType,
      timestamp: nowMs
    };
    onFocusLost?.(payload);
    return { triggered: true, payload };
  };

  const handleFocusRestored = (nowMs = Date.now()) => {
    if (!isAway) {
      return { triggered: false, reason: 'already_focused' };
    }
    isAway = false;
    const payload = {
      eventType: FOCUS_EVENT_TYPES.WINDOW_FOCUS_RESTORED,
      timestamp: nowMs
    };
    onFocusRestored?.(payload);
    return { triggered: true, payload };
  };

  return {
    handleFocusLost,
    handleFocusRestored,
    isAway: () => isAway
  };
};

/**
 * Monitors browser tab switches, application switching (window.blur / !document.hasFocus()),
 * window minimize, pagehide/pageshow, fullscreen exit, and focus restoration.
 * Prevents duplicate incidents when blur and visibilitychange describe the same event.
 */
export function useTabRestrictionMonitor({
  enabled = false,
  onTabChangeOrExit,
  onFocusRestored,
  onBeforeUnloadSave
}) {
  const blurTimerRef = useRef(null);
  const callbackRef = useRef(onTabChangeOrExit);
  const restoredCallbackRef = useRef(onFocusRestored);
  const unloadSaveRef = useRef(onBeforeUnloadSave);

  useEffect(() => {
    callbackRef.current = onTabChangeOrExit;
  }, [onTabChangeOrExit]);

  useEffect(() => {
    restoredCallbackRef.current = onFocusRestored;
  }, [onFocusRestored]);

  useEffect(() => {
    unloadSaveRef.current = onBeforeUnloadSave;
  }, [onBeforeUnloadSave]);

  useEffect(() => {
    if (!enabled) return () => {};

    let processing = false;
    const coordinator = createFocusEventCoordinator({
      cooldownMs: 1500,
      onFocusLost: (payload) => {
        if (processing) return;
        processing = true;
        Promise.resolve(callbackRef.current?.(payload.eventType, payload)).finally(() => {
          setTimeout(() => {
            processing = false;
          }, 800);
        });
      },
      onFocusRestored: (payload) => {
        restoredCallbackRef.current?.(payload);
      }
    });

    const clearBlurTimer = () => {
      if (blurTimerRef.current) {
        clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
    };

    const isPageActiveAndFocused = () =>
      !document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus());

    const handleVisibilityChange = () => {
      if (document.hidden) {
        clearBlurTimer();
        coordinator.handleFocusLost(FOCUS_EVENT_TYPES.TAB_SWITCHED, Date.now());
      } else if (isPageActiveAndFocused()) {
        clearBlurTimer();
        coordinator.handleFocusRestored(Date.now());
      }
    };

    const handlePageHide = () => {
      clearBlurTimer();
      if (unloadSaveRef.current) {
        unloadSaveRef.current();
      }
      coordinator.handleFocusLost(FOCUS_EVENT_TYPES.TAB_SWITCHED, Date.now());
    };

    const handlePageShow = () => {
      clearBlurTimer();
      if (isPageActiveAndFocused()) {
        coordinator.handleFocusRestored(Date.now());
      }
    };

    const handleBeforeUnload = () => {
      if (unloadSaveRef.current) {
        unloadSaveRef.current();
      }
    };

    const handleBlur = () => {
      clearBlurTimer();
      // Short debounce avoids transient OS/permission-prompt focus blips, while reliably
      // catching desktop app switches, browser window switches, and minimizations.
      blurTimerRef.current = setTimeout(() => {
        if (document.hidden) {
          coordinator.handleFocusLost(FOCUS_EVENT_TYPES.TAB_SWITCHED, Date.now());
        } else if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
          coordinator.handleFocusLost(FOCUS_EVENT_TYPES.WINDOW_FOCUS_LOST, Date.now());
        }
      }, 300);
    };

    const handleFocus = () => {
      clearBlurTimer();
      if (isPageActiveAndFocused()) {
        coordinator.handleFocusRestored(Date.now());
      }
    };

    const handleFullscreenChange = () => {
      if (!document.fullscreenElement && (document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus()))) {
        clearBlurTimer();
        coordinator.handleFocusLost(FOCUS_EVENT_TYPES.WINDOW_FOCUS_LOST, Date.now());
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);

    return () => {
      clearBlurTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
    };
  }, [enabled]);
}
