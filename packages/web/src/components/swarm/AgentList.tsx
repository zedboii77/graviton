import { useState } from 'react';
import { Copy, MoreHorizontal, RotateCcw, Search, Square, Trash2, X } from 'lucide-react';
import type { SwarmWorker } from '@graviton/shared';
import { copyText } from '../../lib/clipboard';
import { Menu, MenuItem, moveFocus, type MenuAnchor } from '../sidebar/Menu';
import { agentLine, Elapsed, groupOf, keyOf, statusText, StatusBall, type AgentGroup } from './swarm-parts';

const GROUPS: Array<[AgentGroup, string]> = [
  ['attention', 'Needs a look'],
  ['working', 'Working'],
  ['waiting', 'Waiting'],
  ['closed', 'Closed'],
];
const FILTER_FROM = 9;

export type StopKind = 'stop' | 'discard';

export const canDiscard = (w: SwarmWorker) => w.source === 'cswarm' && w.hasWorktree;

/** Stop, close and run again: the same choices in the list and in an open agent. */
export function AgentMenu({
  worker,
  anchor,
  busy,
  onClose,
  onStop,
  onRunAgain,
  onNotify,
}: {
  worker: SwarmWorker;
  anchor: MenuAnchor;
  busy: boolean;
  onClose: () => void;
  onStop: (worker: SwarmWorker, kind: StopKind) => void;
  onRunAgain: (worker: SwarmWorker) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}) {
  const choose = (action: () => void) => () => {
    onClose();
    action();
  };
  const working = worker.status === 'running';
  return (
    <Menu anchor={anchor} title={worker.name} onClose={onClose}>
      {worker.canRespawn && worker.source === 'cswarm' && !busy && (
        <MenuItem icon={<RotateCcw size={16} />} onSelect={choose(() => onRunAgain(worker))}>
          Run again…
        </MenuItem>
      )}
      <MenuItem
        icon={<Copy size={16} />}
        onSelect={choose(() =>
          void copyText(`@${worker.name}`).then(
            () => onNotify(`@${worker.name} copied`),
            () => onNotify('Copy failed', 'error'),
          ),
        )}
      >
        Copy @{worker.name}
      </MenuItem>
      {worker.canKill && !busy && (
        <MenuItem danger={working} icon={<Square size={15} />} onSelect={choose(() => onStop(worker, 'stop'))}>
          {working ? 'Stop' : 'Close'}
        </MenuItem>
      )}
      {worker.canKill && !busy && canDiscard(worker) && (
        <MenuItem danger icon={<Trash2 size={16} />} onSelect={choose(() => onStop(worker, 'discard'))}>
          {working ? 'Stop' : 'Close'} and delete its branch
        </MenuItem>
      )}
    </Menu>
  );
}

export function AgentList({
  workers,
  selected,
  busy,
  mixed,
  onOpen,
  onStop,
  onRunAgain,
  onNotify,
}: {
  workers: SwarmWorker[];
  selected: string | null;
  busy: ReadonlySet<string>;
  /** Agents from both /swarm and /cswarm are present, so say which is which. */
  mixed: boolean;
  onOpen: (worker: SwarmWorker) => void;
  onStop: (worker: SwarmWorker, kind: StopKind) => void;
  onRunAgain: (worker: SwarmWorker) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}) {
  const [query, setQuery] = useState('');
  const [menu, setMenu] = useState<{ key: string; anchor: MenuAnchor } | null>(null);
  const filtering = workers.length >= FILTER_FROM;
  const needle = filtering ? query.trim().toLowerCase() : '';
  const shown = workers.filter((w) =>
    [w.name, w.role, w.model ?? '', agentLine(w)].some((v) => v.toLowerCase().includes(needle)),
  );
  // Looked up on each render: what an agent allows can change while its menu is open.
  const menuWorker = menu && workers.find((w) => keyOf(w) === menu.key);

  return (
    <div className="swarm-agents">
      {filtering && (
        <div className="panel-search">
          <Search size={15} strokeWidth={1.6} aria-hidden="true" />
          <input
            type="text"
            role="searchbox"
            placeholder="Find an agent"
            aria-label="Find an agent"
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
      )}
      <div className="swarm-scroll" onKeyDown={(e) => moveFocus(e, '.swarm-row')}>
        {GROUPS.map(([group, label]) => {
          const list = shown.filter((w) => groupOf(w) === group);
          if (list.length === 0) return null;
          return (
            <section key={group} aria-label={label}>
              <h3>
                {label} <small>{list.length}</small>
              </h3>
              <ul>
                {list.map((w) => {
                  const key = keyOf(w);
                  const line = agentLine(w);
                  const facts = [
                    w.role.toLowerCase() !== w.name.toLowerCase() && w.role,
                    w.model,
                    mixed && (w.source === 'swarm' ? '/swarm' : '/cswarm'),
                  ].filter(Boolean);
                  return (
                    <li key={key} className={key === selected ? 'is-open' : ''}>
                      <button
                        type="button"
                        className="swarm-row"
                        aria-current={key === selected || undefined}
                        onClick={() => onOpen(w)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setMenu({ key, anchor: { x: e.clientX, top: e.clientY, bottom: e.clientY, align: 'start' } });
                        }}
                      >
                        <StatusBall worker={w} />
                        <span className="swarm-name">{w.name}</span>
                        <span className="swarm-side">
                          {busy.has(key) ? 'Stopping…' : <Elapsed worker={w} />}
                        </span>
                        {line && (
                          <span className={`swarm-line${w.status === 'error' ? ' is-bad' : ''}`} title={line}>
                            {line}
                          </span>
                        )}
                        {facts.length > 0 && <span className="swarm-facts">{facts.join(', ')}</span>}
                        {group === 'closed' && w.status !== 'done' && (
                          <span className="sr-only">{statusText(w)}</span>
                        )}
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`Actions for ${w.name}`}
                        aria-haspopup="menu"
                        onClick={(e) => {
                          const r = e.currentTarget.getBoundingClientRect();
                          setMenu({ key, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                        }}
                      >
                        <MoreHorizontal size={16} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
        {shown.length === 0 && (
          <p className="panel-hint">
            {needle ? `No agent matches “${query.trim()}”.` : 'No agents yet. Start one, or let the main agent do it.'}
          </p>
        )}
      </div>
      {menu && menuWorker && (
        <AgentMenu
          worker={menuWorker}
          anchor={menu.anchor}
          busy={busy.has(menu.key)}
          onClose={() => setMenu(null)}
          onStop={onStop}
          onRunAgain={onRunAgain}
          onNotify={onNotify}
        />
      )}
    </div>
  );
}
