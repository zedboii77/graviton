import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface SheetAction {
  key: string;
  label: string;
  icon?: React.ReactNode;
  danger?: boolean;
  href?: string;
  download?: boolean;
  onSelect?: () => void;
}

export interface SheetAnchor {
  x: number;
  y: number;
  /** Align the menu's right edge to `x` (useful for right-aligned trigger buttons). */
  alignRight?: boolean;
}

/** Bottom sheet on phones; cursor-anchored context menu (or centered card if unanchored) on desktop. */
export function ActionSheet({
  title,
  subtitle,
  actions,
  anchor,
  onClose,
}: {
  title: string;
  subtitle?: string;
  actions: SheetAction[];
  anchor?: SheetAnchor | null;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(() =>
    anchor ? { x: anchor.x, y: anchor.y } : null,
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    if (anchor) window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('keydown', onKey);
      if (anchor) window.removeEventListener('resize', onClose);
    };
  }, [anchor, onClose]);

  useLayoutEffect(() => {
    if (!anchor || !menuRef.current) {
      setPos(null);
      return;
    }
    const rect = menuRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const margin = 8;

    let x = anchor.alignRight ? anchor.x - rect.width : anchor.x;
    let y = anchor.y;

    if (x + rect.width > vw - margin) {
      x = anchor.alignRight ? vw - rect.width - margin : anchor.x - rect.width;
    }
    if (y + rect.height > vh - margin) {
      y = anchor.y - rect.height;
    }

    x = Math.max(margin, Math.min(x, vw - rect.width - margin));
    y = Math.max(margin, Math.min(y, vh - rect.height - margin));
    setPos({ x, y });
  }, [anchor, actions.length]);

  const anchored = Boolean(anchor);
  const menuStyle =
    anchored && pos
      ? ({ '--mx': `${pos.x}px`, '--my': `${pos.y}px` } as React.CSSProperties)
      : undefined;

  return createPortal(
    <div
      className={`fm-dialog-backdrop fm-sheet-backdrop${anchored ? ' fm-sheet-anchored-backdrop' : ''}`}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onContextMenu={(e) => {
        if (e.target === e.currentTarget) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div
        ref={menuRef}
        className={`fm-sheet${anchored ? ' fm-sheet-anchored' : ''}`}
        style={menuStyle}
        role="menu"
        aria-label={title}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="fm-sheet-head">
          <div className="fm-sheet-title" title={title}>{title}</div>
          {subtitle && <div className="fm-sheet-sub" title={subtitle}>{subtitle}</div>}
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
    </div>,
    document.body,
  );
}
