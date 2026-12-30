import { memo, useState, type Dispatch, type SetStateAction } from 'react';
import { AtSign, ChevronRight, Copy, FileDown, MoreHorizontal, Pencil, Plug, Plus, Search, Trash2, X } from 'lucide-react';
import type { SshAuthType, SshHost } from '@graviton/shared';
import { copyText } from '../lib/clipboard';
import { api } from '../lib/api';
import { formatRelativeTime } from '../lib/format';
import { ConfirmDialog } from './files/ConfirmDialog';
import { Menu, MenuItem, moveFocus, type MenuAnchor } from './sidebar/Menu';
import { SshHostForm, unfinishedHostId } from './ssh/SshHostForm';
import { SshImport } from './ssh/SshImport';

export interface SshHostsPanelProps {
  hosts: SshHost[];
  loading: boolean;
  onHostsChange: Dispatch<SetStateAction<SshHost[]>>;
  onMentionHost: (host: SshHost) => void;
  onConnectHost: (host: SshHost) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

const AUTH_LABELS: Record<SshAuthType, string> = {
  key: 'Private key',
  key_path: 'Key file',
  password: 'Password',
  agent: 'SSH agent',
};

const FILTER_FROM = 6;
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
const addressOf = (h: SshHost) => `${h.username}@${h.host}${h.port !== 22 ? `:${h.port}` : ''}`;

function statusOf(h: SshHost, testing: boolean): { tone: string; text: string } {
  if (testing) return { tone: 'busy', text: 'Testing…' };
  if (h.lastTestOk === undefined || h.lastTestedAt === undefined) return { tone: 'new', text: 'Not tested yet' };
  const when = formatRelativeTime(h.lastTestedAt);
  return h.lastTestOk
    ? { tone: 'ok', text: `Connected ${when}${h.lastTestLatencyMs !== undefined ? ` in ${h.lastTestLatencyMs} ms` : ''}` }
    : { tone: 'bad', text: `Could not connect (${when})` };
}

export const SshHostsPanel = memo(function SshHostsPanel({
  hosts,
  loading,
  onHostsChange,
  onMentionHost,
  onConnectHost,
  onNotify,
}: SshHostsPanelProps) {
  // Undefined: the list. Null: a new host. Otherwise the host being edited.
  const [editing, setEditing] = useState<string | null | undefined>(unfinishedHostId);
  const [importing, setImporting] = useState(false);
  const [query, setQuery] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [testing, setTesting] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<{ host: SshHost; anchor: MenuAnchor } | null>(null);
  const [deleting, setDeleting] = useState<SshHost | null>(null);

  const put = (host: SshHost) =>
    onHostsChange((list) =>
      list.some((h) => h.id === host.id) ? list.map((h) => (h.id === host.id ? host : h)) : [...list, host],
    );

  const test = async (host: SshHost) => {
    if (testing.has(host.id)) return;
    setTesting((set) => new Set(set).add(host.id));
    setOpenId(host.id);
    try {
      put((await api.testSshHost(host.id)).host);
    } catch (err) {
      onNotify(`${host.name} could not be tested: ${messageOf(err)}`, 'error');
    } finally {
      setTesting((set) => new Set([...set].filter((id) => id !== host.id)));
    }
  };

  const remove = async (host: SshHost) => {
    setDeleting(null);
    try {
      await api.deleteSshHost(host.id);
      onHostsChange((list) => list.filter((h) => h.id !== host.id));
    } catch (err) {
      onNotify(`${host.name} could not be deleted: ${messageOf(err)}`, 'error');
    }
  };

  const edited = editing ? hosts.find((h) => h.id === editing) : null;
  if (editing === null || edited) {
    return (
      <SshHostForm
        key={editing}
        host={edited ?? null}
        onClose={() => setEditing(undefined)}
        onSaved={(host) => {
          put(host);
          setEditing(undefined);
          // The next thing anyone wants to know is whether it works.
          void test(host);
        }}
      />
    );
  }
  if (importing) return <SshImport onImported={put} onClose={() => setImporting(false)} />;

  if (hosts.length === 0) {
    return (
      <div className="panel-empty">
        {loading ? (
          <span role="status">Loading hosts…</span>
        ) : (
          <>
            <strong>Let the agent work on your servers</strong>
            <span>
              Save a host once, then say “connect to prod-api”. Keys and passwords stay on the machine that runs Graviton;
              the agent never sees them.
            </span>
            <div className="ssh-empty-actions">
              <button type="button" className="btn btn-primary" onClick={() => setEditing(null)}>
                <Plus size={15} />
                Add a host
              </button>
              <button type="button" className="btn btn-ghost" onClick={() => setImporting(true)}>
                Import from ~/.ssh/config
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  const needle = query.trim().toLowerCase();
  const shown = hosts.filter((h) =>
    [h.name, h.host, h.username, h.notes ?? '', ...(h.tags ?? [])].some((v) => v.toLowerCase().includes(needle)),
  );
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };

  return (
    <div className="ssh">
      <div className="ssh-bar">
        {hosts.length >= FILTER_FROM ? (
          <div className="panel-search">
            <Search size={15} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              role="searchbox"
              placeholder="Find a host"
              aria-label="Find a host"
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
        ) : (
          <span>
            {hosts.length} host{hosts.length === 1 ? '' : 's'}
          </span>
        )}
        <button
          type="button"
          className="icon-btn"
          title="Import from ~/.ssh/config"
          aria-label="Import from ~/.ssh/config"
          onClick={() => setImporting(true)}
        >
          <FileDown size={16} strokeWidth={1.6} />
        </button>
        <button type="button" className="btn btn-ghost panel-new" onClick={() => setEditing(null)}>
          <Plus size={15} />
          Add
        </button>
      </div>

      <ul className="ssh-list" onKeyDown={(e) => moveFocus(e, '.ssh-row')}>
        {shown.map((h) => {
          const open = openId === h.id;
          const status = statusOf(h, testing.has(h.id));
          const facts: Array<[string, string | undefined]> = [
            ['Sign in', AUTH_LABELS[h.authType]],
            ['Folder', h.defaultDir],
            ['Through', h.jumpHost],
            ['Notes', h.notes],
          ];
          return (
            <li key={h.id} className={open ? 'is-open' : ''}>
              <div className="ssh-line">
                <button
                  type="button"
                  className="ssh-row"
                  aria-expanded={open}
                  onClick={() => setOpenId(open ? null : h.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ host: h, anchor: { x: e.clientX, top: e.clientY, bottom: e.clientY, align: 'start' } });
                  }}
                >
                  <ChevronRight size={13} strokeWidth={2} aria-hidden="true" />
                  <span className={`ssh-dot is-${status.tone}`} role="img" aria-label={status.text} title={status.text} />
                  <span className="ssh-name">{h.name}</span>
                  <span className="ssh-address-text">{addressOf(h)}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={`Actions for ${h.name}`}
                  aria-haspopup="menu"
                  onClick={(e) => {
                    const r = e.currentTarget.getBoundingClientRect();
                    setMenu({ host: h, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                  }}
                >
                  <MoreHorizontal size={16} />
                </button>
              </div>
              {open && (
                <div className="ssh-detail">
                  <p className={`ssh-status is-${status.tone}`} role="status">
                    {status.text}
                  </p>
                  {status.tone === 'bad' && h.lastTestError && <pre className="ssh-error">{h.lastTestError}</pre>}
                  <dl className="ctx-facts">
                    {facts.map(
                      ([label, value]) =>
                        value && (
                          <div key={label} style={{ display: 'contents' }}>
                            <dt>{label}</dt>
                            <dd>{value}</dd>
                          </div>
                        ),
                    )}
                  </dl>
                  {h.tags && h.tags.length > 0 && (
                    <p className="ssh-tags">
                      {h.tags.map((t) => (
                        <span key={t} className="panel-tag">
                          {t}
                        </span>
                      ))}
                    </p>
                  )}
                  <div className="ssh-actions">
                    <button type="button" className="btn btn-ink" onClick={() => onConnectHost(h)}>
                      Ask agent to connect
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={testing.has(h.id)}
                      onClick={() => void test(h)}
                    >
                      {testing.has(h.id) ? 'Testing…' : 'Test connection'}
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
        {shown.length === 0 && <li className="panel-hint">No host matches “{query.trim()}”.</li>}
      </ul>

      {menu && (
        <Menu anchor={menu.anchor} title={menu.host.name} onClose={() => setMenu(null)}>
          <MenuItem icon={<AtSign size={16} />} onSelect={choose(() => onMentionHost(menu.host))}>
            Mention in message
          </MenuItem>
          <MenuItem icon={<Plug size={16} />} onSelect={choose(() => void test(menu.host))}>
            Test connection
          </MenuItem>
          <MenuItem
            icon={<Copy size={16} />}
            onSelect={choose(() =>
              void copyText(addressOf(menu.host)).then(
                () => onNotify('Address copied'),
                () => onNotify('Copy failed', 'error'),
              ),
            )}
          >
            Copy address
          </MenuItem>
          <MenuItem icon={<Pencil size={16} />} onSelect={choose(() => setEditing(menu.host.id))}>
            Edit
          </MenuItem>
          <MenuItem danger icon={<Trash2 size={16} />} onSelect={choose(() => setDeleting(menu.host))}>
            Delete
          </MenuItem>
        </Menu>
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          message={<p>Its saved key or password is deleted too. The server itself is not affected.</p>}
          confirmLabel="Delete"
          danger
          onConfirm={() => void remove(deleting)}
          onCancel={() => setDeleting(null)}
        />
      )}
    </div>
  );
});
