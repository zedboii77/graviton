import { useMemo, useState } from 'react';
import { ExternalLink, HelpCircle } from 'lucide-react';
import type {
  ElicitationAnswerPayload,
  ElicitationFieldSchema,
  ElicitationRequest,
} from '@graviton/shared';

interface ElicitationCardProps {
  request: ElicitationRequest;
  onResolve: (elicitationId: string, payload: ElicitationAnswerPayload) => Promise<void> | void;
}

function isSafeHttpUrl(raw?: string): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function initialValuesForFields(fields: ElicitationFieldSchema[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      out[field.name] = field.defaultValue;
    } else if (field.type === 'boolean') {
      out[field.name] = false;
    } else if (field.type === 'array' || field.multiSelect) {
      out[field.name] = [];
    } else if (field.options && field.options.length > 0 && field.required) {
      out[field.name] = field.options[0]?.value ?? '';
    } else {
      out[field.name] = '';
    }
  }
  return out;
}

export function ElicitationCard({ request, onResolve }: ElicitationCardProps) {
  const [values, setValues] = useState<Record<string, unknown>>(() =>
    initialValuesForFields(request.fields),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const safeUrl = useMemo(
    () => (request.mode === 'url' && isSafeHttpUrl(request.url) ? request.url : undefined),
    [request.mode, request.url],
  );

  const handleAction = async (action: ElicitationAnswerPayload['action']) => {
    if (busy) return;
    setError(null);

    if (action === 'accept' && request.mode === 'form' && request.fields.length > 0) {
      const content: Record<string, unknown> = {};
      for (const field of request.fields) {
        const raw = values[field.name];
        if (field.type === 'boolean') {
          content[field.name] = Boolean(raw);
          continue;
        }
        if (field.type === 'array' || field.multiSelect) {
          const arr = Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
          if (field.required && arr.length === 0) {
            setError(`Please select at least one option for "${field.title || field.name}".`);
            return;
          }
          content[field.name] = arr;
          continue;
        }
        if (field.type === 'number' || field.type === 'integer') {
          const str = String(raw ?? '').trim();
          if (!str) {
            if (field.required) {
              setError(`"${field.title || field.name}" is required.`);
              return;
            }
            continue;
          }
          const num = field.type === 'integer' ? Number.parseInt(str, 10) : Number(str);
          if (!Number.isFinite(num)) {
            setError(`"${field.title || field.name}" must be a valid number.`);
            return;
          }
          if (field.minimum !== undefined && num < field.minimum) {
            setError(`"${field.title || field.name}" must be at least ${field.minimum}.`);
            return;
          }
          if (field.maximum !== undefined && num > field.maximum) {
            setError(`"${field.title || field.name}" must be at most ${field.maximum}.`);
            return;
          }
          content[field.name] = num;
          continue;
        }
        const str = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
        if (field.required && !str.trim()) {
          setError(`"${field.title || field.name}" is required.`);
          return;
        }
        if (str.length > 0 || field.required) {
          content[field.name] = str;
        }
      }

      setBusy(true);
      try {
        await onResolve(request.id, { action: 'accept', content });
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to submit response.');
        setBusy(false);
      }
      return;
    }

    setBusy(true);
    try {
      await onResolve(request.id, { action });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send response.');
      setBusy(false);
    }
  };

  return (
    <form
      className="permission-card elicitation-card"
      onSubmit={(e) => {
        e.preventDefault();
        void handleAction('accept');
      }}
    >
      <div className="permission-card-head">
        <HelpCircle size={16} className="text-accent" />
        <div className="permission-card-meta">
          <div className="permission-card-title">
            {request.mode === 'url' ? 'External confirmation requested' : 'Input requested'}
            <span className="oc-badge">{request.mode === 'url' ? 'URL' : 'Form'}</span>
          </div>
          <div className="permission-card-desc">{request.message}</div>
        </div>
      </div>

      {safeUrl && (
        <div className="elicitation-url-box">
          <a
            href={safeUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="btn btn-ghost xs"
          >
            <ExternalLink size={13} />
            <span>Open link</span>
          </a>
          <span className="elicitation-url-text" title={safeUrl}>
            {safeUrl}
          </span>
        </div>
      )}

      {request.fields.length > 0 && (
        <div className="elicitation-form">
          {request.fields.map((field) => {
            const label = field.title || field.name;
            const val = values[field.name];
            const setField = (next: unknown) => {
              setValues((prev) => ({ ...prev, [field.name]: next }));
            };

            if (field.type === 'boolean') {
              return (
                <label key={field.name} className="elicitation-check-row">
                  <input
                    type="checkbox"
                    checked={Boolean(val)}
                    disabled={busy}
                    onChange={(e) => setField(e.target.checked)}
                  />
                  <span className="elicitation-check-text">
                    <span className="elicitation-field-label">
                      {label}
                      {field.required && <span className="elicitation-req">*</span>}
                    </span>
                    {field.description && (
                      <span className="elicitation-field-desc">{field.description}</span>
                    )}
                  </span>
                </label>
              );
            }

            if ((field.type === 'array' || field.multiSelect) && field.options?.length) {
              const selected = Array.isArray(val) ? (val as string[]) : [];
              return (
                <div key={field.name} className="elicitation-field">
                  <span className="elicitation-field-label">
                    {label}
                    {field.required && <span className="elicitation-req">*</span>}
                  </span>
                  {field.description && (
                    <span className="elicitation-field-desc">{field.description}</span>
                  )}
                  <div className="elicitation-multiselect">
                    {field.options.map((opt) => {
                      const active = selected.includes(opt.value);
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          disabled={busy}
                          className={`elicitation-chip ${active ? 'active' : ''}`}
                          aria-pressed={active}
                          onClick={() => {
                            setField(
                              active
                                ? selected.filter((v) => v !== opt.value)
                                : [...selected, opt.value],
                            );
                          }}
                        >
                          {opt.label || opt.value}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            }

            if (field.options && field.options.length > 0) {
              return (
                <label key={field.name} className="elicitation-field">
                  <span className="elicitation-field-label">
                    {label}
                    {field.required && <span className="elicitation-req">*</span>}
                  </span>
                  {field.description && (
                    <span className="elicitation-field-desc">{field.description}</span>
                  )}
                  <select
                    className="field-select"
                    disabled={busy}
                    value={String(val ?? '')}
                    onChange={(e) => setField(e.target.value)}
                  >
                    {!field.required && <option value="">Select…</option>}
                    {field.options.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label || opt.value}
                      </option>
                    ))}
                  </select>
                </label>
              );
            }

            if (field.type === 'number' || field.type === 'integer') {
              return (
                <label key={field.name} className="elicitation-field">
                  <span className="elicitation-field-label">
                    {label}
                    {field.required && <span className="elicitation-req">*</span>}
                  </span>
                  {field.description && (
                    <span className="elicitation-field-desc">{field.description}</span>
                  )}
                  <input
                    type="number"
                    className="field-input"
                    disabled={busy}
                    step={field.type === 'integer' ? 1 : 'any'}
                    min={field.minimum}
                    max={field.maximum}
                    value={val === undefined || val === null ? '' : String(val)}
                    onChange={(e) => setField(e.target.value)}
                  />
                </label>
              );
            }

            const inputType =
              field.format === 'email'
                ? 'email'
                : field.format === 'uri'
                  ? 'url'
                  : field.format === 'date'
                    ? 'date'
                    : 'text';

            return (
              <label key={field.name} className="elicitation-field">
                <span className="elicitation-field-label">
                  {label}
                  {field.required && <span className="elicitation-req">*</span>}
                </span>
                {field.description && (
                  <span className="elicitation-field-desc">{field.description}</span>
                )}
                <input
                  type={inputType}
                  className="field-input"
                  disabled={busy}
                  minLength={field.minLength}
                  maxLength={field.maxLength}
                  value={typeof val === 'string' ? val : val == null ? '' : String(val)}
                  onChange={(e) => setField(e.target.value)}
                />
              </label>
            );
          })}
        </div>
      )}

      {error && <div className="elicitation-error">{error}</div>}

      <div className="permission-actions">
        <button
          type="button"
          className="btn btn-ghost"
          disabled={busy}
          onClick={() => void handleAction('cancel')}
        >
          Cancel
        </button>
        <button
          type="button"
          className="btn btn-danger"
          disabled={busy}
          onClick={() => void handleAction('decline')}
        >
          Decline
        </button>
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {request.fields.length > 0 ? 'Submit' : 'Continue'}
        </button>
      </div>
    </form>
  );
}
