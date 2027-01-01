import React, { useEffect, useMemo, useRef, useState } from 'react'
import { common as lowlightCommon, createLowlight } from 'lowlight'
import {
  Check,
  Columns2,
  Copy,
  FileCode2,
  RefreshCw,
  Rows2,
  Search,
  WrapText,
} from 'lucide-react'
import {
  PANE_LAYOUT_BREAKPOINTS,
  buildSplitDiffRows,
  inferCodeLanguageFromPath,
  parseMultiFileUnifiedDiff,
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
const lowlight = createLowlight(lowlightCommon)

const LANG_ALIASES: Record<string, string> = {
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsonc: 'json',
  json5: 'json',
  html: 'xml',
  htm: 'xml',
  svelte: 'xml',
  astro: 'xml',
  mdx: 'markdown',
  yml: 'yaml',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  rs: 'rust',
  kt: 'kotlin',
  cs: 'csharp',
}

function resolveHighlightLang(rawLang?: string, filePath?: string): string | null {
  const candidate = (rawLang || inferCodeLanguageFromPath(filePath) || '').toLowerCase().trim()
  if (!candidate) return null
  const normalized = LANG_ALIASES[candidate] ?? candidate
  return lowlight.registered(normalized) ? normalized : null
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

function highlightCodeLines(code: string, lang: string | null): React.ReactNode[] | null {
  if (!lang || !code) return null
  try {
    const lines = code.split('\n')
    if (lines.length > MAX_RENDERED_DIFF_LINES) return null
    return lines.map((line, idx) => {
      if (!line) return ' '
      const tree = lowlight.highlight(lang, line) as HastLikeNode
      return renderHastToReact(tree, `hl-${idx}`)
    })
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

export const DiffCodePaneView: React.FC<DiffCodePaneViewProps> = ({
  pane,
  onCopyText,
  onRefreshPane,
  refreshing = false,
  onLoadDiffFile,
}) => {
  const { l, t } = useI18n()
  const rootRef = useRef<HTMLDivElement>(null)
  const [slotWidth, setSlotWidth] = useState(0)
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
    if (pane.payload.kind === 'diff') {
      setViewMode(pane.payload.viewMode)
    }
  }, [pane.id, pane.payload.kind])

  useEffect(() => {
    const el = rootRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? 0
      setSlotWidth(Math.round(w))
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
        setTimeout(() => setCopied(false), 1200)
      })
      .catch(() => undefined)
  }

  // ------------------------------
  // Code 模式
  // ------------------------------
  const codePayload = pane.payload.kind === 'code' ? pane.payload : null
  const codeLang = useMemo(
    () =>
      codePayload ? resolveHighlightLang(codePayload.language, codePayload.filePath) : null,
    [codePayload]
  )
  const codeLines = useMemo(
    () => (codePayload ? codePayload.code.split('\n') : []),
    [codePayload]
  )
  const highlightedCodeLines = useMemo(
    () => (codePayload ? highlightCodeLines(codePayload.code, codeLang) : null),
    [codePayload, codeLang]
  )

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
  const effectiveSplitAllowed =
    slotWidth <= 0 || slotWidth >= PANE_LAYOUT_BREAKPOINTS.diffSplitMinWidthPx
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

  if (codePayload) {
    const hlStart = codePayload.highlightLines?.[0]
    const hlEnd = codePayload.highlightLines?.[1]
    const canRefreshCode = !isUntrusted && Boolean(codePayload.filePath) && Boolean(onRefreshPane)

    return (
      <div ref={rootRef} className="flex flex-col flex-1 min-h-0 min-w-0">
        <div
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5"
          style={{
            background: 'var(--desk-bg-sunken)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <div className="flex items-center gap-2 min-w-0 text-[length:var(--desk-fs-xs)]">
            <FileCode2 size={13} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
            <span className="truncate font-mono" style={{ color: 'var(--desk-text-primary)' }}>
              {codePayload.filePath || codeLang || 'code'}
            </span>
            <span className="tabular-nums shrink-0" style={{ color: 'var(--desk-text-tertiary)' }}>
              {codeLines.length} {l('行', 'lines')}
            </span>
          </div>
          <div className="flex items-center gap-1 shrink-0">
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

        <div
          className="desk-md flex-1 min-h-0 min-w-0 overflow-auto desk-reply-scroll desk-chat-selectable select-text cursor-text font-mono leading-snug py-2"
          style={{
            background: 'var(--desk-code-bg)',
            fontSize: 'var(--desk-fs-code)',
            color: 'var(--desk-text-primary)',
          }}
        >
          {codeLines.map((line, idx) => {
            const lineNo = idx + 1
            const isHighlighted =
              typeof hlStart === 'number' &&
              typeof hlEnd === 'number' &&
              lineNo >= Math.min(hlStart, hlEnd) &&
              lineNo <= Math.max(hlStart, hlEnd)
            return (
              <div
                key={idx}
                className={`flex gap-3 px-3 ${wrapped ? '' : 'min-w-max'}`}
                style={
                  isHighlighted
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
                <span
                  className={
                    wrapped ? 'whitespace-pre-wrap break-words flex-1 min-w-0' : 'whitespace-pre'
                  }
                >
                  {highlightedCodeLines ? highlightedCodeLines[idx] : line || ' '}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const canRefreshGit =
    !isUntrusted && diffPayload?.source === 'git' && Boolean(onRefreshPane)

  const renderUnifiedLine = (line: PaneDiffLine, key: string) => {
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
          {line.type === 'add' || line.type === 'remove'
            ? renderWordSegments(line.segments, line.content, activeDiffLang, line.type, key)
            : highlightSingleLine(line.content, activeDiffLang, key)}
        </span>
      </div>
    )
  }

  const renderSplitCell = (cell: SplitDiffCell, key: string) => {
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
          {cell.type === 'empty'
            ? ' '
            : cell.type === 'add' || cell.type === 'remove'
              ? renderWordSegments(cell.segments, cell.content, activeDiffLang, cell.type, key)
              : highlightSingleLine(cell.content, activeDiffLang, key)}
        </span>
      </div>
    )
  }

  const totalAdds = files.reduce((s, f) => s + f.additions, 0)
  const totalDels = files.reduce((s, f) => s + f.deletions, 0)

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
                        {renderSplitCell(row.left, `sl-${idx}`)}
                        {renderSplitCell(row.right, `sr-${idx}`)}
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
                        renderUnifiedLine(line, `u-${hIdx}-${lIdx}`)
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

export default DiffCodePaneView
