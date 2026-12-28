/**
 * Project notes, one entry per project. Text is always tied to the project it was loaded for, so
 * switching projects mid-edit cannot write one project's notes into another.
 */
import { useSyncExternalStore } from 'react';
import { api, ApiError } from './api';

export interface NoteState {
  status: 'loading' | 'ready' | 'failed';
  content: string;
  /** Content on the server as far as we know. */
  saved: string;
  updatedAt: number | null;
  saving: boolean;
  /** Why the last load or save failed. */
  error?: string;
  /** Someone else saved a different version while we had edits. */
  conflict?: { content: string; updatedAt: number | null };
}

const AUTOSAVE_MS = 700;
const LOADING: NoteState = { status: 'loading', content: '', saved: '', updatedAt: null, saving: false };

const notes = new Map<string, NoteState>();
const timers = new Map<string, number>();
const listeners = new Set<() => void>();
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const isDirty = (n: NoteState) => n.status === 'ready' && n.content !== n.saved;

const warnBeforeUnload = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = '';
};

function set(id: string, change: Partial<NoteState>): void {
  notes.set(id, { ...(notes.get(id) ?? LOADING), ...change });
  window.removeEventListener('beforeunload', warnBeforeUnload);
  if ([...notes.values()].some(isDirty)) window.addEventListener('beforeunload', warnBeforeUnload);
  for (const fn of listeners) fn();
}

/** Load a project's notes, or check for a newer version when they are already here. */
export async function openNote(id: string): Promise<void> {
  const before = notes.get(id);
  if (before && (isDirty(before) || before.saving)) return;
  if (before?.status !== 'ready') set(id, { ...LOADING });
  try {
    const res = await api.getNote(id);
    const now = notes.get(id);
    // Typing may have started while this was on its way.
    if (now && (isDirty(now) || now.saving)) return;
    set(id, { status: 'ready', content: res.content, saved: res.content, updatedAt: res.updatedAt, error: undefined });
  } catch (err) {
    if (notes.get(id)?.status !== 'ready') set(id, { status: 'failed', error: messageOf(err) });
  }
}

export async function saveNote(id: string, overwrite = false): Promise<void> {
  window.clearTimeout(timers.get(id));
  timers.delete(id);
  const note = notes.get(id);
  if (!note || note.saving || (note.conflict && !overwrite) || (!isDirty(note) && !overwrite)) return;
  const content = note.content;
  set(id, { saving: true, error: undefined });
  try {
    const res = await api.saveNote(id, content, overwrite ? undefined : note.updatedAt);
    set(id, { saving: false, saved: content, updatedAt: res.updatedAt, conflict: undefined });
    // Typing continued during the save.
    if (isDirty(notes.get(id)!)) schedule(id);
  } catch (err) {
    if (err instanceof ApiError && err.status === 409) {
      const theirs = await api.getNote(id).catch(() => null);
      set(id, theirs ? { saving: false, conflict: theirs } : { saving: false, error: messageOf(err) });
    } else {
      set(id, { saving: false, error: messageOf(err) });
    }
  }
}

function schedule(id: string): void {
  window.clearTimeout(timers.get(id));
  timers.set(
    id,
    window.setTimeout(() => void saveNote(id), AUTOSAVE_MS),
  );
}

export function editNote(id: string, content: string): void {
  if (notes.get(id)?.status !== 'ready') return;
  set(id, { content });
  schedule(id);
}

export function takeTheirNote(id: string): void {
  const theirs = notes.get(id)?.conflict;
  if (!theirs) return;
  set(id, { content: theirs.content, saved: theirs.content, updatedAt: theirs.updatedAt, conflict: undefined });
}

export function useNote(id: string): NoteState {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => notes.get(id) ?? LOADING,
  );
}
