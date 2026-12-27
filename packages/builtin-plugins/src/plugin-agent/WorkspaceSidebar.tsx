import React, { useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  Layers,
  Loader2,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Route,
  Trash2,
  X,
} from 'lucide-react'
import {
  DEFAULT_SEARCH_ROUTER_ID,
  type AgentSessionMeta,
  type AgentStatusSummary,
  type AgentWorkspace,
} from '@superagent/shared'

export type SidebarGroupMode = 'workspace' | 'status' | 'timeline'

const WORKSPACE_COLORS = ['#0a84ff', '#30d158', '#ff9f0a', '#bf5af2', '#ff453a', '#64d2ff']
const MAX_VISIBLE_PER_GROUP = 5

export interface WorkspaceSidebarProps {
  workspaces: AgentWorkspace[]
  sessions: AgentSessionMeta[]
  activeSessionId: string | null
  primarySearchRouterSessionId?: string
  agentStatus: AgentStatusSummary
  pendingApprovalSessionIds: ReadonlySet<string>
  width: number
  onResizeWidth: (w: number) => void
  onSelectSession: (sessionId: string) => void
  onCreateSession: (workspaceId?: string) => void
  onPinSession: (sessionId: string, pinned: boolean) => void
  onRenameSession: (sessionId: string, title: string) => void
  onMoveSession: (sessionId: string, workspaceId: string | null) => void
  onArchiveSession?: (sessionId: string) => void
  onRestoreSession?: (session: AgentSessionMeta) => void
  onResetRouterSession?: () => void
  onDeleteSession: (sessionId: string) => void
  onCreateWorkspace: (input: { name: string; rootPath?: string; color?: string }) => Promise<void>
  onUpdateWorkspace: (
    id: string,
    patch: Partial<Pick<AgentWorkspace, 'name' | 'rootPath' | 'color' | 'collapsed'>>
  ) => void
  onDeleteWorkspace: (id: string) => void
  onPickDirectory: () => Promise<string | null>
  onOpenPath?: (dirPath: string) => void
}

function formatRelativeAge(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  return `${Math.floor(diffHr / 24)}d`
}

/**
 * 参考 Paseo 设计的按工作区分组会话侧栏，支持置顶分区、
 * 可折叠工作区分组、悬停内联“+”按钮、数量截断、实时状态指示点，
 * 以及可拖拽调整宽度（220-380px）。
 */
export const WorkspaceSidebar: React.FC<WorkspaceSidebarProps> = ({
  workspaces,
  sessions,
  activeSessionId,
  primarySearchRouterSessionId,
  agentStatus,
  pendingApprovalSessionIds,
  width,
  onResizeWidth,
  onSelectSession,
  onCreateSession,
  onPinSession,
  onRenameSession,
  onMoveSession,
  onArchiveSession,
  onRestoreSession,
  onResetRouterSession,
  onDeleteSession,
  onCreateWorkspace,
  onUpdateWorkspace,
  onDeleteWorkspace,
  onPickDirectory,
  onOpenPath,
}) => {
  const [search, setSearch] = useState('')
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>('workspace')
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false)
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState(false)
  const [archivedCollapsed, setArchivedCollapsed] = useState(true)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [wsMenuId, setWsMenuId] = useState<string | null>(null)
  const [moveMenuSessionId, setMoveMenuSessionId] = useState<string | null>(null)
  const [showAddWs, setShowAddWs] = useState(false)
  const [newWsName, setNewWsName] = useState('')
  const [newWsPath, setNewWsPath] = useState('')
  const [newWsColor, setNewWsColor] = useState(WORKSPACE_COLORS[0])
  const [editingWsId, setEditingWsId] = useState<string | null>(null)
  const [editingWsName, setEditingWsName] = useState('')
  const resizeRef = useRef<{ startX: number; startW: number } | null>(null)

  const wsById = useMemo(() => {
    const map = new Map<string, AgentWorkspace>()
    for (const w of workspaces) map.set(w.id, w)
    return map
  }, [workspaces])

  const runningSessionIds = useMemo(
    () => new Set(agentStatus.activeRuns.map((r) => r.sessionId)),
    [agentStatus.activeRuns]
  )

  // P1-2：后台触发产生的路由会话隔离出普通/未分组列表，仅提取未归档的主搜索路由会话单独展示
  const primaryRouterSession = useMemo(() => {
    const routers = sessions.filter((s) => s.sessionKind === 'router' && !s.archived)
    if (primarySearchRouterSessionId) {
      const exact = routers.find((s) => s.id === primarySearchRouterSessionId)
      if (exact) return exact
    }
    return routers.find((s) => s.routerId === DEFAULT_SEARCH_ROUTER_ID) ?? null
  }, [sessions, primarySearchRouterSessionId])

  const filteredSessions = useMemo(() => {
    const workerSessions = sessions.filter((s) => s.sessionKind !== 'router' && !s.archived)
    const q = search.trim().toLowerCase()
    if (!q) return workerSessions
    return workerSessions.filter((s) => {
      const wsName = s.workspaceId ? wsById.get(s.workspaceId)?.name ?? '' : ''
      return (
        s.title.toLowerCase().includes(q) ||
        (s.lastPreview ?? '').toLowerCase().includes(q) ||
        wsName.toLowerCase().includes(q)
      )
    })
  }, [sessions, search, wsById])

  const archivedSessions = useMemo(() => {
    const allArchived = sessions
      .filter((s) => Boolean(s.archived))
      .sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt))
    const q = search.trim().toLowerCase()
    if (!q) return allArchived
    return allArchived.filter((s) => {
      const wsName = s.workspaceId ? wsById.get(s.workspaceId)?.name ?? '' : ''
      const routerText = s.sessionKind === 'router' ? '路由' : ''
      return (
        s.title.toLowerCase().includes(q) ||
        (s.lastPreview ?? '').toLowerCase().includes(q) ||
        wsName.toLowerCase().includes(q) ||
        routerText.includes(q)
      )
    })
  }, [sessions, search, wsById])

  const archivedExpanded =
    !archivedCollapsed ||
    Boolean(search.trim()) ||
    archivedSessions.some((s) => s.id === activeSessionId)

  const pinnedSessions = useMemo(
    () => filteredSessions.filter((s) => s.pinned),
    [filteredSessions]
  )

  const regularSessions = useMemo(
    () => filteredSessions.filter((s) => !s.pinned),
    [filteredSessions]
  )

  const groupedByWorkspace = useMemo(() => {
    const buckets = new Map<string, AgentSessionMeta[]>()
    for (const ws of workspaces) buckets.set(ws.id, [])
    const ungrouped: AgentSessionMeta[] = []
    for (const s of regularSessions) {
      if (s.workspaceId && buckets.has(s.workspaceId)) {
        buckets.get(s.workspaceId)!.push(s)
      } else {
        ungrouped.push(s)
      }
    }
    return { buckets, ungrouped }
  }, [workspaces, regularSessions])

  const groupedByStatus = useMemo(() => {
    const running: AgentSessionMeta[] = []
    const waiting: AgentSessionMeta[] = []
    const idle: AgentSessionMeta[] = []
    for (const s of regularSessions) {
      if (pendingApprovalSessionIds.has(s.id)) waiting.push(s)
      else if (runningSessionIds.has(s.id)) running.push(s)
      else idle.push(s)
    }
    return [
      { key: 'waiting', label: '待审批', items: waiting, dotColor: 'var(--desk-warning)' },
      { key: 'running', label: '运行中', items: running, dotColor: 'var(--desk-accent)' },
      { key: 'idle', label: '空闲', items: idle, dotColor: 'var(--desk-text-secondary)' },
    ].filter((g) => g.items.length > 0)
  }, [regularSessions, runningSessionIds, pendingApprovalSessionIds])

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault()
    resizeRef.current = { startX: e.clientX, startW: width }
    const onMove = (ev: PointerEvent) => {
      const r = resizeRef.current
      if (!r) return
      const next = Math.max(220, Math.min(380, Math.round(r.startW + (ev.clientX - r.startX))))
      onResizeWidth(next)
    }
    const onUp = () => {
      resizeRef.current = null
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

  const handleSubmitAddWorkspace = async () => {
    const clean = newWsName.trim()
    if (!clean) return
    await onCreateWorkspace({
      name: clean,
      ...(newWsPath.trim() ? { rootPath: newWsPath.trim() } : {}),
      color: newWsColor,
    })
    setNewWsName('')
    setNewWsPath('')
    setShowAddWs(false)
  }

  const renderSessionRow = (ses: AgentSessionMeta, showWsBadge = false) => {
    const selected = ses.id === activeSessionId
    const isRunning = runningSessionIds.has(ses.id)
    const isWaiting = pendingApprovalSessionIds.has(ses.id)
    const isEditing = editingSessionId === ses.id
    const ws = ses.workspaceId ? wsById.get(ses.workspaceId) : undefined

    return (
      <div
        key={ses.id}
        onClick={() => {
          if (!isEditing) {
            setMoveMenuSessionId(null)
            onSelectSession(ses.id)
          }
        }}
        className="group relative rounded-lg px-2 py-1.5 cursor-pointer flex flex-col gap-0.5 transition-colors"
        style={{
          fontSize: 'var(--desk-fs-sm)',
          background: selected ? 'var(--desk-accent-soft)' : 'transparent',
          border: selected ? '1px solid var(--desk-border-active)' : '1px solid transparent',
        }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="w-3.5 h-3.5 shrink-0 flex items-center justify-center">
            {isRunning ? (
              <Loader2 size={11} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
            ) : isWaiting ? (
              <span
                className="w-2 h-2 rounded-full"
                style={{ background: 'var(--desk-warning)' }}
                title="待审批"
              />
            ) : ses.unread && !selected ? (
              <span
                className="w-2 h-2 rounded-full"
                style={{ background: 'var(--desk-accent)' }}
                title="有新回复"
              />
            ) : (
              <span
                className="w-1.5 h-1.5 rounded-full opacity-40"
                style={{ background: 'var(--desk-text-secondary)' }}
              />
            )}
          </span>
          {ses.pinned && (
            <Pin size={10} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
          )}
          {isEditing ? (
            <input
              value={editingTitle}
              autoFocus
              onChange={(e) => setEditingTitle(e.target.value)}
              onBlur={() => {
                setEditingSessionId(null)
                if (editingTitle.trim()) onRenameSession(ses.id, editingTitle)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setEditingSessionId(null)
                  if (editingTitle.trim()) onRenameSession(ses.id, editingTitle)
                } else if (e.key === 'Escape') {
                  e.stopPropagation()
                  setEditingSessionId(null)
                }
              }}
              onClick={(e) => e.stopPropagation()}
              className="desk-field h-5 text-[11px] flex-1 min-w-0 px-1"
            />
          ) : (
            <span className="font-medium truncate flex-1">{ses.title}</span>
          )}
          <span
            className="text-[10px] tabular-nums shrink-0 group-hover:hidden"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {formatRelativeAge(ses.updatedAt)}
          </span>
          <div
            className="hidden group-hover:flex items-center gap-0.5 shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              title={ses.pinned ? '取消置顶' : '置顶'}
              onClick={() => onPinSession(ses.id, !ses.pinned)}
              className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
            >
              <Pin size={10} />
            </button>
            <button
              title="重命名"
              onClick={() => {
                setEditingSessionId(ses.id)
                setEditingTitle(ses.title)
              }}
              className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
            >
              <Pencil size={10} />
            </button>
            {workspaces.length > 0 && ses.sessionKind !== 'router' && (
              <button
                title="移动到工作区"
                onClick={() => setMoveMenuSessionId((cur) => (cur === ses.id ? null : ses.id))}
                className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
              >
                <Layers size={10} />
              </button>
            )}
            {onArchiveSession && ses.sessionKind !== 'router' && (
              <button
                title="归档会话"
                aria-label="归档会话"
                onClick={() => onArchiveSession(ses.id)}
                className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
              >
                <Archive size={10} />
              </button>
            )}
            <button
              title="删除会话"
              onClick={() => onDeleteSession(ses.id)}
              className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
              style={{ color: 'var(--desk-danger)' }}
            >
              <Trash2 size={10} />
            </button>
          </div>
        </div>
        <div
          className="pl-5 flex items-center gap-1.5 text-[10.5px] min-w-0"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          {showWsBadge && ws && (
            <span className="desk-chip h-4 px-1.5 text-[9.5px] shrink-0 flex items-center gap-1">
              <span
                className="w-1.5 h-1.5 rounded-full"
                style={{ background: ws.color || 'var(--desk-accent)' }}
              />
              {ws.name}
            </span>
          )}
          <span className="truncate">{ses.lastPreview || `${ses.messageCount} 条消息`}</span>
        </div>

        {moveMenuSessionId === ses.id && ses.sessionKind !== 'router' && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute right-1 top-full mt-1 w-44 rounded-lg p-1 flex flex-col gap-0.5 desk-surface-solid"
            style={{ zIndex: 80, boxShadow: '0 10px 28px rgba(0,0,0,0.35)' }}
          >
            <div className="px-2 py-0.5 text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
              移动到工作区
            </div>
            <button
              onClick={() => {
                setMoveMenuSessionId(null)
                onMoveSession(ses.id, null)
              }}
              className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
              style={{
                background: !ses.workspaceId ? 'var(--desk-accent-soft)' : 'transparent',
              }}
            >
              未分组
            </button>
            {workspaces.map((w) => (
              <button
                key={w.id}
                onClick={() => {
                  setMoveMenuSessionId(null)
                  onMoveSession(ses.id, w.id)
                }}
                className="px-2 py-1 rounded text-left text-[11px] flex items-center gap-1.5 hover:opacity-90 cursor-pointer"
                style={{
                  background: ses.workspaceId === w.id ? 'var(--desk-accent-soft)' : 'transparent',
                }}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ background: w.color || 'var(--desk-accent)' }}
                />
                <span className="truncate">{w.name}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    )
  }

  const renderTruncatedGroup = (groupKey: string, list: AgentSessionMeta[], showWsBadge = false) => {
    const expanded = Boolean(expandedGroups[groupKey]) || Boolean(search.trim())
    const visible = expanded ? list : list.slice(0, MAX_VISIBLE_PER_GROUP)
    const hiddenCount = Math.max(0, list.length - visible.length)
    return (
      <div className="flex flex-col gap-0.5 pl-1.5">
        {visible.map((s) => renderSessionRow(s, showWsBadge))}
        {hiddenCount > 0 && (
          <button
            onClick={() => setExpandedGroups((prev) => ({ ...prev, [groupKey]: true }))}
            className="pl-5 py-1 text-left text-[10.5px] cursor-pointer hover:opacity-100 opacity-75"
            style={{ color: 'var(--desk-accent)' }}
          >
            展开更多 ({hiddenCount})
          </button>
        )}
        {expanded && list.length > MAX_VISIBLE_PER_GROUP && !search.trim() && (
          <button
            onClick={() => setExpandedGroups((prev) => ({ ...prev, [groupKey]: false }))}
            className="pl-5 py-1 text-left text-[10.5px] cursor-pointer hover:opacity-100 opacity-75"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            收起
          </button>
        )}
      </div>
    )
  }

  return (
    <aside
      className="relative shrink-0 flex flex-col min-h-0 select-none"
      style={{
        width: `${width}px`,
        borderRight: '1px solid var(--desk-separator)',
      }}
    >
      {/* 顶部操作区 */}
      <div className="p-2 flex flex-col gap-1.5 shrink-0">
        <button
          onClick={() => onCreateSession(undefined)}
          className="desk-btn desk-btn-sm desk-btn-primary w-full justify-center desk-pressable"
        >
          <Plus size={13} /> 新建会话
        </button>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="搜索工作区或会话..."
          className="desk-field h-7 text-[11.5px]"
        />
        <div className="desk-segmented w-full h-6 p-0.5" role="group" aria-label="会话分组方式">
          {(
            [
              { id: 'workspace', label: '工作区' },
              { id: 'status', label: '状态' },
              { id: 'timeline', label: '时间' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              data-active={groupMode === opt.id}
              onClick={() => setGroupMode(opt.id)}
              className="desk-segmented-item flex-1 h-5 text-[10.5px] px-1"
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 可滚动的投影列表 */}
      <div className="flex-1 overflow-y-auto px-1.5 pb-2 flex flex-col gap-2">
        {/* 搜索主路由独立入口（隔离于普通工作区与未分组会话） */}
        {primaryRouterSession && (
          <div className="flex flex-col gap-0.5">
            <div
              className="group flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-semibold"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <Route size={11} style={{ color: 'var(--desk-accent)' }} />
              <span className="flex-1 truncate">搜索路由</span>
              {onResetRouterSession && (
                <button
                  type="button"
                  title="新建路由会话（归档当前会话）"
                  aria-label="新建路由会话"
                  onClick={() => onResetRouterSession()}
                  className="p-0.5 rounded hover:opacity-100 opacity-70 cursor-pointer"
                >
                  <Plus size={11} />
                </button>
              )}
            </div>
            {renderSessionRow(primaryRouterSession, false)}
          </div>
        )}

        {/* 置顶分区 */}
        {pinnedSessions.length > 0 && (
          <div className="flex flex-col gap-0.5">
            <button
              onClick={() => setPinnedCollapsed((v) => !v)}
              className="flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-semibold cursor-pointer"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {pinnedCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
              <span>已置顶</span>
              <span className="opacity-70 tabular-nums">({pinnedSessions.length})</span>
            </button>
            {!pinnedCollapsed && (
              <div className="flex flex-col gap-0.5">
                {pinnedSessions.map((s) => renderSessionRow(s, true))}
              </div>
            )}
          </div>
        )}

        {groupMode === 'workspace' && (
          <>
            {workspaces.map((ws) => {
              const items = groupedByWorkspace.buckets.get(ws.id) ?? []
              const collapsed = Boolean(ws.collapsed)
              const isEditingWs = editingWsId === ws.id
              return (
                <div key={ws.id} className="relative flex flex-col gap-0.5">
                  <div
                    className="group flex items-center gap-1 px-1.5 py-1 rounded-md cursor-pointer font-semibold hover:opacity-100"
                    style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-primary)' }}
                    onClick={() => {
                      if (!isEditingWs) onUpdateWorkspace(ws.id, { collapsed: !collapsed })
                    }}
                    title={ws.rootPath || ws.name}
                  >
                    {collapsed ? (
                      <ChevronRight size={11} className="shrink-0 opacity-70" />
                    ) : (
                      <ChevronDown size={11} className="shrink-0 opacity-70" />
                    )}
                    {collapsed ? (
                      <Folder size={12} className="shrink-0" style={{ color: ws.color || 'var(--desk-accent)' }} />
                    ) : (
                      <FolderOpen size={12} className="shrink-0" style={{ color: ws.color || 'var(--desk-accent)' }} />
                    )}
                    {isEditingWs ? (
                      <input
                        value={editingWsName}
                        autoFocus
                        onChange={(e) => setEditingWsName(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onBlur={() => {
                          setEditingWsId(null)
                          if (editingWsName.trim()) onUpdateWorkspace(ws.id, { name: editingWsName.trim() })
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            setEditingWsId(null)
                            if (editingWsName.trim()) onUpdateWorkspace(ws.id, { name: editingWsName.trim() })
                          } else if (e.key === 'Escape') {
                            e.stopPropagation()
                            setEditingWsId(null)
                          }
                        }}
                        className="desk-field h-5 text-[11px] flex-1 min-w-0 px-1"
                      />
                    ) : (
                      <span className="truncate flex-1">{ws.name}</span>
                    )}
                    <span
                      className="text-[10px] font-normal tabular-nums opacity-60 group-hover:hidden"
                    >
                      {items.length}
                    </span>
                    <div
                      className="hidden group-hover:flex items-center gap-0.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <button
                        title={`在「${ws.name}」新建会话`}
                        onClick={() => onCreateSession(ws.id)}
                        className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
                      >
                        <Plus size={11} />
                      </button>
                      <button
                        title="工作区操作"
                        onClick={() => setWsMenuId((cur) => (cur === ws.id ? null : ws.id))}
                        className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
                      >
                        <MoreHorizontal size={11} />
                      </button>
                    </div>
                  </div>

                  {wsMenuId === ws.id && (
                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute right-1 top-6 w-40 rounded-lg p-1 flex flex-col gap-0.5 desk-surface-solid"
                      style={{ zIndex: 80, boxShadow: '0 10px 28px rgba(0,0,0,0.35)' }}
                    >
                      <button
                        onClick={() => {
                          setWsMenuId(null)
                          setEditingWsId(ws.id)
                          setEditingWsName(ws.name)
                        }}
                        className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                      >
                        重命名工作区
                      </button>
                      <button
                        onClick={() => {
                          setWsMenuId(null)
                          void onPickDirectory().then((dir) => {
                            if (dir) onUpdateWorkspace(ws.id, { rootPath: dir })
                          })
                        }}
                        className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                      >
                        绑定/修改目录
                      </button>
                      {ws.rootPath && onOpenPath && (
                        <button
                          onClick={() => {
                            setWsMenuId(null)
                            onOpenPath(ws.rootPath!)
                          }}
                          className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                        >
                          在资源管理器打开
                        </button>
                      )}
                      <button
                        onClick={() => {
                          setWsMenuId(null)
                          onDeleteWorkspace(ws.id)
                        }}
                        className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                        style={{ color: 'var(--desk-danger)' }}
                      >
                        删除工作区（保留会话）
                      </button>
                    </div>
                  )}

                  {!collapsed &&
                    (items.length === 0 ? (
                      <div
                        className="pl-6 py-1 text-[10.5px]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        暂无会话
                      </div>
                    ) : (
                      renderTruncatedGroup(`ws:${ws.id}`, items)
                    ))}
                </div>
              )
            })}

            {/* 未分组分区 */}
            <div className="flex flex-col gap-0.5">
              <div
                className="group flex items-center gap-1 px-1.5 py-1 rounded-md cursor-pointer text-[11.5px] font-semibold"
                style={{ color: 'var(--desk-text-secondary)' }}
                onClick={() => setUngroupedCollapsed((v) => !v)}
              >
                {ungroupedCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                <Folder size={12} className="shrink-0 opacity-70" />
                <span className="truncate flex-1">未分组</span>
                <span className="text-[10px] font-normal tabular-nums opacity-60 group-hover:hidden">
                  {groupedByWorkspace.ungrouped.length}
                </span>
                <button
                  title="新建未分组会话"
                  onClick={(e) => {
                    e.stopPropagation()
                    onCreateSession(undefined)
                  }}
                  className="hidden group-hover:inline-flex p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
                >
                  <Plus size={11} />
                </button>
              </div>
              {!ungroupedCollapsed && renderTruncatedGroup('ungrouped', groupedByWorkspace.ungrouped)}
            </div>
          </>
        )}

        {groupMode === 'status' &&
          groupedByStatus.map((g) => (
            <div key={g.key} className="flex flex-col gap-0.5">
              <div
                className="flex items-center gap-1.5 px-1.5 py-0.5 text-[10.5px] font-semibold"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                <span className="w-2 h-2 rounded-full" style={{ background: g.dotColor }} />
                <span>{g.label}</span>
                <span className="opacity-70 tabular-nums">({g.items.length})</span>
              </div>
              <div className="flex flex-col gap-0.5">
                {g.items.map((s) => renderSessionRow(s, true))}
              </div>
            </div>
          ))}

        {groupMode === 'timeline' && (
          <div className="flex flex-col gap-0.5">
            {regularSessions.map((s) => renderSessionRow(s, true))}
          </div>
        )}

        {archivedSessions.length > 0 && (
          <div className="flex flex-col gap-0.5 pt-1" style={{ borderTop: '1px solid var(--desk-separator)' }}>
            <button
              type="button"
              onClick={() => setArchivedCollapsed((v) => !v)}
              className="flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-semibold cursor-pointer"
              style={{ color: 'var(--desk-text-secondary)' }}
              aria-expanded={archivedExpanded}
            >
              {archivedExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <Archive size={11} className="opacity-75" />
              <span>已归档</span>
              <span className="opacity-70 tabular-nums">({archivedSessions.length})</span>
            </button>
            {archivedExpanded && (
              <div className="flex flex-col gap-0.5 pl-1.5">
                {archivedSessions.map((ses) => {
                  const selected = ses.id === activeSessionId
                  const ws = ses.workspaceId ? wsById.get(ses.workspaceId) : undefined
                  return (
                    <div
                      key={ses.id}
                      onClick={() => onSelectSession(ses.id)}
                      className="group relative rounded-lg px-2 py-1.5 cursor-pointer flex flex-col gap-0.5 transition-colors opacity-85 hover:opacity-100"
                      style={{
                        fontSize: 'var(--desk-fs-sm)',
                        background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                        border: selected
                          ? '1px solid var(--desk-border-active)'
                          : '1px solid transparent',
                      }}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Archive
                          size={10}
                          className="shrink-0 opacity-65"
                          style={{ color: 'var(--desk-text-secondary)' }}
                        />
                        <span className="font-medium truncate flex-1">{ses.title}</span>
                        <span
                          className="text-[10px] tabular-nums shrink-0 group-hover:hidden"
                          style={{ color: 'var(--desk-text-secondary)' }}
                        >
                          {formatRelativeAge(ses.archivedAt ?? ses.updatedAt)}
                        </span>
                        <div
                          className="hidden group-hover:flex items-center gap-0.5 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {onRestoreSession && (
                            <button
                              type="button"
                              title={
                                ses.sessionKind === 'router'
                                  ? '恢复为当前活跃路由会话'
                                  : '恢复会话'
                              }
                              aria-label="恢复会话"
                              onClick={() => onRestoreSession(ses)}
                              className="p-0.5 rounded hover:opacity-100 opacity-80 cursor-pointer"
                              style={{ color: 'var(--desk-accent)' }}
                            >
                              <ArchiveRestore size={10} />
                            </button>
                          )}
                          <button
                            type="button"
                            title="删除会话"
                            aria-label="删除会话"
                            onClick={() => onDeleteSession(ses.id)}
                            className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
                            style={{ color: 'var(--desk-danger)' }}
                          >
                            <Trash2 size={10} />
                          </button>
                        </div>
                      </div>
                      <div
                        className="pl-4 flex items-center gap-1.5 text-[10.5px] min-w-0"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {ses.sessionKind === 'router' && (
                          <span className="desk-chip h-4 px-1.5 text-[9.5px] shrink-0">路由</span>
                        )}
                        {ws && ses.sessionKind !== 'router' && (
                          <span className="desk-chip h-4 px-1.5 text-[9.5px] shrink-0 flex items-center gap-1">
                            <span
                              className="w-1.5 h-1.5 rounded-full"
                              style={{ background: ws.color || 'var(--desk-accent)' }}
                            />
                            {ws.name}
                          </span>
                        )}
                        <span className="truncate">
                          {ses.lastPreview || `${ses.messageCount} 条消息`}
                        </span>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {filteredSessions.length === 0 && !primaryRouterSession && archivedSessions.length === 0 && (
          <div
            className="text-[11px] text-center py-6 px-2"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {search.trim() ? '无匹配会话' : '点击上方「新建会话」开始对话'}
          </div>
        )}
      </div>

      {/* 底部：添加工作区 */}
      <div
        className="p-2 shrink-0 flex flex-col gap-1.5"
        style={{ borderTop: '1px solid var(--desk-separator)' }}
      >
        {showAddWs ? (
          <div className="desk-card p-2 flex flex-col gap-1.5 text-[11px]">
            <div className="flex items-center justify-between">
              <span className="font-semibold">添加工作区</span>
              <button
                onClick={() => setShowAddWs(false)}
                className="cursor-pointer opacity-70 hover:opacity-100"
                aria-label="取消"
              >
                <X size={12} />
              </button>
            </div>
            <input
              value={newWsName}
              autoFocus
              onChange={(e) => setNewWsName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSubmitAddWorkspace()
              }}
              placeholder="工作区名称（如 superagent）"
              className="desk-field h-7 text-[11px]"
            />
            <div className="flex gap-1">
              <input
                value={newWsPath}
                onChange={(e) => setNewWsPath(e.target.value)}
                placeholder="可选绑定目录..."
                className="desk-field h-7 text-[10.5px] font-mono flex-1 min-w-0"
              />
              <button
                type="button"
                onClick={() => {
                  void onPickDirectory().then((dir) => {
                    if (dir) {
                      setNewWsPath(dir)
                      if (!newWsName.trim()) {
                        const base = dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
                        if (base) setNewWsName(base)
                      }
                    }
                  })
                }}
                className="desk-btn desk-btn-sm shrink-0"
              >
                浏览
              </button>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1">
                {WORKSPACE_COLORS.map((c) => (
                  <button
                    key={c}
                    type="button"
                    onClick={() => setNewWsColor(c)}
                    className="w-3.5 h-3.5 rounded-full cursor-pointer"
                    style={{
                      background: c,
                      outline: newWsColor === c ? '2px solid var(--desk-text-primary)' : 'none',
                      outlineOffset: 1,
                    }}
                    aria-label={`选择颜色 ${c}`}
                  />
                ))}
              </div>
              <button
                type="button"
                disabled={!newWsName.trim()}
                onClick={() => void handleSubmitAddWorkspace()}
                className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
              >
                创建
              </button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => setShowAddWs(true)}
            className="desk-btn desk-btn-sm desk-btn-ghost w-full justify-start desk-pressable text-[11.5px]"
          >
            <FolderPlus size={13} style={{ color: 'var(--desk-accent)' }} />
            <span>添加工作区</span>
          </button>
        )}
      </div>

      {/* 右边缘拖拽调宽手柄 */}
      <div
        onPointerDown={startResize}
        title="拖拽调整侧栏宽度"
        className="absolute top-0 right-0 bottom-0 w-1.5 cursor-col-resize hover:opacity-100 opacity-0 transition-opacity"
        style={{ background: 'var(--desk-accent)' }}
      />
    </aside>
  )
}
