import { useEffect, useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';

export interface MenuAnchor {
  /** Right edge (for buttons), center x (for centered triggers), or pointer x (for right-click), in viewport pixels. */
  x: number;
  top: number;
  bottom: number;
  align: 'start' | 'end' | 'center';
}

/** Arrow keys, Home and End move between the focusable items inside `container`. */
export function moveFocus(e: KeyboardEvent<HTMLElement>, selector: string): boolean {
  const step = { ArrowDown: 1, ArrowUp: -1, Home: 0, End: 0 }[e.key];
  if (step === undefined) return false;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>(selector)];
  if (items.length === 0) return false;
  e.preventDefault();
  const current = items.indexOf(document.activeElement as HTMLElement);
  const next =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : current < 0
          ? step > 0
            ? 0
            : items.length - 1
          : (current + step + items.length) % items.length;
  items[next].focus();
  return true;
}

/** A small action menu. Becomes a bottom sheet on phones (see `.row-menu`). */
export function Menu({
  anchor,
  title,
  className,
  onClose,
  children,
}: {
  anchor: MenuAnchor;
  title: string;
  className?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const left =
      anchor.align === 'end'
        ? anchor.x - w
        : anchor.align === 'center'
          ? anchor.x - w / 2
          : anchor.x;
    const below = anchor.bottom + 4;
    const top = below + h > window.innerHeight - 8 ? anchor.top - h - 4 : below;
    el.style.setProperty('--mx', `${Math.max(8, Math.min(left, window.innerWidth - w - 8))}px`);
    el.style.setProperty('--my', `${Math.max(8, Math.min(top, window.innerHeight - h - 8))}px`);
  }, [anchor]);

  // Layout effects, so focus is back on the opener before a dialog chosen here takes over.
  // The dialog then returns it to the same place.
  useLayoutEffect(() => {
    const el = ref.current;
    const opener = document.activeElement as HTMLElement | null;
    const initial =
      el?.querySelector<HTMLElement>('[role="menuitemradio"][aria-checked="true"]') ??
      el?.querySelector<HTMLElement>('[role^="menuitem"]');
    initial?.focus({ preventScroll: true });
    initial?.scrollIntoView({ block: 'nearest' });
    return () => {
      const active = document.activeElement;
      // Leave it alone if the chosen action already moved it.
      if (!active || active === document.body || el?.contains(active)) opener?.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    const close = () => closeRef.current();
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, []);

  return createPortal(
    <>
      <div
        className="popover-scrim row-menu-scrim"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={ref}
        className={`row-menu${className ? ` ${className}` : ''}`}
        role="menu"
        aria-label={title}
        onKeyDown={(e) => {
          if (e.key === 'Escape' || e.key === 'Tab') {
            e.preventDefault();
            e.stopPropagation();
            onClose();
          } else {
            moveFocus(e, '[role^="menuitem"]');
          }
        }}
      >
        <div className="row-menu-title">{title}</div>
        {children}
      </div>
    </>,
    document.body,
  );
}

export function MenuItem({
  icon,
  danger,
  checked,
  radio,
  title,
  href,
  onSelect,
  children,
}: {
  icon: ReactNode;
  danger?: boolean;
  /** Set for on/off or single-choice items. */
  checked?: boolean;
  /** Uses `menuitemradio` when `checked` is set. */
  radio?: boolean;
  title?: string;
  /** Makes the item a download link; `onSelect` still runs. */
  href?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  if (href) {
    return (
      <a
        role="menuitem"
        className="row-menu-item"
        title={title}
        href={href}
        download=""
        // Close after the browser has picked up the link
        onClick={() => window.setTimeout(onSelect, 50)}
      >
        {icon}
        {children}
      </a>
    );
  }
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : radio ? 'menuitemradio' : 'menuitemcheckbox'}
      aria-checked={checked}
      title={title}
      className={`row-menu-item ${danger ? 'danger' : ''}`}
      onClick={onSelect}
    >
      {icon}
      {children}
      {checked && <Check size={15} className="row-menu-check" aria-hidden="true" />}
    </button>
  );
}
