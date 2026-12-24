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
  DEFAULT_HOST_VERSION,
  HOST_SDK_PROTOCOL_VERSION,
  THEME_PRESETS,
  type DesktopLayerMode,
  type PluginRect,
  type RecoverySnapshot,
  type SimpleRect,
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
/**
 * Grace period between "overlay starts closing" and hiding the overlay window, so the
 * renderer's exit animation can finish. Keep it above `MOTION_EXIT_MS` (140ms) in
 * builtin-plugins `motion.ts` with enough slack for the close broadcast to arrive.
 */
const OVERLAY_EXIT_GRACE_MS = 180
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
let overlayHideTimer: NodeJS.Timeout | null = null
let activeOverlayView: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null = null
let desktopLayerMode: DesktopLayerMode = 'bottom-lock'
let taskbarMode: TaskbarMode = 'immersive'
let winDTakeover = true
let shutdownCleaned = false
let currentSnapActive = false
let currentFocusBorderActive = false
let passiveOverlayVisible = false
let isQuitting = false
let shellPluginEnabled: Record<string, boolean> = {}
let shellConfigSyncSeq = 0

function isShellPluginEnabled(pluginId: string): boolean {
  return shellPluginEnabled[pluginId] !== false
}

function isOverlayViewAllowed(view: 'launcher' | 'ai-creator' | 'switcher' | 'health'): boolean {
  if (view === 'launcher') return isShellPluginEnabled('plugin-launcher')
  if (view === 'ai-creator') return isShellPluginEnabled('plugin-ai-creator')
  if (view === 'switcher') {
    return isShellPluginEnabled('plugin-window-switcher') && Boolean(hostCtx?.get('switcher'))
  }
  return true
}

function syncShellPluginFlags(): void {
  const ctx = hostCtx
  const cfg = ctx?.get('configPatch')
  if (!ctx || !cfg) return
  const seq = ++shellConfigSyncSeq
  void cfg
    .getMerged()
    .then((merged) => {
      if (seq !== shellConfigSyncSeq || hostCtx !== ctx) return
      const prevStatusbarEnabled = isShellPluginEnabled('plugin-statusbar')
      const nextMap: Record<string, boolean> = {}
      for (const [id, entry] of Object.entries(merged.plugins ?? {})) {
        nextMap[id] = Boolean(entry.enabled)
      }
      shellPluginEnabled = nextMap

      if (activeOverlayView && !isOverlayViewAllowed(activeOverlayView)) {
        toggleOverlayView(null)
      }
      if (!isShellPluginEnabled('plugin-window-switcher')) {
        ctx.get('switcher')?.cancel()
      }

      const nextStatusbarEnabled = isShellPluginEnabled('plugin-statusbar')
      if (prevStatusbarEnabled !== nextStatusbarEnabled && topbarWindow && !topbarWindow.isDestroyed()) {
        if (!nextStatusbarEnabled) {
          ctx.get('osBridge')?.unregisterTopAppBar()
          topbarWindow.hide()
        } else if (!isSmokeTest && !panicActive) {
          topbarWindow.showInactive()
          syncTopbarAppBar(topbarWindow, false)
        }
      }
    })
    .catch(() => undefined)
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
        if (!isShellPluginEnabled('plugin-statusbar')) {
          void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
            if (win.isDestroyed() || panicActive) return
            const wm = hostCtx?.get('wm')
            if (!isLivenessTest && wm && wm.getMode() !== 'free') {
              wm.relayout('startup')
            }
          })
          return
        }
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
            const wm = hostCtx?.get('wm')
            const willApplyStartupLayout = Boolean(
              !isLivenessTest && wm && wm.getMode() !== 'free'
            )
            syncTopbarAppBar(win, !willApplyStartupLayout)
            scheduleEnforceTopbar(250)
            schedulePinDesktopBottom(250)
            if (willApplyStartupLayout && wm) {
              wm.relayout('startup')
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
      hostCtx?.get('wm')?.refreshFocusBorder()
    }
  })
  win.on('resize', () => {
    if (!panicActive && !isSmokeTest && !isLivenessTest) {
      hostCtx?.get('wm')?.refreshFocusBorder()
    }
  })
  win.on('closed', () => {
    overlayWindow = null
  })
  loadWindowUrl(win, 'overlay')
  return win
}

function clearOverlayHideTimer(): void {
  if (overlayHideTimer) {
    clearTimeout(overlayHideTimer)
    overlayHideTimer = null
  }
}

/**
 * Hide the overlay window only after the renderer finished its exit animation
 * (`MOTION_EXIT_MS` in builtin-plugins `motion.ts`, plus IPC latency for the close broadcast).
 */
function scheduleOverlayHide(): void {
  clearOverlayHideTimer()
  overlayHideTimer = setTimeout(() => {
    overlayHideTimer = null
    if (!overlayWindow || overlayWindow.isDestroyed()) return
    // The window was re-used (new view / passive snap or focus overlay) while the animation played.
    if (overlayInteractive || passiveOverlayVisible || activeOverlayView || panicActive) return
    overlayWindow.hide()
  }, OVERLAY_EXIT_GRACE_MS)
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
  const shouldShow = currentSnapActive || currentFocusBorderActive
  if (shouldShow && !passiveOverlayVisible) {
    passiveOverlayVisible = true
    clearOverlayHideTimer()
    overlayWindow.setIgnoreMouseEvents(true, { forward: false })
    overlayWindow.showInactive()
    hostCtx?.get('wm')?.scheduleFocusBorderSettle(20)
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

function setOverlayInteractive(interactive: boolean, shouldFocus = true): void {
  overlayInteractive = interactive
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  if (interactive) {
    passiveOverlayVisible = false
    clearOverlayHideTimer()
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
      // Input is already click-through; keep the window visible for the exit animation.
      scheduleOverlayHide()
    }
  }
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
    hostCtx?.get('wm')?.scheduleFocusBorderSettle(50)
    hostCtx?.get('gateway')?.broadcast('overlay:view', { view: null, targetPluginId })
    return
  }
  if (!isOverlayViewAllowed(view)) return
  passiveOverlayVisible = false
  hostCtx?.get('wm')?.clearFocusBorderOverlay()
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
    currentSnapActive = false
    currentFocusBorderActive = false
    passiveOverlayVisible = false
    hostCtx?.get('wm')?.suspend()
    hostCtx?.get('switcher')?.cancel()
    hostCtx?.get('osBridge')?.unregisterTopAppBar()
    hostCtx?.get('osBridge')?.restoreTaskbarOnExit()
    hostCtx?.get('osBridge')?.stopAltTabHook()
    hostCtx?.get('sandboxHost')?.terminateAllTier2()
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      hostCtx?.get('osBridge')?.detachFromDesktop(desktopWindow)
      desktopWindow.hide()
    }
    if (topbarWindow && !topbarWindow.isDestroyed()) {
      topbarWindow.hide()
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      clearOverlayHideTimer()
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
    currentSnapActive = false
    currentFocusBorderActive = false
    passiveOverlayVisible = false
    hostCtx?.get('wm')?.dispose()
    hostCtx?.get('switcher')?.cancel()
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
  const wm = hostCtx?.get('wm')
  const osb = hostCtx?.get('osBridge')
  hostCtx?.get('switcher')?.cancel()
  toggleOverlayView(null)
  wm?.suppressEventsFor(600)
  const state = osb?.toggleShowSuperagentDesktop() ?? { active: true, minimizedCount: 0 }
  const transition = osb?.getShowDesktopTransition()
  if (state.active) {
    if (transition && transition.minimizedHwnds.length > 0) {
      wm?.beginShowDesktop(transition.minimizedHwnds)
    }
    wm?.clearFocusBorderOverlay()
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
    wm?.endShowDesktop(transition?.restoredHwnds ?? [])
    wm?.scheduleFocusBorderSettle(120)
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
    if (isShellPluginEnabled('plugin-statusbar')) {
      topbarWindow.showInactive()
      if (topbarSyncTimer) clearTimeout(topbarSyncTimer)
      topbarSyncTimer = setTimeout(() => {
        topbarSyncTimer = null
        if (!topbarWindow || topbarWindow.isDestroyed() || panicActive) return
        syncTopbarAppBar(topbarWindow, true)
        void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
          const wm = hostCtx?.get('wm')
          if (panicActive || !wm) return
          wm.syncTilingHotkeys()
          wm.startFocusBorderWatch()
          if (!isLivenessTest && wm.getMode() !== 'free') {
            wm.relayout('exit-panic')
          }
        })
      }, 40)
    } else {
      void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
        const wm = hostCtx?.get('wm')
        if (panicActive || !wm) return
        wm.syncTilingHotkeys()
        wm.startFocusBorderWatch()
        if (!isLivenessTest && wm.getMode() !== 'free') {
          wm.relayout('exit-panic')
        }
      })
    }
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
      hostCtx.get('wm')?.relayout('taskbar-mode')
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
    isSmokeTest,
    isLivenessTest,
    isPanicActive: () => panicActive,
    topbarHeight: TOPBAR_HEIGHT,
    hostVersion: DEFAULT_HOST_VERSION,
    sdkProtocolVersion: HOST_SDK_PROTOCOL_VERSION,
    getDesktopWindow: () => desktopWindow,
    getTopbarWindow: () => topbarWindow,
    getOverlayWindow: () => overlayWindow,
    getAllWindows,
    toggleOverlayView,
    getActiveOverlayView: () => activeOverlayView,
    toggleEditMode: () => {
      hostCtx?.get('gateway')?.broadcast('shell:toggle-edit', {})
    },
    openRecovery: (snap) => openRecoveryWindow(snap),
    getRecoverySnapshot: () => lastRecoverySnapshot,
    rebootHost,
    exitPanicMode,
    getCurrentTheme: () => currentTheme,
    getOccupiedRects: () => occupiedRects,
    getDesktopLayerMode: () => desktopLayerMode,
    getTaskbarMode: () => taskbarMode,
    getWorkAreaPx: () => {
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
    getPrimaryDisplayMetrics: () => {
      const d = screen.getPrimaryDisplay()
      return {
        bounds: { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height },
        scaleFactor: d.scaleFactor || 1,
      }
    },
    onSnapPreviewVisibility: (active) => {
      currentSnapActive = active
      syncPassiveOverlayVisibility()
    },
    onFocusBorderVisibility: (active) => {
      currentFocusBorderActive = active
      syncPassiveOverlayVisibility()
    },
    pinDesktopToBottom: () => {
      if (desktopWindow && !desktopWindow.isDestroyed() && desktopLayerMode === 'bottom-lock' && !isSmokeTest) {
        pinDesktopBottom()
      }
    },
    refreshTrayMenu,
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

  deps.getOverlayPhysicalBounds = () => getOverlayPhysicalBounds(osBridge)

  const mergedInit = await configPatch.getMerged()
  shellPluginEnabled = {}
  for (const [id, entry] of Object.entries(mergedInit.plugins ?? {})) {
    shellPluginEnabled[id] = Boolean(entry.enabled)
  }
  ctx.on('config:patch-changed', () => {
    syncShellPluginFlags()
  })
  desktopLayerMode = mergedInit.desktopLayerMode ?? 'bottom-lock'
  taskbarMode = mergedInit.taskbarMode ?? 'immersive'
  winDTakeover = mergedInit.winDTakeover ?? true
  osBridge.setFloatingProcesses(mergedInit.floatingProcesses ?? [])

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

  deps.setDesktopLayerMode = applyDesktopLayerMode
  deps.cycleDesktopLayer = () => {
    const next: DesktopLayerMode =
      desktopLayerMode === 'bottom-lock' ? 'workerw' : desktopLayerMode === 'workerw' ? 'detached' : 'bottom-lock'
    return applyDesktopLayerMode(next)
  }

  gateway.expose('os.setTaskbarMode', (mode: TaskbarMode) =>
    applyShellTaskbarMode(mode, { persist: true, resyncTopbar: true })
  )
  gateway.expose('os.toggleTaskbarMode', () => {
    const next: TaskbarMode = taskbarMode === 'immersive' ? 'autohide' : 'immersive'
    return applyShellTaskbarMode(next, { persist: true, resyncTopbar: true })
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
    const wm = ctx.get('wm')
    const switcher = ctx.get('switcher')
    if (view === 'switcher') {
      if (wm?.getMode() === 'tiling' || !switcher) return false
      void switcher.openManual()
      return true
    }
    if (view === null && switcher?.getState().active) {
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

  // Mount official builtin host plugins (llm-router, ai-creator, wm, switcher, clock-note, tier2-monitor)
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

  const wmSvc = ctx.get('wm')
  const switcherSvc = ctx.get('switcher')

  // Start native Win32 hook helper (WH_KEYBOARD_LL + SetWinEventHook) on Windows
  if (process.platform === 'win32' && !isSmokeTest) {
    osBridge.startAltTabHook(
      nativeHookPath,
      (ev) => {
        if (panicActive) return
        const wm = ctx.get('wm')
        const switcher = ctx.get('switcher')
        if (ev.type === 'alt-tab') {
          if (wm?.getMode() === 'tiling') return
          void switcher?.onAltTab(ev.shift)
        } else if (ev.type === 'ctrl-alt-tab') {
          if (wm?.getMode() === 'tiling') return
          void switcher?.openSticky(ev.shift)
        } else if (ev.type === 'alt-space') {
          if (activeOverlayView === 'launcher') {
            toggleOverlayView(null)
          } else {
            toggleOverlayView('launcher')
          }
        } else if (ev.type === 'win-d') {
          handleShowSuperagentDesktop()
        } else if (ev.type === 'win-arrow') {
          wm?.moveFocus(ev.dir)
          wm?.refreshFocusBorder()
          wm?.scheduleFocusBorderSettle(70)
        } else if (ev.type === 'ctrl-win-arrow') {
          wm?.swapWindow(ev.dir)
          wm?.refreshFocusBorder()
          wm?.scheduleFocusBorderSettle(70)
        } else if (ev.type === 'win-n') {
          wm?.minimizeActive()
          wm?.refreshFocusBorder()
          wm?.scheduleFocusBorderSettle(70)
        } else if (ev.type === 'win-m') {
          wm?.toggleMaximizeActive()
          wm?.refreshFocusBorder()
          wm?.scheduleFocusBorderSettle(70)
        } else if (ev.type === 'nav') {
          switcher?.onNav(ev.dir)
        } else if (ev.type === 'confirm') {
          switcher?.confirm()
        } else if (ev.type === 'close-selected') {
          switcher?.closeSelectedWindow()
        } else if (ev.type === 'alt-release') {
          switcher?.onAltRelease()
        } else if (ev.type === 'cancel') {
          switcher?.cancel()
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
            wm?.setExternalDragActive(true)
          } else if (ev.type === 'win-drag-end') {
            wm?.setExternalDragActive(false)
          }
          wm?.handleWinEvent(ev)
          wm?.refreshFocusBorder()
          if (ev.type !== 'win-drag-move') {
            wm?.scheduleFocusBorderSettle(80)
          }
        }
      },
      {
        pauseAltTab: !merged.altTabTakeover || !switcherSvc,
        pauseWinD: !winDTakeover,
        enableTilingWin: wmSvc?.getMode() === 'tiling',
      }
    )
  }

  if (!isSmokeTest) {
    wmSvc?.syncTilingHotkeys()
    wmSvc?.startFocusBorderWatch()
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
        const wm = hostCtx?.get('wm')
        if (panicActive || isLivenessTest || !wm) return
        if (wm.getMode() !== 'free') {
          wm.relayout('reboot')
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
        enabled: hostCtx?.get('wm')?.getMode() !== 'tiling' && Boolean(hostCtx?.get('switcher')),
        click: () => {
          if (hostCtx?.get('wm')?.getMode() === 'tiling') return
          void hostCtx?.get('switcher')?.openManual()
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
