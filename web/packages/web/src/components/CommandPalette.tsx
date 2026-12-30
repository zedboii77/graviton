import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BarChart3,
  Command,
  Download,
  FileCode2,
  Folder,
  Keyboard,
  MessageSquare,
  MessageSquareText,
  Network,
  Palette,
  Pencil,
  Plus,
  Search,
  Server,
  Settings,
  StickyNote,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import {
  THEME_PRESETS,
  type MessageSearchHit,
  type ModelDescriptor,
  type SessionSummary,
  type SshHost,
  type ThemePalette,
  type WorkspaceProject,
} from '@graviton/shared';
import { formatRelativeTime } from '../lib/format';
import { ModelIcon } from './ModelIcon';

export type CommandPalettePage =
  | 'chat'
  | 'swarm'
  | 'files'
  | 'terminal'
  | 'archive'
  | 'stats'
  | 'skills';

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  sessions: SessionSummary[];
  workspaces: WorkspaceProject[];
  models: ModelDescriptor[];
  activeThemeId: string;
  themes?: ThemePalette[];
  onSelectSession: (id: string) => void;
  onNewSession: () => void;
  onNavigatePage: (page: CommandPalettePage) => void;
  onSelectModel: (modelId: string) => void;
  onSelectTheme: (themeId: string) => void;
  onOpenSettings: () => void;
  onSearchFiles: (q: string) => Promise<string[]>;
  onOpenFile: (path: string) => void;
  onSearchMessages?: (q: string) => Promise<MessageSearchHit[]>;
  onExportSession?: () => void;
  onRenameSession?: () => void;
  onOpenShortcuts?: () => void;
  onOpenNotes?: () => void;
  onOpenSshHosts?: () => void;
  sshHosts?: SshHost[];
  onMentionSshHost?: (host: SshHost) => void;
}

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  keywords?: string;
  shortcut?: string;
  badge?: string;
  active?: boolean;
  icon: React.ReactNode;
  onSelect: () => void;
}

function displayShortcut(raw: string): string {
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
  if (mac) return raw;
  return raw.replace(/⌘/g, 'Ctrl+').replace(/⇧/g, 'Shift+');
}

function subsequenceScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  const t = target.toLowerCase();
  if (t.includes(q)) {
    return t.startsWith(q) ? 100 : 75;
  }
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      qi += 1;
      consecutive += 1;
      score += 2 + consecutive;
    } else {
      consecutive = 0;
    }
  }
  return qi === q.length ? score : 0;
}

export function CommandPalette({
  open,
  onClose,
  sessions,
  workspaces,
  models,
  activeThemeId,
  themes: themesProp,
  onSelectSession,
  onNewSession,
  onNavigatePage,
  onSelectModel,
  onSelectTheme,
  onOpenSettings,
  onSearchFiles,
  onOpenFile,
  onSearchMessages,
  onExportSession,
  onRenameSession,
  onOpenShortcuts,
  onOpenNotes,
  onOpenSshHosts,
  sshHosts = [],
  onMentionSshHost,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [fileMatches, setFileMatches] = useState<string[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [messageHits, setMessageHits] = useState<MessageSearchHit[]>([]);
  const [searchingMessages, setSearchingMessages] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const workspaceMap = useMemo(() => {
    const map = new Map<string, WorkspaceProject>();
    for (const ws of workspaces) {
      map.set(ws.id, ws);
    }
    return map;
  }, [workspaces]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
    setFileMatches([]);
    setMessageHits([]);
    setSearchingMessages(false);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    if (trimmed.length < 1) {
      setFileMatches([]);
      setSearchingFiles(false);
      return;
    }

    let cancelled = false;
    setSearchingFiles(true);
    const timer = window.setTimeout(() => {
      void onSearchFiles(trimmed)
        .then((paths) => {
          if (!cancelled) {
            setFileMatches(paths.slice(0, 10));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setFileMatches([]);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setSearchingFiles(false);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onSearchFiles]);

  useEffect(() => {
    if (!open || !onSearchMessages) {
      setMessageHits([]);
      setSearchingMessages(false);
      return;
    }
    const trimmed = query.trim();
    if (trimmed.length < 2) {
      setMessageHits([]);
      setSearchingMessages(false);
      return;
    }

    let cancelled = false;
    setSearchingMessages(true);
    const timer = window.setTimeout(() => {
      void onSearchMessages(trimmed)
        .then((hits) => {
          if (!cancelled) {
            setMessageHits(hits.slice(0, 12));
          }
        })
        .catch(() => {
          if (!cancelled) {
            setMessageHits([]);
          }
        })
        .finally(() => {
          if (!cancelled) {
            setSearchingMessages(false);
          }
        });
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, onSearchMessages]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const commandItems: PaletteItem[] = [
      {
        id: 'cmd-new-session',
        group: 'Commands',
        label: 'New session',
        subtitle: 'Start a fresh conversation in this workspace',
        icon: <Plus size={16} strokeWidth={1.75} />,
        onSelect: () => {
          onNewSession();
          onClose();
        },
      },
      ...(onRenameSession
        ? [
            {
              id: 'cmd-rename-session',
              group: 'Commands',
              label: 'Rename current session',
              subtitle: 'Edit the active conversation title',
              keywords: 'rename title session',
              icon: <Pencil size={16} strokeWidth={1.75} />,
              onSelect: () => {
                onRenameSession();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenNotes
        ? [
            {
              id: 'cmd-open-notes',
              group: 'Commands',
              label: 'Open notes',
              subtitle: 'Your scratchpad for this workspace',
              icon: <StickyNote size={16} strokeWidth={1.75} />,
              onSelect: () => {
                onOpenNotes();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenSshHosts
        ? [
            {
              id: 'cmd-open-ssh',
              group: 'Commands',
              label: 'Open SSH VMs',
              subtitle:
                sshHosts.length > 0
                  ? `${sshHosts.length} saved VM${sshHosts.length === 1 ? '' : 's'} — manage keys & credentials`
                  : 'Manage VM SSH keys and credentials for agents',
              keywords: 'ssh vm server host credential key bastion',
              icon: <Server size={16} strokeWidth={1.75} />,
              onSelect: () => {
                onOpenSshHosts();
                onClose();
              },
            },
          ]
        : []),
      ...(onExportSession
        ? [
            {
              id: 'cmd-export-session',
              group: 'Commands',
              label: 'Export session as Markdown',
              subtitle: 'Download this conversation as a .md file',
              icon: <Download size={16} strokeWidth={1.75} />,
              onSelect: () => {
                onExportSession();
                onClose();
              },
            },
          ]
        : []),
      ...(onOpenShortcuts
        ? [
            {
              id: 'cmd-open-shortcuts',
              group: 'Commands',
              label: 'Keyboard shortcuts',
              subtitle: 'See every key binding',
              shortcut: '?',
              icon: <Keyboard size={16} strokeWidth={1.75} />,
              onSelect: () => {
                onOpenShortcuts();
                onClose();
              },
            },
          ]
        : []),
      {
        id: 'cmd-open-settings',
        group: 'Commands',
        label: 'Open settings',
        subtitle: 'Account, permissions, projects and appearance',
        shortcut: '⌘,',
        icon: <Settings size={16} strokeWidth={1.75} />,
        onSelect: () => {
          onOpenSettings();
          onClose();
        },
      },
    ];

    const pageDefs: Array<{
      page: CommandPalettePage;
      label: string;
      subtitle: string;
      shortcut?: string;
      icon: React.ReactNode;
    }> = [
      {
        page: 'chat',
        label: 'Go to chat',
        subtitle: 'Back to the conversation',
        icon: <MessageSquare size={16} strokeWidth={1.75} />,
      },
      {
        page: 'swarm',
        label: 'Go to swarm board',
        subtitle: 'Coordinate /cswarm and /swarm workers',
        icon: <Network size={16} strokeWidth={1.75} />,
      },
      {
        page: 'files',
        label: 'Go to files',
        subtitle: 'Browse and edit project files',
        icon: <Folder size={16} strokeWidth={1.75} />,
      },
      {
        page: 'terminal',
        label: 'Go to terminal',
        subtitle: 'Run commands in the workspace',
        icon: <Terminal size={16} strokeWidth={1.75} />,
      },
      {
        page: 'archive',
        label: 'Go to archive',
        subtitle: 'Restore or delete old sessions',
        icon: <Archive size={16} strokeWidth={1.75} />,
      },
      {
        page: 'stats',
        label: 'Go to stats',
        subtitle: 'Token usage and activity',
        icon: <BarChart3 size={16} strokeWidth={1.75} />,
      },
      {
        page: 'skills',
        label: 'Go to skills and MCP',
        subtitle: 'Skills and connected tool servers',
        icon: <Wrench size={16} strokeWidth={1.75} />,
      },
    ];

    const pageItems: PaletteItem[] = pageDefs.map((p) => ({
      id: `page-${p.page}`,
      group: 'Pages',
      label: p.label,
      subtitle: p.subtitle,
      shortcut: p.shortcut,
      icon: p.icon,
      onSelect: () => {
        onNavigatePage(p.page);
        onClose();
      },
    }));

    const messageItems: PaletteItem[] = messageHits.map((hit) => ({
      id: `message-${hit.sessionId}-${hit.turnId}`,
      group: 'Messages',
      label: hit.sessionTitle || 'Untitled session',
      subtitle: hit.snippet,
      keywords: `${hit.role} ${hit.snippet}`,
      badge: hit.role === 'user' ? 'You' : 'Assistant',
      icon: <MessageSquareText size={16} strokeWidth={1.75} />,
      onSelect: () => {
        onSelectSession(hit.sessionId);
        onClose();
      },
    }));

    const sortedSessions = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
    const sessionItems: PaletteItem[] = sortedSessions.slice(0, 30).map((s) => {
      const ws = workspaceMap.get(s.workspaceId);
      return {
        id: `session-${s.id}`,
        group: 'Sessions',
        label: s.title || 'Untitled session',
        subtitle: `${ws?.name ?? s.cwd} · ${s.numTurns} turns · ${formatRelativeTime(s.updatedAt)}`,
        keywords: `${s.model} ${s.archived ? 'archived' : 'active'}`,
        badge: s.archived
          ? 'Archived'
          : s.status === 'compacting'
            ? 'Compacting'
            : s.status === 'running'
              ? 'Running'
              : undefined,
        icon: s.archived ? <Archive size={14} /> : <MessageSquare size={16} strokeWidth={1.75} />,
        onSelect: () => {
          onSelectSession(s.id);
          onClose();
        },
      };
    });

    const fileItems: PaletteItem[] = fileMatches.map((filePath) => ({
      id: `file-${filePath}`,
      group: 'Files',
      label: filePath.split('/').pop() || filePath,
      subtitle: filePath,
      keywords: filePath,
      icon: <FileCode2 size={16} strokeWidth={1.75} />,
      onSelect: () => {
        onOpenFile(filePath);
        onClose();
      },
    }));

    const modelItems: PaletteItem[] = models.map((m) => ({
      id: `model-${m.id}`,
      group: 'Models',
      label: m.label,
      subtitle: m.description,
      keywords: `${m.id} ${m.upstreamModelId ?? ''} ${m.family} ${m.providerName ?? ''} ${m.provider === 'openai-compatible' ? 'openai custom' : ''}`,
      badge: m.provider === 'openai-compatible' ? (m.providerName || m.badge || 'OpenAI') : m.provider === 'claude' ? m.providerName : m.badge,
      icon: (
        <ModelIcon
          model={m.upstreamModelId ?? m.id}
          label={m.label}
          provider={m.providerName ?? m.provider}
          family={m.family}
          size={16}
        />
      ),
      onSelect: () => {
        onSelectModel(m.id);
        onClose();
      },
    }));

    const themeItems: PaletteItem[] = (themesProp ?? THEME_PRESETS).map((theme) => ({
      id: `theme-${theme.id}`,
      group: 'Themes',
      label: theme.name,
      subtitle: theme.description,
      keywords: `${theme.id} ${theme.variant}`,
      badge: theme.id === activeThemeId ? 'Active' : theme.variant,
      active: theme.id === activeThemeId,
      icon: <Palette size={16} strokeWidth={1.75} />,
      onSelect: () => {
        onSelectTheme(theme.id);
        onClose();
      },
    }));

    const sshItems: PaletteItem[] = onMentionSshHost
      ? sshHosts.map((vm) => ({
          id: `ssh-vm-${vm.id}`,
          group: 'SSH VMs',
          label: `@vm:${vm.name}`,
          subtitle: `${vm.username}@${vm.host}${vm.port !== 22 ? `:${vm.port}` : ''}${vm.notes ? ` · ${vm.notes}` : ''}`,
          keywords: `ssh vm server ${vm.name} ${vm.host} ${vm.username} ${(vm.tags ?? []).join(' ')}`,
          badge: vm.authType === 'key_path' ? 'key' : vm.authType,
          icon: <Server size={16} strokeWidth={1.75} />,
          onSelect: () => {
            onMentionSshHost(vm);
            onClose();
          },
        }))
      : [];

    return [
      ...commandItems,
      ...sshItems,
      ...messageItems,
      ...pageItems,
      ...fileItems,
      ...sessionItems,
      ...modelItems,
      ...themeItems,
    ];
  }, [
    activeThemeId,
    themesProp,
    fileMatches,
    messageHits,
    models,
    onClose,
    onExportSession,
    onNavigatePage,
    onNewSession,
    onOpenFile,
    onOpenNotes,
    onOpenSshHosts,
    onMentionSshHost,
    onOpenSettings,
    onOpenShortcuts,
    onRenameSession,
    onSelectModel,
    onSelectSession,
    onSelectTheme,
    sessions,
    sshHosts,
    workspaceMap,
  ]);

  const filteredItems = useMemo(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      return allItems;
    }

    const scored: Array<{ item: PaletteItem; score: number }> = [];
    for (const item of allItems) {
      if (item.group === 'Files') {
        scored.push({ item, score: 90 });
        continue;
      }
      if (item.group === 'Messages') {
        scored.push({ item, score: 92 });
        continue;
      }
      const haystack = `${item.label} ${item.subtitle ?? ''} ${item.keywords ?? ''} ${item.group}`;
      const score = subsequenceScore(trimmed, haystack);
      if (score > 0) {
        scored.push({ item, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.map((entry) => entry.item);
  }, [allItems, query]);

  const groupedSections = useMemo(() => {
    const groups: Array<{ name: string; items: Array<{ item: PaletteItem; flatIndex: number }> }> = [];
    const byName = new Map<string, Array<{ item: PaletteItem; flatIndex: number }>>();

    filteredItems.forEach((item, flatIndex) => {
      let bucket = byName.get(item.group);
      if (!bucket) {
        bucket = [];
        byName.set(item.group, bucket);
        groups.push({ name: item.group, items: bucket });
      }
      bucket.push({ item, flatIndex });
    });

    return groups;
  }, [filteredItems]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (activeIndex >= filteredItems.length && filteredItems.length > 0) {
      setActiveIndex(filteredItems.length - 1);
    }
  }, [activeIndex, filteredItems.length]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-palette-index="${activeIndex}"]`
    );
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open]);

  if (!open) {
    return null;
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filteredItems.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filteredItems.length);
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filteredItems.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filteredItems.length) % filteredItems.length);
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      const chosen = filteredItems[activeIndex];
      if (chosen) {
        chosen.onSelect();
      }
    }
  };

  return (
    <div
      className="modal-backdrop palette-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Command Palette"
      onClick={onClose}
      onKeyDown={handleKeyDown}
    >
      <div className="palette-card" onClick={(e) => e.stopPropagation()}>
        <div className="palette-search-row">
          <Search size={16} className="palette-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="palette-input"
            placeholder="Search commands, sessions, files…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search commands"
          />
          {(searchingFiles || searchingMessages) && (
            <span className="badge">
              {searchingMessages ? 'Searching messages…' : 'Searching files…'}
            </span>
          )}
          {query && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => setQuery('')}
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          )}
          <kbd className="palette-kbd palette-esc">Esc</kbd>
        </div>

        <div className="palette-results" ref={listRef} role="listbox">
          {groupedSections.length === 0 ? (
            <div className="palette-empty">
              <Command size={20} strokeWidth={1.75} />
              <span>Nothing found for “{query}”</span>
            </div>
          ) : (
            groupedSections.map((section) => (
              <div key={section.name} className="palette-group">
                <div className="palette-group-heading">{section.name}</div>
                {section.items.map(({ item, flatIndex }) => {
                  const isActive = flatIndex === activeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      data-palette-index={flatIndex}
                      className={`palette-item${isActive ? ' active' : ''}`}
                      onMouseEnter={() => setActiveIndex(flatIndex)}
                      onClick={() => item.onSelect()}
                    >
                      <span className="palette-item-icon">{item.icon}</span>
                      <span className="palette-item-text">
                        <span className="palette-item-label">{item.label}</span>
                        {item.subtitle && (
                          <span className="palette-item-sub">{item.subtitle}</span>
                        )}
                      </span>
                      <span className="palette-item-right">
                        {item.badge && (
                          <span className={`badge${item.active ? ' badge-ok' : ''}`}>
                            {item.badge}
                          </span>
                        )}
                        {item.shortcut && (
                          <kbd className="palette-kbd">{displayShortcut(item.shortcut)}</kbd>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <footer className="palette-footer">
          <div className="palette-footer-hints">
            <span>
              <kbd className="palette-kbd">↑</kbd> <kbd className="palette-kbd">↓</kbd> Move
            </span>
            <span>
              <kbd className="palette-kbd">↵</kbd> Select
            </span>
            <span>
              <kbd className="palette-kbd">Esc</kbd> Close
            </span>
          </div>
          <span className="palette-footer-count">
            {filteredItems.length} result{filteredItems.length === 1 ? '' : 's'}
          </span>
        </footer>
      </div>
    </div>
  );
}
