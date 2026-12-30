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
import { useI18n } from '../i18n'

const ROW_HEIGHT = 28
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
  /** 失焦参考栏（上一级目录）：使用次级文本色与更轻的选中填充。 */
  dimmed?: boolean
  emptyText?: string
  errorText?: string
  truncated?: boolean
  totalCount?: number
  loading?: boolean
  showSize?: boolean
  cutPathKeys?: ReadonlySet<string>
  className?: string
  style?: React.CSSProperties
  onFocus?: () => void
  onSelect: (entry: ExplorerEntry) => void
  onOpen: (entry: ExplorerEntry) => void
  onEntryContextMenu?: (e: React.MouseEvent, entry: ExplorerEntry) => void
  onBackgroundContextMenu?: (e: React.MouseEvent) => void
}

export const MillerColumn: React.FC<MillerColumnProps> = ({
  dirKey,
  entries,
  selectedPath,
  focused = false,
  dimmed = false,
  emptyText,
  errorText,
  truncated,
  totalCount,
  loading,
  showSize = false,
  cutPathKeys,
  className = '',
  style,
  onFocus,
  onSelect,
  onOpen,
  onEntryContextMenu,
  onBackgroundContextMenu,
}) => {
  const { l } = useI18n()
  const resolvedEmptyText = emptyText ?? l('此目录为空', 'This folder is empty')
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
      className={`sa-explorer-pane flex flex-col min-h-0 min-w-0 select-none ${className}`}
      style={style}
    >
      <div
        ref={scrollRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        onContextMenu={(e) => {
          if (!onBackgroundContextMenu) return
          e.preventDefault()
          e.stopPropagation()
          onFocus?.()
          onBackgroundContextMenu(e)
        }}
        className="flex-1 min-h-0 overflow-y-auto"
      >
        {errorText ? (
          <div className="p-4 flex flex-col items-center text-center gap-2 mt-8">
            <AlertCircle size={20} style={{ color: 'var(--desk-danger)' }} />
            <div className="text-[12.5px] font-medium">{errorText}</div>
          </div>
        ) : loading && entries.length === 0 ? (
          <div className="p-4 text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('正在读取目录…', 'Loading directory…')}
          </div>
        ) : entries.length === 0 ? (
          <div
            className="p-4 text-[12px] text-center mt-8"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {resolvedEmptyText}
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
                const entryKey = toFsPathKey(entry.path)
                const isSelected = Boolean(selectedPath && entryKey === toFsPathKey(selectedPath))
                const isCut = Boolean(cutPathKeys?.has(entryKey))
                const Icon = pickEntryIcon(entry)
                // 单色图标层级：选中项 > 目录 > 文件；失焦参考栏统一降为次级色。
                const iconColor = isSelected
                  ? 'var(--desk-text-primary)'
                  : dimmed || !entry.isDir
                    ? 'var(--desk-text-secondary)'
                    : 'var(--desk-text-primary)'

                return (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => {
                      onFocus?.()
                      onSelect(entry)
                    }}
                    onDoubleClick={() => onOpen(entry)}
                    onContextMenu={(e) => {
                      if (!onEntryContextMenu) return
                      e.preventDefault()
                      e.stopPropagation()
                      onFocus?.()
                      onEntryContextMenu(e, entry)
                    }}
                    className="sa-explorer-row"
                    data-selected={isSelected}
                    data-dim={dimmed && !isSelected}
                    style={{
                      height: `${ROW_HEIGHT}px`,
                      opacity: isCut ? 0.48 : entry.isHidden ? 0.55 : 1,
                    }}
                    title={entry.path}
                  >
                    <Icon size={14} className="shrink-0" style={{ color: iconColor }} />
                    <span className="truncate flex-1 min-w-0">{entry.name}</span>
                    {showSize && !entry.isDir && (
                      <span
                        className="text-[10.5px] tabular-nums shrink-0"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {formatFileSize(entry.size)}
                      </span>
                    )}
                    {entry.isDir && (
                      <ChevronRight
                        size={12}
                        className="shrink-0"
                        style={{ color: 'var(--desk-text-secondary)' }}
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
          className="px-3 py-1 text-[10.5px] shrink-0"
          style={{
            borderTop: '1px solid var(--desk-separator)',
            color: 'var(--desk-text-secondary)',
          }}
        >
          {l('仅展示前 {shown} / {total} 项', 'Showing first {shown} / {total} items', {
            shown: entries.length,
            total: totalCount,
          })}
        </div>
      )}
    </div>
  )
}
