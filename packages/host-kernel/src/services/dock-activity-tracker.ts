export type DockActivityReason =
  | 'init'
  | 'cursor-move'
  | 'window-foreground'
  | 'shell-focus'
  | 'deck-operation'
  | 'wm-operation'
  | 'overlay-operation'
  | 'explorer-operation'
  | 'pointer-activity'
  | 'display-reconcile'

export interface CursorPoint {
  x: number
  y: number
}

export interface DockActivityTrackerDeps {
  getCursorPoint: () => CursorPoint | null
  resolveDisplayIdForPoint: (pt: CursorPoint) => string | null
  resolveFocusedDisplayId: () => string | null
  listDisplayIds: () => string[]
  getPrimaryDisplayId: () => string
  onActiveDisplayChanged: (displayId: string, reason: DockActivityReason) => void
  moveThresholdDip?: number
  pollIntervalMs?: number
  idleBackoffMs?: number
  idleAfterMs?: number
}

const DEFAULT_MOVE_THRESHOLD_DIP = 4
const DEFAULT_POLL_INTERVAL_MS = 60

export class DockActivityTracker {
  private readonly deps: DockActivityTrackerDeps
  private readonly moveThresholdDip: number
  private readonly pollIntervalMs: number
  private readonly idleBackoffMs: number | null
  private readonly idleAfterMs: number
  private activeDisplayId: string | null = null
  private anchorCursorPoint: CursorPoint | null = null
  private lastRawCursorPoint: CursorPoint | null = null
  private lastCursorMoveTs = 0
  private currentTimerIntervalMs = 0
  private lastCursorDisplayId: string | null = null
  private pollTimer: NodeJS.Timeout | null = null
  private started = false
  private suspended = false
  private disposed = false

  constructor(deps: DockActivityTrackerDeps) {
    this.deps = deps
    this.moveThresholdDip =
      typeof deps.moveThresholdDip === 'number' &&
      Number.isFinite(deps.moveThresholdDip) &&
      deps.moveThresholdDip >= 0
        ? deps.moveThresholdDip
        : DEFAULT_MOVE_THRESHOLD_DIP
    this.pollIntervalMs =
      typeof deps.pollIntervalMs === 'number' &&
      Number.isFinite(deps.pollIntervalMs) &&
      deps.pollIntervalMs > 0
        ? deps.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS
    this.idleBackoffMs =
      typeof deps.idleBackoffMs === 'number' &&
      Number.isFinite(deps.idleBackoffMs) &&
      deps.idleBackoffMs > this.pollIntervalMs
        ? deps.idleBackoffMs
        : null
    this.idleAfterMs =
      typeof deps.idleAfterMs === 'number' &&
      Number.isFinite(deps.idleAfterMs) &&
      deps.idleAfterMs > 0
        ? deps.idleAfterMs
        : 2000
  }

  getActiveDisplayId(): string | null {
    return this.activeDisplayId
  }

  start(): void {
    if (this.disposed) return
    this.started = true
    this.snapshotCursorAnchor()
    const displayIds = this.deps.listDisplayIds()
    const initial = this.resolvePreferredDisplayId(displayIds)
    if (initial) {
      this.commitActiveDisplay(initial, 'init')
    }
    this.syncPolling()
  }

  reconcileDisplays(): void {
    if (this.disposed) return
    const displayIds = this.deps.listDisplayIds()
    if (displayIds.length <= 1) {
      this.stopPolling()
      const onlyId = displayIds[0] ?? this.deps.getPrimaryDisplayId()
      if (onlyId) {
        this.commitActiveDisplay(onlyId, 'display-reconcile')
      }
      return
    }
    if (!this.activeDisplayId || !displayIds.includes(this.activeDisplayId)) {
      this.snapshotCursorAnchor()
      const next = this.resolvePreferredDisplayId(displayIds)
      if (next) {
        this.commitActiveDisplay(next, 'display-reconcile')
      }
    }
    this.syncPolling()
  }

  pollCursor(): boolean {
    if (this.suspended || this.disposed) return false
    const displayIds = this.deps.listDisplayIds()
    if (displayIds.length <= 1) {
      const prev = this.activeDisplayId
      this.reconcileDisplays()
      return this.activeDisplayId !== prev
    }
    const pt = this.deps.getCursorPoint()
    if (!pt) return false
    const now = Date.now()
    if (
      this.lastRawCursorPoint &&
      pt.x === this.lastRawCursorPoint.x &&
      pt.y === this.lastRawCursorPoint.y &&
      this.activeDisplayId !== null &&
      displayIds.includes(this.activeDisplayId)
    ) {
      if (
        this.idleBackoffMs !== null &&
        this.lastCursorMoveTs > 0 &&
        now - this.lastCursorMoveTs >= this.idleAfterMs &&
        this.currentTimerIntervalMs !== this.idleBackoffMs
      ) {
        this.restartTimerWithInterval(this.idleBackoffMs)
      }
      return false
    }
    this.lastRawCursorPoint = { x: pt.x, y: pt.y }
    this.lastCursorMoveTs = now
    if (
      this.idleBackoffMs !== null &&
      this.pollTimer &&
      this.currentTimerIntervalMs !== this.pollIntervalMs
    ) {
      this.restartTimerWithInterval(this.pollIntervalMs)
    }

    const cursorDisplayId = this.deps.resolveDisplayIdForPoint(pt)
    if (!cursorDisplayId) return false
    if (displayIds.length > 0 && !displayIds.includes(cursorDisplayId)) return false

    if (!this.anchorCursorPoint) {
      this.anchorCursorPoint = { x: pt.x, y: pt.y }
      this.lastCursorDisplayId = cursorDisplayId
      if (!this.activeDisplayId) {
        return this.commitActiveDisplay(cursorDisplayId, 'cursor-move')
      }
      return false
    }

    const crossedDisplay =
      this.lastCursorDisplayId !== null && cursorDisplayId !== this.lastCursorDisplayId
    const dist = Math.hypot(pt.x - this.anchorCursorPoint.x, pt.y - this.anchorCursorPoint.y)
    if (!crossedDisplay && dist < this.moveThresholdDip) {
      return false
    }

    this.anchorCursorPoint = { x: pt.x, y: pt.y }
    this.lastCursorDisplayId = cursorDisplayId
    return this.commitActiveDisplay(cursorDisplayId, 'cursor-move')
  }

  notifyDisplayActivity(
    displayId: string | null | undefined,
    reason: DockActivityReason
  ): boolean {
    if (this.suspended || this.disposed || !displayId) return false
    const displayIds = this.deps.listDisplayIds()
    if (displayIds.length > 0 && !displayIds.includes(displayId)) return false
    this.snapshotCursorAnchor()
    return this.commitActiveDisplay(displayId, reason)
  }

  setSuspended(suspended: boolean): void {
    if (this.disposed) return
    const next = Boolean(suspended)
    if (this.suspended === next) return
    this.suspended = next
    if (!next) {
      this.snapshotCursorAnchor()
      const displayIds = this.deps.listDisplayIds()
      if (displayIds.length <= 1) {
        this.reconcileDisplays()
      } else {
        const preferred = this.resolvePreferredDisplayId(displayIds)
        if (preferred) {
          this.commitActiveDisplay(preferred, 'display-reconcile')
        }
      }
    }
    this.syncPolling()
  }

  dispose(): void {
    this.disposed = true
    this.stopPolling()
  }

  private resolvePreferredDisplayId(displayIds: string[]): string | null {
    if (displayIds.length === 1) return displayIds[0]
    const focused = this.deps.resolveFocusedDisplayId()
    const candidates = [
      focused,
      this.lastCursorDisplayId,
      this.deps.getPrimaryDisplayId(),
      displayIds[0],
    ]
    for (const c of candidates) {
      if (c && (displayIds.length === 0 || displayIds.includes(c))) {
        return c
      }
    }
    return displayIds[0] ?? null
  }

  private snapshotCursorAnchor(): void {
    this.lastRawCursorPoint = null
    this.lastCursorMoveTs = Date.now()
    const pt = this.deps.getCursorPoint()
    if (!pt) return
    this.anchorCursorPoint = { x: pt.x, y: pt.y }
    this.lastRawCursorPoint = { x: pt.x, y: pt.y }
    this.lastCursorDisplayId = this.deps.resolveDisplayIdForPoint(pt)
  }

  private commitActiveDisplay(displayId: string, reason: DockActivityReason): boolean {
    if (this.activeDisplayId === displayId) return false
    this.activeDisplayId = displayId
    this.deps.onActiveDisplayChanged(displayId, reason)
    return true
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.currentTimerIntervalMs = 0
  }

  private restartTimerWithInterval(intervalMs: number): void {
    this.stopPolling()
    this.currentTimerIntervalMs = intervalMs
    this.pollTimer = setInterval(() => {
      this.pollCursor()
    }, intervalMs)
    this.pollTimer.unref?.()
  }

  private syncPolling(): void {
    const shouldPoll =
      this.started &&
      !this.suspended &&
      !this.disposed &&
      this.deps.listDisplayIds().length > 1
    if (!shouldPoll) {
      this.stopPolling()
      return
    }
    if (this.pollTimer) return
    this.lastCursorMoveTs = Date.now()
    this.restartTimerWithInterval(this.pollIntervalMs)
  }
}
