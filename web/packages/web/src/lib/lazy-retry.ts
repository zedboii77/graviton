import {
  createElement,
  lazy,
  type ComponentProps,
  type ComponentType,
  type LazyExoticComponent,
} from 'react';

const CHUNK_ERROR_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /failed to load module script/i,
  /loading chunk [\w-]+ failed/i,
  /loading css chunk [\w-]+ failed/i,
  /unable to preload css/i,
  /dynamically imported module/i,
];

const CHUNK_RELOAD_GUARD_KEY = 'graviton:chunk-reload-guard';
const CHUNK_RELOAD_COOLDOWN_MS = 60_000;

let lazyGeneration = 0;
let inFlightRecovery: Promise<boolean> | null = null;

interface ReloadGuardRecord {
  entry: string;
  ts: number;
}

function getCurrentEntryScriptSrc(): string | null {
  if (typeof document === 'undefined') return null;
  const scripts = document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]');
  for (const script of scripts) {
    const src = script.getAttribute('src');
    if (src && src.includes('/assets/')) {
      return src;
    }
  }
  return null;
}

function extractEntryScriptSrc(html: string): string | null {
  const scriptTagRe = /<script\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = scriptTagRe.exec(html)) !== null) {
    const tag = match[0];
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (srcMatch?.[1]?.includes('/assets/')) {
      return srcMatch[1];
    }
  }
  return null;
}

function readReloadGuard(): ReloadGuardRecord | null {
  try {
    const raw = window.sessionStorage.getItem(CHUNK_RELOAD_GUARD_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ReloadGuardRecord>;
    if (typeof parsed.entry === 'string' && typeof parsed.ts === 'number') {
      return { entry: parsed.entry, ts: parsed.ts };
    }
  } catch {
    // Ignore storage errors (private browsing / restricted storage)
  }
  return null;
}

/** Clears the automatic chunk-reload loop guard (e.g. after a manual reload or clean boot). */
export function clearChunkReloadGuard(): void {
  try {
    window.sessionStorage.removeItem(CHUNK_RELOAD_GUARD_KEY);
  } catch {
    // Ignore storage errors
  }
}

/**
 * Call on app boot: if a previous automatic reload successfully landed on the new
 * entry bundle, clear the guard so future deployments in this tab can also recover.
 */
export function reconcileChunkReloadGuardOnBoot(): void {
  const guard = readReloadGuard();
  if (!guard) return;
  const currentEntry = getCurrentEntryScriptSrc();
  if (currentEntry === guard.entry || Date.now() - guard.ts >= CHUNK_RELOAD_COOLDOWN_MS) {
    clearChunkReloadGuard();
  }
}

/**
 * Checks whether the server is serving a newer production `index.html` entry bundle
 * than the currently running page. If confirmed — and we have not already reloaded
 * for that target bundle recently — triggers a single automatic `window.location.reload()`.
 *
 * Returns `true` when a reload was triggered, `false` otherwise (offline/transient error,
 * dev server, same build, or reload guard already tripped).
 */
export function attemptChunkReloadRecovery(): Promise<boolean> {
  if (inFlightRecovery) return inFlightRecovery;

  inFlightRecovery = (async () => {
    const currentEntry = getCurrentEntryScriptSrc();
    if (!currentEntry || typeof fetch !== 'function') return false;

    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch('/', {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'text/html' },
        signal: controller.signal,
      });
      if (!res.ok) return false;
      const html = await res.text();
      const serverEntry = extractEntryScriptSrc(html);
      if (!serverEntry || serverEntry === currentEntry) {
        return false;
      }

      const guard = readReloadGuard();
      if (guard && guard.entry === serverEntry && Date.now() - guard.ts < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }

      try {
        window.sessionStorage.setItem(
          CHUNK_RELOAD_GUARD_KEY,
          JSON.stringify({ entry: serverEntry, ts: Date.now() } satisfies ReloadGuardRecord),
        );
      } catch {
        // Proceed with reload even if sessionStorage is unavailable
      }

      window.location.reload();
      return true;
    } catch {
      return false;
    } finally {
      window.clearTimeout(timer);
      inFlightRecovery = null;
    }
  })();

  return inFlightRecovery;
}

/**
 * Advances the generation counter so any previously rejected `lazyWithRetry` components
 * create a fresh `React.lazy` handle on their next mount instead of replaying a cached rejection.
 */
export function resetFailedLazyModules(): void {
  lazyGeneration += 1;
}

/**
 * Returns true when an error came from a failed dynamic ES module / Vite chunk fetch
 * (for example after `packages/web` was rebuilt while the tab was still open, or on a brief disconnect).
 */
export function isChunkLoadError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'object' && 'name' in error && (error as { name?: unknown }).name === 'ChunkLoadError') {
    return true;
  }
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error);
  return CHUNK_ERROR_PATTERNS.some((re) => re.test(msg));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Drop-in replacement for `React.lazy` that:
 * 1. Automatically retries transient chunk fetch failures (e.g. mobile network blips or mid-flight rebuilds).
 * 2. Detects genuine app updates by checking `/` for a newer entry script and triggers a
 *    single loop-safe `window.location.reload()` before surfacing an ErrorBoundary.
 * 3. Keeps the `React.lazy` handle stable across Suspense retries (so final rejections propagate
 *    immediately to `ErrorBoundary`) while allowing explicit recovery via `resetFailedLazyModules()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
  retryDelaysMs: readonly number[] = [250, 750, 1500],
): ComponentType<ComponentProps<T>> {
  let resolved: T | null = null;
  let cachedGen = -1;
  let cachedLazy: LazyExoticComponent<T> | null = null;

  const loadWithRetries = async (): Promise<{ default: T }> => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
      try {
        const mod = await loader();
        resolved = mod.default;
        return mod;
      } catch (err) {
        lastError = err;
        if (!isChunkLoadError(err)) {
          throw err;
        }
        if (attempt === retryDelaysMs.length) {
          const reloading = await attemptChunkReloadRecovery();
          if (reloading) {
            // Keep Suspense pending briefly while the browser navigates to the reloaded page
            // so the user does not see an error card flash before reload completes.
            await sleep(4000);
          }
          throw err;
        }
        await sleep(retryDelaysMs[attempt]);
      }
    }
    throw lastError;
  };

  function LazyRetryWrapper(props: ComponentProps<T>) {
    if (resolved) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return createElement(resolved, props as any);
    }
    if (!cachedLazy || cachedGen !== lazyGeneration) {
      cachedGen = lazyGeneration;
      cachedLazy = lazy(loadWithRetries);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return createElement(cachedLazy, props as any);
  }

  return LazyRetryWrapper;
}
