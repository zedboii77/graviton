import { readFileSync } from 'node:fs';

/** Graviton server version, read from this package's package.json (src/ and dist/ sit beside it). */
function readServerVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version) return parsed.version;
  } catch {
    // Fall through to the placeholder
  }
  return '0.0.0';
}

export const SERVER_VERSION = readServerVersion();
