import type { WorkingPhase } from '@graviton/shared';

export interface HorizonOrb {
  x: number;
  y: number;
  r: number;
  haloR: number;
  opacity: number;
  tone: 'primary' | 'secondary';
}

export interface HorizonFrame {
  curvePath: string;
  orbs: HorizonOrb[];
}

export interface HorizonState {
  time: number;
  /** Continuous phase accumulator for pendulum / sweep / edit orbits. */
  travel: number;
  /** Continuous 0..1 progress for left-to-right laminar streaming (`writing`). */
  stream: number;
  /** Continuous harmonic ripple phase (`command`). */
  ripplePhase: number;
  /** Smoothly damped motion parameters. */
  depth: number;
  spread: number;
  speed: number;
  rippleAmp: number;
  rippleFreq: number;
  /** Smoothly blended choreography weights (0..1). */
  scanWeight: number;
  editWeight: number;
  streamWeight: number;
  multiWeight: number;
  compactWeight: number;
  /** Smoothly damped subagent count for multi-body orbits. */
  subagentCount: number;
  /** Overall activity gain (1 when active, damps to 0 while exiting). */
  activity: number;
}

interface PhaseTargets {
  depth: number;
  spread: number;
  speed: number;
  rippleAmp: number;
  rippleFreq: number;
  scanWeight: number;
  editWeight: number;
  streamWeight: number;
  multiWeight: number;
  compactWeight: number;
}

const PHASE_TARGETS: Record<WorkingPhase, PhaseTargets> = {
  thinking: {
    depth: 2.35,
    spread: 44,
    speed: 1.05,
    rippleAmp: 0,
    rippleFreq: 0.055,
    scanWeight: 0,
    editWeight: 0,
    streamWeight: 0,
    multiWeight: 0,
    compactWeight: 0,
  },
  exploring: {
    depth: 2.25,
    spread: 29,
    speed: 2.1,
    rippleAmp: 0,
    rippleFreq: 0.06,
    scanWeight: 1,
    editWeight: 0,
    streamWeight: 0,
    multiWeight: 0,
    compactWeight: 0,
  },
  editing: {
    depth: 2.4,
    spread: 24,
    speed: 1.7,
    rippleAmp: 0.14,
    rippleFreq: 0.085,
    scanWeight: 0.25,
    editWeight: 1,
    streamWeight: 0,
    multiWeight: 0,
    compactWeight: 0,
  },
  command: {
    depth: 2.5,
    spread: 26,
    speed: 2.65,
    rippleAmp: 0.58,
    rippleFreq: 0.09,
    scanWeight: 0.45,
    editWeight: 0,
    streamWeight: 0,
    multiWeight: 0,
    compactWeight: 0,
  },
  writing: {
    depth: 2.2,
    spread: 38,
    speed: 1.4,
    rippleAmp: 0.1,
    rippleFreq: 0.045,
    scanWeight: 0,
    editWeight: 0,
    streamWeight: 1,
    multiWeight: 0,
    compactWeight: 0,
  },
  subagent: {
    depth: 2.25,
    spread: 28,
    speed: 1.65,
    rippleAmp: 0,
    rippleFreq: 0.06,
    scanWeight: 0,
    editWeight: 0,
    streamWeight: 0,
    multiWeight: 1,
    compactWeight: 0,
  },
  compacting: {
    depth: 2.35,
    spread: 32,
    speed: 1.55,
    rippleAmp: 0,
    rippleFreq: 0.05,
    scanWeight: 0,
    editWeight: 0,
    streamWeight: 0,
    multiWeight: 0,
    compactWeight: 1,
  },
  waiting_permission: {
    depth: 1.5,
    spread: 46,
    speed: 0.45,
    rippleAmp: 0,
    rippleFreq: 0.05,
    scanWeight: 0,
    editWeight: 0,
    streamWeight: 0,
    multiWeight: 0,
    compactWeight: 0,
  },
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function createHorizonState(phase: WorkingPhase, subagentCount: number): HorizonState {
  const target = PHASE_TARGETS[phase] ?? PHASE_TARGETS.thinking;
  return {
    time: 0,
    travel: 0.35,
    stream: 0.12,
    ripplePhase: 0,
    depth: target.depth,
    spread: target.spread,
    speed: target.speed,
    rippleAmp: target.rippleAmp,
    rippleFreq: target.rippleFreq,
    scanWeight: target.scanWeight,
    editWeight: target.editWeight,
    streamWeight: target.streamWeight,
    multiWeight: target.multiWeight,
    compactWeight: target.compactWeight,
    subagentCount: clamp(subagentCount || 2, 2, 3),
    activity: 1,
  };
}

/**
 * Advances continuous horizon physics with exponential damping so phase changes
 * morph seamlessly without resetting motion to frame zero.
 */
export function stepHorizon(
  state: HorizonState,
  phase: WorkingPhase,
  subagentCount: number,
  exiting: boolean,
  rawDt: number,
): void {
  const dt = clamp(rawDt, 0.001, 0.032);
  const target = PHASE_TARGETS[phase] ?? PHASE_TARGETS.thinking;
  const k = 1 - Math.exp(-5.2 * dt);
  const actK = 1 - Math.exp(-(exiting ? 11 : 7) * dt);

  state.depth = lerp(state.depth, target.depth, k);
  state.spread = lerp(state.spread, target.spread, k);
  state.speed = lerp(state.speed, target.speed, k);
  state.rippleAmp = lerp(state.rippleAmp, target.rippleAmp, k);
  state.rippleFreq = lerp(state.rippleFreq, target.rippleFreq, k);
  state.scanWeight = lerp(state.scanWeight, target.scanWeight, k);
  state.editWeight = lerp(state.editWeight, target.editWeight, k);
  state.streamWeight = lerp(state.streamWeight, target.streamWeight, k);
  state.multiWeight = lerp(state.multiWeight, target.multiWeight, k);
  state.compactWeight = lerp(state.compactWeight, target.compactWeight, k);
  state.subagentCount = lerp(state.subagentCount, clamp(subagentCount || 2, 2, 3), k);
  state.activity = lerp(state.activity, exiting ? 0 : 1, actK);

  state.time += dt;
  state.travel += dt * state.speed;
  state.stream = (state.stream + dt * 0.44) % 1;
  state.ripplePhase += dt * 7.8;
}

interface GravityWellSource {
  cx: number;
  depth: number;
  sigma: number;
}

function buildCurvePath(xs: number[], ys: number[]): string {
  const n = xs.length;
  if (n < 2) return '';
  let d = `M ${xs[0]!.toFixed(1)} ${ys[0]!.toFixed(2)}`;
  for (let i = 1; i < n - 1; i += 1) {
    const cx = xs[i]!;
    const cy = ys[i]!;
    const mx = (cx + xs[i + 1]!) * 0.5;
    const my = (cy + ys[i + 1]!) * 0.5;
    d += ` Q ${cx.toFixed(1)} ${cy.toFixed(2)} ${mx.toFixed(1)} ${my.toFixed(2)}`;
  }
  d += ` L ${xs[n - 1]!.toFixed(1)} ${ys[n - 1]!.toFixed(2)}`;
  return d;
}

export const HORIZON_BASELINE_Y = 2.0;
export const HORIZON_VIEWBOX_HEIGHT = 8;

/**
 * Samples the current bending spacetime curve and up to 3 orbiting mass orbs.
 */
export function sampleHorizon(state: HorizonState, width: number): HorizonFrame {
  if (width < 40) {
    return { curvePath: '', orbs: [] };
  }

  const wells: GravityWellSource[] = [];
  const rawOrbs: Array<{ x: number; r: number; haloR: number; opacity: number; tone: 'primary' | 'secondary' }> = [];

  const sigmaScale = clamp(width / 460, 0.55, 1);
  const spread = state.spread * sigmaScale;
  const modeSum = state.streamWeight + state.multiWeight + state.compactWeight;
  const soloWeight = clamp(1 - modeSum, 0, 1);

  // 1. Solo mass well (thinking / exploring / editing / command)
  if (soloWeight > 0.015) {
    const span = lerp(0.28, 0.41, state.scanWeight);
    const editStep = state.editWeight * 0.16 * Math.sin(state.travel * 3);
    const norm = clamp(0.5 + span * Math.sin(state.travel) + editStep * span, 0.07, 0.93);
    const cx = norm * width;
    wells.push({ cx, depth: state.depth * soloWeight, sigma: spread });
    rawOrbs.push({
      x: cx,
      r: 1.55,
      haloR: 3.8,
      opacity: soloWeight * state.activity,
      tone: 'primary',
    });
  }

  // 2. Laminar stream comet (writing)
  if (state.streamWeight > 0.015) {
    const u = state.stream;
    const fade = Math.sin(Math.PI * u);
    const cx = (0.04 + 0.92 * u) * width;
    const gain = state.streamWeight * fade;
    wells.push({ cx, depth: state.depth * gain, sigma: spread });
    rawOrbs.push({
      x: cx,
      r: 1.65,
      haloR: 4.2,
      opacity: gain * state.activity,
      tone: 'primary',
    });
  }

  // 3. Multi-body harmonic interference (subagents)
  if (state.multiWeight > 0.015) {
    const n1 = 0.5 + 0.34 * Math.sin(state.travel);
    const n2 = 0.5 + 0.31 * Math.sin(-state.travel * 0.76 + 1.9);
    const cx1 = n1 * width;
    const cx2 = n2 * width;
    const dEach = state.depth * 0.78 * state.multiWeight;
    wells.push({ cx: cx1, depth: dEach, sigma: spread * 0.9 });
    wells.push({ cx: cx2, depth: dEach * 0.92, sigma: spread * 0.85 });
    rawOrbs.push({
      x: cx1,
      r: 1.55,
      haloR: 3.7,
      opacity: state.multiWeight * state.activity,
      tone: 'primary',
    });
    rawOrbs.push({
      x: cx2,
      r: 1.4,
      haloR: 3.4,
      opacity: state.multiWeight * state.activity * 0.95,
      tone: 'secondary',
    });

    const thirdWeight = clamp(state.subagentCount - 2, 0, 1) * state.multiWeight;
    if (thirdWeight > 0.05) {
      const n3 = 0.5 + 0.24 * Math.sin(state.travel * 1.28 + 3.8);
      const cx3 = n3 * width;
      wells.push({ cx: cx3, depth: dEach * 0.75 * clamp(state.subagentCount - 2, 0, 1), sigma: spread * 0.8 });
      rawOrbs.push({
        x: cx3,
        r: 1.3,
        haloR: 3.2,
        opacity: thirdWeight * state.activity * 0.9,
        tone: 'primary',
      });
    }
  }

  // 4. Symmetric inward compression (compacting)
  if (state.compactWeight > 0.015) {
    const pulse = 0.5 - 0.5 * Math.cos(state.travel * 1.15);
    const offset = lerp(0.36, 0.05, pulse);
    const cxL = (0.5 - offset) * width;
    const cxR = (0.5 + offset) * width;
    const dEach = state.depth * 0.75 * state.compactWeight;
    wells.push({ cx: cxL, depth: dEach, sigma: spread * 0.85 });
    wells.push({ cx: cxR, depth: dEach, sigma: spread * 0.85 });
    rawOrbs.push({
      x: cxL,
      r: 1.45,
      haloR: 3.5,
      opacity: state.compactWeight * state.activity,
      tone: 'primary',
    });
    rawOrbs.push({
      x: cxR,
      r: 1.45,
      haloR: 3.5,
      opacity: state.compactWeight * state.activity,
      tone: 'primary',
    });
  }

  const evalY = (x: number): number => {
    const u = clamp(x / width, 0, 1);
    const edge = Math.pow(Math.sin(Math.PI * u), 0.72);
    let dy = 0;
    for (let i = 0; i < wells.length; i += 1) {
      const w = wells[i]!;
      const dx = x - w.cx;
      dy += w.depth * Math.exp(-(dx * dx) / (2 * w.sigma * w.sigma));
    }
    if (state.rippleAmp > 0.01) {
      dy += state.rippleAmp * Math.sin(x * state.rippleFreq - state.ripplePhase);
    }
    return HORIZON_BASELINE_Y + clamp(dy * edge * state.activity, -0.8, 3.6);
  };

  const segments = Math.max(28, Math.min(56, Math.round(width / 12)));
  const xs = new Array<number>(segments + 1);
  const ys = new Array<number>(segments + 1);
  for (let i = 0; i <= segments; i += 1) {
    const x = (i / segments) * width;
    xs[i] = x;
    ys[i] = evalY(x);
  }

  // Keep at most 3 highest-opacity orbs so SVG element pool stays fixed.
  rawOrbs.sort((a, b) => b.opacity - a.opacity);
  const orbs: HorizonOrb[] = rawOrbs.slice(0, 3).map((o) => ({
    ...o,
    y: evalY(o.x),
  }));

  return {
    curvePath: buildCurvePath(xs, ys),
    orbs,
  };
}

/**
 * Generates fine GravityWell-style vertical ruler ticks along the horizon baseline.
 */
export function buildHorizonTicksPath(width: number): string {
  if (width < 40) return '';
  const step = 18;
  const start = 16;
  const end = width - 16;
  let d = '';
  let idx = 0;
  for (let x = start; x <= end; x += step) {
    const len = idx % 4 === 0 ? 2.2 : 1.3;
    d += `M ${x} ${HORIZON_BASELINE_Y} v ${len} `;
    idx += 1;
  }
  return d.trim();
}

/**
 * Static resting frame used when `prefers-reduced-motion: reduce` is enabled.
 */
export function staticHorizonFrame(
  width: number,
  phase: WorkingPhase,
  subagentCount: number,
): HorizonFrame {
  const state = createHorizonState(phase, subagentCount);
  state.travel = 0;
  state.stream = 0.5;
  state.rippleAmp = 0;
  return sampleHorizon(state, width);
}
