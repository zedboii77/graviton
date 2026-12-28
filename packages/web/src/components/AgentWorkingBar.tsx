import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  formatElapsedClock,
  formatWorkingLine,
  type ModelDescriptor,
  type PendingSecretRequest,
  type Session,
  type ToolCallItem,
  type WorkingPhase,
  type WorkingSnapshot,
} from '@graviton/shared';
import { ModelIcon, resolveModelFamily } from './ModelIcon';
import { useAppResume } from '../lib/page-lifecycle';
import {
  HORIZON_VIEWBOX_HEIGHT,
  buildHorizonTicksPath,
  createHorizonState,
  sampleHorizon,
  stepHorizon,
  type HorizonState,
} from '../lib/working-horizon';
import '../styles/agent-working.css';

const PHRASE_ROTATE_MS = 4_200;
const PHASE_CHANGE_MIN_DWELL_MS = 2_600;
const PHRASE_EXIT_MS = 280;
const BAR_EXIT_MS = 220;
const CLOCK_FAST_MS = 100;
const CLOCK_SLOW_MS = 1_000;

function isUrgentPhase(phase: WorkingPhase): boolean {
  return phase === 'waiting_permission' || phase === 'compacting';
}

/**
 * Isolated live elapsed clock leaf component.
 * Ticks at 100ms under 60s (showing tenths like `4.2s`) and steps down to 1000ms
 * once past 1 minute. Pauses automatically while hidden or exiting and snaps
 * cleanly on foreground resume.
 */
const ElapsedClock = memo(function ElapsedClock({
  startedAt,
  paused = false,
}: {
  startedAt: number;
  paused?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());

  const elapsedMs = Math.max(0, now - startedAt);
  const useFastCadence = elapsedMs < 60_000;

  useAppResume(
    useCallback(() => {
      if (!paused) setNow(Date.now());
    }, [paused]),
  );

  useEffect(() => {
    if (paused) return;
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
  }, [startedAt, useFastCadence, paused]);

  const formatted = formatElapsedClock(elapsedMs, { tenths: true });

  return (
    <span
      className="aw-timer aw-live"
      aria-live="off"
      title={paused ? `${formatted} elapsed` : `${formatted} elapsed`}
    >
      <span className="aw-timer-dot aw-live" aria-hidden="true" />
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
  if (phase === 'waiting_permission') return <ShieldAlert size={9.5} aria-hidden="true" />;
  if (phase === 'compacting') return <Minimize2 size={9.5} aria-hidden="true" />;
  if (phase === 'subagent') return <Bot size={9.5} aria-hidden="true" />;
  if (phase === 'writing') return <Sparkles size={9.5} aria-hidden="true" />;
  if (phase === 'editing') return <FileEdit size={9.5} aria-hidden="true" />;
  if (phase === 'command') return <Terminal size={9.5} aria-hidden="true" />;
  if (phase === 'exploring') {
    if (toolKind === 'read') return <FileText size={9.5} aria-hidden="true" />;
    if (toolKind === 'mcp') return <Wrench size={9.5} aria-hidden="true" />;
    return <Search size={9.5} aria-hidden="true" />;
  }
  return <Brain size={9.5} aria-hidden="true" />;
}

/**
 * Live Graviton Horizon curve along the upper seam of the docked tray.
 * Updates SVG path and orb geometry directly in `requestAnimationFrame`
 * (zero React re-renders per frame) with smooth phase morphing and automatic
 * background-tab suspension.
 */
const GravityHorizonSeam = memo(function GravityHorizonSeam({
  phase,
  subagentCount,
  exiting,
}: {
  phase: WorkingPhase;
  subagentCount: number;
  exiting: boolean;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const curveRef = useRef<SVGPathElement>(null);
  const haloRefs = useRef<Array<SVGCircleElement | null>>([null, null, null]);
  const dotRefs = useRef<Array<SVGCircleElement | null>>([null, null, null]);
  const [width, setWidth] = useState(0);

  const stateRef = useRef<HorizonState | null>(null);
  const targetRef = useRef({ phase, subagentCount, exiting });
  targetRef.current = { phase, subagentCount, exiting };

  useLayoutEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const measure = () => setWidth(Math.round(el.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const ticksPath = useMemo(() => buildHorizonTicksPath(width), [width]);

  const paintFrame = useCallback((frame: ReturnType<typeof sampleHorizon>) => {
    const curve = curveRef.current;
    if (curve) {
      curve.setAttribute('d', frame.curvePath);
    }
    for (let i = 0; i < 3; i += 1) {
      const orb = frame.orbs[i];
      const halo = haloRefs.current[i];
      const dot = dotRefs.current[i];
      if (!halo || !dot) continue;
      if (!orb || orb.opacity <= 0.01) {
        halo.setAttribute('opacity', '0');
        dot.setAttribute('opacity', '0');
        continue;
      }
      const x = orb.x.toFixed(2);
      const y = orb.y.toFixed(2);
      const toneClass = orb.tone === 'secondary' ? 'is-secondary' : 'is-primary';
      halo.setAttribute('cx', x);
      halo.setAttribute('cy', y);
      halo.setAttribute('r', orb.haloR.toFixed(2));
      halo.setAttribute('opacity', (orb.opacity * 0.28).toFixed(3));
      halo.setAttribute('class', `aw-horizon-halo aw-live ${toneClass}`);

      dot.setAttribute('cx', x);
      dot.setAttribute('cy', y);
      dot.setAttribute('r', orb.r.toFixed(2));
      dot.setAttribute('opacity', orb.opacity.toFixed(3));
      dot.setAttribute('class', `aw-horizon-orb aw-live ${toneClass}`);
    }
  }, []);

  useEffect(() => {
    if (width < 40) return;

    if (!stateRef.current) {
      stateRef.current = createHorizonState(targetRef.current.phase, targetRef.current.subagentCount);
    }

    let frameId = 0;
    let lastTs = 0;

    const tick = (ts: number) => {
      const st = stateRef.current;
      if (!st) return;
      const dt = lastTs > 0 ? (ts - lastTs) / 1000 : 0.016;
      lastTs = ts;
      const { phase: curPhase, subagentCount: curSub, exiting: curExit } = targetRef.current;
      stepHorizon(st, curPhase, curSub, curExit, dt);
      paintFrame(sampleHorizon(st, width));
      frameId = window.requestAnimationFrame(tick);
    };

    const start = () => {
      if (frameId !== 0) return;
      lastTs = 0;
      if (stateRef.current) {
        paintFrame(sampleHorizon(stateRef.current, width));
      }
      frameId = window.requestAnimationFrame(tick);
    };

    const stop = () => {
      if (frameId !== 0) {
        window.cancelAnimationFrame(frameId);
        frameId = 0;
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') stop();
      else start();
    };

    if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
      start();
    } else {
      paintFrame(sampleHorizon(stateRef.current, width));
    }
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [width, paintFrame]);

  return (
    <div ref={hostRef} className="aw-horizon" aria-hidden="true">
      {width >= 40 && (
        <svg
          className="aw-horizon-svg"
          width={width}
          height={HORIZON_VIEWBOX_HEIGHT}
          viewBox={`0 0 ${width} ${HORIZON_VIEWBOX_HEIGHT}`}
          fill="none"
          focusable="false"
        >
          <path className="aw-horizon-ticks" d={ticksPath} />
          <path ref={curveRef} className="aw-horizon-curve aw-live" />
          {[0, 1, 2].map((i) => (
            <React.Fragment key={i}>
              <circle
                ref={(el) => {
                  haloRefs.current[i] = el;
                }}
                className="aw-horizon-halo is-primary"
                cx="0"
                cy="0"
                r="0"
                opacity="0"
              />
              <circle
                ref={(el) => {
                  dotRefs.current[i] = el;
                }}
                className="aw-horizon-orb is-primary"
                cx="0"
                cy="0"
                r="0"
                opacity="0"
              />
            </React.Fragment>
          ))}
        </svg>
      )}
    </div>
  );
});

/**
 * Compact single-ring Graviton Orbital Core: clean 18px luminous orbital arc
 * surrounding the active model mark, expanding to opposing satellites for subagents.
 */
const OrbitalCore = memo(function OrbitalCore({
  snapshot,
}: {
  snapshot: WorkingSnapshot;
}) {
  const dualSatellites = snapshot.phase === 'subagent';

  return (
    <span className="aw-orb aw-live" aria-hidden="true">
      <svg
        className="aw-orb-svg aw-live"
        viewBox="0 0 20 20"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
        aria-hidden="true"
      >
        <circle
          cx="10"
          cy="10"
          r="8.2"
          stroke="currentColor"
          strokeOpacity="0.2"
          strokeWidth="1"
        />
      </svg>

      <svg
        className="aw-orb-ring aw-live"
        viewBox="0 0 20 20"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
        aria-hidden="true"
      >
        <circle
          cx="10"
          cy="10"
          r="8.2"
          stroke="currentColor"
          strokeOpacity="0.88"
          strokeWidth="1.35"
          strokeDasharray={dualSatellites ? '13 13 13 13' : '15 37'}
          strokeLinecap="round"
        />
        <circle cx="18.2" cy="10" r="1.55" fill="currentColor" />
        {dualSatellites && (
          <circle cx="1.8" cy="10" r="1.45" className="aw-orbit-sat-alt" />
        )}
      </svg>

      <span className="aw-orb-core">
        <ModelIcon
          model={snapshot.modelMeta?.upstreamModelId ?? snapshot.modelId}
          label={snapshot.modelMeta?.label ?? snapshot.modelFullName}
          provider={snapshot.modelMeta?.providerName ?? snapshot.modelMeta?.provider}
          family={snapshot.modelMeta?.family}
          size={10}
        />
      </span>
    </span>
  );
});

interface PhraseSlotState {
  current: { text: string; seq: number };
  outgoing: { text: string; seq: number } | null;
}

interface WorkingBarCoreProps {
  scopeId: string;
  snapshot: WorkingSnapshot;
  playful: boolean;
  exiting: boolean;
}

const WorkingBarCore = memo(function WorkingBarCore({
  scopeId,
  snapshot,
  playful,
  exiting,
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

  const [phraseSlot, setPhraseSlot] = useState<PhraseSlotState>(() => ({
    current: {
      text: deck.next(snapshot.phase, Math.max(0, Date.now() - stableStartedAt), playful),
      seq: 1,
    },
    outgoing: null,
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
    (phase: WorkingPhase, isPlayful: boolean, started: number, immediate = false) => {
      const elapsed = Math.max(0, Date.now() - started);
      const nextText = deck.next(phase, elapsed, isPlayful);
      lastChangeAtRef.current = Date.now();
      setPhraseSlot((prev) => {
        if (prev.current.text === nextText) return prev;
        return {
          current: { text: nextText, seq: prev.current.seq + 1 },
          outgoing: immediate ? null : prev.current,
        };
      });
    },
    [deck],
  );

  // Clear outgoing slot phrase once its roll-out transition finishes.
  useEffect(() => {
    if (!phraseSlot.outgoing) return;
    const timer = window.setTimeout(() => {
      setPhraseSlot((prev) => (prev.outgoing ? { ...prev, outgoing: null } : prev));
    }, PHRASE_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [phraseSlot.outgoing]);

  // React to scope/turn/phase/playful changes with anti-flicker dwell protection.
  useEffect(() => {
    if (exiting) return;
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
      advancePhrase(snapshot.phase, playful, stableStartedAt, true);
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
  }, [scopeId, snapshot.turnId, snapshot.phase, playful, stableStartedAt, exiting, advancePhrase, deck]);

  // Periodic status phrase rotation (paused while hidden, exiting, or playful is off).
  useEffect(() => {
    if (!playful || exiting) return;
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
  }, [playful, exiting, cycleResetNonce, advancePhrase]);

  const handleManualCycle = useCallback(() => {
    if (!playfulRef.current || exiting) return;
    advancePhrase(phaseRef.current, true, startedAtRef.current);
    setCycleResetNonce((n) => n + 1);
  }, [advancePhrase, exiting]);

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

  const fullLine = formatWorkingLine(snapshot.modelDisplayName, phraseSlot.current.text);

  return (
    <div
      className="aw-bar aw-live"
      data-phase={snapshot.phase}
      data-family={family}
      data-state={exiting ? 'exiting' : 'active'}
      role="status"
      aria-label={`${fullLine} (${snapshot.phaseLabel})`}
    >
      <GravityHorizonSeam
        phase={snapshot.phase}
        subagentCount={snapshot.activeSubagentCount}
        exiting={exiting}
      />

      <OrbitalCore snapshot={snapshot} />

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
        <span className="aw-phrase-slot">
          {phraseSlot.outgoing && (
            <span
              key={`out-${phraseSlot.outgoing.seq}`}
              className="aw-phrase-layer is-outgoing aw-live"
              aria-hidden="true"
            >
              <span className="aw-phrase-text aw-live">{phraseSlot.outgoing.text}</span>
            </span>
          )}
          <span
            key={`in-${phraseSlot.current.seq}`}
            className={`aw-phrase-layer${phraseSlot.outgoing ? ' is-incoming' : ''} aw-live`}
          >
            <span className="aw-phrase-text aw-live">{phraseSlot.current.text}</span>
          </span>
        </span>
      </button>

      <div className="aw-meta">
        <span className="aw-phase-pill aw-live" data-phase={snapshot.phase}>
          <PhaseIcon phase={snapshot.phase} toolKind={snapshot.toolKind} />
          <span>{snapshot.phaseLabel}</span>
        </span>
        <ElapsedClock
          startedAt={stableStartedAt}
          paused={exiting || snapshot.phase === 'waiting_permission'}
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
 * Compact Graviton Horizon working tray docked seamlessly into the top edge of
 * the chat Composer. Features a continuous phase-adaptive spacetime curve,
 * clean single-ring orbital core, smooth slot-roll status copy, and live timer.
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
  const activeSnapshot =
    session && snapshot && snapshot.phase !== 'waiting_permission' ? snapshot : null;

  const currentScopeId = session?.id ?? null;
  const [lastScopeId, setLastScopeId] = useState<string | null>(currentScopeId);
  const [lastActive, setLastActive] = useState<WorkingSnapshot | null>(activeSnapshot);
  const [isExiting, setIsExiting] = useState(false);

  if (currentScopeId !== lastScopeId) {
    setLastScopeId(currentScopeId);
    setLastActive(activeSnapshot);
    setIsExiting(false);
  } else if (activeSnapshot) {
    if (lastActive !== activeSnapshot || isExiting) {
      setLastActive(activeSnapshot);
      setIsExiting(false);
    }
  } else if (lastActive && !isExiting) {
    if (snapshot?.phase === 'waiting_permission') {
      setLastActive(null);
      setIsExiting(false);
    } else {
      setIsExiting(true);
    }
  }

  useEffect(() => {
    if (!isExiting) return;
    const timer = window.setTimeout(() => {
      setLastActive(null);
      setIsExiting(false);
    }, BAR_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [isExiting]);

  if (!lastScopeId || !lastActive) return null;

  return (
    <div className={`aw-wrap aw-live${isExiting ? ' is-exiting' : ''}`}>
      <div className="chat-input-column">
        <WorkingBarCore
          scopeId={lastScopeId}
          snapshot={lastActive}
          playful={playful}
          exiting={isExiting}
        />
      </div>
    </div>
  );
});
