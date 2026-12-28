import { useCallback, useEffect, useRef, useState } from 'react';
import { Keyboard, LogOut, Moon, Settings, SlidersHorizontal, Sun } from 'lucide-react';
import {
  isClaudeModelId,
  type AccountQuotaSnapshot,
  type ClaudeProviderStatus,
  type RuntimeStatus,
  type SystemResourcesSnapshot,
} from '@graviton/shared';
import antigravityIcon from '../../assets/antigravity.svg';
import { formatBytePair } from '../../lib/format';
import { Logo } from '../Logo';
import { ModelIcon } from '../ModelIcon';
import { activeQuotaGroup, QuotaDetails, QuotaStrip } from './Quota';

export interface AccountCardProps {
  compact: boolean;
  runtime: RuntimeStatus | null;
  wsConnected: boolean;
  quota: AccountQuotaSnapshot | null;
  quotaLoading: boolean;
  activeModelId?: string;
  switchingProfile?: boolean;
  onSwitchProfile?: (profileId: string) => void;
  onRefreshQuota: () => void;
  resources: SystemResourcesSnapshot | null;
  showQuota: boolean;
  showResources: boolean;
  isDark: boolean;
  onToggleTheme: () => void;
  onOpenSettings: () => void;
  onOpenShortcuts: () => void;
  onLogout?: () => void;
}

const usageTone = (pct: number) => (pct >= 90 ? 'danger' : pct >= 75 ? 'warn' : 'ok');

function resourceRows(r: SystemResourcesSnapshot) {
  return [
    { label: 'CPU', pct: r.cpu.usagePercent, detail: `${r.cpu.cores} cores` },
    {
      label: 'Memory',
      pct: r.memory.usagePercent,
      detail: formatBytePair(r.memory.usedBytes, r.memory.totalBytes),
    },
    ...(r.storage
      ? [
          {
            label: 'Disk',
            pct: r.storage.usagePercent,
            detail: formatBytePair(r.storage.usedBytes, r.storage.totalBytes),
          },
        ]
      : []),
  ].map((row) => ({ ...row, pct: Math.round(row.pct) }));
}

function claudeState(claude?: ClaudeProviderStatus): { tone: string; text: string } {
  if (claude?.ready) return { tone: 'online', text: claude.authLabel ?? 'Connected' };
  if (claude?.checking) return { tone: 'warn', text: 'Checking…' };
  if (!claude?.enabled) return { tone: 'warn', text: 'Turned off' };
  if (!claude.installed) return { tone: 'warn', text: 'Claude CLI not found' };
  if (!claude.versionOk) return { tone: 'warn', text: 'Claude CLI needs an update' };
  return { tone: 'warn', text: claude.signedIn ? 'Not available' : 'Not signed in' };
}

export function AccountCard({
  compact,
  runtime,
  wsConnected,
  quota,
  quotaLoading,
  activeModelId,
  switchingProfile,
  onSwitchProfile,
  onRefreshQuota,
  resources,
  showQuota,
  showResources,
  isDark,
  onToggleTheme,
  onOpenSettings,
  onOpenShortcuts,
  onLogout,
}: AccountCardProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const close = useCallback(() => {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const closeThen = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  useEffect(() => {
    if (!open) return;
    panelRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, close]);

  const profile =
    runtime?.profiles?.find((p) => p.id === runtime.activeProfileId) ??
    runtime?.profiles?.find((p) => p.active);
  const personal = runtime?.authMethod === 'oauth-personal';
  // Every other sign-in method runs on Antigravity itself.
  const customProvider = runtime?.authMethod === 'openai-compatible';
  const agyMissing = Boolean(runtime && !runtime.agyInstalled);
  // The card shows whose account the open session runs on.
  const claude = runtime?.claudeProvider;
  const onClaude = isClaudeModelId(activeModelId) || (agyMissing && Boolean(claude?.ready));
  const claudeAccount = claude?.accounts.find((a) => a.active);
  const name = onClaude
    ? claudeAccount && !claudeAccount.isDefault
      ? claudeAccount.name
      : 'Claude'
    : personal && profile
      ? profile.name
      : 'Account';
  const status = !wsConnected
    ? { tone: 'offline', text: 'Disconnected, retrying' }
    : onClaude
      ? claudeState(claude)
      : agyMissing
        ? { tone: 'warn', text: 'agy not found' }
        : { tone: 'online', text: quota?.accountTier || 'agy connected' };
  const group = showQuota && wsConnected && (!agyMissing || onClaude) ? activeQuotaGroup(quota, activeModelId, onClaude) : undefined;
  const rows = showResources && resources && wsConnected ? resourceRows(resources) : [];

  return (
    <div className={`account ${compact ? 'is-compact' : ''}`}>
      {open && (
        <>
          <div className="popover-scrim" onClick={close} />
          <div
            ref={panelRef}
            className="account-panel"
            role="dialog"
            aria-label={`${name}, ${status.text}`}
            tabIndex={-1}
          >
            <QuotaDetails
              quota={quota}
              loading={quotaLoading}
              activeModelId={activeModelId}
              profiles={personal ? runtime?.profiles : undefined}
              activeProfileId={runtime?.activeProfileId}
              switchingProfile={switchingProfile}
              onSwitchProfile={onSwitchProfile}
              onRefresh={onRefreshQuota}
              onOpenSettings={closeThen(onOpenSettings)}
            />
            {rows.length > 0 && (
              <section className="account-system" aria-label="This machine">
                <h3>This machine</h3>
                {rows.map((row) => (
                  <div key={row.label}>
                    <span>{row.label}</span>
                    <span>{row.detail}</span>
                    <strong className={`tone-${usageTone(row.pct)}`}>{row.pct}%</strong>
                  </div>
                ))}
              </section>
            )}
            <div className="account-actions">
              <button type="button" onClick={closeThen(onOpenSettings)}>
                <Settings size={16} strokeWidth={1.6} />
                Settings
              </button>
              <button type="button" onClick={onToggleTheme}>
                {isDark ? <Sun size={16} strokeWidth={1.6} /> : <Moon size={16} strokeWidth={1.6} />}
                {isDark ? 'Switch to light' : 'Switch to dark'}
              </button>
              <button type="button" onClick={closeThen(onOpenShortcuts)}>
                <Keyboard size={16} strokeWidth={1.6} />
                Keyboard shortcuts
              </button>
              {onLogout && (
                <button type="button" onClick={closeThen(onLogout)}>
                  <LogOut size={16} strokeWidth={1.6} />
                  Lock and sign out
                </button>
              )}
            </div>
          </div>
        </>
      )}

      <div className="account-card">
        <button
          ref={triggerRef}
          type="button"
          className="account-trigger"
          aria-haspopup="dialog"
          aria-expanded={open}
          title={compact ? `${name}, ${status.text}` : undefined}
          onClick={() => (open ? close() : setOpen(true))}
        >
          <span className="account-avatar" aria-hidden="true">
            {onClaude ? (
              <ModelIcon family="Claude" size={22} />
            ) : customProvider ? (
              <Logo size={22} />
            ) : (
              <img src={antigravityIcon} alt="" />
            )}
            <span className={`conn-dot ${status.tone}`} />
          </span>
          {!compact && (
            <span className="account-text">
              <span className="account-name">{name}</span>
              <span className={`account-status is-${status.tone}`}>{status.text}</span>
            </span>
          )}
          {!compact && group && group.buckets.length > 0 && <QuotaStrip group={group} />}
          {!compact && rows.length > 0 && (
            <span className="resource-strip">
              {rows.map((row) => (
                <span key={row.label} className={`tone-${usageTone(row.pct)}`}>
                  {row.label} {row.pct}%
                </span>
              ))}
            </span>
          )}
        </button>
        {!compact && (
          <button
            type="button"
            className="icon-btn account-settings"
            title="Settings"
            aria-label="Open settings"
            onClick={onOpenSettings}
          >
            <SlidersHorizontal size={16} strokeWidth={1.6} />
          </button>
        )}
      </div>
    </div>
  );
}
