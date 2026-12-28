import type { CSSProperties, ReactNode } from 'react';

const COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];

interface Style {
  color?: string;
  /** Exact colour, for the 256-colour and true-colour forms. */
  rgb?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** xterm's 256-colour table: 16 named colours, a 6x6x6 cube, then greys. */
function paletteColor(n: number): Style {
  if (n < 8) return { color: COLORS[n] };
  if (n < 16) return { color: `bright-${COLORS[n - 8]}` };
  if (n >= 232) {
    const grey = 8 + (n - 232) * 10;
    return { rgb: `${grey} ${grey} ${grey}` };
  }
  const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
  const i = n - 16;
  return { rgb: `${level(Math.floor(i / 36))} ${level(Math.floor(i / 6) % 6)} ${level(i % 6)}` };
}

function applyCodes(style: Style, codes: number[]): Style {
  let next = style;
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c === 0) next = {};
    else if (c === 1) next = { ...next, bold: true };
    else if (c === 2) next = { ...next, dim: true };
    else if (c === 3) next = { ...next, italic: true };
    else if (c === 4) next = { ...next, underline: true };
    else if (c === 22) next = { ...next, bold: false, dim: false };
    else if (c === 23) next = { ...next, italic: false };
    else if (c === 24) next = { ...next, underline: false };
    else if (c >= 30 && c <= 37) next = { ...next, rgb: undefined, color: COLORS[c - 30] };
    else if (c >= 90 && c <= 97) next = { ...next, rgb: undefined, color: `bright-${COLORS[c - 90]}` };
    else if (c === 39) next = { ...next, rgb: undefined, color: undefined };
    else if (c === 38 || c === 48) {
      // These carry their colour in the numbers that follow; backgrounds are read past, not drawn.
      const picked = codes[i + 1] === 5 ? paletteColor(codes[i + 2] ?? 0) : { rgb: codes.slice(i + 2, i + 5).join(' ') };
      if (c === 38) next = { ...next, color: undefined, rgb: undefined, ...picked };
      i += codes[i + 1] === 5 ? 2 : 4;
    }
  }
  return next;
}

/** Drop everything but colours, and replay carriage returns and backspaces as a terminal would. */
function settle(text: string): string {
  let out = text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-ln-~]/g, '')
    .replace(/\x1b[()][A-Z0-9]|\x1b[=>78cDEHMNOZ]/g, '')
    .replace(/\r+\n/g, '\n');
  if (out.includes('\b')) {
    let before;
    do {
      before = out;
      out = out.replace(/[^\n\b]\x08/g, '');
    } while (out !== before);
    out = out.replace(/\x08/g, '');
  }
  if (!out.includes('\r')) return out;
  // Progress bars redraw one line; keep what was drawn last.
  return out
    .split('\n')
    .map((line) => line.split('\r').filter(Boolean).pop() ?? '')
    .join('\n');
}

export const stripAnsi = (text: string): string => settle(text).replace(/\x1b\[[0-9;:]*m/g, '');

export function renderAnsi(text: string): ReactNode {
  const clean = settle(text);
  if (!clean.includes('\x1b[')) return clean;
  const nodes: ReactNode[] = [];
  let style: Style = {};
  // Splitting on a group gives: text, codes, text, codes, …
  clean.split(/\x1b\[([0-9;:]*)m/).forEach((part, i) => {
    if (i % 2 === 1) {
      style = applyCodes(style, part.split(/[;:]/).map(Number));
      return;
    }
    if (!part) return;
    const names = [
      style.color && `ansi-fg-${style.color}`,
      style.rgb && 'ansi-rgb',
      style.bold && 'ansi-bold',
      style.dim && 'ansi-dim',
      style.italic && 'ansi-italic',
      style.underline && 'ansi-underline',
    ].filter(Boolean);
    nodes.push(
      names.length === 0 ? (
        part
      ) : (
        <span
          key={i}
          className={names.join(' ')}
          style={style.rgb ? ({ '--ansi': `rgb(${style.rgb})` } as CSSProperties) : undefined}
        >
          {part}
        </span>
      ),
    );
  });
  return nodes;
}
