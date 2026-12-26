import { Service, type Context } from '@deepseek-ai/cordis'
import {
  EDGE_DOCK_CLOSE_ANIM_MS,
  computeTopEdgeDockLayout,
  isPointInRect,
  normalizeEdgeDockConfig,
  type EdgeDockPluginState,
  type EdgeDockPhase,
  type EdgeDockSlotLayout,
  type NormalizedEdgeDockConfig,
  type SimpleRect,
} from '@superagent/shared'
import '../types'

const CURSOR_POLL_INTERVAL_MS = 120
const FULLSCREEN_POLL_INTERVAL_MS = 1000

export interface ElectronEdgeDockDeps {
  BrowserWindow?: new (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow
  screen?: { getCursorScreenPoint(): { x: number; y: number } }
  loadWindowUrl?: (
    win: Electron.BrowserWindow,
    role: 'edge-dock',
    params?: Record<string, string>
  ) => void
  shellPreloadPath?: string
  now?: () => number
}

interface EdgeDockEntry {
  pluginId: string
  displayId: string
  scaleFactor: number
  displayOriginDip: { x: number; y: number }
  displayOriginPx: { x: number; y: number }
  inEnforceBounds: boolean
  config: NormalizedEdgeDockConfig
  layout: EdgeDockSlotLayout
  phase: EdgeDockPhase
  pinned: boolean
  autoHidePaused: boolean
  inputFocused: boolean
  suppressedByFullscreen: boolean
  mousePassthrough: boolean
  window: Electron.BrowserWindow | null
  hoverTimer: NodeJS.Timeout | null
  hideTimer: NodeJS.Timeout | null
  closeAnimTimer: NodeJS.Timeout | null
  enforceBoundsTimer: NodeJS.Timeout | null
  outsideSince: number | null
}

function cloneRect(r: SimpleRect): SimpleRect {
  return { x: r.x, y: r.y, w: r.w, h: r.h }
}

function cloneLayout(layout: EdgeDockSlotLayout): EdgeDockSlotLayout {
  return {
    ...layout,
    peekWindowRectDip: cloneRect(layout.peekWindowRectDip),
    expandedWindowRectDip: cloneRect(layout.expandedWindowRectDip),
    expandedPanelRectDip: cloneRect(layout.expandedPanelRectDip),
  }
}

export class EdgeDockManagerService extends Service {
  static readonly provide = 'edgeDock'
  static readonly inject = ['gateway', 'sandboxHost', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly deps: ElectronEdgeDockDeps
  private readonly entries = new Map<string, EdgeDockEntry>()
  private cursorPollTimer: NodeJS.Timeout | null = null
  private fullscreenPollTimer: NodeJS.Timeout | null = null
  private clickCatcherArmed = false
  private panicSuspended = false
  private disposed = false

  constructor(ctx: Context, deps: ElectronEdgeDockDeps = {}) {
    super(ctx, 'edgeDock')
    this.ownerCtx = ctx
    this.deps = deps

    this.registerRpcs()
    ctx.on('sandbox:status-changed', () => {
      this.reconcile()
    })
    ctx.effect(() => () => {
      this.dispose()
    }, 'edge-dock:cleanup')
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private isPanicActive(): boolean {
    return this.panicSuspended || Boolean(this.ownerCtx.hostDeps.isPanicActive?.())
  }

  private canCreateNativeWindow(): boolean {
    return (
      !this.ownerCtx.hostDeps.isSmokeTest &&
      !this.ownerCtx.hostDeps.isLivenessTest &&
      Boolean(this.deps.BrowserWindow)
    )
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('edgeDock.list', () => this.list())
    gw.expose('edgeDock.getState', (pluginId: string) => this.getState(pluginId))
    gw.expose('edgeDock.open', (pluginId: string, opts?: { focus?: boolean }) =>
      this.open(pluginId, opts)
    )
    gw.expose(
      'edgeDock.collapse',
      (pluginId: string, opts?: { immediate?: boolean; forceUnpin?: boolean }) =>
        this.collapse(pluginId, opts)
    )
    gw.expose('edgeDock.setPinned', (pluginId: string, pinned: boolean) =>
      this.setPinned(pluginId, Boolean(pinned))
    )
    gw.expose('edgeDock.setAutoHidePaused', (pluginId: string, paused: boolean) =>
      this.setAutoHidePaused(pluginId, Boolean(paused))
    )
    gw.expose('edgeDock.setMousePassthrough', (pluginId: string, ignore: boolean) =>
      this.setMousePassthrough(pluginId, Boolean(ignore))
    )
    gw.expose('edgeDock.pointerEnter', (pluginId: string) => this.pointerEnter(pluginId))
    gw.expose('edgeDock.pointerLeave', (pluginId: string) => this.pointerLeave(pluginId))
  }

  private resolvePrimaryDisplay(): {
    id: string
    boundsDip: SimpleRect
    boundsPx: SimpleRect
    scaleFactor: number
  } {
    const displays = this.ownerCtx.hostDeps.listDisplays?.() ?? []
    const primary = displays.find((d) => d.isPrimary) ?? displays[0]
    if (primary) {
      return {
        id: primary.id,
        boundsDip: cloneRect(primary.boundsDip),
        boundsPx: cloneRect(primary.boundsPx),
        scaleFactor: primary.scaleFactor || 1,
      }
    }
    const metrics = this.ownerCtx.hostDeps.getPrimaryDisplayMetrics?.()
    if (metrics) {
      const sf = metrics.scaleFactor || 1
      return {
        id: 'primary',
        boundsDip: cloneRect(metrics.bounds),
        boundsPx: {
          x: Math.round(metrics.bounds.x * sf),
          y: Math.round(metrics.bounds.y * sf),
          w: Math.round(metrics.bounds.w * sf),
          h: Math.round(metrics.bounds.h * sf),
        },
        scaleFactor: sf,
      }
    }
    return {
      id: 'primary',
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      scaleFactor: 1,
    }
  }

  private getTargetRectDip(entry: EdgeDockEntry): SimpleRect {
    return entry.phase === 'peek'
      ? entry.layout.peekWindowRectDip
      : entry.layout.expandedWindowRectDip
  }

  private toEntryPhysicalRect(entry: EdgeDockEntry, rectDip: SimpleRect): SimpleRect {
    const sf = entry.scaleFactor > 0 ? entry.scaleFactor : 1
    return {
      x: Math.round(entry.displayOriginPx.x + (rectDip.x - entry.displayOriginDip.x) * sf),
      y: Math.round(entry.displayOriginPx.y + (rectDip.y - entry.displayOriginDip.y) * sf),
      w: Math.max(1, Math.round(rectDip.w * sf)),
      h: Math.max(1, Math.round(rectDip.h * sf)),
    }
  }

  private snapshot(entry: EdgeDockEntry): EdgeDockPluginState {
    return {
      pluginId: entry.pluginId,
      displayId: entry.displayId,
      phase: entry.phase,
      pinned: entry.pinned,
      autoHidePaused: entry.autoHidePaused,
      inputFocused: entry.inputFocused,
      suppressedByFullscreen: entry.suppressedByFullscreen,
      config: { ...entry.config },
      layout: cloneLayout(entry.layout),
    }
  }

  private isCursorInsideEntry(entry: EdgeDockEntry, pad = 4): boolean {
    if (!this.deps.screen) return false
    const pt = this.deps.screen.getCursorScreenPoint()
    return (
      isPointInRect(pt, entry.layout.expandedPanelRectDip, pad) ||
      isPointInRect(pt, entry.layout.peekWindowRectDip, pad)
    )
  }

  private setWindowMousePassthrough(entry: EdgeDockEntry, ignore: boolean): void {
    const win = entry.window
    if (entry.mousePassthrough === ignore && (!win || win.isDestroyed())) return
    if (entry.mousePassthrough === ignore) return
    entry.mousePassthrough = ignore
    if (!win || win.isDestroyed()) return
    try {
      if (ignore) {
        win.setIgnoreMouseEvents?.(true, { forward: true })
      } else {
        win.setIgnoreMouseEvents?.(false)
      }
    } catch {
      // 忽略窗口销毁竞态
    }
  }

  private broadcastState(entry: EdgeDockEntry): void {
    const snap = this.snapshot(entry)
    this.ownerCtx.gateway.broadcast('edgeDock:state', snap)
    const allWins = this.ownerCtx.hostDeps.getAllWindows?.()
    const alreadyCovered = Boolean(entry.window && allWins?.includes(entry.window))
    if (
      !alreadyCovered &&
      entry.window &&
      !entry.window.isDestroyed() &&
      !entry.window.webContents?.isDestroyed?.()
    ) {
      try {
        entry.window.webContents.send('cordis:event', {
          event: 'edgeDock:state',
          payload: snap,
          ts: this.now(),
        })
      } catch {
        // 忽略窗口销毁竞态
      }
    }
    this.ownerCtx.sandboxHost.pushDockStateToTier2(entry.pluginId, snap)
  }

  private clearEntryTimers(entry: EdgeDockEntry): void {
    if (entry.hoverTimer) {
      clearTimeout(entry.hoverTimer)
      entry.hoverTimer = null
    }
    if (entry.hideTimer) {
      clearTimeout(entry.hideTimer)
      entry.hideTimer = null
    }
    if (entry.closeAnimTimer) {
      clearTimeout(entry.closeAnimTimer)
      entry.closeAnimTimer = null
    }
    if (entry.enforceBoundsTimer) {
      clearTimeout(entry.enforceBoundsTimer)
      entry.enforceBoundsTimer = null
    }
    entry.outsideSince = null
  }

  private destroyEntryWindow(entry: EdgeDockEntry): void {
    this.clearEntryTimers(entry)
    const win = entry.window
    entry.window = null
    entry.mousePassthrough = false
    if (win && !win.isDestroyed()) {
      try {
        win.destroy()
      } catch {
        // 忽略已销毁窗口
      }
    }
  }

  private ensureEntryWindow(entry: EdgeDockEntry): Electron.BrowserWindow | null {
    if (!this.canCreateNativeWindow() || this.disposed) return null
    if (entry.window && !entry.window.isDestroyed()) return entry.window
    const BrowserWindowCtor = this.deps.BrowserWindow!
    const rect =
      entry.phase === 'peek'
        ? entry.layout.peekWindowRectDip
        : entry.layout.expandedWindowRectDip

    const win = new BrowserWindowCtor({
      x: rect.x,
      y: rect.y,
      width: rect.w,
      height: rect.h,
      minWidth: 1,
      minHeight: 1,
      frame: false,
      thickFrame: false,
      roundedCorners: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      autoHideMenuBar: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      focusable: true,
      show: false,
      hasShadow: false,
      title: 'superagent EdgeDock',
      webPreferences: {
        preload: this.deps.shellPreloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    })

    win.setMenu?.(null)
    win.setMenuBarVisibility?.(false)
    win.setMinimumSize?.(1, 1)
    win.setAlwaysOnTop?.(true, 'screen-saver')
    entry.window = win

    win.once?.('ready-to-show', () => {
      if (win.isDestroyed() || this.disposed || this.entries.get(entry.pluginId) !== entry) return
      if (this.isPanicActive() || entry.suppressedByFullscreen) return
      win.showInactive?.()
      this.scheduleEnforceBounds(entry, 20, true)
    })

    win.on?.('move', () => {
      if (
        this.disposed ||
        entry.inEnforceBounds ||
        entry.suppressedByFullscreen ||
        this.isPanicActive() ||
        win.isDestroyed()
      ) {
        return
      }
      const b = win.getBounds?.()
      const target = this.getTargetRectDip(entry)
      if (b && (b.x !== target.x || b.y !== target.y)) {
        this.scheduleEnforceBounds(entry, 20, false)
      }
    })

    win.webContents?.once?.('did-finish-load', () => {
      if (win.isDestroyed() || this.disposed || this.entries.get(entry.pluginId) !== entry) return
      this.broadcastState(entry)
    })

    win.webContents?.on?.('before-input-event', (_event, input) => {
      if (this.disposed || this.entries.get(entry.pluginId) !== entry) return
      if (
        input.type === 'keyDown' &&
        input.key === 'Escape' &&
        !input.control &&
        !input.alt &&
        !input.meta &&
        (entry.phase === 'open' || entry.phase === 'pinned')
      ) {
        this.collapse(entry.pluginId, { forceUnpin: true })
      }
    })

    win.on?.('blur', () => {
      if (this.disposed || this.entries.get(entry.pluginId) !== entry) return
      entry.inputFocused = false
      if (entry.phase === 'open' && !entry.pinned && !entry.autoHidePaused) {
        this.collapse(entry.pluginId)
      } else {
        this.broadcastState(entry)
      }
    })

    win.on?.('closed', () => {
      this.clearEntryTimers(entry)
      if (entry.window === win) {
        entry.window = null
        entry.mousePassthrough = false
      }
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
    })

    this.deps.loadWindowUrl?.(win, 'edge-dock', {
      pluginId: entry.pluginId,
      displayId: entry.displayId,
    })

    return win
  }

  private scheduleEnforceBounds(entry: EdgeDockEntry, delayMs = 20, raiseTopbar = false): void {
    if (entry.enforceBoundsTimer) {
      clearTimeout(entry.enforceBoundsTimer)
      entry.enforceBoundsTimer = null
    }
    entry.enforceBoundsTimer = setTimeout(() => {
      entry.enforceBoundsTimer = null
      if (this.disposed || this.entries.get(entry.pluginId) !== entry) return
      if (this.isPanicActive() || entry.suppressedByFullscreen) return
      const win = entry.window
      if (!win || win.isDestroyed()) return
      this.applyEntryBounds(entry)
      if (raiseTopbar) {
        this.raiseAboveTopbar(entry.displayId)
      }
    }, delayMs)
    entry.enforceBoundsTimer.unref?.()
  }

  private applyEntryBounds(entry: EdgeDockEntry): void {
    const win = entry.window
    if (!win || win.isDestroyed() || entry.inEnforceBounds) return
    entry.inEnforceBounds = true
    try {
      const rect = this.getTargetRectDip(entry)
      try {
        win.setBounds?.({
          x: rect.x,
          y: rect.y,
          width: rect.w,
          height: rect.h,
        })
      } catch {
        // 忽略瞬时窗口销毁
      }
      // 通过原生 Win32 SetWindowPos 定位，绕过 Chromium 按顶部 AppBar workArea 向下裁剪到 y=40 的限制
      this.ownerCtx
        .get('osBridge')
        ?.raiseWindowTopmost(win, this.toEntryPhysicalRect(entry, rect))
    } finally {
      entry.inEnforceBounds = false
    }
  }

  reconcile(): void {
    if (this.disposed) return
    if (this.ownerCtx.hostDeps.isDisplayShellReady && !this.ownerCtx.hostDeps.isDisplayShellReady()) {
      return
    }
    const primary = this.resolvePrimaryDisplay()
    const hasTopbar = this.ownerCtx.hostDeps.isTopbarVisibleOnDisplay?.(primary.id) ?? true
    const plugins = this.ownerCtx.sandboxHost.listPlugins()
    const desired = plugins.filter(
      (p) => p.manifest.mountMode === 'edge-dock' && p.enabled && p.status !== 'disabled'
    )
    const desiredIds = new Set(desired.map((p) => p.manifest.id))

    for (const [id, entry] of this.entries) {
      if (!desiredIds.has(id)) {
        this.destroyEntryWindow(entry)
        this.entries.delete(id)
      }
    }

    if (desired.length === 0) {
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
      return
    }

    const configById = new Map<string, NormalizedEdgeDockConfig>()
    const layoutItems = desired.map((p) => {
      const cfg = normalizeEdgeDockConfig(p.manifest)
      configById.set(p.manifest.id, cfg)
      return {
        pluginId: p.manifest.id,
        displayId: primary.id,
        config: cfg,
      }
    })

    const layouts = computeTopEdgeDockLayout(primary.boundsDip, layoutItems, { hasTopbar })
    const osb = this.ownerCtx.get('osBridge')
    const suppressed = osb?.isDisplayCoveredByFullscreenWindow(primary.boundsPx) ?? false

    for (const layout of layouts) {
      const cfg = configById.get(layout.pluginId)!
      const existing = this.entries.get(layout.pluginId)
      if (existing) {
        const wasSuppressed = existing.suppressedByFullscreen
        existing.displayId = primary.id
        existing.scaleFactor = primary.scaleFactor
        existing.displayOriginDip = { x: primary.boundsDip.x, y: primary.boundsDip.y }
        existing.displayOriginPx = { x: primary.boundsPx.x, y: primary.boundsPx.y }
        existing.config = cfg
        existing.layout = layout
        existing.suppressedByFullscreen = suppressed
        if (!existing.window || existing.window.isDestroyed()) {
          this.ensureEntryWindow(existing)
        } else if (suppressed || this.isPanicActive()) {
          if (existing.phase === 'open' || existing.phase === 'closing') {
            this.collapse(existing.pluginId, { immediate: true, forceUnpin: false })
          }
          existing.window.hide?.()
        } else {
          this.applyEntryBounds(existing)
          if (wasSuppressed) {
            existing.window.showInactive?.()
          }
        }
        this.broadcastState(existing)
      } else {
        const entry: EdgeDockEntry = {
          pluginId: layout.pluginId,
          displayId: primary.id,
          scaleFactor: primary.scaleFactor,
          displayOriginDip: { x: primary.boundsDip.x, y: primary.boundsDip.y },
          displayOriginPx: { x: primary.boundsPx.x, y: primary.boundsPx.y },
          inEnforceBounds: false,
          config: cfg,
          layout,
          phase: 'peek',
          pinned: false,
          autoHidePaused: false,
          inputFocused: false,
          suppressedByFullscreen: suppressed,
          mousePassthrough: false,
          window: null,
          hoverTimer: null,
          hideTimer: null,
          closeAnimTimer: null,
          enforceBoundsTimer: null,
          outsideSince: null,
        }
        this.entries.set(layout.pluginId, entry)
        this.ensureEntryWindow(entry)
        this.broadcastState(entry)
      }
    }

    if (!this.isPanicActive() && !suppressed) {
      this.raiseAboveTopbar(primary.id)
    }
    this.syncClickCatcher()
    this.syncCursorPoll()
    this.syncFullscreenPoll()
  }

  list(): EdgeDockPluginState[] {
    return Array.from(this.entries.values()).map((e) => this.snapshot(e))
  }

  getState(pluginId: string): EdgeDockPluginState | null {
    const entry = this.entries.get(pluginId)
    return entry ? this.snapshot(entry) : null
  }

  pointerEnter(pluginId: string): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry || entry.suppressedByFullscreen || this.isPanicActive()) return false
    if (entry.hideTimer) {
      clearTimeout(entry.hideTimer)
      entry.hideTimer = null
    }
    entry.outsideSince = null

    if (entry.phase === 'closing') {
      if (entry.closeAnimTimer) {
        clearTimeout(entry.closeAnimTimer)
        entry.closeAnimTimer = null
      }
      entry.phase = entry.pinned ? 'pinned' : 'open'
      this.setWindowMousePassthrough(entry, false)
      this.broadcastState(entry)
      this.syncClickCatcher()
      this.syncCursorPoll()
      return true
    }

    if (entry.phase === 'peek') {
      if (entry.hoverTimer) clearTimeout(entry.hoverTimer)
      if (entry.config.hoverDelayMs <= 0) {
        return this.open(pluginId, { focus: false })
      }
      entry.hoverTimer = setTimeout(() => {
        entry.hoverTimer = null
        this.open(pluginId, { focus: false })
      }, entry.config.hoverDelayMs)
      return true
    }

    return true
  }

  pointerLeave(pluginId: string): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    if (entry.hoverTimer) {
      clearTimeout(entry.hoverTimer)
      entry.hoverTimer = null
    }
    if (entry.phase === 'open' && !entry.pinned && !entry.autoHidePaused && !entry.inputFocused) {
      if (entry.hideTimer) clearTimeout(entry.hideTimer)
      if (entry.config.hideDelayMs <= 0) {
        if (this.isCursorInsideEntry(entry, 4)) return true
        return this.collapse(pluginId)
      }
      entry.hideTimer = setTimeout(() => {
        entry.hideTimer = null
        const cur = this.entries.get(pluginId)
        if (
          cur &&
          cur.phase === 'open' &&
          !cur.pinned &&
          !cur.autoHidePaused &&
          !cur.inputFocused &&
          !this.isCursorInsideEntry(cur, 4)
        ) {
          this.collapse(pluginId)
        }
      }, entry.config.hideDelayMs)
    }
    return true
  }

  open(pluginId: string, opts?: { focus?: boolean }): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry || entry.suppressedByFullscreen || this.isPanicActive()) return false

    this.clearEntryTimers(entry)

    // 收起其他未钉住的已展开 edge-dock 抽屉，避免多个抽屉叠加遮挡
    for (const [otherId, other] of this.entries) {
      if (otherId === pluginId || other.pinned) continue
      if (other.phase === 'open' || other.phase === 'closing') {
        this.collapse(otherId, { immediate: true })
      }
    }

    const win = this.ensureEntryWindow(entry)
    entry.phase = entry.pinned ? 'pinned' : 'open'
    this.setWindowMousePassthrough(entry, false)
    if (win && !win.isDestroyed()) {
      this.applyEntryBounds(entry)
      if (opts?.focus) {
        win.show?.()
        win.focus?.()
      } else {
        win.showInactive?.()
      }
      this.raiseAboveTopbar(entry.displayId)
    }

    this.broadcastState(entry)
    this.syncClickCatcher()
    this.syncCursorPoll()
    return true
  }

  collapse(pluginId: string, opts?: { immediate?: boolean; forceUnpin?: boolean }): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    if (entry.pinned && !opts?.forceUnpin) return false

    this.clearEntryTimers(entry)
    entry.pinned = false
    entry.inputFocused = false
    entry.autoHidePaused = false

    const win = entry.window
    if (win && !win.isDestroyed() && win.isFocused?.()) {
      win.blur?.()
    }

    if (opts?.immediate || entry.phase === 'peek') {
      entry.phase = 'peek'
      this.setWindowMousePassthrough(entry, false)
      this.applyEntryBounds(entry)
      if (win && !win.isDestroyed() && !entry.suppressedByFullscreen && !this.isPanicActive()) {
        this.raiseAboveTopbar(entry.displayId)
      }
      this.broadcastState(entry)
      this.syncClickCatcher()
      this.syncCursorPoll()
      return true
    }

    entry.phase = 'closing'
    this.setWindowMousePassthrough(entry, true)
    this.broadcastState(entry)
    this.syncClickCatcher()
    this.syncCursorPoll()

    entry.closeAnimTimer = setTimeout(() => {
      entry.closeAnimTimer = null
      const cur = this.entries.get(pluginId)
      if (!cur || cur.phase !== 'closing') return
      cur.phase = 'peek'
      this.setWindowMousePassthrough(cur, false)
      this.applyEntryBounds(cur)
      if (
        cur.window &&
        !cur.window.isDestroyed() &&
        !cur.suppressedByFullscreen &&
        !this.isPanicActive()
      ) {
        this.raiseAboveTopbar(cur.displayId)
      }
      this.broadcastState(cur)
      this.syncClickCatcher()
      this.syncCursorPoll()
    }, EDGE_DOCK_CLOSE_ANIM_MS)

    return true
  }

  setPinned(pluginId: string, pinned: boolean): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry || !entry.config.pinnable) return false
    if (pinned) {
      entry.pinned = true
      if (entry.phase === 'peek' || entry.phase === 'closing') {
        return this.open(pluginId, { focus: false })
      }
      this.clearEntryTimers(entry)
      entry.phase = 'pinned'
      this.broadcastState(entry)
      this.syncClickCatcher()
      this.syncCursorPoll()
      return true
    }
    entry.pinned = false
    if (entry.phase === 'pinned') {
      entry.phase = 'open'
    }
    this.broadcastState(entry)
    this.syncClickCatcher()
    this.syncCursorPoll()
    return true
  }

  setAutoHidePaused(pluginId: string, paused: boolean): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    entry.autoHidePaused = paused
    if (paused) {
      if (entry.hideTimer) {
        clearTimeout(entry.hideTimer)
        entry.hideTimer = null
      }
      entry.outsideSince = null
    }
    this.broadcastState(entry)
    this.syncCursorPoll()
    return true
  }

  setInputFocused(pluginId: string, focused: boolean): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    if (entry.inputFocused === focused) return true
    entry.inputFocused = focused
    if (focused) {
      if (entry.hideTimer) {
        clearTimeout(entry.hideTimer)
        entry.hideTimer = null
      }
      entry.outsideSince = null
    }
    this.broadcastState(entry)
    this.syncCursorPoll()
    return true
  }

  setMousePassthrough(pluginId: string, ignore: boolean): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    if (entry.phase !== 'open' && entry.phase !== 'pinned') return false
    if (ignore && this.isCursorInsideEntry(entry, 0)) return false
    this.setWindowMousePassthrough(entry, ignore)
    return true
  }

  resetTransientLocks(pluginId: string): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    const changed = entry.autoHidePaused || entry.inputFocused
    entry.autoHidePaused = false
    entry.inputFocused = false
    if (changed) {
      this.broadcastState(entry)
      this.syncCursorPoll()
    }
    return changed
  }

  handleOutsideClick(): boolean {
    let collapsed = false
    for (const [id, entry] of this.entries) {
      if (entry.pinned) continue
      if (entry.phase === 'open') {
        this.collapse(id)
        collapsed = true
      }
    }
    return collapsed
  }

  resyncClickCatcher(): void {
    this.syncClickCatcher()
  }

  collapseAllUnpinned(opts?: { immediate?: boolean }): void {
    for (const [id, entry] of this.entries) {
      if (entry.pinned) continue
      if (entry.phase === 'open' || entry.phase === 'closing') {
        this.collapse(id, opts)
      }
    }
  }

  syncFullscreenSuppression(): void {
    if (this.disposed || this.entries.size === 0) return
    const primary = this.resolvePrimaryDisplay()
    const osb = this.ownerCtx.get('osBridge')
    const suppressed = osb?.isDisplayCoveredByFullscreenWindow(primary.boundsPx) ?? false
    let changed = false
    for (const entry of this.entries.values()) {
      if (entry.suppressedByFullscreen === suppressed) continue
      entry.suppressedByFullscreen = suppressed
      changed = true
      if (suppressed) {
        if (entry.phase === 'open' || entry.phase === 'closing') {
          this.collapse(entry.pluginId, { immediate: true, forceUnpin: false })
        }
        entry.window?.hide?.()
      } else if (!this.isPanicActive() && entry.window && !entry.window.isDestroyed()) {
        this.applyEntryBounds(entry)
        entry.window.showInactive?.()
        this.raiseAboveTopbar(entry.displayId)
      }
      this.broadcastState(entry)
    }
    if (changed) {
      this.syncClickCatcher()
      this.syncCursorPoll()
    }
  }

  raiseAboveTopbar(displayId?: string): void {
    const osb = this.ownerCtx.get('osBridge')
    if (!osb || this.isPanicActive()) return
    for (const entry of this.entries.values()) {
      if (displayId && entry.displayId !== displayId) continue
      if (entry.suppressedByFullscreen) continue
      const win = entry.window
      if (!win || win.isDestroyed()) continue
      entry.inEnforceBounds = true
      try {
        osb.raiseWindowTopmost(win, this.toEntryPhysicalRect(entry, this.getTargetRectDip(entry)))
      } finally {
        entry.inEnforceBounds = false
      }
    }
    this.ownerCtx.hostDeps.raiseOverlayAboveEdgeDock?.(displayId)
  }

  private syncClickCatcher(): void {
    const osb = this.ownerCtx.get('osBridge')
    if (!osb) return
    // Spotlight / Launchpad / Switcher 拥有更高优先级，不抢占其 click catcher
    if (this.ownerCtx.hostDeps.getActiveOverlayView?.()) {
      this.clickCatcherArmed = false
      return
    }
    const openEntry = Array.from(this.entries.values()).find(
      (e) =>
        !e.pinned &&
        e.phase === 'open' &&
        e.window &&
        !e.window.isDestroyed()
    )
    if (!openEntry || !openEntry.window) {
      if (this.clickCatcherArmed) {
        osb.setOverlayClickCatcher(null)
        this.clickCatcherArmed = false
      }
      return
    }
    const primaryHwnd = osb.getWindowHandleString(openEntry.window)
    if (!primaryHwnd) return
    const keepHwnds: string[] = []
    for (const other of this.entries.values()) {
      if (other === openEntry || !other.window || other.window.isDestroyed()) continue
      const h = osb.getWindowHandleString(other.window)
      if (h) keepHwnds.push(h)
    }
    osb.setOverlayClickCatcher(primaryHwnd, keepHwnds)
    this.clickCatcherArmed = true
  }

  private syncCursorPoll(): void {
    const needPoll =
      !this.disposed &&
      !this.isPanicActive() &&
      Boolean(this.deps.screen) &&
      Array.from(this.entries.values()).some(
        (e) =>
          e.phase === 'open' &&
          !e.pinned &&
          !e.autoHidePaused &&
          !e.inputFocused &&
          !e.suppressedByFullscreen
      )

    if (!needPoll) {
      if (this.cursorPollTimer) {
        clearInterval(this.cursorPollTimer)
        this.cursorPollTimer = null
      }
      return
    }

    if (this.cursorPollTimer) return
    this.cursorPollTimer = setInterval(() => {
      if (this.disposed || this.isPanicActive() || !this.deps.screen) {
        this.syncCursorPoll()
        return
      }
      const pt = this.deps.screen.getCursorScreenPoint()
      const nowTs = this.now()
      for (const entry of this.entries.values()) {
        if (
          entry.phase !== 'open' ||
          entry.pinned ||
          entry.autoHidePaused ||
          entry.inputFocused ||
          entry.suppressedByFullscreen
        ) {
          entry.outsideSince = null
          continue
        }
        const inside =
          isPointInRect(pt, entry.layout.expandedPanelRectDip, 4) ||
          isPointInRect(pt, entry.layout.peekWindowRectDip, 4)
        if (inside) {
          if (entry.hideTimer) {
            clearTimeout(entry.hideTimer)
            entry.hideTimer = null
          }
          entry.outsideSince = null
          continue
        }
        if (entry.outsideSince === null) {
          entry.outsideSince = nowTs
        }
        if (nowTs - entry.outsideSince >= entry.config.hideDelayMs) {
          this.collapse(entry.pluginId)
        }
      }
    }, CURSOR_POLL_INTERVAL_MS)
  }

  private syncFullscreenPoll(): void {
    const needPoll =
      !this.disposed &&
      !this.isPanicActive() &&
      this.entries.size > 0 &&
      this.canCreateNativeWindow() &&
      Boolean(this.ownerCtx.get('osBridge'))

    if (!needPoll) {
      if (this.fullscreenPollTimer) {
        clearInterval(this.fullscreenPollTimer)
        this.fullscreenPollTimer = null
      }
      return
    }

    if (this.fullscreenPollTimer) return
    this.fullscreenPollTimer = setInterval(() => {
      if (this.disposed || this.isPanicActive()) {
        this.syncFullscreenPoll()
        return
      }
      this.syncFullscreenSuppression()
    }, FULLSCREEN_POLL_INTERVAL_MS)
    this.fullscreenPollTimer.unref?.()
  }

  getWindow(pluginId: string): Electron.BrowserWindow | null {
    const win = this.entries.get(pluginId)?.window ?? null
    return win && !win.isDestroyed() ? win : null
  }

  getWindows(): Electron.BrowserWindow[] {
    const out: Electron.BrowserWindow[] = []
    for (const entry of this.entries.values()) {
      if (entry.window && !entry.window.isDestroyed()) {
        out.push(entry.window)
      }
    }
    return out
  }

  suspendForPanic(): void {
    this.panicSuspended = true
    if (this.cursorPollTimer) {
      clearInterval(this.cursorPollTimer)
      this.cursorPollTimer = null
    }
    if (this.fullscreenPollTimer) {
      clearInterval(this.fullscreenPollTimer)
      this.fullscreenPollTimer = null
    }
    this.clickCatcherArmed = false
    for (const entry of this.entries.values()) {
      this.clearEntryTimers(entry)
      entry.pinned = false
      entry.inputFocused = false
      entry.autoHidePaused = false
      entry.phase = 'peek'
      this.setWindowMousePassthrough(entry, false)
      if (entry.window && !entry.window.isDestroyed()) {
        entry.window.hide?.()
      }
    }
  }

  resumeFromPanic(): void {
    this.panicSuspended = false
    this.reconcile()
    for (const entry of this.entries.values()) {
      if (!entry.suppressedByFullscreen && entry.window && !entry.window.isDestroyed()) {
        this.applyEntryBounds(entry)
        entry.window.showInactive?.()
      }
    }
    this.raiseAboveTopbar()
    this.syncFullscreenPoll()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.cursorPollTimer) {
      clearInterval(this.cursorPollTimer)
      this.cursorPollTimer = null
    }
    if (this.fullscreenPollTimer) {
      clearInterval(this.fullscreenPollTimer)
      this.fullscreenPollTimer = null
    }
    if (this.clickCatcherArmed) {
      this.ownerCtx.get('osBridge')?.setOverlayClickCatcher(null)
      this.clickCatcherArmed = false
    }
    for (const entry of this.entries.values()) {
      this.destroyEntryWindow(entry)
    }
    this.entries.clear()
  }
}
