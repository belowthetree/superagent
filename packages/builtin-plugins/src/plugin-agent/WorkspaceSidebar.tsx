import React, { useEffect, useMemo, useRef, useState } from 'react'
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
  fuzzyMatches,
  isDefaultWorkspace,
  type AgentSessionMeta,
  type AgentStatusSummary,
  type AgentWorkspace,
  type RouterAgentConfig,
  type RouterStatusSummary,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import {
  buildRouterTree,
  formatRouterBriefLine,
  getSubrouterAlertTone,
  type RouterBriefSummaryLike,
} from './router-tree'
import {
  buildSidebarSessionItems,
  resolveSidebarGroupTargetSessionId,
  type SidebarSessionItem,
} from './session-groups'

const EXPANDED_ROUTERS_STORAGE_KEY = 'superagent:sidebar:expanded-routers:v1'

function loadExpandedRouterIds(): Set<string> {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return new Set()
    const raw = window.localStorage.getItem(EXPANDED_ROUTERS_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((v): v is string => typeof v === 'string' && v.length > 0))
  } catch {
    return new Set()
  }
}

function saveExpandedRouterIds(ids: ReadonlySet<string>): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return
    window.localStorage.setItem(EXPANDED_ROUTERS_STORAGE_KEY, JSON.stringify([...ids]))
  } catch {
    // ignore storage quota / SSR errors
  }
}

export type SidebarGroupMode = 'workspace' | 'status' | 'timeline'

/**
 * 工作区标识色：只从语义 token + 中性灰中取色，不引入 macOS 系统色。
 * `value` 会持久化进 `workspace.color`（旧工作区可能仍是 hex，渲染无碍），
 * `zh` / `en` 供颜色选择器的无障碍名称使用——不能把 `var(--desk-*)` 直接朗读给用户。
 */
const WORKSPACE_COLORS: Array<{ value: string; zh: string; en: string }> = [
  { value: 'var(--desk-info)', zh: '蓝', en: 'Blue' },
  { value: 'var(--desk-success)', zh: '绿', en: 'Green' },
  { value: 'var(--desk-warning)', zh: '橙', en: 'Orange' },
  { value: 'var(--desk-danger)', zh: '红', en: 'Red' },
  { value: 'var(--desk-text-secondary)', zh: '深灰', en: 'Dark gray' },
  { value: 'var(--desk-text-tertiary)', zh: '浅灰', en: 'Light gray' },
]
const MAX_VISIBLE_PER_GROUP = 5

export interface WorkspaceSidebarProps {
  workspaces: AgentWorkspace[]
  sessions: AgentSessionMeta[]
  activeSessionId: string | null
  primarySearchRouterSessionId?: string
  activeTabByGroup?: ReadonlyMap<string, string>
  routers?: RouterAgentConfig[]
  routerStatus?: RouterStatusSummary | null
  activeRouterId?: string | null
  agentStatus: AgentStatusSummary
  pendingApprovalSessionIds: ReadonlySet<string>
  pendingQuestionSessionIds?: ReadonlySet<string>
  width: number
  onResizeWidth: (w: number) => void
  onSelectSession: (sessionId: string) => void
  onSelectRouter?: (routerId: string) => void
  onRestoreSubrouter?: (routerId: string) => void
  onCreateSession: (workspaceId?: string) => void
  onPinSession: (sessionId: string, pinned: boolean) => void
  onRenameSession: (sessionId: string, title: string) => void
  onMoveSession: (sessionId: string, workspaceId: string | null) => void
  onArchiveSession?: (sessionId: string) => void
  onRestoreSession?: (session: AgentSessionMeta) => void
  onResetRouterSession?: (routerId?: string) => void
  onDeleteSession: (sessionId: string) => void
  onCreateWorkspace: (input: {
    name: string
    rootPath?: string
    color?: string
  }) => Promise<AgentWorkspace | void>
  onUpdateWorkspace: (
    id: string,
    patch: Partial<Pick<AgentWorkspace, 'name' | 'rootPath' | 'color' | 'collapsed'>>
  ) => void
  onDeleteWorkspace: (id: string) => void
  onPickDirectory: () => Promise<string | null>
  onOpenPath?: (dirPath: string) => void
  onNotify?: (message: string) => void
}

export function deriveWorkspaceNameFromPath(dirPath: string): string {
  const trimmed = dirPath.trim()
  if (!trimmed) return ''
  if (/^[a-zA-Z]:[\\/]*$/.test(trimmed)) {
    return `${trimmed[0].toUpperCase()}:\\`
  }
  const withoutTrailing = trimmed.replace(/[\\/]+$/, '')
  if (!withoutTrailing) return trimmed
  const parts = withoutTrailing.split(/[\\/]/)
  return parts[parts.length - 1] || withoutTrailing
}

export function normalizeWorkspaceDir(dirPath: string): string {
  const trimmed = dirPath.trim()
  if (!trimmed) return ''
  const isWin = /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.includes('\\')
  const slashed = trimmed.replace(/\\/g, '/')
  if (/^[a-zA-Z]:\/*$/.test(slashed)) {
    return `${slashed[0].toLowerCase()}:/`
  }
  const noTrailing = slashed.replace(/\/+$/, '') || '/'
  return isWin ? noTrailing.toLowerCase() : noTrailing
}

export function resolveDefaultNewSessionWorkspaceId(
  sessions: ReadonlyArray<Pick<AgentSessionMeta, 'id' | 'workspaceId'>>,
  workspaces: ReadonlyArray<Pick<AgentWorkspace, 'id' | 'isDefault'>>,
  activeSessionId: string | null,
  preferredWorkspaceId?: string | null
): string | undefined {
  if (preferredWorkspaceId && workspaces.some((w) => w.id === preferredWorkspaceId)) {
    return preferredWorkspaceId
  }
  if (activeSessionId) {
    const active = sessions.find((s) => s.id === activeSessionId)
    if (active?.workspaceId && workspaces.some((w) => w.id === active.workspaceId)) {
      return active.workspaceId
    }
  }
  return workspaces.find((w) => isDefaultWorkspace(w))?.id
}

function formatRelativeAge(ts: number, justNowLabel: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return justNowLabel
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
  activeTabByGroup,
  routers,
  routerStatus,
  activeRouterId,
  agentStatus,
  pendingApprovalSessionIds,
  pendingQuestionSessionIds,
  width,
  onResizeWidth,
  onSelectSession,
  onSelectRouter,
  onRestoreSubrouter,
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
  onNotify,
}) => {
  const { l, t } = useI18n()
  const lang: 'zh' | 'en' = l('zh', 'en') === 'en' ? 'en' : 'zh'
  const [search, setSearch] = useState('')
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>('workspace')
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false)
  const [ungroupedCollapsed, setUngroupedCollapsed] = useState(false)
  const [archivedCollapsed, setArchivedCollapsed] = useState(true)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [expandedRouterIds, setExpandedRouterIds] = useState<Set<string>>(() =>
    loadExpandedRouterIds()
  )
  const [expandedArchivedParentIds, setExpandedArchivedParentIds] = useState<Set<string>>(
    () => new Set()
  )
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState('')
  const [wsMenuId, setWsMenuId] = useState<string | null>(null)
  const [moveMenuSessionId, setMoveMenuSessionId] = useState<string | null>(null)
  const [confirmDeleteSessionId, setConfirmDeleteSessionId] = useState<string | null>(null)
  const [preferredWorkspaceId, setPreferredWorkspaceId] = useState<string | null>(null)
  const [showAddWs, setShowAddWs] = useState(false)
  const [pickingDirWs, setPickingDirWs] = useState(false)
  const pickingDirLockRef = useRef(false)
  const prevActiveSessionIdRef = useRef<string | null>(activeSessionId)
  const [newWsName, setNewWsName] = useState('')
  const [newWsPath, setNewWsPath] = useState('')
  const [newWsColor, setNewWsColor] = useState(WORKSPACE_COLORS[0].value)
  const [editingWsId, setEditingWsId] = useState<string | null>(null)
  const [editingWsName, setEditingWsName] = useState('')
  const resizeRef = useRef<{ startX: number; startW: number } | null>(null)

  const wsById = useMemo(() => {
    const map = new Map<string, AgentWorkspace>()
    for (const w of workspaces) map.set(w.id, w)
    return map
  }, [workspaces])

  const activeWorkspaceId = useMemo(
    () =>
      resolveDefaultNewSessionWorkspaceId(
        sessions,
        workspaces,
        activeSessionId,
        preferredWorkspaceId
      ),
    [sessions, workspaces, activeSessionId, preferredWorkspaceId]
  )
  const activeWorkspace = activeWorkspaceId ? wsById.get(activeWorkspaceId) : undefined

  useEffect(() => {
    if (prevActiveSessionIdRef.current !== activeSessionId) {
      prevActiveSessionIdRef.current = activeSessionId
      setPreferredWorkspaceId(null)
    }
  }, [activeSessionId])

  useEffect(() => {
    if (preferredWorkspaceId && !wsById.has(preferredWorkspaceId)) {
      setPreferredWorkspaceId(null)
    }
  }, [preferredWorkspaceId, wsById])

  useEffect(() => {
    if (!confirmDeleteSessionId) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setConfirmDeleteSessionId(null)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [confirmDeleteSessionId])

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

  const sidebarGrouped = useMemo(
    () =>
      buildSidebarSessionItems(sessions, {
        runningSessionIds,
        pendingApprovalSessionIds,
        pendingQuestionSessionIds,
      }),
    [sessions, runningSessionIds, pendingApprovalSessionIds, pendingQuestionSessionIds]
  )

  const sidebarItemByRepId = useMemo(() => {
    const map = new Map<string, SidebarSessionItem>()
    for (const item of sidebarGrouped.activeItems) {
      map.set(item.representative.id, item)
    }
    for (const item of sidebarGrouped.archivedItems) {
      map.set(item.representative.id, item)
    }
    return map
  }, [sidebarGrouped])

  const filteredSessions = useMemo(() => {
    const workerReps = sidebarGrouped.activeItems.map((it) => it.representative)
    const q = search.trim()
    if (!q) return workerReps
    return workerReps.filter((s) => {
      const item = sidebarItemByRepId.get(s.id)
      const wsName = s.workspaceId ? wsById.get(s.workspaceId)?.name ?? '' : ''
      const titleText = item?.title ?? s.groupTitle ?? s.title
      const anyTabMatch = item?.activeTabs.some(
        (t) =>
          fuzzyMatches(t.tabLabel ?? '', q) ||
          fuzzyMatches(t.firstUserPrompt ?? '', q) ||
          fuzzyMatches(t.lastPreview ?? '', q, { allowTypo: false, strictTightness: true })
      )
      return (
        fuzzyMatches(titleText, q) ||
        Boolean(anyTabMatch) ||
        fuzzyMatches(s.lastPreview ?? '', q, { allowTypo: false, strictTightness: true }) ||
        fuzzyMatches(wsName, q)
      )
    })
  }, [sidebarGrouped.activeItems, sidebarItemByRepId, search, wsById])

  const archivedSubrouterIds = useMemo(() => {
    const set = new Set<string>()
    for (const r of routers ?? []) {
      if (r.parentRouterId && r.archived) set.add(r.id)
    }
    return set
  }, [routers])

  const useMultiRouterSection = Boolean(routers && routers.length > 0 && onSelectRouter)

  const routerTree = useMemo(() => {
    if (!useMultiRouterSection || !routers) return []
    const statusMap = new Map<string, RouterStatusSummary['routers'][number]>()
    for (const sr of routerStatus?.routers ?? []) statusMap.set(sr.id, sr)
    const enriched = routers.map((r) => {
      const st = statusMap.get(r.id)
      const effectiveEnabled =
        st?.effectiveEnabled ??
        (!r.archived &&
          r.enabled &&
          (!r.parentRouterId ||
            (() => {
              const p = routers.find((x) => x.id === r.parentRouterId)
              return Boolean(p && !p.archived && p.enabled)
            })()))
      return {
        ...r,
        effectiveEnabled,
        activeRuns: st?.activeRuns ?? 0,
        waitingApprovalCount: st?.waitingApprovalCount ?? 0,
        hasError: Boolean(st?.hasError),
        unreadMailboxCount: st?.unreadMailboxCount ?? 0,
        selfRunStatus: st?.selfRunStatus ?? 'idle',
        lastSessionPreview: st?.lastSessionPreview,
        statusBrief: r.statusBrief ?? st?.statusBrief,
        activeChildRouterCount: st?.activeChildRouterCount,
        archivedChildRouterCount: st?.archivedChildRouterCount,
        childRouterCount: st?.childRouterCount,
      }
    })
    return buildRouterTree(enriched)
  }, [useMultiRouterSection, routers, routerStatus])

  const toggleRouterExpanded = (routerId: string) => {
    setExpandedRouterIds((prev) => {
      const next = new Set(prev)
      if (next.has(routerId)) next.delete(routerId)
      else next.add(routerId)
      saveExpandedRouterIds(next)
      return next
    })
  }

  const toggleArchivedParentExpanded = (parentId: string) => {
    setExpandedArchivedParentIds((prev) => {
      const next = new Set(prev)
      if (next.has(parentId)) next.delete(parentId)
      else next.add(parentId)
      return next
    })
  }

  const routerTreeView = useMemo(() => {
    const q = search.trim()
    const matchItem = (r: {
      name: string
      description?: string
      statusBrief?: { text: string }
      lastSessionPreview?: string
    }) => {
      if (!q) return true
      return (
        fuzzyMatches(r.name, q) ||
        fuzzyMatches(r.description ?? '', q, { allowTypo: false, strictTightness: true }) ||
        fuzzyMatches(r.statusBrief?.text ?? '', q, { allowTypo: false, strictTightness: true }) ||
        fuzzyMatches(r.lastSessionPreview ?? '', q, { allowTypo: false, strictTightness: true })
      )
    }

    const activeRouterMeta = activeSessionId
      ? sessions.find((s) => s.id === activeSessionId)?.routerId
      : undefined
    const selectedId = activeRouterId ?? activeRouterMeta ?? null

    const visibleNodes = []
    for (const node of routerTree) {
      const parentMatches = matchItem(node.router)
      const matchedActive = q ? node.activeChildren.filter(matchItem) : node.activeChildren
      const matchedArchived = q ? node.archivedChildren.filter(matchItem) : node.archivedChildren
      if (q && !parentMatches && matchedActive.length === 0 && matchedArchived.length === 0) {
        continue
      }
      const activeToShow = q && !parentMatches ? matchedActive : node.activeChildren
      const archivedToShow = q && !parentMatches ? matchedArchived : node.archivedChildren
      const hasSelectedActiveChild = Boolean(
        selectedId && node.activeChildren.some((c) => c.id === selectedId)
      )
      const hasSelectedArchivedChild = Boolean(
        selectedId && node.archivedChildren.some((c) => c.id === selectedId)
      )
      const hasSearchChildMatch = Boolean(
        q && (matchedActive.length > 0 || matchedArchived.length > 0)
      )
      const hasSearchArchivedMatch = Boolean(q && matchedArchived.length > 0)
      visibleNodes.push({
        node,
        activeToShow,
        archivedToShow,
        expanded:
          expandedRouterIds.has(node.router.id) ||
          hasSelectedActiveChild ||
          hasSelectedArchivedChild ||
          hasSearchChildMatch,
        archivedExpanded:
          expandedArchivedParentIds.has(node.router.id) ||
          hasSelectedArchivedChild ||
          hasSearchArchivedMatch,
      })
    }
    return { visibleNodes, selectedId }
  }, [
    routerTree,
    search,
    activeSessionId,
    sessions,
    activeRouterId,
    expandedRouterIds,
    expandedArchivedParentIds,
  ])

  const archivedSessions = useMemo(() => {
    const archivedRouters = sessions.filter(
      (s) =>
        Boolean(s.archived) &&
        s.sessionKind === 'router' &&
        !(s.routerId && archivedSubrouterIds.has(s.routerId))
    )
    const archivedWorkerReps = sidebarGrouped.archivedItems.map((it) => it.representative)
    const allArchived = [...archivedRouters, ...archivedWorkerReps].sort(
      (a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt)
    )
    const q = search.trim()
    if (!q) return allArchived
    return allArchived.filter((s) => {
      const wsName = s.workspaceId ? wsById.get(s.workspaceId)?.name ?? '' : ''
      const routerText = s.sessionKind === 'router' ? l('路由', 'router') : ''
      const titleText = s.groupTitle ?? s.title
      return (
        fuzzyMatches(titleText, q) ||
        fuzzyMatches(s.lastPreview ?? '', q, { allowTypo: false, strictTightness: true }) ||
        fuzzyMatches(wsName, q) ||
        fuzzyMatches(routerText, q)
      )
    })
  }, [sessions, archivedSubrouterIds, sidebarGrouped.archivedItems, search, wsById, l])

  const archivedExpanded =
    !archivedCollapsed ||
    Boolean(search.trim()) ||
    archivedSessions.some((s) => {
      if (s.id === activeSessionId) return true
      const item = sidebarItemByRepId.get(s.id)
      return Boolean(
        item &&
          (item.activeTabs.some((t) => t.id === activeSessionId) ||
            item.archivedTabs.some((t) => t.id === activeSessionId))
      )
    })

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
    const completed: AgentSessionMeta[] = []
    const idle: AgentSessionMeta[] = []
    let hasWaitingApproval = false
    let hasWaitingQuestion = false
    for (const s of regularSessions) {
      const item = sidebarItemByRepId.get(s.id)
      const status = item?.status
      const rowHasApproval = item
        ? item.hasPendingApproval
        : pendingApprovalSessionIds.has(s.id)
      const rowHasQuestion = item
        ? item.hasPendingQuestion
        : Boolean(pendingQuestionSessionIds?.has(s.id))
      if (status === 'waiting-approval' || (!status && (rowHasApproval || rowHasQuestion))) {
        waiting.push(s)
        if (rowHasApproval) hasWaitingApproval = true
        if (rowHasQuestion) hasWaitingQuestion = true
      } else if (status === 'running' || (!status && runningSessionIds.has(s.id))) {
        running.push(s)
      } else if (status === 'unread' || (!status && Boolean(s.unread))) {
        completed.push(s)
      } else {
        idle.push(s)
      }
    }
    const waitingLabel =
      hasWaitingApproval && hasWaitingQuestion
        ? l('待审批 / 待回答', 'Awaiting approval / answer')
        : hasWaitingQuestion
          ? l('待回答', 'Awaiting answer')
          : l('待审批', 'Awaiting approval')
    return [
      { key: 'waiting', label: waitingLabel, items: waiting, dotColor: 'var(--desk-warning)' },
      { key: 'running', label: l('运行中', 'Running'), items: running, dotColor: 'var(--desk-accent)' },
      { key: 'unread', label: l('已完成', 'Completed'), items: completed, dotColor: 'var(--desk-success)' },
      { key: 'idle', label: l('空闲', 'Idle'), items: idle, dotColor: 'var(--desk-text-secondary)' },
    ].filter((g) => g.items.length > 0)
  }, [regularSessions, sidebarItemByRepId, runningSessionIds, pendingApprovalSessionIds, pendingQuestionSessionIds, l])

  const visibleSessionIds = useMemo(() => {
    const ids = new Set<string>()
    const hasSearch = Boolean(search.trim())
    if (primaryRouterSession) ids.add(primaryRouterSession.id)
    if (!pinnedCollapsed) {
      for (const s of pinnedSessions) ids.add(s.id)
    }
    if (groupMode === 'workspace') {
      for (const ws of workspaces) {
        if (ws.collapsed) continue
        const list = groupedByWorkspace.buckets.get(ws.id) ?? []
        const groupKey = `ws:${ws.id}`
        const visible =
          Boolean(expandedGroups[groupKey]) || hasSearch
            ? list
            : list.slice(0, MAX_VISIBLE_PER_GROUP)
        for (const s of visible) ids.add(s.id)
      }
      if (!ungroupedCollapsed) {
        const list = groupedByWorkspace.ungrouped
        const visible =
          Boolean(expandedGroups['ungrouped']) || hasSearch
            ? list
            : list.slice(0, MAX_VISIBLE_PER_GROUP)
        for (const s of visible) ids.add(s.id)
      }
    } else if (groupMode === 'status') {
      for (const g of groupedByStatus) {
        for (const s of g.items) ids.add(s.id)
      }
    } else if (groupMode === 'timeline') {
      for (const s of regularSessions) ids.add(s.id)
    }
    if (archivedExpanded) {
      for (const s of archivedSessions) ids.add(s.id)
    }
    return ids
  }, [
    search,
    primaryRouterSession,
    pinnedCollapsed,
    pinnedSessions,
    groupMode,
    workspaces,
    groupedByWorkspace,
    expandedGroups,
    ungroupedCollapsed,
    groupedByStatus,
    regularSessions,
    archivedExpanded,
    archivedSessions,
  ])

  useEffect(() => {
    if (confirmDeleteSessionId && !visibleSessionIds.has(confirmDeleteSessionId)) {
      setConfirmDeleteSessionId(null)
    }
  }, [confirmDeleteSessionId, visibleSessionIds])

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

  const findWorkspaceByDir = (dirPath: string, excludeId?: string): AgentWorkspace | undefined => {
    const normalized = normalizeWorkspaceDir(dirPath)
    if (!normalized) return undefined
    return workspaces.find(
      (w) => w.id !== excludeId && w.rootPath && normalizeWorkspaceDir(w.rootPath) === normalized
    )
  }

  const pickDirectoryExclusive = async (): Promise<string | null> => {
    if (pickingDirLockRef.current) return null
    pickingDirLockRef.current = true
    setPickingDirWs(true)
    try {
      const picked = await onPickDirectory()
      const trimmed = picked?.trim()
      return trimmed || null
    } finally {
      pickingDirLockRef.current = false
      setPickingDirWs(false)
    }
  }

  const handleSubmitAddWorkspace = async () => {
    const clean = newWsName.trim()
    if (!clean) return
    const trimmedPath = newWsPath.trim()
    if (trimmedPath) {
      const conflict = findWorkspaceByDir(trimmedPath)
      if (conflict) {
        if (conflict.collapsed) {
          onUpdateWorkspace(conflict.id, { collapsed: false })
        }
        setGroupMode('workspace')
        setPreferredWorkspaceId(conflict.id)
        onNotify?.(
          l('工作区「{name}」已绑定该目录', 'Workspace "{name}" is already bound to this folder', {
            name: conflict.name,
          })
        )
        return
      }
    }
    try {
      const created = await onCreateWorkspace({
        name: clean,
        ...(trimmedPath ? { rootPath: trimmedPath } : {}),
        color: newWsColor,
      })
      if (created?.id) {
        setPreferredWorkspaceId(created.id)
      }
      setGroupMode('workspace')
      setNewWsName('')
      setNewWsPath('')
      setShowAddWs(false)
      onNotify?.(l('已新建工作区「{name}」', 'Created workspace "{name}"', { name: clean }))
    } catch (err) {
      onNotify?.(
        l('创建工作区失败：{err}', 'Failed to create workspace: {err}', {
          err: err instanceof Error ? err.message : String(err),
        })
      )
    }
  }

  const handleQuickCreateWorkspaceFromDir = async () => {
    const trimmedDir = await pickDirectoryExclusive()
    if (!trimmedDir) return
    const existing = findWorkspaceByDir(trimmedDir)
    if (existing) {
      if (existing.collapsed) {
        onUpdateWorkspace(existing.id, { collapsed: false })
      }
      setGroupMode('workspace')
      setPreferredWorkspaceId(existing.id)
      onNotify?.(
        l('工作区「{name}」已绑定该目录', 'Workspace "{name}" is already bound to this folder', {
          name: existing.name,
        })
      )
      return
    }
    const name = deriveWorkspaceNameFromPath(trimmedDir) || l('新工作区', 'New Workspace')
    const color = WORKSPACE_COLORS[workspaces.length % WORKSPACE_COLORS.length].value
    try {
      const created = await onCreateWorkspace({ name, rootPath: trimmedDir, color })
      if (created?.id) {
        setPreferredWorkspaceId(created.id)
      }
      setGroupMode('workspace')
      onNotify?.(
        l('已从目录新建工作区「{name}」', 'Created workspace "{name}" from folder', { name })
      )
    } catch (err) {
      onNotify?.(
        l('创建工作区失败：{err}', 'Failed to create workspace: {err}', {
          err: err instanceof Error ? err.message : String(err),
        })
      )
    }
  }

  const handleBindWorkspaceDirectory = async (ws: AgentWorkspace) => {
    setWsMenuId(null)
    const trimmedDir = await pickDirectoryExclusive()
    if (!trimmedDir) return
    const conflict = findWorkspaceByDir(trimmedDir, ws.id)
    if (conflict) {
      onNotify?.(
        l(
          '工作区「{name}」已绑定该目录，未修改',
          'Workspace "{name}" is already bound to this folder; unchanged',
          { name: conflict.name }
        )
      )
      return
    }
    onUpdateWorkspace(ws.id, { rootPath: trimmedDir })
    onNotify?.(
      l('已绑定目录到工作区「{name}」', 'Bound folder to workspace "{name}"', { name: ws.name })
    )
  }

  const renderDeleteConfirmBar = (ses: AgentSessionMeta) => (
    <div
      onClick={(e) => e.stopPropagation()}
      className="mt-1 rounded-md px-2 py-1.5 flex items-center justify-between gap-2 text-[10.5px]"
      style={{
        background: 'var(--desk-danger-soft)',
        border: '1px solid var(--desk-danger)',
      }}
    >
      <span className="truncate font-medium" style={{ color: 'var(--desk-danger)' }}>
        {ses.sessionKind === 'router'
          ? l('确认永久删除路由会话？', 'Permanently delete this router session?')
          : ses.groupId
            ? l(
                '确认删除整组会话（含全部活跃与已归档页签）？',
                'Delete entire group (all active & archived tabs)?'
              )
            : l('确认删除此会话？', 'Delete this session?')}
      </span>
      <div className="flex items-center gap-1 shrink-0">
        <button
          type="button"
          aria-label={l('取消删除会话', 'Cancel deleting session')}
          onClick={() => setConfirmDeleteSessionId(null)}
          className="desk-btn desk-btn-sm h-5 px-1.5 text-[10px] desk-pressable"
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          aria-label={l('确认删除会话', 'Confirm deleting session')}
          onClick={() => {
            setConfirmDeleteSessionId(null)
            onDeleteSession(ses.id)
          }}
          className="desk-btn desk-btn-sm desk-btn-danger h-5 px-1.5 text-[10px] desk-pressable"
        >
          {l('确认删除', 'Delete')}
        </button>
      </div>
    </div>
  )

  const renderSessionRow = (ses: AgentSessionMeta, showWsBadge = false) => {
    const groupItem = sidebarItemByRepId.get(ses.id)
    const selected =
      ses.id === activeSessionId ||
      Boolean(
        groupItem &&
          (groupItem.activeTabs.some((t) => t.id === activeSessionId) ||
            groupItem.archivedTabs.some((t) => t.id === activeSessionId))
      )
    const isRunning = groupItem
      ? groupItem.status === 'running'
      : runningSessionIds.has(ses.id)
    const hasPendingApproval = groupItem
      ? groupItem.hasPendingApproval
      : pendingApprovalSessionIds.has(ses.id)
    const hasPendingQuestion = groupItem
      ? groupItem.hasPendingQuestion
      : Boolean(pendingQuestionSessionIds?.has(ses.id))
    const isWaiting = groupItem
      ? groupItem.status === 'waiting-approval'
      : hasPendingApproval || hasPendingQuestion
    const waitingKind: 'both' | 'question' | 'approval' =
      hasPendingApproval && hasPendingQuestion
        ? 'both'
        : hasPendingQuestion
          ? 'question'
          : 'approval'
    const waitingTitle =
      waitingKind === 'both'
        ? l('待审批 / 待回答', 'Awaiting approval / answer')
        : waitingKind === 'question'
          ? l('待回答', 'Awaiting answer')
          : l('待审批', 'Awaiting approval')
    const hasUnread = groupItem ? groupItem.hasUnread : Boolean(ses.unread)
    const displayTitle = groupItem?.title ?? ses.groupTitle ?? ses.title
    const tabCount = groupItem?.activeTabCount ?? 1
    const isEditing = editingSessionId === ses.id
    const ws = ses.workspaceId ? wsById.get(ses.workspaceId) : undefined

    return (
      <div
        key={groupItem?.key ?? ses.id}
        onClick={() => {
          if (!isEditing) {
            setMoveMenuSessionId(null)
            setConfirmDeleteSessionId(null)
            setPreferredWorkspaceId(null)
            const targetId = groupItem
              ? resolveSidebarGroupTargetSessionId(groupItem, {
                  pendingApprovalSessionIds,
                  pendingQuestionSessionIds,
                  activeTabByGroup,
                })
              : ses.id
            onSelectSession(targetId)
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
            {isWaiting ? (
              <span
                data-waiting-dot={waitingKind}
                className="w-2 h-2 rounded-full"
                style={{ background: 'var(--desk-warning)' }}
                title={waitingTitle}
              />
            ) : isRunning ? (
              <Loader2 size={11} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
            ) : hasUnread ? (
              <span
                data-unread-dot="true"
                className="w-2 h-2 rounded-full"
                style={{ background: 'var(--desk-success)' }}
                title={l('输出已完成（未读）', 'Output finished (unread)')}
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
            <span className="font-medium truncate flex-1">{displayTitle}</span>
          )}
          {!isEditing && tabCount > 1 && (
            <span
              className="desk-chip h-4 px-1 text-[9.5px] tabular-nums shrink-0"
              title={l('{count} 个活跃 Agent 页签', '{count} active Agent tabs', {
                count: tabCount,
              })}
            >
              {tabCount}
            </span>
          )}
          <span
            className="text-[10px] tabular-nums shrink-0 group-hover:hidden"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {formatRelativeAge(groupItem?.updatedAt ?? ses.updatedAt, l('刚刚', 'just now'))}
          </span>
          <div
            className="hidden group-hover:flex items-center gap-0.5 shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              title={ses.pinned ? l('取消置顶', 'Unpin') : l('置顶', 'Pin')}
              onClick={() => {
                setConfirmDeleteSessionId(null)
                onPinSession(ses.id, !ses.pinned)
              }}
              className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
            >
              <Pin size={10} />
            </button>
            <button
              title={l('重命名', 'Rename')}
              onClick={() => {
                setConfirmDeleteSessionId(null)
                setEditingSessionId(ses.id)
                setEditingTitle(displayTitle)
              }}
              className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
            >
              <Pencil size={10} />
            </button>
            {workspaces.length > 0 && ses.sessionKind !== 'router' && (
              <button
                title={l('移动到工作区', 'Move to workspace')}
                onClick={() => {
                  setConfirmDeleteSessionId(null)
                  setMoveMenuSessionId((cur) => (cur === ses.id ? null : ses.id))
                }}
                className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
              >
                <Layers size={10} />
              </button>
            )}
            {onArchiveSession && ses.sessionKind !== 'router' && (
              <button
                title={l('归档会话', 'Archive session')}
                aria-label={l('归档会话', 'Archive session')}
                onClick={() => {
                  setConfirmDeleteSessionId(null)
                  onArchiveSession(ses.id)
                }}
                className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
              >
                <Archive size={10} />
              </button>
            )}
            <button
              title={l('删除会话', 'Delete session')}
              aria-label={l('删除会话', 'Delete session')}
              onClick={() => {
                setMoveMenuSessionId(null)
                setConfirmDeleteSessionId((cur) => (cur === ses.id ? null : ses.id))
              }}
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
          <span className="truncate">
            {ses.lastPreview || l('{count} 条消息', '{count} messages', { count: ses.messageCount })}
          </span>
        </div>

        {moveMenuSessionId === ses.id && ses.sessionKind !== 'router' && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute right-1 top-full mt-1 w-44 rounded-lg p-1 flex flex-col gap-0.5 desk-popover"
            style={{ zIndex: 80 }}
          >
            <div className="px-2 py-0.5 text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('移动到工作区', 'Move to workspace')}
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
              {l('未分组', 'Ungrouped')}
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
        {confirmDeleteSessionId === ses.id && renderDeleteConfirmBar(ses)}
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
            {l('展开更多 ({count})', 'Show more ({count})', { count: hiddenCount })}
          </button>
        )}
        {expanded && list.length > MAX_VISIBLE_PER_GROUP && !search.trim() && (
          <button
            onClick={() => setExpandedGroups((prev) => ({ ...prev, [groupKey]: false }))}
            className="pl-5 py-1 text-left text-[10.5px] cursor-pointer hover:opacity-100 opacity-75"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {l('收起', 'Collapse')}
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
        <div className="flex items-center gap-1.5">
          <button
            title={
              activeWorkspace
                ? l('在工作区「{name}」新建会话', 'New session in "{name}"', {
                    name: activeWorkspace.name,
                  })
                : l('新建会话', 'New Session')
            }
            onClick={() => {
              if (activeWorkspace?.collapsed) {
                onUpdateWorkspace(activeWorkspace.id, { collapsed: false })
              }
              onCreateSession(activeWorkspaceId)
            }}
            className="desk-btn desk-btn-sm desk-btn-primary flex-1 justify-center desk-pressable"
          >
            <Plus size={13} /> {l('新建会话', 'New Session')}
          </button>
          <button
            type="button"
            disabled={pickingDirWs}
            onClick={() => void handleQuickCreateWorkspaceFromDir()}
            title={l('选择目录新建工作区', 'Create workspace from folder')}
            aria-label={l('选择目录新建工作区', 'Create workspace from folder')}
            className="desk-btn desk-btn-sm desk-btn-icon shrink-0 desk-pressable"
          >
            {pickingDirWs ? (
              <Loader2 size={13} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
            ) : (
              <FolderPlus size={13} style={{ color: 'var(--desk-accent)' }} />
            )}
          </button>
        </div>
        <input
          value={search}
          onChange={(e) => {
            setConfirmDeleteSessionId(null)
            setSearch(e.target.value)
          }}
          placeholder={l('搜索工作区或会话...', 'Search workspaces or sessions...')}
          className="desk-field h-7 text-[11.5px]"
        />
        <div className="desk-segmented w-full h-6 p-0.5" role="group" aria-label={l('会话分组方式', 'Session grouping')}>
          {(
            [
              { id: 'workspace', label: l('工作区', 'Workspace') },
              { id: 'status', label: l('状态', 'Status') },
              { id: 'timeline', label: l('时间', 'Timeline') },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              data-active={groupMode === opt.id}
              onClick={() => {
                setConfirmDeleteSessionId(null)
                setGroupMode(opt.id)
              }}
              className="desk-segmented-item flex-1 h-5 text-[10.5px] px-1"
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* 可滚动的投影列表 */}
      <div className="flex-1 overflow-y-auto px-1.5 pb-2 flex flex-col gap-2">
        {/* 路由分区：多路由模式展示两级树（默认折叠）+ 单行简要情况 + 已归档子路由；否则回退主搜索路由 */}
        {useMultiRouterSection && routerTreeView.visibleNodes.length > 0 && (
          <div className="flex flex-col gap-0.5" data-router-tree="true">
            <div
              className="flex items-center gap-1 px-1.5 py-0.5 text-[length:var(--desk-fs-xs)] font-semibold"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <Route size={11} style={{ color: 'var(--desk-accent)' }} />
              <span className="flex-1 truncate">{l('路由', 'Routers')}</span>
              <span className="tabular-nums opacity-70">{routerTreeView.visibleNodes.length}</span>
            </div>
            {routerTreeView.visibleNodes.map(
              ({ node, activeToShow, archivedToShow, expanded, archivedExpanded: archOpen }) => {
                const r = node.router
                const hasChildren =
                  node.activeChildren.length > 0 || node.archivedChildren.length > 0
                const isSelected =
                  routerTreeView.selectedId === r.id ||
                  (Boolean(r.persistentSessionId) && r.persistentSessionId === activeSessionId)
                const brief = formatRouterBriefLine(
                  {
                    ...r,
                    activeChildRouterCount: node.activeChildren.length,
                  } satisfies RouterBriefSummaryLike,
                  lang === 'en' ? 'en' : 'zh'
                )
                const collapsedAlert = !expanded
                  ? getSubrouterAlertTone(node.activeChildren)
                  : null
                const renderStatusIndicator = (item: typeof r) => {
                  if (item.waitingApprovalCount > 0 || item.selfRunStatus === 'waiting-approval') {
                    return (
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ background: 'var(--desk-warning)' }}
                      />
                    )
                  }
                  if (item.hasError || item.selfRunStatus === 'error') {
                    return (
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ background: 'var(--desk-danger)' }}
                      />
                    )
                  }
                  if (
                    item.activeRuns > 0 ||
                    item.selfRunStatus === 'running' ||
                    item.selfRunStatus === 'queued'
                  ) {
                    return (
                      <Loader2
                        size={11}
                        className="animate-spin shrink-0"
                        style={{ color: 'var(--desk-info)' }}
                      />
                    )
                  }
                  if (item.archived || !item.effectiveEnabled) {
                    return (
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ background: 'var(--desk-text-tertiary)' }}
                      />
                    )
                  }
                  return (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ background: 'var(--desk-success)' }}
                    />
                  )
                }

                const alertColor =
                  collapsedAlert === 'warning'
                    ? 'var(--desk-warning)'
                    : collapsedAlert === 'danger'
                      ? 'var(--desk-danger)'
                      : collapsedAlert === 'info'
                        ? 'var(--desk-info)'
                        : undefined

                return (
                  <div key={r.id} className="flex flex-col gap-0.5" data-router-node={r.id}>
                    <div
                      onClick={() => onSelectRouter?.(r.id)}
                      className="group rounded-lg px-2 py-1.5 cursor-pointer flex flex-col gap-0.5 transition-colors"
                      style={{
                        fontSize: 'var(--desk-fs-sm)',
                        background: isSelected ? 'var(--desk-accent-soft)' : 'transparent',
                        border: isSelected
                          ? '1px solid var(--desk-border-active)'
                          : '1px solid transparent',
                        opacity: r.effectiveEnabled ? 1 : 0.72,
                      }}
                    >
                      <div className="flex items-center gap-1 min-w-0">
                        {hasChildren ? (
                          <button
                            type="button"
                            aria-expanded={expanded}
                            aria-label={
                              expanded
                                ? l('收起 {name} 的子路由', 'Collapse subrouters of {name}', {
                                    name: r.name,
                                  })
                                : l('展开 {name} 的子路由', 'Expand subrouters of {name}', {
                                    name: r.name,
                                  })
                            }
                            onClick={(e) => {
                              e.stopPropagation()
                              toggleRouterExpanded(r.id)
                            }}
                            className="p-0.5 rounded-xs shrink-0 cursor-pointer"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </button>
                        ) : (
                          <span className="w-4 shrink-0" />
                        )}
                        <span className="w-3 h-3 shrink-0 flex items-center justify-center">
                          {renderStatusIndicator(r)}
                        </span>
                        <span className="font-medium truncate flex-1">{r.name}</span>
                        {node.activeChildren.length > 0 && (
                          <span
                            className="desk-chip h-4 px-1 text-[length:var(--desk-fs-xs)] tabular-nums shrink-0 inline-flex items-center gap-1"
                            title={l('{count} 个活跃子路由', '{count} active subrouters', {
                              count: node.activeChildren.length,
                            })}
                          >
                            {alertColor && (
                              <span
                                data-subrouter-alert={collapsedAlert}
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ background: alertColor }}
                              />
                            )}
                            <span>
                              {l('{count} 子', '{count} sub', { count: node.activeChildren.length })}
                            </span>
                          </span>
                        )}
                        {onResetRouterSession && r.effectiveEnabled && (
                          <button
                            type="button"
                            title={l('新建路由会话（归档当前会话）', 'New router session (archives current)')}
                            aria-label={l('为 {name} 新建会话', 'New session for {name}', {
                              name: r.name,
                            })}
                            onClick={(e) => {
                              e.stopPropagation()
                              onResetRouterSession(r.id)
                            }}
                            className="hidden group-hover:inline-flex p-0.5 rounded-xs shrink-0 cursor-pointer"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            <Plus size={11} />
                          </button>
                        )}
                      </div>
                      <div
                        className="pl-5 flex items-center gap-1 min-w-0 text-[length:var(--desk-fs-xs)]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                        title={brief.text}
                      >
                        <span className="truncate flex-1">{brief.text}</span>
                      </div>
                    </div>

                    {expanded && hasChildren && (
                      <div
                        className="ml-3 pl-2 flex flex-col gap-0.5"
                        style={{ borderLeft: '1px solid var(--desk-separator)' }}
                      >
                        {activeToShow.map((child) => {
                          const childSelected =
                            routerTreeView.selectedId === child.id ||
                            (Boolean(child.persistentSessionId) &&
                              child.persistentSessionId === activeSessionId)
                          const childBrief = formatRouterBriefLine(
                            child,
                            lang === 'en' ? 'en' : 'zh'
                          )
                          return (
                            <div
                              key={child.id}
                              data-subrouter-row={child.id}
                              onClick={() => onSelectRouter?.(child.id)}
                              className="group rounded-md px-2 py-1 cursor-pointer flex flex-col gap-0.5 transition-colors"
                              style={{
                                fontSize: 'var(--desk-fs-sm)',
                                background: childSelected
                                  ? 'var(--desk-accent-soft)'
                                  : 'transparent',
                                border: childSelected
                                  ? '1px solid var(--desk-border-active)'
                                  : '1px solid transparent',
                                opacity: child.effectiveEnabled ? 1 : 0.72,
                              }}
                            >
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="w-3 h-3 shrink-0 flex items-center justify-center">
                                  {renderStatusIndicator(child)}
                                </span>
                                <span className="font-medium truncate flex-1">{child.name}</span>
                                {onResetRouterSession && child.effectiveEnabled && (
                                  <button
                                    type="button"
                                    title={l('新建子路由会话', 'New subrouter session')}
                                    aria-label={l('为 {name} 新建会话', 'New session for {name}', {
                                      name: child.name,
                                    })}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      onResetRouterSession(child.id)
                                    }}
                                    className="hidden group-hover:inline-flex p-0.5 rounded-xs shrink-0 cursor-pointer"
                                    style={{ color: 'var(--desk-text-secondary)' }}
                                  >
                                    <Plus size={11} />
                                  </button>
                                )}
                              </div>
                              <div
                                className="pl-4 truncate text-[length:var(--desk-fs-xs)]"
                                style={{ color: 'var(--desk-text-secondary)' }}
                                title={childBrief.text}
                              >
                                {childBrief.text}
                              </div>
                            </div>
                          )
                        })}

                        {archivedToShow.length > 0 && (
                          <div className="flex flex-col gap-0.5 pt-0.5">
                            <button
                              type="button"
                              aria-expanded={archOpen}
                              data-archived-subrouters-toggle={r.id}
                              onClick={() => toggleArchivedParentExpanded(r.id)}
                              className="flex items-center gap-1 px-1.5 py-0.5 text-[length:var(--desk-fs-xs)] cursor-pointer rounded-xs"
                              style={{ color: 'var(--desk-text-secondary)' }}
                            >
                              {archOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                              <Archive size={10} />
                              <span className="truncate tabular-nums">
                                {l('已归档子路由 ({count})', 'Archived subrouters ({count})', {
                                  count: archivedToShow.length,
                                })}
                              </span>
                            </button>
                            {archOpen &&
                              archivedToShow.map((child) => {
                                const childSelected = routerTreeView.selectedId === child.id
                                const childBrief = formatRouterBriefLine(
                                  child,
                                  lang === 'en' ? 'en' : 'zh'
                                )
                                return (
                                  <div
                                    key={child.id}
                                    data-archived-subrouter-row={child.id}
                                    onClick={() => onSelectRouter?.(child.id)}
                                    className="group rounded-md px-2 py-1 cursor-pointer flex flex-col gap-0.5 transition-colors opacity-75 hover:opacity-100"
                                    style={{
                                      fontSize: 'var(--desk-fs-sm)',
                                      background: childSelected
                                        ? 'var(--desk-accent-soft)'
                                        : 'transparent',
                                      border: childSelected
                                        ? '1px solid var(--desk-border-active)'
                                        : '1px solid transparent',
                                    }}
                                  >
                                    <div className="flex items-center gap-1.5 min-w-0">
                                      <Archive
                                        size={10}
                                        className="shrink-0"
                                        style={{ color: 'var(--desk-text-secondary)' }}
                                      />
                                      <span className="truncate flex-1">{child.name}</span>
                                      {onRestoreSubrouter && (
                                        <button
                                          type="button"
                                          title={l('恢复子路由', 'Restore subrouter')}
                                          aria-label={l('恢复 {name}', 'Restore {name}', {
                                            name: child.name,
                                          })}
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            onRestoreSubrouter(child.id)
                                          }}
                                          className="hidden group-hover:inline-flex p-0.5 rounded-xs shrink-0 cursor-pointer"
                                          style={{ color: 'var(--desk-accent)' }}
                                        >
                                          <ArchiveRestore size={10} />
                                        </button>
                                      )}
                                    </div>
                                    <div
                                      className="pl-4 truncate text-[length:var(--desk-fs-xs)]"
                                      style={{ color: 'var(--desk-text-secondary)' }}
                                    >
                                      {childBrief.text}
                                    </div>
                                  </div>
                                )
                              })}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              }
            )}
          </div>
        )}

        {!useMultiRouterSection && primaryRouterSession && (
          <div className="flex flex-col gap-0.5">
            <div
              className="group flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-semibold"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <Route size={11} style={{ color: 'var(--desk-accent)' }} />
              <span className="flex-1 truncate">{l('搜索路由', 'Search Router')}</span>
              {onResetRouterSession && (
                <button
                  type="button"
                  title={l('新建路由会话（归档当前会话）', 'New router session (archives current)')}
                  aria-label={l('新建路由会话', 'New router session')}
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
              onClick={() => {
                setConfirmDeleteSessionId(null)
                setPinnedCollapsed((v) => !v)
              }}
              className="flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-semibold cursor-pointer"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {pinnedCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
              <span>{l('已置顶', 'Pinned')}</span>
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
                      if (!isEditingWs) {
                        setConfirmDeleteSessionId(null)
                        onUpdateWorkspace(ws.id, { collapsed: !collapsed })
                      }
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
                      <span className="flex items-center gap-1.5 min-w-0 flex-1">
                        <span className="truncate">{ws.name}</span>
                        {isDefaultWorkspace(ws) && (
                          <span
                            className="shrink-0 text-[10px] font-normal"
                            style={{ color: 'var(--desk-text-tertiary)' }}
                          >
                            {l('默认', 'Default')}
                          </span>
                        )}
                      </span>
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
                        title={l('在「{name}」新建会话', 'New session in "{name}"', { name: ws.name })}
                        onClick={() => onCreateSession(ws.id)}
                        className="p-0.5 rounded hover:opacity-100 opacity-75 cursor-pointer"
                      >
                        <Plus size={11} />
                      </button>
                      <button
                        title={l('工作区操作', 'Workspace actions')}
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
                      className="absolute right-1 top-6 w-40 rounded-lg p-1 flex flex-col gap-0.5 desk-popover"
                      style={{ zIndex: 80 }}
                    >
                      <button
                        onClick={() => {
                          setWsMenuId(null)
                          setEditingWsId(ws.id)
                          setEditingWsName(ws.name)
                        }}
                        className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                      >
                        {l('重命名工作区', 'Rename workspace')}
                      </button>
                      {!isDefaultWorkspace(ws) && (
                        <button
                          disabled={pickingDirWs}
                          onClick={() => {
                            void handleBindWorkspaceDirectory(ws)
                          }}
                          className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {l('绑定/修改目录', 'Bind / change folder')}
                        </button>
                      )}
                      {ws.rootPath && onOpenPath && (
                        <button
                          onClick={() => {
                            setWsMenuId(null)
                            onOpenPath(ws.rootPath!)
                          }}
                          className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                        >
                          {l('在资源管理器打开', 'Open in Explorer')}
                        </button>
                      )}
                      {!isDefaultWorkspace(ws) && (
                        <button
                          onClick={() => {
                            setWsMenuId(null)
                            onDeleteWorkspace(ws.id)
                          }}
                          className="px-2 py-1 rounded text-left text-[11px] hover:opacity-90 cursor-pointer"
                          style={{ color: 'var(--desk-danger)' }}
                        >
                          {l('删除工作区（保留会话）', 'Delete workspace (keep sessions)')}
                        </button>
                      )}
                    </div>
                  )}

                  {!collapsed &&
                    (items.length === 0 ? (
                      <div
                        className="pl-6 py-1 text-[10.5px]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {l('暂无会话', 'No sessions')}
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
                onClick={() => {
                  setConfirmDeleteSessionId(null)
                  setUngroupedCollapsed((v) => !v)
                }}
              >
                {ungroupedCollapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                <Folder size={12} className="shrink-0 opacity-70" />
                <span className="truncate flex-1">{l('未分组', 'Ungrouped')}</span>
                <span className="text-[10px] font-normal tabular-nums opacity-60 group-hover:hidden">
                  {groupedByWorkspace.ungrouped.length}
                </span>
                <button
                  title={l('新建未分组会话', 'New ungrouped session')}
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
              onClick={() => {
                setConfirmDeleteSessionId(null)
                setArchivedCollapsed((v) => !v)
              }}
              className="flex items-center gap-1 px-1.5 py-0.5 text-[10.5px] font-semibold cursor-pointer"
              style={{ color: 'var(--desk-text-secondary)' }}
              aria-expanded={archivedExpanded}
            >
              {archivedExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              <Archive size={11} className="opacity-75" />
              <span>{l('已归档', 'Archived')}</span>
              <span className="opacity-70 tabular-nums">({archivedSessions.length})</span>
            </button>
            {archivedExpanded && (
              <div className="flex flex-col gap-0.5 pl-1.5">
                {archivedSessions.map((ses) => {
                  const groupItem = sidebarItemByRepId.get(ses.id)
                  const selected =
                    ses.id === activeSessionId ||
                    Boolean(
                      groupItem &&
                        (groupItem.activeTabs.some((t) => t.id === activeSessionId) ||
                          groupItem.archivedTabs.some((t) => t.id === activeSessionId))
                    )
                  const displayTitle = groupItem?.title ?? ses.groupTitle ?? ses.title
                  const ws = ses.workspaceId ? wsById.get(ses.workspaceId) : undefined
                  return (
                    <div
                      key={groupItem?.key ?? ses.id}
                      onClick={() => {
                        setConfirmDeleteSessionId(null)
                        setPreferredWorkspaceId(null)
                        onSelectSession(ses.id)
                      }}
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
                        <span className="font-medium truncate flex-1">{displayTitle}</span>
                        <span
                          className="text-[10px] tabular-nums shrink-0 group-hover:hidden"
                          style={{ color: 'var(--desk-text-secondary)' }}
                        >
                          {formatRelativeAge(ses.archivedAt ?? ses.updatedAt, l('刚刚', 'just now'))}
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
                                  ? l('恢复为当前活跃路由会话', 'Restore as active router session')
                                  : l('恢复会话', 'Restore session')
                              }
                              aria-label={l('恢复会话', 'Restore session')}
                              onClick={() => {
                                setConfirmDeleteSessionId(null)
                                onRestoreSession(ses)
                              }}
                              className="p-0.5 rounded hover:opacity-100 opacity-80 cursor-pointer"
                              style={{ color: 'var(--desk-accent)' }}
                            >
                              <ArchiveRestore size={10} />
                            </button>
                          )}
                          <button
                            type="button"
                            title={l('删除会话', 'Delete session')}
                            aria-label={l('删除会话', 'Delete session')}
                            onClick={() =>
                              setConfirmDeleteSessionId((cur) => (cur === ses.id ? null : ses.id))
                            }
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
                          <span className="desk-chip h-4 px-1.5 text-[9.5px] shrink-0">
                            {l('路由', 'Router')}
                          </span>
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
                          {ses.lastPreview ||
                            l('{count} 条消息', '{count} messages', { count: ses.messageCount })}
                        </span>
                      </div>
                      {confirmDeleteSessionId === ses.id && renderDeleteConfirmBar(ses)}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {filteredSessions.length === 0 &&
          !primaryRouterSession &&
          !(useMultiRouterSection && routerTreeView.visibleNodes.length > 0) &&
          archivedSessions.length === 0 && (
          <div
            className="text-[11px] text-center py-6 px-2"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {search.trim()
              ? l('无匹配会话', 'No matching sessions')
              : l('点击上方「新建会话」开始对话', 'Click "New Session" above to start chatting')}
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
              <span className="font-semibold">{l('添加工作区', 'Add Workspace')}</span>
              <button
                onClick={() => setShowAddWs(false)}
                className="cursor-pointer opacity-70 hover:opacity-100"
                aria-label={t('common.cancel')}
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
              placeholder={l('工作区名称（如 superagent）', 'Workspace name (e.g. superagent)')}
              className="desk-field h-7 text-[11px]"
            />
            <div className="flex gap-1">
              <input
                value={newWsPath}
                onChange={(e) => setNewWsPath(e.target.value)}
                placeholder={l('可选绑定目录...', 'Optional folder path...')}
                className="desk-field h-7 text-[10.5px] font-mono flex-1 min-w-0"
              />
              <button
                type="button"
                disabled={pickingDirWs}
                onClick={() => {
                  void pickDirectoryExclusive().then((dir) => {
                    if (dir) {
                      setNewWsPath(dir)
                      if (!newWsName.trim()) {
                        const base = deriveWorkspaceNameFromPath(dir)
                        if (base) setNewWsName(base)
                      }
                    }
                  })
                }}
                className="desk-btn desk-btn-sm shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {l('浏览', 'Browse')}
              </button>
            </div>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1">
                {WORKSPACE_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setNewWsColor(c.value)}
                    className="w-3.5 h-3.5 rounded-full cursor-pointer"
                    style={{
                      background: c.value,
                      outline: newWsColor === c.value ? '2px solid var(--desk-text-primary)' : 'none',
                      outlineOffset: 1,
                    }}
                    aria-label={l('选择颜色 {color}', 'Select color {color}', {
                      color: l(c.zh, c.en),
                    })}
                  />
                ))}
              </div>
              <button
                type="button"
                disabled={!newWsName.trim()}
                onClick={() => void handleSubmitAddWorkspace()}
                className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
              >
                {l('创建', 'Create')}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={pickingDirWs}
              onClick={() => void handleQuickCreateWorkspaceFromDir()}
              className="desk-btn desk-btn-sm desk-btn-ghost flex-1 justify-start desk-pressable text-[11.5px] min-w-0"
            >
              {pickingDirWs ? (
                <Loader2
                  size={13}
                  className="animate-spin shrink-0"
                  style={{ color: 'var(--desk-accent)' }}
                />
              ) : (
                <FolderPlus
                  size={13}
                  className="shrink-0"
                  style={{ color: 'var(--desk-accent)' }}
                />
              )}
              <span className="truncate">
                {pickingDirWs
                  ? l('正在选择目录...', 'Choosing folder...')
                  : l('选择目录新建工作区', 'New workspace from folder')}
              </span>
            </button>
            <button
              type="button"
              title={l('手动添加工作区', 'Add workspace manually')}
              aria-label={l('手动添加工作区', 'Add workspace manually')}
              onClick={() => setShowAddWs(true)}
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0 desk-pressable"
            >
              <Plus size={13} />
            </button>
          </div>
        )}
      </div>

      {/* 右边缘拖拽调宽手柄 */}
      <div
        onPointerDown={startResize}
        title={l('拖拽调整侧栏宽度', 'Drag to resize sidebar')}
        className="absolute top-0 right-0 bottom-0 w-1.5 cursor-col-resize hover:opacity-100 opacity-0 transition-opacity"
        style={{ background: 'var(--desk-accent)' }}
      />
    </aside>
  )
}
