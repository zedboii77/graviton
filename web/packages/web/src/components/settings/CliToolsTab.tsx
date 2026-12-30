import React, { useState } from 'react';
import { MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import type {
  AntigravityCliSettings,
  RuntimeStatus,
  ToolPermissionPreset,
} from '@graviton/shared';
import { api } from '../../lib/api';
import { ConfirmDialog } from '../files/ConfirmDialog';
import { Field } from '../PanelField';
import { Menu, MenuItem, type MenuAnchor } from '../sidebar/Menu';
import { rebaseSettings } from './rebase-settings';
import { SettingsActionBar, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsToggle } from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

const PERMISSIONS: Array<[ToolPermissionPreset, string, string]> = [
  ['request-review', 'Ask me', 'You approve commands and edits as they come up.'],
  ['proceed-in-sandbox', 'Go ahead in the sandbox', 'Commands run in agy’s sandbox without asking.'],
  ['always-proceed', 'Never ask (turbo)', 'The agent can run anything on this server without asking.'],
  ['strict', 'Strict', 'The tightest setting agy has.'],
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
    ? `“${shown}” is not a header. Write one per line, like Authorization: Bearer abc.`
    : `“${shown}” is not a variable. Write one per line, like API_KEY=abc.`;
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
  runtime: RuntimeStatus;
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
  /** What the edits on this page started from. */
  settingsBase: { current: AntigravityCliSettings };
  onSaveCliSettings: (settings: AntigravityCliSettings) => Promise<AntigravityCliSettings>;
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
  settingsBase,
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
  const [adding, setAdding] = useState(Boolean(newMcpName || newMcpCommandOrUrl));
  const [menu, setMenu] = useState<{ name: string; anchor: MenuAnchor } | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const pendingEditMessage = (name: string) =>
    `Finish or cancel your changes to the MCP server ${name} first.`;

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
        newMcpError: `There is already a server called ${clash}.`,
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
    setAdding(false);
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
        editError: editTransport === 'http' ? 'Enter its address.' : 'Enter its command.',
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
        text: 'Something you typed was not added yet. Choose Add or clear it, then save.',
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
      } catch (err) {
        onChangeJsonError(err instanceof Error ? err.message : 'Invalid JSON syntax');
        return;
      }
    }

    setCliBusy(true);
    try {
      // The file may have changed since these edits began, for example by an "always allow" in a chat.
      const latest = await api.getCliSettings();
      const next = rebaseSettings(settingsBase.current, payload, latest);
      const servers = JSON.stringify(getMcpServerMap(next));
      if (servers === JSON.stringify(getMcpServerMap(latest))) {
        // Leaving them out keeps sessions running that are connected to those servers.
        delete next.mcpServers;
      } else if (!next.mcpServers) {
        next.mcpServers = {};
      }
      const saved = await onSaveCliSettings(next);
      settingsBase.current = saved;
      onChangeDraftSettings(saved);
      onChangeRawJsonText(JSON.stringify(saved, null, 2));
      cancelEditMcp();
      onFeedback({ kind: 'ok', text: 'Saved. New and idle sessions use it from now on.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'These settings could not be saved.',
      });
    } finally {
      setCliBusy(false);
    }
  };

  const set = (patch: Partial<AntigravityCliSettings>) => onChangeDraftSettings((prev) => ({ ...prev, ...patch }));

  const renderRules = (kind: 'allow' | 'deny', label: string, help: string) => {
    const value = kind === 'allow' ? newAllowRule : newDenyRule;
    const setValue = kind === 'allow' ? setNewAllowRule : setNewDenyRule;
    const rules = draftSettings.permissions?.[kind] ?? [];
    return (
      <SettingsRow stacked label={label} help={help}>
        {rules.length > 0 && (
          <ul className="settings-rules" aria-label={label}>
            {rules.map((rule) => (
              <li key={rule}>
                <code>{rule}</code>
                <button type="button" aria-label={`Remove ${rule}`} title="Remove" onClick={() => removePermissionRule(kind, rule)}>
                  <X size={14} />
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="settings-inline">
          <input
            type="text"
            className="field-input"
            placeholder={kind === 'allow' ? 'Bash(npm test)' : 'Bash(rm -rf *)'}
            aria-label={`New rule: ${label.toLowerCase()}`}
            value={value}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              addPermissionRule(kind);
            }}
          />
          <button type="button" className="btn btn-ghost" disabled={!value.trim()} onClick={() => addPermissionRule(kind)}>
            Add
          </button>
        </div>
      </SettingsRow>
    );
  };

  /** Command or address with its extras: the same fields for a new server and an existing one. */
  const renderServerFields = (f: {
    transport: 'stdio' | 'http';
    target: string;
    args: string;
    extra: string;
    onTransport: (t: 'stdio' | 'http') => void;
    onTarget: (v: string) => void;
    onArgs: (v: string) => void;
    onExtra: (v: string) => void;
    onEnter: () => void;
  }) => {
    const http = f.transport === 'http';
    const enter = (e: React.KeyboardEvent) => {
      if (e.key !== 'Enter') return;
      // Not the page's own form: that would save everything.
      e.preventDefault();
      f.onEnter();
    };
    return (
      <>
        <Field label="It is">
          {(id) => (
            <select id={id} className="field-select" value={f.transport} onChange={(e) => f.onTransport(e.target.value as 'stdio' | 'http')}>
              <option value="stdio">a program on this server</option>
              <option value="http">a web address</option>
            </select>
          )}
        </Field>
        <Field label={http ? 'Address' : 'Command'}>
          {(id) => (
            <input
              id={id}
              type="text"
              className="field-input"
              placeholder={http ? 'https://mcp.example.com/mcp' : 'npx'}
              value={f.target}
              autoCapitalize="none"
              spellCheck={false}
              onChange={(e) => f.onTarget(e.target.value)}
              onKeyDown={enter}
            />
          )}
        </Field>
        {!http && (
          <Field label="Arguments" optional>
            {(id) => (
              <input
                id={id}
                type="text"
                className="field-input"
                placeholder="-y @modelcontextprotocol/server-github"
                value={f.args}
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => f.onArgs(e.target.value)}
                onKeyDown={enter}
              />
            )}
          </Field>
        )}
        <Field label={http ? 'Headers' : 'Environment variables'} optional hint="One per line.">
          {(id) => (
            <textarea
              id={id}
              className="field-input settings-code"
              rows={2}
              spellCheck={false}
              placeholder={http ? 'Authorization: Bearer …' : 'API_KEY=…'}
              value={f.extra}
              onChange={(e) => f.onExtra(e.target.value)}
            />
          )}
        </Field>
      </>
    );
  };

  const servers = Object.entries(getMcpServerMap(draftSettings));
  const setServer = (name: string, enabled: boolean) =>
    onChangeDraftSettings((prev) => {
      const map = { ...getMcpServerMap(prev) };
      const { enabled: _enabled, disabled: _disabled, ...entry } = map[name] ?? {};
      map[name] = enabled ? entry : { ...entry, disabled: true };
      return { ...prev, mcpServers: map };
    });
  const permission = PERMISSIONS.find(([id]) => id === (draftSettings.toolPermission ?? 'request-review'));

  return (
    <form className="settings-section" onSubmit={(e) => void handleSaveCliSettings(e)}>
      <SettingsPageHeader
        title="Permissions and tools"
        desc="What the agent may do by itself, and which extra tools it has."
        action={
          <button type="button" className="btn btn-ghost" onClick={toggleRawMode}>
            {rawJsonMode ? 'Back to the form' : 'Edit as JSON'}
          </button>
        }
      />

      {rawJsonMode ? (
        <SettingsRow stacked label="settings.json" help={<span className="settings-path">{runtime.settingsPath}</span>} error={jsonError}>
          <textarea
            className="field-input settings-code cli-raw-textarea"
            rows={20}
            value={rawJsonText}
            onChange={(e) => handleRawJsonChange(e.target.value)}
            spellCheck={false}
            aria-label="Settings as JSON"
            aria-invalid={jsonError !== null}
          />
        </SettingsRow>
      ) : (
        <>
          <SettingsGroup>
            <SettingsRow label="Before running a tool" help={permission?.[2]}>
              <select
                className="field-select"
                aria-label="Before running a tool"
                value={draftSettings.toolPermission ?? 'request-review'}
                onChange={(e) => set({ toolPermission: e.target.value as ToolPermissionPreset })}
              >
                {PERMISSIONS.map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </SettingsRow>
            <SettingsRow label="New sessions start in" help="You can change the mode of any session next to its message field.">
              <select
                className="field-select"
                aria-label="New sessions start in"
                value={draftSettings.agentMode ?? ''}
                onChange={(e) => {
                  const mode = e.target.value as AntigravityCliSettings['agentMode'];
                  onChangeDraftSettings(({ agentMode: _old, ...rest }) => (mode ? { ...rest, agentMode: mode } : rest));
                }}
              >
                <option value="">Whatever agy uses</option>
                <option value="default">Ask</option>
                <option value="accept-edits">Accept edits</option>
                <option value="auto">Auto</option>
                <option value="plan">Plan</option>
              </select>
            </SettingsRow>
            <SettingsRow label="Reply length">
              <select
                className="field-select"
                aria-label="Reply length"
                value={draftSettings.verbosity ?? 'medium'}
                onChange={(e) => set({ verbosity: e.target.value as 'low' | 'medium' | 'high' })}
              >
                <option value="low">Short</option>
                <option value="medium">Normal</option>
                <option value="high">Detailed</option>
              </select>
            </SettingsRow>
            <SettingsToggle
              label="Files outside the project"
              help="Lets the agent reach other folders on this server. Your approval rules still apply."
              checked={Boolean(draftSettings.allowNonWorkspaceAccess)}
              onChange={(on) => set({ allowNonWorkspaceAccess: on })}
            />
            <SettingsToggle
              label="Keep going on AI credits"
              help="Uses the credits you bought when your plan’s quota runs out. Personal Google accounts only."
              checked={Boolean(draftSettings.useG1Credits)}
              onChange={(on) => set({ useG1Credits: on })}
            />
          </SettingsGroup>

          <SettingsGroup title="Exceptions" desc="Rules look like Tool(what it runs). A * stands for anything.">
            {renderRules('allow', 'Always allow', 'Runs without asking.')}
            {renderRules('deny', 'Always block', 'Never runs.')}
          </SettingsGroup>

          <SettingsGroup
            title="MCP servers"
            desc="Extra tools for the agent, such as GitHub or a database."
            action={
              !adding && (
                <button type="button" className="btn btn-ghost" onClick={() => setAdding(true)}>
                  <Plus size={15} />
                  Add server
                </button>
              )
            }
          >
            {adding && (
              <div className="settings-sheet">
                <Field label="Name">
                  {(id) => (
                    <input
                      id={id}
                      type="text"
                      className="field-input"
                      placeholder="github"
                      autoFocus
                      value={newMcpName}
                      autoCapitalize="none"
                      spellCheck={false}
                      onChange={(e) => patchUi({ newMcpName: e.target.value, newMcpError: null })}
                      onKeyDown={(e) => {
                        if (e.key !== 'Enter') return;
                        e.preventDefault();
                        handleAddMcp();
                      }}
                    />
                  )}
                </Field>
                {renderServerFields({
                  transport: newMcpTransport,
                  target: newMcpCommandOrUrl,
                  args: newMcpArgs,
                  extra: newMcpExtra,
                  onTransport: (t) => patchUi({ newMcpTransport: t, newMcpExtra: '', newMcpError: null }),
                  onTarget: (v) => patchUi({ newMcpCommandOrUrl: v }),
                  onArgs: setNewMcpArgs,
                  onExtra: setNewMcpExtra,
                  onEnter: handleAddMcp,
                })}
                {newMcpError && (
                  <p className="settings-row-error" role="alert">
                    {newMcpError}
                  </p>
                )}
                <footer>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      patchUi({ newMcpName: '', newMcpCommandOrUrl: '', newMcpArgs: '', newMcpExtra: '', newMcpError: null });
                      setAdding(false);
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!newMcpName.trim() || !newMcpCommandOrUrl.trim()}
                    onClick={handleAddMcp}
                  >
                    Add
                  </button>
                </footer>
              </div>
            )}

            <ul className="settings-list" aria-label="MCP servers">
              {servers.map(([name, entry]) => {
                const url = getEntryUrl(entry);
                const what = url ?? [entry.command, formatShellArgs(entry.args)].filter(Boolean).join(' ');
                const on = entry.disabled !== true && entry.enabled !== false;
                const editing = editingMcpName === name;
                return (
                  <li key={name} className={editing ? 'is-editing' : undefined}>
                    <div className={on ? undefined : 'is-off'}>
                      <strong>{name}</strong>
                      <span className="settings-path">{what || 'Nothing to start: edit it to add a command or address.'}</span>
                    </div>
                    <input
                      type="checkbox"
                      role="switch"
                      className="gc-switch"
                      checked={on}
                      aria-label={`Use ${name}`}
                      title={on ? 'Turn off' : 'Turn on'}
                      onChange={(e) => setServer(name, e.target.checked)}
                    />
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={`Actions for ${name}`}
                      aria-haspopup="menu"
                      onClick={(e) => {
                        const r = e.currentTarget.getBoundingClientRect();
                        setMenu({ name, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                      }}
                    >
                      <MoreHorizontal size={16} />
                    </button>
                    {editing && (
                      <div className="settings-sheet">
                        {renderServerFields({
                          transport: editTransport,
                          target: editTarget,
                          args: editArgs,
                          extra: editExtra,
                          onTransport: changeEditTransport,
                          onTarget: (v) => patchUi({ editTarget: v, editError: null }),
                          onArgs: setEditArgs,
                          onExtra: setEditExtra,
                          onEnter: () => saveEditMcp(name),
                        })}
                        {editError && (
                          <p className="settings-row-error" role="alert">
                            {editError}
                          </p>
                        )}
                        <footer>
                          <button type="button" className="btn btn-ghost" onClick={cancelEditMcp}>
                            Cancel
                          </button>
                          <button type="button" className="btn btn-primary" onClick={() => saveEditMcp(name)}>
                            Done
                          </button>
                        </footer>
                      </div>
                    )}
                  </li>
                );
              })}
              {servers.length === 0 && !adding && <li className="is-empty">None yet.</li>}
            </ul>
          </SettingsGroup>
        </>
      )}

      <SettingsActionBar
        dirty={cliDirty}
        busy={cliBusy}
        problem={rawJsonMode && jsonError ? 'Fix the JSON first' : null}
        onDiscard={() => {
          settingsBase.current = cliSettings;
          onChangeDraftSettings(cliSettings);
          onChangeRawJsonText(JSON.stringify(cliSettings, null, 2));
          onChangeJsonError(null);
          onChangeUiState(EMPTY_CLI_TOOLS_UI_STATE);
          setAdding(false);
        }}
      />

      {menu && (
        <Menu anchor={menu.anchor} title={menu.name} onClose={() => setMenu(null)}>
          <MenuItem
            icon={<Pencil size={16} />}
            onSelect={() => {
              setMenu(null);
              const entry = getMcpServerMap(draftSettings)[menu.name];
              if (editingMcpName !== null && editingMcpName !== menu.name) {
                onFeedback({ kind: 'err', text: pendingEditMessage(editingMcpName) });
              } else if (entry) startEditMcp(menu.name, entry);
            }}
          >
            Edit
          </MenuItem>
          <MenuItem
            danger
            icon={<Trash2 size={16} />}
            onSelect={() => {
              setMenu(null);
              setRemoving(menu.name);
            }}
          >
            Remove
          </MenuItem>
        </Menu>
      )}
      {removing && (
        <ConfirmDialog
          title={`Remove ${removing}?`}
          message={<p>The agent loses its tools once you save.</p>}
          confirmLabel="Remove"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => {
            if (editingMcpName === removing) cancelEditMcp();
            onChangeDraftSettings((prev) => {
              const { [removing]: _gone, ...rest } = getMcpServerMap(prev);
              return { ...prev, mcpServers: rest };
            });
            setRemoving(null);
          }}
        />
      )}
    </form>
  );
}
