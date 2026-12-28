import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  ServerEvent,
  SshAuthType,
  SshConfigImportCandidate,
  SshHost,
  SshHostInput,
  SshHostTestResult,
  SshStrictHostKeyChecking,
} from '@graviton/shared';
import { redactSecrets, type AcpStdioMcpServerSpec } from './secret-service.js';

export const SSH_MAX_HOSTS = 200;
export const SSH_MAX_KEY_LENGTH = 64_000;
export const SSH_MAX_SECRET_LENGTH = 4_096;
export const SSH_MAX_NOTES_LENGTH = 2_000;
export const SSH_DEFAULT_TIMEOUT_MS = 60_000;
export const SSH_MAX_TIMEOUT_MS = 300_000;
export const SSH_TEST_TIMEOUT_MS = 15_000;

const CAPTURE_BYTES = 1024 * 1024;
const OUTPUT_LIMIT = 32_000;
const HOST_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_TOKEN_RE = /^[^\s\u0000-\u001f\u007f]+$/;
const NUL = '\u0000';

const VALID_AUTH_TYPES: ReadonlySet<SshAuthType> = new Set(['key', 'key_path', 'password', 'agent']);
const VALID_STRICT_MODES: ReadonlySet<SshStrictHostKeyChecking> = new Set([
  'accept-new',
  'yes',
  'no',
]);

export class SshHostError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'SshHostError';
  }
}

interface StoredSshHost {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: SshAuthType;
  keyPath?: string;
  hasPrivateKey?: boolean;
  password?: string;
  passphrase?: string;
  jumpHost?: string;
  defaultDir?: string;
  tags?: string[];
  notes?: string;
  strictHostKeyChecking: SshStrictHostKeyChecking;
  createdAt: number;
  updatedAt: number;
  lastTestedAt?: number;
  lastTestOk?: boolean;
  lastTestLatencyMs?: number;
  lastTestError?: string;
}

interface StoredHostsFile {
  version: 1;
  hosts: StoredSshHost[];
}

export interface SshExecOptions {
  command: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface SshExecResult {
  host: string;
  target: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export interface SshTransferOptions {
  localPath: string;
  remotePath: string;
  recursive?: boolean;
  timeoutMs?: number;
  sessionCwd?: string;
}

export interface SshTransferResult {
  host: string;
  direction: 'upload' | 'download';
  localPath: string;
  remotePath: string;
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface SshHostServiceOptions {
  dataDir: string;
  emit?: (event: ServerEvent) => void;
  userHome?: string;
  sshBin?: string;
  scpBin?: string;
  now?: () => number;
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function formatCdPrefix(dir: string): string {
  const trimmed = dir.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return 'cd ~ && ';
  if (trimmed.startsWith('~/')) {
    return `cd ~/${shellSingleQuote(trimmed.slice(2))} && `;
  }
  return `cd ${shellSingleQuote(trimmed)} && `;
}

function expandHomePath(rawPath: string, userHome: string): string {
  if (rawPath === '~') return userHome;
  if (rawPath.startsWith('~/')) return path.join(userHome, rawPath.slice(2));
  return rawPath;
}

function normalizePrivateKey(raw: string): string {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return normalized.endsWith('\n') ? normalized : `${normalized}\n`;
}

function normalizeHostIdentifier(raw: string): string {
  let s = raw.trim();
  if (s.startsWith('@vm:')) s = s.slice(4);
  else if (s.startsWith('vm:')) s = s.slice(3);
  else if (s.startsWith('@')) s = s.slice(1);
  return s.trim();
}

function trimAndRedactOutput(
  raw: string,
  secrets: Record<string, string>,
  truncatedByBytes: boolean,
): { text: string; truncated: boolean } {
  let clean = raw;
  if (truncatedByBytes) {
    let start = 0;
    while (clean.charCodeAt(start) === 0xfffd) start += 1;
    clean = clean.slice(start);
  }
  const redacted = redactSecrets(clean, secrets, { cutAtStart: truncatedByBytes });
  if (redacted.length > OUTPUT_LIMIT) {
    return { text: redacted.slice(-OUTPUT_LIMIT), truncated: true };
  }
  return { text: redacted, truncated: truncatedByBytes };
}

function toPublicHost(rec: StoredSshHost): SshHost {
  return {
    id: rec.id,
    name: rec.name,
    host: rec.host,
    port: rec.port,
    username: rec.username,
    authType: rec.authType,
    ...(rec.keyPath ? { keyPath: rec.keyPath } : {}),
    hasPrivateKey: Boolean(rec.hasPrivateKey),
    hasPassword: Boolean(rec.password && rec.password.length > 0),
    hasPassphrase: Boolean(rec.passphrase && rec.passphrase.length > 0),
    ...(rec.jumpHost ? { jumpHost: rec.jumpHost } : {}),
    ...(rec.defaultDir ? { defaultDir: rec.defaultDir } : {}),
    ...(rec.tags && rec.tags.length > 0 ? { tags: rec.tags } : {}),
    ...(rec.notes ? { notes: rec.notes } : {}),
    strictHostKeyChecking: rec.strictHostKeyChecking,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    ...(rec.lastTestedAt !== undefined ? { lastTestedAt: rec.lastTestedAt } : {}),
    ...(rec.lastTestOk !== undefined ? { lastTestOk: rec.lastTestOk } : {}),
    ...(rec.lastTestLatencyMs !== undefined ? { lastTestLatencyMs: rec.lastTestLatencyMs } : {}),
    ...(rec.lastTestError ? { lastTestError: rec.lastTestError } : {}),
  };
}

/**
 * Parses an OpenSSH `~/.ssh/config` file into importable host candidates.
 * Skips wildcard blocks (`Host *`, `Host *.prod`, `Host !...`).
 */
export function parseSshConfigText(
  content: string,
  existingNames: ReadonlySet<string>,
  defaultUsername: string,
): SshConfigImportCandidate[] {
  const candidates: SshConfigImportCandidate[] = [];
  const seen = new Set<string>();

  interface Block {
    aliases: string[];
    hostName?: string;
    user?: string;
    port?: number;
    identityFile?: string;
    proxyJump?: string;
  }

  let current: Block | null = null;
  const blocks: Block[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = line.match(/^([A-Za-z0-9]+)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^"(.*)"$/, '$1');

    if (key === 'host') {
      const aliases = val
        .split(/\s+/)
        .map((a) => a.trim())
        .filter(Boolean);
      current = { aliases };
      blocks.push(current);
      continue;
    }
    if (key === 'match') {
      current = null;
      continue;
    }
    if (!current) continue;

    if (key === 'hostname' && !current.hostName) current.hostName = val;
    else if (key === 'user' && !current.user) current.user = val;
    else if (key === 'port' && !current.port) {
      const p = Number.parseInt(val, 10);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) current.port = p;
    } else if (key === 'identityfile' && !current.identityFile) {
      current.identityFile = val;
    } else if (key === 'proxyjump' && !current.proxyJump) {
      current.proxyJump = val;
    }
  }

  for (const block of blocks) {
    for (const alias of block.aliases) {
      if (/[*?!]/.test(alias)) continue;
      if (!HOST_NAME_RE.test(alias)) continue;
      const lower = alias.toLowerCase();
      if (seen.has(lower)) continue;
      const host = block.hostName || alias;
      if (!SAFE_TOKEN_RE.test(host) || host.startsWith('-')) continue;
      const username = block.user || defaultUsername || 'root';
      if (!SAFE_TOKEN_RE.test(username) || username.startsWith('-')) continue;
      seen.add(lower);
      candidates.push({
        name: alias,
        host,
        port: block.port ?? 22,
        username,
        authType: block.identityFile ? 'key_path' : 'agent',
        ...(block.identityFile ? { keyPath: block.identityFile } : {}),
        ...(block.proxyJump ? { jumpHost: block.proxyJump } : {}),
        alreadyExists: existingNames.has(lower),
      });
    }
  }

  return candidates;
}

export class SshHostService {
  private readonly baseDir: string;
  private readonly keysDir: string;
  private readonly hostsFile: string;
  private readonly askpassScriptPath: string;
  private readonly userHome: string;
  private readonly sshBin: string;
  private readonly scpBin: string;
  private readonly now: () => number;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly options: SshHostServiceOptions) {
    this.baseDir = path.join(path.resolve(options.dataDir), 'ssh-hosts');
    this.keysDir = path.join(this.baseDir, 'keys');
    this.hostsFile = path.join(this.baseDir, 'hosts.json');
    this.askpassScriptPath = path.join(this.baseDir, 'askpass.sh');
    this.userHome = options.userHome || os.homedir();
    this.sshBin = options.sshBin || 'ssh';
    this.scpBin = options.scpBin || 'scp';
    this.now = options.now ?? (() => Date.now());
  }

  private resolveKeyFilePath(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, '_');
    const candidate = path.resolve(this.keysDir, safeId);
    if (!candidate.startsWith(this.keysDir + path.sep)) {
      throw new SshHostError(400, 'Invalid SSH key identifier.');
    }
    return candidate;
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.baseDir, 0o700).catch(() => undefined);
    await fs.mkdir(this.keysDir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.keysDir, 0o700).catch(() => undefined);
  }

  private async ensureAskpassScript(): Promise<string> {
    await this.ensureDirs();
    const content = '#!/bin/sh\nprintf \'%s\\n\' "$GRAVITON_SSH_ASKPASS_SECRET"\n';
    await fs.writeFile(this.askpassScriptPath, content, { encoding: 'utf8', mode: 0o700 });
    await fs.chmod(this.askpassScriptPath, 0o700).catch(() => undefined);
    return this.askpassScriptPath;
  }

  private async readStoredHosts(): Promise<StoredSshHost[]> {
    try {
      const raw = await fs.readFile(this.hostsFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoredHostsFile>;
      if (!Array.isArray(parsed.hosts)) return [];
      return parsed.hosts.filter(
        (h): h is StoredSshHost =>
          Boolean(h) &&
          typeof h === 'object' &&
          typeof h.id === 'string' &&
          typeof h.name === 'string' &&
          typeof h.host === 'string' &&
          typeof h.username === 'string',
      );
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return [];
      return [];
    }
  }

  private async mutateHosts<T>(mutator: (hosts: StoredSshHost[]) => Promise<T> | T): Promise<T> {
    let result!: T;
    const next = this.writeQueue.then(async () => {
      const hosts = await this.readStoredHosts();
      result = await mutator(hosts);
      await this.ensureDirs();
      const payload: StoredHostsFile = { version: 1, hosts };
      const tmp = `${this.hostsFile}.${randomBytes(6).toString('hex')}.tmp`;
      await fs.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.chmod(tmp, 0o600).catch(() => undefined);
      await fs.rename(tmp, this.hostsFile);
    });
    this.writeQueue = next.catch(() => undefined);
    await next;
    return result;
  }

  private emitHosts(hosts: StoredSshHost[]): void {
    this.options.emit?.({
      type: 'ssh:hosts',
      hosts: hosts.map(toPublicHost),
    });
  }

  private validateInput(
    input: SshHostInput,
    existing?: StoredSshHost,
  ): {
    name: string;
    host: string;
    port: number;
    username: string;
    authType: SshAuthType;
    keyPath?: string;
    privateKey?: string;
    password?: string;
    passphrase?: string;
    clearPassphrase: boolean;
    jumpHost?: string;
    defaultDir?: string;
    tags?: string[];
    notes?: string;
    strictHostKeyChecking: SshStrictHostKeyChecking;
  } {
    if (!input || typeof input !== 'object') {
      throw new SshHostError(400, 'SSH host payload must be an object.');
    }

    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!HOST_NAME_RE.test(name)) {
      throw new SshHostError(
        400,
        'VM name must be 1–64 characters, start with a letter or digit, and use only letters, digits, ".", "_" or "-".',
      );
    }

    const host = typeof input.host === 'string' ? input.host.trim() : '';
    if (!host || host.length > 255 || !SAFE_TOKEN_RE.test(host) || host.startsWith('-')) {
      throw new SshHostError(400, 'Host/IP must be a valid hostname or IP address.');
    }

    const username = typeof input.username === 'string' ? input.username.trim() : '';
    if (!username || username.length > 64 || !SAFE_TOKEN_RE.test(username) || username.startsWith('-')) {
      throw new SshHostError(400, 'Username must be a valid SSH username.');
    }

    const portRaw = input.port ?? 22;
    const port = typeof portRaw === 'number' ? portRaw : Number.parseInt(String(portRaw), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SshHostError(400, 'Port must be an integer between 1 and 65535.');
    }

    const authType = input.authType;
    if (!VALID_AUTH_TYPES.has(authType)) {
      throw new SshHostError(400, `Unsupported authType "${String(authType)}".`);
    }

    const strictHostKeyChecking: SshStrictHostKeyChecking =
      input.strictHostKeyChecking ?? existing?.strictHostKeyChecking ?? 'accept-new';
    if (!VALID_STRICT_MODES.has(strictHostKeyChecking)) {
      throw new SshHostError(400, 'strictHostKeyChecking must be "accept-new", "yes", or "no".');
    }

    let privateKey: string | undefined;
    if (typeof input.privateKey === 'string' && input.privateKey.trim().length > 0) {
      if (input.privateKey.length > SSH_MAX_KEY_LENGTH) {
        throw new SshHostError(413, `Private key exceeds maximum length (${SSH_MAX_KEY_LENGTH} chars).`);
      }
      if (input.privateKey.includes(NUL)) {
        throw new SshHostError(400, 'Private key contains an invalid NUL byte.');
      }
      privateKey = normalizePrivateKey(input.privateKey);
    }

    let keyPath: string | undefined;
    if (typeof input.keyPath === 'string' && input.keyPath.trim().length > 0) {
      const cleaned = input.keyPath.trim();
      if (cleaned.length > 1024 || cleaned.includes(NUL) || /[\r\n]/.test(cleaned)) {
        throw new SshHostError(400, 'Key file path is invalid.');
      }
      keyPath = cleaned;
    }

    let password: string | undefined;
    if (typeof input.password === 'string' && input.password.length > 0) {
      if (input.password.length > SSH_MAX_SECRET_LENGTH) {
        throw new SshHostError(413, `Password exceeds maximum length (${SSH_MAX_SECRET_LENGTH} chars).`);
      }
      if (input.password.includes(NUL)) {
        throw new SshHostError(400, 'Password contains an invalid NUL byte.');
      }
      password = input.password;
    }

    let passphrase: string | undefined;
    if (typeof input.passphrase === 'string' && input.passphrase.length > 0) {
      if (input.passphrase.length > SSH_MAX_SECRET_LENGTH) {
        throw new SshHostError(413, `Passphrase exceeds maximum length (${SSH_MAX_SECRET_LENGTH} chars).`);
      }
      if (input.passphrase.includes(NUL)) {
        throw new SshHostError(400, 'Passphrase contains an invalid NUL byte.');
      }
      passphrase = input.passphrase;
    }

    if (authType === 'key' && !privateKey && !(existing && existing.authType === 'key' && existing.hasPrivateKey)) {
      throw new SshHostError(400, 'A private key is required when authentication type is "Private Key".');
    }
    if (authType === 'key_path' && !keyPath) {
      throw new SshHostError(400, 'A key file path is required when authentication type is "Key Path".');
    }
    if (authType === 'password' && !password && !(existing && existing.authType === 'password' && existing.password)) {
      throw new SshHostError(400, 'A password is required when authentication type is "Password".');
    }

    let jumpHost: string | undefined;
    if (typeof input.jumpHost === 'string' && input.jumpHost.trim().length > 0) {
      const cleaned = input.jumpHost.trim();
      if (cleaned.length > 255 || !SAFE_TOKEN_RE.test(cleaned) || cleaned.startsWith('-')) {
        throw new SshHostError(400, 'Jump host must be a saved VM name or user@host[:port].');
      }
      jumpHost = cleaned;
    }

    let defaultDir: string | undefined;
    if (typeof input.defaultDir === 'string' && input.defaultDir.trim().length > 0) {
      const cleaned = input.defaultDir.trim();
      if (cleaned.length > 512 || cleaned.includes(NUL) || /[\r\n]/.test(cleaned)) {
        throw new SshHostError(400, 'Default remote directory is invalid.');
      }
      defaultDir = cleaned;
    }

    let tags: string[] | undefined;
    if (Array.isArray(input.tags)) {
      const cleaned = [
        ...new Set(
          input.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && t.length <= 32 && !/[\r\n\u0000]/.test(t)),
        ),
      ].slice(0, 12);
      if (cleaned.length > 0) tags = cleaned;
    }

    let notes: string | undefined;
    if (typeof input.notes === 'string' && input.notes.trim().length > 0) {
      const cleaned = input.notes.trim();
      if (cleaned.length > SSH_MAX_NOTES_LENGTH) {
        throw new SshHostError(400, `Notes cannot exceed ${SSH_MAX_NOTES_LENGTH} characters.`);
      }
      notes = cleaned;
    }

    return {
      name,
      host,
      port,
      username,
      authType,
      keyPath,
      privateKey,
      password,
      passphrase,
      clearPassphrase: Boolean(input.clearPassphrase),
      jumpHost,
      defaultDir,
      tags,
      notes,
      strictHostKeyChecking,
    };
  }

  async list(): Promise<SshHost[]> {
    const hosts = await this.readStoredHosts();
    return hosts.map(toPublicHost);
  }

  async get(idOrName: string): Promise<SshHost | null> {
    const hosts = await this.readStoredHosts();
    const rec = this.findStoredHost(hosts, idOrName);
    return rec ? toPublicHost(rec) : null;
  }

  private findStoredHost(hosts: StoredSshHost[], identifier: string): StoredSshHost | undefined {
    const normalized = normalizeHostIdentifier(identifier);
    if (!normalized) return undefined;
    const byId = hosts.find((h) => h.id === normalized);
    if (byId) return byId;
    const lower = normalized.toLowerCase();
    const byName = hosts.find((h) => h.name.toLowerCase() === lower);
    if (byName) return byName;
    const byHost = hosts.filter((h) => h.host.toLowerCase() === lower);
    if (byHost.length === 1) return byHost[0];
    return undefined;
  }

  private requireStoredHost(hosts: StoredSshHost[], identifier: string): StoredSshHost {
    const found = this.findStoredHost(hosts, identifier);
    if (!found) {
      const available = hosts.map((h) => h.name);
      const hint =
        available.length > 0
          ? ` Saved hosts: ${available.join(', ')}.`
          : ' No SSH hosts are saved yet; add one in the SSH panel.';
      throw new SshHostError(404, `SSH host "${identifier}" not found.${hint}`);
    }
    return found;
  }

  async create(input: SshHostInput): Promise<SshHost> {
    const validated = this.validateInput(input);
    const created = await this.mutateHosts(async (hosts) => {
      if (hosts.length >= SSH_MAX_HOSTS) {
        throw new SshHostError(400, `Maximum of ${SSH_MAX_HOSTS} SSH hosts reached.`);
      }
      const lower = validated.name.toLowerCase();
      if (hosts.some((h) => h.name.toLowerCase() === lower)) {
        throw new SshHostError(409, `An SSH host named "${validated.name}" already exists.`);
      }
      const id = randomUUID();
      const ts = this.now();

      if (validated.authType === 'key' && validated.privateKey) {
        await this.ensureDirs();
        const keyFile = this.resolveKeyFilePath(id);
        await fs.writeFile(keyFile, validated.privateKey, { encoding: 'utf8', mode: 0o600 });
        await fs.chmod(keyFile, 0o600).catch(() => undefined);
      }

      const record: StoredSshHost = {
        id,
        name: validated.name,
        host: validated.host,
        port: validated.port,
        username: validated.username,
        authType: validated.authType,
        ...(validated.authType === 'key_path' && validated.keyPath
          ? { keyPath: validated.keyPath }
          : {}),
        ...(validated.authType === 'key' ? { hasPrivateKey: true } : {}),
        ...(validated.authType === 'password' && validated.password
          ? { password: validated.password }
          : {}),
        ...((validated.authType === 'key' || validated.authType === 'key_path') &&
        validated.passphrase
          ? { passphrase: validated.passphrase }
          : {}),
        ...(validated.jumpHost ? { jumpHost: validated.jumpHost } : {}),
        ...(validated.defaultDir ? { defaultDir: validated.defaultDir } : {}),
        ...(validated.tags ? { tags: validated.tags } : {}),
        ...(validated.notes ? { notes: validated.notes } : {}),
        strictHostKeyChecking: validated.strictHostKeyChecking,
        createdAt: ts,
        updatedAt: ts,
      };
      hosts.push(record);
      this.emitHosts(hosts);
      return toPublicHost(record);
    });
    return created;
  }

  async update(id: string, input: SshHostInput): Promise<SshHost> {
    return this.mutateHosts(async (hosts) => {
      const idx = hosts.findIndex((h) => h.id === id);
      if (idx === -1) {
        throw new SshHostError(404, 'SSH host not found.');
      }
      const existing = hosts[idx]!;
      const validated = this.validateInput(input, existing);
      const lower = validated.name.toLowerCase();
      if (hosts.some((h) => h.id !== id && h.name.toLowerCase() === lower)) {
        throw new SshHostError(409, `Another SSH host named "${validated.name}" already exists.`);
      }

      const keyFile = this.resolveKeyFilePath(id);
      if (validated.authType === 'key') {
        if (validated.privateKey) {
          await this.ensureDirs();
          await fs.writeFile(keyFile, validated.privateKey, { encoding: 'utf8', mode: 0o600 });
          await fs.chmod(keyFile, 0o600).catch(() => undefined);
        }
      } else if (existing.hasPrivateKey) {
        await fs.rm(keyFile, { force: true }).catch(() => undefined);
      }

      const nextPassword =
        validated.authType === 'password'
          ? (validated.password ?? existing.password)
          : undefined;
      const nextPassphrase =
        validated.authType === 'key' || validated.authType === 'key_path'
          ? validated.clearPassphrase
            ? undefined
            : (validated.passphrase ?? existing.passphrase)
          : undefined;

      const updated: StoredSshHost = {
        id: existing.id,
        name: validated.name,
        host: validated.host,
        port: validated.port,
        username: validated.username,
        authType: validated.authType,
        ...(validated.authType === 'key_path' && validated.keyPath
          ? { keyPath: validated.keyPath }
          : {}),
        ...(validated.authType === 'key' ? { hasPrivateKey: true } : {}),
        ...(nextPassword ? { password: nextPassword } : {}),
        ...(nextPassphrase ? { passphrase: nextPassphrase } : {}),
        ...(validated.jumpHost ? { jumpHost: validated.jumpHost } : {}),
        ...(validated.defaultDir ? { defaultDir: validated.defaultDir } : {}),
        ...(validated.tags ? { tags: validated.tags } : {}),
        ...(validated.notes ? { notes: validated.notes } : {}),
        strictHostKeyChecking: validated.strictHostKeyChecking,
        createdAt: existing.createdAt,
        updatedAt: this.now(),
        ...(existing.lastTestedAt !== undefined ? { lastTestedAt: existing.lastTestedAt } : {}),
        ...(existing.lastTestOk !== undefined ? { lastTestOk: existing.lastTestOk } : {}),
        ...(existing.lastTestLatencyMs !== undefined
          ? { lastTestLatencyMs: existing.lastTestLatencyMs }
          : {}),
        ...(existing.lastTestError ? { lastTestError: existing.lastTestError } : {}),
      };

      hosts[idx] = updated;
      this.emitHosts(hosts);
      return toPublicHost(updated);
    });
  }

  async delete(id: string): Promise<{ deleted: true; id: string }> {
    return this.mutateHosts(async (hosts) => {
      const idx = hosts.findIndex((h) => h.id === id);
      if (idx === -1) {
        throw new SshHostError(404, 'SSH host not found.');
      }
      hosts.splice(idx, 1);
      const keyFile = this.resolveKeyFilePath(id);
      await fs.rm(keyFile, { force: true }).catch(() => undefined);
      this.emitHosts(hosts);
      return { deleted: true as const, id };
    });
  }

  async discoverFromSshConfig(): Promise<SshConfigImportCandidate[]> {
    const configPath = path.join(this.userHome, '.ssh', 'config');
    let content = '';
    try {
      content = await fs.readFile(configPath, 'utf8');
    } catch {
      return [];
    }
    const existing = await this.readStoredHosts();
    const existingNames = new Set(existing.map((h) => h.name.toLowerCase()));
    const defaultUser = process.env.USER || os.userInfo().username || 'root';
    return parseSshConfigText(content, existingNames, defaultUser);
  }

  private async buildSshInvocation(
    rec: StoredSshHost,
    allHosts: StoredSshHost[],
    mode: 'ssh' | 'scp',
  ): Promise<{
    commonArgs: string[];
    env: NodeJS.ProcessEnv;
    secretsToRedact: Record<string, string>;
  }> {
    const commonArgs: string[] = [
      '-o',
      'ConnectTimeout=15',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      `StrictHostKeyChecking=${rec.strictHostKeyChecking}`,
    ];
    if (rec.strictHostKeyChecking === 'no') {
      commonArgs.push('-o', 'UserKnownHostsFile=/dev/null');
    }

    const env: NodeJS.ProcessEnv = { ...process.env };
    const secretsToRedact: Record<string, string> = {};
    let askpassSecret: string | undefined;

    if (rec.authType === 'key') {
      const keyFile = this.resolveKeyFilePath(rec.id);
      try {
        await fs.chmod(keyFile, 0o600).catch(() => undefined);
        const keyContent = await fs.readFile(keyFile, 'utf8');
        if (keyContent.trim()) {
          secretsToRedact.SSH_PRIVATE_KEY = keyContent.trim();
        }
      } catch {
        throw new SshHostError(500, `Stored private key for "${rec.name}" is missing on disk.`);
      }
      commonArgs.push('-i', keyFile, '-o', 'IdentitiesOnly=yes');
      if (rec.passphrase) {
        askpassSecret = rec.passphrase;
        secretsToRedact.SSH_PASSPHRASE = rec.passphrase;
      }
    } else if (rec.authType === 'key_path') {
      if (!rec.keyPath) {
        throw new SshHostError(400, `SSH host "${rec.name}" is missing a key file path.`);
      }
      const expanded = expandHomePath(rec.keyPath, this.userHome);
      commonArgs.push('-i', expanded, '-o', 'IdentitiesOnly=yes');
      if (rec.passphrase) {
        askpassSecret = rec.passphrase;
        secretsToRedact.SSH_PASSPHRASE = rec.passphrase;
      }
    } else if (rec.authType === 'password') {
      if (!rec.password) {
        throw new SshHostError(400, `SSH host "${rec.name}" is missing a saved password.`);
      }
      askpassSecret = rec.password;
      secretsToRedact.SSH_PASSWORD = rec.password;
      commonArgs.push(
        '-o',
        'PubkeyAuthentication=no',
        '-o',
        'PreferredAuthentications=password,keyboard-interactive',
        '-o',
        'NumberOfPasswordPrompts=1',
      );
    }

    if (askpassSecret !== undefined) {
      const askpass = await this.ensureAskpassScript();
      commonArgs.push('-o', 'BatchMode=no');
      env.SSH_ASKPASS = askpass;
      env.SSH_ASKPASS_REQUIRE = 'force';
      env.DISPLAY = env.DISPLAY || 'graviton:0';
      env.GRAVITON_SSH_ASKPASS_SECRET = askpassSecret;
    } else {
      commonArgs.push('-o', 'BatchMode=yes');
      if (mode === 'scp') {
        commonArgs.push('-B');
      }
    }

    if (rec.jumpHost) {
      const jumpTarget = this.resolveJumpTarget(rec.jumpHost, allHosts, rec.id);
      if (jumpTarget.proxyCommand) {
        commonArgs.push('-o', `ProxyCommand=${jumpTarget.proxyCommand}`);
      } else if (jumpTarget.jumpSpec) {
        commonArgs.push('-J', jumpTarget.jumpSpec);
      }
    }

    if (mode === 'ssh') {
      commonArgs.push('-p', String(rec.port), '-T');
    } else {
      commonArgs.push('-P', String(rec.port));
    }

    return { commonArgs, env, secretsToRedact };
  }

  private resolveJumpTarget(
    rawJump: string,
    allHosts: StoredSshHost[],
    selfId: string,
  ): { jumpSpec?: string; proxyCommand?: string } {
    const matched = this.findStoredHost(allHosts, rawJump);
    if (!matched || matched.id === selfId) {
      return { jumpSpec: rawJump };
    }
    const target = `${matched.username}@${matched.host}`;
    const portSuffix = matched.port !== 22 ? `:${matched.port}` : '';
    if (matched.authType === 'key' || matched.authType === 'key_path') {
      const keyArg =
        matched.authType === 'key'
          ? this.resolveKeyFilePath(matched.id)
          : matched.keyPath
            ? expandHomePath(matched.keyPath, this.userHome)
            : undefined;
      if (keyArg) {
        const parts = [
          shellSingleQuote(this.sshBin),
          '-i',
          shellSingleQuote(keyArg),
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'BatchMode=yes',
          '-o',
          `StrictHostKeyChecking=${matched.strictHostKeyChecking}`,
          '-p',
          String(matched.port),
          '-W',
          '%h:%p',
          '--',
          shellSingleQuote(target),
        ];
        return { proxyCommand: parts.join(' ') };
      }
    }
    return { jumpSpec: `${target}${portSuffix}` };
  }

  private runProcess(
    bin: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    secretsToRedact: Record<string, string>,
  ): Promise<{
    exitCode: number | null;
    signal: string | null;
    timedOut: boolean;
    durationMs: number;
    stdout: string;
    stderr: string;
    truncated: boolean;
  }> {
    return new Promise((resolve, reject) => {
      const started = this.now();
      let stdoutChunks: Buffer[] = [];
      let stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;

      const child = spawn(bin, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* ignore */
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
        }, 2_000);
        killTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();

      const appendChunk = (
        buf: Buffer,
        list: Buffer[],
        currentBytes: number,
      ): { nextBytes: number; truncated: boolean } => {
        list.push(buf);
        let next = currentBytes + buf.length;
        let truncated = false;
        while (next > CAPTURE_BYTES && list.length > 1) {
          const dropped = list.shift()!;
          next -= dropped.length;
          truncated = true;
        }
        if (next > CAPTURE_BYTES && list.length === 1) {
          list[0] = list[0]!.subarray(list[0]!.length - CAPTURE_BYTES);
          next = CAPTURE_BYTES;
          truncated = true;
        }
        return { nextBytes: next, truncated };
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        const res = appendChunk(chunk, stdoutChunks, stdoutBytes);
        stdoutBytes = res.nextBytes;
        if (res.truncated) stdoutTruncated = true;
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        const res = appendChunk(chunk, stderrChunks, stderrBytes);
        stderrBytes = res.nextBytes;
        if (res.truncated) stderrTruncated = true;
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new SshHostError(500, `Failed to spawn ${bin}: ${err.message}`));
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const rawOut = Buffer.concat(stdoutChunks).toString('utf8');
        const rawErr = Buffer.concat(stderrChunks).toString('utf8');
        stdoutChunks = [];
        stderrChunks = [];
        const out = trimAndRedactOutput(rawOut, secretsToRedact, stdoutTruncated);
        const err = trimAndRedactOutput(rawErr, secretsToRedact, stderrTruncated);
        resolve({
          exitCode: code,
          signal: signal ?? null,
          timedOut,
          durationMs: Math.max(0, this.now() - started),
          stdout: out.text,
          stderr: err.text,
          truncated: out.truncated || err.truncated,
        });
      });
    });
  }

  async execCommand(idOrName: string, opts: SshExecOptions): Promise<SshExecResult> {
    const command = typeof opts.command === 'string' ? opts.command.trim() : '';
    if (!command) {
      throw new SshHostError(400, 'A non-empty remote command is required.');
    }
    const timeoutMs = Math.min(
      SSH_MAX_TIMEOUT_MS,
      Math.max(1_000, Math.round(opts.timeoutMs ?? SSH_DEFAULT_TIMEOUT_MS)),
    );
    const allHosts = await this.readStoredHosts();
    const rec = this.requireStoredHost(allHosts, idOrName);
    const { commonArgs, env, secretsToRedact } = await this.buildSshInvocation(rec, allHosts, 'ssh');

    const effectiveCwd =
      opts.cwd === undefined ? rec.defaultDir : opts.cwd.trim() || undefined;
    const remoteCommand = effectiveCwd ? `${formatCdPrefix(effectiveCwd)}${command}` : command;
    const target = `${rec.username}@${rec.host}`;
    const args = [...commonArgs, '--', target, remoteCommand];

    const res = await this.runProcess(this.sshBin, args, env, timeoutMs, secretsToRedact);
    return {
      host: rec.name,
      target: `${target}:${rec.port}`,
      ...res,
    };
  }

  async transferFile(
    direction: 'upload' | 'download',
    idOrName: string,
    opts: SshTransferOptions,
  ): Promise<SshTransferResult> {
    const rawLocal = typeof opts.localPath === 'string' ? opts.localPath.trim() : '';
    const rawRemote = typeof opts.remotePath === 'string' ? opts.remotePath.trim() : '';
    if (!rawLocal || rawLocal.includes(NUL) || /[\r\n]/.test(rawLocal)) {
      throw new SshHostError(400, 'A valid localPath is required.');
    }
    if (!rawRemote || rawRemote.includes(NUL) || /[\r\n]/.test(rawRemote)) {
      throw new SshHostError(400, 'A valid remotePath is required.');
    }
    const expandedLocal = expandHomePath(rawLocal, this.userHome);
    const resolvedLocal = path.isAbsolute(expandedLocal)
      ? expandedLocal
      : path.resolve(opts.sessionCwd || process.cwd(), expandedLocal);

    const timeoutMs = Math.min(
      SSH_MAX_TIMEOUT_MS,
      Math.max(1_000, Math.round(opts.timeoutMs ?? SSH_DEFAULT_TIMEOUT_MS)),
    );

    const allHosts = await this.readStoredHosts();
    const rec = this.requireStoredHost(allHosts, idOrName);
    const { commonArgs, env, secretsToRedact } = await this.buildSshInvocation(rec, allHosts, 'scp');

    const remoteSpec = `${rec.username}@${rec.host}:${rawRemote}`;
    const args = [
      ...commonArgs,
      ...(opts.recursive ? ['-r'] : []),
      '--',
      ...(direction === 'upload' ? [resolvedLocal, remoteSpec] : [remoteSpec, resolvedLocal]),
    ];

    const res = await this.runProcess(this.scpBin, args, env, timeoutMs, secretsToRedact);
    return {
      host: rec.name,
      direction,
      localPath: resolvedLocal,
      remotePath: rawRemote,
      ok: !res.timedOut && res.exitCode === 0,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      durationMs: res.durationMs,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  async testHost(idOrName: string): Promise<SshHostTestResult> {
    const hosts = await this.readStoredHosts();
    const targetRec = this.requireStoredHost(hosts, idOrName);
    const testedAt = this.now();

    let ok = false;
    let latencyMs = 0;
    let output = '';
    let error: string | undefined;

    try {
      const res = await this.execCommand(targetRec.id, {
        command: 'echo __GRAVITON_SSH_OK__ && uname -sn 2>/dev/null || true',
        cwd: '',
        timeoutMs: SSH_TEST_TIMEOUT_MS,
      });
      latencyMs = res.durationMs;
      ok = !res.timedOut && res.exitCode === 0 && res.stdout.includes('__GRAVITON_SSH_OK__');
      output = res.stdout.replace('__GRAVITON_SSH_OK__', '').trim();
      if (!ok) {
        error = res.timedOut
          ? 'Connection timed out.'
          : res.stderr.trim() || res.stdout.trim() || `SSH exited with code ${res.exitCode ?? 'unknown'}.`;
      }
    } catch (err) {
      latencyMs = Math.max(0, this.now() - testedAt);
      ok = false;
      error = err instanceof Error ? err.message : String(err);
    }

    const updatedHost = await this.mutateHosts((list) => {
      const rec = list.find((h) => h.id === targetRec.id);
      if (!rec) {
        throw new SshHostError(404, 'SSH host was removed during test.');
      }
      rec.lastTestedAt = testedAt;
      rec.lastTestOk = ok;
      rec.lastTestLatencyMs = latencyMs;
      if (error) rec.lastTestError = error.slice(0, 400);
      else delete rec.lastTestError;
      this.emitHosts(list);
      return toPublicHost(rec);
    });

    return {
      ok,
      latencyMs,
      ...(output ? { output } : {}),
      ...(error ? { error } : {}),
      testedAt,
      host: updatedHost,
    };
  }

  async formatHostsForSystemPrompt(): Promise<string> {
    const hosts = await this.list();
    const lines: string[] = [
      '<graviton_ssh>',
      'VM SSH credential management is built into Graviton via the `graviton-ssh` MCP server (`ssh_list_hosts`, `ssh_exec`, `ssh_upload`, `ssh_download`, `ssh_test`).',
      'SSH credentials (private keys, passphrases, passwords) are stored securely on the server and never appear in chat.',
      'When the user asks to connect to a VM (e.g. "connect to prod-api" or mentions `@vm:prod-api`), call `ssh_exec` / `ssh_upload` / `ssh_download` / `ssh_test` directly with the VM name — do NOT ask the user to resend IP addresses, usernames, passwords, or SSH keys.',
      'If the user references a VM name not listed below, call `ssh_list_hosts` first in case it was added after this session started.',
    ];

    if (hosts.length > 0) {
      lines.push('', 'Saved SSH hosts:');
      const shown = hosts.slice(0, 50);
      for (const h of shown) {
        const meta: string[] = [`auth: ${h.authType}`];
        if (h.defaultDir) meta.push(`dir: ${h.defaultDir}`);
        if (h.jumpHost) meta.push(`jump: ${h.jumpHost}`);
        if (h.tags && h.tags.length > 0) meta.push(`tags: ${h.tags.join(', ')}`);
        const noteSuffix = h.notes
          ? ` — ${h.notes.replace(/\s+/g, ' ').slice(0, 180)}`
          : '';
        lines.push(`- ${h.name}: ${h.username}@${h.host}:${h.port} (${meta.join(', ')})${noteSuffix}`);
      }
      if (hosts.length > shown.length) {
        lines.push(`- ...and ${hosts.length - shown.length} more (call \`ssh_list_hosts\` to inspect all).`);
      }
    }

    lines.push('</graviton_ssh>');
    return lines.join('\n');
  }
}

/**
 * Loopback-only HTTP bridge authenticating the spawned `ssh-mcp-shim.mjs`
 * with an ephemeral per-process 32-byte token.
 */
export class SshMcpBridge {
  readonly token: string;
  private server?: http.Server;
  private port = 0;
  private readonly shimPath: string;

  constructor(private readonly sshService: SshHostService) {
    this.token = randomBytes(32).toString('hex');
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Works from both `packages/server/src/services/` (tsx) and `packages/server/dist/services/` (built)
    this.shimPath = path.resolve(here, '../../ssh-mcp-shim.mjs');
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
      name: 'graviton-ssh',
      command: process.execPath,
      args: [this.shimPath],
      env: [
        { name: 'GRAVITON_SSH_BRIDGE_URL', value: this.getUrl() },
        { name: 'GRAVITON_SSH_BRIDGE_TOKEN', value: this.token },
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
      this.sendJson(res, 401, { error: 'Unauthorized SSH bridge request.' });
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

    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : process.cwd();
    const input = body.input && typeof body.input === 'object' ? body.input : {};

    try {
      if (req.url === '/mcp/ssh/list') {
        const hosts = await this.sshService.list();
        this.sendJson(res, 200, { hosts });
      } else if (req.url === '/mcp/ssh/exec') {
        const host = typeof input.host === 'string' ? input.host : '';
        const command = typeof input.command === 'string' ? input.command : '';
        const remoteCwd = typeof input.cwd === 'string' ? input.cwd : undefined;
        const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
        const result = await this.sshService.execCommand(host, {
          command,
          cwd: remoteCwd,
          timeoutMs,
        });
        this.sendJson(res, 200, result);
      } else if (req.url === '/mcp/ssh/upload' || req.url === '/mcp/ssh/download') {
        const direction = req.url.endsWith('/upload') ? 'upload' : 'download';
        const host = typeof input.host === 'string' ? input.host : '';
        const localPath = typeof input.localPath === 'string' ? input.localPath : '';
        const remotePath = typeof input.remotePath === 'string' ? input.remotePath : '';
        const recursive = Boolean(input.recursive);
        const timeoutMs = typeof input.timeoutMs === 'number' ? input.timeoutMs : undefined;
        const result = await this.sshService.transferFile(direction, host, {
          localPath,
          remotePath,
          recursive,
          timeoutMs,
          sessionCwd: cwd,
        });
        this.sendJson(res, 200, result);
      } else if (req.url === '/mcp/ssh/test') {
        const host = typeof input.host === 'string' ? input.host : '';
        const result = await this.sshService.testHost(host);
        this.sendJson(res, 200, result);
      } else {
        this.sendJson(res, 404, { error: `Unknown SSH bridge route: ${req.url}` });
      }
    } catch (err) {
      if (err instanceof SshHostError) {
        this.sendJson(res, err.statusCode, { error: err.message });
      } else {
        this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}
