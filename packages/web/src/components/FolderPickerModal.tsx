import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  Pencil,
  Search,
  X,
} from 'lucide-react';
import type { DirectoryBrowseEntry, DirectoryBrowseResult } from '@graviton/shared';
import { api } from '../lib/api';

export interface FolderPickerModalProps {
  open: boolean;
  onClose: () => void;
  initialPath?: string;
  onSelectFolder: (dirPath: string, name?: string) => Promise<void>;
}

function splitBreadcrumbs(dirPath: string): Array<{ label: string; path: string }> {
  if (!dirPath) return [];
  const normalized = dirPath.replace(/\\/g, '/');
  if (normalized === '/') {
    return [{ label: '/', path: '/' }];
  }
  const parts = normalized.split('/').filter(Boolean);
  const crumbs: Array<{ label: string; path: string }> = [];
  if (normalized.startsWith('/')) {
    crumbs.push({ label: '/', path: '/' });
    let acc = '';
    for (const part of parts) {
      acc += `/${part}`;
      crumbs.push({ label: part, path: acc });
    }
  } else {
    let acc = '';
    for (let i = 0; i < parts.length; i += 1) {
      acc = i === 0 ? parts[i] : `${acc}/${parts[i]}`;
      crumbs.push({ label: parts[i], path: acc });
    }
  }
  return crumbs;
}

function folderBaseName(dirPath: string): string {
  const trimmed = dirPath.replace(/[\\/]+$/, '');
  if (!trimmed) return dirPath || '/';
  const idx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return idx >= 0 ? trimmed.slice(idx + 1) || trimmed : trimmed;
}

export function FolderPickerModal({
  open,
  onClose,
  initialPath,
  onSelectFolder,
}: FolderPickerModalProps) {
  const [listing, setListing] = useState<DirectoryBrowseResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [filter, setFilter] = useState('');
  const [selectedEntry, setSelectedEntry] = useState<DirectoryBrowseEntry | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Manual path jump bar
  const [editingPath, setEditingPath] = useState(false);
  const [pathDraft, setPathDraft] = useState('');
  const pathInputRef = useRef<HTMLInputElement>(null);

  // New folder inline form
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const newFolderInputRef = useRef<HTMLInputElement>(null);

  const reqSeqRef = useRef(0);

  const loadDirectory = useCallback(async (targetPath?: string, hidden = false) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.browseDirectories(targetPath, hidden);
      if (seq !== reqSeqRef.current) return;
      setListing(res);
      setPathDraft(res.path);
      setSelectedEntry(null);
      setFilter('');
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setError(err instanceof Error ? err.message : 'Unable to open folder');
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setDisplayName('');
    setEditingPath(false);
    setCreatingFolder(false);
    setNewFolderName('');
    setSelectedEntry(null);
    setFilter('');
    setError(null);
    void loadDirectory(initialPath, showHidden);
  }, [open, initialPath, showHidden, loadDirectory]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (creatingFolder) {
          setCreatingFolder(false);
        } else if (editingPath) {
          setEditingPath(false);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, onClose, creatingFolder, editingPath]);

  useEffect(() => {
    if (editingPath) {
      pathInputRef.current?.focus();
      pathInputRef.current?.select();
    }
  }, [editingPath]);

  useEffect(() => {
    if (creatingFolder) {
      newFolderInputRef.current?.focus();
    }
  }, [creatingFolder]);

  const filteredEntries = useMemo(() => {
    const entries = listing?.entries ?? [];
    const q = filter.trim().toLowerCase();
    if (!q) return entries;
    return entries.filter((entry) => entry.name.toLowerCase().includes(q));
  }, [listing?.entries, filter]);

  const breadcrumbs = useMemo(
    () => (listing ? splitBreadcrumbs(listing.path) : []),
    [listing],
  );

  if (!open) return null;

  const targetPath = selectedEntry?.path ?? listing?.path ?? '';
  const targetAlreadyAdded = selectedEntry ? selectedEntry.isWorkspace : Boolean(listing?.alreadyAdded);
  const targetName = targetPath ? folderBaseName(targetPath) : '';

  const handleNavigate = (nextPath: string) => {
    setEditingPath(false);
    setCreatingFolder(false);
    void loadDirectory(nextPath, showHidden);
  };

  const handlePathJump = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = pathDraft.trim();
    if (!clean) return;
    handleNavigate(clean);
  };

  const handleCreateFolder = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = newFolderName.trim();
    if (!name || !listing) return;
    setCreatingBusy(true);
    setError(null);
    try {
      const created = await api.createDirectory(listing.path, name);
      setNewFolderName('');
      setCreatingFolder(false);
      void loadDirectory(created.path, showHidden);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create folder');
    } finally {
      setCreatingBusy(false);
    }
  };

  const handleConfirm = async () => {
    if (!targetPath || targetAlreadyAdded || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSelectFolder(targetPath, displayName.trim() || undefined);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add project folder');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop fp-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="fp-modal-title"
      onClick={onClose}
    >
      <div className="modal-card fp-modal" onClick={(e) => e.stopPropagation()}>
        <header className="modal-header">
          <div className="modal-title-row">
            <FolderPlus size={17} />
            <h2 id="fp-modal-title">Add project folder</h2>
          </div>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <X size={16} />
          </button>
        </header>

        <div className="fp-body">
          {/* Quick locations + path bar */}
          <div className="fp-nav-top">
            {listing && listing.roots.length > 0 && (
              <div className="fp-roots" aria-label="Quick locations">
                {listing.roots.map((root) => {
                  const isCurrent = listing.path === root.path;
                  const Icon =
                    root.label === 'Home' ? Home : root.label === 'Workspace' ? FolderOpen : HardDrive;
                  return (
                    <button
                      key={root.path}
                      type="button"
                      className={`fp-root-pill${isCurrent ? ' active' : ''}`}
                      onClick={() => handleNavigate(root.path)}
                      title={root.path}
                    >
                      <Icon size={13} />
                      <span>{root.label}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {editingPath ? (
              <form className="fp-path-form" onSubmit={handlePathJump}>
                <input
                  ref={pathInputRef}
                  type="text"
                  className="field-input fp-path-input"
                  value={pathDraft}
                  onChange={(e) => setPathDraft(e.target.value)}
                  placeholder="/path/to/folder"
                  aria-label="Go to folder path"
                />
                <button type="submit" className="btn btn-primary btn-sm">
                  Go
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setEditingPath(false);
                    setPathDraft(listing?.path ?? '');
                  }}
                >
                  Cancel
                </button>
              </form>
            ) : (
              <div className="fp-breadcrumb-bar">
                <nav className="fp-breadcrumbs" aria-label="Current folder path">
                  {breadcrumbs.map((crumb, idx) => (
                    <React.Fragment key={crumb.path}>
                      {idx > 0 && <ChevronRight size={12} className="fp-crumb-sep" aria-hidden="true" />}
                      <button
                        type="button"
                        className={`fp-crumb${idx === breadcrumbs.length - 1 ? ' current' : ''}`}
                        onClick={() => handleNavigate(crumb.path)}
                      >
                        {crumb.label}
                      </button>
                    </React.Fragment>
                  ))}
                </nav>
                <button
                  type="button"
                  className="icon-btn xs"
                  title="Type path manually"
                  aria-label="Type path manually"
                  onClick={() => {
                    setPathDraft(listing?.path ?? '');
                    setEditingPath(true);
                  }}
                >
                  <Pencil size={13} />
                </button>
              </div>
            )}
          </div>

          {/* Filter & actions toolbar */}
          <div className="fp-toolbar">
            <div className="fp-filter-wrap">
              <Search size={13} className="fp-filter-ico" aria-hidden="true" />
              <input
                type="search"
                className="field-input fp-filter-input"
                placeholder="Filter folders…"
                aria-label="Filter folders"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={!listing?.parent || loading}
              onClick={() => listing?.parent && handleNavigate(listing.parent)}
              title="Go up one folder"
            >
              <ArrowUp size={13} />
              <span>Up</span>
            </button>
            <button
              type="button"
              className={`btn btn-ghost btn-sm${showHidden ? ' fp-toggle-active' : ''}`}
              onClick={() => setShowHidden((prev) => !prev)}
              title={showHidden ? 'Hide hidden folders' : 'Show hidden folders'}
              aria-pressed={showHidden}
            >
              {showHidden ? <Eye size={13} /> : <EyeOff size={13} />}
              <span className="hide-sm">Hidden</span>
            </button>
            <button
              type="button"
              className={`btn btn-ghost btn-sm${creatingFolder ? ' fp-toggle-active' : ''}`}
              disabled={!listing || loading}
              onClick={() => {
                setCreatingFolder((v) => !v);
                setNewFolderName('');
              }}
              title="Create new folder"
            >
              <FolderPlus size={13} />
              <span className="hide-sm">New folder</span>
            </button>
          </div>

          {creatingFolder && (
            <form className="fp-mkdir-form" onSubmit={handleCreateFolder}>
              <input
                ref={newFolderInputRef}
                type="text"
                className="field-input"
                placeholder="New folder name…"
                aria-label="New folder name"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                disabled={creatingBusy}
              />
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={creatingBusy || !newFolderName.trim()}
              >
                {creatingBusy ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
                <span>Create</span>
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setCreatingFolder(false)}
              >
                Cancel
              </button>
            </form>
          )}

          {error && (
            <div className="fp-error" role="alert">
              {error}
            </div>
          )}

          {/* Directory list */}
          <div className="fp-list" role="listbox" aria-label="Folders">
            {loading && !listing ? (
              <div className="fp-empty">
                <Loader2 size={16} className="spin" />
                <span>Loading folders…</span>
              </div>
            ) : filteredEntries.length === 0 ? (
              <div className="fp-empty">
                <Folder size={18} />
                <span>
                  {filter.trim()
                    ? `No folders matching "${filter.trim()}"`
                    : 'No subfolders here — you can add this folder directly.'}
                </span>
              </div>
            ) : (
              filteredEntries.map((entry) => {
                const isSelected = selectedEntry?.path === entry.path;
                return (
                  <div
                    key={entry.path}
                    role="option"
                    aria-selected={isSelected}
                    tabIndex={0}
                    className={`fp-row${isSelected ? ' selected' : ''}${entry.hidden ? ' is-hidden' : ''}`}
                    onClick={() => setSelectedEntry((prev) => (prev?.path === entry.path ? null : entry))}
                    onDoubleClick={() => handleNavigate(entry.path)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleNavigate(entry.path);
                      } else if (e.key === ' ') {
                        e.preventDefault();
                        setSelectedEntry((prev) => (prev?.path === entry.path ? null : entry));
                      }
                    }}
                  >
                    <Folder size={15} className="fp-row-ico" />
                    <span className="fp-row-name">{entry.name}</span>
                    {entry.isWorkspace && <span className="fp-added-badge">Added</span>}
                    <button
                      type="button"
                      className="icon-btn xs fp-row-open"
                      title={`Open ${entry.name}`}
                      aria-label={`Open ${entry.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleNavigate(entry.path);
                      }}
                    >
                      <ChevronRight size={14} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Footer selection summary & confirm */}
        <footer className="fp-footer">
          <div className="fp-selection-bar">
            <div className="fp-selection-path">
              <span className="fp-selection-label">
                {selectedEntry ? 'Selected folder' : 'Current folder'}
              </span>
              <code className="fp-selection-code" title={targetPath}>
                {targetPath || '—'}
              </code>
            </div>
            <input
              type="text"
              className="field-input fp-name-input"
              placeholder={targetName ? `Name (${targetName})` : 'Display name (optional)'}
              aria-label="Project display name (optional)"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>

          <div className="fp-footer-actions">
            <span className="fp-hint">Click to select · Double-click to open</span>
            <div className="fp-footer-btns">
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!targetPath || targetAlreadyAdded || submitting || loading}
                onClick={() => void handleConfirm()}
              >
                {submitting ? (
                  <Loader2 size={14} className="spin" />
                ) : targetAlreadyAdded ? (
                  <Check size={14} />
                ) : (
                  <FolderPlus size={14} />
                )}
                <span>
                  {submitting
                    ? 'Adding…'
                    : targetAlreadyAdded
                      ? 'Already added'
                      : `Add "${targetName || 'folder'}"`}
                </span>
              </button>
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
