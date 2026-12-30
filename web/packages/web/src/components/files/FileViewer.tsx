import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  AtSign,
  Copy,
  Download,
  ExternalLink,
  MoreHorizontal,
  Pencil,
  Quote,
  WrapText,
} from 'lucide-react';
import { copyText } from '../../lib/clipboard';
import { getDraft, setDraft as storeDraft } from '../../lib/explorer-memory';
import {
  FsError,
  formatAgo,
  formatBytes,
  fsApi,
  parentPath,
  resolveProjectPath,
  type FsOpenResult,
} from '../../lib/files-api';
import { MarkdownView } from '../../lib/markdown';
import { highlightCodeLines } from '../../lib/syntax';
import { Menu, MenuItem, type MenuAnchor } from '../sidebar/Menu';
import { ConfirmDialog } from './ConfirmDialog';

const HIGHLIGHT_LIMIT = 200 * 1024;
const WRAP_KEY = 'graviton-files-wrap';

export interface FileViewerProps {
  cwd: string;
  path: string;
  line?: number;
  /** Read-only preview of a file outside the project. */
  external?: boolean;
  /** Changes when the file may have been edited by the agent. */
  activity: string;
  onBack: () => void;
  onNotify: (message: string, kind?: 'ok' | 'err') => void;
  onMention?: (relPath: string) => void;
  onQuote?: (q: { filePath: string; lineRange?: string; text: string }) => void;
  onOpenFile: (path: string, line?: number, external?: boolean) => void;
}

/** A loaded file. `content` always uses \n; `crlf` remembers what to write back. */
interface OpenFile extends FsOpenResult {
  crlf: boolean;
}

function normalise(file: FsOpenResult): OpenFile {
  const crlf = (file.content.match(/\r\n/g)?.length ?? 0) * 2 > (file.content.match(/\n/g)?.length ?? 0);
  return { ...file, crlf, content: file.content.replace(/\r\n/g, '\n') };
}

function extensionOf(path: string): string {
  const name = path.split('/').pop() ?? '';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export const FileViewer = memo(function FileViewer({
  cwd,
  path,
  line,
  external = false,
  activity,
  onBack,
  onNotify,
  onMention,
  onQuote,
  onOpenFile,
}: FileViewerProps) {
  const [file, setFile] = useState<OpenFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraftText] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [changedOnDisk, setChangedOnDisk] = useState(false);
  const [mediaFailed, setMediaFailed] = useState(false);
  // A link to a line means the source, not the rendered page.
  const [showSource, setShowSource] = useState(Boolean(line));
  const [wrap, setWrap] = useState(() => {
    try {
      return window.localStorage.getItem(WRAP_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [dialog, setDialog] = useState<'conflict' | 'discard' | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const selection = useRef<{ text: string; lineRange?: string } | null>(null);

  const editing = draft !== null;
  const dirty = editing && file !== null && draft !== file.content;

  const read = useCallback(
    async () => normalise(await (external ? fsApi.preview(path) : fsApi.open(cwd, path))),
    [cwd, path, external],
  );

  const load = useCallback(async () => {
    setError(null);
    setFile(null);
    try {
      const next = await read();
      const saved = external ? undefined : getDraft(cwd, next.path);
      // Unsaved edits keep the version they started from, so saving can spot a conflict.
      setFile(saved ? { ...next, etag: saved.etag } : next);
      setDraftText(saved?.text ?? null);
      setChangedOnDisk(Boolean(saved && saved.etag !== next.etag));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'This file could not be opened.');
    }
  }, [read, cwd, external]);
  useEffect(() => {
    void load();
  }, [load]);

  // Follow edits the agent makes while the file is open.
  const latest = useRef({ file, dirty });
  latest.current = { file, dirty };
  const lastActivity = useRef(activity);
  useEffect(() => {
    if (activity === lastActivity.current) return;
    lastActivity.current = activity;
    const id = window.setTimeout(async () => {
      try {
        const next = await read();
        const now = latest.current;
        if (!now.file || next.etag === now.file.etag) return;
        if (now.dirty) setChangedOnDisk(true);
        else {
          setFile(next);
          setDraftText((text) => (text === null ? null : next.content));
        }
      } catch {
        // Deleted or unreadable: keep showing what we have.
      }
    }, 400);
    return () => window.clearTimeout(id);
  }, [activity, read]);

  const edit = (text: string | null) => {
    setDraftText(text);
    if (!file) return;
    storeDraft(cwd, file.path, text !== null && text !== file.content ? { text, etag: file.etag } : null);
  };

  const save = useCallback(
    async (overwrite = false) => {
      if (!file || draft === null || saving) return;
      setSaving(true);
      try {
        const content = file.crlf ? draft.replace(/\n/g, '\r\n') : draft;
        const saved = await fsApi.save(cwd, file.path, content, file.etag, overwrite);
        setFile({ ...file, ...saved, content: draft });
        setChangedOnDisk(false);
        setDialog(null);
        // Typing may have continued while the save was in flight.
        const now = editorRef.current?.value ?? draft;
        storeDraft(cwd, file.path, now !== draft ? { text: now, etag: saved.etag } : null);
        onNotify('Saved');
      } catch (err) {
        if (err instanceof FsError && err.code === 'conflict') setDialog('conflict');
        else onNotify(err instanceof Error ? err.message : 'Save failed', 'err');
      } finally {
        setSaving(false);
      }
    },
    [file, draft, saving, cwd, onNotify],
  );

  const extension = extensionOf(file?.path ?? path);
  const textual = Boolean(file && !file.binary && !file.tooLarge);
  const isMarkdown = textual && ['md', 'markdown', 'mdx'].includes(extension);
  const isSvg = textual && extension === 'svg';
  const hasPreview = isMarkdown || isSvg;
  const previewing = hasPreview && !showSource && !editing;
  const isLarge = textual && file!.content.length > HIGHLIGHT_LIMIT;
  const mediaKind = isSvg ? 'image' : textual ? '' : (file?.mime.split('/')[0] ?? '');

  const urlPath = file?.path ?? path;
  const inlineUrl =
    (external ? fsApi.previewRawUrl(urlPath, true) : fsApi.downloadUrl(cwd, urlPath, true)) +
    (file ? `&v=${Math.round(file.mtimeMs)}` : '');
  const downloadUrl = external ? fsApi.previewRawUrl(urlPath) : fsApi.downloadUrl(cwd, urlPath);

  useEffect(() => {
    const body = bodyRef.current;
    if (!line || !body || editing || previewing) return;
    const row = body.querySelector<HTMLElement>(`[data-line-number="${line}"]`);
    if (row) row.scrollIntoView({ block: 'center' });
    else {
      const pre = body.querySelector('pre');
      if (pre) body.scrollTop = (line - 1) * parseFloat(getComputedStyle(pre).lineHeight) - body.clientHeight / 2;
    }
    // Only when the file first appears, not on every background refresh.
  }, [line, file === null, editing, previewing]);

  // Remember text selected in the file, so Quote still works once the menu has focus.
  useEffect(() => {
    const onSelect = () => {
      const sel = window.getSelection();
      const body = bodyRef.current;
      if (!sel || !body || !sel.anchorNode || !body.contains(sel.anchorNode)) return;
      const text = sel.toString();
      if (!text.trim()) {
        selection.current = null;
        return;
      }
      const lineOf = (node: Node | null) =>
        Number(
          (node instanceof Element ? node : node?.parentElement)?.closest<HTMLElement>('[data-line-number]')
            ?.dataset.lineNumber ?? 0,
        );
      const ends = [lineOf(sel.anchorNode), lineOf(sel.focusNode)].filter(Boolean).sort((a, b) => a - b);
      const [from, to = from] = ends;
      selection.current = { text, lineRange: from ? (from === to ? `${from}` : `${from}-${to}`) : undefined };
    };
    document.addEventListener('selectionchange', onSelect);
    return () => document.removeEventListener('selectionchange', onSelect);
  }, []);

  const startEditing = () => {
    if (!file) return;
    setDraftText(file.content);
    window.setTimeout(() => {
      const el = editorRef.current;
      if (!el) return;
      const at = line ? file.content.split('\n').slice(0, line - 1).join('\n').length + (line > 1 ? 1 : 0) : 0;
      el.focus({ preventScroll: true });
      el.setSelectionRange(at, at);
      if (line) el.scrollTop = (line - 1) * parseFloat(getComputedStyle(el).lineHeight) - el.clientHeight / 2;
    });
  };

  const copy = () =>
    copyText(draft ?? file?.content ?? '').then(
      () => onNotify('Copied'),
      () => onNotify('Copy failed', 'err'),
    );

  const quote = () => {
    if (!file || !onQuote) return;
    if (selection.current) {
      onQuote({ filePath: file.path, ...selection.current });
      return;
    }
    const lines = file.content.split('\n');
    const from = line ? Math.max(1, line - 2) : 1;
    const to = Math.min(lines.length, line ? line + 2 : 30);
    onQuote({ filePath: file.path, lineRange: `${from}-${to}`, text: lines.slice(from - 1, to).join('\n') });
  };

  const toggleWrap = () => {
    setWrap(!wrap);
    try {
      window.localStorage.setItem(WRAP_KEY, wrap ? '0' : '1');
    } catch {
      // Applies until the page closes.
    }
  };

  const code = useMemo(
    () => (textual && !editing && !previewing && !isLarge ? highlightCodeLines(file!.content, extension, { cache: false }) : []),
    [file, textual, editing, previewing, isLarge, extension],
  );

  const resolveLink = useCallback(
    (target: string) => resolveProjectPath(target, cwd, { dir: parentPath(file?.path ?? path), external }),
    [cwd, file?.path, path, external],
  );
  const openLink = useCallback(
    (target: string, targetLine?: number) => {
      const to = resolveLink(target);
      if (to) onOpenFile(to.path, targetLine, to.external);
    },
    [resolveLink, onOpenFile],
  );
  const imageUrl = useCallback(
    (src: string) => {
      const to = resolveLink(src);
      if (!to) return null;
      return to.external ? fsApi.previewRawUrl(to.path, true) : fsApi.downloadUrl(cwd, to.path, true);
    },
    [resolveLink, cwd],
  );

  const name = file?.name ?? path.split('/').pop() ?? path;
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };

  const downloadState = (title: string, detail: string) => (
    <div className="fm-state">
      <p>{title}</p>
      <small>{detail}</small>
      <a className="btn btn-ghost" href={downloadUrl} download="">
        <Download size={15} />
        Download {file && formatBytes(file.size)}
      </a>
    </div>
  );

  let body: ReactNode;
  if (error) {
    body = (
      <div className="fm-state">
        <p>{error}</p>
        <button type="button" className="btn btn-ghost" onClick={() => void load()}>
          Try again
        </button>
      </div>
    );
  } else if (!file) {
    body = (
      <div className="fm-skeleton" role="status" aria-label="Opening file">
        {[48, 72, 60, 34, 66].map((w) => (
          <span key={w} style={{ width: `${w}%` }} />
        ))}
      </div>
    );
  } else if (editing) {
    body = (
      <textarea
        ref={editorRef}
        className="fm-editor"
        value={draft}
        onChange={(e) => edit(e.target.value)}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap={wrap || isMarkdown ? 'soft' : 'off'}
        aria-label={`Editing ${name}`}
      />
    );
  } else if (file.tooLarge) {
    body = downloadState('This file is too large to open here', 'Files up to 2 MB can be viewed and edited.');
  } else if (mediaFailed) {
    body = downloadState('This file could not be shown', 'Your browser may not support its format.');
  } else if (mediaKind === 'image' && (!isSvg || previewing)) {
    body = (
      <div className="fm-media">
        <img src={inlineUrl} alt={file.name} onError={() => setMediaFailed(true)} />
      </div>
    );
  } else if (mediaKind === 'video' || mediaKind === 'audio') {
    const Player = mediaKind;
    body = (
      <div className="fm-media">
        <Player src={inlineUrl} controls onError={() => setMediaFailed(true)} />
      </div>
    );
  } else if (!textual) {
    body = downloadState('No preview for this kind of file', 'It is not text.');
  } else if (!file.content.trim()) {
    body = (
      <div className="fm-state">
        <p>This file is empty.</p>
      </div>
    );
  } else if (previewing) {
    body = (
      <div className="fm-markdown">
        <MarkdownView content={file.content} interactive={false} onOpenFile={openLink} resolveImageSrc={imageUrl} />
      </div>
    );
  } else if (isLarge) {
    body = <pre className="fm-plain">{file.content}</pre>;
  } else {
    body = (
      <table className="code-viewer-table fm-code">
        <tbody>
          {code.map((node, i) => (
            <tr key={i} data-line-number={i + 1} className={`code-viewer-row${line === i + 1 ? ' highlighted' : ''}`}>
              <td className="code-viewer-ln">{i + 1}</td>
              <td className="code-viewer-line">
                <pre>{node}</pre>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  return (
    <div className="fm-viewer">
      <header className="fm-viewer-head">
        <button type="button" className="icon-btn" onClick={onBack} title="Back to files" aria-label="Back to files">
          <ArrowLeft size={17} strokeWidth={1.6} />
        </button>
        <div className="fm-viewer-title">
          <strong title={file?.path ?? path}>{name}</strong>
          <span>
            {external && 'Outside the project, read-only'}
            {!external && (parentPath(file?.path ?? path) || 'Project root')}
            {file && ` · ${formatBytes(file.size)} · ${formatAgo(file.mtimeMs)}`}
          </span>
        </div>
        {editing ? (
          <>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => (dirty ? setDialog('discard') : edit(null))}
            >
              {dirty ? 'Cancel' : 'Done'}
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void save()}
              disabled={saving || !dirty}
              title="Save (Ctrl+S)"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </>
        ) : (
          textual &&
          !external && (
            <button type="button" className="btn btn-ghost" onClick={startEditing}>
              <Pencil size={14} strokeWidth={1.8} />
              Edit
            </button>
          )
        )}
        <button
          type="button"
          className="icon-btn"
          aria-label="File actions"
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setMenu({ x: r.right, top: r.top, bottom: r.bottom, align: 'end' });
          }}
        >
          <MoreHorizontal size={17} />
        </button>
      </header>

      {hasPreview && !editing && (
        <div className="panel-switch" role="group" aria-label="View">
          <button type="button" aria-pressed={!showSource} onClick={() => setShowSource(false)}>
            Preview
          </button>
          <button type="button" aria-pressed={showSource} onClick={() => setShowSource(true)}>
            Source
          </button>
        </div>
      )}
      {changedOnDisk && (
        <div className="panel-banner" role="status">
          <span>This file changed on disk after you started editing.</span>
          <button type="button" className="btn btn-ghost" onClick={() => setDialog('conflict')}>
            Review
          </button>
        </div>
      )}

      <div
        className={`fm-viewer-body ${wrap ? 'is-wrapped' : ''}`}
        ref={bodyRef}
        onKeyDown={(e) => {
          if (editing && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
            e.preventDefault();
            void save();
          }
        }}
      >
        {body}
      </div>

      {menu && (
        <Menu anchor={menu} title={name} onClose={() => setMenu(null)}>
          {onMention && !external && (
            <MenuItem icon={<AtSign size={16} />} onSelect={choose(() => onMention(file?.path ?? path))}>
              Add to message
            </MenuItem>
          )}
          {onQuote && textual && (
            <MenuItem icon={<Quote size={16} />} onSelect={choose(quote)}>
              {selection.current ? 'Quote selection' : 'Quote in message'}
            </MenuItem>
          )}
          {textual && (
            <MenuItem icon={<Copy size={16} />} onSelect={choose(() => void copy())}>
              Copy contents
            </MenuItem>
          )}
          {textual && !previewing && (
            <MenuItem icon={<WrapText size={16} />} checked={wrap} onSelect={choose(toggleWrap)}>
              Wrap lines
            </MenuItem>
          )}
          {file?.mime === 'application/pdf' && (
            <MenuItem
              icon={<ExternalLink size={16} />}
              onSelect={choose(() => void window.open(inlineUrl, '_blank', 'noopener'))}
            >
              Open in new tab
            </MenuItem>
          )}
          <MenuItem icon={<Download size={16} />} href={downloadUrl} onSelect={() => setMenu(null)}>
            Download
          </MenuItem>
        </Menu>
      )}

      {dialog === 'conflict' && (
        <ConfirmDialog
          title="This file changed on disk"
          message={
            <p>
              {name} was changed or removed after you started editing. Overwrite it with your version, or reload
              to drop your edits and see the version on disk.
            </p>
          }
          confirmLabel="Overwrite"
          cancelLabel="Keep editing"
          danger
          extra={{
            label: 'Reload',
            onClick: () => {
              setDialog(null);
              edit(null);
              void load();
            },
          }}
          onConfirm={() => void save(true)}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === 'discard' && (
        <ConfirmDialog
          title="Discard your edits?"
          message={<p>Your changes to {name} have not been saved.</p>}
          confirmLabel="Discard"
          cancelLabel="Keep editing"
          danger
          onConfirm={() => {
            setDialog(null);
            edit(null);
            // Pick up the version on disk if it moved on in the meantime.
            if (changedOnDisk) void load();
          }}
          onCancel={() => setDialog(null)}
        />
      )}
    </div>
  );
});
