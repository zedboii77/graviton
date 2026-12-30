import { useId, type ReactNode } from 'react';

/** A labelled field in a side panel form. */
export function Field({
  label,
  optional,
  hint,
  action,
  children,
}: {
  label: string;
  optional?: boolean;
  hint?: ReactNode;
  action?: ReactNode;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className="pform-field">
      <div className="pform-label">
        <label htmlFor={id}>
          {label}
          {optional && <small> optional</small>}
        </label>
        {action}
      </div>
      {children(id)}
      {hint && <p>{hint}</p>}
    </div>
  );
}
