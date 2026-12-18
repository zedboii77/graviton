import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Brain,
  Check,
  Eye,
  EyeOff,
  Image as ImageIcon,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type { OpenAiModelConfig, ReasoningEffort } from '@graviton/shared';
import { api } from '../lib/api';
import { formatTokens } from '../lib/format';
import { ModelIcon } from './ModelIcon';
import { handleTablistKeyDown } from './settings/SettingsPrimitives';

const CONTEXT_PRESETS: Array<{ label: string; value: number }> = [
  { label: '32K', value: 32_768 },
  { label: '64K', value: 65_536 },
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '256K', value: 256_000 },
  { label: '1M', value: 1_048_576 },
];

const EFFORT_CHOICES: Array<{ id: ReasoningEffort; label: string }> = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra' },
  { id: 'max', label: 'Max' },
];

type FilterMode = 'all' | 'visible' | 'hidden';
const FILTER_MODES: readonly FilterMode[] = ['all', 'visible', 'hidden'];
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
  apiKeyDraft: string;
  catalog: OpenAiModelConfig[];
  defaultModel: string;
  fastModel: string;
  lastFetchedAt?: number;
  busy?: boolean;
  fetching?: boolean;
  onRequestFetch?: () => Promise<void>;
  onChangeCatalog: (
    next: OpenAiModelConfig[] | ((prev: OpenAiModelConfig[]) => OpenAiModelConfig[]),
  ) => void;
  onChangeDefaultModel: (modelId: string) => void;
  onChangeFastModel: (modelId: string) => void;
  onFetched?: (info: { total: number; added: number; fetchedAt: number }) => void;
  onError?: (message: string) => void;
}

export function OpenAiModelManager({
  baseUrl,
  apiKeyDraft,
  catalog,
  defaultModel,
  fastModel,
  lastFetchedAt,
  busy,
  fetching: externalFetching,
  onRequestFetch,
  onChangeCatalog,
  onChangeDefaultModel,
  onChangeFastModel,
  onFetched,
  onError,
}: OpenAiModelManagerProps) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<FilterMode>('all');
  const [displayLimit, setDisplayLimit] = useState(INITIAL_MODEL_PAGE);
  const [localFetching, setLocalFetching] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [newModelId, setNewModelId] = useState('');
  const [newModelCtx, setNewModelCtx] = useState('');
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const defaultModelRef = useRef(defaultModel);
  defaultModelRef.current = defaultModel;
  const fetching = externalFetching ?? localFetching;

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

  const handleFetch = async () => {
    if (onRequestFetch) {
      await onRequestFetch();
      return;
    }
    const trimmedUrl = baseUrl.trim();
    if (!trimmedUrl) return;
    setLocalFetching(true);
    try {
      const res = await api.discoverOpenAiModels({
        baseUrl: trimmedUrl,
        ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
      });
      const { merged, addedCount } = mergeDiscoveredCatalog(catalogRef.current, res.catalog);
      onChangeCatalog(merged);
      if (!defaultModelRef.current.trim() && merged.length > 0) {
        const firstVisible = merged.find((m) => m.visible);
        if (firstVisible) onChangeDefaultModel(firstVisible.id);
      }
      onFetched?.({ total: res.catalog.length, added: addedCount, fetchedAt: res.fetchedAt });
    } catch (err) {
      onError?.(err instanceof Error ? err.message : 'Failed to fetch models from provider');
    } finally {
      setLocalFetching(false);
    }
  };

  const handleAddManual = () => {
    const id = newModelId.trim();
    if (!id) return;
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

  const setFilteredVisibility = (visible: boolean) => {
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

  return (
    <div className="oai-manager">
      <div className="oai-manager-head">
        <div className="oai-manager-stats">
          <strong>Model catalog</strong>
          <span className="oai-manager-counts">
            {visibleCount} visible · {catalog.length} total
          </span>
          {lastFetchedAt && (
            <span className="oai-manager-fetched" title={new Date(lastFetchedAt).toLocaleString()}>
              Synced {new Date(lastFetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
            </span>
          )}
        </div>
        <button
          type="button"
          className="btn btn-ghost xs"
          disabled={busy || fetching || !baseUrl.trim()}
          onClick={() => void handleFetch()}
          title="Fetch available models, context windows, and capabilities from /models"
        >
          <RefreshCw size={13} className={fetching ? 'spin' : ''} />
          <span>{fetching ? 'Fetching…' : 'Fetch /models'}</span>
        </button>
      </div>

      {/* Add custom model row */}
      <div className="oai-add-row">
        <span className="oai-add-preview" aria-hidden="true">
          <ModelIcon model={newModelId} size={16} />
        </span>
        <input
          type="text"
          className="field-input oai-add-id"
          placeholder="Add model ID (e.g. deepseek-v4.1-flash-sg, gpt-4.1)"
          aria-label="Add custom model ID"
          value={newModelId}
          disabled={busy}
          onChange={(e) => setNewModelId(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleAddManual();
            }
          }}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <input
          type="text"
          className="field-input oai-add-ctx"
          placeholder="Context (e.g. 128K)"
          aria-label="Context window tokens"
          value={newModelCtx}
          disabled={busy}
          onChange={(e) => setNewModelCtx(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleAddManual();
            }
          }}
          autoComplete="off"
          spellCheck={false}
        />
        <button
          type="button"
          className="btn btn-ghost"
          disabled={busy || !newModelId.trim()}
          onClick={handleAddManual}
        >
          <Plus size={14} />
          <span>Add</span>
        </button>
      </div>

      {/* Search & visibility filters */}
      {catalog.length > 0 && (
        <div className="oai-manager-toolbar">
          <div className="oai-manager-search">
            <Search size={13} />
            <input
              type="text"
              className="field-input"
              placeholder="Filter models by ID, label, or owner…"
              aria-label="Filter OpenAI-compatible models"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                }
              }}
            />
            {search && (
              <button
                type="button"
                className="icon-btn xs"
                aria-label="Clear filter"
                onClick={() => setSearch('')}
              >
                <X size={12} />
              </button>
            )}
          </div>

          <div className="oai-manager-filters">
            <div
              className="oai-filter-pills"
              role="tablist"
              aria-label="Model visibility filter"
              onKeyDown={(e) =>
                handleTablistKeyDown(e, FILTER_MODES, filter, (next) => {
                  setFilter(next);
                  setDisplayLimit(INITIAL_MODEL_PAGE);
                })
              }
            >
              {(
                [
                  { id: 'all', label: `All (${catalog.length})` },
                  { id: 'visible', label: `Visible (${visibleCount})` },
                  { id: 'hidden', label: `Hidden (${hiddenCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  id={`oai-filter-tab-${tab.id}`}
                  type="button"
                  role="tab"
                  aria-selected={filter === tab.id}
                  aria-controls="oai-model-list-panel"
                  tabIndex={filter === tab.id ? 0 : -1}
                  className={`oai-filter-pill${filter === tab.id ? ' active' : ''}`}
                  onClick={() => {
                    setFilter(tab.id);
                    setDisplayLimit(INITIAL_MODEL_PAGE);
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {filtered.length > 0 && (
              <div className="oai-bulk-actions">
                <button
                  type="button"
                  className="btn btn-ghost xs"
                  disabled={busy || filtered.every((m) => m.visible)}
                  onClick={() => setFilteredVisibility(true)}
                  title="Show all matching models in the Composer model picker"
                >
                  Show all
                </button>
                <button
                  type="button"
                  className="btn btn-ghost xs"
                  disabled={busy || filtered.every((m) => !m.visible)}
                  onClick={() => setFilteredVisibility(false)}
                  title="Hide all matching models from the Composer model picker"
                >
                  Hide all
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Model list */}
      {catalog.length === 0 ? (
        <div className="oai-empty">
          No models configured yet. Click <strong>Fetch /models</strong> to auto-discover models from your endpoint, or add a model ID above.
        </div>
      ) : filtered.length === 0 ? (
        <div className="oai-empty">No models match the current filter.</div>
      ) : (
        <>
        <ul
          id="oai-model-list-panel"
          role="tabpanel"
          aria-labelledby={`oai-filter-tab-${filter}`}
          className="oai-model-list"
          aria-label="Managed OpenAI-compatible models"
        >
          {filtered.slice(0, displayLimit).map((m) => {
            const isDefault = defaultModel === m.id;
            const isFast = fastModel === m.id;
            const isEditing = editingId === m.id;
            const ctx = m.contextWindow ?? 128_000;
            const ctxPrefix = m.contextWindowSource === 'estimated' ? '~' : '';
            const ctxTitle =
              m.contextWindowSource === 'provider'
                ? `${ctx.toLocaleString()} tokens (from provider /models)`
                : m.contextWindowSource === 'custom'
                  ? `${ctx.toLocaleString()} tokens (custom)`
                  : `~${ctx.toLocaleString()} tokens (estimated)`;

            return (
              <li
                key={m.id}
                className={`oai-model-item${m.visible ? ' visible' : ' hidden'}${isEditing ? ' editing' : ''}`}
              >
                <div className="oai-model-item-main">
                  <button
                    type="button"
                    className={`oai-vis-btn${m.visible ? ' on' : ''}`}
                    aria-pressed={m.visible}
                    aria-label={m.visible ? `Hide ${m.id} from model picker` : `Show ${m.id} in model picker`}
                    title={m.visible ? 'Visible in model picker (click to hide)' : 'Hidden from model picker (click to show)'}
                    disabled={busy}
                    onClick={() => toggleVisible(m.id)}
                  >
                    {m.visible ? <Eye size={14} /> : <EyeOff size={14} />}
                  </button>

                  <div className="oai-model-item-info">
                    <div className="oai-model-item-top">
                      <ModelIcon
                        model={m.id}
                        label={m.label}
                        provider={m.ownedBy}
                        size={14}
                        title={m.label || m.id}
                      />
                      <span className="oai-model-item-label" title={m.id}>
                        {m.label || m.id}
                      </span>
                      {isDefault && <span className="badge badge-ok">Default</span>}
                      {isFast && <span className="badge">Fast</span>}
                      {m.ownedBy && <span className="oai-model-owner">{m.ownedBy}</span>}
                    </div>
                    <div className="oai-model-item-sub">
                      {m.label && m.label !== m.id && (
                        <code className="oai-model-raw-id">{m.id}</code>
                      )}
                      <span className="oai-model-ctx-pill" title={ctxTitle}>
                        {ctxPrefix}
                        {formatTokens(ctx)} ctx
                      </span>
                      {m.maxOutputTokens && (
                        <span className="oai-model-meta-pill" title={`Max output: ${m.maxOutputTokens.toLocaleString()} tokens`}>
                          {formatTokens(m.maxOutputTokens)} out
                        </span>
                      )}
                      {m.capabilities?.reasoning && (
                        <span className="oai-cap-pill" title="Reasoning / thinking">
                          <Brain size={11} />
                          <span>Reasoning</span>
                        </span>
                      )}
                      {m.capabilities?.vision && (
                        <span className="oai-cap-pill" title="Vision / image inputs">
                          <ImageIcon size={11} />
                          <span>Vision</span>
                        </span>
                      )}
                      {m.capabilities?.tools && (
                        <span className="oai-cap-pill" title="Tool / function calling">
                          <Wrench size={11} />
                          <span>Tools</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="oai-model-item-actions">
                    <button
                      type="button"
                      className={`icon-btn xs${isDefault ? ' active' : ''}`}
                      title={isDefault ? 'Default OpenAI model' : 'Set as default OpenAI model'}
                      aria-label={`Set ${m.id} as default model`}
                      disabled={busy}
                      onClick={() => {
                        onChangeDefaultModel(m.id);
                        if (!m.visible) toggleVisible(m.id);
                      }}
                    >
                      <Star size={13} className={isDefault ? 'star-filled' : ''} />
                    </button>
                    <button
                      type="button"
                      className={`icon-btn xs${isEditing ? ' active' : ''}`}
                      title="Edit model metadata (context window, capabilities, label)"
                      aria-label={`Edit ${m.id}`}
                      aria-expanded={isEditing}
                      disabled={busy}
                      onClick={() => setEditingId(isEditing ? null : m.id)}
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn xs danger"
                      title={`Remove ${m.id}`}
                      aria-label={`Remove ${m.id}`}
                      disabled={busy}
                      onClick={() => removeModel(m.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <OpenAiModelEditor
                    key={m.id}
                    model={m}
                    isFast={isFast}
                    onUpdate={(updater) => updateModel(m.id, updater)}
                    onToggleEffort={(eff) => toggleEffort(m, eff)}
                    onToggleFast={() => onChangeFastModel(isFast ? '' : m.id)}
                    onClose={() => setEditingId(null)}
                  />
                )}
              </li>
            );
          })}
        </ul>
        {filtered.length > displayLimit && (
          <div className="oai-show-more">
            <button
              type="button"
              className="btn btn-ghost xs"
              onClick={() => setDisplayLimit((n) => n + INITIAL_MODEL_PAGE)}
            >
              Show {Math.min(INITIAL_MODEL_PAGE, filtered.length - displayLimit)} more ({filtered.length - displayLimit} remaining)
            </button>
            <button
              type="button"
              className="btn btn-ghost xs"
              onClick={() => setDisplayLimit(filtered.length)}
            >
              Show all ({filtered.length})
            </button>
          </div>
        )}
        </>
      )}
    </div>
  );
}

interface OpenAiModelEditorProps {
  model: OpenAiModelConfig;
  isFast: boolean;
  onUpdate: (updater: (cur: OpenAiModelConfig) => OpenAiModelConfig) => void;
  onToggleEffort: (eff: ReasoningEffort) => void;
  onToggleFast: () => void;
  onClose: () => void;
}

function OpenAiModelEditor({
  model: m,
  isFast,
  onUpdate,
  onToggleEffort,
  onToggleFast,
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

  return (
    <div className="oai-model-editor">
      <div className="oai-editor-grid">
        <label className="oai-editor-field">
          <span>Display label</span>
          <input
            type="text"
            className="field-input"
            placeholder={m.id}
            value={m.label ?? ''}
            onChange={(e) =>
              onUpdate((cur) => ({
                ...cur,
                label: e.target.value || undefined,
              }))
            }
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                onClose();
              }
            }}
          />
        </label>
        <label className="oai-editor-field">
          <span>Context window (tokens)</span>
          <input
            type="text"
            className="field-input"
            placeholder="e.g. 128000 or 200K"
            title="Enter token count (256–100M) or shorthand like 128K, 200K, 1M"
            aria-invalid={ctxInvalid || undefined}
            value={ctxDraft}
            autoComplete="off"
            spellCheck={false}
            onFocus={() => {
              ctxFocusedRef.current = true;
            }}
            onBlur={() => {
              ctxFocusedRef.current = false;
              handleCtxCommit();
            }}
            onChange={(e) => handleCtxChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleCtxCommit();
              }
            }}
          />
        </label>
        <label className="oai-editor-field">
          <span>Max output tokens (optional)</span>
          <input
            type="text"
            className="field-input"
            placeholder="Provider default (e.g. 16K)"
            title="Enter token count (1–10M) or shorthand like 8K, 16K, 64K"
            aria-invalid={maxOutInvalid || undefined}
            value={maxOutDraft}
            autoComplete="off"
            spellCheck={false}
            onFocus={() => {
              maxOutFocusedRef.current = true;
            }}
            onBlur={() => {
              maxOutFocusedRef.current = false;
              handleMaxOutCommit();
            }}
            onChange={(e) => handleMaxOutChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleMaxOutCommit();
              }
            }}
          />
        </label>
      </div>

      <div className="oai-ctx-presets">
        <span className="oai-editor-label">Quick context:</span>
        {CONTEXT_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            className={`btn btn-ghost xs${m.contextWindow === preset.value ? ' active' : ''}`}
            onClick={() => {
              setCtxDraft(String(preset.value));
              onUpdate((cur) => ({
                ...cur,
                contextWindow: preset.value,
                contextWindowSource: 'custom',
              }));
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <div className="oai-editor-caps">
        <span className="oai-editor-label">Capabilities:</span>
        <label className="oai-cap-check">
          <input
            type="checkbox"
            checked={Boolean(m.capabilities?.reasoning)}
            onChange={(e) => {
              const on = e.target.checked;
              onUpdate((cur) => ({
                ...cur,
                capabilities: { ...(cur.capabilities ?? {}), reasoning: on },
                efforts: on
                  ? cur.efforts && cur.efforts.length > 0
                    ? cur.efforts
                    : ['low', 'medium', 'high']
                  : [],
              }));
            }}
          />
          <span>Reasoning</span>
        </label>
        <label className="oai-cap-check">
          <input
            type="checkbox"
            checked={Boolean(m.capabilities?.vision)}
            onChange={(e) =>
              onUpdate((cur) => ({
                ...cur,
                capabilities: { ...(cur.capabilities ?? {}), vision: e.target.checked },
              }))
            }
          />
          <span>Vision</span>
        </label>
        <label className="oai-cap-check">
          <input
            type="checkbox"
            checked={m.capabilities?.tools !== false}
            onChange={(e) =>
              onUpdate((cur) => ({
                ...cur,
                capabilities: { ...(cur.capabilities ?? {}), tools: e.target.checked },
              }))
            }
          />
          <span>Tools</span>
        </label>
      </div>

      <div className="oai-editor-efforts">
        <span className="oai-editor-label">Reasoning efforts:</span>
        <div className="oai-effort-chips">
          {EFFORT_CHOICES.map((opt) => {
            const active = (m.efforts ?? []).includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                className={`btn btn-ghost xs${active ? ' active' : ''}`}
                onClick={() => onToggleEffort(opt.id)}
              >
                {active && <Check size={11} />}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
        {(m.efforts?.length ?? 0) > 1 && (
          <label className="oai-default-effort">
            <span className="oai-editor-label">Default:</span>
            <select
              className="field-select oai-default-effort-select"
              aria-label={`Default reasoning effort for ${m.id}`}
              value={
                m.defaultEffort && m.efforts?.includes(m.defaultEffort)
                  ? m.defaultEffort
                  : (m.efforts?.[0] ?? 'medium')
              }
              onChange={(e) =>
                onUpdate((cur) => ({
                  ...cur,
                  defaultEffort: e.target.value as ReasoningEffort,
                }))
              }
            >
              {(m.efforts ?? []).map((eff) => {
                const label = EFFORT_CHOICES.find((c) => c.id === eff)?.label ?? eff;
                return (
                  <option key={eff} value={eff}>
                    {label}
                  </option>
                );
              })}
            </select>
          </label>
        )}
      </div>

      <label className="oai-editor-field">
        <span>Description (optional)</span>
        <input
          type="text"
          className="field-input"
          placeholder="Short note shown in model picker / command palette"
          value={m.description ?? ''}
          onChange={(e) =>
            onUpdate((cur) => ({
              ...cur,
              description: e.target.value || undefined,
            }))
          }
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onClose();
            }
          }}
        />
      </label>

      <div className="oai-editor-foot">
        <button
          type="button"
          className="btn btn-ghost xs"
          onClick={onToggleFast}
        >
          {isFast ? 'Unset fast/title model' : 'Use as fast/title model'}
        </button>
        <button
          type="button"
          className="btn btn-primary xs"
          onClick={onClose}
        >
          Done
        </button>
      </div>
    </div>
  );
}
