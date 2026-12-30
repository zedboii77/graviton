import { useState } from 'react';
import { LogIn, LogOut, MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { AccountProfileSummary, AntigravityAuthMethod, RuntimeStatus } from '@graviton/shared';
import { ConfirmDialog, PromptDialog } from '../files/ConfirmDialog';
import { GoogleSignIn } from '../GoogleSignIn';
import { Menu, MenuItem, type MenuAnchor } from '../sidebar/Menu';
import {
  InlineConfirmButton,
  SecretInput,
  SettingsActionBar,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from './SettingsPrimitives';
import type { SettingsFeedback, SettingsTab } from './types';

const METHODS: Array<{ id: AntigravityAuthMethod; label: string; help: string }> = [
  { id: 'oauth-personal', label: 'Google account', help: 'Your own Google account and its Antigravity plan.' },
  { id: 'gemini-api-key', label: 'Gemini API key', help: 'Pay per use with a key from Google AI Studio.' },
  { id: 'oauth-business', label: 'Gemini Enterprise', help: 'A work or school account with a Google Cloud project.' },
  { id: 'agent-platform', label: 'Vertex AI (Agent Platform)', help: 'An API key, or a Google Cloud project and location.' },
  {
    id: 'openai-compatible',
    label: 'Custom provider only',
    help: 'No Google sign-in at all. To use a custom provider next to Google, keep Google account here and set it up under Custom provider.',
  },
];

export interface AccountTabProps {
  runtime: RuntimeStatus;
  currentAuth: AntigravityAuthMethod;
  hasGeminiApiKey?: boolean;
  gcpProjectInput: string;
  gcpLocationInput: string;
  gcpDirty: boolean;
  onChangeGcpProject: (value: string) => void;
  onChangeGcpLocation: (value: string) => void;
  onDiscardGcp: () => void;
  /** Typed but not saved yet; kept by the window so it survives a look at another page. */
  apiKeyDraft: string;
  onChangeApiKeyDraft: (value: string) => void;
  signInProfileId: string;
  onChangeSignInProfileId: (id: string) => void;
  signInPanelOpen: boolean;
  onChangeSignInPanelOpen: (open: boolean) => void;
  signInFlowActive: boolean;
  onChangeSignInFlowActive: (active: boolean) => void;
  onSaveGeminiApiKey?: (apiKey: string) => Promise<void>;
  onSelectAuthMethod?: (method: AntigravityAuthMethod) => Promise<void>;
  onSaveGcp?: (project: string, location: string) => Promise<void>;
  onSignedIn?: () => Promise<void> | void;
  onCreateProfile?: (name: string) => Promise<AccountProfileSummary>;
  onActivateProfile?: (profileId: string) => Promise<void>;
  onLogoutProfile?: (profileId: string) => Promise<void>;
  onRenameProfile?: (profileId: string, name: string) => Promise<void>;
  onDeleteProfile?: (profileId: string) => Promise<void>;
  onSwitchTab: (tab: SettingsTab) => void;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

type Asking =
  | { kind: 'method'; method: AntigravityAuthMethod }
  | { kind: 'add' }
  | { kind: 'rename' | 'logout' | 'delete'; profile: AccountProfileSummary };

export function AccountTab({
  runtime,
  currentAuth,
  hasGeminiApiKey,
  gcpProjectInput,
  gcpLocationInput,
  gcpDirty,
  onChangeGcpProject,
  onChangeGcpLocation,
  onDiscardGcp,
  apiKeyDraft,
  onChangeApiKeyDraft,
  signInProfileId,
  onChangeSignInProfileId,
  signInPanelOpen,
  onChangeSignInPanelOpen,
  signInFlowActive,
  onChangeSignInFlowActive,
  onSaveGeminiApiKey,
  onSelectAuthMethod,
  onSaveGcp,
  onSignedIn,
  onCreateProfile,
  onActivateProfile,
  onLogoutProfile,
  onRenameProfile,
  onDeleteProfile,
  onSwitchTab,
  onFeedback,
}: AccountTabProps) {
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [menu, setMenu] = useState<{ profile: AccountProfileSummary; anchor: MenuAnchor } | null>(null);

  const usesKey = currentAuth === 'gemini-api-key' || currentAuth === 'agent-platform';
  const usesGcp = currentAuth === 'oauth-business' || currentAuth === 'agent-platform';
  const method = METHODS.find((m) => m.id === currentAuth) ?? METHODS[0]!;
  const showSignIn = Boolean(runtime.authRequired) || signInPanelOpen || signInFlowActive;

  const profiles: AccountProfileSummary[] = runtime.profiles?.length
    ? runtime.profiles
    : [
        {
          id: runtime.activeProfileId ?? 'default',
          name: runtime.activeProfileName ?? 'Primary',
          isPrimary: true,
          active: true,
          profilePath: runtime.profilePath ?? '',
          ...(runtime.accountTier ? { accountTier: runtime.accountTier } : {}),
          createdAt: 0,
        },
      ];
  const signInProfile =
    profiles.find((p) => p.id === signInProfileId) ?? profiles.find((p) => p.active) ?? profiles[0];

  const isSignedIn = (p: AccountProfileSummary): boolean =>
    p.active ? !runtime.authRequired : Boolean(p.lastSignedInAt || p.accountTier);

  /** One change at a time, with its result shown at the top of the page. */
  const run = async (action: () => Promise<void> | undefined, done: string) => {
    if (busy) return;
    setBusy(true);
    onFeedback(null);
    try {
      await action();
      onFeedback({ kind: 'ok', text: done });
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const signIn = (p: AccountProfileSummary) => {
    onChangeSignInProfileId(p.id);
    onChangeSignInPanelOpen(true);
  };
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };

  return (
    <form
      className="settings-section"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => onSaveGcp?.(gcpProjectInput.trim(), gcpLocationInput.trim()), 'Project and location saved.');
      }}
    >
      <SettingsPageHeader title="Account" desc="Who Graviton signs in as, and what pays for the models." />

      {runtime.authConfigIssue && (
        <div className="settings-banner warn" role="alert">
          {runtime.authConfigIssue}
        </div>
      )}

      <SettingsGroup>
        <SettingsRow label="Sign in with" help={method.help}>
          <select
            className="field-select"
            aria-label="Sign in with"
            value={currentAuth}
            disabled={!onSelectAuthMethod || busy}
            onChange={(e) => setAsking({ kind: 'method', method: e.target.value as AntigravityAuthMethod })}
          >
            {METHODS.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </SettingsRow>
        {currentAuth === 'openai-compatible' && (
          <SettingsRow label="Your provider" help="Its address, key and models are on their own page.">
            <button type="button" className="btn btn-primary" onClick={() => onSwitchTab('providers')}>
              Open Custom provider
            </button>
          </SettingsRow>
        )}
      </SettingsGroup>

      {currentAuth === 'oauth-personal' && (
        <SettingsGroup
          title="Google accounts"
          desc="Each account keeps its own sign-in. Graviton never switches between them by itself."
          action={
            onCreateProfile && (
              <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => setAsking({ kind: 'add' })}>
                <Plus size={15} />
                Add account
              </button>
            )
          }
        >
          <ul className="settings-list" aria-label="Google accounts">
            {profiles.map((p) => {
              const signedIn = isSignedIn(p);
              return (
                <li key={p.id}>
                  <div>
                    <strong>{p.name}</strong>
                    {p.active && <span className="panel-tag is-on">In use</span>}
                    <span className={p.active && runtime.authRequired ? 'is-warn' : undefined}>
                      {signedIn
                        ? [
                            p.accountTier,
                            `${p.accountTier ? 's' : 'S'}igned in${p.lastSignedInAt ? ` ${new Date(p.lastSignedInAt).toLocaleDateString()}` : ''}`,
                          ]
                            .filter(Boolean)
                            .join(', ')
                        : 'Not signed in'}
                    </span>
                  </div>
                  {!signedIn ? (
                    <button
                      type="button"
                      className={`btn ${p.active ? 'btn-primary' : 'btn-ghost'}`}
                      disabled={busy || !runtime.agyInstalled}
                      onClick={() => signIn(p)}
                    >
                      Sign in
                    </button>
                  ) : (
                    !p.active &&
                    onActivateProfile && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={busy}
                        onClick={() =>
                          void run(async () => {
                            await onActivateProfile(p.id);
                            onChangeSignInProfileId(p.id);
                          }, `Now using ${p.name}.`)
                        }
                      >
                        Use this one
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={`Actions for ${p.name}`}
                    aria-haspopup="menu"
                    disabled={busy}
                    onClick={(e) => {
                      const r = e.currentTarget.getBoundingClientRect();
                      setMenu({ profile: p, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                    }}
                  >
                    <MoreHorizontal size={16} />
                  </button>
                </li>
              );
            })}
          </ul>

          {!runtime.agyInstalled && (
            <p className="settings-note">
              Signing in needs the Antigravity CLI, which was not found.{' '}
              <button type="button" className="settings-inline-link" onClick={() => onSwitchTab('runtime')}>
                Set it up
              </button>
            </p>
          )}

          {showSignIn && signInProfile && (
            <div className="settings-sheet">
              <header>
                <strong>Sign in to {signInProfile.name}</strong>
                {!runtime.authRequired && !signInFlowActive && (
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Close sign-in"
                    title="Close"
                    onClick={() => onChangeSignInPanelOpen(false)}
                  >
                    <X size={15} />
                  </button>
                )}
              </header>
              <GoogleSignIn
                profileId={signInProfile.id}
                profileName={signInProfile.name}
                disabled={!runtime.agyInstalled}
                onPhaseChange={(phase) =>
                  onChangeSignInFlowActive(phase === 'starting' || phase === 'awaiting-code' || phase === 'verifying')
                }
                onSignedIn={async () => {
                  await onSignedIn?.();
                  onChangeSignInFlowActive(false);
                  onChangeSignInPanelOpen(false);
                }}
              />
            </div>
          )}
        </SettingsGroup>
      )}

      {(usesKey || usesGcp) && (
        <SettingsGroup title={usesKey && usesGcp ? 'Key or project' : usesKey ? 'Key' : 'Project'}>
          {usesKey && (
            <SettingsRow
              stacked
              label="API key"
              help={
                hasGeminiApiKey
                  ? 'A key is in use. It is kept in memory only, so it has to be entered again after Graviton restarts.'
                  : 'Kept in memory only and never written to disk, so it has to be entered again after Graviton restarts.'
              }
            >
              <div className="settings-inline">
                <SecretInput
                  value={apiKeyDraft}
                  onChange={onChangeApiKeyDraft}
                  placeholder={hasGeminiApiKey ? 'Enter a new key to replace it' : 'Paste your key'}
                  ariaLabel="API key"
                  disabled={!onSaveGeminiApiKey || busy}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!onSaveGeminiApiKey || busy || !apiKeyDraft.trim()}
                  onClick={() =>
                    void run(async () => {
                      await onSaveGeminiApiKey?.(apiKeyDraft.trim());
                      onChangeApiKeyDraft('');
                    }, 'Key saved.')
                  }
                >
                  Use key
                </button>
                {hasGeminiApiKey && (
                  <InlineConfirmButton
                    confirmLabel="Remove key"
                    className="btn btn-ghost"
                    ariaLabel="Remove the key in use"
                    disabled={!onSaveGeminiApiKey || busy}
                    onConfirm={() => run(async () => onSaveGeminiApiKey?.(''), 'Key removed.')}
                  >
                    Remove
                  </InlineConfirmButton>
                )}
              </div>
            </SettingsRow>
          )}
          {usesGcp && (
            <>
              <SettingsRow label="Google Cloud project" help={usesKey ? 'Not needed when you use a key.' : undefined}>
                <input
                  type="text"
                  className="field-input"
                  placeholder="my-project-123"
                  aria-label="Google Cloud project"
                  value={gcpProjectInput}
                  onChange={(e) => onChangeGcpProject(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </SettingsRow>
              <SettingsRow label="Location">
                <input
                  type="text"
                  className="field-input"
                  placeholder="us-central1"
                  aria-label="Google Cloud location"
                  value={gcpLocationInput}
                  onChange={(e) => onChangeGcpLocation(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
              </SettingsRow>
            </>
          )}
          {currentAuth === 'oauth-business' && (
            <p className="settings-note">
              Gemini Enterprise signs in from a terminal on this server.{' '}
              <button type="button" className="settings-inline-link" onClick={() => onSwitchTab('runtime')}>
                Show the command
              </button>
            </p>
          )}
        </SettingsGroup>
      )}

      <SettingsActionBar dirty={gcpDirty} busy={busy && gcpDirty} onDiscard={onDiscardGcp} />

      {menu && (
        <Menu anchor={menu.anchor} title={menu.profile.name} onClose={() => setMenu(null)}>
          {isSignedIn(menu.profile) && runtime.agyInstalled && (
            <MenuItem icon={<LogIn size={16} />} onSelect={choose(() => signIn(menu.profile))}>
              Sign in again
            </MenuItem>
          )}
          {onRenameProfile && (
            <MenuItem icon={<Pencil size={16} />} onSelect={choose(() => setAsking({ kind: 'rename', profile: menu.profile }))}>
              Rename
            </MenuItem>
          )}
          {onLogoutProfile && isSignedIn(menu.profile) && runtime.agyInstalled && (
            <MenuItem danger icon={<LogOut size={16} />} onSelect={choose(() => setAsking({ kind: 'logout', profile: menu.profile }))}>
              Sign out
            </MenuItem>
          )}
          {onDeleteProfile && !menu.profile.isPrimary && (
            <MenuItem danger icon={<Trash2 size={16} />} onSelect={choose(() => setAsking({ kind: 'delete', profile: menu.profile }))}>
              Remove
            </MenuItem>
          )}
        </Menu>
      )}

      {asking?.kind === 'method' && (
        <ConfirmDialog
          title={`Sign in with ${METHODS.find((m) => m.id === asking.method)?.label}?`}
          message={<p>Every session uses it from the next message on. {method.label} stays set up, so you can switch back.</p>}
          confirmLabel="Switch"
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void run(async () => onSelectAuthMethod?.(asking.method), 'Sign-in method changed.');
          }}
        />
      )}
      {asking?.kind === 'add' && (
        <PromptDialog
          title="Add a Google account"
          label="What should it be called here?"
          placeholder="Work"
          confirmLabel="Continue"
          hint="You sign in to Google in the next step."
          onCancel={() => setAsking(null)}
          onSubmit={async (name) => {
            const created = await onCreateProfile!(name.slice(0, 48));
            setAsking(null);
            signIn(created);
          }}
        />
      )}
      {asking?.kind === 'rename' && (
        <PromptDialog
          title="Rename account"
          label="Name"
          initial={asking.profile.name}
          confirmLabel="Rename"
          onCancel={() => setAsking(null)}
          onSubmit={async (name) => {
            await onRenameProfile!(asking.profile.id, name.slice(0, 48));
            setAsking(null);
          }}
        />
      )}
      {asking?.kind === 'logout' && (
        <ConfirmDialog
          title={`Sign out of ${asking.profile.name}?`}
          message={<p>{asking.profile.active ? 'Sessions cannot reach the models until you sign in again.' : 'You can sign in again at any time.'}</p>}
          confirmLabel="Sign out"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void run(async () => onLogoutProfile?.(asking.profile.id), `Signed out of ${asking.profile.name}.`);
          }}
        />
      )}
      {asking?.kind === 'delete' && (
        <ConfirmDialog
          title={`Remove ${asking.profile.name}?`}
          message={<p>Its sign-in and its own tool settings are deleted from this server. The Google account itself is not affected.</p>}
          confirmLabel="Remove"
          danger
          onCancel={() => setAsking(null)}
          onConfirm={() => {
            setAsking(null);
            void run(async () => {
              await onDeleteProfile?.(asking.profile.id);
              if (signInProfileId === asking.profile.id) onChangeSignInProfileId('default');
            }, `${asking.profile.name} removed.`);
          }}
        />
      )}
    </form>
  );
}
