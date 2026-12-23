import fs from 'node:fs'
import path from 'node:path'
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  WebContentsView,
  clipboard,
  globalShortcut,
  ipcMain,
  nativeImage,
  protocol,
  screen,
  shell,
  utilityProcess,
} from 'electron'
import { Context } from '@deepseek-ai/cordis'
import {
  THEME_PRESETS,
  computeFocusBorderOverlayLayout,
  type DesktopLayerMode,
  type DwindleConfig,
  type FocusBorderState,
  type HyprDirection,
  type LayoutMode,
  type PluginRect,
  type RecoverySnapshot,
  type SimpleRect,
  type SnapPreviewState,
  type SplitAxis,
  type TaskbarMode,
  type ThemeTokens,
} from '@superagent/shared'
import { registerBuiltinHostPlugins } from '@superagent/builtin-plugins/host'
import { IpcGatewayService } from './services/ipc-gateway'
import { ConfigPatchService } from './services/config-patch'
import { PluginProtocolService } from './services/protocol'
import { JitCompilerService } from './services/jit-compiler'
import { SandboxHostService } from './services/sandbox-host'
import { OSBridgeService } from './services/os-bridge'
import { WindowSwitcherController } from './services/window-switcher'
import { WindowLayoutManager } from './services/window-layout-manager'
import { InspectHostService } from './services/inspect-host'
import type { HostRuntimeDeps } from './types'

// Register custom `plugin://` scheme as privileged & CORS-enabled BEFORE app.whenReady()
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'plugin',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

const isSmokeTest = process.env.SUPERAGENT_SMOKE_TEST === '1'
const isLivenessTest = process.env.SUPERAGENT_LIVENESS_TEST === '1'
const repoRoot = path.resolve(__dirname, '..', '..')
const sharedRuntimeDir = path.join(repoRoot, 'out', 'shared-runtime')
const shellPreloadPath = path.join(repoRoot, 'out', 'preload', 'shell-preload.cjs')
const sandboxPreloadPath = path.join(repoRoot, 'out', 'preload', 'sandbox-preload.cjs')
const tier2WorkerPath = path.join(repoRoot, 'out', 'main', 'tier2-worker.js')
const nativeHookPath = path.join(repoRoot, 'out', 'native', 'sa-key-hook.exe')

function resolveUserdataDir(): string {
  if (process.env.SUPERAGENT_USERDATA_DIR) {
    return path.resolve(process.env.SUPERAGENT_USERDATA_DIR)
  }
  const devDir = path.join(repoRoot, 'userdata')
  if (fs.existsSync(devDir) || !app.isPackaged) {
    fs.mkdirSync(devDir, { recursive: true })
    return devDir
  }
  return path.join(app.getPath('userData'), 'userdata')
}

const TOPBAR_HEIGHT = 40
let lastPrimaryDisplayKey = ''

let desktopWindow: BrowserWindow | null = null
let topbarWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let recoveryWindow: BrowserWindow | null = null
let tray: Tray | null = null
let hostCtx: Context | null = null
let watchdogTimer: NodeJS.Timeout | null = null
let pinDesktopTimer: NodeJS.Timeout | null = null
let enforceTopbarTimer: NodeJS.Timeout | null = null
let topbarSyncTimer: NodeJS.Timeout | null = null
let taskbarResyncTimer: NodeJS.Timeout | null = null
let heartbeatReceived = false
let panicActive = false
let currentTheme: ThemeTokens = THEME_PRESETS['glass-dark']
let occupiedRects: Array<{ id: string; rect: PluginRect }> = []
let lastRecoverySnapshot: RecoverySnapshot | null = null
let overlayInteractive = false
let activeOverlayView: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null = null
let desktopLayerMode: DesktopLayerMode = 'bottom-lock'
let taskbarMode: TaskbarMode = 'immersive'
let winDTakeover = true
let shutdownCleaned = false
let currentSnapActive = false
let currentFocusBorder: FocusBorderState = { active: false }
let focusBorderPollTimer: NodeJS.Timeout | null = null
let focusBorderSettleTimer: NodeJS.Timeout | null = null
let externalDragActive = false
let passiveOverlayVisible = false
let isQuitting = false
let switcherController: WindowSwitcherController | null = null
let layoutManager: WindowLayoutManager | null = null
let tilingHotkeyDisposers: Array<() => void> = []

function isValidLayoutMode(v: unknown): v is LayoutMode {
  return v === 'free' || v === 'tiling' || v === 'grid' || v === 'monocle'
}

function clearTilingHotkeys(osbOverride?: OSBridgeService): void {
  const osb = osbOverride ?? hostCtx?.get('osBridge')
  osb?.setTilingWinHotkeysEnabled(false)
  while (tilingHotkeyDisposers.length > 0) {
    const dispose = tilingHotkeyDisposers.pop()
    try {
      dispose?.()
    } catch {
      // ignore
    }
  }
}

function syncTilingHotkeys(mode: LayoutMode, osbOverride?: OSBridgeService): void {
  clearTilingHotkeys(osbOverride)
  if (mode !== 'tiling' || isSmokeTest || panicActive) return
  const osb = osbOverride ?? hostCtx?.get('osBridge')
  const wm = layoutManager
  if (!osb || !wm) return

  const bindings: Array<[string, () => void]> = [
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
    ['Alt+-', () => wm.resizeActive(-0.05)],
  ]
  if (process.platform === 'win32') {
    osb.setTilingWinHotkeysEnabled(true)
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
      ['Super+N', () => wm.minimizeActive()],
      ['Super+M', () => wm.toggleMaximizeActive()]
    )
  }
  for (const [accel, fn] of bindings) {
    tilingHotkeyDisposers.push(osb.registerHotkey(accel, fn))
  }
}

function loadWindowUrl(win: BrowserWindow, role: 'desktop' | 'topbar' | 'overlay' | 'recovery'): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(`${devUrl}#${role}`)
  } else {
    void win.loadFile(path.join(repoRoot, 'out', 'renderer', 'index.html'), { hash: role })
  }
}

function getAllWindows(): BrowserWindow[] {
  return [desktopWindow, topbarWindow, overlayWindow, recoveryWindow].filter(
    (w): w is BrowserWindow => Boolean(w && !w.isDestroyed())
  )
}

function clearWindowGuardTimers(): void {
  if (pinDesktopTimer) {
    clearTimeout(pinDesktopTimer)
    pinDesktopTimer = null
  }
  if (enforceTopbarTimer) {
    clearTimeout(enforceTopbarTimer)
    enforceTopbarTimer = null
  }
  if (topbarSyncTimer) {
    clearTimeout(topbarSyncTimer)
    topbarSyncTimer = null
  }
  if (taskbarResyncTimer) {
    clearTimeout(taskbarResyncTimer)
    taskbarResyncTimer = null
  }
}

function schedulePinDesktopBottom(delayMs = 30): void {
  if (pinDesktopTimer) clearTimeout(pinDesktopTimer)
  pinDesktopTimer = setTimeout(() => {
    pinDesktopTimer = null
    if (isSmokeTest || panicActive || desktopLayerMode !== 'bottom-lock') return
    pinDesktopBottom()
  }, delayMs)
}

function scheduleEnforceTopbar(delayMs = 50): void {
  if (enforceTopbarTimer) clearTimeout(enforceTopbarTimer)
  enforceTopbarTimer = setTimeout(() => {
    enforceTopbarTimer = null
    if (isSmokeTest || panicActive || !topbarWindow || topbarWindow.isDestroyed()) return
    hostCtx?.get('osBridge')?.enforceTopAppBarBounds(topbarWindow)
  }, delayMs)
}

function pinDesktopBottom(): void {
  if (!desktopWindow || desktopWindow.isDestroyed()) return
  const d = screen.getPrimaryDisplay()
  const rect = { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height }
  hostCtx?.get('osBridge')?.pinWindowToBottom(desktopWindow, rect, d.scaleFactor || 1)
}

function createDesktopWindow(): BrowserWindow {
  const { bounds } = screen.getPrimaryDisplay()
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    transparent: false,
    backgroundColor: '#0b1120',
    show: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    skipTaskbar: true,
    hasShadow: false,
    title: 'superagent Desktop',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !isSmokeTest,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  win.setBounds(bounds)

  // Defer Win32 SetWindowPos outside Chromium's synchronous WndProc to prevent uxtheme.dll stack re-entrancy
  const keepBottom = () => {
    if (isSmokeTest || panicActive || win.isDestroyed()) return
    if (desktopLayerMode === 'bottom-lock') {
      schedulePinDesktopBottom(30)
    }
  }

  if (!isSmokeTest) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      win.showInactive()
      keepBottom()
    })
    win.on('focus', keepBottom)
    win.on('show', keepBottom)
    win.on('restore', keepBottom)
    win.on('move', keepBottom)
    win.on('resize', keepBottom)
  }

  win.on('closed', () => {
    desktopWindow = null
  })
  if (isSmokeTest) {
    win.webContents.on('console-message', (ev) => {
      if (ev.level === 'error' || ev.level === 'warning') {
        console.log(`[renderer:${ev.level}] ${ev.message} (${ev.sourceId}:${ev.lineNumber})`)
      }
    })
  }
  loadWindowUrl(win, 'desktop')
  return win
}

function syncTopbarAppBar(win: BrowserWindow, nudge = false): void {
  if (isSmokeTest || panicActive || win.isDestroyed()) return
  const d = screen.getPrimaryDisplay()
  const sf = d.scaleFactor || 1
  const rect = { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height }
  const osb = hostCtx?.get('osBridge')
  if (osb && process.platform === 'win32') {
    osb.registerTopAppBar(win, rect, sf, TOPBAR_HEIGHT)
    if (desktopLayerMode === 'bottom-lock') {
      pinDesktopBottom()
    }
    if (nudge) {
      const topPx = Math.round((d.bounds.y + TOPBAR_HEIGHT) * sf)
      osb.nudgeOverlappingWindowsBelow(topPx)
    }
  } else {
    win.setBounds({ x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: TOPBAR_HEIGHT })
  }
}

function createTopbarWindow(): BrowserWindow {
  const { bounds } = screen.getPrimaryDisplay()
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: TOPBAR_HEIGHT,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: true,
    autoHideMenuBar: true,
    skipTaskbar: true,
    resizable: true,
    movable: false,
    focusable: true,
    show: false,
    hasShadow: false,
    title: 'superagent TopBar',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !isSmokeTest,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  win.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: TOPBAR_HEIGHT })
  win.setAlwaysOnTop(true, 'screen-saver')
  if (!isSmokeTest) {
    win.once('ready-to-show', () => {
      if (!win.isDestroyed() && !panicActive) {
        // Show FIRST and let ShowWindow unwind before registering AppBar & SetWindowPos
        win.showInactive()
        if (topbarSyncTimer) clearTimeout(topbarSyncTimer)
        topbarSyncTimer = setTimeout(() => {
          topbarSyncTimer = null
          if (win.isDestroyed() || panicActive) return
          void (async () => {
            // Release Windows bottom taskbar FIRST (ABS_AUTOHIDE + SW_HIDE), then register top AppBar
            await applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false })
            if (win.isDestroyed() || panicActive) return
            const willApplyStartupLayout = Boolean(
              !isLivenessTest && layoutManager && layoutManager.getMode() !== 'free'
            )
            syncTopbarAppBar(win, !willApplyStartupLayout)
            scheduleEnforceTopbar(250)
            schedulePinDesktopBottom(250)
            if (willApplyStartupLayout && layoutManager) {
              layoutManager.relayout('startup')
            }
          })()
        }, 40)
      }
    })
    win.on('move', () => {
      if (!panicActive && !win.isDestroyed()) {
        scheduleEnforceTopbar(50)
      }
    })
    win.on('resize', () => {
      if (!panicActive && !win.isDestroyed()) {
        scheduleEnforceTopbar(50)
      }
    })
  }
  win.on('closed', () => {
    hostCtx?.get('osBridge')?.unregisterTopAppBar()
    topbarWindow = null
  })
  loadWindowUrl(win, 'topbar')
  return win
}

function createOverlayWindow(): BrowserWindow {
  const { bounds } = screen.getPrimaryDisplay()
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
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
    title: 'superagent Overlay',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !isSmokeTest,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true, { forward: true })
  win.on('move', () => {
    if (!panicActive && !isSmokeTest && !isLivenessTest) {
      refreshFocusBorder()
    }
  })
  win.on('resize', () => {
    if (!panicActive && !isSmokeTest && !isLivenessTest) {
      refreshFocusBorder()
    }
  })
  win.on('closed', () => {
    overlayWindow = null
  })
  loadWindowUrl(win, 'overlay')
  return win
}

function syncPassiveOverlayVisibility(): void {
  if (
    activeOverlayView ||
    !overlayWindow ||
    overlayWindow.isDestroyed() ||
    isSmokeTest ||
    isLivenessTest ||
    panicActive
  ) {
    return
  }
  const shouldShow = currentSnapActive || currentFocusBorder.active
  if (shouldShow && !passiveOverlayVisible) {
    passiveOverlayVisible = true
    overlayWindow.setIgnoreMouseEvents(true, { forward: false })
    overlayWindow.showInactive()
    scheduleFocusBorderSettle(20)
  } else if (!shouldShow && passiveOverlayVisible) {
    passiveOverlayVisible = false
    overlayWindow.hide()
  }
}

function getOverlayPhysicalBounds(osb: OSBridgeService): SimpleRect {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    const phys = osb.getPhysicalWindowRect(overlayWindow)
    if (phys && phys.w > 0 && phys.h > 0) return phys
  }
  const d = screen.getPrimaryDisplay()
  const sf = d.scaleFactor || 1
  return {
    x: Math.round(d.bounds.x * sf),
    y: Math.round(d.bounds.y * sf),
    w: Math.round(d.bounds.width * sf),
    h: Math.round(d.bounds.height * sf),
  }
}

function focusBorderEquals(a: FocusBorderState, b: FocusBorderState): boolean {
  if (a.active !== b.active) return false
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

function emitFocusBorder(next: FocusBorderState): void {
  if (focusBorderEquals(currentFocusBorder, next)) return
  currentFocusBorder = next
  hostCtx?.get('gateway')?.broadcast('focus:border', next)
  syncPassiveOverlayVisibility()
}

function refreshFocusBorder(osbOverride?: OSBridgeService): void {
  if (
    isSmokeTest ||
    isLivenessTest ||
    panicActive ||
    activeOverlayView ||
    currentSnapActive ||
    process.platform !== 'win32'
  ) {
    emitFocusBorder({ active: false })
    return
  }
  const osb = osbOverride ?? hostCtx?.get('osBridge')
  if (!osb) {
    emitFocusBorder({ active: false })
    return
  }
  const frame = osb.getFocusedWindowFrame()
  if (!frame) {
    emitFocusBorder({ active: false })
    return
  }
  const display = screen.getPrimaryDisplay()
  const sf = display.scaleFactor || 1
  const dispBounds = {
    x: display.bounds.x,
    y: display.bounds.y,
    w: display.bounds.width,
    h: display.bounds.height,
  }
  const overlayPx = getOverlayPhysicalBounds(osb)
  const layout = computeFocusBorderOverlayLayout(frame.rectPx, dispBounds, overlayPx, sf, TOPBAR_HEIGHT)
  if (!layout) {
    emitFocusBorder({ active: false })
    return
  }
  emitFocusBorder({
    active: true,
    hwnd: frame.hwnd,
    rect: layout.rect,
    topClipDip: layout.topClipDip,
    isMaximized: frame.isMaximized,
    dragging: externalDragActive,
  })
}

function scheduleFocusBorderSettle(delayMs = 70, osbOverride?: OSBridgeService): void {
  if (focusBorderSettleTimer) clearTimeout(focusBorderSettleTimer)
  focusBorderSettleTimer = setTimeout(() => {
    focusBorderSettleTimer = null
    refreshFocusBorder(osbOverride)
  }, delayMs)
}

function clearFocusBorderWatch(): void {
  if (focusBorderPollTimer) {
    clearInterval(focusBorderPollTimer)
    focusBorderPollTimer = null
  }
  if (focusBorderSettleTimer) {
    clearTimeout(focusBorderSettleTimer)
    focusBorderSettleTimer = null
  }
  externalDragActive = false
  currentFocusBorder = { active: false }
  passiveOverlayVisible = false
}

function startFocusBorderWatch(osbOverride?: OSBridgeService): void {
  if (process.platform !== 'win32' || isSmokeTest || isLivenessTest || panicActive) return
  if (focusBorderPollTimer) clearInterval(focusBorderPollTimer)
  focusBorderPollTimer = setInterval(() => {
    refreshFocusBorder(osbOverride)
  }, 200)
  focusBorderPollTimer.unref?.()
  refreshFocusBorder(osbOverride)
}

function setOverlayInteractive(interactive: boolean, shouldFocus = true): void {
  overlayInteractive = interactive
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  if (interactive) {
    passiveOverlayVisible = false
    overlayWindow.setIgnoreMouseEvents(false)
    if (!isSmokeTest) {
      if (shouldFocus) {
        overlayWindow.show()
        overlayWindow.focus()
        if (process.platform === 'win32') {
          const osb = hostCtx?.get('osBridge')
          const hwnd = osb?.getWindowHandleString(overlayWindow)
          if (hwnd) osb?.focusWindow(hwnd)
        }
      } else {
        overlayWindow.showInactive()
      }
    }
  } else {
    passiveOverlayVisible = false
    overlayWindow.setIgnoreMouseEvents(true, { forward: true })
    if (!isSmokeTest) {
      if (overlayWindow.isFocused()) {
        overlayWindow.blur()
      }
      overlayWindow.hide()
    }
  }
}

function applySnapOverlayVisibility(snap: SnapPreviewState): void {
  currentSnapActive = snap.active
  if (snap.active) {
    emitFocusBorder({ active: false })
  }
  syncPassiveOverlayVisibility()
}

function toggleOverlayView(
  view: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null,
  targetPluginId?: string,
  opts?: { focus?: boolean }
): void {
  if (panicActive) return
  activeOverlayView = view
  if (view === null) {
    setOverlayInteractive(false)
    syncPassiveOverlayVisibility()
    scheduleFocusBorderSettle(50)
    hostCtx?.get('gateway')?.broadcast('overlay:view', { view: null, targetPluginId })
    return
  }
  passiveOverlayVisible = false
  emitFocusBorder({ active: false })
  setOverlayInteractive(true, opts?.focus ?? true)
  hostCtx?.get('gateway')?.broadcast('overlay:view', { view, targetPluginId })
}

function openRecoveryWindow(snapshot?: RecoverySnapshot): void {
  if (snapshot) lastRecoverySnapshot = snapshot
  if (recoveryWindow && !recoveryWindow.isDestroyed()) {
    recoveryWindow.show()
    recoveryWindow.focus()
    hostCtx?.get('gateway')?.broadcast('recovery:snapshot', lastRecoverySnapshot)
    return
  }
  const win = new BrowserWindow({
    width: 720,
    height: 540,
    title: 'superagent Recovery',
    backgroundColor: '#0f172a',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !isSmokeTest,
    },
  })
  recoveryWindow = win
  win.on('closed', () => {
    recoveryWindow = null
  })
  loadWindowUrl(win, 'recovery')
}

function startHeartbeatWatchdog(reason: string): void {
  if (watchdogTimer) clearTimeout(watchdogTimer)
  heartbeatReceived = false
  const isDevInitialBoot = Boolean(process.env.ELECTRON_RENDERER_URL) && reason === 'initial boot'
  const timeoutMs = isDevInitialBoot ? 12000 : 3000
  watchdogTimer = setTimeout(() => {
    if (heartbeatReceived || isQuitting) return
    void handleWatchdogTimeout(reason)
  }, timeoutMs)
}

async function handleWatchdogTimeout(reason: string): Promise<void> {
  const cfg = hostCtx?.get('configPatch')
  const rolledBack = (await cfg?.rollbackLastPatch()) ?? false
  const plugins = hostCtx?.get('sandboxHost')?.listPlugins() ?? []
  const snapshot: RecoverySnapshot = {
    ts: Date.now(),
    reason: `启动看门狗超时 (3000ms 未收到 client-kernel:healthy): ${reason}`,
    rolledBack,
    failedPlugins: plugins
      .filter((p) => p.status === 'error' || p.status === 'circuit-broken')
      .map((p) => ({ id: p.manifest.id, name: p.manifest.name, status: p.status, error: p.lastError })),
  }
  console.error('[bootstrap] Watchdog triggered:', snapshot.reason, 'rolledBack=', rolledBack)
  if (isSmokeTest) {
    console.log(JSON.stringify({ smoke: 'FAILED', reason: snapshot.reason }))
    app.exit(1)
    return
  }
  openRecoveryWindow(snapshot)
}

/**
 * Hardware-level Panic Hatch registered directly in bootstrap outside the Cordis plugin tree.
 * Pressing Ctrl+Alt+Shift+Esc immediately halts sandboxes, detaches desktop hooks, and restores native desktop.
 */
function activatePanicHatch(): void {
  panicActive = true
  console.warn('[bootstrap] PANIC HATCH activated (Ctrl+Alt+Shift+Esc)')
  try {
    clearWindowGuardTimers()
    clearFocusBorderWatch()
    clearTilingHotkeys()
    hostCtx?.get('osBridge')?.unregisterTopAppBar()
    hostCtx?.get('osBridge')?.restoreTaskbarOnExit()
    hostCtx?.get('osBridge')?.stopAltTabHook()
    switcherController?.cancel()
    layoutManager?.dispose()
    hostCtx?.get('sandboxHost')?.terminateAllTier2()
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      hostCtx?.get('osBridge')?.detachFromDesktop(desktopWindow)
      desktopWindow.hide()
    }
    if (topbarWindow && !topbarWindow.isDestroyed()) {
      topbarWindow.hide()
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.setIgnoreMouseEvents(true, { forward: true })
      overlayWindow.hide()
    }
  } catch (err) {
    console.error('[bootstrap] Panic hatch cleanup error:', err)
  }
  openRecoveryWindow({
    ts: Date.now(),
    reason: '已触发紧急逃生舱热键 (Ctrl + Alt + Shift + Esc)，所有沙箱已冻结并退回原生系统桌面。',
    rolledBack: false,
    failedPlugins: (hostCtx?.get('sandboxHost')?.listPlugins() ?? [])
      .filter((p) => p.status === 'error' || p.status === 'circuit-broken')
      .map((p) => ({ id: p.manifest.id, name: p.manifest.name, status: p.status, error: p.lastError })),
  })
}

function performFullShutdownCleanup(): void {
  if (shutdownCleaned) return
  shutdownCleaned = true
  try {
    globalShortcut.unregisterAll()
    if (watchdogTimer) {
      clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
    clearWindowGuardTimers()
    clearFocusBorderWatch()
    clearTilingHotkeys()
    switcherController?.cancel()
    layoutManager?.dispose()
    const osb = hostCtx?.get('osBridge')
    osb?.unregisterTopAppBar()
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      osb?.detachFromDesktop(desktopWindow)
    }
    osb?.restoreTaskbarOnExit()
    osb?.stopAltTabHook()
    hostCtx?.get('sandboxHost')?.terminateAllTier2()
  } catch (err) {
    console.error('[bootstrap] Shutdown cleanup error:', err)
  }
}

function handleShowSuperagentDesktop() {
  if (panicActive) {
    return { active: false, minimizedCount: 0 }
  }
  switcherController?.cancel()
  toggleOverlayView(null)
  layoutManager?.suppressEventsFor(600)
  const state = hostCtx?.get('osBridge')?.toggleShowSuperagentDesktop() ?? { active: true, minimizedCount: 0 }
  if (state.active) {
    emitFocusBorder({ active: false })
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      desktopWindow.show()
      desktopWindow.focus()
      schedulePinDesktopBottom(30)
    }
    if (topbarWindow && !topbarWindow.isDestroyed() && !isSmokeTest) {
      topbarWindow.showInactive()
      scheduleEnforceTopbar(50)
    }
  } else {
    scheduleFocusBorderSettle(120)
  }
  return state
}

function exitPanicMode(): void {
  panicActive = false
  if (desktopWindow && !desktopWindow.isDestroyed()) {
    desktopWindow.showInactive()
    if (desktopLayerMode === 'bottom-lock') {
      pinDesktopBottom()
    }
  }
  if (topbarWindow && !topbarWindow.isDestroyed() && !isSmokeTest) {
    topbarWindow.showInactive()
    if (topbarSyncTimer) clearTimeout(topbarSyncTimer)
    topbarSyncTimer = setTimeout(() => {
      topbarSyncTimer = null
      if (!topbarWindow || topbarWindow.isDestroyed() || panicActive) return
      syncTopbarAppBar(topbarWindow, true)
      void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
        if (panicActive || !layoutManager) return
        syncTilingHotkeys(layoutManager.getMode())
        startFocusBorderWatch()
        if (!isLivenessTest && layoutManager.getMode() !== 'free') {
          layoutManager.relayout('exit-panic')
        }
      })
    }, 40)
  }
}

async function applyShellTaskbarMode(
  mode: TaskbarMode,
  opts: { persist: boolean; resyncTopbar: boolean }
) {
  taskbarMode = mode
  const cfg = hostCtx?.get('configPatch')
  if (opts.persist && cfg) {
    await cfg.applyPatch((p) => {
      p.taskbarMode = mode
      return p
    })
  }
  const osb = hostCtx?.get('osBridge')
  const d = screen.getPrimaryDisplay()
  const rect = { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height }
  const status = osb
    ? osb.applyTaskbarMode(mode, rect, d.scaleFactor || 1, TOPBAR_HEIGHT)
    : {
        supported: false,
        mode,
        taskbarHidden: false,
        autoHideActive: false,
        message: 'OSBridge 未就绪',
      }
  refreshTrayMenu()
  if (opts.resyncTopbar && !isSmokeTest && !panicActive) {
    if (taskbarResyncTimer) clearTimeout(taskbarResyncTimer)
    taskbarResyncTimer = setTimeout(() => {
      taskbarResyncTimer = null
      if (panicActive || !hostCtx) return
      const curOsb = hostCtx.get('osBridge')
      if (topbarWindow && !topbarWindow.isDestroyed()) {
        if (taskbarMode === 'native') {
          syncTopbarAppBar(topbarWindow, false)
        } else {
          curOsb?.enforceTopAppBarBounds(topbarWindow)
        }
      }
      if (desktopLayerMode === 'bottom-lock') {
        pinDesktopBottom()
      }
      layoutManager?.relayout('taskbar-mode')
    }, 180)
  }
  return status
}

function createHostDeps(): HostRuntimeDeps {
  return {
    userdataDir: resolveUserdataDir(),
    repoRoot,
    sharedRuntimeDir,
    tier2WorkerPath,
    sandboxPreloadPath,
    nativeHookPath,
    getDesktopWindow: () => desktopWindow,
    getTopbarWindow: () => topbarWindow,
    getOverlayWindow: () => overlayWindow,
    getAllWindows,
    toggleOverlayView,
    toggleEditMode: () => {
      hostCtx?.get('gateway')?.broadcast('shell:toggle-edit', {})
    },
    openRecovery: (snap) => openRecoveryWindow(snap),
    getRecoverySnapshot: () => lastRecoverySnapshot,
    rebootHost,
    exitPanicMode,
    getCurrentTheme: () => currentTheme,
    getOccupiedRects: () => occupiedRects,
  }
}

async function bootHostKernel(): Promise<Context> {
  const ctx = new Context()
  const deps = createHostDeps()
  ctx.provide('hostDeps', deps)

  // Core host Cordis services (ordered by dependency)
  const gateway = new IpcGatewayService(ctx, ipcMain)
  void gateway
  const configPatch = new ConfigPatchService(ctx)
  void configPatch
  const protocolSvc = new PluginProtocolService(ctx, protocol)
  void protocolSvc
  const jitCompiler = new JitCompilerService(ctx)
  void jitCompiler
  const sandboxHost = new SandboxHostService(ctx, {
    WebContentsView,
    utilityProcess,
    ipcMain,
    app,
  })
  void sandboxHost
  const osBridge = new OSBridgeService(ctx, {
    globalShortcut,
    clipboard,
    shell,
    app,
  })
  void osBridge
  const inspectHost = new InspectHostService(ctx)
  void inspectHost

  const switcher = new WindowSwitcherController({
    listWindows: () => osBridge.listOpenWindowsEnriched(),
    listWindowsSync: () => osBridge.listOpenWindowsFast(),
    hydrateIcons: (wins) => osBridge.hydrateWindowIcons(wins),
    focusWindow: (hwnd) => osBridge.focusWindow(hwnd),
    closeWindow: (hwnd) => osBridge.closeWindow(hwnd),
    setOverlayVisible: (visible, mode) =>
      toggleOverlayView(visible ? 'switcher' : null, undefined, { focus: mode !== 'alt-hold' }),
    emitState: (state) => gateway.broadcast('switcher:state', state),
    resetHookSession: () => osBridge.resetAltTabHookSession(),
    columns: 4,
    showDelayMs: 95,
  })
  switcherController = switcher

  const mergedInit = await configPatch.getMerged()
  desktopLayerMode = mergedInit.desktopLayerMode ?? 'bottom-lock'
  taskbarMode = mergedInit.taskbarMode ?? 'immersive'
  winDTakeover = mergedInit.winDTakeover ?? true
  osBridge.setFloatingProcesses(mergedInit.floatingProcesses ?? [])

  const wm = new WindowLayoutManager({
    listWindows: () => osBridge.listOpenWindows(),
    applyBatch: (placements) => osBridge.applyWindowRectsBatch(placements),
    focusWindow: (hwnd) => osBridge.focusWindow(hwnd),
    minimizeWindow: (hwnd) => osBridge.minimizeWindow(hwnd),
    maximizeWindow: (hwnd) => osBridge.maximizeWindow(hwnd),
    restoreWindow: (hwnd) => osBridge.restoreWindow(hwnd),
    isWindowMaximized: (hwnd) => osBridge.isWindowMaximized(hwnd),
    dwindleConfig: mergedInit.dwindle,
    getWorkArea: () => {
      // Return physical pixels so DeferWindowPos/SetWindowPos and GetCursorPos() match on high-DPI displays
      const { bounds, workArea } = screen.getPrimaryDisplay()
      const sf = screen.getPrimaryDisplay().scaleFactor || 1
      const effectiveTopDip = Math.max(workArea.y, bounds.y + TOPBAR_HEIGHT)
      const effectiveBottomDip =
        taskbarMode === 'immersive' ? bounds.y + bounds.height : workArea.y + workArea.height
      const xDip = taskbarMode === 'immersive' ? bounds.x : workArea.x
      const wDip = taskbarMode === 'immersive' ? bounds.width : workArea.width
      return {
        x: Math.round(xDip * sf),
        y: Math.round(effectiveTopDip * sf),
        w: Math.max(320, Math.round(wDip * sf)),
        h: Math.max(240, Math.round((effectiveBottomDip - effectiveTopDip) * sf)),
      }
    },
    emitState: (state) => {
      gateway.broadcast('wm:state', state)
      scheduleFocusBorderSettle(60, osBridge)
      refreshFocusBorder(osBridge)
    },
    emitSnapPreview: (snap) => {
      applySnapOverlayVisibility(snap)
      // Convert physical-pixel zones into overlayWindow's actual DIP viewport coordinates
      const sf = screen.getPrimaryDisplay().scaleFactor || 1
      const overlayPx = getOverlayPhysicalBounds(osBridge)
      const dipSnap: SnapPreviewState = {
        ...snap,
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
      gateway.broadcast('snap:preview', dipSnap)
    },
    pinDesktopToBottom: () => {
      if (desktopWindow && !desktopWindow.isDestroyed() && desktopLayerMode === 'bottom-lock' && !isSmokeTest) {
        pinDesktopBottom()
      }
    },
    getDesktopHwnd: () => osBridge.getWindowHandleString(desktopWindow),
    initialMode: isValidLayoutMode(mergedInit.windowLayoutMode) ? mergedInit.windowLayoutMode : 'free',
  })
  layoutManager = wm
  ctx.effect(() => () => {
    clearFocusBorderWatch()
    clearTilingHotkeys(osBridge)
    wm.dispose()
  }, 'bootstrap:window-layout-manager')

  const applyDesktopLayerMode = async (mode: DesktopLayerMode) => {
    desktopLayerMode = mode
    await configPatch.applyPatch((p) => {
      p.desktopLayerMode = mode
      return p
    })
    if (!desktopWindow || desktopWindow.isDestroyed()) {
      return osBridge.getDesktopAttachStatus()
    }
    const status =
      mode === 'bottom-lock'
        ? (() => {
            const d = screen.getPrimaryDisplay()
            return osBridge.pinWindowToBottom(
              desktopWindow,
              { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height },
              d.scaleFactor || 1
            )
          })()
        : mode === 'workerw'
          ? osBridge.attachToDesktop(desktopWindow)
          : osBridge.detachFromDesktop(desktopWindow)
    gateway.broadcast('os:desktop-layer-changed', status)
    return status
  }

  gateway.expose('wm.getState', () => wm.getState())
  gateway.expose('wm.getFocusBorder', () => currentFocusBorder)
  gateway.expose('wm.setMode', async (mode: LayoutMode) => {
    const safeMode: LayoutMode = isValidLayoutMode(mode) ? mode : 'free'
    if (safeMode === 'tiling') {
      switcher.cancel()
    }
    const st = wm.setMode(safeMode)
    syncTilingHotkeys(safeMode, osBridge)
    refreshTrayMenu()
    await configPatch.applyPatch((p) => {
      p.windowLayoutMode = safeMode
      return p
    })
    gateway.broadcast('shell:set-layout-mode', safeMode)
    return st
  })
  gateway.expose('wm.relayout', () => wm.relayout('manual'))
  gateway.expose('wm.toggleFloating', (hwnd: string) => wm.toggleFloating(hwnd))
  gateway.expose('wm.toggleActiveFloating', () => wm.toggleActiveFloating())
  gateway.expose('wm.moveFocus', (dir: HyprDirection) => wm.moveFocus(dir))
  gateway.expose('wm.swapWindow', (dir: HyprDirection) => wm.swapWindow(dir))
  gateway.expose('wm.toggleSplit', (hwnd?: string) => wm.toggleSplit(hwnd))
  gateway.expose('wm.resizeActive', (delta: number, hwnd?: string) => wm.resizeActive(Number(delta), hwnd))
  gateway.expose('wm.minimizeActive', () => wm.minimizeActive())
  gateway.expose('wm.toggleMaximizeActive', () => wm.toggleMaximizeActive())
  gateway.expose('wm.preselectSplit', (axis: SplitAxis | null) => wm.preselectSplit(axis))
  gateway.expose('wm.getTreeSnapshot', () => wm.getTreeSnapshot())
  gateway.expose('wm.updateDwindleConfig', async (partial: Partial<DwindleConfig>) => {
    const st = wm.updateDwindleConfig(partial)
    await configPatch.applyPatch((p) => {
      p.dwindle = { ...(p.dwindle ?? {}), ...partial }
      return p
    })
    return st
  })
  gateway.expose('wm.getDesktopLayerMode', () => desktopLayerMode)
  gateway.expose('wm.setDesktopLayerMode', (mode: DesktopLayerMode) => applyDesktopLayerMode(mode))
  gateway.expose('wm.cycleDesktopLayer', () => {
    const next: DesktopLayerMode =
      desktopLayerMode === 'bottom-lock' ? 'workerw' : desktopLayerMode === 'workerw' ? 'detached' : 'bottom-lock'
    return applyDesktopLayerMode(next)
  })
  gateway.expose('os.setTaskbarMode', (mode: TaskbarMode) =>
    applyShellTaskbarMode(mode, { persist: true, resyncTopbar: true })
  )
  gateway.expose('os.toggleTaskbarMode', () => {
    const next: TaskbarMode = taskbarMode === 'immersive' ? 'autohide' : 'immersive'
    return applyShellTaskbarMode(next, { persist: true, resyncTopbar: true })
  })

  gateway.expose('switcher.open', () => {
    if (wm.getMode() === 'tiling') return false
    return switcher.openManual()
  })
  gateway.expose('switcher.getState', () => switcher.getState())
  gateway.expose('switcher.select', (hwnd: string) => switcher.select(hwnd))
  gateway.expose('switcher.hover', (index: number) => {
    switcher.hover(Number(index))
    return true
  })
  gateway.expose('switcher.nav', (dir: 'left' | 'right' | 'up' | 'down' | 'home' | 'end') => switcher.onNav(dir))
  gateway.expose('switcher.confirm', () => switcher.confirm())
  gateway.expose('switcher.closeSelected', () => switcher.closeSelectedWindow())
  gateway.expose('switcher.closeWindow', (hwnd: string) => switcher.closeWindow(hwnd))
  gateway.expose('switcher.cancel', () => {
    switcher.cancel()
    return true
  })

  // Kernel-level shell coordination RPCs
  gateway.expose('shell.syncTheme', (tokens: ThemeTokens) => {
    currentTheme = tokens
    ctx.emit('theme:changed', tokens)
    sandboxHost.broadcastThemeToTier2(tokens)
    gateway.broadcast('theme:changed', tokens)
    return true
  })
  gateway.expose('shell.syncOccupiedRects', (rects: Array<{ id: string; rect: PluginRect }>) => {
    occupiedRects = Array.isArray(rects) ? rects : []
    return true
  })
  gateway.expose('shell.toggleOverlay', (view: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null, targetPluginId?: string) => {
    if (view === 'switcher') {
      if (wm.getMode() === 'tiling') return false
      void switcher.openManual()
      return true
    }
    if (view === null && switcher.getState().active) {
      switcher.cancel()
      return true
    }
    toggleOverlayView(view, targetPluginId)
    return true
  })
  gateway.expose('shell.toggleEditMode', () => {
    gateway.broadcast('shell:toggle-edit', {})
    return true
  })
  gateway.expose('shell.openHealth', () => {
    toggleOverlayView('health')
    return true
  })
  gateway.expose('shell.cycleTheme', () => {
    gateway.broadcast('shell:cycle-theme', {})
    return true
  })
  gateway.expose('shell.rebootHost', async () => {
    await rebootHost()
    return true
  })
  gateway.expose('shell.openRecovery', () => {
    openRecoveryWindow(
      lastRecoverySnapshot ?? {
        ts: Date.now(),
        reason: '用户手动打开 Recovery 管理窗口',
        rolledBack: false,
        failedPlugins: sandboxHost
          .listPlugins()
          .filter((p) => p.status === 'error' || p.status === 'circuit-broken')
          .map((p) => ({ id: p.manifest.id, name: p.manifest.name, status: p.status, error: p.lastError })),
      }
    )
    return true
  })
  gateway.expose('shell.getRecoverySnapshot', () => lastRecoverySnapshot)
  gateway.expose('shell.exitPanicMode', () => {
    exitPanicMode()
    return true
  })
  gateway.expose('shell.showDesktop', () => handleShowSuperagentDesktop())
  gateway.expose('shell.quit', () => {
    isQuitting = true
    app.quit()
    return true
  })

  // Register global shortcuts inside Cordis fiber so reboot unregisters cleanly.
  // On Windows with sa-key-hook.exe active, Alt+Space is intercepted in WH_KEYBOARD_LL to avoid double-toggle.
  if (process.platform !== 'win32' || isSmokeTest || !fs.existsSync(nativeHookPath)) {
    osBridge.registerHotkey('Alt+Space', () => {
      if (activeOverlayView === 'launcher') {
        toggleOverlayView(null)
      } else {
        toggleOverlayView('launcher')
      }
    })
  }
  osBridge.registerHotkey('Alt+E', () => {
    gateway.broadcast('shell:toggle-edit', {})
  })
  osBridge.registerHotkey('Alt+A', () => {
    toggleOverlayView('ai-creator')
  })

  // Mount official builtin host plugins (llm-router, ai-creator, clock-note, tier2-monitor)
  await registerBuiltinHostPlugins(ctx)

  // Load persisted dynamic AI plugins from userdata/dynamic-plugins/
  await sandboxHost.loadDynamicPluginsFromDisk()

  // Apply configured desktop layer mode if window already exists
  const merged = await configPatch.getMerged()
  if (desktopWindow && !desktopWindow.isDestroyed() && !isSmokeTest) {
    if (desktopLayerMode === 'bottom-lock') {
      osBridge.pinWindowToBottom(desktopWindow)
    } else if (desktopLayerMode === 'workerw') {
      osBridge.attachToDesktop(desktopWindow)
    }
  }

  // Start native Win32 hook helper (WH_KEYBOARD_LL + SetWinEventHook) on Windows
  if (process.platform === 'win32' && !isSmokeTest) {
    osBridge.startAltTabHook(
      nativeHookPath,
      (ev) => {
        if (panicActive) return
        if (ev.type === 'alt-tab') {
          if (wm.getMode() === 'tiling') return
          void switcher.onAltTab(ev.shift)
        } else if (ev.type === 'ctrl-alt-tab') {
          if (wm.getMode() === 'tiling') return
          void switcher.openSticky(ev.shift)
        } else if (ev.type === 'alt-space') {
          if (activeOverlayView === 'launcher') {
            toggleOverlayView(null)
          } else {
            toggleOverlayView('launcher')
          }
        } else if (ev.type === 'win-d') {
          handleShowSuperagentDesktop()
        } else if (ev.type === 'win-arrow') {
          wm.moveFocus(ev.dir)
          refreshFocusBorder(osBridge)
          scheduleFocusBorderSettle(70, osBridge)
        } else if (ev.type === 'ctrl-win-arrow') {
          wm.swapWindow(ev.dir)
          refreshFocusBorder(osBridge)
          scheduleFocusBorderSettle(70, osBridge)
        } else if (ev.type === 'win-n') {
          wm.minimizeActive()
          refreshFocusBorder(osBridge)
          scheduleFocusBorderSettle(70, osBridge)
        } else if (ev.type === 'win-m') {
          wm.toggleMaximizeActive()
          refreshFocusBorder(osBridge)
          scheduleFocusBorderSettle(70, osBridge)
        } else if (ev.type === 'nav') {
          switcher.onNav(ev.dir)
        } else if (ev.type === 'confirm') {
          switcher.confirm()
        } else if (ev.type === 'close-selected') {
          switcher.closeSelectedWindow()
        } else if (ev.type === 'alt-release') {
          switcher.onAltRelease()
        } else if (ev.type === 'cancel') {
          switcher.cancel()
        } else if (ev.type.startsWith('win-')) {
          if (ev.type === 'win-foreground') {
            osBridge.recordWindowForeground(ev.hwnd)
          } else if (ev.type === 'win-minimize') {
            osBridge.recordWindowMinimized(ev.hwnd)
          } else if (ev.type === 'win-restore') {
            osBridge.recordWindowRestored(ev.hwnd)
          } else if (ev.type === 'win-destroy') {
            osBridge.recordWindowDestroyed(ev.hwnd)
          } else if (ev.type === 'win-drag-start') {
            externalDragActive = true
          } else if (ev.type === 'win-drag-end') {
            externalDragActive = false
          }
          wm.handleWinEvent(ev)
          refreshFocusBorder(osBridge)
          if (ev.type !== 'win-drag-move') {
            scheduleFocusBorderSettle(80, osBridge)
          }
        }
      },
      {
        pauseAltTab: !merged.altTabTakeover,
        pauseWinD: !winDTakeover,
        enableTilingWin: wm.getMode() === 'tiling',
      }
    )
  }

  if (!isSmokeTest) {
    syncTilingHotkeys(wm.getMode(), osBridge)
    startFocusBorderWatch(osBridge)
  }

  return ctx
}

/**
 * In-process Host Reboot: disposes entire old Cordis service tree and builds a fresh Context
 * without closing the Electron desktop window.
 */
async function rebootHost(): Promise<void> {
  if (hostCtx) {
    const old = hostCtx
    hostCtx = null
    await old.fiber.dispose()
  }
  hostCtx = await bootHostKernel()
  startHeartbeatWatchdog('in-process reboot')
  if (!isSmokeTest && !panicActive) {
    if (taskbarResyncTimer) clearTimeout(taskbarResyncTimer)
    taskbarResyncTimer = setTimeout(() => {
      taskbarResyncTimer = null
      if (panicActive || !hostCtx) return
      if (topbarWindow && !topbarWindow.isDestroyed()) {
        syncTopbarAppBar(topbarWindow, false)
      }
      void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
        if (panicActive || isLivenessTest || !layoutManager) return
        if (layoutManager.getMode() !== 'free') {
          layoutManager.relayout('reboot')
        }
      })
    }, 60)
  }
  hostCtx.get('gateway')?.broadcast('host:rebooted', { ts: Date.now() })
}

function refreshTrayMenu(): void {
  if (!tray) return
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: '显示桌面 (Exit Panic)',
        click: () => exitPanicMode(),
      },
      {
        label: '回到智体桌面 (Win+D)',
        click: () => {
          handleShowSuperagentDesktop()
        },
      },
      {
        label: '呼出启动器 (Alt+Space)',
        click: () => toggleOverlayView('launcher'),
      },
      {
        label: 'AI 造物台 (Alt+A)',
        click: () => toggleOverlayView('ai-creator'),
      },
      {
        label: '编辑桌面布局 (Alt+E)',
        click: () => hostCtx?.get('gateway')?.broadcast('shell:toggle-edit', {}),
      },
      { type: 'separator' },
      {
        label: 'Windows 底栏模式',
        submenu: [
          {
            label: '沉浸隐藏底栏 (方案2 · 默认)',
            type: 'radio',
            checked: taskbarMode === 'immersive',
            click: () => {
              void applyShellTaskbarMode('immersive', { persist: true, resyncTopbar: true })
            },
          },
          {
            label: '底栏自动隐藏 (方案1)',
            type: 'radio',
            checked: taskbarMode === 'autohide',
            click: () => {
              void applyShellTaskbarMode('autohide', { persist: true, resyncTopbar: true })
            },
          },
          {
            label: '恢复原生底栏',
            type: 'radio',
            checked: taskbarMode === 'native',
            click: () => {
              void applyShellTaskbarMode('native', { persist: true, resyncTopbar: true })
            },
          },
        ],
      },
      {
        label: '窗口切换器 (Alt+Tab)',
        enabled: layoutManager?.getMode() !== 'tiling',
        click: () => {
          if (layoutManager?.getMode() === 'tiling') return
          void switcherController?.openManual()
        },
      },
      {
        label: '切换 Alt+Tab 接管',
        click: () => {
          const osb = hostCtx?.get('osBridge')
          if (!osb) return
          void osb.setAltTabHookEnabled(!osb.getAltTabHookStatus().enabled)
        },
      },
      {
        label: '挂载/脱离系统壁纸层',
        click: () => {
          if (!desktopWindow) return
          const osb = hostCtx?.get('osBridge')
          if (!osb) return
          if (osb.getDesktopAttachStatus().attached) {
            osb.detachFromDesktop(desktopWindow)
          } else {
            osb.attachToDesktop(desktopWindow)
          }
        },
      },
      {
        label: '进程内热重启内核',
        click: () => {
          void rebootHost()
        },
      },
      {
        label: '打开 Recovery 窗口',
        click: () => openRecoveryWindow(),
      },
      { type: 'separator' },
      {
        label: '退出 superagent',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ])
  )
}

function createTray(): void {
  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0f172a"/><circle cx="16" cy="16" r="8" fill="none" stroke="#38bdf8" stroke-width="3"/><circle cx="16" cy="16" r="3" fill="#e879f9"/></svg>`
  const icon = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svgIcon).toString('base64')}`
  )
  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('superagent Desktop Shell')
  refreshTrayMenu()
}

async function runSmokeVerification(): Promise<void> {
  const ctx = hostCtx
  if (!ctx) throw new Error('Host context not initialized')

  const checks: Record<string, boolean> = {}
  // 1) Shared runtime protocol check
  const rtRes = await ctx.protocol.resolveRequest('plugin://shared-runtime/react.js')
  checks.sharedRuntimeReact = rtRes.status === 200 && rtRes.headers['Access-Control-Allow-Origin'] === '*'

  // 2) Builtin Tier 1 plugin compiled & served via plugin://
  const clockHtml = await ctx.protocol.resolveRequest('plugin://builtin.clock-note/index.html')
  const clockBundle = await ctx.protocol.resolveRequest('plugin://builtin.clock-note/bundle.js')
  checks.clockNoteServed = clockHtml.status === 200 && clockBundle.status === 200

  // 3) Inspect snapshot & RPC check
  const snap = await ctx.gateway.invokeLocal<any>('inspect.snapshot', [])
  checks.inspectSnapshot = Array.isArray(snap.hostServices) && snap.hostServices.length >= 6

  // 4) In-process AI mock generation test
  const tempId = `smoke.temp-${Date.now()}`
  const compiled = await ctx.jitCompiler.compilePlugin(
    tempId,
    `import React from 'react'; export default function SmokeWidget(){ return <div>OK</div>; }`
  )
  checks.jitCompiler = compiled.ok && Boolean(compiled.code?.includes('plugin://shared-runtime/react.js'))

  // 5) Wait up to 4s for client-kernel:healthy heartbeat from real renderer
  const deadline = Date.now() + 4000
  while (!heartbeatReceived && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
  }
  checks.rendererHeartbeat = heartbeatReceived

  // 6) Wait briefly for builtin.clock-note Tier 1 iframe to report mounted
  const mountDeadline = Date.now() + 4000
  let clockMounted = false
  while (!clockMounted && Date.now() < mountDeadline) {
    const p = ctx.sandboxHost.getPlugin('builtin.clock-note')
    if (p?.lastMountedAt) {
      clockMounted = true
      break
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  checks.tier1IframeMounted = clockMounted

  // 7) Verify desktop window spans full primary display bounds
  const primaryBounds = screen.getPrimaryDisplay().bounds
  const winBounds = desktopWindow && !desktopWindow.isDestroyed() ? desktopWindow.getBounds() : null
  checks.desktopFullscreenBounds = Boolean(
    winBounds &&
      winBounds.x === primaryBounds.x &&
      winBounds.y === primaryBounds.y &&
      winBounds.width === primaryBounds.width &&
      winBounds.height === primaryBounds.height
  )

  // 8) Verify topbar window spans full primary display width at exact docked height
  const barBounds = topbarWindow && !topbarWindow.isDestroyed() ? topbarWindow.getBounds() : null
  checks.topbarFullWidth = Boolean(
    barBounds && barBounds.width === primaryBounds.width && barBounds.height === TOPBAR_HEIGHT
  )

  // 9) Verify raw Win32 bottom-lock positions desktopWindow flush at physical top y=0
  const primaryDisplay = screen.getPrimaryDisplay()
  const sf = primaryDisplay.scaleFactor || 1
  if (desktopWindow && !desktopWindow.isDestroyed()) {
    ctx.osBridge.pinWindowToBottom(
      desktopWindow,
      { x: primaryBounds.x, y: primaryBounds.y, w: primaryBounds.width, h: primaryBounds.height },
      sf
    )
  }
  const physRect = desktopWindow && !desktopWindow.isDestroyed() ? ctx.osBridge.getPhysicalWindowRect(desktopWindow) : null
  checks.desktopPhysicalTopZero =
    process.platform !== 'win32' || Boolean(physRect && physRect.y === Math.round(primaryBounds.y * sf))

  const allOk = Object.values(checks).every(Boolean)
  const clockState = ctx.sandboxHost.getPlugin('builtin.clock-note')
  console.log(
    JSON.stringify(
      {
        smoke: allOk ? 'PASSED' : 'FAILED',
        checks,
        displayBounds: primaryBounds,
        windowBounds: winBounds,
        topbarBounds: barBounds,
        desktopPhysicalRect: physRect,
        clockNote: clockState
          ? {
              status: clockState.status,
              lastMountedAt: clockState.lastMountedAt,
              lastError: clockState.lastError,
              lastErrorStack: clockState.lastErrorStack,
            }
          : null,
      },
      null,
      2
    )
  )
  isQuitting = true
  await ctx.fiber.dispose()
  app.exit(allOk ? 0 : 1)
}

app.whenReady().then(async () => {
  // Always register Panic Hatch BEFORE anything else and OUTSIDE Cordis
  globalShortcut.register('CommandOrControl+Alt+Shift+Escape', activatePanicHatch)

  ipcMain.on('cordis:heartbeat', () => {
    heartbeatReceived = true
    if (watchdogTimer) {
      clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
  })

  ipcMain.handle('overlay:set-interactive', (_event, interactive: boolean) => {
    setOverlayInteractive(Boolean(interactive))
  })

  // Boot host Cordis kernel FIRST so `plugin://` protocol and `cordis:rpc` are live
  // before the desktop/overlay renderers execute their initial mount requests.
  hostCtx = await bootHostKernel()
  const preTakeoverAutoHide = isLivenessTest ? hostCtx.osBridge.isSystemTaskbarAutoHide() : false
  const preTakeoverWa = isLivenessTest ? hostCtx.osBridge.getSystemWorkAreaPx() : null
  desktopWindow = createDesktopWindow()
  topbarWindow = createTopbarWindow()
  overlayWindow = createOverlayWindow()

  const initDisplay = screen.getPrimaryDisplay()
  lastPrimaryDisplayKey = `${initDisplay.bounds.x},${initDisplay.bounds.y},${initDisplay.bounds.width},${initDisplay.bounds.height},${initDisplay.scaleFactor}`

  screen.on('display-metrics-changed', (_ev, _display, changedMetrics) => {
    const d = screen.getPrimaryDisplay()
    const key = `${d.bounds.x},${d.bounds.y},${d.bounds.width},${d.bounds.height},${d.scaleFactor}`
    if (key === lastPrimaryDisplayKey) {
      if (changedMetrics.includes('workArea') && !isSmokeTest && !panicActive) {
        scheduleEnforceTopbar(80)
        if (desktopLayerMode === 'bottom-lock') {
          schedulePinDesktopBottom(80)
        }
      }
      return
    }
    lastPrimaryDisplayKey = key

    if (desktopWindow && !desktopWindow.isDestroyed() && desktopLayerMode !== 'workerw') {
      if (desktopLayerMode === 'bottom-lock') {
        pinDesktopBottom()
      } else {
        desktopWindow.setBounds(d.bounds)
      }
    }
    if (topbarWindow && !topbarWindow.isDestroyed()) {
      syncTopbarAppBar(topbarWindow, false)
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.setBounds(d.bounds)
    }
  })

  if (!isSmokeTest) {
    if (desktopLayerMode === 'bottom-lock') {
      pinDesktopBottom()
    } else if (desktopLayerMode === 'workerw') {
      hostCtx.osBridge.attachToDesktop(desktopWindow)
    }
    createTray()
  }
  startHeartbeatWatchdog('initial boot')

  if (isSmokeTest) {
    await runSmokeVerification()
  } else if (isLivenessTest) {
    setTimeout(() => {
      void (async () => {
        const osb = hostCtx?.get('osBridge')
        let result: Record<string, unknown> = {}
        let ok = false
        try {
          const d = screen.getPrimaryDisplay()
          const sf = d.scaleFactor || 1
          const expectedHeight = Math.round(d.bounds.height * sf)
          const expectedBottom = Math.round((d.bounds.y + d.bounds.height) * sf)

          const waitUntil = async (fn: () => boolean, timeoutMs: number, intervalMs = 80): Promise<boolean> => {
            const end = Date.now() + timeoutMs
            while (Date.now() < end) {
              if (fn()) return true
              await new Promise((r) => setTimeout(r, intervalMs))
            }
            return fn()
          }

          await waitUntil(() => Boolean(osb && !osb.isPrimaryTaskbarVisible()), 1000)
          const dRect = desktopWindow && !desktopWindow.isDestroyed() ? osb?.getPhysicalWindowRect(desktopWindow) : null
          const tRect = topbarWindow && !topbarWindow.isDestroyed() ? osb?.getPhysicalWindowRect(topbarWindow) : null
          const mutationsDuringRun = osb ? osb.getActiveWindowsMutations() : null
          const immersiveHidden = osb ? !osb.isPrimaryTaskbarVisible() : false
          const immersiveWa = osb ? osb.getSystemWorkAreaPx() : null
          const immersiveWorkAreaBottom = immersiveWa ? immersiveWa.y + immersiveWa.h : null

          await applyShellTaskbarMode('autohide', { persist: false, resyncTopbar: true })
          await new Promise((r) => setTimeout(r, 350))
          const autohideVisible = osb ? osb.isPrimaryTaskbarVisible() : false
          const autohideFlag = osb ? osb.isSystemTaskbarAutoHide() : false
          const dRectAfterAutohide =
            desktopWindow && !desktopWindow.isDestroyed() ? osb?.getPhysicalWindowRect(desktopWindow) : null
          const tRectAfterAutohide =
            topbarWindow && !topbarWindow.isDestroyed() ? osb?.getPhysicalWindowRect(topbarWindow) : null

          clearWindowGuardTimers()
          osb?.unregisterTopAppBar()
          osb?.restoreTaskbarOnExit()
          await waitUntil(() => {
            if (!osb) return false
            const wa = osb.getSystemWorkAreaPx()
            const waOk = Boolean(
              preTakeoverWa &&
                wa &&
                wa.x === preTakeoverWa.x &&
                wa.y === preTakeoverWa.y &&
                wa.w === preTakeoverWa.w &&
                wa.h === preTakeoverWa.h
            )
            return osb.isPrimaryTaskbarVisible() && osb.isSystemTaskbarAutoHide() === preTakeoverAutoHide && waOk
          }, 1500)
          const mutationsAfterRestore = osb ? osb.getActiveWindowsMutations() : null
          const restoredVisible = osb ? osb.isPrimaryTaskbarVisible() : false
          const restoredAutoHide = osb ? osb.isSystemTaskbarAutoHide() : false
          const restoredAutoHideMatchesOriginal = restoredAutoHide === preTakeoverAutoHide
          const restoredWa = osb ? osb.getSystemWorkAreaPx() : null
          const restoredWorkAreaMatchesOriginal = Boolean(
            preTakeoverWa &&
              restoredWa &&
              restoredWa.x === preTakeoverWa.x &&
              restoredWa.y === preTakeoverWa.y &&
              restoredWa.w === preTakeoverWa.w &&
              restoredWa.h === preTakeoverWa.h
          )

          ok = Boolean(
            dRect &&
              tRect &&
              dRect.y === 0 &&
              dRect.h === expectedHeight &&
              tRect.y === 0 &&
              tRect.w === dRect.w &&
              mutationsDuringRun?.appBarRegistered === true &&
              mutationsDuringRun?.taskbarHiddenByUs === true &&
              mutationsDuringRun?.autoHideChangedByUs === !preTakeoverAutoHide &&
              immersiveHidden &&
              immersiveWa &&
              immersiveWa.y === tRect.h &&
              immersiveWorkAreaBottom !== null &&
              immersiveWorkAreaBottom >= expectedBottom - 4 &&
              autohideVisible &&
              autohideFlag &&
              tRectAfterAutohide?.y === 0 &&
              dRectAfterAutohide?.y === 0 &&
              mutationsAfterRestore?.appBarRegistered === false &&
              mutationsAfterRestore?.taskbarHiddenByUs === false &&
              mutationsAfterRestore?.autoHideChangedByUs === false &&
              restoredVisible &&
              restoredAutoHideMatchesOriginal &&
              restoredWorkAreaMatchesOriginal
          )
          result = {
            liveness: ok ? 'PASSED' : 'FAILED',
            desktopPhysicalRect: dRect,
            topbarPhysicalRect: tRect,
            expectedHeight,
            expectedBottom,
            mutationsDuringRun,
            immersiveHidden,
            immersiveWa,
            immersiveWorkAreaBottom,
            autohideVisible,
            autohideFlag,
            dRectAfterAutohide,
            tRectAfterAutohide,
            mutationsAfterRestore,
            restoredVisible,
            restoredAutoHideMatchesOriginal,
            preTakeoverWa,
            restoredWa,
            restoredWorkAreaMatchesOriginal,
            preTakeoverAutoHide,
            restoredAutoHide,
          }
        } catch (err) {
          result = {
            liveness: 'FAILED',
            error: err instanceof Error ? err.message : String(err),
          }
          ok = false
        } finally {
          performFullShutdownCleanup()
          console.log(JSON.stringify(result, null, 2))
          isQuitting = true
          if (hostCtx) await hostCtx.fiber.dispose()
          app.exit(ok ? 0 : 1)
        }
      })()
    }, 2000)
  }
})

app.on('before-quit', () => {
  isQuitting = true
  performFullShutdownCleanup()
})

app.on('will-quit', () => {
  performFullShutdownCleanup()
})

for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK'] as const) {
  process.on(sig, () => {
    isQuitting = true
    performFullShutdownCleanup()
    app.exit(0)
  })
}

app.on('window-all-closed', () => {
  if (isQuitting || isSmokeTest) {
    app.quit()
  }
})
