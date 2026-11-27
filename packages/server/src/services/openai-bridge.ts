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
  type ReasoningEffort,
} from '@graviton/shared';
import {
  buildGeminiWebSearchResponse,
  executeWebSearch,
  toPublicWebSearchConfig,
  type OpenAiWebSearchConfig,
  type WebSearchResponse,
  type WebSearchRunOptions,
} from './web-search.js';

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
  webSearch?: OpenAiWebSearchConfig;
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
  else if (lower.includes('gemini-4')) family = 'Gemini 4';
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

  if (lower.includes('gemini-4') || lower.includes('gemini-3') || lower.includes('gemini-2.5') || lower.includes('gemini-2') || lower.includes('gemini-1.5')) {
    contextWindow = 1_048_576;
    vision = true;
    tools = true;
    reasoning = /neon|carbon|argon|hydrogen|2\.5|gemini-3|gemini-4|thinking|pro/i.test(lower);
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
  } else if (lower.includes('glm') || lower.includes('minimax')) {
    contextWindow = 128_000;
    tools = true;
    reasoning = /z1|m1|thinking|reason/i.test(lower);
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

/** Hydrates and normalizes the managed model catalog from `modelCatalog` or legacy `model`/`models`. */
export function normalizeOpenAiModelCatalog(
  cfg?: Pick<OpenAiProviderConfig, 'model' | 'models' | 'modelCatalog'>,
): OpenAiModelConfig[] {
  if (!cfg) return [];
  const existing = sanitizeOpenAiModelCatalog(cfg.modelCatalog);
  if (existing.length > 0) {
    return existing.map((entry) => {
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
    webSearch: toPublicWebSearchConfig(cfg.webSearch),
  };
}

/** Validates and normalizes an OpenAI-compatible base URL (e.g. `https://api.openai.com/v1`). */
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
    return 'Enter an OpenAI-compatible Base URL in Settings → Connection.';
  }
  try {
    normalizeOpenAiBaseUrl(cfg.baseUrl);
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid Base URL.';
  }
  const catalog = normalizeOpenAiModelCatalog(cfg);
  if (!cfg.model.trim() && cfg.models.length === 0 && catalog.length === 0) {
    return 'Enter at least one model ID in Settings → Connection.';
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

function schemaAllowsNull(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
  const obj = schema as Record<string, unknown>;
  if (obj.nullable === true) return true;
  if (typeof obj.type === 'string' && obj.type.toLowerCase() === 'null') return true;
  if (Array.isArray(obj.type) && obj.type.some((t) => typeof t === 'string' && t.toLowerCase() === 'null')) {
    return true;
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(obj[key]) && (obj[key] as unknown[]).some((item) => schemaAllowsNull(item))) {
      return true;
    }
  }
  return false;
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
          if (schemaAllowsNull(propSchema)) nullableKeys.add(k);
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
  tool_choice?: 'auto' | 'none' | 'required';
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

export function convertGeminiRequestToOpenAi(
  body: GeminiGenerateContentRequest,
  opts: {
    model: string;
    stream: boolean;
    effort?: ReasoningEffort;
    maxTokens?: number;
    sendReasoningEffort?: boolean;
    includeUsage?: boolean;
  },
): OpenAiChatRequest {
  const messages: OpenAiMessage[] = [];

  // 1. System instruction
  if (body.systemInstruction) {
    if (typeof body.systemInstruction === 'string' && body.systemInstruction.trim()) {
      messages.push({ role: 'system', content: body.systemInstruction });
    } else if (typeof body.systemInstruction === 'object' && Array.isArray(body.systemInstruction.parts)) {
      const sysText = body.systemInstruction.parts
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n\n');
      if (sysText.trim()) {
        messages.push({ role: 'system', content: sysText });
      }
    }
  }

  // 2. Conversation contents
  // Track pending tool call IDs by function name for providers/turns that omit IDs.
  let syntheticCallCounter = 1;
  const pendingIdsByName = new Map<string, string[]>();

  for (const content of body.contents ?? []) {
    if (!content || !Array.isArray(content.parts) || content.parts.length === 0) continue;
    const role = (content.role ?? 'user').toLowerCase();

    // IMPORTANT: `agy acp` can emit `functionResponse` parts inside a content item whose `role` is
    // `"model"` (not `"user"` or `"function"`). Always inspect `part.functionResponse` regardless of role!
    const functionResponses = content.parts.filter((p) => Boolean(p?.functionResponse));
    if (functionResponses.length > 0) {
      const extraUserImages: Array<{ type: 'image_url'; image_url: { url: string } }> = [];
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
              extraUserImages.push({
                type: 'image_url',
                image_url: { url: `data:${sub.inlineData.mimeType};base64,${sub.inlineData.data}` },
              });
            }
          }
        }
      }
      if (extraUserImages.length > 0) {
        messages.push({
          role: 'user',
          content: [{ type: 'text', text: '[Tool returned image attachment]' }, ...extraUserImages],
        });
      }
      // If there are also non-functionResponse parts in the same turn, keep processing them below.
      const remaining = content.parts.filter((p) => !p?.functionResponse);
      if (remaining.length === 0) continue;
    }

    const nonFrParts = content.parts.filter((p) => !p?.functionResponse);

    if (role === 'model' || role === 'assistant') {
      const textChunks: string[] = [];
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
        } else if (typeof part.text === 'string' && !part.thought) {
          textChunks.push(part.text);
        }
      }
      const joined = textChunks.join('');
      if (toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: joined || null,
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
        userBlocks.push({ type: 'text', text: part.text });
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

  const req: OpenAiChatRequest = {
    model: opts.model,
    messages,
    stream: opts.stream,
  };

  if (opts.stream && opts.includeUsage !== false) {
    req.stream_options = { include_usage: true };
  }

  const tools = convertGeminiToolsToOpenAi(body.tools);
  if (tools.length > 0) {
    req.tools = tools;
    const rawMode = body.toolConfig?.functionCallingConfig?.mode?.toUpperCase();
    if (rawMode === 'NONE') req.tool_choice = 'none';
    else if (rawMode === 'ANY') req.tool_choice = 'required';
    else req.tool_choice = 'auto';
  }

  const gc = body.generationConfig;
  if (gc) {
    if (typeof gc.temperature === 'number' && Number.isFinite(gc.temperature)) {
      req.temperature = gc.temperature;
    }
    if (typeof gc.topP === 'number' && Number.isFinite(gc.topP)) {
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

function sanitizeToolCallArgs(
  args: Record<string, unknown>,
  nullableKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    // Many OpenAI-compatible models emit `null` for omitted optional parameters (e.g. `domain: null`
    // on `search_web`), which agy's strict JSON Schema validator rejects when the field is non-nullable.
    if (value === null && !nullableKeys?.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function safeParseToolArgs(
  raw: string,
  nullableKeys?: ReadonlySet<string>,
): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return sanitizeToolCallArgs(parsed as Record<string, unknown>, nullableKeys);
    }
    return { value: parsed };
  } catch {
    return { _raw: trimmed };
  }
}

export interface OpenAiResponseTranslateOptions {
  nullableKeysByTool?: Map<string, Set<string>>;
}

/** Converts a non-streaming OpenAI Chat Completions JSON response into a Gemini response object. */
export function convertOpenAiResponseToGemini(
  data: Record<string, unknown>,
  opts?: OpenAiResponseTranslateOptions,
): Record<string, unknown> {
  const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
  const first = choices[0] ?? {};
  const msg = (first.message ?? {}) as Record<string, unknown>;
  const parts: GeminiPart[] = [];

  const reasoning =
    typeof msg.reasoning_content === 'string'
      ? msg.reasoning_content
      : typeof msg.reasoning === 'string'
        ? msg.reasoning
        : undefined;
  if (reasoning) {
    parts.push({ thought: true, text: reasoning });
  }
  if (typeof msg.content === 'string' && msg.content) {
    parts.push({ text: msg.content });
  }
  if (Array.isArray(msg.tool_calls)) {
    let idx = 1;
    for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      const name = typeof fn.name === 'string' ? fn.name : '';
      if (!name) continue;
      const id = typeof tc.id === 'string' && tc.id ? tc.id : `call_${idx++}`;
      const args = safeParseToolArgs(
        typeof fn.arguments === 'string' ? fn.arguments : '{}',
        opts?.nullableKeysByTool?.get(name),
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
 * Accumulates streamed `delta.tool_calls` fragments and flushes complete Gemini `functionCall`
 * parts cleanly when the turn finishes.
 */
export function createOpenAiStreamTranslator(opts?: OpenAiResponseTranslateOptions) {
  const toolBuffers = new Map<number, { id: string; name: string; arguments: string }>();
  let flushedTools = false;
  let lastFinishReason: string | undefined;
  let lastUsage: Record<string, number> | undefined;
  let fallbackCallIdx = 1;

  const flushToolCalls = (finishReason?: string, usageMetadata?: Record<string, number>) => {
    if (flushedTools) return null;
    const entries = [...toolBuffers.entries()].sort((a, b) => a[0] - b[0]);
    if (entries.length === 0) return null;
    flushedTools = true;
    const parts: GeminiPart[] = entries
      .map(([, buf]): GeminiPart | null => {
        if (!buf.name) return null;
        return {
          functionCall: {
            id: buf.id || `call_${fallbackCallIdx++}`,
            name: buf.name,
            args: safeParseToolArgs(buf.arguments, opts?.nullableKeysByTool?.get(buf.name)),
          },
        };
      })
      .filter((p): p is GeminiPart => p !== null);
    if (parts.length === 0) return null;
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

      const out: Array<Record<string, unknown>> = [];
      const usageMetadata = mapOpenAiUsage(chunk.usage as OpenAiUsage | undefined);
      if (usageMetadata) lastUsage = usageMetadata;

      const choices = Array.isArray(chunk.choices)
        ? (chunk.choices as Array<Record<string, unknown>>)
        : [];
      const first = choices[0];

      if (!first) {
        // Usage-only trailing chunk (OpenAI `stream_options.include_usage`)
        if (usageMetadata) {
          out.push({
            candidates: [{ content: { role: 'model', parts: [] } }],
            usageMetadata,
          });
        }
        return out;
      }

      const delta = (first.delta ?? {}) as Record<string, unknown>;
      const finishReason = mapFinishReason(
        typeof first.finish_reason === 'string' ? first.finish_reason : undefined,
      );
      if (finishReason) lastFinishReason = finishReason;

      const parts: GeminiPart[] = [];
      const reasoning =
        typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string'
            ? delta.reasoning
            : undefined;
      if (reasoning) {
        parts.push({ thought: true, text: reasoning });
      }
      if (typeof delta.content === 'string' && delta.content) {
        parts.push({ text: delta.content });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
          const index = typeof tc.index === 'number' ? tc.index : 0;
          let buf = toolBuffers.get(index);
          if (!buf) {
            buf = { id: '', name: '', arguments: '' };
            toolBuffers.set(index, buf);
          }
          if (typeof tc.id === 'string' && tc.id) buf.id = tc.id;
          const fn = (tc.function ?? {}) as Record<string, unknown>;
          if (typeof fn.name === 'string' && fn.name) buf.name += fn.name;
          if (typeof fn.arguments === 'string' && fn.arguments) buf.arguments += fn.arguments;
        }
      }

      if (parts.length > 0) {
        const hasPendingTools = toolBuffers.size > 0 && !flushedTools;
        out.push({
          candidates: [
            {
              content: { role: 'model', parts },
              ...(!hasPendingTools && finishReason ? { finishReason } : {}),
            },
          ],
          ...(!hasPendingTools && usageMetadata ? { usageMetadata } : {}),
        });
      }

      if (finishReason) {
        const flushed = flushToolCalls(finishReason, usageMetadata);
        if (flushed) {
          out.push(flushed);
        } else if (parts.length === 0) {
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
      const flushed = flushToolCalls(lastFinishReason ?? 'STOP', lastUsage);
      return flushed ? [flushed] : [];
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

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendGeminiError(res: ServerResponse, status: number, message: string): void {
  if (res.writableEnded) return;
  const statusName =
    status === 400
      ? 'INVALID_ARGUMENT'
      : status === 401
        ? 'UNAUTHENTICATED'
        : status === 403
          ? 'PERMISSION_DENIED'
          : status === 404
            ? 'NOT_FOUND'
            : status === 429
              ? 'RESOURCE_EXHAUSTED'
              : 'INTERNAL';
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ error: { code: status, message, status: statusName } }));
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

export interface OpenAiGeminiBridgeOptions {
  /** Optional custom web search runner (defaults to `executeWebSearch`; injectable for tests). */
  runWebSearch?: (query: string, opts: WebSearchRunOptions) => Promise<WebSearchResponse>;
}

export class OpenAiGeminiBridge {
  readonly token: string;
  private readonly server: http.Server;
  private readonly sessionTargets = new Map<string, SessionModelTarget>();
  private readonly runWebSearch: (query: string, opts: WebSearchRunOptions) => Promise<WebSearchResponse>;
  private port = 0;
  private started = false;

  constructor(
    private readonly getConfig: () => OpenAiProviderConfig,
    options?: OpenAiGeminiBridgeOptions,
  ) {
    this.token = randomBytes(32).toString('hex');
    this.runWebSearch = options?.runWebSearch ?? executeWebSearch;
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
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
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
  ): { config: OpenAiProviderConfig; model: string; effort?: ReasoningEffort; maxTokens?: number } {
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
      effort: isAuxCall ? undefined : sessionTarget?.effort,
      maxTokens: effectiveMaxTokens,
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
      const approx = Math.max(1, Math.ceil(Buffer.byteLength(rawBody, 'utf8') / 4));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ totalTokens: approx }));
      return;
    }

    if (action !== 'streamGenerateContent' && action !== 'generateContent') {
      sendGeminiError(res, 404, `Unsupported Gemini action: ${action}`);
      return;
    }

    let geminiReq: GeminiGenerateContentRequest;
    try {
      geminiReq = JSON.parse(rawBody || '{}') as GeminiGenerateContentRequest;
    } catch {
      sendGeminiError(res, 400, 'Invalid JSON body.');
      return;
    }

    const isStream = action === 'streamGenerateContent';
    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });

    // Intercept Gemini Google Search grounding calls (sent by `agy`'s built-in `search_web` tool)
    // and execute live web search directly instead of forwarding an ungrounded chat completion to
    // the upstream OpenAI-compatible model (unless explicitly configured as `'passthrough'`).
    if (isGeminiWebSearchRequest(geminiReq)) {
      const cfg = this.getConfig();
      if (cfg.webSearch?.provider !== 'passthrough') {
        const query = extractGeminiSearchQuery(geminiReq);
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
    const { config, model, effort, maxTokens } = this.resolveTarget(sessionId, geminiModel, hasTools);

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

    const callUpstream = async (
      includeUsage: boolean,
      sendEffort: boolean,
      effortOverride?: ReasoningEffort,
    ): Promise<Response> => {
      const openAiReq = convertGeminiRequestToOpenAi(geminiReq, {
        model,
        stream: isStream,
        effort: effortOverride ?? effort,
        maxTokens,
        sendReasoningEffort: sendEffort,
        includeUsage,
      });
      return fetch(upstreamUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(openAiReq),
        signal: controller.signal,
      });
    };

    try {
      let includeUsage = true;
      let sendEffort = Boolean(config.sendReasoningEffort);
      let activeEffort = effort;
      let upstreamRes = await callUpstream(includeUsage, sendEffort, activeEffort);

      // Graceful compatibility retry if upstream rejects `stream_options` or `reasoning_effort`
      // (downgrades `xhigh`/`max` to `high` before omitting `reasoning_effort` altogether).
      for (let attempt = 0; attempt < 2 && upstreamRes.status === 400; attempt++) {
        const errText = await upstreamRes.text().catch(() => '');
        const rejectsStreamOpts = includeUsage && /stream_options/i.test(errText);
        const rejectsEffort = sendEffort && /reasoning_effort/i.test(errText);
        if (!rejectsStreamOpts && !rejectsEffort) {
          sendGeminiError(res, 400, extractUpstreamErrorMessage(errText, 400));
          return;
        }
        if (rejectsStreamOpts) includeUsage = false;
        if (rejectsEffort) {
          if (activeEffort === 'xhigh' || activeEffort === 'max') {
            activeEffort = 'high';
          } else {
            sendEffort = false;
          }
        }
        upstreamRes = await callUpstream(includeUsage, sendEffort, activeEffort);
      }

      if (!upstreamRes.ok) {
        const errText = await upstreamRes.text().catch(() => '');
        sendGeminiError(res, upstreamRes.status, extractUpstreamErrorMessage(errText, upstreamRes.status));
        return;
      }

      const contentType = (upstreamRes.headers.get('content-type') ?? '').toLowerCase();

      // Non-streaming path (or upstream returned JSON despite stream=true)
      if (!isStream || contentType.includes('application/json')) {
        const json = (await upstreamRes.json()) as Record<string, unknown>;
        const geminiResp = convertOpenAiResponseToGemini(json, { nullableKeysByTool });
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

      // Streaming SSE path
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });

      const translator = createOpenAiStreamTranslator({ nullableKeysByTool });
      const reader = upstreamRes.body?.getReader();
      if (!reader) {
        res.end();
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx: number;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, '');
          buffer = buffer.slice(newlineIdx + 1);
          if (!line.startsWith('data:')) continue;
          const dataStr = line.slice(5).trim();
          const geminiChunks = translator.pushEvent(dataStr);
          for (const chunk of geminiChunks) {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            }
          }
        }
      }

      if (buffer.trim().startsWith('data:')) {
        const dataStr = buffer.trim().slice(5).trim();
        for (const chunk of translator.pushEvent(dataStr)) {
          if (!res.writableEnded) {
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          }
        }
      }

      for (const chunk of translator.finish()) {
        if (!res.writableEnded) {
          res.write(`data: ${JSON.stringify(chunk)}\n\n`);
        }
      }

      if (!res.writableEnded) {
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
    }
  }
}
