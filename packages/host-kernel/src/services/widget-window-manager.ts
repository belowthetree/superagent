import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_SMART_OVERLAY_CONFIG,
  OVERLAY_WIDGET_MAX_OPEN_DEFAULT,
  OVERLAY_WIDGET_MAX_OPEN_MAX,
  OVERLAY_WIDGET_MAX_OPEN_MIN,
  clampWidgetWindowRectDip,
  type DisplayMetrics,
  type SceneGraph,
  type SceneNode,
  type SimpleRect,
  type SmartOverlayConfig,
  type WidgetWindowRuntimeInfo,
} from '@superagent/shared'
import { WM_WINDOWPOSCHANGING } from './win32-constants'
import '../types'

export interface WidgetWindowMutationResult {
  ok: boolean
  error?: string
  maxOpenWindows?: number
  nodeId?: string
  items: WidgetWindowRuntimeInfo[]
}

export interface WidgetWindowManagerDeps {
  BrowserWindow?: new (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow
  loadWindowUrl?: (
    win: Electron.BrowserWindow,
    role: 'widget-window',
    params?: Record<string, string>
  ) => void
  shellPreloadPath?: string
  getWindowBackgroundColor?: () => string
  attachWindowHandlers?: (win: Electron.BrowserWindow) => void
  onWidgetWindowsChanged?: () => void
}

interface LiveWidgetWindowEntry {
  win: Electron.BrowserWindow
  hwnd: bigint
  nodeId: string
  pluginId: string
  displayId: string
  pinned: boolean
  rectDip: SimpleRect
}

const FALLBACK_DISPLAY: DisplayMetrics = {
  id: 'primary',
  displayKey: 'primary',
  isPrimary: true,
  boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
  workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
  boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
  workAreaPx: { x: 0, y: 0, w: 1920, h: 1032 },
  scaleFactor: 1,
}

function toPhysicalRect(rectDip: SimpleRect, display: DisplayMetrics): SimpleRect {
  const sf = display.scaleFactor > 0 ? display.scaleFactor : 1
  return {
    x: Math.round(display.boundsPx.x + (rectDip.x - display.boundsDip.x) * sf),
    y: Math.round(display.boundsPx.y + (rectDip.y - display.boundsDip.y) * sf),
    w: Math.max(1, Math.round(rectDip.w * sf)),
    h: Math.max(1, Math.round(rectDip.h * sf)),
  }
}

function sameRect(a: SimpleRect, b: SimpleRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
}

function clampMaxOpen(raw: number | undefined): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.round(raw) : OVERLAY_WIDGET_MAX_OPEN_DEFAULT
  return Math.max(OVERLAY_WIDGET_MAX_OPEN_MIN, Math.min(OVERLAY_WIDGET_MAX_OPEN_MAX, n))
}

export class WidgetWindowManagerService extends Service {
  static readonly provide = 'widgetWindows'
  static readonly inject = ['gateway', 'configPatch', 'sandboxHost', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly deps: WidgetWindowManagerDeps
  private config: SmartOverlayConfig = structuredClone(DEFAULT_SMART_OVERLAY_CONFIG)
  private active = false
  private disposed = false
  private savingSceneDepth = 0
  private reconcileSeq = 0
  private readonly nodeRecords = new Map<string, WidgetWindowRuntimeInfo>()
  private readonly liveWindows = new Map<string, LiveWidgetWindowEntry>()

  constructor(ctx: Context, deps: WidgetWindowManagerDeps = {}) {
    super(ctx, 'widgetWindows')
    this.ownerCtx = ctx
    this.deps = deps

    this.registerRpcs()
    ctx.on('sandbox:status-changed', () => {
      if (this.active && !this.disposed) {
        void this.reconcile()
      }
    })
    ctx.on('scene:saved', () => {
      if (this.active && !this.disposed && this.savingSceneDepth === 0) {
        void this.reconcile()
      }
    })
    ctx.effect(() => () => {
      this.dispose()
    }, 'widget-windows:cleanup')
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('widgetWindow.list', () => this.list())
    gw.expose('widgetWindow.setPinned', (nodeId: string, pinned: boolean) =>
      this.setPinned(String(nodeId ?? ''), Boolean(pinned))
    )
    gw.expose('widgetWindow.setVisible', (nodeId: string, visible: boolean) =>
      this.setVisible(String(nodeId ?? ''), Boolean(visible))
    )
    gw.expose('widgetWindow.setAllVisible', (visible: boolean) =>
      this.setAllVisible(Boolean(visible))
    )
    gw.expose('widgetWindow.previewBounds', (nodeId: string, rect: SimpleRect) =>
      this.previewBounds(String(nodeId ?? ''), rect)
    )
    gw.expose(
      'widgetWindow.updateBounds',
      (nodeId: string, rect: SimpleRect, opts?: { persist?: boolean }) =>
        this.updateBounds(String(nodeId ?? ''), rect, opts)
    )
    gw.expose('widgetWindow.resetPosition', (nodeId: string) =>
      this.resetPosition(String(nodeId ?? ''))
    )
    gw.expose('widgetWindow.createForPlugin', (pluginId: string) =>
      this.createForPlugin(String(pluginId ?? ''))
    )
  }

  private isPanicActive(): boolean {
    return Boolean(this.ownerCtx.hostDeps.isPanicActive?.())
  }

  private canCreateNativeWindow(): boolean {
    return (
      !this.ownerCtx.hostDeps.isSmokeTest &&
      !this.ownerCtx.hostDeps.isLivenessTest &&
      Boolean(this.deps.BrowserWindow)
    )
  }

  private getDisplays(): DisplayMetrics[] {
    const list = this.ownerCtx.hostDeps.listDisplays?.() ?? []
    return list.length > 0 ? list : [FALLBACK_DISPLAY]
  }

  private getPrimaryDisplay(): DisplayMetrics {
    const list = this.getDisplays()
    return list.find((d) => d.isPrimary) ?? list[0]
  }

  private resolveDisplayForKey(displayKey?: string): DisplayMetrics {
    const list = this.getDisplays()
    if (displayKey) {
      const hit = list.find((d) => d.displayKey === displayKey || d.id === displayKey)
      if (hit) return hit
    }
    return this.getPrimaryDisplay()
  }

  private resolveDisplayForPoint(cx: number, cy: number, fallback: DisplayMetrics): DisplayMetrics {
    const list = this.getDisplays()
    const hit = list.find(
      (d) =>
        cx >= d.boundsDip.x &&
        cx <= d.boundsDip.x + d.boundsDip.w &&
        cy >= d.boundsDip.y &&
        cy <= d.boundsDip.y + d.boundsDip.h
    )
    return hit ?? fallback
  }

  private async saveSceneInternal(scene: SceneGraph): Promise<SceneGraph> {
    this.savingSceneDepth += 1
    try {
      return await this.ownerCtx.configPatch.saveScene(scene)
    } finally {
      this.savingSceneDepth = Math.max(0, this.savingSceneDepth - 1)
    }
  }

  private emitUpdated(): void {
    const items = this.list()
    this.ownerCtx.gateway.broadcast('widgetWindow:updated', items)
    this.deps.onWidgetWindowsChanged?.()
  }

  private applyLayer(entry: LiveWidgetWindowEntry, display: DisplayMetrics): void {
    const win = entry.win
    if (win.isDestroyed()) return
    const osb = this.ownerCtx.get('osBridge')
    if (entry.pinned) {
      osb?.unpinWidgetWindowFromBottom(win, entry.hwnd)
      win.setAlwaysOnTop?.(true, 'floating')
      win.showInactive?.()
      osb?.raiseWindowTopmost(win)
    } else {
      win.setAlwaysOnTop?.(false)
      win.showInactive?.()
      osb?.pinWidgetWindowToBottom(win, toPhysicalRect(entry.rectDip, display))
    }
  }

  private destroyLiveWindow(nodeId: string, opts?: { detachTier2?: boolean }): void {
    const live = this.liveWindows.get(nodeId)
    if (!live) return
    this.liveWindows.delete(nodeId)
    if (opts?.detachTier2 !== false) {
      this.ownerCtx.sandboxHost.detachTier2View(live.pluginId, live.win)
    }
    this.ownerCtx.get('osBridge')?.unpinWidgetWindowFromBottom(live.win, live.hwnd)
    if (!live.win.isDestroyed()) {
      try {
        live.win.destroy()
      } catch {
        // 忽略窗口销毁竞态
      }
    }
  }

  private ensureLiveWindow(
    info: WidgetWindowRuntimeInfo,
    display: DisplayMetrics
  ): LiveWidgetWindowEntry | null {
    const existing = this.liveWindows.get(info.nodeId)
    if (existing && !existing.win.isDestroyed()) {
      const boundsChanged = !sameRect(existing.rectDip, info.rectDip)
      const pinChanged = existing.pinned !== info.pinned
      const displayChanged = existing.displayId !== info.displayId
      existing.rectDip = { ...info.rectDip }
      existing.pinned = info.pinned
      existing.displayId = info.displayId
      if (boundsChanged) {
        try {
          existing.win.setBounds?.({
            x: info.rectDip.x,
            y: info.rectDip.y,
            width: info.rectDip.w,
            height: info.rectDip.h,
          })
        } catch {
          // 忽略瞬时窗口销毁
        }
      }
      if (pinChanged || boundsChanged || displayChanged) {
        this.applyLayer(existing, display)
      }
      return existing
    }

    if (!this.canCreateNativeWindow() || this.isPanicActive() || this.disposed) {
      return null
    }

    const BrowserWindowCtor = this.deps.BrowserWindow!
    const bgColor = this.deps.getWindowBackgroundColor?.()
    const win = new BrowserWindowCtor({
      x: info.rectDip.x,
      y: info.rectDip.y,
      width: info.rectDip.w,
      height: info.rectDip.h,
      frame: false,
      thickFrame: false,
      roundedCorners: false,
      transparent: false,
      ...(bgColor ? { backgroundColor: bgColor } : {}),
      alwaysOnTop: info.pinned,
      autoHideMenuBar: true,
      skipTaskbar: true,
      resizable: false,
      movable: false,
      focusable: true,
      show: false,
      hasShadow: false,
      title: 'superagent Widget',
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
    this.deps.attachWindowHandlers?.(win)

    const rawHwnd = this.ownerCtx.get('osBridge')?.getWindowHandleString(win)
    let cachedHwnd = 0n
    if (rawHwnd) {
      try {
        cachedHwnd = BigInt(rawHwnd)
      } catch {
        cachedHwnd = 0n
      }
    }
    const live: LiveWidgetWindowEntry = {
      win,
      hwnd: cachedHwnd,
      nodeId: info.nodeId,
      pluginId: info.pluginId,
      displayId: info.displayId,
      pinned: info.pinned,
      rectDip: { ...info.rectDip },
    }
    this.liveWindows.set(info.nodeId, live)

    if (process.platform === 'win32') {
      try {
        win.hookWindowMessage?.(WM_WINDOWPOSCHANGING, (_wParam, lParam) => {
          const cur = this.liveWindows.get(info.nodeId)
          if (!cur || cur.pinned || cur.win.isDestroyed()) return
          this.ownerCtx.get('osBridge')?.clampWindowPosToBottom(lParam, {
            preventActivate: false,
            hwnd: cur.hwnd,
          })
        })
      } catch {
        // 忽略 hookWindowMessage 不可用场景
      }
    }

    win.on?.('closed', () => {
      const cur = this.liveWindows.get(info.nodeId)
      if (cur && cur.win === win) {
        this.liveWindows.delete(info.nodeId)
        this.ownerCtx.get('osBridge')?.unpinWidgetWindowFromBottom(win, cur.hwnd)
      }
    })

    this.deps.loadWindowUrl?.(win, 'widget-window', {
      nodeId: info.nodeId,
      pluginId: info.pluginId,
      displayId: info.displayId,
    })
    this.applyLayer(live, display)
    return live
  }

  private getEffectiveMaxOpen(): number {
    return clampMaxOpen(this.config.widgets.maxOpenWindows)
  }

  list(): WidgetWindowRuntimeInfo[] {
    return Array.from(this.nodeRecords.values(), (item) => ({
      ...item,
      rectDip: { ...item.rectDip },
    }))
  }

  getWindowForPlugin(pluginId: string, displayId?: string): Electron.BrowserWindow | null {
    if (!this.active) return null
    let fallback: Electron.BrowserWindow | null = null
    for (const live of this.liveWindows.values()) {
      if (live.pluginId !== pluginId || live.win.isDestroyed()) continue
      if (displayId && live.displayId === displayId) return live.win
      if (!fallback) fallback = live.win
    }
    return fallback
  }

  getWindows(): Electron.BrowserWindow[] {
    const out: Electron.BrowserWindow[] = []
    for (const live of this.liveWindows.values()) {
      if (!live.win.isDestroyed()) out.push(live.win)
    }
    return out
  }

  getDisplayIdForWindow(win: Electron.BrowserWindow | null | undefined): string | null {
    if (!win || win.isDestroyed()) return null
    for (const live of this.liveWindows.values()) {
      if (live.win === win) return live.displayId
    }
    return null
  }

  async activate(config: SmartOverlayConfig): Promise<WidgetWindowRuntimeInfo[]> {
    this.config = structuredClone(config)
    this.active = true
    await this.reconcile()
    return this.list()
  }

  async setConfig(config: SmartOverlayConfig): Promise<WidgetWindowRuntimeInfo[]> {
    this.config = structuredClone(config)
    if (!this.active) return this.list()
    await this.reconcile()
    return this.list()
  }

  deactivate(): void {
    this.active = false
    this.reconcileSeq += 1
    for (const nodeId of Array.from(this.liveWindows.keys())) {
      this.destroyLiveWindow(nodeId, { detachTier2: true })
    }
    this.nodeRecords.clear()
    this.emitUpdated()
  }

  suspendForPanic(): void {
    this.reconcileSeq += 1
    for (const nodeId of Array.from(this.liveWindows.keys())) {
      this.destroyLiveWindow(nodeId, { detachTier2: true })
    }
    for (const [nodeId, rec] of this.nodeRecords) {
      this.nodeRecords.set(nodeId, { ...rec, visible: false })
    }
    this.emitUpdated()
  }

  applyTheme(): void {
    const bgColor = this.deps.getWindowBackgroundColor?.()
    if (!bgColor) return
    for (const live of this.liveWindows.values()) {
      if (!live.win.isDestroyed()) {
        live.win.setBackgroundColor?.(bgColor)
      }
    }
  }

  async reconcileDisplays(): Promise<void> {
    if (!this.active || this.disposed) return
    await this.reconcile()
  }

  async reconcile(): Promise<WidgetWindowRuntimeInfo[]> {
    if (!this.active || this.disposed) return this.list()
    const seq = ++this.reconcileSeq
    const scene = await this.ownerCtx.configPatch.loadScene().catch(() => null)
    if (!scene || seq !== this.reconcileSeq || !this.active || this.disposed) {
      return this.list()
    }

    const plugins = this.ownerCtx.sandboxHost.listPlugins()
    const pluginMap = new Map(plugins.map((p) => [p.manifest.id, p]))
    const maxOpen = this.getEffectiveMaxOpen()
    const widgetsEnabled = Boolean(this.config.widgets.enabled) && !this.isPanicActive()

    const eligibleIds = new Set<string>()
    let openCount = 0

    for (const node of scene.nodes) {
      const plugin = pluginMap.get(node.pluginId)
      if (!plugin || !plugin.enabled || plugin.manifest.mountMode === 'edge-dock') {
        continue
      }
      eligibleIds.add(node.id)
      const display = this.resolveDisplayForKey(node.displayKey)
      const clampedRect = clampWidgetWindowRectDip(
        { x: node.x, y: node.y, w: node.w, h: node.h },
        display.workAreaDip
      )
      const pinned = node.overlayPinned ?? this.config.widgets.defaultPinned
      const wantOpen = widgetsEnabled && node.visible && openCount < maxOpen

      const info: WidgetWindowRuntimeInfo = {
        nodeId: node.id,
        pluginId: node.pluginId,
        tier: plugin.manifest.tier,
        displayId: display.id,
        rectDip: clampedRect,
        pinned,
        visible: wantOpen,
      }
      this.nodeRecords.set(node.id, info)

      if (wantOpen) {
        openCount += 1
        this.ensureLiveWindow(info, display)
      } else {
        this.destroyLiveWindow(node.id, { detachTier2: true })
      }
    }

    for (const id of Array.from(this.nodeRecords.keys())) {
      if (!eligibleIds.has(id)) {
        this.nodeRecords.delete(id)
        this.destroyLiveWindow(id, { detachTier2: true })
      }
    }
    for (const id of Array.from(this.liveWindows.keys())) {
      if (!eligibleIds.has(id)) {
        this.destroyLiveWindow(id, { detachTier2: true })
      }
    }

    this.emitUpdated()
    return this.list()
  }

  async setPinned(nodeId: string, pinned: boolean): Promise<WidgetWindowMutationResult> {
    const scene = await this.ownerCtx.configPatch.loadScene()
    const target = scene.nodes.find((n) => n.id === nodeId)
    if (!target) {
      return { ok: false, error: 'WIDGET_NODE_NOT_FOUND', items: this.list() }
    }
    const nextNodes = scene.nodes.map((n) =>
      n.id === nodeId ? { ...n, overlayPinned: pinned } : n
    )
    await this.saveSceneInternal({ ...scene, nodes: nextNodes })

    const rec = this.nodeRecords.get(nodeId)
    if (rec) {
      this.nodeRecords.set(nodeId, { ...rec, pinned })
    }
    const live = this.liveWindows.get(nodeId)
    if (live && !live.win.isDestroyed()) {
      live.pinned = pinned
      const display = this.resolveDisplayForKey(target.displayKey)
      this.applyLayer(live, display)
    }
    this.emitUpdated()
    return { ok: true, nodeId, items: this.list() }
  }

  async setVisible(nodeId: string, visible: boolean): Promise<WidgetWindowMutationResult> {
    const scene = await this.ownerCtx.configPatch.loadScene()
    const target = scene.nodes.find((n) => n.id === nodeId)
    if (!target) {
      return { ok: false, error: 'WIDGET_NODE_NOT_FOUND', items: this.list() }
    }
    if (visible) {
      if (!this.config.widgets.enabled) {
        return { ok: false, error: 'WIDGET_WINDOWS_DISABLED', items: this.list() }
      }
      const maxOpen = this.getEffectiveMaxOpen()
      const currentOpenOthers = Array.from(this.nodeRecords.values()).filter(
        (r) => r.nodeId !== nodeId && r.visible
      ).length
      if (currentOpenOthers >= maxOpen) {
        return {
          ok: false,
          error: 'MAX_OPEN_WIDGET_WINDOWS',
          maxOpenWindows: maxOpen,
          items: this.list(),
        }
      }
    }
    const nextNodes = scene.nodes.map((n) => (n.id === nodeId ? { ...n, visible } : n))
    await this.saveSceneInternal({ ...scene, nodes: nextNodes })
    await this.reconcile()
    return { ok: true, nodeId, items: this.list() }
  }

  async setAllVisible(visible: boolean): Promise<WidgetWindowMutationResult> {
    const scene = await this.ownerCtx.configPatch.loadScene()
    const plugins = this.ownerCtx.sandboxHost.listPlugins()
    const pluginMap = new Map(plugins.map((p) => [p.manifest.id, p]))
    const maxOpen = this.getEffectiveMaxOpen()
    if (visible && !this.config.widgets.enabled) {
      return { ok: false, error: 'WIDGET_WINDOWS_DISABLED', items: this.list() }
    }
    let opened = 0
    const nextNodes = scene.nodes.map((n) => {
      const p = pluginMap.get(n.pluginId)
      if (!p || !p.enabled || p.manifest.mountMode === 'edge-dock') return n
      if (!visible) return { ...n, visible: false }
      if (opened < maxOpen) {
        opened += 1
        return { ...n, visible: true }
      }
      return { ...n, visible: false }
    })
    await this.saveSceneInternal({ ...scene, nodes: nextNodes })
    await this.reconcile()
    return { ok: true, items: this.list() }
  }

  /**
   * 拖拽/缩放 rAF 帧内纯内存几何预览：不读盘、不写盘、不广播 scene:updated / widgetWindow:updated。
   */
  previewBounds(nodeId: string, rect: SimpleRect): SimpleRect | null {
    const live = this.liveWindows.get(nodeId)
    const rec = this.nodeRecords.get(nodeId)
    if (!live && !rec) return null
    const baseDisplay = this.resolveDisplayForKey(live?.displayId ?? rec?.displayId)
    const cx = rect.x + rect.w / 2
    const cy = rect.y + rect.h / 2
    const display = this.resolveDisplayForPoint(cx, cy, baseDisplay)
    const clamped = clampWidgetWindowRectDip(rect, display.workAreaDip)
    if (rec) {
      this.nodeRecords.set(nodeId, { ...rec, displayId: display.id, rectDip: clamped })
    }
    if (live && !live.win.isDestroyed()) {
      live.displayId = display.id
      live.rectDip = { ...clamped }
      live.win.setBounds?.({
        x: clamped.x,
        y: clamped.y,
        width: clamped.w,
        height: clamped.h,
      })
      if (!live.pinned) {
        this.ownerCtx
          .get('osBridge')
          ?.pinWidgetWindowToBottom(live.win, toPhysicalRect(clamped, display))
      }
    }
    return clamped
  }

  async updateBounds(
    nodeId: string,
    rect: SimpleRect,
    opts?: { persist?: boolean }
  ): Promise<WidgetWindowMutationResult> {
    if (opts?.persist === false) {
      const clamped = this.previewBounds(nodeId, rect)
      return clamped
        ? { ok: true, nodeId, items: this.list() }
        : { ok: false, error: 'WIDGET_NODE_NOT_FOUND', items: this.list() }
    }
    const scene = await this.ownerCtx.configPatch.loadScene()
    const target = scene.nodes.find((n) => n.id === nodeId)
    if (!target) {
      return { ok: false, error: 'WIDGET_NODE_NOT_FOUND', items: this.list() }
    }
    const baseDisplay = this.resolveDisplayForKey(target.displayKey)
    const cx = rect.x + rect.w / 2
    const cy = rect.y + rect.h / 2
    const display = this.resolveDisplayForPoint(cx, cy, baseDisplay)
    const clamped = clampWidgetWindowRectDip(rect, display.workAreaDip)

    const nextNodes: SceneNode[] = scene.nodes.map((n) =>
      n.id === nodeId
        ? {
            ...n,
            x: clamped.x,
            y: clamped.y,
            w: clamped.w,
            h: clamped.h,
            displayKey: display.displayKey,
          }
        : n
    )
    await this.saveSceneInternal({ ...scene, nodes: nextNodes })

    const rec = this.nodeRecords.get(nodeId)
    if (rec) {
      this.nodeRecords.set(nodeId, { ...rec, displayId: display.id, rectDip: clamped })
    }
    const live = this.liveWindows.get(nodeId)
    if (live && !live.win.isDestroyed()) {
      live.displayId = display.id
      live.rectDip = { ...clamped }
      live.win.setBounds?.({
        x: clamped.x,
        y: clamped.y,
        width: clamped.w,
        height: clamped.h,
      })
      if (!live.pinned) {
        this.ownerCtx.get('osBridge')?.pinWidgetWindowToBottom(live.win, toPhysicalRect(clamped, display))
      }
    }
    this.emitUpdated()
    return { ok: true, nodeId, items: this.list() }
  }

  async resetPosition(nodeId: string): Promise<WidgetWindowMutationResult> {
    const scene = await this.ownerCtx.configPatch.loadScene()
    const target = scene.nodes.find((n) => n.id === nodeId)
    if (!target) {
      return { ok: false, error: 'WIDGET_NODE_NOT_FOUND', items: this.list() }
    }
    const display = this.resolveDisplayForKey(target.displayKey)
    const wa = display.workAreaDip
    const w = Math.min(wa.w, Math.max(160, Math.round(target.w)))
    const h = Math.min(wa.h, Math.max(100, Math.round(target.h)))
    const centered: SimpleRect = {
      x: Math.round(wa.x + (wa.w - w) / 2),
      y: Math.round(wa.y + (wa.h - h) / 2),
      w,
      h,
    }
    return this.updateBounds(nodeId, centered)
  }

  async createForPlugin(pluginId: string): Promise<WidgetWindowMutationResult> {
    if (!this.config.widgets.enabled) {
      return { ok: false, error: 'WIDGET_WINDOWS_DISABLED', items: this.list() }
    }
    const plugin = this.ownerCtx.sandboxHost
      .listPlugins()
      .find((p) => p.manifest.id === pluginId && p.enabled && p.manifest.mountMode !== 'edge-dock')
    if (!plugin) {
      return { ok: false, error: 'WIDGET_PLUGIN_NOT_FOUND', items: this.list() }
    }
    const scene = await this.ownerCtx.configPatch.loadScene()
    const existing = scene.nodes.find((n) => n.pluginId === pluginId)
    if (existing) {
      return this.setVisible(existing.id, true)
    }
    const maxOpen = this.getEffectiveMaxOpen()
    const currentOpen = Array.from(this.nodeRecords.values()).filter((r) => r.visible).length
    if (currentOpen >= maxOpen) {
      return {
        ok: false,
        error: 'MAX_OPEN_WIDGET_WINDOWS',
        maxOpenWindows: maxOpen,
        items: this.list(),
      }
    }
    const display = this.getPrimaryDisplay()
    const defW = plugin.manifest.defaultRect?.w ?? 320
    const defH = plugin.manifest.defaultRect?.h ?? 220
    const centered = clampWidgetWindowRectDip(
      {
        x: Math.round(display.workAreaDip.x + (display.workAreaDip.w - defW) / 2),
        y: Math.round(display.workAreaDip.y + (display.workAreaDip.h - defH) / 2),
        w: defW,
        h: defH,
      },
      display.workAreaDip
    )
    const nodeId = `widget-${pluginId.replace(/[^a-zA-Z0-9_-]/g, '-')}-${Date.now()}`
    const maxZ = scene.nodes.reduce((acc, n) => Math.max(acc, n.zIndex), 0)
    const node: SceneNode = {
      id: nodeId,
      pluginId,
      displayKey: display.displayKey,
      x: centered.x,
      y: centered.y,
      w: centered.w,
      h: centered.h,
      zIndex: maxZ + 1,
      visible: true,
      locked: false,
      frameless: true,
      overlayPinned: this.config.widgets.defaultPinned,
      props: {},
    }
    await this.saveSceneInternal({ ...scene, nodes: [...scene.nodes, node] })
    await this.reconcile()
    return { ok: true, nodeId, items: this.list() }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.active = false
    for (const nodeId of Array.from(this.liveWindows.keys())) {
      this.destroyLiveWindow(nodeId, { detachTier2: true })
    }
    this.nodeRecords.clear()
  }
}
