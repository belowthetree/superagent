import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  Bot,
  Copy,
  Forward,
  Loader2,
  Pencil,
  Plus,
  Square,
  X,
} from 'lucide-react'
import {
  MAX_ACTIVE_AGENTS_PER_SESSION,
  formatAcpModelDisplay,
  type AddAgentToSessionOptions,
  type AgentExternalRuntimeConfig,
  type AgentSessionMeta,
  type LlmProviderConfig,
  type SubagentProfile,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import { resolveSessionTabTitle } from './session-groups'

export interface SessionAgentTabBarProps {
  groupId?: string
  activeTabs: AgentSessionMeta[]
  archivedTabs: AgentSessionMeta[]
  activeSessionId: string | null
  runningSessionIds: ReadonlySet<string>
  pendingApprovalSessionIds: ReadonlySet<string>
  subagents: readonly SubagentProfile[]
  enabledLlms: readonly LlmProviderConfig[]
  enabledAcps: readonly [string, AgentExternalRuntimeConfig][]
  altKeyHeld?: boolean
  busyArchiveSessionId?: string | null
  onSelectTab: (sessionId: string) => void
  onAddAgent: (opts: AddAgentToSessionOptions & { seedFromCurrent?: boolean }) => Promise<void> | void
  onRenameTab: (sessionId: string, tabLabel: string) => Promise<void> | void
  onArchiveTab: (sessionId: string, opts?: { forceCancel?: boolean }) => Promise<void> | void
  onArchiveOtherTabs?: (keepSessionId: string) => Promise<void> | void
  onRestoreTab: (sessionId: string) => Promise<void> | void
  onReorderTabs: (orderedSessionIds: string[]) => Promise<void> | void
  onDuplicateTab?: (tab: AgentSessionMeta) => Promise<void> | void
  onCancelTabRun?: (sessionId: string) => Promise<void> | void
  onDismissBusyArchive?: () => void
  onRelayFromTab?: (sourceSessionId: string) => void
}

function getModelShortLabel(tab: AgentSessionMeta): string {
  if (tab.modelId && tab.modelId !== 'default') {
    const pretty = formatAcpModelDisplay(tab.modelId)
    const slash = pretty.lastIndexOf('/')
    return slash >= 0 ? pretty.slice(slash + 1) : pretty
  }
  if (tab.runtimeId && tab.runtimeId !== 'builtin') return tab.runtimeId
  if (tab.providerId) return tab.providerId
  return 'LLM'
}

function getTabBadgeLabel(index: number, total: number): { label: string; titleHint?: string } | null {
  if (index < 8) return { label: String(index + 1), titleHint: `Alt+${index + 1}` }
  if (total <= 9 && index === 8) return { label: '9', titleHint: 'Alt+9' }
  if (total > 9 && index === total - 1) return { label: '9', titleHint: 'Alt+9' }
  return null
}

export const SessionAgentTabBar: React.FC<SessionAgentTabBarProps> = ({
  activeTabs,
  archivedTabs,
  activeSessionId,
  runningSessionIds,
  pendingApprovalSessionIds,
  subagents,
  enabledLlms,
  enabledAcps,
  altKeyHeld = false,
  busyArchiveSessionId,
  onSelectTab,
  onAddAgent,
  onRenameTab,
  onArchiveTab,
  onArchiveOtherTabs,
  onRestoreTab,
  onReorderTabs,
  onDuplicateTab,
  onCancelTabRun,
  onDismissBusyArchive,
  onRelayFromTab,
}) => {
  const { l, t } = useI18n()
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const [archiveMenuOpen, setArchiveMenuOpen] = useState(false)
  const [seedFromCurrent, setSeedFromCurrent] = useState(false)
  const [customSelection, setCustomSelection] = useState('')
  const [editingTabId, setEditingTabId] = useState<string | null>(null)
  const [editingLabel, setEditingLabel] = useState('')
  const [contextMenu, setContextMenu] = useState<{
    sessionId: string
    x: number
    y: number
  } | null>(null)
  const [draggedTabId, setDraggedTabId] = useState<string | null>(null)
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null)

  const addPopoverRef = useRef<HTMLDivElement>(null)
  const archivePopoverRef = useRef<HTMLDivElement>(null)
  const contextMenuRef = useRef<HTMLDivElement>(null)

  const enabledSubagents = useMemo(
    () => subagents.filter((s) => s.enabled !== false),
    [subagents]
  )

  const customTargets = useMemo(() => {
    const items: Array<{
      value: string
      label: string
      providerKind: 'llm' | 'acp'
      providerId: string
      runtimeId: string
      modelId?: string
    }> = []
    for (const p of enabledLlms) {
      items.push({
        value: `llm:${p.id}:${p.model}`,
        label: `${p.label} · ${p.model}`,
        providerKind: 'llm',
        providerId: p.id,
        runtimeId: 'builtin',
        modelId: p.model,
      })
    }
    for (const [id, cfg] of enabledAcps) {
      items.push({
        value: `acp:${id}:default`,
        label: `${cfg.label || id} (ACP)`,
        providerKind: 'acp',
        providerId: id,
        runtimeId: id,
      })
    }
    return items
  }, [enabledLlms, enabledAcps])

  const effectiveCustomValue = customSelection || customTargets[0]?.value || ''
  const atActiveLimit = activeTabs.length >= MAX_ACTIVE_AGENTS_PER_SESSION
  const isOnlyTab = activeTabs.length <= 1

  useEffect(() => {
    if (!addMenuOpen && !archiveMenuOpen && !contextMenu) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (addMenuOpen && addPopoverRef.current && !addPopoverRef.current.contains(target)) {
        setAddMenuOpen(false)
      }
      if (
        archiveMenuOpen &&
        archivePopoverRef.current &&
        !archivePopoverRef.current.contains(target)
      ) {
        setArchiveMenuOpen(false)
      }
      if (contextMenu && contextMenuRef.current && !contextMenuRef.current.contains(target)) {
        setContextMenu(null)
      }
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAddMenuOpen(false)
        setArchiveMenuOpen(false)
        setContextMenu(null)
      }
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [addMenuOpen, archiveMenuOpen, contextMenu])

  const commitRename = (sessionId: string) => {
    const clean = editingLabel.trim()
    setEditingTabId(null)
    if (clean) {
      void onRenameTab(sessionId, clean.slice(0, 32))
    }
  }

  const handleDropTab = (targetId: string) => {
    const srcId = draggedTabId
    setDraggedTabId(null)
    setDragOverTabId(null)
    if (!srcId || srcId === targetId) return
    const ids = activeTabs.map((tab) => tab.id)
    const fromIdx = ids.indexOf(srcId)
    const toIdx = ids.indexOf(targetId)
    if (fromIdx < 0 || toIdx < 0) return
    const [moved] = ids.splice(fromIdx, 1)
    ids.splice(toIdx, 0, moved)
    void onReorderTabs(ids)
  }

  const contextTab = contextMenu
    ? activeTabs.find((tab) => tab.id === contextMenu.sessionId) ?? null
    : null
  const busyArchiveTab = busyArchiveSessionId
    ? activeTabs.find((tab) => tab.id === busyArchiveSessionId) ?? null
    : null

  return (
    <div
      data-session-agent-tabbar="true"
      className="relative shrink-0 px-3 flex items-center gap-1.5"
      style={{
        height: 44,
        borderBottom: '1px solid var(--desk-separator)',
        background: 'var(--desk-bg-surface)',
      }}
    >
      <div
        role="tablist"
        aria-label={l('会话 Agent 页签', 'Session Agent Tabs')}
        className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto no-scrollbar"
      >
        {activeTabs.map((tab, idx) => {
          const isActive = tab.id === activeSessionId
          const isWaiting = pendingApprovalSessionIds.has(tab.id)
          const isRunning = runningSessionIds.has(tab.id)
          const isEditing = editingTabId === tab.id
          const badge = getTabBadgeLabel(idx, activeTabs.length)
          const displayLabel = resolveSessionTabTitle(tab)
          const shortModel = getModelShortLabel(tab)
          const hoverTitle = [
            displayLabel,
            tab.providerId || tab.runtimeId,
            tab.modelId,
            tab.modeId ? `mode:${tab.modeId}` : undefined,
            badge?.titleHint,
          ]
            .filter(Boolean)
            .join(' · ')

          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={isActive}
              data-agent-tab-id={tab.id}
              data-agent-tab-order={idx}
              draggable={!isEditing && activeTabs.length > 1}
              onDragStart={() => setDraggedTabId(tab.id)}
              onDragOver={(e) => {
                if (draggedTabId && draggedTabId !== tab.id) {
                  e.preventDefault()
                  setDragOverTabId(tab.id)
                }
              }}
              onDragLeave={() => {
                if (dragOverTabId === tab.id) setDragOverTabId(null)
              }}
              onDrop={(e) => {
                e.preventDefault()
                handleDropTab(tab.id)
              }}
              onDragEnd={() => {
                setDraggedTabId(null)
                setDragOverTabId(null)
              }}
              onClick={() => {
                if (!isEditing) onSelectTab(tab.id)
              }}
              onDoubleClick={() => {
                setEditingTabId(tab.id)
                setEditingLabel(displayLabel.slice(0, 32))
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                setAddMenuOpen(false)
                setArchiveMenuOpen(false)
                setContextMenu({ sessionId: tab.id, x: e.clientX, y: e.clientY })
              }}
              title={hoverTitle}
              className="group shrink-0 flex items-center gap-2 rounded-lg px-2.5 cursor-pointer transition-colors select-none"
              style={{
                height: 32,
                maxWidth: 240,
                minWidth: 0,
                fontSize: 'var(--desk-fs-sm)',
                background: isActive ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                border:
                  dragOverTabId === tab.id
                    ? '1px dashed var(--desk-accent)'
                    : isActive
                      ? '1px solid var(--desk-border-active)'
                      : '1px solid transparent',
                color: isActive ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
              }}
            >
              {badge && (
                <span
                  className="tabular-nums rounded px-1 leading-none shrink-0 font-mono text-[10px]"
                  style={{
                    height: 16,
                    display: 'inline-flex',
                    alignItems: 'center',
                    background: altKeyHeld ? 'var(--desk-accent)' : 'var(--desk-bg-hover)',
                    color: altKeyHeld ? '#fff' : 'var(--desk-text-secondary)',
                  }}
                >
                  {badge.label}
                </span>
              )}

              <span className="w-3.5 h-3.5 shrink-0 flex items-center justify-center">
                {isWaiting ? (
                  <span
                    className="w-2 h-2 rounded-full"
                    style={{ background: 'var(--desk-warning)' }}
                    title={l('待审批', 'Awaiting approval')}
                  />
                ) : isRunning ? (
                  <Loader2
                    size={12}
                    className="animate-spin"
                    style={{ color: 'var(--desk-accent)' }}
                  />
                ) : tab.unread ? (
                  <span
                    data-unread-dot="true"
                    className="w-2 h-2 rounded-full"
                    style={{ background: 'var(--desk-success)' }}
                    title={l('输出已完成（未读）', 'Output finished (unread)')}
                  />
                ) : (
                  <Bot size={12} className="opacity-65" />
                )}
              </span>

              {isEditing ? (
                <input
                  value={editingLabel}
                  autoFocus
                  maxLength={32}
                  onChange={(e) => setEditingLabel(e.target.value)}
                  onBlur={() => commitRename(tab.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      commitRename(tab.id)
                    } else if (e.key === 'Escape') {
                      e.preventDefault()
                      e.stopPropagation()
                      setEditingTabId(null)
                    }
                  }}
                  onClick={(e) => e.stopPropagation()}
                  className="desk-field h-6 px-1.5 text-[12px] w-28"
                />
              ) : (
                <span
                  data-agent-tab-title="true"
                  className="min-w-0 flex-1 font-medium truncate"
                >
                  {displayLabel}
                </span>
              )}

              {!isEditing && shortModel && shortModel !== displayLabel && (
                <span
                  className="text-[10.5px] opacity-60 truncate max-w-[64px] shrink-0"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  {shortModel}
                </span>
              )}

              <button
                type="button"
                disabled={isOnlyTab}
                data-archive-agent-tab={tab.id}
                onClick={(e) => {
                  e.stopPropagation()
                  if (!isOnlyTab) void onArchiveTab(tab.id)
                }}
                title={
                  isOnlyTab
                    ? l('至少保留一个活跃页签', 'Keep at least one active tab')
                    : l(
                        '归档页签（可在已归档页签中恢复）',
                        'Archive tab (can be restored from Archived Tabs)'
                      )
                }
                aria-label={
                  isOnlyTab
                    ? l('至少保留一个活跃页签', 'Keep at least one active tab')
                    : l('归档页签', 'Archive tab')
                }
                className="w-4 h-4 rounded flex items-center justify-center shrink-0 transition-opacity"
                style={{
                  opacity: isOnlyTab ? 0.25 : 0.7,
                  cursor: isOnlyTab ? 'not-allowed' : 'pointer',
                }}
              >
                <X size={11} />
              </button>
            </div>
          )
        })}
      </div>

      {/* 添加 Agent */}
      <div className="relative shrink-0" ref={addPopoverRef}>
        <button
          type="button"
          data-add-agent-tab="true"
          disabled={atActiveLimit}
          onClick={() => {
            setArchiveMenuOpen(false)
            setContextMenu(null)
            setAddMenuOpen((v) => !v)
          }}
          title={
            atActiveLimit
              ? l('活跃页签已达上限 ({max})', 'Active tab limit reached ({max})', {
                  max: MAX_ACTIVE_AGENTS_PER_SESSION,
                })
              : l('添加 Agent 页签', 'Add Agent Tab')
          }
          aria-label={l('添加 Agent', 'Add Agent')}
          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
          style={{ width: 30, height: 30, opacity: atActiveLimit ? 0.4 : 1 }}
        >
          <Plus size={14} />
        </button>

        {addMenuOpen && (
          <div
            data-add-agent-popover="true"
            className="absolute right-0 top-full mt-1 w-72 rounded-xl p-2 flex flex-col gap-2 desk-surface-solid"
            style={{
              zIndex: 90,
              boxShadow: '0 14px 36px rgba(0,0,0,0.32)',
              border: '1px solid var(--desk-border)',
            }}
          >
            <div
              className="text-[11px] font-semibold px-1"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l('添加 Agent 页签', 'Add Agent Tab')}
            </div>

            <label className="flex items-center gap-1.5 px-1 text-[11px] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={seedFromCurrent}
                onChange={(e) => setSeedFromCurrent(e.target.checked)}
              />
              <span>
                {l(
                  '带入当前页签近期摘要作为初始上下文',
                  'Seed with recent summary from active tab'
                )}
              </span>
            </label>

            {enabledSubagents.length > 0 && (
              <div className="flex flex-col gap-1">
                <div
                  className="text-[10px] px-1"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  {l('快捷子智能体', 'Subagent Profiles')}
                </div>
                <div className="max-h-40 overflow-y-auto flex flex-col gap-0.5">
                  {enabledSubagents.map((sub) => (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => {
                        setAddMenuOpen(false)
                        void onAddAgent({
                          runtimeId: sub.providerKind === 'acp' ? sub.providerId : 'builtin',
                          providerKind: sub.providerKind,
                          providerId: sub.providerId,
                          modelId: sub.modelId,
                          ...(sub.reasoningEffort ? { reasoningEffort: sub.reasoningEffort } : {}),
                          subagentId: sub.id,
                          subagentName: sub.name,
                          tabLabel: sub.name,
                          seedFromCurrent,
                        })
                      }}
                      className="w-full text-left rounded-lg px-2 py-1.5 hover:opacity-100 cursor-pointer flex flex-col gap-0.5"
                      style={{ background: 'var(--desk-bg-control)' }}
                    >
                      <span className="text-[11.5px] font-medium truncate">{sub.name}</span>
                      <span
                        className="text-[10px] truncate"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {sub.providerId} · {formatAcpModelDisplay(sub.modelId)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {customTargets.length > 0 && (
              <div
                className="pt-1.5 flex flex-col gap-1.5"
                style={{ borderTop: '1px solid var(--desk-separator)' }}
              >
                <div
                  className="text-[10px] px-1"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  {l('自定义提供商 / 运行时', 'Custom Provider / Runtime')}
                </div>
                <select
                  value={effectiveCustomValue}
                  onChange={(e) => setCustomSelection(e.target.value)}
                  className="desk-field h-7 text-[11px] px-2"
                >
                  {customTargets.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => {
                    const chosen = customTargets.find((it) => it.value === effectiveCustomValue)
                    if (!chosen) return
                    setAddMenuOpen(false)
                    void onAddAgent({
                      runtimeId: chosen.runtimeId,
                      providerKind: chosen.providerKind,
                      providerId: chosen.providerId,
                      ...(chosen.modelId ? { modelId: chosen.modelId } : {}),
                      seedFromCurrent,
                    })
                  }}
                  className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                >
                  {l('添加此页签', 'Add Tab')}
                </button>
              </div>
            )}

            {enabledSubagents.length === 0 && customTargets.length === 0 && (
              <div
                className="text-[11px] px-1 py-2"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {l('暂无已启用的提供商或子智能体', 'No enabled providers or subagents')}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 已归档页签 */}
      <div className="relative shrink-0" ref={archivePopoverRef}>
        <button
          type="button"
          data-archived-agent-tabs-btn="true"
          onClick={() => {
            setAddMenuOpen(false)
            setContextMenu(null)
            setArchiveMenuOpen((v) => !v)
          }}
          title={l('已归档页签 ({count})', 'Archived Tabs ({count})', {
            count: archivedTabs.length,
          })}
          aria-label={l('已归档页签', 'Archived Tabs')}
          className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable flex items-center gap-1 px-2"
          style={{ height: 30 }}
        >
          <Archive size={13} />
          {archivedTabs.length > 0 && (
            <span className="tabular-nums text-[11px]">{archivedTabs.length}</span>
          )}
        </button>

        {archiveMenuOpen && (
          <div
            data-archived-agent-tabs-popover="true"
            className="absolute right-0 top-full mt-1 w-72 rounded-xl p-2 flex flex-col gap-1 desk-surface-solid"
            style={{
              zIndex: 90,
              boxShadow: '0 14px 36px rgba(0,0,0,0.32)',
              border: '1px solid var(--desk-border)',
            }}
          >
            <div
              className="text-[11px] font-semibold px-1 pb-0.5"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {l('已归档页签 ({count})', 'Archived Tabs ({count})', {
                count: archivedTabs.length,
              })}
            </div>
            {archivedTabs.length === 0 ? (
              <div
                className="text-[11px] px-1 py-2"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {l('当前会话暂无已归档页签', 'No archived tabs in this session')}
              </div>
            ) : (
              <div className="max-h-56 overflow-y-auto flex flex-col gap-1">
                {archivedTabs.map((tab) => {
                  const label = resolveSessionTabTitle(tab)
                  return (
                    <div
                      key={tab.id}
                      className="rounded-lg px-2 py-1.5 flex items-center justify-between gap-2"
                      style={{ background: 'var(--desk-bg-control)' }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setArchiveMenuOpen(false)
                          onSelectTab(tab.id)
                        }}
                        className="min-w-0 flex-1 text-left cursor-pointer"
                      >
                        <div className="text-[11.5px] font-medium truncate">{label}</div>
                        <div
                          className="text-[10px] truncate"
                          style={{ color: 'var(--desk-text-secondary)' }}
                        >
                          {l('{count} 条消息', '{count} messages', { count: tab.messageCount })}
                          {tab.modelId ? ` · ${formatAcpModelDisplay(tab.modelId)}` : ''}
                        </div>
                      </button>
                      <button
                        type="button"
                        disabled={atActiveLimit}
                        onClick={() => {
                          setArchiveMenuOpen(false)
                          void onRestoreTab(tab.id)
                        }}
                        className="desk-btn desk-btn-sm desk-btn-primary desk-pressable shrink-0 flex items-center gap-1"
                        title={l('恢复页签', 'Restore tab')}
                      >
                        <ArchiveRestore size={11} />
                        <span>{l('恢复', 'Restore')}</span>
                      </button>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 忙态归档确认条 */}
      {busyArchiveTab && (
        <div
          className="absolute right-2 top-full mt-1 rounded-xl px-3 py-2 flex items-center gap-2 text-[11.5px] desk-surface-solid"
          style={{
            zIndex: 95,
            border: '1px solid var(--desk-warning)',
            boxShadow: '0 10px 28px rgba(0,0,0,0.32)',
          }}
        >
          <span>
            {l(
              '「{name}」正在运行或排队中，是否中止并归档？',
              '"{name}" is running or queued. Cancel and archive?',
              { name: resolveSessionTabTitle(busyArchiveTab) }
            )}
          </span>
          <button
            type="button"
            onClick={() => onDismissBusyArchive?.()}
            className="desk-btn desk-btn-sm desk-pressable"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={() => {
              const id = busyArchiveTab.id
              onDismissBusyArchive?.()
              void onArchiveTab(id, { forceCancel: true })
            }}
            className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
          >
            {l('中止并归档', 'Cancel & Archive')}
          </button>
        </div>
      )}

      {/* 页签右键菜单 */}
      {contextMenu && contextTab && (
        <div
          ref={contextMenuRef}
          className="fixed rounded-xl p-1 flex flex-col gap-0.5 text-[11.5px] min-w-[168px] desk-surface-solid"
          style={{
            left: contextMenu.x,
            top: contextMenu.y,
            zIndex: 1200,
            border: '1px solid var(--desk-border)',
            boxShadow: '0 14px 36px rgba(0,0,0,0.35)',
          }}
        >
          <button
            type="button"
            className="px-2 py-1 rounded-lg text-left flex items-center gap-2 hover:opacity-90 cursor-pointer"
            style={{ background: 'transparent' }}
            onClick={() => {
              const id = contextTab.id
              setContextMenu(null)
              setEditingTabId(id)
              setEditingLabel(resolveSessionTabTitle(contextTab).slice(0, 32))
            }}
          >
            <Pencil size={12} />
            <span>{l('重命名页签', 'Rename tab')}</span>
          </button>
          {onDuplicateTab && (
            <button
              type="button"
              disabled={atActiveLimit}
              className="px-2 py-1 rounded-lg text-left flex items-center gap-2 hover:opacity-90 cursor-pointer"
              onClick={() => {
                setContextMenu(null)
                void onDuplicateTab(contextTab)
              }}
            >
              <Copy size={12} />
              <span>{l('复制配置新建页签', 'Duplicate tab config')}</span>
            </button>
          )}
          {onRelayFromTab && (
            <button
              type="button"
              className="px-2 py-1 rounded-lg text-left flex items-center gap-2 hover:opacity-90 cursor-pointer"
              onClick={() => {
                const id = contextTab.id
                setContextMenu(null)
                onRelayFromTab(id)
              }}
            >
              <Forward size={12} />
              <span>{l('带摘要新建协同页签', 'New tab seeded with summary')}</span>
            </button>
          )}
          {runningSessionIds.has(contextTab.id) && onCancelTabRun && (
            <button
              type="button"
              className="px-2 py-1 rounded-lg text-left flex items-center gap-2 hover:opacity-90 cursor-pointer"
              onClick={() => {
                const id = contextTab.id
                setContextMenu(null)
                void onCancelTabRun(id)
              }}
            >
              <Square size={12} />
              <span>{l('中止运行', 'Stop run')}</span>
            </button>
          )}
          <div style={{ borderTop: '1px solid var(--desk-separator)', margin: '2px 0' }} />
          <button
            type="button"
            disabled={isOnlyTab}
            className="px-2 py-1 rounded-lg text-left flex items-center gap-2 hover:opacity-90 cursor-pointer"
            style={{ opacity: isOnlyTab ? 0.45 : 1 }}
            onClick={() => {
              const id = contextTab.id
              setContextMenu(null)
              if (!isOnlyTab) void onArchiveTab(id)
            }}
          >
            <Archive size={12} />
            <span>{l('归档当前页签', 'Archive this tab')}</span>
          </button>
          {onArchiveOtherTabs && activeTabs.length > 1 && (
            <button
              type="button"
              className="px-2 py-1 rounded-lg text-left flex items-center gap-2 hover:opacity-90 cursor-pointer"
              onClick={() => {
                const id = contextTab.id
                setContextMenu(null)
                void onArchiveOtherTabs(id)
              }}
            >
              <Archive size={12} />
              <span>{l('归档其他页签', 'Archive other tabs')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
