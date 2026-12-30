const STORAGE_KEY = 'graviton-composer-drafts-v1';
const INFLIGHT_STORAGE_KEY = 'graviton-composer-inflight-v1';
const MAX_SAVED_DRAFTS = 60;
const MAX_STORED_DRAFT_CHARS = 16_000;
const PERSIST_DEBOUNCE_MS = 400;

export const DEFAULT_DRAFT_KEY = '__new__';

interface InFlightDraftEntry {
  token: string;
  text: string;
}

let memoryCache: Record<string, string> | null = null;
let inFlightCache: Record<string, InFlightDraftEntry[]> = {};
const recoveredInFlightByKey = new Map<string, string>();
let persistTimer: number | null = null;
let lifecycleBound = false;
let inFlightSeq = 1;

function persistInFlightNow(): void {
  try {
    const keys = Object.keys(inFlightCache);
    if (keys.length === 0) {
      window.localStorage.removeItem(INFLIGHT_STORAGE_KEY);
      return;
    }
    const serializable: Record<string, InFlightDraftEntry[]> = {};
    for (const k of keys) {
      const entries = inFlightCache[k];
      if (entries && entries.length > 0) {
        serializable[k] = entries.map((e) => ({
          token: e.token,
          text: e.text.length > MAX_STORED_DRAFT_CHARS ? e.text.slice(0, MAX_STORED_DRAFT_CHARS) : e.text,
        }));
      }
    }
    if (Object.keys(serializable).length === 0) {
      window.localStorage.removeItem(INFLIGHT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(INFLIGHT_STORAGE_KEY, JSON.stringify(serializable));
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function loadStore(): Record<string, string> {
  if (memoryCache) return memoryCache;
  const clean: Record<string, string> = {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string' && v.length > 0) {
            clean[k] = v;
          }
        }
      }
    }
  } catch {
    // Ignore storage read / JSON errors
  }

  // Recover any drafts left in-flight when the page was refreshed or closed mid-upload.
  let recoveredAny = false;
  try {
    const rawInFlight = window.localStorage.getItem(INFLIGHT_STORAGE_KEY);
    if (rawInFlight) {
      const parsed: unknown = JSON.parse(rawInFlight);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, entries] of Object.entries(parsed as Record<string, unknown>)) {
          if (!Array.isArray(entries) || entries.length === 0) continue;
          const last = entries[entries.length - 1] as { text?: unknown } | undefined;
          const text = typeof last?.text === 'string' ? last.text : '';
          if (text.trim().length > 0 && !clean[k]) {
            clean[k] = text;
            recoveredInFlightByKey.set(k, text);
            recoveredAny = true;
          }
        }
      }
      window.localStorage.removeItem(INFLIGHT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage read / JSON errors
  }

  memoryCache = clean;
  if (recoveredAny) {
    flushPersistNow();
  }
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
  recoveredInFlightByKey.delete(key);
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

/**
 * Moves a draft from the active composer slot into a separate persisted in-flight stash
 * while the HTTP prompt request is uploading. If the page reloads before the server
 * responds, the stashed text is automatically restored on the next load.
 */
export function stashInFlightDraft(key: string, text: string): string {
  clearComposerDraft(key);
  const trimmed = text.trim();
  if (!trimmed) return '';
  const token = `send-${Date.now()}-${inFlightSeq++}`;
  inFlightCache[key] = [...(inFlightCache[key] ?? []), { token, text }];
  persistInFlightNow();
  return token;
}

export function moveInFlightDraft(fromKey: string, toKey: string, token: string): void {
  if (!token || fromKey === toKey) return;
  const list = inFlightCache[fromKey];
  if (!list || list.length === 0) return;
  const idx = list.findIndex((e) => e.token === token);
  if (idx < 0) return;
  const [entry] = list.splice(idx, 1);
  if (list.length === 0) delete inFlightCache[fromKey];
  if (entry) {
    inFlightCache[toKey] = [...(inFlightCache[toKey] ?? []), entry];
  }
  persistInFlightNow();
}

function removeInFlightEntry(token: string): string | undefined {
  if (!token) return undefined;
  for (const [k, list] of Object.entries(inFlightCache)) {
    const idx = list.findIndex((e) => e.token === token);
    if (idx >= 0) {
      const [removed] = list.splice(idx, 1);
      if (list.length === 0) delete inFlightCache[k];
      persistInFlightNow();
      return removed?.text;
    }
  }
  return undefined;
}

export function commitInFlightDraft(_key: string, token: string): void {
  removeInFlightEntry(token);
}

export function restoreInFlightDraft(
  targetKey: string,
  token: string,
  fallbackText?: string,
): string | null {
  const stashedText = removeInFlightEntry(token);
  const textToRestore = stashedText ?? fallbackText ?? '';
  if (!textToRestore.trim()) return null;
  const store = loadStore();
  if (!store[targetKey] || !store[targetKey].trim()) {
    store[targetKey] = textToRestore;
    flushPersistNow();
  }
  return textToRestore;
}

export function hasInFlightDraft(key: string): boolean {
  return Boolean(inFlightCache[key]?.length);
}

export function clearInFlightDrafts(key: string): void {
  recoveredInFlightByKey.delete(key);
  if (!(key in inFlightCache)) return;
  delete inFlightCache[key];
  persistInFlightNow();
}

/**
 * If a draft for `key` was recovered from an interrupted in-flight send on page reload,
 * clear it when the server's latest user turn already contains that exact prompt.
 */
export function consumeRecoveredInFlightDraftIfMatches(
  key: string,
  deliveredContent: string | undefined,
): boolean {
  const recovered = recoveredInFlightByKey.get(key);
  if (!recovered) return false;
  recoveredInFlightByKey.delete(key);
  if (
    deliveredContent &&
    recovered.trim() === deliveredContent.trim() &&
    getComposerDraft(key).trim() === recovered.trim()
  ) {
    clearComposerDraft(key);
    return true;
  }
  return false;
}
