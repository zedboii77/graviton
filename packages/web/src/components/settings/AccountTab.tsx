import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronRight,
  KeyRound,
  LogIn,
  LogOut,
  Pencil,
  RefreshCw,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import type {
  AccountProfileSummary,
  AntigravityAuthMethod,
  RuntimeStatus,
} from '@graviton/shared';
import { GoogleSignIn } from '../GoogleSignIn';
import {
  InlineConfirmButton,
  SecretInput,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from './SettingsPrimitives';
import type { SettingsFeedback, SettingsTab } from './types';

const AUTH_METHOD_OPTIONS: Array<{
  id: AntigravityAuthMethod;
  label: string;
  desc: string;
  fullWidth?: boolean;
}> = [
  {
    id: 'oauth-personal',
    label: 'Google account',
    desc: 'Personal Google sign-in from any device with multi-profile support.',
  },
  {
    id: 'gemini-api-key',
    label: 'Gemini API key',
    desc: 'Direct Gemini API key kept in server memory only.',
  },
  {
    id: 'oauth-business',
    label: 'Gemini Enterprise',
    desc: 'Work or school account using a GCP project and location.',
  },
  {
    id: 'agent-platform',
    label: 'Agent Platform (Vertex AI)',
    desc: 'Connect via Vertex AI API key or GCP project & location.',
  },
  {
    id: 'openai-compatible',
    label: 'Custom OpenAI-compatible only (no Google sign-in)',
    desc: 'Use your custom OpenAI-compatible provider as the sole backend. To use both side-by-side, keep Google account selected and enable Custom Provider.',
    fullWidth: true,
  },
];

const LEARN_MORE_TEXT =
  'Graviton runs the official agy command (agy acp) in its own isolated profile (--gemini-dir) and sends your prompts untouched. Each Google account profile has its own directory and signs in via official agy acp --login. Switching profiles is strictly manual—Graviton never auto-rotates accounts, copies tokens, or polls inactive accounts.';

export interface AccountTabProps {
  runtime: RuntimeStatus | null;
  currentAuth: AntigravityAuthMethod;
  hasGeminiApiKey?: boolean;
  gcpProject?: string;
  gcpLocation?: string;
  gcpProjectInput: string;
  gcpLocationInput: string;
  gcpDirty: boolean;
  onChangeGcpProject: (value: string) => void;
  onChangeGcpLocation: (value: string) => void;
  onDiscardGcp: () => void;
  signInProfileId: string;
  onChangeSignInProfileId: (id: string) => void;
  signInPanelOpen: boolean;
  onChangeSignInPanelOpen: (open: boolean) => void;
  signInFlowActive: boolean;
  onChangeSignInFlowActive: (active: boolean) => void;
  renamingProfileId: string | null;
  onChangeRenamingProfileId: (id: string | null) => void;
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

export function AccountTab({
  runtime,
  currentAuth,
  hasGeminiApiKey,
  gcpProject,
  gcpLocation,
  gcpProjectInput,
  gcpLocationInput,
  gcpDirty,
  onChangeGcpProject,
  onChangeGcpLocation,
  onDiscardGcp,
  signInProfileId,
  onChangeSignInProfileId,
  signInPanelOpen,
  onChangeSignInPanelOpen,
  signInFlowActive,
  onChangeSignInFlowActive,
  renamingProfileId,
  onChangeRenamingProfileId,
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
  const [gcpBusy, setGcpBusy] = useState(false);
  const [geminiApiKeyInput, setGeminiApiKeyInput] = useState('');
  const [apiKeyBusy, setApiKeyBusy] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');

  const showKeyField = currentAuth === 'gemini-api-key' || currentAuth === 'agent-platform';
  const showGcpFields = currentAuth === 'oauth-business' || currentAuth === 'agent-platform';
  const accountNeedsAttention = Boolean(runtime?.authRequired || runtime?.authConfigIssue);
  const showSignInPanel = Boolean(runtime?.authRequired) || signInPanelOpen || signInFlowActive;

  const profiles: AccountProfileSummary[] = runtime?.profiles?.length
    ? runtime.profiles
    : [
        {
          id: runtime?.activeProfileId ?? 'default',
          name: runtime?.activeProfileName ?? 'Primary',
          isPrimary: true,
          active: true,
          profilePath: runtime?.profilePath ?? '',
          ...(runtime?.accountTier ? { accountTier: runtime.accountTier } : {}),
          createdAt: 0,
        },
      ];
  const signInProfile =
    profiles.find((p) => p.id === signInProfileId) ??
    profiles.find((p) => p.active) ??
    profiles[0];

  const isProfileSignedIn = (p: AccountProfileSummary): boolean => {
    if (p.active && runtime?.authRequired) return false;
    return Boolean(p.lastSignedInAt || p.accountTier || (p.active && !runtime?.authRequired));
  };

  const selectAuth = async (id: AntigravityAuthMethod, label: string) => {
    if (!onSelectAuthMethod) return;
    setApiKeyBusy(true);
    onFeedback(null);
    try {
      await onSelectAuthMethod(id);
      onFeedback({ kind: 'ok', text: `Sign-in method changed to ${label}.` });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to update sign-in method',
      });
    } finally {
      setApiKeyBusy(false);
    }
  };

  const handleSaveApiKey = async (nextKey: string) => {
    if (!onSaveGeminiApiKey) return;
    setApiKeyBusy(true);
    onFeedback(null);
    try {
      await onSaveGeminiApiKey(nextKey);
      setGeminiApiKeyInput('');
      onFeedback({
        kind: 'ok',
        text: nextKey
          ? 'API key stored in server memory.'
          : 'API key cleared from server memory.',
      });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to update the API key',
      });
    } finally {
      setApiKeyBusy(false);
    }
  };

  const handleSaveGcp = async () => {
    if (!onSaveGcp) return;
    setGcpBusy(true);
    onFeedback(null);
    try {
      await onSaveGcp(gcpProjectInput.trim(), gcpLocationInput.trim());
      onFeedback({ kind: 'ok', text: 'Google Cloud project and location saved.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save GCP settings',
      });
    } finally {
      setGcpBusy(false);
    }
  };

  const handleCreateProfile = async () => {
    const trimmed = newProfileName.trim();
    if (!trimmed || !onCreateProfile) return;
    setProfileBusy(true);
    onFeedback(null);
    try {
      const created = await onCreateProfile(trimmed);
      setNewProfileName('');
      onChangeSignInProfileId(created.id);
      onChangeSignInPanelOpen(true);
      onFeedback({
        kind: 'ok',
        text: `Added isolated account profile "${created.name}". Sign in below to connect it.`,
      });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to add account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleActivateProfile = async (profile: AccountProfileSummary) => {
    if (!onActivateProfile || profile.active) return;
    setProfileBusy(true);
    onFeedback(null);
    try {
      await onActivateProfile(profile.id);
      onChangeSignInProfileId(profile.id);
      onFeedback({ kind: 'ok', text: `Switched active account profile to "${profile.name}".` });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to switch account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleCommitRename = async (profileId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || !onRenameProfile) {
      onChangeRenamingProfileId(null);
      return;
    }
    setProfileBusy(true);
    onFeedback(null);
    try {
      await onRenameProfile(profileId, trimmed);
      onChangeRenamingProfileId(null);
      setRenameDraft('');
      onFeedback({ kind: 'ok', text: `Renamed account profile to "${trimmed}".` });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to rename account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleDeleteProfile = async (profile: AccountProfileSummary) => {
    if (!onDeleteProfile || profile.isPrimary) return;
    setProfileBusy(true);
    onFeedback(null);
    try {
      await onDeleteProfile(profile.id);
      if (signInProfileId === profile.id) {
        onChangeSignInProfileId('default');
      }
      onFeedback({ kind: 'ok', text: `Removed account profile "${profile.name}".` });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to remove account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  const handleLogoutProfile = async (profile: AccountProfileSummary) => {
    if (!onLogoutProfile) return;
    setProfileBusy(true);
    onFeedback(null);
    try {
      await onLogoutProfile(profile.id);
      onFeedback({ kind: 'ok', text: `Signed out of "${profile.name}".` });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to sign out of account profile',
      });
    } finally {
      setProfileBusy(false);
    }
  };

  return (
    <div className="settings-section">
      <SettingsPageHeader
        title="Account & Sign-in"
        desc="Choose how Antigravity authenticates and manage isolated Google account profiles."
        action={
          <span className={`badge ${accountNeedsAttention ? 'badge-warn' : 'badge-ok'}`}>
            {accountNeedsAttention ? 'Setup needed' : 'Connected'}
          </span>
        }
      />

      {runtime?.authConfigIssue && (
        <div className="settings-banner warn" role="alert">
          <AlertTriangle size={15} />
          <span>{runtime.authConfigIssue}</span>
        </div>
      )}

      <SettingsGroup
        title="Primary sign-in method"
        desc="Changes take effect immediately for new turns."
      >
        <div className="settings-auth-grid" role="radiogroup" aria-label="Sign-in method">
          {AUTH_METHOD_OPTIONS.map((opt) => {
            const active = currentAuth === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`settings-auth-tile${active ? ' active' : ''}${opt.fullWidth ? ' full' : ''}`}
                disabled={!onSelectAuthMethod || apiKeyBusy}
                onClick={() => void selectAuth(opt.id, opt.label)}
              >
                <span className="settings-choice-mark" aria-hidden="true" />
                <span className="settings-choice-text">
                  <strong>{opt.label}</strong>
                  <span>{opt.desc}</span>
                </span>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      {currentAuth === 'openai-compatible' && (
        <div className="settings-callout">
          <div className="settings-callout-text">
            <strong>Using Custom Provider as your sole backend</strong>
            <span>
              Configure your OpenAI-compatible base URL, API key, models, and live web search in Custom Provider.
            </span>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onSwitchTab('providers')}
          >
            <span>Open Custom Provider</span>
            <ArrowRight size={14} />
          </button>
        </div>
      )}

      {currentAuth === 'oauth-personal' && (
        <>
          <SettingsGroup
            title="Google account profiles"
            desc="Keep primary and optional fallback accounts in isolated agy directories. Switching is always manual."
          >
            <div className="settings-row stacked">
              <ul className="profile-list" aria-label="Google account profiles">
                {profiles.map((p) => {
                  const isRenaming = renamingProfileId === p.id;
                  const signedIn = isProfileSignedIn(p);
                  const needsSignInNow = p.active && Boolean(runtime?.authRequired);
                  const isSignInTarget = showSignInPanel && signInProfile?.id === p.id;
                  return (
                    <li
                      key={p.id}
                      className={`profile-row${p.active ? ' active' : ''}${isSignInTarget ? ' selected' : ''}`}
                    >
                      <div className="profile-row-main">
                        {isRenaming ? (
                          <div className="profile-rename-row">
                            <input
                              type="text"
                              className="field-input"
                              autoFocus
                              value={renameDraft}
                              maxLength={48}
                              aria-label="Profile name"
                              onChange={(e) => setRenameDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleCommitRename(p.id);
                                } else if (e.key === 'Escape') {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onChangeRenamingProfileId(null);
                                }
                              }}
                            />
                            <button
                              type="button"
                              className="btn btn-primary xs"
                              aria-label="Save profile name"
                              disabled={profileBusy || !renameDraft.trim()}
                              onClick={() => void handleCommitRename(p.id)}
                            >
                              <Check size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-ghost xs"
                              aria-label="Cancel rename"
                              disabled={profileBusy}
                              onClick={() => onChangeRenamingProfileId(null)}
                            >
                              <X size={13} />
                            </button>
                          </div>
                        ) : (
                          <div className="profile-row-top">
                            <strong>{p.name}</strong>
                            {p.active && <span className="badge badge-ok">Active</span>}
                            {p.accountTier && <span className="badge">{p.accountTier}</span>}
                            {!p.isPrimary && !p.active && (
                              <span className="profile-meta-muted">Fallback</span>
                            )}
                          </div>
                        )}
                        <div className={`profile-row-sub${needsSignInNow ? ' warn' : ''}`}>
                          {needsSignInNow
                            ? 'Sign-in required'
                            : p.lastSignedInAt
                              ? `Signed in ${new Date(p.lastSignedInAt).toLocaleDateString()}`
                              : signedIn
                                ? 'Signed in'
                                : 'Not signed in yet'}
                        </div>
                      </div>

                      {!isRenaming && (
                        <div className="profile-row-actions">
                          {!p.active && onActivateProfile && (
                            <button
                              type="button"
                              className="btn btn-ghost xs"
                              disabled={profileBusy}
                              onClick={() => void handleActivateProfile(p)}
                            >
                              Switch
                            </button>
                          )}
                          {!signedIn ? (
                            <button
                              type="button"
                              className={`btn xs ${needsSignInNow ? 'btn-primary' : 'btn-ghost'}`}
                              disabled={profileBusy || !runtime?.agyInstalled}
                              onClick={() => {
                                onChangeSignInProfileId(p.id);
                                onChangeSignInPanelOpen(true);
                              }}
                            >
                              <LogIn size={13} />
                              <span>Sign in</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className={`icon-btn xs${isSignInTarget ? ' active' : ''}`}
                              title={`Re-authenticate ${p.name}`}
                              aria-label={`Re-authenticate ${p.name}`}
                              disabled={profileBusy || !runtime?.agyInstalled}
                              onClick={() => {
                                if (isSignInTarget && !runtime?.authRequired && !signInFlowActive) {
                                  onChangeSignInPanelOpen(false);
                                } else {
                                  onChangeSignInProfileId(p.id);
                                  onChangeSignInPanelOpen(true);
                                }
                              }}
                            >
                              <RefreshCw size={13} />
                            </button>
                          )}
                          {signedIn && onLogoutProfile && (
                            <InlineConfirmButton
                              confirmLabel="Sign out"
                              className="icon-btn xs"
                              title={`Sign out of ${p.name}`}
                              ariaLabel={`Sign out of ${p.name}`}
                              disabled={profileBusy || !runtime?.agyInstalled}
                              onConfirm={() => handleLogoutProfile(p)}
                            >
                              <LogOut size={13} />
                            </InlineConfirmButton>
                          )}
                          {onRenameProfile && (
                            <button
                              type="button"
                              className="icon-btn xs"
                              title={`Rename ${p.name}`}
                              aria-label={`Rename ${p.name}`}
                              disabled={profileBusy}
                              onClick={() => {
                                onChangeRenamingProfileId(p.id);
                                setRenameDraft(p.name);
                              }}
                            >
                              <Pencil size={13} />
                            </button>
                          )}
                          {!p.isPrimary && onDeleteProfile && (
                            <InlineConfirmButton
                              confirmLabel="Delete"
                              className="icon-btn xs danger"
                              title={`Remove ${p.name}`}
                              ariaLabel={`Remove ${p.name}`}
                              disabled={profileBusy}
                              onConfirm={() => handleDeleteProfile(p)}
                            >
                              <Trash2 size={13} />
                            </InlineConfirmButton>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>

              {onCreateProfile && (
                <div className="profile-add-row">
                  <input
                    type="text"
                    className="field-input"
                    placeholder="Add fallback account label (e.g. Work, Backup)"
                    aria-label="Fallback account label"
                    maxLength={48}
                    value={newProfileName}
                    disabled={profileBusy}
                    onChange={(e) => setNewProfileName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCreateProfile();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={profileBusy || !newProfileName.trim()}
                    onClick={() => void handleCreateProfile()}
                  >
                    <UserPlus size={14} />
                    <span>Add profile</span>
                  </button>
                </div>
              )}
            </div>
          </SettingsGroup>

          {showSignInPanel && (
            <SettingsGroup
              title={
                signInProfile
                  ? `Sign in "${signInProfile.name}" with Google`
                  : 'Remote Google sign-in'
              }
              desc="Open the link on any device, authorize Google, and paste the code back here."
              action={
                !runtime?.authRequired && !signInFlowActive ? (
                  <button
                    type="button"
                    className="icon-btn xs"
                    aria-label="Hide sign-in panel"
                    title="Hide"
                    onClick={() => onChangeSignInPanelOpen(false)}
                  >
                    <X size={14} />
                  </button>
                ) : undefined
              }
            >
              <div className="settings-row stacked">
                <GoogleSignIn
                  profileId={signInProfile?.id}
                  profileName={signInProfile?.name}
                  disabled={!runtime?.agyInstalled}
                  onPhaseChange={(phase) => {
                    onChangeSignInFlowActive(
                      phase === 'starting' ||
                        phase === 'awaiting-code' ||
                        phase === 'verifying',
                    );
                  }}
                  onSignedIn={async () => {
                    await onSignedIn?.();
                    onChangeSignInFlowActive(false);
                    onChangeSignInPanelOpen(false);
                  }}
                />
              </div>
            </SettingsGroup>
          )}
        </>
      )}

      {(showKeyField || showGcpFields) && (
        <SettingsGroup
          title="Credentials & project"
          desc="Configure credentials for the selected sign-in method."
        >
          {showKeyField && (
            <SettingsRow
              stacked
              label={
                currentAuth === 'agent-platform' ? 'API key (optional)' : 'Gemini API key'
              }
              help={
                hasGeminiApiKey
                  ? 'A key is stored in server memory only (never written to disk).'
                  : currentAuth === 'agent-platform'
                    ? 'Provide an API key or fill in your GCP project and location below.'
                    : 'Stored in server memory only and never written to disk.'
              }
            >
              <div className="settings-auth-key-row">
                <SecretInput
                  value={geminiApiKeyInput}
                  onChange={setGeminiApiKeyInput}
                  placeholder={hasGeminiApiKey ? '•••••••• (in server memory)' : 'Paste API key'}
                  ariaLabel="API key"
                  showLabel="Show API key"
                  hideLabel="Hide API key"
                  disabled={!onSaveGeminiApiKey || apiKeyBusy}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!onSaveGeminiApiKey || apiKeyBusy || !geminiApiKeyInput.trim()}
                  onClick={() => void handleSaveApiKey(geminiApiKeyInput.trim())}
                >
                  <KeyRound size={14} />
                  <span>{apiKeyBusy ? 'Saving…' : 'Set key'}</span>
                </button>
                {hasGeminiApiKey && (
                  <InlineConfirmButton
                    confirmLabel="Clear key"
                    className="btn btn-ghost"
                    ariaLabel="Clear stored API key"
                    title="Clear API key from server memory"
                    disabled={!onSaveGeminiApiKey || apiKeyBusy}
                    onConfirm={() => handleSaveApiKey('')}
                  >
                    <X size={14} />
                    <span>Clear</span>
                  </InlineConfirmButton>
                )}
              </div>
            </SettingsRow>
          )}

          {showGcpFields && (
            <SettingsRow
              stacked
              label="Google Cloud project & location"
              help={
                gcpDirty
                  ? `Unsaved changes (currently ${gcpProject || 'unset'} / ${gcpLocation || 'unset'}).`
                  : currentAuth === 'oauth-business'
                    ? 'Required for Gemini Enterprise. Stored on the server (non-secret).'
                    : 'Required when not using an API key. Stored on the server (non-secret).'
              }
            >
              <div className="settings-gcp-grid">
                <input
                  type="text"
                  className="field-input"
                  placeholder="Project ID (e.g. my-project-123)"
                  aria-label="GCP project"
                  value={gcpProjectInput}
                  onChange={(e) => onChangeGcpProject(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <input
                  type="text"
                  className="field-input"
                  placeholder="Location (e.g. us-central1)"
                  aria-label="GCP location"
                  value={gcpLocationInput}
                  onChange={(e) => onChangeGcpLocation(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <div className="settings-gcp-actions">
                  {gcpDirty && (
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={gcpBusy}
                      onClick={onDiscardGcp}
                    >
                      Discard
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!onSaveGcp || gcpBusy || !gcpDirty}
                    onClick={() => void handleSaveGcp()}
                  >
                    <Check size={14} />
                    <span>{gcpBusy ? 'Saving…' : 'Save'}</span>
                  </button>
                </div>
              </div>
            </SettingsRow>
          )}

          {currentAuth === 'oauth-business' && (
            <div className="settings-note">
              <span>
                Gemini Enterprise signs in from a server terminal.{' '}
                <button
                  type="button"
                  className="settings-inline-link"
                  onClick={() => onSwitchTab('runtime')}
                >
                  View login command in CLI &amp; Runtime
                </button>
              </span>
            </div>
          )}
        </SettingsGroup>
      )}

      <details className="settings-footnote">
        <summary>
          <ChevronRight size={14} className="ci-chev" aria-hidden="true" />
          <span>How Graviton isolates profiles &amp; credentials</span>
        </summary>
        <p className="settings-more-text">{LEARN_MORE_TEXT}</p>
      </details>
    </div>
  );
}
