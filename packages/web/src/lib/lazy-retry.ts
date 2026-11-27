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

let lazyGeneration = 0;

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
 * 1. Automatically retries transient chunk fetch failures (e.g. while a rebuild is mid-flight).
 * 2. Keeps the `React.lazy` handle stable across Suspense retries (so final rejections propagate
 *    immediately to `ErrorBoundary`) while allowing explicit recovery via `resetFailedLazyModules()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  loader: () => Promise<{ default: T }>,
  retryDelaysMs: readonly number[] = [250, 750],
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
        if (!isChunkLoadError(err) || attempt === retryDelaysMs.length) {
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
