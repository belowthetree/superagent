import fs from 'node:fs'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DesktopNotificationSchema,
  NOTIFICATION_DEDUPE_UPDATE_LIMIT_PER_MIN,
  NOTIFICATION_DEFAULT_DURATION_MS,
  NOTIFICATION_DRAWER_WIDTH_DIP,
  NOTIFICATION_HISTORY_LIMIT,
  NOTIFICATION_HOVER_GRACE_MS,
  NOTIFICATION_MAX_DURATION_MS,
  NOTIFICATION_MIN_DURATION_MS,
  NOTIFICATION_PEEK_HEIGHT_DIP,
  NOTIFICATION_PEEK_WIDTH_DIP,
  NOTIFICATION_PERSISTENT_LIMIT,
  NOTIFICATION_RATE_LIMIT_PER_MIN,
  NOTIFICATION_SLOT_ID,
  SafeHttpUrlSchema,
  getHighestNotificationLevel,
  type DesktopNotification,
  type NotificationAction,
  type NotificationActionResult,
  type NotificationCenterState,
  type NotificationDisplayMode,
  type NotificationLevel,
  type NotificationNotifyInput,
  type NotificationNotifyResult,
  type WindowsToastSnapshotItem,
} from '@superagent/shared'
import { writeAtomic } from './config-patch'
import '../types'

interface PersistedNotificationsFile {
  version: 1
  active: DesktopNotification[]
  history: DesktopNotification[]
  dismissedWindowsNotifications?: Record<string, number>
  updatedAt: number
}

interface ActiveTimerState {
  timer: NodeJS.Timeout
  startedAt: number
  durationMs: number
  kind: 'transient' | 'expires'
}

const RATE_WINDOW_MS = 60_000
const INITIAL_DRAWER_HEIGHT_DIP = 112

function makeNotificationId(): string {
  return `ntf-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val))
}

function cloneNotification(n: DesktopNotification): DesktopNotification {
  return {
    ...n,
    actions: n.actions.map((a) => ({ ...a })),
  }
}

export interface NotificationCenterDeps {
  now?: () => number
}

export class NotificationCenterService extends Service {
  static readonly provide = 'notifications'
  static readonly inject = ['gateway', 'configPatch', 'edgeDock', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly deps: NotificationCenterDeps
  private readonly storePath: string

  private active: DesktopNotification[] = []
  private history: DesktopNotification[] = []
  private readonly dismissedWindowsNotifications = new Map<string, number>()
  private folded = false
  private historyOpen = false
  private manualOpen = false
  private hoverPaused = false
  private readonly timers = new Map<string, ActiveTimerState>()
  private readonly rateHits = new Map<string, number[]>()
  private readonly dedupeRateHits = new Map<string, number[]>()
  private persistDirty = false
  private persistInFlight: Promise<void> | null = null
  private disposed = false

  constructor(ctx: Context, deps: NotificationCenterDeps = {}) {
    super(ctx, 'notifications')
    this.ownerCtx = ctx
    this.deps = deps
    this.storePath = path.join(ctx.configPatch.userdataDir, 'notifications.json')

    const dirty = this.loadFromDiskSync()
    this.registerRpcs()
    this.registerEdgeDockSlot()
    if (dirty) {
      this.schedulePersist()
    }

    ctx.effect(() => () => {
      this.dispose()
    }, 'notifications:cleanup')
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private loadFromDiskSync(): boolean {
    const now = this.now()
    if (!fs.existsSync(this.storePath)) return false
    let dirty = false
    try {
      const raw = fs.readFileSync(this.storePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedNotificationsFile>
      const savedActive = Array.isArray(parsed.active) ? parsed.active : []
      const savedHistory = Array.isArray(parsed.history) ? parsed.history : []

      const restoredActive: DesktopNotification[] = []
      const restoredHistory: DesktopNotification[] = []

      for (const rawItem of savedActive) {
        const res = DesktopNotificationSchema.safeParse(rawItem)
        if (!res.success) {
          dirty = true
          continue
        }
        const item = res.data
        const notExpired = item.expiresAt === undefined || item.expiresAt > now
        if (item.displayMode === 'persistent' && item.status === 'active' && notExpired) {
          restoredActive.push({
            ...item,
            remainingMs: undefined,
          })
        } else {
          dirty = true
          restoredHistory.push({
            ...item,
            status: item.status === 'dismissed' ? 'dismissed' : 'expired',
            closedAt: item.closedAt ?? now,
            remainingMs: undefined,
          })
        }
      }

      for (const rawItem of savedHistory) {
        const res = DesktopNotificationSchema.safeParse(rawItem)
        if (!res.success) {
          dirty = true
          continue
        }
        const item = res.data
        restoredHistory.push({
          ...item,
          status: item.status === 'active' ? 'expired' : item.status,
          remainingMs: undefined,
        })
      }

      const seenHistory = new Set<string>()
      this.history = restoredHistory
        .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt))
        .filter((item) => {
          if (seenHistory.has(item.id)) {
            dirty = true
            return false
          }
          seenHistory.add(item.id)
          return true
        })
      if (this.history.length > NOTIFICATION_HISTORY_LIMIT) {
        this.history = this.history.slice(0, NOTIFICATION_HISTORY_LIMIT)
        dirty = true
      }

      this.active = restoredActive
      this.sortActive()
      this.dismissedWindowsNotifications.clear()
      if (parsed.dismissedWindowsNotifications && typeof parsed.dismissedWindowsNotifications === 'object' && !Array.isArray(parsed.dismissedWindowsNotifications)) {
        for (const [winId, arrival] of Object.entries(parsed.dismissedWindowsNotifications)) {
          if (winId && typeof arrival === 'number' && Number.isFinite(arrival)) {
            this.dismissedWindowsNotifications.set(winId, arrival)
          }
        }
      }
      // Decision 2.A: 重启后保留未过期长期通知，默认折叠为顶部居中耳标
      this.folded = this.active.some((n) => n.displayMode === 'persistent')
      this.historyOpen = false

      for (const item of this.active) {
        this.scheduleTimerForItem(item, now)
      }
      return dirty
    } catch {
      this.active = []
      this.history = []
      return false
    }
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('notifications.getState', () => this.getState())
    gw.expose('notifications.dismiss', (id: string) => this.dismiss(id))
    gw.expose('notifications.dismissAll', (opts?: { includePersistent?: boolean }) =>
      this.dismissAll(opts)
    )
    gw.expose('notifications.clearHistory', () => this.clearHistory())
    gw.expose('notifications.setFolded', (folded: boolean) => this.setFolded(Boolean(folded)))
    gw.expose('notifications.setHoverPaused', (paused: boolean) =>
      this.setHoverPaused(Boolean(paused))
    )
    gw.expose('notifications.toggleDrawer', () => this.toggleDrawer())
    gw.expose('notifications.openHistory', () => this.openHistory())
    gw.expose('notifications.triggerAction', (notificationId: string, actionId: string) =>
      this.triggerAction(notificationId, actionId)
    )
  }

  private registerEdgeDockSlot(): void {
    const dockMeta = this.computeEdgeDockPresentation()
    this.ownerCtx.edgeDock.registerBuiltinSlot({
      slotId: NOTIFICATION_SLOT_ID,
      slotKind: 'builtin-notifications',
      config: {
        edge: 'top',
        width: NOTIFICATION_DRAWER_WIDTH_DIP,
        height: INITIAL_DRAWER_HEIGHT_DIP,
        peekWidth: NOTIFICATION_PEEK_WIDTH_DIP,
        peekHeight: NOTIFICATION_PEEK_HEIGHT_DIP,
        peekLabel: '通知中心',
        order: -100,
        hoverDelayMs: 110,
        hideDelayMs: 280,
        pinnable: false,
      },
      idleVisibility: dockMeta.idleVisibility,
      presentMode: dockMeta.presentMode,
      badge: dockMeta.badge ?? undefined,
      open: dockMeta.open,
      onUserCollapse: (reason, opts) => {
        this.handleUserCollapse(reason, opts)
      },
      onUserOpen: () => {
        this.handleUserOpen()
      },
    })
  }

  private sortActive(): void {
    this.active.sort((a, b) => {
      if (a.displayMode !== b.displayMode) {
        return a.displayMode === 'transient' ? -1 : 1
      }
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return b.createdAt - a.createdAt
    })
  }

  private clearTimer(id: string): void {
    const info = this.timers.get(id)
    if (info) {
      clearTimeout(info.timer)
      this.timers.delete(id)
    }
  }

  private scheduleTimerForItem(item: DesktopNotification, now = this.now()): void {
    this.clearTimer(item.id)
    if (item.displayMode === 'transient') {
      if (this.hoverPaused) return
      const delayMs = Math.max(0, Math.round(item.remainingMs ?? item.durationMs ?? NOTIFICATION_DEFAULT_DURATION_MS))
      const timer = setTimeout(() => {
        this.expireNotification(item.id)
      }, delayMs)
      timer.unref?.()
      this.timers.set(item.id, {
        timer,
        startedAt: now,
        durationMs: delayMs,
        kind: 'transient',
      })
      return
    }
    if (item.expiresAt !== undefined) {
      const delayMs = Math.max(0, Math.round(item.expiresAt - now))
      const timer = setTimeout(() => {
        this.expireNotification(item.id)
      }, delayMs)
      timer.unref?.()
      this.timers.set(item.id, {
        timer,
        startedAt: now,
        durationMs: delayMs,
        kind: 'expires',
      })
    }
  }

  private expireNotification(id: string): void {
    if (this.disposed) return
    const idx = this.active.findIndex((n) => n.id === id)
    if (idx < 0) return
    this.clearTimer(id)
    const [removed] = this.active.splice(idx, 1)
    if (!removed.ephemeral) {
      this.pushHistory({
        ...removed,
        status: 'expired',
        closedAt: this.now(),
        remainingMs: undefined,
      })
    }
    if (this.active.length === 0) {
      this.folded = false
      this.hoverPaused = false
      this.manualOpen = false
    }
    if (!removed.ephemeral) {
      this.schedulePersist()
    }
    this.syncEdgeDock()
    this.broadcastState()
  }

  private pushHistory(entry: DesktopNotification): void {
    this.history = [
      cloneNotification(entry),
      ...this.history.filter((h) => h.id !== entry.id),
    ].slice(0, NOTIFICATION_HISTORY_LIMIT)
  }

  private checkAndRecordRateLimit(routerId: string, now: number): boolean {
    const cutoff = now - RATE_WINDOW_MS
    const list = (this.rateHits.get(routerId) ?? []).filter((t) => t > cutoff)
    if (list.length >= NOTIFICATION_RATE_LIMIT_PER_MIN) {
      this.rateHits.set(routerId, list)
      return false
    }
    list.push(now)
    this.rateHits.set(routerId, list)
    return true
  }

  private checkAndRecordDedupeUpdateLimit(
    routerId: string,
    dedupeKey: string,
    now: number
  ): boolean {
    const cutoff = now - RATE_WINDOW_MS
    if (this.dedupeRateHits.size > 256) {
      for (const [k, hits] of this.dedupeRateHits) {
        const fresh = hits.filter((t) => t > cutoff)
        if (fresh.length === 0) this.dedupeRateHits.delete(k)
        else this.dedupeRateHits.set(k, fresh)
      }
    }
    const key = `${routerId}\0${dedupeKey}`
    const list = (this.dedupeRateHits.get(key) ?? []).filter((t) => t > cutoff)
    if (list.length >= NOTIFICATION_DEDUPE_UPDATE_LIMIT_PER_MIN) {
      this.dedupeRateHits.set(key, list)
      return false
    }
    list.push(now)
    this.dedupeRateHits.set(key, list)
    return true
  }

  private markActiveRead(): boolean {
    let dirty = false
    for (const n of this.active) {
      if (!n.read) {
        n.read = true
        if (!n.ephemeral) {
          dirty = true
        }
      }
    }
    return dirty
  }

  private clearHoverPauseOnClose(): void {
    if (!this.hoverPaused) return
    const now = this.now()
    this.hoverPaused = false
    for (const item of this.active) {
      if (item.displayMode !== 'transient') continue
      const delayMs = Math.max(
        NOTIFICATION_HOVER_GRACE_MS,
        Math.round(item.remainingMs ?? item.durationMs ?? NOTIFICATION_DEFAULT_DURATION_MS)
      )
      item.remainingMs = delayMs
      item.expiresAt = now + delayMs
      this.scheduleTimerForItem(item, now)
    }
  }

  private computeEdgeDockPresentation(): {
    open: boolean
    idleVisibility: 'peek' | 'hidden'
    presentMode: 'hover' | 'transient' | 'persistent'
    badge: { count: number; level: NotificationLevel } | null
  } {
    const hasActive = this.active.length > 0
    const persistentCount = this.active.filter((n) => n.displayMode === 'persistent').length
    const hasPersistent = persistentCount > 0
    const highestLevel = getHighestNotificationLevel(this.active)

    if (this.historyOpen) {
      return {
        open: true,
        idleVisibility: hasPersistent ? 'peek' : 'hidden',
        presentMode: hasPersistent && !this.folded ? 'persistent' : 'transient',
        badge: hasActive ? { count: this.active.length, level: highestLevel } : null,
      }
    }
    if (!hasActive) {
      if (this.manualOpen) {
        return {
          open: true,
          idleVisibility: 'hidden',
          presentMode: 'transient',
          badge: null,
        }
      }
      return {
        open: false,
        idleVisibility: 'hidden',
        presentMode: 'hover',
        badge: null,
      }
    }
    if (hasPersistent && this.folded) {
      return {
        open: false,
        idleVisibility: 'peek',
        presentMode: 'hover',
        badge: { count: persistentCount, level: highestLevel },
      }
    }
    if (hasPersistent && !this.folded) {
      return {
        open: true,
        idleVisibility: 'peek',
        presentMode: 'persistent',
        badge: { count: this.active.length, level: highestLevel },
      }
    }
    return {
      open: true,
      idleVisibility: 'hidden',
      presentMode: 'transient',
      badge: { count: this.active.length, level: highestLevel },
    }
  }

  private isDrawerOpen(): boolean {
    return this.computeEdgeDockPresentation().open
  }

  private syncEdgeDock(opts?: { immediate?: boolean }): void {
    if (this.disposed) return
    const next = this.computeEdgeDockPresentation()
    if (!next.open && this.hoverPaused) {
      this.clearHoverPauseOnClose()
    }
    this.ownerCtx.edgeDock.presentSlot(NOTIFICATION_SLOT_ID, {
      presentMode: next.presentMode,
      idleVisibility: next.idleVisibility,
      badge: next.badge,
      open: next.open,
      focus: false,
      immediate: opts?.immediate,
    })
  }

  private schedulePersist(): void {
    this.persistDirty = true
    if (this.persistInFlight) return
    const run = Promise.resolve()
      .then(() => this.drainPersistLoop())
      .finally(() => {
        if (this.persistInFlight === run) {
          this.persistInFlight = null
        }
        if (this.persistDirty) {
          this.schedulePersist()
        }
      })
    this.persistInFlight = run
  }

  private async drainPersistLoop(): Promise<void> {
    while (this.persistDirty) {
      this.persistDirty = false
      const dismissedMask: Record<string, number> = {}
      for (const [k, v] of this.dismissedWindowsNotifications) {
        dismissedMask[k] = v
      }
      const payload: PersistedNotificationsFile = {
        version: 1,
        active: this.active.filter((n) => !n.ephemeral && n.source !== 'windows').map(cloneNotification),
        history: this.history.filter((n) => n.source !== 'windows').slice(0, NOTIFICATION_HISTORY_LIMIT).map(cloneNotification),
        ...(Object.keys(dismissedMask).length > 0 ? { dismissedWindowsNotifications: dismissedMask } : {}),
        updatedAt: this.now(),
      }
      const serialized = JSON.stringify(payload, null, 2)
      try {
        await writeAtomic(this.storePath, serialized)
      } catch {
        // 避免写盘失败阻断后续持久化队列
      }
    }
  }

  async flushPersist(): Promise<void> {
    while (this.persistInFlight || this.persistDirty) {
      if (!this.persistInFlight && this.persistDirty) {
        this.schedulePersist()
      }
      await this.persistInFlight
    }
  }

  getState(): NotificationCenterState {
    const persistentCount = this.active.filter((n) => n.displayMode === 'persistent').length
    const unreadCount = this.active.filter((n) => !n.read && !n.ephemeral).length
    return {
      active: this.active.map(cloneNotification),
      history: this.history.map(cloneNotification),
      folded: this.folded,
      historyOpen: this.historyOpen,
      hoverPaused: this.hoverPaused,
      unreadCount,
      persistentCount,
      ts: this.now(),
    }
  }

  getStateForRemote(): NotificationCenterState {
    const active = this.active.filter((n) => n.source !== 'windows').map(cloneNotification)
    const history = this.history.filter((n) => n.source !== 'windows').map(cloneNotification)
    return {
      active,
      history,
      folded: this.folded,
      historyOpen: this.historyOpen,
      hoverPaused: this.hoverPaused,
      unreadCount: active.filter((n) => !n.read && !n.ephemeral).length,
      persistentCount: active.filter((n) => n.displayMode === 'persistent').length,
      ts: this.now(),
    }
  }

  getDismissedWindowsNotifications(): Record<string, number> {
    const out: Record<string, number> = {}
    for (const [id, arrival] of this.dismissedWindowsNotifications) {
      out[id] = arrival
    }
    return out
  }

  markWindowsNotificationDismissed(toastId: string, arrivalTimeMs: number): boolean {
    const trimmed = toastId?.trim()
    if (!trimmed || typeof arrivalTimeMs !== 'number' || !Number.isFinite(arrivalTimeMs)) {
      return false
    }
    const alreadyMasked = this.dismissedWindowsNotifications.get(trimmed) === arrivalTimeMs
    const prevLen = this.active.length
    this.active = this.active.filter(
      (n) =>
        !(
          n.source === 'windows' &&
          n.windowsToastId === trimmed &&
          n.windowsArrivalTimeMs === arrivalTimeMs
        )
    )
    const removedActive = this.active.length !== prevLen
    if (alreadyMasked && !removedActive) {
      return false
    }
    this.dismissedWindowsNotifications.set(trimmed, arrivalTimeMs)
    if (this.active.length === 0) {
      this.folded = false
      this.hoverPaused = false
      this.manualOpen = false
    }
    this.schedulePersist()
    this.syncEdgeDock()
    this.broadcastState()
    return true
  }

  syncWindowsNotifications(items: readonly WindowsToastSnapshotItem[]): {
    activeCount: number
    gcRemovedCount: number
  } {
    const now = this.now()
    const incomingById = new Map<string, number>()
    for (const it of items) {
      if (it && typeof it.toastId === 'string' && it.toastId.trim()) {
        incomingById.set(it.toastId.trim(), it.arrivalTimeMs)
      }
    }

    // Auto-GC stale entries where toast disappeared or arrivalTime changed (reboot ID reuse).
    let gcRemovedCount = 0
    let maskChanged = false
    for (const [id, savedArrival] of Array.from(this.dismissedWindowsNotifications.entries())) {
      const curArrival = incomingById.get(id)
      if (curArrival === undefined || curArrival !== savedArrival) {
        this.dismissedWindowsNotifications.delete(id)
        gcRemovedCount += 1
        maskChanged = true
      }
    }

    const prevWinRead = new Map<string, boolean>()
    const prevWinIds = new Set<string>()
    for (const n of this.active) {
      if (n.source === 'windows' && n.windowsToastId && n.windowsArrivalTimeMs !== undefined) {
        const key = `${n.windowsToastId}@${n.windowsArrivalTimeMs}`
        prevWinRead.set(key, n.read)
        prevWinIds.add(key)
      }
    }

    const nextWinItems: DesktopNotification[] = []
    const nextWinKeys = new Set<string>()
    for (const it of items) {
      const toastId = it?.toastId?.trim()
      if (!toastId) continue
      const arrival = typeof it.arrivalTimeMs === 'number' && Number.isFinite(it.arrivalTimeMs) ? it.arrivalTimeMs : 0
      if (this.dismissedWindowsNotifications.get(toastId) === arrival) {
        continue
      }
      const key = `${toastId}@${arrival}`
      nextWinKeys.add(key)
      nextWinItems.push({
        id: `win-${toastId}-${arrival}`,
        routerId: 'builtin:windows-notifications',
        routerName: it.appName || 'Windows',
        source: 'windows',
        externalAppId: it.externalAppId,
        windowsToastId: toastId,
        windowsArrivalTimeMs: arrival,
        ...(it.launchArgs ? { windowsLaunchArgs: it.launchArgs } : {}),
        title: (it.title || it.appName || 'Windows 通知').slice(0, 80),
        message: (it.message || '').slice(0, 1000),
        level: 'info',
        displayMode: 'persistent',
        status: 'active',
        actions: [],
        read: prevWinRead.get(key) ?? false,
        createdAt: arrival || now,
        updatedAt: arrival || now,
      })
    }

    const listChanged =
      prevWinIds.size !== nextWinKeys.size ||
      Array.from(nextWinKeys).some((k) => !prevWinIds.has(k))

    if (listChanged) {
      const routerActive = this.active.filter((n) => n.source !== 'windows')
      this.active = [...routerActive, ...nextWinItems]
      this.sortActive()
      this.syncEdgeDock()
      this.broadcastState()
    }
    if (maskChanged) {
      this.schedulePersist()
    }
    return { activeCount: nextWinItems.length, gcRemovedCount }
  }

  private broadcastState(): void {
    if (this.disposed) return
    this.ownerCtx.gateway.broadcast('notifications:state', this.getState())
  }

  private normalizeActions(
    rawActions: NotificationNotifyInput['actions'],
    sessionId?: string
  ): NotificationAction[] {
    const normalized: NotificationAction[] = (rawActions ?? []).slice(0, 2).map((act, idx) => ({
      id: act.id?.trim() || `act-${idx + 1}`,
      label: act.label,
      kind: act.kind,
      ...(act.sessionId ? { sessionId: act.sessionId } : {}),
      ...(act.url ? { url: act.url } : {}),
      ...(act.copyText !== undefined ? { copyText: act.copyText } : {}),
      ...(act.prompt ? { prompt: act.prompt } : {}),
    }))
    if (
      sessionId &&
      !normalized.some((a) => a.kind === 'focus-session') &&
      normalized.length < 2
    ) {
      normalized.push({
        id: 'open-session',
        label: '打开会话',
        kind: 'focus-session',
        sessionId,
      })
    }
    return normalized
  }

  notify(input: NotificationNotifyInput): NotificationNotifyResult {
    const now = this.now()
    const ephemeral = Boolean(input.ephemeral)
    const level: NotificationLevel = input.level ?? 'info'
    const displayMode: NotificationDisplayMode = ephemeral
      ? 'transient'
      : (input.displayMode ?? 'transient')
    const clampedDuration =
      displayMode === 'transient'
        ? clamp(
            Math.round(input.durationMs ?? NOTIFICATION_DEFAULT_DURATION_MS),
            NOTIFICATION_MIN_DURATION_MS,
            NOTIFICATION_MAX_DURATION_MS
          )
        : undefined
    const effectiveRemaining =
      displayMode === 'transient'
        ? input.expiresAt !== undefined
          ? Math.min(
              clampedDuration!,
              Math.max(NOTIFICATION_MIN_DURATION_MS, Math.round(input.expiresAt - now))
            )
          : clampedDuration!
        : undefined
    const effectiveExpiresAt =
      displayMode === 'transient'
        ? now + effectiveRemaining!
        : input.expiresAt
    const actions = this.normalizeActions(input.actions, input.sessionId)

    const existing =
      input.dedupeKey !== undefined
        ? this.active.find(
            (n) => n.routerId === input.routerId && n.dedupeKey === input.dedupeKey
          )
        : undefined

    const alreadyExpired = input.expiresAt !== undefined && input.expiresAt <= now
    if (alreadyExpired) {
      if (existing) {
        this.clearTimer(existing.id)
        const idx = this.active.findIndex((n) => n.id === existing.id)
        if (idx >= 0) this.active.splice(idx, 1)
        existing.routerName = input.routerName ?? existing.routerName
        existing.title = input.title
        existing.message = input.message
        existing.level = level
        existing.displayMode = displayMode
        existing.ephemeral = ephemeral || undefined
        existing.trustLevel = input.trustLevel
        existing.expiresAt = input.expiresAt
        existing.sessionId = input.sessionId
        existing.workspaceId = input.workspaceId
        existing.workspaceName = input.workspaceName
        existing.actions = actions
        existing.updatedAt = now
        existing.status = 'expired'
        existing.closedAt = now
        existing.remainingMs = undefined
        if (!ephemeral) {
          this.pushHistory(existing)
        }
        if (this.active.length === 0) {
          this.folded = false
          this.hoverPaused = false
          this.manualOpen = false
        }
        if (!ephemeral) {
          this.schedulePersist()
        }
        this.syncEdgeDock()
        this.broadcastState()
        return {
          ok: true,
          notificationId: existing.id,
          updated: true,
          displayMode,
          expiresAt: input.expiresAt,
          suppressedReason: 'expired',
        }
      }
      if (!this.checkAndRecordRateLimit(input.routerId, now)) {
        return {
          ok: true,
          notificationId: '',
          updated: false,
          displayMode,
          suppressedReason: 'rate-limited',
        }
      }
      if (ephemeral) {
        return {
          ok: true,
          notificationId: '',
          updated: false,
          displayMode,
          expiresAt: input.expiresAt,
          suppressedReason: 'expired',
        }
      }
      const expiredItem: DesktopNotification = {
        id: makeNotificationId(),
        routerId: input.routerId,
        source: 'router',
        ...(input.routerName ? { routerName: input.routerName } : {}),
        ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
        title: input.title,
        message: input.message,
        level,
        displayMode,
        status: 'expired',
        ...(input.trustLevel ? { trustLevel: input.trustLevel } : {}),
        expiresAt: input.expiresAt,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
        actions,
        read: true,
        createdAt: now,
        updatedAt: now,
        closedAt: now,
      }
      this.pushHistory(expiredItem)
      this.schedulePersist()
      this.broadcastState()
      return {
        ok: true,
        notificationId: expiredItem.id,
        updated: false,
        displayMode,
        expiresAt: input.expiresAt,
        suppressedReason: 'expired',
      }
    }

    let target: DesktopNotification
    let updated = false
    const wasExistingPersisted = Boolean(existing && !existing.ephemeral)
    if (existing) {
      if (!this.checkAndRecordDedupeUpdateLimit(input.routerId, input.dedupeKey!, now)) {
        return {
          ok: true,
          notificationId: existing.id,
          updated: false,
          displayMode: existing.displayMode,
          suppressedReason: 'rate-limited',
        }
      }
      updated = true
      this.clearTimer(existing.id)
      existing.routerName = input.routerName ?? existing.routerName
      existing.title = input.title
      existing.message = input.message
      existing.level = level
      existing.displayMode = displayMode
      existing.ephemeral = ephemeral || undefined
      existing.trustLevel = input.trustLevel
      existing.durationMs = clampedDuration
      existing.remainingMs = effectiveRemaining
      existing.expiresAt = effectiveExpiresAt
      existing.sessionId = input.sessionId
      existing.workspaceId = input.workspaceId
      existing.workspaceName = input.workspaceName
      existing.actions = actions
      existing.read = false
      existing.updatedAt = now
      target = existing
    } else {
      if (!this.checkAndRecordRateLimit(input.routerId, now)) {
        return {
          ok: true,
          notificationId: '',
          updated: false,
          displayMode,
          suppressedReason: 'rate-limited',
        }
      }
      target = {
        id: makeNotificationId(),
        routerId: input.routerId,
        source: 'router',
        ...(input.routerName ? { routerName: input.routerName } : {}),
        ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
        title: input.title,
        message: input.message,
        level,
        displayMode,
        status: 'active',
        ...(ephemeral ? { ephemeral: true } : {}),
        ...(input.trustLevel ? { trustLevel: input.trustLevel } : {}),
        ...(clampedDuration !== undefined ? { durationMs: clampedDuration } : {}),
        ...(effectiveRemaining !== undefined ? { remainingMs: effectiveRemaining } : {}),
        ...(effectiveExpiresAt !== undefined ? { expiresAt: effectiveExpiresAt } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(input.workspaceName ? { workspaceName: input.workspaceName } : {}),
        actions,
        read: false,
        createdAt: now,
        updatedAt: now,
      }
      this.active.push(target)
    }

    let evictedPersistentCount = 0
    while (
      this.active.filter((n) => n.displayMode === 'persistent' && n.source !== 'windows').length >
      NOTIFICATION_PERSISTENT_LIMIT
    ) {
      const candidates = this.active.filter(
        (n) => n.displayMode === 'persistent' && n.source !== 'windows' && n.id !== target.id
      )
      if (candidates.length === 0) break
      const nonError = candidates
        .filter((n) => n.level !== 'error')
        .sort((a, b) => a.createdAt - b.createdAt)
      const victim =
        nonError[0] ?? candidates.sort((a, b) => a.createdAt - b.createdAt)[0]
      if (!victim) break
      const vIdx = this.active.findIndex((n) => n.id === victim.id)
      if (vIdx < 0) break
      this.clearTimer(victim.id)
      this.active.splice(vIdx, 1)
      this.pushHistory({
        ...victim,
        status: 'expired',
        closedAt: now,
        remainingMs: undefined,
      })
      evictedPersistentCount += 1
    }

    this.sortActive()
    this.folded = false
    this.historyOpen = false
    this.manualOpen = false
    this.scheduleTimerForItem(target, now)
    if (!target.ephemeral || wasExistingPersisted || evictedPersistentCount > 0) {
      this.schedulePersist()
    }
    this.syncEdgeDock()
    this.broadcastState()

    return {
      ok: true,
      notificationId: target.id,
      updated,
      displayMode: target.displayMode,
      ...(target.expiresAt !== undefined ? { expiresAt: target.expiresAt } : {}),
      ...(evictedPersistentCount > 0 ? { evictedPersistentCount } : {}),
    }
  }

  private handleUserOpen(): void {
    let changed = this.folded
    this.folded = false
    if (this.markActiveRead()) changed = true
    if (changed) this.schedulePersist()
    this.syncEdgeDock()
    this.broadcastState()
  }

  private handleUserCollapse(
    reason: 'escape' | 'outside-click' | 'blur' | 'manual' | 'fullscreen' | 'mutual-exclusion',
    opts?: { immediate?: boolean }
  ): void {
    const hasPersistent = this.active.some((n) => n.displayMode === 'persistent')
    const hasTransient = this.active.some((n) => n.displayMode === 'transient')
    let dirty = false

    if (
      (reason === 'escape' || reason === 'outside-click' || reason === 'manual') &&
      !this.folded &&
      this.markActiveRead()
    ) {
      dirty = true
    }

    this.manualOpen = false
    if (this.historyOpen) {
      this.historyOpen = false
      if (hasPersistent) {
        this.folded = true
      } else if (hasTransient) {
        if (this.dismissActiveTransientInternal() > 0) dirty = true
      }
    } else if (hasPersistent) {
      this.folded = true
    } else if (hasTransient) {
      if (this.dismissActiveTransientInternal() > 0) dirty = true
    }

    this.clearHoverPauseOnClose()
    if (dirty) this.schedulePersist()
    this.syncEdgeDock({ immediate: opts?.immediate })
    this.broadcastState()
  }

  private dismissActiveTransientInternal(): number {
    const now = this.now()
    const remaining: DesktopNotification[] = []
    let persistedCount = 0
    for (const item of this.active) {
      if (item.displayMode === 'transient') {
        this.clearTimer(item.id)
        if (!item.ephemeral) {
          this.pushHistory({
            ...item,
            status: 'dismissed',
            closedAt: now,
            remainingMs: undefined,
          })
          persistedCount += 1
        }
      } else {
        remaining.push(item)
      }
    }
    this.active = remaining
    if (this.active.length === 0) {
      this.folded = false
      this.manualOpen = false
    }
    this.hoverPaused = false
    return persistedCount
  }

  dismiss(id: string): boolean {
    const idx = this.active.findIndex((n) => n.id === id)
    if (idx < 0) return false
    this.clearTimer(id)
    const [removed] = this.active.splice(idx, 1)
    let maskAdded = false
    if (removed.source === 'windows' && removed.windowsToastId && removed.windowsArrivalTimeMs !== undefined) {
      this.dismissedWindowsNotifications.set(removed.windowsToastId, removed.windowsArrivalTimeMs)
      maskAdded = true
      void this.ownerCtx.get('nativeSystem')?.dismissWindowsNotification?.(
        removed.windowsToastId,
        removed.windowsArrivalTimeMs
      )
    }
    if (!removed.ephemeral && removed.source !== 'windows') {
      this.pushHistory({
        ...removed,
        status: 'dismissed',
        closedAt: this.now(),
        remainingMs: undefined,
      })
    }
    if (this.active.length === 0) {
      this.folded = false
      this.hoverPaused = false
      this.manualOpen = false
    }
    if (!removed.ephemeral || maskAdded) {
      this.schedulePersist()
    }
    this.syncEdgeDock()
    this.broadcastState()
    return true
  }

  dismissAll(opts?: { includePersistent?: boolean; excludeWindows?: boolean }): { dismissedCount: number } {
    const now = this.now()
    const includePersistent = Boolean(opts?.includePersistent)
    const excludeWindows = Boolean(opts?.excludeWindows)
    let dismissedCount = 0
    let persistedCount = 0
    let maskAdded = false
    const nextActive: DesktopNotification[] = []
    for (const item of this.active) {
      if (excludeWindows && item.source === 'windows') {
        nextActive.push(item)
        continue
      }
      if (includePersistent || item.displayMode === 'transient') {
        this.clearTimer(item.id)
        if (item.source === 'windows' && item.windowsToastId && item.windowsArrivalTimeMs !== undefined) {
          this.dismissedWindowsNotifications.set(item.windowsToastId, item.windowsArrivalTimeMs)
          maskAdded = true
          void this.ownerCtx.get('nativeSystem')?.dismissWindowsNotification?.(
            item.windowsToastId,
            item.windowsArrivalTimeMs
          )
        } else if (!item.ephemeral) {
          this.pushHistory({
            ...item,
            status: 'dismissed',
            closedAt: now,
            remainingMs: undefined,
          })
          persistedCount += 1
        }
        dismissedCount += 1
      } else {
        nextActive.push(item)
      }
    }
    this.active = nextActive
    if (this.active.length === 0) {
      this.folded = false
      this.hoverPaused = false
      this.manualOpen = false
    }
    if (dismissedCount > 0) {
      if (persistedCount > 0 || maskAdded) {
        this.schedulePersist()
      }
      this.syncEdgeDock()
      this.broadcastState()
    }
    return { dismissedCount }
  }

  clearHistory(): boolean {
    if (this.history.length === 0) return true
    this.history = []
    this.schedulePersist()
    this.broadcastState()
    return true
  }

  setFolded(folded: boolean): NotificationCenterState {
    if (folded) {
      const dirty = !this.folded && this.markActiveRead()
      this.folded = true
      this.historyOpen = false
      this.manualOpen = false
      this.clearHoverPauseOnClose()
      if (dirty) this.schedulePersist()
    } else {
      const wasOpen = this.isDrawerOpen()
      this.folded = false
      this.historyOpen = false
      if (wasOpen && this.active.length === 0) {
        this.manualOpen = true
      }
      if (this.markActiveRead()) this.schedulePersist()
    }
    this.syncEdgeDock()
    this.broadcastState()
    return this.getState()
  }

  setHoverPaused(paused: boolean): NotificationCenterState {
    if (paused && !this.isDrawerOpen()) return this.getState()
    const now = this.now()
    if (paused === this.hoverPaused) return this.getState()
    this.hoverPaused = paused
    if (paused) {
      for (const item of this.active) {
        if (item.displayMode !== 'transient') continue
        const timerInfo = this.timers.get(item.id)
        if (timerInfo && timerInfo.kind === 'transient') {
          const elapsed = now - timerInfo.startedAt
          item.remainingMs = Math.max(0, Math.round(timerInfo.durationMs - elapsed))
          this.clearTimer(item.id)
        }
      }
    } else {
      for (const item of this.active) {
        if (item.displayMode !== 'transient') continue
        const graceMs = Math.max(
          NOTIFICATION_HOVER_GRACE_MS,
          Math.round(item.remainingMs ?? NOTIFICATION_HOVER_GRACE_MS)
        )
        item.remainingMs = graceMs
        item.expiresAt = now + graceMs
        this.scheduleTimerForItem(item, now)
      }
    }
    this.broadcastState()
    return this.getState()
  }

  toggleDrawer(): NotificationCenterState {
    let dirty = false
    if (this.isDrawerOpen()) {
      if (this.markActiveRead()) dirty = true
      this.historyOpen = false
      this.manualOpen = false
      if (this.active.some((n) => n.displayMode === 'persistent')) {
        this.folded = true
      } else if (this.active.length > 0) {
        if (this.dismissActiveTransientInternal() > 0) dirty = true
      }
      this.clearHoverPauseOnClose()
    } else {
      if (this.markActiveRead()) dirty = true
      this.folded = false
      this.manualOpen = true
      this.historyOpen = this.active.length === 0
    }
    if (dirty) this.schedulePersist()
    this.syncEdgeDock()
    this.broadcastState()
    return this.getState()
  }

  openHistory(): NotificationCenterState {
    const dirty = this.markActiveRead()
    this.folded = false
    this.manualOpen = true
    this.historyOpen = true
    if (dirty) this.schedulePersist()
    this.syncEdgeDock()
    this.broadcastState()
    return this.getState()
  }

  listForRouter(
    routerId: string,
    opts?: { status?: 'active' | 'all'; displayMode?: NotificationDisplayMode; limit?: number }
  ): DesktopNotification[] {
    const status = opts?.status ?? 'active'
    const limit = clamp(Math.round(opts?.limit ?? 20), 1, NOTIFICATION_HISTORY_LIMIT)
    const pool =
      status === 'all'
        ? [...this.active, ...this.history]
        : this.active
    return pool
      .filter((n) => n.routerId === routerId)
      .filter((n) => (opts?.displayMode ? n.displayMode === opts.displayMode : true))
      .slice(0, limit)
      .map(cloneNotification)
  }

  dismissForRouter(
    routerId: string,
    opts: { notificationId?: string; dedupeKey?: string; all?: boolean }
  ): { ok: true; dismissedCount: number; dismissedIds: string[] } {
    const now = this.now()
    const dismissedIds: string[] = []
    let persistedCount = 0
    const nextActive: DesktopNotification[] = []
    for (const item of this.active) {
      const owned = item.routerId === routerId
      const matched =
        owned &&
        (Boolean(opts.all) ||
          (Boolean(opts.notificationId) && item.id === opts.notificationId) ||
          (Boolean(opts.dedupeKey) && item.dedupeKey === opts.dedupeKey))
      if (matched) {
        this.clearTimer(item.id)
        if (!item.ephemeral) {
          this.pushHistory({
            ...item,
            status: 'dismissed',
            closedAt: now,
            remainingMs: undefined,
          })
          persistedCount += 1
        }
        dismissedIds.push(item.id)
      } else {
        nextActive.push(item)
      }
    }
    this.active = nextActive
    if (this.active.length === 0) {
      this.folded = false
      this.hoverPaused = false
      this.manualOpen = false
    }
    if (dismissedIds.length > 0) {
      if (persistedCount > 0) {
        this.schedulePersist()
      }
      this.syncEdgeDock()
      this.broadcastState()
    }
    return {
      ok: true,
      dismissedCount: dismissedIds.length,
      dismissedIds,
    }
  }

  async triggerAction(
    notificationId: string,
    actionId: string
  ): Promise<NotificationActionResult> {
    const notif =
      this.active.find((n) => n.id === notificationId) ??
      this.history.find((n) => n.id === notificationId)
    if (!notif) {
      return { ok: false, message: '未找到指定通知' }
    }
    const action = notif.actions.find((a) => a.id === actionId)
    if (!action) {
      return { ok: false, message: '动作未在服务端通知记录中登记' }
    }

    const wasUnread = !notif.read
    notif.read = true
    let dirty = wasUnread && !notif.ephemeral

    try {
      if (action.kind === 'focus-session') {
        if (!action.sessionId) {
          return { ok: false, message: '缺少目标 sessionId' }
        }
        this.ownerCtx.hostDeps.toggleOverlayView?.(
          'agent',
          { focusSessionId: action.sessionId, nonce: this.now() },
          { focus: true }
        )
        if (notif.ephemeral) {
          const ephIdx = this.active.findIndex((n) => n.id === notif.id)
          if (ephIdx >= 0) {
            this.clearTimer(notif.id)
            this.active.splice(ephIdx, 1)
          }
        }
        this.manualOpen = false
        if (this.historyOpen) this.historyOpen = false
        if (this.active.some((n) => n.displayMode === 'persistent')) {
          this.folded = true
        } else if (this.active.some((n) => n.displayMode === 'transient')) {
          if (this.dismissActiveTransientInternal() > 0) dirty = true
        } else {
          this.folded = false
          this.hoverPaused = false
        }
        this.clearHoverPauseOnClose()
        this.syncEdgeDock()
        return { ok: true, sessionId: action.sessionId }
      }

      if (action.kind === 'open-router-viewer') {
        this.ownerCtx.hostDeps.openRouterViewer?.(notif.routerId)
        this.manualOpen = false
        if (this.historyOpen) this.historyOpen = false
        if (this.active.some((n) => n.displayMode === 'persistent')) {
          this.folded = true
        } else if (this.active.some((n) => n.displayMode === 'transient')) {
          this.dismissActiveTransientInternal()
        }
        this.clearHoverPauseOnClose()
        dirty = true
        this.syncEdgeDock()
        return { ok: true }
      }

      if (action.kind === 'open-url') {
        const checked = SafeHttpUrlSchema.safeParse(action.url)
        if (!checked.success) {
          return { ok: false, message: '非法链接协议，仅允许 http:// 或 https://' }
        }
        const ok = await this.ownerCtx.get('osBridge')?.openExternal(checked.data)
        return { ok: ok !== false }
      }

      if (action.kind === 'copy') {
        const text = action.copyText ?? ''
        this.ownerCtx.get('osBridge')?.writeClipboard(text)
        return { ok: true, message: text }
      }

      if (action.kind === 'send-to-router') {
        if (!action.prompt) {
          return { ok: false, message: '缺少发送给路由的 prompt 内容' }
        }
        const routerSvc = this.ownerCtx.get('agentRouter')
        if (!routerSvc) {
          return { ok: false, message: '路由服务不可用' }
        }
        const res = await routerSvc.dispatchFromNotification(notif.routerId, {
          prompt: action.prompt,
          notificationId: notif.id,
          trustLevel: notif.trustLevel ?? 'trusted-user',
          title: notif.title,
          actionLabel: action.label,
        })
        return {
          ok: true,
          ...(res.sessionId ? { sessionId: res.sessionId } : {}),
          ...(res.runId ? { runId: res.runId } : {}),
        }
      }

      return { ok: false, message: '不支持的动作类型' }
    } finally {
      if (dirty) this.schedulePersist()
      this.broadcastState()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const info of this.timers.values()) {
      clearTimeout(info.timer)
    }
    this.timers.clear()
    this.ownerCtx.edgeDock.unregisterBuiltinSlot(NOTIFICATION_SLOT_ID)
  }
}
