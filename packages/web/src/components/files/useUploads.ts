import { useCallback, useEffect, useRef, useState } from 'react';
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

export function useUploads(cwd: string, onFileDone: () => void) {
  const [items, setItems] = useState<UploadItem[]>([]);
  const itemsRef = useRef<UploadItem[]>([]);
  const runningRef = useRef(false);
  const xhrRef = useRef<{ id: string; xhr: XMLHttpRequest } | null>(null);
  const abortedRef = useRef<Set<string>>(new Set());
  const cwdRef = useRef(cwd);
  const doneRef = useRef(onFileDone);
  cwdRef.current = cwd;
  doneRef.current = onFileDone;

  const commit = useCallback(() => setItems([...itemsRef.current]), []);
  const patch = useCallback(
    (id: string, p: Partial<UploadItem>) => {
      itemsRef.current = itemsRef.current.map((i) => (i.id === id ? { ...i, ...p } : i));
      commit();
    },
    [commit],
  );
  const get = (id: string): UploadItem | undefined => itemsRef.current.find((i) => i.id === id);

  const putChunk = (id: string, uploadId: string, offset: number, blob: Blob, base: number): Promise<void> =>
    new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhrRef.current = { id, xhr };
      xhr.open('PUT', fsApi.uploadChunkUrl(cwdRef.current, uploadId, offset));
      xhr.withCredentials = true;
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) patch(id, { sent: Math.min(base + e.loaded, get(id)?.size ?? Infinity) });
      };
      xhr.onload = () => {
        xhrRef.current = null;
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
        xhrRef.current = null;
        reject(new Error('Network error'));
      };
      xhr.ontimeout = () => {
        xhrRef.current = null;
        reject(new Error('Timed out'));
      };
      xhr.onabort = () => {
        xhrRef.current = null;
        reject(new Aborted());
      };
      xhr.timeout = 120_000;
      xhr.send(blob);
    });

  const runItem = useCallback(
    async (id: string) => {
      const item = get(id);
      if (!item) return;
      const cwdNow = cwdRef.current;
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
          if (abortedRef.current.has(id)) throw new Aborted();
          const end = Math.min(item.size, offset + CHUNK);
          try {
            await putChunk(id, uploadId as string, offset, item.file.slice(offset, end), offset);
            offset = end;
            fails = 0;
            patch(id, { sent: offset, retrying: 0 });
          } catch (e) {
            if (e instanceof Aborted || e instanceof Fatal) throw e;
            fails += 1;
            if (fails >= MAX_ATTEMPTS) throw e;
            patch(id, { retrying: fails });
            await sleep(Math.min(8000, 1000 * 2 ** (fails - 1)));
            if (abortedRef.current.has(id)) throw new Aborted();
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
        doneRef.current();
      } catch (e) {
        if (e instanceof Aborted || abortedRef.current.has(id)) {
          patch(id, { status: 'canceled' });
        } else if (e instanceof FsError && e.status === 409 && e.code === 'exists') {
          const cur = get(id) as UploadItem;
          patch(id, { status: 'conflict', conflictAt: cur.uploadId ? 'finish' : 'init' });
        } else {
          patch(id, { status: 'error', error: e instanceof Error ? e.message : String(e) });
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [patch],
  );

  const pump = useCallback(async () => {
    if (runningRef.current) return;
    runningRef.current = true;
    try {
      for (;;) {
        const next = itemsRef.current.find((i) => i.status === 'queued');
        if (!next) break;
        await runItem(next.id);
      }
    } finally {
      runningRef.current = false;
    }
  }, [runItem]);

  const addFiles = useCallback(
    (files: File[], dir: string) => {
      const added: UploadItem[] = files.map((file) => ({
        id: `u-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        name: file.name,
        targetName: file.name,
        dir,
        size: file.size,
        sent: 0,
        status: 'queued',
        overwrite: false,
        renameCount: 0,
      }));
      if (added.length === 0) return;
      itemsRef.current = [...itemsRef.current, ...added];
      commit();
      void pump();
    },
    [commit, pump],
  );

  const cancel = useCallback(
    (id: string) => {
      const item = get(id);
      if (!item) return;
      abortedRef.current.add(id);
      if (xhrRef.current?.id === id) xhrRef.current.xhr.abort();
      if (item.uploadId) void fsApi.uploadCancel(cwdRef.current, item.uploadId).catch(() => undefined);
      if (item.status !== 'uploading') patch(id, { status: 'canceled', uploadId: undefined });
      else patch(id, { uploadId: undefined });
    },
    [patch],
  );

  const retry = useCallback(
    (id: string) => {
      abortedRef.current.delete(id);
      const item = get(id);
      // A canceled upload has no server state; restart from zero.
      patch(id, { status: 'queued', error: undefined, ...(item?.uploadId ? {} : { sent: 0 }) });
      void pump();
    },
    [patch, pump],
  );

  const resolveConflict = useCallback(
    (id: string, choice: 'overwrite' | 'rename' | 'skip') => {
      const item = get(id);
      if (!item) return;
      if (choice === 'skip') {
        if (item.uploadId) void fsApi.uploadCancel(cwdRef.current, item.uploadId).catch(() => undefined);
        patch(id, { status: 'skipped', uploadId: undefined });
        return;
      }
      if (choice === 'overwrite') {
        patch(id, { overwrite: true, status: 'queued' });
      } else {
        if (item.uploadId) void fsApi.uploadCancel(cwdRef.current, item.uploadId).catch(() => undefined);
        const n = item.renameCount + 1;
        patch(id, { targetName: suffixed(item.name, n), renameCount: n, uploadId: undefined, sent: 0, status: 'queued' });
      }
      void pump();
    },
    [patch, pump],
  );

  const dismiss = useCallback(
    (id: string) => {
      itemsRef.current = itemsRef.current.filter((i) => i.id !== id);
      commit();
    },
    [commit],
  );

  const clearFinished = useCallback(() => {
    itemsRef.current = itemsRef.current.filter((i) => ['queued', 'uploading', 'conflict', 'error'].includes(i.status));
    commit();
  }, [commit]);

  // Warn before leaving the page mid-upload.
  const active = items.some((i) => i.status === 'uploading' || i.status === 'queued');
  useEffect(() => {
    if (!active) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [active]);

  return { items, addFiles, cancel, retry, resolveConflict, dismiss, clearFinished, active };
}
