import { useEffect, useRef } from 'react';

export type AppResumeReason = 'visible' | 'focus' | 'bfcache' | 'resume' | 'online' | 'wake';

export interface AppResumeEvent {
  reason: AppResumeReason;
  /**
   * True for definite background/suspension/network transitions (`visible`, `bfcache`,
   * `resume`, `online`, `wake`) where WebSocket liveness should always be actively probed.
   */
  strong: boolean;
  /** Best-effort duration in ms the page was hidden, blurred, or suspended. */
  awayMs: number;
}

const STRONG_DEDUP_MS = 400;
const FOCUS_AFTER_STRONG_SUPPRESS_MS = 1_000;
const FOCUS_MIN_BLUR_MS = 1_500;
const FOCUS_MIN_INTERVAL_MS = 3_000;
const WAKE_TICK_MS = 10_000;
const WAKE_JUMP_THRESHOLD_MS = 25_000;

/**
 * Subscribes to all desktop and mobile browser foreground/resume signals:
 * - `document` `visibilitychange` (tab switch, mobile app switch, screen lock/unlock, PWA resume)
 * - `window` `pageshow` (`persisted === true` for iOS Safari / Android Chrome bfcache restores)
 * - `document` `resume` (Chrome Page Lifecycle API unfreeze)
 * - `window` `online` (Wi-Fi <-> cellular switch, wake from airplane/sleep)
 * - `window` `focus` (desktop multi-window, iPad Split View, Android multi-window)
 * - Timer clock-jump detection (catches iOS standalone PWA / mobile WebView OS suspension
 *   when screen lock/unlock happens without firing `visibilitychange`)
 */
export function subscribeAppResume(listener: (event: AppResumeEvent) => void): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  let hiddenAt: number | null = document.visibilityState === 'hidden' ? Date.now() : null;
  let blurredAt: number | null = null;
  let lastEmitAt = Date.now();
  let lastStrongEmitAt = 0;
  let lastTickAt = Date.now();

  const emit = (reason: AppResumeReason, strong: boolean, awayMs: number) => {
    const now = Date.now();
    if (strong) {
      // Allow `online` through even immediately after `visible` because mobile radios often
      // reconnect a few hundred ms after screen wake, right after an initial fetch may fail.
      if (reason !== 'online' && now - lastStrongEmitAt < STRONG_DEDUP_MS) {
        return;
      }
      lastStrongEmitAt = now;
      lastEmitAt = now;
      listener({ reason, strong: true, awayMs });
      return;
    }

    // Soft `focus`: avoid duplicate burst right after `visibilitychange`/`pageshow`.
    if (now - lastStrongEmitAt < FOCUS_AFTER_STRONG_SUPPRESS_MS) {
      return;
    }
    if (awayMs < FOCUS_MIN_BLUR_MS && now - lastEmitAt < FOCUS_MIN_INTERVAL_MS) {
      return;
    }
    lastEmitAt = now;
    listener({ reason, strong: false, awayMs });
  };

  const onVisibilityChange = () => {
    const now = Date.now();
    if (document.visibilityState === 'hidden') {
      if (hiddenAt === null) hiddenAt = now;
      return;
    }
    const awayMs = hiddenAt !== null ? Math.max(0, now - hiddenAt) : 0;
    hiddenAt = null;
    blurredAt = null;
    lastTickAt = now;
    emit('visible', true, awayMs);
  };

  const onPageShow = (ev: PageTransitionEvent) => {
    if (!ev.persisted) return;
    const now = Date.now();
    const since = hiddenAt ?? blurredAt;
    const awayMs = since !== null ? Math.max(0, now - since) : 0;
    hiddenAt = null;
    blurredAt = null;
    lastTickAt = now;
    emit('bfcache', true, awayMs);
  };

  const onFreezeResume = () => {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    const since = hiddenAt ?? blurredAt;
    const awayMs = since !== null ? Math.max(0, now - since) : 0;
    hiddenAt = null;
    blurredAt = null;
    lastTickAt = now;
    emit('resume', true, awayMs);
  };

  const onOnline = () => {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    const since = hiddenAt ?? blurredAt;
    const awayMs = since !== null ? Math.max(0, now - since) : 0;
    lastTickAt = now;
    emit('online', true, awayMs);
  };

  const onBlur = () => {
    if (blurredAt === null) {
      blurredAt = Date.now();
    }
  };

  const onFocus = () => {
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    const awayMs = blurredAt !== null ? Math.max(0, now - blurredAt) : 0;
    blurredAt = null;
    lastTickAt = now;
    emit('focus', false, awayMs);
  };

  const wakeInterval = window.setInterval(() => {
    const now = Date.now();
    const gap = now - lastTickAt;
    lastTickAt = now;
    if (document.visibilityState === 'hidden') return;
    if (gap >= WAKE_JUMP_THRESHOLD_MS) {
      emit('wake', true, Math.max(0, gap - WAKE_TICK_MS));
    }
  }, WAKE_TICK_MS);

  document.addEventListener('visibilitychange', onVisibilityChange);
  document.addEventListener('resume', onFreezeResume);
  window.addEventListener('pageshow', onPageShow);
  window.addEventListener('online', onOnline);
  window.addEventListener('blur', onBlur);
  window.addEventListener('focus', onFocus);

  return () => {
    window.clearInterval(wakeInterval);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    document.removeEventListener('resume', onFreezeResume);
    window.removeEventListener('pageshow', onPageShow);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
  };
}

/** React hook wrapper around `subscribeAppResume` with always-fresh callback semantics. */
export function useAppResume(onResume: (event: AppResumeEvent) => void): void {
  const cbRef = useRef(onResume);
  cbRef.current = onResume;

  useEffect(() => {
    return subscribeAppResume((event) => cbRef.current(event));
  }, []);
}
