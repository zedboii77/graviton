import {
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  THEME_PRESETS,
  type ThemePalette,
} from '@graviton/shared';

const CHART_SERIES_DARK = ['#60a5fa', '#2dd4bf', '#a78bfa', '#f472b6', '#a3e635'];
const CHART_SERIES_LIGHT = ['#2563eb', '#0d9488', '#7c3aed', '#db2777', '#65a30d'];

const THEME_STORE_KEY = 'graviton-custom-themes-v1';

export type ThemeSyntaxKey = keyof ThemePalette['syntax'];
export type ThemeSyntaxPath = `syntax.${ThemeSyntaxKey}`;
export type ThemeTopColorKey = Exclude<
  keyof ThemePalette,
  'id' | 'name' | 'variant' | 'description' | 'syntax'
>;
export type ThemeColorPath = ThemeTopColorKey | ThemeSyntaxPath;

export interface ThemeStoreState {
  customThemes: ThemePalette[];
  presetOverrides: Record<string, ThemePalette>;
}

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

const EMPTY_STORE: ThemeStoreState = {
  customThemes: [],
  presetOverrides: {},
};

function cloneTheme(theme: ThemePalette): ThemePalette {
  return {
    ...theme,
    syntax: { ...theme.syntax },
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const light = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = c;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = c;
  } else if (hue < 180) {
    g = c;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = c;
  } else if (hue < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

export function parseCssColorToRgba(input: string): RgbaColor | null {
  const s = input.trim().toLowerCase();
  if (!s) return null;

  if (s === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 };
  }

  // #rgb, #rgba, #rrggbb, #rrggbbaa
  const hexMatch = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (hexMatch) {
    const h = hexMatch[1];
    if (h.length === 3 || h.length === 4) {
      const r = parseInt(h[0] + h[0], 16);
      const g = parseInt(h[1] + h[1], 16);
      const b = parseInt(h[2] + h[2], 16);
      const a = h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1;
      return { r, g, b, a };
    }
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a };
  }

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(s);
  if (rgbMatch) {
    const parts = rgbMatch[1]
      .replace(/\//g, ' ')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length >= 3) {
      const parseChan = (token: string) => {
        if (token.endsWith('%')) {
          return Math.round((parseFloat(token) / 100) * 255);
        }
        return Math.round(parseFloat(token));
      };
      const r = clamp(parseChan(parts[0]), 0, 255);
      const g = clamp(parseChan(parts[1]), 0, 255);
      const b = clamp(parseChan(parts[2]), 0, 255);
      let a = 1;
      if (parts[3] !== undefined) {
        a = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
      }
      if ([r, g, b, a].every((v) => Number.isFinite(v))) {
        return { r, g, b, a: clamp(a, 0, 1) };
      }
    }
  }

  // hsl(h, s%, l%) / hsla(h, s%, l%, a)
  const hslMatch = /^hsla?\(([^)]+)\)$/.exec(s);
  if (hslMatch) {
    const parts = hslMatch[1]
      .replace(/\//g, ' ')
      .split(/[\s,]+/)
      .filter(Boolean);
    if (parts.length >= 3) {
      const h = parseFloat(parts[0]);
      const sat = parseFloat(parts[1]) / 100;
      const l = parseFloat(parts[2]) / 100;
      let a = 1;
      if (parts[3] !== undefined) {
        a = parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3]);
      }
      if ([h, sat, l, a].every((v) => Number.isFinite(v))) {
        const { r, g, b } = hslToRgb(h, sat, l);
        return { r, g, b, a: clamp(a, 0, 1) };
      }
    }
  }

  return null;
}

export function rgbaToHex(color: { r: number; g: number; b: number }): string {
  const toHex = (v: number) => clamp(Math.round(v), 0, 255).toString(16).padStart(2, '0');
  return `#${toHex(color.r)}${toHex(color.g)}${toHex(color.b)}`;
}

export function formatCssColor(color: RgbaColor): string {
  const alpha = clamp(color.a, 0, 1);
  if (alpha >= 0.995) {
    return rgbaToHex(color);
  }
  const roundedAlpha = Math.round(alpha * 1000) / 1000;
  return `rgba(${clamp(Math.round(color.r), 0, 255)}, ${clamp(Math.round(color.g), 0, 255)}, ${clamp(Math.round(color.b), 0, 255)}, ${roundedAlpha})`;
}

export function isValidCssColor(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (parseCssColorToRgba(trimmed) !== null) return true;
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    return CSS.supports('color', trimmed);
  }
  return false;
}

export function mixCssColors(color1: string, color2: string, weight1: number): string {
  const c1 = parseCssColorToRgba(color1);
  const c2 = parseCssColorToRgba(color2);
  if (!c1 || !c2) return color1;
  const w1 = clamp(weight1, 0, 1);
  const w2 = 1 - w1;
  return formatCssColor({
    r: c1.r * w1 + c2.r * w2,
    g: c1.g * w1 + c2.g * w2,
    b: c1.b * w1 + c2.b * w2,
    a: c1.a * w1 + c2.a * w2,
  });
}

function relativeLuminance({ r, g, b }: { r: number; g: number; b: number }): number {
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function compositeOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const a = clamp(fg.a, 0, 1);
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

export function getContrastRatio(fgColor: string, bgColor: string): number | null {
  const fg = parseCssColorToRgba(fgColor);
  const bg = parseCssColorToRgba(bgColor);
  if (!fg || !bg) return null;
  const blended = fg.a < 1 ? compositeOver(fg, bg) : fg;
  const l1 = relativeLuminance(blended);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function deriveAccentTokens(
  primaryColor: string,
  variant: 'dark' | 'light',
): { primaryHover: string; primaryActive: string; primaryInk: string } {
  const target = variant === 'dark' ? '#ffffff' : '#000000';
  const primaryHover = mixCssColors(primaryColor, target, 0.86);
  const primaryActive = mixCssColors(primaryColor, target, 0.72);
  const darkContrast = getContrastRatio('#120f0e', primaryColor) ?? 1;
  const lightContrast = getContrastRatio('#fdfcfa', primaryColor) ?? 1;
  const primaryInk = darkContrast >= lightContrast ? '#120f0e' : '#fdfcfa';
  return { primaryHover, primaryActive, primaryInk };
}

export function resolveDerivedThemeColor(theme: ThemePalette, key: ThemeColorPath): string {
  const isDark = theme.variant === 'dark';
  if (key.startsWith('syntax.')) {
    const synKey = key.slice('syntax.'.length) as ThemeSyntaxKey;
    return theme.syntax[synKey];
  }
  const topKey = key as ThemeTopColorKey;
  const direct = theme[topKey];
  if (typeof direct === 'string' && direct.trim()) {
    return direct;
  }

  switch (topKey) {
    case 'attention':
      return theme.warning;
    case 'attentionInk':
      return deriveAccentTokens(theme.attention ?? theme.warning, theme.variant).primaryInk;
    case 'textMuted':
      return mixCssColors(theme.mutedForeground, theme.bgCanvas, isDark ? 0.82 : 0.88);
    case 'mdBody':
      return mixCssColors(theme.foreground, theme.mutedForeground, isDark ? 0.88 : 0.95);
    case 'userBubbleText':
      return theme.foreground;
    case 'borderSubtle': {
      const parsed = parseCssColorToRgba(theme.border);
      if (parsed) {
        return formatCssColor({ ...parsed, a: parsed.a * (isDark ? 0.52 : 0.72) });
      }
      return theme.border;
    }
    case 'linkHover':
      return mixCssColors(theme.link, isDark ? '#ffffff' : '#000000', 0.82);
    case 'blockquote':
      return theme.mutedForeground;
    case 'blockquoteBorder':
      return theme.border;
    case 'listMarker': {
      const parsed = parseCssColorToRgba(theme.primary);
      if (parsed) {
        return formatCssColor({ ...parsed, a: 0.65 });
      }
      return theme.primary;
    }
    case 'chatDivider':
      return theme.border;
    case 'diffAddedText':
      return mixCssColors(theme.diffAdded, isDark ? '#ffffff' : '#000000', isDark ? 0.75 : 0.88);
    case 'diffRemovedText':
      return mixCssColors(theme.diffRemoved, isDark ? '#ffffff' : '#000000', isDark ? 0.78 : 0.88);
    default:
      return '';
  }
}

export function setThemeColorValue(
  theme: ThemePalette,
  key: ThemeColorPath,
  value: string | undefined,
): ThemePalette {
  const next = cloneTheme(theme);
  if (key.startsWith('syntax.')) {
    const synKey = key.slice('syntax.'.length) as ThemeSyntaxKey;
    if (typeof value === 'string') {
      next.syntax[synKey] = value;
    }
    return next;
  }
  const topKey = key as ThemeTopColorKey;
  if (value === undefined) {
    delete next[topKey];
  } else {
    next[topKey] = value;
  }
  return next;
}

function sanitizePalette(raw: unknown, fallbackBase?: ThemePalette): ThemePalette | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const variant: 'dark' | 'light' =
    obj.variant === 'light' || obj.variant === 'dark'
      ? obj.variant
      : fallbackBase?.variant ?? 'dark';
  const base =
    fallbackBase ??
    THEME_PRESETS.find((p) => p.id === `openchamber-${variant}`) ??
    THEME_PRESETS[0];

  const pickStr = (field: string, fallback: string): string => {
    const v = obj[field];
    return typeof v === 'string' && v.trim() ? v.trim() : fallback;
  };
  const pickOptStr = (field: string, fallback?: string): string | undefined => {
    const v = obj[field];
    if (typeof v === 'string' && v.trim()) return v.trim();
    return fallback;
  };

  const rawSyntax =
    obj.syntax && typeof obj.syntax === 'object'
      ? (obj.syntax as Record<string, unknown>)
      : {};
  const pickSyn = (field: ThemeSyntaxKey): string => {
    const v = rawSyntax[field];
    return typeof v === 'string' && v.trim() ? v.trim() : base.syntax[field];
  };

  const id = pickStr('id', base.id);
  const name = pickStr('name', base.name);
  const description = typeof obj.description === 'string' ? obj.description : base.description;

  const result: ThemePalette = {
    id,
    name,
    variant,
    description,
    primary: pickStr('primary', base.primary),
    primaryHover: pickStr('primaryHover', base.primaryHover),
    primaryActive: pickStr('primaryActive', base.primaryActive),
    primaryInk: pickStr('primaryInk', base.primaryInk),
    bgCanvas: pickStr('bgCanvas', base.bgCanvas),
    bgSidebar: pickStr('bgSidebar', base.bgSidebar),
    bgSurface: pickStr('bgSurface', base.bgSurface),
    bgElevated: pickStr('bgElevated', base.bgElevated),
    bgSubtle: pickStr('bgSubtle', base.bgSubtle),
    bgCode: pickStr('bgCode', base.bgCode),
    userBubble: pickStr('userBubble', base.userBubble),
    foreground: pickStr('foreground', base.foreground),
    mutedForeground: pickStr('mutedForeground', base.mutedForeground),
    border: pickStr('border', base.border),
    borderHover: pickStr('borderHover', base.borderHover),
    selection: pickStr('selection', base.selection),
    hover: pickStr('hover', base.hover),
    active: pickStr('active', base.active),
    success: pickStr('success', base.success),
    warning: pickStr('warning', base.warning),
    error: pickStr('error', base.error),
    info: pickStr('info', base.info),
    link: pickStr('link', base.link),
    inlineCode: pickStr('inlineCode', base.inlineCode),
    inlineCodeBg: pickStr('inlineCodeBg', base.inlineCodeBg),
    syntax: {
      comment: pickSyn('comment'),
      keyword: pickSyn('keyword'),
      string: pickSyn('string'),
      number: pickSyn('number'),
      fn: pickSyn('fn'),
      variable: pickSyn('variable'),
      type: pickSyn('type'),
      operator: pickSyn('operator'),
    },
    diffAdded: pickStr('diffAdded', base.diffAdded),
    diffRemoved: pickStr('diffRemoved', base.diffRemoved),
  };

  const optFields: Array<
    | 'userBubbleText'
    | 'textMuted'
    | 'mdBody'
    | 'borderSubtle'
    | 'linkHover'
    | 'blockquote'
    | 'blockquoteBorder'
    | 'listMarker'
    | 'chatDivider'
    | 'diffAddedText'
    | 'diffRemovedText'
    | 'attention'
    | 'attentionInk'
  > = [
    'attention',
    'attentionInk',
    'userBubbleText',
    'textMuted',
    'mdBody',
    'borderSubtle',
    'linkHover',
    'blockquote',
    'blockquoteBorder',
    'listMarker',
    'chatDivider',
    'diffAddedText',
    'diffRemovedText',
  ];

  for (const field of optFields) {
    const val = pickOptStr(field, base[field]);
    if (val !== undefined) {
      result[field] = val;
    }
  }

  return result;
}

export function loadThemeStore(): ThemeStoreState {
  try {
    const raw = window.localStorage.getItem(THEME_STORE_KEY);
    if (!raw) return { customThemes: [], presetOverrides: {} };
    const parsed = JSON.parse(raw) as Partial<ThemeStoreState>;
    const builtinIds = new Set(THEME_PRESETS.map((p) => p.id));

    const customThemes: ThemePalette[] = [];
    const seenCustom = new Set<string>();
    if (Array.isArray(parsed.customThemes)) {
      for (const item of parsed.customThemes) {
        const clean = sanitizePalette(item);
        if (clean && !builtinIds.has(clean.id) && !seenCustom.has(clean.id)) {
          seenCustom.add(clean.id);
          customThemes.push(clean);
        }
      }
    }

    const presetOverrides: Record<string, ThemePalette> = {};
    if (parsed.presetOverrides && typeof parsed.presetOverrides === 'object') {
      for (const preset of THEME_PRESETS) {
        const rawOverride = parsed.presetOverrides[preset.id];
        if (rawOverride) {
          const clean = sanitizePalette(rawOverride, preset);
          if (clean) {
            clean.id = preset.id;
            presetOverrides[preset.id] = clean;
          }
        }
      }
    }

    return { customThemes, presetOverrides };
  } catch {
    return { customThemes: [], presetOverrides: {} };
  }
}

export function saveThemeStore(store: ThemeStoreState): void {
  try {
    window.localStorage.setItem(THEME_STORE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

/** Theme used until the user picks one: Orbit, following the system's light or dark setting. */
export function getDefaultThemeId(): string {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches
    ? DEFAULT_DARK_THEME_ID
    : DEFAULT_LIGHT_THEME_ID;
}

const THEME_PAIRS: Array<[light: string, dark: string]> = [
  ['orbit-light', 'orbit-dark'],
  ['openchamber-light', 'openchamber-dark'],
  ['flexoki-light', 'flexoki-dark'],
];

/** The theme to switch to when flipping between light and dark. */
export function getOppositeThemeId(theme: ThemePalette): string {
  const pair = THEME_PAIRS.find((ids) => ids.includes(theme.id)) ?? THEME_PAIRS[0];
  return theme.variant === 'dark' ? pair[0] : pair[1];
}

export function getBuiltinPreset(id: string): ThemePalette | undefined {
  return THEME_PRESETS.find((t) => t.id === id);
}

export function isBuiltinPreset(id: string): boolean {
  return THEME_PRESETS.some((t) => t.id === id);
}

export function isPresetModified(id: string, store: ThemeStoreState): boolean {
  return Boolean(store.presetOverrides[id]);
}

export function getAllThemes(store: ThemeStoreState = EMPTY_STORE): ThemePalette[] {
  const builtins = THEME_PRESETS.map((preset) => store.presetOverrides[preset.id] ?? preset);
  return [...builtins, ...store.customThemes];
}

export function getThemeById(id: string, store?: ThemeStoreState): ThemePalette {
  const effectiveStore = store ?? loadThemeStore();
  if (effectiveStore.presetOverrides[id]) {
    return effectiveStore.presetOverrides[id];
  }
  const custom = effectiveStore.customThemes.find((t) => t.id === id);
  if (custom) return custom;
  return THEME_PRESETS.find((t) => t.id === id) ?? THEME_PRESETS[0];
}

export function createCustomTheme(
  base: ThemePalette,
  existingIds: Set<string>,
  nameOverride?: string,
): ThemePalette {
  const baseName = (nameOverride || `${base.name} Copy`).trim();
  const slug =
    baseName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'custom-theme';
  let id = `custom-${slug}`;
  let suffix = 2;
  while (existingIds.has(id) || isBuiltinPreset(id)) {
    id = `custom-${slug}-${suffix++}`;
  }
  return {
    ...cloneTheme(base),
    id,
    name: baseName,
    description: base.description || `Custom ${base.variant} theme`,
  };
}

export function exportThemeJson(theme: ThemePalette): string {
  return JSON.stringify(theme, null, 2);
}

export function parseImportedThemeJson(
  raw: string,
  existingIds: Set<string>,
): { ok: true; theme: ThemePalette } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON syntax. Please check the pasted or uploaded theme file.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Theme JSON must be an object with color tokens.' };
  }
  const obj = parsed as Record<string, unknown>;
  const hasAnyColorField =
    typeof obj.bgCanvas === 'string' ||
    typeof obj.foreground === 'string' ||
    typeof obj.primary === 'string' ||
    (obj.syntax && typeof obj.syntax === 'object');
  if (!hasAnyColorField) {
    return {
      ok: false,
      error: 'JSON does not look like a Graviton theme (missing bgCanvas, foreground, or primary).',
    };
  }
  const sanitized = sanitizePalette(obj);
  if (!sanitized) {
    return { ok: false, error: 'Could not parse theme palette.' };
  }
  // Always generate a non-colliding custom ID so importing never silently clobbers a built-in preset
  const imported = createCustomTheme(
    sanitized,
    existingIds,
    typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : 'Imported Theme',
  );
  return { ok: true, theme: imported };
}

export function applyThemePalette(
  themeOrId: string | ThemePalette,
  store?: ThemeStoreState,
): ThemePalette {
  const theme = typeof themeOrId === 'string' ? getThemeById(themeOrId, store) : themeOrId;
  const root = document.documentElement;
  const isDark = theme.variant === 'dark';

  root.setAttribute('data-theme', theme.variant);
  root.setAttribute('data-theme-id', theme.id);
  root.style.colorScheme = theme.variant;

  const vars: Record<string, string> = {
    '--bg-canvas': theme.bgCanvas,
    '--bg-sidebar': theme.bgSidebar,
    '--bg-surface': theme.bgSurface,
    '--bg-elevated': theme.bgElevated,
    '--bg-subtle': theme.bgSubtle,
    '--bg-code': theme.bgCode,
    '--bg-user-bubble': theme.userBubble,
    '--bg-hover': theme.hover,
    '--bg-active': theme.active,

    '--foreground': theme.foreground,
    '--text-primary': theme.foreground,
    '--text-secondary': theme.mutedForeground,
    '--text-muted':
      theme.textMuted ??
      (isDark
        ? `color-mix(in srgb, ${theme.mutedForeground} 82%, ${theme.bgCanvas})`
        : `color-mix(in srgb, ${theme.mutedForeground} 88%, ${theme.bgCanvas})`),
    '--text-user-bubble': theme.userBubbleText ?? theme.foreground,

    '--border-subtle':
      theme.borderSubtle ??
      (isDark
        ? `color-mix(in srgb, ${theme.border} 52%, transparent)`
        : `color-mix(in srgb, ${theme.border} 72%, transparent)`),
    '--border-default': theme.border,
    '--border-strong': theme.borderHover,
    '--selection': theme.selection,

    '--accent': theme.primary,
    '--accent-hover': theme.primaryHover,
    '--accent-active': theme.primaryActive,
    '--accent-ink': theme.primaryInk,
    '--accent-soft': `color-mix(in srgb, ${theme.primary} 15%, transparent)`,

    '--attention': resolveDerivedThemeColor(theme, 'attention'),
    '--attention-ink': resolveDerivedThemeColor(theme, 'attentionInk'),

    '--ok': theme.success,
    '--ok-soft': `color-mix(in srgb, ${theme.success} 15%, transparent)`,
    '--warn': theme.warning,
    '--warn-soft': `color-mix(in srgb, ${theme.warning} 15%, transparent)`,
    '--danger': theme.error,
    '--danger-soft': `color-mix(in srgb, ${theme.error} 15%, transparent)`,
    '--info': theme.info,
    '--info-soft': `color-mix(in srgb, ${theme.info} 15%, transparent)`,

    '--md-link': theme.link,
    '--md-link-hover':
      theme.linkHover ??
      (isDark
        ? `color-mix(in srgb, ${theme.link} 82%, #ffffff)`
        : `color-mix(in srgb, ${theme.link} 82%, #000000)`),
    '--md-inline-code': theme.inlineCode,
    '--md-inline-code-bg': theme.inlineCodeBg,
    '--md-blockquote': theme.blockquote ?? theme.mutedForeground,
    '--md-blockquote-border': theme.blockquoteBorder ?? theme.border,
    '--md-list-marker':
      theme.listMarker ?? `color-mix(in srgb, ${theme.primary} 65%, transparent)`,
    '--md-body':
      theme.mdBody ??
      (isDark
        ? `color-mix(in oklab, ${theme.foreground} 88%, ${theme.mutedForeground})`
        : `color-mix(in oklab, ${theme.foreground} 95%, ${theme.mutedForeground})`),
    '--chat-divider': theme.chatDivider ?? theme.border,

    '--syn-comment': theme.syntax.comment,
    '--syn-keyword': theme.syntax.keyword,
    '--syn-string': theme.syntax.string,
    '--syn-number': theme.syntax.number,
    '--syn-fn': theme.syntax.fn,
    '--syn-var': theme.syntax.variable,
    '--syn-type': theme.syntax.type,
    '--syn-operator': theme.syntax.operator,

    '--diff-add-bg': `color-mix(in srgb, ${theme.diffAdded} 15%, transparent)`,
    '--diff-add-text':
      theme.diffAddedText ??
      (isDark
        ? `color-mix(in srgb, ${theme.diffAdded} 75%, #ffffff)`
        : `color-mix(in srgb, ${theme.diffAdded} 88%, #000000)`),
    '--diff-del-bg': `color-mix(in srgb, ${theme.diffRemoved} 16%, transparent)`,
    '--diff-del-text':
      theme.diffRemovedText ??
      (isDark
        ? `color-mix(in srgb, ${theme.diffRemoved} 78%, #ffffff)`
        : `color-mix(in srgb, ${theme.diffRemoved} 88%, #000000)`),
    '--diff-hunk-bg': `color-mix(in srgb, ${theme.info} 10%, transparent)`,

    // OpenChamber Visual Kit tokens (mirrors chat/lib/visualKit.ts)
    '--oc-tile-tone': isDark ? '3.2%' : '3.8%',
    '--oc-tile-inset-tone': isDark ? '4.8%' : '5.8%',
    '--oc-tile-hover-tone': isDark ? '6%' : '7%',
    '--oc-tone-success': theme.success,
    '--oc-tone-warning': theme.warning,
    '--oc-tone-error': theme.error,
    '--oc-tone-info': theme.info,
    '--oc-series-1': theme.primary,
  };

  const extraSeries = isDark ? CHART_SERIES_DARK : CHART_SERIES_LIGHT;
  extraSeries.forEach((color, idx) => {
    vars[`--oc-series-${idx + 2}`] = color;
  });

  for (const [k, v] of Object.entries(vars)) {
    root.style.setProperty(k, v);
  }

  // Sync browser mobile address-bar theme-color meta tag
  if (typeof document !== 'undefined') {
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', theme.bgCanvas);
    }
  }

  return theme;
}
