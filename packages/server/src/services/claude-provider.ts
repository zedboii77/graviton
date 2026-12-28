/**
 * Claude as a provider, through the Claude CLI installed on this machine.
 *
 * Accounts are separate `CLAUDE_CONFIG_DIR` folders that the CLI signs in to and manages itself.
 * Switching between them is always the user's choice: Graviton never rotates accounts on a limit.
 * Turned off (the default), nothing here starts a process.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AccountInfo, ModelInfo, Options, Query } from '@anthropic-ai/claude-agent-sdk';
import {
  toClaudeModelId,
  type ClaudeAccountSummary,
  type ClaudeProviderStatus,
  type ModelDescriptor,
  type QuotaBucket,
  type QuotaGroup,
  type ReasoningEffort,
} from '@graviton/shared';
import {
  MIN_CLAUDE_VERSION,
  buildClaudeEnv,
  findClaudeExecutables,
  installCommand,
  isVersionAtLeast,
  parseClaudeVersion,
  resolveClaudeExecutable,
  runClaude,
} from './claude-cli.js';
import { ClaudeInstaller, type ClaudeInstallerOptions } from './claude-installer.js';
import { ClaudeProviderError, ClaudeSignInService } from './claude-signin.js';

export const DEFAULT_CLAUDE_ACCOUNT_ID = 'default';
export const CLAUDE_QUOTA_GROUP = 'Claude account';

const MAX_ACCOUNTS = 10;
const MAX_NAME_LENGTH = 48;
const MAX_ENV_VARS = 50;
/** Linux refuses to start a program with a longer variable. */
const MAX_ENV_VALUE_LENGTH = 32_768;
const MAX_CUSTOM_MODELS = 50;
const PROBE_TIMEOUT_MS = 30_000;
const USAGE_TTL_MS = 60_000;
const EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const ACCOUNT_ID_RE = /^acct-[0-9a-f]{8}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,199}$/;
/** Graviton sets these itself; a second value would point an account at another one's sign-in. */
const RESERVED_ENV = new Set(['CLAUDE_CONFIG_DIR', 'PATH', 'HOME', 'USERPROFILE']);
const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];

export type ClaudeSdk = Pick<typeof import('@anthropic-ai/claude-agent-sdk'), 'query' | 'forkSession'>;
/** Loaded on first use, so a Graviton without Claude pays nothing for it. */
export const loadClaudeSdk = (): Promise<ClaudeSdk> => import('@anthropic-ai/claude-agent-sdk');

interface StoredAccount {
  id: string;
  name: string;
  createdAt: number;
}

export interface PersistedClaudeSettings {
  enabled?: boolean;
  binaryPath?: string;
  activeAccountId?: string;
  accounts?: StoredAccount[];
  customModels?: string[];
  fastMode?: boolean;
}

/** Environment variables per account. May hold API keys, so they live in the 0600 credentials file. */
export type ClaudeAccountSecrets = Record<string, Record<string, string>>;

export interface ClaudeSpawnConfig {
  executable: string;
  env: NodeJS.ProcessEnv;
  /** Changes whenever a running CLI would no longer match the settings. */
  key: string;
  /** False when the account's sessions live outside the config folder of Graviton's own environment. */
  usesDefaultConfigDir: boolean;
}

export interface ClaudeProviderOptions {
  dataDir: string;
  userHome?: string;
  baseEnv?: NodeJS.ProcessEnv;
  /** Command or path used until the user sets one. */
  defaultBinary?: string;
  settings?: PersistedClaudeSettings;
  secrets?: ClaudeAccountSecrets;
  /** Status or models changed. */
  onChange: () => void;
  /** Settings changed and must be written to disk. */
  onPersist: () => Promise<void>;
  /** Live CLI processes should be replaced before their next turn. */
  onSpawnConfigChanged: () => Promise<void>;
  loadSdk?: () => Promise<ClaudeSdk>;
  /** Where the installer downloads from, for tests. */
  installer?: Pick<ClaudeInstallerOptions, 'baseUrl' | 'platform' | 'stallTimeoutMs' | 'retryDelayMs'>;
}

interface Probe {
  resolvedPath?: string;
  version?: string;
  versionOk: boolean;
  signedIn: boolean;
  authLabel?: string;
  email?: string;
  issue?: string;
  models: ModelInfo[];
  quota?: QuotaGroup;
  usageAt?: number;
  checkedAt?: number;
}

const EMPTY_PROBE: Probe = { versionOk: false, signedIn: false, models: [] };

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!name) throw new ClaudeProviderError('Give the account a name.', 400);
  return name.slice(0, MAX_NAME_LENGTH);
}

export function sanitizeClaudeSettings(raw: unknown): PersistedClaudeSettings {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const accounts: StoredAccount[] = [];
  for (const item of Array.isArray(obj.accounts) ? obj.accounts : []) {
    const a = item as Partial<StoredAccount> | null;
    if (!a || typeof a.id !== 'string' || !ACCOUNT_ID_RE.test(a.id)) continue;
    if (accounts.some((x) => x.id === a.id) || accounts.length >= MAX_ACCOUNTS) continue;
    accounts.push({
      id: a.id,
      name: typeof a.name === 'string' && a.name.trim() ? a.name.trim().slice(0, MAX_NAME_LENGTH) : a.id,
      createdAt: typeof a.createdAt === 'number' ? a.createdAt : 0,
    });
  }
  return {
    enabled: obj.enabled === true,
    fastMode: obj.fastMode === true,
    binaryPath: typeof obj.binaryPath === 'string' ? obj.binaryPath.trim() : '',
    activeAccountId: accounts.some((a) => a.id === obj.activeAccountId)
      ? (obj.activeAccountId as string)
      : DEFAULT_CLAUDE_ACCOUNT_ID,
    accounts,
    customModels: Array.isArray(obj.customModels)
      ? [...new Set(obj.customModels.filter((m): m is string => typeof m === 'string' && MODEL_ID_RE.test(m)))].slice(
          0,
          MAX_CUSTOM_MODELS,
        )
      : [],
  };
}

export function sanitizeClaudeSecrets(raw: unknown): ClaudeAccountSecrets {
  const out: ClaudeAccountSecrets = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, vars] of Object.entries(raw)) {
    if (id !== DEFAULT_CLAUDE_ACCOUNT_ID && !ACCOUNT_ID_RE.test(id)) continue;
    const clean = Object.entries((vars as Record<string, unknown>) ?? {}).filter(
      (e): e is [string, string] => ENV_NAME_RE.test(e[0]) && typeof e[1] === 'string',
    );
    if (clean.length > 0) out[id] = Object.fromEntries(clean);
  }
  return out;
}

/** The CLI does not report context windows up front; the first turn on a model corrects this. */
function estimateContextWindow(info: ModelInfo): number {
  return /haiku-4|sonnet-4-5|opus-4-5|opus-4-1/.test(info.resolvedModel ?? info.value) ? 200_000 : 1_000_000;
}

export function buildClaudeModelDescriptors(
  models: ModelInfo[],
  customModels: string[],
  providerName: string,
): ModelDescriptor[] {
  const out: ModelDescriptor[] = [];
  const add = (info: ModelInfo, custom = false) => {
    const id = toClaudeModelId(info.value);
    if (out.some((m) => m.id === id)) return;
    const efforts = info.supportsEffort
      ? EFFORTS.filter((e) => info.supportedEffortLevels?.includes(e) ?? true)
      : [];
    out.push({
      id,
      label: info.displayName || info.value,
      family: 'Claude',
      provider: 'claude',
      providerName,
      upstreamModelId: info.resolvedModel ?? info.value,
      contextWindow: estimateContextWindow(info),
      contextWindowSource: 'estimated',
      efforts,
      defaultEffort: efforts.includes('medium') ? 'medium' : (efforts[0] ?? 'medium'),
      description: info.description || 'Claude model',
      capabilities: { reasoning: true, vision: true, tools: true },
      ...(custom ? { badge: 'Custom' } : {}),
    });
  };
  for (const info of models) {
    // "Default" repeats a model that is listed under its own name.
    if (info.value === 'default' && models.some((m) => m !== info && m.resolvedModel === info.resolvedModel)) continue;
    add(info);
  }
  for (const id of customModels) {
    add({ value: id, displayName: id, description: 'Added by hand', supportsEffort: true }, true);
  }
  return out;
}

interface UsageWindow {
  utilization?: number | null;
  utilization_precise?: number | null;
  resets_at?: string | null;
}

/** Plan limits as reported by the CLI, in the shape of Graviton's quota panel. */
export function claudeQuotaGroup(rateLimits: unknown): QuotaGroup | undefined {
  if (!rateLimits || typeof rateLimits !== 'object') return undefined;
  const limits = rateLimits as Record<string, unknown>;
  const buckets: QuotaBucket[] = [];
  const add = (id: string, name: string, window: QuotaBucket['window'], raw: unknown) => {
    const w = raw as UsageWindow | null | undefined;
    const used = w?.utilization_precise ?? w?.utilization;
    if (typeof used !== 'number' || !Number.isFinite(used)) return;
    const reset = w?.resets_at ? Date.parse(w.resets_at) : Number.NaN;
    buckets.push({
      id: `claude-${id}`,
      name,
      window,
      remainingFraction: Math.min(1, Math.max(0, 1 - used / 100)),
      ...(Number.isFinite(reset) ? { resetTime: new Date(reset).toISOString() } : {}),
    });
  };
  add('5h', 'Session', '5h', limits.five_hour);
  add('weekly', 'Week', 'weekly', limits.seven_day);
  for (const raw of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    const name = (raw as { display_name?: unknown } | null)?.display_name;
    if (typeof name === 'string' && name) add(`weekly-${name}`, `${name}, week`, 'other', raw);
  }
  return buckets.length > 0
    ? { name: CLAUDE_QUOTA_GROUP, description: 'Limits of the Claude plan in use', buckets }
    : undefined;
}

function describeAuth(status: Record<string, unknown>, account?: AccountInfo): string {
  const provider = account?.apiProvider ?? status.apiProvider;
  if (typeof provider === 'string' && provider !== 'firstParty') {
    return { bedrock: 'Amazon Bedrock', vertex: 'Google Vertex AI', foundry: 'Microsoft Foundry' }[provider] ?? 'Cloud provider';
  }
  if (account?.subscriptionType) return account.subscriptionType;
  if (typeof status.subscriptionType === 'string' && status.subscriptionType) {
    return `Claude ${status.subscriptionType[0]!.toUpperCase()}${status.subscriptionType.slice(1)}`;
  }
  return 'API key';
}

export class ClaudeProviderService {
  readonly signIn: ClaudeSignInService;
  readonly installer: ClaudeInstaller;
  private settings: Required<PersistedClaudeSettings>;
  private secrets: ClaudeAccountSecrets;
  private probe: Probe = EMPTY_PROBE;
  private inflight?: Promise<void>;
  private again = false;
  private disposed = false;
  /** The usable one, when several CLIs are installed and the first is too old. */
  private preferred?: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly loadSdk: () => Promise<ClaudeSdk>;

  constructor(private readonly options: ClaudeProviderOptions) {
    this.settings = sanitizeClaudeSettings(options.settings ?? { enabled: false }) as Required<PersistedClaudeSettings>;
    this.secrets = sanitizeClaudeSecrets(options.secrets);
    this.baseEnv = options.baseEnv ?? process.env;
    this.home = options.userHome ?? os.homedir();
    this.loadSdk = options.loadSdk ?? loadClaudeSdk;
    this.installer = new ClaudeInstaller({
      ...options.installer,
      downloadDir: path.join(path.resolve(options.dataDir), 'claude-download'),
      cwd: this.home,
      env: () => ({ ...buildClaudeEnv(this.baseEnv), ...(options.userHome ? { HOME: this.home, USERPROFILE: this.home } : {}) }),
      confirm: () => this.confirmInstalled(),
      onChange: () => {
        if (!this.disposed) this.options.onChange();
      },
    });
    this.signIn = new ClaudeSignInService({
      resolve: async (accountId) => {
        const executable = await this.resolveExecutable();
        if (!executable) throw new ClaudeProviderError('The Claude CLI is not installed on this server yet.', 409);
        await fs.mkdir(this.configDir(accountId), { recursive: true, mode: 0o700 });
        return { executable, env: this.env(accountId), cwd: this.home };
      },
      isSignedIn: async (accountId) => {
        const executable = await this.resolveExecutable();
        return Boolean(executable && (await this.authStatus(executable, accountId)).loggedIn);
      },
      onChanged: async (accountId) => {
        await this.options.onSpawnConfigChanged();
        if (accountId === this.settings.activeAccountId) await this.refresh();
      },
    });
  }

  // --- Settings ------------------------------------------------------------------------------

  toPersisted(): PersistedClaudeSettings {
    return { ...this.settings };
  }

  getSecrets(): ClaudeAccountSecrets {
    return this.secrets;
  }

  get enabled(): boolean {
    return this.settings.enabled;
  }

  get fastMode(): boolean {
    return this.settings.fastMode;
  }

  private configDir(accountId: string): string {
    if (accountId === DEFAULT_CLAUDE_ACCOUNT_ID) {
      return path.resolve(this.baseEnv.CLAUDE_CONFIG_DIR?.trim() || path.join(this.home, '.claude'));
    }
    if (!ACCOUNT_ID_RE.test(accountId)) throw new ClaudeProviderError('Unknown Claude account.', 404);
    return path.join(path.resolve(this.options.dataDir), 'claude-accounts', accountId);
  }

  private env(accountId: string): NodeJS.ProcessEnv {
    return buildClaudeEnv(this.baseEnv, {
      vars: this.secrets[accountId],
      // The default account keeps the inherited setup untouched, as in the user's own terminal.
      ...(accountId === DEFAULT_CLAUDE_ACCOUNT_ID ? {} : { configDir: this.configDir(accountId) }),
    });
  }

  private findExecutables(): Promise<string[]> {
    return findClaudeExecutables(this.settings.binaryPath || this.options.defaultBinary || 'claude', this.baseEnv, {
      home: this.home,
    });
  }

  private async resolveExecutable(): Promise<string | undefined> {
    const found = await this.findExecutables();
    return this.preferred && found.includes(this.preferred) ? this.preferred : found[0];
  }

  /** Downloads and installs the CLI, or its latest version. Returns at once; follow `getStatus().install`. */
  startInstall(): void {
    if (this.options.defaultBinary && !this.settings.binaryPath) {
      throw new ClaudeProviderError(
        `Graviton was started with ${this.options.defaultBinary} as the Claude CLI. Install it there, or start Graviton without that option.`,
        409,
      );
    }
    this.installer.start();
  }

  private async confirmInstalled(): Promise<void> {
    if (this.settings.binaryPath) {
      // The set location was missing or too old, or there would have been nothing to install.
      this.settings = { ...this.settings, binaryPath: '' };
      await this.options.onPersist();
    }
    await this.options.onSpawnConfigChanged();
    await this.refresh();
    const { resolvedPath, versionOk, issue } = this.probe;
    if (!resolvedPath) throw new Error('Claude’s installer finished, but the CLI was not found afterwards.');
    if (this.settings.enabled && !versionOk) throw new Error(issue ?? 'The installed Claude CLI does not work.');
  }

  private requireAccount(id: string): void {
    if (id !== DEFAULT_CLAUDE_ACCOUNT_ID && !this.settings.accounts.some((a) => a.id === id)) {
      throw new ClaudeProviderError('Unknown Claude account.', 404);
    }
  }

  private accounts(): ClaudeAccountSummary[] {
    const list = [{ id: DEFAULT_CLAUDE_ACCOUNT_ID, name: 'This computer', createdAt: 0 }, ...this.settings.accounts];
    return list.map((a) => ({
      ...a,
      isDefault: a.id === DEFAULT_CLAUDE_ACCOUNT_ID,
      active: a.id === this.settings.activeAccountId,
      configDir: this.configDir(a.id),
      envNames: Object.keys(this.secrets[a.id] ?? {}).sort(),
    }));
  }

  async update(patch: {
    enabled?: unknown;
    binaryPath?: unknown;
    customModels?: unknown;
    fastMode?: unknown;
  }): Promise<void> {
    const next = { ...this.settings };
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    if (typeof patch.fastMode === 'boolean') next.fastMode = patch.fastMode;
    if (typeof patch.binaryPath === 'string') {
      next.binaryPath = patch.binaryPath.trim();
      if (next.binaryPath && !(await resolveClaudeExecutable(next.binaryPath, this.baseEnv, { home: this.home }))) {
        throw new ClaudeProviderError(`No Claude CLI was found at ${next.binaryPath}.`, 400);
      }
    }
    if (patch.customModels !== undefined) {
      const list = Array.isArray(patch.customModels) ? patch.customModels : [];
      const bad = list.find((m) => typeof m !== 'string' || !MODEL_ID_RE.test(m));
      if (bad !== undefined) throw new ClaudeProviderError(`“${String(bad)}” is not a valid model ID.`, 400);
      if (list.length > MAX_CUSTOM_MODELS) throw new ClaudeProviderError(`Add at most ${MAX_CUSTOM_MODELS} models.`, 400);
      next.customModels = [...new Set(list as string[])];
    }
    const turnedOn = next.enabled && !this.settings.enabled;
    this.settings = next;
    if (!next.enabled) {
      this.signIn.cancel();
      await this.installer.cancel();
    }
    await this.changed();
    // Turning Claude on is the request to have it. A location someone chose is theirs to fix.
    if (turnedOn && !this.probe.resolvedPath && !next.binaryPath && !this.options.defaultBinary) this.startInstall();
  }

  async createAccount(rawName: unknown): Promise<ClaudeAccountSummary> {
    const name = cleanName(rawName);
    if (this.settings.accounts.length >= MAX_ACCOUNTS) {
      throw new ClaudeProviderError(`You can add up to ${MAX_ACCOUNTS} Claude accounts.`, 400);
    }
    if (this.accounts().some((a) => a.name.toLowerCase() === name.toLowerCase())) {
      throw new ClaudeProviderError(`There already is a Claude account called “${name}”.`, 409);
    }
    const id = `acct-${randomBytes(4).toString('hex')}`;
    await fs.mkdir(this.configDir(id), { recursive: true, mode: 0o700 });
    this.settings = { ...this.settings, accounts: [...this.settings.accounts, { id, name, createdAt: Date.now() }] };
    await this.options.onPersist();
    this.options.onChange();
    return this.accounts().find((a) => a.id === id)!;
  }

  async renameAccount(id: string, rawName: unknown): Promise<void> {
    this.requireAccount(id);
    if (id === DEFAULT_CLAUDE_ACCOUNT_ID) throw new ClaudeProviderError('This account cannot be renamed.', 400);
    const name = cleanName(rawName);
    if (this.accounts().some((a) => a.id !== id && a.name.toLowerCase() === name.toLowerCase())) {
      throw new ClaudeProviderError(`There already is a Claude account called “${name}”.`, 409);
    }
    this.settings = {
      ...this.settings,
      accounts: this.settings.accounts.map((a) => (a.id === id ? { ...a, name } : a)),
    };
    await this.options.onPersist();
    this.options.onChange();
  }

  async activateAccount(id: string): Promise<void> {
    this.requireAccount(id);
    this.settings = { ...this.settings, activeAccountId: id };
    await this.changed();
  }

  async setAccountEnv(id: string, name: unknown, value: unknown): Promise<void> {
    this.requireAccount(id);
    if (typeof name !== 'string' || !ENV_NAME_RE.test(name)) {
      throw new ClaudeProviderError('Variable names use letters, digits and underscores.', 400);
    }
    if (RESERVED_ENV.has(name.toUpperCase())) throw new ClaudeProviderError(`Graviton sets ${name} itself.`, 400);
    const vars = { ...this.secrets[id] };
    if (value === null) {
      delete vars[name];
    } else {
      // Empty is allowed on purpose: it switches off a variable the server passes on.
      if (typeof value !== 'string' || value.length > MAX_ENV_VALUE_LENGTH || value.includes('\0')) {
        throw new ClaudeProviderError('That value is too long or not text.', 400);
      }
      vars[name] = value;
      if (Object.keys(vars).length > MAX_ENV_VARS) {
        throw new ClaudeProviderError(`Set at most ${MAX_ENV_VARS} variables.`, 400);
      }
    }
    this.secrets = { ...this.secrets, [id]: vars };
    if (Object.keys(vars).length === 0) delete this.secrets[id];
    await this.changed();
  }

  async signOut(id: string): Promise<void> {
    this.requireAccount(id);
    this.signIn.cancelFor(id);
    const executable = await this.resolveExecutable();
    if (!executable) throw new ClaudeProviderError('The Claude CLI is not installed on this server.', 409);
    const res = await runClaude(executable, ['auth', 'logout'], { env: this.env(id), cwd: this.home });
    await this.changed();
    if (res.code !== 0) throw new ClaudeProviderError('Claude could not sign out.', 502);
  }

  async removeAccount(id: string): Promise<void> {
    this.requireAccount(id);
    if (id === DEFAULT_CLAUDE_ACCOUNT_ID) throw new ClaudeProviderError('This account cannot be removed.', 400);
    this.signIn.cancelFor(id);
    const dir = this.configDir(id);
    const executable = await this.resolveExecutable();
    // Outside the folder the CLI may also keep a Keychain entry, which only its own sign-out clears.
    if (executable) await runClaude(executable, ['auth', 'logout'], { env: this.env(id), cwd: this.home });
    const secrets = { ...this.secrets };
    delete secrets[id];
    this.secrets = secrets;
    this.settings = {
      ...this.settings,
      accounts: this.settings.accounts.filter((a) => a.id !== id),
      activeAccountId:
        this.settings.activeAccountId === id ? DEFAULT_CLAUDE_ACCOUNT_ID : this.settings.activeAccountId,
    };
    await this.changed();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }

  private async changed(): Promise<void> {
    await this.options.onPersist();
    await this.options.onSpawnConfigChanged();
    await this.refresh();
  }

  // --- Status --------------------------------------------------------------------------------

  getStatus(): ClaudeProviderStatus {
    const p = this.probe;
    const { enabled } = this.settings;
    return {
      enabled,
      ready: enabled && Boolean(p.resolvedPath) && p.versionOk && p.signedIn && p.models.length > 0,
      installed: Boolean(p.resolvedPath),
      checking: Boolean(this.inflight),
      binaryPath: this.settings.binaryPath,
      ...(p.resolvedPath ? { resolvedPath: p.resolvedPath } : {}),
      ...(p.version ? { version: p.version } : {}),
      minVersion: MIN_CLAUDE_VERSION,
      versionOk: p.versionOk,
      signedIn: p.signedIn,
      ...(p.authLabel ? { authLabel: p.authLabel } : {}),
      ...(p.email ? { email: p.email } : {}),
      ...(p.issue ? { issue: p.issue } : {}),
      accounts: this.accounts(),
      activeAccountId: this.settings.activeAccountId,
      customModels: this.settings.customModels,
      fastMode: this.settings.fastMode,
      modelCount: p.models.length,
      installCommand: installCommand(),
      install: this.installer.status(),
      ...(p.checkedAt ? { checkedAt: p.checkedAt } : {}),
    };
  }

  getModels(): ModelDescriptor[] {
    return this.getStatus().ready
      ? buildClaudeModelDescriptors(this.probe.models, this.settings.customModels, this.probe.authLabel ?? 'Claude')
      : [];
  }

  getModelInfo(rawId: string): ModelInfo | undefined {
    return this.probe.models.find((m) => m.value === rawId);
  }

  /** Looks at the CLI again. Calls during a running check share one follow-up check. */
  refresh(): Promise<void> {
    if (this.inflight) {
      this.again = true;
      return this.inflight;
    }
    this.inflight = (async () => {
      do {
        this.again = false;
        const next = await this.runProbe().catch(
          (err: unknown): Probe => ({
            ...EMPTY_PROBE,
            issue: `Claude could not be checked: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
        // Settings changed meanwhile: this answer may describe another account.
        if (!this.again) this.probe = { ...next, checkedAt: Date.now() };
      } while (this.again && !this.disposed);
    })().finally(() => {
      this.inflight = undefined;
      if (!this.disposed) this.options.onChange();
    });
    this.options.onChange();
    return this.inflight;
  }

  private async authStatus(executable: string, accountId: string): Promise<Record<string, unknown>> {
    const res = await runClaude(executable, ['auth', 'status', '--json'], {
      env: this.env(accountId),
      cwd: this.home,
    });
    try {
      const parsed: unknown = JSON.parse(res.stdout);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }

  private async runProbe(): Promise<Probe> {
    const { enabled, activeAccountId: accountId } = this.settings;
    const found = await this.findExecutables();
    if (!enabled) return { ...EMPTY_PROBE, ...(found[0] ? { resolvedPath: found[0] } : {}) };
    if (!found[0]) return { ...EMPTY_PROBE, issue: 'The Claude CLI is not installed on this server yet.' };

    const env = this.env(accountId);
    let resolvedPath = found[0];
    let version: string | undefined;
    let versionOk = false;
    // An old or broken copy may come first on PATH while a good one sits elsewhere.
    for (const file of found) {
      const seen = parseClaudeVersion((await runClaude(file, ['--version'], { env, cwd: this.home })).stdout);
      versionOk = Boolean(seen && isVersionAtLeast(seen, MIN_CLAUDE_VERSION));
      if (versionOk || (seen && !version)) {
        resolvedPath = file;
        version = seen;
      }
      if (versionOk) break;
    }
    this.preferred = resolvedPath;
    const base: Probe = { ...EMPTY_PROBE, resolvedPath, versionOk, ...(version ? { version } : {}) };
    if (!version) return { ...base, issue: 'The Claude CLI did not answer. Install it again.' };
    if (!versionOk) {
      return { ...base, issue: `Claude CLI ${version} is too old. Graviton needs ${MIN_CLAUDE_VERSION} or newer.` };
    }
    const auth = await this.authStatus(resolvedPath, accountId);

    const signedIn =
      auth.loggedIn === true ||
      (typeof auth.apiProvider === 'string' && auth.apiProvider !== 'firstParty') ||
      CREDENTIAL_ENV.some((name) => Boolean(env[name]));
    if (!signedIn) return { ...base, issue: 'Sign in to Claude to use its models.' };

    try {
      const { account, models, rateLimits } = await this.querySdk(resolvedPath, env);
      const quota = claudeQuotaGroup(rateLimits);
      const email = account.email ?? (typeof auth.email === 'string' ? auth.email : undefined);
      return {
        ...base,
        signedIn: true,
        authLabel: describeAuth(auth, account),
        ...(email ? { email } : {}),
        models,
        ...(quota ? { quota } : {}),
        usageAt: Date.now(),
        ...(models.length === 0 ? { issue: 'Claude listed no models for this account.' } : {}),
      };
    } catch (err) {
      return {
        ...base,
        signedIn: true,
        authLabel: describeAuth(auth),
        issue: `Claude did not start: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  /** Starts the CLI without a prompt and asks it for its account, models and plan limits. No tokens are used. */
  private async querySdk(
    executable: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{ account: AccountInfo; models: ModelInfo[]; rateLimits?: unknown }> {
    const sdk = await this.loadSdk();
    const abort = new AbortController();
    const options: Options = {
      abortController: abort,
      pathToClaudeCodeExecutable: executable,
      cwd: this.home,
      env: { ...env, ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
      persistSession: false,
      settingSources: ['user'],
      // A health check must not run the user's session hooks or start their MCP servers.
      settings: { disableAllHooks: true },
      settingsDelivery: 'initialize',
      mcpServers: {},
      strictMcpConfig: true,
      stderr: () => undefined,
    };
    const silent = (async function* () {
      await new Promise((resolve) => abort.signal.addEventListener('abort', resolve, { once: true }));
    })();
    let q: Query | undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      q = sdk.query({ prompt: silent, options });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('it took too long to answer')), PROBE_TIMEOUT_MS);
      });
      const init = await Promise.race([q.initializationResult(), timeout]);
      // Limits are a nicety, so an account without them (or a CLI that renamed the call) is fine.
      const usage = await Promise.race([
        q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        timeout,
      ]).catch(() => undefined);
      return { account: init.account, models: init.models, rateLimits: usage?.rate_limits };
    } finally {
      clearTimeout(timer);
      abort.abort();
      q?.close();
    }
  }

  async getQuota(force = false): Promise<QuotaGroup | undefined> {
    if (this.inflight) await this.inflight;
    if (!this.getStatus().ready) return undefined;
    if (force || Date.now() - (this.probe.usageAt ?? 0) > USAGE_TTL_MS) await this.refresh();
    return this.probe.quota;
  }

  // --- Sessions ------------------------------------------------------------------------------

  /** What a session needs to start the CLI. Throws a message for the user when Claude is not usable. */
  async getSpawnConfig(): Promise<ClaudeSpawnConfig> {
    if (!this.settings.enabled) {
      throw new ClaudeProviderError('Claude is turned off. Turn it on in Settings, Claude.', 409);
    }
    if (this.inflight) await this.inflight;
    // The user may have installed or signed in from a terminal since the last look.
    if (!this.getStatus().ready) await this.refresh();
    const { resolvedPath, versionOk, signedIn, issue } = this.probe;
    if (!resolvedPath || !versionOk || !signedIn) {
      throw new ClaudeProviderError(`${issue ?? 'Claude is not ready.'} Open Settings, Claude.`, 409);
    }
    const accountId = this.settings.activeAccountId;
    return {
      executable: resolvedPath,
      env: this.env(accountId),
      key: JSON.stringify([resolvedPath, accountId, this.secrets[accountId] ?? {}, this.settings.fastMode]),
      usesDefaultConfigDir: accountId === DEFAULT_CLAUDE_ACCOUNT_ID,
    };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.signIn.dispose();
    // Leaves time to delete a half-finished download, without holding up the shutdown for long.
    await Promise.race([this.installer.cancel(), new Promise((r) => setTimeout(r, 3_000).unref())]);
  }
}
