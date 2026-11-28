#!/usr/bin/env node
/**
 * Local / self-hosted SQLite telemetry collector for Graviton.
 *
 * Uses Node's built-in `node:sqlite` (Node 22.5+ / 24+) with zero external npm dependencies
 * and the exact same SQL schema + HTTP API as `worker.mjs` (Cloudflare Workers + D1).
 *
 * Usage:
 *   TELEMETRY_STATS_TOKEN="your-secret" \
 *   TELEMETRY_DB="./telemetry.sqlite" \
 *   PORT=8787 \
 *   node tools/telemetry-collector/server.mjs
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  MAX_PING_BODY_BYTES,
  constantTimeEqual,
  extractBearerToken,
  utcDayKey,
  utcDayKeyOffset,
  validatePingPayload,
} from './validate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');

function sendJson(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function createCollectorServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.TELEMETRY_DB ?? ':memory:';
  const statsToken = (options.statsToken ?? process.env.TELEMETRY_STATS_TOKEN ?? '').trim();
  const nowFn = options.now ?? (() => new Date());

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA_SQL);

  const upsertInstallStmt = db.prepare(`
    INSERT INTO installs (install_id, first_seen, last_seen, last_version, os, arch, node_major, ping_count)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(install_id) DO UPDATE SET
      last_seen = excluded.last_seen,
      last_version = excluded.last_version,
      os = excluded.os,
      arch = excluded.arch,
      node_major = excluded.node_major,
      ping_count = installs.ping_count + 1
  `);

  const upsertDailyStmt = db.prepare(`
    INSERT INTO daily_pings (day, install_id, version, os, arch)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(day, install_id) DO UPDATE SET
      version = excluded.version,
      os = excluded.os,
      arch = excluded.arch
  `);

  const queryStats = () => {
    const now = nowFn();
    const today = utcDayKey(now);
    const day7 = utcDayKeyOffset(6, now);
    const day30 = utcDayKeyOffset(29, now);
    const weekAgoIso = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const totalInstalls = Number(db.prepare('SELECT COUNT(*) AS c FROM installs').get()?.c ?? 0);
    const dau = Number(
      db.prepare('SELECT COUNT(DISTINCT install_id) AS c FROM daily_pings WHERE day = ?').get(today)?.c ?? 0,
    );
    const wau = Number(
      db.prepare('SELECT COUNT(DISTINCT install_id) AS c FROM daily_pings WHERE day >= ?').get(day7)?.c ?? 0,
    );
    const mau = Number(
      db.prepare('SELECT COUNT(DISTINCT install_id) AS c FROM daily_pings WHERE day >= ?').get(day30)?.c ?? 0,
    );
    const newLast7d = Number(
      db.prepare('SELECT COUNT(*) AS c FROM installs WHERE first_seen >= ?').get(weekAgoIso)?.c ?? 0,
    );

    const byVersion = db
      .prepare(
        `SELECT version, COUNT(DISTINCT install_id) AS installs
         FROM daily_pings WHERE day >= ?
         GROUP BY version ORDER BY installs DESC`,
      )
      .all(day30)
      .map((r) => ({ version: String(r.version), installs: Number(r.installs) }));

    const byOs = db
      .prepare(
        `SELECT os, COUNT(DISTINCT install_id) AS installs
         FROM daily_pings WHERE day >= ?
         GROUP BY os ORDER BY installs DESC`,
      )
      .all(day30)
      .map((r) => ({ os: String(r.os), installs: Number(r.installs) }));

    const byArch = db
      .prepare(
        `SELECT arch, COUNT(DISTINCT install_id) AS installs
         FROM daily_pings WHERE day >= ?
         GROUP BY arch ORDER BY installs DESC`,
      )
      .all(day30)
      .map((r) => ({ arch: String(r.arch), installs: Number(r.installs) }));

    const dailySeries = db
      .prepare(
        `SELECT day, COUNT(DISTINCT install_id) AS active
         FROM daily_pings WHERE day >= ?
         GROUP BY day ORDER BY day ASC`,
      )
      .all(day30)
      .map((r) => ({ day: String(r.day), active: Number(r.active) }));

    return {
      generatedAt: now.toISOString(),
      totalInstalls,
      dau,
      wau,
      mau,
      newLast7d,
      byVersion,
      byOs,
      byArch,
      dailySeries,
    };
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname === '/v1/ping' && method === 'POST') {
      try {
        const rawText = await readLimitedBody(req, MAX_PING_BODY_BYTES);
        let parsed;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          sendJson(res, 400, { error: 'Invalid JSON' });
          return;
        }
        const check = validatePingPayload(parsed);
        if (!check.ok) {
          sendJson(res, 400, { error: check.error });
          return;
        }
        const { installId, version, os, arch, node } = check.payload;
        const now = nowFn();
        const iso = now.toISOString();
        const day = utcDayKey(now);

        upsertInstallStmt.run(installId, iso, iso, version, os, arch, node);
        upsertDailyStmt.run(day, installId, version, os, arch);

        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
      } catch (err) {
        const code = typeof err?.statusCode === 'number' ? err.statusCode : 500;
        sendJson(res, code, { error: code === 413 ? 'Payload too large' : 'Internal error' });
      }
      return;
    }

    if (pathname === '/v1/stats' && method === 'GET') {
      if (!statsToken) {
        sendJson(res, 503, { error: 'TELEMETRY_STATS_TOKEN is not configured' });
        return;
      }
      const token = extractBearerToken(req.headers.authorization);
      if (!constantTimeEqual(token, statsToken)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      sendJson(res, 200, queryStats());
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  });

  return {
    server,
    db,
    queryStats,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          db.close();
          resolve();
        });
      }),
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const port = Number.parseInt(process.env.PORT ?? '8787', 10) || 8787;
  const host = process.env.HOST ?? '127.0.0.1';
  const dbPath = process.env.TELEMETRY_DB ?? path.join(__dirname, 'telemetry.sqlite');
  const collector = createCollectorServer({ dbPath });
  collector.server.listen(port, host, () => {
    console.log(`[graviton-telemetry] listening on http://${host}:${port} (db=${dbPath})`);
  });
}
