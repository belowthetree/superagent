import type {
  AgentSessionDetail,
  AgentSessionOlderMessagesResult,
  AgentSessionViewPagination,
} from '@superagent/shared'
import { computeConversationEntryRanges } from './conversation-model'

export const CONVERSATION_BOTTOM_THRESHOLD_PX = 48
export const MAX_SAVED_SESSION_SCROLL_STATES = 64
export const RESTORE_SETTLE_WINDOW_MS = 600
export const INITIAL_VISIBLE_ENTRIES = 6
export const LOAD_EARLIER_BATCH_SIZE = 10
export const PREPEND_TRIGGER_TOP_PX = 120
export const BUTTON_LOAD_PEEK_MAX_PX = 180
export const BUTTON_LOAD_PEEK_RATIO = 0.25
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

export function mergeSessionViewWithCachedOlder(input: {
  cachedDetail?: AgentSessionDetail | null
  cachedPagination?: AgentSessionViewPagination | null
  incomingDetail: AgentSessionDetail
  incomingPagination?: AgentSessionViewPagination
}): { detail: AgentSessionDetail; pagination?: AgentSessionViewPagination } {
  const { cachedDetail, incomingDetail, incomingPagination } = input
  if (
    !incomingPagination?.hasOlder ||
    !cachedDetail ||
    cachedDetail.id !== incomingDetail.id ||
    cachedDetail.messages.length === 0 ||
    incomingDetail.messages.length === 0
  ) {
    return { detail: incomingDetail, pagination: incomingPagination }
  }
  const firstIncomingId = incomingDetail.messages[0].id
  const overlapIdx = cachedDetail.messages.findIndex((m) => m.id === firstIncomingId)
  if (overlapIdx <= 0) {
    return { detail: incomingDetail, pagination: incomingPagination }
  }
  const preservedPrefix = cachedDetail.messages.slice(0, overlapIdx)
  const preservedEntries = computeConversationEntryRanges(preservedPrefix).length
  if (preservedEntries <= 0 || preservedEntries > incomingPagination.olderEntryCount) {
    return { detail: incomingDetail, pagination: incomingPagination }
  }
  const mergedMessages = [...preservedPrefix, ...incomingDetail.messages]
  const olderEntryCount = incomingPagination.olderEntryCount - preservedEntries
  return {
    detail: {
      ...incomingDetail,
      messages: mergedMessages,
    },
    pagination: {
      ...incomingPagination,
      loadedEntryCount: incomingPagination.loadedEntryCount + preservedEntries,
      olderEntryCount,
      hasOlder: olderEntryCount > 0,
      oldestMessageId: mergedMessages[0]?.id ?? null,
    },
  }
}

export function prependOlderMessagesToSession(
  currentDetail: AgentSessionDetail,
  olderResult: AgentSessionOlderMessagesResult
): { detail: AgentSessionDetail; pagination: AgentSessionViewPagination } {
  const existingIds = new Set(currentDetail.messages.map((m) => m.id))
  const uniqueOlder = olderResult.messages.filter((m) => !existingIds.has(m.id))
  const mergedMessages =
    uniqueOlder.length > 0 ? [...uniqueOlder, ...currentDetail.messages] : currentDetail.messages
  return {
    detail:
      uniqueOlder.length > 0
        ? { ...currentDetail, messages: mergedMessages }
        : currentDetail,
    pagination: {
      totalEntryCount: olderResult.totalEntryCount,
      loadedEntryCount: Math.max(0, olderResult.totalEntryCount - olderResult.olderEntryCount),
      olderEntryCount: olderResult.olderEntryCount,
      hasOlder: olderResult.hasOlder,
      oldestMessageId: mergedMessages[0]?.id ?? olderResult.oldestMessageId,
    },
  }
}

export function shouldTriggerScrollPrepend(input: {
  hasEarlier: boolean
  isLoadingOrPrepending: boolean
  isRestoring: boolean
  scrollTop: number
  prevScrollTop: number
  triggerTopPx?: number
}): boolean {
  const threshold = input.triggerTopPx ?? PREPEND_TRIGGER_TOP_PX
  return (
    input.hasEarlier &&
    !input.isLoadingOrPrepending &&
    !input.isRestoring &&
    input.scrollTop <= threshold &&
    input.scrollTop < input.prevScrollTop
  )
}

export function shouldTriggerWheelPrepend(input: {
  hasEarlier: boolean
  isLoadingOrPrepending: boolean
  deltaY: number
  scrollTop: number
  topTolerancePx?: number
}): boolean {
  const tolerance = input.topTolerancePx ?? 2
  return (
    input.hasEarlier &&
    !input.isLoadingOrPrepending &&
    input.deltaY < 0 &&
    input.scrollTop <= tolerance
  )
}

export function computePostPrependScrollTop(input: {
  prevScrollTop: number
  currentScrollTop?: number
  prevScrollHeight: number
  nextScrollHeight: number
  clientHeight: number
  prevAnchorOffsetPx?: number | null
  nextAnchorOffsetPx?: number | null
  source: 'scroll' | 'wheel' | 'button'
}): number {
  const maxScrollTop = Math.max(0, input.nextScrollHeight - input.clientHeight)
  const liveScrollTop = input.currentScrollTop ?? input.prevScrollTop
  const hasAnchorPair =
    typeof input.prevAnchorOffsetPx === 'number' &&
    Number.isFinite(input.prevAnchorOffsetPx) &&
    typeof input.nextAnchorOffsetPx === 'number' &&
    Number.isFinite(input.nextAnchorOffsetPx)
  const anchorScrollTop = hasAnchorPair
    ? liveScrollTop + (input.nextAnchorOffsetPx! - input.prevAnchorOffsetPx!)
    : input.prevScrollTop + Math.max(0, input.nextScrollHeight - input.prevScrollHeight)
  const clampedAnchor = Math.max(0, Math.min(maxScrollTop, anchorScrollTop))
  if (input.source === 'button' && clampedAnchor > 0) {
    const peek = Math.min(
      BUTTON_LOAD_PEEK_MAX_PX,
      Math.round(input.clientHeight * BUTTON_LOAD_PEEK_RATIO)
    )
    const revealedAbove = Math.max(0, anchorScrollTop - clampedAnchor)
    if (revealedAbove < peek) {
      return Math.max(0, clampedAnchor - (peek - revealedAbove))
    }
  }
  return clampedAnchor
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
