import React, { useEffect, useState } from 'react';
import {
  Edit3,
  Eye,
  Paperclip,
  Save,
  StickyNote,
} from 'lucide-react';
import { formatRelativeTime } from '../lib/format';
import { MarkdownView } from '../lib/markdown';
import { EmptyState } from './PageKit';

export interface NotesPanelProps {
  workspaceName: string;
  content: string;
  updatedAt: number | null;
  saving: boolean;
  onChangeContent: (next: string) => void;
  onSaveNow: () => void;
  onAttachNoteToPrompt: (content: string) => void;
}

export function NotesPanel({
  workspaceName,
  content,
  updatedAt,
  saving,
  onChangeContent,
  onSaveNow,
  onAttachNoteToPrompt,
}: NotesPanelProps) {
  const [mode, setMode] = useState<'edit' | 'preview'>('edit');

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        onSaveNow();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onSaveNow]);

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      e.stopPropagation();
      onSaveNow();
    }
  };

  const hasContent = content.trim().length > 0;
  const statusText = saving
    ? 'Saving…'
    : updatedAt
      ? `Saved ${formatRelativeTime(updatedAt)}`
      : 'Not saved yet';

  return (
    <div className="notes-panel">
      <header className="notes-panel-header">
        <div className="notes-panel-title-row">
          <StickyNote size={16} strokeWidth={1.75} className="oc-project-icon" />
          <span className="notes-panel-workspace">{workspaceName || 'Workspace'}</span>
          <span
            className="notes-status"
            data-state={saving ? 'saving' : updatedAt ? 'saved' : 'idle'}
            role="status"
          >
            <span className="notes-status-dot" aria-hidden="true" />
            {statusText}
          </span>
        </div>

        <div className="notes-panel-actions">
          <div className="segmented segmented-sm" role="tablist" aria-label="Notes view mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'edit'}
              className={`segmented-item${mode === 'edit' ? ' active' : ''}`}
              onClick={() => setMode('edit')}
            >
              <Edit3 size={14} strokeWidth={1.75} />
              <span>Edit</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'preview'}
              className={`segmented-item${mode === 'preview' ? ' active' : ''}`}
              onClick={() => setMode('preview')}
            >
              <Eye size={14} strokeWidth={1.75} />
              <span>Preview</span>
            </button>
          </div>

          <button
            type="button"
            className="btn btn-ghost xs"
            onClick={onSaveNow}
            disabled={saving}
            title="Save notes (Ctrl/Cmd+S)"
          >
            <Save size={14} strokeWidth={1.75} />
            <span>Save</span>
          </button>

          <button
            type="button"
            className="btn btn-ghost xs"
            onClick={() => onAttachNoteToPrompt(content)}
            disabled={!hasContent}
            title="Add these notes to the message you are writing"
          >
            <Paperclip size={14} strokeWidth={1.75} />
            <span>Attach to prompt</span>
          </button>
        </div>
      </header>

      <div className="notes-panel-body">
        {mode === 'edit' ? (
          <textarea
            className="notes-textarea"
            value={content}
            onChange={(e) => onChangeContent(e.target.value)}
            onKeyDown={handleTextareaKeyDown}
            placeholder={`# ${workspaceName || 'Workspace'} notes\n\n- [ ] Decisions, to-dos, context to reuse\n- [ ] Anything you want to attach to a prompt`}
            aria-label={`${workspaceName || 'Workspace'} notes editor`}
            spellCheck={false}
          />
        ) : (
          <div className="notes-preview-scroll">
            {hasContent ? (
              <MarkdownView content={content} />
            ) : (
              <EmptyState icon={<StickyNote size={22} strokeWidth={1.75} />} title="Nothing here yet">
                <p>Switch to Edit to write notes, checklists or tables.</p>
              </EmptyState>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
