import { useEffect, useMemo, useRef, useState } from 'react';
import { MoreHorizontal, Pencil, Search, Star, Trash2, X, Zap } from 'lucide-react';
import type { OpenAiModelConfig, ReasoningEffort } from '@graviton/shared';
import { formatRelativeTime, formatTokens } from '../lib/format';
import { ModelIcon } from './ModelIcon';
import { Field } from './PanelField';
import { SettingsChoice } from './settings/SettingsPrimitives';
import { Menu, MenuItem, type MenuAnchor } from './sidebar/Menu';

const EFFORT_CHOICES: Array<{ id: ReasoningEffort; label: string }> = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Very high' },
  { id: 'max', label: 'Maximum' },
];

type FilterMode = 'all' | 'visible' | 'hidden';
const INITIAL_MODEL_PAGE = 50;

function parseTokenCount(raw: string, min = 256, max = 100_000_000): number | undefined {
  const clean = raw.trim().toLowerCase().replace(/[\s,_]/g, '');
  if (!clean) return undefined;
  const match = clean.match(/^(\d+(?:\.\d+)?)([km])?$/);
  if (!match) return undefined;
  const num = Number.parseFloat(match[1]);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const mult = match[2] === 'm' ? 1_000_000 : match[2] === 'k' ? 1_000 : 1;
  const total = Math.round(num * mult);
  return total >= min && total <= max ? total : undefined;
}

export function mergeDiscoveredCatalog(
  existing: OpenAiModelConfig[],
  fetched: OpenAiModelConfig[],
): { merged: OpenAiModelConfig[]; addedCount: number } {
  const hadExisting = existing.length > 0;
  const autoShowNew = !hadExisting && fetched.length <= 12;
  const fetchedById = new Map(fetched.map((m) => [m.id, m]));
  const out: OpenAiModelConfig[] = [];
  const seen = new Set<string>();

  for (const cur of existing) {
    seen.add(cur.id);
    const live = fetchedById.get(cur.id);
    if (!live) {
      out.push(cur);
      continue;
    }
    const keepCustomCtx = cur.contextWindowSource === 'custom' && cur.contextWindow !== undefined;
    const contextWindow = keepCustomCtx
      ? cur.contextWindow
      : live.contextWindowSource === 'provider'
        ? live.contextWindow
        : (cur.contextWindow ?? live.contextWindow);
    const contextWindowSource = keepCustomCtx
      ? 'custom'
      : live.contextWindowSource === 'provider'
        ? 'provider'
        : (cur.contextWindowSource ?? live.contextWindowSource);

    out.push({
      ...live,
      ...cur,
      id: cur.id,
      visible: cur.visible,
      ...(cur.label ? { label: cur.label } : live.label ? { label: live.label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(contextWindowSource ? { contextWindowSource } : {}),
      ...(cur.maxOutputTokens !== undefined
        ? { maxOutputTokens: cur.maxOutputTokens }
        : live.maxOutputTokens !== undefined
          ? { maxOutputTokens: live.maxOutputTokens }
          : {}),
      capabilities: {
        ...(live.capabilities ?? {}),
        ...(cur.capabilities ?? {}),
      },
      efforts: cur.efforts !== undefined ? cur.efforts : live.efforts,
      defaultEffort: cur.defaultEffort ?? live.defaultEffort,
      source: cur.source ?? 'fetched',
    });
  }

  let addedCount = 0;
  for (const live of fetched) {
    if (seen.has(live.id)) continue;
    seen.add(live.id);
    addedCount += 1;
    out.push({
      ...live,
      visible: autoShowNew,
      source: 'fetched',
    });
  }

  return { merged: out, addedCount };
}

export interface OpenAiModelManagerProps {
  baseUrl: string;
  catalog: OpenAiModelConfig[];
  defaultModel: string;
  fastModel: string;
  lastFetchedAt?: number;
  busy?: boolean;
  fetching?: boolean;
  onRequestFetch: () => Promise<void>;
  onChangeCatalog: (
    next: OpenAiModelConfig[] | ((prev: OpenAiModelConfig[]) => OpenAiModelConfig[]),
  ) => void;
  onChangeDefaultModel: (modelId: string) => void;
  onChangeFastModel: (modelId: string) => void;
}

export function OpenAiModelManager({
  baseUrl,
  catalog,
  defaultModel,
  fastModel,
  lastFetchedAt,
  busy,
  fetching,
  onRequestFetch,
  onChangeCatalog,
  onChangeDefaultModel,
  onChangeFastModel,
}: OpenAiModelManagerProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [displayLimit, setDisplayLimit] = useState(INITIAL_MODEL_PAGE);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [newModelId, setNewModelId] = useState('');
  const [newModelCtx, setNewModelCtx] = useState('');
  const [menu, setMenu] = useState<{ id: string; anchor: MenuAnchor } | null>(null);

  const visibleCount = useMemo(
    () => catalog.filter((m) => m.visible).length,
    [catalog],
  );
  const hiddenCount = catalog.length - visibleCount;

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((m) => {
      if (filter === 'visible' && !m.visible) return false;
      if (filter === 'hidden' && m.visible) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        (m.label?.toLowerCase().includes(q) ?? false) ||
        (m.ownedBy?.toLowerCase().includes(q) ?? false) ||
        (m.description?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [catalog, search, filter]);

  const ctxInvalid = newModelCtx.trim().length > 0 && parseTokenCount(newModelCtx) === undefined;

  const handleAddManual = () => {
    const id = newModelId.trim();
    if (!id || ctxInvalid) return;
    const existing = catalog.find((m) => m.id === id);
    if (existing) {
      onChangeCatalog(catalog.map((m) => (m.id === id ? { ...m, visible: true } : m)));
      if (!defaultModel.trim()) onChangeDefaultModel(id);
      setNewModelId('');
      setNewModelCtx('');
      return;
    }
    const parsedCtx = parseTokenCount(newModelCtx);
    const entry: OpenAiModelConfig = {
      id,
      visible: true,
      ...(parsedCtx
        ? { contextWindow: parsedCtx, contextWindowSource: 'custom' as const }
        : { contextWindow: 128_000, contextWindowSource: 'estimated' as const }),
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      capabilities: { tools: true, reasoning: true, vision: false },
      source: 'manual',
    };
    onChangeCatalog([entry, ...catalog]);
    if (!defaultModel.trim()) onChangeDefaultModel(id);
    setNewModelId('');
    setNewModelCtx('');
  };

  const updateModel = (id: string, updater: (cur: OpenAiModelConfig) => OpenAiModelConfig) => {
    onChangeCatalog(catalog.map((m) => (m.id === id ? updater(m) : m)));
  };

  const toggleVisible = (id: string) => {
    const target = catalog.find((m) => m.id === id);
    const nextVisible = target ? !target.visible : true;
    const nextCatalog = catalog.map((m) => (m.id === id ? { ...m, visible: nextVisible } : m));
    onChangeCatalog(nextCatalog);
    if (!nextVisible && defaultModel === id) {
      const nextDefault = nextCatalog.find((m) => m.visible)?.id ?? '';
      if (nextDefault) onChangeDefaultModel(nextDefault);
    } else if (nextVisible && !defaultModel.trim()) {
      onChangeDefaultModel(id);
    }
  };

  const setAllShown = (visible: boolean) => {
    const targetIds = new Set(filtered.map((m) => m.id));
    onChangeCatalog(
      catalog.map((m) => (targetIds.has(m.id) ? { ...m, visible } : m)),
    );
  };

  const removeModel = (id: string) => {
    const next = catalog.filter((m) => m.id !== id);
    onChangeCatalog(next);
    if (editingId === id) setEditingId(null);
    if (defaultModel === id) {
      const nextDefault = next.find((m) => m.visible)?.id ?? next[0]?.id ?? '';
      onChangeDefaultModel(nextDefault);
    }
    if (fastModel === id) {
      onChangeFastModel('');
    }
  };

  const toggleEffort = (m: OpenAiModelConfig, eff: ReasoningEffort) => {
    const current = m.efforts ?? [];
    const exists = current.includes(eff);
    const next = exists
      ? current.filter((e) => e !== eff)
      : EFFORT_CHOICES.map((c) => c.id).filter((e) => e === eff || current.includes(e));
    const nextDefault =
      m.defaultEffort && next.includes(m.defaultEffort)
        ? m.defaultEffort
        : next.includes('medium')
          ? 'medium'
          : next[0] ?? 'medium';
    updateModel(m.id, (cur) => ({
      ...cur,
      efforts: next,
      defaultEffort: nextDefault,
      capabilities: {
        ...(cur.capabilities ?? {}),
        reasoning: next.length > 0,
      },
    }));
  };

  const enterAdds = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    handleAddManual();
  };
  const menuModel = menu && catalog.find((m) => m.id === menu.id);
  const choose = (action: () => void) => () => {
    setMenu(null);
    action();
  };

  return (
    <div className="settings-models">
      <div className="settings-bar">
        <span>
          {catalog.length === 0
            ? 'No models yet'
            : `${visibleCount} of ${catalog.length} shown in the model picker`}
          {lastFetchedAt ? `, list from ${formatRelativeTime(lastFetchedAt)}` : ''}
        </span>
        <button type="button" className="btn btn-ghost" disabled={busy || fetching || !baseUrl.trim()} onClick={() => void onRequestFetch()}>
          {fetching ? 'Loading…' : catalog.length === 0 ? 'Get the list' : 'Refresh'}
        </button>
      </div>

      {catalog.length > 0 && (
        <div className="settings-bar">
          <div className="panel-search">
            <Search size={15} strokeWidth={1.6} aria-hidden="true" />
            <input
              type="text"
              role="searchbox"
              placeholder="Find a model"
              aria-label="Find a model"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setDisplayLimit(INITIAL_MODEL_PAGE);
              }}
              onKeyDown={(e) => {
                // Inside the page's form: Enter must not save it.
                if (e.key === 'Enter') e.preventDefault();
                if (e.key === 'Escape' && search) {
                  e.preventDefault();
                  e.stopPropagation();
                  setSearch('');
                }
              }}
            />
            {search && (
              <button type="button" aria-label="Clear search" onClick={() => setSearch('')}>
                <X size={15} />
              </button>
            )}
          </div>
          <SettingsChoice<FilterMode>
            label="Which models"
            value={filter}
            options={[
              ['all', 'All'],
              ['visible', `Shown ${visibleCount}`],
              ['hidden', `Hidden ${hiddenCount}`],
            ]}
            onChange={(next) => {
              setFilter(next);
              setDisplayLimit(INITIAL_MODEL_PAGE);
            }}
          />
        </div>
      )}

      <ul className="settings-list" aria-label="Models">
        {filtered.slice(0, displayLimit).map((m) => {
          const isEditing = editingId === m.id;
          const name = m.label || m.id;
          const ctx = m.contextWindow ?? 128_000;
          const facts = [
            m.label && m.label !== m.id && m.id,
            `${m.contextWindowSource === 'estimated' ? 'about ' : ''}${formatTokens(ctx)} context`,
            m.capabilities?.vision && 'images',
            m.capabilities?.reasoning && 'reasoning',
            m.capabilities?.tools === false && 'no tools',
          ].filter(Boolean);
          return (
            <li key={m.id} className={isEditing ? 'is-editing' : undefined}>
              <ModelIcon model={m.id} label={m.label} provider={m.ownedBy} size={17} />
              <div className={m.visible ? undefined : 'is-off'}>
                <strong title={m.id}>{name}</strong>
                {defaultModel === m.id && <span className="panel-tag is-on">Default</span>}
                {fastModel === m.id && <span className="panel-tag">Small jobs</span>}
                <span>{facts.join(', ')}</span>
              </div>
              <input
                type="checkbox"
                role="switch"
                className="gc-switch"
                checked={m.visible}
                disabled={busy}
                aria-label={`Show ${name}`}
                title={m.visible ? 'Shown in the model picker' : 'Hidden from the model picker'}
                onChange={() => toggleVisible(m.id)}
              />
              <button
                type="button"
                className="icon-btn"
                aria-label={`Actions for ${name}`}
                aria-haspopup="menu"
                disabled={busy}
                onClick={(e) => {
                  const r = e.currentTarget.getBoundingClientRect();
                  setMenu({ id: m.id, anchor: { x: r.right, top: r.top, bottom: r.bottom, align: 'end' } });
                }}
              >
                <MoreHorizontal size={16} />
              </button>
              {isEditing && (
                <OpenAiModelEditor
                  key={m.id}
                  model={m}
                  onUpdate={(updater) => updateModel(m.id, updater)}
                  onToggleEffort={(eff) => toggleEffort(m, eff)}
                  onClose={() => setEditingId(null)}
                />
              )}
            </li>
          );
        })}
        {filtered.length === 0 && (
          <li className="is-empty">
            {catalog.length > 0
              ? 'No model matches.'
              : baseUrl.trim()
                ? 'Get the list from the server, or add a model by its ID.'
                : 'Enter the server address under Connection first, or add a model by its ID.'}
          </li>
        )}
      </ul>

      {(filtered.length > displayLimit || filtered.length > 1) && (
        <div className="settings-bar">
          <span>
            {filtered.length > displayLimit && `${displayLimit} of ${filtered.length} listed`}
          </span>
          {filtered.length > displayLimit && (
            <button type="button" className="btn btn-ghost" onClick={() => setDisplayLimit((n) => n + INITIAL_MODEL_PAGE)}>
              List more
            </button>
          )}
          {/* These act on every match, listed or not */}
          <button type="button" className="btn btn-ghost" disabled={busy || filtered.every((m) => m.visible)} onClick={() => setAllShown(true)}>
            Show all {filtered.length}
          </button>
          <button type="button" className="btn btn-ghost" disabled={busy || filtered.every((m) => !m.visible)} onClick={() => setAllShown(false)}>
            Hide all {filtered.length}
          </button>
        </div>
      )}

      <div className="settings-row stacked">
        <div className="settings-row-text">
          <div className="settings-row-label">Add a model by its ID</div>
          {ctxInvalid && (
            <div className="settings-row-error" role="alert">
              Write the context size like 128K, 200000 or 1M.
            </div>
          )}
        </div>
        <div className="settings-inline">
          <input
            type="text"
            className="field-input"
            placeholder="deepseek-chat"
            aria-label="Model ID"
            value={newModelId}
            disabled={busy}
            onChange={(e) => setNewModelId(e.target.value)}
            onKeyDown={enterAdds}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
          <input
            type="text"
            className={`field-input settings-short${ctxInvalid ? ' is-invalid' : ''}`}
            placeholder="Context, 128K"
            aria-label="Context size"
            aria-invalid={ctxInvalid}
            value={newModelCtx}
            disabled={busy}
            onChange={(e) => setNewModelCtx(e.target.value)}
            onKeyDown={enterAdds}
            autoComplete="off"
            spellCheck={false}
          />
          <button type="button" className="btn btn-ghost" disabled={busy || !newModelId.trim() || ctxInvalid} onClick={handleAddManual}>
            Add
          </button>
        </div>
      </div>

      {menu && menuModel && (
        <Menu anchor={menu.anchor} title={menuModel.label || menuModel.id} onClose={() => setMenu(null)}>
          {defaultModel !== menuModel.id && (
            <MenuItem
              icon={<Star size={16} />}
              onSelect={choose(() => {
                if (!menuModel.visible) toggleVisible(menuModel.id);
                onChangeDefaultModel(menuModel.id);
              })}
            >
              Make it the default
            </MenuItem>
          )}
          <MenuItem
            icon={<Zap size={16} />}
            onSelect={choose(() => onChangeFastModel(fastModel === menuModel.id ? '' : menuModel.id))}
          >
            {fastModel === menuModel.id ? 'Stop using it for small jobs' : 'Use it for small jobs'}
          </MenuItem>
          <MenuItem icon={<Pencil size={16} />} onSelect={choose(() => setEditingId(menuModel.id))}>
            Edit
          </MenuItem>
          <MenuItem danger icon={<Trash2 size={16} />} onSelect={choose(() => removeModel(menuModel.id))}>
            Remove
          </MenuItem>
        </Menu>
      )}
    </div>
  );
}

interface OpenAiModelEditorProps {
  model: OpenAiModelConfig;
  onUpdate: (updater: (cur: OpenAiModelConfig) => OpenAiModelConfig) => void;
  onToggleEffort: (eff: ReasoningEffort) => void;
  onClose: () => void;
}

function OpenAiModelEditor({
  model: m,
  onUpdate,
  onToggleEffort,
  onClose,
}: OpenAiModelEditorProps) {
  const [ctxDraft, setCtxDraft] = useState(() =>
    m.contextWindow !== undefined ? String(m.contextWindow) : '',
  );
  const [maxOutDraft, setMaxOutDraft] = useState(() =>
    m.maxOutputTokens !== undefined ? String(m.maxOutputTokens) : '',
  );
  const ctxFocusedRef = useRef(false);
  const maxOutFocusedRef = useRef(false);

  useEffect(() => {
    if (!ctxFocusedRef.current) {
      setCtxDraft(m.contextWindow !== undefined ? String(m.contextWindow) : '');
    }
  }, [m.contextWindow]);

  useEffect(() => {
    if (!maxOutFocusedRef.current) {
      setMaxOutDraft(m.maxOutputTokens !== undefined ? String(m.maxOutputTokens) : '');
    }
  }, [m.maxOutputTokens]);

  const ctxTrimmed = ctxDraft.trim();
  const ctxParsed = parseTokenCount(ctxTrimmed, 256, 100_000_000);
  const ctxInvalid = ctxTrimmed.length > 0 && ctxParsed === undefined;

  const maxOutTrimmed = maxOutDraft.trim();
  const maxOutParsed = parseTokenCount(maxOutTrimmed, 1, 10_000_000);
  const maxOutInvalid = maxOutTrimmed.length > 0 && maxOutParsed === undefined;

  const handleCtxChange = (raw: string) => {
    setCtxDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      onUpdate((cur) => ({
        ...cur,
        contextWindow: undefined,
        contextWindowSource: 'estimated',
      }));
      return;
    }
    const parsed = parseTokenCount(trimmed, 256, 100_000_000);
    if (parsed !== undefined) {
      onUpdate((cur) => ({
        ...cur,
        contextWindow: parsed,
        contextWindowSource: 'custom',
      }));
    }
  };

  const handleCtxCommit = () => {
    const trimmed = ctxDraft.trim();
    if (!trimmed) {
      setCtxDraft('');
      return;
    }
    const parsed = parseTokenCount(trimmed, 256, 100_000_000);
    if (parsed !== undefined) {
      setCtxDraft(String(parsed));
      onUpdate((cur) => ({
        ...cur,
        contextWindow: parsed,
        contextWindowSource: 'custom',
      }));
    } else {
      setCtxDraft(m.contextWindow !== undefined ? String(m.contextWindow) : '');
    }
  };

  const handleMaxOutChange = (raw: string) => {
    setMaxOutDraft(raw);
    const trimmed = raw.trim();
    if (!trimmed) {
      onUpdate((cur) => ({ ...cur, maxOutputTokens: undefined }));
      return;
    }
    const parsed = parseTokenCount(trimmed, 1, 10_000_000);
    if (parsed !== undefined) {
      onUpdate((cur) => ({ ...cur, maxOutputTokens: parsed }));
    }
  };

  const handleMaxOutCommit = () => {
    const trimmed = maxOutDraft.trim();
    if (!trimmed) {
      setMaxOutDraft('');
      return;
    }
    const parsed = parseTokenCount(trimmed, 1, 10_000_000);
    if (parsed !== undefined) {
      setMaxOutDraft(String(parsed));
      onUpdate((cur) => ({ ...cur, maxOutputTokens: parsed }));
    } else {
      setMaxOutDraft(m.maxOutputTokens !== undefined ? String(m.maxOutputTokens) : '');
    }
  };

  const closeOnEnter = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    onClose();
  };
  const can = (key: 'reasoning' | 'vision' | 'tools', label: string, checked: boolean) => (
    <label>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => {
          const on = e.target.checked;
          onUpdate((cur) => ({
            ...cur,
            capabilities: { ...(cur.capabilities ?? {}), [key]: on },
            ...(key === 'reasoning' ? { efforts: on ? (cur.efforts?.length ? cur.efforts : ['low', 'medium', 'high']) : [] } : {}),
          }));
        }}
      />
      {label}
    </label>
  );

  return (
    <div className="settings-sheet is-grid">
      <Field label="Name" optional>
        {(id) => (
          <input
            id={id}
            type="text"
            className="field-input"
            autoFocus
            placeholder={m.id}
            value={m.label ?? ''}
            onChange={(e) => onUpdate((cur) => ({ ...cur, label: e.target.value || undefined }))}
            onKeyDown={closeOnEnter}
          />
        )}
      </Field>
      <Field label="Note" optional>
        {(id) => (
          <input
            id={id}
            type="text"
            className="field-input"
            placeholder="Shown in the model picker"
            value={m.description ?? ''}
            onChange={(e) => onUpdate((cur) => ({ ...cur, description: e.target.value || undefined }))}
            onKeyDown={closeOnEnter}
          />
        )}
      </Field>
      <Field label="Context size" hint={ctxInvalid ? <span className="is-bad">Write it like 128K, 200000 or 1M.</span> : 'In tokens, like 128K or 1M.'}>
        {(id) => (
          <input
            id={id}
            type="text"
            className={`field-input${ctxInvalid ? ' is-invalid' : ''}`}
            aria-invalid={ctxInvalid}
            value={ctxDraft}
            autoComplete="off"
            onFocus={() => {
              ctxFocusedRef.current = true;
            }}
            onBlur={() => {
              ctxFocusedRef.current = false;
              handleCtxCommit();
            }}
            onChange={(e) => handleCtxChange(e.target.value)}
            onKeyDown={closeOnEnter}
          />
        )}
      </Field>
      <Field
        label="Longest reply"
        optional
        hint={maxOutInvalid ? <span className="is-bad">Write it like 8K or 16000.</span> : 'In tokens.'}
      >
        {(id) => (
          <input
            id={id}
            type="text"
            className={`field-input${maxOutInvalid ? ' is-invalid' : ''}`}
            placeholder="The provider decides"
            aria-invalid={maxOutInvalid}
            value={maxOutDraft}
            autoComplete="off"
            onFocus={() => {
              maxOutFocusedRef.current = true;
            }}
            onBlur={() => {
              maxOutFocusedRef.current = false;
              handleMaxOutCommit();
            }}
            onChange={(e) => handleMaxOutChange(e.target.value)}
            onKeyDown={closeOnEnter}
          />
        )}
      </Field>
      <fieldset>
        <legend>It can</legend>
        {can('tools', 'Use tools', m.capabilities?.tools !== false)}
        {can('vision', 'See images', Boolean(m.capabilities?.vision))}
        {can('reasoning', 'Think longer', Boolean(m.capabilities?.reasoning))}
      </fieldset>
      {Boolean(m.capabilities?.reasoning) && (
        <>
          <fieldset>
            <legend>Efforts to offer</legend>
            {EFFORT_CHOICES.map((opt) => (
              <label key={opt.id}>
                <input type="checkbox" checked={(m.efforts ?? []).includes(opt.id)} onChange={() => onToggleEffort(opt.id)} />
                {opt.label}
              </label>
            ))}
          </fieldset>
          {(m.efforts?.length ?? 0) > 1 && (
            <Field label="Usual effort">
              {(id) => (
                <select
                  id={id}
                  className="field-select"
                  value={m.defaultEffort && m.efforts?.includes(m.defaultEffort) ? m.defaultEffort : (m.efforts?.[0] ?? 'medium')}
                  onChange={(e) => onUpdate((cur) => ({ ...cur, defaultEffort: e.target.value as ReasoningEffort }))}
                >
                  {(m.efforts ?? []).map((eff) => (
                    <option key={eff} value={eff}>
                      {EFFORT_CHOICES.find((c) => c.id === eff)?.label ?? eff}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
        </>
      )}
      <footer>
        <button type="button" className="btn btn-ghost" onClick={onClose}>
          Done
        </button>
      </footer>
    </div>
  );
}
