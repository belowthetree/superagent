import type { OsWindowInfo, WindowSwitcherState } from '@superagent/shared'

export type SwitcherNavDir = 'left' | 'right' | 'up' | 'down'

export interface WindowSwitcherDeps {
  listWindows: () => Promise<OsWindowInfo[]>
  focusWindow: (hwnd: string) => boolean
  closeWindow: (hwnd: string) => boolean
  setOverlayVisible: (visible: boolean) => void
  emitState: (state: WindowSwitcherState) => void
  resetHookSession: () => void
  columns?: number
}

/**
 * Pure state machine driving the Alt+Tab & manual Window Switcher.
 * Safe against async race conditions (e.g. Alt released before window enumeration finishes).
 */
export class WindowSwitcherController {
  private readonly deps: WindowSwitcherDeps
  private readonly columns: number
  private state: WindowSwitcherState = {
    active: false,
    interactiveMode: 'alt-hold',
    windows: [],
    selectedIndex: 0,
  }
  private sessionSeq = 0
  private enumerating = false

  constructor(deps: WindowSwitcherDeps) {
    this.deps = deps
    this.columns = Math.max(1, deps.columns ?? 4)
  }

  getState(): WindowSwitcherState {
    return {
      ...this.state,
      windows: [...this.state.windows],
    }
  }

  async openManual(): Promise<WindowSwitcherState> {
    const seq = ++this.sessionSeq
    this.enumerating = true
    const windows = await this.deps.listWindows()
    if (seq !== this.sessionSeq) return this.getState()
    this.enumerating = false

    this.state = {
      active: true,
      interactiveMode: 'manual',
      windows,
      selectedIndex: windows.length > 1 ? 1 : 0,
    }
    this.deps.setOverlayVisible(true)
    this.deps.emitState(this.getState())
    return this.getState()
  }

  async onAltTab(shift: boolean): Promise<WindowSwitcherState> {
    if (!this.state.active && !this.enumerating) {
      const seq = ++this.sessionSeq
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

      const initialIndex = shift ? windows.length - 1 : windows.length > 1 ? 1 : 0
      this.state = {
        active: true,
        interactiveMode: 'alt-hold',
        windows,
        selectedIndex: initialIndex,
      }
      this.deps.setOverlayVisible(true)
      this.deps.emitState(this.getState())
      return this.getState()
    }

    if (this.state.active && this.state.windows.length > 0) {
      const len = this.state.windows.length
      const delta = shift ? -1 : 1
      this.state = {
        ...this.state,
        selectedIndex: (this.state.selectedIndex + delta + len) % len,
      }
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
    }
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
    const seq = ++this.sessionSeq
    this.enumerating = false
    if (!this.state.active) {
      this.deps.resetHookSession()
      return false
    }
    const target = this.state.windows[this.state.selectedIndex]
    this.state = {
      active: false,
      interactiveMode: 'alt-hold',
      windows: [],
      selectedIndex: 0,
    }
    this.deps.emitState(this.getState())
    this.deps.setOverlayVisible(false)
    void seq
    if (target) {
      return this.deps.focusWindow(target.hwnd)
    }
    return false
  }

  select(hwnd: string): boolean {
    ++this.sessionSeq
    this.enumerating = false
    this.deps.resetHookSession()
    this.state = {
      active: false,
      interactiveMode: 'alt-hold',
      windows: [],
      selectedIndex: 0,
    }
    this.deps.emitState(this.getState())
    this.deps.setOverlayVisible(false)
    return this.deps.focusWindow(hwnd)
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
    this.deps.resetHookSession()
    const wasActive = this.state.active
    this.state = {
      active: false,
      interactiveMode: 'alt-hold',
      windows: [],
      selectedIndex: 0,
    }
    this.deps.emitState(this.getState())
    if (wasActive) {
      this.deps.setOverlayVisible(false)
    }
  }
}
