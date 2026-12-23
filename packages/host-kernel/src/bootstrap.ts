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
  type PluginRect,
  type RecoverySnapshot,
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

let desktopWindow: BrowserWindow | null = null
let overlayWindow: BrowserWindow | null = null
let recoveryWindow: BrowserWindow | null = null
let tray: Tray | null = null
let hostCtx: Context | null = null
let watchdogTimer: NodeJS.Timeout | null = null
let heartbeatReceived = false
let panicActive = false
let currentTheme: ThemeTokens = THEME_PRESETS['glass-dark']
let occupiedRects: Array<{ id: string; rect: PluginRect }> = []
let lastRecoverySnapshot: RecoverySnapshot | null = null
let overlayInteractive = false
let isQuitting = false
let switcherController: WindowSwitcherController | null = null

function loadWindowUrl(win: BrowserWindow, role: 'desktop' | 'overlay' | 'recovery'): void {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(`${devUrl}#${role}`)
  } else {
    void win.loadFile(path.join(repoRoot, 'out', 'renderer', 'index.html'), { hash: role })
  }
}

function getAllWindows(): BrowserWindow[] {
  return [desktopWindow, overlayWindow, recoveryWindow].filter(
    (w): w is BrowserWindow => Boolean(w && !w.isDestroyed())
  )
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
    fullscreenable: true,
    fullscreen: !isSmokeTest,
    simpleFullscreen: process.platform === 'darwin',
    autoHideMenuBar: true,
    skipTaskbar: false,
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

  if (!isSmokeTest) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed()) return
      const { bounds: b } = screen.getPrimaryDisplay()
      win.setBounds(b)
      win.setFullScreen(true)
      win.show()
    })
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
  win.on('closed', () => {
    overlayWindow = null
  })
  loadWindowUrl(win, 'overlay')
  return win
}

function setOverlayInteractive(interactive: boolean): void {
  overlayInteractive = interactive
  if (!overlayWindow || overlayWindow.isDestroyed()) return
  if (interactive) {
    overlayWindow.setIgnoreMouseEvents(false)
    if (!isSmokeTest) {
      overlayWindow.show()
      overlayWindow.focus()
    }
  } else {
    overlayWindow.setIgnoreMouseEvents(true, { forward: true })
    if (!isSmokeTest) {
      overlayWindow.blur()
      overlayWindow.hide()
    }
  }
}

function toggleOverlayView(
  view: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null,
  targetPluginId?: string
): void {
  if (panicActive) return
  if (view === null) {
    setOverlayInteractive(false)
    hostCtx?.get('gateway')?.broadcast('overlay:view', { view: null, targetPluginId })
    return
  }
  setOverlayInteractive(true)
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
    hostCtx?.get('osBridge')?.stopAltTabHook()
    switcherController?.cancel()
    hostCtx?.get('sandboxHost')?.terminateAllTier2()
    if (desktopWindow && !desktopWindow.isDestroyed()) {
      hostCtx?.get('osBridge')?.detachFromDesktop(desktopWindow)
      desktopWindow.hide()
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

function exitPanicMode(): void {
  panicActive = false
  if (desktopWindow && !desktopWindow.isDestroyed()) {
    const { bounds } = screen.getPrimaryDisplay()
    desktopWindow.setBounds(bounds)
    desktopWindow.setFullScreen(true)
    desktopWindow.show()
    desktopWindow.focus()
  }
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
    focusWindow: (hwnd) => osBridge.focusWindow(hwnd),
    closeWindow: (hwnd) => osBridge.closeWindow(hwnd),
    setOverlayVisible: (visible) => toggleOverlayView(visible ? 'switcher' : null),
    emitState: (state) => gateway.broadcast('switcher:state', state),
    resetHookSession: () => osBridge.resetAltTabHookSession(),
    columns: 4,
  })
  switcherController = switcher

  gateway.expose('switcher.open', () => switcher.openManual())
  gateway.expose('switcher.getState', () => switcher.getState())
  gateway.expose('switcher.select', (hwnd: string) => switcher.select(hwnd))
  gateway.expose('switcher.hover', (index: number) => {
    switcher.hover(Number(index))
    return true
  })
  gateway.expose('switcher.nav', (dir: 'left' | 'right' | 'up' | 'down') => switcher.onNav(dir))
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
    gateway.broadcast('shell:open-health', {})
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
  gateway.expose('shell.quit', () => {
    isQuitting = true
    app.quit()
    return true
  })

  // Register global shortcuts inside Cordis fiber so reboot unregisters cleanly
  osBridge.registerHotkey('Alt+Space', () => {
    if (overlayInteractive) {
      toggleOverlayView(null)
    } else {
      toggleOverlayView('launcher')
    }
  })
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

  // Auto-attach desktop layer if configured
  const merged = await configPatch.getMerged()
  if (merged.desktopAttach === 'auto' && desktopWindow && !desktopWindow.isDestroyed() && !isSmokeTest) {
    osBridge.attachToDesktop(desktopWindow)
  }

  // Start native Win32 WH_KEYBOARD_LL Alt+Tab takeover helper when enabled
  if (process.platform === 'win32' && !isSmokeTest && merged.altTabTakeover) {
    osBridge.startAltTabHook(nativeHookPath, (ev) => {
      if (panicActive) return
      if (ev.type === 'alt-tab') {
        void switcher.onAltTab(ev.shift)
      } else if (ev.type === 'nav') {
        switcher.onNav(ev.dir)
      } else if (ev.type === 'alt-release') {
        switcher.onAltRelease()
      } else if (ev.type === 'cancel') {
        switcher.cancel()
      }
    })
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
  hostCtx.get('gateway')?.broadcast('host:rebooted', { ts: Date.now() })
}

function createTray(): void {
  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#0f172a"/><circle cx="16" cy="16" r="8" fill="none" stroke="#38bdf8" stroke-width="3"/><circle cx="16" cy="16" r="3" fill="#e879f9"/></svg>`
  const icon = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svgIcon).toString('base64')}`
  )
  tray = new Tray(icon.resize({ width: 16, height: 16 }))
  tray.setToolTip('superagent Desktop Shell')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: '显示桌面 (Exit Panic)',
        click: () => exitPanicMode(),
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
        label: '窗口切换器 (Alt+Tab)',
        click: () => {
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

  const allOk = Object.values(checks).every(Boolean)
  const clockState = ctx.sandboxHost.getPlugin('builtin.clock-note')
  console.log(
    JSON.stringify(
      {
        smoke: allOk ? 'PASSED' : 'FAILED',
        checks,
        displayBounds: primaryBounds,
        windowBounds: winBounds,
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
  desktopWindow = createDesktopWindow()
  overlayWindow = createOverlayWindow()

  screen.on('display-metrics-changed', () => {
    const { bounds } = screen.getPrimaryDisplay()
    if (desktopWindow && !desktopWindow.isDestroyed() && !hostCtx?.get('osBridge')?.getDesktopAttachStatus().attached) {
      desktopWindow.setBounds(bounds)
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.setBounds(bounds)
    }
  })

  const merged = await hostCtx.configPatch.getMerged()
  if (merged.desktopAttach === 'auto' && !isSmokeTest) {
    hostCtx.osBridge.attachToDesktop(desktopWindow)
  }

  if (!isSmokeTest) {
    createTray()
  }
  startHeartbeatWatchdog('initial boot')

  if (isSmokeTest) {
    await runSmokeVerification()
  }
})

app.on('will-quit', () => {
  globalShortcut.unregisterAll()
  if (watchdogTimer) clearTimeout(watchdogTimer)
  hostCtx?.get('osBridge')?.stopAltTabHook()
  hostCtx?.get('sandboxHost')?.terminateAllTier2()
})

app.on('window-all-closed', () => {
  if (isQuitting || isSmokeTest) {
    app.quit()
  }
})
