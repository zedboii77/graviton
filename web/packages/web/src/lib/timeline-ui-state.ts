import { useCallback, useState } from 'react';

const STORAGE_KEY = 'graviton-timeline-ui-v1';
const MAX_SAVED_SESSIONS = 60;
const MAX_EXPANDED_KEYS_PER_SESSION = 500;
const SCROLL_PERSIST_DEBOUNCE_MS = 250;

interface SessionTimelineState {
  expanded: Set<string>;
  collapsed: Set<string>;
  scrollTop?: number;
  visibleCount?: number;
}

interface SerializedSessionTimelineState {
  e?: string[];
  c?: string[];
  s?: number;
  v?: number;
}

let memoryStore: Map<string, SessionTimelineState> | null = null;
let scrollFlushTimer: number | null = null;
let pageHideListenerAttached = false;

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function attachPageHideFlush(): void {
  if (pageHideListenerAttached || typeof window === 'undefined') return;
  pageHideListenerAttached = true;
  window.addEventListener('pagehide', () => {
    if (scrollFlushTimer !== null) {
      flushStore();
    }
  });
}

function loadStore(): Map<string, SessionTimelineState> {
  if (memoryStore) return memoryStore;
  const map = new Map<string, SessionTimelineState>();
  const storage = getStorage();
  if (storage) {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [sessionId, entry] of Object.entries(
            parsed as Record<string, unknown>,
          )) {
            if (!sessionId || !entry || typeof entry !== 'object' || Array.isArray(entry)) {
              continue;
            }
            const rec = entry as SerializedSessionTimelineState;
            const expanded = new Set<string>();
            if (Array.isArray(rec.e)) {
              for (const key of rec.e) {
                if (typeof key === 'string' && key.length > 0) {
                  expanded.add(key);
                }
              }
              if (expanded.size > MAX_EXPANDED_KEYS_PER_SESSION) {
                const trimmed = Array.from(expanded).slice(-MAX_EXPANDED_KEYS_PER_SESSION);
                expanded.clear();
                for (const k of trimmed) expanded.add(k);
              }
            }
            const collapsed = new Set<string>();
            if (Array.isArray(rec.c)) {
              for (const key of rec.c) {
                if (typeof key === 'string' && key.length > 0 && !expanded.has(key)) {
                  collapsed.add(key);
                }
              }
              if (collapsed.size > MAX_EXPANDED_KEYS_PER_SESSION) {
                const trimmed = Array.from(collapsed).slice(-MAX_EXPANDED_KEYS_PER_SESSION);
                collapsed.clear();
                for (const k of trimmed) collapsed.add(k);
              }
            }
            const scrollTop =
              typeof rec.s === 'number' && Number.isFinite(rec.s) && rec.s >= 0
                ? rec.s
                : undefined;
            const visibleCount =
              typeof rec.v === 'number' && Number.isInteger(rec.v) && rec.v > 0
                ? rec.v
                : undefined;
            if (
              expanded.size > 0 ||
              collapsed.size > 0 ||
              scrollTop !== undefined ||
              visibleCount !== undefined
            ) {
              map.set(sessionId, {
                expanded,
                collapsed,
                ...(scrollTop !== undefined ? { scrollTop } : {}),
                ...(visibleCount !== undefined ? { visibleCount } : {}),
              });
            }
          }
        }
      }
    } catch {
      // Ignore storage read / JSON parse errors
    }
  }
  memoryStore = map;
  return map;
}

function pruneSessionLru(store: Map<string, SessionTimelineState>): void {
  while (store.size > MAX_SAVED_SESSIONS) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

function flushStore(): void {
  if (scrollFlushTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(scrollFlushTimer);
    scrollFlushTimer = null;
  }
  if (!memoryStore) return;
  pruneSessionLru(memoryStore);
  const storage = getStorage();
  if (!storage) return;

  try {
    if (memoryStore.size === 0) {
      storage.removeItem(STORAGE_KEY);
      return;
    }
    const serialized: Record<string, SerializedSessionTimelineState> = {};
    for (const [sessionId, entry] of memoryStore.entries()) {
      const rec: SerializedSessionTimelineState = {};
      if (entry.expanded.size > 0) rec.e = Array.from(entry.expanded);
      if (entry.collapsed.size > 0) rec.c = Array.from(entry.collapsed);
      if (entry.scrollTop !== undefined) rec.s = entry.scrollTop;
      if (entry.visibleCount !== undefined) rec.v = entry.visibleCount;
      if (rec.e || rec.c || rec.s !== undefined || rec.v !== undefined) {
        serialized[sessionId] = rec;
      }
    }
    if (Object.keys(serialized).length === 0) {
      storage.removeItem(STORAGE_KEY);
    } else {
      storage.setItem(STORAGE_KEY, JSON.stringify(serialized));
    }
  } catch {
    // Ignore quota or privacy-mode failures; in-memory state still survives session switches
  }
}

function scheduleScrollFlush(): void {
  if (typeof window === 'undefined') return;
  attachPageHideFlush();
  if (scrollFlushTimer !== null) return;
  scrollFlushTimer = window.setTimeout(() => {
    scrollFlushTimer = null;
    flushStore();
  }, SCROLL_PERSIST_DEBOUNCE_MS);
}

function touchEntry(
  store: Map<string, SessionTimelineState>,
  sessionId: string,
): SessionTimelineState {
  const existing = store.get(sessionId);
  if (existing) {
    // Refresh LRU order
    store.delete(sessionId);
    store.set(sessionId, existing);
    return existing;
  }
  const fresh: SessionTimelineState = { expanded: new Set(), collapsed: new Set() };
  store.set(sessionId, fresh);
  pruneSessionLru(store);
  return fresh;
}

function deleteIfEmpty(store: Map<string, SessionTimelineState>, sessionId: string): void {
  const entry = store.get(sessionId);
  if (
    entry &&
    entry.expanded.size === 0 &&
    entry.collapsed.size === 0 &&
    entry.scrollTop === undefined &&
    entry.visibleCount === undefined
  ) {
    store.delete(sessionId);
  }
}

export function getTimelineExpandedOverride(
  sessionId: string | null | undefined,
  itemKey: string,
): boolean | undefined {
  if (!sessionId || !itemKey) return undefined;
  const entry = loadStore().get(sessionId);
  if (!entry) return undefined;
  if (entry.expanded.has(itemKey)) return true;
  if (entry.collapsed.has(itemKey)) return false;
  return undefined;
}

export function getTimelineExpanded(
  sessionId: string | null | undefined,
  itemKey: string,
  defaultExpanded = false,
): boolean {
  const override = getTimelineExpandedOverride(sessionId, itemKey);
  return override ?? defaultExpanded;
}

export function setTimelineExpanded(
  sessionId: string | null | undefined,
  itemKey: string,
  expanded: boolean,
  defaultExpanded = false,
): void {
  if (!sessionId || !itemKey) return;
  const store = loadStore();
  if (expanded === defaultExpanded) {
    const entry = store.get(sessionId);
    if (!entry) return;
    const removedExpanded = entry.expanded.delete(itemKey);
    const removedCollapsed = entry.collapsed.delete(itemKey);
    if (!removedExpanded && !removedCollapsed) return;
    deleteIfEmpty(store, sessionId);
    flushStore();
    return;
  }
  const entry = touchEntry(store, sessionId);
  if (expanded) {
    const removedCollapsed = entry.collapsed.delete(itemKey);
    if (entry.expanded.has(itemKey) && !removedCollapsed) return;
    entry.expanded.add(itemKey);
    while (entry.expanded.size > MAX_EXPANDED_KEYS_PER_SESSION) {
      const oldest = entry.expanded.values().next().value;
      if (oldest === undefined) break;
      entry.expanded.delete(oldest);
    }
    flushStore();
  } else {
    const removedExpanded = entry.expanded.delete(itemKey);
    if (entry.collapsed.has(itemKey) && !removedExpanded) return;
    entry.collapsed.add(itemKey);
    while (entry.collapsed.size > MAX_EXPANDED_KEYS_PER_SESSION) {
      const oldest = entry.collapsed.values().next().value;
      if (oldest === undefined) break;
      entry.collapsed.delete(oldest);
    }
    flushStore();
  }
}

export function getTimelineScrollTop(sessionId: string | null | undefined): number | undefined {
  if (!sessionId) return undefined;
  return loadStore().get(sessionId)?.scrollTop;
}

export function setTimelineScrollTop(
  sessionId: string | null | undefined,
  scrollTop: number,
): void {
  if (!sessionId || !Number.isFinite(scrollTop)) return;
  const clamped = Math.max(0, Math.round(scrollTop));
  const store = loadStore();
  const entry = touchEntry(store, sessionId);
  if (entry.scrollTop === clamped) return;
  entry.scrollTop = clamped;
  scheduleScrollFlush();
}

export function getTimelineVisibleCount(
  sessionId: string | null | undefined,
  defaultCount: number,
): number {
  if (!sessionId) return defaultCount;
  const saved = loadStore().get(sessionId)?.visibleCount;
  return saved !== undefined && saved > defaultCount ? saved : defaultCount;
}

export function setTimelineVisibleCount(
  sessionId: string | null | undefined,
  count: number,
): void {
  if (!sessionId || !Number.isInteger(count) || count <= 0) return;
  const store = loadStore();
  const entry = touchEntry(store, sessionId);
  if (entry.visibleCount === count) return;
  entry.visibleCount = count;
  flushStore();
}

export function clearTimelineSessionState(sessionId: string): void {
  if (!sessionId) return;
  const store = loadStore();
  if (!store.has(sessionId)) return;
  store.delete(sessionId);
  flushStore();
}

export function useTimelineExpanded(
  sessionId: string | null | undefined,
  itemKey: string,
  defaultExpanded = false,
): [boolean, (updater: boolean | ((prev: boolean) => boolean)) => void] {
  const lookupKey = sessionId ? `${sessionId}\0${itemKey}` : '';
  const [state, setState] = useState<{ key: string; override: boolean | undefined }>(() => ({
    key: lookupKey,
    override: sessionId ? getTimelineExpandedOverride(sessionId, itemKey) : undefined,
  }));

  const override =
    state.key === lookupKey
      ? state.override
      : sessionId
        ? getTimelineExpandedOverride(sessionId, itemKey)
        : undefined;

  const expanded = override ?? defaultExpanded;

  const setExpanded = useCallback(
    (updater: boolean | ((prev: boolean) => boolean)) => {
      setState((prev) => {
        const currentOverride =
          prev.key === lookupKey
            ? prev.override
            : sessionId
              ? getTimelineExpandedOverride(sessionId, itemKey)
              : undefined;
        const current = currentOverride ?? defaultExpanded;
        const next = typeof updater === 'function' ? updater(current) : updater;
        const nextOverride = next === defaultExpanded ? undefined : next;
        if (sessionId) {
          setTimelineExpanded(sessionId, itemKey, next, defaultExpanded);
        }
        if (prev.key === lookupKey && prev.override === nextOverride) return prev;
        return { key: lookupKey, override: nextOverride };
      });
    },
    [sessionId, itemKey, lookupKey, defaultExpanded],
  );

  return [expanded, setExpanded];
}

/** Test-only helper to clear the in-memory cache and pending timers. */
export function __resetTimelineUiStateCacheForTests(): void {
  if (scrollFlushTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(scrollFlushTimer);
    scrollFlushTimer = null;
  }
  memoryStore = null;
}
