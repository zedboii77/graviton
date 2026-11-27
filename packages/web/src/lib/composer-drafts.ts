const STORAGE_KEY = 'graviton-composer-drafts-v1';
const MAX_SAVED_DRAFTS = 60;

export const DEFAULT_DRAFT_KEY = '__new__';

let memoryCache: Record<string, string> | null = null;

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

function persistStore(store: Record<string, string>): void {
  const keys = Object.keys(store);
  if (keys.length > MAX_SAVED_DRAFTS) {
    for (const oldKey of keys.slice(0, keys.length - MAX_SAVED_DRAFTS)) {
      delete store[oldKey];
    }
  }
  try {
    if (Object.keys(store).length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    }
  } catch {
    // Ignore storage quota / privacy mode errors; in-memory cache still persists across views
  }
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
  } else {
    // Refresh insertion order for LRU pruning
    delete store[key];
    store[key] = text;
  }
  persistStore(store);
}

export function clearComposerDraft(key: string): void {
  setComposerDraft(key, '');
}
