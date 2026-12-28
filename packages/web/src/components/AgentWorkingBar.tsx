import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bot,
  Brain,
  FileEdit,
  FileText,
  Minimize2,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import {
  WorkingPhraseDeck,
  deriveWorkingSnapshot,
  deriveWorkerWorkingSnapshot,
  formatElapsedClock,
  formatWorkingLine,
  type ModelDescriptor,
  type PendingSecretRequest,
  type Session,
  type SwarmWorker,
  type ToolCallItem,
  type WorkingPhase,
  type WorkingSnapshot,
} from '@graviton/shared';
import { ModelIcon, resolveModelFamily } from './ModelIcon';
import { useAppResume } from '../lib/page-lifecycle';
import '../styles/agent-working.css';

const PHRASE_ROTATE_MS = 4_200;
const PHASE_CHANGE_MIN_DWELL_MS = 2_600;
const CLOCK_FAST_MS = 100;
const CLOCK_SLOW_MS = 1_000;

function isUrgentPhase(phase: WorkingPhase): boolean {
  return phase === 'waiting_permission' || phase === 'compacting';
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    setReduced(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  return reduced;
}

/**
 * Isolated live elapsed clock leaf component.
 * Ticks at 100ms under 60s (showing tenths like `4.2s`) and steps down to 1000ms
 * once past 1 minute (or under `prefers-reduced-motion`). Pauses automatically
 * while the tab is hidden and snaps cleanly on foreground resume.
 */
const ElapsedClock = memo(function ElapsedClock({
  startedAt,
  paused = false,
}: {
  startedAt: number;
  paused?: boolean;
}) {
  const reducedMotion = usePrefersReducedMotion();
  const [now, setNow] = useState(() => Date.now());

  const elapsedMs = Math.max(0, now - startedAt);
  const useFastCadence = !reducedMotion && elapsedMs < 60_000;

  useAppResume(
    useCallback(() => {
      setNow(Date.now());
    }, []),
  );

  useEffect(() => {
    let timer: number | null = null;
    const intervalMs = useFastCadence ? CLOCK_FAST_MS : CLOCK_SLOW_MS;

    const start = () => {
      if (timer !== null) return;
      setNow(Date.now());
      timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    };

    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else start();
    };

    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      start();
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [startedAt, useFastCadence]);

  const formatted = formatElapsedClock(elapsedMs, { tenths: !reducedMotion });

  return (
    <span
      className="aw-timer"
      aria-live="off"
      title={paused ? `Waiting for input · ${formatted} elapsed` : `${formatted} elapsed`}
    >
      <span className="aw-timer-dot" aria-hidden="true" />
      <span>{formatted}</span>
    </span>
  );
});

function PhaseIcon({
  phase,
  toolKind,
}: {
  phase: WorkingPhase;
  toolKind?: ToolCallItem['kind'];
}) {
  if (phase === 'waiting_permission') return <ShieldAlert size={11} aria-hidden="true" />;
  if (phase === 'compacting') return <Minimize2 size={11} aria-hidden="true" />;
  if (phase === 'subagent') return <Bot size={11} aria-hidden="true" />;
  if (phase === 'writing') return <Sparkles size={11} aria-hidden="true" />;
  if (phase === 'editing') return <FileEdit size={11} aria-hidden="true" />;
  if (phase === 'command') return <Terminal size={11} aria-hidden="true" />;
  if (phase === 'exploring') {
    if (toolKind === 'read') return <FileText size={11} aria-hidden="true" />;
    if (toolKind === 'mcp') return <Wrench size={11} aria-hidden="true" />;
    return <Search size={11} aria-hidden="true" />;
  }
  return <Brain size={11} aria-hidden="true" />;
}

/**
 * Graviton Orbital Core emblem: dual counter-rotating tilted spacetime orbits
 * with luminous orbiting satellite particle(s) surrounding the active model mark.
 */
const OrbitalCore = memo(function OrbitalCore({
  snapshot,
  compact = false,
}: {
  snapshot: WorkingSnapshot;
  compact?: boolean;
}) {
  const iconSize = compact ? 11 : 13;
  const dualSatellites = snapshot.phase === 'subagent';

  return (
    <span className="aw-orb" aria-hidden="true">
      <span className="aw-orb-halo" />
      <svg
        className="aw-orb-svg"
        viewBox="0 0 32 32"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
        aria-hidden="true"
      >
        {/* Subtle circular spacetime aperture */}
        <circle
          cx="16"
          cy="16"
          r="12.8"
          stroke="currentColor"
          strokeOpacity="0.16"
          strokeWidth="0.9"
          strokeDasharray="2 3"
        />

        {/* Primary tilted elliptical orbit */}
        <g transform="translate(16 16) rotate(-25) scale(1 0.52)">
          <circle
            cx="0"
            cy="0"
            r="13.4"
            stroke="currentColor"
            strokeOpacity="0.18"
            strokeWidth="1.05"
          />
          <g className="aw-orbit-spin aw-orbit-primary">
            <circle cx="0" cy="0" r="15.5" fill="none" stroke="none" />
            <circle
              cx="0"
              cy="0"
              r="13.4"
              stroke="currentColor"
              strokeOpacity="0.72"
              strokeWidth="1.45"
              strokeDasharray="24 62"
              strokeLinecap="round"
            />
            <circle cx="13.4" cy="0" r="3.4" fill="currentColor" fillOpacity="0.24" />
            <circle cx="13.4" cy="0" r="1.95" fill="currentColor" />
          </g>
        </g>

        {/* Secondary counter-rotating orbit */}
        <g transform="translate(16 16) rotate(35) scale(1 0.52)">
          <circle
            cx="0"
            cy="0"
            r="12.6"
            stroke="currentColor"
            strokeOpacity="0.14"
            strokeWidth="0.95"
          />
          <g className="aw-orbit-spin aw-orbit-secondary">
            <circle cx="0" cy="0" r="15.5" fill="none" stroke="none" />
            <circle
              cx="0"
              cy="0"
              r="12.6"
              stroke="currentColor"
              strokeOpacity="0.48"
              strokeWidth="1.2"
              strokeDasharray="15 66"
              strokeLinecap="round"
            />
            {dualSatellites && (
              <>
                <circle cx="-12.6" cy="0" r="3.1" fill="currentColor" fillOpacity="0.22" />
                <circle cx="-12.6" cy="0" r="1.75" fill="currentColor" />
              </>
            )}
          </g>
        </g>
      </svg>

      <span className="aw-orb-core">
        <ModelIcon
          model={snapshot.modelMeta?.upstreamModelId ?? snapshot.modelId}
          label={snapshot.modelMeta?.label ?? snapshot.modelFullName}
          provider={snapshot.modelMeta?.providerName ?? snapshot.modelMeta?.provider}
          family={snapshot.modelMeta?.family}
          size={iconSize}
        />
      </span>
    </span>
  );
});

interface WorkingBarCoreProps {
  scopeId: string;
  snapshot: WorkingSnapshot;
  playful: boolean;
  compact?: boolean;
}

const WorkingBarCore = memo(function WorkingBarCore({
  scopeId,
  snapshot,
  playful,
  compact = false,
}: WorkingBarCoreProps) {
  const [deck] = useState(() => new WorkingPhraseDeck());

  // Stabilize startedAt so optimistic->server turn reconciliation never causes backward timer jumps.
  const [anchor, setAnchor] = useState<{
    scopeId: string;
    turnId?: string;
    isOptimistic?: boolean;
    startedAt: number;
  }>(() => ({
    scopeId,
    turnId: snapshot.turnId,
    isOptimistic: snapshot.isOptimistic,
    startedAt: snapshot.startedAt,
  }));

  const stableStartedAt = (() => {
    if (anchor.scopeId !== scopeId) return snapshot.startedAt;
    if (anchor.isOptimistic && !snapshot.isOptimistic) return anchor.startedAt;
    if (anchor.turnId === snapshot.turnId) return anchor.startedAt;
    return snapshot.startedAt;
  })();

  useEffect(() => {
    setAnchor((prev) => {
      if (
        prev.scopeId === scopeId &&
        prev.turnId === snapshot.turnId &&
        prev.isOptimistic === snapshot.isOptimistic
      ) {
        return prev;
      }
      if (prev.scopeId === scopeId && prev.isOptimistic && !snapshot.isOptimistic) {
        return {
          scopeId,
          turnId: snapshot.turnId,
          isOptimistic: false,
          startedAt: prev.startedAt,
        };
      }
      return {
        scopeId,
        turnId: snapshot.turnId,
        isOptimistic: snapshot.isOptimistic,
        startedAt: snapshot.startedAt,
      };
    });
  }, [scopeId, snapshot.turnId, snapshot.isOptimistic, snapshot.startedAt]);

  const [phraseState, setPhraseState] = useState<{ text: string; seq: number }>(() => ({
    text: deck.next(snapshot.phase, Math.max(0, Date.now() - stableStartedAt), playful),
    seq: 1,
  }));

  const lastScopeTurnRef = useRef<string>(`${scopeId}:${snapshot.turnId ?? ''}`);
  const lastPhaseRef = useRef<WorkingPhase>(snapshot.phase);
  const lastPlayfulRef = useRef<boolean>(playful);
  const lastChangeAtRef = useRef<number>(Date.now());
  const phaseRef = useRef<WorkingPhase>(snapshot.phase);
  const playfulRef = useRef<boolean>(playful);
  const startedAtRef = useRef<number>(stableStartedAt);
  const [cycleResetNonce, setCycleResetNonce] = useState(0);

  phaseRef.current = snapshot.phase;
  playfulRef.current = playful;
  startedAtRef.current = stableStartedAt;

  const advancePhrase = useCallback(
    (phase: WorkingPhase, isPlayful: boolean, started: number) => {
      const elapsed = Math.max(0, Date.now() - started);
      const nextText = deck.next(phase, elapsed, isPlayful);
      lastChangeAtRef.current = Date.now();
      setPhraseState((prev) =>
        prev.text === nextText ? prev : { text: nextText, seq: prev.seq + 1 },
      );
    },
    [deck],
  );

  // React to scope/turn/phase/playful changes with anti-flicker dwell protection.
  useEffect(() => {
    const scopeTurnKey = `${scopeId}:${snapshot.turnId ?? ''}`;
    const prevScope = lastScopeTurnRef.current.split(':')[0];
    const scopeChanged = prevScope !== scopeId;
    const playfulChanged = lastPlayfulRef.current !== playful;
    const prevPhase = lastPhaseRef.current;
    const phaseChanged = prevPhase !== snapshot.phase;

    lastScopeTurnRef.current = scopeTurnKey;
    lastPlayfulRef.current = playful;
    lastPhaseRef.current = snapshot.phase;

    if (scopeChanged) {
      deck.reset();
      advancePhrase(snapshot.phase, playful, stableStartedAt);
      setCycleResetNonce((n) => n + 1);
      return;
    }

    if (playfulChanged) {
      advancePhrase(snapshot.phase, playful, stableStartedAt);
      setCycleResetNonce((n) => n + 1);
      return;
    }

    if (phaseChanged) {
      const urgent = isUrgentPhase(snapshot.phase) || isUrgentPhase(prevPhase);
      const dwell = Date.now() - lastChangeAtRef.current;
      if (urgent || !playful || dwell >= PHASE_CHANGE_MIN_DWELL_MS) {
        advancePhrase(snapshot.phase, playful, stableStartedAt);
        setCycleResetNonce((n) => n + 1);
      }
    }
  }, [scopeId, snapshot.turnId, snapshot.phase, playful, stableStartedAt, advancePhrase, deck]);

  // Periodic hilarious phrase rotation (paused while document is hidden or playful is off).
  useEffect(() => {
    if (!playful) return;
    let timer: number | null = null;

    const start = () => {
      if (timer !== null) return;
      timer = window.setInterval(() => {
        advancePhrase(phaseRef.current, playfulRef.current, startedAtRef.current);
      }, PHRASE_ROTATE_MS);
    };

    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else start();
    };

    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      start();
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [playful, cycleResetNonce, advancePhrase]);

  const handleManualCycle = useCallback(() => {
    if (!playfulRef.current) return;
    advancePhrase(phaseRef.current, true, startedAtRef.current);
    setCycleResetNonce((n) => n + 1);
  }, [advancePhrase]);

  const family = useMemo(
    () =>
      resolveModelFamily({
        model: snapshot.modelMeta?.upstreamModelId ?? snapshot.modelId,
        label: snapshot.modelMeta?.label ?? snapshot.modelFullName,
        provider: snapshot.modelMeta?.providerName ?? snapshot.modelMeta?.provider,
        family: snapshot.modelMeta?.family,
      }),
    [snapshot.modelId, snapshot.modelFullName, snapshot.modelMeta],
  );

  const fullLine = formatWorkingLine(snapshot.modelDisplayName, phraseState.text);

  return (
    <div
      className={`aw-bar${compact ? ' aw-compact' : ''}`}
      data-phase={snapshot.phase}
      data-family={family}
      role="status"
      aria-label={`${fullLine} (${snapshot.phaseLabel})`}
    >
      <span className="aw-ribbon" aria-hidden="true" />

      <OrbitalCore snapshot={snapshot} compact={compact} />

      <button
        type="button"
        className={`aw-copy-btn${playful ? '' : ' static'}`}
        tabIndex={-1}
        title={playful ? `${fullLine} · Click for another status` : fullLine}
        onMouseDown={(e) => {
          // Keep composer textarea focused while clicking for another quip
          e.preventDefault();
        }}
        onClick={handleManualCycle}
      >
        <span className="aw-model">{snapshot.modelDisplayName}</span>
        <span key={phraseState.seq} className="aw-phrase-track">
          <span className="aw-phrase-text">{phraseState.text}</span>
          {snapshot.phase !== 'waiting_permission' && (
            <span className="aw-dots" aria-hidden="true">
              <span className="aw-dot" />
              <span className="aw-dot" />
              <span className="aw-dot" />
            </span>
          )}
        </span>
      </button>

      <div className="aw-meta">
        {!compact && (
          <span className="aw-phase-pill" data-phase={snapshot.phase}>
            <PhaseIcon phase={snapshot.phase} toolKind={snapshot.toolKind} />
            <span>{snapshot.phaseLabel}</span>
          </span>
        )}
        <ElapsedClock
          startedAt={stableStartedAt}
          paused={snapshot.phase === 'waiting_permission'}
        />
      </div>
    </div>
  );
});

export interface AgentWorkingBarProps {
  session: Session | null;
  models?: ModelDescriptor[];
  pendingSecrets?: PendingSecretRequest[];
  playful?: boolean;
}

/**
 * Live animated agent working indicator docked directly above the chat Composer.
 * Displays a Graviton orbital core emblem, the active model name with rotating
 * context-aware humorous status copy, current phase badge, and live elapsed timer.
 */
export const AgentWorkingBar = memo(function AgentWorkingBar({
  session,
  models,
  pendingSecrets = [],
  playful = true,
}: AgentWorkingBarProps) {
  const snapshot = useMemo(
    () => deriveWorkingSnapshot(session, models, pendingSecrets.length),
    [session, models, pendingSecrets.length],
  );

  // The approval, question or secret card already says the agent is waiting.
  if (!session || !snapshot || snapshot.phase === 'waiting_permission') return null;

  return (
    <div className="aw-wrap">
      <div className="chat-input-column">
        <WorkingBarCore
          scopeId={session.id}
          snapshot={snapshot}
          playful={playful}
        />
      </div>
    </div>
  );
});

export interface SwarmWorkerWorkingBarProps {
  worker: SwarmWorker;
  models?: ModelDescriptor[];
  playful?: boolean;
}

/**
 * Compact animated working indicator docked right above the Swarm Worker Inspector composer.
 */
export const SwarmWorkerWorkingBar = memo(function SwarmWorkerWorkingBar({
  worker,
  models,
  playful = true,
}: SwarmWorkerWorkingBarProps) {
  const snapshot = useMemo(
    () => deriveWorkerWorkingSnapshot(worker, models),
    [worker, models],
  );

  if (!snapshot) return null;

  return (
    <div className="swb-insp-working">
      <WorkingBarCore
        scopeId={`worker:${worker.id}`}
        snapshot={snapshot}
        playful={playful}
        compact
      />
    </div>
  );
});
