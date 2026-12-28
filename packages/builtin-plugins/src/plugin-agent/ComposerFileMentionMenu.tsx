import React, { useEffect, useRef } from 'react'
import { AlertCircle, File, Folder, FolderOpen, Loader2, RefreshCw, X } from 'lucide-react'
import type { AgentFileSuggestionEntry } from '@superagent/shared'
import { useI18n } from '../i18n'
import {
  splitPathHighlightSegments,
  type HighlightSegment,
  type ParsedFileMentionToken,
} from './composer-file-mentions'

export interface ComposerFileMentionMenuProps {
  open: boolean
  query: string
  entries: readonly AgentFileSuggestionEntry[]
  activeIndex: number
  loading: boolean
  error: string | null
  rootPath: string
  isWorkspaceScoped: boolean
  workspaceName?: string
  onHoverIndex: (idx: number) => void
  onSelectEntry: (entry: AgentFileSuggestionEntry) => void
  onBrowseLocalFiles?: () => void
  onRetry?: () => void
}

const HighlightedRuns: React.FC<{ segments: readonly HighlightSegment[] }> = ({ segments }) => (
  <>
    {segments.map((seg) =>
      seg.marked ? (
        <span
          key={seg.start}
          className="font-semibold rounded-[2px]"
          style={{
            color: 'var(--desk-accent)',
            background: 'var(--desk-accent-soft)',
          }}
        >
          {seg.text}
        </span>
      ) : (
        <React.Fragment key={seg.start}>{seg.text}</React.Fragment>
      )
    )}
  </>
)

/**
 * Floating `@` file/directory autocomplete menu rendered above the Agent composer.
 */
export const ComposerFileMentionMenu: React.FC<ComposerFileMentionMenuProps> = ({
  open,
  query,
  entries,
  activeIndex,
  loading,
  error,
  rootPath,
  isWorkspaceScoped,
  workspaceName,
  onHoverIndex,
  onSelectEntry,
  onBrowseLocalFiles,
  onRetry,
}) => {
  const { l, t } = useI18n()
  const activeOptionRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open || entries.length === 0) return
    activeOptionRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex, entries.length])

  if (!open) return null

  const headerLabel = isWorkspaceScoped
    ? workspaceName || rootPath || l('当前工作区', 'Workspace')
    : l('本地文件（未绑定工作区）', 'Local files (no workspace bound)')

  return (
    <div
      role="listbox"
      aria-label={l('文件引用补全', 'File mention suggestions')}
      data-composer-file-mention-menu="true"
      className="absolute bottom-full left-0 right-0 mb-2 rounded-xl overflow-hidden flex flex-col desk-surface-solid"
      style={{
        zIndex: 65,
        boxShadow: '0 16px 40px rgba(0, 0, 0, 0.34)',
      }}
    >
      <div
        className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
        style={{
          borderBottom: '1px solid var(--desk-separator)',
          color: 'var(--desk-text-secondary)',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0" title={rootPath || undefined}>
          <FolderOpen size={12} className="shrink-0 opacity-80" />
          <span className="truncate font-medium">{headerLabel}</span>
        </div>
        {onBrowseLocalFiles && (
          <button
            type="button"
            data-file-mention-browse="true"
            onMouseDown={(e) => {
              e.preventDefault()
              onBrowseLocalFiles()
            }}
            className="desk-btn desk-btn-sm desk-btn-ghost shrink-0 text-[10.5px] h-5 px-1.5"
          >
            {l('浏览本地文件…', 'Browse…')}
          </button>
        )}
      </div>

      <div className="max-h-60 overflow-y-auto p-1.5 flex flex-col gap-0.5">
        {loading && entries.length === 0 ? (
          <div
            data-file-mention-status="loading"
            className="px-2.5 py-3 flex items-center gap-2 text-[11.5px]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            <Loader2 size={13} className="animate-spin shrink-0" />
            <span>{l('正在搜索文件…', 'Searching files…')}</span>
          </div>
        ) : error && entries.length === 0 ? (
          <div
            data-file-mention-status="error"
            className="px-2.5 py-3 flex items-center justify-between gap-2 text-[11.5px]"
            style={{ color: 'var(--desk-danger)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <AlertCircle size={13} className="shrink-0" />
              <span className="truncate" title={error}>
                {error}
              </span>
            </div>
            {onRetry && (
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault()
                  onRetry()
                }}
                className="desk-btn desk-btn-sm shrink-0 inline-flex items-center gap-1"
              >
                <RefreshCw size={11} />
                <span>{t('common.retry')}</span>
              </button>
            )}
          </div>
        ) : entries.length === 0 ? (
          <div
            data-file-mention-status="empty"
            className="px-2.5 py-3 text-[11.5px]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {l('未找到匹配的文件或目录', 'No matching files or directories')}
          </div>
        ) : (
          entries.map((entry, idx) => {
            const active = idx === activeIndex
            const isDir = entry.kind === 'directory'
            const { dirSegments, baseSegments } = splitPathHighlightSegments(entry.path, query)
            return (
              <button
                key={`${entry.kind}:${entry.path}`}
                ref={active ? activeOptionRef : undefined}
                type="button"
                role="option"
                aria-selected={active}
                data-file-mention-option={entry.path}
                data-file-mention-kind={entry.kind}
                title={entry.path}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault()
                  onSelectEntry(entry)
                }}
                className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2.5 text-left cursor-pointer"
                style={{
                  background: active ? 'var(--desk-accent-soft)' : 'transparent',
                }}
              >
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  {isDir ? (
                    <Folder
                      size={13}
                      className="shrink-0"
                      style={{ color: 'var(--desk-accent)' }}
                    />
                  ) : (
                    <File
                      size={13}
                      className="shrink-0 opacity-75"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    />
                  )}
                  <span
                    className="font-mono text-[12px] font-medium shrink-0 max-w-[55%] truncate"
                    style={{ color: 'var(--desk-text-primary)' }}
                  >
                    <HighlightedRuns segments={baseSegments} />
                  </span>
                  {dirSegments.length > 0 && (
                    <span
                      className="font-mono text-[11px] truncate flex-1 min-w-0"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      <HighlightedRuns segments={dirSegments} />
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {isDir && (
                    <span className="desk-chip text-[9.5px]">{l('目录', 'Dir')}</span>
                  )}
                  {active && <kbd className="desk-kbd">Tab</kbd>}
                </div>
              </button>
            )
          })
        )}
      </div>

      <div
        className="px-2.5 py-1 flex items-center justify-between gap-2 text-[10px]"
        style={{
          borderTop: '1px solid var(--desk-separator)',
          color: 'var(--desk-text-secondary)',
        }}
      >
        <span>
          {l(
            '↑↓ 选择 · Tab / Enter 插入 · Esc 关闭',
            '↑↓ Navigate · Tab / Enter Insert · Esc Close'
          )}
        </span>
        {loading && entries.length > 0 && <Loader2 size={10} className="animate-spin shrink-0" />}
      </div>
    </div>
  )
}

export interface ComposerMentionChipsProps {
  tokens: readonly ParsedFileMentionToken[]
  disabled?: boolean
  onRemove: (token: ParsedFileMentionToken) => void
}

/**
 * Removable file-mention pill strip derived directly from the composer prompt text.
 */
export const ComposerMentionChips: React.FC<ComposerMentionChipsProps> = ({
  tokens,
  disabled = false,
  onRemove,
}) => {
  const { l } = useI18n()
  if (tokens.length === 0) return null

  return (
    <div
      data-composer-mention-chips="true"
      className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5 pb-0.5"
    >
      {tokens.map((tok) => (
        <span
          key={`${tok.start}:${tok.end}:${tok.raw}`}
          title={tok.path}
          data-composer-mention-chip={tok.path}
          className="inline-flex items-center gap-1 h-5 pl-1.5 pr-1 rounded-md border text-[11px] font-mono max-w-[220px]"
          style={{
            background: 'var(--desk-bg-surface)',
            borderColor: 'var(--desk-separator)',
            color: 'var(--desk-text-primary)',
          }}
        >
          <File
            size={10}
            className="shrink-0 opacity-75"
            style={{ color: 'var(--desk-accent)' }}
          />
          <span className="truncate">{tok.basename}</span>
          <button
            type="button"
            disabled={disabled}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onRemove(tok)}
            aria-label={l('移除引用 {name}', 'Remove mention {name}', { name: tok.basename })}
            title={l('移除引用 {name}', 'Remove mention {name}', { name: tok.basename })}
            className="w-3.5 h-3.5 rounded inline-flex items-center justify-center shrink-0 cursor-pointer opacity-60 hover:opacity-100 disabled:opacity-30 disabled:cursor-not-allowed"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            <X size={10} />
          </button>
        </span>
      ))}
    </div>
  )
}
