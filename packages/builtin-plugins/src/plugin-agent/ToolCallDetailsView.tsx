import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  CheckCircle2,
  Circle,
  ClipboardList,
  Copy,
  ExternalLink,
  FileCode2,
  ListTodo,
  Loader2,
  PanelRight,
  Search,
  Terminal,
  XCircle,
} from 'lucide-react'
import type { AgentToolCallRecord, AgentToolDetail, ChatFileLinkTarget } from '@superagent/shared'
import { useI18n } from '../i18n'
import { stripWorkspaceCwdPrefix } from './conversation-model'
import {
  buildLineDiff,
  buildToolCallDetail,
  parseUnifiedDiff,
  stripShellWrapperPrefix,
  type DiffLine,
} from './tool-detail-parser'

function formatJson(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

const InlineCopyBtn: React.FC<{
  text: string
  label?: string
  onCopyText?: (text: string) => Promise<void> | void
}> = ({ text, label, onCopyText }) => {
  const { t } = useI18n()
  const resolvedLabel = label ?? t('common.copy')
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = () => {
    const run = async () => {
      if (onCopyText) {
        try {
          await onCopyText(text)
          return true
        } catch {
          // 降级到浏览器剪贴板 API
        }
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
        return true
      }
      return false
    }
    void run()
      .then((ok) => {
        if (!ok) return
        setCopied(true)
        if (timerRef.current !== null) clearTimeout(timerRef.current)
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          setCopied(false)
        }, 1400)
      })
      .catch(() => undefined)
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--desk-bg-hover)] cursor-pointer transition-colors"
      style={{ color: copied ? 'var(--desk-success)' : 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-xs)' }}
      aria-label={resolvedLabel}
      title={copied ? t('common.copied') : resolvedLabel}
    >
      {copied ? <Check size={11} /> : <Copy size={11} />}
      <span>{copied ? t('common.copied') : t('common.copy')}</span>
    </button>
  )
}

const MAX_DEFAULT_DIFF_LINES = 200

const DiffViewer: React.FC<{ lines: DiffLine[] }> = ({ lines }) => {
  const { l } = useI18n()
  const [showAll, setShowAll] = useState(false)
  if (lines.length === 0) {
    return (
      <div className="px-2.5 py-2 text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
        {l('无文本差异', 'No text differences')}
      </div>
    )
  }

  const truncated = !showAll && lines.length > MAX_DEFAULT_DIFF_LINES
  const visibleLines = truncated ? lines.slice(0, MAX_DEFAULT_DIFF_LINES) : lines
  const hiddenCount = lines.length - visibleLines.length

  return (
    <div
      className="desk-chat-selectable select-text cursor-text overflow-x-auto max-w-full font-mono leading-snug"
      style={{ fontSize: 'var(--desk-fs-code)' }}
    >
      {visibleLines.map((line, idx) => {
        const bg =
          line.type === 'add'
            ? 'var(--desk-success-soft)'
            : line.type === 'remove'
              ? 'var(--desk-danger-soft)'
              : line.type === 'header'
                ? 'var(--desk-bg-control)'
                : 'transparent'
        const color =
          line.type === 'add'
            ? 'var(--desk-success)'
            : line.type === 'remove'
              ? 'var(--desk-danger)'
              : line.type === 'header'
                ? 'var(--desk-text-secondary)'
                : 'var(--desk-text-primary)'
        const highlightBg =
          line.type === 'add'
            ? 'color-mix(in srgb, var(--desk-success) 30%, transparent)'
            : 'color-mix(in srgb, var(--desk-danger) 28%, transparent)'
        return (
          <div
            key={`${idx}-${line.type}`}
            className="px-2 py-px whitespace-pre min-w-max"
            style={{ background: bg, color }}
          >
            {line.segments && line.segments.length > 0 ? (
              <>
                <span>{line.content[0]}</span>
                {line.segments.map((seg, si) => (
                  <span
                    key={si}
                    style={
                      seg.changed
                        ? {
                            background: highlightBg,
                            borderRadius: 'var(--desk-radius-xs)',
                          }
                        : undefined
                    }
                  >
                    {seg.text}
                  </span>
                ))}
              </>
            ) : (
              line.content || ' '
            )}
          </div>
        )
      })}
      {truncated && (
        <div
          className="select-none px-2.5 py-1.5 flex items-center justify-between text-[11px]"
          style={{
            background: 'var(--desk-bg-control)',
            borderTop: '1px solid var(--desk-separator)',
            color: 'var(--desk-text-secondary)',
          }}
        >
          <span>
            {l(
              '已折叠剩余 {count} 行差异',
              '{count} more diff lines collapsed',
              { count: hiddenCount }
            )}
          </span>
          <button
            type="button"
            onClick={() => setShowAll(true)}
            className="desk-pressable font-medium cursor-pointer px-1.5 py-0.5 rounded"
            style={{ color: 'var(--desk-accent)' }}
          >
            {l('展开全部', 'Show all')}
          </button>
        </div>
      )}
    </div>
  )
}

const LineNumberCodeView: React.FC<{
  content: string
  startLine?: number
}> = ({ content, startLine = 1 }) => {
  const lines = useMemo(() => content.replace(/\r\n/g, '\n').split('\n'), [content])
  const gutterWidth = Math.max(2, String(startLine + lines.length).length)

  return (
    <div
      className="overflow-x-auto max-w-full font-mono leading-snug"
      style={{ fontSize: 'var(--desk-fs-code)' }}
    >
      {lines.map((line, i) => (
        <div key={i} className="flex min-w-max">
          <span
            className="select-none shrink-0 text-right pr-2.5 pl-2 opacity-50 tabular-nums"
            style={{
              minWidth: `${gutterWidth + 2}ch`,
              color: 'var(--desk-text-secondary)',
              borderRight: '1px solid var(--desk-separator)',
            }}
          >
            {startLine + i}
          </span>
          <span className="desk-chat-selectable select-text cursor-text pl-2.5 pr-3 whitespace-pre">
            {line || ' '}
          </span>
        </div>
      ))}
    </div>
  )
}

export const TOOL_CALL_DETAIL_MAX_HEIGHT_PX = 300

export interface ToolCallDetailsViewProps {
  call: AgentToolCallRecord
  cwd?: string
  maxHeight?: number
  borderless?: boolean
  onCopyText?: (text: string) => Promise<void> | void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenDiffInPane?: (info: {
    title: string
    filePath?: string
    unifiedDiff?: string
    before?: string
    after?: string
  }) => void
}

const ToolCallDetailsViewInner: React.FC<ToolCallDetailsViewProps> = ({
  call,
  cwd,
  maxHeight,
  borderless = false,
  onCopyText,
  onOpenFile,
  onOpenDiffInPane,
}) => {
  const resolvedMaxHeight =
    typeof maxHeight === 'number' && Number.isFinite(maxHeight) && maxHeight > 0
      ? Math.round(maxHeight)
      : TOOL_CALL_DETAIL_MAX_HEIGHT_PX
  const { l, t } = useI18n()
  const sourceLabels: Record<'builtin' | 'plugin' | 'mcp' | 'acp', string> = {
    builtin: l('内置', 'Built-in'),
    plugin: l('插件', 'Plugin'),
    mcp: 'MCP',
    acp: 'ACP',
  }
  const riskMetaMap = {
    read: { label: l('只读', 'Read-only'), tone: 'desk-chip-success' },
    mutate: { label: l('变更', 'Mutate'), tone: '' },
    dangerous: { label: l('危险', 'Dangerous'), tone: 'desk-chip-danger' },
  } as const

  const detail: AgentToolDetail | undefined = useMemo(
    () =>
      call.detail ??
      buildToolCallDetail({
        name: call.name,
        kind: call.kind,
        args: call.args,
        result: call.result,
        locations: call.locations,
      }),
    [call.detail, call.name, call.kind, call.args, call.result, call.locations]
  )

  const diffLines = useMemo(() => {
    if (detail?.type !== 'edit') return []
    if (detail.unifiedDiff) return parseUnifiedDiff(detail.unifiedDiff)
    return buildLineDiff(detail.oldString ?? '', detail.newString ?? '')
  }, [detail])

  const riskMeta = riskMetaMap[call.risk] ?? riskMetaMap.mutate

  const renderBody = () => {
    if (detail?.type === 'edit') {
      const displayPath = detail.filePath ? stripWorkspaceCwdPrefix(detail.filePath, cwd) : l('文件编辑', 'File Edit')
      const rawDiffText =
        detail.unifiedDiff ?? diffLines.map((line) => line.content).join('\n')
      return (
        <div
          className="rounded-md overflow-hidden"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div
            className="select-none px-2.5 py-1 flex items-center justify-between gap-2"
            style={{ background: 'var(--desk-bg-control)', borderBottom: '1px solid var(--desk-separator)' }}
          >
            {onOpenFile && detail.filePath ? (
              <button
                type="button"
                data-tool-file-open="true"
                onClick={() => onOpenFile({ filePath: detail.filePath! })}
                className="flex items-center gap-1.5 min-w-0 font-mono text-[11px] bg-transparent border-0 p-0 cursor-pointer underline decoration-dotted underline-offset-2 hover:opacity-80"
                style={{ color: 'var(--desk-accent)' }}
                title={l('在分栏中查看文件：{path}', 'Open file in pane: {path}', { path: detail.filePath })}
              >
                <FileCode2 size={12} className="shrink-0 opacity-85" />
                <span className="truncate">{displayPath}</span>
              </button>
            ) : (
              <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11px]">
                <FileCode2 size={12} className="shrink-0 opacity-75" />
                <span className="truncate" title={detail.filePath}>{displayPath}</span>
              </span>
            )}
            <div className="flex items-center gap-1 shrink-0">
              {onOpenDiffInPane && (detail.unifiedDiff || detail.oldString !== undefined || detail.newString !== undefined) && (
                <button
                  type="button"
                  data-tool-diff-open="true"
                  onClick={() =>
                    onOpenDiffInPane({
                      title: displayPath,
                      filePath: detail.filePath,
                      unifiedDiff: detail.unifiedDiff,
                      before: detail.oldString,
                      after: detail.newString,
                    })
                  }
                  className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--desk-bg-hover)] cursor-pointer transition-colors"
                  style={{ color: 'var(--desk-accent)', fontSize: 'var(--desk-fs-xs)' }}
                  title={l('在分栏中对比差异', 'Open diff in pane')}
                >
                  <PanelRight size={11} />
                  <span>{l('分栏', 'Pane')}</span>
                </button>
              )}
              {rawDiffText && <InlineCopyBtn text={rawDiffText} label={l('复制差异', 'Copy diff')} onCopyText={onCopyText} />}
            </div>
          </div>
          <DiffViewer lines={diffLines} />
        </div>
      )
    }

    if (detail?.type === 'write') {
      const displayPath = detail.filePath ? stripWorkspaceCwdPrefix(detail.filePath, cwd) : l('新建文件', 'New File')
      return (
        <div
          className="rounded-md overflow-hidden"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div
            className="select-none px-2.5 py-1 flex items-center justify-between gap-2"
            style={{ background: 'var(--desk-bg-control)', borderBottom: '1px solid var(--desk-separator)' }}
          >
            {onOpenFile && detail.filePath ? (
              <button
                type="button"
                data-tool-file-open="true"
                onClick={() => onOpenFile({ filePath: detail.filePath! })}
                className="flex items-center gap-1.5 min-w-0 font-mono text-[11px] bg-transparent border-0 p-0 cursor-pointer underline decoration-dotted underline-offset-2 hover:opacity-80"
                style={{ color: 'var(--desk-accent)' }}
                title={l('在分栏中查看文件：{path}', 'Open file in pane: {path}', { path: detail.filePath })}
              >
                <FileCode2 size={12} className="shrink-0 opacity-85" />
                <span className="truncate">{displayPath}</span>
              </button>
            ) : (
              <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11px]">
                <FileCode2 size={12} className="shrink-0 opacity-75" />
                <span className="truncate" title={detail.filePath}>{displayPath}</span>
              </span>
            )}
            <div className="flex items-center gap-1 shrink-0">
              {onOpenFile && detail.filePath && (
                <button
                  type="button"
                  data-tool-file-open-btn="true"
                  onClick={() => onOpenFile({ filePath: detail.filePath! })}
                  className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--desk-bg-hover)] cursor-pointer transition-colors"
                  style={{ color: 'var(--desk-accent)', fontSize: 'var(--desk-fs-xs)' }}
                >
                  <PanelRight size={11} />
                  <span>{l('分栏', 'Pane')}</span>
                </button>
              )}
              {detail.content && <InlineCopyBtn text={detail.content} label={l('复制内容', 'Copy content')} onCopyText={onCopyText} />}
            </div>
          </div>
          {detail.content ? (
            <LineNumberCodeView content={detail.content} startLine={1} />
          ) : (
            <div className="px-2.5 py-2 text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('空文件', 'Empty file')}
            </div>
          )}
        </div>
      )
    }

    if (detail?.type === 'read') {
      const displayPath = detail.filePath ? stripWorkspaceCwdPrefix(detail.filePath, cwd) : l('文件预览', 'File Preview')
      return (
        <div
          className="rounded-md overflow-hidden"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div
            className="select-none px-2.5 py-1 flex items-center justify-between gap-2"
            style={{ background: 'var(--desk-bg-control)', borderBottom: '1px solid var(--desk-separator)' }}
          >
            {onOpenFile && detail.filePath ? (
              <button
                type="button"
                data-tool-file-open="true"
                onClick={() =>
                  onOpenFile({
                    filePath: detail.filePath!,
                    ...(detail.offset && detail.offset > 0 ? { startLine: detail.offset } : {}),
                  })
                }
                className="flex items-center gap-1.5 min-w-0 font-mono text-[11px] bg-transparent border-0 p-0 cursor-pointer underline decoration-dotted underline-offset-2 hover:opacity-80"
                style={{ color: 'var(--desk-accent)' }}
                title={l('在分栏中查看文件：{path}', 'Open file in pane: {path}', { path: detail.filePath })}
              >
                <FileCode2 size={12} className="shrink-0 opacity-85" />
                <span className="truncate">{displayPath}</span>
                {detail.offset && detail.offset > 1 && (
                  <span className="opacity-65 shrink-0">:{detail.offset}</span>
                )}
              </button>
            ) : (
              <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11px]">
                <FileCode2 size={12} className="shrink-0 opacity-75" />
                <span className="truncate" title={detail.filePath}>{displayPath}</span>
                {detail.offset && detail.offset > 1 && (
                  <span className="opacity-65 shrink-0">:{detail.offset}</span>
                )}
              </span>
            )}
            <div className="flex items-center gap-1 shrink-0">
              {onOpenFile && detail.filePath && (
                <button
                  type="button"
                  data-tool-file-open-btn="true"
                  onClick={() =>
                    onOpenFile({
                      filePath: detail.filePath!,
                      ...(detail.offset && detail.offset > 0 ? { startLine: detail.offset } : {}),
                    })
                  }
                  className="select-none inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-[var(--desk-bg-hover)] cursor-pointer transition-colors"
                  style={{ color: 'var(--desk-accent)', fontSize: 'var(--desk-fs-xs)' }}
                >
                  <PanelRight size={11} />
                  <span>{l('分栏', 'Pane')}</span>
                </button>
              )}
              {detail.content && <InlineCopyBtn text={detail.content} label={l('复制文件片段', 'Copy file snippet')} onCopyText={onCopyText} />}
            </div>
          </div>
          {detail.content ? (
            <LineNumberCodeView content={detail.content} startLine={detail.offset ?? 1} />
          ) : (
            <div className="px-2.5 py-2 text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('暂无返回内容', 'No content returned')}
            </div>
          )}
        </div>
      )
    }

    if (detail?.type === 'shell') {
      const cleanCmd = stripShellWrapperPrefix(detail.command)
      const output = (detail.output ?? '').replace(/^\n+/, '')
      const fullCopy = output ? `${cleanCmd}\n\n${output}` : cleanCmd
      const hasExit = typeof detail.exitCode === 'number'
      return (
        <div
          className="rounded-md overflow-hidden"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div
            className="select-none px-2.5 py-1 flex items-center justify-between gap-2"
            style={{ background: 'var(--desk-bg-control)', borderBottom: '1px solid var(--desk-separator)' }}
          >
            <span className="flex items-center gap-1.5 min-w-0 text-[11px]">
              <Terminal size={12} className="shrink-0 opacity-75" />
              <span className="truncate font-mono">{detail.cwd ? stripWorkspaceCwdPrefix(detail.cwd, cwd) : 'Shell'}</span>
              {hasExit && (
                <span
                  className={`desk-chip h-4 px-1.5 text-[10px] tabular-nums ${
                    detail.exitCode === 0 ? 'desk-chip-success' : 'desk-chip-danger'
                  }`}
                >
                  exit {detail.exitCode}
                </span>
              )}
            </span>
            <InlineCopyBtn text={fullCopy} label={l('复制命令与输出', 'Copy command and output')} onCopyText={onCopyText} />
          </div>
          <pre
            className="desk-chat-selectable select-text cursor-text p-2.5 overflow-x-auto max-w-full font-mono leading-snug whitespace-pre m-0"
            style={{ fontSize: 'var(--desk-fs-code)' }}
          >
            <span style={{ color: 'var(--desk-accent)' }}>$ </span>
            {cleanCmd}
            {output ? `\n\n${output}` : ''}
          </pre>
        </div>
      )
    }

    if (detail?.type === 'search') {
      return (
        <div className="flex flex-col gap-1.5">
          {detail.query && (
            <div className="flex items-center gap-1.5 text-[11px]">
              <Search size={12} className="shrink-0 opacity-70" />
              <span className="desk-chat-selectable select-text font-mono px-1.5 py-0.5 rounded" style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}>
                {detail.query}
              </span>
              {detail.path && (
                <span className="opacity-70 font-mono truncate">{stripWorkspaceCwdPrefix(detail.path, cwd)}</span>
              )}
            </div>
          )}
          {detail.filePaths && detail.filePaths.length > 0 && (
            <div
              className="desk-chat-selectable select-text cursor-text rounded-md p-2 font-mono flex flex-col gap-0.5 max-h-36 overflow-y-auto desk-reply-scroll"
              style={{
                fontSize: 'var(--desk-fs-code)',
                background: 'var(--desk-bg-surface)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              {detail.filePaths.map((p, i) =>
                onOpenFile ? (
                  <button
                    key={`${p}-${i}`}
                    type="button"
                    data-tool-file-open="true"
                    onClick={() => onOpenFile({ filePath: p })}
                    className="truncate text-left bg-transparent border-0 p-0 cursor-pointer underline decoration-dotted underline-offset-2 hover:opacity-80"
                    style={{ color: 'var(--desk-accent)', font: 'inherit' }}
                    title={p}
                  >
                    {stripWorkspaceCwdPrefix(p, cwd)}
                  </button>
                ) : (
                  <div key={`${p}-${i}`} className="truncate" title={p}>
                    {stripWorkspaceCwdPrefix(p, cwd)}
                  </div>
                )
              )}
            </div>
          )}
          {detail.webResults && detail.webResults.length > 0 && (
            <div className="flex flex-col gap-1">
              {detail.webResults.map((item, i) => (
                <div
                  key={`${item.url}-${i}`}
                  className="rounded-md px-2.5 py-1.5 flex items-center justify-between gap-2"
                  style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
                >
                  <span className="desk-chat-selectable select-text truncate text-[11.5px] font-medium">
                    {item.title}
                  </span>
                  {isSafeHttpUrl(item.url) && (
                    <a
                      href={item.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="shrink-0 inline-flex items-center gap-1 text-[10.5px]"
                      style={{ color: 'var(--desk-accent)' }}
                    >
                      {t('common.open')} <ExternalLink size={10} />
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}
          {detail.content && (
            <pre
              className="desk-chat-selectable select-text cursor-text p-2 rounded overflow-x-auto max-w-full font-mono leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
              style={{
                fontSize: 'var(--desk-fs-code)',
                background: 'var(--desk-bg-surface)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              {detail.content}
            </pre>
          )}
        </div>
      )
    }

    if (detail?.type === 'fetch') {
      return (
        <div
          className="rounded-md overflow-hidden"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div
            className="px-2.5 py-1 flex items-center justify-between gap-2 text-[11px]"
            style={{ background: 'var(--desk-bg-control)', borderBottom: '1px solid var(--desk-separator)' }}
          >
            <span className="desk-chat-selectable select-text font-mono truncate">{detail.url}</span>
            {isSafeHttpUrl(detail.url) && (
              <a
                href={detail.url}
                target="_blank"
                rel="noreferrer noopener"
                className="select-none shrink-0 inline-flex items-center gap-1 text-[10.5px]"
                style={{ color: 'var(--desk-accent)' }}
              >
                {t('common.open')} <ExternalLink size={10} />
              </a>
            )}
          </div>
          {detail.content && (
            <pre
              className="desk-chat-selectable select-text cursor-text p-2.5 overflow-x-auto max-w-full font-mono leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
              style={{ fontSize: 'var(--desk-fs-code)' }}
            >
              {detail.content}
            </pre>
          )}
        </div>
      )
    }

    if (detail?.type === 'todo') {
      const done = detail.todos.filter((t) => t.status === 'completed').length
      return (
        <div
          className="rounded-md p-2 flex flex-col gap-1.5"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div className="select-none flex items-center justify-between text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
            <span className="inline-flex items-center gap-1 font-medium">
              <ListTodo size={12} /> {l('任务清单', 'Task List')}
            </span>
            <span className="tabular-nums">{done}/{detail.todos.length}</span>
          </div>
          <div className="flex flex-col gap-1">
            {detail.todos.map((item, i) => (
              <div key={i} className="flex items-start gap-1.5 text-[11.5px]">
                {item.status === 'completed' ? (
                  <CheckCircle2 size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--desk-success)' }} />
                ) : item.status === 'in_progress' ? (
                  <Loader2 size={13} className="shrink-0 mt-0.5 animate-spin" style={{ color: 'var(--desk-accent)' }} />
                ) : (
                  <Circle size={13} className="shrink-0 mt-0.5 opacity-45" />
                )}
                <span
                  className={`desk-chat-selectable select-text flex-1 min-w-0 [overflow-wrap:anywhere] ${
                    item.status === 'completed' ? 'line-through opacity-70' : ''
                  }`}
                >
                  {item.content}
                </span>
              </div>
            ))}
          </div>
        </div>
      )
    }

    if (detail?.type === 'plan') {
      const done = detail.steps.filter((s) => s.status === 'completed').length
      return (
        <div
          className="rounded-md p-2 flex flex-col gap-1.5"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div className="select-none flex items-center justify-between text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
            <span className="inline-flex items-center gap-1 font-medium">
              <ClipboardList size={12} /> {detail.title || l('执行计划', 'Execution Plan')}
            </span>
            <span className="tabular-nums">{done}/{detail.steps.length}</span>
          </div>
          <div className="flex flex-col gap-1">
            {detail.steps.map((step, i) => (
              <div key={i} className="flex items-start gap-1.5 text-[11.5px]">
                {step.status === 'completed' ? (
                  <CheckCircle2 size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--desk-success)' }} />
                ) : step.status === 'in_progress' ? (
                  <Loader2 size={13} className="shrink-0 mt-0.5 animate-spin" style={{ color: 'var(--desk-accent)' }} />
                ) : step.status === 'failed' ? (
                  <XCircle size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--desk-danger)' }} />
                ) : (
                  <Circle size={13} className="shrink-0 mt-0.5 opacity-45" />
                )}
                <span className="desk-chat-selectable select-text flex-1 min-w-0 [overflow-wrap:anywhere]">
                  {step.title}
                </span>
                {step.priority && (
                  <span
                    className={`select-none desk-chip h-4 px-1.5 text-[9.5px] ${
                      step.priority === 'high'
                        ? 'desk-chip-danger'
                        : step.priority === 'medium'
                          ? 'desk-chip-warning'
                          : ''
                    }`}
                  >
                    {step.priority}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )
    }

    // 默认回退：结构化参数与结果
    return (
      <>
        <div>
          <div className="select-none text-[10px] mb-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('参数', 'Arguments')}
          </div>
          <pre
            className="desk-chat-selectable select-text cursor-text p-2 rounded overflow-x-auto max-w-full font-mono leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
            style={{
              fontSize: 'var(--desk-fs-code)',
              background: 'var(--desk-bg-surface)',
              border: '1px solid var(--desk-separator)',
            }}
          >
            {formatJson(call.args)}
          </pre>
        </div>

        {(call.result !== undefined || call.error) && (
          <div>
            <div
              className="select-none text-[10px] mb-0.5"
              style={{ color: call.error ? 'var(--desk-danger)' : 'var(--desk-text-secondary)' }}
            >
              {call.error ? l('错误', 'Error') : l('结果', 'Result')}
            </div>
            <pre
              className="desk-chat-selectable select-text cursor-text p-2 rounded overflow-x-auto max-w-full font-mono leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
              style={{
                fontSize: 'var(--desk-fs-code)',
                background: call.error ? 'var(--desk-danger-soft)' : 'var(--desk-bg-surface)',
                border: '1px solid var(--desk-separator)',
              }}
            >
              {call.error ? call.error : formatJson(call.result)}
            </pre>
          </div>
        )}
      </>
    )
  }

  return (
    <div
      data-tool-call-details="true"
      className={
        borderless
          ? 'rounded-b-lg border-t overflow-hidden min-w-0 max-w-full flex flex-col'
          : 'rounded-lg overflow-hidden min-w-0 max-w-full flex flex-col'
      }
      style={{
        maxHeight: `${resolvedMaxHeight}px`,
        fontSize: 'var(--desk-fs-sm)',
        background: 'var(--desk-bg-control)',
        ...(borderless
          ? { borderColor: 'var(--desk-separator)' }
          : { border: '1px solid var(--desk-separator)' }),
      }}
    >
      {/* 详情头部元信息 */}
      <div
        className="select-none px-2.5 py-1.5 flex items-center gap-1.5 flex-wrap shrink-0"
        style={{
          borderBottom: '1px solid var(--desk-separator)',
          color: 'var(--desk-text-secondary)',
        }}
      >
        <span className="font-mono font-medium break-all" style={{ color: 'var(--desk-text-primary)' }}>
          {call.name}
        </span>
        <span className="desk-chip">{sourceLabels[call.source] ?? call.source}</span>
        <span className={`desk-chip ${riskMeta.tone}`}>{riskMeta.label}</span>
        {call.truncated && <span className="desk-chip">{l('已截断', 'Truncated')}</span>}
        {call.durationMs !== undefined && (
          <span className="tabular-nums">{call.durationMs}ms</span>
        )}
      </div>

      {/* Block 布局滚动视口包裹内部 flex 容器，防止子卡片被 flex 压缩而不触发滚动 */}
      <div
        data-tool-call-details-body="true"
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain desk-reply-scroll"
      >
        <div className="p-2.5 flex flex-col gap-2 min-w-0 max-w-full">
          {renderBody()}

          {call.progressMessages && call.progressMessages.length > 0 && (
            <div>
              <div className="select-none text-[10px] mb-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
                {l('进度', 'Progress')}
              </div>
              <div
                className="desk-chat-selectable select-text cursor-text flex flex-col gap-0.5 font-mono text-[10.5px] whitespace-pre-wrap [overflow-wrap:anywhere]"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {call.progressMessages.map((line, i) => (
                  <div key={i}>{line}</div>
                ))}
              </div>
            </div>
          )}

          {detail && detail.type !== 'todo' && detail.type !== 'plan' && call.error && (
            <pre
              className="desk-chat-selectable select-text cursor-text p-2 rounded overflow-x-auto max-w-full font-mono text-[11px] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] m-0"
              style={{ background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' }}
            >
              {call.error}
            </pre>
          )}
        </div>
      </div>
    </div>
  )
}

export const ToolCallDetailsView = React.memo(ToolCallDetailsViewInner)
