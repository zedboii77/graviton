import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Native modal: the browser keeps focus inside, handles Escape and returns focus on close. */
function Modal({
  title,
  alert,
  onCancel,
  children,
}: {
  title: string;
  alert?: boolean;
  onCancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // A layout effect closes it while it is still in the page, which is what returns focus.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
    return () => el?.close();
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className="panel-dialog"
      role={alert ? 'alertdialog' : undefined}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
      // Keep app-wide shortcuts from acting on keys meant for the dialog.
      onKeyDown={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.target === e.currentTarget && onCancel()}
    >
      <div className="panel-dialog-inner">
        <h3 className="panel-dialog-title">{title}</h3>
        {children}
      </div>
    </dialog>,
    document.body,
  );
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
}: {
  title: string;
  message?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  /** Optional third button, e.g. "Reload". */
  extra?: { label: string; onClick: () => void };
}) {
  return (
    <Modal title={title} alert onCancel={onCancel}>
      {message && <div className="panel-dialog-body">{message}</div>}
      <div className="panel-dialog-actions">
        {/* Destructive questions start on the safe answer */}
        <button type="button" className="btn btn-ghost" autoFocus={danger} onClick={onCancel}>
          {cancelLabel}
        </button>
        {extra && (
          <button type="button" className="btn btn-ghost" onClick={extra.onClick}>
            {extra.label}
          </button>
        )}
        <button
          type="button"
          autoFocus={!danger}
          className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>
      </div>
    </Modal>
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
  suggestions,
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
  suggestions?: string[];
  onSubmit: (value: string) => Promise<void> | void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = useId();

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const dot = initial.lastIndexOf('.');
    if (selectBaseName && dot > 0) el.setSelectionRange(0, dot);
    else el.select();
  }, [initial, selectBaseName]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    // React passes events on to the component that opened the dialog. If that is a form, it would be sent too.
    e.stopPropagation();
    const v = value.trim();
    if (!v || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(v);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  return (
    <Modal title={title} onCancel={onCancel}>
      <form onSubmit={(e) => void submit(e)}>
        <label className="panel-dialog-body">
          <span className="panel-dialog-label">{label}</span>
          <input
            ref={inputRef}
            className="field-input panel-dialog-input"
            value={value}
            placeholder={placeholder}
            list={suggestions?.length ? listId : undefined}
            aria-invalid={error !== null}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
            }}
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        {suggestions && suggestions.length > 0 && (
          <datalist id={listId}>
            {suggestions.map((s) => (
              <option key={s} value={s} />
            ))}
          </datalist>
        )}
        {error ? (
          <p className="panel-dialog-error" role="alert">
            {error}
          </p>
        ) : (
          hint && <p className="panel-dialog-hint">{hint}</p>
        )}
        <div className="panel-dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || !value.trim()}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </div>
      </form>
    </Modal>
  );
}
