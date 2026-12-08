const STORAGE_KEY = 'graviton-composer-drafts-v1';
const MAX_SAVED_DRAFTS = 60;
const MAX_STORED_DRAFT_CHARS = 16_000;
const PERSIST_DEBOUNCE_MS = 400;

export const DEFAULT_DRAFT_KEY = '__new__';

let memoryCache: Record<string, string> | null = null;
let persistTimer: number | null = null;
let lifecycleBound = false;

function loadStore(): Record<string, string> {
  if (memoryCache) return memoryCache;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const clean: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string' && v.length > 0) {
            clean[k] = v;
          }
        }
        memoryCache = clean;
        return memoryCache;
      }
    }
  } catch {
    // Ignore storage read / JSON errors
  }
  memoryCache = {};
  return memoryCache;
}

function flushPersistNow(): void {
  if (persistTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!memoryCache) return;
  const store = memoryCache;
  const keys = Object.keys(store);
  if (keys.length > MAX_SAVED_DRAFTS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_SAVED_DRAFTS)) {
      delete store[oldKey];
    }
  }
  try {
    const remainingKeys = Object.keys(store);
    if (remainingKeys.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      const serializable: Record<string, string> = {};
      for (const k of remainingKeys) {
        const v = store[k];
        if (v) serializable[k] = v.length > MAX_STORED_DRAFT_CHARS ? v.slice(0, MAX_STORED_DRAFT_CHARS) : v;
      }
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(serializable));
    }
  } catch {
    // Ignore storage quota / privacy mode errors; in-memory cache still persists across views
  }
}

function schedulePersist(): void {
  if (typeof window === 'undefined') return;
  if (!lifecycleBound) {
    lifecycleBound = true;
    window.addEventListener('pagehide', flushPersistNow);
    window.addEventListener('beforeunload', flushPersistNow);
  }
  if (persistTimer !== null) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(flushPersistNow, PERSIST_DEBOUNCE_MS);
}

export function draftKeyForSession(sessionId?: string | null): string {
  return sessionId || DEFAULT_DRAFT_KEY;
}

export function getComposerDraft(key: string): string {
  return loadStore()[key] ?? '';
}

export function setComposerDraft(key: string, text: string): void {
  const store = loadStore();
  if (!text) {
    if (!(key in store)) return;
    delete store[key];
    // Clearing a draft (e.g. on send/delete) flushes right away
    flushPersistNow();
    return;
  }
  // Refresh insertion order for LRU pruning
  delete store[key];
  store[key] = text;
  schedulePersist();
}

export function clearComposerDraft(key: string): void {
  setComposerDraft(key, '');
}
