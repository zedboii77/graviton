import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rgPath as bundledRgPath } from '@vscode/ripgrep';
import type { AcpStdioMcpServerSpec } from './secret-service.js';

const MAX_COLLECTED_FILE_PATHS = 50_000;
const DEFAULT_FILE_SEARCH_TIMEOUT_MS = 10_000;
const FILE_LIST_CACHE_TTL_MS = 4_000;
const FILE_LIST_CACHE_MAX_ENTRIES = 16;

let cachedRgPath: string | null | undefined;
const fileListCache = new Map<string, { expiresAt: number; paths: string[] }>();
let fileListPurgeTimer: NodeJS.Timeout | undefined;

function scheduleFileListCachePurge(): void {
  if (fileListPurgeTimer || fileListCache.size === 0) return;
  let soonest = Number.POSITIVE_INFINITY;
  for (const entry of fileListCache.values()) {
    if (entry.expiresAt < soonest) soonest = entry.expiresAt;
  }
  const delayMs = Math.max(50, soonest - Date.now() + 25);
  fileListPurgeTimer = setTimeout(() => {
    fileListPurgeTimer = undefined;
    const now = Date.now();
    for (const [key, entry] of fileListCache) {
      if (entry.expiresAt <= now) {
        fileListCache.delete(key);
      }
    }
    if (fileListCache.size > 0) {
      scheduleFileListCachePurge();
    }
  }, delayMs);
  fileListPurgeTimer.unref?.();
}

export function getFileListCacheSizeForTesting(): number {
  return fileListCache.size;
}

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
        scheduleFileListCachePurge();
      }
      finish(rankFilePaths(paths, query, limit));
    });
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const searchShimPath = path.resolve(here, '../../search-mcp-shim.mjs');

const MCP_DEFAULT_MAX_RESULTS = 100;
const MCP_HARD_MAX_RESULTS = 500;
const MCP_MAX_LINE_CHARS = 400;
const MCP_MAX_NODE_FILE_BYTES = 2 * 1024 * 1024;
const MCP_DEFAULT_TIMEOUT_MS = 20_000;
const MCP_FALLBACK_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  'coverage',
]);

export type RgMcpOutcome = { ok: true; text: string } | { ok: false; error: string };

function normalizeGlobs(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function truncateLine(text: string): string {
  const cleaned = text.replace(/\r?\n$/, '');
  if (cleaned.length <= MCP_MAX_LINE_CHARS) return cleaned;
  return `${cleaned.slice(0, MCP_MAX_LINE_CHARS)}… [truncated ${cleaned.length - MCP_MAX_LINE_CHARS} chars]`;
}

function rankFilePathsWithTotal(
  paths: string[],
  query: string,
  limit: number,
): { items: string[]; total: number } {
  const needle = (query || '').trim().toLowerCase();
  if (!needle) {
    const sorted = [...paths].sort((a, b) => a.localeCompare(b));
    return { items: sorted.slice(0, limit), total: sorted.length };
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
    return a.file.localeCompare(b.file);
  });

  return {
    items: scored.slice(0, limit).map((s) => s.file),
    total: scored.length,
  };
}

async function resolveMcpTargetPath(
  sessionCwd: string,
  rawPath: unknown,
): Promise<{ absPath: string; isFile: boolean; displayBase: string }> {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    return { absPath: sessionCwd, isFile: false, displayBase: sessionCwd };
  }
  const candidate = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(sessionCwd, rawPath);
  const st = await fs.stat(candidate);
  const isFile = st.isFile();
  return {
    absPath: candidate,
    isFile,
    displayBase: isFile ? path.dirname(candidate) : candidate,
  };
}

function formatMcpDisplayPath(sessionCwd: string, rawFile: string, baseDir: string): string {
  const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(baseDir, rawFile);
  const rel = path.relative(sessionCwd, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return toPosixPath(rawFile);
}

async function walkFilesFallback(rootDir: string, hidden: boolean): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 16 || results.length >= 25_000) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 25_000) break;
      if (entry.name === '.git') continue;
      if (!hidden && entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (MCP_FALLBACK_IGNORED_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  };
  await walk(rootDir, 0);
  return results;
}

async function runNodeSearchFallback(
  sessionCwd: string,
  args: Record<string, unknown>,
  target: { absPath: string; isFile: boolean; displayBase: string },
): Promise<RgMcpOutcome> {
  const pattern = String(args.pattern);
  const maxResults = clampInt(args.maxResults, MCP_DEFAULT_MAX_RESULTS, 1, MCP_HARD_MAX_RESULTS);
  const filesOnly = Boolean(args.filesOnly);
  const hidden = Boolean(args.hidden);
  const fixedStrings = Boolean(args.fixedStrings);
  const ignoreCase =
    Boolean(args.ignoreCase) || (!args.caseSensitive && pattern === pattern.toLowerCase());

  let regex: RegExp;
  try {
    const escaped = fixedStrings ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern;
    regex = new RegExp(escaped, ignoreCase ? 'i' : '');
  } catch (err) {
    return {
      ok: false,
      error: `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const files = target.isFile ? [target.absPath] : await walkFilesFallback(target.absPath, hidden);
  const out: string[] = [];
  let truncated = false;

  for (const file of files) {
    if (out.length >= maxResults) {
      truncated = true;
      break;
    }
    let st;
    try {
      st = await fs.stat(file);
    } catch {
      continue;
    }
    if (st.size > MCP_MAX_NODE_FILE_BYTES) continue;
    let content: string;
    try {
      content = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;

    const displayPath = formatMcpDisplayPath(sessionCwd, file, target.displayBase);
    const lines = content.split(/\r?\n/);
    let matchedFile = false;
    for (let i = 0; i < lines.length; i += 1) {
      if (!regex.test(lines[i]!)) continue;
      if (filesOnly) {
        out.push(displayPath);
        matchedFile = true;
        break;
      }
      out.push(`${displayPath}:${i + 1}: ${truncateLine(lines[i]!)}`);
      if (out.length >= maxResults) {
        truncated = true;
        break;
      }
    }
    if (matchedFile && out.length >= maxResults) {
      truncated = true;
      break;
    }
  }

  if (out.length === 0) {
    return { ok: true, text: 'No matches found.' };
  }
  const suffix = truncated ? `\n\n[truncated at ${maxResults} results; narrow with path or glob]` : '';
  return { ok: true, text: `${out.join('\n')}${suffix}` };
}

async function runNodeFilesFallback(
  sessionCwd: string,
  args: Record<string, unknown>,
  target: { absPath: string; isFile: boolean; displayBase: string },
): Promise<RgMcpOutcome> {
  const maxResults = clampInt(args.maxResults, MCP_DEFAULT_MAX_RESULTS, 1, MCP_HARD_MAX_RESULTS);
  const hidden = Boolean(args.hidden);
  const files = target.isFile ? [target.absPath] : await walkFilesFallback(target.absPath, hidden);
  const rels = files.map((f) => formatMcpDisplayPath(sessionCwd, f, target.displayBase));
  const query = typeof args.query === 'string' ? args.query : '';
  const { items, total } = rankFilePathsWithTotal(rels, query, maxResults);
  if (items.length === 0) return { ok: true, text: 'No files found.' };
  const suffix =
    total > items.length
      ? `\n\n[showing ${items.length} of ${total} files; narrow with query, path, or glob]`
      : '';
  return { ok: true, text: `${items.join('\n')}${suffix}` };
}

/** In-process `rg_search` handler used by Graviton's built-in HTTP MCP server (0 extra Node processes). */
export async function executeRgSearch(
  args: Record<string, unknown>,
  rawSessionCwd: string,
  rgBinOverride?: string | null,
): Promise<RgMcpOutcome> {
  const sessionCwd = path.resolve(rawSessionCwd || process.cwd());
  const pattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!pattern) {
    return { ok: false, error: 'pattern is required and must be a non-empty string.' };
  }

  let target;
  try {
    target = await resolveMcpTargetPath(sessionCwd, args.path);
  } catch (err) {
    return {
      ok: false,
      error: `Search path not accessible: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const rgPath = resolveRipgrepPath(rgBinOverride);
  if (!rgPath) {
    return runNodeSearchFallback(sessionCwd, args, target);
  }

  const maxResults = clampInt(args.maxResults, MCP_DEFAULT_MAX_RESULTS, 1, MCP_HARD_MAX_RESULTS);
  const contextLines = clampInt(args.contextLines, 0, 0, 10);
  const filesOnly = Boolean(args.filesOnly);
  const globs = normalizeGlobs(args.glob);

  const rgArgs = ['--color=never', '--no-messages', '--max-filesize', '2M', '--glob', '!.git/**'];
  if (filesOnly) {
    rgArgs.push('--files-with-matches');
  } else {
    rgArgs.push('--json');
    if (contextLines > 0) rgArgs.push('-C', String(contextLines));
  }

  if (args.fixedStrings) rgArgs.push('--fixed-strings');
  if (args.ignoreCase) rgArgs.push('--ignore-case');
  else if (args.caseSensitive) rgArgs.push('--case-sensitive');
  else rgArgs.push('--smart-case');

  if (args.hidden) rgArgs.push('--hidden');
  if (args.noIgnore) rgArgs.push('--no-ignore');

  for (const glob of globs) {
    rgArgs.push('--glob', glob);
  }

  rgArgs.push('--', pattern);
  if (target.isFile) {
    rgArgs.push(target.absPath);
  }

  const spawnCwd = target.isFile ? target.displayBase : target.absPath;

  const outcome = await new Promise<RgMcpOutcome | { fallback: true }>((resolve) => {
    let settled = false;
    const finish = (val: RgMcpOutcome | { fallback: true }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(rgPath, rgArgs, {
        cwd: spawnCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish({ fallback: true });
      return;
    }

    const linesOut: string[] = [];
    let matchCount = 0;
    let truncated = false;
    let timedOut = false;
    let stdoutRem = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, MCP_DEFAULT_TIMEOUT_MS);
    timer.unref?.();

    const stopEarly = () => {
      if (!truncated) {
        truncated = true;
        child.kill('SIGTERM');
      }
    };

    const handleStdoutLine = (rawLine: string) => {
      const trimmed = rawLine.replace(/\r$/, '');
      if (!trimmed) return;

      if (filesOnly) {
        if (matchCount >= maxResults) {
          stopEarly();
          return;
        }
        matchCount += 1;
        linesOut.push(formatMcpDisplayPath(sessionCwd, trimmed, spawnCwd));
        return;
      }

      let evt: {
        type?: string;
        data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
      };
      try {
        evt = JSON.parse(trimmed) as typeof evt;
      } catch {
        return;
      }

      if (evt.type === 'match') {
        if (matchCount >= maxResults) {
          stopEarly();
          return;
        }
        matchCount += 1;
        const filePath = evt.data?.path?.text;
        const lineNum = evt.data?.line_number;
        const lineText = evt.data?.lines?.text ?? '';
        if (filePath && typeof lineNum === 'number') {
          linesOut.push(
            `${formatMcpDisplayPath(sessionCwd, filePath, spawnCwd)}:${lineNum}: ${truncateLine(lineText)}`,
          );
        }
      } else if (evt.type === 'context' && contextLines > 0 && !truncated) {
        const filePath = evt.data?.path?.text;
        const lineNum = evt.data?.line_number;
        const lineText = evt.data?.lines?.text ?? '';
        if (filePath && typeof lineNum === 'number') {
          linesOut.push(
            `${formatMcpDisplayPath(sessionCwd, filePath, spawnCwd)}-${lineNum}- ${truncateLine(lineText)}`,
          );
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      const combined = stdoutRem + chunk;
      const split = combined.split('\n');
      stdoutRem = split.pop() ?? '';
      for (const line of split) {
        handleStdoutLine(line);
        if (truncated) break;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.on('error', () => {
      finish({ fallback: true });
    });

    child.on('close', (code) => {
      if (stdoutRem && !truncated) {
        handleStdoutLine(stdoutRem);
        stdoutRem = '';
      }
      if (code === 2 && linesOut.length === 0 && !truncated && !timedOut) {
        finish({ ok: false, error: stderrBuf.trim() || 'ripgrep exited with error code 2.' });
        return;
      }
      if (linesOut.length === 0) {
        finish({
          ok: true,
          text: timedOut ? 'Search timed out before finding matches.' : 'No matches found.',
        });
        return;
      }
      const notes: string[] = [];
      if (truncated) {
        notes.push(
          `[truncated at ${maxResults} ${filesOnly ? 'files' : 'matches'}; narrow with path or glob]`,
        );
      }
      if (timedOut) {
        notes.push('[search timed out; partial results shown]');
      }
      const suffix = notes.length > 0 ? `\n\n${notes.join(' ')}` : '';
      finish({ ok: true, text: `${linesOut.join('\n')}${suffix}` });
    });
  });

  if ('fallback' in outcome) {
    return runNodeSearchFallback(sessionCwd, args, target);
  }
  return outcome;
}

/** In-process `rg_files` handler used by Graviton's built-in HTTP MCP server (0 extra Node processes). */
export async function executeRgFiles(
  args: Record<string, unknown>,
  rawSessionCwd: string,
  rgBinOverride?: string | null,
): Promise<RgMcpOutcome> {
  const sessionCwd = path.resolve(rawSessionCwd || process.cwd());
  let target;
  try {
    target = await resolveMcpTargetPath(sessionCwd, args.path);
  } catch (err) {
    return {
      ok: false,
      error: `Search path not accessible: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (target.isFile) {
    return { ok: true, text: formatMcpDisplayPath(sessionCwd, target.absPath, target.displayBase) };
  }

  const rgPath = resolveRipgrepPath(rgBinOverride);
  if (!rgPath) {
    return runNodeFilesFallback(sessionCwd, args, target);
  }

  const maxResults = clampInt(args.maxResults, MCP_DEFAULT_MAX_RESULTS, 1, MCP_HARD_MAX_RESULTS);
  const globs = normalizeGlobs(args.glob);
  const query = typeof args.query === 'string' ? args.query : '';

  const rgArgs = ['--files', '--color=never', '--no-messages', '--glob', '!.git/**'];
  if (args.hidden) rgArgs.push('--hidden');
  if (args.noIgnore) rgArgs.push('--no-ignore');
  for (const glob of globs) {
    rgArgs.push('--glob', glob);
  }

  const outcome = await new Promise<RgMcpOutcome | { fallback: true }>((resolve) => {
    let settled = false;
    const finish = (val: RgMcpOutcome | { fallback: true }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(rgPath, rgArgs, {
        cwd: target.absPath,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish({ fallback: true });
      return;
    }

    const collected: string[] = [];
    let remainder = '';
    let stderrBuf = '';
    let capped = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, MCP_DEFAULT_TIMEOUT_MS);
    timer.unref?.();

    const pushLine = (rawLine: string) => {
      const cleaned = rawLine.replace(/\r$/, '');
      if (!cleaned) return;
      collected.push(formatMcpDisplayPath(sessionCwd, cleaned, target.absPath));
      if (collected.length >= MAX_COLLECTED_FILE_PATHS && !capped) {
        capped = true;
        child.kill('SIGTERM');
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      const combined = remainder + chunk;
      const lines = combined.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        pushLine(line);
        if (capped) break;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.on('error', () => {
      finish({ fallback: true });
    });

    child.on('close', (code) => {
      if (remainder && !capped) {
        pushLine(remainder);
        remainder = '';
      }
      if (code === 2 && collected.length === 0 && !capped && !timedOut) {
        finish({ ok: false, error: stderrBuf.trim() || 'ripgrep exited with error code 2.' });
        return;
      }
      const { items, total } = rankFilePathsWithTotal(collected, query, maxResults);
      if (items.length === 0) {
        finish({ ok: true, text: 'No files found.' });
        return;
      }
      const notes: string[] = [];
      if (total > items.length || capped) {
        notes.push(
          `[showing ${items.length} of ${capped ? `${total}+` : total} files; narrow with query, path, or glob]`,
        );
      }
      if (timedOut) notes.push('[timed out; partial file list shown]');
      const suffix = notes.length > 0 ? `\n\n${notes.join(' ')}` : '';
      finish({ ok: true, text: `${items.join('\n')}${suffix}` });
    });
  });

  if ('fallback' in outcome) {
    return runNodeFilesFallback(sessionCwd, args, target);
  }
  return outcome;
}

/**
 * Returns the built-in stdio MCP server spec for `graviton-search` (ripgrep-backed file & text search).
 */
export function getSearchMcpServerSpec(sessionId: string, cwd: string): AcpStdioMcpServerSpec {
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
