import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const AUTH_COOKIE_NAME = 'graviton_auth';
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_SESSION_IDLE_MS = 24 * 60 * 60 * 1000; // 24 hours
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_RATE_LIMIT_MAX_FAILURES = 5;
export const DEFAULT_RATE_LIMIT_BASE_LOCKOUT_MS = 15_000; // 15s -> 30s -> 60s ...
export const DEFAULT_RATE_LIMIT_MAX_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

const MAX_ACTIVE_SESSIONS = 1_000;
const MAX_RATE_LIMIT_ENTRIES = 10_000;
const MAX_PASSWORD_LENGTH = 4_096;

export interface WebUiAuthOptions {
  trustProxy?: boolean;
  sessionTtlMs?: number;
  sessionIdleTimeoutMs?: number;
  rateLimitWindowMs?: number;
  rateLimitMaxFailures?: number;
  rateLimitBaseLockoutMs?: number;
  rateLimitMaxLockoutMs?: number;
  now?: () => number;
}

interface SessionRecord {
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
}

interface RateLimitRecord {
  failures: number;
  windowStart: number;
  lockedUntil: number;
}

export type AuthCheckResult =
  | { authorized: true; sessionHash?: string }
  | { authorized: false; rateLimited?: boolean; retryAfterSeconds?: number };

export type LoginResult =
  | { ok: true; setCookie?: string; sessionHash?: string }
  | { ok: false; status: 401 | 429; error: string; retryAfterSeconds?: number };

/**
 * Safely parse a Cookie header into a null-prototype dictionary.
 * Never throws on malformed percent-encodings or prototype-colliding names.
 */
export function parseCookies(header?: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  if (!header) return out;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!key) continue;
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      // Ignore malformed percent-encoding instead of crashing the server.
    }
  }
  return out;
}

/**
 * Safely parse req.url without trusting req.headers.host or allowing protocol-relative host hijacks.
 * Returns null if the request target is malformed.
 */
export function parseRequestUrl(req: IncomingMessage): URL | null {
  const raw = req.url ?? '/';
  if (!raw.startsWith('/')) return null;
  try {
    return new URL(`http://127.0.0.1${raw}`);
  } catch {
    return null;
  }
}

/** True when a bind host string refers only to the local loopback interface. */
export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)
  );
}

/** True when a peer socket remoteAddress is loopback. */
export function isLoopbackAddress(remoteAddress?: string): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized.startsWith('127.') ||
    normalized.startsWith('::ffff:127.')
  );
}

function firstHeaderValue(val: string | string[] | undefined): string | undefined {
  if (!val) return undefined;
  const raw = Array.isArray(val) ? val[0] : val;
  const first = raw?.split(',')[0]?.trim();
  return first || undefined;
}

/** Detect whether the client connected over HTTPS directly or via a trusted/loopback proxy. */
export function isSecureRequest(req: IncomingMessage, trustProxy = false): boolean {
  const sock = req.socket as { encrypted?: boolean; remoteAddress?: string } | undefined;
  if (sock?.encrypted) return true;
  if (trustProxy || isLoopbackAddress(sock?.remoteAddress)) {
    const proto = firstHeaderValue(req.headers['x-forwarded-proto'])?.toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

/**
 * Defense against CSRF and Cross-Site WebSocket Hijacking (CSWSH), including same-site
 * cross-origin attacks (e.g., another port on 127.0.0.1/localhost or a sibling subdomain).
 *
 * - Rejects browser Fetch Metadata `Sec-Fetch-Site` values other than `same-origin` / `none`.
 * - When an `Origin` header is present, requires exact `origin.host` match against `Host`
 *   (or `X-Forwarded-Host` when behind a trusted/loopback proxy).
 * - Requests without `Origin` and without cross-site `Sec-Fetch-Site` (e.g., curl, Node clients)
 *   are permitted so non-browser API automation continues working.
 */
export function isSameOriginRequest(req: IncomingMessage, trustProxy = false): boolean {
  const secFetchSite = firstHeaderValue(req.headers['sec-fetch-site'])?.toLowerCase();
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return false;
  }

  const originHeader = firstHeaderValue(req.headers.origin);
  if (!originHeader) {
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  const originHost = normalizeHost(parsedOrigin.host);
  const allowedHosts = new Set<string>();

  const hostHeader = firstHeaderValue(req.headers.host);
  if (hostHeader) allowedHosts.add(normalizeHost(hostHeader));

  const sock = req.socket as { remoteAddress?: string } | undefined;
  if (trustProxy || isLoopbackAddress(sock?.remoteAddress)) {
    const fwdHost = firstHeaderValue(req.headers['x-forwarded-host']);
    if (fwdHost) allowedHosts.add(normalizeHost(fwdHost));
  }

  if (allowedHosts.size === 0) return false;
  return allowedHosts.has(originHost);
}

/** Extract a stable client IP key for rate limiting. */
export function getClientIp(req: IncomingMessage, trustProxy = false): string {
  if (trustProxy) {
    const forwarded = firstHeaderValue(req.headers['x-forwarded-for']);
    if (forwarded) return forwarded;
  }
  return req.socket?.remoteAddress ?? 'unknown';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export class WebUiAuthService {
  readonly enabled: boolean;
  private readonly trustProxy: boolean;
  private readonly sessionTtlMs: number;
  private readonly sessionIdleTimeoutMs: number;
  private readonly rateLimitWindowMs: number;
  private readonly rateLimitMaxFailures: number;
  private readonly rateLimitBaseLockoutMs: number;
  private readonly rateLimitMaxLockoutMs: number;
  private readonly now: () => number;

  private readonly hmacKey: Buffer;
  private readonly expectedDigest?: Buffer;
  private readonly sessions = new Map<string, SessionRecord>();
  private readonly failuresByIp = new Map<string, RateLimitRecord>();

  constructor(uiPassword?: string, options: WebUiAuthOptions = {}) {
    this.enabled = Boolean(uiPassword && uiPassword.length > 0);
    this.trustProxy = Boolean(options.trustProxy);
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_MS;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
    this.rateLimitMaxFailures = options.rateLimitMaxFailures ?? DEFAULT_RATE_LIMIT_MAX_FAILURES;
    this.rateLimitBaseLockoutMs = options.rateLimitBaseLockoutMs ?? DEFAULT_RATE_LIMIT_BASE_LOCKOUT_MS;
    this.rateLimitMaxLockoutMs = options.rateLimitMaxLockoutMs ?? DEFAULT_RATE_LIMIT_MAX_LOCKOUT_MS;
    this.now = options.now ?? (() => Date.now());

    this.hmacKey = randomBytes(32);
    if (this.enabled && uiPassword) {
      this.expectedDigest = this.digestPassword(uiPassword);
    }
  }

  private digestPassword(value: string): Buffer {
    return createHmac('sha256', this.hmacKey).update(value, 'utf8').digest();
  }

  /** Constant-time password verification that hides both content and length. */
  verifyPassword(candidate: unknown): boolean {
    if (!this.enabled || !this.expectedDigest) return true;
    if (typeof candidate !== 'string' || candidate.length === 0 || candidate.length > MAX_PASSWORD_LENGTH) {
      return false;
    }
    const candidateDigest = this.digestPassword(candidate);
    return timingSafeEqual(candidateDigest, this.expectedDigest);
  }

  private pruneRateLimits(now: number): void {
    if (this.failuresByIp.size <= MAX_RATE_LIMIT_ENTRIES) return;
    for (const [ip, rec] of this.failuresByIp) {
      if (rec.lockedUntil <= now && now - rec.windowStart > this.rateLimitWindowMs) {
        this.failuresByIp.delete(ip);
      }
      if (this.failuresByIp.size <= MAX_RATE_LIMIT_ENTRIES) break;
    }
    // If still over cap, evict oldest entries.
    while (this.failuresByIp.size > MAX_RATE_LIMIT_ENTRIES) {
      const oldest = this.failuresByIp.keys().next().value;
      if (oldest === undefined) break;
      this.failuresByIp.delete(oldest);
    }
  }

  private checkRateLimit(ip: string, now: number): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const rec = this.failuresByIp.get(ip);
    if (!rec) return { allowed: true };
    if (rec.lockedUntil > now) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)),
      };
    }
    if (now - rec.windowStart > this.rateLimitWindowMs) {
      this.failuresByIp.delete(ip);
    }
    return { allowed: true };
  }

  private recordFailure(ip: string, now: number, context: 'login' | 'bearer'): void {
    const existing = this.failuresByIp.get(ip);
    let rec: RateLimitRecord;
    if (!existing || (existing.lockedUntil <= now && now - existing.windowStart > this.rateLimitWindowMs)) {
      rec = { failures: 1, windowStart: now, lockedUntil: 0 };
    } else {
      rec = {
        failures: existing.failures + 1,
        windowStart: existing.windowStart,
        lockedUntil: existing.lockedUntil,
      };
    }

    if (rec.failures >= this.rateLimitMaxFailures) {
      const exponent = Math.min(10, rec.failures - this.rateLimitMaxFailures);
      const lockoutMs = Math.min(
        this.rateLimitMaxLockoutMs,
        this.rateLimitBaseLockoutMs * 2 ** exponent,
      );
      rec.lockedUntil = now + lockoutMs;
      console.warn(
        `[Graviton] Auth rate limit triggered for ${ip} (${context}, ${rec.failures} failed attempts; locked for ${Math.ceil(lockoutMs / 1000)}s).`,
      );
    } else {
      console.warn(
        `[Graviton] Failed WebUI auth attempt from ${ip} (${context}, attempt ${rec.failures}/${this.rateLimitMaxFailures}).`,
      );
    }

    this.failuresByIp.set(ip, rec);
    this.pruneRateLimits(now);
  }

  private pruneSessions(now: number): void {
    for (const [hash, rec] of this.sessions) {
      if (rec.expiresAt <= now || now - rec.lastSeenAt > this.sessionIdleTimeoutMs) {
        this.sessions.delete(hash);
      }
    }
    while (this.sessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
  }

  private createSession(now: number): { token: string; tokenHash: string } {
    this.pruneSessions(now);
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    this.sessions.set(tokenHash, {
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + this.sessionTtlMs,
    });
    return { token, tokenHash };
  }

  private validateSessionToken(token: string | undefined, now: number): string | undefined {
    if (!token || token.length < 16 || token.length > 256) return undefined;
    const tokenHash = sha256Hex(token);
    const rec = this.sessions.get(tokenHash);
    if (!rec) return undefined;
    if (rec.expiresAt <= now || now - rec.lastSeenAt > this.sessionIdleTimeoutMs) {
      this.sessions.delete(tokenHash);
      return undefined;
    }
    rec.lastSeenAt = now;
    return tokenHash;
  }

  private buildCookie(value: string, maxAgeSeconds: number, secure: boolean): string {
    const parts = [
      `${AUTH_COOKIE_NAME}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  login(req: IncomingMessage, password: unknown): LoginResult {
    if (!this.enabled) {
      return { ok: true };
    }

    const now = this.now();
    const ip = getClientIp(req, this.trustProxy);
    const limit = this.checkRateLimit(ip, now);
    if (!limit.allowed) {
      return {
        ok: false,
        status: 429,
        error: `Too many failed login attempts. Try again in ${limit.retryAfterSeconds}s.`,
        retryAfterSeconds: limit.retryAfterSeconds,
      };
    }

    if (!this.verifyPassword(password)) {
      this.recordFailure(ip, now, 'login');
      return { ok: false, status: 401, error: 'Invalid UI password' };
    }

    this.failuresByIp.delete(ip);
    const { token, tokenHash } = this.createSession(now);
    const maxAgeSeconds = Math.max(1, Math.floor(this.sessionTtlMs / 1000));
    const secure = isSecureRequest(req, this.trustProxy);
    return {
      ok: true,
      sessionHash: tokenHash,
      setCookie: this.buildCookie(token, maxAgeSeconds, secure),
    };
  }

  authorize(req: IncomingMessage): AuthCheckResult {
    if (!this.enabled) return { authorized: true };

    const now = this.now();

    // 1. Opaque server-side session cookie (never compares raw password).
    const cookies = parseCookies(req.headers.cookie);
    const sessionHash = this.validateSessionToken(cookies[AUTH_COOKIE_NAME], now);
    if (sessionHash) {
      return { authorized: true, sessionHash };
    }

    // 2. Programmatic Bearer header (rate-limited & constant-time).
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.length > 0) {
      const match = /^Bearer\s+(.+)$/i.exec(authHeader);
      if (match) {
        const ip = getClientIp(req, this.trustProxy);
        const limit = this.checkRateLimit(ip, now);
        if (!limit.allowed) {
          return {
            authorized: false,
            rateLimited: true,
            retryAfterSeconds: limit.retryAfterSeconds,
          };
        }
        if (this.verifyPassword(match[1])) {
          this.failuresByIp.delete(ip);
          return { authorized: true };
        }
        this.recordFailure(ip, now, 'bearer');
        return { authorized: false };
      }
    }

    return { authorized: false };
  }

  logout(req: IncomingMessage): { revokedHash?: string; clearCookie: string } {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[AUTH_COOKIE_NAME];
    let revokedHash: string | undefined;
    if (token) {
      const hash = sha256Hex(token);
      if (this.sessions.delete(hash)) {
        revokedHash = hash;
      }
    }
    const secure = isSecureRequest(req, this.trustProxy);
    return {
      revokedHash,
      clearCookie: this.buildCookie('', 0, secure),
    };
  }

  clearSessions(): void {
    this.sessions.clear();
    this.failuresByIp.clear();
  }
}
