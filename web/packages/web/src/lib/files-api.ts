/** Client for the file-manager API (/api/files/*). Paths are relative to the project folder. */
import { notifyUnauthorized } from './api';

export interface FsEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  hidden: boolean;
  symlink?: boolean;
}

export interface FsOpenResult {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
  etag: string;
  mime: string;
  binary: boolean;
  tooLarge: boolean;
  content: string;
}

export class FsError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FsError';
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...init });
  } catch {
    throw new FsError('Network error. Check your connection.', 0, 'network');
  }
  if (!res.ok) {
    if (res.status === 401) {
      notifyUnauthorized();
    }
    let data: Record<string, unknown> = {};
    try {
      data = (await res.json()) as Record<string, unknown>;
    } catch {
      // ignore
    }
    throw new FsError(
      typeof data.error === 'string' ? data.error : `HTTP ${res.status}`,
      res.status,
      typeof data.code === 'string' ? data.code : undefined,
      data,
    );
  }
  return (await res.json()) as T;
}

const qs = (params: Record<string, string>): string => new URLSearchParams(params).toString();
const post = <T,>(route: string, body: unknown): Promise<T> =>
  call<T>(`/api/files/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

export const fsApi = {
  list: (cwd: string, path: string) =>
    call<{ path: string; entries: FsEntry[] }>(`/api/files/list?${qs({ cwd, path })}`),
  /** File paths anywhere in the project whose path contains `q`. Skips ignored folders. */
  search: (cwd: string, q: string) => call<string[]>(`/api/files/search?${qs({ cwd, q })}`),
  open: (cwd: string, path: string) =>
    call<FsOpenResult>(`/api/files/open?${qs({ cwd, path })}`),
  preview: (path: string) =>
    call<FsOpenResult>(`/api/files/preview?${qs({ path })}`),
  save: (cwd: string, path: string, content: string, etag?: string, overwrite = false) =>
    post<{ path: string; size: number; mtimeMs: number; etag: string }>('save', {
      cwd, path, content, etag, overwrite,
    }),
  create: (cwd: string, path: string, type: 'file' | 'directory') =>
    post<FsEntry>('create', { cwd, path, type }),
  rename: (cwd: string, from: string, to: string, overwrite = false) =>
    post<FsEntry>('rename', { cwd, from, to, overwrite }),
  remove: (cwd: string, path: string) => post<{ path: string }>('delete', { cwd, path, confirm: true }),

  /** Plain URL for <a href>/<img src>; auth cookie is sent automatically (same origin). */
  downloadUrl: (cwd: string, path: string, inline = false) =>
    `/api/files/download?${qs({ cwd, path, ...(inline ? { inline: '1' } : {}) })}`,
  previewRawUrl: (path: string, inline = false) =>
    `/api/files/preview/raw?${qs({ path, ...(inline ? { inline: '1' } : {}) })}`,

  uploadInit: (cwd: string, dir: string, name: string, size: number, overwrite: boolean) =>
    post<{ uploadId: string; chunkSize: number; maxBytes: number }>('upload/init', {
      cwd, dir, name, size, overwrite,
    }),
  uploadStatus: (cwd: string, uploadId: string) =>
    call<{ received: number; size: number }>(`/api/files/upload/status?${qs({ cwd, uploadId })}`),
  uploadFinish: (cwd: string, uploadId: string, overwrite?: boolean) =>
    post<FsEntry>('upload/finish', { cwd, uploadId, overwrite }),
  uploadCancel: (cwd: string, uploadId: string) =>
    call<{ ok: boolean }>(`/api/files/upload?${qs({ cwd, uploadId })}`, { method: 'DELETE' }),
  uploadChunkUrl: (cwd: string, uploadId: string, offset: number) =>
    `/api/files/upload/chunk?${qs({ cwd, uploadId, offset: String(offset) })}`,
};

export function joinPath(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name;
}

export function parentPath(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? '' : p.slice(0, i);
}

export function baseName(p: string): string {
  const i = p.lastIndexOf('/');
  return i < 0 ? p : p.slice(i + 1);
}

/** Last folder name of an absolute project path, on any platform. */
export function projectName(cwd: string): string {
  return cwd.split(/[\\/]/).filter(Boolean).pop() ?? 'Project';
}

/**
 * Work out what a path mentioned in chat, a diff or a Markdown file points to. Returns a path
 * relative to the project when it is inside it, otherwise an absolute (external) path.
 */
export function resolveProjectPath(
  target: string,
  cwd: string,
  from: { dir: string; external?: boolean } = { dir: '' },
): { path: string; external: boolean } | null {
  const windows = /^([A-Za-z]:|\\\\)/.test(cwd);
  const clean = (p: string) => (windows ? p.replace(/\\/g, '/') : p);
  const root = clean(cwd).replace(/\/+$/, '');
  const raw = clean(target.trim());
  if (!raw) return null;

  const isRooted = /^([A-Za-z]:)?\/|^~\//.test(raw);
  const full = isRooted ? raw : `${from.external ? clean(from.dir) : [root, from.dir].filter(Boolean).join('/')}/${raw}`;
  const prefix = /^([A-Za-z]:\/|~\/|\/{1,2})/.exec(full)?.[0] ?? '';
  const parts: string[] = [];
  for (const part of full.slice(prefix.length).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  const absolute = prefix + parts.join('/');
  const same = (a: string, b: string) => (windows ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (root && same(absolute, root)) return null;
  if (root && same(absolute.slice(0, root.length + 1), `${root}/`)) {
    return { path: absolute.slice(root.length + 1), external: false };
  }
  return { path: absolute, external: true };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10485760 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

export function formatAgo(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 45_000) return 'just now';
  const m = Math.round(diff / 60_000);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(ms).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
