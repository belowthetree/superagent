import { DEFAULT_SEARCH_ROUTER_ID, type AgentSessionMeta } from '@superagent/shared'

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
}

export function buildRecentSwitchableSessions(
  opts: BuildRecentSessionsOptions
): AgentSessionMeta[] {
  const { sessions, activeSessionId, primarySearchRouterSessionId, visitTimes } = opts

  const routerSessions = sessions.filter((s) => !s.archived && s.sessionKind === 'router')
  const primaryRouter =
    (primarySearchRouterSessionId
      ? routerSessions.find((s) => s.id === primarySearchRouterSessionId)
      : undefined) ??
    routerSessions.find((s) => s.routerId === DEFAULT_SEARCH_ROUTER_ID) ??
    null
  const primaryRouterId = primaryRouter?.id ?? null

  const eligible = sessions.filter((s) => {
    if (s.archived) return false
    if (s.sessionKind !== 'router') return true
    if (primaryRouterId && s.id === primaryRouterId) return true
    if (activeSessionId && s.id === activeSessionId) return true
    return false
  })

  return [...eligible].sort((a, b) => {
    if (activeSessionId) {
      const aActive = a.id === activeSessionId
      const bActive = b.id === activeSessionId
      if (aActive !== bActive) return aActive ? -1 : 1
    }
    const aRecency = Math.max(a.updatedAt, visitTimes?.get(a.id) ?? 0)
    const bRecency = Math.max(b.updatedAt, visitTimes?.get(b.id) ?? 0)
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
