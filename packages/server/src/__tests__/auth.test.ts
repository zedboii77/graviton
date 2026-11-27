import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { loadServerConfig } from '../config.js';
import { startServer } from '../index.js';
import {
  AUTH_COOKIE_NAME,
  WebUiAuthService,
  isSameOriginRequest,
  parseCookies,
  parseRequestUrl,
} from '../services/auth-service.js';
import { PERSONAL_AUTH, buildAgySpawnEnv, resolveAgyProfile } from '../services/agy-profile.js';
import { TerminalService } from '../services/terminal-service.js';

function fakeReq(
  headers: Record<string, string | undefined> = {},
  remoteAddress = '127.0.0.1',
  url = '/api/runtime',
): http.IncomingMessage {
  return {
    url,
    headers,
    socket: { remoteAddress, encrypted: false },
  } as unknown as http.IncomingMessage;
}

function rawHttpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function connectWsExpectReject(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ statusCode?: number; error?: Error }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url, { headers });
    ws.on('unexpected-response', (_req, res) => {
      res.resume();
      if (!settled) {
        settled = true;
        resolve({ statusCode: res.statusCode });
      }
      ws.terminate();
    });
    ws.on('open', () => {
      ws.close();
      if (!settled) {
        settled = true;
        reject(new Error('Expected WebSocket connection to be rejected, but it opened'));
      }
    });
    ws.on('error', (err) => {
      if (!settled) {
        settled = true;
        resolve({ error: err });
      }
    });
  });
}

describe('WebUI Auth Service (unit)', () => {
  it('parses cookies safely without throwing on malformed percent encodings or __proto__', () => {
    const parsed = parseCookies('a=1; bad=%E0%A4%A; graviton_auth=tok%3D123; __proto__=polluted; empty');
    assert.equal(parsed.a, '1');
    assert.equal(parsed.bad, undefined);
    assert.equal(parsed.graviton_auth, 'tok=123');
    assert.equal(Object.getPrototypeOf(parsed), null);
  });

  it('parses request URLs safely without trusting Host header or protocol-relative redirects', () => {
    const normal = parseRequestUrl(fakeReq({ host: 'invalid host :::' }, '127.0.0.1', '/api/auth/status?x=1'));
    assert.ok(normal);
    assert.equal(normal.pathname, '/api/auth/status');
    assert.equal(normal.searchParams.get('x'), '1');

    const protoRel = parseRequestUrl(fakeReq({}, '127.0.0.1', '//evil.example/api/runtime'));
    assert.ok(protoRel);
    assert.equal(protoRel.host, '127.0.0.1');
    assert.equal(protoRel.pathname, '//evil.example/api/runtime');

    assert.equal(parseRequestUrl(fakeReq({}, '127.0.0.1', 'http://evil.example/api')), null);
  });

  it('enforces same-origin on Origin and Sec-Fetch-Site headers (including port and subdomain isolation)', () => {
    assert.equal(isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456' })), true);
    assert.equal(
      isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456', origin: 'http://127.0.0.1:3456' })),
      true,
    );
    // Different port on loopback (same-site, cross-origin) must be rejected
    assert.equal(
      isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456', origin: 'http://127.0.0.1:8080' })),
      false,
    );
    // Sibling subdomain must be rejected
    assert.equal(
      isSameOriginRequest(fakeReq({ host: 'graviton.example.com', origin: 'https://other.example.com' })),
      false,
    );
    // Null origin must be rejected
    assert.equal(isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456', origin: 'null' })), false);
    // Sec-Fetch-Site: same-site / cross-site must be rejected even without Origin
    assert.equal(
      isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456', 'sec-fetch-site': 'same-site' })),
      false,
    );
    assert.equal(
      isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456', 'sec-fetch-site': 'cross-site' })),
      false,
    );
    assert.equal(
      isSameOriginRequest(fakeReq({ host: '127.0.0.1:3456', 'sec-fetch-site': 'same-origin' })),
      true,
    );
  });

  it('issues opaque expiring session tokens, enforces idle/absolute TTL, and rate limits brute force', () => {
    let clock = 1_000_000;
    const auth = new WebUiAuthService('super-secret-pass', {
      now: () => clock,
      sessionTtlMs: 60_000,
      sessionIdleTimeoutMs: 10_000,
      rateLimitMaxFailures: 3,
      rateLimitBaseLockoutMs: 5_000,
    });

    assert.equal(auth.verifyPassword('super-secret-pass'), true);
    assert.equal(auth.verifyPassword('super-secret-pas'), false);
    assert.equal(auth.verifyPassword(''), false);
    assert.equal(auth.verifyPassword({ toString: () => 'super-secret-pass' }), false);

    // 3 failures -> locked out on 4th attempt
    const req = fakeReq({}, '203.0.113.5');
    assert.equal(auth.login(req, 'wrong1').ok, false);
    assert.equal(auth.login(req, 'wrong2').ok, false);
    const fail3 = auth.login(req, 'wrong3');
    assert.equal(fail3.ok, false);
    if (!fail3.ok) assert.equal(fail3.status, 401);

    const locked = auth.login(req, 'super-secret-pass');
    assert.equal(locked.ok, false);
    if (!locked.ok) {
      assert.equal(locked.status, 429);
      assert.ok((locked.retryAfterSeconds ?? 0) >= 1);
    }

    // Advance past lockout -> valid login succeeds and returns opaque token (never the password)
    clock += 6_000;
    const ok = auth.login(req, 'super-secret-pass');
    assert.equal(ok.ok, true);
    assert.ok(ok.ok && ok.setCookie);
    assert.equal(ok.setCookie!.includes('super-secret-pass'), false);
    assert.match(ok.setCookie!, /HttpOnly/);
    assert.match(ok.setCookie!, /SameSite=Strict/);
    assert.match(ok.setCookie!, /Max-Age=60/);

    const cookiePair = ok.setCookie!.split(';')[0];
    assert.equal(auth.authorize(fakeReq({ cookie: cookiePair })).authorized, true);

    // Raw password in cookie must NEVER authorize
    assert.equal(
      auth.authorize(fakeReq({ cookie: `${AUTH_COOKIE_NAME}=super-secret-pass` })).authorized,
      false,
    );

    // Idle expiry after 10s
    clock += 11_000;
    assert.equal(auth.authorize(fakeReq({ cookie: cookiePair })).authorized, false);
  });

  it('scrubs GRAVITON_PASSWORD and GRAVITON_PASSWORD_FILE from agy and terminal subprocess envs', async () => {
    const profile = resolveAgyProfile('/tmp/fake-profile');
    const agyEnv = buildAgySpawnEnv(
      {
        PATH: process.env.PATH,
        GRAVITON_PASSWORD: 'do-not-leak-password',
        GRAVITON_PASSWORD_FILE: '/etc/secret-pass',
        graviton_password: 'lowercase-variant',
      },
      profile,
      PERSONAL_AUTH,
    );
    assert.equal(agyEnv.GRAVITON_PASSWORD, undefined);
    assert.equal(agyEnv.GRAVITON_PASSWORD_FILE, undefined);
    assert.equal(agyEnv.graviton_password, undefined);

    const prevPw = process.env.GRAVITON_PASSWORD;
    process.env.GRAVITON_PASSWORD = 'terminal-secret-check';
    try {
      const term = new TerminalService();
      const out = await new Promise<string>((resolve) => {
        let buf = '';
        term.exec(
          't-scrub',
          os.tmpdir(),
          'printf "PW=%s" "${GRAVITON_PASSWORD:-UNSET}"',
          (_stream, data) => {
            buf += data;
          },
          () => resolve(buf),
        );
      });
      term.dispose();
      assert.equal(out.trim(), 'PW=UNSET');
    } finally {
      if (prevPw === undefined) delete process.env.GRAVITON_PASSWORD;
      else process.env.GRAVITON_PASSWORD = prevPw;
    }
  });

  it('loads password from GRAVITON_PASSWORD_FILE when GRAVITON_PASSWORD is unset', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gc-pwfile-'));
    const pwFile = path.join(tmpDir, 'pw.txt');
    await writeFile(pwFile, 'file-loaded-secret\n', 'utf8');
    const prevPw = process.env.GRAVITON_PASSWORD;
    const prevFile = process.env.GRAVITON_PASSWORD_FILE;
    delete process.env.GRAVITON_PASSWORD;
    process.env.GRAVITON_PASSWORD_FILE = pwFile;
    try {
      const cfg = loadServerConfig();
      assert.equal(cfg.uiPassword, 'file-loaded-secret');
    } finally {
      if (prevPw === undefined) delete process.env.GRAVITON_PASSWORD;
      else process.env.GRAVITON_PASSWORD = prevPw;
      if (prevFile === undefined) delete process.env.GRAVITON_PASSWORD_FILE;
      else process.env.GRAVITON_PASSWORD_FILE = prevFile;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('WebUI Password Auth HTTP & WebSocket integration', () => {
  it('enforces opaque session cookies, logout revocation, CSRF/CSWSH, rate limiting, and crash resistance', async () => {
    const tmpWorkspace = await mkdtemp(path.join(os.tmpdir(), 'gc-auth-ws-'));
    const tmpData = await mkdtemp(path.join(os.tmpdir(), 'gc-auth-data-'));
    const password = 'correct-horse-battery-staple!';

    const srv = await startServer({
      port: 0,
      host: '127.0.0.1',
      defaultCwd: tmpWorkspace,
      dataDir: tmpData,
      agyBin: path.join(tmpData, 'no-agy'),
      userHome: tmpData,
      uiPassword: password,
      authOptions: {
        rateLimitMaxFailures: 4,
        rateLimitBaseLockoutMs: 60_000,
      },
    });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      // 1. Auth status & security headers (no wildcard CORS)
      const status1 = await fetch(`${base}/api/auth/status`);
      assert.equal(status1.status, 200);
      assert.equal(status1.headers.get('access-control-allow-origin'), null);
      assert.equal(status1.headers.get('x-frame-options'), 'DENY');
      assert.equal(status1.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(status1.headers.get('referrer-policy'), 'no-referrer');
      assert.match(status1.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
      assert.deepEqual(await status1.json(), { required: true, authenticated: false });

      // 2. Unauthenticated API, ?password= query param, and raw-password cookie are all rejected
      assert.equal((await fetch(`${base}/api/runtime`)).status, 401);
      assert.equal(
        (await fetch(`${base}/api/runtime?password=${encodeURIComponent(password)}`)).status,
        401,
      );
      const rawCookieRes = await rawHttpRequest(srv.port, {
        path: '/api/runtime',
        headers: { Cookie: `${AUTH_COOKIE_NAME}=${encodeURIComponent(password)}` },
      });
      assert.equal(rawCookieRes.status, 401);

      // 3. Malformed cookie (%) and bad Host header must NOT crash HTTP or WebSocket
      const badCookieHttp = await rawHttpRequest(srv.port, {
        path: '/api/runtime',
        headers: { Cookie: 'broken=%E0%A4%A; graviton_auth=%' },
      });
      assert.equal(badCookieHttp.status, 401);

      const badCookieWs = await connectWsExpectReject(`ws://127.0.0.1:${srv.port}/ws`, {
        Cookie: 'broken=%E0%A4%A; graviton_auth=%',
      });
      assert.equal(badCookieWs.statusCode, 401);

      // Query ?password= on WS must be rejected with 401 before upgrade
      const queryWs = await connectWsExpectReject(
        `ws://127.0.0.1:${srv.port}/ws?password=${encodeURIComponent(password)}`,
      );
      assert.equal(queryWs.statusCode, 401);

      // 4. Login validation: non-JSON Content-Type -> 415, invalid JSON -> 400, oversized body -> 413
      const wrongCt = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: JSON.stringify({ password }),
      });
      assert.equal(wrongCt.status, 415);

      const badJson = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      });
      assert.equal(badJson.status, 400);

      const hugeBody = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'x'.repeat(8192) }),
      });
      assert.equal(hugeBody.status, 413);

      // 5. Cross-origin / same-site-other-port POST login rejected with 403
      const crossOriginLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:9999',
        },
        body: JSON.stringify({ password }),
      });
      assert.equal(crossOriginLogin.status, 403);

      // 6. Valid login sets opaque HttpOnly SameSite=Strict cookie (+ Secure behind https proxy)
      const loginRes = await rawHttpRequest(srv.port, {
        method: 'POST',
        path: '/api/auth/login',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${srv.port}`,
          'X-Forwarded-Proto': 'https',
        },
        body: JSON.stringify({ password }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = String(loginRes.headers['set-cookie']?.[0] ?? '');
      assert.ok(setCookie.startsWith(`${AUTH_COOKIE_NAME}=`));
      assert.equal(setCookie.includes(password), false);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /SameSite=Strict/);
      assert.match(setCookie, /Secure/);
      assert.match(setCookie, /Max-Age=/);

      const sessionCookie = setCookie.split(';')[0];

      // 7. Session cookie authorizes HTTP API and same-origin WebSocket
      const authedStatus = await rawHttpRequest(srv.port, {
        path: '/api/auth/status',
        headers: { Cookie: sessionCookie },
      });
      assert.equal(authedStatus.status, 200);
      assert.deepEqual(JSON.parse(authedStatus.body), { required: true, authenticated: true });

      const authedRt = await rawHttpRequest(srv.port, {
        path: '/api/runtime',
        headers: { Cookie: sessionCookie },
      });
      assert.equal(authedRt.status, 200);

      // 8. CSWSH: valid session cookie with mismatched Origin (different localhost port) rejected 403
      const cswshPort = await connectWsExpectReject(`ws://127.0.0.1:${srv.port}/ws`, {
        Cookie: sessionCookie,
        Origin: 'http://127.0.0.1:8080',
      });
      assert.equal(cswshPort.statusCode, 403);

      const cswshFetchSite = await connectWsExpectReject(`ws://127.0.0.1:${srv.port}/ws`, {
        Cookie: sessionCookie,
        'Sec-Fetch-Site': 'same-site',
      });
      assert.equal(cswshFetchSite.statusCode, 403);

      // 9. Valid same-origin WebSocket connects cleanly, then gets disconnected immediately on logout
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, {
        headers: {
          Cookie: sessionCookie,
          Origin: `http://127.0.0.1:${srv.port}`,
        },
      });
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve());
        ws.on('error', reject);
      });

      const wsClosedPromise = new Promise<number>((resolve) => {
        ws.on('close', (code) => resolve(code));
      });

      const logoutRes = await rawHttpRequest(srv.port, {
        method: 'POST',
        path: '/api/auth/logout',
        headers: {
          Cookie: sessionCookie,
          Origin: `http://127.0.0.1:${srv.port}`,
        },
      });
      assert.equal(logoutRes.status, 200);
      assert.match(String(logoutRes.headers['set-cookie']?.[0] ?? ''), /Max-Age=0/);

      // Active WS tied to that session was closed with 1008
      assert.equal(await wsClosedPromise, 1008);

      // Replaying revoked session cookie returns 401
      const afterLogout = await rawHttpRequest(srv.port, {
        path: '/api/runtime',
        headers: { Cookie: sessionCookie },
      });
      assert.equal(afterLogout.status, 401);

      // 10. Programmatic Bearer auth works with valid password
      const bearerOk = await rawHttpRequest(srv.port, {
        path: '/api/runtime',
        headers: { Authorization: `Bearer ${password}` },
      });
      assert.equal(bearerOk.status, 200);

      // 11. Brute-force rate limit triggers 429 across login & Bearer auth
      for (let i = 0; i < 4; i += 1) {
        const fail = await rawHttpRequest(srv.port, {
          method: 'POST',
          path: '/api/auth/login',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ password: `bad-${i}` }),
        });
        assert.equal(fail.status, 401);
      }
      const lockedLogin = await rawHttpRequest(srv.port, {
        method: 'POST',
        path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      assert.equal(lockedLogin.status, 429);
      assert.ok(Number(lockedLogin.headers['retry-after']) >= 1);

      // Rate limit also blocks Bearer guessing on /api/auth/status and /api/runtime
      const lockedBearer = await rawHttpRequest(srv.port, {
        path: '/api/auth/status',
        headers: { Authorization: `Bearer ${password}` },
      });
      assert.equal(lockedBearer.status, 429);
    } finally {
      await srv.close();
      await rm(tmpWorkspace, { recursive: true, force: true });
      await rm(tmpData, { recursive: true, force: true });
    }
  });
});
