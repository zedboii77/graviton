import { useMemo, useState } from 'react';
import { Check, Plus } from 'lucide-react';
import { THEME_PRESETS, type ChatWidth, type ThemePalette } from '@graviton/shared';
import { isBuiltinPreset, isPresetModified, type ThemeStoreState } from '../../lib/theme';
import { DEFAULT_UI_PREFS, type UiPreferences } from '../../lib/ui-prefs';
import { ConfirmDialog } from '../files/ConfirmDialog';
import { ThemeEditor } from '../ThemeEditor';
import { SettingsChoice, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsToggle } from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

export interface AppearanceTabProps {
  themeId: string;
  themes?: ThemePalette[];
  themeStore?: ThemeStoreState;
  onSelectTheme: (id: string) => void;
  onUpdateTheme?: (updated: ThemePalette) => void;
  onDuplicateTheme?: (base: ThemePalette, nameOverride?: string) => void;
  onResetPreset?: (presetId: string) => void;
  onDeleteCustomTheme?: (themeId: string) => void;
  onImportTheme?: (theme: ThemePalette) => void;
  chatWidth: ChatWidth;
  onChatWidthChange: (width: ChatWidth) => void;
  uiPrefs: UiPreferences;
  onChangeUiPrefs: (patch: Partial<UiPreferences>) => void;
  onResetUiPrefs: () => void;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

type Flag = { [K in keyof UiPreferences]: UiPreferences[K] extends boolean ? K : never }[keyof UiPreferences];

const GROUPS: Array<{ title: string; flags: Array<[Flag, string, string]> }> = [
  {
    title: 'Conversation',
    flags: [
      ['autoExpandActivity', 'Open agent activity', 'Show the tools, plan and agents of every turn without a click.'],
      ['autoExpandReasoning', 'Open thinking', 'Show the model’s reasoning without a click.'],
      ['playfulWorkingStatus', 'Playful status messages', 'A bit of humor while the agent works. Off shows plain labels.'],
    ],
  },
  {
    title: 'Top bar and side panel',
    flags: [
      ['showSessionTabs', 'Session tabs', 'Show open sessions as tabs instead of only the current title.'],
      ['showContextUsage', 'Context ring', 'Show how full the context window is.'],
      ['showPanelIcons', 'Side panel icons', 'Keep Changes, Files, Terminal and the rest on the right edge when the panel is closed.'],
    ],
  },
  {
    title: 'Sidebar',
    flags: [
      ['showSidebarQuota', 'Quota', 'How much of your plan is left.'],
      ['showSidebarResources', 'Computer load', 'CPU, memory and disk use of the server.'],
      ['showSidebarTimestamps', 'Session times', 'When each session was last active.'],
      ['showSidebarThemeButton', 'Theme button', 'Switch between light and dark from the sidebar.'],
    ],
  },
];

export function AppearanceTab({
  themeId,
  themes: themesProp,
  themeStore: themeStoreProp,
  onSelectTheme,
  onUpdateTheme,
  onDuplicateTheme,
  onResetPreset,
  onDeleteCustomTheme,
  onImportTheme,
  chatWidth,
  onChatWidthChange,
  uiPrefs,
  onChangeUiPrefs,
  onResetUiPrefs,
  onFeedback,
}: AppearanceTabProps) {
  const [editing, setEditing] = useState(false);
  const [resetting, setResetting] = useState(false);
  const themes = themesProp ?? THEME_PRESETS;
  const themeStore = themeStoreProp ?? { customThemes: [], presetOverrides: {} };
  const active = themes.find((t) => t.id === themeId) ?? themes[0] ?? THEME_PRESETS[0]!;
  const allThemeIds = useMemo(() => new Set(themes.map((t) => t.id)), [themes]);
  const changed =
    chatWidth !== 'standard' ||
    (Object.keys(DEFAULT_UI_PREFS) as Array<keyof UiPreferences>).some((k) => uiPrefs[k] !== DEFAULT_UI_PREFS[k]);

  return (
    <div className="settings-section">
      <SettingsPageHeader title="Appearance" desc="Applies right away, in this browser only." />

      <SettingsGroup
        title="Theme"
        action={
          onUpdateTheme && (
            <button type="button" className="btn btn-ghost" aria-expanded={editing} onClick={() => setEditing((v) => !v)}>
              {editing ? 'Done editing' : `Edit ${active.name}`}
            </button>
          )
        }
      >
        <div
          className="settings-themes"
          role="radiogroup"
          aria-label="Theme"
          data-setting="Theme"
          // Arrow keys move through the group and choose, as in any set of radio buttons.
          onKeyDown={(e) => {
            const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
            if (!step) return;
            e.preventDefault();
            const at = themes.findIndex((t) => t.id === active.id);
            const next = (at + step + themes.length) % themes.length;
            onSelectTheme(themes[next]!.id);
            e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
          }}
        >
          {themes.map((t) => {
            const on = t.id === active.id;
            const custom = !isBuiltinPreset(t.id);
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={on ? 0 : -1}
                onClick={() => onSelectTheme(t.id)}
              >
                <span className="settings-swatch" style={{ background: t.bgCanvas, borderColor: t.border }} aria-hidden="true">
                  <i style={{ background: t.bgSidebar }} />
                  <b style={{ background: t.foreground }} />
                  <b style={{ background: t.mutedForeground }} />
                  <em style={{ background: t.primary }} />
                </span>
                <span>
                  {t.name}
                  {!custom && isPresetModified(t.id, themeStore) && <small> edited</small>}
                </span>
                {on && <Check size={15} strokeWidth={2.2} aria-hidden="true" />}
              </button>
            );
          })}
          {onDuplicateTheme && (
            <button
              type="button"
              className="is-new"
              onClick={() => {
                onDuplicateTheme(active, `${active.name} copy`);
                setEditing(true);
              }}
            >
              <span className="settings-swatch" aria-hidden="true">
                <Plus size={18} strokeWidth={1.6} />
              </span>
              <span>New from {active.name}</span>
            </button>
          )}
        </div>
        {editing && onUpdateTheme && onDuplicateTheme && onResetPreset && onDeleteCustomTheme && onImportTheme && (
          <ThemeEditor
            activeTheme={active}
            themeStore={themeStore}
            allThemeIds={allThemeIds}
            onUpdateTheme={onUpdateTheme}
            onDuplicateTheme={onDuplicateTheme}
            onResetPreset={onResetPreset}
            onDeleteCustomTheme={onDeleteCustomTheme}
            onImportTheme={onImportTheme}
            onFeedback={onFeedback}
          />
        )}
      </SettingsGroup>

      <SettingsGroup title="Size and spacing">
        <SettingsRow label="Text size">
          <SettingsChoice
            label="Text size"
            value={uiPrefs.fontSize}
            options={[['small', 'Small'], ['default', 'Normal'], ['large', 'Large']]}
            onChange={(fontSize) => onChangeUiPrefs({ fontSize })}
          />
        </SettingsRow>
        <SettingsRow label="Chat width" help="How wide messages get on a large screen.">
          <SettingsChoice
            label="Chat width"
            value={chatWidth}
            options={[['standard', 'Normal'], ['wider', 'Wide'], ['full', 'Full']]}
            onChange={onChatWidthChange}
          />
        </SettingsRow>
        <SettingsRow label="Spacing">
          <SettingsChoice
            label="Spacing"
            value={uiPrefs.density}
            options={[['comfortable', 'Comfortable'], ['compact', 'Compact']]}
            onChange={(density) => onChangeUiPrefs({ density })}
          />
        </SettingsRow>
      </SettingsGroup>

      {GROUPS.map((g) => (
        <SettingsGroup key={g.title} title={g.title}>
          {g.flags.map(([key, label, help]) => (
            <SettingsToggle
              key={key}
              label={label}
              help={help}
              checked={uiPrefs[key]}
              onChange={(on) => onChangeUiPrefs({ [key]: on })}
            />
          ))}
        </SettingsGroup>
      ))}

      {changed && (
        <div>
          <button type="button" className="btn btn-ghost" onClick={() => setResetting(true)}>
            Reset to defaults
          </button>
        </div>
      )}
      {resetting && (
        <ConfirmDialog
          title="Reset appearance?"
          message={<p>Sizes and everything you turned on or off go back to how they came. Your themes stay as they are.</p>}
          confirmLabel="Reset"
          onCancel={() => setResetting(false)}
          onConfirm={() => {
            setResetting(false);
            onResetUiPrefs();
            onFeedback({ kind: 'ok', text: 'Appearance is back to its defaults.' });
          }}
        />
      )}
    </div>
  );
}
