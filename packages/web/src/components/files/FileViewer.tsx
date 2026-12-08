import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  AtSign,
  Copy,
  Download,
  ExternalLink,
  File as FileIcon,
  MoreVertical,
  Pencil,
  Quote,
  Save,
} from 'lucide-react';
import { highlightCodeLines } from '../../lib/syntax';
import { MarkdownView } from '../../lib/markdown';
import { FsError, fsApi, formatAgo, formatBytes, parentPath, type FsOpenResult } from '../../lib/files-api';
import { ActionSheet, type SheetAction, type SheetAnchor } from './ActionSheet';
import { ConfirmDialog } from './ConfirmDialog';

const HIGHLIGHT_LIMIT = 200 * 1024;
const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);

export interface FileViewerProps {
  cwd: string;
  path: string;
  line?: number;
  /** Read-only preview of a file outside the active workspace. */
  external?: boolean;
  dirtyRef: React.MutableRefObject<boolean>;
  onBack: () => void;
  onChanged: () => void;
  onNotify: (message: string, kind?: 'ok' | 'err') => void;
  onMention?: (relPath: string) => void;
  onQuote?: (q: { filePath: string; lineRange?: string; text: string }) => void;
  onOpenFile?: (path: string, line?: number, external?: boolean) => void;
}

function ext(p: string): string | undefined {
  const base = p.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : undefined;
}

function resolveLinkedTarget(
  currentFilePath: string,
  target: string,
  cwd: string,
  external: boolean,
): { path: string; external: boolean } | null {
  const cleanCwd = cwd.replace(/\/+$/, '');
  const raw = target.trim();
  if (!raw) return null;

  if (raw.startsWith('~/')) {
    return { path: raw, external: true };
  }

  if (raw.startsWith('/')) {
    if (cleanCwd && (raw === cleanCwd || raw.startsWith(`${cleanCwd}/`))) {
      return { path: raw.slice(cleanCwd.length + 1), external: false };
    }
    return { path: raw, external: true };
  }

  if (external) {
    const baseParts = parentPath(currentFilePath).split('/').filter(Boolean);
    for (const part of raw.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') baseParts.pop();
      else baseParts.push(part);
    }
    const abs = `/${baseParts.join('/')}`;
    if (cleanCwd && (abs === cleanCwd || abs.startsWith(`${cleanCwd}/`))) {
      return { path: abs.slice(cleanCwd.length + 1), external: false };
    }
    return { path: abs, external: true };
  }

  const baseParts = parentPath(currentFilePath).split('/').filter(Boolean);
  const resolved = [...baseParts];
  let escaped = 0;
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length > 0) resolved.pop();
      else escaped += 1;
    } else {
      resolved.push(part);
    }
  }
  if (escaped > 0 && cleanCwd) {
    const cwdParts = cleanCwd.split('/').filter(Boolean);
    for (let k = 0; k < escaped; k += 1) cwdParts.pop();
    return { path: `/${[...cwdParts, ...resolved].join('/')}`, external: true };
  }
  return resolved.length > 0 ? { path: resolved.join('/'), external: false } : null;
}

export const FileViewer = React.memo(function FileViewer({
  cwd,
  path,
  line,
  external = false,
  dirtyRef,
  onBack,
  onChanged,
  onNotify,
  onMention,
  onQuote,
  onOpenFile,
}: FileViewerProps) {
  const [file, setFile] = useState<FsOpenResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [menu, setMenu] = useState<SheetAnchor | null>(null);
  const [dialog, setDialog] = useState<'conflict' | 'discard' | null>(null);
  const [conflictMsg, setConflictMsg] = useState('');
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const rowRefs = useRef<Record<number, HTMLTableRowElement | null>>({});
  const selRef = useRef<{ text: string; lineRange?: string } | null>(null);
  const pendingExit = useRef<'back' | 'done'>('back');

  const dirty = editing && file !== null && draft !== file.content;
  useEffect(() => {
    dirtyRef.current = dirty;
    return () => {
      dirtyRef.current = false;
    };
  }, [dirty, dirtyRef]);

  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [dirty]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const f = external ? await fsApi.preview(path) : await fsApi.open(cwd, path);
      setFile(f);
      setDraft(f.content);
      const big = f.content.length > HIGHLIGHT_LIMIT;
      const fExt = ext(f.path);
      const md = !f.binary && !f.tooLarge && Boolean(fExt && MARKDOWN_EXTS.has(fExt));
      setEditing(!external && big && !f.binary && !f.tooLarge && !md);
      return f;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to open file');
      return null;
    } finally {
      setLoading(false);
    }
  }, [cwd, path, external]);

  useEffect(() => {
    void load();
  }, [load]);

  const isImage = Boolean(file?.mime.startsWith('image/')) && file?.mime !== 'image/svg+xml';
  const isMedia = Boolean(file && /^(audio|video)\//.test(file.mime));
  const isPdf = file?.mime === 'application/pdf';
  const textual = Boolean(file && !file.binary && !file.tooLarge);
  const fileExt = ext(file?.path ?? path);
  const isMarkdown = Boolean(textual && fileExt && MARKDOWN_EXTS.has(fileExt));
  const filePathForUrl = file?.path ?? path;
  const inlineUrl =
    (external ? fsApi.previewRawUrl(filePathForUrl, true) : fsApi.downloadUrl(cwd, filePathForUrl, true)) +
    (file ? `&v=${Math.round(file.mtimeMs)}` : '');
  const downloadUrl = external ? fsApi.previewRawUrl(filePathForUrl, false) : fsApi.downloadUrl(cwd, filePathForUrl);

  useEffect(() => {
    rowRefs.current = {};
  }, [file?.path]);

  // Scroll to the target line in view mode.
  useEffect(() => {
    if (!line || loading || editing) return;
    rowRefs.current[line]?.scrollIntoView({ block: 'center' });
  }, [line, loading, editing, file?.path]);

  // Track text selection made inside the viewer so "Quote" works after the menu opens.
  useEffect(() => {
    const onSel = () => {
      const sel = window.getSelection();
      const body = bodyRef.current;
      if (!sel || sel.isCollapsed || !body || !sel.anchorNode || !body.contains(sel.anchorNode)) return;
      const text = sel.toString();
      if (!text.trim()) return;
      const lineOf = (n: Node | null): number | null => {
        for (let c: Node | null = n; c && c !== body; c = c.parentNode) {
          if (c instanceof HTMLElement && c.dataset.lineNumber) return Number(c.dataset.lineNumber);
        }
        return null;
      };
      const a = lineOf(sel.anchorNode);
      const b = lineOf(sel.focusNode);
      const lo = a !== null && b !== null ? Math.min(a, b) : (a ?? b);
      const hi = a !== null && b !== null ? Math.max(a, b) : (a ?? b);
      selRef.current = { text, lineRange: lo === null || hi === null ? undefined : lo === hi ? `${lo}` : `${lo}-${hi}` };
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);

  const startEdit = () => {
    if (!file) return;
    setDraft(file.content);
    setEditing(true);
    window.setTimeout(() => {
      const ta = taRef.current;
      if (!ta) return;
      ta.focus({ preventScroll: true });
      if (line && line > 1) {
        const lines = file.content.split('\n');
        const offset = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
        ta.setSelectionRange(offset, offset);
        const lh = parseFloat(getComputedStyle(ta).lineHeight) || 20;
        ta.scrollTop = Math.max(0, (line - 1) * lh - ta.clientHeight / 2);
      }
    }, 0);
  };

  const save = useCallback(
    async (overwrite = false) => {
      if (!file || saving) return;
      setSaving(true);
      try {
        const r = await fsApi.save(cwd, file.path, draft, file.etag, overwrite);
        setFile({ ...file, content: draft, size: r.size, mtimeMs: r.mtimeMs, etag: r.etag });
        setDialog(null);
        onNotify('Saved', 'ok');
        onChanged();
      } catch (err) {
        if (err instanceof FsError && err.status === 409 && err.code === 'conflict') {
          setConflictMsg(err.message);
          setDialog('conflict');
        } else {
          onNotify(err instanceof Error ? err.message : 'Save failed', 'err');
        }
      } finally {
        setSaving(false);
      }
    },
    [file, saving, cwd, draft, onNotify, onChanged],
  );

  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, save]);

  const requestExit = (kind: 'back' | 'done') => {
    if (dirty) {
      pendingExit.current = kind;
      setDialog('discard');
      return;
    }
    doExit(kind);
  };
  const doExit = (kind: 'back' | 'done') => {
    setDialog(null);
    if (kind === 'back') onBack();
    else {
      setEditing(false);
      if (file) setDraft(file.content);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(editing ? draft : (file?.content ?? ''));
      onNotify('Copied to clipboard', 'ok');
    } catch {
      onNotify('Copy failed', 'err');
    }
  };

  const quote = () => {
    if (!file || !onQuote) return;
    if (selRef.current) {
      onQuote({ filePath: file.path, ...selRef.current });
      return;
    }
    const lines = file.content.replace(/\r\n/g, '\n').split('\n');
    if (line && lines[line - 1] !== undefined) {
      const s = Math.max(1, line - 2);
      const e = Math.min(lines.length, line + 2);
      onQuote({ filePath: file.path, lineRange: s === e ? `${s}` : `${s}-${e}`, text: lines.slice(s - 1, e).join('\n') });
      return;
    }
    const end = Math.min(lines.length, 30);
    onQuote({ filePath: file.path, lineRange: end > 1 ? `1-${end}` : '1', text: lines.slice(0, end).join('\n') });
  };

  const highlighted = useMemo(
    () =>
      file && textual && !editing && !isMarkdown && file.content.length <= HIGHLIGHT_LIMIT
        ? highlightCodeLines(file.content, ext(file.path), { cache: false })
        : [],
    [file, textual, editing, isMarkdown],
  );

  const handleOpenLinkedFile = useCallback(
    (target: string, targetLine?: number) => {
      if (!onOpenFile) return;
      const resolved = resolveLinkedTarget(file?.path ?? path, target, cwd, external);
      if (resolved) onOpenFile(resolved.path, targetLine, resolved.external);
    },
    [onOpenFile, file?.path, path, cwd, external],
  );

  const resolveMarkdownImage = useCallback(
    (src: string): string | null => {
      const resolved = resolveLinkedTarget(file?.path ?? path, src, cwd, external);
      if (!resolved) return null;
      return resolved.external
        ? fsApi.previewRawUrl(resolved.path, true)
        : fsApi.downloadUrl(cwd, resolved.path, true);
    },
    [file?.path, path, cwd, external],
  );

  const name = file?.name ?? path.split('/').pop() ?? path;
  const actions: SheetAction[] = [
    { key: 'dl', label: 'Download', icon: <Download size={16} />, href: downloadUrl, download: true },
    ...(isPdf ? [{ key: 'open', label: 'Open in new tab', icon: <ExternalLink size={16} />, href: inlineUrl }] : []),
    ...(textual ? [{ key: 'copy', label: 'Copy contents', icon: <Copy size={16} />, onSelect: () => void copy() }] : []),
    ...(onMention ? [{ key: 'mention', label: 'Mention in prompt', icon: <AtSign size={16} />, onSelect: () => onMention(path) }] : []),
    ...(onQuote && textual ? [{ key: 'quote', label: 'Quote in prompt', icon: <Quote size={16} />, onSelect: quote }] : []),
  ];

  return (
    <div className="fm-viewer">
      <header className="fm-viewer-head">
        <button type="button" className="icon-btn fm-back" onClick={() => requestExit('back')} aria-label="Back to files">
          <ArrowLeft size={18} />
        </button>
        <div className="fm-viewer-title">
          <span className="fm-viewer-name" title={file?.path ?? path}>{name}</span>
          {external && (
            <span className="fm-ext-badge" title="Read-only preview of a file outside this workspace">
              External
            </span>
          )}
          {dirty && <span className="fm-dirty" role="img" aria-label="Unsaved changes" title="Unsaved changes" />}
        </div>
        {textual && !editing && !external && (
          <button type="button" className="btn btn-ghost fm-hbtn" onClick={startEdit}>
            <Pencil size={16} />
            <span>Edit</span>
          </button>
        )}
        {editing && (
          <>
            <button type="button" className="btn btn-ghost fm-hbtn" onClick={() => requestExit('done')}>
              Done
            </button>
            <button
              type="button"
              className="btn btn-primary fm-hbtn"
              onClick={() => void save()}
              disabled={saving || !dirty}
              title="Save (Ctrl/Cmd+S)"
            >
              <Save size={16} />
              <span>{saving ? 'Saving' : 'Save'}</span>
            </button>
          </>
        )}
        <button
          type="button"
          className="icon-btn fm-more"
          onClick={(ev) => {
            const r = ev.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right, y: r.bottom + 4, alignRight: true });
          }}
          aria-label="File actions"
          aria-haspopup="menu"
        >
          <MoreVertical size={18} />
        </button>
      </header>
      {file && (
        <div className="fm-viewer-meta">
          <span className="fm-path" title={file.path}>{file.path}</span>
          <span>{formatBytes(file.size)}</span>
          <span>{formatAgo(file.mtimeMs)}</span>
        </div>
      )}

      <div className="fm-viewer-body" ref={bodyRef}>
        {loading ? (
          <div className="fm-state">Opening...</div>
        ) : error ? (
          <div className="fm-state fm-state-err">
            <p>{error}</p>
            <button type="button" className="btn btn-ghost" onClick={() => void load()}>Retry</button>
          </div>
        ) : file && isImage ? (
          <div className="fm-preview">
            <img src={inlineUrl} alt={file.name} className="fm-image" />
          </div>
        ) : file && isMedia && file.mime.startsWith('video/') ? (
          <div className="fm-preview">
            <video src={inlineUrl} controls playsInline className="fm-image" />
          </div>
        ) : file && isMedia ? (
          <div className="fm-preview">
            <audio src={inlineUrl} controls className="fm-audio" />
          </div>
        ) : file && (file.binary || file.tooLarge) ? (
          <div className="fm-state fm-nopreview">
            <FileIcon size={36} aria-hidden />
            <h3>{file.tooLarge ? 'File is too large to edit here' : 'Binary file'}</h3>
            <p>
              {file.tooLarge
                ? `${formatBytes(file.size)} is over the 2 MB editing limit.`
                : 'No text preview available.'}{' '}
              Download it to your device instead.
            </p>
            <a className="btn btn-primary fm-dl-btn" href={downloadUrl} download>
              <Download size={16} />
              <span>Download ({formatBytes(file.size)})</span>
            </a>
          </div>
        ) : editing ? (
          <textarea
            ref={taRef}
            className={`fm-editor${isMarkdown ? ' fm-editor-wrap' : ''}`}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            wrap={isMarkdown ? 'soft' : 'off'}
            aria-label={`Editing ${name}`}
          />
        ) : file && isMarkdown ? (
          <div className="fm-markdown">
            {file.content.trim() === '' ? (
              <div className="fm-empty-file">
                {external ? 'This file is empty.' : 'This file is empty. Tap Edit to add content.'}
              </div>
            ) : (
              <MarkdownView
                content={file.content}
                interactive={false}
                onOpenFile={onOpenFile ? handleOpenLinkedFile : undefined}
                resolveImageSrc={resolveMarkdownImage}
              />
            )}
          </div>
        ) : file ? (
          <table className="code-viewer-table fm-code">
            <tbody>
              {highlighted.map((node, idx) => (
                <tr
                  key={idx}
                  ref={(el) => {
                    rowRefs.current[idx + 1] = el;
                  }}
                  data-line-number={idx + 1}
                  className={`code-viewer-row${line === idx + 1 ? ' highlighted' : ''}`}
                >
                  <td className="code-viewer-ln">{idx + 1}</td>
                  <td className="code-viewer-line">
                    <pre>{node}</pre>
                  </td>
                </tr>
              ))}
              {file.content === '' && (
                <tr><td className="fm-empty-file">This file is empty. Tap Edit to add content.</td></tr>
              )}
            </tbody>
          </table>
        ) : null}
      </div>

      {menu && <ActionSheet title={name} subtitle={path} actions={actions} anchor={menu} onClose={() => setMenu(null)} />}

      {dialog === 'conflict' && (
        <ConfirmDialog
          title="File changed on disk"
          message={
            <p>
              {conflictMsg || 'This file was modified after you opened it.'} Overwrite replaces it with your version.
              Reload discards your edits and loads the version on disk.
            </p>
          }
          confirmLabel="Overwrite"
          cancelLabel="Keep editing"
          danger
          extra={{
            label: 'Reload',
            onClick: () => {
              setDialog(null);
              void load().then(() => setEditing(true));
            },
          }}
          onConfirm={() => void save(true)}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'discard' && (
        <ConfirmDialog
          title="Discard unsaved changes?"
          message={<p>Your edits to {name} have not been saved.</p>}
          confirmLabel="Discard"
          cancelLabel="Keep editing"
          danger
          onConfirm={() => doExit(pendingExit.current)}
          onCancel={() => setDialog(null)}
        />
      )}
    </div>
  );
});
