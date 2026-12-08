import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { canInline, FileError, FileService, writeZip } from './services/file-service.js';

const gzipAsync = promisify(gzip);
const GZIP_MIN_BYTES = 2048;

export interface FileRouteContext {
  /** Registered workspace roots (absolute). */
  getAllowedRoots: () => Promise<string[]>;
  defaultCwd: string;
  files: FileService;
}

const LEGACY = new Set(['/api/files/tree', '/api/files/read', '/api/files/write', '/api/files/search']);
const MAX_EDIT_JSON_BODY = 16 * 1024 * 1024;
const MAX_META_JSON_BODY = 128 * 1024;

function acceptsGzip(req: IncomingMessage): boolean {
  const enc = req.headers['accept-encoding'];
  if (!enc) return false;
  const raw = Array.isArray(enc) ? enc.join(',') : enc;
  return /\bgzip\b/i.test(raw);
}

async function send(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
): Promise<void> {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (body.length > GZIP_MIN_BYTES && acceptsGzip(req)) {
    headers['Vary'] = 'Accept-Encoding';
    try {
      const gz = await gzipAsync(body);
      if (!res.writableEnded) {
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = String(gz.length);
        res.writeHead(status, headers);
        res.end(gz);
      }
      return;
    } catch {
      // Fall through to uncompressed JSON
    }
  }
  if (!res.writableEnded) {
    headers['Content-Length'] = String(body.length);
    res.writeHead(status, headers);
    res.end(body);
  }
}

async function readBody<T>(req: IncomingMessage, maxBytes: number): Promise<T> {
  const ct = req.headers['content-type'];
  if (ct && !/^application\/json(?:\s*;|$)/i.test(ct.trim())) {
    throw new FileError(415, 'Content-Type must be application/json');
  }
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new FileError(413, 'Request body too large');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += b.length;
    if (total > maxBytes) throw new FileError(413, 'Request body too large');
    chunks.push(b);
  }
  const raw = (chunks.length === 1 ? chunks[0]!.toString('utf8') : Buffer.concat(chunks, total).toString('utf8')).trim();
  if (!raw) return {} as T;
  if (!ct) {
    throw new FileError(415, 'Content-Type must be application/json');
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new FileError(400, 'Invalid JSON body');
  }
}

function contentDisposition(kind: 'attachment' | 'inline', name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function parseRange(header: string, size: number): { start: number; end: number } | 'invalid' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null; // ignore malformed / multi-range, serve full
  let start: number;
  let end: number;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

function streamFileResponse(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  target: { abs: string; name: string; size: number; mtimeMs: number; mime: string },
  wantInline: boolean,
): void {
  const inline = wantInline && canInline(target.mime);
  const headers: Record<string, string | number> = {
    'Content-Type': target.mime,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', target.name),
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
    'Last-Modified': new Date(target.mtimeMs).toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy':
      "sandbox; default-src 'none'; frame-ancestors 'none'; img-src 'self' data:; style-src 'unsafe-inline'; media-src 'self'",
  };
  let start = 0;
  let end = target.size - 1;
  let status = 200;
  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const r = parseRange(rangeHeader, target.size);
    if (r === 'invalid') {
      res.writeHead(416, { 'Content-Range': `bytes */${target.size}`, 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (r) {
      start = r.start;
      end = r.end;
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${target.size}`;
    }
  }
  const length = target.size === 0 ? 0 : end - start + 1;
  headers['Content-Length'] = length;
  res.writeHead(status, headers);
  if (method === 'HEAD' || length === 0) {
    res.end();
    return;
  }
  const stream = createReadStream(target.abs, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * Handles the file-manager API under /api/files/*. Returns false for routes it does not own
 * (legacy tree/read/write/search), so the caller can fall through.
 */
export async function handleFileRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: FileRouteContext,
): Promise<boolean> {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/files/') || LEGACY.has(pathname)) return false;
  const method = req.method ?? 'GET';
  const fsvc = ctx.files;
  res.setHeader('Cache-Control', 'no-store');

  try {
    const q = (k: string): string => url.searchParams.get(k) ?? '';

    const checkCwd = async (cwd: string | undefined): Promise<string> => {
      const value = cwd || ctx.defaultCwd;
      const real = await fsvc.realRoot(value);
      const roots = [ctx.defaultCwd, ...(await ctx.getAllowedRoots())];
      for (const r of roots) {
        let rr: string;
        try {
          rr = await fs.realpath(path.resolve(r));
        } catch {
          continue;
        }
        if (real === rr || real.startsWith(rr + path.sep)) return real;
      }
      throw new FileError(403, 'Folder is not a registered project', 'forbidden');
    };

    // ---- reads ----
    if (pathname === '/api/files/list' && method === 'GET') {
      await send(req, res, 200, await fsvc.list(await checkCwd(q('cwd')), q('path')));
      return true;
    }
    if (pathname === '/api/files/stat' && method === 'GET') {
      await send(req, res, 200, await fsvc.stat(await checkCwd(q('cwd')), q('path')));
      return true;
    }
    if (pathname === '/api/files/open' && method === 'GET') {
      await send(req, res, 200, await fsvc.readText(await checkCwd(q('cwd')), q('path')));
      return true;
    }
    if (pathname === '/api/files/preview' && method === 'GET') {
      await send(req, res, 200, await fsvc.readExternalText(q('path')));
      return true;
    }
    if (pathname === '/api/files/preview/raw' && (method === 'GET' || method === 'HEAD')) {
      const target = await fsvc.openExternalDownload(q('path'));
      streamFileResponse(req, res, method, target, q('inline') === '1');
      return true;
    }

    if (pathname === '/api/files/download' && (method === 'GET' || method === 'HEAD')) {
      const cwd = await checkCwd(q('cwd'));
      const target = await fsvc.openDownload(cwd, q('path'));
      const wantInline = q('inline') === '1';

      if (target.kind === 'directory') {
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': contentDisposition('attachment', `${target.name}.zip`),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        if (method === 'HEAD') {
          res.end();
          return true;
        }
        const { entries } = await fsvc.collectZipEntries(target.root, target.abs);
        const top = `${target.name}/`;
        const sources = [
          { name: top, abs: target.abs, isDir: true, size: 0, mtimeMs: Date.now() },
          ...entries.map((e) => ({ ...e, name: top + e.name })),
        ];
        try {
          await writeZip(sources, res);
        } catch {
          res.destroy();
        }
        return true;
      }

      streamFileResponse(req, res, method, target, wantInline);
      return true;
    }

    // ---- uploads ----
    if (pathname === '/api/files/upload/chunk' && method === 'PUT') {
      const cwd = await checkCwd(q('cwd'));
      const out = await fsvc.uploadChunk(cwd, q('uploadId'), Number(q('offset')), req);
      await send(req, res, 200, out);
      return true;
    }
    if (pathname === '/api/files/upload/status' && method === 'GET') {
      await send(req, res, 200, await fsvc.uploadStatus(await checkCwd(q('cwd')), q('uploadId')));
      return true;
    }
    if (pathname === '/api/files/upload' && method === 'DELETE') {
      await fsvc.uploadCancel(await checkCwd(q('cwd')), q('uploadId'));
      await send(req, res, 200, { ok: true });
      return true;
    }

    // ---- JSON mutations ----
    if (method === 'POST') {
      const isContentRoute = pathname === '/api/files/save' || pathname === '/api/files/create';
      const body = await readBody<Record<string, unknown>>(
        req,
        isContentRoute ? MAX_EDIT_JSON_BODY : MAX_META_JSON_BODY,
      );
      const str = (k: string): string => (typeof body[k] === 'string' ? (body[k] as string) : '');
      const cwd = await checkCwd(str('cwd'));

      switch (pathname) {
        case '/api/files/save': {
          if (!str('path')) throw new FileError(400, 'path is required');
          if (typeof body.content !== 'string') throw new FileError(400, 'content is required');
          await send(
            req,
            res,
            200,
            await fsvc.writeText(cwd, str('path'), body.content, {
              etag: typeof body.etag === 'string' ? body.etag : undefined,
              overwrite: body.overwrite === true,
            }),
          );
          return true;
        }
        case '/api/files/create': {
          const type = body.type === 'directory' ? 'directory' : 'file';
          if (!str('path')) throw new FileError(400, 'path is required');
          await send(req, res, 201, await fsvc.create(cwd, str('path'), type, str('content')));
          return true;
        }
        case '/api/files/rename': {
          if (!str('from') || !str('to')) throw new FileError(400, 'from and to are required');
          await send(req, res, 200, await fsvc.rename(cwd, str('from'), str('to'), body.overwrite === true));
          return true;
        }
        case '/api/files/delete': {
          if (body.confirm !== true) throw new FileError(400, 'Deletion must be confirmed (confirm: true)');
          if (!str('path')) throw new FileError(400, 'path is required');
          await send(req, res, 200, await fsvc.remove(cwd, str('path')));
          return true;
        }
        case '/api/files/upload/init': {
          const size = Number(body.size);
          await send(req, res, 201, await fsvc.uploadInit(cwd, str('dir'), str('name'), size, body.overwrite === true));
          return true;
        }
        case '/api/files/upload/finish': {
          const entry = await fsvc.uploadFinish(
            cwd,
            str('uploadId'),
            typeof body.overwrite === 'boolean' ? body.overwrite : undefined,
          );
          await send(req, res, 200, entry);
          return true;
        }
        default:
          break;
      }
    }

    await send(req, res, 404, { error: `Unknown file route: ${method} ${pathname}` });
    return true;
  } catch (err) {
    if (res.headersSent) {
      res.destroy();
      return true;
    }
    if (err instanceof FileError) {
      await send(req, res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.extra ?? {}) });
    } else {
      await send(req, res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
}
