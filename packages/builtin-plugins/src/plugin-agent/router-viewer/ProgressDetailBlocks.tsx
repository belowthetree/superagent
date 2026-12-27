import React from 'react'
import { AlertCircle, CheckCircle2, Clock, ExternalLink, Loader2, XCircle } from 'lucide-react'
import type { ProgressStatus, TriggerDetailBlock } from '@superagent/shared'
import { MarkdownMessage } from '../MarkdownMessage'
import { useI18n } from '../../i18n'

function isSafeHttpUrl(url?: string): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim())
}

function StatusIcon({ status }: { status?: ProgressStatus }) {
  if (status === 'running') {
    return <Loader2 size={12} className="animate-spin shrink-0" style={{ color: 'var(--desk-accent)' }} />
  }
  if (status === 'success') {
    return <CheckCircle2 size={12} className="shrink-0" style={{ color: 'var(--desk-success)' }} />
  }
  if (status === 'failed') {
    return <XCircle size={12} className="shrink-0" style={{ color: 'var(--desk-danger)' }} />
  }
  if (status === 'warning') {
    return <AlertCircle size={12} className="shrink-0" style={{ color: 'var(--desk-warning)' }} />
  }
  return <Clock size={12} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
}

function formatDuration(ms?: number): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${Math.round(ms / 1000)}s`
}

export const ProgressDetailBlocks: React.FC<{ blocks: TriggerDetailBlock[] }> = ({ blocks }) => {
  const { l, formatDateTime } = useI18n()
  if (!blocks || blocks.length === 0) return null

  return (
    <div className="flex flex-col gap-2 pt-2">
      {blocks.map((block, idx) => (
        <div
          key={`${block.type}-${idx}`}
          className="rounded-lg p-2.5 flex flex-col gap-1.5"
          style={{
            background: 'var(--desk-bg-control)',
            border: '1px solid var(--desk-border)',
          }}
        >
          {block.title && (
            <div
              className="font-semibold"
              style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
            >
              {block.title}
            </div>
          )}

          {block.type === 'kv' && (
            <div className="flex flex-col gap-1">
              {block.rows.map((row, rIdx) => (
                <div key={rIdx} className="flex items-start justify-between gap-3" style={{ fontSize: 'var(--desk-fs-xs)' }}>
                  <span className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }}>
                    {row.label}
                  </span>
                  {isSafeHttpUrl(row.url) ? (
                    <a
                      href={row.url}
                      target="_blank"
                      rel="noreferrer"
                      className={`inline-flex items-center gap-1 underline truncate ${row.mono ? 'font-mono' : ''}`}
                      style={{ color: 'var(--desk-accent)' }}
                    >
                      <span className="truncate">{row.value}</span>
                      <ExternalLink size={10} className="shrink-0" />
                    </a>
                  ) : (
                    <span className={`text-right break-all ${row.mono ? 'font-mono' : ''}`}>
                      {row.value}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {block.type === 'steps' && (
            <div className="flex flex-col gap-1">
              {block.steps.map((step) => {
                const dur = formatDuration(step.durationMs)
                return (
                  <div
                    key={step.id}
                    className="flex items-center justify-between gap-2"
                    style={{ fontSize: 'var(--desk-fs-xs)' }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <StatusIcon status={step.status} />
                      <span className="truncate whitespace-pre">{step.label}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0" style={{ color: 'var(--desk-text-secondary)' }}>
                      {step.detail && <span className="truncate max-w-[160px]">{step.detail}</span>}
                      {dur && <span className="tabular-nums">{dur}</span>}
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {block.type === 'log-tail' && (
            <pre
              className="font-mono overflow-x-auto max-h-48 rounded p-2 m-0"
              style={{
                fontSize: 'var(--desk-fs-code)',
                background: 'var(--desk-bg-solid)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              {block.lines.join('\n')}
              {block.truncated ? `\n... (${l('已截断', 'truncated')})` : ''}
            </pre>
          )}

          {block.type === 'markdown' && (
            <div style={{ fontSize: 'var(--desk-fs-sm)' }}>
              <MarkdownMessage content={block.content} />
            </div>
          )}

          {block.type === 'timeline' && (
            <div className="flex flex-col gap-1.5">
              {block.events.map((ev, eIdx) => (
                <div
                  key={eIdx}
                  className="flex items-start justify-between gap-2"
                  style={{ fontSize: 'var(--desk-fs-xs)' }}
                >
                  <div className="flex items-start gap-1.5 min-w-0">
                    <StatusIcon status={ev.status} />
                    <div className="min-w-0">
                      <div className="truncate">{ev.label}</div>
                      {ev.detail && (
                        <div className="truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                          {ev.detail}
                        </div>
                      )}
                    </div>
                  </div>
                  <span className="shrink-0 tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                    {ev.ts > 0
                      ? formatDateTime(ev.ts, {
                          hour12: false,
                          month: '2-digit',
                          day: '2-digit',
                          hour: '2-digit',
                          minute: '2-digit',
                        })
                      : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
