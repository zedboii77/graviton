/**
 * Cloudflare Worker + D1 (SQLite) telemetry collector for Graviton.
 *
 * Mount on your Cloudflare domain (e.g. `telemetry.yourdomain.com` or `yourdomain.com/api/telemetry/*`).
 * Uses the exact same `schema.sql` and API contract as `server.mjs`:
 *   - POST /v1/ping   -> validates & upserts anonymous heartbeat (204 No Content)
 *   - GET  /v1/stats  -> Bearer-token protected DAU / WAU / MAU + version/OS/arch breakdown
 *   - GET  /health    -> { ok: true }
 *
 * Required bindings (see wrangler.toml.example):
 *   - env.DB          : Cloudflare D1 database initialized with schema.sql
 *   - env.STATS_TOKEN : Secret token (`wrangler secret put STATS_TOKEN`) for GET /v1/stats
 */
import {
  MAX_PING_BODY_BYTES,
  constantTimeEqual,
  extractBearerToken,
  utcDayKey,
  utcDayKeyOffset,
  validatePingPayload,
} from './validate.mjs';

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function normalizePath(pathname) {
  // Support mounting either at root (`/v1/ping`) or under a website prefix (`/api/telemetry/v1/ping`).
  const idx = pathname.indexOf('/v1/');
  if (idx >= 0) return pathname.slice(idx);
  if (pathname.endsWith('/health')) return '/health';
  return pathname;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = normalizePath(url.pathname);
    const method = request.method.toUpperCase();

    if (pathname === '/health' && method === 'GET') {
      return json({ ok: true }, 200);
    }

    if (pathname === '/v1/ping' && method === 'POST') {
      const contentLength = Number(request.headers.get('content-length') ?? '0');
      if (contentLength > MAX_PING_BODY_BYTES) {
        return json({ error: 'Payload too large' }, 413);
      }

      const rawText = await request.text();
      if (new TextEncoder().encode(rawText).length > MAX_PING_BODY_BYTES) {
        return json({ error: 'Payload too large' }, 413);
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return json({ error: 'Invalid JSON' }, 400);
      }

      const check = validatePingPayload(parsed);
      if (!check.ok) {
        return json({ error: check.error }, 400);
      }

      const { installId, version, os, arch, node } = check.payload;
      const now = new Date();
      const iso = now.toISOString();
      const day = utcDayKey(now);

      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO installs (install_id, first_seen, last_seen, last_version, os, arch, node_major, ping_count)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1)
           ON CONFLICT(install_id) DO UPDATE SET
             last_seen = excluded.last_seen,
             last_version = excluded.last_version,
             os = excluded.os,
             arch = excluded.arch,
             node_major = excluded.node_major,
             ping_count = installs.ping_count + 1`,
        ).bind(installId, iso, iso, version, os, arch, node),
        env.DB.prepare(
          `INSERT INTO daily_pings (day, install_id, version, os, arch)
           VALUES (?1, ?2, ?3, ?4, ?5)
           ON CONFLICT(day, install_id) DO UPDATE SET
             version = excluded.version,
             os = excluded.os,
             arch = excluded.arch`,
        ).bind(day, installId, version, os, arch),
      ]);

      return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    }

    if (pathname === '/v1/stats' && method === 'GET') {
      const expected = typeof env.STATS_TOKEN === 'string' ? env.STATS_TOKEN.trim() : '';
      if (!expected) {
        return json({ error: 'STATS_TOKEN is not configured' }, 503);
      }
      const token = extractBearerToken(request.headers.get('authorization'));
      if (!constantTimeEqual(token, expected)) {
        return json({ error: 'Unauthorized' }, 401);
      }

      const now = new Date();
      const today = utcDayKey(now);
      const day7 = utcDayKeyOffset(6, now);
      const day30 = utcDayKeyOffset(29, now);
      const weekAgoIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

      const [
        totalRes,
        dauRes,
        wauRes,
        mauRes,
        new7dRes,
        byVersionRes,
        byOsRes,
        byArchRes,
        dailyRes,
      ] = await env.DB.batch([
        env.DB.prepare('SELECT COUNT(*) AS c FROM installs'),
        env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS c FROM daily_pings WHERE day = ?1').bind(today),
        env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS c FROM daily_pings WHERE day >= ?1').bind(day7),
        env.DB.prepare('SELECT COUNT(DISTINCT install_id) AS c FROM daily_pings WHERE day >= ?1').bind(day30),
        env.DB.prepare('SELECT COUNT(*) AS c FROM installs WHERE first_seen >= ?1').bind(weekAgoIso),
        env.DB.prepare(
          `SELECT version, COUNT(DISTINCT install_id) AS installs
           FROM daily_pings WHERE day >= ?1
           GROUP BY version ORDER BY installs DESC`,
        ).bind(day30),
        env.DB.prepare(
          `SELECT os, COUNT(DISTINCT install_id) AS installs
           FROM daily_pings WHERE day >= ?1
           GROUP BY os ORDER BY installs DESC`,
        ).bind(day30),
        env.DB.prepare(
          `SELECT arch, COUNT(DISTINCT install_id) AS installs
           FROM daily_pings WHERE day >= ?1
           GROUP BY arch ORDER BY installs DESC`,
        ).bind(day30),
        env.DB.prepare(
          `SELECT day, COUNT(DISTINCT install_id) AS active
           FROM daily_pings WHERE day >= ?1
           GROUP BY day ORDER BY day ASC`,
        ).bind(day30),
      ]);

      return json({
        generatedAt: now.toISOString(),
        totalInstalls: Number(totalRes.results?.[0]?.c ?? 0),
        dau: Number(dauRes.results?.[0]?.c ?? 0),
        wau: Number(wauRes.results?.[0]?.c ?? 0),
        mau: Number(mauRes.results?.[0]?.c ?? 0),
        newLast7d: Number(new7dRes.results?.[0]?.c ?? 0),
        byVersion: (byVersionRes.results ?? []).map((r) => ({
          version: String(r.version),
          installs: Number(r.installs),
        })),
        byOs: (byOsRes.results ?? []).map((r) => ({
          os: String(r.os),
          installs: Number(r.installs),
        })),
        byArch: (byArchRes.results ?? []).map((r) => ({
          arch: String(r.arch),
          installs: Number(r.installs),
        })),
        dailySeries: (dailyRes.results ?? []).map((r) => ({
          day: String(r.day),
          active: Number(r.active),
        })),
      });
    }

    return json({ error: 'Not found' }, 404);
  },
};
