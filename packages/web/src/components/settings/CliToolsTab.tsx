import React, { useState } from 'react';
import {
  Check,
  Code2,
  Pencil,
  Plus,
  Trash2,
  Unplug,
  X,
} from 'lucide-react';
import type {
  AntigravityCliSettings,
  RuntimeStatus,
  ToolPermissionPreset,
} from '@graviton/shared';
import {
  InlineConfirmButton,
  SettingsActionBar,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

const PERMISSION_LABELS: Record<ToolPermissionPreset, string> = {
  'request-review': 'Ask for review',
  'proceed-in-sandbox': 'Proceed in sandbox',
  'always-proceed': 'Always proceed (Turbo)',
  strict: 'Strict',
};

const TOOL_PERMISSION_PRESETS: ToolPermissionPreset[] = [
  'request-review',
  'proceed-in-sandbox',
  'always-proceed',
  'strict',
];

export interface McpServerEntry {
  command?: string;
  args?: string[];
  url?: string;
  httpUrl?: string;
  serverUrl?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  disabled?: boolean;
  enabled?: boolean;
  [key: string]: unknown;
}

export function getMcpServerMap(settings: AntigravityCliSettings): Record<string, McpServerEntry> {
  const raw = settings.mcpServers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, McpServerEntry>;
}

/**
 * Split an argument string into tokens. Supports single quotes (literal) and
 * double quotes with `\"` / `\\` escapes, so it round-trips with `formatShellArgs`.
 * Empty quoted tokens (`""`) are preserved as empty-string args.
 */
export function splitShellArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        current += raw[i + 1];
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (inToken) {
    tokens.push(current);
  }
  return tokens;
}

/** Format args so that `splitShellArgs(formatShellArgs(args))` returns the same strings. */
export function formatShellArgs(args: unknown): string {
  if (!Array.isArray(args)) return '';
  return args
    .filter((a): a is string => typeof a === 'string')
    .map((a) =>
      /^[^\s"'\\]+$/.test(a) ? a : `"${a.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
    )
    .join(' ');
}

function formatKeyValueLines(obj: unknown, sep: '=' | ': '): string {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  return Object.entries(obj as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => `${k}${sep}${String(v)}`)
    .join('\n');
}

interface ParsedKeyValues {
  values?: Record<string, string>;
  /** First non-empty line that is not a valid KEY=VALUE / Header: value pair. */
  badLine?: string;
}

function parseKeyValueLines(raw: string, mode: 'env' | 'headers'): ParsedKeyValues {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const colIdx = mode === 'headers' ? trimmed.indexOf(':') : -1;
    const splitIdx =
      colIdx > 0 && (eqIdx < 0 || colIdx < eqIdx) ? colIdx : eqIdx;
    const key = splitIdx > 0 ? trimmed.slice(0, splitIdx).trim() : '';
    if (!key) return { badLine: trimmed };
    out[key] = trimmed.slice(splitIdx + 1).trim();
  }
  return Object.keys(out).length > 0 ? { values: out } : {};
}

function describeBadLine(mode: 'env' | 'headers', line: string): string {
  const shown = line.length > 40 ? `${line.slice(0, 40)}…` : line;
  return mode === 'headers'
    ? `"${shown}" is not a valid header. Use "Header: value" (one per line).`
    : `"${shown}" is not a valid env var. Use KEY=VALUE (one per line).`;
}

const MCP_URL_KEYS = ['url', 'httpUrl', 'serverUrl'] as const;
type McpUrlKey = (typeof MCP_URL_KEYS)[number];

function getEntryUrlKey(entry: McpServerEntry): McpUrlKey | undefined {
  return MCP_URL_KEYS.find((k) => typeof entry[k] === 'string' && Boolean(entry[k]));
}

function getEntryUrl(entry: McpServerEntry): string | undefined {
  const key = getEntryUrlKey(entry);
  return key ? (entry[key] as string) : undefined;
}

/** Snapshot of an MCP entry when inline editing began, used to leave untouched fields as-is. */
export interface McpEditOriginal {
  transport: 'stdio' | 'http';
  urlKey?: McpUrlKey;
  argsText: string;
  extraText: string;
}

/**
 * Transient Agent & Tools form state (add rows + inline MCP editor). Held by the
 * modal so it survives tab switches and counts toward the unsaved-changes guard.
 */
export interface CliToolsUiState {
  newAllowRule: string;
  newDenyRule: string;
  newMcpName: string;
  newMcpTransport: 'stdio' | 'http';
  newMcpCommandOrUrl: string;
  newMcpArgs: string;
  newMcpExtra: string;
  newMcpError: string | null;
  editingMcpName: string | null;
  editTransport: 'stdio' | 'http';
  editTarget: string;
  editArgs: string;
  editExtra: string;
  editError: string | null;
  editOriginal: McpEditOriginal | null;
}

export const EMPTY_CLI_TOOLS_UI_STATE: CliToolsUiState = {
  newAllowRule: '',
  newDenyRule: '',
  newMcpName: '',
  newMcpTransport: 'stdio',
  newMcpCommandOrUrl: '',
  newMcpArgs: '',
  newMcpExtra: '',
  newMcpError: null,
  editingMcpName: null,
  editTransport: 'stdio',
  editTarget: '',
  editArgs: '',
  editExtra: '',
  editError: null,
  editOriginal: null,
};

/** True when the user has typed into an add row or has an MCP edit open but not applied. */
export function isCliToolsUiPending(ui: CliToolsUiState): boolean {
  return Boolean(
    ui.editingMcpName !== null ||
      ui.newAllowRule.trim() ||
      ui.newDenyRule.trim() ||
      ui.newMcpName.trim() ||
      ui.newMcpCommandOrUrl.trim() ||
      ui.newMcpArgs.trim() ||
      ui.newMcpExtra.trim(),
  );
}

export interface CliToolsTabProps {
  runtime: RuntimeStatus | null;
  cliSettings: AntigravityCliSettings;
  draftSettings: AntigravityCliSettings;
  onChangeDraftSettings: React.Dispatch<React.SetStateAction<AntigravityCliSettings>>;
  rawJsonMode: boolean;
  onChangeRawJsonMode: (next: boolean) => void;
  rawJsonText: string;
  onChangeRawJsonText: (next: string) => void;
  jsonError: string | null;
  onChangeJsonError: (next: string | null) => void;
  cliDirty: boolean;
  uiState: CliToolsUiState;
  onChangeUiState: React.Dispatch<React.SetStateAction<CliToolsUiState>>;
  onSaveCliSettings: (settings: AntigravityCliSettings) => Promise<void>;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

export function CliToolsTab({
  runtime,
  cliSettings,
  draftSettings,
  onChangeDraftSettings,
  rawJsonMode,
  onChangeRawJsonMode,
  rawJsonText,
  onChangeRawJsonText,
  jsonError,
  onChangeJsonError,
  cliDirty,
  uiState,
  onChangeUiState,
  onSaveCliSettings,
  onFeedback,
}: CliToolsTabProps) {
  const patchUi = (patch: Partial<CliToolsUiState>) =>
    onChangeUiState((prev) => ({ ...prev, ...patch }));
  const {
    newAllowRule,
    newDenyRule,
    newMcpName,
    newMcpTransport,
    newMcpCommandOrUrl,
    newMcpArgs,
    newMcpExtra,
    newMcpError,
    editingMcpName,
    editTransport,
    editTarget,
    editArgs,
    editExtra,
    editError,
    editOriginal,
  } = uiState;
  const setNewAllowRule = (v: string) => patchUi({ newAllowRule: v });
  const setNewDenyRule = (v: string) => patchUi({ newDenyRule: v });
  const setNewMcpArgs = (v: string) => patchUi({ newMcpArgs: v });
  const setNewMcpExtra = (v: string) => patchUi({ newMcpExtra: v, newMcpError: null });
  const setEditArgs = (v: string) => patchUi({ editArgs: v });
  const setEditExtra = (v: string) => patchUi({ editExtra: v, editError: null });
  const cancelEditMcp = () =>
    patchUi({ editingMcpName: null, editError: null, editOriginal: null });

  const [cliBusy, setCliBusy] = useState(false);

  const pendingEditMessage = (name: string) =>
    `Apply or cancel your edit to MCP server "${name}" first.`;

  const toggleRawMode = () => {
    if (!rawJsonMode) {
      if (editingMcpName !== null) {
        onFeedback({ kind: 'err', text: pendingEditMessage(editingMcpName) });
        return;
      }
      onChangeRawJsonText(JSON.stringify(draftSettings, null, 2));
      onChangeJsonError(null);
      onChangeRawJsonMode(true);
    } else {
      try {
        const parsed = JSON.parse(rawJsonText) as AntigravityCliSettings;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          onChangeJsonError('Settings root must be a JSON object');
          return;
        }
        onChangeDraftSettings(parsed);
        onChangeJsonError(null);
        onChangeRawJsonMode(false);
      } catch (err) {
        onChangeJsonError(err instanceof Error ? err.message : 'Invalid JSON');
      }
    }
  };

  const handleRawJsonChange = (value: string) => {
    onChangeRawJsonText(value);
    try {
      const parsed = JSON.parse(value) as AntigravityCliSettings;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        onChangeJsonError('Settings root must be a JSON object');
      } else {
        onChangeJsonError(null);
      }
    } catch (err) {
      onChangeJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax');
    }
  };

  const addPermissionRule = (kind: 'allow' | 'deny') => {
    const raw = (kind === 'allow' ? newAllowRule : newDenyRule).trim();
    if (!raw) return;
    onChangeDraftSettings((prev) => {
      const existing = prev.permissions?.[kind] ?? [];
      if (existing.includes(raw)) return prev;
      return {
        ...prev,
        permissions: {
          ...prev.permissions,
          [kind]: [...existing, raw],
        },
      };
    });
    if (kind === 'allow') setNewAllowRule('');
    else setNewDenyRule('');
  };

  const removePermissionRule = (kind: 'allow' | 'deny', rule: string) => {
    onChangeDraftSettings((prev) => ({
      ...prev,
      permissions: {
        ...prev.permissions,
        [kind]: (prev.permissions?.[kind] ?? []).filter((r) => r !== rule),
      },
    }));
  };

  const handleAddMcp = () => {
    const name = newMcpName.trim();
    const target = newMcpCommandOrUrl.trim();
    if (!name || !target) return;
    const currentMap = getMcpServerMap(draftSettings);
    const lowered = name.toLowerCase();
    const clash = Object.keys(currentMap).find((k) => k.toLowerCase() === lowered);
    if (clash !== undefined) {
      patchUi({
        newMcpError: `An MCP server named "${clash}" already exists. Edit it below or pick a unique name.`,
      });
      return;
    }
    const extraMode = newMcpTransport === 'http' ? 'headers' : 'env';
    const { values: extraParsed, badLine } = parseKeyValueLines(newMcpExtra, extraMode);
    if (badLine !== undefined) {
      patchUi({ newMcpError: describeBadLine(extraMode, badLine) });
      return;
    }
    const nextEntry: McpServerEntry =
      newMcpTransport === 'http'
        ? { url: target, ...(extraParsed ? { headers: extraParsed } : {}) }
        : {
            command: target,
            args: splitShellArgs(newMcpArgs),
            ...(extraParsed ? { env: extraParsed } : {}),
          };
    onChangeDraftSettings((prev) => ({
      ...prev,
      mcpServers: { ...getMcpServerMap(prev), [name]: nextEntry },
    }));
    patchUi({
      newMcpName: '',
      newMcpCommandOrUrl: '',
      newMcpArgs: '',
      newMcpExtra: '',
      newMcpError: null,
    });
  };

  const startEditMcp = (name: string, entry: McpServerEntry) => {
    const urlKey = getEntryUrlKey(entry);
    const url = getEntryUrl(entry);
    const transport: 'stdio' | 'http' = url ? 'http' : 'stdio';
    const argsText = formatShellArgs(entry.args);
    const extraText =
      transport === 'http'
        ? formatKeyValueLines(entry.headers, ': ')
        : formatKeyValueLines(entry.env, '=');
    patchUi({
      editingMcpName: name,
      editTransport: transport,
      editTarget: url ?? (typeof entry.command === 'string' ? entry.command : ''),
      editArgs: argsText,
      editExtra: extraText,
      editError: null,
      editOriginal: { transport, urlKey, argsText, extraText },
    });
  };

  const changeEditTransport = (next: 'stdio' | 'http') => {
    // Env vars and headers are not interchangeable; restore the original text only
    // when switching back to the transport the entry started with.
    patchUi({
      editTransport: next,
      editExtra: editOriginal && editOriginal.transport === next ? editOriginal.extraText : '',
      editError: null,
    });
  };

  const saveEditMcp = (name: string) => {
    const target = editTarget.trim();
    if (!target) {
      patchUi({
        editError: editTransport === 'http' ? 'Server URL is required.' : 'Command is required.',
      });
      return;
    }
    const orig = editOriginal;
    const sameTransport = orig?.transport === editTransport;
    // Fields the user did not touch are left exactly as stored (preserves non-string
    // values, exotic quoting, and the original URL key such as httpUrl/serverUrl).
    const extraUnchanged = sameTransport && orig?.extraText === editExtra;
    const argsUnchanged = sameTransport && orig?.argsText === editArgs;
    const extraMode = editTransport === 'http' ? 'headers' : 'env';
    const parsedExtra = extraUnchanged ? {} : parseKeyValueLines(editExtra, extraMode);
    if (parsedExtra.badLine !== undefined) {
      patchUi({ editError: describeBadLine(extraMode, parsedExtra.badLine) });
      return;
    }
    const extraParsed = parsedExtra.values;
    onChangeDraftSettings((prev) => {
      const nextMap = { ...getMcpServerMap(prev) };
      const current = nextMap[name];
      if (!current) return prev;
      const existing: McpServerEntry = { ...current };
      if (editTransport === 'http') {
        const urlKey: McpUrlKey = (sameTransport && orig?.urlKey) || 'url';
        delete existing.command;
        delete existing.args;
        delete existing.env;
        for (const k of MCP_URL_KEYS) {
          if (k !== urlKey) delete existing[k];
        }
        existing[urlKey] = target;
        if (!extraUnchanged) {
          if (extraParsed) existing.headers = extraParsed;
          else delete existing.headers;
        }
      } else {
        for (const k of MCP_URL_KEYS) delete existing[k];
        delete existing.headers;
        existing.command = target;
        if (!argsUnchanged) existing.args = splitShellArgs(editArgs);
        if (!extraUnchanged) {
          if (extraParsed) existing.env = extraParsed;
          else delete existing.env;
        }
      }
      nextMap[name] = existing;
      return { ...prev, mcpServers: nextMap };
    });
    cancelEditMcp();
  };

  const handleSaveCliSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    onFeedback(null);
    if (!rawJsonMode && editingMcpName !== null) {
      onFeedback({ kind: 'err', text: pendingEditMessage(editingMcpName) });
      return;
    }
    if (!rawJsonMode && isCliToolsUiPending(uiState)) {
      onFeedback({
        kind: 'err',
        text: 'You have text in an Add field that was not added yet. Click Add (or clear it) before saving.',
      });
      return;
    }
    let payload: AntigravityCliSettings = draftSettings;
    if (rawJsonMode) {
      try {
        const parsed = JSON.parse(rawJsonText) as AntigravityCliSettings;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          onChangeJsonError('Settings root must be a JSON object');
          return;
        }
        payload = parsed;
        if (
          !Object.prototype.hasOwnProperty.call(parsed, 'mcpServers') &&
          Object.keys(getMcpServerMap(cliSettings)).length > 0
        ) {
          payload = { ...parsed, mcpServers: {} };
        }
      } catch (err) {
        onChangeJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax');
        return;
      }
    }

    setCliBusy(true);
    try {
      await onSaveCliSettings(payload);
      onChangeDraftSettings(payload);
      onChangeRawJsonText(JSON.stringify(payload, null, 2));
      cancelEditMcp();
      onFeedback({ kind: 'ok', text: 'Agent & tool settings saved.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save CLI settings',
      });
    } finally {
      setCliBusy(false);
    }
  };

  const renderRuleGroup = (kind: 'allow' | 'deny') => {
    const value = kind === 'allow' ? newAllowRule : newDenyRule;
    const setValue = kind === 'allow' ? setNewAllowRule : setNewDenyRule;
    const rules = draftSettings.permissions?.[kind] ?? [];
    return (
      <SettingsRow
        stacked
        label={kind === 'allow' ? 'Always allow' : 'Always block'}
        help={
          kind === 'allow'
            ? 'Commands that run without prompting for approval.'
            : 'Commands the agent is never allowed to run.'
        }
      >
        <div className="cli-rule-input-row">
          <input
            type="text"
            className="field-input"
            placeholder={kind === 'allow' ? 'e.g. Bash(npm test)' : 'e.g. Bash(rm -rf *)'}
            aria-label={kind === 'allow' ? 'Allow rule' : 'Block rule'}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addPermissionRule(kind);
              }
            }}
          />
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!value.trim()}
            onClick={() => addPermissionRule(kind)}
          >
            <Plus size={14} />
            <span>Add</span>
          </button>
        </div>
        {rules.length > 0 && (
          <ul className="cli-rule-list">
            {rules.map((rule) => (
              <li key={rule} className="cli-rule-item">
                <code>{rule}</code>
                <button
                  type="button"
                  className="icon-btn xs"
                  onClick={() => removePermissionRule(kind, rule)}
                  aria-label={`Remove ${kind} rule ${rule}`}
                >
                  <X size={13} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </SettingsRow>
    );
  };

  const mcpEntries = Object.entries(getMcpServerMap(draftSettings));

  // Enter inside MCP inputs must not submit the outer settings form.
  const submitAddOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (newMcpName.trim() && newMcpCommandOrUrl.trim()) handleAddMcp();
  };
  const applyEditOnEnter = (e: React.KeyboardEvent<HTMLInputElement>, name: string) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    saveEditMcp(name);
  };

  return (
    <form className="settings-section" onSubmit={(e) => void handleSaveCliSettings(e)}>
      <SettingsPageHeader
        title="Agent & Tools"
        desc={
          <code className="settings-inline-code">
            {runtime?.settingsPath ?? 'agy profile settings.json'}
          </code>
        }
        action={
          <button type="button" className="btn btn-ghost" onClick={toggleRawMode}>
            <Code2 size={14} />
            <span>{rawJsonMode ? 'Back to form' : 'Edit as JSON'}</span>
          </button>
        }
      />

      {rawJsonMode ? (
        <div className="cli-raw-editor">
          <textarea
            className="field-input cli-raw-textarea"
            rows={18}
            value={rawJsonText}
            onChange={(e) => handleRawJsonChange(e.target.value)}
            spellCheck={false}
            aria-label="Raw settings JSON"
          />
          {jsonError && <div className="cli-json-error" role="alert">{jsonError}</div>}
        </div>
      ) : (
        <>
          <SettingsGroup
            title="Behavior & safety"
            desc="Default permissions, reply detail, and workspace boundaries for new runs."
          >
            <SettingsRow
              label="Tool permissions"
              help="When the agent should ask before running tools."
            >
              <select
                className="field-select"
                aria-label="Tool permissions"
                value={draftSettings.toolPermission ?? 'request-review'}
                onChange={(e) =>
                  onChangeDraftSettings((prev) => ({
                    ...prev,
                    toolPermission: e.target.value as ToolPermissionPreset,
                  }))
                }
              >
                {TOOL_PERMISSION_PRESETS.map((preset) => (
                  <option key={preset} value={preset}>
                    {PERMISSION_LABELS[preset]}
                  </option>
                ))}
              </select>
            </SettingsRow>
            <SettingsRow
              label="Default agent mode"
              help={
                <>
                  Default execution mode (<code>agentMode</code>) used by agy CLI/ACP when a session starts.
                </>
              }
            >
              <select
                className="field-select"
                aria-label="Default agent mode"
                value={draftSettings.agentMode ?? ''}
                onChange={(e) => {
                  const nextVal = e.target.value as AntigravityCliSettings['agentMode'];
                  onChangeDraftSettings((prev) => {
                    const next = { ...prev };
                    if (nextVal) next.agentMode = nextVal;
                    else delete next.agentMode;
                    return next;
                  });
                }}
              >
                <option value="">CLI default</option>
                <option value="default">Ask (default)</option>
                <option value="accept-edits">Accept edits</option>
                <option value="auto">Auto</option>
                <option value="plan">Plan</option>
              </select>
            </SettingsRow>
            <SettingsRow
              label="Verbosity"
              help="How much detail agent responses include."
            >
              <select
                className="field-select"
                aria-label="Verbosity"
                value={draftSettings.verbosity ?? 'medium'}
                onChange={(e) =>
                  onChangeDraftSettings((prev) => ({
                    ...prev,
                    verbosity: e.target.value as 'low' | 'medium' | 'high',
                  }))
                }
              >
                <option value="low">Low</option>
                <option value="medium">Medium</option>
                <option value="high">High</option>
              </select>
            </SettingsRow>
            <label className="settings-row">
              <div className="settings-row-text">
                <div className="settings-row-label">Access files outside workspace</div>
                <div className="settings-row-help">
                  Off by default. Enable when tasks need files outside the workspace root (agy 1.5.16+ still applies permission checks and also supports per-session <code>additionalDirectories</code>).
                </div>
              </div>
              <div className="settings-row-control">
                <input
                  type="checkbox"
                  className="gc-switch"
                  checked={Boolean(draftSettings.allowNonWorkspaceAccess)}
                  onChange={(e) =>
                    onChangeDraftSettings((prev) => ({
                      ...prev,
                      allowNonWorkspaceAccess: e.target.checked,
                    }))
                  }
                />
              </div>
            </label>
            <label className="settings-row">
              <div className="settings-row-text">
                <div className="settings-row-label">Use AI credits for quota overages</div>
                <div className="settings-row-help">
                  Official Antigravity fallback (<code>useG1Credits</code>) for personal accounts after plan quota is exhausted.
                </div>
              </div>
              <div className="settings-row-control">
                <input
                  type="checkbox"
                  className="gc-switch"
                  checked={Boolean(draftSettings.useG1Credits)}
                  onChange={(e) =>
                    onChangeDraftSettings((prev) => ({
                      ...prev,
                      useG1Credits: e.target.checked,
                    }))
                  }
                />
              </div>
            </label>
          </SettingsGroup>

          <SettingsGroup
            title="Command permission rules"
            desc="Override approval prompts for specific tool patterns."
          >
            {renderRuleGroup('allow')}
            {renderRuleGroup('deny')}
          </SettingsGroup>

          <SettingsGroup
            title="MCP servers"
            desc={
              <>
                Stored in{' '}
                <code className="settings-inline-code">
                  {runtime?.mcpConfigPath ?? 'config/mcp_config.json'}
                </code>
                . Changes apply to new and idle sessions.
              </>
            }
            action={<span className="badge">{mcpEntries.length} configured</span>}
          >
            <div className="cli-mcp-add-wrap">
              <div className="cli-mcp-add-row">
                <input
                  type="text"
                  className={`field-input${newMcpError ? ' is-invalid' : ''}`}
                  placeholder="Name (e.g. github)"
                  value={newMcpName}
                  onChange={(e) => patchUi({ newMcpName: e.target.value, newMcpError: null })}
                  onKeyDown={submitAddOnEnter}
                  aria-label="MCP server name"
                />
                <select
                  className="field-select cli-mcp-transport"
                  value={newMcpTransport}
                  onChange={(e) =>
                    patchUi({
                      newMcpTransport: e.target.value as 'stdio' | 'http',
                      newMcpExtra: '',
                      newMcpError: null,
                    })
                  }
                  aria-label="MCP transport"
                >
                  <option value="stdio">stdio</option>
                  <option value="http">http</option>
                </select>
                <input
                  type="text"
                  className="field-input cli-mcp-target"
                  placeholder={
                    newMcpTransport === 'http'
                      ? 'https://mcp.example.com/mcp'
                      : 'Command (e.g. npx)'
                  }
                  value={newMcpCommandOrUrl}
                  onChange={(e) => patchUi({ newMcpCommandOrUrl: e.target.value })}
                  onKeyDown={submitAddOnEnter}
                  aria-label={newMcpTransport === 'http' ? 'MCP server URL' : 'MCP command'}
                />
                {newMcpTransport === 'stdio' && (
                  <input
                    type="text"
                    className="field-input cli-mcp-args"
                    placeholder="Arguments (e.g. -y @modelcontextprotocol/server-github)"
                    value={newMcpArgs}
                    onChange={(e) => setNewMcpArgs(e.target.value)}
                    onKeyDown={submitAddOnEnter}
                    aria-label="MCP arguments"
                  />
                )}
                <details className="settings-disclosure cli-mcp-extra-disclosure">
                  <summary>
                    {newMcpTransport === 'http'
                      ? 'Optional HTTP headers'
                      : 'Optional environment variables'}
                  </summary>
                  <div className="settings-disclosure-body">
                    <textarea
                      className="field-input cli-mcp-kv-input"
                      rows={2}
                      spellCheck={false}
                      placeholder={
                        newMcpTransport === 'http'
                          ? 'Authorization: Bearer … (one per line)'
                          : 'API_KEY=value (one KEY=VALUE per line)'
                      }
                      aria-label={
                        newMcpTransport === 'http'
                          ? 'MCP HTTP headers'
                          : 'MCP environment variables'
                      }
                      value={newMcpExtra}
                      onChange={(e) => setNewMcpExtra(e.target.value)}
                    />
                  </div>
                </details>
                {newMcpError && (
                  <div className="oai-field-error cli-mcp-error" role="alert">
                    {newMcpError}
                  </div>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={!newMcpName.trim() || !newMcpCommandOrUrl.trim()}
                  onClick={handleAddMcp}
                >
                  <Plus size={14} />
                  <span>Add server</span>
                </button>
              </div>
            </div>

            {mcpEntries.length === 0 ? (
              <div className="settings-empty">
                <Unplug size={16} strokeWidth={1.75} />
                <span>No MCP servers configured yet.</span>
              </div>
            ) : (
              <ul className="cli-mcp-list">
                {mcpEntries.map(([name, entry]) => {
                  const url = getEntryUrl(entry);
                  const transport = url ? 'http' : 'stdio';
                  const commandOrUrl =
                    url ??
                    [
                      typeof entry.command === 'string' ? entry.command : '',
                      ...(Array.isArray(entry.args)
                        ? entry.args.filter((a): a is string => typeof a === 'string')
                        : []),
                    ]
                      .filter(Boolean)
                      .join(' ');
                  const disabled = entry.disabled === true || entry.enabled === false;
                  const envCount =
                    entry.env && typeof entry.env === 'object' ? Object.keys(entry.env).length : 0;
                  const headerCount =
                    entry.headers && typeof entry.headers === 'object'
                      ? Object.keys(entry.headers).length
                      : 0;
                  const isEditing = editingMcpName === name;

                  return (
                    <li key={name} className={`cli-mcp-item${isEditing ? ' editing' : ''}`}>
                      <div className="cli-mcp-item-row">
                        <div className="cli-mcp-item-main">
                          <div className="cli-mcp-item-top">
                            <strong>{name}</strong>
                            <span className="badge">{transport}</span>
                            {envCount > 0 && (
                              <span className="badge">{envCount} env</span>
                            )}
                            {headerCount > 0 && (
                              <span className="badge">{headerCount} header{headerCount === 1 ? '' : 's'}</span>
                            )}
                            {disabled && <span className="badge badge-warn">Disabled</span>}
                          </div>
                          <code className="cli-mcp-item-cmd">{commandOrUrl || '—'}</code>
                        </div>
                        <div className="cli-mcp-item-actions">
                          <input
                            type="checkbox"
                            className="gc-switch"
                            checked={!disabled}
                            aria-label={`Enable MCP server ${name}`}
                            title={disabled ? 'Enable server' : 'Disable server'}
                            onChange={(e) => {
                              const nextEnabled = e.target.checked;
                              onChangeDraftSettings((prev) => {
                                const nextMap = { ...getMcpServerMap(prev) };
                                const cur = { ...(nextMap[name] ?? {}) };
                                delete cur.enabled;
                                if (nextEnabled) {
                                  delete cur.disabled;
                                } else {
                                  cur.disabled = true;
                                }
                                nextMap[name] = cur;
                                return { ...prev, mcpServers: nextMap };
                              });
                            }}
                          />
                          <button
                            type="button"
                            className={`icon-btn xs${isEditing ? ' active' : ''}`}
                            aria-label={`Edit MCP server ${name}`}
                            aria-expanded={isEditing}
                            title="Edit server"
                            onClick={() =>
                              isEditing ? cancelEditMcp() : startEditMcp(name, entry)
                            }
                          >
                            <Pencil size={14} strokeWidth={1.75} />
                          </button>
                          <InlineConfirmButton
                            confirmLabel="Remove"
                            className="icon-btn xs danger"
                            ariaLabel={`Remove MCP server ${name}`}
                            title="Remove"
                            onConfirm={() => {
                              if (isEditing) cancelEditMcp();
                              onChangeDraftSettings((prev) => {
                                const nextMap = { ...getMcpServerMap(prev) };
                                delete nextMap[name];
                                return { ...prev, mcpServers: nextMap };
                              });
                            }}
                          >
                            <Trash2 size={14} strokeWidth={1.75} />
                          </InlineConfirmButton>
                        </div>
                      </div>

                      {isEditing && (
                        <div className="cli-mcp-editor-card">
                          <div className="cli-mcp-editor-grid">
                            <select
                              className="field-select"
                              aria-label={`Transport for ${name}`}
                              value={editTransport}
                              onChange={(e) =>
                                changeEditTransport(e.target.value as 'stdio' | 'http')
                              }
                            >
                              <option value="stdio">stdio</option>
                              <option value="http">http</option>
                            </select>
                            <input
                              type="text"
                              className="field-input"
                              placeholder={
                                editTransport === 'http'
                                  ? 'https://mcp.example.com/mcp'
                                  : 'Command (e.g. npx)'
                              }
                              aria-label={`Target for ${name}`}
                              value={editTarget}
                              onChange={(e) =>
                                patchUi({ editTarget: e.target.value, editError: null })
                              }
                              onKeyDown={(e) => applyEditOnEnter(e, name)}
                            />
                          </div>
                          {editTransport === 'stdio' && (
                            <input
                              type="text"
                              className="field-input"
                              placeholder="Arguments"
                              aria-label={`Arguments for ${name}`}
                              value={editArgs}
                              onChange={(e) => setEditArgs(e.target.value)}
                              onKeyDown={(e) => applyEditOnEnter(e, name)}
                            />
                          )}
                          <textarea
                            className="field-input cli-mcp-kv-input"
                            rows={2}
                            spellCheck={false}
                            placeholder={
                              editTransport === 'http'
                                ? 'Headers (Header: value, one per line)'
                                : 'Env vars (KEY=VALUE, one per line)'
                            }
                            aria-label={
                              editTransport === 'http'
                                ? `Headers for ${name}`
                                : `Env vars for ${name}`
                            }
                            value={editExtra}
                            onChange={(e) => setEditExtra(e.target.value)}
                          />
                          {editError && (
                            <div className="oai-field-error" role="alert">
                              {editError}
                            </div>
                          )}
                          <div className="cli-mcp-editor-actions">
                            <button
                              type="button"
                              className="btn btn-ghost xs"
                              onClick={cancelEditMcp}
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary xs"
                              onClick={() => saveEditMcp(name)}
                            >
                              <Check size={12} />
                              <span>Apply</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </SettingsGroup>
        </>
      )}

      <SettingsActionBar
        dirty={cliDirty}
        busy={cliBusy}
        saveLabel="Save changes"
        savingLabel="Saving…"
        cleanLabel="All changes saved"
        saveDisabled={cliBusy || !cliDirty || (rawJsonMode && Boolean(jsonError))}
        onDiscard={() => {
          onChangeDraftSettings(cliSettings);
          onChangeRawJsonText(JSON.stringify(cliSettings, null, 2));
          onChangeJsonError(null);
          onChangeUiState(EMPTY_CLI_TOOLS_UI_STATE);
        }}
      />
    </form>
  );
}
