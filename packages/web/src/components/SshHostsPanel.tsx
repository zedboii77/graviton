import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  AtSign,
  Bot,
  Check,
  Download,
  Eye,
  EyeOff,
  FileKey2,
  FolderOpen,
  KeyRound,
  Loader2,
  Lock,
  Pencil,
  Plug,
  Plus,
  Search,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  Upload,
  Wifi,
  X,
} from 'lucide-react';
import type {
  SshAuthType,
  SshConfigImportCandidate,
  SshHost,
  SshHostInput,
  SshHostTestResult,
  SshStrictHostKeyChecking,
} from '@graviton/shared';
import { api } from '../lib/api';
import { formatRelativeTime } from '../lib/format';
import { EmptyState } from './PageKit';

export interface SshHostsPanelProps {
  hosts: SshHost[];
  loading?: boolean;
  onHostsChange: (hosts: SshHost[]) => void;
  onMentionHost: (host: SshHost) => void;
  onConnectHost: (host: SshHost) => void;
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
}

type PanelMode = 'list' | 'form' | 'import';

interface FormState {
  name: string;
  host: string;
  port: string;
  username: string;
  authType: SshAuthType;
  privateKey: string;
  keyPath: string;
  password: string;
  passphrase: string;
  clearPassphrase: boolean;
  jumpHost: string;
  defaultDir: string;
  tags: string;
  notes: string;
  strictHostKeyChecking: SshStrictHostKeyChecking;
}

const EMPTY_FORM: FormState = {
  name: '',
  host: '',
  port: '22',
  username: 'root',
  authType: 'key',
  privateKey: '',
  keyPath: '',
  password: '',
  passphrase: '',
  clearPassphrase: false,
  jumpHost: '',
  defaultDir: '',
  tags: '',
  notes: '',
  strictHostKeyChecking: 'accept-new',
};

function formFromHost(h: SshHost): FormState {
  return {
    name: h.name,
    host: h.host,
    port: String(h.port),
    username: h.username,
    authType: h.authType,
    privateKey: '',
    keyPath: h.keyPath ?? '',
    password: '',
    passphrase: '',
    clearPassphrase: false,
    jumpHost: h.jumpHost ?? '',
    defaultDir: h.defaultDir ?? '',
    tags: (h.tags ?? []).join(', '),
    notes: h.notes ?? '',
    strictHostKeyChecking: h.strictHostKeyChecking ?? 'accept-new',
  };
}

function authBadgeLabel(authType: SshAuthType): string {
  switch (authType) {
    case 'key':
      return 'Key';
    case 'key_path':
      return 'Key file';
    case 'password':
      return 'Password';
    case 'agent':
      return 'SSH Agent';
  }
}

export const SshHostsPanel = React.memo(function SshHostsPanel({
  hosts,
  loading = false,
  onHostsChange,
  onMentionHost,
  onConnectHost,
  onNotify,
}: SshHostsPanelProps) {
  const [mode, setMode] = useState<PanelMode>('list');
  const [search, setSearch] = useState('');
  const [editingHost, setEditingHost] = useState<SshHost | null>(null);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [showPassword, setShowPassword] = useState(false);
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Import from ~/.ssh/config state
  const [importLoading, setImportLoading] = useState(false);
  const [importCandidates, setImportCandidates] = useState<SshConfigImportCandidate[]>([]);
  const [selectedImports, setSelectedImports] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);

  const keyFileInputRef = useRef<HTMLInputElement>(null);

  const filteredHosts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return hosts;
    return hosts.filter(
      (h) =>
        h.name.toLowerCase().includes(q) ||
        h.host.toLowerCase().includes(q) ||
        h.username.toLowerCase().includes(q) ||
        (h.notes?.toLowerCase().includes(q) ?? false) ||
        (h.tags?.some((t) => t.toLowerCase().includes(q)) ?? false),
    );
  }, [hosts, search]);

  const openAddForm = useCallback(() => {
    setEditingHost(null);
    setForm(EMPTY_FORM);
    setFormError(null);
    setShowPassword(false);
    setShowPassphrase(false);
    setMode('form');
  }, []);

  const openEditForm = useCallback((host: SshHost) => {
    setEditingHost(host);
    setForm(formFromHost(host));
    setFormError(null);
    setShowPassword(false);
    setShowPassphrase(false);
    setMode('form');
  }, []);

  const openImportView = useCallback(async () => {
    setMode('import');
    setImportLoading(true);
    setImportError(null);
    try {
      const candidates = await api.discoverSshConfig();
      setImportCandidates(candidates);
      const initial = new Set(
        candidates.filter((c) => !c.alreadyExists).map((c) => c.name),
      );
      setSelectedImports(initial);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : String(err));
      setImportCandidates([]);
    } finally {
      setImportLoading(false);
    }
  }, []);

  useEffect(() => {
    if (mode !== 'form') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMode('list');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode]);

  const handleKeyFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 64_000) {
      setFormError('Key file is larger than 64 KB.');
      return;
    }
    try {
      const text = await file.text();
      setForm((prev) => ({ ...prev, privateKey: text }));
      setFormError(null);
    } catch {
      setFormError('Failed to read selected key file.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    const portNum = Number.parseInt(form.port.trim() || '22', 10);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      setFormError('Port must be a number between 1 and 65535.');
      return;
    }

    const tags = form.tags
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);

    const payload: SshHostInput = {
      name: form.name.trim(),
      host: form.host.trim(),
      port: portNum,
      username: form.username.trim(),
      authType: form.authType,
      ...(form.authType === 'key' && form.privateKey.trim()
        ? { privateKey: form.privateKey }
        : {}),
      ...(form.authType === 'key_path' && form.keyPath.trim()
        ? { keyPath: form.keyPath.trim() }
        : {}),
      ...(form.authType === 'password' && form.password
        ? { password: form.password }
        : {}),
      ...((form.authType === 'key' || form.authType === 'key_path') && form.passphrase
        ? { passphrase: form.passphrase }
        : {}),
      ...(editingHost && form.clearPassphrase ? { clearPassphrase: true } : {}),
      ...(form.jumpHost.trim() ? { jumpHost: form.jumpHost.trim() } : {}),
      ...(form.defaultDir.trim() ? { defaultDir: form.defaultDir.trim() } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      ...(form.notes.trim() ? { notes: form.notes.trim() } : {}),
      strictHostKeyChecking: form.strictHostKeyChecking,
    };

    setSaving(true);
    try {
      if (editingHost) {
        const updated = await api.updateSshHost(editingHost.id, payload);
        onHostsChange(hosts.map((h) => (h.id === updated.id ? updated : h)));
        onNotify?.(`Updated SSH host "${updated.name}"`, 'info');
      } else {
        const created = await api.createSshHost(payload);
        onHostsChange([...hosts, created]);
        onNotify?.(`Saved SSH host "${created.name}"`, 'info');
      }
      setMode('list');
      setEditingHost(null);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleTestHost = async (host: SshHost) => {
    if (testingId) return;
    setTestingId(host.id);
    try {
      const result: SshHostTestResult = await api.testSshHost(host.id);
      onHostsChange(hosts.map((h) => (h.id === result.host.id ? result.host : h)));
      if (result.ok) {
        onNotify?.(
          `Connected to ${host.name} (${result.latencyMs}ms)${result.output ? ` — ${result.output}` : ''}`,
          'info',
        );
      } else {
        onNotify?.(`SSH test failed for ${host.name}: ${result.error || 'Connection error'}`, 'error');
      }
    } catch (err) {
      onNotify?.(
        `SSH test failed for ${host.name}: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setTestingId(null);
    }
  };

  const handleDeleteHost = async (host: SshHost) => {
    setDeletingId(host.id);
    try {
      await api.deleteSshHost(host.id);
      onHostsChange(hosts.filter((h) => h.id !== host.id));
      setConfirmDeleteId(null);
      onNotify?.(`Removed SSH host "${host.name}"`, 'info');
    } catch (err) {
      onNotify?.(
        `Failed to delete ${host.name}: ${err instanceof Error ? err.message : String(err)}`,
        'error',
      );
    } finally {
      setDeletingId(null);
    }
  };

  const handleImportSelected = async () => {
    const toImport = importCandidates.filter(
      (c) => !c.alreadyExists && selectedImports.has(c.name),
    );
    if (toImport.length === 0) return;

    setImporting(true);
    setImportError(null);
    const created: SshHost[] = [];
    const errors: string[] = [];

    for (const c of toImport) {
      try {
        const saved = await api.createSshHost({
          name: c.name,
          host: c.host,
          port: c.port,
          username: c.username,
          authType: c.authType,
          ...(c.keyPath ? { keyPath: c.keyPath } : {}),
          ...(c.jumpHost ? { jumpHost: c.jumpHost } : {}),
        });
        created.push(saved);
      } catch (err) {
        errors.push(`${c.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (created.length > 0) {
      onHostsChange([...hosts, ...created]);
      onNotify?.(`Imported ${created.length} SSH host${created.length === 1 ? '' : 's'}`, 'info');
    }

    setImporting(false);
    if (errors.length > 0) {
      setImportError(errors.join('; '));
    } else {
      setMode('list');
    }
  };

  if (mode === 'form') {
    const isEditing = Boolean(editingHost);
    return (
      <div className="ssh-panel">
        <header className="ssh-panel-header">
          <div className="ssh-panel-title-row">
            <button
              type="button"
              className="icon-btn xs"
              onClick={() => setMode('list')}
              aria-label="Back to SSH hosts"
            >
              <ArrowLeft size={15} strokeWidth={1.75} />
            </button>
            <span className="ssh-panel-title">
              {isEditing ? `Edit ${editingHost!.name}` : 'Add VM SSH Host'}
            </span>
          </div>
        </header>

        <form className="ssh-form" onSubmit={(e) => void handleSave(e)}>
          <div className="ssh-form-body">
            {formError && (
              <div className="ssh-alert error" role="alert">
                <AlertCircle size={14} strokeWidth={1.75} />
                <span>{formError}</span>
              </div>
            )}

            <div className="ssh-field">
              <label htmlFor="ssh-name">VM Name</label>
              <input
                id="ssh-name"
                type="text"
                className="ssh-input"
                value={form.name}
                onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                placeholder="prod-api"
                autoFocus
                required
                spellCheck={false}
              />
              <span className="ssh-hint">
                Mention as <code>@vm:{form.name.trim() || 'prod-api'}</code> or tell the agent
                &ldquo;connect to {form.name.trim() || 'prod-api'}&rdquo;.
              </span>
            </div>

            <div className="ssh-row-2">
              <div className="ssh-field ssh-grow">
                <label htmlFor="ssh-host">Host / IP</label>
                <input
                  id="ssh-host"
                  type="text"
                  className="ssh-input"
                  value={form.host}
                  onChange={(e) => setForm((p) => ({ ...p, host: e.target.value }))}
                  placeholder="10.0.1.42 or vm.example.com"
                  required
                  spellCheck={false}
                />
              </div>
              <div className="ssh-field ssh-port-field">
                <label htmlFor="ssh-port">Port</label>
                <input
                  id="ssh-port"
                  type="number"
                  min={1}
                  max={65535}
                  className="ssh-input"
                  value={form.port}
                  onChange={(e) => setForm((p) => ({ ...p, port: e.target.value }))}
                  required
                />
              </div>
            </div>

            <div className="ssh-field">
              <label htmlFor="ssh-user">Username</label>
              <input
                id="ssh-user"
                type="text"
                className="ssh-input"
                value={form.username}
                onChange={(e) => setForm((p) => ({ ...p, username: e.target.value }))}
                placeholder="ubuntu"
                required
                spellCheck={false}
              />
            </div>

            <div className="ssh-field">
              <label>Authentication</label>
              <div className="segmented segmented-sm ssh-auth-tabs" role="tablist">
                {(
                  [
                    ['key', 'Key', 'Paste or upload a private key'],
                    ['key_path', 'File', 'Path to a key file on the host'],
                    ['password', 'Password', 'SSH login password'],
                    ['agent', 'Agent', 'System SSH agent or default ~/.ssh keys'],
                  ] as const
                ).map(([value, label, hint]) => (
                  <button
                    key={value}
                    type="button"
                    role="tab"
                    title={hint}
                    aria-selected={form.authType === value}
                    className={`segmented-item${form.authType === value ? ' active' : ''}`}
                    onClick={() => setForm((p) => ({ ...p, authType: value }))}
                  >
                    <span>{label}</span>
                  </button>
                ))}
              </div>
            </div>

            {form.authType === 'key' && (
              <>
                <div className="ssh-field">
                  <div className="ssh-label-row">
                    <label htmlFor="ssh-key">Private Key (PEM / OpenSSH)</label>
                    <button
                      type="button"
                      className="btn btn-ghost xs"
                      onClick={() => keyFileInputRef.current?.click()}
                    >
                      <Upload size={12} strokeWidth={1.75} />
                      <span>Load file</span>
                    </button>
                    <input
                      ref={keyFileInputRef}
                      type="file"
                      className="sr-only"
                      onChange={(e) => void handleKeyFileUpload(e)}
                    />
                  </div>
                  {isEditing && editingHost!.hasPrivateKey && !form.privateKey && (
                    <div className="ssh-stored-pill">
                      <ShieldCheck size={13} strokeWidth={1.75} />
                      <span>Private key stored securely on server (0600). Paste a new key to replace it.</span>
                    </div>
                  )}
                  <textarea
                    id="ssh-key"
                    className="ssh-textarea mono"
                    rows={5}
                    value={form.privateKey}
                    onChange={(e) => setForm((p) => ({ ...p, privateKey: e.target.value }))}
                    placeholder={
                      isEditing && editingHost!.hasPrivateKey
                        ? 'Leave blank to keep existing stored private key…'
                        : '-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----'
                    }
                    spellCheck={false}
                  />
                </div>
                <div className="ssh-field">
                  <label htmlFor="ssh-passphrase">Key Passphrase (optional)</label>
                  <div className="ssh-secret-wrap">
                    <input
                      id="ssh-passphrase"
                      type={showPassphrase ? 'text' : 'password'}
                      className="ssh-input"
                      value={form.passphrase}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, passphrase: e.target.value, clearPassphrase: false }))
                      }
                      placeholder={
                        isEditing && editingHost!.hasPassphrase && !form.clearPassphrase
                          ? 'Saved on server — leave blank to keep'
                          : 'Leave empty if key has no passphrase'
                      }
                      autoComplete="new-password"
                    />
                    <button
                      type="button"
                      className="icon-btn xs ssh-eye-btn"
                      onClick={() => setShowPassphrase((v) => !v)}
                      aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                    >
                      {showPassphrase ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                  {isEditing && editingHost!.hasPassphrase && (
                    <label className="ssh-checkbox-row">
                      <input
                        type="checkbox"
                        checked={form.clearPassphrase}
                        onChange={(e) =>
                          setForm((p) => ({
                            ...p,
                            clearPassphrase: e.target.checked,
                            ...(e.target.checked ? { passphrase: '' } : {}),
                          }))
                        }
                      />
                      <span>Remove saved passphrase</span>
                    </label>
                  )}
                </div>
              </>
            )}

            {form.authType === 'key_path' && (
              <>
                <div className="ssh-field">
                  <label htmlFor="ssh-key-path">Key File Path (on Graviton host)</label>
                  <input
                    id="ssh-key-path"
                    type="text"
                    className="ssh-input mono"
                    value={form.keyPath}
                    onChange={(e) => setForm((p) => ({ ...p, keyPath: e.target.value }))}
                    placeholder="~/.ssh/id_ed25519"
                    required
                    spellCheck={false}
                  />
                </div>
                <div className="ssh-field">
                  <label htmlFor="ssh-keypath-passphrase">Key Passphrase (optional)</label>
                  <div className="ssh-secret-wrap">
                    <input
                      id="ssh-keypath-passphrase"
                      type={showPassphrase ? 'text' : 'password'}
                      className="ssh-input"
                      value={form.passphrase}
                      onChange={(e) =>
                        setForm((p) => ({ ...p, passphrase: e.target.value, clearPassphrase: false }))
                      }
                      placeholder={
                        isEditing && editingHost!.hasPassphrase && !form.clearPassphrase
                          ? 'Saved on server — leave blank to keep'
                          : 'Leave empty if key has no passphrase'
                      }
                      autoComplete="new-password"
                    />
                    <button
                      type="button"
                      className="icon-btn xs ssh-eye-btn"
                      onClick={() => setShowPassphrase((v) => !v)}
                      aria-label={showPassphrase ? 'Hide passphrase' : 'Show passphrase'}
                    >
                      {showPassphrase ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>
                </div>
              </>
            )}

            {form.authType === 'password' && (
              <div className="ssh-field">
                <label htmlFor="ssh-password">SSH Password</label>
                {isEditing && editingHost!.hasPassword && !form.password && (
                  <div className="ssh-stored-pill">
                    <ShieldCheck size={13} strokeWidth={1.75} />
                    <span>Password stored securely on server (0600). Enter a new one to replace it.</span>
                  </div>
                )}
                <div className="ssh-secret-wrap">
                  <input
                    id="ssh-password"
                    type={showPassword ? 'text' : 'password'}
                    className="ssh-input"
                    value={form.password}
                    onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
                    placeholder={
                      isEditing && editingHost!.hasPassword
                        ? 'Leave blank to keep saved password'
                        : 'Enter SSH password'
                    }
                    required={!isEditing || !editingHost!.hasPassword}
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    className="icon-btn xs ssh-eye-btn"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                <span className="ssh-hint">
                  Stored with <code>0600</code> permissions, injected via <code>SSH_ASKPASS</code>, and
                  redacted from all agent command outputs.
                </span>
              </div>
            )}

            {form.authType === 'agent' && (
              <div className="ssh-stored-pill">
                <KeyRound size={13} strokeWidth={1.75} />
                <span>
                  Uses the server&rsquo;s active <code>SSH_AUTH_SOCK</code> agent or default{' '}
                  <code>~/.ssh</code> keys.
                </span>
              </div>
            )}

            <details className="ssh-advanced" open={Boolean(form.defaultDir || form.jumpHost || form.tags || form.notes)}>
              <summary>Context &amp; Connection Options</summary>
              <div className="ssh-advanced-body">
                <div className="ssh-field">
                  <label htmlFor="ssh-default-dir">Default Remote Directory</label>
                  <input
                    id="ssh-default-dir"
                    type="text"
                    className="ssh-input mono"
                    value={form.defaultDir}
                    onChange={(e) => setForm((p) => ({ ...p, defaultDir: e.target.value }))}
                    placeholder="/srv/app"
                    spellCheck={false}
                  />
                </div>

                <div className="ssh-field">
                  <label htmlFor="ssh-jump">Jump / Bastion Host (optional)</label>
                  <input
                    id="ssh-jump"
                    type="text"
                    className="ssh-input mono"
                    value={form.jumpHost}
                    onChange={(e) => setForm((p) => ({ ...p, jumpHost: e.target.value }))}
                    placeholder="bastion-vm or user@bastion.example.com"
                    spellCheck={false}
                  />
                </div>

                <div className="ssh-field">
                  <label htmlFor="ssh-tags">Tags (comma-separated)</label>
                  <input
                    id="ssh-tags"
                    type="text"
                    className="ssh-input"
                    value={form.tags}
                    onChange={(e) => setForm((p) => ({ ...p, tags: e.target.value }))}
                    placeholder="prod, docker, ubuntu"
                  />
                </div>

                <div className="ssh-field">
                  <label htmlFor="ssh-notes">Notes for Agent (non-secret)</label>
                  <textarea
                    id="ssh-notes"
                    className="ssh-textarea"
                    rows={3}
                    value={form.notes}
                    onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
                    placeholder="Ubuntu 24.04, Docker Compose in /srv/app, nginx reverse proxy…"
                  />
                </div>

                <div className="ssh-field">
                  <label htmlFor="ssh-strict">Host Key Verification</label>
                  <select
                    id="ssh-strict"
                    className="ssh-select"
                    value={form.strictHostKeyChecking}
                    onChange={(e) =>
                      setForm((p) => ({
                        ...p,
                        strictHostKeyChecking: e.target.value as SshStrictHostKeyChecking,
                      }))
                    }
                  >
                    <option value="accept-new">Accept new keys automatically (recommended)</option>
                    <option value="yes">Strict — require pre-existing known_hosts entry</option>
                    <option value="no">Skip host key checking (ephemeral/lab VMs)</option>
                  </select>
                </div>
              </div>
            </details>
          </div>

          <footer className="ssh-form-footer">
            <button
              type="button"
              className="btn btn-ghost sm"
              onClick={() => setMode('list')}
              disabled={saving}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary sm" disabled={saving}>
              {saving ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
              <span>{isEditing ? 'Save changes' : 'Save VM'}</span>
            </button>
          </footer>
        </form>
      </div>
    );
  }

  if (mode === 'import') {
    const selectableCount = importCandidates.filter((c) => !c.alreadyExists).length;
    return (
      <div className="ssh-panel">
        <header className="ssh-panel-header">
          <div className="ssh-panel-title-row">
            <button
              type="button"
              className="icon-btn xs"
              onClick={() => setMode('list')}
              aria-label="Back to SSH hosts"
            >
              <ArrowLeft size={15} strokeWidth={1.75} />
            </button>
            <span className="ssh-panel-title">Import from ~/.ssh/config</span>
          </div>
        </header>

        <div className="ssh-panel-body">
          {importError && (
            <div className="ssh-alert error" role="alert">
              <AlertCircle size={14} strokeWidth={1.75} />
              <span>{importError}</span>
            </div>
          )}
          {importLoading ? (
            <div className="ssh-loading">
              <Loader2 size={16} className="spin" />
              <span>Scanning ~/.ssh/config…</span>
            </div>
          ) : importCandidates.length === 0 ? (
            <EmptyState
              icon={<FileKey2 size={22} strokeWidth={1.75} />}
              title="No importable hosts found"
            >
              <p>No concrete Host entries were found in <code>~/.ssh/config</code>.</p>
            </EmptyState>
          ) : (
            <div className="ssh-import-list">
              {importCandidates.map((c) => {
                const checked = selectedImports.has(c.name);
                return (
                  <label
                    key={c.name}
                    className={`ssh-import-row${c.alreadyExists ? ' disabled' : ''}`}
                  >
                    <input
                      type="checkbox"
                      disabled={c.alreadyExists}
                      checked={!c.alreadyExists && checked}
                      onChange={(e) => {
                        setSelectedImports((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(c.name);
                          else next.delete(c.name);
                          return next;
                        });
                      }}
                    />
                    <div className="ssh-import-meta">
                      <div className="ssh-import-name">
                        <span>{c.name}</span>
                        {c.alreadyExists && <span className="oc-badge">Saved</span>}
                      </div>
                      <div className="ssh-import-target">
                        {c.username}@{c.host}
                        {c.port !== 22 ? `:${c.port}` : ''}
                        {c.keyPath ? ` · ${c.keyPath}` : ''}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <footer className="ssh-form-footer">
          <button
            type="button"
            className="btn btn-ghost sm"
            onClick={() => setMode('list')}
            disabled={importing}
          >
            Back
          </button>
          <button
            type="button"
            className="btn btn-primary sm"
            disabled={importing || selectedImports.size === 0 || selectableCount === 0}
            onClick={() => void handleImportSelected()}
          >
            {importing ? <Loader2 size={14} className="spin" /> : <Download size={14} />}
            <span>
              Import{selectedImports.size > 0 ? ` (${selectedImports.size})` : ''}
            </span>
          </button>
        </footer>
      </div>
    );
  }

  return (
    <div className="ssh-panel">
      {hosts.length > 0 && (
        <div className="ssh-toolbar">
          <span
            className="ssh-toolbar-meta"
            title="Saved VMs are automatically available to agents via graviton-ssh MCP tools without sharing raw keys or passwords in chat."
          >
            <Bot size={12} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {hosts.length} {hosts.length === 1 ? 'host' : 'hosts'} · Agent-ready
            </span>
          </span>

          <div className="ssh-panel-actions">
            <button
              type="button"
              className="btn btn-ghost xs"
              onClick={() => void openImportView()}
              title="Import hosts from ~/.ssh/config"
            >
              <Download size={12} strokeWidth={1.75} />
              <span>Import</span>
            </button>
            <button
              type="button"
              className="btn btn-primary xs"
              onClick={openAddForm}
              title="Add a new VM SSH host"
            >
              <Plus size={12} strokeWidth={2} />
              <span>Add</span>
            </button>
          </div>
        </div>
      )}

      {hosts.length >= 2 && (
        <div className="ssh-search-bar">
          <Search size={13} strokeWidth={1.75} className="ssh-search-icon" />
          <input
            type="search"
            className="ssh-search-input"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter VMs by name, IP, tag…"
            aria-label="Filter saved SSH VMs"
          />
          {search && (
            <button
              type="button"
              className="icon-btn xs"
              onClick={() => setSearch('')}
              aria-label="Clear filter"
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      <div className="ssh-panel-body">
        {loading && hosts.length === 0 ? (
          <div className="ssh-loading">
            <Loader2 size={16} className="spin" />
            <span>Loading SSH hosts…</span>
          </div>
        ) : hosts.length === 0 ? (
          <EmptyState
            icon={<Server size={22} strokeWidth={1.75} />}
            title="No VMs saved yet"
          >
            <p>
              Store VM SSH keys or passwords securely on the server (<code>0600</code>). Then mention{' '}
              <code>@vm:name</code> or just say <em>&ldquo;connect to prod-api&rdquo;</em> — no
              resending credentials.
            </p>
            <div className="ssh-empty-actions">
              <button type="button" className="btn btn-primary sm" onClick={openAddForm}>
                <Plus size={14} strokeWidth={2} />
                <span>Add VM</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost sm"
                onClick={() => void openImportView()}
              >
                <Download size={14} strokeWidth={1.75} />
                <span>Import ~/.ssh/config</span>
              </button>
            </div>
          </EmptyState>
        ) : filteredHosts.length === 0 ? (
          <EmptyState icon={<Search size={20} strokeWidth={1.75} />} title="No matching VMs">
            <p>No saved SSH hosts match &ldquo;{search}&rdquo;.</p>
          </EmptyState>
        ) : (
          <div className="ssh-host-list">
            {filteredHosts.map((h) => {
              const isTesting = testingId === h.id;
              const isConfirmingDelete = confirmDeleteId === h.id;
              const statusTone =
                h.lastTestOk === true ? 'ok' : h.lastTestOk === false ? 'err' : 'idle';
              const target = `${h.username}@${h.host}${h.port !== 22 ? `:${h.port}` : ''}`;

              return (
                <article key={h.id} className="ssh-host-card">
                  <div className="ssh-host-top">
                    <div className="ssh-host-identity">
                      <span
                        className={`ssh-status-dot tone-${statusTone}`}
                        title={
                          h.lastTestOk === true
                            ? `Connected ${h.lastTestedAt ? formatRelativeTime(h.lastTestedAt) : ''}${h.lastTestLatencyMs !== undefined ? ` (${h.lastTestLatencyMs}ms)` : ''}`
                            : h.lastTestOk === false
                              ? `Last test failed: ${h.lastTestError || 'Unknown error'}`
                              : 'Not tested yet'
                        }
                      />
                      <span className="ssh-host-name" title={h.name}>
                        {h.name}
                      </span>
                      <span className="ssh-auth-pill">
                        {h.hasPassphrase && <Lock size={10} strokeWidth={2} aria-hidden="true" />}
                        <span>{authBadgeLabel(h.authType)}</span>
                      </span>
                    </div>

                    <div className="ssh-host-top-right">
                      {h.lastTestOk === true && h.lastTestLatencyMs !== undefined && (
                        <span className="ssh-latency ok" title="Last successful connection latency">
                          {h.lastTestLatencyMs}ms
                        </span>
                      )}
                      {h.lastTestOk === false && (
                        <span className="ssh-latency err" title={h.lastTestError || 'Connection failed'}>
                          Failed
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="ssh-host-target-row">
                    <code className="ssh-host-target-addr" title={target}>
                      {target}
                    </code>
                    {!isConfirmingDelete && (
                      <div className="ssh-host-manage">
                        <button
                          type="button"
                          className="ssh-icon-btn"
                          onClick={() => openEditForm(h)}
                          title={`Edit ${h.name}`}
                          aria-label={`Edit ${h.name}`}
                        >
                          <Pencil size={12} strokeWidth={1.75} />
                        </button>
                        <button
                          type="button"
                          className="ssh-icon-btn danger"
                          onClick={() => setConfirmDeleteId(h.id)}
                          title={`Delete ${h.name}`}
                          aria-label={`Delete ${h.name}`}
                        >
                          <Trash2 size={12} strokeWidth={1.75} />
                        </button>
                      </div>
                    )}
                  </div>

                  {(h.jumpHost || h.defaultDir) && (
                    <div className="ssh-host-meta">
                      {h.jumpHost && (
                        <span className="ssh-meta-chip" title={`Jump host: ${h.jumpHost}`}>
                          via {h.jumpHost}
                        </span>
                      )}
                      {h.defaultDir && (
                        <span className="ssh-meta-chip" title={`Default dir: ${h.defaultDir}`}>
                          <FolderOpen size={10} strokeWidth={1.75} />
                          <span>{h.defaultDir}</span>
                        </span>
                      )}
                    </div>
                  )}

                  {h.tags && h.tags.length > 0 && (
                    <div className="ssh-tags">
                      {h.tags.map((tag) => (
                        <span key={tag} className="ssh-tag">
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}

                  {h.notes && <p className="ssh-host-notes">{h.notes}</p>}

                  {h.lastTestOk === false && h.lastTestError && (
                    <div className="ssh-host-error" title={h.lastTestError}>
                      <AlertCircle size={12} strokeWidth={1.75} />
                      <span>{h.lastTestError}</span>
                    </div>
                  )}

                  {isConfirmingDelete ? (
                    <div className="ssh-confirm-row">
                      <span>Delete &ldquo;{h.name}&rdquo;?</span>
                      <div className="ssh-confirm-actions">
                        <button
                          type="button"
                          className="btn btn-ghost xs"
                          onClick={() => setConfirmDeleteId(null)}
                          disabled={deletingId === h.id}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger xs"
                          onClick={() => void handleDeleteHost(h)}
                          disabled={deletingId === h.id}
                        >
                          {deletingId === h.id ? (
                            <Loader2 size={12} className="spin" />
                          ) : (
                            <Trash2 size={12} />
                          )}
                          <span>Delete</span>
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="ssh-host-actions">
                      <button
                        type="button"
                        className="ssh-action-btn"
                        onClick={() => onMentionHost(h)}
                        title={`Insert @vm:${h.name} into the prompt`}
                      >
                        <AtSign size={12} strokeWidth={1.75} />
                        <span>Mention</span>
                      </button>
                      <button
                        type="button"
                        className="ssh-action-btn"
                        onClick={() => onConnectHost(h)}
                        title={`Ask the agent to connect to ${h.name}`}
                      >
                        <Terminal size={12} strokeWidth={1.75} />
                        <span>Connect</span>
                      </button>
                      <button
                        type="button"
                        className="ssh-action-btn"
                        onClick={() => void handleTestHost(h)}
                        disabled={Boolean(testingId)}
                        title="Test SSH connection"
                      >
                        {isTesting ? (
                          <Loader2 size={12} className="spin" />
                        ) : (
                          <Wifi size={12} strokeWidth={1.75} />
                        )}
                        <span>{isTesting ? 'Testing…' : 'Test'}</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </div>

      {hosts.length > 0 && (
        <footer className="ssh-panel-footer">
          <Plug size={11} strokeWidth={1.75} aria-hidden="true" />
          <span>
            Mention <code>@vm:{hosts[0]!.name}</code> or say <em>&ldquo;connect to {hosts[0]!.name}&rdquo;</em>
          </span>
        </footer>
      )}
    </div>
  );
});
