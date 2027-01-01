import React, { useMemo, useState } from 'react'
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileText,
  Globe,
  ListTodo,
  Loader2,
  PanelRight,
  Search,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react'
import { formatToolCallDisplay } from '@superagent/agent-core/conversation-model'
import {
  buildLineDiff,
  buildToolCallDetail,
  parseUnifiedDiff,
  stripShellWrapperPrefix,
} from '@superagent/agent-core/tool-detail-parser'
import type { AgentToolCallRecord, ChatFileLinkTarget } from '@superagent/shared'

export interface ToolCallCardProps {
  toolCall: AgentToolCallRecord
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}

function getToolIcon(kind: string) {
  switch (kind) {
    case 'execute':
      return Terminal
    case 'edit':
    case 'delete':
      return FileCode2
    case 'read':
      return FileText
    case 'search':
      return Search
    case 'fetch':
      return Globe
    case 'todo':
    case 'plan':
      return ListTodo
    default:
      return Wrench
  }
}

function toSafeText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function safeJsonStringify(value: unknown, maxLen = 4000): string {
  try {
    const serialized = JSON.stringify(value, null, 2)
    return (typeof serialized === 'string' ? serialized : '').slice(0, maxLen)
  } catch {
    return String(value).slice(0, maxLen)
  }
}

export const ToolCallCard: React.FC<ToolCallCardProps> = React.memo(({ toolCall, onOpenFile, onOpenDiffInPane }) => {
  const [expanded, setExpanded] = useState(
    toolCall.status === 'error' || toolCall.status === 'waiting-approval'
  )

  const display = useMemo(() => {
    try {
      return formatToolCallDisplay(toolCall)
    } catch {
      return {
        kind: 'other' as const,
        displayName: toSafeText(toolCall?.name) || 'tool',
      }
    }
  }, [toolCall])

  const detail = useMemo(() => {
    if (!expanded) return null
    if (toolCall.detail && typeof toolCall.detail === 'object') {
      return toolCall.detail
    }
    try {
      return buildToolCallDetail({
        name: typeof toolCall.name === 'string' ? toolCall.name : '',
        kind: display.kind,
        args: toolCall.args,
        result: toolCall.result,
        locations: Array.isArray(toolCall.locations) ? toolCall.locations : undefined,
      })
    } catch {
      return null
    }
  }, [expanded, toolCall, display.kind])

  const Icon = getToolIcon(display.kind)

  const statusIcon =
    toolCall.status === 'ok' ? (
      <CheckCircle2 size={13} style={{ color: 'var(--desk-success)' }} />
    ) : toolCall.status === 'error' || toolCall.status === 'denied' ? (
      <XCircle size={13} style={{ color: 'var(--desk-danger)' }} />
    ) : toolCall.status === 'running' || toolCall.status === 'pending' ? (
      <Loader2 size={13} className="animate-spin" style={{ color: 'var(--desk-info)' }} />
    ) : null

  const errorText = toolCall.error !== undefined && toolCall.error !== null ? toSafeText(toolCall.error) : ''

  return (
    <div className="m-card overflow-hidden text-[length:var(--desk-fs-sm)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-2.5 py-2 flex items-center gap-2 text-left"
      >
        <Icon size={13} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
        <span className="font-medium shrink-0">{toSafeText(display.displayName)}</span>
        {display.summary && (
          <span
            className="truncate flex-1 font-mono text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {toSafeText(display.summary)}
          </span>
        )}
        {toolCall.truncated && (
          <span className="m-chip m-chip-warning shrink-0">已裁剪</span>
        )}
        {statusIcon}
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>

      {expanded && (
        <div
          className="px-2.5 py-2 flex flex-col gap-1.5 font-mono text-[length:var(--desk-fs-xs)] max-h-[240px] overflow-auto"
          style={{ borderTop: '1px solid var(--desk-separator)', background: 'var(--desk-code-bg)' }}
        >
          {detail?.type === 'shell' && (() => {
            const cmd = stripShellWrapperPrefix(typeof detail.command === 'string' ? detail.command : '')
            const output = toSafeText(detail.output)
            return (
              <>
                <div className="font-semibold break-all">
                  $ {cmd}
                </div>
                {detail.exitCode !== undefined && detail.exitCode !== null && (
                  <div style={{ color: detail.exitCode === 0 ? 'var(--desk-success)' : 'var(--desk-danger)' }}>
                    exit {toSafeText(detail.exitCode)}
                  </div>
                )}
                {output && <pre className="whitespace-pre-wrap m-0">{output}</pre>}
              </>
            )
          })()}

          {detail?.type === 'edit' && (() => {
            let lines: ReturnType<typeof parseUnifiedDiff> = []
            try {
              lines =
                typeof detail.unifiedDiff === 'string' && detail.unifiedDiff.length > 0
                  ? parseUnifiedDiff(detail.unifiedDiff)
                  : buildLineDiff(
                      typeof detail.oldString === 'string' ? detail.oldString : '',
                      typeof detail.newString === 'string' ? detail.newString : ''
                    )
            } catch {
              lines = []
            }
            return (
              <div className="flex flex-col">
                {detail.filePath && (
                  <div className="mb-1 flex items-center justify-between gap-2">
                    {onOpenFile ? (
                      <button
                        type="button"
                        data-tool-file-open="true"
                        onClick={() => onOpenFile({ filePath: detail.filePath! })}
                        className="truncate text-left bg-transparent border-0 p-0 underline decoration-dotted underline-offset-2"
                        style={{ color: 'var(--desk-accent)', font: 'inherit' }}
                      >
                        {toSafeText(detail.filePath)}
                      </button>
                    ) : (
                      <div className="truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                        {toSafeText(detail.filePath)}
                      </div>
                    )}
                    {onOpenDiffInPane && (
                      <button
                        type="button"
                        data-tool-diff-open="true"
                        onClick={() =>
                          onOpenDiffInPane({
                            title: toSafeText(detail.filePath).split(/[\\/]/).pop() || 'Diff',
                            filePath: detail.filePath,
                            unifiedDiff: typeof detail.unifiedDiff === 'string' ? detail.unifiedDiff : undefined,
                            before: typeof detail.oldString === 'string' ? detail.oldString : undefined,
                            after: typeof detail.newString === 'string' ? detail.newString : undefined,
                          })
                        }
                        className="m-chip m-chip-accent shrink-0 inline-flex items-center gap-1"
                      >
                        <PanelRight size={10} />
                        <span>分栏</span>
                      </button>
                    )}
                  </div>
                )}
                {lines.slice(0, 80).map((line, i) => (
                  <div
                    key={i}
                    className="whitespace-pre-wrap px-1"
                    style={{
                      background:
                        line.type === 'add'
                          ? 'var(--desk-success-soft)'
                          : line.type === 'remove'
                            ? 'var(--desk-danger-soft)'
                            : 'transparent',
                    }}
                  >
                    {line.type === 'add' ? '+ ' : line.type === 'remove' ? '- ' : '  '}
                    {toSafeText(line.content)}
                  </div>
                ))}
              </div>
            )
          })()}

          {detail?.type === 'read' && (() => {
            const content = toSafeText(detail.content).slice(0, 4000)
            return (
              <>
                {detail.filePath && (
                  <div className="flex items-center justify-between gap-2">
                    {onOpenFile ? (
                      <button
                        type="button"
                        data-tool-file-open="true"
                        onClick={() =>
                          onOpenFile({
                            filePath: detail.filePath!,
                            ...(detail.offset && detail.offset > 0 ? { startLine: detail.offset } : {}),
                          })
                        }
                        className="truncate text-left bg-transparent border-0 p-0 underline decoration-dotted underline-offset-2"
                        style={{ color: 'var(--desk-accent)', font: 'inherit' }}
                      >
                        {toSafeText(detail.filePath)}
                      </button>
                    ) : (
                      <div style={{ color: 'var(--desk-text-secondary)' }}>{toSafeText(detail.filePath)}</div>
                    )}
                    {onOpenFile && (
                      <button
                        type="button"
                        onClick={() =>
                          onOpenFile({
                            filePath: detail.filePath!,
                            ...(detail.offset && detail.offset > 0 ? { startLine: detail.offset } : {}),
                          })
                        }
                        className="m-chip m-chip-accent shrink-0 inline-flex items-center gap-1"
                      >
                        <PanelRight size={10} />
                        <span>分栏</span>
                      </button>
                    )}
                  </div>
                )}
                {content && <pre className="whitespace-pre-wrap m-0">{content}</pre>}
              </>
            )
          })()}

          {detail?.type === 'write' && (() => {
            const content = toSafeText(detail.content).slice(0, 4000)
            return (
              <>
                {detail.filePath && (
                  <div className="flex items-center justify-between gap-2">
                    {onOpenFile ? (
                      <button
                        type="button"
                        data-tool-file-open="true"
                        onClick={() => onOpenFile({ filePath: detail.filePath! })}
                        className="truncate text-left bg-transparent border-0 p-0 underline decoration-dotted underline-offset-2"
                        style={{ color: 'var(--desk-accent)', font: 'inherit' }}
                      >
                        {toSafeText(detail.filePath)}
                      </button>
                    ) : (
                      <div style={{ color: 'var(--desk-text-secondary)' }}>{toSafeText(detail.filePath)}</div>
                    )}
                    {onOpenFile && (
                      <button
                        type="button"
                        onClick={() => onOpenFile({ filePath: detail.filePath! })}
                        className="m-chip m-chip-accent shrink-0 inline-flex items-center gap-1"
                      >
                        <PanelRight size={10} />
                        <span>分栏</span>
                      </button>
                    )}
                  </div>
                )}
                {content && <pre className="whitespace-pre-wrap m-0">{content}</pre>}
              </>
            )
          })()}

          {detail?.type === 'search' && (() => {
            const filePaths = Array.isArray(detail.filePaths)
              ? detail.filePaths.filter((p): p is string => typeof p === 'string').slice(0, 30)
              : []
            const content = toSafeText(detail.content).slice(0, 4000)
            return (
              <>
                {detail.query && <div>query: {toSafeText(detail.query)}</div>}
                {filePaths.length > 0 && (
                  <div className="flex flex-col gap-0.5">
                    {filePaths.map((p, i) =>
                      onOpenFile ? (
                        <button
                          key={`${p}-${i}`}
                          type="button"
                          data-tool-file-open="true"
                          onClick={() => onOpenFile({ filePath: p })}
                          className="truncate text-left bg-transparent border-0 p-0 underline decoration-dotted underline-offset-2"
                          style={{ color: 'var(--desk-accent)', font: 'inherit' }}
                        >
                          {p}
                        </button>
                      ) : (
                        <div key={`${p}-${i}`} className="truncate">
                          {p}
                        </div>
                      )
                    )}
                  </div>
                )}
                {content && <pre className="whitespace-pre-wrap m-0">{content}</pre>}
              </>
            )
          })()}

          {detail?.type === 'fetch' && (() => {
            const content = toSafeText(detail.content).slice(0, 4000)
            return (
              <>
                <div className="break-all">{toSafeText(detail.url)}</div>
                {content && <pre className="whitespace-pre-wrap m-0">{content}</pre>}
              </>
            )
          })()}

          {detail?.type === 'todo' && (
            <div className="flex flex-col gap-1">
              {(Array.isArray(detail.todos) ? detail.todos : []).map((t, i) => (
                <div key={i}>
                  [{t?.status === 'completed' ? 'x' : t?.status === 'in_progress' ? '~' : ' '}]{' '}
                  {toSafeText(t?.content)}
                </div>
              ))}
            </div>
          )}

          {detail?.type === 'plan' && (
            <div className="flex flex-col gap-1">
              {detail.title && <div className="font-semibold">{toSafeText(detail.title)}</div>}
              {(Array.isArray(detail.steps) ? detail.steps : []).map((st, i) => (
                <div key={i}>
                  [{toSafeText(st?.status)}] {toSafeText(st?.title)}
                </div>
              ))}
            </div>
          )}

          {!detail && (
            <pre className="whitespace-pre-wrap m-0">
              {safeJsonStringify({ args: toolCall.args, result: toolCall.result }, 4000)}
            </pre>
          )}

          {errorText && (
            <div style={{ color: 'var(--desk-danger)' }}>{errorText}</div>
          )}
        </div>
      )}
    </div>
  )
})
ToolCallCard.displayName = 'ToolCallCard'
