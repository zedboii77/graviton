import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { startServer, type GravitonServer } from '../index.js';

let srv: GravitonServer;
let base: string;
let ws: string;
let data: string;
let outside: string;

const j = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const api = (p: string, params: Record<string, string> = {}): string =>
  `${base}/api/files/${p}?${new URLSearchParams({ cwd: ws, ...params })}`;
const post = (p: string, body: Record<string, unknown>): Promise<Response> =>
  fetch(`${base}/api/files/${p}`, j({ cwd: ws, ...body }));

before(async () => {
  ws = await mkdtemp(path.join(os.tmpdir(), 'gc-files-ws-'));
  data = await mkdtemp(path.join(os.tmpdir(), 'gc-files-data-'));
  outside = await mkdtemp(path.join(os.tmpdir(), 'gc-files-out-'));
  await writeFile(path.join(outside, 'secret.txt'), 'top secret');
  await writeFile(path.join(ws, 'hello.txt'), 'hello world\n');
  await writeFile(path.join(ws, '.hidden'), 'h');
  await mkdir(path.join(ws, 'src/deep'), { recursive: true });
  await writeFile(path.join(ws, 'src/a.ts'), 'export const a = 1;\n'.repeat(500));
  await writeFile(path.join(ws, 'src/deep/b.bin'), Buffer.from([0, 1, 2, 3, 255, 0]));
  await mkdir(path.join(ws, 'empty'));
  await symlink(outside, path.join(ws, 'escape-link'));
  srv = await startServer({
    port: 0,
    host: '127.0.0.1',
    defaultCwd: ws,
    dataDir: data,
    agyBin: '/nonexistent/agy',
    userHome: data,
  });
  base = `http://127.0.0.1:${srv.port}`;
});

after(async () => {
  await srv.close();
  await Promise.all([ws, data, outside].map((d) => rm(d, { recursive: true, force: true })));
});

describe('file manager API', () => {
  it('lists one level, dirs first, flags hidden, hides escaping symlinks', async () => {
    const res = await fetch(api('list'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { entries } = (await res.json()) as { entries: { name: string; type: string; hidden: boolean }[] };
    const names = entries.map((e) => e.name);
    assert.deepEqual(names.slice(0, 2), ['empty', 'src']);
    assert.ok(names.includes('hello.txt'));
    assert.equal(entries.find((e) => e.name === '.hidden')?.hidden, true);
    assert.ok(!names.includes('escape-link'));
    const sub = (await (await fetch(api('list', { path: 'src' }))).json()) as { entries: { name: string }[] };
    assert.deepEqual(sub.entries.map((e) => e.name), ['deep', 'a.ts']);
  });

  it('rejects traversal, absolute paths, NUL bytes, symlink escapes, unknown roots', async () => {
    for (const p of ['../x', '..', 'src/../../x', '/etc/passwd', 'a\0b', 'escape-link', 'escape-link/secret.txt']) {
      const r = await fetch(api('open', { path: p }));
      assert.ok([400, 403].includes(r.status), `open ${JSON.stringify(p)} -> ${r.status}`);
    }
    assert.equal((await post('create', { path: '../evil.txt', type: 'file' })).status, 403);
    assert.equal((await post('create', { path: 'escape-link/evil.txt', type: 'file' })).status, 403);
    assert.equal((await post('rename', { from: 'hello.txt', to: '../moved.txt' })).status, 403);
    assert.equal((await post('save', { path: 'escape-link/secret.txt', content: 'x' })).status, 403);
    assert.equal((await readFile(path.join(outside, 'secret.txt'), 'utf8')), 'top secret');
    const r = await fetch(`${base}/api/files/list?cwd=${encodeURIComponent(outside)}`);
    assert.equal(r.status, 403);
    const dl = await fetch(api('download', { path: 'escape-link/secret.txt' }));
    assert.equal(dl.status, 403);
  });

  it('opens text, flags binary', async () => {
    const t = (await (await fetch(api('open', { path: 'hello.txt' }))).json()) as Record<string, unknown>;
    assert.equal(t.content, 'hello world\n');
    assert.equal(t.binary, false);
    assert.ok(t.etag);
    const b = (await (await fetch(api('open', { path: 'src/deep/b.bin' }))).json()) as Record<string, unknown>;
    assert.equal(b.binary, true);
    assert.equal(b.content, '');
  });

  it('creates, renames, deletes (confirm required)', async () => {
    let r = await post('create', { path: 'new/dir/file.md', type: 'file', content: '# hi' });
    assert.equal(r.status, 201);
    assert.equal((await post('create', { path: 'new/dir/file.md', type: 'file' })).status, 409);
    r = await post('create', { path: 'made/by/mkdirp', type: 'directory' });
    assert.equal(r.status, 201);
    assert.ok((await stat(path.join(ws, 'made/by/mkdirp'))).isDirectory());

    r = await post('rename', { from: 'new/dir/file.md', to: 'moved/renamed.md' });
    assert.equal(r.status, 200);
    assert.equal(await readFile(path.join(ws, 'moved/renamed.md'), 'utf8'), '# hi');
    assert.equal((await post('rename', { from: 'moved/renamed.md', to: 'hello.txt' })).status, 409);
    assert.equal((await post('rename', { from: 'new', to: 'new/inner' })).status, 400);

    assert.equal((await post('delete', { path: 'moved' })).status, 400); // no confirm
    assert.equal((await post('delete', { path: 'moved', confirm: true })).status, 200);
    await assert.rejects(stat(path.join(ws, 'moved')));
    assert.equal((await post('delete', { path: '', confirm: true })).status, 400);
    assert.equal((await post('delete', { path: '.', confirm: true })).status, 400);
    assert.equal((await post('delete', { path: 'nope', confirm: true })).status, 404);
  });

  it('save detects write conflicts with 409', async () => {
    await post('create', { path: 'c.txt', type: 'file', content: 'one' });
    const loaded = (await (await fetch(api('open', { path: 'c.txt' }))).json()) as { etag: string };
    const ok = await post('save', { path: 'c.txt', content: 'two', etag: loaded.etag });
    assert.equal(ok.status, 200);
    const fresh = (await ok.json()) as { etag: string };
    // someone else changes the file
    await new Promise((r) => setTimeout(r, 15));
    await writeFile(path.join(ws, 'c.txt'), 'external edit!');
    const conflict = await post('save', { path: 'c.txt', content: 'three', etag: fresh.etag });
    assert.equal(conflict.status, 409);
    const body = (await conflict.json()) as { code: string; error: string };
    assert.equal(body.code, 'conflict');
    assert.equal(await readFile(path.join(ws, 'c.txt'), 'utf8'), 'external edit!');
    const forced = await post('save', { path: 'c.txt', content: 'three', etag: fresh.etag, overwrite: true });
    assert.equal(forced.status, 200);
    assert.equal(await readFile(path.join(ws, 'c.txt'), 'utf8'), 'three');
  });

  it('chunked upload with resume, conflict handling, finalize', async () => {
    const payload = Buffer.alloc(300_000);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) & 255;
    const init = async (name: string, overwrite = false): Promise<Response> =>
      post('upload/init', { dir: 'uploads', name, size: payload.length, overwrite });
    let r = await init('big.bin');
    assert.equal(r.status, 201);
    const { uploadId } = (await r.json()) as { uploadId: string };
    const put = (offset: number, buf: Buffer): Promise<Response> =>
      fetch(api('upload/chunk', { uploadId, offset: String(offset) }), { method: 'PUT', body: buf });

    assert.equal((await put(0, payload.subarray(0, 100_000))).status, 200);
    assert.equal((await put(200_000, payload.subarray(200_000))).status, 409); // gap
    const status = (await (await fetch(api('upload/status', { uploadId }))).json()) as { received: number };
    assert.equal(status.received, 100_000);
    // finish too early
    assert.equal((await post('upload/finish', { uploadId })).status, 409);
    // retry same chunk (idempotent) then continue
    assert.equal((await put(0, payload.subarray(0, 100_000))).status, 200);
    assert.equal((await put(100_000, payload.subarray(100_000))).status, 200);
    r = await post('upload/finish', { uploadId });
    assert.equal(r.status, 200);
    const done = Buffer.from(await readFile(path.join(ws, 'uploads/big.bin')));
    assert.ok(done.equals(payload));
    await assert.rejects(stat(path.join(ws, '.graviton-uploads')), 'temp dir cleaned up');

    // name conflict
    assert.equal((await init('big.bin')).status, 409);
    assert.equal((await init('big.bin', true)).status, 201);
    // bad names / oversize chunks
    assert.equal((await post('upload/init', { dir: '', name: '../x', size: 1 })).status, 400);
    assert.equal((await post('upload/init', { dir: '../..', name: 'x', size: 1 })).status, 403);
    const small = (await (await post('upload/init', { dir: '', name: 's.bin', size: 5 })).json()) as { uploadId: string };
    const over = await fetch(api('upload/chunk', { uploadId: small.uploadId, offset: '0' }), {
      method: 'PUT',
      body: Buffer.alloc(10),
    });
    assert.ok(over.status >= 400);
    // cancel
    assert.equal((await fetch(api('upload', { uploadId: small.uploadId }), { method: 'DELETE' })).status, 200);
    assert.equal((await fetch(api('upload/status', { uploadId: small.uploadId }))).status, 404);
  });

  it('downloads files with headers and range support', async () => {
    await writeFile(path.join(ws, 'café ü.txt'), '0123456789');
    const res = await fetch(api('download', { path: 'café ü.txt' }));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '0123456789');
    const cd = res.headers.get('content-disposition') ?? '';
    assert.match(cd, /^attachment; filename="caf_ _\.txt"; filename\*=UTF-8''caf%C3%A9%20%C3%BC\.txt$/);
    assert.equal(res.headers.get('content-length'), '10');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const part = await fetch(api('download', { path: 'café ü.txt' }), { headers: { Range: 'bytes=2-5' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
    assert.equal(await part.text(), '2345');
    const suffix = await fetch(api('download', { path: 'café ü.txt' }), { headers: { Range: 'bytes=-3' } });
    assert.equal(await suffix.text(), '789');
    const open = await fetch(api('download', { path: 'café ü.txt' }), { headers: { Range: 'bytes=7-' } });
    assert.equal(await open.text(), '789');
    const bad = await fetch(api('download', { path: 'café ü.txt' }), { headers: { Range: 'bytes=50-60' } });
    assert.equal(bad.status, 416);

    // html is never served inline
    await writeFile(path.join(ws, 'x.html'), '<script>1</script>');
    const html = await fetch(api('download', { path: 'x.html', inline: '1' }));
    assert.match(html.headers.get('content-disposition') ?? '', /^attachment/);
    await writeFile(path.join(ws, 'p.png'), Buffer.from([137, 80, 78, 71]));
    const png = await fetch(api('download', { path: 'p.png', inline: '1' }));
    assert.match(png.headers.get('content-disposition') ?? '', /^inline/);
    assert.equal(png.headers.get('content-type'), 'image/png');
  });

  it('streams a folder as a valid zip', async () => {
    const res = await fetch(api('download', { path: 'src' }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/zip');
    assert.match(res.headers.get('content-disposition') ?? '', /src\.zip/);
    const buf = Buffer.from(await res.arrayBuffer());
    const tmp = path.join(data, 'out.zip');
    await writeFile(tmp, buf);

    // Parse central directory ourselves.
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(eocd >= 0);
    const count = buf.readUInt16LE(eocd + 10);
    let off = buf.readUInt32LE(eocd + 16);
    const names: string[] = [];
    for (let i = 0; i < count; i += 1) {
      assert.equal(buf.readUInt32LE(off), 0x02014b50);
      const method = buf.readUInt16LE(off + 10);
      const crc = buf.readUInt32LE(off + 16);
      const csize = buf.readUInt32LE(off + 20);
      const usize = buf.readUInt32LE(off + 24);
      const nlen = buf.readUInt16LE(off + 28);
      const lho = buf.readUInt32LE(off + 42);
      const name = buf.subarray(off + 46, off + 46 + nlen).toString('utf8');
      names.push(name);
      if (!name.endsWith('/')) {
        const dataStart = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
        const raw = buf.subarray(dataStart, dataStart + csize);
        const content = method === 8 ? zlib.inflateRawSync(raw) : raw;
        assert.equal(content.length, usize);
        assert.equal(zlib.crc32(content), crc);
        const real = await readFile(path.join(ws, name));
        assert.ok(real.equals(content), `content of ${name}`);
      }
      off += 46 + nlen + buf.readUInt16LE(off + 30) + buf.readUInt16LE(off + 32);
    }
    assert.deepEqual(names.sort(), ['src/', 'src/a.ts', 'src/deep/b.bin']);

    try {
      const listing = execFileSync('unzip', ['-l', tmp]).toString();
      assert.match(listing, /src\/a\.ts/);
      execFileSync('unzip', ['-tq', tmp]);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  });

  it('keeps legacy routes working', async () => {
    const tree = await fetch(`${base}/api/files/tree?cwd=${encodeURIComponent(ws)}`);
    assert.equal(tree.status, 200);
    const read = await fetch(`${base}/api/files/read?cwd=${encodeURIComponent(ws)}&path=hello.txt`);
    assert.equal(read.status, 200);
  });
});
