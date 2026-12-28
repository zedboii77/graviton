import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { WebSocketServer, WebSocket } from 'ws';
import {
  findModelDescriptor,
  isClaudeModelId,
  isOpenAiModelId,
  sanitizeAutoCompactionSettings,
  type AntigravityAuthMethod,
  type AntigravityCliSettings,
  type AutoCompactionSettings,
  type ClaudeSignInMethod,
  type ClientEvent,
  type ElicitationAnswerPayload,
  type ExecutionMode,
  type ImageAttachment,
  type ModelDescriptor,
  type OpenAiModelConfig,
  type OpenAiSystemPromptConfig,
  type OpenAiWebSearchProvider,
  type QuoteContext,
  type ReasoningEffort,
  type RuntimeStatus,
  type SecretAnswerPayload,
  type ServerEvent,
  type Session,
  type SshHostInput,
  type SubagentBridgeConfig,
  type SubagentWorkspaceMode,
  type SwarmActionResult,
  type SwarmChannelSummary,
  type SwarmSnapshot,
  type SwarmSource,
  type SwarmWorker,
  type SwarmWorkerDetail,
  type TelemetrySettings,
  type UpdateSettings,
} from '@graviton/shared';
import {
  getAgySettingsPath,
  loadServerConfig,
  probeAgyRuntime,
  readAgySettings,
  writeAgySettings,
  type ServerConfig,
} from './config.js';
import { ClaudeDriver } from './drivers/claude-driver.js';
import { createRoutingDriver } from './drivers/routing-driver.js';
import {
  ClaudeProviderService,
  loadClaudeSdk,
  sanitizeClaudeSecrets,
  sanitizeClaudeSettings,
  type ClaudeAccountSecrets,
  type PersistedClaudeSettings,
} from './services/claude-provider.js';
import { ClaudeProviderError } from './services/claude-signin.js';
import { SERVER_VERSION } from './version.js';
import { AcpCliDriver, runAcpLogout } from './drivers/acp-driver.js';
import type { CliDriver } from './drivers/types.js';
import {
  VALID_AUTH_METHODS,
  mirrorProfileMcpConfig,
  prepareAgyProfile,
  resolveAgyProfile,
  type AgyAuthConfig,
} from './services/agy-profile.js';
import { GoogleSignInError, GoogleSignInService } from './services/google-signin.js';
import { getSearchMcpServerSpec, getSearchToolGuidance } from './services/ripgrep-service.js';
import {
  applyObservedContextWindows,
  canonicalModelContextKey,
} from './services/model-catalog.js';
import {
  OpenAiGeminiBridge,
  buildOpenAiModelDescriptors,
  fetchOpenAiModelCatalog,
  getOpenAiModelContextWindow,
  isOpenAiProviderEnabled,
  mergeFetchedOpenAiModels,
  isSameServer,
  normalizeOpenAiBaseUrl,
  normalizeOpenAiModelCatalog,
  sanitizeOpenAiModelCatalog,
  sanitizeOpenAiSystemPromptConfig,
  toPublicOpenAiConfig,
  type OpenAiProviderConfig,
} from './services/openai-bridge.js';
import {
  VALID_WEB_SEARCH_PROVIDERS,
  normalizeWebSearchBaseUrl,
  normalizeWebSearchProvider,
} from './services/web-search.js';
import { ProfileRegistry, ProfileRegistryError } from './services/profile-registry.js';
import { QuotaService } from './services/quota-service.js';
import { SystemMetricsService } from './services/system-metrics.js';
import {
  TelemetryService,
  generateInstallId,
  isValidInstallId,
} from './services/telemetry-service.js';
import { UpdateService } from './services/update-service.js';
import { WorkspaceService } from './services/workspace-service.js';
import { TerminalService } from './services/terminal-service.js';
import { SessionManager, toCompactSession } from './services/session-manager.js';
import { NoteConflictError, NotesService } from './services/notes-service.js';
import { discoverMcpServers, discoverSkills } from './services/extensions-service.js';
import { FileService } from './services/file-service.js';
import { handleFileRoutes } from './file-routes.js';
import {
  WebUiAuthService,
  isLoopbackHost,
  isSameOriginRequest,
  parseRequestUrl,
} from './services/auth-service.js';
import {
  SecretMcpBridge,
  SecretService,
  SecretServiceError,
} from './services/secret-service.js';
import {
  SshHostError,
  SshHostService,
  SshMcpBridge,
} from './services/ssh-host-service.js';
import {
  SubagentBridgeError,
  SubagentBridgeService,
  SubagentMcpBridge,
  isSubagentSlotId,
  sanitizeSubagentBridgeConfig,
  validateSubagentBridgeConfig,
} from './services/subagent-bridge.js';
import { NativeSwarmService } from './services/native-swarm-service.js';
import { BuiltInMcpHttpServer } from './services/builtin-mcp-http.js';

const gzipAsync = promisify(gzip);
const GZIP_MIN_BYTES = 2048;
const GZIP_STATIC_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.svg']);
const STATIC_CACHE_MAX_ENTRIES = 32;
const STATIC_CACHE_MAX_BYTES = 6 * 1024 * 1024;
const STATIC_CACHE_MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024;
const WS_DROP_EPHEMERAL_BUFFERED_BYTES = 1 * 1024 * 1024;
const WS_TERMINATE_BUFFERED_BYTES = 32 * 1024 * 1024;
const TERMINAL_BATCH_MS = 24;

interface StaticAssetCacheEntry {
  mtimeMs: number;
  size: number;
  etag: string;
  /** Stored only when `gzip` is absent; gzip-cached entries read from disk on rare non-gzip requests. */
  content?: Buffer;
  gzip?: Buffer;
  bytes: number;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function acceptsGzip(req: IncomingMessage): boolean {
  const enc = req.headers['accept-encoding'];
  if (!enc) return false;
  const raw = Array.isArray(enc) ? enc.join(',') : enc;
  return /\bgzip\b/i.test(raw);
}

const DEFAULT_MAX_JSON_BYTES = 10 * 1024 * 1024;
const PROMPT_MAX_JSON_BYTES = 25 * 1024 * 1024;
const LOGIN_MAX_JSON_BYTES = 4 * 1024;

function formatBodyTooLargeError(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    return `Request body too large (max ${mb} MB). Try attaching smaller or fewer images.`;
  }
  return 'Request body too large';
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

async function readJsonBody<T>(
  req: IncomingMessage,
  options: { maxBytes?: number } = {},
): Promise<T> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BYTES;
  const contentType = req.headers['content-type'];
  if (contentType && !/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    throw new HttpError(413, formatBodyTooLargeError(maxBytes));
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, formatBodyTooLargeError(maxBytes));
    }
    chunks.push(buf);
  }
  const raw = (chunks.length === 1 ? chunks[0]!.toString('utf8') : Buffer.concat(chunks, total).toString('utf8')).trim();
  if (!raw) return {} as T;
  if (!contentType) {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new HttpError(400, 'Invalid JSON body');
  }
}

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const target = etag.replace(/^W\//, '').trim();
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (token === '*') return true;
    if (token === etag || token.replace(/^W\//, '') === target) return true;
  }
  return false;
}

async function sendJsonResponse(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  const json = JSON.stringify(payload) ?? 'null';
  const body = Buffer.from(json, 'utf8');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...(extraHeaders ?? {}),
  };
  // When rejecting before the request body finishes (e.g. HTTP 413), close the keep-alive
  // connection cleanly so reverse proxies and browsers receive the error immediately.
  if (status === 413 || (status >= 400 && !req.complete)) {
    headers['Connection'] = 'close';
    res.shouldKeepAlive = false;
  }
  if (body.length > GZIP_MIN_BYTES) {
    if (!headers['Vary']) {
      headers['Vary'] = 'Accept-Encoding';
    } else if (!/\baccept-encoding\b/i.test(headers['Vary'])) {
      headers['Vary'] = `${headers['Vary']}, Accept-Encoding`;
    }
    if (acceptsGzip(req)) {
      try {
        const gz = await gzipAsync(body);
        if (!res.writableEnded) {
          headers['Content-Encoding'] = 'gzip';
          headers['Content-Length'] = String(gz.length);
          res.writeHead(status, headers);
          res.end(gz);
        }
        return;
      } catch {
        // Fall back to uncompressed JSON
      }
    }
  }
  if (!res.writableEnded) {
    headers['Content-Length'] = String(body.length);
    res.writeHead(status, headers);
    res.end(body);
  }
}

export interface GravitonServer {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  host: string;
  secretBridge: SecretMcpBridge;
  sshHostService: SshHostService;
  sshBridge: SshMcpBridge;
  subagentBridge: SubagentMcpBridge;
  subagentService: SubagentBridgeService;
  builtinMcpHttp: BuiltInMcpHttpServer;
  nativeSwarmService: NativeSwarmService;
  close: () => Promise<void>;
}

const GCP_PROJECT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,127}$/;
const GCP_LOCATION_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;

interface PersistedOpenAiSettings {
  enabled?: boolean;
  name?: string;
  baseUrl?: string;
  model?: string;
  models?: string[];
  modelCatalog?: OpenAiModelConfig[];
  autoFetchModels?: boolean;
  lastFetchedAt?: number;
  fastModel?: string;
  extraHeaders?: Record<string, string>;
  maxTokens?: number;
  sendReasoningEffort?: boolean;
  systemPrompt?: OpenAiSystemPromptConfig;
  webSearch?: {
    provider?: OpenAiWebSearchProvider;
    baseUrl?: string;
  };
}

interface PersistedRuntimeSettings {
  authMethod?: AntigravityAuthMethod;
  gcpProject?: string;
  gcpLocation?: string;
  openaiProvider?: PersistedOpenAiSettings;
  subagentBridge?: SubagentBridgeConfig;
  claudeProvider?: PersistedClaudeSettings;
  /** Persisted Graviton auto-compaction preferences. */
  autoCompaction?: Partial<AutoCompactionSettings>;
  /** Live ACP-observed model context windows keyed by scope (`<authMethod>:<profileId>`) then canonical model ID. */
  observedContextWindows?: Record<string, Record<string, number>>;
  /** Persisted auto-update preferences for Antigravity CLI and Graviton. */
  updates?: Partial<UpdateSettings>;
  /** Anonymous opt-out telemetry preference and per-install UUID. */
  telemetry?: {
    enabled?: boolean;
    installId?: string;
  };
}

const SAFE_HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

function sanitizeObservedContextWindows(
  raw: unknown,
): Record<string, Record<string, number>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, Record<string, number>> = {};
  for (const [scopeKey, modelsRaw] of Object.entries(raw as Record<string, unknown>)) {
    const scope = scopeKey.trim();
    if (!scope || scope.length > 128) continue;
    if (!modelsRaw || typeof modelsRaw !== 'object' || Array.isArray(modelsRaw)) continue;
    const perModel: Record<string, number> = {};
    for (const [modelKey, sizeRaw] of Object.entries(modelsRaw as Record<string, unknown>)) {
      const model = canonicalModelContextKey(modelKey);
      if (!model || model.length > 200) continue;
      if (typeof sizeRaw === 'number' && Number.isFinite(sizeRaw) && sizeRaw > 0 && sizeRaw <= 100_000_000) {
        perModel[model] = Math.round(sizeRaw);
      }
    }
    if (Object.keys(perModel).length > 0) {
      out[scope] = perModel;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeExtraHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!SAFE_HEADER_NAME_RE.test(key)) continue;
    if (key.toLowerCase() === 'authorization' || key.toLowerCase() === 'x-goog-api-key') continue;
    if (typeof v === 'string' && v.trim() && !/[\r\n]/.test(v)) {
      out[key] = v.trim().slice(0, 512);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeModelList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (clean && clean.length <= 200 && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

async function loadRuntimeSettings(dataDir: string): Promise<PersistedRuntimeSettings> {
  try {
    const parsed = JSON.parse(await readFile(path.join(dataDir, 'runtime.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    const out: PersistedRuntimeSettings = {};
    out.claudeProvider = sanitizeClaudeSettings(parsed.claudeProvider);
    if (typeof parsed.authMethod === 'string' && VALID_AUTH_METHODS.has(parsed.authMethod as AntigravityAuthMethod)) {
      out.authMethod = parsed.authMethod as AntigravityAuthMethod;
    }
    if (typeof parsed.gcpProject === 'string' && GCP_PROJECT_PATTERN.test(parsed.gcpProject)) {
      out.gcpProject = parsed.gcpProject;
    }
    if (typeof parsed.gcpLocation === 'string' && GCP_LOCATION_PATTERN.test(parsed.gcpLocation)) {
      out.gcpLocation = parsed.gcpLocation;
    }
    if (parsed.openaiProvider && typeof parsed.openaiProvider === 'object' && !Array.isArray(parsed.openaiProvider)) {
      const o = parsed.openaiProvider as Record<string, unknown>;
      const oa: PersistedOpenAiSettings = {};
      if (typeof o.enabled === 'boolean') {
        oa.enabled = o.enabled;
      }
      if (typeof o.name === 'string' && o.name.trim()) {
        oa.name = o.name.trim().slice(0, 64);
      }
      if (typeof o.baseUrl === 'string' && o.baseUrl.trim()) {
        try {
          oa.baseUrl = normalizeOpenAiBaseUrl(o.baseUrl);
        } catch {
          // ignore invalid saved URL
        }
      }
      if (typeof o.model === 'string' && o.model.trim()) {
        oa.model = o.model.trim().slice(0, 200);
      }
      const models = sanitizeModelList(o.models);
      if (models.length > 0) oa.models = models;
      const catalog = sanitizeOpenAiModelCatalog(o.modelCatalog);
      if (catalog.length > 0) oa.modelCatalog = catalog;
      if (typeof o.autoFetchModels === 'boolean') {
        oa.autoFetchModels = o.autoFetchModels;
      }
      if (typeof o.lastFetchedAt === 'number' && Number.isFinite(o.lastFetchedAt) && o.lastFetchedAt > 0) {
        oa.lastFetchedAt = Math.round(o.lastFetchedAt);
      }
      if (typeof o.fastModel === 'string' && o.fastModel.trim()) {
        oa.fastModel = o.fastModel.trim().slice(0, 200);
      }
      const headers = sanitizeExtraHeaders(o.extraHeaders);
      if (headers) oa.extraHeaders = headers;
      if (typeof o.maxTokens === 'number' && Number.isInteger(o.maxTokens) && o.maxTokens > 0) {
        oa.maxTokens = o.maxTokens;
      }
      if (o.sendReasoningEffort === true) {
        oa.sendReasoningEffort = true;
      }
      const sysPrompt = sanitizeOpenAiSystemPromptConfig(o.systemPrompt);
      if (sysPrompt) {
        oa.systemPrompt = sysPrompt;
      }
      if (o.webSearch && typeof o.webSearch === 'object' && !Array.isArray(o.webSearch)) {
        const ws = o.webSearch as Record<string, unknown>;
        const cleanWs: NonNullable<PersistedOpenAiSettings['webSearch']> = {};
        if (typeof ws.provider === 'string' && VALID_WEB_SEARCH_PROVIDERS.has(ws.provider.trim().toLowerCase() as OpenAiWebSearchProvider)) {
          cleanWs.provider = normalizeWebSearchProvider(ws.provider);
        }
        if (typeof ws.baseUrl === 'string' && ws.baseUrl.trim()) {
          try {
            cleanWs.baseUrl = normalizeWebSearchBaseUrl(ws.baseUrl);
          } catch {
            // ignore invalid saved web search URL
          }
        }
        if (Object.keys(cleanWs).length > 0) oa.webSearch = cleanWs;
      }
      if (Object.keys(oa).length > 0) out.openaiProvider = oa;
    }
    const observed = sanitizeObservedContextWindows(parsed.observedContextWindows);
    if (observed) out.observedContextWindows = observed;
    if (parsed.subagentBridge && typeof parsed.subagentBridge === 'object' && !Array.isArray(parsed.subagentBridge)) {
      out.subagentBridge = sanitizeSubagentBridgeConfig(parsed.subagentBridge);
    }
    if (parsed.autoCompaction && typeof parsed.autoCompaction === 'object' && !Array.isArray(parsed.autoCompaction)) {
      out.autoCompaction = sanitizeAutoCompactionSettings(parsed.autoCompaction);
    }
    if (parsed.updates && typeof parsed.updates === 'object' && !Array.isArray(parsed.updates)) {
      const u = parsed.updates as Record<string, unknown>;
      const cleanUpdates: Partial<UpdateSettings> = {};
      if (typeof u.autoUpdateAgy === 'boolean') cleanUpdates.autoUpdateAgy = u.autoUpdateAgy;
      if (typeof u.autoUpdateGraviton === 'boolean') cleanUpdates.autoUpdateGraviton = u.autoUpdateGraviton;
      if (Object.keys(cleanUpdates).length > 0) out.updates = cleanUpdates;
    }
    if (parsed.telemetry && typeof parsed.telemetry === 'object' && !Array.isArray(parsed.telemetry)) {
      const t = parsed.telemetry as Record<string, unknown>;
      const cleanTelemetry: NonNullable<PersistedRuntimeSettings['telemetry']> = {};
      if (typeof t.enabled === 'boolean') cleanTelemetry.enabled = t.enabled;
      if (isValidInstallId(t.installId)) cleanTelemetry.installId = t.installId.trim();
      if (Object.keys(cleanTelemetry).length > 0) out.telemetry = cleanTelemetry;
    }
    return out;
  } catch {
    return {};
  }
}

/** Scope in `observedContextWindows` for models served by the Claude CLI. */
const CLAUDE_WINDOW_SCOPE = 'claude';

function applyClaudeContextWindows(
  models: ModelDescriptor[],
  observed: Record<string, number> | undefined,
): ModelDescriptor[] {
  return models.map((m) => {
    const size = observed?.[m.id];
    return size ? { ...m, contextWindow: size, contextWindowSource: 'observed' as const } : m;
  });
}

const PROVIDER_CREDENTIALS_FILENAME = 'provider-credentials.json';

interface PersistedProviderCredentials {
  openaiApiKey?: string;
  webSearchApiKey?: string;
  /** Environment variables of each Claude account. */
  claudeEnv?: ClaudeAccountSecrets;
}

async function loadProviderCredentials(dataDir: string): Promise<PersistedProviderCredentials> {
  try {
    const raw = await readFile(path.join(dataDir, PROVIDER_CREDENTIALS_FILENAME), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: PersistedProviderCredentials = {};
    if (typeof parsed.openaiApiKey === 'string' && parsed.openaiApiKey.trim()) {
      out.openaiApiKey = parsed.openaiApiKey.trim();
    }
    if (typeof parsed.webSearchApiKey === 'string' && parsed.webSearchApiKey.trim()) {
      out.webSearchApiKey = parsed.webSearchApiKey.trim();
    }
    out.claudeEnv = sanitizeClaudeSecrets(parsed.claudeEnv);
    return out;
  } catch {
    return {};
  }
}

async function saveProviderCredentials(
  dataDir: string,
  creds: PersistedProviderCredentials,
): Promise<void> {
  const filePath = path.join(dataDir, PROVIDER_CREDENTIALS_FILENAME);
  const clean: PersistedProviderCredentials = {};
  if (creds.openaiApiKey && creds.openaiApiKey.trim()) {
    clean.openaiApiKey = creds.openaiApiKey.trim();
  }
  if (creds.webSearchApiKey && creds.webSearchApiKey.trim()) {
    clean.webSearchApiKey = creds.webSearchApiKey.trim();
  }
  if (creds.claudeEnv && Object.keys(creds.claudeEnv).length > 0) {
    clean.claudeEnv = creds.claudeEnv;
  }
  try {
    if (Object.keys(clean).length === 0) {
      await rm(filePath, { force: true });
      return;
    }
    await mkdir(dataDir, { recursive: true });
    const tmpPath = `${filePath}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmpPath, `${JSON.stringify(clean, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await chmod(tmpPath, 0o600).catch(() => undefined);
    await rename(tmpPath, filePath);
  } catch {
    // Non-fatal persistence failure
  }
}

async function saveRuntimeSettings(dataDir: string, settings: PersistedRuntimeSettings): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true });
    // Non-secret only: API keys are never written to runtime.json.
    await writeFile(path.join(dataDir, 'runtime.json'), `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  } catch {
    // Non-fatal persistence failure
  }
}

export async function startServer(overrides?: Partial<ServerConfig>): Promise<GravitonServer> {
  const config = loadServerConfig(overrides);
  const persisted = await loadRuntimeSettings(config.dataDir);
  const persistedCreds = await loadProviderCredentials(config.dataDir);
  let authMethod: AntigravityAuthMethod = persisted.authMethod ?? 'oauth-personal';
  let gcpProject = persisted.gcpProject ?? '';
  let gcpLocation = persisted.gcpLocation ?? '';
  // Gemini API key lives in server memory only and is never written to disk.
  let apiKey = '';
  let openaiEnabled = persisted.openaiProvider?.enabled !== false;
  let openaiName = persisted.openaiProvider?.name ?? '';
  let openaiBaseUrl = persisted.openaiProvider?.baseUrl ?? '';
  let openaiModel = persisted.openaiProvider?.model ?? '';
  let openaiModels: string[] = persisted.openaiProvider?.models ?? [];
  let openaiModelCatalog: OpenAiModelConfig[] = normalizeOpenAiModelCatalog({
    model: openaiModel,
    models: openaiModels,
    modelCatalog: persisted.openaiProvider?.modelCatalog,
  });
  let openaiAutoFetchModels = persisted.openaiProvider?.autoFetchModels !== false;
  let openaiLastFetchedAt = persisted.openaiProvider?.lastFetchedAt;
  let openaiFastModel = persisted.openaiProvider?.fastModel ?? '';
  let openaiExtraHeaders = persisted.openaiProvider?.extraHeaders;
  let openaiMaxTokens = persisted.openaiProvider?.maxTokens;
  let openaiSendReasoningEffort = Boolean(persisted.openaiProvider?.sendReasoningEffort);
  let openaiSystemPrompt = persisted.openaiProvider?.systemPrompt;
  let openaiWebSearchProvider: OpenAiWebSearchProvider = normalizeWebSearchProvider(
    persisted.openaiProvider?.webSearch?.provider,
  );
  let openaiWebSearchBaseUrl = persisted.openaiProvider?.webSearch?.baseUrl ?? '';
  let openaiApiKey = persistedCreds.openaiApiKey ?? '';
  let openaiWebSearchApiKey = persistedCreds.webSearchApiKey ?? '';
  let providerCredsPersistQueue: Promise<void> = Promise.resolve();
  const persistProviderCredentials = (): Promise<void> => {
    const snapshot: PersistedProviderCredentials = {
      ...(openaiApiKey ? { openaiApiKey } : {}),
      ...(openaiWebSearchApiKey ? { webSearchApiKey: openaiWebSearchApiKey } : {}),
      claudeEnv: claudeProvider.getSecrets(),
    };
    providerCredsPersistQueue = providerCredsPersistQueue.then(
      () => saveProviderCredentials(config.dataDir, snapshot),
      () => saveProviderCredentials(config.dataDir, snapshot),
    );
    return providerCredsPersistQueue;
  };
  // Bound further down; Claude starts nothing before the server is ready.
  let publishClaudeStatus: () => void = () => {};
  let closeIdleClaudeSessions: () => Promise<void> = async () => {};
  const claudeProvider = new ClaudeProviderService({
    dataDir: config.dataDir,
    userHome: config.userHome,
    defaultBinary: config.claudeBin,
    settings: persisted.claudeProvider,
    secrets: persistedCreds.claudeEnv,
    onChange: () => publishClaudeStatus(),
    onPersist: async () => {
      await Promise.all([persistRuntimeSettings(), persistProviderCredentials()]);
    },
    onSpawnConfigChanged: () => closeIdleClaudeSessions(),
  });
  let updateSettings: UpdateSettings = {
    autoUpdateAgy: Boolean(persisted.updates?.autoUpdateAgy),
    autoUpdateGraviton: Boolean(persisted.updates?.autoUpdateGraviton),
  };
  let telemetryEnabled = persisted.telemetry?.enabled !== false;
  const telemetryInstallId = persisted.telemetry?.installId ?? generateInstallId();
  const telemetryNeedsInitialSave = !persisted.telemetry?.installId;
  let subagentBridgeConfig: SubagentBridgeConfig = sanitizeSubagentBridgeConfig(
    persisted.subagentBridge,
  );
  let autoCompactionSettings: AutoCompactionSettings = sanitizeAutoCompactionSettings(
    persisted.autoCompaction,
  );
  const observedContextWindows: Record<string, Record<string, number>> =
    persisted.observedContextWindows ?? {};

  const getOpenAiConfig = (): OpenAiProviderConfig => ({
    enabled: openaiEnabled,
    ...(openaiName ? { name: openaiName } : {}),
    baseUrl: openaiBaseUrl,
    model: openaiModel,
    models: openaiModels,
    ...(openaiModelCatalog.length > 0 ? { modelCatalog: openaiModelCatalog } : {}),
    autoFetchModels: openaiAutoFetchModels,
    ...(openaiLastFetchedAt !== undefined ? { lastFetchedAt: openaiLastFetchedAt } : {}),
    ...(openaiFastModel ? { fastModel: openaiFastModel } : {}),
    apiKey: openaiApiKey,
    ...(openaiExtraHeaders ? { extraHeaders: openaiExtraHeaders } : {}),
    ...(openaiMaxTokens !== undefined ? { maxTokens: openaiMaxTokens } : {}),
    ...(openaiSendReasoningEffort ? { sendReasoningEffort: true } : {}),
    ...(openaiSystemPrompt ? { systemPrompt: openaiSystemPrompt } : {}),
    webSearch: {
      provider: openaiWebSearchProvider,
      ...(openaiWebSearchBaseUrl ? { baseUrl: openaiWebSearchBaseUrl } : {}),
      ...(openaiWebSearchApiKey ? { apiKey: openaiWebSearchApiKey } : {}),
    },
  });

  let subagentServiceRef: SubagentBridgeService | undefined;
  let sessionManagerEarlyRef: SessionManager | undefined;
  let recordObservedContextWindowRef: ((modelId: string, contextWindow: number) => void) | undefined;
  const openaiBridge = new OpenAiGeminiBridge(getOpenAiConfig, {
    onSessionUsage: (slotId, usage, meta) => {
      subagentServiceRef?.recordLiveUsageDelta(slotId, usage, meta);
      if (!isSubagentSlotId(slotId)) {
        sessionManagerEarlyRef?.recordBridgeStepUsage(slotId, usage, meta.isAuxCall);
      }
    },
    onObservedContextWindow: (slotId, model, contextWindow) => {
      recordObservedContextWindowRef?.(model, contextWindow);
      if (slotId && !isSubagentSlotId(slotId)) {
        sessionManagerEarlyRef?.recordObservedContextWindow(slotId, model, contextWindow);
      }
    },
  });
  await openaiBridge.start();

  const getAuth = (): AgyAuthConfig => ({
    authMethod,
    apiKey,
    gcpProject,
    gcpLocation,
    openai: getOpenAiConfig(),
    bridge: {
      baseUrl: openaiBridge.getBaseUrl(),
      token: openaiBridge.token,
    },
  });
  const profileRegistry = new ProfileRegistry(config.dataDir);
  await profileRegistry.init();
  const activeProfileDir = () => profileRegistry.getActiveProfileDir();
  const openaiProfileDir = path.join(config.dataDir, 'agy-openai-profile');
  const currentContextWindowScope = (): string =>
    authMethod === 'openai-compatible'
      ? 'openai-compatible'
      : `${authMethod}:${profileRegistry.getActiveProfileId()}`;
  const attachProfileMeta = (rt: RuntimeStatus): RuntimeStatus => {
    const active = profileRegistry.getActive();
    const oaiCfg = getOpenAiConfig();
    const observed = observedContextWindows[currentContextWindowScope()];
    let availableModels: ModelDescriptor[];
    if (authMethod === 'openai-compatible') {
      availableModels = buildOpenAiModelDescriptors(oaiCfg, { namespaceIds: false });
    } else {
      const primaryOnly = rt.availableModels
        .filter((m) => m.provider !== 'openai-compatible' && m.provider !== 'claude')
        .map((m) => (m.provider ? m : { ...m, provider: 'antigravity' as const }));
      const primaryWithObserved = applyObservedContextWindows(primaryOnly, observed);
      const coexistingOpenAi = isOpenAiProviderEnabled(oaiCfg)
        ? buildOpenAiModelDescriptors(oaiCfg, { namespaceIds: true })
        : [];
      availableModels = [...primaryWithObserved, ...coexistingOpenAi];
    }
    const claudeModels = applyClaudeContextWindows(claudeProvider.getModels(), observedContextWindows[CLAUDE_WINDOW_SCOPE]);
    availableModels = [...availableModels, ...claudeModels];
    const hasOpenAiMeta = Boolean(
      oaiCfg.baseUrl ||
        oaiCfg.model ||
        oaiCfg.apiKey ||
        (oaiCfg.modelCatalog && oaiCfg.modelCatalog.length > 0) ||
        oaiCfg.systemPrompt ||
        authMethod === 'openai-compatible',
    );
    return {
      ...rt,
      availableModels,
      ...(hasOpenAiMeta ? { openaiProvider: toPublicOpenAiConfig(oaiCfg) } : { openaiProvider: undefined }),
      subagentBridge: subagentBridgeConfig,
      claudeProvider: claudeProvider.getStatus(),
      autoCompaction: autoCompactionSettings,
      activeProfileId: active.id,
      activeProfileName: active.name,
      profiles: profileRegistry.list(),
    };
  };
  let runtimePersistQueue: Promise<void> = Promise.resolve();
  const persistRuntimeSettings = (): Promise<void> => {
    const visibleModels = openaiModelCatalog.filter((m) => m.visible).map((m) => m.id);
    const hasOpenAiContent = Boolean(
      openaiBaseUrl ||
        openaiModel ||
        openaiModels.length > 0 ||
        openaiModelCatalog.length > 0 ||
        openaiName ||
        openaiFastModel ||
        openaiMaxTokens !== undefined ||
        openaiSendReasoningEffort ||
        Boolean(openaiSystemPrompt) ||
        openaiWebSearchProvider !== 'auto' ||
        openaiWebSearchBaseUrl ||
        !openaiEnabled ||
        !openaiAutoFetchModels,
    );
    const hasCustomWebSearch = openaiWebSearchProvider !== 'auto' || Boolean(openaiWebSearchBaseUrl);
    const openaiPersisted: PersistedOpenAiSettings = hasOpenAiContent
      ? {
          enabled: openaiEnabled,
          ...(openaiName ? { name: openaiName } : {}),
          ...(openaiBaseUrl ? { baseUrl: openaiBaseUrl } : {}),
          ...(openaiModel ? { model: openaiModel } : {}),
          ...(visibleModels.length > 0
            ? { models: visibleModels }
            : openaiModels.length > 0
              ? { models: openaiModels }
              : {}),
          ...(openaiModelCatalog.length > 0 ? { modelCatalog: openaiModelCatalog } : {}),
          autoFetchModels: openaiAutoFetchModels,
          ...(openaiLastFetchedAt !== undefined ? { lastFetchedAt: openaiLastFetchedAt } : {}),
          ...(openaiFastModel ? { fastModel: openaiFastModel } : {}),
          ...(openaiExtraHeaders && Object.keys(openaiExtraHeaders).length > 0
            ? { extraHeaders: openaiExtraHeaders }
            : {}),
          ...(openaiMaxTokens !== undefined ? { maxTokens: openaiMaxTokens } : {}),
          ...(openaiSendReasoningEffort ? { sendReasoningEffort: true } : {}),
          ...(openaiSystemPrompt ? { systemPrompt: openaiSystemPrompt } : {}),
          ...(hasCustomWebSearch
            ? {
                webSearch: {
                  provider: openaiWebSearchProvider,
                  ...(openaiWebSearchBaseUrl ? { baseUrl: openaiWebSearchBaseUrl } : {}),
                },
              }
            : {}),
        }
      : {};
    const hasObserved = Object.keys(observedContextWindows).length > 0;
    const hasSubagentConfig = Boolean(
      subagentBridgeConfig.enabled ||
        subagentBridgeConfig.defaultModel ||
        subagentBridgeConfig.presets.length > 0 ||
        subagentBridgeConfig.maxConcurrent !== 4 ||
        subagentBridgeConfig.defaultTimeoutMs !== 300_000 ||
        subagentBridgeConfig.defaultWorkspace !== 'worktree' ||
        !subagentBridgeConfig.autoCleanup,
    );
    const snapshot: PersistedRuntimeSettings = {
      authMethod,
      ...(gcpProject ? { gcpProject } : {}),
      ...(gcpLocation ? { gcpLocation } : {}),
      ...(Object.keys(openaiPersisted).length > 0 ? { openaiProvider: openaiPersisted } : {}),
      ...(hasSubagentConfig ? { subagentBridge: subagentBridgeConfig } : {}),
      claudeProvider: claudeProvider.toPersisted(),
      autoCompaction: autoCompactionSettings,
      ...(hasObserved
        ? {
            observedContextWindows: Object.fromEntries(
              Object.entries(observedContextWindows).map(([scope, map]) => [scope, { ...map }]),
            ),
          }
        : {}),
      ...(updateSettings.autoUpdateAgy || updateSettings.autoUpdateGraviton
        ? { updates: { ...updateSettings } }
        : {}),
      telemetry: {
        enabled: telemetryEnabled,
        installId: telemetryInstallId,
      },
    };
    const next = runtimePersistQueue.then(() => saveRuntimeSettings(config.dataDir, snapshot));
    runtimePersistQueue = next.catch(() => undefined);
    return next;
  };
  /** Keep the active profile's settings.json (auth type, GCP block) in step with the chosen method. */
  const syncProfile = () =>
    prepareAgyProfile({
      profile: resolveAgyProfile(activeProfileDir()),
      auth: getAuth(),
      userHome: config.userHome,
    }).catch((err) => {
      console.warn('[Graviton] Could not prepare the agy profile:', err instanceof Error ? err.message : err);
    });

  await syncProfile();
  let runtime: RuntimeStatus = attachProfileMeta(
    await probeAgyRuntime(config, getAuth(), activeProfileDir()),
  );
  if (runtime.accountTier) {
    await profileRegistry.recordAccountTier(profileRegistry.getActiveProfileId(), runtime.accountTier);
    runtime = attachProfileMeta(runtime);
  }

  const sockets = new Set<WebSocket>();
  const socketSessions = new Map<WebSocket, string | undefined>();
  const closeSocketsForSession = (sessionHash: string): void => {
    for (const [ws, hash] of socketSessions) {
      if (hash === sessionHash) {
        try {
          ws.close(1008, 'Logged out');
        } catch {
          // ignore
        }
      }
    }
  };
  const swarmBroadcastTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let scheduleSwarmBroadcast: (sessionId: string) => void = () => {};
  let maybeWatchNativeSwarmForEvent: (event: ServerEvent) => void = () => {};

  const broadcast = (event: ServerEvent): void => {
    maybeWatchNativeSwarmForEvent(event);
    if (sockets.size === 0) return;
    const data = JSON.stringify(event);
    const isEphemeral = event.type === 'session:usage' || event.type === 'system:resources';
    for (const ws of sockets) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (ws.bufferedAmount > WS_TERMINATE_BUFFERED_BYTES) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      if (isEphemeral && ws.bufferedAmount > WS_DROP_EPHEMERAL_BUFFERED_BYTES) {
        continue;
      }
      try {
        ws.send(data);
      } catch {
        // ignore send errors on closing sockets
      }
    }
  };

  const applyAccountModels = (discovery: {
    models: RuntimeStatus['availableModels'];
    defaultModelId?: string;
    defaultEffort?: ReasoningEffort;
    availableModes?: string[];
    accountTier?: string;
    fromConfigUpdate?: boolean;
  }) => {
    if (discovery.models.length === 0) return;
    const prevKey = JSON.stringify({
      models: runtime.availableModels.map((m) => [
        m.id,
        m.efforts,
        m.badge,
        m.contextWindow,
        m.contextWindowSource,
      ]),
      modelsSource: runtime.modelsSource,
      defaultModelId: runtime.defaultModelId,
      defaultEffort: runtime.defaultEffort,
      availableModes: runtime.availableModes,
      accountTier: runtime.accountTier,
    });
    if (discovery.accountTier) {
      void profileRegistry
        .recordAccountTier(profileRegistry.getActiveProfileId(), discovery.accountTier)
        .catch(() => undefined);
    }
    // Incremental `config_option_update` reflects a single session's chosen model/effort,
    // not the account-wide default. Keep global defaults intact unless unset or no longer listed.
    const preserveGlobalDefault =
      discovery.fromConfigUpdate === true &&
      Boolean(runtime.defaultModelId) &&
      Boolean(findModelDescriptor(discovery.models, runtime.defaultModelId));
    const nextDefaultModelId = preserveGlobalDefault
      ? runtime.defaultModelId
      : (discovery.defaultModelId ?? runtime.defaultModelId);
    const nextDefaultEffort = preserveGlobalDefault
      ? runtime.defaultEffort
      : (discovery.defaultEffort ?? runtime.defaultEffort);

    runtime = attachProfileMeta({
      ...runtime,
      authRequired: false,
      availableModels: discovery.models,
      modelsSource: 'account',
      ...(nextDefaultModelId ? { defaultModelId: nextDefaultModelId } : {}),
      ...(nextDefaultEffort ? { defaultEffort: nextDefaultEffort } : {}),
      ...(discovery.availableModes?.length ? { availableModes: discovery.availableModes } : {}),
      ...(discovery.accountTier ? { accountTier: discovery.accountTier } : {}),
    });
    const nextKey = JSON.stringify({
      models: runtime.availableModels.map((m) => [
        m.id,
        m.efforts,
        m.badge,
        m.contextWindow,
        m.contextWindowSource,
      ]),
      modelsSource: runtime.modelsSource,
      defaultModelId: runtime.defaultModelId,
      defaultEffort: runtime.defaultEffort,
      availableModes: runtime.availableModes,
      accountTier: runtime.accountTier,
    });
    if (prevKey !== nextKey) {
      broadcast({ type: 'connected', runtime });
    }
  };

  const recordObservedContextWindow = (modelId: string, contextWindow: number): void => {
    const isClaude = isClaudeModelId(modelId);
    // Never overwrite custom OpenAI-compatible model windows with agy's internal Gemini slot window.
    if (!isClaude && (authMethod === 'openai-compatible' || isOpenAiModelId(modelId))) return;
    if (!Number.isFinite(contextWindow) || contextWindow <= 0 || contextWindow > 100_000_000) return;
    const key = isClaude ? modelId : canonicalModelContextKey(modelId);
    if (!key) return;
    const normalized = Math.round(contextWindow);
    const scope = isClaude ? CLAUDE_WINDOW_SCOPE : currentContextWindowScope();
    const scoped = observedContextWindows[scope] ?? (observedContextWindows[scope] = {});
    const changedPersisted = scoped[key] !== normalized;
    if (!changedPersisted) return;
    scoped[key] = normalized;
    void persistRuntimeSettings();
    const prevKey = JSON.stringify(
      runtime.availableModels.map((m) => [m.id, m.contextWindow, m.contextWindowSource]),
    );
    const nextRuntime = attachProfileMeta(runtime);
    const nextKey = JSON.stringify(
      nextRuntime.availableModels.map((m) => [m.id, m.contextWindow, m.contextWindowSource]),
    );
    if (prevKey !== nextKey) {
      runtime = nextRuntime;
      broadcast({ type: 'connected', runtime });
    }
  };

  const serverAbort = new AbortController();
  const autoFetchOpenAiCatalog = async (timeoutMs = 6_000): Promise<boolean> => {
    if (!openaiBaseUrl || !openaiAutoFetchModels) return false;
    if (!openaiEnabled && authMethod !== 'openai-compatible') return false;
    try {
      const fetched = await fetchOpenAiModelCatalog({
        baseUrl: openaiBaseUrl,
        apiKey: openaiApiKey,
        extraHeaders: openaiExtraHeaders,
        timeoutMs,
        signal: serverAbort.signal,
      });
      if (fetched.length === 0) return false;
      const merged = mergeFetchedOpenAiModels(
        normalizeOpenAiModelCatalog(getOpenAiConfig()),
        fetched,
      );
      openaiModelCatalog = merged;
      openaiModels = merged.filter((m) => m.visible).map((m) => m.id);
      if (!openaiModel && openaiModels.length > 0) {
        openaiModel = openaiModels[0];
      }
      openaiLastFetchedAt = Date.now();
      await persistRuntimeSettings();
      return true;
    } catch {
      return false;
    }
  };

  let resolveSecretProjectId: (sessionId: string, cwd: string) => Promise<string | null> = async () => null;
  const secretService = new SecretService({
    dataDir: config.dataDir,
    emit: broadcast,
    resolveProjectId: (sessionId, cwd) => resolveSecretProjectId(sessionId, cwd),
  });
  const secretBridge = new SecretMcpBridge(secretService);
  await secretBridge.start();

  const sshHostService = new SshHostService({
    dataDir: config.dataDir,
    emit: broadcast,
    userHome: config.userHome,
  });
  const sshBridge = new SshMcpBridge(sshHostService);
  await sshBridge.start();

  let sessionManagerRef: SessionManager | undefined;
  let driver!: CliDriver;
  const claudeDriver = new ClaudeDriver({
    getSpawnConfig: () => claudeProvider.getSpawnConfig(),
    getModelInfo: (id) => claudeProvider.getModelInfo(id),
    isFastMode: () => claudeProvider.fastMode,
    getMcpServers: (sessionId, cwd) =>
      builtinMcpHttp
        .getSessionMcpSpecs(sessionId, cwd, {
          includeSecrets: !isSubagentSlotId(sessionId),
          includeSubagents: !isSubagentSlotId(sessionId) && subagentService.isAvailableForSession(sessionId),
        })
        // Claude has its own ripgrep search.
        .filter((spec) => spec.name !== 'graviton-search'),
    onSessionClosed: (sessionId) => {
      secretService.cancelSession(sessionId);
      builtinMcpHttp.unregisterSession(sessionId);
    },
    onBackgroundTurn: (sessionId, attach) => sessionManagerRef?.startBackgroundTurn(sessionId, attach) ?? false,
    onAuthFailed: () => void claudeProvider.refresh(),
    loadSdk: loadClaudeSdk,
    clientApp: `graviton/${SERVER_VERSION}`,
    isRoot: process.getuid?.() === 0,
  });
  closeIdleClaudeSessions = () => claudeDriver.closeIdleSessions();
  const routingDriver = createRoutingDriver(() => driver, claudeDriver);
  const getDriver = (): CliDriver => routingDriver;

  const getSubagentPrimaryModels = () => {
    const primaryModels = runtime.availableModels.filter(
      (m) => m.provider !== 'openai-compatible' && m.provider !== 'claude',
    );
    const ready =
      authMethod !== 'openai-compatible' &&
      runtime.agyInstalled &&
      !runtime.authRequired &&
      primaryModels.length > 0;
    const issue = !runtime.agyInstalled
      ? 'Antigravity CLI is not installed.'
      : authMethod === 'openai-compatible'
        ? 'Primary auth method is set to OpenAI-compatible.'
        : runtime.authRequired
          ? 'Sign in with your Google account in Settings → Account to use Google models.'
          : primaryModels.length === 0
            ? 'No primary Google models discovered yet.'
            : undefined;
    return {
      ready,
      label: 'Google',
      ...(issue ? { issue } : {}),
      models: primaryModels,
    };
  };

  const subagentService = new SubagentBridgeService({
    dataDir: config.dataDir,
    getConfig: () => subagentBridgeConfig,
    getOpenAiConfig,
    getPrimaryModels: getSubagentPrimaryModels,
    getAutoCompactionSettings: () => autoCompactionSettings,
    armBridgeEmergencyCompactTrim: (slotId, targetInputTokens) =>
      openaiBridge.armEmergencyCompactTrim(slotId, { targetInputTokens }),
    disarmBridgeEmergencyCompactTrim: (slotId) =>
      openaiBridge.disarmEmergencyCompactTrim(slotId),
    getDriver,
    setSessionTarget: (sessionId, target) => openaiBridge.setSessionTarget(sessionId, target),
    clearSessionTarget: (sessionId) => openaiBridge.clearSessionTarget(sessionId),
    getParentSession: (parentSessionId) => {
      const s = sessionManagerRef?.get(parentSessionId);
      if (!s) return undefined;
      return {
        id: s.id,
        cwd: s.cwd,
        mode: s.mode,
        activeTurnId: sessionManagerRef?.getActiveAssistantTurnId(parentSessionId),
      };
    },
    onSubagentUpdate: (parentSessionId, turnId, activity) => {
      sessionManagerRef?.upsertSubagentActivity(parentSessionId, activity, turnId);
      scheduleSwarmBroadcast(parentSessionId);
    },
    onBoardUpdate: (parentSessionId, title, entries) => {
      broadcast({
        type: 'subagent:board',
        sessionId: parentSessionId,
        ...(title ? { title } : {}),
        entries,
      });
      scheduleSwarmBroadcast(parentSessionId);
    },
    requestParentPermission: (parentSessionId, request) => {
      if (!sessionManagerRef) {
        return Promise.reject(new Error('Session manager is not initialized.'));
      }
      return sessionManagerRef.requestPermission(parentSessionId, request);
    },
    onWorkerUsage: (parentSessionId, record) => {
      sessionManagerRef?.recordSubagentUsage(parentSessionId, record);
    },
  });
  subagentServiceRef = subagentService;
  const subagentBridge = new SubagentMcpBridge(subagentService);
  await subagentBridge.start();
  const builtinMcpHttp = new BuiltInMcpHttpServer({
    secretService,
    sshHostService,
    subagentService,
  });
  await builtinMcpHttp.start();
  void subagentService.worktrees.pruneOrphans().catch(() => undefined);

  const getSwarmProfileDirs = (): string[] => {
    const dirs: string[] = [];
    const pushProfile = (rawDir?: string) => {
      if (!rawDir) return;
      dirs.push(resolveAgyProfile(rawDir).acpDirectory);
      dirs.push(rawDir);
    };
    pushProfile(activeProfileDir());
    pushProfile(openaiProfileDir);
    for (const p of profileRegistry.list()) {
      try {
        pushProfile(profileRegistry.resolveProfileDir(p.id).profileDir);
      } catch {
        // ignore invalid profile entry
      }
    }
    return dirs;
  };

  const nativeSwarmService = new NativeSwarmService({
    getProfileDirs: getSwarmProfileDirs,
    onSwarmChange: (sessionId) => {
      scheduleSwarmBroadcast(sessionId);
    },
  });

  const buildSwarmSnapshot = (sessionId: string): SwarmSnapshot => {
    const session = sessionManagerRef?.get(sessionId);
    const cswarm = subagentService.getSwarmData(sessionId);
    const sessionRunning = Boolean(
      session && (session.status === 'running' || session.status === 'waiting_permission'),
    );
    const native = session?.cliConversationId
      ? nativeSwarmService.getSwarmData(session.cliConversationId, { sessionRunning })
      : null;

    // Fold any legacy/plain non-managed invoke_subagent activities that aren't already in native swarm
    const matchedNativeIds = new Set<string>();
    if (native) {
      for (const w of native.workers) {
        matchedNativeIds.add(w.id);
        if (w.conversationId) matchedNativeIds.add(w.conversationId);
        matchedNativeIds.add(w.name.toLowerCase());
      }
    }
    const matchedCswarmIds = new Set<string>(cswarm.workers.map((w) => w.id));
    const legacyWorkers: SwarmWorker[] = [];
    if (session) {
      const seenLegacy = new Set<string>();
      for (const turn of session.turns) {
        for (const sa of turn.subagents) {
          if (sa.managed || matchedCswarmIds.has(sa.id)) continue;
          if (
            matchedNativeIds.has(sa.id) ||
            (sa.conversationId && matchedNativeIds.has(sa.conversationId)) ||
            (sa.workerName && matchedNativeIds.has(sa.workerName.toLowerCase()))
          ) {
            continue;
          }
          if (seenLegacy.has(sa.id)) continue;
          seenLegacy.add(sa.id);
          legacyWorkers.push({
            id: sa.id,
            source: 'swarm',
            name: sa.workerName || sa.role || sa.typeName || sa.id,
            role: sa.role || sa.typeName || 'subagent',
            status: sa.status,
            ...(sa.model ? { model: sa.model } : {}),
            ...(sa.conversationId ? { conversationId: sa.conversationId } : {}),
            ...(sa.currentStep ? { currentStep: sa.currentStep } : {}),
            ...(sa.summary ? { summary: sa.summary } : {}),
            ...(sa.error ? { error: sa.error } : {}),
            startedAt: sa.startedAt,
            ...(sa.finishedAt !== undefined ? { finishedAt: sa.finishedAt } : {}),
            ...(sa.toolCallCount !== undefined ? { toolCallCount: sa.toolCallCount } : {}),
            ...(sa.usage ? { usage: sa.usage } : {}),
            canMessage: false,
            canKill: false,
            canRespawn: false,
            canInspectTranscript: Boolean(sa.conversationId),
            canInspectDiff: false,
            hasWorktree: false,
          });
        }
      }
    }

    const workers: SwarmWorker[] = [
      ...cswarm.workers,
      ...(native?.workers ?? []),
      ...legacyWorkers,
    ];
    const messages = [...cswarm.messages, ...(native?.messages ?? [])].sort((a, b) => {
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
      return (a.seq ?? 0) - (b.seq ?? 0);
    });

    const channelMap = new Map<string, SwarmChannelSummary>();
    if (native) {
      for (const ch of native.channels) {
        channelMap.set(ch.name, { ...ch });
      }
    }
    if (cswarm.messages.length > 0) {
      const existing = channelMap.get('main');
      if (existing) {
        existing.messageCount += cswarm.messages.length;
      } else {
        channelMap.set('main', { name: 'main', messageCount: cswarm.messages.length });
      }
    }
    const channels = [...channelMap.values()];

    const sources: SwarmSource[] = [];
    if (cswarm.workers.length > 0 || cswarm.messages.length > 0 || Boolean(cswarm.title)) {
      sources.push('cswarm');
    }
    if (
      (native && (native.workers.length > 0 || native.messages.length > 0 || Boolean(native.plan))) ||
      legacyWorkers.length > 0
    ) {
      sources.push('swarm');
    }

    const titles: Partial<Record<SwarmSource, string>> = {};
    if (cswarm.title) titles.cswarm = cswarm.title;
    if (native?.title) titles.swarm = native.title;
    const title = cswarm.title || native?.title;

    let runningCount = 0;
    let waitingCount = 0;
    let totalTokens = cswarm.totalTokens + (native?.totalTokens ?? 0);
    for (const w of workers) {
      if (w.status === 'running') runningCount += 1;
      else if (w.status === 'waiting') waitingCount += 1;
    }
    for (const lw of legacyWorkers) {
      totalTokens += lw.usage?.totalTokens ?? 0;
    }

    const updatedAt = Math.max(cswarm.updatedAt, native?.updatedAt ?? 0, Date.now());

    return {
      sessionId,
      sources,
      ...(title ? { title } : {}),
      ...(Object.keys(titles).length > 0 ? { titles } : {}),
      runningCount,
      waitingCount,
      totalWorkers: workers.length,
      cswarmAvailable: cswarm.cswarmAvailable,
      ...(cswarm.cswarmProviderName ? { cswarmProviderName: cswarm.cswarmProviderName } : {}),
      cswarmPresets: cswarm.cswarmPresets,
      ...(cswarm.cswarmDefaultModel ? { cswarmDefaultModel: cswarm.cswarmDefaultModel } : {}),
      ...(cswarm.cswarmDefaultProvider ? { cswarmDefaultProvider: cswarm.cswarmDefaultProvider } : {}),
      ...(cswarm.cswarmDefaultProviderName
        ? { cswarmDefaultProviderName: cswarm.cswarmDefaultProviderName }
        : {}),
      cswarmDefaultWorkspace: cswarm.cswarmDefaultWorkspace,
      workers,
      messages,
      channels,
      ...(native?.plan ? { plan: native.plan } : {}),
      totalTokens,
      updatedAt,
    };
  };

  scheduleSwarmBroadcast = (sessionId: string): void => {
    if (!sessionManagerRef?.get(sessionId)) return;
    const existing = swarmBroadcastTimers.get(sessionId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      swarmBroadcastTimers.delete(sessionId);
      if (!sessionManagerRef?.get(sessionId)) return;
      const snapshot = buildSwarmSnapshot(sessionId);
      broadcast({ type: 'swarm:updated', sessionId, snapshot });
    }, 180);
    timer.unref?.();
    swarmBroadcastTimers.set(sessionId, timer);
  };

  maybeWatchNativeSwarmForEvent = (event: ServerEvent): void => {
    if (
      event.type !== 'tool:update' &&
      event.type !== 'subagent:update' &&
      event.type !== 'turn:added' &&
      event.type !== 'session:patch'
    ) {
      return;
    }
    // Filter cheap event predicates BEFORE touching SessionManager or filesystem
    if (event.type === 'tool:update') {
      const tc = event.toolCall;
      if (tc.kind !== 'subagent' && !/swarm/i.test(tc.name)) return;
    } else if (event.type === 'session:patch') {
      if (!event.patch.cliConversationId) return;
    }
    const session = sessionManagerRef?.get(event.sessionId);
    if (!session?.cliConversationId) return;
    if (event.type === 'session:patch') {
      if (!nativeSwarmService.findSwarmDir(session.cliConversationId)) return;
    } else if (event.type === 'turn:added') {
      const lastTurn = event.turns[event.turns.length - 1];
      const looksLikeSwarm = Boolean(lastTurn?.role === 'user' && /^\s*\/swarm\b/i.test(lastTurn.content));
      if (!looksLikeSwarm && !nativeSwarmService.findSwarmDir(session.cliConversationId)) return;
    }
    nativeSwarmService.watchSession(session.id, session.cliConversationId);
  };

  /** Validates the Swarm UI `source` discriminator; defaults to the custom-provider board. */
  const parseSwarmSource = (raw: unknown): SwarmSource => {
    if (raw === undefined || raw === null || raw === '') return 'cswarm';
    if (raw === 'cswarm' || raw === 'swarm') return raw;
    throw new HttpError(400, "source must be 'cswarm' or 'swarm'.");
  };

  const routeSwarmDirectiveToCoordinator = async (
    sessionId: string,
    directive: string,
  ): Promise<'steered' | 'prompted'> => {
    const session = sessionManagerRef?.get(sessionId);
    if (!session || !sessionManagerRef) {
      throw new HttpError(404, 'Session not found');
    }
    if (session.cliConversationId) {
      nativeSwarmService.watchSession(session.id, session.cliConversationId);
    }
    // Mirror `POST /api/sessions/:id/{prompt,steer}`: steer a live turn softly without canceling
    // an active secret prompt or in-flight tools; only clear stale secret prompts when idle.
    if (session.status === 'running' || session.status === 'waiting_permission') {
      await sessionManagerRef.steerPrompt(sessionId, directive);
      return 'steered';
    }
    secretService.cancelSession(sessionId);
    await sessionManagerRef.sendPrompt(sessionId, directive);
    return 'prompted';
  };

  const isOpenAiSessionModel = (modelId: string): boolean => {
    if (isClaudeModelId(modelId)) return false;
    if (authMethod === 'openai-compatible' || isOpenAiModelId(modelId)) return true;
    if (!isOpenAiProviderEnabled(getOpenAiConfig())) return false;
    const primaryMatch = runtime.availableModels.some(
      (m) => m.provider !== 'openai-compatible' && m.id === modelId,
    );
    if (primaryMatch) return false;
    return openaiModelCatalog.some((m) => m.id === modelId);
  };

  const createDriver = (): CliDriver =>
    new AcpCliDriver(config.agyBin, {
      profileDir: activeProfileDir,
      openaiProfileDir,
      getAuth,
      userHome: config.userHome,
      onAccountModels: applyAccountModels,
      isOpenAiModel: isOpenAiSessionModel,
      getOpenAiContextWindow: (modelId) => getOpenAiModelContextWindow(getOpenAiConfig(), modelId),
      getSessionBridgeBaseUrl: (sessionId) => openaiBridge.getBaseUrl(sessionId),
      onSessionTarget: (sessionId, target) => openaiBridge.setSessionTarget(sessionId, target),
      onSessionClosed: (sessionId) => {
        openaiBridge.clearSessionTarget(sessionId);
        secretService.cancelSession(sessionId);
        builtinMcpHttp.unregisterSession(sessionId);
      },
      getSessionMcpServers: (sessionId, cwd, caps) => {
        const isWorker = isSubagentSlotId(sessionId);
        const includeSubagents = !isWorker && subagentService.isAvailableForSession(sessionId);
        if (caps?.httpMcp) {
          // Zero-process Streamable HTTP MCP path (agy 1.6+): avoids spawning 3–4 Node.js shims per session.
          return builtinMcpHttp.getSessionMcpSpecs(sessionId, cwd, {
            includeSecrets: !isWorker,
            includeSubagents,
          });
        }
        const searchSpec = getSearchMcpServerSpec(sessionId, cwd);
        const sshSpec = sshBridge.getMcpServerSpec(sessionId, cwd);
        // Recursion guard: custom worker slots (`sub:...`) never receive graviton-subagents (or parent-bound secret cards),
        // but they do receive Graviton's built-in ripgrep search and SSH host servers.
        if (isWorker) return [searchSpec, sshSpec];
        const specs = [searchSpec, sshSpec, secretBridge.getMcpServerSpec(sessionId, cwd)];
        if (includeSubagents) {
          specs.push(subagentBridge.getMcpServerSpec(sessionId, cwd));
        }
        return specs;
      },
    });
  driver = createDriver();

  const refreshRuntime = async (opts?: { fetchOpenAi?: boolean }): Promise<RuntimeStatus> => {
    await driver.dispose();
    driver = createDriver();
    quotaService.invalidate();
    const [probed] = await Promise.all([
      probeAgyRuntime(config, getAuth(), activeProfileDir()),
      opts?.fetchOpenAi ? autoFetchOpenAiCatalog(5_000) : Promise.resolve(false),
    ]);
    runtime = attachProfileMeta(probed);
    if (runtime.accountTier) {
      await profileRegistry.recordAccountTier(profileRegistry.getActiveProfileId(), runtime.accountTier);
      runtime = attachProfileMeta(runtime);
    }
    runtime.serverPort = actualPortRef.value ?? runtime.serverPort;
    broadcast({ type: 'connected', runtime });
    return runtime;
  };
  const actualPortRef: { value?: number } = {};

  const quotaService = new QuotaService({
    agyBin: () => runtime.agyPath ?? config.agyBin,
    isAgyInstalled: () => runtime.agyInstalled,
    profileDir: activeProfileDir,
    getAuth,
    getAccountTier: () => runtime.accountTier,
    userHome: config.userHome,
  });

  const googleSignIn = new GoogleSignInService({
    agyBin: () => config.agyBin,
    profileDir: (profileId) => profileRegistry.resolveProfileDir(profileId),
    getAuth,
    userHome: config.userHome,
    onSignedIn: async (signedInProfileId) => {
      await profileRegistry.recordSignIn(signedInProfileId);
      if (signedInProfileId === profileRegistry.getActiveProfileId()) {
        await refreshRuntime();
      } else {
        // Inactive profile signed in: update metadata only without polling it in the background.
        runtime = attachProfileMeta(runtime);
        broadcast({ type: 'connected', runtime });
      }
    },
  });

  // Track non-turbo permission settings so leaving Turbo restores the prior policy cleanly.
  let preTurboSettings:
    | {
        toolPermission?: AntigravityCliSettings['toolPermission'];
        allowNonWorkspaceAccess?: boolean;
        enableTerminalSandbox?: boolean;
      }
    | undefined;

  const syncTurboCliSettings = async (
    session: { id: string; status: string; model: string },
    prevMode: ExecutionMode,
    nextMode: ExecutionMode,
  ): Promise<void> => {
    if (nextMode !== 'turbo' && prevMode !== 'turbo') return;
    // Claude takes its mode per session; agy's settings file is none of its business.
    if (isClaudeModelId(session.model)) return;
    try {
      const current = await readAgySettings(config, activeProfileDir());
      if (nextMode === 'turbo') {
        if (!preTurboSettings && current.toolPermission !== 'always-proceed') {
          preTurboSettings = {
            toolPermission: current.toolPermission,
            allowNonWorkspaceAccess: current.allowNonWorkspaceAccess,
            enableTerminalSandbox: current.enableTerminalSandbox,
          };
        }
        await writeAgySettings(
          config,
          {
            ...current,
            toolPermission: 'always-proceed',
            allowNonWorkspaceAccess: true,
            enableTerminalSandbox: false,
          },
          getAuth(),
          activeProfileDir(),
          { syncMcpConfig: false },
        );
        // If idle, recycle the ACP process so the next turn picks up unrestricted settings.json natively
        // (conversation history is preserved via session/resume).
        if (session.status === 'idle') {
          await getDriver().closeSession(session.id);
        }
      } else if (prevMode === 'turbo') {
        const next: AntigravityCliSettings = { ...current };
        if (preTurboSettings) {
          if (preTurboSettings.toolPermission !== undefined) {
            next.toolPermission = preTurboSettings.toolPermission;
          } else {
            delete next.toolPermission;
          }
          if (preTurboSettings.allowNonWorkspaceAccess !== undefined) {
            next.allowNonWorkspaceAccess = preTurboSettings.allowNonWorkspaceAccess;
          } else {
            delete next.allowNonWorkspaceAccess;
          }
          if (preTurboSettings.enableTerminalSandbox !== undefined) {
            next.enableTerminalSandbox = preTurboSettings.enableTerminalSandbox;
          } else {
            delete next.enableTerminalSandbox;
          }
        } else {
          next.toolPermission = 'request-review';
          next.allowNonWorkspaceAccess = false;
        }
        await writeAgySettings(config, next, getAuth(), activeProfileDir(), {
          syncMcpConfig: false,
        });
        // If idle, recycle the ACP process so the next turn picks up the restored settings.json policy
        // (conversation history is preserved via session/resume).
        if (session.status === 'idle') {
          await getDriver().closeSession(session.id);
        }
      }
    } catch {
      // Non-fatal: per-session ACP driver enforcement still applies
    }
  };

  const workspaceService = new WorkspaceService(config.dataDir, config.defaultCwd, config.userHome);
  const fileService = new FileService({
    maxUploadBytes: Number(process.env.GRAVITON_MAX_UPLOAD_BYTES) || undefined,
    maxZipBytes: Number(process.env.GRAVITON_MAX_ZIP_BYTES) || undefined,
  });
  await workspaceService.list();

  const terminalService = new TerminalService();
  const notesService = new NotesService(config.dataDir);
  const sessionManager = new SessionManager(config.dataDir, getDriver, broadcast, {
    getDefaultModel: () => {
      // Without agy, a working Claude is the better start than a model nobody can reach.
      const claude = runtime.agyInstalled ? undefined : runtime.availableModels.find((m) => m.provider === 'claude');
      if (claude) return { model: claude.id, effort: claude.defaultEffort };
      return {
        model: runtime.defaultModelId ?? runtime.availableModels[0]?.id,
        effort: runtime.defaultEffort ?? runtime.availableModels[0]?.defaultEffort,
      };
    },
    getModelContextWindow: (modelId) => {
      const desc = findModelDescriptor(runtime.availableModels, modelId);
      if (desc?.contextWindow) return desc.contextWindow;
      if (isOpenAiSessionModel(modelId)) {
        return getOpenAiModelContextWindow(getOpenAiConfig(), modelId);
      }
      return undefined;
    },
    getAutoCompactionSettings: () => autoCompactionSettings,
    isOpenAiModel: isOpenAiSessionModel,
    armBridgeEmergencyCompactTrim: (sessionId, targetInputTokens) =>
      openaiBridge.armEmergencyCompactTrim(sessionId, { targetInputTokens }),
    disarmBridgeEmergencyCompactTrim: (sessionId) =>
      openaiBridge.disarmEmergencyCompactTrim(sessionId),
    getActiveSubagentSummary: (sessionId) => subagentService.getCompactWorkerSummary(sessionId),
    getWorkspaceNote: async (workspaceId) => (await notesService.getNote(workspaceId)).content,
    getSubagentGuidance: (session) => subagentService.getCoordinatorGuidance(session.id),
    getSearchGuidance: (session) => (isClaudeModelId(session.model) ? undefined : getSearchToolGuidance()),
    getSshGuidance: () => sshHostService.formatHostsForSystemPrompt(),
    onModeChanged: async (session, prevMode, nextMode) => {
      await syncTurboCliSettings(session, prevMode, nextMode);
      await subagentService.updateParentMode(session.id, nextMode);
    },
    onModelContextWindow: recordObservedContextWindow,
    onTurnCanceled: (sessionId) => subagentService.cancelActiveForParent(sessionId),
    onSessionDeleted: async (sessionId) => {
      const timer = swarmBroadcastTimers.get(sessionId);
      if (timer) {
        clearTimeout(timer);
        swarmBroadcastTimers.delete(sessionId);
      }
      nativeSwarmService.unwatchSession(sessionId);
      secretService.clearSession(sessionId);
      await subagentService.disposeParent(sessionId);
      await subagentService.deletePersistedState(sessionId);
    },
  });
  sessionManagerRef = sessionManager;
  sessionManagerEarlyRef = sessionManager;
  recordObservedContextWindowRef = recordObservedContextWindow;
  await sessionManager.init();
  const updateService = new UpdateService({
    getAgyBin: () => runtime.agyPath ?? config.agyBin,
    getAgyVersion: () => runtime.agyVersion,
    isAgyInstalled: () => runtime.agyInstalled,
    isBusy: () =>
      sessionManager
        .listSummaries()
        .some(
          (s) =>
            s.status === 'running' ||
            s.status === 'compacting' ||
            s.status === 'waiting_permission',
        ),
    onAgyUpdated: async () => {
      await refreshRuntime();
    },
    onSettingsChanged: async (next) => {
      updateSettings = { ...next };
      await persistRuntimeSettings();
    },
    onStatusChanged: (updates) => {
      broadcast({ type: 'updates:status', updates });
    },
    initialSettings: updateSettings,
  });
  if (telemetryNeedsInitialSave) {
    void persistRuntimeSettings();
  }
  const telemetryService = new TelemetryService({
    installId: telemetryInstallId,
    enabled: telemetryEnabled,
    endpoint: config.telemetryEndpoint,
    disableScheduler: config.disableTelemetryScheduler,
    onSettingsChanged: async (next) => {
      telemetryEnabled = next.enabled;
      await persistRuntimeSettings();
    },
  });
  const systemMetricsService = new SystemMetricsService({
    storagePath: config.defaultCwd || config.dataDir,
    intervalMs: 2_000,
    onSample: (resources) => {
      if (sockets.size > 0) {
        broadcast({ type: 'system:resources', resources });
      }
    },
  });
  resolveSecretProjectId = async (sessionId, cwd) => {
    const sess = sessionManager.get(sessionId);
    if (sess?.workspaceId) return sess.workspaceId;
    const list = await workspaceService.list();
    const match = list.find((w) => w.path === cwd);
    return match?.id ?? null;
  };

  /** `/api/claude*`. Answers with the resulting status, so the page never shows an old one. */
  const handleClaudeRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    method: string,
    sendJson: (res: ServerResponse, status: number, payload: unknown) => Promise<void>,
  ): Promise<void> => {
    const route = `${method} ${pathname}`;
    const body = method === 'GET' ? {} : await readJsonBody<Record<string, unknown>>(req);
    const account = /^\/api\/claude\/accounts\/([^/]+)(?:\/(activate|env|signout))?$/.exec(pathname);
    try {
      if (route === 'POST /api/claude') {
        await claudeProvider.update(body);
      } else if (route === 'POST /api/claude/refresh') {
        await claudeProvider.refresh();
      } else if (route === 'POST /api/claude/install') {
        claudeProvider.startInstall();
      } else if (route === 'POST /api/claude/install/cancel') {
        await claudeProvider.installer.cancel();
      } else if (route === 'POST /api/claude/accounts') {
        await sendJson(res, 201, { account: await claudeProvider.createAccount(body.name), status: claudeProvider.getStatus() });
        return;
      } else if (pathname.startsWith('/api/claude/signin/')) {
        const { signIn } = claudeProvider;
        const accountId = typeof body.accountId === 'string' ? body.accountId : claudeProvider.getStatus().activeAccountId;
        const answer = {
          'GET /api/claude/signin/status': () => signIn.status(),
          'POST /api/claude/signin/start': () => signIn.start(accountId, body.method as ClaudeSignInMethod | undefined),
          'POST /api/claude/signin/submit': () => signIn.submit(typeof body.code === 'string' ? body.code : ''),
          'POST /api/claude/signin/cancel': () => signIn.cancel(),
        }[route];
        await sendJson(res, answer ? 200 : 404, answer ? await answer() : { error: 'Not found' });
        return;
      } else if (account) {
        const id = decodeURIComponent(account[1]!);
        const action = account[2];
        if (method === 'POST' && action === 'activate') await claudeProvider.activateAccount(id);
        else if (method === 'POST' && action === 'signout') await claudeProvider.signOut(id);
        else if (method === 'POST' && action === 'env') await claudeProvider.setAccountEnv(id, body.name, body.value);
        else if (method === 'PATCH' && !action) await claudeProvider.renameAccount(id, body.name);
        else if (method === 'DELETE' && !action) await claudeProvider.removeAccount(id);
        else throw new ClaudeProviderError('Not found', 404);
      } else if (route !== 'GET /api/claude') {
        throw new ClaudeProviderError('Not found', 404);
      }
      await sendJson(res, 200, claudeProvider.getStatus());
    } catch (err) {
      if (!(err instanceof ClaudeProviderError)) throw err;
      await sendJson(res, err.statusCode, { error: err.message });
    }
  };

  publishClaudeStatus = () => {
    runtime = attachProfileMeta(runtime);
    runtime.serverPort = actualPortRef.value ?? runtime.serverPort;
    broadcast({ type: 'connected', runtime });
  };
  // Turned off, this only looks whether the CLI exists. It never holds up the server's start.
  void claudeProvider.refresh();

  const authService = new WebUiAuthService(config.uiPassword, {
    trustProxy: config.trustProxy,
    ...config.authOptions,
  });

  // Resolve static UI build dir
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = config.staticDir ?? path.resolve(__dirname, '../../web/dist');

  const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  const server = http.createServer(async (req, res) => {
    const sendJson = (
      targetRes: ServerResponse,
      status: number,
      payload: unknown,
      extraHeaders?: Record<string, string>,
    ): Promise<void> => sendJsonResponse(req, targetRes, status, payload, extraHeaders);

    // Baseline browser security headers (no wildcard CORS)
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");

    const url = parseRequestUrl(req);
    if (!url) {
      await sendJson(res, 400, { error: 'Malformed request URL' });
      return;
    }

    const pathname = url.pathname;
    const method = req.method ?? 'GET';
    const isCompact =
      url.searchParams.get('compact') === '1' || url.searchParams.get('compact') === 'true';
    const projectSession = (s: Session): Session =>
      isCompact ? (sessionManager.getCompact(s.id) ?? toCompactSession(s)) : s;

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      // Enforce same-origin checks on all mutating API requests (CSRF defense, including same-site ports/subdomains)
      if (pathname.startsWith('/api/') && MUTATING_METHODS.has(method)) {
        if (!isSameOriginRequest(req, config.trustProxy)) {
          await sendJson(res, 403, { error: 'Cross-origin request rejected' });
          return;
        }
      }

      // Auth status endpoint (always accessible)
      if (pathname === '/api/auth/status' && method === 'GET') {
        const authRes = authService.authorize(req);
        if (!authRes.authorized && authRes.rateLimited) {
          if (authRes.retryAfterSeconds) {
            res.setHeader('Retry-After', String(authRes.retryAfterSeconds));
          }
          await sendJson(res, 429, { error: 'Too many failed authentication attempts' });
          return;
        }
        await sendJson(res, 200, {
          required: authService.enabled,
          authenticated: authRes.authorized,
        });
        return;
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody<{ password?: unknown }>(req, {
          maxBytes: LOGIN_MAX_JSON_BYTES,
        });
        const loginRes = authService.login(req, body.password);
        if (loginRes.ok) {
          if (loginRes.setCookie) {
            res.setHeader('Set-Cookie', loginRes.setCookie);
          }
          await sendJson(res, 200, { ok: true });
        } else {
          if (loginRes.retryAfterSeconds) {
            res.setHeader('Retry-After', String(loginRes.retryAfterSeconds));
          }
          await sendJson(res, loginRes.status, { error: loginRes.error });
        }
        return;
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        const { revokedHash, clearCookie } = authService.logout(req);
        if (revokedHash) {
          closeSocketsForSession(revokedHash);
        }
        res.setHeader('Set-Cookie', clearCookie);
        await sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname.startsWith('/api/')) {
        const authRes = authService.authorize(req);
        if (!authRes.authorized) {
          if (authRes.rateLimited) {
            if (authRes.retryAfterSeconds) {
              res.setHeader('Retry-After', String(authRes.retryAfterSeconds));
            }
            await sendJson(res, 429, { error: 'Too many failed authentication attempts' });
          } else {
            await sendJson(res, 401, { error: 'Authentication required' });
          }
          return;
        }

        // ---- Runtime & Settings ----
        if (pathname === '/api/runtime' && method === 'GET') {
          sendJson(res, 200, runtime);
          return;
        }

        if (pathname === '/api/runtime/refresh' && method === 'POST') {
          await refreshRuntime({ fetchOpenAi: true });
          sendJson(res, 200, runtime);
          return;
        }

        if (pathname === '/api/runtime/quota' && method === 'GET') {
          const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
          const [agyQuota, claudeQuota] = await Promise.all([
            quotaService.getQuota(forceRefresh),
            claudeProvider.getQuota(forceRefresh),
          ]);
          sendJson(
            res,
            200,
            claudeQuota
              ? { ...agyQuota, available: true, groups: [...(agyQuota.available ? agyQuota.groups : []), claudeQuota] }
              : agyQuota,
          );
          return;
        }

        // ---- Claude (through the Claude CLI on this machine) ----
        if (pathname === '/api/claude' || pathname.startsWith('/api/claude/')) {
          await handleClaudeRequest(req, res, pathname, method, sendJson);
          return;
        }

        if (pathname === '/api/runtime/resources' && method === 'GET') {
          const forceRefresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
          await sendJson(res, 200, await systemMetricsService.getSnapshot(forceRefresh));
          return;
        }

        // ---- Updates (Antigravity CLI & Graviton) ----
        if (pathname === '/api/runtime/updates' && method === 'GET') {
          await sendJson(res, 200, updateService.getStatus());
          return;
        }

        if (pathname === '/api/runtime/updates/check' && method === 'POST') {
          await sendJson(res, 200, await updateService.checkNow());
          return;
        }

        if (pathname === '/api/runtime/updates/settings' && method === 'PUT') {
          const body = await readJsonBody<Partial<UpdateSettings>>(req);
          const next = await updateService.updateSettings({
            ...(typeof body.autoUpdateAgy === 'boolean' ? { autoUpdateAgy: body.autoUpdateAgy } : {}),
            ...(typeof body.autoUpdateGraviton === 'boolean'
              ? { autoUpdateGraviton: body.autoUpdateGraviton }
              : {}),
          });
          await sendJson(res, 200, next);
          return;
        }

        if (pathname === '/api/runtime/updates/apply' && method === 'POST') {
          const body = await readJsonBody<{ target?: unknown }>(req);
          if (body.target !== 'agy' && body.target !== 'graviton') {
            await sendJson(res, 400, { error: "target must be 'agy' or 'graviton'" });
            return;
          }
          try {
            const next =
              body.target === 'agy'
                ? await updateService.updateAgy()
                : await updateService.updateGraviton();
            await sendJson(res, 200, next);
          } catch (err) {
            await sendJson(res, 400, {
              error: err instanceof Error ? err.message : 'Update failed',
              updates: updateService.getStatus(),
            });
          }
          return;
        }

        // ---- Telemetry (anonymous opt-out heartbeat) ----
        if (pathname === '/api/runtime/telemetry' && method === 'GET') {
          await sendJson(res, 200, telemetryService.getStatus());
          return;
        }

        if (pathname === '/api/runtime/telemetry' && method === 'PUT') {
          const body = await readJsonBody<Partial<TelemetrySettings>>(req);
          if (typeof body.enabled !== 'boolean') {
            await sendJson(res, 400, { error: 'enabled must be a boolean' });
            return;
          }
          const next = await telemetryService.updateSettings({ enabled: body.enabled });
          await sendJson(res, 200, next);
          return;
        }

        const envSummary = () => ({
          hasGeminiApiKey: Boolean(apiKey),
          authMethod,
          gcpProject,
          gcpLocation,
        });

        if (pathname === '/api/runtime/env' && method === 'GET') {
          sendJson(res, 200, envSummary());
          return;
        }

        if (pathname === '/api/runtime/env' && method === 'POST') {
          const body = await readJsonBody<{
            geminiApiKey?: string;
            authMethod?: AntigravityAuthMethod;
            gcpProject?: string;
            gcpLocation?: string;
          }>(req);

          if (body.authMethod !== undefined && !VALID_AUTH_METHODS.has(body.authMethod)) {
            sendJson(res, 400, { error: `Unknown sign-in method '${String(body.authMethod)}'` });
            return;
          }

          let nextProject = gcpProject;
          let nextLocation = gcpLocation;
          if (typeof body.gcpProject === 'string') {
            nextProject = body.gcpProject.trim();
            if (nextProject && !GCP_PROJECT_PATTERN.test(nextProject)) {
              sendJson(res, 400, { error: 'GCP project must be a project ID such as my-project-123.' });
              return;
            }
          }
          if (typeof body.gcpLocation === 'string') {
            nextLocation = body.gcpLocation.trim();
            if (nextLocation && !GCP_LOCATION_PATTERN.test(nextLocation)) {
              sendJson(res, 400, { error: 'GCP location must look like us-central1 or global.' });
              return;
            }
          }
          gcpProject = nextProject;
          gcpLocation = nextLocation;

          if (body.authMethod) {
            authMethod = body.authMethod;
          }

          if (typeof body.geminiApiKey === 'string') {
            const trimmed = body.geminiApiKey.trim();
            if (trimmed) {
              apiKey = trimmed;
              if (body.authMethod !== 'agent-platform' && authMethod !== 'agent-platform') {
                authMethod = 'gemini-api-key';
              }
            } else {
              apiKey = '';
              if (authMethod === 'gemini-api-key') {
                authMethod = 'oauth-personal';
              }
            }
          }

          await persistRuntimeSettings();
          await syncProfile();
          await refreshRuntime();

          sendJson(res, 200, { ...envSummary(), runtime });
          return;
        }

        // ---- OpenAI-compatible provider (localhost Gemini→OpenAI bridge for unmodified agy acp) ----
        if (pathname === '/api/runtime/openai' && method === 'GET') {
          sendJson(res, 200, toPublicOpenAiConfig(getOpenAiConfig()));
          return;
        }

        if (pathname === '/api/runtime/openai' && method === 'POST') {
          const body = await readJsonBody<{
            enabled?: boolean;
            name?: string;
            baseUrl?: string;
            model?: string;
            models?: string[];
            modelCatalog?: OpenAiModelConfig[];
            autoFetchModels?: boolean;
            fastModel?: string;
            apiKey?: string;
            extraHeaders?: Record<string, string>;
            maxTokens?: number | null;
            sendReasoningEffort?: boolean;
            systemPrompt?: OpenAiSystemPromptConfig | null;
            webSearch?: {
              provider?: OpenAiWebSearchProvider;
              baseUrl?: string;
              apiKey?: string;
            };
            activate?: boolean;
          }>(req);

          let hasSystemPromptUpdate = false;
          let nextSystemPrompt: OpenAiSystemPromptConfig | undefined;
          if (body.systemPrompt === null) {
            hasSystemPromptUpdate = true;
            nextSystemPrompt = undefined;
          } else if (body.systemPrompt !== undefined) {
            try {
              nextSystemPrompt = sanitizeOpenAiSystemPromptConfig(body.systemPrompt, {
                strict: true,
              });
              hasSystemPromptUpdate = true;
            } catch (err) {
              sendJson(res, 400, {
                error: err instanceof Error ? err.message : 'Invalid system prompt configuration.',
              });
              return;
            }
          }

          // Check everything first: a rejected save must not leave half of itself applied.
          let nextBaseUrl = openaiBaseUrl;
          if (typeof body.baseUrl === 'string') {
            try {
              nextBaseUrl = body.baseUrl.trim() ? normalizeOpenAiBaseUrl(body.baseUrl) : '';
            } catch (err) {
              sendJson(res, 400, {
                error: err instanceof Error ? err.message : 'Invalid Base URL.',
              });
              return;
            }
          }
          if (
            typeof body.maxTokens === 'number' &&
            body.maxTokens !== 0 &&
            (!Number.isInteger(body.maxTokens) || body.maxTokens < 1 || body.maxTokens > 10_000_000)
          ) {
            sendJson(res, 400, { error: 'maxTokens must be a positive integer.' });
            return;
          }
          const webSearchPatch =
            body.webSearch && typeof body.webSearch === 'object' && !Array.isArray(body.webSearch)
              ? body.webSearch
              : undefined;
          let nextWebSearchProvider = openaiWebSearchProvider;
          let nextWebSearchBaseUrl = openaiWebSearchBaseUrl;
          if (webSearchPatch?.provider !== undefined) {
            const rawProv =
              typeof webSearchPatch.provider === 'string' ? webSearchPatch.provider.trim().toLowerCase() : '';
            if (!VALID_WEB_SEARCH_PROVIDERS.has(rawProv as OpenAiWebSearchProvider)) {
              sendJson(res, 400, { error: `Unknown web search provider '${String(webSearchPatch.provider)}'` });
              return;
            }
            nextWebSearchProvider = rawProv as OpenAiWebSearchProvider;
          }
          if (typeof webSearchPatch?.baseUrl === 'string') {
            try {
              nextWebSearchBaseUrl = webSearchPatch.baseUrl.trim()
                ? normalizeWebSearchBaseUrl(webSearchPatch.baseUrl)
                : '';
            } catch (err) {
              sendJson(res, 400, {
                error: err instanceof Error ? err.message : 'Invalid Web search Base URL.',
              });
              return;
            }
          }

          if (typeof body.enabled === 'boolean') {
            openaiEnabled = body.enabled;
          }
          if (typeof body.name === 'string') {
            openaiName = body.name.trim().slice(0, 64);
          }
          let apiKeyChanged = false;
          if (nextBaseUrl !== openaiBaseUrl) {
            // A key and headers belong to the server they were entered for. Never hand them to another one.
            if (nextBaseUrl && !isSameServer(nextBaseUrl, openaiBaseUrl)) {
              apiKeyChanged = Boolean(openaiApiKey);
              openaiApiKey = '';
              openaiExtraHeaders = undefined;
            }
            openaiBaseUrl = nextBaseUrl;
          }

          if (typeof body.model === 'string') {
            openaiModel = body.model.trim().slice(0, 200);
          }
          if (body.modelCatalog !== undefined) {
            openaiModelCatalog = normalizeOpenAiModelCatalog({
              model: openaiModel,
              models: [],
              modelCatalog: sanitizeOpenAiModelCatalog(body.modelCatalog),
            });
            openaiModels = openaiModelCatalog.filter((m) => m.visible).map((m) => m.id);
            if (!openaiModel || !openaiModelCatalog.some((m) => m.id === openaiModel)) {
              openaiModel = openaiModels[0] ?? openaiModelCatalog[0]?.id ?? '';
            }
          } else if (body.models !== undefined) {
            openaiModels = sanitizeModelList(body.models);
            const existingById = new Map(openaiModelCatalog.map((m) => [m.id, m]));
            const orderedIds = openaiModel
              ? [openaiModel, ...openaiModels.filter((m) => m !== openaiModel)]
              : openaiModels;
            const nextCatalog: OpenAiModelConfig[] = orderedIds.map((id) => {
              const prev = existingById.get(id);
              return prev ? { ...prev, visible: true } : { id, visible: true, source: 'manual' };
            });
            openaiModelCatalog = normalizeOpenAiModelCatalog({
              model: openaiModel,
              models: openaiModels,
              modelCatalog: nextCatalog,
            });
          }
          if (!openaiModel && openaiModels.length > 0) {
            openaiModel = openaiModels[0];
          }
          if (typeof body.autoFetchModels === 'boolean') {
            openaiAutoFetchModels = body.autoFetchModels;
          }
          if (typeof body.fastModel === 'string') {
            openaiFastModel = body.fastModel.trim().slice(0, 200);
          }
          if (typeof body.apiKey === 'string') {
            openaiApiKey = body.apiKey.trim();
            apiKeyChanged = true;
          }
          if (body.extraHeaders !== undefined) {
            openaiExtraHeaders = sanitizeExtraHeaders(body.extraHeaders);
          }
          if (body.maxTokens === null || body.maxTokens === 0) {
            openaiMaxTokens = undefined;
          } else if (typeof body.maxTokens === 'number') {
            openaiMaxTokens = body.maxTokens;
          }
          if (typeof body.sendReasoningEffort === 'boolean') {
            openaiSendReasoningEffort = body.sendReasoningEffort;
          }
          if (hasSystemPromptUpdate) {
            openaiSystemPrompt = nextSystemPrompt;
          }
          if (webSearchPatch) {
            const movedElsewhere =
              nextWebSearchProvider !== openaiWebSearchProvider ||
              (nextWebSearchProvider === 'searxng' &&
                Boolean(openaiWebSearchBaseUrl) &&
                !isSameServer(nextWebSearchBaseUrl, openaiWebSearchBaseUrl));
            // Same rule for search keys: a Tavily key is no business of Brave's.
            if (movedElsewhere && openaiWebSearchApiKey) {
              openaiWebSearchApiKey = '';
              apiKeyChanged = true;
            }
            openaiWebSearchProvider = nextWebSearchProvider;
            openaiWebSearchBaseUrl = nextWebSearchBaseUrl;
            if (typeof webSearchPatch.apiKey === 'string') {
              openaiWebSearchApiKey = webSearchPatch.apiKey.trim();
              apiKeyChanged = true;
            }
          }
          const prevAuthMethod = authMethod;
          if (body.activate) {
            authMethod = 'openai-compatible';
          }

          await persistRuntimeSettings();
          if (apiKeyChanged) {
            await persistProviderCredentials();
          }
          if (authMethod === 'openai-compatible' || prevAuthMethod !== authMethod) {
            await syncProfile();
            await refreshRuntime();
          } else {
            runtime = attachProfileMeta(runtime);
            runtime.serverPort = actualPortRef.value ?? runtime.serverPort;
            broadcast({ type: 'connected', runtime });
          }
          sendJson(res, 200, {
            openaiProvider: toPublicOpenAiConfig(getOpenAiConfig()),
            runtime,
          });
          return;
        }

        if (pathname === '/api/runtime/openai/models' && method === 'POST') {
          const body = await readJsonBody<{
            baseUrl?: string;
            apiKey?: string;
            extraHeaders?: Record<string, string>;
            detailed?: boolean;
          }>(req);
          const targetBase =
            typeof body.baseUrl === 'string' && body.baseUrl.trim()
              ? body.baseUrl.trim()
              : openaiBaseUrl;
          // The saved key only goes to the server it was saved for, not to whatever address is being tried.
          const savedServer = isSameServer(targetBase, openaiBaseUrl);
          const targetKey =
            typeof body.apiKey === 'string' && body.apiKey.trim()
              ? body.apiKey.trim()
              : savedServer
                ? openaiApiKey
                : '';
          const targetHeaders =
            body.extraHeaders !== undefined
              ? sanitizeExtraHeaders(body.extraHeaders)
              : savedServer
                ? openaiExtraHeaders
                : undefined;
          try {
            const catalog = await fetchOpenAiModelCatalog({
              baseUrl: targetBase,
              apiKey: targetKey,
              extraHeaders: targetHeaders,
            });
            const models = catalog.map((m) => m.id);
            if (body.detailed) {
              const fetchedAt = Date.now();
              if (!body.baseUrl || normalizeOpenAiBaseUrl(targetBase) === openaiBaseUrl) {
                openaiLastFetchedAt = fetchedAt;
              }
              sendJson(res, 200, { models, catalog, fetchedAt });
            } else {
              sendJson(res, 200, { models });
            }
          } catch (err) {
            sendJson(res, 400, {
              error: err instanceof Error ? err.message : 'Failed to fetch models from provider.',
            });
          }
          return;
        }

        // ---- Auto-Compaction Settings ----
        if (pathname === '/api/settings/compaction' && method === 'GET') {
          await sendJson(res, 200, autoCompactionSettings);
          return;
        }

        if (pathname === '/api/settings/compaction' && method === 'PUT') {
          const body = await readJsonBody<Record<string, unknown>>(req);
          autoCompactionSettings = sanitizeAutoCompactionSettings(body, autoCompactionSettings);
          await persistRuntimeSettings();
          runtime = attachProfileMeta(runtime);
          runtime.serverPort = actualPortRef.value ?? runtime.serverPort;
          broadcast({ type: 'compaction:settings', settings: autoCompactionSettings });
          broadcast({ type: 'connected', runtime });
          await sendJson(res, 200, { settings: autoCompactionSettings, runtime });
          return;
        }

        // ---- Custom-Provider Subagent Bridge (/cswarm) ----
        if (pathname === '/api/runtime/subagents' && method === 'GET') {
          await sendJson(res, 200, subagentService.getStatus());
          return;
        }

        if (pathname === '/api/runtime/subagents' && method === 'PUT') {
          const body = await readJsonBody<Record<string, unknown>>(req);
          const prevAvailable = subagentService.isAvailableForSession('__probe__');
          const validated = validateSubagentBridgeConfig(
            body,
            getOpenAiConfig(),
            getSubagentPrimaryModels(),
          );
          subagentBridgeConfig = validated;
          await persistRuntimeSettings();
          runtime = attachProfileMeta(runtime);
          runtime.serverPort = actualPortRef.value ?? runtime.serverPort;
          broadcast({ type: 'connected', runtime });

          // Recycle idle parent ACP sessions when MCP availability toggles so the next turn
          // immediately attaches or detaches `graviton-subagents`. Live preset/default changes are
          // read dynamically by the bridge and exposed via `subagent_board(status)`.
          const nextAvailable = subagentService.isAvailableForSession('__probe__');
          if (prevAvailable !== nextAvailable) {
            const idleIds = sessionManager
              .listSummaries()
              .filter((s) => s.status === 'idle')
              .map((s) => s.id);
            await Promise.all(idleIds.map((id) => getDriver().closeSession(id).catch(() => undefined)));
          }

          await sendJson(res, 200, {
            ...subagentService.getStatus(),
            runtime,
          });
          return;
        }

        // `/api/runtime/driver` is the pre-ACP-only name; the driver field is ignored.
        if (
          (pathname === '/api/runtime/agy' || pathname === '/api/runtime/driver') &&
          method === 'POST'
        ) {
          const body = await readJsonBody<{ agyBin?: string }>(req);
          if (body.agyBin?.trim()) config.agyBin = body.agyBin.trim();
          await refreshRuntime();
          sendJson(res, 200, runtime);
          return;
        }

        // ---- Isolated Google account profiles (explicit manual switching, ToS-friendly) ----
        if (pathname === '/api/agy/profiles' && method === 'GET') {
          sendJson(res, 200, {
            activeProfileId: profileRegistry.getActiveProfileId(),
            profiles: profileRegistry.list(),
          });
          return;
        }

        if (pathname === '/api/agy/profiles' && method === 'POST') {
          const body = await readJsonBody<{ name?: string; activate?: boolean }>(req);
          const created = await profileRegistry.create({
            name: body.name ?? '',
            auth: getAuth(),
            userHome: config.userHome,
          });
          if (body.activate) {
            await profileRegistry.setActive(created.id);
            await syncProfile();
            await refreshRuntime();
          } else {
            runtime = attachProfileMeta(runtime);
            broadcast({ type: 'connected', runtime });
          }
          sendJson(res, 201, {
            profile: profileRegistry.get(created.id) ?? created,
            activeProfileId: profileRegistry.getActiveProfileId(),
            profiles: profileRegistry.list(),
            runtime,
          });
          return;
        }

        const profileActivateMatch = pathname.match(/^\/api\/agy\/profiles\/([^/]+)\/activate$/);
        if (profileActivateMatch && method === 'POST') {
          const profileId = decodeURIComponent(profileActivateMatch[1]);
          await profileRegistry.setActive(profileId);
          await syncProfile();
          await refreshRuntime();
          sendJson(res, 200, {
            activeProfileId: profileRegistry.getActiveProfileId(),
            profiles: profileRegistry.list(),
            runtime,
          });
          return;
        }

        const profileLogoutMatch = pathname.match(/^\/api\/agy\/profiles\/([^/]+)\/logout$/);
        if (profileLogoutMatch && method === 'POST') {
          const profileId = decodeURIComponent(profileLogoutMatch[1]);
          const { profileDir } = profileRegistry.resolveProfileDir(profileId);
          googleSignIn.cancelIfProfile(profileId);
          const isActiveProfile = profileId === profileRegistry.getActiveProfileId();
          if (isActiveProfile) {
            await driver.dispose();
          }
          const logoutResult = await runAcpLogout({
            agyBin: config.agyBin,
            profileDir,
            auth: getAuth(),
            cwd: config.defaultCwd,
            userHome: config.userHome,
          });
          if (!logoutResult.ok) {
            if (isActiveProfile) {
              driver = createDriver();
            }
            sendJson(res, logoutResult.unsupported ? 501 : 500, {
              ok: false,
              unsupported: Boolean(logoutResult.unsupported),
              error: logoutResult.error ?? 'Failed to sign out of Antigravity profile.',
            });
            return;
          }
          await profileRegistry.clearSignIn(profileId);
          if (isActiveProfile) {
            await refreshRuntime();
          } else {
            runtime = attachProfileMeta(runtime);
            broadcast({ type: 'connected', runtime });
          }
          sendJson(res, 200, {
            ok: true,
            activeProfileId: profileRegistry.getActiveProfileId(),
            profiles: profileRegistry.list(),
            runtime,
          });
          return;
        }

        const profileItemMatch = pathname.match(/^\/api\/agy\/profiles\/([^/]+)$/);
        if (profileItemMatch) {
          const profileId = decodeURIComponent(profileItemMatch[1]);
          if (method === 'PATCH') {
            const body = await readJsonBody<{ name?: string }>(req);
            const updated = await profileRegistry.rename(profileId, body.name ?? '');
            runtime = attachProfileMeta(runtime);
            broadcast({ type: 'connected', runtime });
            sendJson(res, 200, {
              profile: updated,
              activeProfileId: profileRegistry.getActiveProfileId(),
              profiles: profileRegistry.list(),
              runtime,
            });
            return;
          }
          if (method === 'DELETE') {
            googleSignIn.cancelIfProfile(profileId);
            const { activeChanged } = await profileRegistry.remove(profileId);
            if (activeChanged) {
              await syncProfile();
              await refreshRuntime();
            } else {
              runtime = attachProfileMeta(runtime);
              broadcast({ type: 'connected', runtime });
            }
            sendJson(res, 200, {
              ok: true,
              activeProfileId: profileRegistry.getActiveProfileId(),
              profiles: profileRegistry.list(),
              runtime,
            });
            return;
          }
        }

        // ---- Google account sign-in (remote `agy acp --login`) ----
        if (pathname === '/api/agy/signin/status' && method === 'GET') {
          sendJson(res, 200, googleSignIn.status());
          return;
        }

        if (pathname === '/api/agy/signin/start' && method === 'POST') {
          const body = await readJsonBody<{ profileId?: string }>(req);
          sendJson(res, 200, await googleSignIn.start(body.profileId));
          return;
        }

        if (pathname === '/api/agy/signin/submit' && method === 'POST') {
          const body = await readJsonBody<{ code?: string }>(req);
          if (typeof body.code !== 'string' || !body.code.trim()) {
            sendJson(res, 400, { error: 'Paste the code from Google first.' });
            return;
          }
          sendJson(res, 200, googleSignIn.submit(body.code));
          return;
        }

        if (pathname === '/api/agy/signin/cancel' && method === 'POST') {
          sendJson(res, 200, googleSignIn.cancel());
          return;
        }

        if (pathname === '/api/cli-settings' && method === 'GET') {
          const settings = await readAgySettings(config, activeProfileDir());
          sendJson(res, 200, settings);
          return;
        }

        if (pathname === '/api/cli-settings' && method === 'PUT') {
          const body = await readJsonBody<AntigravityCliSettings>(req);
          const mcpUpdated = Object.prototype.hasOwnProperty.call(body, 'mcpServers');
          const profileDir = activeProfileDir();
          const saved = await writeAgySettings(config, body, getAuth(), profileDir);
          if (mcpUpdated) {
            await mirrorProfileMcpConfig(
              resolveAgyProfile(profileDir).mcpConfigPath,
              resolveAgyProfile(openaiProfileDir).mcpConfigPath,
            ).catch(() => undefined);
            await Promise.all(
              sessionManager
                .listSummaries()
                .filter((s) => s.status === 'idle')
                .map((s) => getDriver().closeSession(s.id).catch(() => undefined)),
            );
          }
          sendJson(res, 200, saved);
          return;
        }

        // ---- Workspaces ----
        if (pathname === '/api/workspaces' && method === 'GET') {
          sendJson(res, 200, await workspaceService.list());
          return;
        }

        if (pathname === '/api/workspaces/browse' && method === 'GET') {
          const dirPath = url.searchParams.get('path') || undefined;
          const showHidden =
            url.searchParams.get('showHidden') === '1' ||
            url.searchParams.get('showHidden') === 'true';
          try {
            sendJson(res, 200, await workspaceService.browseDirectories(dirPath, showHidden));
          } catch (err) {
            sendJson(res, 400, {
              error: err instanceof Error ? err.message : 'Unable to browse directory',
            });
          }
          return;
        }

        if (pathname === '/api/workspaces/mkdir' && method === 'POST') {
          const body = await readJsonBody<{ parentPath?: string; name?: string }>(req);
          if (!body.parentPath || !body.name) {
            sendJson(res, 400, { error: 'parentPath and name are required' });
            return;
          }
          try {
            sendJson(res, 201, await workspaceService.createDirectory(body.parentPath, body.name));
          } catch (err) {
            sendJson(res, 400, {
              error: err instanceof Error ? err.message : 'Unable to create folder',
            });
          }
          return;
        }

        if (pathname === '/api/workspaces' && method === 'POST') {
          const body = await readJsonBody<{ path: string; name?: string }>(req);
          if (!body.path) {
            sendJson(res, 400, { error: 'path is required' });
            return;
          }
          try {
            const created = await workspaceService.add(body.path, body.name);
            sendJson(res, 201, created);
          } catch (err) {
            sendJson(res, 400, {
              error: err instanceof Error ? err.message : 'Failed to add workspace',
            });
          }
          return;
        }

        const wsDeleteMatch = pathname.match(/^\/api\/workspaces\/([^/]+)$/);
        if (wsDeleteMatch && method === 'DELETE') {
          const ok = await workspaceService.remove(decodeURIComponent(wsDeleteMatch[1]));
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        // ---- File manager (list/open/save/create/rename/delete/download/upload) ----
        if (
          pathname.startsWith('/api/files/') &&
          (await handleFileRoutes(req, res, url, {
            files: fileService,
            defaultCwd: config.defaultCwd,
            getAllowedRoots: async () => (await workspaceService.list()).map((w) => w.path),
          }))
        ) {
          return;
        }

        // ---- Files & Search (legacy tree/read/write/search) ----
        if (pathname === '/api/files/tree' && method === 'GET') {
          const cwd = url.searchParams.get('cwd') || config.defaultCwd;
          sendJson(res, 200, await workspaceService.getFileTree(cwd));
          return;
        }

        if (pathname === '/api/files/read' && method === 'GET') {
          const cwd = url.searchParams.get('cwd') || config.defaultCwd;
          const relPath = url.searchParams.get('path') || '';
          sendJson(res, 200, await workspaceService.readFileContent(cwd, relPath));
          return;
        }

        if (pathname === '/api/files/write' && method === 'POST') {
          const body = await readJsonBody<{ cwd?: string; path: string; content: string }>(req);
          if (!body.path || typeof body.content !== 'string') {
            sendJson(res, 400, { error: 'path and content are required' });
            return;
          }
          const cwd = body.cwd || config.defaultCwd;
          sendJson(res, 200, await workspaceService.writeFileContent(cwd, body.path, body.content));
          return;
        }

        if (pathname === '/api/files/search' && method === 'GET') {
          const cwd = url.searchParams.get('cwd') || config.defaultCwd;
          const q = url.searchParams.get('q') || '';
          sendJson(res, 200, await workspaceService.searchFiles(cwd, q));
          return;
        }

        // ---- Notes ----
        if (pathname === '/api/notes' && method === 'GET') {
          const workspaceId = url.searchParams.get('workspaceId') || '';
          if (!workspaceId) {
            sendJson(res, 400, { error: 'workspaceId is required' });
            return;
          }
          sendJson(res, 200, await notesService.getNote(workspaceId));
          return;
        }

        if (pathname === '/api/notes' && method === 'PUT') {
          const body = await readJsonBody<{
            workspaceId: string;
            content: string;
            baseUpdatedAt?: number | null;
          }>(req);
          if (!body.workspaceId || typeof body.content !== 'string') {
            sendJson(res, 400, { error: 'workspaceId and content are required' });
            return;
          }
          sendJson(res, 200, await notesService.saveNote(body.workspaceId, body.content, body.baseUpdatedAt));
          return;
        }

        // ---- SSH Hosts (VM Credential Manager) ----
        if (pathname === '/api/ssh-hosts' && method === 'GET') {
          await sendJson(res, 200, await sshHostService.list());
          return;
        }

        if (pathname === '/api/ssh-hosts' && method === 'POST') {
          const body = await readJsonBody<SshHostInput>(req, { maxBytes: 256 * 1024 });
          await sendJson(res, 201, await sshHostService.create(body));
          return;
        }

        if (pathname === '/api/ssh-hosts/discover-config' && method === 'GET') {
          await sendJson(res, 200, await sshHostService.discoverFromSshConfig());
          return;
        }

        const sshHostTestMatch = pathname.match(/^\/api\/ssh-hosts\/([^/]+)\/test$/);
        if (sshHostTestMatch && method === 'POST') {
          const id = decodeURIComponent(sshHostTestMatch[1]!);
          await sendJson(res, 200, await sshHostService.testHost(id));
          return;
        }

        const sshHostMatch = pathname.match(/^\/api\/ssh-hosts\/([^/]+)$/);
        if (sshHostMatch) {
          const id = decodeURIComponent(sshHostMatch[1]!);
          if (method === 'PUT') {
            const body = await readJsonBody<SshHostInput>(req, { maxBytes: 256 * 1024 });
            await sendJson(res, 200, await sshHostService.update(id, body));
            return;
          }
          if (method === 'DELETE') {
            await sendJson(res, 200, await sshHostService.delete(id));
            return;
          }
        }

        // ---- Sessions ----
        if (pathname === '/api/sessions' && method === 'GET') {
          const workspaceId = url.searchParams.get('workspaceId') || undefined;
          sendJson(res, 200, sessionManager.listSummaries(workspaceId));
          return;
        }

        if (pathname === '/api/sessions' && method === 'POST') {
          const body = await readJsonBody<{
            workspaceId?: string;
            cwd?: string;
            title?: string;
            model?: string;
            effort?: ReasoningEffort;
            mode?: ExecutionMode;
            injectUiGuidance?: boolean;
            additionalDirectories?: string[];
          }>(req);
          const workspaces = await workspaceService.list();
          const ws =
            workspaces.find((w) => w.id === body.workspaceId) ??
            workspaces[0];
          const additionalDirectories = Array.isArray(body.additionalDirectories)
            ? body.additionalDirectories
                .filter((d): d is string => typeof d === 'string')
                .map((d) => d.trim())
                .filter(Boolean)
            : undefined;
          const created = await sessionManager.create({
            workspaceId: ws?.id ?? 'default',
            cwd: body.cwd ?? ws?.path ?? config.defaultCwd,
            title: body.title,
            model: body.model,
            effort: body.effort,
            mode: body.mode,
            injectUiGuidance: body.injectUiGuidance,
            ...(additionalDirectories && additionalDirectories.length > 0
              ? { additionalDirectories }
              : {}),
          });
          sendJson(res, 201, created);
          return;
        }

        if (pathname === '/api/sessions/search' && method === 'GET') {
          const q = url.searchParams.get('q') || '';
          sendJson(res, 200, sessionManager.searchMessages(q));
          return;
        }

        const toolDetailsMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/turns\/([^/]+)\/tools\/([^/]+)$/,
        );
        if (toolDetailsMatch && method === 'GET') {
          const sessionId = decodeURIComponent(toolDetailsMatch[1]);
          const turnId = decodeURIComponent(toolDetailsMatch[2]);
          const toolId = decodeURIComponent(toolDetailsMatch[3]);
          const details = await sessionManager.getToolDetailsAsync(sessionId, turnId, toolId);
          if (!details) await sendJson(res, 404, { error: 'Tool call not found' });
          else await sendJson(res, 200, details);
          return;
        }

        const sessionImageMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/images\/([^/]+)$/);
        if (sessionImageMatch && method === 'GET') {
          const sessionId = decodeURIComponent(sessionImageMatch[1]);
          const imageId = decodeURIComponent(sessionImageMatch[2]);
          const img = await sessionManager.getSessionImageAsync(sessionId, imageId);
          if (!img) {
            await sendJson(res, 404, { error: 'Image not found' });
            return;
          }
          const etag = `"img-${sessionId}-${imageId}"`;
          if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
            res.writeHead(304, {
              'Cache-Control': 'private, max-age=31536000, immutable',
              ETag: etag,
              Vary: 'Cookie',
            });
            res.end();
            return;
          }
          const mime = img.mimeType.toLowerCase().split(';')[0]!.trim();
          const isSafeInline = SAFE_INLINE_IMAGE_MIMES.has(mime);
          const safeContentType = isSafeInline
            ? mime === 'image/jpg'
              ? 'image/jpeg'
              : mime
            : 'application/octet-stream';
          const imgHeaders: Record<string, string> = {
            'Content-Type': safeContentType,
            'Content-Length': String(img.data.length),
            'Cache-Control': 'private, max-age=31536000, immutable',
            ETag: etag,
            Vary: 'Cookie',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
          };
          if (!isSafeInline) {
            imgHeaders['Content-Disposition'] = 'attachment';
          }
          res.writeHead(200, imgHeaders);
          res.end(img.data);
          return;
        }

        const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
        if (sessionMatch) {
          const sessionId = decodeURIComponent(sessionMatch[1]);
          if (method === 'GET') {
            const summary = sessionManager.getSummary(sessionId);
            if (!summary) {
              await sendJson(res, 404, { error: 'Session not found' });
              return;
            }
            const canCacheBySummary =
              (summary.status === 'idle' || summary.status === 'error') &&
              !sessionManager.hasActiveTurn(sessionId);
            if (canCacheBySummary) {
              const etag = `W/"s-${summary.id}-${summary.updatedAt}-${sessionManager.getRevision(sessionId)}-${isCompact ? 'c' : 'f'}"`;
              if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) {
                res.writeHead(304, {
                  ETag: etag,
                  'Cache-Control': 'private, no-cache',
                  Vary: 'Accept-Encoding, Cookie',
                });
                res.end();
                return;
              }
            }
            const s = isCompact
              ? await sessionManager.getCompactAsync(sessionId)
              : await sessionManager.getAsync(sessionId);
            if (!s) {
              await sendJson(res, 404, { error: 'Session not found' });
              return;
            }
            const canTag =
              (s.status === 'idle' || s.status === 'error') &&
              !sessionManager.hasActiveTurn(sessionId);
            await sendJson(
              res,
              200,
              s,
              canTag
                ? {
                    ETag: `W/"s-${s.id}-${s.updatedAt}-${sessionManager.getRevision(sessionId)}-${isCompact ? 'c' : 'f'}"`,
                    'Cache-Control': 'private, no-cache',
                    Vary: 'Accept-Encoding, Cookie',
                  }
                : undefined,
            );
            return;
          }
          if (method === 'PATCH') {
            const body = await readJsonBody<Record<string, unknown>>(req);
            const updated = await sessionManager.update(sessionId, body);
            if (!updated) await sendJson(res, 404, { error: 'Session not found' });
            else await sendJson(res, 200, projectSession(updated));
            return;
          }
          if (method === 'DELETE') {
            secretService.clearSession(sessionId);
            const ok = await sessionManager.delete(sessionId);
            await sendJson(res, ok ? 200 : 404, { ok });
            return;
          }
        }

        const exportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
        if (exportMatch && method === 'GET') {
          const sessionId = decodeURIComponent(exportMatch[1]);
          const s = await sessionManager.getAsync(sessionId);
          if (!s) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const slug = (s.title || 'session')
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 48);
          const filename = `${slug || s.id.slice(0, 8)}.md`;
          const markdown = sessionManager.exportSessionMarkdown(sessionId);
          await sendJson(res, 200, { filename, markdown });
          return;
        }

        const queueMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/queue$/);
        if (queueMatch && method === 'POST') {
          const sessionId = decodeURIComponent(queueMatch[1]);
          const body = await readJsonBody<{
            prompt: string;
            attachments?: string[];
            images?: ImageAttachment[];
            quotes?: QuoteContext[];
          }>(req, { maxBytes: PROMPT_MAX_JSON_BYTES });
          const updated = await sessionManager.enqueuePrompt(
            sessionId,
            body.prompt,
            body.attachments,
            body.images,
            body.quotes,
          );
          await sendJson(res, 200, projectSession(updated));
          return;
        }

        const queueDeleteMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/);
        if (queueDeleteMatch && method === 'DELETE') {
          const sessionId = decodeURIComponent(queueDeleteMatch[1]);
          const queueId = decodeURIComponent(queueDeleteMatch[2]);
          const updated = sessionManager.removeQueuedPrompt(sessionId, queueId);
          if (!updated) await sendJson(res, 404, { error: 'Session not found' });
          else await sendJson(res, 200, projectSession(updated));
          return;
        }

        const steerMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/steer$/);
        if (steerMatch && method === 'POST') {
          const sessionId = decodeURIComponent(steerMatch[1]);
          const body = await readJsonBody<{
            prompt: string;
            attachments?: string[];
            images?: ImageAttachment[];
            quotes?: QuoteContext[];
          }>(req, { maxBytes: PROMPT_MAX_JSON_BYTES });
          const existing = sessionManager.get(sessionId);
          if (!existing || existing.status === 'idle' || existing.status === 'error') {
            secretService.cancelSession(sessionId);
          }
          const updated = await sessionManager.steerPrompt(
            sessionId,
            body.prompt,
            body.attachments,
            body.images,
            body.quotes,
          );
          await sendJson(res, 200, projectSession(updated));
          return;
        }

        const promptMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/prompt$/);
        if (promptMatch && method === 'POST') {
          const sessionId = decodeURIComponent(promptMatch[1]);
          const body = await readJsonBody<{
            prompt: string;
            attachments?: string[];
            images?: ImageAttachment[];
            quotes?: QuoteContext[];
          }>(req, { maxBytes: PROMPT_MAX_JSON_BYTES });
          secretService.cancelSession(sessionId);
          const updated = await sessionManager.sendPrompt(
            sessionId,
            body.prompt,
            body.attachments,
            body.images,
            body.quotes,
          );
          await sendJson(res, 200, projectSession(updated));
          return;
        }

        const cancelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
        if (cancelMatch && method === 'POST') {
          const sessionId = decodeURIComponent(cancelMatch[1]);
          secretService.cancelSession(sessionId);
          const ok = await sessionManager.cancelTurn(sessionId);
          await sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        const compactMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/compact$/);
        if (compactMatch && method === 'POST') {
          const sessionId = decodeURIComponent(compactMatch[1]);
          const body = await readJsonBody<{ instructions?: string }>(req);
          try {
            const updated = await sessionManager.requestManualCompaction(
              sessionId,
              typeof body.instructions === 'string' ? body.instructions : undefined,
            );
            await sendJson(res, 200, projectSession(updated));
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const code = /not found/i.test(msg) ? 404 : /busy/i.test(msg) ? 409 : 400;
            await sendJson(res, code, { error: msg });
          }
          return;
        }

        const resetCompactionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/compaction\/reset$/);
        if (resetCompactionMatch && method === 'POST') {
          const sessionId = decodeURIComponent(resetCompactionMatch[1]);
          const updated = sessionManager.resetCompactionBreaker(sessionId);
          if (!updated) await sendJson(res, 404, { error: 'Session not found' });
          else await sendJson(res, 200, projectSession(updated));
          return;
        }

        const forkMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/fork$/);
        if (forkMatch && method === 'POST') {
          const sessionId = decodeURIComponent(forkMatch[1]);
          const body = await readJsonBody<{ upToTurnId?: string }>(req);
          const forked = await sessionManager.fork(sessionId, body.upToTurnId);
          if (!forked) await sendJson(res, 404, { error: 'Session not found' });
          else await sendJson(res, 201, projectSession(forked));
          return;
        }

        const rewindMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/rewind$/);
        if (rewindMatch && method === 'POST') {
          const sessionId = decodeURIComponent(rewindMatch[1]);
          const body = await readJsonBody<{ upToTurnId: string }>(req);
          if (!body.upToTurnId) {
            await sendJson(res, 400, { error: 'upToTurnId is required' });
            return;
          }
          const rewound = await sessionManager.rewind(sessionId, body.upToTurnId);
          if (!rewound) await sendJson(res, 404, { error: 'Session not found' });
          else await sendJson(res, 200, projectSession(rewound));
          return;
        }

        const subagentListMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/subagents$/);
        if (subagentListMatch && method === 'GET') {
          const sessionId = decodeURIComponent(subagentListMatch[1]);
          if (!sessionManager.getSummary(sessionId)) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          await sendJson(res, 200, subagentService.listForSession(sessionId));
          return;
        }

        const subagentKillMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)\/kill$/,
        );
        if (subagentKillMatch && method === 'POST') {
          const sessionId = decodeURIComponent(subagentKillMatch[1]);
          const workerId = decodeURIComponent(subagentKillMatch[2]);
          const body = await readJsonBody<{ removeWorktree?: boolean; deleteBranch?: boolean }>(req);
          const worker = await subagentService.killWorkerFromUi(sessionId, workerId, {
            removeWorktree: body.removeWorktree === true,
            deleteBranch: body.deleteBranch === true,
          });
          if (!worker) await sendJson(res, 404, { error: 'Subagent worker not found' });
          else await sendJson(res, 200, { ok: true, worker });
          return;
        }

        const subagentDetailMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/subagents\/([^/]+)$/,
        );
        if (subagentDetailMatch && method === 'GET') {
          const sessionId = decodeURIComponent(subagentDetailMatch[1]);
          const workerId = decodeURIComponent(subagentDetailMatch[2]);
          const detail = await subagentService.getWorkerDetail(sessionId, workerId);
          if (!detail) await sendJson(res, 404, { error: 'Subagent worker not found' });
          else await sendJson(res, 200, detail);
          return;
        }

        // ---- Unified Interactive Swarm Board (/swarm + /cswarm) ----
        const swarmSnapshotMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/swarm$/);
        if (swarmSnapshotMatch && method === 'GET') {
          const sessionId = decodeURIComponent(swarmSnapshotMatch[1]);
          const session = await sessionManager.getAsync(sessionId);
          if (!session) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          if (session.cliConversationId) {
            nativeSwarmService.watchSession(session.id, session.cliConversationId);
          }
          await sendJson(res, 200, buildSwarmSnapshot(sessionId));
          return;
        }

        const swarmBoardMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/swarm\/board$/);
        if (swarmBoardMatch && method === 'POST') {
          const sessionId = decodeURIComponent(swarmBoardMatch[1]);
          if (!sessionManager.get(sessionId)) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const body = await readJsonBody<{
            source?: SwarmSource;
            message?: string;
            title?: string;
            targetWorker?: string;
          }>(req);
          const source = parseSwarmSource(body.source);
          const cleanMessage = typeof body.message === 'string' ? body.message.trim() : '';
          const cleanTitle = typeof body.title === 'string' ? body.title.trim() : '';
          const cleanTarget = typeof body.targetWorker === 'string' ? body.targetWorker.trim().replace(/^@+/, '') : '';
          if (!cleanMessage && !cleanTitle) {
            await sendJson(res, 400, { error: 'Either message or title is required.' });
            return;
          }
          if (source === 'cswarm') {
            if (cleanTitle) {
              subagentService.setBoardTitleFromUi(sessionId, cleanTitle);
            }
            if (cleanMessage) {
              const finalText = cleanTarget ? `@${cleanTarget} ${cleanMessage}` : cleanMessage;
              subagentService.postBoardFromUi(sessionId, finalText, 'user');
            }
            const snapshot = buildSwarmSnapshot(sessionId);
            broadcast({ type: 'swarm:updated', sessionId, snapshot });
            const payload: SwarmActionResult = {
              ok: true,
              routedVia: 'bridge',
              mode: 'direct',
              snapshot,
            };
            await sendJson(res, 200, payload);
            return;
          }

          // Native /swarm — strictly route through parent session coordinator (never mutate agy internal files)
          const directive =
            cleanTarget && cleanMessage
              ? `[Swarm Board] On the swarm board, deliver this message to @${cleanTarget}: ${cleanMessage}`
              : cleanTitle && !cleanMessage
                ? `[Swarm Board] Set the swarm title to: ${cleanTitle}`
                : `[Swarm Board] Post this message to the swarm board: ${cleanMessage}`;
          const mode = await routeSwarmDirectiveToCoordinator(sessionId, directive);
          const snapshot = buildSwarmSnapshot(sessionId);
          const payload: SwarmActionResult = {
            ok: true,
            routedVia: 'coordinator',
            mode,
            snapshot,
            note: mode === 'steered' ? 'Steered active coordinator.' : 'Sent directive to coordinator.',
          };
          await sendJson(res, 200, payload);
          return;
        }

        const swarmKillAllMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/swarm\/kill-all$/);
        if (swarmKillAllMatch && method === 'POST') {
          const sessionId = decodeURIComponent(swarmKillAllMatch[1]);
          if (!sessionManager.get(sessionId)) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const body = await readJsonBody<{ removeWorktree?: boolean; deleteBranch?: boolean }>(req);
          await subagentService.killAllFromUi(sessionId, {
            removeWorktree: body.removeWorktree === true,
            deleteBranch: body.deleteBranch === true,
          });
          const snapshot = buildSwarmSnapshot(sessionId);
          broadcast({ type: 'swarm:updated', sessionId, snapshot });
          const payload: SwarmActionResult = {
            ok: true,
            routedVia: 'bridge',
            mode: 'direct',
            snapshot,
          };
          await sendJson(res, 200, payload);
          return;
        }

        const swarmSpawnMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/swarm\/workers$/);
        if (swarmSpawnMatch && method === 'POST') {
          const sessionId = decodeURIComponent(swarmSpawnMatch[1]);
          if (!sessionManager.get(sessionId)) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const body = await readJsonBody<{
            source?: SwarmSource;
            name?: string;
            brief?: string;
            preset?: string;
            role?: string;
            workspace?: 'inherit' | 'worktree' | 'share' | 'branch';
            model?: string;
          }>(req);
          const source = parseSwarmSource(body.source);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const brief = typeof body.brief === 'string' ? body.brief.trim() : '';
          if (!name || !brief) {
            await sendJson(res, 400, { error: 'Worker name and brief are required.' });
            return;
          }
          if (source === 'cswarm') {
            const ws: SubagentWorkspaceMode | undefined =
              body.workspace === 'inherit' || body.workspace === 'worktree'
                ? body.workspace
                : undefined;
            const worker = await subagentService.spawnWorkerFromUi(sessionId, {
              name,
              brief,
              ...(typeof body.preset === 'string' && body.preset.trim()
                ? { preset: body.preset.trim() }
                : {}),
              ...(typeof body.role === 'string' && body.role.trim()
                ? { role: body.role.trim() }
                : {}),
              ...(ws ? { workspace: ws } : {}),
            });
            const snapshot = buildSwarmSnapshot(sessionId);
            broadcast({ type: 'swarm:updated', sessionId, snapshot });
            const payload: SwarmActionResult = {
              ok: true,
              routedVia: 'bridge',
              mode: 'direct',
              worker,
              snapshot,
            };
            await sendJson(res, 201, payload);
            return;
          }

          const ws =
            body.workspace === 'share' || body.workspace === 'branch' || body.workspace === 'inherit'
              ? body.workspace
              : 'inherit';
          const modelNote =
            typeof body.model === 'string' && body.model.trim()
              ? `, model: ${body.model.trim()}`
              : '';
          const directive = `[Swarm Board] Add a new worker named "${name}" (workspace: ${ws}${modelNote}) to the swarm with this brief:\n${brief}`;
          const mode = await routeSwarmDirectiveToCoordinator(sessionId, directive);
          const snapshot = buildSwarmSnapshot(sessionId);
          const payload: SwarmActionResult = {
            ok: true,
            routedVia: 'coordinator',
            mode,
            snapshot,
            note: mode === 'steered' ? 'Steered coordinator to spawn worker.' : 'Sent spawn directive to coordinator.',
          };
          await sendJson(res, 202, payload);
          return;
        }

        const swarmWorkerMessageMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/swarm\/workers\/([^/]+)\/message$/,
        );
        if (swarmWorkerMessageMatch && method === 'POST') {
          const sessionId = decodeURIComponent(swarmWorkerMessageMatch[1]);
          const workerId = decodeURIComponent(swarmWorkerMessageMatch[2]);
          const session = sessionManager.get(sessionId);
          if (!session) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const body = await readJsonBody<{
            source?: SwarmSource;
            message?: string;
            workerName?: string;
            steer?: boolean;
          }>(req);
          const source = parseSwarmSource(body.source);
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          if (!message) {
            await sendJson(res, 400, { error: 'Message is required.' });
            return;
          }
          if (source === 'cswarm') {
            const steer = body.steer === true;
            const worker = await subagentService.messageWorkerFromUi(sessionId, workerId, message, {
              steer,
            });
            const snapshot = buildSwarmSnapshot(sessionId);
            broadcast({ type: 'swarm:updated', sessionId, snapshot });
            const payload: SwarmActionResult = {
              ok: true,
              routedVia: 'bridge',
              mode: steer ? 'steered' : 'direct',
              worker,
              snapshot,
            };
            await sendJson(res, 200, payload);
            return;
          }

          let targetName = typeof body.workerName === 'string' ? body.workerName.trim() : '';
          if (!targetName && session.cliConversationId) {
            const native = nativeSwarmService.getSwarmData(session.cliConversationId);
            const match = native?.workers.find(
              (w) => w.id === workerId || w.name === workerId || w.conversationId === workerId,
            );
            if (match) targetName = match.name;
          }
          targetName = (targetName || workerId).replace(/^@+/, '');
          const directive = `[Swarm Board] On the swarm board, message @${targetName}: ${message}`;
          const mode = await routeSwarmDirectiveToCoordinator(sessionId, directive);
          const snapshot = buildSwarmSnapshot(sessionId);
          const payload: SwarmActionResult = {
            ok: true,
            routedVia: 'coordinator',
            mode,
            snapshot,
            note: `Routed message to @${targetName} via coordinator.`,
          };
          await sendJson(res, 200, payload);
          return;
        }

        const swarmWorkerKillMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/swarm\/workers\/([^/]+)\/kill$/,
        );
        if (swarmWorkerKillMatch && method === 'POST') {
          const sessionId = decodeURIComponent(swarmWorkerKillMatch[1]);
          const workerId = decodeURIComponent(swarmWorkerKillMatch[2]);
          const session = sessionManager.get(sessionId);
          if (!session) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const body = await readJsonBody<{
            source?: SwarmSource;
            workerName?: string;
            removeWorktree?: boolean;
            deleteBranch?: boolean;
          }>(req);
          const source = parseSwarmSource(body.source);
          if (source === 'cswarm') {
            const killed = await subagentService.killWorkerFromUi(sessionId, workerId, {
              removeWorktree: body.removeWorktree === true,
              deleteBranch: body.deleteBranch === true,
            });
            if (!killed) {
              await sendJson(res, 404, { error: 'Swarm worker not found' });
              return;
            }
            const snapshot = buildSwarmSnapshot(sessionId);
            broadcast({ type: 'swarm:updated', sessionId, snapshot });
            const worker = snapshot.workers.find((w) => w.id === killed.id);
            const payload: SwarmActionResult = {
              ok: true,
              routedVia: 'bridge',
              mode: 'direct',
              ...(worker ? { worker } : {}),
              snapshot,
            };
            await sendJson(res, 200, payload);
            return;
          }

          let targetName = typeof body.workerName === 'string' ? body.workerName.trim() : '';
          if (!targetName && session.cliConversationId) {
            const native = nativeSwarmService.getSwarmData(session.cliConversationId);
            const match = native?.workers.find(
              (w) => w.id === workerId || w.name === workerId || w.conversationId === workerId,
            );
            if (match) targetName = match.name;
          }
          targetName = (targetName || workerId).replace(/^@+/, '');
          const directive = `[Swarm Board] Land any needed work from @${targetName} and kill worker ${targetName}.`;
          const mode = await routeSwarmDirectiveToCoordinator(sessionId, directive);
          const snapshot = buildSwarmSnapshot(sessionId);
          const payload: SwarmActionResult = {
            ok: true,
            routedVia: 'coordinator',
            mode,
            snapshot,
            note: `Requested coordinator to stop @${targetName}.`,
          };
          await sendJson(res, 200, payload);
          return;
        }

        const swarmWorkerRespawnMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/swarm\/workers\/([^/]+)\/respawn$/,
        );
        if (swarmWorkerRespawnMatch && method === 'POST') {
          const sessionId = decodeURIComponent(swarmWorkerRespawnMatch[1]);
          const workerId = decodeURIComponent(swarmWorkerRespawnMatch[2]);
          if (!sessionManager.get(sessionId)) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const body = await readJsonBody<{
            preset?: string;
            workspace?: SubagentWorkspaceMode;
            brief?: string;
          }>(req);
          const worker = await subagentService.respawnWorkerFromUi(sessionId, workerId, {
            ...(typeof body.preset === 'string' && body.preset.trim()
              ? { preset: body.preset.trim() }
              : {}),
            ...(body.workspace === 'inherit' || body.workspace === 'worktree'
              ? { workspace: body.workspace }
              : {}),
            ...(typeof body.brief === 'string' && body.brief.trim()
              ? { brief: body.brief.trim() }
              : {}),
          });
          const snapshot = buildSwarmSnapshot(sessionId);
          broadcast({ type: 'swarm:updated', sessionId, snapshot });
          const payload: SwarmActionResult = {
            ok: true,
            routedVia: 'bridge',
            mode: 'direct',
            worker,
            snapshot,
          };
          await sendJson(res, 200, payload);
          return;
        }

        const swarmWorkerDetailMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/swarm\/workers\/([^/]+)$/,
        );
        if (swarmWorkerDetailMatch && method === 'GET') {
          const sessionId = decodeURIComponent(swarmWorkerDetailMatch[1]);
          const workerId = decodeURIComponent(swarmWorkerDetailMatch[2]);
          const session = sessionManager.get(sessionId);
          if (!session) {
            await sendJson(res, 404, { error: 'Session not found' });
            return;
          }
          const sourceParam = url.searchParams.get('source');
          const sessionRunning =
            session.status === 'running' || session.status === 'waiting_permission';

          let detail: SwarmWorkerDetail | undefined;
          if (sourceParam === 'cswarm') {
            detail = await subagentService.getSwarmWorkerDetail(sessionId, workerId);
          } else if (sourceParam === 'swarm') {
            if (session.cliConversationId) {
              detail =
                nativeSwarmService.getWorkerDetail(session.cliConversationId, workerId, {
                  sessionRunning,
                }) ?? undefined;
            }
          } else {
            detail = await subagentService.getSwarmWorkerDetail(sessionId, workerId);
            if (!detail && session.cliConversationId) {
              detail =
                nativeSwarmService.getWorkerDetail(session.cliConversationId, workerId, {
                  sessionRunning,
                }) ?? undefined;
            }
          }

          if (!detail) {
            await sendJson(res, 404, { error: 'Swarm worker not found' });
          } else {
            await sendJson(res, 200, detail);
          }
          return;
        }

        const permMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/permissions\/([^/]+)$/);
        if (permMatch && method === 'POST') {
          const sessionId = decodeURIComponent(permMatch[1]);
          const permissionId = decodeURIComponent(permMatch[2]);
          const body = await readJsonBody<{ optionId: string }>(req);
          const ok = sessionManager.resolvePermission(sessionId, permissionId, body.optionId);
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        const elicitationMatch = pathname.match(
          /^\/api\/sessions\/([^/]+)\/elicitations\/([^/]+)$/,
        );
        if (elicitationMatch && method === 'POST') {
          const sessionId = decodeURIComponent(elicitationMatch[1]);
          const elicitationId = decodeURIComponent(elicitationMatch[2]);
          const body = await readJsonBody<ElicitationAnswerPayload>(req);
          const action = body?.action;
          if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
            sendJson(res, 400, { error: 'action must be accept, decline, or cancel' });
            return;
          }
          const content =
            action === 'accept' && body.content && typeof body.content === 'object' && !Array.isArray(body.content)
              ? body.content
              : undefined;
          const ok = sessionManager.resolveElicitation(sessionId, elicitationId, {
            action,
            ...(content ? { content } : {}),
          });
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }

        // ---- Private Secret Ask Cards ----
        if (pathname === '/api/secrets/pending' && method === 'GET') {
          const sessionId = url.searchParams.get('sessionId') || undefined;
          await sendJson(res, 200, secretService.listPending(sessionId));
          return;
        }

        const secretAnswerMatch = pathname.match(/^\/api\/secrets\/([^/]+)\/answer$/);
        if (secretAnswerMatch && method === 'POST') {
          const requestId = decodeURIComponent(secretAnswerMatch[1]);
          const body = await readJsonBody<SecretAnswerPayload>(req, { maxBytes: 512 * 1024 });
          await sendJson(res, 200, secretService.answer(requestId, body));
          return;
        }

        const secretForgetMatch = pathname.match(/^\/api\/secrets\/([^/]+)\/forget-saved$/);
        if (secretForgetMatch && method === 'POST') {
          const requestId = decodeURIComponent(secretForgetMatch[1]);
          const body = await readJsonBody<{ env?: string }>(req, { maxBytes: 4 * 1024 });
          const env = typeof body.env === 'string' ? body.env.trim() : '';
          if (!env) {
            await sendJson(res, 400, { error: 'env is required' });
            return;
          }
          await sendJson(res, 200, await secretService.forgetSavedOnCard(requestId, env));
          return;
        }

        // ---- Stats & Telemetry ----
        if (pathname === '/api/stats' && method === 'GET') {
          const workspaceId = url.searchParams.get('workspaceId') || undefined;
          sendJson(res, 200, sessionManager.getStats(workspaceId));
          return;
        }

        // ---- Extensions: Skills & MCP ----
        if (pathname === '/api/extensions/skills' && method === 'GET') {
          const cwd = url.searchParams.get('cwd') || config.defaultCwd;
          sendJson(
            res,
            200,
            await discoverSkills(cwd, {
              userHome: config.userHome,
              profileDir: activeProfileDir(),
            }),
          );
          return;
        }

        if (pathname === '/api/extensions/mcp' && method === 'GET') {
          const cwd = url.searchParams.get('cwd') || undefined;
          const profileDir = activeProfileDir();
          sendJson(
            res,
            200,
            await discoverMcpServers({
              profileDir,
              profileSettingsPath: getAgySettingsPath(config, profileDir),
              cwd,
              userHome: config.userHome,
            }),
          );
          return;
        }

        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      // ---- Static Web UI SPA serving ----
      const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const hasHiddenSegment = cleanRel
        .split('/')
        .some((seg) => seg.startsWith('.') && seg !== '.well-known');
      const candidate = path.resolve(staticDir, cleanRel);
      const isAssetRequest =
        hasHiddenSegment ||
        pathname.startsWith('/assets/') ||
        (cleanRel !== 'index.html' && Boolean(path.extname(cleanRel)));
      let fileToServe: string | undefined;
      let fileStat: { mtimeMs: number; size: number } | undefined;

      if (!hasHiddenSegment && (candidate === staticDir || candidate.startsWith(staticDir + path.sep))) {
        try {
          const st = await stat(candidate);
          if (st.isFile()) {
            fileToServe = candidate;
            fileStat = st;
          }
        } catch {
          // fall through to 404 (for static assets) or SPA index.html (for client routes)
        }
      }

      if (!fileToServe && isAssetRequest) {
        res.writeHead(404, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end('Not found');
        return;
      }

      if (!fileToServe) {
        const indexPath = path.join(staticDir, 'index.html');
        try {
          const st = await stat(indexPath);
          if (st.isFile()) {
            fileToServe = indexPath;
            fileStat = st;
          }
        } catch {
          // No static build yet (dev mode)
        }
      }

      if (fileToServe && fileStat) {
        const ext = path.extname(fileToServe);
        const isHashedAsset = pathname.startsWith('/assets/') && fileToServe === candidate;
        const cacheControl = isHashedAsset
          ? 'public, max-age=31536000, immutable'
          : ext === '.html'
            ? 'no-cache, no-store, must-revalidate'
            : 'no-cache';
        const etag = `W/"${fileStat.size.toString(16)}-${Math.trunc(fileStat.mtimeMs).toString(16)}"`;
        const headers: Record<string, string> = {
          'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
          'Cache-Control': cacheControl,
          ETag: etag,
        };
        if (req.headers['if-none-match'] === etag && ext !== '.html') {
          res.writeHead(304, headers);
          res.end();
          return;
        }
        const entry = await getCachedStaticAsset(fileToServe, fileStat, ext);
        if (entry.gzip) {
          headers['Vary'] = 'Accept-Encoding';
          if (acceptsGzip(req)) {
            headers['Content-Encoding'] = 'gzip';
            headers['Content-Length'] = String(entry.gzip.length);
            res.writeHead(200, headers);
            res.end(method === 'HEAD' ? undefined : entry.gzip);
            return;
          }
        }
        const rawContent = entry.content ?? (await readFile(fileToServe));
        headers['Content-Length'] = String(rawContent.length);
        res.writeHead(200, headers);
        res.end(method === 'HEAD' ? undefined : rawContent);
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Graviton API server is running. Build packages/web or run Vite dev server.');
      }
    } catch (err) {
      if (err instanceof HttpError || err instanceof NoteConflictError) {
        await sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof SecretServiceError) {
        await sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof SshHostError) {
        await sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof SubagentBridgeError) {
        await sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      if (err instanceof GoogleSignInError) {
        await sendJson(res, err.statusCode, { error: err.message, status: err.status });
        return;
      }
      if (err instanceof ProfileRegistryError) {
        await sendJson(res, err.statusCode, { error: err.message });
        return;
      }
      await sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  const staticCache = new Map<string, StaticAssetCacheEntry>();
  let staticCacheBytes = 0;

  const getCachedStaticAsset = async (
    filePath: string,
    st: { mtimeMs: number; size: number },
    ext: string,
  ): Promise<StaticAssetCacheEntry> => {
    const existing = staticCache.get(filePath);
    if (existing && existing.mtimeMs === st.mtimeMs && existing.size === st.size) {
      staticCache.delete(filePath);
      staticCache.set(filePath, existing);
      return existing;
    }
    if (existing) {
      staticCacheBytes -= existing.bytes;
      staticCache.delete(filePath);
    }

    const content = await readFile(filePath);
    let gz: Buffer | undefined;
    if (GZIP_STATIC_EXTS.has(ext) && content.length > GZIP_MIN_BYTES) {
      try {
        gz = await gzipAsync(content);
      } catch {
        gz = undefined;
      }
    }
    // Keep only the gzipped buffer in RAM when available (drops ~75% duplicate uncompressed cache bytes).
    const entryBytes = gz ? gz.length : content.length;
    const entry: StaticAssetCacheEntry = {
      mtimeMs: st.mtimeMs,
      size: st.size,
      etag: `W/"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`,
      ...(gz ? { gzip: gz } : { content }),
      bytes: entryBytes,
    };

    if (entryBytes <= STATIC_CACHE_MAX_ENTRY_BYTES) {
      const prev = staticCache.get(filePath);
      if (prev) {
        staticCacheBytes -= prev.bytes;
        staticCache.delete(filePath);
      }
      staticCache.set(filePath, entry);
      staticCacheBytes += entryBytes;
      while (staticCache.size > STATIC_CACHE_MAX_ENTRIES || staticCacheBytes > STATIC_CACHE_MAX_BYTES) {
        const oldestKey = staticCache.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = staticCache.get(oldestKey);
        if (oldest) staticCacheBytes -= oldest.bytes;
        staticCache.delete(oldestKey);
      }
    }
    return entry;
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });

  const rejectUpgrade = (
    socket: import('node:stream').Duplex,
    status: number,
    reason: string,
    extraHeaders?: Record<string, string>,
  ): void => {
    try {
      const headerLines = [
        `HTTP/1.1 ${status} ${reason}`,
        'Connection: close',
        'Content-Type: text/plain; charset=utf-8',
        ...Object.entries(extraHeaders ?? {}).map(([k, v]) => `${k}: ${v}`),
        '',
        reason,
      ];
      socket.write(headerLines.join('\r\n'));
    } catch {
      // ignore write errors on closing sockets
    }
    socket.destroy();
  };

  server.on('upgrade', (req, socket, head) => {
    try {
      const url = parseRequestUrl(req);
      if (!url || url.pathname !== '/ws') {
        rejectUpgrade(socket, 404, 'Not Found');
        return;
      }
      if (!isSameOriginRequest(req, config.trustProxy)) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
      const authRes = authService.authorize(req);
      if (!authRes.authorized) {
        if (authRes.rateLimited) {
          rejectUpgrade(
            socket,
            429,
            'Too Many Requests',
            authRes.retryAfterSeconds ? { 'Retry-After': String(authRes.retryAfterSeconds) } : undefined,
          );
        } else {
          rejectUpgrade(socket, 401, 'Unauthorized');
        }
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        socketSessions.set(ws, authRes.sessionHash);
        wss.emit('connection', ws, req);
      });
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
    }
  });

  const socketAlive = new Map<WebSocket, boolean>();
  const socketTerminals = new Map<WebSocket, Set<string>>();

  const cleanupSocketResources = (ws: WebSocket): void => {
    sockets.delete(ws);
    if (sockets.size === 0) {
      systemMetricsService.stop();
    }
    socketSessions.delete(ws);
    socketAlive.delete(ws);
    const ownedTerminals = socketTerminals.get(ws);
    if (ownedTerminals) {
      socketTerminals.delete(ws);
      for (const termId of ownedTerminals) {
        terminalService.closeTerminal(termId);
      }
    }
  };

  const wsHeartbeatTimer = setInterval(() => {
    for (const ws of sockets) {
      if (socketAlive.get(ws) === false) {
        cleanupSocketResources(ws);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      socketAlive.set(ws, false);
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping();
        } catch {
          // ignore
        }
      }
    }
  }, 30_000);
  wsHeartbeatTimer.unref?.();

  let nextSocketId = 1;

  wss.on('connection', (ws) => {
    // Every window numbers its shells from 1, so keep each window's shells apart.
    const socketId = nextSocketId++;
    const terminalKey = (terminalId: string) => `${socketId}:${terminalId}`;
    sockets.add(ws);
    socketAlive.set(ws, true);
    const ownedTerminals = new Set<string>();
    socketTerminals.set(ws, ownedTerminals);
    const termBatches = new Map<
      string,
      { terminalId: string; stream: 'stdout' | 'stderr' | 'system'; data: string; timer: NodeJS.Timeout }
    >();

    const flushTermBatch = (terminalId: string) => {
      const batch = termBatches.get(terminalId);
      if (!batch) return;
      termBatches.delete(terminalId);
      clearTimeout(batch.timer);
      if (!batch.data || ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > WS_TERMINATE_BUFFERED_BYTES) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.send(
          JSON.stringify({
            type: 'terminal:output',
            terminalId: batch.terminalId,
            stream: batch.stream,
            data: batch.data,
          } satisfies ServerEvent),
        );
      } catch {
        // ignore
      }
    };

    const queueTermOutput = (
      terminalId: string,
      stream: 'stdout' | 'stderr' | 'system',
      data: string,
    ) => {
      if (!data || ws.readyState !== WebSocket.OPEN) return;
      const existing = termBatches.get(terminalId);
      if (existing && existing.stream !== stream) {
        flushTermBatch(terminalId);
      }
      const cur = termBatches.get(terminalId);
      if (cur) {
        cur.data += data;
        if (cur.data.length >= 64 * 1024) {
          flushTermBatch(terminalId);
        }
        return;
      }
      const timer = setTimeout(() => flushTermBatch(terminalId), TERMINAL_BATCH_MS);
      timer.unref?.();
      termBatches.set(terminalId, { terminalId, stream, data, timer });
    };

    const clearAllTermBatches = () => {
      for (const batch of termBatches.values()) {
        clearTimeout(batch.timer);
      }
      termBatches.clear();
    };

    try {
      ws.send(JSON.stringify({ type: 'connected', runtime } satisfies ServerEvent));
    } catch {
      // ignore
    }

    systemMetricsService.start();
    void systemMetricsService
      .getSnapshot()
      .then((resources) => {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'system:resources', resources } satisfies ServerEvent));
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        // ignore transient sampling errors
      });

    ws.on('error', () => {
      clearAllTermBatches();
      cleanupSocketResources(ws);
    });

    ws.on('pong', () => {
      socketAlive.set(ws, true);
    });

    ws.on('message', (raw) => {
      socketAlive.set(ws, true);
      try {
        const msg = JSON.parse(raw.toString('utf8')) as ClientEvent;
        if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                type: 'pong',
                ...(typeof msg.ts === 'number' ? { ts: msg.ts } : {}),
              } satisfies ServerEvent),
            );
          }
          return;
        }
        if (msg.type === 'terminal:exec') {
          const key = terminalKey(msg.terminalId);
          ownedTerminals.add(key);
          terminalService.exec(
            key,
            msg.cwd || config.defaultCwd,
            msg.command,
            (stream, data) => {
              queueTermOutput(msg.terminalId, stream, data);
            },
            (code) => {
              flushTermBatch(msg.terminalId);
              if (ws.readyState === WebSocket.OPEN) {
                try {
                  ws.send(
                    JSON.stringify({
                      type: 'terminal:exit',
                      terminalId: msg.terminalId,
                      code,
                      cwd: terminalService.getCwd(key),
                    } satisfies ServerEvent),
                  );
                } catch {
                  // ignore
                }
              }
            },
          );
        } else if (msg.type === 'terminal:kill') {
          flushTermBatch(msg.terminalId);
          const key = terminalKey(msg.terminalId);
          if (msg.close) terminalService.closeTerminal(key);
          else terminalService.kill(key);
        }
      } catch {
        // Ignore malformed client messages
      }
    });

    ws.on('close', () => {
      clearAllTermBatches();
      cleanupSocketResources(ws);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(config.port, config.host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : config.port;
  runtime.serverPort = actualPort;
  actualPortRef.value = actualPort;

  if (!isLoopbackHost(config.host) && !authService.enabled) {
    console.warn(
      `[Graviton] WARNING: Listening on non-loopback address ${config.host}:${actualPort} without GRAVITON_PASSWORD configured. Remote callers have full terminal and workspace access.`,
    );
  }

  console.log(
    `[Graviton] listening on http://${config.host}:${actualPort} (agy=${runtime.agyInstalled ? runtime.agyVersion ?? 'installed' : 'not found'})`,
  );

  // Non-blocking startup auto-fetch of OpenAI-compatible `/models` when enabled.
  if (openaiBaseUrl && openaiAutoFetchModels && (openaiEnabled || authMethod === 'openai-compatible')) {
    void autoFetchOpenAiCatalog(6_000).then((updated) => {
      if (updated && !serverAbort.signal.aborted) {
        runtime = attachProfileMeta(runtime);
        runtime.serverPort = actualPortRef.value ?? runtime.serverPort;
        broadcast({ type: 'connected', runtime });
      }
    });
  }

  return {
    server,
    wss,
    port: actualPort,
    host: config.host,
    secretBridge,
    sshHostService,
    sshBridge,
    subagentBridge,
    subagentService,
    builtinMcpHttp,
    nativeSwarmService,
    close: async () => {
      serverAbort.abort();
      clearInterval(wsHeartbeatTimer);
      for (const timer of swarmBroadcastTimers.values()) {
        clearTimeout(timer);
      }
      swarmBroadcastTimers.clear();
      nativeSwarmService.dispose();
      systemMetricsService.dispose();
      telemetryService.dispose();
      updateService.dispose();
      authService.clearSessions();
      await subagentService.dispose();
      await subagentBridge.close();
      await builtinMcpHttp.close();
      secretService.dispose();
      await secretBridge.close();
      await sshBridge.close();
      terminalService.dispose();
      await googleSignIn.dispose();
      await claudeProvider.dispose();
      await claudeDriver.dispose();
      await driver.dispose();
      await openaiBridge.close();
      await sessionManager.flush();
      await runtimePersistQueue;
      staticCache.clear();
      staticCacheBytes = 0;
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// Direct invocation support (`tsx watch src/index.ts`)
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  void startServer();
}
