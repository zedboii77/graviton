import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  PendingSecretRequest,
  SecretAnswerPayload,
  SecretInputField,
  ServerEvent,
} from '@graviton/shared';

export const SECRET_MAX_INPUTS = 8;
export const SECRET_MAX_LABEL_LENGTH = 120;
export const SECRET_MAX_REASON_LENGTH = 1_000;
export const SECRET_MAX_PLACEHOLDER_LENGTH = 80;
export const SECRET_MAX_VALUE_LENGTH = 16_000;
export const SECRET_DEFAULT_TIMEOUT_MS = 120_000;
export const SECRET_MAX_TIMEOUT_MS = 600_000;
export const SECRET_LEASE_MS = 10 * 60_000; // 10 minutes
export const SECRET_FILE_LIFETIME_MS = 24 * 60 * 60_000; // 24 hours

const CAPTURE_BYTES = 1024 * 1024;
const OUTPUT_LIMIT = 32_000;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const NUL = '\u0000';

const RAN_NOTE =
  'The command ran once with the secrets in its environment. In stdout and stderr every secret value is replaced by [secret:NAME]. ' +
  'Fix a failing command and call graviton_secret_run again; env names in remembered are reused without asking while remembered (10 minutes or whole session). ' +
  'Env names in saved are kept for this project or globally and confirmed with one click on later runs.';
const DECLINED_RUN_NOTE =
  'The user declined to give the secrets, so the command did not run. Continue without it or explain what is blocked; ask again only if they want to.';
const SAVED_FILE_NOTE =
  'The user saved the secret to a private 0600 file. Read it inside the command that needs it (e.g. TOKEN="$(cat <file>)"); never print, echo, log, or copy it into the project. The file is deleted 24 hours after it was saved.';
const DECLINED_REQUEST_NOTE =
  'The user declined to give this secret. Continue without it or explain what is blocked; ask again only if they want to.';
const KEPT_SAVED_NOTE =
  'The user kept the saved secrets; session-remembered secrets were forgotten. Ask to forget saved secrets again only if the user explicitly asks.';

export class SecretServiceError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'SecretServiceError';
  }
}

/**
 * Formats a command preview safely for user approval, making hidden control / bidi
 * characters visible so arguments cannot spoof the displayed command line.
 */
export function formatCommandPreview(program: string, args: string[]): string {
  const isHidden = (code: number): boolean =>
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff;
  const visible = (value: string): string =>
    Array.from(value, (char) => {
      const code = char.codePointAt(0) ?? 0;
      return isHidden(code) ? `\\u{${code.toString(16).toUpperCase().padStart(4, '0')}}` : char;
    }).join('');
  const quoteWord = (value: string): string =>
    /^[A-Za-z0-9_/.,:=@%+-]+$/.test(value) ? value : `'${visible(value).replaceAll("'", "'\\''")}'`;
  return [program, ...args].map(quoteWord).join(' ');
}

function prefixFunction(text: string): number[] {
  const prefix = new Array<number>(text.length).fill(0);
  for (let i = 1; i < text.length; i += 1) {
    let len = prefix[i - 1] ?? 0;
    while (len > 0 && text[i] !== text[len]) len = prefix[len - 1] ?? 0;
    if (text[i] === text[len]) len += 1;
    prefix[i] = len;
  }
  return prefix;
}

function occurrencesOf(value: string, text: string): Array<[number, number]> {
  const prefix = prefixFunction(value);
  const ranges: Array<[number, number]> = [];
  let len = 0;
  for (let i = 0; i < text.length; i += 1) {
    while (len > 0 && text[i] !== value[len]) len = prefix[len - 1] ?? 0;
    if (text[i] === value[len]) len += 1;
    if (len === value.length) {
      ranges.push([i - value.length + 1, i + 1]);
      len = prefix[len - 1] ?? 0;
    }
  }
  return ranges;
}

function leadingTailOf(value: string, text: string): number {
  const prefix = prefixFunction(`${text.slice(0, value.length)}${NUL}${value}`);
  return prefix[prefix.length - 1] ?? 0;
}

/**
 * Redacts every occurrence of every secret value (longest first, handling overlaps
 * and partial leading matches when output was truncated at the start).
 * Uses sparse interval tracking instead of dense O(text.length) arrays.
 */
export function redactSecrets(
  text: string,
  values: Record<string, string>,
  options: { cutAtStart?: boolean } = {},
): string {
  if (!text) return text;
  const entries = Object.entries(values)
    .filter(([, value]) => value.length > 0)
    .sort(([, a], [, b]) => b.length - a.length);
  if (entries.length === 0) return text;

  // Claimed non-overlapping intervals sorted by start.
  const claimed: Array<{ start: number; end: number; env: string }> = [];

  for (const [env, value] of entries) {
    const rawRanges = occurrencesOf(value, text);
    if (options.cutAtStart) {
      const lead = leadingTailOf(value, text);
      if (lead > 0) rawRanges.push([0, lead]);
    }
    if (rawRanges.length === 0) continue;

    // Sort and coalesce overlapping/touching ranges for this single secret first.
    if (rawRanges.length > 1) {
      rawRanges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    }
    const merged: Array<[number, number]> = [];
    for (const [s, e] of rawRanges) {
      const last = merged[merged.length - 1];
      if (last && s <= last[1]) {
        if (e > last[1]) last[1] = e;
      } else {
        merged.push([s, e]);
      }
    }

    // Subtract already-claimed intervals (from longer/higher-priority secrets).
    if (claimed.length === 0) {
      for (const [start, end] of merged) {
        claimed.push({ start, end, env });
      }
      continue;
    }

    const added: Array<{ start: number; end: number; env: string }> = [];
    let cIdx = 0;
    for (const [rStart, rEnd] of merged) {
      let cur = rStart;
      while (cIdx < claimed.length && claimed[cIdx]!.end <= cur) {
        cIdx += 1;
      }
      let j = cIdx;
      while (j < claimed.length && claimed[j]!.start < rEnd) {
        const c = claimed[j]!;
        if (c.start > cur) {
          added.push({ start: cur, end: c.start, env });
        }
        cur = Math.max(cur, c.end);
        if (cur >= rEnd) break;
        j += 1;
      }
      if (cur < rEnd) {
        added.push({ start: cur, end: rEnd, env });
      }
    }
    if (added.length > 0) {
      claimed.push(...added);
      claimed.sort((a, b) => a.start - b.start);
    }
  }

  if (claimed.length === 0) return text;

  const pieces: string[] = [];
  let shown = 0;
  let i = 0;
  while (i < claimed.length) {
    const first = claimed[i]!;
    let end = first.end;
    const env = first.env;
    // Match dense-array semantics: immediately adjacent spans of the same env collapse into one marker.
    while (i + 1 < claimed.length && claimed[i + 1]!.start === end && claimed[i + 1]!.env === env) {
      i += 1;
      end = claimed[i]!.end;
    }
    pieces.push(text.slice(shown, first.start), `[secret:${env}]`);
    shown = end;
    i += 1;
  }
  pieces.push(text.slice(shown));
  return pieces.join('');
}

function trimOutputTail(raw: string, values: Record<string, string>, truncatedByBytes: boolean): { text: string; truncated: boolean } {
  let clean = raw;
  if (truncatedByBytes) {
    let start = 0;
    while (clean.charCodeAt(start) === 0xfffd) start += 1;
    clean = clean.slice(start);
  }
  const redacted = redactSecrets(clean, values, { cutAtStart: truncatedByBytes });
  if (redacted.length > OUTPUT_LIMIT) {
    return { text: redacted.slice(-OUTPUT_LIMIT), truncated: true };
  }
  return { text: redacted, truncated: truncatedByBytes };
}

interface SavedSecretsFile {
  global: Record<string, string>;
  projects: Record<string, Record<string, string>>;
}

interface LeaseEntry {
  value: string;
  /** Epoch ms when the lease expires, or null for whole-session memory. */
  expiresAt: number | null;
  timer?: NodeJS.Timeout;
}

type PendingSlot =
  | {
      kind: 'request';
      request: PendingSecretRequest;
      resolve: (res: { declined: true } | { declined: false; value: string }) => void;
    }
  | {
      kind: 'run';
      request: PendingSecretRequest;
      projectId: string | null;
      savedValues: Record<string, string>;
      savedScopes: Record<string, 'project' | 'global'>;
      resolve: (
        res:
          | { declined: true }
          | {
              declined: false;
              values: Record<string, string>;
              remember: string[];
              rememberSession: string[];
              save: string[];
              saveGlobally: string[];
            },
      ) => void;
    }
  | {
      kind: 'forget';
      request: PendingSecretRequest;
      projectId: string | null;
      resolve: (confirmed: boolean) => void;
    };

export interface SecretServiceOptions {
  dataDir: string;
  emit: (event: ServerEvent) => void;
  resolveProjectId?: (sessionId: string, cwd: string) => Promise<string | null>;
  leaseMs?: number;
  now?: () => number;
}

export class SecretService {
  private readonly tmpDir: string;
  private readonly savedPath: string;
  private readonly leaseMs: number;
  private readonly now: () => number;
  private readonly leases = new Map<string, LeaseEntry>();
  private readonly pending = new Map<string, PendingSlot>();
  private saveQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: SecretServiceOptions) {
    this.tmpDir = path.join(options.dataDir, 'secrets-tmp');
    this.savedPath = path.join(options.dataDir, 'saved-secrets.json');
    this.leaseMs = options.leaseMs ?? SECRET_LEASE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  listPending(sessionId?: string): PendingSecretRequest[] {
    const out: PendingSecretRequest[] = [];
    for (const slot of this.pending.values()) {
      if (!sessionId || slot.request.sessionId === sessionId) {
        out.push(slot.request);
      }
    }
    return out;
  }

  private leaseKey(sessionId: string, env: string): string {
    return `${sessionId}${NUL}${env}`;
  }

  private readLease(sessionId: string, env: string): string | null {
    const key = this.leaseKey(sessionId, env);
    const entry = this.leases.get(key);
    if (!entry) return null;
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.leases.delete(key);
      return null;
    }
    return entry.value;
  }

  private keepLease(sessionId: string, env: string, value: string, wholeSession = false): void {
    const key = this.leaseKey(sessionId, env);
    const prev = this.leases.get(key);
    if (prev?.timer) clearTimeout(prev.timer);
    if (wholeSession) {
      this.leases.set(key, { value, expiresAt: null });
      return;
    }
    const timer = setTimeout(() => {
      this.leases.delete(key);
    }, this.leaseMs);
    timer.unref?.();
    this.leases.set(key, { value, expiresAt: this.now() + this.leaseMs, timer });
  }

  private forgetLeases(sessionId: string): number {
    const prefix = this.leaseKey(sessionId, '');
    let count = 0;
    for (const [key, entry] of [...this.leases.entries()]) {
      if (!key.startsWith(prefix)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.leases.delete(key);
      count += 1;
    }
    return count;
  }

  private async readSavedFile(): Promise<SavedSecretsFile> {
    try {
      const raw = await fs.readFile(this.savedPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<SavedSecretsFile>;
      const global: Record<string, string> = {};
      if (parsed.global && typeof parsed.global === 'object' && !Array.isArray(parsed.global)) {
        for (const [k, v] of Object.entries(parsed.global)) {
          if (ENV_NAME_RE.test(k) && typeof v === 'string' && v.length > 0) global[k] = v;
        }
      }
      const projects: Record<string, Record<string, string>> = {};
      if (parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)) {
        for (const [pid, map] of Object.entries(parsed.projects)) {
          if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(map)) {
            if (ENV_NAME_RE.test(k) && typeof v === 'string' && v.length > 0) clean[k] = v;
          }
          if (Object.keys(clean).length > 0) projects[pid] = clean;
        }
      }
      return { global, projects };
    } catch {
      return { global: {}, projects: {} };
    }
  }

  private async mutateSavedFile(mutator: (data: SavedSecretsFile) => void): Promise<void> {
    const next = this.saveQueue.then(async () => {
      const data = await this.readSavedFile();
      mutator(data);
      await fs.mkdir(this.options.dataDir, { recursive: true, mode: 0o700 });
      const tmp = `${this.savedPath}.${randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await fs.chmod(tmp, 0o600).catch(() => undefined);
      await fs.rename(tmp, this.savedPath);
    });
    this.saveQueue = next.catch(() => undefined);
    await next;
  }

  private async writeSecretTempFile(value: string): Promise<string> {
    await this.sweepExpiredTempFiles();
    await fs.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.tmpDir, 0o700).catch(() => undefined);
    const file = path.join(this.tmpDir, randomBytes(16).toString('hex'));
    try {
      await fs.writeFile(file, value, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch (err) {
      await fs.rm(file, { force: true }).catch(() => undefined);
      throw err;
    }
    return file;
  }

  async sweepExpiredTempFiles(): Promise<void> {
    const names = await fs.readdir(this.tmpDir).catch(() => [] as string[]);
    const cutoff = this.now() - SECRET_FILE_LIFETIME_MS;
    await Promise.all(
      names.map(async (name) => {
        const file = path.join(this.tmpDir, name);
        const st = await fs.stat(file).catch(() => null);
        if (st && st.mtimeMs < cutoff) {
          await fs.rm(file, { force: true }).catch(() => undefined);
        }
      }),
    );
  }

  private validateSecretValue(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new SecretServiceError(400, `A value for ${label} is required.`);
    }
    if (value.length > SECRET_MAX_VALUE_LENGTH) {
      throw new SecretServiceError(
        413,
        `The value for ${label} is ${value.length} characters; the limit is ${SECRET_MAX_VALUE_LENGTH}.`,
      );
    }
    if (value.includes(NUL)) {
      throw new SecretServiceError(400, `The value for ${label} contains an invalid NUL byte.`);
    }
    return value;
  }

  private runProcess(
    program: string,
    args: string[],
    cwd: string,
    secretEnv: Record<string, string>,
    timeoutMs: number,
  ): Promise<{
    outcome: 'exited' | 'timeout' | 'not-started' | 'killed';
    exitCode: number | null;
    stdout: string;
    stderr: string;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
    error?: string;
  }> {
    return new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = {};
      for (const [k, v] of Object.entries(process.env)) {
        const upper = k.toUpperCase();
        if (upper === 'GRAVITON_PASSWORD' || upper === 'GRAVITON_PASSWORD_FILE') continue;
        env[k] = v;
      }
      Object.assign(env, secretEnv);

      let child;
      try {
        child = spawn(program, args, {
          cwd,
          env,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        resolve({
          outcome: 'not-started',
          exitCode: null,
          stdout: '',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }

      // O(N) bounded tail accumulator (avoids O(N^2) Buffer.concat on noisy stdout/stderr)
      const makeTailCollector = () => {
        const chunks: Buffer[] = [];
        let headIdx = 0;
        let total = 0;
        let truncated = false;
        return {
          push(chunk: Buffer) {
            if (chunk.length === 0) return;
            if (chunk.length >= CAPTURE_BYTES) {
              chunks.length = 0;
              headIdx = 0;
              const tail = Buffer.from(chunk.subarray(chunk.length - CAPTURE_BYTES));
              chunks.push(tail);
              total = tail.length;
              truncated = true;
              return;
            }
            chunks.push(chunk);
            total += chunk.length;
            while (total > CAPTURE_BYTES && headIdx < chunks.length) {
              truncated = true;
              const excess = total - CAPTURE_BYTES;
              const head = chunks[headIdx]!;
              if (head.length <= excess) {
                total -= head.length;
                headIdx += 1;
              } else {
                chunks[headIdx] = Buffer.from(head.subarray(excess));
                total -= excess;
                break;
              }
            }
            if (headIdx > 64 && headIdx * 2 >= chunks.length) {
              chunks.splice(0, headIdx);
              headIdx = 0;
            }
          },
          finish(): { buf: Buffer; truncated: boolean } {
            const active = headIdx > 0 ? chunks.slice(headIdx) : chunks;
            const buf = active.length === 0 ? Buffer.alloc(0) : active.length === 1 ? active[0]! : Buffer.concat(active, total);
            chunks.length = 0;
            headIdx = 0;
            total = 0;
            return { buf, truncated };
          },
        };
      };

      const stdoutCollector = makeTailCollector();
      const stderrCollector = makeTailCollector();
      let timedOut = false;
      let settled = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutCollector.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderrCollector.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
          }, 1500).unref?.();
        } catch {
          // ignore
        }
      }, timeoutMs);
      timer.unref?.();

      const finish = (
        outcome: 'exited' | 'timeout' | 'not-started' | 'killed',
        exitCode: number | null,
        error?: string,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const out = stdoutCollector.finish();
        const errOut = stderrCollector.finish();
        resolve({
          outcome,
          exitCode,
          stdout: out.buf.toString('utf8'),
          stderr: errOut.buf.toString('utf8'),
          stdoutTruncated: out.truncated,
          stderrTruncated: errOut.truncated,
          error,
        });
      };

      child.on('error', (err) => {
        finish('not-started', null, err.message);
      });
      child.on('close', (code, signal) => {
        if (timedOut) {
          finish('timeout', null, `Command timed out after ${timeoutMs}ms`);
        } else if (signal) {
          finish('killed', null, `Command killed by ${signal}`);
        } else {
          finish('exited', code);
        }
      });
    });
  }

  async handleRun(
    sessionId: string,
    cwd: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const program = typeof rawInput.program === 'string' ? rawInput.program.trim() : '';
    if (!program) {
      throw new SecretServiceError(
        400,
        'program is required: executable name on PATH or absolute path (no shell).',
      );
    }
    const rawArgs = rawInput.args === undefined ? [] : rawInput.args;
    if (!Array.isArray(rawArgs) || !rawArgs.every((a) => typeof a === 'string')) {
      throw new SecretServiceError(400, 'args must be an array of strings.');
    }
    if (rawArgs.length > 64) {
      throw new SecretServiceError(400, `args has ${rawArgs.length} entries; the limit is 64.`);
    }
    const cmdLen = program.length + rawArgs.reduce((acc, a) => acc + a.length + 1, 0);
    if (cmdLen > 32_000) {
      throw new SecretServiceError(400, `Command is ${cmdLen} characters; limit is 32000.`);
    }

    const reason = typeof rawInput.reason === 'string' ? rawInput.reason.trim() : '';
    if (!reason || reason.length > SECRET_MAX_REASON_LENGTH) {
      throw new SecretServiceError(
        400,
        `reason is required and must be at most ${SECRET_MAX_REASON_LENGTH} characters.`,
      );
    }

    if (!Array.isArray(rawInput.inputs) || rawInput.inputs.length === 0) {
      throw new SecretServiceError(400, 'inputs is required: at least one { env, label } entry.');
    }
    if (rawInput.inputs.length > SECRET_MAX_INPUTS) {
      throw new SecretServiceError(400, `inputs has ${rawInput.inputs.length} entries; limit is ${SECRET_MAX_INPUTS}.`);
    }

    const seen = new Set<string>();
    const inputs: SecretInputField[] = rawInput.inputs.map((raw, idx) => {
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const env = typeof obj.env === 'string' ? obj.env.trim() : '';
      const label = typeof obj.label === 'string' ? obj.label.trim() : '';
      const placeholder = typeof obj.placeholder === 'string' ? obj.placeholder.trim() : '';
      if (!ENV_NAME_RE.test(env)) {
        throw new SecretServiceError(400, `inputs[${idx}].env must be a valid env var name.`);
      }
      if (seen.has(env)) {
        throw new SecretServiceError(400, `inputs[${idx}].env '${env}' appears twice.`);
      }
      seen.add(env);
      if (!label || label.length > SECRET_MAX_LABEL_LENGTH) {
        throw new SecretServiceError(
          400,
          `inputs[${idx}].label is required (max ${SECRET_MAX_LABEL_LENGTH} chars).`,
        );
      }
      if (placeholder.length > SECRET_MAX_PLACEHOLDER_LENGTH) {
        throw new SecretServiceError(
          400,
          `inputs[${idx}].placeholder exceeds ${SECRET_MAX_PLACEHOLDER_LENGTH} chars.`,
        );
      }
      return { env, label, ...(placeholder ? { placeholder } : {}) };
    });

    let timeoutMs = SECRET_DEFAULT_TIMEOUT_MS;
    if (rawInput.timeoutMs !== undefined) {
      if (
        typeof rawInput.timeoutMs !== 'number' ||
        !Number.isInteger(rawInput.timeoutMs) ||
        rawInput.timeoutMs < 1 ||
        rawInput.timeoutMs > SECRET_MAX_TIMEOUT_MS
      ) {
        throw new SecretServiceError(
          400,
          `timeoutMs must be an integer between 1 and ${SECRET_MAX_TIMEOUT_MS}.`,
        );
      }
      timeoutMs = rawInput.timeoutMs;
    }

    const projectId = (await this.options.resolveProjectId?.(sessionId, cwd)) ?? null;
    const savedFile = await this.readSavedFile();
    const projectSecrets = projectId ? (savedFile.projects[projectId] ?? {}) : {};

    const values: Record<string, string> = {};
    const savedValues: Record<string, string> = {};
    const savedScopes: Record<string, 'project' | 'global'> = {};
    const reusedEnvs: string[] = [];
    const missingEnvs: string[] = [];

    for (const field of inputs) {
      const leased = this.readLease(sessionId, field.env);
      if (leased !== null) {
        values[field.env] = leased;
        reusedEnvs.push(field.env);
      } else if (Object.hasOwn(projectSecrets, field.env)) {
        savedValues[field.env] = projectSecrets[field.env]!;
        savedScopes[field.env] = 'project';
      } else if (Object.hasOwn(savedFile.global, field.env)) {
        savedValues[field.env] = savedFile.global[field.env]!;
        savedScopes[field.env] = 'global';
      } else {
        missingEnvs.push(field.env);
      }
    }

    let remember: string[] = [];
    let rememberSession: string[] = [];
    let save: string[] = [];
    let saveGlobally: string[] = [];

    if (missingEnvs.length > 0 || Object.keys(savedValues).length > 0) {
      const id = `sec-${randomUUID()}`;
      const request: PendingSecretRequest = {
        id,
        sessionId,
        kind: 'run',
        title: `Secret required for ${program}`,
        reason,
        program,
        commandPreview: formatCommandPreview(program, rawArgs),
        inputs,
        missingEnvs,
        reusedEnvs,
        savedEnvs: Object.keys(savedValues),
        savedGlobalEnvs: Object.keys(savedValues).filter((e) => savedScopes[e] === 'global'),
        canSaveProject: projectId !== null,
        canSaveGlobal: true,
        createdAt: this.now(),
      };

      const submission = await new Promise<
        | { declined: true }
        | {
            declined: false;
            values: Record<string, string>;
            remember: string[];
            rememberSession: string[];
            save: string[];
            saveGlobally: string[];
          }
      >((resolve) => {
        this.pending.set(id, {
          kind: 'run',
          request,
          projectId,
          savedValues,
          savedScopes,
          resolve,
        });
        this.options.emit({ type: 'secret:requested', request });
      });

      this.pending.delete(id);
      this.options.emit({ type: 'secret:resolved', sessionId, requestId: id });

      if (submission.declined) {
        return { answer: { status: 'declined' }, note: DECLINED_RUN_NOTE };
      }

      Object.assign(values, savedValues, submission.values);
      remember = submission.remember;
      rememberSession = submission.rememberSession;
      save = submission.save;
      saveGlobally = submission.saveGlobally;
    }

    for (const env of remember) {
      const v = values[env];
      if (v) this.keepLease(sessionId, env, v, false);
    }
    for (const env of rememberSession) {
      const v = values[env];
      if (v) this.keepLease(sessionId, env, v, true);
    }

    if ((save.length > 0 && projectId) || saveGlobally.length > 0) {
      await this.mutateSavedFile((store) => {
        if (save.length > 0 && projectId) {
          const proj = (store.projects[projectId] ??= {});
          for (const env of save) {
            if (values[env]) proj[env] = values[env]!;
          }
        }
        for (const env of saveGlobally) {
          if (values[env]) store.global[env] = values[env]!;
        }
      });
    }

    const procRes = await this.runProcess(program, rawArgs, cwd, values, timeoutMs);
    const stdout = trimOutputTail(procRes.stdout, values, procRes.stdoutTruncated);
    const stderr = trimOutputTail(procRes.stderr, values, procRes.stderrTruncated);
    const remembered = inputs.map((f) => f.env).filter((env) => this.readLease(sessionId, env) !== null);
    const savedNames = inputs
      .map((f) => f.env)
      .filter(
        (env) =>
          (Object.hasOwn(savedValues, env) && values[env] === savedValues[env]) ||
          save.includes(env) ||
          saveGlobally.includes(env),
      );

    return {
      answer: { status: 'ran', outcome: procRes.outcome, exitCode: procRes.exitCode },
      stdout: stdout.text,
      stderr: stderr.text,
      remembered,
      ...(savedNames.length > 0 ? { saved: savedNames } : {}),
      ...(stdout.truncated || stderr.truncated
        ? { truncated: { stdout: stdout.truncated, stderr: stderr.truncated } }
        : {}),
      ...(procRes.error ? { error: redactSecrets(procRes.error, values) } : {}),
      note: RAN_NOTE,
    };
  }

  async handleRequest(
    sessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const label = typeof rawInput.label === 'string' ? rawInput.label.trim() : '';
    const reason = typeof rawInput.reason === 'string' ? rawInput.reason.trim() : '';
    const placeholder = typeof rawInput.placeholder === 'string' ? rawInput.placeholder.trim() : '';
    if (!label || !reason) {
      throw new SecretServiceError(400, 'label and reason are required.');
    }
    if (label.length > SECRET_MAX_LABEL_LENGTH) {
      throw new SecretServiceError(400, `label exceeds ${SECRET_MAX_LABEL_LENGTH} characters.`);
    }
    if (reason.length > SECRET_MAX_REASON_LENGTH) {
      throw new SecretServiceError(400, `reason exceeds ${SECRET_MAX_REASON_LENGTH} characters.`);
    }
    if (placeholder.length > SECRET_MAX_PLACEHOLDER_LENGTH) {
      throw new SecretServiceError(
        400,
        `placeholder exceeds ${SECRET_MAX_PLACEHOLDER_LENGTH} characters.`,
      );
    }

    const id = `sec-${randomUUID()}`;
    const request: PendingSecretRequest = {
      id,
      sessionId,
      kind: 'request',
      title: label,
      reason,
      ...(placeholder ? { placeholder } : {}),
      createdAt: this.now(),
    };

    const answer = await new Promise<{ declined: true } | { declined: false; value: string }>(
      (resolve) => {
        this.pending.set(id, { kind: 'request', request, resolve });
        this.options.emit({ type: 'secret:requested', request });
      },
    );

    this.pending.delete(id);
    this.options.emit({ type: 'secret:resolved', sessionId, requestId: id });

    if (answer.declined) {
      return { answer: { status: 'declined' }, note: DECLINED_REQUEST_NOTE };
    }

    const file = await this.writeSecretTempFile(answer.value);
    return { answer: { status: 'saved', file }, note: SAVED_FILE_NOTE };
  }

  async handleForget(
    sessionId: string,
    cwd: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const forgotten = this.forgetLeases(sessionId);
    const includeSaved = rawInput.saved === true;
    if (!includeSaved) {
      return { forgotten };
    }

    const projectId = (await this.options.resolveProjectId?.(sessionId, cwd)) ?? null;
    const savedFile = await this.readSavedFile();
    const projectKeys = projectId ? Object.keys(savedFile.projects[projectId] ?? {}) : [];
    const globalKeys = Object.keys(savedFile.global);
    const allNames = [...new Set([...projectKeys, ...globalKeys])];
    if (allNames.length === 0) {
      return { forgotten, forgottenSaved: [] };
    }

    const id = `sec-${randomUUID()}`;
    const request: PendingSecretRequest = {
      id,
      sessionId,
      kind: 'forget',
      title: 'Forget saved secrets?',
      reason: 'Confirm removing these saved secrets from Graviton storage.',
      savedEnvs: allNames,
      savedGlobalEnvs: globalKeys,
      createdAt: this.now(),
    };

    const confirmed = await new Promise<boolean>((resolve) => {
      this.pending.set(id, { kind: 'forget', request, projectId, resolve });
      this.options.emit({ type: 'secret:requested', request });
    });

    this.pending.delete(id);
    this.options.emit({ type: 'secret:resolved', sessionId, requestId: id });

    if (!confirmed) {
      return { forgotten, forgottenSaved: [], note: KEPT_SAVED_NOTE };
    }

    await this.mutateSavedFile((store) => {
      if (projectId) delete store.projects[projectId];
      for (const env of globalKeys) delete store.global[env];
    });
    return { forgotten, forgottenSaved: allNames };
  }

  answer(requestId: string, payload: SecretAnswerPayload): { status: string } {
    const slot = this.pending.get(requestId);
    if (!slot) {
      throw new SecretServiceError(404, 'This secret request is no longer waiting.');
    }

    if (payload.declined === true) {
      if (slot.kind === 'forget') slot.resolve(false);
      else slot.resolve({ declined: true });
      return { status: 'declined' };
    }

    if (slot.kind === 'forget') {
      slot.resolve(true);
      return { status: 'forgotten' };
    }

    if (slot.kind === 'request') {
      const value = this.validateSecretValue(payload.value, slot.request.title);
      slot.resolve({ declined: false, value });
      return { status: 'saved' };
    }

    // slot.kind === 'run'
    const rawValues = payload.values && typeof payload.values === 'object' ? payload.values : {};
    const values: Record<string, string> = {};
    const missing = slot.request.missingEnvs ?? [];
    for (const env of missing) {
      values[env] = this.validateSecretValue(rawValues[env], env);
    }

    const savedKeys = Object.keys(slot.savedValues);
    const confirmedSaved = Array.isArray(payload.saved) ? payload.saved : [];
    for (const env of savedKeys) {
      if (Object.hasOwn(rawValues, env) && rawValues[env] !== undefined) {
        values[env] = this.validateSecretValue(rawValues[env], env);
      } else if (!confirmedSaved.includes(env)) {
        throw new SecretServiceError(
          409,
          `Saved secret ${env} must be confirmed or replaced with a new value.`,
        );
      }
    }

    const allowedEnvs = new Set([...missing, ...savedKeys]);
    for (const env of Object.keys(rawValues)) {
      if (!allowedEnvs.has(env)) {
        throw new SecretServiceError(400, `${env} is not a requested secret for this card.`);
      }
    }

    const typedList = (list: unknown): string[] =>
      Array.isArray(list)
        ? [...new Set(list.filter((e): e is string => typeof e === 'string' && Object.hasOwn(values, e)))]
        : [];
    const rememberSession = typedList(payload.rememberSession);
    const remember = typedList(payload.remember).filter((e) => !rememberSession.includes(e));
    const save = slot.projectId ? typedList(payload.save) : [];
    const saveGlobally = typedList(payload.saveGlobally).filter((e) => !save.includes(e));

    slot.resolve({ declined: false, values, remember, rememberSession, save, saveGlobally });
    return { status: 'submitted' };
  }

  async forgetSavedOnCard(requestId: string, env: string): Promise<PendingSecretRequest> {
    const slot = this.pending.get(requestId);
    if (!slot) {
      throw new SecretServiceError(404, 'This secret request is no longer waiting.');
    }
    if (slot.kind !== 'run') {
      throw new SecretServiceError(400, 'Cannot forget individual secrets on this card.');
    }
    const scope = slot.savedScopes[env];
    if (!scope || !Object.hasOwn(slot.savedValues, env)) {
      throw new SecretServiceError(400, `${env} is not a saved secret on this card.`);
    }

    await this.mutateSavedFile((store) => {
      if (scope === 'project' && slot.projectId && store.projects[slot.projectId]) {
        delete store.projects[slot.projectId]![env];
        if (Object.keys(store.projects[slot.projectId]!).length === 0) {
          delete store.projects[slot.projectId];
        }
      } else if (scope === 'global') {
        delete store.global[env];
      }
    });

    delete slot.savedValues[env];
    delete slot.savedScopes[env];
    const nextMissing = [...(slot.request.missingEnvs ?? []), env];
    const nextSaved = Object.keys(slot.savedValues);
    const nextSavedGlobal = nextSaved.filter((e) => slot.savedScopes[e] === 'global');

    slot.request = {
      ...slot.request,
      missingEnvs: nextMissing,
      savedEnvs: nextSaved,
      savedGlobalEnvs: nextSavedGlobal,
    };
    this.options.emit({ type: 'secret:updated', request: slot.request });
    return slot.request;
  }

  cancelSession(sessionId: string): void {
    for (const [id, slot] of [...this.pending.entries()]) {
      if (slot.request.sessionId !== sessionId) continue;
      if (slot.kind === 'forget') slot.resolve(false);
      else slot.resolve({ declined: true });
      this.pending.delete(id);
      this.options.emit({ type: 'secret:resolved', sessionId, requestId: id });
    }
  }

  clearSession(sessionId: string): void {
    this.cancelSession(sessionId);
    this.forgetLeases(sessionId);
  }

  dispose(): void {
    for (const [id, slot] of [...this.pending.entries()]) {
      if (slot.kind === 'forget') slot.resolve(false);
      else slot.resolve({ declined: true });
      this.pending.delete(id);
    }
    for (const entry of this.leases.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.leases.clear();
  }
}

export interface AcpStdioMcpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

export interface AcpHttpMcpServerSpec {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

export type AcpMcpServerSpec = AcpStdioMcpServerSpec | AcpHttpMcpServerSpec;

/**
 * Loopback-only HTTP bridge authenticating the spawned `secret-mcp-shim.mjs`
 * with an ephemeral per-process 32-byte token.
 */
export class SecretMcpBridge {
  readonly token: string;
  private server?: http.Server;
  private port = 0;
  private readonly shimPath: string;

  constructor(private readonly secretService: SecretService) {
    this.token = randomBytes(32).toString('hex');
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Works from both `packages/server/src/services/` (tsx) and `packages/server/dist/services/` (built)
    this.shimPath = path.resolve(here, '../../secret-mcp-shim.mjs');
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = undefined;
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  getUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  getMcpServerSpec(sessionId: string, cwd: string): AcpStdioMcpServerSpec {
    return {
      name: 'graviton-secrets',
      command: process.execPath,
      args: [this.shimPath],
      env: [
        { name: 'GRAVITON_SECRET_BRIDGE_URL', value: this.getUrl() },
        { name: 'GRAVITON_SECRET_BRIDGE_TOKEN', value: this.token },
        { name: 'GRAVITON_SESSION_ID', value: sessionId },
        { name: 'GRAVITON_SESSION_CWD', value: cwd },
      ],
    };
  }

  private verifyToken(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return false;
    const raw = auth.slice('Bearer '.length);
    const a = Buffer.from(raw, 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    if (res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(payload));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.verifyToken(req)) {
      this.sendJson(res, 401, { error: 'Unauthorized secret bridge request.' });
      return;
    }
    if (req.method !== 'POST') {
      this.sendJson(res, 405, { error: 'Method not allowed.' });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.length;
      if (total > 256 * 1024) {
        this.sendJson(res, 413, { error: 'Request body too large.' });
        req.destroy();
        return;
      }
      chunks.push(b);
    }

    let body: { sessionId?: string; cwd?: string; input?: Record<string, unknown> };
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as typeof body;
    } catch {
      this.sendJson(res, 400, { error: 'Invalid JSON.' });
      return;
    }

    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : process.cwd();
    const input = body.input && typeof body.input === 'object' ? body.input : {};
    if (!sessionId) {
      this.sendJson(res, 400, { error: 'sessionId is required.' });
      return;
    }

    try {
      if (req.url === '/mcp/secret/run') {
        this.sendJson(res, 200, await this.secretService.handleRun(sessionId, cwd, input));
      } else if (req.url === '/mcp/secret/request') {
        this.sendJson(res, 200, await this.secretService.handleRequest(sessionId, input));
      } else if (req.url === '/mcp/secret/forget') {
        this.sendJson(res, 200, await this.secretService.handleForget(sessionId, cwd, input));
      } else {
        this.sendJson(res, 404, { error: `Unknown secret bridge route: ${req.url}` });
      }
    } catch (err) {
      if (err instanceof SecretServiceError) {
        this.sendJson(res, err.statusCode, { error: err.message });
      } else {
        this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}
