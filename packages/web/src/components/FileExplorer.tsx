import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUp,
  AtSign,
  Download,
  Eye,
  EyeOff,
  File as FileIcon,
  FileCode2,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderPlus,
  MoreVertical,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  UploadCloud,
  X,
} from 'lucide-react';
import {
  baseName,
  formatAgo,
  formatBytes,
  fsApi,
  joinPath,
  parentPath,
  type FsEntry,
} from '../lib/files-api';
import { ActionSheet, type SheetAction, type SheetAnchor } from './files/ActionSheet';
import { ConfirmDialog, PromptDialog } from './files/ConfirmDialog';
import { FileViewer } from './files/FileViewer';
import { UploadQueue } from './files/UploadQueue';
import { useUploads } from './files/useUploads';
import '../styles/file-manager.css';

export interface FileExplorerProps {
  /** Project folder (absolute path); every file path is relative to it. */
  cwd: string;
  /** Open a file (optionally at a line), e.g. from a chat link. Set external=true for files outside cwd. */
  targetFile?: { path: string; line?: number; external?: boolean; nonce: number } | null;
  onMentionFile?: (relPath: string) => void;
  onQuoteSelection?: (quote: { filePath: string; lineRange?: string; text: string }) => void;
  /** Called after files change on disk (create/rename/delete/upload/save). */
  onChanged?: () => void;
  /** Incremented on foreground/resume to silently refresh the directory listing. */
  syncNonce?: number;
}

type DialogState =
  | { kind: 'newFile' }
  | { kind: 'newFolder' }
  | { kind: 'rename'; entry: FsEntry }
  | { kind: 'move'; entry: FsEntry }
  | { kind: 'delete'; entry: FsEntry }
  | { kind: 'discardOpen'; path: string; line?: number; external?: boolean }
  | null;

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg']);
const CODE_EXT = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'rs', 'go', 'java', 'c', 'cpp', 'h', 'css', 'html', 'json', 'yml', 'yaml', 'toml', 'sh', 'sql', 'rb', 'php', 'swift', 'kt']);

const FileGlyph = React.memo(function FileGlyph({ entry }: { entry: FsEntry }) {
  if (entry.type === 'directory') return <Folder size={18} className="fm-ico fm-ico-dir" aria-hidden />;
  const ext = entry.name.includes('.') ? entry.name.split('.').pop()!.toLowerCase() : '';
  if (IMAGE_EXT.has(ext)) return <FileImage size={18} className="fm-ico fm-ico-img" aria-hidden />;
  if (CODE_EXT.has(ext)) return <FileCode2 size={18} className="fm-ico fm-ico-code" aria-hidden />;
  if (['md', 'txt', 'log', 'csv'].includes(ext)) return <FileText size={18} className="fm-ico" aria-hidden />;
  return <FileIcon size={18} className="fm-ico" aria-hidden />;
});

export const FileExplorer = React.memo(function FileExplorer({
  cwd,
  targetFile = null,
  onMentionFile,
  onQuoteSelection,
  onChanged,
  syncNonce = 0,
}: FileExplorerProps) {
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<FsEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [showHidden, setShowHidden] = useState(true);
  const [viewing, setViewing] = useState<{ path: string; line?: number; external?: boolean; key: number } | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [sheet, setSheet] = useState<{ entry: FsEntry; anchor?: SheetAnchor } | null>(null);
  const [notice, setNotice] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [dragging, setDragging] = useState(false);

  const dirtyRef = useRef(false);
  const reqId = useRef(0);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const crumbsRef = useRef<HTMLDivElement | null>(null);
  const dragDepth = useRef(0);
  const noticeTimer = useRef<number | null>(null);
  const changedRef = useRef(onChanged);
  changedRef.current = onChanged;

  const notify = useCallback((text: string, kind: 'ok' | 'err' = 'ok') => {
    setNotice({ text, kind });
    if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => {
      noticeTimer.current = null;
      setNotice(null);
    }, kind === 'err' ? 6000 : 2500);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimer.current) window.clearTimeout(noticeTimer.current);
    };
  }, []);

  const load = useCallback(
    async (path: string, quiet = false) => {
      const id = ++reqId.current;
      if (!quiet) {
        setLoading(true);
        setError(null);
      }
      try {
        const r = await fsApi.list(cwd, path);
        if (id !== reqId.current) return;
        setError(null);
        setEntries(r.entries);
      } catch (err) {
        if (id !== reqId.current) return;
        if (!quiet) {
          setError(err instanceof Error ? err.message : 'Failed to load folder');
          setEntries([]);
        }
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [cwd],
  );

  const dirRef = useRef(dir);
  dirRef.current = dir;
  const lastSyncNonceRef = useRef(syncNonce);
  useEffect(() => {
    if (syncNonce === lastSyncNonceRef.current) return;
    lastSyncNonceRef.current = syncNonce;
    if (cwd) {
      void load(dirRef.current, true);
    }
  }, [syncNonce, cwd, load]);

  // Reset when the project changes.
  useEffect(() => {
    setDir('');
    setViewing(null);
    setFilter('');
  }, [cwd]);

  useEffect(() => {
    void load(dir);
  }, [dir, load]);

  useEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [dir, cwd]);

  const refresh = useCallback(() => {
    void load(dir, true);
  }, [dir, load]);

  const changed = useCallback(() => {
    changedRef.current?.();
  }, []);

  const uploads = useUploads(cwd, () => {
    refresh();
    changed();
  });

  const openFile = useCallback((path: string, line?: number, external = false) => {
    setViewing({ path, line, external, key: Date.now() });
    if (!external) setDir(parentPath(path));
  }, []);

  // Open a file requested from elsewhere (chat links).
  const lastNonce = useRef<number | null>(null);
  useEffect(() => {
    if (!targetFile?.path || lastNonce.current === targetFile.nonce) return;
    lastNonce.current = targetFile.nonce;
    if (dirtyRef.current) {
      setDialog({
        kind: 'discardOpen',
        path: targetFile.path,
        line: targetFile.line,
        external: targetFile.external,
      });
    } else {
      openFile(targetFile.path, targetFile.line, Boolean(targetFile.external));
    }
  }, [targetFile, openFile]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return entries.filter((e) => (showHidden || !e.hidden) && (!q || e.name.toLowerCase().includes(q)));
  }, [entries, filter, showHidden]);

  const crumbs = useMemo(() => {
    const parts = dir ? dir.split('/') : [];
    return parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join('/') }));
  }, [dir]);

  const rootName = baseName(cwd.replace(/\/+$/, '')) || 'Project';
  const folders = entries.filter((e) => e.type === 'directory').length;

  // ----- actions -----
  const runOp = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
    await fn();
    notify(label, 'ok');
    refresh();
    changed();
  };

  const submitDialog = async (value: string): Promise<void> => {
    if (!dialog) return;
    if (dialog.kind === 'newFile' || dialog.kind === 'newFolder') {
      const clean = value.replace(/^\/+/, '').replace(/\/+$/, '');
      const target = joinPath(dir, clean);
      const isFile = dialog.kind === 'newFile';
      await fsApi.create(cwd, target, isFile ? 'file' : 'directory');
      setDialog(null);
      notify(isFile ? 'File created' : 'Folder created', 'ok');
      refresh();
      changed();
      if (isFile) openFile(target);
    } else if (dialog.kind === 'rename') {
      if (value.includes('/')) throw new Error('A name cannot contain "/". Use Move to change folders.');
      if (value === dialog.entry.name) {
        setDialog(null);
        return;
      }
      await runOp('Renamed', () => fsApi.rename(cwd, dialog.entry.path, joinPath(parentPath(dialog.entry.path), value)));
      setDialog(null);
    } else if (dialog.kind === 'move') {
      const destDir = value.replace(/^\/+|\/+$/g, '').replace(/^\.$/, '');
      const to = joinPath(destDir, dialog.entry.name);
      if (to === dialog.entry.path) {
        setDialog(null);
        return;
      }
      await runOp(`Moved to /${destDir}`, () => fsApi.rename(cwd, dialog.entry.path, to));
      setDialog(null);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (dialog?.kind !== 'delete') return;
    const entry = dialog.entry;
    setDialog(null);
    try {
      await runOp(`Deleted ${entry.name}`, () => fsApi.remove(cwd, entry.path));
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'err');
    }
  };

  const sheetActions = (e: FsEntry): SheetAction[] => [
    ...(e.type === 'file'
      ? [{ key: 'open', label: 'Open', icon: <FileIcon size={16} />, onSelect: () => openFile(e.path) }]
      : [{ key: 'open', label: 'Open folder', icon: <Folder size={16} />, onSelect: () => setDir(e.path) }]),
    { key: 'rename', label: 'Rename', icon: <Pencil size={16} />, onSelect: () => setDialog({ kind: 'rename', entry: e }) },
    { key: 'move', label: 'Move to...', icon: <FolderInput size={16} />, onSelect: () => setDialog({ kind: 'move', entry: e }) },
    {
      key: 'dl',
      label: e.type === 'directory' ? 'Download as .zip' : 'Download',
      icon: <Download size={16} />,
      href: fsApi.downloadUrl(cwd, e.path),
      download: true,
    },
    ...(onMentionFile
      ? [{ key: 'mention', label: 'Mention in prompt', icon: <AtSign size={16} />, onSelect: () => onMentionFile(e.path) }]
      : []),
    { key: 'delete', label: 'Delete', icon: <Trash2 size={16} />, danger: true, onSelect: () => setDialog({ kind: 'delete', entry: e }) },
  ];

  // Long-press (touch) opens the action sheet. Right-click opens at the cursor.
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  const clearPress = () => {
    if (press.current) window.clearTimeout(press.current.timer);
  };
  const rowHandlers = (e: FsEntry) => ({
    onPointerDown: (ev: React.PointerEvent) => {
      if (ev.pointerType === 'mouse') return;
      clearPress();
      const state = {
        x: ev.clientX,
        y: ev.clientY,
        fired: false,
        timer: window.setTimeout(() => {
          state.fired = true;
          if (navigator.vibrate) navigator.vibrate(12);
          setSheet({ entry: e });
        }, 480),
      };
      press.current = state;
    },
    onPointerMove: (ev: React.PointerEvent) => {
      const p = press.current;
      if (p && Math.hypot(ev.clientX - p.x, ev.clientY - p.y) > 8) window.clearTimeout(p.timer);
    },
    onPointerUp: clearPress,
    onPointerCancel: clearPress,
    onPointerLeave: clearPress,
    onClick: (ev: React.MouseEvent) => {
      if (press.current?.fired) {
        press.current.fired = false;
        ev.preventDefault();
        return;
      }
      if (e.type === 'directory') {
        setFilter('');
        setDir(e.path);
      } else openFile(e.path);
    },
  });

  // ----- drag & drop (desktop) -----
  const onDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    const files: File[] = [];
    const items = Array.from(e.dataTransfer.items ?? []);
    if (items.length > 0) {
      for (const it of items) {
        const entry = (it as DataTransferItem & { webkitGetAsEntry?: () => { isFile: boolean } | null }).webkitGetAsEntry?.();
        if (entry && !entry.isFile) {
          notify('Folders cannot be dropped. Drop files, or zip the folder first.', 'err');
          continue;
        }
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    } else files.push(...Array.from(e.dataTransfer.files));
    if (files.length) uploads.addFiles(files, dir);
  };

  if (viewing) {
    return (
      <div className="fm">
        <FileViewer
          key={`${viewing.external ? 'ext:' : ''}${viewing.path}:${viewing.key}`}
          cwd={cwd}
          path={viewing.path}
          line={viewing.line}
          external={viewing.external}
          dirtyRef={dirtyRef}
          onBack={() => setViewing(null)}
          onChanged={() => {
            refresh();
            changed();
          }}
          onNotify={notify}
          onMention={onMentionFile}
          onQuote={onQuoteSelection}
          onOpenFile={openFile}
        />
        {notice && <div className={`fm-notice fm-notice-${notice.kind}`} role="status">{notice.text}</div>}
        {dialog?.kind === 'discardOpen' && (
          <ConfirmDialog
            title="Discard unsaved changes?"
            message={<p>Opening {baseName(dialog.path)} will discard your unsaved edits.</p>}
            confirmLabel="Discard and open"
            cancelLabel="Keep editing"
            danger
            onConfirm={() => {
              const d = dialog;
              setDialog(null);
              dirtyRef.current = false;
              openFile(d.path, d.line, Boolean(d.external));
            }}
            onCancel={() => setDialog(null)}
          />
        )}
      </div>
    );
  }

  return (
    <div
      className={`fm${dragging ? ' fm-dragging' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div className="fm-top">
        <nav className="fm-crumbs-row" aria-label="Path">
          <button
            type="button"
            className="icon-btn fm-up"
            onClick={() => setDir(parentPath(dir))}
            disabled={!dir}
            aria-label="Up one folder"
          >
            <ArrowUp size={18} />
          </button>
          <div className="fm-crumbs" ref={crumbsRef}>
            <button type="button" className="fm-crumb" onClick={() => setDir('')} aria-current={dir === '' ? 'page' : undefined}>
              {rootName}
            </button>
            {crumbs.map((c) => (
              <React.Fragment key={c.path}>
                <span className="fm-crumb-sep" aria-hidden>/</span>
                <button type="button" className="fm-crumb" onClick={() => setDir(c.path)} aria-current={c.path === dir ? 'page' : undefined}>
                  {c.name}
                </button>
              </React.Fragment>
            ))}
          </div>
        </nav>

        <div className="fm-search">
          <Search size={16} className="fm-search-ico" aria-hidden />
          <input
            type="search"
            className="field-input fm-search-input"
            placeholder="Filter this folder"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            aria-label="Filter files in this folder"
            autoCapitalize="off"
            autoCorrect="off"
          />
          {filter && (
            <button type="button" className="icon-btn fm-search-clear" onClick={() => setFilter('')} aria-label="Clear filter">
              <X size={16} />
            </button>
          )}
        </div>

        <div className="fm-toolbar" role="toolbar" aria-label="File actions">
          <button type="button" className="btn btn-ghost fm-tool" onClick={() => setDialog({ kind: 'newFile' })} aria-label="New file" title="New file">
            <FilePlus size={16} />
            <span>File</span>
          </button>
          <button type="button" className="btn btn-ghost fm-tool" onClick={() => setDialog({ kind: 'newFolder' })} aria-label="New folder" title="New folder">
            <FolderPlus size={16} />
            <span>Folder</span>
          </button>
          <button type="button" className="btn btn-ghost fm-tool" onClick={() => fileInput.current?.click()} aria-label="Upload files" title="Upload files">
            <Upload size={16} />
            <span>Upload</span>
          </button>
          <button
            type="button"
            className={`icon-btn fm-tool-icon${showHidden ? ' active' : ''}`}
            onClick={() => setShowHidden((v) => !v)}
            aria-pressed={showHidden}
            aria-label={showHidden ? 'Hide hidden files' : 'Show hidden files'}
            title={showHidden ? 'Hide hidden files' : 'Show hidden files'}
          >
            {showHidden ? <Eye size={16} /> : <EyeOff size={16} />}
          </button>
          <button type="button" className="icon-btn fm-tool-icon" onClick={refresh} aria-label="Refresh" title="Refresh">
            <RefreshCw size={16} className={loading ? 'fm-spin' : ''} />
          </button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (list.length) uploads.addFiles(list, dir);
            }}
          />
        </div>
      </div>

      <div className="fm-list-wrap">
        {error ? (
          <div className="fm-state fm-state-err">
            <p>{error}</p>
            <button type="button" className="btn btn-ghost" onClick={refresh}>Retry</button>
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="fm-state">Loading...</div>
        ) : visible.length === 0 ? (
          <div className="fm-state">
            <Folder size={24} aria-hidden />
            <p>{entries.length === 0 ? 'This folder is empty.' : 'Nothing matches.'}</p>
            {entries.length === 0 && (
              <p className="fm-state-sub">Create a file or folder, or upload from your device.</p>
            )}
          </div>
        ) : (
          <ul className="fm-list">
            {visible.map((e) => (
              <li
                key={e.path}
                className={`fm-row${e.hidden ? ' fm-hidden' : ''}`}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  setSheet({ entry: e, anchor: { x: ev.clientX, y: ev.clientY } });
                }}
              >
                <button type="button" className="fm-row-main" {...rowHandlers(e)}>
                  <FileGlyph entry={e} />
                  <span className="fm-row-text">
                    <span className="fm-row-name">{e.name}</span>
                    <span className="fm-row-sub">
                      {e.type === 'directory' ? 'Folder' : formatBytes(e.size)} - {formatAgo(e.mtimeMs)}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className="icon-btn fm-row-more"
                  onClick={(ev) => {
                    const r = ev.currentTarget.getBoundingClientRect();
                    setSheet({ entry: e, anchor: { x: r.right, y: r.bottom + 4, alignRight: true } });
                  }}
                  aria-label={`Actions for ${e.name}`}
                  aria-haspopup="menu"
                >
                  <MoreVertical size={18} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {!error && entries.length > 0 && (
          <div className="fm-footer">
            {folders} folder{folders === 1 ? '' : 's'}, {entries.length - folders} file{entries.length - folders === 1 ? '' : 's'}
          </div>
        )}
      </div>

      <UploadQueue
        items={uploads.items}
        onCancel={uploads.cancel}
        onRetry={uploads.retry}
        onDismiss={uploads.dismiss}
        onResolve={uploads.resolveConflict}
        onClear={uploads.clearFinished}
      />

      {dragging && (
        <div className="fm-drop" aria-hidden>
          <UploadCloud size={36} />
          <div>Drop files to upload to /{dir}</div>
        </div>
      )}

      {notice && (
        <div
          className={`fm-notice fm-notice-${notice.kind}${uploads.items.length ? ' fm-notice-lifted' : ''}`}
          role="status"
        >
          {notice.text}
        </div>
      )}

      {sheet && (
        <ActionSheet
          title={sheet.entry.name}
          subtitle={`/${sheet.entry.path}`}
          actions={sheetActions(sheet.entry)}
          anchor={sheet.anchor}
          onClose={() => setSheet(null)}
        />
      )}

      {(dialog?.kind === 'newFile' || dialog?.kind === 'newFolder') && (
        <PromptDialog
          title={dialog.kind === 'newFile' ? 'New file' : 'New folder'}
          label={`Name (in /${dir})`}
          placeholder={dialog.kind === 'newFile' ? 'notes.md' : 'my-folder'}
          hint={dialog.kind === 'newFile' ? 'Tip: use a/b/c.txt to create folders on the way.' : undefined}
          confirmLabel="Create"
          onSubmit={submitDialog}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'rename' && (
        <PromptDialog
          title="Rename"
          label="New name"
          initial={dialog.entry.name}
          selectBaseName={dialog.entry.type === 'file'}
          confirmLabel="Rename"
          onSubmit={submitDialog}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'move' && (
        <PromptDialog
          title={`Move ${dialog.entry.name}`}
          label="Destination folder"
          initial={`/${parentPath(dialog.entry.path)}`}
          hint="Folder path inside the project. Use / for the project root. Missing folders are created."
          confirmLabel="Move"
          onSubmit={submitDialog}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={`Delete ${dialog.entry.type === 'directory' ? 'folder' : 'file'}?`}
          message={
            <p>
              <strong className="fm-break">{dialog.entry.name}</strong>
              {dialog.entry.type === 'directory' ? ' and everything inside it' : ''} will be permanently deleted.
              This cannot be undone.
            </p>
          }
          confirmLabel="Delete"
          danger
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDialog(null)}
        />
      )}
    </div>
  );
});
