import { Service, type Context } from '@deepseek-ai/cordis'
import {
  EDGE_DOCK_CLOSE_ANIM_MS,
  EDGE_DOCK_EXPANDED_MARGIN_BOTTOM,
  computeTopEdgeDockLayout,
  isPointInRect,
  normalizeEdgeDockConfig,
  type EdgeDockBadge,
  type EdgeDockIdleVisibility,
  type EdgeDockPluginState,
  type EdgeDockPhase,
  type EdgeDockPresentMode,
  type EdgeDockSlotKind,
  type EdgeDockSlotLayout,
  type HorizontalSpanDip,
  type NormalizedEdgeDockConfig,
  type SimpleRect,
} from '@superagent/shared'
import '../types'

const CURSOR_POLL_INTERVAL_MS = 120
const FULLSCREEN_POLL_INTERVAL_MS = 1000
const DYNAMIC_HEIGHT_MIN_DIP = 72
const DYNAMIC_HEIGHT_MAX_DIP = 440

export interface BuiltinEdgeDockSlotSpec {
  slotId: string
  slotKind: EdgeDockSlotKind
  config: NormalizedEdgeDockConfig
  idleVisibility?: EdgeDockIdleVisibility
  presentMode?: EdgeDockPresentMode
  badge?: EdgeDockBadge
  open?: boolean
  onUserCollapse?: (
    reason: 'escape' | 'outside-click' | 'blur' | 'manual' | 'fullscreen' | 'mutual-exclusion',
    opts?: { immediate?: boolean }
  ) => void
  onUserOpen?: () => void
}

export interface BuiltinEdgeDockSlotPatch {
  idleVisibility?: EdgeDockIdleVisibility
  presentMode?: EdgeDockPresentMode
  badge?: EdgeDockBadge | null
  config?: Partial<NormalizedEdgeDockConfig>
}

export interface EdgeDockPresentOptions {
  presentMode: EdgeDockPresentMode
  idleVisibility: EdgeDockIdleVisibility
  badge?: EdgeDockBadge | null
  open: boolean
  focus?: boolean
  immediate?: boolean
}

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
  slotKind: EdgeDockSlotKind
  idleVisibility: EdgeDockIdleVisibility
  presentMode: EdgeDockPresentMode
  badge?: EdgeDockBadge
  onUserCollapse?: BuiltinEdgeDockSlotSpec['onUserCollapse']
  onUserOpen?: BuiltinEdgeDockSlotSpec['onUserOpen']
  restoreOpenAfterPanic: boolean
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
  windowReady: boolean
  pendingFocusOnReady: boolean
  shownDuringCreate: boolean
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
  private readonly builtinSlots = new Map<string, BuiltinEdgeDockSlotSpec>()
  private readonly externalOccupiedSpansByDisplay = new Map<string, HorizontalSpanDip[]>()
  private cursorPollTimer: NodeJS.Timeout | null = null
  private fullscreenPollTimer: NodeJS.Timeout | null = null
  private clickCatcherArmed = false
  private panicSuspended = false
  private suppressIdlePeek = false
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
    gw.expose('edgeDock.updateDynamicHeight', (slotId: string, heightDip: number) =>
      this.setDynamicHeight(slotId, heightDip)
    )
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

  private getEffectiveIdleVisibility(
    entry: Pick<EdgeDockEntry, 'idleVisibility'>
  ): EdgeDockIdleVisibility {
    return this.suppressIdlePeek ? 'hidden' : entry.idleVisibility
  }

  private snapshot(entry: EdgeDockEntry): EdgeDockPluginState {
    return {
      pluginId: entry.pluginId,
      displayId: entry.displayId,
      slotKind: entry.slotKind,
      idleVisibility: this.getEffectiveIdleVisibility(entry),
      presentMode: entry.presentMode,
      ...(entry.badge ? { badge: { ...entry.badge } } : {}),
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
    if (entry.slotKind === 'plugin') {
      this.ownerCtx.sandboxHost.pushDockStateToTier2(entry.pluginId, snap)
    }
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
    entry.windowReady = false
    entry.pendingFocusOnReady = false
    entry.shownDuringCreate = false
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
    entry.windowReady = false

    win.once?.('ready-to-show', () => {
      if (win.isDestroyed() || this.disposed || this.entries.get(entry.pluginId) !== entry) return
      entry.windowReady = true
      if (this.isPanicActive() || entry.suppressedByFullscreen) return
      if (entry.phase === 'peek' && this.getEffectiveIdleVisibility(entry) === 'hidden') return
      this.applyEntryBounds(entry)
      const wantFocus = entry.pendingFocusOnReady
      entry.pendingFocusOnReady = false
      if (wantFocus) {
        win.show?.()
        win.focus?.()
      } else {
        win.showInactive?.()
      }
      entry.shownDuringCreate = true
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
        if (entry.onUserCollapse) {
          entry.onUserCollapse('escape')
        } else {
          this.collapse(entry.pluginId, { forceUnpin: true })
        }
      }
    })

    win.on?.('blur', () => {
      if (this.disposed || this.entries.get(entry.pluginId) !== entry) return
      entry.inputFocused = false
      if (
        entry.presentMode === 'hover' &&
        entry.phase === 'open' &&
        !entry.pinned &&
        !entry.autoHidePaused
      ) {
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
        entry.windowReady = false
        entry.pendingFocusOnReady = false
        entry.shownDuringCreate = false
      }
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
    })

    if (this.deps.loadWindowUrl) {
      this.deps.loadWindowUrl(win, 'edge-dock', {
        pluginId: entry.pluginId,
        displayId: entry.displayId,
      })
    } else {
      entry.windowReady = true
    }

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

  private isEntryHiddenIdle(entry: Pick<EdgeDockEntry, 'idleVisibility' | 'phase'>): boolean {
    return this.getEffectiveIdleVisibility(entry) === 'hidden' && entry.phase === 'peek'
  }

  setSuppressIdlePeek(suppress: boolean): void {
    const next = Boolean(suppress)
    if (this.suppressIdlePeek === next) return
    this.suppressIdlePeek = next
    if (next) {
      for (const entry of this.entries.values()) {
        if (entry.hoverTimer) {
          clearTimeout(entry.hoverTimer)
          entry.hoverTimer = null
        }
        if (entry.phase === 'peek') {
          entry.window?.hide?.()
        }
      }
    }
    this.reconcile()
  }

  private computeLayoutsForItems(
    primary: { id: string; boundsDip: SimpleRect },
    hasTopbar: boolean,
    items: Array<{
      slotId: string
      config: NormalizedEdgeDockConfig
      hiddenIdle: boolean
    }>
  ): Map<string, EdgeDockSlotLayout> {
    const externalOccupiedSpans = this.externalOccupiedSpansByDisplay.get(primary.id) ?? []
    const visibleItems = items
      .filter((it) => !it.hiddenIdle)
      .map((it) => ({ pluginId: it.slotId, displayId: primary.id, config: it.config }))
    const hiddenItems = items.filter((it) => it.hiddenIdle)
    const map = new Map<string, EdgeDockSlotLayout>()
    for (const l of computeTopEdgeDockLayout(primary.boundsDip, visibleItems, {
      hasTopbar,
      externalOccupiedSpans,
    })) {
      map.set(l.pluginId, l)
    }
    for (const it of hiddenItems) {
      const [single] = computeTopEdgeDockLayout(
        primary.boundsDip,
        [{ pluginId: it.slotId, displayId: primary.id, config: it.config }],
        { hasTopbar, externalOccupiedSpans }
      )
      if (single) map.set(it.slotId, single)
    }
    return map
  }

  setExternalOccupiedSpans(displayId: string, spans: ReadonlyArray<HorizontalSpanDip>): void {
    const normalized = spans
      .filter((s) => Number.isFinite(s.x) && Number.isFinite(s.w) && s.w > 0)
      .map((s) => ({ x: Math.round(s.x), w: Math.round(s.w) }))
      .filter((s) => s.w > 0)
      .sort((a, b) => (a.x !== b.x ? a.x - b.x : a.w - b.w))

    const prev = this.externalOccupiedSpansByDisplay.get(displayId) ?? []
    if (JSON.stringify(prev) === JSON.stringify(normalized)) return

    if (normalized.length === 0) {
      this.externalOccupiedSpansByDisplay.delete(displayId)
    } else {
      this.externalOccupiedSpansByDisplay.set(displayId, normalized)
    }

    if (!this.disposed && this.entries.size > 0 && this.resolvePrimaryDisplay().id === displayId) {
      this.recomputeLayouts()
    }
  }

  private recomputeLayouts(): void {
    if (this.disposed || this.entries.size === 0) return
    const primary = this.resolvePrimaryDisplay()
    const hasTopbar = this.ownerCtx.hostDeps.isTopbarVisibleOnDisplay?.(primary.id) ?? true
    const items = Array.from(this.entries.values()).map((e) => ({
      slotId: e.pluginId,
      config: e.config,
      hiddenIdle: this.isEntryHiddenIdle(e),
    }))
    const layoutMap = this.computeLayoutsForItems(primary, hasTopbar, items)
    for (const entry of this.entries.values()) {
      const next = layoutMap.get(entry.pluginId)
      if (!next) continue
      entry.layout = next
      if (entry.window && !entry.window.isDestroyed() && !this.isEntryHiddenIdle(entry)) {
        this.applyEntryBounds(entry)
      }
      this.broadcastState(entry)
    }
  }

  registerBuiltinSlot(spec: BuiltinEdgeDockSlotSpec): void {
    if (this.disposed) return
    this.builtinSlots.set(spec.slotId, {
      ...spec,
      config: { ...spec.config },
      ...(spec.badge ? { badge: { ...spec.badge } } : {}),
    })
    this.reconcile()
  }

  unregisterBuiltinSlot(slotId: string): void {
    if (!this.builtinSlots.delete(slotId)) return
    const entry = this.entries.get(slotId)
    if (entry) {
      this.destroyEntryWindow(entry)
      this.entries.delete(slotId)
    }
    if (this.entries.size > 0) {
      this.recomputeLayouts()
    }
    this.syncClickCatcher()
    this.syncCursorPoll()
    this.syncFullscreenPoll()
  }

  updateBuiltinSlot(slotId: string, patch: BuiltinEdgeDockSlotPatch): boolean {
    const spec = this.builtinSlots.get(slotId)
    if (!spec) return false
    if (patch.idleVisibility !== undefined) spec.idleVisibility = patch.idleVisibility
    if (patch.presentMode !== undefined) spec.presentMode = patch.presentMode
    if (patch.badge !== undefined) spec.badge = patch.badge === null ? undefined : { ...patch.badge }
    if (patch.config) spec.config = { ...spec.config, ...patch.config }

    const entry = this.entries.get(slotId)
    if (!entry) return false
    const prevHiddenIdle = this.isEntryHiddenIdle(entry)
    if (patch.idleVisibility !== undefined) entry.idleVisibility = patch.idleVisibility
    if (patch.presentMode !== undefined) entry.presentMode = patch.presentMode
    if (patch.badge !== undefined) entry.badge = patch.badge === null ? undefined : { ...patch.badge }
    if (patch.config) entry.config = { ...entry.config, ...patch.config }
    if (prevHiddenIdle !== this.isEntryHiddenIdle(entry) && this.entries.size > 1) {
      this.recomputeLayouts()
    } else {
      this.broadcastState(entry)
    }
    return true
  }

  setDynamicHeight(slotId: string, heightDip: number): boolean {
    if (!Number.isFinite(heightDip)) return false
    const entry = this.entries.get(slotId)
    if (!entry) return false
    const primary = this.resolvePrimaryDisplay()
    const clamped = Math.max(
      DYNAMIC_HEIGHT_MIN_DIP,
      Math.min(DYNAMIC_HEIGHT_MAX_DIP, Math.round(heightDip))
    )
    const panelH = Math.min(clamped, Math.max(DYNAMIC_HEIGHT_MIN_DIP, primary.boundsDip.h - 24))
    const winBottom = Math.min(
      primary.boundsDip.y + primary.boundsDip.h,
      primary.boundsDip.y + panelH + EDGE_DOCK_EXPANDED_MARGIN_BOTTOM
    )
    const nextWinH = winBottom - primary.boundsDip.y
    const changed =
      entry.layout.panelHeight !== panelH ||
      entry.layout.expandedPanelRectDip.h !== panelH ||
      entry.layout.expandedWindowRectDip.h !== nextWinH
    entry.config.height = clamped
    const spec = this.builtinSlots.get(slotId)
    if (spec) spec.config.height = clamped
    if (!changed) return true
    entry.layout = {
      ...entry.layout,
      panelHeight: panelH,
      expandedPanelRectDip: {
        ...entry.layout.expandedPanelRectDip,
        y: primary.boundsDip.y,
        h: panelH,
      },
      expandedWindowRectDip: {
        ...entry.layout.expandedWindowRectDip,
        y: primary.boundsDip.y,
        h: nextWinH,
      },
    }
    if ((entry.phase === 'open' || entry.phase === 'pinned') && entry.window && !entry.window.isDestroyed()) {
      this.applyEntryBounds(entry)
    }
    this.broadcastState(entry)
    return true
  }

  prewarmSlot(slotId: string): boolean {
    if (this.disposed || this.isPanicActive() || !this.canCreateNativeWindow()) return false
    const entry = this.entries.get(slotId)
    if (!entry) return false
    if (entry.window && !entry.window.isDestroyed()) return true
    const win = this.ensureEntryWindow(entry)
    return Boolean(win && !win.isDestroyed())
  }

  presentSlot(slotId: string, opts: EdgeDockPresentOptions): boolean {
    const spec = this.builtinSlots.get(slotId)
    if (spec) {
      spec.presentMode = opts.presentMode
      spec.idleVisibility = opts.idleVisibility
      spec.badge = opts.badge === null ? undefined : opts.badge ? { ...opts.badge } : undefined
      spec.open = opts.open
    }
    if (!this.entries.has(slotId) && this.builtinSlots.has(slotId)) {
      this.reconcile()
    }
    const entry = this.entries.get(slotId)
    if (!entry) return false

    const prevHiddenIdle = this.isEntryHiddenIdle(entry)
    entry.presentMode = opts.presentMode
    entry.idleVisibility = opts.idleVisibility
    entry.badge = opts.badge === null ? undefined : opts.badge ? { ...opts.badge } : undefined

    if (opts.open) {
      this.clearEntryTimers(entry)
      for (const [otherId, other] of this.entries) {
        if (otherId === slotId || other.pinned || other.presentMode === 'persistent') continue
        if (other.phase === 'open' || other.phase === 'closing') {
          this.collapseEntryViaOwnerOrDirect(other, 'mutual-exclusion', { immediate: true })
        }
      }
      entry.phase = 'open'
      if (prevHiddenIdle !== this.isEntryHiddenIdle(entry) && this.entries.size > 1) {
        this.recomputeLayouts()
      }
      if (!entry.suppressedByFullscreen && !this.isPanicActive()) {
        entry.pendingFocusOnReady = Boolean(opts.focus)
        entry.shownDuringCreate = false
        const win = this.ensureEntryWindow(entry)
        this.setWindowMousePassthrough(entry, false)
        if (win && !win.isDestroyed()) {
          if (entry.shownDuringCreate) {
            entry.shownDuringCreate = false
            this.raiseAboveTopbar(entry.displayId, { skipSlotId: entry.pluginId })
          } else if (entry.windowReady) {
            entry.pendingFocusOnReady = false
            this.applyEntryBounds(entry)
            if (opts.focus) {
              win.show?.()
              win.focus?.()
            } else {
              win.showInactive?.()
            }
            this.raiseAboveTopbar(entry.displayId, { skipSlotId: entry.pluginId })
          }
        }
      }
      this.broadcastState(entry)
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
      return true
    }

    if (entry.phase !== 'peek') {
      this.collapse(slotId, { immediate: opts.immediate, forceUnpin: true })
      if (this.entries.size > 1 && prevHiddenIdle !== this.isEntryHiddenIdle(entry)) {
        this.recomputeLayouts()
      }
      return true
    }

    if (this.entries.size > 1 && prevHiddenIdle !== this.isEntryHiddenIdle(entry)) {
      this.recomputeLayouts()
    }
    if (this.getEffectiveIdleVisibility(entry) === 'hidden') {
      entry.window?.hide?.()
    } else if (!entry.suppressedByFullscreen && !this.isPanicActive()) {
      const win = this.ensureEntryWindow(entry)
      if (win && !win.isDestroyed()) {
        this.applyEntryBounds(entry)
        win.showInactive?.()
        this.raiseAboveTopbar(entry.displayId)
      }
    }
    this.broadcastState(entry)
    this.syncClickCatcher()
    this.syncCursorPoll()
    this.syncFullscreenPoll()
    return true
  }

  reconcile(): void {
    if (this.disposed) return
    if (this.ownerCtx.hostDeps.isDisplayShellReady && !this.ownerCtx.hostDeps.isDisplayShellReady()) {
      return
    }
    const primary = this.resolvePrimaryDisplay()
    const hasTopbar = this.ownerCtx.hostDeps.isTopbarVisibleOnDisplay?.(primary.id) ?? true
    const plugins = this.ownerCtx.sandboxHost.listPlugins()
    const desiredPlugins = plugins.filter(
      (p) => p.manifest.mountMode === 'edge-dock' && p.enabled && p.status !== 'disabled'
    )
    const desiredIds = new Set<string>([
      ...desiredPlugins.map((p) => p.manifest.id),
      ...this.builtinSlots.keys(),
    ])

    for (const [id, entry] of this.entries) {
      if (!desiredIds.has(id)) {
        this.destroyEntryWindow(entry)
        this.entries.delete(id)
      }
    }

    if (desiredIds.size === 0) {
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
      return
    }

    interface ReconcileItem {
      slotId: string
      slotKind: EdgeDockSlotKind
      config: NormalizedEdgeDockConfig
      idleVisibility: EdgeDockIdleVisibility
      presentMode: EdgeDockPresentMode
      badge?: EdgeDockBadge
      open?: boolean
      onUserCollapse?: BuiltinEdgeDockSlotSpec['onUserCollapse']
      onUserOpen?: BuiltinEdgeDockSlotSpec['onUserOpen']
      hiddenIdle: boolean
    }

    const itemById = new Map<string, ReconcileItem>()
    for (const p of desiredPlugins) {
      const cfg = normalizeEdgeDockConfig(p.manifest)
      const existing = this.entries.get(p.manifest.id)
      const open = existing ? existing.phase !== 'peek' : false
      itemById.set(p.manifest.id, {
        slotId: p.manifest.id,
        slotKind: 'plugin',
        config: cfg,
        idleVisibility: 'peek',
        presentMode: 'hover',
        hiddenIdle: this.suppressIdlePeek && !open,
        open,
      })
    }
    for (const spec of this.builtinSlots.values()) {
      const existing = this.entries.get(spec.slotId)
      const idleVisibility = spec.idleVisibility ?? existing?.idleVisibility ?? 'hidden'
      const presentMode = spec.presentMode ?? existing?.presentMode ?? 'hover'
      const open = existing ? existing.phase !== 'peek' : Boolean(spec.open)
      itemById.set(spec.slotId, {
        slotId: spec.slotId,
        slotKind: spec.slotKind,
        config: { ...spec.config },
        idleVisibility,
        presentMode,
        badge: spec.badge ? { ...spec.badge } : undefined,
        open,
        onUserCollapse: spec.onUserCollapse,
        onUserOpen: spec.onUserOpen,
        hiddenIdle: (this.suppressIdlePeek || idleVisibility === 'hidden') && !open,
      })
    }

    const layoutMap = this.computeLayoutsForItems(
      primary,
      hasTopbar,
      Array.from(itemById.values()).map((it) => ({
        slotId: it.slotId,
        config: it.config,
        hiddenIdle: it.hiddenIdle,
      }))
    )
    const osb = this.ownerCtx.get('osBridge')
    const suppressed = osb?.isDisplayCoveredByFullscreenWindow(primary.boundsPx) ?? false

    for (const [slotId, item] of itemById) {
      const layout = layoutMap.get(slotId)
      if (!layout) continue
      const existing = this.entries.get(slotId)
      if (existing) {
        const wasSuppressed = existing.suppressedByFullscreen
        const wasHiddenIdle = this.isEntryHiddenIdle(existing)
        existing.displayId = primary.id
        existing.slotKind = item.slotKind
        existing.idleVisibility = item.idleVisibility
        existing.presentMode = item.presentMode
        existing.badge = item.badge
        existing.onUserCollapse = item.onUserCollapse
        existing.onUserOpen = item.onUserOpen
        existing.scaleFactor = primary.scaleFactor
        existing.displayOriginDip = { x: primary.boundsDip.x, y: primary.boundsDip.y }
        existing.displayOriginPx = { x: primary.boundsPx.x, y: primary.boundsPx.y }
        existing.config = item.config
        existing.layout = layout
        existing.suppressedByFullscreen = suppressed
        if (this.isEntryHiddenIdle(existing)) {
          existing.window?.hide?.()
        } else if (suppressed || this.isPanicActive()) {
          if (
            !existing.pinned &&
            existing.presentMode !== 'persistent' &&
            (existing.phase === 'open' || existing.phase === 'closing')
          ) {
            this.collapseEntryViaOwnerOrDirect(existing, 'fullscreen', {
              immediate: true,
              forceUnpin: false,
            })
          }
          existing.window?.hide?.()
        } else if (!existing.window || existing.window.isDestroyed()) {
          this.ensureEntryWindow(existing)
        } else {
          this.applyEntryBounds(existing)
          if (wasHiddenIdle || wasSuppressed || !existing.window.isVisible?.()) {
            existing.window.showInactive?.()
          }
        }
        this.broadcastState(existing)
      } else {
        const entry: EdgeDockEntry = {
          pluginId: slotId,
          displayId: primary.id,
          slotKind: item.slotKind,
          idleVisibility: item.idleVisibility,
          presentMode: item.presentMode,
          badge: item.badge,
          onUserCollapse: item.onUserCollapse,
          onUserOpen: item.onUserOpen,
          restoreOpenAfterPanic: false,
          scaleFactor: primary.scaleFactor,
          displayOriginDip: { x: primary.boundsDip.x, y: primary.boundsDip.y },
          displayOriginPx: { x: primary.boundsPx.x, y: primary.boundsPx.y },
          inEnforceBounds: false,
          config: item.config,
          layout,
          phase: item.open ? 'open' : 'peek',
          pinned: false,
          autoHidePaused: false,
          inputFocused: false,
          suppressedByFullscreen: suppressed,
          mousePassthrough: false,
          windowReady: false,
          pendingFocusOnReady: false,
          shownDuringCreate: false,
          window: null,
          hoverTimer: null,
          hideTimer: null,
          closeAnimTimer: null,
          enforceBoundsTimer: null,
          outsideSince: null,
        }
        this.entries.set(slotId, entry)
        if (!this.isEntryHiddenIdle(entry)) {
          this.ensureEntryWindow(entry)
        }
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
    if (this.isEntryHiddenIdle(entry)) return false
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
        const opened = this.open(pluginId, { focus: false })
        if (opened) entry.onUserOpen?.()
        return opened
      }
      entry.hoverTimer = setTimeout(() => {
        entry.hoverTimer = null
        const opened = this.open(pluginId, { focus: false })
        if (opened) entry.onUserOpen?.()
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
    if (
      entry.presentMode === 'hover' &&
      entry.phase === 'open' &&
      !entry.pinned &&
      !entry.autoHidePaused &&
      !entry.inputFocused
    ) {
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
          cur.presentMode === 'hover' &&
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
    if (!this.entries.has(pluginId)) {
      this.reconcile()
    }
    const entry = this.entries.get(pluginId)
    if (!entry || entry.suppressedByFullscreen || this.isPanicActive()) return false

    this.clearEntryTimers(entry)

    // 收起其他未钉住且非持久常驻的已展开 edge-dock 抽屉，避免多个抽屉叠加遮挡
    for (const [otherId, other] of this.entries) {
      if (otherId === pluginId || other.pinned || other.presentMode === 'persistent') continue
      if (other.phase === 'open' || other.phase === 'closing') {
        this.collapseEntryViaOwnerOrDirect(other, 'mutual-exclusion', { immediate: true })
      }
    }

    const prevHiddenIdle = this.isEntryHiddenIdle(entry)
    entry.phase = entry.pinned ? 'pinned' : 'open'
    if (this.entries.size > 1 && prevHiddenIdle !== this.isEntryHiddenIdle(entry)) {
      this.recomputeLayouts()
    }
    entry.pendingFocusOnReady = Boolean(opts?.focus)
    entry.shownDuringCreate = false
    const win = this.ensureEntryWindow(entry)
    this.setWindowMousePassthrough(entry, false)
    if (win && !win.isDestroyed()) {
      if (entry.shownDuringCreate) {
        entry.shownDuringCreate = false
        this.raiseAboveTopbar(entry.displayId, { skipSlotId: entry.pluginId })
      } else if (entry.windowReady) {
        entry.pendingFocusOnReady = false
        this.applyEntryBounds(entry)
        if (opts?.focus) {
          win.show?.()
          win.focus?.()
        } else {
          win.showInactive?.()
        }
        this.raiseAboveTopbar(entry.displayId, { skipSlotId: entry.pluginId })
      }
    }

    this.broadcastState(entry)
    this.syncClickCatcher()
    this.syncCursorPoll()
    this.syncFullscreenPoll()
    return true
  }

  private collapseEntryViaOwnerOrDirect(
    entry: EdgeDockEntry,
    reason: 'escape' | 'outside-click' | 'blur' | 'manual' | 'fullscreen' | 'mutual-exclusion',
    opts?: { immediate?: boolean; forceUnpin?: boolean }
  ): void {
    if (entry.onUserCollapse) {
      entry.onUserCollapse(reason, { immediate: opts?.immediate })
      if (opts?.immediate && entry.phase !== 'peek') {
        this.collapse(entry.pluginId, opts)
      }
      return
    }
    this.collapse(entry.pluginId, opts)
  }

  collapse(pluginId: string, opts?: { immediate?: boolean; forceUnpin?: boolean }): boolean {
    const entry = this.entries.get(pluginId)
    if (!entry) return false
    if (entry.pinned && !opts?.forceUnpin) return false

    const prevHiddenIdle = this.isEntryHiddenIdle(entry)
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
      if (this.getEffectiveIdleVisibility(entry) === 'hidden') {
        win?.hide?.()
      } else {
        this.applyEntryBounds(entry)
        if (win && !win.isDestroyed() && !entry.suppressedByFullscreen && !this.isPanicActive()) {
          this.raiseAboveTopbar(entry.displayId)
        }
      }
      if (this.entries.size > 1 && prevHiddenIdle !== this.isEntryHiddenIdle(entry)) {
        this.recomputeLayouts()
      } else {
        this.broadcastState(entry)
      }
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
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
      if (this.getEffectiveIdleVisibility(cur) === 'hidden') {
        cur.window?.hide?.()
      } else {
        this.applyEntryBounds(cur)
        if (
          cur.window &&
          !cur.window.isDestroyed() &&
          !cur.suppressedByFullscreen &&
          !this.isPanicActive()
        ) {
          this.raiseAboveTopbar(cur.displayId)
        }
      }
      if (this.entries.size > 1 && this.isEntryHiddenIdle(cur)) {
        this.recomputeLayouts()
      } else {
        this.broadcastState(cur)
      }
      this.syncClickCatcher()
      this.syncCursorPoll()
      this.syncFullscreenPoll()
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
    this.syncFullscreenPoll()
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
      if (entry.pinned || entry.presentMode === 'persistent') continue
      if (entry.phase === 'open') {
        if (entry.onUserCollapse) {
          entry.onUserCollapse('outside-click')
        } else {
          this.collapse(id)
        }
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
      if (entry.pinned || entry.presentMode === 'persistent') continue
      if (entry.phase === 'open' || entry.phase === 'closing') {
        if (entry.onUserCollapse) {
          entry.onUserCollapse('manual', opts)
        } else {
          this.collapse(id, opts)
        }
      }
    }
  }

  syncFullscreenSuppression(): void {
    if (this.disposed || this.entries.size === 0) return
    const primary = this.resolvePrimaryDisplay()
    const displays = this.ownerCtx.hostDeps.listDisplays?.() ?? []
    const osb = this.ownerCtx.get('osBridge')
    const suppressedByDisplay = new Map<string, boolean>()
    const isDisplaySuppressed = (displayId: string): boolean => {
      const cached = suppressedByDisplay.get(displayId)
      if (cached !== undefined) return cached
      const display = displays.find((d) => d.id === displayId) ?? primary
      const value = osb?.isDisplayCoveredByFullscreenWindow(display.boundsPx) ?? false
      suppressedByDisplay.set(displayId, value)
      return value
    }
    let changed = false
    for (const entry of this.entries.values()) {
      const suppressed = isDisplaySuppressed(entry.displayId)
      if (entry.suppressedByFullscreen === suppressed) continue
      entry.suppressedByFullscreen = suppressed
      changed = true
      if (suppressed) {
        if (
          !entry.pinned &&
          entry.presentMode !== 'persistent' &&
          (entry.phase === 'open' || entry.phase === 'closing')
        ) {
          this.collapseEntryViaOwnerOrDirect(entry, 'fullscreen', {
            immediate: true,
            forceUnpin: false,
          })
        }
        entry.window?.hide?.()
      } else if (!this.isPanicActive() && !this.isEntryHiddenIdle(entry)) {
        const win = this.ensureEntryWindow(entry)
        if (win && !win.isDestroyed()) {
          this.applyEntryBounds(entry)
          win.showInactive?.()
          this.raiseAboveTopbar(entry.displayId)
        }
      }
      this.broadcastState(entry)
    }
    if (changed) {
      this.syncClickCatcher()
      this.syncCursorPoll()
    }
  }

  raiseAboveTopbar(displayId?: string, opts?: { skipSlotId?: string }): void {
    const osb = this.ownerCtx.get('osBridge')
    if (!osb || this.isPanicActive()) return
    for (const entry of this.entries.values()) {
      if (displayId && entry.displayId !== displayId) continue
      if (opts?.skipSlotId && entry.pluginId === opts.skipSlotId) continue
      if (entry.suppressedByFullscreen || this.isEntryHiddenIdle(entry)) continue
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
        e.presentMode !== 'persistent' &&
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
          e.presentMode === 'hover' &&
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
          entry.presentMode !== 'hover' ||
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
    let hasVisibleOrSuppressed = false
    for (const entry of this.entries.values()) {
      if (!this.isEntryHiddenIdle(entry) || entry.suppressedByFullscreen) {
        hasVisibleOrSuppressed = true
        break
      }
    }
    const needPoll =
      !this.disposed &&
      !this.isPanicActive() &&
      hasVisibleOrSuppressed &&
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

  findRetainedPluginIdByWindow(win: Electron.BrowserWindow | null | undefined): string | null {
    if (!win || win.isDestroyed()) return null
    for (const entry of this.entries.values()) {
      if (entry.window !== win || entry.suppressedByFullscreen) continue
      const retained = entry.pinned || entry.presentMode === 'persistent'
      if (retained && (entry.phase === 'pinned' || entry.phase === 'open')) {
        return entry.pluginId
      }
    }
    return null
  }

  focusRetainedEntry(pluginId: string, opts?: { skipWebContentsFocus?: boolean }): boolean {
    const entry = this.entries.get(pluginId)
    if (
      !entry ||
      entry.suppressedByFullscreen ||
      this.isPanicActive() ||
      !(entry.phase === 'pinned' || entry.phase === 'open') ||
      !entry.window ||
      entry.window.isDestroyed()
    ) {
      return false
    }
    entry.window.show?.()
    entry.window.focus?.()
    if (process.platform === 'win32') {
      const osb = this.ownerCtx.get('osBridge')
      const hwnd = osb?.getWindowHandleString(entry.window)
      if (hwnd) osb?.focusWindow(hwnd)
    }
    if (!opts?.skipWebContentsFocus && !entry.window.webContents?.isDestroyed?.()) {
      entry.window.webContents?.focus?.()
    }
    return true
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
      entry.restoreOpenAfterPanic =
        entry.slotKind !== 'plugin' && entry.presentMode === 'persistent' && entry.phase === 'open'
      if (
        !entry.pinned &&
        entry.presentMode !== 'persistent' &&
        (entry.phase === 'open' || entry.phase === 'closing') &&
        entry.onUserCollapse
      ) {
        entry.onUserCollapse('fullscreen', { immediate: true })
      }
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
    for (const entry of this.entries.values()) {
      if (entry.restoreOpenAfterPanic) {
        entry.restoreOpenAfterPanic = false
        entry.phase = 'open'
      }
    }
    this.reconcile()
    for (const entry of this.entries.values()) {
      if (entry.suppressedByFullscreen || this.isEntryHiddenIdle(entry)) continue
      if (entry.window && !entry.window.isDestroyed()) {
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
