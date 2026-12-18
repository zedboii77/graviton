import { useMemo, useState } from 'react';
import { Check, Palette, Pencil, Plus, RotateCcw } from 'lucide-react';
import {
  THEME_PRESETS,
  type ChatWidth,
  type ThemePalette,
} from '@graviton/shared';
import { isBuiltinPreset, isPresetModified, type ThemeStoreState } from '../../lib/theme';
import type { FontSizeScale, UiDensity, UiPreferences } from '../../lib/ui-prefs';
import { ThemeEditor } from '../ThemeEditor';
import {
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from './SettingsPrimitives';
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
  const [themeEditorOpen, setThemeEditorOpen] = useState(true);
  const availableThemes = themesProp ?? THEME_PRESETS;
  const effectiveThemeStore = themeStoreProp ?? { customThemes: [], presetOverrides: {} };
  const activeTheme = useMemo(
    () => availableThemes.find((t) => t.id === themeId) ?? availableThemes[0] ?? THEME_PRESETS[0],
    [availableThemes, themeId],
  );
  const allThemeIds = useMemo(() => new Set(availableThemes.map((t) => t.id)), [availableThemes]);

  return (
    <div className="settings-section">
      <SettingsPageHeader
        title="Appearance"
        desc="Theme palette, typography, and layout preferences. Changes apply immediately."
        action={
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              onResetUiPrefs();
              onFeedback({ kind: 'ok', text: 'Layout and display settings restored to defaults.' });
            }}
          >
            <RotateCcw size={14} />
            <span>Reset defaults</span>
          </button>
        }
      />

      <SettingsGroup
        title="Color theme"
        desc="Sets interface surfaces, text colors, accents, and code syntax colors."
        action={
          onDuplicateTheme ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                onDuplicateTheme(activeTheme, `${activeTheme.name} Custom`);
                setThemeEditorOpen(true);
                onFeedback({
                  kind: 'ok',
                  text: `Created a custom theme based on "${activeTheme.name}".`,
                });
              }}
            >
              <Plus size={14} />
              <span>New theme</span>
            </button>
          ) : undefined
        }
      >
        <div className="settings-theme-grid" role="radiogroup" aria-label="Color theme">
          {availableThemes.map((t) => {
            const active = t.id === themeId;
            const custom = !isBuiltinPreset(t.id);
            const modified = !custom && isPresetModified(t.id, effectiveThemeStore);
            return (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`settings-theme-card${active ? ' active' : ''}`}
                onClick={() => onSelectTheme(t.id)}
              >
                <div
                  className="settings-theme-preview"
                  style={{ background: t.bgCanvas, borderColor: t.border }}
                >
                  <span
                    className="settings-theme-preview-sidebar"
                    style={{ background: t.bgSidebar, borderColor: t.border }}
                  />
                  <span className="settings-theme-preview-main">
                    <span
                      className="settings-theme-preview-line"
                      style={{ background: t.foreground }}
                    />
                    <span
                      className="settings-theme-preview-pill"
                      style={{ background: t.primary }}
                    />
                  </span>
                </div>
                <div className="settings-theme-meta">
                  <span className="settings-theme-name">{t.name}</span>
                  <span className="settings-theme-tag">
                    {custom && <span className="settings-theme-badge">Custom</span>}
                    {modified && <span className="settings-theme-badge">Edited</span>}
                    {!custom && !modified && (active ? <Check size={13} /> : t.variant)}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      {onUpdateTheme && onDuplicateTheme && onResetPreset && onDeleteCustomTheme && onImportTheme && (
        <SettingsGroup
          title="Theme editor"
          desc="Customize every text color, surface, accent, border, status, diff, and syntax token live."
          action={
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setThemeEditorOpen((o) => !o)}
              aria-expanded={themeEditorOpen}
            >
              <Pencil size={13} />
              <span>{themeEditorOpen ? 'Hide editor' : 'Edit palette'}</span>
            </button>
          }
        >
          {themeEditorOpen ? (
            <ThemeEditor
              activeTheme={activeTheme}
              themeStore={effectiveThemeStore}
              allThemeIds={allThemeIds}
              onUpdateTheme={onUpdateTheme}
              onDuplicateTheme={onDuplicateTheme}
              onResetPreset={onResetPreset}
              onDeleteCustomTheme={onDeleteCustomTheme}
              onImportTheme={onImportTheme}
              onFeedback={onFeedback}
            />
          ) : (
            <div className="settings-row">
              <div className="settings-row-text">
                <div className="settings-row-label">Editing &ldquo;{activeTheme.name}&rdquo;</div>
                <div className="settings-row-help">
                  Open the theme editor to tweak all text colors, surfaces, accents, syntax highlighting, or import/export JSON.
                </div>
              </div>
              <div className="settings-row-control">
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setThemeEditorOpen(true)}
                >
                  <Palette size={14} />
                  <span>Customize colors</span>
                </button>
              </div>
            </div>
          )}
        </SettingsGroup>
      )}

      <SettingsGroup
        title="Reading & density"
        desc="Tune typography scale, conversation column width, and vertical rhythm."
      >
        <SettingsRow
          label="Text size"
          help="Scales interface and conversation typography."
        >
          <div className="settings-segmented" role="group" aria-label="Text size">
            {(
              [
                ['small', 'Small'],
                ['default', 'Default'],
                ['large', 'Large'],
              ] as Array<[FontSizeScale, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={uiPrefs.fontSize === val ? 'active' : ''}
                aria-pressed={uiPrefs.fontSize === val}
                onClick={() => onChangeUiPrefs({ fontSize: val })}
              >
                {label}
              </button>
            ))}
          </div>
        </SettingsRow>

        <SettingsRow
          label="Chat width"
          help="Maximum width of messages and composer on wide screens."
        >
          <div className="settings-segmented" role="group" aria-label="Chat width">
            {(
              [
                ['standard', 'Standard'],
                ['wider', 'Wider'],
                ['full', 'Full'],
              ] as Array<[ChatWidth, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={chatWidth === val ? 'active' : ''}
                aria-pressed={chatWidth === val}
                onClick={() => onChatWidthChange(val)}
              >
                {label}
              </button>
            ))}
          </div>
        </SettingsRow>

        <SettingsRow
          label="Interface density"
          help="Compact trims spacing in the sidebar, top bar, and timeline."
        >
          <div className="settings-segmented" role="group" aria-label="Interface density">
            {(
              [
                ['comfortable', 'Comfortable'],
                ['compact', 'Compact'],
              ] as Array<[UiDensity, string]>
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                className={uiPrefs.density === val ? 'active' : ''}
                aria-pressed={uiPrefs.density === val}
                onClick={() => onChangeUiPrefs({ density: val })}
              >
                {label}
              </button>
            ))}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Conversation timeline"
        desc="Control whether agent activity folds and reasoning blocks expand automatically."
      >
        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Auto-expand agent activity</div>
            <div className="settings-row-help">
              Automatically open each turn&rsquo;s agent activity fold (tools, subagents, plan, and thinking) instead of keeping it collapsed.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.autoExpandActivity}
              onChange={(e) =>
                onChangeUiPrefs({ autoExpandActivity: e.target.checked })
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Auto-expand reasoning blocks</div>
            <div className="settings-row-help">
              Automatically expand thinking and reasoning blocks inside activity folds, reasoning-only turns, and worker inspectors.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.autoExpandReasoning}
              onChange={(e) =>
                onChangeUiPrefs({ autoExpandReasoning: e.target.checked })
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Playful working status</div>
            <div className="settings-row-help">
              Show rotating humorous status messages above the composer while agents are working. Turn off for concise factual labels.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.playfulWorkingStatus}
              onChange={(e) =>
                onChangeUiPrefs({ playfulWorkingStatus: e.target.checked })
              }
            />
          </div>
        </label>
      </SettingsGroup>

      <SettingsGroup
        title="Top bar & panels"
        desc="Choose which chrome controls remain visible while chatting."
      >
        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Session tabs</div>
            <div className="settings-row-help">
              Show open sessions as tabs in the top bar instead of only the active title.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showSessionTabs}
              onChange={(e) => onChangeUiPrefs({ showSessionTabs: e.target.checked })}
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Context usage ring</div>
            <div className="settings-row-help">
              Display live context window fill percentage in the top bar.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showContextUsage}
              onChange={(e) => onChangeUiPrefs({ showContextUsage: e.target.checked })}
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Right utility rail</div>
            <div className="settings-row-help">
              Show the vertical icon rail for Context, Files, Terminal, and Notes.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showSideRail}
              onChange={(e) => onChangeUiPrefs({ showSideRail: e.target.checked })}
            />
          </div>
        </label>
      </SettingsGroup>

      <SettingsGroup
        title="Sidebar"
        desc="Control extra metadata and shortcuts inside the left sidebar."
      >
        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Plan quota &amp; account switcher</div>
            <div className="settings-row-help">
              Show the Antigravity usage meter above the sidebar footer.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showSidebarQuota}
              onChange={(e) => onChangeUiPrefs({ showSidebarQuota: e.target.checked })}
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">System resource monitor</div>
            <div className="settings-row-help">
              Show live host CPU, RAM, and storage usage in the sidebar.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showSidebarResources}
              onChange={(e) =>
                onChangeUiPrefs({ showSidebarResources: e.target.checked })
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Session timestamps</div>
            <div className="settings-row-help">
              Show relative last-active times (e.g. 5m ago) on each session row.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showSidebarTimestamps}
              onChange={(e) =>
                onChangeUiPrefs({ showSidebarTimestamps: e.target.checked })
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Sidebar theme shortcut</div>
            <div className="settings-row-help">
              Show the quick palette picker button in the sidebar footer.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              checked={uiPrefs.showSidebarThemeButton}
              onChange={(e) =>
                onChangeUiPrefs({ showSidebarThemeButton: e.target.checked })
              }
            />
          </div>
        </label>
      </SettingsGroup>
    </div>
  );
}
