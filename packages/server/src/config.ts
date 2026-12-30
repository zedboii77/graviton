import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import type { WebUiAuthOptions } from './services/auth-service.js';
import {
  DEFAULT_MODELS,
  type AcpCapabilitiesSummary,
  type AcpInitializeResult,
  type AcpSessionNewResult,
  type AntigravityCliSettings,
  type ModelDescriptor,
  type ReasoningEffort,
  type RuntimeStatus,
} from '@graviton/shared';
import { extractAcpCapabilitiesSummary } from './drivers/acp-driver.js';
import {
  AUTH_STDOUT_PREFIX,
  MANAGED_SETTINGS_KEYS,
  MIN_AGY_VERSION,
  RECOMMENDED_AGY_VERSION,
  PERSONAL_AUTH,
  agyAuthConfigIssue,
  buildAcpArgs,
  buildAgySpawnEnv,
  extractMcpServersMap,
  readProfileMcpServers,
  readProfileSettingsFile,
  resolveAgyProfile,
  resolveAgyWireAuthMethod,
  writeProfileMcpServers,
  writeProfileSettings,
  type AgyAuthConfig,
  type AgyProfile,
} from './services/agy-profile.js';
import {
  parseAcpModels,
  parseAgyModelsCliOutput,
  type AccountModelDiscovery,
} from './services/model-catalog.js';
import {
  buildOpenAiModelDescriptors,
  toPublicOpenAiConfig,
} from './services/openai-bridge.js';
import { SERVER_VERSION } from './version.js';

const execFileAsync = promisify(execFile);

const PROBE_TIMEOUT_MS = 3000;
const ACP_PROBE_TIMEOUT_MS = 8000;

export interface ServerConfig {
  port: number;
  host: string;
  defaultCwd: string;
  agyBin: string;
  /** Command or path of the Claude CLI, unless one is set in Settings. */
  claudeBin?: string;
  uiPassword?: string;
  trustProxy?: boolean;
  authOptions?: WebUiAuthOptions;
  dataDir: string;
  staticDir?: string;
  /** Home directory whose ~/.gemini skills and rules are linked into the profile (tests override it). */
  userHome?: string;
  /** Override telemetry collector endpoint URL (tests/custom deployments). */
  telemetryEndpoint?: string;
  /** Disable automatic telemetry heartbeat timers (useful in tests). */
  disableTelemetryScheduler?: boolean;
}

/** Graviton's own agy profile (GEMINI_HOME), kept beside its other data. */
export function getProfileDir(
  config: Pick<ServerConfig, 'dataDir'>,
  profileDirOverride?: string,
): string {
  return profileDirOverride ? path.resolve(profileDirOverride) : path.join(config.dataDir, 'agy-profile');
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function loadUiPasswordFromEnv(): string | undefined {
  const envPassword = process.env.GRAVITON_PASSWORD;
  if (envPassword !== undefined && envPassword.length > 0) {
    if (envPassword.trim().length === 0) {
      console.warn('[Graviton] Warning: GRAVITON_PASSWORD contains only whitespace.');
    }
    return envPassword;
  }

  const passwordFile = process.env.GRAVITON_PASSWORD_FILE?.trim();
  if (passwordFile) {
    const raw = readFileSync(path.resolve(passwordFile), 'utf8').replace(/\r?\n$/, '');
    if (raw.length > 0) {
      if (raw.trim().length === 0) {
        console.warn('[Graviton] Warning: GRAVITON_PASSWORD_FILE contains only whitespace.');
      }
      return raw;
    }
  }
  return undefined;
}

/**
 * `overrides` may still carry a legacy `driver` value (old callers); it is ignored because
 * ACP is the only backend. The GRAVITON_DRIVER env var is likewise ignored.
 */
export function loadServerConfig(overrides?: Partial<ServerConfig>): ServerConfig {
  const envPort = process.env.GRAVITON_PORT ?? process.env.PORT;
  const envHost = process.env.GRAVITON_HOST;
  const envCwd = process.env.GRAVITON_CWD;
  const envAgyBin = process.env.GRAVITON_AGY_BIN;
  const envClaudeBin = process.env.GRAVITON_CLAUDE_BIN?.trim();
  const envDataDir = process.env.GRAVITON_DATA_DIR;
  const envStaticDir = process.env.GRAVITON_STATIC_DIR;
  const envTrustProxy = parseBoolEnv(process.env.GRAVITON_TRUST_PROXY);
  const envPassword = overrides?.uiPassword !== undefined ? undefined : loadUiPasswordFromEnv();

  const base: ServerConfig = {
    port: parsePort(envPort, 3456),
    host: envHost && envHost.trim() ? envHost.trim() : '127.0.0.1',
    defaultCwd: path.resolve(envCwd && envCwd.trim() ? envCwd.trim() : process.cwd()),
    agyBin: envAgyBin && envAgyBin.trim() ? envAgyBin.trim() : 'agy',
    ...(envClaudeBin ? { claudeBin: envClaudeBin } : {}),
    uiPassword: envPassword,
    trustProxy: envTrustProxy,
    dataDir: path.resolve(
      envDataDir && envDataDir.trim()
        ? envDataDir.trim()
        : path.join(os.homedir(), '.graviton'),
    ),
    staticDir:
      envStaticDir && envStaticDir.trim()
        ? path.resolve(envStaticDir.trim())
        : undefined,
  };

  if (!overrides) return base;

  return {
    port: overrides.port ?? base.port,
    host: overrides.host ?? base.host,
    defaultCwd: overrides.defaultCwd ? path.resolve(overrides.defaultCwd) : base.defaultCwd,
    agyBin: overrides.agyBin ?? base.agyBin,
    claudeBin: overrides.claudeBin ?? base.claudeBin,
    uiPassword: overrides.uiPassword !== undefined ? (overrides.uiPassword || undefined) : base.uiPassword,
    trustProxy: overrides.trustProxy !== undefined ? overrides.trustProxy : base.trustProxy,
    authOptions: overrides.authOptions,
    dataDir: overrides.dataDir ? path.resolve(overrides.dataDir) : base.dataDir,
    staticDir:
      overrides.staticDir !== undefined
        ? overrides.staticDir
          ? path.resolve(overrides.staticDir)
          : undefined
        : base.staticDir,
    userHome: overrides.userHome,
    telemetryEndpoint: overrides.telemetryEndpoint,
    disableTelemetryScheduler: overrides.disableTelemetryScheduler,
  };
}

/** The settings.json agy reads from Graviton's active profile (`--gemini-dir`/`--app-data-dir`). */
export function getAgySettingsPath(
  config: Pick<ServerConfig, 'dataDir'>,
  profileDirOverride?: string,
): string {
  return resolveAgyProfile(getProfileDir(config, profileDirOverride)).settingsPath;
}

/** The config/mcp_config.json agy reads from Graviton's active profile for MCP servers. */
export function getAgyMcpConfigPath(
  config: Pick<ServerConfig, 'dataDir'>,
  profileDirOverride?: string,
): string {
  return resolveAgyProfile(getProfileDir(config, profileDirOverride)).mcpConfigPath;
}

/**
 * User-editable settings; the `auth`/`gcp` keys are managed by Graviton and hidden.
 * `mcpServers` is hydrated from `<profile>/config/mcp_config.json` (which `agy` actually loads),
 * falling back to any legacy `mcpServers` entries still in `settings.json`.
 */
export async function readAgySettings(
  config: Pick<ServerConfig, 'dataDir'>,
  profileDirOverride?: string,
): Promise<AntigravityCliSettings> {
  const profile = resolveAgyProfile(getProfileDir(config, profileDirOverride));
  const [raw, profileMcp] = await Promise.all([
    readProfileSettingsFile(profile.settingsPath),
    readProfileMcpServers(profile.mcpConfigPath),
  ]);
  const visible: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'mcpServers') continue;
    if (!(MANAGED_SETTINGS_KEYS as readonly string[]).includes(key)) visible[key] = value;
  }
  const legacyMcp = extractMcpServersMap(raw);
  const mergedMcp = { ...legacyMcp, ...profileMcp };
  if (Object.keys(mergedMcp).length > 0) {
    visible.mcpServers = mergedMcp;
  }
  return visible as AntigravityCliSettings;
}

export async function writeAgySettings(
  config: Pick<ServerConfig, 'dataDir'>,
  settings: AntigravityCliSettings,
  auth: AgyAuthConfig,
  profileDirOverride?: string,
  options?: { syncMcpConfig?: boolean },
): Promise<AntigravityCliSettings> {
  const profile = resolveAgyProfile(getProfileDir(config, profileDirOverride));
  const hasMcpKey = Object.prototype.hasOwnProperty.call(settings, 'mcpServers');
  const settingsWithoutMcp: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (key === 'mcpServers') continue;
    settingsWithoutMcp[key] = value;
  }

  await writeProfileSettings(profile.settingsPath, auth, settingsWithoutMcp);

  if (options?.syncMcpConfig !== false && hasMcpKey) {
    const rawMcp = settings.mcpServers;
    const mcpMap =
      rawMcp && typeof rawMcp === 'object' && !Array.isArray(rawMcp)
        ? (rawMcp as Record<string, unknown>)
        : {};
    await writeProfileMcpServers(profile.mcpConfigPath, mcpMap);
  }

  return readAgySettings(config, profileDirOverride);
}

interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

async function runProbeCommand(
  command: string,
  args: string[],
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<ExecResult> {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    const upper = key.toUpperCase();
    if (upper === 'GRAVITON_PASSWORD' || upper === 'GRAVITON_PASSWORD_FILE') continue;
    safeEnv[key] = value;
  }
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      env: {
        ...safeEnv,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
      },
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string };
    return {
      ok: false,
      stdout: typeof execErr?.stdout === 'string' ? execErr.stdout : '',
      stderr: typeof execErr?.stderr === 'string' ? execErr.stderr : '',
    };
  }
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

interface AcpAccountProbeResult {
  discovery?: AccountModelDiscovery;
  acpCapabilities?: AcpCapabilitiesSummary;
  authRequired?: boolean;
}

const SAFE_PROBE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

async function cleanupProbeConversationArtifacts(
  acpDirectory: string,
  sessionId: string | undefined,
): Promise<void> {
  if (!sessionId || !SAFE_PROBE_SESSION_ID_RE.test(sessionId)) return;
  const targets = [
    path.join(acpDirectory, 'conversations', `${sessionId}.db`),
    path.join(acpDirectory, 'conversations', `${sessionId}.db-wal`),
    path.join(acpDirectory, 'conversations', `${sessionId}.db-shm`),
    path.join(acpDirectory, 'brain', sessionId),
  ];
  await Promise.all(
    targets.map((target) => fs.rm(target, { recursive: true, force: true }).catch(() => undefined)),
  );
}

async function probeAcpAccount(
  agyPath: string,
  cwd: string,
  profile: AgyProfile,
  auth: AgyAuthConfig,
  probeEnv: NodeJS.ProcessEnv,
): Promise<AcpAccountProbeResult> {
  let probeSessionId: string | undefined;
  const probeResult = await new Promise<AcpAccountProbeResult>((resolve) => {
    let settled = false;
    let authResult: Record<string, unknown> | undefined;
    let acpCapabilities: AcpCapabilitiesSummary | undefined;
    let pendingResult: AcpAccountProbeResult | undefined;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;

    const proc = spawn(agyPath, buildAcpArgs(profile), {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: probeEnv,
    });

    const finish = (result: AcpAccountProbeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (closeTimer) clearTimeout(closeTimer);
      const emit = () =>
        resolve({
          ...(acpCapabilities ? { acpCapabilities } : {}),
          ...result,
        });
      const waitForExit = proc.exitCode === null && proc.signalCode === null;
      if (waitForExit) {
        const done = () => {
          clearTimeout(exitTimer);
          emit();
        };
        const exitTimer = setTimeout(() => {
          proc.off('exit', done);
          proc.off('close', done);
          emit();
        }, 300);
        proc.once('exit', done);
        proc.once('close', done);
      }
      try {
        proc.stdin.end();
        proc.kill('SIGTERM');
      } catch {
        // already exited
      }
      if (!waitForExit) emit();
    };

    const timer = setTimeout(() => finish(pendingResult ?? {}), ACP_PROBE_TIMEOUT_MS);
    proc.stderr.resume();

    const send = (id: number, method: string, params?: Record<string, unknown>) => {
      if (settled) return;
      try {
        proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
      } catch {
        finish(pendingResult ?? {});
      }
    };

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed || settled) return;
      if (trimmed.startsWith(AUTH_STDOUT_PREFIX)) {
        finish({ authRequired: true });
        return;
      }
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!('id' in msg) || 'method' in msg) return;

      if (msg.id === 4) {
        finish(pendingResult ?? {});
        return;
      }

      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const err = msg.error as { code?: number; message?: string };
        const errMsg = String(err.message ?? '');
        if (err.code === -32000 || errMsg.includes('No browser is available here')) {
          finish({ authRequired: true });
        } else {
          finish(pendingResult ?? {});
        }
        return;
      }

      if (msg.id === 1) {
        const initResult =
          msg.result && typeof msg.result === 'object'
            ? (msg.result as AcpInitializeResult)
            : undefined;
        acpCapabilities = extractAcpCapabilitiesSummary(initResult);
        send(2, 'authenticate', { methodId: resolveAgyWireAuthMethod(auth.authMethod) });
      } else if (msg.id === 2) {
        if (msg.result && typeof msg.result === 'object') {
          authResult = msg.result as Record<string, unknown>;
        }
        send(3, 'session/new', { cwd, mcpServers: [] });
      } else if (msg.id === 3) {
        const sessionResult =
          msg.result && typeof msg.result === 'object'
            ? (msg.result as AcpSessionNewResult)
            : undefined;
        const discovery = parseAcpModels(sessionResult, authResult);
        pendingResult = { discovery };
        if (sessionResult?.sessionId) {
          probeSessionId = sessionResult.sessionId;
          send(4, 'session/close', { sessionId: sessionResult.sessionId });
          closeTimer = setTimeout(() => finish(pendingResult ?? { discovery }), 1_500);
        } else {
          finish({ discovery });
        }
      }
    });

    proc.on('error', () => finish(pendingResult ?? {}));
    proc.on('exit', () => finish(pendingResult ?? {}));

    send(1, 'initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'graviton', title: 'Graviton', version: SERVER_VERSION },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
    });
  });

  if (probeSessionId) {
    await cleanupProbeConversationArtifacts(profile.acpDirectory, probeSessionId);
  }
  return probeResult;
}

async function resolveAgyBinary(agyBin: string): Promise<string | undefined> {
  const isPathLike = path.isAbsolute(agyBin) || agyBin.includes(path.sep) || agyBin.includes('/');
  if (isPathLike) {
    const resolved = path.resolve(agyBin);
    try {
      await fs.access(resolved, fs.constants.X_OK);
      return resolved;
    } catch {
      return undefined;
    }
  }

  const whichResult = await runProbeCommand('which', [agyBin]);
  if (whichResult.ok) {
    const found = whichResult.stdout.trim().split(/\r?\n/)[0]?.trim();
    if (found) return found;
  }
  return undefined;
}

export type SemverTuple = [number, number, number];

export function parseSemver(version?: string): SemverTuple | undefined {
  if (!version) return undefined;
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) {
    return undefined;
  }
  return [major, minor, patch];
}

export function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export async function probeAgyRuntime(
  config: ServerConfig,
  auth: AgyAuthConfig = PERSONAL_AUTH,
  profileDirOverride?: string,
): Promise<RuntimeStatus> {
  const profile = resolveAgyProfile(getProfileDir(config, profileDirOverride));
  const agyPath = await resolveAgyBinary(config.agyBin);
  const agyInstalled = Boolean(agyPath);

  let agyVersion: string | undefined;
  let acpSupported = false;
  let availableModels: ModelDescriptor[] = [...DEFAULT_MODELS];
  let modelsSource: 'account' | 'fallback' = 'fallback';
  let defaultModelId: string | undefined;
  let defaultEffort: ReasoningEffort | undefined;
  let availableModes: string[] | undefined;
  let accountTier: string | undefined;
  let acpCapabilities: AcpCapabilitiesSummary | undefined;
  let authRequired = false;

  const authConfigIssue = agyAuthConfigIssue(auth) ?? undefined;

  if (agyInstalled && agyPath) {
    // Probe with the same scrubbed environment and private profile as `agy acp`, so ambient
    // Google credentials or the user's own ~/.gemini sign-in never leak into the checks.
    const probeEnv = buildAgySpawnEnv(process.env, profile, auth);
    const [versionRes, acpRes] = await Promise.all([
      runProbeCommand(agyPath, ['--version'], probeEnv),
      runProbeCommand(agyPath, ['acp', '--help'], probeEnv),
    ]);

    if (versionRes.ok) {
      const verLine = stripAnsi(versionRes.stdout || versionRes.stderr)
        .trim()
        .split(/\r?\n/)[0]
        ?.trim();
      if (verLine) agyVersion = verLine;
    }

    acpSupported = acpRes.ok;

    if (auth.authMethod === 'openai-compatible') {
      const openaiModels = buildOpenAiModelDescriptors(auth.openai, { namespaceIds: false });
      if (openaiModels.length > 0) {
        availableModels = openaiModels;
        modelsSource = 'account';
        defaultModelId = openaiModels[0]?.id;
        defaultEffort = openaiModels[0]?.defaultEffort ?? 'medium';
      }
    } else if (acpSupported && !authConfigIssue) {
      const acpProbe = await probeAcpAccount(agyPath, config.defaultCwd, profile, auth, probeEnv);
      if (acpProbe.acpCapabilities) {
        acpCapabilities = acpProbe.acpCapabilities;
      }
      if (acpProbe.authRequired) {
        authRequired = true;
      }
      if (acpProbe.discovery) {
        if (acpProbe.discovery.availableModes?.length) {
          availableModes = acpProbe.discovery.availableModes;
        }
        if (acpProbe.discovery.accountTier) {
          accountTier = acpProbe.discovery.accountTier;
        }
        if (acpProbe.discovery.models.length > 0) {
          availableModels = acpProbe.discovery.models;
          modelsSource = 'account';
          defaultModelId = acpProbe.discovery.defaultModelId;
          defaultEffort = acpProbe.discovery.defaultEffort;
        }
      }
    }

    // Fallback to `agy models` only if ACP did not return account models and auth is not blocked
    if (
      auth.authMethod !== 'openai-compatible' &&
      modelsSource !== 'account' &&
      !authRequired &&
      !authConfigIssue
    ) {
      const modelsRes = await runProbeCommand(agyPath, ['models'], probeEnv);
      if (modelsRes.ok && modelsRes.stdout.trim()) {
        const parsed = parseAgyModelsCliOutput(modelsRes.stdout);
        if (parsed.length > 0) {
          availableModels = parsed;
          modelsSource = 'account';
          defaultModelId = parsed[0]?.id;
          defaultEffort = parsed[0]?.defaultEffort;
        }
      }
    }
  }

  let agyVersionCompatible = true;
  let agyVersionWarning: string | undefined;
  if (agyInstalled) {
    const parsedVersion = parseSemver(agyVersion);
    const min = parseSemver(MIN_AGY_VERSION) as SemverTuple;
    const recommended = parseSemver(RECOMMENDED_AGY_VERSION) as SemverTuple;
    if (parsedVersion) {
      if (compareSemver(parsedVersion, min) < 0) {
        agyVersionCompatible = false;
        agyVersionWarning = `Antigravity CLI ${MIN_AGY_VERSION} or newer is required (${RECOMMENDED_AGY_VERSION}+ recommended). Run 'agy update' to upgrade.`;
      } else if (compareSemver(parsedVersion, recommended) < 0) {
        agyVersionWarning = `Antigravity CLI ${RECOMMENDED_AGY_VERSION}+ is recommended. Run 'agy update' to upgrade.`;
      }
    }
  }

  let authHint: string | undefined;
  if (!agyInstalled) {
    authHint = `Antigravity CLI ('${config.agyBin}') was not found on PATH. Install agy (>= ${MIN_AGY_VERSION}) or pass --agy-bin <path> to its location.`;
  } else if (authConfigIssue) {
    authHint = authConfigIssue;
  } else if (authRequired) {
    authHint =
      auth.authMethod === 'oauth-business'
        ? 'Sign in to Gemini Enterprise from a terminal on this server (see Settings → System and updates).'
        : 'Sign in with your Google account in Settings → Account to load your available models.';
  }

  const taggedModels =
    auth.authMethod === 'openai-compatible'
      ? availableModels
      : availableModels.map((m) => (m.provider ? m : { ...m, provider: 'antigravity' as const }));

  return {
    agyInstalled,
    agyPath,
    agyVersion,
    agyVersionCompatible,
    agyVersionWarning,
    acpSupported,
    authMethod: auth.authMethod,
    ...(auth.gcpProject ? { gcpProject: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { gcpLocation: auth.gcpLocation } : {}),
    ...(auth.openai &&
    (auth.openai.baseUrl ||
      auth.openai.model ||
      auth.openai.apiKey ||
      (auth.openai.modelCatalog && auth.openai.modelCatalog.length > 0) ||
      auth.openai.systemPrompt ||
      auth.authMethod === 'openai-compatible')
      ? { openaiProvider: toPublicOpenAiConfig(auth.openai) }
      : {}),
    authConfigIssue,
    profilePath: profile.geminiHome,
    settingsPath: profile.settingsPath,
    mcpConfigPath: profile.mcpConfigPath,
    minAgyVersion: MIN_AGY_VERSION,
    recommendedAgyVersion: RECOMMENDED_AGY_VERSION,
    authRequired,
    authHint,
    availableModels: taggedModels,
    modelsSource,
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(availableModes ? { availableModes } : {}),
    ...(accountTier ? { accountTier } : {}),
    ...(acpCapabilities ? { acpCapabilities } : {}),
    serverPort: config.port,
    hostname: os.hostname(),
    platform: `${os.platform()} ${os.arch()}`,
  };
}
