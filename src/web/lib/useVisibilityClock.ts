import { useEffect, useRef, useState } from 'react';

export function isPageVisible(): boolean {
  return typeof document === 'undefined' || !document.hidden;
}

/**
 * Computes the current wall-clock timestamp only when `enabled` is true and
 * pauses ticks while the tab is hidden (`document.hidden`), snapping to the
 * current time immediately when the tab becomes visible again.
 */
export function useVisibilityClock(enabled: boolean, intervalMs: number): number {
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (!enabled) return;

    let timerId: number | null = null;

    const clearTimer = (): void => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = (): void => {
      if (timerId !== null || !isPageVisible()) return;
      timerId = window.setInterval(() => {
        if (isPageVisible()) {
          setNowMs(Date.now());
        }
      }, intervalMs);
    };

    const handleVisibility = (): void => {
      if (isPageVisible()) {
        setNowMs(Date.now());
        startTimer();
      } else {
        clearTimer();
      }
    };

    setNowMs(Date.now());
    startTimer();
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [enabled, intervalMs]);

  return nowMs;
}

/**
 * Runs `callback` on an interval only while the page is visible and `enabled` is true.
 * Invokes `callback` once immediately when returning to the foreground after being hidden.
 */
export function useVisibleInterval(
  callback: () => void,
  intervalMs: number,
  enabled: boolean
): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    if (!enabled) return;

    let timerId: number | null = null;
    let wasHidden = !isPageVisible();

    const clearTimer = (): void => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
    };

    const startTimer = (): void => {
      if (timerId !== null || !isPageVisible()) return;
      timerId = window.setInterval(() => {
        if (isPageVisible()) {
          callbackRef.current();
        }
      }, intervalMs);
    };

    const handleVisibility = (): void => {
      if (isPageVisible()) {
        if (wasHidden) {
          wasHidden = false;
          callbackRef.current();
        }
        startTimer();
      } else {
        wasHidden = true;
        clearTimer();
      }
    };

    startTimer();
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      clearTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [intervalMs, enabled]);
}
