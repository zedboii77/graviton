import { useState } from 'react';
import type { RuntimeStatus, TelemetryStatus, UpdatesStatus } from '@graviton/shared';
import { api } from '../../lib/api';
import { formatRelativeTime } from '../../lib/format';
import { ConfirmDialog } from '../files/ConfirmDialog';
import { CopyButton, SettingsActionBar, SettingsGroup, SettingsPageHeader, SettingsRow, SettingsToggle } from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

const INSTALL = {
  unix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  windows: 'irm https://antigravity.google/cli/install.ps1 | iex',
};

export interface RuntimeTabProps {
  runtime: RuntimeStatus;
  updates: UpdatesStatus | null;
  onUpdatesChange: (next: UpdatesStatus) => void;
  telemetry: TelemetryStatus | null;
  telemetryError: string | null;
  telemetryLoading: boolean;
  onRetryTelemetry: () => void;
  onTelemetryChange: (next: TelemetryStatus) => void;
  agyBin: string;
  agyBinDirty: boolean;
  onChangeAgyBin: (value: string) => void;
  onDiscardAgyBin: () => void;
  onSaveAgyBin: (agyBin?: string) => Promise<void>;
  /** Look for agy again and refresh its status without fixing a path. */
  onRecheck: () => Promise<void>;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

/** `agy --version` answers "agy 1.5.25"; other places report the bare number. */
export const bareVersion = (v: string | undefined) => v?.replace(/^\s*(agy\s+)?v?/i, '');

function systemName(platform: string | undefined): string | undefined {
  if (!platform) return undefined;
  const [os = '', arch] = platform.split(' ');
  const name = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[os] ?? os;
  return `Graviton runs on ${name}${arch ? ` (${arch})` : ''}.`;
}

type Busy = 'path' | 'recheck' | 'check' | 'auto' | 'telemetry' | 'agy' | 'graviton';

export function RuntimeTab({
  runtime,
  updates,
  onUpdatesChange,
  telemetry,
  telemetryError,
  telemetryLoading,
  onRetryTelemetry,
  onTelemetryChange,
  agyBin,
  agyBinDirty,
  onChangeAgyBin,
  onDiscardAgyBin,
  onSaveAgyBin,
  onRecheck,
  onFeedback,
}: RuntimeTabProps) {
  const [busy, setBusy] = useState<ReadonlySet<Busy>>(new Set());
  const [confirming, setConfirming] = useState(false);

  const run = async (what: Busy, action: () => Promise<string | void>) => {
    setBusy((set) => new Set(set).add(what));
    onFeedback(null);
    try {
      const done = await action();
      if (done) onFeedback({ kind: 'ok', text: done });
      return true;
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
      return false;
    } finally {
      setBusy((set) => new Set([...set].filter((b) => b !== what)));
    }
  };

  const applyUpdate = async (target: 'agy' | 'graviton') => {
    const ok = await run(target, async () => {
      const next = await api.applyUpdate(target);
      onUpdatesChange(next);
      if (target === 'agy') return `Antigravity CLI is now version ${bareVersion(next.agy.currentVersion) ?? 'up to date'}.`;
      return next.graviton.restarting
        ? 'Graviton is updated and restarts in a few seconds.'
        : 'Graviton is updated. Restart it to use the new version.';
    });
    // The update may have got part of the way: show where it stands.
    if (!ok) void api.getUpdatesStatus().then(onUpdatesChange).catch(() => undefined);
  };

  const windows = /^win/i.test(runtime.platform ?? '');
  const installCmd = windows ? INSTALL.windows : INSTALL.unix;
  const profile = runtime.profilePath;
  const loginCmd = profile
    ? `agy acp --gemini-dir ${/\s/.test(profile) ? `"${profile}"` : profile} --app-data-dir antigravity-acp --login`
    : null;

  const checking = busy.has('check') || Boolean(updates?.checking);
  const agyVersion = bareVersion(updates?.agy.currentVersion ?? runtime.agyVersion);
  const updating = Boolean(updates?.agy.updating || updates?.graviton.updating || busy.has('agy') || busy.has('graviton'));

  const state = (kind: 'agy' | 'graviton'): { text: React.ReactNode; bad?: boolean } => {
    const u = updates?.[kind];
    const version = kind === 'agy' ? agyVersion : bareVersion(updates?.graviton.currentVersion);
    if (kind === 'agy' && !runtime.agyInstalled) return { text: 'Not found on this server', bad: true };
    if (u?.error) return { text: `${version ? `Version ${version}. ` : ''}${u.error}`, bad: true };
    if (!version) return { text: 'Version unknown' };
    if (kind === 'graviton' && updates?.graviton.restarting) return { text: 'Updated, restarting now' };
    if (u?.updateAvailable) {
      const g = updates!.graviton;
      const extra = kind === 'graviton' ? (g.canUpdate ? g.latestSummary : g.cannotUpdateReason) : undefined;
      return { text: `Version ${version}. ${bareVersion(u.latestVersion) ?? 'A newer one'} is available.${extra ? ` ${extra}` : ''}` };
    }
    if (!u?.lastCheckedAt) return { text: `Version ${version}` };
    if (kind === 'graviton' && updates!.graviton.source !== 'git' && updates!.graviton.cannotUpdateReason) {
      return { text: `Version ${version}. ${updates!.graviton.cannotUpdateReason}` };
    }
    return { text: `Version ${version}, up to date` };
  };

  const updateRow = (kind: 'agy' | 'graviton', label: string) => {
    const s = state(kind);
    const u = updates?.[kind];
    const running = Boolean(u?.updating) || busy.has(kind);
    const allowed = kind === 'agy' || Boolean(updates?.graviton.canUpdate);
    return (
      <SettingsRow label={label} {...(s.bad ? { error: String(s.text) } : { help: s.text })}>
        {(u?.updateAvailable || running) && allowed ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={updating || checking}
            onClick={() => (kind === 'graviton' ? setConfirming(true) : void applyUpdate(kind))}
          >
            {running ? 'Updating…' : 'Update'}
          </button>
        ) : undefined}
      </SettingsRow>
    );
  };

  const telemetryHelp = telemetryError ? (
    <span className="is-bad">Could not load this setting: {telemetryError}</span>
  ) : telemetry?.disabledByEnv ? (
    <>
      Turned off on the server with <code>{telemetry.disabledByEnv}</code>.
    </>
  ) : (
    'Once a day: a random ID, the Graviton version, and your system and Node versions. Never prompts, code, file names or keys.'
  );

  return (
    <form
      className="settings-section"
      onSubmit={(e) => {
        e.preventDefault();
        void run('path', async () => {
          await onSaveAgyBin(agyBin.trim() || undefined);
          return 'Location saved.';
        });
      }}
    >
      <SettingsPageHeader title="System and updates" desc={systemName(runtime.platform)} />

      {runtime.agyVersionWarning && (
        <div className="settings-banner warn" role="alert">
          {runtime.agyVersionWarning}
        </div>
      )}

      <SettingsGroup
        title="Versions"
        desc={updates?.lastCheckedAt ? `Checked ${formatRelativeTime(updates.lastCheckedAt)}` : undefined}
        action={
          <button
            type="button"
            className="btn btn-ghost"
            disabled={checking || updating}
            onClick={() =>
              void run('check', async () => {
                const next = await api.checkForUpdates();
                onUpdatesChange(next);
                if (next.agy.error || next.graviton.error) return;
                return next.agy.updateAvailable || next.graviton.updateAvailable
                  ? 'An update is available.'
                  : 'Everything is up to date.';
              })
            }
          >
            {checking ? 'Checking…' : 'Check for updates'}
          </button>
        }
      >
        {updateRow('graviton', 'Graviton')}
        {updateRow('agy', 'Antigravity CLI')}
        <SettingsToggle
          label="Update Graviton by itself"
          help="Only while no session is working, and never over local changes to its code."
          checked={Boolean(updates?.settings.autoUpdateGraviton)}
          disabled={!updates || busy.has('auto')}
          onChange={(on) => void run('auto', async () => onUpdatesChange(await api.saveUpdateSettings({ autoUpdateGraviton: on })))}
        />
        <SettingsToggle
          label="Update Antigravity CLI by itself"
          help="Looks every 6 hours and updates while no session is working."
          checked={Boolean(updates?.settings.autoUpdateAgy)}
          disabled={!updates || busy.has('auto')}
          onChange={(on) => void run('auto', async () => onUpdatesChange(await api.saveUpdateSettings({ autoUpdateAgy: on })))}
        />
      </SettingsGroup>

      <SettingsGroup
        title="The agy program"
        desc="Antigravity’s command line does the actual work. Graviton gives it a window."
        action={
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy.has('recheck') || busy.has('path')}
            onClick={() =>
              void run('recheck', async () => {
                await onRecheck();
                return 'Looked again for agy.';
              })
            }
          >
            {busy.has('recheck') ? 'Looking…' : 'Look again'}
          </button>
        }
      >
        {!runtime.agyInstalled && runtime.authHint && (
          <div className="settings-banner warn" role="alert">
            {runtime.authHint}
          </div>
        )}
        <SettingsRow stacked label="Location of agy" help="Leave empty to find it by itself.">
          <input
            type="text"
            className="field-input"
            placeholder={windows ? 'C:\\Tools\\agy.exe' : '/usr/local/bin/agy'}
            aria-label="Location of agy"
            value={agyBin}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => onChangeAgyBin(e.target.value)}
          />
        </SettingsRow>
        {profile && (
          <SettingsRow label="Profile folder" help={<span className="settings-path">{profile}</span>}>
            <CopyButton value={profile} label="profile folder" />
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup title="Commands for the server’s terminal">
        <SettingsRow label="Install or update agy" help={<code>{installCmd}</code>}>
          <CopyButton value={installCmd} label="install command" />
        </SettingsRow>
        {loginCmd && (
          <SettingsRow label="Sign in to Gemini Enterprise" help={<code>{loginCmd}</code>}>
            <CopyButton value={loginCmd} label="sign-in command" />
          </SettingsRow>
        )}
      </SettingsGroup>

      <SettingsGroup title="Privacy">
        <SettingsToggle
          label="Send anonymous usage stats"
          help={telemetryHelp}
          checked={Boolean(telemetry?.enabled && !telemetry.disabledByEnv)}
          disabled={!telemetry || telemetryLoading || Boolean(telemetryError || telemetry.disabledByEnv) || busy.has('telemetry')}
          onChange={(on) => void run('telemetry', async () => onTelemetryChange(await api.saveTelemetrySettings({ enabled: on })))}
        />
        {telemetryError && (
          <p className="settings-note">
            <button type="button" className="settings-inline-link" onClick={onRetryTelemetry}>
              Try again
            </button>
          </p>
        )}
        {telemetry?.previewPayload && (
          <details className="settings-details">
            <summary>See exactly what is sent</summary>
            <pre>{JSON.stringify(telemetry.previewPayload, null, 2)}</pre>
          </details>
        )}
      </SettingsGroup>

      <SettingsActionBar dirty={agyBinDirty} busy={busy.has('path')} onDiscard={onDiscardAgyBin} />

      {confirming && (
        <ConfirmDialog
          title="Update Graviton now?"
          message={<p>It downloads the new version, rebuilds and restarts. Anything a session is doing at that moment is interrupted.</p>}
          confirmLabel="Update"
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            void applyUpdate('graviton');
          }}
        />
      )}
    </form>
  );
}
