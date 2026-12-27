import React, { useEffect, useMemo, useRef, useState } from 'react'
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
  Globe,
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
  type AgentSessionMessage,
  type AgentToolCallRecord,
  type ToolCallKind,
} from '@superagent/shared'
import {
  buildConversationTurns,
  formatToolCallDisplay,
  summarizeWorkBlocks,
  type ConversationTurn,
} from './conversation-model'
import { MarkdownMessage } from './MarkdownMessage'
import { ToolCallDetailsView } from './ToolCallDetailsView'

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

export interface PendingUserMessage {
  id: string
  content: string
  createdAt: number
}

export interface ConversationStreamProps {
  activeSessionId?: string | null
  messages: readonly AgentSessionMessage[]
  draft: StreamingDraft | null
  pendingUserMessage?: PendingUserMessage | null
  workspaceCwd?: string
  starterPrompts: readonly string[]
  onSelectStarterPrompt: (prompt: string) => void
  onRetryPrompt?: (prompt: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  errorBanner: ConversationErrorBanner | null
  onDismissError?: () => void
  onFallbackToBuiltin: () => void
  scrollEndRef?: React.RefObject<HTMLDivElement | null>
}

function formatShortTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('zh-CN', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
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
}> = ({ text, label = '复制回复', buttonText, onCopyText }) => {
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
      title={copied ? '已复制' : label}
      aria-label={label}
    >
      {copied ? <Check size={12} style={{ color: 'var(--desk-success)' }} /> : <Copy size={12} />}
      {(copied || buttonText) && <span>{copied ? '已复制' : buttonText}</span>}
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
  onToggle,
  children,
}) => {
  const [hovered, setHovered] = useState(false)
  const showChevron = hovered || expanded

  return (
    <div
      className="w-full min-w-0 max-w-full overflow-hidden flex flex-col gap-1"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="select-none w-full min-w-0 max-w-full min-h-[28px] px-2 py-1 rounded-lg flex items-center gap-1.5 text-left cursor-pointer transition-colors"
        style={{
          background: hovered || expanded ? 'var(--desk-bg-hover)' : 'transparent',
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

const IndentRail: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div
    className="ml-2.5 pl-3.5 border-l flex flex-col gap-1 min-w-0 max-w-full"
    style={{ borderColor: 'var(--desk-separator)' }}
  >
    {children}
  </div>
)

const ToolCallRow: React.FC<{
  call: AgentToolCallRecord
  cwd?: string
  defaultExpanded?: boolean
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ call, cwd, defaultExpanded = false, onCopyText }) => {
  const display = useMemo(() => formatToolCallDisplay(call, cwd), [call, cwd])
  const isStructuredChecklist = display.kind === 'todo' || display.kind === 'plan'
  const isRunning = call.status === 'running' || call.status === 'pending'
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const expanded = manualOpen ?? (defaultExpanded || (isStructuredChecklist && isRunning))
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
        ? '待审批'
        : call.status === 'running'
          ? '执行中'
          : call.status === 'denied'
            ? '已拒绝'
            : call.status === 'cancelled'
              ? '已取消'
              : call.status === 'error'
                ? '失败'
                : '准备中'

  return (
    <ExpandableBadge
      icon={renderKindIcon(display.kind, iconColor)}
      label={display.displayName}
      secondaryLabel={display.summary}
      trailing={statusText || undefined}
      expanded={expanded}
      isLoading={isRunning}
      isError={isError}
      onToggle={() => setManualOpen(!expanded)}
    >
      <ToolCallDetailsView call={call} cwd={cwd} onCopyText={onCopyText} />
    </ExpandableBadge>
  )
}

const ThoughtRow: React.FC<{ text: string; active?: boolean }> = ({ text, active = false }) => {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const expanded = manualOpen ?? active
  const preview = useMemo(() => (expanded ? undefined : firstLinePreview(text)), [expanded, text])

  if (!text.trim()) return null

  return (
    <ExpandableBadge
      icon={<Brain size={12} />}
      label="思考过程"
      secondaryLabel={preview}
      expanded={expanded}
      isLoading={active}
      onToggle={() => setManualOpen(!expanded)}
    >
      <div
        className={`desk-chat-selectable select-text cursor-text rounded-lg px-3 py-2 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0 max-w-full ${
          active ? 'max-h-36 overflow-y-auto' : 'max-h-64 overflow-y-auto'
        }`}
        style={{
          fontSize: 'var(--desk-fs-sm)',
          background: 'var(--desk-bg-control)',
          color: 'var(--desk-text-secondary)',
          border: '1px solid var(--desk-separator)',
        }}
      >
        {text}
      </div>
    </ExpandableBadge>
  )
}

const SummaryCheckpoint: React.FC<{ msg: AgentSessionMessage }> = ({ msg }) => {
  const [open, setOpen] = useState(false)
  return (
    <div className="my-1 w-full min-w-0 max-w-full">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="select-none w-full flex items-center gap-2 text-[10.5px] py-1 cursor-pointer"
        style={{ color: 'var(--desk-text-secondary)' }}
      >
        <span className="flex-1 h-px" style={{ background: 'var(--desk-separator)' }} />
        <span>{open ? '收起历史摘要检查点' : '已自动压缩较早对话（点击查看摘要）'}</span>
        <span className="flex-1 h-px" style={{ background: 'var(--desk-separator)' }} />
      </button>
      {open && (
        <div
          className="desk-chat-selectable select-text cursor-text mt-1 p-2.5 rounded-lg text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0 max-w-full"
          style={{
            background: 'var(--desk-bg-control)',
            color: 'var(--desk-text-secondary)',
            border: '1px solid var(--desk-separator)',
          }}
        >
          {msg.content}
        </div>
      )}
    </div>
  )
}

const renderTimelineBlock = (
  block: AgentMessageBlock,
  cwd: string | undefined,
  opts?: { activeThought?: boolean; onCopyText?: (text: string) => Promise<void> | void }
) => {
  if (block.kind === 'thought') {
    return <ThoughtRow key={block.id} text={block.text} active={opts?.activeThought} />
  }
  if (block.kind === 'tool-call') {
    const isChecklist = block.toolCall.kind === 'todo' || block.toolCall.kind === 'plan'
    return (
      <ToolCallRow
        key={block.toolCall.id}
        call={block.toolCall}
        cwd={cwd}
        defaultExpanded={Boolean(opts?.activeThought || isChecklist)}
        onCopyText={opts?.onCopyText}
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
      <MarkdownMessage content={block.text} onCopyText={opts?.onCopyText} />
    </div>
  )
}

const TurnView: React.FC<{
  turn: ConversationTurn
  cwd?: string
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ turn, cwd, onCopyText }) => {
  const [workExpanded, setWorkExpanded] = useState(false)
  const hasWork = turn.workBlocks.length > 0
  const hasFinal = turn.finalReplyBlocks.length > 0
  const workSummary = useMemo(
    () => (hasWork ? summarizeWorkBlocks(turn.workBlocks, cwd) : null),
    [hasWork, turn.workBlocks, cwd]
  )
  const userMsg = turn.userMessage

  return (
    <div className="w-full min-w-0 max-w-full flex flex-col gap-2">
      {userMsg && (
        <div className="w-full min-w-0 max-w-full flex flex-col items-end gap-1">
          <div
            className="select-none flex items-center gap-1.5"
            style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
          >
            <span>你</span>
            {userMsg.provenance && userMsg.provenance.senderKind !== 'user' && (
              <span className="desk-chip h-4 px-1.5 text-[9.5px]">
                {userMsg.provenance.senderKind === 'router'
                  ? `来自路由 · ${userMsg.provenance.senderLabel || userMsg.provenance.senderId}`
                  : userMsg.provenance.senderKind === 'trigger'
                    ? `来自触发器 · ${userMsg.provenance.senderLabel || userMsg.provenance.senderId}`
                    : `来自插件 · ${userMsg.provenance.senderLabel || userMsg.provenance.senderId}`}
              </span>
            )}
            <span>{formatShortTime(userMsg.createdAt)}</span>
          </div>
          <div
            className="desk-user-bubble desk-chat-selectable select-text cursor-text max-w-[82%] min-w-0 px-3.5 py-2 rounded-2xl rounded-tr-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
            style={{
              fontSize: 'var(--desk-fs-base)',
              background: 'var(--desk-accent)',
              color: 'var(--desk-text-on-accent)',
            }}
          >
            {userMsg.content}
          </div>
          {userMsg.content.trim().length > 0 && (
            <div
              className="select-none flex items-center justify-end gap-1.5 px-1"
              style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
            >
              <CopyIconButton
                text={userMsg.content}
                label="复制用户消息"
                buttonText="复制"
                onCopyText={onCopyText}
              />
            </div>
          )}
        </div>
      )}

      {(hasWork || hasFinal || turn.trailingBlocks.length > 0) && (
        <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
          {/* 工作记录（思考、工具调用、中间输出）始终在最终回复上方 */}
          {hasWork && hasFinal && workSummary && (
            <ExpandableBadge
              icon={<ListChecks size={12} />}
              label={workSummary.label}
              expanded={workExpanded}
              onToggle={() => setWorkExpanded((v) => !v)}
            >
              <IndentRail>
                {turn.workBlocks.map((b) => renderTimelineBlock(b, cwd, { onCopyText }))}
              </IndentRail>
            </ExpandableBadge>
          )}

          {hasWork && !hasFinal && (
            <IndentRail>
              {turn.workBlocks.map((b) => renderTimelineBlock(b, cwd, { onCopyText }))}
            </IndentRail>
          )}

          {hasFinal && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1">
              <div
                className="desk-chat-selectable select-text cursor-text w-full min-w-0 max-w-full px-3.5 py-2.5 rounded-xl"
                style={{
                  background: 'var(--desk-bg-control)',
                  border: '1px solid var(--desk-separator)',
                }}
              >
                {turn.finalReplyBlocks.map((b) => (
                  <MarkdownMessage key={b.id} content={b.text} onCopyText={onCopyText} />
                ))}
              </div>
              {(turn.assistantMeta || turn.copyText.trim().length > 0) && (
                <div
                  className="select-none flex items-center gap-1.5 px-1"
                  style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                >
                  {turn.copyText.trim().length > 0 && (
                    <CopyIconButton
                      text={turn.copyText}
                      label="复制最终回复"
                      buttonText="复制"
                      onCopyText={onCopyText}
                    />
                  )}
                  {turn.assistantMeta && (
                    <>
                      <span>
                        {turn.assistantMeta.model
                          ? formatAcpModelDisplay(turn.assistantMeta.model)
                          : turn.assistantMeta.runtimeId || '智体'}
                      </span>
                      <span>·</span>
                      <span>{formatShortTime(turn.assistantMeta.createdAt)}</span>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {turn.trailingBlocks.length > 0 && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1">
              {turn.trailingBlocks.map((b) => renderTimelineBlock(b, cwd, { onCopyText }))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const LiveDraftView: React.FC<{
  draft: StreamingDraft
  cwd?: string
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ draft, cwd, onCopyText }) => {
  const lastIdx = draft.blocks.length - 1
  return (
    <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
      {draft.blocks.map((block, idx) =>
        renderTimelineBlock(block, cwd, {
          activeThought: block.kind === 'thought' && idx === lastIdx,
          onCopyText,
        })
      )}
      <div
        className="select-none flex items-center gap-1.5 px-1 text-[11px]"
        style={{ color: 'var(--desk-accent)' }}
      >
        <Loader2 size={11} className="animate-spin shrink-0" />
        <span>{draft.runtimeId} 正在输出...</span>
        <LiveElapsed startedAt={draft.startedAt} />
      </div>
    </div>
  )
}

const ErrorRow: React.FC<{
  msg: AgentSessionMessage
  retryPrompt?: string
  onRetryPrompt?: (prompt: string) => void
  onCopyText?: (text: string) => Promise<void> | void
  onFallbackToBuiltin: () => void
}> = ({ msg, retryPrompt, onRetryPrompt, onCopyText, onFallbackToBuiltin }) => (
  <div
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
          label="复制错误"
          buttonText="复制错误"
          onCopyText={onCopyText}
        />
        {retryPrompt && onRetryPrompt && (
          <button
            type="button"
            onClick={() => onRetryPrompt(retryPrompt)}
            className="desk-btn desk-btn-sm desk-pressable inline-flex items-center gap-1"
          >
            <RotateCcw size={11} />
            <span>重试</span>
          </button>
        )}
        {msg.fallbackRuntimeId === 'builtin' && (
          <button
            type="button"
            onClick={onFallbackToBuiltin}
            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
          >
            切回内置智体 (builtin)
          </button>
        )}
      </div>
    </div>
  </div>
)

const PendingUserBubble: React.FC<{
  pending: PendingUserMessage
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ pending, onCopyText }) => (
  <div className="w-full min-w-0 max-w-full flex flex-col items-end gap-1 opacity-90">
    <div
      className="select-none flex items-center gap-1.5"
      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
    >
      <span>你</span>
      <span>{formatShortTime(pending.createdAt)}</span>
    </div>
    <div
      className="desk-user-bubble desk-chat-selectable select-text cursor-text max-w-[82%] min-w-0 px-3.5 py-2 rounded-2xl rounded-tr-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
      style={{
        fontSize: 'var(--desk-fs-base)',
        background: 'var(--desk-accent)',
        color: 'var(--desk-text-on-accent)',
      }}
    >
      {pending.content}
    </div>
    <div
      className="select-none flex items-center justify-end gap-1.5 px-1"
      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
    >
      <CopyIconButton
        text={pending.content}
        label="复制用户消息"
        buttonText="复制"
        onCopyText={onCopyText}
      />
    </div>
  </div>
)

export const ConversationStream: React.FC<ConversationStreamProps> = ({
  activeSessionId,
  messages,
  draft,
  pendingUserMessage,
  workspaceCwd,
  starterPrompts,
  onSelectStarterPrompt,
  onRetryPrompt,
  onCopyText,
  errorBanner,
  onDismissError,
  onFallbackToBuiltin,
  scrollEndRef,
}) => {
  const entries = useMemo(() => buildConversationTurns(messages), [messages])
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const isAtBottomRef = useRef(true)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)

  const showPendingUser = useMemo(() => {
    if (!pendingUserMessage) return false
    const lastUser = [...messages].reverse().find((m) => m.role === 'user')
    if (
      lastUser &&
      lastUser.content.trim() === pendingUserMessage.content.trim() &&
      lastUser.createdAt >= pendingUserMessage.createdAt - 5000
    ) {
      return false
    }
    return true
  }, [messages, pendingUserMessage])

  const scrollToBottom = (behavior: ScrollBehavior = 'auto') => {
    const el = scrollContainerRef.current
    isAtBottomRef.current = true
    setShowScrollToBottom(false)
    if (!el) return
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }

  const handleScroll = () => {
    const el = scrollContainerRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance <= 48
    isAtBottomRef.current = nearBottom
    setShowScrollToBottom(!nearBottom)
  }

  useEffect(() => {
    isAtBottomRef.current = true
    setShowScrollToBottom(false)
    const raf =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(() => scrollToBottom('auto'))
        : null
    if (raf === null) scrollToBottom('auto')
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(raf)
      }
    }
  }, [activeSessionId, pendingUserMessage?.id])

  useEffect(() => {
    if (!isAtBottomRef.current) return
    scrollToBottom('auto')
  }, [messages.length, draft?.blocks, errorBanner?.message])

  const hasContent = entries.length > 0 || Boolean(draft) || showPendingUser

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <div
        ref={scrollContainerRef}
        onScroll={handleScroll}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 py-4"
      >
        <div className="w-full max-w-[880px] mx-auto min-w-0 flex flex-col gap-4">
          {!hasContent ? (
            <div className="flex-1 min-h-[280px] flex flex-col items-center justify-center gap-4 text-center px-6">
              <div
                className="w-11 h-11 rounded-2xl flex items-center justify-center"
                style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
              >
                <Sparkles size={20} />
              </div>
              <div>
                <div className="text-[14px] font-semibold">统一桌面智体</div>
                <div className="text-[11.5px] mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
                  对话操控窗口与主题、生成/魔改/修复桌面挂件、调用 MCP 工具，关闭窗口仍可在后台续跑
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
            entries.map((entry) =>
              entry.entryKind === 'summary' ? (
                <SummaryCheckpoint key={entry.id} msg={entry.message} />
              ) : entry.entryKind === 'error' ? (
                <ErrorRow
                  key={entry.id}
                  msg={entry.message}
                  retryPrompt={entry.retryPrompt}
                  onRetryPrompt={onRetryPrompt}
                  onCopyText={onCopyText}
                  onFallbackToBuiltin={onFallbackToBuiltin}
                />
              ) : (
                <TurnView key={entry.id} turn={entry} cwd={workspaceCwd} onCopyText={onCopyText} />
              )
            )
          )}

          {showPendingUser && pendingUserMessage && (
            <PendingUserBubble pending={pendingUserMessage} onCopyText={onCopyText} />
          )}

          {draft && <LiveDraftView draft={draft} cwd={workspaceCwd} onCopyText={onCopyText} />}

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
                    aria-label="关闭错误提示"
                    title="关闭错误提示"
                  >
                    <X size={13} />
                  </button>
                )}
              </div>
              <div className="select-none flex items-center justify-end gap-1.5 pl-6">
                <CopyIconButton
                  text={errorBanner.message}
                  label="复制错误"
                  buttonText="复制错误"
                  onCopyText={onCopyText}
                />
                {errorBanner.fallbackRuntimeId === 'builtin' && (
                  <button
                    type="button"
                    onClick={onFallbackToBuiltin}
                    className="desk-btn desk-btn-sm desk-btn-primary shrink-0 desk-pressable"
                  >
                    切回内置智体 (builtin)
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
          aria-label="回到底部"
          className="select-none absolute bottom-3 left-1/2 -translate-x-1/2 px-3 py-1.5 rounded-full flex items-center gap-1.5 text-[11.5px] font-medium cursor-pointer desk-surface-solid desk-pressable"
          style={{
            zIndex: 20,
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.2)',
            color: 'var(--desk-text-primary)',
          }}
        >
          {draft && (
            <span
              className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
              style={{ background: 'var(--desk-accent)' }}
            />
          )}
          <ArrowDown size={12} />
          <span>回到底部</span>
        </button>
      )}
    </div>
  )
}
