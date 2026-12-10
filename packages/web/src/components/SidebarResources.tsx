import { memo, useState } from 'react';
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Cpu,
  HardDrive,
  MemoryStick,
} from 'lucide-react';
import type { SystemResourcesSnapshot } from '@graviton/shared';
import { formatBytePair, formatByteSize } from '../lib/format';

export interface SidebarResourcesProps {
  resources: SystemResourcesSnapshot | null;
  connected: boolean;
}

const COLLAPSED_KEY = 'gc-sidebar-resources-collapsed';

function usageTone(pct: number): 'ok' | 'warn' | 'danger' {
  if (pct >= 90) return 'danger';
  if (pct >= 75) return 'warn';
  return 'ok';
}

export const SidebarResources = memo(function SidebarResources({
  resources,
  connected,
}: SidebarResourcesProps) {
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(COLLAPSED_KEY) === '1';
    } catch {
      return false;
    }
  });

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

  const cpuPct = resources ? Math.round(resources.cpu.usagePercent) : null;
  const ramPct = resources ? Math.round(resources.memory.usagePercent) : null;
  const diskPct = resources?.storage ? Math.round(resources.storage.usagePercent) : null;

  const compactSummaryParts: string[] = [];
  if (cpuPct !== null) compactSummaryParts.push(`C ${cpuPct}%`);
  if (ramPct !== null) compactSummaryParts.push(`R ${ramPct}%`);
  if (diskPct !== null) compactSummaryParts.push(`D ${diskPct}%`);

  const summaryTooltipParts: string[] = [];
  if (cpuPct !== null) summaryTooltipParts.push(`CPU ${cpuPct}%`);
  if (ramPct !== null) summaryTooltipParts.push(`RAM ${ramPct}%`);
  if (diskPct !== null) summaryTooltipParts.push(`Storage ${diskPct}%`);

  return (
    <section
      className={`sidebar-resources ${collapsed ? 'collapsed' : ''}`}
      aria-label="System resources"
    >
      <div className="sidebar-resources-head">
        <button
          type="button"
          className="sidebar-resources-toggle"
          aria-expanded={!collapsed}
          onClick={toggleCollapsed}
          title={
            collapsed
              ? summaryTooltipParts.length > 0
                ? `Expand system resources (${summaryTooltipParts.join(' · ')})`
                : 'Expand system resources'
              : 'Collapse system resources'
          }
        >
          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          <Activity size={13} className="sidebar-resources-icon" />
          <span className="sidebar-resources-title">System</span>
          {collapsed && compactSummaryParts.length > 0 && (
            <span className="sidebar-resources-inline">{compactSummaryParts.join(' · ')}</span>
          )}
        </button>

        {!collapsed && (
          <span
            className={`sidebar-resources-dot ${connected && resources ? 'live' : ''}`}
            title={connected ? 'Live host metrics' : 'Disconnected from server'}
            aria-label={connected ? 'Live host metrics' : 'Disconnected from server'}
          />
        )}
      </div>

      {!collapsed && (
        <div className="sidebar-resources-body">
          {!resources ? (
            <div className="sidebar-resources-empty">
              {connected ? 'Sampling system…' : 'Waiting for server…'}
            </div>
          ) : (
            <div className="sidebar-resources-bars">
              {(() => {
                const { cpu } = resources;
                const pct = Math.round(cpu.usagePercent);
                const tone = usageTone(cpu.usagePercent);
                const coreLabel = `${cpu.cores} ${cpu.cores === 1 ? 'core' : 'cores'}`;
                const cpuTitle = `CPU: ${cpu.usagePercent.toFixed(1)}% across ${coreLabel}${
                  cpu.loadAvg1m !== undefined ? ` (1m load ${cpu.loadAvg1m.toFixed(2)})` : ''
                }`;
                return (
                  <div className="sidebar-resource-row" title={cpuTitle}>
                    <div className="sidebar-resource-row-top">
                      <span className="sidebar-resource-label">
                        <Cpu size={11} className="sidebar-resource-row-icon" aria-hidden="true" />
                        <span>CPU</span>
                      </span>
                      <span className="sidebar-resource-meta">
                        <span className="sidebar-resource-detail">{coreLabel}</span>
                        <span className={`sidebar-resource-pct tone-${tone}`}>{pct}%</span>
                      </span>
                    </div>
                    <div
                      className="sidebar-resource-track"
                      role="progressbar"
                      aria-label="CPU usage"
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className={`sidebar-resource-fill tone-${tone}`}
                        style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%` }}
                      />
                    </div>
                  </div>
                );
              })()}

              {(() => {
                const { memory } = resources;
                const pct = Math.round(memory.usagePercent);
                const tone = usageTone(memory.usagePercent);
                const ramTitle = `RAM: ${formatByteSize(memory.usedBytes)} used / ${formatByteSize(
                  memory.totalBytes,
                )} total (${formatByteSize(memory.availableBytes)} available)`;
                return (
                  <div className="sidebar-resource-row" title={ramTitle}>
                    <div className="sidebar-resource-row-top">
                      <span className="sidebar-resource-label">
                        <MemoryStick
                          size={11}
                          className="sidebar-resource-row-icon"
                          aria-hidden="true"
                        />
                        <span>RAM</span>
                      </span>
                      <span className="sidebar-resource-meta">
                        <span className="sidebar-resource-detail">
                          {formatBytePair(memory.usedBytes, memory.totalBytes)}
                        </span>
                        <span className={`sidebar-resource-pct tone-${tone}`}>{pct}%</span>
                      </span>
                    </div>
                    <div
                      className="sidebar-resource-track"
                      role="progressbar"
                      aria-label="RAM usage"
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className={`sidebar-resource-fill tone-${tone}`}
                        style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%` }}
                      />
                    </div>
                  </div>
                );
              })()}

              {resources.storage &&
                (() => {
                  const { storage } = resources;
                  const pct = Math.round(storage.usagePercent);
                  const tone = usageTone(storage.usagePercent);
                  const diskTitle = `Storage (${storage.path}): ${formatByteSize(
                    storage.usedBytes,
                  )} used / ${formatByteSize(storage.totalBytes)} total (${formatByteSize(
                    storage.availableBytes,
                  )} free)`;
                  return (
                    <div className="sidebar-resource-row" title={diskTitle}>
                      <div className="sidebar-resource-row-top">
                        <span className="sidebar-resource-label">
                          <HardDrive
                            size={11}
                            className="sidebar-resource-row-icon"
                            aria-hidden="true"
                          />
                          <span>Storage</span>
                        </span>
                        <span className="sidebar-resource-meta">
                          <span className="sidebar-resource-detail">
                            {formatBytePair(storage.usedBytes, storage.totalBytes)}
                          </span>
                          <span className={`sidebar-resource-pct tone-${tone}`}>{pct}%</span>
                        </span>
                      </div>
                      <div
                        className="sidebar-resource-track"
                        role="progressbar"
                        aria-label="Storage usage"
                        aria-valuenow={pct}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className={`sidebar-resource-fill tone-${tone}`}
                          style={{ width: `${pct > 0 ? Math.max(2, pct) : 0}%` }}
                        />
                      </div>
                    </div>
                  );
                })()}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
