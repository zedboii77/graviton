import { memo, useEffect, useState } from 'react';
import { MessageSquarePlus } from 'lucide-react';
import { formatRelativeTime, formatTokens } from '../lib/format';
import { MarkdownView } from '../lib/markdown';
import { editNote, openNote, saveNote, takeTheirNote, useNote, type NoteState } from '../lib/notes-store';

export interface NotesPanelProps {
  workspaceId: string;
  workspaceName: string;
  /** Changes when the page returns to the foreground. */
  syncNonce: number;
  onAddToMessage: (content: string) => void;
}

function SaveState({ note, onRetry }: { note: NoteState; onRetry: () => void }) {
  // Keeps "2m ago" honest while the panel stays open.
  const [, tick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => tick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);

  if (note.conflict) return <span className="is-bad">Not saved</span>;
  if (note.error) {
    return (
      <>
        <span className="is-bad" title={note.error}>
          Not saved: {note.error}
        </span>
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      </>
    );
  }
  if (note.saving || note.content !== note.saved) return <span>Saving…</span>;
  return <span>{note.updatedAt ? `Saved ${formatRelativeTime(note.updatedAt)}` : 'Saves as you type'}</span>;
}

export const NotesPanel = memo(function NotesPanel({
  workspaceId,
  workspaceName,
  syncNonce,
  onAddToMessage,
}: NotesPanelProps) {
  const note = useNote(workspaceId);
  const [reading, setReading] = useState(false);
  const hasText = note.content.trim().length > 0;

  useEffect(() => {
    if (workspaceId) void openNote(workspaceId);
  }, [workspaceId, syncNonce]);

  // Do not leave the last words waiting for the autosave timer.
  useEffect(() => () => void saveNote(workspaceId), [workspaceId]);

  if (note.status === 'failed') {
    return (
      <div className="panel-empty">
        <strong>These notes could not be loaded</strong>
        <span>{note.error}</span>
        <button type="button" className="btn btn-ghost" onClick={() => void openNote(workspaceId)}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div className="notes">
      <div className="notes-bar">
        <div className="panel-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={!reading} onClick={() => setReading(false)}>
            Write
          </button>
          <button type="button" aria-pressed={reading} onClick={() => setReading(true)}>
            Preview
          </button>
        </div>
        <button
          type="button"
          className="btn btn-ghost"
          disabled={!hasText}
          onClick={() => onAddToMessage(note.content)}
        >
          <MessageSquarePlus size={14} strokeWidth={1.7} />
          Add to message
        </button>
      </div>

      {note.conflict && (
        <div className="panel-banner" role="alert">
          <span>These notes were changed in another window. Which version do you want to keep?</span>
          <span className="notes-choices">
            <button type="button" className="btn btn-ghost" onClick={() => takeTheirNote(workspaceId)}>
              Theirs
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => void saveNote(workspaceId, true)}>
              Mine
            </button>
          </span>
        </div>
      )}

      {reading ? (
        <div className="notes-page">
          {hasText ? (
            <MarkdownView content={note.content} />
          ) : (
            <p className="notes-hint">Nothing written yet.</p>
          )}
        </div>
      ) : (
        <textarea
          // A new field per project, so undo cannot bring back another project's text
          key={workspaceId}
          className="notes-page"
          value={note.content}
          readOnly={note.status === 'loading'}
          onChange={(e) => editNote(workspaceId, e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
              e.preventDefault();
              void saveNote(workspaceId);
            }
          }}
          placeholder={
            note.status === 'loading'
              ? 'Loading…'
              : 'What should every session know about this project?\n\nHow to build and test it, conventions to follow, decisions already made. Markdown works.'
          }
          aria-label={`Notes for ${workspaceName}`}
        />
      )}

      <footer className="panel-foot">
        <span className="notes-state" role="status">
          <SaveState note={note} onRetry={() => void saveNote(workspaceId)} />
        </span>
        {hasText && (
          <span className="notes-reach" title="Estimated from text length">
            New sessions read this, ~{formatTokens(note.content.length / 4)} tokens
          </span>
        )}
      </footer>
    </div>
  );
});
