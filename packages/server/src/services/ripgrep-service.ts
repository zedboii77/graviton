import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rgPath as bundledRgPath } from '@vscode/ripgrep';
import type { AcpMcpServerSpec } from './secret-service.js';

const MAX_COLLECTED_FILE_PATHS = 50_000;
const DEFAULT_FILE_SEARCH_TIMEOUT_MS = 10_000;
const FILE_LIST_CACHE_TTL_MS = 4_000;
const FILE_LIST_CACHE_MAX_ENTRIES = 16;

let cachedRgPath: string | null | undefined;
const fileListCache = new Map<string, { expiresAt: number; paths: string[] }>();

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function findOnPath(binName: string): string | null {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, binName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the ripgrep (`rg`) executable path.
 * Prefers the bundled `@vscode/ripgrep` dependency, falling back to `rg` on `PATH`.
 */
export function resolveRipgrepPath(overridePath?: string | null): string | null {
  if (overridePath !== undefined) {
    if (!overridePath) return null;
    return existsSync(overridePath) ? overridePath : null;
  }
  if (cachedRgPath !== undefined) return cachedRgPath;

  if (bundledRgPath && existsSync(bundledRgPath)) {
    cachedRgPath = bundledRgPath;
    return cachedRgPath;
  }

  const binName = process.platform === 'win32' ? 'rg.exe' : 'rg';
  cachedRgPath = findOnPath(binName);
  return cachedRgPath;
}

/**
 * Ranks relative file paths against a case-insensitive query string:
 * exact basename > basename prefix > basename substring > path substring.
 */
export function rankFilePaths(paths: string[], query: string, limit: number): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...paths].sort(compareAscii).slice(0, limit);
  }

  const scored: Array<{ file: string; tier: number }> = [];
  for (const file of paths) {
    const lower = file.toLowerCase();
    if (!lower.includes(needle)) continue;
    const slashIdx = lower.lastIndexOf('/');
    const base = slashIdx >= 0 ? lower.slice(slashIdx + 1) : lower;
    let tier = 3;
    if (base === needle) tier = 0;
    else if (base.startsWith(needle)) tier = 1;
    else if (base.includes(needle)) tier = 2;
    scored.push({ file, tier });
  }

  scored.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.file.length !== b.file.length) return a.file.length - b.file.length;
    return compareAscii(a.file, b.file);
  });

  return scored.slice(0, limit).map((item) => item.file);
}

export interface RipgrepListFilesOptions {
  limit?: number;
  hidden?: boolean;
  noIgnore?: boolean;
  globs?: string[];
  ignoredDirs?: ReadonlySet<string>;
  rgBin?: string | null;
  timeoutMs?: number;
}

/**
 * Lists files under `cwd` using `rg --files` and ranks matches for `query`.
 * Returns `null` if ripgrep is unavailable or fails to start so callers can fall back cleanly.
 */
export async function ripgrepListFiles(
  cwd: string,
  query: string,
  options: RipgrepListFilesOptions = {},
): Promise<string[] | null> {
  const rgBin = resolveRipgrepPath(options.rgBin);
  if (!rgBin) return null;

  const resolvedRoot = path.resolve(cwd);
  const limit = Math.max(1, options.limit ?? 40);
  const timeoutMs = options.timeoutMs ?? DEFAULT_FILE_SEARCH_TIMEOUT_MS;

  const args: string[] = ['--files', '--color=never', '--no-messages', '--glob', '!.git/**'];
  if (options.hidden) args.push('--hidden');
  if (options.noIgnore) args.push('--no-ignore');
  if (options.ignoredDirs) {
    for (const dir of options.ignoredDirs) {
      if (dir && dir !== '.git') {
        args.push('--glob', `!${dir}/**`);
      }
    }
  }
  if (options.globs) {
    for (const glob of options.globs) {
      if (glob.trim()) args.push('--glob', glob.trim());
    }
  }

  // Short-TTL LRU cache avoids re-spawning `rg --files` on every keystroke in `@` file search.
  const cacheKey = `${rgBin}\0${resolvedRoot}\0${args.join('\0')}`;
  const now = Date.now();
  const cached = fileListCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    fileListCache.delete(cacheKey);
    fileListCache.set(cacheKey, cached);
    return rankFilePaths(cached.paths, query, limit);
  }

  return new Promise<string[] | null>((resolve) => {
    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;
    const finish = (value: string[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      resolve(value);
    };

    let child;
    try {
      child = spawn(rgBin, args, {
        cwd: resolvedRoot,
        // Ignore stderr so an undrained stderr pipe can never deadlock `rg`.
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish(null);
      return;
    }

    const paths: string[] = [];
    let remainder = '';
    let stoppedEarly = false;

    const terminateChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
      if (!killEscalation) {
        killEscalation = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
        }, 1_000);
        killEscalation.unref?.();
      }
    };

    const timer = setTimeout(() => {
      stoppedEarly = true;
      terminateChild();
    }, timeoutMs);
    timer.unref?.();

    const pushLine = (rawLine: string) => {
      const cleaned = rawLine.replace(/\r$/, '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!cleaned) return;
      paths.push(cleaned);
      if (paths.length >= MAX_COLLECTED_FILE_PATHS && !stoppedEarly) {
        stoppedEarly = true;
        terminateChild();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stoppedEarly) return;
      const text = remainder + chunk;
      const lines = text.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        pushLine(line);
        if (stoppedEarly) break;
      }
    });

    child.on('error', () => {
      finish(null);
    });

    child.on('close', (code) => {
      if (!stoppedEarly && remainder) {
        pushLine(remainder);
        remainder = '';
      }
      // Exit code 0 = files found, 1 = no files matched, 2 = partial/fatal error.
      // When stoppedEarly is true (timeout or path cap), use whatever we collected.
      if (!stoppedEarly && code !== 0 && code !== 1 && paths.length === 0) {
        finish(null);
        return;
      }
      if (!stoppedEarly && paths.length <= MAX_COLLECTED_FILE_PATHS) {
        fileListCache.delete(cacheKey);
        fileListCache.set(cacheKey, { expiresAt: Date.now() + FILE_LIST_CACHE_TTL_MS, paths });
        if (fileListCache.size > FILE_LIST_CACHE_MAX_ENTRIES) {
          const oldest = fileListCache.keys().next().value;
          if (oldest !== undefined) fileListCache.delete(oldest);
        }
      }
      finish(rankFilePaths(paths, query, limit));
    });
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const searchShimPath = path.resolve(here, '../../search-mcp-shim.mjs');

/**
 * Returns the built-in stdio MCP server spec for `graviton-search` (ripgrep-backed file & text search).
 */
export function getSearchMcpServerSpec(sessionId: string, cwd: string): AcpMcpServerSpec {
  const rgBin = resolveRipgrepPath();
  return {
    name: 'graviton-search',
    command: process.execPath,
    args: [searchShimPath],
    env: [
      { name: 'GRAVITON_SESSION_ID', value: sessionId },
      { name: 'GRAVITON_SESSION_CWD', value: cwd },
      ...(rgBin ? [{ name: 'GRAVITON_RG_PATH', value: rgBin }] : []),
    ],
  };
}

/**
 * Concise system-prompt guidance telling agents to use Graviton's built-in ripgrep MCP tools
 * as their primary file/content search mechanism.
 */
export function getSearchToolGuidance(): string {
  return [
    '<graviton_search>',
    'Fast ripgrep-backed file search is built into Graviton via the `graviton-search` MCP server:',
    '- `rg_search`: primary tool for searching text or regex patterns inside files (smart-case, `.gitignore`-aware, supports globs, subpaths, context lines, and `filesOnly`).',
    '- `rg_files`: primary tool for finding files by name or glob pattern (`.gitignore`-aware).',
    'Prefer `rg_search` and `rg_files` over shell `grep`/`find`/`rg` commands for file and content lookups.',
    '</graviton_search>',
  ].join('\n');
}
