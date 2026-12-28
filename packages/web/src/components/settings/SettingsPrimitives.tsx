import React, { useEffect, useId, useRef, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { copyText } from '../../lib/clipboard';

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
      <div>
        <h3 id="settings-page-title" tabIndex={-1}>
          {title}
        </h3>
        {desc && <p>{desc}</p>}
      </div>
      {action}
    </header>
  );
}

export function SettingsGroup({
  title,
  desc,
  action,
  children,
}: {
  title?: string;
  desc?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="settings-group">
      {title && (
        <header className="settings-group-head">
          <div>
            <h4 data-setting={title}>{title}</h4>
            {desc && <p>{desc}</p>}
          </div>
          {action}
        </header>
      )}
      <div className="settings-group-body">{children}</div>
    </section>
  );
}

export function SettingsRow({
  label,
  help,
  error,
  stacked,
  children,
}: {
  label: string;
  help?: React.ReactNode;
  error?: string | null;
  stacked?: boolean;
  children?: React.ReactNode;
}) {
  return (
    <div className={`settings-row${stacked ? ' stacked' : ''}`} data-setting={label}>
      <div className="settings-row-text">
        <div className="settings-row-label">{label}</div>
        {help && <div className="settings-row-help">{help}</div>}
        {error && (
          <div className="settings-row-error" role="alert">
            {error}
          </div>
        )}
      </div>
      {children !== undefined && <div className="settings-row-control">{children}</div>}
    </div>
  );
}

/** A row that is switched on or off. Clicking anywhere on it works. */
export function SettingsToggle({
  label,
  help,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  help?: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  const id = useId();
  return (
    <label className={`settings-row${disabled ? ' is-disabled' : ''}`} data-setting={label}>
      <span className="settings-row-text">
        <span className="settings-row-label" id={id}>
          {label}
        </span>
        {help && <span className="settings-row-help">{help}</span>}
      </span>
      <input
        type="checkbox"
        role="switch"
        className="gc-switch"
        aria-labelledby={id}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
    </label>
  );
}

export function SettingsChoice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (next: T) => void;
}) {
  return (
    <div className="settings-segmented" role="group" aria-label={label}>
      {options.map(([id, text]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** Shows for a moment that a value was copied, or says why it was not. */
export function CopyButton({ value, label }: { value: string; label: string }) {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const id = window.setTimeout(() => setState('idle'), 1800);
    return () => window.clearTimeout(id);
  }, [state]);
  return (
    <button
      type="button"
      className="btn btn-ghost"
      aria-label={`Copy ${label}`}
      onClick={() =>
        copyText(value).then(
          () => setState('done'),
          () => setState('failed'),
        )
      }
    >
      <span role="status">{state === 'done' ? 'Copied' : state === 'failed' ? 'Copy failed' : 'Copy'}</span>
    </button>
  );
}

export interface SettingsActionBarProps {
  dirty: boolean;
  busy?: boolean;
  /** What is stopping a save, if anything. */
  problem?: string | null;
  saveLabel?: string;
  onDiscard: () => void;
}

/** Appears once there is something to save, and stays in view until it is saved or undone. */
export function SettingsActionBar({ dirty, busy = false, problem, saveLabel = 'Save', onDiscard }: SettingsActionBarProps) {
  if (!dirty && !busy) return null;
  return (
    <div className="settings-actions">
      <span className={problem ? 'is-bad' : undefined} role="status">
        {problem ?? 'Not saved yet'}
      </span>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={onDiscard}>
        Undo changes
      </button>
      <button type="submit" className="btn btn-primary" disabled={busy || Boolean(problem)}>
        {busy ? 'Saving…' : saveLabel}
      </button>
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
}: InlineConfirmButtonProps) {
  const [confirming, setConfirming] = useState(false);
  const openerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const askedRef = useRef(false);

  // The buttons replace each other, so carry keyboard focus along instead of dropping it.
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (askedRef.current) openerRef.current?.focus();
    askedRef.current = confirming;
  }, [confirming]);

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
          ref={cancelRef}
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
      ref={openerRef}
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
