import React, { useEffect, useMemo, useRef, useState } from 'react'
import { Brain, Check, Copy, Loader2, X } from 'lucide-react'
import {
  MAX_MEMORY_LINES,
  MAX_MEMORY_LINE_CHARS,
  normalizeMemoryLine,
  type AgentMemoryEntry,
} from '@superagent/shared'
import { useI18n } from '../i18n'

export interface ParsedMemoryFullText {
  lines: string[]
  rawNonEmptyCount: number
  duplicateCount: number
  overCharLimitLines: number[]
}

export function formatMemoriesToFullText(
  memories: readonly Pick<AgentMemoryEntry, 'text'>[]
): string {
  return memories
    .map((m) => String(m.text ?? '').replace(/\r?\n+/g, ' '))
    .filter((line) => line.length > 0)
    .join('\n')
}

export function parseFullTextToMemoryLines(
  rawText: string,
  maxLineChars = MAX_MEMORY_LINE_CHARS
): ParsedMemoryFullText {
  const rawLines = String(rawText ?? '').split(/\r?\n/)
  const lines: string[] = []
  const seen = new Set<string>()
  let rawNonEmptyCount = 0
  let duplicateCount = 0
  const overCharLimitLines: number[] = []

  for (let i = 0; i < rawLines.length; i += 1) {
    const collapsed = rawLines[i]
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^(?:[-*•·]\s*|\d+(?:[.)]\s+|、\s*))/, '')
      .trim()
    if (!collapsed) continue
    rawNonEmptyCount += 1
    if (collapsed.length > maxLineChars) {
      overCharLimitLines.push(i + 1)
    }
    const normalized = normalizeMemoryLine(rawLines[i], maxLineChars)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) {
      duplicateCount += 1
      continue
    }
    seen.add(key)
    lines.push(normalized)
  }

  return {
    lines,
    rawNonEmptyCount,
    duplicateCount,
    overCharLimitLines,
  }
}

export interface LongTermMemoryModalProps {
  memories: readonly AgentMemoryEntry[]
  maxLines?: number
  maxLineChars?: number
  saving?: boolean
  error?: string | null
  onCopyText?: (text: string) => Promise<void> | void
  onSave: (lines: Array<{ text: string }>) => Promise<void> | void
  onClose: () => void
}

export const LongTermMemoryModal: React.FC<LongTermMemoryModalProps> = ({
  memories,
  maxLines = MAX_MEMORY_LINES,
  maxLineChars = MAX_MEMORY_LINE_CHARS,
  saving = false,
  error = null,
  onCopyText,
  onSave,
  onClose,
}) => {
  const { l, t, formatDateTime } = useI18n()
  const baselineText = useMemo(() => formatMemoriesToFullText(memories), [memories])
  const [draftText, setDraftText] = useState<string>(baselineText)
  const prevBaselineRef = useRef<string>(baselineText)
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (baselineText !== prevBaselineRef.current) {
      if (draftText === prevBaselineRef.current) {
        setDraftText(baselineText)
      }
      prevBaselineRef.current = baselineText
    }
  }, [baselineText, draftText])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
    }
  }, [])

  const parsed = useMemo(
    () => parseFullTextToMemoryLines(draftText, maxLineChars),
    [draftText, maxLineChars]
  )
  const isDirty = draftText !== baselineText
  const isOverLimit = parsed.lines.length > maxLines
  const canSave = !saving && isDirty && !isOverLimit

  const latestUpdatedAt = useMemo(() => {
    let latest = 0
    for (const m of memories) {
      if (typeof m.updatedAt === 'number' && m.updatedAt > latest) {
        latest = m.updatedAt
      }
    }
    return latest > 0 ? latest : null
  }, [memories])

  const triggerSave = () => {
    if (!canSave) return
    void onSave(parsed.lines.map((text) => ({ text })))
  }

  const handleCopy = () => {
    if (!onCopyText || !draftText.trim()) return
    void Promise.resolve(onCopyText(draftText)).then(() => {
      setCopied(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        setCopied(false)
      }, 1500)
    })
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-5 desk-scrim"
      style={{ zIndex: 1200 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={l('透明长期记忆', 'Long-Term Memory')}
        data-memory-modal="open"
        className="w-full max-w-[680px] max-h-[min(82vh,640px)] rounded-2xl flex flex-col overflow-hidden desk-modal"
      >
        {/* 头部 */}
        <div
          className="px-4 py-3 flex items-center justify-between gap-2 shrink-0"
          style={{ borderBottom: '1px solid var(--desk-separator)' }}
        >
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <Brain size={15} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
            <span className="font-semibold text-[13.5px] truncate">
              {l('透明长期记忆', 'Long-Term Memory')}
            </span>
            <span
              className={`desk-chip text-[10.5px] tabular-nums shrink-0 ${
                parsed.lines.length >= maxLines ? 'desk-chip-warning' : ''
              }`}
            >
              {l('{count} / {max} 行', '{count} / {max} lines', {
                count: parsed.lines.length,
                max: maxLines,
              })}
            </span>
            {isDirty && (
              <span className="desk-chip text-[10.5px] shrink-0">
                {l('已修改', 'Modified')}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
            aria-label={t('common.close')}
          >
            <X size={14} />
          </button>
        </div>

        {/* 说明栏 */}
        <div
          className="px-4 py-2 flex items-center justify-between gap-3 text-[11px] shrink-0 flex-wrap"
          style={{
            borderBottom: '1px solid var(--desk-separator)',
            color: 'var(--desk-text-secondary)',
          }}
        >
          <span>
            {l(
              '每行一条记忆，最多 {max} 行（userdata/agent/memory.json）',
              'One memory per line, up to {max} lines (userdata/agent/memory.json)',
              { max: maxLines }
            )}
          </span>
          {latestUpdatedAt !== null && (
            <span className="tabular-nums shrink-0">
              {l('最近更新：{time}', 'Last updated: {time}', {
                time: formatDateTime(latestUpdatedAt),
              })}
            </span>
          )}
        </div>

        {/* 校验提示与正文编辑区 */}
        <div className="flex-1 min-h-0 flex flex-col gap-2 p-4 overflow-y-auto">
          {isOverLimit && (
            <div
              role="alert"
              className="text-[11.5px] px-3 py-2 rounded-lg shrink-0"
              style={{
                background: 'var(--desk-warning-soft)',
                color: 'var(--desk-warning)',
                border: '1px solid var(--desk-warning)',
              }}
            >
              {l(
                '当前 {count}/{max} 行，超出上限（最多 {max} 行），请精简或合并后再保存',
                'Currently {count}/{max} lines (limit is {max}). Condense or merge lines before saving.',
                { count: parsed.lines.length, max: maxLines }
              )}
            </div>
          )}

          {parsed.duplicateCount > 0 && (
            <div
              className="text-[11.5px] px-3 py-1.5 rounded-lg shrink-0"
              style={{
                background: 'var(--desk-bg-control)',
                color: 'var(--desk-text-secondary)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              {l(
                '检测到 {count} 条重复记忆，保存时将自动去重合并',
                '{count} duplicate line(s) detected and will be merged on save',
                { count: parsed.duplicateCount }
              )}
            </div>
          )}

          {parsed.overCharLimitLines.length > 0 && (
            <div
              className="text-[11.5px] px-3 py-1.5 rounded-lg shrink-0"
              style={{
                background: 'var(--desk-bg-control)',
                color: 'var(--desk-text-secondary)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              {l(
                '第 {lines} 行超过 {maxChars} 字符，保存时将按单行上限自动截断',
                'Line(s) {lines} exceed {maxChars} characters and will be truncated on save',
                {
                  lines: parsed.overCharLimitLines.join(', '),
                  maxChars: maxLineChars,
                }
              )}
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="text-[11.5px] px-3 py-2 rounded-lg shrink-0"
              style={{
                background: 'var(--desk-danger-soft)',
                color: 'var(--desk-danger)',
                border: '1px solid var(--desk-danger)',
              }}
            >
              {error}
            </div>
          )}

          <textarea
            data-memory-editor="true"
            autoFocus
            value={draftText}
            onChange={(e) => setDraftText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault()
                triggerSave()
              }
            }}
            placeholder={l(
              '每行输入一条长期记忆，例如：\n默认使用 TypeScript\n副屏默认打开浏览器',
              'Enter one long-term memory per line, e.g.:\nPrefer TypeScript by default\nOpen browser on the secondary display'
            )}
            className="desk-field flex-1 min-h-[280px] w-full resize-none leading-relaxed text-[12.5px] p-3 rounded-xl"
            style={{
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
            }}
          />
        </div>

        {/* 底部操作栏 */}
        <div
          className="px-4 py-2.5 flex items-center justify-between gap-2 shrink-0 flex-wrap"
          style={{ borderTop: '1px solid var(--desk-separator)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('Ctrl+Enter 保存 · Esc 关闭', 'Ctrl+Enter Save · Esc Close')}
            </span>
            {onCopyText && draftText.trim().length > 0 && (
              <button
                type="button"
                onClick={handleCopy}
                className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable flex items-center gap-1"
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>
                  {copied
                    ? l('已复制', 'Copied')
                    : l('复制全文', 'Copy All')}
                </span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="desk-btn desk-btn-sm desk-pressable"
            >
              {t('common.cancel')}
            </button>
            <button
              type="button"
              onClick={triggerSave}
              disabled={!canSave}
              className="desk-btn desk-btn-sm desk-btn-primary desk-pressable flex items-center gap-1"
            >
              {saving ? <Loader2 size={12} className="animate-spin" /> : <Check size={12} />}
              <span>{t('common.save')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
