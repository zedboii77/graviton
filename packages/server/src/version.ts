import { readFileSync } from 'node:fs';

/**
 * Graviton server version, read from this package's package.json
 * (falling back to the monorepo root package.json).
 */
function readServerVersion(): string {
  for (const rel of ['../package.json', '../../../package.json']) {
    try {
      const raw = readFileSync(new URL(rel, import.meta.url), 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim()) {
        return parsed.version.trim();
      }
    } catch {
      // Try next fallback
    }
  }
  return '0.0.0';
}

export const SERVER_VERSION = readServerVersion();
