/**
 * What the file manager remembers while the page is open. The panel unmounts whenever another
 * section or session is shown, so anything the user would miss has to live outside it.
 */
import type { FsEntry } from './files-api';

export interface ViewedFile {
  path: string;
  line?: number;
  external?: boolean;
  key: number;
}

export interface Draft {
  text: string;
  /** Version on disk the edit started from, so saving can detect a conflict. */
  etag: string;
}

const places = new Map<string, { dir: string; viewing: ViewedFile | null }>();
const listings = new Map<string, FsEntry[]>();
const drafts = new Map<string, Draft>();
const MAX_LISTINGS = 60;

const keyOf = (cwd: string, path: string) => `${cwd}\0${path}`;

export const getPlace = (cwd: string) => places.get(cwd) ?? { dir: '', viewing: null };
export const setPlace = (cwd: string, dir: string, viewing: ViewedFile | null) =>
  void places.set(cwd, { dir, viewing });

export const getListing = (cwd: string, dir: string) => listings.get(keyOf(cwd, dir)) ?? null;
export function setListing(cwd: string, dir: string, entries: FsEntry[]): void {
  const key = keyOf(cwd, dir);
  listings.delete(key);
  listings.set(key, entries);
  if (listings.size > MAX_LISTINGS) listings.delete(listings.keys().next().value!);
}

/** Folders seen so far, offered as destinations when moving a file. */
export function knownFolders(cwd: string): string[] {
  const found = new Set<string>();
  for (const [key, entries] of listings) {
    if (!key.startsWith(`${cwd}\0`)) continue;
    for (const e of entries) if (e.type === 'directory') found.add(e.path);
  }
  return [...found].sort();
}

const warnBeforeUnload = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = '';
};
function updateGuard(): void {
  window.removeEventListener('beforeunload', warnBeforeUnload);
  if (drafts.size > 0) window.addEventListener('beforeunload', warnBeforeUnload);
}

export const getDraft = (cwd: string, path: string) => drafts.get(keyOf(cwd, path));
export function setDraft(cwd: string, path: string, draft: Draft | null): void {
  if (draft) drafts.set(keyOf(cwd, path), draft);
  else drafts.delete(keyOf(cwd, path));
  updateGuard();
}

/** Keep unsaved edits attached when a file or its folder is renamed; drop them when deleted. */
export function moveDrafts(cwd: string, from: string, to: string | null): void {
  for (const [key, draft] of [...drafts]) {
    const [owner, path] = key.split('\0');
    if (owner !== cwd || (path !== from && !path.startsWith(`${from}/`))) continue;
    drafts.delete(key);
    if (to !== null) drafts.set(keyOf(cwd, to + path.slice(from.length)), draft);
  }
  updateGuard();
}
