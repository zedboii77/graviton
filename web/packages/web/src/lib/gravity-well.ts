/**
 * Geometry and motion for the home screen's gravity well.
 *
 * The well is a single line that dips under the sessions waiting on the user. Balls sit on the
 * line and are positioned only by their x coordinate, so animating x makes them roll along it.
 */

export type WellStatus = 'need' | 'work' | 'done';

export interface WellItem {
  id: string;
  title: string;
  status: WellStatus;
  note?: string;
}

/** Shape of the line: `sigma` is its half-width, `depth` its drop, `power` how flat the bottom is. */
export interface WellShape {
  sigma: number;
  depth: number;
  power: number;
}

export interface WellLayout extends WellShape {
  balls: Map<string, { x: number; r: number }>;
}

interface Spring {
  value: number;
  velocity: number;
}

export interface WellMotion {
  sigma: Spring;
  depth: Spring;
  power: Spring;
  balls: Map<string, { x: Spring; r: Spring }>;
}

/** Distance from the top of the drawing to the flat part of the line. */
export const WELL_TOP = 40;

const STIFFNESS = 46;
const DAMPING = 9.5;
const LINE_GAP = 1;

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

export function wellY(x: number, width: number, shape: WellShape): number {
  const offset = Math.abs(x - width / 2) / shape.sigma;
  return WELL_TOP + shape.depth * Math.exp(-Math.pow(offset, shape.power));
}

/** Unit normal pointing up and out of the line, plus the slope at `x`. */
export function wellNormal(x: number, width: number, shape: WellShape) {
  const slope = (wellY(x + 1, width, shape) - wellY(x - 1, width, shape)) / 2;
  const length = Math.hypot(1, slope);
  return { nx: slope / length, ny: -1 / length, slope };
}

/** Center of a ball of radius `r` resting on the line at contact point `x`. */
export function ballCenter(x: number, r: number, width: number, shape: WellShape) {
  const { nx, ny, slope } = wellNormal(x, width, shape);
  return {
    x: x + nx * (r + LINE_GAP),
    y: wellY(x, width, shape) + ny * (r + LINE_GAP),
    slope,
  };
}

/** Where everything should come to rest for the given items and width. */
export function layoutWell(items: WellItem[], width: number): WellLayout {
  const center = width / 2;
  const half = Math.min(center, 540);
  const need = items.filter((i) => i.status === 'need');
  const work = items.filter((i) => i.status === 'work');
  const done = items.filter((i) => i.status === 'done');
  const n = need.length;

  const shape: WellShape = n
    ? {
        sigma: clamp(half * 0.27, 58, 136) + (n - 1) * 15,
        depth: Math.min(118, half * 0.52) + (n - 1) * 7,
        power: 2 + (n - 1) * 0.6,
      }
    : { sigma: Math.max(1, half * 0.46), depth: 16, power: 2 };

  const balls = new Map<string, { x: number; r: number }>();

  const needRadius = n > 2 ? 15 : 18;
  const needGap = needRadius * 2 + 7;
  need.forEach((item, i) => {
    // Solve for the contact point so ball centers stay evenly spaced on the curved bottom.
    const want = center + (i - (n - 1) / 2) * needGap;
    let x = want;
    for (let k = 0; k < 24; k++) {
      x += (want - ballCenter(x, needRadius, width, shape).x) * 0.6;
    }
    balls.set(item.id, { x, r: needRadius });
  });

  const workStart = center - (n ? shape.sigma * 0.98 : half * 0.2);
  work.forEach((item, i) => balls.set(item.id, { x: workStart - i * 32, r: 10 }));

  const doneStart = center + Math.max(n ? shape.sigma * 1.6 : 0, half * 0.44);
  const doneEnd = center + half * 0.86;
  done.forEach((item, i) => {
    const t = done.length > 1 ? i / (done.length - 1) : 0.3;
    balls.set(item.id, { x: doneStart + (doneEnd - doneStart) * t, r: 6 });
  });

  return { ...shape, balls };
}

const still = (value: number): Spring => ({ value, velocity: 0 });

/** Motion state already at rest in `layout` (first paint, resize, reduced motion). */
export function restingMotion(layout: WellLayout): WellMotion {
  return {
    sigma: still(layout.sigma),
    depth: still(layout.depth),
    power: still(layout.power),
    balls: new Map([...layout.balls].map(([id, b]) => [id, { x: still(b.x), r: still(b.r) }])),
  };
}

/** Advance the springs by `dt` seconds. Returns false once everything has settled. */
export function stepMotion(
  motion: WellMotion,
  layout: WellLayout,
  width: number,
  dt: number,
): boolean {
  let moving = false;
  const step = (spring: Spring, target: number, epsilon: number) => {
    spring.velocity +=
      ((target - spring.value) * STIFFNESS - spring.velocity * DAMPING) * dt;
    spring.value += spring.velocity * dt;
    if (Math.abs(target - spring.value) > epsilon || Math.abs(spring.velocity) > epsilon * 6) {
      moving = true;
    } else {
      spring.value = target;
      spring.velocity = 0;
    }
  };

  step(motion.sigma, layout.sigma, 0.1);
  step(motion.depth, layout.depth, 0.1);
  step(motion.power, layout.power, 0.004);

  for (const [id, target] of layout.balls) {
    let ball = motion.balls.get(id);
    if (!ball) {
      // New sessions roll in from the left edge.
      ball = { x: still(width / 2 - Math.min(width / 2, 560)), r: still(target.r) };
      motion.balls.set(id, ball);
    }
    step(ball.x, target.x, 0.1);
    step(ball.r, target.r, 0.05);
  }
  for (const id of motion.balls.keys()) {
    if (!layout.balls.has(id)) motion.balls.delete(id);
  }
  return moving;
}

export function shapeOf(motion: WellMotion): WellShape {
  return {
    sigma: motion.sigma.value,
    depth: motion.depth.value,
    power: motion.power.value,
  };
}

export function wellCurvePath(width: number, shape: WellShape): string {
  let d = '';
  for (let x = 0; x <= width + 6; x += 6) {
    d += `${x ? 'L' : 'M'}${x} ${wellY(x, width, shape).toFixed(1)}`;
  }
  return d;
}

/** Short ruler ticks hanging below the line; every fifth one is longer. */
export function wellTicksPath(width: number, shape: WellShape): string {
  let d = '';
  for (let i = -60; i <= 60; i++) {
    const x = width / 2 + i * 11;
    if (x < 0 || x > width) continue;
    const { nx, ny } = wellNormal(x, width, shape);
    const y = wellY(x, width, shape);
    const end = i % 5 === 0 ? 13 : 8;
    d += `M${(x - nx * 4).toFixed(1)} ${(y - ny * 4).toFixed(1)}L${(x - nx * end).toFixed(1)} ${(y - ny * end).toFixed(1)}`;
  }
  return d;
}
