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
import type { AgentToolCallRecord } from '@superagent/shared'

export interface ToolCallCardProps {
  toolCall: AgentToolCallRecord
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

export const ToolCallCard: React.FC<ToolCallCardProps> = React.memo(({ toolCall }) => {
  const [expanded, setExpanded] = useState(
    toolCall.status === 'error' || toolCall.status === 'waiting-approval'
  )

  const display = useMemo(
    () => formatToolCallDisplay(toolCall),
    [toolCall]
  )

  const detail = useMemo(() => {
    if (!expanded) return null
    return (
      toolCall.detail ??
      buildToolCallDetail({
        name: toolCall.name,
        kind: display.kind,
        args: toolCall.args,
        result: toolCall.result,
        locations: toolCall.locations,
      })
    )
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

  return (
    <div className="m-card overflow-hidden text-[length:var(--desk-fs-sm)]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full px-2.5 py-2 flex items-center gap-2 text-left"
      >
        <Icon size={13} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
        <span className="font-medium shrink-0">{display.displayName}</span>
        {display.summary && (
          <span
            className="truncate flex-1 font-mono text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {display.summary}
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
          {detail?.type === 'shell' && (
            <>
              <div className="font-semibold break-all">
                $ {stripShellWrapperPrefix(detail.command)}
              </div>
              {detail.exitCode !== undefined && detail.exitCode !== null && (
                <div style={{ color: detail.exitCode === 0 ? 'var(--desk-success)' : 'var(--desk-danger)' }}>
                  exit {detail.exitCode}
                </div>
              )}
              {detail.output && <pre className="whitespace-pre-wrap m-0">{detail.output}</pre>}
            </>
          )}

          {detail?.type === 'edit' && (() => {
            const lines = detail.unifiedDiff
              ? parseUnifiedDiff(detail.unifiedDiff)
              : buildLineDiff(detail.oldString ?? '', detail.newString ?? '')
            return (
              <div className="flex flex-col">
                {detail.filePath && (
                  <div className="mb-1" style={{ color: 'var(--desk-text-secondary)' }}>
                    {detail.filePath}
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
                    {line.content}
                  </div>
                ))}
              </div>
            )
          })()}

          {detail?.type === 'read' && (
            <>
              {detail.filePath && (
                <div style={{ color: 'var(--desk-text-secondary)' }}>{detail.filePath}</div>
              )}
              {detail.content && (
                <pre className="whitespace-pre-wrap m-0">{detail.content.slice(0, 4000)}</pre>
              )}
            </>
          )}

          {detail?.type === 'write' && (
            <>
              {detail.filePath && (
                <div style={{ color: 'var(--desk-text-secondary)' }}>{detail.filePath}</div>
              )}
              {detail.content && (
                <pre className="whitespace-pre-wrap m-0">{detail.content.slice(0, 4000)}</pre>
              )}
            </>
          )}

          {detail?.type === 'search' && (
            <>
              {detail.query && <div>query: {detail.query}</div>}
              {detail.filePaths && detail.filePaths.length > 0 && (
                <div>{detail.filePaths.slice(0, 30).join('\n')}</div>
              )}
              {detail.content && <pre className="whitespace-pre-wrap m-0">{detail.content.slice(0, 4000)}</pre>}
            </>
          )}

          {detail?.type === 'fetch' && (
            <>
              <div className="break-all">{detail.url}</div>
              {detail.content && <pre className="whitespace-pre-wrap m-0">{detail.content.slice(0, 4000)}</pre>}
            </>
          )}

          {detail?.type === 'todo' && (
            <div className="flex flex-col gap-1">
              {detail.todos.map((t, i) => (
                <div key={i}>
                  [{t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] {t.content}
                </div>
              ))}
            </div>
          )}

          {detail?.type === 'plan' && (
            <div className="flex flex-col gap-1">
              {detail.title && <div className="font-semibold">{detail.title}</div>}
              {detail.steps.map((st, i) => (
                <div key={i}>
                  [{st.status}] {st.title}
                </div>
              ))}
            </div>
          )}

          {!detail && (
            <pre className="whitespace-pre-wrap m-0">
              {JSON.stringify({ args: toolCall.args, result: toolCall.result }, null, 2).slice(0, 4000)}
            </pre>
          )}

          {toolCall.error && (
            <div style={{ color: 'var(--desk-danger)' }}>{toolCall.error}</div>
          )}
        </div>
      )}
    </div>
  )
})
ToolCallCard.displayName = 'ToolCallCard'
