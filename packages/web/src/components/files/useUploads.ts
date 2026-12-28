import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { notifyUnauthorized } from '../../lib/api';
import { FsError, fsApi } from '../../lib/files-api';

export type UploadStatus =
  | 'queued'
  | 'uploading'
  | 'done'
  | 'error'
  | 'conflict'
  | 'canceled'
  | 'skipped';

export interface UploadItem {
  id: string;
  /** Project the file goes to, fixed when it is added. */
  cwd: string;
  file: File;
  /** Original file name (the target name may get a " (1)" suffix). */
  name: string;
  targetName: string;
  dir: string;
  size: number;
  sent: number;
  status: UploadStatus;
  error?: string;
  uploadId?: string;
  overwrite: boolean;
  renameCount: number;
  /** Where the conflict was detected: at init or when finalizing. */
  conflictAt?: 'init' | 'finish';
  retrying?: number;
}

const CHUNK = 4 * 1024 * 1024;
const MAX_ATTEMPTS = 5;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class Aborted extends Error {}
class Fatal extends Error {}

function suffixed(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

/*
 * One queue for the whole page. Uploads keep running, and stay visible on return, when the file
 * panel is closed or another project is opened.
 */
let items: UploadItem[] = [];
let running = false;
let current: { id: string; xhr: XMLHttpRequest } | null = null;
const aborted = new Set<string>();
const listeners = new Set<() => void>();
const finishedListeners = new Set<(cwd: string) => void>();

const warnBeforeUnload = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = '';
};

function commit(): void {
  items = [...items];
  window.removeEventListener('beforeunload', warnBeforeUnload);
  if (items.some((i) => i.status === 'uploading' || i.status === 'queued')) {
    window.addEventListener('beforeunload', warnBeforeUnload);
  }
  for (const fn of listeners) fn();
}

function patch(id: string, p: Partial<UploadItem>): void {
  items = items.map((i) => (i.id === id ? { ...i, ...p } : i));
  commit();
}

const get = (id: string): UploadItem | undefined => items.find((i) => i.id === id);

const putChunk = (cwd: string, id: string, uploadId: string, offset: number, blob: Blob, base: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    current = { id, xhr };
    xhr.open('PUT', fsApi.uploadChunkUrl(cwd, uploadId, offset));
    xhr.withCredentials = true;
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) patch(id, { sent: Math.min(base + e.loaded, get(id)?.size ?? Infinity) });
    };
    xhr.onload = () => {
      current = null;
      if (xhr.status >= 200 && xhr.status < 300) return resolve();
      if (xhr.status === 401) notifyUnauthorized();
      let msg = `HTTP ${xhr.status}`;
      try {
        msg = (JSON.parse(xhr.responseText) as { error?: string }).error ?? msg;
      } catch {
        // ignore
      }
      // 5xx / gateway timeouts are retryable; other 4xx are not.
      if (xhr.status >= 500 || xhr.status === 408 || xhr.status === 409 || xhr.status === 429) reject(new Error(msg));
      else reject(new Fatal(msg));
    };
    xhr.onerror = () => {
      current = null;
      reject(new Error('Network error'));
    };
    xhr.ontimeout = () => {
      current = null;
      reject(new Error('Timed out'));
    };
    xhr.onabort = () => {
      current = null;
      reject(new Aborted());
    };
    xhr.timeout = 120_000;
    xhr.send(blob);
  });


async function runItem(id: string): Promise<void> {
  const item = get(id);
  if (!item) return;
  const cwdNow = item.cwd;
  patch(id, { status: 'uploading', error: undefined, conflictAt: undefined, retrying: 0 });
  try {
    let uploadId = item.uploadId;
    let offset = 0;

    const init = async (): Promise<void> => {
      const cur = get(id) as UploadItem;
      const r = await fsApi.uploadInit(cwdNow, cur.dir, cur.targetName, cur.size, cur.overwrite);
      uploadId = r.uploadId;
      offset = 0;
      patch(id, { uploadId, sent: 0 });
    };

    if (!uploadId) {
      await init();
    } else {
      try {
        offset = (await fsApi.uploadStatus(cwdNow, uploadId)).received;
      } catch (e) {
        if (e instanceof FsError && e.status === 404) await init();
        else throw e;
      }
      patch(id, { sent: offset });
    }

    let fails = 0;
    while (offset < item.size) {
      if (aborted.has(id)) throw new Aborted();
      const end = Math.min(item.size, offset + CHUNK);
      try {
        await putChunk(cwdNow, id, uploadId as string, offset, item.file.slice(offset, end), offset);
        offset = end;
        fails = 0;
        patch(id, { sent: offset, retrying: 0 });
      } catch (e) {
        if (e instanceof Aborted || e instanceof Fatal) throw e;
        fails += 1;
        if (fails >= MAX_ATTEMPTS) throw e;
        patch(id, { retrying: fails });
        await sleep(Math.min(8000, 1000 * 2 ** (fails - 1)));
        if (aborted.has(id)) throw new Aborted();
        try {
          // Resync with what the server actually received.
          const st = await fsApi.uploadStatus(cwdNow, uploadId as string);
          offset = Math.min(st.received, item.size);
          patch(id, { sent: offset });
        } catch (e2) {
          if (e2 instanceof FsError && e2.status === 404) {
            throw new Fatal('Upload expired on the server. Retry to start over.');
          }
        }
      }
    }

    const cur = get(id) as UploadItem;
    await fsApi.uploadFinish(cwdNow, uploadId as string, cur.overwrite || undefined);
    patch(id, { status: 'done', sent: item.size, uploadId: undefined });
    for (const fn of finishedListeners) fn(cwdNow);
  } catch (e) {
    if (e instanceof Aborted || aborted.has(id)) {
      patch(id, { status: 'canceled' });
    } else if (e instanceof FsError && e.status === 409 && e.code === 'exists') {
      const cur = get(id) as UploadItem;
      patch(id, { status: 'conflict', conflictAt: cur.uploadId ? 'finish' : 'init' });
    } else {
      patch(id, { status: 'error', error: e instanceof Error ? e.message : String(e) });
    }
  }
}

async function pump(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (;;) {
      const next = items.find((i) => i.status === 'queued');
      if (!next) break;
      await runItem(next.id);
    }
  } finally {
    running = false;
  }
}

function addFiles(cwd: string, files: File[], dir: string): void {
  const added: UploadItem[] = files.map((file) => ({
    id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    file,
    name: file.name,
    targetName: file.name,
    cwd,
    dir,
    size: file.size,
    sent: 0,
    status: 'queued',
    overwrite: false,
    renameCount: 0,
  }));
  if (added.length === 0) return;
  items = [...items, ...added];
  commit();
  void pump();
}

function cancel(id: string): void {
  const item = get(id);
  if (!item) return;
  aborted.add(id);
  if (current?.id === id) current.xhr.abort();
  if (item.uploadId) void fsApi.uploadCancel(item.cwd, item.uploadId).catch(() => undefined);
  if (item.status !== 'uploading') patch(id, { status: 'canceled', uploadId: undefined });
  else patch(id, { uploadId: undefined });
}

function retry(id: string): void {
  aborted.delete(id);
  const item = get(id);
  // A canceled upload has no server state; restart from zero.
  patch(id, { status: 'queued', error: undefined, ...(item?.uploadId ? {} : { sent: 0 }) });
  void pump();
}

function resolveConflict(id: string, choice: 'overwrite' | 'rename' | 'skip'): void {
  const item = get(id);
  if (!item) return;
  if (choice === 'skip') {
    if (item.uploadId) void fsApi.uploadCancel(item.cwd, item.uploadId).catch(() => undefined);
    patch(id, { status: 'skipped', uploadId: undefined });
    return;
  }
  if (choice === 'overwrite') {
    patch(id, { overwrite: true, status: 'queued' });
  } else {
    if (item.uploadId) void fsApi.uploadCancel(item.cwd, item.uploadId).catch(() => undefined);
    const n = item.renameCount + 1;
    patch(id, { targetName: suffixed(item.name, n), renameCount: n, uploadId: undefined, sent: 0, status: 'queued' });
  }
  void pump();
}

function dismiss(id: string): void {
  items = items.filter((i) => i.id !== id);
  commit();
}

function clearFinished(cwd: string): void {
  items = items.filter(
    (i) => i.cwd !== cwd || ['queued', 'uploading', 'conflict', 'error'].includes(i.status),
  );
  commit();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export function useUploads(cwd: string, onFileDone: () => void) {
  const all = useSyncExternalStore(subscribe, () => items);
  const doneRef = useRef(onFileDone);
  doneRef.current = onFileDone;

  useEffect(() => {
    const onFinished = (project: string) => {
      if (project === cwd) doneRef.current();
    };
    finishedListeners.add(onFinished);
    return () => void finishedListeners.delete(onFinished);
  }, [cwd]);

  return {
    items: useMemo(() => all.filter((i) => i.cwd === cwd), [all, cwd]),
    addFiles: (files: File[], dir: string) => addFiles(cwd, files, dir),
    cancel,
    retry,
    resolveConflict,
    dismiss,
    clearFinished: () => clearFinished(cwd),
  };
}
