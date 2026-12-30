import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, ExternalLink, LogIn, RefreshCw, X } from 'lucide-react';
import type { GoogleSignInStatus } from '@graviton/shared';
import { copyText } from '../lib/clipboard';
import { api } from '../lib/api';
import { useAppResume } from '../lib/page-lifecycle';

export interface GoogleSignInProps {
  /** Account profile ID to sign into (defaults to active/primary). */
  profileId?: string;
  /** Human-readable profile name shown in status messages. */
  profileName?: string;
  /** Called once agy confirms the sign-in, so the app can refresh runtime status. */
  onSignedIn: () => Promise<void> | void;
  /** Notifies parent when the sign-in flow phase changes. */
  onPhaseChange?: (phase: GoogleSignInStatus['phase'], activeProfileId?: string) => void;
  disabled?: boolean;
}

const IDLE: GoogleSignInStatus = { phase: 'idle' };

/** Sign in with a Google account from any device: open the link, paste the code Google shows. */
export function GoogleSignIn({
  profileId,
  profileName,
  onSignedIn,
  onPhaseChange,
  disabled,
}: GoogleSignInProps) {
  const [status, setStatus] = useState<GoogleSignInStatus>(IDLE);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const notifiedRef = useRef(false);

  const isForThisProfile =
    !profileId || !status.profileId || status.profileId === profileId;

  const apply = useCallback(
    (next: GoogleSignInStatus) => {
      setStatus(next);
      onPhaseChange?.(next.phase, next.profileId);
      if (
        next.phase === 'success' &&
        (!profileId || !next.profileId || next.profileId === profileId) &&
        !notifiedRef.current
      ) {
        notifiedRef.current = true;
        setCode('');
        void Promise.resolve(onSignedIn()).catch(() => undefined);
      }
    },
    [onPhaseChange, onSignedIn, profileId],
  );

  // Pick up a flow that is already running (for example after a page reload).
  useEffect(() => {
    let alive = true;
    setMessage(null);
    setCode('');
    notifiedRef.current = false;
    api
      .googleSignInStatus()
      .then((next) => {
        // Only adopt a flow that is still running; a stale error or success is not news.
        if (alive && ['starting', 'awaiting-code', 'verifying'].includes(next.phase)) {
          setStatus(next);
        } else if (alive) {
          setStatus(IDLE);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [profileId]);

  const active =
    status.phase === 'starting' || status.phase === 'awaiting-code' || status.phase === 'verifying';
  const activeHere = active && isForThisProfile;
  const activeElsewhere = active && !isForThisProfile;

  const [pollTick, setPollTick] = useState(0);

  // Poll while a flow is active so progress, timeouts and success show up without a click.
  // Reschedules even after a transient network error (e.g. returning from Google OAuth on mobile).
  useEffect(() => {
    if (!active) return;
    let alive = true;
    const delay = status.phase === 'awaiting-code' ? 4000 : 1200;
    const timer = window.setTimeout(() => {
      api
        .googleSignInStatus()
        .then((next) => {
          if (alive) apply(next);
        })
        .catch(() => {
          if (alive) setPollTick((t) => t + 1);
        });
    }, delay);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [active, status, pollTick, apply]);

  // Immediately re-check OAuth progress when returning from the Google sign-in tab/app.
  useAppResume(() => {
    if (!active) return;
    api
      .googleSignInStatus()
      .then(apply)
      .catch(() => undefined);
  });

  const start = async () => {
    setBusy(true);
    setMessage(null);
    setCode('');
    notifiedRef.current = false;
    try {
      apply(await api.googleSignInStart(profileId));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not start sign-in');
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    if (!code.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      apply(await api.googleSignInSubmit(code.trim()));
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not send the code');
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    setBusy(true);
    setMessage(null);
    try {
      apply(await api.googleSignInCancel());
      setCode('');
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Could not cancel');
    } finally {
      setBusy(false);
    }
  };

  const copyLink = async () => {
    if (!status.authorizationUrl) return;
    try {
      await copyText(status.authorizationUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const minutesLeft =
    status.expiresInMs !== undefined ? Math.max(1, Math.round(status.expiresInMs / 60_000)) : undefined;

  const displayPhase = isForThisProfile ? status.phase : 'idle';
  const targetLabel = profileName ? `"${profileName}"` : 'this account';

  return (
    <div className="gsi" data-phase={displayPhase}>
      {activeElsewhere && (
        <div className="gsi-state" role="status">
          <RefreshCw size={15} className="spin" aria-hidden="true" />
          <span>Another Google sign-in is already running. Finish or cancel it first.</span>
          <button type="button" className="btn btn-ghost xs" disabled={busy} onClick={() => void cancel()}>
            Cancel it
          </button>
        </div>
      )}

      {displayPhase === 'success' && (
        <div className="gsi-state gsi-ok" role="status">
          <Check size={15} aria-hidden="true" />
          <span>Signed in {targetLabel} with Google.</span>
        </div>
      )}

      {(displayPhase === 'error' || message) && (
        <div className="gsi-state gsi-err" role="alert">
          <AlertTriangle size={15} aria-hidden="true" />
          <span>{message ?? status.error ?? 'Sign-in failed. Try again.'}</span>
        </div>
      )}

      {activeHere && status.phase === 'starting' && (
        <div className="gsi-state" role="status">
          <RefreshCw size={15} className="spin" aria-hidden="true" />
          <span>Starting sign-in for {targetLabel}. This can take a few seconds.</span>
        </div>
      )}

      {activeHere && status.phase === 'awaiting-code' && (
        // Not a <form>: this panel sits inside Settings' own form, and nested forms submit the outer one.
        <div className="gsi-steps">
          <div className="gsi-step">
            <span className="gsi-num" aria-hidden="true">
              1
            </span>
            <div className="gsi-step-body">
              <div className="gsi-step-title">Open Google and sign in</div>
              <div className="gsi-actions">
                <a
                  className="btn btn-primary"
                  href={status.authorizationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ExternalLink size={14} />
                  <span>Open Google sign-in</span>
                </a>
                <button type="button" className="btn btn-ghost" onClick={() => void copyLink()}>
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                  <span>{copied ? 'Copied' : 'Copy link'}</span>
                </button>
              </div>
              <div className="gsi-help">Works on any device, including this phone.</div>
            </div>
          </div>
          <div className="gsi-step">
            <span className="gsi-num" aria-hidden="true">
              2
            </span>
            <div className="gsi-step-body">
              <label className="gsi-step-title" htmlFor="gsi-code">
                Paste the code Google shows you
              </label>
              <input
                id="gsi-code"
                type="text"
                className="field-input gsi-code"
                placeholder="Code, or the full address of the page"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void submit();
                  }
                }}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                inputMode="text"
                enterKeyHint="go"
              />
              <div className="gsi-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !code.trim()}
                  onClick={() => void submit()}
                >
                  <Check size={14} />
                  <span>{busy ? 'Sending...' : 'Finish sign-in'}</span>
                </button>
                <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void cancel()}>
                  <X size={14} />
                  <span>Cancel</span>
                </button>
              </div>
              {minutesLeft !== undefined && (
                <div className="gsi-help">This sign-in expires in about {minutesLeft} min.</div>
              )}
            </div>
          </div>
        </div>
      )}

      {activeHere && status.phase === 'verifying' && (
        <div className="gsi-state" role="status">
          <RefreshCw size={15} className="spin" aria-hidden="true" />
          <span>Checking the code with Google...</span>
          <button type="button" className="btn btn-ghost xs" disabled={busy} onClick={() => void cancel()}>
            Cancel
          </button>
        </div>
      )}

      {!active && (
        <div className="gsi-actions">
          <button type="button" className="btn btn-primary" disabled={busy || disabled} onClick={() => void start()}>
            <LogIn size={14} />
            <span>
              {displayPhase === 'success'
                ? 'Sign in again'
                : displayPhase === 'error'
                  ? 'Try again'
                  : profileName
                    ? `Sign in "${profileName}"`
                    : 'Sign in with Google'}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}
