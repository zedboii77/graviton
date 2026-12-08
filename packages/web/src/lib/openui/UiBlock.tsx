import React, { useCallback, useContext, useId, useInsertionEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronRight,
  Info,
  Loader2,
  StickyNote,
} from 'lucide-react';
import { MarkdownView } from '../markdown';
import { useTimelineExpanded } from '../timeline-ui-state';
import { isUiElementNode, parseOpenUiLang, type UiElementNode, type UiValue } from './parser';

export interface UiBlockProps {
  source: string;
  interactive?: boolean;
  streaming?: boolean;
  onSubmitAnswer?: (summary: string, data: Record<string, unknown>) => void;
  onOpenFile?: (path: string, line?: number) => void;
  persistenceSessionId?: string;
  persistencePrefix?: string;
}

type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'error';

const VALID_TONES = new Set<Tone>(['neutral', 'info', 'success', 'warning', 'error']);

function asTone(val: UiValue | undefined, fallback: Tone = 'neutral'): Tone {
  if (typeof val === 'string' && VALID_TONES.has(val as Tone)) {
    return val as Tone;
  }
  return fallback;
}

function asString(val: UiValue | undefined, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

function asOptionalString(val: UiValue | undefined): string | undefined {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return undefined;
}

function asNumber(val: UiValue | undefined): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function asBoolean(val: UiValue | undefined, fallback = false): boolean {
  return typeof val === 'boolean' ? val : fallback;
}

function asNodes(val: UiValue | undefined): UiElementNode[] {
  if (!Array.isArray(val)) return [];
  return val.filter(isUiElementNode);
}

function asStringArray(val: UiValue | undefined): string[] {
  if (!Array.isArray(val)) return [];
  return val.map((item) => asString(item));
}

function asObject(val: UiValue | undefined): { [k: string]: UiValue } | null {
  if (typeof val === 'object' && val !== null && !Array.isArray(val) && !isUiElementNode(val)) {
    return val as { [k: string]: UiValue };
  }
  return null;
}

// ============================================================
// Shared Visual Kit CSS (injected once, uses tokens.css vars)
// ============================================================

const UI_BLOCK_KIT_CSS = `
:root[data-theme='dark'] .oc-ui-block {
  --oc-series-1: var(--accent, #2db4ab);
  --oc-series-2: #60a5fa;
  --oc-series-3: #a78bfa;
  --oc-series-4: #f472b6;
  --oc-series-5: #a3e635;
  --oc-series-6: #fbbf24;
  --oc-tile-bg: rgba(255, 255, 255, 0.03);
  --oc-tile-inset-bg: rgba(255, 255, 255, 0.045);
  --oc-track-bg: rgba(255, 255, 255, 0.07);
}
:root[data-theme='light'] .oc-ui-block,
.oc-ui-block {
  --oc-series-1: var(--accent, #0f7e77);
  --oc-series-2: #2563eb;
  --oc-series-3: #7c3aed;
  --oc-series-4: #db2777;
  --oc-series-5: #65a30d;
  --oc-series-6: #d97706;
  --oc-tile-bg: rgba(20, 23, 28, 0.035);
  --oc-tile-inset-bg: rgba(20, 23, 28, 0.055);
  --oc-track-bg: rgba(20, 23, 28, 0.08);
  --status-success: var(--ok, #17874f);
  --status-warning: var(--warn, #b87409);
  --status-error: var(--danger, #c7323b);
  --status-info: #3b82f6;
}
.oc-ui-block {
  margin: 10px 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oc-ui-stack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oc-ui-row {
  display: flex;
  flex-wrap: wrap;
  align-items: stretch;
  gap: 12px;
}
.oc-ui-row > .oc-box,
.oc-ui-row > .oc-ui-barchart,
.oc-ui-row > .oc-ui-linechart,
.oc-ui-row > .oc-ui-kv,
.oc-ui-row > .oc-ui-progress,
.oc-ui-row > .oc-ui-choice,
.oc-ui-row > .oc-ui-input-wrap,
.oc-ui-row > .oc-ui-slider,
.oc-ui-row > .oc-ui-date {
  min-width: 12rem;
  flex: 1 1 12rem;
}
.oc-ui-stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(10.5rem, 1fr));
  gap: 10px;
}
.oc-ui-stat-grid > .oc-ui-stat {
  width: 100%;
  min-width: 0;
  overflow: hidden;
}
.oc-box {
  box-sizing: border-box;
  padding: 11px 14px;
  border-radius: 12px;
  background: var(--oc-tile-bg);
  border: 1px solid var(--border-subtle);
}
.oc-box .oc-box {
  background: var(--oc-tile-inset-bg);
}
.oc-ui-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.oc-ui-card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.oc-ui-card-title {
  min-width: 0;
  flex: 1;
  font-weight: 600;
  font-size: 14px;
  color: var(--text-primary);
}
.oc-ui-card-title .md-root {
  gap: 0;
}
.oc-ui-card-badges {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  flex-shrink: 0;
}
.oc-ui-answered-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 9px 13px;
}
.oc-ui-answered-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.oc-ui-answered-title {
  min-width: 0;
  flex: 1 1 auto;
  font-weight: 500;
  font-size: 13.5px;
  color: var(--text-primary);
}
.oc-ui-answered-title .md-root {
  gap: 0;
}
.oc-ui-answered-pick {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 13px;
  font-weight: 500;
  color: var(--accent);
}
.oc-ui-answered-check {
  color: var(--status-success);
  flex-shrink: 0;
}
.oc-ui-answered-note {
  padding-left: 22px;
  font-size: 12px;
  color: var(--text-secondary);
}
.oc-ui-change-btn {
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  font-weight: 500;
  padding: 2px 6px;
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
}
.oc-ui-change-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}
.oc-ui-btn-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.oc-ui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: fit-content;
  padding: 6px 12px;
  border-radius: var(--radius-sm, 6px);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--transition-fast, 130ms ease), border-color var(--transition-fast, 130ms ease), color var(--transition-fast, 130ms ease);
}
.oc-ui-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-strong);
}
.oc-ui-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.oc-ui-btn.is-primary,
.oc-ui-btn.is-chosen {
  background: var(--accent-soft);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent);
  font-weight: 600;
}
.oc-ui-btn.is-solid {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink, #fff);
  font-weight: 600;
}
.oc-ui-btn.is-solid:hover:not(:disabled) {
  background: var(--accent-hover);
}
.oc-ui-btn-ghost {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 8px;
  border-radius: var(--radius-sm, 6px);
  cursor: pointer;
}
.oc-ui-btn-ghost:hover:not(:disabled) {
  color: var(--text-primary);
  background: var(--bg-hover);
}
.oc-ui-btn-ghost:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.oc-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  box-sizing: border-box;
  padding: 2px 8px;
  border-radius: 999px;
  background: var(--oc-tile-inset-bg);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.45;
  white-space: nowrap;
}
.oc-badge[data-tone='info'] {
  background: rgba(59, 130, 246, 0.14);
  color: #60a5fa;
}
:root[data-theme='light'] .oc-badge[data-tone='info'] {
  color: #2563eb;
}
.oc-badge[data-tone='success'] {
  background: var(--ok-soft);
  color: var(--ok);
}
.oc-badge[data-tone='warning'] {
  background: var(--warn-soft);
  color: var(--warn);
}
.oc-badge[data-tone='error'] {
  background: var(--danger-soft);
  color: var(--danger);
}
.oc-ui-tabs {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oc-ui-tab-strip {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 9px;
  background: var(--oc-tile-bg);
  border: 1px solid var(--border-subtle);
  align-self: flex-start;
  max-width: 100%;
  overflow-x: auto;
}
.oc-ui-tab-btn {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--transition-fast, 130ms ease), color var(--transition-fast, 130ms ease);
}
.oc-ui-tab-btn:hover {
  color: var(--text-primary);
}
.oc-ui-tab-btn.active {
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: var(--shadow-sm);
}
.oc-ui-tab-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oc-ui-details {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.oc-ui-details > summary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  width: fit-content;
  cursor: pointer;
  list-style: none;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--text-secondary);
}
.oc-ui-details > summary::-webkit-details-marker {
  display: none;
}
.oc-ui-details > summary:hover {
  color: var(--text-primary);
}
.oc-ui-details-chevron {
  transition: transform 150ms ease;
  flex-shrink: 0;
}
.oc-ui-details[open] > summary .oc-ui-details-chevron {
  transform: rotate(90deg);
}
.oc-ui-details-body {
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.oc-ui-callout {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  font-size: 13.5px;
  padding: 2px 4px;
}
.oc-ui-callout[data-banner='true'] {
  padding: 10px 13px;
  border-radius: 11px;
}
.oc-ui-callout[data-tone='warning'] {
  background: var(--warn-soft);
}
.oc-ui-callout[data-tone='error'] {
  background: var(--danger-soft);
}
.oc-ui-callout-icon {
  margin-top: 2px;
  flex-shrink: 0;
}
.oc-ui-callout[data-tone='neutral'] .oc-ui-callout-icon { color: var(--text-muted); }
.oc-ui-callout[data-tone='info'] .oc-ui-callout-icon { color: #60a5fa; }
.oc-ui-callout[data-tone='success'] .oc-ui-callout-icon { color: var(--ok); }
.oc-ui-callout[data-tone='warning'] .oc-ui-callout-icon,
.oc-ui-callout[data-tone='warning'] .oc-ui-callout-title { color: var(--warn); }
.oc-ui-callout[data-tone='error'] .oc-ui-callout-icon,
.oc-ui-callout[data-tone='error'] .oc-ui-callout-title { color: var(--danger); }
.oc-ui-callout-body {
  min-width: 0;
  flex: 1;
}
.oc-ui-callout-title {
  font-weight: 600;
  margin-bottom: 2px;
}
.oc-ui-kv {
  margin: 0;
  display: grid;
  max-width: 34rem;
  grid-template-columns: fit-content(55%) minmax(0, 1fr);
  row-gap: 4px;
}
.oc-ui-kv-term {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 10px;
  color: var(--text-secondary);
  font-size: 13px;
}
.oc-ui-kv-val {
  margin: 0;
  display: flex;
  min-width: 0;
  align-items: baseline;
  font-size: 13px;
}
.oc-ui-kv-leader {
  min-width: 14px;
  flex: 1;
  border-bottom: 1px dotted var(--border-default);
}
.oc-ui-kv-text {
  padding-left: 10px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  color: var(--text-primary);
  font-weight: 500;
}
.oc-table-wrap {
  width: 100%;
  overflow-x: auto;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
}
.oc-table-wrap[data-in-card='true'] {
  border: none;
  background: transparent;
  border-radius: 0;
}
.oc-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}
.oc-table th,
.oc-table td {
  padding: 7px 10px;
  text-align: left;
  border-bottom: 1px solid var(--border-subtle);
}
.oc-table th {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--oc-tile-bg);
}
.oc-table-wrap[data-in-card='true'] th {
  background: transparent;
}
.oc-table-wrap[data-in-card='true'] tr > *:first-child {
  padding-left: 0;
}
.oc-table-wrap[data-in-card='true'] tr > *:last-child {
  padding-right: 0;
}
.oc-table tbody tr:last-child td {
  border-bottom: none;
}
.oc-table td.is-num,
.oc-table th.is-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}
.oc-ui-stat {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  min-width: 10rem;
  overflow: hidden;
}
.oc-ui-stat-label {
  font-size: 12px;
  color: var(--text-muted);
  max-width: 100%;
  overflow-wrap: break-word;
}
.oc-ui-stat-value {
  font-size: 26px;
  font-weight: 650;
  line-height: 1.15;
  letter-spacing: -0.015em;
  font-variant-numeric: tabular-nums;
  color: var(--text-primary);
  max-width: 100%;
  overflow-wrap: break-word;
}
.oc-ui-stat > .oc-badge {
  align-items: flex-start;
  max-width: 100%;
  padding: 3px 8px;
  border-radius: 7px;
  line-height: 1.35;
  white-space: normal;
  overflow-wrap: anywhere;
}
.oc-ui-stat > .oc-badge > svg {
  flex-shrink: 0;
  margin-top: 2px;
}
.oc-ui-progress {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.oc-ui-progress-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 13px;
}
.oc-ui-progress-meta {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}
.oc-ui-progress-count {
  font-size: 12px;
  color: var(--text-muted);
}
.oc-ui-progress-pct {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-weight: 600;
}
.oc-ui-progress-pct.is-done {
  color: var(--status-success);
}
.oc-track {
  width: 100%;
  background: var(--oc-track-bg);
  border-radius: 999px;
  overflow: hidden;
}
.oc-ui-progress-track {
  height: 8px;
}
.oc-ui-progress-fill {
  height: 100%;
  border-radius: 999px;
  transition: width 240ms ease;
}
.oc-ui-steps {
  padding: 3px 0 0 3px;
}
.oc-ui-steps-col {
  display: flex;
  flex-direction: column;
}
.oc-ui-step-col-item {
  display: flex;
  gap: 10px;
}
.oc-ui-step-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 2px;
}
.oc-ui-step-line-v {
  width: 2px;
  min-height: 14px;
  flex: 1;
  margin: 4px 0;
  border-radius: 999px;
  background: var(--border-default);
}
.oc-ui-step-line-v.is-done,
.oc-ui-step-line-h.is-done {
  background: var(--status-success);
}
.oc-ui-step-col-body {
  min-width: 0;
  flex: 1;
  padding-bottom: 12px;
}
.oc-ui-step-col-item:last-child .oc-ui-step-col-body {
  padding-bottom: 0;
}
.oc-ui-steps-row {
  display: grid;
}
.oc-ui-step-row-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.oc-ui-step-row-top {
  display: flex;
  align-items: center;
}
.oc-ui-step-line-h {
  height: 2px;
  flex: 1;
  margin: 0 6px;
  border-radius: 999px;
  background: var(--border-default);
}
.oc-ui-step-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: 999px;
  flex-shrink: 0;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.oc-ui-step-mark.is-done {
  background: var(--status-success);
  color: #0b1310;
}
.oc-ui-step-mark.is-blocked {
  background: var(--status-error);
  color: #fff;
  font-weight: 700;
}
.oc-ui-step-mark.is-current {
  background: var(--accent);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent);
}
.oc-ui-step-mark-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--bg-canvas);
}
.oc-ui-step-mark.is-static {
  border: 1.5px solid var(--border-strong);
  color: var(--text-primary);
}
.oc-ui-step-mark.is-todo {
  border: 1.5px solid var(--border-default);
  color: var(--text-muted);
}
.oc-ui-step-title {
  font-weight: 500;
  font-size: 13.5px;
}
.oc-ui-step-title.is-current { color: var(--accent); }
.oc-ui-step-title.is-blocked { color: var(--status-error); }
.oc-ui-step-title.is-todo { color: var(--text-muted); }
.oc-ui-step-desc {
  font-size: 12.5px;
  color: var(--text-secondary);
}
.oc-ui-barchart {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.oc-ui-chart-summary {
  display: flex;
  align-items: flex-start;
  gap: 20px;
}
.oc-ui-chart-stat {
  display: flex;
  flex-direction: column;
}
.oc-ui-chart-stat-label {
  font-size: 12px;
  color: var(--text-muted);
}
.oc-ui-chart-stat-val {
  font-size: 20px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.oc-ui-chart-unit {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-muted);
}
.oc-ui-chart-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  font-size: 12px;
  color: var(--text-secondary);
}
.oc-ui-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: inherit;
  padding: 0;
  cursor: pointer;
  font-size: inherit;
}
.oc-ui-legend-item.is-dim {
  opacity: 0.38;
}
.oc-ui-legend-item.is-active {
  color: var(--text-primary);
}
.oc-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex-shrink: 0;
}
.oc-ui-bar-list {
  display: flex;
  flex-direction: column;
  gap: 11px;
}
.oc-ui-bar-row {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.oc-ui-bar-meta {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 12.5px;
}
.oc-ui-bar-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
}
.oc-ui-bar-label.is-top {
  font-weight: 600;
  color: var(--text-primary);
}
.oc-ui-bar-vals {
  display: inline-flex;
  align-items: baseline;
  gap: 10px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.oc-ui-bar-share {
  min-width: 2.5em;
  text-align: right;
  color: var(--text-muted);
}
.oc-ui-bar-track {
  height: 6px;
}
.oc-ui-bar-fill {
  height: 100%;
  border-radius: 999px;
  transition: filter 150ms ease;
}
.oc-ui-bar-row:hover .oc-ui-bar-fill {
  filter: brightness(1.18);
}
.oc-ui-linechart {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.oc-ui-line-headline {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 8px;
}
.oc-ui-line-latest {
  font-size: 24px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.oc-ui-line-change {
  font-size: 12.5px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.oc-ui-line-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: 8px;
  row-gap: 6px;
  padding-top: 8px;
}
.oc-ui-y-axis {
  position: relative;
  height: 140px;
  font-size: 11.5px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.oc-ui-y-tick-sizer {
  display: block;
  white-space: nowrap;
  opacity: 0;
  line-height: 1;
}
.oc-ui-y-tick {
  position: absolute;
  right: 0;
  transform: translateY(-50%);
  white-space: nowrap;
  line-height: 1;
}
.oc-ui-plot {
  position: relative;
  height: 140px;
  touch-action: pan-y;
}
.oc-ui-plot-svg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
}
.oc-ui-plot-dot {
  position: absolute;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.oc-ui-plot-end-label {
  position: absolute;
  pointer-events: none;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.oc-ui-tooltip {
  position: absolute;
  top: 0;
  z-index: 10;
  pointer-events: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 6px 9px;
  border-radius: 8px;
  border: 1px solid var(--border-default);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-md);
  font-size: 12px;
  width: max-content;
}
.oc-ui-x-axis {
  position: relative;
  height: 16px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.oc-ui-x-tick {
  position: absolute;
  top: 0;
  white-space: nowrap;
}
.oc-ui-choice {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.oc-ui-field-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text-primary);
}
.oc-ui-choice-list {
  display: flex;
  flex-direction: column;
}
.oc-ui-choice-opt {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 5px 6px;
  cursor: pointer;
}
.oc-ui-choice-opt.is-disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
.oc-ui-choice-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-secondary);
}
.oc-ui-choice-row.is-selected {
  color: var(--text-primary);
  font-weight: 500;
}
.oc-ui-choice-desc {
  padding-left: 22px;
  font-size: 11.5px;
  color: var(--text-muted);
}
.oc-ui-input-wrap,
.oc-ui-slider,
.oc-ui-date {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.oc-ui-slider {
  max-width: 28rem;
}
.oc-ui-slider-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
}
.oc-ui-slider-val {
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.oc-ui-slider-range {
  width: 100%;
  accent-color: var(--accent);
  cursor: pointer;
}
.oc-ui-slider-bounds {
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.oc-ui-footer-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 24px;
  font-size: 12.5px;
  color: var(--text-muted);
}
.oc-ui-sent-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--status-success);
  font-weight: 500;
}
.oc-ui-streaming {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: fit-content;
  padding: 10px 14px;
  border-radius: 12px;
  background: var(--oc-tile-bg);
  border: 1px solid var(--border-subtle);
  color: var(--text-muted);
  font-size: 13px;
}
.oc-ui-streaming-footer {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 2px 0;
  color: var(--text-muted);
  font-size: 12px;
}
.oc-ui-invalid {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-md, 10px);
  border: 1px solid color-mix(in srgb, var(--danger) 35%, transparent);
  background: var(--danger-soft);
  font-size: 12.5px;
}
.oc-ui-invalid-title {
  color: var(--danger);
  font-weight: 600;
}
.oc-ui-invalid-list {
  margin: 0;
  padding-left: 18px;
  color: var(--text-secondary);
}
.oc-ui-invalid-source summary {
  cursor: pointer;
  color: var(--text-secondary);
  font-weight: 500;
}
.oc-ui-invalid-source pre {
  margin: 6px 0 0;
  padding: 8px 10px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-code);
  overflow-x: auto;
  font-size: 12px;
}
`;

export function injectKitStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.querySelector('style[data-oc-visual-kit]')) return;
  const style = document.createElement('style');
  style.dataset.ocVisualKit = '';
  style.textContent = UI_BLOCK_KIT_CSS;
  document.head.append(style);
}

// ============================================================
// Formatting & Math Helpers
// ============================================================

const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 20 });

function formatNumber(value: number): string {
  return numberFormat.format(value).replace(/,/g, '\u202f');
}

function unitLeads(unit?: string): boolean {
  return unit === '$' || unit === '£' || unit === '€';
}

function unitSuffix(unit?: string): string {
  if (!unit) return '';
  return /^[%°]/.test(unit) ? unit : `\u00a0${unit}`;
}

function formatWithUnit(value: number, unit?: string): string {
  return unitLeads(unit) ? `${unit}${formatNumber(value)}` : `${formatNumber(value)}${unitSuffix(unit)}`;
}

function displayValue(value: string | number): string {
  return typeof value === 'number' && Number.isFinite(value) ? formatNumber(value) : String(value);
}

const MAX_TICKS = 12;

function axisTicks(min: number, max: number): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  const raw = (max - min || Math.abs(max) || 1) / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const share = raw / magnitude;
  const step = (share <= 1 ? 1 : share <= 2 ? 2 : share <= 5 ? 5 : 10) * magnitude;
  const low = Math.floor(min / step) * step;
  const high = Math.max(Math.ceil(max / step) * step, low + step);
  if (![step, low, high].every(Number.isFinite)) return min === max ? [min] : [min, max];
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  const round = (tick: number) => Number(decimals <= 20 ? tick.toFixed(decimals) : tick.toPrecision(12));
  const ticks: number[] = [];
  for (let index = 0; low + index * step <= high + step / 2 && ticks.length < MAX_TICKS; index += 1) {
    ticks.push(round(low + index * step));
  }
  return ticks;
}

function sliderStart(min: number, max: number, step = 1, value?: number): number {
  const safeStep = step > 0 ? step : 1;
  const wanted = value !== undefined && Number.isFinite(value) ? value : min + (max - min) / 2;
  const lastStep = Math.floor((max - min) / safeStep);
  const steps = Math.min(lastStep, Math.max(0, Math.round((wanted - min) / safeStep)));
  return Number((min + steps * safeStep).toFixed(10));
}

function seriesColor(index: number): string {
  return `var(--oc-series-${(index % 6) + 1})`;
}

// ============================================================
// Tree Analysis (fields, decisions, titles)
// ============================================================

interface FieldMeta {
  name: string;
  label: string;
  initial?: string;
}

function childNodesOf(node: UiElementNode): UiElementNode[] {
  switch (node.typeName) {
    case 'Stack':
    case 'Row':
      return asNodes(node.args[0]);
    case 'Card':
    case 'Tab':
    case 'Details':
      return asNodes(node.args[1]);
    case 'Tabs':
      return asNodes(node.args[0]);
    default:
      return [];
  }
}

function fieldMetaOf(node: UiElementNode): FieldMeta | null {
  const name = asString(node.args[0]);
  if (!name) return null;

  switch (node.typeName) {
    case 'Choice': {
      const label = asOptionalString(node.args[2]) || name;
      return { name, label };
    }
    case 'Input': {
      const label = asOptionalString(node.args[1]) || name;
      return { name, label };
    }
    case 'DateInput': {
      const label = asOptionalString(node.args[1]) || name;
      const withTime = asBoolean(node.args[2], false);
      const rawVal = asOptionalString(node.args[3]);
      let initial: string | undefined;
      if (rawVal) {
        const d = rawVal.slice(0, 10);
        initial = withTime ? `${d}T${rawVal.slice(11, 16) || '09:00'}` : d;
      }
      return { name, label, initial };
    }
    case 'Slider': {
      const min = asNumber(node.args[1]) ?? 0;
      const max = asNumber(node.args[2]) ?? 100;
      const label = asOptionalString(node.args[3]) || name;
      const step = asNumber(node.args[4]) ?? 1;
      const value = asNumber(node.args[5]);
      return { name, label, initial: String(sliderStart(min, max, step, value)) };
    }
    default:
      return null;
  }
}

function walkTree(
  node: UiElementNode,
  visit: (node: UiElementNode, cardTitle: string) => void,
  cardTitle = ''
): void {
  const nextTitle = node.typeName === 'Card' ? asString(node.args[0]) : cardTitle;
  visit(node, nextTitle);
  for (const child of childNodesOf(node)) {
    walkTree(child, visit, nextTitle);
  }
}

function collectFields(root: UiElementNode): FieldMeta[] {
  const fields: FieldMeta[] = [];
  walkTree(root, (node) => {
    const f = fieldMetaOf(node);
    if (f && !fields.some((existing) => existing.name === f.name)) {
      fields.push(f);
    }
  });
  return fields;
}

function collectUniqueCardTitles(root: UiElementNode): ReadonlySet<string> {
  const counts = new Map<string, number>();
  walkTree(root, (node) => {
    if (node.typeName === 'Card') {
      const title = asString(node.args[0]);
      if (title) counts.set(title, (counts.get(title) ?? 0) + 1);
    }
  });
  return new Set([...counts.entries()].filter(([, c]) => c === 1).map(([t]) => t));
}

function decisionOf(uniqueTitles: ReadonlySet<string>, cardTitle: string, buttonValue?: string): string {
  return uniqueTitles.has(cardTitle) ? cardTitle : buttonValue ?? '';
}

function collectCardDecision(card: UiElementNode, uniqueTitles: ReadonlySet<string>): string | null {
  const decisions: string[] = [];
  let hasFields = false;
  walkTree(card, (node, title) => {
    if (fieldMetaOf(node)) hasFields = true;
    if (node.typeName === 'Button') {
      const buttonValue = asOptionalString(node.args[2]);
      const d = decisionOf(uniqueTitles, title, buttonValue);
      if (!decisions.includes(d)) decisions.push(d);
    }
  });
  return !hasFields && decisions.length === 1 ? decisions[0] : null;
}

function collectAllDecisions(root: UiElementNode, uniqueTitles: ReadonlySet<string>): string[] {
  const decisions: string[] = [];
  walkTree(root, (node, title) => {
    if (node.typeName === 'Button') {
      const buttonValue = asOptionalString(node.args[2]);
      const d = decisionOf(uniqueTitles, title, buttonValue);
      if (!decisions.includes(d)) decisions.push(d);
    }
  });
  return decisions;
}

// ============================================================
// Contexts
// ============================================================

type FieldValue = string | string[];

interface FormContextValue {
  values: Record<string, FieldValue>;
  setValue: (name: string, val: FieldValue) => void;
  press: (label: string, decisionKey: string) => void;
  disabled: boolean;
  chosen: ReadonlyMap<string, string | null>;
  notes: ReadonlyMap<string, string>;
  setNote: (decision: string, note: string) => void;
  answerWithNote: (decision: string) => void;
  reopen: (decision: string) => void;
  uniqueTitles: ReadonlySet<string>;
  interactive: boolean;
}

const FormContext = React.createContext<FormContextValue>({
  values: {},
  setValue: () => {},
  press: () => {},
  disabled: true,
  chosen: new Map(),
  notes: new Map(),
  setNote: () => {},
  answerWithNote: () => {},
  reopen: () => {},
  uniqueTitles: new Set(),
  interactive: false,
});

const InCardContext = React.createContext(false);
const CardTitleContext = React.createContext('');
const FileOpenerContext = React.createContext<((path: string, line?: number) => void) | undefined>(undefined);

interface UiPersistenceValue {
  sessionId: string;
  prefix: string;
  detailsPaths: ReadonlyMap<UiElementNode, string>;
}
const UiPersistenceContext = React.createContext<UiPersistenceValue | null>(null);

function collectDetailsPaths(root: UiElementNode): Map<UiElementNode, string> {
  const paths = new Map<UiElementNode, string>();
  const visit = (value: UiValue, path: string) => {
    if (Array.isArray(value)) {
      value.forEach((item, idx) => visit(item, `${path}.${idx}`));
      return;
    }
    if (isUiElementNode(value)) {
      if (value.typeName === 'Details') {
        paths.set(value, path);
      }
      value.args.forEach((arg, idx) => visit(arg, `${path}.${idx}`));
    }
  };
  visit(root, '0');
  return paths;
}

interface CardNoteControls {
  trailing: React.ReactNode;
}
const CardButtonTrailingContext = React.createContext<CardNoteControls | null>(null);

// ============================================================
// Component Renderers
// ============================================================

function NestedMarkdown({ markdown }: { markdown: string }) {
  const onOpenFile = useContext(FileOpenerContext);
  if (!markdown) return null;
  return <MarkdownView content={markdown} compact onOpenFile={onOpenFile} />;
}

function ChildrenList({
  nodes,
  skip = 0,
  cardNoteTrailing,
}: {
  nodes: UiElementNode[];
  skip?: number;
  cardNoteTrailing?: React.ReactNode;
}) {
  const sliced = nodes.slice(skip);
  const groups: UiElementNode[][] = [];

  for (const node of sliced) {
    const last = groups[groups.length - 1];
    if (last && node.typeName === 'Button' && last[0].typeName === 'Button') {
      last.push(node);
    } else {
      groups.push([node]);
    }
  }

  let trailingAttached = false;

  return (
    <>
      {groups.map((group, gIdx) => {
        const isButtonGroup = group[0].typeName === 'Button';
        const isLastButtonGroup =
          isButtonGroup && !groups.slice(gIdx + 1).some((g) => g[0].typeName === 'Button');
        const attachHere = Boolean(cardNoteTrailing && isLastButtonGroup && !trailingAttached);
        if (attachHere) trailingAttached = true;

        if (group.length > 1 || isButtonGroup) {
          return (
            <div key={gIdx} className="oc-ui-btn-row">
              {group.map((btn, bIdx) => (
                <NodeRenderer key={bIdx} node={btn} />
              ))}
              {attachHere ? cardNoteTrailing : null}
            </div>
          );
        }

        const single = group[0];
        if (single.typeName === 'Row' && cardNoteTrailing && !trailingAttached) {
          const hasBtnInRow = childNodesOf(single).some((c) => c.typeName === 'Button');
          const laterHasBtn = groups.slice(gIdx + 1).some(
            (g) => g[0].typeName === 'Button' || (g[0].typeName === 'Row' && childNodesOf(g[0]).some((c) => c.typeName === 'Button'))
          );
          if (hasBtnInRow && !laterHasBtn) {
            trailingAttached = true;
            return (
              <CardButtonTrailingContext.Provider key={gIdx} value={{ trailing: cardNoteTrailing }}>
                <NodeRenderer node={single} />
              </CardButtonTrailingContext.Provider>
            );
          }
        }

        return <NodeRenderer key={gIdx} node={single} />;
      })}
    </>
  );
}

function StackNode({ node }: { node: UiElementNode }) {
  const children = asNodes(node.args[0]);
  return (
    <div className="oc-ui-stack">
      <ChildrenList nodes={children} />
    </div>
  );
}

function RowNode({ node }: { node: UiElementNode }) {
  const children = asNodes(node.args[0]);
  const trailingCtx = useContext(CardButtonTrailingContext);
  if (children.length === 0) return null;
  const allStats = children.every((c) => c.typeName === 'Stat');
  return (
    <div className={allStats ? 'oc-ui-stat-grid' : 'oc-ui-row'}>
      <CardButtonTrailingContext.Provider value={null}>
        {children.map((child, idx) => (
          <NodeRenderer key={idx} node={child} />
        ))}
      </CardButtonTrailingContext.Provider>
      {trailingCtx?.trailing}
    </div>
  );
}

function CardNode({ node }: { node: UiElementNode }) {
  const title = asString(node.args[0]);
  const children = asNodes(node.args[1]);
  const form = useContext(FormContext);
  const decision = form.interactive ? collectCardDecision(node, form.uniqueTitles) : null;
  const noteText = decision !== null ? form.notes.get(decision) ?? '' : '';
  const [noteOpen, setNoteOpen] = useState(noteText !== '');

  if (decision !== null && form.chosen.has(decision)) {
    const pickedButton = form.chosen.get(decision) ?? null;
    const trimmedNote = noteText.trim();
    return (
      <div className="oc-box oc-ui-answered-card">
        <div className="oc-ui-answered-row">
          <div className="oc-ui-answered-title">
            <NestedMarkdown markdown={title || decision} />
          </div>
          <span className="oc-ui-answered-pick">
            <CheckCircle2 size={15} className="oc-ui-answered-check" />
            <span>{pickedButton ?? 'Note'}</span>
          </span>
          {!form.disabled && (
            <button
              type="button"
              className="oc-ui-change-btn"
              onClick={() => form.reopen(decision)}
            >
              Change
            </button>
          )}
        </div>
        {trimmedNote ? <div className="oc-ui-answered-note">{trimmedNote}</div> : null}
      </div>
    );
  }

  // Hoist leading Badge nodes into the card header when title is present
  let headerBadgeCount = 0;
  if (title) {
    for (const child of children) {
      if (child.typeName === 'Badge') headerBadgeCount += 1;
      else break;
    }
  }

  const showNoteControls = decision !== null && !form.disabled;
  const noteControl = showNoteControls ? (
    !noteOpen ? (
      <button
        type="button"
        className="oc-ui-btn-ghost"
        aria-label="Add a note"
        title="Add a note"
        onClick={() => setNoteOpen(true)}
      >
        <StickyNote size={15} />
      </button>
    ) : (
      <button
        type="button"
        className="oc-ui-btn-ghost"
        disabled={!noteText.trim()}
        onClick={() => form.answerWithNote(decision)}
      >
        Answer with note only
      </button>
    )
  ) : null;

  return (
    <div className="oc-box oc-ui-card">
      {title ? (
        <div className="oc-ui-card-head">
          <div className="oc-ui-card-title">
            <NestedMarkdown markdown={title} />
          </div>
          {headerBadgeCount > 0 ? (
            <div className="oc-ui-card-badges">
              {children.slice(0, headerBadgeCount).map((badge, idx) => (
                <NodeRenderer key={idx} node={badge} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      <InCardContext.Provider value={true}>
        <CardTitleContext.Provider value={title}>
          <ChildrenList nodes={children} skip={headerBadgeCount} cardNoteTrailing={noteControl} />
          {showNoteControls && noteOpen ? (
            <textarea
              className="field-input"
              rows={2}
              value={noteText}
              placeholder="Add an optional note..."
              aria-label="Decision note"
              onChange={(e) => form.setNote(decision, e.target.value)}
            />
          ) : null}
        </CardTitleContext.Provider>
      </InCardContext.Provider>
    </div>
  );
}

function TabsNode({ node }: { node: UiElementNode }) {
  const tabs = asNodes(node.args[0]).filter((n) => n.typeName === 'Tab');
  const [activeIdx, setActiveIdx] = useState(0);
  if (tabs.length === 0) return null;
  const safeIdx = activeIdx < tabs.length ? activeIdx : 0;
  const current = tabs[safeIdx];
  const currentChildren = asNodes(current.args[1]);

  return (
    <div className="oc-ui-tabs">
      <div className="oc-ui-tab-strip" role="tablist">
        {tabs.map((tab, idx) => {
          const label = asString(tab.args[0], `Tab ${idx + 1}`);
          const active = idx === safeIdx;
          return (
            <button
              key={idx}
              type="button"
              role="tab"
              aria-selected={active}
              className={`oc-ui-tab-btn${active ? ' active' : ''}`}
              onClick={() => setActiveIdx(idx)}
            >
              {label}
            </button>
          );
        })}
      </div>
      <div className="oc-box oc-ui-tab-panel" role="tabpanel">
        <InCardContext.Provider value={true}>
          <ChildrenList nodes={currentChildren} />
        </InCardContext.Provider>
      </div>
    </div>
  );
}

function DetailsNode({ node }: { node: UiElementNode }) {
  const persistence = useContext(UiPersistenceContext);
  const title = asString(node.args[0]);
  const children = asNodes(node.args[1]);
  const itemKey = persistence
    ? `${persistence.prefix}:details:${persistence.detailsPaths.get(node) ?? title}`
    : '';
  const [open, setOpen] = useTimelineExpanded(persistence?.sessionId, itemKey);
  if (children.length === 0) return null;
  if (!persistence) {
    return (
      <details className="oc-ui-details">
        <summary>
          <ChevronRight size={15} className="oc-ui-details-chevron" />
          <span>{title}</span>
        </summary>
        <div className="oc-ui-details-body">
          <ChildrenList nodes={children} />
        </div>
      </details>
    );
  }
  return (
    <details
      className="oc-ui-details"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>
        <ChevronRight size={15} className="oc-ui-details-chevron" />
        <span>{title}</span>
      </summary>
      <div className="oc-ui-details-body">
        <ChildrenList nodes={children} />
      </div>
    </details>
  );
}

function TextNode({ node }: { node: UiElementNode }) {
  const markdown = asString(node.args[0]);
  return <NestedMarkdown markdown={markdown} />;
}

function BadgeNode({ node }: { node: UiElementNode }) {
  const label = asString(node.args[0]);
  const tone = asTone(node.args[1], 'neutral');
  if (!label) return null;
  return (
    <span className="oc-badge" data-tone={tone !== 'neutral' ? tone : undefined}>
      {label}
    </span>
  );
}

function CalloutNode({ node }: { node: UiElementNode }) {
  const markdown = asString(node.args[0]);
  const tone = asTone(node.args[1], 'neutral');
  const title = asOptionalString(node.args[2]);
  const isBanner = tone === 'warning' || tone === 'error';

  const IconComp =
    tone === 'error'
      ? AlertCircle
      : tone === 'warning'
        ? AlertTriangle
        : tone === 'success'
          ? CheckCircle2
          : Info;

  return (
    <div className="oc-ui-callout" data-tone={tone} data-banner={isBanner ? 'true' : undefined}>
      <IconComp size={16} className="oc-ui-callout-icon" />
      <div className="oc-ui-callout-body">
        {title ? <div className="oc-ui-callout-title">{title}</div> : null}
        <NestedMarkdown markdown={markdown} />
      </div>
    </div>
  );
}

function KeyValueNode({ node }: { node: UiElementNode }) {
  const rawItems = Array.isArray(node.args[0]) ? node.args[0] : [];
  const items = rawItems
    .map((entry) => asObject(entry))
    .filter((obj): obj is { [k: string]: UiValue } => obj !== null && 'label' in obj && 'value' in obj);

  if (items.length === 0) return null;
  return (
    <dl className="oc-ui-kv">
      {items.map((item, idx) => (
        <React.Fragment key={idx}>
          <dt className="oc-ui-kv-term">
            <span>{asString(item.label)}</span>
            <span aria-hidden className="oc-ui-kv-leader" />
          </dt>
          <dd className="oc-ui-kv-val">
            <span aria-hidden className="oc-ui-kv-leader" />
            <span className="oc-ui-kv-text">
              {typeof item.value === 'number' ? displayValue(item.value) : asString(item.value)}
            </span>
          </dd>
        </React.Fragment>
      ))}
    </dl>
  );
}

function TableNode({ node }: { node: UiElementNode }) {
  const columns = asStringArray(node.args[0]);
  const rawRows = Array.isArray(node.args[1]) ? node.args[1] : [];
  const inCard = useContext(InCardContext);
  if (columns.length === 0) return null;

  const rows = rawRows.filter((row): row is UiValue[] => Array.isArray(row));
  const numericCols = columns.map(
    (_, colIdx) => rows.length > 0 && rows.every((row) => typeof row[colIdx] === 'number')
  );

  return (
    <div className="oc-table-wrap" data-in-card={inCard ? 'true' : undefined}>
      <table className="oc-table">
        <thead>
          <tr>
            {columns.map((col, idx) => (
              <th key={idx} className={numericCols[idx] ? 'is-num' : undefined}>
                {col}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rIdx) => (
            <tr key={rIdx}>
              {columns.map((_, cIdx) => {
                const cell = row[cIdx];
                const text =
                  typeof cell === 'number'
                    ? formatNumber(cell)
                    : cell === undefined || cell === null
                      ? ''
                      : asString(cell);
                return (
                  <td key={cIdx} className={numericCols[cIdx] ? 'is-num' : undefined}>
                    {text}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function StatNode({ node }: { node: UiElementNode }) {
  const label = asString(node.args[0]);
  const rawValue = node.args[1];
  const delta = asOptionalString(node.args[2]);
  const tone = asTone(node.args[3], 'neutral');

  const dir = delta ? (/^\+/.test(delta) ? 'up' : /^[-\u2212]/.test(delta) ? 'down' : null) : null;
  const formattedVal = typeof rawValue === 'number' ? formatNumber(rawValue) : asString(rawValue);

  return (
    <div className="oc-box oc-ui-stat">
      <span className="oc-ui-stat-label">{label}</span>
      <span className="oc-ui-stat-value">{formattedVal}</span>
      {delta ? (
        <span className="oc-badge" data-tone={tone !== 'neutral' ? tone : undefined}>
          {dir === 'up' ? <ArrowUp size={12} /> : dir === 'down' ? <ArrowDown size={12} /> : null}
          <span>{dir ? delta.slice(1) : delta}</span>
        </span>
      ) : null}
    </div>
  );
}

function ProgressNode({ node }: { node: UiElementNode }) {
  const label = asString(node.args[0]);
  const val = asNumber(node.args[1]) ?? 0;
  const maxArg = asNumber(node.args[2]);
  const max = maxArg !== undefined && maxArg > 0 ? maxArg : 100;

  const share = Math.max(0, Math.min(1, val / max));
  const done = share >= 1;
  const percent = done ? 100 : Math.max(0, Math.min(99, Math.floor((val * 100) / max)));

  return (
    <div className="oc-ui-progress">
      <div className="oc-ui-progress-head">
        <span>{label}</span>
        <span className="oc-ui-progress-meta">
          {max !== 100 ? (
            <span className="oc-ui-progress-count">
              {formatNumber(val)} / {formatNumber(max)}
            </span>
          ) : null}
          <span className={`oc-ui-progress-pct${done ? ' is-done' : ''}`}>
            {done ? <Check size={13} /> : null}
            <span>{percent}%</span>
          </span>
        </span>
      </div>
      <div
        className="oc-track oc-ui-progress-track"
        role="progressbar"
        aria-valuenow={val}
        aria-valuemax={max}
        aria-label={label}
      >
        <div
          className="oc-ui-progress-fill"
          style={{
            width: `${share * 100}%`,
            background: done ? 'var(--status-success)' : seriesColor(0),
          }}
        />
      </div>
    </div>
  );
}

type StepStatus = 'done' | 'current' | 'todo' | 'blocked' | undefined;

interface StepItem {
  title: string;
  markdown?: string;
  status?: StepStatus;
}

function StepMark({ status, index }: { status: StepStatus; index: number }) {
  if (status === 'done') {
    return (
      <span className="oc-ui-step-mark is-done">
        <Check size={11} strokeWidth={2.5} />
      </span>
    );
  }
  if (status === 'blocked') {
    return <span className="oc-ui-step-mark is-blocked">!</span>;
  }
  if (status === 'current') {
    return (
      <span className="oc-ui-step-mark is-current">
        <span className="oc-ui-step-mark-dot" />
      </span>
    );
  }
  return (
    <span className={`oc-ui-step-mark ${status === 'todo' ? 'is-todo' : 'is-static'}`}>
      {index + 1}
    </span>
  );
}

function StepsNode({ node }: { node: UiElementNode }) {
  const rawItems = Array.isArray(node.args[0]) ? node.args[0] : [];
  const items: StepItem[] = rawItems
    .map((entry) => asObject(entry))
    .filter((obj): obj is { [k: string]: UiValue } => obj !== null && typeof obj.title === 'string')
    .map((obj) => {
      const s = asOptionalString(obj.status);
      const status: StepStatus =
        s === 'done' || s === 'current' || s === 'todo' || s === 'blocked' ? s : undefined;
      return {
        title: asString(obj.title),
        markdown: asOptionalString(obj.markdown),
        status,
      };
    });

  const direction = asOptionalString(node.args[1]) === 'row' ? 'row' : 'column';
  const containerRef = useRef<HTMLDivElement>(null);
  const [fitsRow, setFitsRow] = useState(true);

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || direction !== 'row' || items.length === 0) return;
    const check = () => {
      setFitsRow(el.clientWidth >= items.length * 112);
    };
    check();
    const obs = new ResizeObserver(check);
    obs.observe(el);
    return () => obs.disconnect();
  }, [direction, items.length]);

  if (items.length === 0) return null;

  const isRow = direction === 'row' && fitsRow;

  return (
    <div ref={containerRef} className="oc-ui-steps">
      {isRow ? (
        <div
          className="oc-ui-steps-row"
          role="list"
          style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }}
        >
          {items.map((item, idx) => (
            <div key={idx} className="oc-ui-step-row-item" role="listitem">
              <div className="oc-ui-step-row-top">
                <StepMark status={item.status} index={idx} />
                {idx < items.length - 1 ? (
                  <span className={`oc-ui-step-line-h${item.status === 'done' ? ' is-done' : ''}`} />
                ) : null}
              </div>
              <div className="oc-ui-step-text">
                <div className={`oc-ui-step-title${item.status ? ` is-${item.status}` : ''}`}>
                  {item.title}
                </div>
                {item.markdown ? (
                  <div className="oc-ui-step-desc">
                    <NestedMarkdown markdown={item.markdown} />
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="oc-ui-steps-col" role="list">
          {items.map((item, idx) => (
            <div key={idx} className="oc-ui-step-col-item" role="listitem">
              <div className="oc-ui-step-rail">
                <StepMark status={item.status} index={idx} />
                {idx < items.length - 1 ? (
                  <span className={`oc-ui-step-line-v${item.status === 'done' ? ' is-done' : ''}`} />
                ) : null}
              </div>
              <div className="oc-ui-step-col-body">
                <div className={`oc-ui-step-title${item.status ? ` is-${item.status}` : ''}`}>
                  {item.title}
                </div>
                {item.markdown ? (
                  <div className="oc-ui-step-desc">
                    <NestedMarkdown markdown={item.markdown} />
                  </div>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface ParsedSeries {
  name: string;
  values: Array<number | null>;
}

function parseSeriesNodes(val: UiValue | undefined): ParsedSeries[] {
  return asNodes(val)
    .filter((n) => n.typeName === 'Series')
    .map((n) => ({
      name: asString(n.args[0], 'Series'),
      values: Array.isArray(n.args[1])
        ? n.args[1].map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : null))
        : [],
    }));
}

function BarChartNode({ node }: { node: UiElementNode }) {
  const labels = asStringArray(node.args[0]);
  const series = parseSeriesNodes(node.args[1]);
  const unit = asOptionalString(node.args[2]);
  const whole = asBoolean(node.args[3], false);
  const inCard = useContext(InCardContext);

  const points = series.flatMap((s) => s.values.filter((v): v is number => v !== null));
  if (labels.length === 0 || points.length === 0) return null;

  const ticks = axisTicks(0, Math.max(0, ...points));
  const scale = ticks[ticks.length - 1] || 1;
  const single = series.length === 1;
  const largest = Math.max(...points);
  const smallest = Math.min(...points);
  const sum = points.reduce((acc, v) => acc + v, 0);
  const total = whole && single && smallest >= 0 && sum > 0 ? sum : null;
  const average = sum / points.length;
  const avgRounded = Math.abs(average) >= 1000 ? Math.round(average) : Number(average.toPrecision(4));

  const strength = (pt: number) =>
    largest === smallest ? 100 : Math.round(32 + (68 * (pt - smallest)) / (largest - smallest));

  const formatShare = (share: number) =>
    share > 0 && share < 0.005 ? '<1%' : `${Math.round(share * 100)}%`;

  const renderStat = (statLabel: string, statVal: number) => (
    <div className="oc-ui-chart-stat">
      <span className="oc-ui-chart-stat-label">{statLabel}</span>
      <span className="oc-ui-chart-stat-val">
        {unitLeads(unit) ? unit : null}
        {formatNumber(statVal)}
        {!unitLeads(unit) && unit ? <span className="oc-ui-chart-unit">{unitSuffix(unit)}</span> : null}
      </span>
    </div>
  );

  return (
    <div className={`${inCard ? '' : 'oc-box '}oc-ui-barchart`}>
      {single ? (
        <div className="oc-ui-chart-summary">
          {total !== null ? (
            <>
              {renderStat('Total', total)}
              {renderStat('Largest', largest)}
            </>
          ) : (
            <>
              {renderStat('Largest', largest)}
              {renderStat('Average', avgRounded)}
            </>
          )}
        </div>
      ) : (
        <div className="oc-ui-chart-legend">
          {series.map((item, idx) => (
            <span key={idx} className="oc-ui-legend-item" style={{ cursor: 'default' }}>
              <span className="oc-dot" style={{ background: seriesColor(idx) }} />
              <span>{item.name}</span>
            </span>
          ))}
        </div>
      )}

      <div className="oc-ui-bar-list">
        {labels.map((label, lIdx) => {
          const vals = series.map((s) => s.values[lIdx] ?? null);
          const isTop = single && vals[0] === largest;
          return (
            <div key={lIdx} className="oc-ui-bar-row">
              <div className="oc-ui-bar-meta">
                <span className={`oc-ui-bar-label${isTop ? ' is-top' : ''}`} title={label}>
                  {label}
                </span>
                <span className="oc-ui-bar-vals">
                  {vals.map((pt, sIdx) => (
                    <span
                      key={sIdx}
                      style={single ? undefined : { color: seriesColor(sIdx) }}
                    >
                      {pt === null ? '–' : formatWithUnit(pt, unit)}
                    </span>
                  ))}
                  {total !== null && vals[0] !== null ? (
                    <span className="oc-ui-bar-share">{formatShare(vals[0] / total)}</span>
                  ) : null}
                </span>
              </div>
              {vals.map((pt, sIdx) => (
                <div key={sIdx} className="oc-track oc-ui-bar-track">
                  {pt !== null ? (
                    <div
                      className="oc-ui-bar-fill"
                      style={{
                        width: `${total === null ? Math.max(0, Math.min(1, pt / scale)) * 100 : (pt / total) * 100}%`,
                        background: single
                          ? `color-mix(in srgb, ${seriesColor(0)} ${strength(pt)}%, transparent)`
                          : seriesColor(sIdx),
                      }}
                    />
                  ) : null}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function segmentsOf(values: Array<number | null>): Array<Array<{ index: number; point: number }>> {
  const segments: Array<Array<{ index: number; point: number }>> = [];
  let current: Array<{ index: number; point: number }> = [];
  values.forEach((point, index) => {
    if (point === null) {
      if (current.length > 0) segments.push(current);
      current = [];
    } else {
      current.push({ index, point });
    }
  });
  if (current.length > 0) segments.push(current);
  return segments;
}

function LineChartNode({ node }: { node: UiElementNode }) {
  const labels = asStringArray(node.args[0]);
  const series = parseSeriesNodes(node.args[1]);
  const unit = asOptionalString(node.args[2]);
  const inCard = useContext(InCardContext);

  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [hoveredSeries, setHoveredSeries] = useState<number | null>(null);
  const [pinnedSeries, setPinnedSeries] = useState<number | null>(null);
  const gradientId = `oc-area-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;

  const points = series.flatMap((s) => s.values.slice(0, labels.length).filter((v): v is number => v !== null));
  if (labels.length === 0 || points.length === 0) return null;

  const isArea = series.length === 1;
  const ticks = isArea
    ? axisTicks(Math.min(...points), Math.max(...points))
    : axisTicks(Math.min(0, ...points), Math.max(0, ...points));

  const low = ticks[0];
  const span = ticks[ticks.length - 1] - low || 1;
  const width = 600;
  const height = 140;

  const xShare = (idx: number) => (labels.length < 2 ? 0.5 : idx / (labels.length - 1));
  const yShare = (pt: number) => 1 - (pt - low) / span;

  const focusedSeries =
    (hoveredSeries !== null && hoveredSeries < series.length ? hoveredSeries : null) ??
    (pinnedSeries !== null && pinnedSeries < series.length ? pinnedSeries : null);
  const isDimmed = (sIdx: number) => !isArea && focusedSeries !== null && focusedSeries !== sIdx;

  // Single-series headline stats
  const firstIdx = isArea ? series[0].values.slice(0, labels.length).findIndex((v) => v !== null) : -1;
  let lastPt: { index: number; point: number } | null = null;
  if (isArea) {
    const vals = series[0].values.slice(0, labels.length);
    for (let k = vals.length - 1; k >= 0; k -= 1) {
      const v = vals[k];
      if (v !== null && v !== undefined) {
        lastPt = { index: k, point: v };
        break;
      }
    }
  }
  const startVal = firstIdx >= 0 ? series[0].values[firstIdx] ?? 0 : 0;
  const changePct =
    lastPt && firstIdx >= 0 && startVal !== 0 && lastPt.index !== firstIdx
      ? ((lastPt.point - startVal) / Math.abs(startVal)) * 100
      : null;

  const xStep = Math.max(1, Math.ceil((labels.length - 1) / 5));
  const axisLabels = labels
    .map((label, index) => ({ label, index }))
    .filter(({ index }) => index % xStep === 0 || index === labels.length - 1);

  const activeHover = hoveredIdx !== null && hoveredIdx < labels.length ? hoveredIdx : null;
  const hoverShare = activeHover === null ? 0 : xShare(activeHover);

  const handlePointer = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || labels.length === 0) return;
    const share = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setHoveredIdx(labels.length < 2 ? 0 : Math.round(share * (labels.length - 1)));
  };

  const tickLabel = (tick: number) =>
    !isArea && tick === ticks[ticks.length - 1] ? formatWithUnit(tick, unit) : formatNumber(tick);

  return (
    <div className={`${inCard ? '' : 'oc-box '}oc-ui-linechart`} dir="ltr">
      {isArea && lastPt ? (
        <div className="oc-ui-line-headline">
          <span className="oc-ui-line-latest">
            {unitLeads(unit) ? unit : null}
            {formatNumber(lastPt.point)}
            {!unitLeads(unit) && unit ? <span className="oc-ui-chart-unit">{unitSuffix(unit)}</span> : null}
          </span>
          {changePct !== null ? (
            <span className="oc-ui-line-change">
              {changePct > 0 ? '+' : ''}
              {formatNumber(Math.round(changePct))}% since {labels[firstIdx]}
            </span>
          ) : null}
        </div>
      ) : !isArea ? (
        <div className="oc-ui-chart-legend">
          {series.map((item, sIdx) => (
            <button
              key={sIdx}
              type="button"
              aria-pressed={pinnedSeries === sIdx}
              className={`oc-ui-legend-item${isDimmed(sIdx) ? ' is-dim' : ''}${focusedSeries === sIdx ? ' is-active' : ''}`}
              onPointerEnter={() => setHoveredSeries(sIdx)}
              onPointerLeave={() => setHoveredSeries(null)}
              onClick={() => setPinnedSeries((cur) => (cur === sIdx ? null : sIdx))}
            >
              <span className="oc-dot" style={{ background: seriesColor(sIdx) }} />
              <span>{item.name}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div className="oc-ui-line-grid">
        <div className="oc-ui-y-axis">
          {ticks.map((tick) => (
            <span key={`s-${tick}`} className="oc-ui-y-tick-sizer" aria-hidden>
              {tickLabel(tick)}
            </span>
          ))}
          {ticks.map((tick) => (
            <span key={tick} className="oc-ui-y-tick" style={{ top: `${yShare(tick) * 100}%` }}>
              {tickLabel(tick)}
            </span>
          ))}
        </div>

        <div
          className="oc-ui-plot"
          onPointerMove={handlePointer}
          onPointerDown={handlePointer}
          onPointerLeave={() => setHoveredIdx(null)}
        >
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="oc-ui-plot-svg"
            preserveAspectRatio="none"
            aria-hidden
          >
            {ticks.map((tick) => (
              <line
                key={tick}
                x1={0}
                x2={width}
                y1={yShare(tick) * height}
                y2={yShare(tick) * height}
                stroke="var(--border-subtle)"
                strokeWidth={1}
                strokeOpacity={tick === 0 && !isArea ? 1 : 0.7}
                vectorEffect="non-scaling-stroke"
              />
            ))}

            {isArea ? (
              <>
                <defs>
                  <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
                    <stop offset="0%" stopColor={seriesColor(0)} stopOpacity={0.28} />
                    <stop offset="100%" stopColor={seriesColor(0)} stopOpacity={0} />
                  </linearGradient>
                </defs>
                {segmentsOf(series[0].values.slice(0, labels.length)).map((seg, segIdx) => (
                  <polygon
                    key={segIdx}
                    fill={`url(#${gradientId})`}
                    points={[
                      `${xShare(seg[0].index) * width},${height}`,
                      ...seg.map(({ index, point }) => `${xShare(index) * width},${yShare(point) * height}`),
                      `${xShare(seg[seg.length - 1].index) * width},${height}`,
                    ].join(' ')}
                  />
                ))}
              </>
            ) : null}

            {activeHover !== null ? (
              <line
                x1={hoverShare * width}
                x2={hoverShare * width}
                y1={0}
                y2={height}
                stroke="var(--text-muted)"
                strokeWidth={1}
                strokeOpacity={0.65}
                vectorEffect="non-scaling-stroke"
              />
            ) : null}

            {series.map((item, sIdx) => (
              <g
                key={sIdx}
                opacity={isDimmed(sIdx) ? 0.16 : 1}
                onPointerEnter={isArea ? undefined : () => setHoveredSeries(sIdx)}
                onPointerLeave={isArea ? undefined : () => setHoveredSeries(null)}
              >
                {segmentsOf(item.values.slice(0, labels.length)).map((seg, segIdx) => {
                  const pts = seg
                    .map(({ index, point }) => `${xShare(index) * width},${yShare(point) * height}`)
                    .join(' ');
                  return (
                    <React.Fragment key={segIdx}>
                      {!isArea ? (
                        <polyline
                          fill="none"
                          stroke="transparent"
                          strokeWidth={14}
                          vectorEffect="non-scaling-stroke"
                          points={pts}
                        />
                      ) : null}
                      <polyline
                        fill="none"
                        stroke={seriesColor(sIdx)}
                        strokeWidth={isArea ? 2.5 : 2}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        vectorEffect="non-scaling-stroke"
                        points={pts}
                      />
                    </React.Fragment>
                  );
                })}
              </g>
            ))}
          </svg>

          {series.map((item, sIdx) =>
            item.values.slice(0, labels.length).map((pt, idx) => {
              if (pt === null) return null;
              const alone = (item.values[idx - 1] ?? null) === null && (item.values[idx + 1] ?? null) === null;
              const isEnd = isArea && lastPt?.index === idx;
              const dotted = labels.length <= 12;
              if (!dotted && !alone && !isEnd && activeHover !== idx) return null;
              const size = activeHover === idx || isEnd ? 9 : 6;
              return (
                <span
                  key={`${sIdx}-${idx}`}
                  className="oc-ui-plot-dot"
                  style={{
                    width: size,
                    height: size,
                    opacity: isDimmed(sIdx) ? 0.16 : 1,
                    left: `${xShare(idx) * 100}%`,
                    top: `${yShare(pt) * 100}%`,
                    background: seriesColor(sIdx),
                    boxShadow: activeHover === idx || isEnd ? '0 0 0 2px var(--bg-surface)' : undefined,
                  }}
                />
              );
            })
          )}

          {isArea && lastPt && activeHover === null ? (
            <span
              className="oc-ui-plot-end-label"
              style={{
                left: `${xShare(lastPt.index) * 100}%`,
                top: `${yShare(lastPt.point) * 100}%`,
                transform: `translate(${xShare(lastPt.index) > 0.88 ? '-100%' : '-50%'}, ${yShare(lastPt.point) < 0.22 ? '8px' : 'calc(-100% - 8px)'})`,
              }}
            >
              {formatWithUnit(lastPt.point, unit)}
            </span>
          ) : null}

          {activeHover !== null ? (
            <div
              className="oc-ui-tooltip"
              style={{
                left: `${hoverShare * 100}%`,
                transform: hoverShare > 0.5 ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)',
              }}
            >
              <strong>{labels[activeHover]}</strong>
              {series.map((item, sIdx) => {
                const pt = item.values[activeHover];
                return (
                  <span
                    key={sIdx}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      opacity: isDimmed(sIdx) ? 0.4 : 1,
                    }}
                  >
                    <span className="oc-dot" style={{ background: seriesColor(sIdx) }} />
                    {!isArea ? <span style={{ color: 'var(--text-secondary)' }}>{item.name}</span> : null}
                    <span style={{ marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' }}>
                      {pt === null || pt === undefined ? '–' : formatWithUnit(pt, unit)}
                    </span>
                  </span>
                );
              })}
            </div>
          ) : null}
        </div>

        <span />
        <div className="oc-ui-x-axis">
          {axisLabels.map(({ label, index }) => {
            const tx = index === 0 ? '0%' : index === labels.length - 1 ? '-100%' : '-50%';
            return (
              <span
                key={index}
                className="oc-ui-x-tick"
                style={{ left: `${xShare(index) * 100}%`, transform: `translateX(${tx})` }}
              >
                {label}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function ChoiceNode({ node }: { node: UiElementNode }) {
  const name = asString(node.args[0]);
  const rawOptions = Array.isArray(node.args[1]) ? node.args[1] : [];
  const label = asOptionalString(node.args[2]);
  const multiple = asBoolean(node.args[3], false);
  const form = useContext(FormContext);

  const options = rawOptions
    .map((entry) => {
      if (typeof entry === 'string') return { label: entry, description: undefined };
      const obj = asObject(entry);
      if (obj && typeof obj.label === 'string') {
        return { label: obj.label, description: asOptionalString(obj.description) };
      }
      return null;
    })
    .filter((o): o is { label: string; description: string | undefined } => o !== null);

  if (!name || options.length === 0) return null;

  const current = form.values[name];
  const chosen = Array.isArray(current) ? current : current ? [current] : [];

  const toggle = (opt: string) => {
    if (form.disabled) return;
    if (!multiple) {
      form.setValue(name, opt);
      return;
    }
    form.setValue(
      name,
      chosen.includes(opt) ? chosen.filter((c) => c !== opt) : [...chosen, opt]
    );
  };

  return (
    <div className="oc-ui-choice">
      {label ? <span className="oc-ui-field-label">{label}</span> : null}
      <div
        className="oc-ui-choice-list"
        role={multiple ? 'group' : 'radiogroup'}
        aria-label={label || name}
      >
        {options.map((opt) => {
          const selected = chosen.includes(opt.label);
          return (
            <label
              key={opt.label}
              className={`oc-ui-choice-opt${form.disabled ? ' is-disabled' : ''}`}
            >
              <span className={`oc-ui-choice-row${selected ? ' is-selected' : ''}`}>
                <input
                  type={multiple ? 'checkbox' : 'radio'}
                  name={multiple ? undefined : `oc-choice-${name}`}
                  checked={selected}
                  disabled={form.disabled}
                  onChange={() => toggle(opt.label)}
                />
                <span>{opt.label}</span>
              </span>
              {opt.description ? (
                <span className="oc-ui-choice-desc">{opt.description}</span>
              ) : null}
            </label>
          );
        })}
      </div>
    </div>
  );
}

function InputNode({ node }: { node: UiElementNode }) {
  const name = asString(node.args[0]);
  const label = asOptionalString(node.args[1]);
  const placeholder = asOptionalString(node.args[2]);
  const multiline = asBoolean(node.args[3], false);
  const form = useContext(FormContext);
  if (!name) return null;

  const current = form.values[name];
  const text = Array.isArray(current) ? current.join(', ') : current ?? '';

  return (
    <label className="oc-ui-input-wrap">
      {label ? <span className="oc-ui-field-label">{label}</span> : null}
      {multiline ? (
        <textarea
          className="field-input"
          rows={2}
          value={text}
          placeholder={placeholder}
          disabled={form.disabled}
          onChange={(e) => form.setValue(name, e.target.value)}
        />
      ) : (
        <input
          type="text"
          className="field-input"
          value={text}
          placeholder={placeholder}
          disabled={form.disabled}
          onChange={(e) => form.setValue(name, e.target.value)}
        />
      )}
    </label>
  );
}

function SliderNode({ node }: { node: UiElementNode }) {
  const name = asString(node.args[0]);
  const min = asNumber(node.args[1]) ?? 0;
  const max = asNumber(node.args[2]) ?? 100;
  const label = asOptionalString(node.args[3]);
  const step = asNumber(node.args[4]) ?? 1;
  const initialVal = asNumber(node.args[5]);
  const unit = asOptionalString(node.args[6]);
  const form = useContext(FormContext);

  if (!name || max <= min) return null;
  const stored = Number(form.values[name]);
  const current = Number.isFinite(stored) ? stored : sliderStart(min, max, step, initialVal);

  return (
    <label className="oc-ui-slider">
      <span className="oc-ui-slider-head">
        <span className="oc-ui-field-label">{label || name}</span>
        <span className="oc-ui-slider-val">{formatWithUnit(current, unit)}</span>
      </span>
      <input
        type="range"
        className="oc-ui-slider-range"
        min={min}
        max={max}
        step={step > 0 ? step : 1}
        value={current}
        disabled={form.disabled}
        onChange={(e) => form.setValue(name, e.target.value)}
      />
      <span className="oc-ui-slider-bounds">
        <span>{formatWithUnit(min, unit)}</span>
        <span>{formatWithUnit(max, unit)}</span>
      </span>
    </label>
  );
}

function DateInputNode({ node }: { node: UiElementNode }) {
  const name = asString(node.args[0]);
  const label = asOptionalString(node.args[1]);
  const withTime = asBoolean(node.args[2], false);
  const form = useContext(FormContext);
  if (!name) return null;

  const current = form.values[name];
  const val = Array.isArray(current) ? '' : current ?? '';

  return (
    <label className="oc-ui-date">
      {label ? <span className="oc-ui-field-label">{label}</span> : null}
      <input
        type={withTime ? 'datetime-local' : 'date'}
        className="field-input"
        value={val}
        disabled={form.disabled}
        onChange={(e) => form.setValue(name, e.target.value)}
      />
    </label>
  );
}

function ButtonNode({ node }: { node: UiElementNode }) {
  const label = asString(node.args[0]);
  const variant = asOptionalString(node.args[1]);
  const valueArg = asOptionalString(node.args[2]);
  const form = useContext(FormContext);
  const cardTitle = useContext(CardTitleContext);

  if (!label) return null;
  const decisionKey = decisionOf(form.uniqueTitles, cardTitle, valueArg);
  const isChosen = form.chosen.get(decisionKey) === label;
  const isRecommended = variant === 'primary' && !form.chosen.has(decisionKey);

  return (
    <button
      type="button"
      className={`oc-ui-btn${isChosen ? ' is-chosen' : isRecommended ? ' is-primary' : ''}`}
      aria-pressed={isChosen}
      disabled={form.disabled}
      onClick={() => form.press(label, decisionKey)}
    >
      {isChosen ? <Check size={14} /> : null}
      <span>{label}</span>
    </button>
  );
}

function NodeRenderer({ node }: { node: UiElementNode }) {
  switch (node.typeName) {
    case 'Stack':
      return <StackNode node={node} />;
    case 'Row':
      return <RowNode node={node} />;
    case 'Card':
      return <CardNode node={node} />;
    case 'Tabs':
      return <TabsNode node={node} />;
    case 'Details':
      return <DetailsNode node={node} />;
    case 'Text':
      return <TextNode node={node} />;
    case 'Badge':
      return <BadgeNode node={node} />;
    case 'Callout':
      return <CalloutNode node={node} />;
    case 'KeyValue':
      return <KeyValueNode node={node} />;
    case 'Table':
      return <TableNode node={node} />;
    case 'Stat':
      return <StatNode node={node} />;
    case 'Progress':
      return <ProgressNode node={node} />;
    case 'Steps':
      return <StepsNode node={node} />;
    case 'BarChart':
      return <BarChartNode node={node} />;
    case 'LineChart':
      return <LineChartNode node={node} />;
    case 'Choice':
      return <ChoiceNode node={node} />;
    case 'Input':
      return <InputNode node={node} />;
    case 'Slider':
      return <SliderNode node={node} />;
    case 'DateInput':
      return <DateInputNode node={node} />;
    case 'Button':
      return <ButtonNode node={node} />;
    default:
      return null;
  }
}

// ============================================================
// Answer Formatting & Top-level UiBlock
// ============================================================

function formatAnswerSummary(
  decisions: string[],
  chosen: ReadonlyMap<string, string | null>,
  notes: ReadonlyMap<string, string>,
  fields: FieldMeta[],
  values: Record<string, FieldValue>
): { summary: string; data: Record<string, unknown> } {
  const lines = ['The user answered the UI block in your previous reply:'];
  const picks: Array<{ button?: string; value?: string; note?: string }> = [];
  const skipped: string[] = [];

  for (const decision of decisions) {
    const button = chosen.get(decision) ?? undefined;
    const note = notes.get(decision)?.trim() || undefined;
    if (button || note) {
      picks.push({ ...(button ? { button } : {}), ...(decision ? { value: decision } : {}), ...(note ? { note } : {}) });
      const answerText = button ?? 'note only';
      lines.push(decision ? `- ${decision}: ${answerText}` : `- ${answerText}`);
      if (note) lines.push(`  Their note: ${note}`);
    } else {
      skipped.push(decision);
    }
  }

  for (const field of fields) {
    const val = values[field.name];
    const text = Array.isArray(val) ? val.join(', ') : val?.trim();
    if (text) {
      lines.push(/[?:]$/.test(field.label) ? `- ${field.label} ${text}` : `- ${field.label}: ${text}`);
    }
  }

  if (skipped.length > 0) {
    lines.push(`Skipped: ${skipped.map((d) => d || 'untitled decision').join(', ')}.`);
  }

  return {
    summary: lines.join('\n'),
    data: { picks, values, skipped },
  };
}

export const UiBlock = React.memo(function UiBlock({
  source,
  interactive = true,
  streaming = false,
  onSubmitAnswer,
  onOpenFile,
  persistenceSessionId,
  persistencePrefix,
}: UiBlockProps) {
  useInsertionEffect(injectKitStyles, []);

  const parsed = useMemo(() => parseOpenUiLang(source, { streaming }), [source, streaming]);
  const root = parsed.kind === 'ready' || parsed.kind === 'streaming' ? parsed.root : null;

  const persistenceContext = useMemo<UiPersistenceValue | null>(
    () =>
      persistenceSessionId && root
        ? {
            sessionId: persistenceSessionId,
            prefix: persistencePrefix ?? 'ui',
            detailsPaths: collectDetailsPaths(root),
          }
        : null,
    [persistenceSessionId, persistencePrefix, root],
  );

  const fields = useMemo(() => (root ? collectFields(root) : []), [root]);
  const uniqueTitles = useMemo(() => (root ? collectUniqueCardTitles(root) : new Set<string>()), [root]);
  const decisions = useMemo(() => (root ? collectAllDecisions(root, uniqueTitles) : []), [root, uniqueTitles]);

  const [values, setValues] = useState<Record<string, FieldValue>>({});
  const [chosen, setChosen] = useState<Map<string, string | null>>(() => new Map());
  const [notes, setNotes] = useState<Map<string, string>>(() => new Map());
  const [sent, setSent] = useState(false);

  const mergedValues = useMemo<Record<string, FieldValue>>(() => {
    const base: Record<string, FieldValue> = {};
    for (const f of fields) {
      if (f.initial !== undefined) base[f.name] = f.initial;
    }
    return { ...base, ...values };
  }, [fields, values]);

  const canAnswer = interactive && !streaming && Boolean(onSubmitAnswer) && !sent;
  const disabled = !canAnswer;

  const submitAll = useCallback(
    (nextChosen: Map<string, string | null>, nextNotes: Map<string, string>) => {
      if (!onSubmitAnswer || sent) return;
      const { summary, data } = formatAnswerSummary(decisions, nextChosen, nextNotes, fields, mergedValues);
      setSent(true);
      onSubmitAnswer(summary, data);
    },
    [onSubmitAnswer, sent, decisions, fields, mergedValues]
  );

  const formContext = useMemo<FormContextValue>(
    () => ({
      values: mergedValues,
      disabled,
      chosen,
      notes,
      uniqueTitles,
      interactive,
      setValue: (name, val) => setValues((prev) => ({ ...prev, [name]: val })),
      setNote: (decision, text) =>
        setNotes((prev) => {
          const next = new Map(prev);
          next.set(decision, text);
          return next;
        }),
      answerWithNote: (decision) => {
        if (disabled) return;
        const next = new Map(chosen);
        next.set(decision, null);
        setChosen(next);
        if (decisions.length > 0 && decisions.every((d) => next.has(d))) {
          submitAll(next, notes);
        }
      },
      reopen: (decision) => {
        if (disabled) return;
        setChosen((prev) => {
          const next = new Map(prev);
          next.delete(decision);
          return next;
        });
      },
      press: (label, decisionKey) => {
        if (disabled) return;
        const next = new Map(chosen);
        if (next.get(decisionKey) === label) next.delete(decisionKey);
        else next.set(decisionKey, label);
        setChosen(next);
        if (decisions.length > 0 && decisions.every((d) => next.has(d))) {
          submitAll(next, notes);
        }
      },
    }),
    [mergedValues, disabled, chosen, notes, uniqueTitles, interactive, decisions, submitAll]
  );

  if (parsed.kind === 'streaming') {
    if (!parsed.root) {
      return (
        <div className="oc-ui-block">
          <div className="oc-ui-streaming" role="status" aria-live="polite">
            <Loader2 size={14} className="spin" />
            <span>Rendering visual…</span>
          </div>
        </div>
      );
    }

    return (
      <div className="oc-ui-block is-streaming" data-oc-ui-block="">
        <UiPersistenceContext.Provider value={persistenceContext}>
          <FileOpenerContext.Provider value={onOpenFile}>
            <FormContext.Provider value={formContext}>
              <NodeRenderer node={parsed.root} />
            </FormContext.Provider>
          </FileOpenerContext.Provider>
        </UiPersistenceContext.Provider>
        <div className="oc-ui-streaming-footer" role="status" aria-live="polite">
          <Loader2 size={12} className="spin" />
          <span>Rendering visual…</span>
        </div>
      </div>
    );
  }

  if (parsed.kind === 'invalid') {
    return (
      <div className="oc-ui-block">
        <div className="oc-ui-invalid">
          <div className="oc-ui-invalid-title">Could not render UI block</div>
          <ul className="oc-ui-invalid-list">
            {parsed.errors.map((err, idx) => (
              <li key={idx}>{err}</li>
            ))}
          </ul>
          <details className="oc-ui-invalid-source">
            <summary>Source</summary>
            <pre>
              <code>{source}</code>
            </pre>
          </details>
        </div>
      </div>
    );
  }

  const formOnly = decisions.length === 0 && fields.length > 0;
  const hasAnyFieldValue = Object.values(mergedValues).some((v) =>
    Array.isArray(v) ? v.length > 0 : v.trim() !== ''
  );

  return (
    <div className="oc-ui-block" data-oc-ui-block="">
      <UiPersistenceContext.Provider value={persistenceContext}>
        <FileOpenerContext.Provider value={onOpenFile}>
          <FormContext.Provider value={formContext}>
            <NodeRenderer node={parsed.root} />
          </FormContext.Provider>
        </FileOpenerContext.Provider>
      </UiPersistenceContext.Provider>

      {formOnly && !sent && interactive && onSubmitAnswer ? (
        <div>
          <button
            type="button"
            className="oc-ui-btn is-solid"
            disabled={!hasAnyFieldValue}
            onClick={() => submitAll(chosen, notes)}
          >
            Send
          </button>
        </div>
      ) : null}

      {interactive && onSubmitAnswer && (sent || chosen.size > 0) ? (
        <div className="oc-ui-footer-bar" aria-live="polite">
          {sent ? (
            <span className="oc-ui-sent-badge">
              <CheckCircle2 size={14} />
              <span>Sent</span>
            </span>
          ) : (
            <>
              {decisions.length > 1 ? (
                <span>
                  {chosen.size} of {decisions.length} chosen
                </span>
              ) : null}
              <button
                type="button"
                className="oc-ui-btn-ghost"
                onClick={() => submitAll(chosen, notes)}
              >
                Send chosen
              </button>
            </>
          )}
        </div>
      ) : null}

      {parsed.dropped.length > 0 ? (
        <div className="oc-ui-invalid">
          <div className="oc-ui-invalid-title">Some parts were omitted</div>
          <ul className="oc-ui-invalid-list">
            {parsed.dropped.map((msg, idx) => (
              <li key={idx}>{msg}</li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
});
