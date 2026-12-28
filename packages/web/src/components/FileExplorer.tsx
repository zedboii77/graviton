import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Copy,
  CornerLeftUp,
  Download,
  File as FileIcon,
  FileCode2,
  FileImage,
  FilePlus,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  baseName,
  formatAgo,
  formatBytes,
  fsApi,
  FsError,
  joinPath,
  parentPath,
  projectName,
  resolveProjectPath,
  type FsEntry,
} from '../lib/files-api';
import {
  getDraft,
  getListing,
  getPlace,
  knownFolders,
  moveDrafts,
  setListing,
  setPlace,
  type ViewedFile,
} from '../lib/explorer-memory';
import { copyText } from '../lib/clipboard';
import { formatShortAge } from '../lib/format';
import { ConfirmDialog, PromptDialog } from './files/ConfirmDialog';
import { FileViewer } from './files/FileViewer';
import { UploadQueue } from './files/UploadQueue';
import { useUploads } from './files/useUploads';
import { Menu, MenuItem, moveFocus, type MenuAnchor } from './sidebar/Menu';
import '../styles/file-manager.css';

export interface FileExplorerProps {
  /** Project folder (absolute path). Render with `key={cwd}`: state belongs to one project. */
  cwd: string;
  /** Open a file, e.g. from a chat link. `external` marks files outside the project. */
  targetFile?: { path: string; line?: number; external?: boolean; nonce: number } | null;
  /** Files this session edited, as JSON: [path, added, removed][]. */
  changes?: string;
  /** Changes whenever the agent finishes a step, so the list can catch up with the disk. */
  activity?: string;
  onMentionFile?: (relPath: string) => void;
  onQuoteSelection?: (quote: { filePath: string; lineRange?: string; text: string }) => void;
  /** Incremented when the page returns to the foreground. */
  syncNonce?: number;
}

type DialogState =
  | { kind: 'newFile' | 'newFolder' }
  | { kind: 'rename' | 'move' | 'delete'; entry: FsEntry }
  | null;

type SortKey = 'name' | 'size' | 'mtimeMs';
interface ViewPrefs {
  sort: SortKey;
  descending: boolean;
  showHidden: boolean;
}

const VIEW_KEY = 'graviton-files-view';
const MAX_ROWS = 400;
const COLUMNS: Array<{ key: SortKey; label: string }> = [
  { key: 'name', label: 'Name' },
  { key: 'size', label: 'Size' },
  { key: 'mtimeMs', label: 'Modified' },
];

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'svg']);
const TEXT_EXT = new Set(['md', 'mdx', 'txt', 'log', 'csv']);
const CODE_EXT = new Set(
  'ts tsx js jsx mjs cjs py rs go java c cc cpp h hpp cs css scss html vue svelte json yml yaml toml sh ps1 bat sql rb php swift kt lua'.split(
    ' ',
  ),
);

/** The last chat link that was opened, so returning to this panel does not open it again. */
let handledTarget = 0;

function readView(): ViewPrefs {
  try {
    const v = JSON.parse(window.localStorage.getItem(VIEW_KEY) ?? '{}') as Partial<ViewPrefs>;
    return {
      sort: COLUMNS.some((c) => c.key === v.sort) ? v.sort! : 'name',
      descending: v.descending === true,
      showHidden: v.showHidden !== false,
    };
  } catch {
    return { sort: 'name', descending: false, showHidden: true };
  }
}

function Glyph({ entry }: { entry: FsEntry }) {
  const ext = entry.name.includes('.') ? entry.name.split('.').pop()!.toLowerCase() : '';
  const Icon =
    entry.type === 'directory'
      ? Folder
      : IMAGE_EXT.has(ext)
        ? FileImage
        : CODE_EXT.has(ext)
          ? FileCode2
          : TEXT_EXT.has(ext)
            ? FileText
            : FileIcon;
  return <Icon size={16} strokeWidth={1.6} className="fm-glyph" aria-hidden="true" />;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const anchorOf = (el: Element): MenuAnchor => {
  const r = el.getBoundingClientRect();
  return { x: r.right, top: r.top, bottom: r.bottom, align: 'end' };
};

export const FileExplorer = memo(function FileExplorer({
  cwd,
  targetFile = null,
  changes = '[]',
  activity = '',
  onMentionFile,
  onQuoteSelection,
  syncNonce = 0,
}: FileExplorerProps) {
  const [dir, setDir] = useState(() => getPlace(cwd).dir);
  const [viewing, setViewing] = useState<ViewedFile | null>(() => getPlace(cwd).viewing);
  const [entries, setEntries] = useState<FsEntry[] | null>(() => getListing(cwd, dir));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ query: string; paths: string[]; failed?: boolean } | null>(null);
  const [view, setView] = useState(readView);
  const [showAll, setShowAll] = useState(false);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [menu, setMenu] = useState<{ entry: FsEntry | null; anchor: MenuAnchor } | null>(null);
  const [notice, setNotice] = useState<{ text: string; kind: 'ok' | 'err' } | null>(null);
  const [dragging, setDragging] = useState(false);

  const requestId = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dragDepth = useRef(0);
  /** Row to focus once the next list is drawn; '' means the first one. */
  const focusNext = useRef<string | null>(null);

  const notify = useCallback((text: string, kind: 'ok' | 'err' = 'ok') => setNotice({ text, kind }), []);
  useEffect(() => {
    if (!notice) return;
    const id = window.setTimeout(() => setNotice(null), notice.kind === 'err' ? 6000 : 2500);
    return () => window.clearTimeout(id);
  }, [notice]);

  useEffect(() => setPlace(cwd, dir, viewing), [cwd, dir, viewing]);

  // ----- loading -----
  const goTo = useCallback(
    (path: string, focus = '') => {
      focusNext.current = focus;
      setQuery('');
      setShowAll(false);
      setError(null);
      setEntries(getListing(cwd, path));
      setDir(path);
    },
    [cwd],
  );

  const load = useCallback(
    async (background = false) => {
      const id = ++requestId.current;
      if (!background) setLoading(true);
      try {
        const next = (await fsApi.list(cwd, dir)).entries;
        if (id !== requestId.current) return;
        setListing(cwd, dir, next);
        setEntries(next);
        setError(null);
      } catch (err) {
        if (id !== requestId.current) return;
        if (err instanceof FsError && err.status === 404 && dir) {
          notify(`${baseName(dir)} is no longer there`, 'err');
          goTo(parentPath(dir));
        } else if (!background) {
          setError(err instanceof Error ? err.message : 'This folder could not be opened.');
        }
      } finally {
        if (id === requestId.current) setLoading(false);
      }
    },
    [cwd, dir, goTo, notify],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Catch up quietly after the agent finishes a step or the page returns to the foreground.
  const lastSync = useRef(`${syncNonce}|${activity}`);
  useEffect(() => {
    const key = `${syncNonce}|${activity}`;
    if (key === lastSync.current) return;
    lastSync.current = key;
    const id = window.setTimeout(() => void load(true), 400);
    return () => window.clearTimeout(id);
  }, [syncNonce, activity, load]);

  const uploads = useUploads(cwd, () => void load(true));

  const openFile = useCallback(
    (path: string, line?: number, external = false) => {
      setViewing({ path, line, external, key: Date.now() });
      if (!external) goTo(parentPath(path), path);
    },
    [goTo],
  );
  useEffect(() => {
    if (!targetFile?.path || targetFile.nonce === handledTarget) return;
    handledTarget = targetFile.nonce;
    openFile(targetFile.path, targetFile.line, Boolean(targetFile.external));
  }, [targetFile, openFile]);

  // ----- project-wide search -----
  const needle = query.trim();
  useEffect(() => {
    if (needle.length < 2) {
      setFound(null);
      return;
    }
    let stale = false;
    const id = window.setTimeout(() => {
      fsApi.search(cwd, needle).then(
        (paths) => !stale && setFound({ query: needle, paths }),
        () => !stale && setFound({ query: needle, paths: [], failed: true }),
      );
    }, 180);
    return () => {
      stale = true;
      window.clearTimeout(id);
    };
  }, [cwd, needle, activity]);

  // ----- what to show -----
  const changed = useMemo(() => {
    const files = new Map<string, { add: number; del: number }>();
    const folders = new Set<string>();
    for (const [path, add, del] of JSON.parse(changes) as Array<[string, number, number]>) {
      const target = resolveProjectPath(path, cwd);
      if (!target || target.external) continue;
      files.set(target.path, { add, del });
      for (let p = parentPath(target.path); p; p = parentPath(p)) folders.add(p);
    }
    return { files, folders };
  }, [changes, cwd]);

  const { rows, hiddenCount } = useMemo(() => {
    const all = entries ?? [];
    const q = needle.toLowerCase();
    const kept = all.filter(
      (e) => (view.showHidden || !e.hidden) && (!q || e.name.toLowerCase().includes(q)),
    );
    const { sort, descending } = view;
    if (sort !== 'name' || descending) {
      // The server already sorts by name, folders first.
      const order = new Map(kept.map((e, i) => [e, i]));
      kept.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
        const byName = order.get(a)! - order.get(b)!;
        const by = sort === 'name' ? byName : a[sort] - b[sort] || byName;
        return descending ? -by : by;
      });
    }
    return { rows: kept, hiddenCount: all.filter((e) => e.hidden).length };
  }, [entries, needle, view]);

  const elsewhere = useMemo<FsEntry[]>(() => {
    if (!needle || !found) return [];
    const here = new Set(rows.map((e) => e.path));
    return found.paths
      .filter((p) => !here.has(p))
      .map((path) => ({ name: baseName(path), path, type: 'file', size: 0, mtimeMs: 0, hidden: false }));
  }, [needle, found, rows]);

  const folderCount = entries?.filter((e) => e.type === 'directory').length ?? 0;
  const shownRows = showAll ? rows : rows.slice(0, MAX_ROWS);
  const searching = needle.length >= 2 && found?.query !== needle;
  const root = projectName(cwd);
  const crumbs = dir ? dir.split('/').map((name, i, all) => ({ name, path: all.slice(0, i + 1).join('/') })) : [];

  useEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [dir, viewing]);

  // After the user moves around, keep the keyboard on a sensible row.
  useEffect(() => {
    if (focusNext.current === null || viewing || dialog || !entries) return;
    const buttons = [...(listRef.current?.querySelectorAll<HTMLElement>('.fm-row-main') ?? [])];
    (buttons.find((b) => b.dataset.path === focusNext.current) ?? buttons[0])?.focus();
    focusNext.current = null;
  }, [entries, viewing, dialog]);

  const updateView = (next: Partial<ViewPrefs>) => {
    const merged = { ...view, ...next };
    setView(merged);
    try {
      window.localStorage.setItem(VIEW_KEY, JSON.stringify(merged));
    } catch {
      // The choice still applies until the page closes.
    }
  };

  // ----- actions -----
  const openEntry = (e: FsEntry) => (e.type === 'directory' ? goTo(e.path) : openFile(e.path));

  const submitDialog = async (value: string): Promise<void> => {
    if (!dialog) return;
    if (!('entry' in dialog)) {
      const isFile = dialog.kind === 'newFile';
      const created = await fsApi.create(
        cwd,
        joinPath(dir, value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')),
        isFile ? 'file' : 'directory',
      );
      focusNext.current = created.path;
      await load(true);
      if (isFile) openFile(created.path);
      notify(isFile ? 'File created' : 'Folder created');
    } else {
      const { entry, kind } = dialog;
      if (kind === 'rename' && /[\\/]/.test(value)) {
        throw new Error('A name cannot contain a slash. Use Move to change its folder.');
      }
      const to =
        kind === 'rename'
          ? joinPath(parentPath(entry.path), value)
          : joinPath(value.replace(/\\/g, '/').replace(/^[/.]+(?=\/|$)|^\/+|\/+$/g, ''), entry.name);
      if (to !== entry.path) {
        const moved = await fsApi.rename(cwd, entry.path, to);
        moveDrafts(cwd, entry.path, moved.path);
        notify(kind === 'rename' ? 'Renamed' : `Moved to ${parentPath(moved.path) || root}`);
        focusNext.current = moved.path;
        await load(true);
      }
    }
    // Close last, so focus lands on the new row rather than the old list.
    setDialog(null);
  };

  const cancelDialog = () => {
    if (dialog && 'entry' in dialog) focusNext.current = dialog.entry.path;
    setDialog(null);
  };

  const confirmDelete = async (entry: FsEntry): Promise<void> => {
    setDialog(null);
    const index = rows.findIndex((e) => e.path === entry.path);
    try {
      await fsApi.remove(cwd, entry.path);
      moveDrafts(cwd, entry.path, null);
      focusNext.current = (rows[index + 1] ?? rows[index - 1])?.path ?? '';
      notify(`Deleted ${entry.name}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Delete failed', 'err');
    }
    void load(true);
  };

  const copyPath = (path: string) =>
    copyText(path).then(
      () => notify('Path copied'),
      () => notify('Copy failed', 'err'),
    );

  // Long press opens the row menu on touch screens.
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  const endPress = () => press.current && window.clearTimeout(press.current.timer);

  const renderRow = (e: FsEntry, showFolder = false) => {
    const diff = changed.files.get(e.path);
    const unsaved = e.type === 'file' && getDraft(cwd, e.path) !== undefined;
    return (
      <li
        key={e.path}
        className={`fm-row ${e.type === 'directory' ? 'is-dir' : ''} ${e.hidden ? 'is-hidden' : ''} ${menu?.entry?.path === e.path ? 'is-menu-open' : ''}`}
        onContextMenu={(ev) => {
          ev.preventDefault();
          setMenu({ entry: e, anchor: { x: ev.clientX, top: ev.clientY, bottom: ev.clientY, align: 'start' } });
        }}
      >
        <button
          type="button"
          className="fm-row-main"
          data-path={e.path}
          title={`${e.path}${e.mtimeMs ? `\nModified ${formatAgo(e.mtimeMs)}` : ''}`}
          onClick={() => {
            if (press.current?.fired) press.current.fired = false;
            else openEntry(e);
          }}
          onKeyDown={(ev) => {
            if (showFolder) return;
            if (ev.key === 'F2') setDialog({ kind: 'rename', entry: e });
            else if (ev.key === 'Delete') setDialog({ kind: 'delete', entry: e });
            else return;
            ev.preventDefault();
          }}
          onPointerDown={(ev) => {
            if (ev.pointerType === 'mouse') return;
            endPress();
            const anchor = anchorOf(ev.currentTarget);
            const state = { x: ev.clientX, y: ev.clientY, fired: false, timer: 0 };
            state.timer = window.setTimeout(() => {
              state.fired = true;
              navigator.vibrate?.(12);
              setMenu({ entry: e, anchor });
            }, 480);
            press.current = state;
          }}
          onPointerMove={(ev) => {
            const p = press.current;
            if (p && Math.hypot(ev.clientX - p.x, ev.clientY - p.y) > 8) endPress();
          }}
          onPointerUp={endPress}
          onPointerCancel={endPress}
          onPointerLeave={endPress}
        >
          <Glyph entry={e} />
          <span className="fm-name">
            {e.name}
            {showFolder && parentPath(e.path) && <small>{parentPath(e.path)}</small>}
          </span>
          {unsaved && <span className="panel-tag">Unsaved</span>}
          {diff && (
            <span className="fm-diff" title="Changed in this session">
              {diff.add > 0 && <span className="is-add">+{diff.add}</span>}
              {diff.del > 0 && <span className="is-del">−{diff.del}</span>}
            </span>
          )}
          {e.type === 'directory' && changed.folders.has(e.path) && (
            <span className="fm-changed-dot" role="img" aria-label="Contains changes" title="Contains files changed in this session" />
          )}
          {!showFolder && (
            <>
              <span className="fm-size">{e.type === 'file' ? formatBytes(e.size) : ''}</span>
              <span className="fm-time">{formatShortAge(e.mtimeMs)}</span>
            </>
          )}
        </button>
        <button
          type="button"
          className="fm-row-more"
          aria-label={`Actions for ${e.name}`}
          aria-haspopup="menu"
          onClick={(ev) => setMenu({ entry: e, anchor: anchorOf(ev.currentTarget) })}
        >
          <MoreHorizontal size={16} />
        </button>
      </li>
    );
  };

  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };
  const toast = notice && (
    <div className={`fm-notice is-${notice.kind}`} role="status">
      {notice.text}
    </div>
  );

  if (viewing) {
    return (
      <div className="fm">
        <FileViewer
          key={`${viewing.path}:${viewing.key}`}
          cwd={cwd}
          path={viewing.path}
          line={viewing.line}
          external={viewing.external}
          activity={`${syncNonce}|${activity}`}
          onBack={() => {
            focusNext.current = viewing.path;
            setViewing(null);
            void load(true);
          }}
          onNotify={notify}
          onMention={onMentionFile}
          onQuote={onQuoteSelection}
          onOpenFile={openFile}
        />
        {toast}
      </div>
    );
  }

  let body: ReactNode;
  if (error && !entries) {
    body = (
      <div className="fm-state">
        <p>{error}</p>
        <button type="button" className="btn btn-ghost" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  } else if (!entries) {
    body = (
      <div className="fm-skeleton" role="status" aria-label="Opening folder">
        {[62, 44, 70, 52, 38, 58].map((w) => (
          <span key={w} style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  } else if (needle) {
    body = (
      <>
        {rows.length > 0 && (
          <section aria-label="In this folder">
            <h3 className="fm-group">In {dir ? baseName(dir) : root}</h3>
            <ul className="fm-list">{shownRows.map((e) => renderRow(e))}</ul>
          </section>
        )}
        {elsewhere.length > 0 && (
          <section aria-label="Elsewhere in this project">
            <h3 className="fm-group">{rows.length > 0 ? 'Elsewhere in this project' : 'In this project'}</h3>
            <ul className="fm-list">{elsewhere.map((e) => renderRow(e, true))}</ul>
          </section>
        )}
        {searching ? (
          <p className="panel-hint" role="status">
            Searching the project…
          </p>
        ) : found?.failed ? (
          <p className="panel-hint">The project could not be searched. Only this folder is shown.</p>
        ) : (
          rows.length + elsewhere.length === 0 && (
            <div className="fm-state">
              <p>No files match “{needle}”.</p>
              <small>Ignored folders such as node_modules are only searched when you open them.</small>
            </div>
          )
        )}
      </>
    );
  } else if (rows.length === 0) {
    body = (
      <div className="fm-state">
        <p>{entries.length === 0 ? 'This folder is empty.' : 'Everything here is hidden.'}</p>
        {entries.length === 0 && <small>Drop files here, or use New.</small>}
      </div>
    );
  } else {
    body = (
      <>
        <ul className="fm-list">{shownRows.map((e) => renderRow(e))}</ul>
        {rows.length > shownRows.length && (
          <button type="button" className="fm-show-all" onClick={() => setShowAll(true)}>
            Show {rows.length - shownRows.length} more
          </button>
        )}
      </>
    );
  }

  return (
    <div
      className="fm"
      onDragEnter={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        dragDepth.current += 1;
        setDragging(true);
      }}
      onDragOver={(e) => e.dataTransfer.types.includes('Files') && e.preventDefault()}
      onDragLeave={() => {
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDragging(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        dragDepth.current = 0;
        setDragging(false);
        const files = [...e.dataTransfer.items].flatMap((item) => {
          if (item.webkitGetAsEntry?.()?.isDirectory) {
            notify('Folders cannot be dropped. Zip the folder first.', 'err');
            return [];
          }
          const file = item.getAsFile();
          return file ? [file] : [];
        });
        if (files.length > 0) uploads.addFiles(files, dir);
      }}
    >
      <div className="fm-path-bar">
        <button
          type="button"
          className="icon-btn"
          onClick={() => goTo(parentPath(dir), dir)}
          disabled={!dir}
          title="Up one folder (Backspace)"
          aria-label="Up one folder"
        >
          <CornerLeftUp size={16} strokeWidth={1.6} />
        </button>
        <nav className="fm-crumbs" ref={crumbsRef} aria-label="Folder">
          <button type="button" title={cwd} onClick={() => goTo('')} aria-current={dir ? undefined : 'page'}>
            {root}
          </button>
          {crumbs.map((c) => (
            <span key={c.path}>
              <span aria-hidden="true">/</span>
              <button type="button" onClick={() => goTo(c.path)} aria-current={c.path === dir ? 'page' : undefined}>
                {c.name}
              </button>
            </span>
          ))}
        </nav>
        <button
          type="button"
          className="icon-btn"
          onClick={() => void load()}
          title="Refresh"
          aria-label="Refresh"
        >
          <RefreshCw size={15} strokeWidth={1.6} className={loading ? 'spin' : ''} />
        </button>
        <button
          type="button"
          className="btn btn-ghost panel-new"
          aria-haspopup="menu"
          onClick={(e) => setMenu({ entry: null, anchor: anchorOf(e.currentTarget) })}
        >
          <Plus size={15} />
          New
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = '';
            if (files.length > 0) uploads.addFiles(files, dir);
          }}
        />
      </div>

      <div className="panel-search">
        <Search size={15} strokeWidth={1.6} aria-hidden="true" />
        <input
          type="text"
          role="searchbox"
          placeholder={`Find a file in ${root}`}
          aria-label={`Find a file in ${root}`}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) {
              e.stopPropagation();
              setQuery('');
            } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
              const first = listRef.current?.querySelector<HTMLElement>('.fm-row-main');
              if (!first) return;
              e.preventDefault();
              if (e.key === 'Enter' && needle) first.click();
              else first.focus();
            }
          }}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        {query && (
          <button type="button" onClick={() => setQuery('')} aria-label="Clear search">
            <X size={15} />
          </button>
        )}
      </div>

      <div
        ref={listRef}
        className="fm-scroll"
        onKeyDown={(e) => {
          if (e.key === 'Backspace' && dir) {
            e.preventDefault();
            goTo(parentPath(dir), dir);
          } else moveFocus(e, '.fm-row-main');
        }}
      >
        {entries && !needle && rows.length > 0 && (
          <div className="fm-columns" role="group" aria-label="Sort by">
            {COLUMNS.map(({ key, label }) => {
              const active = view.sort === key;
              const Arrow = view.descending ? ArrowDown : ArrowUp;
              return (
                <button
                  key={key}
                  type="button"
                  className={`is-${key}`}
                  aria-pressed={active}
                  aria-label={`${label}${active ? (view.descending ? ', descending' : ', ascending') : ''}`}
                  // Newest and largest first is what people look for
                  onClick={() => updateView({ sort: key, descending: active ? !view.descending : key !== 'name' })}
                >
                  {label}
                  {active && <Arrow size={12} aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        )}
        {body}
      </div>

      <UploadQueue
        items={uploads.items}
        onCancel={uploads.cancel}
        onRetry={uploads.retry}
        onDismiss={uploads.dismiss}
        onResolve={uploads.resolveConflict}
        onClear={uploads.clearFinished}
      />

      {entries && (
        <footer className="panel-foot">
          <span>
            {[
              folderCount > 0 && plural(folderCount, 'folder'),
              entries.length > folderCount && plural(entries.length - folderCount, 'file'),
            ]
              .filter(Boolean)
              .join(', ') || 'Empty'}
          </span>
          {error && <span className="panel-foot-error">Not refreshed: {error}</span>}
          {hiddenCount > 0 && (
            <button type="button" onClick={() => updateView({ showHidden: !view.showHidden })}>
              {view.showHidden ? 'Hide' : 'Show'} {hiddenCount} hidden
            </button>
          )}
        </footer>
      )}

      {dragging && (
        <div className="fm-drop" aria-hidden="true">
          <Upload size={26} strokeWidth={1.6} />
          Drop to upload to {dir ? baseName(dir) : root}
        </div>
      )}
      {toast}

      {menu && !menu.entry && (
        <Menu anchor={menu.anchor} title="New" onClose={() => setMenu(null)}>
          <MenuItem icon={<FilePlus size={16} />} onSelect={choose(() => setDialog({ kind: 'newFile' }))}>
            New file
          </MenuItem>
          <MenuItem icon={<FolderPlus size={16} />} onSelect={choose(() => setDialog({ kind: 'newFolder' }))}>
            New folder
          </MenuItem>
          <MenuItem icon={<Upload size={16} />} onSelect={choose(() => fileInput.current?.click())}>
            Upload files
          </MenuItem>
        </Menu>
      )}
      {menu?.entry &&
        ((entry) => (
          <Menu anchor={menu.anchor} title={entry.name} onClose={() => setMenu(null)}>
            <MenuItem
              icon={entry.type === 'directory' ? <FolderOpen size={16} /> : <FileIcon size={16} />}
              onSelect={choose(() => openEntry(entry))}
            >
              Open
            </MenuItem>
            {onMentionFile && (
              <MenuItem icon={<AtSign size={16} />} onSelect={choose(() => onMentionFile(entry.path))}>
                Add to message
              </MenuItem>
            )}
            <MenuItem icon={<Copy size={16} />} onSelect={choose(() => void copyPath(entry.path))}>
              Copy path
            </MenuItem>
            <MenuItem
              icon={<Download size={16} />}
              href={fsApi.downloadUrl(cwd, entry.path)}
              onSelect={() => setMenu(null)}
            >
              {entry.type === 'directory' ? 'Download as .zip' : 'Download'}
            </MenuItem>
            <MenuItem icon={<Pencil size={16} />} onSelect={choose(() => setDialog({ kind: 'rename', entry }))}>
              Rename
            </MenuItem>
            <MenuItem icon={<FolderInput size={16} />} onSelect={choose(() => setDialog({ kind: 'move', entry }))}>
              Move
            </MenuItem>
            <MenuItem danger icon={<Trash2 size={16} />} onSelect={choose(() => setDialog({ kind: 'delete', entry }))}>
              Delete
            </MenuItem>
          </Menu>
        ))(menu.entry)}

      {(dialog?.kind === 'newFile' || dialog?.kind === 'newFolder') && (
        <PromptDialog
          title={dialog.kind === 'newFile' ? 'New file' : 'New folder'}
          label={`Name, inside ${dir || root}`}
          placeholder={dialog.kind === 'newFile' ? 'notes.md' : 'my-folder'}
          hint="Use a/b/name to create the folders on the way."
          confirmLabel="Create"
          onSubmit={submitDialog}
          onCancel={cancelDialog}
        />
      )}
      {dialog?.kind === 'rename' && (
        <PromptDialog
          title={`Rename ${dialog.entry.type === 'directory' ? 'folder' : 'file'}`}
          label="New name"
          initial={dialog.entry.name}
          selectBaseName={dialog.entry.type === 'file'}
          confirmLabel="Rename"
          onSubmit={submitDialog}
          onCancel={cancelDialog}
        />
      )}
      {dialog?.kind === 'move' && (
        <PromptDialog
          title={`Move ${dialog.entry.name}`}
          label="To folder"
          initial={`/${parentPath(dialog.entry.path)}`}
          hint={`/ is ${root}. Folders that do not exist are created.`}
          suggestions={['/', ...knownFolders(cwd).map((f) => `/${f}`)]}
          confirmLabel="Move"
          onSubmit={submitDialog}
          onCancel={cancelDialog}
        />
      )}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title={`Delete this ${dialog.entry.type === 'directory' ? 'folder' : 'file'}?`}
          message={
            <p>
              <strong>{dialog.entry.name}</strong>
              {dialog.entry.type === 'directory' ? ' and everything inside it' : ''} will be deleted from disk.
              This cannot be undone.
            </p>
          }
          confirmLabel="Delete"
          danger
          onConfirm={() => void confirmDelete(dialog.entry)}
          onCancel={cancelDialog}
        />
      )}
    </div>
  );
});
