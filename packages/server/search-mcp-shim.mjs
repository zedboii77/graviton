#!/usr/bin/env node
/**
 * Built-in stdio MCP server shim for Graviton's ripgrep-backed file & text search.
 * Spawned by `agy acp` via session/new `mcpServers`; executes bundled ripgrep directly
 * (with a pure-Node fallback if the `rg` binary is unavailable).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const SESSION_CWD = path.resolve(process.env.GRAVITON_SESSION_CWD || process.cwd());
const RG_PATH = process.env.GRAVITON_RG_PATH || 'rg';

const DEFAULT_MAX_RESULTS = 100;
const HARD_MAX_RESULTS = 500;
const MAX_LINE_CHARS = 400;
const MAX_NODE_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const FALLBACK_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.cache',
  'coverage',
]);

const TOOLS = [
  {
    name: 'rg_search',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Primary fast text/regex content search powered by ripgrep (`rg`). Respects `.gitignore` by default, skips binary files and `.git`, and returns `path:line: content` matches (or matching file paths when `filesOnly: true`).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: 'Regular expression pattern to search for (or literal string when fixedStrings is true).',
        },
        path: {
          type: 'string',
          description: 'Optional file or directory to search (relative to workspace root or absolute). Defaults to workspace root.',
        },
        glob: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional ripgrep glob filter(s), e.g. ["*.ts", "!*.test.ts"].',
        },
        fixedStrings: {
          type: 'boolean',
          description: 'Treat pattern as a literal string (-F) instead of a regular expression.',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'Force case-sensitive matching (-s). Defaults to smart-case (-S).',
        },
        ignoreCase: {
          type: 'boolean',
          description: 'Force case-insensitive matching (-i).',
        },
        hidden: {
          type: 'boolean',
          description: 'Include hidden files and directories (still skips .git).',
        },
        noIgnore: {
          type: 'boolean',
          description: 'Do not respect .gitignore / .ignore rules.',
        },
        contextLines: {
          type: 'integer',
          minimum: 0,
          maximum: 10,
          description: 'Number of lines of context before and after each match (-C).',
        },
        filesOnly: {
          type: 'boolean',
          description: 'Only list relative file paths that contain at least one match (--files-with-matches).',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_RESULTS,
          description: `Maximum matching lines (or files when filesOnly is true) to return (default ${DEFAULT_MAX_RESULTS}, max ${HARD_MAX_RESULTS}).`,
        },
      },
      required: ['pattern'],
      additionalProperties: false,
    },
  },
  {
    name: 'rg_files',
    _meta: { 'antigravity/alwaysLoad': true },
    description:
      'Primary fast file discovery powered by ripgrep (`rg --files`). Respects `.gitignore` by default, skips `.git`, and supports substring path filtering and glob patterns.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional case-insensitive filename or relative path substring filter (ranked exact basename > prefix > substring > path).',
        },
        glob: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional ripgrep glob filter(s), e.g. ["*.tsx", "!*.map"].',
        },
        path: {
          type: 'string',
          description: 'Optional directory to search (relative to workspace root or absolute). Defaults to workspace root.',
        },
        hidden: {
          type: 'boolean',
          description: 'Include hidden files and directories (still skips .git).',
        },
        noIgnore: {
          type: 'boolean',
          description: 'Do not respect .gitignore / .ignore rules.',
        },
        maxResults: {
          type: 'integer',
          minimum: 1,
          maximum: HARD_MAX_RESULTS,
          description: `Maximum file paths to return (default ${DEFAULT_MAX_RESULTS}, max ${HARD_MAX_RESULTS}).`,
        },
      },
      additionalProperties: false,
    },
  },
];

function send(msg) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
}

function normalizeGlobs(raw) {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(raw)) {
    return raw
      .filter((item) => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function clampInt(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function toPosixPath(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function truncateLine(text) {
  const cleaned = text.replace(/\r?\n$/, '');
  if (cleaned.length <= MAX_LINE_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_LINE_CHARS)}… [truncated ${cleaned.length - MAX_LINE_CHARS} chars]`;
}

function rankFilePaths(paths, query, limit) {
  const needle = (query || '').trim().toLowerCase();
  if (!needle) {
    const sorted = [...paths].sort((a, b) => a.localeCompare(b));
    return { items: sorted.slice(0, limit), total: sorted.length };
  }

  const scored = [];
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

async function resolveTargetPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    return { absPath: SESSION_CWD, isFile: false, displayBase: SESSION_CWD };
  }
  const candidate = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(SESSION_CWD, rawPath);
  const stat = await fs.stat(candidate);
  const isFile = stat.isFile();
  return {
    absPath: candidate,
    isFile,
    displayBase: isFile ? path.dirname(candidate) : candidate,
  };
}

function formatDisplayPath(rawFile, baseDir) {
  const abs = path.isAbsolute(rawFile) ? rawFile : path.resolve(baseDir, rawFile);
  const rel = path.relative(SESSION_CWD, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return toPosixPath(rel);
  }
  return toPosixPath(rawFile);
}

// ---------- Node.js fallback (only used if rg binary cannot be spawned) ----------

async function walkFilesFallback(rootDir, hidden) {
  const results = [];
  const walk = async (dir, depth) => {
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
        if (FALLBACK_IGNORED_DIRS.has(entry.name)) continue;
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        results.push(full);
      }
    }
  };
  await walk(rootDir, 0);
  return results;
}

async function runNodeSearchFallback(args, target) {
  const pattern = String(args.pattern);
  const maxResults = clampInt(args.maxResults, DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS);
  const filesOnly = Boolean(args.filesOnly);
  const hidden = Boolean(args.hidden);
  const fixedStrings = Boolean(args.fixedStrings);
  const ignoreCase =
    Boolean(args.ignoreCase) || (!args.caseSensitive && pattern === pattern.toLowerCase());

  let regex;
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
  const out = [];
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
    if (st.size > MAX_NODE_FILE_BYTES) continue;
    let content;
    try {
      content = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;

    const displayPath = formatDisplayPath(file, target.displayBase);
    const lines = content.split(/\r?\n/);
    let matchedFile = false;
    for (let i = 0; i < lines.length; i += 1) {
      if (!regex.test(lines[i])) continue;
      if (filesOnly) {
        out.push(displayPath);
        matchedFile = true;
        break;
      }
      out.push(`${displayPath}:${i + 1}: ${truncateLine(lines[i])}`);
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

async function runNodeFilesFallback(args, target) {
  const maxResults = clampInt(args.maxResults, DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS);
  const hidden = Boolean(args.hidden);
  const files = target.isFile ? [target.absPath] : await walkFilesFallback(target.absPath, hidden);
  const rels = files.map((f) => formatDisplayPath(f, target.displayBase));
  const { items, total } = rankFilePaths(rels, args.query || '', maxResults);
  if (items.length === 0) return { ok: true, text: 'No files found.' };
  const suffix =
    total > items.length
      ? `\n\n[showing ${items.length} of ${total} files; narrow with query, path, or glob]`
      : '';
  return { ok: true, text: `${items.join('\n')}${suffix}` };
}

// ---------- Ripgrep-backed tools ----------

async function runRgSearch(args) {
  const pattern = typeof args.pattern === 'string' ? args.pattern : '';
  if (!pattern) {
    return { ok: false, error: 'pattern is required and must be a non-empty string.' };
  }

  let target;
  try {
    target = await resolveTargetPath(args.path);
  } catch (err) {
    return {
      ok: false,
      error: `Search path not accessible: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const maxResults = clampInt(args.maxResults, DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS);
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

  const outcome = await new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(RG_PATH, rgArgs, {
        cwd: spawnCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ fallback: true, error: err });
      return;
    }

    const linesOut = [];
    let matchCount = 0;
    let truncated = false;
    let timedOut = false;
    let stdoutRem = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, DEFAULT_TIMEOUT_MS);

    const stopEarly = () => {
      if (!truncated) {
        truncated = true;
        child.kill('SIGTERM');
      }
    };

    const handleStdoutLine = (rawLine) => {
      const trimmed = rawLine.replace(/\r$/, '');
      if (!trimmed) return;

      if (filesOnly) {
        if (matchCount >= maxResults) {
          stopEarly();
          return;
        }
        matchCount += 1;
        linesOut.push(formatDisplayPath(trimmed, spawnCwd));
        return;
      }

      let evt;
      try {
        evt = JSON.parse(trimmed);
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
          linesOut.push(`${formatDisplayPath(filePath, spawnCwd)}:${lineNum}: ${truncateLine(lineText)}`);
        }
      } else if (evt.type === 'context' && contextLines > 0 && !truncated) {
        const filePath = evt.data?.path?.text;
        const lineNum = evt.data?.line_number;
        const lineText = evt.data?.lines?.text ?? '';
        if (filePath && typeof lineNum === 'number') {
          linesOut.push(`${formatDisplayPath(filePath, spawnCwd)}-${lineNum}- ${truncateLine(lineText)}`);
        }
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const combined = stdoutRem + chunk;
      const split = combined.split('\n');
      stdoutRem = split.pop() ?? '';
      for (const line of split) {
        handleStdoutLine(line);
        if (truncated) break;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.on('error', (err) => {
      finish({ fallback: true, error: err });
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
      const notes = [];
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

  if (outcome.fallback) {
    return runNodeSearchFallback(args, target);
  }
  return outcome;
}

async function runRgFiles(args) {
  let target;
  try {
    target = await resolveTargetPath(args.path);
  } catch (err) {
    return {
      ok: false,
      error: `Search path not accessible: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (target.isFile) {
    return { ok: true, text: formatDisplayPath(target.absPath, target.displayBase) };
  }

  const maxResults = clampInt(args.maxResults, DEFAULT_MAX_RESULTS, 1, HARD_MAX_RESULTS);
  const globs = normalizeGlobs(args.glob);
  const query = typeof args.query === 'string' ? args.query : '';

  const rgArgs = ['--files', '--color=never', '--no-messages', '--glob', '!.git/**'];
  if (args.hidden) rgArgs.push('--hidden');
  if (args.noIgnore) rgArgs.push('--no-ignore');
  for (const glob of globs) {
    rgArgs.push('--glob', glob);
  }

  const outcome = await new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(RG_PATH, rgArgs, {
        cwd: target.absPath,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ fallback: true, error: err });
      return;
    }

    const collected = [];
    let remainder = '';
    let stderrBuf = '';
    let capped = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, DEFAULT_TIMEOUT_MS);

    const pushLine = (rawLine) => {
      const cleaned = rawLine.replace(/\r$/, '');
      if (!cleaned) return;
      collected.push(formatDisplayPath(cleaned, target.absPath));
      if (collected.length >= 50_000 && !capped) {
        capped = true;
        child.kill('SIGTERM');
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const combined = remainder + chunk;
      const lines = combined.split('\n');
      remainder = lines.pop() ?? '';
      for (const line of lines) {
        pushLine(line);
        if (capped) break;
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length < 4096) stderrBuf += chunk;
    });

    child.on('error', (err) => {
      finish({ fallback: true, error: err });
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
      const { items, total } = rankFilePaths(collected, query, maxResults);
      if (items.length === 0) {
        finish({ ok: true, text: 'No files found.' });
        return;
      }
      const notes = [];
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

  if (outcome.fallback) {
    return runNodeFilesFallback(args, target);
  }
  return outcome;
}

// ---------- MCP JSON-RPC loop ----------

async function handleMessage(msg) {
  const { id, method, params } = msg;
  if (method === 'notifications/initialized' || id === undefined) return;

  if (method === 'server/discover') {
    send({
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'graviton-search', version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'graviton-search', version: '0.1.0' },
      },
    });
    return;
  }

  if (method === 'ping') {
    send({ id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    send({ id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments ?? {};
    let outcome;
    try {
      if (toolName === 'rg_search') {
        outcome = await runRgSearch(args);
      } else if (toolName === 'rg_files') {
        outcome = await runRgFiles(args);
      } else {
        send({
          id,
          result: {
            content: [{ type: 'text', text: `Unknown tool: ${String(toolName)}` }],
            isError: true,
          },
        });
        return;
      }
    } catch (err) {
      send({
        id,
        result: {
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          isError: true,
        },
      });
      return;
    }

    if (!outcome.ok) {
      send({
        id,
        result: {
          content: [{ type: 'text', text: outcome.error || 'Search failed.' }],
          isError: true,
        },
      });
      return;
    }

    send({
      id,
      result: {
        content: [{ type: 'text', text: outcome.text }],
        isError: false,
      },
    });
    return;
  }

  send({
    id,
    error: { code: -32601, message: `Method not found: ${String(method)}` },
  });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleMessage(parsed);
});
