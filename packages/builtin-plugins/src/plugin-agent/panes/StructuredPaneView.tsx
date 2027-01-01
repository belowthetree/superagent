import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, Check, ChevronDown, ChevronRight, Copy, Search } from 'lucide-react'
import type { SessionPaneDetail } from '@superagent/shared'
import { useI18n } from '../../i18n'

type SortDir = 'none' | 'asc' | 'desc'

interface TableDataShape {
  columns: Array<{ key: string; label?: string }>
  rows: Array<Record<string, unknown>>
}

interface LogEntryShape {
  ts?: string | number
  level?: string
  message: string
  meta?: Record<string, unknown>
}

function normalizeTableData(data: unknown): TableDataShape {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as { columns?: unknown; rows?: unknown }
    const rawCols = Array.isArray(rec.columns) ? rec.columns : []
    const rawRows = Array.isArray(rec.rows) ? rec.rows : []
    const columns = rawCols.map((c, idx) => {
      if (typeof c === 'string') return { key: c, label: c }
      if (c && typeof c === 'object') {
        const co = c as { key?: unknown; label?: unknown }
        const key = typeof co.key === 'string' ? co.key : String(idx)
        return { key, label: typeof co.label === 'string' ? co.label : key }
      }
      return { key: String(idx), label: String(idx) }
    })
    const rows = rawRows.map((r) => {
      if (Array.isArray(r)) {
        const obj: Record<string, unknown> = {}
        columns.forEach((col, i) => {
          obj[col.key] = r[i]
        })
        return obj
      }
      return r && typeof r === 'object' ? (r as Record<string, unknown>) : { value: r }
    })
    return { columns, rows }
  }
  return { columns: [], rows: [] }
}

function normalizeLogEntries(data: unknown): LogEntryShape[] {
  const arr =
    Array.isArray(data)
      ? data
      : data && typeof data === 'object' && Array.isArray((data as { entries?: unknown }).entries)
        ? ((data as { entries: unknown[] }).entries)
        : []
  return arr.map((item) => {
    if (typeof item === 'string') return { level: 'info', message: item }
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      return {
        ...(typeof rec.ts === 'string' || typeof rec.ts === 'number' ? { ts: rec.ts } : {}),
        level: typeof rec.level === 'string' ? rec.level.toLowerCase() : 'info',
        message: typeof rec.message === 'string' ? rec.message : JSON.stringify(item),
        ...(rec.meta && typeof rec.meta === 'object' && !Array.isArray(rec.meta)
          ? { meta: rec.meta as Record<string, unknown> }
          : {}),
      }
    }
    return { level: 'info', message: String(item) }
  })
}

function formatCellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function isNumericCell(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value)
}

function matchesSearch(
  value: unknown,
  needle: string,
  cache: WeakMap<object, boolean>
): boolean {
  if (!needle) return true
  if (value === null || value === undefined) return String(value).includes(needle)
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).toLowerCase().includes(needle)
  }
  if (typeof value === 'object') {
    const obj = value as object
    const hit = cache.get(obj)
    if (hit !== undefined) return hit
    let matched = false
    if (Array.isArray(obj)) {
      matched = obj.some((v) => matchesSearch(v, needle, cache))
    } else {
      matched = Object.entries(obj as Record<string, unknown>).some(
        ([k, v]) => k.toLowerCase().includes(needle) || matchesSearch(v, needle, cache)
      )
    }
    cache.set(obj, matched)
    return matched
  }
  return false
}

const JsonTreeNode: React.FC<{
  nodeKey: string
  path: string
  value: unknown
  depth: number
  needle: string
  matchCache: WeakMap<object, boolean>
  onCopy: (text: string) => void
}> = React.memo(({ nodeKey, path, value, depth, needle, matchCache, onCopy }) => {
  const isObject = value !== null && typeof value === 'object'
  const [expanded, setExpanded] = useState(depth <= 2)
  const effectiveExpanded = needle ? true : expanded

  if (
    needle &&
    !nodeKey.toLowerCase().includes(needle) &&
    !matchesSearch(value, needle, matchCache)
  ) {
    return null
  }

  if (!isObject) {
    const color =
      value === null
        ? 'var(--desk-text-tertiary)'
        : typeof value === 'number'
          ? 'var(--desk-info)'
          : typeof value === 'boolean'
            ? 'var(--desk-warning)'
            : 'var(--desk-success)'
    return (
      <div className="flex items-start gap-1.5 py-0.5 leading-snug group" style={{ paddingLeft: `${depth * 14}px` }}>
        <span className="shrink-0 font-mono" style={{ color: 'var(--desk-text-secondary)' }}>
          {nodeKey}:
        </span>
        <span
          className={`font-mono break-all ${typeof value === 'number' ? 'tabular-nums' : ''}`}
          style={{ color }}
        >
          {typeof value === 'string' ? JSON.stringify(value) : String(value)}
        </span>
        <button
          type="button"
          onClick={() => onCopy(path)}
          className="opacity-0 group-hover:opacity-100 px-1 rounded-xs cursor-pointer text-[length:var(--desk-fs-xs)]"
          style={{ color: 'var(--desk-text-tertiary)' }}
          title={path}
        >
          path
        </button>
      </div>
    )
  }

  const isArr = Array.isArray(value)
  const entries = isArr
    ? value.map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>)

  return (
    <div>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex items-center gap-1 py-0.5 w-full text-left cursor-pointer hover:opacity-80"
        style={{ paddingLeft: `${depth * 14}px` }}
      >
        {effectiveExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span className="font-mono font-medium" style={{ color: 'var(--desk-text-primary)' }}>
          {nodeKey}
        </span>
        <span
          className="font-mono tabular-nums text-[length:var(--desk-fs-xs)]"
          style={{ color: 'var(--desk-text-tertiary)' }}
        >
          {isArr ? `[${entries.length}]` : `{${entries.length}}`}
        </span>
      </button>
      {effectiveExpanded &&
        entries.map(([k, v]) => (
          <JsonTreeNode
            key={k}
            nodeKey={k}
            path={isArr ? `${path}[${k}]` : `${path}.${k}`}
            value={v}
            depth={depth + 1}
            needle={needle}
            matchCache={matchCache}
            onCopy={onCopy}
          />
        ))}
    </div>
  )
})

export interface StructuredPaneViewProps {
  pane: SessionPaneDetail
  onCopyText?: (text: string) => Promise<void> | void
}

const StructuredPaneViewInner: React.FC<StructuredPaneViewProps> = ({ pane, onCopyText }) => {
  const { l, t } = useI18n()
  const [search, setSearch] = useState('')
  const deferredSearch = useDeferredValue(search)
  const [sortCol, setSortCol] = useState<string | null>(null)
  const [sortDir, setSortDir] = useState<SortDir>('none')
  const [logLevel, setLogLevel] = useState<'all' | 'debug' | 'info' | 'warn' | 'error'>('all')
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const format = pane.payload.kind === 'structured' ? pane.payload.format : 'json'
  const data = pane.payload.kind === 'structured' ? pane.payload.data : null
  const needle = deferredSearch.trim().toLowerCase()
  const matchCache = useMemo(() => new WeakMap<object, boolean>(), [needle, data])

  const copyText = (text: string) => {
    const run = async () => {
      if (onCopyText) {
        await onCopyText(text)
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      }
    }
    void run()
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null
          setCopied(false)
        }, 1200)
      })
      .catch(() => undefined)
  }

  const tableData = useMemo(() => normalizeTableData(data), [data])
  const filteredRows = useMemo(() => {
    const rows = needle
      ? tableData.rows.filter((r) =>
          tableData.columns.some((c) => formatCellText(r[c.key]).toLowerCase().includes(needle))
        )
      : tableData.rows
    if (!sortCol || sortDir === 'none') return rows
    return [...rows].sort((a, b) => {
      const av = a[sortCol]
      const bv = b[sortCol]
      let cmp = 0
      if (isNumericCell(av) && isNumericCell(bv)) {
        cmp = (av as number) - (bv as number)
      } else {
        cmp = formatCellText(av).localeCompare(formatCellText(bv))
      }
      return sortDir === 'asc' ? cmp : -cmp
    })
  }, [tableData, needle, sortCol, sortDir])

  const logEntries = useMemo(() => normalizeLogEntries(data), [data])
  const filteredLogs = useMemo(() => {
    return logEntries.filter((entry) => {
      if (logLevel !== 'all' && entry.level !== logLevel) return false
      if (needle && !entry.message.toLowerCase().includes(needle)) return false
      return true
    })
  }, [logEntries, logLevel, needle])

  const cycleSort = (key: string) => {
    if (sortCol !== key) {
      setSortCol(key)
      setSortDir('asc')
      return
    }
    setSortDir((d) => (d === 'asc' ? 'desc' : d === 'desc' ? 'none' : 'asc'))
  }

  const getLogBadgeStyle = (level?: string): React.CSSProperties => {
    if (level === 'error') {
      return { background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' }
    }
    if (level === 'warn' || level === 'warning') {
      return { background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }
    }
    if (level === 'info') {
      return { background: 'var(--desk-info-soft)', color: 'var(--desk-info)' }
    }
    return { background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0">
      <div
        className="shrink-0 flex items-center gap-2 px-3 py-1.5 flex-wrap"
        style={{
          background: 'var(--desk-bg-sunken)',
          borderBottom: '1px solid var(--desk-separator)',
        }}
      >
        <div className="relative flex-1 min-w-[140px]">
          <Search
            size={12}
            className="absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--desk-text-tertiary)' }}
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={
              format === 'json'
                ? l('搜索键或值…', 'Filter keys or values…')
                : format === 'table'
                  ? l('筛选行…', 'Filter rows…')
                  : l('搜索日志…', 'Filter logs…')
            }
            className="desk-field h-7 pl-7 pr-2 text-[length:var(--desk-fs-sm)]"
          />
        </div>

        {format === 'log' && (
          <div className="desk-segmented h-7">
            {(['all', 'debug', 'info', 'warn', 'error'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                data-active={logLevel === lvl ? 'true' : 'false'}
                onClick={() => setLogLevel(lvl)}
                className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)] uppercase"
              >
                {lvl}
              </button>
            ))}
          </div>
        )}

        <button
          type="button"
          onClick={() => copyText(JSON.stringify(data, null, 2) ?? '')}
          className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable shrink-0"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? t('common.copied') : l('复制 JSON', 'Copy JSON')}</span>
        </button>
      </div>

      <div
        className="flex-1 min-h-0 min-w-0 overflow-auto desk-reply-scroll p-3 desk-chat-selectable select-text cursor-text"
        style={{ background: 'var(--desk-bg-surface)', fontSize: 'var(--desk-fs-sm)' }}
      >
        {format === 'json' && (
          <div style={{ fontSize: 'var(--desk-fs-code)' }}>
            <JsonTreeNode
              nodeKey="root"
              path="$"
              value={data}
              depth={0}
              needle={needle}
              matchCache={matchCache}
              onCopy={copyText}
            />
          </div>
        )}

        {format === 'table' && (
          <div
            className="rounded-lg overflow-x-auto"
            style={{ border: '1px solid var(--desk-border)' }}
          >
            <table className="w-full border-collapse text-[length:var(--desk-fs-sm)]">
              <thead style={{ background: 'var(--desk-bg-control)' }}>
                <tr>
                  {tableData.columns.map((col) => {
                    const activeSort = sortCol === col.key && sortDir !== 'none'
                    return (
                      <th
                        key={col.key}
                        className="px-2.5 py-1.5 text-left font-medium whitespace-nowrap"
                        style={{ borderBottom: '1px solid var(--desk-separator)' }}
                      >
                        <button
                          type="button"
                          onClick={() => cycleSort(col.key)}
                          className="inline-flex items-center gap-1 cursor-pointer hover:opacity-80"
                        >
                          <span>{col.label || col.key}</span>
                          {activeSort && (sortDir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                        </button>
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {filteredRows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    style={{
                      borderTop: rIdx > 0 ? '1px solid var(--desk-separator)' : undefined,
                      background: rIdx % 2 === 1 ? 'var(--desk-bg-card-solid)' : undefined,
                    }}
                  >
                    {tableData.columns.map((col) => {
                      const val = row[col.key]
                      return (
                        <td
                          key={col.key}
                          className={`px-2.5 py-1.5 align-top [overflow-wrap:anywhere] ${
                            isNumericCell(val) ? 'tabular-nums font-mono text-right' : ''
                          }`}
                        >
                          {formatCellText(val)}
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
            {filteredRows.length === 0 && (
              <div className="desk-empty py-6 text-[length:var(--desk-fs-sm)]">
                {l('无匹配数据', 'No matching rows')}
              </div>
            )}
          </div>
        )}

        {format === 'log' && (
          <div className="flex flex-col gap-1 font-mono text-[length:var(--desk-fs-code)]">
            {filteredLogs.map((entry, idx) => (
              <div
                key={idx}
                className="flex items-start gap-2 px-2 py-1 rounded-xs"
                style={{ background: idx % 2 === 1 ? 'var(--desk-bg-card-solid)' : undefined }}
              >
                {entry.ts !== undefined && (
                  <span
                    className="shrink-0 tabular-nums"
                    style={{ color: 'var(--desk-text-tertiary)' }}
                  >
                    {String(entry.ts)}
                  </span>
                )}
                <span
                  className="shrink-0 px-1.5 py-0.5 rounded-xs uppercase text-[length:var(--desk-fs-xs)] font-medium leading-none"
                  style={getLogBadgeStyle(entry.level)}
                >
                  {entry.level || 'info'}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                  {entry.message}
                </span>
              </div>
            ))}
            {filteredLogs.length === 0 && (
              <div className="desk-empty py-6 text-[length:var(--desk-fs-sm)]">
                {l('无匹配日志', 'No matching log entries')}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export const StructuredPaneView = React.memo(StructuredPaneViewInner)
export default StructuredPaneView
