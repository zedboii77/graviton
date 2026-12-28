import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ListFilter, Search, X } from 'lucide-react';
import type { SwarmBoardMessage, SwarmChannelSummary, SwarmWorker } from '@graviton/shared';
import { MarkdownView } from '../../lib/markdown';
import { Menu, MenuItem, type MenuAnchor } from '../sidebar/Menu';

const FIRST_SHOWN = 150;

const dayOf = (ts: number) => new Date(ts).toDateString();
const timeOf = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
function dayLabel(ts: number): string {
  const day = dayOf(ts);
  if (day === dayOf(Date.now())) return 'Today';
  if (day === dayOf(Date.now() - 86_400_000)) return 'Yesterday';
  return new Date(ts).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
}

function authorOf(raw: string): { name: string; kind: 'you' | 'main' | 'agent' } {
  const key = raw.trim().replace(/^@/, '').toLowerCase();
  if (key === 'user' || key === 'you' || key === 'human') return { name: 'You', kind: 'you' };
  if (key === 'coordinator' || key === 'lead' || key === 'main') return { name: 'Main agent', kind: 'main' };
  return { name: raw, kind: 'agent' };
}

/** Steady colour per agent, so a name is easy to follow through the conversation. */
function hueOf(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) % 360;
  return hash;
}

const isEvent = (m: SwarmBoardMessage) => m.kind === 'system' || m.kind === 'control';
const channelOf = (m: SwarmBoardMessage) => (m.channel ?? 'main').replace(/^#/, '');

function Brief({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 220 || text.split('\n').length > 3;
  return (
    <>
      <p className={`swarm-brief${open ? ' is-open' : ''}`}>{text}</p>
      {long && (
        <button type="button" className="swarm-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </>
  );
}

const Message = memo(function Message({
  message,
  follows,
  showChannel,
  worker,
  onOpenAgent,
  onOpenFile,
}: {
  message: SwarmBoardMessage;
  /** Same author as the message above, so the name is not repeated. */
  follows: boolean;
  showChannel: boolean;
  worker: SwarmWorker | undefined;
  onOpenAgent: (worker: SwarmWorker) => void;
  onOpenFile: (path: string, line?: number) => void;
}) {
  const author = authorOf(message.author);
  if (isEvent(message)) {
    return (
      <p className="swarm-event" title={timeOf(message.createdAt)}>
        {message.text}
      </p>
    );
  }
  const style = author.kind === 'agent' ? ({ '--hue': hueOf(message.author) } as React.CSSProperties) : undefined;
  return (
    <article className={`swarm-msg${follows ? ' follows' : ''}`}>
      {!follows && (
        <header>
          {worker ? (
            <button type="button" className="swarm-author" style={style} title={`Open ${worker.name}`} onClick={() => onOpenAgent(worker)}>
              {author.name}
            </button>
          ) : (
            <span className="swarm-author" data-kind={author.kind} style={style}>
              {author.name}
            </span>
          )}
          {message.kind === 'brief' && <span>gave a task</span>}
          {showChannel && <span>in #{channelOf(message)}</span>}
          {message.createdAt > 0 && <time dateTime={new Date(message.createdAt).toISOString()}>{timeOf(message.createdAt)}</time>}
        </header>
      )}
      {message.kind === 'brief' ? (
        <Brief text={message.text} />
      ) : (
        <MarkdownView content={message.text} compact onOpenFile={onOpenFile} />
      )}
    </article>
  );
},
// Every update brings new objects for old messages, so compare what is shown instead.
(a, b) =>
  a.message.id === b.message.id &&
  a.message.text === b.message.text &&
  a.follows === b.follows &&
  a.showChannel === b.showChannel &&
  a.worker?.id === b.worker?.id);

export function SwarmMessages({
  messages,
  channels,
  workers,
  onOpenAgent,
  onOpenFile,
  children,
}: {
  messages: SwarmBoardMessage[];
  channels: SwarmChannelSummary[];
  workers: SwarmWorker[];
  onOpenAgent: (worker: SwarmWorker) => void;
  onOpenFile: (path: string, line?: number) => void;
  /** The message field. */
  children: React.ReactNode;
}) {
  const [query, setQuery] = useState('');
  const [briefs, setBriefs] = useState(true);
  const [events, setEvents] = useState(false);
  const [channel, setChannel] = useState('');
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [limit, setLimit] = useState(FIRST_SHOWN);
  const [away, setAway] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  const byName = useMemo(() => {
    const map = new Map<string, SwarmWorker>();
    for (const w of workers) map.set(`${w.source}:${w.name.toLowerCase()}`, w);
    return map;
  }, [workers]);

  // A channel can disappear, for example after a new swarm starts.
  const activeChannel = channels.some((c) => c.name.replace(/^#/, '') === channel) ? channel : '';
  const needle = query.trim().toLowerCase();
  const matching = useMemo(
    () =>
      messages.filter(
        (m) =>
          (briefs || m.kind !== 'brief') &&
          (events || !isEvent(m)) &&
          (!activeChannel || channelOf(m) === activeChannel) &&
          (!needle || `${m.author}\n${m.text}`.toLowerCase().includes(needle)),
      ),
    [messages, briefs, events, activeChannel, needle],
  );
  const shown = matching.slice(-limit);
  const lastId = shown[shown.length - 1]?.id;

  // Follow new messages, unless the reader has scrolled up.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lastId, shown.length]);

  const toLatest = () => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  return (
    <div className="swarm-messages">
      {messages.length > 0 && (
        <div className="swarm-tools">
          <div className="panel-search">
            <Search size={15} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              role="searchbox"
              placeholder="Find in messages"
              aria-label="Find in messages"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Escape' || !query) return;
                e.stopPropagation();
                setQuery('');
              }}
            />
            {query && (
              <button type="button" aria-label="Clear search" onClick={() => setQuery('')}>
                <X size={15} />
              </button>
            )}
          </div>
          <button
            type="button"
            className={`icon-btn${activeChannel || !briefs || events ? ' active' : ''}`}
            aria-label="Choose what to show"
            title="Choose what to show"
            aria-haspopup="menu"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu({ x: r.right, top: r.top, bottom: r.bottom, align: 'end' });
            }}
          >
            <ListFilter size={16} strokeWidth={1.6} />
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        className="swarm-scroll"
        role="log"
        aria-label="Messages between agents"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          setAway(!pinned.current);
        }}
      >
        {shown.length === 0 && (
          <p className="panel-hint">
            {messages.length === 0
              ? 'Agents post here to share what they found. Nothing yet.'
              : 'No messages match.'}
          </p>
        )}
        {shown.length < matching.length && (
          <button
            type="button"
            className="btn btn-ghost swarm-earlier"
            onClick={() => {
              pinned.current = false;
              const el = scrollRef.current;
              const fromEnd = el ? el.scrollHeight - el.scrollTop : 0;
              setLimit((n) => n + FIRST_SHOWN);
              // Stay on the message being read while older ones are added above it.
              requestAnimationFrame(() => {
                if (el) el.scrollTop = el.scrollHeight - fromEnd;
              });
            }}
          >
            Show earlier messages
          </button>
        )}
        {shown.map((m, i) => {
          const before = shown[i - 1];
          const newDay = m.createdAt > 0 && (!before || dayOf(before.createdAt) !== dayOf(m.createdAt));
          return (
            <div key={`${m.source}:${m.id}`}>
              {newDay && <p className="swarm-day">{dayLabel(m.createdAt)}</p>}
              <Message
                message={m}
                follows={Boolean(
                  before &&
                    !newDay &&
                    !isEvent(before) &&
                    before.author === m.author &&
                    before.source === m.source &&
                    before.kind === m.kind &&
                    channelOf(before) === channelOf(m) &&
                    m.kind !== 'brief' &&
                    m.createdAt - before.createdAt < 5 * 60_000,
                )}
                showChannel={!activeChannel && channelOf(m) !== 'main'}
                worker={byName.get(`${m.source}:${m.author.toLowerCase()}`)}
                onOpenAgent={onOpenAgent}
                onOpenFile={onOpenFile}
              />
            </div>
          );
        })}
      </div>
      <div className="swarm-bottom">
        {away && shown.length > 0 && (
          <button type="button" className="btn btn-ghost swarm-latest" onClick={toLatest}>
            <ArrowDown size={14} />
            Latest
          </button>
        )}
        {children}
      </div>

      {menu && (
        <Menu anchor={menu} title="Show" onClose={() => setMenu(null)}>
          <MenuItem icon={null} checked={briefs} onSelect={() => setBriefs((v) => !v)}>
            Tasks given to agents
          </MenuItem>
          <MenuItem icon={null} checked={events} onSelect={() => setEvents((v) => !v)}>
            Agents joining and leaving
          </MenuItem>
          {channels.length > 1 &&
            [{ name: '', messageCount: 0 } as SwarmChannelSummary, ...channels].map((c) => {
              const name = c.name.replace(/^#/, '');
              return (
                <MenuItem
                  key={name}
                  icon={null}
                  checked={activeChannel === name}
                  onSelect={() => {
                    setChannel(name);
                    setMenu(null);
                  }}
                >
                  {name ? `Only #${name}` : 'All channels'}
                </MenuItem>
              );
            })}
        </Menu>
      )}
    </div>
  );
}
