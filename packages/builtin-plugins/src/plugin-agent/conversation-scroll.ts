import type { AgentSessionDetail } from '@superagent/shared'

export const CONVERSATION_BOTTOM_THRESHOLD_PX = 48
export const MAX_SAVED_SESSION_SCROLL_STATES = 64
export const RESTORE_SETTLE_WINDOW_MS = 600
export const INITIAL_VISIBLE_ENTRIES = 16
export const LOAD_EARLIER_BATCH_SIZE = 16
export const PREPEND_TRIGGER_TOP_PX = 320
export const MAX_KEEP_ALIVE_SESSIONS = 6
export const MAX_CACHED_SESSION_DETAILS = 8

export interface ScrollContainerMetrics {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}

export interface EntryViewportRect {
  id: string
  top: number
  bottom: number
}

export interface SessionScrollSnapshot {
  pinnedToBottom: boolean
  scrollTop: number
  distanceFromBottom: number
  anchorEntryId?: string
  anchorOffsetPx?: number
}

export interface KeepAliveSessionPool {
  mountedIds: string[]
  lruOrder: string[]
}

export function isNearBottom(
  metrics: ScrollContainerMetrics,
  threshold = CONVERSATION_BOTTOM_THRESHOLD_PX
): boolean {
  const distance = Math.max(0, metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight)
  return distance <= threshold
}

export function captureSessionScrollSnapshot(
  metrics: ScrollContainerMetrics,
  containerTop: number,
  entries: readonly EntryViewportRect[]
): SessionScrollSnapshot {
  const distanceFromBottom = Math.max(
    0,
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight
  )
  const pinnedToBottom = distanceFromBottom <= CONVERSATION_BOTTOM_THRESHOLD_PX
  let anchorEntryId: string | undefined
  let anchorOffsetPx: number | undefined

  if (!pinnedToBottom && entries.length > 0) {
    const anchor = entries.find((entry) => entry.bottom > containerTop + 4) ?? entries[0]
    anchorEntryId = anchor.id
    anchorOffsetPx = anchor.top - containerTop
  }

  return {
    pinnedToBottom,
    scrollTop: Math.max(0, metrics.scrollTop),
    distanceFromBottom,
    ...(anchorEntryId !== undefined ? { anchorEntryId, anchorOffsetPx } : {}),
  }
}

export function computeRestoredScrollTop(
  snapshot: SessionScrollSnapshot | undefined,
  metrics: ScrollContainerMetrics,
  anchorCurrentOffsetPx?: number | null
): { targetScrollTop: number; pinnedToBottom: boolean } {
  const maxScrollTop = Math.max(0, metrics.scrollHeight - metrics.clientHeight)
  if (!snapshot || snapshot.pinnedToBottom) {
    return { targetScrollTop: maxScrollTop, pinnedToBottom: true }
  }

  let rawTarget = snapshot.scrollTop
  if (
    snapshot.anchorEntryId &&
    typeof anchorCurrentOffsetPx === 'number' &&
    Number.isFinite(anchorCurrentOffsetPx) &&
    typeof snapshot.anchorOffsetPx === 'number' &&
    Number.isFinite(snapshot.anchorOffsetPx)
  ) {
    rawTarget = metrics.scrollTop + (anchorCurrentOffsetPx - snapshot.anchorOffsetPx)
  }

  const targetScrollTop = Math.max(0, Math.min(maxScrollTop, rawTarget))
  const pinnedToBottom = maxScrollTop - targetScrollTop <= CONVERSATION_BOTTOM_THRESHOLD_PX
  return { targetScrollTop, pinnedToBottom }
}

export function saveSessionScrollSnapshot(
  store: Map<string, SessionScrollSnapshot>,
  sessionId: string,
  snapshot: SessionScrollSnapshot,
  maxEntries = MAX_SAVED_SESSION_SCROLL_STATES
): void {
  if (store.has(sessionId)) {
    store.delete(sessionId)
  }
  store.set(sessionId, snapshot)
  while (store.size > maxEntries) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

export function shouldIgnoreProgrammaticScrollEvent(
  actualScrollTop: number,
  expectedScrollTop: number | null,
  tolerancePx = 2
): boolean {
  return expectedScrollTop !== null && Math.abs(actualScrollTop - expectedScrollTop) <= tolerancePx
}

export function computeInitialVisibleStartIndex(
  entries: readonly { id: string }[],
  snapshot?: SessionScrollSnapshot,
  initialCount = INITIAL_VISIBLE_ENTRIES
): number {
  if (entries.length <= initialCount) return 0
  if (snapshot && !snapshot.pinnedToBottom && snapshot.anchorEntryId) {
    const anchorIdx = entries.findIndex((e) => e.id === snapshot.anchorEntryId)
    if (anchorIdx >= 0) {
      return Math.max(0, Math.min(entries.length - initialCount, anchorIdx - 4))
    }
  }
  return Math.max(0, entries.length - initialCount)
}

export function computeExpandedVisibleStartIndex(
  currentStart: number,
  batchSize = LOAD_EARLIER_BATCH_SIZE
): number {
  return Math.max(0, currentStart - batchSize)
}

export function touchKeepAliveSessionPool(
  pool: KeepAliveSessionPool,
  nextActiveId: string | null | undefined,
  maxMounted = MAX_KEEP_ALIVE_SESSIONS
): KeepAliveSessionPool {
  if (!nextActiveId) return pool
  const alreadyMounted = pool.mountedIds.includes(nextActiveId)
  const lruWithout = pool.lruOrder.filter((id) => id !== nextActiveId)
  const nextLru = [...lruWithout, nextActiveId]
  if (alreadyMounted) {
    if (
      nextLru.length === pool.lruOrder.length &&
      nextLru.every((id, i) => id === pool.lruOrder[i])
    ) {
      return pool
    }
    return {
      mountedIds: pool.mountedIds,
      lruOrder: nextLru,
    }
  }
  const nextMounted = [...pool.mountedIds, nextActiveId]
  while (nextMounted.length > maxMounted && nextLru.length > 0) {
    const victimIdx = nextLru.findIndex((id) => id !== nextActiveId && nextMounted.includes(id))
    if (victimIdx < 0) break
    const [victim] = nextLru.splice(victimIdx, 1)
    const mIdx = nextMounted.indexOf(victim)
    if (mIdx >= 0) nextMounted.splice(mIdx, 1)
  }
  return {
    mountedIds: nextMounted,
    lruOrder: nextLru,
  }
}

export function removeFromKeepAliveSessionPool(
  pool: KeepAliveSessionPool,
  idsToRemove: ReadonlySet<string>
): KeepAliveSessionPool {
  if (idsToRemove.size === 0) return pool
  const nextMounted = pool.mountedIds.filter((id) => !idsToRemove.has(id))
  const nextLru = pool.lruOrder.filter((id) => !idsToRemove.has(id))
  if (
    nextMounted.length === pool.mountedIds.length &&
    nextLru.length === pool.lruOrder.length
  ) {
    return pool
  }
  return { mountedIds: nextMounted, lruOrder: nextLru }
}

export function isSessionDetailEquivalent(
  a: AgentSessionDetail | null | undefined,
  b: AgentSessionDetail | null | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.id !== b.id ||
    a.updatedAt !== b.updatedAt ||
    a.messages.length !== b.messages.length ||
    a.title !== b.title ||
    a.tabLabel !== b.tabLabel ||
    a.groupId !== b.groupId ||
    a.groupTitle !== b.groupTitle ||
    a.tabOrder !== b.tabOrder ||
    a.unread !== b.unread ||
    a.archived !== b.archived ||
    a.tabArchived !== b.tabArchived ||
    a.pinned !== b.pinned ||
    a.modeId !== b.modeId ||
    a.modelId !== b.modelId ||
    a.providerKind !== b.providerKind ||
    a.providerId !== b.providerId ||
    a.reasoningEffort !== b.reasoningEffort ||
    a.workspaceId !== b.workspaceId
  ) {
    return false
  }
  if (a.messages.length === 0) return true
  const aFirst = a.messages[0]
  const bFirst = b.messages[0]
  const aLast = a.messages[a.messages.length - 1]
  const bLast = b.messages[b.messages.length - 1]
  return (
    aFirst.id === bFirst.id &&
    aFirst.kind === bFirst.kind &&
    aFirst.content === bFirst.content &&
    (aFirst.blocks?.length ?? 0) === (bFirst.blocks?.length ?? 0) &&
    (aFirst.attachments?.length ?? 0) === (bFirst.attachments?.length ?? 0) &&
    aLast.id === bLast.id &&
    aLast.kind === bLast.kind &&
    aLast.content === bLast.content &&
    (aLast.blocks?.length ?? 0) === (bLast.blocks?.length ?? 0) &&
    (aLast.attachments?.length ?? 0) === (bLast.attachments?.length ?? 0)
  )
}
