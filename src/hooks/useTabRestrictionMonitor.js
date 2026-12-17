import { useEffect, useRef } from 'react';

/**
 * Monitors browser tab switches, window minimize, pagehide, and exit events.
 * Uses document.visibilitychange as the primary reliable signal and applies
 * deduplication + cooldown so simultaneous events never trigger twice.
 */
export function useTabRestrictionMonitor({
  enabled = false,
  onTabChangeOrExit,
  onBeforeUnloadSave
}) {
  const lastTriggerRef = useRef(0);
  const processingRef = useRef(false);
  const blurTimerRef = useRef(null);
  const callbackRef = useRef(onTabChangeOrExit);
  const unloadSaveRef = useRef(onBeforeUnloadSave);

  useEffect(() => {
    callbackRef.current = onTabChangeOrExit;
  }, [onTabChangeOrExit]);

  useEffect(() => {
    unloadSaveRef.current = onBeforeUnloadSave;
  }, [onBeforeUnloadSave]);

  useEffect(() => {
    if (!enabled) return () => {};

    const triggerOnce = (reason) => {
      const now = Date.now();
      if (processingRef.current || now - lastTriggerRef.current < 1500) {
        return;
      }
      processingRef.current = true;
      lastTriggerRef.current = now;

      Promise.resolve(callbackRef.current?.(reason)).finally(() => {
        setTimeout(() => {
          processingRef.current = false;
        }, 800);
      });
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (blurTimerRef.current) {
          clearTimeout(blurTimerRef.current);
          blurTimerRef.current = null;
        }
        triggerOnce('visibilitychange');
      }
    };

    const handlePageHide = () => {
      if (unloadSaveRef.current) {
        unloadSaveRef.current();
      }
      triggerOnce('pagehide');
    };

    const handleBeforeUnload = () => {
      if (unloadSaveRef.current) {
        unloadSaveRef.current();
      }
    };

    const handleBlur = () => {
      // Do not treat brief OS/permission/accessibility focus shifts as confirmed tab changes
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
      blurTimerRef.current = setTimeout(() => {
        if (document.hidden || !document.hasFocus()) {
          triggerOnce('window_blur');
        }
      }, 450);
    };

    const handleFocus = () => {
      if (blurTimerRef.current) {
        clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);
    window.addEventListener('beforeunload', handleBeforeUnload);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);

    return () => {
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
    };
  }, [enabled]);
}
