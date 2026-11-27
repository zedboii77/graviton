import { THEME_PRESETS, type ThemePalette } from '@graviton/shared';

const CHART_SERIES_DARK = ['#60a5fa', '#2dd4bf', '#a78bfa', '#f472b6', '#a3e635'];
const CHART_SERIES_LIGHT = ['#2563eb', '#0d9488', '#7c3aed', '#db2777', '#65a30d'];

export function getThemeById(id: string): ThemePalette {
  return THEME_PRESETS.find((t) => t.id === id) ?? THEME_PRESETS[0];
}

export function applyThemePalette(themeId: string): ThemePalette {
  const theme = getThemeById(themeId);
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
    '--text-muted': isDark
      ? `color-mix(in srgb, ${theme.mutedForeground} 82%, ${theme.bgCanvas})`
      : `color-mix(in srgb, ${theme.mutedForeground} 88%, ${theme.bgCanvas})`,

    '--border-subtle': isDark
      ? `color-mix(in srgb, ${theme.border} 52%, transparent)`
      : `color-mix(in srgb, ${theme.border} 72%, transparent)`,
    '--border-default': theme.border,
    '--border-strong': theme.borderHover,
    '--selection': theme.selection,

    '--accent': theme.primary,
    '--accent-hover': theme.primaryHover,
    '--accent-active': theme.primaryActive,
    '--accent-ink': theme.primaryInk,
    '--accent-soft': `color-mix(in srgb, ${theme.primary} 15%, transparent)`,

    '--ok': theme.success,
    '--ok-soft': `color-mix(in srgb, ${theme.success} 15%, transparent)`,
    '--warn': theme.warning,
    '--warn-soft': `color-mix(in srgb, ${theme.warning} 15%, transparent)`,
    '--danger': theme.error,
    '--danger-soft': `color-mix(in srgb, ${theme.error} 15%, transparent)`,
    '--info': theme.info,
    '--info-soft': `color-mix(in srgb, ${theme.info} 15%, transparent)`,

    '--md-link': theme.link,
    '--md-link-hover': theme.linkHover ?? (isDark
      ? `color-mix(in srgb, ${theme.link} 82%, #ffffff)`
      : `color-mix(in srgb, ${theme.link} 82%, #000000)`),
    '--md-inline-code': theme.inlineCode,
    '--md-inline-code-bg': theme.inlineCodeBg,
    '--md-blockquote': theme.blockquote ?? theme.mutedForeground,
    '--md-blockquote-border': theme.blockquoteBorder ?? theme.border,
    '--md-list-marker': theme.listMarker ?? `color-mix(in srgb, ${theme.primary} 65%, transparent)`,
    '--md-body': isDark
      ? `color-mix(in oklab, ${theme.foreground} 88%, ${theme.mutedForeground})`
      : `color-mix(in oklab, ${theme.foreground} 95%, ${theme.mutedForeground})`,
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
    '--diff-add-text': isDark
      ? `color-mix(in srgb, ${theme.diffAdded} 75%, #ffffff)`
      : `color-mix(in srgb, ${theme.diffAdded} 88%, #000000)`,
    '--diff-del-bg': `color-mix(in srgb, ${theme.diffRemoved} 16%, transparent)`,
    '--diff-del-text': isDark
      ? `color-mix(in srgb, ${theme.diffRemoved} 78%, #ffffff)`
      : `color-mix(in srgb, ${theme.diffRemoved} 88%, #000000)`,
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

  return theme;
}
