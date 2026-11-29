import { memo, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Gauge, RefreshCw } from 'lucide-react';
import type {
  AccountProfileSummary,
  AccountQuotaSnapshot,
  QuotaBucket,
  QuotaGroup,
} from '@graviton/shared';

export interface SidebarQuotaProps {
  quota: AccountQuotaSnapshot | null;
  loading: boolean;
  activeModelId?: string;
  profiles?: AccountProfileSummary[];
  activeProfileId?: string;
  showProfileSwitcher?: boolean;
  switchingProfile?: boolean;
  onSwitchProfile?: (profileId: string) => void;
  onRefresh: () => void;
  onOpenSettings: () => void;
  syncNonce?: number;
}

const COLLAPSED_KEY = 'gc-sidebar-quota-collapsed';

function shortGroupLabel(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('claude') && lower.includes('gpt')) return 'Claude & GPT';
  if (lower.includes('claude')) return 'Claude';
  return name.replace(/\s+models$/i, '');
}

function bucketLabel(bucket: QuotaBucket): string {
  if (bucket.window === '5h') return '5h limit';
  if (bucket.window === 'weekly') return 'Weekly limit';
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

function inferPreferredGroupIndex(groups: QuotaGroup[], activeModelId?: string): number {
  if (groups.length <= 1 || !activeModelId) return 0;
  const lower = activeModelId.toLowerCase();
  const isPartner = lower.includes('claude') || lower.includes('gpt') || lower.includes('openai');
  const idx = groups.findIndex((g) => {
    const gLower = g.name.toLowerCase();
    return isPartner
      ? gLower.includes('claude') || gLower.includes('gpt')
      : gLower.includes('gemini');
  });
  return idx >= 0 ? idx : 0;
}

export const SidebarQuota = memo(function SidebarQuota({
  quota,
  loading,
  activeModelId,
  profiles,
  activeProfileId,
  showProfileSwitcher,
  switchingProfile,
  onSwitchProfile,
  onRefresh,
  onOpenSettings,
  syncNonce,
}: SidebarQuotaProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [manualGroupName, setManualGroupName] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Tick relative reset countdowns once per minute client-side (no network calls),
  // and immediately refresh the clock whenever fresh quota arrives or the page resumes.
  useEffect(() => {
    if (!quota?.available) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [quota?.available, quota?.fetchedAt, syncNonce]);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(COLLAPSED_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  };

  const groups = quota?.available ? quota.groups : [];
  let activeIdx = inferPreferredGroupIndex(groups, activeModelId);
  if (manualGroupName) {
    const manualIdx = groups.findIndex((g) => g.name === manualGroupName);
    if (manualIdx >= 0) activeIdx = manualIdx;
  }
  const activeGroup = groups[activeIdx];
  const fiveHourBucket = activeGroup?.buckets.find((b) => b.window === '5h');
  const weeklyBucket = activeGroup?.buckets.find((b) => b.window === 'weekly');

  const compactSummaryParts: string[] = [];
  if (fiveHourBucket) compactSummaryParts.push(`5h ${Math.round(fiveHourBucket.remainingFraction * 100)}%`);
  if (weeklyBucket) compactSummaryParts.push(`Wk ${Math.round(weeklyBucket.remainingFraction * 100)}%`);

  return (
    <section className={`sidebar-quota ${collapsed ? 'collapsed' : ''}`} aria-label="Account quota">
      <div className="sidebar-quota-head">
        <button
          type="button"
          className="sidebar-quota-toggle"
          aria-expanded={!collapsed}
          onClick={toggleCollapsed}
          title={collapsed ? 'Expand account quota' : 'Collapse account quota'}
        >
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <Gauge size={13} className="sidebar-quota-icon" />
          <span className="sidebar-quota-title">Quota</span>
          {!collapsed && quota?.accountTier && (
            <span className="sidebar-quota-tier">{quota.accountTier.replace(/^Google AI\s+/i, '')}</span>
          )}
          {collapsed && compactSummaryParts.length > 0 && (
            <span className="sidebar-quota-inline">{compactSummaryParts.join(' · ')}</span>
          )}
        </button>

        <button
          type="button"
          className="icon-btn xs sidebar-quota-refresh"
          title="Refresh account quota"
          aria-label="Refresh account quota"
          disabled={loading}
          onClick={onRefresh}
        >
          <RefreshCw size={12} className={loading ? 'spin' : ''} />
        </button>
      </div>

      {!collapsed && (
        <div className="sidebar-quota-body">
          {showProfileSwitcher && profiles && profiles.length > 1 && onSwitchProfile && (
            <div className="sidebar-profile-row">
              <label className="sidebar-profile-label" htmlFor="sidebar-profile-select">
                Account
              </label>
              <select
                id="sidebar-profile-select"
                className="sidebar-profile-select"
                aria-label="Active Google account profile"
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
            </div>
          )}
          {loading && !quota ? (
            <div className="sidebar-quota-empty">Checking quota…</div>
          ) : !quota || !quota.available || !activeGroup ? (
            <div className="sidebar-quota-empty">
              <span>{quota?.error ?? 'Quota unavailable'}</span>
              {quota?.error && /sign in/i.test(quota.error) && (
                <button type="button" className="sidebar-quota-link" onClick={onOpenSettings}>
                  Sign in
                </button>
              )}
            </div>
          ) : (
            <>
              {groups.length > 1 && (
                <div className="sidebar-quota-tabs" role="tablist" aria-label="Quota model groups">
                  {groups.map((g, idx) => {
                    const selected = idx === activeIdx;
                    const minPct = Math.min(
                      ...g.buckets.map((b) => Math.round(b.remainingFraction * 100)),
                    );
                    const low = minPct < 25;
                    return (
                      <button
                        key={g.name}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        title={g.description || g.name}
                        className={`sidebar-quota-tab ${selected ? 'active' : ''}`}
                        onClick={() => setManualGroupName(g.name)}
                      >
                        <span>{shortGroupLabel(g.name)}</span>
                        {low && <span className={`quota-low-dot tone-${quotaTone(minPct)}`} />}
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="sidebar-quota-bars" title={activeGroup.description}>
                {activeGroup.buckets.map((bucket) => {
                  const pct = Math.round(bucket.remainingFraction * 100);
                  const tone = quotaTone(pct);
                  const reset = formatResetCountdown(bucket.resetTime, nowMs);
                  const rowTitle =
                    bucket.description ||
                    (bucket.resetTime
                      ? `${bucket.name}: ${pct}% remaining (resets ${new Date(bucket.resetTime).toLocaleString()})`
                      : `${bucket.name}: ${pct}% remaining`);
                  return (
                    <div key={bucket.id} className="sidebar-quota-row" title={rowTitle}>
                      <div className="sidebar-quota-row-top">
                        <span className="sidebar-quota-label">{bucketLabel(bucket)}</span>
                        <span className="sidebar-quota-meta">
                          {reset ? (
                            <span className="sidebar-quota-reset">{reset}</span>
                          ) : pct >= 100 ? (
                            <span className="sidebar-quota-reset">Full</span>
                          ) : null}
                          <span className={`sidebar-quota-pct tone-${tone}`}>{pct}%</span>
                        </span>
                      </div>
                      <div
                        className="sidebar-quota-track"
                        role="progressbar"
                        aria-label={bucketLabel(bucket)}
                        aria-valuenow={pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className={`sidebar-quota-fill tone-${tone}`}
                          style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
});
