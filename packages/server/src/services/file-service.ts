import crypto from 'node:crypto';
import { createReadStream, createWriteStream, type Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Transform, pipeline } from 'node:stream';
import zlib from 'node:zlib';

/** Error carrying an HTTP status so routes can map it to a JSON response. */
export class FileError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'FileError';
  }
}

export const UPLOAD_TMP_DIR = '.graviton-uploads';
export const MAX_EDIT_BYTES = 2 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 60000;
const STALE_UPLOAD_MS = 24 * 60 * 60 * 1000;

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
  hidden: boolean;
  symlink?: boolean;
}

export interface FileStat extends FileEntry {
  mime: string;
  etag: string;
}

const MIME: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', json: 'application/json', js: 'text/javascript',
  mjs: 'text/javascript', ts: 'text/plain', tsx: 'text/plain', jsx: 'text/plain', css: 'text/css',
  html: 'text/html', htm: 'text/html', xml: 'application/xml', csv: 'text/csv', yml: 'text/yaml',
  yaml: 'text/yaml', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', mp4: 'video/mp4',
  webm: 'video/webm', mov: 'video/quicktime', woff2: 'font/woff2', wasm: 'application/wasm',
};

/** Types the browser may render inline from the download endpoint. */
const INLINE_SAFE = /^(image\/|audio\/|video\/|application\/pdf$)/;

export function mimeFor(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return MIME[ext] ?? 'application/octet-stream';
}

export function canInline(mime: string): boolean {
  return INLINE_SAFE.test(mime);
}

function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function toRel(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join('/');
}

function etagOf(st: Pick<Stats, 'mtimeMs' | 'size'>): string {
  return `${Math.round(st.mtimeMs * 1000)}-${st.size}`;
}

function validateName(name: string): void {
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) {
    throw new FileError(400, `Invalid file name: ${name || '(empty)'}`);
  }
  if (name.length > 255) throw new FileError(400, 'File name is too long');
}

export interface FileServiceOptions {
  maxUploadBytes?: number;
  maxZipBytes?: number;
}

interface UploadMeta {
  id: string;
  dir: string; // relative dir inside root
  name: string;
  size: number;
  overwrite: boolean;
  received: number;
  createdAt: number;
  touchedAt: number;
}

export class FileService {
  readonly maxUploadBytes: number;
  readonly maxZipBytes: number;

  constructor(opts: FileServiceOptions = {}) {
    this.maxUploadBytes = opts.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    this.maxZipBytes = opts.maxZipBytes ?? DEFAULT_MAX_ZIP_BYTES;
  }

  // ---------- path safety ----------

  async realRoot(cwd: string): Promise<string> {
    if (!cwd || cwd.includes('\0')) throw new FileError(400, 'cwd is required');
    try {
      const real = await fs.realpath(path.resolve(cwd));
      const st = await fs.stat(real);
      if (!st.isDirectory()) throw new FileError(400, 'cwd is not a directory');
      return real;
    } catch (err) {
      if (err instanceof FileError) throw err;
      throw new FileError(404, 'Project folder not found');
    }
  }

  /**
   * Resolve a relative path inside root. Rejects NUL bytes, absolute paths, `..` segments and
   * any symlink in the existing part of the path that points outside root. The final component
   * is not dereferenced unless it is itself checked (we check it if it exists).
   */
  async resolve(
    root: string,
    rel: string | undefined,
    opts: { followFinal?: boolean } = {},
  ): Promise<{ abs: string; rel: string }> {
    const raw = rel ?? '';
    if (typeof raw !== 'string' || raw.includes('\0')) throw new FileError(400, 'Invalid path');
    if (raw.startsWith('/') || raw.startsWith('\\') || /^[a-zA-Z]:/.test(raw)) {
      throw new FileError(403, 'Access denied: absolute paths are not allowed', 'forbidden');
    }
    const segments = raw.split(/[\\/]/).filter((s) => s !== '' && s !== '.');
    if (segments.includes('..')) {
      throw new FileError(403, 'Access denied: path escapes project folder', 'forbidden');
    }
    const abs = path.join(root, ...segments);
    if (!isInside(root, abs)) throw new FileError(403, 'Access denied', 'forbidden');

    // Walk up to the deepest existing ancestor and check its real location.
    let probe = abs;
    for (;;) {
      try {
        const lst = await fs.lstat(probe);
        const isFinal = probe === abs;
        if (!isFinal || opts.followFinal !== false || !lst.isSymbolicLink()) {
          const real = await fs.realpath(probe);
          if (!isInside(root, real)) {
            throw new FileError(403, 'Access denied: symlink escapes project folder', 'forbidden');
          }
        } else {
          // Operating on the link itself: its parent must be inside root.
          const realParent = await fs.realpath(path.dirname(probe));
          if (!isInside(root, realParent)) {
            throw new FileError(403, 'Access denied: symlink escapes project folder', 'forbidden');
          }
        }
        break;
      } catch (err) {
        if (err instanceof FileError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
        const parent = path.dirname(probe);
        if (parent === probe || !isInside(root, parent)) break;
        probe = parent;
      }
    }
    return { abs, rel: toRel(root, abs) };
  }

  private async entryFor(root: string, abs: string, name: string): Promise<FileEntry | null> {
    let lst: Stats;
    try {
      lst = await fs.lstat(abs);
    } catch {
      return null;
    }
    let st = lst;
    const symlink = lst.isSymbolicLink();
    if (symlink) {
      try {
        const real = await fs.realpath(abs);
        if (!isInside(root, real)) return null; // hide links that leave the project
        st = await fs.stat(abs);
      } catch {
        return null; // broken link
      }
    }
    const type = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : null;
    if (!type) return null;
    return {
      name,
      path: toRel(root, abs),
      type,
      size: type === 'file' ? st.size : 0,
      mtimeMs: st.mtimeMs,
      hidden: name.startsWith('.'),
      ...(symlink ? { symlink: true } : {}),
    };
  }

  // ---------- browse ----------

  async list(cwd: string, rel: string): Promise<{ path: string; entries: FileEntry[] }> {
    const root = await this.realRoot(cwd);
    const { abs, rel: cleanRel } = await this.resolve(root, rel);
    let names: string[];
    try {
      names = await fs.readdir(abs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new FileError(404, 'Folder not found');
      if (code === 'ENOTDIR') throw new FileError(400, 'Not a folder');
      throw err;
    }
    const rawEntries = await mapWithConcurrency(names, LIST_STAT_CONCURRENCY, async (name) => {
      if (name === UPLOAD_TMP_DIR && abs === root) return null;
      return this.entryFor(root, path.join(abs, name), name);
    });
    const entries: FileEntry[] = [];
    for (const e of rawEntries) {
      if (e) entries.push(e);
    }
    entries.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return FILE_NAME_COLLATOR.compare(a.name, b.name);
    });
    return { path: cleanRel, entries };
  }

  async stat(cwd: string, rel: string): Promise<FileStat> {
    const root = await this.realRoot(cwd);
    const { abs } = await this.resolve(root, rel);
    const e = await this.entryFor(root, abs, path.basename(abs) || path.basename(root));
    if (!e) throw new FileError(404, 'Not found');
    return { ...e, mime: e.type === 'file' ? mimeFor(e.name) : 'inode/directory', etag: etagOf({ mtimeMs: e.mtimeMs, size: e.size }) };
  }

  // ---------- read / write text ----------

  async readText(cwd: string, rel: string): Promise<{
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    etag: string;
    mime: string;
    binary: boolean;
    tooLarge: boolean;
    content: string;
  }> {
    const root = await this.realRoot(cwd);
    const { abs, rel: cleanRel } = await this.resolve(root, rel);
    return this.readFilePayload(abs, cleanRel);
  }

  /** Resolve an absolute (or ~/...) file path outside a workspace for read-only preview. */
  async resolveExternalFile(rawPath: string): Promise<string> {
    if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
      throw new FileError(400, 'File path is required');
    }
    const expanded = rawPath.startsWith('~/')
      ? path.join(os.homedir(), rawPath.slice(2))
      : rawPath;
    if (!path.isAbsolute(expanded)) {
      throw new FileError(400, 'An absolute file path is required');
    }
    let real: string;
    try {
      real = await fs.realpath(expanded);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new FileError(404, 'File not found');
      if (code === 'EACCES' || code === 'EPERM') throw new FileError(403, 'Permission denied');
      throw err;
    }
    const st = await this.statFile(real);
    if (!st.isFile()) throw new FileError(400, 'Not a file');
    return real;
  }

  async readExternalText(rawPath: string): Promise<{
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    etag: string;
    mime: string;
    binary: boolean;
    tooLarge: boolean;
    content: string;
  }> {
    const real = await this.resolveExternalFile(rawPath);
    return this.readFilePayload(real, real);
  }

  async openExternalDownload(rawPath: string): Promise<{
    kind: 'file';
    abs: string;
    name: string;
    size: number;
    mtimeMs: number;
    mime: string;
  }> {
    const real = await this.resolveExternalFile(rawPath);
    const st = await this.statFile(real);
    const name = path.basename(real);
    return { kind: 'file', abs: real, name, size: st.size, mtimeMs: st.mtimeMs, mime: mimeFor(name) };
  }

  private async readFilePayload(abs: string, displayPath: string): Promise<{
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    etag: string;
    mime: string;
    binary: boolean;
    tooLarge: boolean;
    content: string;
  }> {
    const st = await this.statFile(abs);
    const name = path.basename(abs);
    const base = {
      path: displayPath,
      name,
      size: st.size,
      mtimeMs: st.mtimeMs,
      etag: etagOf(st),
      mime: mimeFor(name),
    };
    if (st.size > MAX_EDIT_BYTES) return { ...base, binary: false, tooLarge: true, content: '' };
    const buf = await fs.readFile(abs);
    const decoded = decodeUtf8OrNull(buf);
    if (decoded === null) return { ...base, binary: true, tooLarge: false, content: '' };
    return { ...base, binary: false, tooLarge: false, content: decoded };
  }

  private async statFile(abs: string): Promise<Stats> {
    try {
      const st = await fs.stat(abs);
      if (!st.isFile()) throw new FileError(400, 'Not a file');
      return st;
    } catch (err) {
      if (err instanceof FileError) throw err;
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new FileError(404, 'File not found');
      throw err;
    }
  }

  async writeText(
    cwd: string,
    rel: string,
    content: string,
    opts: { etag?: string; overwrite?: boolean },
  ): Promise<{ path: string; size: number; mtimeMs: number; etag: string }> {
    const root = await this.realRoot(cwd);
    const { abs, rel: cleanRel } = await this.resolve(root, rel);
    if (abs === root) throw new FileError(400, 'Invalid file path');
    if (Buffer.byteLength(content, 'utf8') > 64 * 1024 * 1024) throw new FileError(413, 'Content too large');
    let existing: Stats | null = null;
    try {
      existing = await fs.stat(abs);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (existing) {
      if (!existing.isFile()) throw new FileError(400, 'Not a file');
      if (!opts.overwrite && opts.etag !== undefined && opts.etag !== etagOf(existing)) {
        throw new FileError(409, 'File changed on disk since it was loaded', 'conflict', {
          etag: etagOf(existing),
          mtimeMs: existing.mtimeMs,
        });
      }
    } else if (opts.etag && !opts.overwrite) {
      throw new FileError(409, 'File was deleted on disk', 'conflict');
    }
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await this.resolve(root, cleanRel); // re-check after mkdir
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    try {
      await fs.writeFile(tmp, content, 'utf8');
      if (existing) await fs.chmod(tmp, existing.mode & 0o7777).catch(() => undefined);
      await fs.rename(tmp, abs);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
    const st = await fs.stat(abs);
    return { path: cleanRel, size: st.size, mtimeMs: st.mtimeMs, etag: etagOf(st) };
  }

  // ---------- create / rename / delete ----------

  async create(
    cwd: string,
    rel: string,
    type: 'file' | 'directory',
    content = '',
  ): Promise<FileEntry> {
    const root = await this.realRoot(cwd);
    const { abs, rel: cleanRel } = await this.resolve(root, rel);
    if (abs === root) throw new FileError(400, 'Invalid path');
    validateName(path.basename(abs));
    if (await exists(abs)) throw new FileError(409, `Already exists: ${cleanRel}`, 'exists');
    await fs.mkdir(type === 'directory' ? abs : path.dirname(abs), { recursive: true });
    await this.resolve(root, cleanRel);
    if (type === 'file') {
      try {
        await fs.writeFile(abs, content, { encoding: 'utf8', flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new FileError(409, `Already exists: ${cleanRel}`, 'exists');
        }
        throw err;
      }
    }
    const e = await this.entryFor(root, abs, path.basename(abs));
    if (!e) throw new FileError(500, 'Create failed');
    return e;
  }

  async rename(
    cwd: string,
    fromRel: string,
    toRel_: string,
    overwrite = false,
  ): Promise<FileEntry> {
    const root = await this.realRoot(cwd);
    const from = await this.resolve(root, fromRel, { followFinal: false });
    const to = await this.resolve(root, toRel_, { followFinal: false });
    if (from.abs === root || to.abs === root) throw new FileError(400, 'Cannot move the project root');
    validateName(path.basename(to.abs));
    if (!(await exists(from.abs))) throw new FileError(404, 'Source not found');
    if (to.abs === from.abs) throw new FileError(400, 'Source and destination are the same');
    if (isInside(from.abs, to.abs)) throw new FileError(400, 'Cannot move a folder into itself');
    if (await exists(to.abs)) {
      if (!overwrite) throw new FileError(409, `Already exists: ${to.rel}`, 'exists');
      const dst = await fs.lstat(to.abs);
      const src = await fs.lstat(from.abs);
      if (dst.isDirectory() || src.isDirectory()) {
        throw new FileError(409, 'Cannot overwrite a folder', 'exists');
      }
      await fs.rm(to.abs, { force: true });
    }
    await fs.mkdir(path.dirname(to.abs), { recursive: true });
    await this.resolve(root, to.rel, { followFinal: false });
    await fs.rename(from.abs, to.abs);
    const e = await this.entryFor(root, to.abs, path.basename(to.abs));
    if (!e) throw new FileError(500, 'Rename failed');
    return e;
  }

  async remove(cwd: string, rel: string): Promise<{ path: string }> {
    const root = await this.realRoot(cwd);
    const { abs, rel: cleanRel } = await this.resolve(root, rel, { followFinal: false });
    if (abs === root) throw new FileError(400, 'Cannot delete the project root');
    if (!(await exists(abs))) throw new FileError(404, 'Not found');
    await fs.rm(abs, { recursive: true, force: true });
    return { path: cleanRel };
  }

  // ---------- download ----------

  /** Describe how to serve a file download, or null if the path is a directory. */
  async openDownload(
    cwd: string,
    rel: string,
  ): Promise<
    | { kind: 'file'; abs: string; name: string; size: number; mtimeMs: number; mime: string }
    | { kind: 'directory'; root: string; abs: string; name: string }
  > {
    const root = await this.realRoot(cwd);
    const { abs } = await this.resolve(root, rel);
    let st: Stats;
    try {
      st = await fs.stat(abs);
    } catch {
      throw new FileError(404, 'Not found');
    }
    if (st.isDirectory()) {
      return { kind: 'directory', root, abs, name: path.basename(abs) || path.basename(root) };
    }
    if (!st.isFile()) throw new FileError(400, 'Not a regular file');
    const name = path.basename(abs);
    return { kind: 'file', abs, name, size: st.size, mtimeMs: st.mtimeMs, mime: mimeFor(name) };
  }

  /** Collect files for zipping, with size cap. Symlinks are not followed. */
  async collectZipEntries(
    root: string,
    dirAbs: string,
  ): Promise<{ entries: ZipSource[]; totalBytes: number }> {
    const entries: ZipSource[] = [];
    let total = 0;
    const walk = async (dir: string, prefix: string): Promise<void> => {
      const names = await fs.readdir(dir, { withFileTypes: true });
      names.sort((a, b) => a.name.localeCompare(b.name));
      if (names.length === 0 && prefix) {
        entries.push({ name: `${prefix}`, abs: dir, isDir: true, size: 0, mtimeMs: (await fs.stat(dir)).mtimeMs });
      }
      for (const d of names) {
        if (dir === root && d.name === UPLOAD_TMP_DIR) continue;
        const abs = path.join(dir, d.name);
        if (d.isDirectory()) {
          await walk(abs, `${prefix}${d.name}/`);
        } else if (d.isFile()) {
          const st = await fs.stat(abs);
          total += st.size;
          if (total > this.maxZipBytes) {
            throw new FileError(
              413,
              `Folder is too large to download as a zip (limit ${Math.round(this.maxZipBytes / 1024 / 1024)} MB). Download smaller parts instead.`,
              'too_large',
            );
          }
          entries.push({ name: `${prefix}${d.name}`, abs, isDir: false, size: st.size, mtimeMs: st.mtimeMs });
        }
        if (entries.length > MAX_ZIP_ENTRIES) {
          throw new FileError(413, `Folder has too many files to zip (limit ${MAX_ZIP_ENTRIES}).`, 'too_large');
        }
      }
    };
    await walk(dirAbs, '');
    return { entries, totalBytes: total };
  }

  // ---------- chunked upload ----------

  private uploads = new Map<string, UploadMeta>();
  private lastSweepByRoot = new Map<string, number>();

  private tmpDir(root: string): string {
    return path.join(root, UPLOAD_TMP_DIR);
  }

  private partPath(root: string, id: string): string {
    return path.join(this.tmpDir(root), `${id}.part`);
  }

  private async loadMeta(root: string, id: string): Promise<UploadMeta> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new FileError(400, 'Invalid upload id');
    const cached = this.uploads.get(`${root}\0${id}`);
    if (cached) return cached;
    try {
      const meta = JSON.parse(await fs.readFile(path.join(this.tmpDir(root), `${id}.json`), 'utf8')) as UploadMeta;
      const st = await fs.stat(this.partPath(root, id));
      meta.received = Math.min(meta.received, st.size);
      this.uploads.set(`${root}\0${id}`, meta);
      return meta;
    } catch {
      throw new FileError(404, 'Upload not found or expired', 'upload_gone');
    }
  }

  private async saveMeta(root: string, meta: UploadMeta): Promise<void> {
    await fs.writeFile(path.join(this.tmpDir(root), `${meta.id}.json`), JSON.stringify(meta));
  }

  async sweepUploads(root: string, maxAgeMs = STALE_UPLOAD_MS): Promise<number> {
    let removed = 0;
    let names: string[] = [];
    try {
      names = await fs.readdir(this.tmpDir(root));
    } catch {
      return 0;
    }
    const now = Date.now();
    for (const n of names) {
      const full = path.join(this.tmpDir(root), n);
      try {
        const st = await fs.stat(full);
        if (now - st.mtimeMs > maxAgeMs) {
          await fs.rm(full, { force: true });
          this.uploads.delete(`${root}\0${n.replace(/\.(part|json)$/, '')}`);
          removed += 1;
        }
      } catch {
        // ignore
      }
    }
    if (names.length > 0 && removed >= names.length) {
      await fs.rmdir(this.tmpDir(root)).catch(() => undefined);
    }
    return removed;
  }

  async uploadInit(
    cwd: string,
    dir: string,
    name: string,
    size: number,
    overwrite: boolean,
  ): Promise<{ uploadId: string; chunkSize: number; maxBytes: number }> {
    const root = await this.realRoot(cwd);
    validateName(name);
    if (!Number.isFinite(size) || size < 0) throw new FileError(400, 'Invalid size');
    if (size > this.maxUploadBytes) {
      throw new FileError(
        413,
        `File is too large (limit ${Math.round(this.maxUploadBytes / 1024 / 1024)} MB)`,
        'too_large',
      );
    }
    const target = await this.resolve(root, path.posix.join(dir.replace(/\\/g, '/'), name));
    if (target.abs === root) throw new FileError(400, 'Invalid path');
    if (!overwrite && (await exists(target.abs))) {
      throw new FileError(409, `Already exists: ${target.rel}`, 'exists');
    }
    const lastSweep = this.lastSweepByRoot.get(root) ?? 0;
    if (Date.now() - lastSweep > 10 * 60 * 1000) {
      this.lastSweepByRoot.set(root, Date.now());
      void this.sweepUploads(root);
    }
    await fs.mkdir(this.tmpDir(root), { recursive: true });
    const id = crypto.randomBytes(16).toString('hex');
    const meta: UploadMeta = {
      id,
      dir: path.posix.dirname(target.rel) === '.' ? '' : path.posix.dirname(target.rel),
      name,
      size,
      overwrite,
      received: 0,
      createdAt: Date.now(),
      touchedAt: Date.now(),
    };
    await fs.writeFile(this.partPath(root, id), '');
    await this.saveMeta(root, meta);
    this.uploads.set(`${root}\0${id}`, meta);
    return { uploadId: id, chunkSize: MAX_CHUNK_BYTES, maxBytes: this.maxUploadBytes };
  }

  async uploadStatus(cwd: string, id: string): Promise<{ received: number; size: number }> {
    const root = await this.realRoot(cwd);
    const meta = await this.loadMeta(root, id);
    return { received: meta.received, size: meta.size };
  }

  async uploadChunk(
    cwd: string,
    id: string,
    offset: number,
    body: Readable,
  ): Promise<{ received: number }> {
    const root = await this.realRoot(cwd);
    const meta = await this.loadMeta(root, id);
    if (!Number.isInteger(offset) || offset < 0) throw new FileError(400, 'Invalid offset');
    if (offset > meta.received) {
      throw new FileError(409, 'Offset is ahead of received data', 'offset', { received: meta.received });
    }
    const out = createWriteStream(this.partPath(root, id), { flags: 'r+', start: offset });
    let written = 0;
    const limiter = new PassThrough();
    let failed: Error | null = null;
    const pipeDone = new Promise<void>((resolve, reject) => {
      let settled = false;
      const doneErr = (err: Error) => {
        if (settled) return;
        settled = true;
        failed = err;
        body.unpipe(limiter);
        limiter.destroy();
        out.destroy();
        reject(err);
      };
      out.on('error', doneErr);
      out.on('close', () => {
        if (settled) return;
        settled = true;
        if (failed) reject(failed);
        else resolve();
      });
      body.on('error', doneErr);
      body.on('aborted', () => doneErr(new FileError(400, 'Upload aborted')));
      limiter.on('error', doneErr);
    });
    body.on('data', (c: Buffer) => {
      written += c.length;
      if (written > MAX_CHUNK_BYTES || offset + written > meta.size) {
        const err = new FileError(413, 'Chunk exceeds allowed size', 'too_large');
        failed = err;
        body.unpipe(limiter);
        limiter.destroy(err);
        out.destroy();
      }
    });
    body.pipe(limiter).pipe(out);
    await pipeDone;
    if (offset + written > meta.received) {
      meta.received = offset + written;
    }
    meta.touchedAt = Date.now();
    await this.saveMeta(root, meta).catch(() => undefined);
    return { received: meta.received };
  }

  async uploadFinish(
    cwd: string,
    id: string,
    overwriteOverride?: boolean,
  ): Promise<FileEntry> {
    const root = await this.realRoot(cwd);
    const meta = await this.loadMeta(root, id);
    const overwrite = overwriteOverride ?? meta.overwrite;
    if (meta.received !== meta.size) {
      throw new FileError(409, 'Upload is incomplete', 'incomplete', { received: meta.received, size: meta.size });
    }
    const part = this.partPath(root, id);
    const st = await fs.stat(part);
    if (st.size !== meta.size) {
      throw new FileError(409, 'Upload is incomplete', 'incomplete', { received: st.size, size: meta.size });
    }
    const target = await this.resolve(root, path.posix.join(meta.dir, meta.name));
    if (!overwrite && (await exists(target.abs))) {
      throw new FileError(409, `Already exists: ${target.rel}`, 'exists');
    }
    if (overwrite && (await exists(target.abs))) {
      const t = await fs.lstat(target.abs);
      if (t.isDirectory()) throw new FileError(409, 'A folder with that name exists', 'exists');
    }
    await fs.mkdir(path.dirname(target.abs), { recursive: true });
    await this.resolve(root, target.rel);
    await fs.rename(part, target.abs);
    await fs.rm(path.join(this.tmpDir(root), `${id}.json`), { force: true });
    this.uploads.delete(`${root}\0${id}`);
    await fs.rmdir(this.tmpDir(root)).catch(() => undefined);
    const e = await this.entryFor(root, target.abs, meta.name);
    if (!e) throw new FileError(500, 'Upload finalize failed');
    return e;
  }

  async uploadCancel(cwd: string, id: string): Promise<void> {
    const root = await this.realRoot(cwd);
    if (!/^[a-f0-9]{32}$/.test(id)) throw new FileError(400, 'Invalid upload id');
    await fs.rm(this.partPath(root, id), { force: true });
    await fs.rm(path.join(this.tmpDir(root), `${id}.json`), { force: true });
    this.uploads.delete(`${root}\0${id}`);
    await fs.rmdir(this.tmpDir(root)).catch(() => undefined);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

const FILE_NAME_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const LIST_STAT_CONCURRENCY = 32;
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers: Array<Promise<void>> = [];
  for (let w = 0; w < workerCount; w += 1) {
    workers.push(
      (async () => {
        while (true) {
          const i = nextIdx++;
          if (i >= items.length) break;
          results[i] = await fn(items[i]!);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}

function decodeUtf8OrNull(buf: Buffer): string | null {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return null;
  try {
    return FATAL_UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

// ---------- streaming zip writer ----------

export interface ZipSource {
  name: string; // forward slashes; directories end with '/'
  abs: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

function dosDateTime(ms: number): { time: number; date: number } {
  const d = new Date(ms);
  const year = Math.max(1980, d.getFullYear());
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const STORE_EXT = /\.(zip|gz|tgz|bz2|xz|7z|rar|jpe?g|png|gif|webp|avif|mp3|mp4|m4a|mov|webm|ogg|woff2?|pdf)$/i;

/**
 * Stream a zip (no zip64, entries limited upstream) to `out`. Uses data descriptors so each file is
 * streamed once, never buffered whole. Resolves when finished; rejects on error.
 */
export async function writeZip(
  sources: ZipSource[],
  out: NodeJS.WritableStream & { destroyed?: boolean },
): Promise<void> {
  let offset = 0;
  const central: Buffer[] = [];

  const write = (buf: Buffer): Promise<void> => {
    offset += buf.length;
    if (out.write(buf)) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const onDrain = (): void => {
        cleanup();
        resolve();
      };
      const onClose = (): void => {
        cleanup();
        reject(new Error('Client disconnected'));
      };
      const cleanup = (): void => {
        out.removeListener('drain', onDrain);
        out.removeListener('close', onClose);
      };
      out.once('drain', onDrain);
      out.once('close', onClose);
    });
  };

  for (const src of sources) {
    if (out.destroyed) throw new Error('Client disconnected');
    const nameBuf = Buffer.from(src.isDir ? src.name : src.name, 'utf8');
    const { time, date } = dosDateTime(src.mtimeMs);
    const method = src.isDir || STORE_EXT.test(src.name) ? 0 : 8;
    const flags = 0x0008 | 0x0800; // data descriptor + utf8 names
    const localOffset = offset;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(src.isDir ? 0x0800 : flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(0, 18);
    local.writeUInt32LE(0, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    await write(Buffer.concat([local, nameBuf]));

    let crc = 0;
    let uncompressed = 0;
    let compressed = 0;
    if (!src.isDir) {
      const crcT = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          crc = zlib.crc32(chunk, crc);
          uncompressed += chunk.length;
          cb(null, chunk);
        },
      });
      const stages: (NodeJS.ReadableStream | NodeJS.WritableStream)[] = [createReadStream(src.abs), crcT];
      if (method === 8) stages.push(zlib.createDeflateRaw({ level: 6 }));
      const last = (pipeline as (...a: unknown[]) => Readable)(...stages, () => undefined);
      for await (const chunk of last) {
        const b = chunk as Buffer;
        compressed += b.length;
        await write(b);
      }
      if (method === 0) compressed = uncompressed;
    }

    if (!src.isDir) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc >>> 0, 4);
      dd.writeUInt32LE(compressed, 8);
      dd.writeUInt32LE(uncompressed, 12);
      await write(dd);
    }

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE((3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(src.isDir ? 0x0800 : flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc >>> 0, 16);
    cd.writeUInt32LE(compressed, 20);
    cd.writeUInt32LE(uncompressed, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(((src.isDir ? 0o40755 : 0o100644) << 16) >>> 0, 38);
    cd.writeUInt32LE(localOffset, 42);
    central.push(Buffer.concat([cd, nameBuf]));
  }

  const cdStart = offset;
  for (const c of central) await write(c);
  const cdSize = offset - cdStart;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(cdSize, 12);
  end.writeUInt32LE(cdStart, 16);
  await write(end);
  await new Promise<void>((resolve) => out.end(resolve));
}
