import { Service, type Context } from '@deepseek-ai/cordis'
import type { WindowSwitcherState } from '@superagent/shared'
import {
  WindowSwitcherController,
  type SwitcherNavDir,
  type WindowSwitcherServiceContract,
} from '@superagent/host-kernel'

/**
 * Builtin host plugin providing `ctx.switcher`:
 * wraps WindowSwitcherController and all `switcher.*` RPCs, automatically
 * respecting tiling-mode Alt+Tab suppression when `ctx.wm` is active.
 */
export class WindowSwitcherService extends Service implements WindowSwitcherServiceContract {
  static readonly provide = 'switcher'
  static readonly inject = ['gateway', 'osBridge', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly state: { controller: WindowSwitcherController }

  constructor(ctx: Context) {
    super(ctx, 'switcher')
    this.ownerCtx = ctx

    const controller = new WindowSwitcherController({
      listWindows: () => ctx.osBridge.listOpenWindowsEnriched(),
      listWindowsSync: () => ctx.osBridge.listOpenWindowsFast(),
      hydrateIcons: (wins) => ctx.osBridge.hydrateWindowIcons(wins),
      focusWindow: (hwnd) => {
        const wm = ctx.get('wm')
        if (wm) return wm.activateWindow(hwnd)
        return ctx.osBridge.focusWindow(hwnd)
      },
      closeWindow: (hwnd) => ctx.osBridge.closeWindow(hwnd),
      setOverlayVisible: (visible, mode) =>
        ctx.hostDeps.toggleOverlayView?.(visible ? 'switcher' : null, undefined, {
          focus: mode !== 'alt-hold',
        }),
      emitState: (state) => ctx.gateway.broadcast('switcher:state', state),
      resetHookSession: () => ctx.osBridge.resetAltTabHookSession(),
      columns: 4,
      showDelayMs: 95,
    })

    this.state = { controller }
    this.registerRpcs()

    ctx.effect(() => () => {
      this.state.controller.cancel()
    }, 'plugin-window-switcher:cleanup')
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('switcher.open', () => this.openManual())
    gw.expose('switcher.getState', () => this.getState())
    gw.expose('switcher.select', (hwnd: string) => this.select(hwnd))
    gw.expose('switcher.hover', (index: number) => {
      this.hover(Number(index))
      return true
    })
    gw.expose('switcher.nav', (dir: SwitcherNavDir) => this.onNav(dir))
    gw.expose('switcher.confirm', () => this.confirm())
    gw.expose('switcher.closeSelected', () => this.closeSelectedWindow())
    gw.expose('switcher.closeWindow', (hwnd: string) => this.closeWindow(hwnd))
    gw.expose('switcher.cancel', () => {
      this.cancel()
      return true
    })
  }

  private isTilingBlocked(): boolean {
    return this.ownerCtx.get('wm')?.getMode() === 'tiling'
  }

  async openManual(): Promise<WindowSwitcherState | false> {
    if (this.isTilingBlocked()) return false
    return this.state.controller.openManual()
  }

  async openSticky(shift = false): Promise<WindowSwitcherState | false> {
    if (this.isTilingBlocked()) return false
    return this.state.controller.openSticky(shift)
  }

  async onAltTab(shift: boolean): Promise<WindowSwitcherState | false> {
    if (this.isTilingBlocked()) return false
    return this.state.controller.onAltTab(shift)
  }

  onNav(dir: SwitcherNavDir): WindowSwitcherState {
    return this.state.controller.onNav(dir)
  }

  onAltRelease(): boolean {
    return this.state.controller.onAltRelease()
  }

  confirm(): boolean {
    return this.state.controller.confirm()
  }

  select(hwnd: string): boolean {
    return this.state.controller.select(hwnd)
  }

  hover(index: number): void {
    this.state.controller.hover(index)
  }

  closeSelectedWindow(): boolean {
    return this.state.controller.closeSelectedWindow()
  }

  closeWindow(hwnd: string): boolean {
    return this.state.controller.closeWindow(hwnd)
  }

  cancel(): void {
    this.state.controller.cancel()
  }

  getState(): WindowSwitcherState {
    return this.state.controller.getState()
  }
}
