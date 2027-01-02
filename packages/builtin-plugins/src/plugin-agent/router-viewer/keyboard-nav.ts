import type { DeckPagerSide, RouterViewerDetail, RouterViewerSessionSummary } from '@superagent/shared'
import type { RouterTreeItemLike, RouterTreeNode } from '../router-tree'

export type ViewerFocusZone = 'routers' | 'lanes'
export type ViewerLaneId = 'hook' | 'working' | 'progress'
export type WorkingSessionFilterMode = 'working' | 'all'

export const MAX_VISIBLE_VIEWER_SESSIONS = 12
export const MAX_VISIBLE_VIEWER_DISPATCHES = 6

export function isWorkingViewerSession(ses: Pick<RouterViewerSessionSummary, 'status'>): boolean {
  return ses.status === 'running' || ses.status === 'waiting-approval' || ses.status === 'queued'
}

export function resolveWorkingSessionFilter(
  sessions: readonly (Pick<RouterViewerSessionSummary, 'status'> & { tabArchived?: boolean })[],
  manualOverride: WorkingSessionFilterMode | null
): WorkingSessionFilterMode {
  if (manualOverride !== null) return manualOverride
  return sessions.some((s) => !s.tabArchived && isWorkingViewerSession(s)) ? 'working' : 'all'
}

export function filterViewerSessions<
  T extends Pick<RouterViewerSessionSummary, 'status'> & { tabArchived?: boolean },
>(
  sessions: readonly T[],
  mode: WorkingSessionFilterMode
): T[] {
  const nonArchived = sessions.filter((s) => !s.tabArchived)
  return mode === 'working' ? nonArchived.filter(isWorkingViewerSession) : nonArchived
}

export interface ViewerCursorItem {
  key: string
  lane: ViewerLaneId
  kind:
    | 'hook'
    | 'child-router'
    | 'workspace'
    | 'session'
    | 'dispatch'
    | 'trigger'
    | 'progress-item'
    | 'progress-group'
  id: string
  triggerId?: string
  itemId?: string
}

export type ViewerRouterNavNode =
  | {
      kind: 'router'
      routerId: string
      parentId?: string
      isArchived?: boolean
      hasChildren?: boolean
    }
  | {
      kind: 'archived-group'
      parentId: string
      childIds: string[]
    }

export interface RouterViewerNavState {
  zone: ViewerFocusZone
  selectedRouterId: string | null
  activeItemKey: string | null
  expandedKeys: string[]
  expandedRouterIds?: string[]
  expandedArchivedParentIds?: string[]
  focusedArchivedGroupParentId?: string | null
  drawerItem: {
    key: string
    kind: 'progress-item' | 'hook' | 'trigger'
    triggerId?: string
    itemId?: string
  } | null
}

export type RouterViewerNavEffect =
  | { type: 'none' }
  | { type: 'exit-to-home' }
  | { type: 'open-router-session'; routerId: string }
  | { type: 'open-session'; sessionId: string }
  | { type: 'select-router'; routerId: string }
  | { type: 'toggle-hook'; hookId: string }
  | { type: 'fetch-item-detail'; triggerId: string; itemId: string }
  | { type: 'refresh' }

export function buildVisibleRouterNodes<T extends RouterTreeItemLike>(
  tree: readonly RouterTreeNode<T>[],
  expandedRouterIds: readonly string[],
  expandedArchivedParentIds: readonly string[]
): ViewerRouterNavNode[] {
  const expanded = new Set(expandedRouterIds)
  const expandedArchived = new Set(expandedArchivedParentIds)
  const nodes: ViewerRouterNavNode[] = []
  for (const node of tree) {
    const hasChildren = node.activeChildren.length > 0 || node.archivedChildren.length > 0
    nodes.push({
      kind: 'router',
      routerId: node.router.id,
      hasChildren,
    })
    if (hasChildren && expanded.has(node.router.id)) {
      for (const child of node.activeChildren) {
        nodes.push({
          kind: 'router',
          routerId: child.id,
          parentId: node.router.id,
          isArchived: false,
        })
      }
      if (node.archivedChildren.length > 0) {
        const childIds = node.archivedChildren.map((c) => c.id)
        nodes.push({
          kind: 'archived-group',
          parentId: node.router.id,
          childIds,
        })
        if (expandedArchived.has(node.router.id)) {
          for (const child of node.archivedChildren) {
            nodes.push({
              kind: 'router',
              routerId: child.id,
              parentId: node.router.id,
              isArchived: true,
            })
          }
        }
      }
    }
  }
  return nodes
}

export function collapseRouterNodeInNav(
  state: RouterViewerNavState,
  parentId: string,
  childIds: readonly string[]
): RouterViewerNavState {
  const nextExpanded = (state.expandedRouterIds ?? []).filter((id) => id !== parentId)
  const childSelected = Boolean(state.selectedRouterId && childIds.includes(state.selectedRouterId))
  const archivedGroupFocused = state.focusedArchivedGroupParentId === parentId
  return {
    ...state,
    expandedRouterIds: nextExpanded,
    ...(childSelected || archivedGroupFocused
      ? {
          selectedRouterId: parentId,
          focusedArchivedGroupParentId: null,
          activeItemKey: null,
          drawerItem: null,
        }
      : {}),
  }
}

export interface RouterViewerNavResult {
  state: RouterViewerNavState
  effect: RouterViewerNavEffect
  handled: boolean
}

export interface ViewerKeyInput {
  key: string
  shiftKey?: boolean
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as { tagName?: string; isContentEditable?: boolean }
  if (el.isContentEditable) return true
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

export function buildViewerCursorItems(
  detail: RouterViewerDetail | null,
  options?: { sessionFilter?: WorkingSessionFilterMode; expandedKeys?: readonly string[] }
): ViewerCursorItem[] {
  if (!detail) return []
  const sessionFilter = options?.sessionFilter ?? 'all'
  const expandedKeys = options?.expandedKeys ?? []
  const items: ViewerCursorItem[] = []

  // Lane 1: Hook
  for (const h of detail.hooks) {
    items.push({
      key: `hook:${h.id}`,
      lane: 'hook',
      kind: 'hook',
      id: h.id,
    })
  }

  // Lane 2: Working Agent
  for (const child of detail.childRouters ?? []) {
    items.push({
      key: `child-router:${child.id}`,
      lane: 'working',
      kind: 'child-router',
      id: child.id,
    })
  }
  for (const ws of detail.workspaces) {
    items.push({
      key: `workspace:${ws.id}`,
      lane: 'working',
      kind: 'workspace',
      id: ws.id,
    })
  }
  for (const ses of filterViewerSessions(detail.sessions, sessionFilter).slice(0, MAX_VISIBLE_VIEWER_SESSIONS)) {
    items.push({
      key: `session:${ses.id}`,
      lane: 'working',
      kind: 'session',
      id: ses.id,
    })
  }
  for (const disp of detail.dispatches.slice(0, MAX_VISIBLE_VIEWER_DISPATCHES)) {
    items.push({
      key: `dispatch:${disp.dispatchId}`,
      lane: 'working',
      kind: 'dispatch',
      id: disp.dispatchId,
    })
  }

  // Lane 3: Progress
  for (const trg of detail.triggers) {
    items.push({
      key: `trigger:${trg.config.id}`,
      lane: 'progress',
      kind: 'trigger',
      id: trg.config.id,
      triggerId: trg.config.id,
    })
    const snapItems = trg.snapshot?.items ?? []
    const activeItems = snapItems.filter((pit) => pit.group !== 'finished')
    const finishedItems = snapItems.filter((pit) => pit.group === 'finished')
    for (const pit of activeItems) {
      items.push({
        key: `progress:${trg.config.id}:${pit.id}`,
        lane: 'progress',
        kind: 'progress-item',
        id: pit.id,
        triggerId: trg.config.id,
        itemId: pit.id,
      })
    }
    if (finishedItems.length > 0) {
      const groupKey = `progress-finished:${trg.config.id}`
      items.push({
        key: groupKey,
        lane: 'progress',
        kind: 'progress-group',
        id: 'finished',
        triggerId: trg.config.id,
      })
      if (expandedKeys.includes(groupKey)) {
        for (const pit of finishedItems) {
          items.push({
            key: `progress:${trg.config.id}:${pit.id}`,
            lane: 'progress',
            kind: 'progress-item',
            id: pit.id,
            triggerId: trg.config.id,
            itemId: pit.id,
          })
        }
      }
    }
  }

  return items
}

function moveInList<T>(list: readonly T[], currentIdx: number, delta: number): number {
  if (list.length === 0) return -1
  if (currentIdx < 0) return delta > 0 ? 0 : list.length - 1
  const next = currentIdx + delta
  if (next < 0) return 0
  if (next >= list.length) return list.length - 1
  return next
}

function toggleKey(keys: string[], key: string): string[] {
  return keys.includes(key) ? keys.filter((k) => k !== key) : [...keys, key]
}

export function reduceRouterViewerNav(
  state: RouterViewerNavState,
  event: ViewerKeyInput,
  ctx: {
    pagerSide: DeckPagerSide
    routerIds: readonly string[]
    items: readonly ViewerCursorItem[]
    visibleRouterNodes?: readonly ViewerRouterNavNode[]
    routerParentById?: ReadonlyMap<string, string>
  }
): RouterViewerNavResult {
  // 绝不拦截系统修饰键组合（例如 Win+左/右/上/下/D）
  if (event.metaKey || event.ctrlKey || event.altKey) {
    return { state, effect: { type: 'none' }, handled: false }
  }

  const key = event.key
  const intoLanesKey = ctx.pagerSide === 'left' ? 'ArrowRight' : 'ArrowLeft'
  const backToRoutersKey = ctx.pagerSide === 'left' ? 'ArrowLeft' : 'ArrowRight'

  if (key === 'r' || key === 'R') {
    return { state, effect: { type: 'refresh' }, handled: true }
  }

  if (state.zone === 'routers') {
    const navNodes: readonly ViewerRouterNavNode[] =
      ctx.visibleRouterNodes ??
      ctx.routerIds.map((routerId) => ({ kind: 'router' as const, routerId }))
    const curIdx = state.focusedArchivedGroupParentId
      ? navNodes.findIndex(
          (n) => n.kind === 'archived-group' && n.parentId === state.focusedArchivedGroupParentId
        )
      : state.selectedRouterId
        ? navNodes.findIndex((n) => n.kind === 'router' && n.routerId === state.selectedRouterId)
        : -1
    const focusedNode = curIdx >= 0 ? navNodes[curIdx] : null

    const applyNavNode = (node: ViewerRouterNavNode): RouterViewerNavState => {
      if (node.kind === 'archived-group') {
        return {
          ...state,
          selectedRouterId: node.parentId,
          focusedArchivedGroupParentId: node.parentId,
          activeItemKey: null,
          drawerItem: null,
        }
      }
      return {
        ...state,
        selectedRouterId: node.routerId,
        focusedArchivedGroupParentId: null,
        activeItemKey: null,
        drawerItem: null,
      }
    }

    if (key === 'ArrowDown' || key === 'j' || key === 'J') {
      if (navNodes.length === 0) return { state, effect: { type: 'none' }, handled: true }
      const nextIdx = moveInList(navNodes, curIdx, 1)
      return {
        state: applyNavNode(navNodes[nextIdx]),
        effect: { type: 'none' },
        handled: true,
      }
    }

    if (key === 'ArrowUp' || key === 'k' || key === 'K') {
      if (navNodes.length === 0) return { state, effect: { type: 'none' }, handled: true }
      const nextIdx = moveInList(navNodes, curIdx, -1)
      return {
        state: applyNavNode(navNodes[nextIdx]),
        effect: { type: 'none' },
        handled: true,
      }
    }

    if (
      focusedNode &&
      (key === ' ' || (key === 'Enter' && focusedNode.kind === 'archived-group'))
    ) {
      if (focusedNode.kind === 'archived-group') {
        const curArch = state.expandedArchivedParentIds ?? []
        const isOpen = curArch.includes(focusedNode.parentId)
        if (isOpen) {
          const childSelected = Boolean(
            state.selectedRouterId && focusedNode.childIds.includes(state.selectedRouterId)
          )
          return {
            state: {
              ...state,
              expandedArchivedParentIds: curArch.filter((id) => id !== focusedNode.parentId),
              ...(childSelected ? { selectedRouterId: focusedNode.parentId } : {}),
            },
            effect: { type: 'none' },
            handled: true,
          }
        }
        return {
          state: {
            ...state,
            expandedArchivedParentIds: [...curArch, focusedNode.parentId],
          },
          effect: { type: 'none' },
          handled: true,
        }
      }
      if (focusedNode.kind === 'router' && focusedNode.hasChildren) {
        const curExp = state.expandedRouterIds ?? []
        const isOpen = curExp.includes(focusedNode.routerId)
        if (isOpen) {
          const childIds: string[] = []
          for (const n of navNodes) {
            if (n.kind === 'router' && n.parentId === focusedNode.routerId) {
              childIds.push(n.routerId)
            } else if (n.kind === 'archived-group' && n.parentId === focusedNode.routerId) {
              childIds.push(...n.childIds)
            }
          }
          if (ctx.routerParentById) {
            for (const [cid, pid] of ctx.routerParentById.entries()) {
              if (pid === focusedNode.routerId && !childIds.includes(cid)) childIds.push(cid)
            }
          }
          return {
            state: collapseRouterNodeInNav(state, focusedNode.routerId, childIds),
            effect: { type: 'none' },
            handled: true,
          }
        }
        return {
          state: {
            ...state,
            expandedRouterIds: [...curExp, focusedNode.routerId],
          },
          effect: { type: 'none' },
          handled: true,
        }
      }
      return { state, effect: { type: 'none' }, handled: true }
    }

    if (key === intoLanesKey || key === 'Enter' || key === 'Tab') {
      const hasCurrent =
        state.activeItemKey && ctx.items.some((it) => it.key === state.activeItemKey)
      const nextActiveKey = hasCurrent ? state.activeItemKey : (ctx.items[0]?.key ?? null)
      return {
        state: {
          ...state,
          zone: 'lanes',
          activeItemKey: nextActiveKey,
        },
        effect: { type: 'none' },
        handled: true,
      }
    }

    if (key === 'o' || key === 'O') {
      if (focusedNode?.kind === 'archived-group' || !state.selectedRouterId) {
        return { state, effect: { type: 'none' }, handled: true }
      }
      return {
        state,
        effect: { type: 'open-router-session', routerId: state.selectedRouterId },
        handled: true,
      }
    }

    if (key === 'Escape') {
      return { state, effect: { type: 'exit-to-home' }, handled: true }
    }

    return { state, effect: { type: 'none' }, handled: false }
  }

  // zone === 'lanes'
  const items = ctx.items
  const curIdx = state.activeItemKey
    ? items.findIndex((it) => it.key === state.activeItemKey)
    : -1

  if (key === 'ArrowDown' || key === 'j' || key === 'J') {
    if (items.length === 0) return { state, effect: { type: 'none' }, handled: true }
    const nextIdx = moveInList(items, curIdx, 1)
    return {
      state: { ...state, activeItemKey: items[nextIdx].key },
      effect: { type: 'none' },
      handled: true,
    }
  }

  if (key === 'ArrowUp' || key === 'k' || key === 'K') {
    if (items.length === 0) return { state, effect: { type: 'none' }, handled: true }
    const nextIdx = moveInList(items, curIdx, -1)
    return {
      state: { ...state, activeItemKey: items[nextIdx].key },
      effect: { type: 'none' },
      handled: true,
    }
  }

  if (key === '1' || key === '2' || key === '3') {
    const targetLane: ViewerLaneId =
      key === '1' ? 'hook' : key === '2' ? 'working' : 'progress'
    const first = items.find((it) => it.lane === targetLane)
    if (!first) return { state, effect: { type: 'none' }, handled: true }
    return {
      state: { ...state, activeItemKey: first.key },
      effect: { type: 'none' },
      handled: true,
    }
  }

  if (key === 'Tab') {
    const laneOrder: ViewerLaneId[] = ['hook', 'working', 'progress']
    const curLane = curIdx >= 0 ? items[curIdx].lane : 'hook'
    const step = event.shiftKey ? -1 : 1
    const startIdx = laneOrder.indexOf(curLane)
    for (let i = 1; i <= laneOrder.length; i += 1) {
      const candidateLane =
        laneOrder[(startIdx + i * step + laneOrder.length) % laneOrder.length]
      const target = items.find((it) => it.lane === candidateLane)
      if (target) {
        return {
          state: { ...state, activeItemKey: target.key },
          effect: { type: 'none' },
          handled: true,
        }
      }
    }
    return { state, effect: { type: 'none' }, handled: true }
  }

  if (key === backToRoutersKey) {
    if (state.drawerItem) {
      const targetKey = state.drawerItem.key
      return {
        state: {
          ...state,
          expandedKeys: state.expandedKeys.filter((k) => k !== targetKey),
          drawerItem: null,
        },
        effect: { type: 'none' },
        handled: true,
      }
    }
    if (state.activeItemKey && state.expandedKeys.includes(state.activeItemKey)) {
      const targetKey = state.activeItemKey
      return {
        state: {
          ...state,
          expandedKeys: state.expandedKeys.filter((k) => k !== targetKey),
        },
        effect: { type: 'none' },
        handled: true,
      }
    }
    return {
      state: { ...state, zone: 'routers' },
      effect: { type: 'none' },
      handled: true,
    }
  }

  if (key === 'Escape') {
    if (state.drawerItem) {
      const targetKey = state.drawerItem.key
      return {
        state: {
          ...state,
          expandedKeys: state.expandedKeys.filter((k) => k !== targetKey),
          drawerItem: null,
        },
        effect: { type: 'none' },
        handled: true,
      }
    }
    if (state.activeItemKey && state.expandedKeys.includes(state.activeItemKey)) {
      const targetKey = state.activeItemKey
      return {
        state: {
          ...state,
          expandedKeys: state.expandedKeys.filter((k) => k !== targetKey),
        },
        effect: { type: 'none' },
        handled: true,
      }
    }
    return {
      state: { ...state, zone: 'routers' },
      effect: { type: 'none' },
      handled: true,
    }
  }

  if (key === 'Enter' || key === ' ') {
    const active = curIdx >= 0 ? items[curIdx] : null
    if (!active) return { state, effect: { type: 'none' }, handled: true }

    if (active.kind === 'hook') {
      return {
        state,
        effect: { type: 'toggle-hook', hookId: active.id },
        handled: true,
      }
    }

    if (active.kind === 'session') {
      return {
        state,
        effect: { type: 'open-session', sessionId: active.id },
        handled: true,
      }
    }

    if (active.kind === 'child-router') {
      return {
        state,
        effect: { type: 'select-router', routerId: active.id },
        handled: true,
      }
    }

    if (active.kind === 'progress-group') {
      const nextExpanded = toggleKey(state.expandedKeys, active.key)
      return {
        state: {
          ...state,
          expandedKeys: nextExpanded,
          drawerItem: state.drawerItem?.key === active.key ? null : state.drawerItem,
        },
        effect: { type: 'none' },
        handled: true,
      }
    }

    if (active.kind === 'trigger') {
      const nextExpanded = toggleKey(state.expandedKeys, active.key)
      const opening = nextExpanded.includes(active.key)
      return {
        state: {
          ...state,
          expandedKeys: nextExpanded,
          drawerItem: opening
            ? { key: active.key, kind: 'trigger', triggerId: active.triggerId }
            : state.drawerItem?.key === active.key
              ? null
              : state.drawerItem,
        },
        effect: { type: 'none' },
        handled: true,
      }
    }

    if (active.kind === 'progress-item' && active.triggerId && active.itemId) {
      const nextExpanded = toggleKey(state.expandedKeys, active.key)
      const opening = nextExpanded.includes(active.key)
      return {
        state: {
          ...state,
          expandedKeys: nextExpanded,
          drawerItem: opening
            ? {
                key: active.key,
                kind: 'progress-item',
                triggerId: active.triggerId,
                itemId: active.itemId,
              }
            : state.drawerItem?.key === active.key
              ? null
              : state.drawerItem,
        },
        effect: opening
          ? { type: 'fetch-item-detail', triggerId: active.triggerId, itemId: active.itemId }
          : { type: 'none' },
        handled: true,
      }
    }

    return { state, effect: { type: 'none' }, handled: true }
  }

  return { state, effect: { type: 'none' }, handled: false }
}
