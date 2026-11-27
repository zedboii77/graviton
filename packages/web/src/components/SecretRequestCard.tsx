import { memo, useMemo, useState } from 'react';
import { Eye, EyeOff, KeyRound, Lock, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { PendingSecretRequest, SecretAnswerPayload } from '@graviton/shared';

type KeepScope = 'once' | 'chat' | 'session' | 'project' | 'global';

export interface SecretRequestCardProps {
  request: PendingSecretRequest;
  onAnswer: (requestId: string, payload: SecretAnswerPayload) => Promise<void>;
  onForgetSaved: (requestId: string, env: string) => Promise<void>;
}

function MaskedSecretInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  disabled,
  autoFocus,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  ariaLabel: string;
  disabled: boolean;
  autoFocus?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="secret-input-wrap">
      <input
        type={revealed ? 'text' : 'password'}
        className="field-input secret-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder || 'Paste secret value…'}
        aria-label={ariaLabel}
        autoComplete="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        data-1p-ignore="true"
        data-lpignore="true"
        data-bwignore="true"
        disabled={disabled}
        autoFocus={autoFocus}
      />
      <button
        type="button"
        className="icon-btn xs secret-reveal-btn"
        aria-label={revealed ? 'Hide secret' : 'Show secret'}
        aria-pressed={revealed}
        title={revealed ? 'Hide secret' : 'Show secret'}
        disabled={disabled}
        onClick={() => setRevealed((r) => !r)}
      >
        {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
      </button>
    </div>
  );
}

export const SecretRequestCard = memo(function SecretRequestCard({
  request,
  onAnswer,
  onForgetSaved,
}: SecretRequestCardProps) {
  const [singleValue, setSingleValue] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [keepScopes, setKeepScopes] = useState<Record<string, KeepScope>>({});
  const [replacingSaved, setReplacingSaved] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const savedSet = useMemo(() => new Set(request.savedEnvs ?? []), [request.savedEnvs]);
  const savedGlobalSet = useMemo(
    () => new Set(request.savedGlobalEnvs ?? []),
    [request.savedGlobalEnvs],
  );
  const reusedSet = useMemo(() => new Set(request.reusedEnvs ?? []), [request.reusedEnvs]);

  const activeRunFields = useMemo(() => {
    if (request.kind !== 'run' || !request.inputs) return [];
    return request.inputs.filter((f) => !reusedSet.has(f.env));
  }, [request.kind, request.inputs, reusedSet]);

  const canSubmitRun = useMemo(() => {
    if (request.kind !== 'run') return false;
    return activeRunFields.every((field) => {
      const usingSaved = savedSet.has(field.env) && !replacingSaved[field.env];
      if (usingSaved) return true;
      return Boolean(values[field.env]?.trim());
    });
  }, [request.kind, activeRunFields, savedSet, replacingSaved, values]);

  const submitAnswer = async (payload: SecretAnswerPayload) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onAnswer(request.id, payload);
      setSingleValue('');
      setValues({});
      setKeepScopes({});
      setReplacingSaved({});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to submit secret');
    } finally {
      setBusy(false);
    }
  };

  const handleForgetOne = async (env: string) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await onForgetSaved(request.id, env);
      setReplacingSaved((prev) => {
        const copy = { ...prev };
        delete copy[env];
        return copy;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to forget ${env}`);
    } finally {
      setBusy(false);
    }
  };

  if (request.kind === 'forget') {
    const names = request.savedEnvs ?? [];
    return (
      <div className="permission-card secret-card" role="dialog" aria-label={request.title}>
        <div className="permission-card-head">
          <ShieldAlert size={16} className="text-warn" />
          <div className="permission-card-meta">
            <div className="permission-card-title">
              {request.title} <span className="oc-badge">Private</span>
            </div>
            <div className="permission-card-desc">{request.reason}</div>
          </div>
        </div>

        {names.length > 0 && (
          <div className="secret-forget-list">
            {names.map((env) => (
              <span key={env} className="secret-env-pill">
                <code>{env}</code>
                <span className="secret-env-scope">
                  {savedGlobalSet.has(env) ? 'all projects' : 'project'}
                </span>
              </span>
            ))}
          </div>
        )}

        {error && <div className="secret-error">{error}</div>}

        <div className="permission-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => void submitAnswer({ declined: true })}
          >
            Keep saved
          </button>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => void submitAnswer({})}
          >
            {busy ? 'Forgetting…' : 'Forget saved'}
          </button>
        </div>
      </div>
    );
  }

  if (request.kind === 'request') {
    return (
      <form
        className="permission-card secret-card"
        role="dialog"
        aria-label={request.title}
        onSubmit={(e) => {
          e.preventDefault();
          if (!singleValue.trim() || busy) return;
          void submitAnswer({ value: singleValue });
        }}
      >
        <div className="permission-card-head">
          <KeyRound size={16} className="text-accent" />
          <div className="permission-card-meta">
            <div className="permission-card-title">
              {request.title} <span className="oc-badge">Private</span>
            </div>
            <div className="permission-card-desc">{request.reason}</div>
          </div>
        </div>

        <MaskedSecretInput
          value={singleValue}
          onChange={setSingleValue}
          placeholder={request.placeholder}
          ariaLabel={request.title}
          disabled={busy}
          autoFocus
        />

        {error && <div className="secret-error">{error}</div>}

        <div className="secret-footer">
          <span className="secret-privacy-note">
            <ShieldCheck size={13} />
            <span>Saved to a private file (0600, deleted after 24h). Stays out of chat history.</span>
          </span>
          <div className="permission-actions">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={busy}
              onClick={() => void submitAnswer({ declined: true })}
            >
              Decline
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={busy || !singleValue.trim()}
            >
              {busy ? 'Saving…' : 'Save secret'}
            </button>
          </div>
        </div>
      </form>
    );
  }

  // kind === 'run'
  const reusedLabels = (request.inputs ?? [])
    .filter((f) => reusedSet.has(f.env))
    .map((f) => f.label);

  return (
    <form
      className="permission-card secret-card"
      role="dialog"
      aria-label={request.title}
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSubmitRun || busy) return;
        const typedValues: Record<string, string> = {};
        const confirmedSaved: string[] = [];
        const remember: string[] = [];
        const rememberSession: string[] = [];
        const save: string[] = [];
        const saveGlobally: string[] = [];

        for (const field of activeRunFields) {
          const usingSaved = savedSet.has(field.env) && !replacingSaved[field.env];
          if (usingSaved) {
            confirmedSaved.push(field.env);
          } else {
            typedValues[field.env] = values[field.env] ?? '';
            const scope = keepScopes[field.env] ?? 'once';
            if (scope === 'chat') remember.push(field.env);
            else if (scope === 'session') rememberSession.push(field.env);
            else if (scope === 'project' && request.canSaveProject) save.push(field.env);
            else if (scope === 'global' && request.canSaveGlobal) saveGlobally.push(field.env);
          }
        }

        void submitAnswer({
          values: typedValues,
          saved: confirmedSaved,
          remember,
          rememberSession,
          save,
          saveGlobally,
        });
      }}
    >
      <div className="permission-card-head">
        <KeyRound size={16} className="text-accent" />
        <div className="permission-card-meta">
          <div className="permission-card-title">
            {request.title} <span className="oc-badge">Private</span>
          </div>
          <div className="permission-card-desc">{request.reason}</div>
        </div>
      </div>

      {request.commandPreview && (
        <pre className="permission-command" aria-label="Command to run">
          <code>$ {request.commandPreview}</code>
        </pre>
      )}

      {reusedLabels.length > 0 && (
        <div className="secret-reused-note">
          Reusing remembered {reusedLabels.join(', ')} from this chat.
        </div>
      )}

      <div className="secret-fields">
        {activeRunFields.map((field, index) => {
          const isSaved = savedSet.has(field.env) && !replacingSaved[field.env];
          const isGlobal = savedGlobalSet.has(field.env);
          const scope = keepScopes[field.env] ?? 'once';

          return (
            <div key={field.env} className="secret-field">
              <div className="secret-field-head">
                <span className="secret-field-label">{field.label}</span>
                <code className="secret-field-env">{field.env}</code>
              </div>

              {isSaved ? (
                <div className="secret-saved-row">
                  <Lock size={13} />
                  <span className="secret-saved-text">
                    {isGlobal ? 'Saved for all projects' : 'Saved for this project'}
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost xs"
                    disabled={busy}
                    onClick={() =>
                      setReplacingSaved((prev) => ({ ...prev, [field.env]: true }))
                    }
                  >
                    Use another
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost xs"
                    disabled={busy}
                    onClick={() => void handleForgetOne(field.env)}
                  >
                    Forget
                  </button>
                </div>
              ) : (
                <>
                  <MaskedSecretInput
                    value={values[field.env] ?? ''}
                    onChange={(next) =>
                      setValues((prev) => ({ ...prev, [field.env]: next }))
                    }
                    placeholder={field.placeholder}
                    ariaLabel={field.label}
                    disabled={busy}
                    autoFocus={index === 0}
                  />
                  <div className="secret-keep-row">
                    <select
                      className="field-select secret-keep-select"
                      aria-label={`How long to keep ${field.label}`}
                      value={scope}
                      disabled={busy}
                      onChange={(e) =>
                        setKeepScopes((prev) => ({
                          ...prev,
                          [field.env]: e.target.value as KeepScope,
                        }))
                      }
                    >
                      <option value="once">Use once</option>
                      <option value="chat">Remember in this chat (10 min)</option>
                      <option value="session">Remember for this session</option>
                      {request.canSaveProject && (
                        <option value="project">Save for this project</option>
                      )}
                      {request.canSaveGlobal && (
                        <option value="global">Save for all projects</option>
                      )}
                    </select>
                    {savedSet.has(field.env) && replacingSaved[field.env] && (
                      <button
                        type="button"
                        className="btn btn-ghost xs"
                        disabled={busy}
                        onClick={() =>
                          setReplacingSaved((prev) => {
                            const copy = { ...prev };
                            delete copy[field.env];
                            return copy;
                          })
                        }
                      >
                        Use saved
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>

      {error && <div className="secret-error">{error}</div>}

      <div className="secret-footer">
        <span className="secret-privacy-note">
          <ShieldCheck size={13} />
          <span>Stays out of chat history and is redacted from command output.</span>
        </span>
        <div className="permission-actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            onClick={() => void submitAnswer({ declined: true })}
          >
            Decline
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={busy || !canSubmitRun}
          >
            {busy ? 'Running…' : 'Approve & run'}
          </button>
        </div>
      </div>
    </form>
  );
});
