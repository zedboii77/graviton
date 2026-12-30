import React, { useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronUp, RotateCw, UploadCloud, X } from 'lucide-react';
import { formatBytes } from '../../lib/files-api';
import type { UploadItem } from './useUploads';

interface Props {
  items: UploadItem[];
  onCancel: (id: string) => void;
  onRetry: (id: string) => void;
  onDismiss: (id: string) => void;
  onResolve: (id: string, choice: 'overwrite' | 'rename' | 'skip') => void;
  onClear: () => void;
}

function statusText(i: UploadItem): string {
  switch (i.status) {
    case 'queued':
      return 'Waiting...';
    case 'uploading':
      return i.retrying ? `Connection problem, retrying (${i.retrying}/4)...` : `${formatBytes(i.sent)} of ${formatBytes(i.size)}`;
    case 'done':
      return `Uploaded, ${formatBytes(i.size)}`;
    case 'error':
      return i.error ?? 'Failed';
    case 'conflict':
      return `"${i.targetName}" already exists`;
    case 'canceled':
      return 'Canceled';
    case 'skipped':
      return 'Skipped';
  }
}

export function UploadQueue({ items, onCancel, onRetry, onDismiss, onResolve, onClear }: Props) {
  const [collapsed, setCollapsed] = useState(false);
  if (items.length === 0) return null;
  const activeCount = items.filter((i) => ['queued', 'uploading', 'conflict'].includes(i.status)).length;
  const waiting = items.filter((i) => i.status === 'conflict').length;
  const finished = items.length - activeCount;
  const totalSize = items.reduce((n, i) => n + i.size, 0) || 1;
  const totalSent = items.reduce((n, i) => n + (i.status === 'done' ? i.size : i.sent), 0);

  return (
    <section className="fm-uploads" aria-label="Uploads">
      <header className="fm-uploads-head">
        <UploadCloud size={16} aria-hidden />
        <span className="fm-uploads-title">
          {waiting > 0 && waiting === activeCount
            ? `${waiting} file${waiting === 1 ? ' needs' : 's need'} your choice`
            : activeCount > 0
              ? `Uploading ${activeCount} file${activeCount === 1 ? '' : 's'}`
              : 'Uploads finished'}
        </span>
        {activeCount > waiting && <span className="fm-uploads-pct">{Math.round((totalSent / totalSize) * 100)}%</span>}
        {finished > 0 && (
          <button type="button" className="btn btn-ghost xs fm-uploads-clear" onClick={onClear}>
            Clear
          </button>
        )}
        <button
          type="button"
          className="icon-btn xs"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? 'Expand uploads' : 'Collapse uploads'}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
        </button>
      </header>
      {!collapsed && (
        <ul className="fm-uploads-list">
          {items.map((i) => {
            const pct = i.size === 0 ? (i.status === 'done' ? 100 : 0) : Math.min(100, (i.sent / i.size) * 100);
            const live = i.status === 'queued' || i.status === 'uploading';
            return (
              <li key={i.id} className={`fm-upload fm-upload-${i.status}`}>
                <div className="fm-upload-row">
                  <div className="fm-upload-main">
                    <div className="fm-upload-name" title={i.targetName}>{i.targetName}</div>
                    <div className={`fm-upload-sub${i.status === 'error' ? ' err' : ''}`}>{statusText(i)}</div>
                  </div>
                  {i.status === 'done' && <Check size={18} className="fm-upload-ok" aria-label="Done" />}
                  {i.status === 'conflict' && <AlertTriangle size={18} className="fm-upload-warn" aria-hidden />}
                  {(i.status === 'error' || i.status === 'canceled') && (
                    <button type="button" className="icon-btn" onClick={() => onRetry(i.id)} aria-label={`Retry ${i.targetName}`}>
                      <RotateCw size={16} />
                    </button>
                  )}
                  {live ? (
                    <button type="button" className="icon-btn" onClick={() => onCancel(i.id)} aria-label={`Cancel ${i.targetName}`}>
                      <X size={16} />
                    </button>
                  ) : (
                    <button type="button" className="icon-btn" onClick={() => onDismiss(i.id)} aria-label={`Dismiss ${i.targetName}`}>
                      <X size={16} />
                    </button>
                  )}
                </div>
                {(live || i.status === 'error') && (
                  <div className="fm-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
                    <div className="fm-progress-bar" style={{ width: `${pct}%` }} />
                  </div>
                )}
                {i.status === 'conflict' && (
                  <div className="fm-upload-choices">
                    <button type="button" className="btn btn-danger xs" onClick={() => onResolve(i.id, 'overwrite')}>
                      Overwrite
                    </button>
                    <button type="button" className="btn btn-primary xs" onClick={() => onResolve(i.id, 'rename')}>
                      Keep both
                    </button>
                    <button type="button" className="btn btn-ghost xs" onClick={() => onResolve(i.id, 'skip')}>
                      Skip
                    </button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
