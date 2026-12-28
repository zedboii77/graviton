import { memo, useEffect, useMemo, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import type { Session, ToolCallDetails } from '@graviton/shared';
import { collectChanges, type FileEdit } from '../lib/session-changes';

const MAX_LINES = 1500;

export interface ChangesPanelProps {
  session: Session | null;
  onLoadToolDetails: (
    sessionId: string,
    turnId: string,
    toolId: string,
  ) => Promise<ToolCallDetails | null>;
  onOpenFile: (path: string, line?: number) => void;
}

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

function EditDiff({
  sessionId,
  edit,
  onLoadToolDetails,
}: {
  sessionId: string;
  edit: FileEdit;
  onLoadToolDetails: ChangesPanelProps['onLoadToolDetails'];
}) {
  const { turnId, tool } = edit;
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const diff = tool.diff ?? loaded;

  useEffect(() => {
    if (tool.diff !== undefined) return;
    let stale = false;
    setFailed(false);
    onLoadToolDetails(sessionId, turnId, tool.id).then(
      (details) => {
        if (stale) return;
        if (details?.diff !== undefined) setLoaded(details.diff);
        else setFailed(true);
      },
      () => {
        if (!stale) setFailed(true);
      },
    );
    return () => {
      stale = true;
    };
  }, [sessionId, turnId, tool.id, tool.diff, tool.status, onLoadToolDetails]);

  const lines = useMemo(() => (diff ? parseDiff(diff) : []), [diff]);
  if (diff === null) {
    return (
      <p className="changes-note">{failed ? 'This diff could not be loaded.' : 'Loading diff…'}</p>
    );
  }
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

/** Every file the agent edited in this session, with its diffs in the order they were made. */
export const ChangesPanel = memo(function ChangesPanel({
  session,
  onLoadToolDetails,
  onOpenFile,
}: ChangesPanelProps) {
  const files = useMemo(() => collectChanges(session), [session]);
  const [chosen, setChosen] = useState<string | null>(null);
  const file = files.find((f) => f.path === chosen) ?? files[0];

  if (!session || !file) {
    return (
      <div className="changes-empty">
        <strong>No changes yet</strong>
        <span>Files the agent edits in this session show up here.</span>
      </div>
    );
  }

  return (
    <div className="changes">
      <div className="changes-files" role="group" aria-label="Changed files">
        {files.map((f) => (
          <button
            key={f.path}
            type="button"
            className="changes-file"
            aria-pressed={f === file}
            title={f.path}
            onClick={() => setChosen(f.path)}
          >
            <span>{f.name}</span>
            {f.add > 0 && <span className="is-add">+{f.add}</span>}
            {f.del > 0 && <span className="is-del">−{f.del}</span>}
          </button>
        ))}
      </div>
      <div className="changes-path">
        <span title={file.path}>{file.path}</span>
        <button type="button" className="btn btn-ghost xs" onClick={() => onOpenFile(file.path)}>
          <ExternalLink size={12} aria-hidden="true" />
          Open file
        </button>
      </div>
      <div className="changes-scroll">
        {file.edits.map((edit) => (
          <EditDiff
            key={`${edit.turnId}:${edit.tool.id}`}
            sessionId={session.id}
            edit={edit}
            onLoadToolDetails={onLoadToolDetails}
          />
        ))}
      </div>
    </div>
  );
});
