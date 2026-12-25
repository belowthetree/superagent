import React, { useEffect, useRef, useState } from 'react'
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
  formatFileSize,
  toFsPathKey,
  type ExplorerDirListing,
  type ExplorerDriveInfo,
  type ExplorerEntry,
  type ExplorerPreviewResult,
} from '@superagent/shared'
import { MillerColumn } from './MillerColumn'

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
}

function formatTime(ms?: number): string {
  if (!ms || !Number.isFinite(ms)) return '—'
  try {
    return new Date(ms).toLocaleString('zh-CN', {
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

/** 极简安全 Markdown 羊皮纸渲染器（纯 React 节点，无 dangerouslySetInnerHTML） */
const ParchmentMarkdown: React.FC<{ content: string }> = ({ content }) => {
  const lines = content.split(/\r?\n/)
  const nodes: React.ReactNode[] = []
  let inCode = false
  let codeLines: string[] = []

  const flushCode = (key: string) => {
    if (codeLines.length === 0) return
    nodes.push(
      <pre
        key={key}
        className="my-2 p-3 rounded-lg overflow-x-auto text-[11.5px] leading-relaxed"
        style={{
          fontFamily: 'var(--p-mono)',
          background: 'rgba(122, 98, 66, 0.08)',
          border: '1px solid var(--p-border)',
          color: 'var(--p-ink)',
        }}
      >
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
      const level = hMatch[1].length
      const size = level === 1 ? '18px' : level === 2 ? '15.5px' : '13.5px'
      nodes.push(
        <div
          key={`h-${idx}`}
          className="font-semibold mt-3 mb-1.5"
          style={{
            fontFamily: 'var(--p-serif)',
            fontSize: size,
            color: 'var(--p-ink)',
            borderBottom: level <= 2 ? '1px solid var(--p-border)' : undefined,
            paddingBottom: level <= 2 ? 3 : 0,
          }}
        >
          {hMatch[2]}
        </div>
      )
      return
    }
    if (/^[-*+]\s+/.test(line.trim())) {
      nodes.push(
        <div key={`li-${idx}`} className="flex gap-2 pl-2 text-[12.5px] leading-6">
          <span style={{ color: 'var(--p-accent)' }}>•</span>
          <span>{line.trim().replace(/^[-*+]\s+/, '')}</span>
        </div>
      )
      return
    }
    if (line.trim().startsWith('> ')) {
      nodes.push(
        <blockquote
          key={`bq-${idx}`}
          className="my-1.5 pl-3 py-0.5 text-[12.5px] leading-6 italic"
          style={{
            borderLeft: '2px solid var(--p-accent)',
            color: 'var(--p-ink-muted)',
          }}
        >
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
      <p key={`p-${idx}`} className="text-[12.5px] leading-6 break-words">
        {line}
      </p>
    )
  })
  if (inCode) flushCode('code-end')

  return <div className="p-4">{nodes}</div>
}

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
}) => {
  const [imgDims, setImgDims] = useState<{ w: number; h: number } | null>(null)
  const [copiedTip, setCopiedTip] = useState(false)
  const copiedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    setImgDims(null)
  }, [preview?.path])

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
        className="sa-parchment-pane-bar flex-1 min-w-0 flex flex-col items-center justify-center p-6 text-center gap-3"
        style={{ background: 'var(--p-preview)' }}
      >
        <HardDrive size={28} style={{ color: 'var(--p-ink-faint)' }} />
        <div
          className="text-[14px] font-semibold"
          style={{ fontFamily: 'var(--p-serif)' }}
        >
          {currentDrive ? currentDrive.displayName : '选择文件或目录预览'}
        </div>
        {currentDrive && (
          <div className="text-[12px] flex flex-col gap-1" style={{ color: 'var(--p-ink-muted)' }}>
            <span>文件系统：{currentDrive.fileSystem ?? '未知'}</span>
            {currentDrive.totalBytes !== undefined && (
              <span className="tabular-nums">
                可用 {formatFileSize(currentDrive.freeBytes ?? 0)} / 共 {formatFileSize(currentDrive.totalBytes)}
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
        className="sa-parchment-pane-bar flex-1 min-w-0 flex flex-col min-h-0"
        style={{ background: 'var(--p-preview)' }}
      >
        <MillerColumn
          dirKey={selectedEntry.path}
          entries={activeChildListing?.entries ?? []}
          selectedPath={null}
          focused={false}
          background="var(--p-preview)"
          loading={childLoading || !activeChildListing}
          errorText={activeChildListing?.error}
          truncated={activeChildListing?.truncated}
          totalCount={activeChildListing?.totalCount}
          showSize
          emptyText="此文件夹为空"
          className="flex-1"
          onSelect={(entry) => onEnterChild(entry)}
          onOpen={(entry) => onEnterChild(entry)}
        />
        <div
          className="px-3 py-2 flex items-center justify-between gap-2 text-[11px] shrink-0"
          style={{
            background: 'var(--p-chrome)',
            borderTop: '1px solid var(--p-border)',
            color: 'var(--p-ink-muted)',
          }}
        >
          <span className="tabular-nums truncate">
            共 {activeChildListing?.totalCount ?? 0} 项（{dirCount} 目录 · {fileCount} 文件）
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              className="sa-parchment-btn h-6 px-2 text-[11px]"
              onClick={() => onReveal(selectedEntry.path)}
              title="在资源管理器中定位"
            >
              <FolderOpen size={12} /> 定位
            </button>
            <button
              type="button"
              className="sa-parchment-btn h-6 px-2 text-[11px]"
              onClick={() => handleCopy(selectedEntry.path)}
            >
              <Copy size={12} /> {copiedTip ? '已复制' : '复制'}
            </button>
            <button
              type="button"
              className="sa-parchment-btn sa-parchment-btn-primary h-6 px-2 text-[11px]"
              onClick={() => onSendToAgent(selectedEntry.path)}
              title="发送到智体对话 (Ctrl+Enter)"
            >
              <Bot size={12} /> 发给智体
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
      className="sa-parchment-pane-bar flex-1 min-w-0 flex flex-col min-h-0"
      style={{ background: 'var(--p-preview)' }}
    >
      {/* 顶部标题行 */}
      <div
        className="px-3 py-2 flex items-center justify-between gap-2 shrink-0"
        style={{ borderBottom: '1px solid var(--p-border)' }}
      >
        <div className="min-w-0 flex items-center gap-2">
          <span
            className="text-[13px] font-semibold truncate"
            style={{ fontFamily: 'var(--p-serif)' }}
            title={selectedEntry.name}
          >
            {selectedEntry.name}
          </span>
          {activePreview?.language && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded shrink-0"
              style={{ background: 'var(--p-accent-soft)', color: 'var(--p-accent)' }}
            >
              {activePreview.language}
            </span>
          )}
          {activePreview?.truncated && (
            <span
              className="text-[10px] px-1.5 py-0.5 rounded shrink-0"
              style={{ background: 'rgba(166, 93, 50, 0.12)', color: 'var(--p-ink-muted)' }}
            >
              已截断 (前 64 KB)
            </span>
          )}
        </div>
        {(activePreview?.kind === 'image' || activePreview?.kind === 'text' || activePreview?.kind === 'markdown') && (
          <button
            type="button"
            className="sa-parchment-btn h-6 w-6 p-0 shrink-0"
            onClick={onToggleZoom}
            title={zoomed ? '退出聚焦预览 (Space)' : '展开聚焦预览 (Space)'}
          >
            {zoomed ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
          </button>
        )}
      </div>

      {/* 预览内容主区 */}
      <div className="flex-1 min-h-0 overflow-auto sa-parchment-scroll">
        {previewLoading && !activePreview ? (
          <div className="p-4 text-[12px]" style={{ color: 'var(--p-ink-faint)' }}>
            正在读取文件预览…
          </div>
        ) : !activePreview ? (
          <div className="p-4 text-[12px]" style={{ color: 'var(--p-ink-faint)' }}>
            等待预览…
          </div>
        ) : activePreview.kind === 'error' ? (
          <div className="p-6 text-center text-[12.5px]" style={{ color: 'var(--p-ink-muted)' }}>
            {activePreview.error ?? '无法预览此文件'}
          </div>
        ) : activePreview.kind === 'markdown' ? (
          <ParchmentMarkdown content={activePreview.content ?? ''} />
        ) : activePreview.kind === 'text' ? (
          <div
            className="p-3 text-[11.5px] leading-5 whitespace-pre font-mono"
            style={{ fontFamily: 'var(--p-mono)', color: 'var(--p-ink)' }}
          >
            {(activePreview.content ?? '').split(/\r?\n/).map((line, i) => (
              <div key={i} className="flex">
                <span
                  className="w-10 pr-3 text-right shrink-0 select-none tabular-nums"
                  style={{ color: 'var(--p-ink-faint)' }}
                >
                  {i + 1}
                </span>
                <span className="flex-1 min-w-0 whitespace-pre-wrap break-all">{line || ' '}</span>
              </div>
            ))}
          </div>
        ) : activePreview.kind === 'image' ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-2">
            {/* SVG 严格通过 <img> 隔离渲染，绝不内联 HTML/DOM */}
            <img
              src={activePreview.dataUrl}
              alt={activePreview.name}
              onLoad={(e) => {
                const img = e.currentTarget
                setImgDims({ w: img.naturalWidth, h: img.naturalHeight })
              }}
              className="max-w-full max-h-[calc(100%-24px)] object-contain rounded-lg"
              style={{
                border: '1px solid var(--p-border)',
                background: 'rgba(255, 255, 255, 0.55)',
              }}
            />
            {imgDims && (
              <span className="text-[11px] tabular-nums" style={{ color: 'var(--p-ink-muted)' }}>
                {imgDims.w} × {imgDims.h} px
              </span>
            )}
          </div>
        ) : activePreview.kind === 'audio' ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-6 gap-4">
            <FileIcon size={32} style={{ color: 'var(--p-accent)' }} />
            <div className="text-[13px] font-medium">{activePreview.name}</div>
            <audio key={activePreview.path} controls src={activePreview.dataUrl} className="w-full max-w-[360px]" />
          </div>
        ) : activePreview.kind === 'video' ? (
          <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-2">
            <video
              key={activePreview.path}
              controls
              src={activePreview.dataUrl}
              className="max-w-full max-h-full rounded-lg"
              style={{ border: '1px solid var(--p-border)' }}
            />
          </div>
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center p-6 gap-3 text-center">
            {activePreview.iconDataUrl ? (
              <img src={activePreview.iconDataUrl} alt="" className="w-14 h-14 object-contain" />
            ) : (
              <div
                className="w-14 h-14 rounded-2xl flex items-center justify-center"
                style={{ background: 'var(--p-select-inactive)', border: '1px solid var(--p-border)' }}
              >
                <FileIcon size={26} style={{ color: 'var(--p-accent)' }} />
              </div>
            )}
            <div className="text-[14px] font-semibold" style={{ fontFamily: 'var(--p-serif)' }}>
              {activePreview.name}
            </div>
            <div className="text-[11.5px] tabular-nums flex flex-col gap-1" style={{ color: 'var(--p-ink-muted)' }}>
              <span>类型：{activePreview.ext ? activePreview.ext.slice(1).toUpperCase() : '二进制文件'}</span>
              <span>大小：{formatFileSize(activePreview.size)}</span>
              <span>修改：{formatTime(activePreview.mtimeMs)}</span>
              {activePreview.birthtimeMs ? <span>创建：{formatTime(activePreview.birthtimeMs)}</span> : null}
            </div>
            {activePreview.note && (
              <div
                className="mt-1 px-3 py-1.5 rounded-md text-[11px]"
                style={{ background: 'var(--p-accent-soft)', color: 'var(--p-accent)' }}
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
        style={{
          background: 'var(--p-chrome)',
          borderTop: '1px solid var(--p-border)',
        }}
      >
        <div
          className="text-[10.5px] tabular-nums flex items-center justify-between gap-2"
          style={{ color: 'var(--p-ink-muted)' }}
        >
          <span>{formatFileSize(selectedEntry.size)}</span>
          <span className="truncate">{formatTime(selectedEntry.mtimeMs)}</span>
        </div>
        <div className="flex items-center gap-1 flex-wrap">
          <button
            type="button"
            className="sa-parchment-btn h-6 px-2 text-[11px]"
            onClick={() => onOpenFile(selectedEntry.path)}
          >
            <ExternalLink size={12} /> 打开
          </button>
          <button
            type="button"
            className="sa-parchment-btn h-6 px-2 text-[11px]"
            onClick={() => onReveal(selectedEntry.path)}
          >
            <FolderOpen size={12} /> 定位
          </button>
          <button
            type="button"
            className="sa-parchment-btn h-6 px-2 text-[11px]"
            onClick={() => handleCopy(selectedEntry.path)}
          >
            <Copy size={12} /> {copiedTip ? '已复制' : '复制路径'}
          </button>
          <div className="flex-1" />
          <button
            type="button"
            className="sa-parchment-btn sa-parchment-btn-primary h-6 px-2 text-[11px]"
            onClick={() => onSendToAgent(selectedEntry.path)}
            title="发送给常驻智体 (Ctrl+Enter)"
          >
            <Bot size={12} /> 发给智体
          </button>
        </div>
      </div>
    </div>
  )
}
