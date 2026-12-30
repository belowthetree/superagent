import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Bot,
  Copy,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  Maximize2,
  Minimize2,
  HardDrive,
} from 'lucide-react'
import {
  computeVirtualWindow,
  formatFileSize,
  toFsPathKey,
  type ExplorerDirListing,
  type ExplorerDriveInfo,
  type ExplorerEntry,
  type ExplorerPreviewResult,
} from '@superagent/shared'
import { MillerColumn } from './MillerColumn'
import { useI18n } from '../i18n'

export interface FilePreviewPaneProps {
  selectedEntry: ExplorerEntry | null
  childListing: ExplorerDirListing | null
  childLoading: boolean
  preview: ExplorerPreviewResult | null
  previewLoading: boolean
  currentDrive?: ExplorerDriveInfo | null
  focused: boolean
  zoomed: boolean
  onToggleZoom: () => void
  onFocus: () => void
  onEnterChild: (entry: ExplorerEntry) => void
  onOpenFile: (filePath: string) => void
  onReveal: (targetPath: string) => void
  onCopyPath: (targetPath: string) => void
  onSendToAgent: (targetPath: string) => void
  cutPathKeys?: ReadonlySet<string>
  onEntryContextMenu?: (e: React.MouseEvent, entry: ExplorerEntry) => void
  onBackgroundContextMenu?: (e: React.MouseEvent) => void
}

/** 极简安全 Markdown 渲染器（纯 React 节点，无 dangerouslySetInnerHTML） */
const FlatMarkdown: React.FC<{ content: string }> = React.memo(({ content }) => {
  const lines = content.split(/\r?\n/)
  const nodes: React.ReactNode[] = []
  let inCode = false
  let codeLines: string[] = []

  const flushCode = (key: string) => {
    if (codeLines.length === 0) return
    nodes.push(
      <pre key={key} className="sa-explorer-md-code">
        {codeLines.join('\n')}
      </pre>
    )
    codeLines = []
  }

  lines.forEach((line, idx) => {
    if (line.trim().startsWith('```')) {
      if (inCode) {
        flushCode(`code-${idx}`)
        inCode = false
      } else {
        inCode = true
      }
      return
    }
    if (inCode) {
      codeLines.push(line)
      return
    }
    const hMatch = /^(#{1,4})\s+(.*)$/.exec(line)
    if (hMatch) {
      nodes.push(
        <div key={`h-${idx}`} className="sa-explorer-md-h" data-level={hMatch[1].length}>
          {hMatch[2]}
        </div>
      )
      return
    }
    if (/^[-*+]\s+/.test(line.trim())) {
      nodes.push(
        <div key={`li-${idx}`} className="flex gap-2 pl-2">
          <span style={{ color: 'var(--desk-text-secondary)' }}>•</span>
          <span>{line.trim().replace(/^[-*+]\s+/, '')}</span>
        </div>
      )
      return
    }
    if (line.trim().startsWith('> ')) {
      nodes.push(
        <blockquote key={`bq-${idx}`} className="sa-explorer-md-quote">
          {line.trim().slice(2)}
        </blockquote>
      )
      return
    }
    if (line.trim() === '') {
      nodes.push(<div key={`sp-${idx}`} className="h-2" />)
      return
    }
    nodes.push(
      <p key={`p-${idx}`} className="break-words">
        {line}
      </p>
    )
  })
  if (inCode) flushCode('code-end')

  return <div className="sa-explorer-md">{nodes}</div>
})

const CODE_LINE_HEIGHT = 20
const CODE_VIRTUAL_THRESHOLD = 200
const CODE_VIRTUAL_OVERSCAN = 16
const MAX_SINGLE_LINE_CHARS = 4096

const VirtualizedCodePreview: React.FC<{ fileKey: string; content: string }> = React.memo(
  ({ fileKey, content }) => {
    const lines = useMemo(() => content.split(/\r?\n/), [content])
    const scrollRef = useRef<HTMLDivElement>(null)
    const [scrollTop, setScrollTop] = useState(0)
    const [viewportH, setViewportH] = useState(480)

    useEffect(() => {
      const el = scrollRef.current
      if (!el) return
      setViewportH(el.clientHeight || 480)
      const ro = new ResizeObserver(() => {
        setViewportH(el.clientHeight || 480)
      })
      ro.observe(el)
      return () => ro.disconnect()
    }, [])

    useEffect(() => {
      setScrollTop(0)
      if (scrollRef.current) {
        scrollRef.current.scrollTop = 0
        scrollRef.current.scrollLeft = 0
      }
    }, [fileKey])

    if (lines.length <= CODE_VIRTUAL_THRESHOLD) {
      return (
        <div ref={scrollRef} className="w-full h-full overflow-auto">
          <div className="sa-explorer-code">
            {lines.map((line, i) => {
              const displayLine =
                line.length > MAX_SINGLE_LINE_CHARS
                  ? `${line.slice(0, MAX_SINGLE_LINE_CHARS)} …`
                  : line
              return (
                <div key={i} className="sa-explorer-code-line">
                  <span className="sa-explorer-code-no">{i + 1}</span>
                  <span className="flex-1 min-w-0 whitespace-pre-wrap break-all">
                    {displayLine || ' '}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      )
    }

    const { totalHeight, startIdx, endIdx } = computeVirtualWindow(
      lines.length,
      CODE_LINE_HEIGHT,
      viewportH,
      scrollTop,
      CODE_VIRTUAL_OVERSCAN
    )
    const visibleLines = lines.slice(startIdx, endIdx)

    return (
      <div
        ref={scrollRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className="w-full h-full overflow-auto"
      >
        <div className="sa-explorer-code">
          <div style={{ position: 'relative', height: totalHeight }}>
            {visibleLines.map((line, offset) => {
              const idx = startIdx + offset
              const displayLine =
                line.length > MAX_SINGLE_LINE_CHARS
                  ? `${line.slice(0, MAX_SINGLE_LINE_CHARS)} …`
                  : line
              return (
                <div
                  key={idx}
                  className="sa-explorer-code-line"
                  style={{
                    position: 'absolute',
                    top: idx * CODE_LINE_HEIGHT,
                    left: 0,
                    height: CODE_LINE_HEIGHT,
                  }}
                >
                  <span className="sa-explorer-code-no">{idx + 1}</span>
                  <span className="whitespace-pre pr-4">{displayLine || ' '}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>
    )
  }
)

export const FilePreviewPane: React.FC<FilePreviewPaneProps> = ({
  selectedEntry,
  childListing,
  childLoading,
  preview,
  previewLoading,
  currentDrive,
  focused,
  zoomed,
  onToggleZoom,
  onFocus,
  onEnterChild,
  onOpenFile,
  onReveal,
  onCopyPath,
  onSendToAgent,
  cutPathKeys,
  onEntryContextMenu,
  onBackgroundContextMenu,
}) => {
  const { l, formatDateTime } = useI18n()
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null)
  const [copiedTip, setCopiedTip] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)

  const formatEntryTime = (ms?: number): string => {
    if (!ms || !Number.isFinite(ms)) return '—'
    try {
      return formatDateTime(ms, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      })
    } catch {
      return '—'
    }
  }

  useEffect(() => {
    setImgDims(null)
  }, [preview?.path, preview?.previewUrl, preview?.mtimeMs, preview?.size])

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current)
      }
    }
  }, [])

  const handleCopy = (target: string) => {
    onCopyPath(target)
    setCopiedTip(true)
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null
      setCopiedTip(false)
    }, 1200)
  }

  // 未选中任何条目：展示当前磁盘摘要或提示
  if (!selectedEntry) {
    return (
      <div
        data-focused={focused}
        onMouseDown={onFocus}
        className="sa-explorer-pane flex-1 min-w-0 flex flex-col items-center justify-center p-6 text-center gap-3"
      >
        <HardDrive size={28} style={{ color: 'var(--desk-text-secondary)' }} />
        <div className="text-[14px] font-semibold">
          {currentDrive ? currentDrive.displayName : l('选择文件或目录预览', 'Select a file or folder to preview')}
        </div>
        {currentDrive && (
          <div
            className="text-[12px] flex flex-col gap-1"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            <span>
              {l('文件系统：{fs}', 'File system: {fs}', {
                fs: currentDrive.fileSystem ?? l('未知', 'Unknown'),
              })}
            </span>
            {currentDrive.totalBytes !== undefined && (
              <span className="tabular-nums">
                {l('可用 {free} / 共 {total}', '{free} free / {total} total', {
                  free: formatFileSize(currentDrive.freeBytes ?? 0),
                  total: formatFileSize(currentDrive.totalBytes),
                })}
              </span>
            )}
          </div>
        )}
      </div>
    )
  }

  // 选中文件夹：实时显示子目录条目列表（严格校验路径匹配避免切换闪烁）
  if (selectedEntry.isDir) {
    const activeChildListing =
      childListing && toFsPathKey(childListing.path) === toFsPathKey(selectedEntry.path)
        ? childListing
        : null
    const dirCount = activeChildListing?.entries.filter((e) => e.isDir).length ?? 0
    const fileCount = (activeChildListing?.entries.length ?? 0) - dirCount
    return (
      <div
        data-focused={focused}
        onMouseDown={onFocus}
        className="sa-explorer-pane flex-1 min-w-0 flex flex-col min-h-0"
      >
        <MillerColumn
          dirKey={selectedEntry.path}
          entries={activeChildListing?.entries ?? []}
          selectedPath={null}
          focused={false}
          loading={childLoading || !activeChildListing}
          errorText={activeChildListing?.error}
          truncated={activeChildListing?.truncated}
          totalCount={activeChildListing?.totalCount}
          showSize
          cutPathKeys={cutPathKeys}
          emptyText={l('此文件夹为空', 'This folder is empty')}
          className="flex-1"
          onSelect={(entry) => onEnterChild(entry)}
          onOpen={(entry) => onEnterChild(entry)}
          onEntryContextMenu={onEntryContextMenu}
          onBackgroundContextMenu={onBackgroundContextMenu}
        />
        <div
          className="px-3 py-2 flex items-center justify-between gap-2 text-[11px] shrink-0"
          style={{
            borderTop: '1px solid var(--desk-separator)',
            color: 'var(--desk-text-secondary)',
          }}
        >
          <span className="tabular-nums truncate">
            {l('共 {total} 项（{dirs} 目录 · {files} 文件）', '{total} items ({dirs} folders · {files} files)', {
              total: activeChildListing?.totalCount ?? 0,
              dirs: dirCount,
              files: fileCount,
            })}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              className="desk-btn desk-btn-sm desk-pressable"
              onClick={() => onReveal(selectedEntry.path)}
              title={l('在资源管理器中定位', 'Reveal in File Explorer')}
            >
              <FolderOpen size={12} /> {l('定位', 'Reveal')}
            </button>
            <button
              type="button"
              className="desk-btn desk-btn-sm desk-pressable"
              onClick={() => handleCopy(selectedEntry.path)}
            >
              <Copy size={12} /> {copiedTip ? l('已复制', 'Copied') : l('复制', 'Copy')}
            </button>
            <button
              type="button"
              className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
              onClick={() => onSendToAgent(selectedEntry.path)}
              title={l('发送到智体对话 (Ctrl+Enter)', 'Send to Agent chat (Ctrl+Enter)')}
            >
              <Bot size={12} /> {l('发给智体', 'Ask Agent')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  // 选中文件：富预览 + 元信息 + 快捷操作
  const activePreview =
    preview && toFsPathKey(preview.path) === toFsPathKey(selectedEntry.path) ? preview : null

  return (
    <div
      data-focused={focused}
      onMouseDown={onFocus}
      className="sa-explorer-pane flex-1 min-w-0 flex flex-col min-h-0"
    >
      {/* 顶部标题行 */}
      <div
        className="px-3 h-9 flex items-center justify-between gap-2 shrink-0"
        style={{ borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div className="min-w-0 flex items-center gap-2">
          <span className="text-[13px] font-medium truncate" title={selectedEntry.name}>
            {selectedEntry.name}
          </span>
          {activePreview?.language && <span className="desk-chip shrink-0">{activePreview.language}</span>}
          {activePreview?.truncated && (
            <span className="desk-chip shrink-0">{l('已截断 (前 64 KB)', 'Truncated (first 64 KB)')}</span>
          )}
        </div>
        {(activePreview?.kind === 'image' || activePreview?.kind === 'text' || activePreview?.kind === 'markdown') && (
          <button
            type="button"
            className="sa-explorer-icon-btn"
            onClick={onToggleZoom}
            title={
              zoomed
                ? l('退出聚焦预览 (Space)', 'Exit focused preview (Space)')
                : l('展开聚焦预览 (Space)', 'Expand focused preview (Space)')
            }
          >
            {zoomed ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
          </button>
        )}
      </div>

      {/* 预览内容主区 */}
      <div className="flex-1 min-h-0 overflow-auto">
        {previewLoading && !activePreview ? (
          <div className="p-4 text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('正在读取文件预览…', 'Loading preview…')}
          </div>
        ) : !activePreview ? (
          <div className="p-4 text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('等待预览…', 'Waiting for preview…')}
          </div>
        ) : activePreview.kind === 'error' ? (
          <div className="p-6 text-center text-[12.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
            {activePreview.error ?? l('无法预览此文件', 'Cannot preview this file')}
          </div>
        ) : activePreview.kind === 'markdown' ? (
          <FlatMarkdown content={activePreview.content ?? ''} />
        ) : activePreview.kind === 'text' ? (
          <VirtualizedCodePreview
            fileKey={activePreview.path}
            content={activePreview.content ?? ''}
          />
        ) : activePreview.kind === 'image' ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-2">
            {/* SVG 严格通过 <img> 隔离渲染，绝不内联 HTML/DOM */}
            <img
              src={activePreview.previewUrl ?? activePreview.dataUrl}
              alt={activePreview.name}
              onLoad={(e) => {
                const img = e.currentTarget
                setImgDims({ w: img.naturalWidth, h: img.naturalHeight })
              }}
              className="max-w-full max-h-[calc(100%-24px)] object-contain"
              style={{
                border: '1px solid var(--desk-border)',
                borderRadius: 'var(--desk-radius-sm)',
                background: 'var(--desk-bg-card-solid)',
              }}
            />
            {imgDims && (
              <span className="text-[11px] tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                {imgDims.w} × {imgDims.h} px
              </span>
            )}
          </div>
        ) : activePreview.kind === 'audio' ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-6 gap-4">
            <FileIcon size={32} style={{ color: 'var(--desk-text-secondary)' }} />
            <div className="text-[13px] font-medium">{activePreview.name}</div>
            <audio
              key={activePreview.previewUrl ?? `${activePreview.path}:${activePreview.mtimeMs}:${activePreview.size}`}
              controls
              src={activePreview.previewUrl ?? activePreview.dataUrl}
              className="w-full max-w-[360px]"
            />
          </div>
        ) : activePreview.kind === 'video' ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-2">
            <video
              key={activePreview.previewUrl ?? `${activePreview.path}:${activePreview.mtimeMs}:${activePreview.size}`}
              controls
              src={activePreview.previewUrl ?? activePreview.dataUrl}
              className="max-w-full max-h-full"
              style={{ borderRadius: 'var(--desk-radius-sm)' }}
            />
          </div>
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center p-6 gap-3 text-center">
            {activePreview.iconDataUrl ? (
              <img src={activePreview.iconDataUrl} alt="" className="w-14 h-14 object-contain" />
            ) : (
              <div
                className="w-14 h-14 flex items-center justify-center"
                style={{
                  background: 'var(--desk-bg-card-solid)',
                  border: '1px solid var(--desk-border)',
                  borderRadius: 'var(--desk-radius)',
                }}
              >
                <FileIcon size={26} style={{ color: 'var(--desk-text-secondary)' }} />
              </div>
            )}
            <div className="text-[14px] font-semibold">{activePreview.name}</div>
            <div
              className="text-[11.5px] tabular-nums flex flex-col gap-1"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <span>
                {l('类型：{type}', 'Type: {type}', {
                  type: activePreview.ext
                    ? activePreview.ext.slice(1).toUpperCase()
                    : l('二进制文件', 'Binary file'),
                })}
              </span>
              <span>{l('大小：{size}', 'Size: {size}', { size: formatFileSize(activePreview.size) })}</span>
              <span>
                {l('修改：{time}', 'Modified: {time}', { time: formatEntryTime(activePreview.mtimeMs) })}
              </span>
              {activePreview.birthtimeMs ? (
                <span>
                  {l('创建：{time}', 'Created: {time}', {
                    time: formatEntryTime(activePreview.birthtimeMs),
                  })}
                </span>
              ) : null}
            </div>
            {activePreview.note && (
              <div
                className="mt-1 px-2.5 py-1 text-[11px]"
                style={{
                  background: 'var(--desk-bg-control)',
                  borderRadius: 'var(--desk-radius-sm)',
                  color: 'var(--desk-text-secondary)',
                }}
              >
                {activePreview.note}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 底部元信息与操作条 */}
      <div
        className="px-3 py-2 flex flex-col gap-1.5 shrink-0"
        style={{ borderTop: '1px solid var(--desk-separator)' }}
      >
        <div
          className="text-[10.5px] tabular-nums flex items-center justify-between gap-2"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          <span>{formatFileSize(selectedEntry.size)}</span>
          <span className="truncate">{formatEntryTime(selectedEntry.mtimeMs)}</span>
        </div>
        <div className="flex items-center gap-1 flex-wrap">
          <button
            type="button"
            className="desk-btn desk-btn-sm desk-pressable"
            onClick={() => onOpenFile(selectedEntry.path)}
          >
            <ExternalLink size={12} /> {l('打开', 'Open')}
          </button>
          <button
            type="button"
            className="desk-btn desk-btn-sm desk-pressable"
            onClick={() => onReveal(selectedEntry.path)}
          >
            <FolderOpen size={12} /> {l('定位', 'Reveal')}
          </button>
          <button
            type="button"
            className="desk-btn desk-btn-sm desk-pressable"
            onClick={() => handleCopy(selectedEntry.path)}
          >
            <Copy size={12} /> {copiedTip ? l('已复制', 'Copied') : l('复制路径', 'Copy Path')}
          </button>
          <div className="flex-1" />
          <button
            type="button"
            className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
            onClick={() => onSendToAgent(selectedEntry.path)}
            title={l('发送到常驻智体 (Ctrl+Enter)', 'Send to Agent (Ctrl+Enter)')}
          >
            <Bot size={12} /> {l('发给智体', 'Ask Agent')}
          </button>
        </div>
      </div>
    </div>
  )
}
