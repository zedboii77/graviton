import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Copy, Download, MoreHorizontal, Plus, Redo2, RotateCcw, Search, Trash2, Undo2, Upload, X } from 'lucide-react';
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
import { copyText } from '../lib/clipboard';
import { ConfirmDialog } from './files/ConfirmDialog';
import { Field } from './PanelField';
import { SettingsChoice } from './settings/SettingsPrimitives';
import { Menu, MenuItem, type MenuAnchor } from './sidebar/Menu';

type TokenCategory = 'text' | 'surfaces' | 'accent' | 'borders' | 'status' | 'syntax' | 'all';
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
  { id: 'surfaces', label: 'Backgrounds' },
  { id: 'accent', label: 'Accent' },
  { id: 'borders', label: 'Lines' },
  { id: 'status', label: 'Status and changes' },
  { id: 'syntax', label: 'Code' },
  { id: 'all', label: 'All colors' },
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
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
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

  // Escape closes the import box first, then the window.
  useEffect(() => {
    if (!importOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      setImportOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [importOpen]);

  const builtin = isBuiltinPreset(activeTheme.id);
  const baselinePreset = useMemo(
    () => (builtin ? getBuiltinPreset(activeTheme.id) ?? null : null),
    [builtin, activeTheme.id],
  );
  const isModifiedPreset = builtin && Boolean(themeStore.presetOverrides[activeTheme.id]);

  // Dragging in a color picker or typing a name changes the same thing many times a second.
  // That is one step to undo, not thirty.
  const lastChange = useRef({ what: '', at: 0 });
  const commitChange = useCallback(
    (next: ThemePalette, what = '') => {
      const now = Date.now();
      const same = what !== '' && lastChange.current.what === what && now - lastChange.current.at < 900;
      lastChange.current = { what, at: now };
      if (!same) setUndoStack((prev) => [...prev.slice(-29), activeTheme]);
      setRedoStack([]);
      onUpdateTheme(next);
    },
    [activeTheme, onUpdateTheme],
  );

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    lastChange.current = { what: '', at: 0 };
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
      commitChange(setThemeColorValue(activeTheme, key, value), key);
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
      text: 'Related colors now follow the accent.',
    });
  };

  const handleCopyJson = async () => {
    try {
      await copyText(exportThemeJson(activeTheme));
      onFeedback?.({ kind: 'ok', text: `${activeTheme.name} copied as JSON.` });
    } catch {
      onFeedback?.({ kind: 'err', text: 'The browser did not allow copying. Download it instead.' });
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
    onFeedback?.({ kind: 'ok', text: `${result.theme.name} imported.` });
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
      onFeedback?.({ kind: 'ok', text: `${result.theme.name} imported.` });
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
      <div className="settings-bar">
        <span>{builtin && !isModifiedPreset ? 'Changes apply right away. You can always go back to the original.' : 'Changes apply right away.'}</span>
        <button type="button" className="icon-btn" aria-label="Undo" title="Undo" disabled={undoStack.length === 0} onClick={handleUndo}>
          <Undo2 size={16} />
        </button>
        <button type="button" className="icon-btn" aria-label="Redo" title="Redo" disabled={redoStack.length === 0} onClick={handleRedo}>
          <Redo2 size={16} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Theme actions"
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right, top: r.top, bottom: r.bottom, align: 'end' });
          }}
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
      {menu && (
        <Menu anchor={menu} title={activeTheme.name} onClose={() => setMenu(null)}>
          {(
            [
              ['Duplicate', <Plus size={16} />, () => onDuplicateTheme(activeTheme)],
              ['Copy as JSON', <Copy size={16} />, () => void handleCopyJson()],
              ['Download', <Download size={16} />, handleDownloadJson],
              ['Import…', <Upload size={16} />, () => setImportOpen(true)],
            ] as const
          ).map(([label, icon, action]) => (
            <MenuItem
              key={label}
              icon={icon}
              onSelect={() => {
                setMenu(null);
                action();
              }}
            >
              {label}
            </MenuItem>
          ))}
          {isModifiedPreset && (
            <MenuItem
              icon={<RotateCcw size={16} />}
              onSelect={() => {
                setMenu(null);
                // Through the history, so this can be undone like any other change
                setUndoStack((prev) => [...prev.slice(-29), activeTheme]);
                setRedoStack([]);
                onResetPreset(activeTheme.id);
              }}
            >
              Back to the original
            </MenuItem>
          )}
          {!builtin && (
            <MenuItem
              danger
              icon={<Trash2 size={16} />}
              onSelect={() => {
                setMenu(null);
                setConfirmDelete(true);
              }}
            >
              Delete
            </MenuItem>
          )}
        </Menu>
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={`Delete ${activeTheme.name}?`}
          message={<p>Graviton switches back to a built-in theme.</p>}
          confirmLabel="Delete"
          danger
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false);
            onDeleteCustomTheme(activeTheme.id);
          }}
        />
      )}

      {/* Hidden file picker for JSON import */}
      <input
        ref={fileInputRef}
        type="file"
        accept="application/json,.json"
        className="sr-only"
        onChange={handleImportFile}
      />

      {importOpen && (
        <div className="settings-sheet">
          <textarea
            className={`field-input settings-code${importError ? ' is-invalid' : ''}`}
            rows={4}
            autoFocus
            aria-label="Theme as JSON"
            placeholder="Paste a theme here"
            value={importText}
            onChange={(e) => {
              setImportText(e.target.value);
              setImportError('');
            }}
          />
          {importError && (
            <p className="settings-row-error" role="alert">
              {importError}
            </p>
          )}
          <footer>
            <button type="button" className="btn btn-ghost" onClick={() => fileInputRef.current?.click()}>
              Choose a file
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setImportOpen(false)}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" disabled={!importText.trim()} onClick={handleImportSubmit}>
              Import
            </button>
          </footer>
        </div>
      )}

      {!builtin && (
        <div className="te-meta">
          <Field label="Name">
            {(id) => (
              <input
                id={id}
                type="text"
                className="field-input"
                value={activeTheme.name}
                maxLength={60}
                onChange={(e) => commitChange({ ...activeTheme, name: e.target.value }, 'name')}
                onBlur={() => {
                  if (!activeTheme.name.trim()) commitChange({ ...activeTheme, name: 'My theme' }, 'name');
                }}
              />
            )}
          </Field>
          <SettingsChoice
            label="Made for"
            value={activeTheme.variant}
            options={[
              ['light', 'Light'],
              ['dark', 'Dark'],
            ]}
            onChange={(variant) => commitChange({ ...activeTheme, variant })}
          />
        </div>
      )}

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
              Make the text easier to read
            </span>
          </div>

          <div className="te-pv-md">
            <div className="te-pv-heading" style={{ color: pv.foreground }}>
              Preview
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

      <p className="te-contrast" title="Contrast with what is behind it. 4.5 or more is easy to read.">
        Contrast:{' '}
        {summaryContrasts.map(
          ({ label, badge }) =>
            badge && (
              <span key={label} className={`te-contrast-pill tone-${badge.tone}`}>
                {label} {badge.label}
              </span>
            ),
        )}
      </p>

      <div className="settings-bar te-find">
        <select
          className="field-select"
          aria-label="Which colors"
          value={search.trim() ? 'all' : category}
          onChange={(e) => {
            setSearch('');
            setCategory(e.target.value as TokenCategory);
          }}
        >
          {TOKEN_CATEGORIES.map((cat) => (
            <option key={cat.id} value={cat.id}>
              {cat.label}
            </option>
          ))}
        </select>
        <div className="panel-search">
          <Search size={15} strokeWidth={1.6} aria-hidden="true" />
          <input
            type="text"
            role="searchbox"
            placeholder="Find a color"
            aria-label="Find a color"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button type="button" aria-label="Clear search" onClick={() => setSearch('')}>
              <X size={15} />
            </button>
          )}
        </div>
      </div>

      {(category === 'accent' || category === 'all') && !search.trim() && (
        <div className="settings-bar">
          <span>Hover, pressed and button text colors can follow the accent.</span>
          <button type="button" className="btn btn-ghost" onClick={handleAutoDeriveAccent}>
            Match them
          </button>
        </div>
      )}

      <div className="te-token-list">
        {filteredSpecs.length === 0 ? (
          <p className="panel-hint">No color matches “{search.trim()}”.</p>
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
