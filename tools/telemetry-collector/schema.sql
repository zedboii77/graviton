-- Graviton Anonymous Telemetry Schema
-- Works identically on local Node SQLite (`node:sqlite`) and Cloudflare D1.
-- Stores zero IP addresses or PII: only opaque random install UUIDs and environment metadata.

CREATE TABLE IF NOT EXISTS installs (
  install_id TEXT PRIMARY KEY,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  last_version TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  node_major TEXT NOT NULL,
  ping_count INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS daily_pings (
  day TEXT NOT NULL,
  install_id TEXT NOT NULL,
  version TEXT NOT NULL,
  os TEXT NOT NULL,
  arch TEXT NOT NULL,
  PRIMARY KEY (day, install_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_pings_day ON daily_pings(day);
CREATE INDEX IF NOT EXISTS idx_installs_last_seen ON installs(last_seen);
CREATE INDEX IF NOT EXISTS idx_installs_first_seen ON installs(first_seen);
