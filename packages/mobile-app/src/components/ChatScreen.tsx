import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArchiveRestore,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ImagePlus,
  Loader2,
  PanelRight,
  Plus,
  RotateCcw,
  Send,
  Shield,
  ShieldOff,
  Square,
  Trash2,
  X,
} from 'lucide-react'
import {
  detectSlashCommandQuery,
} from '@superagent/agent-core/composer-commands'
import {
  applyFileMentionSelection,
  findActiveFileMention,
} from '@superagent/agent-core/composer-file-mentions'
import { buildConversationTurns } from '@superagent/agent-core/conversation-model'
import type { RemoteDirectorySnapshot } from '@superagent/remote-protocol'
import type { TimelineSessionState } from '@superagent/remote-client'
import {
  type AgentApprovalDecision,
  type AgentFileSuggestionEntry,
  type AgentFileSuggestionsResponse,
  type AgentImageAttachmentData,
  type AgentImageAttachmentInput,
  type AgentPaneEvent,
  type AgentQuestionResponse,
  type AgentSlashCommand,
  type ChatFileLinkTarget,
  type LlmProviderConfig,
  type ProviderModelsResponse,
  type ReplaceAgentTabResult,
  type RouterExecuteCommandResult,
  type SessionPaneClosedSummary,
  type SessionPaneListResult,
  type SessionPaneOpenResult,
  type SessionPaneRestoreResult,
  type SessionPaneSummary,
} from '@superagent/shared'
import {
  decorateModeOptions,
  filterMobileSlashCommands,
  resolveMobileSessionComposerState,
  resolveMobileSlashAction,
  resolveSessionSiblingTabs,
  shouldShowMultiAgentTabBar,
} from '../lib/chat-view-model'
import { compressImageFile } from '../lib/image-compress'
import { formatTabShortLabel } from '../lib/workspace-view-model'
import { ApprovalCard, QuestionTabsGroup } from './ApprovalQuestionCards'
import { MobileErrorBoundary } from './ErrorBoundary'
import { MobileMarkdown } from './MobileMarkdown'
import { MobilePaneDrawer } from './MobilePaneDrawer'
import { ToolCallCard } from './ToolCallCard'

export interface ChatScreenProps {
  sessionId: string
  snapshot: RemoteDirectorySnapshot | null
  timeline: TimelineSessionState | null
  invoke: <T = unknown>(method: string, params?: unknown) => Promise<T>
  onBack: () => void
  onSelectSession: (sessionId: string) => void
  onSubscribeTimeline: (sessionId: string) => Promise<TimelineSessionState>
  onUnsubscribeTimeline: (sessionId: string) => Promise<void>
  onFetchOlder: (sessionId: string, beforeMessageId: string) => Promise<void>
  onSendMessage: (params: {
    sessionId: string
    prompt: string
    model?: string
    reasoningEffort?: string
    modeId?: string
    attachments?: AgentImageAttachmentInput[]
  }) => Promise<unknown>
  onCancelRun: (runId: string) => Promise<boolean>
  onSendQueuedNow?: (sessionId: string, runId: string) => Promise<boolean>
  onEditQueuedMessage?: (sessionId: string, runId: string) => Promise<{ prompt?: string } | null>
  onCancelQueuedMessage?: (sessionId: string, runId: string) => Promise<boolean>
  onRefreshDirectory?: () => Promise<unknown>
  onRefreshTimeline?: (sessionId: string) => Promise<unknown>
  onRespondApproval: (approvalId: string, decision: AgentApprovalDecision) => Promise<void>
  onRespondQuestion: (questionId: string, response: AgentQuestionResponse) => Promise<void>
  onMarkRead: (sessionId: string) => Promise<void>
  paneDrawerOpen?: boolean
  onPaneDrawerOpenChange?: (open: boolean) => void
  paneImagePreviewOpen?: boolean
  onPaneImagePreviewOpenChange?: (open: boolean) => void
  onSubscribePaneEvent?: (listener: (ev: AgentPaneEvent, seq: number) => void) => () => void
}

type ConversationTurnEntry = ReturnType<typeof buildConversationTurns>[number]

interface ChatTurnItemProps {
  entry: ConversationTurnEntry
  lazyImages: Record<string, AgentImageAttachmentData>
  expandedThoughts: ReadonlySet<string>
  onToggleThought: (id: string) => void
  onLoadAttachment: (attachmentId: string) => void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}

function toSafeRenderText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

const ChatTurnItem: React.FC<ChatTurnItemProps> = React.memo(
  ({ entry, lazyImages, expandedThoughts, onToggleThought, onLoadAttachment, onOpenFile, onOpenDiffInPane }) => {
    if (entry.entryKind === 'summary') {
      return (
        <div
          className="m-card p-2.5 text-[length:var(--desk-fs-xs)]"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          {toSafeRenderText(entry.message?.content)}
        </div>
      )
    }
    if (entry.entryKind === 'error') {
      return (
        <div
          className="m-card p-2.5 text-[length:var(--desk-fs-sm)]"
          style={{ color: 'var(--desk-danger)', borderColor: 'var(--desk-danger)' }}
        >
          {toSafeRenderText(entry.message?.content)}
        </div>
      )
    }

    const attachments = Array.isArray(entry.userMessage?.attachments)
      ? entry.userMessage.attachments
      : []
    const workBlocks = Array.isArray(entry.workBlocks) ? entry.workBlocks : []
    const finalReplyBlocks = Array.isArray(entry.finalReplyBlocks) ? entry.finalReplyBlocks : []
    const trailingBlocks = Array.isArray(entry.trailingBlocks) ? entry.trailingBlocks : []

    const renderBlock = (b: (typeof workBlocks)[number], bi: number) => {
      if (!b || typeof b !== 'object') return null
      if (b.kind === 'thought') {
        const open = expandedThoughts.has(b.id)
        return (
          <div key={b.id || bi} className="m-card px-2.5 py-1.5 text-[length:var(--desk-fs-xs)]">
            <button
              type="button"
              onClick={() => onToggleThought(b.id)}
              className="flex items-center gap-1 w-full text-left font-medium"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              <span>思考过程</span>
            </button>
            {open && (
              <div
                className="mt-1 whitespace-pre-wrap"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {toSafeRenderText(b.text)}
              </div>
            )}
          </div>
        )
      }
      if (b.kind === 'tool-call') {
        if (!b.toolCall) return null
        return (
          <ToolCallCard
            key={b.toolCall.id || bi}
            toolCall={b.toolCall}
            onOpenFile={onOpenFile}
            onOpenDiffInPane={onOpenDiffInPane}
          />
        )
      }
      if (b.kind === 'text') {
        return (
          <div key={b.id || bi} className="m-card px-3 py-2.5">
            <MobileMarkdown content={toSafeRenderText(b.text)} onOpenFile={onOpenFile} />
          </div>
        )
      }
      return null
    }

    return (
      <div className="flex flex-col gap-2">
        {entry.userMessage && (
          <div className="self-end max-w-[88%] flex flex-col items-end gap-1">
            {entry.userMessage.provenance && entry.userMessage.provenance.senderKind !== 'user' && (
              <span className="m-chip m-chip-warning text-[length:var(--desk-fs-xs)]">
                来源：{toSafeRenderText(entry.userMessage.provenance.senderKind)}
              </span>
            )}
            <div className="m-card m-bubble-user px-3 py-2 text-[length:var(--desk-fs-base)] whitespace-pre-wrap break-words">
              {toSafeRenderText(entry.userMessage.content)}
            </div>
            {attachments.map((att) => {
              const loaded = lazyImages[att.id]
              return loaded ? (
                <img
                  key={att.id}
                  src={loaded.dataUrl}
                  alt={att.name}
                  className="max-w-[220px] rounded-xl"
                />
              ) : (
                <button
                  key={att.id}
                  type="button"
                  onClick={() => onLoadAttachment(att.id)}
                  className="m-btn text-[length:var(--desk-fs-xs)] py-1 px-2"
                >
                  加载图片：{att.name}
                </button>
              )
            })}
          </div>
        )}

        {workBlocks.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {workBlocks.map(renderBlock)}
          </div>
        )}

        {finalReplyBlocks.length > 0 && (
          <div className="m-card px-3 py-2.5">
            {finalReplyBlocks.map((b, bi) => (
              <MobileMarkdown key={b.id || bi} content={toSafeRenderText(b.text)} onOpenFile={onOpenFile} />
            ))}
          </div>
        )}

        {trailingBlocks.length > 0 && (
          <div className="flex flex-col gap-1.5">
            {trailingBlocks.map(renderBlock)}
          </div>
        )}
      </div>
    )
  }
)
ChatTurnItem.displayName = 'ChatTurnItem'

export function resolveMobilePaneBadgeCount(input: {
  localPaneList: readonly SessionPaneSummary[] | null
  timelinePanes: readonly SessionPaneSummary[] | undefined
  metaOpenPaneCount: number | undefined
}): number {
  if (input.localPaneList !== null) return input.localPaneList.length
  if (input.timelinePanes !== undefined) return input.timelinePanes.length
  return input.metaOpenPaneCount ?? 0
}

export function shouldApplySessionPaneResponse(
  currentSessionId: string,
  requestedSessionId: string,
  responseSessionId?: string
): boolean {
  return (
    currentSessionId === requestedSessionId &&
    (responseSessionId === undefined || responseSessionId === requestedSessionId)
  )
}

export const ChatScreen: React.FC<ChatScreenProps> = ({
  sessionId,
  snapshot,
  timeline,
  invoke,
  onBack,
  onSelectSession,
  onSubscribeTimeline,
  onUnsubscribeTimeline,
  onFetchOlder,
  onSendMessage,
  onCancelRun,
  onSendQueuedNow,
  onEditQueuedMessage,
  onCancelQueuedMessage,
  onRefreshDirectory,
  onRefreshTimeline,
  onRespondApproval,
  onRespondQuestion,
  onMarkRead,
  paneDrawerOpen: controlledDrawerOpen,
  onPaneDrawerOpenChange,
  paneImagePreviewOpen,
  onPaneImagePreviewOpenChange,
  onSubscribePaneEvent,
}) => {
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [pendingImages, setPendingImages] = useState<AgentImageAttachmentInput[]>([])
  const [lazyImages, setLazyImages] = useState<Record<string, AgentImageAttachmentData>>({})
  const [expandedThoughts, setExpandedThoughts] = useState<Set<string>>(() => new Set())
  const [providerCommands, setProviderCommands] = useState<AgentSlashCommand[]>([])
  const [fileSuggestions, setFileSuggestions] = useState<AgentFileSuggestionEntry[]>([])
  const [providers, setProviders] = useState<LlmProviderConfig[]>([])
  const [discovery, setDiscovery] = useState<ProviderModelsResponse | null>(null)
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [selectedMode, setSelectedMode] = useState<string>('')
  const [selectedEffort, setSelectedEffort] = useState<string>('')
  const [showArchivedTabs, setShowArchivedTabs] = useState(false)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [keyboardInset, setKeyboardInset] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [localPaneDrawerOpen, setLocalPaneDrawerOpen] = useState(false)
  const [activePaneId, setActivePaneId] = useState<string | null>(null)
  const [unreadPaneIds, setUnreadPaneIds] = useState<Record<string, boolean>>({})
  const [localPaneList, setLocalPaneList] = useState<SessionPaneSummary[] | null>(null)
  const [localClosedPanes, setLocalClosedPanes] = useState<SessionPaneClosedSummary[] | null>(null)
  const sessionIdRef = useRef(sessionId)
  sessionIdRef.current = sessionId

  const paneDrawerOpen = controlledDrawerOpen ?? localPaneDrawerOpen
  const setPaneDrawerOpen = useCallback(
    (open: boolean) => {
      if (controlledDrawerOpen === undefined) setLocalPaneDrawerOpen(open)
      onPaneDrawerOpenChange?.(open)
    },
    [controlledDrawerOpen, onPaneDrawerOpenChange]
  )

  const refreshMobilePanes = useCallback(
    async (targetSid: string = sessionId) => {
      try {
        const res = await invoke<SessionPaneListResult>('agent.listSessionPanes', { sessionId: targetSid })
        if (!shouldApplySessionPaneResponse(sessionIdRef.current, targetSid, res?.sessionId)) return
        if (res && Array.isArray(res.panes)) {
          setLocalPaneList(res.panes)
          setLocalClosedPanes(res.recentlyClosed ?? [])
        }
      } catch {
        // ignore on older hosts
      }
    },
    [invoke, sessionId]
  )

  useEffect(() => {
    setLocalPaneList(null)
    setLocalClosedPanes(null)
    setActivePaneId(null)
    setUnreadPaneIds({})
    void refreshMobilePanes(sessionId)
  }, [sessionId, refreshMobilePanes])

  useEffect(() => {
    if (!onSubscribePaneEvent) return
    return onSubscribePaneEvent((ev) => {
      if (!ev || ev.sessionId !== sessionId) return
      if (ev.type === 'pane-opened' || ev.type === 'pane-updated') {
        const effectiveActiveId = activePaneId ?? (localPaneList ?? timeline?.panes)?.[0]?.id ?? null
        if (!paneDrawerOpen || effectiveActiveId !== ev.pane.id) {
          setUnreadPaneIds((prev) => ({ ...prev, [ev.pane.id]: true }))
        }
        if (ev.type === 'pane-opened') {
          setLocalClosedPanes((prev) => (prev ? prev.filter((r) => r.id !== ev.pane.id) : prev))
        }
        setLocalPaneList((prev) => {
          const list = prev ?? timeline?.panes ?? []
          const idx = list.findIndex((p) => p.id === ev.pane.id)
          if (idx < 0) return [...list, ev.pane]
          const next = [...list]
          next[idx] = ev.pane
          return next
        })
      } else if (ev.type === 'pane-closed') {
        const closed = new Set(ev.paneIds)
        setLocalPaneList((prev) => (prev ?? timeline?.panes ?? []).filter((p) => !closed.has(p.id)))
        void refreshMobilePanes(sessionId)
      } else if (ev.type === 'pane-reordered') {
        setLocalPaneList((prev) => {
          const byId = new Map((prev ?? timeline?.panes ?? []).map((p) => [p.id, p]))
          return ev.orderedPaneIds.map((id, idx) => {
            const p = byId.get(id)
            return p ? { ...p, order: idx } : null
          }).filter((p): p is SessionPaneSummary => p !== null)
        })
      }
    })
  }, [onSubscribePaneEvent, sessionId, paneDrawerOpen, activePaneId, localPaneList, timeline?.panes, refreshMobilePanes])

  const effectivePanes: SessionPaneSummary[] = localPaneList ?? timeline?.panes ?? []
  const effectiveClosedPanes: SessionPaneClosedSummary[] =
    localClosedPanes ?? timeline?.recentlyClosedPanes ?? []
  const displayPaneBadgeCount = resolveMobilePaneBadgeCount({
    localPaneList,
    timelinePanes: timeline?.panes,
    metaOpenPaneCount: timeline?.sessionMeta?.openPaneCount,
  })
  const hasUnreadPane = effectivePanes.some((p) => Boolean(unreadPaneIds[p.id]))

  const handleOpenPaneDrawer = () => {
    const targetId = activePaneId ?? effectivePanes[0]?.id ?? null
    setActivePaneId(targetId)
    if (targetId) setUnreadPaneIds((prev) => ({ ...prev, [targetId]: false }))
    setPaneDrawerOpen(true)
    void refreshMobilePanes(sessionId)
  }

  const handleSelectDrawerPane = (pid: string) => {
    setActivePaneId(pid)
    setUnreadPaneIds((prev) => ({ ...prev, [pid]: false }))
  }

  const handleCloseDrawerPane = (pid: string) => {
    const targetSid = sessionId
    void invoke('agent.closeSessionPane', { sessionId: targetSid, paneId: pid })
      .then(() => {
        if (sessionIdRef.current === targetSid) {
          void refreshMobilePanes(targetSid)
        }
      })
      .catch(() => undefined)
  }

  const handleRestoreDrawerPane = (pid?: string) => {
    const targetSid = sessionId
    void invoke<SessionPaneRestoreResult>('agent.restoreSessionPane', {
      sessionId: targetSid,
      ...(pid ? { paneId: pid } : {}),
    })
      .then(async (res) => {
        if (sessionIdRef.current !== targetSid) return
        await refreshMobilePanes(targetSid)
        if (sessionIdRef.current !== targetSid) return
        if (
          res?.ok &&
          shouldApplySessionPaneResponse(sessionIdRef.current, targetSid, res.pane.sessionId)
        ) {
          setActivePaneId(res.pane.id)
          setUnreadPaneIds((prev) => ({ ...prev, [res.pane.id]: false }))
          setPaneDrawerOpen(true)
        }
      })
      .catch(() => undefined)
  }

  const handleOpenFileInPane = useCallback(
    (target: ChatFileLinkTarget) => {
      const targetSid = sessionId
      void invoke<SessionPaneOpenResult>('agent.openSessionFilePane', {
        sessionId: targetSid,
        filePath: target.filePath,
        ...(target.baseFilePath ? { baseFilePath: target.baseFilePath } : {}),
        ...(target.startLine ? { startLine: target.startLine } : {}),
        ...(target.endLine ? { endLine: target.endLine } : {}),
      })
        .then(async (res) => {
          if (sessionIdRef.current !== targetSid) return
          if (!res?.ok) {
            setError(res?.error || '无法在分栏中打开该文件')
            return
          }
          await refreshMobilePanes(targetSid)
          if (sessionIdRef.current !== targetSid) return
          if (shouldApplySessionPaneResponse(sessionIdRef.current, targetSid, res.pane.sessionId)) {
            setActivePaneId(res.pane.id)
            setUnreadPaneIds((prev) => ({ ...prev, [res.pane.id]: false }))
            setPaneDrawerOpen(true)
          }
        })
        .catch((err) => {
          if (sessionIdRef.current === targetSid) {
            setError(err instanceof Error ? err.message : String(err))
          }
        })
    },
    [invoke, sessionId, refreshMobilePanes, setPaneDrawerOpen]
  )

  const handleOpenDiffInPane = useCallback(
    (info: {
      title: string
      filePath?: string
      unifiedDiff?: string
      before?: string
      after?: string
    }) => {
      const targetSid = sessionId
      const slug = (info.filePath || info.title || 'diff')
        .replace(/[^a-zA-Z0-9._-]+/g, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/^[-.]+|[-.]+$/g, '')
        .slice(0, 44)
      void invoke<SessionPaneOpenResult>('agent.openSessionPane', {
        sessionId: targetSid,
        input: {
          paneId: `diff-${slug || 'patch'}`,
          title: (info.title || 'Diff').slice(0, 64),
          kind: 'diff',
          diffSource: info.unifiedDiff ? 'inline' : 'before-after',
          ...(info.filePath ? { filePath: info.filePath } : {}),
          ...(info.unifiedDiff ? { unifiedDiff: info.unifiedDiff } : {}),
          ...(info.before !== undefined ? { before: info.before } : {}),
          ...(info.after !== undefined ? { after: info.after } : {}),
          focus: true,
        },
      })
        .then(async (res) => {
          if (sessionIdRef.current !== targetSid) return
          if (!res?.ok) {
            setError(res?.error || '无法打开 Diff 分栏')
            return
          }
          await refreshMobilePanes(targetSid)
          if (sessionIdRef.current !== targetSid) return
          if (shouldApplySessionPaneResponse(sessionIdRef.current, targetSid, res.pane.sessionId)) {
            setActivePaneId(res.pane.id)
            setUnreadPaneIds((prev) => ({ ...prev, [res.pane.id]: false }))
            setPaneDrawerOpen(true)
          }
        })
        .catch((err) => {
          if (sessionIdRef.current === targetSid) {
            setError(err instanceof Error ? err.message : String(err))
          }
        })
    },
    [invoke, sessionId, refreshMobilePanes, setPaneDrawerOpen]
  )

  const handleOpenGitDiffInPane = useCallback(
    (scope: 'working-tree' | 'staged') => {
      const targetSid = sessionId
      void invoke<SessionPaneOpenResult>('agent.openSessionPane', {
        sessionId: targetSid,
        input: {
          paneId: scope === 'staged' ? 'git-staged' : 'git-working-tree',
          title: scope === 'staged' ? 'Git 暂存' : 'Git 变更',
          kind: 'diff',
          diffSource: 'git',
          gitScope: scope,
          focus: true,
        },
      })
        .then(async (res) => {
          if (sessionIdRef.current !== targetSid) return
          if (!res?.ok) {
            setError(res?.error || '无法读取 Git 变更')
            return
          }
          await refreshMobilePanes(targetSid)
          if (sessionIdRef.current !== targetSid) return
          if (shouldApplySessionPaneResponse(sessionIdRef.current, targetSid, res.pane.sessionId)) {
            setActivePaneId(res.pane.id)
            setUnreadPaneIds((prev) => ({ ...prev, [res.pane.id]: false }))
            setPaneDrawerOpen(true)
          }
        })
        .catch((err) => {
          if (sessionIdRef.current === targetSid) {
            setError(err instanceof Error ? err.message : String(err))
          }
        })
    },
    [invoke, sessionId, refreshMobilePanes, setPaneDrawerOpen]
  )

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const pinnedToBottomRef = useRef(true)
  const prevScrollTopRef = useRef(0)
  const initialScrolledSessionRef = useRef<string | null>(null)
  const loadingOlderRef = useRef(false)
  const scrollRafRef = useRef<number | null>(null)
  const draftsBySessionRef = useRef<Map<string, string>>(new Map())
  const userEditedComposerRef = useRef({ model: false, mode: false, effort: false })
  const lastSlashKeyRef = useRef('')
  const lastModelKeyRef = useRef('')
  const metaRef = useRef(timeline?.sessionMeta ?? null)
  metaRef.current = timeline?.sessionMeta ?? null
  const callbacksRef = useRef({
    onSubscribeTimeline,
    onUnsubscribeTimeline,
    onMarkRead,
    onFetchOlder,
  })
  callbacksRef.current = {
    onSubscribeTimeline,
    onUnsubscribeTimeline,
    onMarkRead,
    onFetchOlder,
  }

  const updateInput = useCallback(
    (value: string) => {
      draftsBySessionRef.current.set(sessionId, value)
      setInput(value)
    },
    [sessionId]
  )

  const handleToggleThought = useCallback((id: string) => {
    setExpandedThoughts((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  // Reset composer state & restore per-session draft immediately when switching tabs/sessions.
  useEffect(() => {
    const initial = resolveMobileSessionComposerState(
      metaRef.current?.id === sessionId ? metaRef.current : null
    )
    userEditedComposerRef.current = { model: false, mode: false, effort: false }
    initialScrolledSessionRef.current = null
    pinnedToBottomRef.current = true
    prevScrollTopRef.current = 0
    loadingOlderRef.current = false
    setLoadingOlder(false)
    lastModelKeyRef.current = ''
    setSelectedModel(initial.model)
    setSelectedMode(initial.mode)
    setSelectedEffort(initial.effort)
    setDiscovery(null)
    setPendingImages([])
    setFileSuggestions([])
    setError(null)
    setNotice(null)
    setInput(draftsBySessionRef.current.get(sessionId) ?? '')
  }, [sessionId])

  useEffect(() => {
    void callbacksRef.current.onSubscribeTimeline(sessionId).catch((err) => {
      setError(err instanceof Error ? err.message : String(err))
    })
    void callbacksRef.current.onMarkRead(sessionId).catch(() => undefined)
    return () => {
      void callbacksRef.current.onUnsubscribeTimeline(sessionId).catch(() => undefined)
    }
  }, [sessionId])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  // Track mobile soft keyboard height via visualViewport (ignore tiny browser chrome jitter)
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const update = () => {
      const diff = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
      setKeyboardInset(diff > 40 ? diff : 0)
    }
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])

  // Keep latest message visible when native Android IME opens
  useEffect(() => {
    let wasOpen = document.documentElement?.dataset.imeOpen === 'true'
    const onInsets = (ev: Event) => {
      const detail = (ev as CustomEvent<{ imeOpen?: boolean }>).detail
      const isOpen = Boolean(detail?.imeOpen)
      if (isOpen && !wasOpen) {
        window.requestAnimationFrame(() => {
          bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
        })
      }
      wasOpen = isOpen
    }
    window.addEventListener('superagent:insets', onInsets)
    return () => window.removeEventListener('superagent:insets', onInsets)
  }, [])

  const meta = timeline?.sessionMeta ?? null
  const owningRouterEntry = useMemo(
    () =>
      meta?.sessionKind === 'router' && meta.routerId
        ? snapshot?.routers.find((r) => r.summary.id === meta.routerId) ?? null
        : null,
    [meta?.sessionKind, meta?.routerId, snapshot?.routers]
  )
  const isArchivedSubrouter = Boolean(owningRouterEntry?.summary.archived)
  const isComposerReadOnly = Boolean(isArchivedSubrouter || meta?.archived || meta?.tabArchived)
  const [restoringSubrouter, setRestoringSubrouter] = useState(false)
  const isRunActive = Boolean(timeline?.activeRun && !timeline.activeRun.finishing)
  const snapshotQuestionSessionIds = useMemo(
    () => new Set((snapshot?.pendingQuestions ?? []).map((q) => q.sessionId)),
    [snapshot?.pendingQuestions]
  )
  const pendingApprovals = Array.isArray(timeline?.pendingApprovals) ? timeline.pendingApprovals : []
  const pendingQuestions = Array.isArray(timeline?.pendingQuestions) ? timeline.pendingQuestions : []
  const queue = Array.isArray(timeline?.queue) ? timeline.queue : []
  const currentTabHasPendingQuestion = pendingQuestions.length > 0
  const currentTabHasPendingApproval = pendingApprovals.length > 0
  const showTabBar = shouldShowMultiAgentTabBar(meta)
  const siblingTabs = useMemo(
    () => resolveSessionSiblingTabs(snapshot, sessionId),
    [snapshot, sessionId]
  )
  const workspaceName = useMemo(() => {
    if (!meta?.workspaceId || !snapshot) return undefined
    return snapshot.workspaces.find((w) => w.id === meta.workspaceId)?.name
  }, [meta?.workspaceId, snapshot])

  // Sync target session metadata once it arrives unless the user already edited this tab's selector.
  useEffect(() => {
    if (!meta || meta.id !== sessionId) return
    const next = resolveMobileSessionComposerState(meta)
    if (!userEditedComposerRef.current.model) setSelectedModel(next.model)
    if (!userEditedComposerRef.current.mode) setSelectedMode(next.mode)
    if (!userEditedComposerRef.current.effort) setSelectedEffort(next.effort)
  }, [sessionId, meta?.id, meta?.modelId, meta?.modeId, meta?.reasoningEffort])

  useEffect(() => {
    let cancelled = false
    void invoke<LlmProviderConfig[]>('agent.listProviders')
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setProviders(list)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [invoke])

  useEffect(() => {
    const slashKey = `${sessionId}:${meta?.runtimeId ?? ''}`
    if (lastSlashKeyRef.current === slashKey) return
    lastSlashKeyRef.current = slashKey
    let cancelled = false
    void invoke<AgentSlashCommand[]>('agent.listSlashCommands', {
      runtimeId: meta?.runtimeId,
      sessionId,
    })
      .then((list) => {
        if (!cancelled && Array.isArray(list)) setProviderCommands(list)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [invoke, meta?.runtimeId, sessionId])

  useEffect(() => {
    const activeMeta = meta && meta.id === sessionId ? meta : null
    const providerId = activeMeta?.providerId ?? providers[0]?.id
    if (!providerId) return
    const providerKind = activeMeta?.providerKind === 'acp' ? 'acp' : 'llm'
    const modelKey = `${sessionId}:${providerKind}:${providerId}`
    if (lastModelKeyRef.current === modelKey) return
    lastModelKeyRef.current = modelKey
    let cancelled = false
    void invoke<ProviderModelsResponse>('agent.listModelsForProvider', {
      providerKind,
      providerId,
    })
      .then((res) => {
        if (cancelled || !res || typeof res !== 'object') return
        setDiscovery(res)
        if (!userEditedComposerRef.current.model && !activeMeta?.modelId && res.currentModel) {
          setSelectedModel(res.currentModel)
        }
        if (!userEditedComposerRef.current.mode && !activeMeta?.modeId && res.currentMode) {
          setSelectedMode(res.currentMode)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [invoke, sessionId, meta?.id, meta?.providerId, meta?.providerKind, meta?.modelId, meta?.modeId, providers])

  const slashQuery = useMemo(() => detectSlashCommandQuery(input, input.length), [input])
  const slashMatches = useMemo(() => {
    if (!slashQuery) return []
    return filterMobileSlashCommands(providerCommands, slashQuery.query).slice(0, 6)
  }, [slashQuery, providerCommands])

  const mentionQuery = useMemo(() => findActiveFileMention(input, input.length), [input])
  useEffect(() => {
    if (!mentionQuery) {
      setFileSuggestions([])
      return
    }
    const timer = window.setTimeout(() => {
      void invoke<AgentFileSuggestionsResponse>('agent.suggestFiles', {
        query: mentionQuery.query,
        sessionId,
        limit: 8,
      })
        .then((res) => setFileSuggestions(res.entries ?? []))
        .catch(() => setFileSuggestions([]))
    }, 150)
    return () => window.clearTimeout(timer)
  }, [invoke, mentionQuery?.query, sessionId])

  const turns = useMemo(
    () => buildConversationTurns(Array.isArray(timeline?.messages) ? timeline.messages : []),
    [timeline?.messages]
  )

  const activeRunBlocks = Array.isArray(timeline?.activeRun?.blocks) ? timeline.activeRun.blocks : []
  const lastActiveBlock = activeRunBlocks[activeRunBlocks.length - 1]
  const activeRunLastBlockTextLen =
    lastActiveBlock &&
    (lastActiveBlock.kind === 'text' || lastActiveBlock.kind === 'thought') &&
    typeof lastActiveBlock.text === 'string'
      ? lastActiveBlock.text.length
      : 0

  useLayoutEffect(() => {
    const el = scrollContainerRef.current
    if (!el || loadingOlderRef.current) return
    const hasContent = turns.length > 0 || Boolean(timeline?.activeRun)
    if (initialScrolledSessionRef.current !== sessionId) {
      if (!hasContent) return
      initialScrolledSessionRef.current = sessionId
      pinnedToBottomRef.current = true
      el.scrollTop = el.scrollHeight
      prevScrollTopRef.current = el.scrollTop
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null
        const node = scrollContainerRef.current
        if (node && pinnedToBottomRef.current && !loadingOlderRef.current) {
          node.scrollTop = node.scrollHeight
          prevScrollTopRef.current = node.scrollTop
        }
      })
      return
    }
    if (pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight
      prevScrollTopRef.current = el.scrollTop
    }
  }, [
    sessionId,
    turns.length,
    timeline?.latestMessageId,
    timeline?.activeRun?.runId,
    activeRunBlocks.length,
    activeRunLastBlockTextLen,
    pendingApprovals.length,
    pendingQuestions.length,
  ])

  const handleFetchOlder = useCallback(async () => {
    const beforeId = timeline?.nextBeforeMessageId
    const el = scrollContainerRef.current
    if (!beforeId || loadingOlderRef.current) return
    pinnedToBottomRef.current = false
    loadingOlderRef.current = true
    setLoadingOlder(true)
    const prevScrollHeight = el?.scrollHeight ?? 0
    const prevScrollTop = el?.scrollTop ?? 0
    try {
      await callbacksRef.current.onFetchOlder(sessionId, beforeId)
    } finally {
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null
        const node = scrollContainerRef.current
        if (node) {
          node.scrollTop = prevScrollTop + Math.max(0, node.scrollHeight - prevScrollHeight)
          prevScrollTopRef.current = node.scrollTop
        }
        loadingOlderRef.current = false
        setLoadingOlder(false)
      })
    }
  }, [sessionId, timeline?.nextBeforeMessageId])

  const discoveryModels = Array.isArray(discovery?.models) ? discovery.models : []
  const reasoningOptions = Array.isArray(discovery?.reasoningOptions) ? discovery.reasoningOptions : []
  const decoratedModes = useMemo(
    () => decorateModeOptions(discovery?.modes, meta?.runtimeId),
    [discovery?.modes, meta?.runtimeId]
  )
  const activeModeObj = decoratedModes.find((m) => m.id === selectedMode)

  const handleImagePick = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    const added: AgentImageAttachmentInput[] = []
    for (const file of Array.from(files).slice(0, 6 - pendingImages.length)) {
      try {
        added.push(await compressImageFile(file))
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    }
    if (added.length > 0) {
      setPendingImages((prev) => [...prev, ...added])
    }
  }

  const handleLoadAttachment = useCallback(
    async (attachmentId: string) => {
      if (lazyImages[attachmentId]) return
      try {
        const data = await invoke<AgentImageAttachmentData | null>('agent.readImageAttachment', {
          sessionId,
          attachmentId,
        })
        if (data) setLazyImages((prev) => ({ ...prev, [attachmentId]: data }))
      } catch {
        // ignore
      }
    },
    [invoke, sessionId, lazyImages]
  )

  const handleRestoreOwningSubrouter = async () => {
    const rid = owningRouterEntry?.summary.id
    if (!rid || restoringSubrouter) return
    setRestoringSubrouter(true)
    setError(null)
    try {
      const res = await invoke<{ ok: boolean; errorCode?: string; error?: string }>(
        'router.restoreSubrouter',
        { routerId: rid, clampToParent: true }
      )
      if (!res?.ok) {
        if (res?.errorCode === 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE') {
          setError('父路由作用域已收紧，请在桌面端「设置 → 智能体」调整子路由作用域后恢复')
        } else {
          setError(res?.error || '恢复子路由失败')
        }
        return
      }
      await onRefreshDirectory?.().catch(() => undefined)
      setNotice('已恢复子路由')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRestoringSubrouter(false)
    }
  }

  const handleSend = async () => {
    if (isComposerReadOnly) {
      setNotice(
        isArchivedSubrouter
          ? '该子路由已归档（只读），请先恢复后再发送'
          : '当前会话已归档（只读），请先恢复后再发送'
      )
      return
    }
    const text = input.trim()
    if (!text && pendingImages.length === 0) return
    setSending(true)
    setError(null)
    setNotice(null)
    try {
      const slashAction = resolveMobileSlashAction({
        text,
        hasImages: pendingImages.length > 0,
        sessionId,
        meta,
      })
      if (slashAction) {
        if (slashAction.kind === 'unsupported') {
          setNotice(`指令 /${slashAction.commandName} 仅桌面端支持`)
          return
        }
        if (slashAction.kind === 'help') {
          setNotice('可用指令：/new /clear 清理归档原对话重新开始 · /compact 压缩上下文 · /help 帮助')
          updateInput('')
          return
        }
        if (slashAction.kind === 'router-command') {
          const res = await invoke<RouterExecuteCommandResult>('router.executeCommand', {
            routerId: slashAction.routerId,
            command: slashAction.command,
            ...(slashAction.arg ? { arg: slashAction.arg } : {}),
            source: 'slash-command',
            previousSessionId: slashAction.previousSessionId,
          })
          updateInput('')
          if (res?.blocked || res?.dropped) {
            setNotice(res.message || '指令已被路由 Hook 拦截')
            return
          }
          await onRefreshDirectory?.().catch(() => undefined)
          if (res?.session?.id) {
            onSelectSession(res.session.id)
          } else {
            await onRefreshTimeline?.(sessionId).catch(() => undefined)
            setNotice(res?.message || `已执行路由指令 /${slashAction.command}`)
          }
          return
        }
        if (slashAction.kind === 'replace-tab') {
          if (meta?.archived || meta?.tabArchived) {
            setNotice('当前对话已归档，请先恢复后再执行')
            return
          }
          const res = await invoke<ReplaceAgentTabResult>('agent.replaceAgentTab', {
            sessionId: slashAction.sessionId,
          })
          if (!res?.ok || !res.session?.id) {
            setError(
              res?.errorCode === 'AGENT_TAB_BUSY'
                ? '当前页签正在运行中，请先停止后再执行'
                : res?.error || '清理并归档当前对话失败（若正在运行请先中止）'
            )
            return
          }
          draftsBySessionRef.current.delete(slashAction.sessionId)
          setInput('')
          await onRefreshDirectory?.().catch(() => undefined)
          onSelectSession(res.session.id)
          return
        }
        if (slashAction.kind === 'compact-session') {
          const res = await invoke<{ ok: boolean; summarizedCount: number; message?: string }>(
            'agent.compactSession',
            { sessionId: slashAction.sessionId }
          )
          updateInput('')
          await onRefreshTimeline?.(slashAction.sessionId).catch(() => undefined)
          setNotice(res?.message || (res?.ok ? `已压缩 ${res.summarizedCount} 条消息` : '无可压缩消息'))
          return
        }
      }

      await onSendMessage({
        sessionId,
        prompt: text,
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedEffort ? { reasoningEffort: selectedEffort } : {}),
        ...(selectedMode ? { modeId: selectedMode } : {}),
        ...(pendingImages.length > 0 ? { attachments: pendingImages } : {}),
      })
      updateInput('')
      setPendingImages([])
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSending(false)
    }
  }

  const handleAddAgentTab = async () => {
    try {
      const res = await invoke<{ ok: boolean; session?: { id: string } }>('agent.addAgentToSession', {
        targetId: siblingTabs.groupId ?? sessionId,
        opts: { runtimeId: meta?.runtimeId || 'builtin' },
      })
      if (res.ok && res.session?.id) {
        onSelectSession(res.session.id)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const usage = timeline?.usage
  const contextPercent =
    usage?.contextUsedTokens && usage?.contextMaxTokens
      ? Math.min(100, Math.round((usage.contextUsedTokens / usage.contextMaxTokens) * 100))
      : null

  return (
    <div
      className="flex flex-col flex-1 min-h-0 h-full w-full overflow-hidden"
      style={{
        background: 'var(--desk-bg-solid)',
        paddingBottom: keyboardInset > 0 ? `${keyboardInset}px` : undefined,
      }}
    >
      {/* Top bar */}
      <div
        className="safe-top safe-x pb-2.5 flex items-center gap-2 shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <button
          type="button"
          onClick={onBack}
          className="m-icon-btn -ml-1.5"
          style={{ color: 'var(--desk-text-primary)' }}
          aria-label="返回"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="flex-1 min-w-0">
          <div className="font-semibold text-[length:var(--desk-fs-md)] truncate">{meta?.title ?? '对话'}</div>
          <div className="flex items-center gap-1.5 text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
            {workspaceName && <span className="truncate">{workspaceName}</span>}
            {contextPercent !== null && <span className="font-mono">CTX {contextPercent}%</span>}
          </div>
        </div>
        <button
          type="button"
          data-mobile-pane-trigger="true"
          onClick={handleOpenPaneDrawer}
          className="m-chip m-btn h-8 px-2.5 text-[length:var(--desk-fs-xs)] shrink-0 inline-flex items-center gap-1"
          aria-label={
            displayPaneBadgeCount > 0
              ? `打开动态分栏（${displayPaneBadgeCount}）`
              : '打开文件或 Git 分栏'
          }
        >
          <PanelRight size={13} />
          {displayPaneBadgeCount > 0 && (
            <span className="tabular-nums">{displayPaneBadgeCount}</span>
          )}
          {hasUnreadPane && (
            <span
              className="w-1.5 h-1.5 rounded-full shrink-0"
              style={{ background: 'var(--desk-info)' }}
            />
          )}
        </button>
        {displayPaneBadgeCount === 0 && effectiveClosedPanes.length > 0 && (
          <button
            type="button"
            data-mobile-pane-restore="true"
            onClick={() => handleRestoreDrawerPane()}
            className="m-btn m-btn-ghost h-8 px-2 text-[length:var(--desk-fs-xs)] shrink-0"
            aria-label="恢复最近关闭分栏"
          >
            <RotateCcw size={13} />
            <span>恢复</span>
          </button>
        )}
        {isRunActive && (
          <button
            type="button"
            onClick={() => void onCancelRun(timeline!.activeRun!.runId)}
            className="m-btn m-btn-danger py-1 px-2 text-[length:var(--desk-fs-xs)]"
          >
            <Square size={11} />
            <span>中止</span>
          </button>
        )}
      </div>

      {/* Horizontal multi-agent tab bar: ALWAYS visible for worker sessions, HIDDEN for router sessions */}
      {showTabBar && (
        <div
          className="safe-x py-1.5 flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0"
          style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
        >
          {(siblingTabs.activeTabs.length > 0
            ? siblingTabs.activeTabs
            : meta
              ? [{
                  id: meta.id,
                  title: meta.title,
                  runtimeId: meta.runtimeId,
                  modelId: meta.modelId,
                  subagentName: meta.subagentName,
                  groupId: meta.groupId,
                  tabLabel: meta.tabLabel,
                  tabLabelCustom: meta.tabLabelCustom,
                  firstUserPrompt: meta.firstUserPrompt,
                  status:
                    currentTabHasPendingApproval ||
                    currentTabHasPendingQuestion ||
                    snapshotQuestionSessionIds.has(meta.id)
                      ? ('waiting-approval' as const)
                      : isRunActive
                        ? ('running' as const)
                        : ('idle' as const),
                }]
              : []
          ).map((t) => {
            const active = t.id === sessionId
            const isWaiting =
              t.status === 'waiting-approval' ||
              snapshotQuestionSessionIds.has(t.id) ||
              (active && (currentTabHasPendingApproval || currentTabHasPendingQuestion))
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => onSelectSession(t.id)}
                className="min-h-[34px] max-w-[190px] px-2.5 py-1.5 rounded-full text-[length:var(--desk-fs-xs)] font-medium flex items-center gap-1.5 shrink-0"
                style={{
                  background: active ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                  color: active ? 'var(--desk-accent)' : 'var(--desk-text-primary)',
                }}
              >
                <span
                  data-waiting-dot={isWaiting ? 'true' : undefined}
                  className="w-1.5 h-1.5 rounded-full shrink-0"
                  style={{
                    background: isWaiting
                      ? 'var(--desk-warning)'
                      : t.status === 'running'
                        ? 'var(--desk-info)'
                        : active
                          ? 'currentColor'
                          : 'var(--desk-text-secondary)',
                  }}
                />
                <span className="truncate">
                  {formatTabShortLabel({
                    ...t,
                    sessionKind: 'worker',
                    pinned: false,
                    archived: false,
                    unread: false,
                    messageCount: 0,
                    updatedAt: 0,
                  })}
                </span>
              </button>
            )
          })}
          <button
            type="button"
            onClick={() => void handleAddAgentTab()}
            className="px-2 py-1 rounded-full text-[length:var(--desk-fs-xs)] flex items-center gap-1 shrink-0"
            style={{ background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }}
          >
            <Plus size={12} />
            <span>添加 Agent</span>
          </button>
          {siblingTabs.archivedTabs.length > 0 && (
            <button
              type="button"
              onClick={() => setShowArchivedTabs((v) => !v)}
              className="px-2 py-1 rounded-full text-[length:var(--desk-fs-xs)] flex items-center gap-1 shrink-0"
              style={{ background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }}
            >
              <ArchiveRestore size={12} />
              <span>已归档 ({siblingTabs.archivedTabs.length})</span>
            </button>
          )}
        </div>
      )}

      {showArchivedTabs && siblingTabs.archivedTabs.length > 0 && (
        <div
          className="safe-x py-2 flex flex-wrap gap-1.5 shrink-0"
          style={{ background: 'var(--desk-bg-control)', borderBottom: '1px solid var(--desk-separator)' }}
        >
          {siblingTabs.archivedTabs.map((t) => (
            <button
              key={t.id}
              type="button"
              className="m-btn text-[length:var(--desk-fs-xs)] py-1 px-2"
              onClick={() =>
                void invoke('agent.restoreAgentTab', { sessionId: t.id }).then(() => {
                  setShowArchivedTabs(false)
                  onSelectSession(t.id)
                })
              }
            >
              <ArchiveRestore size={11} />
              <span>恢复 {formatTabShortLabel(t)}</span>
            </button>
          ))}
        </div>
      )}

      {/* Conversation stream */}
      <div
        ref={scrollContainerRef}
        onScroll={() => {
          const el = scrollContainerRef.current
          if (!el || loadingOlderRef.current) return
          const prevTop = prevScrollTopRef.current
          prevScrollTopRef.current = el.scrollTop
          pinnedToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 80
          if (
            timeline?.hasOlder &&
            timeline.nextBeforeMessageId &&
            el.scrollTop <= 120 &&
            el.scrollTop < prevTop
          ) {
            void handleFetchOlder()
          }
        }}
        onWheel={(e) => {
          const el = scrollContainerRef.current
          if (!el || loadingOlderRef.current) return
          if (
            e.deltaY < 0 &&
            el.scrollTop <= 2 &&
            timeline?.hasOlder &&
            timeline.nextBeforeMessageId
          ) {
            void handleFetchOlder()
          }
        }}
        className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-3"
        style={{ overflowAnchor: 'none' }}
      >
        <div className="flex flex-col gap-3 pb-2">
        {timeline === null && (
          <div
            className="m-card p-4 text-center text-[length:var(--desk-fs-sm)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            正在加载消息…
          </div>
        )}

        {timeline?.hasOlder && timeline.nextBeforeMessageId && (
          <button
            type="button"
            disabled={loadingOlder}
            className="m-btn self-center text-[length:var(--desk-fs-xs)] inline-flex items-center gap-1.5"
            onClick={() => void handleFetchOlder()}
          >
            {loadingOlder ? (
              <>
                <Loader2 size={12} className="animate-spin" />
                <span>正在加载更多…</span>
              </>
            ) : (
              <span>加载更多</span>
            )}
          </button>
        )}

        {timeline !== null &&
          turns.length === 0 &&
          !timeline.activeRun &&
          pendingApprovals.length === 0 &&
          pendingQuestions.length === 0 && (
            <div
              className="m-card p-4 text-center text-[length:var(--desk-fs-sm)]"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {timeline.hasOlder ? '当前范围暂无可显示消息，请点击上方「加载更多」' : '暂无消息'}
            </div>
          )}

        {turns.map((entry) => (
          <MobileErrorBoundary key={entry.id} variant="inline" resetKey={entry.id}>
            <ChatTurnItem
              entry={entry}
              lazyImages={lazyImages}
              expandedThoughts={expandedThoughts}
              onToggleThought={handleToggleThought}
              onLoadAttachment={handleLoadAttachment}
              onOpenFile={handleOpenFileInPane}
              onOpenDiffInPane={handleOpenDiffInPane}
            />
          </MobileErrorBoundary>
        ))}

        {/* Active streaming run */}
        {timeline?.activeRun && (
          <div className="flex flex-col gap-2">
            {activeRunBlocks.map((b, bi) => {
              if (!b || typeof b !== 'object') return null
              if (b.kind === 'thought') {
                const open = expandedThoughts.has(b.id)
                return (
                  <div key={b.id || bi} className="m-card px-2.5 py-1.5 text-[length:var(--desk-fs-xs)]">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedThoughts((prev) => {
                          const next = new Set(prev)
                          if (next.has(b.id)) next.delete(b.id)
                          else next.add(b.id)
                          return next
                        })
                      }
                      className="flex items-center gap-1 w-full text-left font-medium"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                      <span>思考中…</span>
                    </button>
                    {open && (
                      <div
                        className="mt-1 whitespace-pre-wrap"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {toSafeRenderText(b.text)}
                      </div>
                    )}
                  </div>
                )
              }
              if (b.kind === 'tool-call') {
                if (!b.toolCall) return null
                return (
                  <ToolCallCard
                    key={b.toolCall.id || bi}
                    toolCall={b.toolCall}
                    onOpenFile={handleOpenFileInPane}
                    onOpenDiffInPane={handleOpenDiffInPane}
                  />
                )
              }
              return (
                <div key={b.id || bi} className="m-card px-3 py-2.5">
                  <MobileMarkdown content={toSafeRenderText(b.text)} onOpenFile={handleOpenFileInPane} />
                </div>
              )
            })}
          </div>
        )}

        {/* Inline pending approvals & questions */}
        {pendingApprovals.map((a) => (
          <ApprovalCard key={a.approvalId} approval={a} onRespond={onRespondApproval} />
        ))}
        <QuestionTabsGroup
          questions={pendingQuestions}
          onRespond={onRespondQuestion}
        />

        {/* Queued messages tray */}
        {queue.length > 0 && (
          <div className="m-card p-2.5 flex flex-col gap-1.5">
            <div className="text-[length:var(--desk-fs-xs)] font-semibold" style={{ color: 'var(--desk-text-secondary)' }}>
              排队消息 ({queue.length})
            </div>
            {queue.map((q) => (
              <div key={q.runId} className="m-card p-2 flex items-center gap-2 text-[length:var(--desk-fs-sm)]">
                <span className="flex-1 truncate">{toSafeRenderText(q.prompt)}</span>
                <button
                  type="button"
                  className="m-btn text-[length:var(--desk-fs-xs)] py-1 px-1.5"
                  onClick={() =>
                    void (onSendQueuedNow
                      ? onSendQueuedNow(sessionId, q.runId)
                      : invoke('agent.sendQueuedNow', { sessionId, runId: q.runId }))
                  }
                >
                  立即发
                </button>
                <button
                  type="button"
                  className="m-btn text-[length:var(--desk-fs-xs)] py-1 px-1.5"
                  onClick={() =>
                    void (onEditQueuedMessage
                      ? onEditQueuedMessage(sessionId, q.runId)
                      : invoke<{ prompt?: string } | null>('agent.editQueuedMessage', {
                          sessionId,
                          runId: q.runId,
                        })
                    ).then((item) => item?.prompt && updateInput(item.prompt))
                  }
                >
                  编辑
                </button>
                <button
                  type="button"
                  className="p-1"
                  aria-label="取消排队"
                  onClick={() =>
                    void (onCancelQueuedMessage
                      ? onCancelQueuedMessage(sessionId, q.runId)
                      : invoke('agent.cancelQueuedMessage', { sessionId, runId: q.runId }))
                  }
                >
                  <Trash2 size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div ref={bottomRef} />
        </div>
      </div>

      {/* Composer */}
      <div
        className="safe-x pt-2 safe-bottom shrink-0 flex flex-col gap-1.5"
        style={{ background: 'var(--desk-bg-surface)', borderTop: '1px solid var(--desk-separator)' }}
      >
        {error && (
          <div className="m-notice m-notice-danger text-[length:var(--desk-fs-xs)] px-2 py-1">
            {error}
          </div>
        )}
        {notice && (
          <div className="m-notice text-[length:var(--desk-fs-xs)] px-2 py-1">
            {notice}
          </div>
        )}

        {/* Slash command popup */}
        {slashMatches.length > 0 && (
          <div className="m-card overflow-hidden max-h-[160px] overflow-y-auto">
            {slashMatches.map((cmd) => (
              <button
                key={cmd.name}
                type="button"
                onClick={() => updateInput(`/${cmd.name} `)}
                className="w-full px-3 py-2 text-left flex items-center justify-between gap-2 text-[length:var(--desk-fs-sm)]"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                <span className="font-mono font-medium">/{cmd.name}</span>
                <span className="truncate text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                  {cmd.description}
                </span>
              </button>
            ))}
          </div>
        )}

        {/* @ file mention popup */}
        {mentionQuery && fileSuggestions.length > 0 && (
          <div className="m-card overflow-hidden max-h-[160px] overflow-y-auto">
            {fileSuggestions.map((entry) => (
              <button
                key={entry.path}
                type="button"
                onClick={() => {
                  const res = applyFileMentionSelection(input, mentionQuery, entry.path)
                  updateInput(res.text)
                  setFileSuggestions([])
                }}
                className="w-full px-3 py-1.5 text-left text-[length:var(--desk-fs-xs)] font-mono truncate"
                style={{ borderBottom: '1px solid var(--desk-separator)' }}
              >
                {entry.kind === 'directory' ? '📁 ' : '📄 '}
                {entry.path}
              </button>
            ))}
          </div>
        )}

        {/* Pending image thumbnails */}
        {pendingImages.length > 0 && (
          <div className="flex gap-2 overflow-x-auto no-scrollbar">
            {pendingImages.map((img, i) => (
              <div key={i} className="relative shrink-0">
                <img
                  src={`data:${img.mimeType};base64,${img.dataBase64}`}
                  alt={img.name}
                  className="w-12 h-12 object-cover rounded-lg border"
                  style={{ borderColor: 'var(--desk-border)' }}
                />
                <button
                  type="button"
                  onClick={() => setPendingImages((prev) => prev.filter((_, idx) => idx !== i))}
                  className="absolute -top-1 -right-1 w-4 h-4 rounded-full flex items-center justify-center"
                  style={{ background: 'var(--desk-danger)', color: 'var(--desk-text-on-accent)' }}
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Model / Mode / Reasoning selectors */}
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
          {discoveryModels.length > 0 && (
            <select
              disabled={isComposerReadOnly}
              value={selectedModel}
              onChange={(e) => {
                userEditedComposerRef.current.model = true
                setSelectedModel(e.target.value)
              }}
              className="m-field py-1 px-2 text-[length:var(--desk-fs-xs)] w-auto shrink-0 disabled:opacity-60"
            >
              {discoveryModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label || m.id}
                </option>
              ))}
            </select>
          )}
          {decoratedModes.length > 0 && (
            <div className="flex items-center gap-1 shrink-0">
              {activeModeObj?.isDangerous ? (
                <ShieldOff size={12} style={{ color: 'var(--desk-danger)' }} />
              ) : (
                <Shield size={12} style={{ color: 'var(--desk-text-secondary)' }} />
              )}
              <select
                disabled={isComposerReadOnly}
                value={selectedMode}
                onChange={(e) => {
                  userEditedComposerRef.current.mode = true
                  setSelectedMode(e.target.value)
                }}
                className="m-field py-1 px-2 text-[length:var(--desk-fs-xs)] w-auto disabled:opacity-60"
                style={{
                  color: activeModeObj?.isDangerous ? 'var(--desk-danger)' : undefined,
                  borderColor: activeModeObj?.isDangerous ? 'var(--desk-danger)' : undefined,
                }}
              >
                {decoratedModes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}{m.isDangerous ? ' ⚠' : ''}
                  </option>
                ))}
              </select>
            </div>
          )}
          {reasoningOptions.length > 0 && (
            <select
              disabled={isComposerReadOnly}
              value={selectedEffort}
              onChange={(e) => {
                userEditedComposerRef.current.effort = true
                setSelectedEffort(e.target.value)
              }}
              className="m-field py-1 px-2 text-[length:var(--desk-fs-xs)] w-auto shrink-0 disabled:opacity-60"
            >
              <option value="">思考：默认</option>
              {reasoningOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
          )}
        </div>

        {/* Archived subrouter read-only banner */}
        {isArchivedSubrouter && owningRouterEntry && (
          <div className="m-card p-2.5 flex items-center justify-between gap-2">
            <span className="text-[length:var(--desk-fs-xs)] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
              子路由「{owningRouterEntry.summary.name}」已归档（只读预览）
            </span>
            <button
              type="button"
              disabled={restoringSubrouter}
              onClick={() => void handleRestoreOwningSubrouter()}
              className="m-btn m-btn-primary text-[length:var(--desk-fs-xs)] py-1 px-2 shrink-0"
            >
              <ArchiveRestore size={12} />
              <span>{restoringSubrouter ? '恢复中…' : '恢复子路由'}</span>
            </button>
          </div>
        )}

        {/* Input row */}
        <div className="flex items-end gap-2">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            className="hidden"
            disabled={isComposerReadOnly}
            onChange={(e) => {
              void handleImagePick(e.target.files)
              e.target.value = ''
            }}
          />
          <button
            type="button"
            disabled={isComposerReadOnly}
            onClick={() => fileInputRef.current?.click()}
            className="m-btn p-2.5 shrink-0 disabled:opacity-50"
            aria-label="选择图片"
          >
            <ImagePlus size={16} />
          </button>
          <textarea
            rows={1}
            disabled={isComposerReadOnly}
            value={input}
            onChange={(e) => updateInput(e.target.value)}
            onFocus={() => {
              window.setTimeout(() => {
                bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
              }, 180)
            }}
            placeholder={
              isArchivedSubrouter
                ? '该子路由已归档（只读）'
                : '发送消息（/ 指令，@ 文件）…'
            }
            className="m-field flex-1 max-h-[120px] resize-none py-2 disabled:opacity-60"
          />
          {isRunActive && timeline?.activeRun && !input.trim() && pendingImages.length === 0 ? (
            <button
              type="button"
              onClick={() => void onCancelRun(timeline.activeRun!.runId)}
              className="m-btn m-btn-danger p-2.5 shrink-0"
              aria-label="中止"
            >
              <Square size={16} />
            </button>
          ) : (
            <button
              type="button"
              disabled={isComposerReadOnly || sending || (!input.trim() && pendingImages.length === 0)}
              onClick={() => void handleSend()}
              className="m-btn m-btn-primary p-2.5 shrink-0 disabled:opacity-50"
              aria-label="发送"
            >
              {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
            </button>
          )}
        </div>
      </div>

      <MobilePaneDrawer
        open={paneDrawerOpen}
        sessionId={sessionId}
        panes={effectivePanes}
        recentlyClosed={effectiveClosedPanes}
        activePaneId={activePaneId}
        unreadByPaneId={unreadPaneIds}
        invoke={invoke}
        onSelectPane={handleSelectDrawerPane}
        onClosePane={handleCloseDrawerPane}
        onRestorePane={handleRestoreDrawerPane}
        onClose={() => {
          onPaneImagePreviewOpenChange?.(false)
          setPaneDrawerOpen(false)
        }}
        imagePreviewOpen={paneImagePreviewOpen}
        onImagePreviewOpenChange={onPaneImagePreviewOpenChange}
        onSubscribePaneEvent={onSubscribePaneEvent}
        onOpenFile={handleOpenFileInPane}
        onOpenGitDiff={handleOpenGitDiffInPane}
      />
    </div>
  )
}
