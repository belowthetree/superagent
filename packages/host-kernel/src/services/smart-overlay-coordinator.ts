import {
  isSmartOverlayMode,
  type LayoutMode,
  type SmartOverlayConfig,
  type TaskbarMode,
  type TrayBackendMode,
} from '@superagent/shared'
import { buildSmartOverlayHookProfile } from './overlay-drawer-controller'

export function shouldKeepOverlayInteractiveOnViewClose(input: {
  smartOverlayModeActive: boolean
  overlayPromptActive: boolean
  displayId: string | null | undefined
  primaryDisplayId: string
}): boolean {
  return Boolean(
    input.smartOverlayModeActive &&
      input.overlayPromptActive &&
      input.displayId &&
      input.displayId === input.primaryDisplayId
  )
}

export interface SmartOverlayCoordinatorDeps {
  getSmartOverlayConfig: () => SmartOverlayConfig
  getRestoredShellConfig: () => Promise<{
    taskbarMode: TaskbarMode
    trayBackend: TrayBackendMode
    osdTakeover: boolean
  }>
  setSmartOverlayModeFlag: (active: boolean) => void
  closeTransientSurfaces: () => void
  stopShellPollingAndDestroyTopbars: () => void
  restoreTaskbarAndDisableProxyOsd: () => void
  disableOsdTakeoverOnly?: () => void
  applyOverlayTaskbarAndAppBar?: (config: SmartOverlayConfig) => Promise<void> | void
  unregisterAllAppBars?: () => void
  detachAllDesktopTier2Views: () => number
  destroyDesktopWindows: () => void
  setEdgeDockSuppressIdlePeek: (suppress: boolean) => void
  reconcileEdgeDock: () => void
  activateDrawer: (config: SmartOverlayConfig) => void
  deactivateDrawer: () => void
  activateDock: (config: SmartOverlayConfig) => void
  deactivateDock: () => void
  suspendDockForPanic: () => void
  activateWidgetWindows?: (config: SmartOverlayConfig) => Promise<void> | void
  deactivateWidgetWindows?: () => void
  suspendWidgetWindowsForPanic?: () => void
  applyHookProfile: (profile: ReturnType<typeof buildSmartOverlayHookProfile>) => void
  restoreNormalShell: (restored: {
    taskbarMode: TaskbarMode
    trayBackend: TrayBackendMode
    osdTakeover: boolean
  }) => Promise<void> | void
  restoreNormalHooksAndHotkeys: () => Promise<void> | void
  refreshTrayMenu: () => void
  broadcastModeChanged: () => void
  unregisterNonWindowsEditHotkeys?: () => void
  registerNonWindowsEditHotkeys?: () => void
  ensureRegularDesktopAndTopbar?: () => void
}

export class SmartOverlayModeCoordinator {
  private readonly deps: SmartOverlayCoordinatorDeps
  private transitionSeq = 0

  constructor(deps: SmartOverlayCoordinatorDeps) {
    this.deps = deps
  }

  /** §8.1 Cold start directly in smart-overlay (zero desktop/topbar takeover; optionally replaces Windows taskbar with bottom Dock). */
  applyColdStart(): void {
    const config = this.deps.getSmartOverlayConfig()
    this.deps.setSmartOverlayModeFlag(true)
    this.deps.setEdgeDockSuppressIdlePeek(true)
    this.deps.reconcileEdgeDock()
    this.deps.unregisterNonWindowsEditHotkeys?.()
    void this.deps.applyOverlayTaskbarAndAppBar?.(config)
    this.deps.activateDrawer(config)
    this.deps.activateDock(config)
    void this.deps.activateWidgetWindows?.(config)
    this.deps.applyHookProfile(buildSmartOverlayHookProfile(config, false))
    this.deps.refreshTrayMenu()
    this.deps.broadcastModeChanged()
  }

  /** §8.2 Steps 1–3 before WindowLayoutManager.setMode('smart-overlay'). */
  async enterSmartOverlayBeforeWm(): Promise<void> {
    this.deps.closeTransientSurfaces()
    this.deps.stopShellPollingAndDestroyTopbars()
    if (this.deps.disableOsdTakeoverOnly) {
      this.deps.disableOsdTakeoverOnly()
    } else {
      this.deps.restoreTaskbarAndDisableProxyOsd()
    }
  }

  /** §8.2 Steps 5–10 after WindowLayoutManager.setMode('smart-overlay'). */
  async enterSmartOverlayAfterWm(): Promise<void> {
    const seq = ++this.transitionSeq
    const config = this.deps.getSmartOverlayConfig()
    this.deps.setSmartOverlayModeFlag(true)
    this.deps.unregisterNonWindowsEditHotkeys?.()
    // Critical ordering: detach Tier 2 WebContentsViews strictly before destroying #desktop.
    this.deps.detachAllDesktopTier2Views()
    this.deps.destroyDesktopWindows()
    this.deps.setEdgeDockSuppressIdlePeek(true)
    this.deps.reconcileEdgeDock()
    void this.deps.applyOverlayTaskbarAndAppBar?.(config)
    this.deps.activateDrawer(config)
    this.deps.activateDock(config)
    void this.deps.activateWidgetWindows?.(config)
    if (seq !== this.transitionSeq) return
    this.deps.applyHookProfile(buildSmartOverlayHookProfile(config, false))
    this.deps.refreshTrayMenu()
    this.deps.broadcastModeChanged()
  }

  /** §8.3 Steps 1–2 before WindowLayoutManager.setMode(regularMode). */
  async exitSmartOverlayBeforeWm(): Promise<void> {
    this.deps.closeTransientSurfaces()
    this.deps.detachAllDesktopTier2Views()
    this.deps.deactivateWidgetWindows?.()
    this.deps.deactivateDock()
    this.deps.deactivateDrawer()
    this.deps.unregisterAllAppBars?.()
  }

  /** §8.3 Steps 3–7 after WindowLayoutManager.setMode(regularMode). */
  async exitSmartOverlayAfterWm(): Promise<void> {
    const seq = ++this.transitionSeq
    this.deps.setSmartOverlayModeFlag(false)
    const restored = await this.deps.getRestoredShellConfig()
    if (seq !== this.transitionSeq) return
    this.deps.ensureRegularDesktopAndTopbar?.()
    await this.deps.restoreNormalShell(restored)
    if (seq !== this.transitionSeq) return
    this.deps.setEdgeDockSuppressIdlePeek(false)
    this.deps.reconcileEdgeDock()
    this.deps.registerNonWindowsEditHotkeys?.()
    await this.deps.restoreNormalHooksAndHotkeys()
    this.deps.refreshTrayMenu()
    this.deps.broadcastModeChanged()
  }

  async onBeforeLayoutModeChange(
    prevMode: LayoutMode | string,
    nextMode: LayoutMode | string
  ): Promise<void> {
    const wasOverlay = isSmartOverlayMode(prevMode)
    const willBeOverlay = isSmartOverlayMode(nextMode)
    if (!wasOverlay && willBeOverlay) {
      await this.enterSmartOverlayBeforeWm()
    } else if (wasOverlay && !willBeOverlay) {
      await this.exitSmartOverlayBeforeWm()
    }
  }

  async onAfterLayoutModeChange(
    prevMode: LayoutMode | string,
    nextMode: LayoutMode | string
  ): Promise<void> {
    const wasOverlay = isSmartOverlayMode(prevMode)
    const willBeOverlay = isSmartOverlayMode(nextMode)
    if (!wasOverlay && willBeOverlay) {
      await this.enterSmartOverlayAfterWm()
    } else if (wasOverlay && !willBeOverlay) {
      await this.exitSmartOverlayAfterWm()
    }
  }

  /** §8.4 Panic hatch cleanup in smart-overlay. */
  handlePanicSuspend(): void {
    this.deps.unregisterAllAppBars?.()
    this.deps.suspendWidgetWindowsForPanic?.()
    this.deps.suspendDockForPanic()
    this.deps.deactivateDrawer()
  }

  /** §8.4 Recovery from panic hatch when mode is smart-overlay (never touches taskbar/topbar). */
  handlePanicExit(): void {
    this.applyColdStart()
  }

  /** §8.4 Reboot in smart-overlay re-runs zero-mutation cold start. */
  handleReboot(): void {
    this.applyColdStart()
  }
}

export interface TrayMenuSpec {
  isSmartOverlay: boolean
  showExitPanic: boolean
  showShowDesktop: boolean
  showChatDrawer: boolean
  showRouterViewer: boolean
  showLauncher: boolean
  showLaunchpad: boolean
  showLegacyAgentItem: boolean
  showExplorer: boolean
  showAgentSettings: boolean
  showEditLayout: boolean
  showRestoreSmartFirst: boolean
  showTaskbarMode: boolean
  showSwitcher: boolean
  showToggleAltTab: boolean
  showToggleWallpaperLayer: boolean
  switcherEnabled: boolean
  modes: Array<{ mode: LayoutMode; checked: boolean }>
}

const TRAY_LAYOUT_MODES: LayoutMode[] = [
  'agent-deck',
  'smart-overlay',
  'free',
  'tiling',
  'grid',
  'monocle',
]

export function buildSmartOverlayTrayMenuSpec(input: {
  currentMode: LayoutMode
  hasAnyDeckDisplay: boolean
  explorerEnabled: boolean
  switcherAvailable: boolean
}): TrayMenuSpec {
  const isOverlay = isSmartOverlayMode(input.currentMode)
  return {
    isSmartOverlay: isOverlay,
    showExitPanic: true,
    showShowDesktop: !isOverlay,
    showChatDrawer: isOverlay,
    showRouterViewer: isOverlay,
    showLauncher: true,
    showLaunchpad: true,
    showLegacyAgentItem: !isOverlay,
    showExplorer: input.explorerEnabled && (isOverlay || input.hasAnyDeckDisplay),
    showAgentSettings: true,
    showEditLayout: !isOverlay,
    showRestoreSmartFirst: !isOverlay && input.currentMode !== 'agent-deck',
    showTaskbarMode: true,
    showSwitcher: !isOverlay,
    showToggleAltTab: !isOverlay,
    showToggleWallpaperLayer: !isOverlay,
    switcherEnabled: !isOverlay && input.currentMode !== 'tiling' && input.switcherAvailable,
    modes: TRAY_LAYOUT_MODES.map((mode) => ({
      mode,
      checked: input.currentMode === mode,
    })),
  }
}
