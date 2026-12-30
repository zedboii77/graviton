import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, ExternalLink, LogIn, RefreshCw, X } from 'lucide-react';
import type { ClaudeSignInMethod, ClaudeSignInStatus } from '@graviton/shared';
import { api } from '../lib/api';
import { useAppResume } from '../lib/page-lifecycle';
import { CopyButton } from './settings/SettingsPrimitives';

const METHODS: Array<{ id: ClaudeSignInMethod; label: string }> = [
  { id: 'claudeai', label: 'Claude plan (Pro, Max, Team, Enterprise)' },
  { id: 'console', label: 'Anthropic Console (pay per use)' },
  { id: 'sso', label: 'Single sign-on' },
];

const isActive = (s: ClaudeSignInStatus) => ['starting', 'awaiting-code', 'verifying'].includes(s.phase);

/** Runs Claude's own sign-in on the server: open Anthropic's page, paste back the code it shows. */
export function ClaudeSignIn({
  accountId,
  autoStart = false,
  onSignedIn,
  onActiveChange,
}: {
  accountId: string;
  /** Gets the link right away, because the user has just asked for Claude or for this account. */
  autoStart?: boolean;
  onSignedIn: () => void;
  /** True while a sign-in is running, so the panel around it can stay open. */
  onActiveChange?: (active: boolean) => void;
}) {
  const [status, setStatus] = useState<ClaudeSignInStatus>({ phase: 'idle' });
  const [method, setMethod] = useState<ClaudeSignInMethod>('claudeai');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  /** Asking Claude for a link, before the server has reported a phase. */
  const [opening, setOpening] = useState(autoStart);
  const [message, setMessage] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const done = useRef(false);

  const active = isActive(status);
  const here = !status.accountId || status.accountId === accountId;

  const apply = useCallback(
    (next: ClaudeSignInStatus) => {
      setStatus(next);
      onActiveChange?.(isActive(next));
      if (next.phase === 'success' && next.accountId === accountId && !done.current) {
        done.current = true;
        setCode('');
        onSignedIn();
      }
    },
    [accountId, onActiveChange, onSignedIn],
  );

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const timer = window.setTimeout(
      () =>
        api.claudeSignInStatus().then(
          (next) => alive && apply(next),
          () => alive && setRetry((n) => n + 1),
        ),
      status.phase === 'awaiting-code' ? 4000 : 1200,
    );
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active, status, retry, apply]);

  useAppResume(() => {
    if (active) api.claudeSignInStatus().then(apply).catch(() => undefined);
  });

  const run = async (action: () => Promise<ClaudeSignInStatus>) => {
    setBusy(true);
    setMessage(null);
    try {
      apply(await action());
    } catch (err) {
      setMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const start = async (how: ClaudeSignInMethod, replace = false) => {
    done.current = false;
    setCode('');
    setMethod(how);
    setOpening(true);
    await run(async () => {
      if (replace) await api.claudeSignInCancel();
      return api.claudeSignInStart(accountId, how);
    });
    setOpening(false);
  };

  // Pick up a sign-in that is already running, for example after the page was reloaded.
  useEffect(() => {
    let alive = true;
    api
      .claudeSignInStatus()
      .catch((): ClaudeSignInStatus => ({ phase: 'idle' }))
      .then((next) => {
        if (!alive) return;
        if (isActive(next)) {
          if (next.method) setMethod(next.method);
          setOpening(false);
          apply(next);
        } else if (autoStart) void start(method);
      });
    return () => {
      alive = false;
    };
  }, [accountId]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = () => {
    if (code.trim()) void run(() => api.claudeSignInSubmit(code.trim()));
  };
  const cancel = (
    <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void run(api.claudeSignInCancel)}>
      <X size={14} />
      Cancel
    </button>
  );

  if (active && !here) {
    return (
      <div className="gsi">
        <div className="gsi-state" role="status">
          <span>Another Claude sign-in is running. Finish or cancel it first.</span>
          {cancel}
        </div>
      </div>
    );
  }

  const minutesLeft = status.expiresInMs === undefined ? undefined : Math.max(1, Math.round(status.expiresInMs / 60_000));
  const methodSelect = (label: string, onChange: (next: ClaudeSignInMethod) => void) => (
    <select
      className="field-select"
      aria-label={label}
      value={method}
      disabled={busy}
      onChange={(e) => onChange(e.target.value as ClaudeSignInMethod)}
    >
      {METHODS.map((m) => (
        <option key={m.id} value={m.id}>
          {m.label}
        </option>
      ))}
    </select>
  );

  const problem = message ?? (here && status.phase === 'error' ? status.error : undefined);
  return (
    <div className="gsi">
      {problem && (
        <div className="gsi-state gsi-err" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{problem}</span>
        </div>
      )}

      {(opening || status.phase === 'starting' || status.phase === 'verifying') && (
        <div className="gsi-state" role="status">
          <RefreshCw size={15} className="spin" aria-hidden="true" />
          <span>
            {status.phase === 'verifying' && !opening ? 'Claude is checking the code…' : 'Getting the sign-in link from Claude…'}
          </span>
          {active && !opening && cancel}
        </div>
      )}

      {status.phase === 'awaiting-code' && !opening && (
        // Not a <form>: this sits inside the page's own form, and nested forms submit the outer one.
        <div className="gsi-steps">
          <div className="gsi-step">
            <span className="gsi-num" aria-hidden="true">
              1
            </span>
            <div className="gsi-step-body">
              <label className="gsi-step-title" htmlFor="claude-link">
                Open this link in a browser and sign in
              </label>
              <div className="settings-inline">
                <input
                  id="claude-link"
                  type="text"
                  className="field-input gsi-code"
                  value={status.authorizationUrl ?? ''}
                  readOnly
                  onFocus={(e) => e.currentTarget.select()}
                />
                <CopyButton value={status.authorizationUrl ?? ''} label="the sign-in link" />
              </div>
              <div className="gsi-actions">
                <a className="btn btn-primary" href={status.authorizationUrl} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={14} />
                  Open Claude sign-in
                </a>
                {methodSelect('How to sign in. Changing it gets a new link.', (next) => void start(next, true))}
              </div>
              <div className="gsi-help">Any browser on any device will do.</div>
            </div>
          </div>
          <div className="gsi-step">
            <span className="gsi-num" aria-hidden="true">
              2
            </span>
            <div className="gsi-step-body">
              <label className="gsi-step-title" htmlFor="claude-code">
                Paste the code Claude shows you
              </label>
              <input
                id="claude-code"
                type="text"
                className="field-input gsi-code"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter') return;
                  e.preventDefault();
                  submit();
                }}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
              />
              <div className="gsi-actions">
                <button type="button" className="btn btn-primary" disabled={busy || !code.trim()} onClick={submit}>
                  <Check size={14} />
                  Finish sign-in
                </button>
                {cancel}
              </div>
              <div className="gsi-help">
                The code goes straight to Claude on the server. Graviton does not keep it.
                {minutesLeft !== undefined && ` This sign-in expires in about ${minutesLeft} min.`}
              </div>
            </div>
          </div>
        </div>
      )}

      {!active && !opening && (
        <div className="gsi-actions">
          {methodSelect('How to sign in', setMethod)}
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void start(method)}>
            <LogIn size={14} />
            {status.phase === 'error' ? 'Try again' : 'Sign in'}
          </button>
        </div>
      )}
    </div>
  );
}
