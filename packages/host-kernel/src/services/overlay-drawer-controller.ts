import {
  DEFAULT_SMART_OVERLAY_CONFIG,
  computeRetractedHandleRectDip,
  reduceOverlayDrawerNavigation,
  type AgentOverlayContext,
  type DeckPagerSide,
  type NativeHookConfig,
  type OverlayDrawerDisplayTarget,
  type OverlayDrawerPhase,
  type OverlayDrawerState,
  type SimpleRect,
  type SmartOverlayConfig,
} from '@superagent/shared'

export type OverlayDrawerBoundsMode = 'hidden' | 'full' | 'peek' | 'thin-handle'

export function buildSmartOverlayHookProfile(
  config: SmartOverlayConfig,
  drawerFocusedAndOpen: boolean,
  opts?: { enableWinE?: boolean }
): NativeHookConfig {
  const wantArrow = Boolean(config.globalWinArrowPull || drawerFocusedAndOpen)
  return {
    altTabEnabled: false,
    winDEnabled: false,
    winEEnabled: Boolean(opts?.enableWinE),
    winSEnabled: true,
    winWEnabled: false,
    winQEnabled: false,
    winTapEnabled: true,
    tilingWinEnabled: false,
    winArrowEnabled: wantArrow,
    startMenuTakeover: true,
    winArrowHorizontalOnly: wantArrow,
  }
}

export interface OverlayDrawerControllerDeps {
  getWorkAreaDip: (displayId: string) => SimpleRect
  getPreferredDisplayId: (target: OverlayDrawerDisplayTarget) => string
  ensureWindow: (displayId: string) => unknown | null
  applyBounds: (rect: SimpleRect) => void
  showWindow: (opts: { focus: boolean }) => void
  hideWindow: () => void
  applyWinArrowHook: (enabled: boolean, horizontalOnly: boolean) => void
  emitState: (state: OverlayDrawerState) => void
  deliverContext?: (displayId: string, ctx: AgentOverlayContext) => void
  onAfterRetract?: (opts: { restoreFocus: boolean }) => void
  onBeforeOpen?: () => void
  isNativeDialogOpen?: () => boolean
  canPrepareOpen?: (displayId: string) => boolean
  openPrepareTimeoutMs?: number
  now?: () => number
  slideDurationMs?: number
  enterGraceMs?: number
  getFallbackDeckPagerSide?: () => DeckPagerSide
  peekWidthDip?: number
}

interface PendingOpenRequest {
  seq: number
  targetPhase: 'home' | 'router-viewer'
  displayId: string
  shouldFocus: boolean
  context?: AgentOverlayContext
  timer: NodeJS.Timeout | null
}

export class OverlayDrawerController {
  private readonly deps: OverlayDrawerControllerDeps
  private readonly now: () => number
  private readonly slideDurationMs: number
  private readonly enterGraceMs: number
  private readonly openPrepareTimeoutMs: number
  private config: SmartOverlayConfig = structuredClone(DEFAULT_SMART_OVERLAY_CONFIG)
  private active = false
  private displayId = 'primary'
  private phase: OverlayDrawerPhase = 'retracted'
  private boundsMode: OverlayDrawerBoundsMode = 'hidden'
  private animating = false
  private drawerFocused = false
  private handleHovered = false
  private lastOpenedAt = 0
  private lastWorkAreaDip: SimpleRect | undefined
  private lastWindowOriginX: number | undefined
  private slideTimer: NodeJS.Timeout | null = null
  private pendingRestoreFocus = false
  private openPrepareSeq = 0
  private pendingOpen: PendingOpenRequest | null = null

  constructor(deps: OverlayDrawerControllerDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.slideDurationMs = deps.slideDurationMs ?? 210
    this.enterGraceMs = deps.enterGraceMs ?? 250
    this.openPrepareTimeoutMs = deps.openPrepareTimeoutMs ?? 0
  }

  isActive(): boolean {
    return this.active
  }

  getBoundsMode(): OverlayDrawerBoundsMode {
    return this.boundsMode
  }

  hasPendingSlideOut(): boolean {
    return this.slideTimer !== null
  }

  hasPendingOpen(): boolean {
    return this.pendingOpen !== null
  }

  private clearPendingOpen(): void {
    if (!this.pendingOpen) return
    if (this.pendingOpen.timer) {
      clearTimeout(this.pendingOpen.timer)
    }
    this.pendingOpen = null
  }

  private commitOpen(req: {
    targetPhase: 'home' | 'router-viewer'
    shouldFocus: boolean
    context?: AgentOverlayContext
  }): void {
    this.clearPendingOpen()
    const wa = this.deps.getWorkAreaDip(this.displayId)
    const pagerSide = this.getEffectivePagerSide()
    const fullRect = this.getFullDrawerRect(wa, pagerSide)
    this.lastWorkAreaDip = { ...wa }
    this.lastWindowOriginX = fullRect.x - wa.x
    this.phase = req.targetPhase
    this.boundsMode = 'full'
    this.lastOpenedAt = this.now()
    this.deps.applyBounds(fullRect)
    this.deps.showWindow({ focus: req.shouldFocus })
    this.drawerFocused = req.shouldFocus
    this.syncWinArrowHook()
    if (req.context) {
      this.deps.deliverContext?.(this.displayId, req.context)
    }
    this.emit()
  }

  notifyOpenPrepared(seq: number): boolean {
    if (!this.active || !this.pendingOpen || this.pendingOpen.seq !== seq) {
      return false
    }
    const pending = this.pendingOpen
    this.commitOpen({
      targetPhase: pending.targetPhase,
      shouldFocus: pending.shouldFocus,
      context: pending.context,
    })
    return true
  }

  getConfig(): SmartOverlayConfig {
    return structuredClone(this.config)
  }

  private getEffectivePagerSide(): DeckPagerSide {
    return this.config.pagerSide ?? this.deps.getFallbackDeckPagerSide?.() ?? 'right'
  }

  private getPeekWidthDip(): number {
    return this.deps.peekWidthDip ?? 48
  }

  private getFullDrawerRect(wa: SimpleRect, pagerSide: DeckPagerSide): SimpleRect {
    const drawerW = Math.max(1, Math.round(wa.w * this.config.drawerWidthRatio))
    const x = pagerSide === 'left' ? wa.x + wa.w - drawerW : wa.x
    return { x, y: wa.y, w: drawerW, h: wa.h }
  }

  private clearSlideTimer(): void {
    if (this.slideTimer) {
      clearTimeout(this.slideTimer)
      this.slideTimer = null
    }
  }

  private syncWinArrowHook(): void {
    if (!this.active) return
    const wantArrow = Boolean(
      this.config.globalWinArrowPull || (this.phase !== 'retracted' && this.drawerFocused)
    )
    this.deps.applyWinArrowHook(wantArrow, wantArrow)
  }

  private applyRetractedGeometry(): void {
    const wa = this.deps.getWorkAreaDip(this.displayId)
    const pagerSide = this.getEffectivePagerSide()
    this.lastWorkAreaDip = { ...wa }
    const handleRect = computeRetractedHandleRectDip(
      wa,
      this.config.retractedEdgeMode,
      pagerSide,
      this.getPeekWidthDip(),
      this.handleHovered
    )
    if (!handleRect) {
      this.boundsMode = 'hidden'
      this.lastWindowOriginX = 0
      this.deps.hideWindow()
      return
    }
    this.boundsMode = this.config.retractedEdgeMode === 'peek' ? 'peek' : 'thin-handle'
    this.lastWindowOriginX = handleRect.x - wa.x
    this.deps.applyBounds(handleRect)
    this.deps.showWindow({ focus: false })
  }

  getState(): OverlayDrawerState {
    return {
      active: this.active,
      displayId: this.displayId,
      phase: this.phase,
      pagerSide: this.getEffectivePagerSide(),
      retractedEdgeMode: this.config.retractedEdgeMode,
      peekWidthDip: this.getPeekWidthDip(),
      drawerWidthRatio: this.config.drawerWidthRatio,
      animating: this.animating,
      ...(this.lastWorkAreaDip ? { workAreaDip: { ...this.lastWorkAreaDip } } : {}),
      ...(this.lastWindowOriginX !== undefined ? { windowOriginX: this.lastWindowOriginX } : {}),
      ...(this.pendingOpen ? { preparingOpenSeq: this.pendingOpen.seq } : {}),
    }
  }

  private emit(): void {
    this.deps.emitState(this.getState())
  }

  activate(opts?: {
    displayId?: string
    config?: SmartOverlayConfig
    initialPhase?: OverlayDrawerPhase
  }): OverlayDrawerState {
    this.clearPendingOpen()
    this.clearSlideTimer()
    if (opts?.config) this.config = structuredClone(opts.config)
    this.active = true
    this.displayId =
      opts?.displayId ?? this.deps.getPreferredDisplayId(this.config.drawerDisplayTarget)
    this.phase = opts?.initialPhase ?? 'retracted'
    this.animating = false
    this.handleHovered = false
    this.drawerFocused = false
    this.deps.ensureWindow(this.displayId)

    if (this.phase === 'retracted') {
      this.applyRetractedGeometry()
    } else {
      const wa = this.deps.getWorkAreaDip(this.displayId)
      const pagerSide = this.getEffectivePagerSide()
      const fullRect = this.getFullDrawerRect(wa, pagerSide)
      this.lastWorkAreaDip = { ...wa }
      this.lastWindowOriginX = fullRect.x - wa.x
      this.boundsMode = 'full'
      this.lastOpenedAt = this.now()
      this.deps.applyBounds(fullRect)
      this.deps.showWindow({ focus: true })
      this.drawerFocused = true
    }

    this.syncWinArrowHook()
    this.emit()
    return this.getState()
  }

  deactivate(): OverlayDrawerState {
    this.clearPendingOpen()
    this.clearSlideTimer()
    this.pendingRestoreFocus = false
    this.active = false
    this.phase = 'retracted'
    this.boundsMode = 'hidden'
    this.animating = false
    this.drawerFocused = false
    this.handleHovered = false
    this.deps.hideWindow()
    this.emit()
    return this.getState()
  }

  setConfig(next: SmartOverlayConfig): OverlayDrawerState {
    this.config = structuredClone(next)
    if (!this.active) return this.getState()
    const prevDisplayId = this.displayId
    const targetDisplay = this.deps.getPreferredDisplayId(this.config.drawerDisplayTarget)
    if (this.pendingOpen) {
      if (targetDisplay !== prevDisplayId) {
        this.displayId = targetDisplay
        this.deps.ensureWindow(this.displayId)
        const pending = this.pendingOpen
        this.commitOpen({
          targetPhase: pending.targetPhase,
          shouldFocus: pending.shouldFocus,
          context: pending.context,
        })
        return this.getState()
      }
      this.syncWinArrowHook()
      this.emit()
      return this.getState()
    }
    if (this.phase === 'retracted') {
      this.displayId = targetDisplay
      if (this.displayId !== prevDisplayId) {
        this.deps.ensureWindow(this.displayId)
      }
      this.applyRetractedGeometry()
    } else {
      const wa = this.deps.getWorkAreaDip(this.displayId)
      const pagerSide = this.getEffectivePagerSide()
      const fullRect = this.getFullDrawerRect(wa, pagerSide)
      this.lastWorkAreaDip = { ...wa }
      this.lastWindowOriginX = fullRect.x - wa.x
      this.boundsMode = 'full'
      this.deps.applyBounds(fullRect)
    }
    this.syncWinArrowHook()
    this.emit()
    return this.getState()
  }

  toggle(
    targetPhase: 'home' | 'router-viewer' = 'home',
    opts?: { context?: AgentOverlayContext; focus?: boolean }
  ): OverlayDrawerState {
    if (!this.active) return this.getState()
    const effectivePhase = this.pendingOpen ? this.pendingOpen.targetPhase : this.phase
    const next = reduceOverlayDrawerNavigation(
      effectivePhase,
      { type: 'toggle', target: targetPhase },
      this.getEffectivePagerSide()
    )
    return this.setPhase(next.phase, {
      context: next.phase === 'retracted' ? undefined : opts?.context,
      focus: opts?.focus,
      restoreFocus: next.phase === 'retracted',
    })
  }

  setPhase(
    phase: OverlayDrawerPhase,
    opts?: {
      context?: AgentOverlayContext
      restoreFocus?: boolean
      animate?: boolean
      focus?: boolean
    }
  ): OverlayDrawerState {
    if (!this.active) return this.getState()

    if (phase === 'retracted') {
      this.clearPendingOpen()
      const wasFull = this.boundsMode === 'full' || this.phase !== 'retracted'
      this.phase = 'retracted'
      this.drawerFocused = false
      this.handleHovered = false
      this.syncWinArrowHook()

      const shouldAnimate =
        opts?.animate !== false && this.slideDurationMs > 0 && wasFull
      if (shouldAnimate) {
        this.clearSlideTimer()
        this.animating = true
        this.pendingRestoreFocus = Boolean(opts?.restoreFocus)
        this.emit()
        this.slideTimer = setTimeout(() => {
          this.slideTimer = null
          const restoreFocus = this.pendingRestoreFocus
          this.pendingRestoreFocus = false
          this.animating = false
          if (!this.active || this.phase !== 'retracted') return
          this.applyRetractedGeometry()
          this.emit()
          if (restoreFocus) {
            this.deps.onAfterRetract?.({ restoreFocus: true })
          }
        }, this.slideDurationMs)
        this.slideTimer.unref?.()
        return this.getState()
      }

      this.clearSlideTimer()
      this.pendingRestoreFocus = false
      this.animating = false
      this.applyRetractedGeometry()
      this.emit()
      if (opts?.restoreFocus) {
        this.deps.onAfterRetract?.({ restoreFocus: true })
      }
      return this.getState()
    }

    // Opening into 'home' or 'router-viewer'
    if (this.pendingOpen) {
      this.pendingOpen.targetPhase = phase
      this.pendingOpen.shouldFocus = opts?.focus !== false
      if (opts?.context) {
        this.pendingOpen.context = opts.context
      }
      return this.getState()
    }

    const wasRetracted = this.phase === 'retracted'
    const prevBoundsMode = this.boundsMode
    const prevDisplayId = this.displayId
    this.clearSlideTimer()
    this.pendingRestoreFocus = false
    this.animating = false
    this.handleHovered = false
    if (wasRetracted) {
      this.displayId = this.deps.getPreferredDisplayId(this.config.drawerDisplayTarget)
      this.deps.onBeforeOpen?.()
    }
    this.deps.ensureWindow(this.displayId)
    const shouldFocus = opts?.focus !== false
    const pagerSide = this.getEffectivePagerSide()
    const displayChanged = this.displayId !== prevDisplayId
    const needsPrepareOpen =
      wasRetracted &&
      (prevBoundsMode === 'thin-handle' ||
        (prevBoundsMode === 'peek' && pagerSide === 'left')) &&
      !displayChanged &&
      this.openPrepareTimeoutMs > 0 &&
      Boolean(this.deps.canPrepareOpen?.(this.displayId))

    if (needsPrepareOpen) {
      const seq = ++this.openPrepareSeq
      const timer = setTimeout(() => {
        this.notifyOpenPrepared(seq)
      }, this.openPrepareTimeoutMs)
      timer.unref?.()
      this.pendingOpen = {
        seq,
        targetPhase: phase,
        displayId: this.displayId,
        shouldFocus,
        context: opts?.context,
        timer,
      }
      this.emit()
      return this.getState()
    }

    this.commitOpen({
      targetPhase: phase,
      shouldFocus,
      context: opts?.context,
    })
    return this.getState()
  }

  navigate(dir: 'l' | 'r'): OverlayDrawerState {
    if (!this.active) return this.getState()
    const effectivePhase = this.pendingOpen ? this.pendingOpen.targetPhase : this.phase
    const next = reduceOverlayDrawerNavigation(
      effectivePhase,
      { type: 'nav', dir },
      this.getEffectivePagerSide()
    )
    if (!next.changed) return this.getState()
    return this.setPhase(next.phase, { restoreFocus: next.phase === 'retracted' })
  }

  setHandleHovered(hovered: boolean): void {
    if (this.pendingOpen) return
    if (
      !this.active ||
      this.phase !== 'retracted' ||
      this.config.retractedEdgeMode !== 'thin-handle'
    ) {
      return
    }
    const next = Boolean(hovered)
    if (this.handleHovered === next) return
    this.handleHovered = next
    this.applyRetractedGeometry()
  }

  setDrawerFocused(focused: boolean): void {
    const next = Boolean(focused)
    if (this.drawerFocused === next) return
    this.drawerFocused = next
    this.syncWinArrowHook()
  }

  handleExternalForeground(
    _hwnd: string,
    opts?: { isShellWindow?: boolean }
  ): boolean {
    if (
      !this.active ||
      this.phase === 'retracted' ||
      !this.config.autoRetractOnBlur ||
      opts?.isShellWindow ||
      this.deps.isNativeDialogOpen?.()
    ) {
      return false
    }
    if (this.lastOpenedAt > 0 && this.now() - this.lastOpenedAt < this.enterGraceMs) {
      return false
    }
    this.setPhase('retracted', { restoreFocus: false })
    return true
  }

  reconcileDisplay(displayId?: string): void {
    if (!this.active) return
    const prevDisplayId = this.displayId
    if (displayId) {
      this.displayId = displayId
    } else {
      this.displayId = this.deps.getPreferredDisplayId(this.config.drawerDisplayTarget)
    }
    const displayChanged = this.displayId !== prevDisplayId
    if (displayChanged) {
      this.deps.ensureWindow(this.displayId)
    }
    if (this.pendingOpen) {
      if (displayChanged) {
        const pending = this.pendingOpen
        this.commitOpen({
          targetPhase: pending.targetPhase,
          shouldFocus: pending.shouldFocus,
          context: pending.context,
        })
      }
      return
    }
    if (this.phase === 'retracted') {
      if (!this.animating) this.applyRetractedGeometry()
    } else {
      const wa = this.deps.getWorkAreaDip(this.displayId)
      const pagerSide = this.getEffectivePagerSide()
      const fullRect = this.getFullDrawerRect(wa, pagerSide)
      this.lastWorkAreaDip = { ...wa }
      this.lastWindowOriginX = fullRect.x - wa.x
      this.deps.applyBounds(fullRect)
      if (displayChanged) {
        this.deps.showWindow({ focus: this.drawerFocused })
      }
    }
    this.emit()
  }

  dispose(): void {
    this.clearPendingOpen()
    this.clearSlideTimer()
    this.active = false
    this.animating = false
    this.drawerFocused = false
    this.boundsMode = 'hidden'
  }
}
