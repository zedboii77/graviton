/**
 * ModelIcon — small inline marks that identify a model's family/provider.
 *
 * Resolution order: shared `ModelDescriptor.family` label → model id / display
 * name → provider name/base URL. Keying on the model id means custom
 * OpenAI-compatible providers (ZCoding, OpenRouter, …) still resolve correctly
 * (e.g. `deepseek-v4.1-flash-sg` → DeepSeek).
 *
 * All marks are inline SVG — no network requests and no extra dependencies.
 */

import type { ReactNode } from 'react';

export type ModelFamilyKey =
  | 'gemini'
  | 'claude'
  | 'openai'
  | 'deepseek'
  | 'qwen'
  | 'kimi'
  | 'glm'
  | 'grok'
  | 'mistral'
  | 'llama'
  | 'minimax'
  | 'generic';

const FAMILY_LABEL: Record<ModelFamilyKey, string> = {
  gemini: 'Gemini',
  claude: 'Claude',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  kimi: 'Kimi',
  glm: 'GLM',
  grok: 'Grok',
  mistral: 'Mistral',
  llama: 'Llama',
  minimax: 'MiniMax',
  generic: 'Model',
};

/** Human-readable family name, useful for tooltips / badges. */
export function modelFamilyLabel(family: ModelFamilyKey): string {
  return FAMILY_LABEL[family];
}

const ID_PATTERNS: Array<{ family: ModelFamilyKey; re: RegExp }> = [
  { family: 'deepseek', re: /deepseek/ },
  { family: 'qwen', re: /qwen|qwq|tongyi/ },
  { family: 'kimi', re: /kimi|moonshot/ },
  { family: 'glm', re: /glm|zhipu|chatglm/ },
  { family: 'grok', re: /grok/ },
  { family: 'mistral', re: /mistral|mixtral|codestral|devstral|magistral/ },
  { family: 'minimax', re: /minimax|abab/ },
  { family: 'llama', re: /llama|meta-llama/ },
  { family: 'claude', re: /claude|anthropic|sonnet|opus|haiku/ },
  { family: 'gemini', re: /gemini|gemma|palm|bison/ },
  {
    family: 'openai',
    re: /gpt|codex|chatgpt|davinci|(?:^|[/:_\s-])o[1-9](?:$|[-._\s])/,
  },
];

const PROVIDER_PATTERNS: Array<{ family: ModelFamilyKey; re: RegExp }> = [
  { family: 'gemini', re: /google|gemini|vertex|antigravity/ },
  { family: 'claude', re: /anthropic|claude/ },
  { family: 'deepseek', re: /deepseek/ },
  { family: 'qwen', re: /qwen|alibaba|dashscope/ },
  { family: 'kimi', re: /moonshot|kimi/ },
  { family: 'glm', re: /zhipu|bigmodel|glm/ },
  { family: 'grok', re: /\bxai\b|x-ai|grok/ },
  { family: 'mistral', re: /mistral/ },
  { family: 'minimax', re: /minimax/ },
  { family: 'llama', re: /meta-llama|\bmeta\b/ },
  { family: 'openai', re: /openai|azure/ },
];

export interface ModelFamilyInput {
  /** Model id, upstream id, or raw label. */
  model?: string | null;
  /** Display name (optional; helps for friendly labels like "GPT-4.1"). */
  label?: string | null;
  /** Provider id, display name, or base URL (optional). */
  provider?: string | null;
  /** `ModelDescriptor.family` value (optional). */
  family?: string | null;
}

/**
 * Resolve a model family from provider/family metadata and the model id/label.
 * Falls back to `generic` when nothing recognizable is found.
 */
export function resolveModelFamily({
  model,
  label,
  provider,
  family,
}: ModelFamilyInput): ModelFamilyKey {
  const familyText = (family ?? '').toLowerCase();
  if (familyText.includes('gemini') || familyText.includes('orchestrator')) return 'gemini';
  if (familyText.includes('claude')) return 'claude';
  if (familyText.includes('openai')) return 'openai';

  // "openai-compatible" is Graviton's generic bridge marker, not a brand hint.
  const providerText = (provider ?? '')
    .toLowerCase()
    .replace(/openai[-_ ]?compatible/g, ' ');

  // The model id/label is the strongest signal: a `claude-*` model served by any
  // OpenAI-compatible provider should still render as Claude.
  const idText = `${model ?? ''} ${label ?? ''}`.toLowerCase();
  for (const { family: key, re } of ID_PATTERNS) {
    if (re.test(idText)) return key;
  }

  // Provider is the fallback (e.g. primary account models whose ids are opaque).
  for (const { family: key, re } of PROVIDER_PATTERNS) {
    if (re.test(providerText)) return key;
  }

  return 'generic';
}

const GLYPHS: Record<ModelFamilyKey, ReactNode> = {
  // Four-point sparkle (Gemini).
  gemini: (
    <path
      d="M8 .9c.4 3.85 3.25 6.7 7.1 7.1-3.85.4-6.7 3.25-7.1 7.1-.4-3.85-3.25-6.7-7.1-7.1C4.75 7.6 7.6 4.75 8 .9Z"
      fill="currentColor"
    />
  ),
  // Radiating asterisk (Anthropic).
  claude: (
    <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
      <path d="M8 1.8v3.1M8 11.1v3.1M1.8 8h3.1M11.1 8h3.1" />
      <path d="M3.6 3.6l2.2 2.2M10.2 10.2l2.2 2.2M12.4 3.6l-2.2 2.2M5.8 10.2l-2.2 2.2" />
    </g>
  ),
  // Hex knot (OpenAI).
  openai: (
    <>
      <path
        d="M8 1.7 13.4 4.8v6.4L8 14.3 2.6 11.2V4.8L8 1.7Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
      <path
        d="M8 4.7 11 6.4v3.2L8 11.3 5 9.6V6.4L8 4.7Z"
        fill="currentColor"
        opacity="0.55"
      />
    </>
  ),
  // Wave in a ring (DeepSeek whale).
  deepseek: (
    <>
      <circle cx="8" cy="8" r="5.7" fill="none" stroke="currentColor" strokeWidth="1.35" />
      <path
        d="M4.2 9.1c1.3-1.7 2.7-1.7 4 0s2.7 1.7 4 0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
      />
    </>
  ),
  // Q with tail (Qwen).
  qwen: (
    <>
      <circle cx="7.7" cy="7.5" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M9.7 9.6 13 12.9"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </>
  ),
  // Crescent (Moonshot / Kimi).
  kimi: (
    <path
      d="M10.7 2.2a6.2 6.2 0 1 0 3.1 11.1A6.8 6.8 0 0 1 10.7 2.2Z"
      fill="currentColor"
    />
  ),
  // Layered chevrons (Zhipu / GLM).
  glm: (
    <>
      <path d="M8 2.2 13.4 5.2 8 8.2 2.6 5.2 8 2.2Z" fill="currentColor" opacity="0.9" />
      <path d="M2.6 8.4 8 11.4l5.4-3v2.1L8 13.5l-5.4-3V8.4Z" fill="currentColor" opacity="0.55" />
    </>
  ),
  // Angular X (xAI / Grok).
  grok: (
    <path
      d="M2.7 2.9h2.4l2.6 3.4 2.7-3.4h2.5L9 8.1l4.3 5h-2.4L8 9.5l-2.9 3.6H2.6L7 8.1 2.7 2.9Z"
      fill="currentColor"
    />
  ),
  // Stepped bars (Mistral).
  mistral: (
    <g fill="currentColor">
      <rect x="2" y="3" width="12" height="2.2" rx="1" />
      <rect x="2" y="6.9" width="8.4" height="2.2" rx="1" />
      <rect x="2" y="10.8" width="4.8" height="2.2" rx="1" />
    </g>
  ),
  // Llama head silhouette (Meta).
  llama: (
    <path
      d="M4.7 13.4V8.3L3.2 4.3c-.2-.6.4-1.1 1-.9l2.2.9c.5-.2 1-.3 1.6-.3s1.1.1 1.6.3l2.2-.9c.6-.2 1.2.3 1 .9l-1.5 4v5.1h-1.7V10H6.4v3.4H4.7Z"
      fill="currentColor"
    />
  ),
  // Zig-zag M (MiniMax).
  minimax: (
    <path
      d="M2.2 12.2V4.4l3.3 3 2.5-2.6 2.5 2.6 3.3-3v7.8"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  ),
  // Chip fallback.
  generic: (
    <>
      <rect
        x="4.3"
        y="4.3"
        width="7.4"
        height="7.4"
        rx="1.8"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
      <path
        d="M6.5 1.6v1.6M9.5 1.6v1.6M6.5 12.8v1.6M9.5 12.8v1.6M1.6 6.5h1.6M1.6 9.5h1.6M12.8 6.5h1.6M12.8 9.5h1.6"
        stroke="currentColor"
        strokeWidth="1.1"
        strokeLinecap="round"
      />
    </>
  ),
};

export interface ModelIconProps extends ModelFamilyInput {
  /** Rendered width/height in px (default 14). */
  size?: number;
  className?: string;
  /** Optional native tooltip, e.g. "DeepSeek model". */
  title?: string;
}

/**
 * Reusable model/provider mark.
 *
 * ```tsx
 * <ModelIcon model={m.id} label={m.label} provider={m.providerName} size={14} />
 * ```
 */
export function ModelIcon({
  model,
  label,
  provider,
  family,
  size = 14,
  className,
  title,
}: ModelIconProps) {
  const key = resolveModelFamily({ model, label, provider, family });
  return (
    <span
      className={`model-icon${className ? ` ${className}` : ''}`}
      data-family={key}
      style={{ width: size, height: size }}
      title={title}
      aria-hidden="true"
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
        aria-hidden="true"
      >
        {GLYPHS[key]}
      </svg>
    </span>
  );
}
