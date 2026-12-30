import { memo, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { isClaudeModelId } from '@graviton/shared';
import type {
  AccountProfileSummary,
  AccountQuotaSnapshot,
  QuotaBucket,
  QuotaGroup,
} from '@graviton/shared';

function shortGroupLabel(name: string): string {
  if (name === CLAUDE_ACCOUNT_GROUP) return name;
  const lower = name.toLowerCase();
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('claude') && lower.includes('gpt')) return 'Claude & GPT';
  if (lower.includes('claude')) return 'Claude';
  return name.replace(/\s+models$/i, '');
}

function bucketLabel(bucket: QuotaBucket): string {
  if (bucket.window === '5h') return '5 hours';
  if (bucket.window === 'weekly') return 'Week';
  return bucket.name;
}

function formatResetCountdown(resetTime: string | undefined, nowMs: number): string | undefined {
  if (!resetTime) return undefined;
  const target = Date.parse(resetTime);
  if (!Number.isFinite(target)) return undefined;
  const diffMs = target - nowMs;
  if (diffMs <= 0) return 'Refreshing';
  const totalMins = Math.ceil(diffMs / 60_000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return `${Math.max(1, mins)}m`;
}

function quotaTone(pct: number): 'ok' | 'warn' | 'danger' {
  if (pct < 20) return 'danger';
  if (pct < 50) return 'warn';
  return 'ok';
}

/** Limits of the user's own Claude account, next to agy's allowance for Claude models. */
const CLAUDE_ACCOUNT_GROUP = 'Claude account';

/** The quota group that applies to the active model. None, rather than the limits of another account. */
export function activeQuotaGroup(
  quota: AccountQuotaSnapshot | null,
  activeModelId?: string,
  onClaude = isClaudeModelId(activeModelId),
): QuotaGroup | undefined {
  if (!quota?.available) return undefined;
  if (onClaude) return quota.groups.find((g) => g.name === CLAUDE_ACCOUNT_GROUP);
  const groups = quota.groups.filter((g) => g.name !== CLAUDE_ACCOUNT_GROUP);
  if (!activeModelId) return groups[0];
  const lower = activeModelId.toLowerCase();
  const isPartner = lower.includes('claude') || lower.includes('gpt') || lower.includes('openai');
  return (
    groups.find((g) => {
      const gLower = g.name.toLowerCase();
      return isPartner ? gLower.includes('claude') || gLower.includes('gpt') : gLower.includes('gemini');
    }) ?? groups[0]
  );
}

function percentLeft(bucket: QuotaBucket): number {
  return Math.round(Math.min(1, Math.max(0, bucket.remainingFraction)) * 100);
}

function Meter({ bucket }: { bucket: QuotaBucket }) {
  const pct = percentLeft(bucket);
  return (
    <span
      className={`meter tone-${quotaTone(pct)}`}
      role="progressbar"
      aria-label={`${bucketLabel(bucket)} quota left`}
      aria-valuenow={pct}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <span style={{ width: `${pct > 0 ? Math.max(3, pct) : 0}%` }} />
    </span>
  );
}

/** One line in the account card: how much of each window is left. */
export function QuotaStrip({ group }: { group: QuotaGroup }) {
  return (
    <span className="quota-strip" title="Quota left">
      {group.buckets.slice(0, 2).map((bucket) => {
        const pct = percentLeft(bucket);
        return (
          <span key={bucket.id} className={`quota-strip-item tone-${quotaTone(pct)}`}>
            <span>{bucketLabel(bucket)}</span>
            <Meter bucket={bucket} />
            <span className="quota-strip-pct">{pct}%</span>
          </span>
        );
      })}
    </span>
  );
}

export interface QuotaDetailsProps {
  quota: AccountQuotaSnapshot | null;
  loading: boolean;
  activeModelId?: string;
  profiles?: AccountProfileSummary[];
  activeProfileId?: string;
  switchingProfile?: boolean;
  onSwitchProfile?: (profileId: string) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
}

/** Full quota view in the account menu: every model group, reset times and account switching. */
export const QuotaDetails = memo(function QuotaDetails({
  quota,
  loading,
  activeModelId,
  profiles,
  activeProfileId,
  switchingProfile,
  onSwitchProfile,
  onRefresh,
  onOpenSettings,
}: QuotaDetailsProps) {
  const [groupName, setGroupName] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Reset countdowns tick client-side while the menu is open.
  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [quota?.fetchedAt]);

  const groups = quota?.available ? quota.groups : [];
  const group = groups.find((g) => g.name === groupName) ?? activeQuotaGroup(quota, activeModelId) ?? groups[0];

  return (
    <section className="quota-details" aria-label="Account quota">
      {profiles && profiles.length > 1 && onSwitchProfile && (
        <label className="quota-account">
          <span>Account</span>
          <select
            className="field-select"
            value={activeProfileId ?? profiles.find((p) => p.active)?.id ?? profiles[0].id}
            disabled={switchingProfile}
            onChange={(e) => onSwitchProfile(e.target.value)}
          >
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {p.accountTier ? ` (${p.accountTier.replace(/^Google AI\s+/i, '')})` : ''}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="quota-head">
        <h3>Quota left</h3>
        <button
          type="button"
          className="icon-btn xs"
          title="Refresh quota"
          aria-label="Refresh quota"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={13} className={loading ? 'spin' : ''} />
        </button>
      </div>

      {(groups.length > 1 || group?.name === CLAUDE_ACCOUNT_GROUP) && (
        <div className="quota-groups" role="group" aria-label="Models">
          {groups.map((g) => (
            <button
              key={g.name}
              type="button"
              aria-pressed={g === group}
              title={g.description || g.name}
              onClick={() => setGroupName(g.name)}
            >
              {shortGroupLabel(g.name)}
            </button>
          ))}
        </div>
      )}

      {group && group.buckets.length > 0 ? (
        group.buckets.map((bucket) => {
          const pct = percentLeft(bucket);
          const reset = formatResetCountdown(bucket.resetTime, nowMs);
          return (
            <div key={bucket.id} className="quota-row" title={bucket.description}>
              <span className="quota-row-top">
                <span>{bucketLabel(bucket)}</span>
                <span>
                  {reset && (
                    <span className="quota-reset">
                      {reset === 'Refreshing' ? 'resetting now' : `resets in ${reset}`}
                    </span>
                  )}
                  <strong className={`tone-${quotaTone(pct)}`}>{pct}%</strong>
                </span>
              </span>
              <Meter bucket={bucket} />
            </div>
          );
        })
      ) : (
        <p className="quota-empty">
          {loading ? 'Checking quota…' : (quota?.error ?? 'Quota is not available for this account.')}
          {quota?.error && /sign in/i.test(quota.error) && (
            <button type="button" className="btn btn-ghost sm" onClick={onOpenSettings}>
              Sign in
            </button>
          )}
        </p>
      )}
    </section>
  );
});
