/**
 * Everything Graviton needs to run `agy acp` in its own, isolated profile:
 * environment scrubbing, spawn arguments, settings.json, user skill/rule links and
 * validation of the Google sign-in link printed by `agy acp --login`.
 *
 * Modeled on t3code's official Antigravity integration (antigravityAuthSupport.ts).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AntigravityAuthMethod } from '@graviton/shared';
import {
  validateOpenAiProviderConfig,
  type OpenAiProviderConfig,
} from './openai-bridge.js';

export const MIN_AGY_VERSION = '1.5.1';
export const RECOMMENDED_AGY_VERSION = '1.5.25';

export const AUTH_STDOUT_PREFIX = 'Open the following link to authenticate the ACP server: ';

const MAX_AUTHORIZATION_URL_LENGTH = 16_384;

/**
 * Ambient variables that would override or leak into the configured sign-in method.
 * Compared case-insensitively because Windows treats environment keys that way.
 */
const REMOVED_ENV_KEYS: ReadonlySet<string> = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GEMINI_API_BASE_URL',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_CLOUD_QUOTA_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'AGY_ACP_CCPA_PROJECT',
  'AGY_ACP_ENABLE_OAUTH',
  'GEMINI_HOME',
  'AGY_ACP_FORCE_FILE_STORAGE',
  'AGY_CLI_DISABLE_AUTO_UPDATE',
  'BROWSER',
  'PYTHONUNBUFFERED',
  'ELECTRON_RUN_AS_NODE',
  'CHROME_CRASHPAD_PIPE_NAME',
  'GRAVITON_PASSWORD',
  'GRAVITON_PASSWORD_FILE',
]);

export interface AgyAuthConfig {
  authMethod: AntigravityAuthMethod;
  apiKey: string;
  gcpProject: string;
  gcpLocation: string;
  /** OpenAI-compatible provider config used when `authMethod === 'openai-compatible'`. */
  openai?: OpenAiProviderConfig;
  /** Localhost Gemini→OpenAI bridge connection details (ephemeral per-server token). */
  bridge?: {
    baseUrl: string;
    token: string;
  };
}

export const PERSONAL_AUTH: AgyAuthConfig = {
  authMethod: 'oauth-personal',
  apiKey: '',
  gcpProject: '',
  gcpLocation: '',
};

export const VALID_AUTH_METHODS: ReadonlySet<AntigravityAuthMethod> = new Set([
  'oauth-personal',
  'oauth-business',
  'gemini-api-key',
  'agent-platform',
  'openai-compatible',
]);

/** Maps Graviton's auth method to the wire `auth.type` / ACP `methodId` that `agy` understands. */
export function resolveAgyWireAuthMethod(
  method: AntigravityAuthMethod,
): Exclude<AntigravityAuthMethod, 'openai-compatible'> {
  return method === 'openai-compatible' ? 'gemini-api-key' : method;
}

export function authUsesBrowser(method: AntigravityAuthMethod): boolean {
  return method === 'oauth-personal' || method === 'oauth-business';
}

/** Returns a human-readable reason the configured method cannot start yet, or null. */
export function agyAuthConfigIssue(auth: AgyAuthConfig): string | null {
  switch (auth.authMethod) {
    case 'oauth-personal':
      return null;
    case 'oauth-business':
      return auth.gcpProject && auth.gcpLocation
        ? null
        : 'Gemini Enterprise needs a GCP project and location in Settings → Account.';
    case 'gemini-api-key':
      return auth.apiKey ? null : 'Enter a Gemini API key in Settings → Account.';
    case 'agent-platform':
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : 'Agent Platform needs an API key, or a GCP project and location, in Settings → Account.';
    case 'openai-compatible':
      return validateOpenAiProviderConfig(auth.openai);
  }
}

export interface AgyProfile {
  /** Value for `--gemini-dir` and `GEMINI_HOME`. */
  geminiHome: string;
  /** `<geminiHome>/antigravity-acp`, the app data dir agy joins beneath gemini-dir. */
  acpDirectory: string;
  settingsPath: string;
  /** `<geminiHome>/config/mcp_config.json`, where agy reads profile MCP servers. */
  mcpConfigPath: string;
  caBundlePath?: string;
}

/** Name passed to `--app-data-dir`; agy joins it beneath `--gemini-dir`. */
export const APP_DATA_DIR_NAME = 'antigravity-acp';

export function resolveAgyProfile(profileDir: string, baseEnv: NodeJS.ProcessEnv = process.env): AgyProfile {
  const geminiHome = path.resolve(profileDir);
  const acpDirectory = path.join(geminiHome, APP_DATA_DIR_NAME);
  let caBundlePath: string | undefined;
  if (process.platform === 'linux') {
    // Bundled Python may look for certificates at paths absent on this distribution.
    for (const candidate of [
      baseEnv.NIX_SSL_CERT_FILE,
      '/etc/ssl/certs/ca-bundle.crt',
      '/etc/ssl/certs/ca-certificates.crt',
      '/etc/pki/tls/certs/ca-bundle.crt',
      '/etc/ssl/cert.pem',
    ]) {
      if (candidate && path.isAbsolute(candidate) && existsSync(candidate)) {
        caBundlePath = candidate;
        break;
      }
    }
  }
  return {
    geminiHome,
    acpDirectory,
    settingsPath: path.join(acpDirectory, 'settings.json'),
    mcpConfigPath: path.join(geminiHome, 'config', 'mcp_config.json'),
    ...(caBundlePath ? { caBundlePath } : {}),
  };
}

/** Arguments after the executable for a conversational `agy acp` process. */
export function buildAcpArgs(profile: AgyProfile): string[] {
  return ['acp', '--gemini-dir', profile.geminiHome, '--app-data-dir', APP_DATA_DIR_NAME];
}

/**
 * Scrub the ambient environment, then add back only what the configured sign-in needs.
 * GCP project/location go in settings.json instead, because GOOGLE_API_KEY would take precedence.
 */
export function buildAgySpawnEnv(
  baseEnv: NodeJS.ProcessEnv,
  profile: AgyProfile,
  auth: AgyAuthConfig,
  bridgeBaseUrlOverride?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!REMOVED_ENV_KEYS.has(key.toUpperCase())) env[key] = value;
  }

  if (auth.authMethod === 'gemini-api-key' && auth.apiKey) {
    env.GEMINI_API_KEY = auth.apiKey;
  } else if (auth.authMethod === 'agent-platform' && auth.apiKey) {
    env.GOOGLE_API_KEY = auth.apiKey;
  } else if (auth.authMethod === 'openai-compatible' && auth.bridge) {
    // Route agy's Gemini API client to Graviton's localhost Gemini→OpenAI bridge.
    // The real upstream API key never enters agy's environment.
    env.GEMINI_API_KEY = auth.bridge.token;
    env.GOOGLE_GEMINI_BASE_URL = bridgeBaseUrlOverride || auth.bridge.baseUrl;
  }

  if (
    profile.caBundlePath &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
  ) {
    env.SSL_CERT_FILE = profile.caBundlePath;
  }

  // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
  // entry for every profile, unless it believes it runs over SSH (note: on macOS, agy 1.5.16+
  // prefers Keychain even over SSH unless per-profile file storage is forced). Sign-in then uses `--login`.
  if (auth.authMethod === 'oauth-personal') {
    env.SSH_CONNECTION = baseEnv.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0';
  }

  env.GEMINI_HOME = profile.geminiHome;
  env.AGY_ACP_FORCE_FILE_STORAGE = '1';
  // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
  env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  env.PYTHONUNBUFFERED = '1';
  // Keep agy's Go heap overhead near 1.5x live objects instead of 2x unless explicitly configured.
  if (baseEnv.GOGC === undefined) {
    env.GOGC = '50';
  }
  return env;
}

/** Keys of the profile settings.json that Graviton owns and rewrites on every launch. */
export const MANAGED_SETTINGS_KEYS = ['auth', 'gcp'] as const;

/**
 * `auth.type` names the selected method so a native logout clears only that method's
 * credentials instead of every stored token. Never holds a credential.
 */
export function buildProfileSettings(auth: AgyAuthConfig): Record<string, unknown> {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return {
    auth: { type: resolveAgyWireAuthMethod(auth.authMethod) },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  };
}

export async function readProfileSettingsFile(settingsPath: string): Promise<Record<string, unknown>> {
  try {
    const raw = (await fs.readFile(settingsPath, 'utf8')).replace(/^\uFEFF/, '');
    if (!raw.trim()) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable file
  }
  return {};
}

export function extractMcpServersMap(
  raw: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> {
  if (!raw) return {};
  const mcp = raw.mcpServers;
  if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, cfg] of Object.entries(mcp as Record<string, unknown>)) {
    if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
      out[name] = cfg as Record<string, unknown>;
    }
  }
  return out;
}

export async function readProfileMcpConfigFile(mcpConfigPath: string): Promise<Record<string, unknown>> {
  return readProfileSettingsFile(mcpConfigPath);
}

export async function readProfileMcpServers(
  mcpConfigPath: string,
): Promise<Record<string, Record<string, unknown>>> {
  return extractMcpServersMap(await readProfileMcpConfigFile(mcpConfigPath));
}

/** Per-path async mutex map preventing parallel launches from racing on settings.json or symlinks. */
const profileLocks = new Map<string, Promise<unknown>>();

async function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const normalized = path.resolve(key);
  const prev = profileLocks.get(normalized) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate,
  );
  profileLocks.set(normalized, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (profileLocks.get(normalized) === tail) {
      profileLocks.delete(normalized);
    }
  }
}

/** User edits (permissions, MCP servers, ...) are kept; only the managed keys are replaced. */
export async function writeProfileSettings(
  settingsPath: string,
  auth: AgyAuthConfig,
  extra?: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return withPathLock(settingsPath, async () => {
    const existing = extra ?? (await readProfileSettingsFile(settingsPath));
    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(existing)) {
      if (!(MANAGED_SETTINGS_KEYS as readonly string[]).includes(key)) next[key] = value;
    }
    Object.assign(next, buildProfileSettings(auth));
    await fs.mkdir(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${settingsPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await fs.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.rename(tmpPath, settingsPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return next;
  });
}

/** Atomically writes the profile's `config/mcp_config.json` (`mcpServers` map) with 0600 permissions. */
export async function writeProfileMcpServers(
  mcpConfigPath: string,
  mcpServers: Record<string, unknown>,
): Promise<Record<string, Record<string, unknown>>> {
  return withPathLock(mcpConfigPath, async () => {
    const existing = await readProfileMcpConfigFile(mcpConfigPath);
    const normalized = extractMcpServersMap({ mcpServers });
    const next: Record<string, unknown> = {
      ...existing,
      mcpServers: normalized,
    };
    await fs.mkdir(path.dirname(mcpConfigPath), { recursive: true, mode: 0o700 });
    const tmpPath = `${mcpConfigPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await fs.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await fs.rename(tmpPath, mcpConfigPath);
    } catch (err) {
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
    return normalized;
  });
}

/** Mirrors `<source>/config/mcp_config.json` into `<target>/config/mcp_config.json`. */
export async function mirrorProfileMcpConfig(
  sourceMcpConfigPath: string,
  targetMcpConfigPath: string,
  options?: { onlyIfNonEmpty?: boolean },
): Promise<void> {
  if (path.resolve(sourceMcpConfigPath) === path.resolve(targetMcpConfigPath)) return;
  const sourceServers = await readProfileMcpServers(sourceMcpConfigPath);
  const hasSourceEntries = Object.keys(sourceServers).length > 0;
  if (options?.onlyIfNonEmpty && !hasSourceEntries) return;
  if (!hasSourceEntries && !(await pathExists(targetMcpConfigPath))) return;
  await writeProfileMcpServers(targetMcpConfigPath, sourceServers);
}

const USER_CONFIG_DIRS = [
  ['config', 'skills'],
  ['antigravity-cli', 'skills'],
] as const;
const USER_CONFIG_FILES = [['AGENTS.md'], ['GEMINI.md'], ['config', 'skills.json']] as const;

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

async function readLinkOrUndefined(p: string): Promise<string | undefined> {
  try {
    return path.resolve(path.dirname(p), await fs.readlink(p));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function linkOne(link: string, target: string, type: 'dir' | 'file' | 'junction'): Promise<void> {
  // The harness creates these folders itself, and mkdir fails on a dangling link.
  if (!(await pathExists(target))) {
    try {
      await fs.lstat(link).then(async (st) => {
        if (st.isSymbolicLink()) await fs.rm(link);
      });
    } catch {
      // nothing to clean up
    }
    return;
  }
  let existing: string | undefined;
  try {
    existing = await readLinkOrUndefined(link);
  } catch {
    // Not a symlink. An empty folder is the harness's placeholder from a launch without the
    // link; rmdir refuses a non-empty folder, so content added meanwhile is never deleted.
    await fs.rmdir(link);
    existing = undefined;
  }
  if (existing === path.resolve(target)) return;
  if (existing !== undefined) await fs.rm(link);
  await fs.mkdir(path.dirname(link), { recursive: true, mode: 0o700 });
  await fs.symlink(target, link, type);
}

/**
 * The private GEMINI_HOME isolates credentials, hooks and MCP servers. Link the user's global
 * skills and rules from the real ~/.gemini so they keep working. Best effort.
 */
export async function linkUserConfig(input: {
  profileDir: string;
  userHome: string;
  warn?: (message: string, error: unknown) => void;
}): Promise<void> {
  const warn =
    input.warn ??
    ((message: string, error: unknown) => {
      console.warn(`[Graviton] ${message}`, error instanceof Error ? error.message : error);
    });
  const userGemini = path.join(input.userHome, '.gemini');
  const windows = process.platform === 'win32';
  const entries: Array<[string, string, 'dir' | 'file' | 'junction']> = [
    ...USER_CONFIG_DIRS.map(
      (segs) =>
        [
          path.join(input.profileDir, ...segs),
          path.join(userGemini, ...segs),
          windows ? 'junction' : 'dir',
        ] as [string, string, 'dir' | 'junction'],
    ),
    // File symlinks need elevation on Windows, so they are skipped there.
    ...(windows
      ? []
      : USER_CONFIG_FILES.map(
          (segs) =>
            [path.join(input.profileDir, ...segs), path.join(userGemini, ...segs), 'file'] as [
              string,
              string,
              'file',
            ],
        )),
  ];
  for (const [link, target, type] of entries) {
    try {
      await linkOne(link, target, type);
    } catch (err) {
      warn(`Antigravity user configuration is not linked into the profile (${link} -> ${target}).`, err);
    }
  }
}

export function resolveUserHome(baseEnv: NodeJS.ProcessEnv = process.env): string {
  if (process.platform === 'win32') {
    if (baseEnv.USERPROFILE) return baseEnv.USERPROFILE;
    if (baseEnv.HOMEDRIVE && baseEnv.HOMEPATH) return `${baseEnv.HOMEDRIVE}${baseEnv.HOMEPATH}`;
  }
  return baseEnv.HOME || os.homedir();
}

/** Create the profile directories, write settings.json and link the user's skills/rules. */
export async function prepareAgyProfile(input: {
  profile: AgyProfile;
  auth: AgyAuthConfig;
  userHome?: string;
  warn?: (message: string, error: unknown) => void;
}): Promise<void> {
  return withPathLock(input.profile.geminiHome, async () => {
    for (const dir of [input.profile.geminiHome, input.profile.acpDirectory]) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') await fs.chmod(dir, 0o700).catch(() => undefined);
    }
    await writeProfileSettings(input.profile.settingsPath, input.auth);
    await linkUserConfig({
      profileDir: input.profile.geminiHome,
      userHome: input.userHome ?? resolveUserHome(),
      warn: input.warn,
    });
  });
}

// ---------------------------------------------------------------------------
// Google sign-in link handling (`agy acp --login`)
// ---------------------------------------------------------------------------

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const CODE_REDIRECT_URI = 'https://antigravity.google/oauth-callback';

export interface AuthorizationUrl {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
}

export function parseAuthorizationUrl(
  authorizationUrl: string,
  kind: 'loopback' | 'code' = 'loopback',
): AuthorizationUrl | undefined {
  if (authorizationUrl.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/.test(authorizationUrl)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(authorizationUrl);
  } catch {
    return undefined;
  }
  const state = url.searchParams.get('state');
  const redirectUri = url.searchParams.get('redirect_uri');
  if (
    url.origin !== 'https://accounts.google.com' ||
    url.pathname !== (kind === 'loopback' ? '/o/oauth2/v2/auth' : '/o/oauth2/auth') ||
    url.username !== '' ||
    url.password !== '' ||
    url.hash !== '' ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.getAll('redirect_uri').length !== 1 ||
    url.searchParams.getAll('response_type').length !== 1 ||
    url.searchParams.get('response_type') !== 'code' ||
    state === null ||
    state.length === 0 ||
    state.length > 512 ||
    /\s/.test(state) ||
    redirectUri === null ||
    (kind === 'loopback'
      ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
      : redirectUri !== CODE_REDIRECT_URI)
  ) {
    return undefined;
  }
  if (kind === 'code') return { authorizationUrl, redirectUri, state };
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    return undefined;
  }
  if (Number(redirect.port) < 1024) return undefined;
  return { authorizationUrl, redirectUri, state };
}

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function agyLoginResponse(pending: AuthorizationUrl, response: string): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > MAX_AUTHORIZATION_URL_LENGTH || /\s/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== '' ||
    url.password !== '' ||
    url.searchParams.getAll('state').length !== 1 ||
    url.searchParams.get('state') !== pending.state ||
    url.searchParams.getAll('code').length !== 1 ||
    !url.searchParams.get('code')
  ) {
    return undefined;
  }
  return value;
}
