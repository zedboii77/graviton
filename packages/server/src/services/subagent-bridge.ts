import { execFile } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  DEFAULT_AUTO_COMPACTION_SETTINGS,
  computeEffectiveCompactionBudget,
  stripOpenAiModelPrefix,
  toOpenAiModelId,
  type AutoCompactionSettings,
  type ContextUsage,
  type ExecutionMode,
  type ModelDescriptor,
  type PermissionOption,
  type PermissionRequest,
  type ReasoningEffort,
  type SteeredMessage,
  type SubagentActivity,
  type SubagentBoardEntry,
  type SubagentBridgeConfig,
  type SubagentBridgeStatus,
  type SubagentModelProvider,
  type SubagentPreset,
  type SubagentUsageRecord,
  type SubagentWorkerDetail,
  type SubagentWorkerTurn,
  type SubagentWorkspaceMode,
  type SwarmBoardMessage,
  type SwarmPresetOption,
  type SwarmWorker,
  type SwarmWorkerDetail,
  type SwarmWorkerStatus,
  type TokenUsage,
  type ToolCallItem,
} from '@graviton/shared';
import type { CliDriver } from '../drivers/types.js';
import {
  getOpenAiModelContextWindow,
  getOpenAiProviderDisplayName,
  isOpenAiProviderEnabled,
  normalizeOpenAiModelCatalog,
  validateOpenAiProviderConfig,
  type OpenAiProviderConfig,
  type OpenAiSessionUsageMeta,
} from './openai-bridge.js';
import { classifyContextOverflowError } from './compaction-service.js';
import type { AcpStdioMcpServerSpec } from './secret-service.js';

const execFileAsync = promisify(execFile);

export const SUBAGENT_MIN_CONCURRENT = 1;
export const SUBAGENT_MAX_CONCURRENT = 8;
export const SUBAGENT_DEFAULT_CONCURRENT = 4;
export const SUBAGENT_MIN_TIMEOUT_MS = 5_000;
export const SUBAGENT_MAX_TIMEOUT_MS = 1_800_000;
export const SUBAGENT_DEFAULT_TIMEOUT_MS = 300_000;
/** Per-call wait ceiling safely below the 3-minute MCP client tool deadline. */
export const SUBAGENT_MCP_SAFE_WAIT_MS = 110_000;
export const SUBAGENT_MAX_PRESETS = 24;
export const SUBAGENT_MAX_BOARD_ENTRIES = 60;
export const SUBAGENT_MAX_RESPONSE_CHARS = 48_000;
export const SUBAGENT_MAX_THINKING_CHARS = 24_000;
/** Hard cap for a single unified `git diff` payload returned to the Swarm UI. */
export const SUBAGENT_MAX_GIT_DIFF_CHARS = 64_000;
/** Debounce window for atomic swarm state persistence (ms). */
export const SWARM_PERSIST_DEBOUNCE_MS = 250;
/** Turns kept per worker when persisting swarm state to disk. */
export const SWARM_PERSISTED_TURNS = 12;
const SWARM_STATE_VERSION = 1;
const SWARM_TITLE_MAX_CHARS = 160;
const SWARM_MESSAGE_MAX_CHARS = 4_000;
const SWARM_BRIEF_MAX_CHARS = 1_200;
const SWARM_PERSISTED_DIFF_MAX_CHARS = 8_000;

export const SUBAGENT_WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
export const SUBAGENT_PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const RESERVED_WORKER_NAMES = new Set(['all', 'coordinator']);
const RESERVED_PRESET_IDS = new Set(['default', 'all']);
const VALID_EFFORTS: ReadonlySet<ReasoningEffort> = new Set([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);
const VALID_WORKSPACES: ReadonlySet<SubagentWorkspaceMode> = new Set(['inherit', 'worktree']);
const VALID_MODEL_PROVIDERS: ReadonlySet<SubagentModelProvider> = new Set([
  'google',
  'openai-compatible',
]);

export interface PrimaryModelsInfo {
  ready: boolean;
  label: string;
  issue?: string;
  models: ModelDescriptor[];
}

function normalizeModelProvider(raw: unknown): SubagentModelProvider | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase() as SubagentModelProvider;
  return VALID_MODEL_PROVIDERS.has(clean) ? clean : undefined;
}

export const DEFAULT_SUBAGENT_BRIDGE_CONFIG: SubagentBridgeConfig = {
  enabled: false,
  defaultModel: '',
  defaultWorkspace: 'worktree',
  presets: [],
  maxConcurrent: SUBAGENT_DEFAULT_CONCURRENT,
  defaultTimeoutMs: SUBAGENT_DEFAULT_TIMEOUT_MS,
  autoCleanup: true,
};

export class SubagentBridgeError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'SubagentBridgeError';
  }
}

export function isSubagentSlotId(sessionId: string): boolean {
  return sessionId.startsWith('sub:');
}

function normalizeEffort(raw: unknown): ReasoningEffort | undefined {
  if (typeof raw !== 'string') return undefined;
  const clean = raw.trim().toLowerCase() as ReasoningEffort;
  return VALID_EFFORTS.has(clean) ? clean : undefined;
}

function normalizeWorkspace(
  raw: unknown,
  fallback: SubagentWorkspaceMode = 'worktree',
): SubagentWorkspaceMode {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase() as SubagentWorkspaceMode;
    if (VALID_WORKSPACES.has(clean)) return clean;
  }
  return fallback;
}

function cleanModelId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripOpenAiModelPrefix(raw.trim()).slice(0, 200);
}

/** Permissive sanitizer for loading persisted settings from runtime.json. */
export function sanitizeSubagentBridgeConfig(raw: unknown): SubagentBridgeConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_SUBAGENT_BRIDGE_CONFIG, presets: [] };
  }
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const defaultModel = cleanModelId(obj.defaultModel);
  const defaultProvider = normalizeModelProvider(obj.defaultProvider);
  const defaultEffort = normalizeEffort(obj.defaultEffort);
  const defaultWorkspace = normalizeWorkspace(obj.defaultWorkspace, 'worktree');
  const maxConcurrent =
    typeof obj.maxConcurrent === 'number' && Number.isFinite(obj.maxConcurrent)
      ? Math.max(
          SUBAGENT_MIN_CONCURRENT,
          Math.min(SUBAGENT_MAX_CONCURRENT, Math.round(obj.maxConcurrent)),
        )
      : SUBAGENT_DEFAULT_CONCURRENT;
  const defaultTimeoutMs =
    typeof obj.defaultTimeoutMs === 'number' && Number.isFinite(obj.defaultTimeoutMs)
      ? Math.max(
          SUBAGENT_MIN_TIMEOUT_MS,
          Math.min(SUBAGENT_MAX_TIMEOUT_MS, Math.round(obj.defaultTimeoutMs)),
        )
      : SUBAGENT_DEFAULT_TIMEOUT_MS;
  const autoCleanup = obj.autoCleanup !== false;

  const presets: SubagentPreset[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(obj.presets)) {
    for (const item of obj.presets) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const p = item as Record<string, unknown>;
      const id = typeof p.id === 'string' ? p.id.trim().toLowerCase() : '';
      const model = cleanModelId(p.model);
      if (!id || !SUBAGENT_PRESET_ID_RE.test(id) || RESERVED_PRESET_IDS.has(id) || seenIds.has(id)) {
        continue;
      }
      if (!model) continue;
      seenIds.add(id);
      const label =
        typeof p.label === 'string' && p.label.trim()
          ? p.label.trim().slice(0, 64)
          : id;
      const effort = normalizeEffort(p.effort);
      const provider = normalizeModelProvider(p.provider);
      const workspace =
        typeof p.workspace === 'string' &&
        VALID_WORKSPACES.has(p.workspace.trim().toLowerCase() as SubagentWorkspaceMode)
          ? (p.workspace.trim().toLowerCase() as SubagentWorkspaceMode)
          : undefined;
      const systemPrompt =
        typeof p.systemPrompt === 'string' && p.systemPrompt.trim()
          ? p.systemPrompt.trim().slice(0, 2_000)
          : undefined;
      presets.push({
        id,
        label,
        model,
        ...(provider ? { provider } : {}),
        ...(effort ? { effort } : {}),
        ...(workspace ? { workspace } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
      });
      if (presets.length >= SUBAGENT_MAX_PRESETS) break;
    }
  }

  return {
    enabled,
    defaultModel,
    ...(defaultProvider ? { defaultProvider } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    defaultWorkspace,
    presets,
    maxConcurrent,
    defaultTimeoutMs,
    autoCleanup,
  };
}

/** Strict validator for PUT /api/runtime/subagents. */
export function validateSubagentBridgeConfig(
  raw: unknown,
  openAiConfig?: OpenAiProviderConfig,
  primaryModels?: PrimaryModelsInfo,
): SubagentBridgeConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SubagentBridgeError(400, 'Subagent configuration must be a JSON object.');
  }
  const obj = raw as Record<string, unknown>;

  const enabled = obj.enabled === true;
  const defaultModel = cleanModelId(obj.defaultModel);
  let defaultProvider: SubagentModelProvider | undefined;
  if (obj.defaultProvider !== undefined && obj.defaultProvider !== '') {
    defaultProvider = normalizeModelProvider(obj.defaultProvider);
    if (!defaultProvider) {
      throw new SubagentBridgeError(
        400,
        `Invalid defaultProvider '${String(obj.defaultProvider)}'. Must be 'google' or 'openai-compatible'.`,
      );
    }
  }
  const defaultEffort = obj.defaultEffort !== undefined && obj.defaultEffort !== ''
    ? normalizeEffort(obj.defaultEffort)
    : undefined;
  if (obj.defaultEffort !== undefined && obj.defaultEffort !== '' && !defaultEffort) {
    throw new SubagentBridgeError(400, `Invalid defaultEffort '${String(obj.defaultEffort)}'.`);
  }

  let defaultWorkspace: SubagentWorkspaceMode = 'worktree';
  if (obj.defaultWorkspace !== undefined) {
    if (
      typeof obj.defaultWorkspace !== 'string' ||
      !VALID_WORKSPACES.has(obj.defaultWorkspace.trim().toLowerCase() as SubagentWorkspaceMode)
    ) {
      throw new SubagentBridgeError(400, "defaultWorkspace must be 'worktree' or 'inherit'.");
    }
    defaultWorkspace = obj.defaultWorkspace.trim().toLowerCase() as SubagentWorkspaceMode;
  }

  let maxConcurrent = SUBAGENT_DEFAULT_CONCURRENT;
  if (obj.maxConcurrent !== undefined) {
    if (
      typeof obj.maxConcurrent !== 'number' ||
      !Number.isInteger(obj.maxConcurrent) ||
      obj.maxConcurrent < SUBAGENT_MIN_CONCURRENT ||
      obj.maxConcurrent > SUBAGENT_MAX_CONCURRENT
    ) {
      throw new SubagentBridgeError(
        400,
        `maxConcurrent must be an integer between ${SUBAGENT_MIN_CONCURRENT} and ${SUBAGENT_MAX_CONCURRENT}.`,
      );
    }
    maxConcurrent = obj.maxConcurrent;
  }

  let defaultTimeoutMs = SUBAGENT_DEFAULT_TIMEOUT_MS;
  if (obj.defaultTimeoutMs !== undefined) {
    if (
      typeof obj.defaultTimeoutMs !== 'number' ||
      !Number.isInteger(obj.defaultTimeoutMs) ||
      obj.defaultTimeoutMs < SUBAGENT_MIN_TIMEOUT_MS ||
      obj.defaultTimeoutMs > SUBAGENT_MAX_TIMEOUT_MS
    ) {
      throw new SubagentBridgeError(
        400,
        `defaultTimeoutMs must be an integer between ${SUBAGENT_MIN_TIMEOUT_MS} and ${SUBAGENT_MAX_TIMEOUT_MS}.`,
      );
    }
    defaultTimeoutMs = obj.defaultTimeoutMs;
  }

  const autoCleanup = obj.autoCleanup !== false;

  const catalog = openAiConfig ? normalizeOpenAiModelCatalog(openAiConfig) : [];
  const catalogIds = new Set(catalog.map((m) => m.id));
  if (openAiConfig?.model) catalogIds.add(stripOpenAiModelPrefix(openAiConfig.model));
  const googleIds = new Set(
    (primaryModels?.models ?? [])
      .filter((m) => m.provider !== 'openai-compatible')
      .map((m) => m.id),
  );
  const googleReady = Boolean(primaryModels?.ready && googleIds.size > 0);
  const customReady = Boolean(
    openAiConfig && isOpenAiProviderEnabled(openAiConfig) && validateOpenAiProviderConfig(openAiConfig) === null,
  );
  const hasAnyCatalog = catalogIds.size > 0 || googleIds.size > 0;

  const validateModelRef = (
    model: string,
    explicitProvider: SubagentModelProvider | undefined,
    contextLabel: string,
  ): SubagentModelProvider | undefined => {
    if (!enabled) return explicitProvider;
    if (explicitProvider === 'google') {
      if (!googleReady) {
        throw new SubagentBridgeError(
          400,
          `${contextLabel} uses Google model '${model}', but primary Google sign-in is not ready.`,
        );
      }
      if (!googleIds.has(model)) {
        throw new SubagentBridgeError(
          400,
          `${contextLabel} Google model '${model}' is not in the available primary Google models.`,
        );
      }
      return 'google';
    }
    if (explicitProvider === 'openai-compatible') {
      if (catalogIds.size > 0 && !catalogIds.has(model)) {
        throw new SubagentBridgeError(
          400,
          `${contextLabel} model '${model}' is not in the configured Custom Provider catalog.`,
        );
      }
      return 'openai-compatible';
    }
    if (catalogIds.has(model)) return 'openai-compatible';
    if (googleReady && googleIds.has(model)) return 'google';
    if (hasAnyCatalog) {
      throw new SubagentBridgeError(
        400,
        `${contextLabel} model '${model}' is not in the configured Custom Provider catalog${googleReady ? ' or primary Google models' : ''}.`,
      );
    }
    return undefined;
  };

  const presets: SubagentPreset[] = [];
  const seenIds = new Set<string>();
  if (obj.presets !== undefined) {
    if (!Array.isArray(obj.presets)) {
      throw new SubagentBridgeError(400, 'presets must be an array.');
    }
    if (obj.presets.length > SUBAGENT_MAX_PRESETS) {
      throw new SubagentBridgeError(400, `At most ${SUBAGENT_MAX_PRESETS} presets are supported.`);
    }
    for (let i = 0; i < obj.presets.length; i += 1) {
      const item = obj.presets[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new SubagentBridgeError(400, `presets[${i}] must be an object.`);
      }
      const p = item as Record<string, unknown>;
      const id = typeof p.id === 'string' ? p.id.trim().toLowerCase() : '';
      if (!SUBAGENT_PRESET_ID_RE.test(id)) {
        throw new SubagentBridgeError(
          400,
          `presets[${i}].id '${id}' must be a lowercase slug (a-z, 0-9, -, _).`,
        );
      }
      if (RESERVED_PRESET_IDS.has(id)) {
        throw new SubagentBridgeError(400, `presets[${i}].id '${id}' is reserved.`);
      }
      if (seenIds.has(id)) {
        throw new SubagentBridgeError(400, `Duplicate preset ID '${id}'.`);
      }
      seenIds.add(id);

      const label = typeof p.label === 'string' ? p.label.trim().slice(0, 64) : '';
      if (!label) {
        throw new SubagentBridgeError(400, `presets[${i}].label is required.`);
      }

      const model = cleanModelId(p.model);
      if (!model) {
        throw new SubagentBridgeError(400, `presets[${i}].model is required.`);
      }

      let explicitPresetProvider: SubagentModelProvider | undefined;
      if (p.provider !== undefined && p.provider !== '') {
        explicitPresetProvider = normalizeModelProvider(p.provider);
        if (!explicitPresetProvider) {
          throw new SubagentBridgeError(
            400,
            `presets[${i}].provider '${String(p.provider)}' must be 'google' or 'openai-compatible'.`,
          );
        }
      }
      const resolvedPresetProvider = validateModelRef(
        model,
        explicitPresetProvider,
        `Preset '${id}'`,
      );

      let effort: ReasoningEffort | undefined;
      if (p.effort !== undefined && p.effort !== '') {
        effort = normalizeEffort(p.effort);
        if (!effort) {
          throw new SubagentBridgeError(
            400,
            `presets[${i}].effort '${String(p.effort)}' is invalid.`,
          );
        }
      }

      let workspace: SubagentWorkspaceMode | undefined;
      if (p.workspace !== undefined && p.workspace !== '') {
        if (
          typeof p.workspace !== 'string' ||
          !VALID_WORKSPACES.has(p.workspace.trim().toLowerCase() as SubagentWorkspaceMode)
        ) {
          throw new SubagentBridgeError(
            400,
            `presets[${i}].workspace must be 'worktree', 'inherit', or omitted to use defaultWorkspace.`,
          );
        }
        workspace = p.workspace.trim().toLowerCase() as SubagentWorkspaceMode;
      }

      const systemPrompt =
        typeof p.systemPrompt === 'string' && p.systemPrompt.trim()
          ? p.systemPrompt.trim().slice(0, 2_000)
          : undefined;

      presets.push({
        id,
        label,
        model,
        ...(resolvedPresetProvider ? { provider: resolvedPresetProvider } : {}),
        ...(effort ? { effort } : {}),
        ...(workspace ? { workspace } : {}),
        ...(systemPrompt ? { systemPrompt } : {}),
      });
    }
  }

  let effectiveDefaultModel = defaultModel;
  let effectiveDefaultProvider = defaultProvider;
  if (enabled) {
    if (!effectiveDefaultModel && customReady && openAiConfig?.model) {
      effectiveDefaultModel = stripOpenAiModelPrefix(openAiConfig.model);
      effectiveDefaultProvider = 'openai-compatible';
    } else if (!effectiveDefaultModel && googleReady && primaryModels?.models[0]) {
      effectiveDefaultModel = primaryModels.models[0].id;
      effectiveDefaultProvider = 'google';
    }
    if (!effectiveDefaultModel) {
      throw new SubagentBridgeError(
        400,
        'Choose a default worker model before enabling the Subagent Bridge.',
      );
    }
    effectiveDefaultProvider = validateModelRef(
      effectiveDefaultModel,
      effectiveDefaultProvider,
      'defaultModel',
    );
  }

  return {
    enabled,
    defaultModel: effectiveDefaultModel,
    ...(effectiveDefaultProvider ? { defaultProvider: effectiveDefaultProvider } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    defaultWorkspace,
    presets,
    maxConcurrent,
    defaultTimeoutMs,
    autoCleanup,
  };
}

// ---------------------------------------------------------------------------
// Git Worktree Manager
// ---------------------------------------------------------------------------

function safeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (upper === 'GRAVITON_PASSWORD' || upper === 'GRAVITON_PASSWORD_FILE') continue;
    env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  return env;
}

async function runGit(
  cwd: string,
  args: string[],
  timeoutMs = 20_000,
  maxBuffer = 4 * 1024 * 1024,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer,
      env: safeGitEnv(),
    });
    return { ok: true, stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : e.message ?? '',
    };
  }
}

function sanitizePathSlug(input: string, fallback = 'item'): string {
  const clean = input.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return clean && clean !== '.' && clean !== '..' ? clean : fallback;
}

/**
 * Collision-resistant, traversal-safe filename segment for a parent session ID.
 * `../evil` -> `evil-<hash>` and never escapes the swarm state directory.
 */
function safeSegment(input: string, fallback = 'session'): string {
  const raw = typeof input === 'string' ? input.trim() : '';
  const clean = raw.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 96);
  if (!clean || clean === '.' || clean === '..') return fallback;
  if (clean === raw) return clean;
  const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `${clean.slice(0, 80)}-${hash}`;
}

export interface CreatedWorktree {
  worktreePath: string;
  workerCwd: string;
  branch: string;
  repoRoot: string;
  baseCommit: string;
  baseDirty: boolean;
}

export interface WorktreeGitSummary {
  branch?: string;
  changedFiles: string[];
  diffStat?: string;
  /** Unified `git diff <baseCommit>` output (only populated when `includeDiff` is requested). */
  diff?: string;
}

export class WorktreeManager {
  readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = path.resolve(dataDir, 'worktrees');
  }

  private assertInsideRoot(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    if (resolved !== this.rootDir && !resolved.startsWith(`${this.rootDir}${path.sep}`)) {
      throw new SubagentBridgeError(400, 'Worktree path escaped managed worktrees root.');
    }
    return resolved;
  }

  async createWorktree(
    parentSessionId: string,
    parentCwd: string,
    workerName: string,
  ): Promise<CreatedWorktree> {
    const inside = await runGit(parentCwd, ['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      throw new SubagentBridgeError(
        400,
        "Workspace is not a git repository; re-spawn this worker with workspace: 'inherit'.",
      );
    }

    const topRes = await runGit(parentCwd, ['rev-parse', '--show-toplevel']);
    if (!topRes.ok || !topRes.stdout.trim()) {
      throw new SubagentBridgeError(
        400,
        "Unable to resolve git repository root; re-spawn with workspace: 'inherit'.",
      );
    }
    const repoRoot = path.resolve(topRes.stdout.trim());

    const headRes = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD']);
    if (!headRes.ok || !headRes.stdout.trim()) {
      throw new SubagentBridgeError(
        400,
        "Git repository has no HEAD commit yet; create an initial commit or use workspace: 'inherit'.",
      );
    }
    const baseCommit = headRes.stdout.trim();

    const dirtyRes = await runGit(repoRoot, ['status', '--porcelain']);
    const baseDirty = dirtyRes.ok && dirtyRes.stdout.trim().length > 0;

    const parentSlug = sanitizePathSlug(parentSessionId, 'session');
    const workerSlug = sanitizePathSlug(workerName, 'worker');
    const shortId = randomBytes(3).toString('hex');
    const branch = `graviton/sub-${workerSlug}-${shortId}`;

    const parentDir = this.assertInsideRoot(path.join(this.rootDir, parentSlug));
    await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });

    let worktreePath = this.assertInsideRoot(path.join(parentDir, workerSlug));
    try {
      await fs.access(worktreePath);
      worktreePath = this.assertInsideRoot(path.join(parentDir, `${workerSlug}-${shortId}`));
    } catch {
      // Path does not exist yet — ideal
    }

    const addRes = await runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, 'HEAD']);
    if (!addRes.ok) {
      throw new SubagentBridgeError(
        500,
        `Failed to create git worktree: ${addRes.stderr.trim() || addRes.stdout.trim() || 'unknown error'}`,
      );
    }

    // Automatically symlink top-level `node_modules` when present and gitignored in the parent repo,
    // so Node/TypeScript/test runners work inside isolated worktrees out of the box.
    try {
      const parentNodeModules = path.join(repoRoot, 'node_modules');
      const wtNodeModules = path.join(worktreePath, 'node_modules');
      const [parentStat, wtStat] = await Promise.all([
        fs.lstat(parentNodeModules).catch(() => null),
        fs.lstat(wtNodeModules).catch(() => null),
      ]);
      if (parentStat && !wtStat) {
        const ignored = await runGit(repoRoot, ['check-ignore', '-q', 'node_modules']);
        if (ignored.ok) {
          await fs.symlink(parentNodeModules, wtNodeModules, 'dir');
        }
      }
    } catch {
      // Non-fatal: worktree still works without auto-symlinked node_modules
    }

    const relCwd = path.relative(repoRoot, path.resolve(parentCwd));
    const workerCwd =
      relCwd && !relCwd.startsWith('..') && !path.isAbsolute(relCwd)
        ? path.join(worktreePath, relCwd)
        : worktreePath;

    return {
      worktreePath,
      workerCwd,
      branch,
      repoRoot,
      baseCommit,
      baseDirty,
    };
  }

  async inspectGitSummary(
    worktreePath: string,
    branch?: string,
    baseCommit?: string,
    includeDiff = false,
  ): Promise<WorktreeGitSummary> {
    try {
      await fs.access(worktreePath);
    } catch {
      return { ...(branch ? { branch } : {}), changedFiles: [] };
    }

    const baseRef = baseCommit || 'HEAD';
    const [statusRes, namesRes, statRes, diffRes] = await Promise.all([
      runGit(worktreePath, ['status', '--porcelain']),
      runGit(worktreePath, ['diff', '--name-only', baseRef]),
      runGit(worktreePath, ['diff', '--stat', baseRef]),
      includeDiff
        ? runGit(worktreePath, ['diff', baseRef], 20_000, 2 * 1024 * 1024)
        : Promise.resolve({ ok: false, stdout: '', stderr: '' }),
    ]);

    const changedSet = new Set<string>();
    const untracked: string[] = [];

    if (namesRes.ok) {
      for (const line of namesRes.stdout.split(/\r?\n/)) {
        const file = line.trim();
        if (file) changedSet.add(file);
      }
    }

    // Detect auto-symlinked `node_modules` so `.gitignore`'s trailing-slash `node_modules/` pattern
    // never pollutes `changedFiles` / `diffStat` with an untracked symlink entry.
    let skipSymlinkedNodeModules = false;
    try {
      const nmStat = await fs.lstat(path.join(worktreePath, 'node_modules'));
      if (nmStat.isSymbolicLink()) skipSymlinkedNodeModules = true;
    } catch {
      // no node_modules entry
    }

    if (statusRes.ok) {
      for (const line of statusRes.stdout.split(/\r?\n/)) {
        if (line.length < 4) continue;
        const code = line.slice(0, 2);
        let file = line.slice(3).trim();
        const renameIdx = file.indexOf(' -> ');
        if (renameIdx >= 0) file = file.slice(renameIdx + 4).trim();
        if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1);
        if (!file) continue;
        if (code === '??' && file === 'node_modules' && skipSymlinkedNodeModules) continue;
        changedSet.add(file);
        if (code === '??') untracked.push(file);
      }
    }

    const diffStatParts: string[] = [];
    if (statRes.ok && statRes.stdout.trim()) {
      diffStatParts.push(statRes.stdout.trim());
    }
    if (untracked.length > 0) {
      diffStatParts.push(
        `Untracked (${untracked.length}): ${untracked.slice(0, 12).join(', ')}${untracked.length > 12 ? '…' : ''}`,
      );
    }
    const diffStat = diffStatParts.length > 0 ? diffStatParts.join('\n') : undefined;

    let diff: string | undefined;
    if (includeDiff) {
      const rawDiff = diffRes.ok ? diffRes.stdout.trimEnd() : '';
      const untrackedNote =
        untracked.length > 0
          ? `Untracked files:\n${untracked
              .slice(0, 24)
              .map((f) => `- ${f}`)
              .join('\n')}${untracked.length > 24 ? `\n- … ${untracked.length - 24} more` : ''}`
          : '';
      const joined = [rawDiff, untrackedNote].filter((part) => part.length > 0).join('\n\n');
      if (joined) {
        diff =
          joined.length > SUBAGENT_MAX_GIT_DIFF_CHARS
            ? `${joined.slice(0, SUBAGENT_MAX_GIT_DIFF_CHARS)}\n... (diff truncated)`
            : joined;
      }
    }

    return {
      ...(branch ? { branch } : {}),
      changedFiles: [...changedSet],
      ...(diffStat ? { diffStat } : {}),
      ...(diff ? { diff } : {}),
    };
  }

  async removeWorktree(
    repoRoot: string | undefined,
    worktreePath: string,
    branch?: string,
    deleteBranch = false,
  ): Promise<{ removedWorktree: boolean; deletedBranch: boolean }> {
    const safePath = this.assertInsideRoot(worktreePath);
    const pathExists = async (target: string): Promise<boolean> => {
      try {
        await fs.lstat(target);
        return true;
      } catch {
        return false;
      }
    };

    // Retry cleanup briefly in case a just-terminated worker subprocess is still releasing handles.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (repoRoot) {
        await runGit(repoRoot, ['worktree', 'remove', '--force', safePath]);
      }
      if (await pathExists(safePath)) {
        await fs.rm(safePath, { recursive: true, force: true }).catch(() => undefined);
      }
      if (repoRoot) {
        await runGit(repoRoot, ['worktree', 'prune']);
      }
      if (!(await pathExists(safePath))) break;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }

    const removedWorktree = !(await pathExists(safePath));

    let deletedBranch = false;
    if (deleteBranch && repoRoot && branch) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const del = await runGit(repoRoot, ['branch', '-D', branch]);
        if (del.ok) {
          deletedBranch = true;
          break;
        }
        // Check if branch is already gone; otherwise prune & retry once.
        const exists = await runGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${branch}`]);
        if (!exists.ok) {
          deletedBranch = true;
          break;
        }
        await runGit(repoRoot, ['worktree', 'prune']);
        await new Promise((r) => setTimeout(r, 150));
      }
    }

    // Best-effort cleanup of empty parent folder
    const parentDir = path.dirname(safePath);
    if (parentDir !== this.rootDir && parentDir.startsWith(`${this.rootDir}${path.sep}`)) {
      await fs.rmdir(parentDir).catch(() => undefined);
    }

    return { removedWorktree, deletedBranch };
  }

  /** Prune orphaned worktree directories left behind by a prior server process. */
  async pruneOrphans(activeWorktreePaths: ReadonlySet<string> = new Set()): Promise<number> {
    let pruned = 0;
    const parentDirs = await fs.readdir(this.rootDir, { withFileTypes: true }).catch(() => []);
    const reposToPrune = new Set<string>();

    for (const parentEntry of parentDirs) {
      if (!parentEntry.isDirectory()) continue;
      const parentPath = path.join(this.rootDir, parentEntry.name);
      const workers = await fs.readdir(parentPath, { withFileTypes: true }).catch(() => []);
      for (const workerEntry of workers) {
        const wtPath = path.resolve(parentPath, workerEntry.name);
        if (activeWorktreePaths.has(wtPath)) continue;

        // Inspect .git pointer file to find the parent repo so git worktree prune cleans metadata too
        try {
          const dotGit = await fs.readFile(path.join(wtPath, '.git'), 'utf8');
          const match = dotGit.match(/^gitdir:\s*(.+)$/m);
          if (match?.[1]) {
            const gitDir = path.resolve(wtPath, match[1].trim());
            const marker = `${path.sep}.git${path.sep}worktrees${path.sep}`;
            const idx = gitDir.indexOf(marker);
            if (idx > 0) {
              reposToPrune.add(gitDir.slice(0, idx));
            }
          }
        } catch {
          // Missing or unreadable .git pointer
        }

        await fs.rm(wtPath, { recursive: true, force: true }).catch(() => undefined);
        pruned += 1;
      }
      await fs.rmdir(parentPath).catch(() => undefined);
    }

    for (const repoRoot of reposToPrune) {
      await runGit(repoRoot, ['worktree', 'prune']).catch(() => undefined);
    }

    return pruned;
  }
}

// ---------------------------------------------------------------------------
// SubagentBridgeService
// ---------------------------------------------------------------------------

interface ManagedWorker {
  id: string;
  slotId: string;
  cliConversationId?: string;
  parentSessionId: string;
  parentTurnId?: string;
  parentCwd: string;
  name: string;
  role: string;
  presetId: string;
  modelProvider: SubagentModelProvider;
  providerName: string;
  model: string;
  /** Original spawn brief, reused by `respawnWorkerFromUi` and persisted across restarts. */
  brief: string;
  effort?: ReasoningEffort;
  systemPrompt?: string;
  workspaceMode: SubagentWorkspaceMode;
  workerCwd: string;
  worktreePath?: string;
  worktreeBranch?: string;
  repoRoot?: string;
  baseCommit?: string;
  baseDirty?: boolean;
  /** `stopped` is a UI-only state for workers restored from disk after a server restart. */
  status: SubagentActivity['status'] | 'stopped';
  killed: boolean;
  steering?: boolean;
  waitingForPermission: boolean;
  /** Steers staged while this worker is awaiting a permission approval. */
  pendingSteers?: Array<{ turn: SubagentWorkerTurn; message: SteeredMessage }>;
  flushingSteers?: boolean;
  currentStep?: string;
  summary?: string;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  toolCallCount: number;
  /** Committed usage from completed turns. */
  usage: TokenUsage;
  /** Live in-flight token usage accumulated during the currently running turn (zeroed on turn complete). */
  liveUsage: TokenUsage;
  /** Latest known context-window occupancy for this worker. */
  contextUsage?: ContextUsage;
  /** Number of auto-compactions completed on this worker. */
  compactionCount: number;
  lastCompactedTurnCount?: number;
  compactionFailures: number;
  turns: SubagentWorkerTurn[];
  /** Number of turns already returned to the coordinator via `subagent_wait`. */
  lastCollectedTurn: number;
  gitSummary?: WorktreeGitSummary;
  activeTurnPromise?: Promise<void>;
  lastProgressEmitAt: number;
}

interface Waiter {
  targetIds: Set<string>;
  mode: 'all' | 'any';
  resolve: (reason: 'completed' | 'canceled' | 'timeout') => void;
  timer: NodeJS.Timeout;
}

interface ParentSwarmState {
  title?: string;
  board: SubagentBoardEntry[];
  /** Monotonic sequence counter for board entries in this parent session. */
  boardSeq: number;
  /** Currently active/latest worker by roster name. */
  byName: Map<string, ManagedWorker>;
  /** All workers ever created in this parent session (keyed by worker.id) so historical transcripts remain inspectable. */
  byId: Map<string, ManagedWorker>;
  waiters: Set<Waiter>;
  /** True once persisted state for this parent has been loaded (or confirmed absent). */
  hydrated: boolean;
  /** Set while `disposeParent` is tearing down so per-worker kill flushes are suppressed. */
  disposing?: boolean;
  /** Pending debounced persistence timer. */
  persistTimer?: NodeJS.Timeout;
  persistScheduledAt?: number;
}

/** Persisted worker metadata (compact, no live driver slots). */
interface PersistedSwarmWorker {
  id: string;
  name: string;
  role: string;
  presetId: string;
  model: string;
  modelProvider?: SubagentModelProvider;
  providerName: string;
  effort?: ReasoningEffort;
  workspaceMode: SubagentWorkspaceMode;
  worktreePath?: string;
  worktreeBranch?: string;
  baseCommit?: string;
  brief: string;
  status: SubagentActivity['status'];
  summary?: string;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  toolCallCount: number;
  usage: TokenUsage;
  contextUsage?: ContextUsage;
  compactionCount?: number;
  gitSummary?: WorktreeGitSummary;
  turns: SubagentWorkerTurn[];
}

interface PersistedSwarmState {
  version: number;
  title?: string;
  boardSeq: number;
  board: SubagentBoardEntry[];
  workers: PersistedSwarmWorker[];
}

export interface ParentSessionSnapshot {
  id: string;
  cwd: string;
  mode: ExecutionMode;
  activeTurnId?: string;
}

export interface SubagentBridgeServiceOptions {
  dataDir: string;
  getConfig: () => SubagentBridgeConfig;
  getOpenAiConfig: () => OpenAiProviderConfig;
  /** Optional primary Google/Gemini model catalog provider (enables Google models in /cswarm presets). */
  getPrimaryModels?: () => PrimaryModelsInfo;
  /** Global Graviton auto-compaction settings (applied to workers when `applyToSubagents` is true). */
  getAutoCompactionSettings?: () => AutoCompactionSettings;
  /** Arms one-shot emergency bridge trimming on a worker slot during Tier-2 overflow compaction. */
  armBridgeEmergencyCompactTrim?: (slotId: string, targetInputTokens: number) => void;
  disarmBridgeEmergencyCompactTrim?: (slotId: string) => void;
  getDriver: () => CliDriver;
  setSessionTarget: (sessionId: string, target: { model: string; effort?: ReasoningEffort }) => void;
  clearSessionTarget: (sessionId: string) => void;
  getParentSession: (parentSessionId: string) => ParentSessionSnapshot | undefined;
  onSubagentUpdate: (
    parentSessionId: string,
    turnId: string | undefined,
    activity: SubagentActivity,
  ) => void;
  onBoardUpdate: (
    parentSessionId: string,
    title: string | undefined,
    entries: SubagentBoardEntry[],
  ) => void;
  requestParentPermission: (
    parentSessionId: string,
    request: PermissionRequest,
  ) => Promise<{ optionId: string; kind: PermissionOption['kind'] }>;
  onWorkerUsage?: (parentSessionId: string, record: SubagentUsageRecord) => void;
}

function emptyUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
  };
}

function addUsage(acc: TokenUsage, delta?: TokenUsage): TokenUsage {
  if (!delta) return acc;
  return {
    inputTokens: acc.inputTokens + (delta.inputTokens || 0),
    outputTokens: acc.outputTokens + (delta.outputTokens || 0),
    thinkingTokens: acc.thinkingTokens + (delta.thinkingTokens || 0),
    cacheReadTokens: acc.cacheReadTokens + (delta.cacheReadTokens || 0),
    totalTokens: acc.totalTokens + (delta.totalTokens || 0),
  };
}

function summarizeTextLine(text: string | undefined, maxLen = 140): string | undefined {
  if (!text) return undefined;
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
    if (clean) {
      return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
    }
  }
  return undefined;
}

const PREAMBLE_LINE_RE =
  /^(?:i['’]ll\s+(?:start|begin|read|check|inspect|look|explore|now)|let\s+me\s+(?:start|read|check|inspect|look|first)|starting\s+by|first,?\s+i['’]ll|now\s+let\s+me)/i;

/**
 * Extracts a concise summary from the *conclusion* of a worker's response (skipping fenced code
 * blocks, markdown rules/tables, and opening preambles like "I'll start by reading...").
 */
export function summarizeFinalResponse(text: string | undefined, maxLen = 160): string | undefined {
  if (!text) return undefined;
  const withoutCode = text.replace(/```[\s\S]*?```/g, '\n');
  const lines = withoutCode.split(/\r?\n/);

  const candidates: string[] = [];
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Skip markdown horizontal rules, table dividers, and raw pipe-only table rows
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue;
    const clean = trimmed
      .replace(/^#+\s*/, '')
      .replace(/^>\s*(?:\[![A-Z]+\]\s*)?/, '')
      .replace(/^[-*•]\s+/, '')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[*_`]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!clean || clean.length < 4) continue;
    candidates.push(clean);
  }

  // Scan from the end backwards for a substantive concluding line (skipping short headings/table rows)
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const line = candidates[i]!;
    if (PREAMBLE_LINE_RE.test(line)) continue;
    if (line.startsWith('|') && line.endsWith('|')) continue;
    if (line.length < 12 && i > 0) continue;
    return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
  }

  if (candidates.length > 0) {
    const last = candidates[candidates.length - 1]!;
    return last.length > maxLen ? `${last.slice(0, maxLen - 1)}…` : last;
  }
  return summarizeTextLine(text, maxLen);
}

interface RecentToolPreview {
  name: string;
  title: string;
  kind: ToolCallItem['kind'];
  status: ToolCallItem['status'];
  target?: string;
  error?: string;
}

function summarizeRecentTools(worker: ManagedWorker, limit = 3): RecentToolPreview[] {
  const turn = worker.turns[worker.turns.length - 1];
  if (!turn || turn.toolCalls.length === 0) return [];
  return turn.toolCalls.slice(-limit).map((tc) => {
    const target =
      tc.filePath ||
      (typeof tc.parameters?.CommandLine === 'string'
        ? tc.parameters.CommandLine.trim().slice(0, 80)
        : typeof tc.parameters?.command === 'string'
          ? tc.parameters.command.trim().slice(0, 80)
          : typeof tc.parameters?.Query === 'string'
            ? tc.parameters.Query.trim().slice(0, 60)
            : undefined);
    return {
      name: tc.name,
      title: tc.title || tc.name,
      kind: tc.kind,
      status: tc.status,
      ...(target ? { target } : {}),
      ...(tc.error?.message ? { error: tc.error.message.slice(0, 140) } : {}),
    };
  });
}

function describeToolStep(tool: ToolCallItem): string {
  const params = tool.parameters;
  const cmd =
    typeof params?.CommandLine === 'string'
      ? params.CommandLine
      : typeof params?.command === 'string'
        ? params.command
        : undefined;
  const file =
    tool.filePath ||
    (typeof params?.Path === 'string'
      ? params.Path
      : typeof params?.TargetFile === 'string'
        ? params.TargetFile
        : typeof params?.path === 'string'
          ? params.path
          : undefined);

  let detail = '';
  if (tool.kind === 'command' && cmd) {
    detail = `Running ${cmd.trim().slice(0, 72)}`;
  } else if (tool.kind === 'edit' && file) {
    detail = `Editing ${path.basename(file)}`;
  } else if (tool.kind === 'read' && file) {
    detail = `Reading ${path.basename(file)}`;
  } else if (tool.kind === 'search') {
    const q = typeof params?.Query === 'string' ? params.Query : typeof params?.query === 'string' ? params.query : '';
    detail = q ? `Searching "${q.trim().slice(0, 48)}"` : `Searching workspace`;
  } else {
    detail = tool.title || tool.name;
  }
  return detail.length > 96 ? `${detail.slice(0, 95)}…` : detail;
}

const SWARM_PERSIST_STREAMING_MS = 2_500;
const SWARM_PERSISTED_TOOL_OUTPUT_MAX_CHARS = 2_048;
const SWARM_PERSISTED_TOOL_DIFF_MAX_CHARS = 4_096;
const SWARM_MAX_MISSING_STATE_CACHE = 256;
const SWARM_MAX_IN_MEMORY_TURNS = 24;
const SWARM_MAX_IN_MEMORY_TOOLS_PER_TURN = 80;

function compactPersistedToolCall(tc: ToolCallItem): ToolCallItem {
  const out: ToolCallItem = { ...tc };
  if (out.output && out.output.length > SWARM_PERSISTED_TOOL_OUTPUT_MAX_CHARS) {
    out.output = `${out.output.slice(0, SWARM_PERSISTED_TOOL_OUTPUT_MAX_CHARS)}\n… [truncated]`;
    out.hasOutput = true;
  }
  if (out.diff && out.diff.length > SWARM_PERSISTED_TOOL_DIFF_MAX_CHARS) {
    out.diff = `${out.diff.slice(0, SWARM_PERSISTED_TOOL_DIFF_MAX_CHARS)}\n… [truncated]`;
    out.hasDiff = true;
  }
  if (out.parameters) {
    const keys = Object.keys(out.parameters);
    if (keys.length > 0) {
      let compact: Record<string, unknown> | undefined;
      for (const k of ['CommandLine', 'command', 'cmd', 'Path', 'TargetFile', 'filePath', 'path', 'Query', 'query', 'pattern']) {
        const v = out.parameters[k];
        if (typeof v === 'string' && v.length <= 256) {
          if (!compact) compact = {};
          compact[k] = v;
        }
      }
      out.parameters = compact;
      out.hasParameters = true;
    }
  }
  return out;
}

function appendBoundedString(current: string, chunk: string, maxChars: number): string {
  if (!chunk) return current;
  const next = current + chunk;
  // Compact lazily past 1.25x maxChars to avoid allocating + slicing 48 KB on every streamed token.
  if (next.length <= Math.ceil(maxChars * 1.25)) return next;
  return next.slice(next.length - maxChars);
}

function clampBoundedString(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(value.length - maxChars);
}

export class SubagentBridgeService {
  readonly worktrees: WorktreeManager;
  readonly swarmDir: string;
  private readonly parents = new Map<string, ParentSwarmState>();
  /** Fast lookup from worker `slotId` (`sub:...`) to active worker for live usage streaming. */
  private readonly bySlotId = new Map<string, ManagedWorker>();
  /** Persisted-state files confirmed absent, so repeated hydration attempts stay cheap. */
  private readonly missingStateFiles = new Set<string>();
  /** Serialized write chains per parent session (keeps atomic tmp+rename ordering). */
  private readonly persistChains = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly options: SubagentBridgeServiceOptions) {
    this.worktrees = new WorktreeManager(options.dataDir);
    this.swarmDir = path.resolve(options.dataDir, 'swarm');
  }

  private getOrCreateParent(parentSessionId: string): ParentSwarmState {
    let state = this.parents.get(parentSessionId);
    if (!state) {
      state = {
        board: [],
        boardSeq: 0,
        byName: new Map(),
        byId: new Map(),
        waiters: new Set(),
        hydrated: false,
      };
      this.parents.set(parentSessionId, state);
      this.hydrateParent(parentSessionId, state);
    }
    return state;
  }

  private statePath(parentSessionId: string): string {
    return path.join(this.swarmDir, `${safeSegment(parentSessionId, 'session')}.json`);
  }

  /**
   * Load persisted `/cswarm` board + worker metadata for a parent session.
   * Synchronous so the many `listForSession` / `handleBoard` call sites stay sync.
   */
  private markMissingStateFile(parentSessionId: string): void {
    this.missingStateFiles.add(parentSessionId);
    if (this.missingStateFiles.size > SWARM_MAX_MISSING_STATE_CACHE) {
      const oldest = this.missingStateFiles.values().next().value;
      if (oldest !== undefined) this.missingStateFiles.delete(oldest);
    }
  }

  private async releaseWorkerSlot(worker: ManagedWorker): Promise<void> {
    const driver = this.options.getDriver();
    await driver.closeSession(worker.slotId).catch(() => undefined);
    this.options.clearSessionTarget(worker.slotId);
    this.bySlotId.delete(worker.slotId);
  }

  private hydrateParent(parentSessionId: string, state: ParentSwarmState): void {
    if (state.hydrated) return;
    state.hydrated = true;
    if (this.missingStateFiles.has(parentSessionId)) return;

    const file = this.statePath(parentSessionId);
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      this.markMissingStateFile(parentSessionId);
      return;
    }

    let parsed: Partial<PersistedSwarmState>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedSwarmState>;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    if (typeof parsed.title === 'string' && parsed.title.trim()) {
      state.title = parsed.title.trim().slice(0, SWARM_TITLE_MAX_CHARS);
    }

    const board = Array.isArray(parsed.board) ? parsed.board : [];
    for (const entry of board.slice(-SUBAGENT_MAX_BOARD_ENTRIES)) {
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.message !== 'string' || !entry.message) continue;
      state.board.push({
        id: typeof entry.id === 'string' && entry.id ? entry.id : `brd-${randomUUID().slice(0, 8)}`,
        author: typeof entry.author === 'string' && entry.author ? entry.author.slice(0, 64) : 'coordinator',
        message: entry.message.slice(0, SWARM_MESSAGE_MAX_CHARS),
        createdAt:
          typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
            ? entry.createdAt
            : Date.now(),
        ...(typeof entry.seq === 'number' ? { seq: entry.seq } : {}),
        ...(entry.kind === 'brief' || entry.kind === 'post' || entry.kind === 'system'
          ? { kind: entry.kind }
          : {}),
      });
    }

    let maxSeq =
      typeof parsed.boardSeq === 'number' && Number.isFinite(parsed.boardSeq)
        ? Math.max(0, Math.round(parsed.boardSeq))
        : 0;
    for (const entry of state.board) {
      if (typeof entry.seq === 'number') maxSeq = Math.max(maxSeq, entry.seq);
    }
    state.boardSeq = maxSeq;

    const workers = Array.isArray(parsed.workers) ? parsed.workers : [];
    const parentCwd = this.options.getParentSession(parentSessionId)?.cwd ?? process.cwd();
    for (const pw of workers) {
      if (!pw || typeof pw !== 'object') continue;
      if (typeof pw.id !== 'string' || !pw.id) continue;
      if (typeof pw.name !== 'string' || !pw.name) continue;

      const restoredStatus: ManagedWorker['status'] =
        pw.status === 'running' || pw.status === 'waiting'
          ? 'stopped'
          : pw.status === 'done' || pw.status === 'error' || pw.status === 'canceled'
            ? pw.status
            : 'stopped';

      const turns: SubagentWorkerTurn[] = Array.isArray(pw.turns)
        ? pw.turns
            .filter((t): t is SubagentWorkerTurn => Boolean(t) && typeof t === 'object')
            .slice(-SWARM_PERSISTED_TURNS)
            .map((t) => ({
              prompt: typeof t.prompt === 'string' ? t.prompt : '',
              response: typeof t.response === 'string' ? t.response : '',
              ...(typeof t.thinking === 'string' ? { thinking: t.thinking } : {}),
              toolCalls: Array.isArray(t.toolCalls) ? t.toolCalls : [],
              ...(Array.isArray(t.steeredMessages) && t.steeredMessages.length > 0
                ? { steeredMessages: t.steeredMessages }
                : {}),
              startedAt: typeof t.startedAt === 'number' ? t.startedAt : Date.now(),
              ...(typeof t.finishedAt === 'number' ? { finishedAt: t.finishedAt } : {}),
              status:
                t.status === 'running' || t.status === 'error' || t.status === 'canceled'
                  ? t.status === 'running'
                    ? 'canceled'
                    : t.status
                  : 'done',
              ...(typeof t.error === 'string' ? { error: t.error } : {}),
              ...(t.usage ? { usage: t.usage } : {}),
            }))
        : [];

      const worker: ManagedWorker = {
        id: pw.id,
        slotId: pw.id,
        parentSessionId,
        parentCwd,
        name: pw.name.toLowerCase(),
        role: typeof pw.role === 'string' && pw.role ? pw.role : 'Worker',
        presetId: typeof pw.presetId === 'string' && pw.presetId ? pw.presetId : 'default',
        modelProvider:
          normalizeModelProvider(pw.modelProvider) ??
          (typeof pw.providerName === 'string' && /^google\b/i.test(pw.providerName)
            ? 'google'
            : 'openai-compatible'),
        providerName: typeof pw.providerName === 'string' ? pw.providerName : '',
        model: typeof pw.model === 'string' ? pw.model : '',
        brief: typeof pw.brief === 'string' ? pw.brief : '',
        ...(pw.effort ? { effort: pw.effort } : {}),
        workspaceMode: normalizeWorkspace(pw.workspaceMode, 'worktree'),
        workerCwd: typeof pw.worktreePath === 'string' && pw.worktreePath ? pw.worktreePath : parentCwd,
        ...(typeof pw.worktreePath === 'string' ? { worktreePath: pw.worktreePath } : {}),
        ...(typeof pw.worktreeBranch === 'string' ? { worktreeBranch: pw.worktreeBranch } : {}),
        ...(typeof pw.baseCommit === 'string' ? { baseCommit: pw.baseCommit } : {}),
        status: restoredStatus,
        // No live driver slot exists after a restart — historical workers are inspect-only.
        killed: true,
        waitingForPermission: false,
        summary: (typeof pw.summary === 'string' && pw.summary) || 'Session restarted',
        ...(typeof pw.error === 'string' ? { error: pw.error } : {}),
        startedAt: typeof pw.startedAt === 'number' ? pw.startedAt : Date.now(),
        ...(typeof pw.finishedAt === 'number' ? { finishedAt: pw.finishedAt } : {}),
        toolCallCount: typeof pw.toolCallCount === 'number' ? pw.toolCallCount : 0,
        usage: pw.usage && typeof pw.usage === 'object' ? { ...emptyUsage(), ...pw.usage } : emptyUsage(),
        liveUsage: emptyUsage(),
        ...(pw.contextUsage && typeof pw.contextUsage === 'object'
          ? { contextUsage: pw.contextUsage }
          : {}),
        compactionCount: typeof pw.compactionCount === 'number' ? pw.compactionCount : 0,
        compactionFailures: 0,
        turns,
        lastCollectedTurn: turns.length,
        ...(pw.gitSummary && typeof pw.gitSummary === 'object'
          ? {
              gitSummary: {
                ...(typeof pw.gitSummary.branch === 'string' ? { branch: pw.gitSummary.branch } : {}),
                changedFiles: Array.isArray(pw.gitSummary.changedFiles)
                  ? pw.gitSummary.changedFiles
                  : [],
                ...(typeof pw.gitSummary.diffStat === 'string'
                  ? { diffStat: pw.gitSummary.diffStat }
                  : {}),
                ...(typeof pw.gitSummary.diff === 'string' ? { diff: pw.gitSummary.diff } : {}),
              },
            }
          : {}),
        lastProgressEmitAt: 0,
      };

      state.byId.set(worker.id, worker);
      state.byName.set(worker.name, worker);
    }
  }

  /** Idempotent, memoized hydration hook for REST/UI entry points. */
  ensureParentHydrated(parentSessionId: string): void {
    if (!parentSessionId) return;
    this.getOrCreateParent(parentSessionId);
  }

  private schedulePersist(parentSessionId: string, delayMs = SWARM_PERSIST_DEBOUNCE_MS): void {
    if (this.disposed) return;
    const parent = this.parents.get(parentSessionId);
    if (!parent) return;
    const targetAt = Date.now() + delayMs;
    // Keep an earlier timer if one is already scheduled sooner; shorten a slow streaming timer on state transitions.
    if (parent.persistTimer && (parent.persistScheduledAt ?? Infinity) <= targetAt) return;
    if (parent.persistTimer) {
      clearTimeout(parent.persistTimer);
      parent.persistTimer = undefined;
    }
    parent.persistScheduledAt = targetAt;
    const timer = setTimeout(() => {
      parent.persistTimer = undefined;
      parent.persistScheduledAt = undefined;
      void this.persistParentNow(parentSessionId);
    }, delayMs);
    timer.unref?.();
    parent.persistTimer = timer;
  }

  /** Serialize & atomically write the persisted swarm state for one parent session. */
  private persistParentNow(parentSessionId: string): Promise<void> {
    const prev = this.persistChains.get(parentSessionId) ?? Promise.resolve();
    const next = prev
      .then(() => this.writePersistedState(parentSessionId))
      .catch(() => undefined)
      .finally(() => {
        if (this.persistChains.get(parentSessionId) === next) {
          this.persistChains.delete(parentSessionId);
        }
      });
    this.persistChains.set(parentSessionId, next);
    return next;
  }

  private async writePersistedState(parentSessionId: string): Promise<void> {
    const parent = this.parents.get(parentSessionId);
    if (!parent) return;

    const workers: PersistedSwarmWorker[] = [...parent.byId.values()].map((w) => ({
      id: w.id,
      name: w.name,
      role: w.role,
      presetId: w.presetId,
      model: w.model,
      modelProvider: w.modelProvider,
      providerName: w.providerName,
      ...(w.effort ? { effort: w.effort } : {}),
      workspaceMode: w.workspaceMode,
      ...(w.worktreePath ? { worktreePath: w.worktreePath } : {}),
      ...(w.worktreeBranch ? { worktreeBranch: w.worktreeBranch } : {}),
      ...(w.baseCommit ? { baseCommit: w.baseCommit } : {}),
      brief: w.brief.slice(0, SWARM_MESSAGE_MAX_CHARS),
      // `stopped` only exists in memory (restored-from-disk workers); persist it as `waiting`
      // so a second restart still rehydrates it as `stopped`.
      status: w.status === 'stopped' ? 'waiting' : w.status,
      ...(w.summary ? { summary: w.summary.slice(0, 2_000) } : {}),
      ...(w.error ? { error: w.error.slice(0, 2_000) } : {}),
      startedAt: w.startedAt,
      ...(w.finishedAt !== undefined ? { finishedAt: w.finishedAt } : {}),
      toolCallCount: w.toolCallCount,
      usage: this.effectiveUsage(w),
      ...(w.contextUsage ? { contextUsage: w.contextUsage } : {}),
      ...(w.compactionCount > 0 ? { compactionCount: w.compactionCount } : {}),
      ...(w.gitSummary
        ? {
            gitSummary: {
              ...(w.gitSummary.branch ? { branch: w.gitSummary.branch } : {}),
              changedFiles: w.gitSummary.changedFiles.slice(0, 200),
              ...(w.gitSummary.diffStat
                ? { diffStat: w.gitSummary.diffStat.slice(0, 4_000) }
                : {}),
              ...(w.gitSummary.diff
                ? { diff: w.gitSummary.diff.slice(0, SWARM_PERSISTED_DIFF_MAX_CHARS) }
                : {}),
            },
          }
        : {}),
      turns: w.turns.slice(-SWARM_PERSISTED_TURNS).map((t) => ({
        prompt: t.prompt.slice(0, 4_000),
        response: t.response.slice(0, 8_000),
        ...(t.thinking ? { thinking: t.thinking.slice(0, 2_000) } : {}),
        toolCalls: t.toolCalls.slice(-40).map(compactPersistedToolCall),
        ...(t.steeredMessages && t.steeredMessages.length > 0
          ? {
              steeredMessages: t.steeredMessages.slice(-20).map((sm) => ({
                id: sm.id,
                content: sm.content.slice(0, 4_000),
                createdAt: sm.createdAt,
                status: sm.status,
                ...(sm.deliveredAt !== undefined ? { deliveredAt: sm.deliveredAt } : {}),
              })),
            }
          : {}),
        startedAt: t.startedAt,
        ...(t.finishedAt !== undefined ? { finishedAt: t.finishedAt } : {}),
        status: t.status === 'running' ? 'canceled' : t.status,
        ...(t.error ? { error: t.error.slice(0, 1_000) } : {}),
        ...(t.usage ? { usage: { ...t.usage } } : {}),
      })),
    }));

    const payload: PersistedSwarmState = {
      version: SWARM_STATE_VERSION,
      ...(parent.title ? { title: parent.title } : {}),
      boardSeq: parent.boardSeq,
      board: parent.board.slice(-SUBAGENT_MAX_BOARD_ENTRIES).map((e) => ({ ...e })),
      workers,
    };

    const file = this.statePath(parentSessionId);
    const tmp = `${file}.tmp.${randomBytes(4).toString('hex')}`;
    await fs.mkdir(this.swarmDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
    try {
      await fs.writeFile(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tmp, file);
    } catch {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  /** Cancel any pending debounce and persist immediately (used on kill/dispose). */
  private async flushParentPersist(parentSessionId: string): Promise<void> {
    const parent = this.parents.get(parentSessionId);
    if (parent?.persistTimer) {
      clearTimeout(parent.persistTimer);
      parent.persistTimer = undefined;
    }
    await this.persistParentNow(parentSessionId);
  }

  /** Flush all pending debounced writes. */
  async flushPersists(): Promise<void> {
    const ids = [...this.parents.keys()];
    await Promise.all(ids.map((id) => this.flushParentPersist(id)));
    await Promise.all([...this.persistChains.values()]);
  }

  /** Remove persisted swarm history for a deleted session. */
  async deletePersistedState(parentSessionId: string): Promise<void> {
    const parent = this.parents.get(parentSessionId);
    if (parent?.persistTimer) {
      clearTimeout(parent.persistTimer);
      parent.persistTimer = undefined;
      parent.persistScheduledAt = undefined;
    }
    this.missingStateFiles.delete(parentSessionId);
    await fs.rm(this.statePath(parentSessionId), { force: true }).catch(() => undefined);
  }

  private getPrimaryModelsInfo(): PrimaryModelsInfo {
    const info = this.options.getPrimaryModels?.();
    if (!info) {
      return { ready: false, label: 'Google', models: [] };
    }
    return {
      ready: Boolean(info.ready),
      label: info.label || 'Google',
      ...(info.issue ? { issue: info.issue } : {}),
      models: info.models.filter((m) => m.provider !== 'openai-compatible'),
    };
  }

  private effectiveUsage(w: ManagedWorker): TokenUsage {
    if (w.activeTurnPromise && w.liveUsage.totalTokens > 0) {
      return addUsage(w.usage, w.liveUsage);
    }
    return { ...w.usage };
  }

  private resolveWorkerContextWindow(worker: ManagedWorker): number {
    if (worker.contextUsage && worker.contextUsage.size > 0) return worker.contextUsage.size;
    if (worker.modelProvider === 'google') {
      const primary = this.getPrimaryModelsInfo();
      const found = primary.models.find((m) => m.id === worker.model);
      return found?.contextWindow ?? 1_000_000;
    }
    return getOpenAiModelContextWindow(this.options.getOpenAiConfig(), worker.model) ?? 128_000;
  }

  /** Concise summary of live workers for a parent session (used to preserve swarm context during parent auto-compaction). */
  getCompactWorkerSummary(parentSessionId: string): string | undefined {
    const parent = this.parents.get(parentSessionId);
    if (!parent) return undefined;
    const active = [...parent.byName.values()].filter(
      (w) => !w.killed && (w.status === 'running' || w.status === 'waiting'),
    );
    if (active.length === 0) return undefined;
    return active
      .slice(0, 6)
      .map((w) => {
        const branch = w.worktreeBranch ? `, branch ${w.worktreeBranch}` : '';
        return `${w.name} (${w.status}${branch})`;
      })
      .join('; ');
  }

  /** Called by OpenAiGeminiBridge after each streaming/non-streaming LLM step so live tokens tick up while running. */
  recordLiveUsageDelta(
    slotId: string,
    delta: TokenUsage,
    meta?: Partial<OpenAiSessionUsageMeta>,
  ): void {
    const worker = this.bySlotId.get(slotId);
    if (!worker || worker.killed || !worker.activeTurnPromise) return;
    worker.liveUsage = addUsage(worker.liveUsage, delta);
    if (!meta?.isAuxCall) {
      const stepOccupied =
        (delta.inputTokens || 0) +
        (delta.cacheReadTokens || 0) +
        (delta.outputTokens || 0) +
        (delta.thinkingTokens || 0);
      if (stepOccupied > 0) {
        const size = this.resolveWorkerContextWindow(worker);
        if (size > 0) {
          worker.contextUsage = {
            used: stepOccupied,
            size,
            source: 'bridge',
            updatedAt: Date.now(),
          };
        }
      }
    }
    const activeTurn = worker.turns[worker.turns.length - 1];
    if (activeTurn && activeTurn.status === 'running') {
      activeTurn.usage = { ...worker.liveUsage };
    }
    const now = Date.now();
    if (now - worker.lastProgressEmitAt > 400) {
      worker.lastProgressEmitAt = now;
      this.emitWorkerUpdate(worker);
    }
  }

  private resolveModelProviderForConfig(
    model: string,
    explicitProvider: SubagentModelProvider | undefined,
    catalogMap: Map<string, ReturnType<typeof normalizeOpenAiModelCatalog>[number]>,
    googleMap: Map<string, ModelDescriptor>,
  ): SubagentModelProvider {
    if (explicitProvider === 'google' || explicitProvider === 'openai-compatible') {
      return explicitProvider;
    }
    if (catalogMap.has(model)) return 'openai-compatible';
    if (googleMap.has(model)) return 'google';
    return 'openai-compatible';
  }

  getStatus(): SubagentBridgeStatus {
    const config = this.options.getConfig();
    const oai = this.options.getOpenAiConfig();
    const customIssue = !isOpenAiProviderEnabled(oai)
      ? 'Enable and configure a Custom Provider in Settings → Custom provider.'
      : validateOpenAiProviderConfig(oai) ?? undefined;
    const customProviderReady = !customIssue;
    const primary = this.getPrimaryModelsInfo();
    const googleReady = primary.ready && primary.models.length > 0;
    const providerReady = customProviderReady || googleReady;

    const customProviderName = oai.baseUrl ? getOpenAiProviderDisplayName(oai) : undefined;
    const catalog = customProviderReady || oai.baseUrl ? normalizeOpenAiModelCatalog(oai) : [];

    const googleEntries = googleReady
      ? primary.models.map((m) => ({
          id: m.id,
          label: m.label || m.id,
          provider: 'google' as const,
          providerLabel: primary.label,
          efforts: (m.efforts && m.efforts.length > 0 ? m.efforts : ['low', 'medium', 'high']) as ReasoningEffort[],
          defaultEffort: (m.defaultEffort ?? 'medium') as ReasoningEffort,
        }))
      : [];

    const customEntries = catalog.map((m) => ({
      id: m.id,
      label: m.label || m.id,
      provider: 'openai-compatible' as const,
      providerLabel: customProviderName || 'Custom Provider',
      efforts: (m.efforts && m.efforts.length > 0 ? m.efforts : ['low', 'medium', 'high']) as ReasoningEffort[],
      defaultEffort: (m.defaultEffort ?? 'medium') as ReasoningEffort,
    }));

    const providerIssue = providerReady
      ? undefined
      : customIssue || primary.issue || 'Sign in with Google or enable a Custom Provider first.';

    return {
      config,
      providerReady,
      ...(customProviderName ? { providerName: customProviderName } : {}),
      ...(providerIssue ? { providerIssue } : {}),
      googleReady,
      googleProviderLabel: primary.label,
      customProviderReady,
      availableModels: [...googleEntries, ...customEntries],
    };
  }

  /** True when graviton-subagents MCP & coordinator prompt guidance should attach to this session. */
  isAvailableForSession(sessionId: string): boolean {
    if (!sessionId || isSubagentSlotId(sessionId)) return false;
    const cfg = this.options.getConfig();
    if (!cfg.enabled) return false;
    const oai = this.options.getOpenAiConfig();
    const customReady =
      isOpenAiProviderEnabled(oai) && validateOpenAiProviderConfig(oai) === null;
    const primary = this.getPrimaryModelsInfo();
    const googleReady = primary.ready && primary.models.length > 0;
    if (!customReady && !googleReady) {
      return false;
    }
    return Boolean(cfg.defaultModel || (customReady && oai.model) || cfg.presets.length > 0 || googleReady);
  }

  getCoordinatorGuidance(sessionId: string): string | undefined {
    if (!this.isAvailableForSession(sessionId)) return undefined;
    const cfg = this.options.getConfig();
    const oai = this.options.getOpenAiConfig();
    const customReady =
      isOpenAiProviderEnabled(oai) && validateOpenAiProviderConfig(oai) === null;
    const customProviderName = customReady ? getOpenAiProviderDisplayName(oai) : undefined;
    const primary = this.getPrimaryModelsInfo();
    const catalogMap = new Map(normalizeOpenAiModelCatalog(oai).map((m) => [m.id, m]));
    const googleMap = new Map(primary.models.map((m) => [m.id, m]));

    const labelForProvider = (provider: SubagentModelProvider) =>
      provider === 'google' ? primary.label : customProviderName || 'Custom Provider';

    const defaultModel =
      cfg.defaultModel ||
      (customReady ? stripOpenAiModelPrefix(oai.model || '') : primary.models[0]?.id || '');
    const defaultProvider = this.resolveModelProviderForConfig(
      defaultModel,
      cfg.defaultProvider,
      catalogMap,
      googleMap,
    );

    const providerSummaryParts: string[] = [];
    if (customProviderName) providerSummaryParts.push(`Custom Provider: **${customProviderName}**`);
    if (primary.ready && primary.models.length > 0) providerSummaryParts.push(`Primary: **${primary.label}**`);

    const presetLines =
      cfg.presets.length > 0
        ? cfg.presets
            .map((p) => {
              const prov = this.resolveModelProviderForConfig(
                p.model,
                p.provider,
                catalogMap,
                googleMap,
              );
              return `- \`${p.id}\` (${p.label}): [${labelForProvider(prov)}] model \`${p.model}\`${p.effort ? `, effort \`${p.effort}\`` : ''}, workspace \`${p.workspace ?? cfg.defaultWorkspace}\`${p.workspace ? '' : ' (default)'}`;
            })
            .join('\n')
        : '- (No named presets configured — omit `preset` to use the default model.)';

    return [
      '<graviton_custom_swarm>',
      `Graviton's custom swarm (\`/cswarm\`) is enabled via the \`graviton-subagents\` MCP server (${providerSummaryParts.join(' · ')}, max concurrent workers: ${cfg.maxConcurrent}).`,
      'Available tools: `subagent_spawn`, `subagent_wait`, `subagent_inspect`, `subagent_message`, `subagent_board`, `subagent_kill`.',
      `Default worker model (when \`preset\` is omitted): [${labelForProvider(defaultProvider)}] \`${defaultModel}\`${cfg.defaultEffort ? ` (effort \`${cfg.defaultEffort}\`)` : ''}, default workspace \`${cfg.defaultWorkspace}\`.`,
      'Configured presets (Presets + Default only — arbitrary model IDs are rejected):',
      presetLines,
      'Rules:',
      '- When the user invokes `/cswarm` or asks to delegate work to custom-provider subagents, ALWAYS use the `graviton-subagents` MCP tools (never built-in `invoke_subagent` or `swarm`).',
      '- Only pass configured preset IDs (or omit `preset` for default). Spawn independent workers in one parallel `subagent_spawn` call (or use `tasks[]` to shard), then collect results with `subagent_wait` (`mode: "any"` or `"all"`). Single waits safely chunk at <=110s and return live `runningDetails`.',
      '- Use `subagent_inspect(name)` to peek at a running worker\'s recent tool calls/progress, or `subagent_message(name, message, steer: true)` to inject mid-turn guidance without interrupting in-flight tool calls (read at the worker\'s next step; pass `interrupt: true` only to hard-cancel a stuck turn).',
      '- Use `workspace: "worktree"` for parallel code-editing workers so each gets an isolated git branch (gitignored `node_modules` is auto-linked); use `workspace: "inherit"` for read-only research/review. Inspect diffs and merge/cherry-pick before calling `subagent_kill(name, removeWorktree: true, deleteBranch: true)`.',
      '- Keep workers alive across follow-ups with `subagent_message` while they are `waiting`, and use `subagent_board(action: "status")` to inspect authoritative live defaults, presets, and roster state (especially if Subagent Settings changed mid-session).',
      '</graviton_custom_swarm>',
    ].join('\n');
  }

  private toActivity(w: ManagedWorker): SubagentActivity {
    const usage = this.effectiveUsage(w);
    return {
      id: w.id,
      typeName: 'graviton-custom-worker',
      role: w.role,
      model: w.model,
      conversationId: w.slotId,
      status: w.status === 'stopped' ? 'canceled' : w.status,
      ...(w.summary ? { summary: w.summary } : {}),
      startedAt: w.startedAt,
      ...(w.finishedAt !== undefined ? { finishedAt: w.finishedAt } : {}),
      managed: true,
      workerName: w.name,
      modelProvider: w.modelProvider,
      providerName: w.providerName,
      presetId: w.presetId,
      ...(w.effort ? { effort: w.effort } : {}),
      workspaceMode: w.workspaceMode,
      ...(w.worktreePath ? { worktreePath: w.worktreePath } : {}),
      ...(w.worktreeBranch ? { worktreeBranch: w.worktreeBranch } : {}),
      ...(w.currentStep ? { currentStep: w.currentStep } : {}),
      toolCallCount: w.toolCallCount,
      ...(usage.totalTokens > 0 ? { usage } : {}),
      ...(w.error ? { error: w.error } : {}),
      hasTranscript: true,
    };
  }

  private emitWorkerUpdate(w: ManagedWorker, opts?: { streaming?: boolean }): void {
    this.options.onSubagentUpdate(w.parentSessionId, w.parentTurnId, this.toActivity(w));
    this.schedulePersist(
      w.parentSessionId,
      opts?.streaming ? SWARM_PERSIST_STREAMING_MS : SWARM_PERSIST_DEBOUNCE_MS,
    );
  }

  /** Append a board entry with a monotonic `seq` and bounded history. */
  private pushBoardEntry(
    parent: ParentSwarmState,
    entry: {
      author: string;
      message: string;
      kind: NonNullable<SubagentBoardEntry['kind']>;
    },
  ): SubagentBoardEntry {
    const next: SubagentBoardEntry = {
      id: `brd-${randomUUID().slice(0, 8)}`,
      author: entry.author,
      message: entry.message,
      createdAt: Date.now(),
      seq: ++parent.boardSeq,
      kind: entry.kind,
    };
    parent.board.push(next);
    if (parent.board.length > SUBAGENT_MAX_BOARD_ENTRIES) {
      parent.board = parent.board.slice(-SUBAGENT_MAX_BOARD_ENTRIES);
    }
    return next;
  }

  /** Extract `@name` mentions from board text (deduped, lowercase). */
  private static extractMentions(text: string): string[] {
    const mentions: string[] = [];
    const seen = new Set<string>();
    for (const match of text.matchAll(/(?:^|[\s(])@([a-z0-9][a-z0-9_-]{0,23})\b/gi)) {
      const name = match[1]!.toLowerCase();
      if (seen.has(name)) continue;
      seen.add(name);
      mentions.push(name);
    }
    return mentions;
  }

  private wakeWaiters(parent: ParentSwarmState): void {
    for (const waiter of [...parent.waiters]) {
      const workers = [...waiter.targetIds]
        .map((id) => parent.byId.get(id))
        .filter((w): w is ManagedWorker => Boolean(w));
      const isSettled = (w: ManagedWorker): boolean => !w.activeTurnPromise;
      const done =
        workers.length === 0 ||
        (waiter.mode === 'any' ? workers.some(isSettled) : workers.every(isSettled));
      if (done) {
        clearTimeout(waiter.timer);
        parent.waiters.delete(waiter);
        waiter.resolve('completed');
      }
    }
  }

  private buildWorkerSystemPrompt(
    worker: ManagedWorker,
    parent: ParentSwarmState,
  ): string {
    const parts: string[] = [
      `You are custom subagent worker "${worker.name}" (role: ${worker.role}, preset: ${worker.presetId}, model: ${worker.model}) working under a coordinator in Graviton.`,
      worker.workspaceMode === 'worktree'
        ? `Workspace isolation: You are working in an isolated git worktree at \`${worker.workerCwd}\` on branch \`${worker.worktreeBranch}\`. Make all edits inside this working directory and verify your changes.`
        : `Workspace mode: You share the parent workspace at \`${worker.workerCwd}\`. Stay strictly within your assigned scope and avoid interfering with unrelated files.`,
    ];

    if (worker.systemPrompt) {
      parts.push(`Role instructions:\n${worker.systemPrompt}`);
    }

    if (parent.title || parent.board.length > 0) {
      // Only intentional coordinator/user notes belong in a worker system prompt: briefs and
      // system entries are bookkeeping and would bloat the prompt.
      const notes = parent.board
        .filter((e) => e.kind !== 'brief' && e.kind !== 'system')
        .slice(-10);
      const boardLines = [
        parent.title ? `Swarm title: ${parent.title}` : '',
        ...notes.map((e) => `- [${e.author}] ${e.message}`),
      ].filter(Boolean);
      if (boardLines.length > 0) {
        parts.push(`Shared swarm board:\n${boardLines.join('\n')}`);
      }
    }

    parts.push(
      'Execution rules: Do NOT spawn nested subagents. Complete the assigned brief directly and return a concise, verified report (changed files, key findings, and test/command output).',
    );
    return parts.join('\n\n');
  }

  private resolvePresetAndModel(
    presetInput: unknown,
    workspaceInput: unknown,
    roleInput: unknown,
  ): {
    presetId: string;
    role: string;
    model: string;
    modelProvider: SubagentModelProvider;
    effort?: ReasoningEffort;
    workspace: SubagentWorkspaceMode;
    systemPrompt?: string;
    providerName: string;
  } {
    const cfg = this.options.getConfig();
    const oai = this.options.getOpenAiConfig();
    if (!cfg.enabled) {
      throw new SubagentBridgeError(400, 'Custom Subagent Bridge is disabled in Settings → Swarm agents.');
    }
    const customIssue = !isOpenAiProviderEnabled(oai)
      ? 'Custom Provider is not enabled in Settings → Custom provider.'
      : validateOpenAiProviderConfig(oai);
    const customReady = !customIssue;
    const primary = this.getPrimaryModelsInfo();
    const googleReady = primary.ready && primary.models.length > 0;

    if (!customReady && !googleReady) {
      throw new SubagentBridgeError(
        400,
        customIssue || primary.issue || 'Neither Google sign-in nor Custom Provider is ready.',
      );
    }

    const customProviderName = oai.baseUrl ? getOpenAiProviderDisplayName(oai) : 'Custom Provider';
    const catalog = normalizeOpenAiModelCatalog(oai);
    const catalogMap = new Map(catalog.map((m) => [m.id, m]));
    const googleMap = new Map(primary.models.map((m) => [m.id, m]));

    const assertProviderReady = (model: string, modelProvider: SubagentModelProvider): string => {
      if (modelProvider === 'google') {
        if (!googleReady) {
          throw new SubagentBridgeError(
            400,
            `Model '${model}' uses Google, but primary Google sign-in is not ready.`,
          );
        }
        return primary.label;
      }
      if (!customReady) {
        throw new SubagentBridgeError(
          400,
          customIssue || `Model '${model}' requires an enabled Custom Provider.`,
        );
      }
      return customProviderName;
    };

    let workspaceOverride: SubagentWorkspaceMode | undefined;
    if (workspaceInput !== undefined) {
      if (
        typeof workspaceInput !== 'string' ||
        !VALID_WORKSPACES.has(workspaceInput.trim().toLowerCase() as SubagentWorkspaceMode)
      ) {
        throw new SubagentBridgeError(400, "workspace must be 'inherit' or 'worktree'.");
      }
      workspaceOverride = workspaceInput.trim().toLowerCase() as SubagentWorkspaceMode;
    }

    const roleOverride =
      typeof roleInput === 'string' && roleInput.trim() ? roleInput.trim().slice(0, 80) : undefined;

    if (presetInput !== undefined && presetInput !== null && presetInput !== '') {
      if (typeof presetInput !== 'string') {
        throw new SubagentBridgeError(400, 'preset must be a string preset ID.');
      }
      const slug = presetInput.trim().toLowerCase();
      const preset = cfg.presets.find((p) => p.id === slug);
      if (!preset) {
        const validIds = cfg.presets.map((p) => p.id);
        throw new SubagentBridgeError(
          400,
          validIds.length > 0
            ? `Unknown preset '${presetInput}'. Valid presets: ${validIds.join(', ')} (or omit preset to use default '${cfg.defaultModel || oai.model}').`
            : `Unknown preset '${presetInput}'. No presets are configured; omit preset to use the default model.`,
        );
      }
      const modelProvider = this.resolveModelProviderForConfig(
        preset.model,
        preset.provider,
        catalogMap,
        googleMap,
      );
      const providerName = assertProviderReady(preset.model, modelProvider);
      const defaultEff =
        modelProvider === 'google'
          ? googleMap.get(preset.model)?.defaultEffort
          : catalogMap.get(preset.model)?.defaultEffort;
      return {
        presetId: preset.id,
        role: roleOverride || preset.label,
        model: preset.model,
        modelProvider,
        effort: preset.effort ?? defaultEff ?? cfg.defaultEffort ?? 'medium',
        workspace: workspaceOverride ?? preset.workspace ?? cfg.defaultWorkspace,
        systemPrompt: preset.systemPrompt,
        providerName,
      };
    }

    const defaultModel =
      cfg.defaultModel ||
      (customReady ? stripOpenAiModelPrefix(oai.model || '') : primary.models[0]?.id || '');
    if (!defaultModel) {
      throw new SubagentBridgeError(
        400,
        'No default worker model configured in Settings → Swarm agents.',
      );
    }
    const modelProvider = this.resolveModelProviderForConfig(
      defaultModel,
      cfg.defaultProvider,
      catalogMap,
      googleMap,
    );
    const providerName = assertProviderReady(defaultModel, modelProvider);
    const defaultEff =
      modelProvider === 'google'
        ? googleMap.get(defaultModel)?.defaultEffort
        : catalogMap.get(defaultModel)?.defaultEffort;
    return {
      presetId: 'default',
      role: roleOverride || 'Worker',
      model: defaultModel,
      modelProvider,
      effort: cfg.defaultEffort ?? defaultEff ?? 'medium',
      workspace: workspaceOverride ?? cfg.defaultWorkspace,
      providerName,
    };
  }

  private launchWorkerTurn(
    parent: ParentSwarmState,
    worker: ManagedWorker,
    prompt: string,
    isFirstTurn: boolean,
  ): Promise<void> {
    const parentSnapshot = this.options.getParentSession(worker.parentSessionId);
    const parentMode: ExecutionMode = parentSnapshot?.mode ?? 'auto';
    if (parentSnapshot?.activeTurnId) {
      worker.parentTurnId = parentSnapshot.activeTurnId;
    }

    const turn: SubagentWorkerTurn = {
      prompt,
      response: '',
      toolCalls: [],
      startedAt: Date.now(),
      status: 'running',
    };
    worker.turns.push(turn);
    worker.status = 'running';
    worker.finishedAt = undefined;
    worker.error = undefined;
    worker.waitingForPermission = false;
    worker.liveUsage = emptyUsage();
    worker.currentStep = isFirstTurn ? 'Starting worker…' : 'Processing follow-up…';
    worker.lastProgressEmitAt = Date.now();
    this.bySlotId.set(worker.slotId, worker);
    this.emitWorkerUpdate(worker);

    const driver = this.options.getDriver();
    const systemPromptAppend = isFirstTurn
      ? this.buildWorkerSystemPrompt(worker, parent)
      : undefined;

    const usesGooglePrimary = worker.modelProvider === 'google';
    if (!usesGooglePrimary) {
      this.options.setSessionTarget(worker.slotId, {
        model: worker.model,
        ...(worker.effort ? { effort: worker.effort } : {}),
      });
    } else {
      this.options.clearSessionTarget(worker.slotId);
    }

    const driverModelId = usesGooglePrimary ? worker.model : toOpenAiModelId(worker.model);

    let turnPromise!: Promise<void>;
    turnPromise = (async () => {
      try {
        await driver.sendPrompt(
          {
            sessionId: worker.slotId,
            cwd: worker.workerCwd,
            model: driverModelId,
            effort: worker.effort ?? 'medium',
            mode: parentMode,
            ...(worker.cliConversationId ? { cliConversationId: worker.cliConversationId } : {}),
            ...(systemPromptAppend ? { systemPromptAppend } : {}),
          },
          prompt,
          undefined,
          {
            onInit: (info) => {
              if (info.cliConversationId) {
                worker.cliConversationId = info.cliConversationId;
              }
            },
            onTextDelta: (delta) => {
              turn.response = appendBoundedString(turn.response, delta, SUBAGENT_MAX_RESPONSE_CHARS);
              const now = Date.now();
              if (!worker.killed && worker.status === 'running' && now - worker.lastProgressEmitAt > 600) {
                worker.currentStep = 'Writing response…';
                worker.lastProgressEmitAt = now;
                this.emitWorkerUpdate(worker, { streaming: true });
              }
            },
            onThinkingDelta: (delta) => {
              turn.thinking = appendBoundedString(
                turn.thinking ?? '',
                delta,
                SUBAGENT_MAX_THINKING_CHARS,
              );
              const now = Date.now();
              if (!worker.killed && worker.status === 'running' && now - worker.lastProgressEmitAt > 800) {
                worker.currentStep = 'Reasoning…';
                worker.lastProgressEmitAt = now;
                this.emitWorkerUpdate(worker, { streaming: true });
              }
            },
            onContextUsage: (ctx) => {
              // Track live context occupancy (both ACP and OpenAI bridge workers) for auto-compaction & Swarm UI.
              if (worker.killed) return;
              worker.contextUsage = { ...ctx, updatedAt: Date.now() };
              // Primary Google workers (and OpenAI gateways without stream_options usage) emit
              // ACP `usage_update` context counts; mirror as live totalTokens floor while running.
              if (worker.status !== 'running') return;
              if (ctx.used > worker.liveUsage.totalTokens) {
                const diff = ctx.used - worker.liveUsage.totalTokens;
                worker.liveUsage = {
                  ...worker.liveUsage,
                  inputTokens: worker.liveUsage.inputTokens + diff,
                  totalTokens: ctx.used,
                };
                if (turn.status === 'running') {
                  turn.usage = { ...worker.liveUsage };
                }
                const now = Date.now();
                if (now - worker.lastProgressEmitAt > 600) {
                  worker.lastProgressEmitAt = now;
                  this.emitWorkerUpdate(worker);
                }
              }
            },
            onToolUpdate: (tool) => {
              const idx = turn.toolCalls.findIndex((t) => t.id === tool.id);
              if (idx >= 0) {
                turn.toolCalls[idx] = { ...tool, startedAt: turn.toolCalls[idx]!.startedAt };
              } else {
                turn.toolCalls.push(tool);
                if (turn.toolCalls.length > SWARM_MAX_IN_MEMORY_TOOLS_PER_TURN) {
                  turn.toolCalls.splice(0, turn.toolCalls.length - SWARM_MAX_IN_MEMORY_TOOLS_PER_TURN);
                }
                worker.toolCallCount += 1;
              }
              if (!worker.killed) {
                const now = Date.now();
                worker.currentStep = describeToolStep(tool);
                if (
                  idx < 0 ||
                  tool.status !== 'running' ||
                  now - worker.lastProgressEmitAt > 300
                ) {
                  worker.lastProgressEmitAt = now;
                  this.emitWorkerUpdate(worker, { streaming: tool.status === 'running' });
                }
              }
            },
            onPermissionRequest: async (request) => {
              const tagged: PermissionRequest = {
                ...request,
                sessionId: worker.parentSessionId,
                title: `[${worker.name} · ${worker.model}] ${request.title}`,
                description:
                  worker.workspaceMode === 'worktree' && worker.worktreePath
                    ? `${request.description} (isolated worktree: ${worker.worktreePath})`
                    : `${request.description} (shared workspace: ${worker.workerCwd})`,
              };
              worker.waitingForPermission = true;
              if (!worker.killed) {
                worker.status = 'waiting';
                worker.currentStep = 'Waiting for permission approval…';
                this.emitWorkerUpdate(worker);
              }
              try {
                return await this.options.requestParentPermission(worker.parentSessionId, tagged);
              } finally {
                worker.waitingForPermission = false;
                if (!worker.killed && turn.status === 'running') {
                  worker.status = 'running';
                  worker.currentStep = 'Resuming…';
                  this.emitWorkerUpdate(worker);
                  if (worker.pendingSteers && worker.pendingSteers.length > 0) {
                    void this.flushWorkerPendingSteers(parent, worker);
                  }
                }
              }
            },
            onTurnComplete: (result) => {
              if (result.cliConversationId) {
                worker.cliConversationId = result.cliConversationId;
              }
              if (!turn.response && result.response) {
                turn.response = result.response.slice(0, SUBAGENT_MAX_RESPONSE_CHARS);
              } else {
                turn.response = clampBoundedString(turn.response, SUBAGENT_MAX_RESPONSE_CHARS);
              }
              if (turn.thinking) {
                turn.thinking = clampBoundedString(turn.thinking, SUBAGENT_MAX_THINKING_CHARS);
              }
              // Compact older tool payloads and bound retained in-memory turns
              turn.toolCalls = turn.toolCalls.map(compactPersistedToolCall);
              if (worker.turns.length > SWARM_MAX_IN_MEMORY_TURNS) {
                const dropped = worker.turns.length - SWARM_MAX_IN_MEMORY_TURNS;
                worker.turns.splice(0, dropped);
                worker.lastCollectedTurn = Math.max(0, worker.lastCollectedTurn - dropped);
              }
              turn.status = result.status;
              turn.error = result.error;
              const finalUsage =
                result.usage && result.usage.totalTokens > 0
                  ? result.usage
                  : worker.liveUsage.totalTokens > 0
                    ? { ...worker.liveUsage }
                    : result.usage;
              turn.usage = finalUsage;
              turn.finishedAt = Date.now();
              worker.liveUsage = emptyUsage();

              if (finalUsage && finalUsage.totalTokens > 0) {
                worker.usage = addUsage(worker.usage, finalUsage);
                this.options.onWorkerUsage?.(worker.parentSessionId, {
                  model: worker.model,
                  inputTokens: finalUsage.inputTokens,
                  outputTokens: finalUsage.outputTokens,
                  thinkingTokens: finalUsage.thinkingTokens,
                  cacheReadTokens: finalUsage.cacheReadTokens,
                  totalTokens: finalUsage.totalTokens,
                  toolCalls: turn.toolCalls.length,
                  timestamp: turn.finishedAt,
                });
              }
            },
          },
        );
      } catch (err) {
        if (turn.status === 'running') {
          turn.status = 'error';
          turn.error = err instanceof Error ? err.message : String(err);
          turn.finishedAt = Date.now();
        }
      } finally {
        if (turn.status === 'running') {
          turn.status = worker.killed || worker.steering ? 'canceled' : 'done';
          turn.finishedAt = Date.now();
        }
        // Commit any uncollected live usage if turn ended abnormally without onTurnComplete
        if (worker.liveUsage.totalTokens > 0) {
          worker.usage = addUsage(worker.usage, worker.liveUsage);
          if (!turn.usage || turn.usage.totalTokens === 0) {
            turn.usage = { ...worker.liveUsage };
          }
          worker.liveUsage = emptyUsage();
        }

        // Subagent auto-compaction (post-turn threshold OR reactive overflow recovery with Tier-2 bridge trim)
        if (!worker.killed && !worker.steering) {
          const compactSettings =
            this.options.getAutoCompactionSettings?.() ?? DEFAULT_AUTO_COMPACTION_SETTINGS;
          if (compactSettings.applyToSubagents && worker.compactionFailures < 2) {
            const isOpenAiWorker = worker.modelProvider !== 'google';
            const overflow =
              turn.status === 'error' ? classifyContextOverflowError(turn.error) : { isOverflow: false };
            const effectiveWindow =
              overflow.observedContextWindow ?? this.resolveWorkerContextWindow(worker);
            const budget = computeEffectiveCompactionBudget({
              contextWindow: effectiveWindow,
              settings: compactSettings,
              isOpenAiModel: isOpenAiWorker,
            });
            const shouldProactive =
              turn.status === 'done' &&
              compactSettings.enabled &&
              Boolean(worker.contextUsage && worker.contextUsage.used >= budget.thresholdTokens) &&
              worker.turns.length > (worker.lastCompactedTurnCount ?? 0);
            const shouldRecoverOverflow =
              turn.status === 'error' && compactSettings.recoverOnOverflow && overflow.isOverflow;

            if (shouldProactive || shouldRecoverOverflow) {
              const compacted = await this.compactWorkerSlot(
                worker,
                driver,
                driverModelId,
                parentMode,
                effectiveWindow,
                isOpenAiWorker,
              );
              // Safe auto-retry once if overflow happened with 0 mutating tool calls.
              const hadMutatingTools = turn.toolCalls.some(
                (tc) =>
                  tc.status !== 'denied' &&
                  (tc.diff ||
                    tc.hasDiff ||
                    tc.kind === 'edit' ||
                    tc.kind === 'command' ||
                    tc.kind === 'mcp' ||
                    tc.kind === 'subagent'),
              );
              if (
                shouldRecoverOverflow &&
                compacted &&
                compactSettings.autoRetryOnOverflow &&
                !hadMutatingTools &&
                !worker.killed &&
                !worker.steering
              ) {
                worker.currentStep = 'Retrying turn after compaction…';
                this.emitWorkerUpdate(worker);
                const retryState: {
                  status: 'done' | 'error' | 'canceled';
                  response: string;
                  error?: string;
                  usage?: TokenUsage;
                } = { status: 'error', response: '' };
                try {
                  await driver.sendPrompt(
                    {
                      sessionId: worker.slotId,
                      cwd: worker.workerCwd,
                      model: driverModelId,
                      effort: worker.effort ?? 'medium',
                      mode: parentMode,
                    },
                    prompt,
                    undefined,
                    {
                      onTextDelta: (delta) => {
                        retryState.response = appendBoundedString(
                          retryState.response,
                          delta,
                          SUBAGENT_MAX_RESPONSE_CHARS,
                        );
                      },
                      onToolUpdate: (tool) => {
                        const idx = turn.toolCalls.findIndex((t) => t.id === tool.id);
                        if (idx >= 0) turn.toolCalls[idx] = tool;
                        else {
                          turn.toolCalls.push(tool);
                          worker.toolCallCount += 1;
                        }
                      },
                      onContextUsage: (ctx) => {
                        worker.contextUsage = { ...ctx, updatedAt: Date.now() };
                      },
                      onPermissionRequest: async (request) =>
                        this.options.requestParentPermission(worker.parentSessionId, {
                          ...request,
                          sessionId: worker.parentSessionId,
                          title: `[${worker.name} · ${worker.model}] ${request.title}`,
                        }),
                      onTurnComplete: (res) => {
                        retryState.status = res.status;
                        if (!retryState.response && res.response) retryState.response = res.response;
                        retryState.error = res.error;
                        retryState.usage = res.usage;
                      },
                    },
                  );
                } catch (retryErr) {
                  retryState.status = 'error';
                  retryState.error = retryErr instanceof Error ? retryErr.message : String(retryErr);
                }
                turn.status = retryState.status;
                if (retryState.response) turn.response = retryState.response;
                turn.error = retryState.status === 'done' ? undefined : retryState.error;
                turn.finishedAt = Date.now();
                if (retryState.usage && retryState.usage.totalTokens > 0) {
                  worker.usage = addUsage(worker.usage, retryState.usage);
                  turn.usage = turn.usage ? addUsage(turn.usage, retryState.usage) : retryState.usage;
                  this.options.onWorkerUsage?.(worker.parentSessionId, {
                    model: worker.model,
                    inputTokens: retryState.usage.inputTokens,
                    outputTokens: retryState.usage.outputTokens,
                    thinkingTokens: retryState.usage.thinkingTokens,
                    cacheReadTokens: retryState.usage.cacheReadTokens,
                    totalTokens: retryState.usage.totalTokens,
                    toolCalls: turn.toolCalls.length,
                    timestamp: turn.finishedAt,
                  });
                }
              }
            }
          }
        }

        if (worker.workspaceMode === 'worktree' && worker.worktreePath && !worker.killed && !worker.steering) {
          worker.gitSummary = await this.worktrees
            .inspectGitSummary(worker.worktreePath, worker.worktreeBranch, worker.baseCommit)
            .catch(() => worker.gitSummary);
        }

        if (!worker.killed && !worker.steering) {
          worker.currentStep = undefined;
          if (turn.status === 'done') {
            worker.status = 'waiting';
            worker.summary =
              summarizeFinalResponse(turn.response) ??
              (worker.gitSummary?.changedFiles.length
                ? `Changed ${worker.gitSummary.changedFiles.length} file${worker.gitSummary.changedFiles.length === 1 ? '' : 's'}`
                : 'Turn completed (waiting for follow-up)');
          } else if (turn.status === 'canceled') {
            worker.status = 'canceled';
            worker.finishedAt = Date.now();
            worker.summary = 'Canceled';
            // Release driver slot so canceled worker processes don't leak in RAM
            await this.releaseWorkerSlot(worker);
          } else {
            worker.status = 'error';
            worker.error = turn.error || 'Worker turn failed';
            worker.finishedAt = Date.now();
            worker.summary = summarizeTextLine(worker.error) ?? 'Error';
            // Release driver slot so errored worker processes don't leak in RAM
            await this.releaseWorkerSlot(worker);
          }
          this.emitWorkerUpdate(worker);
        }

        if (worker.activeTurnPromise === turnPromise) {
          worker.activeTurnPromise = undefined;
        }
        // If any soft steers were still staged for this turn when it finished cleanly, deliver them next.
        let followUpSteerPrompt: string | undefined;
        if (worker.pendingSteers && worker.pendingSteers.length > 0) {
          const forThisTurn = worker.pendingSteers.filter((entry) => entry.turn === turn);
          const others = worker.pendingSteers.filter((entry) => entry.turn !== turn);
          worker.pendingSteers = others.length > 0 ? others : undefined;
          if (forThisTurn.length > 0) {
            const dropIds = new Set(forThisTurn.map((e) => e.message.id));
            if (turn.steeredMessages) {
              turn.steeredMessages = turn.steeredMessages.filter((m) => !dropIds.has(m.id));
              if (turn.steeredMessages.length === 0) delete turn.steeredMessages;
            }
            if (!worker.killed && !worker.steering && turn.status === 'done') {
              followUpSteerPrompt = forThisTurn.map((e) => e.message.content).join('\n\n');
            }
          }
        }
        if (followUpSteerPrompt) {
          void this.launchWorkerTurn(parent, worker, followUpSteerPrompt, false);
        } else if (!worker.steering) {
          this.wakeWaiters(parent);
        }
      }
    })();

    worker.activeTurnPromise = turnPromise;
    return turnPromise;
  }

  private async compactWorkerSlot(
    worker: ManagedWorker,
    driver: CliDriver,
    driverModelId: string,
    parentMode: ExecutionMode,
    effectiveWindow: number,
    isOpenAiWorker: boolean,
  ): Promise<boolean> {
    worker.currentStep = 'Auto-compacting context…';
    this.emitWorkerUpdate(worker);
    const compactPrompt =
      '/compact Preserve the original task brief, modified files, worktree branch state, key findings, and remaining verification steps.';

    const runAttempt = async (): Promise<{
      ok: boolean;
      isOverflow: boolean;
      usage?: TokenUsage;
    }> => {
      const attemptState: {
        status: 'done' | 'error' | 'canceled';
        error?: string;
        errorKind?: 'context_overflow';
        usage?: TokenUsage;
      } = { status: 'error' };
      try {
        await driver.sendPrompt(
          {
            sessionId: worker.slotId,
            cwd: worker.workerCwd,
            model: driverModelId,
            effort: worker.effort ?? 'medium',
            mode: parentMode,
          },
          compactPrompt,
          undefined,
          {
            onTextDelta: () => {},
            onToolUpdate: () => {},
            onContextUsage: (ctx) => {
              worker.contextUsage = { ...ctx, updatedAt: Date.now() };
            },
            onPermissionRequest: async (req) => {
              const deny = req.options.find((o) => o.kind === 'reject_once') ?? req.options[0];
              return { optionId: deny?.optionId ?? 'reject_once', kind: deny?.kind ?? 'reject_once' };
            },
            onTurnComplete: (res) => {
              attemptState.status = res.status;
              attemptState.error = res.error;
              attemptState.errorKind = res.errorKind;
              attemptState.usage = res.usage;
            },
          },
        );
      } catch (err) {
        attemptState.status = 'error';
        attemptState.error = err instanceof Error ? err.message : String(err);
      }
      if (attemptState.usage && attemptState.usage.totalTokens > 0) {
        worker.usage = addUsage(worker.usage, attemptState.usage);
        this.options.onWorkerUsage?.(worker.parentSessionId, {
          model: worker.model,
          inputTokens: attemptState.usage.inputTokens,
          outputTokens: attemptState.usage.outputTokens,
          thinkingTokens: attemptState.usage.thinkingTokens,
          cacheReadTokens: attemptState.usage.cacheReadTokens,
          totalTokens: attemptState.usage.totalTokens,
          toolCalls: 0,
          timestamp: Date.now(),
        });
      }
      const isOverflow =
        attemptState.errorKind === 'context_overflow' ||
        classifyContextOverflowError(attemptState.error).isOverflow;
      return { ok: attemptState.status === 'done', isOverflow, usage: attemptState.usage };
    };

    let attempt = await runAttempt();
    if (
      !attempt.ok &&
      attempt.isOverflow &&
      isOpenAiWorker &&
      this.options.armBridgeEmergencyCompactTrim &&
      !worker.killed
    ) {
      const targetInputTokens = Math.max(4_096, Math.floor(effectiveWindow * 0.72));
      this.options.armBridgeEmergencyCompactTrim(worker.slotId, targetInputTokens);
      try {
        attempt = await runAttempt();
      } finally {
        this.options.disarmBridgeEmergencyCompactTrim?.(worker.slotId);
      }
    }

    if (attempt.ok) {
      worker.compactionCount += 1;
      worker.lastCompactedTurnCount = worker.turns.length;
      worker.compactionFailures = 0;
      return true;
    }
    worker.compactionFailures += 1;
    return false;
  }

  private formatWorkerTurnResult(worker: ManagedWorker): Record<string, unknown> {
    const lastTurn = worker.turns[worker.turns.length - 1];
    const durationMs = lastTurn
      ? (lastTurn.finishedAt ?? Date.now()) - lastTurn.startedAt
      : 0;
    return {
      name: worker.name,
      id: worker.id,
      preset: worker.presetId,
      role: worker.role,
      provider: worker.providerName,
      model: worker.model,
      ...(worker.effort ? { effort: worker.effort } : {}),
      status: worker.status,
      workspaceMode: worker.workspaceMode,
      ...(worker.worktreeBranch ? { branch: worker.worktreeBranch } : {}),
      ...(worker.worktreePath ? { worktreePath: worker.worktreePath } : {}),
      ...(worker.baseDirty ? { baseDirty: true } : {}),
      response: lastTurn?.response ?? '',
      ...(worker.error || lastTurn?.error ? { error: worker.error || lastTurn?.error } : {}),
      changedFiles: worker.gitSummary?.changedFiles ?? [],
      ...(worker.gitSummary?.diffStat ? { diffStat: worker.gitSummary.diffStat } : {}),
      toolCallCount: worker.toolCallCount,
      usage: worker.usage,
      durationMs,
      turnCount: worker.turns.length,
    };
  }

  private resolveTimeoutMs(rawTimeout: unknown): number {
    const cfg = this.options.getConfig();
    if (rawTimeout === undefined) return cfg.defaultTimeoutMs;
    if (
      typeof rawTimeout !== 'number' ||
      !Number.isInteger(rawTimeout) ||
      rawTimeout < SUBAGENT_MIN_TIMEOUT_MS ||
      rawTimeout > SUBAGENT_MAX_TIMEOUT_MS
    ) {
      throw new SubagentBridgeError(
        400,
        `timeoutMs must be an integer between ${SUBAGENT_MIN_TIMEOUT_MS} and ${SUBAGENT_MAX_TIMEOUT_MS}.`,
      );
    }
    return rawTimeout;
  }

  async handleSpawn(
    parentSessionId: string,
    cwd: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (isSubagentSlotId(parentSessionId)) {
      throw new SubagentBridgeError(403, 'Nested custom subagents are not allowed.');
    }

    const rawWorkers = rawInput.workers;
    if (!Array.isArray(rawWorkers) || rawWorkers.length === 0) {
      throw new SubagentBridgeError(400, 'workers must be a non-empty array.');
    }

    // Expand optional tasks[] sharding entries into individual worker specs
    interface NormalizedSpawnSpec {
      name: string;
      preset?: unknown;
      role?: unknown;
      brief: string;
      workspace?: unknown;
    }

    const expanded: NormalizedSpawnSpec[] = [];
    for (let i = 0; i < rawWorkers.length; i += 1) {
      const entry = rawWorkers[i];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new SubagentBridgeError(400, `workers[${i}] must be an object.`);
      }
      const w = entry as Record<string, unknown>;
      // Enforce Presets + Default only: explicitly reject raw model overrides
      if ('model' in w && w.model !== undefined) {
        throw new SubagentBridgeError(
          400,
          "Arbitrary 'model' selection is disabled (Presets + Default only). Specify a configured 'preset' ID or omit 'preset' to use the default model.",
        );
      }

      const allowedKeys = new Set(['name', 'preset', 'role', 'brief', 'workspace', 'tasks']);
      for (const k of Object.keys(w)) {
        if (!allowedKeys.has(k)) {
          throw new SubagentBridgeError(400, `Unknown property '${k}' on workers[${i}].`);
        }
      }

      const baseName = typeof w.name === 'string' ? w.name.trim().toLowerCase() : '';
      const brief = typeof w.brief === 'string' ? w.brief.trim() : '';
      if (!baseName) {
        throw new SubagentBridgeError(400, `workers[${i}].name is required.`);
      }
      if (!brief) {
        throw new SubagentBridgeError(400, `workers[${i}].brief is required.`);
      }

      if (w.tasks !== undefined) {
        if (!Array.isArray(w.tasks) || w.tasks.length === 0 || !w.tasks.every((t) => typeof t === 'string' && t.trim())) {
          throw new SubagentBridgeError(
            400,
            `workers[${i}].tasks must be a non-empty array of non-empty strings.`,
          );
        }
        w.tasks.forEach((slice, idx) => {
          const shardName = `${baseName}-${idx + 1}`;
          expanded.push({
            name: shardName,
            preset: w.preset,
            role: w.role,
            brief: `${brief}\n\nAssigned slice (${idx + 1}/${(w.tasks as string[]).length}): ${(slice as string).trim()}`,
            workspace: w.workspace,
          });
        });
      } else {
        expanded.push({
          name: baseName,
          preset: w.preset,
          role: w.role,
          brief,
          workspace: w.workspace,
        });
      }
    }

    if (expanded.length > SUBAGENT_MAX_CONCURRENT) {
      throw new SubagentBridgeError(
        400,
        `Cannot spawn ${expanded.length} workers at once; maximum is ${SUBAGENT_MAX_CONCURRENT}.`,
      );
    }

    const parent = this.getOrCreateParent(parentSessionId);
    const cfg = this.options.getConfig();

    const runningCount = [...parent.byName.values()].filter((w) => Boolean(w.activeTurnPromise)).length;
    if (runningCount + expanded.length > cfg.maxConcurrent) {
      throw new SubagentBridgeError(
        429,
        `Concurrency limit exceeded: ${runningCount} worker(s) running, spawning ${expanded.length} would exceed maxConcurrent (${cfg.maxConcurrent}).`,
      );
    }

    // Validate all specs before creating any worktrees or spawning processes
    const batchNames = new Set<string>();
    const validated = expanded.map((spec) => {
      if (!SUBAGENT_WORKER_NAME_RE.test(spec.name) || RESERVED_WORKER_NAMES.has(spec.name)) {
        throw new SubagentBridgeError(
          400,
          `Invalid worker name '${spec.name}'. Must match ^[a-z0-9][a-z0-9_-]{0,23}$ and not be 'all' or 'coordinator'.`,
        );
      }
      if (batchNames.has(spec.name)) {
        throw new SubagentBridgeError(400, `Duplicate worker name '${spec.name}' in spawn batch.`);
      }
      batchNames.add(spec.name);

      const existing = parent.byName.get(spec.name);
      if (existing && !existing.killed && (existing.status === 'running' || existing.status === 'waiting')) {
        throw new SubagentBridgeError(
          409,
          `Worker '${spec.name}' already exists (status: ${existing.status}). Use subagent_message to continue it or subagent_kill first.`,
        );
      }

      const resolved = this.resolvePresetAndModel(spec.preset, spec.workspace, spec.role);
      return { spec, resolved };
    });

    const parentSession = this.options.getParentSession(parentSessionId);
    const effectiveCwd = parentSession?.cwd || cwd || process.cwd();

    const createdWorkers: ManagedWorker[] = [];
    const createdWorktreesForRollback: Array<{ repoRoot: string; worktreePath: string; branch: string }> = [];

    try {
      for (const { spec, resolved } of validated) {
        let workerCwd = effectiveCwd;
        let worktreePath: string | undefined;
        let worktreeBranch: string | undefined;
        let repoRoot: string | undefined;
        let baseCommit: string | undefined;
        let baseDirty: boolean | undefined;

        if (resolved.workspace === 'worktree') {
          const wt = await this.worktrees.createWorktree(parentSessionId, effectiveCwd, spec.name);
          workerCwd = wt.workerCwd;
          worktreePath = wt.worktreePath;
          worktreeBranch = wt.branch;
          repoRoot = wt.repoRoot;
          baseCommit = wt.baseCommit;
          baseDirty = wt.baseDirty;
          createdWorktreesForRollback.push({
            repoRoot: wt.repoRoot,
            worktreePath: wt.worktreePath,
            branch: wt.branch,
          });
        }

        const nonce = randomBytes(4).toString('hex');
        const slotId = `sub:${parentSessionId}:${spec.name}:${nonce}`;
        const worker: ManagedWorker = {
          id: slotId,
          slotId,
          parentSessionId,
          parentTurnId: parentSession?.activeTurnId,
          parentCwd: effectiveCwd,
          name: spec.name,
          role: resolved.role,
          presetId: resolved.presetId,
          modelProvider: resolved.modelProvider,
          providerName: resolved.providerName,
          model: resolved.model,
          brief: spec.brief,
          effort: resolved.effort,
          systemPrompt: resolved.systemPrompt,
          workspaceMode: resolved.workspace,
          workerCwd,
          worktreePath,
          worktreeBranch,
          repoRoot,
          baseCommit,
          baseDirty,
          status: 'running',
          killed: false,
          waitingForPermission: false,
          startedAt: Date.now(),
          toolCallCount: 0,
          usage: emptyUsage(),
          liveUsage: emptyUsage(),
          compactionCount: 0,
          compactionFailures: 0,
          turns: [],
          lastCollectedTurn: 0,
          lastProgressEmitAt: 0,
        };
        createdWorkers.push(worker);
      }
    } catch (err) {
      // Roll back any worktrees created before the failure
      await Promise.all(
        createdWorktreesForRollback.map((wt) =>
          this.worktrees.removeWorktree(wt.repoRoot, wt.worktreePath, wt.branch, true).catch(() => undefined),
        ),
      );
      throw err;
    }

    // Register & launch all workers in parallel (close any displaced non-killed slot first)
    for (let i = 0; i < createdWorkers.length; i += 1) {
      const worker = createdWorkers[i]!;
      const brief = validated[i]!.spec.brief;
      const prev = parent.byName.get(worker.name);
      if (prev && !prev.killed) {
        prev.killed = true;
        void this.releaseWorkerSlot(prev);
      }
      parent.byName.set(worker.name, worker);
      parent.byId.set(worker.id, worker);
      this.pushBoardEntry(parent, {
        author: 'coordinator',
        message: `@${worker.name} ${brief.slice(0, SWARM_BRIEF_MAX_CHARS)}`,
        kind: 'brief',
      });
      void this.launchWorkerTurn(parent, worker, brief, true);
    }
    if (createdWorkers.length > 0) {
      this.options.onBoardUpdate(parentSessionId, parent.title, parent.board);
      this.schedulePersist(parentSessionId);
    }

    const spawnedSummaries = createdWorkers.map((w) => ({
      name: w.name,
      id: w.id,
      preset: w.presetId,
      role: w.role,
      provider: w.providerName,
      model: w.model,
      ...(w.effort ? { effort: w.effort } : {}),
      workspaceMode: w.workspaceMode,
      ...(w.worktreeBranch ? { worktreeBranch: w.worktreeBranch } : {}),
      ...(w.worktreePath ? { worktreePath: w.worktreePath } : {}),
      ...(w.baseDirty ? { baseDirty: true, warning: 'Parent repository had uncommitted changes; worktree started from HEAD.' } : {}),
      status: w.status,
    }));

    if (rawInput.wait === true) {
      const waitRes = await this.handleWait(parentSessionId, {
        names: createdWorkers.map((w) => w.name),
        mode: 'all',
        ...(rawInput.timeoutMs !== undefined ? { timeoutMs: rawInput.timeoutMs } : {}),
      });
      return {
        workers: spawnedSummaries,
        ...waitRes,
      };
    }

    return { workers: spawnedSummaries };
  }

  async handleWait(
    parentSessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parent = this.parents.get(parentSessionId);
    const mode = rawInput.mode === 'any' ? 'any' : rawInput.mode === undefined || rawInput.mode === 'all' ? 'all' : null;
    if (!mode) {
      throw new SubagentBridgeError(400, "mode must be 'all' or 'any'.");
    }
    const requestedTimeoutMs = this.resolveTimeoutMs(rawInput.timeoutMs);
    const effectiveTimeoutMs = Math.min(requestedTimeoutMs, SUBAGENT_MCP_SAFE_WAIT_MS);

    if (!parent || parent.byName.size === 0) {
      return { results: [], stillRunning: [], runningDetails: [], timedOut: false };
    }

    let targets: ManagedWorker[];
    if (rawInput.names !== undefined) {
      if (!Array.isArray(rawInput.names) || !rawInput.names.every((n) => typeof n === 'string')) {
        throw new SubagentBridgeError(400, 'names must be an array of worker name strings.');
      }
      if (rawInput.names.length === 0) {
        targets = [...parent.byName.values()].filter((w) => !w.killed);
      } else {
        targets = rawInput.names.map((rawName) => {
          const key = rawName.trim().toLowerCase();
          const worker = parent.byName.get(key);
          if (!worker) {
            throw new SubagentBridgeError(404, `Unknown worker '${rawName}'.`);
          }
          return worker;
        });
      }
    } else {
      const nonKilled = [...parent.byName.values()].filter((w) => !w.killed);
      const pending = nonKilled.filter(
        (w) => Boolean(w.activeTurnPromise) || w.turns.length > w.lastCollectedTurn,
      );
      targets = pending.length > 0 ? pending : nonKilled;
    }

    const isSettled = (w: ManagedWorker): boolean => !w.activeTurnPromise;
    const alreadyDone =
      targets.length === 0 ||
      (mode === 'any' ? targets.some(isSettled) : targets.every(isSettled));

    let reason: 'completed' | 'canceled' | 'timeout' = 'completed';
    if (!alreadyDone) {
      reason = await new Promise<'completed' | 'canceled' | 'timeout'>((resolve) => {
        const waiter: Waiter = {
          targetIds: new Set(targets.map((w) => w.id)),
          mode,
          resolve,
          timer: setTimeout(() => {
            parent.waiters.delete(waiter);
            resolve('timeout');
          }, effectiveTimeoutMs),
        };
        waiter.timer.unref?.();
        parent.waiters.add(waiter);
      });
    }

    const settledTargets = targets.filter((w) => !w.activeTurnPromise);
    for (const w of settledTargets) {
      w.lastCollectedTurn = w.turns.length;
    }
    const results = settledTargets.map((w) => this.formatWorkerTurnResult(w));
    const runningWorkers = [...parent.byName.values()].filter((w) => Boolean(w.activeTurnPromise));
    const stillRunning = runningWorkers.map((w) => w.name);
    const runningDetails = runningWorkers.map((w) => {
      const activeTurn = w.turns[w.turns.length - 1];
      return {
        name: w.name,
        status: w.status,
        provider: w.providerName,
        model: w.model,
        ...(w.currentStep ? { currentStep: w.currentStep } : {}),
        toolCallCount: w.toolCallCount,
        tokens: this.effectiveUsage(w).totalTokens,
        durationMs: activeTurn ? Math.max(0, Date.now() - activeTurn.startedAt) : 0,
        recentTools: summarizeRecentTools(w, 3),
      };
    });

    return {
      results,
      stillRunning,
      ...(runningDetails.length > 0 ? { runningDetails } : {}),
      timedOut: reason === 'timeout',
      ...(reason === 'timeout' && effectiveTimeoutMs < requestedTimeoutMs
        ? { cappedTimeoutMs: effectiveTimeoutMs }
        : {}),
      ...(reason === 'canceled' ? { canceled: true } : {}),
    };
  }

  /** Peek at a running or settled worker's recent tool calls, live tokens, response/thinking tail, and git changes. */
  async handleInspect(
    parentSessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const rawName = typeof rawInput.name === 'string' ? rawInput.name.trim() : '';
    if (!rawName) {
      throw new SubagentBridgeError(400, 'name is required.');
    }
    const maxToolsRaw = typeof rawInput.maxTools === 'number' && Number.isFinite(rawInput.maxTools)
      ? Math.round(rawInput.maxTools)
      : 8;
    const maxTools = Math.max(1, Math.min(20, maxToolsRaw));

    this.ensureParentHydrated(parentSessionId);
    const found = this.findWorker(parentSessionId, rawName);
    if (!found) {
      throw new SubagentBridgeError(404, `Unknown worker '${rawName}'.`);
    }
    const { worker } = found;

    if (worker.workspaceMode === 'worktree' && worker.worktreePath && !worker.killed) {
      worker.gitSummary = await this.worktrees
        .inspectGitSummary(worker.worktreePath, worker.worktreeBranch, worker.baseCommit)
        .catch(() => worker.gitSummary);
    }

    const lastTurn = worker.turns[worker.turns.length - 1];
    const durationMs = lastTurn
      ? Math.max(0, (lastTurn.finishedAt ?? Date.now()) - lastTurn.startedAt)
      : 0;
    const usage = this.effectiveUsage(worker);
    const responseTail = lastTurn?.response ? lastTurn.response.slice(-2_000) : '';
    const thinkingTail = lastTurn?.thinking ? lastTurn.thinking.slice(-1_200) : '';

    return {
      name: worker.name,
      id: worker.id,
      preset: worker.presetId,
      role: worker.role,
      provider: worker.providerName,
      modelProvider: worker.modelProvider,
      model: worker.model,
      ...(worker.effort ? { effort: worker.effort } : {}),
      status: worker.status,
      workspaceMode: worker.workspaceMode,
      ...(worker.worktreeBranch ? { branch: worker.worktreeBranch } : {}),
      ...(worker.currentStep ? { currentStep: worker.currentStep } : {}),
      ...(worker.summary ? { summary: worker.summary } : {}),
      ...(worker.error ? { error: worker.error } : {}),
      durationMs,
      toolCallCount: worker.toolCallCount,
      turnCount: worker.turns.length,
      tokens: usage.totalTokens,
      usage,
      ...(worker.contextUsage ? { contextUsage: worker.contextUsage } : {}),
      ...(worker.compactionCount > 0 ? { compactionCount: worker.compactionCount } : {}),
      recentTools: summarizeRecentTools(worker, maxTools),
      ...(lastTurn?.steeredMessages?.length
        ? {
            steeredMessages: lastTurn.steeredMessages.map((sm) => ({
              content: sm.content.slice(0, 500),
              status: sm.status,
              createdAt: sm.createdAt,
            })),
          }
        : {}),
      changedFiles: worker.gitSummary?.changedFiles ?? [],
      ...(worker.gitSummary?.diffStat ? { diffStat: worker.gitSummary.diffStat } : {}),
      ...(responseTail ? { responseTail } : {}),
      ...(thinkingTail ? { thinkingTail } : {}),
    };
  }

  private async flushWorkerPendingSteers(
    parent: ParentSwarmState,
    worker: ManagedWorker,
  ): Promise<void> {
    if (worker.flushingSteers || worker.killed) return;
    worker.flushingSteers = true;
    try {
      const driver = this.options.getDriver();
      const parentSnapshot = this.options.getParentSession(worker.parentSessionId);
      const parentMode: ExecutionMode = parentSnapshot?.mode ?? 'auto';
      const driverModelId =
        worker.modelProvider === 'google' ? worker.model : toOpenAiModelId(worker.model);

      while (!worker.killed && !worker.waitingForPermission) {
        const queue = worker.pendingSteers;
        if (!queue || queue.length === 0) {
          worker.pendingSteers = undefined;
          return;
        }
        const head = queue[0]!;
        if (!driver.steerPrompt || head.turn.status !== 'running' || !worker.activeTurnPromise) {
          return;
        }
        const res = await driver.steerPrompt(
          {
            sessionId: worker.slotId,
            cwd: worker.workerCwd,
            model: driverModelId,
            effort: worker.effort ?? 'medium',
            mode: parentMode,
          },
          head.message.content,
          undefined,
        );
        if (res.outcome === 'delivered') {
          queue.shift();
          if (queue.length === 0) worker.pendingSteers = undefined;
          head.message.status = 'delivered';
          head.message.deliveredAt = Date.now();
          worker.currentStep = 'Steered · continuing…';
          this.emitWorkerUpdate(worker);
          this.schedulePersist(worker.parentSessionId);
          continue;
        }
        if (res.outcome === 'waiting_permission') {
          return;
        }
        // 'not_running' or 'unsupported': let turn completion / fallback handle remaining entries.
        queue.shift();
        if (queue.length === 0) worker.pendingSteers = undefined;
        if (head.turn.steeredMessages) {
          head.turn.steeredMessages = head.turn.steeredMessages.filter(
            (m) => m.id !== head.message.id,
          );
          if (head.turn.steeredMessages.length === 0) delete head.turn.steeredMessages;
        }
        if (res.outcome === 'not_running' && !worker.activeTurnPromise && !worker.killed) {
          void this.launchWorkerTurn(parent, worker, head.message.content, false);
          return;
        }
      }
    } finally {
      worker.flushingSteers = false;
    }
  }

  async handleMessage(
    parentSessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const name = typeof rawInput.name === 'string' ? rawInput.name.trim().toLowerCase() : '';
    const message = typeof rawInput.message === 'string' ? rawInput.message.trim() : '';
    const steer = rawInput.steer === true;
    const interrupt = rawInput.interrupt === true;
    if (!name || !message) {
      throw new SubagentBridgeError(400, 'name and message are required.');
    }

    const parent = this.parents.get(parentSessionId);
    const worker = parent?.byName.get(name);
    if (!parent || !worker) {
      throw new SubagentBridgeError(404, `Unknown worker '${name}'.`);
    }
    if (worker.killed) {
      throw new SubagentBridgeError(409, `Worker '${name}' has been killed and cannot receive messages.`);
    }

    const wasRunning = Boolean(worker.activeTurnPromise);
    if (wasRunning && !steer) {
      throw new SubagentBridgeError(
        409,
        `Worker '${name}' is still running. Call subagent_wait first, or pass steer: true to guide its active turn.`,
      );
    }

    const cfg = this.options.getConfig();
    const otherRunningCount = [...parent.byName.values()].filter(
      (w) => w.id !== worker.id && Boolean(w.activeTurnPromise),
    ).length;
    if (otherRunningCount + 1 > cfg.maxConcurrent) {
      throw new SubagentBridgeError(
        429,
        `Concurrency limit exceeded: ${otherRunningCount} worker(s) running (maxConcurrent=${cfg.maxConcurrent}).`,
      );
    }

    const shouldWait = rawInput.wait !== false;
    const timeoutMs = this.resolveTimeoutMs(rawInput.timeoutMs);

    if (wasRunning && steer) {
      const driver = this.options.getDriver();
      const activeTurn = worker.turns[worker.turns.length - 1];

      // Non-interrupting soft steer when driver supports concurrent `session/prompt` and caller did not ask to hard-interrupt.
      if (driver.steerPrompt && !interrupt && activeTurn && activeTurn.status === 'running') {
        const parentSnapshot = this.options.getParentSession(worker.parentSessionId);
        const parentMode: ExecutionMode = parentSnapshot?.mode ?? 'auto';
        const driverModelId =
          worker.modelProvider === 'google' ? worker.model : toOpenAiModelId(worker.model);
        const steeredMsg: SteeredMessage = {
          id: randomUUID(),
          content: message,
          createdAt: Date.now(),
          status: 'pending_permission',
        };

        let softOutcome: 'delivered' | 'pending_permission' | 'not_running' | 'unsupported';
        if (worker.waitingForPermission || (worker.pendingSteers && worker.pendingSteers.length > 0)) {
          softOutcome = 'pending_permission';
        } else {
          const res = await driver.steerPrompt(
            {
              sessionId: worker.slotId,
              cwd: worker.workerCwd,
              model: driverModelId,
              effort: worker.effort ?? 'medium',
              mode: parentMode,
            },
            message,
            undefined,
          );
          softOutcome = res.outcome === 'waiting_permission' ? 'pending_permission' : res.outcome;
        }

        if (softOutcome === 'delivered' || softOutcome === 'pending_permission') {
          if (softOutcome === 'delivered') {
            steeredMsg.status = 'delivered';
            steeredMsg.deliveredAt = Date.now();
            worker.currentStep = 'Steered · continuing…';
          } else {
            worker.pendingSteers = [...(worker.pendingSteers ?? []), { turn: activeTurn, message: steeredMsg }];
          }
          if (!activeTurn.steeredMessages) activeTurn.steeredMessages = [];
          activeTurn.steeredMessages.push(steeredMsg);
          this.emitWorkerUpdate(worker);
          this.schedulePersist(parentSessionId);

          if (!shouldWait) {
            return {
              name: worker.name,
              id: worker.id,
              status: worker.status,
              steered: true,
              ...(softOutcome === 'pending_permission' ? { pendingPermission: true } : {}),
            };
          }

          const waitRes = await this.handleWait(parentSessionId, {
            names: [worker.name],
            mode: 'all',
            timeoutMs,
          });
          const first = Array.isArray(waitRes.results) ? waitRes.results[0] : undefined;
          return first
            ? { ...(first as Record<string, unknown>), timedOut: waitRes.timedOut, steered: true }
            : { name: worker.name, status: worker.status, ...waitRes, steered: true };
        }

        if (softOutcome === 'not_running') {
          // Turn completed just before the steer landed — launch a normal follow-up turn without canceling.
          void this.launchWorkerTurn(parent, worker, message, false);
          if (!shouldWait) {
            return { name: worker.name, id: worker.id, status: worker.status, steered: true };
          }
          const waitRes = await this.handleWait(parentSessionId, {
            names: [worker.name],
            mode: 'all',
            timeoutMs,
          });
          const first = Array.isArray(waitRes.results) ? waitRes.results[0] : undefined;
          return first
            ? { ...(first as Record<string, unknown>), timedOut: waitRes.timedOut, steered: true }
            : { name: worker.name, status: worker.status, ...waitRes, steered: true };
        }
        // 'unsupported': fall through to cancel-and-redirect below.
      }

      const prevTurn = worker.activeTurnPromise;
      worker.pendingSteers = undefined;
      worker.steering = true;
      worker.currentStep = 'Steering worker…';
      this.emitWorkerUpdate(worker);
      try {
        await driver.cancelTurn(worker.slotId).catch(() => undefined);
        if (prevTurn) {
          let steerTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              prevTurn.catch(() => undefined),
              new Promise<void>((r) => {
                steerTimer = setTimeout(r, 5_000);
                steerTimer.unref?.();
              }),
            ]);
          } finally {
            if (steerTimer) clearTimeout(steerTimer);
          }
        }
      } finally {
        worker.steering = false;
      }
      if (worker.killed) {
        throw new SubagentBridgeError(409, `Worker '${name}' was killed while steering.`);
      }
    }

    void this.launchWorkerTurn(parent, worker, message, false);

    if (!shouldWait) {
      return {
        name: worker.name,
        id: worker.id,
        status: worker.status,
        ...(wasRunning && steer ? { steered: true } : {}),
      };
    }

    const waitRes = await this.handleWait(parentSessionId, {
      names: [worker.name],
      mode: 'all',
      timeoutMs,
    });
    const first = Array.isArray(waitRes.results) ? waitRes.results[0] : undefined;
    return first
      ? { ...(first as Record<string, unknown>), timedOut: waitRes.timedOut, ...(wasRunning && steer ? { steered: true } : {}) }
      : { name: worker.name, status: worker.status, ...waitRes, ...(wasRunning && steer ? { steered: true } : {}) };
  }

  handleBoard(
    parentSessionId: string,
    rawInput: Record<string, unknown>,
  ): Record<string, unknown> {
    const action = typeof rawInput.action === 'string' ? rawInput.action.trim().toLowerCase() : '';
    const parent = this.getOrCreateParent(parentSessionId);
    const cfg = this.options.getConfig();
    const oai = this.options.getOpenAiConfig();

    if (action === 'status') {
      const primary = this.getPrimaryModelsInfo();
      const customProviderName = oai.baseUrl ? getOpenAiProviderDisplayName(oai) : undefined;
      const catalogMap = new Map(normalizeOpenAiModelCatalog(oai).map((m) => [m.id, m]));
      const googleMap = new Map(primary.models.map((m) => [m.id, m]));
      const defaultModel =
        cfg.defaultModel ||
        (isOpenAiProviderEnabled(oai) ? stripOpenAiModelPrefix(oai.model || '') : primary.models[0]?.id || '');
      const defaultProvider = this.resolveModelProviderForConfig(
        defaultModel,
        cfg.defaultProvider,
        catalogMap,
        googleMap,
      );

      const workers = [...parent.byName.values()].map((w) => {
        const lastTurn = w.turns[w.turns.length - 1];
        const durationMs = lastTurn
          ? Math.max(0, (lastTurn.finishedAt ?? Date.now()) - lastTurn.startedAt)
          : 0;
        const recentTools = summarizeRecentTools(w, 3);
        return {
          name: w.name,
          id: w.id,
          preset: w.presetId,
          role: w.role,
          provider: w.providerName,
          modelProvider: w.modelProvider,
          model: w.model,
          ...(w.effort ? { effort: w.effort } : {}),
          status: w.status,
          workspaceMode: w.workspaceMode,
          ...(w.worktreeBranch ? { branch: w.worktreeBranch } : {}),
          ...(w.currentStep ? { currentStep: w.currentStep } : {}),
          ...(w.summary ? { summary: w.summary } : {}),
          toolCallCount: w.toolCallCount,
          tokens: this.effectiveUsage(w).totalTokens,
          durationMs,
          ...(recentTools.length > 0 ? { recentTools } : {}),
          turns: w.turns.length,
          killed: w.killed,
        };
      });
      const runningCount = workers.filter((w) => w.status === 'running').length;
      return {
        ...(parent.title ? { title: parent.title } : {}),
        provider: customProviderName,
        ...(primary.ready && primary.models.length > 0 ? { googleReady: true, googleProvider: primary.label } : {}),
        defaultModel,
        defaultProvider,
        ...(cfg.defaultEffort ? { defaultEffort: cfg.defaultEffort } : {}),
        defaultWorkspace: cfg.defaultWorkspace,
        presets: cfg.presets.map((p) => {
          const prov = this.resolveModelProviderForConfig(p.model, p.provider, catalogMap, googleMap);
          return {
            id: p.id,
            label: p.label,
            model: p.model,
            provider: prov,
            providerName: prov === 'google' ? primary.label : customProviderName || 'Custom Provider',
            ...(p.effort ? { effort: p.effort } : {}),
            workspace: p.workspace ?? cfg.defaultWorkspace,
            ...(p.workspace ? {} : { usesDefaultWorkspace: true }),
          };
        }),
        maxConcurrent: cfg.maxConcurrent,
        runningCount,
        workers,
        boardEntries: parent.board.slice(-15),
      };
    }

    if (action === 'read') {
      return {
        ...(parent.title ? { title: parent.title } : {}),
        entries: parent.board,
      };
    }

    if (action === 'post') {
      const message = typeof rawInput.message === 'string' ? rawInput.message.trim() : '';
      if (!message) {
        throw new SubagentBridgeError(400, "message is required when action is 'post'.");
      }
      const entry = this.pushBoardEntry(parent, {
        author: 'coordinator',
        message: message.slice(0, SWARM_MESSAGE_MAX_CHARS),
        kind: 'post',
      });
      this.options.onBoardUpdate(parentSessionId, parent.title, parent.board);
      this.schedulePersist(parentSessionId);
      return { ok: true, entry, totalEntries: parent.board.length };
    }

    if (action === 'title') {
      const title = typeof rawInput.title === 'string' ? rawInput.title.trim().slice(0, 120) : '';
      if (!title) {
        throw new SubagentBridgeError(400, "title is required when action is 'title'.");
      }
      parent.title = title;
      this.options.onBoardUpdate(parentSessionId, parent.title, parent.board);
      this.schedulePersist(parentSessionId);
      return { ok: true, title };
    }

    throw new SubagentBridgeError(400, "action must be 'status', 'read', 'post', or 'title'.");
  }

  private async killSingleWorker(
    parent: ParentSwarmState,
    worker: ManagedWorker,
    removeWorktree: boolean,
    deleteBranch: boolean,
  ): Promise<{
    name: string;
    id: string;
    status: SubagentActivity['status'];
    removedWorktree: boolean;
    deletedBranch: boolean;
  }> {
    const pendingTurn = worker.activeTurnPromise;
    const wasRunning = Boolean(pendingTurn);
    worker.killed = true;
    worker.pendingSteers = undefined;
    worker.currentStep = undefined;
    worker.status = wasRunning ? 'canceled' : worker.status === 'error' ? 'error' : 'done';
    worker.finishedAt = worker.finishedAt ?? Date.now();
    if (wasRunning) {
      worker.summary = 'Stopped';
    }

    const driver = this.options.getDriver();
    if (wasRunning) {
      await driver.cancelTurn(worker.slotId).catch(() => undefined);
    }
    await driver.closeSession(worker.slotId).catch(() => undefined);
    this.options.clearSessionTarget(worker.slotId);
    this.bySlotId.delete(worker.slotId);
    worker.activeTurnPromise = undefined;

    // Wait briefly for the canceled turn's async teardown to release any file handles inside the worktree
    // before running `git worktree remove` and `git branch -D`.
    if (pendingTurn && removeWorktree) {
      let killWaitTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          pendingTurn.catch(() => undefined),
          new Promise<void>((r) => {
            killWaitTimer = setTimeout(r, 2_500);
            killWaitTimer.unref?.();
          }),
        ]);
      } finally {
        if (killWaitTimer) clearTimeout(killWaitTimer);
      }
    }

    let removedWorktree = false;
    let deletedBranch = false;
    if (removeWorktree && worker.worktreePath) {
      const res = await this.worktrees
        .removeWorktree(worker.repoRoot, worker.worktreePath, worker.worktreeBranch, deleteBranch)
        .catch(() => ({ removedWorktree: false, deletedBranch: false }));
      removedWorktree = res.removedWorktree;
      deletedBranch = res.deletedBranch;
      if (removedWorktree) {
        worker.worktreePath = undefined;
      }
    }

    this.emitWorkerUpdate(worker);
    this.wakeWaiters(parent);
    // During `disposeParent` the snapshot is already persisted (with the pre-teardown statuses
    // that map to `stopped` on rehydration), so per-worker flushes are suppressed.
    if (!parent.disposing) await this.flushParentPersist(worker.parentSessionId);

    return {
      name: worker.name,
      id: worker.id,
      status: worker.status,
      removedWorktree,
      deletedBranch,
    };
  }

  async handleKill(
    parentSessionId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const name = typeof rawInput.name === 'string' ? rawInput.name.trim().toLowerCase() : '';
    if (!name) {
      throw new SubagentBridgeError(400, "name is required (worker name or 'all').");
    }
    const removeWorktree = rawInput.removeWorktree === true;
    const deleteBranch = rawInput.deleteBranch === true;
    const parent = this.parents.get(parentSessionId);
    if (!parent) {
      if (name === 'all') return { killed: [] };
      throw new SubagentBridgeError(404, `Unknown worker '${name}'.`);
    }

    if (name === 'all') {
      const targets = [...parent.byId.values()].filter((w) => !w.killed);
      const killed = await Promise.all(
        targets.map((w) => this.killSingleWorker(parent, w, removeWorktree, deleteBranch)),
      );
      return { killed };
    }

    const worker = parent.byName.get(name) ?? parent.byId.get(rawInput.name as string);
    if (!worker) {
      throw new SubagentBridgeError(404, `Unknown worker '${name}'.`);
    }

    const result = await this.killSingleWorker(parent, worker, removeWorktree, deleteBranch);
    return { killed: [result] };
  }

  // --- REST & lifecycle helpers ---

  /** Resolve a worker by id (exact) or roster name (case-insensitive). */
  private findWorker(
    parentSessionId: string,
    workerIdOrName: string,
  ): { parent: ParentSwarmState; worker: ManagedWorker } | undefined {
    const parent = this.parents.get(parentSessionId);
    if (!parent) return undefined;
    const key = typeof workerIdOrName === 'string' ? workerIdOrName.trim() : '';
    if (!key) return undefined;
    const worker = parent.byId.get(key) ?? parent.byName.get(key.toLowerCase());
    if (!worker) return undefined;
    return { parent, worker };
  }

  listForSession(parentSessionId: string): {
    title?: string;
    entries: SubagentBoardEntry[];
    workers: SubagentActivity[];
  } {
    this.ensureParentHydrated(parentSessionId);
    const parent = this.parents.get(parentSessionId);
    if (!parent) {
      return { entries: [], workers: [] };
    }
    return {
      ...(parent.title ? { title: parent.title } : {}),
      entries: [...parent.board],
      workers: [...parent.byId.values()].map((w) => this.toActivity(w)),
    };
  }

  async getWorkerDetail(
    parentSessionId: string,
    workerIdOrName: string,
  ): Promise<SubagentWorkerDetail | undefined> {
    this.ensureParentHydrated(parentSessionId);
    const found = this.findWorker(parentSessionId, workerIdOrName);
    if (!found) return undefined;
    const { worker } = found;

    if (worker.workspaceMode === 'worktree' && worker.worktreePath) {
      worker.gitSummary = await this.worktrees
        .inspectGitSummary(worker.worktreePath, worker.worktreeBranch, worker.baseCommit)
        .catch(() => worker.gitSummary);
    }

    return {
      worker: this.toActivity(worker),
      turns: worker.turns.map((t) => ({
        ...t,
        toolCalls: t.toolCalls.map((tc) => ({ ...tc })),
        ...(t.steeredMessages?.length
          ? { steeredMessages: t.steeredMessages.map((sm) => ({ ...sm })) }
          : {}),
      })),
      ...(worker.gitSummary ? { gitSummary: { ...worker.gitSummary } } : {}),
    };
  }

  async killWorkerFromUi(
    parentSessionId: string,
    workerIdOrName: string,
    opts?: { removeWorktree?: boolean; deleteBranch?: boolean },
  ): Promise<SubagentActivity | undefined> {
    this.ensureParentHydrated(parentSessionId);
    const found = this.findWorker(parentSessionId, workerIdOrName);
    if (!found) return undefined;
    await this.killSingleWorker(
      found.parent,
      found.worker,
      opts?.removeWorktree === true,
      opts?.deleteBranch === true,
    );
    return this.toActivity(found.worker);
  }

  // --- Unified Interactive Swarm Board (cswarm side) ---

  /** Map a managed worker into the unified `SwarmWorker` shape used by the Swarm UI. */
  toSwarmWorker(w: ManagedWorker): SwarmWorker {
    const status: SwarmWorkerStatus =
      w.killed && w.status !== 'stopped' ? 'killed' : w.status;
    const hasWorktree = w.workspaceMode === 'worktree' && Boolean(w.worktreePath);
    const usage = this.effectiveUsage(w);
    return {
      id: w.id,
      source: 'cswarm',
      name: w.name,
      role: w.role,
      status,
      ...(w.model ? { model: w.model } : {}),
      modelProvider: w.modelProvider,
      ...(w.providerName ? { providerName: w.providerName } : {}),
      ...(w.presetId ? { presetId: w.presetId } : {}),
      ...(w.effort ? { effort: w.effort } : {}),
      workspaceMode: w.workspaceMode,
      ...(w.worktreePath ? { worktreePath: w.worktreePath } : {}),
      ...(w.worktreeBranch ? { worktreeBranch: w.worktreeBranch } : {}),
      ...(w.currentStep ? { currentStep: w.currentStep } : {}),
      ...(w.summary ? { summary: w.summary } : {}),
      ...(w.error ? { error: w.error } : {}),
      ...(w.brief ? { brief: w.brief.slice(0, SWARM_MESSAGE_MAX_CHARS) } : {}),
      startedAt: w.startedAt,
      ...(w.finishedAt !== undefined ? { finishedAt: w.finishedAt } : {}),
      toolCallCount: w.toolCallCount,
      turnCount: w.turns.length,
      ...(usage.totalTokens > 0 ? { usage } : {}),
      ...(w.contextUsage ? { contextUsage: w.contextUsage } : {}),
      ...(w.compactionCount > 0 ? { compactionCount: w.compactionCount } : {}),
      canMessage: !w.killed && (w.status === 'waiting' || w.status === 'running'),
      canKill: !w.killed,
      canRespawn:
        w.killed ||
        w.status === 'done' ||
        w.status === 'error' ||
        w.status === 'canceled' ||
        w.status === 'stopped',
      canInspectTranscript: true,
      canInspectDiff: hasWorktree,
      hasWorktree,
    };
  }

  /** Board + roster payload consumed by the unified Swarm panel for `/cswarm`. */
  getSwarmData(parentSessionId: string): {
    title?: string;
    workers: SwarmWorker[];
    messages: SwarmBoardMessage[];
    totalTokens: number;
    cswarmAvailable: boolean;
    cswarmProviderName?: string;
    cswarmPresets: SwarmPresetOption[];
    cswarmDefaultModel?: string;
    cswarmDefaultProvider?: SubagentModelProvider;
    cswarmDefaultProviderName?: string;
    cswarmDefaultWorkspace: SubagentWorkspaceMode;
    updatedAt: number;
  } {
    this.ensureParentHydrated(parentSessionId);
    const parent = this.parents.get(parentSessionId);
    const cfg = this.options.getConfig();
    const oai = this.options.getOpenAiConfig();
    const primary = this.getPrimaryModelsInfo();
    const available = this.isAvailableForSession(parentSessionId);
    const customProviderName = oai.baseUrl ? getOpenAiProviderDisplayName(oai) : undefined;
    const catalogMap = new Map(normalizeOpenAiModelCatalog(oai).map((m) => [m.id, m]));
    const googleMap = new Map(primary.models.map((m) => [m.id, m]));

    const defaultModel =
      cfg.defaultModel ||
      (isOpenAiProviderEnabled(oai) ? stripOpenAiModelPrefix(oai.model || '') : primary.models[0]?.id || '');
    const defaultProvider = defaultModel
      ? this.resolveModelProviderForConfig(defaultModel, cfg.defaultProvider, catalogMap, googleMap)
      : undefined;
    const defaultProviderName =
      defaultProvider === 'google'
        ? primary.label
        : customProviderName || 'Custom Provider';

    const workers = parent ? [...parent.byId.values()].map((w) => this.toSwarmWorker(w)) : [];
    const messages: SwarmBoardMessage[] = parent
      ? parent.board.map((e) => ({
          id: e.id,
          source: 'cswarm',
          ...(e.seq !== undefined ? { seq: e.seq } : {}),
          author: e.author,
          text: e.message,
          createdAt: e.createdAt,
          ...(e.kind ? { kind: e.kind } : {}),
          ...(e.kind === 'post' || e.kind === 'brief'
            ? { mentions: SubagentBridgeService.extractMentions(e.message) }
            : {}),
        }))
      : [];

    const providerLabel =
      customProviderName && primary.ready && primary.models.length > 0
        ? `${customProviderName} + ${primary.label}`
        : customProviderName || (primary.ready ? primary.label : undefined);

    return {
      ...(parent?.title ? { title: parent.title } : {}),
      workers,
      messages,
      totalTokens: workers.reduce((sum, w) => sum + (w.usage?.totalTokens ?? 0), 0),
      cswarmAvailable: available,
      ...(providerLabel ? { cswarmProviderName: providerLabel } : {}),
      cswarmPresets: cfg.presets.map((p) => {
        const prov = this.resolveModelProviderForConfig(p.model, p.provider, catalogMap, googleMap);
        return {
          id: p.id,
          label: p.label,
          model: p.model,
          provider: prov,
          providerName: prov === 'google' ? primary.label : customProviderName || 'Custom Provider',
          ...(p.effort ? { effort: p.effort } : {}),
          workspace: p.workspace ?? cfg.defaultWorkspace,
        };
      }),
      ...(defaultModel ? { cswarmDefaultModel: defaultModel } : {}),
      ...(defaultProvider ? { cswarmDefaultProvider: defaultProvider } : {}),
      ...(defaultModel ? { cswarmDefaultProviderName: defaultProviderName } : {}),
      cswarmDefaultWorkspace: cfg.defaultWorkspace,
      updatedAt: Date.now(),
    };
  }

  /** Unified worker detail including a real unified `git diff` for worktree workers. */
  async getSwarmWorkerDetail(
    parentSessionId: string,
    workerIdOrName: string,
  ): Promise<SwarmWorkerDetail | undefined> {
    this.ensureParentHydrated(parentSessionId);
    const found = this.findWorker(parentSessionId, workerIdOrName);
    if (!found) return undefined;
    const { worker } = found;

    if (worker.workspaceMode === 'worktree' && worker.worktreePath) {
      worker.gitSummary = await this.worktrees
        .inspectGitSummary(worker.worktreePath, worker.worktreeBranch, worker.baseCommit, true)
        .catch(() => worker.gitSummary);
    }

    return {
      worker: this.toSwarmWorker(worker),
      turns: worker.turns.map((t) => ({
        ...t,
        toolCalls: t.toolCalls.map((tc) => ({ ...tc })),
        ...(t.steeredMessages?.length
          ? { steeredMessages: t.steeredMessages.map((sm) => ({ ...sm })) }
          : {}),
      })),
      ...(worker.gitSummary ? { gitSummary: { ...worker.gitSummary } } : {}),
    };
  }

  /** Post a coordinator/user note from the Swarm UI board composer. */
  postBoardFromUi(
    parentSessionId: string,
    message: string,
    author = 'user',
  ): { entry: SubagentBoardEntry; entries: SubagentBoardEntry[]; title?: string } {
    this.ensureParentHydrated(parentSessionId);
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) {
      throw new SubagentBridgeError(400, 'Board message must not be empty.');
    }
    if (text.length > SWARM_MESSAGE_MAX_CHARS) {
      throw new SubagentBridgeError(
        400,
        `Board message must be at most ${SWARM_MESSAGE_MAX_CHARS} characters.`,
      );
    }
    const parent = this.getOrCreateParent(parentSessionId);
    const entry = this.pushBoardEntry(parent, {
      author: (typeof author === 'string' && author.trim() ? author.trim() : 'user').slice(0, 64),
      message: text,
      kind: 'post',
    });
    this.options.onBoardUpdate(parentSessionId, parent.title, parent.board);
    this.schedulePersist(parentSessionId);
    return {
      entry,
      entries: [...parent.board],
      ...(parent.title ? { title: parent.title } : {}),
    };
  }

  /** Rename the swarm board from the UI header. */
  setBoardTitleFromUi(
    parentSessionId: string,
    title: string,
  ): { title: string; entries: SubagentBoardEntry[] } {
    this.ensureParentHydrated(parentSessionId);
    const clean = typeof title === 'string' ? title.trim().slice(0, SWARM_TITLE_MAX_CHARS) : '';
    if (!clean) {
      throw new SubagentBridgeError(400, 'Board title must not be empty.');
    }
    const parent = this.getOrCreateParent(parentSessionId);
    parent.title = clean;
    this.options.onBoardUpdate(parentSessionId, parent.title, parent.board);
    this.schedulePersist(parentSessionId);
    return { title: clean, entries: [...parent.board] };
  }

  /** Spawn a worker from the Swarm UI (Presets + Default only). */
  async spawnWorkerFromUi(
    parentSessionId: string,
    input: {
      name: string;
      preset?: string;
      role?: string;
      brief: string;
      workspace?: SubagentWorkspaceMode;
    },
  ): Promise<SwarmWorker> {
    const parentSession = this.options.getParentSession(parentSessionId);
    if (!parentSession) {
      throw new SubagentBridgeError(404, `Unknown session '${parentSessionId}'.`);
    }
    const name = typeof input?.name === 'string' ? input.name.trim().toLowerCase() : '';
    const brief = typeof input?.brief === 'string' ? input.brief.trim() : '';
    if (!name) throw new SubagentBridgeError(400, 'Worker name is required.');
    if (!brief) throw new SubagentBridgeError(400, 'Worker brief is required.');
    if (input.workspace !== undefined) {
      if (typeof input.workspace !== 'string' || !VALID_WORKSPACES.has(input.workspace)) {
        throw new SubagentBridgeError(
          400,
          "workspace must be 'inherit' or 'worktree' for custom-provider workers.",
        );
      }
    }
    if (input.preset !== undefined && input.preset !== '') {
      const slug = typeof input.preset === 'string' ? input.preset.trim().toLowerCase() : '';
      const cfg = this.options.getConfig();
      if (!cfg.presets.some((p) => p.id === slug)) {
        throw new SubagentBridgeError(
          400,
          `Unknown preset '${input.preset}'. Only configured presets or the default model may be used.`,
        );
      }
    }

    this.ensureParentHydrated(parentSessionId);
    await this.handleSpawn(parentSessionId, parentSession.cwd, {
      workers: [
        {
          name,
          ...(input.preset ? { preset: input.preset } : {}),
          ...(input.role ? { role: input.role } : {}),
          brief,
          ...(input.workspace ? { workspace: input.workspace } : {}),
        },
      ],
      wait: false,
    });

    const parent = this.parents.get(parentSessionId);
    const worker = parent?.byName.get(name);
    if (!worker) {
      throw new SubagentBridgeError(500, `Worker '${name}' was not registered after spawn.`);
    }
    return this.toSwarmWorker(worker);
  }

  /** Send a follow-up message (or steer a running worker when `opts.steer` is true) from the Swarm UI. */
  async messageWorkerFromUi(
    parentSessionId: string,
    workerIdOrName: string,
    message: string,
    opts?: { steer?: boolean },
  ): Promise<SwarmWorker> {
    const parentSession = this.options.getParentSession(parentSessionId);
    if (!parentSession) {
      throw new SubagentBridgeError(404, `Unknown session '${parentSessionId}'.`);
    }
    this.ensureParentHydrated(parentSessionId);
    const found = this.findWorker(parentSessionId, workerIdOrName);
    if (!found) {
      throw new SubagentBridgeError(404, `Unknown worker '${workerIdOrName}'.`);
    }
    const { worker } = found;
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) throw new SubagentBridgeError(400, 'message is required.');
    if (worker.killed) {
      throw new SubagentBridgeError(
        400,
        `Worker '${worker.name}' is not running (${worker.status}). Respawn it before sending a message.`,
      );
    }
    const isRunning = Boolean(worker.activeTurnPromise || worker.status === 'running');
    if (isRunning && opts?.steer !== true) {
      throw new SubagentBridgeError(
        409,
        `Worker '${worker.name}' is still running. Wait for it to finish or steer it.`,
      );
    }
    if (!isRunning && worker.status !== 'waiting') {
      throw new SubagentBridgeError(
        400,
        `Worker '${worker.name}' is not waiting (${worker.status}). Respawn it to continue work.`,
      );
    }

    await this.handleMessage(parentSessionId, {
      name: worker.name,
      message: text,
      steer: opts?.steer === true,
      wait: false,
    });
    return this.toSwarmWorker(worker);
  }

  /** Respawn a finished/killed worker, reusing its saved brief unless overridden. */
  async respawnWorkerFromUi(
    parentSessionId: string,
    workerIdOrName: string,
    opts?: { preset?: string; workspace?: SubagentWorkspaceMode; brief?: string },
  ): Promise<SwarmWorker> {
    const parentSession = this.options.getParentSession(parentSessionId);
    if (!parentSession) {
      throw new SubagentBridgeError(404, `Unknown session '${parentSessionId}'.`);
    }
    this.ensureParentHydrated(parentSessionId);
    const found = this.findWorker(parentSessionId, workerIdOrName);
    if (!found) {
      throw new SubagentBridgeError(404, `Unknown worker '${workerIdOrName}'.`);
    }
    const { parent, worker } = found;

    if (worker.activeTurnPromise || (!worker.killed && worker.status === 'running')) {
      throw new SubagentBridgeError(
        409,
        `Worker '${worker.name}' is still running. Kill it before respawning.`,
      );
    }

    const brief = (opts?.brief ?? worker.brief ?? '').trim();
    if (!brief) {
      throw new SubagentBridgeError(
        400,
        `Worker '${worker.name}' has no saved brief; supply one to respawn it.`,
      );
    }
    // "default" is an explicit choice: it moves the worker off the preset it had before.
    const wantedPreset = opts?.preset ?? worker.presetId;
    const preset = wantedPreset === 'default' ? undefined : wantedPreset;
    const workspace = opts?.workspace ?? worker.workspaceMode;

    // Kill the idle worker slot first (preserving its worktree & branch unless explicitly asked)
    // so handleSpawn does not reject the reused roster name.
    if (!worker.killed) {
      await this.killSingleWorker(parent, worker, false, false);
    }

    await this.handleSpawn(parentSessionId, parentSession.cwd, {
      workers: [
        {
          name: worker.name,
          ...(preset ? { preset } : {}),
          role: worker.role,
          brief,
          ...(workspace ? { workspace } : {}),
        },
      ],
      wait: false,
    });

    const spawned = this.parents.get(parentSessionId)?.byName.get(worker.name);
    if (!spawned) {
      throw new SubagentBridgeError(500, `Worker '${worker.name}' was not registered after respawn.`);
    }
    return this.toSwarmWorker(spawned);
  }

  /** Stop every active worker in the parent session (Swarm UI "Kill all"). */
  async killAllFromUi(
    parentSessionId: string,
    opts?: { removeWorktree?: boolean; deleteBranch?: boolean },
  ): Promise<SwarmWorker[]> {
    this.ensureParentHydrated(parentSessionId);
    const parent = this.parents.get(parentSessionId);
    if (!parent) return [];
    const targets = [...parent.byId.values()].filter((w) => !w.killed);
    await Promise.all(
      targets.map((w) =>
        this.killSingleWorker(
          parent,
          w,
          opts?.removeWorktree === true,
          opts?.deleteBranch === true,
        ).catch(() => undefined),
      ),
    );
    return [...parent.byId.values()].map((w) => this.toSwarmWorker(w));
  }

  async updateParentMode(parentSessionId: string, mode: ExecutionMode): Promise<void> {
    const parent = this.parents.get(parentSessionId);
    if (!parent) return;
    const driver = this.options.getDriver();
    if (!driver.updateSessionConfig) return;
    const activeWorkers = [...parent.byId.values()].filter((w) => !w.killed);
    await Promise.all(
      activeWorkers.map((w) =>
        driver.updateSessionConfig?.(w.slotId, { mode })?.catch(() => undefined),
      ),
    );
  }

  /** Called when the parent session's active turn is canceled: cancels active workers & unblocks waiters immediately. */
  async cancelActiveForParent(parentSessionId: string): Promise<void> {
    const parent = this.parents.get(parentSessionId);
    if (!parent) return;

    const driver = this.options.getDriver();
    const runningWorkers = [...parent.byId.values()].filter((w) => Boolean(w.activeTurnPromise));

    // Synchronously transition running workers and unblock waiters before awaiting ACP cancel RPCs,
    // so subagent_wait deterministically receives { canceled: true, stillRunning: [] } immediately.
    for (const w of runningWorkers) {
      w.currentStep = undefined;
      w.status = 'canceled';
      w.finishedAt = Date.now();
      w.summary = 'Canceled with parent turn';
      w.activeTurnPromise = undefined;
      this.emitWorkerUpdate(w);
    }

    for (const waiter of [...parent.waiters]) {
      clearTimeout(waiter.timer);
      parent.waiters.delete(waiter);
      waiter.resolve('canceled');
    }

    await Promise.all(
      runningWorkers.map(async (w) => {
        await driver.cancelTurn(w.slotId).catch(() => undefined);
        await this.releaseWorkerSlot(w);
      }),
    );
  }

  /** Called when a parent session is closed or deleted. Keeps persisted swarm history. */
  async disposeParent(parentSessionId: string): Promise<void> {
    const parent = this.parents.get(parentSessionId);
    if (!parent) return;

    for (const waiter of [...parent.waiters]) {
      clearTimeout(waiter.timer);
      parent.waiters.delete(waiter);
      waiter.resolve('canceled');
    }

    // Snapshot the board/roster (with the live `waiting`/`running` statuses that rehydrate as
    // `stopped`) BEFORE tearing down driver slots. The history file itself is only removed by
    // `deletePersistedState`.
    parent.disposing = true;
    await this.flushParentPersist(parentSessionId);

    const autoCleanup = this.options.getConfig().autoCleanup;
    await Promise.all(
      [...parent.byId.values()]
        .filter((w) => !w.killed)
        .map((w) =>
          this.killSingleWorker(parent, w, autoCleanup, false).catch(() => undefined),
        ),
    );

    this.parents.delete(parentSessionId);
    if (parent.persistTimer) {
      clearTimeout(parent.persistTimer);
      parent.persistTimer = undefined;
      parent.persistScheduledAt = undefined;
    }
  }

  async dispose(): Promise<void> {
    await this.flushPersists();
    this.disposed = true;
    const parentIds = [...this.parents.keys()];
    await Promise.all(parentIds.map((id) => this.disposeParent(id)));
    await Promise.all([...this.persistChains.values()]);
  }
}

// ---------------------------------------------------------------------------
// Loopback-only Authenticated HTTP Bridge for `subagent-mcp-shim.mjs`
// ---------------------------------------------------------------------------

export class SubagentMcpBridge {
  readonly token: string;
  private server?: http.Server;
  private port = 0;
  private readonly shimPath: string;

  constructor(private readonly service: SubagentBridgeService) {
    this.token = randomBytes(32).toString('hex');
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Works from both `packages/server/src/services/` (tsx) and `packages/server/dist/services/` (built)
    this.shimPath = path.resolve(here, '../../subagent-mcp-shim.mjs');
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    // Allow long-running subagent_wait requests up to 30+ minutes without premature socket close
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 60_000;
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
      name: 'graviton-subagents',
      command: process.execPath,
      args: [this.shimPath],
      env: [
        { name: 'GRAVITON_SUBAGENT_BRIDGE_URL', value: this.getUrl() },
        { name: 'GRAVITON_SUBAGENT_BRIDGE_TOKEN', value: this.token },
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
      this.sendJson(res, 401, { error: 'Unauthorized subagent bridge request.' });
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
      if (total > 512 * 1024) {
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
    if (isSubagentSlotId(sessionId)) {
      this.sendJson(res, 403, { error: 'Nested subagent bridge calls are forbidden.' });
      return;
    }

    try {
      if (req.url === '/mcp/subagent/spawn') {
        this.sendJson(res, 200, await this.service.handleSpawn(sessionId, cwd, input));
      } else if (req.url === '/mcp/subagent/wait') {
        this.sendJson(res, 200, await this.service.handleWait(sessionId, input));
      } else if (req.url === '/mcp/subagent/inspect') {
        this.sendJson(res, 200, await this.service.handleInspect(sessionId, input));
      } else if (req.url === '/mcp/subagent/message') {
        this.sendJson(res, 200, await this.service.handleMessage(sessionId, input));
      } else if (req.url === '/mcp/subagent/board') {
        this.sendJson(res, 200, this.service.handleBoard(sessionId, input));
      } else if (req.url === '/mcp/subagent/kill') {
        this.sendJson(res, 200, await this.service.handleKill(sessionId, input));
      } else {
        this.sendJson(res, 404, { error: `Unknown subagent bridge route: ${req.url}` });
      }
    } catch (err) {
      if (err instanceof SubagentBridgeError) {
        this.sendJson(res, err.statusCode, { error: err.message });
      } else {
        this.sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }
}
