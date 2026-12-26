import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Eye,
  EyeOff,
  Layers,
  Loader2,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import {
  BUILTIN_ACP_AGENT_IDS,
  DEFAULT_SEARCH_ROUTER_ID,
  LLM_API_PROTOCOL_OPTIONS,
  REASONING_EFFORT_OPTIONS,
  THIRD_PARTY_PROVIDER_PRESETS,
  getDeckDirections,
  type AcpTestResult,
  type AgentApprovalDecision,
  type AgentApprovalPolicy,
  type AgentApprovalRequest,
  type AgentCommEnvelope,
  type AgentConfig,
  type AgentEvent,
  type AgentExternalRuntimeConfig,
  type AgentMemoryEntry,
  type AgentOverlayContext,
  type AgentRoleBinding,
  type AgentSessionDetail,
  type AgentSessionMeta,
  type AgentStatusSummary,
  type AgentWorkspace,
  type DeckConfig,
  type DeckState,
  type LayoutMode,
  type LlmApiProtocol,
  type LlmModelDescriptor,
  type LlmProviderConfig,
  type McpServerHealth,
  type MergedDeskConfig,
  type ProviderModelsResponse,
  type ReasoningOptionItem,
  type RouterAgentConfig,
  type RouterStatusSummary,
  type RouterWorkspaceScopeMode,
  type ToolRiskLevel,
  type TriggerInstanceConfig,
  type TriggerInstanceStatus,
  type TriggerProbeResult,
  type TriggerProviderSpec,
  type WindowManagerState,
} from '@superagent/shared'
import { motionClass } from '../motion'
import { ComposerModelPicker, type ComposerTarget } from './ComposerModelPicker'
import { WorkspaceSidebar } from './WorkspaceSidebar'
import { ConversationStream, type StreamingDraft } from './ConversationStream'
import { applyAgentEventToBlocks } from './conversation-model'

export interface AgentPanelRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export interface AgentPanelProps {
  rpc: AgentPanelRpcLike
  activeDisplayId?: string
  initialContext?: AgentOverlayContext | null
  exiting?: boolean
  variant?: 'modal' | 'home'
  deckState?: DeckState | null
  onSwitchToDeck?: () => void
  onClose: () => void
}

const STARTER_PROMPTS = [
  '列出当前打开的窗口与所在屏幕',
  '帮我创建一个剪贴板代码收藏挂件',
  '把桌面切换为浅色主题并检查插件状态',
  '记住我偏好主屏使用 Dwindle 平铺模式',
]

const RISK_META: Record<ToolRiskLevel, { label: string; tone: string }> = {
  read: { label: '只读', tone: 'desk-chip-success' },
  mutate: { label: '变更', tone: '' },
  dangerous: { label: '危险', tone: 'desk-chip-danger' },
}

// 模块级模型列表缓存：跨 overlay 重挂载与设置页切换保留，避免重复拉起 ACP 进程探测
const providerModelsCache = new Map<string, ProviderModelsResponse>()

function makeModelsCacheKey(
  providerKind: 'llm' | 'acp',
  providerId: string,
  modelId?: string
): string {
  return `${providerKind}:${providerId}:${modelId || ''}`
}

function encodeRouterRuntime(runtime?: RouterAgentConfig['runtime']): string {
  if (!runtime) return ''
  if (runtime.providerKind === 'acp') {
    const id = runtime.providerId || runtime.runtimeId
    return id && id !== 'builtin' ? `acp:${id}` : ''
  }
  if (runtime.runtimeId && runtime.runtimeId !== 'builtin') {
    return `acp:${runtime.runtimeId}`
  }
  if (runtime.providerId) {
    return `llm:${runtime.providerId}`
  }
  return ''
}

const SOURCE_LABELS: Record<'builtin' | 'plugin' | 'mcp' | 'acp', string> = {
  builtin: '内置',
  plugin: '插件',
  mcp: 'MCP',
  acp: 'ACP',
}

const POLICY_OPTIONS: Array<{ id: AgentApprovalPolicy; label: string; desc: string }> = [
  { id: 'strict', label: '严格', desc: '每次变更与危险操作都需确认' },
  { id: 'balanced', label: '平衡', desc: '变更可按会话放行，危险始终确认' },
  { id: 'trusted', label: '信任', desc: '变更自动放行，危险始终确认' },
]

function formatJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/**
 * 用于设置列表的药丸开关组件。样式定义在 `styles.css`（`.desk-switch`）中，
 * 以自动跟随主题 Token；此处仅绑定状态与无障碍属性。
 */
const PillSwitch: React.FC<{
  checked: boolean
  onChange: (next: boolean) => void
  label?: string
  ariaLabel: string
  disabled?: boolean
}> = ({ checked, onChange, label = '启用', ariaLabel, disabled }) => (
  <span className="flex items-center gap-2 text-[11px] select-none">
    <span>{label}</span>
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      title={ariaLabel}
      disabled={disabled}
      data-on={checked}
      onClick={() => onChange(!checked)}
      className="desk-switch"
    />
  </span>
)

export const AgentPanel: React.FC<AgentPanelProps> = ({
  rpc,
  activeDisplayId,
  initialContext,
  exiting = false,
  variant = 'modal',
  deckState,
  onSwitchToDeck,
  onClose,
}) => {
  const isHome = variant === 'home'
  const [sessions, setSessions] = useState<AgentSessionMeta[]>([])
  const [workspaces, setWorkspaces] = useState<AgentWorkspace[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [activeSession, setActiveSession] = useState<AgentSessionDetail | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    try {
      const saved = Number(window.localStorage.getItem('sa.agent.sidebarWidth'))
      if (Number.isFinite(saved) && saved >= 220 && saved <= 380) return saved
    } catch {
      // 忽略存储错误
    }
    return 252
  })
  const [rightTab, setRightTab] = useState<'none' | 'memory' | 'settings'>(
    initialContext?.initialTab === 'settings'
      ? 'settings'
      : initialContext?.initialTab === 'memory'
        ? 'memory'
        : 'none'
  )
  const [settingsTab, setSettingsTab] = useState<'providers' | 'agents' | 'policy' | 'deck'>(
    initialContext?.initialSettingsTab ?? 'providers'
  )
  const [wmMode, setWmMode] = useState<LayoutMode>('agent-deck')
  const [deckConfig, setDeckConfig] = useState<DeckConfig | null>(null)
  const [perMonitorModes, setPerMonitorModes] = useState<Record<string, LayoutMode>>({})

  const [providers, setProviders] = useState<LlmProviderConfig[]>([])
  const [activeProviderId, setActiveProviderId] = useState('mock-demo')
  const [activeProviderModel, setActiveProviderModel] = useState('superagent-demo-v1')
  const [composerTarget, setComposerTarget] = useState<ComposerTarget>({
    providerKind: 'llm',
    providerId: 'mock-demo',
    modelId: 'superagent-demo-v1',
  })
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [reasoningPopoverOpen, setReasoningPopoverOpen] = useState(false)
  const [policyPopoverOpen, setPolicyPopoverOpen] = useState(false)
  const [reasoningEffort, setReasoningEffort] = useState<string>('default')
  const [acpReasoningById, setAcpReasoningById] = useState<
    Record<string, { options: ReasoningOptionItem[]; current?: string }>
  >({})
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(null)
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary>({
    runningCount: 0,
    waitingApprovalCount: 0,
    activeRuns: [],
  })
  const [pendingApprovals, setPendingApprovals] = useState<AgentApprovalRequest[]>([])
  const [mcpHealth, setMcpHealth] = useState<McpServerHealth[]>([])
  const [memories, setMemories] = useState<AgentMemoryEntry[]>([])
  const [newMemoryText, setNewMemoryText] = useState('')
  const [newMemoryTags, setNewMemoryTags] = useState('')
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null)
  const [editingMemoryText, setEditingMemoryText] = useState('')

  // 统一的“添加/编辑提供商”弹窗状态（预设 / 自定义 API / 本地 ACP）
  const [modalMode, setModalMode] = useState<'preset' | 'custom-api' | 'acp' | null>(null)
  const [selectedPresetId, setSelectedPresetId] = useState<string>(THIRD_PARTY_PROVIDER_PRESETS[0].id)
  const [showApiKey, setShowApiKey] = useState(false)
  const [manualModelInput, setManualModelInput] = useState('')
  const [discoveringModels, setDiscoveringModels] = useState(false)
  const [discoverMsg, setDiscoverMsg] = useState<{ text: string; isError?: boolean } | null>(null)
  const [discoveredIds, setDiscoveredIds] = useState<LlmModelDescriptor[]>([])
  const [providerDraft, setProviderDraft] = useState<{
    id: string
    provider: LlmProviderConfig['provider']
    api: LlmApiProtocol
    label: string
    baseUrl: string
    model: string
    models: LlmModelDescriptor[]
    apiKey: string
    isNew?: boolean
  } | null>(null)
  const [providerMsg, setProviderMsg] = useState<string>('')

  // ACP 智能体编辑器与测试结果状态
  const [acpDraft, setAcpDraft] = useState<{
    id: string
    label: string
    command: string
    argsText: string
    cwd: string
    envText: string
    enabled: boolean
    isNew?: boolean
  } | null>(null)
  const [acpTestResults, setAcpTestResults] = useState<Record<string, AcpTestResult | 'testing'>>({})

  // 智能体角色绑定（“搜索智能体”）状态
  const [searchAgentModels, setSearchAgentModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingSearchModels, setLoadingSearchModels] = useState(false)
  const [agentSavedMsg, setAgentSavedMsg] = useState('')

  // 路由 Agent 与触发器管理状态
  const [routers, setRouters] = useState<RouterAgentConfig[]>([])
  const [triggerProviders, setTriggerProviders] = useState<TriggerProviderSpec[]>([])
  const [triggers, setTriggers] = useState<
    Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>
  >([])
  const [routerStatus, setRouterStatus] = useState<RouterStatusSummary | null>(null)
  const [routerDispatches, setRouterDispatches] = useState<AgentCommEnvelope[]>([])
  const [selectedRouterId, setSelectedRouterId] = useState<string>(DEFAULT_SEARCH_ROUTER_ID)
  const [routerMsg, setRouterMsg] = useState('')
  const [showDispatchHistory, setShowDispatchHistory] = useState(false)
  const [probeResults, setProbeResults] = useState<Record<string, TriggerProbeResult>>({})
  const [routerDraft, setRouterDraft] = useState<{
    id?: string
    name: string
    description: string
    enabled: boolean
    priority: number
    providerEncoded: string
    modelId: string
    reasoningEffort: string
    scopeMode: RouterWorkspaceScopeMode
    scopeTargets: string
    allowCreateWorkspace: boolean
    sessionStrategy: 'persistent' | 'per-trigger' | 'per-correlation'
    toolAllow: string
    systemPrompt: string
  } | null>(null)
  const [routerDraftModels, setRouterDraftModels] = useState<ProviderModelsResponse | null>(null)
  const [loadingRouterDraftModels, setLoadingRouterDraftModels] = useState(false)
  const routerDraftModelsSeqRef = useRef(0)
  const [triggerDraft, setTriggerDraft] = useState<{
    providerType: string
    name: string
    events: string[]
    workspaceId: string
    repoPath: string
    owner: string
    repo: string
    authMode: 'gh-cli' | 'token-env' | 'anonymous'
    tokenEnvVar: string
    pollIntervalMs: number
    customConfigJson: string
  } | null>(null)

  const [input, setInput] = useState('')
  const [draft, setDraft] = useState<StreamingDraft | null>(null)
  const [errorBanner, setErrorBanner] = useState<{ message: string; fallbackRuntimeId?: string } | null>(null)

  const activeSessionIdRef = useRef<string | null>(null)
  const activeSessionRef = useRef<AgentSessionDetail | null>(null)
  const agentConfigRef = useRef<AgentConfig | null>(null)
  const autoSentContextKeyRef = useRef<string | null>(null)
  const userOverrodeSearchRoleRef = useRef(false)
  const userSelectedTargetRef = useRef(false)
  const activeProviderIdRef = useRef(activeProviderId)
  const activeProviderModelRef = useRef(activeProviderModel)
  const composerTargetRef = useRef(composerTarget)
  const reasoningEffortRef = useRef(reasoningEffort)
  const reasoningInitializedRef = useRef(false)
  const searchModelsSeqRef = useRef(0)
  const lastLoadedSearchBindingKeyRef = useRef<string | null>(null)
  const reasoningPopoverRef = useRef<HTMLDivElement>(null)
  const policyPopoverRef = useRef<HTMLDivElement>(null)
  const scrollEndRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  activeSessionIdRef.current = activeSessionId
  activeSessionRef.current = activeSession
  agentConfigRef.current = agentConfig
  activeProviderIdRef.current = activeProviderId
  activeProviderModelRef.current = activeProviderModel
  composerTargetRef.current = composerTarget
  reasoningEffortRef.current = reasoningEffort

  /** 当面板作为搜索智能体运行时为 true：从 Spotlight 打开且目标未被手动覆盖。 */
  const isSearchRoleSession = useCallback(
    () => initialContext?.role === 'search' && !userOverrodeSearchRoleRef.current,
    [initialContext?.role]
  )

  const refreshSessions = useCallback(async () => {
    const [list, wsList] = await Promise.all([
      rpc.invoke<AgentSessionMeta[]>('agent.listSessions').catch(() => []),
      rpc.invoke<AgentWorkspace[]>('agent.listWorkspaces').catch(() => []),
    ])
    if (Array.isArray(list)) setSessions(list)
    if (Array.isArray(wsList)) setWorkspaces(wsList)
    return Array.isArray(list) ? list : []
  }, [rpc])

  const loadSession = useCallback(
    async (sessionId: string) => {
      const detail = await rpc.invoke<AgentSessionDetail | null>('agent.getSession', sessionId).catch(() => null)
      if (detail) {
        setActiveSessionId(detail.id)
        setActiveSession(detail)
        const lastAssistantModel = [...detail.messages]
          .reverse()
          .find((m) => m.role === 'assistant' && m.model)?.model
        if (detail.runtimeId && detail.runtimeId !== 'builtin') {
          userSelectedTargetRef.current = true
          setComposerTarget({
            providerKind: 'acp',
            providerId: detail.runtimeId,
            modelId: lastAssistantModel || 'default',
          })
        } else {
          setComposerTarget((prev) =>
            prev.providerKind === 'llm'
              ? { ...prev, modelId: lastAssistantModel || prev.modelId }
              : {
                  providerKind: 'llm',
                  providerId: activeProviderIdRef.current,
                  modelId: lastAssistantModel || activeProviderModelRef.current,
                }
          )
        }
      }
    },
    [rpc]
  )

  const refreshMeta = useCallback(async () => {
    const [provList, activeProv, cfg, st, aprs, mcp, mems, wmSt, mergedCfg] = await Promise.all([
      rpc.invoke<LlmProviderConfig[]>('llm.listProviders').catch(() => []),
      rpc.invoke<LlmProviderConfig>('llm.getActiveProvider').catch(() => null),
      rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null),
      rpc.invoke<AgentStatusSummary>('agent.getStatus').catch(() => null),
      rpc.invoke<AgentApprovalRequest[]>('agent.listPendingApprovals').catch(() => []),
      rpc.invoke<McpServerHealth[]>('agent.getMcpHealth').catch(() => []),
      rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => []),
      rpc.invoke<WindowManagerState>('wm.getState').catch(() => null),
      rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null),
    ])
    if (wmSt?.mode) setWmMode(wmSt.mode)
    if (mergedCfg?.deck) setDeckConfig(mergedCfg.deck)
    if (mergedCfg?.monitors?.perMonitor) {
      const overrides: Record<string, LayoutMode> = {}
      for (const [k, v] of Object.entries(mergedCfg.monitors.perMonitor)) {
        if (v?.windowLayoutMode) overrides[k] = v.windowLayoutMode
      }
      setPerMonitorModes(overrides)
    } else {
      setPerMonitorModes({})
    }
    if (Array.isArray(provList)) setProviders(provList)
    if (activeProv) {
      setActiveProviderId(activeProv.id)
      setActiveProviderModel(activeProv.model)
    }
    if (cfg) {
      setAgentConfig(cfg)
      if (!reasoningInitializedRef.current && cfg.defaultReasoningEffort) {
        reasoningInitializedRef.current = true
        setReasoningEffort(cfg.defaultReasoningEffort)
      }
    }

    const enabledLlms = (Array.isArray(provList) ? provList : []).filter((p) => p.enabled !== false)
    const enabledAcps = Object.entries(cfg?.externalRuntimes ?? {})
      .filter(([, entry]) => entry.protocol === 'acp' && entry.enabled)
      .sort(([a], [b]) => {
        const ai = BUILTIN_ACP_AGENT_IDS.indexOf(a as (typeof BUILTIN_ACP_AGENT_IDS)[number])
        const bi = BUILTIN_ACP_AGENT_IDS.indexOf(b as (typeof BUILTIN_ACP_AGENT_IDS)[number])
        if (ai >= 0 && bi >= 0) return ai - bi
        if (ai >= 0) return -1
        if (bi >= 0) return 1
        return a.localeCompare(b)
      })
    const pickFallbackTarget = (): ComposerTarget => {
      if (activeProv && activeProv.enabled !== false) {
        return { providerKind: 'llm', providerId: activeProv.id, modelId: activeProv.model }
      }
      if (enabledLlms.length > 0) {
        return {
          providerKind: 'llm',
          providerId: enabledLlms[0].id,
          modelId: enabledLlms[0].model,
        }
      }
      if (enabledAcps.length > 0) {
        return { providerKind: 'acp', providerId: enabledAcps[0][0], modelId: 'default' }
      }
      return {
        providerKind: 'llm',
        providerId: 'mock-demo',
        modelId: 'superagent-demo-v1',
      }
    }
    const cur = composerTargetRef.current
    const isCurEnabled =
      cur.providerKind === 'llm'
        ? enabledLlms.some((p) => p.id === cur.providerId)
        : enabledAcps.some(([id]) => id === cur.providerId)

    if (isSearchRoleSession() && cfg?.agents?.searchAgent?.providerId) {
      setComposerTarget(cfg.agents.searchAgent)
      // 该药丸按钮编辑的是搜索智能体自身的绑定，因此必须显示该绑定的思考强度。
      setReasoningEffort(cfg.agents.searchAgent.reasoningEffort ?? 'default')
    } else if (!userSelectedTargetRef.current || !isCurEnabled) {
      setComposerTarget(pickFallbackTarget())
    }
    if (st) setAgentStatus(st)
    if (Array.isArray(aprs)) setPendingApprovals(aprs)
    if (Array.isArray(mcp)) setMcpHealth(mcp)
    if (Array.isArray(mems)) setMemories(mems)
  }, [rpc, isSearchRoleSession])

  const refreshRouters = useCallback(async () => {
    const [rList, pList, tList, rSt, dList] = await Promise.all([
      rpc.invoke<RouterAgentConfig[]>('router.list').catch(() => []),
      rpc.invoke<TriggerProviderSpec[]>('router.listTriggerProviders').catch(() => []),
      rpc
        .invoke<Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>>(
          'router.listTriggers'
        )
        .catch(() => []),
      rpc.invoke<RouterStatusSummary>('router.getStatus').catch(() => null),
      rpc.invoke<AgentCommEnvelope[]>('router.listDispatches', { limit: 50 }).catch(() => []),
    ])
    if (Array.isArray(rList)) {
      setRouters(rList)
      if (rList.length > 0 && !rList.some((r) => r.id === selectedRouterId)) {
        setSelectedRouterId(rList[0].id)
      }
    }
    if (Array.isArray(pList)) setTriggerProviders(pList)
    if (Array.isArray(tList)) setTriggers(tList)
    if (rSt) setRouterStatus(rSt)
    if (Array.isArray(dList)) setRouterDispatches(dList)
  }, [rpc, selectedRouterId])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [list] = await Promise.all([refreshSessions(), refreshMeta(), refreshRouters()])
      if (cancelled) return
      const skipAutoSelect =
        initialContext?.role === 'search' && Boolean(initialContext.autoSend)
      if (!skipAutoSelect && list.length > 0 && !activeSessionIdRef.current) {
        const preferred = list.find((s) => s.sessionKind !== 'router') ?? list[0]
        await loadSession(preferred.id)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [refreshSessions, refreshMeta, refreshRouters, loadSession, initialContext?.role, initialContext?.autoSend])

  useEffect(() => {
    const unsubs = [
      rpc.on<AgentStatusSummary>('agent:status', (st) => {
        if (st) setAgentStatus(st)
      }),
      rpc.on<AgentWorkspace[]>('agent:workspaces-updated', (wsList) => {
        if (Array.isArray(wsList)) setWorkspaces(wsList)
      }),
      rpc.on<WindowManagerState>('wm:state', (w) => {
        if (w?.mode) setWmMode(w.mode)
      }),
      rpc.on<LlmProviderConfig>('llm:provider-changed', (p) => {
        if (p) {
          setActiveProviderId(p.id)
          setActiveProviderModel(p.model)
        }
      }),
      rpc.on<AgentConfig>('agent:config-changed', (cfg) => {
        if (cfg) setAgentConfig(cfg)
      }),
      rpc.on('config:patch-changed', () => {
        void refreshMeta()
      }),
      rpc.on('router:updated', () => {
        void refreshRouters()
      }),
      rpc.on<RouterStatusSummary>('router:status', (st) => {
        if (st) setRouterStatus(st)
      }),
      rpc.on<AgentEvent>('agent:event', (ev) => {
        if (!ev) return
        if (ev.type === 'approval-required') {
          setPendingApprovals((prev) =>
            prev.some((a) => a.approvalId === ev.approval.approvalId) ? prev : [...prev, ev.approval]
          )
        } else if (ev.type === 'approval-resolved') {
          setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId))
        }

        if (ev.sessionId !== activeSessionIdRef.current) {
          if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
            void refreshSessions()
          }
          return
        }

        switch (ev.type) {
          case 'run-start':
            setErrorBanner(null)
            setDraft({
              runId: ev.runId,
              sessionId: ev.sessionId,
              runtimeId: ev.runtimeId,
              startedAt: ev.ts,
              blocks: [],
            })
            break
          case 'text-delta':
          case 'reasoning-delta':
          case 'tool-call':
          case 'tool-progress':
          case 'tool-result':
            setDraft((cur) => {
              if (cur && cur.runId === ev.runId) {
                return { ...cur, blocks: applyAgentEventToBlocks(cur.blocks, ev) }
              }
              if (ev.type === 'text-delta' || ev.type === 'reasoning-delta' || ev.type === 'tool-call') {
                return {
                  runId: ev.runId,
                  sessionId: ev.sessionId,
                  runtimeId:
                    composerTargetRef.current.providerKind === 'acp'
                      ? composerTargetRef.current.providerId
                      : 'builtin',
                  startedAt: ev.ts,
                  blocks: applyAgentEventToBlocks([], ev),
                }
              }
              return cur
            })
            break
          case 'run-done':
            setDraft(null)
            void loadSession(ev.sessionId)
            void refreshSessions()
            break
          case 'run-error':
            setDraft(null)
            setErrorBanner({ message: ev.error, fallbackRuntimeId: ev.fallbackRuntimeId })
            void loadSession(ev.sessionId)
            void refreshSessions()
            break
          case 'run-cancelled':
            setDraft(null)
            void loadSession(ev.sessionId)
            void refreshSessions()
            break
          default:
            break
        }
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, loadSession, refreshSessions, refreshRouters, refreshMeta])

  useEffect(() => {
    if (rightTab === 'settings') {
      void refreshMeta()
      void refreshRouters()
    }
  }, [rightTab, refreshMeta, refreshRouters])

  const sendPrompt = useCallback(
    async (text: string, opts?: { forceNewSession?: boolean; runtimeId?: string }) => {
      const clean = text.trim()
      if (!clean) return
      setErrorBanner(null)
      setInput('')
      const useSearchRole = isSearchRoleSession() && !opts?.runtimeId
      const target = composerTargetRef.current
      const sessionRuntimeId =
        opts?.runtimeId ?? (target.providerKind === 'acp' ? target.providerId : 'builtin')
      const configuredSearchRouterId = agentConfigRef.current?.agents?.searchAgent?.routerId
      const searchUsesRouter = useSearchRole && configuredSearchRouterId !== ''
      let targetSessionId = opts?.forceNewSession ? undefined : activeSessionIdRef.current ?? undefined
      // P0-1：搜索态绑定路由时不预建普通孤儿会话，由后端返回真实路由 sessionId
      if (searchUsesRouter) {
        targetSessionId =
          !opts?.forceNewSession && activeSessionRef.current?.sessionKind === 'router'
            ? activeSessionRef.current.id
            : undefined
      } else if (!targetSessionId) {
        const created = await rpc
          .invoke<AgentSessionDetail>('agent.createSession', {
            runtimeId: useSearchRole ? 'builtin' : sessionRuntimeId,
          })
          .catch(() => null)
        if (created) {
          targetSessionId = created.id
          activeSessionIdRef.current = created.id
          setActiveSessionId(created.id)
          setActiveSession(created)
        }
      }
      const payload: Record<string, unknown> = {
        sessionId: targetSessionId,
        prompt: clean,
        activeDisplayId,
      }
      if (reasoningEffortRef.current && reasoningEffortRef.current !== 'default') {
        payload.reasoningEffort = reasoningEffortRef.current
      }
      if (useSearchRole) {
        payload.role = 'search'
      } else if (opts?.runtimeId) {
        payload.runtimeId = opts.runtimeId
      } else if (target.providerKind === 'acp') {
        payload.runtimeId = target.providerId
        if (target.modelId) payload.model = target.modelId
      } else {
        payload.runtimeId = 'builtin'
        payload.providerId = target.providerId
        if (target.modelId) payload.model = target.modelId
      }
      const res = await rpc.invoke<{ sessionId: string; runId: string; runtimeId: string }>(
        'agent.sendMessage',
        payload
      )
      if (res?.sessionId) {
        activeSessionIdRef.current = res.sessionId
        setActiveSessionId(res.sessionId)
        void loadSession(res.sessionId)
        void refreshSessions()
      }
    },
    [rpc, activeDisplayId, isSearchRoleSession, loadSession, refreshSessions]
  )

  // 处理来自挂件“魔改”、HealthMonitor“AI 修复”、TopBar“智体设置”或 Spotlight Ctrl+Enter 的上下文预填
  useEffect(() => {
    if (!initialContext) return
    const key = JSON.stringify(initialContext)
    if (autoSentContextKeyRef.current === key) return
    autoSentContextKeyRef.current = key
    userOverrodeSearchRoleRef.current = false

    if (initialContext.initialTab === 'settings') {
      setRightTab('settings')
      if (initialContext.initialSettingsTab) setSettingsTab(initialContext.initialSettingsTab)
      return
    }
    if (initialContext.initialTab === 'memory') {
      setRightTab('memory')
      return
    }

    if (initialContext.action === 'repair' && initialContext.targetPluginId) {
      const repairPrompt = `请使用 widget.repair 修复挂件 ${initialContext.targetPluginId} 的故障：${initialContext.errorMessage ?? '插件异常或熔断'}`
      void sendPrompt(repairPrompt, { forceNewSession: false })
      return
    }
    if (initialContext.action === 'modify' && initialContext.targetPluginId) {
      setInput(`请使用 widget.modify 修改挂件 ${initialContext.targetPluginId}：`)
      requestAnimationFrame(() => textareaRef.current?.focus())
      return
    }
    if (initialContext.initialPrompt) {
      if (initialContext.autoSend) {
        void sendPrompt(initialContext.initialPrompt)
      } else {
        setInput(initialContext.initialPrompt)
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
    }
  }, [initialContext, sendPrompt])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ block: 'end' })
  }, [activeSession?.messages.length, draft?.blocks, pendingApprovals.length])

  // 将输入框高度平滑自适应在 44px 到 160px 之间
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`
  }, [input, rightTab])

  // 点击外部时关闭思考强度弹层
  useEffect(() => {
    if (!reasoningPopoverOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (reasoningPopoverRef.current && !reasoningPopoverRef.current.contains(e.target as Node)) {
        setReasoningPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [reasoningPopoverOpen])

  // 点击外部时关闭审批策略弹层
  useEffect(() => {
    if (!policyPopoverOpen) return
    const onMouseDown = (e: MouseEvent) => {
      if (policyPopoverRef.current && !policyPopoverRef.current.contains(e.target as Node)) {
        setPolicyPopoverOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [policyPopoverOpen])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (modalMode !== null) {
        e.preventDefault()
        setModalMode(null)
        setProviderDraft(null)
        setAcpDraft(null)
        setDiscoverMsg(null)
        setManualModelInput('')
        setShowApiKey(false)
        return
      }
      if (reasoningPopoverOpen) {
        e.preventDefault()
        setReasoningPopoverOpen(false)
        return
      }
      if (policyPopoverOpen) {
        e.preventDefault()
        setPolicyPopoverOpen(false)
        return
      }
      if (modelPickerOpen) return
      if (isHome) return
      e.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, isHome, modalMode, reasoningPopoverOpen, policyPopoverOpen, modelPickerOpen])

  const acpRuntimeEntries = useMemo(
    () =>
      Object.entries(agentConfig?.externalRuntimes ?? {})
        .filter(([, cfg]) => cfg.protocol === 'acp')
        .map(([id, config]) => ({ id, config })),
    [agentConfig?.externalRuntimes]
  )

  const handleComposerTargetChange = useCallback(
    (next: ComposerTarget) => {
      userOverrodeSearchRoleRef.current = true
      userSelectedTargetRef.current = true
      setComposerTarget(next)
      if (next.providerKind === 'llm' && next.providerId !== activeProviderIdRef.current) {
        setActiveProviderId(next.providerId)
        const matched = providers.find((p) => p.id === next.providerId)
        if (matched) setActiveProviderModel(matched.model)
        void rpc.invoke('llm.setActiveProvider', next.providerId).then(() => refreshMeta())
      }
    },
    [rpc, providers, refreshMeta]
  )

  const handleModelsLoaded = useCallback(
    (kind: 'llm' | 'acp', id: string, res: ProviderModelsResponse) => {
      if (kind !== 'acp') return
      if (res.reasoningOptions && res.reasoningOptions.length > 0) {
        setAcpReasoningById((prev) => ({
          ...prev,
          [id]: { options: res.reasoningOptions!, current: res.currentReasoning },
        }))
      }
    },
    []
  )

  const handleToggleLlmEnabled = async (p: LlmProviderConfig, enabled: boolean) => {
    await rpc.invoke('llm.upsertProvider', {
      id: p.id,
      provider: p.provider,
      api: p.api,
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      models: p.models,
      enabled,
    })
    await refreshMeta()
  }

  const activeReasoningOptions: ReasoningOptionItem[] = useMemo(() => {
    if (composerTarget.providerKind === 'acp') {
      const acpOpts = acpReasoningById[composerTarget.providerId]?.options
      if (acpOpts && acpOpts.length > 0) return acpOpts
    }
    return REASONING_EFFORT_OPTIONS
  }, [composerTarget.providerKind, composerTarget.providerId, acpReasoningById])

  // 加载特定模型对应的 ACP 思考强度选项，使输入框药丸按钮与当前模型匹配
  // （包括从 Spotlight 打开的搜索角色会话）。
  useEffect(() => {
    if (composerTarget.providerKind !== 'acp') return
    const targetId = composerTarget.providerId
    const cfg = agentConfig?.externalRuntimes?.[targetId]
    if (!cfg?.enabled) return
    const targetModel = composerTarget.modelId
    let cancelled = false
    void rpc
      .invoke<ProviderModelsResponse>(
        'agent.listModelsForProvider',
        'acp',
        targetId,
        targetModel ? { modelId: targetModel } : undefined
      )
      .then((res) => {
        if (cancelled || !res) return
        setAcpReasoningById((prev) => {
          if (res.reasoningOptions && res.reasoningOptions.length > 0) {
            return {
              ...prev,
              [targetId]: { options: res.reasoningOptions, current: res.currentReasoning },
            }
          }
          if (!(targetId in prev)) return prev
          const next = { ...prev }
          delete next[targetId]
          return next
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [rpc, composerTarget.providerKind, composerTarget.providerId, composerTarget.modelId, agentConfig?.externalRuntimes])

  const currentReasoningOption: ReasoningOptionItem = useMemo(() => {
    const matched = activeReasoningOptions.find((o) => o.id === reasoningEffort)
    if (matched) return matched
    if (reasoningEffort && reasoningEffort !== 'default') {
      return { id: reasoningEffort, label: reasoningEffort }
    }
    return (
      activeReasoningOptions.find((o) => o.id === 'default') ??
      REASONING_EFFORT_OPTIONS[0]
    )
  }, [activeReasoningOptions, reasoningEffort])

  const activeRunForSession = agentStatus.activeRuns.find((r) => r.sessionId === activeSessionId)
  const visibleApprovals = pendingApprovals.filter(
    (a) => !activeSessionId || a.sessionId === activeSessionId
  )
  const pendingApprovalSessionIds = useMemo(
    () => new Set(pendingApprovals.map((a) => a.sessionId)),
    [pendingApprovals]
  )

  const handleResizeSidebar = useCallback((w: number) => {
    setSidebarWidth(w)
    try {
      window.localStorage.setItem('sa.agent.sidebarWidth', String(w))
    } catch {
      // 忽略
    }
  }, [])

  const handleCreateSession = async (workspaceId?: string) => {
    const runtimeId =
      composerTarget.providerKind === 'acp' ? composerTarget.providerId : 'builtin'
    const created = await rpc
      .invoke<AgentSessionDetail>('agent.createSession', {
        runtimeId,
        ...(workspaceId ? { workspaceId } : {}),
      })
      .catch(() => null)
    if (created) {
      setDraft(null)
      setErrorBanner(null)
      setActiveSessionId(created.id)
      setActiveSession(created)
      await refreshSessions()
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }

  const handleUpdateDeckConfig = async (partial: Partial<DeckConfig>) => {
    setDeckConfig((prev) => (prev ? { ...prev, ...partial } : (partial as DeckConfig)))
    await rpc.invoke('wm.updateDeckConfig', partial).catch(() => undefined)
    const merged = await rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null)
    if (merged?.deck) setDeckConfig(merged.deck)
  }

  const handleApproval = async (approvalId: string, decision: AgentApprovalDecision) => {
    setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId))
    await rpc.invoke('agent.respondApproval', approvalId, decision).catch(() => undefined)
  }

  const handleCancelActiveRun = async () => {
    const targetRunId = activeRunForSession?.runId ?? draft?.runId
    if (!targetRunId) return
    await rpc.invoke('agent.cancelRun', targetRunId).catch(() => undefined)
  }

  const handleSaveProvider = async (activate = true) => {
    if (!providerDraft) return
    const rawId = providerDraft.id.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    const id = rawId || `custom-${Date.now().toString(36)}`
    const label = providerDraft.label.trim() || id
    const baseUrl = providerDraft.baseUrl.trim()
    const modelsList =
      providerDraft.models.length > 0
        ? providerDraft.models
        : providerDraft.model.trim()
          ? [{ id: providerDraft.model.trim(), label: providerDraft.model.trim() }]
          : []
    const model = providerDraft.model.trim() || modelsList[0]?.id || ''
    if (!baseUrl || !model) {
      setDiscoverMsg({ text: '请填写 Base URL 并至少配置一个模型 ID', isError: true })
      return
    }
    const normalizedModels = modelsList.some((m) => m.id === model)
      ? modelsList
      : [{ id: model, label: model }, ...modelsList]
    const payload: Omit<LlmProviderConfig, 'hasApiKey'> = {
      id,
      provider: providerDraft.provider,
      api: providerDraft.api,
      label,
      baseUrl,
      model,
      models: normalizedModels,
      enabled: true,
      ...(providerDraft.apiKey.trim() ? { apiKey: providerDraft.apiKey.trim() } : {}),
    }
    await rpc.invoke('llm.upsertProvider', payload)
    if (activate) {
      await rpc.invoke('llm.setActiveProvider', payload.id)
    }
    setProviderMsg(`已保存提供商「${label}」`)
    closeProviderModal()
    await refreshMeta()
  }

  const applyPresetToDraft = (presetId: string) => {
    setSelectedPresetId(presetId)
    const preset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === presetId)
    if (!preset) return
    setDiscoverMsg(null)
    setDiscoveredIds(preset.models)
    setProviderDraft({
      id: preset.id,
      provider: preset.id,
      api: preset.api,
      label: preset.label,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
      models: preset.models.map((m) => ({ ...m })),
      apiKey: '',
      isNew: true,
    })
  }

  const openAddProviderModal = () => {
    setProviderMsg('')
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
    const preset = THIRD_PARTY_PROVIDER_PRESETS[0]
    setSelectedPresetId(preset.id)
    setDiscoveredIds(preset.models)
    setProviderDraft({
      id: preset.id,
      provider: preset.id,
      api: preset.api,
      label: preset.label,
      baseUrl: preset.baseUrl,
      model: preset.defaultModel,
      models: preset.models.map((m) => ({ ...m })),
      apiKey: '',
      isNew: true,
    })
    setAcpDraft({
      id: `acp-${Date.now().toString(36).slice(-4)}`,
      label: '',
      command: '',
      argsText: 'acp',
      cwd: '',
      envText: '',
      enabled: true,
      isNew: true,
    })
    setModalMode('preset')
  }

  const closeProviderModal = () => {
    setModalMode(null)
    setProviderDraft(null)
    setAcpDraft(null)
    setDiscoverMsg(null)
    setManualModelInput('')
    setShowApiKey(false)
  }

  const handleDiscoverModels = async () => {
    if (!providerDraft) return
    const baseUrl = providerDraft.baseUrl.trim()
    if (!baseUrl) {
      setDiscoverMsg({ text: '请先填写 Base URL', isError: true })
      return
    }
    setDiscoveringModels(true)
    setDiscoverMsg(null)
    try {
      const res = await rpc.invoke<ProviderModelsResponse>('llm.discoverModels', {
        api: providerDraft.api,
        baseUrl,
        ...(providerDraft.apiKey.trim() ? { apiKey: providerDraft.apiKey.trim() } : {}),
        providerId: providerDraft.id,
      })
      if (res && res.models.length > 0) {
        setDiscoveredIds(res.models)
        if (providerDraft.models.length === 0) {
          setProviderDraft((prev) =>
            prev
              ? {
                  ...prev,
                  models: res.models.slice(0, 6),
                  model: prev.model || res.models[0].id,
                }
              : prev
          )
        }
        setDiscoverMsg({
          text:
            res.source === 'endpoint'
              ? `已从接口获取到 ${res.models.length} 个模型，点击下方标签勾选加入`
              : `${res.error ? `拉取失败（${res.error}），` : ''}已显示目录中 ${res.models.length} 个模型`,
          isError: Boolean(res.error),
        })
      } else {
        setDiscoverMsg({
          text: res?.error || '未获取到模型，可手动输入 Model ID 添加',
          isError: true,
        })
      }
    } catch (err) {
      setDiscoverMsg({
        text: `获取失败：${err instanceof Error ? err.message : String(err)}`,
        isError: true,
      })
    } finally {
      setDiscoveringModels(false)
    }
  }

  const toggleModelInDraft = (item: LlmModelDescriptor) => {
    setProviderDraft((prev) => {
      if (!prev) return prev
      const exists = prev.models.some((m) => m.id === item.id)
      const nextModels = exists
        ? prev.models.filter((m) => m.id !== item.id)
        : [...prev.models, item]
      const nextDefault =
        exists && prev.model === item.id ? nextModels[0]?.id ?? '' : prev.model || item.id
      return { ...prev, models: nextModels, model: nextDefault }
    })
  }

  const handleAddManualModel = () => {
    const id = manualModelInput.trim()
    if (!id || !providerDraft) return
    setManualModelInput('')
    setProviderDraft((prev) => {
      if (!prev) return prev
      const exists = prev.models.some((m) => m.id === id)
      const nextModels = exists ? prev.models : [...prev.models, { id, label: id }]
      return { ...prev, models: nextModels, model: prev.model || id }
    })
  }

  const loadModelsForSearchBinding = useCallback(
    async (
      binding: AgentRoleBinding,
      refresh = false,
      silent = false
    ): Promise<ProviderModelsResponse | null> => {
      const cacheKey = makeModelsCacheKey(binding.providerKind, binding.providerId, binding.modelId)
      const baseKey = makeModelsCacheKey(binding.providerKind, binding.providerId)
      if (!refresh) {
        const cached =
          providerModelsCache.get(cacheKey) ?? providerModelsCache.get(baseKey)
        if (cached && cached.models.length > 0) {
          setSearchAgentModels(cached)
          if (providerModelsCache.has(cacheKey)) {
            return cached
          }
        }
      }
      const seq = ++searchModelsSeqRef.current
      if (!silent) setLoadingSearchModels(true)
      try {
        const res = await rpc.invoke<ProviderModelsResponse>(
          'agent.listModelsForProvider',
          binding.providerKind,
          binding.providerId,
          // ACP 智能体按模型上报思考等级，因此需请求所绑定模型对应的列表。
          {
            ...(refresh ? { refresh: true } : {}),
            ...(binding.modelId ? { modelId: binding.modelId } : {}),
          }
        )
        if (seq !== searchModelsSeqRef.current) return null
        const finalRes = res ?? { models: [], source: 'catalog' as const }
        if (finalRes.models.length > 0) {
          providerModelsCache.set(cacheKey, finalRes)
          providerModelsCache.set(baseKey, finalRes)
        }
        setSearchAgentModels(finalRes)
        return finalRes
      } catch (err) {
        if (seq !== searchModelsSeqRef.current) return null
        const fallback: ProviderModelsResponse = {
          models: [],
          source: 'catalog',
          error: err instanceof Error ? err.message : String(err),
        }
        setSearchAgentModels(fallback)
        return fallback
      } finally {
        if (!silent && seq === searchModelsSeqRef.current) setLoadingSearchModels(false)
      }
    },
    [rpc]
  )

  const loadModelsForRouterDraft = useCallback(
    async (
      encoded: string,
      modelId?: string,
      refresh = false,
      silent = false
    ): Promise<ProviderModelsResponse | null> => {
      if (!encoded) {
        routerDraftModelsSeqRef.current += 1
        setRouterDraftModels(null)
        return null
      }
      const sep = encoded.indexOf(':')
      if (sep <= 0) return null
      const kind = encoded.slice(0, sep) as 'llm' | 'acp'
      const id = encoded.slice(sep + 1)
      const cacheKey = makeModelsCacheKey(kind, id, modelId)
      const baseKey = makeModelsCacheKey(kind, id)
      if (!refresh) {
        const cached =
          providerModelsCache.get(cacheKey) ?? providerModelsCache.get(baseKey)
        if (cached && cached.models.length > 0) {
          setRouterDraftModels(cached)
          if (providerModelsCache.has(cacheKey)) return cached
        }
      }
      const seq = ++routerDraftModelsSeqRef.current
      if (!silent) setLoadingRouterDraftModels(true)
      try {
        const res = await rpc.invoke<ProviderModelsResponse>(
          'agent.listModelsForProvider',
          kind,
          id,
          {
            ...(refresh ? { refresh: true } : {}),
            ...(modelId ? { modelId } : {}),
          }
        )
        if (seq !== routerDraftModelsSeqRef.current) return null
        const finalRes = res ?? { models: [], source: 'catalog' as const }
        if (finalRes.models.length > 0) {
          providerModelsCache.set(cacheKey, finalRes)
          providerModelsCache.set(baseKey, finalRes)
        }
        setRouterDraftModels(finalRes)
        return finalRes
      } catch (err) {
        if (seq !== routerDraftModelsSeqRef.current) return null
        const fallback: ProviderModelsResponse = {
          models: [],
          source: 'catalog',
          error: err instanceof Error ? err.message : String(err),
        }
        setRouterDraftModels(fallback)
        return fallback
      } finally {
        if (!silent && seq === routerDraftModelsSeqRef.current) setLoadingRouterDraftModels(false)
      }
    },
    [rpc]
  )

  const searchAgentBinding = agentConfig?.agents?.searchAgent ?? null

  useEffect(() => {
    if (rightTab !== 'settings' || settingsTab !== 'agents' || !searchAgentBinding?.providerId) {
      return
    }
    const key = makeModelsCacheKey(
      searchAgentBinding.providerKind,
      searchAgentBinding.providerId,
      searchAgentBinding.modelId
    )
    const cached = providerModelsCache.get(key)
    if (cached) {
      setSearchAgentModels(cached)
      lastLoadedSearchBindingKeyRef.current = key
      return
    }
    if (lastLoadedSearchBindingKeyRef.current === key) return
    lastLoadedSearchBindingKeyRef.current = key
    // 已保存模型时静默拉取列表，避免每次进入设置页闪现“正在加载模型...”
    void loadModelsForSearchBinding(searchAgentBinding, false, Boolean(searchAgentBinding.modelId))
  }, [
    rightTab,
    settingsTab,
    searchAgentBinding?.providerKind,
    searchAgentBinding?.providerId,
    searchAgentBinding?.modelId,
    loadModelsForSearchBinding,
  ])

  const handleChangeSearchProvider = async (encoded: string) => {
    const keepRouterId =
      searchAgentBinding?.routerId !== undefined
        ? { routerId: searchAgentBinding.routerId }
        : {}
    if (!encoded) {
      searchModelsSeqRef.current += 1
      lastLoadedSearchBindingKeyRef.current = null
      setSearchAgentModels(null)
      const updated = await rpc
        .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: undefined } })
        .catch(() => null)
      if (updated) setAgentConfig(updated)
      return
    }
    const sep = encoded.indexOf(':')
    if (sep <= 0) return
    const kind = encoded.slice(0, sep) as 'llm' | 'acp'
    const id = encoded.slice(sep + 1)
    const fallbackModel =
      kind === 'llm' ? providers.find((p) => p.id === id)?.model ?? '' : 'default'
    const nextBinding: AgentRoleBinding = {
      providerKind: kind,
      providerId: id,
      modelId: fallbackModel,
      // 选项 ID 因提供商而异（ACP 智能体会自行上报），因此先从默认值开始。
      reasoningEffort: 'default',
      ...keepRouterId,
    }
    // 立即持久化提供商切换，避免在等待 ACP 探测期间切换标签/关窗导致丢失
    lastLoadedSearchBindingKeyRef.current = makeModelsCacheKey(
      nextBinding.providerKind,
      nextBinding.providerId,
      nextBinding.modelId
    )
    const immediateUpdated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: nextBinding } })
      .catch(() => null)
    if (immediateUpdated) {
      setAgentConfig(immediateUpdated)
      if (isSearchRoleSession()) {
        setComposerTarget(nextBinding)
        setReasoningEffort(nextBinding.reasoningEffort ?? 'default')
      }
      setAgentSavedMsg('已保存搜索智能体配置')
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }

    const res = await loadModelsForSearchBinding(nextBinding, false)
    if (res === null) return
    const resolvedModel =
      res.models.length > 0
        ? res.models.some((m) => m.id === fallbackModel)
          ? fallbackModel
          : res.models[0].id
        : fallbackModel
    if (resolvedModel !== fallbackModel) {
      const finalBinding: AgentRoleBinding = { ...nextBinding, modelId: resolvedModel }
      const updated = await rpc
        .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: finalBinding } })
        .catch(() => null)
      if (updated) {
        lastLoadedSearchBindingKeyRef.current = makeModelsCacheKey(
          finalBinding.providerKind,
          finalBinding.providerId,
          finalBinding.modelId
        )
        setAgentConfig(updated)
        if (isSearchRoleSession()) {
          setComposerTarget(finalBinding)
          setReasoningEffort(finalBinding.reasoningEffort ?? 'default')
        }
        // 思考等级列表跟随模型变化，首次获取的是回退模型的列表。
        void loadModelsForSearchBinding(finalBinding, false, true)
        setAgentSavedMsg('已保存搜索智能体配置')
        setTimeout(() => setAgentSavedMsg(''), 2000)
      }
    }
  }

  const handleChangeSearchModel = async (modelId: string) => {
    if (!searchAgentBinding) return
    const finalBinding: AgentRoleBinding = { ...searchAgentBinding, modelId }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: finalBinding } })
      .catch(() => null)
    if (updated) {
      lastLoadedSearchBindingKeyRef.current = `${finalBinding.providerKind}:${finalBinding.providerId}:${finalBinding.modelId}`
      setAgentConfig(updated)
      if (isSearchRoleSession()) setComposerTarget(finalBinding)
      setAgentSavedMsg('已保存搜索智能体配置')
      setTimeout(() => setAgentSavedMsg(''), 2000)
      // 思考等级列表从属于具体模型：为新模型重新加载，若不支持原强度则重置为默认。
      const res = await loadModelsForSearchBinding(finalBinding, false, true)
      if (res) {
        const curEffort = finalBinding.reasoningEffort ?? 'default'
        const nextEffortOptions =
          res.reasoningOptions && res.reasoningOptions.length > 0
            ? res.reasoningOptions
            : REASONING_EFFORT_OPTIONS
        if (curEffort !== 'default' && !nextEffortOptions.some((o) => o.id === curEffort)) {
          const resetBinding: AgentRoleBinding = { ...finalBinding, reasoningEffort: 'default' }
          const resetUpdated = await rpc
            .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: resetBinding } })
            .catch(() => null)
          if (resetUpdated) {
            setAgentConfig(resetUpdated)
            if (isSearchRoleSession()) setReasoningEffort('default')
          }
        }
      }
    }
  }

  const handleChangeSearchReasoning = async (reasoningEffort: string) => {
    if (!searchAgentBinding) return
    const finalBinding: AgentRoleBinding = { ...searchAgentBinding, reasoningEffort }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { agents: { searchAgent: finalBinding } })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      if (isSearchRoleSession()) setReasoningEffort(reasoningEffort)
      setAgentSavedMsg('已保存搜索智能体配置')
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
  }

  const handleChangeSearchRouter = async (routerId: string) => {
    const baseBinding: AgentRoleBinding = searchAgentBinding ?? {
      providerKind: 'llm',
      providerId: activeProviderId || 'mock-demo',
      modelId: activeProviderModel || 'superagent-demo-v1',
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', {
        agents: { searchAgent: { ...baseBinding, routerId } },
      })
      .catch(() => null)
    if (updated) {
      setAgentConfig(updated)
      setAgentSavedMsg('已保存搜索路由绑定')
      setTimeout(() => setAgentSavedMsg(''), 2000)
    }
  }

  const handleSaveRouterDraft = async () => {
    if (!routerDraft || !routerDraft.name.trim()) return
    const existing = routerDraft.id
      ? routers.find((r) => r.id === routerDraft.id)
      : undefined
    const listTargets = routerDraft.scopeTargets
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    // P1-5：保留既有高级 scope 字段（allowedRootPaths / delegateToRouterIds / tagMatch / includeUngrouped），并清理互斥目标字段
    const scope: RouterAgentConfig['scope'] = {
      ...(existing?.scope ?? {}),
      mode: routerDraft.scopeMode,
      allowCreateWorkspace: routerDraft.allowCreateWorkspace,
      includeUngrouped:
        routerDraft.scopeMode === 'all'
          ? true
          : (existing?.scope.includeUngrouped ?? false),
    }
    if (routerDraft.scopeMode === 'explicit') {
      scope.workspaceIds = listTargets
      delete scope.tags
      delete scope.tagMatch
      delete scope.pathPatterns
    } else if (routerDraft.scopeMode === 'tags') {
      scope.tags = listTargets
      scope.tagMatch = existing?.scope.tagMatch ?? 'any'
      delete scope.workspaceIds
      delete scope.pathPatterns
    } else if (routerDraft.scopeMode === 'path-glob') {
      scope.pathPatterns = listTargets
      delete scope.workspaceIds
      delete scope.tags
      delete scope.tagMatch
    } else {
      delete scope.workspaceIds
      delete scope.tags
      delete scope.tagMatch
      delete scope.pathPatterns
    }
    const toolAllow = routerDraft.toolAllow
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    // P1-5：保留既有高级 toolPolicy 开关（deny / includeDesktopTools / includePluginTools / includeMcpTools）
    let runtime: RouterAgentConfig['runtime'] = { runtimeId: 'builtin' }
    if (routerDraft.providerEncoded) {
      const sep = routerDraft.providerEncoded.indexOf(':')
      if (sep > 0) {
        const kind = routerDraft.providerEncoded.slice(0, sep) as 'llm' | 'acp'
        const id = routerDraft.providerEncoded.slice(sep + 1)
        runtime =
          kind === 'acp'
            ? {
                runtimeId: id,
                providerKind: 'acp',
                providerId: id,
                ...(routerDraft.modelId.trim() ? { modelId: routerDraft.modelId.trim() } : {}),
                ...(routerDraft.reasoningEffort && routerDraft.reasoningEffort !== 'default'
                  ? { reasoningEffort: routerDraft.reasoningEffort }
                  : {}),
              }
            : {
                runtimeId: 'builtin',
                providerKind: 'llm',
                providerId: id,
                ...(routerDraft.modelId.trim() ? { modelId: routerDraft.modelId.trim() } : {}),
                ...(routerDraft.reasoningEffort && routerDraft.reasoningEffort !== 'default'
                  ? { reasoningEffort: routerDraft.reasoningEffort }
                  : {}),
              }
      }
    }

    const payload: Partial<RouterAgentConfig> & { name: string } = {
      name: routerDraft.name.trim(),
      description: routerDraft.description.trim() || undefined,
      enabled: routerDraft.enabled,
      priority: Number.isFinite(routerDraft.priority) ? routerDraft.priority : 50,
      runtime,
      scope,
      sessionStrategy: routerDraft.sessionStrategy,
      toolPolicy: {
        ...(existing?.toolPolicy ?? {}),
        allow: toolAllow.length > 0 ? toolAllow : ['router.*'],
        includeDesktopTools: existing?.toolPolicy?.includeDesktopTools ?? false,
        includePluginTools: existing?.toolPolicy?.includePluginTools ?? false,
        includeMcpTools: existing?.toolPolicy?.includeMcpTools ?? false,
      },
      systemPrompt: routerDraft.systemPrompt,
    }
    try {
      if (routerDraft.id) {
        await rpc.invoke('router.update', routerDraft.id, payload)
        setRouterMsg(`已更新路由「${payload.name}」`)
      } else {
        const created = await rpc.invoke<RouterAgentConfig>('router.create', payload)
        if (created?.id) setSelectedRouterId(created.id)
        setRouterMsg(`已新建路由「${payload.name}」`)
      }
      setRouterDraft(null)
      await refreshRouters()
    } catch (err) {
      setRouterMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveTriggerDraft = async () => {
    if (!triggerDraft || !selectedRouterId || !triggerDraft.name.trim()) return
    let config: Record<string, unknown> = {}
    if (triggerDraft.providerType === 'git.local') {
      config = {
        ...(triggerDraft.workspaceId.trim() ? { workspaceId: triggerDraft.workspaceId.trim() } : {}),
        ...(triggerDraft.repoPath.trim() ? { repoPath: triggerDraft.repoPath.trim() } : {}),
        pollIntervalMs: Math.max(3000, Number(triggerDraft.pollIntervalMs) || 15000),
      }
    } else if (triggerDraft.providerType === 'github.repo') {
      config = {
        owner: triggerDraft.owner.trim(),
        repo: triggerDraft.repo.trim(),
        authMode: triggerDraft.authMode,
        tokenEnvVar: triggerDraft.tokenEnvVar.trim() || 'GITHUB_TOKEN',
        pollIntervalMs:
          triggerDraft.authMode === 'anonymous'
            ? Math.max(300000, Number(triggerDraft.pollIntervalMs) || 300000)
            : Math.max(15000, Number(triggerDraft.pollIntervalMs) || 60000),
      }
    } else {
      try {
        config = JSON.parse(triggerDraft.customConfigJson || '{}') as Record<string, unknown>
      } catch {
        setRouterMsg('触发器自定义配置 JSON 格式无效')
        return
      }
    }
    try {
      await rpc.invoke('router.createTrigger', {
        routerId: selectedRouterId,
        providerType: triggerDraft.providerType,
        name: triggerDraft.name.trim(),
        events: triggerDraft.events,
        config,
        enabled: true,
        ...(triggerDraft.workspaceId.trim() ? { workspaceId: triggerDraft.workspaceId.trim() } : {}),
      })
      setTriggerDraft(null)
      setRouterMsg('已创建并启动触发器')
      await refreshRouters()
    } catch (err) {
      setRouterMsg(err instanceof Error ? err.message : String(err))
    }
  }

  const handleDeleteProvider = async (id: string) => {
    await rpc.invoke('llm.deleteProvider', id).catch(() => undefined)
    setProviderMsg(`已删除提供商 ${id}`)
    await refreshMeta()
  }

  const handleSaveAcp = async () => {
    if (!acpDraft || !agentConfig) return
    const id = acpDraft.id.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    const command = acpDraft.command.trim()
    if (!id || !command) return
    const args = acpDraft.argsText
      .trim()
      .split(/\s+/)
      .filter(Boolean)
    const env: Record<string, string> = {}
    for (const line of acpDraft.envText.split(/\r?\n/)) {
      const idx = line.indexOf('=')
      if (idx > 0) {
        const k = line.slice(0, idx).trim()
        const v = line.slice(idx + 1)
        if (k) env[k] = v
      }
    }
    const entry: AgentExternalRuntimeConfig = {
      enabled: acpDraft.enabled,
      protocol: 'acp',
      label: acpDraft.label.trim() || `${id} (ACP)`,
      command,
      args,
      ...(acpDraft.cwd.trim() ? { cwd: acpDraft.cwd.trim() } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
    }
    const nextExternal = {
      ...(agentConfig.externalRuntimes ?? {}),
      [id]: entry,
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { externalRuntimes: nextExternal })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    setProviderMsg(`已保存 ACP 智能体「${entry.label}」`)
    closeProviderModal()
    await refreshMeta()
  }

  const handleDeleteAcp = async (id: string) => {
    if (!agentConfig) return
    const nextExternal = { ...(agentConfig.externalRuntimes ?? {}) }
    delete nextExternal[id]
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { externalRuntimes: nextExternal })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    await refreshMeta()
  }

  const handleToggleAcpEnabled = async (id: string, enabled: boolean) => {
    if (!agentConfig) return
    const cur = agentConfig.externalRuntimes?.[id]
    if (!cur) return
    const nextExternal = {
      ...(agentConfig.externalRuntimes ?? {}),
      [id]: { ...cur, enabled },
    }
    const updated = await rpc
      .invoke<AgentConfig>('agent.updateConfig', { externalRuntimes: nextExternal })
      .catch(() => null)
    if (updated) setAgentConfig(updated)
    await refreshMeta()
  }

  const handleTestAcp = async (id: string) => {
    setAcpTestResults((prev) => ({ ...prev, [id]: 'testing' }))
    const res = await rpc
      .invoke<AcpTestResult>('agent.testAcpRuntime', id)
      .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    setAcpTestResults((prev) => ({ ...prev, [id]: res }))
  }

  const handleReloadMcp = async () => {
    const next = await rpc.invoke<McpServerHealth[]>('agent.reloadMcpServers').catch(() => [])
    if (Array.isArray(next)) setMcpHealth(next)
  }

  const handleAddMemory = async () => {
    const text = newMemoryText.trim()
    if (!text) return
    const tags = newMemoryTags
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)
    await rpc.invoke('agent.addMemory', text, tags, activeSessionId ?? undefined)
    setNewMemoryText('')
    setNewMemoryTags('')
    const next = await rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => [])
    if (Array.isArray(next)) setMemories(next)
  }

  const renderedMessages = activeSession?.messages ?? []
  const isBusy = Boolean(activeRunForSession || draft)
  const activeWorkspace = activeSession?.workspaceId
    ? workspaces.find((w) => w.id === activeSession.workspaceId) ?? null
    : null
  const deckDirs = getDeckDirections(deckState?.pagerSide ?? deckConfig?.pagerSide ?? 'right')
  const enterKeyLabel = deckDirs.enterDir === 'r' ? 'Win+→' : 'Win+←'

  const panelBody = (
    <>
        {/* 顶栏 */}
        <header
          className="h-12 shrink-0 flex items-center gap-2 px-3"
          style={{ borderBottom: '1px solid var(--desk-separator)' }}
        >
          <button
            onClick={() => setDrawerOpen((v) => !v)}
            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
            title="切换会话列表"
            aria-label="切换会话列表"
          >
            <PanelLeft size={14} />
          </button>

          <Bot size={17} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
          <span className="desk-title shrink-0">桌面智体</span>
          {activeWorkspace && (
            <span className="desk-chip shrink-0 flex items-center gap-1" title={activeWorkspace.rootPath || activeWorkspace.name}>
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: activeWorkspace.color || 'var(--desk-accent)' }}
              />
              {activeWorkspace.name}
            </span>
          )}

          {agentStatus.runningCount > 0 && (
            <span className="desk-chip shrink-0 flex items-center gap-1" style={{ color: 'var(--desk-accent)' }}>
              <Loader2 size={11} className="animate-spin" />
              运行中 {agentStatus.runningCount}
            </span>
          )}
          {agentStatus.waitingApprovalCount > 0 && (
            <span
              className="desk-chip shrink-0"
              style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
            >
              待审批 {agentStatus.waitingApprovalCount}
            </span>
          )}
          {initialContext?.targetPluginId && (
            <span className="desk-chip shrink-0" title="上下文目标挂件">
              <Sparkles size={10} />
              {initialContext.targetPluginId}
            </span>
          )}

          <div className="flex-1" />

          {isHome && onSwitchToDeck && (
            <button
              onClick={onSwitchToDeck}
              className="desk-btn desk-btn-sm desk-pressable"
              title={`切换到窗口翻页 (${enterKeyLabel})`}
            >
              {deckDirs.enterDir === 'l' && <ChevronLeft size={13} />}
              <Layers size={13} style={{ color: 'var(--desk-accent)' }} />
              <span>翻页</span>
              {deckState && deckState.pages.length > 0 && (
                <span className="desk-chip tabular-nums">{deckState.pages.length}</span>
              )}
              <kbd className="desk-kbd hidden lg:inline">{enterKeyLabel}</kbd>
              {deckDirs.enterDir === 'r' && <ChevronRight size={13} />}
            </button>
          )}

          <button
            onClick={() => setRightTab((t) => (t === 'memory' ? 'none' : 'memory'))}
            className={`desk-btn desk-btn-sm desk-pressable ${rightTab === 'memory' ? 'desk-btn-primary' : 'desk-btn-ghost'}`}
            title="管理长期记忆"
          >
            <Brain size={13} />
            <span>记忆</span>
          </button>

          <button
            onClick={() => setRightTab((t) => (t === 'settings' ? 'none' : 'settings'))}
            className={`desk-btn desk-btn-sm desk-btn-icon desk-pressable ${rightTab === 'settings' ? 'desk-btn-primary' : 'desk-btn-ghost'}`}
            title="智体策略、模型与窗口翻页设置"
            aria-label="智体设置"
          >
            <Settings size={14} />
          </button>

          {!isHome && (
            <button
              onClick={onClose}
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
              title="关闭 (Esc) · 后台运行不会中止"
              aria-label="关闭"
            >
              <X size={14} />
            </button>
          )}
        </header>

        {/* 主三栏内容区 */}
        <div className="flex-1 min-h-0 flex">
          {/* 左侧：Paseo 风格的工作区会话侧栏 */}
          {drawerOpen && rightTab !== 'settings' && (
            <WorkspaceSidebar
              workspaces={workspaces}
              sessions={sessions}
              activeSessionId={activeSessionId}
              primarySearchRouterSessionId={(() => {
                const targetId =
                  searchAgentBinding?.routerId === undefined
                    ? DEFAULT_SEARCH_ROUTER_ID
                    : searchAgentBinding.routerId
                return targetId
                  ? routers.find((r) => r.id === targetId)?.persistentSessionId
                  : undefined
              })()}
              agentStatus={agentStatus}
              pendingApprovalSessionIds={pendingApprovalSessionIds}
              width={sidebarWidth}
              onResizeWidth={handleResizeSidebar}
              onSelectSession={(id) => {
                const picked = sessions.find((s) => s.id === id)
                if (picked?.sessionKind !== 'router') {
                  userOverrodeSearchRoleRef.current = true
                }
                setDraft(null)
                setErrorBanner(null)
                void loadSession(id)
              }}
              onCreateSession={(wsId) => {
                userOverrodeSearchRoleRef.current = true
                void handleCreateSession(wsId)
              }}
              onPinSession={(id, pinned) => {
                void rpc.invoke('agent.pinSession', id, pinned).then(() => refreshSessions())
              }}
              onRenameSession={(id, title) => {
                void rpc.invoke('agent.renameSession', id, title).then(() => refreshSessions())
              }}
              onMoveSession={(id, wsId) => {
                void rpc.invoke('agent.moveSessionToWorkspace', id, wsId).then(async () => {
                  await refreshSessions()
                  if (activeSessionId === id) await loadSession(id)
                })
              }}
              onDeleteSession={(id) => {
                void rpc.invoke('agent.deleteSession', id).then(async () => {
                  const rest = await refreshSessions()
                  if (activeSessionId === id) {
                    const fallback = rest.find((s) => s.sessionKind !== 'router') ?? rest[0]
                    if (fallback) await loadSession(fallback.id)
                    else {
                      setActiveSessionId(null)
                      setActiveSession(null)
                    }
                  }
                })
              }}
              onCreateWorkspace={async (input) => {
                await rpc.invoke('agent.createWorkspace', input)
                await refreshSessions()
              }}
              onUpdateWorkspace={(id, patch) => {
                void rpc.invoke('agent.updateWorkspace', id, patch).then(() => refreshSessions())
              }}
              onDeleteWorkspace={(id) => {
                void rpc.invoke('agent.deleteWorkspace', id).then(() => refreshSessions())
              }}
              onPickDirectory={() => rpc.invoke<string | null>('agent.pickDirectory').catch(() => null)}
              onOpenPath={(dir) => {
                void rpc.invoke('os.openPath', dir).catch(() => undefined)
              }}
            />
          )}

          {/* 中间：设置工作区 或 对话 + 审批 + 输入框 */}
          {rightTab === 'settings' ? (
            <section className="flex-1 min-w-0 flex flex-col min-h-0">
              <div
                className="px-4 py-2.5 flex items-center justify-between gap-3 shrink-0"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <div className="desk-segmented" role="tablist">
                  <button
                    data-active={settingsTab === 'providers'}
                    onClick={() => setSettingsTab('providers')}
                    className="desk-segmented-item text-[12px]"
                  >
                    模型提供商
                  </button>
                  <button
                    data-active={settingsTab === 'agents'}
                    onClick={() => setSettingsTab('agents')}
                    className="desk-segmented-item text-[12px]"
                  >
                    智能体
                  </button>
                  <button
                    data-active={settingsTab === 'policy'}
                    onClick={() => setSettingsTab('policy')}
                    className="desk-segmented-item text-[12px]"
                  >
                    审批与 MCP
                  </button>
                  <button
                    data-active={settingsTab === 'deck'}
                    onClick={() => setSettingsTab('deck')}
                    className="desk-segmented-item text-[12px]"
                  >
                    窗口与翻页
                  </button>
                </div>
                <button
                  onClick={() => setRightTab('none')}
                  className="desk-btn desk-btn-sm desk-pressable"
                >
                  返回对话
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-3 text-[12px]">
                {settingsTab === 'providers' && (() => {
                  const builtinAcpSet = new Set<string>(BUILTIN_ACP_AGENT_IDS)
                  const acpEntries = Object.entries(agentConfig?.externalRuntimes ?? {})
                    .filter(([, cfg]) => cfg.protocol === 'acp')
                    .sort(([a], [b]) => {
                      const ai = BUILTIN_ACP_AGENT_IDS.indexOf(a as (typeof BUILTIN_ACP_AGENT_IDS)[number])
                      const bi = BUILTIN_ACP_AGENT_IDS.indexOf(b as (typeof BUILTIN_ACP_AGENT_IDS)[number])
                      if (ai >= 0 && bi >= 0) return ai - bi
                      if (ai >= 0) return -1
                      if (bi >= 0) return 1
                      return a.localeCompare(b)
                    })

                  return (
                    <>
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold">模型提供商与本地 ACP 智能体</div>
                          <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            默认内置本地 ACP 智能体（opencode / agy / dsh）；DeepSeek、OpenAI、Claude、Gemini、Ollama 等请通过「添加自定义提供商」按预设或自定义 API 添加
                          </div>
                        </div>
                        <button
                          onClick={openAddProviderModal}
                          className="desk-btn desk-btn-sm desk-btn-primary desk-pressable shrink-0"
                        >
                          <Plus size={12} /> 添加自定义提供商
                        </button>
                      </div>

                      {providerMsg && (
                        <div className="text-[11px] px-2.5 py-1.5 rounded-lg desk-card" style={{ color: 'var(--desk-accent)' }}>
                          {providerMsg}
                        </div>
                      )}

                      <div
                        className="flex flex-col"
                        style={{ borderTop: '1px solid var(--desk-separator)' }}
                      >
                        {providers.map((p) => {
                          const isActive = p.id === activeProviderId
                          const modelCount = p.models?.length ?? (p.model ? 1 : 0)
                          return (
                            <div
                              key={`llm-${p.id}`}
                              className="py-3 flex items-center justify-between gap-3"
                              style={{ borderBottom: '1px solid var(--desk-separator)' }}
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="font-semibold truncate">{p.label}</span>
                                  <span className="desk-chip">{p.provider === 'mock-demo' ? '内置演示' : p.api || p.provider}</span>
                                  <span className={`desk-chip ${p.enabled !== false ? 'desk-chip-success' : ''}`}>
                                    {p.enabled !== false ? '已开启' : '已关闭'}
                                  </span>
                                  {isActive && <span className="desk-chip desk-chip-success">当前启用</span>}
                                  {p.hasApiKey && <span className="desk-chip">已配置 Key</span>}
                                </div>
                                <div className="text-[11px] font-mono mt-0.5 truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                                  {p.model}（{modelCount} 个模型）· {p.baseUrl}
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                <PillSwitch
                                  checked={p.enabled !== false}
                                  onChange={(next) => void handleToggleLlmEnabled(p, next)}
                                  ariaLabel={`启用 ${p.label}`}
                                />
                                {!isActive && (
                                  <button
                                    onClick={() => {
                                      void (async () => {
                                        if (p.enabled === false) {
                                          await handleToggleLlmEnabled(p, true)
                                        }
                                        await rpc.invoke('llm.setActiveProvider', p.id)
                                        await refreshMeta()
                                      })()
                                    }}
                                    className="desk-btn desk-btn-sm desk-pressable"
                                  >
                                    设为当前
                                  </button>
                                )}
                                {p.id !== 'mock-demo' && (
                                  <button
                                    onClick={() => {
                                      setProviderMsg('')
                                      setDiscoverMsg(null)
                                      setManualModelInput('')
                                      setShowApiKey(false)
                                      const existingModels =
                                        p.models && p.models.length > 0
                                          ? p.models.map((m) => ({ ...m }))
                                          : p.model
                                            ? [{ id: p.model, label: p.model }]
                                            : []
                                      setDiscoveredIds(existingModels)
                                      setProviderDraft({
                                        id: p.id,
                                        provider: p.provider,
                                        api: p.api ?? 'openai-completions',
                                        label: p.label,
                                        baseUrl: p.baseUrl,
                                        model: p.model,
                                        models: existingModels,
                                        apiKey: '',
                                        isNew: false,
                                      })
                                      setModalMode('custom-api')
                                    }}
                                    className="desk-btn desk-btn-sm desk-pressable"
                                  >
                                    编辑
                                  </button>
                                )}
                                {p.id !== 'mock-demo' && (
                                  <button
                                    onClick={() => void handleDeleteProvider(p.id)}
                                    className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                                    title="删除提供商"
                                    aria-label={`删除 ${p.label}`}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}

                        {acpEntries.map(([id, cfg]) => {
                          const testSt = acpTestResults[id]
                          const isBuiltin = builtinAcpSet.has(id)
                          return (
                            <div
                              key={`acp-${id}`}
                              className="py-3 flex flex-col gap-1.5"
                              style={{ borderBottom: '1px solid var(--desk-separator)' }}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0 flex items-center gap-2 flex-wrap">
                                  <span className="font-semibold truncate">{cfg.label || `${id} (ACP)`}</span>
                                  <span className="desk-chip">ACP 本地智能体</span>
                                  {isBuiltin && <span className="desk-chip">默认内置</span>}
                                  <span className={`desk-chip ${cfg.enabled ? 'desk-chip-success' : ''}`}>
                                    {cfg.enabled ? '已开启' : '已关闭'}
                                  </span>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  <PillSwitch
                                    checked={cfg.enabled}
                                    onChange={(next) => void handleToggleAcpEnabled(id, next)}
                                    ariaLabel={`启用 ${cfg.label || id}`}
                                  />
                                  <button
                                    onClick={() => void handleTestAcp(id)}
                                    disabled={testSt === 'testing'}
                                    className="desk-btn desk-btn-sm desk-pressable"
                                  >
                                    {testSt === 'testing' ? '测试中...' : '测试连接'}
                                  </button>
                                  <button
                                    onClick={() => {
                                      setProviderMsg('')
                                      setAcpDraft({
                                        id,
                                        label: cfg.label ?? '',
                                        command: cfg.command ?? '',
                                        argsText: (cfg.args ?? []).join(' '),
                                        cwd: cfg.cwd ?? '',
                                        envText: Object.entries(cfg.env ?? {})
                                          .map(([k, v]) => `${k}=${v}`)
                                          .join('\n'),
                                        enabled: cfg.enabled,
                                        isNew: false,
                                      })
                                      setModalMode('acp')
                                    }}
                                    className="desk-btn desk-btn-sm desk-pressable"
                                  >
                                    编辑
                                  </button>
                                  {!isBuiltin && (
                                    <button
                                      onClick={() => void handleDeleteAcp(id)}
                                      className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                                      title="删除"
                                      aria-label={`删除 ${id}`}
                                    >
                                      <Trash2 size={12} />
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="text-[11px] font-mono truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                                {cfg.command || '(未设置命令)'} {(cfg.args ?? []).join(' ')}
                                {cfg.cwd ? ` · cwd: ${cfg.cwd}` : ''}
                              </div>
                              {testSt && testSt !== 'testing' && (
                                <div
                                  className="text-[11px]"
                                  style={{ color: testSt.ok ? 'var(--desk-success)' : 'var(--desk-danger)' }}
                                >
                                  {testSt.ok
                                    ? `连接成功：${testSt.agentName ?? id}${testSt.agentVersion ? ` v${testSt.agentVersion}` : ''}（ACP v${testSt.protocolVersion ?? '?'}）`
                                    : `连接失败：${testSt.error}`}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )
                })()}

                {settingsTab === 'agents' && (() => {
                  const acpEntries = Object.entries(agentConfig?.externalRuntimes ?? {}).filter(
                    ([, cfg]) => cfg.protocol === 'acp'
                  )
                  const selectedProviderValue = searchAgentBinding?.providerId
                    ? `${searchAgentBinding.providerKind}:${searchAgentBinding.providerId}`
                    : ''
                  const availableModels = searchAgentModels?.models ?? []
                  const currentModelValue = searchAgentBinding?.modelId ?? ''
                  const hasModelInList = availableModels.some((m) => m.id === currentModelValue)
                  // ACP 智能体会上报自身的思考强度选项；模型 API 使用通用列表。
                  const effortOptions =
                    searchAgentModels?.reasoningOptions && searchAgentModels.reasoningOptions.length > 0
                      ? searchAgentModels.reasoningOptions
                      : REASONING_EFFORT_OPTIONS
                  const currentEffortValue = searchAgentBinding?.reasoningEffort ?? 'default'
                  const hasEffortInList = effortOptions.some((o) => o.id === currentEffortValue)

                  return (
                    <div className="flex flex-col gap-3">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <div className="font-semibold">智能体绑定</div>
                          <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            为不同桌面入口指定使用的提供商（模型 API 或本地 ACP 智能体）、对应模型与思考强度
                          </div>
                        </div>
                        {agentSavedMsg && (
                          <span className="desk-chip desk-chip-success shrink-0">{agentSavedMsg}</span>
                        )}
                      </div>

                      <div className="desk-card px-4 py-3 flex flex-wrap items-center gap-x-4 gap-y-2.5">
                        <div className="flex items-center gap-2.5 min-w-[220px] max-w-[320px] flex-1 basis-[240px]">
                          <div
                            className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                            style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
                          >
                            <Search size={15} />
                          </div>
                          <div className="min-w-0">
                            <div className="font-semibold text-[12.5px]">搜索智能体</div>
                            <div className="text-[11px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                              Spotlight (Alt + 空格) 中按 Ctrl + Enter 发起提问时使用
                            </div>
                          </div>
                        </div>

                        {/* 提供商、模型与思考强度并排展示：左侧为提供商，
                            中间模型自适应拉伸，最右侧为思考强度与刷新按钮。 */}
                        <div className="flex items-center gap-2 flex-1 min-w-[320px] flex-wrap">
                          <select
                            aria-label="搜索智能体提供商"
                            value={selectedProviderValue}
                            onChange={(e) => void handleChangeSearchProvider(e.target.value)}
                            className="desk-field h-8 text-[12px] py-0 px-2.5 w-[190px] shrink-0"
                          >
                            <option value="">选择提供商...</option>
                            <optgroup label="模型 API 提供商">
                              {providers.map((p) => (
                                <option key={`opt-llm-${p.id}`} value={`llm:${p.id}`}>
                                  {p.label}
                                </option>
                              ))}
                            </optgroup>
                            {acpEntries.length > 0 && (
                              <optgroup label="本地 ACP 智能体">
                                {acpEntries.map(([id, cfg]) => (
                                  <option key={`opt-acp-${id}`} value={`acp:${id}`}>
                                    {cfg.label || `${id} (ACP)`}
                                    {!cfg.enabled ? '（未开启）' : ''}
                                  </option>
                                ))}
                              </optgroup>
                            )}
                          </select>

                          {selectedProviderValue && (
                            <>
                              <select
                                aria-label="搜索智能体模型"
                                value={currentModelValue}
                                disabled={loadingSearchModels}
                                onChange={(e) => void handleChangeSearchModel(e.target.value)}
                                className="desk-field h-8 text-[12px] py-0 px-2.5 flex-1 min-w-[140px] disabled:opacity-60"
                              >
                                {loadingSearchModels && <option value={currentModelValue}>正在加载模型...</option>}
                                {!loadingSearchModels && availableModels.length === 0 && !currentModelValue && (
                                  <option value="">暂无可用模型</option>
                                )}
                                {!hasModelInList && currentModelValue && (
                                  <option value={currentModelValue}>{currentModelValue}</option>
                                )}
                                {availableModels.map((m) => (
                                  <option key={m.id} value={m.id}>
                                    {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
                                  </option>
                                ))}
                              </select>
                              <span
                                className="text-[11px] shrink-0 pl-1"
                                style={{ color: 'var(--desk-text-secondary)' }}
                              >
                                思考强度
                              </span>
                              <select
                                aria-label="搜索智能体思考强度"
                                title="思考强度"
                                value={currentEffortValue}
                                onChange={(e) => void handleChangeSearchReasoning(e.target.value)}
                                className="desk-field h-8 text-[12px] py-0 px-2.5 w-[112px] shrink-0"
                              >
                                {!hasEffortInList && (
                                  <option value={currentEffortValue}>
                                    {currentEffortValue === 'default' ? '默认' : currentEffortValue}
                                  </option>
                                )}
                                {effortOptions.map((o) => (
                                  <option key={o.id} value={o.id}>
                                    {o.label}
                                  </option>
                                ))}
                              </select>
                              <button
                                onClick={() =>
                                  searchAgentBinding &&
                                  void loadModelsForSearchBinding(searchAgentBinding, true)
                                }
                                disabled={loadingSearchModels}
                                className="desk-btn desk-btn-sm desk-btn-icon desk-pressable shrink-0"
                                title="刷新模型列表"
                                aria-label="刷新模型列表"
                              >
                                {loadingSearchModels ? (
                                  <Loader2 size={12} className="animate-spin" />
                                ) : (
                                  <RefreshCw size={12} />
                                )}
                              </button>
                            </>
                          )}
                        </div>
                      </div>

                      {searchAgentModels?.error && (
                        <div className="text-[11px] px-2.5" style={{ color: 'var(--desk-warning)' }}>
                          拉取模型提示：{searchAgentModels.error}
                        </div>
                      )}
                      {selectedProviderValue && !loadingSearchModels && searchAgentModels && (
                        <div className="text-[11px] px-1" style={{ color: 'var(--desk-text-secondary)' }}>
                          模型来源：
                          {searchAgentModels.source === 'endpoint'
                            ? 'API 实时获取'
                            : searchAgentModels.source === 'acp'
                              ? 'ACP 智能体上报'
                              : '内置目录 / 默认值'}
                        </div>
                      )}

                      {/* 搜索入口关联的路由 Agent */}
                      <div className="desk-card px-4 py-3 flex flex-wrap items-center justify-between gap-3">
                        <div className="min-w-[200px]">
                          <div className="text-[12.5px] font-semibold">关联路由 Agent</div>
                          <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            控制 Spotlight 搜索提问是否先交给路由 Agent 统筹工作区与触发器
                          </div>
                        </div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <select
                            aria-label="搜索入口关联路由 Agent"
                            value={
                              searchAgentBinding?.routerId === undefined
                                ? DEFAULT_SEARCH_ROUTER_ID
                                : searchAgentBinding.routerId
                            }
                            onChange={(e) => void handleChangeSearchRouter(e.target.value)}
                            className="desk-field h-8 text-[12px] py-0 px-2.5 min-w-[220px]"
                          >
                            <option value="">不使用路由（直连模型）</option>
                            {routers.map((r) => (
                              <option key={`sr-${r.id}`} value={r.id}>
                                {r.name}
                                {!r.enabled ? '（已停用）' : ''}
                              </option>
                            ))}
                          </select>
                          {(() => {
                            const boundId =
                              searchAgentBinding?.routerId === undefined
                                ? DEFAULT_SEARCH_ROUTER_ID
                                : searchAgentBinding.routerId
                            const boundRouter = boundId
                              ? routers.find((r) => r.id === boundId)
                              : undefined
                            if (!boundRouter) return null
                            return (
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-pressable"
                                onClick={() => {
                                  const encoded = encodeRouterRuntime(boundRouter.runtime)
                                  setSelectedRouterId(boundRouter.id)
                                  setRouterDraft({
                                    id: boundRouter.id,
                                    name: boundRouter.name,
                                    description: boundRouter.description ?? '',
                                    enabled: boundRouter.enabled,
                                    priority: boundRouter.priority,
                                    providerEncoded: encoded,
                                    modelId: boundRouter.runtime?.modelId ?? '',
                                    reasoningEffort: boundRouter.runtime?.reasoningEffort ?? 'default',
                                    scopeMode: boundRouter.scope.mode,
                                    scopeTargets: (
                                      boundRouter.scope.workspaceIds ??
                                      boundRouter.scope.tags ??
                                      boundRouter.scope.pathPatterns ??
                                      []
                                    ).join(', '),
                                    allowCreateWorkspace: Boolean(boundRouter.scope.allowCreateWorkspace),
                                    sessionStrategy: boundRouter.sessionStrategy,
                                    toolAllow: (boundRouter.toolPolicy?.allow ?? ['router.*']).join(', '),
                                    systemPrompt: boundRouter.systemPrompt,
                                  })
                                  if (encoded) {
                                    void loadModelsForRouterDraft(
                                      encoded,
                                      boundRouter.runtime?.modelId,
                                      false,
                                      Boolean(boundRouter.runtime?.modelId)
                                    )
                                  } else {
                                    setRouterDraftModels(null)
                                  }
                                }}
                              >
                                配置路由供应商
                              </button>
                            )
                          })()}
                        </div>
                      </div>

                      {/* 多路由 Agent 与触发器管理 */}
                      <div className="flex items-center justify-between gap-2 pt-2">
                        <div>
                          <div className="font-semibold">路由 Agent 管理</div>
                          <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            配置多个带工作区范围隔离的路由 Agent、触发器（git.local / github.repo / 插件）与调度历史
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => setShowDispatchHistory((v) => !v)}
                            className="desk-btn desk-btn-sm desk-pressable"
                          >
                            {showDispatchHistory ? '隐藏历史' : `调度历史 (${routerDispatches.length})`}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRouterDraft({
                                name: '',
                                description: '',
                                enabled: true,
                                priority: 50,
                                providerEncoded: '',
                                modelId: '',
                                reasoningEffort: 'default',
                                scopeMode: 'explicit',
                                scopeTargets: '',
                                allowCreateWorkspace: false,
                                sessionStrategy: 'persistent',
                                toolAllow: 'router.*',
                                systemPrompt: '',
                              })
                              setRouterDraftModels(null)
                            }}
                            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                          >
                            <Plus size={12} /> 新建路由
                          </button>
                        </div>
                      </div>

                      {routerMsg && (
                        <div className="text-[11px] px-2" style={{ color: 'var(--desk-accent)' }}>
                          {routerMsg}
                        </div>
                      )}

                      <div className="flex flex-col gap-2">
                        {routers.map((r) => {
                          const st = routerStatus?.routers.find((x) => x.id === r.id)
                          const isSelected = r.id === selectedRouterId
                          return (
                            <div
                              key={r.id}
                              onClick={() => setSelectedRouterId(r.id)}
                              className="desk-card px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer"
                              style={{
                                borderColor: isSelected ? 'var(--desk-border-active)' : undefined,
                              }}
                            >
                              <div className="min-w-0 flex items-center gap-2 flex-wrap">
                                <span className="font-semibold text-[12.5px] truncate">{r.name}</span>
                                <span className="desk-chip">{r.scope.mode}</span>
                                <span className="desk-chip">P{r.priority}</span>
                                <span className="desk-chip">
                                  {(() => {
                                    const enc = encodeRouterRuntime(r.runtime)
                                    if (!enc) {
                                      if (r.id === DEFAULT_SEARCH_ROUTER_ID && searchAgentBinding?.providerId) {
                                        const label =
                                          searchAgentBinding.providerKind === 'acp'
                                            ? agentConfig?.externalRuntimes?.[searchAgentBinding.providerId]?.label ||
                                              searchAgentBinding.providerId
                                            : providers.find((p) => p.id === searchAgentBinding.providerId)?.label ||
                                              searchAgentBinding.providerId
                                        return `跟随搜索智能体 · ${label}${searchAgentBinding.modelId ? ` / ${searchAgentBinding.modelId}` : ''}`
                                      }
                                      return '跟随全局默认模型'
                                    }
                                    const sep = enc.indexOf(':')
                                    const kind = enc.slice(0, sep)
                                    const pid = enc.slice(sep + 1)
                                    const label =
                                      kind === 'acp'
                                        ? agentConfig?.externalRuntimes?.[pid]?.label || pid
                                        : providers.find((p) => p.id === pid)?.label || pid
                                    return `${kind === 'acp' ? 'ACP' : 'LLM'} · ${label}${r.runtime.modelId ? ` / ${r.runtime.modelId}` : ''}`
                                  })()}
                                </span>
                                {st && (st.activeRuns > 0 || st.queuedCount > 0) && (
                                  <span className="desk-chip">
                                    运行 {st.activeRuns} / 排队 {st.queuedCount}
                                  </span>
                                )}
                              </div>
                              <div
                                className="flex items-center gap-2 shrink-0"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <PillSwitch
                                  checked={r.enabled}
                                  ariaLabel={`启用路由 ${r.name}`}
                                  onChange={(next) => {
                                    void rpc
                                      .invoke('router.update', r.id, { enabled: next })
                                      .then(() => refreshRouters())
                                  }}
                                />
                                <button
                                  type="button"
                                  className="desk-btn desk-btn-sm desk-pressable"
                                  onClick={() => {
                                    const encoded = encodeRouterRuntime(r.runtime)
                                    setSelectedRouterId(r.id)
                                    setRouterDraft({
                                      id: r.id,
                                      name: r.name,
                                      description: r.description ?? '',
                                      enabled: r.enabled,
                                      priority: r.priority,
                                      providerEncoded: encoded,
                                      modelId: r.runtime?.modelId ?? '',
                                      reasoningEffort: r.runtime?.reasoningEffort ?? 'default',
                                      scopeMode: r.scope.mode,
                                      scopeTargets: (
                                        r.scope.workspaceIds ??
                                        r.scope.tags ??
                                        r.scope.pathPatterns ??
                                        []
                                      ).join(', '),
                                      allowCreateWorkspace: Boolean(r.scope.allowCreateWorkspace),
                                      sessionStrategy: r.sessionStrategy,
                                      toolAllow: (r.toolPolicy?.allow ?? ['router.*']).join(', '),
                                      systemPrompt: r.systemPrompt,
                                    })
                                    if (encoded) {
                                      void loadModelsForRouterDraft(
                                        encoded,
                                        r.runtime?.modelId,
                                        false,
                                        Boolean(r.runtime?.modelId)
                                      )
                                    } else {
                                      setRouterDraftModels(null)
                                    }
                                  }}
                                >
                                  编辑
                                </button>
                                {r.id !== DEFAULT_SEARCH_ROUTER_ID && (
                                  <button
                                    type="button"
                                    className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                                    aria-label={`删除路由 ${r.name}`}
                                    onClick={() => {
                                      void rpc
                                        .invoke('router.delete', r.id)
                                        .then(() => refreshRouters())
                                    }}
                                  >
                                    <Trash2 size={12} />
                                  </button>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>

                      {routerDraft && (
                        <div className="desk-card p-3.5 flex flex-col gap-2.5">
                          <div className="font-semibold text-[12px]">
                            {routerDraft.id ? '编辑路由 Agent' : '新建路由 Agent'}
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            <input
                              className="desk-field h-8 text-[12px]"
                              placeholder="路由名称"
                              value={routerDraft.name}
                              onChange={(e) =>
                                setRouterDraft((d) => (d ? { ...d, name: e.target.value } : d))
                              }
                            />
                            <input
                              className="desk-field h-8 text-[12px]"
                              type="number"
                              placeholder="优先级"
                              value={routerDraft.priority}
                              onChange={(e) =>
                                setRouterDraft((d) =>
                                  d ? { ...d, priority: Number(e.target.value) || 0 } : d
                                )
                              }
                            />
                            <select
                              className="desk-field h-8 text-[12px]"
                              value={routerDraft.scopeMode}
                              onChange={(e) =>
                                setRouterDraft((d) =>
                                  d
                                    ? {
                                        ...d,
                                        scopeMode: e.target.value as RouterWorkspaceScopeMode,
                                      }
                                    : d
                                )
                              }
                            >
                              <option value="all">全部工作区 (all)</option>
                              <option value="explicit">指定 ID (explicit)</option>
                              <option value="tags">按标签 (tags)</option>
                              <option value="path-glob">按路径 (path-glob)</option>
                              <option value="owned">仅自有 (owned)</option>
                            </select>
                            <select
                              className="desk-field h-8 text-[12px]"
                              value={routerDraft.sessionStrategy}
                              onChange={(e) =>
                                setRouterDraft((d) =>
                                  d
                                    ? {
                                        ...d,
                                        sessionStrategy: e.target.value as
                                          | 'persistent'
                                          | 'per-trigger'
                                          | 'per-correlation',
                                      }
                                    : d
                                )
                              }
                            >
                              <option value="persistent">持久化会话 (persistent)</option>
                              <option value="per-trigger">按触发新建 (per-trigger)</option>
                              <option value="per-correlation">按关联复用 (per-correlation)</option>
                            </select>
                          </div>
                          {routerDraft.scopeMode !== 'all' && routerDraft.scopeMode !== 'owned' && (
                            <input
                              className="desk-field h-8 text-[12px]"
                              placeholder="范围目标（逗号分隔 workspaceIds / tags / pathPatterns）"
                              value={routerDraft.scopeTargets}
                              onChange={(e) =>
                                setRouterDraft((d) =>
                                  d ? { ...d, scopeTargets: e.target.value } : d
                                )
                              }
                            />
                          )}

                          {/* 路由模型供应商 / 模型 / 思考强度配置 */}
                          {(() => {
                            const draftModels = routerDraftModels?.models ?? []
                            const hasDraftModel = draftModels.some(
                              (m) => m.id === routerDraft.modelId
                            )
                            const draftEffortOpts =
                              routerDraftModels?.reasoningOptions &&
                              routerDraftModels.reasoningOptions.length > 0
                                ? routerDraftModels.reasoningOptions
                                : REASONING_EFFORT_OPTIONS
                            const hasDraftEffort = draftEffortOpts.some(
                              (o) => o.id === routerDraft.reasoningEffort
                            )
                            const usesAcpDirect =
                              routerDraft.providerEncoded.startsWith('acp:') ||
                              (!routerDraft.providerEncoded &&
                                routerDraft.id === DEFAULT_SEARCH_ROUTER_ID &&
                                searchAgentBinding?.providerKind === 'acp')
                            return (
                              <div className="flex flex-col gap-1.5">
                                <div className="text-[11px] font-medium" style={{ color: 'var(--desk-text-secondary)' }}>
                                  模型供应商与模型
                                </div>
                                <div className="flex items-center gap-2 flex-wrap">
                                  <select
                                    aria-label="路由模型供应商"
                                    className="desk-field h-8 text-[12px] py-0 px-2.5 min-w-[200px]"
                                    value={routerDraft.providerEncoded}
                                    onChange={(e) => {
                                      const encoded = e.target.value
                                      if (!encoded) {
                                        setRouterDraft((d) =>
                                          d
                                            ? {
                                                ...d,
                                                providerEncoded: '',
                                                modelId: '',
                                                reasoningEffort: 'default',
                                              }
                                            : d
                                        )
                                        setRouterDraftModels(null)
                                        return
                                      }
                                      const sep = encoded.indexOf(':')
                                      const kind = encoded.slice(0, sep) as 'llm' | 'acp'
                                      const pid = encoded.slice(sep + 1)
                                      const fallbackModel =
                                        kind === 'llm'
                                          ? providers.find((p) => p.id === pid)?.model ?? ''
                                          : 'default'
                                      setRouterDraft((d) =>
                                        d
                                          ? {
                                              ...d,
                                              providerEncoded: encoded,
                                              modelId: fallbackModel,
                                              reasoningEffort: 'default',
                                            }
                                          : d
                                      )
                                      void loadModelsForRouterDraft(encoded, fallbackModel, false).then(
                                        (res) => {
                                          if (!res || res.models.length === 0) return
                                          const resolved = res.models.some((m) => m.id === fallbackModel)
                                            ? fallbackModel
                                            : res.models[0].id
                                          setRouterDraft((d) =>
                                            d && d.providerEncoded === encoded
                                              ? { ...d, modelId: resolved }
                                              : d
                                          )
                                        }
                                      )
                                    }}
                                  >
                                    <option value="">
                                      {routerDraft.id === DEFAULT_SEARCH_ROUTER_ID
                                        ? '跟随「搜索智能体」设置'
                                        : '跟随全局默认模型'}
                                    </option>
                                    <optgroup label="模型 API 提供商">
                                      {providers.map((p) => (
                                        <option key={`r-opt-llm-${p.id}`} value={`llm:${p.id}`}>
                                          {p.label}
                                        </option>
                                      ))}
                                    </optgroup>
                                    {acpEntries.length > 0 && (
                                      <optgroup label="本地 ACP 智能体">
                                        {acpEntries.map(([id, cfg]) => (
                                          <option key={`r-opt-acp-${id}`} value={`acp:${id}`}>
                                            {cfg.label || `${id} (ACP)`}
                                            {!cfg.enabled ? '（未开启）' : ''}
                                          </option>
                                        ))}
                                      </optgroup>
                                    )}
                                  </select>

                                  {routerDraft.providerEncoded && (
                                    <>
                                      <select
                                        aria-label="路由模型"
                                        className="desk-field h-8 text-[12px] py-0 px-2.5 flex-1 min-w-[140px] disabled:opacity-60"
                                        value={routerDraft.modelId}
                                        disabled={loadingRouterDraftModels}
                                        onChange={(e) => {
                                          const nextModel = e.target.value
                                          setRouterDraft((d) =>
                                            d ? { ...d, modelId: nextModel } : d
                                          )
                                          void loadModelsForRouterDraft(
                                            routerDraft.providerEncoded,
                                            nextModel,
                                            false,
                                            true
                                          )
                                        }}
                                      >
                                        {loadingRouterDraftModels && (
                                          <option value={routerDraft.modelId}>正在加载模型...</option>
                                        )}
                                        {!loadingRouterDraftModels &&
                                          draftModels.length === 0 &&
                                          !routerDraft.modelId && (
                                            <option value="">暂无可用模型</option>
                                          )}
                                        {!hasDraftModel && routerDraft.modelId && (
                                          <option value={routerDraft.modelId}>
                                            {routerDraft.modelId}
                                          </option>
                                        )}
                                        {draftModels.map((m) => (
                                          <option key={m.id} value={m.id}>
                                            {m.label && m.label !== m.id
                                              ? `${m.label} (${m.id})`
                                              : m.id}
                                          </option>
                                        ))}
                                      </select>
                                      <select
                                        aria-label="路由思考强度"
                                        className="desk-field h-8 text-[12px] py-0 px-2.5 w-[108px] shrink-0"
                                        value={routerDraft.reasoningEffort}
                                        onChange={(e) =>
                                          setRouterDraft((d) =>
                                            d ? { ...d, reasoningEffort: e.target.value } : d
                                          )
                                        }
                                      >
                                        {!hasDraftEffort && (
                                          <option value={routerDraft.reasoningEffort}>
                                            {routerDraft.reasoningEffort === 'default'
                                              ? '默认'
                                              : routerDraft.reasoningEffort}
                                          </option>
                                        )}
                                        {draftEffortOpts.map((o) => (
                                          <option key={o.id} value={o.id}>
                                            {o.label}
                                          </option>
                                        ))}
                                      </select>
                                      <button
                                        type="button"
                                        disabled={loadingRouterDraftModels}
                                        onClick={() =>
                                          void loadModelsForRouterDraft(
                                            routerDraft.providerEncoded,
                                            routerDraft.modelId,
                                            true
                                          )
                                        }
                                        className="desk-btn desk-btn-sm desk-btn-icon desk-pressable shrink-0"
                                        title="刷新模型列表"
                                        aria-label="刷新路由模型列表"
                                      >
                                        {loadingRouterDraftModels ? (
                                          <Loader2 size={12} className="animate-spin" />
                                        ) : (
                                          <RefreshCw size={12} />
                                        )}
                                      </button>
                                    </>
                                  )}
                                </div>
                                {usesAcpDirect && (
                                  <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                                    提示：当前路由将通过内置本地 MCP 桥接向外部 ACP 智能体注入允许的宿主工具（如 router.* 编排工具），并继续受作用域与审批策略管控。
                                  </div>
                                )}
                              </div>
                            )
                          })()}
                          <input
                            className="desk-field h-8 text-[12px]"
                            placeholder="工具白名单（逗号分隔，默认 router.*）"
                            value={routerDraft.toolAllow}
                            onChange={(e) =>
                              setRouterDraft((d) => (d ? { ...d, toolAllow: e.target.value } : d))
                            }
                          />
                          <label className="flex items-center gap-2 text-[11.5px] cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={routerDraft.allowCreateWorkspace}
                              onChange={(e) =>
                                setRouterDraft((d) =>
                                  d ? { ...d, allowCreateWorkspace: e.target.checked } : d
                                )
                              }
                            />
                            <span>允许该路由新建工作区</span>
                          </label>
                          <textarea
                            rows={3}
                            className="desk-field text-[12px]"
                            placeholder="路由 System Prompt"
                            value={routerDraft.systemPrompt}
                            onChange={(e) =>
                              setRouterDraft((d) =>
                                d ? { ...d, systemPrompt: e.target.value } : d
                              )
                            }
                          />
                          <div className="flex items-center justify-end gap-2">
                            <button
                              type="button"
                              className="desk-btn desk-btn-sm"
                              onClick={() => setRouterDraft(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="desk-btn desk-btn-sm desk-btn-primary"
                              onClick={() => void handleSaveRouterDraft()}
                            >
                              保存路由
                            </button>
                          </div>
                        </div>
                      )}

                      {/* 当前选中路由的触发器列表 */}
                      {(() => {
                        const routerTriggers = triggers.filter(
                          (t) => t.routerId === selectedRouterId
                        )
                        const selectedRouter = routers.find((r) => r.id === selectedRouterId)
                        return (
                          <div className="desk-card p-3.5 flex flex-col gap-2.5">
                            <div className="flex items-center justify-between gap-2">
                              <div className="font-semibold text-[12px]">
                                触发器管理（{selectedRouter?.name ?? selectedRouterId}）
                              </div>
                              <button
                                type="button"
                                className="desk-btn desk-btn-sm desk-pressable"
                                onClick={() => {
                                  const firstProv =
                                    triggerProviders[0]?.type ?? 'git.local'
                                  const firstEvents =
                                    triggerProviders
                                      .find((p) => p.type === firstProv)
                                      ?.events.slice(0, 2)
                                      .map((e) => e.name) ?? ['commit']
                                  setTriggerDraft({
                                    providerType: firstProv,
                                    name: '',
                                    events: firstEvents,
                                    workspaceId: '',
                                    repoPath: '',
                                    owner: '',
                                    repo: '',
                                    authMode: 'gh-cli',
                                    tokenEnvVar: 'GITHUB_TOKEN',
                                    pollIntervalMs: firstProv === 'git.local' ? 15000 : 60000,
                                    customConfigJson: '{}',
                                  })
                                }}
                              >
                                <Plus size={12} /> 添加触发器
                              </button>
                            </div>

                            {routerTriggers.length === 0 ? (
                              <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                                暂无触发器；可添加 git.local / github.repo 或插件注册的触发器。
                              </div>
                            ) : (
                              routerTriggers.map((t) => {
                                const probe = probeResults[t.id]
                                return (
                                  <div
                                    key={t.id}
                                    className="py-2 flex flex-col gap-1"
                                    style={{ borderTop: '1px solid var(--desk-separator)' }}
                                  >
                                    <div className="flex items-center justify-between gap-2">
                                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                        <span className="font-medium text-[12px] truncate">
                                          {t.name}
                                        </span>
                                        <span className="desk-chip">{t.providerType}</span>
                                        <span
                                          className={`desk-chip ${t.runtime?.status === 'active' ? 'desk-chip-success' : ''}`}
                                        >
                                          {t.runtime?.status ?? (t.enabled ? 'active' : 'paused')}
                                        </span>
                                        <span
                                          className="text-[10.5px]"
                                          style={{ color: 'var(--desk-text-secondary)' }}
                                        >
                                          命中 {t.runtime?.hitCount ?? 0}
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <PillSwitch
                                          checked={t.enabled}
                                          ariaLabel={`启用触发器 ${t.name}`}
                                          onChange={(next) => {
                                            void rpc
                                              .invoke('router.toggleTrigger', t.id, next)
                                              .then(() => refreshRouters())
                                          }}
                                        />
                                        <button
                                          type="button"
                                          className="desk-btn desk-btn-sm"
                                          onClick={() => {
                                            void rpc
                                              .invoke<TriggerProbeResult>(
                                                'router.probeTrigger',
                                                t.id,
                                                { dryRun: true }
                                              )
                                              .then((res) => {
                                                if (res) {
                                                  setProbeResults((prev) => ({
                                                    ...prev,
                                                    [t.id]: res,
                                                  }))
                                                }
                                              })
                                          }}
                                        >
                                          探测
                                        </button>
                                        <button
                                          type="button"
                                          className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon"
                                          aria-label={`删除触发器 ${t.name}`}
                                          onClick={() => {
                                            void rpc
                                              .invoke('router.deleteTrigger', t.id)
                                              .then(() => refreshRouters())
                                          }}
                                        >
                                          <Trash2 size={12} />
                                        </button>
                                      </div>
                                    </div>
                                    {t.runtime?.lastError && (
                                      <div
                                        className="text-[11px]"
                                        style={{ color: 'var(--desk-danger)' }}
                                      >
                                        错误：{t.runtime.lastError}
                                      </div>
                                    )}
                                    {probe && (
                                      <div
                                        className="text-[11px]"
                                        style={{
                                          color: probe.ok
                                            ? 'var(--desk-success)'
                                            : 'var(--desk-danger)',
                                        }}
                                      >
                                        探测结果：{probe.summary}
                                      </div>
                                    )}
                                  </div>
                                )
                              })
                            )}

                            {triggerDraft && (() => {
                              const spec = triggerProviders.find(
                                (p) => p.type === triggerDraft.providerType
                              )
                              return (
                                <div
                                  className="pt-2.5 flex flex-col gap-2"
                                  style={{ borderTop: '1px solid var(--desk-separator)' }}
                                >
                                  <div className="grid grid-cols-2 gap-2">
                                    <select
                                      className="desk-field h-8 text-[12px]"
                                      value={triggerDraft.providerType}
                                      onChange={(e) => {
                                        const nextType = e.target.value
                                        const nextSpec = triggerProviders.find(
                                          (p) => p.type === nextType
                                        )
                                        setTriggerDraft((d) =>
                                          d
                                            ? {
                                                ...d,
                                                providerType: nextType,
                                                events:
                                                  nextSpec?.events.slice(0, 2).map((x) => x.name) ??
                                                  [],
                                                pollIntervalMs:
                                                  nextType === 'git.local' ? 15000 : 60000,
                                              }
                                            : d
                                        )
                                      }}
                                    >
                                      {triggerProviders.map((p) => (
                                        <option key={p.type} value={p.type}>
                                          {p.label} ({p.type})
                                        </option>
                                      ))}
                                    </select>
                                    <input
                                      className="desk-field h-8 text-[12px]"
                                      placeholder="触发器名称"
                                      value={triggerDraft.name}
                                      onChange={(e) =>
                                        setTriggerDraft((d) =>
                                          d ? { ...d, name: e.target.value } : d
                                        )
                                      }
                                    />
                                  </div>
                                  {triggerDraft.providerType === 'git.local' && (
                                    <div className="grid grid-cols-2 gap-2">
                                      <input
                                        className="desk-field h-8 text-[12px]"
                                        placeholder="repoPath（本地仓库路径）"
                                        value={triggerDraft.repoPath}
                                        onChange={(e) =>
                                          setTriggerDraft((d) =>
                                            d ? { ...d, repoPath: e.target.value } : d
                                          )
                                        }
                                      />
                                      <input
                                        className="desk-field h-8 text-[12px]"
                                        placeholder="或 workspaceId"
                                        value={triggerDraft.workspaceId}
                                        onChange={(e) =>
                                          setTriggerDraft((d) =>
                                            d ? { ...d, workspaceId: e.target.value } : d
                                          )
                                        }
                                      />
                                    </div>
                                  )}
                                  {triggerDraft.providerType === 'github.repo' && (
                                    <div className="grid grid-cols-3 gap-2">
                                      <input
                                        className="desk-field h-8 text-[12px]"
                                        placeholder="owner"
                                        value={triggerDraft.owner}
                                        onChange={(e) =>
                                          setTriggerDraft((d) =>
                                            d ? { ...d, owner: e.target.value } : d
                                          )
                                        }
                                      />
                                      <input
                                        className="desk-field h-8 text-[12px]"
                                        placeholder="repo"
                                        value={triggerDraft.repo}
                                        onChange={(e) =>
                                          setTriggerDraft((d) =>
                                            d ? { ...d, repo: e.target.value } : d
                                          )
                                        }
                                      />
                                      <select
                                        className="desk-field h-8 text-[12px]"
                                        value={triggerDraft.authMode}
                                        onChange={(e) =>
                                          setTriggerDraft((d) =>
                                            d
                                              ? {
                                                  ...d,
                                                  authMode: e.target.value as
                                                    | 'gh-cli'
                                                    | 'token-env'
                                                    | 'anonymous',
                                                }
                                              : d
                                          )
                                        }
                                      >
                                        <option value="gh-cli">gh CLI</option>
                                        <option value="token-env">环境变量 Token</option>
                                        <option value="anonymous">匿名（≥5m）</option>
                                      </select>
                                    </div>
                                  )}
                                  {triggerDraft.providerType !== 'git.local' &&
                                    triggerDraft.providerType !== 'github.repo' && (
                                      <textarea
                                        rows={2}
                                        className="desk-field text-[11.5px] font-mono"
                                        value={triggerDraft.customConfigJson}
                                        onChange={(e) =>
                                          setTriggerDraft((d) =>
                                            d ? { ...d, customConfigJson: e.target.value } : d
                                          )
                                        }
                                      />
                                    )}
                                  {spec && (
                                    <div className="flex flex-wrap gap-2">
                                      {spec.events.map((ev) => {
                                        const checked = triggerDraft.events.includes(ev.name)
                                        return (
                                          <label
                                            key={ev.name}
                                            className="flex items-center gap-1 text-[11px] cursor-pointer"
                                          >
                                            <input
                                              type="checkbox"
                                              checked={checked}
                                              onChange={(e) =>
                                                setTriggerDraft((d) => {
                                                  if (!d) return d
                                                  const next = e.target.checked
                                                    ? Array.from(new Set([...d.events, ev.name]))
                                                    : d.events.filter((x) => x !== ev.name)
                                                  return { ...d, events: next }
                                                })
                                              }
                                            />
                                            <span>{ev.label}</span>
                                          </label>
                                        )
                                      })}
                                    </div>
                                  )}
                                  <div className="flex items-center justify-end gap-2">
                                    <button
                                      type="button"
                                      className="desk-btn desk-btn-sm"
                                      onClick={() => setTriggerDraft(null)}
                                    >
                                      取消
                                    </button>
                                    <button
                                      type="button"
                                      className="desk-btn desk-btn-sm desk-btn-primary"
                                      onClick={() => void handleSaveTriggerDraft()}
                                    >
                                      保存并启动
                                    </button>
                                  </div>
                                </div>
                              )
                            })()}
                          </div>
                        )
                      })()}

                      {showDispatchHistory && (
                        <div className="desk-card p-3 flex flex-col gap-1.5">
                          <div className="font-semibold text-[12px]">最近调度历史</div>
                          {routerDispatches.length === 0 ? (
                            <div
                              className="text-[11px]"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              暂无调度记录
                            </div>
                          ) : (
                            routerDispatches.slice(0, 20).map((d) => (
                              <div
                                key={d.dispatchId}
                                className="text-[11px] flex items-center justify-between gap-2 py-1"
                                style={{ borderTop: '1px solid var(--desk-separator)' }}
                              >
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <span className="desk-chip">{d.mode}</span>
                                  <span className="desk-chip">{d.status}</span>
                                  <span className="truncate">
                                    {d.fromRouterId} → {d.targetKind}:{d.targetId}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  className="desk-btn desk-btn-sm shrink-0"
                                  onClick={() => {
                                    setRightTab('none')
                                    void loadSession(
                                      d.targetKind === 'session'
                                        ? d.targetId
                                        : d.fromRouterSessionId
                                    )
                                  }}
                                >
                                  查看
                                </button>
                              </div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  )
                })()}

                {settingsTab === 'deck' && (
                  <div className="flex flex-col gap-3 max-w-[640px]">
                    <div className="flex flex-col gap-1.5">
                      <div className="font-semibold">外部窗口模式</div>
                      <div className="desk-segmented w-full flex-wrap" role="group" aria-label="外部窗口模式">
                        {(
                          [
                            { id: 'agent-deck', label: '智能优先模式' },
                            { id: 'tiling', label: 'Dwindle 平铺' },
                            { id: 'free', label: '自由窗口' },
                            { id: 'grid', label: '网格布局' },
                            { id: 'monocle', label: '单窗堆叠' },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.id}
                            data-active={wmMode === opt.id}
                            onClick={() => {
                              setWmMode(opt.id)
                              void rpc.invoke('wm.setMode', opt.id).catch(() => undefined)
                            }}
                            className="desk-segmented-item flex-1 justify-center text-[11.5px]"
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        仅在 Dwindle 平铺模式下显示窗口焦点框并禁用 Alt+Tab；其他模式（含智能优先模式）自动隐藏焦点框。
                      </div>
                      {Object.keys(perMonitorModes).length > 0 && (
                        <div className="flex items-center justify-between gap-2 text-[11px] pt-1">
                          <span style={{ color: 'var(--desk-warning)' }}>
                            当前存在 {Object.keys(perMonitorModes).length} 个显示器独立布局覆盖（
                            {Object.entries(perMonitorModes)
                              .map(([k, m]) => `${k}: ${m}`)
                              .join('，')}
                            ）
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              const keys = Object.keys(perMonitorModes)
                              setPerMonitorModes({})
                              void Promise.all(
                                keys.map((k) => rpc.invoke('wm.setDisplayMode', k, null))
                              ).catch(() => undefined)
                            }}
                            className="desk-btn desk-btn-sm shrink-0"
                          >
                            清除分屏覆盖
                          </button>
                        </div>
                      )}
                    </div>

                    <div className="desk-card p-3 flex flex-col gap-3">
                      <div className="font-semibold">智能优先模式（agent-deck）设置</div>

                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="text-[12px] font-medium">翻页区域方向</div>
                          <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            决定按 Win+→ 还是 Win+← 进入翻页区（主页向反方向抽屉收起并露边）
                          </div>
                        </div>
                        <div className="desk-segmented shrink-0">
                          <button
                            data-active={(deckConfig?.pagerSide ?? 'right') === 'right'}
                            onClick={() => void handleUpdateDeckConfig({ pagerSide: 'right' })}
                            className="desk-segmented-item text-[11px]"
                          >
                            右侧 (Win+→)
                          </button>
                          <button
                            data-active={deckConfig?.pagerSide === 'left'}
                            onClick={() => void handleUpdateDeckConfig({ pagerSide: 'left' })}
                            className="desk-segmented-item text-[11px]"
                          >
                            左侧 (Win+←)
                          </button>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="text-[12px] font-medium">放大态再次按 Win+左右键</div>
                          <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            默认 1 步恢复为堆叠页面并直接翻到相邻页
                          </div>
                        </div>
                        <div className="desk-segmented shrink-0">
                          <button
                            data-active={(deckConfig?.expandedArrowBehavior ?? 'restore-and-step') === 'restore-and-step'}
                            onClick={() => void handleUpdateDeckConfig({ expandedArrowBehavior: 'restore-and-step' })}
                            className="desk-segmented-item text-[11px]"
                          >
                            恢复并翻页
                          </button>
                          <button
                            data-active={deckConfig?.expandedArrowBehavior === 'restore-only'}
                            onClick={() => void handleUpdateDeckConfig({ expandedArrowBehavior: 'restore-only' })}
                            className="desk-segmented-item text-[11px]"
                          >
                            仅恢复卡片
                          </button>
                        </div>
                      </div>

                      <label className="flex items-center justify-between gap-3">
                        <span className="text-[12px]">露边宽度 ({deckConfig?.peekWidthDip ?? 48}px)</span>
                        <input
                          type="range"
                          min={24}
                          max={96}
                          step={4}
                          value={deckConfig?.peekWidthDip ?? 48}
                          onChange={(e) => void handleUpdateDeckConfig({ peekWidthDip: Number(e.target.value) })}
                          className="w-44"
                        />
                      </label>

                      <label className="flex items-center justify-between gap-3">
                        <span className="text-[12px]">两侧可见堆叠层数 ({deckConfig?.maxVisibleStackDepth ?? 2})</span>
                        <input
                          type="range"
                          min={1}
                          max={4}
                          step={1}
                          value={deckConfig?.maxVisibleStackDepth ?? 2}
                          onChange={(e) => void handleUpdateDeckConfig({ maxVisibleStackDepth: Number(e.target.value) })}
                          className="w-44"
                        />
                      </label>

                      <label className="flex items-center justify-between gap-3">
                        <span className="text-[12px]">前台卡片宽度占比 ({Math.round((deckConfig?.activePageWidthRatio ?? 0.76) * 100)}%)</span>
                        <input
                          type="range"
                          min={55}
                          max={92}
                          step={1}
                          value={Math.round((deckConfig?.activePageWidthRatio ?? 0.76) * 100)}
                          onChange={(e) => void handleUpdateDeckConfig({ activePageWidthRatio: Number(e.target.value) / 100 })}
                          className="w-44"
                        />
                      </label>

                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[12px]">主页态新开窗口行为</span>
                        <select
                          value={deckConfig?.onNewWindowInHome ?? 'enter-deck'}
                          onChange={(e) =>
                            void handleUpdateDeckConfig({
                              onNewWindowInHome: e.target.value as DeckConfig['onNewWindowInHome'],
                            })
                          }
                          className="desk-field h-7 text-[11.5px] w-44 py-0"
                        >
                          <option value="enter-deck">自动切到翻页区</option>
                          <option value="enter-expanded">直接放大新窗口</option>
                          <option value="stay-home">留在智体主页</option>
                        </select>
                      </div>

                      <div className="flex items-center justify-between">
                        <span className="text-[12px]">返回主页后记住上次页码</span>
                        <PillSwitch
                          checked={deckConfig?.rememberLastPage !== false}
                          onChange={(v) => void handleUpdateDeckConfig({ rememberLastPage: v })}
                          ariaLabel="记住上次页码"
                        />
                      </div>

                      <div className="flex items-center justify-between">
                        <span className="text-[12px]">翻页态显示底部页码指示条</span>
                        <PillSwitch
                          checked={deckConfig?.showDeckHud !== false}
                          onChange={(v) => void handleUpdateDeckConfig({ showDeckHud: v })}
                          ariaLabel="显示底部 Deck HUD"
                        />
                      </div>
                    </div>
                  </div>
                )}

                {settingsTab === 'policy' && (
                  <div className="flex flex-col gap-3 max-w-[600px]">
                    <div className="flex flex-col gap-1.5">
                      <div className="font-semibold">工具审批策略</div>
                      <div className="desk-segmented w-full" role="group">
                        {POLICY_OPTIONS.map((opt) => (
                          <button
                            key={opt.id}
                            data-active={agentConfig?.approvalPolicy === opt.id}
                            onClick={() => {
                              void rpc
                                .invoke<AgentConfig>('agent.updateConfig', { approvalPolicy: opt.id })
                                .then((cfg) => cfg && setAgentConfig(cfg))
                            }}
                            className="desk-segmented-item flex-1 justify-center text-[11.5px]"
                            title={opt.desc}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {POLICY_OPTIONS.find((p) => p.id === agentConfig?.approvalPolicy)?.desc ??
                          'dangerous 危险工具在任何策略下都需人工确认'}
                      </div>
                    </div>

                    <label className="flex items-center justify-between cursor-pointer desk-card px-3 py-2.5">
                      <span>启用长期记忆自动召回</span>
                      <input
                        type="checkbox"
                        checked={agentConfig?.memoryEnabled !== false}
                        onChange={(e) => {
                          void rpc
                            .invoke<AgentConfig>('agent.updateConfig', { memoryEnabled: e.target.checked })
                            .then((cfg) => cfg && setAgentConfig(cfg))
                        }}
                      />
                    </label>

                    <div className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold">MCP 外部工具服务</span>
                        <button
                          onClick={() => void handleReloadMcp()}
                          className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                        >
                          <RefreshCw size={11} /> 重连
                        </button>
                      </div>
                      {mcpHealth.length === 0 ? (
                        <div className="text-[11px] desk-card p-3" style={{ color: 'var(--desk-text-secondary)' }}>
                          未配置 MCP 服务，可在 desk.patch.yml 的 agent.mcpServers 中添加。
                        </div>
                      ) : (
                        mcpHealth.map((h) => (
                          <div key={h.serverId} className="desk-card p-2.5 flex flex-col gap-0.5 text-[11px]">
                            <div className="flex items-center justify-between gap-1">
                              <span className="font-mono font-medium">{h.serverId}</span>
                              <span
                                className={`desk-chip ${
                                  h.status === 'connected'
                                    ? 'desk-chip-success'
                                    : h.status === 'error'
                                      ? 'desk-chip-danger'
                                      : ''
                                }`}
                              >
                                {h.status}
                              </span>
                            </div>
                            <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                              {h.transport} · {h.toolCount} 工具
                              {h.latencyMs !== undefined ? ` · ${h.latencyMs}ms` : ''}
                              {h.pid ? ` · PID ${h.pid}` : ''}
                            </div>
                            {h.lastError && (
                              <div className="text-[10.5px]" style={{ color: 'var(--desk-danger)' }}>
                                {h.lastError}
                              </div>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            </section>
          ) : (
          <section className="flex-1 min-w-0 flex flex-col min-h-0">
            <ConversationStream
              messages={renderedMessages}
              draft={draft}
              workspaceCwd={activeWorkspace?.rootPath}
              starterPrompts={STARTER_PROMPTS}
              onSelectStarterPrompt={(sample) => void sendPrompt(sample)}
              errorBanner={errorBanner}
              onFallbackToBuiltin={() => {
                userOverrodeSearchRoleRef.current = true
                userSelectedTargetRef.current = true
                setComposerTarget({
                  providerKind: 'llm',
                  providerId: activeProviderId,
                  modelId: activeProviderModel,
                })
                setErrorBanner(null)
              }}
              scrollEndRef={scrollEndRef}
            />

            {/* 内联审批卡片 */}
            {visibleApprovals.length > 0 && (
              <div className="px-4 pb-2 flex flex-col gap-2">
                {visibleApprovals.map((apr) => {
                  const isDanger = apr.risk === 'dangerous'
                  return (
                    <div
                      key={apr.approvalId}
                      className="p-3 rounded-xl flex flex-col gap-2 text-[12px]"
                      style={{
                        background: isDanger ? 'var(--desk-danger-soft)' : 'var(--desk-warning-soft)',
                        border: `1px solid ${isDanger ? 'var(--desk-danger)' : 'var(--desk-warning)'}`,
                      }}
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <ShieldAlert
                          size={14}
                          style={{ color: isDanger ? 'var(--desk-danger)' : 'var(--desk-warning)' }}
                        />
                        <span className="font-semibold">请求执行工具</span>
                        <span className="font-mono">{apr.toolName}</span>
                        <span className="desk-chip">{SOURCE_LABELS[apr.source] ?? apr.source}</span>
                        <span className={`desk-chip ${RISK_META[apr.risk].tone}`}>
                          {RISK_META[apr.risk].label}
                        </span>
                      </div>
                      <pre
                        className="p-2 rounded font-mono text-[10.5px] overflow-x-auto max-h-24"
                        style={{ background: 'var(--desk-bg-control)' }}
                      >
                        {formatJson(apr.args)}
                      </pre>
                      <div className="flex items-center gap-2 justify-end">
                        <button
                          onClick={() => void handleApproval(apr.approvalId, 'deny')}
                          className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                        >
                          拒绝
                        </button>
                        {apr.allowSessionOption && (
                          <button
                            onClick={() => void handleApproval(apr.approvalId, 'allow-session')}
                            className="desk-btn desk-btn-sm desk-pressable"
                          >
                            本会话同类放行
                          </button>
                        )}
                        <button
                          onClick={() => void handleApproval(apr.approvalId, 'allow-once')}
                          className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                        >
                          允许本次
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}

            {/* Paseo 风格的统一输入框 */}
            <div className="px-4 pb-3 pt-2 shrink-0">
              <div
                className="relative rounded-xl border transition-colors"
                style={{
                  background: 'var(--desk-bg-control)',
                  borderColor: modelPickerOpen || reasoningPopoverOpen || policyPopoverOpen
                    ? 'var(--desk-border-active)'
                    : 'var(--desk-separator)',
                }}
              >
                <textarea
                  ref={textareaRef}
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  onFocus={(e) => {
                    const card = e.currentTarget.parentElement
                    if (card) card.style.borderColor = 'var(--desk-border-active)'
                  }}
                  onBlur={(e) => {
                    const card = e.currentTarget.parentElement
                    if (card && !modelPickerOpen && !reasoningPopoverOpen && !policyPopoverOpen) {
                      card.style.borderColor = 'var(--desk-separator)'
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      if (input.trim()) void sendPrompt(input)
                    }
                  }}
                  rows={1}
                  placeholder="输入指令：操控窗口、切换主题、创建/魔改挂件或调用 MCP 工具..."
                  className="w-full bg-transparent border-0 outline-none resize-none text-[12.5px] leading-relaxed px-3.5 pt-3 pb-1"
                  style={{
                    color: 'var(--desk-text-primary)',
                    minHeight: '44px',
                    maxHeight: '160px',
                  }}
                />

                <div className="flex items-center justify-between gap-2 px-2.5 pb-2 pt-1">
                  <div className="flex items-center gap-1 min-w-0">
                    <ComposerModelPicker
                      rpc={rpc}
                      providers={providers}
                      acpRuntimes={acpRuntimeEntries}
                      value={composerTarget}
                      onChange={handleComposerTargetChange}
                      onModelsLoaded={handleModelsLoaded}
                      onOpenSettings={() => {
                        setRightTab('settings')
                        setSettingsTab('providers')
                      }}
                      onOpenChange={setModelPickerOpen}
                      disabled={isBusy}
                    />

                    {/* 思考/推理强度药丸按钮 */}
                    <div ref={reasoningPopoverRef} className="relative shrink-0">
                      <button
                        type="button"
                        onClick={() => setReasoningPopoverOpen((v) => !v)}
                        title={currentReasoningOption.desc || '思考强度'}
                        aria-label={`切换思考强度：${currentReasoningOption.label}`}
                        aria-expanded={reasoningPopoverOpen}
                        className="h-7 px-2.5 rounded-full flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors"
                        style={{
                          background: reasoningPopoverOpen ? 'var(--desk-bg-hover)' : 'transparent',
                          color: 'var(--desk-text-secondary)',
                        }}
                        onMouseEnter={(e) => {
                          if (!reasoningPopoverOpen) {
                            e.currentTarget.style.background = 'var(--desk-bg-hover)'
                          }
                        }}
                        onMouseLeave={(e) => {
                          if (!reasoningPopoverOpen) {
                            e.currentTarget.style.background = 'transparent'
                          }
                        }}
                      >
                        <Brain size={12} className="shrink-0 opacity-80" />
                        <span>{currentReasoningOption.label}</span>
                        <ChevronDown size={11} className="shrink-0 opacity-70" />
                      </button>

                      {reasoningPopoverOpen && (
                        <div
                          className="absolute bottom-full left-0 mb-2 w-[220px] rounded-xl p-1.5 flex flex-col gap-0.5 desk-surface-solid"
                          style={{
                            zIndex: 60,
                            boxShadow: '0 16px 40px rgba(0, 0, 0, 0.38)',
                          }}
                        >
                          {activeReasoningOptions.map((opt) => {
                            const selected = currentReasoningOption.id === opt.id
                            return (
                              <button
                                key={`reason-${opt.id}`}
                                type="button"
                                onClick={() => {
                                  setReasoningPopoverOpen(false)
                                  setReasoningEffort(opt.id)
                                  const searchBinding = isSearchRoleSession()
                                    ? agentConfig?.agents?.searchAgent
                                    : undefined
                                  if (searchBinding?.providerId) {
                                    // 搜索角色会话编辑的是搜索智能体自身的绑定，
                                    // 而非全局默认值。
                                    void rpc
                                      .invoke<AgentConfig>('agent.updateConfig', {
                                        agents: {
                                          searchAgent: { ...searchBinding, reasoningEffort: opt.id },
                                        },
                                      })
                                      .then((cfg) => cfg && setAgentConfig(cfg))
                                  } else if (REASONING_EFFORT_OPTIONS.some((r) => r.id === opt.id)) {
                                    void rpc
                                      .invoke<AgentConfig>('agent.updateConfig', {
                                        defaultReasoningEffort: opt.id,
                                      })
                                      .then((cfg) => cfg && setAgentConfig(cfg))
                                  }
                                }}
                                className="w-full px-2.5 py-2 rounded-lg flex items-start gap-2 text-left cursor-pointer transition-colors"
                                style={{
                                  background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                                }}
                                onMouseEnter={(e) => {
                                  if (!selected) {
                                    e.currentTarget.style.background = 'var(--desk-bg-hover)'
                                  }
                                }}
                                onMouseLeave={(e) => {
                                  if (!selected) {
                                    e.currentTarget.style.background = 'transparent'
                                  }
                                }}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="text-[12px] font-medium">{opt.label}</div>
                                  {opt.desc && (
                                    <div
                                      className="text-[10.5px] leading-snug"
                                      style={{ color: 'var(--desk-text-secondary)' }}
                                    >
                                      {opt.desc}
                                    </div>
                                  )}
                                </div>
                                {selected && (
                                  <Check
                                    size={13}
                                    className="shrink-0 mt-0.5"
                                    style={{ color: 'var(--desk-accent)' }}
                                  />
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>

                    {/* 审批策略药丸按钮 */}
                    <div ref={policyPopoverRef} className="relative shrink-0">
                      <button
                        type="button"
                        onClick={() => setPolicyPopoverOpen((v) => !v)}
                        title={
                          POLICY_OPTIONS.find((p) => p.id === agentConfig?.approvalPolicy)?.desc ??
                          '工具审批策略'
                        }
                        aria-label="切换工具审批策略"
                        aria-expanded={policyPopoverOpen}
                        className="h-7 px-2.5 rounded-full flex items-center gap-1.5 text-[11.5px] cursor-pointer transition-colors"
                        style={{
                          background: policyPopoverOpen
                            ? 'var(--desk-bg-hover)'
                            : 'transparent',
                          color: 'var(--desk-text-secondary)',
                        }}
                        onMouseEnter={(e) => {
                          if (!policyPopoverOpen) {
                            e.currentTarget.style.background = 'var(--desk-bg-hover)'
                          }
                        }}
                        onMouseLeave={(e) => {
                          if (!policyPopoverOpen) {
                            e.currentTarget.style.background = 'transparent'
                          }
                        }}
                      >
                        <Shield size={12} className="shrink-0 opacity-80" />
                        <span>
                          {POLICY_OPTIONS.find((p) => p.id === agentConfig?.approvalPolicy)?.label ??
                            '平衡'}
                        </span>
                        <ChevronDown size={11} className="shrink-0 opacity-70" />
                      </button>

                      {policyPopoverOpen && (
                        <div
                          className="absolute bottom-full left-0 mb-2 w-[240px] rounded-xl p-1.5 flex flex-col gap-0.5 desk-surface-solid"
                          style={{
                            zIndex: 60,
                            boxShadow: '0 16px 40px rgba(0, 0, 0, 0.38)',
                          }}
                        >
                          {POLICY_OPTIONS.map((opt) => {
                            const selected = (agentConfig?.approvalPolicy ?? 'balanced') === opt.id
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => {
                                  setPolicyPopoverOpen(false)
                                  void rpc
                                    .invoke<AgentConfig>('agent.updateConfig', {
                                      approvalPolicy: opt.id,
                                    })
                                    .then((cfg) => cfg && setAgentConfig(cfg))
                                }}
                                className="w-full px-2.5 py-2 rounded-lg flex items-start gap-2 text-left cursor-pointer transition-colors"
                                style={{
                                  background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                                }}
                                onMouseEnter={(e) => {
                                  if (!selected) {
                                    e.currentTarget.style.background =
                                      'var(--desk-bg-hover)'
                                  }
                                }}
                                onMouseLeave={(e) => {
                                  if (!selected) {
                                    e.currentTarget.style.background = 'transparent'
                                  }
                                }}
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="text-[12px] font-medium">{opt.label}</div>
                                  <div
                                    className="text-[10.5px] leading-snug"
                                    style={{ color: 'var(--desk-text-secondary)' }}
                                  >
                                    {opt.desc}
                                  </div>
                                </div>
                                {selected && (
                                  <Check
                                    size={13}
                                    className="shrink-0 mt-0.5"
                                    style={{ color: 'var(--desk-accent)' }}
                                  />
                                )}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* 右侧圆形操作按钮 */}
                  {isBusy ? (
                    <button
                      type="button"
                      onClick={() => void handleCancelActiveRun()}
                      className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer desk-pressable"
                      style={{ background: 'var(--desk-danger)', color: '#ffffff' }}
                      title="停止生成"
                      aria-label="停止生成"
                    >
                      <Square size={11} fill="currentColor" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void sendPrompt(input)}
                      disabled={!input.trim()}
                      className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer desk-pressable transition-opacity disabled:opacity-35 disabled:cursor-default"
                      style={{
                        background: 'var(--desk-accent)',
                        color: 'var(--desk-text-on-accent)',
                      }}
                      title="发送 (Enter)"
                      aria-label="发送"
                    >
                      <ArrowUp size={15} strokeWidth={2.2} />
                    </button>
                  )}
                </div>
              </div>
              <div
                className="flex items-center justify-between px-1 pt-1.5 text-[10.5px]"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                <span>Enter 发送 · Shift+Enter 换行 · Esc 收起（后台运行不中断）</span>
                <span>
                  {composerTarget.providerKind === 'acp' ? 'ACP 外部智能体' : '内置桌面智体'}
                </span>
              </div>
            </div>
          </section>
          )}

          {/* 右侧：透明记忆抽屉 */}
          {rightTab === 'memory' && (
            <aside
              className="w-[290px] shrink-0 flex flex-col min-h-0"
              style={{ borderLeft: '1px solid var(--desk-separator)' }}
            >
              <div
                className="px-3 py-2 flex items-center justify-between text-[12px] font-semibold"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <span>透明长期记忆</span>
                <button
                  onClick={() => setRightTab('none')}
                  className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost"
                  aria-label="收起侧栏"
                >
                  <X size={12} />
                </button>
              </div>
                <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2.5 text-[11.5px]">
                  <div className="desk-card p-2.5 flex flex-col gap-1.5">
                    <textarea
                      value={newMemoryText}
                      onChange={(e) => setNewMemoryText(e.target.value)}
                      rows={2}
                      placeholder="新增记忆（如：副屏默认放浏览器）"
                      className="desk-field text-[11.5px] resize-none"
                    />
                    <div className="flex gap-1.5">
                      <input
                        value={newMemoryTags}
                        onChange={(e) => setNewMemoryTags(e.target.value)}
                        placeholder="标签（逗号分隔）"
                        className="desk-field h-7 text-[11px] flex-1"
                      />
                      <button
                        onClick={() => void handleAddMemory()}
                        disabled={!newMemoryText.trim()}
                        className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                      >
                        添加
                      </button>
                    </div>
                  </div>

                  {memories.length === 0 ? (
                    <div className="text-center py-6" style={{ color: 'var(--desk-text-secondary)' }}>
                      暂无长期记忆（userdata/agent/memory.json）
                    </div>
                  ) : (
                    memories.map((m) => (
                      <div key={m.id} className="desk-card p-2.5 flex flex-col gap-1.5">
                        {editingMemoryId === m.id ? (
                          <>
                            <textarea
                              value={editingMemoryText}
                              onChange={(e) => setEditingMemoryText(e.target.value)}
                              rows={2}
                              className="desk-field text-[11.5px] resize-none"
                            />
                            <div className="flex justify-end gap-1">
                              <button
                                onClick={() => setEditingMemoryId(null)}
                                className="desk-btn desk-btn-sm"
                              >
                                取消
                              </button>
                              <button
                                onClick={() => {
                                  void rpc
                                    .invoke('agent.updateMemory', m.id, { text: editingMemoryText })
                                    .then(async () => {
                                      setEditingMemoryId(null)
                                      const next = await rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => [])
                                      if (Array.isArray(next)) setMemories(next)
                                    })
                                }}
                                className="desk-btn desk-btn-sm desk-btn-primary"
                              >
                                <Check size={11} /> 保存
                              </button>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="break-words">{m.text}</div>
                            <div className="flex items-center justify-between gap-1 flex-wrap">
                              <div className="flex gap-1 flex-wrap">
                                {m.tags.map((t) => (
                                  <span key={t} className="desk-chip">{t}</span>
                                ))}
                              </div>
                              <div className="flex items-center gap-1">
                                <button
                                  title="编辑"
                                  onClick={() => {
                                    setEditingMemoryId(m.id)
                                    setEditingMemoryText(m.text)
                                  }}
                                  className="opacity-70 hover:opacity-100 cursor-pointer"
                                >
                                  <Edit3 size={11} />
                                </button>
                                <button
                                  title="删除"
                                  onClick={() => {
                                    void rpc.invoke('agent.deleteMemory', m.id).then(async () => {
                                      const next = await rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => [])
                                      if (Array.isArray(next)) setMemories(next)
                                    })
                                  }}
                                  className="opacity-70 hover:opacity-100 cursor-pointer"
                                  style={{ color: 'var(--desk-danger)' }}
                                >
                                  <Trash2 size={11} />
                                </button>
                              </div>
                            </div>
                            <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                              {new Date(m.updatedAt).toLocaleString('zh-CN')}
                              {m.sourceSessionId ? ` · 来源 ${m.sourceSessionId.slice(0, 10)}` : ''}
                            </div>
                          </>
                        )}
                      </div>
                    ))
                  )}
                </div>
            </aside>
          )}
        </div>
      {/* 不透明实色“添加/编辑提供商”弹窗（参考 deepseek-harness 模型设置风格） */}
      {modalMode && (
        <div
          className="absolute inset-0 flex items-center justify-center p-6"
          style={{ zIndex: 1100, background: 'var(--desk-scrim)' }}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeProviderModal()
          }}
        >
          <div className="w-full max-w-[640px] max-h-full flex flex-col overflow-hidden desk-surface-solid rounded-2xl">
            <div
              className="px-5 py-3.5 flex items-center justify-between gap-3 shrink-0"
              style={{ borderBottom: '1px solid var(--desk-separator)' }}
            >
              <div>
                <div className="font-semibold text-[14px]">
                  {modalMode === 'acp'
                    ? acpDraft?.isNew
                      ? '添加本地 ACP 智能体'
                      : `编辑 ACP 智能体：${acpDraft?.id}`
                    : providerDraft?.isNew
                      ? '添加自定义提供商'
                      : `编辑模型提供商：${providerDraft?.id}`}
                </div>
                <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  支持选择第三方预设、按 API 协议添加自定义链接，或接入本地 ACP 智能体
                </div>
              </div>
              <button
                onClick={closeProviderModal}
                className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
                aria-label="关闭弹窗"
              >
                <X size={14} />
              </button>
            </div>

            {((modalMode !== 'acp' && providerDraft?.isNew) || (modalMode === 'acp' && acpDraft?.isNew)) && (
              <div
                className="px-5 pt-3 pb-2 shrink-0"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <div className="desk-segmented w-full" role="tablist">
                  <button
                    data-active={modalMode === 'preset'}
                    onClick={() => {
                      setModalMode('preset')
                      if (providerDraft?.isNew) applyPresetToDraft(selectedPresetId)
                    }}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    第三方模型提供商
                  </button>
                  <button
                    data-active={modalMode === 'custom-api'}
                    onClick={() => {
                      setModalMode('custom-api')
                      setDiscoverMsg(null)
                      setDiscoveredIds([])
                      setProviderDraft({
                        id: `custom-${Date.now().toString(36).slice(-4)}`,
                        provider: 'custom',
                        api: 'openai-completions',
                        label: '',
                        baseUrl: '',
                        model: '',
                        models: [],
                        apiKey: '',
                        isNew: true,
                      })
                    }}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    自定义模型 API
                  </button>
                  <button
                    data-active={modalMode === 'acp'}
                    onClick={() => {
                      setModalMode('acp')
                      if (!acpDraft) {
                        setAcpDraft({
                          id: `acp-${Date.now().toString(36).slice(-4)}`,
                          label: '',
                          command: '',
                          argsText: 'acp',
                          cwd: '',
                          envText: '',
                          enabled: true,
                          isNew: true,
                        })
                      }
                    }}
                    className="desk-segmented-item flex-1 justify-center text-[12px]"
                  >
                    本地 ACP 智能体
                  </button>
                </div>
              </div>
            )}

            <div className="flex-1 overflow-y-auto px-5 py-4 flex flex-col gap-3 text-[12px]">
              {(modalMode === 'preset' || modalMode === 'custom-api') && providerDraft && (() => {
                const activePreset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === selectedPresetId)
                const protoMeta =
                  LLM_API_PROTOCOL_OPTIONS.find((o) => o.value === providerDraft.api) ??
                  LLM_API_PROTOCOL_OPTIONS[0]
                return (
                  <>
                    {modalMode === 'preset' && providerDraft.isNew && (
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>选择第三方提供商</span>
                        <select
                          value={selectedPresetId}
                          onChange={(e) => applyPresetToDraft(e.target.value)}
                          className="desk-field h-8 text-[12px]"
                        >
                          {THIRD_PARTY_PROVIDER_PRESETS.map((preset) => (
                            <option key={preset.id} value={preset.id}>
                              {preset.label}（{preset.api}）
                            </option>
                          ))}
                        </select>
                        {activePreset?.desc && (
                          <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                            {activePreset.desc}
                            {activePreset.envVar ? ` · 支持环境变量 ${activePreset.envVar}` : ''}
                          </span>
                        )}
                      </label>
                    )}

                    <div className="grid grid-cols-2 gap-3">
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>提供商 ID（小写字母/数字/-）</span>
                        <input
                          value={providerDraft.id}
                          disabled={!providerDraft.isNew}
                          onChange={(e) =>
                            setProviderDraft({
                              ...providerDraft,
                              id: e.target.value.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
                            })
                          }
                          placeholder="my-provider"
                          className="desk-field h-8 text-[12px] font-mono disabled:opacity-60"
                        />
                      </label>
                      <label className="flex flex-col gap-1 text-[11.5px]">
                        <span style={{ color: 'var(--desk-text-secondary)' }}>显示名称</span>
                        <input
                          value={providerDraft.label}
                          onChange={(e) => setProviderDraft({ ...providerDraft, label: e.target.value })}
                          placeholder="例如：公司网关 / SiliconFlow"
                          className="desk-field h-8 text-[12px]"
                        />
                      </label>
                    </div>

                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>API 协议</span>
                      <select
                        value={providerDraft.api}
                        onChange={(e) =>
                          setProviderDraft({
                            ...providerDraft,
                            api: e.target.value as LlmApiProtocol,
                          })
                        }
                        className="desk-field h-8 text-[12px]"
                      >
                        {LLM_API_PROTOCOL_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                      <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {protoMeta.hint}
                      </span>
                    </label>

                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>Base URL</span>
                      <input
                        value={providerDraft.baseUrl}
                        onChange={(e) => setProviderDraft({ ...providerDraft, baseUrl: e.target.value })}
                        placeholder={protoMeta.placeholder}
                        className="desk-field h-8 text-[12px] font-mono"
                      />
                    </label>

                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>
                        API Key（编辑时留空则保留原有 Key 或读取环境变量）
                      </span>
                      <div className="flex items-center gap-1.5">
                        <input
                          type={showApiKey ? 'text' : 'password'}
                          value={providerDraft.apiKey}
                          onChange={(e) => setProviderDraft({ ...providerDraft, apiKey: e.target.value })}
                          placeholder="sk-..."
                          className="desk-field h-8 text-[12px] font-mono flex-1"
                        />
                        <button
                          type="button"
                          onClick={() => setShowApiKey((v) => !v)}
                          className="desk-btn desk-btn-sm desk-btn-icon h-8 w-8 shrink-0"
                          title={showApiKey ? '隐藏 Key' : '显示 Key'}
                          aria-label={showApiKey ? '隐藏 Key' : '显示 Key'}
                        >
                          {showApiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                        </button>
                      </div>
                    </label>

                    <div
                      className="desk-card p-3 flex flex-col gap-2"
                      style={{ borderColor: 'var(--desk-separator)' }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-[11.5px]">
                          可用模型列表（已选 {providerDraft.models.length} 个）
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleDiscoverModels()}
                          disabled={discoveringModels}
                          className="desk-btn desk-btn-sm desk-pressable"
                        >
                          {discoveringModels ? (
                            <>
                              <Loader2 size={11} className="animate-spin" /> 获取中...
                            </>
                          ) : (
                            <>
                              <RefreshCw size={11} /> 获取可用模型
                            </>
                          )}
                        </button>
                      </div>

                      {discoverMsg && (
                        <div
                          className="text-[11px]"
                          style={{
                            color: discoverMsg.isError
                              ? 'var(--desk-warning)'
                              : 'var(--desk-success)',
                          }}
                        >
                          {discoverMsg.text}
                        </div>
                      )}

                      {discoveredIds.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto py-0.5">
                          {discoveredIds.map((item) => {
                            const selected = providerDraft.models.some((m) => m.id === item.id)
                            return (
                              <button
                                key={`disc-${item.id}`}
                                type="button"
                                onClick={() => toggleModelInDraft(item)}
                                className={`desk-chip cursor-pointer ${selected ? 'desk-chip-success' : ''}`}
                              >
                                {selected ? '✓ ' : '+ '}
                                {item.id}
                              </button>
                            )
                          })}
                        </div>
                      )}

                      <div className="flex items-center gap-1.5">
                        <input
                          value={manualModelInput}
                          onChange={(e) => setManualModelInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault()
                              handleAddManualModel()
                            }
                          }}
                          placeholder="手动输入 Model ID 后按回车添加..."
                          className="desk-field h-7 text-[11.5px] font-mono flex-1"
                        />
                        <button
                          type="button"
                          onClick={handleAddManualModel}
                          disabled={!manualModelInput.trim()}
                          className="desk-btn desk-btn-sm desk-pressable"
                        >
                          添加
                        </button>
                      </div>

                      {providerDraft.models.length > 0 && (
                        <div className="flex flex-col gap-1 max-h-32 overflow-y-auto pt-1">
                          {providerDraft.models.map((m) => {
                            const isDefault = providerDraft.model === m.id
                            return (
                              <div
                                key={`sel-${m.id}`}
                                className="flex items-center justify-between gap-2 px-2 py-1 rounded text-[11px]"
                                style={{ background: 'var(--desk-bg-control)' }}
                              >
                                <span className="font-mono truncate flex-1">{m.id}</span>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => setProviderDraft({ ...providerDraft, model: m.id })}
                                    className={`desk-chip cursor-pointer ${isDefault ? 'desk-chip-success' : ''}`}
                                  >
                                    {isDefault ? '默认模型' : '设为默认'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => toggleModelInDraft(m)}
                                    className="opacity-70 hover:opacity-100 cursor-pointer"
                                    title="移除模型"
                                  >
                                    <X size={11} />
                                  </button>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </>
                )
              })()}

              {modalMode === 'acp' && acpDraft && (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>ID</span>
                      <input
                        value={acpDraft.id}
                        disabled={!acpDraft.isNew}
                        onChange={(e) => setAcpDraft({ ...acpDraft, id: e.target.value })}
                        placeholder="my-acp-agent"
                        className="desk-field h-8 text-[12px] font-mono disabled:opacity-60"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>显示名称</span>
                      <input
                        value={acpDraft.label}
                        onChange={(e) => setAcpDraft({ ...acpDraft, label: e.target.value })}
                        placeholder="例如：OpenCode / Claude Code"
                        className="desk-field h-8 text-[12px]"
                      />
                    </label>
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>启动命令 (command)</span>
                      <input
                        value={acpDraft.command}
                        onChange={(e) => setAcpDraft({ ...acpDraft, command: e.target.value })}
                        placeholder="opencode / agy / dsh"
                        className="desk-field h-8 text-[12px] font-mono"
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11.5px]">
                      <span style={{ color: 'var(--desk-text-secondary)' }}>参数 (args，空格分隔)</span>
                      <input
                        value={acpDraft.argsText}
                        onChange={(e) => setAcpDraft({ ...acpDraft, argsText: e.target.value })}
                        placeholder="acp 或 --profile acp"
                        className="desk-field h-8 text-[12px] font-mono"
                      />
                    </label>
                  </div>
                  <label className="flex flex-col gap-1 text-[11.5px]">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>工作目录 cwd（可选）</span>
                    <input
                      value={acpDraft.cwd}
                      onChange={(e) => setAcpDraft({ ...acpDraft, cwd: e.target.value })}
                      placeholder="E:/Project/my-repo"
                      className="desk-field h-8 text-[12px] font-mono"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-[11.5px]">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>环境变量（每行 KEY=VALUE，支持 ${'{ENV_VAR}'}）</span>
                    <textarea
                      rows={2}
                      value={acpDraft.envText}
                      onChange={(e) => setAcpDraft({ ...acpDraft, envText: e.target.value })}
                      placeholder="API_KEY=${MY_KEY}"
                      className="desk-field text-[11.5px] font-mono resize-none"
                    />
                  </label>
                  <label className="flex items-center gap-2 text-[11.5px] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={acpDraft.enabled}
                      onChange={(e) => setAcpDraft({ ...acpDraft, enabled: e.target.checked })}
                    />
                    <span>启用该本地 ACP 智能体（可在顶栏 Runtime 下拉与「智能体」页签中选择）</span>
                  </label>
                </>
              )}
            </div>

            <div
              className="px-5 py-3 flex items-center justify-end gap-2 shrink-0"
              style={{ borderTop: '1px solid var(--desk-separator)' }}
            >
              <button onClick={closeProviderModal} className="desk-btn desk-btn-sm">
                取消
              </button>
              {modalMode === 'acp' ? (
                <button
                  onClick={() => void handleSaveAcp()}
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                >
                  保存 ACP 配置
                </button>
              ) : (
                <>
                  <button
                    onClick={() => void handleSaveProvider(false)}
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    仅保存
                  </button>
                  <button
                    onClick={() => void handleSaveProvider(true)}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                  >
                    保存并启用
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  )

  if (isHome) {
    return (
      <div className="relative w-full h-full flex flex-col overflow-hidden" style={{ color: 'var(--desk-text-primary)' }}>
        {panelBody}
      </div>
    )
  }

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center p-5 ${motionClass(exiting, 'fade')}`}
      style={{ zIndex: 1050, pointerEvents: exiting ? 'none' : undefined }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        data-desk-panel
        className={`relative w-full max-w-[1060px] h-[min(calc(var(--desk-overlay-vh,100vh)_*_0.82),760px)] flex flex-col overflow-hidden ${rightTab === 'settings' ? 'desk-surface-solid' : 'desk-material-strong'} ${motionClass(exiting, 'pop')}`}
      >
        {panelBody}
      </div>
    </div>
  )
}
