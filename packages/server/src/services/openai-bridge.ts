/**
 * Localhost-only Gemini REST ↔ OpenAI-Compatible Chat Completions bridge.
 *
 * Lets unmodified `agy acp` (authenticated via `gemini-api-key` + standard `GOOGLE_GEMINI_BASE_URL`)
 * drive any OpenAI-compatible API (OpenAI, OpenRouter, DeepSeek, Ollama, LM Studio, vLLM, LiteLLM,
 * etc.) while keeping 100% of `agy`'s native agent loop, tools, diffs, subagents, skills, MCP, and
 * permissions intact.
 *
 * Security & privacy invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral port (`0`).
 * - Authenticates every incoming request from `agy` with a per-process 32-byte random token via
 *   constant-time comparison (`x-goog-api-key` or `?key=`).
 * - The upstream provider API key lives only in server memory and is never passed to `agy` or
 *   written to disk.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  stripOpenAiModelPrefix,
  toOpenAiModelId,
  type ModelDescriptor,
  type OpenAiModelCapabilities,
  type OpenAiModelConfig,
  type OpenAiProviderPublicConfig,
  type OpenAiSystemPromptConfig,
  type OpenAiSystemPromptMode,
  type OpenAiSystemPromptReplaceRule,
  type ReasoningEffort,
  type TokenUsage,
} from '@graviton/shared';
import {
  buildGeminiWebSearchResponse,
  executeWebSearch,
  toPublicWebSearchConfig,
  type OpenAiWebSearchConfig,
  type WebSearchResponse,
  type WebSearchRunOptions,
} from './web-search.js';
import { classifyContextOverflowError } from './compaction-service.js';

export type { OpenAiWebSearchConfig } from './web-search.js';

export interface OpenAiProviderConfig {
  enabled?: boolean;
  name?: string;
  baseUrl: string;
  model: string;
  models: string[];
  modelCatalog?: OpenAiModelConfig[];
  autoFetchModels?: boolean;
  lastFetchedAt?: number;
  fastModel?: string;
  apiKey: string;
  extraHeaders?: Record<string, string>;
  maxTokens?: number;
  sendReasoningEffort?: boolean;
  systemPrompt?: OpenAiSystemPromptConfig;
  webSearch?: OpenAiWebSearchConfig;
}

export const MAX_OPENAI_SYSTEM_PROMPT_TEXT_CHARS = 32_000;
export const MAX_OPENAI_SYSTEM_PROMPT_RULES = 30;
export const MAX_OPENAI_SYSTEM_PROMPT_FIND_CHARS = 2_000;
export const MAX_OPENAI_SYSTEM_PROMPT_REPLACE_CHARS = 8_000;
const VALID_OPENAI_SYSTEM_PROMPT_MODES = new Set<OpenAiSystemPromptMode>([
  'off',
  'append',
  'prepend',
  'replace',
]);

/** Sanitizes (and optionally strictly validates) OpenAI bridge system prompt modification settings. */
export function sanitizeOpenAiSystemPromptConfig(
  raw: unknown,
  opts?: { strict?: boolean },
): OpenAiSystemPromptConfig | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (opts?.strict) throw new Error('systemPrompt must be an object.');
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  let mode: OpenAiSystemPromptMode = 'off';
  if (obj.mode !== undefined) {
    const rawMode = typeof obj.mode === 'string' ? obj.mode.trim().toLowerCase() : '';
    if (!VALID_OPENAI_SYSTEM_PROMPT_MODES.has(rawMode as OpenAiSystemPromptMode)) {
      if (opts?.strict) {
        throw new Error(`Unknown system prompt mode '${String(obj.mode)}'.`);
      }
    } else {
      mode = rawMode as OpenAiSystemPromptMode;
    }
  }

  let text: string | undefined;
  if (typeof obj.text === 'string') {
    const trimmed = obj.text.trim();
    if (trimmed) {
      if (opts?.strict && trimmed.length > MAX_OPENAI_SYSTEM_PROMPT_TEXT_CHARS) {
        throw new Error(
          `System prompt text must be at most ${MAX_OPENAI_SYSTEM_PROMPT_TEXT_CHARS.toLocaleString('en-US')} characters.`,
        );
      }
      text = trimmed.slice(0, MAX_OPENAI_SYSTEM_PROMPT_TEXT_CHARS);
    }
  }

  const replacements: OpenAiSystemPromptReplaceRule[] = [];
  if (obj.replacements !== undefined) {
    if (!Array.isArray(obj.replacements)) {
      if (opts?.strict) throw new Error('systemPrompt.replacements must be an array.');
    } else {
      if (opts?.strict && obj.replacements.length > MAX_OPENAI_SYSTEM_PROMPT_RULES) {
        throw new Error(
          `At most ${MAX_OPENAI_SYSTEM_PROMPT_RULES} system prompt replacement rules are allowed.`,
        );
      }
      const limit = Math.min(obj.replacements.length, MAX_OPENAI_SYSTEM_PROMPT_RULES);
      for (let i = 0; i < limit; i++) {
        const item = obj.replacements[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          if (opts?.strict) throw new Error(`System prompt rule #${i + 1} must be an object.`);
          continue;
        }
        const rec = item as Record<string, unknown>;
        const rawFind = typeof rec.find === 'string' ? rec.find : '';
        const rawReplace = typeof rec.replace === 'string' ? rec.replace : '';
        const regex = rec.regex === true;
        const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true;

        if (rawFind.length === 0) {
          if (rawReplace.length > 0 && opts?.strict) {
            throw new Error(
              `System prompt rule #${i + 1}: enter text or regex to find, or clear the replacement.`,
            );
          }
          continue;
        }
        if (opts?.strict && rawFind.length > MAX_OPENAI_SYSTEM_PROMPT_FIND_CHARS) {
          throw new Error(
            `System prompt rule #${i + 1}: find pattern must be at most ${MAX_OPENAI_SYSTEM_PROMPT_FIND_CHARS.toLocaleString('en-US')} characters.`,
          );
        }
        if (opts?.strict && rawReplace.length > MAX_OPENAI_SYSTEM_PROMPT_REPLACE_CHARS) {
          throw new Error(
            `System prompt rule #${i + 1}: replacement must be at most ${MAX_OPENAI_SYSTEM_PROMPT_REPLACE_CHARS.toLocaleString('en-US')} characters.`,
          );
        }
        const find = rawFind.slice(0, MAX_OPENAI_SYSTEM_PROMPT_FIND_CHARS);
        const replace = rawReplace.slice(0, MAX_OPENAI_SYSTEM_PROMPT_REPLACE_CHARS);

        if (regex) {
          try {
            new RegExp(find, 'gm');
          } catch (err) {
            if (opts?.strict) {
              throw new Error(
                `System prompt rule #${i + 1} has an invalid regex: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
            continue;
          }
        }

        replacements.push({
          find,
          replace,
          ...(regex ? { regex: true } : {}),
          ...(enabled === false ? { enabled: false } : {}),
        });
      }
    }
  }

  if (mode === 'off' && !text && replacements.length === 0) {
    return undefined;
  }

  return {
    mode,
    ...(text ? { text } : {}),
    ...(replacements.length > 0 ? { replacements } : {}),
  };
}

/** Applies user-configured system prompt modifications to Antigravity's incoming system prompt. */
export function applyOpenAiSystemPromptModification(
  baseSystemPrompt: string,
  config?: OpenAiSystemPromptConfig,
): string {
  if (!config) return baseSystemPrompt;
  const custom = (config.text ?? '').trim();

  if (config.mode === 'replace') {
    return custom;
  }

  let current = baseSystemPrompt;
  if (current && Array.isArray(config.replacements) && config.replacements.length > 0) {
    for (const rule of config.replacements) {
      if (rule.enabled === false || !rule.find) continue;
      if (rule.regex) {
        try {
          const re = new RegExp(rule.find, 'gm');
          current = current.replace(re, rule.replace);
        } catch {
          // Ignore malformed regex defensively at request time
        }
      } else {
        current = current.split(rule.find).join(rule.replace);
      }
    }
  }

  if (config.mode === 'append') {
    if (!custom) return current;
    if (!current.trim()) return custom;
    return `${current.trimEnd()}\n\n${custom}`;
  }

  if (config.mode === 'prepend') {
    if (!custom) return current;
    if (!current.trim()) return custom;
    return `${custom}\n\n${current.trimStart()}`;
  }

  return current;
}

export interface SessionModelTarget {
  model: string;
  effort?: ReasoningEffort;
}

const VALID_OPENAI_EFFORTS: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const VALID_OPENAI_EFFORT_SET = new Set<string>(VALID_OPENAI_EFFORTS);

export interface InferredOpenAiModelMeta {
  family: ModelDescriptor['family'];
  contextWindow: number;
  efforts: ReasoningEffort[];
  defaultEffort: ReasoningEffort;
  capabilities: OpenAiModelCapabilities;
}

/** Infers sensible family, context window, and capability defaults from an OpenAI-compatible model ID. */
export function inferOpenAiModelMetadata(id: string): InferredOpenAiModelMeta {
  const lower = id.toLowerCase();

  let family: ModelDescriptor['family'] = 'Custom';
  if (lower.includes('claude')) family = 'Claude';
  else if (lower.includes('gemini-4') || lower.includes('gemini-helium')) family = 'Gemini 4';
  else if (lower.includes('gemini')) family = 'Gemini 3';
  else if (
    lower.includes('gpt') ||
    /(?:^|[/:-])o[1-9](?:$|[-._])/.test(lower) ||
    lower.includes('openai/')
  ) {
    family = 'OpenAI';
  }

  let contextWindow = 128_000;
  let vision = /vision|vl\b|-vl|multimodal|omni/i.test(lower);
  let tools = true;
  let reasoning = /think|reason|r1\b|qwq|o1\b|o3\b|o4\b/i.test(lower);

  if (lower.includes('gemini-4') || lower.includes('gemini-helium') || lower.includes('gemini-3') || lower.includes('gemini-2.5') || lower.includes('gemini-2') || lower.includes('gemini-1.5')) {
    contextWindow = 1_048_576;
    vision = true;
    tools = true;
    reasoning = /neon|carbon|argon|hydrogen|helium|2\.5|gemini-3|gemini-4|thinking|pro/i.test(lower);
  } else if (lower.includes('claude')) {
    contextWindow = /1m|1000k/i.test(lower) ? 1_000_000 : 200_000;
    vision = true;
    tools = true;
    reasoning = /3[.-]7|4[.-]|5[.-]|thinking|opus|sonnet/i.test(lower);
  } else if (lower.includes('gpt-5')) {
    contextWindow = 400_000;
    vision = true;
    tools = true;
    reasoning = true;
  } else if (lower.includes('gpt-4.1')) {
    contextWindow = 1_047_576;
    vision = true;
    tools = true;
  } else if (lower.includes('gpt-4o') || lower.includes('gpt-4-turbo')) {
    contextWindow = 128_000;
    vision = true;
    tools = true;
  } else if (/(?:^|[/:-])o[1-9](?:$|[-._])/.test(lower)) {
    contextWindow = 200_000;
    vision = !/o1-mini|o3-mini/i.test(lower);
    tools = true;
    reasoning = true;
  } else if (lower.includes('gpt-oss')) {
    contextWindow = 128_000;
    tools = true;
    reasoning = true;
  } else if (lower.includes('deepseek')) {
    contextWindow = 131_072;
    tools = true;
    reasoning = /r1|reasoner|v4|thinking|think/i.test(lower);
  } else if (lower.includes('qwen') || lower.includes('qwq')) {
    contextWindow = 131_072;
    tools = true;
    reasoning = /qwq|qwen3|qwen-3|thinking/i.test(lower);
  } else if (lower.includes('llama-4') || lower.includes('llama4')) {
    contextWindow = lower.includes('scout') ? 1_000_000 : 131_072;
    vision = true;
    tools = true;
  } else if (lower.includes('llama-3') || lower.includes('llama3')) {
    contextWindow = 131_072;
    tools = true;
  } else if (lower.includes('grok')) {
    contextWindow = /grok-?4/i.test(lower) ? 256_000 : 131_072;
    vision = /vision|grok-?4|grok-?3/i.test(lower);
    tools = true;
    reasoning = /mini|grok-?4|grok-?3|thinking/i.test(lower);
  } else if (lower.includes('codestral') || lower.includes('devstral')) {
    contextWindow = 256_000;
    tools = true;
  } else if (lower.includes('mistral') || lower.includes('pixtral')) {
    contextWindow = 128_000;
    vision = lower.includes('pixtral');
    tools = true;
    reasoning = lower.includes('magistral');
  } else if (lower.includes('kimi') || lower.includes('moonshot')) {
    contextWindow = 131_072;
    tools = true;
    reasoning = /k2|thinking/i.test(lower);
  } else if (lower.includes('glm')) {
    contextWindow = /glm-?(?:4[.-][6-9]|[5-9])/.test(lower) ? 200_000 : 128_000;
    vision = vision || /glm-?\d+(?:[.-]\d+)?v\b/.test(lower);
    tools = true;
    reasoning = /z1|glm-?(?:4[.-][5-9]|[5-9])|thinking|reason/i.test(lower);
  } else if (lower.includes('minimax')) {
    contextWindow = /m2/.test(lower) ? 204_800 : 128_000;
    tools = true;
    reasoning = /(?:^|[/:-]|minimax-?)m[1-9]|thinking|reason/i.test(lower);
  } else if (lower === 'auto') {
    contextWindow = 200_000;
    vision = true;
    tools = true;
    reasoning = true;
  }

  const efforts: ReasoningEffort[] = reasoning ? ['low', 'medium', 'high'] : [];
  return {
    family,
    contextWindow,
    efforts,
    defaultEffort: 'medium',
    capabilities: { reasoning, vision, tools },
  };
}

export function getOpenAiProviderDisplayName(
  cfg?: Pick<OpenAiProviderConfig, 'name' | 'baseUrl'>,
): string {
  if (cfg?.name?.trim()) return cfg.name.trim();
  if (cfg?.baseUrl?.trim()) {
    try {
      const host = new URL(cfg.baseUrl.trim()).host;
      if (host) return host;
    } catch {
      // ignore invalid URL
    }
  }
  return 'OpenAI-compatible';
}

export function sanitizeOpenAiModelEntry(raw: unknown): OpenAiModelConfig | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 200) : '';
  if (!id) return null;

  const label =
    typeof obj.label === 'string' && obj.label.trim() && obj.label.trim() !== id
      ? obj.label.trim().slice(0, 120)
      : undefined;
  const visible = typeof obj.visible === 'boolean' ? obj.visible : true;

  let contextWindow: number | undefined;
  if (
    typeof obj.contextWindow === 'number' &&
    Number.isFinite(obj.contextWindow) &&
    obj.contextWindow >= 256 &&
    obj.contextWindow <= 100_000_000
  ) {
    contextWindow = Math.round(obj.contextWindow);
  }

  const rawSource = obj.contextWindowSource;
  const contextWindowSource: OpenAiModelConfig['contextWindowSource'] =
    rawSource === 'provider' ||
    rawSource === 'custom' ||
    rawSource === 'estimated' ||
    rawSource === 'observed'
      ? rawSource
      : undefined;

  let maxOutputTokens: number | undefined;
  if (
    typeof obj.maxOutputTokens === 'number' &&
    Number.isFinite(obj.maxOutputTokens) &&
    obj.maxOutputTokens >= 1 &&
    obj.maxOutputTokens <= 10_000_000
  ) {
    maxOutputTokens = Math.round(obj.maxOutputTokens);
  }

  let efforts: ReasoningEffort[] | undefined;
  if (Array.isArray(obj.efforts)) {
    const valid = new Set<ReasoningEffort>();
    for (const e of obj.efforts) {
      if (typeof e === 'string' && VALID_OPENAI_EFFORT_SET.has(e.toLowerCase())) {
        valid.add(e.toLowerCase() as ReasoningEffort);
      }
    }
    efforts = VALID_OPENAI_EFFORTS.filter((e) => valid.has(e));
  }

  let defaultEffort: ReasoningEffort | undefined;
  if (typeof obj.defaultEffort === 'string' && VALID_OPENAI_EFFORT_SET.has(obj.defaultEffort.toLowerCase())) {
    defaultEffort = obj.defaultEffort.toLowerCase() as ReasoningEffort;
  }

  let capabilities: OpenAiModelCapabilities | undefined;
  if (obj.capabilities && typeof obj.capabilities === 'object' && !Array.isArray(obj.capabilities)) {
    const cap = obj.capabilities as Record<string, unknown>;
    const nextCap: OpenAiModelCapabilities = {};
    if (typeof cap.reasoning === 'boolean') nextCap.reasoning = cap.reasoning;
    if (typeof cap.vision === 'boolean') nextCap.vision = cap.vision;
    if (typeof cap.tools === 'boolean') nextCap.tools = cap.tools;
    if (Object.keys(nextCap).length > 0) capabilities = nextCap;
  }

  const ownedBy =
    typeof obj.ownedBy === 'string' && obj.ownedBy.trim()
      ? obj.ownedBy.trim().slice(0, 80)
      : undefined;
  const description =
    typeof obj.description === 'string' && obj.description.trim()
      ? obj.description.trim().slice(0, 300)
      : undefined;
  const source: OpenAiModelConfig['source'] =
    obj.source === 'fetched' || obj.source === 'manual' ? obj.source : undefined;

  return {
    id,
    ...(label ? { label } : {}),
    visible,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(contextWindowSource ? { contextWindowSource } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(efforts !== undefined ? { efforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(ownedBy ? { ownedBy } : {}),
    ...(description ? { description } : {}),
    ...(source ? { source } : {}),
  };
}

export function sanitizeOpenAiModelCatalog(raw: unknown): OpenAiModelConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: OpenAiModelConfig[] = [];
  for (const item of raw) {
    const clean = sanitizeOpenAiModelEntry(item);
    if (clean && !seen.has(clean.id)) {
      seen.add(clean.id);
      out.push(clean);
    }
  }
  return out;
}

const catalogNormalizeCache = new WeakMap<
  OpenAiModelConfig[],
  { len: number; normalized: OpenAiModelConfig[] }
>();

/** Hydrates and normalizes the managed model catalog from `modelCatalog` or legacy `model`/`models`. */
export function normalizeOpenAiModelCatalog(
  cfg?: Pick<OpenAiProviderConfig, 'model' | 'models' | 'modelCatalog'>,
): OpenAiModelConfig[] {
  if (!cfg) return [];
  if (Array.isArray(cfg.modelCatalog) && cfg.modelCatalog.length > 0) {
    const cached = catalogNormalizeCache.get(cfg.modelCatalog);
    if (cached && cached.len === cfg.modelCatalog.length) {
      return cached.normalized;
    }
  }
  const existing = sanitizeOpenAiModelCatalog(cfg.modelCatalog);
  if (existing.length > 0) {
    const normalized = existing.map((entry) => {
      const inferred = inferOpenAiModelMetadata(entry.id);
      return {
        ...entry,
        contextWindow: entry.contextWindow ?? inferred.contextWindow,
        contextWindowSource: entry.contextWindowSource ?? 'estimated',
        efforts: entry.efforts ?? inferred.efforts,
        defaultEffort: entry.defaultEffort ?? inferred.defaultEffort,
        capabilities: {
          ...inferred.capabilities,
          ...(entry.capabilities ?? {}),
        },
      };
    });
    if (Array.isArray(cfg.modelCatalog)) {
      catalogNormalizeCache.set(cfg.modelCatalog, {
        len: cfg.modelCatalog.length,
        normalized,
      });
    }
    return normalized;
  }

  const seen = new Set<string>();
  const out: OpenAiModelConfig[] = [];
  for (const raw of [cfg.model, ...(cfg.models ?? [])]) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const inferred = inferOpenAiModelMetadata(id);
    out.push({
      id,
      visible: true,
      contextWindow: inferred.contextWindow,
      contextWindowSource: 'estimated',
      efforts: inferred.efforts,
      defaultEffort: inferred.defaultEffort,
      capabilities: inferred.capabilities,
      source: 'manual',
    });
  }
  return out;
}

/** True when the OpenAI-compatible provider is configured and enabled to appear alongside primary auth. */
export function isOpenAiProviderEnabled(cfg?: OpenAiProviderConfig): boolean {
  if (!cfg || !cfg.baseUrl.trim() || cfg.enabled === false) return false;
  try {
    normalizeOpenAiBaseUrl(cfg.baseUrl);
  } catch {
    return false;
  }
  const catalog = normalizeOpenAiModelCatalog(cfg);
  return catalog.some((m) => m.visible);
}

/** Looks up the configured/discovered context window for a given OpenAI-compatible model ID. */
export function getOpenAiModelContextWindow(
  cfg: OpenAiProviderConfig | undefined,
  modelId: string,
): number | undefined {
  if (!cfg || !modelId.trim()) return undefined;
  const rawId = stripOpenAiModelPrefix(modelId.trim());
  const catalog = normalizeOpenAiModelCatalog(cfg);
  const match = catalog.find((m) => m.id === rawId);
  if (match?.contextWindow && match.contextWindow > 0) return match.contextWindow;
  return inferOpenAiModelMetadata(rawId).contextWindow;
}

export function toPublicOpenAiConfig(cfg: OpenAiProviderConfig): OpenAiProviderPublicConfig {
  const catalog = normalizeOpenAiModelCatalog(cfg);
  const visibleIds = catalog.filter((m) => m.visible).map((m) => m.id);
  const systemPrompt = sanitizeOpenAiSystemPromptConfig(cfg.systemPrompt);
  return {
    enabled: cfg.enabled !== false,
    ...(cfg.name?.trim() ? { name: cfg.name.trim() } : {}),
    baseUrl: cfg.baseUrl,
    model: cfg.model || visibleIds[0] || catalog[0]?.id || '',
    models: visibleIds.length > 0 ? visibleIds : [...cfg.models],
    modelCatalog: catalog,
    autoFetchModels: cfg.autoFetchModels !== false,
    ...(cfg.lastFetchedAt !== undefined ? { lastFetchedAt: cfg.lastFetchedAt } : {}),
    ...(cfg.fastModel ? { fastModel: cfg.fastModel } : {}),
    hasApiKey: Boolean(cfg.apiKey),
    ...(cfg.extraHeaders && Object.keys(cfg.extraHeaders).length > 0
      ? { extraHeaders: { ...cfg.extraHeaders } }
      : {}),
    ...(cfg.maxTokens !== undefined ? { maxTokens: cfg.maxTokens } : {}),
    ...(cfg.sendReasoningEffort ? { sendReasoningEffort: true } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    webSearch: toPublicWebSearchConfig(cfg.webSearch),
  };
}

/** Validates and normalizes an OpenAI-compatible base URL (e.g. `https://api.openai.com/v1`). */
/** True when both addresses point at the same machine, so a key saved for one may be used for the other. */
export function isSameServer(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).hostname === new URL(b.trim()).hostname;
  } catch {
    return false;
  }
}

export function normalizeOpenAiBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Base URL must be a valid http:// or https:// URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Base URL must use http:// or https://.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Do not include credentials in the Base URL; use the API key field instead.');
  }
  let cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/chat/completions')) {
    cleanPath = cleanPath.slice(0, -'/chat/completions'.length);
  }
  return `${parsed.origin}${cleanPath}`;
}

export function validateOpenAiProviderConfig(cfg?: OpenAiProviderConfig): string | null {
  if (!cfg || !cfg.baseUrl.trim()) {
    return 'Enter an OpenAI-compatible Base URL in Settings → Custom provider.';
  }
  try {
    normalizeOpenAiBaseUrl(cfg.baseUrl);
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid Base URL.';
  }
  const catalog = normalizeOpenAiModelCatalog(cfg);
  if (!cfg.model.trim() && cfg.models.length === 0 && catalog.length === 0) {
    return 'Enter at least one model ID in Settings → Custom provider.';
  }
  return null;
}

export function buildOpenAiModelDescriptors(
  cfg?: OpenAiProviderConfig,
  opts?: { namespaceIds?: boolean },
): ModelDescriptor[] {
  if (!cfg) return [];
  const catalog = normalizeOpenAiModelCatalog(cfg);
  const visibleEntries = catalog.filter((m) => m.visible);
  const providerName = getOpenAiProviderDisplayName(cfg);
  const namespaceIds = Boolean(opts?.namespaceIds);

  return visibleEntries.map((entry) => {
    const inferred = inferOpenAiModelMetadata(entry.id);
    const efforts = entry.efforts ?? inferred.efforts;
    const defaultEffort =
      entry.defaultEffort && (efforts.length === 0 || efforts.includes(entry.defaultEffort))
        ? entry.defaultEffort
        : efforts.includes('medium')
          ? 'medium'
          : efforts[0] ?? 'medium';

    return {
      id: namespaceIds ? toOpenAiModelId(entry.id) : entry.id,
      upstreamModelId: entry.id,
      label: entry.label?.trim() || entry.id,
      family: inferred.family,
      provider: 'openai-compatible',
      providerName,
      contextWindow: entry.contextWindow ?? inferred.contextWindow,
      contextWindowSource: entry.contextWindowSource ?? 'estimated',
      ...(entry.maxOutputTokens !== undefined ? { maxOutputTokens: entry.maxOutputTokens } : {}),
      ...(entry.capabilities ? { capabilities: entry.capabilities } : {}),
      efforts,
      defaultEffort,
      description:
        entry.description || `OpenAI-compatible model via ${cfg.name?.trim() || cfg.baseUrl || 'custom endpoint'}`,
      badge: cfg.name?.trim() || 'OpenAI',
    };
  });
}

// ---------------------------------------------------------------------------
// Gemini REST <-> OpenAI Chat Completions protocol translation
// ---------------------------------------------------------------------------

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType?: string; data?: string };
  functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
  functionResponse?: {
    id?: string;
    name?: string;
    response?: Record<string, unknown>;
    parts?: GeminiPart[];
  };
}

interface GeminiContent {
  role?: string;
  parts?: GeminiPart[];
}

export interface GeminiGenerateContentRequest {
  systemInstruction?: GeminiContent | string;
  contents?: GeminiContent[];
  tools?: Array<{
    functionDeclarations?: Array<{
      name: string;
      description?: string;
      parameters?: unknown;
      parametersJsonSchema?: unknown;
    }>;
    googleSearch?: Record<string, unknown>;
    google_search?: Record<string, unknown>;
    googleSearchRetrieval?: Record<string, unknown>;
    google_search_retrieval?: Record<string, unknown>;
  }>;
  toolConfig?: {
    functionCallingConfig?: {
      mode?: string;
      allowedFunctionNames?: string[];
    };
  };
  generationConfig?: {
    temperature?: number;
    topP?: number;
    stopSequences?: string[];
    maxOutputTokens?: number;
    responseMimeType?: string;
    thinkingConfig?: {
      includeThoughts?: boolean;
      thinkingBudget?: number;
    };
  };
}

/** True when a Gemini request is a pure Google Search grounding call (e.g. `agy`'s `search_web` tool). */
export function isGeminiWebSearchRequest(body: GeminiGenerateContentRequest): boolean {
  if (!Array.isArray(body.tools) || body.tools.length === 0) return false;
  const hasFunctionDecls = body.tools.some(
    (t) => Array.isArray(t?.functionDeclarations) && t.functionDeclarations.length > 0,
  );
  if (hasFunctionDecls) return false;
  return body.tools.some(
    (t) =>
      t !== null &&
      typeof t === 'object' &&
      ('googleSearch' in t ||
        'google_search' in t ||
        'googleSearchRetrieval' in t ||
        'google_search_retrieval' in t),
  );
}

/** Extracts the search query text from a Gemini `googleSearch` grounding request. */
export function extractGeminiSearchQuery(body: GeminiGenerateContentRequest): string {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  for (let i = contents.length - 1; i >= 0; i--) {
    const content = contents[i];
    if (!content || !Array.isArray(content.parts)) continue;
    const role = (content.role ?? 'user').toLowerCase();
    if (role !== 'user' && i > 0) continue;
    const text = content.parts
      .map((p) => (typeof p?.text === 'string' && !p.thought ? p.text : ''))
      .filter(Boolean)
      .join(' ')
      .trim();
    if (text) return text;
  }
  for (let i = contents.length - 1; i >= 0; i--) {
    const content = contents[i];
    if (!content || !Array.isArray(content.parts)) continue;
    const text = content.parts
      .map((p) => (typeof p?.text === 'string' && !p.thought ? p.text : ''))
      .filter(Boolean)
      .join(' ')
      .trim();
    if (text) return text;
  }
  return '';
}

function resolveSchemaRef(
  schema: unknown,
  rootSchema?: Record<string, unknown>,
  seen?: Set<string>,
): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return undefined;
  const obj = schema as Record<string, unknown>;
  if (typeof obj.$ref === 'string' && rootSchema && obj.$ref.startsWith('#/')) {
    const ref = obj.$ref;
    const visited = seen ?? new Set<string>();
    if (visited.has(ref)) return obj;
    visited.add(ref);
    const parts = ref
      .slice(2)
      .split('/')
      .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
    let cur: unknown = rootSchema;
    for (const part of parts) {
      if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
        cur = undefined;
        break;
      }
      cur = (cur as Record<string, unknown>)[part];
    }
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      return resolveSchemaRef(cur, rootSchema, visited);
    }
  }
  return obj;
}

function schemaAllowsNull(
  schema: unknown,
  rootSchema?: Record<string, unknown>,
  depth = 0,
): boolean {
  if (depth > 12) return false;
  const obj = resolveSchemaRef(schema, rootSchema);
  if (!obj) return false;
  if (obj.nullable === true) return true;
  if (typeof obj.type === 'string' && obj.type.toLowerCase() === 'null') return true;
  if (Array.isArray(obj.type) && obj.type.some((t) => typeof t === 'string' && t.toLowerCase() === 'null')) {
    return true;
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (
      Array.isArray(obj[key]) &&
      (obj[key] as unknown[]).some((item) => schemaAllowsNull(item, rootSchema, depth + 1))
    ) {
      return true;
    }
  }
  return false;
}

function resolvePropertySchema(
  schema: unknown,
  propKey: string,
  rootSchema?: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> | undefined {
  if (depth > 12) return undefined;
  const obj = resolveSchemaRef(schema, rootSchema);
  if (!obj) return undefined;

  if (obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    const props = obj.properties as Record<string, unknown>;
    if (propKey in props) {
      return resolveSchemaRef(props[propKey], rootSchema);
    }
  }

  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (Array.isArray(obj[key])) {
      for (const branch of obj[key] as unknown[]) {
        const found = resolvePropertySchema(branch, propKey, rootSchema, depth + 1);
        if (found) return found;
      }
    }
  }

  if (
    obj.additionalProperties &&
    typeof obj.additionalProperties === 'object' &&
    !Array.isArray(obj.additionalProperties)
  ) {
    return resolveSchemaRef(obj.additionalProperties, rootSchema);
  }

  return undefined;
}

function resolveArrayItemSchema(
  schema: unknown,
  rootSchema?: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> | undefined {
  if (depth > 12) return undefined;
  const obj = resolveSchemaRef(schema, rootSchema);
  if (!obj) return undefined;

  if (obj.items && typeof obj.items === 'object' && !Array.isArray(obj.items)) {
    return resolveSchemaRef(obj.items, rootSchema);
  }

  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    if (Array.isArray(obj[key])) {
      for (const branch of obj[key] as unknown[]) {
        const found = resolveArrayItemSchema(branch, rootSchema, depth + 1);
        if (found) return found;
      }
    }
  }

  return undefined;
}

/** Extracts raw JSON/Gemini parameter schemas by tool name for recursive response sanitization. */
export function extractToolSchemas(
  tools: GeminiGenerateContentRequest['tools'],
): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  if (!Array.isArray(tools)) return map;
  for (const group of tools) {
    if (!group || !Array.isArray(group.functionDeclarations)) continue;
    for (const fn of group.functionDeclarations) {
      if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) continue;
      const rawSchema = fn.parametersJsonSchema ?? fn.parameters;
      if (rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)) {
        map.set(fn.name, rawSchema as Record<string, unknown>);
      }
    }
  }
  return map;
}

/** Records which top-level parameter keys explicitly accept `null` for each declared tool. */
export function extractToolNullableKeys(
  tools: GeminiGenerateContentRequest['tools'],
): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  if (!Array.isArray(tools)) return map;
  for (const group of tools) {
    if (!group || !Array.isArray(group.functionDeclarations)) continue;
    for (const fn of group.functionDeclarations) {
      if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) continue;
      const nullableKeys = new Set<string>();
      const rawSchema = (fn.parametersJsonSchema ?? fn.parameters) as Record<string, unknown> | undefined;
      const props =
        rawSchema && typeof rawSchema === 'object' && rawSchema.properties && typeof rawSchema.properties === 'object'
          ? (rawSchema.properties as Record<string, unknown>)
          : undefined;
      if (props) {
        for (const [k, propSchema] of Object.entries(props)) {
          if (schemaAllowsNull(propSchema, rawSchema)) nullableKeys.add(k);
        }
      }
      map.set(fn.name, nullableKeys);
    }
  }
  return map;
}

export interface OpenAiTool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenAiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content:
    | string
    | null
    | Array<
        | { type: 'text'; text: string }
        | { type: 'image_url'; image_url: { url: string } }
      >;
  reasoning_content?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
}

export interface OpenAiChatRequest {
  model: string;
  messages: OpenAiMessage[];
  stream: boolean;
  stream_options?: { include_usage: boolean };
  tools?: OpenAiTool[];
  tool_choice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  temperature?: number;
  top_p?: number;
  stop?: string[];
  max_tokens?: number;
  response_format?: { type: 'json_object' };
  reasoning_effort?: ReasoningEffort;
}

const GEMINI_SCHEMA_TYPES: Record<string, string> = {
  OBJECT: 'object',
  STRING: 'string',
  INTEGER: 'integer',
  NUMBER: 'number',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  NULL: 'null',
};

/** Converts Gemini Schema or JSON Schema (draft 2020-12) into clean OpenAI function parameters JSON Schema. */
export function convertGeminiSchemaToJsonSchema(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { type: 'object', properties: {} };
  }
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(src)) {
    // OpenAI-compatible gateways often reject `$schema` inside function.parameters
    if (key === '$schema') continue;
    if (key === 'type' && typeof val === 'string') {
      out.type = GEMINI_SCHEMA_TYPES[val.toUpperCase()] ?? val.toLowerCase();
      continue;
    }
    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(val as Record<string, unknown>)) {
        props[pk] = convertGeminiSchemaToJsonSchema(pv);
      }
      out.properties = props;
      continue;
    }
    if (key === 'items' && val && typeof val === 'object') {
      out.items = Array.isArray(val)
        ? val.map((item) => convertGeminiSchemaToJsonSchema(item))
        : convertGeminiSchemaToJsonSchema(val);
      continue;
    }
    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map((item) => convertGeminiSchemaToJsonSchema(item));
      continue;
    }
    if (key === 'nullable' && val === true) {
      continue;
    }
    out[key] = val;
  }

  if (!out.type && out.properties) {
    out.type = 'object';
  }
  return out;
}

export function convertGeminiToolsToOpenAi(
  tools: GeminiGenerateContentRequest['tools'],
): OpenAiTool[] {
  if (!Array.isArray(tools)) return [];
  const out: OpenAiTool[] = [];
  for (const group of tools) {
    if (!group || !Array.isArray(group.functionDeclarations)) continue;
    for (const fn of group.functionDeclarations) {
      if (!fn || typeof fn.name !== 'string' || !fn.name.trim()) continue;
      const rawSchema = fn.parametersJsonSchema ?? fn.parameters;
      const parameters = rawSchema
        ? convertGeminiSchemaToJsonSchema(rawSchema)
        : { type: 'object', properties: {} };
      if (!parameters.type) parameters.type = 'object';
      if (parameters.type === 'object' && !parameters.properties) {
        parameters.properties = {};
      }
      out.push({
        type: 'function',
        function: {
          name: fn.name,
          ...(fn.description ? { description: fn.description } : {}),
          parameters,
        },
      });
    }
  }
  return out;
}

function serializeFunctionResponse(fr: NonNullable<GeminiPart['functionResponse']>): string {
  const resp = fr.response;
  if (resp && typeof resp === 'object') {
    const keys = Object.keys(resp);
    if (keys.length === 1 && typeof resp.output === 'string') {
      return resp.output;
    }
    if (keys.length === 1 && typeof resp.result === 'string') {
      return resp.result;
    }
    if (keys.length === 1 && typeof resp.error === 'string') {
      return `Error: ${resp.error}`;
    }
    return JSON.stringify(resp);
  }
  return '';
}

function mapEffortToOpenAi(effort?: ReasoningEffort): ReasoningEffort | undefined {
  if (!effort) return undefined;
  if (
    effort === 'low' ||
    effort === 'medium' ||
    effort === 'high' ||
    effort === 'xhigh' ||
    effort === 'max'
  ) {
    return effort;
  }
  return undefined;
}

function formatBridgeModelIdentity(opts: {
  model: string;
  modelLabel?: string;
  providerName?: string;
}): string {
  const label = opts.modelLabel?.trim();
  const base = label && label !== opts.model ? `${label} (${opts.model})` : opts.model;
  const provider = opts.providerName?.trim();
  return provider ? `${base} via ${provider}` : base;
}

/**
 * Rewrites `agy`'s placeholder `<USER_SETTINGS_CHANGE>` Model Selection label
 * (e.g. `Gemini 3.1 Pro (Low)`) to the actual upstream OpenAI-compatible model.
 */
export function rewriteModelSettingsNotice(text: string, identity: string): string {
  if (!identity || !text.includes('<USER_SETTINGS_CHANGE>')) return text;
  return text.replace(
    /<USER_SETTINGS_CHANGE>([\s\S]*?)<\/USER_SETTINGS_CHANGE>/g,
    (_full, inner: string) => {
      let updated = inner.replace(
        /(changed setting [`'"]?Model Selection[`'"]?\s+from\s+.+?\s+to\s+)([^.\n<]+)/gi,
        `$1${identity}`,
      );
      updated = updated.replace(
        /(Model Selection\s*:\s*)([^.\n<]+)/gi,
        `$1${identity}`,
      );
      return `<USER_SETTINGS_CHANGE>${updated}</USER_SETTINGS_CHANGE>`;
    },
  );
}

/**
 * Coalesces adjacent `role: 'user'` messages (e.g. multiple mid-turn soft steers or tool images
 * followed by a steered user message) so strict OpenAI-compatible providers never reject them.
 */
function coalesceConsecutiveUserMessages(messages: OpenAiMessage[]): OpenAiMessage[] {
  const merged: OpenAiMessage[] = [];
  for (const msg of messages) {
    const prev = merged[merged.length - 1];
    if (msg.role === 'user' && prev && prev.role === 'user') {
      if (typeof prev.content === 'string' && typeof msg.content === 'string') {
        prev.content =
          prev.content && msg.content
            ? `${prev.content}\n\n${msg.content}`
            : prev.content || msg.content;
      } else {
        type UserBlock =
          | { type: 'text'; text: string }
          | { type: 'image_url'; image_url: { url: string } };
        const toBlocks = (c: OpenAiMessage['content']): UserBlock[] => {
          if (!c) return [];
          if (typeof c === 'string') return [{ type: 'text', text: c }];
          return [...c];
        };
        prev.content = [...toBlocks(prev.content), ...toBlocks(msg.content)];
      }
      continue;
    }
    merged.push(msg);
  }
  return merged;
}

export function convertGeminiRequestToOpenAi(
  body: GeminiGenerateContentRequest,
  opts: {
    model: string;
    modelLabel?: string;
    providerName?: string;
    stream: boolean;
    effort?: ReasoningEffort;
    maxTokens?: number;
    sendReasoningEffort?: boolean;
    includeUsage?: boolean;
    includeReasoningContent?: boolean;
    omitTemperature?: boolean;
    omitTopP?: boolean;
    systemPrompt?: OpenAiSystemPromptConfig;
    coalesceUserMessages?: boolean;
  },
): OpenAiChatRequest {
  const messages: OpenAiMessage[] = [];
  const modelIdentity = formatBridgeModelIdentity(opts);
  const preserveReasoning = opts.includeReasoningContent !== false;

  // 1. System instruction
  let baseSystemText = '';
  if (body.systemInstruction) {
    if (typeof body.systemInstruction === 'string') {
      baseSystemText = rewriteModelSettingsNotice(body.systemInstruction, modelIdentity);
    } else if (typeof body.systemInstruction === 'object' && Array.isArray(body.systemInstruction.parts)) {
      const sysText = body.systemInstruction.parts
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n\n');
      baseSystemText = rewriteModelSettingsNotice(sysText, modelIdentity);
    }
  }
  const finalSystemText = opts.systemPrompt
    ? applyOpenAiSystemPromptModification(baseSystemText, opts.systemPrompt)
    : baseSystemText;
  if (finalSystemText.trim()) {
    messages.push({
      role: 'system',
      content: finalSystemText,
    });
  }

  // 2. Conversation contents
  // Track pending tool call IDs by function name for providers/turns that omit IDs.
  let syntheticCallCounter = 1;
  const pendingIdsByName = new Map<string, string[]>();
  // Buffer tool-returned images across contiguous `functionResponse` contents so we never
  // wedge a `role: 'user'` message between two adjacent `role: 'tool'` responses.
  const pendingToolImages: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
  const flushPendingToolImages = () => {
    if (pendingToolImages.length === 0) return;
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: '[Tool returned image attachment]' },
        ...pendingToolImages.splice(0, pendingToolImages.length),
      ],
    });
  };

  for (const content of body.contents ?? []) {
    if (!content || !Array.isArray(content.parts) || content.parts.length === 0) continue;
    const role = (content.role ?? 'user').toLowerCase();

    // IMPORTANT: `agy acp` can emit `functionResponse` parts inside a content item whose `role` is
    // `"model"` (not `"user"` or `"function"`). Always inspect `part.functionResponse` regardless of role!
    const functionResponses = content.parts.filter((p) => Boolean(p?.functionResponse));
    if (functionResponses.length > 0) {
      for (const part of functionResponses) {
        const fr = part.functionResponse!;
        const fnName = fr.name || 'tool';
        let callId = fr.id;
        if (!callId) {
          const queue = pendingIdsByName.get(fnName);
          callId = queue && queue.length > 0 ? queue.shift()! : `call_${syntheticCallCounter++}`;
        } else {
          // Remove from pending queue if tracked
          const queue = pendingIdsByName.get(fnName);
          if (queue) {
            const idx = queue.indexOf(callId);
            if (idx >= 0) queue.splice(idx, 1);
          }
        }
        const serialized = serializeFunctionResponse(fr);
        messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: serialized,
        });
        if (Array.isArray(fr.parts)) {
          for (const sub of fr.parts) {
            if (sub?.inlineData?.data && sub.inlineData.mimeType) {
              pendingToolImages.push({
                type: 'image_url',
                image_url: { url: `data:${sub.inlineData.mimeType};base64,${sub.inlineData.data}` },
              });
            }
          }
        }
      }
      // If there are also non-functionResponse parts in the same turn, flush pending tool images
      // and keep processing the remaining parts below.
      const remaining = content.parts.filter((p) => !p?.functionResponse);
      if (remaining.length === 0) continue;
      flushPendingToolImages();
    } else {
      flushPendingToolImages();
    }

    const nonFrParts = content.parts.filter((p) => !p?.functionResponse);

    if (role === 'model' || role === 'assistant') {
      const textChunks: string[] = [];
      const thoughtChunks: string[] = [];
      const toolCalls: NonNullable<OpenAiMessage['tool_calls']> = [];
      for (const part of nonFrParts) {
        if (!part) continue;
        if (part.functionCall && part.functionCall.name) {
          const id = part.functionCall.id || `call_${syntheticCallCounter++}`;
          const name = part.functionCall.name;
          const queue = pendingIdsByName.get(name) ?? [];
          queue.push(id);
          pendingIdsByName.set(name, queue);
          toolCalls.push({
            id,
            type: 'function',
            function: {
              name,
              arguments: JSON.stringify(part.functionCall.args ?? {}),
            },
          });
        } else if (typeof part.text === 'string') {
          if (part.thought) {
            if (part.text) thoughtChunks.push(part.text);
          } else {
            textChunks.push(part.text);
          }
        }
      }
      const joined = textChunks.join('');
      const reasoning = thoughtChunks.join('');
      if (toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: joined || null,
          ...(preserveReasoning && reasoning ? { reasoning_content: reasoning } : {}),
          tool_calls: toolCalls,
        });
      } else if (joined) {
        messages.push({
          role: 'assistant',
          content: joined,
        });
      }
      continue;
    }

    // Default: user message (text + optional inlineData images)
    const userBlocks: Array<
      { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
    > = [];
    let hasImage = false;
    for (const part of nonFrParts) {
      if (!part) continue;
      if (typeof part.text === 'string' && part.text) {
        userBlocks.push({
          type: 'text',
          text: rewriteModelSettingsNotice(part.text, modelIdentity),
        });
      } else if (part.inlineData?.data && part.inlineData.mimeType) {
        hasImage = true;
        userBlocks.push({
          type: 'image_url',
          image_url: { url: `data:${part.inlineData.mimeType};base64,${part.inlineData.data}` },
        });
      }
    }
    if (userBlocks.length > 0) {
      if (!hasImage) {
        messages.push({
          role: 'user',
          content: userBlocks
            .map((b) => (b.type === 'text' ? b.text : ''))
            .filter(Boolean)
            .join('\n'),
        });
      } else {
        messages.push({ role: 'user', content: userBlocks });
      }
    }
  }
  flushPendingToolImages();

  const finalMessages =
    opts.coalesceUserMessages === false ? messages : coalesceConsecutiveUserMessages(messages);

  const req: OpenAiChatRequest = {
    model: opts.model,
    messages: finalMessages,
    stream: opts.stream,
  };

  if (opts.stream && opts.includeUsage !== false) {
    req.stream_options = { include_usage: true };
  }

  let tools = convertGeminiToolsToOpenAi(body.tools);
  if (tools.length > 0) {
    const fcc = body.toolConfig?.functionCallingConfig;
    const rawMode = fcc?.mode?.toUpperCase();
    const allowedNames = Array.isArray(fcc?.allowedFunctionNames)
      ? fcc.allowedFunctionNames.filter(
          (n): n is string => typeof n === 'string' && n.trim().length > 0,
        )
      : [];

    if (allowedNames.length > 0 && rawMode !== 'NONE') {
      const allowedSet = new Set(allowedNames);
      const filtered = tools.filter((t) => allowedSet.has(t.function.name));
      if (filtered.length > 0) {
        tools = filtered;
      }
    }

    req.tools = tools;
    if (rawMode === 'NONE') {
      req.tool_choice = 'none';
    } else if (rawMode === 'ANY') {
      if (allowedNames.length === 1) {
        req.tool_choice = { type: 'function', function: { name: allowedNames[0] } };
      } else {
        req.tool_choice = 'required';
      }
    } else {
      req.tool_choice = 'auto';
    }
  }

  const gc = body.generationConfig;
  if (gc) {
    if (!opts.omitTemperature && typeof gc.temperature === 'number' && Number.isFinite(gc.temperature)) {
      req.temperature = gc.temperature;
    }
    if (!opts.omitTopP && typeof gc.topP === 'number' && Number.isFinite(gc.topP)) {
      req.top_p = gc.topP;
    }
    if (Array.isArray(gc.stopSequences) && gc.stopSequences.length > 0) {
      req.stop = gc.stopSequences.filter((s): s is string => typeof s === 'string');
    }
    if (gc.responseMimeType === 'application/json') {
      req.response_format = { type: 'json_object' };
    }
  }

  // Only forward max_tokens when explicitly configured by the user (agy sends 65535 by default,
  // which many OpenAI-compatible providers reject with HTTP 400).
  if (typeof opts.maxTokens === 'number' && opts.maxTokens > 0) {
    req.max_tokens = opts.maxTokens;
  }

  if (opts.sendReasoningEffort) {
    const mapped = mapEffortToOpenAi(opts.effort);
    if (mapped) req.reasoning_effort = mapped;
  }

  return req;
}

function mapFinishReason(reason?: string | null): string | undefined {
  if (!reason) return undefined;
  switch (reason) {
    case 'stop':
    case 'tool_calls':
    case 'function_call':
      return 'STOP';
    case 'length':
      return 'MAX_TOKENS';
    case 'content_filter':
      return 'SAFETY';
    default:
      return 'STOP';
  }
}

interface OpenAiUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number };
}

function mapOpenAiUsage(usage?: OpenAiUsage): Record<string, number> | undefined {
  if (!usage) return undefined;
  const promptTokenCount = usage.prompt_tokens ?? 0;
  const candidatesTokenCount = usage.completion_tokens ?? 0;
  const thoughtsTokenCount = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  const cachedContentTokenCount = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const totalTokenCount = usage.total_tokens ?? promptTokenCount + candidatesTokenCount;
  return {
    promptTokenCount,
    candidatesTokenCount,
    ...(thoughtsTokenCount > 0 ? { thoughtsTokenCount } : {}),
    ...(cachedContentTokenCount > 0 ? { cachedContentTokenCount } : {}),
    totalTokenCount,
  };
}

function sanitizeToolCallObject(
  args: Record<string, unknown>,
  schema?: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  topLevelNullableKeys?: ReadonlySet<string>,
  depth = 0,
): Record<string, unknown> {
  if (depth > 20) return args;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const propSchema = schema ? resolvePropertySchema(schema, key, rootSchema) : undefined;
    const allowsNull = propSchema
      ? schemaAllowsNull(propSchema, rootSchema)
      : Boolean(depth === 0 && topLevelNullableKeys?.has(key));
    // Many OpenAI-compatible models emit `null` for omitted optional parameters (both top-level
    // and nested inside objects/arrays), which agy's strict JSON Schema validator rejects when
    // the field is non-nullable.
    if (value === null) {
      if (allowsNull) out[key] = null;
      continue;
    }
    if (Array.isArray(value)) {
      out[key] = sanitizeToolCallArray(value, propSchema, rootSchema, depth + 1);
    } else if (typeof value === 'object') {
      out[key] = sanitizeToolCallObject(
        value as Record<string, unknown>,
        propSchema,
        rootSchema,
        undefined,
        depth + 1,
      );
    } else {
      out[key] = value;
    }
  }
  return out;
}

function sanitizeToolCallArray(
  arr: unknown[],
  schema?: Record<string, unknown>,
  rootSchema?: Record<string, unknown>,
  depth = 0,
): unknown[] {
  if (depth > 20) return arr;
  const itemSchema = schema ? resolveArrayItemSchema(schema, rootSchema) : undefined;
  const itemAllowsNull = itemSchema ? schemaAllowsNull(itemSchema, rootSchema) : false;
  const out: unknown[] = [];
  for (const item of arr) {
    if (item === undefined) continue;
    if (item === null) {
      if (itemAllowsNull) out.push(null);
      continue;
    }
    if (Array.isArray(item)) {
      out.push(sanitizeToolCallArray(item, itemSchema, rootSchema, depth + 1));
    } else if (typeof item === 'object') {
      out.push(
        sanitizeToolCallObject(
          item as Record<string, unknown>,
          itemSchema,
          rootSchema,
          undefined,
          depth + 1,
        ),
      );
    } else {
      out.push(item);
    }
  }
  return out;
}

function safeParseToolArgs(
  raw: string,
  nullableKeys?: ReadonlySet<string>,
  toolSchema?: Record<string, unknown>,
): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return sanitizeToolCallObject(
        parsed as Record<string, unknown>,
        toolSchema,
        toolSchema,
        nullableKeys,
        0,
      );
    }
    return { value: parsed };
  } catch {
    return { _raw: trimmed };
  }
}

export interface OpenAiResponseTranslateOptions {
  nullableKeysByTool?: Map<string, Set<string>>;
  toolSchemas?: Map<string, Record<string, unknown>>;
}

function geminiErrorStatusName(status: number): string {
  switch (status) {
    case 400:
      return 'INVALID_ARGUMENT';
    case 401:
      return 'UNAUTHENTICATED';
    case 403:
      return 'PERMISSION_DENIED';
    case 404:
      return 'NOT_FOUND';
    case 429:
      return 'RESOURCE_EXHAUSTED';
    case 503:
      return 'UNAVAILABLE';
    default:
      return 'INTERNAL';
  }
}

function extractInlineErrorObject(
  payload: Record<string, unknown>,
): { code: number; message: string; status: string } | null {
  if (!('error' in payload) || payload.error === undefined || payload.error === null) return null;
  const rawErr = payload.error;
  let code = 502;
  let message = 'Upstream provider returned an error.';
  if (typeof rawErr === 'string' && rawErr.trim()) {
    message = rawErr.trim();
  } else if (typeof rawErr === 'object' && !Array.isArray(rawErr)) {
    const obj = rawErr as Record<string, unknown>;
    if (typeof obj.code === 'number' && obj.code >= 400 && obj.code <= 599) {
      code = Math.round(obj.code);
    } else if (typeof obj.status === 'number' && obj.status >= 400 && obj.status <= 599) {
      code = Math.round(obj.status);
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      message = obj.message.trim();
    } else if (typeof obj.type === 'string' && obj.type.trim()) {
      message = obj.type.trim();
    }
  }
  return { code, message, status: geminiErrorStatusName(code) };
}

function extractReasoningField(obj: Record<string, unknown>): string | undefined {
  if (typeof obj.reasoning_content === 'string' && obj.reasoning_content) {
    return obj.reasoning_content;
  }
  if (typeof obj.reasoning === 'string' && obj.reasoning) {
    return obj.reasoning;
  }
  if (Array.isArray(obj.reasoning_details)) {
    const chunks: string[] = [];
    for (const item of obj.reasoning_details) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.text === 'string' && rec.text) {
        chunks.push(rec.text);
      } else if (typeof rec.summary === 'string' && rec.summary) {
        chunks.push(rec.summary);
      }
    }
    if (chunks.length > 0) return chunks.join('');
  }
  return undefined;
}

const OPEN_THINK_TAG = '<think>';
const CLOSE_THINK_TAG = '</think>';

function trailingTagPrefixLength(text: string, tag: string): number {
  const lower = text.toLowerCase();
  const maxCheck = Math.min(lower.length, tag.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (lower.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

/**
 * Stateful parser that extracts leading `<think>...</think>` reasoning blocks from
 * `content` streams (vLLM, Ollama, Qwen/DeepSeek/GLM relays) without false-positiving
 * on `<think>` mentions inside normal prose after visible text has begun.
 */
function createThinkTagParser() {
  let mode: 'leading' | 'in_think' | 'text' = 'leading';
  let sawThink = false;
  let pending = '';

  return {
    push(chunk: string): GeminiPart[] {
      if (!chunk) return [];
      const out: GeminiPart[] = [];
      pending += chunk;

      while (pending.length > 0) {
        if (mode === 'leading') {
          const trimmedStart = pending.trimStart();
          if (trimmedStart.length === 0) {
            break;
          }
          const lowerTrimmed = trimmedStart.toLowerCase();
          if (lowerTrimmed.startsWith(OPEN_THINK_TAG)) {
            mode = 'in_think';
            pending = trimmedStart.slice(OPEN_THINK_TAG.length);
            continue;
          }
          if (OPEN_THINK_TAG.startsWith(lowerTrimmed)) {
            // Could still be a partial `<think>` split across chunks; wait for more data.
            break;
          }
          const emitText = sawThink ? trimmedStart : pending;
          pending = '';
          mode = 'text';
          if (emitText) out.push({ text: emitText });
          break;
        }

        if (mode === 'in_think') {
          const closeIdx = pending.toLowerCase().indexOf(CLOSE_THINK_TAG);
          if (closeIdx !== -1) {
            const thoughtText = pending.slice(0, closeIdx);
            if (thoughtText) out.push({ thought: true, text: thoughtText });
            sawThink = true;
            mode = 'leading';
            pending = pending.slice(closeIdx + CLOSE_THINK_TAG.length);
            continue;
          }
          const hold = trailingTagPrefixLength(pending, CLOSE_THINK_TAG);
          const safeText = pending.slice(0, pending.length - hold);
          if (safeText) out.push({ thought: true, text: safeText });
          pending = pending.slice(pending.length - hold);
          break;
        }

        // mode === 'text'
        out.push({ text: pending });
        pending = '';
      }

      return out;
    },

    flush(): GeminiPart[] {
      if (!pending) return [];
      const rem = pending;
      pending = '';
      if (mode === 'in_think') {
        return [{ thought: true, text: rem }];
      }
      const text = sawThink ? rem.trimStart() : rem;
      return text ? [{ text }] : [];
    },
  };
}

function mergeStreamedToolName(existing: string, incoming: string, hasArgs: boolean): string {
  if (!incoming) return existing;
  if (!existing) return incoming;
  if (incoming === existing) return existing;
  if (incoming.startsWith(existing)) return incoming;
  if (existing.startsWith(incoming)) return existing;
  if (hasArgs) return existing;
  return existing + incoming;
}

/** Converts a non-streaming OpenAI Chat Completions JSON response into a Gemini response object. */
export function convertOpenAiResponseToGemini(
  data: Record<string, unknown>,
  opts?: OpenAiResponseTranslateOptions,
): Record<string, unknown> {
  const inlineErr = extractInlineErrorObject(data);
  if (inlineErr) {
    return { error: inlineErr };
  }

  const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0] ?? {};
  const msg = (first.message ?? {}) as Record<string, unknown>;
  const parts: GeminiPart[] = [];

  const reasoning = extractReasoningField(msg);
  if (reasoning) {
    parts.push({ thought: true, text: reasoning });
  }
  if (typeof msg.content === 'string' && msg.content) {
    if (reasoning) {
      parts.push({ text: msg.content });
    } else {
      const parser = createThinkTagParser();
      parts.push(...parser.push(msg.content), ...parser.flush());
    }
  }
  if (Array.isArray(msg.tool_calls)) {
    const batchPrefix = randomBytes(4).toString('hex');
    const seenIds = new Set<string>();
    let idx = 1;
    for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      const name = typeof fn.name === 'string' ? fn.name : '';
      if (!name) continue;
      let id = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : `call_${batchPrefix}_${idx++}`;
      if (seenIds.has(id)) {
        id = `${id}_${batchPrefix}_${idx++}`;
      }
      seenIds.add(id);
      const rawArgs =
        typeof fn.arguments === 'string'
          ? fn.arguments
          : fn.arguments && typeof fn.arguments === 'object'
            ? JSON.stringify(fn.arguments)
            : '{}';
      const args = safeParseToolArgs(
        rawArgs,
        opts?.nullableKeysByTool?.get(name),
        opts?.toolSchemas?.get(name),
      );
      parts.push({ functionCall: { id, name, args } });
    }
  }

  const finishReason = mapFinishReason(typeof first.finish_reason === 'string' ? first.finish_reason : 'stop');
  const usageMetadata = mapOpenAiUsage(data.usage as OpenAiUsage | undefined);

  return {
    candidates: [
      {
        content: { role: 'model', parts },
        ...(finishReason ? { finishReason } : {}),
      },
    ],
    ...(usageMetadata ? { usageMetadata } : {}),
  };
}

/**
 * Stateful translator for OpenAI SSE chunks → Gemini SSE objects.
 * Accumulates streamed `delta.tool_calls` fragments (handling repeated tool names and
 * `index: 0` collisions), parses inline `<think>...</think>` blocks and OpenRouter
 * `reasoning_details`, surfaces mid-stream SSE errors, and guarantees a terminal `finishReason`.
 */
export function createOpenAiStreamTranslator(opts?: OpenAiResponseTranslateOptions) {
  interface ToolBuffer {
    sortIndex: number;
    order: number;
    id: string;
    name: string;
    arguments: string;
  }

  const toolBuffers: ToolBuffer[] = [];
  const indexToSlot = new Map<number, number>();
  const idToSlot = new Map<string, number>();
  const thinkParser = createThinkTagParser();

  let hasExplicitReasoning = false;
  let flushedTools = false;
  let emittedFinishReason = false;
  let emittedError = false;
  let emittedUsage = false;
  let lastFinishReason: string | undefined;
  let lastUsage: Record<string, number> | undefined;
  let fallbackCallIdx = 1;
  const callIdPrefix = randomBytes(4).toString('hex');

  const flushToolCalls = (finishReason?: string, usageMetadata?: Record<string, number>) => {
    if (flushedTools || toolBuffers.length === 0) return null;
    flushedTools = true;
    const sorted = [...toolBuffers].sort(
      (a, b) => a.sortIndex - b.sortIndex || a.order - b.order,
    );
    const seenIds = new Set<string>();
    const parts: GeminiPart[] = sorted
      .map((buf): GeminiPart | null => {
        if (!buf.name) return null;
        let id = buf.id ? buf.id : `call_${callIdPrefix}_${fallbackCallIdx++}`;
        if (seenIds.has(id)) {
          id = `${id}_${callIdPrefix}_${fallbackCallIdx++}`;
        }
        seenIds.add(id);
        return {
          functionCall: {
            id,
            name: buf.name,
            args: safeParseToolArgs(
              buf.arguments,
              opts?.nullableKeysByTool?.get(buf.name),
              opts?.toolSchemas?.get(buf.name),
            ),
          },
        };
      })
      .filter((p): p is GeminiPart => p !== null);
    if (parts.length === 0) return null;
    emittedFinishReason = true;
    if (usageMetadata) emittedUsage = true;
    return {
      candidates: [
        {
          content: { role: 'model', parts },
          finishReason: finishReason ?? 'STOP',
        },
      ],
      ...(usageMetadata ? { usageMetadata } : {}),
    };
  };

  return {
    pushEvent(payload: string): Array<Record<string, unknown>> {
      const trimmed = payload.trim();
      if (!trimmed) return [];
      if (trimmed === '[DONE]') {
        return this.finish();
      }
      let chunk: Record<string, unknown>;
      try {
        chunk = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return [];
      }

      const inlineErr = extractInlineErrorObject(chunk);
      if (inlineErr) {
        emittedError = true;
        return [{ error: inlineErr }];
      }

      const out: Array<Record<string, unknown>> = [];
      const usageMetadata = mapOpenAiUsage(chunk.usage as OpenAiUsage | undefined);
      if (usageMetadata) lastUsage = usageMetadata;

      const choices = Array.isArray(chunk.choices)
        ? (chunk.choices as Array<Record<string, unknown>>)
        : [];
      const first = choices[0];

      if (!first) {
        // Usage-only trailing chunk (OpenAI `stream_options.include_usage`).
        // Avoid emitting a synthetic empty candidate after a terminal finishReason (especially after tool_calls)
        // so agy's step executor never interprets it as an unexpected extra planner response.
        if (usageMetadata) {
          emittedUsage = true;
          out.push(
            emittedFinishReason
              ? { usageMetadata }
              : {
                  candidates: [{ content: { role: 'model', parts: [] } }],
                  usageMetadata,
                },
          );
        }
        return out;
      }

      if (first.finish_reason === 'error') {
        emittedError = true;
        return [
          {
            error: {
              code: 502,
              message: 'Upstream OpenAI-compatible stream terminated with finish_reason="error".',
              status: 'INTERNAL',
            },
          },
        ];
      }

      const delta = (first.delta ?? {}) as Record<string, unknown>;
      const finishReason = mapFinishReason(
        typeof first.finish_reason === 'string' ? first.finish_reason : undefined,
      );
      if (finishReason) lastFinishReason = finishReason;

      const parts: GeminiPart[] = [];
      const reasoning = extractReasoningField(delta);
      if (reasoning) {
        hasExplicitReasoning = true;
        parts.push({ thought: true, text: reasoning });
      }
      if (typeof delta.content === 'string' && delta.content) {
        if (hasExplicitReasoning) {
          parts.push({ text: delta.content });
        } else {
          parts.push(...thinkParser.push(delta.content));
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        const tcList = delta.tool_calls as Array<Record<string, unknown>>;
        for (let arrPos = 0; arrPos < tcList.length; arrPos++) {
          const tc = tcList[arrPos];
          if (!tc || typeof tc !== 'object') continue;
          const tcId = typeof tc.id === 'string' && tc.id.trim() ? tc.id.trim() : '';
          const hasExplicitIndex = typeof tc.index === 'number' && Number.isFinite(tc.index);
          const rawIndex: number =
            typeof tc.index === 'number' && Number.isFinite(tc.index) ? tc.index : arrPos;

          let slot: number | undefined;
          if (tcId && idToSlot.has(tcId)) {
            const matchedSlot = idToSlot.get(tcId)!;
            if (!hasExplicitIndex || toolBuffers[matchedSlot]!.sortIndex === rawIndex) {
              slot = matchedSlot;
            } else {
              // Gateway reused the same `id` across distinct `index` entries; allocate a new slot
              // so `flushToolCalls` deduplicates its ID instead of merging arguments.
              slot = toolBuffers.length;
              toolBuffers.push({ sortIndex: rawIndex, order: slot, id: tcId, name: '', arguments: '' });
              indexToSlot.set(rawIndex, slot);
            }
          } else if (hasExplicitIndex && indexToSlot.has(rawIndex)) {
            const existingSlot = indexToSlot.get(rawIndex)!;
            const existingBuf = toolBuffers[existingSlot];
            // Collision check: some gateways reuse `index: 0` for every parallel tool call
            // while issuing a distinct `id` per call.
            if (tcId && existingBuf.id && tcId !== existingBuf.id) {
              slot = toolBuffers.length;
              toolBuffers.push({ sortIndex: rawIndex, order: slot, id: tcId, name: '', arguments: '' });
              indexToSlot.set(rawIndex, slot);
              idToSlot.set(tcId, slot);
            } else {
              slot = existingSlot;
              if (tcId && !existingBuf.id) {
                existingBuf.id = tcId;
                idToSlot.set(tcId, slot);
              }
            }
          } else if (!hasExplicitIndex && !tcId && toolBuffers.length > 0 && tcList.length === 1) {
            slot = toolBuffers.length - 1;
          } else {
            slot = toolBuffers.length;
            toolBuffers.push({ sortIndex: rawIndex, order: slot, id: tcId, name: '', arguments: '' });
            indexToSlot.set(rawIndex, slot);
            if (tcId) idToSlot.set(tcId, slot);
          }

          const buf = toolBuffers[slot!];
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          if (typeof fn.name === 'string' && fn.name) {
            buf.name = mergeStreamedToolName(buf.name, fn.name, buf.arguments.length > 0);
          }
          if (typeof fn.arguments === 'string' && fn.arguments) {
            buf.arguments += fn.arguments;
          } else if (fn.arguments && typeof fn.arguments === 'object' && !buf.arguments) {
            buf.arguments = JSON.stringify(fn.arguments);
          }
        }
      }

      if (finishReason) {
        parts.push(...thinkParser.flush());
      }

      if (parts.length > 0 && !emittedFinishReason) {
        const hasPendingTools = toolBuffers.length > 0 && !flushedTools;
        const emitFinishHere = !hasPendingTools && Boolean(finishReason);
        const emitUsageHere = !hasPendingTools && Boolean(usageMetadata);
        if (emitFinishHere) emittedFinishReason = true;
        if (emitUsageHere) emittedUsage = true;
        out.push({
          candidates: [
            {
              content: { role: 'model', parts },
              ...(emitFinishHere ? { finishReason } : {}),
            },
          ],
          ...(emitUsageHere ? { usageMetadata } : {}),
        });
      }

      if (finishReason && !emittedFinishReason) {
        const flushed = flushToolCalls(finishReason, usageMetadata);
        if (flushed) {
          out.push(flushed);
        } else if (parts.length === 0) {
          emittedFinishReason = true;
          if (usageMetadata) emittedUsage = true;
          out.push({
            candidates: [
              {
                content: { role: 'model', parts: [] },
                finishReason,
              },
            ],
            ...(usageMetadata ? { usageMetadata } : {}),
          });
        }
      }

      return out;
    },

    finish(): Array<Record<string, unknown>> {
      if (emittedError) return [];
      const out: Array<Record<string, unknown>> = [];
      const trailingParts = thinkParser.flush();
      const hasPendingTools = toolBuffers.length > 0 && !flushedTools;
      const terminalUsage = lastUsage && !emittedUsage ? lastUsage : undefined;

      if (trailingParts.length > 0) {
        const emitFinishHere = !hasPendingTools && !emittedFinishReason;
        const emitUsageHere = emitFinishHere && Boolean(terminalUsage);
        if (emitFinishHere) emittedFinishReason = true;
        if (emitUsageHere) emittedUsage = true;
        out.push({
          candidates: [
            {
              content: { role: 'model', parts: trailingParts },
              ...(emitFinishHere ? { finishReason: lastFinishReason ?? 'STOP' } : {}),
            },
          ],
          ...(emitUsageHere ? { usageMetadata: terminalUsage } : {}),
        });
      }

      const flushed = flushToolCalls(lastFinishReason ?? 'STOP', terminalUsage);
      if (flushed) {
        out.push(flushed);
      } else if (!emittedFinishReason) {
        emittedFinishReason = true;
        if (terminalUsage) emittedUsage = true;
        out.push({
          candidates: [
            {
              content: { role: 'model', parts: [] },
              finishReason: lastFinishReason ?? 'STOP',
            },
          ],
          ...(terminalUsage ? { usageMetadata: terminalUsage } : {}),
        });
      }

      return out;
    },
  };
}

function parsePositiveInt(value: unknown, min = 1, max = 100_000_000): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const rounded = Math.round(value);
    if (rounded >= min && rounded <= max) return rounded;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    if (parsed >= min && parsed <= max) return parsed;
  }
  return undefined;
}

function parseProviderModelItem(item: Record<string, unknown>): OpenAiModelConfig | null {
  const rawId =
    typeof item.id === 'string' && item.id.trim()
      ? item.id.trim()
      : typeof item.name === 'string' && item.name.trim()
        ? item.name.trim()
        : '';
  if (!rawId) return null;

  const id = rawId.slice(0, 200);
  const inferred = inferOpenAiModelMetadata(id);

  const topProvider =
    item.top_provider && typeof item.top_provider === 'object' && !Array.isArray(item.top_provider)
      ? (item.top_provider as Record<string, unknown>)
      : undefined;
  const limits =
    (item.limits && typeof item.limits === 'object' && !Array.isArray(item.limits)
      ? (item.limits as Record<string, unknown>)
      : item.limit && typeof item.limit === 'object' && !Array.isArray(item.limit)
        ? (item.limit as Record<string, unknown>)
        : undefined);
  const meta =
    item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
      ? (item.meta as Record<string, unknown>)
      : undefined;

  const providerCtx =
    parsePositiveInt(item.context_length, 256) ??
    parsePositiveInt(item.context_window, 256) ??
    parsePositiveInt(item.max_model_len, 256) ??
    parsePositiveInt(item.max_context_length, 256) ??
    parsePositiveInt(item.input_token_limit, 256) ??
    parsePositiveInt(item.n_ctx, 256) ??
    parsePositiveInt(topProvider?.context_length, 256) ??
    parsePositiveInt(limits?.context, 256) ??
    parsePositiveInt(meta?.n_ctx_train, 256);

  const maxOutputTokens =
    parsePositiveInt(item.max_output_tokens, 1, 10_000_000) ??
    parsePositiveInt(item.max_completion_tokens, 1, 10_000_000) ??
    parsePositiveInt(item.output_token_limit, 1, 10_000_000) ??
    parsePositiveInt(topProvider?.max_completion_tokens, 1, 10_000_000) ??
    parsePositiveInt(limits?.output, 1, 10_000_000);

  const supportedParams = Array.isArray(item.supported_parameters)
    ? item.supported_parameters
        .filter((p): p is string => typeof p === 'string')
        .map((p) => p.toLowerCase())
    : [];
  const capObj =
    item.capabilities && typeof item.capabilities === 'object' && !Array.isArray(item.capabilities)
      ? (item.capabilities as Record<string, unknown>)
      : undefined;
  const archObj =
    item.architecture && typeof item.architecture === 'object' && !Array.isArray(item.architecture)
      ? (item.architecture as Record<string, unknown>)
      : undefined;

  let vision = inferred.capabilities.vision;
  if (typeof capObj?.vision === 'boolean') vision = capObj.vision;
  else if (typeof item.vision === 'boolean') vision = item.vision;
  else if (Array.isArray(archObj?.input_modalities)) {
    vision = archObj.input_modalities.some(
      (m) => typeof m === 'string' && /image|vision/i.test(m),
    );
  } else if (typeof archObj?.modality === 'string') {
    vision = /image/i.test(archObj.modality);
  }

  let reasoning = inferred.capabilities.reasoning;
  if (typeof capObj?.reasoning === 'boolean') reasoning = capObj.reasoning;
  else if (typeof capObj?.thinking === 'boolean') reasoning = capObj.thinking;
  else if (
    supportedParams.some((p) =>
      p === 'reasoning' || p === 'reasoning_effort' || p === 'include_reasoning',
    )
  ) {
    reasoning = true;
  }

  let tools = inferred.capabilities.tools;
  if (typeof capObj?.tools === 'boolean') tools = capObj.tools;
  else if (typeof capObj?.function_calling === 'boolean') tools = capObj.function_calling;
  else if (typeof capObj?.tool_use === 'boolean') tools = capObj.tool_use;
  else if (supportedParams.length > 0) {
    tools = supportedParams.includes('tools') || supportedParams.includes('tool_choice');
  }

  const displayName =
    typeof item.display_name === 'string' && item.display_name.trim() && item.display_name.trim() !== id
      ? item.display_name.trim().slice(0, 120)
      : typeof item.name === 'string' && item.name.trim() && item.name.trim() !== id
        ? item.name.trim().slice(0, 120)
        : undefined;
  const ownedBy =
    typeof item.owned_by === 'string' && item.owned_by.trim()
      ? item.owned_by.trim().slice(0, 80)
      : typeof item.provider === 'string' && item.provider.trim()
        ? item.provider.trim().slice(0, 80)
        : undefined;
  const description =
    typeof item.description === 'string' && item.description.trim()
      ? item.description.trim().slice(0, 300)
      : undefined;

  const efforts: ReasoningEffort[] = reasoning ? ['low', 'medium', 'high'] : [];

  return {
    id,
    ...(displayName ? { label: displayName } : {}),
    visible: false,
    contextWindow: providerCtx ?? inferred.contextWindow,
    contextWindowSource: providerCtx ? 'provider' : 'estimated',
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    efforts,
    defaultEffort: 'medium',
    capabilities: { reasoning, vision, tools },
    ...(ownedBy ? { ownedBy } : {}),
    ...(description ? { description } : {}),
    source: 'fetched',
  };
}

/**
 * Merges newly fetched `/models` entries into an existing managed catalog while preserving
 * user visibility choices, custom labels, and custom context window / capability overrides.
 */
export function mergeFetchedOpenAiModels(
  existing: OpenAiModelConfig[],
  fetched: OpenAiModelConfig[],
  opts?: { defaultVisibleLimit?: number },
): OpenAiModelConfig[] {
  const defaultVisibleLimit = opts?.defaultVisibleLimit ?? 12;
  const hadExisting = existing.length > 0;
  const autoShowNew = !hadExisting && fetched.length <= defaultVisibleLimit;

  const fetchedById = new Map<string, OpenAiModelConfig>();
  for (const item of fetched) {
    if (!fetchedById.has(item.id)) fetchedById.set(item.id, item);
  }

  const out: OpenAiModelConfig[] = [];
  const seen = new Set<string>();

  // 1. Preserve existing order, visibility, and user customizations
  for (const cur of existing) {
    seen.add(cur.id);
    const live = fetchedById.get(cur.id);
    if (!live) {
      out.push(cur);
      continue;
    }
    const keepCustomContext = cur.contextWindowSource === 'custom' && cur.contextWindow !== undefined;
    const contextWindow = keepCustomContext
      ? cur.contextWindow
      : live.contextWindowSource === 'provider'
        ? live.contextWindow
        : (cur.contextWindow ?? live.contextWindow);
    const contextWindowSource = keepCustomContext
      ? 'custom'
      : live.contextWindowSource === 'provider'
        ? 'provider'
        : (cur.contextWindowSource ?? live.contextWindowSource);

    out.push({
      ...live,
      ...cur,
      id: cur.id,
      visible: cur.visible,
      ...(cur.label ? { label: cur.label } : live.label ? { label: live.label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(contextWindowSource ? { contextWindowSource } : {}),
      ...(cur.maxOutputTokens !== undefined
        ? { maxOutputTokens: cur.maxOutputTokens }
        : live.maxOutputTokens !== undefined
          ? { maxOutputTokens: live.maxOutputTokens }
          : {}),
      ...(cur.ownedBy ? { ownedBy: cur.ownedBy } : live.ownedBy ? { ownedBy: live.ownedBy } : {}),
      ...(cur.description
        ? { description: cur.description }
        : live.description
          ? { description: live.description }
          : {}),
      capabilities: {
        ...(live.capabilities ?? {}),
        ...(cur.capabilities ?? {}),
      },
      efforts: cur.efforts !== undefined ? cur.efforts : live.efforts,
      defaultEffort: cur.defaultEffort ?? live.defaultEffort,
      source: cur.source ?? 'fetched',
    });
  }

  // 2. Append newly discovered models
  for (const live of fetched) {
    if (seen.has(live.id)) continue;
    seen.add(live.id);
    out.push({
      ...live,
      visible: autoShowNew,
      source: 'fetched',
    });
  }

  return out;
}

/** Fetches available models and rich metadata (context window, capabilities, owner) from `<baseUrl>/models`. */
export async function fetchOpenAiModelCatalog(input: {
  baseUrl: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<OpenAiModelConfig[]> {
  const base = normalizeOpenAiBaseUrl(input.baseUrl);
  if (!base) throw new Error('Base URL is required.');
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(input.extraHeaders ?? {}),
  };
  if (input.apiKey?.trim()) {
    headers.Authorization = `Bearer ${input.apiKey.trim()}`;
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 10_000);
  try {
    const res = await fetch(`${base}/models`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(
        `Provider returned HTTP ${res.status} from ${base}/models${text ? `: ${text.slice(0, 200)}` : ''}`,
      );
    }
    const json = (await res.json()) as {
      data?: Array<Record<string, unknown>>;
      models?: Array<Record<string, unknown>>;
    };
    const rawItems = Array.isArray(json.data)
      ? json.data
      : Array.isArray(json.models)
        ? json.models
        : [];
    const byId = new Map<string, OpenAiModelConfig>();
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const parsed = parseProviderModelItem(raw);
      if (parsed && !byId.has(parsed.id)) {
        byId.set(parsed.id, parsed);
      }
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** Fetches available model IDs from `<baseUrl>/models`. */
export async function fetchOpenAiModels(input: {
  baseUrl: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<string[]> {
  const catalog = await fetchOpenAiModelCatalog(input);
  return catalog.map((m) => m.id);
}

// ---------------------------------------------------------------------------
// Localhost HTTP bridge server (`127.0.0.1:0`)
// ---------------------------------------------------------------------------

const MAX_BRIDGE_REQUEST_BYTES = 128 * 1024 * 1024;
const MAX_SSE_BUFFER_CHARS = 16 * 1024 * 1024;
const MAX_COMPAT_CACHE_ENTRIES = 64;

interface UpstreamCompatFlags {
  includeUsage: boolean;
  sendEffort: boolean;
  effort?: ReasoningEffort;
  omitTemperature: boolean;
  omitTopP: boolean;
  includeReasoningContent: boolean;
}

interface LearnedUpstreamCompat {
  rejectsStreamOpts?: boolean;
  rejectsEffort?: boolean;
  downgradeHighEffort?: boolean;
  rejectsTemp?: boolean;
  rejectsTopP?: boolean;
  rejectsReasoningContent?: boolean;
}

function readRequestBody(req: IncomingMessage, maxBytes = MAX_BRIDGE_REQUEST_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      reject(err);
    };
    req.on('data', (c) => {
      if (settled) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.destroy();
        fail(new Error(`Bridge request body exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      const body = chunks.length === 1 ? chunks[0]!.toString('utf8') : Buffer.concat(chunks).toString('utf8');
      chunks.length = 0;
      resolve(body);
    });
    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

function sendGeminiError(res: ServerResponse, status: number, message: string): void {
  if (res.writableEnded) return;
  const statusName = geminiErrorStatusName(status);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { code: status, message, status: statusName } }));
}

/**
 * Estimates token count for Gemini `countTokens` without inflating base64 `inlineData`
 * attachments (e.g. screenshots) by ~250k+ tokens.
 */
export function estimateGeminiRequestTokens(rawBody: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody || '{}');
  } catch {
    return Math.max(1, Math.ceil(Buffer.byteLength(rawBody, 'utf8') / 4));
  }

  let textBytes = 0;
  let mediaTokens = 0;

  const walk = (node: unknown, depth = 0): void => {
    if (depth > 40 || node === null || node === undefined) return;
    if (typeof node === 'string') {
      textBytes += Buffer.byteLength(node, 'utf8');
      return;
    }
    if (typeof node === 'number' || typeof node === 'boolean') {
      textBytes += 4;
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node === 'object') {
      const obj = node as Record<string, unknown>;
      // Handle Gemini inlineData attachments cleanly as realistic media token estimates
      const inlineData = obj.inlineData;
      if (inlineData && typeof inlineData === 'object' && !Array.isArray(inlineData)) {
        const inlineObj = inlineData as Record<string, unknown>;
        if (typeof inlineObj.data === 'string' && inlineObj.data.length > 0) {
          const mime = typeof inlineObj.mimeType === 'string' ? inlineObj.mimeType.toLowerCase() : '';
          if (!mime || mime.startsWith('image/')) {
            mediaTokens += 1024;
          } else {
            const decodedKb = Math.ceil((inlineObj.data.length * 3) / 4 / 1024);
            mediaTokens += Math.min(4096, Math.max(256, decodedKb));
          }
        }
      }
      for (const [key, val] of Object.entries(obj)) {
        if (key === 'inlineData' || key === 'thoughtSignature') continue;
        textBytes += key.length + 2;
        walk(val, depth + 1);
      }
    }
  };

  walk(parsed);
  return Math.max(1, Math.ceil(textBytes / 4) + mediaTokens);
}

function extractUpstreamErrorMessage(rawBody: string, status: number): string {
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: { message?: string } | string;
      message?: string;
    };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') {
      return parsed.error.message.trim();
    }
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Plain text error body
  }
  const clean = rawBody.trim().slice(0, 400);
  return clean || `Upstream OpenAI-compatible provider returned HTTP ${status}`;
}

function usageMetadataToTokenUsage(meta: unknown): TokenUsage | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const u = meta as Record<string, unknown>;
  const promptTokens = typeof u.promptTokenCount === 'number' && Number.isFinite(u.promptTokenCount) ? Math.max(0, Math.round(u.promptTokenCount)) : 0;
  const cacheReadTokens = typeof u.cachedContentTokenCount === 'number' && Number.isFinite(u.cachedContentTokenCount) ? Math.max(0, Math.round(u.cachedContentTokenCount)) : 0;
  const inputTokens = Math.max(0, promptTokens - cacheReadTokens);
  const outputTokens = typeof u.candidatesTokenCount === 'number' && Number.isFinite(u.candidatesTokenCount) ? Math.max(0, Math.round(u.candidatesTokenCount)) : 0;
  const thinkingTokens = typeof u.thoughtsTokenCount === 'number' && Number.isFinite(u.thoughtsTokenCount) ? Math.max(0, Math.round(u.thoughtsTokenCount)) : 0;
  const rawTotal = typeof u.totalTokenCount === 'number' && Number.isFinite(u.totalTokenCount) ? Math.max(0, Math.round(u.totalTokenCount)) : 0;
  const totalTokens = rawTotal > 0 ? rawTotal : promptTokens + outputTokens + thinkingTokens;
  if (totalTokens <= 0 && inputTokens <= 0 && outputTokens <= 0 && thinkingTokens <= 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    totalTokens,
  };
}

export interface OpenAiSessionUsageMeta {
  isAuxCall: boolean;
  model: string;
}

export interface EmergencyTrimResult {
  request: OpenAiChatRequest;
  trimmed: boolean;
  originalEstimatedTokens: number;
  trimmedEstimatedTokens: number;
  droppedGroups: number;
  prunedToolOutputs: number;
}

function estimateOpenAiMessageTokens(msg: OpenAiMessage): number {
  let chars = 0;
  let imageTokens = 0;
  if (typeof msg.content === 'string') {
    chars += msg.content.length;
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part.type === 'text') {
        chars += part.text.length;
      } else if (part.type === 'image_url') {
        imageTokens += 1_600;
      }
    }
  }
  if (msg.reasoning_content) chars += msg.reasoning_content.length;
  if (msg.tool_calls) {
    for (const tc of msg.tool_calls) {
      chars += (tc.function.name?.length ?? 0) + (tc.function.arguments?.length ?? 0) + 24;
    }
  }
  return Math.ceil(chars / 4) + imageTokens + 8;
}

function estimateOpenAiRequestTokens(req: OpenAiChatRequest): number {
  let total = 0;
  if (req.tools && req.tools.length > 0) {
    total += Math.ceil(JSON.stringify(req.tools).length / 4);
  }
  for (const m of req.messages) {
    total += estimateOpenAiMessageTokens(m);
  }
  return total;
}

function truncateMiddleText(text: string, headChars: number, tailChars: number, label: string): string {
  if (text.length <= headChars + tailChars + 80) return text;
  const omitted = text.length - headChars - tailChars;
  return `${text.slice(0, headChars)}\n\n… [${label}: omitted ${omitted.toLocaleString('en-US')} chars] …\n\n${text.slice(text.length - tailChars)}`;
}

function cloneOpenAiMessage(msg: OpenAiMessage): OpenAiMessage {
  return {
    ...msg,
    ...(Array.isArray(msg.content) ? { content: msg.content.map((p) => ({ ...p })) } : {}),
    ...(msg.tool_calls
      ? { tool_calls: msg.tool_calls.map((tc) => ({ ...tc, function: { ...tc.function } })) }
      : {}),
  };
}

/**
 * Structure-preserving emergency trimmer used ONLY for Tier-2 overflow compaction recovery.
 * Never alters normal user turns; guarantees assistant(tool_calls) <-> tool message pairs stay intact.
 */
export function trimOpenAiRequestForEmergencyCompact(
  req: OpenAiChatRequest,
  targetInputTokens: number,
): EmergencyTrimResult {
  const safeTarget = Math.max(2_048, Math.round(targetInputTokens));
  const toolsTokens =
    req.tools && req.tools.length > 0 ? Math.ceil(JSON.stringify(req.tools).length / 4) : 0;
  let originalMessageTokens = 0;
  for (const m of req.messages) {
    originalMessageTokens += estimateOpenAiMessageTokens(m);
  }
  const originalEstimatedTokens = toolsTokens + originalMessageTokens;
  if (originalEstimatedTokens <= safeTarget) {
    return {
      request: req,
      trimmed: false,
      originalEstimatedTokens,
      trimmedEstimatedTokens: originalEstimatedTokens,
      droppedGroups: 0,
      prunedToolOutputs: 0,
    };
  }

  let messages = req.messages.map(cloneOpenAiMessage);
  let msgTokens = messages.map(estimateOpenAiMessageTokens);
  let currentTokens = originalEstimatedTokens;
  let prunedToolOutputs = 0;
  let droppedGroups = 0;

  const updateMsgTokens = (idx: number): void => {
    const next = estimateOpenAiMessageTokens(messages[idx]!);
    currentTokens += next - msgTokens[idx]!;
    msgTokens[idx] = next;
  };

  // Pass 1a: Drop historical reasoning_content (summarization does not need raw chain-of-thought).
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.reasoning_content) {
      delete m.reasoning_content;
      updateMsgTokens(i);
    }
  }

  // Pass 1b: Prune older tool outputs (oldest first, keeping the 4 most recent tool results intact).
  if (currentTokens > safeTarget) {
    const toolIndices: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      if (messages[i]!.role === 'tool') toolIndices.push(i);
    }
    const prunableCount = Math.max(0, toolIndices.length - 4);
    for (let k = 0; k < prunableCount; k += 1) {
      const idx = toolIndices[k]!;
      const m = messages[idx]!;
      if (typeof m.content === 'string' && m.content.length > 1_200) {
        m.content = truncateMiddleText(m.content, 500, 500, 'Tool output trimmed for emergency compaction');
        prunedToolOutputs += 1;
        updateMsgTokens(idx);
        if (currentTokens <= safeTarget) break;
      }
    }
  }

  // Pass 2: Replace old inline images & truncate oversized middle user/assistant prose (preserve system + final message).
  if (currentTokens > safeTarget) {
    const firstNonSystem = messages.findIndex((m) => m.role !== 'system');
    const lastIdx = messages.length - 1;
    for (let i = Math.max(0, firstNonSystem + 1); i < lastIdx; i += 1) {
      const m = messages[i]!;
      if (m.role === 'tool') continue;
      let changed = false;
      if (Array.isArray(m.content)) {
        m.content = m.content.map((part) => {
          if (part.type === 'image_url') {
            changed = true;
            return { type: 'text' as const, text: '[Image omitted during emergency compaction]' };
          }
          if (part.type === 'text' && part.text.length > 2_400) {
            changed = true;
            return {
              type: 'text' as const,
              text: truncateMiddleText(part.text, 1_000, 800, 'Message trimmed for emergency compaction'),
            };
          }
          return part;
        });
      } else if (typeof m.content === 'string' && m.content.length > 2_400) {
        m.content = truncateMiddleText(m.content, 1_000, 800, 'Message trimmed for emergency compaction');
        changed = true;
      }
      if (changed) {
        updateMsgTokens(i);
        if (currentTokens <= safeTarget) break;
      }
    }
  }

  // Pass 3: Partition non-system messages into atomic groups (assistant(tool_calls) + its tool responses)
  // and drop oldest middle groups while preserving leading system messages, initial goal, and final /compact turn.
  if (currentTokens > safeTarget) {
    const leadingSystem: OpenAiMessage[] = [];
    let leadingSystemTokens = 0;
    let cursor = 0;
    while (cursor < messages.length && messages[cursor]!.role === 'system') {
      leadingSystem.push(messages[cursor]!);
      leadingSystemTokens += msgTokens[cursor]!;
      cursor += 1;
    }

    const groups: OpenAiMessage[][] = [];
    const groupTokenSums: number[] = [];
    while (cursor < messages.length) {
      const m = messages[cursor]!;
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        const group: OpenAiMessage[] = [m];
        let gTokens = msgTokens[cursor]!;
        cursor += 1;
        while (cursor < messages.length && messages[cursor]!.role === 'tool') {
          group.push(messages[cursor]!);
          gTokens += msgTokens[cursor]!;
          cursor += 1;
        }
        groups.push(group);
        groupTokenSums.push(gTokens);
      } else {
        groups.push([m]);
        groupTokenSums.push(msgTokens[cursor]!);
        cursor += 1;
      }
    }

    // Keep group 0 (initial goal) when >= 3 groups exist, and always keep the final group (/compact).
    const keepHead = groups.length >= 3 ? 1 : 0;
    let dropStart = keepHead;
    let dropEnd = keepHead;
    const maxDroppableEnd = Math.max(keepHead, groups.length - 1);
    const placeholderTokens = 32;
    let droppedTokenSum = 0;

    while (
      dropEnd < maxDroppableEnd &&
      currentTokens - droppedTokenSum + (dropEnd > dropStart ? placeholderTokens : 0) > safeTarget
    ) {
      droppedTokenSum += groupTokenSums[dropEnd]!;
      dropEnd += 1;
      droppedGroups += 1;
    }

    // If still over budget and even group 0 was huge, allow dropping group 0 too (still keeping final group).
    if (
      currentTokens - droppedTokenSum + (dropEnd > dropStart ? placeholderTokens : 0) > safeTarget &&
      keepHead === 1 &&
      groups.length >= 2
    ) {
      dropStart = 0;
      droppedTokenSum += groupTokenSums[0]!;
      droppedGroups += 1;
    }

    if (droppedGroups > 0) {
      const kept: OpenAiMessage[] = [...leadingSystem];
      for (let g = 0; g < dropStart; g += 1) kept.push(...groups[g]!);
      if (dropEnd > dropStart) {
        kept.push({
          role: 'user',
          content: `[${dropEnd - dropStart} earlier conversation exchange(s) omitted during emergency compaction to fit model context window.]`,
        });
      }
      for (let g = dropEnd; g < groups.length; g += 1) kept.push(...groups[g]!);
      messages = kept;
      msgTokens = messages.map(estimateOpenAiMessageTokens);
      currentTokens = toolsTokens + msgTokens.reduce((acc, n) => acc + n, 0);
    } else {
      currentTokens = toolsTokens + leadingSystemTokens + groupTokenSums.reduce((acc, n) => acc + n, 0);
    }
  }

  // Final pass: if still over budget, trim even the remaining recent tool outputs.
  if (currentTokens > safeTarget) {
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 900) {
        m.content = truncateMiddleText(m.content, 400, 400, 'Recent tool output trimmed for emergency compaction');
        prunedToolOutputs += 1;
        updateMsgTokens(i);
        if (currentTokens <= safeTarget) break;
      }
    }
  }

  const trimmedRequest: OpenAiChatRequest = { ...req, messages };
  return {
    request: trimmedRequest,
    trimmed: true,
    originalEstimatedTokens,
    trimmedEstimatedTokens: currentTokens,
    droppedGroups,
    prunedToolOutputs,
  };
}

export interface OpenAiGeminiBridgeOptions {
  /** Optional custom web search runner (defaults to `executeWebSearch`; injectable for tests). */
  runWebSearch?: (query: string, opts: WebSearchRunOptions) => Promise<WebSearchResponse>;
  /** Optional live per-step token usage callback keyed by bridge session slot ID. */
  onSessionUsage?: (sessionId: string, usage: TokenUsage, meta: OpenAiSessionUsageMeta) => void;
  /** Called when an upstream context-overflow error discloses a model's true context window. */
  onObservedContextWindow?: (sessionId: string | undefined, model: string, contextWindow: number) => void;
}

export class OpenAiGeminiBridge {
  readonly token: string;
  private readonly server: http.Server;
  private readonly sessionTargets = new Map<string, SessionModelTarget>();
  private readonly emergencyTrimBySession = new Map<
    string,
    { targetInputTokens: number; expiresAt: number }
  >();
  private readonly upstreamCompatCache = new Map<string, LearnedUpstreamCompat>();
  private readonly runWebSearch: (query: string, opts: WebSearchRunOptions) => Promise<WebSearchResponse>;
  private readonly onSessionUsage?: (
    sessionId: string,
    usage: TokenUsage,
    meta: OpenAiSessionUsageMeta,
  ) => void;
  private readonly onObservedContextWindow?: (
    sessionId: string | undefined,
    model: string,
    contextWindow: number,
  ) => void;
  private port = 0;
  private started = false;

  constructor(
    private readonly getConfig: () => OpenAiProviderConfig,
    options?: OpenAiGeminiBridgeOptions,
  ) {
    this.token = randomBytes(32).toString('hex');
    this.runWebSearch = options?.runWebSearch ?? executeWebSearch;
    this.onSessionUsage = options?.onSessionUsage;
    this.onObservedContextWindow = options?.onObservedContextWindow;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    this.started = true;
  }

  async close(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    this.sessionTargets.clear();
    this.emergencyTrimBySession.clear();
    this.upstreamCompatCache.clear();
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private getLearnedCompat(key: string): LearnedUpstreamCompat | undefined {
    const hit = this.upstreamCompatCache.get(key);
    if (!hit) return undefined;
    this.upstreamCompatCache.delete(key);
    this.upstreamCompatCache.set(key, hit);
    return hit;
  }

  private setLearnedCompat(key: string, patch: Partial<LearnedUpstreamCompat>): void {
    const next: LearnedUpstreamCompat = { ...(this.upstreamCompatCache.get(key) ?? {}), ...patch };
    this.upstreamCompatCache.delete(key);
    this.upstreamCompatCache.set(key, next);
    if (this.upstreamCompatCache.size > MAX_COMPAT_CACHE_ENTRIES) {
      const oldest = this.upstreamCompatCache.keys().next().value;
      if (oldest !== undefined) this.upstreamCompatCache.delete(oldest);
    }
  }

  /**
   * Builds and dispatches the upstream OpenAI request (including 400 compat retries) in a
   * separate stack frame so `geminiReq` and `openAiReq` (including multi-MB base64 images &
   * long histories) become immediately eligible for GC as soon as upstream response headers arrive.
   */
  private async dispatchUpstreamWithRetries(input: {
    geminiReq: GeminiGenerateContentRequest;
    res: ServerResponse;
    sessionId: string | undefined;
    upstreamBase: string;
    upstreamUrl: string;
    headers: Record<string, string>;
    config: OpenAiProviderConfig;
    model: string;
    modelLabel?: string;
    providerName: string;
    isStream: boolean;
    effort?: ReasoningEffort;
    maxTokens?: number;
    isAuxCall: boolean;
    emergencyTargetTokens?: number;
    signal: AbortSignal;
  }): Promise<Response | null> {
    const compatKey = `${input.upstreamBase}\0${input.model}`;
    const learned = this.getLearnedCompat(compatKey);
    let initialEffort = input.effort;
    if (learned?.downgradeHighEffort && (initialEffort === 'xhigh' || initialEffort === 'max')) {
      initialEffort = 'high';
    }
    const flags: UpstreamCompatFlags = {
      includeUsage: !learned?.rejectsStreamOpts,
      sendEffort: Boolean(input.config.sendReasoningEffort) && !learned?.rejectsEffort,
      effort: initialEffort,
      omitTemperature: Boolean(learned?.rejectsTemp),
      omitTopP: Boolean(learned?.rejectsTopP),
      includeReasoningContent: !learned?.rejectsReasoningContent,
    };

    let openAiReq = convertGeminiRequestToOpenAi(input.geminiReq, {
      model: input.model,
      modelLabel: input.modelLabel,
      providerName: input.providerName,
      stream: input.isStream,
      effort: flags.effort,
      maxTokens: input.maxTokens,
      sendReasoningEffort: flags.sendEffort,
      includeUsage: flags.includeUsage,
      includeReasoningContent: flags.includeReasoningContent,
      omitTemperature: flags.omitTemperature,
      omitTopP: flags.omitTopP,
      ...(input.isAuxCall ? {} : { systemPrompt: input.config.systemPrompt }),
      ...(input.emergencyTargetTokens !== undefined ? { coalesceUserMessages: false } : {}),
    });
    if (input.emergencyTargetTokens !== undefined) {
      openAiReq = trimOpenAiRequestForEmergencyCompact(openAiReq, input.emergencyTargetTokens).request;
      openAiReq = {
        ...openAiReq,
        messages: coalesceConsecutiveUserMessages(openAiReq.messages),
      };
    }

    const sendCurrent = (): Promise<Response> =>
      fetch(input.upstreamUrl, {
        method: 'POST',
        headers: input.headers,
        body: JSON.stringify(openAiReq),
        signal: input.signal,
      });

    let upstreamRes = await sendCurrent();

    // Graceful compatibility retries if upstream rejects optional parameters such as
    // `stream_options`, `reasoning_effort`, `temperature`, `top_p`, or `reasoning_content`.
    // Mutate `openAiReq` in-place instead of re-converting the full Gemini payload.
    for (let attempt = 0; attempt < 5 && upstreamRes.status === 400; attempt++) {
      const errText = await upstreamRes.text().catch(() => '');
      const rejectsStreamOpts = flags.includeUsage && /stream_options/i.test(errText);
      const rejectsEffort = flags.sendEffort && /reasoning_effort/i.test(errText);
      const rejectsTemp =
        !flags.omitTemperature &&
        openAiReq.temperature !== undefined &&
        /\btemperature\b/i.test(errText);
      const rejectsTopP =
        !flags.omitTopP &&
        openAiReq.top_p !== undefined &&
        /\btop_p\b/i.test(errText);
      const rejectsReasoningContent =
        flags.includeReasoningContent &&
        openAiReq.messages.some((m) => Boolean(m.reasoning_content)) &&
        /\breasoning_content\b/i.test(errText);

      if (
        !rejectsStreamOpts &&
        !rejectsEffort &&
        !rejectsTemp &&
        !rejectsTopP &&
        !rejectsReasoningContent
      ) {
        const msg = extractUpstreamErrorMessage(errText, 400);
        const overflow = classifyContextOverflowError(msg, 400);
        if (overflow.isOverflow && overflow.observedContextWindow) {
          this.onObservedContextWindow?.(input.sessionId, input.model, overflow.observedContextWindow);
        }
        sendGeminiError(input.res, 400, msg);
        return null;
      }

      const learnedPatch: Partial<LearnedUpstreamCompat> = {};
      if (rejectsStreamOpts) {
        flags.includeUsage = false;
        delete openAiReq.stream_options;
        learnedPatch.rejectsStreamOpts = true;
      }
      if (rejectsEffort) {
        if (flags.effort === 'xhigh' || flags.effort === 'max') {
          flags.effort = 'high';
          openAiReq.reasoning_effort = 'high';
          learnedPatch.downgradeHighEffort = true;
        } else {
          flags.sendEffort = false;
          delete openAiReq.reasoning_effort;
          learnedPatch.rejectsEffort = true;
        }
      }
      if (rejectsTemp) {
        flags.omitTemperature = true;
        delete openAiReq.temperature;
        learnedPatch.rejectsTemp = true;
      }
      if (rejectsTopP) {
        flags.omitTopP = true;
        delete openAiReq.top_p;
        learnedPatch.rejectsTopP = true;
      }
      if (rejectsReasoningContent) {
        flags.includeReasoningContent = false;
        for (const m of openAiReq.messages) {
          if (m.reasoning_content !== undefined) delete m.reasoning_content;
        }
        learnedPatch.rejectsReasoningContent = true;
      }
      this.setLearnedCompat(compatKey, learnedPatch);

      upstreamRes = await sendCurrent();
    }

    return upstreamRes;
  }

  getBaseUrl(sessionId?: string): string {
    const root = `http://127.0.0.1:${this.port}`;
    return sessionId ? `${root}/s/${encodeURIComponent(sessionId)}` : root;
  }

  setSessionTarget(sessionId: string, target: SessionModelTarget): void {
    this.sessionTargets.set(sessionId, target);
  }

  clearSessionTarget(sessionId: string): void {
    this.sessionTargets.delete(sessionId);
    this.emergencyTrimBySession.delete(sessionId);
  }

  /**
   * Arms a one-shot, structure-preserving request trim for the next non-aux upstream call
   * on `sessionId` (used exclusively by Tier-2 overflow compaction recovery).
   */
  armEmergencyCompactTrim(
    sessionId: string,
    opts: { targetInputTokens: number; ttlMs?: number },
  ): void {
    const ttlMs = Math.max(1_000, Math.min(120_000, opts.ttlMs ?? 30_000));
    this.emergencyTrimBySession.set(sessionId, {
      targetInputTokens: Math.max(2_048, Math.round(opts.targetInputTokens)),
      expiresAt: Date.now() + ttlMs,
    });
  }

  disarmEmergencyCompactTrim(sessionId: string): void {
    this.emergencyTrimBySession.delete(sessionId);
  }

  private consumeEmergencyTrim(sessionId: string | undefined): number | undefined {
    if (!sessionId) return undefined;
    const entry = this.emergencyTrimBySession.get(sessionId);
    if (!entry) return undefined;
    this.emergencyTrimBySession.delete(sessionId);
    if (Date.now() > entry.expiresAt) return undefined;
    return entry.targetInputTokens;
  }

  private verifyToken(req: IncomingMessage, url: URL): boolean {
    const headerVal = req.headers['x-goog-api-key'];
    const raw =
      typeof headerVal === 'string'
        ? headerVal
        : Array.isArray(headerVal)
          ? headerVal[0]
          : url.searchParams.get('key') ?? '';
    const a = Buffer.from(raw, 'utf8');
    const b = Buffer.from(this.token, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  private resolveTarget(
    sessionId: string | undefined,
    geminiModel: string,
    hasTools: boolean,
  ): {
    config: OpenAiProviderConfig;
    model: string;
    modelLabel?: string;
    providerName: string;
    effort?: ReasoningEffort;
    maxTokens?: number;
    isAuxCall: boolean;
  } {
    const config = this.getConfig();
    const sessionTarget = sessionId ? this.sessionTargets.get(sessionId) : undefined;
    const isAuxCall = !hasTools && /flash-lite|lite/i.test(geminiModel);
    const rawChosen =
      (isAuxCall && config.fastModel?.trim()) ||
      sessionTarget?.model?.trim() ||
      config.model.trim() ||
      config.models[0]?.trim() ||
      config.modelCatalog?.find((m) => m.visible)?.id ||
      config.modelCatalog?.[0]?.id ||
      '';
    const chosenModel = stripOpenAiModelPrefix(rawChosen);
    const catalogEntry = config.modelCatalog?.find((m) => m.id === chosenModel);
    const effectiveMaxTokens = catalogEntry?.maxOutputTokens ?? config.maxTokens;
    return {
      config,
      model: chosenModel,
      modelLabel: catalogEntry?.label,
      providerName: getOpenAiProviderDisplayName(config),
      effort: isAuxCall ? undefined : sessionTarget?.effort,
      maxTokens: effectiveMaxTokens,
      isAuxCall,
    };
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port || 80}`);

    if (!this.verifyToken(req, url)) {
      sendGeminiError(res, 401, 'Unauthorized local bridge request.');
      return;
    }

    if (req.method !== 'POST') {
      sendGeminiError(res, 405, `Method ${req.method} not allowed.`);
      return;
    }

    // Matches `/v1beta/models/<model>:<action>` or `/s/<sessionId>/v1beta/models/<model>:<action>`
    const match = url.pathname.match(
      /^(?:\/s\/([^/]+))?\/v1(?:beta)?\/models\/([^:]+):([A-Za-z]+)$/,
    );
    if (!match) {
      sendGeminiError(res, 404, `Unknown Gemini bridge route: ${url.pathname}`);
      return;
    }

    const sessionId = match[1] ? decodeURIComponent(match[1]) : undefined;
    const geminiModel = decodeURIComponent(match[2]);
    const action = match[3];

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      sendGeminiError(res, 400, `Failed to read request body: ${String(err)}`);
      return;
    }

    if (action === 'countTokens') {
      const approx = estimateGeminiRequestTokens(rawBody);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ totalTokens: approx }));
      return;
    }

    if (action !== 'streamGenerateContent' && action !== 'generateContent') {
      sendGeminiError(res, 404, `Unsupported Gemini action: ${action}`);
      return;
    }

    let geminiReq: GeminiGenerateContentRequest | undefined;
    try {
      geminiReq = JSON.parse(rawBody || '{}') as GeminiGenerateContentRequest;
      // Release raw body string immediately so it is not pinned across streaming
      rawBody = '';
    } catch {
      sendGeminiError(res, 400, 'Invalid JSON body.');
      return;
    }

    const isStream = action === 'streamGenerateContent';
    const controller = new AbortController();
    // Note: `req` is already drained & closed after `readRequestBody(req)`; listen on `res`
    // so client disconnects/cancellations actually abort the upstream fetch & SSE stream.
    const onClientClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    res.on('close', onClientClose);
    if (res.destroyed) controller.abort();

    // Intercept Gemini Google Search grounding calls (sent by `agy`'s built-in `search_web` tool)
    // and execute live web search directly instead of forwarding an ungrounded chat completion to
    // the upstream OpenAI-compatible model (unless explicitly configured as `'passthrough'`).
    if (isGeminiWebSearchRequest(geminiReq)) {
      const cfg = this.getConfig();
      if (cfg.webSearch?.provider !== 'passthrough') {
        const query = extractGeminiSearchQuery(geminiReq);
        geminiReq = undefined;
        try {
          const searchResult = await this.runWebSearch(query, {
            config: cfg.webSearch,
            signal: controller.signal,
          });
          if (controller.signal.aborted || res.writableEnded) return;
          const geminiResp = buildGeminiWebSearchResponse(query, searchResult);
          if (isStream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
            });
            res.write(`data: ${JSON.stringify(geminiResp)}\n\n`);
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(geminiResp));
          }
          return;
        } catch (err) {
          if (controller.signal.aborted) {
            if (!res.writableEnded) res.end();
            return;
          }
          const geminiResp = buildGeminiWebSearchResponse(query, {
            query,
            providerUsed: cfg.webSearch?.provider ?? 'auto',
            results: [],
            errors: [err instanceof Error ? err.message : String(err)],
          });
          if (isStream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
            });
            res.write(`data: ${JSON.stringify(geminiResp)}\n\n`);
            res.end();
          } else {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(geminiResp));
          }
          return;
        }
      }
    }

    const hasTools = Boolean(
      geminiReq.tools?.some((t) => Array.isArray(t.functionDeclarations) && t.functionDeclarations.length > 0),
    );
    const nullableKeysByTool = extractToolNullableKeys(geminiReq.tools);
    const toolSchemas = extractToolSchemas(geminiReq.tools);
    const { config, model, modelLabel, providerName, effort, maxTokens, isAuxCall } =
      this.resolveTarget(sessionId, geminiModel, hasTools);

    const issue = validateOpenAiProviderConfig(config);
    if (issue || !model) {
      sendGeminiError(res, 400, issue ?? 'No OpenAI-compatible model configured.');
      return;
    }

    const upstreamBase = normalizeOpenAiBaseUrl(config.baseUrl);
    const upstreamUrl = `${upstreamBase}/chat/completions`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: isStream ? 'text/event-stream, application/json' : 'application/json',
      ...(config.extraHeaders ?? {}),
    };
    if (config.apiKey.trim()) {
      headers.Authorization = `Bearer ${config.apiKey.trim()}`;
    }

    const emergencyTargetTokens = isAuxCall ? undefined : this.consumeEmergencyTrim(sessionId);

    try {
      const reqToSend = geminiReq;
      geminiReq = undefined;
      const upstreamRes = await this.dispatchUpstreamWithRetries({
        geminiReq: reqToSend,
        res,
        sessionId,
        upstreamBase,
        upstreamUrl,
        headers,
        config,
        model,
        modelLabel,
        providerName,
        isStream,
        effort,
        maxTokens,
        isAuxCall,
        emergencyTargetTokens,
        signal: controller.signal,
      });
      if (!upstreamRes) return;

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        const msg = extractUpstreamErrorMessage(errText, upstreamRes.status);
        const overflow = classifyContextOverflowError(msg, upstreamRes.status);
        if (overflow.isOverflow && overflow.observedContextWindow) {
          this.onObservedContextWindow?.(sessionId, model, overflow.observedContextWindow);
        }
        sendGeminiError(res, upstreamRes.status, msg);
        return;
      }

      const contentType = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();

      // Non-streaming path (or upstream returned JSON despite stream=true)
      if (!isStream || contentType.includes('application/json')) {
        const json = (await upstreamRes.json()) as Record<string, unknown>;
        const inlineErr = extractInlineErrorObject(json);
        if (inlineErr) {
          const overflow = classifyContextOverflowError(inlineErr.message, inlineErr.code);
          if (overflow.isOverflow && overflow.observedContextWindow) {
            this.onObservedContextWindow?.(sessionId, model, overflow.observedContextWindow);
          }
          sendGeminiError(res, inlineErr.code, inlineErr.message);
          return;
        }
        const geminiResp = convertOpenAiResponseToGemini(json, {
          nullableKeysByTool,
          toolSchemas,
        });
        if (sessionId && this.onSessionUsage) {
          const stepUsage = usageMetadataToTokenUsage(geminiResp.usageMetadata);
          if (stepUsage) this.onSessionUsage(sessionId, stepUsage, { isAuxCall, model });
        }
        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
          });
          res.write(`data: ${JSON.stringify(geminiResp)}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(geminiResp));
        }
        return;
      }

      // Streaming SSE path (defer 200 headers until first non-error chunk so immediate
      // HTTP-200 SSE error payloads can still be surfaced as real HTTP error responses).
      let sseHeadersSent = false;
      const ensureSseHeaders = () => {
        if (sseHeadersSent || res.writableEnded) return;
        sseHeadersSent = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
      };

      let latestStreamUsage: TokenUsage | undefined;
      const emitStreamUsageOnce = () => {
        if (!sessionId || !this.onSessionUsage || !latestStreamUsage) return;
        const payload = latestStreamUsage;
        latestStreamUsage = undefined;
        this.onSessionUsage(sessionId, payload, { isAuxCall, model });
      };

      let needsDrain = false;
      const waitForDrain = (): Promise<void> =>
        new Promise((resolve) => {
          if (res.writableEnded || res.destroyed || controller.signal.aborted) {
            resolve();
            return;
          }
          const done = () => {
            res.off('drain', done);
            res.off('close', done);
            res.off('error', done);
            resolve();
          };
          res.once('drain', done);
          res.once('close', done);
          res.once('error', done);
        });

      const writeGeminiChunks = (chunks: Array<Record<string, unknown>>): boolean => {
        for (const chunk of chunks) {
          const parsedUsage = usageMetadataToTokenUsage(chunk.usageMetadata);
          if (parsedUsage) latestStreamUsage = parsedUsage;
          if (chunk.error && typeof chunk.error === 'object') {
            const errObj = chunk.error as { code?: number; message?: string };
            if (!sseHeadersSent) {
              sendGeminiError(
                res,
                typeof errObj.code === 'number' ? errObj.code : 502,
                errObj.message || 'Upstream OpenAI-compatible stream returned an error.',
              );
            } else if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify(chunk)}\n\n`);
              res.end();
            }
            return true;
          }
          if (!res.writableEnded) {
            ensureSseHeaders();
            if (!res.write(`data: ${JSON.stringify(chunk)}\n\n`)) {
              needsDrain = true;
            }
          }
        }
        return false;
      };

      const translator = createOpenAiStreamTranslator({ nullableKeysByTool, toolSchemas });
      const reader = upstreamRes.body?.getReader();
      if (!reader) {
        ensureSseHeaders();
        res.end();
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let readerFinished = false;

      try {
        while (true) {
          if (controller.signal.aborted || res.writableEnded) break;
          if (needsDrain) {
            needsDrain = false;
            await waitForDrain();
            if (controller.signal.aborted || res.writableEnded) break;
          }
          const { done, value } = await reader.read();
          if (done) {
            readerFinished = true;
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          if (buffer.length > MAX_SSE_BUFFER_CHARS) {
            throw new Error('Upstream SSE line exceeded maximum buffer size');
          }
          let lineStart = 0;
          let newlineIdx: number;
          while ((newlineIdx = buffer.indexOf('\n', lineStart)) !== -1) {
            const end = newlineIdx > lineStart && buffer.charCodeAt(newlineIdx - 1) === 13 ? newlineIdx - 1 : newlineIdx;
            const line = buffer.slice(lineStart, end);
            lineStart = newlineIdx + 1;
            if (!line.startsWith('data:')) continue;
            const dataStr = line.slice(5).trim();
            const geminiChunks = translator.pushEvent(dataStr);
            if (writeGeminiChunks(geminiChunks)) {
              return;
            }
          }
          if (lineStart > 0) {
            buffer = lineStart >= buffer.length ? '' : buffer.slice(lineStart);
          }
        }
      } finally {
        if (!readerFinished) {
          await reader.cancel().catch(() => {});
        }
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
      }

      if (controller.signal.aborted || res.writableEnded) {
        return;
      }

      if (buffer.trim().startsWith('data:')) {
        const dataStr = buffer.trim().slice(5).trim();
        if (writeGeminiChunks(translator.pushEvent(dataStr))) {
          return;
        }
      }

      if (writeGeminiChunks(translator.finish())) {
        emitStreamUsageOnce();
        return;
      }
      emitStreamUsageOnce();

      if (!res.writableEnded) {
        ensureSseHeaders();
        res.end();
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (!res.writableEnded) res.end();
        return;
      }
      sendGeminiError(
        res,
        502,
        `Could not reach OpenAI-compatible endpoint (${upstreamUrl}): ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      res.off('close', onClientClose);
    }
  }
}
