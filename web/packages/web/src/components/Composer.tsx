import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  Check,
  ChevronDown,
  Clock,
  Compass,
  FileCheck2,
  FileText,
  HelpCircle,
  MoreHorizontal,
  Paperclip,
  Quote,
  RefreshCw,
  Search,
  Send,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Slash,
  Sparkles,
  Square,
  Star,
  X,
  Zap,
} from 'lucide-react';
import {
  ANTIGRAVITY_SLASH_COMMANDS,
  isClaudeModelId,
  findModelDescriptor,
  type ChatWidth,
  type ElicitationAnswerPayload,
  type ElicitationRequest,
  type ExecutionMode,
  type ImageAttachment,
  type ModelDescriptor,
  type PendingSecretRequest,
  type PermissionRequest,
  type QuoteContext,
  type ReasoningEffort,
  type RuntimeStatus,
  type SecretAnswerPayload,
  type Session,
  type SkillDescriptor,
  type SshHost,
} from '@graviton/shared';
import type { SettingsTab } from './SettingsModal';
import { formatTokens } from '../lib/format';
import { FileTypeIcon } from '../lib/file-icons';
import { draftKeyForSession, getComposerDraft, setComposerDraft } from '../lib/composer-drafts';
import { formatByteSize, prepareImageAttachment } from '../lib/image-attachment';
import { ElicitationCard } from './ElicitationCard';
import { SecretRequestCard } from './SecretRequestCard';
import { ModelIcon } from './ModelIcon';

export interface ExternalDraftPayload {
  text: string;
  /** `prefix` puts a command in front of whatever is already written. */
  mode: 'replace' | 'append' | 'prefix';
  nonce: number;
  targetDraftKey?: string;
  onlyIfEmpty?: boolean;
}

export interface ComposerProps {
  session: Session | null;
  runtime?: RuntimeStatus | null;
  externalDraft?: ExternalDraftPayload | null;
  onConsumeExternalDraft?: () => void;
  onNotify?: (text: string, kind?: 'info' | 'success' | 'warning' | 'error') => void;
  attachments: string[];
  onAddAttachment: (path: string) => void;
  onRemoveAttachment: (path: string) => void;
  images: ImageAttachment[];
  onAddImage: (img: ImageAttachment) => void;
  onRemoveImage: (id: string) => void;
  quotes: QuoteContext[];
  onAddQuote: (quote: QuoteContext) => void;
  onRemoveQuote: (id: string) => void;
  models: ModelDescriptor[];
  skills: SkillDescriptor[];
  sshHosts?: SshHost[];
  onRefreshModels?: () => Promise<void> | void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  onSearchFiles: (q: string) => Promise<string[]>;
  onSend: (behavior: 'send' | 'queue' | 'steer', text: string) => void;
  onRemoveQueuedPrompt: (queueId: string) => void;
  onSendQueuedNow: (
    queueId: string,
    prompt: string,
    attachments?: string[],
    images?: ImageAttachment[],
    quotes?: QuoteContext[],
  ) => void;
  onCancel: () => void;
  onResolvePermission: (permissionId: string, optionId: string) => void;
  onResolveElicitation?: (
    elicitationId: string,
    payload: ElicitationAnswerPayload,
  ) => Promise<void> | void;
  pendingSecrets?: PendingSecretRequest[];
  onAnswerSecret?: (requestId: string, payload: SecretAnswerPayload) => Promise<void>;
  onForgetSavedSecret?: (requestId: string, env: string) => Promise<void>;
  chatWidth?: ChatWidth;
  onChatWidthChange?: (width: ChatWidth) => void;
  onUpdateSessionConfig: (patch: {
    model?: string;
    effort?: ReasoningEffort;
    mode?: ExecutionMode;
  }) => void;
}

const MODE_OPTIONS: Array<{
  value: ExecutionMode;
  label: string;
  description: string;
  badge?: string;
  danger?: boolean;
}> = [
  {
    value: 'auto',
    label: 'Auto',
    description: 'Approve workspace edits and safe commands automatically',
  },
  {
    value: 'default',
    label: 'Ask',
    description: 'Ask before edits and terminal commands',
  },
  {
    value: 'accept-edits',
    label: 'Accept edits',
    description: 'Approve workspace file edits; ask before commands',
  },
  {
    value: 'plan',
    label: 'Plan',
    description: 'Research and outline a plan before making changes',
  },
  {
    value: 'turbo',
    label: 'Turbo',
    description: 'Run all commands and file access without prompting',
    badge: 'Unrestricted',
    danger: true,
  },
];

function ModeIcon({ mode, size = 14 }: { mode: ExecutionMode; size?: number }) {
  switch (mode) {
    case 'turbo':
      return <Zap size={size} strokeWidth={2} />;
    case 'auto':
      return <ShieldCheck size={size} strokeWidth={1.75} />;
    case 'accept-edits':
      return <FileCheck2 size={size} strokeWidth={1.75} />;
    case 'plan':
      return <Compass size={size} strokeWidth={1.75} />;
    default:
      return <Shield size={size} strokeWidth={1.75} />;
  }
}

const MAX_TEXT_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MiB
const TEXT_ATTACHMENT_EXTS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'log', 'csv', 'tsv',
  'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env',
  'xml', 'html', 'htm', 'css', 'scss', 'less',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs', 'php',
  'sh', 'bash', 'zsh', 'sql', 'graphql', 'diff', 'patch',
]);
const TEXT_ATTACHMENT_MIMES = new Set([
  'application/json',
  'application/xml',
  'application/yaml',
  'application/x-yaml',
  'application/javascript',
  'application/x-javascript',
  'application/typescript',
  'application/sql',
]);

function isMarkdownFilename(name: string): boolean {
  return /\.(?:md|markdown|mdx)$/i.test(name);
}

function isTextOrMarkdownFile(file: File): boolean {
  if (file.type.startsWith('text/') || TEXT_ATTACHMENT_MIMES.has(file.type)) return true;
  const dot = file.name.lastIndexOf('.');
  if (dot > 0) {
    const ext = file.name.slice(dot + 1).toLowerCase();
    if (TEXT_ATTACHMENT_EXTS.has(ext)) return true;
  }
  return false;
}

async function readFileAsQuoteAttachment(file: File): Promise<QuoteContext | null> {
  if (!isTextOrMarkdownFile(file)) return null;
  if (file.size > MAX_TEXT_ATTACHMENT_BYTES) return null;
  try {
    const text = await file.text();
    if (text.slice(0, 4096).includes('\u0000')) return null;
    const name = file.name || 'attachment.txt';
    return {
      id: `file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      source: name,
      text,
      kind: 'file',
      mimeType: file.type || (isMarkdownFilename(name) ? 'text/markdown' : 'text/plain'),
    };
  } catch {
    return null;
  }
}

export const Composer = memo(function Composer({
  session,
  runtime,
  externalDraft,
  onConsumeExternalDraft,
  onNotify,
  attachments,
  onAddAttachment,
  onRemoveAttachment,
  images,
  onAddImage,
  onRemoveImage,
  quotes,
  onAddQuote,
  onRemoveQuote,
  models,
  skills,
  sshHosts = [],
  onRefreshModels,
  onOpenSettings,
  onSearchFiles,
  onSend,
  onRemoveQueuedPrompt,
  onSendQueuedNow,
  onCancel,
  onResolvePermission,
  onResolveElicitation,
  pendingSecrets = [],
  onAnswerSecret,
  onForgetSavedSecret,
  chatWidth,
  onChatWidthChange,
  onUpdateSessionConfig,
}: ComposerProps) {
  const draftKey = draftKeyForSession(session?.id);
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const imagesRef = useRef(images);
  imagesRef.current = images;
  const [draft, setDraft] = useState(() => getComposerDraft(draftKey));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastExternalNonceRef = useRef<number | null>(null);

  const updateDraft = (nextOrUpdater: string | ((prev: string) => string)) => {
    const next =
      typeof nextOrUpdater === 'function' ? nextOrUpdater(draftRef.current) : nextOrUpdater;
    draftRef.current = next;
    setComposerDraft(draftKeyRef.current, next);
    setDraft(next);
  };
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [mentionQuery, setMentionQuery] = useState<string | null>(null);
  const [mentionMatches, setMentionMatches] = useState<string[]>([]);
  const shellRef = useRef<HTMLDivElement>(null);
  const [modePickerOpen, setModePickerOpen] = useState(false);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [effortPickerOpen, setEffortPickerOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [modelSearch, setModelSearch] = useState('');
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [followUpMode, setFollowUpMode] = useState<'queue' | 'steer'>('queue');
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [promptHistory, setPromptHistory] = useState<string[]>(() => {
    try {
      const saved = window.localStorage.getItem('gc-prompt-history');
      return saved ? (JSON.parse(saved) as string[]) : [];
    } catch {
      return [];
    }
  });
  const [favorites, setFavorites] = useState<string[]>(() => {
    try {
      const saved = window.localStorage.getItem('gc-fav-models');
      return saved
        ? (JSON.parse(saved) as string[])
        : ['gemini-4-neon', 'gemini-helium', 'gemini-pro-orchestrator-neon'];
    } catch {
      return ['gemini-4-neon', 'gemini-helium'];
    }
  });

  const isRunning =
    session?.status === 'running' ||
    session?.status === 'compacting' ||
    session?.status === 'waiting_permission';
  const activePermissions: PermissionRequest[] =
    session?.pendingPermissions.filter((p) => !p.resolved) ?? [];
  const activeElicitations: ElicitationRequest[] =
    (session?.pendingElicitations ?? []).filter((e) => !e.resolved);
  const queuedPrompts = session?.queuedPrompts ?? [];
  const hasPayload = Boolean(
    draft.trim() || quotes.length > 0 || images.length > 0,
  );

  const availableWireModes = runtime?.availableModes;
  const isModeSupported = (mode: ExecutionMode): boolean => {
    if (mode === 'turbo' || mode === 'default' || currentModel?.provider === 'claude') return true;
    if (!availableWireModes || availableWireModes.length === 0) return true;
    return availableWireModes.includes(mode);
  };
  const currentMode: ExecutionMode = session?.mode ?? 'auto';
  const currentModeMeta =
    MODE_OPTIONS.find((m) => m.value === currentMode) ?? MODE_OPTIONS[0];
  const isTurbo = currentMode === 'turbo';

  const currentModel = findModelDescriptor(models, session?.model) ?? models[0];
  const efforts: ReasoningEffort[] = currentModel?.efforts ?? [];
  const activeEffort: ReasoningEffort =
    session?.effort && efforts.includes(session.effort)
      ? session.effort
      : (currentModel?.defaultEffort ?? efforts[0] ?? 'medium');
  const activeEffortLabel =
    activeEffort === 'xhigh'
      ? 'Extra'
      : activeEffort.charAt(0).toUpperCase() + activeEffort.slice(1);

  // Restore persisted unsent draft whenever switching sessions
  useEffect(() => {
    setDraft(getComposerDraft(draftKey));
    setHistoryIdx(-1);
    setMentionQuery(null);
    setMentionMatches([]);
  }, [draftKey]);

  useEffect(() => {
    if (!externalDraft) return;
    if (lastExternalNonceRef.current === externalDraft.nonce) return;
    lastExternalNonceRef.current = externalDraft.nonce;
    const matchesTarget =
      !externalDraft.targetDraftKey || externalDraft.targetDraftKey === draftKeyRef.current;
    const blockedByExisting =
      Boolean(externalDraft.onlyIfEmpty) && draftRef.current.trim().length > 0;
    if (matchesTarget && !blockedByExisting) {
      updateDraft((prev) =>
        externalDraft.mode === 'replace'
          ? externalDraft.text
          : externalDraft.mode === 'prefix'
            ? prev.startsWith(externalDraft.text.trim())
              ? prev
              : `${externalDraft.text}${prev}`
            : `${prev ? `${prev}${/\s$/.test(prev) ? '' : ' '}` : ''}${externalDraft.text}`,
      );
      setHistoryIdx(-1);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      });
    }
    onConsumeExternalDraft?.();
  }, [externalDraft, onConsumeExternalDraft]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const max = Math.round(window.innerHeight * (window.innerWidth <= 860 ? 0.3 : 0.36));
    el.style.height = `${Math.min(el.scrollHeight, Math.max(96, max))}px`;
  }, [draft]);

  // Close popovers on outside click or Escape.
  useEffect(() => {
    if (!modePickerOpen && !modelPickerOpen && !effortPickerOpen && !optionsOpen) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (shellRef.current && !shellRef.current.contains(e.target as Node)) {
        setModePickerOpen(false);
        setModelPickerOpen(false);
        setEffortPickerOpen(false);
        setOptionsOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModePickerOpen(false);
        setModelPickerOpen(false);
        setEffortPickerOpen(false);
        setOptionsOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [modePickerOpen, modelPickerOpen, effortPickerOpen, optionsOpen]);

  // The options menu trigger is desktop-only (see the <=860px styles); make sure a
  // popover left open on desktop doesn't linger after the viewport shrinks.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const mq = window.matchMedia('(max-width: 860px)');
    const closeOnMobile = () => {
      if (mq.matches) setOptionsOpen(false);
    };
    closeOnMobile();
    mq.addEventListener('change', closeOnMobile);
    return () => mq.removeEventListener('change', closeOnMobile);
  }, []);

  const toggleFavorite = (id: string) => {
    const next = favorites.includes(id) ? favorites.filter((f) => f !== id) : [...favorites, id];
    setFavorites(next);
    try {
      window.localStorage.setItem('gc-fav-models', JSON.stringify(next));
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  };

  const recordPromptHistory = (text: string) => {
    const clean = text.trim().slice(0, 4_000);
    if (!clean) return;
    const next = [clean, ...promptHistory.filter((p) => p !== clean)].slice(0, 60);
    setPromptHistory(next);
    try {
      window.localStorage.setItem('gc-prompt-history', JSON.stringify(next));
    } catch {
      // Ignore storage quota / privacy mode errors
    }
    setHistoryIdx(-1);
  };

  const dispatchSubmit = () => {
    if (!hasPayload) return;
    const text = draft;
    recordPromptHistory(text);
    // Clear the visible textarea immediately; App stashes the draft in localStorage
    // until the server accepts the request so failed sends or mid-upload refreshes recover cleanly.
    draftRef.current = '';
    setDraft('');
    setMentionQuery(null);
    setMentionMatches([]);
    if (isRunning) {
      onSend(followUpMode, text);
    } else {
      onSend('send', text);
    }
  };

  // `/` slash commands (static + live ACP session commands) & slash-invocable skills
  const sessionCommands = session?.availableCommands;
  const onClaude = isClaudeModelId(session?.model);
  const slashMatches = useMemo(() => {
    if (!draft.startsWith('/') || draft.includes(' ')) return [];
    const q = draft.toLowerCase();
    const seen = new Set<string>();
    const combined: Array<{
      command: string;
      argsHint?: string;
      description: string;
      badge?: string;
    }> = [];

    // Claude brings its own commands, skills included, once a session has started.
    const builtIn = onClaude
      ? ANTIGRAVITY_SLASH_COMMANDS.filter((c) => c.command === '/compact')
      : ANTIGRAVITY_SLASH_COMMANDS;
    for (const c of builtIn) {
      const key = c.command.toLowerCase();
      seen.add(key);
      if (key.startsWith(q)) {
        combined.push({ command: c.command, argsHint: c.argsHint, description: c.description });
      }
    }

    if (sessionCommands && sessionCommands.length > 0) {
      for (const c of sessionCommands) {
        const key = c.command.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        if (key.startsWith(q)) {
          combined.push({
            command: c.command,
            argsHint: c.argsHint,
            description: c.description,
            badge: 'session',
          });
        }
      }
    }

    // Deduplicate skills with workspace > global > builtin precedence
    const sourceRank: Record<SkillDescriptor['source'], number> = {
      workspace: 3,
      global: 2,
      builtin: 1,
    };
    const bestSkills = new Map<string, SkillDescriptor>();
    for (const s of onClaude ? [] : skills) {
      if (s.disableSlashCommand) continue;
      const key = `/${s.name}`.toLowerCase();
      if (seen.has(key)) continue;
      const existing = bestSkills.get(key);
      if (!existing || sourceRank[s.source] > sourceRank[existing.source]) {
        bestSkills.set(key, s);
      }
    }

    const needle = q.slice(1);
    for (const s of bestSkills.values()) {
      const cmd = `/${s.name}`;
      if (
        cmd.toLowerCase().startsWith(q) ||
        (needle.length > 0 && s.name.toLowerCase().includes(needle))
      ) {
        combined.push({
          command: cmd,
          description: s.description,
          badge: s.source,
        });
      }
    }

    return combined.slice(0, 10);
  }, [draft, skills, sessionCommands, onClaude]);

  // `$` skills trigger (convenience alias that inserts `/<skill>`)
  const skillMatches = useMemo(() => {
    const m = draft.match(/(?:^|\s)\$([^\s$]*)$/);
    if (!m || onClaude) return [];
    const q = (m[1] ?? '').toLowerCase();
    return skills
      .filter(
        (s) =>
          !s.disableSlashCommand &&
          (s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q)),
      )
      .slice(0, 8);
  }, [draft, skills, onClaude]);

  // `@` VM SSH mentions (synchronous, supports `@<name>` and `@vm:<name>`)
  const vmMentionMatches = useMemo(() => {
    if (mentionQuery === null || sshHosts.length === 0) return [];
    const raw = mentionQuery.toLowerCase();
    const q = raw.startsWith('vm:') ? raw.slice(3) : raw;
    return sshHosts
      .filter(
        (h) =>
          !q ||
          h.name.toLowerCase().includes(q) ||
          h.host.toLowerCase().includes(q) ||
          h.username.toLowerCase().includes(q) ||
          (h.tags?.some((t) => t.toLowerCase().includes(q)) ?? false),
      )
      .slice(0, 6);
  }, [mentionQuery, sshHosts]);

  // `@` file mentions (debounced ~120ms so fast typing doesn't spam HTTP)
  useEffect(() => {
    const match = draft.match(/(?:^|\s)@([^\s@]*)$/);
    if (!match) {
      setMentionQuery(null);
      setMentionMatches([]);
      return;
    }
    const q = match[1] ?? '';
    setMentionQuery(q);
    if (q.toLowerCase().startsWith('vm:')) {
      setMentionMatches([]);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void onSearchFiles(q)
        .then((files) => {
          if (!cancelled) setMentionMatches(files.slice(0, 8));
        })
        .catch(() => {
          if (!cancelled) setMentionMatches([]);
        });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [draft, onSearchFiles]);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        (m.upstreamModelId?.toLowerCase().includes(q) ?? false) ||
        m.family.toLowerCase().includes(q) ||
        (m.providerName?.toLowerCase().includes(q) ?? false) ||
        (m.provider === 'openai-compatible' && 'openai custom bridge'.includes(q)) ||
        (m.capabilities?.vision && 'vision'.includes(q)) ||
        (m.capabilities?.reasoning && 'reasoning thinking'.includes(q)),
    );
  }, [models, modelSearch]);

  const { favoriteModels, otherModels, primaryOtherModels, claudeOtherModels, openAiOtherModels } = useMemo(() => {
    const favSet = new Set(favorites);
    const favs: ModelDescriptor[] = [];
    const others: ModelDescriptor[] = [];
    const primary: ModelDescriptor[] = [];
    const claude: ModelDescriptor[] = [];
    const openai: ModelDescriptor[] = [];
    for (const m of filteredModels) {
      if (favSet.has(m.id)) {
        favs.push(m);
      } else {
        others.push(m);
        if (m.provider === 'openai-compatible') openai.push(m);
        else if (m.provider === 'claude') claude.push(m);
        else primary.push(m);
      }
    }
    return {
      favoriteModels: favs,
      otherModels: others,
      primaryOtherModels: primary,
      claudeOtherModels: claude,
      openAiOtherModels: openai,
    };
  }, [filteredModels, favorites]);

  const { hasMultipleProviders, openAiProviderLabel } = useMemo(() => {
    let hasPrimary = false;
    let hasClaude = false;
    let hasOpenAi = false;
    let label = runtime?.openaiProvider?.name || 'OpenAI-compatible';
    for (const m of models) {
      if (m.provider === 'openai-compatible') {
        if (!hasOpenAi && m.providerName) label = m.providerName;
        hasOpenAi = true;
      } else if (m.provider === 'claude') {
        hasClaude = true;
      } else {
        hasPrimary = true;
      }
    }
    return { hasMultipleProviders: Number(hasPrimary) + Number(hasClaude) + Number(hasOpenAi) > 1, openAiProviderLabel: label };
  }, [models, runtime?.openaiProvider?.name]);

  const formatCtxTooltip = (m: ModelDescriptor): string => {
    const n = m.contextWindow.toLocaleString();
    switch (m.contextWindowSource) {
      case 'observed':
        return `${n} tokens (reported by ${m.provider === 'claude' ? 'Claude' : 'Antigravity'})`;
      case 'provider':
        return `${n} tokens (reported by provider /models)`;
      case 'custom':
        return `${n} tokens (custom setting)`;
      default:
        return `~${n} tokens (estimated)`;
    }
  };

  const renderModelRow = (m: ModelDescriptor, isFavorite: boolean, showProviderTag: boolean) => (
    <div
      key={m.id}
      className={`oc-model-row ${m.id === currentModel?.id ? 'selected' : ''}`}
    >
      <button
        type="button"
        className="oc-model-row-btn"
        onClick={() => {
          onUpdateSessionConfig({ model: m.id, effort: m.defaultEffort });
          setModelPickerOpen(false);
        }}
      >
        <span className="oc-model-row-name">
          <ModelIcon
            model={m.upstreamModelId ?? m.id}
            label={m.label}
            provider={m.providerName ?? m.provider}
            family={m.family}
            size={14}
          />
          <span className="oc-model-row-label-text">{m.label}</span>
          {showProviderTag && (m.provider === 'openai-compatible' || m.provider === 'claude') && (
            <span className="oc-model-provider-tag">
              {m.providerName || 'OpenAI'}
            </span>
          )}
          {m.id === currentModel?.id && <Check size={12} className="text-accent" />}
        </span>
        <span className="oc-model-row-ctx" title={formatCtxTooltip(m)}>
          {m.contextWindowSource === 'estimated' ? '~' : ''}
          {formatTokens(m.contextWindow)}
        </span>
      </button>
      <button
        type="button"
        className="icon-btn xs"
        title={isFavorite ? 'Remove from favorites' : 'Star model'}
        onClick={() => toggleFavorite(m.id)}
      >
        <Star size={12} className={isFavorite ? 'star-filled' : ''} />
      </button>
    </div>
  );

  const applySlash = (cmd: string) => {
    updateDraft(`${cmd} `);
    textareaRef.current?.focus();
  };

  const applySkill = (skillName: string) => {
    updateDraft((prev) =>
      prev.replace(/(?:^|\s)\$[^\s$]*$/, (m) =>
        m.startsWith(' ') ? ` /${skillName} ` : `/${skillName} `,
      ),
    );
    textareaRef.current?.focus();
  };

  const applyMention = (filePath: string) => {
    updateDraft((prev) =>
      prev.replace(/(?:^|\s)@[^\s@]*$/, (m) => (m.startsWith(' ') ? ' ' : '')).trimStart(),
    );
    onAddAttachment(filePath);
    setMentionQuery(null);
    textareaRef.current?.focus();
  };

  const applyVmMention = (hostName: string) => {
    updateDraft((prev) =>
      prev.replace(/(?:^|\s)@[^\s@]*$/, (m) =>
        m.startsWith(' ') ? ` @vm:${hostName} ` : `@vm:${hostName} `,
      ),
    );
    setMentionQuery(null);
    textareaRef.current?.focus();
  };

  const handleFilesAdded = async (files: FileList | File[]) => {
    const runningImages = [...imagesRef.current];
    for (const file of Array.from(files)) {
      if (file.type.startsWith('image/')) {
        const res = await prepareImageAttachment(file, runningImages);
        if (res.error) {
          onNotify?.(res.error, 'error');
        } else if (res.attachment) {
          runningImages.push(res.attachment);
          onAddImage(res.attachment);
          if (res.notice) {
            onNotify?.(res.notice, 'info');
          }
        }
      } else if (isTextOrMarkdownFile(file)) {
        if (file.size > MAX_TEXT_ATTACHMENT_BYTES) {
          onNotify?.(
            `"${file.name || 'file'}" is too large (${formatByteSize(file.size)}). Max text attachment size is ${formatByteSize(MAX_TEXT_ATTACHMENT_BYTES)}.`,
            'error',
          );
          continue;
        }
        const doc = await readFileAsQuoteAttachment(file);
        if (doc) onAddQuote(doc);
      }
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.files;
    if (items && items.length > 0) {
      const hasSupported = Array.from(items).some(
        (f) => f.type.startsWith('image/') || isTextOrMarkdownFile(f),
      );
      if (hasSupported) {
        e.preventDefault();
        void handleFilesAdded(items);
      }
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      const supportedModes = MODE_OPTIONS.filter((m) => isModeSupported(m.value));
      const pool = supportedModes.length > 0 ? supportedModes : MODE_OPTIONS;
      const idx = pool.findIndex((m) => m.value === currentMode);
      const next = pool[(idx + 1) % pool.length];
      if (next) onUpdateSessionConfig({ mode: next.value });
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      dispatchSubmit();
      return;
    }

    // Prompt history navigation when on single line / empty
    if (e.key === 'ArrowUp' && (!draft || historyIdx >= 0) && !draft.includes('\n')) {
      if (promptHistory.length > 0) {
        e.preventDefault();
        const nextIdx = Math.min(promptHistory.length - 1, historyIdx + 1);
        setHistoryIdx(nextIdx);
        updateDraft(promptHistory[nextIdx] ?? '');
      }
      return;
    }

    if (e.key === 'ArrowDown' && historyIdx >= 0) {
      e.preventDefault();
      const nextIdx = historyIdx - 1;
      setHistoryIdx(nextIdx);
      updateDraft(nextIdx >= 0 ? (promptHistory[nextIdx] ?? '') : '');
    }
  };

  return (
    <div className="composer-dock">
      <div className="chat-input-column">
        {/* Private Secret Ask Cards (OpenChamber-style) */}
        {pendingSecrets.length > 0 && onAnswerSecret && onForgetSavedSecret && (
          <div className="oc-permission-dock oc-secret-dock">
            {pendingSecrets.map((req) => (
              <SecretRequestCard
                key={req.id}
                request={req}
                onAnswer={onAnswerSecret}
                onForgetSaved={onForgetSavedSecret}
              />
            ))}
          </div>
        )}

        {/* Permission & elicitation requests */}
        {(activePermissions.length > 0 || (activeElicitations.length > 0 && onResolveElicitation)) && (
          <div className="oc-permission-dock" role="alert">
            {activePermissions.map((perm) => {
              const optionWarnings = perm.options.filter((o) => Boolean(o.warning));
              const heading = perm.isUserInput
                ? perm.title && perm.title !== 'Permission required'
                  ? perm.title
                  : 'Question from agent'
                : perm.command
                  ? 'Run this command?'
                  : perm.title && perm.title !== 'Permission required'
                    ? perm.title
                    : 'Permission required';
              // Skip agy's stock sentence when the heading and command already say it.
              const description =
                perm.command && /wants to run a command$/i.test(perm.description)
                  ? ''
                  : perm.description;
              return (
                <div
                  key={perm.id}
                  className={`permission-card ${perm.isUserInput ? 'user-input' : ''}`}
                >
                  <div className="permission-card-head">
                    {perm.isUserInput ? (
                      <HelpCircle size={16} className="text-accent" />
                    ) : (
                      <ShieldAlert size={16} className="text-warn" />
                    )}
                    <div className="permission-card-meta">
                      <div className="permission-card-title">
                        <span>{heading}</span>
                        {perm.isUserInput ? (
                          <span className="oc-badge">Question</span>
                        ) : (
                          !perm.command && <span className="oc-badge">{perm.toolName}</span>
                        )}
                        {perm.autoReview && (
                          <span
                            className={`oc-act-autoreview ${perm.autoReview.decision ?? 'unknown'}`}
                          >
                            {perm.autoReview.decision === 'escalated'
                              ? 'Auto-review escalated'
                              : perm.autoReview.decision === 'denied'
                                ? 'Auto-review flagged'
                                : 'Auto-reviewed'}
                          </span>
                        )}
                      </div>
                      {description && <div className="permission-card-desc">{description}</div>}
                      {perm.filePath && (
                        <div className="permission-filepath" title={perm.filePath}>
                          <FileTypeIcon path={perm.filePath} size={12.5} />
                          <code>{perm.filePath}</code>
                        </div>
                      )}
                      {perm.autoReview?.reason && (
                        <div className="permission-autoreview">
                          <strong>Auto-review:</strong> {perm.autoReview.reason}
                        </div>
                      )}
                    </div>
                  </div>
                  {perm.command && (
                    <pre className="permission-command">
                      <code>$ {perm.command}</code>
                    </pre>
                  )}
                  {perm.diffPreview && (
                    <pre className="permission-command">
                      <code>{perm.diffPreview}</code>
                    </pre>
                  )}
                  {optionWarnings.length > 0 && (
                    <div className="permission-warnings">
                      {optionWarnings.map((opt) => (
                        <div key={opt.optionId} className="permission-warning-row">
                          <AlertTriangle size={13} />
                          <span>
                            <strong>{opt.label}:</strong> {opt.warning}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="permission-actions">
                    {perm.options.map((opt) => {
                      const isReject = opt.kind === 'reject_once' || opt.kind === 'reject_always';
                      const isPrimary = opt.kind === 'allow_once';
                      return (
                        <button
                          key={opt.optionId}
                          type="button"
                          title={opt.warning}
                          className={`btn ${isPrimary ? 'btn-ink' : isReject ? 'btn-ghost is-reject' : 'btn-ghost'}`}
                          onClick={() => onResolvePermission(perm.id, opt.optionId)}
                        >
                          {opt.warning && <AlertTriangle size={12} />}
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            {onResolveElicitation &&
              activeElicitations.map((req) => (
                <ElicitationCard
                  key={req.id}
                  request={req}
                  onResolve={onResolveElicitation}
                />
              ))}
          </div>
        )}

        {/* Composer surface (supports drag & drop images) */}
        <div
          ref={shellRef}
          className={`composer-shell oc-composer-surface ${dragOver ? 'drag-over' : ''} ${isTurbo ? 'turbo-active' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            if (e.dataTransfer?.files?.length) {
              void handleFilesAdded(e.dataTransfer.files);
            }
          }}
        >
          {/* Queued Messages Strip */}
          {queuedPrompts.length > 0 && (
            <div className="oc-queue-strip">
              <div className="oc-queue-head">
                <Clock size={14} />
                <span>Queued ({queuedPrompts.length}) · sends when the current turn finishes</span>
              </div>
              {queuedPrompts.map((item) => (
                <div key={item.id} className="oc-queue-item">
                  <span className="oc-queue-text">{item.prompt}</span>
                  <div className="oc-queue-actions">
                    <button
                      type="button"
                      className="icon-btn xs"
                      title="Steer & send immediately"
                      onClick={() =>
                        onSendQueuedNow(
                          item.id,
                          item.prompt,
                          item.attachments,
                          item.images,
                          item.quotes,
                        )
                      }
                    >
                      <Send size={11} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn xs danger"
                      title="Remove from queue"
                      onClick={() => onRemoveQueuedPrompt(item.id)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Autocomplete Popovers */}
          {slashMatches.length > 0 && (
            <div className="composer-popover" role="listbox" aria-label="Antigravity slash commands">
              <div className="composer-popover-title">
                <Slash size={14} /> Commands
              </div>
              {slashMatches.map((cmd) => (
                <button
                  key={cmd.command}
                  type="button"
                  className="composer-popover-item"
                  onClick={() => applySlash(cmd.command)}
                >
                  <span className="popover-cmd">{cmd.command}</span>
                  {cmd.argsHint && <span className="popover-args">{cmd.argsHint}</span>}
                  {cmd.badge && <span className="oc-badge">{cmd.badge}</span>}
                  <span className="popover-desc">{cmd.description}</span>
                </button>
              ))}
            </div>
          )}

          {skillMatches.length > 0 && (
            <div className="composer-popover" role="listbox" aria-label="Antigravity skills">
              <div className="composer-popover-title">
                <Sparkles size={14} /> Skills
              </div>
              {skillMatches.map((sk) => (
                <button
                  key={sk.id}
                  type="button"
                  className="composer-popover-item"
                  onClick={() => applySkill(sk.name)}
                >
                  <span className="popover-cmd">/{sk.name}</span>
                  <span className="oc-badge">{sk.source}</span>
                  <span className="popover-desc">{sk.description}</span>
                </button>
              ))}
            </div>
          )}

          {mentionQuery !== null && (vmMentionMatches.length > 0 || mentionMatches.length > 0) && (
            <div className="composer-popover" role="listbox" aria-label="Mentions">
              {vmMentionMatches.length > 0 && (
                <>
                  <div className="composer-popover-title">
                    <Server size={14} /> SSH VMs
                  </div>
                  {vmMentionMatches.map((vm) => (
                    <button
                      key={`vm-${vm.id}`}
                      type="button"
                      className="composer-popover-item"
                      onClick={() => applyVmMention(vm.name)}
                    >
                      <span className="popover-cmd">@vm:{vm.name}</span>
                      <span className="oc-badge">{vm.authType === 'key_path' ? 'key' : vm.authType}</span>
                      <span className="popover-desc">
                        {vm.username}@{vm.host}
                        {vm.port !== 22 ? `:${vm.port}` : ''}
                      </span>
                    </button>
                  ))}
                </>
              )}
              {mentionMatches.length > 0 && (
                <>
                  <div className="composer-popover-title">
                    <AtSign size={14} /> Files
                  </div>
                  {mentionMatches.map((filePath) => (
                    <button
                      key={filePath}
                      type="button"
                      className="composer-popover-item"
                      onClick={() => applyMention(filePath)}
                    >
                      <span className="popover-cmd">{filePath}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          )}

          {/* Mode / Permissions Picker Popover (Antigravity-style, incl. Turbo) */}
          {modePickerOpen && (
            <div
              className="composer-popover oc-mode-popover"
              role="dialog"
              aria-label="Execution mode and permissions"
            >
              <div className="composer-popover-title oc-mode-popover-head">
                <span>Execution mode</span>
                <span className="oc-mode-kbd">Shift+Tab</span>
              </div>
              <div className="oc-mode-list" role="radiogroup" aria-label="Execution mode">
                {MODE_OPTIONS.map((opt) => {
                  const selected = opt.value === currentMode;
                  const supported = isModeSupported(opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-disabled={!supported}
                      disabled={!supported}
                      title={
                        !supported
                          ? 'Not advertised by the active Antigravity account or CLI'
                          : undefined
                      }
                      className={`oc-mode-row ${selected ? 'selected' : ''} ${opt.danger ? 'danger' : ''} ${!supported ? 'unavailable' : ''}`}
                      onClick={() => {
                        if (!supported) return;
                        onUpdateSessionConfig({ mode: opt.value });
                        setModePickerOpen(false);
                      }}
                    >
                      <span className={`oc-mode-row-icon ${opt.danger ? 'turbo' : ''}`}>
                        <ModeIcon mode={opt.value} size={15} />
                      </span>
                      <span className="oc-mode-row-body">
                        <span className="oc-mode-row-top">
                          <span className="oc-mode-row-label">{opt.label}</span>
                          {!supported ? (
                            <span className="oc-mode-badge">Unavailable</span>
                          ) : (
                            opt.badge && (
                              <span className={`oc-mode-badge ${opt.danger ? 'warn' : ''}`}>
                                {opt.badge}
                              </span>
                            )
                          )}
                        </span>
                        <span className="oc-mode-row-desc">{opt.description}</span>
                      </span>
                      <span className="oc-mode-row-check">
                        {selected && <Check size={14} className={opt.danger ? 'text-warn' : 'text-accent'} />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="oc-mode-footnote">
                Turbo disables sandbox restrictions and auto-approves tool calls. Agent questions still pause for your input.
              </div>
            </div>
          )}

          {/* Reasoning Effort Picker Popover */}
          {effortPickerOpen && efforts.length > 1 && (
            <div
              className="composer-popover oc-effort-popover"
              role="dialog"
              aria-label="Reasoning effort"
            >
              <div className="composer-popover-title">Reasoning effort</div>
              <div className="oc-effort-list" role="radiogroup" aria-label="Reasoning effort">
                {efforts.map((eff) => {
                  const selected = eff === activeEffort;
                  const label =
                    eff === 'xhigh' ? 'Extra' : eff.charAt(0).toUpperCase() + eff.slice(1);
                  return (
                    <button
                      key={eff}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`oc-effort-row ${selected ? 'selected' : ''}`}
                      onClick={() => {
                        onUpdateSessionConfig({ effort: eff });
                        setEffortPickerOpen(false);
                      }}
                    >
                      <span>{label}</span>
                      {selected && <Check size={13} className="text-accent" />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Options popover (reasoning effort, chat width) */}
          {optionsOpen && (
            <div className="composer-popover composer-options" role="dialog" aria-label="Session options">
              <div className="composer-popover-title">Options</div>
              {efforts.length > 1 && (
                <label className="option-row option-field option-effort">
                  <span className="option-name">Reasoning effort</span>
                  <select
                    aria-label="Reasoning effort"
                    className="option-select"
                    value={activeEffort}
                    onChange={(e) =>
                      onUpdateSessionConfig({ effort: e.target.value as ReasoningEffort })
                    }
                  >
                    {efforts.map((eff) => (
                      <option key={eff} value={eff}>
                        {eff === 'xhigh' ? 'Extra' : eff.charAt(0).toUpperCase() + eff.slice(1)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {chatWidth && onChatWidthChange && (
                <div className="option-row option-field option-width">
                  <span className="option-name">Chat width</span>
                  <div className="segmented" role="group" aria-label="Chat width">
                    {(['standard', 'wider', 'full'] as const).map((w) => (
                      <button
                        key={w}
                        type="button"
                        className={chatWidth === w ? 'active' : ''}
                        aria-pressed={chatWidth === w}
                        onClick={() => onChatWidthChange(w)}
                      >
                        {w === 'standard' ? 'Normal' : w === 'wider' ? 'Wide' : 'Full'}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Searchable Model Picker Popover */}
          {modelPickerOpen && (
            <div className="composer-popover oc-model-popover" role="dialog" aria-label="Choose model">
              <div className="oc-model-popover-meta">
                <span className="oc-model-popover-source">
                  {runtime?.modelsSource === 'account'
                    ? runtime.accountTier
                      ? `Account models · ${runtime.accountTier}`
                      : 'Account models'
                    : 'Default list · Sign in for account models'}
                </span>
                {onRefreshModels && (
                  <button
                    type="button"
                    className="icon-btn xs"
                    title="Refresh available models for this account"
                    aria-label="Refresh available models"
                    disabled={refreshingModels}
                    onClick={() => {
                      setRefreshingModels(true);
                      void Promise.resolve(onRefreshModels()).finally(() =>
                        setRefreshingModels(false),
                      );
                    }}
                  >
                    <RefreshCw size={12} className={refreshingModels ? 'spin' : ''} />
                  </button>
                )}
              </div>
              <div className="oc-model-popover-search">
                <Search size={14} />
                <input
                  type="text"
                  className="field-input"
                  placeholder="Search models"
                  value={modelSearch}
                  onChange={(e) => setModelSearch(e.target.value)}
                />
              </div>

              <div className="oc-model-popover-list">
                {favoriteModels.length > 0 && (
                  <>
                    <div className="composer-popover-title">Favorites</div>
                    {favoriteModels.map((m) => renderModelRow(m, true, hasMultipleProviders))}
                  </>
                )}

                {hasMultipleProviders ? (
                  <>
                    {primaryOtherModels.length > 0 && (
                      <>
                        <div className="composer-popover-title">
                          {runtime?.accountTier
                            ? `Google account · ${runtime.accountTier}`
                            : 'Primary account'}
                        </div>
                        {primaryOtherModels.map((m) => renderModelRow(m, false, false))}
                      </>
                    )}
                    {claudeOtherModels.length > 0 && (
                      <>
                        <div className="composer-popover-title oc-model-group-head">
                          <span>
                            {/^claude/i.test(claudeOtherModels[0]!.providerName ?? '')
                              ? claudeOtherModels[0]!.providerName
                              : `Claude (${claudeOtherModels[0]!.providerName})`}
                          </span>
                          {onOpenSettings && (
                            <button
                              type="button"
                              className="oc-model-manage-link"
                              onClick={() => {
                                setModelPickerOpen(false);
                                onOpenSettings('claude');
                              }}
                            >
                              Manage
                            </button>
                          )}
                        </div>
                        {claudeOtherModels.map((m) => renderModelRow(m, false, false))}
                      </>
                    )}
                    {openAiOtherModels.length > 0 && (
                      <>
                        <div className="composer-popover-title oc-model-group-head">
                          <span>{openAiProviderLabel}</span>
                          {onOpenSettings && (
                            <button
                              type="button"
                              className="oc-model-manage-link"
                              onClick={() => {
                                setModelPickerOpen(false);
                                onOpenSettings('providers');
                              }}
                            >
                              Manage
                            </button>
                          )}
                        </div>
                        {openAiOtherModels.map((m) => renderModelRow(m, false, false))}
                      </>
                    )}
                  </>
                ) : (
                  otherModels.length > 0 && (
                    <>
                      <div className="composer-popover-title oc-model-group-head">
                        <span>All models</span>
                        {onOpenSettings && runtime?.openaiProvider?.baseUrl && (
                          <button
                            type="button"
                            className="oc-model-manage-link"
                            onClick={() => {
                              setModelPickerOpen(false);
                              onOpenSettings('providers');
                            }}
                          >
                            Manage
                          </button>
                        )}
                      </div>
                      {otherModels.map((m) => renderModelRow(m, false, false))}
                    </>
                  )
                )}

                {filteredModels.length === 0 && (
                  <div className="oc-model-empty">No models match “{modelSearch}”.</div>
                )}
              </div>
            </div>
          )}

          {/* Inline Context Rows (Files, Images, Quoted Snippets) */}
          {(attachments.length > 0 || images.length > 0 || quotes.length > 0) && (
            <div className="composer-attachments">
              {attachments.map((filePath) => (
                <span key={filePath} className="attachment-chip" title={filePath}>
                  <span className="attachment-label">@{filePath}</span>
                  <button
                    type="button"
                    className="attachment-remove"
                    title={`Remove ${filePath}`}
                    aria-label={`Remove ${filePath}`}
                    onClick={() => onRemoveAttachment(filePath)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
              {images.map((img) => (
                <span key={img.id} className="attachment-chip image-chip" title={img.name}>
                  <img
                    src={`data:${img.mimeType};base64,${img.dataBase64}`}
                    alt={img.name}
                    className="attachment-thumb"
                  />
                  <span className="attachment-label">{img.name}</span>
                  <button
                    type="button"
                    className="attachment-remove"
                    title={`Remove ${img.name}`}
                    aria-label={`Remove ${img.name}`}
                    onClick={() => onRemoveImage(img.id)}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
              {quotes.map((q) => {
                const label = q.filePath
                  ? `${q.filePath}${q.lineRange ? `:${q.lineRange}` : ''}`
                  : q.source;
                const isFileOrNote = q.kind === 'file' || q.kind === 'note' || !q.filePath;
                const iconPath =
                  q.kind === 'note' || q.mimeType === 'text/markdown'
                    ? 'notes.md'
                    : q.source;
                return (
                  <span key={q.id} className="attachment-chip quote-chip" title={label}>
                    {q.filePath ? (
                      <Quote size={11} className="attachment-quote-ico" />
                    ) : isFileOrNote ? (
                      <FileTypeIcon path={iconPath} size={12.5} className="attachment-quote-ico" />
                    ) : (
                      <FileText size={11} className="attachment-quote-ico" />
                    )}
                    <span className="attachment-label">{label}</span>
                    <button
                      type="button"
                      className="attachment-remove"
                      title={`Remove ${label}`}
                      aria-label={`Remove ${label}`}
                      onClick={() => onRemoveQuote(q.id)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,text/*,.md,.markdown,.mdx,.txt,.json,.yaml,.yml,.toml,.csv,.log,.xml,.sql,.sh,.py,.ts,.tsx,.js,.jsx,.css,.html"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) void handleFilesAdded(e.target.files);
              e.target.value = '';
            }}
          />

          <div className="composer-input-row">
            <textarea
              ref={textareaRef}
              id="prompt-composer"
              className="composer-textarea"
              rows={1}
              placeholder={
                isRunning
                  ? followUpMode === 'steer'
                    ? 'Steer mid-turn (delivered at next step)…'
                    : 'Queue a follow-up…'
                  : session?.turns.length
                    ? 'Reply to continue'
                    : 'Describe a task. Type @ for files or / for commands.'
              }
              value={draft}
              onChange={(e) => {
                setHistoryIdx(-1);
                updateDraft(e.target.value);
              }}
              onPaste={handlePaste}
              onKeyDown={handleKeyDown}
            />

          </div>

          <div className="composer-controls">
            <div className="composer-left-controls">
              <button
                type="button"
                className="composer-icon-btn"
                title="Attach image or text/markdown file (or paste / drop)"
                aria-label="Attach file"
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip size={16} strokeWidth={1.75} />
              </button>

              <button
                type="button"
                className={`composer-icon-btn mode-trigger ${isTurbo ? 'turbo' : ''} ${modePickerOpen ? 'active' : ''}`}
                title={
                  isTurbo
                    ? 'Turbo mode active: all commands and file access run without prompting (Shift+Tab to cycle)'
                    : `${currentModeMeta.label}: ${currentModeMeta.description} (Shift+Tab to cycle)`
                }
                aria-label={`Execution mode: ${currentModeMeta.label}`}
                aria-haspopup="dialog"
                aria-expanded={modePickerOpen}
                onClick={() => {
                  setModePickerOpen((o) => !o);
                  setModelPickerOpen(false);
                  setEffortPickerOpen(false);
                  setOptionsOpen(false);
                }}
              >
                <ModeIcon mode={currentMode} size={15} />
                <span className="mode-trigger-label">{currentModeMeta.label}</span>
              </button>

              <button
                type="button"
                className={`composer-icon-btn composer-options-trigger ${optionsOpen ? 'active' : ''}`}
                title="More options"
                aria-label="More options"
                aria-haspopup="dialog"
                aria-expanded={optionsOpen}
                onClick={() => {
                  setOptionsOpen((o) => !o);
                  setModelPickerOpen(false);
                  setEffortPickerOpen(false);
                  setModePickerOpen(false);
                }}
              >
                <MoreHorizontal size={16} strokeWidth={1.75} />
              </button>
            </div>

            <div className="composer-right-controls">
              {isRunning && (
                <button
                  type="button"
                  className={`composer-icon-btn ${followUpMode === 'steer' ? 'active' : ''}`}
                  title={
                    followUpMode === 'steer'
                      ? 'Follow-ups steer mid-turn without interrupting running tools. Click to queue instead.'
                      : 'Follow-ups are queued until the turn finishes. Click to steer mid-turn instead.'
                  }
                  aria-label={followUpMode === 'steer' ? 'Steering follow-ups' : 'Queueing follow-ups'}
                  onClick={() => setFollowUpMode((m) => (m === 'queue' ? 'steer' : 'queue'))}
                >
                  {followUpMode === 'steer' ? (
                    <Zap size={16} strokeWidth={1.75} />
                  ) : (
                    <Clock size={16} strokeWidth={1.75} />
                  )}
                </button>
              )}

              <button
                type="button"
                className="composer-select model-trigger"
                onClick={() => {
                  setModelPickerOpen((o) => !o);
                  setEffortPickerOpen(false);
                  setOptionsOpen(false);
                  setModePickerOpen(false);
                }}
                title={
                  currentModel?.provider === 'openai-compatible'
                    ? `${currentModel.label} · ${currentModel.providerName || 'OpenAI-compatible'}`
                    : 'Choose model'
                }
                aria-haspopup="dialog"
                aria-expanded={modelPickerOpen}
              >
                {currentModel?.provider === 'openai-compatible' && hasMultipleProviders && (
                  <span className="model-trigger-provider" aria-hidden="true">
                    {currentModel.providerName || 'OpenAI'}
                  </span>
                )}
                <ModelIcon
                  model={currentModel?.upstreamModelId ?? currentModel?.id}
                  label={currentModel?.label}
                  provider={currentModel?.providerName ?? currentModel?.provider}
                  family={currentModel?.family}
                  size={14}
                />
                <span className="model-trigger-label">{currentModel?.label ?? 'Model'}</span>
                <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
              </button>

              {efforts.length > 1 && (
                <button
                  type="button"
                  className={`composer-select effort-trigger ${effortPickerOpen ? 'active' : ''}`}
                  title={`Reasoning effort: ${activeEffortLabel}`}
                  aria-label={`Reasoning effort: ${activeEffortLabel}`}
                  aria-haspopup="dialog"
                  aria-expanded={effortPickerOpen}
                  onClick={() => {
                    setEffortPickerOpen((o) => !o);
                    setModelPickerOpen(false);
                    setModePickerOpen(false);
                    setOptionsOpen(false);
                  }}
                >
                  <span className="effort-trigger-label">{activeEffortLabel}</span>
                </button>
              )}

              {isRunning && (
                <button
                  type="button"
                  id="stop-turn-btn"
                  className="oc-action-disc stop"
                  onClick={onCancel}
                  title="Stop"
                  aria-label="Stop current turn"
                >
                  <Square size={12} fill="currentColor" />
                </button>
              )}

              {(!isRunning || hasPayload) && (
                <button
                  type="button"
                  id="send-prompt-btn"
                  className="oc-action-disc"
                  disabled={!hasPayload}
                  onClick={dispatchSubmit}
                  title={
                    isRunning
                      ? followUpMode === 'steer'
                        ? 'Steer now (Enter)'
                        : 'Queue (Enter)'
                      : 'Send (Enter)'
                  }
                  aria-label="Send prompt"
                >
                  <ArrowUp size={18} strokeWidth={2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}, (prev, next) => {
  const ps = prev.session;
  const ns = next.session;
  const sessionSame =
    ps === ns ||
    (ps !== null &&
      ns !== null &&
      ps.id === ns.id &&
      ps.status === ns.status &&
      Boolean(ps.turns.length) === Boolean(ns.turns.length) &&
      ps.mode === ns.mode &&
      ps.model === ns.model &&
      ps.effort === ns.effort &&
      ps.pendingPermissions === ns.pendingPermissions &&
      ps.pendingElicitations === ns.pendingElicitations &&
      ps.queuedPrompts === ns.queuedPrompts &&
      ps.availableCommands === ns.availableCommands);
  return (
    sessionSame &&
    prev.runtime === next.runtime &&
    prev.externalDraft === next.externalDraft &&
    prev.attachments === next.attachments &&
    prev.images === next.images &&
    prev.quotes === next.quotes &&
    prev.models === next.models &&
    prev.skills === next.skills &&
    prev.sshHosts === next.sshHosts &&
    prev.pendingSecrets === next.pendingSecrets &&
    prev.chatWidth === next.chatWidth &&
    prev.onSend === next.onSend &&
    prev.onCancel === next.onCancel &&
    prev.onUpdateSessionConfig === next.onUpdateSessionConfig &&
    prev.onOpenSettings === next.onOpenSettings &&
    prev.onSearchFiles === next.onSearchFiles &&
    prev.onResolvePermission === next.onResolvePermission &&
    prev.onResolveElicitation === next.onResolveElicitation &&
    prev.onAnswerSecret === next.onAnswerSecret &&
    prev.onForgetSavedSecret === next.onForgetSavedSecret &&
    prev.onRemoveQueuedPrompt === next.onRemoveQueuedPrompt &&
    prev.onSendQueuedNow === next.onSendQueuedNow &&
    prev.onRefreshModels === next.onRefreshModels &&
    prev.onChatWidthChange === next.onChatWidthChange &&
    prev.onAddAttachment === next.onAddAttachment &&
    prev.onRemoveAttachment === next.onRemoveAttachment &&
    prev.onAddImage === next.onAddImage &&
    prev.onRemoveImage === next.onRemoveImage &&
    prev.onAddQuote === next.onAddQuote &&
    prev.onRemoveQuote === next.onRemoveQuote &&
    prev.onConsumeExternalDraft === next.onConsumeExternalDraft &&
    prev.onNotify === next.onNotify
  );
});
