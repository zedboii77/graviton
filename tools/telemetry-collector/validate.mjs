/**
 * Shared validation and helpers for both the local Node SQLite collector (`server.mjs`)
 * and the Cloudflare Workers + D1 collector (`worker.mjs`).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const NODE_MAJOR_RE = /^\d{1,3}$/;
const ALLOWED_OS = new Set([
  'linux',
  'darwin',
  'win32',
  'freebsd',
  'openbsd',
  'sunos',
  'aix',
  'android',
  'unknown',
]);
const ALLOWED_ARCH = new Set([
  'x64',
  'arm64',
  'arm',
  'ia32',
  'loong64',
  'mips',
  'mipsel',
  'ppc',
  'ppc64',
  'riscv64',
  's390',
  's390x',
  'unknown',
]);

export const MAX_PING_BODY_BYTES = 1024;

export function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function utcDayKeyOffset(daysAgo, now = new Date()) {
  const copy = new Date(now.getTime() - daysAgo * 24 * 60 * 60 * 1000);
  return copy.toISOString().slice(0, 10);
}

/**
 * Validates and sanitizes an incoming heartbeat payload.
 * Returns `{ ok: true, payload }` or `{ ok: false, error }`.
 */
export function validatePingPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Payload must be a JSON object' };
  }

  const installId = typeof raw.installId === 'string' ? raw.installId.trim().toLowerCase() : '';
  if (!UUID_RE.test(installId)) {
    return { ok: false, error: 'Invalid installId (expected UUID)' };
  }

  const version = typeof raw.version === 'string' ? raw.version.trim() : '';
  if (!VERSION_RE.test(version)) {
    return { ok: false, error: 'Invalid version' };
  }

  const osRaw = typeof raw.os === 'string' ? raw.os.trim().toLowerCase() : 'unknown';
  const os = ALLOWED_OS.has(osRaw) ? osRaw : 'unknown';

  const archRaw = typeof raw.arch === 'string' ? raw.arch.trim().toLowerCase() : 'unknown';
  const arch = ALLOWED_ARCH.has(archRaw) ? archRaw : 'unknown';

  const nodeRaw = typeof raw.node === 'string' ? raw.node.trim() : '0';
  const node = NODE_MAJOR_RE.test(nodeRaw) ? nodeRaw : '0';

  return {
    ok: true,
    payload: { installId, version, os, arch, node },
  };
}

/** Constant-time string equality check compatible with both Node and Cloudflare Workers. */
export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length || ab.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i += 1) {
    diff |= ab[i] ^ bb[i];
  }
  return diff === 0;
}

export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return match ? match[1].trim() : '';
}
