import type { OsWindowInfo, WindowSwitcherState } from '@superagent/shared'

export type SwitcherNavDir = 'left' | 'right' | 'up' | 'down' | 'home' | 'end'

export interface WindowSwitcherDeps {
  listWindows: () => Promise<OsWindowInfo[]>
  listWindowsSync?: () => OsWindowInfo[]
  hydrateIcons?: (wins: OsWindowInfo[]) => Promise<boolean>
  focusWindow: (hwnd: string) => boolean
  closeWindow: (hwnd: string) => boolean
  setOverlayVisible: (visible: boolean, mode?: 'alt-hold' | 'manual') => void
  emitState: (state: WindowSwitcherState) => void
  resetHookSession: () => void
  columns?: number
  showDelayMs?: number
}

function computeInitialIndex(windows: OsWindowInfo[], shift: boolean): number {
  if (windows.length === 0) return 0
  if (shift) return windows.length - 1
  if (windows.some((w) => w.isForeground === true)) {
    return windows.length > 1 ? 1 : 0
  }
  if (windows.every((w) => w.isForeground === false)) {
    // Desktop / shell focused: jump straight to most recently used app window
    return 0
  }
  // Legacy mock windows where isForeground is omitted
  return windows.length > 1 ? 1 : 0
}

/**
 * Pure state machine driving native Windows/macOS-style Alt+Tab, sticky Ctrl+Alt+Tab,
 * and manual Window Switcher.
 * Safe against async race conditions (e.g. Alt released before window enumeration finishes)
 * and flicker-free on quick taps via configurable `showDelayMs`.
 */
export class WindowSwitcherController {
  private readonly deps: WindowSwitcherDeps
  private readonly columns: number
  private readonly showDelayMs: number
  private state: WindowSwitcherState = {
    active: false,
    interactiveMode: 'alt-hold',
    windows: [],
    selectedIndex: 0,
  }
  private sessionSeq = 0
  private enumerating = false
  private overlayShown = false
  private showTimer: NodeJS.Timeout | null = null
  private pendingNavDelta = 0
  private pendingRelease = false
  private pendingConfirm = false

  constructor(deps: WindowSwitcherDeps) {
    this.deps = deps
    this.columns = Math.max(1, deps.columns ?? 4)
    this.showDelayMs = Math.max(0, deps.showDelayMs ?? 0)
  }

  getState(): WindowSwitcherState {
    return {
      ...this.state,
      windows: [...this.state.windows],
    }
  }

  private clearShowTimer(): void {
    if (this.showTimer) {
      clearTimeout(this.showTimer)
      this.showTimer = null
    }
  }

  private revealOverlayNow(mode: 'alt-hold' | 'manual'): void {
    this.clearShowTimer()
    if (!this.overlayShown) {
      this.overlayShown = true
      this.deps.setOverlayVisible(true, mode)
    }
  }

  private hideOverlayIfShown(): void {
    this.clearShowTimer()
    if (this.overlayShown) {
      this.overlayShown = false
      this.deps.setOverlayVisible(false)
    }
  }

  private startIconHydration(seq: number, windows: OsWindowInfo[]): void {
    if (!this.deps.hydrateIcons) return
    void this.deps
      .hydrateIcons(windows)
      .then((changed) => {
        if (changed && seq === this.sessionSeq && this.state.active) {
          this.deps.emitState(this.getState())
        }
      })
      .catch(() => undefined)
  }

  async openManual(): Promise<WindowSwitcherState> {
    return this.openSticky(false)
  }

  async openSticky(shift = false): Promise<WindowSwitcherState> {
    const seq = ++this.sessionSeq
    this.clearShowTimer()
    this.pendingNavDelta = 0
    this.pendingRelease = false
    this.pendingConfirm = false

    let windows: OsWindowInfo[]
    if (this.deps.listWindowsSync) {
      this.enumerating = false
      windows = this.deps.listWindowsSync()
    } else {
      this.enumerating = true
      windows = await this.deps.listWindows()
      if (seq !== this.sessionSeq) return this.getState()
      this.enumerating = false
    }

    if (windows.length === 0) {
      this.cancel()
      return this.getState()
    }

    this.state = {
      active: true,
      interactiveMode: 'manual',
      windows,
      selectedIndex: computeInitialIndex(windows, shift),
    }
    this.revealOverlayNow('manual')
    this.deps.emitState(this.getState())
    this.startIconHydration(seq, windows)
    return this.getState()
  }

  async onAltTab(shift: boolean): Promise<WindowSwitcherState> {
    if (!this.state.active && !this.enumerating) {
      const seq = ++this.sessionSeq
      this.pendingNavDelta = 0
      this.pendingRelease = false
      this.pendingConfirm = false

      if (this.deps.listWindowsSync) {
        const windows = this.deps.listWindowsSync()
        if (windows.length === 0) {
          this.cancel()
          return this.getState()
        }
        const initialIndex = computeInitialIndex(windows, shift)
        this.state = {
          active: true,
          interactiveMode: 'alt-hold',
          windows,
          selectedIndex: initialIndex,
        }
        if (this.showDelayMs > 0) {
          this.showTimer = setTimeout(() => {
            this.showTimer = null
            if (seq === this.sessionSeq && this.state.active) {
              this.revealOverlayNow('alt-hold')
            }
          }, this.showDelayMs)
        } else {
          this.revealOverlayNow('alt-hold')
        }
        this.deps.emitState(this.getState())
        this.startIconHydration(seq, windows)
        return this.getState()
      }

      this.enumerating = true
      const windows = await this.deps.listWindows()
      if (seq !== this.sessionSeq) {
        this.enumerating = false
        return this.getState()
      }
      this.enumerating = false

      if (windows.length === 0) {
        this.cancel()
        return this.getState()
      }

      const initialIndex = computeInitialIndex(windows, shift)
      const len = windows.length
      const finalIndex = ((initialIndex + this.pendingNavDelta) % len + len) % len
      const shouldCommit = this.pendingRelease || this.pendingConfirm
      const hadExtraNav = this.pendingNavDelta !== 0
      this.pendingNavDelta = 0
      this.pendingRelease = false
      this.pendingConfirm = false

      if (shouldCommit) {
        this.deps.resetHookSession()
        this.state = {
          active: false,
          interactiveMode: 'alt-hold',
          windows: [],
          selectedIndex: 0,
        }
        this.hideOverlayIfShown()
        this.deps.emitState(this.getState())
        this.deps.focusWindow(windows[finalIndex].hwnd)
        return this.getState()
      }

      this.state = {
        active: true,
        interactiveMode: 'alt-hold',
        windows,
        selectedIndex: finalIndex,
      }
      if (this.showDelayMs > 0 && !hadExtraNav) {
        this.showTimer = setTimeout(() => {
          this.showTimer = null
          if (seq === this.sessionSeq && this.state.active) {
            this.revealOverlayNow('alt-hold')
          }
        }, this.showDelayMs)
      } else {
        this.revealOverlayNow('alt-hold')
      }
      this.deps.emitState(this.getState())
      this.startIconHydration(seq, windows)
      return this.getState()
    }

    if (this.enumerating) {
      this.pendingNavDelta += shift ? -1 : 1
      return this.getState()
    }

    if (this.state.active && this.state.windows.length > 0) {
      const len = this.state.windows.length
      const delta = shift ? -1 : 1
      this.state = {
        ...this.state,
        selectedIndex: (this.state.selectedIndex + delta + len) % len,
      }
      // Rapid multi-tap cancels delay timer and reveals HUD immediately
      this.revealOverlayNow(this.state.interactiveMode)
      this.deps.emitState(this.getState())
    }
    return this.getState()
  }

  onNav(dir: SwitcherNavDir): WindowSwitcherState {
    if (!this.state.active || this.state.windows.length === 0) {
      return this.getState()
    }
    const len = this.state.windows.length
    let idx = this.state.selectedIndex
    if (dir === 'left') {
      idx = (idx - 1 + len) % len
    } else if (dir === 'right') {
      idx = (idx + 1) % len
    } else if (dir === 'up') {
      if (idx - this.columns >= 0) idx -= this.columns
    } else if (dir === 'down') {
      if (idx + this.columns < len) idx += this.columns
    } else if (dir === 'home') {
      idx = 0
    } else if (dir === 'end') {
      idx = len - 1
    }
    this.revealOverlayNow(this.state.interactiveMode)
    if (idx !== this.state.selectedIndex) {
      this.state = { ...this.state, selectedIndex: idx }
      this.deps.emitState(this.getState())
    }
    return this.getState()
  }

  hover(index: number): void {
    if (!this.state.active) return
    if (index < 0 || index >= this.state.windows.length) return
    if (index === this.state.selectedIndex) return
    this.state = { ...this.state, selectedIndex: index }
    this.deps.emitState(this.getState())
  }

  onAltRelease(): boolean {
    if (this.enumerating) {
      this.pendingRelease = true
      return true
    }
    // Sticky Ctrl+Alt+Tab / manual mode stays open when releasing Alt
    if (this.state.active && this.state.interactiveMode === 'manual') {
      return false
    }
    if (!this.state.active) {
      this.deps.resetHookSession()
      return false
    }
    return this.confirm()
  }

  confirm(): boolean {
    if (this.enumerating) {
      this.pendingConfirm = true
      return true
    }
    ++this.sessionSeq
    this.enumerating = false
    this.pendingNavDelta = 0
    this.pendingRelease = false
    this.pendingConfirm = false
    this.deps.resetHookSession()
    if (!this.state.active) {
      this.hideOverlayIfShown()
      return false
    }
    const target = this.state.windows[this.state.selectedIndex]
    this.state = {
      active: false,
      interactiveMode: 'alt-hold',
      windows: [],
      selectedIndex: 0,
    }
    this.hideOverlayIfShown()
    this.deps.emitState(this.getState())
    if (target) {
      return this.deps.focusWindow(target.hwnd)
    }
    return false
  }

  select(hwnd: string): boolean {
    ++this.sessionSeq
    this.enumerating = false
    this.pendingNavDelta = 0
    this.pendingRelease = false
    this.pendingConfirm = false
    this.deps.resetHookSession()
    this.state = {
      active: false,
      interactiveMode: 'alt-hold',
      windows: [],
      selectedIndex: 0,
    }
    this.hideOverlayIfShown()
    this.deps.emitState(this.getState())
    return this.deps.focusWindow(hwnd)
  }

  closeSelectedWindow(): boolean {
    if (!this.state.active || this.state.windows.length === 0) return false
    const target = this.state.windows[this.state.selectedIndex]
    if (!target || target.isSuperagent) return false
    return this.closeWindow(target.hwnd)
  }

  closeWindow(hwnd: string): boolean {
    const ok = this.deps.closeWindow(hwnd)
    if (ok && this.state.active) {
      const remaining = this.state.windows.filter((w) => w.hwnd !== hwnd)
      const nextIdx = remaining.length > 0 ? Math.min(this.state.selectedIndex, remaining.length - 1) : 0
      this.state = {
        ...this.state,
        windows: remaining,
        selectedIndex: nextIdx,
      }
      if (remaining.length === 0) {
        this.cancel()
      } else {
        this.deps.emitState(this.getState())
      }
    }
    return ok
  }

  cancel(): void {
    ++this.sessionSeq
    this.enumerating = false
    this.pendingNavDelta = 0
    this.pendingRelease = false
    this.pendingConfirm = false
    this.deps.resetHookSession()
    this.state = {
      active: false,
      interactiveMode: 'alt-hold',
      windows: [],
      selectedIndex: 0,
    }
    this.hideOverlayIfShown()
    this.deps.emitState(this.getState())
  }
}
