import { useMemo, useState } from 'react';

const MAX_LINES = 1500;

interface DiffLine {
  kind: 'add' | 'del' | 'hunk' | 'same';
  number?: number;
  text: string;
}

function parseDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let numbered = false;
  for (const text of diff.replace(/\n$/, '').split('\n')) {
    if (text.startsWith('--- ') || text.startsWith('+++ ')) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      numbered = true;
      lines.push({ kind: 'hunk', text });
    } else if (text.startsWith('+')) {
      lines.push({ kind: 'add', text, number: numbered ? newNo++ : undefined });
    } else if (text.startsWith('-')) {
      lines.push({ kind: 'del', text, number: numbered ? oldNo++ : undefined });
    } else {
      lines.push({ kind: 'same', text, number: numbered ? newNo++ : undefined });
      oldNo++;
    }
  }
  return lines;
}

/** A unified diff with line numbers. Very long ones start cut off. */
export function DiffLines({ diff }: { diff: string }) {
  const [showAll, setShowAll] = useState(false);
  const lines = useMemo(() => parseDiff(diff), [diff]);
  const visible = showAll ? lines : lines.slice(0, MAX_LINES);
  return (
    <div className="changes-diff">
      {visible.map((line, i) => (
        <div key={i} className={`changes-line is-${line.kind}`}>
          <span className="changes-no">{line.number ?? ''}</span>
          <span className="changes-text">{line.text || ' '}</span>
        </div>
      ))}
      {visible.length < lines.length && (
        <button type="button" className="btn btn-ghost sm" onClick={() => setShowAll(true)}>
          Show all {lines.length.toLocaleString()} lines
        </button>
      )}
    </div>
  );
}
