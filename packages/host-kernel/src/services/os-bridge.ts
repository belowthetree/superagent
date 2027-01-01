import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  computeAspectFitRectPx,
  computeTaskbarEffectivelyVisible,
  type AltTabHookStatus,
  type DesktopAttachStatus,
  type DisplayMetrics,
  type ExplorerDriveInfo,
  type NativeCoreTransport,
  type NativeHookConfig,
  type NativeTaskbarMirrorState,
  type OsAppInfo,
  type OsFileInfo,
  type OsWindowInfo,
  type SearchBackendMode,
  type SessionSyncSnapshot,
  type ShowDesktopScope,
  type ShowDesktopState,
  type SimpleRect,
  type SystemTrayActionRequest,
  type SystemTrayItemRectReport,
  type SystemTrayListResult,
  type TaskbarMode,
  type TaskbarStatus,
  type TaskbarVisibilityDetail,
  type TrayBackendMode,
} from '@superagent/shared'
import type { Win32MonitorInfo } from './display-registry'
import type { WindowRuleTargetInfo } from './window-layout-manager'
import { BinaryBlobCollector, NATIVE_SHUTDOWN_TIMEOUT_MS, NativeReadMirror } from './native-core-transport'
import { loadInprocShim, packHwndArrayBuffer } from './inproc-shim'
import { PER_FILE_ICON_EXTS } from './win32-constants'
import {
  buildWin32MonitorsSignature,
  clampWindowPosLParamToBottom,
  clearTaskbarTakeoverLedger,
  findDesktopFloorHwnd,
  isHwndAtSafeDesktopBottom,
  planShowDesktopToggle,
  readTaskbarTakeoverLedger,
  resolveSafeDesktopBottomInsertAfter,
  sortWindowsByMru,
  type TaskbarTakeoverJournal,
} from './os-bridge-helpers'
import {
  fetchAppIconsBatch,
  invokeSystemTrayItemViaBridge,
  launchOsApp,
  listDrivesViaBridge,
  listSystemTrayItemsViaBridge,
  openOsExternal,
  openSystemTrayContextMenuViaBridge,
  pickDirectoryViaDialog,
  pickFilesViaDialog,
  putLruIcon,
  reportTrayItemRectsViaBridge,
  scanAppsViaBridge,
  searchFilesViaBridge,
  type AltTabHookEvent,
  type ElectronOsDeps,
  type TopmostBandScanResult,
  type TopmostExternalWindowInfo,
} from './os-bridge-io'
import '../types'

export {
  planShowDesktopToggle,
  sortWindowsByMru,
  findDesktopFloorHwnd,
  isHwndAtSafeDesktopBottom,
  resolveSafeDesktopBottomInsertAfter,
  clampWindowPosLParamToBottom,
  type AltTabHookEvent,
  type TopmostBandScanResult,
  type TopmostExternalWindowInfo,
}

interface AppBarEntry {
  registeredHwnd: bigint
  heightDip: number
  rectPx: SimpleRect
}

export class OSBridgeService extends Service {
  static readonly provide = 'osBridge'
  static readonly inject = ['gateway', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly electronDeps: ElectronOsDeps
  private readonly iconCache = new Map<string, string | null>()
  private readonly inFlightIcons = new Map<string, Promise<string | null>>()
  private readonly appCache: { ts: number; apps: OsAppInfo[] } = { ts: 0, apps: [] }
  private readonly fileCache: { ts: number; files: OsFileInfo[] } = { ts: 0, files: [] }
  private readonly floatingProcesses = new Set<string>()
  private readonly externalEdgeDrawerHwnds = new Set<string>()
  private readonly managedDesktopHwnds = new Set<bigint>()
  private readonly displaySnapshotState: { displays: DisplayMetrics[] } = { displays: [] }
  private readonly mruState: { order: string[]; minimized: Set<string> } = { order: [], minimized: new Set() }
  private readonly appBarState = new Map<string, AppBarEntry>()
  private readonly clipboardState: { timer: NodeJS.Timeout | null; lastText: string } = { timer: null, lastText: '' }
  private readonly showDesktopState = {
    active: false, scope: 'all' as ShowDesktopScope, displayId: null as string | null,
    minimizedHwnds: [] as string[], prevForegroundHwnd: null as string | null, lastRestoredHwnds: [] as string[],
    savedMruOrder: null as string[] | null, mruGuardUntil: 0,
  }
  private readonly hookFlags = { altTab: false, winD: true, winE: false, winS: true, winW: false, winQ: true, tilingWin: false, winArrow: false }
  private hookOnEvent: ((ev: AltTabHookEvent) => void) | null = null
  private hookMessage = process.platform === 'win32' ? 'Alt+Tab 接管未启动' : '当前平台不支持 Win32 钩子'
  private overlayClickCatcher: { overlayHwnd: string; keepHwnds: string[] } | null = null
  private taskbarState = {
    mode: 'native' as TaskbarMode, taskbarHiddenByUs: false, autoHideChangedByUs: false, prevAutoHideState: 0,
    message: process.platform === 'win32' ? '使用 Windows 原生底栏' : '当前平台不支持 Windows 任务栏接管',
  }
  private taskbarDirty = false
  private attachStatus: DesktopAttachStatus = {
    supported: process.platform === 'win32' || process.platform === 'darwin',
    attached: false, mode: 'detached', message: '未挂载至系统壁纸层（独立窗口模式）',
  }
  readonly nativeMirror = new NativeReadMirror()
  private readonly blobCollector = new BinaryBlobCollector()
  private nativeTransport: NativeCoreTransport | null = null
  private nativeUnsubEvent: (() => void) | null = null
  private nativeUnsubBlob: (() => void) | null = null
  private appBarNotifyHandler: ((code: number, displayId?: string) => void) | null = null
  private monitorsChangedHandler: (() => void) | null = null
  private rebooting = false
  private layoutEpoch = 1
  private trayBackendMode: TrayBackendMode = 'proxy'
  private osdTakeoverEnabled = false

  constructor(ctx: Context, electronDeps: ElectronOsDeps = {}) {
    super(ctx, 'osBridge')
    this.ownerCtx = ctx
    this.electronDeps = electronDeps
    this.registerRpcs()
    this.startClipboardWatcher()
    if (ctx.hostDeps.nativeTransport && (ctx.hostDeps.nativeTransport.backend === 'rust-pipe' || ctx.hostDeps.nativeTransport.backend === 'mock')) {
      this.attachNativeTransport(ctx.hostDeps.nativeTransport)
    }
    ctx.effect(() => () => {
      if (this.clipboardState.timer) { clearInterval(this.clipboardState.timer); this.clipboardState.timer = null }
      this.blobCollector.clear()
      this.nativeUnsubEvent?.(); this.nativeUnsubBlob?.()
      this.nativeUnsubEvent = null; this.nativeUnsubBlob = null
      if (this.rebooting) return
      this.unregisterTopAppBar(); this.restoreTaskbarOnExit(); this.stopAltTabHook()
    }, 'os-bridge:cleanup')
  }

  private nextEpoch(): number { return ++this.layoutEpoch }
  private isRustTransportActive(): boolean { return Boolean(this.nativeTransport?.isConnected()) }
  private canMutateOs(): boolean {
    if (this.nativeTransport?.backend === 'mock') return true
    if (this.ownerCtx.hostDeps.disableWin32Mutations) return false
    if (this.ownerCtx.hostDeps.allowWin32Mutations) return true
    return !process.env.VITEST && !process.env.VITEST_WORKER_ID
  }
  private getShim() { return loadInprocShim(this.ownerCtx.hostDeps.repoRoot) }
  private readHwnd(win: Electron.BrowserWindow | null): bigint {
    if (!win || (typeof win.isDestroyed === 'function' && win.isDestroyed())) return 0n
    const b = win.getNativeWindowHandle()
    return b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0))
  }
  protected readPersistedTaskbarTakeover(): TaskbarTakeoverJournal | null {
    return readTaskbarTakeoverLedger(this.ownerCtx.hostDeps.userdataDir)
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    const d = this.ownerCtx.hostDeps
    gw.expose('os.scanApps', () => this.scanApplications())
    gw.expose('os.getAppIcons', (targets: string[]) => this.getAppIcons(targets))
    gw.expose('os.launchApp', (t: string) => { d.clearOverlayReturnTarget?.(); return this.launchApp(t) })
    gw.expose('os.openExternal', (u: string) => { d.clearOverlayReturnTarget?.(); return this.openExternal(u) })
    gw.expose('os.searchFiles', (q: string, limit?: number) => this.searchFiles(q, limit))
    gw.expose('os.openPath', (p: string) => { d.clearOverlayReturnTarget?.(); return this.openPath(p) })
    gw.expose('os.writeClipboard', (t: string) => this.writeClipboard(t))
    gw.expose('os.listWindows', () => this.listOpenWindows())
    gw.expose('os.listWindowsEnriched', () => this.listOpenWindowsEnriched())
    gw.expose('os.listDisplays', () => d.listDisplays?.() ?? [...this.displaySnapshotState.displays])
    gw.expose('os.focusWindow', (h: string) => { d.clearOverlayReturnTarget?.(); return this.focusWindow(h) })
    gw.expose('os.closeWindow', (h: string) => this.closeWindow(h))
    gw.expose('os.moveWindow', (h: string, r: SimpleRect) => this.moveWindow(h, r))
    gw.expose('os.getAltTabHookStatus', () => this.getAltTabHookStatus())
    gw.expose('os.setAltTabHookEnabled', (e: boolean) => this.setAltTabHookEnabled(Boolean(e)))
    gw.expose('os.getTaskbarStatus', () => this.getTaskbarStatus())
    gw.expose('os.listTrayItems', () => this.listSystemTrayItems({ ownTrayIconDataUrl: d.getOwnTrayIconDataUrl?.() }))
    gw.expose('os.invokeTrayItem', async (r: SystemTrayActionRequest) => { d.closeTrayPopup?.(); return this.invokeSystemTrayItem(r) })
    gw.expose('os.openTrayItemContextMenu', async (r: SystemTrayActionRequest) => { d.closeTrayPopup?.(); return this.openSystemTrayContextMenu(r) })
    gw.expose('os.reportTrayItemRects', (rects: SystemTrayItemRectReport[], fallbackRectPx?: SimpleRect) => this.reportTrayItemRects(rects, fallbackRectPx))
    gw.expose('os.toggleTrayOverflow', () => d.toggleTrayPopup ? d.toggleTrayPopup({ anchor: 'dock' }) : this.toggleTrayOverflow())
    gw.expose('os.getShowDesktopState', () => this.getShowDesktopState())
    gw.expose('os.setWinDTakeoverEnabled', (e: boolean) => this.setWinDTakeoverEnabled(Boolean(e)))
    gw.expose('os.attachDesktop', () => {
      if (d.setDesktopLayerMode) return d.setDesktopLayerMode('workerw')
      const win = d.getDesktopWindow?.()
      if (!win) return this.getDesktopAttachStatus()
      return this.attachToDesktop(win, (d.listDisplays?.() ?? this.displaySnapshotState.displays).find((x) => x.isPrimary)?.boundsPx)
    })
    gw.expose('os.detachDesktop', () => d.setDesktopLayerMode ? d.setDesktopLayerMode('bottom-lock') : (d.getDesktopWindow?.() ? this.detachFromDesktop(d.getDesktopWindow()!) : this.getDesktopAttachStatus()))
    gw.expose('os.getDesktopAttachStatus', () => this.getDesktopAttachStatus())
    gw.expose('clipboard.readText', () => this.readClipboard())
    gw.expose('clipboard.writeText', (t: string) => this.writeClipboard(t))
  }

  private attachNativeTransport(transport: NativeCoreTransport): void {
    this.nativeUnsubEvent?.(); this.nativeUnsubBlob?.()
    this.nativeTransport = transport
    this.nativeUnsubBlob = transport.onBinaryBlob((meta, data) => this.blobCollector.ingest(meta, data))
    this.nativeUnsubEvent = transport.onEvent((event, payload) => {
      if (event === 'hook.event' && payload && typeof payload === 'object') this.hookOnEvent?.(payload as AltTabHookEvent)
      else if (event === 'mirror.delta' && payload && typeof payload === 'object') {
        const prevMonSig = buildWin32MonitorsSignature(this.nativeMirror.monitors)
        this.nativeMirror.applyDelta(payload as Record<string, unknown>)
        if (this.nativeMirror.desktopAttachStatus) this.attachStatus = this.nativeMirror.desktopAttachStatus
        if (buildWin32MonitorsSignature(this.nativeMirror.monitors) !== prevMonSig) this.monitorsChangedHandler?.()
      } else if (event === 'taskbar.status' && payload && typeof payload === 'object') {
        const rec = payload as { snapshotEpoch?: number; taskbarState?: NativeTaskbarMirrorState }
        this.nativeMirror.applyDelta(rec)
        if (rec.taskbarState) this.applyNativeTaskbarMirror(rec.taskbarState)
      } else if (event === 'tray.snapshot' && payload && typeof payload === 'object') {
        this.nativeMirror.applyDelta(payload as Record<string, unknown>)
        this.ownerCtx.gateway.broadcast('os:tray-updated', { snapshotEpoch: this.nativeMirror.snapshotEpoch })
      } else if (event === 'appbar.notify' && payload && typeof payload === 'object') {
        const rec = payload as { code?: number; displayId?: string }
        if (typeof rec.code === 'number') this.appBarNotifyHandler?.(rec.code, rec.displayId)
      } else if (event === 'transport:disconnected') {
        this.blobCollector.clear()
      } else if (event === 'transport:reconnected') {
        void this.syncNativeMirror().then(() => { this.pushWmConfig(); this.pushNativeHookConfig(); this.sendOverlayClickCatcher(); this.setTrayBackend(this.trayBackendMode); this.setOsdTakeoverEnabled(this.osdTakeoverEnabled) })
      }
    })
    if (transport.isConnected()) void this.syncNativeMirror()
  }

  private applyNativeTaskbarMirror(s: NativeTaskbarMirrorState): void {
    this.taskbarState = { mode: s.mode, taskbarHiddenByUs: s.taskbarHidden, autoHideChangedByUs: s.autoHideChangedByUs, prevAutoHideState: s.prevAutoHideState, message: s.message }
    this.nativeMirror.taskbarSnapshot = s
    this.nativeMirror.taskbarVisibilityDetail = s.visibility ?? null
    this.broadcastTaskbarStatus()
  }
  private pushWmConfig(): void {
    if (!this.isRustTransportActive()) return
    this.nativeTransport!.fire('wm.setConfig', {
      floatingProcesses: [...this.floatingProcesses],
      externalEdgeDrawerHwnds: [...this.externalEdgeDrawerHwnds],
      displays: this.displaySnapshotState.displays.map((d) => ({ id: d.id, deviceName: d.deviceName, boundsPx: d.boundsPx })),
    })
  }
  private buildNativeHookConfig(): NativeHookConfig {
    return { altTabEnabled: this.hookFlags.altTab, winDEnabled: this.hookFlags.winD, winEEnabled: this.hookFlags.winE, winSEnabled: this.hookFlags.winS, winWEnabled: this.hookFlags.winW, winQEnabled: this.hookFlags.winQ, winTapEnabled: true, tilingWinEnabled: this.hookFlags.tilingWin, winArrowEnabled: this.hookFlags.winArrow }
  }
  private pushNativeHookConfig(): void { if (this.isRustTransportActive()) this.nativeTransport!.fire('hook.configure', this.buildNativeHookConfig()) }
  private sendOverlayClickCatcher(): void { if (this.isRustTransportActive()) this.nativeTransport!.fire('hook.setOverlayCatcher', this.overlayClickCatcher ?? { overlayHwnd: null, keepHwnds: [] }) }

  setAppBarNotifyHandler(handler: ((code: number, displayId?: string) => void) | null): void { this.appBarNotifyHandler = handler }
  setWin32MonitorsChangedHandler(handler: (() => void) | null): void { this.monitorsChangedHandler = handler }
  getNativeTransport(): NativeCoreTransport | null { return this.nativeTransport }
  async refreshNativeMirror(timeoutMs = 800): Promise<boolean> {
    if (!this.isRustTransportActive()) return false
    try {
      const res = await this.nativeTransport!.request<{ ok?: boolean; snapshot?: Record<string, unknown> }>('wm.refreshMirror', {}, { timeoutMs })
      if (res?.snapshot && typeof res.snapshot === 'object') {
        this.nativeMirror.applyDelta(res.snapshot)
        if (this.nativeMirror.desktopAttachStatus) this.attachStatus = this.nativeMirror.desktopAttachStatus
      }
      return Boolean(res?.ok)
    } catch { return false }
  }
  async setDisplaySnapshotAndRefresh(displays: readonly DisplayMetrics[], timeoutMs = 800): Promise<boolean> {
    this.setDisplaySnapshot(displays)
    return this.refreshNativeMirror(timeoutMs)
  }
  async syncNativeMirror(): Promise<SessionSyncSnapshot | null> {
    if (!this.isRustTransportActive()) return null
    try {
      const snap = await this.nativeTransport!.request<SessionSyncSnapshot>('session.sync', {})
      if (snap) {
        this.nativeMirror.applySessionSync(snap)
        if (snap.taskbarState) this.taskbarState = { mode: snap.taskbarState.mode, taskbarHiddenByUs: snap.taskbarState.taskbarHidden, autoHideChangedByUs: snap.taskbarState.autoHideChangedByUs, prevAutoHideState: snap.taskbarState.prevAutoHideState, message: snap.taskbarState.message }
        if (this.nativeMirror.desktopAttachStatus) this.attachStatus = this.nativeMirror.desktopAttachStatus
      }
      return snap ?? null
    } catch { return null }
  }
  async prepareForReboot(): Promise<void> {
    this.rebooting = true
    this.nativeUnsubEvent?.(); this.nativeUnsubBlob?.()
    this.nativeUnsubEvent = null; this.nativeUnsubBlob = null
    await this.nativeTransport?.detach()
  }
  async sendPanicRestore(): Promise<void> {
    if (this.isRustTransportActive()) await this.nativeTransport!.request('panic.restore', {}, { timeoutMs: 500, priority: 'high' }).catch(() => undefined)
  }
  async shutdownNativeCore(timeoutMs = NATIVE_SHUTDOWN_TIMEOUT_MS): Promise<void> { await this.nativeTransport?.shutdown(timeoutMs) }
  signalLauncherReady(): boolean {
    const ev = process.env.SUPERAGENT_LAUNCHER_READY_EVENT
    if (!ev) return false
    delete process.env.SUPERAGENT_LAUNCHER_READY_EVENT
    return Boolean(this.getShim()?.signalLauncherReady(ev))
  }
  isWin32Loaded(): boolean { return process.platform === 'win32' && Boolean(this.isRustTransportActive() || this.getShim()) }
  pickDirectory(p?: Electron.BrowserWindow | null) { return pickDirectoryViaDialog(this.electronDeps, p) }
  pickFiles(p?: Electron.BrowserWindow | null, d?: string, o?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }) { return pickFilesViaDialog(this.electronDeps, p, d, o) }
  registerHotkey(accelerator: string, handler: () => void): () => void {
    const gs = this.electronDeps.globalShortcut
    if (!gs) return () => undefined
    try { gs.register(accelerator, handler) } catch { return () => undefined }
    const dispose = this.ctx.effect(() => () => { try { gs.unregister(accelerator) } catch { /* ignore */ } }, `os-bridge.hotkey(${accelerator})`)
    return () => { void dispose() }
  }
  private startClipboardWatcher(): void {
    const cb = this.electronDeps.clipboard
    if (!cb) return
    void Promise.resolve(cb.readText()).then((t) => { this.clipboardState.lastText = typeof t === 'string' ? t : '' }).catch(() => undefined)
    this.clipboardState.timer = setInterval(() => {
      void Promise.resolve(cb.readText()).then((text) => {
        if (typeof text === 'string' && text && text !== this.clipboardState.lastText) {
          this.clipboardState.lastText = text
          this.ownerCtx.gateway.publishBus('clipboard:changed', { text, length: text.length, ts: Date.now() }, 'os-bridge')
        }
      }).catch(() => undefined)
    }, 800)
    this.clipboardState.timer.unref?.()
  }
  async readClipboard(): Promise<string> {
    if (!this.electronDeps.clipboard) return this.clipboardState.lastText
    const t = await Promise.resolve(this.electronDeps.clipboard.readText())
    return typeof t === 'string' ? t : ''
  }
  writeClipboard(text: string): boolean { this.electronDeps.clipboard?.writeText(text); this.clipboardState.lastText = text; return true }
  private setLocalAttachStatus(next: DesktopAttachStatus): DesktopAttachStatus {
    this.attachStatus = { ...next }
    this.nativeMirror.desktopAttachStatus = { ...next }
    return this.getDesktopAttachStatus()
  }
  getDesktopAttachStatus(): DesktopAttachStatus { return { ...(this.nativeMirror.desktopAttachStatus ?? this.attachStatus) } }
  setDisplaySnapshot(displays: readonly DisplayMetrics[]): void {
    this.displaySnapshotState.displays = displays.map((d) => ({ ...d, boundsDip: { ...d.boundsDip }, workAreaDip: { ...d.workAreaDip }, boundsPx: { ...d.boundsPx }, workAreaPx: { ...d.workAreaPx } }))
    this.pushWmConfig()
  }
  listWin32Monitors(): Win32MonitorInfo[] { return this.nativeMirror.monitors.map((m) => ({ ...m, boundsPx: { ...m.boundsPx }, workAreaPx: { ...m.workAreaPx } })) }
  getVirtualScreenBoundsPx(): SimpleRect | null { return this.nativeMirror.virtualScreenBoundsPx ? { ...this.nativeMirror.virtualScreenBoundsPx } : null }
  getSystemWorkAreaPx(): SimpleRect | null { return this.nativeMirror.systemWorkAreaPx ? { ...this.nativeMirror.systemWorkAreaPx } : null }

  attachToDesktop(win: Electron.BrowserWindow, boundsPx?: SimpleRect): DesktopAttachStatus {
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); win.setAlwaysOnTop(false)
      return this.setLocalAttachStatus({ supported: true, attached: true, mode: 'macos-desktop-level', message: '已切换至 macOS 跨空间桌面级窗口模式' })
    }
    if (!this.isRustTransportActive() || !this.canMutateOs()) {
      return this.setLocalAttachStatus({ supported: false, attached: false, mode: 'fallback', message: 'Rust 原生底座未连接，保持独立窗口模式' })
    }
    this.nativeTransport!.fire('workerw.attach', { hwnd: this.readHwnd(win).toString(), boundsPx })
    return this.setLocalAttachStatus({ supported: true, attached: true, mode: 'workerw-sibling', message: '已提交 WorkerW 桌面挂载' })
  }
  detachFromDesktop(win: Electron.BrowserWindow): DesktopAttachStatus {
    const hwnd = this.readHwnd(win)
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(false)
      return this.setLocalAttachStatus({ supported: true, attached: false, mode: 'detached', message: '已脱离 macOS 桌面级模式' })
    }
    if (hwnd !== 0n) this.managedDesktopHwnds.delete(hwnd)
    if (this.isRustTransportActive() && this.canMutateOs()) this.nativeTransport!.fire('workerw.detach', { hwnd: hwnd.toString() })
    return this.setLocalAttachStatus({ supported: process.platform === 'win32', attached: false, mode: 'detached', message: '已脱离系统壁纸层，恢复独立窗口模式' })
  }

  isAppBarSupported(): boolean { return process.platform === 'win32' && this.isRustTransportActive() }
  registerTopAppBar(win: Electron.BrowserWindow, displayBounds: SimpleRect, scaleFactor: number, heightDip: number, options?: { displayId?: string; boundsPx?: SimpleRect }): { ok: boolean; dipBounds: SimpleRect } {
    const displayId = options?.displayId ?? 'primary'
    const sf = scaleFactor > 0 ? scaleFactor : 1
    const fallbackDip: SimpleRect = { x: displayBounds.x, y: displayBounds.y, w: displayBounds.w, h: heightDip }
    if (!this.isRustTransportActive() || !this.canMutateOs() || win.isDestroyed()) return { ok: false, dipBounds: fallbackDip }
    const leftPx = options?.boundsPx ? options.boundsPx.x : Math.round(displayBounds.x * sf)
    const topPx = options?.boundsPx ? options.boundsPx.y : Math.round(displayBounds.y * sf)
    const rightPx = options?.boundsPx ? options.boundsPx.x + options.boundsPx.w : Math.round((displayBounds.x + displayBounds.w) * sf)
    const heightPx = Math.round(heightDip * sf)
    const barW = Math.max(320, rightPx - leftPx)
    const barH = Math.max(16, heightPx)
    const hwnd = this.readHwnd(win)
    this.appBarState.set(displayId, { registeredHwnd: hwnd, heightDip, rectPx: { x: leftPx, y: topPx, w: barW, h: barH } })
    this.nativeTransport!.fire('appbar.register', { displayId, left: leftPx, top: topPx, right: rightPx, bottom: topPx + heightPx })
    this.nativeTransport!.fire('wm.raiseTopmost', { hwnd: hwnd.toString(), rectPx: { x: leftPx, y: topPx, w: barW, h: barH } })
    return { ok: true, dipBounds: { x: Math.round(leftPx / sf), y: Math.round(topPx / sf), w: Math.max(320, Math.round(barW / sf)), h: heightDip } }
  }
  enforceTopAppBarBounds(win: Electron.BrowserWindow, displayId = 'primary', options?: { forceTopmost?: boolean }): boolean {
    const entry = this.appBarState.get(displayId)
    if (!entry || win.isDestroyed() || !this.isRustTransportActive() || !this.canMutateOs()) return false
    this.nativeTransport!.fire('wm.enforceBoundsTopmost', { hwnd: this.readHwnd(win).toString(), rectPx: entry.rectPx, forceTopmost: Boolean(options?.forceTopmost) })
    return true
  }
  getPhysicalWindowRect(win: Electron.BrowserWindow): SimpleRect | null {
    if (win.isDestroyed()) return null
    const shim = this.getShim()
    if (shim) {
      const h = this.readHwnd(win)
      if (h !== 0n) { const r = shim.getPhysicalWindowRect(h); if (r) return r }
    }
    try {
      const r = this.electronDeps.screen?.dipToScreenRect(win, win.getBounds())
      return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null
    } catch { return null }
  }
  unregisterTopAppBar(displayId?: string): boolean {
    if (displayId === undefined) return this.unregisterAllTopAppBars()
    if (!this.appBarState.delete(displayId)) return false
    if (this.isRustTransportActive() && this.canMutateOs()) this.nativeTransport!.fire('appbar.unregister', { displayId })
    return true
  }
  unregisterAllTopAppBars(): boolean {
    if (this.appBarState.size === 0) return false
    this.appBarState.clear()
    if (this.isRustTransportActive() && this.canMutateOs()) this.nativeTransport!.fire('appbar.unregisterAll', {})
    return true
  }
  getRegisteredAppBarCount(): number { return this.appBarState.size }
  getActiveWindowsMutations() {
    return { appBarRegistered: this.appBarState.size > 0, taskbarHiddenByUs: this.taskbarState.taskbarHiddenByUs, autoHideChangedByUs: this.taskbarState.autoHideChangedByUs }
  }
  getOriginalTaskbarAutoHide(): boolean { return (this.taskbarState.prevAutoHideState & 0x01) !== 0 }
  getTaskbarVisibilityDetail(): TaskbarVisibilityDetail {
    if (this.nativeMirror.taskbarVisibilityDetail) return { ...this.nativeMirror.taskbarVisibilityDetail }
    const hidden = this.taskbarState.taskbarHiddenByUs
    return { hwndVisible: !hidden, alpha: hidden ? 0 : null, clickThrough: hidden, effectivelyVisible: computeTaskbarEffectivelyVisible(!hidden, hidden ? 0 : null, hidden) }
  }
  isPrimaryTaskbarEffectivelyVisible(): boolean { return this.getTaskbarVisibilityDetail().effectivelyVisible }
  isPrimaryTaskbarVisible(): boolean { return this.isPrimaryTaskbarEffectivelyVisible() }
  isSystemTaskbarAutoHide(): boolean { return Boolean(this.nativeMirror.taskbarSnapshot?.autoHideActive) }
  getTaskbarStatus(): TaskbarStatus {
    return { supported: process.platform === 'win32' && this.isRustTransportActive(), mode: this.taskbarState.mode, taskbarHidden: this.taskbarState.taskbarHiddenByUs, autoHideActive: this.taskbarState.mode === 'autohide' || this.isSystemTaskbarAutoHide(), message: this.taskbarState.message }
  }
  private broadcastTaskbarStatus(): void { this.ownerCtx.gateway.broadcast('os:taskbar-status', this.getTaskbarStatus()) }
  applyTaskbarMode(mode: TaskbarMode, _displayBounds?: SimpleRect, _scaleFactor?: number, _topReservedDip = 40): TaskbarStatus {
    const already = this.taskbarState.mode === mode && (mode !== 'immersive' || this.taskbarState.taskbarHiddenByUs)
    this.taskbarState.mode = mode; this.taskbarState.taskbarHiddenByUs = mode === 'immersive'
    if (mode === 'autohide') this.taskbarState.autoHideChangedByUs = true
    else if (mode === 'native') this.taskbarState.autoHideChangedByUs = false
    if (this.isRustTransportActive() && this.canMutateOs() && !already) {
      this.taskbarDirty = true
      this.nativeTransport!.fire('taskbar.applyMode', { mode })
    }
    this.taskbarState.message = mode === 'immersive' ? 'rust-native · 已提交透明穿透底栏保活' : mode === 'autohide' ? 'rust-native · 已提交底栏自动隐藏' : 'rust-native · 已提交恢复原生底栏'
    this.broadcastTaskbarStatus()
    return this.getTaskbarStatus()
  }
  rehideTaskbarsIfImmersive(): boolean {
    if (this.taskbarState.mode !== 'immersive' || !this.isRustTransportActive() || !this.canMutateOs()) return false
    this.nativeTransport!.fire('taskbar.rehideIfImmersive', {}); return true
  }
  restoreTaskbarOnExit(): boolean {
    const journal = this.readPersistedTaskbarTakeover()
    if (!this.taskbarState.taskbarHiddenByUs && !this.taskbarState.autoHideChangedByUs && !this.taskbarDirty && !journal) return false
    if (this.isRustTransportActive() && this.canMutateOs()) this.nativeTransport!.fire('taskbar.restore', {})
    clearTaskbarTakeoverLedger(this.ownerCtx.hostDeps.userdataDir)
    this.taskbarDirty = false
    this.taskbarState = { mode: 'native', taskbarHiddenByUs: false, autoHideChangedByUs: false, prevAutoHideState: 0, message: '已恢复 Windows 原生底栏' }
    this.broadcastTaskbarStatus(); return true
  }
  toggleTrayOverflow(): { ok: boolean; supported: boolean; via?: 'native-hook' | 'win32-classic' | 'powershell-uia'; message?: string } {
    if (this.isRustTransportActive() && this.canMutateOs()) { this.nativeTransport!.fire('hook.toggleTrayOverflow', {}); return { ok: true, supported: true, via: 'native-hook' } }
    return { ok: false, supported: process.platform === 'win32', message: 'Rust 原生底座未连接' }
  }
  async listSystemTrayItems(opts?: { ownTrayIconDataUrl?: string; trayBackend?: TrayBackendMode }): Promise<SystemTrayListResult> {
    const mode = opts?.trayBackend ?? (await this.ownerCtx.get('configPatch')?.getMerged())?.trayBackend ?? 'proxy'
    return listSystemTrayItemsViaBridge({ trayBackend: mode, repoRoot: this.ownerCtx.hostDeps.repoRoot, transport: this.nativeTransport, mirrorTrayIcons: this.nativeMirror.trayIcons, ownTrayIconDataUrl: opts?.ownTrayIconDataUrl })
  }
  invokeSystemTrayItem(req: SystemTrayActionRequest): Promise<{ ok: boolean; error?: string }> {
    return invokeSystemTrayItemViaBridge({ req, repoRoot: this.ownerCtx.hostDeps.repoRoot, transport: this.nativeTransport, canMutateOs: this.canMutateOs(), popUpOwnTrayMenu: this.ownerCtx.hostDeps.popUpOwnTrayMenu })
  }
  openSystemTrayContextMenu(req: SystemTrayActionRequest): Promise<{ ok: boolean; error?: string }> {
    return openSystemTrayContextMenuViaBridge({ req, repoRoot: this.ownerCtx.hostDeps.repoRoot, transport: this.nativeTransport, canMutateOs: this.canMutateOs(), popUpOwnTrayMenu: this.ownerCtx.hostDeps.popUpOwnTrayMenu })
  }
  reportTrayItemRects(rects: SystemTrayItemRectReport[], fallbackRectPx?: SimpleRect): boolean {
    return reportTrayItemRectsViaBridge({ transport: this.nativeTransport, canMutateOs: this.canMutateOs(), rects, fallbackRectPx })
  }
  setTrayBackend(mode: TrayBackendMode): boolean {
    this.trayBackendMode = mode
    if (!this.isRustTransportActive() || !this.canMutateOs()) return false
    this.nativeTransport!.fire('tray.setEnabled', { enabled: mode === 'proxy' }); return true
  }
  setOsdTakeoverEnabled(enabled: boolean): boolean {
    this.osdTakeoverEnabled = Boolean(enabled)
    if (!this.isRustTransportActive() || !this.canMutateOs()) return false
    this.nativeTransport!.fire('osd.configure', { enabled: this.osdTakeoverEnabled }); return true
  }

  getShowDesktopState(): ShowDesktopState { return { active: this.showDesktopState.active, minimizedCount: this.showDesktopState.minimizedHwnds.length } }
  getShowDesktopTransition() {
    const scope = this.showDesktopState.scope
    const base: { active: boolean; minimizedHwnds: string[]; restoredHwnds: string[]; scope: ShowDesktopScope; displayId?: string } = {
      active: this.showDesktopState.active, minimizedHwnds: [...this.showDesktopState.minimizedHwnds], restoredHwnds: [...this.showDesktopState.lastRestoredHwnds], scope,
    }
    if (scope !== 'active-monitor') Object.defineProperty(base, 'scope', { value: scope, enumerable: false, configurable: true, writable: true })
    else if (this.showDesktopState.displayId) base.displayId = this.showDesktopState.displayId
    return base
  }
  getMruOrder(): string[] { return [...this.mruState.order] }
  toggleShowSuperagentDesktop(options?: { scope?: ShowDesktopScope; activeDisplayId?: string; excludeDisplayIds?: readonly string[]; excludeHwnds?: readonly string[] }): ShowDesktopState {
    const scope: ShowDesktopScope = options?.scope ?? 'all'
    const excluded = options?.excludeDisplayIds?.length ? new Set(options.excludeDisplayIds) : null
    const excludedHwnds = options?.excludeHwnds?.length ? new Set(options.excludeHwnds) : null
    this.showDesktopState.scope = scope
    this.showDesktopState.displayId = scope === 'active-monitor' ? (options?.activeDisplayId ?? null) : null
    const scoped = this.listOpenWindows().filter((w) => !excludedHwnds?.has(w.hwnd) && !(excluded && w.displayId && excluded.has(w.displayId)) && (scope !== 'active-monitor' || !options?.activeDisplayId || w.displayId === options.activeDisplayId))
    const plan = planShowDesktopToggle(scoped, this.showDesktopState.minimizedHwnds)
    if (plan.action === 'minimize') {
      const visibleSet = new Set(plan.hwnds)
      this.showDesktopState.savedMruOrder = [...plan.hwnds, ...this.mruState.order.filter((h) => !visibleSet.has(h))].slice(0, 64)
      this.showDesktopState.mruGuardUntil = Date.now() + 1500
      this.showDesktopState.minimizedHwnds = plan.hwnds; this.showDesktopState.prevForegroundHwnd = plan.prevForegroundHwnd ?? null
      this.showDesktopState.lastRestoredHwnds = []; this.showDesktopState.active = true
      if (this.isRustTransportActive() && this.canMutateOs()) this.nativeTransport!.fire('wm.showDesktopBatch', { minimizeHwnds: plan.hwnds, restoreHwnds: [] })
    } else if (plan.action === 'restore') {
      const prevFg = this.showDesktopState.prevForegroundHwnd
      if (this.showDesktopState.savedMruOrder) {
        const seen = new Set(this.showDesktopState.savedMruOrder)
        this.mruState.order = [...this.showDesktopState.savedMruOrder, ...this.mruState.order.filter((h) => !seen.has(h))].slice(0, 64)
      }
      this.showDesktopState.lastRestoredHwnds = [...plan.hwnds]
      this.showDesktopState.mruGuardUntil = Date.now() + 800
      for (const h of plan.hwnds) this.mruState.minimized.delete(h)
      this.showDesktopState.minimizedHwnds = []; this.showDesktopState.prevForegroundHwnd = null; this.showDesktopState.savedMruOrder = null; this.showDesktopState.active = false
      if (this.isRustTransportActive() && this.canMutateOs()) this.nativeTransport!.fire('wm.showDesktopBatch', { minimizeHwnds: [], restoreHwnds: plan.hwnds, focusHwnd: prevFg })
    } else { this.showDesktopState.lastRestoredHwnds = []; this.showDesktopState.active = true }
    const next = this.getShowDesktopState()
    this.ownerCtx.gateway.broadcast('os:show-desktop-changed', next)
    return next
  }

  async setWinDTakeoverEnabled(enabled: boolean): Promise<boolean> {
    this.hookFlags.winD = enabled; this.pushNativeHookConfig()
    await this.ownerCtx.get('configPatch')?.applyPatch((p) => { p.winDTakeover = enabled; return p }).catch(() => undefined)
    return enabled
  }
  setFloatingProcesses(names: string[]): void { this.floatingProcesses.clear(); for (const n of names) if (n?.trim()) this.floatingProcesses.add(n.trim().toLowerCase()); this.pushWmConfig() }
  setExternalEdgeDrawerHwnds(hwnds: ReadonlySet<string>): void { this.externalEdgeDrawerHwnds.clear(); for (const h of hwnds) if (h && h !== '0') this.externalEdgeDrawerHwnds.add(h); this.pushWmConfig() }
  isExternalEdgeDrawerHwnd(hwnd: string): boolean { return this.externalEdgeDrawerHwnds.has(hwnd) }
  getWindowHandleString(win: Electron.BrowserWindow | null): string | null { const h = this.readHwnd(win); return h !== 0n ? h.toString() : null }

  pinWindowToBottom(win: Electron.BrowserWindow, displayBounds?: SimpleRect, scaleFactor?: number, boundsPx?: SimpleRect): DesktopAttachStatus {
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); win.setAlwaysOnTop(false)
      return this.setLocalAttachStatus({ supported: true, attached: true, mode: 'bottom-lock', message: '已锁定至 macOS 底层桌面模式' })
    }
    const hwnd = this.readHwnd(win)
    if (hwnd !== 0n) this.managedDesktopHwnds.add(hwnd)
    if (this.isRustTransportActive() && this.canMutateOs() && hwnd !== 0n) {
      const sf = scaleFactor && scaleFactor > 0 ? scaleFactor : 1
      const target = boundsPx ?? (displayBounds ? { x: Math.round(displayBounds.x * sf), y: Math.round(displayBounds.y * sf), w: Math.round(displayBounds.w * sf), h: Math.round(displayBounds.h * sf) } : undefined)
      this.nativeTransport!.fire('wm.pinToBottom', { hwnd: hwnd.toString(), boundsPx: target }, { layoutEpoch: this.nextEpoch() })
    }
    return this.setLocalAttachStatus({ supported: true, attached: true, mode: 'bottom-lock', message: '已锁定至桌面底层 (高于 WorkerW/Progman)' })
  }
  clampWindowPosToBottom(lParam: Buffer | null | undefined, options?: { preventActivate?: boolean; hwnd?: bigint }): boolean {
    if (process.platform !== 'win32' || !lParam || !this.canMutateOs()) return false
    const shim = this.getShim()
    if (!shim) return false
    try { return shim.clampWindowPosToBottom(lParam, Boolean(options?.preventActivate), options?.hwnd ?? 0n, packHwndArrayBuffer(this.managedDesktopHwnds)) } catch { return false }
  }
  setWindowNoActivate(win: Electron.BrowserWindow, noActivate: boolean): boolean {
    if (!this.isRustTransportActive() || !this.canMutateOs()) return false
    const h = this.readHwnd(win); if (h === 0n) return false
    this.nativeTransport!.fire('wm.setNoActivate', { hwnd: h.toString(), noActivate }); return true
  }
  nudgeOverlappingWindowsBelow(topPx: number, displayId?: string): number {
    if (!this.isRustTransportActive() || !this.canMutateOs()) return 0
    this.nativeTransport!.fire('wm.nudgeBelow', { topPx, displayId }, { layoutEpoch: this.nextEpoch() }); return 1
  }
  applyWindowRectsBatch(placements: Array<{ hwnd: string; rect: SimpleRect }>): { applied: string[]; failed: string[] } {
    if (!this.isRustTransportActive() || !this.canMutateOs() || placements.length === 0) return { applied: [], failed: [] }
    this.nativeTransport!.fire('wm.applyRectsBatch', { placements }, { layoutEpoch: this.nextEpoch() })
    return { applied: placements.map((p) => p.hwnd), failed: [] }
  }
  applyWindowStackBatch(orderedPlacements: Array<{ hwnd: string; rect: SimpleRect }>, insertAfterHwnd?: string | null): { applied: string[]; failed: string[] } {
    if (!this.isRustTransportActive() || !this.canMutateOs() || orderedPlacements.length === 0) return { applied: [], failed: [] }
    this.nativeTransport!.fire('wm.applyStackBatch', { placements: orderedPlacements, insertAfterHwnd: insertAfterHwnd ?? null }, { layoutEpoch: this.nextEpoch() })
    return { applied: orderedPlacements.map((p) => p.hwnd), failed: [] }
  }
  raiseWindowNonTopmost(win: Electron.BrowserWindow, rectPx?: SimpleRect): boolean {
    if (!this.isRustTransportActive() || !this.canMutateOs() || win.isDestroyed()) return false
    this.nativeTransport!.fire('wm.raiseNonTopmost', { hwnd: this.readHwnd(win).toString(), rectPx }); return true
  }
  raiseWindowTopmost(win: Electron.BrowserWindow, rectPx?: SimpleRect): boolean {
    if (!this.isRustTransportActive() || !this.canMutateOs() || win.isDestroyed()) return false
    this.nativeTransport!.fire('wm.raiseTopmost', { hwnd: this.readHwnd(win).toString(), rectPx }); return true
  }
  disableDwmTransitions(win: Electron.BrowserWindow): boolean {
    const shim = this.getShim(); if (!shim || !this.canMutateOs() || win.isDestroyed()) return false
    try { return shim.disableDwmTransitions(this.readHwnd(win)) } catch { return false }
  }
  applyWin11RoundedCardChrome(win: Electron.BrowserWindow, focused: boolean): void {
    const shim = this.getShim(); if (!shim || !this.canMutateOs() || win.isDestroyed()) return
    try { shim.applyWin11RoundedCardChrome(this.readHwnd(win), focused) } catch { /* ignore */ }
  }
  registerDwmThumbnail(dest: Electron.BrowserWindow | string, sourceHwndStr: string): string | null {
    const shim = this.getShim(); if (!shim || !this.canMutateOs()) return null
    try {
      const d = typeof dest === 'string' ? BigInt(dest) : this.readHwnd(dest)
      const s = BigInt(sourceHwndStr)
      if (d === 0n || s === 0n) return null
      const id = shim.registerDwmThumbnail(d, s)
      return id && id !== 0n ? id.toString() : null
    } catch { return null }
  }
  updateDwmThumbnail(thumbnailIdStr: string, destRectPx: SimpleRect, options?: { opacity?: number; visible?: boolean; sourceClientAreaOnly?: boolean; fitAspect?: boolean }): boolean {
    const shim = this.getShim(); if (!shim || !this.canMutateOs() || !thumbnailIdStr) return false
    try {
      const tid = BigInt(thumbnailIdStr)
      let t: SimpleRect = { x: Math.round(destRectPx.x), y: Math.round(destRectPx.y), w: Math.max(1, Math.round(destRectPx.w)), h: Math.max(1, Math.round(destRectPx.h)) }
      if (options?.fitAspect !== false) {
        const src = shim.queryDwmThumbnailSourceSize(tid)
        if (src && src.w > 0 && src.h > 0) t = computeAspectFitRectPx(t, src)
      }
      return shim.updateDwmThumbnail(tid, t.x, t.y, t.x + t.w, t.y + t.h, Math.max(0, Math.min(255, Math.round(options?.opacity ?? 255))), options?.visible !== false, Boolean(options?.sourceClientAreaOnly))
    } catch { return false }
  }
  unregisterDwmThumbnail(thumbnailIdStr: string): boolean {
    const shim = this.getShim(); if (!shim || !this.canMutateOs() || !thumbnailIdStr) return false
    try { return shim.unregisterDwmThumbnail(BigInt(thumbnailIdStr)) } catch { return false }
  }
  parkWindowOffscreen(hwndStr: string, sizePx: { w: number; h: number }): boolean {
    if (!this.isRustTransportActive() || !this.canMutateOs() || !hwndStr) return false
    this.nativeTransport!.fire('wm.parkOffscreen', { hwnd: hwndStr, w: sizePx.w, h: sizePx.h }); return true
  }

  isDisplayCoveredByFullscreenWindow(displayBoundsPx: SimpleRect): boolean {
    if (this.nativeMirror.isDisplayCoveredByFullscreen(displayBoundsPx)) return true
    for (const d of this.displaySnapshotState.displays) {
      if (Math.abs(d.boundsPx.x - displayBoundsPx.x) <= 4 && Math.abs(d.boundsPx.y - displayBoundsPx.y) <= 4 && Math.abs(d.boundsPx.w - displayBoundsPx.w) <= 4 && Math.abs(d.boundsPx.h - displayBoundsPx.h) <= 4) {
        if (this.nativeMirror.fullscreenByDisplay.get(d.id)) return true
      }
    }
    return false
  }
  resolveRootOwnerHwnd(hwnd: bigint): bigint {
    const m = this.nativeMirror.focusedExternalTarget
    if (m && m.hwnd === hwnd.toString() && m.rootOwnerHwnd) { try { return BigInt(m.rootOwnerHwnd) } catch { return hwnd } }
    return hwnd
  }
  recordWindowForeground(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.mruState.minimized.delete(hwndStr)
    if (Date.now() < this.showDesktopState.mruGuardUntil && (this.showDesktopState.lastRestoredHwnds.includes(hwndStr) || this.showDesktopState.minimizedHwnds.includes(hwndStr))) return
    const i = this.mruState.order.indexOf(hwndStr)
    if (i === 0) return
    if (i > 0) this.mruState.order.splice(i, 1)
    this.mruState.order.unshift(hwndStr)
    if (this.mruState.order.length > 64) this.mruState.order.length = 64
  }
  demoteWindowInMru(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    const i = this.mruState.order.indexOf(hwndStr)
    if (i >= 0) this.mruState.order.splice(i, 1)
    this.mruState.order.push(hwndStr)
    if (this.mruState.order.length > 64) this.mruState.order.splice(0, this.mruState.order.length - 64)
  }
  recordWindowMinimized(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.mruState.minimized.add(hwndStr)
    if (Date.now() < this.showDesktopState.mruGuardUntil && this.showDesktopState.minimizedHwnds.includes(hwndStr)) return
    const i = this.mruState.order.indexOf(hwndStr)
    if (i >= 0) { this.mruState.order.splice(i, 1); this.mruState.order.push(hwndStr) }
  }
  recordWindowRestored(hwndStr: string): void { if (hwndStr && hwndStr !== '0') this.mruState.minimized.delete(hwndStr) }
  recordWindowDestroyed(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.externalEdgeDrawerHwnds.delete(hwndStr); this.mruState.minimized.delete(hwndStr)
    const i = this.mruState.order.indexOf(hwndStr); if (i >= 0) this.mruState.order.splice(i, 1)
  }
  scanTopmostBand(trackedShellHwnds?: ReadonlySet<string>): TopmostBandScanResult {
    const entry = this.nativeMirror.topmostBandSnapshot[0] as { externalWindows?: TopmostExternalWindowInfo[]; shellZByHwnd?: Record<string, number> } | undefined
    const shellZByHwnd = new Map<string, number>()
    if (entry?.shellZByHwnd) for (const [k, v] of Object.entries(entry.shellZByHwnd)) if (!trackedShellHwnds || trackedShellHwnds.has(k)) shellZByHwnd.set(k, v)
    return { externalWindows: entry?.externalWindows ? entry.externalWindows.map((w) => ({ ...w, boundsPx: { ...w.boundsPx } })) : [], shellZByHwnd }
  }
  placeExternalWindowAfter(hwndStr: string, insertAfterHwndStr: string): boolean {
    if (!this.isRustTransportActive() || !this.canMutateOs() || !hwndStr || !insertAfterHwndStr) return false
    this.nativeTransport!.fire('wm.placeAfter', { hwnd: hwndStr, insertAfterHwnd: insertAfterHwndStr }, { layoutEpoch: this.nextEpoch() }); return true
  }
  isExternalWindowAlive(hwndStr: string): boolean {
    return Boolean(hwndStr && this.nativeMirror.windowsSnapshot.some((w) => w.hwnd === hwndStr && !w.isMinimized && !w.isSuperagent))
  }
  listOpenWindows(options?: { includeSuperagent?: boolean }): OsWindowInfo[] {
    const src = options?.includeSuperagent ? this.nativeMirror.windowsSnapshot : this.nativeMirror.windowsSnapshot.filter((w) => !w.isSuperagent)
    return sortWindowsByMru(src.map((w) => ({ ...w, bounds: { ...w.bounds }, ...(w.exePath && this.iconCache.get(w.exePath) ? { iconDataUrl: this.iconCache.get(w.exePath) ?? undefined } : {}) })), this.mruState.order)
  }
  listOpenWindowsFast(): OsWindowInfo[] { return this.listOpenWindows() }
  async hydrateWindowIcons(wins: OsWindowInfo[]): Promise<boolean> {
    const missing = Array.from(new Set(wins.map((w) => w.exePath).filter((p): p is string => Boolean(p && !this.iconCache.has(p)))))
    if (missing.length === 0) return false
    const map = await this.getAppIcons(missing)
    let updated = false
    for (const w of wins) if (w.exePath && map[w.exePath]) { w.iconDataUrl = map[w.exePath]; updated = true }
    return updated
  }
  async listOpenWindowsEnriched(): Promise<OsWindowInfo[]> { const wins = this.listOpenWindowsFast(); await this.hydrateWindowIcons(wins); return wins }
  getFocusedWindowFrame() { return this.nativeMirror.focusedWindowFrame ? { ...this.nativeMirror.focusedWindowFrame, rectPx: { ...this.nativeMirror.focusedWindowFrame.rectPx } } : null }
  getForegroundHwnd(): string | null { return this.nativeMirror.foregroundHwnd }
  resolveWindowRuleTarget(hwndStr: string): WindowRuleTargetInfo | null {
    const w = this.nativeMirror.windowsSnapshot.find((x) => x.hwnd === hwndStr)
    if (!w) return null
    return { hwnd: w.hwnd, ...(w.pid ? { pid: w.pid } : {}), ...(w.processName ? { processName: w.processName } : {}), ...(w.windowClass ? { windowClass: w.windowClass } : {}), ...(w.title ? { title: w.title } : {}), ...(w.displayId ? { displayId: w.displayId } : {}) }
  }
  getWindowDisplayIdByHwnd(hwndStr: string, options?: { requireForeground?: boolean }): string | null {
    if (options?.requireForeground && this.nativeMirror.foregroundHwnd !== hwndStr) return null
    return this.nativeMirror.windowsSnapshot.find((w) => w.hwnd === hwndStr)?.displayId ?? (this.nativeMirror.focusedExternalTarget?.hwnd === hwndStr ? (this.nativeMirror.focusedExternalTarget.displayId ?? null) : null)
  }
  getFocusedWindowDisplayId(): string | null {
    return this.nativeMirror.focusedExternalTarget?.displayId ?? this.nativeMirror.focusedWindowFrame?.displayId ?? this.nativeMirror.windowsSnapshot.find((w) => w.isForeground)?.displayId ?? null
  }
  getFocusedExternalWindowTarget() { return this.nativeMirror.focusedExternalTarget ? { ...this.nativeMirror.focusedExternalTarget } : null }
  getMostRecentAliveExternalHwnd(): string | null {
    for (const h of this.mruState.order) if (!this.mruState.minimized.has(h) && this.isExternalWindowAlive(h)) return h
    return this.listOpenWindowsFast().find((w) => !w.isMinimized && !w.isSuperagent)?.hwnd ?? null
  }
  focusWindow(h: string): boolean { if (!this.isRustTransportActive() || !this.canMutateOs() || !h) return false; this.nativeTransport!.fire('wm.focus', { hwnd: h }); this.recordWindowForeground(h); return true }
  closeWindow(h: string): boolean { if (!this.isRustTransportActive() || !this.canMutateOs() || !h) return false; this.nativeTransport!.fire('wm.close', { hwnd: h }); return true }
  minimizeWindow(h: string): boolean { if (!this.isRustTransportActive() || !this.canMutateOs() || !h) return false; this.nativeTransport!.fire('wm.minimize', { hwnd: h }); this.recordWindowMinimized(h); return true }
  maximizeWindow(h: string): boolean { if (!this.isRustTransportActive() || !this.canMutateOs() || !h) return false; this.nativeTransport!.fire('wm.maximize', { hwnd: h }); return true }
  restoreWindow(h: string): boolean { if (!this.isRustTransportActive() || !this.canMutateOs() || !h) return false; this.nativeTransport!.fire('wm.restore', { hwnd: h }); this.recordWindowRestored(h); return true }
  moveWindow(h: string, rect: SimpleRect): boolean { if (!this.isRustTransportActive() || !this.canMutateOs() || !h) return false; this.nativeTransport!.fire('wm.move', { hwnd: h, rect }, { layoutEpoch: this.nextEpoch() }); return true }
  isWindowMaximized(h: string): boolean { return Boolean(this.nativeMirror.windowsSnapshot.find((w) => w.hwnd === h)?.isMaximized) }

  getAltTabHookStatus(): AltTabHookStatus { return { supported: process.platform === 'win32', running: this.isRustTransportActive(), enabled: this.hookFlags.altTab, message: this.hookMessage } }
  setOverlayClickCatcher(overlayHwnd: string | null, keepHwnds: string[] = []): void { this.overlayClickCatcher = overlayHwnd ? { overlayHwnd, keepHwnds: [...keepHwnds] } : null; this.sendOverlayClickCatcher() }
  isWinEHotkeysEnabled() { return this.hookFlags.winE }
  setWinEHotkeysEnabled(e: boolean) { this.hookFlags.winE = Boolean(e); this.pushNativeHookConfig() }
  isWinSHotkeysEnabled() { return this.hookFlags.winS }
  setWinSHotkeysEnabled(e: boolean) { this.hookFlags.winS = Boolean(e); this.pushNativeHookConfig() }
  isWinWHotkeysEnabled() { return this.hookFlags.winW }
  setWinWHotkeysEnabled(e: boolean) { this.hookFlags.winW = Boolean(e); this.pushNativeHookConfig() }
  isWinQHotkeysEnabled() { return this.hookFlags.winQ }
  setWinQHotkeysEnabled(e: boolean) { this.hookFlags.winQ = Boolean(e); this.pushNativeHookConfig() }
  isTilingWinHotkeysEnabled() { return this.hookFlags.tilingWin }
  setTilingWinHotkeysEnabled(e: boolean) { this.hookFlags.tilingWin = Boolean(e); this.pushNativeHookConfig() }
  isWinArrowHotkeysEnabled() { return this.hookFlags.winArrow }
  setWinArrowHotkeysEnabled(e: boolean) { this.hookFlags.winArrow = Boolean(e); this.pushNativeHookConfig() }
  startAltTabHook(_bin: string, onEvent: (ev: AltTabHookEvent) => void, o?: { pauseAltTab?: boolean; pauseWinD?: boolean; enableTilingWin?: boolean; enableWinArrow?: boolean; enableWinE?: boolean; enableWinS?: boolean; enableWinW?: boolean; enableWinQ?: boolean }): AltTabHookStatus {
    this.hookOnEvent = onEvent; this.hookFlags.altTab = !o?.pauseAltTab; this.hookFlags.winD = !o?.pauseWinD
    if (o?.enableWinE !== undefined) this.hookFlags.winE = Boolean(o.enableWinE)
    if (o?.enableWinS !== undefined) this.hookFlags.winS = Boolean(o.enableWinS)
    if (o?.enableWinW !== undefined) this.hookFlags.winW = Boolean(o.enableWinW)
    if (o?.enableWinQ !== undefined) this.hookFlags.winQ = Boolean(o.enableWinQ)
    if (o?.enableTilingWin !== undefined) this.hookFlags.tilingWin = Boolean(o.enableTilingWin)
    if (o?.enableWinArrow !== undefined) this.hookFlags.winArrow = Boolean(o.enableWinArrow)
    this.pushNativeHookConfig(); this.sendOverlayClickCatcher()
    this.hookMessage = this.isRustTransportActive() ? (this.hookFlags.altTab ? 'rust-native · 已接管 Alt+Tab 窗口切换' : 'rust-native · Alt+Tab 钩子已暂停') : 'Rust 原生底座未连接'
    this.ownerCtx.gateway.broadcast('os:alt-tab-status', this.getAltTabHookStatus())
    return this.getAltTabHookStatus()
  }
  stopAltTabHook(): void { this.hookFlags.altTab = false; this.hookOnEvent = null; if (this.isRustTransportActive()) this.pushNativeHookConfig() }
  resetAltTabHookSession(): void { if (this.isRustTransportActive()) this.nativeTransport!.fire('hook.resetAltTab', {}) }
  async setAltTabHookEnabled(enabled: boolean): Promise<AltTabHookStatus> {
    this.hookFlags.altTab = Boolean(enabled); this.pushNativeHookConfig()
    await this.ownerCtx.get('configPatch')?.applyPatch((p) => { p.altTabTakeover = this.hookFlags.altTab; return p }).catch(() => undefined)
    this.ownerCtx.gateway.broadcast('os:alt-tab-status', this.getAltTabHookStatus())
    return this.getAltTabHookStatus()
  }

  scanApplications(): Promise<OsAppInfo[]> { return scanAppsViaBridge(this.appCache, this.iconCache, this.nativeTransport) }
  getAppIcons(targets: string[]): Promise<Record<string, string>> {
    return fetchAppIconsBatch({ targets, iconCache: this.iconCache, inFlightIcons: this.inFlightIcons, transport: this.nativeTransport, blobCollector: this.blobCollector, electronDeps: this.electronDeps, appCache: this.appCache.apps })
  }
  launchApp(target: string): Promise<boolean> { return launchOsApp(this.electronDeps, target) }
  openExternal(url: string): Promise<boolean> { return openOsExternal(this.electronDeps, url) }
  async openPath(targetPath: string): Promise<boolean> {
    if (!targetPath) return false
    if (this.electronDeps.shell && (await this.electronDeps.shell.openPath(targetPath)) === '') return true
    return this.launchApp(targetPath)
  }
  showItemInFolder(targetPath: string): boolean {
    if (!targetPath || !this.electronDeps.shell?.showItemInFolder) return false
    try { this.electronDeps.shell.showItemInFolder(targetPath); return true } catch { return false }
  }
  async trashItem(targetPath: string): Promise<boolean> {
    if (!targetPath || !this.electronDeps.shell?.trashItem) return false
    try { await this.electronDeps.shell.trashItem(targetPath); return true } catch { return false }
  }
  protected async tryExtractFileIcon(targetPath: string): Promise<string | null> {
    return (await this.getAppIcons([targetPath]))[targetPath] ?? null
  }
  async getFileIconDataUrl(targetPath: string): Promise<string | null> {
    if (!targetPath) return null
    const ext = path.extname(targetPath).toLowerCase()
    const key = !ext || PER_FILE_ICON_EXTS.has(ext) ? `file:${targetPath.toLowerCase()}` : `file-ext:${ext}`
    if (this.iconCache.has(key)) return this.iconCache.get(key) ?? null
    const url = await this.tryExtractFileIcon(targetPath)
    putLruIcon(this.iconCache, key, url); return url
  }
  listLogicalDrives(): Promise<ExplorerDriveInfo[]> { return listDrivesViaBridge(this.nativeTransport) }
  async searchFiles(query: string, limit = 10, searchBackend?: SearchBackendMode): Promise<OsFileInfo[]> {
    const mode = searchBackend ?? (await this.ownerCtx.get('configPatch')?.getMerged())?.searchBackend ?? 'auto'
    return searchFilesViaBridge({ query, limit, searchBackend: mode, repoRoot: this.ownerCtx.hostDeps.repoRoot, transport: this.nativeTransport, fileCache: this.fileCache })
  }
}
