import React, { useEffect, useRef, useState } from 'react';

interface BaseProps {
  title: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Optional third button (e.g. "Discard"). */
  onCancel: () => void;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger,
  onConfirm,
  onCancel,
  extra,
}: BaseProps & {
  message?: React.ReactNode;
  onConfirm: () => void;
  extra?: { label: string; onClick: () => void };
}) {
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return (
    <div className="fm-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="fm-dialog" role="alertdialog" aria-modal="true" aria-label={title}>
        <h3 className="fm-dialog-title">{title}</h3>
        {message && <div className="fm-dialog-body">{message}</div>}
        <div className="fm-dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            {cancelLabel}
          </button>
          {extra && (
            <button type="button" className="btn btn-ghost" onClick={extra.onClick}>
              {extra.label}
            </button>
          )}
          <button
            type="button"
            ref={ref}
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Dialog with one text input (new file, new folder, rename, move). */
export function PromptDialog({
  title,
  label,
  initial = '',
  placeholder,
  confirmLabel = 'OK',
  hint,
  selectBaseName,
  onSubmit,
  onCancel,
}: {
  title: string;
  label: string;
  initial?: string;
  placeholder?: string;
  confirmLabel?: string;
  hint?: string;
  selectBaseName?: boolean;
  onSubmit: (value: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf('.');
    if (selectBaseName && dot > 0) el.setSelectionRange(0, dot);
    else el.select();
  }, [initial, selectBaseName]);

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault();
    const v = value.trim();
    if (!v || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(v);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <div className="fm-dialog-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onCancel()}>
      <form className="fm-dialog" role="dialog" aria-modal="true" aria-label={title} onSubmit={submit}>
        <h3 className="fm-dialog-title">{title}</h3>
        <label className="fm-dialog-body">
          <span className="fm-dialog-label">{label}</span>
          <input
            ref={inputRef}
            className="field-input fm-dialog-input"
            value={value}
            placeholder={placeholder}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && onCancel()}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
          />
        </label>
        {hint && <p className="fm-dialog-hint">{hint}</p>}
        {error && <p className="fm-dialog-error" role="alert">{error}</p>}
        <div className="fm-dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !value.trim()}>
            {busy ? 'Working...' : confirmLabel}
          </button>
        </div>
      </form>
    </div>
  );
}
