import {
  DEFAULT_SEARCH_ROUTER_ID,
  type AgentSessionMeta,
  type RouterAgentConfig,
} from '@superagent/shared'

export interface SessionSwitcherState {
  open: boolean
  sessionIds: string[]
  selectedIndex: number
}

export const CLOSED_SESSION_SWITCHER: SessionSwitcherState = {
  open: false,
  sessionIds: [],
  selectedIndex: 0,
}

export interface BuildRecentSessionsOptions {
  sessions: readonly AgentSessionMeta[]
  activeSessionId: string | null
  primarySearchRouterSessionId?: string
  visitTimes?: ReadonlyMap<string, number>
  activeTabByGroup?: ReadonlyMap<string, string>
  routers?: readonly Pick<RouterAgentConfig, 'id' | 'parentRouterId' | 'archived' | 'persistentSessionId'>[]
}

export function buildRecentSwitchableSessions(
  opts: BuildRecentSessionsOptions
): AgentSessionMeta[] {
  const {
    sessions,
    activeSessionId,
    primarySearchRouterSessionId,
    visitTimes,
    activeTabByGroup,
    routers,
  } = opts

  const routersById = routers ? new Map(routers.map((r) => [r.id, r])) : null
  const routerSessions = sessions.filter((s) => !s.archived && s.sessionKind === 'router')
  const primaryRouter =
    (primarySearchRouterSessionId
      ? routerSessions.find((s) => s.id === primarySearchRouterSessionId)
      : undefined) ??
    routerSessions.find((s) => s.routerId === DEFAULT_SEARCH_ROUTER_ID) ??
    null
  const primaryRouterId = primaryRouter?.id ?? null

  const activeRouters = routerSessions.filter((s) => {
    if (activeSessionId && s.id === activeSessionId) return true
    const r = routersById && s.routerId ? routersById.get(s.routerId) : undefined
    if (r?.archived) return false
    if (primaryRouterId && s.id === primaryRouterId) return true
    if (r?.parentRouterId && !r.archived) {
      if (r.persistentSessionId && s.id === r.persistentSessionId) return true
      if (visitTimes?.has(s.id)) return true
    }
    return false
  })

  // 普通会话过滤 archived || tabArchived 后按 groupId ?? id 聚合
  const workerGroups = new Map<string, AgentSessionMeta[]>()
  for (const s of sessions) {
    if (s.archived || s.tabArchived || s.sessionKind === 'router') continue
    const key = s.groupId ?? s.id
    let list = workerGroups.get(key)
    if (!list) {
      list = []
      workerGroups.set(key, list)
    }
    list.push(s)
  }

  const groupRecencyByRepId = new Map<string, number>()
  const workerRepresentatives: AgentSessionMeta[] = []
  for (const [key, members] of workerGroups.entries()) {
    const sortedMembers = [...members].sort((a, b) => {
      const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
      const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
      if (ao !== bo) return ao - bo
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
      return a.id.localeCompare(b.id)
    })
    // 当前激活所在组的代表 sessionId 恒取 activeSessionId 本身，兼容 openOrStepSessionSwitcher
    let rep =
      (activeSessionId ? sortedMembers.find((m) => m.id === activeSessionId) : undefined) ??
      (activeTabByGroup?.get(key)
        ? sortedMembers.find((m) => m.id === activeTabByGroup.get(key))
        : undefined) ??
      sortedMembers[0]
    if (!rep) continue
    const groupRecency = Math.max(
      ...sortedMembers.map((m) => Math.max(m.updatedAt, visitTimes?.get(m.id) ?? 0))
    )
    groupRecencyByRepId.set(rep.id, groupRecency)
    workerRepresentatives.push(rep)
  }

  const eligible = [...workerRepresentatives, ...activeRouters]

  return eligible.sort((a, b) => {
    if (activeSessionId) {
      const aActive = a.id === activeSessionId
      const bActive = b.id === activeSessionId
      if (aActive !== bActive) return aActive ? -1 : 1
    }
    const aRecency =
      groupRecencyByRepId.get(a.id) ?? Math.max(a.updatedAt, visitTimes?.get(a.id) ?? 0)
    const bRecency =
      groupRecencyByRepId.get(b.id) ?? Math.max(b.updatedAt, visitTimes?.get(b.id) ?? 0)
    if (aRecency !== bRecency) return bRecency - aRecency
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
    return a.id.localeCompare(b.id)
  })
}

export function openOrStepSessionSwitcher(
  state: SessionSwitcherState,
  opts: {
    orderedSessionIds: readonly string[]
    activeSessionId: string | null
    direction: 'next' | 'prev'
  }
): SessionSwitcherState {
  const { orderedSessionIds, activeSessionId, direction } = opts
  if (!state.open) {
    if (orderedSessionIds.length === 0) return CLOSED_SESSION_SWITCHER
    let selectedIndex = 0
    if (orderedSessionIds.length === 1) {
      selectedIndex = 0
    } else if (activeSessionId && orderedSessionIds[0] === activeSessionId) {
      selectedIndex = direction === 'next' ? 1 : orderedSessionIds.length - 1
    } else {
      selectedIndex = direction === 'next' ? 0 : orderedSessionIds.length - 1
    }
    return {
      open: true,
      sessionIds: [...orderedSessionIds],
      selectedIndex,
    }
  }

  if (state.sessionIds.length === 0) return CLOSED_SESSION_SWITCHER
  const len = state.sessionIds.length
  const delta = direction === 'next' ? 1 : -1
  return {
    ...state,
    selectedIndex: (state.selectedIndex + delta + len) % len,
  }
}

export function moveSessionSwitcherIndex(
  state: SessionSwitcherState,
  target: 'next' | 'prev' | 'first' | 'last' | number
): SessionSwitcherState {
  if (!state.open || state.sessionIds.length === 0) return state
  const len = state.sessionIds.length
  let nextIndex: number
  if (target === 'next') {
    nextIndex = (state.selectedIndex + 1) % len
  } else if (target === 'prev') {
    nextIndex = (state.selectedIndex - 1 + len) % len
  } else if (target === 'first') {
    nextIndex = 0
  } else if (target === 'last') {
    nextIndex = len - 1
  } else {
    nextIndex = Math.max(0, Math.min(len - 1, target))
  }
  if (nextIndex === state.selectedIndex) return state
  return {
    ...state,
    selectedIndex: nextIndex,
  }
}

export function getSelectedSwitcherSessionId(state: SessionSwitcherState): string | null {
  if (!state.open) return null
  return state.sessionIds[state.selectedIndex] ?? null
}

export function isCtrlTabEvent(e: {
  key: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  isComposing?: boolean
}): boolean {
  return !e.isComposing && e.key === 'Tab' && e.ctrlKey && !e.altKey && !e.metaKey
}

export function isFocusComposerShortcutEvent(e: {
  key: string
  code?: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey?: boolean
  isComposing?: boolean
}): boolean {
  if (e.isComposing || !e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return false
  return e.key.toLowerCase() === 'l' || e.code === 'KeyL'
}

export function isNewSessionShortcutEvent(e: {
  key: string
  code?: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey?: boolean
  isComposing?: boolean
}): boolean {
  if (e.isComposing || !e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return false
  return e.key.toLowerCase() === 'n' || e.code === 'KeyN'
}

export function isAddAgentTabShortcutEvent(e: {
  key: string
  code?: string
  ctrlKey: boolean
  altKey: boolean
  metaKey: boolean
  shiftKey?: boolean
  isComposing?: boolean
}): boolean {
  if (e.isComposing || !e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return false
  return e.key.toLowerCase() === 'a' || e.code === 'KeyA'
}
