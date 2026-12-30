import { useEffect, useState } from 'react';
import { Download, LogOut, MoreHorizontal, Pencil, Plus, RefreshCw, Trash2, X } from 'lucide-react';
import type { ClaudeAccountSummary, ClaudeInstallStatus, ClaudeProviderStatus } from '@graviton/shared';
import { api } from '../../lib/api';
import { ClaudeSignIn } from '../ClaudeSignIn';
import { ConfirmDialog, PromptDialog } from '../files/ConfirmDialog';
import { Menu, MenuItem, type MenuAnchor } from '../sidebar/Menu';
import {
  CopyButton,
  InlineConfirmButton,
  SecretInput,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
  SettingsToggle,
} from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

type Asking = { kind: 'add' } | { kind: 'rename' | 'signout' | 'remove'; account: ClaudeAccountSummary };

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

function InstallProgress({ install, busy, onCancel }: { install: ClaudeInstallStatus; busy: boolean; onCancel: () => void }) {
  const { phase, version, downloadedBytes = 0, totalBytes } = install;
  const pct = phase === 'installing' ? 100 : totalBytes ? Math.floor((downloadedBytes / totalBytes) * 100) : 0;
  return (
    <div className="settings-install">
      <div className="settings-inline">
        <span role="status">{phase === 'installing' ? 'Setting up the Claude CLI…' : `Downloading the Claude CLI${version ? ` ${version}` : ''}…`}</span>
        {phase === 'downloading' && totalBytes && (
          <span className="settings-install-size">
            {megabytes(downloadedBytes)} of {megabytes(totalBytes)} MB
          </span>
        )}
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </button>
      </div>
      <span className="meter" role="progressbar" aria-label="Claude CLI installation" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <span style={{ width: `${pct}%` }} />
      </span>
    </div>
  );
}

export function ClaudeTab({
  claude: shared,
  onFeedback,
}: {
  claude: ClaudeProviderStatus;
  onFeedback: (fb: SettingsFeedback | null) => void;
}) {
  // Answers to this page's own changes arrive before the broadcast to every open window.
  const [claude, setClaude] = useState(shared);
  useEffect(() => setClaude(shared), [shared]);

  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [menu, setMenu] = useState<{ account: ClaudeAccountSummary; anchor: MenuAnchor } | null>(null);
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const [flowActive, setFlowActive] = useState(false);
  /** The user has just asked for Claude here, so lead on to the sign-in link without another click. */
  const [eager, setEager] = useState(false);
  const [binary, setBinary] = useState(shared.binaryPath);
  const [model, setModel] = useState('');
  const [variable, setVariable] = useState({ name: '', value: '' });

  useEffect(() => setBinary(shared.binaryPath), [shared.binaryPath]);

  /** One change at a time, with its result shown at the top of the page. */
  const run = async (action: () => Promise<ClaudeProviderStatus | void>, done?: string): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    onFeedback(null);
    try {
      const next = await action();
      if (next) setClaude(next);
      if (done) onFeedback({ kind: 'ok', text: done });
      return true;
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      setBusy(false);
    }
  };
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };

  const { install } = claude;
  const installing = install.phase === 'downloading' || install.phase === 'installing';
  const [pollFailed, setPollFailed] = useState(0);
  useEffect(() => {
    if (!installing) return;
    let alive = true;
    const timer = window.setTimeout(
      () =>
        api.getClaude().then(
          (next) => alive && setClaude(next),
          () => alive && setPollFailed((n) => n + 1),
        ),
      1000,
    );
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [installing, claude, pollFailed]);

  const activeAccount = claude.accounts.find((a) => a.active) ?? claude.accounts[0]!;
  const usable = claude.installed && claude.versionOk;
  const signInId = signingIn ?? (usable && !claude.signedIn && !claude.checking ? activeAccount.id : null);
  const signInAccount = claude.accounts.find((a) => a.id === signInId);

  const describe = (a: ClaudeAccountSummary): string => {
    if (!a.active) return a.isDefault ? 'The sign-in Claude uses in a terminal here' : 'Not in use';
    if (claude.checking) return 'Checking…';
    if (!claude.signedIn) return 'Not signed in';
    return [claude.authLabel, claude.email].filter(Boolean).join(', ') || 'Signed in';
  };

  return (
    <div className="settings-section">
      <SettingsPageHeader
        title="Claude"
        desc="Use Claude’s models with your own Claude account, through the Claude CLI on this server."
        action={
          claude.enabled && (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy || claude.checking}
              onClick={() => void run(api.refreshClaude)}
            >
              <RefreshCw size={14} className={claude.checking ? 'spin' : ''} />
              Check again
            </button>
          )
        }
      />

      <SettingsGroup>
        <SettingsToggle
          label="Use Claude"
          help="Adds its models to the model list. If the Claude CLI is not on this server yet, Graviton installs it."
          checked={claude.enabled}
          disabled={busy}
          onChange={(enabled) => {
            setEager(enabled);
            void run(() => api.saveClaude({ enabled }));
          }}
        />
      </SettingsGroup>

      {claude.enabled && !claude.checking && !installing && !signInAccount && claude.issue && (
        <div className="settings-banner warn" role="alert">
          {(!usable && install.phase === 'error' && install.error) || claude.issue}
        </div>
      )}

      {claude.enabled && (installing || (!claude.checking && !usable)) && (
        <SettingsGroup title={claude.installed ? 'Update the Claude CLI' : 'Install the Claude CLI'}>
          {installing ? (
            <InstallProgress install={install} busy={busy} onCancel={() => void run(api.cancelClaudeInstall)} />
          ) : (
            <>
              <SettingsRow
                label={claude.installed ? 'Get the latest version' : 'Install it on this server'}
                help="Downloads about 330 MB from Anthropic and checks it before use."
              >
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => {
                    setEager(true);
                    void run(api.installClaude);
                  }}
                >
                  <Download size={14} />
                  {install.phase === 'error' ? 'Try again' : claude.installed ? 'Update' : 'Install'}
                </button>
              </SettingsRow>
              <SettingsRow stacked label="Or use a terminal on the server" help="Then choose Check again.">
                <div className="settings-inline">
                  <code className="settings-code">{claude.installCommand}</code>
                  <CopyButton value={claude.installCommand} label="the command" />
                </div>
              </SettingsRow>
            </>
          )}
        </SettingsGroup>
      )}

      {claude.enabled && usable && (
        <>
          <SettingsGroup
            title="Claude accounts"
            desc="Claude keeps each sign-in in its own folder. Graviton never switches between accounts by itself."
            action={
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setAsking({ kind: 'add' })}>
                <Plus size={15} />
                Add account
              </button>
            }
          >
            <ul className="settings-list" aria-label="Claude accounts">
              {claude.accounts.map((a) => (
                <li key={a.id}>
                  <div>
                    <strong>{a.name}</strong>
                    {a.active && <span className="panel-tag is-on">In use</span>}
                    <span className={a.active && !claude.signedIn && !claude.checking ? 'is-warn' : undefined}>{describe(a)}</span>
                  </div>
                  {!a.active && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={busy}
                      onClick={() => void run(() => api.activateClaudeAccount(a.id), `Now using ${a.name}.`)}
                    >
                      Use this one
                    </button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Actions for ${a.name}`}
                    aria-haspopup="menu"
                    disabled={busy}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenu({ account: a, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                    }}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                </li>
              ))}
            </ul>

            {signInAccount && (
              <div className="settings-sheet">
                <header>
                  <strong>Sign in to {signInAccount.isDefault ? 'Claude' : signInAccount.name}</strong>
                  {signingIn && !flowActive && (
                    <button type="button" className="icon-btn" aria-label="Close sign-in" title="Close" onClick={() => setSigningIn(null)}>
                      <X size={15} />
                    </button>
                  )}
                </header>
                <ClaudeSignIn
                  key={signInAccount.id}
                  accountId={signInAccount.id}
                  autoStart={eager || Boolean(signingIn)}
                  onActiveChange={(running) => {
                    setFlowActive(running);
                    // Once is enough: a link the user cancels must not come back by itself.
                    if (running) setEager(false);
                  }}
                  onSignedIn={() => {
                    setSigningIn(null);
                    setFlowActive(false);
                    void run(api.refreshClaude, 'Signed in to Claude.');
                  }}
                />
              </div>
            )}
          </SettingsGroup>

          <SettingsGroup
            title="Environment variables"
            desc={`For ${activeAccount.name}. Use ANTHROPIC_API_KEY to pay with a key, or ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN for a gateway.`}
          >
            {activeAccount.envNames.map((name) => (
              <SettingsRow key={name} label={name} help="Set. The value stays on the server and is not shown again.">
                <InlineConfirmButton
                  confirmLabel="Remove"
                  className="btn btn-ghost"
                  ariaLabel={`Remove ${name}`}
                  disabled={busy}
                  onConfirm={async () => {
                    await run(() => api.setClaudeEnv(activeAccount.id, name, null), `${name} removed.`);
                  }}
                >
                  Remove
                </InlineConfirmButton>
              </SettingsRow>
            ))}
            <SettingsRow stacked label="Add a variable">
              <div className="settings-inline">
                <input
                  type="text"
                  className="field-input"
                  aria-label="Variable name"
                  placeholder="ANTHROPIC_API_KEY"
                  value={variable.name}
                  onChange={(e) => setVariable((v) => ({ ...v, name: e.target.value.trim() }))}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <SecretInput
                  value={variable.value}
                  onChange={(value) => setVariable((v) => ({ ...v, value }))}
                  placeholder="Value"
                  ariaLabel="Variable value"
                  disabled={busy}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !variable.name}
                  onClick={() =>
                    void run(() => api.setClaudeEnv(activeAccount.id, variable.name, variable.value), `${variable.name} saved.`).then(
                      (ok) => ok && setVariable({ name: '', value: '' }),
                    )
                  }
                >
                  Save
                </button>
              </div>
            </SettingsRow>
          </SettingsGroup>

          <SettingsGroup title="Claude models">
            <SettingsToggle
              label="Fast mode"
              help="Quicker answers on models that support it. Costs more, or uses up plan limits faster."
              checked={claude.fastMode}
              disabled={busy}
              onChange={(fastMode) => void run(() => api.saveClaude({ fastMode }))}
            />
            <SettingsRow stacked label="Extra models" help="Claude lists its own models. Add an ID here if one is missing, or if you use a gateway.">
              {claude.customModels.length > 0 && (
                <ul className="settings-list" aria-label="Extra models">
                  {claude.customModels.map((id) => (
                    <li key={id}>
                      <div>
                        <strong>{id}</strong>
                      </div>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Remove ${id}`}
                        disabled={busy}
                        onClick={() => void run(() => api.saveClaude({ customModels: claude.customModels.filter((m) => m !== id) }))}
                      >
                        <X size={15} />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <div className="settings-inline">
                <input
                  type="text"
                  className="field-input"
                  aria-label="Model ID"
                  placeholder="Model ID"
                  value={model}
                  onChange={(e) => setModel(e.target.value.trim())}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={busy || !model}
                  onClick={() =>
                    void run(() => api.saveClaude({ customModels: [...claude.customModels, model] }), `${model} added.`).then(
                      (ok) => ok && setModel(''),
                    )
                  }
                >
                  Add
                </button>
              </div>
            </SettingsRow>
          </SettingsGroup>
        </>
      )}

      {claude.enabled && (
        <SettingsGroup title="Claude CLI">
          {claude.version && <SettingsRow label="Version">{claude.version}</SettingsRow>}
          <SettingsRow
            stacked
            label="Location of claude"
            help={claude.resolvedPath ? `In use: ${claude.resolvedPath}` : 'Leave empty to find it automatically.'}
          >
            <div className="settings-inline">
              <input
                type="text"
                className="field-input"
                aria-label="Location of claude"
                placeholder="Found automatically"
                value={binary}
                onChange={(e) => setBinary(e.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
              />
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy || binary.trim() === claude.binaryPath}
                onClick={() => void run(() => api.saveClaude({ binaryPath: binary.trim() }), 'Location saved.')}
              >
                Save
              </button>
            </div>
          </SettingsRow>
        </SettingsGroup>
      )}

      {menu && (
        <Menu anchor={menu.anchor} title={menu.account.name} onClose={() => setMenu(null)}>
          <MenuItem icon={<RefreshCw size={16} />} onSelect={choose(() => setSigningIn(menu.account.id))}>
            {menu.account.active && claude.signedIn ? 'Sign in again' : 'Sign in'}
          </MenuItem>
          {!menu.account.isDefault && (
            <MenuItem icon={<Pencil size={16} />} onSelect={choose(() => setAsking({ kind: 'rename', account: menu.account }))}>
              Rename
            </MenuItem>
          )}
          <MenuItem danger icon={<LogOut size={16} />} onSelect={choose(() => setAsking({ kind: 'signout', account: menu.account }))}>
            Sign out
          </MenuItem>
          {!menu.account.isDefault && (
            <MenuItem danger icon={<Trash2 size={16} />} onSelect={choose(() => setAsking({ kind: 'remove', account: menu.account }))}>
              Remove
            </MenuItem>
          )}
        </Menu>
      )}

      {asking?.kind === 'add' && (
        <PromptDialog
          title="Add a Claude account"
          label="What should it be called here?"
          placeholder="Work"
          confirmLabel="Continue"
          hint="You sign in to Claude in the next step."
          onCancel={() => setAsking(null)}
          onSubmit={async (name) => {
            const { account, status } = await api.createClaudeAccount(name);
            setClaude(status);
            setAsking(null);
            setSigningIn(account.id);
          }}
        />
      )}
      {asking?.kind === 'rename' && (
        <PromptDialog
          title="Rename account"
          label="Name"
          initial={asking.account.name}
          confirmLabel="Rename"
          onCancel={() => setAsking(null)}
          onSubmit={async (name) => {
            setClaude(await api.renameClaudeAccount(asking.account.id, name));
            setAsking(null);
          }}
        />
      )}
      {asking?.kind === 'signout' && (
        <ConfirmDialog
          title={`Sign out of ${asking.account.isDefault ? 'Claude on this computer' : asking.account.name}?`}
          message={
            <p>
              {asking.account.isDefault
                ? 'This is the sign-in Claude uses everywhere on this computer, so Claude in a terminal and in other apps is signed out as well.'
                : 'You can sign in again at any time.'}
            </p>
          }
          confirmLabel="Sign out"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void run(() => api.signOutClaudeAccount(asking.account.id), 'Signed out.');
          }}
        />
      )}
      {asking?.kind === 'remove' && (
        <ConfirmDialog
          title={`Remove ${asking.account.name}?`}
          message={
            <p>
              Its sign-in, settings and Claude’s own record of its conversations are deleted from this server. Your sessions here stay, and
              the Claude account itself is not affected.
            </p>
          }
          confirmLabel="Remove"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            if (signingIn === asking.account.id) setSigningIn(null);
            void run(() => api.removeClaudeAccount(asking.account.id), `${asking.account.name} removed.`);
          }}
        />
      )}
    </div>
  );
}
