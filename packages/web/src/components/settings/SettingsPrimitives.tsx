import React, { useEffect, useState } from 'react';
import { Check, Eye, EyeOff } from 'lucide-react';

export function SettingsPageHeader({
  title,
  desc,
  action,
}: {
  title: string;
  desc?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <header className="settings-page-head">
      <div className="settings-page-head-text">
        <h3>{title}</h3>
        {desc && <p>{desc}</p>}
      </div>
      {action && <div className="settings-page-head-action">{action}</div>}
    </header>
  );
}

export function SettingsGroup({
  title,
  desc,
  action,
  flush,
  children,
}: {
  title: string;
  desc?: React.ReactNode;
  action?: React.ReactNode;
  flush?: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-group">
      <header className="settings-group-head">
        <div>
          <h4>{title}</h4>
          {desc && <p>{desc}</p>}
        </div>
        {action}
      </header>
      <div className={`settings-group-body${flush ? ' flush' : ''}`}>{children}</div>
    </section>
  );
}

export function SettingsRow({
  label,
  help,
  stacked,
  children,
}: {
  label: string;
  help?: React.ReactNode;
  stacked?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className={`settings-row${stacked ? ' stacked' : ''}`}>
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {help && <div className="settings-row-help">{help}</div>}
      </div>
      {children !== undefined && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

export interface SettingsActionBarProps {
  dirty: boolean;
  busy?: boolean;
  dirtyLabel?: string;
  cleanLabel?: string;
  saveLabel: string;
  savingLabel?: string;
  saveDisabled?: boolean;
  onDiscard?: () => void;
  submitIcon?: React.ReactNode;
}

/** Unified sticky action footer for settings forms. */
export function SettingsActionBar({
  dirty,
  busy = false,
  dirtyLabel = 'Unsaved changes',
  cleanLabel,
  saveLabel,
  savingLabel = 'Saving…',
  saveDisabled,
  onDiscard,
  submitIcon,
}: SettingsActionBarProps) {
  return (
    <div className="settings-actions">
      {dirty ? (
        <span className="settings-dirty-hint">
          <span className="settings-dirty-dot" aria-hidden="true" />
          {dirtyLabel}
        </span>
      ) : cleanLabel ? (
        <span className="settings-saved-hint">{cleanLabel}</span>
      ) : null}
      <div className="settings-actions-btns">
        {dirty && onDiscard && (
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={onDiscard}>
            Discard
          </button>
        )}
        <button
          type="submit"
          className="btn btn-primary"
          disabled={saveDisabled ?? (busy || !dirty)}
        >
          {submitIcon ?? <Check size={14} />}
          <span>{busy ? savingLabel : saveLabel}</span>
        </button>
      </div>
    </div>
  );
}

export interface SecretInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  ariaLabel: string;
  disabled?: boolean;
  className?: string;
  autoComplete?: string;
  showLabel?: string;
  hideLabel?: string;
}

/** Password input with an inline show/hide visibility toggle. */
export function SecretInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  disabled,
  className = 'field-input',
  autoComplete = 'off',
  showLabel = 'Show value',
  hideLabel = 'Hide value',
}: SecretInputProps) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="settings-secret-wrap">
      <input
        type={visible ? 'text' : 'password'}
        className={className}
        placeholder={placeholder}
        aria-label={ariaLabel}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        spellCheck={false}
      />
      <button
        type="button"
        className="icon-btn xs settings-secret-toggle"
        aria-label={visible ? hideLabel : showLabel}
        title={visible ? hideLabel : showLabel}
        disabled={disabled}
        onClick={() => setVisible((v) => !v)}
      >
        {visible ? <EyeOff size={13} /> : <Eye size={13} />}
      </button>
    </div>
  );
}

export interface InlineConfirmButtonProps {
  confirmLabel?: string;
  cancelLabel?: string;
  disabled?: boolean;
  className?: string;
  title?: string;
  ariaLabel: string;
  onConfirm: () => void | Promise<void>;
  children: React.ReactNode;
  onConfirmingChange?: (confirming: boolean) => void;
}

/**
 * Two-step inline confirmation for destructive actions (no browser confirm dialogs).
 * Automatically resets after Escape or unmount.
 */
export function InlineConfirmButton({
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  disabled,
  className = 'icon-btn xs danger',
  title,
  ariaLabel,
  onConfirm,
  children,
  onConfirmingChange,
}: InlineConfirmButtonProps) {
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    onConfirmingChange?.(confirming);
  }, [confirming, onConfirmingChange]);

  useEffect(() => {
    if (!confirming) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setConfirming(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [confirming]);

  if (confirming) {
    return (
      <span className="settings-confirm-inline">
        <button
          type="button"
          className="btn btn-danger xs"
          disabled={disabled}
          onClick={() => {
            setConfirming(false);
            void onConfirm();
          }}
        >
          {confirmLabel}
        </button>
        <button
          type="button"
          className="btn btn-ghost xs"
          disabled={disabled}
          onClick={() => setConfirming(false)}
        >
          {cancelLabel}
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className={className}
      disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      onClick={() => setConfirming(true)}
    >
      {children}
    </button>
  );
}

/**
 * Roving-focus keyboard navigation for horizontal `role="tablist"` controls.
 * Moves focus and activates the adjacent tab on ArrowLeft/ArrowRight/Home/End.
 */
export function handleTablistKeyDown<T extends string>(
  e: React.KeyboardEvent<HTMLElement>,
  tabs: readonly T[],
  current: T,
  onSelect: (tab: T) => void,
) {
  const idx = tabs.indexOf(current);
  if (idx < 0) return;
  let nextIdx = -1;
  if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
  else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
  else if (e.key === 'Home') nextIdx = 0;
  else if (e.key === 'End') nextIdx = tabs.length - 1;
  if (nextIdx < 0) return;
  e.preventDefault();
  const nextTab = tabs[nextIdx];
  onSelect(nextTab);
  const tablist = e.currentTarget;
  requestAnimationFrame(() => {
    const buttons = tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons[nextIdx]?.focus();
  });
}
