import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  FileEdit,
  FileText,
  Globe,
  ListChecks,
  Loader2,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from 'lucide-react'
import type {
  AgentMessageBlock,
  AgentSessionMessage,
  AgentToolCallRecord,
  ToolCallKind,
  ToolRiskLevel,
} from '@superagent/shared'
import {
  buildConversationTurns,
  formatToolCallDisplay,
  summarizeWorkBlocks,
  type ConversationTurn,
} from './conversation-model'
import { MarkdownMessage } from './MarkdownMessage'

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

export interface ConversationStreamProps {
  messages: readonly AgentSessionMessage[]
  draft: StreamingDraft | null
  workspaceCwd?: string
  starterPrompts: readonly string[]
  onSelectStarterPrompt: (prompt: string) => void
  errorBanner: ConversationErrorBanner | null
  onFallbackToBuiltin: () => void
  scrollEndRef: React.RefObject<HTMLDivElement | null>
}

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

function formatJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function extractShellCommand(call: AgentToolCallRecord, fallbackSummary?: string): string {
  if (call.args && typeof call.args === 'object' && !Array.isArray(call.args)) {
    const rec = call.args as Record<string, unknown>
    for (const key of ['command', 'cmd', 'script']) {
      const val = rec[key]
      if (typeof val === 'string' && val.trim()) return val.replace(/\n+$/, '')
    }
  }
  return fallbackSummary || call.name
}

function extractShellOutput(result: unknown): string {
  if (result === undefined || result === null) return ''
  if (typeof result === 'string') return result.replace(/^\n+/, '')
  if (typeof result === 'object' && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>
    for (const key of ['output', 'stdout', 'text', 'content']) {
      if (typeof rec[key] === 'string' && (rec[key] as string).length > 0) {
        return (rec[key] as string).replace(/^\n+/, '')
      }
    }
  }
  return formatJson(result)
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

const CopyIconButton: React.FC<{ text: string; label?: string }> = ({ text, label = '复制回复' }) => {
  const [copied, setCopied] = useState(false)
  const onCopy = () => {
    void navigator.clipboard
      ?.writeText(text)
      .then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => undefined)
  }
  return (
    <button
      type="button"
      onClick={onCopy}
      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:opacity-80 cursor-pointer"
      style={{ color: 'var(--desk-text-secondary)' }}
      title={copied ? '已复制' : label}
      aria-label={label}
    >
      {copied ? <Check size={12} style={{ color: 'var(--desk-success)' }} /> : <Copy size={12} />}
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
        className="w-full min-w-0 max-w-full min-h-[28px] px-2 py-1 rounded-lg flex items-center gap-1.5 text-left cursor-pointer transition-colors"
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

const ToolCallRow: React.FC<{ call: AgentToolCallRecord; cwd?: string }> = ({ call, cwd }) => {
  const [expanded, setExpanded] = useState(false)
  const display = useMemo(() => formatToolCallDisplay(call, cwd), [call, cwd])
  const riskMeta = RISK_META[call.risk] ?? RISK_META.mutate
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

  const shellCmd = display.kind === 'execute' ? extractShellCommand(call, display.summary) : ''
  const shellOut = display.kind === 'execute' ? extractShellOutput(call.result) : ''

  return (
    <ExpandableBadge
      icon={renderKindIcon(display.kind, iconColor)}
      label={display.displayName}
      secondaryLabel={display.summary}
      trailing={statusText || undefined}
      expanded={expanded}
      isLoading={isRunning}
      isError={isError}
      onToggle={() => setExpanded((v) => !v)}
    >
      <div
        className="rounded-lg max-h-72 overflow-y-auto min-w-0 max-w-full flex flex-col"
        style={{
          fontSize: 'var(--desk-fs-sm)',
          background: 'var(--desk-bg-control)',
          border: '1px solid var(--desk-separator)',
        }}
      >
        {/* 详情头部元信息 */}
        <div
          className="px-2.5 py-1.5 flex items-center gap-1.5 flex-wrap shrink-0"
          style={{
            borderBottom: '1px solid var(--desk-separator)',
            color: 'var(--desk-text-secondary)',
          }}
        >
          <span className="font-mono font-medium break-all" style={{ color: 'var(--desk-text-primary)' }}>
            {call.name}
          </span>
          <span className="desk-chip">{SOURCE_LABELS[call.source] ?? call.source}</span>
          <span className={`desk-chip ${riskMeta.tone}`}>{riskMeta.label}</span>
          {call.truncated && <span className="desk-chip">已截断</span>}
          {call.durationMs !== undefined && (
            <span className="tabular-nums">{call.durationMs}ms</span>
          )}
        </div>

        <div className="p-2.5 flex flex-col gap-2 min-w-0 max-w-full">
          {display.kind === 'execute' ? (
            <pre
              className="p-2 rounded overflow-x-auto max-w-full font-mono leading-snug whitespace-pre m-0"
              style={{
                fontSize: 'var(--desk-fs-code)',
                background: 'var(--desk-bg-surface)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              <span style={{ color: 'var(--desk-accent)' }}>$ </span>
              {shellCmd}
              {shellOut ? `\n\n${shellOut}` : ''}
            </pre>
          ) : (
            <div>
              <div className="text-[10px] mb-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
                参数
              </div>
              <pre
                className="p-2 rounded overflow-x-auto max-w-full font-mono leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
                style={{
                  fontSize: 'var(--desk-fs-code)',
                  background: 'var(--desk-bg-surface)',
                  border: '1px solid var(--desk-separator)',
                }}
              >
                {formatJson(call.args)}
              </pre>
            </div>
          )}

          {call.progressMessages && call.progressMessages.length > 0 && (
            <div>
              <div className="text-[10px] mb-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
                进度
              </div>
              <div
                className="flex flex-col gap-0.5 font-mono text-[10.5px] whitespace-pre-wrap [overflow-wrap:anywhere]"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {call.progressMessages.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
            </div>
          )}

          {display.kind !== 'execute' && (call.result !== undefined || call.error) && (
            <div>
              <div
                className="text-[10px] mb-0.5"
                style={{ color: call.error ? 'var(--desk-danger)' : 'var(--desk-text-secondary)' }}
              >
                {call.error ? '错误' : '结果'}
              </div>
              <pre
                className="p-2 rounded overflow-x-auto max-w-full font-mono leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
                style={{
                  fontSize: 'var(--desk-fs-code)',
                  background: call.error ? 'var(--desk-danger-soft)' : 'var(--desk-bg-surface)',
                  border: '1px solid var(--desk-separator)',
                }}
              >
                {call.error ? call.error : formatJson(call.result)}
              </pre>
            </div>
          )}

          {display.kind === 'execute' && call.error && (
            <pre
              className="p-2 rounded overflow-x-auto max-w-full font-mono text-[11px] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
              style={{ background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' }}
            >
              {call.error}
            </pre>
          )}
        </div>
      </div>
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
        className={`rounded-lg px-3 py-2 leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0 max-w-full ${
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
        className="w-full flex items-center gap-2 text-[10.5px] py-1 cursor-pointer"
        style={{ color: 'var(--desk-text-secondary)' }}
      >
        <span className="flex-1 h-px" style={{ background: 'var(--desk-separator)' }} />
        <span>{open ? '收起历史摘要检查点' : '已自动压缩较早对话（点击查看摘要）'}</span>
        <span className="flex-1 h-px" style={{ background: 'var(--desk-separator)' }} />
      </button>
      {open && (
        <div
          className="mt-1 p-2.5 rounded-lg text-[11px] whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0 max-w-full"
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
  opts?: { activeThought?: boolean }
) => {
  if (block.kind === 'thought') {
    return <ThoughtRow key={block.id} text={block.text} active={opts?.activeThought} />
  }
  if (block.kind === 'tool-call') {
    return <ToolCallRow key={block.toolCall.id} call={block.toolCall} cwd={cwd} />
  }
  return (
    <div
      key={block.id}
      className="w-full min-w-0 max-w-full px-3.5 py-2.5 rounded-xl"
      style={{
        background: 'var(--desk-bg-control)',
        border: '1px solid var(--desk-separator)',
      }}
    >
      <MarkdownMessage content={block.text} />
    </div>
  )
}

const TurnView: React.FC<{ turn: ConversationTurn; cwd?: string }> = ({ turn, cwd }) => {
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
            className="flex items-center gap-1.5"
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
            className="max-w-[82%] min-w-0 px-3.5 py-2 rounded-2xl rounded-tr-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]"
            style={{
              fontSize: 'var(--desk-fs-base)',
              background: 'var(--desk-accent)',
              color: 'var(--desk-text-on-accent)',
            }}
          >
            {userMsg.content}
          </div>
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
                {turn.workBlocks.map((b) => renderTimelineBlock(b, cwd))}
              </IndentRail>
            </ExpandableBadge>
          )}

          {hasWork && !hasFinal && (
            <IndentRail>
              {turn.workBlocks.map((b) => renderTimelineBlock(b, cwd))}
            </IndentRail>
          )}

          {hasFinal && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1">
              <div
                className="w-full min-w-0 max-w-full px-3.5 py-2.5 rounded-xl"
                style={{
                  background: 'var(--desk-bg-control)',
                  border: '1px solid var(--desk-separator)',
                }}
              >
                {turn.finalReplyBlocks.map((b) => (
                  <MarkdownMessage key={b.id} content={b.text} />
                ))}
              </div>
              {turn.assistantMeta && (
                <div
                  className="flex items-center gap-1.5 px-1"
                  style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                >
                  {turn.copyText && <CopyIconButton text={turn.copyText} />}
                  <span>{turn.assistantMeta.model || turn.assistantMeta.runtimeId || '智体'}</span>
                  <span>·</span>
                  <span>{formatShortTime(turn.assistantMeta.createdAt)}</span>
                </div>
              )}
            </div>
          )}

          {turn.trailingBlocks.length > 0 && (
            <div className="w-full min-w-0 max-w-full flex flex-col gap-1">
              {turn.trailingBlocks.map((b) => renderTimelineBlock(b, cwd))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const LiveDraftView: React.FC<{ draft: StreamingDraft; cwd?: string }> = ({ draft, cwd }) => {
  const lastIdx = draft.blocks.length - 1
  return (
    <div className="w-full min-w-0 max-w-full flex flex-col gap-1.5">
      {draft.blocks.map((block, idx) =>
        renderTimelineBlock(block, cwd, {
          activeThought: block.kind === 'thought' && idx === lastIdx,
        })
      )}
      <div
        className="flex items-center gap-1.5 px-1 text-[11px]"
        style={{ color: 'var(--desk-accent)' }}
      >
        <Loader2 size={11} className="animate-spin shrink-0" />
        <span>{draft.runtimeId} 正在输出...</span>
        <LiveElapsed startedAt={draft.startedAt} />
      </div>
    </div>
  )
}

export const ConversationStream: React.FC<ConversationStreamProps> = ({
  messages,
  draft,
  workspaceCwd,
  starterPrompts,
  onSelectStarterPrompt,
  errorBanner,
  onFallbackToBuiltin,
  scrollEndRef,
}) => {
  const entries = useMemo(() => buildConversationTurns(messages), [messages])

  return (
    <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden px-4 py-4">
      <div className="w-full max-w-[880px] mx-auto min-w-0 flex flex-col gap-4">
        {entries.length === 0 && !draft ? (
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
            ) : (
              <TurnView key={entry.id} turn={entry} cwd={workspaceCwd} />
            )
          )
        )}

        {draft && <LiveDraftView draft={draft} cwd={workspaceCwd} />}

        {errorBanner && (
          <div
            className="p-3 rounded-xl text-[12px] flex items-center justify-between gap-3 min-w-0 max-w-full"
            style={{
              background: 'var(--desk-danger-soft)',
              border: '1px solid var(--desk-danger)',
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle size={15} style={{ color: 'var(--desk-danger)' }} className="shrink-0" />
              <span className="truncate" title={errorBanner.message}>{errorBanner.message}</span>
            </div>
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
        )}
        <div ref={scrollEndRef} />
      </div>
    </div>
  )
}
