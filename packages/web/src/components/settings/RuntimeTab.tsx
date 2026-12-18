import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Download,
  RefreshCw,
} from 'lucide-react';
import type {
  RuntimeStatus,
  TelemetryStatus,
  UpdatesStatus,
} from '@graviton/shared';
import { api } from '../../lib/api';
import {
  SettingsActionBar,
  SettingsGroup,
  SettingsPageHeader,
  SettingsRow,
} from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

const INSTALL_CMD = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

export interface RuntimeTabProps {
  runtime: RuntimeStatus | null;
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
  /** Re-detect the agy binary and refresh runtime status without pinning a path. */
  onRecheck: () => Promise<void>;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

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
  const [driverBusy, setDriverBusy] = useState(false);
  const [recheckBusy, setRecheckBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [updateSettingsBusy, setUpdateSettingsBusy] = useState(false);
  const [telemetryBusy, setTelemetryBusy] = useState(false);

  const loginCmd = `agy acp --gemini-dir ${runtime?.profilePath ?? '<profile>'} --app-data-dir antigravity-acp --login`;

  const copyText = async (id: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedId(id);
      window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      setCopiedId(null);
    }
  };

  const handleSaveAgyBin = async (e: React.FormEvent) => {
    e.preventDefault();
    setDriverBusy(true);
    onFeedback(null);
    try {
      await onSaveAgyBin(agyBin.trim() || undefined);
      onFeedback({ kind: 'ok', text: 'Saved. Antigravity CLI status refreshed.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to check agy',
      });
    } finally {
      setDriverBusy(false);
    }
  };

  const handleRecheck = async () => {
    setRecheckBusy(true);
    onFeedback(null);
    try {
      await onRecheck();
      onFeedback({ kind: 'ok', text: 'Antigravity CLI status refreshed.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to check agy',
      });
    } finally {
      setRecheckBusy(false);
    }
  };

  const handleCheckUpdates = async () => {
    onFeedback(null);
    setCheckingUpdates(true);
    try {
      const next = await api.checkForUpdates();
      onUpdatesChange(next);
      const avail =
        (next.agy.updateAvailable ? 1 : 0) + (next.graviton.updateAvailable ? 1 : 0);
      onFeedback({
        kind: 'ok',
        text:
          avail > 0
            ? `${avail} update${avail === 1 ? '' : 's'} available.`
            : 'Both Antigravity CLI and Graviton are up to date.',
      });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to check for updates',
      });
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleToggleAutoUpdate = async (patch: {
    autoUpdateAgy?: boolean;
    autoUpdateGraviton?: boolean;
  }) => {
    setUpdateSettingsBusy(true);
    onFeedback(null);
    try {
      onUpdatesChange(await api.saveUpdateSettings(patch));
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save auto-update preference',
      });
    } finally {
      setUpdateSettingsBusy(false);
    }
  };

  const handleToggleTelemetry = async (enabled: boolean) => {
    setTelemetryBusy(true);
    onFeedback(null);
    try {
      onTelemetryChange(await api.saveTelemetrySettings({ enabled }));
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to save telemetry preference',
      });
    } finally {
      setTelemetryBusy(false);
    }
  };

  const handleApplyUpdate = async (target: 'agy' | 'graviton') => {
    onFeedback(null);
    try {
      const next = await api.applyUpdate(target);
      onUpdatesChange(next);
      if (target === 'agy') {
        onFeedback({
          kind: 'ok',
          text: next.agy.currentVersion
            ? `Antigravity CLI updated to v${next.agy.currentVersion}.`
            : 'Antigravity CLI updated.',
        });
      } else {
        onFeedback({
          kind: 'ok',
          text: next.graviton.restarting
            ? 'Graviton updated and rebuilt. Restarting service in a few seconds…'
            : 'Graviton updated and rebuilt. Restart the server to load the new build.',
        });
      }
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : `Failed to update ${target}`,
      });
      void api
        .getUpdatesStatus()
        .then(onUpdatesChange)
        .catch(() => undefined);
    }
  };

  return (
    <form className="settings-section" onSubmit={(e) => void handleSaveAgyBin(e)}>
      <SettingsPageHeader
        title="CLI & Runtime"
        desc="Antigravity CLI (agy) binary, isolated profile paths, and server setup helpers."
        action={
          <>
            <button
              type="button"
              className="btn btn-ghost xs"
              disabled={recheckBusy || driverBusy}
              onClick={() => void handleRecheck()}
            >
              <RefreshCw size={13} className={recheckBusy ? 'spin' : ''} />
              <span>{recheckBusy ? 'Checking…' : 'Re-check'}</span>
            </button>
            <span className={`badge ${runtime?.agyInstalled ? 'badge-ok' : 'badge-warn'}`}>
              {runtime?.agyInstalled ? 'Installed' : 'Not found'}
            </span>
          </>
        }
      />

      <div className="settings-runtime-strip">
        <div className="settings-runtime-tile">
          <span className="settings-runtime-label">CLI status</span>
          <strong className={runtime?.agyInstalled ? 'tone-ok' : 'tone-warn'}>
            {runtime?.agyInstalled ? 'Ready' : 'Missing'}
          </strong>
        </div>
        <div className="settings-runtime-tile">
          <span className="settings-runtime-label">Version</span>
          <strong>{runtime?.agyVersion ?? '—'}</strong>
        </div>
        <div className="settings-runtime-tile">
          <span className="settings-runtime-label">Protocol</span>
          <strong>{runtime?.acpSupported ? 'ACP v1' : '—'}</strong>
        </div>
        <div className="settings-runtime-tile">
          <span className="settings-runtime-label">Environment</span>
          <strong>{runtime?.platform ?? '—'}</strong>
        </div>
      </div>

      {runtime?.agyVersionWarning && (
        <div className="settings-banner warn" role="alert">
          <AlertTriangle size={15} />
          <span>{runtime.agyVersionWarning}</span>
        </div>
      )}
      {runtime && !runtime.agyInstalled && runtime.authHint && (
        <div className="settings-banner warn" role="alert">
          <AlertTriangle size={15} />
          <span>{runtime.authHint}</span>
        </div>
      )}

      <SettingsGroup
        title="Updates"
        desc={
          updates?.lastCheckedAt
            ? `Last checked ${new Date(updates.lastCheckedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}. Auto-updates only run while idle.`
            : 'Check for new releases and configure idle-safe automatic updates.'
        }
        action={
          <button
            type="button"
            className="btn btn-ghost xs"
            disabled={
              checkingUpdates ||
              Boolean(updates?.checking) ||
              Boolean(updates?.agy.updating) ||
              Boolean(updates?.graviton.updating)
            }
            onClick={() => void handleCheckUpdates()}
          >
            <RefreshCw size={13} className={checkingUpdates || updates?.checking ? 'spin' : ''} />
            <span>{checkingUpdates || updates?.checking ? 'Checking…' : 'Check for updates'}</span>
          </button>
        }
      >
        <SettingsRow
          label="Antigravity CLI (agy)"
          help={
            updates?.agy.error ? (
              <span className="settings-update-err">{updates.agy.error}</span>
            ) : updates?.agy.updateAvailable && updates.agy.latestVersion ? (
              <span className="settings-update-avail">
                v{updates.agy.currentVersion ?? runtime?.agyVersion ?? '?'} → v
                {updates.agy.latestVersion} available
              </span>
            ) : updates?.agy.lastCheckedAt ? (
              `v${updates.agy.currentVersion ?? runtime?.agyVersion ?? '—'} · Up to date`
            ) : runtime?.agyVersion ? (
              `v${runtime.agyVersion}`
            ) : (
              'Not installed'
            )
          }
        >
          {updates?.agy.updateAvailable ? (
            <button
              type="button"
              className="btn btn-primary xs"
              disabled={updates.agy.updating || updates.checking}
              onClick={() => void handleApplyUpdate('agy')}
            >
              {updates.agy.updating ? (
                <RefreshCw size={13} className="spin" />
              ) : (
                <Download size={13} />
              )}
              <span>
                {updates.agy.updating
                  ? 'Updating…'
                  : `Update to v${updates.agy.latestVersion}`}
              </span>
            </button>
          ) : (
            <span className={`badge ${updates?.agy.lastCheckedAt && !updates?.agy.error ? 'badge-ok' : ''}`}>
              {updates?.agy.updating
                ? 'Updating…'
                : updates?.agy.lastCheckedAt && !updates?.agy.error
                  ? 'Up to date'
                  : runtime?.agyVersion ?? '—'}
            </span>
          )}
        </SettingsRow>

        <SettingsRow
          label="Graviton"
          help={
            updates?.graviton.error ? (
              <span className="settings-update-err">{updates.graviton.error}</span>
            ) : updates?.graviton.restarting ? (
              <span className="settings-update-avail">
                Updated and rebuilt — restarting service…
              </span>
            ) : updates?.graviton.updateAvailable ? (
              <span className="settings-update-avail">
                v{updates.graviton.currentVersion} → v
                {updates.graviton.latestVersion ?? '?'} available
                {(updates.graviton.behindCount ?? 0) === 0
                  ? ' (ready on disk — rebuild & restart to apply)'
                  : updates.graviton.latestSummary
                    ? ` · ${updates.graviton.latestSummary}`
                    : ''}
                {!updates.graviton.canUpdate && updates.graviton.cannotUpdateReason
                  ? ` — ${updates.graviton.cannotUpdateReason}`
                  : ''}
              </span>
            ) : updates?.graviton.lastCheckedAt &&
              updates.graviton.source !== 'git' &&
              updates.graviton.cannotUpdateReason ? (
              `v${updates.graviton.currentVersion} · ${updates.graviton.cannotUpdateReason}`
            ) : updates?.graviton.lastCheckedAt ? (
              `v${updates.graviton.currentVersion} · Up to date`
            ) : updates?.graviton.currentVersion ? (
              `v${updates.graviton.currentVersion}`
            ) : (
              'Click Check for updates to check for new releases.'
            )
          }
        >
          {updates?.graviton.updateAvailable ? (
            <button
              type="button"
              className="btn btn-primary xs"
              disabled={
                !updates.graviton.canUpdate ||
                updates.graviton.updating ||
                checkingUpdates ||
                updates.checking
              }
              title={updates.graviton.cannotUpdateReason}
              onClick={() => void handleApplyUpdate('graviton')}
            >
              {updates.graviton.updating ? (
                <RefreshCw size={13} className="spin" />
              ) : (
                <Download size={13} />
              )}
              <span>
                {updates.graviton.updating
                  ? 'Updating…'
                  : (updates.graviton.behindCount ?? 0) === 0
                    ? `Apply v${updates.graviton.latestVersion ?? ''}`
                    : `Update to v${updates.graviton.latestVersion ?? ''}`}
              </span>
            </button>
          ) : (
            <span
              className={`badge ${
                updates?.graviton.lastCheckedAt && !updates?.graviton.error
                  ? 'badge-ok'
                  : ''
              }`}
            >
              {updates?.graviton.updating
                ? 'Updating…'
                : updates?.graviton.restarting
                  ? 'Restarting…'
                  : updates?.graviton.lastCheckedAt && !updates?.graviton.error
                    ? 'Up to date'
                    : updates?.graviton.currentVersion
                      ? `v${updates.graviton.currentVersion}`
                      : '—'}
            </span>
          )}
        </SettingsRow>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Auto-update Antigravity CLI</div>
            <div className="settings-row-help">
              Checks every 6 hours and runs <code>agy update</code> automatically while no sessions are active.
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              aria-label="Auto-update Antigravity CLI"
              checked={Boolean(updates?.settings.autoUpdateAgy)}
              disabled={updateSettingsBusy}
              onChange={(e) =>
                void handleToggleAutoUpdate({ autoUpdateAgy: e.target.checked })
              }
            />
          </div>
        </label>

        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Auto-update Graviton</div>
            <div className="settings-row-help">
              Fast-forwards from upstream, rebuilds, and restarts automatically when idle (skipped if working tree has local edits).
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              aria-label="Auto-update Graviton"
              checked={Boolean(updates?.settings.autoUpdateGraviton)}
              disabled={updateSettingsBusy}
              onChange={(e) =>
                void handleToggleAutoUpdate({ autoUpdateGraviton: e.target.checked })
              }
            />
          </div>
        </label>
      </SettingsGroup>

      <SettingsGroup
        title="Privacy & telemetry"
        desc="Optional anonymous daily heartbeat to count active Graviton installations. Zero prompts, code, file paths, or credentials are ever sent."
      >
        <label className="settings-row">
          <div className="settings-row-text">
            <div className="settings-row-label">Send anonymous usage stats</div>
            <div className="settings-row-help">
              {telemetryError ? (
                <span className="settings-update-err">
                  Could not load telemetry status: {telemetryError}{' '}
                  <button
                    type="button"
                    className="settings-inline-link"
                    onClick={onRetryTelemetry}
                  >
                    Retry
                  </button>
                </span>
              ) : telemetryLoading && !telemetry ? (
                'Loading telemetry status…'
              ) : telemetry?.disabledByEnv ? (
                <>
                  Disabled by environment (<code>{telemetry.disabledByEnv}</code>).
                </>
              ) : telemetry && !telemetry.endpointConfigured ? (
                <>
                  Sends a random install ID, Graviton version, OS, architecture, and Node major version once per day. Collector URL is currently unset (dormant until configured).
                </>
              ) : (
                <>
                  Sends a random install ID, Graviton version, OS, architecture, and Node major version once per day. Also respects <code>DO_NOT_TRACK=1</code> and <code>GRAVITON_TELEMETRY=0</code>.
                </>
              )}
            </div>
          </div>
          <div className="settings-row-control">
            <input
              type="checkbox"
              className="gc-switch"
              aria-label="Send anonymous usage stats"
              checked={Boolean(telemetry && telemetry.enabled && !telemetry.disabledByEnv)}
              disabled={
                telemetryBusy ||
                telemetryLoading ||
                !telemetry ||
                Boolean(telemetryError) ||
                Boolean(telemetry.disabledByEnv)
              }
              onChange={(e) => void handleToggleTelemetry(e.target.checked)}
            />
          </div>
        </label>

        {telemetry?.previewPayload && (
          <details className="settings-more">
            <summary>
              <ChevronRight size={13} className="ci-chev" />
              <span>Preview exact payload</span>
            </summary>
            <pre className="settings-telemetry-pre">
              <code>{JSON.stringify(telemetry.previewPayload, null, 2)}</code>
            </pre>
          </details>
        )}
      </SettingsGroup>

      <SettingsGroup
        title="Binary & paths"
        desc="Override the agy executable path or inspect Graviton's isolated profile directory."
      >
        <SettingsRow
          stacked
          label="Custom agy binary path"
          help="Optional. Leave empty to resolve agy from your server PATH."
        >
          <input
            type="text"
            className="field-input"
            placeholder="/usr/local/bin/agy"
            value={agyBin}
            onChange={(e) => onChangeAgyBin(e.target.value)}
            aria-label="Custom agy binary path"
          />
        </SettingsRow>
        <SettingsRow stacked label="Resolved executable">
          <div className="settings-copy-row">
            <code className="settings-path">{runtime?.agyPath ?? 'Not found on PATH'}</code>
            {runtime?.agyPath && (
              <button
                type="button"
                className="btn btn-ghost xs"
                onClick={() => void copyText('agyPath', runtime.agyPath!)}
              >
                {copiedId === 'agyPath' ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === 'agyPath' ? 'Copied' : 'Copy'}</span>
              </button>
            )}
          </div>
        </SettingsRow>
        <SettingsRow
          stacked
          label="Isolated profile directory"
          help="Graviton stores agy sign-in state and profile settings here."
        >
          <div className="settings-copy-row">
            <code className="settings-path">{runtime?.profilePath ?? '—'}</code>
            {runtime?.profilePath && (
              <button
                type="button"
                className="btn btn-ghost xs"
                onClick={() => void copyText('profilePath', runtime.profilePath!)}
              >
                {copiedId === 'profilePath' ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === 'profilePath' ? 'Copied' : 'Copy'}</span>
              </button>
            )}
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup
        title="Setup commands"
        desc="Run these in a terminal on the Graviton server when installing or signing into Gemini Enterprise."
      >
        <div className="settings-row stacked">
          <div className="settings-cmd">
            <small>Install or update agy</small>
            <div className="install-cmd-row">
              <code>{INSTALL_CMD}</code>
              <button
                type="button"
                className="btn btn-ghost xs"
                onClick={() => void copyText('install', INSTALL_CMD)}
              >
                {copiedId === 'install' ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === 'install' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
          <div className="settings-cmd">
            <small>Server terminal sign-in (Gemini Enterprise)</small>
            <div className="install-cmd-row">
              <code>{loginCmd}</code>
              <button
                type="button"
                className="btn btn-ghost xs"
                onClick={() => void copyText('login', loginCmd)}
              >
                {copiedId === 'login' ? <Check size={13} /> : <Copy size={13} />}
                <span>{copiedId === 'login' ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>
        </div>
      </SettingsGroup>

      <SettingsActionBar
        dirty={agyBinDirty}
        busy={driverBusy}
        dirtyLabel="Unsaved binary path"
        cleanLabel="CLI path saved"
        saveLabel="Save & re-check"
        savingLabel="Checking…"
        submitIcon={<RefreshCw size={14} className={driverBusy ? 'spin' : ''} />}
        onDiscard={onDiscardAgyBin}
      />
    </form>
  );
}
