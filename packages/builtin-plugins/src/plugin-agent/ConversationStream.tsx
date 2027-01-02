import React, { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowDown,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Copy,
  FileEdit,
  FileText,
  GitBranch,
  Globe,
  Image as ImageIcon,
  ListChecks,
  ListTodo,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
import {
  formatAcpModelDisplay,
  type AgentMessageBlock,
  type AgentSessionAttachment,
  type AgentSessionMessage,
  type AgentToolCallDetailPayload,
  type AgentToolCallRecord,
  type AgentTurnActionsAvailability,
  type ChatFileLinkTarget,
  type ToolCallKind,
  type Translator,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import {
  buildConversationTurns,
  formatToolCallDisplay,
  stabilizeConversationEntries,
  summarizeWorkBlocks,
  type ConversationEntry,
  type ConversationTurn,
  type WorkBlocksSummary,
} from './conversation-model'
import {
  createExpansionState,
  getBlockDisclosureId,
  groupWorkBlockRuns,
  isGroupExpanded,
  isItemExpanded,
  isTurnExpanded,
  resolveDraftTurnContinuity,
  shouldFoldCompletedTurn,
  toggleGroupExpanded,
  toggleItemExpanded,
  toggleTurnExpanded,
  type ConversationExpansionState,
  type TimelineRenderItem,
  type WorkBlock,
} from './conversation-folding'
import { MarkdownMessage, type MarkdownCodeBlockRenderContext } from './MarkdownMessage'
import { isMermaidCodeLanguage } from './markdown-plugins'
import { ToolCallDetailsView } from './ToolCallDetailsView'

const LazyMermaidBlockView = React.lazy(() => import('./panes/MermaidBlockView'))

function useChatMermaidCodeBlockRenderer(
  onCopyText?: (text: string) => Promise<void> | void,
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
) {
  return useCallback(
    (ctx: MarkdownCodeBlockRenderContext) => {
      if (!isMermaidCodeLanguage(ctx.lang)) {
        return ctx.defaultRender()
      }
      return (
        <Suspense fallback={ctx.defaultRender()}>
          <LazyMermaidBlockView
            code={ctx.rawCode}
            unclosed={ctx.unclosed}
            onCopyText={onCopyText}
            onOpenInPane={
              onOpenCodeInPane
                ? () => onOpenCodeInPane({ lang: 'mermaid', code: ctx.rawCode })
                : undefined
            }
          />
        </Suspense>
      )
    },
    [onCopyText, onOpenCodeInPane]
  )
}
import {
  INITIAL_VISIBLE_ENTRIES,
  MAX_SAVED_SESSION_SCROLL_STATES,
  RESTORE_SETTLE_WINDOW_MS,
  captureSessionScrollSnapshot,
  computeExpandedVisibleStartIndex,
  computeInitialVisibleStartIndex,
  computePostPrependScrollTop,
  computeRestoredScrollTop,
  isNearBottom,
  saveSessionScrollSnapshot,
  shouldIgnoreProgrammaticScrollEvent,
  shouldTriggerScrollPrepend,
  shouldTriggerWheelPrepend,
  type EntryViewportRect,
  type SessionScrollSnapshot,
} from './conversation-scroll'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

export const THOUGHT_ACTIVE_MAX_HEIGHT_PX = 180
export const THOUGHT_MAX_HEIGHT_PX = 260
export const TOOL_CALL_GROUP_MAX_HEIGHT_PX = 460
export const WORK_GROUP_LIVE_MAX_HEIGHT_PX = TOOL_CALL_GROUP_MAX_HEIGHT_PX
export const WORK_GROUP_MAX_HEIGHT_PX = TOOL_CALL_GROUP_MAX_HEIGHT_PX
export const SUMMARY_CHECKPOINT_MAX_HEIGHT_PX = 240

export interface StreamingDraft {
  runId: string
  sessionId: string
  runtimeId: string
  startedAt: number
  blocks: AgentMessageBlock[]
  error?: string
  fallbackRuntimeId?: string
}

export interface ConversationErrorBanner {
  message: string
  fallbackRuntimeId?: string
}

export interface PendingUserImagePreview {
  id: string
  name: string
  dataUrl: string
  width?: number
  height?: number
}

export interface PendingUserMessage {
  id: string
  content: string
  attachments?: PendingUserImagePreview[]
  createdAt: number
}

export interface ConversationImagePreviewItem {
  url: string
  name: string
  width?: number
  height?: number
}

export interface ConversationStreamProps {
  isActive?: boolean
  activeSessionId?: string | null
  messagesSessionId?: string | null
  messages: readonly AgentSessionMessage[]
  draft: StreamingDraft | null
  pendingUserMessage?: PendingUserMessage | null
  workspaceCwd?: string
  starterPrompts: readonly string[]
  onSelectStarterPrompt: (prompt: string) => void
  onRetryPrompt?: (prompt: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  getCachedAttachmentUrl?: (sessionId: string, attachmentId: string) => string | undefined
  loadAttachmentUrl?: (sessionId: string, attachmentId: string) => Promise<string | null>
  loadToolCallDetail?: (
    sessionId: string,
    toolCallId: string
  ) => Promise<AgentToolCallDetailPayload | null>
  onPreviewImage?: (img: ConversationImagePreviewItem) => void
  errorBanner: ConversationErrorBanner | null
  onDismissError?: () => void
  onFallbackToBuiltin: () => void
  scrollEndRef?: React.RefObject<HTMLDivElement | null>
  scrollSnapshotsRef?: React.MutableRefObject<Map<string, SessionScrollSnapshot>>
  hasOlderMessages?: boolean
  olderEntryCount?: number
  loadingOlderMessages?: boolean
  onLoadOlderMessages?: (sessionId: string) => Promise<void> | void
  initialExpandedIds?: readonly string[]
  turnActionsByUserMessageId?: Readonly<Record<string, AgentTurnActionsAvailability>>
  turnActionsDisabled?: boolean
  forkingUserMessageId?: string | null
  rewindingUserMessageId?: string | null
  onForkTurn?: (userMessageId: string) => void
  onRegenerateTurn?: (userMessageId: string) => void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}

const SessionImageTile: React.FC<{
  sessionId: string
  attachment: AgentSessionAttachment
  getCachedAttachmentUrl?: (sessionId: string, attachmentId: string) => string | undefined
  loadAttachmentUrl?: (sessionId: string, attachmentId: string) => Promise<string | null>
  onPreviewImage?: (img: ConversationImagePreviewItem) => void
}> = ({ sessionId, attachment, getCachedAttachmentUrl, loadAttachmentUrl, onPreviewImage }) => {
  const { l } = useI18n()
  const [url, setUrl] = useState<string | null>(
    () => getCachedAttachmentUrl?.(sessionId, attachment.id) ?? null
  )
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const cached = getCachedAttachmentUrl?.(sessionId, attachment.id)
    if (cached) {
      setUrl(cached)
      setFailed(false)
      return
    }
    if (!loadAttachmentUrl) return
    let alive = true
    void loadAttachmentUrl(sessionId, attachment.id)
      .then((res) => {
        if (!alive) return
        if (res) {
          setUrl(res)
          setFailed(false)
        } else {
          setFailed(true)
        }
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [sessionId, attachment.id, getCachedAttachmentUrl, loadAttachmentUrl])

  if (url && !failed) {
    return (
      <button
        type="button"
        data-message-image-id={attachment.id}
        onClick={() =>
          onPreviewImage?.({
            url,
            name: attachment.name,
            width: attachment.width,
            height: attachment.height,
          })
        }
        title={attachment.name}
        className="group relative rounded-xl overflow-hidden border cursor-zoom-in shrink-0 transition-transform hover:scale-[1.02]"
        style={{
          width: 148,
          height: 112,
          borderColor: 'var(--desk-border)',
          background: 'var(--desk-bg-control)',
        }}
      >
        <img
          src={url}
          alt={attachment.name}
          onError={() => setFailed(true)}
          className="w-full h-full object-cover"
        />
      </button>
    )
  }

  return (
    <div
      data-message-image-id={attachment.id}
      title={attachment.name}
      className="flex flex-col items-center justify-center gap-1 rounded-xl border px-2 shrink-0 text-[10.5px]"
      style={{
        width: 120,
        height: 84,
        borderColor: 'var(--desk-border)',
        background: 'var(--desk-bg-control)',
        color: 'var(--desk-text-secondary)',
      }}
    >
      <ImageIcon size={16} className="opacity-65" />
      <span className="max-w-full truncate">
        {failed ? l('图片不可用', 'Image unavailable') : attachment.name}
      </span>
    </div>
  )
}

const UserMessageAttachments: React.FC<{
  sessionId?: string | null
  attachments?: readonly AgentSessionAttachment[]
  previews?: readonly PendingUserImagePreview[]
  getCachedAttachmentUrl?: (sessionId: string, attachmentId: string) => string | undefined
  loadAttachmentUrl?: (sessionId: string, attachmentId: string) => Promise<string | null>
  onPreviewImage?: (img: ConversationImagePreviewItem) => void
}> = ({
  sessionId,
  attachments,
  previews,
  getCachedAttachmentUrl,
  loadAttachmentUrl,
  onPreviewImage,
}) => {
  if (previews && previews.length > 0) {
    return (
      <div
        data-message-image-grid="true"
        className="flex flex-wrap justify-end gap-1.5 max-w-[82%]"
      >
        {previews.map((img) => (
          <button
            key={img.id}
            type="button"
            data-message-image-id={img.id}
            onClick={() =>
              onPreviewImage?.({
                url: img.dataUrl,
                name: img.name,
                width: img.width,
                height: img.height,
              })
            }
            title={img.name}
            className="rounded-xl overflow-hidden border cursor-zoom-in shrink-0 transition-transform hover:scale-[1.02]"
            style={{
              width: 148,
              height: 112,
              borderColor: 'var(--desk-border)',
              background: 'var(--desk-bg-control)',
            }}
          >
            <img src={img.dataUrl} alt={img.name} className="w-full h-full object-cover" />
          </button>
        ))}
      </div>
    )
  }
  if (!attachments || attachments.length === 0) return null
  return (
    <div
      data-message-image-grid="true"
      className="flex flex-wrap justify-end gap-1.5 max-w-[82%]"
    >
      {attachments.map((att) => (
        <SessionImageTile
          key={att.id}
          sessionId={sessionId ?? ''}
          attachment={att}
          getCachedAttachmentUrl={getCachedAttachmentUrl}
          loadAttachmentUrl={loadAttachmentUrl}
          onPreviewImage={onPreviewImage}
        />
      ))}
    </div>
  )
}

function localizeToolKindLabel(
  kind: ToolCallKind,
  fallbackName: string,
  l: Translator['l']
): string {
  switch (kind) {
    case 'execute':
      return 'Shell'
    case 'read':
      return l('读取', 'Read')
    case 'edit':
      return l('编辑', 'Edit')
    case 'delete':
      return l('删除', 'Delete')
    case 'search':
      return l('搜索', 'Search')
    case 'fetch':
      return l('抓取', 'Fetch')
    case 'think':
      return l('思考', 'Think')
    case 'todo':
      return l('任务清单', 'Task List')
    case 'plan':
      return l('执行计划', 'Execution Plan')
    case 'other':
    default:
      return fallbackName
  }
}

function formatWorkSummaryLabel(summary: WorkBlocksSummary, isZh: boolean): string {
  if (isZh) return summary.label
  const parts: string[] = []
  if (summary.editedFileCount > 0) {
    parts.push(`edited ${summary.editedFileCount} file${summary.editedFileCount === 1 ? '' : 's'}`)
  }
  if (summary.commandCount > 0) {
    parts.push(`ran ${summary.commandCount} command${summary.commandCount === 1 ? '' : 's'}`)
  }
  if (summary.readFileCount > 0) {
    parts.push(`read ${summary.readFileCount} file${summary.readFileCount === 1 ? '' : 's'}`)
  }
  if (summary.searchCount > 0) {
    parts.push(`searched ${summary.searchCount} time${summary.searchCount === 1 ? '' : 's'}`)
  }
  if (summary.otherToolCount > 0) {
    parts.push(`called ${summary.otherToolCount} tool${summary.otherToolCount === 1 ? '' : 's'}`)
  }
  if (parts.length > 0) return parts.join(', ')
  return summary.thoughtCount > 0 ? 'Thought process' : 'Details'
}

function renderKindIcon(kind: ToolCallKind, color: string) {
  switch (kind) {
    case 'execute':
      return <Terminal size={12} style={{ color }} />
    case 'read':
      return <FileText size={12} style={{ color }} />
    case 'edit':
      return <FileEdit size={12} style={{ color }} />
    case 'delete':
      return <Trash2 size={12} style={{ color }} />
    case 'search':
      return <Search size={12} style={{ color }} />
    case 'fetch':
      return <Globe size={12} style={{ color }} />
    case 'think':
      return <Brain size={12} style={{ color }} />
    case 'todo':
      return <ListTodo size={12} style={{ color }} />
    case 'plan':
      return <ClipboardList size={12} style={{ color }} />
    default:
      return <Wrench size={12} style={{ color }} />
  }
}

function firstLinePreview(text: string): string {
  const line = text.split('\n').find((l) => l.trim().length > 0) ?? ''
  const compact = line.trim().replace(/\s+/g, ' ')
  return compact.length > 96 ? `${compact.slice(0, 95)}…` : compact
}

const LiveElapsed: React.FC<{ startedAt: number }> = ({ startedAt }) => {
  const [elapsedSec, setElapsedSec] = useState(() => Math.max(0, Math.floor((Date.now() - startedAt) / 1000)))
  useEffect(() => {
    setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)))
    const timer = setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)))
    }, 1000)
    return () => clearInterval(timer)
  }, [startedAt])
  return <span className="tabular-nums opacity-75">{elapsedSec}s</span>
}

const CopyIconButton: React.FC<{
  text: string
  label?: string
  buttonText?: string
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ text, label, buttonText, onCopyText }) => {
  const { l, t } = useI18n()
  const resolvedLabel = label ?? l('复制回复', 'Copy reply')
  const [copied, setCopied] = useState(false)
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current)
        resetTimerRef.current = null
      }
    }
  }, [])

  const onCopy = () => {
    const runCopy = async () => {
      if (onCopyText) {
        try {
          await onCopyText(text)
          return true
        } catch {
          // 降级到浏览器剪贴板 API
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
      return false
    }
    void runCopy()
      .then((ok) => {
        if (!ok) return
        setCopied(true)
        if (resetTimerRef.current !== null) clearTimeout(resetTimerRef.current)
        resetTimerRef.current = setTimeout(() => {
          resetTimerRef.current = null
          setCopied(false)
        }, 1500)
      })
      .catch(() => undefined)
  }

  return (
    <button
      type="button"
      onClick={onCopy}
      className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md cursor-pointer transition-colors hover:bg-[var(--desk-bg-hover)]"
      style={{ color: copied ? 'var(--desk-success)' : 'var(--desk-text-secondary)' }}
      title={copied ? t('common.copied') : resolvedLabel}
      aria-label={resolvedLabel}
    >
      {copied ? <Check size={12} style={{ color: 'var(--desk-success)' }} /> : <Copy size={12} />}
      {(copied || buttonText) && <span>{copied ? t('common.copied') : buttonText}</span>}
    </button>
  )
}

interface ExpandableBadgeProps {
  icon: React.ReactNode
  label: string
  secondaryLabel?: string
  trailing?: React.ReactNode
  expanded: boolean
  isLoading?: boolean
  isError?: boolean
  borderlessWhenExpanded?: boolean
  dataAttr?: Record<string, string>
  onToggle: () => void
  children?: React.ReactNode
}

const ExpandableBadge: React.FC<ExpandableBadgeProps> = ({
  icon,
  label,
  secondaryLabel,
  trailing,
  expanded,
  isLoading = false,
  isError = false,
  borderlessWhenExpanded = false,
  dataAttr,
  onToggle,
  children,
}) => {
  const [hovered, setHovered] = useState(false)
  const showChevron = hovered || expanded
  const isAttachedCard = expanded && !borderlessWhenExpanded

  return (
    <div
      {...dataAttr}
      className={
        isAttachedCard
          ? 'w-full min-w-0 max-w-full shrink-0 overflow-hidden flex flex-col rounded-lg border'
          : 'w-full min-w-0 max-w-full shrink-0 overflow-hidden flex flex-col gap-1'
      }
      style={
        isAttachedCard
          ? {
              borderColor: 'var(--desk-separator)',
              background: 'var(--desk-bg-control)',
            }
          : undefined
      }
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className={`select-none w-full min-w-0 max-w-full min-h-[28px] px-2 py-1 flex items-center gap-1.5 text-left cursor-pointer transition-colors ${
          isAttachedCard ? 'rounded-t-lg rounded-b-none' : 'rounded-lg'
        }`}
        style={{
          background:
            hovered || (expanded && borderlessWhenExpanded)
              ? 'var(--desk-bg-hover)'
              : 'transparent',
          color: isError
            ? 'var(--desk-danger)'
            : hovered || expanded
              ? 'var(--desk-text-primary)'
              : 'var(--desk-text-secondary)',
        }}
      >
        <span className="w-5 h-5 shrink-0 inline-flex items-center justify-center">
          {showChevron ? (
            expanded ? (
              <ChevronDown size={13} />
            ) : (
              <ChevronRight size={13} />
            )
          ) : isLoading ? (
            <Loader2 size={12} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
          ) : isError ? (
            <AlertTriangle size={12} style={{ color: 'var(--desk-danger)' }} />
          ) : (
            icon
          )}
        </span>
        <span className="shrink-0 font-medium" style={{ fontSize: 'var(--desk-fs-sm)' }}>{label}</span>
        {secondaryLabel && (
          <span
            className="min-w-0 flex-1 truncate font-mono opacity-80"
            style={{ fontSize: 'var(--desk-fs-code)' }}
            title={secondaryLabel}
          >
            {secondaryLabel}
          </span>
        )}
        {!secondaryLabel && <span className="flex-1" />}
        {trailing && (
          <span className="shrink-0 tabular-nums opacity-75 ml-1.5" style={{ fontSize: 'var(--desk-fs-xs)' }}>{trailing}</span>
        )}
      </button>
      {expanded && children}
    </div>
  )
}

interface WorkBlocksScrollerProps {
  maxHeight: number
  variant: 'live' | 'history'
  autoScroll?: boolean
  latestItemId?: string
  hasExpandedEarlierItem?: boolean
  scrollTrigger?: number | string
  withRail?: boolean
  children: React.ReactNode
}

const WorkBlocksScroller: React.FC<WorkBlocksScrollerProps> = ({
  maxHeight,
  variant,
  autoScroll = false,
  latestItemId,
  hasExpandedEarlierItem = false,
  scrollTrigger,
  withRail = false,
  children,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)
  const lastRevealedItemRef = useRef<string | undefined>(undefined)

  const handleScroll = () => {
    if (!autoScroll) return
    const el = scrollRef.current
    if (!el) return
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 32
  }

  useEffect(() => {
    if (!autoScroll || hasExpandedEarlierItem) return
    const el = scrollRef.current
    if (!el) return
    const itemChanged =
      latestItemId !== undefined && lastRevealedItemRef.current !== latestItemId
    if (itemChanged) {
      lastRevealedItemRef.current = latestItemId
      stickToBottomRef.current = true
      el.scrollTop = el.scrollHeight
      return
    }
    if (stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [autoScroll, hasExpandedEarlierItem, latestItemId, scrollTrigger])

  return (
    <div
      ref={scrollRef}
      onScroll={autoScroll ? handleScroll : undefined}
      data-work-blocks-scroller={variant}
      className={
        withRail
          ? 'ml-2.5 pl-3.5 pr-1.5 border-l overflow-y-auto overflow-x-hidden overscroll-contain min-w-0 max-w-full desk-reply-scroll'
          : 'pr-1.5 overflow-y-auto overflow-x-hidden overscroll-contain min-w-0 max-w-full desk-reply-scroll'
      }
      style={{
        maxHeight: `${maxHeight}px`,
        ...(withRail ? { borderColor: 'var(--desk-separator)' } : {}),
      }}
    >
      <div
        className={
          withRail
            ? 'flex flex-col gap-1 min-w-0 max-w-full'
            : 'flex flex-col gap-1.5 min-w-0 max-w-full'
        }
      >
        {children}
      </div>
    </div>
  )
}

const IndentRail: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <WorkBlocksScroller maxHeight={TOOL_CALL_GROUP_MAX_HEIGHT_PX} variant="history" withRail>
    {children}
  </WorkBlocksScroller>
)

type ToggleItemFn = (input: {
  itemId: string
  standalone: boolean
  defaultExpanded: boolean
}) => void

const ToolCallRow: React.FC<{
  call: AgentToolCallRecord
  sessionId?: string | null
  cwd?: string
  standalone: boolean
  expanded: boolean
  onToggle: ToggleItemFn
  onCopyText?: (text: string) => Promise<void> | void
  loadToolCallDetail?: (
    sessionId: string,
    toolCallId: string
  ) => Promise<AgentToolCallDetailPayload | null>
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}> = ({
  call,
  sessionId,
  cwd,
  standalone,
  expanded,
  onToggle,
  onCopyText,
  loadToolCallDetail,
  onOpenFile,
  onOpenDiffInPane,
}) => {
  const { l } = useI18n()
  const [hydratedDetail, setHydratedDetail] = useState<AgentToolCallDetailPayload | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(false)
  useEffect(() => {
    setHydratedDetail(null)
    setLoadingDetail(false)
  }, [call.id, sessionId])
  useEffect(() => {
    if (!expanded || !call.detailDeferred || hydratedDetail || !sessionId || !loadToolCallDetail) {
      return
    }
    let cancelled = false
    setLoadingDetail(true)
    void loadToolCallDetail(sessionId, call.id)
      .then((res) => {
        if (cancelled) return
        if (res) setHydratedDetail(res)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingDetail(false)
      })
    return () => {
      cancelled = true
    }
  }, [expanded, call.detailDeferred, call.id, hydratedDetail, sessionId, loadToolCallDetail])
  const resolvedCall = useMemo<AgentToolCallRecord>(
    () =>
      hydratedDetail
        ? {
            ...call,
            args: hydratedDetail.args,
            ...(hydratedDetail.result !== undefined ? { result: hydratedDetail.result } : {}),
            ...(hydratedDetail.detail !== undefined ? { detail: hydratedDetail.detail } : {}),
            ...(hydratedDetail.error !== undefined ? { error: hydratedDetail.error } : {}),
            ...(hydratedDetail.truncated !== undefined
              ? { truncated: hydratedDetail.truncated }
              : {}),
            ...(hydratedDetail.progressMessages !== undefined
              ? { progressMessages: hydratedDetail.progressMessages }
              : {}),
            detailDeferred: false,
          }
        : call,
    [call, hydratedDetail]
  )
  const display = useMemo(() => formatToolCallDisplay(resolvedCall, cwd), [resolvedCall, cwd])
  const isRunning = call.status === 'running' || call.status === 'pending'
  const isError = call.status === 'error' || call.status === 'denied' || call.status === 'cancelled'
  const iconColor = isError
    ? 'var(--desk-danger)'
    : call.status === 'ok'
      ? 'var(--desk-text-secondary)'
      : 'var(--desk-accent)'

  const statusText =
    call.status === 'ok'
      ? call.durationMs !== undefined && call.durationMs > 0
        ? `${call.durationMs}ms`
        : ''
      : call.status === 'waiting-approval'
        ? l('待审批', 'Awaiting approval')
        : call.status === 'running'
          ? l('执行中', 'Running')
          : call.status === 'denied'
            ? l('已拒绝', 'Denied')
            : call.status === 'cancelled'
              ? l('已取消', 'Cancelled')
              : call.status === 'error'
                ? l('失败', 'Failed')
                : l('准备中', 'Pending')

  return (
    <ExpandableBadge
      icon={renderKindIcon(display.kind, iconColor)}
      label={localizeToolKindLabel(display.kind, display.displayName, l)}
      secondaryLabel={display.summary}
      trailing={statusText || undefined}
      expanded={expanded}
      isLoading={isRunning}
      isError={isError}
      onToggle={() => onToggle({ itemId: call.id, standalone, defaultExpanded: false })}
    >
      {call.detailDeferred && !hydratedDetail && loadingDetail ? (
        <div
          className="px-2.5 py-2 flex items-center gap-1.5 text-[length:var(--desk-fs-xs)]"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          <Loader2 size={11} className="animate-spin shrink-0" />
          <span>{l('加载工具详情…', 'Loading tool details…')}</span>
        </div>
      ) : (
        <ToolCallDetailsView
          call={resolvedCall}
          cwd={cwd}
          borderless
          onCopyText={onCopyText}
          onOpenFile={onOpenFile}
          onOpenDiffInPane={onOpenDiffInPane}
        />
      )}
    </ExpandableBadge>
  )
}

const ThoughtRow: React.FC<{
  itemId: string
  text: string
  active?: boolean
  standalone: boolean
  expanded: boolean
  onToggle: ToggleItemFn
  onCopyText?: (text: string) => Promise<void> | void
  onOpenFile?: (target: ChatFileLinkTarget) => void
}> = ({ itemId, text, active = false, standalone, expanded, onToggle, onCopyText, onOpenFile }) => {
  const { l } = useI18n()
  const preview = useMemo(() => (expanded ? undefined : firstLinePreview(text)), [expanded, text])
  const contentRef = useRef<HTMLDivElement>(null)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    if (active) {
      stickToBottomRef.current = true
    }
  }, [active])

  useEffect(() => {
    if (!active || !expanded || !stickToBottomRef.current) return
    const el = contentRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [active, expanded, text])

  const handleScroll = () => {
    const el = contentRef.current
    if (!el) return
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
  }

  if (!text.trim()) return null

  const maxHeightPx = active ? THOUGHT_ACTIVE_MAX_HEIGHT_PX : THOUGHT_MAX_HEIGHT_PX

  return (
    <ExpandableBadge
      icon={<Brain size={12} />}
      label={l('思考过程', 'Thought Process')}
      secondaryLabel={preview}
      expanded={expanded}
      isLoading={active}
      onToggle={() => onToggle({ itemId, standalone, defaultExpanded: false })}
    >
      <div
        ref={contentRef}
        onScroll={handleScroll}
        data-thought-content="true"
        data-thought-active={active ? 'true' : 'false'}
        className="desk-chat-selectable select-text cursor-text border-t px-3 py-2 leading-relaxed [overflow-wrap:anywhere] min-w-0 max-w-full overflow-y-auto overscroll-contain desk-reply-scroll"
        style={{
          maxHeight: `${maxHeightPx}px`,
          fontSize: 'var(--desk-fs-sm)',
          color: 'var(--desk-text-secondary)',
          borderColor: 'var(--desk-separator)',
        }}
      >
        <MarkdownMessage content={text} variant="compact" onCopyText={onCopyText} onOpenFile={onOpenFile} />
      </div>
    </ExpandableBadge>
  )
}

const SummaryCheckpoint: React.FC<{
  msg: AgentSessionMessage
  entryId?: string
  onCopyText?: (text: string) => Promise<void> | void
  onOpenFile?: (target: ChatFileLinkTarget) => void
}> = ({ msg, entryId, onCopyText, onOpenFile }) => {
  const { l } = useI18n()
  const [open, setOpen] = useState(false)
  return (
    <div
      data-conversation-entry-id={entryId ?? msg.id}
      className="my-1 w-full min-w-0 max-w-full"
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="select-none w-full flex items-center gap-2 text-[10.5px] py-1 cursor-pointer"
        style={{ color: 'var(--desk-text-secondary)' }}
      >
        <span className="flex-1 h-px" style={{ background: 'var(--desk-separator)' }} />
        <span>
          {open
            ? l('收起历史摘要检查点', 'Hide summary checkpoint')
            : l('已自动压缩较早对话（点击查看摘要）', 'Earlier messages compacted (click to view summary)')}
        </span>
        <span className="flex-1 h-px" style={{ background: 'var(--desk-separator)' }} />
      </button>
      {open && (
        <div
          className="desk-chat-selectable select-text cursor-text mt-1 p-2.5 rounded-lg text-[11px] [overflow-wrap:anywhere] min-w-0 max-w-full overflow-y-auto desk-reply-scroll"
          style={{
            maxHeight: `${SUMMARY_CHECKPOINT_MAX_HEIGHT_PX}px`,
            background: 'var(--desk-bg-control)',
            color: 'var(--desk-text-secondary)',
            border: '1px solid var(--desk-separator)',
          }}
        >
          <MarkdownMessage content={msg.content} variant="compact" onCopyText={onCopyText} onOpenFile={onOpenFile} />
        </div>
      )}
    </div>
  )
}

function getWorkRunScrollTrigger(blocks: readonly WorkBlock[]): string {
  const last = blocks[blocks.length - 1]
  if (!last) return '0'
  if (last.kind === 'thought') {
    return `${blocks.length}:th:${last.text.length}`
  }
  return `${blocks.length}:tc:${last.toolCall.id}:${last.toolCall.status}:${last.toolCall.progressMessages?.length ?? 0}`
}

const renderTimelineBlock = (
  block: AgentMessageBlock,
  cwd: string | undefined,
  opts: {
    sessionId?: string | null
    expansion: ConversationExpansionState
    onToggleItem: ToggleItemFn
    standalone: boolean
    activeThought?: boolean
    streamingText?: boolean
    onCopyText?: (text: string) => Promise<void> | void
    loadToolCallDetail?: (
      sessionId: string,
      toolCallId: string
    ) => Promise<AgentToolCallDetailPayload | null>
    onOpenFile?: (target: ChatFileLinkTarget) => void
    onOpenCodeInPane?: (info: { lang: string; code: string }) => void
    renderCodeBlock?: (ctx: MarkdownCodeBlockRenderContext) => React.ReactNode
    onOpenDiffInPane?: (info: {
      title: string
      filePath?: string
      unifiedDiff?: string
      before?: string
      after?: string
    }) => void
  }
) => {
  if (block.kind === 'thought') {
    const expanded = isItemExpanded(opts.expansion, block.id, false)
    return (
      <ThoughtRow
        key={block.id}
        itemId={block.id}
        text={block.text}
        active={opts.activeThought}
        standalone={opts.standalone}
        expanded={expanded}
        onToggle={opts.onToggleItem}
        onCopyText={opts.onCopyText}
        onOpenFile={opts.onOpenFile}
      />
    )
  }
  if (block.kind === 'tool-call') {
    const expanded = isItemExpanded(opts.expansion, block.toolCall.id, false)
    return (
      <ToolCallRow
        key={block.toolCall.id}
        call={block.toolCall}
        sessionId={opts.sessionId}
        cwd={cwd}
        standalone={opts.standalone}
        expanded={expanded}
        onToggle={opts.onToggleItem}
        onCopyText={opts.onCopyText}
        loadToolCallDetail={opts.loadToolCallDetail}
        onOpenFile={opts.onOpenFile}
        onOpenDiffInPane={opts.onOpenDiffInPane}
      />
    )
  }
  return (
    <div
      key={block.id}
      className="desk-chat-selectable select-text cursor-text w-full min-w-0 max-w-full px-3.5 py-2.5 rounded-xl"
      style={{
        background: 'var(--desk-bg-control)',
        border: '1px solid var(--desk-separator)',
      }}
    >
      <MarkdownMessage
        content={block.text}
        streaming={opts.streamingText}
        onCopyText={opts.onCopyText}
        renderCodeBlock={opts.renderCodeBlock}
        onOpenFile={opts.onOpenFile}
        onOpenCodeInPane={opts.onOpenCodeInPane}
      />
    </div>
  )
}

const ToolCallRunRow: React.FC<{
  run: Extract<TimelineRenderItem, { kind: 'work-run' }>
  sessionId?: string | null
  cwd?: string
  isLive: boolean
  lastLiveBlockIndex: number
  expansion: ConversationExpansionState
  onToggleItem: ToggleItemFn
  onToggleGroup: (groupId: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  loadToolCallDetail?: (
    sessionId: string,
    toolCallId: string
  ) => Promise<AgentToolCallDetailPayload | null>
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
  renderCodeBlock?: (ctx: MarkdownCodeBlockRenderContext) => React.ReactNode
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}> = ({
  run,
  sessionId,
  cwd,
  isLive,
  lastLiveBlockIndex,
  expansion,
  onToggleItem,
  onToggleGroup,
  onCopyText,
  loadToolCallDetail,
  onOpenFile,
  onOpenCodeInPane,
  renderCodeBlock,
  onOpenDiffInPane,
}) => {
  const { isZh } = useI18n()
  const summary = useMemo(
    () => (run.isGroup ? summarizeWorkBlocks(run.blocks, cwd) : null),
    [run.isGroup, run.blocks, cwd]
  )

  if (!run.isGroup) {
    const blk = run.blocks[0]
    const idx = run.indices[0]
    return renderTimelineBlock(blk, cwd, {
      sessionId,
      expansion,
      onToggleItem,
      standalone: true,
      activeThought: isLive && blk.kind === 'thought' && idx === lastLiveBlockIndex,
      onCopyText,
      loadToolCallDetail,
      onOpenFile,
      onOpenCodeInPane,
      renderCodeBlock,
      onOpenDiffInPane,
    })
  }

  const expanded = isGroupExpanded(expansion, run.id)
  const label = summary ? formatWorkSummaryLabel(summary, isZh) : ''
  const latestBlock = run.blocks[run.blocks.length - 1]
  const latestItemId = latestBlock ? getBlockDisclosureId(latestBlock) : undefined
  const hasExpandedEarlierItem = run.blocks
    .slice(0, -1)
    .some((blk) => isItemExpanded(expansion, getBlockDisclosureId(blk), false))

  return (
    <ExpandableBadge
      icon={<Wrench size={12} />}
      label={label}
      expanded={expanded}
      isLoading={run.isLoading}
      borderlessWhenExpanded
      dataAttr={{
        'data-tool-call-group': 'true',
        'data-tool-call-group-id': run.id,
      }}
      onToggle={() => onToggleGroup(run.id)}
    >
      <WorkBlocksScroller
        maxHeight={TOOL_CALL_GROUP_MAX_HEIGHT_PX}
        variant={isLive ? 'live' : 'history'}
        withRail
        autoScroll={isLive}
        latestItemId={latestItemId}
        hasExpandedEarlierItem={hasExpandedEarlierItem}
        scrollTrigger={isLive ? getWorkRunScrollTrigger(run.blocks) : undefined}
      >
        {run.blocks.map((blk, i) => {
          const origIdx = run.indices[i]
          return renderTimelineBlock(blk, cwd, {
            sessionId,
            expansion,
            onToggleItem,
            standalone: false,
            activeThought: isLive && blk.kind === 'thought' && origIdx === lastLiveBlockIndex,
            onCopyText,
            loadToolCallDetail,
            onOpenFile,
            onOpenCodeInPane,
            renderCodeBlock,
            onOpenDiffInPane,
          })
        })}
      </WorkBlocksScroller>
    </ExpandableBadge>
  )
}

const renderGroupedTimelineItems = (
  items: readonly TimelineRenderItem[],
  cwd: string | undefined,
  opts: {
    sessionId?: string | null
    isLive: boolean
    lastLiveBlockIndex: number
    expansion: ConversationExpansionState
    onToggleItem: ToggleItemFn
    onToggleGroup: (groupId: string) => void
    onCopyText?: (text: string) => Promise<void> | void
    loadToolCallDetail?: (
      sessionId: string,
      toolCallId: string
    ) => Promise<AgentToolCallDetailPayload | null>
    onOpenFile?: (target: ChatFileLinkTarget) => void
    onOpenCodeInPane?: (info: { lang: string; code: string }) => void
    renderCodeBlock?: (ctx: MarkdownCodeBlockRenderContext) => React.ReactNode
    onOpenDiffInPane?: (info: {
      title: string
      filePath?: string
      unifiedDiff?: string
      before?: string
      after?: string
    }) => void
  }
) =>
  items.map((item) => {
    if (item.kind === 'work-run') {
      return (
        <ToolCallRunRow
          key={item.id}
          run={item}
          sessionId={opts.sessionId}
          cwd={cwd}
          isLive={opts.isLive}
          lastLiveBlockIndex={opts.lastLiveBlockIndex}
          expansion={opts.expansion}
          onToggleItem={opts.onToggleItem}
          onToggleGroup={opts.onToggleGroup}
          onCopyText={opts.onCopyText}
          loadToolCallDetail={opts.loadToolCallDetail}
          onOpenFile={opts.onOpenFile}
          onOpenCodeInPane={opts.onOpenCodeInPane}
          renderCodeBlock={opts.renderCodeBlock}
          onOpenDiffInPane={opts.onOpenDiffInPane}
        />
      )
    }
    return renderTimelineBlock(item.block, cwd, {
      sessionId: opts.sessionId,
      expansion: opts.expansion,
      onToggleItem: opts.onToggleItem,
      standalone: false,
      streamingText: opts.isLive && item.index === opts.lastLiveBlockIndex,
      onCopyText: opts.onCopyText,
      loadToolCallDetail: opts.loadToolCallDetail,
      onOpenFile: opts.onOpenFile,
      onOpenCodeInPane: opts.onOpenCodeInPane,
      renderCodeBlock: opts.renderCodeBlock,
      onOpenDiffInPane: opts.onOpenDiffInPane,
    })
  })

export function isTurnExpansionEquivalent(
  prev: ConversationExpansionState,
  next: ConversationExpansionState,
  turn: ConversationTurn
): boolean {
  if (prev === next) return true
  const nextTurnExp = isTurnExpanded(next, turn.id)
  if (isTurnExpanded(prev, turn.id) !== nextTurnExp) return false
  const isFoldedWorkHidden =
    turn.workBlocks.length > 0 &&
    turn.finalReplyBlocks.length > 0 &&
    shouldFoldCompletedTurn(turn.workBlocks) &&
    !nextTurnExp
  const checkBlocks = (blocks: readonly AgentMessageBlock[]) => {
    for (let i = 0; i < blocks.length; i += 1) {
      const b = blocks[i]
      const id = b.kind === 'thought' ? b.id : b.kind === 'tool-call' ? b.toolCall.id : ''
      if (!id) continue
      if (isItemExpanded(prev, id, false) !== isItemExpanded(next, id, false)) return false
      if (isGroupExpanded(prev, id) !== isGroupExpanded(next, id)) return false
    }
    return true
  }
  if (!isFoldedWorkHidden && !checkBlocks(turn.workBlocks)) return false
  if (!checkBlocks(turn.trailingBlocks)) return false
  return true
}

interface TurnViewProps {
  turn: ConversationTurn
  activeSessionId?: string | null
  cwd?: string
  expansion: ConversationExpansionState
  onToggleItem: ToggleItemFn
  onToggleGroup: (groupId: string) => void
  onToggleTurn: (turnId: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  getCachedAttachmentUrl?: (sessionId: string, attachmentId: string) => string | undefined
  loadAttachmentUrl?: (sessionId: string, attachmentId: string) => Promise<string | null>
  loadToolCallDetail?: (
    sessionId: string,
    toolCallId: string
  ) => Promise<AgentToolCallDetailPayload | null>
  onPreviewImage?: (img: ConversationImagePreviewItem) => void
  turnActions?: AgentTurnActionsAvailability
  turnActionsDisabled?: boolean
  isForkingTurn?: boolean
  isRewindingTurn?: boolean
  onForkTurn?: (userMessageId: string) => void
  onRegenerateTurn?: (userMessageId: string) => void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}

const TurnViewInner: React.FC<TurnViewProps> = ({
  turn,
  activeSessionId,
  cwd,
  expansion,
  onToggleItem,
  onToggleGroup,
  onToggleTurn,
  onCopyText,
  getCachedAttachmentUrl,
  loadAttachmentUrl,
  loadToolCallDetail,
  onPreviewImage,
  turnActions,
  turnActionsDisabled,
  isForkingTurn,
  isRewindingTurn,
  onForkTurn,
  onRegenerateTurn,
  onOpenFile,
  onOpenCodeInPane,
  onOpenDiffInPane,
}) => {
  const { l, t, isZh, formatTime } = useI18n()
  const renderCodeBlock = useChatMermaidCodeBlockRenderer(onCopyText, onOpenCodeInPane)
  const formatShortTime = (ts: number) => {
    try {
      return formatTime(ts, { hour: '2-digit', minute: '2-digit', hour12: false })
    } catch {
      return ''
    }
  }
  const hasWork = turn.workBlocks.length > 0
  const hasFinal = turn.finalReplyBlocks.length > 0
  const foldCompletedTurn = useMemo(
    () => (hasWork && hasFinal ? shouldFoldCompletedTurn(turn.workBlocks) : false),
    [hasWork, hasFinal, turn.workBlocks]
  )
  const workSummary = useMemo(
    () => (hasWork && hasFinal && foldCompletedTurn ? summarizeWorkBlocks(turn.workBlocks, cwd) : null),
    [hasWork, hasFinal, foldCompletedTurn, turn.workBlocks, cwd]
  )
  const unfinalizedWorkItems = useMemo(
    () => (hasWork && !hasFinal ? groupWorkBlockRuns(turn.workBlocks, { isLive: false }) : []),
    [hasWork, hasFinal, turn.workBlocks]
  )
  const trailingItems = useMemo(
    () =>
      turn.trailingBlocks.length > 0
        ? groupWorkBlockRuns(turn.trailingBlocks, { isLive: false })
        : [],
    [turn.trailingBlocks]
  )
  const loneThoughtBlock =
    hasWork && hasFinal && !foldCompletedTurn
      ? turn.workBlocks.find((b) => b.kind === 'thought' && b.text.trim().length > 0)
      : undefined
  const turnExpanded = isTurnExpanded(expansion, turn.id)
  const userMsg = turn.userMessage
  const canForkTurn = Boolean(userMsg && turnActions?.canFork && onForkTurn)
  const canRegenerateTurn = Boolean(userMsg && turnActions?.canRewind && onRegenerateTurn)
  const isForkingThis = Boolean(isForkingTurn)
  const isRewindingThis = Boolean(isRewindingTurn)
  const actionDisabled = Boolean(turnActionsDisabled)
  const renderTurnActionButtons = () =>
    userMsg && (canForkTurn || canRegenerateTurn) ? (
      <>
        {canRegenerateTurn && (
          <button
            type="button"
            data-turn-regenerate-btn="true"
            data-user-message-id={userMsg.id}
            disabled={actionDisabled}
            onClick={() => onRegenerateTurn?.(userMsg.id)}
            title={l('从此处重新生成', 'Regenerate from here')}
            aria-label={l('从此处重新生成', 'Regenerate from here')}
            className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md transition-colors hover:bg-[var(--desk-bg-hover)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            {isRewindingThis ? (
              <Loader2 size={12} className="animate-spin shrink-0" />
            ) : (
              <RotateCcw size={12} className="shrink-0" />
            )}
            <span>{l('重新生成', 'Regenerate')}</span>
          </button>
        )}
        {canForkTurn && (
          <button
            type="button"
            data-turn-fork-btn="true"
            data-user-message-id={userMsg.id}
            disabled={actionDisabled}
            onClick={() => onForkTurn?.(userMsg.id)}
            title={l('从此处创建分支（新页签）', 'Fork from here (new tab)')}
            aria-label={l('从此处创建分支', 'Fork from here')}
            className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md transition-colors hover:bg-[var(--desk-bg-hover)] disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
          >
            {isForkingThis ? (
              <Loader2 size={12} className="animate-spin shrink-0" />
            ) : (
              <GitBranch size={12} className="shrink-0" />
            )}
          </button>
        )}
      </>
    ) : null

  return (
    <div
      data-conversation-entry-id={turn.id}
      className="w-full min-w-0 max-w-full flex flex-col gap-2"
    >
      {userMsg && (
        <div className="w-full min-w-0 max-w-full flex flex-col items-end gap-1">
          <div
            className="select-none flex items-center gap-1.5"
            style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
          >
            <span>{l('你', 'You')}</span>
            {userMsg.provenance &&
              (userMsg.provenance.senderKind !== 'user' ||
                userMsg.provenance.senderId === 'notification-action' ||
                userMsg.provenance.senderId.startsWith('notification:')) && (
                <span className="desk-chip h-4 px-1.5 text-[9.5px]">
                  {userMsg.provenance.senderKind === 'router'
                    ? l('来自路由 · {sender}', 'From router · {sender}', {
                        sender: userMsg.provenance.senderLabel || userMsg.provenance.senderId,
                      })
                    : userMsg.provenance.senderKind === 'trigger'
                      ? l('来自触发器 · {sender}', 'From trigger · {sender}', {
                          sender: userMsg.provenance.senderLabel || userMsg.provenance.senderId,
                        })
                      : userMsg.provenance.senderKind === 'user'
                        ? l('来自通知 · {sender}', 'From notification · {sender}', {
                            sender:
                              userMsg.provenance.senderLabel ||
                              l('桌面通知快捷动作', 'Notification action'),
                          })
                        : l('来自插件 · {sender}', 'From plugin · {sender}', {
                            sender: userMsg.provenance.senderLabel || userMsg.provenance.senderId,
                          })}
                </span>
              )}
            <span>{formatShortTime(userMsg.createdAt)}</span>
          </div>
          <UserMessageAttachments
            sessionId={activeSessionId}
            attachments={userMsg.attachments}
            getCachedAttachmentUrl={getCachedAttachmentUrl}
            loadAttachmentUrl={loadAttachmentUrl}
            onPreviewImage={onPreviewImage}
          />
          {userMsg.content.trim().length > 0 && (
            <div
              className="desk-user-bubble desk-chat-selectable select-text cursor-text max-w-[82%] min-w-0 px-3.5 py-2 rounded-2xl rounded-tr-sm leading-relaxed [overflow-wrap:anywhere]"
              style={{
                fontSize: 'var(--desk-fs-base)',
                background: 'var(--desk-accent)',
                color: 'var(--desk-text-on-accent)',
              }}
            >
              <MarkdownMessage content={userMsg.content} variant="user" onCopyText={onCopyText} />
            </div>
          )}
          {userMsg.content.trim().length > 0 && (
            <div
              className="select-none flex items-center justify-end gap-1.5 px-1"
              style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
            >
              <CopyIconButton
                text={userMsg.content}
                label={l('复制用户消息', 'Copy user message')}
                buttonText={t('common.copy')}
                onCopyText={onCopyText}
              />
            </div>
          )}
        </div>
      )}

      {(hasWork || hasFinal || trailingItems.length > 0) && (
        <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
          {/* 工作记录（思考、工具调用、中间输出）始终在最终回复上方 */}
          {hasWork && hasFinal && !foldCompletedTurn && loneThoughtBlock &&
            renderTimelineBlock(loneThoughtBlock, cwd, {
              sessionId: activeSessionId,
              expansion,
              onToggleItem,
              standalone: true,
              onCopyText,
              loadToolCallDetail,
              onOpenFile,
              onOpenCodeInPane,
              renderCodeBlock,
              onOpenDiffInPane,
            })}

          {hasWork && hasFinal && foldCompletedTurn && workSummary && (
            <ExpandableBadge
              icon={<ListChecks size={12} />}
              label={formatWorkSummaryLabel(workSummary, isZh)}
              expanded={turnExpanded}
              borderlessWhenExpanded
              dataAttr={{
                'data-turn-summary': 'true',
                'data-turn-id': turn.id,
              }}
              onToggle={() => onToggleTurn(turn.id)}
            >
              <IndentRail>
                {turn.workBlocks.map((b) =>
                  renderTimelineBlock(b, cwd, {
                    sessionId: activeSessionId,
                    expansion,
                    onToggleItem,
                    standalone: false,
                    onCopyText,
                    loadToolCallDetail,
                    onOpenFile,
                    onOpenCodeInPane,
                    renderCodeBlock,
                    onOpenDiffInPane,
                  })
                )}
              </IndentRail>
            </ExpandableBadge>
          )}

          {hasWork && !hasFinal && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
              {renderGroupedTimelineItems(unfinalizedWorkItems, cwd, {
                sessionId: activeSessionId,
                isLive: false,
                lastLiveBlockIndex: -1,
                expansion,
                onToggleItem,
                onToggleGroup,
                onCopyText,
                loadToolCallDetail,
                onOpenFile,
                onOpenCodeInPane,
                renderCodeBlock,
                onOpenDiffInPane,
              })}
            </div>
          )}

          {hasFinal && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1">
              <div
                className="desk-chat-selectable select-text cursor-text w-full min-w-0 max-w-full px-3.5 py-2.5 rounded-xl flex flex-col gap-2"
                style={{
                  background: 'var(--desk-bg-control)',
                  border: '1px solid var(--desk-separator)',
                }}
              >
                {turn.finalReplyBlocks.map((b) => (
                  <MarkdownMessage
                    key={b.id}
                    content={b.text}
                    onCopyText={onCopyText}
                    renderCodeBlock={renderCodeBlock}
                    onOpenFile={onOpenFile}
                    onOpenCodeInPane={onOpenCodeInPane}
                  />
                ))}
              </div>
              {(turn.assistantMeta ||
                turn.copyText.trim().length > 0 ||
                canForkTurn ||
                canRegenerateTurn) && (
                <div
                  className="select-none flex items-center gap-1.5 px-1"
                  style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                >
                  {turn.copyText.trim().length > 0 && (
                    <CopyIconButton
                      text={turn.copyText}
                      label={l('复制最终回复', 'Copy final reply')}
                      buttonText={t('common.copy')}
                      onCopyText={onCopyText}
                    />
                  )}
                  {renderTurnActionButtons()}
                  {turn.assistantMeta && (
                    <>
                      <span>
                        {turn.assistantMeta.model
                          ? formatAcpModelDisplay(turn.assistantMeta.model)
                          : turn.assistantMeta.runtimeId || l('智体', 'Agent')}
                      </span>
                      <span>·</span>
                      <span>{formatShortTime(turn.assistantMeta.createdAt)}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {trailingItems.length > 0 && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
              {renderGroupedTimelineItems(trailingItems, cwd, {
                sessionId: activeSessionId,
                isLive: false,
                lastLiveBlockIndex: -1,
                expansion,
                onToggleItem,
                onToggleGroup,
                onCopyText,
                loadToolCallDetail,
                onOpenFile,
                onOpenCodeInPane,
                renderCodeBlock,
                onOpenDiffInPane,
              })}
            </div>
          )}
        </div>
      )}

      {!hasFinal && (canForkTurn || canRegenerateTurn) && (
        <div
          className="select-none flex items-center gap-1.5 px-1"
          style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
        >
          {renderTurnActionButtons()}
        </div>
      )}
    </div>
  )
}

function areTurnViewPropsEqual(prev: TurnViewProps, next: TurnViewProps): boolean {
  if (prev.turn !== next.turn) return false
  if (prev.activeSessionId !== next.activeSessionId) return false
  if (prev.cwd !== next.cwd) return false
  if (prev.turnActionsDisabled !== next.turnActionsDisabled) return false
  if (prev.isForkingTurn !== next.isForkingTurn) return false
  if (prev.isRewindingTurn !== next.isRewindingTurn) return false
  if (prev.turnActions !== next.turnActions) {
    if (
      !prev.turnActions ||
      !next.turnActions ||
      prev.turnActions.canFork !== next.turnActions.canFork ||
      prev.turnActions.canRewind !== next.turnActions.canRewind
    ) {
      return false
    }
  }
  if (
    prev.onToggleItem !== next.onToggleItem ||
    prev.onToggleGroup !== next.onToggleGroup ||
    prev.onToggleTurn !== next.onToggleTurn ||
    prev.onCopyText !== next.onCopyText ||
    prev.getCachedAttachmentUrl !== next.getCachedAttachmentUrl ||
    prev.loadAttachmentUrl !== next.loadAttachmentUrl ||
    prev.loadToolCallDetail !== next.loadToolCallDetail ||
    prev.onPreviewImage !== next.onPreviewImage ||
    prev.onForkTurn !== next.onForkTurn ||
    prev.onRegenerateTurn !== next.onRegenerateTurn ||
    prev.onOpenFile !== next.onOpenFile ||
    prev.onOpenCodeInPane !== next.onOpenCodeInPane ||
    prev.onOpenDiffInPane !== next.onOpenDiffInPane
  ) {
    return false
  }
  return isTurnExpansionEquivalent(prev.expansion, next.expansion, next.turn)
}

const TurnView = React.memo(TurnViewInner, areTurnViewPropsEqual)

const LiveDraftView: React.FC<{
  draft: StreamingDraft
  cwd?: string
  expansion: ConversationExpansionState
  onToggleItem: ToggleItemFn
  onToggleGroup: (groupId: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}> = ({ draft, cwd, expansion, onToggleItem, onToggleGroup, onCopyText, onOpenFile, onOpenCodeInPane, onOpenDiffInPane }) => {
  const { l } = useI18n()
  const renderCodeBlock = useChatMermaidCodeBlockRenderer(onCopyText, onOpenCodeInPane)
  const lastIdx = draft.blocks.length - 1
  const items = useMemo(
    () => groupWorkBlockRuns(draft.blocks, { isLive: true }),
    [draft.blocks]
  )

  return (
    <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
      {renderGroupedTimelineItems(items, cwd, {
        isLive: true,
        lastLiveBlockIndex: lastIdx,
        expansion,
        onToggleItem,
        onToggleGroup,
        onCopyText,
        onOpenFile,
        onOpenCodeInPane,
        renderCodeBlock,
        onOpenDiffInPane,
      })}
      <div
        className="select-none flex items-center gap-1.5 px-1 text-[11px]"
        style={{ color: 'var(--desk-accent)' }}
      >
        <Loader2 size={11} className="animate-spin shrink-0" />
        <span>
          {l('{runtimeId} 正在输出...', '{runtimeId} is responding...', {
            runtimeId: draft.runtimeId,
          })}
        </span>
        <LiveElapsed startedAt={draft.startedAt} />
      </div>
    </div>
  )
}

const ErrorRow: React.FC<{
  msg: AgentSessionMessage
  entryId?: string
  retryPrompt?: string
  onRetryPrompt?: (prompt: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  onFallbackToBuiltin: () => void
}> = ({ msg, entryId, retryPrompt, onRetryPrompt, onCopyText, onFallbackToBuiltin }) => {
  const { l, t, formatTime } = useI18n()
  const formatShortTime = (ts: number) => {
    try {
      return formatTime(ts, { hour: '2-digit', minute: '2-digit', hour12: false })
    } catch {
      return ''
    }
  }
  return (
  <div
    data-conversation-entry-id={entryId ?? msg.id}
    className="p-3 rounded-xl flex flex-col gap-2 min-w-0 max-w-full"
    style={{
      fontSize: 'var(--desk-fs-sm)',
      background: 'var(--desk-danger-soft)',
      border: '1px solid var(--desk-danger)',
    }}
  >
    <div className="flex items-start gap-2 min-w-0">
      <AlertTriangle
        size={15}
        style={{ color: 'var(--desk-danger)' }}
        className="shrink-0 mt-0.5"
      />
      <div className="desk-chat-selectable select-text cursor-text min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed">
        {msg.content}
      </div>
    </div>
    <div
      className="select-none flex items-center justify-between gap-2 flex-wrap pl-6"
      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
    >
      <div className="flex items-center gap-1.5">
        {msg.runtimeId && <span>{msg.runtimeId}</span>}
        {msg.runtimeId && <span>·</span>}
        <span>{formatShortTime(msg.createdAt)}</span>
      </div>
      <div className="flex items-center gap-1.5">
        <CopyIconButton
          text={msg.content}
          label={l('复制错误', 'Copy error')}
          buttonText={l('复制错误', 'Copy error')}
          onCopyText={onCopyText}
        />
        {retryPrompt && onRetryPrompt && (
          <button
            type="button"
            onClick={() => onRetryPrompt(retryPrompt)}
            className="desk-btn desk-btn-sm desk-pressable inline-flex items-center gap-1"
          >
            <RotateCcw size={11} />
            <span>{t('common.retry')}</span>
          </button>
        )}
        {msg.fallbackRuntimeId === 'builtin' && (
          <button
            type="button"
            onClick={onFallbackToBuiltin}
            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
          >
            {l('切回内置智体 (builtin)', 'Switch back to built-in agent (builtin)')}
          </button>
        )}
      </div>
    </div>
  </div>
  )
}

const PendingUserBubble: React.FC<{
  pending: PendingUserMessage
  onCopyText?: (text: string) => Promise<void> | void
  onPreviewImage?: (img: ConversationImagePreviewItem) => void
}> = ({ pending, onCopyText, onPreviewImage }) => {
  const { l, t, formatTime } = useI18n()
  const formatShortTime = (ts: number) => {
    try {
      return formatTime(ts, { hour: '2-digit', minute: '2-digit', hour12: false })
    } catch {
      return ''
    }
  }
  return (
  <div className="w-full min-w-0 max-w-full flex flex-col items-end gap-1 opacity-90">
    <div
      className="select-none flex items-center gap-1.5"
      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
    >
      <span>{l('你', 'You')}</span>
      <span>{formatShortTime(pending.createdAt)}</span>
    </div>
    <UserMessageAttachments previews={pending.attachments} onPreviewImage={onPreviewImage} />
    {pending.content.trim().length > 0 && (
      <div
        className="desk-user-bubble desk-chat-selectable select-text cursor-text max-w-[82%] min-w-0 px-3.5 py-2 rounded-2xl rounded-tr-sm leading-relaxed [overflow-wrap:anywhere]"
        style={{
          fontSize: 'var(--desk-fs-base)',
          background: 'var(--desk-accent)',
          color: 'var(--desk-text-on-accent)',
        }}
      >
        <MarkdownMessage content={pending.content} variant="user" onCopyText={onCopyText} />
      </div>
    )}
    {pending.content.trim().length > 0 && (
      <div
        className="select-none flex items-center justify-end gap-1.5 px-1"
        style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
      >
        <CopyIconButton
          text={pending.content}
          label={l('复制用户消息', 'Copy user message')}
          buttonText={t('common.copy')}
          onCopyText={onCopyText}
        />
      </div>
    )}
  </div>
  )
}

function readAnchorOffsetPx(
  contentEl: HTMLElement,
  containerEl: HTMLElement,
  anchorEntryId: string
): number | null {
  const containerTop = containerEl.getBoundingClientRect().top
  for (let i = 0; i < contentEl.children.length; i++) {
    const child = contentEl.children[i]
    if (child.getAttribute('data-conversation-entry-id') === anchorEntryId) {
      return child.getBoundingClientRect().top - containerTop
    }
  }
  return null
}

const ConversationStreamInner: React.FC<ConversationStreamProps> = ({
  isActive = true,
  activeSessionId,
  messagesSessionId,
  messages,
  draft,
  pendingUserMessage,
  workspaceCwd,
  starterPrompts,
  onSelectStarterPrompt,
  onRetryPrompt,
  onCopyText,
  getCachedAttachmentUrl,
  loadAttachmentUrl,
  loadToolCallDetail,
  onPreviewImage,
  errorBanner,
  onDismissError,
  onFallbackToBuiltin,
  scrollEndRef,
  scrollSnapshotsRef: externalScrollSnapshotsRef,
  hasOlderMessages,
  olderEntryCount,
  loadingOlderMessages,
  onLoadOlderMessages,
  initialExpandedIds,
  turnActionsByUserMessageId,
  turnActionsDisabled,
  forkingUserMessageId,
  rewindingUserMessageId,
  onForkTurn,
  onRegenerateTurn,
  onOpenFile,
  onOpenCodeInPane,
  onOpenDiffInPane,
}) => {
  const { l } = useI18n()
  const prevEntriesRef = useRef<ConversationEntry[]>([])
  const entries = useMemo(() => {
    const built = buildConversationTurns(messages)
    const next = stabilizeConversationEntries(prevEntriesRef.current, built)
    prevEntriesRef.current = next
    return next
  }, [messages])
  const effectiveSessionId = messagesSessionId !== undefined ? messagesSessionId : activeSessionId
  const sessionKey = effectiveSessionId ?? '__none__'
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const internalScrollSnapshotsRef = useRef<Map<string, SessionScrollSnapshot>>(new Map())
  const activeSnapshotsRef = externalScrollSnapshotsRef ?? internalScrollSnapshotsRef
  const isActiveRef = useRef(isActive)
  isActiveRef.current = isActive
  const effectiveSessionIdRef = useRef<string | null | undefined>(effectiveSessionId)
  effectiveSessionIdRef.current = effectiveSessionId
  const sessionKeyRef = useRef(sessionKey)
  sessionKeyRef.current = sessionKey
  const initialExpandedIdsRef = useRef(initialExpandedIds)
  initialExpandedIdsRef.current = initialExpandedIds
  const isAtBottomRef = useRef(true)
  const prevScrollTopRef = useRef(0)
  const expectedScrollTopRef = useRef<number | null>(null)
  const pendingRestoreRef = useRef<{
    sessionId: string
    snapshot: SessionScrollSnapshot
    expiresAt: number
  } | null>(null)
  const pendingPrependRef = useRef<{
    anchorEntryId: string | null
    prevAnchorOffsetPx: number | null
    prevScrollTop: number
    prevScrollHeight: number
    source: 'scroll' | 'wheel' | 'button'
  } | null>(null)
  const lastLoadSourceRef = useRef<'scroll' | 'wheel' | 'button'>('scroll')
  const committedSessionKeyRef = useRef<string | null>(null)
  const committedFirstEntryIdRef = useRef<string | null>(null)
  const smoothScrollingToBottomRef = useRef(false)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)
  const [visibleStartBySession, setVisibleStartBySession] = useState<Record<string, number>>({})
  const defaultVisibleStart = useMemo(
    () =>
      computeInitialVisibleStartIndex(
        entries,
        effectiveSessionId ? activeSnapshotsRef.current.get(effectiveSessionId) : undefined
      ),
    [entries, effectiveSessionId, activeSnapshotsRef]
  )
  const rawVisibleStart = visibleStartBySession[sessionKey] ?? defaultVisibleStart
  const effectiveVisibleStart =
    entries.length <= INITIAL_VISIBLE_ENTRIES
      ? 0
      : Math.max(0, Math.min(rawVisibleStart, entries.length - INITIAL_VISIBLE_ENTRIES))
  const visibleEntries = useMemo(
    () => (effectiveVisibleStart > 0 ? entries.slice(effectiveVisibleStart) : entries),
    [entries, effectiveVisibleStart]
  )
  const firstVisibleEntryId = visibleEntries[0]?.id ?? null
  const localHiddenEarlierCount = effectiveVisibleStart
  const remoteOlderCount = hasOlderMessages ? Math.max(0, olderEntryCount ?? 0) : 0
  const hasAnyEarlier = localHiddenEarlierCount > 0 || Boolean(hasOlderMessages)
  const totalRemainingEarlierCount = localHiddenEarlierCount + remoteOlderCount
  const hasExactRemainingCount =
    localHiddenEarlierCount > 0 ||
    (Boolean(hasOlderMessages) && typeof olderEntryCount === 'number' && olderEntryCount > 0)

  const localHiddenEarlierCountRef = useRef(localHiddenEarlierCount)
  localHiddenEarlierCountRef.current = localHiddenEarlierCount
  const hasOlderMessagesRef = useRef(Boolean(hasOlderMessages))
  hasOlderMessagesRef.current = Boolean(hasOlderMessages)
  const hasAnyEarlierRef = useRef(hasAnyEarlier)
  hasAnyEarlierRef.current = hasAnyEarlier
  const loadingOlderRef = useRef(Boolean(loadingOlderMessages))
  loadingOlderRef.current = Boolean(loadingOlderMessages)
  const onLoadOlderMessagesRef = useRef(onLoadOlderMessages)
  onLoadOlderMessagesRef.current = onLoadOlderMessages
  const visibleEntriesRef = useRef(visibleEntries)
  visibleEntriesRef.current = visibleEntries
  const effectiveVisibleStartRef = useRef(effectiveVisibleStart)
  effectiveVisibleStartRef.current = effectiveVisibleStart

  // Pre-commit anchor capture when remote older messages are prepended asynchronously
  if (
    !pendingPrependRef.current &&
    committedSessionKeyRef.current === sessionKey &&
    committedFirstEntryIdRef.current !== null &&
    firstVisibleEntryId !== null &&
    firstVisibleEntryId !== committedFirstEntryIdRef.current &&
    visibleEntries.some((e) => e.id === committedFirstEntryIdRef.current)
  ) {
    const el = scrollContainerRef.current
    const contentEl = contentRef.current
    if (el && el.clientHeight > 0) {
      pendingPrependRef.current = {
        anchorEntryId: committedFirstEntryIdRef.current,
        prevAnchorOffsetPx: contentEl
          ? readAnchorOffsetPx(contentEl, el, committedFirstEntryIdRef.current)
          : null,
        prevScrollTop: el.scrollTop,
        prevScrollHeight: el.scrollHeight,
        source: lastLoadSourceRef.current,
      }
    }
  }

  useIsomorphicLayoutEffect(() => {
    if (entries.length === 0) return
    setVisibleStartBySession((prevMap) => {
      if (prevMap[sessionKey] !== undefined) return prevMap
      const nextMap = { ...prevMap, [sessionKey]: defaultVisibleStart }
      const keys = Object.keys(nextMap)
      if (keys.length > MAX_SAVED_SESSION_SCROLL_STATES) {
        for (const k of keys.slice(0, keys.length - MAX_SAVED_SESSION_SCROLL_STATES)) {
          if (k !== sessionKey) delete nextMap[k]
        }
      }
      return nextMap
    })
  }, [sessionKey, entries.length, defaultVisibleStart])
  const [expansionBySession, setExpansionBySession] = useState<
    Record<string, ConversationExpansionState>
  >(() => ({ [sessionKey]: createExpansionState(initialExpandedIds) }))
  const expansion = useMemo(
    () => expansionBySession[sessionKey] ?? createExpansionState(initialExpandedIds),
    [expansionBySession, sessionKey, initialExpandedIds]
  )
  const expansionRef = useRef(expansion)
  expansionRef.current = expansion
  const prevSessionIdRef = useRef(effectiveSessionId)
  const prevDraftIdsRef = useRef<string[]>([])

  const updateExpansionForCurrentSession = useCallback(
    (updater: (prev: ConversationExpansionState) => ConversationExpansionState) => {
      setExpansionBySession((prevMap) => {
        const curKey = sessionKeyRef.current
        const curState = prevMap[curKey] ?? createExpansionState(initialExpandedIdsRef.current)
        const nextState = updater(curState)
        if (nextState === curState) return prevMap
        const nextMap = { ...prevMap, [curKey]: nextState }
        const keys = Object.keys(nextMap)
        if (keys.length > MAX_SAVED_SESSION_SCROLL_STATES) {
          for (const k of keys.slice(0, keys.length - MAX_SAVED_SESSION_SCROLL_STATES)) {
            if (k !== curKey) delete nextMap[k]
          }
        }
        return nextMap
      })
    },
    []
  )

  useEffect(() => {
    if (prevSessionIdRef.current === effectiveSessionId) return
    prevSessionIdRef.current = effectiveSessionId
    prevDraftIdsRef.current = []
  }, [effectiveSessionId])

  // Paseo `unfoldedHostIds`: keep a completed turn expanded if the user had any disclosure open
  // inside it while it was streaming.
  useIsomorphicLayoutEffect(() => {
    // 正在流式输出期间（draft !== null）无需遍历和克隆全部历史轮次数组
    const { nextPendingDraftIds, turnIdToExpand } = resolveDraftTurnContinuity({
      draftBlocks: draft ? draft.blocks : null,
      pendingDraftIds: prevDraftIdsRef.current,
      expansion: expansionRef.current,
      turns: draft
        ? []
        : entries
            .filter((entry): entry is ConversationTurn => entry.entryKind === 'turn')
            .map((entry) => ({
              id: entry.id,
              blocks: [...entry.workBlocks, ...entry.trailingBlocks],
            })),
    })
    prevDraftIdsRef.current = nextPendingDraftIds
    if (!turnIdToExpand) return
    updateExpansionForCurrentSession((prev) =>
      isTurnExpanded(prev, turnIdToExpand) ? prev : toggleTurnExpanded(prev, turnIdToExpand)
    )
  }, [draft, entries, updateExpansionForCurrentSession])

  const handleToggleItem = useCallback<ToggleItemFn>(
    (input) => {
      updateExpansionForCurrentSession((prev) => toggleItemExpanded(prev, input))
    },
    [updateExpansionForCurrentSession]
  )

  const handleToggleGroup = useCallback(
    (groupId: string) => {
      updateExpansionForCurrentSession((prev) => toggleGroupExpanded(prev, groupId))
    },
    [updateExpansionForCurrentSession]
  )

  const handleToggleTurn = useCallback(
    (turnId: string) => {
      updateExpansionForCurrentSession((prev) => toggleTurnExpanded(prev, turnId))
    },
    [updateExpansionForCurrentSession]
  )

  const showPendingUser = useMemo(() => {
    if (!pendingUserMessage) return false
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (!lastUser) return true
    const sameText = lastUser.content.trim() === pendingUserMessage.content.trim()
    const pendingAttIds = (pendingUserMessage.attachments ?? []).map((a) => a.id)
    const lastAttIds = (lastUser.attachments ?? []).map((a) => a.id)
    const sameAttachments =
      pendingAttIds.length === lastAttIds.length &&
      pendingAttIds.every((id) => lastAttIds.includes(id))
    if (
      sameText &&
      sameAttachments &&
      lastUser.createdAt >= pendingUserMessage.createdAt - 5000
    ) {
      return false
    }
    return true
  }, [messages, pendingUserMessage])

  const readEntryViewportRects = useCallback((contentEl: HTMLElement): EntryViewportRect[] => {
    const rects: EntryViewportRect[] = []
    for (let i = 0; i < contentEl.children.length; i++) {
      const child = contentEl.children[i]
      const id = child.getAttribute('data-conversation-entry-id')
      if (!id) continue
      const r = child.getBoundingClientRect()
      rects.push({ id, top: r.top, bottom: r.bottom })
    }
    return rects
  }, [])

  const applyScrollSnapshot = useCallback(
    (snapshot: SessionScrollSnapshot | undefined) => {
      const el = scrollContainerRef.current
      if (!isActiveRef.current || !el || el.clientHeight <= 0) return
      const contentEl = contentRef.current
      const anchorOffset =
        snapshot && !snapshot.pinnedToBottom && snapshot.anchorEntryId && contentEl
          ? readAnchorOffsetPx(contentEl, el, snapshot.anchorEntryId)
          : null
      const { targetScrollTop, pinnedToBottom } = computeRestoredScrollTop(
        snapshot,
        {
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        },
        anchorOffset
      )
      if (Math.abs(el.scrollTop - targetScrollTop) > 1) {
        el.scrollTop = targetScrollTop
        expectedScrollTopRef.current = el.scrollTop
      }
      prevScrollTopRef.current = el.scrollTop
      isAtBottomRef.current = pinnedToBottom
      setShowScrollToBottom(!pinnedToBottom)
    },
    []
  )

  const cancelPendingRestore = useCallback(() => {
    pendingRestoreRef.current = null
    smoothScrollingToBottomRef.current = false
    expectedScrollTopRef.current = null
  }, [])

  const triggerLoadEarlier = useCallback((source: 'scroll' | 'wheel' | 'button') => {
    if (!hasAnyEarlierRef.current || pendingPrependRef.current || loadingOlderRef.current) return
    pendingRestoreRef.current = null
    smoothScrollingToBottomRef.current = false
    isAtBottomRef.current = false
    lastLoadSourceRef.current = source

    const curKey = sessionKeyRef.current
    if (localHiddenEarlierCountRef.current > 0) {
      const el = scrollContainerRef.current
      const contentEl = contentRef.current
      if (el && el.clientHeight > 0) {
        const anchorEntryId = visibleEntriesRef.current[0]?.id ?? null
        const prevAnchorOffsetPx =
          anchorEntryId && contentEl ? readAnchorOffsetPx(contentEl, el, anchorEntryId) : null
        pendingPrependRef.current = {
          anchorEntryId,
          prevAnchorOffsetPx,
          prevScrollTop: el.scrollTop,
          prevScrollHeight: el.scrollHeight,
          source,
        }
      }
      const nextStart = computeExpandedVisibleStartIndex(effectiveVisibleStartRef.current)
      setVisibleStartBySession((prevMap) => {
        if (prevMap[curKey] === nextStart) return prevMap
        const nextMap = { ...prevMap, [curKey]: nextStart }
        const keys = Object.keys(nextMap)
        if (keys.length > MAX_SAVED_SESSION_SCROLL_STATES) {
          for (const k of keys.slice(0, keys.length - MAX_SAVED_SESSION_SCROLL_STATES)) {
            if (k !== curKey) delete nextMap[k]
          }
        }
        return nextMap
      })
      return
    }

    if (
      hasOlderMessagesRef.current &&
      onLoadOlderMessagesRef.current &&
      effectiveSessionIdRef.current
    ) {
      setVisibleStartBySession((prevMap) => {
        if (prevMap[curKey] === 0) return prevMap
        return { ...prevMap, [curKey]: 0 }
      })
      void onLoadOlderMessagesRef.current(effectiveSessionIdRef.current)
    }
  }, [])

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollContainerRef.current
    pendingRestoreRef.current = null
    isAtBottomRef.current = true
    setShowScrollToBottom(false)
    if (!el) return
    if (effectiveSessionIdRef.current) {
      saveSessionScrollSnapshot(activeSnapshotsRef.current, effectiveSessionIdRef.current, {
        pinnedToBottom: true,
        scrollTop: Math.max(0, el.scrollHeight - el.clientHeight),
        distanceFromBottom: 0,
      })
    }
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
      smoothScrollingToBottomRef.current = true
      expectedScrollTopRef.current = null
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      smoothScrollingToBottomRef.current = false
      el.scrollTop = el.scrollHeight
      expectedScrollTopRef.current = el.scrollTop
      prevScrollTopRef.current = el.scrollTop
    }
  }, [activeSnapshotsRef])

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current
    if (!isActiveRef.current || !el || el.clientHeight <= 0) return
    if (shouldIgnoreProgrammaticScrollEvent(el.scrollTop, expectedScrollTopRef.current)) {
      expectedScrollTopRef.current = null
      prevScrollTopRef.current = el.scrollTop
      return
    }
    const prevScrollTop = prevScrollTopRef.current
    prevScrollTopRef.current = el.scrollTop
    const metrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }
    if (smoothScrollingToBottomRef.current) {
      if (isNearBottom(metrics)) {
        smoothScrollingToBottomRef.current = false
        isAtBottomRef.current = true
        setShowScrollToBottom(false)
      }
      return
    }
    if (
      shouldTriggerScrollPrepend({
        hasEarlier: hasAnyEarlierRef.current,
        isLoadingOrPrepending: Boolean(pendingPrependRef.current || loadingOlderRef.current),
        isRestoring: Boolean(pendingRestoreRef.current),
        scrollTop: el.scrollTop,
        prevScrollTop,
      })
    ) {
      triggerLoadEarlier('scroll')
      return
    }
    pendingRestoreRef.current = null
    expectedScrollTopRef.current = null
    const snapshot = captureSessionScrollSnapshot(
      metrics,
      el.getBoundingClientRect().top,
      contentRef.current ? readEntryViewportRects(contentRef.current) : []
    )
    isAtBottomRef.current = snapshot.pinnedToBottom
    setShowScrollToBottom(!snapshot.pinnedToBottom)
    if (effectiveSessionIdRef.current) {
      saveSessionScrollSnapshot(
        activeSnapshotsRef.current,
        effectiveSessionIdRef.current,
        snapshot
      )
    }
  }, [activeSnapshotsRef, triggerLoadEarlier, readEntryViewportRects])

  useIsomorphicLayoutEffect(() => {
    committedSessionKeyRef.current = sessionKey
    committedFirstEntryIdRef.current = firstVisibleEntryId
    const pending = pendingPrependRef.current
    if (!pending) return
    pendingPrependRef.current = null
    const el = scrollContainerRef.current
    if (!isActiveRef.current || !el || el.clientHeight <= 0) return
    const contentEl = contentRef.current
    const nextAnchorOffsetPx =
      pending.anchorEntryId && contentEl
        ? readAnchorOffsetPx(contentEl, el, pending.anchorEntryId)
        : null
    const currentScrollTop = el.scrollTop
    const nextScrollTop = computePostPrependScrollTop({
      prevScrollTop: pending.prevScrollTop,
      currentScrollTop,
      prevScrollHeight: pending.prevScrollHeight,
      nextScrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      prevAnchorOffsetPx: pending.prevAnchorOffsetPx,
      nextAnchorOffsetPx,
      source: pending.source,
    })
    if (Math.abs(el.scrollTop - nextScrollTop) > 0.5) {
      el.scrollTop = nextScrollTop
      expectedScrollTopRef.current = el.scrollTop
    } else {
      expectedScrollTopRef.current = null
    }
    prevScrollTopRef.current = el.scrollTop
    isAtBottomRef.current = false
    const metrics = {
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
    }
    setShowScrollToBottom(!isNearBottom(metrics))
    if (effectiveSessionIdRef.current) {
      const snapshot = captureSessionScrollSnapshot(
        metrics,
        el.getBoundingClientRect().top,
        contentEl ? readEntryViewportRects(contentEl) : []
      )
      saveSessionScrollSnapshot(
        activeSnapshotsRef.current,
        effectiveSessionIdRef.current,
        snapshot
      )
    }
  }, [
    sessionKey,
    firstVisibleEntryId,
    effectiveVisibleStart,
    visibleEntries.length,
    activeSnapshotsRef,
    readEntryViewportRects,
  ])

  const handleContainerWheel = useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      cancelPendingRestore()
      const el = scrollContainerRef.current
      if (!el) return
      if (
        shouldTriggerWheelPrepend({
          hasEarlier: hasAnyEarlierRef.current,
          isLoadingOrPrepending: Boolean(pendingPrependRef.current || loadingOlderRef.current),
          deltaY: e.deltaY,
          scrollTop: el.scrollTop,
        })
      ) {
        triggerLoadEarlier('wheel')
      }
    },
    [cancelPendingRestore, triggerLoadEarlier]
  )

  const handleContainerPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const el = scrollContainerRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      if (e.target === e.currentTarget || e.clientX >= rect.right - 18) {
        cancelPendingRestore()
      }
    },
    [cancelPendingRestore]
  )

  const handleContainerKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowDown' ||
        e.key === 'PageUp' ||
        e.key === 'PageDown' ||
        e.key === 'Home' ||
        e.key === 'End' ||
        e.key === ' '
      ) {
        cancelPendingRestore()
      }
      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') {
        const el = scrollContainerRef.current
        if (
          el &&
          el.scrollTop <= 2 &&
          hasAnyEarlierRef.current &&
          !pendingPrependRef.current &&
          !loadingOlderRef.current
        ) {
          triggerLoadEarlier('scroll')
        }
      }
    },
    [cancelPendingRestore, triggerLoadEarlier]
  )

  useIsomorphicLayoutEffect(() => {
    if (!isActive) return
    const saved = effectiveSessionId ? activeSnapshotsRef.current.get(effectiveSessionId) : undefined
    const targetSnapshot: SessionScrollSnapshot = saved ?? {
      pinnedToBottom: true,
      scrollTop: 0,
      distanceFromBottom: 0,
    }
    smoothScrollingToBottomRef.current = false
    pendingRestoreRef.current = effectiveSessionId
      ? {
          sessionId: effectiveSessionId,
          snapshot: targetSnapshot,
          expiresAt: Date.now() + RESTORE_SETTLE_WINDOW_MS,
        }
      : null
    applyScrollSnapshot(targetSnapshot)
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => {
            if (!isActiveRef.current) return
            if (
              effectiveSessionId &&
              pendingRestoreRef.current?.sessionId !== effectiveSessionId
            ) {
              return
            }
            applyScrollSnapshot(targetSnapshot)
          })
        : null
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
      }
    }
  }, [effectiveSessionId, isActive, applyScrollSnapshot, activeSnapshotsRef])

  useEffect(() => {
    if (!isActive || !pendingUserMessage?.id) return
    scrollToBottom('auto')
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => scrollToBottom('auto'))
        : null
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
      }
    }
  }, [isActive, pendingUserMessage?.id, scrollToBottom])

  useEffect(() => {
    if (!isActive) return
    const pending = pendingRestoreRef.current
    if (pending && pending.sessionId === effectiveSessionId) {
      if (Date.now() <= pending.expiresAt) {
        applyScrollSnapshot(pending.snapshot)
        return
      }
      pendingRestoreRef.current = null
    }
    if (!isAtBottomRef.current) return
    scrollToBottom('auto')
  }, [isActive, messages.length, draft?.blocks, errorBanner?.message, effectiveSessionId, applyScrollSnapshot, scrollToBottom])

  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return
    const containerEl = scrollContainerRef.current
    const innerEl = contentRef.current
    if (!containerEl && !innerEl) return
    const observer = new ResizeObserver(() => {
      const el = scrollContainerRef.current
      if (!isActiveRef.current || !el || el.clientHeight <= 0) return
      const pending = pendingRestoreRef.current
      if (pending && pending.sessionId === effectiveSessionIdRef.current) {
        if (Date.now() <= pending.expiresAt) {
          applyScrollSnapshot(pending.snapshot)
          return
        }
        pendingRestoreRef.current = null
      }
      if (isAtBottomRef.current && !smoothScrollingToBottomRef.current) {
        el.scrollTop = el.scrollHeight
        expectedScrollTopRef.current = el.scrollTop
        prevScrollTopRef.current = el.scrollTop
      }
    })
    if (containerEl) observer.observe(containerEl)
    if (innerEl) observer.observe(innerEl)
    return () => observer.disconnect()
  }, [applyScrollSnapshot])

  const hasContent = entries.length > 0 || Boolean(draft) || showPendingUser

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        onWheel={handleContainerWheel}
        onTouchMove={cancelPendingRestore}
        onPointerDown={handleContainerPointerDown}
        onKeyDown={handleContainerKeyDown}
        data-conversation-scroller="true"
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 py-4 desk-reply-scroll"
        style={{ overflowAnchor: 'none' }}
      >
        <div
          ref={contentRef}
          className="w-full max-w-[880px] mx-auto min-w-0 flex flex-col gap-4"
        >
          {!hasContent ? (
            <div className="flex-1 min-h-[280px] flex flex-col items-center justify-center gap-4 text-center px-6">
              <div
                className="w-11 h-11 rounded-2xl flex items-center justify-center"
                style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
              >
                <Sparkles size={20} />
              </div>
              <div>
                <div className="text-[14px] font-semibold">
                  {l('统一桌面智体', 'Unified Desktop Agent')}
                </div>
                <div className="text-[11.5px] mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
                  {l(
                    '对话操控窗口与主题、生成/魔改/修复桌面挂件、调用 MCP 工具，关闭窗口仍可在后台续跑',
                    'Control windows and themes, build or repair desktop widgets, and invoke MCP tools — keeps running in the background when closed'
                  )}
                </div>
              </div>
              <div className="flex flex-wrap justify-center gap-2 max-w-[560px]">
                {starterPrompts.map((sample) => (
                  <button
                    key={sample}
                    type="button"
                    onClick={() => onSelectStarterPrompt(sample)}
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    {sample}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <>
              {hasAnyEarlier && (
                <div data-conversation-load-earlier="true" className="flex justify-center py-1">
                  <button
                    type="button"
                    disabled={Boolean(loadingOlderMessages)}
                    onClick={() => triggerLoadEarlier('button')}
                    className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable inline-flex items-center gap-1.5 text-[length:var(--desk-fs-xs)]"
                  >
                    {loadingOlderMessages ? (
                      <>
                        <Loader2 size={12} className="animate-spin shrink-0" />
                        <span>{l('正在加载更多…', 'Loading more…')}</span>
                      </>
                    ) : hasExactRemainingCount ? (
                      <span>
                        {l(
                          '加载更多（还有 {total} 条）',
                          'Load more ({total} earlier)',
                          { total: totalRemainingEarlierCount }
                        )}
                      </span>
                    ) : (
                      <span>{l('加载更多', 'Load more')}</span>
                    )}
                  </button>
                </div>
              )}
              {visibleEntries.map((entry) => {
                if (entry.entryKind === 'summary') {
                  return (
                    <SummaryCheckpoint
                      key={entry.id}
                      entryId={entry.id}
                      msg={entry.message}
                      onCopyText={onCopyText}
                      onOpenFile={onOpenFile}
                    />
                  )
                }
                if (entry.entryKind === 'error') {
                  return (
                    <ErrorRow
                      key={entry.id}
                      entryId={entry.id}
                      msg={entry.message}
                      retryPrompt={entry.retryPrompt}
                      onRetryPrompt={onRetryPrompt}
                      onCopyText={onCopyText}
                      onFallbackToBuiltin={onFallbackToBuiltin}
                    />
                  )
                }
                const userMsgId = entry.userMessage?.id
                const turnActions = userMsgId ? turnActionsByUserMessageId?.[userMsgId] : undefined
                const hasTurnActions = Boolean(turnActions?.canFork || turnActions?.canRewind)
                return (
                  <TurnView
                    key={entry.id}
                    turn={entry}
                    activeSessionId={activeSessionId}
                    cwd={workspaceCwd}
                    expansion={expansion}
                    onToggleItem={handleToggleItem}
                    onToggleGroup={handleToggleGroup}
                    onToggleTurn={handleToggleTurn}
                    onCopyText={onCopyText}
                    getCachedAttachmentUrl={getCachedAttachmentUrl}
                    loadAttachmentUrl={loadAttachmentUrl}
                    loadToolCallDetail={loadToolCallDetail}
                    onPreviewImage={onPreviewImage}
                    turnActions={turnActions}
                    turnActionsDisabled={
                      hasTurnActions
                        ? Boolean(
                            turnActionsDisabled || forkingUserMessageId || rewindingUserMessageId
                          )
                        : false
                    }
                    isForkingTurn={
                      hasTurnActions && Boolean(userMsgId && forkingUserMessageId === userMsgId)
                    }
                    isRewindingTurn={
                      hasTurnActions && Boolean(userMsgId && rewindingUserMessageId === userMsgId)
                    }
                    onForkTurn={onForkTurn}
                    onRegenerateTurn={onRegenerateTurn}
                    onOpenFile={onOpenFile}
                    onOpenCodeInPane={onOpenCodeInPane}
                    onOpenDiffInPane={onOpenDiffInPane}
                  />
                )
              })}
            </>
          )}

          {showPendingUser && pendingUserMessage && (
            <PendingUserBubble
              pending={pendingUserMessage}
              onCopyText={onCopyText}
              onPreviewImage={onPreviewImage}
            />
          )}

          {draft && (
            <LiveDraftView
              draft={draft}
              cwd={workspaceCwd}
              expansion={expansion}
              onToggleItem={handleToggleItem}
              onToggleGroup={handleToggleGroup}
              onCopyText={onCopyText}
              onOpenFile={onOpenFile}
              onOpenCodeInPane={onOpenCodeInPane}
              onOpenDiffInPane={onOpenDiffInPane}
            />
          )}

          {errorBanner && (
            <div
              className="p-3 rounded-xl text-[12px] flex flex-col gap-2 min-w-0 max-w-full"
              style={{
                background: 'var(--desk-danger-soft)',
                border: '1px solid var(--desk-danger)',
              }}
            >
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle
                  size={15}
                  style={{ color: 'var(--desk-danger)' }}
                  className="shrink-0 mt-0.5"
                />
                <span className="desk-chat-selectable select-text cursor-text min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed">
                  {errorBanner.message}
                </span>
                {onDismissError && (
                  <button
                    type="button"
                    onClick={onDismissError}
                    className="select-none shrink-0 p-0.5 rounded opacity-70 hover:opacity-100 cursor-pointer"
                    aria-label={l('关闭错误提示', 'Dismiss error')}
                    title={l('关闭错误提示', 'Dismiss error')}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
              <div className="select-none flex items-center justify-end gap-1.5 pl-6">
                <CopyIconButton
                  text={errorBanner.message}
                  label={l('复制错误', 'Copy error')}
                  buttonText={l('复制错误', 'Copy error')}
                  onCopyText={onCopyText}
                />
                {errorBanner.fallbackRuntimeId === 'builtin' && (
                  <button
                    type="button"
                    onClick={onFallbackToBuiltin}
                    className="desk-btn desk-btn-sm desk-btn-primary shrink-0 desk-pressable"
                  >
                    {l('切回内置智体 (builtin)', 'Switch back to built-in agent (builtin)')}
                  </button>
                )}
              </div>
            </div>
          )}
          <div ref={scrollEndRef} />
        </div>
      </div>

      {showScrollToBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom('smooth')}
          aria-label={l('回到底部', 'Scroll to bottom')}
          className="select-none absolute bottom-3 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-full flex items-center gap-1.5 text-[11.5px] font-medium cursor-pointer desk-popover desk-pressable"
          style={{
            zIndex: 20,
          }}
        >
          {draft && (
            <span
              className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
              style={{ background: 'var(--desk-accent)' }}
            />
          )}
          <ArrowDown size={12} />
          <span>{l('回到底部', 'Scroll to bottom')}</span>
        </button>
      )}
    </div>
  )
}

export const ConversationStream = React.memo(ConversationStreamInner, (prev, next) => {
  if (prev.isActive === false && next.isActive === false) {
    return (
      prev.activeSessionId === next.activeSessionId &&
      prev.messagesSessionId === next.messagesSessionId &&
      prev.messages === next.messages &&
      prev.workspaceCwd === next.workspaceCwd &&
      prev.hasOlderMessages === next.hasOlderMessages &&
      prev.olderEntryCount === next.olderEntryCount &&
      prev.loadingOlderMessages === next.loadingOlderMessages
    )
  }
  return false
})
