# Graviton Telemetry Collector

Lightweight, zero-dependency SQLite telemetry collector for Graviton's anonymous daily server heartbeat.

Both targets share the exact same `schema.sql`, payload validation (`validate.mjs`), and HTTP API:

- `POST /v1/ping` — accepts `{ installId, version, os, arch, node }` (max 1 KB), upserts into SQLite/D1, returns `204 No Content`. No IP addresses or PII are stored.
- `GET /v1/stats` — requires `Authorization: Bearer <STATS_TOKEN>`, returns `totalInstalls`, `dau`, `wau`, `mau`, `newLast7d`, `byVersion`, `byOs`, `byArch`, and `dailySeries` (last 30 days).
- `GET /health` — returns `200 { "ok": true }`.

---

## 1. Local / Self-Hosted SQLite (`server.mjs`, Node 22.5+)

```bash
TELEMETRY_STATS_TOKEN="dev-secret" \
TELEMETRY_DB="./telemetry.sqlite" \
PORT=8787 \
node tools/telemetry-collector/server.mjs
```

Point a local Graviton instance at it for testing:

```bash
GRAVITON_TELEMETRY_URL="http://127.0.0.1:8787/v1/ping" node ./bin/graviton.mjs
```

Query live stats:

```bash
curl -H "Authorization: Bearer dev-secret" http://127.0.0.1:8787/v1/stats
```

---

## 2. Deploy on Cloudflare Workers + D1 (`worker.mjs`)

```bash
cd tools/telemetry-collector
cp wrangler.toml.example wrangler.toml

# 1. Create the D1 SQLite database and paste database_id into wrangler.toml
npx wrangler d1 create graviton-telemetry

# 2. Apply schema.sql to D1
npx wrangler d1 execute graviton-telemetry --remote --file=./schema.sql

# 3. Set the Bearer token for GET /v1/stats
npx wrangler secret put STATS_TOKEN

# 4. Deploy the Worker (can also be routed under your app website, e.g. yourdomain.com/api/telemetry/*)
npx wrangler deploy
```

Once live, replace `DEFAULT_TELEMETRY_ENDPOINT` in `packages/server/src/services/telemetry-service.ts` with your deployed URL (e.g. `https://telemetry.yourdomain.com/v1/ping`).
