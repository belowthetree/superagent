import type { DeckPhase, OverlayDrawerPhase } from '@superagent/shared'

export interface ChatPrimaryDeckSnapshot {
  phase: 'router-viewer' | 'deck' | 'expanded' | 'desktop'
  hwnd?: string
}

export type ChatReturnTarget =
  | { kind: 'explorer'; displayId?: string; primaryDeck?: ChatPrimaryDeckSnapshot }
  | { kind: 'parked'; displayId: string; hwnd: string; primaryDeck?: ChatPrimaryDeckSnapshot }
  | { kind: 'router-viewer'; displayId: string }
  | { kind: 'desktop'; displayId: string }
  | { kind: 'agent-settings'; primaryDeck?: ChatPrimaryDeckSnapshot }
  | {
      kind: 'deck-page'
      displayId: string
      hwnd: string
      phase: 'deck' | 'expanded'
      primaryDeck?: ChatPrimaryDeckSnapshot
    }
  | { kind: 'window'; hwnd: string; displayId?: string; primaryDeck?: ChatPrimaryDeckSnapshot }

export interface ChatToggleSnapshot {
  primaryDisplayId: string
  primaryDeckActive: boolean
  primaryDeckPhase: DeckPhase | null
  primaryDeckActiveHwnd: string | null
  smartOverlayActive?: boolean
  overlayDrawerPhase?: OverlayDrawerPhase | null
  isAgentHomeFocused: boolean
  isAgentOverlayOpen: boolean
  otherOverlayView: string | null
  isExplorerOpen: boolean
  explorerDisplayId: string | null
  parkedFocus: { displayId: string; hwnd: string } | null
  isAgentSettingsFocused: boolean
  focusedDesktopDisplayId: string | null
  focusedExternalWindow: {
    hwnd: string
    displayId?: string
    deckPhase?: 'deck' | 'expanded'
  } | null
}

export interface ChatToggleDeps {
  getSnapshot: () => ChatToggleSnapshot
  isExternalWindowAlive: (hwnd: string) => boolean
  isParkedWindowAlive: (hwnd: string, displayId: string) => boolean
  isAgentSettingsAlive: () => boolean
  closeExplorerImmediate: () => void
  collapseUnpinnedEdgeDocks: () => void
  dismissOtherOverlay: () => void
  blurParkedFocus: () => void
  focusDeckHome: (primaryDisplayId: string) => void
  openAgentOverlay: () => void
  closeAgentOverlay: () => void
  openOverlayDrawer?: (phase?: 'home' | 'router-viewer') => void
  retractOverlayDrawer?: () => void
  openExplorer: (displayId?: string) => boolean
  focusParkedWindow: (hwnd: string, displayId: string) => boolean
  focusAgentSettings: () => boolean
  focusDesktopWindow: (displayId: string) => void
  focusExternalWindow: (hwnd: string) => boolean
  returnPrimaryDeckFromHome: (options?: {
    displayId?: string
    phase?: 'router-viewer' | 'deck' | 'expanded' | 'desktop'
    hwnd?: string
    focusActive?: boolean
  }) => { returned: boolean; phase: DeckPhase }
  jumpDeckPage: (hwnd: string, displayId: string) => boolean
  now?: () => number
  enterGraceMs?: number
}

export type ChatToggleResult =
  | { action: 'entered'; returnTarget: ChatReturnTarget | null }
  | { action: 'returned'; surface: string }
  | { action: 'noop' }

export class ChatToggleController {
  private readonly deps: ChatToggleDeps
  private readonly now: () => number
  private readonly enterGraceMs: number
  private returnTarget: ChatReturnTarget | null = null
  private enteredAt = 0

  constructor(deps: ChatToggleDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.enterGraceMs = deps.enterGraceMs ?? 250
  }

  getReturnTarget(): ChatReturnTarget | null {
    return this.returnTarget
  }

  clearReturnTarget(options?: { source?: 'external-foreground' }): void {
    if (
      options?.source === 'external-foreground' &&
      this.enteredAt > 0 &&
      this.now() - this.enteredAt < this.enterGraceMs
    ) {
      return
    }
    this.returnTarget = null
    this.enteredAt = 0
  }

  captureOverlayReturnTarget(): void {
    const snap = this.deps.getSnapshot()
    if (!snap.isAgentOverlayOpen) {
      this.returnTarget = this.captureReturnTarget(snap)
      this.enteredAt = this.now()
    }
  }

  captureSmartOverlayReturnTarget(): ChatReturnTarget | null {
    const snap = this.deps.getSnapshot()
    const nextTarget = this.captureReturnTarget(snap)
    this.returnTarget = nextTarget
    this.enteredAt = this.now()
    return nextTarget
  }

  private buildPrimaryDeckSnapshot(snap: ChatToggleSnapshot): ChatPrimaryDeckSnapshot | undefined {
    if (!snap.primaryDeckActive || !snap.primaryDeckPhase || snap.primaryDeckPhase === 'home') {
      return undefined
    }
    return {
      phase: snap.primaryDeckPhase,
      ...(snap.primaryDeckActiveHwnd ? { hwnd: snap.primaryDeckActiveHwnd } : {}),
    }
  }

  private captureReturnTarget(snap: ChatToggleSnapshot): ChatReturnTarget | null {
    if (snap.smartOverlayActive && snap.overlayDrawerPhase === 'router-viewer' && snap.isAgentHomeFocused) {
      return { kind: 'router-viewer', displayId: snap.primaryDisplayId }
    }

    const primaryDeck = this.buildPrimaryDeckSnapshot(snap)

    if (snap.isExplorerOpen) {
      return {
        kind: 'explorer',
        ...(snap.explorerDisplayId ? { displayId: snap.explorerDisplayId } : {}),
        ...(primaryDeck ? { primaryDeck } : {}),
      }
    }

    if (snap.parkedFocus) {
      return {
        kind: 'parked',
        displayId: snap.parkedFocus.displayId,
        hwnd: snap.parkedFocus.hwnd,
        ...(primaryDeck ? { primaryDeck } : {}),
      }
    }

    if (snap.isAgentSettingsFocused) {
      return {
        kind: 'agent-settings',
        ...(primaryDeck ? { primaryDeck } : {}),
      }
    }

    if (snap.focusedExternalWindow) {
      const { hwnd, displayId, deckPhase } = snap.focusedExternalWindow
      if (deckPhase && displayId) {
        if (displayId === snap.primaryDisplayId) {
          return {
            kind: 'deck-page',
            displayId,
            hwnd,
            phase: deckPhase,
          }
        }
        return {
          kind: 'deck-page',
          displayId,
          hwnd,
          phase: deckPhase,
          ...(primaryDeck ? { primaryDeck } : {}),
        }
      }
      return {
        kind: 'window',
        hwnd,
        ...(displayId ? { displayId } : {}),
        ...(primaryDeck ? { primaryDeck } : {}),
      }
    }

    if (snap.primaryDeckActive && snap.primaryDeckPhase === 'router-viewer') {
      return { kind: 'router-viewer', displayId: snap.primaryDisplayId }
    }

    if (snap.primaryDeckActive && snap.primaryDeckPhase === 'desktop') {
      return { kind: 'desktop', displayId: snap.primaryDisplayId }
    }

    if (snap.focusedDesktopDisplayId) {
      return { kind: 'desktop', displayId: snap.focusedDesktopDisplayId }
    }

    if (
      snap.primaryDeckActive &&
      (snap.primaryDeckPhase === 'deck' || snap.primaryDeckPhase === 'expanded') &&
      snap.primaryDeckActiveHwnd
    ) {
      return {
        kind: 'deck-page',
        displayId: snap.primaryDisplayId,
        hwnd: snap.primaryDeckActiveHwnd,
        phase: snap.primaryDeckPhase,
      }
    }

    return null
  }

  private restoreOverlayTarget(target: ChatReturnTarget | null): void {
    if (!target) return
    if (target.kind === 'explorer') {
      this.deps.openExplorer(target.displayId)
      return
    }
    if (target.kind === 'parked') {
      if (this.deps.isParkedWindowAlive(target.hwnd, target.displayId)) {
        this.deps.focusParkedWindow(target.hwnd, target.displayId)
      }
      return
    }
    if (target.kind === 'agent-settings') {
      if (this.deps.isAgentSettingsAlive()) {
        this.deps.focusAgentSettings()
      }
      return
    }
    if (target.kind === 'desktop') {
      this.deps.focusDesktopWindow(target.displayId)
      return
    }
    if (target.kind === 'deck-page') {
      if (this.deps.isExternalWindowAlive(target.hwnd)) {
        if (!this.deps.focusExternalWindow(target.hwnd)) {
          this.deps.jumpDeckPage(target.hwnd, target.displayId)
        }
      }
      return
    }
    if (target.kind === 'window') {
      if (this.deps.isExternalWindowAlive(target.hwnd)) {
        this.deps.focusExternalWindow(target.hwnd)
      }
    }
  }

  private restoreHomeTarget(snap: ChatToggleSnapshot, target: ChatReturnTarget | null): ChatToggleResult {
    if (target) {
      if (target.kind === 'explorer') {
        if (target.primaryDeck) {
          this.deps.returnPrimaryDeckFromHome({
            displayId: snap.primaryDisplayId,
            phase: target.primaryDeck.phase,
            hwnd: target.primaryDeck.hwnd,
            focusActive: false,
          })
        }
        if (this.deps.openExplorer(target.displayId)) {
          return { action: 'returned', surface: 'explorer' }
        }
      } else if (target.kind === 'parked') {
        if (this.deps.isParkedWindowAlive(target.hwnd, target.displayId)) {
          if (target.primaryDeck) {
            this.deps.returnPrimaryDeckFromHome({
              displayId: snap.primaryDisplayId,
              phase: target.primaryDeck.phase,
              hwnd: target.primaryDeck.hwnd,
              focusActive: false,
            })
          }
          if (this.deps.focusParkedWindow(target.hwnd, target.displayId)) {
            return { action: 'returned', surface: 'parked' }
          }
        }
      } else if (target.kind === 'router-viewer') {
        const res = this.deps.returnPrimaryDeckFromHome({
          displayId: target.displayId,
          phase: 'router-viewer',
          focusActive: true,
        })
        if (res.returned) {
          return { action: 'returned', surface: 'router-viewer' }
        }
      } else if (target.kind === 'desktop') {
        const res = this.deps.returnPrimaryDeckFromHome({
          displayId: target.displayId,
          phase: 'desktop',
          focusActive: true,
        })
        this.deps.focusDesktopWindow(target.displayId)
        if (res.returned) {
          return { action: 'returned', surface: 'desktop' }
        }
      } else if (target.kind === 'agent-settings') {
        if (this.deps.isAgentSettingsAlive()) {
          if (target.primaryDeck) {
            this.deps.returnPrimaryDeckFromHome({
              displayId: snap.primaryDisplayId,
              phase: target.primaryDeck.phase,
              hwnd: target.primaryDeck.hwnd,
              focusActive: false,
            })
          }
          if (this.deps.focusAgentSettings()) {
            return { action: 'returned', surface: 'agent-settings' }
          }
        }
      } else if (target.kind === 'deck-page') {
        if (target.displayId === snap.primaryDisplayId) {
          const res = this.deps.returnPrimaryDeckFromHome({
            displayId: snap.primaryDisplayId,
            phase: target.phase,
            hwnd: target.hwnd,
            focusActive: true,
          })
          if (res.returned) {
            return { action: 'returned', surface: 'deck-page' }
          }
        } else if (this.deps.isExternalWindowAlive(target.hwnd)) {
          if (target.primaryDeck) {
            this.deps.returnPrimaryDeckFromHome({
              displayId: snap.primaryDisplayId,
              phase: target.primaryDeck.phase,
              hwnd: target.primaryDeck.hwnd,
              focusActive: false,
            })
          }
          this.deps.jumpDeckPage(target.hwnd, target.displayId)
          return { action: 'returned', surface: 'deck-page' }
        }
      } else if (target.kind === 'window') {
        if (this.deps.isExternalWindowAlive(target.hwnd)) {
          if (target.primaryDeck) {
            this.deps.returnPrimaryDeckFromHome({
              displayId: snap.primaryDisplayId,
              phase: target.primaryDeck.phase,
              hwnd: target.primaryDeck.hwnd,
              focusActive: false,
            })
          }
          this.deps.focusExternalWindow(target.hwnd)
          return { action: 'returned', surface: 'window' }
        }
      }
    }

    const fb = this.deps.returnPrimaryDeckFromHome({
      displayId: snap.primaryDisplayId,
      focusActive: true,
    })
    if (fb.returned) {
      if (fb.phase === 'desktop') {
        this.deps.focusDesktopWindow(snap.primaryDisplayId)
      }
      return { action: 'returned', surface: fb.phase }
    }
    return { action: 'noop' }
  }

  toggle(): ChatToggleResult {
    const snap = this.deps.getSnapshot()

    if (snap.isAgentOverlayOpen) {
      const target = this.returnTarget
      this.returnTarget = null
      this.enteredAt = 0
      this.deps.closeAgentOverlay()
      this.restoreOverlayTarget(target)
      return { action: 'returned', surface: target?.kind ?? 'overlay-dismiss' }
    }

    if (snap.smartOverlayActive) {
      if (snap.overlayDrawerPhase === 'home' && snap.isAgentHomeFocused && !snap.otherOverlayView) {
        const target = this.returnTarget
        this.returnTarget = null
        this.enteredAt = 0
        if (target?.kind === 'router-viewer') {
          this.deps.openOverlayDrawer?.('router-viewer')
          return { action: 'returned', surface: 'router-viewer' }
        }
        if (target?.kind === 'agent-settings' && this.deps.isAgentSettingsAlive()) {
          this.deps.retractOverlayDrawer?.()
          if (this.deps.focusAgentSettings()) {
            return { action: 'returned', surface: 'agent-settings' }
          }
        }
        if (target?.kind === 'window' && this.deps.isExternalWindowAlive(target.hwnd)) {
          this.deps.retractOverlayDrawer?.()
          this.deps.focusExternalWindow(target.hwnd)
          return { action: 'returned', surface: 'window' }
        }
        this.deps.retractOverlayDrawer?.()
        return { action: 'returned', surface: 'retracted' }
      }

      const nextTarget = this.captureReturnTarget(snap)
      this.returnTarget = nextTarget
      this.enteredAt = this.now()
      this.deps.collapseUnpinnedEdgeDocks()
      if (snap.otherOverlayView) {
        this.deps.dismissOtherOverlay()
      }
      this.deps.openOverlayDrawer?.('home')
      return { action: 'entered', returnTarget: nextTarget }
    }

    if (
      snap.primaryDeckActive &&
      snap.primaryDeckPhase === 'home' &&
      snap.isAgentHomeFocused &&
      !snap.otherOverlayView &&
      !snap.isExplorerOpen &&
      !snap.parkedFocus
    ) {
      const target = this.returnTarget
      this.returnTarget = null
      this.enteredAt = 0
      return this.restoreHomeTarget(snap, target)
    }

    const nextTarget = this.captureReturnTarget(snap)
    this.returnTarget = nextTarget
    this.enteredAt = this.now()
    if (snap.isExplorerOpen) {
      this.deps.closeExplorerImmediate()
    }
    this.deps.collapseUnpinnedEdgeDocks()
    if (snap.primaryDeckActive) {
      if (snap.otherOverlayView) {
        this.deps.dismissOtherOverlay()
      }
      if (snap.parkedFocus) {
        this.deps.blurParkedFocus()
      }
      this.deps.focusDeckHome(snap.primaryDisplayId)
    } else {
      this.deps.openAgentOverlay()
    }
    return { action: 'entered', returnTarget: nextTarget }
  }
}
