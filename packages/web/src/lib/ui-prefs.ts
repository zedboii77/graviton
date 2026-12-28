export type FontSizeScale = 'small' | 'default' | 'large';
export type UiDensity = 'comfortable' | 'compact';

export interface UiPreferences {
  showSessionTabs: boolean;
  showContextUsage: boolean;
  showPanelIcons: boolean;
  showSidebarQuota: boolean;
  showSidebarResources: boolean;
  showSidebarThemeButton: boolean;
  showSidebarTimestamps: boolean;
  autoExpandActivity: boolean;
  autoExpandReasoning: boolean;
  playfulWorkingStatus: boolean;
  fontSize: FontSizeScale;
  density: UiDensity;
}

export const DEFAULT_UI_PREFS: UiPreferences = {
  showSessionTabs: false,
  showContextUsage: true,
  showPanelIcons: true,
  showSidebarQuota: true,
  showSidebarResources: false,
  showSidebarThemeButton: true,
  showSidebarTimestamps: true,
  autoExpandActivity: false,
  autoExpandReasoning: false,
  playfulWorkingStatus: true,
  fontSize: 'default',
  density: 'comfortable',
};

const STORAGE_KEY = 'graviton-ui-prefs';

export function loadUiPreferences(): UiPreferences {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_UI_PREFS };
    const parsed = JSON.parse(raw) as Partial<Record<keyof UiPreferences, unknown>>;
    return {
      showSessionTabs:
        typeof parsed.showSessionTabs === 'boolean'
          ? parsed.showSessionTabs
          : DEFAULT_UI_PREFS.showSessionTabs,
      showContextUsage:
        typeof parsed.showContextUsage === 'boolean'
          ? parsed.showContextUsage
          : DEFAULT_UI_PREFS.showContextUsage,
      showPanelIcons:
        typeof parsed.showPanelIcons === 'boolean'
          ? parsed.showPanelIcons
          : DEFAULT_UI_PREFS.showPanelIcons,
      showSidebarQuota:
        typeof parsed.showSidebarQuota === 'boolean'
          ? parsed.showSidebarQuota
          : DEFAULT_UI_PREFS.showSidebarQuota,
      showSidebarResources:
        typeof parsed.showSidebarResources === 'boolean'
          ? parsed.showSidebarResources
          : DEFAULT_UI_PREFS.showSidebarResources,
      showSidebarThemeButton:
        typeof parsed.showSidebarThemeButton === 'boolean'
          ? parsed.showSidebarThemeButton
          : DEFAULT_UI_PREFS.showSidebarThemeButton,
      showSidebarTimestamps:
        typeof parsed.showSidebarTimestamps === 'boolean'
          ? parsed.showSidebarTimestamps
          : DEFAULT_UI_PREFS.showSidebarTimestamps,
      autoExpandActivity:
        typeof parsed.autoExpandActivity === 'boolean'
          ? parsed.autoExpandActivity
          : DEFAULT_UI_PREFS.autoExpandActivity,
      autoExpandReasoning:
        typeof parsed.autoExpandReasoning === 'boolean'
          ? parsed.autoExpandReasoning
          : DEFAULT_UI_PREFS.autoExpandReasoning,
      playfulWorkingStatus:
        typeof parsed.playfulWorkingStatus === 'boolean'
          ? parsed.playfulWorkingStatus
          : DEFAULT_UI_PREFS.playfulWorkingStatus,
      fontSize:
        parsed.fontSize === 'small' || parsed.fontSize === 'default' || parsed.fontSize === 'large'
          ? parsed.fontSize
          : DEFAULT_UI_PREFS.fontSize,
      density:
        parsed.density === 'comfortable' || parsed.density === 'compact'
          ? parsed.density
          : DEFAULT_UI_PREFS.density,
    };
  } catch {
    return { ...DEFAULT_UI_PREFS };
  }
}

export function saveUiPreferences(prefs: UiPreferences): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function applyUiPreferencesToDom(prefs: UiPreferences): void {
  const root = document.documentElement;
  root.setAttribute('data-font-size', prefs.fontSize);
  root.setAttribute('data-density', prefs.density);
}
