import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  Cpu,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  Terminal,
  X,
} from 'lucide-react'
import {
  BUILTIN_ACP_AGENT_IDS,
  formatAcpModelDisplay,
  fuzzyMatchScore,
  type AgentExternalRuntimeConfig,
  type LlmProviderConfig,
  type ProviderModelOption,
  type ProviderModelsResponse,
} from '@superagent/shared'
import { useI18n } from '../i18n'

export interface ComposerTarget {
  providerKind: 'llm' | 'acp'
  providerId: string
  modelId: string
}

export interface ComposerModelPickerProps {
  rpc: {
    invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
    on?: <T = unknown>(event: string, handler: (payload: T) => void) => () => void
  }
  providers: LlmProviderConfig[]
  acpRuntimes: Array<{ id: string; config: AgentExternalRuntimeConfig }>
  value: ComposerTarget
  onChange: (next: ComposerTarget) => void
  onModelsLoaded?: (kind: 'llm' | 'acp', id: string, res: ProviderModelsResponse) => void
  onOpenSettings?: () => void
  onOpenChange?: (open: boolean) => void
  disabled?: boolean
}

type RailKey = `llm:${string}` | `acp:${string}`

interface SearchRow {
  key: string
  group: 'llm' | 'acp'
  providerKind: 'llm' | 'acp'
  providerId: string
  providerLabel: string
  modelId: string
  modelLabel: string
  enabled: boolean
}

function makeRailKey(kind: 'llm' | 'acp', id: string): RailKey {
  return `${kind}:${id}`
}

function parseRailKey(key: RailKey): { kind: 'llm' | 'acp'; id: string } {
  const idx = key.indexOf(':')
  return {
    kind: key.slice(0, idx) as 'llm' | 'acp',
    id: key.slice(idx + 1),
  }
}

function seedLlmModels(provider: LlmProviderConfig): ProviderModelOption[] {
  const out: ProviderModelOption[] = []
  const seen = new Set<string>()
  for (const m of provider.models ?? []) {
    const id = m.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: m.label || id })
  }
  if (provider.model && !seen.has(provider.model)) {
    out.unshift({ id: provider.model, label: provider.model })
  }
  return out
}

function sortAcpRuntimes(
  entries: Array<{ id: string; config: AgentExternalRuntimeConfig }>
): Array<{ id: string; config: AgentExternalRuntimeConfig }> {
  return [...entries].sort((a, b) => {
    const ai = BUILTIN_ACP_AGENT_IDS.indexOf(a.id as (typeof BUILTIN_ACP_AGENT_IDS)[number])
    const bi = BUILTIN_ACP_AGENT_IDS.indexOf(b.id as (typeof BUILTIN_ACP_AGENT_IDS)[number])
    if (ai >= 0 && bi >= 0) return ai - bi
    if (ai >= 0) return -1
    if (bi >= 0) return 1
    if (a.config.enabled !== b.config.enabled) return a.config.enabled ? -1 : 1
    return a.id.localeCompare(b.id)
  })
}

function formatSourceLabel(
  source: ProviderModelsResponse['source'] | undefined,
  catalogLabel: string
): string {
  if (source === 'endpoint') return 'API'
  if (source === 'acp') return 'ACP'
  return catalogLabel
}

export const ComposerModelPicker: React.FC<ComposerModelPickerProps> = ({
  rpc,
  providers,
  acpRuntimes,
  value,
  onChange,
  onModelsLoaded,
  onOpenSettings,
  onOpenChange,
  disabled = false,
}) => {
  const { l } = useI18n()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeRailKey, setActiveRailKey] = useState<RailKey>(
    makeRailKey(value.providerKind, value.providerId)
  )
  const [modelsCache, setModelsCache] = useState<Record<string, ProviderModelsResponse>>({})
  const [loadingKeys, setLoadingKeys] = useState<Record<string, boolean>>({})
  const [activeSearchIndex, setActiveSearchIndex] = useState(0)

  const rootRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const fetchedKeysRef = useRef<Set<string>>(new Set())
  const reqSeqRef = useRef<Record<string, number>>({})

  const enabledProviders = useMemo(
    () => providers.filter((p) => p.enabled !== false),
    [providers]
  )
  const enabledAcp = useMemo(
    () => sortAcpRuntimes(acpRuntimes).filter((a) => a.config.enabled),
    [acpRuntimes]
  )
  const hasAnyEnabled = enabledProviders.length > 0 || enabledAcp.length > 0

  const resolveInitialRailKey = useCallback((): RailKey => {
    const currentKey = makeRailKey(value.providerKind, value.providerId)
    const exists =
      value.providerKind === 'llm'
        ? enabledProviders.some((p) => p.id === value.providerId)
        : enabledAcp.some((a) => a.id === value.providerId)
    if (exists) return currentKey
    if (enabledProviders.length > 0) return makeRailKey('llm', enabledProviders[0].id)
    if (enabledAcp.length > 0) return makeRailKey('acp', enabledAcp[0].id)
    return currentKey
  }, [value.providerKind, value.providerId, enabledProviders, enabledAcp])

  const setOpenState = useCallback(
    (next: boolean) => {
      setOpen(next)
      onOpenChange?.(next)
      if (next) {
        setQuery('')
        setActiveSearchIndex(0)
        setActiveRailKey(resolveInitialRailKey())
        requestAnimationFrame(() => searchInputRef.current?.focus())
      }
    },
    [onOpenChange, resolveInitialRailKey]
  )

  const fetchModelsFor = useCallback(
    async (kind: 'llm' | 'acp', id: string, refresh = false) => {
      const key = makeRailKey(kind, id)
      if (!refresh && fetchedKeysRef.current.has(key)) return
      const seq = (reqSeqRef.current[key] ?? 0) + 1
      reqSeqRef.current[key] = seq
      setLoadingKeys((prev) => ({ ...prev, [key]: true }))
      try {
        const opts: { refresh?: boolean; modelId?: string } = {}
        if (refresh) opts.refresh = true
        if (kind === 'acp' && value.providerKind === 'acp' && value.providerId === id && value.modelId) {
          opts.modelId = value.modelId
        }
        const res = await rpc.invoke<ProviderModelsResponse>(
          'agent.listModelsForProvider',
          kind,
          id,
          Object.keys(opts).length > 0 ? opts : undefined
        )
        if (reqSeqRef.current[key] !== seq) return
        const payload = res ?? { models: [], source: 'catalog' as const }
        fetchedKeysRef.current.add(key)
        setModelsCache((prev) => ({
          ...prev,
          [key]: payload,
        }))
        onModelsLoaded?.(kind, id, payload)
      } catch (err) {
        if (reqSeqRef.current[key] !== seq) return
        setModelsCache((prev) => ({
          ...prev,
          [key]: {
            models: prev[key]?.models ?? [],
            source: prev[key]?.source ?? 'catalog',
            error: err instanceof Error ? err.message : String(err),
          },
        }))
      } finally {
        if (reqSeqRef.current[key] === seq) {
          setLoadingKeys((prev) => ({ ...prev, [key]: false }))
        }
      }
    },
    [rpc, onModelsLoaded, value.providerKind, value.providerId, value.modelId]
  )

  // 同步其他窗口/弹层手动刷新后的模型与模式缓存
  useEffect(() => {
    if (!rpc.on) return
    return rpc.on<{
      providerKind: 'llm' | 'acp'
      providerId: string
      data: ProviderModelsResponse
    }>('agent:provider-discovery-updated', (ev) => {
      if (!ev?.providerId || !ev.data) return
      const key = makeRailKey(ev.providerKind, ev.providerId)
      fetchedKeysRef.current.add(key)
      setModelsCache((prev) => ({
        ...prev,
        [key]: ev.data,
      }))
      onModelsLoaded?.(ev.providerKind, ev.providerId, ev.data)
    })
  }, [rpc, onModelsLoaded])

  // 弹层打开时，按需懒加载当前选中且已启用侧栏项的模型列表
  useEffect(() => {
    if (!open || !hasAnyEnabled) return
    const { kind, id } = parseRailKey(activeRailKey)
    if (kind === 'llm' && !enabledProviders.some((p) => p.id === id)) {
      setActiveRailKey(resolveInitialRailKey())
      return
    }
    if (kind === 'acp' && !enabledAcp.some((a) => a.id === id)) {
      setActiveRailKey(resolveInitialRailKey())
      return
    }
    void fetchModelsFor(kind, id, false)
  }, [open, hasAnyEnabled, activeRailKey, enabledProviders, enabledAcp, resolveInitialRailKey, fetchModelsFor])

  // 点击外部关闭弹层
  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenState(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [open, setOpenState])

  // 在 AgentPanel 全局处理器之前捕获 Escape：先清空搜索词，再关闭弹层
  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (query.trim()) {
          setQuery('')
          setActiveSearchIndex(0)
          requestAnimationFrame(() => searchInputRef.current?.focus())
        } else {
          setOpenState(false)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [open, query, setOpenState])

  // 当前触发按钮文本
  const triggerMeta = useMemo(() => {
    if (!hasAnyEnabled) {
      return {
        providerLabel: l('未启用提供商', 'No provider enabled'),
        display: l('未启用提供商', 'No provider enabled'),
        title: l('请前往设置启用或添加提供商', 'Open Settings to enable or add a provider'),
      }
    }
    if (value.providerKind === 'acp') {
      const acp = enabledAcp.find((a) => a.id === value.providerId)
      const provLabel = acp?.config.label || value.providerId
      const hasExplicitModel = Boolean(value.modelId && value.modelId !== 'default')
      const cachedMatch = modelsCache[makeRailKey('acp', value.providerId)]?.models.find(
        (m) => m.id === value.modelId
      )
      const modelDisplay = hasExplicitModel
        ? cachedMatch?.label || formatAcpModelDisplay(value.modelId)
        : ''
      return {
        providerLabel: provLabel,
        display: hasExplicitModel ? `${provLabel} · ${modelDisplay}` : provLabel,
        title: hasExplicitModel
          ? `${provLabel} · ${modelDisplay} (ACP)`
          : `${provLabel} (ACP)`,
      }
    }
    const llm = enabledProviders.find((p) => p.id === value.providerId) ?? providers.find((p) => p.id === value.providerId)
    const provLabel = llm?.label || value.providerId
    const modelId = value.modelId || llm?.model || ''
    return {
      providerLabel: provLabel,
      display: modelId ? `${provLabel} · ${modelId}` : provLabel,
      title: modelId ? `${provLabel} · ${modelId}` : provLabel,
    }
  }, [hasAnyEnabled, enabledProviders, enabledAcp, providers, value, modelsCache, l])

  const activeParsed = parseRailKey(activeRailKey)
  const activeLlm =
    activeParsed.kind === 'llm'
      ? enabledProviders.find((p) => p.id === activeParsed.id) ?? null
      : null
  const activeAcp =
    activeParsed.kind === 'acp'
      ? enabledAcp.find((a) => a.id === activeParsed.id) ?? null
      : null

  const activeEntry: ProviderModelsResponse = useMemo(() => {
    const cached = modelsCache[activeRailKey]
    if (cached && cached.models.length > 0) return cached
    if (activeLlm) {
      return {
        models: seedLlmModels(activeLlm),
        source: cached?.source ?? 'catalog',
        error: cached?.error,
      }
    }
    if (activeAcp) {
      return {
        models:
          cached?.models && cached.models.length > 0
            ? cached.models
            : [{ id: 'default', label: l('默认模型（跟随智能体）', 'Default model (follow agent)') }],
        source: cached?.source ?? 'catalog',
        error: cached?.error,
      }
    }
    return cached ?? { models: [], source: 'catalog' }
  }, [modelsCache, activeRailKey, activeLlm, activeAcp, l])

  const isLoadingActive = Boolean(loadingKeys[activeRailKey])

  // 仅基于已启用提供商与已知/缓存模型构建统一搜索结果行
  const searchRows = useMemo<SearchRow[]>(() => {
    const q = query.trim()
    if (!q) return []
    const scoreModelRow = (id: string, label: string, combined: string): number => {
      const idScore = fuzzyMatchScore(id, q)
      const labelScore = fuzzyMatchScore(label, q)
      let primaryBest = -1
      for (const s of [idScore, labelScore]) {
        if (s >= 0 && (primaryBest < 0 || s < primaryBest)) primaryBest = s
      }
      if (primaryBest >= 0 && primaryBest <= 10) return primaryBest
      const rawCombined = fuzzyMatchScore(combined, q, {
        allowTypo: false,
        strictTightness: true,
      })
      const combinedScore = rawCombined >= 0 ? rawCombined + 10 : -1
      if (combinedScore < 0) return primaryBest
      return primaryBest < 0 ? combinedScore : Math.min(primaryBest, combinedScore)
    }
    const rows: Array<{ row: SearchRow; score: number; idx: number }> = []
    let idx = 0

    for (const p of enabledProviders) {
      const key = makeRailKey('llm', p.id)
      const list =
        modelsCache[key]?.models && modelsCache[key].models.length > 0
          ? modelsCache[key].models
          : seedLlmModels(p)
      for (const m of list) {
        const label = m.label || m.id
        const score = scoreModelRow(m.id, label, `${p.label} ${p.id} ${m.id} ${label}`)
        if (score < 0) continue
        rows.push({
          score,
          idx: idx++,
          row: {
            key: `s-${key}-${m.id}`,
            group: 'llm',
            providerKind: 'llm',
            providerId: p.id,
            providerLabel: p.label,
            modelId: m.id,
            modelLabel: label,
            enabled: true,
          },
        })
      }
    }

    for (const a of enabledAcp) {
      const key = makeRailKey('acp', a.id)
      const provLabel = a.config.label || a.id
      const list =
        modelsCache[key]?.models && modelsCache[key].models.length > 0
          ? modelsCache[key].models
          : [{ id: 'default', label: l('默认模型（跟随智能体）', 'Default model (follow agent)') }]
      for (const m of list) {
        const label = m.label || m.id
        const score = scoreModelRow(m.id, label, `${provLabel} ${a.id} ${m.id} ${label} acp`)
        if (score < 0) continue
        rows.push({
          score,
          idx: idx++,
          row: {
            key: `s-${key}-${m.id}`,
            group: 'acp',
            providerKind: 'acp',
            providerId: a.id,
            providerLabel: provLabel,
            modelId: m.id,
            modelLabel: label,
            enabled: true,
          },
        })
      }
    }

    rows.sort((a, b) => {
      if (a.row.group !== b.row.group) return a.row.group === 'llm' ? -1 : 1
      return a.score - b.score || a.idx - b.idx
    })
    return rows.map((item) => item.row)
  }, [query, enabledProviders, enabledAcp, modelsCache, l])

  const llmSearchRows = useMemo(() => searchRows.filter((r) => r.group === 'llm'), [searchRows])
  const acpSearchRows = useMemo(() => searchRows.filter((r) => r.group === 'acp'), [searchRows])
  const orderedSearchRows = useMemo(
    () => [...llmSearchRows, ...acpSearchRows],
    [llmSearchRows, acpSearchRows]
  )

  useEffect(() => {
    setActiveSearchIndex(0)
  }, [query])

  const handleSelectModel = (kind: 'llm' | 'acp', providerId: string, modelId: string) => {
    onChange({ providerKind: kind, providerId, modelId })
    setOpenState(false)
  }

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (!query.trim() || orderedSearchRows.length === 0) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveSearchIndex((i) => (i + 1) % orderedSearchRows.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveSearchIndex((i) => (i - 1 + orderedSearchRows.length) % orderedSearchRows.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const picked = orderedSearchRows[activeSearchIndex]
      if (!picked) return
      handleSelectModel(picked.providerKind, picked.providerId, picked.modelId)
    }
  }

  const isSearching = query.trim().length > 0

  return (
    <div ref={rootRef} className="relative min-w-0 max-w-[22rem]">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpenState(!open)}
        title={triggerMeta.title}
        aria-label={l('选择提供商与模型：{title}', 'Select provider and model: {title}', {
          title: triggerMeta.title,
        })}
        aria-expanded={open}
        className="h-8 px-2.5 rounded-full flex items-center gap-1.5 max-w-full min-w-0 font-medium cursor-pointer transition-colors disabled:opacity-50"
        style={{
          background: open ? 'var(--desk-bg-hover)' : 'transparent',
          color: 'var(--desk-text-secondary)',
          fontSize: 'var(--desk-fs-md)',
        }}
        onMouseEnter={(e) => {
          if (!disabled && !open) {
            e.currentTarget.style.background = 'var(--desk-bg-hover)'
          }
        }}
        onMouseLeave={(e) => {
          if (!open) {
            e.currentTarget.style.background = 'transparent'
          }
        }}
      >
        {value.providerKind === 'acp' ? (
          <Terminal size={16} className="w-4 h-4 shrink-0" style={{ color: 'var(--desk-accent)' }} />
        ) : (
          <Cpu size={16} className="w-4 h-4 shrink-0" style={{ color: 'var(--desk-accent)' }} />
        )}
        <span className="truncate" style={{ color: 'var(--desk-text-primary)' }}>
          {triggerMeta.display}
        </span>
        <ChevronDown size={14} className="w-3.5 h-3.5 shrink-0 opacity-70" />
      </button>

      {open && (
        <div
          className="absolute bottom-full left-0 mb-2 w-[35rem] max-w-[calc(100vw-5rem)] h-[23rem] rounded-xl flex flex-col overflow-hidden desk-popover"
          style={{
            zIndex: 60,
          }}
        >
          {/* 顶部搜索栏 */}
          <div
            className="h-11 shrink-0 px-3 flex items-center gap-2"
            style={{ borderBottom: '1px solid var(--desk-separator)' }}
          >
            <Search size={16} className="w-4 h-4 shrink-0 opacity-60" />
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={l('搜索提供商或模型...', 'Search providers or models...')}
              className="flex-1 min-w-0 bg-transparent border-0 outline-none"
              style={{ color: 'var(--desk-text-primary)', fontSize: 'var(--desk-fs-md)' }}
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery('')
                  requestAnimationFrame(() => searchInputRef.current?.focus())
                }}
                className="p-0.5 rounded opacity-60 hover:opacity-100 cursor-pointer"
                aria-label={l('清空搜索', 'Clear search')}
              >
                <X size={14} className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* 主体：空状态 或 统一搜索列表 或 Paseo 风格双栏浏览器 */}
          {!hasAnyEnabled ? (
            <div className="flex-1 flex flex-col items-center justify-center gap-2.5 p-6 text-center">
              <Cpu size={24} className="w-6 h-6" style={{ color: 'var(--desk-text-secondary)' }} />
              <div className="font-medium" style={{ fontSize: 'var(--desk-fs-md)' }}>
                {l('暂无已启用的提供商', 'No enabled providers')}
              </div>
              <div style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}>
                {l(
                  '请在设置中开启 ACP 智能体，或通过「添加自定义提供商」添加模型 API',
                  'Enable an ACP agent in Settings or add a model API via "Add Custom Provider"'
                )}
              </div>
              {onOpenSettings && (
                <button
                  type="button"
                  onClick={() => {
                    setOpenState(false)
                    onOpenSettings()
                  }}
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable mt-1"
                >
                  <Settings size={14} className="w-3.5 h-3.5" /> {l('前往设置', 'Open Settings')}
                </button>
              )}
            </div>
          ) : isSearching ? (
            <div className="flex-1 min-h-0 overflow-y-auto py-1.5 px-1.5">
              {orderedSearchRows.length === 0 ? (
                <div
                  className="h-full flex items-center justify-center"
                  style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-base)' }}
                >
                  {l('未找到匹配的提供商或模型', 'No matching providers or models')}
                </div>
              ) : (
                <>
                  {llmSearchRows.length > 0 && (
                    <div className="mb-1.5">
                      <div
                        className="px-2.5 py-1 font-medium"
                        style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                      >
                        {l('模型 API 提供商', 'Model API Providers')}
                      </div>
                      {llmSearchRows.map((row) => {
                        const idx = orderedSearchRows.indexOf(row)
                        const isActive = idx === activeSearchIndex
                        const isSelected =
                          value.providerKind === row.providerKind &&
                          value.providerId === row.providerId &&
                          value.modelId === row.modelId
                        return (
                          <button
                            key={row.key}
                            type="button"
                            onMouseEnter={() => setActiveSearchIndex(idx)}
                            onClick={() =>
                              handleSelectModel(row.providerKind, row.providerId, row.modelId)
                            }
                            className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left cursor-pointer"
                            style={{
                              background: isActive ? 'var(--desk-bg-hover)' : 'transparent',
                            }}
                          >
                            <Cpu size={16} className="w-4 h-4 shrink-0 opacity-75" />
                            <div className="min-w-0 flex-1">
                              <div className="font-medium truncate" style={{ fontSize: 'var(--desk-fs-md)' }}>
                                {row.modelLabel}
                              </div>
                              <div
                                className="font-mono truncate"
                                style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                              >
                                {row.providerLabel} · {formatAcpModelDisplay(row.modelId)}
                              </div>
                            </div>
                            {isSelected && (
                              <Check size={16} className="w-4 h-4 shrink-0" style={{ color: 'var(--desk-accent)' }} />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {acpSearchRows.length > 0 && (
                    <div>
                      <div
                        className="px-2.5 py-1 font-medium"
                        style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                      >
                        {l('本地 ACP 智能体', 'Local ACP Agents')}
                      </div>
                      {acpSearchRows.map((row) => {
                        const idx = orderedSearchRows.indexOf(row)
                        const isActive = idx === activeSearchIndex
                        const isSelected =
                          value.providerKind === row.providerKind &&
                          value.providerId === row.providerId &&
                          value.modelId === row.modelId
                        return (
                          <button
                            key={row.key}
                            type="button"
                            onMouseEnter={() => setActiveSearchIndex(idx)}
                            onClick={() =>
                              handleSelectModel(row.providerKind, row.providerId, row.modelId)
                            }
                            className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2.5 text-left cursor-pointer"
                            style={{
                              background: isActive ? 'var(--desk-bg-hover)' : 'transparent',
                            }}
                          >
                            <Terminal size={16} className="w-4 h-4 shrink-0 opacity-75" />
                            <div className="min-w-0 flex-1">
                              <div className="font-medium truncate" style={{ fontSize: 'var(--desk-fs-md)' }}>
                                {row.modelLabel}
                              </div>
                              <div
                                className="font-mono truncate"
                                style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                              >
                                {row.providerLabel} · {formatAcpModelDisplay(row.modelId)}
                              </div>
                            </div>
                            {isSelected && (
                              <Check size={16} className="w-4 h-4 shrink-0" style={{ color: 'var(--desk-accent)' }} />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex">
              {/* 左栏：已启用的模型 API 提供商 + 可选分隔线 + 已启用的本地 ACP 智能体 */}
              <div
                className="w-[12.5rem] shrink-0 overflow-y-auto p-1.5 flex flex-col gap-0.5"
                style={{ borderRight: '1px solid var(--desk-separator)' }}
              >
                {enabledProviders.map((p) => {
                  const key = makeRailKey('llm', p.id)
                  const isRailActive = activeRailKey === key
                  const isCurrent = value.providerKind === 'llm' && value.providerId === p.id
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setActiveRailKey(key)
                        requestAnimationFrame(() => searchInputRef.current?.focus())
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2 text-left font-medium cursor-pointer transition-colors"
                      style={{
                        background: isRailActive ? 'var(--desk-bg-hover)' : 'transparent',
                        color: 'var(--desk-text-primary)',
                        fontSize: 'var(--desk-fs-md)',
                      }}
                    >
                      <Cpu
                        size={16}
                        className="w-4 h-4 shrink-0"
                        style={{ color: isCurrent ? 'var(--desk-accent)' : 'var(--desk-text-secondary)' }}
                      />
                      <span className="truncate flex-1">{p.label}</span>
                      {loadingKeys[key] && <Loader2 size={14} className="w-3.5 h-3.5 animate-spin shrink-0 opacity-70" />}
                    </button>
                  )
                })}

                {enabledProviders.length > 0 && enabledAcp.length > 0 && (
                  <div className="my-1.5 mx-1 h-px" style={{ background: 'var(--desk-separator)' }} />
                )}

                {enabledAcp.map((a) => {
                  const key = makeRailKey('acp', a.id)
                  const isRailActive = activeRailKey === key
                  const isCurrent = value.providerKind === 'acp' && value.providerId === a.id
                  const label = a.config.label || a.id
                  return (
                    <button
                      key={key}
                      type="button"
                      onClick={() => {
                        setActiveRailKey(key)
                        requestAnimationFrame(() => searchInputRef.current?.focus())
                      }}
                      className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2 text-left font-medium cursor-pointer transition-colors"
                      style={{
                        background: isRailActive ? 'var(--desk-bg-hover)' : 'transparent',
                        color: 'var(--desk-text-primary)',
                        fontSize: 'var(--desk-fs-md)',
                      }}
                    >
                      <Terminal
                        size={16}
                        className="w-4 h-4 shrink-0"
                        style={{ color: isCurrent ? 'var(--desk-accent)' : 'var(--desk-text-secondary)' }}
                      />
                      <span className="truncate flex-1">{label}</span>
                      {loadingKeys[key] && <Loader2 size={14} className="w-3.5 h-3.5 animate-spin shrink-0 opacity-70" />}
                    </button>
                  )
                })}
              </div>

              {/* 右侧列表面板 */}
              <div className="flex-1 min-w-0 flex flex-col min-h-0">
                <div
                  className="h-10 shrink-0 px-3 flex items-center justify-between gap-2"
                  style={{ borderBottom: '1px solid var(--desk-separator)' }}
                >
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className="font-semibold truncate" style={{ fontSize: 'var(--desk-fs-md)' }}>
                      {activeLlm?.label || activeAcp?.config.label || activeParsed.id}
                    </span>
                    <span className="desk-chip shrink-0">
                      {formatSourceLabel(activeEntry.source, l('目录', 'Catalog'))}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={isLoadingActive}
                    onClick={() => void fetchModelsFor(activeParsed.kind, activeParsed.id, true)}
                    className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                    title={
                      activeParsed.kind === 'acp'
                        ? l('刷新模型、模式与思考强度', 'Refresh models, modes & reasoning')
                        : l('刷新模型与思考强度', 'Refresh models & reasoning')
                    }
                    aria-label={
                      activeParsed.kind === 'acp'
                        ? l('刷新模型、模式与思考强度', 'Refresh models, modes & reasoning')
                        : l('刷新模型与思考强度', 'Refresh models & reasoning')
                    }
                  >
                    {isLoadingActive ? (
                      <Loader2 size={14} className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw size={14} className="w-3.5 h-3.5" />
                    )}
                  </button>
                </div>

                <div className="flex-1 min-h-0 overflow-y-auto p-1.5 flex flex-col gap-0.5">
                    {isLoadingActive && activeEntry.models.length === 0 && (
                      <div
                        className="h-full flex items-center justify-center gap-2"
                        style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-base)' }}
                      >
                        <Loader2 size={16} className="w-4 h-4 animate-spin" />
                        <span>{l('正在加载模型...', 'Loading models...')}</span>
                      </div>
                    )}

                    {activeEntry.error && (
                      <div
                        className="mx-1 mb-1 px-2.5 py-1.5 rounded-lg"
                        style={{
                          background: 'var(--desk-warning-soft)',
                          color: 'var(--desk-warning)',
                          fontSize: 'var(--desk-fs-sm)',
                        }}
                      >
                        {activeEntry.error}
                      </div>
                    )}

                    {activeEntry.models.map((m) => {
                      const isSelected =
                        value.providerKind === activeParsed.kind &&
                        value.providerId === activeParsed.id &&
                        value.modelId === m.id
                      return (
                        <button
                          key={`${activeRailKey}-${m.id}`}
                          type="button"
                          onClick={() =>
                            handleSelectModel(activeParsed.kind, activeParsed.id, m.id)
                          }
                          className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2 text-left cursor-pointer transition-colors hover:opacity-95"
                          style={{
                            background: isSelected ? 'var(--desk-accent-soft)' : 'transparent',
                          }}
                          onMouseEnter={(e) => {
                            if (!isSelected) {
                              e.currentTarget.style.background = 'var(--desk-bg-hover)'
                            }
                          }}
                          onMouseLeave={(e) => {
                            if (!isSelected) {
                              e.currentTarget.style.background = 'transparent'
                            }
                          }}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="font-medium truncate" style={{ fontSize: 'var(--desk-fs-md)' }}>
                              {m.label || formatAcpModelDisplay(m.id)}
                            </div>
                            {(() => {
                              const prettyId = formatAcpModelDisplay(m.id)
                              return m.label && m.label !== prettyId ? (
                                <div
                                  className="font-mono truncate"
                                  style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-sm)' }}
                                >
                                  {prettyId}
                                </div>
                              ) : null
                            })()}
                          </div>
                          {isSelected && (
                            <Check
                              size={16}
                              className="w-4 h-4 shrink-0"
                              style={{ color: 'var(--desk-accent)' }}
                            />
                          )}
                        </button>
                      )
                    })}

                    {!isLoadingActive && activeEntry.models.length === 0 && (
                      <div
                        className="h-full flex items-center justify-center"
                        style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-base)' }}
                      >
                        {l('暂无可用模型', 'No available models')}
                      </div>
                    )}
                  </div>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
