import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { common as lowlightCommon, createLowlight } from 'lowlight'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Columns2,
  Copy,
  FileCode2,
  RefreshCw,
  Rows2,
  Search,
  WrapText,
  X,
} from 'lucide-react'
import {
  PANE_LAYOUT_BREAKPOINTS,
  buildSplitDiffRows,
  inferCodeLanguageFromPath,
  parseMultiFileUnifiedDiff,
  resolveLowlightLanguageName,
  splitHastToLineTokens,
  type HighlightHastNode,
  type HighlightLineToken,
  type PaneDiffLine,
  type PaneDiffSegment,
  type ParsedDiffFile,
  type SessionPaneDetail,
  type SessionPaneDiffFile,
  type SessionPaneDiffViewMode,
  type SplitDiffCell,
} from '@superagent/shared'
import { useI18n } from '../../i18n'

const MAX_RENDERED_DIFF_LINES = 1500
const CODE_WINDOW_RADIUS = 300
const CODE_WINDOW_EXPAND_STEP = 400
const lowlight = createLowlight(lowlightCommon)

function resolveHighlightLang(rawLang?: string, filePath?: string): string | null {
  const normalized = resolveLowlightLanguageName(rawLang, filePath)
  if (!normalized) return null
  return lowlight.registered(normalized) ? normalized : null
}

function computeCodeWindow(
  totalLines: number,
  centerLine: number | undefined
): { start: number; end: number } {
  if (totalLines <= MAX_RENDERED_DIFF_LINES) {
    return { start: 0, end: totalLines }
  }
  const anchor = centerLine ? Math.max(0, Math.min(totalLines - 1, centerLine - 1)) : 0
  const start = Math.max(0, anchor - CODE_WINDOW_RADIUS)
  const end = Math.min(totalLines, start + CODE_WINDOW_RADIUS * 2)
  return { start: Math.max(0, end - CODE_WINDOW_RADIUS * 2), end }
}

function parseLineJumpQuery(raw: string): { startLine: number; endLine: number } | null {
  const m = /^:(\d+)(?:-(\d+))?$/.exec(raw.trim())
  if (!m) return null
  const s = Number.parseInt(m[1], 10)
  const e = m[2] ? Number.parseInt(m[2], 10) : s
  if (!Number.isFinite(s) || s < 1) return null
  return { startLine: Math.min(s, e), endLine: Math.max(s, e) }
}

function renderTokenSlice(
  tokens: readonly HighlightLineToken[] | undefined,
  fallback: string,
  needle: string,
  keyPrefix: string
): React.ReactNode {
  const renderPiece = (text: string, className: string | undefined, key: string): React.ReactNode => {
    if (!needle || !text) {
      return className ? <span key={key} className={className}>{text}</span> : text
    }
    const lower = text.toLowerCase()
    let pos = 0
    let idx = lower.indexOf(needle, pos)
    if (idx < 0) {
      return className ? <span key={key} className={className}>{text}</span> : text
    }
    const parts: React.ReactNode[] = []
    let segIdx = 0
    while (idx >= 0) {
      if (idx > pos) parts.push(text.slice(pos, idx))
      parts.push(
        <mark
          key={`${key}-m${segIdx}`}
          className="rounded-xs px-0"
          style={{ background: 'var(--desk-warning-soft)', color: 'inherit' }}
        >
          {text.slice(idx, idx + needle.length)}
        </mark>
      )
      pos = idx + needle.length
      segIdx += 1
      idx = lower.indexOf(needle, pos)
    }
    if (pos < text.length) parts.push(text.slice(pos))
    return className ? <span key={key} className={className}>{parts}</span> : <React.Fragment key={key}>{parts}</React.Fragment>
  }
  if (!tokens || tokens.length === 0) {
    return fallback ? renderPiece(fallback, undefined, `${keyPrefix}-f`) : ' '
  }
  return tokens.map((tok, i) => renderPiece(tok.text, tok.className, `${keyPrefix}-t${i}`))
}

interface HastLikeNode {
  type?: string
  tagName?: string
  value?: string
  properties?: { className?: string[] | string }
  children?: HastLikeNode[]
}

function renderHastToReact(node: HastLikeNode, key: string): React.ReactNode {
  if (node.type === 'text') {
    return node.value ?? ''
  }
  if (node.type === 'element' && node.tagName === 'span') {
    const rawCls = node.properties?.className
    const className = Array.isArray(rawCls)
      ? rawCls.join(' ')
      : typeof rawCls === 'string'
        ? rawCls
        : undefined
    const children = (node.children ?? []).map((child, idx) =>
      renderHastToReact(child, `${key}-${idx}`)
    )
    return React.createElement('span', { key, className }, ...children)
  }
  if (Array.isArray(node.children)) {
    return node.children.map((child, idx) => renderHastToReact(child, `${key}-${idx}`))
  }
  return null
}

function highlightCodeBlockTokens(
  lines: readonly string[],
  lang: string | null
): HighlightLineToken[][] | null {
  if (!lang || lines.length === 0) return null
  try {
    const tree = lowlight.highlight(lang, lines.join('\n')) as HighlightHastNode
    return splitHastToLineTokens(tree)
  } catch {
    return null
  }
}

function highlightSingleLine(line: string, lang: string | null, keyPrefix: string): React.ReactNode {
  if (!lang || !line) return line || ' '
  try {
    const tree = lowlight.highlight(lang, line) as HastLikeNode
    return renderHastToReact(tree, keyPrefix)
  } catch {
    return line || ' '
  }
}

function renderWordSegments(
  segments: readonly PaneDiffSegment[] | undefined,
  fallback: string,
  lang: string | null,
  lineType: 'add' | 'remove' | 'context',
  keyPrefix: string
): React.ReactNode {
  if (!segments || segments.length === 0) {
    return highlightSingleLine(fallback, lang, keyPrefix)
  }
  const changedBg =
    lineType === 'add'
      ? 'color-mix(in srgb, var(--desk-success) 26%, transparent)'
      : 'color-mix(in srgb, var(--desk-danger) 26%, transparent)'
  return segments.map((seg, idx) =>
    seg.changed ? (
      <span
        key={`${keyPrefix}-s${idx}`}
        className="rounded-xs"
        style={{ background: changedBg }}
      >
        {seg.text}
      </span>
    ) : (
      <React.Fragment key={`${keyPrefix}-s${idx}`}>{seg.text}</React.Fragment>
    )
  )
}

function getStatusBadge(status: SessionPaneDiffFile['status']): {
  label: string
  style: React.CSSProperties
} {
  switch (status) {
    case 'added':
      return {
        label: 'A',
        style: { background: 'var(--desk-success-soft)', color: 'var(--desk-success)' },
      }
    case 'deleted':
      return {
        label: 'D',
        style: { background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' },
      }
    case 'renamed':
      return {
        label: 'R',
        style: { background: 'var(--desk-info-soft)', color: 'var(--desk-info)' },
      }
    default:
      return {
        label: 'M',
        style: { background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' },
      }
  }
}

function countParsedDiffLines(parsed: ParsedDiffFile | null): number {
  if (!parsed) return 0
  return parsed.hunks.reduce((sum, h) => sum + h.lines.length + 1, 0)
}

export interface DiffCodePaneViewProps {
  pane: SessionPaneDetail
  onCopyText?: (text: string) => Promise<void> | void
  onRefreshPane?: () => void
  refreshing?: boolean
  onLoadDiffFile?: (fileIndex: number) => Promise<void> | void
}

const DiffCodePaneViewInner: React.FC<DiffCodePaneViewProps> = ({
  pane,
  onCopyText,
  onRefreshPane,
  refreshing = false,
  onLoadDiffFile,
}) => {
  const { l, t } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [splitAllowed, setSplitAllowed] = useState(true)
  const [copied, setCopied] = useState(false)
  const [wrapped, setWrapped] = useState(false)
  const [fileFilter, setFileFilter] = useState('')
  const [selectedFileIndex, setSelectedFileIndex] = useState(0)
  const [loadingFileIdx, setLoadingFileIdx] = useState<number | null>(null)
  const [expandedLongFiles, setExpandedLongFiles] = useState<Record<string, boolean>>({})
  const [viewMode, setViewMode] = useState<SessionPaneDiffViewMode>(
    pane.payload.kind === 'diff' ? pane.payload.viewMode : 'unified'
  )

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (pane.payload.kind === 'diff') {
      setViewMode(pane.payload.viewMode)
    }
  }, [pane.id, pane.payload.kind])

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width ?? 0)
      const nextAllowed = w <= 0 || w >= PANE_LAYOUT_BREAKPOINTS.diffSplitMinWidthPx
      setSplitAllowed((prev) => (prev === nextAllowed ? prev : nextAllowed))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const isUntrusted = pane.trustLevel === 'untrusted-trigger'

  const handleCopy = (text: string) => {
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

  // ------------------------------
  // Code 模式（支持多行语法高亮、大文件窗口渲染、搜索/:行号跳转与点击选行）
  // ------------------------------
  const codePayload = pane.payload.kind === 'code' ? pane.payload : null
  const codeScrollRef = useRef<HTMLDivElement>(null)
  const codeSearchInputRef = useRef<HTMLInputElement>(null)
  const codeHlStart = codePayload?.highlightLines?.[0]
  const codeHlEnd = codePayload?.highlightLines?.[1]
  const codeLines = useMemo(
    () => (codePayload ? codePayload.code.replace(/\r\n?/g, '\n').split('\n') : []),
    [codePayload]
  )
  const codeLang = useMemo(
    () =>
      codePayload ? resolveHighlightLang(codePayload.language, codePayload.filePath) : null,
    [codePayload]
  )
  const codeLangBadge = useMemo(
    () => (codePayload ? (codePayload.language || inferCodeLanguageFromPath(codePayload.filePath) || codeLang || 'text') : ''),
    [codePayload, codeLang]
  )
  const [codeSearchOpen, setCodeSearchOpen] = useState(false)
  const [codeSearchQuery, setCodeSearchQuery] = useState('')
  const deferredCodeSearch = useDeferredValue(codeSearchQuery)
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)
  const [selectedRange, setSelectedRange] = useState<[number, number] | null>(null)
  const [selectionAnchor, setSelectionAnchor] = useState<number | null>(null)
  const [windowRange, setWindowRange] = useState<{ start: number; end: number }>(() =>
    computeCodeWindow(codeLines.length, codeHlStart)
  )
  const [pendingScrollLine, setPendingScrollLine] = useState<number | null>(codeHlStart ?? null)
  const [expandAllCode, setExpandAllCode] = useState(false)

  useEffect(() => {
    setExpandAllCode(false)
    setSelectedRange(null)
    setSelectionAnchor(null)
    setWindowRange(computeCodeWindow(codeLines.length, codeHlStart))
    setPendingScrollLine(codeHlStart ?? null)
  }, [pane.id, pane.revision, codeHlStart, codeLines.length])

  const effectiveCodeWindow = useMemo(() => {
    if (expandAllCode || codeLines.length <= MAX_RENDERED_DIFF_LINES) {
      return { start: 0, end: codeLines.length }
    }
    const start = Math.max(0, Math.min(windowRange.start, Math.max(0, codeLines.length - 1)))
    const end = Math.max(start + 1, Math.min(codeLines.length, windowRange.end))
    return { start, end }
  }, [expandAllCode, codeLines.length, windowRange])

  useEffect(() => {
    if (!pendingScrollLine || !codeScrollRef.current) return
    const target = codeScrollRef.current.querySelector(`[data-code-line="${pendingScrollLine}"]`)
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'auto', block: 'center' })
      setPendingScrollLine(null)
    }
  }, [pendingScrollLine, effectiveCodeWindow])

  const codeNeedle = useMemo(() => {
    const raw = deferredCodeSearch.trim()
    if (!raw || raw.startsWith(':')) return ''
    return raw.toLowerCase()
  }, [deferredCodeSearch])

  const codeMatchLines = useMemo<number[]>(() => {
    if (!codePayload || !codeNeedle) return []
    const hits: number[] = []
    for (let i = 0; i < codeLines.length; i += 1) {
      if (codeLines[i].toLowerCase().includes(codeNeedle)) {
        hits.push(i + 1)
      }
    }
    return hits
  }, [codePayload, codeLines, codeNeedle])

  useEffect(() => {
    setActiveMatchIdx(0)
  }, [codeNeedle])

  const activeCodeMatchLine =
    codeMatchLines.length > 0
      ? codeMatchLines[Math.min(activeMatchIdx, codeMatchLines.length - 1)]
      : null

  const ensureCodeLineVisibleAndScroll = useCallback(
    (lineNo: number) => {
      const clamped = Math.max(1, Math.min(codeLines.length, lineNo))
      if (!expandAllCode && (clamped - 1 < effectiveCodeWindow.start || clamped - 1 >= effectiveCodeWindow.end)) {
        setWindowRange(computeCodeWindow(codeLines.length, clamped))
      }
      setPendingScrollLine(clamped)
    },
    [codeLines.length, expandAllCode, effectiveCodeWindow]
  )

  const handleCodeJumpMatch = useCallback(
    (delta: 1 | -1) => {
      if (codeMatchLines.length === 0) return
      const next = (activeMatchIdx + delta + codeMatchLines.length) % codeMatchLines.length
      setActiveMatchIdx(next)
      ensureCodeLineVisibleAndScroll(codeMatchLines[next])
    },
    [codeMatchLines, activeMatchIdx, ensureCodeLineVisibleAndScroll]
  )

  const highlightedWindowTokens = useMemo(() => {
    if (!codePayload) return null
    const slice = codeLines.slice(effectiveCodeWindow.start, effectiveCodeWindow.end)
    if (slice.length > MAX_RENDERED_DIFF_LINES) return null
    return highlightCodeBlockTokens(slice, codeLang)
  }, [codePayload, codeLines, effectiveCodeWindow, codeLang])

  // ------------------------------
  // Diff 模式
  // ------------------------------
  const diffPayload = pane.payload.kind === 'diff' ? pane.payload : null
  const files = diffPayload?.files ?? []
  const clampedIdx = files.length === 0 ? 0 : Math.min(selectedFileIndex, files.length - 1)
  const activeFile = files[clampedIdx]

  useEffect(() => {
    if (!diffPayload || !activeFile || activeFile.unifiedDiff || activeFile.isBinary || !onLoadDiffFile) {
      return
    }
    let cancelled = false
    setLoadingFileIdx(clampedIdx)
    void Promise.resolve(onLoadDiffFile(clampedIdx))
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLoadingFileIdx(null)
      })
    return () => {
      cancelled = true
    }
  }, [diffPayload, activeFile, clampedIdx, onLoadDiffFile])

  const filteredFileEntries = useMemo(() => {
    const q = fileFilter.trim().toLowerCase()
    return files
      .map((file, idx) => ({ file, idx }))
      .filter(({ file }) => !q || file.path.toLowerCase().includes(q))
  }, [files, fileFilter])

  const parsedActiveFile = useMemo<ParsedDiffFile | null>(() => {
    if (!activeFile || !activeFile.unifiedDiff) return null
    const parsed = parseMultiFileUnifiedDiff(activeFile.unifiedDiff, { maxFiles: 1 })
    return parsed.files[0] ?? null
  }, [activeFile])

  const totalParsedLines = useMemo(() => countParsedDiffLines(parsedActiveFile), [parsedActiveFile])
  const isLongFile = totalParsedLines > MAX_RENDERED_DIFF_LINES
  const isLongExpanded = Boolean(activeFile && expandedLongFiles[activeFile.path])
  const effectiveSplitAllowed = splitAllowed
  const activeViewMode: SessionPaneDiffViewMode =
    viewMode === 'split' && effectiveSplitAllowed ? 'split' : 'unified'

  const activeDiffLang = useMemo(
    () =>
      activeFile && !isLongFile
        ? resolveHighlightLang(activeFile.language, activeFile.path)
        : null,
    [activeFile, isLongFile]
  )

  const splitRows = useMemo(
    () =>
      parsedActiveFile && activeViewMode === 'split'
        ? buildSplitDiffRows(parsedActiveFile.hunks)
        : [],
    [parsedActiveFile, activeViewMode]
  )

  const unifiedLineNodes = useMemo<React.ReactNode[][]>(() => {
    if (!parsedActiveFile || activeViewMode !== 'unified' || (isLongFile && !isLongExpanded)) {
      return []
    }
    return parsedActiveFile.hunks.map((hunk, hIdx) =>
      hunk.lines.map((line, lIdx) => {
        const key = `u-${hIdx}-${lIdx}`
        return line.type === 'add' || line.type === 'remove'
          ? renderWordSegments(line.segments, line.content, activeDiffLang, line.type, key)
          : highlightSingleLine(line.content, activeDiffLang, key)
      })
    )
  }, [parsedActiveFile, activeViewMode, isLongFile, isLongExpanded, activeDiffLang])

  const splitRowNodes = useMemo<Array<{ left: React.ReactNode; right: React.ReactNode } | null>>(() => {
    if (activeViewMode !== 'split' || (isLongFile && !isLongExpanded)) {
      return []
    }
    const renderSplitContent = (cell: SplitDiffCell, key: string): React.ReactNode =>
      cell.type === 'empty'
        ? ' '
        : cell.type === 'add' || cell.type === 'remove'
          ? renderWordSegments(cell.segments, cell.content, activeDiffLang, cell.type, key)
          : highlightSingleLine(cell.content, activeDiffLang, key)
    return splitRows.map((row, idx) =>
      row.kind === 'hunk-header'
        ? null
        : {
            left: renderSplitContent(row.left, `sl-${idx}`),
            right: renderSplitContent(row.right, `sr-${idx}`),
          }
    )
  }, [splitRows, activeViewMode, isLongFile, isLongExpanded, activeDiffLang])

  const handleLineNumberClick = useCallback(
    (lineNo: number, shiftKey: boolean) => {
      if (shiftKey && selectionAnchor !== null) {
        setSelectedRange([Math.min(selectionAnchor, lineNo), Math.max(selectionAnchor, lineNo)])
      } else {
        setSelectionAnchor(lineNo)
        setSelectedRange([lineNo, lineNo])
      }
    },
    [selectionAnchor]
  )

  const activeHighlightRange = selectedRange ?? (codeHlStart && codeHlEnd ? [codeHlStart, codeHlEnd] as [number, number] : null)

  const codeRows = useMemo(() => {
    if (!codePayload) return null
    const rows: React.ReactNode[] = []
    for (let idx = effectiveCodeWindow.start; idx < effectiveCodeWindow.end; idx += 1) {
      const lineNo = idx + 1
      const isHighlighted =
        activeHighlightRange !== null &&
        lineNo >= Math.min(activeHighlightRange[0], activeHighlightRange[1]) &&
        lineNo <= Math.max(activeHighlightRange[0], activeHighlightRange[1])
      const isMatch = activeCodeMatchLine === lineNo
      const tokens = highlightedWindowTokens?.[idx - effectiveCodeWindow.start]
      rows.push(
        <div
          key={lineNo}
          data-code-line={lineNo}
          className={`flex gap-3 px-3 ${wrapped ? '' : 'min-w-max'}`}
          style={
            isMatch
              ? {
                  background: 'var(--desk-warning-soft)',
                  borderLeft: '2px solid var(--desk-warning)',
                }
              : isHighlighted
                ? {
                    background: 'var(--desk-info-soft)',
                    borderLeft: '2px solid var(--desk-info)',
                  }
                : { borderLeft: '2px solid transparent' }
          }
        >
          <button
            type="button"
            tabIndex={-1}
            onClick={(e) => handleLineNumberClick(lineNo, e.shiftKey)}
            className="select-none text-right w-9 shrink-0 tabular-nums cursor-pointer hover:opacity-100 opacity-85 border-0 bg-transparent p-0"
            style={{ color: isHighlighted ? 'var(--desk-info)' : 'var(--desk-text-tertiary)' }}
            title={l('点击选择行（Shift+点击选区间）', 'Click to select line (Shift+Click for range)')}
          >
            {lineNo}
          </button>
          <span
            className={
              wrapped ? 'whitespace-pre-wrap break-words flex-1 min-w-0' : 'whitespace-pre'
            }
          >
            {renderTokenSlice(tokens, codeLines[idx], codeNeedle, `cl-${lineNo}`)}
          </span>
        </div>
      )
    }
    return rows
  }, [
    codePayload,
    effectiveCodeWindow,
    activeHighlightRange,
    activeCodeMatchLine,
    highlightedWindowTokens,
    codeLines,
    wrapped,
    codeNeedle,
    handleLineNumberClick,
    l,
  ])

  const { totalAdds, totalDels } = useMemo(
    () => ({
      totalAdds: files.reduce((s, f) => s + f.additions, 0),
      totalDels: files.reduce((s, f) => s + f.deletions, 0),
    }),
    [files]
  )

  if (codePayload) {
    const canRefreshCode = !isUntrusted && Boolean(codePayload.filePath) && Boolean(onRefreshPane)
    const selectedText = selectedRange
      ? codeLines.slice(selectedRange[0] - 1, selectedRange[1]).join('\n')
      : ''

    return (
      <div ref={rootRef} className="flex flex-col flex-1 min-h-0 min-w-0">
        <div
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
          style={{
            background: 'var(--desk-bg-sunken)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <div className="flex items-center gap-2 min-w-0 text-[length:var(--desk-fs-xs)]">
            <FileCode2 size={13} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
            <span className="truncate font-mono" style={{ color: 'var(--desk-text-primary)' }}>
              {codePayload.filePath || codeLangBadge || 'code'}
            </span>
            <span data-code-lang-badge="true" className="desk-chip font-mono shrink-0 text-[length:var(--desk-fs-xs)]">
              {codeLangBadge}
            </span>
            <span className="tabular-nums shrink-0" style={{ color: 'var(--desk-text-tertiary)' }}>
              {codeLines.length} {l('行', 'lines')}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {selectedRange && (
              <button
                type="button"
                onClick={() => handleCopy(selectedText)}
                className="desk-btn desk-btn-sm desk-pressable tabular-nums"
              >
                <Copy size={12} />
                <span>
                  {selectedRange[0] === selectedRange[1]
                    ? l('复制 L{a}', 'Copy L{a}', { a: selectedRange[0] })
                    : l('复制 L{a}-{b}', 'Copy L{a}-{b}', { a: selectedRange[0], b: selectedRange[1] })}
                </span>
              </button>
            )}
            <button
              type="button"
              data-code-search-toggle="true"
              onClick={() => {
                setCodeSearchOpen((v) => {
                  const next = !v
                  if (next) setTimeout(() => codeSearchInputRef.current?.focus(), 0)
                  return next
                })
              }}
              aria-label={l('搜索代码或跳转行号', 'Search or jump to line')}
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              style={
                codeSearchOpen
                  ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                  : undefined
              }
            >
              <Search size={12} />
            </button>
            <button
              type="button"
              onClick={() => setWrapped((v) => !v)}
              aria-pressed={wrapped}
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              title={l('切换自动换行', 'Toggle wrap')}
              style={
                wrapped
                  ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                  : undefined
              }
            >
              <WrapText size={12} />
            </button>
            {canRefreshCode && (
              <button
                type="button"
                disabled={refreshing}
                onClick={onRefreshPane}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={l('刷新工作区文件', 'Refresh workspace file')}
              >
                <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
              </button>
            )}
            <button
              type="button"
              onClick={() => handleCopy(codePayload.code)}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              <span>{copied ? t('common.copied') : t('common.copy')}</span>
            </button>
          </div>
        </div>

        {codeSearchOpen && (
          <div
            className="shrink-0 flex items-center gap-1.5 px-3 py-1.5"
            style={{
              background: 'var(--desk-bg-sunken)',
              borderBottom: '1px solid var(--desk-separator)',
            }}
          >
            <Search size={12} className="shrink-0" style={{ color: 'var(--desk-text-tertiary)' }} />
            <input
              ref={codeSearchInputRef}
              type="text"
              value={codeSearchQuery}
              onChange={(e) => setCodeSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const jump = parseLineJumpQuery(codeSearchQuery)
                  if (jump) {
                    const s = Math.max(1, Math.min(codeLines.length, jump.startLine))
                    const end = Math.max(s, Math.min(codeLines.length, jump.endLine))
                    setSelectedRange([s, end])
                    ensureCodeLineVisibleAndScroll(s)
                    return
                  }
                  handleCodeJumpMatch(e.shiftKey ? -1 : 1)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setCodeSearchOpen(false)
                }
              }}
              placeholder={l('搜索关键字，或输入 :行号（如 :120）回车跳转…', 'Search text or :line (e.g. :120)…')}
              className="desk-field h-6 flex-1 min-w-[140px] px-2 text-[length:var(--desk-fs-xs)] font-mono"
            />
            {codeNeedle && (
              <span
                className="tabular-nums text-[length:var(--desk-fs-xs)] shrink-0"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {codeMatchLines.length === 0
                  ? '0/0'
                  : `${Math.min(activeMatchIdx, codeMatchLines.length - 1) + 1}/${codeMatchLines.length}`}
              </span>
            )}
            <button
              type="button"
              disabled={codeMatchLines.length === 0}
              onClick={() => handleCodeJumpMatch(-1)}
              className="desk-icon-btn desk-icon-btn-sm"
              aria-label={l('上一处', 'Previous match')}
            >
              <ChevronUp size={12} />
            </button>
            <button
              type="button"
              disabled={codeMatchLines.length === 0}
              onClick={() => handleCodeJumpMatch(1)}
              className="desk-icon-btn desk-icon-btn-sm"
              aria-label={l('下一处', 'Next match')}
            >
              <ChevronDown size={12} />
            </button>
            <button
              type="button"
              onClick={() => {
                setCodeSearchOpen(false)
                setCodeSearchQuery('')
              }}
              className="desk-icon-btn desk-icon-btn-sm"
              aria-label={l('关闭搜索', 'Close search')}
            >
              <X size={12} />
            </button>
          </div>
        )}

        <div
          ref={codeScrollRef}
          className="desk-md flex-1 min-h-0 min-w-0 overflow-auto desk-reply-scroll desk-chat-selectable select-text cursor-text font-mono leading-snug py-2"
          style={{
            background: 'var(--desk-code-bg)',
            fontSize: 'var(--desk-fs-code)',
            color: 'var(--desk-text-primary)',
          }}
        >
          {effectiveCodeWindow.start > 0 && (
            <div
              data-code-window-top="true"
              className="px-3 py-1.5 mb-1 flex items-center gap-2 flex-wrap text-[length:var(--desk-fs-xs)]"
              style={{ borderBottom: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
            >
              <span className="tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
                {l('已折叠前 {n} 行', '{n} earlier lines hidden', { n: effectiveCodeWindow.start })}
              </span>
              <button
                type="button"
                onClick={() =>
                  setWindowRange((w) => ({ ...w, start: Math.max(0, w.start - CODE_WINDOW_EXPAND_STEP) }))
                }
                className="desk-btn desk-btn-sm desk-btn-ghost"
              >
                {l('显示前 {n} 行', 'Show {n} more', { n: Math.min(CODE_WINDOW_EXPAND_STEP, effectiveCodeWindow.start) })}
              </button>
              <button
                type="button"
                onClick={() => ensureCodeLineVisibleAndScroll(1)}
                className="desk-btn desk-btn-sm desk-btn-ghost"
              >
                {l('回到顶部', 'Jump to top')}
              </button>
            </div>
          )}
          {codeRows}
          {effectiveCodeWindow.end < codeLines.length && (
            <div
              data-code-window-bottom="true"
              className="px-3 py-1.5 mt-1 flex items-center gap-2 flex-wrap text-[length:var(--desk-fs-xs)]"
              style={{ borderTop: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
            >
              <span className="tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
                {l('已折叠后 {n} 行', '{n} later lines hidden', { n: codeLines.length - effectiveCodeWindow.end })}
              </span>
              <button
                type="button"
                onClick={() =>
                  setWindowRange((w) => ({
                    ...w,
                    end: Math.min(codeLines.length, w.end + CODE_WINDOW_EXPAND_STEP),
                  }))
                }
                className="desk-btn desk-btn-sm desk-btn-ghost"
              >
                {l('显示后 {n} 行', 'Show {n} more', {
                  n: Math.min(CODE_WINDOW_EXPAND_STEP, codeLines.length - effectiveCodeWindow.end),
                })}
              </button>
              <button
                type="button"
                onClick={() => setExpandAllCode(true)}
                className="desk-btn desk-btn-sm desk-btn-ghost tabular-nums"
              >
                {l('展开全部 ({n} 行)', 'Expand all ({n} lines)', { n: codeLines.length })}
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }

  const canRefreshGit =
    !isUntrusted && diffPayload?.source === 'git' && Boolean(onRefreshPane)

  const renderUnifiedLine = (line: PaneDiffLine, contentNode: React.ReactNode, key: string) => {
    const bg =
      line.type === 'add'
        ? 'var(--desk-success-soft)'
        : line.type === 'remove'
          ? 'var(--desk-danger-soft)'
          : line.type === 'header'
            ? 'var(--desk-bg-control)'
            : undefined
    const marker = line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '
    const markerColor =
      line.type === 'add'
        ? 'var(--desk-success)'
        : line.type === 'remove'
          ? 'var(--desk-danger)'
          : 'var(--desk-text-tertiary)'

    return (
      <div
        key={key}
        className={`flex items-start px-2 ${wrapped ? '' : 'min-w-max'}`}
        style={{ background: bg }}
      >
        <span
          className="select-none text-right w-9 pr-2 shrink-0 tabular-nums"
          style={{ color: 'var(--desk-text-tertiary)' }}
        >
          {line.oldLineNo ?? ''}
        </span>
        <span
          className="select-none text-right w-9 pr-2 shrink-0 tabular-nums"
          style={{ color: 'var(--desk-text-tertiary)' }}
        >
          {line.newLineNo ?? ''}
        </span>
        <span className="select-none w-4 shrink-0 text-center" style={{ color: markerColor }}>
          {marker}
        </span>
        <span
          className={
            wrapped ? 'whitespace-pre-wrap break-words flex-1 min-w-0' : 'whitespace-pre'
          }
        >
          {contentNode}
        </span>
      </div>
    )
  }

  const renderSplitCell = (cell: SplitDiffCell, contentNode: React.ReactNode) => {
    const bg =
      cell.type === 'add'
        ? 'var(--desk-success-soft)'
        : cell.type === 'remove'
          ? 'var(--desk-danger-soft)'
          : cell.type === 'empty'
            ? 'var(--desk-bg-sunken)'
            : undefined
    return (
      <div className="flex items-start min-w-0 px-1.5 overflow-hidden" style={{ background: bg }}>
        <span
          className="select-none text-right w-8 pr-2 shrink-0 tabular-nums"
          style={{ color: 'var(--desk-text-tertiary)' }}
        >
          {cell.lineNo ?? ''}
        </span>
        <span
          className={`min-w-0 flex-1 ${
            wrapped ? 'whitespace-pre-wrap break-words' : 'whitespace-pre overflow-x-auto no-scrollbar'
          }`}
        >
          {contentNode}
        </span>
      </div>
    )
  }

  return (
    <div ref={rootRef} className="flex flex-col flex-1 min-h-0 min-w-0">
      {/* 顶部工具栏 */}
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{
          background: 'var(--desk-bg-sunken)',
          borderBottom: '1px solid var(--desk-separator)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0 text-[length:var(--desk-fs-xs)]">
          <span className="tabular-nums font-medium" style={{ color: 'var(--desk-text-primary)' }}>
            {files.length} {l('个文件', 'files')}
          </span>
          <span className="tabular-nums font-mono" style={{ color: 'var(--desk-success)' }}>
            +{totalAdds}
          </span>
          <span className="tabular-nums font-mono" style={{ color: 'var(--desk-danger)' }}>
            -{totalDels}
          </span>
          {diffPayload?.truncated && (
            <span className="desk-chip desk-chip-warning text-[length:var(--desk-fs-xs)]">
              {l('已截断', 'Truncated')}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <div className="desk-segmented h-7">
            <button
              type="button"
              data-active={activeViewMode === 'unified' ? 'true' : 'false'}
              onClick={() => setViewMode('unified')}
              className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
              title={l('单列 Unified', 'Unified view')}
            >
              <Rows2 size={12} />
              <span>Unified</span>
            </button>
            <button
              type="button"
              disabled={!effectiveSplitAllowed}
              data-active={activeViewMode === 'split' ? 'true' : 'false'}
              onClick={() => setViewMode('split')}
              className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)] disabled:opacity-40"
              title={
                effectiveSplitAllowed
                  ? l('并排 Split', 'Split view')
                  : l('窄宽自动回落 Unified（需 >= 560px）', 'Requires >= 560px width')
              }
            >
              <Columns2 size={12} />
              <span>Split</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => setWrapped((v) => !v)}
            aria-pressed={wrapped}
            className="desk-icon-btn desk-icon-btn-sm desk-pressable"
            title={l('切换自动换行', 'Toggle wrap')}
            style={
              wrapped
                ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                : undefined
            }
          >
            <WrapText size={12} />
          </button>

          {canRefreshGit && (
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefreshPane}
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              title={l('刷新 Git Diff', 'Refresh Git Diff')}
            >
              <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
            </button>
          )}

          {activeFile?.unifiedDiff && (
            <button
              type="button"
              onClick={() => handleCopy(activeFile.unifiedDiff)}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              <span>{copied ? t('common.copied') : t('common.copy')}</span>
            </button>
          )}
        </div>
      </div>

      {/* 主体：可选文件侧条 + Diff 内容区 */}
      <div className="flex flex-1 min-h-0 min-w-0">
        {files.length > 1 && (
          <aside
            className="w-44 shrink-0 flex flex-col min-h-0"
            style={{
              background: 'var(--desk-bg-sunken)',
              borderRight: '1px solid var(--desk-separator)',
            }}
          >
            <div className="p-2 shrink-0" style={{ borderBottom: '1px solid var(--desk-separator)' }}>
              <div className="relative">
                <Search
                  size={11}
                  className="absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
                  style={{ color: 'var(--desk-text-tertiary)' }}
                />
                <input
                  type="text"
                  value={fileFilter}
                  onChange={(e) => setFileFilter(e.target.value)}
                  placeholder={l('筛选文件…', 'Filter files…')}
                  className="desk-field h-6 pl-6 pr-1.5 text-[length:var(--desk-fs-xs)]"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto desk-reply-scroll p-1 flex flex-col gap-0.5">
              {filteredFileEntries.map(({ file, idx }) => {
                const badge = getStatusBadge(file.status)
                const selected = idx === clampedIdx
                return (
                  <button
                    key={`${file.path}-${idx}`}
                    type="button"
                    onClick={() => setSelectedFileIndex(idx)}
                    className="w-full text-left px-2 py-1.5 rounded-xs cursor-pointer flex items-center gap-1.5 text-[length:var(--desk-fs-xs)]"
                    style={{
                      background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                      color: selected ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                    }}
                    title={file.path}
                  >
                    <span
                      className="shrink-0 w-4 h-4 rounded-xs flex items-center justify-center font-mono font-semibold text-[length:var(--desk-fs-xs)]"
                      style={badge.style}
                    >
                      {badge.label}
                    </span>
                    <span className="truncate flex-1 min-w-0 font-mono">
                      {file.path.split('/').pop() || file.path}
                    </span>
                    <span className="shrink-0 tabular-nums font-mono flex items-center gap-0.5">
                      <span style={{ color: 'var(--desk-success)' }}>+{file.additions}</span>
                      <span style={{ color: 'var(--desk-danger)' }}>-{file.deletions}</span>
                    </span>
                  </button>
                )
              })}
            </div>
          </aside>
        )}

        <div
          className="desk-md flex-1 min-w-0 overflow-auto desk-reply-scroll desk-chat-selectable select-text cursor-text font-mono"
          style={{
            background: 'var(--desk-code-bg)',
            fontSize: 'var(--desk-fs-code)',
            color: 'var(--desk-text-primary)',
          }}
        >
          {!activeFile ? (
            <div className="desk-empty py-8 text-[length:var(--desk-fs-sm)]">
              {l('暂无代码变更', 'No diff changes')}
            </div>
          ) : (
            <div className="flex flex-col min-w-0">
              <div
                className="sticky top-0 z-10 px-3 py-1.5 flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]"
                style={{
                  background: 'var(--desk-bg-control)',
                  borderBottom: '1px solid var(--desk-separator)',
                }}
              >
                <span className="truncate font-mono" title={activeFile.path}>
                  {activeFile.oldPath ? `${activeFile.oldPath} → ${activeFile.path}` : activeFile.path}
                </span>
                <div className="flex items-center gap-2 shrink-0 tabular-nums">
                  <span style={{ color: 'var(--desk-success)' }}>+{activeFile.additions}</span>
                  <span style={{ color: 'var(--desk-danger)' }}>-{activeFile.deletions}</span>
                </div>
              </div>

              {loadingFileIdx === clampedIdx ? (
                <div className="desk-empty py-8 text-[length:var(--desk-fs-sm)]">
                  {l('正在按需加载文件差异…', 'Loading file diff…')}
                </div>
              ) : activeFile.isBinary ? (
                <div className="desk-empty py-8 text-[length:var(--desk-fs-sm)]">
                  {l('二进制文件，已跳过文本差异显示', 'Binary file — diff omitted')}
                </div>
              ) : isLongFile && !isLongExpanded ? (
                <div className="p-4 flex flex-col items-start gap-2">
                  <div
                    className="desk-chip desk-chip-warning text-[length:var(--desk-fs-xs)] tabular-nums"
                  >
                    {l(
                      '文件差异共 {lines} 行（超过 {limit} 行保护阈值），已默认折叠以保持流畅',
                      'Large diff ({lines} lines > {limit}). Collapsed for smooth scrolling.',
                      { lines: totalParsedLines, limit: MAX_RENDERED_DIFF_LINES }
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      setExpandedLongFiles((prev) => ({ ...prev, [activeFile.path]: true }))
                    }
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    {l('以纯文本展开', 'Expand as plain text')}
                  </button>
                </div>
              ) : !parsedActiveFile || parsedActiveFile.hunks.length === 0 ? (
                <pre className="m-0 p-3 whitespace-pre-wrap break-words text-[length:var(--desk-fs-code)]">
                  {activeFile.unifiedDiff || l('无文本行变更', 'No line changes')}
                </pre>
              ) : activeViewMode === 'split' ? (
                <div className="flex flex-col leading-snug">
                  {splitRows.map((row, idx) =>
                    row.kind === 'hunk-header' ? (
                      <div
                        key={`sh-${idx}`}
                        className="px-3 py-0.5 text-[length:var(--desk-fs-xs)]"
                        style={{
                          background: 'var(--desk-bg-control)',
                          color: 'var(--desk-text-secondary)',
                          borderTop: idx > 0 ? '1px solid var(--desk-separator)' : undefined,
                        }}
                      >
                        {row.header}
                      </div>
                    ) : (
                      <div
                        key={`sr-${idx}`}
                        className="grid grid-cols-2 gap-px"
                        style={{ background: 'var(--desk-separator)' }}
                      >
                        {renderSplitCell(row.left, splitRowNodes[idx]?.left ?? ' ')}
                        {renderSplitCell(row.right, splitRowNodes[idx]?.right ?? ' ')}
                      </div>
                    )
                  )}
                </div>
              ) : (
                <div className="flex flex-col leading-snug">
                  {parsedActiveFile.hunks.map((hunk, hIdx) => (
                    <React.Fragment key={`h-${hIdx}`}>
                      <div
                        className="px-3 py-0.5 text-[length:var(--desk-fs-xs)]"
                        style={{
                          background: 'var(--desk-bg-control)',
                          color: 'var(--desk-text-secondary)',
                          borderTop: hIdx > 0 ? '1px solid var(--desk-separator)' : undefined,
                        }}
                      >
                        {hunk.header}
                      </div>
                      {hunk.lines.map((line, lIdx) =>
                        renderUnifiedLine(line, unifiedLineNodes[hIdx]?.[lIdx] ?? line.content, `u-${hIdx}-${lIdx}`)
                      )}
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

export const DiffCodePaneView = React.memo(DiffCodePaneViewInner)
export default DiffCodePaneView
