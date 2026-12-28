import { useState } from 'react';
import { FolderOpen } from 'lucide-react';
import type { WorkspaceProject } from '@graviton/shared';
import { ConfirmDialog } from '../files/ConfirmDialog';
import { SettingsGroup, SettingsPageHeader } from './SettingsPrimitives';
import type { SettingsFeedback } from './types';

export interface WorkspacesTabProps {
  workspaces: WorkspaceProject[];
  onAddWorkspace: (path: string, name?: string) => Promise<void>;
  onRemoveWorkspace: (id: string) => Promise<void>;
  onBrowseWorkspace?: () => void;
  onFeedback: (fb: SettingsFeedback | null) => void;
}

export function WorkspacesTab({ workspaces, onAddWorkspace, onRemoveWorkspace, onBrowseWorkspace, onFeedback }: WorkspacesTabProps) {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<WorkspaceProject | null>(null);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!path.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onAddWorkspace(path.trim(), name.trim() || undefined);
      setPath('');
      setName('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (project: WorkspaceProject) => {
    setRemoving(null);
    setBusy(true);
    onFeedback(null);
    try {
      await onRemoveWorkspace(project.id);
      onFeedback({ kind: 'ok', text: `${project.name} removed from Graviton.` });
    } catch (err) {
      onFeedback({ kind: 'err', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="settings-section">
      <SettingsPageHeader
        title="Projects"
        desc="Folders on this server that sessions can work in."
        action={
          onBrowseWorkspace && (
            <button type="button" className="btn btn-primary" onClick={onBrowseWorkspace}>
              <FolderOpen size={15} />
              Choose a folder
            </button>
          )
        }
      />

      <SettingsGroup>
        <ul className="settings-list" aria-label="Projects" data-setting="Projects">
          {workspaces.map((ws) => (
            <li key={ws.id}>
              <div>
                <strong>{ws.name}</strong>
                <span className="settings-path">{ws.path}</span>
              </div>
              <button type="button" className="btn btn-ghost" aria-label={`Remove ${ws.name}`} disabled={busy} onClick={() => setRemoving(ws)}>
                Remove
              </button>
            </li>
          ))}
          {workspaces.length === 0 && <li className="is-empty">No projects yet.</li>}
        </ul>
      </SettingsGroup>

      <SettingsGroup title="Add by typing the path">
        <form className="settings-inline" onSubmit={(e) => void add(e)}>
          <input
            type="text"
            className={`field-input${error ? ' is-invalid' : ''}`}
            placeholder="Folder on the server"
            aria-label="Folder on the server"
            aria-invalid={error !== null}
            value={path}
            autoCapitalize="none"
            spellCheck={false}
            onChange={(e) => {
              setPath(e.target.value);
              setError(null);
            }}
          />
          <input
            type="text"
            className="field-input settings-short"
            placeholder="Name (optional)"
            aria-label="Name (optional)"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <button type="submit" className="btn btn-ghost" disabled={busy || !path.trim()}>
            Add
          </button>
        </form>
        {error && (
          <p className="settings-row-error" role="alert">
            {error}
          </p>
        )}
      </SettingsGroup>

      {removing && (
        <ConfirmDialog
          title={`Remove ${removing.name}?`}
          message={<p>Graviton forgets the project. The folder and everything in it stay where they are.</p>}
          confirmLabel="Remove"
          danger
          onCancel={() => setRemoving(null)}
          onConfirm={() => void remove(removing)}
        />
      )}
    </div>
  );
}
