import React, { useMemo, useState } from 'react'
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderOpen,
  Layers,
  Loader2,
  MoreVertical,
  Pin,
  Plus,
  Search,
  Trash2,
} from 'lucide-react'
import type {
  RemoteDirectorySnapshot,
  RemoteSessionGroupSummary,
} from '@superagent/remote-protocol'
import type { RemotePermission } from '@superagent/shared'
import {
  buildWorkspacesViewModel,
  canDeleteSessions,
  formatRelativeTimestamp,
  type WorkspacesViewMode,
} from '../lib/workspace-view-model'

export interface WorkspacesTabProps {
  snapshot: RemoteDirectorySnapshot | null
  permissions: readonly RemotePermission[]
  connected: boolean
  onOpenSession: (sessionId: string) => void
  onCreateSession: (workspaceId?: string) => Promise<void>
  onPinGroup: (targetId: string, pinned: boolean) => Promise<void>
  onRenameGroup: (targetId: string, title: string) => Promise<void>
  onMoveGroup: (targetId: string, workspaceId: string | null) => Promise<void>
  onArchiveGroup: (targetId: string, archived: boolean) => Promise<void>
  onDeleteGroup: (targetId: string) => Promise<void>
}

const StatusDot: React.FC<{ status: RemoteSessionGroupSummary['status'] }> = ({ status }) => {
  if (status === 'waiting-approval') {
    return (
      <span
        data-waiting-dot="true"
        className="w-2.5 h-2.5 rounded-full shrink-0"
        style={{ background: 'var(--desk-warning)' }}
      />
    )
  }
  if (status === 'running') {
    return <Loader2 size={12} className="animate-spin shrink-0" style={{ color: 'var(--desk-info)' }} />
  }
  if (status === 'unread') {
    return <span className="w-2 h-2 rounded-full shrink-0" style={{ background: 'var(--desk-accent)' }} />
  }
  return <span className="w-2 h-2 rounded-full shrink-0 opacity-25" style={{ background: 'var(--desk-text-secondary)' }} />
}

export const WorkspacesTab: React.FC<WorkspacesTabProps> = ({
  snapshot,
  permissions,
  connected,
  onOpenSession,
  onCreateSession,
  onPinGroup,
  onRenameGroup,
  onMoveGroup,
  onArchiveGroup,
  onDeleteGroup,
}) => {
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState<WorkspacesViewMode>('workspace')
  const [collapsedWs, setCollapsedWs] = useState<Set<string>>(() => new Set())
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [menuGroup, setMenuGroup] = useState<RemoteSessionGroupSummary | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirmDeleteTarget, setConfirmDeleteTarget] = useState<RemoteSessionGroupSummary | null>(null)

  const allowDelete = canDeleteSessions(permissions)
  const vm = useMemo(() => buildWorkspacesViewModel(snapshot, search), [snapshot, search])

  const toggleWs = (id: string) => {
    setCollapsedWs((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const renderGroupRow = (grp: RemoteSessionGroupSummary) => {
    const rep =
      grp.activeTabs.find((t) => t.status === 'waiting-approval') ??
      grp.activeTabs[0] ??
      grp.archivedTabs[0]
    if (!rep) return null
    const agentCount = grp.activeTabs.length
    return (
      <div
        key={grp.key}
        className="flex items-center gap-2.5 px-3 py-2.5 active:bg-[var(--desk-bg-active)]"
        style={{ borderBottom: '1px solid var(--desk-separator)' }}
      >
        <button
          type="button"
          onClick={() => onOpenSession(rep.id)}
          className="flex-1 min-w-0 flex items-start gap-2.5 text-left"
        >
          <div className="pt-1.5">
            <StatusDot status={grp.status} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              {grp.pinned && <Pin size={11} className="shrink-0" style={{ color: 'var(--desk-accent)' }} />}
              <span className="font-medium text-[length:var(--desk-fs-base)] truncate">{grp.title}</span>
              {agentCount > 1 && (
                <span className="m-chip m-chip-accent shrink-0">{agentCount} Agents</span>
              )}
            </div>
            {rep.lastPreview && (
              <div
                className="text-[length:var(--desk-fs-xs)] truncate mt-0.5"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {rep.lastPreview}
              </div>
            )}
          </div>
          <span className="text-[length:var(--desk-fs-xs)] shrink-0 pt-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
            {formatRelativeTimestamp(grp.updatedAt)}
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            setMenuGroup(grp)
            setRenameDraft(grp.title)
          }}
          className="p-1.5 rounded-lg shrink-0"
          style={{ color: 'var(--desk-text-secondary)' }}
          aria-label="更多操作"
        >
          <MoreVertical size={15} />
        </button>
      </div>
    )
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      {/* Search & view controls */}
      <div
        className="safe-top safe-x pb-2.5 flex flex-col gap-2 shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div className="flex items-center gap-2">
          <div className="m-card flex-1 flex items-center gap-2 px-2.5 h-9">
            <Search size={14} style={{ color: 'var(--desk-text-secondary)' }} />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索会话、页签、预览或工作区…"
              className="flex-1 bg-transparent outline-none text-[length:var(--desk-fs-base)]"
            />
          </div>
          <button
            type="button"
            disabled={!connected}
            onClick={() => void onCreateSession()}
            className="m-btn m-btn-primary h-9 px-3 shrink-0"
            aria-label="新建会话"
          >
            <Plus size={16} />
          </button>
        </div>

        <div className="m-segmented grid-cols-3">
          {([
            { id: 'workspace', label: '按工作区', icon: FolderOpen },
            { id: 'status', label: '按状态', icon: Layers },
            { id: 'time', label: '按时间', icon: Clock },
          ] as const).map((item) => {
            const Icon = item.icon
            const active = mode === item.id
            return (
              <button
                key={item.id}
                type="button"
                data-active={active}
                onClick={() => setMode(item.id)}
                className="m-segmented-item"
              >
                <Icon size={12} />
                <span>{item.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      {/* Main list */}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-2.5">
        <div className="flex flex-col gap-3 pb-2">
        {!snapshot && (
          <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
            {connected ? '正在加载工作区与会话…' : '尚未连接电脑主机，请先前往「主机」页配对或连接。'}
          </div>
        )}

        {snapshot && mode === 'workspace' && (
          <>
            {vm.pinned.length > 0 && (
              <div className="m-card overflow-hidden">
                <div className="px-3 py-2 text-[length:var(--desk-fs-xs)] font-semibold flex items-center gap-1.5" style={{ color: 'var(--desk-text-secondary)', borderBottom: '1px solid var(--desk-separator)' }}>
                  <Pin size={12} />
                  <span>置顶 ({vm.pinned.length})</span>
                </div>
                {vm.pinned.map(renderGroupRow)}
              </div>
            )}

            {vm.workspaceSections.map((sec) => {
              const collapsed = collapsedWs.has(sec.workspace.id)
              return (
                <div key={sec.workspace.id} className="m-card overflow-hidden">
                  <div
                    className="px-3 py-2.5 flex items-center gap-2"
                    style={{ borderBottom: collapsed ? 'none' : '1px solid var(--desk-separator)' }}
                  >
                    <button
                      type="button"
                      onClick={() => toggleWs(sec.workspace.id)}
                      className="flex items-center gap-2 flex-1 min-w-0 text-left"
                    >
                      {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ background: sec.workspace.color || 'var(--desk-accent)' }}
                      />
                      <span className="font-semibold text-[length:var(--desk-fs-base)] truncate">{sec.workspace.name}</span>
                      {sec.pathTail && (
                        <span className="text-[length:var(--desk-fs-xs)] font-mono truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                          {sec.pathTail}
                        </span>
                      )}
                    </button>
                    {sec.waitingApprovalCount > 0 && (
                      <span className="m-chip m-chip-warning shrink-0">{sec.waitingApprovalCount} 待处理</span>
                    )}
                    {sec.runningCount > 0 && (
                      <span className="m-chip m-chip-running shrink-0">{sec.runningCount} 运行</span>
                    )}
                    <button
                      type="button"
                      disabled={!connected}
                      onClick={() => void onCreateSession(sec.workspace.id)}
                      className="p-1 rounded-md shrink-0"
                      style={{ color: 'var(--desk-text-secondary)' }}
                      aria-label={`在 ${sec.workspace.name} 新建会话`}
                    >
                      <Plus size={15} />
                    </button>
                  </div>
                  {!collapsed &&
                    (sec.groups.length > 0 ? (
                      sec.groups.map(renderGroupRow)
                    ) : (
                      <div className="px-3 py-3 text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                        暂无活跃会话
                      </div>
                    ))}
                </div>
              )
            })}

            {vm.ungrouped.length > 0 && (
              <div className="m-card overflow-hidden">
                <div className="px-3 py-2 text-[length:var(--desk-fs-xs)] font-semibold" style={{ color: 'var(--desk-text-secondary)', borderBottom: '1px solid var(--desk-separator)' }}>
                  未分组 ({vm.ungrouped.length})
                </div>
                {vm.ungrouped.map(renderGroupRow)}
              </div>
            )}

            {vm.archived.length > 0 && (
              <div className="m-card overflow-hidden">
                <button
                  type="button"
                  onClick={() => setArchivedOpen((v) => !v)}
                  className="w-full px-3 py-2.5 flex items-center gap-2 text-[length:var(--desk-fs-sm)] font-medium"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  {archivedOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  <Archive size={13} />
                  <span>已归档 ({vm.archived.length})</span>
                </button>
                {archivedOpen && vm.archived.map(renderGroupRow)}
              </div>
            )}
          </>
        )}

        {snapshot && mode === 'status' && (
          vm.statusSections.length > 0 ? (
            vm.statusSections.map((sec) => (
              <div key={sec.status} className="m-card overflow-hidden">
                <div className="px-3 py-2 text-[length:var(--desk-fs-xs)] font-semibold" style={{ color: 'var(--desk-text-secondary)', borderBottom: '1px solid var(--desk-separator)' }}>
                  {sec.labelZh} ({sec.groups.length})
                </div>
                {sec.groups.map(renderGroupRow)}
              </div>
            ))
          ) : (
            <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
              暂无匹配会话
            </div>
          )
        )}

        {snapshot && mode === 'time' && (
          <div className="m-card overflow-hidden">
            {vm.timeSorted.length > 0 ? (
              vm.timeSorted.map(renderGroupRow)
            ) : (
              <div className="p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
                暂无匹配会话
              </div>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Group actions sheet */}
      {menuGroup && (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center safe-modal"
          style={{ background: 'var(--desk-scrim)' }}
          onClick={() => setMenuGroup(null)}
        >
          <div className="m-card w-full max-w-[440px] max-h-[85dvh] overflow-y-auto p-4 flex flex-col gap-2.5" onClick={(e) => e.stopPropagation()}>
            <div className="font-semibold text-[length:var(--desk-fs-md)] truncate">{menuGroup.title}</div>
            <div className="flex gap-2">
              <input
                type="text"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                className="m-field flex-1"
                placeholder="输入新名称"
              />
              <button
                type="button"
                className="m-btn m-btn-primary shrink-0"
                onClick={() => {
                  const target = menuGroup.groupId ?? menuGroup.key
                  setMenuGroup(null)
                  if (renameDraft.trim()) void onRenameGroup(target, renameDraft.trim())
                }}
              >
                重命名
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                className="m-btn"
                onClick={() => {
                  const target = menuGroup.groupId ?? menuGroup.key
                  const nextPin = !menuGroup.pinned
                  setMenuGroup(null)
                  void onPinGroup(target, nextPin)
                }}
              >
                <Pin size={13} />
                {menuGroup.pinned ? '取消置顶' : '置顶'}
              </button>
              <button
                type="button"
                className="m-btn"
                onClick={() => {
                  const target = menuGroup.groupId ?? menuGroup.key
                  const nextArch = !menuGroup.archived
                  setMenuGroup(null)
                  void onArchiveGroup(target, nextArch)
                }}
              >
                <Archive size={13} />
                {menuGroup.archived ? '恢复' : '归档'}
              </button>
            </div>

            {snapshot && snapshot.workspaces.length > 0 && (
              <label className="flex flex-col gap-1 text-[length:var(--desk-fs-xs)]">
                <span style={{ color: 'var(--desk-text-secondary)' }}>移动至工作区</span>
                <select
                  className="m-field"
                  value={menuGroup.workspaceId ?? ''}
                  onChange={(e) => {
                    const target = menuGroup.groupId ?? menuGroup.key
                    const val = e.target.value || null
                    setMenuGroup(null)
                    void onMoveGroup(target, val)
                  }}
                >
                  <option value="">未分组</option>
                  {snapshot.workspaces.map((w) => (
                    <option key={w.id} value={w.id}>
                      {w.name}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {allowDelete && (
              <button
                type="button"
                className="m-btn m-btn-danger mt-1"
                onClick={() => {
                  const tgt = menuGroup
                  setMenuGroup(null)
                  setConfirmDeleteTarget(tgt)
                }}
              >
                <Trash2 size={14} />
                <span>物理删除整组会话</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* High-risk delete confirmation */}
      {confirmDeleteTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center safe-modal"
          style={{ background: 'var(--desk-scrim)' }}
        >
          <div className="m-card w-full max-w-[360px] max-h-[85dvh] overflow-y-auto p-4 flex flex-col gap-3">
            <div className="font-semibold text-[length:var(--desk-fs-lg)]" style={{ color: 'var(--desk-danger)' }}>
              确认物理删除？
            </div>
            <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
              即将永久删除「{confirmDeleteTarget.title}」及其全部 Agent 页签与历史消息，此操作不可撤销。
            </div>
            <div className="flex gap-2">
              <button
                type="button"
                className="m-btn flex-1"
                onClick={() => setConfirmDeleteTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="m-btn m-btn-danger flex-1"
                onClick={() => {
                  const tgt = confirmDeleteTarget
                  setConfirmDeleteTarget(null)
                  void onDeleteGroup(tgt.groupId ?? tgt.key)
                }}
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
