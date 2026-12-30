import React, { useEffect, useInsertionEffect, useMemo, useRef, useState } from 'react';
import {
  AlertOctagon,
  AlertTriangle,
  Check,
  ChevronRight,
  Code,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileDiff,
  Info,
  Lightbulb,
  MessageSquare,
  Play,
  ShieldAlert,
  WrapText,
} from 'lucide-react';
import { copyText } from './clipboard';
import { highlightCodeLines } from './syntax';
import { FileTypeIcon, getLanguageMeta, LanguageIcon } from './file-icons';
import { fenceUiBlocks } from './openui/parser';
import { injectKitStyles, UiBlock } from './openui/UiBlock';
import { useTimelineExpanded } from './timeline-ui-state';

export interface MarkdownViewProps {
  content: string;
  compact?: boolean;
  interactive?: boolean;
  streaming?: boolean;
  onSubmitUiAnswer?: (summary: string, data: Record<string, unknown>) => void;
  onRunCommand?: (cmd: string) => void;
  onOpenFile?: (path: string, line?: number) => void;
  /** Resolve relative/local image paths (e.g. `docs/logo.svg`) to loadable URLs. */
  resolveImageSrc?: (src: string) => string | null;
  /** Optional session/turn scope for preserving collapsible <details> across session switches. */
  persistenceSessionId?: string;
  persistencePrefix?: string;
}

// ============================================================
// URL & File Path Helpers
// ============================================================

function isSafeHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

interface ParsedFileLink {
  path: string;
  line?: number;
  lineLabel?: string;
  isDirectory?: boolean;
}

const COMMON_CODE_EXTS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'py', 'pyi', 'go', 'rs',
  'java', 'kt', 'swift', 'rb', 'php', 'c', 'cpp', 'h', 'hpp', 'css', 'scss',
  'sass', 'less', 'html', 'htm', 'xml', 'svg', 'json', 'jsonc', 'yaml', 'yml',
  'toml', 'md', 'mdx', 'sql', 'sh', 'bash', 'zsh', 'fish', 'txt', 'env', 'ini',
  'conf', 'lock', 'csv', 'diff', 'patch', 'png', 'jpg', 'jpeg', 'webp', 'gif',
]);

const SPECIAL_FILENAMES = new Set([
  'dockerfile', 'makefile', 'readme', 'license', '.env', '.gitignore', '.npmrc',
  'package.json', 'tsconfig.json',
]);

function extractLineRange(raw: string): { cleanPath: string; line?: number; lineLabel?: string } {
  const hashRange = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(raw);
  if (hashRange) {
    const start = Number(hashRange[2]);
    const end = hashRange[3] ? Number(hashRange[3]) : undefined;
    return {
      cleanPath: hashRange[1],
      line: start,
      lineLabel: end && end !== start ? `L${start}–${end}` : `L${start}`,
    };
  }
  const colonRange = /^(.*?):(\d+)(?:-(\d+))?$/.exec(raw);
  if (colonRange) {
    const start = Number(colonRange[2]);
    const end = colonRange[3] ? Number(colonRange[3]) : undefined;
    return {
      cleanPath: colonRange[1],
      line: start,
      lineLabel: end && end !== start ? `L${start}–${end}` : `:${start}`,
    };
  }
  return { cleanPath: raw };
}

function parseFileUrl(rawUrl: string): ParsedFileLink | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  // file:///abs/path/to/file.ts#L10-L20
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      let pathname = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:\//.test(pathname)) pathname = pathname.slice(1);
      const combined = pathname + (u.hash || '');
      const { cleanPath, line, lineLabel } = extractLineRange(combined);
      if (!cleanPath) return null;
      const base = cleanPath.replace(/\/+$/, '').split('/').pop() ?? '';
      const hasExt = base.includes('.') && !base.startsWith('.');
      const isDirectory = cleanPath.endsWith('/') || (!hasExt && !SPECIAL_FILENAMES.has(base.toLowerCase()));
      return { path: cleanPath, line, lineLabel, isDirectory };
    } catch {
      const stripped = trimmed.replace(/^file:\/\//i, '');
      const { cleanPath, line, lineLabel } = extractLineRange(stripped);
      return cleanPath ? { path: cleanPath, line, lineLabel } : null;
    }
  }

  // Reject other URI schemes (http:, mailto:, javascript:, conversation:, data:, etc.) or pure hash anchors
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith('#')) {
    return null;
  }

  // Relative or absolute workspace file link: [App.tsx](packages/web/src/App.tsx#L10)
  const { cleanPath, line, lineLabel } = extractLineRange(trimmed);
  if (!cleanPath || /\s/.test(cleanPath)) return null;
  const base = cleanPath.replace(/\/+$/, '').split('/').pop()?.toLowerCase() ?? '';
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1) : '';
  const looksLikeFile =
    cleanPath.includes('/') ||
    line !== undefined ||
    SPECIAL_FILENAMES.has(base) ||
    (ext.length > 0 && COMMON_CODE_EXTS.has(ext));
  if (!looksLikeFile) return null;

  const isDirectory = cleanPath.endsWith('/') || (!ext && !SPECIAL_FILENAMES.has(base));
  return { path: cleanPath, line, lineLabel, isDirectory };
}

const FILE_PATH_RE =
  /^(?:\.{0,2}\/|~\/)?(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,10}(?::(\d+)(?:-(\d+))?)?$/;

function parseInlineFileRef(text: string): ParsedFileLink | null {
  const trimmed = text.trim();
  if (!trimmed || /^https?:\/\//i.test(trimmed) || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith('--') || trimmed.startsWith('/api/')) return null;

  const baseLower = trimmed.split('/').pop()?.toLowerCase() ?? '';
  if (SPECIAL_FILENAMES.has(baseLower)) {
    return { path: trimmed };
  }

  const match = FILE_PATH_RE.exec(trimmed);
  if (!match) return null;

  const hasSlash = trimmed.includes('/');
  const hasLine = Boolean(match[1]);
  const cleanBeforeColon = hasLine ? trimmed.slice(0, trimmed.lastIndexOf(':')) : trimmed;
  const ext = cleanBeforeColon.split('.').pop()?.toLowerCase() ?? '';
  if (!hasSlash && !hasLine && !COMMON_CODE_EXTS.has(ext)) return null;
  // Avoid matching common domains like "github.com" or "example.org"
  if (!hasSlash && !hasLine && ['com', 'org', 'net', 'io', 'dev', 'ai', 'app', 'co'].includes(ext)) {
    return null;
  }

  const line = match[1] ? Number(match[1]) : undefined;
  const endLine = match[2] ? Number(match[2]) : undefined;
  const lineLabel = line
    ? endLine && endLine !== line
      ? `L${line}–${endLine}`
      : `:${line}`
    : undefined;
  return { path: cleanBeforeColon, line, lineLabel };
}

function formatFileLabel(rawLabel: string, file: ParsedFileLink): string {
  // Strip outer backticks if model wrote [`App.tsx`](file:///...)
  let label = rawLabel.trim();
  if (label.startsWith('`') && label.endsWith('`') && label.length > 2) {
    label = label.slice(1, -1).trim();
  }
  // If label is an absolute filesystem path, shorten to basename for readability
  if (label.startsWith('/') && label.length > 36) {
    const clean = label.replace(/\/+$/, '');
    const leaf = clean.split('/').pop();
    if (leaf) return leaf;
  }
  return label || file.path.split('/').pop() || file.path;
}

function labelAlreadyHasLine(label: string, line?: number): boolean {
  if (!line) return true;
  return new RegExp(`(?::|#L|\\bL)${line}\\b`, 'i').test(label);
}

// ============================================================
// HTML Attribute, Slug & Safe Image Helpers
// ============================================================

function parseHtmlAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function parseSafeDimension(val?: string): string | undefined {
  if (!val) return undefined;
  const trimmed = val.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed}px`;
  if (/^\d+(?:\.\d+)?(?:px|%|rem|em)$/.test(trimmed)) return trimmed;
  return undefined;
}

function resolveImgUrl(src: string, resolveImageSrc?: (src: string) => string | null): string | null {
  const trimmed = src.trim();
  if (!trimmed) return null;
  if (isSafeHttpUrl(trimmed)) return trimmed;
  if (resolveImageSrc) {
    const resolved = resolveImageSrc(trimmed);
    if (resolved) return resolved;
  }
  return null;
}

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, '')
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\w -]/g, '')
    .trim()
    .replace(/ /g, '-');
}

function handleAnchorClick(e: React.MouseEvent<HTMLAnchorElement>, href: string): void {
  const id = decodeURIComponent(href.slice(1)).toLowerCase();
  if (!id) return;
  const root = e.currentTarget.closest('.md-root');
  const escaped =
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(id)
      : id.replace(/["\\]/g, '\\$&');
  const target = root?.querySelector(`#${escaped}`) ?? document.getElementById(id);
  if (target) {
    e.preventDefault();
    target.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

function renderSafeHtmlImage(
  key: string,
  attrStr: string,
  resolveImageSrc?: (src: string) => string | null,
  onOpenFile?: (path: string, line?: number) => void,
  block = false,
): React.ReactNode {
  const attrs = parseHtmlAttrs(attrStr);
  const src = attrs.src ?? '';
  const alt = attrs.alt ?? '';
  const width = parseSafeDimension(attrs.width);
  const height = parseSafeDimension(attrs.height);
  const resolved = resolveImgUrl(src, resolveImageSrc);
  if (resolved) {
    const style: React.CSSProperties = {};
    if (width) style.width = width;
    if (height) style.height = height;
    return (
      <img
        key={key}
        src={resolved}
        alt={alt || 'Image'}
        className={block ? 'md-html-img md-html-img-block' : 'md-html-img'}
        style={Object.keys(style).length ? style : undefined}
        loading="lazy"
      />
    );
  }
  const fileRef = parseFileUrl(src);
  if (fileRef) {
    return renderFileLinkNode(key, alt || fileRef.path.split('/').pop() || 'Image', fileRef, onOpenFile);
  }
  return alt ? <span key={key}>{alt}</span> : null;
}

// ============================================================
// Inline Renderer
// ============================================================

// Order matters: escaped chars -> double-backtick code -> single-backtick code ->
// linked image -> image -> markdown link -> safe inline HTML -> bare http(s) url ->
// bold+italic -> bold -> strike -> italic
const INLINE_TOKEN_RE =
  /\\(?<esc>[\\`*_{}[\]()#+\-.!~|])|``(?<code2>[^`\n]+(?:`[^`\n]+)*)``|`(?<code1>[^`\n]+)`|\[!\[(?<limgAlt>[^\]\n]*)\]\((?<limgSrc>(?:[^)\s]|\([^)\s]*\))+)\)\]\((?<limgHref>(?:[^)\s]|\([^)\s]*\))+)\)|!\[(?<imgAlt>[^\]\n]*)\]\((?<imgSrc>(?:[^)\s]|\([^)\s]*\))+)\)|\[(?<linkLabel>(?:[^\]\n\\]|\\.)+)\]\((?<linkUrl>(?:[^)\s]|\([^)\s]*\))+)\)|(?<htmlBr><br\s*\/?>)|<img\s+(?<htmlImg>[^>\n]*?)\/?>|<a\s+(?<htmlAAttrs>[^>\n]*?)>(?<htmlABody>.*?)<\/a>|<(?<htmlTag>strong|b|em|i|code|del|s|kbd|sup|sub)>(?<htmlBody>.*?)<\/\k<htmlTag>>|(?<bareUrl>https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)|\*\*\*(?<bi>[^*\n]+)\*\*\*|\*\*(?<b1>[^*\n]+)\*\*|(?<![A-Za-z0-9_])__(?<b2>[^_\n]+)__(?![A-Za-z0-9_])|~~(?<del>[^~\n]+)~~|\*(?<em1>[^*\n]+)\*|(?<![A-Za-z0-9_])_(?<em2>[^_\n]+)_(?![A-Za-z0-9_])/gi;

function renderFileLinkNode(
  key: string,
  displayLabel: string,
  file: ParsedFileLink,
  onOpenFile?: (path: string, line?: number) => void,
): React.ReactNode {
  const showLineBadge = file.lineLabel && !labelAlreadyHasLine(displayLabel, file.line);
  const tooltip = `${file.path}${file.line ? `:${file.line}` : ''}`;

  if (onOpenFile) {
    return (
      <button
        key={key}
        type="button"
        className="md-file-chip"
        title={`Open ${tooltip}`}
        onClick={() => onOpenFile(file.path, file.line)}
      >
        <FileTypeIcon path={file.path} isDirectory={file.isDirectory} size={13} className="md-file-chip-ico" />
        <span className="md-file-chip-name">{displayLabel}</span>
        {showLineBadge && <span className="md-file-chip-line">{file.lineLabel}</span>}
      </button>
    );
  }

  return (
    <span key={key} className="md-file-chip is-static" title={tooltip}>
      <FileTypeIcon path={file.path} isDirectory={file.isDirectory} size={13} className="md-file-chip-ico" />
      <span className="md-file-chip-name">{displayLabel}</span>
      {showLineBadge && <span className="md-file-chip-line">{file.lineLabel}</span>}
    </span>
  );
}

function renderInline(
  text: string,
  keyPrefix: string,
  onOpenFile?: (path: string, line?: number) => void,
  resolveImageSrc?: (src: string) => string | null,
): React.ReactNode[] {
  if (!text) return [];
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let idx = 0;

  while (cursor < text.length) {
    INLINE_TOKEN_RE.lastIndex = cursor;
    const match = INLINE_TOKEN_RE.exec(text);
    if (!match) {
      nodes.push(cursor === 0 ? text : text.slice(cursor));
      break;
    }

    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }

    cursor = match.index + match[0].length;
    const key = `${keyPrefix}-i-${idx++}`;
    const g = match.groups ?? {};

    if (g.esc !== undefined) {
      nodes.push(g.esc);
    } else if (g.code2 !== undefined || g.code1 !== undefined) {
      const rawCode = g.code2 ?? g.code1 ?? '';
      const codeText = rawCode.trim();
      const fileRef = parseInlineFileRef(codeText);
      if (fileRef && onOpenFile) {
        const displayName = fileRef.line
          ? codeText.slice(0, codeText.lastIndexOf(':'))
          : codeText;
        nodes.push(renderFileLinkNode(key, displayName, fileRef, onOpenFile));
      } else {
        nodes.push(
          <code key={key} className="md-inline-code">
            {rawCode}
          </code>,
        );
      }
    } else if (g.limgSrc !== undefined && g.limgHref !== undefined) {
      // Linked image [![alt](imgSrc)](linkHref)
      const alt = g.limgAlt ?? '';
      const resolvedImg = resolveImgUrl(g.limgSrc, resolveImageSrc);
      const href = g.limgHref.trim();
      const imgNode = resolvedImg ? (
        <img src={resolvedImg} alt={alt || 'Image'} className="md-badge-img" loading="lazy" />
      ) : (
        <span>{alt || g.limgSrc}</span>
      );

      if (isSafeHttpUrl(href)) {
        nodes.push(
          <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="md-img-link" title={alt || href}>
            {imgNode}
          </a>,
        );
      } else if (href.startsWith('#')) {
        nodes.push(
          <a key={key} href={href} className="md-img-link" onClick={(e) => handleAnchorClick(e, href)}>
            {imgNode}
          </a>,
        );
      } else {
        const fileRef = parseFileUrl(href);
        if (fileRef && onOpenFile) {
          nodes.push(
            <button
              key={key}
              type="button"
              className="md-img-link-btn"
              title={`Open ${fileRef.path}`}
              onClick={() => onOpenFile(fileRef.path, fileRef.line)}
            >
              {imgNode}
            </button>,
          );
        } else {
          nodes.push(<React.Fragment key={key}>{imgNode}</React.Fragment>);
        }
      }
    } else if (g.imgSrc !== undefined) {
      // Image ![alt](url)
      const alt = g.imgAlt ?? '';
      const src = g.imgSrc.trim();
      const resolved = resolveImgUrl(src, resolveImageSrc);
      if (resolved) {
        nodes.push(
          <img
            key={key}
            src={resolved}
            alt={alt || 'Image'}
            className="md-inline-img"
            loading="lazy"
          />,
        );
      } else {
        const fileRef = parseFileUrl(src);
        if (fileRef) {
          nodes.push(renderFileLinkNode(key, alt || fileRef.path.split('/').pop() || 'Image', fileRef, onOpenFile));
        } else {
          nodes.push(<span key={key}>{alt || match[0]}</span>);
        }
      }
    } else if (g.linkLabel !== undefined && g.linkUrl !== undefined) {
      // Markdown link [label](url)
      const rawLabel = g.linkLabel.replace(/\\([\\`*_{}[\]()#+\-.!~|])/g, '$1');
      const url = g.linkUrl.trim();

      if (isSafeHttpUrl(url)) {
        nodes.push(
          <a
            key={key}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            <span>{renderInline(rawLabel, `${key}-l`, onOpenFile, resolveImageSrc)}</span>
            <ExternalLink size={11} strokeWidth={2} className="md-link-ext" aria-hidden="true" />
          </a>,
        );
      } else if (/^conversation:\/\//i.test(url)) {
        nodes.push(
          <span key={key} className="md-conv-chip" title={url}>
            <MessageSquare size={12} strokeWidth={1.9} aria-hidden="true" />
            <span>{rawLabel}</span>
          </span>,
        );
      } else {
        const fileRef = parseFileUrl(url);
        if (fileRef) {
          const displayLabel = formatFileLabel(rawLabel, fileRef);
          nodes.push(renderFileLinkNode(key, displayLabel, fileRef, onOpenFile));
        } else if (url.startsWith('#')) {
          nodes.push(
            <a key={key} href={url} className="md-link" onClick={(e) => handleAnchorClick(e, url)}>
              {renderInline(rawLabel, `${key}-a`, onOpenFile, resolveImageSrc)}
            </a>,
          );
        } else {
          nodes.push(<span key={key}>{renderInline(rawLabel, `${key}-t`, onOpenFile, resolveImageSrc)}</span>);
        }
      }
    } else if (g.htmlBr !== undefined) {
      nodes.push(<br key={key} />);
    } else if (g.htmlImg !== undefined) {
      const imgEl = renderSafeHtmlImage(key, g.htmlImg, resolveImageSrc, onOpenFile, false);
      if (imgEl) nodes.push(imgEl);
    } else if (g.htmlAAttrs !== undefined && g.htmlABody !== undefined) {
      const attrs = parseHtmlAttrs(g.htmlAAttrs);
      const href = (attrs.href ?? '').trim();
      const innerNodes = renderInline(g.htmlABody, `${key}-ha`, onOpenFile, resolveImageSrc);
      if (isSafeHttpUrl(href)) {
        nodes.push(
          <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="md-link">
            <span>{innerNodes}</span>
            <ExternalLink size={11} strokeWidth={2} className="md-link-ext" aria-hidden="true" />
          </a>,
        );
      } else if (href.startsWith('#')) {
        nodes.push(
          <a key={key} href={href} className="md-link" onClick={(e) => handleAnchorClick(e, href)}>
            {innerNodes}
          </a>,
        );
      } else {
        const fileRef = parseFileUrl(href);
        if (fileRef) {
          nodes.push(renderFileLinkNode(key, formatFileLabel(g.htmlABody.replace(/<[^>]+>/g, ''), fileRef), fileRef, onOpenFile));
        } else {
          nodes.push(<span key={key}>{innerNodes}</span>);
        }
      }
    } else if (g.htmlTag !== undefined && g.htmlBody !== undefined) {
      const tag = g.htmlTag.toLowerCase();
      if (tag === 'code') {
        nodes.push(
          <code key={key} className="md-inline-code">
            {g.htmlBody}
          </code>,
        );
      } else if (tag === 'kbd') {
        nodes.push(
          <kbd key={key} className="md-kbd">
            {g.htmlBody}
          </kbd>,
        );
      } else {
        const innerNodes = renderInline(g.htmlBody, `${key}-ht`, onOpenFile, resolveImageSrc);
        if (tag === 'strong' || tag === 'b') nodes.push(<strong key={key}>{innerNodes}</strong>);
        else if (tag === 'em' || tag === 'i') nodes.push(<em key={key}>{innerNodes}</em>);
        else if (tag === 'del' || tag === 's') nodes.push(<del key={key}>{innerNodes}</del>);
        else if (tag === 'sup') nodes.push(<sup key={key}>{innerNodes}</sup>);
        else if (tag === 'sub') nodes.push(<sub key={key}>{innerNodes}</sub>);
        else nodes.push(<span key={key}>{innerNodes}</span>);
      }
    } else if (g.bareUrl !== undefined) {
      // Bare HTTP(S) autolink — strip trailing sentence punctuation
      let rawUrl = g.bareUrl;
      let trailing = '';
      while (/[.,;:!?]$/.test(rawUrl)) {
        trailing = rawUrl[rawUrl.length - 1] + trailing;
        rawUrl = rawUrl.slice(0, -1);
      }
      if (isSafeHttpUrl(rawUrl)) {
        nodes.push(
          <React.Fragment key={key}>
            <a
              href={rawUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="md-link"
            >
              <span>{rawUrl}</span>
              <ExternalLink size={11} strokeWidth={2} className="md-link-ext" aria-hidden="true" />
            </a>
            {trailing}
          </React.Fragment>,
        );
      } else {
        nodes.push(g.bareUrl);
      }
    } else if (g.bi !== undefined) {
      nodes.push(
        <strong key={key}>
          <em>{renderInline(g.bi, `${key}-bi`, onOpenFile, resolveImageSrc)}</em>
        </strong>,
      );
    } else if (g.b1 !== undefined || g.b2 !== undefined) {
      const inner = g.b1 ?? g.b2 ?? '';
      nodes.push(<strong key={key}>{renderInline(inner, `${key}-b`, onOpenFile, resolveImageSrc)}</strong>);
    } else if (g.del !== undefined) {
      nodes.push(<del key={key}>{renderInline(g.del, `${key}-s`, onOpenFile, resolveImageSrc)}</del>);
    } else if (g.em1 !== undefined || g.em2 !== undefined) {
      const inner = g.em1 ?? g.em2 ?? '';
      nodes.push(<em key={key}>{renderInline(inner, `${key}-em`, onOpenFile, resolveImageSrc)}</em>);
    }
  }

  return nodes;
}

// ============================================================
// Specialized Fence Renderers
// ============================================================

const CopyButton = React.memo(function CopyButton({
  text,
  label = 'Copy',
}: {
  text: string | (() => string);
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      const resolved = typeof text === 'function' ? text() : text;
      await copyText(resolved);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      className={`btn btn-ghost md-copy-btn${copied ? ' is-copied' : ''}`}
      onClick={handleCopy}
      aria-label={label}
    >
      {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
      <span>{copied ? 'Copied' : label}</span>
    </button>
  );
});

const SHELL_LANGS = new Set(['bash', 'sh', 'shell', 'zsh', 'fish']);

const CodeBlock = React.memo(function CodeBlock({
  language,
  code,
  streaming = false,
  onRunCommand,
}: {
  language: string;
  code: string;
  streaming?: boolean;
  onRunCommand?: (cmd: string) => void;
}) {
  const [wrapped, setWrapped] = useState(false);
  const normLang = language.trim().toLowerCase();
  const isShell = SHELL_LANGS.has(normLang);
  const langMeta = getLanguageMeta(language);
  const highlightedLines = useMemo(
    () => highlightCodeLines(code, language, { cache: !streaming }),
    [code, language, streaming],
  );

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">
          <LanguageIcon language={language} size={13} />
          <span>{langMeta.label}</span>
        </span>
        <div className="md-code-actions">
          {isShell && onRunCommand ? (
            <button
              type="button"
              className="btn btn-ghost md-copy-btn md-run-btn"
              onClick={() => onRunCommand(code)}
              aria-label="Run command"
            >
              <Play size={12} />
              <span>Run</span>
            </button>
          ) : null}
          <button
            type="button"
            className={`btn btn-ghost md-copy-btn${wrapped ? ' is-active' : ''}`}
            onClick={() => setWrapped((w) => !w)}
            aria-pressed={wrapped}
            aria-label="Toggle line wrapping"
          >
            <WrapText size={12} />
            <span>{wrapped ? 'Unwrap' : 'Wrap'}</span>
          </button>
          <CopyButton text={code} />
        </div>
      </div>
      <pre className={`md-code-pre${wrapped ? ' is-wrapped' : ''}`}>
        <code className="md-code-lines">
          {highlightedLines.map((lineNode, idx) => (
            <span key={idx} className="md-code-line">
              <span className="md-code-ln" aria-hidden="true">
                {idx + 1}
              </span>
              <span className="md-code-text">{lineNode === '' ? '\u00a0' : lineNode}</span>
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
});

const DiffBlock = React.memo(function DiffBlock({ code }: { code: string }) {
  const { lines, additions, deletions } = useMemo(() => {
    const raw = code.replace(/\r\n/g, '\n').split('\n');
    let add = 0;
    let del = 0;
    for (const l of raw) {
      if (l.startsWith('+') && !l.startsWith('+++')) add += 1;
      else if (l.startsWith('-') && !l.startsWith('---')) del += 1;
    }
    return { lines: raw, additions: add, deletions: del };
  }, [code]);

  return (
    <div className="md-diff-block">
      <div className="md-code-header">
        <span className="md-code-lang">
          <FileDiff size={13} strokeWidth={1.85} className="ft-ico ft-diff" aria-hidden="true" />
          <span>Diff</span>
          {(additions > 0 || deletions > 0) && (
            <span className="md-diff-stats">
              {additions > 0 && <span className="stat-add">+{additions}</span>}
              {deletions > 0 && <span className="stat-del">{'\u2212'}{deletions}</span>}
            </span>
          )}
        </span>
        <div className="md-code-actions">
          <CopyButton text={code} />
        </div>
      </div>
      <div className="md-diff-body">
        {lines.map((line, idx) => {
          const isAdd = line.startsWith('+') && !line.startsWith('+++');
          const isDel = line.startsWith('-') && !line.startsWith('---');
          const isHunk = line.startsWith('@@');
          const isMeta = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ');
          const cls = isAdd
            ? ' diff-line-add'
            : isDel
              ? ' diff-line-del'
              : isHunk
                ? ' diff-line-hunk'
                : isMeta
                  ? ' diff-line-meta'
                  : '';
          return (
            <div key={idx} className={`md-diff-line${cls}`}>
              <span className="md-diff-ln" aria-hidden="true">
                {idx + 1}
              </span>
              <span className="md-diff-text">{line || ' '}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
});

function isSafeSvg(svgSource: string): boolean {
  const trimmed = svgSource.trim();
  if (!/^<svg[\s>]/i.test(trimmed)) return false;
  if (/<script[\s>]/i.test(trimmed)) return false;
  if (/\son[a-z]+\s*=/i.test(trimmed)) return false;
  if (/javascript:/i.test(trimmed)) return false;
  return true;
}

const SvgBlock = React.memo(function SvgBlock({ code }: { code: string }) {
  const [showCode, setShowCode] = useState(false);
  const safe = useMemo(() => isSafeSvg(code), [code]);

  if (!safe || showCode) {
    return (
      <div>
        {safe ? (
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 4 }}>
            <button type="button" className="btn btn-ghost md-copy-btn" onClick={() => setShowCode(false)}>
              <Eye size={12} />
              <span>Preview SVG</span>
            </button>
          </div>
        ) : null}
        <CodeBlock language="svg" code={code} />
      </div>
    );
  }

  const dataUri = `data:image/svg+xml;utf8,${encodeURIComponent(code)}`;

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">
          <LanguageIcon language="svg" size={13} />
          <span>SVG</span>
        </span>
        <div className="md-code-actions">
          <button
            type="button"
            className="btn btn-ghost md-copy-btn"
            onClick={() => setShowCode(true)}
          >
            <Code size={12} />
            <span>Source</span>
          </button>
          <CopyButton text={code} />
        </div>
      </div>
      <div className="md-svg-preview">
        <img src={dataUri} alt="SVG diagram preview" />
      </div>
    </div>
  );
});

interface MermaidEdge {
  from: string;
  op: string;
  label?: string;
  to: string;
}

function parseMermaidPreview(source: string): { kind: string; edges: MermaidEdge[]; lines: string[] } {
  const rawLines = source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('%%'));

  const header = rawLines[0] ?? 'mermaid';
  const edges: MermaidEdge[] = [];
  const edgeRe =
    /^([A-Za-z0-9_.-]+(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?)\s*(-->|---|-.->|==>|->|->>|-->>)\s*(?:\|([^|]+)\|\s*)?([A-Za-z0-9_.-]+(?:\[[^\]]*\]|\([^)]*\)|\{[^}]*\})?)/;

  for (const line of rawLines.slice(1)) {
    const m = edgeRe.exec(line);
    if (m) {
      edges.push({
        from: m[1],
        op: m[2],
        label: m[3]?.trim(),
        to: m[4],
      });
    }
  }

  return { kind: header, edges, lines: rawLines };
}

const MermaidBlock = React.memo(function MermaidBlock({ code }: { code: string }) {
  const [mode, setMode] = useState<'preview' | 'source'>('preview');
  const parsed = useMemo(() => parseMermaidPreview(code), [code]);
  const highlightedLines = useMemo(
    () => (mode === 'source' ? highlightCodeLines(code, 'plain', { cache: false }) : []),
    [code, mode],
  );

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">
          <LanguageIcon language="mermaid" size={13} />
          <span>Mermaid · {parsed.kind}</span>
        </span>
        <div className="md-code-actions">
          <button
            type="button"
            className="btn btn-ghost md-copy-btn"
            onClick={() => setMode((m) => (m === 'preview' ? 'source' : 'preview'))}
          >
            {mode === 'preview' ? <Code size={12} /> : <Eye size={12} />}
            <span>{mode === 'preview' ? 'Source' : 'Preview'}</span>
          </button>
          <CopyButton text={code} />
        </div>
      </div>
      {mode === 'preview' ? (
        <div className="md-mermaid-preview">
          {parsed.edges.length > 0 ? (
            <div className="md-mermaid-nodes">
              {parsed.edges.map((edge, idx) => (
                <div key={idx} className="md-mermaid-edge">
                  <span className="md-mermaid-node">{edge.from}</span>
                  <span className="md-mermaid-arrow">
                    {edge.label ? `${edge.op} ${edge.label} ${edge.op}` : edge.op}
                  </span>
                  <span className="md-mermaid-node">{edge.to}</span>
                </div>
              ))}
            </div>
          ) : (
            <pre className="md-code-pre">
              <code>{parsed.lines.join('\n')}</code>
            </pre>
          )}
        </div>
      ) : (
        <pre className="md-code-pre">
          <code className="md-code-lines">
            {highlightedLines.map((lineNode, idx) => (
              <span key={idx} className="md-code-line">
                <span className="md-code-ln" aria-hidden="true">
                  {idx + 1}
                </span>
                <span className="md-code-text">{lineNode === '' ? '\u00a0' : lineNode}</span>
              </span>
            ))}
          </code>
        </pre>
      )}
    </div>
  );
});

// ============================================================
// GFM Table Renderer
// ============================================================

type ColAlign = 'left' | 'center' | 'right';

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (trimmed[i] === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }
    current += trimmed[i];
  }
  cells.push(current.trim());
  return cells;
}

function parseSeparatorRow(line: string): ColAlign[] | null {
  if (!line.includes('|') && !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns: ColAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function escapeCsvCell(cell: string): string {
  if (/[",\n]/.test(cell)) {
    return `"${cell.replace(/"/g, '""')}"`;
  }
  return cell;
}

const TableBlock = React.memo(function TableBlock({
  headers,
  alignments,
  rows,
  onOpenFile,
  resolveImageSrc,
}: {
  headers: string[];
  alignments: ColAlign[];
  rows: string[][];
  onOpenFile?: (path: string, line?: number) => void;
  resolveImageSrc?: (src: string) => string | null;
}) {
  const [nowrap, setNowrap] = useState(false);

  const buildMdSource = () => {
    const sep = alignments.map((a) => (a === 'center' ? ':---:' : a === 'right' ? '---:' : '---'));
    return [
      `| ${headers.join(' | ')} |`,
      `| ${sep.join(' | ')} |`,
      ...rows.map((r) => `| ${headers.map((_, i) => r[i] ?? '').join(' | ')} |`),
    ].join('\n');
  };

  const buildCsvSource = () => {
    return [
      headers.map(escapeCsvCell).join(','),
      ...rows.map((r) => headers.map((_, i) => escapeCsvCell(r[i] ?? '')).join(',')),
    ].join('\n');
  };

  const handleDownloadCsv = () => {
    const blob = new Blob([buildCsvSource()], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'table.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="md-table-container">
      <div className="md-table-toolbar">
        <CopyButton text={buildMdSource} label="MD" />
        <CopyButton text={buildCsvSource} label="CSV" />
        <button
          type="button"
          className="btn btn-ghost md-copy-btn"
          onClick={handleDownloadCsv}
          aria-label="Download CSV"
        >
          <Download size={12} />
          <span>Export</span>
        </button>
        <button
          type="button"
          className={`btn btn-ghost md-copy-btn${nowrap ? ' is-active' : ''}`}
          onClick={() => setNowrap((n) => !n)}
          aria-pressed={!nowrap}
        >
          <WrapText size={12} />
          <span>{nowrap ? 'Wrap' : 'No wrap'}</span>
        </button>
      </div>
      <div className="md-table-scroll">
        <table className={`md-table${nowrap ? ' is-nowrap' : ''}`}>
          <thead>
            <tr>
              {headers.map((h, idx) => (
                <th key={idx} style={{ textAlign: alignments[idx] ?? 'left' }}>
                  {renderInline(h, `th-${idx}`, onOpenFile, resolveImageSrc)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, rIdx) => (
              <tr key={rIdx}>
                {headers.map((_, cIdx) => (
                  <td key={cIdx} style={{ textAlign: alignments[cIdx] ?? 'left' }}>
                    {renderInline(row[cIdx] ?? '', `td-${rIdx}-${cIdx}`, onOpenFile, resolveImageSrc)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
});

// ============================================================
// Block Parser (with nested lists, task checkboxes & start numbers)
// ============================================================

type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

interface ListItemNode {
  lines: string[];
  checked?: boolean;
  children: Block[];
}

type Block =
  | { type: 'code'; language: string; code: string; closed?: boolean }
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'hr' }
  | { type: 'spacer' }
  | { type: 'htmlImage'; attrs: string }
  | { type: 'container'; align?: 'center' | 'left' | 'right'; children: Block[] }
  | { type: 'alert'; kind: AlertKind; lines: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'table'; headers: string[]; alignments: ColAlign[]; rows: string[][] }
  | { type: 'details'; summary: string; body: string }
  | { type: 'list'; ordered: boolean; start: number; items: ListItemNode[] }
  | { type: 'paragraph'; lines: string[] };

const HTML_BLOCK_OPEN_DIV_RE = /^\s*<(div|p)(?:\s+([^>]*))?>\s*$/i;
const HTML_BLOCK_IMG_RE = /^\s*<img\s+([^>]*?)\/?>\s*$/i;
const HTML_BLOCK_BR_RE = /^\s*<br\s*\/?>\s*$/i;
const HTML_BLOCK_HR_RE = /^\s*<hr\s*\/?>\s*$/i;
const BADGE_ONLY_LINE_RE =
  /^(?:\s*(?:!\[[^\]\n]*\]\((?:[^)\s]|\([^)\s]*\))+\)|\[!\[[^\]\n]*\]\((?:[^)\s]|\([^)\s]*\))+\)\]\((?:[^)\s]|\([^)\s]*\))+\)|<img\s+[^>\n]*\/?>|<a\s+[^>\n]*><img\s+[^>\n]*\/?><\/a>)\s*)+$/i;

const ALERT_HEADER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i;
const UL_ITEM_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_ITEM_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TASK_PREFIX_RE = /^\[([ xX])\]\s+(.*)$/;

function measureIndent(ws: string): number {
  let n = 0;
  for (let i = 0; i < ws.length; i += 1) {
    n += ws[i] === '\t' ? 2 : 1;
  }
  return n;
}

function stripIndent(line: string, count: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < count) {
    if (line[idx] === '\t') {
      removed += 2;
      idx += 1;
    } else if (line[idx] === ' ') {
      removed += 1;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function matchListItem(line: string): { indent: number; ordered: boolean; num: number; rest: string } | null {
  const ul = UL_ITEM_RE.exec(line);
  if (ul) {
    return { indent: measureIndent(ul[1]), ordered: false, num: 0, rest: ul[3] };
  }
  const ol = OL_ITEM_RE.exec(line);
  if (ol) {
    return { indent: measureIndent(ol[1]), ordered: true, num: Number(ol[2]), rest: ol[3] };
  }
  return null;
}

function parseListBlock(lines: string[], startIndex: number): { block: Block; nextIndex: number } {
  const first = matchListItem(lines[startIndex])!;
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const start = ordered ? first.num : 1;
  const items: ListItemNode[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const m = matchListItem(lines[i]);
    if (!m || m.ordered !== ordered || m.indent !== baseIndent) {
      break;
    }

    let firstText = m.rest;
    let checked: boolean | undefined;
    if (!ordered) {
      const task = TASK_PREFIX_RE.exec(firstText);
      if (task) {
        checked = task[1].toLowerCase() === 'x';
        firstText = task[2];
      }
    }

    const itemLines: string[] = [firstText];
    const childRawLines: string[] = [];
    i += 1;

    // Collect indented child blocks or continuation lines belonging to this list item
    let inChildFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    while (i < lines.length) {
      const cur = lines[i];

      if (inChildFence) {
        childRawLines.push(cur);
        const tr = cur.trim();
        if (tr.startsWith(fenceChar.repeat(fenceLen)) && /^[`~]+$/.test(tr)) {
          inChildFence = false;
        }
        i += 1;
        continue;
      }

      if (cur.trim() === '') {
        // Peek ahead to see if blank line separates child content or sibling item
        let peek = i + 1;
        while (peek < lines.length && lines[peek].trim() === '') peek += 1;
        if (peek >= lines.length) break;
        const nextLine = lines[peek];
        const nextIndent = measureIndent(/^(\s*)/.exec(nextLine)?.[1] ?? '');
        const nextList = matchListItem(nextLine);
        if (nextIndent >= baseIndent + 2) {
          childRawLines.push('');
          i += 1;
          continue;
        }
        if (nextList && nextList.ordered === ordered && nextList.indent === baseIndent) {
          i = peek;
          break;
        }
        break;
      }

      const curIndent = measureIndent(/^(\s*)/.exec(cur)?.[1] ?? '');
      const curList = matchListItem(cur);

      // Sibling item at the same level ends this item
      if (curList && curList.ordered === ordered && curList.indent === baseIndent) {
        break;
      }
      // Outdented line ends the whole list
      if (curIndent < baseIndent) {
        break;
      }
      // Same-indent non-matching block (e.g. heading, hr, unindented different list) ends the list
      if (curIndent <= baseIndent + 1) {
        // Check if it's a plain wrapped continuation line (no block syntax)
        if (
          childRawLines.length === 0 &&
          !curList &&
          !/^(`{3,}|~{3,})/.test(cur.trimStart()) &&
          !/^#{1,6}\s+/.test(cur) &&
          !/^\s*>\s?/.test(cur) &&
          !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(cur) &&
          !(cur.includes('|') && i + 1 < lines.length && parseSeparatorRow(lines[i + 1]) !== null)
        ) {
          itemLines.push(cur.trim());
          i += 1;
          continue;
        }
        break;
      }

      // Indented by >= baseIndent + 2: child block content (nested list, code fence, quote, paragraph)
      const stripped = stripIndent(cur, baseIndent + 2);
      const fm = /^(`{3,}|~{3,})([^\n]*)$/.exec(stripped.trimStart());
      if (fm) {
        inChildFence = true;
        fenceChar = fm[1][0];
        fenceLen = fm[1].length;
      }
      childRawLines.push(cur);
      i += 1;
    }

    let children: Block[] = [];
    if (childRawLines.length > 0) {
      // Dedent by minimum non-empty indentation
      let minInd = Infinity;
      for (const cl of childRawLines) {
        if (cl.trim() === '') continue;
        const ind = measureIndent(/^(\s*)/.exec(cl)?.[1] ?? '');
        if (ind < minInd) minInd = ind;
      }
      const dedent = Number.isFinite(minInd) ? minInd : baseIndent + 2;
      const dedented = childRawLines.map((cl) => (cl.trim() === '' ? '' : stripIndent(cl, dedent))).join('\n');
      children = parseBlocksUncached(dedented);
    }

    items.push({ lines: itemLines, checked, children });
  }

  return {
    block: { type: 'list', ordered, start, items },
    nextIndex: i,
  };
}

const PARSE_BLOCKS_CACHE_MAX = 100;
const PARSE_BLOCKS_CACHE_MAX_CHARS = 400_000;
const PARSE_BLOCKS_CACHE_MAX_ENTRY_CHARS = 32_000;
const parseBlocksCache = new Map<string, { blocks: Block[]; chars: number }>();
let parseBlocksCacheChars = 0;

function parseBlocksUncached(content: string): Block[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(line.trimStart());
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const markerChar = marker[0];
      const markerLen = marker.length;
      const language = fenceMatch[2].trim() || 'text';
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith(markerChar.repeat(markerLen)) && /^[`~]+$/.test(trimmed)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'code', language, code: codeLines.join('\n'), closed });
      continue;
    }

    // HTML comment <!-- ... -->
    if (/^\s*<!--/.test(line)) {
      let j = i;
      while (j < lines.length && !lines[j].includes('-->')) j += 1;
      i = Math.min(lines.length, j + 1);
      continue;
    }

    // Standalone HTML <br /> or <hr /> or <img ... />
    if (HTML_BLOCK_BR_RE.test(line)) {
      blocks.push({ type: 'spacer' });
      i += 1;
      continue;
    }
    if (HTML_BLOCK_HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }
    const htmlImgMatch = HTML_BLOCK_IMG_RE.exec(line);
    if (htmlImgMatch) {
      blocks.push({ type: 'htmlImage', attrs: htmlImgMatch[1] });
      i += 1;
      continue;
    }

    // HTML container <div align="center">...</div> or <p align="center">...</p>
    const divOpen = HTML_BLOCK_OPEN_DIV_RE.exec(line);
    if (divOpen) {
      const tagName = divOpen[1].toLowerCase();
      const attrs = parseHtmlAttrs(divOpen[2] ?? '');
      const rawAlign = attrs.align?.toLowerCase();
      const align =
        rawAlign === 'center' || rawAlign === 'left' || rawAlign === 'right' ? rawAlign : undefined;
      const openRe = new RegExp(`^\\s*<${tagName}(?:\\s+[^>]*)?>\\s*$`, 'i');
      const closeRe = new RegExp(`^\\s*<\\/${tagName}>\\s*$`, 'i');
      let depth = 1;
      let j = i + 1;
      const innerLines: string[] = [];
      let closed = false;
      while (j < lines.length) {
        if (openRe.test(lines[j])) {
          depth += 1;
          innerLines.push(lines[j]);
        } else if (closeRe.test(lines[j])) {
          depth -= 1;
          if (depth === 0) {
            closed = true;
            j += 1;
            break;
          }
          innerLines.push(lines[j]);
        } else {
          innerLines.push(lines[j]);
        }
        j += 1;
      }
      if (closed) {
        blocks.push({
          type: 'container',
          align,
          children: parseBlocksUncached(innerLines.join('\n')),
        });
        i = j;
        continue;
      }
    }

    // Stray closing </div> or </p>
    if (/^\s*<\/(?:div|p)>\s*$/i.test(line)) {
      i += 1;
      continue;
    }

    // HTML <details><summary>...</summary>...</details>
    const detailsOpen = /^\s*<details(?:\s+open)?>\s*$/i.exec(line);
    if (detailsOpen) {
      let summary = 'Details';
      const bodyLines: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < lines.length) {
        const cur = lines[j];
        if (/^\s*<\/details>\s*$/i.test(cur)) {
          closed = true;
          j += 1;
          break;
        }
        const sumMatch = /^\s*<summary>(.*?)<\/summary>\s*$/i.exec(cur);
        if (sumMatch) {
          summary = sumMatch[1].trim() || 'Details';
        } else {
          bodyLines.push(cur);
        }
        j += 1;
      }
      if (closed) {
        blocks.push({ type: 'details', summary, body: bodyLines.join('\n').trim() });
        i = j;
        continue;
      }
    }

    // GFM Table (header line + separator line)
    if (line.includes('|') && i + 1 < lines.length) {
      const aligns = parseSeparatorRow(lines[i + 1]);
      if (aligns) {
        const headers = splitTableRow(line);
        if (headers.length === aligns.length) {
          const rows: string[][] = [];
          let j = i + 2;
          while (j < lines.length && lines[j].trim() !== '' && lines[j].includes('|')) {
            rows.push(splitTableRow(lines[j]));
            j += 1;
          }
          blocks.push({ type: 'table', headers, alignments: aligns, rows });
          i = j;
          continue;
        }
      }
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Heading (# to ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: 'heading', level, text: headingMatch[2] });
      i += 1;
      continue;
    }

    // Blockquote / GitHub Alert
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const alertMatch = quoteLines.length > 0 ? ALERT_HEADER_RE.exec(quoteLines[0].trim()) : null;
      if (alertMatch) {
        const kind = alertMatch[1].toLowerCase() as AlertKind;
        const restFirst = alertMatch[2]?.trim();
        const bodyLines = restFirst ? [restFirst, ...quoteLines.slice(1)] : quoteLines.slice(1);
        blocks.push({ type: 'alert', kind, lines: bodyLines });
      } else {
        blocks.push({ type: 'blockquote', lines: quoteLines });
      }
      continue;
    }

    // Ordered or Unordered list (with nested children & preserved start number)
    if (matchListItem(line)) {
      const { block, nextIndex } = parseListBlock(lines, i);
      blocks.push(block);
      i = nextIndex;
      continue;
    }

    // Paragraph
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(`{3,}|~{3,})/.test(lines[i].trimStart()) &&
      !/^\s*<!--/.test(lines[i]) &&
      !HTML_BLOCK_BR_RE.test(lines[i]) &&
      !HTML_BLOCK_HR_RE.test(lines[i]) &&
      !HTML_BLOCK_IMG_RE.test(lines[i]) &&
      !HTML_BLOCK_OPEN_DIV_RE.test(lines[i]) &&
      !/^\s*<\/(?:div|p)>\s*$/i.test(lines[i]) &&
      !/^\s*<details(?:\s+open)?>\s*$/i.test(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && parseSeparatorRow(lines[i + 1]) !== null) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !matchListItem(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    if (paraLines.length === 0) {
      paraLines.push(line);
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });
  }

  return blocks;
}

function parseBlocks(content: string, cacheable = true): Block[] {
  const shouldCache = cacheable && content.length <= PARSE_BLOCKS_CACHE_MAX_ENTRY_CHARS;
  if (shouldCache) {
    const cached = parseBlocksCache.get(content);
    if (cached !== undefined) {
      parseBlocksCache.delete(content);
      parseBlocksCache.set(content, cached);
      return cached.blocks;
    }
  }

  const blocks = parseBlocksUncached(content);

  if (shouldCache) {
    const chars = content.length;
    while (
      parseBlocksCache.size >= PARSE_BLOCKS_CACHE_MAX ||
      (parseBlocksCache.size > 0 && parseBlocksCacheChars + chars > PARSE_BLOCKS_CACHE_MAX_CHARS)
    ) {
      const oldestKey = parseBlocksCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = parseBlocksCache.get(oldestKey);
      parseBlocksCache.delete(oldestKey);
      if (oldest) parseBlocksCacheChars -= oldest.chars;
    }
    parseBlocksCache.set(content, { blocks, chars });
    parseBlocksCacheChars += chars;
  }

  return blocks;
}

const ALERT_META: Record<AlertKind, { label: string; Icon: React.ComponentType<{ size?: number }> }> = {
  note: { label: 'Note', Icon: Info },
  tip: { label: 'Tip', Icon: Lightbulb },
  important: { label: 'Important', Icon: ShieldAlert },
  warning: { label: 'Warning', Icon: AlertTriangle },
  caution: { label: 'Caution', Icon: AlertOctagon },
};

const AlertBlock = React.memo(function AlertBlock({
  kind,
  lines,
  onOpenFile,
  resolveImageSrc,
}: {
  kind: AlertKind;
  lines: string[];
  onOpenFile?: (path: string, line?: number) => void;
  resolveImageSrc?: (src: string) => string | null;
}) {
  const { label, Icon } = ALERT_META[kind];

  return (
    <div className={`md-alert md-alert-${kind}`}>
      <div className="md-alert-head">
        <Icon size={15} />
        <span>{label}</span>
      </div>
      {lines.map((line, idx) =>
        line.trim() === '' ? null : (
          <p key={idx} className="md-p">
            {renderInline(line, `al-${idx}`, onOpenFile, resolveImageSrc)}
          </p>
        ),
      )}
    </div>
  );
});

const MarkdownDetailsBlock = React.memo(function MarkdownDetailsBlock({
  blockKey,
  summary,
  body,
  interactive,
  onSubmitUiAnswer,
  onRunCommand,
  onOpenFile,
  resolveImageSrc,
  persistenceSessionId,
  persistencePrefix,
}: {
  blockKey: string;
  summary: string;
  body: string;
  interactive: boolean;
  onSubmitUiAnswer?: (summary: string, data: Record<string, unknown>) => void;
  onRunCommand?: (cmd: string) => void;
  onOpenFile?: (path: string, line?: number) => void;
  resolveImageSrc?: (src: string) => string | null;
  persistenceSessionId?: string;
  persistencePrefix?: string;
}) {
  const itemKey = persistencePrefix
    ? `${persistencePrefix}:md-details:${blockKey}`
    : `md-details:${blockKey}`;
  const [open, setOpen] = useTimelineExpanded(persistenceSessionId, itemKey);
  const innerPrefix = persistencePrefix ? `${persistencePrefix}:${blockKey}` : blockKey;

  const inner = (
    <>
      <summary>
        <ChevronRight size={14} className="md-details-chev" aria-hidden="true" />
        <span>{renderInline(summary, `${blockKey}-sum`, onOpenFile, resolveImageSrc)}</span>
      </summary>
      <div className="md-details-body">
        <MarkdownView
          content={body}
          compact
          interactive={interactive}
          onSubmitUiAnswer={onSubmitUiAnswer}
          onRunCommand={onRunCommand}
          onOpenFile={onOpenFile}
          resolveImageSrc={resolveImageSrc}
          persistenceSessionId={persistenceSessionId}
          persistencePrefix={innerPrefix}
        />
      </div>
    </>
  );

  if (!persistenceSessionId) {
    return <details className="md-details">{inner}</details>;
  }
  return (
    <details
      className="md-details"
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      {inner}
    </details>
  );
});

// ============================================================
// Recursive Block Renderer
// ============================================================

function renderBlockList(
  blocks: Block[],
  keyPrefix: string,
  opts: {
    compact: boolean;
    interactive: boolean;
    streaming: boolean;
    onSubmitUiAnswer?: (summary: string, data: Record<string, unknown>) => void;
    onRunCommand?: (cmd: string) => void;
    onOpenFile?: (path: string, line?: number) => void;
    resolveImageSrc?: (src: string) => string | null;
    persistenceSessionId?: string;
    persistencePrefix?: string;
  },
): React.ReactNode[] {
  const {
    compact,
    interactive,
    streaming,
    onSubmitUiAnswer,
    onRunCommand,
    onOpenFile,
    resolveImageSrc,
    persistenceSessionId,
    persistencePrefix,
  } = opts;

  return blocks.map((block, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (block.type) {
      case 'code': {
        const lang = block.language.trim().toLowerCase();
        if (!compact && lang === 'openui-lang') {
          return (
            <UiBlock
              key={key}
              source={block.code}
              interactive={interactive}
              streaming={streaming && !block.closed}
              onSubmitAnswer={onSubmitUiAnswer}
              onOpenFile={onOpenFile}
              persistenceSessionId={persistenceSessionId}
              persistencePrefix={persistencePrefix ? `${persistencePrefix}:ui:${key}` : `ui:${key}`}
            />
          );
        }
        if (lang === 'diff' || lang === 'patch') {
          return <DiffBlock key={key} code={block.code} />;
        }
        if (lang === 'svg') {
          return <SvgBlock key={key} code={block.code} />;
        }
        if (lang === 'mermaid') {
          return <MermaidBlock key={key} code={block.code} />;
        }
        return (
          <CodeBlock
            key={key}
            language={block.language}
            code={block.code}
            streaming={streaming && !block.closed}
            onRunCommand={onRunCommand}
          />
        );
      }

      case 'heading': {
        const id = slugifyHeading(block.text) || undefined;
        const children = renderInline(block.text, key, onOpenFile, resolveImageSrc);
        if (block.level === 1) return <h1 key={key} id={id} className="md-h1">{children}</h1>;
        if (block.level === 2) return <h2 key={key} id={id} className="md-h2">{children}</h2>;
        if (block.level === 3) return <h3 key={key} id={id} className="md-h3">{children}</h3>;
        if (block.level === 4) return <h4 key={key} id={id} className="md-h4">{children}</h4>;
        if (block.level === 5) return <h5 key={key} id={id} className="md-h5">{children}</h5>;
        return <h6 key={key} id={id} className="md-h6">{children}</h6>;
      }

      case 'hr':
        return <hr key={key} className="md-hr" />;

      case 'spacer':
        return <div key={key} className="md-spacer" aria-hidden="true" />;

      case 'htmlImage':
        return (
          <div key={key} className="md-html-img-wrap">
            {renderSafeHtmlImage(key, block.attrs, resolveImageSrc, onOpenFile, true)}
          </div>
        );

      case 'container':
        return (
          <div key={key} className={`md-align${block.align ? ` md-align-${block.align}` : ''}`}>
            {renderBlockList(block.children, `${key}-c`, opts)}
          </div>
        );

      case 'alert':
        return (
          <AlertBlock
            key={key}
            kind={block.kind}
            lines={block.lines}
            onOpenFile={onOpenFile}
            resolveImageSrc={resolveImageSrc}
          />
        );

      case 'blockquote':
        return (
          <blockquote key={key} className="md-blockquote">
            {block.lines.map((line, lIdx) => (
              <p key={`${key}-q-${lIdx}`}>
                {renderInline(line, `${key}-q-${lIdx}`, onOpenFile, resolveImageSrc)}
              </p>
            ))}
          </blockquote>
        );

      case 'table':
        return (
          <TableBlock
            key={key}
            headers={block.headers}
            alignments={block.alignments}
            rows={block.rows}
            onOpenFile={onOpenFile}
            resolveImageSrc={resolveImageSrc}
          />
        );

      case 'details':
        return (
          <MarkdownDetailsBlock
            key={key}
            blockKey={key}
            summary={block.summary}
            body={block.body}
            interactive={interactive}
            onSubmitUiAnswer={onSubmitUiAnswer}
            onRunCommand={onRunCommand}
            onOpenFile={onOpenFile}
            resolveImageSrc={resolveImageSrc}
            persistenceSessionId={persistenceSessionId}
            persistencePrefix={persistencePrefix}
          />
        );

      case 'list': {
        const hasTasks = !block.ordered && block.items.some((it) => it.checked !== undefined);
        const listContent = block.items.map((item, itemIdx) => {
          const itemKey = `${key}-li-${itemIdx}`;
          const isTask = item.checked !== undefined;
          return (
            <li
              key={itemKey}
              className={isTask ? `md-task-item${item.checked ? ' is-checked' : ''}` : undefined}
            >
              {isTask ? (
                <div className="md-task-row">
                  <span
                    className={`md-task-box${item.checked ? ' is-checked' : ''}`}
                    aria-hidden="true"
                  >
                    {item.checked && <Check size={11} strokeWidth={2.75} />}
                  </span>
                  <span className="md-task-text">
                    {item.lines.map((ln, lnIdx) => (
                      <React.Fragment key={`${itemKey}-l-${lnIdx}`}>
                        {lnIdx > 0 && ' '}
                        {renderInline(ln, `${itemKey}-l-${lnIdx}`, onOpenFile, resolveImageSrc)}
                      </React.Fragment>
                    ))}
                  </span>
                </div>
              ) : (
                <span className="md-li-text">
                  {item.lines.map((ln, lnIdx) => (
                    <React.Fragment key={`${itemKey}-l-${lnIdx}`}>
                      {lnIdx > 0 && ' '}
                      {renderInline(ln, `${itemKey}-l-${lnIdx}`, onOpenFile, resolveImageSrc)}
                    </React.Fragment>
                  ))}
                </span>
              )}
              {item.children.length > 0 && (
                <div className="md-li-children">
                  {renderBlockList(item.children, `${itemKey}-ch`, opts)}
                </div>
              )}
            </li>
          );
        });

        if (block.ordered) {
          return (
            <ol
              key={key}
              start={block.start !== 1 ? block.start : undefined}
              className="md-list md-ol"
            >
              {listContent}
            </ol>
          );
        }
        return (
          <ul key={key} className={`md-list md-ul${hasTasks ? ' md-task-list' : ''}`}>
            {listContent}
          </ul>
        );
      }

      case 'paragraph': {
        const isBadgeRow =
          block.lines.length > 0 && block.lines.every((ln) => BADGE_ONLY_LINE_RE.test(ln));
        if (isBadgeRow) {
          return (
            <div key={key} className="md-badge-row">
              {block.lines.map((line, lIdx) => (
                <React.Fragment key={`${key}-b-${lIdx}`}>
                  {renderInline(line, `${key}-b-${lIdx}`, onOpenFile, resolveImageSrc)}
                </React.Fragment>
              ))}
            </div>
          );
        }
        return (
          <p key={key} className="md-p">
            {block.lines.map((line, lIdx) => (
              <React.Fragment key={`${key}-p-${lIdx}`}>
                {lIdx > 0 && <br />}
                {renderInline(line, `${key}-p-${lIdx}`, onOpenFile, resolveImageSrc)}
              </React.Fragment>
            ))}
          </p>
        );
      }
    }
  });
}

// ============================================================
// Exported MarkdownView
// ============================================================

export const MarkdownView = React.memo(function MarkdownView({
  content,
  compact = false,
  interactive = true,
  streaming = false,
  onSubmitUiAnswer,
  onRunCommand,
  onOpenFile,
  resolveImageSrc,
  persistenceSessionId,
  persistencePrefix,
}: MarkdownViewProps) {
  useInsertionEffect(injectKitStyles, []);

  const normalized = useMemo(
    () => (content ? (compact ? content : fenceUiBlocks(content)) : ''),
    [content, compact],
  );

  const blocks = useMemo(
    () => (normalized ? parseBlocks(normalized, !streaming) : []),
    [normalized, streaming],
  );

  if (!content) return null;

  return (
    <div className={`md-root${compact ? ' is-compact' : ''}`}>
      {renderBlockList(blocks, 'b', {
        compact,
        interactive,
        streaming,
        onSubmitUiAnswer,
        onRunCommand,
        onOpenFile,
        resolveImageSrc,
        persistenceSessionId,
        persistencePrefix,
      })}
    </div>
  );
});
