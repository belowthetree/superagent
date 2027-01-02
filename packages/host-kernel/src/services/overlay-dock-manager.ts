import {
  DEFAULT_SMART_OVERLAY_CONFIG,
  OVERLAY_DOCK_HIDE_DELAY_MS,
  OVERLAY_DOCK_HOVER_DELAY_MS,
  computeOverlayDockBoundsDip,
  getDeckHudMetrics,
  isCursorInDockRevealZone,
  type OverlayDockState,
  type SimpleRect,
  type SmartOverlayConfig,
} from '@superagent/shared'

export interface OverlayDockWindowLike {
  isDestroyed: () => boolean
  isVisible?: () => boolean
  setBounds: (bounds: { x: number; y: number; width: number; height: number }) => void
  show: () => void
  showInactive: () => void
  hide: () => void
  focus?: () => void
  destroy: () => void
}

export interface OverlayDockManagerDeps {
  createWindow: (boundsDip: SimpleRect, displayId: string) => OverlayDockWindowLike | null
  getWorkAreaDip: (displayId: string) => SimpleRect
  getDisplayBoundsDip?: (displayId: string) => SimpleRect
  shouldAnchorToScreenBottom?: () => boolean
  onBottomAppBarPolicyChanged?: (config: SmartOverlayConfig) => void
  getDisplayBoundsPx: (displayId: string) => SimpleRect | null
  getPrimaryDisplayId: () => string
  getActiveDisplayId?: () => string | null
  getCursorPoint?: () => { x: number; y: number } | null
  isDisplayCoveredByFullscreen: (displayBoundsPx: SimpleRect) => boolean
  isDisplayCoveredByMaximized?: (displayId: string) => boolean
  isOverlayDrawerOpenOnDisplay?: (displayId: string) => boolean
  getExcludeBottomRightCornerDip?: (displayId: string) => number
  setWindowNoActivate?: (win: OverlayDockWindowLike, noActivate: boolean) => void
  setOverlayClickCatcher?: (hwnd: string | null, keepHwnds?: string[]) => void
  getWindowHandleString?: (win: OverlayDockWindowLike) => string | null
  hasActiveModalOverlay?: () => boolean
  isTrayPopupOpen?: () => boolean
  openEdgeDock?: (pluginId: string) => boolean
  emitState: (state: OverlayDockState) => void
  shadowPadDip?: number
  cursorPollMs?: number
  fullscreenPollMs?: number
}

const DEFAULT_POPOVER_WIDTH_DIP = 340
const DEFAULT_POPOVER_HEIGHT_DIP = 360

function isPointInRect(pt: { x: number; y: number }, r: SimpleRect): boolean {
  return pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h
}

function clampPanelSizeToWorkArea(
  panel: { w: number; h: number },
  wa: SimpleRect,
  shadowPadDip: number
): { w: number; h: number } {
  const maxW = Math.max(120, wa.w - shadowPadDip * 2 - 16)
  const maxH = Math.max(40, wa.h - shadowPadDip * 2 - 16)
  return {
    w: Math.max(120, Math.min(Math.round(panel.w), maxW)),
    h: Math.max(24, Math.min(Math.round(panel.h), maxH)),
  }
}

export class OverlayDockManager {
  private readonly deps: OverlayDockManagerDeps
  private readonly shadowPadDip: number
  private readonly cursorPollMs: number
  private readonly fullscreenPollMs: number
  private config: SmartOverlayConfig = structuredClone(DEFAULT_SMART_OVERLAY_CONFIG)
  private win: OverlayDockWindowLike | null = null
  private active = false
  private panicSuspended = false
  private displayId = 'primary'
  private expanded = false
  private pointerInside = false
  private voiceActive = false
  private pluginsPopoverOpen = false
  private suppressedByFullscreen = false
  private suppressedByMaximized = false
  private maximizedRevealed = false
  private widgetCount = 0
  private openWidgetCount = 0
  private edgeDockCount = 0
  private notificationUnreadCount = 0
  private notificationPersistentCount = 0
  private lastCapsuleSize: { w: number; h: number } | null = null
  private lastPopoverSize: { w: number; h: number } | null = null
  private currentBoundsDip: SimpleRect = { x: 0, y: 0, w: 72, h: 6 }
  private hoverTimer: NodeJS.Timeout | null = null
  private hideTimer: NodeJS.Timeout | null = null
  private maximizedRevealTimer: NodeJS.Timeout | null = null
  private cursorPollTimer: NodeJS.Timeout | null = null
  private fullscreenPollTimer: NodeJS.Timeout | null = null

  constructor(deps: OverlayDockManagerDeps) {
    this.deps = deps
    this.shadowPadDip = deps.shadowPadDip ?? 12
    this.cursorPollMs = deps.cursorPollMs ?? 120
    this.fullscreenPollMs = deps.fullscreenPollMs ?? 1000
  }

  getWindow(): OverlayDockWindowLike | null {
    return this.win && !this.win.isDestroyed() ? this.win : null
  }

  getBoundsDip(): SimpleRect {
    return { ...this.currentBoundsDip }
  }

  private shouldPauseAutoHide(): boolean {
    return (
      this.config.dock.autoHide === 'always-visible' ||
      this.voiceActive ||
      this.pluginsPopoverOpen ||
      this.notificationUnreadCount > 0 ||
      this.notificationPersistentCount > 0
    )
  }

  private shouldPauseMaximizedRehide(): boolean {
    return this.voiceActive || this.pluginsPopoverOpen || Boolean(this.deps.isTrayPopupOpen?.())
  }

  private isHiddenByMaximized(): boolean {
    return this.suppressedByMaximized && !this.maximizedRevealed && !this.voiceActive && !this.pluginsPopoverOpen
  }

  private isAnchoredToScreenBottom(): boolean {
    return (
      this.config.dock.position === 'bottom-center' &&
      Boolean(this.deps.shouldAnchorToScreenBottom?.()) &&
      Boolean(this.deps.getDisplayBoundsDip)
    )
  }

  private computeMaximizedKeepOpenRect(): SimpleRect {
    const b = this.currentBoundsDip
    const disp =
      this.deps.getDisplayBoundsDip?.(this.displayId) ?? this.deps.getWorkAreaDip(this.displayId)
    switch (this.config.dock.position) {
      case 'bottom-center':
        return {
          x: b.x - 8,
          y: b.y - 6,
          w: b.w + 16,
          h: Math.max(b.h + 12, disp.y + disp.h - (b.y - 6)),
        }
      case 'top-center':
        return {
          x: b.x - 8,
          y: disp.y,
          w: b.w + 16,
          h: Math.max(b.h + 12, b.y + b.h + 6 - disp.y),
        }
      case 'left-center':
        return {
          x: disp.x,
          y: b.y - 8,
          w: Math.max(b.w + 12, b.x + b.w + 6 - disp.x),
          h: b.h + 16,
        }
      case 'right-center':
        return {
          x: b.x - 6,
          y: b.y - 8,
          w: Math.max(b.w + 12, disp.x + disp.w - (b.x - 6)),
          h: b.h + 16,
        }
    }
  }

  private computeTargetBoundsDip(): SimpleRect {
    const anchorBottom = this.isAnchoredToScreenBottom()
    const baseRect = anchorBottom
      ? this.deps.getDisplayBoundsDip!(this.displayId)
      : this.deps.getWorkAreaDip(this.displayId)
    const effectiveShadowPad = anchorBottom ? 6 : this.shadowPadDip
    const effectiveEdgeOffset = anchorBottom ? 0 : undefined

    const isHorizontal =
      this.config.dock.position === 'top-center' ||
      this.config.dock.position === 'bottom-center'
    const hud = getDeckHudMetrics(this.config.dock.size)
    const baseCapsuleW = isHorizontal
      ? Math.min(960, Math.max(520, baseRect.w - 48))
      : this.config.dock.size
    const baseCapsuleH = isHorizontal
      ? hud.barHeightDip
      : Math.min(360, Math.max(160, baseRect.h - 48))

    const rawPanel = this.pluginsPopoverOpen
      ? {
          w: Math.max(
            this.lastCapsuleSize?.w ?? 0,
            this.lastPopoverSize?.w ?? 0,
            DEFAULT_POPOVER_WIDTH_DIP
          ),
          h: Math.max(this.lastPopoverSize?.h ?? 0, DEFAULT_POPOVER_HEIGHT_DIP),
        }
      : this.lastCapsuleSize ?? { w: baseCapsuleW, h: baseCapsuleH }

    const clampedPanel = isHorizontal
      ? {
          w: Math.max(
            120,
            Math.min(
              Math.round(rawPanel.w),
              Math.max(200, Math.round(baseRect.w * 0.94) - effectiveShadowPad * 2)
            )
          ),
          h: Math.max(
            24,
            Math.min(Math.round(rawPanel.h), Math.max(40, baseRect.h - effectiveShadowPad * 2 - 16))
          ),
        }
      : clampPanelSizeToWorkArea(rawPanel, baseRect, effectiveShadowPad)
    return computeOverlayDockBoundsDip(
      baseRect,
      { position: this.config.dock.position, size: this.config.dock.size },
      this.expanded || this.pluginsPopoverOpen || this.maximizedRevealed || this.shouldPauseAutoHide(),
      clampedPanel,
      {
        shadowPadDip: effectiveShadowPad,
        ...(effectiveEdgeOffset !== undefined ? { edgeOffsetDip: effectiveEdgeOffset } : {}),
      }
    )
  }

  private applyBoundsAndVisibility(forceBounds = false): void {
    const win = this.getWindow()
    const prevBounds = this.currentBoundsDip
    const nextBounds = this.computeTargetBoundsDip()
    this.currentBoundsDip = nextBounds
    if (!win) return
    const boundsChanged =
      prevBounds.x !== nextBounds.x ||
      prevBounds.y !== nextBounds.y ||
      prevBounds.w !== nextBounds.w ||
      prevBounds.h !== nextBounds.h
    if (forceBounds || boundsChanged) {
      win.setBounds({
        x: nextBounds.x,
        y: nextBounds.y,
        width: nextBounds.w,
        height: nextBounds.h,
      })
    }
    if (!this.active || this.panicSuspended || this.suppressedByFullscreen || this.isHiddenByMaximized()) {
      win.hide()
      return
    }
    if (this.pluginsPopoverOpen) {
      win.show()
      win.focus?.()
    } else {
      win.showInactive()
    }
  }

  private clearHoverTimer(): void {
    if (this.hoverTimer) {
      clearTimeout(this.hoverTimer)
      this.hoverTimer = null
    }
  }

  private clearHideTimer(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer)
      this.hideTimer = null
    }
  }

  private clearMaximizedRevealTimer(): void {
    if (this.maximizedRevealTimer) {
      clearTimeout(this.maximizedRevealTimer)
      this.maximizedRevealTimer = null
    }
  }

  private syncCursorPoll(): void {
    const needHoverLeavePoll =
      !this.suppressedByMaximized &&
      this.config.dock.autoHide === 'hover' &&
      this.expanded &&
      !this.shouldPauseAutoHide()
    const needMaximizedPoll =
      this.suppressedByMaximized && !this.shouldPauseMaximizedRehide()
    const needPoll =
      this.active &&
      !this.panicSuspended &&
      !this.suppressedByFullscreen &&
      (needHoverLeavePoll || needMaximizedPoll) &&
      typeof this.deps.getCursorPoint === 'function'
    if (!needPoll) {
      if (this.cursorPollTimer) {
        clearInterval(this.cursorPollTimer)
        this.cursorPollTimer = null
      }
      return
    }
    if (this.cursorPollTimer) return
    this.cursorPollTimer = setInterval(() => {
      if (!this.active || this.panicSuspended || this.suppressedByFullscreen) {
        this.syncCursorPoll()
        return
      }
      if (this.suppressedByMaximized) {
        if (this.shouldPauseMaximizedRehide()) {
          this.clearHideTimer()
          this.clearMaximizedRevealTimer()
          this.syncCursorPoll()
          return
        }
        const pt = this.deps.getCursorPoint?.()
        if (!pt) return
        if (!this.maximizedRevealed) {
          if (this.deps.hasActiveModalOverlay?.()) {
            this.clearMaximizedRevealTimer()
            return
          }
          const anchorBottom = this.isAnchoredToScreenBottom()
          const revealBaseRect = anchorBottom
            ? this.deps.getDisplayBoundsDip!(this.displayId)
            : this.deps.getWorkAreaDip(this.displayId)
          const extendedBottomEdgeDip =
            !anchorBottom &&
            this.config.dock.position === 'bottom-center' &&
            this.deps.getDisplayBoundsDip
              ? this.deps.getDisplayBoundsDip(this.displayId).y +
                this.deps.getDisplayBoundsDip(this.displayId).h
              : undefined
          const excludeCorner =
            this.config.dock.position === 'bottom-center'
              ? (this.deps.getExcludeBottomRightCornerDip?.(this.displayId) ?? 0)
              : 0
          const inZone = isCursorInDockRevealZone(pt, revealBaseRect, this.config.dock.position, {
            excludeBottomRightCornerDip: excludeCorner,
            ...(extendedBottomEdgeDip !== undefined ? { extendedBottomEdgeDip } : {}),
          })
          if (inZone) {
            if (!this.maximizedRevealTimer) {
              this.maximizedRevealTimer = setTimeout(() => {
                this.maximizedRevealTimer = null
                if (
                  !this.active ||
                  this.panicSuspended ||
                  this.suppressedByFullscreen ||
                  !this.suppressedByMaximized ||
                  this.deps.hasActiveModalOverlay?.()
                ) {
                  return
                }
                this.maximizedRevealed = true
                this.expanded = true
                this.pointerInside = true
                this.clearHideTimer()
                this.applyBoundsAndVisibility(true)
                this.syncCursorPoll()
                this.emit()
              }, OVERLAY_DOCK_HOVER_DELAY_MS)
              this.maximizedRevealTimer.unref?.()
            }
          } else {
            this.clearMaximizedRevealTimer()
          }
        } else if (isPointInRect(pt, this.computeMaximizedKeepOpenRect())) {
          this.pointerInside = true
          this.clearHideTimer()
        } else {
          this.pointerInside = false
          this.scheduleHide()
        }
        return
      }
      if (this.shouldPauseAutoHide()) {
        this.syncCursorPoll()
        return
      }
      const pt = this.deps.getCursorPoint?.()
      if (!pt) return
      if (!isPointInRect(pt, this.currentBoundsDip)) {
        this.pointerInside = false
        this.scheduleHide()
      }
    }, this.cursorPollMs)
    this.cursorPollTimer.unref?.()
  }

  private startFullscreenPoll(): void {
    if (this.fullscreenPollTimer || !this.active || this.panicSuspended) return
    this.fullscreenPollTimer = setInterval(() => {
      this.syncFullscreenSuppression()
      this.syncMaximizedSuppression()
    }, this.fullscreenPollMs)
    this.fullscreenPollTimer.unref?.()
  }

  private stopTimers(): void {
    this.clearHoverTimer()
    this.clearHideTimer()
    this.clearMaximizedRevealTimer()
    if (this.cursorPollTimer) {
      clearInterval(this.cursorPollTimer)
      this.cursorPollTimer = null
    }
    if (this.fullscreenPollTimer) {
      clearInterval(this.fullscreenPollTimer)
      this.fullscreenPollTimer = null
    }
  }

  private scheduleHide(): void {
    if (this.pointerInside) return
    if (this.suppressedByMaximized) {
      if (!this.maximizedRevealed || this.shouldPauseMaximizedRehide()) return
    } else if (this.shouldPauseAutoHide()) {
      return
    }
    if (this.hideTimer) return
    this.clearHoverTimer()
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null
      if (!this.active || this.pointerInside) return
      if (this.suppressedByMaximized) {
        if (this.shouldPauseMaximizedRehide()) return
        this.maximizedRevealed = false
        if (!this.shouldPauseAutoHide()) {
          this.expanded = false
        }
        this.applyBoundsAndVisibility()
        this.syncCursorPoll()
        this.emit()
        return
      }
      if (this.shouldPauseAutoHide()) return
      this.expanded = false
      this.applyBoundsAndVisibility()
      this.syncCursorPoll()
      this.emit()
    }, OVERLAY_DOCK_HIDE_DELAY_MS)
    this.hideTimer.unref?.()
  }

  private releaseClickCatcherIfOwned(): void {
    if (!this.deps.hasActiveModalOverlay?.()) {
      this.deps.setOverlayClickCatcher?.(null)
    }
  }

  getState(): OverlayDockState {
    const pinnedOpen = this.shouldPauseAutoHide()
    return {
      visible:
        this.active &&
        !this.panicSuspended &&
        !this.suppressedByFullscreen &&
        !this.isHiddenByMaximized(),
      expanded: this.expanded || pinnedOpen || this.pluginsPopoverOpen || this.maximizedRevealed,
      pinnedOpen,
      displayId: this.displayId,
      position: this.config.dock.position,
      autoHide: this.config.dock.autoHide,
      size: this.config.dock.size,
      suppressedByFullscreen: this.suppressedByFullscreen,
      suppressedByMaximized: this.suppressedByMaximized,
      pluginsPopoverOpen: this.pluginsPopoverOpen,
      widgetCount: this.widgetCount,
      openWidgetCount: this.openWidgetCount,
      edgeDockCount: this.edgeDockCount,
      notificationUnreadCount: this.notificationUnreadCount,
      notificationPersistentCount: this.notificationPersistentCount,
    }
  }

  private emit(): void {
    this.deps.emitState(this.getState())
  }

  activate(config: SmartOverlayConfig, displayId?: string): OverlayDockState {
    this.config = structuredClone(config)
    this.active = true
    this.panicSuspended = false
    this.displayId =
      displayId ?? this.deps.getActiveDisplayId?.() ?? this.deps.getPrimaryDisplayId()
    this.expanded = this.shouldPauseAutoHide()
    this.pluginsPopoverOpen = false
    this.pointerInside = false
    this.suppressedByFullscreen = this.checkFullscreenSuppression()
    this.suppressedByMaximized = this.checkMaximizedSuppression()
    this.maximizedRevealed = false
    this.currentBoundsDip = this.computeTargetBoundsDip()

    if (!this.getWindow()) {
      this.win = this.deps.createWindow(this.currentBoundsDip, this.displayId)
    }
    const win = this.getWindow()
    if (win) {
      this.deps.setWindowNoActivate?.(win, true)
    }
    this.applyBoundsAndVisibility(true)
    this.startFullscreenPoll()
    this.syncCursorPoll()
    this.emit()
    return this.getState()
  }

  deactivate(): OverlayDockState {
    this.stopTimers()
    const wasPopover = this.pluginsPopoverOpen
    this.active = false
    this.expanded = false
    this.pluginsPopoverOpen = false
    this.pointerInside = false
    this.voiceActive = false
    this.suppressedByMaximized = false
    this.maximizedRevealed = false
    if (wasPopover) this.releaseClickCatcherIfOwned()
    const win = this.win
    this.win = null
    if (win && !win.isDestroyed()) {
      win.destroy()
    }
    this.emit()
    return this.getState()
  }

  destroy(): void {
    this.deactivate()
  }

  suspendForPanic(): void {
    this.panicSuspended = true
    this.stopTimers()
    this.suppressedByMaximized = false
    this.maximizedRevealed = false
    if (this.pluginsPopoverOpen) {
      this.pluginsPopoverOpen = false
      this.releaseClickCatcherIfOwned()
    }
    const win = this.win
    this.win = null
    if (win && !win.isDestroyed()) {
      win.destroy()
    }
    this.emit()
  }

  resumeFromPanic(): void {
    this.panicSuspended = false
    if (!this.active) return
    this.activate(this.config, this.displayId)
  }

  setConfig(config: SmartOverlayConfig): OverlayDockState {
    this.config = structuredClone(config)
    this.lastCapsuleSize = null
    this.lastPopoverSize = null
    if (!this.active) return this.getState()
    if (this.shouldPauseAutoHide()) {
      this.clearHideTimer()
      this.expanded = true
    } else if (!this.pointerInside) {
      this.expanded = false
    }
    this.suppressedByFullscreen = this.checkFullscreenSuppression()
    const nextMax = this.checkMaximizedSuppression()
    if (!nextMax) {
      this.maximizedRevealed = false
      this.clearMaximizedRevealTimer()
    }
    this.suppressedByMaximized = nextMax
    this.deps.onBottomAppBarPolicyChanged?.(this.config)
    this.applyBoundsAndVisibility(true)
    this.syncCursorPoll()
    this.emit()
    return this.getState()
  }

  setCounts(
    patch: Partial<
      Pick<
        OverlayDockState,
        | 'widgetCount'
        | 'openWidgetCount'
        | 'edgeDockCount'
        | 'notificationUnreadCount'
        | 'notificationPersistentCount'
      >
    >
  ): OverlayDockState {
    if (patch.widgetCount !== undefined) this.widgetCount = Math.max(0, patch.widgetCount)
    if (patch.openWidgetCount !== undefined) this.openWidgetCount = Math.max(0, patch.openWidgetCount)
    if (patch.edgeDockCount !== undefined) this.edgeDockCount = Math.max(0, patch.edgeDockCount)
    if (patch.notificationUnreadCount !== undefined) {
      this.notificationUnreadCount = Math.max(0, patch.notificationUnreadCount)
    }
    if (patch.notificationPersistentCount !== undefined) {
      this.notificationPersistentCount = Math.max(0, patch.notificationPersistentCount)
    }

    if (this.active) {
      if (this.shouldPauseAutoHide()) {
        this.clearHideTimer()
        this.expanded = true
        this.applyBoundsAndVisibility()
      } else if (!this.pointerInside && this.config.dock.autoHide === 'hover' && this.expanded) {
        this.scheduleHide()
      }
      this.syncCursorPoll()
      this.emit()
    }
    return this.getState()
  }

  private refreshPointerInsideForMaximized(): void {
    if (!this.suppressedByMaximized || typeof this.deps.getCursorPoint !== 'function') return
    const pt = this.deps.getCursorPoint()
    if (!pt) return
    this.pointerInside = isPointInRect(pt, this.computeMaximizedKeepOpenRect())
  }

  setVoiceActive(active: boolean): OverlayDockState {
    const next = Boolean(active)
    if (this.voiceActive === next) return this.getState()
    this.voiceActive = next
    if (this.active) {
      if (next) {
        this.clearHideTimer()
        this.expanded = true
        this.applyBoundsAndVisibility()
      } else {
        this.refreshPointerInsideForMaximized()
        if (!this.pointerInside && (this.config.dock.autoHide === 'hover' || this.suppressedByMaximized)) {
          this.scheduleHide()
        }
        if (this.suppressedByMaximized && !this.maximizedRevealed) {
          this.applyBoundsAndVisibility()
        }
      }
      this.syncCursorPoll()
      this.emit()
    }
    return this.getState()
  }

  pointerEnter(): OverlayDockState {
    if (!this.active || this.suppressedByFullscreen || this.isHiddenByMaximized()) return this.getState()
    this.pointerInside = true
    this.clearHideTimer()
    if (this.expanded) return this.getState()
    if (this.hoverTimer) return this.getState()
    this.hoverTimer = setTimeout(() => {
      this.hoverTimer = null
      if (!this.active || !this.pointerInside) return
      this.expanded = true
      this.applyBoundsAndVisibility()
      this.syncCursorPoll()
      this.emit()
    }, OVERLAY_DOCK_HOVER_DELAY_MS)
    this.hoverTimer.unref?.()
    return this.getState()
  }

  pointerLeave(): OverlayDockState {
    if (!this.active) return this.getState()
    this.pointerInside = false
    this.clearHoverTimer()
    this.scheduleHide()
    return this.getState()
  }

  setPluginsPopoverOpen(open: boolean): OverlayDockState {
    if (!this.active) return this.getState()
    const next = Boolean(open)
    if (this.pluginsPopoverOpen === next) return this.getState()
    this.pluginsPopoverOpen = next
    const win = this.getWindow()
    if (next) {
      this.clearHideTimer()
      this.clearHoverTimer()
      this.expanded = true
      this.lastPopoverSize = null
      if (win) {
        this.deps.setWindowNoActivate?.(win, false)
      }
      this.applyBoundsAndVisibility()
      const hwnd = win ? this.deps.getWindowHandleString?.(win) ?? null : null
      if (hwnd) {
        this.deps.setOverlayClickCatcher?.(hwnd, [])
      }
    } else {
      this.lastPopoverSize = null
      this.releaseClickCatcherIfOwned()
      if (win) {
        this.deps.setWindowNoActivate?.(win, true)
      }
      this.refreshPointerInsideForMaximized()
      if (this.suppressedByMaximized && !this.pointerInside && !this.shouldPauseMaximizedRehide()) {
        this.maximizedRevealed = false
      }
      if (!this.pointerInside && !this.shouldPauseAutoHide()) {
        this.expanded = false
      }
      this.applyBoundsAndVisibility()
    }
    this.syncCursorPoll()
    this.emit()
    return this.getState()
  }

  resyncClickCatcher(): void {
    if (
      !this.active ||
      !this.pluginsPopoverOpen ||
      this.panicSuspended ||
      this.suppressedByFullscreen
    ) {
      return
    }
    if (this.deps.hasActiveModalOverlay?.()) return
    const win = this.getWindow()
    const hwnd = win ? this.deps.getWindowHandleString?.(win) ?? null : null
    if (hwnd) {
      this.deps.setOverlayClickCatcher?.(hwnd, [])
    }
  }

  handleOutsideClick(): boolean {
    if (!this.pluginsPopoverOpen) return false
    this.setPluginsPopoverOpen(false)
    return true
  }

  openEdgeDock(pluginId: string): boolean {
    if (this.pluginsPopoverOpen) {
      this.setPluginsPopoverOpen(false)
    }
    return Boolean(this.deps.openEdgeDock?.(pluginId))
  }

  setActiveDisplay(displayId: string): void {
    if (!this.active || !displayId || displayId === this.displayId) return
    if (this.pluginsPopoverOpen) return
    this.displayId = displayId
    this.suppressedByFullscreen = this.checkFullscreenSuppression()
    this.suppressedByMaximized = this.checkMaximizedSuppression()
    this.maximizedRevealed = false
    this.clearMaximizedRevealTimer()
    this.applyBoundsAndVisibility()
    this.syncCursorPoll()
    this.emit()
  }

  reportPanelSize(sizeDip: { w: number; h: number }): void {
    if (!this.active || !sizeDip || !(sizeDip.w > 0) || !(sizeDip.h > 0)) return
    const next = { w: Math.round(sizeDip.w), h: Math.round(sizeDip.h) }
    if (this.pluginsPopoverOpen) {
      if (
        this.lastPopoverSize &&
        Math.abs(this.lastPopoverSize.w - next.w) <= 1 &&
        Math.abs(this.lastPopoverSize.h - next.h) <= 1
      ) {
        return
      }
      this.lastPopoverSize = next
    } else {
      if (
        this.lastCapsuleSize &&
        Math.abs(this.lastCapsuleSize.w - next.w) <= 1 &&
        Math.abs(this.lastCapsuleSize.h - next.h) <= 1
      ) {
        return
      }
      this.lastCapsuleSize = next
    }
    this.applyBoundsAndVisibility()
  }

  private checkFullscreenSuppression(): boolean {
    if (!this.config.dock.fullscreenAutoHide) return false
    const boundsPx = this.deps.getDisplayBoundsPx(this.displayId)
    if (!boundsPx) return false
    return Boolean(this.deps.isDisplayCoveredByFullscreen(boundsPx))
  }

  private checkMaximizedSuppression(): boolean {
    if (!this.config.dock.hideOnMaximized) return false
    return Boolean(
      this.deps.isDisplayCoveredByMaximized?.(this.displayId) ||
        this.deps.isOverlayDrawerOpenOnDisplay?.(this.displayId)
    )
  }

  syncFullscreenSuppression(): boolean {
    if (!this.active || this.panicSuspended) return false
    const next = this.checkFullscreenSuppression()
    if (next === this.suppressedByFullscreen) return next
    this.suppressedByFullscreen = next
    if (next) {
      this.maximizedRevealed = false
      this.clearMaximizedRevealTimer()
    }
    if (next && this.pluginsPopoverOpen) {
      this.pluginsPopoverOpen = false
      this.releaseClickCatcherIfOwned()
      const win = this.getWindow()
      if (win) this.deps.setWindowNoActivate?.(win, true)
    }
    this.applyBoundsAndVisibility()
    this.syncCursorPoll()
    this.emit()
    return next
  }

  syncMaximizedSuppression(): boolean {
    if (!this.active || this.panicSuspended) return false
    const next = this.checkMaximizedSuppression()
    if (next === this.suppressedByMaximized) return next
    this.suppressedByMaximized = next
    if (next) {
      this.maximizedRevealed = false
      this.clearMaximizedRevealTimer()
      this.clearHoverTimer()
    } else {
      this.maximizedRevealed = false
      this.clearMaximizedRevealTimer()
      this.clearHideTimer()
      this.expanded = this.shouldPauseAutoHide() || this.pointerInside || this.pluginsPopoverOpen
    }
    this.applyBoundsAndVisibility(true)
    this.syncCursorPoll()
    this.emit()
    return next
  }

  syncTransientPause(): void {
    if (!this.active || this.panicSuspended || !this.suppressedByMaximized) return
    if (this.shouldPauseMaximizedRehide()) {
      this.clearHideTimer()
    } else if (this.maximizedRevealed) {
      this.refreshPointerInsideForMaximized()
      if (!this.pointerInside) this.scheduleHide()
    }
    this.syncCursorPoll()
  }

  dismissMaximizedReveal(): void {
    if (!this.active || this.panicSuspended || !this.suppressedByMaximized || !this.maximizedRevealed) {
      return
    }
    if (this.shouldPauseMaximizedRehide()) return
    this.maximizedRevealed = false
    this.pointerInside = false
    this.clearHideTimer()
    this.clearMaximizedRevealTimer()
    if (!this.shouldPauseAutoHide()) {
      this.expanded = false
    }
    this.applyBoundsAndVisibility()
    this.syncCursorPoll()
    this.emit()
  }

  dispose(): void {
    this.deactivate()
  }
}
