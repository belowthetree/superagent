import React, { Suspense, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { common as lowlightCommon, createLowlight } from 'lowlight'
import { Check, ChevronDown, ChevronUp, Copy, List, RefreshCw, Search, WrapText, X } from 'lucide-react'
import {
  extractMarkdownOutline,
  parseMarkdownFrontmatter,
  splitHastToLineTokens,
  type ChatFileLinkTarget,
  type HighlightHastNode,
  type HighlightLineToken,
  type MarkdownOutlineHeading,
  type SessionPaneDetail,
} from '@superagent/shared'
import { useI18n } from '../../i18n'
import {
  MarkdownMessage,
  safeMarkdownUrlTransform,
  type MarkdownCodeBlockRenderContext,
} from '../MarkdownMessage'

const LazyMermaidBlockView = React.lazy(() => import('./MermaidBlockView'))
const mdLowlight = createLowlight(lowlightCommon)
const MD_WINDOW_THRESHOLD = 1500
const MD_WINDOW_RADIUS = 300
const MD_WINDOW_EXPAND_STEP = 400

export interface MarkdownHeadingItem {
  index: number
  level: 1 | 2 | 3 | 4 | 5 | 6
  text: string
}

const CONTROLLED_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i

/**
 * 不可信触发源纵深防御 urlTransform：
 * 当 key === 'src' 时仅放行受控位图 data:image/*;base64,...，硬拒绝一切 http(s)://、// 与 SVG。
 */
export function buildUntrustedMarkdownUrlTransform(): (url: string, key: string) => string {
  return (url: string, key: string): string => {
    const trimmed = url.trim()
    if (!trimmed) return ''
    if (key === 'src') {
      return CONTROLLED_DATA_IMAGE_RE.test(trimmed) ? trimmed : ''
    }
    return safeMarkdownUrlTransform(trimmed, key)
  }
}

export function extractMarkdownHeadings(markdown: string): MarkdownHeadingItem[] {
  return extractMarkdownOutline(markdown).map(({ index, level, text }) => ({
    index,
    level,
    text,
  }))
}

export function isTrailingMermaidFenceUnclosed(markdown: string, blockCode: string): boolean {
  if (!markdown) return false
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n')
  let inMermaid = false
  let fenceChar: '`' | '~' = '`'
  let fenceLen = 0
  let buf: string[] = []
  let lastUnclosedBody: string | null = null

  for (const line of lines) {
    if (inMermaid) {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`)
      if (closeRe.test(line)) {
        inMermaid = false
        buf = []
      } else {
        buf.push(line)
      }
      continue
    }
    const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*mermaid\b/i.exec(line)
    if (openMatch) {
      inMermaid = true
      fenceChar = openMatch[1][0] as '`' | '~'
      fenceLen = openMatch[1].length
      buf = []
    }
  }
  if (inMermaid) {
    lastUnclosedBody = buf.join('\n').replace(/\n$/, '')
  }
  return lastUnclosedBody !== null && lastUnclosedBody === blockCode.replace(/\n$/, '')
}

function renderTokensWithSearch(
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

function computeCenteredWindow(
  totalLines: number,
  centerLine: number | undefined
): { start: number; end: number } {
  if (totalLines <= MD_WINDOW_THRESHOLD) {
    return { start: 0, end: totalLines }
  }
  const anchor = centerLine ? Math.max(0, Math.min(totalLines - 1, centerLine - 1)) : 0
  const start = Math.max(0, anchor - MD_WINDOW_RADIUS)
  const end = Math.min(totalLines, start + MD_WINDOW_RADIUS * 2)
  return { start: Math.max(0, end - MD_WINDOW_RADIUS * 2), end }
}

export interface MarkdownPaneViewProps {
  pane: SessionPaneDetail
  onCopyText?: (text: string) => Promise<void> | void
  onRefreshPane?: () => void
  refreshing?: boolean
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
}

const MarkdownPaneViewInner: React.FC<MarkdownPaneViewProps> = ({
  pane,
  onCopyText,
  onRefreshPane,
  refreshing,
  onOpenFile,
  onOpenCodeInPane,
}) => {
  const { l, t } = useI18n()
  const scrollRef = useRef<HTMLDivElement>(null)
  const sourceScrollRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const content = pane.payload.kind === 'markdown' ? pane.payload.content : ''
  const contentRef = useRef(content)
  contentRef.current = content
  const isStreaming = pane.status === 'streaming'
  const filePath = pane.payload.kind === 'markdown' ? pane.payload.filePath : undefined
  const highlightLines = pane.payload.kind === 'markdown' ? pane.payload.highlightLines : undefined
  const hlStart = highlightLines?.[0]
  const hlEnd = highlightLines?.[1]
  const defaultTocOpen = pane.payload.kind === 'markdown' && Boolean(pane.payload.tocEnabled)

  const [tocOpen, setTocOpen] = useState(defaultTocOpen)
  const [viewMode, setViewMode] = useState<'preview' | 'source'>(hlStart ? 'source' : 'preview')
  const [wrapped, setWrapped] = useState(true)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const deferredSearch = useDeferredValue(searchQuery)
  const [activeMatchIdx, setActiveMatchIdx] = useState(0)
  const [pendingScrollLine, setPendingScrollLine] = useState<number | null>(hlStart ?? null)
  const [copied, setCopied] = useState(false)

  const sourceLines = useMemo(() => content.replace(/\r\n?/g, '\n').split('\n'), [content])
  const [windowRange, setWindowRange] = useState<{ start: number; end: number }>(() =>
    computeCenteredWindow(sourceLines.length, hlStart)
  )

  useEffect(() => {
    setTocOpen(defaultTocOpen)
  }, [pane.id, defaultTocOpen])

  useEffect(() => {
    if (hlStart) {
      setViewMode('source')
      setWindowRange(computeCenteredWindow(sourceLines.length, hlStart))
      setPendingScrollLine(hlStart)
    } else {
      setViewMode('preview')
      setWindowRange(computeCenteredWindow(sourceLines.length, undefined))
      setPendingScrollLine(null)
    }
  }, [pane.id, pane.revision, hlStart, sourceLines.length])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (viewMode !== 'source' || !pendingScrollLine || !sourceScrollRef.current) return
    const target = sourceScrollRef.current.querySelector(`[data-md-line="${pendingScrollLine}"]`)
    if (target && typeof target.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'auto', block: 'center' })
      setPendingScrollLine(null)
    }
  }, [viewMode, pendingScrollLine, windowRange])

  const isUntrusted = pane.trustLevel === 'untrusted-trigger'
  const frontmatter = useMemo(() => parseMarkdownFrontmatter(content), [content])
  const previewBody = frontmatter ? frontmatter.body : content
  const headings: MarkdownOutlineHeading[] = useMemo(() => extractMarkdownOutline(content), [content])
  const untrustedUrlTransform = useMemo(
    () => (isUntrusted ? buildUntrustedMarkdownUrlTransform() : undefined),
    [isUntrusted]
  )

  const wrappedOnOpenFile = useMemo(() => {
    if (isUntrusted || !onOpenFile) return undefined
    if (!filePath) return onOpenFile
    return (target: ChatFileLinkTarget) => {
      onOpenFile({ ...target, baseFilePath: target.baseFilePath ?? filePath })
    }
  }, [isUntrusted, onOpenFile, filePath])

  const searchNeedle = deferredSearch.trim().toLowerCase()
  const matchLines = useMemo<number[]>(() => {
    if (!searchNeedle) return []
    const hits: number[] = []
    for (let i = 0; i < sourceLines.length; i += 1) {
      if (sourceLines[i].toLowerCase().includes(searchNeedle)) {
        hits.push(i + 1)
      }
    }
    return hits
  }, [sourceLines, searchNeedle])

  useEffect(() => {
    setActiveMatchIdx(0)
  }, [searchNeedle])

  const activeMatchLine = matchLines.length > 0 ? matchLines[Math.min(activeMatchIdx, matchLines.length - 1)] : null

  const ensureLineVisibleAndScroll = useCallback(
    (lineNo: number) => {
      const clampedLine = Math.max(1, Math.min(sourceLines.length, lineNo))
      if (clampedLine - 1 < windowRange.start || clampedLine - 1 >= windowRange.end) {
        setWindowRange(computeCenteredWindow(sourceLines.length, clampedLine))
      }
      setPendingScrollLine(clampedLine)
    },
    [sourceLines.length, windowRange]
  )

  const jumpMatch = useCallback(
    (delta: 1 | -1) => {
      if (matchLines.length === 0) return
      const next = (activeMatchIdx + delta + matchLines.length) % matchLines.length
      setActiveMatchIdx(next)
      const targetLine = matchLines[next]
      if (viewMode === 'preview') {
        setViewMode('source')
      }
      ensureLineVisibleAndScroll(targetLine)
    },
    [matchLines, activeMatchIdx, viewMode, ensureLineVisibleAndScroll]
  )

  const clampedWindow = useMemo(() => {
    if (sourceLines.length <= MD_WINDOW_THRESHOLD) {
      return { start: 0, end: sourceLines.length }
    }
    const start = Math.max(0, Math.min(windowRange.start, Math.max(0, sourceLines.length - 1)))
    const end = Math.max(start + 1, Math.min(sourceLines.length, windowRange.end))
    return { start, end }
  }, [sourceLines.length, windowRange])

  const sourceTokensByLine = useMemo<HighlightLineToken[][] | null>(() => {
    if (viewMode !== 'source') return null
    const slice = sourceLines.slice(clampedWindow.start, clampedWindow.end)
    if (slice.length > MD_WINDOW_THRESHOLD && !mdLowlight.registered('markdown')) return null
    try {
      const tree = mdLowlight.highlight('markdown', slice.join('\n')) as HighlightHastNode
      return splitHastToLineTokens(tree)
    } catch {
      return null
    }
  }, [viewMode, sourceLines, clampedWindow])

  const sourceRows = useMemo(() => {
    if (viewMode !== 'source') return null
    const rows: React.ReactNode[] = []
    for (let i = clampedWindow.start; i < clampedWindow.end; i += 1) {
      const lineNo = i + 1
      const isHighlighted =
        typeof hlStart === 'number' &&
        typeof hlEnd === 'number' &&
        lineNo >= Math.min(hlStart, hlEnd) &&
        lineNo <= Math.max(hlStart, hlEnd)
      const isActiveMatch = activeMatchLine === lineNo
      const tokens = sourceTokensByLine?.[i - clampedWindow.start]
      rows.push(
        <div
          key={lineNo}
          data-md-line={lineNo}
          className={`flex gap-3 px-3 ${wrapped ? '' : 'min-w-max'}`}
          style={
            isActiveMatch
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
          <span
            className="select-none text-right w-9 shrink-0 tabular-nums"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {lineNo}
          </span>
          <span className={wrapped ? 'whitespace-pre-wrap break-words flex-1 min-w-0' : 'whitespace-pre'}>
            {renderTokensWithSearch(tokens, sourceLines[i], searchNeedle, `md-${lineNo}`)}
          </span>
        </div>
      )
    }
    return rows
  }, [viewMode, clampedWindow, hlStart, hlEnd, activeMatchLine, sourceTokensByLine, sourceLines, wrapped, searchNeedle])

  const renderCodeBlock = useCallback(
    (ctx: MarkdownCodeBlockRenderContext) => {
      if (ctx.lang.toLowerCase() !== 'mermaid') {
        return ctx.defaultRender()
      }
      const unclosed = isStreaming
        ? isTrailingMermaidFenceUnclosed(contentRef.current, ctx.rawCode)
        : false
      return (
        <Suspense fallback={ctx.defaultRender()}>
          <LazyMermaidBlockView
            code={ctx.rawCode}
            unclosed={unclosed}
            untrusted={isUntrusted}
            onCopyText={onCopyText}
          />
        </Suspense>
      )
    },
    [isStreaming, isUntrusted, onCopyText]
  )

  const handleJumpHeading = (heading: MarkdownOutlineHeading) => {
    if (viewMode === 'source') {
      ensureLineVisibleAndScroll(heading.line)
      return
    }
    const root = scrollRef.current
    if (!root) return
    const nodes = root.querySelectorAll('h1, h2, h3, h4, h5, h6')
    const el = nodes.item(heading.index)
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }

  const handleCopyMarkdown = () => {
    const run = async () => {
      if (onCopyText) {
        await onCopyText(content)
        return
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content)
      }
    }
    void run()
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1400)
      })
      .catch(() => undefined)
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 min-w-0">
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{
          background: 'var(--desk-bg-sunken)',
          borderBottom: '1px solid var(--desk-separator)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {headings.length > 0 && (
            <button
              type="button"
              onClick={() => setTocOpen((v) => !v)}
              className={`desk-btn desk-btn-sm desk-pressable ${
                tocOpen ? 'desk-btn-primary' : 'desk-btn-ghost'
              }`}
            >
              <List size={12} />
              <span>{l('目录', 'TOC')}</span>
              <span className="tabular-nums opacity-80">{headings.length}</span>
            </button>
          )}
          {filePath && (
            <span
              className="truncate font-mono text-[length:var(--desk-fs-xs)]"
              style={{ color: 'var(--desk-text-tertiary)' }}
              title={filePath}
            >
              {filePath}
            </span>
          )}
          <span
            className="shrink-0 tabular-nums text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {sourceLines.length} {l('行', 'lines')}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <div className="desk-segmented h-7">
            <button
              type="button"
              data-md-mode-tab="preview"
              data-active={viewMode === 'preview' ? 'true' : 'false'}
              onClick={() => setViewMode('preview')}
              className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
            >
              {l('预览', 'Preview')}
            </button>
            <button
              type="button"
              data-md-mode-tab="source"
              data-active={viewMode === 'source' ? 'true' : 'false'}
              onClick={() => setViewMode('source')}
              className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
            >
              {l('源码', 'Source')}
            </button>
          </div>
          {viewMode === 'source' && (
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
          )}
          <button
            type="button"
            data-md-search-toggle="true"
            onClick={() => {
              setSearchOpen((v) => {
                const next = !v
                if (next) {
                  setTimeout(() => searchInputRef.current?.focus(), 0)
                }
                return next
              })
            }}
            aria-label={l('文内搜索', 'Find in document')}
            className="desk-icon-btn desk-icon-btn-sm desk-pressable"
            style={
              searchOpen
                ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                : undefined
            }
          >
            <Search size={12} />
          </button>
          {!isUntrusted && filePath && onRefreshPane && (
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
            onClick={handleCopyMarkdown}
            className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? t('common.copied') : l('复制全文', 'Copy')}</span>
          </button>
        </div>
      </div>

      {searchOpen && (
        <div
          className="shrink-0 flex items-center gap-1.5 px-3 py-1.5"
          style={{
            background: 'var(--desk-bg-sunken)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <Search size={12} className="shrink-0" style={{ color: 'var(--desk-text-tertiary)' }} />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                jumpMatch(e.shiftKey ? -1 : 1)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setSearchOpen(false)
              }
            }}
            placeholder={l('搜索文档内容…', 'Find in Markdown…')}
            className="desk-field h-6 flex-1 min-w-[120px] px-2 text-[length:var(--desk-fs-xs)]"
          />
          {searchNeedle && (
            <span
              className="tabular-nums text-[length:var(--desk-fs-xs)] shrink-0"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {matchLines.length === 0 ? '0/0' : `${Math.min(activeMatchIdx, matchLines.length - 1) + 1}/${matchLines.length}`}
            </span>
          )}
          <button
            type="button"
            disabled={matchLines.length === 0}
            onClick={() => jumpMatch(-1)}
            className="desk-icon-btn desk-icon-btn-sm"
            aria-label={l('上一处', 'Previous match')}
          >
            <ChevronUp size={12} />
          </button>
          <button
            type="button"
            disabled={matchLines.length === 0}
            onClick={() => jumpMatch(1)}
            className="desk-icon-btn desk-icon-btn-sm"
            aria-label={l('下一处', 'Next match')}
          >
            <ChevronDown size={12} />
          </button>
          <button
            type="button"
            onClick={() => {
              setSearchOpen(false)
              setSearchQuery('')
            }}
            className="desk-icon-btn desk-icon-btn-sm"
            aria-label={l('关闭搜索', 'Close search')}
          >
            <X size={12} />
          </button>
        </div>
      )}

      <div className="flex flex-1 min-h-0 min-w-0">
        {tocOpen && headings.length > 0 && (
          <nav
            aria-label={l('文档目录', 'Document outline')}
            className="w-44 shrink-0 overflow-y-auto desk-reply-scroll p-2 flex flex-col gap-0.5"
            style={{
              background: 'var(--desk-bg-sunken)',
              borderRight: '1px solid var(--desk-separator)',
            }}
          >
            {headings.map((h) => (
              <button
                key={h.index}
                type="button"
                onClick={() => handleJumpHeading(h)}
                className="text-left px-2 py-1 rounded-xs truncate cursor-pointer desk-pressable text-[length:var(--desk-fs-sm)]"
                style={{
                  paddingLeft: `${8 + (h.level - 1) * 10}px`,
                  color:
                    h.level <= 2 ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                }}
                title={`${h.text} (L${h.line})`}
              >
                {h.text}
              </button>
            ))}
          </nav>
        )}

        {viewMode === 'source' ? (
          <div
            ref={sourceScrollRef}
            data-md-source-view="true"
            className="desk-md flex-1 min-w-0 overflow-auto desk-reply-scroll desk-chat-selectable select-text cursor-text font-mono leading-snug py-2"
            style={{
              background: 'var(--desk-code-bg)',
              fontSize: 'var(--desk-fs-code)',
              color: 'var(--desk-text-primary)',
            }}
          >
            {clampedWindow.start > 0 && (
              <div
                className="px-3 py-1.5 mb-1 flex items-center gap-2 text-[length:var(--desk-fs-xs)]"
                style={{ borderBottom: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
              >
                <span className="tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
                  {l('已折叠前 {n} 行', '{n} earlier lines hidden', { n: clampedWindow.start })}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setWindowRange((w) => ({ ...w, start: Math.max(0, w.start - MD_WINDOW_EXPAND_STEP) }))
                  }
                  className="desk-btn desk-btn-sm desk-btn-ghost"
                >
                  {l('显示前 {n} 行', 'Show {n} more', { n: Math.min(MD_WINDOW_EXPAND_STEP, clampedWindow.start) })}
                </button>
              </div>
            )}
            {sourceRows}
            {clampedWindow.end < sourceLines.length && (
              <div
                className="px-3 py-1.5 mt-1 flex items-center gap-2 text-[length:var(--desk-fs-xs)]"
                style={{ borderTop: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
              >
                <span className="tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
                  {l('已折叠后 {n} 行', '{n} later lines hidden', { n: sourceLines.length - clampedWindow.end })}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setWindowRange((w) => ({
                      ...w,
                      end: Math.min(sourceLines.length, w.end + MD_WINDOW_EXPAND_STEP),
                    }))
                  }
                  className="desk-btn desk-btn-sm desk-btn-ghost"
                >
                  {l('显示后 {n} 行', 'Show {n} more', {
                    n: Math.min(MD_WINDOW_EXPAND_STEP, sourceLines.length - clampedWindow.end),
                  })}
                </button>
              </div>
            )}
          </div>
        ) : (
          <div
            ref={scrollRef}
            className="flex-1 min-w-0 overflow-y-auto desk-reply-scroll px-4 py-3 flex flex-col gap-3"
            style={{ background: 'var(--desk-bg-surface)' }}
          >
            {frontmatter && (
              <div
                data-md-frontmatter="true"
                className="rounded-lg px-3 py-2 flex flex-col gap-1 text-[length:var(--desk-fs-xs)]"
                style={{
                  background: 'var(--desk-bg-sunken)',
                  border: '1px solid var(--desk-border)',
                }}
              >
                {frontmatter.fields.map((f, idx) => (
                  <div key={`${f.key}-${idx}`} className="flex items-start gap-2 min-w-0">
                    <span
                      className="font-mono font-medium shrink-0"
                      style={{ color: 'var(--desk-text-tertiary)' }}
                    >
                      {f.key}:
                    </span>
                    <span className="break-words min-w-0" style={{ color: 'var(--desk-text-primary)' }}>
                      {f.value}
                    </span>
                  </div>
                ))}
              </div>
            )}
            <MarkdownMessage
              content={previewBody}
              streaming={pane.status === 'streaming'}
              onCopyText={onCopyText}
              renderCodeBlock={renderCodeBlock}
              urlTransform={untrustedUrlTransform}
              onOpenFile={wrappedOnOpenFile}
              onOpenCodeInPane={isUntrusted ? undefined : onOpenCodeInPane}
            />
          </div>
        )}
      </div>
    </div>
  )
}

export const MarkdownPaneView = React.memo(MarkdownPaneViewInner)
export default MarkdownPaneView
