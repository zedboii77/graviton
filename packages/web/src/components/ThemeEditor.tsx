import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Palette,
  Plus,
  Redo2,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import type { ThemePalette } from '@graviton/shared';
import {
  deriveAccentTokens,
  exportThemeJson,
  formatCssColor,
  getBuiltinPreset,
  getContrastRatio,
  isBuiltinPreset,
  isValidCssColor,
  parseCssColorToRgba,
  parseImportedThemeJson,
  resolveDerivedThemeColor,
  rgbaToHex,
  setThemeColorValue,
  type ThemeColorPath,
  type ThemeStoreState,
} from '../lib/theme';
import { handleTablistKeyDown } from './settings/SettingsPrimitives';

type TokenCategory = 'text' | 'surfaces' | 'accent' | 'borders' | 'status' | 'syntax' | 'all';
const TOKEN_CATEGORY_IDS: readonly TokenCategory[] = [
  'text',
  'surfaces',
  'accent',
  'borders',
  'status',
  'syntax',
  'all',
];

interface TokenSpec {
  key: ThemeColorPath;
  label: string;
  cssVar: string;
  help: string;
  category: Exclude<TokenCategory, 'all'>;
  supportsAlpha?: boolean;
  optionalDerived?: boolean;
  contrastAgainst?: ThemeColorPath;
}

const TOKEN_CATEGORIES: Array<{ id: TokenCategory; label: string }> = [
  { id: 'text', label: 'Text' },
  { id: 'surfaces', label: 'Surfaces' },
  { id: 'accent', label: 'Accent' },
  { id: 'borders', label: 'Borders' },
  { id: 'status', label: 'Status & Diff' },
  { id: 'syntax', label: 'Syntax' },
  { id: 'all', label: 'All' },
];

const TOKEN_SPECS: TokenSpec[] = [
  // Text & Typography
  {
    key: 'foreground',
    label: 'Primary text',
    cssVar: '--text-primary',
    help: 'Headings, labels, buttons, and primary interface text.',
    category: 'text',
    contrastAgainst: 'bgCanvas',
  },
  {
    key: 'mutedForeground',
    label: 'Secondary text',
    cssVar: '--text-secondary',
    help: 'Subtitles, descriptions, navigation items, and tool headers.',
    category: 'text',
    contrastAgainst: 'bgCanvas',
  },
  {
    key: 'textMuted',
    label: 'Muted text',
    cssVar: '--text-muted',
    help: 'Timestamps, hints, line numbers, and quiet metadata.',
    category: 'text',
    optionalDerived: true,
    contrastAgainst: 'bgCanvas',
  },
  {
    key: 'mdBody',
    label: 'Assistant body text',
    cssVar: '--md-body',
    help: 'Main paragraph copy inside assistant markdown replies.',
    category: 'text',
    optionalDerived: true,
    contrastAgainst: 'bgCanvas',
  },
  {
    key: 'userBubbleText',
    label: 'User message text',
    cssVar: '--text-user-bubble',
    help: 'Text color inside your prompt bubbles.',
    category: 'text',
    optionalDerived: true,
    contrastAgainst: 'userBubble',
  },
  {
    key: 'primaryInk',
    label: 'Accent button text',
    cssVar: '--accent-ink',
    help: 'Foreground text rendered on top of primary accent fills.',
    category: 'text',
    contrastAgainst: 'primary',
  },
  {
    key: 'attention',
    label: 'Needs you',
    cssVar: '--attention',
    help: 'Waiting sessions, approvals, and the send button.',
    category: 'accent',
    optionalDerived: true,
  },
  {
    key: 'attentionInk',
    label: 'Needs you text',
    cssVar: '--attention-ink',
    help: 'Icon and text color on top of the "Needs you" color.',
    category: 'accent',
    optionalDerived: true,
    contrastAgainst: 'attention',
  },
  {
    key: 'link',
    label: 'Link text',
    cssVar: '--md-link',
    help: 'Hyperlinks and interactive file path references.',
    category: 'text',
    contrastAgainst: 'bgCanvas',
  },
  {
    key: 'linkHover',
    label: 'Link hover text',
    cssVar: '--md-link-hover',
    help: 'Hovered state for links and file chips.',
    category: 'text',
    optionalDerived: true,
    contrastAgainst: 'bgCanvas',
  },
  {
    key: 'inlineCode',
    label: 'Inline code text',
    cssVar: '--md-inline-code',
    help: 'Foreground color of `inline code` spans.',
    category: 'text',
    contrastAgainst: 'inlineCodeBg',
  },
  {
    key: 'blockquote',
    label: 'Blockquote text',
    cssVar: '--md-blockquote',
    help: 'Text color inside markdown blockquotes.',
    category: 'text',
    optionalDerived: true,
    contrastAgainst: 'bgCanvas',
  },

  // Surfaces & Backgrounds
  {
    key: 'bgCanvas',
    label: 'Main canvas',
    cssVar: '--bg-canvas',
    help: 'Primary workspace and chat timeline background.',
    category: 'surfaces',
  },
  {
    key: 'bgSidebar',
    label: 'Sidebar background',
    cssVar: '--bg-sidebar',
    help: 'Left session sidebar and file explorer backdrop.',
    category: 'surfaces',
  },
  {
    key: 'bgSurface',
    label: 'Surface / cards',
    cssVar: '--bg-surface',
    help: 'Composer box, settings cards, and surface containers.',
    category: 'surfaces',
  },
  {
    key: 'bgElevated',
    label: 'Elevated / popovers',
    cssVar: '--bg-elevated',
    help: 'Modals, dropdown menus, and floating panels.',
    category: 'surfaces',
  },
  {
    key: 'bgSubtle',
    label: 'Subtle surface',
    cssVar: '--bg-subtle',
    help: 'Quiet inset panels, table headers, and secondary regions.',
    category: 'surfaces',
  },
  {
    key: 'bgCode',
    label: 'Code block background',
    cssVar: '--bg-code',
    help: 'Background for fenced code blocks, terminal output, and tool logs.',
    category: 'surfaces',
  },
  {
    key: 'inlineCodeBg',
    label: 'Inline code background',
    cssVar: '--md-inline-code-bg',
    help: 'Pill background behind `inline code` spans.',
    category: 'surfaces',
  },
  {
    key: 'userBubble',
    label: 'User message bubble',
    cssVar: '--bg-user-bubble',
    help: 'Fill color of your chat message bubbles.',
    category: 'surfaces',
  },

  // Brand & Interactive
  {
    key: 'primary',
    label: 'Primary accent',
    cssVar: '--accent',
    help: 'Active highlights, primary buttons, focus rings, and badges.',
    category: 'accent',
  },
  {
    key: 'primaryHover',
    label: 'Accent hover',
    cssVar: '--accent-hover',
    help: 'Primary accent fill when hovered.',
    category: 'accent',
  },
  {
    key: 'primaryActive',
    label: 'Accent active',
    cssVar: '--accent-active',
    help: 'Primary accent fill while pressed.',
    category: 'accent',
  },
  {
    key: 'hover',
    label: 'Hover overlay',
    cssVar: '--bg-hover',
    help: 'Subtle translucent fill for hovered rows and icon buttons.',
    category: 'accent',
    supportsAlpha: true,
  },
  {
    key: 'active',
    label: 'Active / selected overlay',
    cssVar: '--bg-active',
    help: 'Selected list rows and active segmented controls.',
    category: 'accent',
    supportsAlpha: true,
  },
  {
    key: 'selection',
    label: 'Text selection',
    cssVar: '--selection',
    help: 'Background highlight when selecting text.',
    category: 'accent',
    supportsAlpha: true,
  },

  // Borders & Chrome
  {
    key: 'border',
    label: 'Default border',
    cssVar: '--border-default',
    help: 'Standard input, button, and card outlines.',
    category: 'borders',
    supportsAlpha: true,
  },
  {
    key: 'borderSubtle',
    label: 'Subtle border',
    cssVar: '--border-subtle',
    help: 'Hairline dividers, activity rails, and quiet separators.',
    category: 'borders',
    supportsAlpha: true,
    optionalDerived: true,
  },
  {
    key: 'borderHover',
    label: 'Strong / hover border',
    cssVar: '--border-strong',
    help: 'Emphasized borders on hover or active inputs.',
    category: 'borders',
    supportsAlpha: true,
  },
  {
    key: 'blockquoteBorder',
    label: 'Blockquote accent bar',
    cssVar: '--md-blockquote-border',
    help: 'Left vertical rule on markdown blockquotes.',
    category: 'borders',
    supportsAlpha: true,
    optionalDerived: true,
  },
  {
    key: 'listMarker',
    label: 'List bullet / marker',
    cssVar: '--md-list-marker',
    help: 'Bullets and numbers in markdown lists.',
    category: 'borders',
    supportsAlpha: true,
    optionalDerived: true,
  },
  {
    key: 'chatDivider',
    label: 'Chat divider',
    cssVar: '--chat-divider',
    help: 'Horizontal rules and section separators in chat.',
    category: 'borders',
    supportsAlpha: true,
    optionalDerived: true,
  },

  // Status & Diff
  {
    key: 'success',
    label: 'Success',
    cssVar: '--ok',
    help: 'Completed tasks, checkmarks, and healthy status indicators.',
    category: 'status',
  },
  {
    key: 'warning',
    label: 'Warning',
    cssVar: '--warn',
    help: 'Cautions, pending states, and elevated quota usage.',
    category: 'status',
  },
  {
    key: 'error',
    label: 'Error / danger',
    cssVar: '--danger',
    help: 'Errors, failed commands, and destructive actions.',
    category: 'status',
  },
  {
    key: 'info',
    label: 'Info',
    cssVar: '--info',
    help: 'Informational callouts, read tools, and diff hunk headers.',
    category: 'status',
  },
  {
    key: 'diffAdded',
    label: 'Diff added tint',
    cssVar: '--diff-add-bg',
    help: 'Base color used for added diff line highlights.',
    category: 'status',
  },
  {
    key: 'diffAddedText',
    label: 'Diff added text',
    cssVar: '--diff-add-text',
    help: 'Foreground text color for added lines in diffs.',
    category: 'status',
    optionalDerived: true,
  },
  {
    key: 'diffRemoved',
    label: 'Diff removed tint',
    cssVar: '--diff-del-bg',
    help: 'Base color used for removed diff line highlights.',
    category: 'status',
  },
  {
    key: 'diffRemovedText',
    label: 'Diff removed text',
    cssVar: '--diff-del-text',
    help: 'Foreground text color for removed lines in diffs.',
    category: 'status',
    optionalDerived: true,
  },

  // Code Syntax
  {
    key: 'syntax.comment',
    label: 'Comments',
    cssVar: '--syn-comment',
    help: 'Code comments and docblock annotations.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.keyword',
    label: 'Keywords',
    cssVar: '--syn-keyword',
    help: 'Language keywords (const, return, async, if).',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.string',
    label: 'Strings',
    cssVar: '--syn-string',
    help: 'String literals and template expressions.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.number',
    label: 'Numbers & constants',
    cssVar: '--syn-number',
    help: 'Numeric literals, booleans, and constants.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.fn',
    label: 'Functions',
    cssVar: '--syn-fn',
    help: 'Function names and method calls.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.variable',
    label: 'Variables & properties',
    cssVar: '--syn-var',
    help: 'Identifiers, parameters, and object properties.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.type',
    label: 'Types & classes',
    cssVar: '--syn-type',
    help: 'Type annotations, interfaces, and class names.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
  {
    key: 'syntax.operator',
    label: 'Operators & punctuation',
    cssVar: '--syn-operator',
    help: 'Operators, arrows, and delimiters.',
    category: 'syntax',
    contrastAgainst: 'bgCode',
  },
];

function contrastBadge(ratio: number | null): { label: string; tone: 'ok' | 'warn' | 'bad' } | null {
  if (ratio === null) return null;
  const rounded = ratio.toFixed(1);
  if (ratio >= 7) return { label: `${rounded}:1 AAA`, tone: 'ok' };
  if (ratio >= 4.5) return { label: `${rounded}:1 AA`, tone: 'ok' };
  if (ratio >= 3) return { label: `${rounded}:1 AA+`, tone: 'warn' };
  return { label: `${rounded}:1 Low`, tone: 'bad' };
}

interface ColorTokenRowProps {
  spec: TokenSpec;
  theme: ThemePalette;
  baselineTheme: ThemePalette | null;
  onChangeColor: (key: ThemeColorPath, value: string | undefined) => void;
}

const ColorTokenRow = React.memo(function ColorTokenRow({
  spec,
  theme,
  baselineTheme,
  onChangeColor,
}: ColorTokenRowProps) {
  const resolved = resolveDerivedThemeColor(theme, spec.key);
  const parsed = useMemo(() => parseCssColorToRgba(resolved), [resolved]);
  const hexValue = parsed ? rgbaToHex(parsed) : '#808080';
  const alphaPct = parsed ? Math.round(parsed.a * 100) : 100;

  const [draft, setDraft] = useState(resolved);
  const [invalid, setInvalid] = useState(false);

  useEffect(() => {
    setDraft(resolved);
    setInvalid(false);
  }, [resolved]);

  const hasDirectOverride = useMemo(() => {
    if (spec.key.startsWith('syntax.')) {
      if (!baselineTheme) return false;
      return resolveDerivedThemeColor(baselineTheme, spec.key) !== resolved;
    }
    if (baselineTheme) {
      return resolveDerivedThemeColor(baselineTheme, spec.key) !== resolved;
    }
    // Custom theme: show reset only for optional derived tokens that have been explicitly pinned
    if (spec.optionalDerived) {
      const topKey = spec.key as keyof ThemePalette;
      return typeof theme[topKey] === 'string' && Boolean(theme[topKey]);
    }
    return false;
  }, [baselineTheme, resolved, spec.key, spec.optionalDerived, theme]);

  const contrast = useMemo(() => {
    if (!spec.contrastAgainst) return null;
    const bg = resolveDerivedThemeColor(theme, spec.contrastAgainst);
    return contrastBadge(getContrastRatio(resolved, bg));
  }, [resolved, spec.contrastAgainst, theme]);

  const handlePickerChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextHex = e.target.value;
    if (parsed && parsed.a < 0.995) {
      const rgb = parseCssColorToRgba(nextHex);
      if (rgb) {
        onChangeColor(spec.key, formatCssColor({ ...rgb, a: parsed.a }));
        return;
      }
    }
    onChangeColor(spec.key, nextHex);
  };

  const handleAlphaChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextAlpha = Number(e.target.value) / 100;
    const base = parsed ?? { r: 128, g: 128, b: 128, a: 1 };
    onChangeColor(spec.key, formatCssColor({ ...base, a: nextAlpha }));
  };

  const handleTextChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setDraft(val);
    if (isValidCssColor(val)) {
      setInvalid(false);
      onChangeColor(spec.key, val.trim());
    } else {
      setInvalid(true);
    }
  };

  const handleTextBlur = () => {
    if (invalid) {
      setDraft(resolved);
      setInvalid(false);
    }
  };

  const handleResetToken = () => {
    if (baselineTheme) {
      if (spec.key.startsWith('syntax.')) {
        onChangeColor(spec.key, resolveDerivedThemeColor(baselineTheme, spec.key));
      } else {
        const topKey = spec.key as keyof ThemePalette;
        const baseVal = baselineTheme[topKey];
        onChangeColor(spec.key, typeof baseVal === 'string' ? baseVal : undefined);
      }
    } else if (spec.optionalDerived) {
      onChangeColor(spec.key, undefined);
    }
  };

  const showAlpha = Boolean(spec.supportsAlpha || (parsed && parsed.a < 0.995));

  return (
    <div className="te-token-row">
      <div className="te-token-info">
        <div className="te-token-label-line">
          <span className="te-token-label">{spec.label}</span>
          <code className="te-token-var">{spec.cssVar}</code>
          {contrast && (
            <span
              className={`te-contrast-pill tone-${contrast.tone}`}
              title={`WCAG contrast ratio against ${spec.contrastAgainst}`}
            >
              {contrast.label}
            </span>
          )}
        </div>
        <div className="te-token-help">{spec.help}</div>
      </div>

      <div className="te-token-controls">
        <label className="te-swatch-wrap" title={`Pick color for ${spec.label}`}>
          <span className="te-swatch-fill" style={{ background: resolved }} />
          <input
            type="color"
            className="te-color-native"
            value={hexValue}
            onChange={handlePickerChange}
            aria-label={`${spec.label} color picker`}
          />
        </label>

        <input
          type="text"
          className={`field-input te-color-input${invalid ? ' is-invalid' : ''}`}
          value={draft}
          onChange={handleTextChange}
          onBlur={handleTextBlur}
          spellCheck={false}
          aria-label={`${spec.label} CSS color value`}
        />

        {showAlpha && (
          <div className="te-alpha-wrap" title={`Opacity: ${alphaPct}%`}>
            <input
              type="range"
              min={0}
              max={100}
              step={1}
              value={alphaPct}
              onChange={handleAlphaChange}
              className="te-alpha-slider"
              aria-label={`${spec.label} opacity`}
            />
            <span className="te-alpha-val">{alphaPct}%</span>
          </div>
        )}

        <button
          type="button"
          className={`icon-btn xs te-token-reset${hasDirectOverride ? '' : ' is-hidden'}`}
          onClick={handleResetToken}
          disabled={!hasDirectOverride}
          title={baselineTheme ? 'Restore preset default' : 'Restore auto-derived value'}
          aria-label={`Reset ${spec.label}`}
        >
          <RotateCcw size={12} />
        </button>
      </div>
    </div>
  );
});

export interface ThemeEditorProps {
  activeTheme: ThemePalette;
  themeStore: ThemeStoreState;
  allThemeIds: Set<string>;
  onUpdateTheme: (updated: ThemePalette) => void;
  onDuplicateTheme: (base: ThemePalette, nameOverride?: string) => void;
  onResetPreset: (presetId: string) => void;
  onDeleteCustomTheme: (themeId: string) => void;
  onImportTheme: (theme: ThemePalette) => void;
  onFeedback?: (msg: { kind: 'ok' | 'err'; text: string }) => void;
}

export function ThemeEditor({
  activeTheme,
  themeStore,
  allThemeIds,
  onUpdateTheme,
  onDuplicateTheme,
  onResetPreset,
  onDeleteCustomTheme,
  onImportTheme,
  onFeedback,
}: ThemeEditorProps) {
  const [category, setCategory] = useState<TokenCategory>('text');
  const [search, setSearch] = useState('');
  const [copied, setCopied] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);

  // Per-theme local undo/redo history
  const [undoStack, setUndoStack] = useState<ThemePalette[]>([]);
  const [redoStack, setRedoStack] = useState<ThemePalette[]>([]);
  const lastThemeIdRef = useRef(activeTheme.id);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (lastThemeIdRef.current !== activeTheme.id) {
      lastThemeIdRef.current = activeTheme.id;
      setUndoStack([]);
      setRedoStack([]);
      setConfirmDelete(false);
    }
  }, [activeTheme.id]);

  // Intercept Escape to close nested import drawer / delete confirmation before the modal closes.
  useEffect(() => {
    if (!importOpen && !confirmDelete) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      if (confirmDelete) setConfirmDelete(false);
      else if (importOpen) setImportOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [importOpen, confirmDelete]);

  const builtin = isBuiltinPreset(activeTheme.id);
  const baselinePreset = useMemo(
    () => (builtin ? getBuiltinPreset(activeTheme.id) ?? null : null),
    [builtin, activeTheme.id],
  );
  const isModifiedPreset = builtin && Boolean(themeStore.presetOverrides[activeTheme.id]);

  const commitChange = useCallback(
    (next: ThemePalette) => {
      setUndoStack((prev) => [...prev.slice(-29), activeTheme]);
      setRedoStack([]);
      onUpdateTheme(next);
    },
    [activeTheme, onUpdateTheme],
  );

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    const prevTheme = undoStack[undoStack.length - 1];
    setUndoStack((s) => s.slice(0, -1));
    setRedoStack((s) => [...s.slice(-29), activeTheme]);
    onUpdateTheme(prevTheme);
  }, [activeTheme, onUpdateTheme, undoStack]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0) return;
    const nextTheme = redoStack[redoStack.length - 1];
    setRedoStack((s) => s.slice(0, -1));
    setUndoStack((s) => [...s.slice(-29), activeTheme]);
    onUpdateTheme(nextTheme);
  }, [activeTheme, onUpdateTheme, redoStack]);

  const handleColorChange = useCallback(
    (key: ThemeColorPath, value: string | undefined) => {
      commitChange(setThemeColorValue(activeTheme, key, value));
    },
    [activeTheme, commitChange],
  );

  const handleAutoDeriveAccent = () => {
    const derived = deriveAccentTokens(activeTheme.primary, activeTheme.variant);
    commitChange({
      ...activeTheme,
      ...derived,
    });
    onFeedback?.({
      kind: 'ok',
      text: 'Updated accent hover, active, and button text colors from primary accent.',
    });
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(exportThemeJson(activeTheme));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
      onFeedback?.({ kind: 'ok', text: `Copied "${activeTheme.name}" theme JSON.` });
    } catch {
      onFeedback?.({ kind: 'err', text: 'Clipboard access failed. Use Download JSON instead.' });
    }
  };

  const handleDownloadJson = () => {
    const json = exportThemeJson(activeTheme);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const safeName = activeTheme.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    a.download = `graviton-theme-${safeName || activeTheme.id}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportSubmit = () => {
    const result = parseImportedThemeJson(importText, allThemeIds);
    if (!result.ok) {
      setImportError(result.error);
      return;
    }
    setImportError('');
    setImportText('');
    setImportOpen(false);
    onImportTheme(result.theme);
    onFeedback?.({ kind: 'ok', text: `Imported custom theme "${result.theme.name}".` });
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      const result = parseImportedThemeJson(content, allThemeIds);
      if (!result.ok) {
        setImportOpen(true);
        setImportText(content);
        setImportError(result.error);
        return;
      }
      setImportOpen(false);
      setImportError('');
      setImportText('');
      onImportTheme(result.theme);
      onFeedback?.({ kind: 'ok', text: `Imported custom theme "${result.theme.name}".` });
    };
    reader.readAsText(file);
  };

  const filteredSpecs = useMemo(() => {
    const q = search.trim().toLowerCase();
    return TOKEN_SPECS.filter((spec) => {
      if (q) {
        return (
          spec.label.toLowerCase().includes(q) ||
          spec.cssVar.toLowerCase().includes(q) ||
          spec.help.toLowerCase().includes(q) ||
          spec.key.toLowerCase().includes(q) ||
          spec.category.toLowerCase().includes(q)
        );
      }
      return category === 'all' || spec.category === category;
    });
  }, [category, search]);

  // Resolved values for the live preview
  const pv = useMemo(
    () => ({
      bgCanvas: activeTheme.bgCanvas,
      bgSidebar: activeTheme.bgSidebar,
      bgSurface: activeTheme.bgSurface,
      bgCode: activeTheme.bgCode,
      userBubble: activeTheme.userBubble,
      userBubbleText: resolveDerivedThemeColor(activeTheme, 'userBubbleText'),
      foreground: activeTheme.foreground,
      mutedForeground: activeTheme.mutedForeground,
      textMuted: resolveDerivedThemeColor(activeTheme, 'textMuted'),
      mdBody: resolveDerivedThemeColor(activeTheme, 'mdBody'),
      border: activeTheme.border,
      borderSubtle: resolveDerivedThemeColor(activeTheme, 'borderSubtle'),
      primary: activeTheme.primary,
      primaryInk: activeTheme.primaryInk,
      active: activeTheme.active,
      link: activeTheme.link,
      inlineCode: activeTheme.inlineCode,
      inlineCodeBg: activeTheme.inlineCodeBg,
      blockquote: resolveDerivedThemeColor(activeTheme, 'blockquote'),
      blockquoteBorder: resolveDerivedThemeColor(activeTheme, 'blockquoteBorder'),
      listMarker: resolveDerivedThemeColor(activeTheme, 'listMarker'),
      success: activeTheme.success,
      warning: activeTheme.warning,
      error: activeTheme.error,
      info: activeTheme.info,
      diffAdded: activeTheme.diffAdded,
      diffAddedText: resolveDerivedThemeColor(activeTheme, 'diffAddedText'),
      diffRemoved: activeTheme.diffRemoved,
      diffRemovedText: resolveDerivedThemeColor(activeTheme, 'diffRemovedText'),
      syntax: activeTheme.syntax,
    }),
    [activeTheme],
  );

  const summaryContrasts = useMemo(
    () => [
      { label: 'Text', badge: contrastBadge(getContrastRatio(pv.foreground, pv.bgCanvas)) },
      { label: 'Body', badge: contrastBadge(getContrastRatio(pv.mdBody, pv.bgCanvas)) },
      { label: 'Secondary', badge: contrastBadge(getContrastRatio(pv.mutedForeground, pv.bgCanvas)) },
      { label: 'Accent btn', badge: contrastBadge(getContrastRatio(pv.primaryInk, pv.primary)) },
    ],
    [pv.bgCanvas, pv.foreground, pv.mdBody, pv.mutedForeground, pv.primary, pv.primaryInk],
  );

  return (
    <div className="te-shell">
      {/* Toolbar: theme identity + undo/redo + duplicate/import/export/reset/delete */}
      <div className="te-toolbar">
        <div className="te-toolbar-title">
          <Palette size={15} className="te-toolbar-ico" />
          <strong>{activeTheme.name}</strong>
          <span className={`te-status-chip${isModifiedPreset ? ' is-modified' : !builtin ? ' is-custom' : ''}`}>
            {!builtin ? 'Custom' : isModifiedPreset ? 'Edited preset' : 'Built-in'}
          </span>
        </div>

        <div className="te-toolbar-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            title="Undo last color change"
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleRedo}
            disabled={redoStack.length === 0}
            title="Redo color change"
          >
            <Redo2 size={13} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              onDuplicateTheme(activeTheme);
              onFeedback?.({ kind: 'ok', text: `Created custom copy of "${activeTheme.name}".` });
            }}
            title="Save a copy as a new custom theme"
          >
            <Plus size={13} />
            <span>Duplicate</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleCopyJson}
            title="Copy theme JSON to clipboard"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleDownloadJson}
            title="Download theme as JSON file"
          >
            <Download size={13} />
            <span>Export</span>
          </button>
          <button
            type="button"
            className={`btn btn-ghost btn-sm${importOpen ? ' is-active' : ''}`}
            onClick={() => {
              setImportOpen((o) => !o);
              setImportError('');
            }}
            title="Import theme from JSON"
          >
            <Upload size={13} />
            <span>Import</span>
          </button>
          {isModifiedPreset && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setUndoStack([]);
                setRedoStack([]);
                onResetPreset(activeTheme.id);
                onFeedback?.({ kind: 'ok', text: `Restored "${activeTheme.name}" preset defaults.` });
              }}
              title="Reset this preset back to its factory palette"
            >
              <RotateCcw size={13} />
              <span>Reset preset</span>
            </button>
          )}
          {!builtin && (
            confirmDelete ? (
              <span className="te-confirm-del">
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => {
                    onDeleteCustomTheme(activeTheme.id);
                    setConfirmDelete(false);
                    onFeedback?.({ kind: 'ok', text: `Deleted custom theme "${activeTheme.name}".` });
                  }}
                >
                  Delete
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setConfirmDelete(false)}
                >
                  Cancel
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn btn-ghost btn-sm te-del-trigger"
                onClick={() => setConfirmDelete(true)}
                title="Delete this custom theme"
              >
                <Trash2 size={13} />
              </button>
            )
          )}
        </div>
      </div>

      {/* Hidden file picker for JSON import */}
      <input
        ref={fileInputRef}
        type="file"
        accept="application/json,.json"
        className="sr-only"
        onChange={handleImportFile}
      />

      {/* Collapsible Import Drawer */}
      {importOpen && (
        <div className="te-import-box">
          <div className="te-import-head">
            <span>Import theme JSON</span>
            <div className="te-import-head-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={13} />
                <span>Choose .json file</span>
              </button>
              <button
                type="button"
                className="icon-btn xs"
                onClick={() => setImportOpen(false)}
                aria-label="Close import panel"
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <textarea
            className="field-input te-import-textarea"
            rows={4}
            placeholder='Paste exported Graviton theme JSON here (e.g. { "name": "Midnight", "variant": "dark", "bgCanvas": "#0b0d12", ... })'
            value={importText}
            onChange={(e) => {
              setImportText(e.target.value);
              if (importError) setImportError('');
            }}
          />
          {importError && <div className="te-import-err">{importError}</div>}
          <div className="te-import-foot">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!importText.trim()}
              onClick={handleImportSubmit}
            >
              Import as custom theme
            </button>
          </div>
        </div>
      )}

      {/* Theme Metadata (Name, Description, Base Mode) */}
      <div className="te-meta-grid">
        <label className="te-meta-field">
          <span>Name</span>
          <input
            type="text"
            className="field-input"
            value={activeTheme.name}
            disabled={builtin}
            title={builtin ? 'Duplicate this preset to rename it' : 'Custom theme name'}
            onChange={(e) => commitChange({ ...activeTheme, name: e.target.value })}
          />
        </label>
        <label className="te-meta-field te-meta-desc">
          <span>Description</span>
          <input
            type="text"
            className="field-input"
            value={activeTheme.description}
            disabled={builtin}
            placeholder="Short palette description"
            onChange={(e) => commitChange({ ...activeTheme, description: e.target.value })}
          />
        </label>
        <div className="te-meta-field te-meta-variant">
          <span>Base mode</span>
          <div className="settings-segmented" role="group" aria-label="Base theme mode">
            {(['dark', 'light'] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={activeTheme.variant === v ? 'active' : ''}
                aria-pressed={activeTheme.variant === v}
                onClick={() => commitChange({ ...activeTheme, variant: v })}
              >
                {v === 'dark' ? 'Dark' : 'Light'}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Live Preview Canvas */}
      <div
        className="te-preview"
        style={{
          background: pv.bgCanvas,
          borderColor: pv.border,
          color: pv.foreground,
        }}
      >
        <div
          className="te-preview-sidebar"
          style={{ background: pv.bgSidebar, borderColor: pv.borderSubtle }}
        >
          <div className="te-pv-nav-item" style={{ background: pv.active, color: pv.foreground }}>
            Theme Studio
          </div>
          <div className="te-pv-nav-item" style={{ color: pv.mutedForeground }}>
            Refactor API
          </div>
          <div className="te-pv-nav-meta" style={{ color: pv.textMuted }}>
            2m ago
          </div>
        </div>

        <div className="te-preview-main">
          <div className="te-pv-user-row">
            <span
              className="te-pv-bubble"
              style={{
                background: pv.userBubble,
                color: pv.userBubbleText,
                borderColor: pv.borderSubtle,
              }}
            >
              Adjust text &amp; palette contrast
            </span>
          </div>

          <div className="te-pv-md">
            <div className="te-pv-heading" style={{ color: pv.foreground }}>
              Live Palette Preview
            </div>
            <p className="te-pv-body" style={{ color: pv.mdBody }}>
              Edit any{' '}
              <code
                className="te-pv-code"
                style={{ color: pv.inlineCode, background: pv.inlineCodeBg }}
              >
                --token
              </code>{' '}
              or inspect{' '}
              <span className="te-pv-link" style={{ color: pv.link }}>
                theme.ts
              </span>{' '}
              live.
            </p>
            <div
              className="te-pv-quote"
              style={{ color: pv.blockquote, borderLeftColor: pv.blockquoteBorder }}
            >
              <span style={{ color: pv.listMarker }}>●</span> Blockquote &amp; list accent preview
            </div>
          </div>

          <pre
            className="te-pv-pre"
            style={{ background: pv.bgCode, borderColor: pv.borderSubtle }}
          >
            <span style={{ color: pv.syntax.comment }}>{'// syntax & diff tokens\n'}</span>
            <span style={{ color: pv.syntax.keyword }}>const </span>
            <span style={{ color: pv.syntax.variable }}>theme</span>
            <span style={{ color: pv.syntax.operator }}>: </span>
            <span style={{ color: pv.syntax.type }}>Palette</span>
            <span style={{ color: pv.syntax.operator }}> = </span>
            <span style={{ color: pv.syntax.fn }}>build</span>
            <span style={{ color: pv.syntax.operator }}>(</span>
            <span style={{ color: pv.syntax.string }}>&quot;custom&quot;</span>
            <span style={{ color: pv.syntax.operator }}>, </span>
            <span style={{ color: pv.syntax.number }}>42</span>
            <span style={{ color: pv.syntax.operator }}>);</span>
            {'\n'}
            <span
              className="te-pv-diff"
              style={{
                background: `color-mix(in srgb, ${pv.diffAdded} 16%, transparent)`,
                color: pv.diffAddedText,
              }}
            >
              + added line
            </span>{' '}
            <span
              className="te-pv-diff"
              style={{
                background: `color-mix(in srgb, ${pv.diffRemoved} 16%, transparent)`,
                color: pv.diffRemovedText,
              }}
            >
              - removed line
            </span>
          </pre>

          <div className="te-pv-footer">
            <span
              className="te-pv-cta"
              style={{ background: pv.primary, color: pv.primaryInk }}
            >
              Primary action
            </span>
            <span className="te-pv-badges">
              <span style={{ color: pv.success }}>● Ok</span>
              <span style={{ color: pv.warning }}>● Warn</span>
              <span style={{ color: pv.error }}>● Err</span>
              <span style={{ color: pv.info }}>● Info</span>
            </span>
          </div>
        </div>
      </div>

      {/* Contrast Health Strip */}
      <div className="te-contrast-strip" aria-label="Contrast check summary">
        <span className="te-contrast-title">Contrast check:</span>
        {summaryContrasts.map(
          ({ label, badge }) =>
            badge && (
              <span key={label} className={`te-contrast-pill tone-${badge.tone}`}>
                {label} {badge.label}
              </span>
            ),
        )}
      </div>

      {/* Category Tabs + Search + Accent Auto-Derive */}
      <div className="te-filter-bar">
        <div
          className="te-cat-tabs"
          role="tablist"
          aria-label="Color token categories"
          onKeyDown={(e) =>
            handleTablistKeyDown(e, TOKEN_CATEGORY_IDS, category, (next) => {
              setSearch('');
              setCategory(next);
            })
          }
        >
          {TOKEN_CATEGORIES.map((cat) => {
            const selected = !search.trim() && category === cat.id;
            return (
              <button
                key={cat.id}
                id={`te-cat-tab-${cat.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="te-token-list-panel"
                tabIndex={selected || (search.trim() !== '' && cat.id === 'all') ? 0 : -1}
                className={`te-cat-tab${selected ? ' active' : ''}`}
                onClick={() => {
                  setSearch('');
                  setCategory(cat.id);
                }}
              >
                {cat.label}
              </button>
            );
          })}
        </div>

        <div className="te-search-wrap">
          <Search size={13} className="te-search-ico" />
          <input
            type="text"
            className="field-input te-search-input"
            placeholder="Filter tokens..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter color tokens"
          />
          {search && (
            <button
              type="button"
              className="te-search-clear"
              onClick={() => setSearch('')}
              aria-label="Clear filter"
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Quick Accent Harmonizer when viewing Accent or All */}
      {(category === 'accent' || category === 'all') && !search.trim() && (
        <div className="te-quick-bar">
          <span className="te-quick-note">
            Automatically compute accessible hover, active, and button text colors from your primary accent.
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={handleAutoDeriveAccent}
          >
            <Sparkles size={13} />
            <span>Auto-tune from accent</span>
          </button>
        </div>
      )}

      {/* Token List */}
      <div
        id="te-token-list-panel"
        role="tabpanel"
        aria-labelledby={search.trim() ? undefined : `te-cat-tab-${category}`}
        className="te-token-list"
      >
        {filteredSpecs.length === 0 ? (
          <div className="te-empty">No color tokens match &ldquo;{search}&rdquo;.</div>
        ) : (
          filteredSpecs.map((spec) => (
            <ColorTokenRow
              key={spec.key}
              spec={spec}
              theme={activeTheme}
              baselineTheme={baselinePreset}
              onChangeColor={handleColorChange}
            />
          ))
        )}
      </div>
    </div>
  );
}
