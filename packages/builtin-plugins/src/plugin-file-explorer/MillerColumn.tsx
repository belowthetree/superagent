import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronRight,
  File,
  FileCode2,
  FileImage,
  FileMusic,
  FileText,
  FileVideo,
  Folder,
  AlertCircle,
} from 'lucide-react'
import {
  computeVirtualWindow,
  formatFileSize,
  toFsPathKey,
  type ExplorerEntry,
} from '@superagent/shared'

const ROW_HEIGHT = 30
const OVERSCAN = 8

const CODE_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.json', '.yml', '.yaml',
  '.toml', '.css', '.scss', '.html', '.xml', '.py', '.rs', '.go', '.c',
  '.h', '.cpp', '.java', '.kt', '.cs', '.sh', '.ps1', '.sql',
])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.svg'])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac'])
const VIDEO_EXTS = new Set(['.mp4', '.webm'])
const DOC_EXTS = new Set(['.md', '.mdx', '.markdown', '.txt', '.log', '.pdf', '.doc', '.docx'])

export function pickEntryIcon(entry: ExplorerEntry) {
  if (entry.isDir) return Folder
  if (IMAGE_EXTS.has(entry.ext)) return FileImage
  if (AUDIO_EXTS.has(entry.ext)) return FileMusic
  if (VIDEO_EXTS.has(entry.ext)) return FileVideo
  if (CODE_EXTS.has(entry.ext)) return FileCode2
  if (DOC_EXTS.has(entry.ext)) return FileText
  return File
}

export interface MillerColumnProps {
  dirKey?: string
  entries: ExplorerEntry[]
  selectedPath: string | null
  focused?: boolean
  inactiveHighlight?: boolean
  background: string
  emptyText?: string
  errorText?: string
  truncated?: boolean
  totalCount?: number
  loading?: boolean
  showSize?: boolean
  className?: string
  style?: React.CSSProperties
  onFocus?: () => void
  onSelect: (entry: ExplorerEntry) => void
  onOpen: (entry: ExplorerEntry) => void
}

export const MillerColumn: React.FC<MillerColumnProps> = ({
  dirKey,
  entries,
  selectedPath,
  focused = false,
  inactiveHighlight = false,
  background,
  emptyText = '此目录为空',
  errorText,
  truncated,
  totalCount,
  loading,
  showSize = false,
  className = '',
  style,
  onFocus,
  onSelect,
  onOpen,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportH, setViewportH] = useState(400)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    setViewportH(el.clientHeight || 400)
    const ro = new ResizeObserver(() => {
      setViewportH(el.clientHeight || 400)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  useEffect(() => {
    setScrollTop(0)
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0
    }
  }, [dirKey])

  const selectedIndex = useMemo(() => {
    if (!selectedPath) return -1
    const key = toFsPathKey(selectedPath)
    return entries.findIndex((e) => toFsPathKey(e.path) === key)
  }, [entries, selectedPath])

  useEffect(() => {
    const el = scrollRef.current
    if (!el || selectedIndex < 0) return
    const top = selectedIndex * ROW_HEIGHT
    const bottom = top + ROW_HEIGHT
    if (top < el.scrollTop) {
      el.scrollTop = top
    } else if (bottom > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, bottom - el.clientHeight)
    }
  }, [selectedIndex])

  const { totalHeight, effectiveScrollTop, startIdx, endIdx } = computeVirtualWindow(
    entries.length,
    ROW_HEIGHT,
    viewportH,
    scrollTop,
    OVERSCAN
  )
  const visibleSlice = entries.slice(startIdx, endIdx)

  useEffect(() => {
    if (scrollTop > effectiveScrollTop) {
      setScrollTop(effectiveScrollTop)
      if (scrollRef.current) {
        scrollRef.current.scrollTop = effectiveScrollTop
      }
    }
  }, [scrollTop, effectiveScrollTop])

  return (
    <div
      data-focused={focused}
      onMouseDown={onFocus}
      className={`sa-parchment-pane-bar relative flex flex-col min-h-0 min-w-0 select-none ${className}`}
      style={{ background, ...style }}
    >
      <div
        ref={scrollRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="flex-1 min-h-0 overflow-y-auto sa-parchment-scroll"
      >
        {errorText ? (
          <div className="p-4 flex flex-col items-center text-center gap-2 mt-8">
            <AlertCircle size={20} style={{ color: 'var(--p-accent)' }} />
            <div className="text-[12.5px] font-medium">{errorText}</div>
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="p-4 text-[12px]" style={{ color: 'var(--p-ink-faint)' }}>
            正在读取目录…
          </div>
        ) : entries.length === 0 ? (
          <div className="p-4 text-[12px] text-center mt-8" style={{ color: 'var(--p-ink-faint)' }}>
            {emptyText}
          </div>
        ) : (
          <div style={{ height: `${totalHeight}px`, position: 'relative' }}>
            <div
              style={{
                position: 'absolute',
                top: `${startIdx * ROW_HEIGHT}px`,
                left: 0,
                right: 0,
              }}
            >
              {visibleSlice.map((entry) => {
                const isSelected = Boolean(
                  selectedPath && toFsPathKey(entry.path) === toFsPathKey(selectedPath)
                )
                const Icon = pickEntryIcon(entry)
                const bg = isSelected
                  ? inactiveHighlight && !focused
                    ? 'var(--p-select-inactive)'
                    : 'var(--p-select)'
                  : 'transparent'

                return (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => {
                      onFocus?.()
                      onSelect(entry)
                    }}
                    onDoubleClick={() => onOpen(entry)}
                    className="w-full flex items-center gap-2 px-2.5 text-left text-[12.5px] cursor-pointer transition-colors hover:bg-[rgba(166,128,78,0.09)]"
                    style={{
                      height: `${ROW_HEIGHT}px`,
                      background: bg,
                      borderLeft:
                        isSelected && (!inactiveHighlight || focused)
                          ? '3px solid var(--p-accent)'
                          : '3px solid transparent',
                      opacity: entry.isHidden ? 0.68 : 1,
                    }}
                    title={entry.path}
                  >
                    <Icon
                      size={14}
                      className="shrink-0"
                      style={{
                        color: entry.isDir
                          ? isSelected
                            ? 'var(--p-accent)'
                            : '#9c6c3b'
                          : 'var(--p-ink-muted)',
                      }}
                    />
                    <span className="truncate flex-1 min-w-0">{entry.name}</span>
                    {showSize && !entry.isDir && (
                      <span
                        className="text-[10.5px] tabular-nums shrink-0"
                        style={{ color: 'var(--p-ink-faint)' }}
                      >
                        {formatFileSize(entry.size)}
                      </span>
                    )}
                    {entry.isDir && (
                      <ChevronRight
                        size={12}
                        className="shrink-0"
                        style={{ color: 'var(--p-ink-faint)' }}
                      />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>

      {truncated && (
        <div
          className="px-2.5 py-1 text-[10.5px] shrink-0"
          style={{
            background: 'var(--p-chrome)',
            borderTop: '1px solid var(--p-border)',
            color: 'var(--p-ink-muted)',
          }}
        >
          仅展示前 {entries.length} / {totalCount} 项
        </div>
      )}
    </div>
  )
}
