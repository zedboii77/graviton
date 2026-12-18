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

function splitShellArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) {
    tokens.push(current);
  }
  return tokens;
}

function formatShellArgs(args: unknown): string {
  if (!Array.isArray(args)) return '';
  return args
    .filter((a): a is string => typeof a === 'string')
    .map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))
    .join(' ');
}

function formatKeyValueLines(obj: unknown, sep: '=' | ': '): string {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
  return Object.entries(obj as Record<string, unknown>)
    .filter(([, v]) => typeof v === 'string')
    .map(([k, v]) => `${k}${sep}${String(v)}`)
    .join('\n');
}

function parseKeyValueLines(raw: string, mode: 'env' | 'headers'): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    const colIdx = mode === 'headers' ? trimmed.indexOf(':') : -1;
    const splitIdx =
      colIdx > 0 && (eqIdx < 0 || colIdx < eqIdx) ? colIdx : eqIdx;
    if (splitIdx <= 0) continue;
    const key = trimmed.slice(0, splitIdx).trim();
    const val = trimmed.slice(splitIdx + 1).trim();
    if (key) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function getEntryUrl(entry: McpServerEntry): string | undefined {
  if (typeof entry.url === 'string' && entry.url) return entry.url;
  if (typeof entry.httpUrl === 'string' && entry.httpUrl) return entry.httpUrl;
  if (typeof entry.serverUrl === 'string' && entry.serverUrl) return entry.serverUrl;
  return undefined;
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
  onSaveCliSettings,
  onFeedback,
}: CliToolsTabProps) {
  const [newAllowRule, setNewAllowRule] = useState('');
  const [newDenyRule, setNewDenyRule] = useState('');
  const [newMcpName, setNewMcpName] = useState('');
  const [newMcpTransport, setNewMcpTransport] = useState<'stdio' | 'http'>('stdio');
  const [newMcpCommandOrUrl, setNewMcpCommandOrUrl] = useState('');
  const [newMcpArgs, setNewMcpArgs] = useState('');
  const [newMcpExtra, setNewMcpExtra] = useState('');
  const [newMcpError, setNewMcpError] = useState<string | null>(null);

  // Inline MCP edit state
  const [editingMcpName, setEditingMcpName] = useState<string | null>(null);
  const [editTransport, setEditTransport] = useState<'stdio' | 'http'>('stdio');
  const [editTarget, setEditTarget] = useState('');
  const [editArgs, setEditArgs] = useState('');
  const [editExtra, setEditExtra] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const [cliBusy, setCliBusy] = useState(false);

  const toggleRawMode = () => {
    if (!rawJsonMode) {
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
    if (Object.prototype.hasOwnProperty.call(currentMap, name)) {
      setNewMcpError(`An MCP server named "${name}" already exists. Edit it below or pick a unique name.`);
      return;
    }
    const extraParsed = parseKeyValueLines(
      newMcpExtra,
      newMcpTransport === 'http' ? 'headers' : 'env',
    );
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
    setNewMcpName('');
    setNewMcpCommandOrUrl('');
    setNewMcpArgs('');
    setNewMcpExtra('');
    setNewMcpError(null);
  };

  const startEditMcp = (name: string, entry: McpServerEntry) => {
    const url = getEntryUrl(entry);
    const transport: 'stdio' | 'http' = url ? 'http' : 'stdio';
    setEditingMcpName(name);
    setEditTransport(transport);
    setEditTarget(url ?? (typeof entry.command === 'string' ? entry.command : ''));
    setEditArgs(formatShellArgs(entry.args));
    setEditExtra(
      transport === 'http'
        ? formatKeyValueLines(entry.headers, ': ')
        : formatKeyValueLines(entry.env, '='),
    );
    setEditError(null);
  };

  const saveEditMcp = (name: string) => {
    const target = editTarget.trim();
    if (!target) {
      setEditError(editTransport === 'http' ? 'Server URL is required.' : 'Command is required.');
      return;
    }
    onChangeDraftSettings((prev) => {
      const nextMap = { ...getMcpServerMap(prev) };
      const existing = { ...(nextMap[name] ?? {}) };
      const extraParsed = parseKeyValueLines(
        editExtra,
        editTransport === 'http' ? 'headers' : 'env',
      );
      if (editTransport === 'http') {
        delete existing.command;
        delete existing.args;
        delete existing.env;
        delete existing.httpUrl;
        delete existing.serverUrl;
        existing.url = target;
        if (extraParsed) existing.headers = extraParsed;
        else delete existing.headers;
      } else {
        delete existing.url;
        delete existing.httpUrl;
        delete existing.serverUrl;
        delete existing.headers;
        existing.command = target;
        existing.args = splitShellArgs(editArgs);
        if (extraParsed) existing.env = extraParsed;
        else delete existing.env;
      }
      nextMap[name] = existing;
      return { ...prev, mcpServers: nextMap };
    });
    setEditingMcpName(null);
    setEditError(null);
  };

  const handleSaveCliSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    onFeedback(null);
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
      setEditingMcpName(null);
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
                  onChange={(e) => {
                    setNewMcpName(e.target.value);
                    if (newMcpError) setNewMcpError(null);
                  }}
                  aria-label="MCP server name"
                />
                <select
                  className="field-select cli-mcp-transport"
                  value={newMcpTransport}
                  onChange={(e) => {
                    setNewMcpTransport(e.target.value as 'stdio' | 'http');
                    setNewMcpExtra('');
                  }}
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
                  onChange={(e) => setNewMcpCommandOrUrl(e.target.value)}
                  aria-label={newMcpTransport === 'http' ? 'MCP server URL' : 'MCP command'}
                />
                {newMcpTransport === 'stdio' && (
                  <input
                    type="text"
                    className="field-input cli-mcp-args"
                    placeholder="Arguments (e.g. -y @modelcontextprotocol/server-github)"
                    value={newMcpArgs}
                    onChange={(e) => setNewMcpArgs(e.target.value)}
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
                              isEditing ? setEditingMcpName(null) : startEditMcp(name, entry)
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
                              if (isEditing) setEditingMcpName(null);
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
                                setEditTransport(e.target.value as 'stdio' | 'http')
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
                              onChange={(e) => {
                                setEditTarget(e.target.value);
                                if (editError) setEditError(null);
                              }}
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
                              onClick={() => setEditingMcpName(null)}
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
          setEditingMcpName(null);
        }}
      />
    </form>
  );
}
