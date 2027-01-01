import {
  computeDeckParkedSlotsDip,
  type DeckParkedSlotLayout,
  type DeckParkedWindowInfo,
  type RpcEventFrame,
  type SimpleRect,
} from '@superagent/shared'
import type { OSBridgeService } from './os-bridge'

export interface ParkedWindowManagerDeps {
  BrowserWindow?: new (options: Electron.BrowserWindowConstructorOptions) => Electron.BrowserWindow
  loadWindowUrl: (
    win: Electron.BrowserWindow,
    role: 'parked-window',
    params?: Record<string, string>
  ) => void
  shellPreloadPath: string
  getWorkAreaDip: (displayId: string) => SimpleRect
  getDisplayScaleFactor: (displayId: string) => number
  getDisplayOriginDip: (displayId: string) => { x: number; y: number }
  getDisplayOriginPx: (displayId: string) => { x: number; y: number }
  getOsBridge: () => OSBridgeService | undefined
  onExternalBlur?: () => void
  isDisabled?: () => boolean
}

export interface ParkedPreviewStatePayload {
  displayId: string
  hwnd: string
  meta: DeckParkedWindowInfo
  index: number
  total: number
  stacked: boolean
  focused: boolean
  hasLiveThumbnail: boolean
}

interface ParkedWindowEntry {
  hwnd: string
  displayId: string
  meta: DeckParkedWindowInfo
  window: Electron.BrowserWindow
  thumbnailId: string | null
  lastLayout: DeckParkedSlotLayout | null
  lastPayload: ParkedPreviewStatePayload | null
  ready: boolean
  readyTimer?: NodeJS.Timeout | null
  lastChromeFocused?: boolean
}

function sendEventToWindow<T>(win: Electron.BrowserWindow, event: string, payload: T): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return
  const frame: RpcEventFrame<T> = {
    event,
    payload,
    ts: Date.now(),
  }
  win.webContents.send('cordis:event', frame)
}

export class ParkedWindowManager {
  private readonly deps: ParkedWindowManagerDeps
  private readonly entries = new Map<string, ParkedWindowEntry>()
  private readonly lastByDisplay = new Map<
    string,
    { parked: DeckParkedWindowInfo[]; focusedHwnd: string | null }
  >()
  private blurTimer: NodeJS.Timeout | null = null
  private disposed = false

  constructor(deps: ParkedWindowManagerDeps) {
    this.deps = deps
  }

  private clearBlurTimer(): void {
    if (this.blurTimer) {
      clearTimeout(this.blurTimer)
      this.blurTimer = null
    }
  }

  private isDisabled(): boolean {
    return this.disposed || Boolean(this.deps.isDisabled?.()) || !this.deps.BrowserWindow
  }

  getWindows(): Electron.BrowserWindow[] {
    const out: Electron.BrowserWindow[] = []
    for (const entry of this.entries.values()) {
      if (!entry.window.isDestroyed()) out.push(entry.window)
    }
    return out
  }

  isParkedWindow(win: Electron.BrowserWindow | null | undefined): boolean {
    if (!win) return false
    for (const entry of this.entries.values()) {
      if (entry.window === win) return true
    }
    return false
  }

  private applyRoundedChromeIfChanged(
    entry: ParkedWindowEntry,
    focused: boolean,
    force = false
  ): void {
    if (!force && entry.lastChromeFocused === focused) return
    entry.lastChromeFocused = focused
    this.deps.getOsBridge()?.applyWin11RoundedCardChrome(entry.window, focused)
  }

  private destroyEntry(hwnd: string): void {
    const entry = this.entries.get(hwnd)
    if (!entry) return
    this.entries.delete(hwnd)
    if (entry.readyTimer) {
      clearTimeout(entry.readyTimer)
      entry.readyTimer = null
    }
    const osb = this.deps.getOsBridge()
    if (entry.thumbnailId) {
      osb?.unregisterDwmThumbnail(entry.thumbnailId)
      entry.thumbnailId = null
    }
    try {
      if (!entry.window.isDestroyed()) entry.window.destroy()
    } catch {
      // 忽略销毁时异常
    }
  }

  private toPhysicalRect(displayId: string, rectDip: SimpleRect): SimpleRect {
    const originDip = this.deps.getDisplayOriginDip(displayId)
    const originPx = this.deps.getDisplayOriginPx(displayId)
    const sf = this.deps.getDisplayScaleFactor(displayId) || 1
    return {
      x: Math.round(originPx.x + (rectDip.x - originDip.x) * sf),
      y: Math.round(originPx.y + (rectDip.y - originDip.y) * sf),
      w: Math.max(1, Math.round(rectDip.w * sf)),
      h: Math.max(1, Math.round(rectDip.h * sf)),
    }
  }

  private ensureEntry(
    displayId: string,
    meta: DeckParkedWindowInfo,
    layout: DeckParkedSlotLayout
  ): ParkedWindowEntry | null {
    const existing = this.entries.get(meta.hwnd)
    if (existing && !existing.window.isDestroyed()) {
      existing.displayId = displayId
      existing.meta = meta
      return existing
    }
    if (existing) {
      this.destroyEntry(meta.hwnd)
    }
    const BW = this.deps.BrowserWindow
    if (!BW) return null

    const win = new BW({
      title: 'superagent Parked',
      x: layout.windowRectDip.x,
      y: layout.windowRectDip.y,
      width: layout.windowRectDip.w,
      height: layout.windowRectDip.h,
      frame: false,
      thickFrame: false,
      roundedCorners: true,
      transparent: false,
      backgroundColor: '#ffffff',
      autoHideMenuBar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: true,
      focusable: true,
      show: false,
      webPreferences: {
        preload: this.deps.shellPreloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    })
    win.setMenu?.(null)
    win.setMenuBarVisibility?.(false)

    const entry: ParkedWindowEntry = {
      hwnd: meta.hwnd,
      displayId,
      meta,
      window: win,
      thumbnailId: null,
      lastLayout: layout,
      lastPayload: null,
      ready: false,
    }
    this.entries.set(meta.hwnd, entry)

    win.on('blur', () => {
      if (this.disposed) return
      this.clearBlurTimer()
      this.blurTimer = setTimeout(() => {
        this.blurTimer = null
        if (this.disposed) return
        const focused = this.getWindows().some((w) => !w.isDestroyed() && w.isFocused())
        if (!focused) {
          this.deps.onExternalBlur?.()
        }
      }, 60)
      this.blurTimer.unref?.()
    })

    win.on('closed', () => {
      if (entry.readyTimer) {
        clearTimeout(entry.readyTimer)
        entry.readyTimer = null
      }
      if (this.entries.get(meta.hwnd) === entry) {
        const osb = this.deps.getOsBridge()
        if (entry.thumbnailId) {
          osb?.unregisterDwmThumbnail(entry.thumbnailId)
          entry.thumbnailId = null
        }
        this.entries.delete(meta.hwnd)
      }
    })

    win.webContents.on('did-finish-load', () => {
      if (entry.window.isDestroyed() || this.entries.get(meta.hwnd) !== entry) return
      const hasLiveThumbnail = this.applyEntryThumbnail(entry)
      if (entry.lastPayload) {
        entry.lastPayload = { ...entry.lastPayload, hasLiveThumbnail }
        sendEventToWindow(entry.window, 'parked:state', entry.lastPayload)
      }
    })

    win.once('ready-to-show', () => {
      if (entry.window.isDestroyed() || this.entries.get(meta.hwnd) !== entry) return
      if (this.isDisabled()) return
      entry.ready = true
      const hasLiveThumbnail = this.applyEntryThumbnail(entry)
      if (entry.lastPayload && entry.lastPayload.hasLiveThumbnail !== hasLiveThumbnail) {
        entry.lastPayload = { ...entry.lastPayload, hasLiveThumbnail }
        sendEventToWindow(entry.window, 'parked:state', entry.lastPayload)
      }
      if (!entry.window.isVisible()) {
        entry.window.showInactive()
      }
      if (entry.readyTimer) clearTimeout(entry.readyTimer)
      entry.readyTimer = setTimeout(() => {
        entry.readyTimer = null
        if (entry.window.isDestroyed() || this.entries.get(meta.hwnd) !== entry || this.isDisabled()) {
          return
        }
        this.applyRoundedChromeIfChanged(entry, Boolean(entry.lastPayload?.focused), true)
        this.applyDisplayZOrder(entry.displayId)
      }, 20)
      entry.readyTimer.unref?.()
    })

    this.deps.loadWindowUrl(win, 'parked-window', {
      displayId,
      hwnd: meta.hwnd,
    })

    return entry
  }

  private applyEntryThumbnail(entry: ParkedWindowEntry): boolean {
    if (process.platform !== 'win32' || entry.window.isDestroyed() || !entry.lastLayout) {
      return false
    }
    const osb = this.deps.getOsBridge()
    if (!osb) return false
    if (!entry.thumbnailId) {
      entry.thumbnailId = osb.registerDwmThumbnail(entry.window, entry.hwnd)
    }
    if (!entry.thumbnailId) return false
    const sf = this.deps.getDisplayScaleFactor(entry.displayId) || 1
    const p = entry.lastLayout.previewRectDip
    const destRectPx: SimpleRect = {
      x: Math.round(p.x * sf),
      y: Math.round(p.y * sf),
      w: Math.max(1, Math.round(p.w * sf)),
      h: Math.max(1, Math.round(p.h * sf)),
    }
    const ok = osb.updateDwmThumbnail(entry.thumbnailId, destRectPx, {
      visible: true,
      opacity: 255,
      sourceClientAreaOnly: false,
      fitAspect: true,
    })
    if (!ok) {
      osb.unregisterDwmThumbnail(entry.thumbnailId)
      entry.thumbnailId = null
      return false
    }
    return true
  }

  syncDisplay(
    displayId: string,
    parked: DeckParkedWindowInfo[],
    focusedHwnd: string | null
  ): void {
    this.lastByDisplay.set(displayId, { parked: [...parked], focusedHwnd })
    if (focusedHwnd) {
      this.clearBlurTimer()
    }
    if (this.isDisabled()) {
      for (const [hwnd, entry] of Array.from(this.entries.entries())) {
        if (entry.displayId === displayId) this.destroyEntry(hwnd)
      }
      return
    }

    const keep = new Set(parked.map((p) => p.hwnd))
    for (const [hwnd, entry] of Array.from(this.entries.entries())) {
      if (entry.displayId === displayId && !keep.has(hwnd)) {
        this.destroyEntry(hwnd)
      }
    }
    if (parked.length === 0) return

    const workAreaDip = this.deps.getWorkAreaDip(displayId)
    const layouts = computeDeckParkedSlotsDip(
      parked.map((p) => p.hwnd),
      workAreaDip,
      { focusedHwnd }
    )
    const layoutByHwnd = new Map<string, DeckParkedSlotLayout>()
    for (const l of layouts) layoutByHwnd.set(l.hwnd, l)

    const osb = this.deps.getOsBridge()
    const rendered: Array<{ entry: ParkedWindowEntry; layout: DeckParkedSlotLayout }> = []
    for (const meta of parked) {
      const layout = layoutByHwnd.get(meta.hwnd)
      if (!layout) continue
      const entry = this.ensureEntry(displayId, meta, layout)
      if (!entry) continue
      const prevBounds = entry.lastLayout?.windowRectDip
      const nextBounds = layout.windowRectDip
      entry.lastLayout = layout
      if (
        !prevBounds ||
        prevBounds.x !== nextBounds.x ||
        prevBounds.y !== nextBounds.y ||
        prevBounds.w !== nextBounds.w ||
        prevBounds.h !== nextBounds.h
      ) {
        entry.window.setBounds({
          x: nextBounds.x,
          y: nextBounds.y,
          width: nextBounds.w,
          height: nextBounds.h,
        })
      }
      const isFocused = meta.hwnd === focusedHwnd
      this.applyRoundedChromeIfChanged(entry, isFocused)
      const hasLiveThumbnail = this.applyEntryThumbnail(entry)
      const payload: ParkedPreviewStatePayload = {
        displayId,
        hwnd: meta.hwnd,
        meta,
        index: layout.index,
        total: parked.length,
        stacked: layout.stacked,
        focused: isFocused,
        hasLiveThumbnail,
      }
      entry.lastPayload = payload
      sendEventToWindow(entry.window, 'parked:state', payload)
      rendered.push({ entry, layout })
    }

    // 严格按 zOrder 从低到高提升置顶顺序，确保堆叠态下被聚焦的挂起卡片浮在最上方
    this.applyDisplayZOrder(displayId)
  }

  private applyDisplayZOrder(displayId: string): void {
    const osb = this.deps.getOsBridge()
    const list: Array<{ entry: ParkedWindowEntry; layout: DeckParkedSlotLayout }> = []
    for (const entry of this.entries.values()) {
      if (entry.displayId !== displayId || entry.window.isDestroyed() || !entry.lastLayout) {
        continue
      }
      list.push({ entry, layout: entry.lastLayout })
    }
    list.sort((a, b) => a.layout.zOrder - b.layout.zOrder)
    for (const { entry, layout } of list) {
      const rectPx = this.toPhysicalRect(displayId, layout.windowRectDip)
      if (typeof entry.window.isAlwaysOnTop !== 'function' || !entry.window.isAlwaysOnTop()) {
        entry.window.setAlwaysOnTop(true, 'floating')
      }
      osb?.raiseWindowTopmost(entry.window, rectPx)
      if (entry.ready && !entry.window.isVisible()) {
        entry.window.showInactive()
      }
    }
  }

  focusWindow(displayId: string, hwnd: string): void {
    if (this.isDisabled()) return
    this.clearBlurTimer()
    const entry = this.entries.get(hwnd)
    if (!entry || entry.window.isDestroyed() || entry.displayId !== displayId) return
    entry.ready = true
    const rectPx = entry.lastLayout ? this.toPhysicalRect(displayId, entry.lastLayout.windowRectDip) : undefined
    const osb = this.deps.getOsBridge()
    if (typeof entry.window.isAlwaysOnTop !== 'function' || !entry.window.isAlwaysOnTop()) {
      entry.window.setAlwaysOnTop(true, 'floating')
    }
    this.applyRoundedChromeIfChanged(entry, true)
    osb?.raiseWindowTopmost(entry.window, rectPx)
    entry.window.show()
    entry.window.focus()
    if (process.platform === 'win32') {
      const winHwnd = osb?.getWindowHandleString(entry.window)
      if (winHwnd) osb?.focusWindow(winHwnd)
    }
    if (!entry.window.webContents.isDestroyed()) {
      entry.window.webContents.focus()
    }
  }

  repositionAll(): void {
    if (this.isDisabled()) return
    for (const [displayId, state] of this.lastByDisplay) {
      this.syncDisplay(displayId, state.parked, state.focusedHwnd)
    }
  }

  suspendForPanic(): void {
    this.clearBlurTimer()
    for (const hwnd of Array.from(this.entries.keys())) {
      this.destroyEntry(hwnd)
    }
    this.lastByDisplay.clear()
  }

  dispose(): void {
    this.disposed = true
    this.suspendForPanic()
  }
}
