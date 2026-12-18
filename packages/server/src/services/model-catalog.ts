import {
  findModelDescriptor,
  splitModelEffortSuffix,
  type AcpSessionNewResult,
  type ModelDescriptor,
  type ReasoningEffort,
} from '@graviton/shared';

export interface AcpConfigOptionEntry {
  id: string;
  name: string;
  category?: string;
  type?: string;
  currentValue?: string;
  options?: Array<{ value: string; name?: string; description?: string } | string>;
}

export interface AccountModelDiscovery {
  models: ModelDescriptor[];
  defaultModelId?: string;
  defaultEffort?: ReasoningEffort;
  availableModes?: string[];
  accountTier?: string;
  /** True when derived from an incremental `config_option_update` rather than initial session setup. */
  fromConfigUpdate?: boolean;
}

const EFFORT_ORDER: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const VALID_EFFORTS = new Set<string>(EFFORT_ORDER);

export function isValidEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && VALID_EFFORTS.has(value.toLowerCase());
}

function sortEfforts(efforts: Iterable<ReasoningEffort>): ReasoningEffort[] {
  const seen = new Set(efforts);
  return EFFORT_ORDER.filter((eff) => seen.has(eff));
}

export function inferModelFamily(id: string): ModelDescriptor['family'] {
  const lower = id.toLowerCase();
  if (lower.includes('orchestrator')) return 'Orchestrator';
  if (lower.includes('gemini-4') || lower.includes('gemini-helium')) return 'Gemini 4';
  if (lower.includes('gemini-3')) return 'Gemini 3';
  if (lower.includes('claude')) return 'Claude';
  if (lower.includes('gpt') || lower.includes('openai')) return 'OpenAI';
  return 'Custom';
}

interface KnownModelMeta {
  contextWindow: number;
  description: string;
}

const KNOWN_MODEL_META: Record<string, KnownModelMeta> = {
  'gemini-4-neon': {
    contextWindow: 1_000_000,
    description: 'Frontier reasoning and coding model for deep engineering tasks',
  },
  'gemini-helium': {
    contextWindow: 1_000_000,
    description: 'Best-in-class intelligence with speed for high-frequency loops and parallel subagents',
  },
  'gemini-4-hydrogen': {
    contextWindow: 1_000_000,
    description: 'Fast, cost-efficient agentic model for rapid loops and edits',
  },
  'gemini-4-carbon': {
    contextWindow: 1_000_000,
    description: 'High-precision reasoning for complex planning and code audits',
  },
  'gemini-4-argon': {
    contextWindow: 1_000_000,
    description: 'Long-context workhorse for large repositories (Gemini Enterprise only)',
  },
  'gemini-pro-orchestrator-neon': {
    contextWindow: 1_000_000,
    description: 'Plans with Gemini 4 Neon and delegates execution to worker models',
  },
  'gemini-pro-orchestrator': {
    contextWindow: 1_000_000,
    description: 'Plans with Gemini 4 Carbon and delegates execution to worker models',
  },
  'gemini-pro-orchestrator-argon': {
    contextWindow: 1_000_000,
    description: 'Plans with Gemini 4 Argon and delegates execution to worker models',
  },
  'gemini-3.8-flash': {
    contextWindow: 1_000_000,
    description: 'Lightweight fast model for quick questions and scripting',
  },
  'gemini-3.7-flash': {
    contextWindow: 1_000_000,
    description: 'Fast Gemini 3 Flash model for responsive coding and iteration',
  },
  'gemini-3.6-flash': {
    contextWindow: 1_000_000,
    description: 'Lightweight Gemini 3 Flash model',
  },
  'gemini-3.1-pro': {
    contextWindow: 1_000_000,
    description: 'High-capability Gemini 3 Pro reasoning and coding model',
  },
  'claude-opus-5-5': {
    contextWindow: 200_000,
    description: 'Anthropic Claude Opus frontier reasoning model',
  },
  'claude-sonnet-5-5': {
    contextWindow: 200_000,
    description: 'Anthropic Claude Sonnet balanced coding and reasoning model',
  },
  'claude-opus-4-6-thinking': {
    contextWindow: 200_000,
    description: 'Anthropic Claude Opus thinking model',
  },
  'claude-sonnet-4-6': {
    contextWindow: 200_000,
    description: 'Anthropic Claude Sonnet thinking model',
  },
  'gpt-oss-120b-medium': {
    contextWindow: 128_000,
    description: 'Open-weight GPT-OSS 120B reasoning model',
  },
};

function defaultContextWindowForFamily(family: ModelDescriptor['family']): number {
  switch (family) {
    case 'Gemini 4':
    case 'Gemini 3':
    case 'Orchestrator':
      return 1_000_000;
    case 'Claude':
      return 200_000;
    case 'OpenAI':
      return 128_000;
    default:
      return 512_000;
  }
}

function lookupMeta(id: string): KnownModelMeta | undefined {
  if (KNOWN_MODEL_META[id]) return KNOWN_MODEL_META[id];
  const { baseId } = splitModelEffortSuffix(id);
  return KNOWN_MODEL_META[baseId];
}

/** Normalizes a model ID (stripping effort suffixes like `-high`) for observed context-window lookup. */
export function canonicalModelContextKey(modelId: string): string {
  const trimmed = modelId.trim();
  if (!trimmed) return '';
  return splitModelEffortSuffix(trimmed).baseId || trimmed;
}

/** Applies live ACP-observed context window sizes onto model descriptors, marking matches as `'observed'`. */
export function applyObservedContextWindows(
  models: ModelDescriptor[],
  observed?: Record<string, number>,
): ModelDescriptor[] {
  return models.map((m) => {
    if (m.provider === 'openai-compatible') return m;
    const baseKey = canonicalModelContextKey(m.id);
    const liveSize = observed?.[m.id] ?? (baseKey ? observed?.[baseKey] : undefined);
    if (typeof liveSize === 'number' && Number.isFinite(liveSize) && liveSize > 0) {
      const normalized = Math.round(liveSize);
      if (m.contextWindow === normalized && m.contextWindowSource === 'observed') {
        return m;
      }
      return {
        ...m,
        contextWindow: normalized,
        contextWindowSource: 'observed',
      };
    }
    if (m.contextWindowSource) return m;
    return {
      ...m,
      contextWindowSource: 'estimated',
    };
  });
}

function stripEffortFromLabel(label: string): string {
  return label.replace(/\s*\((low|medium|high|xhigh|extra|max)\)\s*$/i, '').trim() || label;
}

function normalizeConfigOptionEntries(
  options: AcpConfigOptionEntry['options'],
): Array<{ value: string; name?: string; description?: string }> {
  if (!Array.isArray(options)) return [];
  const out: Array<{ value: string; name?: string; description?: string }> = [];
  for (const opt of options) {
    if (typeof opt === 'string') {
      if (opt.trim()) out.push({ value: opt.trim() });
    } else if (opt && typeof opt === 'object' && typeof opt.value === 'string' && opt.value.trim()) {
      out.push({
        value: opt.value.trim(),
        name: typeof opt.name === 'string' ? opt.name.trim() : undefined,
        description: typeof opt.description === 'string' ? opt.description.trim() : undefined,
      });
    }
  }
  return out;
}

function pickDefaultEffort(
  efforts: ReasoningEffort[],
  preferred?: ReasoningEffort,
): ReasoningEffort {
  if (preferred && (efforts.length === 0 || efforts.includes(preferred))) return preferred;
  if (efforts.includes('medium')) return 'medium';
  if (efforts.includes('high')) return 'high';
  return efforts[0] ?? 'medium';
}

function groupVariantEntries(
  entries: Array<{ id: string; label: string; description?: string }>,
  currentModelId?: string,
): ModelDescriptor[] {
  interface GroupBucket {
    baseId: string;
    items: Array<{ id: string; label: string; description?: string; effort?: ReasoningEffort }>;
  }

  const order: GroupBucket[] = [];
  const byBase = new Map<string, GroupBucket>();

  for (const entry of entries) {
    const { baseId, effort } = splitModelEffortSuffix(entry.id);
    let bucket = byBase.get(baseId);
    if (!bucket) {
      bucket = { baseId, items: [] };
      byBase.set(baseId, bucket);
      order.push(bucket);
    }
    bucket.items.push({ ...entry, effort });
  }

  const currentSplit = currentModelId ? splitModelEffortSuffix(currentModelId) : undefined;
  const result: ModelDescriptor[] = [];

  for (const bucket of order) {
    const distinctEfforts = sortEfforts(
      bucket.items
        .map((i) => i.effort)
        .filter((e): e is ReasoningEffort => e !== undefined),
    );
    const collapseToBase = bucket.items.length > 1 && distinctEfforts.length > 1;
    const first = bucket.items[0];
    const id = collapseToBase ? bucket.baseId : first.id;
    const label = collapseToBase ? stripEffortFromLabel(first.label) : first.label;
    const family = inferModelFamily(id);
    const meta = lookupMeta(id);
    const isCurrent =
      currentModelId !== undefined &&
      (id === currentModelId || (collapseToBase && currentSplit?.baseId === id));
    const efforts = collapseToBase
      ? distinctEfforts
      : first.effort
        ? [first.effort]
        : [];
    const defaultEffort = pickDefaultEffort(
      efforts,
      isCurrent ? currentSplit?.effort : first.effort,
    );

    result.push({
      id,
      label: label || id,
      family,
      contextWindow: meta?.contextWindow ?? defaultContextWindowForFamily(family),
      contextWindowSource: 'estimated',
      efforts,
      defaultEffort,
      description: first.description || meta?.description || 'Available on your Antigravity account',
      ...(isCurrent ? { badge: 'Default' } : {}),
    });
  }

  return result;
}

export function extractAccountTier(
  ...sources: Array<Record<string, unknown> | undefined>
): string | undefined {
  for (const src of sources) {
    const meta = src?._meta as Record<string, unknown> | undefined;
    const agy = meta?.antigravity as Record<string, unknown> | undefined;
    const tier = agy?.tier as Record<string, unknown> | undefined;
    if (typeof tier?.name === 'string' && tier.name.trim()) {
      return tier.name.trim();
    }
  }
  return undefined;
}

/**
 * Extracts the exact models available to the active account from an ACP `session/new`
 * (or `session/resume` / `session/load` / `config_option_update`) payload.
 * Never merges hardcoded fallback models.
 */
export function parseAcpModels(
  sessionResult: AcpSessionNewResult | undefined,
  authResult?: Record<string, unknown>,
): AccountModelDiscovery {
  const accountTier = extractAccountTier(
    sessionResult as Record<string, unknown> | undefined,
    authResult,
  );
  const availableModes = Array.isArray(sessionResult?.modes?.availableModes)
    ? sessionResult.modes.availableModes
        .map((m) => m.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0)
    : undefined;

  const configOptions = Array.isArray(sessionResult?.configOptions)
    ? (sessionResult.configOptions as AcpConfigOptionEntry[])
    : [];

  const modelOpt = configOptions.find(
    (opt) =>
      opt.category === 'model' ||
      opt.id.toLowerCase() === 'model' ||
      opt.id.toLowerCase().includes('model'),
  );
  const thoughtOpt = configOptions.find(
    (opt) =>
      opt.category === 'thought_level' ||
      opt.id.toLowerCase().includes('think') ||
      opt.id.toLowerCase().includes('effort'),
  );

  const modelOptionEntries = normalizeConfigOptionEntries(modelOpt?.options);
  const thoughtEfforts = sortEfforts(
    normalizeConfigOptionEntries(thoughtOpt?.options)
      .map((o) => o.value.toLowerCase())
      .filter(isValidEffort),
  );
  const currentThought = isValidEffort(thoughtOpt?.currentValue)
    ? (thoughtOpt.currentValue.toLowerCase() as ReasoningEffort)
    : undefined;

  const rawAvailableModels = Array.isArray(sessionResult?.models?.availableModels)
    ? sessionResult.models.availableModels.filter(
        (m): m is { modelId: string; name?: string; description?: string } =>
          Boolean(m && typeof m.modelId === 'string' && m.modelId.trim()),
      )
    : [];

  const currentModelRaw =
    (typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue.trim()) ||
    (typeof sessionResult?.models?.currentModelId === 'string' &&
      sessionResult.models.currentModelId.trim()) ||
    undefined;

  // Map base model IDs -> set of available effort levels from `models.availableModels`
  const variantsByBase = new Map<string, Set<ReasoningEffort>>();
  for (const item of rawAvailableModels) {
    const { baseId, effort } = splitModelEffortSuffix(item.modelId.trim());
    if (effort) {
      let set = variantsByBase.get(baseId);
      if (!set) {
        set = new Set();
        variantsByBase.set(baseId, set);
      }
      set.add(effort);
    }
  }

  let models: ModelDescriptor[] = [];

  if (modelOptionEntries.length > 0) {
    const currentBase = currentModelRaw ? splitModelEffortSuffix(currentModelRaw).baseId : undefined;
    models = modelOptionEntries.map((opt) => {
      const id = opt.value;
      const family = inferModelFamily(id);
      const meta = lookupMeta(id);
      const isCurrent = id === currentModelRaw || id === currentBase;

      const variantEfforts = variantsByBase.get(id);
      let efforts: ReasoningEffort[];
      if (variantEfforts && variantEfforts.size > 0) {
        efforts = sortEfforts(variantEfforts);
      } else if (isCurrent && thoughtEfforts.length > 0) {
        efforts = thoughtEfforts;
      } else {
        const own = splitModelEffortSuffix(id).effort;
        efforts = own ? [own] : [];
      }

      const preferred =
        isCurrent
          ? (currentThought ?? (currentModelRaw ? splitModelEffortSuffix(currentModelRaw).effort : undefined))
          : splitModelEffortSuffix(id).effort;

      return {
        id,
        label: opt.name || id,
        family,
        contextWindow: meta?.contextWindow ?? defaultContextWindowForFamily(family),
        contextWindowSource: 'estimated',
        efforts,
        defaultEffort: pickDefaultEffort(efforts, preferred),
        description: opt.description || meta?.description || 'Available on your Antigravity account',
        ...(isCurrent ? { badge: 'Default' } : {}),
      };
    });
  } else if (rawAvailableModels.length > 0) {
    models = groupVariantEntries(
      rawAvailableModels.map((m) => ({
        id: m.modelId.trim(),
        label: m.name?.trim() || m.modelId.trim(),
        description: m.description?.trim(),
      })),
      currentModelRaw,
    );
  }

  const matchedDefault = findModelDescriptor(models, currentModelRaw) ?? models[0];
  const defaultModelId = matchedDefault?.id;
  const defaultEffort = matchedDefault
    ? pickDefaultEffort(
        matchedDefault.efforts,
        currentThought ?? (currentModelRaw ? splitModelEffortSuffix(currentModelRaw).effort : undefined),
      )
    : currentThought;

  return {
    models,
    ...(defaultModelId ? { defaultModelId } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(availableModes && availableModes.length > 0 ? { availableModes } : {}),
    ...(accountTier ? { accountTier } : {}),
  };
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * Parses `agy models` stdout without merging hardcoded defaults.
 * Only models returned by the CLI for the active account are included.
 */
export function parseAgyModelsCliOutput(stdout: string): ModelDescriptor[] {
  const entries: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();

  const lines = stripAnsi(stdout).split(/[\r\n]+/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-=*─│┌┐└┘├┤┬┴┼]+$/.test(line)) continue;
    if (/^(id|model|name|available\s+models)\b/i.test(line)) continue;
    // Skip CLI spinner / progress lines
    if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*/.test(line) || /^fetching\s+available\s+models/i.test(line)) continue;

    const cleaned = line.replace(/^[•*-]\s+/, '').trim();
    const match = cleaned.match(/^([a-zA-Z0-9._:/-]+)(?:\s{2,}|\t|\s+[-–—:]\s+|\s+)(.+)$/);
    const slug = match ? match[1].trim() : cleaned.split(/\s+/)[0];
    const label = match ? match[2].trim() : slug;

    if (!slug || !/[a-zA-Z0-9]/.test(slug)) continue;
    if (!slug.includes('-') && !slug.includes('.') && !slug.includes('/') && !match) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    entries.push({ id: slug, label: label || slug });
  }

  return groupVariantEntries(entries);
}

/**
 * Maps a session's `(model, effort)` to the exact ACP `configOptions` IDs and values.
 * Handles both base model IDs (`gemini-4-neon`) and legacy suffixed IDs (`gemini-4-neon-medium`).
 */
export function resolveAcpModelSelection(
  configOptions: AcpConfigOptionEntry[],
  patch: { model?: string; effort?: ReasoningEffort },
): {
  modelConfigId?: string;
  modelValue?: string;
  effortConfigId?: string;
  effortValue?: ReasoningEffort;
} {
  const modelOpt = configOptions.find(
    (opt) =>
      opt.category === 'model' ||
      opt.id.toLowerCase().includes('model') ||
      opt.name.toLowerCase().includes('model'),
  );
  const effortOpt = configOptions.find(
    (opt) =>
      opt.category === 'thought_level' ||
      opt.id.toLowerCase().includes('think') ||
      opt.id.toLowerCase().includes('effort'),
  );

  let modelValue: string | undefined;
  let inferredEffort: ReasoningEffort | undefined;

  if (patch.model) {
    const allowed = normalizeConfigOptionEntries(modelOpt?.options).map((o) => o.value);
    if (allowed.length === 0) {
      modelValue = patch.model;
    } else if (allowed.includes(patch.model)) {
      modelValue = patch.model;
    } else {
      const split = splitModelEffortSuffix(patch.model);
      if (allowed.includes(split.baseId)) {
        modelValue = split.baseId;
        inferredEffort = split.effort;
      } else {
        // Check if an allowed option has a matching base ID (e.g. legacy agent returning suffixed options)
        const desiredWithEffort = patch.effort ? `${split.baseId}-${patch.effort}` : undefined;
        if (desiredWithEffort && allowed.includes(desiredWithEffort)) {
          modelValue = desiredWithEffort;
        }
      }
    }
  }

  const requestedEffort = patch.effort ?? inferredEffort;
  let effortValue: ReasoningEffort | undefined;
  if (requestedEffort && effortOpt) {
    const allowedEfforts = normalizeConfigOptionEntries(effortOpt.options).map((o) => o.value);
    if (allowedEfforts.length === 0 || allowedEfforts.includes(requestedEffort)) {
      effortValue = requestedEffort;
    }
  }

  return {
    ...(modelValue ? { modelConfigId: modelOpt?.id ?? 'model', modelValue } : {}),
    ...(effortValue && effortOpt ? { effortConfigId: effortOpt.id, effortValue } : {}),
  };
}
