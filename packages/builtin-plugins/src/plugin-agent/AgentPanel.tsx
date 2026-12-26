import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Layers,
  Loader2,
  PanelLeft,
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
  REASONING_EFFORT_OPTIONS,
  getDeckDirections,
  type AgentApprovalDecision,
  type AgentApprovalPolicy,
  type AgentApprovalRequest,
  type AgentConfig,
  type AgentEvent,
  type AgentMemoryEntry,
  type AgentOverlayContext,
  type AgentSessionDetail,
  type AgentSessionMeta,
  type AgentStatusSummary,
  type AgentWorkspace,
  type DeckConfig,
  type DeckState,
  type LlmProviderConfig,
  type MergedDeskConfig,
  type ProviderModelsResponse,
  type ReasoningOptionItem,
  type RouterAgentConfig,
  type ToolRiskLevel,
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
  '记住我偏好智能优先模式右侧翻页',
]

const RISK_META: Record<ToolRiskLevel, { label: string; tone: string }> = {
  read: { label: '只读', tone: 'desk-chip-success' },
  mutate: { label: '变更', tone: '' },
  dangerous: { label: '危险', tone: 'desk-chip-danger' },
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
  const [rightTab, setRightTab] = useState<'none' | 'memory'>(
    initialContext?.initialTab === 'memory' ? 'memory' : 'none'
  )
  const [deckConfig, setDeckConfig] = useState<DeckConfig | null>(null)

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
  const [memories, setMemories] = useState<AgentMemoryEntry[]>([])
  const [newMemoryText, setNewMemoryText] = useState('')
  const [newMemoryTags, setNewMemoryTags] = useState('')
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null)
  const [editingMemoryText, setEditingMemoryText] = useState('')
  const [routers, setRouters] = useState<RouterAgentConfig[]>([])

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

  const isSearchRoleSession = useCallback(
    () => initialContext?.role === 'search' && !userOverrodeSearchRoleRef.current,
    [initialContext?.role]
  )

  const openAgentSettings = useCallback(
    (tab?: 'appearance' | 'providers' | 'agents' | 'policy' | 'deck') => {
      void rpc.invoke('shell.openAgentSettings', tab ? { tab } : undefined).catch(() => undefined)
    },
    [rpc]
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
    const [provList, activeProv, cfg, st, aprs, mems, mergedCfg] = await Promise.all([
      rpc.invoke<LlmProviderConfig[]>('llm.listProviders').catch(() => []),
      rpc.invoke<LlmProviderConfig>('llm.getActiveProvider').catch(() => null),
      rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null),
      rpc.invoke<AgentStatusSummary>('agent.getStatus').catch(() => null),
      rpc.invoke<AgentApprovalRequest[]>('agent.listPendingApprovals').catch(() => []),
      rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => []),
      rpc.invoke<MergedDeskConfig>('config.getMerged').catch(() => null),
    ])
    if (mergedCfg?.deck) setDeckConfig(mergedCfg.deck)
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
      setReasoningEffort(cfg.agents.searchAgent.reasoningEffort ?? 'default')
    } else if (!userSelectedTargetRef.current || !isCurEnabled) {
      setComposerTarget(pickFallbackTarget())
    }
    if (st) setAgentStatus(st)
    if (Array.isArray(aprs)) setPendingApprovals(aprs)
    if (Array.isArray(mems)) setMemories(mems)
  }, [rpc, isSearchRoleSession])

  const refreshRouters = useCallback(async () => {
    const rList = await rpc.invoke<RouterAgentConfig[]>('router.list').catch(() => [])
    if (Array.isArray(rList)) setRouters(rList)
  }, [rpc])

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

  useEffect(() => {
    if (!initialContext) return
    const key = JSON.stringify(initialContext)
    if (autoSentContextKeyRef.current === key) return
    autoSentContextKeyRef.current = key
    userOverrodeSearchRoleRef.current = false

    if (initialContext.initialTab === 'settings') {
      openAgentSettings(initialContext.initialSettingsTab)
      return
    }
    if (initialContext.initialTab === 'memory') {
      setRightTab('memory')
      return
    }
    if (initialContext.focusSessionId) {
      activeSessionIdRef.current = initialContext.focusSessionId
      setActiveSessionId(initialContext.focusSessionId)
      void loadSession(initialContext.focusSessionId)
      void refreshSessions()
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
  }, [initialContext, sendPrompt, openAgentSettings])

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ block: 'end' })
  }, [activeSession?.messages.length, draft?.blocks, pendingApprovals.length])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(160, Math.max(44, el.scrollHeight))}px`
  }, [input])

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
  }, [onClose, isHome, reasoningPopoverOpen, policyPopoverOpen, modelPickerOpen])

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

  const activeReasoningOptions: ReasoningOptionItem[] = useMemo(() => {
    if (composerTarget.providerKind === 'acp') {
      const acpOpts = acpReasoningById[composerTarget.providerId]?.options
      if (acpOpts && acpOpts.length > 0) return acpOpts
    }
    return REASONING_EFFORT_OPTIONS
  }, [composerTarget.providerKind, composerTarget.providerId, acpReasoningById])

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

  const handleApproval = async (approvalId: string, decision: AgentApprovalDecision) => {
    setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId))
    await rpc.invoke('agent.respondApproval', approvalId, decision).catch(() => undefined)
  }

  const handleCancelActiveRun = async () => {
    const targetRunId = activeRunForSession?.runId ?? draft?.runId
    if (!targetRunId) return
    await rpc.invoke('agent.cancelRun', targetRunId).catch(() => undefined)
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
  const searchAgentBinding = agentConfig?.agents?.searchAgent ?? null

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
          onClick={() => openAgentSettings()}
          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
          title="打开独立智体设置窗口"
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
        {drawerOpen && (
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

        {/* 对话 + 审批 + 输入框 */}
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
                className="w-full bg-transparent border-0 outline-none resize-none leading-relaxed px-3.5 pt-3 pb-1"
                style={{
                  fontSize: 'var(--desk-fs-base)',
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
                    onOpenSettings={() => openAgentSettings('providers')}
                    onOpenChange={setModelPickerOpen}
                    disabled={isBusy}
                  />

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
                        background: policyPopoverOpen ? 'var(--desk-bg-hover)' : 'transparent',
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
        className={`relative w-full max-w-[1060px] h-[min(calc(var(--desk-overlay-vh,100vh)_*_0.82),760px)] flex flex-col overflow-hidden desk-material-strong ${motionClass(exiting, 'pop')}`}
      >
        {panelBody}
      </div>
    </div>
  )
}
