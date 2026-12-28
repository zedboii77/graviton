import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import {
  ballCenter,
  layoutWell,
  restingMotion,
  shapeOf,
  stepMotion,
  wellCurvePath,
  wellTicksPath,
  WELL_TOP,
  type WellItem,
  type WellMotion,
} from '../lib/gravity-well';

export interface GravityWellProps {
  items: WellItem[];
  /** Session currently shown under the well. Must be one of the `need` items. */
  selectedId?: string;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  /** Total finished today, which may exceed the number of balls drawn. */
  finishedCount: number;
  /** Title, request and actions for the selected session. */
  children?: ReactNode;
}

const STATUS_WORDS = { need: 'needs you', work: 'working', done: 'finished' } as const;

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function GravityWell({
  items,
  selectedId,
  onSelect,
  onOpen,
  finishedCount,
  children,
}: GravityWellProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [, redraw] = useReducer((n: number) => n + 1, 0);

  const layout = useMemo(() => layoutWell(items, width), [items, width]);
  const motionRef = useRef<{ width: number; motion: WellMotion } | null>(null);
  const frameRef = useRef(0);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Resizing re-lays the well out instantly; only session changes are animated.
  if (width > 0 && motionRef.current?.width !== width) {
    motionRef.current = { width, motion: restingMotion(layout) };
  }

  useEffect(() => {
    const current = motionRef.current;
    if (!current || width === 0) return;
    if (prefersReducedMotion()) {
      current.motion = restingMotion(layout);
      redraw();
      return;
    }
    let last = 0;
    const tick = (now: number) => {
      const dt = last ? Math.min(0.032, (now - last) / 1000) : 0.016;
      last = now;
      const moving = stepMotion(current.motion, layout, width, dt);
      frameRef.current = moving ? requestAnimationFrame(tick) : 0;
      redraw();
    };
    frameRef.current = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = 0;
    };
  }, [layout, width]);

  const needCount = items.filter((i) => i.status === 'need').length;
  const motion = motionRef.current?.motion;
  if (!motion) return <div ref={rootRef} className="well" />;

  const shape = shapeOf(motion);
  const place = (id: string) => {
    const moving = motion.balls.get(id);
    const x = moving?.x.value ?? layout.balls.get(id)?.x ?? width / 2;
    const r = moving?.r.value ?? layout.balls.get(id)?.r ?? 6;
    return { ...ballCenter(x, r, width, shape), r };
  };

  const working = items.filter((i) => i.status === 'work');
  const firstDone = items.find((i) => i.status === 'done');
  const narrow = width < 560;
  const firstWork = working.length ? place(working[0].id) : null;
  const donePos = firstDone ? place(firstDone.id) : null;
  const hovered = items.find((i) => i.id === hoverId && i.status !== 'need');
  const hoverPos = hovered ? place(hovered.id) : null;
  const svgHeight = WELL_TOP + Math.max(shape.depth, 16) + 24;

  return (
    <div
      ref={rootRef}
      className={`well ${needCount ? '' : 'is-calm'}`}
      style={{ '--well-floor': `${WELL_TOP + layout.depth}px` } as React.CSSProperties}
    >
      <div className="well-line" aria-hidden="true">
        <svg width={width} height={svgHeight} viewBox={`0 0 ${width} ${svgHeight}`} fill="none">
          <path className="well-ticks" d={wellTicksPath(width, shape)} />
          <path className="well-curve" d={wellCurvePath(width, shape)} />
        </svg>
      </div>

      {items.map((item) => {
        const pos = place(item.id);
        const hit = Math.max(28, pos.r * 2 + 4);
        const selected = item.id === selectedId;
        const sway = 6 / Math.hypot(1, pos.slope);
        return (
          <button
            key={item.id}
            type="button"
            className={`well-ball is-${item.status} ${selected ? 'is-selected' : ''}`}
            aria-label={`${item.title}, ${STATUS_WORDS[item.status]}`}
            style={{ left: pos.x - hit / 2, top: pos.y - hit / 2, width: hit, height: hit }}
            onClick={() =>
              item.status === 'need' && !selected ? onSelect(item.id) : onOpen(item.id)
            }
            onMouseEnter={() => setHoverId(item.id)}
            onMouseLeave={() => setHoverId(null)}
            onFocus={() => setHoverId(item.id)}
            onBlur={() => setHoverId(null)}
          >
            <span
              className={frameRef.current ? '' : 'is-resting'}
              style={
                {
                  width: pos.r * 2,
                  height: pos.r * 2,
                  '--dx': `${sway}px`,
                  '--dy': `${sway * pos.slope}px`,
                } as React.CSSProperties
              }
            />
          </button>
        );
      })}

      {firstWork && (
        <div
          className="well-label is-work"
          style={{
            width: Math.max(60, firstWork.x - (narrow ? 26 : 36)),
            top: firstWork.y + (needCount ? 12 : 26),
          }}
        >
          <strong>
            {working.length === 1 ? working[0].title : `${working.length} ${narrow ? '' : 'sessions '}working`}
          </strong>
          {working.length === 1 && working[0].note && <span>{working[0].note}</span>}
        </div>
      )}
      {donePos && (
        <div
          className="well-label"
          style={{ left: Math.min(donePos.x + (narrow ? 0 : 6), width - 104), top: donePos.y + 24 }}
        >
          <span>
            {finishedCount} finished{narrow ? '' : ' today'}
          </span>
        </div>
      )}
      {hovered && hoverPos && (
        <div
          className="well-tip"
          role="tooltip"
          style={{
            left: Math.max(120, Math.min(width - 120, hoverPos.x)),
            top: hoverPos.y - hoverPos.r - 9,
          }}
        >
          {hovered.title}
          {hovered.note ? `, ${hovered.note}` : ''}
        </div>
      )}
      {needCount > 0 && <div className="well-request">{children}</div>}
    </div>
  );
}
