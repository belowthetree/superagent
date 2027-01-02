import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_MONITORS_CONFIG,
  WindowRuleListSchema,
  computeFocusBorderOverlayLayout,
  isDisplayManaged,
  isPerMonitorLayoutMode,
  isSmartOverlayMode,
  resolveDisplayTopbarMode,
  type DeckConfig,
  type DeckPhase,
  type DeckState,
  type DesktopLayerMode,
  type DwindleConfig,
  type DwindleSnapshot,
  type FocusBorderState,
  type HyprDirection,
  type LayoutMode,
  type PerMonitorLayoutMode,
  type SimpleRect,
  type ShowDesktopScope,
  type SnapPreviewState,
  type SplitAxis,
  type WindowManagerState,
  type WindowRule,
} from '@superagent/shared'
import {
  WindowLayoutManager,
  type AltTabHookEvent,
  type LayoutStrategy,
  type WindowManagerServiceContract,
} from '@superagent/host-kernel'

export interface WindowManagerPluginInit {
  initialMode?: LayoutMode
  dwindleConfig?: Partial<DwindleConfig>
  deckConfig?: Partial<DeckConfig>
  windowRules?: readonly WindowRule[]
  focusBorderEnabled?: boolean
  snapPreviewEnabled?: boolean
}

function isPersistedLayoutMode(v: string): v is PerMonitorLayoutMode {
  return isPerMonitorLayoutMode(v)
}

function focusBorderEquals(a: FocusBorderState, b: FocusBorderState): boolean {
  if (a.active !== b.active) return false
  if (a.displayId !== b.displayId) return false
  if (!a.active && !b.active) return true
  if (
    a.hwnd !== b.hwnd ||
    Boolean(a.isMaximized) !== Boolean(b.isMaximized) ||
    Boolean(a.dragging) !== Boolean(b.dragging) ||
    (a.topClipDip ?? 0) !== (b.topClipDip ?? 0)
  ) {
    return false
  }
  const ar = a.rect
  const br = b.rect
  if (!ar && !br) return true
  if (!ar || !br) return false
  return ar.x === br.x && ar.y === br.y && ar.w === br.w && ar.h === br.h
}

function snapPreviewEquals(a: SnapPreviewState | null, b: SnapPreviewState | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.active !== b.active || a.hoveredIndex !== b.hoveredIndex || a.displayId !== b.displayId) {
    return false
  }
  if (!a.active && !b.active) return true
  if (a.zones.length !== b.zones.length) return false
  for (let i = 0; i < a.zones.length; i++) {
    const az = a.zones[i]
    const bz = b.zones[i]
    if (
      az.id !== bz.id ||
      az.label !== bz.label ||
      az.rect.x !== bz.rect.x ||
      az.rect.y !== bz.rect.y ||
      az.rect.w !== bz.rect.w ||
      az.rect.h !== bz.rect.h
    ) {
      return false
    }
  }
  return true
}

/**
 * 提供 `ctx.wm` 的内置宿主插件：
 * 负责管理 WindowLayoutManager、可插拔布局策略、平铺热键、
 * 焦点边框追踪、吸附预览投影以及全部 `wm.*` RPC。
 */
export class WindowManagerService extends Service implements WindowManagerServiceContract {
  static readonly provide = 'wm'
  static readonly inject = ['gateway', 'configPatch', 'osBridge', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly state: {
    layoutManager: WindowLayoutManager
    tilingHotkeyDisposers: Array<() => void>
    currentFocusBorder: FocusBorderState
    focusBorderEnabled: boolean
    snapPreviewEnabled: boolean
    explorerEnabled: boolean
    currentSnapActive: boolean
    currentSnapDisplayId: string | null
    lastSnapPreview: SnapPreviewState | null
    externalDragActive: boolean
    focusBorderWatchRequested: boolean
    focusBorderPollTimer: NodeJS.Timeout | null
    focusBorderSettleTimer: NodeJS.Timeout | null
    attemptedDeckIconPaths: Set<string>
    deckIconHydrateInFlight: boolean
    configSyncSeq: number
    disposed: boolean
  }

  constructor(ctx: Context, init: WindowManagerPluginInit = {}) {
    super(ctx, 'wm')
    this.ownerCtx = ctx

    const layoutManager = new WindowLayoutManager({
      listWindows: () => ctx.osBridge.listOpenWindowsFast(),
      applyBatch: (placements) => ctx.osBridge.applyWindowRectsBatch(placements),
      applyStackBatch: (orderedPlacements, insertAfterHwnd) =>
        ctx.osBridge.applyWindowStackBatch(orderedPlacements, insertAfterHwnd),
      focusWindow: (hwnd) => ctx.osBridge.focusWindow(hwnd),
      minimizeWindow: (hwnd) => ctx.osBridge.minimizeWindow(hwnd),
      maximizeWindow: (hwnd) => ctx.osBridge.maximizeWindow(hwnd),
      restoreWindow: (hwnd) => ctx.osBridge.restoreWindow(hwnd),
      placeWindowAfter: (hwnd, anchorHwnd) =>
        ctx.osBridge.placeExternalWindowAfter(hwnd, anchorHwnd),
      demoteWindowInMru: (hwnd) => ctx.osBridge.demoteWindowInMru(hwnd),
      isWindowMaximized: (hwnd) => ctx.osBridge.isWindowMaximized(hwnd),
      parkWindowOffscreen: (hwnd, sizePx) => ctx.osBridge.parkWindowOffscreen(hwnd, sizePx),
      onParkedWindowsChanged: (displayId, parked, focusedHwnd) => {
        ctx.hostDeps.syncParkedWindowsForDisplay?.(displayId, parked, focusedHwnd)
      },
      focusParkedWindow: (displayId, hwnd) => {
        ctx.hostDeps.focusParkedWindow?.(displayId, hwnd)
      },
      getParkedPreviousFocus: () => ctx.hostDeps.getParkedPreviousFocus?.() ?? null,
      restoreParkedPreviousFocus: (prev) => {
        ctx.hostDeps.restoreParkedPreviousFocus?.(prev)
      },
      onWinWNeededChanged: () => {
        this.syncTilingHotkeys()
      },
      dwindleConfig: init.dwindleConfig,
      deckConfig: init.deckConfig,
      windowRules: init.windowRules,
      getForegroundHwnd: () => ctx.osBridge.getForegroundHwnd(),
      resolveWindowRuleTarget: (hwnd) => ctx.osBridge.resolveWindowRuleTarget(hwnd),
      deckSlideDurationMs:
        process.platform === 'win32' && !ctx.hostDeps.isSmokeTest && !ctx.hostDeps.isLivenessTest
          ? 180
          : 0,
      getWorkArea: (displayId?: string) => this.resolveWorkAreaPx(displayId),
      listDisplays: () => ctx.hostDeps.listDisplays?.() ?? [],
      getManagedDisplays: () => ctx.hostDeps.getManagedDisplays?.() ?? [],
      getMonitorsConfig: () => ctx.hostDeps.getMonitorsConfig?.() ?? DEFAULT_MONITORS_CONFIG,
      emitState: (wmState) => {
        ctx.gateway.broadcast('wm:state', wmState)
        this.scheduleFocusBorderSettle(60)
        this.refreshFocusBorder({ skipIfNoTiling: true })
      },
      emitDeckState: (deckState, opts) => {
        ctx.hostDeps.syncAgentHomeForDeckState?.(deckState, opts)
        const enriched = ctx.hostDeps.enrichDeckState
          ? ctx.hostDeps.enrichDeckState(deckState)
          : deckState
        ctx.gateway.broadcast('wm:deck-state', enriched)
        this.scheduleDeckIconHydration()
        this.scheduleFocusBorderSettle(60)
        this.refreshFocusBorder({ skipIfNoTiling: true })
      },
      emitSnapPreview: (snap) => this.handleSnapPreview(snap),
      pinDesktopToBottom: (displayId?: string) => ctx.hostDeps.pinDesktopToBottom?.(displayId),
      getDesktopHwnd: () => {
        const win = ctx.hostDeps.getDesktopWindow?.()
        return ctx.osBridge.getWindowHandleString(win ?? null)
      },
      getDesktopHwnds: () => ctx.hostDeps.getDesktopHwnds?.() ?? [],
      resolveDesktopDisplayId: (hwnd) => ctx.hostDeps.resolveDesktopDisplayId?.(hwnd) ?? null,
      getFocusedShellDisplayId: () => ctx.hostDeps.getFocusedShellDisplayId?.() ?? null,
      onDisplayActivity: (displayId, reason) => {
        ctx.hostDeps.notifyDisplayActivity?.(displayId, reason)
      },
      getAgentHomeHwnd: (displayId?: string) => ctx.hostDeps.getAgentHomeHwnd?.(displayId) ?? null,
      focusAgentHome: (displayId?: string) => ctx.hostDeps.focusAgentHome?.(displayId),
      initialMode: init.initialMode ?? 'agent-deck',
    })

    this.state = {
      layoutManager,
      tilingHotkeyDisposers: [],
      currentFocusBorder: { active: false },
      focusBorderEnabled: init.focusBorderEnabled ?? true,
      snapPreviewEnabled: init.snapPreviewEnabled ?? true,
      explorerEnabled: true,
      currentSnapActive: false,
      currentSnapDisplayId: null,
      lastSnapPreview: null,
      externalDragActive: false,
      focusBorderWatchRequested: false,
      focusBorderPollTimer: null,
      focusBorderSettleTimer: null,
      attemptedDeckIconPaths: new Set<string>(),
      deckIconHydrateInFlight: false,
      configSyncSeq: 0,
      disposed: false,
    }

    this.registerRpcs()
    ctx.on('config:patch-changed', () => {
      void this.syncVisualPluginFlags()
    })

    ctx.effect(() => () => {
      this.dispose()
    }, 'plugin-window-manager:cleanup')
  }

  private resolveWorkAreaPx(displayId?: string): SimpleRect {
    const provided = this.ownerCtx.hostDeps.getWorkAreaPx?.(displayId)
    if (provided) return provided
    return { x: 0, y: 40, w: 1280, h: 760 }
  }

  private async syncVisualPluginFlags(): Promise<void> {
    if (this.state.disposed) return
    const seq = ++this.state.configSyncSeq
    const merged = await this.ownerCtx.configPatch.getMerged()
    if (this.state.disposed || seq !== this.state.configSyncSeq) return
    this.ownerCtx.osBridge.setFloatingProcesses(merged.floatingProcesses ?? [])
    this.state.layoutManager.setWindowRules(merged.windowRules)
    const deps = this.ownerCtx.get('hostDeps')
    const nextFocusBorder = merged.plugins['plugin-focus-border']?.enabled !== false
    const nextSnapPreview = merged.plugins['plugin-snap-preview']?.enabled !== false
    const nextExplorerEnabled = merged.plugins['plugin-file-explorer']?.enabled !== false
    const prevExplorerEnabled = this.state.explorerEnabled
    this.state.focusBorderEnabled = nextFocusBorder
    this.state.snapPreviewEnabled = nextSnapPreview
    this.state.explorerEnabled = nextExplorerEnabled
    if (!nextFocusBorder) {
      this.emitFocusBorder({ active: false })
      this.syncFocusBorderWatch()
    } else {
      this.syncFocusBorderWatch()
      this.refreshFocusBorder({ skipIfNoTiling: true })
    }
    if (!nextSnapPreview && this.state.currentSnapActive) {
      const prevDisplayId = this.state.currentSnapDisplayId ?? undefined
      this.state.currentSnapActive = false
      this.state.currentSnapDisplayId = null
      this.state.lastSnapPreview = null
      deps?.onSnapPreviewVisibility?.(false, prevDisplayId)
      this.ownerCtx.get('gateway')?.broadcast('snap:preview', {
        active: false,
        zones: [],
        hoveredIndex: -1,
        ...(prevDisplayId ? { displayId: prevDisplayId } : {}),
      } satisfies SnapPreviewState)
    }
    if (
      prevExplorerEnabled !== nextExplorerEnabled ||
      (!nextExplorerEnabled && deps?.isExplorerDeckOpen?.())
    ) {
      this.syncTilingHotkeys()
    }
  }

  private handleSnapPreview(snap: SnapPreviewState): void {
    if (!this.state.snapPreviewEnabled) {
      if (this.state.currentSnapActive) {
        const prevDisplayId = this.state.currentSnapDisplayId ?? undefined
        this.state.currentSnapActive = false
        this.state.currentSnapDisplayId = null
        this.state.lastSnapPreview = null
        this.ownerCtx.hostDeps.onSnapPreviewVisibility?.(false, prevDisplayId)
        this.ownerCtx.gateway.broadcast('snap:preview', {
          active: false,
          zones: [],
          hoveredIndex: -1,
          ...(prevDisplayId ? { displayId: prevDisplayId } : {}),
        } satisfies SnapPreviewState)
      }
      return
    }
    const deps = this.ownerCtx.hostDeps
    const prevActive = this.state.currentSnapActive
    const prevDisplayId = this.state.currentSnapDisplayId
    const targetDisplayId = snap.active
      ? (snap.displayId ?? prevDisplayId ?? undefined)
      : (snap.displayId ?? prevDisplayId ?? undefined)

    if (!snap.active) {
      if (prevActive || prevDisplayId) {
        deps.onSnapPreviewVisibility?.(false, prevDisplayId ?? undefined)
      }
      this.state.currentSnapActive = false
      this.state.currentSnapDisplayId = null
    } else {
      if (prevActive && prevDisplayId && prevDisplayId !== targetDisplayId) {
        deps.onSnapPreviewVisibility?.(false, prevDisplayId)
      }
      const nextDisplayId = targetDisplayId ?? null
      this.state.currentSnapActive = true
      this.state.currentSnapDisplayId = nextDisplayId
      this.emitFocusBorder({ active: false })
      if (!prevActive || prevDisplayId !== nextDisplayId) {
        deps.onSnapPreviewVisibility?.(true, targetDisplayId)
      }
    }

    const metrics =
      deps.getDisplayMetrics?.(targetDisplayId) ?? deps.getPrimaryDisplayMetrics?.()
    const sf = metrics?.scaleFactor && metrics.scaleFactor > 0 ? metrics.scaleFactor : 1
    const overlayPx = deps.getOverlayPhysicalBounds?.(targetDisplayId) ?? {
      x: 0,
      y: 0,
      w: Math.round((metrics?.bounds.w ?? 1280) * sf),
      h: Math.round((metrics?.bounds.h ?? 800) * sf),
    }

    const dipSnap: SnapPreviewState = {
      ...snap,
      ...(targetDisplayId ? { displayId: targetDisplayId } : {}),
      zones: snap.zones.map((z) => ({
        ...z,
        rect: {
          x: Math.round((z.rect.x - overlayPx.x) / sf),
          y: Math.round((z.rect.y - overlayPx.y) / sf),
          w: Math.round(z.rect.w / sf),
          h: Math.round(z.rect.h / sf),
        },
      })),
    }
    if (snapPreviewEquals(this.state.lastSnapPreview, dipSnap)) {
      return
    }
    this.state.lastSnapPreview = snap.active ? dipSnap : null
    this.ownerCtx.gateway.broadcast('snap:preview', dipSnap)
  }

  private emitFocusBorder(next: FocusBorderState): void {
    if (focusBorderEquals(this.state.currentFocusBorder, next)) return
    const prev = this.state.currentFocusBorder
    this.state.currentFocusBorder = next
    this.ownerCtx.gateway.broadcast('focus:border', next)
    if (prev.active && (!next.active || prev.displayId !== next.displayId)) {
      this.ownerCtx.hostDeps.onFocusBorderVisibility?.(false, prev.displayId)
    }
    if (next.active) {
      this.ownerCtx.hostDeps.onFocusBorderVisibility?.(true, next.displayId)
    }
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    const deps = this.ownerCtx.hostDeps

    gw.expose('wm.getState', () => this.getState())
    gw.expose('wm.getFocusBorder', () => this.getFocusBorder())
    gw.expose('wm.setMode', (mode: LayoutMode | string) => this.setMode(mode))
    gw.expose('wm.relayout', () => this.relayout('manual'))
    gw.expose('wm.toggleFloating', (hwnd: string) => this.toggleFloating(hwnd))
    gw.expose('wm.toggleActiveFloating', () => this.toggleActiveFloating())
    gw.expose('wm.moveFocus', (dir: HyprDirection) => this.moveFocus(dir))
    gw.expose('wm.swapWindow', (dir: HyprDirection) => this.swapWindow(dir))
    gw.expose('wm.moveActiveWindowToDisplay', (dir: 'l' | 'r') =>
      this.moveActiveWindowToDisplay(dir)
    )
    gw.expose('wm.moveWindowToDisplay', (hwnd: string, targetDisplayId: string) =>
      this.moveWindowToDisplay(hwnd, targetDisplayId)
    )
    gw.expose('wm.toggleSplit', (hwnd?: string) => this.toggleSplit(hwnd))
    gw.expose('wm.resizeActive', (delta: number, hwnd?: string) => this.resizeActive(Number(delta), hwnd))
    gw.expose('wm.minimizeActive', () => this.minimizeActive())
    gw.expose('wm.toggleMaximizeActive', () => this.toggleMaximizeActive())
    gw.expose(
      'wm.activateWindow',
      (hwnd: string, opts?: { joinTiling?: boolean; targetDisplayId?: string }) =>
        this.activateWindow(hwnd, opts)
    )
    gw.expose('wm.preselectSplit', (axis: SplitAxis | null) => this.preselectSplit(axis))
    gw.expose('wm.getTreeSnapshot', (displayId?: string) => this.getTreeSnapshot(displayId))
    gw.expose('wm.updateDwindleConfig', (partial: Partial<DwindleConfig>) => this.updateDwindleConfig(partial))
    gw.expose('wm.getDeckState', (displayId?: string) => this.getDeckState(displayId))
    gw.expose('wm.getAllDeckStates', () => this.getAllDeckStates())
    gw.expose('wm.deckNavigate', (dir: 'l' | 'r', displayId?: string) => this.deckNavigate(dir, displayId))
    gw.expose('wm.cycleWindowToBottom', (displayId?: string) => this.cycleWindowToBottom(displayId))
    gw.expose('wm.deckExpandActive', (displayId?: string) => this.deckExpandActive(displayId))
    gw.expose('wm.deckRestoreFromExpanded', (displayId?: string) => this.deckRestoreFromExpanded(displayId))
    gw.expose('wm.deckParkActive', (displayId?: string) => this.deckParkActive(displayId))
    gw.expose('wm.deckUnpark', (hwnd?: string, displayId?: string) => this.deckUnpark(hwnd, displayId))
    gw.expose('wm.deckToggleParkedFocus', (displayId?: string) => this.deckToggleParkedFocus(displayId))
    gw.expose('wm.deckStepParkedFocus', (delta: number, displayId?: string) =>
      this.deckStepParkedFocus(Number(delta), displayId)
    )
    gw.expose('wm.deckBlurParkedFocus', (restorePrev?: boolean) =>
      this.deckBlurParkedFocus(Boolean(restorePrev))
    )
    gw.expose('wm.deckFocusHome', (displayId?: string) => this.deckFocusHome(displayId))
    gw.expose('wm.deckJumpToPage', (hwnd: string, displayId?: string) => this.deckJumpToPage(hwnd, displayId))
    gw.expose('wm.deckToggleHome', (displayId?: string) => this.deckToggleHome(displayId))
    gw.expose(
      'wm.deckToggleDesktop',
      (displayId?: string, options?: { scope?: ShowDesktopScope }) =>
        this.deckToggleDesktop(displayId, options)
    )
    gw.expose('wm.updateDeckConfig', (partial: Partial<DeckConfig>) => this.updateDeckConfig(partial))
    gw.expose(
      'wm.setDisplayMode',
      async (displayKey: string, mode: LayoutMode | null) => {
        if (!displayKey) return this.getState()
        if (isSmartOverlayMode(mode)) {
          throw new Error(
            `Monitor "${displayKey}" cannot override windowLayoutMode to "smart-overlay"; smart-overlay is a global mode.`
          )
        }
        await this.ownerCtx.configPatch.applyPatch((p) => {
          const nextMonitors = {
            ...(p.monitors ?? {}),
            perMonitor: { ...(p.monitors?.perMonitor ?? {}) },
          }
          const prevEntry = { ...(nextMonitors.perMonitor[displayKey] ?? {}) }
          if (mode && isPerMonitorLayoutMode(mode)) {
            prevEntry.windowLayoutMode = mode
            nextMonitors.perMonitor[displayKey] = prevEntry
          } else {
            delete prevEntry.windowLayoutMode
            if (Object.keys(prevEntry).length === 0) {
              delete nextMonitors.perMonitor[displayKey]
            } else {
              nextMonitors.perMonitor[displayKey] = prevEntry
            }
          }
          p.monitors = nextMonitors
          return p
        })
        this.syncTilingHotkeys()
        this.syncFocusBorderWatch()
        this.ownerCtx.hostDeps.refreshTrayMenu?.()
        return this.relayout('per-monitor-mode')
      }
    )
    gw.expose('wm.listStrategies', () => this.listLayoutStrategies())
    gw.expose('wm.getWindowRules', () => this.getWindowRules())
    gw.expose('wm.getDesktopLayerMode', () => deps.getDesktopLayerMode?.() ?? 'bottom-lock')
    gw.expose('wm.setDesktopLayerMode', (mode: DesktopLayerMode) =>
      deps.setDesktopLayerMode ? deps.setDesktopLayerMode(mode) : this.ownerCtx.osBridge.getDesktopAttachStatus()
    )
    gw.expose('wm.cycleDesktopLayer', () =>
      deps.cycleDesktopLayer ? deps.cycleDesktopLayer() : this.ownerCtx.osBridge.getDesktopAttachStatus()
    )
  }

  getMode(): LayoutMode | string {
    return this.state.layoutManager.getMode()
  }

  getState(): WindowManagerState {
    return this.state.layoutManager.getState()
  }

  getFocusBorder(): FocusBorderState {
    return this.state.currentFocusBorder
  }

  async setMode(mode: LayoutMode | string): Promise<WindowManagerState> {
    const prevMode = this.getMode()
    const safeMode = this.state.layoutManager.hasStrategy(mode) ? mode : 'free'
    const changing = prevMode !== safeMode
    if (safeMode === 'tiling') {
      this.ownerCtx.get('switcher')?.cancel()
    }
    if (changing) {
      await this.ownerCtx.hostDeps.onBeforeLayoutModeChange?.(prevMode, safeMode)
    }
    const st = this.state.layoutManager.setMode(safeMode)
    this.syncTilingHotkeys()
    this.syncFocusBorderWatch()
    const persistedMode: LayoutMode | null = isPerMonitorLayoutMode(safeMode)
      ? safeMode
      : isSmartOverlayMode(safeMode)
        ? 'smart-overlay'
        : null
    if (persistedMode) {
      await this.ownerCtx.configPatch.applyPatch((p) => {
        p.windowLayoutMode = persistedMode
        return p
      })
      this.ownerCtx.gateway.broadcast('shell:set-layout-mode', persistedMode)
    }
    if (changing) {
      await this.ownerCtx.hostDeps.onAfterLayoutModeChange?.(prevMode, safeMode)
    }
    this.ownerCtx.hostDeps.refreshTrayMenu?.()
    return st
  }

  relayout(reason = 'manual'): WindowManagerState {
    return this.state.layoutManager.relayout(reason)
  }

  toggleFloating(hwnd: string): WindowManagerState {
    return this.state.layoutManager.toggleFloating(hwnd)
  }

  toggleActiveFloating(): WindowManagerState {
    return this.state.layoutManager.toggleActiveFloating()
  }

  moveFocus(dir: HyprDirection): string | null {
    return this.state.layoutManager.moveFocus(dir)
  }

  swapWindow(dir: HyprDirection): boolean {
    return this.state.layoutManager.swapWindow(dir)
  }

  moveActiveWindowToDisplay(dir: 'l' | 'r'): boolean {
    return this.state.layoutManager.moveActiveWindowToDisplay(dir)
  }

  moveWindowToDisplay(hwnd: string, targetDisplayId: string): boolean {
    return this.state.layoutManager.moveWindowToDisplay(hwnd, targetDisplayId)
  }

  toggleSplit(hwnd?: string): boolean {
    return this.state.layoutManager.toggleSplit(hwnd)
  }

  resizeActive(delta: number, hwnd?: string): boolean {
    return this.state.layoutManager.resizeActive(delta, hwnd)
  }

  minimizeActive(): boolean {
    return this.state.layoutManager.minimizeActive()
  }

  cycleWindowToBottom(displayId?: string): string | null {
    return this.state.layoutManager.cycleActiveWindowToBottom(displayId)
  }

  toggleMaximizeActive(): boolean {
    return this.state.layoutManager.toggleMaximizeActive()
  }

  activateWindow(
    hwnd: string,
    opts?: { joinTiling?: boolean; targetDisplayId?: string }
  ): boolean {
    this.ownerCtx.hostDeps.clearOverlayReturnTarget?.()
    this.ownerCtx.osBridge.recordWindowRestored(hwnd)
    const ok = this.state.layoutManager.activateWindow(hwnd, opts)
    this.refreshFocusBorder({ skipIfNoTiling: true })
    this.scheduleFocusBorderSettle(160)
    return ok
  }

  preselectSplit(axis: SplitAxis | null): WindowManagerState {
    return this.state.layoutManager.preselectSplit(axis)
  }

  getTreeSnapshot(displayId?: string): DwindleSnapshot {
    return this.state.layoutManager.getTreeSnapshot(displayId)
  }

  async updateDwindleConfig(partial: Partial<DwindleConfig>): Promise<WindowManagerState> {
    const st = this.state.layoutManager.updateDwindleConfig(partial)
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.dwindle = { ...(p.dwindle ?? {}), ...partial }
      return p
    })
    return st
  }

  private scheduleDeckIconHydration(): void {
    if (this.state.disposed || this.state.deckIconHydrateInFlight) return
    const deps = this.ownerCtx.hostDeps
    if (deps.isSmokeTest || deps.isLivenessTest || deps.isPanicActive?.()) return
    const fastWins = this.ownerCtx.osBridge.listOpenWindowsFast()
    const pending = fastWins.filter(
      (w) =>
        !w.iconDataUrl &&
        Boolean(w.exePath) &&
        !this.state.attemptedDeckIconPaths.has(w.exePath!)
    )
    if (pending.length === 0) return
    for (const w of pending) {
      if (w.exePath) this.state.attemptedDeckIconPaths.add(w.exePath)
    }
    this.state.deckIconHydrateInFlight = true
    void this.ownerCtx.osBridge
      .hydrateWindowIcons(pending)
      .then((updated) => {
        if (!updated || this.state.disposed) return
        const refreshed = this.state.layoutManager.refreshDeckWindowIcons(fastWins)
        for (const ds of refreshed) {
          const enriched = this.ownerCtx.hostDeps.enrichDeckState
            ? this.ownerCtx.hostDeps.enrichDeckState(ds)
            : ds
          this.ownerCtx.gateway.broadcast('wm:deck-state', enriched)
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.state.deckIconHydrateInFlight = false
      })
  }

  getDeckState(displayId?: string): DeckState {
    const st = this.state.layoutManager.getDeckState(displayId)
    return this.ownerCtx.hostDeps.enrichDeckState
      ? this.ownerCtx.hostDeps.enrichDeckState(st)
      : st
  }

  getAllDeckStates(): DeckState[] {
    const list = this.state.layoutManager.getAllDeckStates()
    const enrich = this.ownerCtx.hostDeps.enrichDeckState
    return enrich ? list.map((st) => enrich(st)) : list
  }

  deckNavigate(dir: 'l' | 'r', displayId?: string): DeckState {
    return this.state.layoutManager.deckNavigate(dir, displayId)
  }

  deckExpandActive(displayId?: string): DeckState {
    return this.state.layoutManager.deckExpandActive(displayId)
  }

  deckRestoreFromExpanded(displayId?: string): DeckState {
    return this.state.layoutManager.deckRestoreFromExpanded(displayId)
  }

  deckParkActive(displayId?: string): DeckState {
    return this.state.layoutManager.deckParkActive(displayId)
  }

  deckUnpark(hwnd?: string, displayId?: string): DeckState {
    return this.state.layoutManager.deckUnpark(hwnd, displayId)
  }

  deckToggleParkedFocus(displayId?: string): {
    focused: boolean
    displayId: string | null
    hwnd: string | null
  } {
    return this.state.layoutManager.deckToggleParkedFocus(displayId)
  }

  deckStepParkedFocus(delta: number, displayId?: string): string | null {
    return this.state.layoutManager.deckStepParkedFocus(delta, displayId)
  }

  deckBlurParkedFocus(restorePrev = false): void {
    this.state.layoutManager.deckBlurParkedFocus(restorePrev)
  }

  hasAnyParkedWindows(): boolean {
    return this.state.layoutManager.hasAnyParkedWindows()
  }

  getAllParkedHwnds(): string[] {
    return this.state.layoutManager.getAllParkedHwnds()
  }

  getParkedFocusState(): { displayId: string; hwnd: string } | null {
    return this.state.layoutManager.getParkedFocusState()
  }

  deckFocusParkedWindow(hwnd: string, displayId?: string): boolean {
    return this.state.layoutManager.deckFocusParkedWindow(hwnd, displayId)
  }

  deckFocusHome(displayId?: string): DeckState {
    return this.state.layoutManager.deckFocusHome(displayId)
  }

  deckReturnFromHome(options?: {
    displayId?: string
    phase?: 'router-viewer' | 'deck' | 'expanded' | 'desktop'
    hwnd?: string
    focusActive?: boolean
  }): { returned: boolean; phase: DeckPhase; state: DeckState } {
    return this.state.layoutManager.deckReturnFromHome(options)
  }

  deckJumpToPage(hwnd: string, displayId?: string): DeckState {
    return this.state.layoutManager.deckJumpToPage(hwnd, displayId)
  }

  deckToggleHome(displayId?: string): DeckState {
    return this.state.layoutManager.deckToggleHome(displayId)
  }

  deckToggleDesktop(
    displayId?: string,
    options?: { scope?: ShowDesktopScope }
  ): { active: boolean; states: DeckState[] } {
    return this.state.layoutManager.deckToggleDesktop(displayId, options)
  }

  async updateDeckConfig(partial: Partial<DeckConfig>): Promise<DeckState> {
    const st = this.state.layoutManager.updateDeckConfig(partial)
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.deck = { ...(p.deck ?? {}), ...partial }
      return p
    })
    return st
  }

  registerLayoutStrategy(strategy: LayoutStrategy): void {
    this.state.layoutManager.registerStrategy(strategy)
  }

  unregisterLayoutStrategy(id: string): boolean {
    return this.state.layoutManager.unregisterStrategy(id)
  }

  listLayoutStrategies(): Array<{ id: string; label: string }> {
    return this.state.layoutManager.listStrategies()
  }

  setWindowRules(rules: readonly WindowRule[]): WindowManagerState {
    const parsed = WindowRuleListSchema.safeParse(rules)
    return this.state.layoutManager.setWindowRules(parsed.success ? parsed.data : rules)
  }

  getWindowRules(): WindowRule[] {
    return this.state.layoutManager.getWindowRules()
  }

  getProcessGroupLeader(hwnd: string): string {
    return this.state.layoutManager.getProcessGroupLeader(hwnd)
  }

  getProcessGroupFollowers(leaderHwnd: string): string[] {
    return this.state.layoutManager.getProcessGroupFollowers(leaderHwnd)
  }

  suppressEventsFor(ms: number): void {
    this.state.layoutManager.suppressEventsFor(ms)
  }

  isSuppressingEvents(): boolean {
    return this.state.layoutManager.isSuppressingEvents()
  }

  isForegroundDeferring(): boolean {
    return this.state.layoutManager.isForegroundDeferring()
  }

  beginShowDesktop(
    minimizedHwnds: readonly string[] = [],
    options?: { scope?: ShowDesktopScope; displayId?: string }
  ): void {
    this.state.layoutManager.beginShowDesktop(minimizedHwnds, options)
  }

  endShowDesktop(restoredHwnds: readonly string[] = []): void {
    this.state.layoutManager.endShowDesktop(restoredHwnds)
  }

  handleDisplayRemoved(displayId: string): void {
    this.state.layoutManager.handleDisplayRemoved(displayId)
  }

  handleWinEvent(ev: AltTabHookEvent, options?: { skipDisplayActivity?: boolean }): void {
    this.state.layoutManager.handleWinEvent(ev, options)
  }

  clearTilingHotkeys(): void {
    this.ownerCtx.osBridge.setTilingWinHotkeysEnabled(false)
    this.ownerCtx.osBridge.setWinArrowHotkeysEnabled(false)
    this.ownerCtx.osBridge.setWinEHotkeysEnabled(false)
    this.ownerCtx.osBridge.setWinWHotkeysEnabled(false)
    this.ownerCtx.osBridge.setWinQHotkeysEnabled(false)
    while (this.state.tilingHotkeyDisposers.length > 0) {
      const dispose = this.state.tilingHotkeyDisposers.pop()
      try {
        dispose?.()
      } catch {
        // 忽略
      }
    }
  }

  syncTilingHotkeys(): void {
    if (this.getMode() === 'smart-overlay') {
      while (this.state.tilingHotkeyDisposers.length > 0) {
        const dispose = this.state.tilingHotkeyDisposers.pop()
        try {
          dispose?.()
        } catch {
          // 忽略
        }
      }
      if (this.ownerCtx.hostDeps.isExplorerDeckOpen?.()) {
        this.ownerCtx.hostDeps.closeExplorerDeck?.({ immediate: true, restoreFocus: false })
      }
      // Do not clobber winArrowEnabled/winArrowHorizontalOnly managed by OverlayDrawerController.
      this.ownerCtx.osBridge.setHookProfile({
        tilingWinEnabled: false,
        winEEnabled: false,
        winWEnabled: false,
        winQEnabled: false,
      })
      return
    }
    this.clearTilingHotkeys()
    const deps = this.ownerCtx.hostDeps
    if (deps.isSmokeTest || deps.isPanicActive?.()) return
    const wm = this.state.layoutManager
    const managedIds = wm.getManagedDisplayIds()
    const hasTiling =
      managedIds.length > 0
        ? managedIds.some((id) => wm.getEffectiveMode(id) === 'tiling')
        : this.getMode() === 'tiling'
    const hasDeck =
      managedIds.length > 0
        ? managedIds.some((id) => wm.getEffectiveMode(id) === 'agent-deck')
        : this.getMode() === 'agent-deck'
    const explorerEnabled =
      Boolean(this.ownerCtx.get('explorer')) &&
      this.state.explorerEnabled &&
      (deps.isExplorerPluginEnabled?.() ?? true)

    if ((!hasDeck || !explorerEnabled) && deps.isExplorerDeckOpen?.()) {
      deps.closeExplorerDeck?.({ immediate: true, restoreFocus: false })
    }

    const osb = this.ownerCtx.osBridge
    if (process.platform === 'win32') {
      osb.setWinQHotkeysEnabled(true)
    } else {
      this.state.tilingHotkeyDisposers.push(
        osb.registerHotkey('Super+Q', () => wm.cycleActiveWindowToBottom())
      )
    }

    if (!hasTiling && !hasDeck) return

    const bindings: Array<[string, () => void]> = []
    if (hasTiling) {
      bindings.push(
        ['Alt+H', () => wm.moveFocus('l')],
        ['Alt+J', () => wm.moveFocus('d')],
        ['Alt+K', () => wm.moveFocus('u')],
        ['Alt+L', () => wm.moveFocus('r')],
        ['Alt+Shift+H', () => wm.swapWindow('l')],
        ['Alt+Shift+J', () => wm.swapWindow('d')],
        ['Alt+Shift+K', () => wm.swapWindow('u')],
        ['Alt+Shift+L', () => wm.swapWindow('r')],
        ['Alt+R', () => wm.toggleSplit()],
        ['Alt+Shift+F', () => wm.toggleActiveFloating()],
        ['Alt+=', () => wm.resizeActive(0.05)],
        ['Alt+-', () => wm.resizeActive(-0.05)]
      )
    }
    if (process.platform === 'win32') {
      osb.setTilingWinHotkeysEnabled(hasTiling)
      osb.setWinArrowHotkeysEnabled(hasTiling || hasDeck)
      osb.setWinEHotkeysEnabled(hasDeck && explorerEnabled)
      osb.setWinWHotkeysEnabled(hasDeck)
    } else {
      bindings.push(
        ['Super+Left', () => wm.moveFocus('l')],
        ['Super+Right', () => wm.moveFocus('r')],
        ['Super+Up', () => wm.moveFocus('u')],
        ['Super+Down', () => wm.moveFocus('d')],
        ['CommandOrControl+Super+Left', () => wm.swapWindow('l')],
        ['CommandOrControl+Super+Right', () => wm.swapWindow('r')],
        ['CommandOrControl+Super+Up', () => wm.swapWindow('u')],
        ['CommandOrControl+Super+Down', () => wm.swapWindow('d')],
        ['Shift+Super+Left', () => wm.moveActiveWindowToDisplay('l')],
        ['Shift+Super+Right', () => wm.moveActiveWindowToDisplay('r')]
      )
      if (hasDeck && explorerEnabled && deps.toggleExplorerDeck) {
        bindings.push(['Super+E', () => deps.toggleExplorerDeck?.()])
      }
      if (hasDeck) {
        bindings.push(['Super+W', () => wm.deckToggleParkedFocus()])
      }
      if (hasTiling) {
        bindings.push(
          ['Super+N', () => wm.minimizeActive()],
          ['Super+M', () => wm.toggleMaximizeActive()]
        )
      }
    }
    for (const [accel, fn] of bindings) {
      this.state.tilingHotkeyDisposers.push(osb.registerHotkey(accel, fn))
    }
  }

  private hasAnyTilingDisplay(): boolean {
    const wm = this.state.layoutManager
    const managedIds = wm.getManagedDisplayIds()
    if (managedIds.length > 0) {
      return managedIds.some((id) => wm.getEffectiveMode(id) === 'tiling')
    }
    return wm.getMode() === 'tiling'
  }

  private syncFocusBorderWatch(): void {
    const deps = this.ownerCtx.get('hostDeps')
    const shouldPoll =
      !this.state.disposed &&
      this.state.focusBorderWatchRequested &&
      this.state.focusBorderEnabled &&
      process.platform === 'win32' &&
      !deps?.isSmokeTest &&
      !deps?.isLivenessTest &&
      !deps?.isPanicActive?.() &&
      this.hasAnyTilingDisplay()
    if (!shouldPoll) {
      if (this.state.focusBorderPollTimer) {
        clearInterval(this.state.focusBorderPollTimer)
        this.state.focusBorderPollTimer = null
      }
      return
    }
    if (!this.state.focusBorderPollTimer) {
      this.state.focusBorderPollTimer = setInterval(() => {
        this.refreshFocusBorder({ skipIfNoTiling: true })
      }, 200)
      this.state.focusBorderPollTimer.unref?.()
    }
  }

  refreshFocusBorder(opts?: { skipIfNoTiling?: boolean }): void {
    if (this.state.disposed) return
    const deps = this.ownerCtx.get('hostDeps')
    if (!deps) return
    if (
      !this.state.focusBorderEnabled ||
      deps.isSmokeTest ||
      deps.isLivenessTest ||
      deps.isPanicActive?.() ||
      deps.getActiveOverlayView?.() ||
      this.state.currentSnapActive ||
      process.platform !== 'win32'
    ) {
      this.emitFocusBorder({ active: false })
      return
    }
    if (opts?.skipIfNoTiling && !this.hasAnyTilingDisplay()) {
      this.emitFocusBorder({ active: false })
      this.syncFocusBorderWatch()
      return
    }
    const frame = this.ownerCtx.osBridge.getFocusedWindowFrame()
    if (!frame) {
      this.emitFocusBorder({ active: false })
      return
    }
    // 最大化窗口（包括用 Win+M 最大化的平铺窗口）会填满整个显示器：
    // 焦点环会贴在屏幕边缘，而全屏透明浮层只会影响其下方硬件视频叠加层的性能。此处直接跳过。
    if (frame.isMaximized) {
      this.emitFocusBorder({ active: false })
      return
    }
    let displayId = frame.displayId
    if (!displayId) {
      const known = deps.getManagedDisplays?.() ?? deps.listDisplays?.() ?? []
      const primary = known.find((d) => d.isPrimary) ?? known[0]
      displayId = primary?.id
    }
    if (displayId) {
      const targetDisplay =
        deps.getDisplayById?.(displayId) ??
        deps.listDisplays?.().find((d) => d.id === displayId) ??
        deps.getManagedDisplays?.().find((d) => d.id === displayId)
      const monitorsCfg = deps.getMonitorsConfig?.()
      if (targetDisplay && monitorsCfg && !isDisplayManaged(targetDisplay, monitorsCfg)) {
        this.emitFocusBorder({ active: false })
        return
      }
      const managedDisplays = deps.getManagedDisplays?.()
      if (managedDisplays && managedDisplays.length > 0 && !managedDisplays.some((d) => d.id === displayId)) {
        this.emitFocusBorder({ active: false })
        return
      }
    }
    // 仅在平铺模式下渲染外部窗口焦点边框。
    const effectiveMode = this.state.layoutManager.getEffectiveMode(
      displayId ?? this.state.layoutManager.getPrimaryDisplayId()
    )
    if (effectiveMode !== 'tiling') {
      this.emitFocusBorder({ active: false })
      return
    }
    const targetDisplay = displayId
      ? (deps.getDisplayById?.(displayId) ??
        deps.listDisplays?.().find((d) => d.id === displayId) ??
        deps.getManagedDisplays?.().find((d) => d.id === displayId))
      : undefined
    if (targetDisplay && this.ownerCtx.osBridge.isDisplayCoveredByFullscreenWindow(targetDisplay.boundsPx)) {
      this.emitFocusBorder({ active: false })
      return
    }
    const metrics =
      deps.getDisplayMetrics?.(displayId) ??
      (targetDisplay
        ? { bounds: targetDisplay.boundsDip, scaleFactor: targetDisplay.scaleFactor }
        : deps.getPrimaryDisplayMetrics?.())
    if (!metrics) {
      this.emitFocusBorder({ active: false })
      return
    }
    const sf = targetDisplay?.scaleFactor || metrics.scaleFactor || 1
    const fallbackBoundsPx = targetDisplay?.boundsPx ?? {
      x: Math.round(metrics.bounds.x * sf),
      y: Math.round(metrics.bounds.y * sf),
      w: Math.round(metrics.bounds.w * sf),
      h: Math.round(metrics.bounds.h * sf),
    }
    const overlayPx = deps.getOverlayPhysicalBounds?.(displayId) ?? fallbackBoundsPx
    const monitorsCfg = deps.getMonitorsConfig?.()
    const topbarMode =
      targetDisplay && monitorsCfg ? resolveDisplayTopbarMode(targetDisplay, monitorsCfg) : 'full'
    const topbarHeightDip = topbarMode === 'none' ? 0 : (deps.topbarHeight ?? 40)
    const layout = computeFocusBorderOverlayLayout(
      frame.rectPx,
      metrics.bounds,
      overlayPx,
      sf,
      topbarHeightDip,
      targetDisplay?.boundsPx
    )
    if (!layout) {
      this.emitFocusBorder({ active: false })
      return
    }
    this.emitFocusBorder({
      active: true,
      hwnd: frame.hwnd,
      rect: layout.rect,
      topClipDip: layout.topClipDip,
      isMaximized: frame.isMaximized,
      dragging: this.state.externalDragActive,
      ...(displayId ? { displayId } : {}),
    })
  }

  scheduleFocusBorderSettle(delayMs = 70): void {
    if (this.state.disposed || !this.state.focusBorderEnabled || !this.hasAnyTilingDisplay()) {
      return
    }
    if (this.state.focusBorderSettleTimer) {
      clearTimeout(this.state.focusBorderSettleTimer)
    }
    this.state.focusBorderSettleTimer = setTimeout(() => {
      this.state.focusBorderSettleTimer = null
      this.refreshFocusBorder({ skipIfNoTiling: true })
    }, delayMs)
  }

  clearFocusBorderWatch(): void {
    this.state.focusBorderWatchRequested = false
    if (this.state.focusBorderPollTimer) {
      clearInterval(this.state.focusBorderPollTimer)
      this.state.focusBorderPollTimer = null
    }
    if (this.state.focusBorderSettleTimer) {
      clearTimeout(this.state.focusBorderSettleTimer)
      this.state.focusBorderSettleTimer = null
    }
    this.state.externalDragActive = false
    const prevDisplayId = this.state.currentFocusBorder.displayId
    this.state.currentFocusBorder = { active: false }
    this.ownerCtx.hostDeps.onFocusBorderVisibility?.(false, prevDisplayId)
  }

  clearFocusBorderOverlay(): void {
    this.emitFocusBorder({ active: false })
  }

  startFocusBorderWatch(): void {
    const deps = this.ownerCtx.hostDeps
    if (process.platform !== 'win32' || deps.isSmokeTest || deps.isLivenessTest || deps.isPanicActive?.()) {
      return
    }
    this.state.focusBorderWatchRequested = true
    this.syncFocusBorderWatch()
    this.refreshFocusBorder({ skipIfNoTiling: true })
  }

  setExternalDragActive(active: boolean): void {
    this.state.externalDragActive = active
  }

  suspend(): void {
    this.clearFocusBorderWatch()
    this.clearTilingHotkeys()
    this.state.layoutManager.suspend()
  }

  dispose(): void {
    this.state.disposed = true
    this.clearFocusBorderWatch()
    this.clearTilingHotkeys()
    this.state.layoutManager.dispose()
  }
}
