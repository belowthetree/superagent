import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  ArrowUp,
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Layers,
  ListPlus,
  Loader2,
  PanelLeft,
  Send,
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
  MAX_MEMORY_LINES,
  REASONING_EFFORT_OPTIONS,
  getDeckDirections,
  normalizeMemoryLine,
  type AgentActiveRunSnapshot,
  type AgentApprovalDecision,
  type AgentApprovalPolicy,
  type AgentApprovalRequest,
  type AgentConfig,
  type AgentEvent,
  type AgentMemoryEntry,
  type AgentOverlayContext,
  type AgentQuestionRequest,
  type AgentQuestionResponse,
  type AgentQueuedPromptItem,
  type AgentSessionDetail,
  type AgentSessionMeta,
  type AgentSlashCommand,
  type AgentStatusSummary,
  type AgentWorkspace,
  type DeckConfig,
  type DeckState,
  type LlmProviderConfig,
  type MergedDeskConfig,
  type ProviderModelsResponse,
  type ReasoningOptionItem,
  type RouterAgentConfig,
  type RouterEvent,
  type RouterExecuteCommandResult,
  type RouterSkillMeta,
  type SessionUsageSummary,
  type ToolRiskLevel,
} from '@superagent/shared'
import { motionClass } from '../motion'
import { ComposerModelPicker, type ComposerTarget } from './ComposerModelPicker'
import { WorkspaceSidebar } from './WorkspaceSidebar'
import {
  ConversationStream,
  type PendingUserMessage,
  type StreamingDraft,
} from './ConversationStream'
import { ContextWindowMeter } from './ContextWindowMeter'
import { SessionSwitcherModal } from './SessionSwitcherModal'
import {
  CLOSED_SESSION_SWITCHER,
  buildRecentSwitchableSessions,
  getSelectedSwitcherSessionId,
  isCtrlTabEvent,
  moveSessionSwitcherIndex,
  openOrStepSessionSwitcher,
  type SessionSwitcherState,
} from './session-switcher'
import { applyAgentEventToBlocks } from './conversation-model'
import { buildToolCallDetail } from './tool-detail-parser'
import {
  CLIENT_SLASH_COMMANDS,
  applySlashCommandSelection,
  detectSlashCommandQuery,
  filterSlashCommands,
  mergeAvailableSlashCommands,
  resolveDirectClientSlashCommand,
  resolveSlashNewTarget,
} from './composer-commands'

export interface AgentPanelRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

export interface AgentPanelProps {
  rpc: AgentPanelRpcLike
  activeDisplayId?: string
  initialContext?: AgentOverlayContext | null
  exiting?: boolean
  active?: boolean
  variant?: 'modal' | 'home'
  deckState?: DeckState | null
  onSwitchToDeck?: () => void
  onClose: () => void
}

const DRAFT_NEW_KEY = '__new__'

const STARTER_PROMPTS = [
  '列出当前打开的窗口与所在屏幕',
  '帮我创建一个剪贴板代码收藏挂件',
  '把桌面切换为浅色主题并检查插件状态',
  '检查当前工作区状态并总结最近修改',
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
  active = true,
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
  const [pendingQuestions, setPendingQuestions] = useState<AgentQuestionRequest[]>([])
  const [questionDrafts, setQuestionDrafts] = useState<
    Record<string, Record<string, string | number | boolean>>
  >({})
  const [sessionUsage, setSessionUsage] = useState<SessionUsageSummary | null>(null)
  const [providerCommands, setProviderCommands] = useState<AgentSlashCommand[]>([])
  const [routerSkillCommands, setRouterSkillCommands] = useState<AgentSlashCommand[]>([])
  const [toolsRefreshTick, setToolsRefreshTick] = useState(0)
  const [cursorPos, setCursorPos] = useState(0)
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashActiveIdx, setSlashActiveIdx] = useState(0)
  const [inlineNotice, setInlineNotice] = useState<string | null>(null)
  const [memories, setMemories] = useState<AgentMemoryEntry[]>([])
  const [memoryBannerOpen, setMemoryBannerOpen] = useState(false)
  const [newMemoryText, setNewMemoryText] = useState('')
  const [newMemoryTags, setNewMemoryTags] = useState('')
  const [editingMemoryId, setEditingMemoryId] = useState<string | null>(null)
  const [editingMemoryText, setEditingMemoryText] = useState('')
  const [routers, setRouters] = useState<RouterAgentConfig[]>([])

  const [input, setInput] = useState('')
  const [draft, setDraft] = useState<StreamingDraft | null>(null)
  const [pendingUserMessage, setPendingUserMessage] = useState<PendingUserMessage | null>(null)
  const [queuedMessages, setQueuedMessages] = useState<AgentQueuedPromptItem[]>([])
  const [errorBanner, setErrorBanner] = useState<{ message: string; fallbackRuntimeId?: string } | null>(null)
  const [switcherState, setSwitcherState] = useState<SessionSwitcherState>(CLOSED_SESSION_SWITCHER)

  const activeSessionIdRef = useRef<string | null>(null)
  const activeSessionRef = useRef<AgentSessionDetail | null>(null)
  const sessionsRef = useRef<AgentSessionMeta[]>(sessions)
  const primarySearchRouterSessionIdRef = useRef<string | undefined>(undefined)
  const sessionVisitTimesRef = useRef<Map<string, number>>(new Map())
  const visitClockRef = useRef(0)
  const prevVisitedSessionIdRef = useRef<string | null>(null)
  const switcherStateRef = useRef<SessionSwitcherState>(switcherState)
  const agentConfigRef = useRef<AgentConfig | null>(null)
  const agentStatusRef = useRef<AgentStatusSummary>(agentStatus)
  const draftRef = useRef<StreamingDraft | null>(draft)
  const pendingUserMessageRef = useRef<PendingUserMessage | null>(pendingUserMessage)
  const inputRef = useRef(input)
  const loadSessionSeqRef = useRef(0)
  const draftTextBySessionRef = useRef<Map<string, string>>(new Map())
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
  const slashMenuOpenRef = useRef(false)
  const scrollEndRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  activeSessionIdRef.current = activeSessionId
  activeSessionRef.current = activeSession
  sessionsRef.current = sessions
  agentConfigRef.current = agentConfig
  agentStatusRef.current = agentStatus
  draftRef.current = draft
  pendingUserMessageRef.current = pendingUserMessage
  inputRef.current = input
  activeProviderIdRef.current = activeProviderId
  activeProviderModelRef.current = activeProviderModel
  composerTargetRef.current = composerTarget
  reasoningEffortRef.current = reasoningEffort

  const updateSwitcherState = useCallback((next: SessionSwitcherState) => {
    switcherStateRef.current = next
    setSwitcherState(next)
  }, [])

  const touchSessionVisit = useCallback((sessionId: string) => {
    const nextTs = Math.max(Date.now(), visitClockRef.current + 1)
    visitClockRef.current = nextTs
    sessionVisitTimesRef.current.set(sessionId, nextTs)
  }, [])

  useEffect(() => {
    if (prevVisitedSessionIdRef.current === activeSessionId) return
    if (prevVisitedSessionIdRef.current) touchSessionVisit(prevVisitedSessionIdRef.current)
    if (activeSessionId) touchSessionVisit(activeSessionId)
    prevVisitedSessionIdRef.current = activeSessionId
  }, [activeSessionId, touchSessionVisit])

  const isSearchRoleSession = useCallback(
    () => initialContext?.role === 'search' && !userOverrodeSearchRoleRef.current,
    [initialContext?.role]
  )

  const openAgentSettings = useCallback(
    (tab?: 'appearance' | 'providers' | 'agents' | 'policy' | 'usage' | 'deck') => {
      void rpc.invoke('shell.openAgentSettings', tab ? { tab } : undefined).catch(() => undefined)
    },
    [rpc]
  )

  const showNotice = useCallback((msg: string) => {
    setInlineNotice(msg)
  }, [])

  useEffect(() => {
    if (!inlineNotice) return
    const timer = setTimeout(() => setInlineNotice(null), 3200)
    return () => clearTimeout(timer)
  }, [inlineNotice])

  const refreshSessions = useCallback(async () => {
    const [list, wsList] = await Promise.all([
      rpc.invoke<AgentSessionMeta[]>('agent.listSessions').catch(() => []),
      rpc.invoke<AgentWorkspace[]>('agent.listWorkspaces').catch(() => []),
    ])
    if (Array.isArray(list)) setSessions(list)
    if (Array.isArray(wsList)) setWorkspaces(wsList)
    return Array.isArray(list) ? list : []
  }, [rpc])

  const switchDraftForSession = useCallback((nextSessionId: string | null) => {
    const prevKey = activeSessionIdRef.current ?? DRAFT_NEW_KEY
    const nextKey = nextSessionId ?? DRAFT_NEW_KEY
    if (prevKey === nextKey) return
    draftTextBySessionRef.current.set(prevKey, inputRef.current)
    const restored = draftTextBySessionRef.current.get(nextKey) ?? ''
    setInput(restored)
    setCursorPos(restored.length)
  }, [])

  const loadSession = useCallback(
    async (sessionId: string) => {
      const seq = ++loadSessionSeqRef.current
      const [detail, snap, queue] = await Promise.all([
        rpc.invoke<AgentSessionDetail | null>('agent.getSession', sessionId).catch(() => null),
        rpc
          .invoke<AgentActiveRunSnapshot | null>('agent.getActiveRunSnapshot', sessionId)
          .catch(() => null),
        rpc
          .invoke<AgentQueuedPromptItem[]>('agent.listSessionQueue', sessionId)
          .catch(() => []),
      ])
      if (seq !== loadSessionSeqRef.current) return
      if (detail) {
        if (detail.id !== activeSessionIdRef.current) {
          switchDraftForSession(detail.id)
          setPendingUserMessage(null)
        }
        setActiveSessionId(detail.id)
        activeSessionIdRef.current = detail.id
        setActiveSession(detail)
        setQueuedMessages(Array.isArray(queue) ? queue : [])
        if (snap) {
          setDraft({
            runId: snap.runId,
            sessionId: snap.sessionId,
            runtimeId: snap.runtimeId,
            startedAt: snap.startedAt,
            blocks: snap.blocks,
          })
        } else {
          setDraft(null)
        }
        const lastMsg = detail.messages[detail.messages.length - 1]
        if (lastMsg?.kind === 'error') {
          setErrorBanner(null)
        }
        setPendingUserMessage((cur) => {
          if (!cur) return null
          const lastUser = [...detail.messages].reverse().find((m) => m.role === 'user')
          if (
            lastUser &&
            lastUser.content.trim() === cur.content.trim() &&
            lastUser.createdAt >= cur.createdAt - 5000
          ) {
            return null
          }
          return cur
        })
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
    [rpc, switchDraftForSession]
  )

  const refreshMeta = useCallback(async () => {
    const [provList, activeProv, cfg, st, aprs, qs, mems, mergedCfg] = await Promise.all([
      rpc.invoke<LlmProviderConfig[]>('llm.listProviders').catch(() => []),
      rpc.invoke<LlmProviderConfig>('llm.getActiveProvider').catch(() => null),
      rpc.invoke<AgentConfig>('agent.getConfig').catch(() => null),
      rpc.invoke<AgentStatusSummary>('agent.getStatus').catch(() => null),
      rpc.invoke<AgentApprovalRequest[]>('agent.listPendingApprovals').catch(() => []),
      rpc.invoke<AgentQuestionRequest[]>('agent.listPendingQuestions').catch(() => []),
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
    if (Array.isArray(qs)) setPendingQuestions(qs)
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
        const preferred =
          list.find((s) => !s.archived && s.sessionKind !== 'router') ??
          list.find((s) => !s.archived)
        if (preferred) await loadSession(preferred.id)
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
      rpc.on<{ sessionId: string; items: AgentQueuedPromptItem[] }>(
        'agent:queue-updated',
        (payload) => {
          if (
            payload &&
            payload.sessionId === activeSessionIdRef.current &&
            Array.isArray(payload.items)
          ) {
            setQueuedMessages(payload.items)
          }
        }
      ),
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
      rpc.on('agent:tools-updated', () => {
        setToolsRefreshTick((t) => t + 1)
      }),
      rpc.on<RouterEvent>('router:event', (ev) => {
        if (ev?.type === 'user-notify' && ev.message) {
          showNotice(ev.message)
        }
      }),
      rpc.on<AgentMemoryEntry[]>('agent:memories-updated', (list) => {
        if (Array.isArray(list)) setMemories(list)
      }),
      rpc.on<SessionUsageSummary>('agent:usage-updated', (summary) => {
        if (summary && summary.sessionId === activeSessionIdRef.current) {
          setSessionUsage(summary)
        }
      }),
      rpc.on<{ runtimeId?: string; commands?: AgentSlashCommand[] }>(
        'agent:commands-updated',
        (ev) => {
          if (!ev?.commands) return
          const activeRuntime =
            composerTargetRef.current.providerKind === 'acp'
              ? composerTargetRef.current.providerId
              : 'builtin'
          if (!ev.runtimeId || ev.runtimeId === activeRuntime) {
            setProviderCommands(ev.commands)
          }
        }
      ),
      rpc.on<AgentEvent>('agent:event', (ev) => {
        if (!ev) return
        if (ev.type === 'approval-required') {
          setPendingApprovals((prev) =>
            prev.some((a) => a.approvalId === ev.approval.approvalId) ? prev : [...prev, ev.approval]
          )
        } else if (ev.type === 'approval-resolved') {
          setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId))
        } else if (ev.type === 'question-required') {
          setPendingQuestions((prev) =>
            prev.some((q) => q.questionId === ev.question.questionId) ? prev : [...prev, ev.question]
          )
          setQuestionDrafts((prev) => {
            if (prev[ev.question.questionId]) return prev
            const init: Record<string, string | number | boolean> = {}
            for (const f of ev.question.fields) {
              if (f.defaultValue !== undefined) init[f.key] = f.defaultValue
              else if (f.type === 'boolean') init[f.key] = false
              else if (f.type === 'select' && f.options?.[0]) init[f.key] = f.options[0].value
              else init[f.key] = ''
            }
            return { ...prev, [ev.question.questionId]: init }
          })
        } else if (ev.type === 'question-resolved') {
          setPendingQuestions((prev) => prev.filter((q) => q.questionId !== ev.questionId))
          setQuestionDrafts((prev) => {
            if (!(ev.questionId in prev)) return prev
            const next = { ...prev }
            delete next[ev.questionId]
            return next
          })
        } else if (ev.type === 'commands-updated') {
          setProviderCommands(ev.commands)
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
            setPendingUserMessage(null)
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
            setPendingUserMessage(null)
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
    if (!activeSessionId) {
      setSessionUsage(null)
      return
    }
    let cancelled = false
    void rpc
      .invoke<SessionUsageSummary | null>('agent.getSessionUsage', activeSessionId)
      .then((u) => {
        if (!cancelled) setSessionUsage(u ?? null)
      })
      .catch(() => {
        if (!cancelled) setSessionUsage(null)
      })
    return () => {
      cancelled = true
    }
  }, [rpc, activeSessionId])

  useEffect(() => {
    const rtId = composerTarget.providerKind === 'acp' ? composerTarget.providerId : 'builtin'
    let cancelled = false
    void rpc
      .invoke<AgentSlashCommand[]>('agent.listSlashCommands', rtId, activeSessionId ?? undefined)
      .then((cmds) => {
        if (!cancelled) setProviderCommands(Array.isArray(cmds) ? cmds : [])
      })
      .catch(() => {
        if (!cancelled) setProviderCommands([])
      })
    return () => {
      cancelled = true
    }
  }, [rpc, composerTarget.providerKind, composerTarget.providerId, activeSessionId])

  const sendPrompt = useCallback(
    async (
      text: string,
      opts?: { forceNewSession?: boolean; runtimeId?: string; queueMode?: 'queue' }
    ) => {
      const clean = text.trim()
      if (!clean) return
      setErrorBanner(null)
      setSlashDismissed(false)

      const clientCmd = resolveDirectClientSlashCommand(clean)
      if (clientCmd) {
        setInput('')
        setCursorPos(0)
        const name = clientCmd.command.name
        if (name === 'new' || name === 'clear') {
          const newTarget = resolveSlashNewTarget({
            activeSession: activeSessionRef.current,
            isSearchRole: isSearchRoleSession(),
            configuredSearchRouterId: agentConfigRef.current?.agents?.searchAgent?.routerId,
            defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
          })
          if (newTarget.kind === 'router') {
            const prevSameRouterId =
              activeSessionRef.current?.sessionKind === 'router' &&
              activeSessionRef.current.routerId === newTarget.routerId
                ? activeSessionRef.current.id
                : undefined
            const cmdName = name === 'clear' || clientCmd.rawName === 'clear' ? 'clear' : 'new'
            const res = await rpc
              .invoke<RouterExecuteCommandResult>('router.executeCommand', {
                routerId: newTarget.routerId,
                command: cmdName,
                ...(clientCmd.arg ? { arg: clientCmd.arg } : {}),
                source: 'slash-command',
                ...(prevSameRouterId ? { previousSessionId: prevSameRouterId } : {}),
              })
              .catch(() => null)
            if (!res) {
              showNotice('开启路由新会话失败：目标路由不存在或未启用')
              return
            }
            if (res.blocked || res.dropped) {
              showNotice(res.message || '指令已被路由 Hook 拦截')
              return
            }
            const created = res.session
            if (!created) {
              showNotice(res.message || '开启路由新会话失败')
              return
            }
            loadSessionSeqRef.current += 1
            draftTextBySessionRef.current.delete(activeSessionIdRef.current ?? DRAFT_NEW_KEY)
            setDraft(null)
            setPendingUserMessage(null)
            setQueuedMessages([])
            setMemoryBannerOpen(false)
            activeSessionIdRef.current = created.id
            activeSessionRef.current = created
            setActiveSessionId(created.id)
            setActiveSession(created)
            await Promise.all([refreshSessions(), refreshRouters()])
            showNotice(`已归档旧会话，并为路由「${created.title}」开启新会话`)
            return
          }

          userOverrodeSearchRoleRef.current = true
          const prevSession = activeSessionRef.current
          const runtimeId =
            composerTargetRef.current.providerKind === 'acp'
              ? composerTargetRef.current.providerId
              : 'builtin'
          const created = await rpc
            .invoke<AgentSessionDetail>('agent.createSession', {
              runtimeId,
              ...(newTarget.workspaceId ? { workspaceId: newTarget.workspaceId } : {}),
            })
            .catch(() => null)
          if (created) {
            const shouldArchivePrev =
              Boolean(prevSession) &&
              !prevSession!.archived &&
              prevSession!.sessionKind !== 'router' &&
              prevSession!.id !== created.id
            if (shouldArchivePrev) {
              await rpc
                .invoke('agent.archiveSession', prevSession!.id, true)
                .catch(() => undefined)
            }
            loadSessionSeqRef.current += 1
            draftTextBySessionRef.current.delete(activeSessionIdRef.current ?? DRAFT_NEW_KEY)
            setDraft(null)
            setPendingUserMessage(null)
            setQueuedMessages([])
            activeSessionIdRef.current = created.id
            activeSessionRef.current = created
            setActiveSessionId(created.id)
            setActiveSession(created)
            await refreshSessions()
            showNotice(shouldArchivePrev ? '已归档旧会话并创建新会话' : '已创建新会话')
          }
          return
        }
        if (name === 'compact') {
          if (!activeSessionIdRef.current) {
            showNotice('请先打开一个会话再压缩上下文')
            return
          }
          if (
            activeSessionRef.current?.sessionKind === 'router' &&
            activeSessionRef.current.routerId
          ) {
            const res = await rpc
              .invoke<RouterExecuteCommandResult>('router.executeCommand', {
                routerId: activeSessionRef.current.routerId,
                command: 'compact',
                ...(clientCmd.arg ? { arg: clientCmd.arg } : {}),
                source: 'slash-command',
                previousSessionId: activeSessionRef.current.id,
              })
              .catch(() => null)
            if (!res) {
              showNotice('压缩上下文失败')
              return
            }
            if (res.blocked || res.dropped) {
              showNotice(res.message || '指令已被路由 Hook 拦截')
              return
            }
            showNotice(
              res.message ||
                (res.ok ? `已压缩 ${res.summarizedCount ?? 0} 条消息` : '无需压缩')
            )
            if (res.ok && activeSessionIdRef.current) {
              void loadSession(activeSessionIdRef.current)
            }
            return
          }
          const res = await rpc
            .invoke<{ ok: boolean; summarizedCount: number; message?: string }>(
              'agent.compactSession',
              activeSessionIdRef.current
            )
            .catch(() => null)
          showNotice(res?.message || (res?.ok ? `已压缩 ${res.summarizedCount} 条消息` : '无需压缩'))
          if (res?.ok && activeSessionIdRef.current) {
            void loadSession(activeSessionIdRef.current)
          }
          return
        }
        if (name === 'memory') {
          setRightTab((t) => (t === 'memory' ? 'none' : 'memory'))
          showNotice('已切换长期记忆侧栏')
          return
        }
        if (name === 'tools') {
          openAgentSettings('policy')
          return
        }
        if (name === 'usage') {
          openAgentSettings('usage')
          return
        }
        if (name === 'settings') {
          openAgentSettings()
          return
        }
        if (name === 'policy') {
          const arg = clientCmd.arg.toLowerCase()
          if (arg === 'strict' || arg === 'balanced' || arg === 'trusted') {
            const cfg = await rpc
              .invoke<AgentConfig>('agent.updateConfig', { approvalPolicy: arg })
              .catch(() => null)
            if (cfg) setAgentConfig(cfg)
            const label = POLICY_OPTIONS.find((p) => p.id === arg)?.label ?? arg
            showNotice(`已切换工具审批策略为：${label}`)
          } else {
            showNotice('用法：/policy <strict|balanced|trusted>')
          }
          return
        }
        if (name === 'help') {
          showNotice(
            `可用指令：${CLIENT_SLASH_COMMANDS.map((c) => `/${c.name}`).join('  ')}`
          )
          return
        }
      }

      if (activeSessionRef.current?.archived) {
        showNotice('该会话已归档，请先恢复后再发送消息')
        return
      }

      const prevSessionKey = activeSessionIdRef.current ?? DRAFT_NEW_KEY
      setInput('')
      setCursorPos(0)
      draftTextBySessionRef.current.delete(prevSessionKey)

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
          setQueuedMessages([])
        }
      }

      const currentlyBusy =
        Boolean(pendingUserMessageRef.current) ||
        (Boolean(targetSessionId) &&
          (agentStatusRef.current.activeRuns.some((r) => r.sessionId === targetSessionId) ||
            draftRef.current?.sessionId === targetSessionId))
      const shouldQueue =
        opts?.queueMode === 'queue' || (currentlyBusy && !opts?.forceNewSession)

      if (!shouldQueue) {
        const pendingMsg: PendingUserMessage = {
          id: `pending-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`,
          content: clean,
          createdAt: Date.now(),
        }
        pendingUserMessageRef.current = pendingMsg
        setPendingUserMessage(pendingMsg)
      }

      const payload: Record<string, unknown> = {
        sessionId: targetSessionId,
        prompt: clean,
        activeDisplayId,
      }
      if (shouldQueue) {
        payload.busyPolicy = 'queue'
      }
      if (reasoningEffortRef.current !== undefined && reasoningEffortRef.current !== 'default') {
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

      try {
        const res = await rpc.invoke<{
          sessionId: string
          runId: string
          runtimeId: string
          queued?: boolean
        }>('agent.sendMessage', payload)
        if (res?.queued && !shouldQueue) {
          pendingUserMessageRef.current = null
          setPendingUserMessage(null)
        }
        if (res?.sessionId) {
          activeSessionIdRef.current = res.sessionId
          setActiveSessionId(res.sessionId)
          void loadSession(res.sessionId)
          void refreshSessions()
        }
      } catch (err) {
        if (!shouldQueue) {
          pendingUserMessageRef.current = null
          setPendingUserMessage(null)
        }
        setInput((cur) => {
          if (cur.trim().length > 0) return cur
          return clean
        })
        setErrorBanner({ message: err instanceof Error ? err.message : String(err) })
      }
    },
    [rpc, activeDisplayId, isSearchRoleSession, loadSession, refreshSessions, openAgentSettings, showNotice]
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

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    if (el.value.length === 0) {
      el.style.height = '44px'
      el.style.overflowY = 'hidden'
      return
    }
    if (el.clientWidth === 0) return
    el.style.height = 'auto'
    const nextHeight = Math.min(160, Math.max(44, el.scrollHeight))
    el.style.height = `${nextHeight}px`
    el.style.overflowY = el.scrollHeight > 160 ? 'auto' : 'hidden'
  }, [])

  useLayoutEffect(() => {
    syncTextareaHeight()
  }, [input, syncTextareaHeight])

  useEffect(() => {
    const el = textareaRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => {
      if (el.value.length > 0) syncTextareaHeight()
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [syncTextareaHeight])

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
      if (slashMenuOpenRef.current) {
        e.preventDefault()
        setSlashDismissed(true)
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
    if (reasoningEffort === '') {
      return { id: '', label: '默认（跟随提供方）' }
    }
    if (reasoningEffort && reasoningEffort !== 'default') {
      return { id: reasoningEffort, label: reasoningEffort }
    }
    return (
      activeReasoningOptions.find((o) => o.id === 'default') ??
      REASONING_EFFORT_OPTIONS[0]
    )
  }, [activeReasoningOptions, reasoningEffort])

  const activeRouterIdForSkills = useMemo(() => {
    if (activeSession?.sessionKind === 'router' && activeSession.routerId) {
      return activeSession.routerId
    }
    if (!activeSessionId && isSearchRoleSession()) {
      const configured = agentConfig?.agents?.searchAgent?.routerId
      if (configured === '') return null
      return configured?.trim() || DEFAULT_SEARCH_ROUTER_ID
    }
    return null
  }, [
    activeSession?.sessionKind,
    activeSession?.routerId,
    activeSessionId,
    isSearchRoleSession,
    agentConfig?.agents?.searchAgent?.routerId,
  ])

  useEffect(() => {
    if (!activeRouterIdForSkills) {
      setRouterSkillCommands([])
      return
    }
    let cancelled = false
    void rpc
      .invoke<RouterSkillMeta[]>('router.listSkills', activeRouterIdForSkills)
      .then((skills) => {
        if (cancelled) return
        if (!Array.isArray(skills)) {
          setRouterSkillCommands([])
          return
        }
        setRouterSkillCommands(
          skills.map((s) => ({
            name: s.id,
            description: `${s.name}：${s.description}`,
            source: 'provider' as const,
            kind: 'skill' as const,
            execution: 'insert' as const,
          }))
        )
      })
      .catch(() => {
        if (!cancelled) setRouterSkillCommands([])
      })
    return () => {
      cancelled = true
    }
  }, [rpc, activeRouterIdForSkills, routers, agentConfig, toolsRefreshTick])

  const availableSlashCommands = useMemo(
    () =>
      mergeAvailableSlashCommands(
        [...routerSkillCommands, ...providerCommands],
        CLIENT_SLASH_COMMANDS
      ),
    [routerSkillCommands, providerCommands]
  )
  const slashQuery = useMemo(
    () => detectSlashCommandQuery(input, cursorPos),
    [input, cursorPos]
  )
  const filteredSlashCommands = useMemo(
    () => (slashQuery ? filterSlashCommands(availableSlashCommands, slashQuery.query) : []),
    [slashQuery, availableSlashCommands]
  )
  const slashMenuOpen = Boolean(slashQuery && !slashDismissed && filteredSlashCommands.length > 0)
  slashMenuOpenRef.current = slashMenuOpen

  useEffect(() => {
    setSlashActiveIdx(0)
  }, [slashQuery?.query])

  const handleApplySlashCommand = useCallback(
    (cmd: AgentSlashCommand) => {
      if (!slashQuery) return
      if (cmd.source === 'client' && cmd.execution === 'immediate') {
        void sendPrompt(`/${cmd.name}`)
        return
      }
      const next = applySlashCommandSelection(input, slashQuery, cmd)
      setInput(next)
      setCursorPos(next.length)
      setSlashDismissed(false)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(next.length, next.length)
      })
    },
    [slashQuery, input, sendPrompt]
  )

  const handleQuestionRespond = async (
    questionId: string,
    action: AgentQuestionResponse['action']
  ) => {
    const content = action === 'accept' ? questionDrafts[questionId] : undefined
    setPendingQuestions((prev) => prev.filter((q) => q.questionId !== questionId))
    await rpc.invoke('agent.respondQuestion', questionId, { action, content }).catch(() => undefined)
  }

  const activeRunForSession = agentStatus.activeRuns.find((r) => r.sessionId === activeSessionId)
  const visibleApprovals = pendingApprovals.filter(
    (a) => !activeSessionId || a.sessionId === activeSessionId
  )
  const visibleQuestions = pendingQuestions.filter(
    (q) => !activeSessionId || q.sessionId === activeSessionId
  )
  const pendingApprovalSessionIds = useMemo(
    () => new Set(pendingApprovals.map((a) => a.sessionId)),
    [pendingApprovals]
  )
  const sessionById = useMemo(() => {
    const map = new Map<string, AgentSessionMeta>()
    for (const s of sessions) map.set(s.id, s)
    return map
  }, [sessions])
  const workspacesById = useMemo(() => {
    const map = new Map<string, AgentWorkspace>()
    for (const w of workspaces) map.set(w.id, w)
    return map
  }, [workspaces])
  const runningSessionIds = useMemo(
    () => new Set(agentStatus.activeRuns.map((r) => r.sessionId)),
    [agentStatus.activeRuns]
  )
  const switcherSessions = useMemo(() => {
    if (!switcherState.open) return []
    const list: AgentSessionMeta[] = []
    for (const id of switcherState.sessionIds) {
      const s = sessionById.get(id)
      if (s && !s.archived) list.push(s)
    }
    return list
  }, [switcherState.open, switcherState.sessionIds, sessionById])
  const clampedSwitcherIndex =
    switcherSessions.length > 0
      ? Math.min(switcherState.selectedIndex, switcherSessions.length - 1)
      : 0

  const handleSelectSession = useCallback(
    (id: string, opts?: { focusComposer?: boolean }) => {
      const picked = sessionsRef.current.find((s) => s.id === id)
      if (picked?.sessionKind !== 'router') {
        userOverrodeSearchRoleRef.current = true
      }
      setDraft(null)
      setPendingUserMessage(null)
      setQueuedMessages([])
      setErrorBanner(null)
      void loadSession(id)
      if (opts?.focusComposer) {
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
    },
    [loadSession]
  )

  const cancelSessionSwitcher = useCallback(() => {
    updateSwitcherState(CLOSED_SESSION_SWITCHER)
  }, [updateSwitcherState])

  const commitSessionSwitch = useCallback(
    (targetSessionId?: string | null) => {
      updateSwitcherState(CLOSED_SESSION_SWITCHER)
      if (!targetSessionId) return
      if (targetSessionId === activeSessionIdRef.current) {
        requestAnimationFrame(() => textareaRef.current?.focus())
        return
      }
      if (sessionsRef.current.some((s) => s.id === targetSessionId && !s.archived)) {
        handleSelectSession(targetSessionId, { focusComposer: true })
      }
    },
    [updateSwitcherState, handleSelectSession]
  )

  useEffect(() => {
    if (!active || exiting) {
      if (switcherStateRef.current.open) {
        updateSwitcherState(CLOSED_SESSION_SWITCHER)
      }
    }
  }, [active, exiting, updateSwitcherState])

  useEffect(() => {
    if (!active || exiting) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (isCtrlTabEvent(e)) {
        e.preventDefault()
        e.stopPropagation()
        if (!switcherStateRef.current.open) {
          setModelPickerOpen(false)
          setReasoningPopoverOpen(false)
          setPolicyPopoverOpen(false)
          setSlashDismissed(true)
        }
        const orderedSessionIds = switcherStateRef.current.open
          ? switcherStateRef.current.sessionIds
          : buildRecentSwitchableSessions({
              sessions: sessionsRef.current,
              activeSessionId: activeSessionIdRef.current,
              primarySearchRouterSessionId: primarySearchRouterSessionIdRef.current,
              visitTimes: sessionVisitTimesRef.current,
            }).map((s) => s.id)
        const next = openOrStepSessionSwitcher(switcherStateRef.current, {
          orderedSessionIds,
          activeSessionId: activeSessionIdRef.current,
          direction: e.shiftKey ? 'prev' : 'next',
        })
        updateSwitcherState(next)
        return
      }

      if (!switcherStateRef.current.open) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        cancelSessionSwitcher()
      } else if (e.key === 'Enter') {
        e.preventDefault()
        e.stopPropagation()
        commitSessionSwitch(getSelectedSwitcherSessionId(switcherStateRef.current))
      } else if (e.key === 'ArrowDown' || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'next'))
      } else if (e.key === 'ArrowUp' || (e.key === 'Tab' && e.shiftKey)) {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'prev'))
      } else if (e.key === 'Home') {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'first'))
      } else if (e.key === 'End') {
        e.preventDefault()
        e.stopPropagation()
        updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, 'last'))
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (
        switcherStateRef.current.open &&
        (e.key === 'Control' || (e.key === 'Tab' && !e.ctrlKey))
      ) {
        e.preventDefault()
        commitSessionSwitch(getSelectedSwitcherSessionId(switcherStateRef.current))
      }
    }
    const onBlur = () => {
      if (switcherStateRef.current.open) {
        cancelSessionSwitcher()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [active, exiting, updateSwitcherState, cancelSessionSwitcher, commitSessionSwitch])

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
      switchDraftForSession(created.id)
      setDraft(null)
      setPendingUserMessage(null)
      setQueuedMessages([])
      setErrorBanner(null)
      activeSessionIdRef.current = created.id
      activeSessionRef.current = created
      setActiveSessionId(created.id)
      setActiveSession(created)
      await refreshSessions()
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }

  const handleArchiveSession = useCallback(
    async (sessionId: string) => {
      const archived = await rpc
        .invoke<AgentSessionMeta | null>('agent.archiveSession', sessionId, true)
        .catch(() => null)
      if (!archived) return
      draftTextBySessionRef.current.delete(sessionId)
      const rest = await refreshSessions()
      if (activeSessionIdRef.current === sessionId) {
        setPendingUserMessage(null)
        setQueuedMessages([])
        setDraft(null)
        const fallback =
          rest.find((s) => !s.archived && s.sessionKind !== 'router') ??
          rest.find((s) => !s.archived)
        if (fallback) {
          await loadSession(fallback.id)
        } else {
          loadSessionSeqRef.current += 1
          activeSessionIdRef.current = null
          activeSessionRef.current = null
          setActiveSessionId(null)
          setActiveSession(null)
        }
      }
      showNotice(`已归档「${archived.title}」`)
    },
    [rpc, refreshSessions, loadSession, showNotice]
  )

  const handleRestoreSession = useCallback(
    async (ses: Pick<AgentSessionMeta, 'id' | 'title' | 'sessionKind'>) => {
      if (ses.sessionKind === 'router') {
        const restored = await rpc
          .invoke<AgentSessionDetail | null>('router.restoreSession', ses.id)
          .catch(() => null)
        if (!restored) {
          showNotice('恢复路由会话失败：目标路由不存在')
          return
        }
        loadSessionSeqRef.current += 1
        setDraft(null)
        setPendingUserMessage(null)
        setQueuedMessages([])
        setErrorBanner(null)
        activeSessionIdRef.current = restored.id
        activeSessionRef.current = restored
        setActiveSessionId(restored.id)
        setActiveSession(restored)
        await Promise.all([refreshSessions(), refreshRouters()])
        showNotice(`已恢复路由会话「${restored.title}」为当前活跃会话`)
      } else {
        const restored = await rpc
          .invoke<AgentSessionMeta | null>('agent.archiveSession', ses.id, false)
          .catch(() => null)
        if (!restored) return
        await refreshSessions()
        await loadSession(ses.id)
        showNotice(`已恢复会话「${restored.title}」`)
      }
      requestAnimationFrame(() => textareaRef.current?.focus())
    },
    [rpc, refreshSessions, refreshRouters, loadSession, showNotice]
  )

  const handleResetPrimarySearchRouter = useCallback(async () => {
    const binding = agentConfigRef.current?.agents?.searchAgent
    const targetRouterId =
      binding?.routerId === undefined ? DEFAULT_SEARCH_ROUTER_ID : binding.routerId.trim()
    if (!targetRouterId) {
      showNotice('当前未启用搜索路由')
      return
    }
    const prevSameRouterId =
      activeSessionRef.current?.sessionKind === 'router' &&
      activeSessionRef.current.routerId === targetRouterId
        ? activeSessionRef.current.id
        : undefined
    const res = await rpc
      .invoke<RouterExecuteCommandResult>('router.executeCommand', {
        routerId: targetRouterId,
        command: 'new',
        source: 'sidebar-button',
        ...(prevSameRouterId ? { previousSessionId: prevSameRouterId } : {}),
      })
      .catch(() => null)
    if (!res) {
      showNotice('开启路由新会话失败：目标路由不存在或未启用')
      return
    }
    if (res.blocked || res.dropped) {
      showNotice(res.message || '指令已被路由 Hook 拦截')
      return
    }
    const created = res.session
    if (!created) {
      showNotice(res.message || '开启路由新会话失败')
      return
    }
    loadSessionSeqRef.current += 1
    draftTextBySessionRef.current.delete(activeSessionIdRef.current ?? DRAFT_NEW_KEY)
    setDraft(null)
    setPendingUserMessage(null)
    setQueuedMessages([])
    setErrorBanner(null)
    setMemoryBannerOpen(false)
    activeSessionIdRef.current = created.id
    activeSessionRef.current = created
    setActiveSessionId(created.id)
    setActiveSession(created)
    await Promise.all([refreshSessions(), refreshRouters()])
    showNotice(`已归档旧会话，并为路由「${created.title}」开启新会话`)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [rpc, refreshSessions, refreshRouters, showNotice])

  const handleApproval = async (approvalId: string, decision: AgentApprovalDecision) => {
    setPendingApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId))
    await rpc.invoke('agent.respondApproval', approvalId, decision).catch(() => undefined)
  }

  const handleCancelActiveRun = async () => {
    const targetRunId = activeRunForSession?.runId ?? draft?.runId
    if (!targetRunId) return
    await rpc.invoke('agent.cancelRun', targetRunId).catch(() => undefined)
  }

  const handleCancelQueuedMessage = useCallback(
    async (item: AgentQueuedPromptItem) => {
      await rpc
        .invoke('agent.cancelQueuedMessage', item.sessionId, item.runId)
        .catch(() => undefined)
    },
    [rpc]
  )

  const handleEditQueuedMessage = useCallback(
    async (item: AgentQueuedPromptItem) => {
      const removed = await rpc
        .invoke<AgentQueuedPromptItem | null>(
          'agent.editQueuedMessage',
          item.sessionId,
          item.runId
        )
        .catch(() => null)
      if (!removed) return
      setInput(removed.prompt)
      setCursorPos(removed.prompt.length)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(removed.prompt.length, removed.prompt.length)
      })
    },
    [rpc]
  )

  const handleSendQueuedNow = useCallback(
    async (item: AgentQueuedPromptItem) => {
      await rpc
        .invoke('agent.sendQueuedNow', item.sessionId, item.runId)
        .catch((err) => {
          setErrorBanner({ message: err instanceof Error ? err.message : String(err) })
        })
    },
    [rpc]
  )

  const copyTextToClipboard = useCallback(
    async (text: string) => {
      try {
        const ok = await rpc.invoke<boolean>('os.writeClipboard', text)
        if (ok) return
      } catch {
        // 降级到浏览器剪贴板 API
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      }
    },
    [rpc]
  )

  const handleAddMemory = async () => {
    const text = normalizeMemoryLine(newMemoryText)
    if (!text) return
    const tags = newMemoryTags
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)
    try {
      await rpc.invoke('agent.addMemory', text, tags, activeSessionId ?? undefined)
      setNewMemoryText('')
      setNewMemoryTags('')
      const next = await rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => [])
      if (Array.isArray(next)) setMemories(next)
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err))
    }
  }

  const renderedMessages = activeSession?.messages ?? []
  const isBusy = Boolean(activeRunForSession || draft || pendingUserMessage)
  const activeWorkspace = activeSession?.workspaceId
    ? workspaces.find((w) => w.id === activeSession.workspaceId) ?? null
    : null
  const deckDirs = getDeckDirections(deckState?.pagerSide ?? deckConfig?.pagerSide ?? 'right')
  const enterKeyLabel = deckDirs.enterDir === 'r' ? 'Win+→' : 'Win+←'
  const searchAgentBinding = agentConfig?.agents?.searchAgent ?? null
  const primarySearchRouterSessionId = useMemo(() => {
    const targetId =
      searchAgentBinding?.routerId === undefined
        ? DEFAULT_SEARCH_ROUTER_ID
        : searchAgentBinding.routerId
    return targetId
      ? routers.find((r) => r.id === targetId)?.persistentSessionId
      : undefined
  }, [searchAgentBinding?.routerId, routers])
  primarySearchRouterSessionIdRef.current = primarySearchRouterSessionId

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
            primarySearchRouterSessionId={primarySearchRouterSessionId}
            agentStatus={agentStatus}
            pendingApprovalSessionIds={pendingApprovalSessionIds}
            width={sidebarWidth}
            onResizeWidth={handleResizeSidebar}
            onSelectSession={(id) => handleSelectSession(id)}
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
            onArchiveSession={(id) => {
              void handleArchiveSession(id)
            }}
            onRestoreSession={(ses) => {
              void handleRestoreSession(ses)
            }}
            onResetRouterSession={() => {
              void handleResetPrimarySearchRouter()
            }}
            onDeleteSession={(id) => {
              void rpc.invoke('agent.deleteSession', id).then(async () => {
                draftTextBySessionRef.current.delete(id)
                const rest = await refreshSessions()
                if (activeSessionId === id) {
                  setPendingUserMessage(null)
                  setQueuedMessages([])
                  const fallback =
                    rest.find((s) => !s.archived && s.sessionKind !== 'router') ??
                    rest.find((s) => !s.archived)
                  if (fallback) await loadSession(fallback.id)
                  else {
                    activeSessionIdRef.current = null
                    activeSessionRef.current = null
                    setActiveSessionId(null)
                    setActiveSession(null)
                  }
                }
              })
            }}
            onCreateWorkspace={async (input) => {
              const created = await rpc.invoke<AgentWorkspace>('agent.createWorkspace', input)
              await refreshSessions()
              return created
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
            onNotify={showNotice}
          />
        )}

        {/* 对话 + 审批 + 输入框 */}
        <section className="flex-1 min-w-0 flex flex-col min-h-0">
          {(() => {
            if (activeSession?.sessionKind !== 'router' || !activeSession.routerId) return null
            const activeRouter = routers.find((r) => r.id === activeSession.routerId)
            const policy = activeRouter?.memoryPolicy
            if (
              !policy?.enabled ||
              !policy.injectOnNewSession ||
              agentConfig?.memoryEnabled === false
            ) {
              return null
            }
            const snap = activeSession.injectedMemorySnapshot
            const maxLines = snap?.maxLines ?? policy.maxLines ?? MAX_MEMORY_LINES
            const displayLines = (snap
              ? snap.lines
              : memories.map((m) => m.text)
            )
              .map((line) => normalizeMemoryLine(line))
              .filter(Boolean)
              .slice(0, maxLines)
            const count = displayLines.length
            return (
              <div
                className="px-4 py-1.5 shrink-0"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <div className="w-full max-w-[880px] mx-auto flex flex-col gap-1">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => setMemoryBannerOpen((v) => !v)}
                      className="flex items-center gap-1.5 cursor-pointer hover:opacity-100 opacity-85"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      <Brain size={12} style={{ color: 'var(--desk-accent)' }} />
                      <span>
                        {snap
                          ? `已注入长期记忆（${count}/${maxLines} 行）`
                          : `首轮对话将自动注入长期记忆（当前 ${count}/${maxLines} 行）`}
                      </span>
                      <ChevronDown
                        size={11}
                        style={{
                          transform: memoryBannerOpen ? 'rotate(180deg)' : undefined,
                          transition: 'transform 150ms',
                        }}
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => setRightTab('memory')}
                      className="text-[10.5px] cursor-pointer hover:opacity-100 opacity-75"
                      style={{ color: 'var(--desk-accent)' }}
                    >
                      编辑记忆
                    </button>
                  </div>
                  {memoryBannerOpen && (
                    <div
                      className="rounded-lg px-2.5 py-2 text-[11px] flex flex-col gap-1"
                      style={{
                        background: 'var(--desk-bg-control)',
                        border: '1px solid var(--desk-separator)',
                        color: 'var(--desk-text-secondary)',
                      }}
                    >
                      {displayLines.length === 0 ? (
                        <span>当前暂无可注入的长期记忆</span>
                      ) : (
                        displayLines.map((line, i) => (
                          <div key={`inj-${i}`} className="truncate" title={line}>
                            {i + 1}. {line}
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })()}
          <ConversationStream
            activeSessionId={activeSessionId}
            messages={renderedMessages}
            draft={draft}
            pendingUserMessage={pendingUserMessage}
            workspaceCwd={activeWorkspace?.rootPath}
            starterPrompts={STARTER_PROMPTS}
            onSelectStarterPrompt={(sample) => void sendPrompt(sample)}
            onRetryPrompt={(prompt) => void sendPrompt(prompt)}
            onCopyText={copyTextToClipboard}
            errorBanner={errorBanner}
            onDismissError={() => setErrorBanner(null)}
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
            <div className="px-4 pb-2 shrink-0">
              <div className="w-full max-w-[880px] mx-auto flex flex-col gap-2">
                {visibleApprovals.map((apr) => {
                const isDanger = apr.risk === 'dangerous'
                const detail = buildToolCallDetail({
                  name: apr.toolName,
                  args: apr.args,
                })
                const previewText =
                  detail?.type === 'shell'
                    ? `$ ${detail.command}`
                    : detail?.type === 'edit' || detail?.type === 'write' || detail?.type === 'read'
                      ? detail.filePath || apr.summary
                      : formatJson(apr.args)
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
                      className="desk-chat-selectable select-text p-2 rounded font-mono text-[10.5px] overflow-x-auto max-h-24 m-0"
                      style={{ background: 'var(--desk-bg-control)' }}
                    >
                      {previewText}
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
            </div>
          )}

          {/* 内联交互提问卡片（ACP elicitation/create） */}
          {visibleQuestions.length > 0 && (
            <div className="px-4 pb-2 shrink-0">
              <div className="w-full max-w-[880px] mx-auto flex flex-col gap-2">
                {visibleQuestions.map((q) => {
                  const vals = questionDrafts[q.questionId] ?? {}
                  return (
                    <div
                      key={q.questionId}
                      className="p-3 rounded-xl flex flex-col gap-2 text-[12px]"
                      style={{
                        background: 'var(--desk-accent-soft)',
                        border: '1px solid var(--desk-border-active)',
                      }}
                    >
                      <div className="font-semibold">{q.message}</div>
                      {q.mode === 'url' && q.url && (
                        <div className="font-mono text-[11px] break-all opacity-80">{q.url}</div>
                      )}
                      {q.fields.map((field) => (
                        <div key={field.key} className="flex flex-col gap-1">
                          <label className="text-[11px] font-medium">
                            {field.label}
                            {field.required && <span style={{ color: 'var(--desk-danger)' }}> *</span>}
                          </label>
                          {field.description && (
                            <span className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                              {field.description}
                            </span>
                          )}
                          {field.type === 'select' && field.options ? (
                            <select
                              value={String(vals[field.key] ?? '')}
                              onChange={(e) =>
                                setQuestionDrafts((prev) => ({
                                  ...prev,
                                  [q.questionId]: { ...vals, [field.key]: e.target.value },
                                }))
                              }
                              className="desk-field h-8 text-[11.5px]"
                            >
                              {field.options.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          ) : field.type === 'boolean' ? (
                            <label className="inline-flex items-center gap-2 text-[11.5px] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={Boolean(vals[field.key])}
                                onChange={(e) =>
                                  setQuestionDrafts((prev) => ({
                                    ...prev,
                                    [q.questionId]: { ...vals, [field.key]: e.target.checked },
                                  }))
                                }
                              />
                              <span>启用</span>
                            </label>
                          ) : (
                            <input
                              type={field.type === 'number' ? 'number' : 'text'}
                              value={String(vals[field.key] ?? '')}
                              onChange={(e) =>
                                setQuestionDrafts((prev) => ({
                                  ...prev,
                                  [q.questionId]: {
                                    ...vals,
                                    [field.key]:
                                      field.type === 'number'
                                        ? Number(e.target.value)
                                        : e.target.value,
                                  },
                                }))
                              }
                              className="desk-field h-8 text-[11.5px]"
                            />
                          )}
                        </div>
                      ))}
                      <div className="flex items-center gap-2 justify-end">
                        <button
                          type="button"
                          onClick={() => void handleQuestionRespond(q.questionId, 'decline')}
                          className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                        >
                          拒绝
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleQuestionRespond(q.questionId, 'accept')}
                          className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                        >
                          提交
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Paseo 风格的统一输入框 */}
          <div className="px-4 pb-3 pt-2 shrink-0">
            <div className="w-full max-w-[880px] mx-auto">
              {queuedMessages.length > 0 && (
                <div
                  className="mb-2 rounded-xl border px-3 py-2 flex flex-col gap-1.5"
                  style={{
                    background: 'var(--desk-bg-control)',
                    borderColor: 'var(--desk-separator)',
                  }}
                  aria-label="待发送队列"
                >
                  <div
                    className="flex items-center justify-between text-[11px] font-medium"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    <span>待发送队列 ({queuedMessages.length})</span>
                  </div>
                  <div className="flex flex-col gap-1">
                    {queuedMessages.map((item) => (
                      <div
                        key={item.runId}
                        className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[11.5px]"
                        style={{ background: 'var(--desk-bg-hover)' }}
                      >
                        <span className="min-w-0 flex-1 truncate" title={item.prompt}>
                          {item.prompt}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => void handleSendQueuedNow(item)}
                            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable inline-flex items-center gap-1"
                            title="打断当前回复并立即发送"
                            aria-label="立即发送"
                          >
                            <Send size={10} />
                            <span>立即发送</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleEditQueuedMessage(item)}
                            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                            title="移回输入框编辑"
                            aria-label="编辑"
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleCancelQueuedMessage(item)}
                            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
                            style={{ color: 'var(--desk-danger)' }}
                            title="从队列取消"
                            aria-label="取消"
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {Boolean(activeSession?.archived) && activeSession && (
                <div
                  className="mb-2 rounded-xl border px-3 py-2 flex items-center justify-between gap-2 text-[12px]"
                  style={{
                    background: 'var(--desk-bg-control)',
                    borderColor: 'var(--desk-separator)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Archive
                      size={13}
                      style={{ color: 'var(--desk-text-secondary)' }}
                      className="shrink-0"
                    />
                    <span className="truncate">已归档会话（只读预览）</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleRestoreSession(activeSession)}
                    className="desk-btn desk-btn-sm desk-btn-primary desk-pressable inline-flex items-center gap-1 shrink-0"
                  >
                    <ArchiveRestore size={12} />
                    <span>恢复此会话</span>
                  </button>
                </div>
              )}
              {inlineNotice && (
                <div
                  className="mb-1.5 px-3 py-1.5 rounded-lg text-[11.5px]"
                  style={{
                    background: 'var(--desk-accent-soft)',
                    color: 'var(--desk-text-primary)',
                    border: '1px solid var(--desk-separator)',
                  }}
                >
                  {inlineNotice}
                </div>
              )}
              <div
                className="relative rounded-xl border transition-colors"
                style={{
                  background: 'var(--desk-bg-control)',
                  borderColor: modelPickerOpen || reasoningPopoverOpen || policyPopoverOpen || slashMenuOpen
                    ? 'var(--desk-border-active)'
                    : 'var(--desk-separator)',
                }}
              >
              {slashMenuOpen && (
                <div
                  role="listbox"
                  aria-label="斜杠命令补全"
                  className="absolute bottom-full left-0 right-0 mb-2 max-h-60 overflow-y-auto rounded-xl p-1.5 flex flex-col gap-0.5 desk-surface-solid"
                  style={{
                    zIndex: 65,
                    boxShadow: '0 16px 40px rgba(0, 0, 0, 0.34)',
                  }}
                >
                  {filteredSlashCommands.map((cmd, idx) => {
                    const active = idx === slashActiveIdx
                    return (
                      <button
                        key={`${cmd.source}-${cmd.name}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseEnter={() => setSlashActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault()
                          handleApplySlashCommand(cmd)
                        }}
                        className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-3 text-left cursor-pointer"
                        style={{
                          background: active ? 'var(--desk-accent-soft)' : 'transparent',
                        }}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono text-[12px] font-semibold shrink-0">
                            /{cmd.name}
                          </span>
                          {cmd.argumentHint && (
                            <span
                              className="font-mono text-[10.5px] opacity-65 shrink-0"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              {cmd.argumentHint}
                            </span>
                          )}
                          <span
                            className="text-[11px] truncate"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            {cmd.description}
                          </span>
                        </div>
                        <span className="desk-chip shrink-0 text-[9.5px]">
                          {cmd.source === 'client' ? '内置' : cmd.kind === 'skill' ? '技能' : 'ACP'}
                        </span>
                      </button>
                    )
                  })}
                </div>
              )}

              <textarea
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value)
                  setCursorPos(e.target.selectionStart ?? e.target.value.length)
                  setSlashDismissed(false)
                }}
                onClick={(e) => {
                  setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                }}
                onKeyUp={(e) => {
                  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Home' || e.key === 'End') {
                    setCursorPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)
                  }
                }}
                onFocus={(e) => {
                  const card = e.currentTarget.parentElement
                  if (card) card.style.borderColor = 'var(--desk-border-active)'
                }}
                onBlur={(e) => {
                  const card = e.currentTarget.parentElement
                  if (card && !modelPickerOpen && !reasoningPopoverOpen && !policyPopoverOpen && !slashMenuOpen) {
                    card.style.borderColor = 'var(--desk-separator)'
                  }
                }}
                onKeyDown={(e) => {
                  if (slashMenuOpen) {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      setSlashActiveIdx((i) => (i + 1) % filteredSlashCommands.length)
                      return
                    }
                    if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      setSlashActiveIdx((i) => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length)
                      return
                    }
                    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
                      e.preventDefault()
                      const picked = filteredSlashCommands[slashActiveIdx]
                      if (picked) handleApplySlashCommand(picked)
                      return
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      setSlashDismissed(true)
                      return
                    }
                    if (e.key === 'Enter' && !e.shiftKey) {
                      const direct = resolveDirectClientSlashCommand(input)
                      const picked = filteredSlashCommands[slashActiveIdx]
                      if (!direct && picked) {
                        e.preventDefault()
                        handleApplySlashCommand(picked)
                        return
                      }
                    }
                  }
                  if (!slashMenuOpen && e.key === 'ArrowUp' && input === '') {
                    const lastUser = [...(activeSessionRef.current?.messages ?? [])]
                      .reverse()
                      .find((m) => m.role === 'user' && m.content.trim())
                    if (lastUser) {
                      e.preventDefault()
                      setInput(lastUser.content)
                      setCursorPos(lastUser.content.length)
                      return
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (input.trim()) void sendPrompt(input)
                  }
                }}
                rows={1}
                disabled={Boolean(activeSession?.archived)}
                placeholder={
                  activeSession?.archived
                    ? '已归档会话（只读预览），恢复后可继续对话...'
                    : '输入指令，或键入 / 查看可用命令...'
                }
                className="w-full bg-transparent border-0 outline-none resize-none leading-relaxed px-3.5 pt-3 pb-1 disabled:opacity-55 disabled:cursor-not-allowed"
                style={{
                  fontSize: 'var(--desk-fs-base)',
                  color: 'var(--desk-text-primary)',
                  height: '44px',
                  minHeight: '44px',
                  maxHeight: '160px',
                  overflowY: 'hidden',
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

                <div className="flex items-center gap-1.5 shrink-0">
                  <ContextWindowMeter
                    usage={sessionUsage}
                    onOpenUsageSettings={() => openAgentSettings('usage')}
                  />
                  {isBusy ? (
                  <>
                    {input.trim().length > 0 && (
                      <button
                        type="button"
                        onClick={() => void sendPrompt(input, { queueMode: 'queue' })}
                        className="w-8 h-8 rounded-full flex items-center justify-center shrink-0 cursor-pointer desk-pressable"
                        style={{
                          background: 'var(--desk-accent)',
                          color: 'var(--desk-text-on-accent)',
                        }}
                        title="加入待发送队列 (Enter)"
                        aria-label="加入队列"
                      >
                        <ListPlus size={14} />
                      </button>
                    )}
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
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => void sendPrompt(input)}
                    disabled={!input.trim() || Boolean(activeSession?.archived)}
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
            </div>
            <div
              className="flex items-center justify-between px-1 pt-1.5 text-[10.5px]"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <span>Enter 发送 · Shift+Enter 换行 · Ctrl+Tab 切换会话 · Esc 收起（后台运行不中断）</span>
              <span>
                {composerTarget.providerKind === 'acp' ? 'ACP 外部智能体' : '内置桌面智体'}
              </span>
            </div>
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
              <div className="flex items-center gap-1.5 min-w-0">
                <span>透明长期记忆</span>
                <span
                  className={`desk-chip text-[10px] tabular-nums ${
                    memories.length >= MAX_MEMORY_LINES ? 'desk-chip-warning' : ''
                  }`}
                >
                  {memories.length} / {MAX_MEMORY_LINES} 行
                </span>
              </div>
              <button
                onClick={() => setRightTab('none')}
                className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost"
                aria-label="收起侧栏"
              >
                <X size={12} />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-3 flex flex-col gap-2.5 text-[11.5px]">
              {memories.length > MAX_MEMORY_LINES && (
                <div
                  className="text-[11px] px-2.5 py-1.5 rounded-lg"
                  style={{
                    background: 'var(--desk-warning-soft)',
                    color: 'var(--desk-warning)',
                    border: '1px solid var(--desk-warning)',
                  }}
                >
                  当前 {memories.length}/{MAX_MEMORY_LINES} 行（超出上限，下次整理时将自动收敛至{' '}
                  {MAX_MEMORY_LINES} 行）
                </div>
              )}
              {memories.length === MAX_MEMORY_LINES && (
                <div
                  className="text-[11px] px-2.5 py-1.5 rounded-lg"
                  style={{
                    background: 'var(--desk-bg-control)',
                    color: 'var(--desk-text-secondary)',
                    border: '1px solid var(--desk-separator)',
                  }}
                >
                  已达 {MAX_MEMORY_LINES} 行上限，请先编辑合并或删除旧条目
                </div>
              )}
              <div className="desk-card p-2.5 flex flex-col gap-1.5">
                <input
                  value={newMemoryText}
                  onChange={(e) => setNewMemoryText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && newMemoryText.trim() && memories.length < MAX_MEMORY_LINES) {
                      e.preventDefault()
                      void handleAddMemory()
                    }
                  }}
                  placeholder="新增单行记忆（如：副屏默认放浏览器）"
                  className="desk-field h-7 text-[11.5px]"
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
                    disabled={!newMemoryText.trim() || memories.length >= MAX_MEMORY_LINES}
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
                      (() => {
                        const saveEditingMemory = () => {
                          const normalized = normalizeMemoryLine(editingMemoryText)
                          if (!normalized) return
                          void rpc
                            .invoke('agent.updateMemory', m.id, { text: normalized })
                            .then(async () => {
                              setEditingMemoryId(null)
                              const next = await rpc.invoke<AgentMemoryEntry[]>('agent.listMemories').catch(() => [])
                              if (Array.isArray(next)) setMemories(next)
                            })
                            .catch((err) => {
                              showNotice(err instanceof Error ? err.message : String(err))
                            })
                        }
                        return (
                          <>
                            <input
                              autoFocus
                              value={editingMemoryText}
                              onChange={(e) => setEditingMemoryText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault()
                                  saveEditingMemory()
                                } else if (e.key === 'Escape') {
                                  e.preventDefault()
                                  e.stopPropagation()
                                  setEditingMemoryId(null)
                                }
                              }}
                              className="desk-field h-7 text-[11.5px]"
                            />
                            <div className="flex justify-end gap-1">
                              <button
                                onClick={() => setEditingMemoryId(null)}
                                className="desk-btn desk-btn-sm"
                              >
                                取消
                              </button>
                              <button
                                onClick={saveEditingMemory}
                                className="desk-btn desk-btn-sm desk-btn-primary"
                              >
                                <Check size={11} /> 保存
                              </button>
                            </div>
                          </>
                        )
                      })()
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
      {switcherState.open && switcherSessions.length > 0 && (
        <SessionSwitcherModal
          sessions={switcherSessions}
          selectedIndex={clampedSwitcherIndex}
          activeSessionId={activeSessionId}
          workspacesById={workspacesById}
          runningSessionIds={runningSessionIds}
          pendingApprovalSessionIds={pendingApprovalSessionIds}
          onHover={(idx) => {
            const target = switcherSessions[idx]
            if (!target) return
            const rawIdx = switcherStateRef.current.sessionIds.indexOf(target.id)
            if (rawIdx >= 0) {
              updateSwitcherState(moveSessionSwitcherIndex(switcherStateRef.current, rawIdx))
            }
          }}
          onSelect={(sessionId) => commitSessionSwitch(sessionId)}
          onCancel={cancelSessionSwitcher}
        />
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
        className={`relative w-full max-w-[1060px] h-[min(calc(var(--desk-overlay-vh,100vh)_*_0.82),760px)] flex flex-col overflow-hidden desk-material-strong ${motionClass(exiting, 'pop')}`}
      >
        {panelBody}
      </div>
    </div>
  )
}
