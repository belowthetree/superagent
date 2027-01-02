import type { DeckPhase, OverlayDrawerPhase } from '@superagent/shared'

export type OverlayReturnTarget =
  | { kind: 'explorer'; displayId?: string }
  | { kind: 'parked'; displayId: string; hwnd: string }
  | { kind: 'agent-settings' }
  | { kind: 'edge-dock'; pluginId: string; focusTier2?: boolean }
  | { kind: 'agent-home'; displayId: string }
  | { kind: 'desktop'; displayId: string; tier2PluginId?: string }
  | {
      kind: 'external'
      hwnd: string
      rootOwnerHwnd?: string
      fallbackDisplayId?: string
    }

export interface OverlayFocusSnapshot {
  primaryDisplayId: string
  targetDisplayId: string
  isExplorerOpen: boolean
  explorerDisplayId: string | null
  isExplorerFocused: boolean
  parkedFocus: { displayId: string; hwnd: string } | null
  isAgentSettingsFocused: boolean
  focusedRetainedEdgeDock: { pluginId: string; focusTier2?: boolean } | null
  focusedAgentHomeDisplayId: string | null
  focusedDesktop: {
    displayId: string
    tier2PluginId?: string
    deckPhase?: DeckPhase | null
    deckActiveHwnd?: string | null
  } | null
  focusedExternalWindow: {
    hwnd: string
    rootOwnerHwnd?: string
    displayId?: string
  } | null
  primaryDeckActive: boolean
  primaryDeckPhase: DeckPhase | null
  primaryAgentHomeFull: boolean
  smartOverlayActive?: boolean
  overlayDrawerPhase?: OverlayDrawerPhase | null
  overlayDrawerDisplayId?: string | null
  targetDeckActive: boolean
  targetDeckPhase: DeckPhase | null
  targetDeckActiveHwnd: string | null
  isShowDesktopActive: boolean
  wmFocusedHwnd: string | null
  mruExternalHwnd: string | null
}

export interface OverlayFallbackContext {
  displayId: string
  deckActive: boolean
  deckHasHome: boolean
  deckPhase: DeckPhase | null
  deckActiveHwnd: string | null
  smartOverlayActive?: boolean
  overlayDrawerPhase?: OverlayDrawerPhase | null
  overlayDrawerDisplayId?: string | null
  isShowDesktopActive: boolean
  wmFocusedHwnd: string | null
  mruExternalHwnd: string | null
}

export interface OverlayFocusDeps {
  getSnapshot: (targetDisplayId?: string) => OverlayFocusSnapshot
  getFallbackContext: (displayId?: string) => OverlayFallbackContext
  isExternalWindowAlive: (hwnd: string) => boolean
  isParkedWindowAlive: (hwnd: string, displayId: string) => boolean
  isAgentSettingsAlive: () => boolean
  focusExternalWindow: (hwnd: string) => boolean
  focusExplorer: (displayId?: string) => boolean
  focusParkedWindow: (hwnd: string, displayId: string) => boolean
  focusAgentSettings: () => boolean
  focusEdgeDock: (pluginId: string, focusTier2: boolean) => boolean
  focusAgentHome: (displayId: string) => boolean
  focusDesktopWindow: (displayId: string, tier2PluginId?: string) => boolean
  now?: () => number
  enterGraceMs?: number
}

export interface OverlayFocusRestoreResult {
  restored: boolean
  surface: string | null
}

export class OverlayFocusController {
  private readonly deps: OverlayFocusDeps
  private readonly now: () => number
  private readonly enterGraceMs: number
  private returnTarget: OverlayReturnTarget | null = null
  private enteredAt = 0
  private overlayTookFocus = false

  constructor(deps: OverlayFocusDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.enterGraceMs = deps.enterGraceMs ?? 250
  }

  getReturnTarget(): OverlayReturnTarget | null {
    return this.returnTarget
  }

  didOverlayTakeFocus(): boolean {
    return this.overlayTookFocus
  }

  clearReturnTarget(): void {
    this.returnTarget = null
    this.enteredAt = 0
    this.overlayTookFocus = false
  }

  onOverlayOpening(options: {
    wasOverlayOpen: boolean
    shouldFocus: boolean
    targetDisplayId?: string
  }): OverlayReturnTarget | null {
    if (!options.wasOverlayOpen) {
      const snap = this.deps.getSnapshot(options.targetDisplayId)
      this.returnTarget = this.captureReturnTarget(snap)
      this.enteredAt = this.now()
      this.overlayTookFocus = options.shouldFocus
      return this.returnTarget
    }
    if (options.shouldFocus) {
      this.overlayTookFocus = true
    }
    return this.returnTarget
  }

  onExternalForeground(
    hwnd: string,
    options?: { rootOwnerHwnd?: string; displayId?: string }
  ): void {
    if (!hwnd || hwnd === '0') return
    if (this.enteredAt > 0 && this.now() - this.enteredAt < this.enterGraceMs) {
      return
    }
    this.returnTarget = {
      kind: 'external',
      hwnd,
      ...(options?.rootOwnerHwnd ? { rootOwnerHwnd: options.rootOwnerHwnd } : {}),
      ...(options?.displayId ? { fallbackDisplayId: options.displayId } : {}),
    }
  }

  restoreOnClose(options?: {
    restoreFocus?: boolean
    displayId?: string
  }): OverlayFocusRestoreResult {
    const target = this.returnTarget
    const tookFocus = this.overlayTookFocus
    this.returnTarget = null
    this.enteredAt = 0
    this.overlayTookFocus = false

    if (options?.restoreFocus === false || !tookFocus) {
      return { restored: false, surface: null }
    }

    if (!target) {
      return this.restoreFallback(options?.displayId)
    }

    if (target.kind === 'explorer') {
      if (this.deps.focusExplorer(target.displayId)) {
        return { restored: true, surface: 'explorer' }
      }
      return this.restoreFallback(target.displayId ?? options?.displayId)
    }

    if (target.kind === 'parked') {
      if (
        this.deps.isParkedWindowAlive(target.hwnd, target.displayId) &&
        this.deps.focusParkedWindow(target.hwnd, target.displayId)
      ) {
        return { restored: true, surface: 'parked' }
      }
      return this.restoreFallback(target.displayId)
    }

    if (target.kind === 'agent-settings') {
      if (this.deps.isAgentSettingsAlive() && this.deps.focusAgentSettings()) {
        return { restored: true, surface: 'agent-settings' }
      }
      return this.restoreFallback(options?.displayId)
    }

    if (target.kind === 'edge-dock') {
      if (this.deps.focusEdgeDock(target.pluginId, Boolean(target.focusTier2))) {
        return { restored: true, surface: 'edge-dock' }
      }
      return this.restoreFallback(options?.displayId)
    }

    if (target.kind === 'agent-home') {
      if (this.deps.focusAgentHome(target.displayId)) {
        return { restored: true, surface: 'agent-home' }
      }
      return this.restoreFallback(target.displayId)
    }

    if (target.kind === 'desktop') {
      if (this.deps.focusDesktopWindow(target.displayId, target.tier2PluginId)) {
        return { restored: true, surface: 'desktop' }
      }
      return { restored: false, surface: null }
    }

    if (target.kind === 'external') {
      if (
        this.deps.isExternalWindowAlive(target.hwnd) &&
        this.deps.focusExternalWindow(target.hwnd)
      ) {
        return { restored: true, surface: 'external' }
      }
      if (
        target.rootOwnerHwnd &&
        target.rootOwnerHwnd !== target.hwnd &&
        this.deps.isExternalWindowAlive(target.rootOwnerHwnd) &&
        this.deps.focusExternalWindow(target.rootOwnerHwnd)
      ) {
        return { restored: true, surface: 'external-owner' }
      }
      return this.restoreFallback(target.fallbackDisplayId ?? options?.displayId)
    }

    return { restored: false, surface: null }
  }

  private captureReturnTarget(snap: OverlayFocusSnapshot): OverlayReturnTarget | null {
    if (snap.isAgentSettingsFocused) {
      return { kind: 'agent-settings' }
    }

    if (snap.focusedRetainedEdgeDock) {
      return {
        kind: 'edge-dock',
        pluginId: snap.focusedRetainedEdgeDock.pluginId,
        ...(snap.focusedRetainedEdgeDock.focusTier2 ? { focusTier2: true } : {}),
      }
    }

    if (snap.parkedFocus) {
      return {
        kind: 'parked',
        displayId: snap.parkedFocus.displayId,
        hwnd: snap.parkedFocus.hwnd,
      }
    }

    if (snap.focusedExternalWindow) {
      return {
        kind: 'external',
        hwnd: snap.focusedExternalWindow.hwnd,
        ...(snap.focusedExternalWindow.rootOwnerHwnd
          ? { rootOwnerHwnd: snap.focusedExternalWindow.rootOwnerHwnd }
          : {}),
        fallbackDisplayId: snap.focusedExternalWindow.displayId ?? snap.targetDisplayId,
      }
    }

    if (snap.isExplorerOpen && snap.isExplorerFocused) {
      return {
        kind: 'explorer',
        ...(snap.explorerDisplayId ? { displayId: snap.explorerDisplayId } : {}),
      }
    }

    if (snap.focusedAgentHomeDisplayId) {
      return { kind: 'agent-home', displayId: snap.focusedAgentHomeDisplayId }
    }

    if (snap.focusedDesktop) {
      if (
        !snap.focusedDesktop.tier2PluginId &&
        snap.focusedDesktop.deckPhase === 'deck' &&
        snap.focusedDesktop.deckActiveHwnd
      ) {
        return {
          kind: 'external',
          hwnd: snap.focusedDesktop.deckActiveHwnd,
          fallbackDisplayId: snap.focusedDesktop.displayId,
        }
      }
      return {
        kind: 'desktop',
        displayId: snap.focusedDesktop.displayId,
        ...(snap.focusedDesktop.tier2PluginId
          ? { tier2PluginId: snap.focusedDesktop.tier2PluginId }
          : {}),
      }
    }

    if (snap.isExplorerOpen) {
      return {
        kind: 'explorer',
        ...(snap.explorerDisplayId ? { displayId: snap.explorerDisplayId } : {}),
      }
    }

    if (
      (snap.targetDeckActive && snap.targetDeckPhase === 'desktop') ||
      (!snap.targetDeckActive && snap.isShowDesktopActive)
    ) {
      return { kind: 'desktop', displayId: snap.targetDisplayId }
    }

    if (snap.wmFocusedHwnd && this.deps.isExternalWindowAlive(snap.wmFocusedHwnd)) {
      return {
        kind: 'external',
        hwnd: snap.wmFocusedHwnd,
        fallbackDisplayId: snap.targetDisplayId,
      }
    }

    if (
      snap.smartOverlayActive &&
      (snap.overlayDrawerPhase === 'home' || snap.overlayDrawerPhase === 'router-viewer') &&
      snap.primaryAgentHomeFull
    ) {
      return { kind: 'agent-home', displayId: snap.overlayDrawerDisplayId ?? snap.primaryDisplayId }
    }

    if (
      snap.primaryDeckActive &&
      (snap.primaryDeckPhase === 'home' || snap.primaryDeckPhase === 'router-viewer') &&
      snap.primaryAgentHomeFull
    ) {
      return { kind: 'agent-home', displayId: snap.primaryDisplayId }
    }

    if (
      snap.targetDeckActive &&
      (snap.targetDeckPhase === 'deck' || snap.targetDeckPhase === 'expanded') &&
      snap.targetDeckActiveHwnd &&
      this.deps.isExternalWindowAlive(snap.targetDeckActiveHwnd)
    ) {
      return {
        kind: 'external',
        hwnd: snap.targetDeckActiveHwnd,
        fallbackDisplayId: snap.targetDisplayId,
      }
    }

    const primaryInNonExternalPhase =
      snap.primaryDeckActive &&
      (snap.primaryDeckPhase === 'home' ||
        snap.primaryDeckPhase === 'router-viewer' ||
        snap.primaryDeckPhase === 'desktop')

    if (
      snap.mruExternalHwnd &&
      !snap.isShowDesktopActive &&
      !primaryInNonExternalPhase &&
      this.deps.isExternalWindowAlive(snap.mruExternalHwnd)
    ) {
      return {
        kind: 'external',
        hwnd: snap.mruExternalHwnd,
        fallbackDisplayId: snap.targetDisplayId,
      }
    }

    if (
      snap.primaryDeckActive &&
      snap.targetDisplayId === snap.primaryDisplayId &&
      snap.primaryAgentHomeFull
    ) {
      return { kind: 'agent-home', displayId: snap.primaryDisplayId }
    }

    if (snap.smartOverlayActive) {
      if (snap.mruExternalHwnd && this.deps.isExternalWindowAlive(snap.mruExternalHwnd)) {
        return {
          kind: 'external',
          hwnd: snap.mruExternalHwnd,
          fallbackDisplayId: snap.targetDisplayId,
        }
      }
      return null
    }

    return { kind: 'desktop', displayId: snap.targetDisplayId }
  }

  private restoreFallback(displayId?: string): OverlayFocusRestoreResult {
    const ctx = this.deps.getFallbackContext(displayId)
    if (ctx.smartOverlayActive) {
      if (
        (ctx.overlayDrawerPhase === 'home' || ctx.overlayDrawerPhase === 'router-viewer') &&
        this.deps.focusAgentHome(ctx.overlayDrawerDisplayId ?? ctx.displayId)
      ) {
        return { restored: true, surface: 'agent-home' }
      }
      if (
        ctx.mruExternalHwnd &&
        this.deps.isExternalWindowAlive(ctx.mruExternalHwnd) &&
        this.deps.focusExternalWindow(ctx.mruExternalHwnd)
      ) {
        return { restored: true, surface: 'external-fallback' }
      }
      return { restored: false, surface: null }
    }
    if (ctx.deckActive) {
      if (
        (ctx.deckPhase === 'home' || ctx.deckPhase === 'router-viewer') &&
        ctx.deckHasHome &&
        this.deps.focusAgentHome(ctx.displayId)
      ) {
        return { restored: true, surface: 'agent-home' }
      }
      if (ctx.deckPhase === 'desktop') {
        if (this.deps.focusDesktopWindow(ctx.displayId)) {
          return { restored: true, surface: 'desktop' }
        }
        return { restored: false, surface: null }
      }
      if (
        ctx.deckActiveHwnd &&
        this.deps.isExternalWindowAlive(ctx.deckActiveHwnd) &&
        this.deps.focusExternalWindow(ctx.deckActiveHwnd)
      ) {
        return { restored: true, surface: 'external-fallback' }
      }
      if (ctx.deckHasHome && this.deps.focusAgentHome(ctx.displayId)) {
        return { restored: true, surface: 'agent-home' }
      }
      if (this.deps.focusDesktopWindow(ctx.displayId)) {
        return { restored: true, surface: 'desktop' }
      }
      return { restored: false, surface: null }
    }

    if (!ctx.isShowDesktopActive) {
      if (
        ctx.wmFocusedHwnd &&
        this.deps.isExternalWindowAlive(ctx.wmFocusedHwnd) &&
        this.deps.focusExternalWindow(ctx.wmFocusedHwnd)
      ) {
        return { restored: true, surface: 'external-fallback' }
      }
      if (
        ctx.mruExternalHwnd &&
        this.deps.isExternalWindowAlive(ctx.mruExternalHwnd) &&
        this.deps.focusExternalWindow(ctx.mruExternalHwnd)
      ) {
        return { restored: true, surface: 'external-fallback' }
      }
    }

    if (this.deps.focusDesktopWindow(ctx.displayId)) {
      return { restored: true, surface: 'desktop' }
    }
    return { restored: false, surface: null }
  }
}
