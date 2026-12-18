import React, { useState } from 'react';
import { Folder, FolderOpen, FolderPlus, Trash2 } from 'lucide-react';
import type { WorkspaceProject } from '@graviton/shared';
import {
  InlineConfirmButton,
  SettingsGroup,
  SettingsPageHeader,
} from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

export interface WorkspacesTabProps {
  workspaces: WorkspaceProject[];
  onAddWorkspace: (path: string, name?: string) => Promise<void>;
  onRemoveWorkspace: (id: string) => Promise<void>;
  onBrowseWorkspace?: () => void;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

export function WorkspacesTab({
  workspaces,
  onAddWorkspace,
  onRemoveWorkspace,
  onBrowseWorkspace,
  onFeedback,
}: WorkspacesTabProps) {
  const [newWsPath, setNewWsPath] = useState('');
  const [newWsName, setNewWsName] = useState('');
  const [wsBusy, setWsBusy] = useState(false);

  const handleAddWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    const p = newWsPath.trim();
    if (!p) return;
    setWsBusy(true);
    onFeedback(null);
    try {
      await onAddWorkspace(p, newWsName.trim() || undefined);
      setNewWsPath('');
      setNewWsName('');
      onFeedback({ kind: 'ok', text: 'Workspace registered.' });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to add workspace',
      });
    } finally {
      setWsBusy(false);
    }
  };

  const handleRemoveWorkspace = async (id: string, name: string) => {
    setWsBusy(true);
    onFeedback(null);
    try {
      await onRemoveWorkspace(id);
      onFeedback({ kind: 'ok', text: `Removed workspace "${name}".` });
    } catch (err) {
      onFeedback({
        kind: 'err',
        text: err instanceof Error ? err.message : 'Failed to remove workspace',
      });
    } finally {
      setWsBusy(false);
    }
  };

  return (
    <div className="settings-section">
      <SettingsPageHeader
        title="Workspaces"
        desc="Project directories registered for sessions, files, and terminal access."
        action={
          onBrowseWorkspace ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={onBrowseWorkspace}
            >
              <FolderOpen size={14} />
              <span>Browse folders…</span>
            </button>
          ) : undefined
        }
      />

      <SettingsGroup
        title="Add by path"
        desc="Enter an absolute folder path on this server directly."
      >
        <form className="workspace-add-form" onSubmit={(e) => void handleAddWorkspace(e)}>
          <div className="workspace-add-grid">
            <input
              type="text"
              className="field-input"
              placeholder="/path/to/project"
              aria-label="Project folder path"
              value={newWsPath}
              onChange={(e) => setNewWsPath(e.target.value)}
              required
            />
            <input
              type="text"
              className="field-input"
              placeholder="Label (optional)"
              aria-label="Display name"
              value={newWsName}
              onChange={(e) => setNewWsName(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-ghost"
              disabled={wsBusy || !newWsPath.trim()}
            >
              <FolderPlus size={14} />
              <span>Add</span>
            </button>
          </div>
        </form>
      </SettingsGroup>

      <SettingsGroup
        title="Registered workspaces"
        action={<span className="badge">{workspaces.length}</span>}
      >
        {workspaces.length === 0 ? (
          <div className="settings-empty">
            <FolderPlus size={16} strokeWidth={1.75} />
            <span>No workspaces registered yet.</span>
          </div>
        ) : (
          <ul className="workspace-list">
            {workspaces.map((ws) => (
              <li key={ws.id} className="workspace-row">
                <span className="workspace-row-ico" aria-hidden="true">
                  <Folder size={15} strokeWidth={1.75} />
                </span>
                <div className="workspace-row-info">
                  <div className="workspace-row-title">
                    <strong>{ws.name}</strong>
                  </div>
                  <code className="workspace-row-path">{ws.path}</code>
                </div>
                <InlineConfirmButton
                  confirmLabel="Remove"
                  className="icon-btn danger"
                  disabled={wsBusy}
                  ariaLabel={`Remove workspace ${ws.name}`}
                  title={`Remove ${ws.name}`}
                  onConfirm={() => handleRemoveWorkspace(ws.id, ws.name)}
                >
                  <Trash2 size={14} />
                </InlineConfirmButton>
              </li>
            ))}
          </ul>
        )}
      </SettingsGroup>
    </div>
  );
}
