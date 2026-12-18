import type React from 'react';
import type {
  AccountProfileSummary,
  AntigravityAuthMethod,
  AntigravityCliSettings,
  ChatWidth,
  OpenAiModelConfig,
  OpenAiProviderPublicConfig,
  OpenAiSystemPromptConfig,
  OpenAiWebSearchProvider,
  RuntimeStatus,
  ThemePalette,
  UpdatesStatus,
  WorkspaceProject,
} from '@graviton/shared';
import type { ThemeStoreState } from '../../lib/theme';
import type { UiPreferences } from '../../lib/ui-prefs';

export type SettingsTab =
  | 'account'
  | 'providers'
  | 'cli'
  | 'compaction'
  | 'subagents'
  | 'workspaces'
  | 'customization'
  | 'runtime';

export interface SettingsFeedback {
  kind: 'ok' | 'err';
  text: string;
}

export interface OpenAiProviderDraftPayload {
  enabled?: boolean;
  name?: string;
  baseUrl?: string;
  model?: string;
  models?: string[];
  modelCatalog?: OpenAiModelConfig[];
  autoFetchModels?: boolean;
  fastModel?: string;
  apiKey?: string;
  maxTokens?: number | null;
  sendReasoningEffort?: boolean;
  systemPrompt?: OpenAiSystemPromptConfig | null;
  webSearch?: {
    provider?: OpenAiWebSearchProvider;
    baseUrl?: string;
    apiKey?: string;
  };
  activate?: boolean;
}

export interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  onClose: () => void;
  runtime: RuntimeStatus | null;
  onRuntimeChange?: (runtime: RuntimeStatus) => void;
  updatesStatus?: UpdatesStatus | null;
  onUpdatesStatusChange?: (status: UpdatesStatus) => void;
  cliSettings: AntigravityCliSettings;
  workspaces: WorkspaceProject[];
  hasGeminiApiKey?: boolean;
  authMethod?: AntigravityAuthMethod;
  gcpProject?: string;
  gcpLocation?: string;
  openaiProvider?: OpenAiProviderPublicConfig;
  onSaveGeminiApiKey?: (apiKey: string) => Promise<void>;
  onSelectAuthMethod?: (method: AntigravityAuthMethod) => Promise<void>;
  onSaveGcp?: (project: string, location: string) => Promise<void>;
  onSaveOpenAiProvider?: (
    payload: OpenAiProviderDraftPayload,
  ) => Promise<OpenAiProviderPublicConfig | void>;
  onSaveAgyBin: (agyBin?: string) => Promise<void>;
  /** Called after a remote Google sign-in finishes so runtime status can be refreshed. */
  onSignedIn?: () => Promise<void> | void;
  onCreateProfile?: (name: string) => Promise<AccountProfileSummary>;
  onActivateProfile?: (profileId: string) => Promise<void>;
  onLogoutProfile?: (profileId: string) => Promise<void>;
  onRenameProfile?: (profileId: string, name: string) => Promise<void>;
  onDeleteProfile?: (profileId: string) => Promise<void>;
  onSaveCliSettings: (settings: AntigravityCliSettings) => Promise<void>;
  onAddWorkspace: (path: string, name?: string) => Promise<void>;
  onRemoveWorkspace: (id: string) => Promise<void>;
  onBrowseWorkspace?: () => void;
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
}

export interface SettingsNavItemMeta {
  id: SettingsTab;
  label: string;
  icon: React.ReactNode;
  keywords: string;
}

export interface SettingsNavGroupMeta {
  heading: string;
  items: SettingsNavItemMeta[];
}

export const SETTINGS_TAB_LABELS: Record<SettingsTab, string> = {
  account: 'Account',
  providers: 'Custom Provider',
  cli: 'Agent & Tools',
  compaction: 'Auto-Compaction',
  subagents: 'Subagents',
  workspaces: 'Workspaces',
  customization: 'Appearance',
  runtime: 'CLI & Runtime',
};
