import React, { useEffect } from 'react';

export interface SheetAction {
  key: string;
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  href?: string;
  download?: boolean;
  onSelect?: () => void;
}

/** Bottom sheet on phones, centered card on desktop. No hover needed. */
export function ActionSheet({
  title,
  subtitle,
  actions,
  onClose,
}: {
  title: string;
  subtitle?: string;
  actions: SheetAction[];
  onClose: () => void;
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="fm-dialog-backdrop fm-sheet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="fm-sheet" role="menu" aria-label={title}>
        <div className="fm-sheet-head">
          <div className="fm-sheet-title">{title}</div>
          {subtitle && <div className="fm-sheet-sub">{subtitle}</div>}
        </div>
        {actions.map((a) => {
          const inner = (
            <>
              <span className="fm-sheet-icon" aria-hidden>{a.icon}</span>
              <span>{a.label}</span>
            </>
          );
          const cls = `fm-sheet-item${a.danger ? ' danger' : ''}`;
          return a.href ? (
            <a
              key={a.key}
              role="menuitem"
              className={cls}
              href={a.href}
              {...(a.download ? { download: '' } : {})}
              onClick={() => window.setTimeout(onClose, 50)}
            >
              {inner}
            </a>
          ) : (
            <button
              key={a.key}
              type="button"
              role="menuitem"
              className={cls}
              onClick={() => {
                onClose();
                a.onSelect?.();
              }}
            >
              {inner}
            </button>
          );
        })}
        <button type="button" className="fm-sheet-item fm-sheet-cancel" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
