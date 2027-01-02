import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  app,
  BrowserWindow,
  Menu,
  Tray,
  WebContentsView,
  clipboard,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
} from 'electron'
import { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_HOST_VERSION,
  DEFAULT_MONITORS_CONFIG,
  DEFAULT_SMART_OVERLAY_CONFIG,
  HOST_SDK_PROTOCOL_VERSION,
  NOTIFICATION_SLOT_ID,
  SmartOverlayConfigPatchSchema,
  THEME_PRESETS,
  buildStableOverlayDockWindows,
  computeDisplayWorkAreaPx,
  computeOverlayBottomAppBarHeightDip,
  createTranslator,
  detectRuntimeSystemLocale,
  hasMaximizedWindowOnDisplay,
  isDarkThemePreset,
  isDisplayManaged,
  isSmartOverlayMode,
  normalizeAppearanceConfig,
  normalizeSmartOverlayConfig,
  normalizeWindowRules,
  resolveDisplayTopbarMode,
  resolveEffectiveLocale,
  resolveNativeBackendMode,
  resolveThemePresetForMode,
  type ActiveOverlayTarget,
  type AgentOverlayContext,
  type AgentSettingsTab,
  type AppearanceConfig,
  type AppearanceState,
  type DeckState,
  type DesktopLayerMode,
  type DisplayMetrics,
  type MonitorsConfig,
  type NativeBackendMode,
  type NativeCoreTransport,
  type OverlayDockWindowItem,
  type OverlayViewContext,
  type PluginRect,
  type RecoverySnapshot,
  type SecondaryTopbarMode,
  type SimpleRect,
  type SmartOverlayConfig,
  type SmartOverlayConfigPatch,
  type SupportedLocale,
  type SystemTrayItem,
  type TaskbarMode,
  type ThemeTokens,
  type Translator,
  type WindowRole,
  type WindowRule,
} from '@superagent/shared'
import { registerBuiltinHostPlugins } from '@superagent/builtin-plugins/host'
import { IpcGatewayService } from './services/ipc-gateway'
import { ConfigPatchService } from './services/config-patch'
import { SecretStoreService } from './services/secret-store'
import {
  evaluateCanDeliverToActiveAgentComposer,
  evaluatePermissionCheck,
  evaluatePermissionRequest,
  type ShellPermissionOriginEnv,
} from './services/session-permissions'
import { PluginProtocolService } from './services/protocol'
import { resolveUnpackedPath } from './services/asar-path'
import { createExplorerPreviewRegistry } from './services/explorer-preview'
import { JitCompilerService, ensureEsbuildBinaryPath } from './services/jit-compiler'
import { SandboxHostService } from './services/sandbox-host'
import { OSBridgeService } from './services/os-bridge'
import {
  NATIVE_SHUTDOWN_TIMEOUT_MS,
  NamedPipeTransport,
} from './services/native-core-transport'
import { InspectHostService } from './services/inspect-host'
import { EdgeDockManagerService } from './services/edge-dock-manager'
import { WidgetWindowManagerService } from './services/widget-window-manager'
import { NotificationCenterService } from './services/notification-center'
import { NativeSystemServices } from './services/native-system-services'
import { ParkedWindowManager } from './services/parked-window-manager'
import { DockActivityTracker, type DockActivityReason } from './services/dock-activity-tracker'
import { ChatToggleController } from './services/chat-toggle-controller'
import { OverlayFocusController } from './services/overlay-focus-controller'
import {
  OverlayDrawerController,
  buildSmartOverlayHookProfile,
} from './services/overlay-drawer-controller'
import { OverlayDockManager } from './services/overlay-dock-manager'
import {
  SmartOverlayModeCoordinator,
  buildSmartOverlayTrayMenuSpec,
  shouldKeepOverlayInteractiveOnViewClose,
} from './services/smart-overlay-coordinator'
import { TopbarFullscreenController } from './services/topbar-fullscreen-controller'
import { ExternalEdgeDrawerController } from './services/external-edge-drawer-controller'
import { computeTrayPopupDimensions, resolveDetachedWorkingDir } from './services/os-bridge-helpers'
import { WM_USER_APPBAR, WM_WINDOWPOSCHANGING } from './services/win32-constants'
import { DisplayRegistry, type ElectronDisplayInput } from './services/display-registry'
import type { ParkedPreviousFocus } from './services/window-layout-manager'
import type { HostRuntimeDeps } from './types'

// 在 app.whenReady() 之前将自定义 `plugin://` 与只读预览流 `sa-preview://` 注册为特权协议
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
  {
    scheme: 'sa-preview',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
])

ensureEsbuildBinaryPath()

const explorerPreviewRegistry = createExplorerPreviewRegistry(64)

function registerExplorerPreviewFile(filePath: string, mimeType: string): string {
  return explorerPreviewRegistry.registerFile(filePath, mimeType)
}

const isSmokeTest = process.env.SUPERAGENT_SMOKE_TEST === '1'
const isLivenessTest = process.env.SUPERAGENT_LIVENESS_TEST === '1'
const repoRoot = path.resolve(__dirname, '..', '..')

const sharedRuntimeDir = path.join(repoRoot, 'out', 'shared-runtime')
const shellPreloadPath = path.join(repoRoot, 'out', 'preload', 'shell-preload.cjs')
const sandboxPreloadPath = path.join(repoRoot, 'out', 'preload', 'sandbox-preload.cjs')
const tier2WorkerPath = resolveUnpackedPath(path.join(repoRoot, 'out', 'worker', 'tier2-worker.js'))
const nativeHookPath = resolveUnpackedPath(path.join(repoRoot, 'out', 'native', 'sa-key-hook.exe'))
const nativeCorePath = resolveUnpackedPath(path.join(repoRoot, 'out', 'native', 'sa-native-core.exe'))
const nativeBackendMode: NativeBackendMode = resolveNativeBackendMode()
const appIconPath = resolveUnpackedPath(path.join(repoRoot, 'assets', 'chuan-oracle.ico'))
const trayIconPath = resolveUnpackedPath(path.join(repoRoot, 'assets', 'chuan-oracle-tray.png'))

function resolveUserdataDir(): string {
  if (process.env.SUPERAGENT_USERDATA_DIR) {
    return path.resolve(process.env.SUPERAGENT_USERDATA_DIR)
  }
  const isAsarRoot = repoRoot.toLowerCase().endsWith('.asar')
  const devDir = path.join(repoRoot, 'userdata')
  if (!isAsarRoot && (fs.existsSync(devDir) || !app.isPackaged)) {
    fs.mkdirSync(devDir, { recursive: true })
    return devDir
  }
  return path.join(app.getPath('userData'), 'userdata')
}

function detachProcessCwdFromInstallDir(): void {
  if (!app.isPackaged && !repoRoot.toLowerCase().endsWith('.asar')) return
  try {
    const nextCwd = resolveDetachedWorkingDir({
      currentCwd: process.cwd(),
      installDir: path.dirname(process.execPath),
      homeDir: os.homedir(),
      userdataDir: resolveUserdataDir(),
      tempDir: os.tmpdir(),
    })
    if (nextCwd) {
      process.chdir(nextCwd)
    }
  } catch {
    // 切离安装目录失败时保持原有工作目录，不得阻断启动
  }
}
detachProcessCwdFromInstallDir()

const TOPBAR_HEIGHT = 40
/**
 * “浮层开始关闭”到隐藏浮层窗口之间的宽限期，以便渲染进程完成退出动画。
 * 需保持大于 builtin-plugins `motion.ts` 中的 `MOTION_EXIT_MS` (140ms)，
 * 并为关闭广播到达预留足够余量。
 */
const OVERLAY_EXIT_GRACE_MS = 180

/**
 * 浮层窗口收缩至面板大小时在四周保留的透明边距，防止面板阴影被裁剪。
 */
const OVERLAY_PANEL_MARGIN = 88

interface DisplayShellBundle {
  displayId: string
  displayKey: string
  topbarMode: SecondaryTopbarMode
  desktopWindow: BrowserWindow | null
  topbarWindow: BrowserWindow | null
  overlayWindow: BrowserWindow | null
  agentHomeWindow: BrowserWindow | null
  agentHomeBoundsMode: 'hidden' | 'full' | 'peek'
  agentHomeSlideTimer: NodeJS.Timeout | null
  pendingSlideDeckState: DeckState | null
  agentHomeWaDip: SimpleRect | null
  pendingAgentHomeContext: AgentOverlayContext | null
  overlayInteractive: boolean
  passiveOverlayVisible: boolean
  currentSnapActive: boolean
  currentFocusBorderActive: boolean
  overlayHideTimer: NodeJS.Timeout | null
  pinDesktopTimer: NodeJS.Timeout | null
  enforceTopbarTimer: NodeJS.Timeout | null
  topbarSuppressedByFullscreen: boolean
  desktopCanvasInteractive: boolean
  desktopNoActivate: boolean
}

interface DisplayShellSnapshot {
  boundsDip: SimpleRect
  boundsPx: SimpleRect
  scaleFactor: number
  topbarMode: SecondaryTopbarMode
  statusbarEnabled: boolean
}

const displayRegistry = new DisplayRegistry()
const shellBundles = new Map<string, DisplayShellBundle>()
const displayShellSnapshots = new Map<string, DisplayShellSnapshot>()
let monitorsConfig: MonitorsConfig = { ...DEFAULT_MONITORS_CONFIG, perMonitor: {} }
let currentWindowRules: WindowRule[] = normalizeWindowRules()
let notificationEdgeDockPrewarmTimer: NodeJS.Timeout | null = null

const externalEdgeDrawerController = new ExternalEdgeDrawerController({
  isEnabled: () =>
    !smartOverlayModeActive && !isSmokeTest && !isLivenessTest && !panicActive && process.platform === 'win32',
  getDisplays: () =>
    displayRegistry.list().map((d) => {
      const topbarMode = isShellPluginEnabled('plugin-statusbar')
        ? resolveDisplayTopbarMode(d, monitorsConfig)
        : 'none'
      return {
        id: d.id,
        boundsDip: d.boundsDip,
        boundsPx: d.boundsPx,
        workAreaPx: computeDisplayWorkAreaPx(d, {
          taskbarMode,
          topbarMode,
          topbarHeightDip: TOPBAR_HEIGHT,
        }),
        scaleFactor: d.scaleFactor || 1,
      }
    }),
  getTopbars: () => {
    const osb = hostCtx?.get('osBridge')
    const statusbarEnabled = isShellPluginEnabled('plugin-statusbar')
    const out: Array<{
      displayId: string
      hwnd: string
      visible: boolean
      suppressedByFullscreen: boolean
    }> = []
    for (const bundle of shellBundles.values()) {
      const win = bundle.topbarWindow
      if (!statusbarEnabled || bundle.topbarMode === 'none' || !win || win.isDestroyed()) continue
      const hwnd = osb?.getWindowHandleString(win)
      if (!hwnd) continue
      out.push({
        displayId: bundle.displayId,
        hwnd,
        visible: win.isVisible(),
        suppressedByFullscreen: bundle.topbarSuppressedByFullscreen,
      })
    }
    return out
  },
  getWindowRules: () => currentWindowRules,
  scanTopmostBand: (shellHwnds) =>
    hostCtx?.get('osBridge')?.scanTopmostBand(shellHwnds) ?? {
      externalWindows: [],
      shellZByHwnd: new Map(),
    },
  placeDrawerAfterTopbar: (drawerHwnd, topbarHwnd) =>
    Boolean(hostCtx?.get('osBridge')?.placeExternalWindowAfter(drawerHwnd, topbarHwnd)),
  onRaiseTopbarFallback: (displayId) => {
    const bundle = shellBundles.get(displayId)
    if (
      bundle?.topbarWindow &&
      !bundle.topbarWindow.isDestroyed() &&
      !bundle.topbarSuppressedByFullscreen
    ) {
      hostCtx?.get('osBridge')?.enforceTopAppBarBounds(bundle.topbarWindow, displayId, {
        forceTopmost: true,
      })
      hostCtx?.get('edgeDock')?.raiseAboveTopbar(displayId)
    }
  },
  onTrackedHwndsChanged: (hwnds) => {
    hostCtx?.get('osBridge')?.setExternalEdgeDrawerHwnds(hwnds)
  },
  onIndicatorsChanged: (byDisplay) => {
    const edgeDock = hostCtx?.get('edgeDock')
    for (const displayId of shellBundles.keys()) {
      edgeDock?.setExternalOccupiedSpans(
        displayId,
        (byDisplay[displayId] ?? []).map((d) => d.spanDip)
      )
    }
    hostCtx?.get('gateway')?.broadcast('shell:external-edge-drawers', { byDisplay })
  },
})

const topbarFullscreenController = new TopbarFullscreenController({
  isEnabled: () => !smartOverlayModeActive && !isSmokeTest && !panicActive && process.platform === 'win32',
  isStatusbarEnabled: () => isShellPluginEnabled('plugin-statusbar'),
  listBundles: () =>
    Array.from(shellBundles.values(), (bundle) => ({
      displayId: bundle.displayId,
      topbarMode: bundle.topbarMode,
      topbarWindow: bundle.topbarWindow,
      get topbarSuppressedByFullscreen() {
        return bundle.topbarSuppressedByFullscreen
      },
      set topbarSuppressedByFullscreen(value: boolean) {
        bundle.topbarSuppressedByFullscreen = value
      },
      clearEnforceTimer() {
        if (bundle.enforceTopbarTimer) {
          clearTimeout(bundle.enforceTopbarTimer)
          bundle.enforceTopbarTimer = null
        }
      },
    })),
  isShellWorkAreaActiveOnDisplay: (displayId) => {
    if (isExplorerDeckOpen() && explorerDisplayId === displayId) return true
    const bundle = shellBundles.get(displayId)
    return Boolean(
      bundle &&
        bundle.agentHomeBoundsMode === 'full' &&
        bundle.agentHomeWindow &&
        !bundle.agentHomeWindow.isDestroyed() &&
        bundle.agentHomeWindow.isVisible() &&
        BrowserWindow.getFocusedWindow() === bundle.agentHomeWindow
    )
  },
  getDisplayBoundsPx: (displayId) => getDisplayOrFallback(displayId).boundsPx,
  isDisplayCoveredByFullscreenWindow: (boundsPx) =>
    Boolean(hostCtx?.get('osBridge')?.isDisplayCoveredByFullscreenWindow(boundsPx)),
  onRestoreTopbar: (adapter) => {
    const win = adapter.topbarWindow
    if (!win || win.isDestroyed() || panicActive || isSmokeTest) return
    win.showInactive()
    win.setAlwaysOnTop(true, 'screen-saver')
    hostCtx?.get('osBridge')?.enforceTopAppBarBounds(win as BrowserWindow, adapter.displayId, {
      forceTopmost: true,
    })
    hostCtx?.get('edgeDock')?.raiseAboveTopbar(adapter.displayId)
  },
  onFullscreenSignal: () => {
    hostCtx?.get('edgeDock')?.syncFullscreenSuppression()
  },
})

let recoveryWindow: BrowserWindow | null = null
let agentSettingsWindow: BrowserWindow | null = null
let pendingAgentSettingsTab: AgentSettingsTab | null = null
let explorerWindow: BrowserWindow | null = null
let explorerDisplayId: string | null = null
let explorerCloseTimer: NodeJS.Timeout | null = null
let explorerReadyTimer: NodeJS.Timeout | null = null
let revealPendingExplorerWindow: (() => void) | null = null
let explorerClosing = false
let pendingExplorerOpenPath: string | null = null
let prevFocusBeforeExplorer:
  | { kind: 'agent-home'; displayId: string }
  | { kind: 'external'; hwnd: string }
  | { kind: 'desktop'; displayId: string }
  | null = null
let tray: Tray | null = null
let trayPopupWindow: BrowserWindow | null = null
let trayPopupOpen = false
let trayPopupOpenedAt = 0
let trayPopupHiddenAt = 0
let trayPopupLastItems: SystemTrayItem[] = []
let cachedOwnTrayIconDataUrl: string | undefined
let hostCtx: Context | null = null
let watchdogTimer: NodeJS.Timeout | null = null
let topbarSyncTimer: NodeJS.Timeout | null = null
let taskbarResyncTimer: NodeJS.Timeout | null = null
let displayReconcileTimer: NodeJS.Timeout | null = null
let sessionLockedOrSuspended = false
let voiceEscapeShortcutRegistered = false
let pendingDisplayReconcileReason: string | null = null
let displayReconcileSeq = 0
let heartbeatReceived = false
let panicActive = false
let currentTheme: ThemeTokens = THEME_PRESETS['flat-light']
let currentAppearance: AppearanceConfig = { ...DEFAULT_APPEARANCE_CONFIG }
let nativeThemeListenerAttached = false
let occupiedRects: Array<{ id: string; rect: PluginRect }> = []
let lastRecoverySnapshot: RecoverySnapshot | null = null
let activeOverlayDisplayId: string | null = null
let activeOverlayView: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null = null
let lastOutsideDismissAt = 0
let nativeDialogOpenCount = 0
let activeOverlayContext: OverlayViewContext | null = null
let desktopLayerMode: DesktopLayerMode = 'bottom-lock'
let taskbarMode: TaskbarMode = 'immersive'
let shellTaskbarTakeoverApplied = false
let altTabTakeoverEnabled = true
let winDTakeover = true
let trayBackendMode: 'proxy' | 'uia-legacy' = 'proxy'
let osdTakeoverEnabled = false
let smartOverlayModeActive = false
let smartOverlayConfig: SmartOverlayConfig = structuredClone(DEFAULT_SMART_OVERLAY_CONFIG)
let overlayPromptActive = false
let overlayDockWindowOrder: string[] = []
let overlayDockLastActiveHwnd: string | null = null
let overlayDockWindowsTimer: NodeJS.Timeout | null = null
let overlayDockIconHydrating = false
let altEHotkeyDisposer: (() => void) | null = null
let shutdownCleaned = false
let shutdownCompleted = false
let isQuitting = false
let sharedNativeTransport: NativeCoreTransport | null = null
let shellPluginEnabled: Record<string, boolean> = {}
let shellConfigSyncSeq = 0
let overlayContextSeq = 0

/**
 * 由主题 Token 派生 Electron 窗口底色，避免窗口创建与主题切换时闪色。
 * 窗口底色不再硬编码，统一跟随 `--desk-bg-solid`。
 */
function themeWindowBackgroundColor(tokens: ThemeTokens = currentTheme): string {
  const raw = tokens['--desk-bg-solid']
  return /^#[0-9a-fA-F]{3,8}$/.test(raw) ? raw : '#ffffff'
}

function getParkedWorkAreaDip(displayId: string): SimpleRect {
  const display = getDisplayOrFallback(displayId)
  const topbarMode = resolveDisplayTopbarMode(display, monitorsConfig)
  const waPx = computeDisplayWorkAreaPx(display, {
    taskbarMode,
    topbarMode,
    topbarHeightDip: TOPBAR_HEIGHT,
  })
  const sf = display.scaleFactor || 1
  return {
    x: Math.round(display.boundsDip.x + (waPx.x - display.boundsPx.x) / sf),
    y: Math.round(display.boundsDip.y + (waPx.y - display.boundsPx.y) / sf),
    w: Math.max(320, Math.round(waPx.w / sf)),
    h: Math.max(240, Math.round(waPx.h / sf)),
  }
}

const parkedWindowManager = new ParkedWindowManager({
  BrowserWindow,
  loadWindowUrl: (win, role, params) => loadWindowUrl(win, role, params),
  shellPreloadPath,
  getWorkAreaDip: getParkedWorkAreaDip,
  getDisplayScaleFactor: (displayId) => getDisplayOrFallback(displayId).scaleFactor || 1,
  getDisplayOriginDip: (displayId) => {
    const d = getDisplayOrFallback(displayId)
    return { x: d.boundsDip.x, y: d.boundsDip.y }
  },
  getDisplayOriginPx: (displayId) => {
    const d = getDisplayOrFallback(displayId)
    return { x: d.boundsPx.x, y: d.boundsPx.y }
  },
  getOsBridge: () => hostCtx?.get('osBridge'),
  onExternalBlur: () => {
    hostCtx?.get('wm')?.deckBlurParkedFocus(false)
  },
  isDisabled: () => isSmokeTest || isLivenessTest || panicActive,
})

const dockActivityTracker = new DockActivityTracker({
  getCursorPoint: () => {
    try {
      const pt = screen.getCursorScreenPoint()
      return { x: pt.x, y: pt.y }
    } catch {
      return null
    }
  },
  resolveDisplayIdForPoint: (pt) => {
    try {
      return String(screen.getDisplayNearestPoint(pt).id)
    } catch {
      return null
    }
  },
  resolveFocusedDisplayId: () =>
    getFocusedShellDisplayId() ?? hostCtx?.get('osBridge')?.getFocusedWindowDisplayId() ?? null,
  listDisplayIds: () => displayRegistry.listIds(),
  getPrimaryDisplayId: () => getPrimaryDisplayId(),
  onActiveDisplayChanged: (displayId, reason) => {
    if (smartOverlayModeActive) {
      overlayDockManager.setActiveDisplay(displayId)
    }
    hostCtx?.get('gateway')?.broadcast('shell:active-dock-display', { displayId, reason })
  },
  idleBackoffMs: 250,
  idleAfterMs: 2000,
})

function getParkedPreviousFocus(): ParkedPreviousFocus | null {
  const focused = BrowserWindow.getFocusedWindow()
  if (!focused || focused.isDestroyed() || parkedWindowManager.isParkedWindow(focused)) {
    return null
  }
  if (explorerWindow === focused) {
    return { kind: 'explorer', displayId: explorerDisplayId ?? undefined }
  }
  for (const bundle of shellBundles.values()) {
    if (bundle.agentHomeWindow === focused) {
      return { kind: 'agent-home', displayId: bundle.displayId }
    }
    if (bundle.desktopWindow === focused) {
      return { kind: 'desktop', displayId: bundle.displayId }
    }
  }
  return null
}

function restoreParkedPreviousFocus(prev: ParkedPreviousFocus): void {
  if (prev.kind === 'explorer') {
    if (explorerWindow && !explorerWindow.isDestroyed()) {
      revealAndFocusExplorerWindow(explorerWindow)
    }
    return
  }
  if (prev.kind === 'agent-home') {
    focusAgentHome(prev.displayId)
    return
  }
  if (prev.kind === 'desktop') {
    const bundle = shellBundles.get(prev.displayId) ?? getPrimaryBundle()
    if (bundle?.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
      bundle.desktopWindow.show()
      bundle.desktopWindow.focus()
    }
    return
  }
  if (prev.kind === 'window') {
    const osb = hostCtx?.get('osBridge')
    const alive = osb?.isExternalWindowAlive(prev.hwnd) ?? false
    if (alive) {
      osb?.focusWindow(prev.hwnd)
      return
    }
    const ds = hostCtx?.get('wm')?.getDeckState(prev.displayId)
    if (ds?.activeHwnd) {
      osb?.focusWindow(ds.activeHwnd)
    } else if (ds?.hasHome) {
      focusAgentHome(prev.displayId)
    }
  }
}

function getOverlayTargetPluginId(ctx: OverlayViewContext | null): string | undefined {
  return ctx && 'targetPluginId' in ctx ? ctx.targetPluginId : undefined
}

function asAgentOverlayContext(ctx: OverlayViewContext | null): AgentOverlayContext | null {
  if (!ctx) return null
  if ('initialQuery' in ctx || 'skipAutoListen' in ctx) return null
  return ctx as AgentOverlayContext
}

function normalizeOverlayContext(
  targetOrContext?: string | OverlayViewContext | null
): OverlayViewContext | null {
  if (!targetOrContext) return null
  const nonce = ++overlayContextSeq
  if (typeof targetOrContext === 'string') {
    return { targetPluginId: targetOrContext, action: 'modify', nonce }
  }
  return { ...targetOrContext, nonce: targetOrContext.nonce ?? nonce }
}

function isShellPluginEnabled(pluginId: string): boolean {
  return shellPluginEnabled[pluginId] !== false
}

function isOverlayViewAllowed(view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health'): boolean {
  if (view === 'launcher' || view === 'launchpad') return isShellPluginEnabled('plugin-launcher')
  if (view === 'agent') return isShellPluginEnabled('plugin-agent')
  if (view === 'switcher') {
    return isShellPluginEnabled('plugin-window-switcher') && Boolean(hostCtx?.get('switcher'))
  }
  return true
}

function normalizeMonitorsConfig(raw: unknown): MonitorsConfig {
  const src = (raw && typeof raw === 'object' ? raw : {}) as Partial<MonitorsConfig>
  return {
    ...DEFAULT_MONITORS_CONFIG,
    ...src,
    perMonitor: { ...(src.perMonitor ?? {}) },
  }
}

function cloneRect(r: SimpleRect): SimpleRect {
  return { x: r.x, y: r.y, w: r.w, h: r.h }
}

function setWindowBoundsDipSafe(win: BrowserWindow, bounds: SimpleRect): void {
  if (win.isDestroyed()) return
  const target = {
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.w)),
    height: Math.max(1, Math.round(bounds.h)),
  }
  win.setBounds(target)
  const actual = win.getBounds()
  if (
    Math.abs(actual.x - target.x) > 1 ||
    Math.abs(actual.y - target.y) > 1 ||
    Math.abs(actual.width - target.width) > 1 ||
    Math.abs(actual.height - target.height) > 1
  ) {
    win.setBounds(target)
  }
}

function displaysTopologyEqual(
  a: readonly DisplayMetrics[],
  b: readonly DisplayMetrics[]
): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (
      x.id !== y.id ||
      x.isPrimary !== y.isPrimary ||
      x.scaleFactor !== y.scaleFactor ||
      x.deviceName !== y.deviceName ||
      !rectsEqual(x.boundsDip, y.boundsDip) ||
      !rectsEqual(x.boundsPx, y.boundsPx) ||
      !rectsEqual(x.workAreaDip, y.workAreaDip) ||
      !rectsEqual(x.workAreaPx, y.workAreaPx)
    ) {
      return false
    }
  }
  return true
}

function doesWin32MonitorsDifferFromRegistry(osb: OSBridgeService): boolean {
  const win32Monitors = osb.listWin32Monitors()
  if (win32Monitors.length === 0) return false
  const current = displayRegistry.list()
  if (win32Monitors.length !== current.length) return true
  if (current.some((d) => !d.deviceName)) return true
  for (const m of win32Monitors) {
    const needle = m.deviceName.toLowerCase()
    const match = current.find((d) => (d.deviceName ?? '').toLowerCase() === needle)
    if (
      !match ||
      match.isPrimary !== Boolean(m.isPrimary) ||
      !rectsEqual(match.boundsPx, m.boundsPx)
    ) {
      return true
    }
  }
  return false
}

function rectsEqual(a: SimpleRect, b: SimpleRect): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h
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
      const prevExplorerEnabled = isShellPluginEnabled('plugin-file-explorer')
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

      const nextExplorerEnabled = isShellPluginEnabled('plugin-file-explorer')
      if (!nextExplorerEnabled && explorerWindow && !explorerWindow.isDestroyed()) {
        closeExplorerDeck({ immediate: true, restoreFocus: false })
      }
      if (prevExplorerEnabled !== nextExplorerEnabled) {
        ctx.get('wm')?.syncTilingHotkeys()
        refreshTrayMenu()
      }

      const prevMonitorsKey = JSON.stringify(monitorsConfig)
      const nextMonitors = normalizeMonitorsConfig(merged.monitors)
      if (JSON.stringify(nextMonitors) !== prevMonitorsKey) {
        monitorsConfig = nextMonitors
        scheduleDisplayReconcile('monitors-config')
      }

      const prevWindowRulesKey = JSON.stringify(currentWindowRules)
      const nextWindowRules = normalizeWindowRules(merged.windowRules)
      if (JSON.stringify(nextWindowRules) !== prevWindowRulesKey) {
        currentWindowRules = nextWindowRules
        externalEdgeDrawerController.sync()
      }

      const nextSmartOverlay = normalizeSmartOverlayConfig(
        merged.smartOverlay,
        merged.deck?.pagerSide
      )
      if (JSON.stringify(nextSmartOverlay) !== JSON.stringify(smartOverlayConfig)) {
        smartOverlayConfig = nextSmartOverlay
        if (smartOverlayModeActive) {
          overlayDrawerController.setConfig(smartOverlayConfig)
          overlayDockManager.setConfig(smartOverlayConfig)
          void ctx.get('widgetWindows')?.setConfig(smartOverlayConfig)
        }
      }

      const nextTrayBackend = merged.trayBackend ?? 'proxy'
      if (nextTrayBackend !== trayBackendMode) {
        trayBackendMode = nextTrayBackend
        ctx.get('osBridge')?.setTrayBackend(trayBackendMode)
      }
      const nextOsdTakeover = Boolean(merged.osdTakeover)
      if (nextOsdTakeover !== osdTakeoverEnabled) {
        osdTakeoverEnabled = nextOsdTakeover
        if (!smartOverlayModeActive) {
          ctx.get('osBridge')?.setOsdTakeoverEnabled(osdTakeoverEnabled)
        }
      }

      const nextStatusbarEnabled = isShellPluginEnabled('plugin-statusbar')
      if (!smartOverlayModeActive && prevStatusbarEnabled !== nextStatusbarEnabled) {
        if (!nextStatusbarEnabled) {
          for (const [displayId, bundle] of shellBundles) {
            bundle.topbarSuppressedByFullscreen = false
            ctx.get('osBridge')?.unregisterTopAppBar(displayId)
            bundle.topbarWindow?.hide()
          }
          topbarFullscreenController.syncPoll()
          externalEdgeDrawerController.sync()
          externalEdgeDrawerController.syncPoll()
        } else if (!isSmokeTest && !panicActive) {
          for (const bundle of shellBundles.values()) {
            if (
              bundle.topbarWindow &&
              !bundle.topbarWindow.isDestroyed() &&
              !bundle.topbarSuppressedByFullscreen
            ) {
              bundle.topbarWindow.showInactive()
              syncTopbarAppBar(bundle, false)
            }
          }
          topbarFullscreenController.sync()
          topbarFullscreenController.syncPoll()
          externalEdgeDrawerController.sync()
          externalEdgeDrawerController.syncPoll()
        }
        scheduleDisplayReconcile('statusbar-plugin-toggle')
      }
    })
    .catch(() => undefined)
}

function loadWindowUrl(
  win: BrowserWindow,
  role:
    | 'desktop'
    | 'topbar'
    | 'overlay'
    | 'recovery'
    | 'agent-home'
    | 'agent-settings'
    | 'explorer'
    | 'edge-dock'
    | 'parked-window'
    | 'tray-popup'
    | 'overlay-dock'
    | 'widget-window',
  params?: Record<string, string>
): void {
  const search = params && Object.keys(params).length > 0 ? `?${new URLSearchParams(params).toString()}` : ''
  const hash = `${role}${search}`
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    void win.loadURL(`${devUrl}#${hash}`)
  } else {
    void win.loadFile(path.join(repoRoot, 'out', 'renderer', 'index.html'), { hash })
  }
}

function resolveShellWindowRoleByWebContentsId(webContentsId: number): WindowRole | null {
  for (const bundle of shellBundles.values()) {
    if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed() && bundle.desktopWindow.webContents.id === webContentsId) {
      return 'desktop'
    }
    if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed() && bundle.topbarWindow.webContents.id === webContentsId) {
      return 'topbar'
    }
    if (bundle.overlayWindow && !bundle.overlayWindow.isDestroyed() && bundle.overlayWindow.webContents.id === webContentsId) {
      return 'overlay'
    }
    if (bundle.agentHomeWindow && !bundle.agentHomeWindow.isDestroyed() && bundle.agentHomeWindow.webContents.id === webContentsId) {
      return 'agent-home'
    }
  }
  if (explorerWindow && !explorerWindow.isDestroyed() && explorerWindow.webContents.id === webContentsId) {
    return 'explorer'
  }
  if (agentSettingsWindow && !agentSettingsWindow.isDestroyed() && agentSettingsWindow.webContents.id === webContentsId) {
    return 'agent-settings'
  }
  if (trayPopupWindow && !trayPopupWindow.isDestroyed() && trayPopupWindow.webContents.id === webContentsId) {
    return 'tray-popup'
  }
  const overlayDockWin = overlayDockManager.getWindow() as BrowserWindow | null
  if (overlayDockWin && !overlayDockWin.isDestroyed() && overlayDockWin.webContents.id === webContentsId) {
    return 'overlay-dock'
  }
  for (const dockWin of hostCtx?.get('edgeDock')?.getWindows() ?? []) {
    if (!dockWin.isDestroyed() && dockWin.webContents.id === webContentsId) {
      return 'edge-dock'
    }
  }
  for (const widgetWin of hostCtx?.get('widgetWindows')?.getWindows() ?? []) {
    if (!widgetWin.isDestroyed() && widgetWin.webContents.id === webContentsId) {
      return 'widget-window'
    }
  }
  for (const parkedWin of parkedWindowManager.getWindows()) {
    if (!parkedWin.isDestroyed() && parkedWin.webContents.id === webContentsId) {
      return 'parked-window'
    }
  }
  if (recoveryWindow && !recoveryWindow.isDestroyed() && recoveryWindow.webContents.id === webContentsId) {
    return 'recovery'
  }
  return null
}

function createShellPermissionEnv(): ShellPermissionOriginEnv {
  return {
    devRendererUrl: process.env.ELECTRON_RENDERER_URL,
    rendererHtmlPath: path.join(repoRoot, 'out', 'renderer', 'index.html'),
    resolveWindowRole: resolveShellWindowRoleByWebContentsId,
  }
}

function getAllWindows(): BrowserWindow[] {
  const out: BrowserWindow[] = []
  for (const bundle of shellBundles.values()) {
    for (const win of [
      bundle.desktopWindow,
      bundle.topbarWindow,
      bundle.overlayWindow,
      bundle.agentHomeWindow,
    ]) {
      if (win && !win.isDestroyed()) out.push(win)
    }
  }
  if (explorerWindow && !explorerWindow.isDestroyed()) out.push(explorerWindow)
  if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) out.push(agentSettingsWindow)
  if (trayPopupWindow && !trayPopupWindow.isDestroyed()) out.push(trayPopupWindow)
  const overlayDockWin = overlayDockManager.getWindow() as BrowserWindow | null
  if (overlayDockWin && !overlayDockWin.isDestroyed()) out.push(overlayDockWin)
  for (const dockWin of hostCtx?.get('edgeDock')?.getWindows() ?? []) {
    if (!dockWin.isDestroyed()) out.push(dockWin)
  }
  for (const widgetWin of hostCtx?.get('widgetWindows')?.getWindows() ?? []) {
    if (!widgetWin.isDestroyed()) out.push(widgetWin)
  }
  for (const parkedWin of parkedWindowManager.getWindows()) {
    if (!parkedWin.isDestroyed()) out.push(parkedWin)
  }
  if (recoveryWindow && !recoveryWindow.isDestroyed()) out.push(recoveryWindow)
  return out
}

function clearBundleTimers(bundle: DisplayShellBundle): void {
  if (bundle.pinDesktopTimer) {
    clearTimeout(bundle.pinDesktopTimer)
    bundle.pinDesktopTimer = null
  }
  if (bundle.enforceTopbarTimer) {
    clearTimeout(bundle.enforceTopbarTimer)
    bundle.enforceTopbarTimer = null
  }
  if (bundle.overlayHideTimer) {
    clearTimeout(bundle.overlayHideTimer)
    bundle.overlayHideTimer = null
  }
  if (bundle.agentHomeSlideTimer) {
    clearTimeout(bundle.agentHomeSlideTimer)
    bundle.agentHomeSlideTimer = null
  }
}

function clearWindowGuardTimers(): void {
  for (const bundle of shellBundles.values()) {
    clearBundleTimers(bundle)
  }
  if (topbarSyncTimer) {
    clearTimeout(topbarSyncTimer)
    topbarSyncTimer = null
  }
  if (taskbarResyncTimer) {
    clearTimeout(taskbarResyncTimer)
    taskbarResyncTimer = null
  }
  if (displayReconcileTimer) {
    clearTimeout(displayReconcileTimer)
    displayReconcileTimer = null
  }
  if (notificationEdgeDockPrewarmTimer) {
    clearTimeout(notificationEdgeDockPrewarmTimer)
    notificationEdgeDockPrewarmTimer = null
  }
  topbarFullscreenController.stop()
  externalEdgeDrawerController.stop()
}

function syncDisplayRegistry(osb?: OSBridgeService): DisplayMetrics[] {
  let electronDisplays: ElectronDisplayInput[] = []
  try {
    const primaryId = screen.getPrimaryDisplay().id
    electronDisplays = screen.getAllDisplays().map((d) => ({
      id: d.id,
      label: d.label,
      isPrimary: d.id === primaryId,
      bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
      workArea: { x: d.workArea.x, y: d.workArea.y, width: d.workArea.width, height: d.workArea.height },
      scaleFactor: d.scaleFactor,
    }))
  } catch {
    electronDisplays = []
  }
  let win32Monitors: Array<{
    hmonitor: string
    deviceName: string
    isPrimary: boolean
    boundsPx: SimpleRect
    workAreaPx: SimpleRect
    scaleFactor: number
  }> = []
  try {
    win32Monitors = osb?.listWin32Monitors() ?? []
  } catch {
    win32Monitors = []
  }
  const displays = displayRegistry.sync(
    electronDisplays,
    win32Monitors.length > 0 ? win32Monitors : undefined
  )
  osb?.setDisplaySnapshot(displays)
  return displays
}

function synthesizePrimaryDisplay(): DisplayMetrics {
  const d = screen.getPrimaryDisplay()
  const sf = d.scaleFactor || 1
  const boundsDip: SimpleRect = { x: d.bounds.x, y: d.bounds.y, w: d.bounds.width, h: d.bounds.height }
  const workAreaDip: SimpleRect = {
    x: d.workArea.x,
    y: d.workArea.y,
    w: d.workArea.width,
    h: d.workArea.height,
  }
  const boundsPx: SimpleRect = {
    x: Math.round(d.bounds.x * sf),
    y: Math.round(d.bounds.y * sf),
    w: Math.round(d.bounds.width * sf),
    h: Math.round(d.bounds.height * sf),
  }
  const workAreaPx: SimpleRect = {
    x: Math.round(d.workArea.x * sf),
    y: Math.round(d.workArea.y * sf),
    w: Math.round(d.workArea.width * sf),
    h: Math.round(d.workArea.height * sf),
  }
  return {
    id: String(d.id),
    displayKey: `display-${boundsPx.w}x${boundsPx.h}`,
    isPrimary: true,
    boundsDip,
    workAreaDip,
    boundsPx,
    workAreaPx,
    scaleFactor: sf,
  }
}

function getDisplayOrFallback(displayId?: string): DisplayMetrics {
  if (displayId) {
    const found = displayRegistry.getById(displayId)
    if (found) return found
  }
  const primary = displayRegistry.getPrimary()
  if (primary) return primary
  return synthesizePrimaryDisplay()
}

function getPrimaryDisplayId(): string {
  const primary = displayRegistry.getPrimary()
  if (primary) return primary.id
  try {
    return String(screen.getPrimaryDisplay().id)
  } catch {
    return 'primary'
  }
}

function getPrimaryBundle(): DisplayShellBundle | null {
  const primaryId = getPrimaryDisplayId()
  return shellBundles.get(primaryId) ?? shellBundles.values().next().value ?? null
}

function buildTopbarModesMap(): Record<string, SecondaryTopbarMode> {
  const modes: Record<string, SecondaryTopbarMode> = {}
  for (const display of displayRegistry.list()) {
    const bundle = shellBundles.get(display.id)
    modes[display.id] = bundle?.topbarMode ?? resolveDisplayTopbarMode(display, monitorsConfig)
  }
  for (const [displayId, bundle] of shellBundles) {
    if (!(displayId in modes)) modes[displayId] = bundle.topbarMode
  }
  return modes
}

function schedulePinDesktopBottom(bundle: DisplayShellBundle, delayMs = 30): void {
  if (bundle.pinDesktopTimer) clearTimeout(bundle.pinDesktopTimer)
  bundle.pinDesktopTimer = setTimeout(() => {
    bundle.pinDesktopTimer = null
    if (isSmokeTest || panicActive || desktopLayerMode !== 'bottom-lock') return
    pinDesktopBottom(bundle)
  }, delayMs)
}

function scheduleEnforceTopbar(bundle: DisplayShellBundle, delayMs = 50): void {
  if (bundle.topbarSuppressedByFullscreen) return
  if (bundle.enforceTopbarTimer) clearTimeout(bundle.enforceTopbarTimer)
  bundle.enforceTopbarTimer = setTimeout(() => {
    bundle.enforceTopbarTimer = null
    const win = bundle.topbarWindow
    if (isSmokeTest || panicActive || bundle.topbarSuppressedByFullscreen || !win || win.isDestroyed()) return
    hostCtx?.get('osBridge')?.enforceTopAppBarBounds(win, bundle.displayId)
    hostCtx?.get('edgeDock')?.raiseAboveTopbar(bundle.displayId)
  }, delayMs)
}

function pinDesktopBottom(bundle: DisplayShellBundle): void {
  const win = bundle.desktopWindow
  if (!win || win.isDestroyed()) return
  const display = getDisplayOrFallback(bundle.displayId)
  hostCtx
    ?.get('osBridge')
    ?.pinWindowToBottom(win, display.boundsDip, display.scaleFactor, display.boundsPx)
}

function pinAllDesktopsBottom(): void {
  for (const bundle of shellBundles.values()) {
    pinDesktopBottom(bundle)
  }
}

function syncDesktopActivationPolicy(
  bundle: DisplayShellBundle,
  explicitDeckState?: DeckState | null
): void {
  const win = bundle.desktopWindow
  if (!win || win.isDestroyed() || isSmokeTest) return
  const osb = hostCtx?.get('osBridge')
  if (!osb) return
  const ds =
    explicitDeckState !== undefined
      ? explicitDeckState
      : (hostCtx?.get('wm')?.getDeckState(bundle.displayId) ?? null)
  const shouldNoActivate =
    !panicActive &&
    desktopLayerMode === 'bottom-lock' &&
    !bundle.desktopCanvasInteractive &&
    Boolean(ds?.active && ds.phase === 'deck')
  bundle.desktopNoActivate = shouldNoActivate
  osb.setWindowNoActivate(win, shouldNoActivate)
}

function syncAllDesktopActivationPolicies(): void {
  for (const bundle of shellBundles.values()) {
    syncDesktopActivationPolicy(bundle)
  }
}

function applyDesktopLayerForBundle(bundle: DisplayShellBundle, display: DisplayMetrics): void {
  if (isSmokeTest || panicActive) return
  const osb = hostCtx?.get('osBridge')
  const win = bundle.desktopWindow
  if (!osb || !win || win.isDestroyed()) return
  if (desktopLayerMode === 'bottom-lock') {
    osb.pinWindowToBottom(win, display.boundsDip, display.scaleFactor, display.boundsPx)
  } else if (desktopLayerMode === 'workerw') {
    osb.attachToDesktop(win, display.boundsPx)
  } else {
    osb.detachFromDesktop(win)
  }
  syncDesktopActivationPolicy(bundle)
}

function createDesktopWindow(display: DisplayMetrics, bundle: DisplayShellBundle): BrowserWindow {
  const bounds = display.boundsDip
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.w,
    height: bounds.h,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    transparent: false,
    backgroundColor: themeWindowBackgroundColor(),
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
  setWindowBoundsDipSafe(win, bounds)

  if (process.platform === 'win32' && typeof win.hookWindowMessage === 'function') {
    let cachedDesktopHwnd: bigint | undefined
    try {
      win.hookWindowMessage(WM_WINDOWPOSCHANGING, (_wParam, lParam) => {
        if (isSmokeTest || panicActive || win.isDestroyed()) return
        if (shellBundles.get(bundle.displayId) !== bundle) return
        if (desktopLayerMode !== 'bottom-lock') return
        const osb = hostCtx?.get('osBridge')
        if (!osb) return
        if (cachedDesktopHwnd === undefined) {
          const hwndStr = osb.getWindowHandleString(win)
          if (hwndStr) {
            try {
              const parsed = BigInt(hwndStr)
              if (parsed !== 0n) cachedDesktopHwnd = parsed
            } catch {
              // 忽略非法句柄
            }
          }
        }
        osb.clampWindowPosToBottom(lParam, {
          preventActivate: bundle.desktopNoActivate,
          ...(cachedDesktopHwnd !== undefined ? { hwnd: cachedDesktopHwnd } : {}),
        })
      })
    } catch {
      // 忽略旧环境/模拟对象上的消息钩子失败
    }
  }

  // 将 Win32 SetWindowPos 延迟到 Chromium 同步 WndProc 之外执行，防止 uxtheme.dll 栈重入
  const keepBottom = () => {
    if (isSmokeTest || panicActive || win.isDestroyed()) return
    if (shellBundles.get(bundle.displayId) !== bundle) return
    if (desktopLayerMode === 'bottom-lock') {
      schedulePinDesktopBottom(bundle, 30)
    }
  }

  if (!isSmokeTest) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed() || shellBundles.get(bundle.displayId) !== bundle) return
      setWindowBoundsDipSafe(win, getDisplayOrFallback(bundle.displayId).boundsDip)
      win.showInactive()
      keepBottom()
      syncDesktopActivationPolicy(bundle)
    })
    win.on('focus', keepBottom)
    win.on('show', keepBottom)
    win.on('restore', keepBottom)
    win.on('move', keepBottom)
    win.on('resize', keepBottom)
  }

  win.on('closed', () => {
    if (bundle.desktopWindow === win) bundle.desktopWindow = null
  })
  if (isSmokeTest) {
    win.webContents.on('console-message', (ev) => {
      if (ev.level === 'error' || ev.level === 'warning') {
        console.log(`[renderer:${ev.level}] ${ev.message} (${ev.sourceId}:${ev.lineNumber})`)
      }
    })
  }
  loadWindowUrl(win, 'desktop', { displayId: display.id })
  return win
}

function syncTopbarAppBar(bundle: DisplayShellBundle, nudge = false): void {
  const win = bundle.topbarWindow
  if (isSmokeTest || panicActive || !win || win.isDestroyed()) return
  const display = getDisplayOrFallback(bundle.displayId)
  const sf = display.scaleFactor || 1
  const osb = hostCtx?.get('osBridge')
  if (osb && process.platform === 'win32') {
    osb.registerTopAppBar(win, display.boundsDip, sf, TOPBAR_HEIGHT, {
      displayId: display.id,
      boundsPx: display.boundsPx,
    })
    if (desktopLayerMode === 'bottom-lock') {
      pinDesktopBottom(bundle)
    }
    if (nudge && !bundle.topbarSuppressedByFullscreen) {
      const topPx = display.boundsPx.y + Math.round(TOPBAR_HEIGHT * sf)
      osb.nudgeOverlappingWindowsBelow(topPx, display.id)
    }
  } else {
    win.setBounds({
      x: display.boundsDip.x,
      y: display.boundsDip.y,
      width: display.boundsDip.w,
      height: TOPBAR_HEIGHT,
    })
  }
  if (bundle.topbarSuppressedByFullscreen) {
    if (win.isVisible()) win.hide()
    return
  }
  hostCtx?.get('edgeDock')?.raiseAboveTopbar(bundle.displayId)
}

function createTopbarWindow(
  display: DisplayMetrics,
  topbarMode: SecondaryTopbarMode,
  bundle: DisplayShellBundle
): BrowserWindow {
  const bounds = display.boundsDip
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.w,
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
  setWindowBoundsDipSafe(win, { x: bounds.x, y: bounds.y, w: bounds.w, h: TOPBAR_HEIGHT })
  win.setAlwaysOnTop(true, 'screen-saver')
  if (process.platform === 'win32' && typeof win.hookWindowMessage === 'function') {
    try {
      win.hookWindowMessage(WM_USER_APPBAR, (wParam) => {
        topbarFullscreenController.handleAppBarMessage(wParam)
      })
    } catch {
      // 忽略旧环境/模拟对象上的消息钩子失败
    }
  }
  if (!isSmokeTest) {
    win.once('ready-to-show', () => {
      if (win.isDestroyed() || panicActive || shellBundles.get(bundle.displayId) !== bundle) return
      if (!isShellPluginEnabled('plugin-statusbar')) {
        if (!shellTaskbarTakeoverApplied) {
          void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
            if (win.isDestroyed() || panicActive) return
            const wm = hostCtx?.get('wm')
            if (!isLivenessTest && wm && wm.getMode() !== 'free') {
              wm.relayout('startup')
            }
          })
        } else {
          hostCtx?.get('osBridge')?.rehideTaskbarsIfImmersive()
        }
        return
      }
      // 先显示窗口并等待 ShowWindow 栈展开完成，再注册 AppBar 和调用 SetWindowPos
      win.showInactive()
      if (display.isPrimary) {
        if (topbarSyncTimer) clearTimeout(topbarSyncTimer)
        topbarSyncTimer = setTimeout(() => {
          topbarSyncTimer = null
          if (win.isDestroyed() || panicActive) return
          void (async () => {
            const isFirstTakeover = !shellTaskbarTakeoverApplied
            if (isFirstTakeover) {
              // 先释放 Windows 底部任务栏（ABS_AUTOHIDE + SW_HIDE），再注册顶部 AppBar
              await applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false })
            } else {
              // 息屏唤醒或 DisplayPort 重连重建顶栏时仅纯 SW_HIDE 重藏任务栏，避免重复 ABM_SETSTATE 冲突弹窗
              hostCtx?.get('osBridge')?.rehideTaskbarsIfImmersive()
            }
            if (win.isDestroyed() || panicActive) return
            const wm = hostCtx?.get('wm')
            const willApplyStartupLayout = Boolean(
              isFirstTakeover && !isLivenessTest && wm && wm.getMode() !== 'free'
            )
            syncTopbarAppBar(bundle, isFirstTakeover && !willApplyStartupLayout)
            topbarFullscreenController.sync()
            topbarFullscreenController.syncPoll()
            externalEdgeDrawerController.sync()
            externalEdgeDrawerController.syncPoll()
            scheduleEnforceTopbar(bundle, 250)
            schedulePinDesktopBottom(bundle, 250)
            if (willApplyStartupLayout && wm) {
              wm.relayout('startup')
            }
          })()
        }, 40)
      } else {
        setTimeout(() => {
          if (win.isDestroyed() || panicActive) return
          syncTopbarAppBar(bundle, false)
          topbarFullscreenController.sync()
          topbarFullscreenController.syncPoll()
          externalEdgeDrawerController.sync()
          externalEdgeDrawerController.syncPoll()
          scheduleEnforceTopbar(bundle, 250)
        }, 40)
      }
    })
    win.on('move', () => {
      if (!panicActive && !bundle.topbarSuppressedByFullscreen && !win.isDestroyed()) {
        scheduleEnforceTopbar(bundle, 50)
      }
    })
    win.on('resize', () => {
      if (!panicActive && !bundle.topbarSuppressedByFullscreen && !win.isDestroyed()) {
        scheduleEnforceTopbar(bundle, 50)
      }
    })
  }
  win.on('closed', () => {
    if (bundle.topbarWindow === win) {
      bundle.topbarWindow = null
      bundle.topbarSuppressedByFullscreen = false
    }
    hostCtx?.get('osBridge')?.unregisterTopAppBar(bundle.displayId)
    topbarFullscreenController.syncPoll()
    externalEdgeDrawerController.sync()
    externalEdgeDrawerController.syncPoll()
  })
  loadWindowUrl(win, 'topbar', { displayId: display.id, topbarMode })
  return win
}

function ensureOverlayWindow(displayId: string): BrowserWindow | null {
  const bundle = shellBundles.get(displayId)
  if (!bundle) return null
  if (bundle.overlayWindow && !bundle.overlayWindow.isDestroyed()) return bundle.overlayWindow
  const display = getDisplayOrFallback(displayId)
  const bounds = display.boundsDip
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.w,
    height: bounds.h,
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
  attachTextContextMenu(win)
  attachExternalLinkHandlers(win)
  win.setAlwaysOnTop(true, 'screen-saver')
  win.setIgnoreMouseEvents(true, { forward: true })
  bundle.overlayWindow = win
  win.on('move', () => {
    if (!panicActive && !isSmokeTest && !isLivenessTest) {
      hostCtx?.get('wm')?.scheduleFocusBorderSettle(30)
    }
  })
  win.on('resize', () => {
    if (!panicActive && !isSmokeTest && !isLivenessTest) {
      hostCtx?.get('wm')?.scheduleFocusBorderSettle(30)
    }
  })
  win.on('closed', () => {
    if (bundle.overlayWindow === win) bundle.overlayWindow = null
    clearBundleOverlayHideTimer(bundle)
    bundle.overlayInteractive = false
    bundle.passiveOverlayVisible = false
    hostCtx?.get('osBridge')?.setOverlayClickCatcher(null)
  })
  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return
    if (activeOverlayView && activeOverlayDisplayId === displayId) {
      try {
        win.webContents.send('cordis:event', {
          event: 'overlay:view',
          payload: {
            view: activeOverlayView,
            context: activeOverlayContext,
            targetPluginId: getOverlayTargetPluginId(activeOverlayContext),
            displayId,
          },
          ts: Date.now(),
        })
        if (bundle.overlayInteractive && win.isFocused()) {
          win.webContents.focus()
        }
      } catch {
        // 忽略浮层销毁过程中的竞态
      }
    }
    if (bundle.currentFocusBorderActive) {
      hostCtx?.get('wm')?.refreshFocusBorder()
    }
  })
  loadWindowUrl(win, 'overlay', { displayId: display.id })
  return win
}

function clearBundleOverlayHideTimer(bundle: DisplayShellBundle): void {
  if (bundle.overlayHideTimer) {
    clearTimeout(bundle.overlayHideTimer)
    bundle.overlayHideTimer = null
  }
}

/** 将浮层窗口恢复为全屏显示器尺寸（被动浮层和新视图需要完整范围）。 */
function resetOverlayWindowBounds(displayId: string): void {
  const win = shellBundles.get(displayId)?.overlayWindow
  if (!win || win.isDestroyed()) return
  const b = getDisplayOrFallback(displayId).boundsDip
  win.setBounds({ x: b.x, y: b.y, width: b.w, height: b.h })
}

/**
 * 将浮层窗口收缩到面板矩形（相对于显示器的 DIP 坐标），避免透明置顶表面覆盖屏幕其余区域，
 * 从而防止其下方的内容（如视频播放）失去硬件叠加层。返回窗口相对于显示器的原点，
 * 以便渲染进程将面板保持在原位。
 */
function setOverlayPanelRect(
  displayId: string | undefined,
  rect: SimpleRect
): { originX: number; originY: number } | null {
  const id =
    displayId && shellBundles.has(displayId)
      ? displayId
      : activeOverlayDisplayId ?? getPrimaryDisplayId()
  const bundle = shellBundles.get(id)
  const win = bundle?.overlayWindow
  // 仅当交互视图或系统弹窗持有窗口时才生效：延迟到达的上报不得收缩被动浮层。
  if (
    !bundle ||
    !win ||
    win.isDestroyed() ||
    !bundle.overlayInteractive ||
    (!activeOverlayView && !overlayPromptActive)
  ) {
    return null
  }
  if (!(rect.w > 0) || !(rect.h > 0)) return null
  const b = getDisplayOrFallback(id).boundsDip
  const x = Math.max(b.x, Math.round(b.x + rect.x - OVERLAY_PANEL_MARGIN))
  const y = Math.max(b.y, Math.round(b.y + rect.y - OVERLAY_PANEL_MARGIN))
  const right = Math.min(b.x + b.w, Math.round(b.x + rect.x + rect.w + OVERLAY_PANEL_MARGIN))
  const bottom = Math.min(b.y + b.h, Math.round(b.y + rect.y + rect.h + OVERLAY_PANEL_MARGIN))
  if (right <= x || bottom <= y) return null
  win.setBounds({ x, y, width: right - x, height: bottom - y })
  return { originX: x - b.x, originY: y - b.y }
}

/**
 * 仅在渲染进程完成退出动画后隐藏浮层窗口
 * （参考 builtin-plugins `motion.ts` 中的 `MOTION_EXIT_MS`，并加上关闭广播的 IPC 延迟）。
 */
function scheduleBundleOverlayHide(bundle: DisplayShellBundle): void {
  clearBundleOverlayHideTimer(bundle)
  bundle.overlayHideTimer = setTimeout(() => {
    const win = bundle.overlayWindow
    if (!win || win.isDestroyed()) {
      bundle.overlayHideTimer = null
      return
    }
    // 动画播放期间窗口已被复用（新视图 / 被动吸附或焦点边框浮层 / 智能叠加系统弹窗）。
    if (
      bundle.overlayInteractive ||
      bundle.passiveOverlayVisible ||
      (activeOverlayView && activeOverlayDisplayId === bundle.displayId) ||
      (smartOverlayModeActive &&
        overlayPromptActive &&
        bundle.displayId === getPrimaryDisplayId()) ||
      panicActive
    ) {
      bundle.overlayHideTimer = null
      return
    }
    // 先隐藏窗口，再在隐藏状态下且仍受 `overlayHideTimer` 保护时恢复全屏显示器尺寸，
    // 防止同步触发的 move/resize 事件在 `syncPassiveOverlayVisibility` 运行前重新显示窗口。
    win.hide()
    resetOverlayWindowBounds(bundle.displayId)
    bundle.overlayHideTimer = null
    syncPassiveOverlayVisibility(bundle)
  }, OVERLAY_EXIT_GRACE_MS)
}

function syncPassiveOverlayVisibility(bundle: DisplayShellBundle): void {
  if (activeOverlayView || isSmokeTest || isLivenessTest || panicActive) {
    return
  }
  // 交互视图仍在面板大小的窗口内播放退出动画。
  if (bundle.overlayHideTimer) return
  const shouldShow = bundle.currentSnapActive || bundle.currentFocusBorderActive
  if (shouldShow) {
    if (!bundle.overlayWindow || bundle.overlayWindow.isDestroyed()) {
      if (!ensureOverlayWindow(bundle.displayId)) return
    }
    if (!bundle.passiveOverlayVisible && bundle.overlayWindow && !bundle.overlayWindow.isDestroyed()) {
      bundle.passiveOverlayVisible = true
      clearBundleOverlayHideTimer(bundle)
      resetOverlayWindowBounds(bundle.displayId)
      bundle.overlayWindow.setIgnoreMouseEvents(true, { forward: false })
      // 与顶栏处于同一置顶层级：确保焦点边框绘制在其上方。
      bundle.overlayWindow.moveTop()
      bundle.overlayWindow.showInactive()
      hostCtx?.get('wm')?.scheduleFocusBorderSettle(20)
    }
  } else if (bundle.passiveOverlayVisible) {
    bundle.passiveOverlayVisible = false
    bundle.overlayWindow?.hide()
  }
}

function getOverlayPhysicalBounds(osb: OSBridgeService, displayId?: string): SimpleRect {
  const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
  if (osb && bundle?.overlayWindow && !bundle.overlayWindow.isDestroyed()) {
    const phys = osb.getPhysicalWindowRect(bundle.overlayWindow)
    if (phys && phys.w > 0 && phys.h > 0) return phys
  }
  const display = displayId ? getDisplayOrFallback(displayId) : getDisplayOrFallback()
  return { ...display.boundsPx }
}

function setOverlayInteractive(
  displayId: string,
  interactive: boolean,
  shouldFocus = true,
  opts?: { skipBlur?: boolean }
): void {
  const bundle = shellBundles.get(displayId)
  if (!bundle) return
  bundle.overlayInteractive = interactive
  const win = bundle.overlayWindow
  if (!win || win.isDestroyed()) return
  if (interactive) {
    bundle.passiveOverlayVisible = false
    clearBundleOverlayHideTimer(bundle)
    win.setIgnoreMouseEvents(false)
    if (!isSmokeTest) {
      if (process.platform === 'win32') {
        hostCtx?.get('osBridge')?.raiseWindowTopmost(win)
      }
      if (shouldFocus) {
        win.show()
        win.focus()
        if (process.platform === 'win32') {
          const osb = hostCtx?.get('osBridge')
          const hwnd = osb?.getWindowHandleString(win)
          if (hwnd) osb?.focusWindow(hwnd)
        }
        if (!win.webContents.isDestroyed()) win.webContents.focus()
      } else {
        win.showInactive()
      }
    }
    armOverlayClickCatcher(displayId)
  } else {
    hostCtx?.get('osBridge')?.setOverlayClickCatcher(null)
    bundle.passiveOverlayVisible = false
    win.setIgnoreMouseEvents(true, { forward: true })
    if (!isSmokeTest) {
      if (!opts?.skipBlur && win.isFocused()) {
        win.blur()
      }
      // 输入已设为穿透；保持窗口可见以播放退出动画。
      scheduleBundleOverlayHide(bundle)
    }
  }
}

/**
 * 告知原生鼠标钩子在面板打开时哪些窗口视为“内部”：
 * 浮层窗口本身以及所有顶栏（其按钮负责开关切换）。
 */
function armOverlayClickCatcher(displayId: string): void {
  if (!activeOverlayView) return
  const osb = hostCtx?.get('osBridge')
  const win = shellBundles.get(displayId)?.overlayWindow
  const overlayHwnd = osb && win && !win.isDestroyed() ? osb.getWindowHandleString(win) : null
  if (!osb || !overlayHwnd) return
  const keepHwnds: string[] = []
  for (const b of shellBundles.values()) {
    if (!b.topbarWindow || b.topbarWindow.isDestroyed()) continue
    const hwnd = osb.getWindowHandleString(b.topbarWindow)
    if (hwnd) keepHwnds.push(hwnd)
  }
  osb.setOverlayClickCatcher(overlayHwnd, keepHwnds)
}

function getRealWorkAreaDip(displayId: string): SimpleRect {
  const display = getDisplayOrFallback(displayId)
  return {
    x: Math.round(display.workAreaDip.x),
    y: Math.round(display.workAreaDip.y),
    w: Math.max(320, Math.round(display.workAreaDip.w)),
    h: Math.max(240, Math.round(display.workAreaDip.h)),
  }
}

function getWorkAreaDip(displayId: string): SimpleRect {
  if (smartOverlayModeActive) return getRealWorkAreaDip(displayId)
  const display = getDisplayOrFallback(displayId)
  const topbarMode = resolveDisplayTopbarMode(display, monitorsConfig)
  const topPx = topbarMode === 'none' ? 0 : TOPBAR_HEIGHT
  const base = taskbarMode === 'immersive' ? display.boundsDip : display.workAreaDip
  const y = Math.max(base.y, display.boundsDip.y + topPx)
  return {
    x: Math.round(base.x),
    y: Math.round(y),
    w: Math.max(320, Math.round(base.x + base.w - base.x)),
    h: Math.max(240, Math.round(base.y + base.h - y)),
  }
}

function getPeekRectDip(
  waDip: SimpleRect,
  peekWidthDip: number,
  pagerSide: 'right' | 'left'
): SimpleRect {
  const w = Math.max(24, Math.min(peekWidthDip, waDip.w))
  return pagerSide === 'left'
    ? { x: waDip.x + waDip.w - w, y: waDip.y, w, h: waDip.h }
    : { x: waDip.x, y: waDip.y, w, h: waDip.h }
}

function sendToWindow(win: BrowserWindow | null | undefined, event: string, payload: unknown): void {
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try {
    win.webContents.send('cordis:event', { event, payload, ts: Date.now() })
  } catch {
    // 忽略销毁过程中的竞态
  }
}

function attachTextContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_ev, params) => {
    if (win.isDestroyed()) return
    const hasSelection = Boolean(params.selectionText && params.selectionText.trim().length > 0)
    const template: Electron.MenuItemConstructorOptions[] = []
    if (params.isEditable) {
      template.push(
        { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
        { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy || hasSelection },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll', enabled: params.editFlags.canSelectAll }
      )
    } else if (hasSelection) {
      template.push(
        { label: '复制', role: 'copy' },
        { label: '全选', role: 'selectAll' }
      )
    }
    if (template.length === 0) return
    const menu = Menu.buildFromTemplate(template)
    menu.popup({ window: win })
  })
}

function attachExternalLinkHandlers(win: BrowserWindow): void {
  const isAllowedExternal = (url: string) => /^(?:https?:\/\/|mailto:)/i.test(url)
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternal(url)) {
      void shell.openExternal(url).catch(() => undefined)
    }
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (ev, url) => {
    if (url === win.webContents.getURL()) return
    ev.preventDefault()
    if (isAllowedExternal(url)) {
      void shell.openExternal(url).catch(() => undefined)
    }
  })
}

function destroyAgentHomeWindow(bundle: DisplayShellBundle): void {
  if (bundle.agentHomeSlideTimer) {
    clearTimeout(bundle.agentHomeSlideTimer)
    bundle.agentHomeSlideTimer = null
  }
  bundle.pendingSlideDeckState = null
  bundle.agentHomeBoundsMode = 'hidden'
  bundle.agentHomeWaDip = null
  bundle.pendingAgentHomeContext = null
  const win = bundle.agentHomeWindow
  bundle.agentHomeWindow = null
  if (win && !win.isDestroyed()) {
    win.destroy()
  }
}

function ensureAgentHomeWindow(displayId: string): BrowserWindow | null {
  const bundle = shellBundles.get(displayId)
  if (!bundle) return null
  if (smartOverlayModeActive) {
    // 智能叠加模式下允许受管副屏承接抽屉；切换目标屏时销毁其他屏残留窗口与拉手条。
    for (const [id, otherBundle] of shellBundles) {
      if (id !== displayId && otherBundle.agentHomeWindow) {
        destroyAgentHomeWindow(otherBundle)
      }
    }
  } else if (displayId !== getPrimaryDisplayId()) {
    if (bundle.agentHomeWindow) destroyAgentHomeWindow(bundle)
    return null
  }
  if (bundle.agentHomeWindow && !bundle.agentHomeWindow.isDestroyed()) {
    return bundle.agentHomeWindow
  }
  const waDip = getWorkAreaDip(displayId)
  const win = new BrowserWindow({
    x: waDip.x,
    y: waDip.y,
    width: waDip.w,
    height: waDip.h,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: false,
    autoHideMenuBar: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    focusable: true,
    show: false,
    hasShadow: false,
    title: 'superagent AgentHome',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: smartOverlayModeActive ? false : !isSmokeTest,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  attachTextContextMenu(win)
  attachExternalLinkHandlers(win)
  bundle.agentHomeWindow = win
  bundle.agentHomeWaDip = waDip
  bundle.agentHomeBoundsMode = 'full'

  win.on('closed', () => {
    if (bundle.agentHomeWindow === win) {
      bundle.agentHomeWindow = null
      bundle.agentHomeBoundsMode = 'hidden'
      overlayDrawerController.setDrawerFocused(false)
    }
  })

  win.on('focus', () => {
    if (smartOverlayModeActive) {
      overlayDrawerController.setDrawerFocused(true)
    }
  })

  win.on('blur', () => {
    if (smartOverlayModeActive) {
      overlayDrawerController.setDrawerFocused(false)
    }
  })

  win.webContents.once('did-finish-load', () => {
    if (win.isDestroyed() || bundle.agentHomeWindow !== win) return
    if (smartOverlayModeActive) {
      sendToWindow(win, 'overlayDrawer:state', overlayDrawerController.getState())
    } else {
      const wm = hostCtx?.get('wm')
      if (wm) {
        const ds = wm.getDeckState(displayId)
        const curWa = getWorkAreaDip(displayId)
        const peekRect = getPeekRectDip(curWa, ds.peekWidthDip, ds.pagerSide)
        sendToWindow(win, 'wm:deck-state', {
          ...ds,
          workAreaDip: curWa,
          windowOriginX: bundle.agentHomeBoundsMode === 'peek' ? peekRect.x - curWa.x : 0,
        })
      }
    }
    if (bundle.pendingAgentHomeContext) {
      const ctxPayload = bundle.pendingAgentHomeContext
      bundle.pendingAgentHomeContext = null
      sendToWindow(win, 'agent-home:context', { displayId, context: ctxPayload })
    }
  })

  loadWindowUrl(win, 'agent-home', { displayId })
  return win
}

function focusAgentHome(displayId?: string): void {
  if (isSmokeTest || isLivenessTest || panicActive || isExplorerDeckOpen()) return
  const primaryId = getPrimaryDisplayId()
  if (!smartOverlayModeActive && displayId && displayId !== primaryId) return
  const id = smartOverlayModeActive
    ? displayId && shellBundles.has(displayId)
      ? displayId
      : overlayDrawerController.getState().displayId
    : primaryId
  const bundle = shellBundles.get(id)
  if (!bundle) return
  const win = ensureAgentHomeWindow(id)
  if (!win || win.isDestroyed()) return
  if (smartOverlayModeActive) {
    if (overlayDrawerController.hasPendingOpen()) return
    if (overlayDrawerController.getState().phase === 'retracted') {
      overlayDrawerController.setPhase('home', { focus: true })
      return
    }
    win.show()
    win.moveTop()
    const osb = hostCtx?.get('osBridge')
    osb?.raiseWindowNonTopmost(win)
    win.focus()
    if (process.platform === 'win32' && osb) {
      const hwnd = osb.getWindowHandleString(win)
      if (hwnd) osb.focusWindow(hwnd)
    }
    if (!win.webContents.isDestroyed()) win.webContents.focus()
    return
  }
  const waDip = getWorkAreaDip(id)
  if (bundle.agentHomeSlideTimer) {
    clearTimeout(bundle.agentHomeSlideTimer)
    bundle.agentHomeSlideTimer = null
  }
  bundle.pendingSlideDeckState = null
  setWindowBoundsDipSafe(win, waDip)
  bundle.agentHomeWaDip = waDip
  bundle.agentHomeBoundsMode = 'full'
  win.show()
  win.moveTop()
  const osb = hostCtx?.get('osBridge')
  osb?.raiseWindowNonTopmost(win)
  win.focus()
  if (process.platform === 'win32' && osb) {
    const hwnd = osb.getWindowHandleString(win)
    if (hwnd) osb.focusWindow(hwnd)
  }
  if (!win.webContents.isDestroyed()) win.webContents.focus()
}

function focusDesktopShellWindow(displayId: string, tier2PluginId?: string): boolean {
  const wm = hostCtx?.get('wm')
  const osb = hostCtx?.get('osBridge')
  wm?.clearFocusBorderOverlay()
  const primaryBundle = getPrimaryBundle()
  const focusBundle = shellBundles.get(displayId) ?? primaryBundle
  let focusedAny = false
  for (const bundle of shellBundles.values()) {
    if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
      if (bundle === focusBundle) {
        bundle.desktopNoActivate = false
        hostCtx?.get('osBridge')?.setWindowNoActivate(bundle.desktopWindow, false)
        bundle.desktopWindow.show()
        bundle.desktopWindow.focus()
        if (process.platform === 'win32' && osb) {
          const hwnd = osb.getWindowHandleString(bundle.desktopWindow)
          if (hwnd) osb.focusWindow(hwnd)
        }
        const focusedTier2 = tier2PluginId
          ? Boolean(hostCtx?.get('sandboxHost')?.focusTier2PluginWebContents(tier2PluginId))
          : false
        if (!focusedTier2 && !bundle.desktopWindow.webContents.isDestroyed()) {
          bundle.desktopWindow.webContents.focus()
        }
        focusedAny = true
      } else {
        bundle.desktopWindow.showInactive()
      }
      schedulePinDesktopBottom(bundle, 30)
    }
    if (
      bundle.topbarWindow &&
      !bundle.topbarWindow.isDestroyed() &&
      !isSmokeTest &&
      !bundle.topbarSuppressedByFullscreen
    ) {
      bundle.topbarWindow.showInactive()
      scheduleEnforceTopbar(bundle, 50)
    }
  }
  return focusedAny
}

function resolveBrowserWindowByHwnd(hwnd: string | null | undefined): BrowserWindow | null {
  const osb = hostCtx?.get('osBridge')
  if (!osb || !hwnd) return null
  for (const win of getAllWindows()) {
    if (win.isDestroyed()) continue
    if (osb.getWindowHandleString(win) === hwnd) return win
  }
  return null
}

const overlayFocusController = new OverlayFocusController({
  getSnapshot: (targetDisplayId?: string) => {
    const primaryId = getPrimaryDisplayId()
    const targetId = targetDisplayId ?? resolveActiveOverlayDisplayId()
    const wm = hostCtx?.get('wm')
    const osb = hostCtx?.get('osBridge')
    const sandboxHost = hostCtx?.get('sandboxHost')
    const edgeDock = hostCtx?.get('edgeDock')
    const primaryBundle = shellBundles.get(primaryId)
    const primaryDeckState = wm?.getDeckState(primaryId)
    const primaryDeckActive = Boolean(primaryDeckState?.active)
    const targetDeckState = wm?.getDeckState(targetId)
    const targetDeckActive = Boolean(targetDeckState?.active)

    const fgHwnd = osb?.getForegroundHwnd() ?? null
    const fgShellWin = resolveBrowserWindowByHwnd(fgHwnd)
    const electronFocusedWin = BrowserWindow.getFocusedWindow()
    const focusedShellWin =
      fgShellWin ??
      (electronFocusedWin && !electronFocusedWin.isDestroyed() && fgHwnd === null
        ? electronFocusedWin
        : null)

    const isAgentSettingsFocused = Boolean(
      agentSettingsWindow &&
        !agentSettingsWindow.isDestroyed() &&
        (focusedShellWin === agentSettingsWindow || electronFocusedWin === agentSettingsWindow)
    )

    const retainedDockId =
      edgeDock?.findRetainedPluginIdByWindow(focusedShellWin ?? electronFocusedWin) ?? null
    const focusedRetainedEdgeDock = retainedDockId
      ? {
          pluginId: retainedDockId,
          ...(sandboxHost?.isTier2PluginWebContentsFocused(retainedDockId)
            ? { focusTier2: true }
            : {}),
        }
      : null

    const explorerOpen = isExplorerDeckOpen()
    const isExplorerFocused = Boolean(
      explorerOpen &&
        explorerWindow &&
        !explorerWindow.isDestroyed() &&
        (focusedShellWin === explorerWindow || electronFocusedWin === explorerWindow)
    )

    let focusedAgentHomeDisplayId: string | null = null
    let focusedDesktop: {
      displayId: string
      tier2PluginId?: string
      deckPhase?: import('@superagent/shared').DeckPhase | null
      deckActiveHwnd?: string | null
    } | null = null

    const shellCandidate = focusedShellWin ?? electronFocusedWin
    if (shellCandidate && !shellCandidate.isDestroyed()) {
      for (const bundle of shellBundles.values()) {
        if (
          bundle.agentHomeWindow === shellCandidate &&
          bundle.agentHomeBoundsMode === 'full' &&
          bundle.agentHomeWindow.isVisible()
        ) {
          focusedAgentHomeDisplayId = bundle.displayId
          break
        }
        if (bundle.desktopWindow === shellCandidate) {
          const ds = wm?.getDeckState(bundle.displayId)
          const tier2PluginId =
            sandboxHost?.getFocusedTier2PluginForDisplay(bundle.displayId, primaryId) ?? undefined
          focusedDesktop = {
            displayId: bundle.displayId,
            ...(tier2PluginId ? { tier2PluginId } : {}),
            deckPhase: ds?.active ? ds.phase : null,
            deckActiveHwnd: ds?.active ? (ds.activeHwnd ?? null) : null,
          }
          break
        }
      }
    }

    const focusedExternalWindow = fgShellWin
      ? null
      : (osb?.getFocusedExternalWindowTarget() ??
        (() => {
          const frame = osb?.getFocusedWindowFrame()
          return frame?.hwnd
            ? { hwnd: frame.hwnd, ...(frame.displayId ? { displayId: frame.displayId } : {}) }
            : null
        })())

    const drawerActive = overlayDrawerController.isActive()
    const drawerState = drawerActive ? overlayDrawerController.getState() : null
    const drawerDisplayId = drawerState?.displayId ?? primaryId
    const homeBundle = smartOverlayModeActive
      ? (shellBundles.get(drawerDisplayId) ?? primaryBundle)
      : primaryBundle
    return {
      primaryDisplayId: primaryId,
      targetDisplayId: targetId,
      isExplorerOpen: explorerOpen,
      explorerDisplayId,
      isExplorerFocused,
      parkedFocus: wm?.getParkedFocusState() ?? null,
      isAgentSettingsFocused,
      focusedRetainedEdgeDock,
      focusedAgentHomeDisplayId,
      focusedDesktop,
      focusedExternalWindow,
      primaryDeckActive,
      primaryDeckPhase: primaryDeckActive ? (primaryDeckState?.phase ?? null) : null,
      primaryAgentHomeFull: Boolean(
        homeBundle?.agentHomeWindow &&
          !homeBundle.agentHomeWindow.isDestroyed() &&
          homeBundle.agentHomeWindow.isVisible() &&
          homeBundle.agentHomeBoundsMode === 'full'
      ),
      smartOverlayActive: smartOverlayModeActive,
      overlayDrawerPhase: drawerState?.phase ?? null,
      overlayDrawerDisplayId: drawerActive ? drawerDisplayId : null,
      targetDeckActive,
      targetDeckPhase: targetDeckActive ? (targetDeckState?.phase ?? null) : null,
      targetDeckActiveHwnd: targetDeckActive ? (targetDeckState?.activeHwnd ?? null) : null,
      isShowDesktopActive: Boolean(osb?.getShowDesktopState().active),
      wmFocusedHwnd: wm?.getState().focusedHwnd ?? null,
      mruExternalHwnd: osb?.getMostRecentAliveExternalHwnd() ?? null,
    }
  },
  getFallbackContext: (displayId?: string) => {
    const primaryId = getPrimaryDisplayId()
    const id = displayId && shellBundles.has(displayId) ? displayId : primaryId
    const wm = hostCtx?.get('wm')
    const osb = hostCtx?.get('osBridge')
    const ds = wm?.getDeckState(id)
    const deckActive = Boolean(ds?.active)
    const drawerActive = overlayDrawerController.isActive()
    const drawerState = drawerActive ? overlayDrawerController.getState() : null
    return {
      displayId: id,
      deckActive,
      deckHasHome: Boolean(ds?.hasHome && id === primaryId),
      deckPhase: deckActive ? (ds?.phase ?? null) : null,
      deckActiveHwnd: deckActive ? (ds?.activeHwnd ?? null) : null,
      smartOverlayActive: smartOverlayModeActive,
      overlayDrawerPhase: drawerState?.phase ?? null,
      overlayDrawerDisplayId: drawerActive ? drawerState!.displayId : null,
      isShowDesktopActive: Boolean(osb?.getShowDesktopState().active),
      wmFocusedHwnd: wm?.getState().focusedHwnd ?? null,
      mruExternalHwnd: osb?.getMostRecentAliveExternalHwnd() ?? null,
    }
  },
  isExternalWindowAlive: (hwnd) =>
    Boolean(hostCtx?.get('osBridge')?.isExternalWindowAlive(hwnd)),
  isParkedWindowAlive: (hwnd, displayId) => {
    const wm = hostCtx?.get('wm')
    if (!wm) return false
    const onDisplay = wm.getDeckState(displayId)?.parkedWindows?.some((p) => p.hwnd === hwnd)
    if (onDisplay) return true
    return wm.getAllParkedHwnds().includes(hwnd)
  },
  isAgentSettingsAlive: () =>
    Boolean(
      agentSettingsWindow &&
        !agentSettingsWindow.isDestroyed() &&
        agentSettingsWindow.isVisible() &&
        !agentSettingsWindow.isMinimized()
    ),
  focusExternalWindow: (hwnd) => Boolean(hostCtx?.get('osBridge')?.focusWindow(hwnd)),
  focusExplorer: () => {
    if (!isExplorerDeckOpen() || !explorerWindow || explorerWindow.isDestroyed()) return false
    revealAndFocusExplorerWindow(explorerWindow)
    return true
  },
  focusParkedWindow: (hwnd, displayId) =>
    Boolean(hostCtx?.get('wm')?.deckFocusParkedWindow(hwnd, displayId)),
  focusAgentSettings: () => {
    if (
      !agentSettingsWindow ||
      agentSettingsWindow.isDestroyed() ||
      agentSettingsWindow.isMinimized()
    ) {
      return false
    }
    const osb = hostCtx?.get('osBridge')
    osb?.raiseWindowNonTopmost(agentSettingsWindow)
    agentSettingsWindow.show()
    agentSettingsWindow.focus()
    if (process.platform === 'win32' && osb) {
      const hwnd = osb.getWindowHandleString(agentSettingsWindow)
      if (hwnd) osb.focusWindow(hwnd)
    }
    if (!agentSettingsWindow.webContents.isDestroyed()) agentSettingsWindow.webContents.focus()
    return true
  },
  focusEdgeDock: (pluginId, focusTier2) => {
    const edgeDock = hostCtx?.get('edgeDock')
    if (!edgeDock?.focusRetainedEntry(pluginId, { skipWebContentsFocus: focusTier2 })) {
      return false
    }
    if (focusTier2 && !hostCtx?.get('sandboxHost')?.focusTier2PluginWebContents(pluginId)) {
      const win = edgeDock.getWindow(pluginId)
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.focus()
      }
    }
    return true
  },
  focusAgentHome: (displayId) => {
    if (isSmokeTest || isLivenessTest || panicActive || isExplorerDeckOpen()) return false
    const primaryId = getPrimaryDisplayId()
    if (!smartOverlayModeActive && displayId && displayId !== primaryId) return false
    const id = smartOverlayModeActive
      ? displayId && shellBundles.has(displayId)
        ? displayId
        : overlayDrawerController.getState().displayId
      : primaryId
    focusAgentHome(id)
    const homeWin = shellBundles.get(id)?.agentHomeWindow
    return Boolean(homeWin && !homeWin.isDestroyed())
  },
  focusDesktopWindow: (displayId, tier2PluginId) =>
    focusDesktopShellWindow(displayId, tier2PluginId),
})

function isAgentHomeWindowFocused(primaryId: string): boolean {
  const primaryBundle = shellBundles.get(primaryId)
  const homeWin = primaryBundle?.agentHomeWindow
  if (
    !primaryBundle ||
    !homeWin ||
    homeWin.isDestroyed() ||
    !homeWin.isVisible() ||
    primaryBundle.agentHomeBoundsMode !== 'full'
  ) {
    return false
  }
  const focusedShellWin = BrowserWindow.getFocusedWindow()
  if (focusedShellWin === homeWin || focusedShellWin === primaryBundle.topbarWindow) {
    return true
  }
  const osb = hostCtx?.get('osBridge')
  const fgHwnd = osb?.getForegroundHwnd() ?? null
  if (!fgHwnd) return false
  const homeHwnd = osb?.getWindowHandleString(homeWin) ?? null
  const topbarHwnd =
    primaryBundle.topbarWindow && !primaryBundle.topbarWindow.isDestroyed()
      ? osb?.getWindowHandleString(primaryBundle.topbarWindow) ?? null
      : null
  return fgHwnd === homeHwnd || (topbarHwnd !== null && fgHwnd === topbarHwnd)
}

function createOverlayDockBrowserWindow(
  boundsDip: SimpleRect,
  displayId: string
): BrowserWindow {
  const win = new BrowserWindow({
    x: boundsDip.x,
    y: boundsDip.y,
    width: Math.max(1, boundsDip.w),
    height: Math.max(1, boundsDip.h),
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
    title: 'superagent OverlayDock',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true, 'pop-up-menu')
  attachExternalLinkHandlers(win)
  win.webContents.once('did-finish-load', () => {
    if (!win.isDestroyed()) {
      sendToWindow(win, 'overlayDock:state', overlayDockManager.getState())
      sendToWindow(win, 'overlayDock:windows', buildOverlayDockWindowsSnapshot())
    }
  })
  loadWindowUrl(win, 'overlay-dock', { displayId })
  return win
}

const overlayDrawerController = new OverlayDrawerController({
  getWorkAreaDip: (displayId) => getRealWorkAreaDip(displayId),
  getPreferredDisplayId: (target) => {
    const primaryId = getPrimaryDisplayId()
    if (target === 'primary') return primaryId
    const candidate = dockActivityTracker.getActiveDisplayId() ?? resolveActiveOverlayDisplayId()
    return candidate && shellBundles.has(candidate) ? candidate : primaryId
  },
  isNativeDialogOpen: () => nativeDialogOpenCount > 0 || overlayPromptActive,
  openPrepareTimeoutMs: 80,
  canPrepareOpen: (displayId) => {
    if (isSmokeTest || isLivenessTest || panicActive) return false
    const win = shellBundles.get(displayId)?.agentHomeWindow
    return Boolean(
      win &&
        !win.isDestroyed() &&
        win.isVisible() &&
        !win.webContents.isDestroyed() &&
        !win.webContents.isLoading()
    )
  },
  ensureWindow: (displayId) => ensureAgentHomeWindow(displayId),
  applyBounds: (rect) => {
    const id = overlayDrawerController.getState().displayId
    const bundle = shellBundles.get(id) ?? getPrimaryBundle()
    const win = bundle?.agentHomeWindow
    if (!win || win.isDestroyed()) return
    setWindowBoundsDipSafe(win, rect)
    if (bundle) {
      const bm = overlayDrawerController.getBoundsMode()
      bundle.agentHomeBoundsMode = bm === 'full' ? 'full' : bm === 'hidden' ? 'hidden' : 'peek'
      bundle.agentHomeWaDip = getRealWorkAreaDip(bundle.displayId)
    }
  },
  showWindow: ({ focus }) => {
    if (isSmokeTest || isLivenessTest || panicActive) return
    const id = overlayDrawerController.getState().displayId
    const bundle = shellBundles.get(id) ?? getPrimaryBundle()
    const win = bundle?.agentHomeWindow
    if (!win || win.isDestroyed()) return
    const osb = hostCtx?.get('osBridge')
    if (focus) {
      win.show()
      win.moveTop()
      osb?.raiseWindowNonTopmost(win)
      win.focus()
      if (process.platform === 'win32' && osb) {
        const hwnd = osb.getWindowHandleString(win)
        if (hwnd) osb.focusWindow(hwnd)
      }
      if (!win.webContents.isDestroyed()) win.webContents.focus()
    } else {
      win.showInactive()
    }
  },
  hideWindow: () => {
    for (const bundle of shellBundles.values()) {
      if (bundle.agentHomeWindow && !bundle.agentHomeWindow.isDestroyed()) {
        bundle.agentHomeWindow.hide()
        bundle.agentHomeBoundsMode = 'hidden'
      }
    }
  },
  applyWinArrowHook: (enabled, horizontalOnly) => {
    hostCtx?.get('osBridge')?.setHookProfile({
      winArrowEnabled: enabled,
      winArrowHorizontalOnly: horizontalOnly,
      winEEnabled: isShellPluginEnabled('plugin-file-explorer'),
    })
  },
  emitState: (state) => {
    hostCtx?.get('gateway')?.broadcast('overlayDrawer:state', state)
    if (smartOverlayModeActive) {
      overlayDockManager.syncMaximizedSuppression()
    }
  },
  deliverContext: (displayId, ctxPayload) => {
    const bundle = shellBundles.get(displayId) ?? getPrimaryBundle()
    const win = bundle?.agentHomeWindow
    if (!bundle) return
    if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
      sendToWindow(win, 'agent-home:context', { displayId: bundle.displayId, context: ctxPayload })
    } else {
      bundle.pendingAgentHomeContext = ctxPayload
    }
  },
  onBeforeOpen: () => {
    overlayDockManager.setPluginsPopoverOpen(false)
    overlayDockManager.syncMaximizedSuppression()
    overlayDockManager.dismissMaximizedReveal()
    hostCtx?.get('edgeDock')?.collapseAllUnpinned({ immediate: true })
    if (chatToggleController.getReturnTarget() === null) {
      chatToggleController.captureSmartOverlayReturnTarget()
    }
  },
  onAfterRetract: ({ restoreFocus }) => {
    if (!restoreFocus) return
    const target = chatToggleController.getReturnTarget()
    chatToggleController.clearReturnTarget()
    const osb = hostCtx?.get('osBridge')
    if (
      target?.kind === 'agent-settings' &&
      agentSettingsWindow &&
      !agentSettingsWindow.isDestroyed() &&
      !agentSettingsWindow.isMinimized()
    ) {
      osb?.raiseWindowNonTopmost(agentSettingsWindow)
      agentSettingsWindow.show()
      agentSettingsWindow.focus()
      if (process.platform === 'win32' && osb) {
        const hwnd = osb.getWindowHandleString(agentSettingsWindow)
        if (hwnd) osb.focusWindow(hwnd)
      }
      if (!agentSettingsWindow.webContents.isDestroyed()) agentSettingsWindow.webContents.focus()
      return
    }
    if (target?.kind === 'window' && osb?.isExternalWindowAlive(target.hwnd)) {
      osb.focusWindow(target.hwnd)
      return
    }
    const fallbackHwnd = osb?.getMostRecentAliveExternalHwnd()
    if (fallbackHwnd) {
      osb?.focusWindow(fallbackHwnd)
    }
  },
  getFallbackDeckPagerSide: () => hostCtx?.get('wm')?.getDeckState(getPrimaryDisplayId())?.pagerSide ?? 'right',
})

const overlayDockManager = new OverlayDockManager({
  createWindow: (boundsDip, displayId) => {
    if (isSmokeTest || isLivenessTest || panicActive) return null
    return createOverlayDockBrowserWindow(boundsDip, displayId)
  },
  getWorkAreaDip: (displayId) => getRealWorkAreaDip(displayId),
  getDisplayBoundsDip: (displayId) => getDisplayOrFallback(displayId).boundsDip,
  shouldAnchorToScreenBottom: () => taskbarMode !== 'native',
  onBottomAppBarPolicyChanged: () => {
    syncSmartOverlayBottomAppBars()
  },
  getDisplayBoundsPx: (displayId) => getDisplayOrFallback(displayId).boundsPx,
  getPrimaryDisplayId: () => getPrimaryDisplayId(),
  getActiveDisplayId: () => dockActivityTracker.getActiveDisplayId(),
  getCursorPoint: () => {
    try {
      const pt = screen.getCursorScreenPoint()
      return { x: pt.x, y: pt.y }
    } catch {
      return null
    }
  },
  isDisplayCoveredByFullscreen: (boundsPx) =>
    Boolean(hostCtx?.get('osBridge')?.isDisplayCoveredByFullscreenWindow(boundsPx)),
  isDisplayCoveredByMaximized: (displayId) => {
    const osb = hostCtx?.get('osBridge')
    if (!osb) return false
    const disp = getDisplayOrFallback(displayId)
    return hasMaximizedWindowOnDisplay(osb.listOpenWindowsFast(), displayId, disp.boundsPx)
  },
  isOverlayDrawerOpenOnDisplay: (displayId) => {
    if (!smartOverlayModeActive || !overlayDrawerController.isActive()) return false
    const st = overlayDrawerController.getState()
    return (
      st.displayId === displayId &&
      (st.phase !== 'retracted' || st.animating || Boolean(st.preparingOpenSeq))
    )
  },
  getExcludeBottomRightCornerDip: (displayId) => {
    if (taskbarMode !== 'immersive' || displayId !== getPrimaryDisplayId()) return 0
    const disp = getDisplayOrFallback(displayId)
    const sf = disp.scaleFactor || 1
    const cornerPx = Math.max(240, Math.min(480, Math.round(disp.boundsPx.w / 5)))
    return Math.round(cornerPx / sf)
  },
  setWindowNoActivate: (win, noActivate) => {
    hostCtx?.get('osBridge')?.setWindowNoActivate(win as BrowserWindow, noActivate)
  },
  setOverlayClickCatcher: (hwnd, keepHwnds) => {
    hostCtx?.get('osBridge')?.setOverlayClickCatcher(hwnd, keepHwnds ?? [])
  },
  getWindowHandleString: (win) =>
    hostCtx?.get('osBridge')?.getWindowHandleString(win as BrowserWindow) ?? null,
  hasActiveModalOverlay: () => Boolean(activeOverlayView || overlayPromptActive),
  isTrayPopupOpen: () => trayPopupOpen,
  openEdgeDock: (pluginId) => Boolean(hostCtx?.get('edgeDock')?.open(pluginId, { focus: true })),
  emitState: (state) => {
    hostCtx?.get('gateway')?.broadcast('overlayDock:state', state)
  },
})

function syncSmartOverlayBottomAppBars(): void {
  if (!smartOverlayModeActive || isSmokeTest || panicActive) return
  const osb = hostCtx?.get('osBridge')
  if (!osb) return
  const wantBottomAppBar =
    taskbarMode !== 'native' &&
    smartOverlayConfig.dock.position === 'bottom-center' &&
    smartOverlayConfig.dock.autoHide === 'always-visible' &&
    !smartOverlayConfig.dock.hideOnMaximized
  if (!wantBottomAppBar) {
    osb.unregisterAllTopAppBars()
    return
  }
  const heightDip = computeOverlayBottomAppBarHeightDip(smartOverlayConfig.dock.size)
  for (const display of displayRegistry.list()) {
    if (!isDisplayManaged(display, monitorsConfig)) continue
    osb.registerBottomAppBar(display.boundsDip, display.scaleFactor || 1, heightDip, {
      displayId: display.id,
      boundsPx: display.boundsPx,
    })
  }
}

function buildOverlayDockWindowsSnapshot(): OverlayDockWindowItem[] {
  const osb = hostCtx?.get('osBridge')
  if (!osb) return []
  const raw = osb.listOpenWindowsFast()
  const fgHwnd = osb.getForegroundHwnd()
  const isShellForeground =
    trayPopupOpen ||
    Boolean(fgHwnd && resolveShellDisplayIdByHwnd(fgHwnd) !== null) ||
    Boolean(BrowserWindow.getFocusedWindow())
  const res = buildStableOverlayDockWindows(raw, overlayDockWindowOrder, {
    foregroundHwnd: fgHwnd,
    fallbackActiveHwnd: overlayDockLastActiveHwnd ?? osb.getMostRecentAliveExternalHwnd(),
    preserveActiveWhenForegroundMissing: isShellForeground,
  })
  overlayDockWindowOrder = res.nextOrder
  overlayDockLastActiveHwnd = res.activeHwnd
  return res.items
}

function hydrateOverlayDockWindowIcons(): void {
  if (overlayDockIconHydrating || !smartOverlayModeActive) return
  const osb = hostCtx?.get('osBridge')
  if (!osb) return
  const raw = osb.listOpenWindowsFast()
  if (!raw.some((w) => !w.isSuperagent && w.exePath && !w.iconDataUrl)) return
  overlayDockIconHydrating = true
  void osb
    .hydrateWindowIcons(raw)
    .then((updated) => {
      if (updated && smartOverlayModeActive) {
        hostCtx?.get('gateway')?.broadcast('overlayDock:windows', buildOverlayDockWindowsSnapshot())
      }
    })
    .catch(() => undefined)
    .finally(() => {
      overlayDockIconHydrating = false
    })
}

function scheduleOverlayDockWindowsBroadcast(): void {
  if (!smartOverlayModeActive) return
  if (overlayDockWindowsTimer) return
  overlayDockWindowsTimer = setTimeout(() => {
    overlayDockWindowsTimer = null
    if (!smartOverlayModeActive) return
    const items = buildOverlayDockWindowsSnapshot()
    hostCtx?.get('gateway')?.broadcast('overlayDock:windows', items)
    hydrateOverlayDockWindowIcons()
  }, 40)
  overlayDockWindowsTimer.unref?.()
}

function syncOverlayDockCounts(): void {
  const plugins = hostCtx?.get('sandboxHost')?.listPlugins() ?? []
  const edgeDockCount = plugins.filter((p) => p.enabled && p.manifest.mountMode === 'edge-dock').length
  const widgetCount = plugins.filter((p) => p.enabled && p.manifest.mountMode !== 'edge-dock').length
  const openWidgetCount =
    hostCtx?.get('widgetWindows')?.list().filter((w) => w.visible).length ?? 0
  const notifState = hostCtx?.get('notifications')?.getState()
  overlayDockManager.setCounts({
    edgeDockCount,
    widgetCount,
    openWidgetCount,
    notificationUnreadCount: notifState?.unreadCount ?? 0,
    notificationPersistentCount: notifState?.persistentCount ?? 0,
  })
}

function unregisterAltEHotkey(): void {
  if (altEHotkeyDisposer) {
    try {
      altEHotkeyDisposer()
    } catch {
      // ignore
    }
    altEHotkeyDisposer = null
  }
}

function registerAltEHotkey(): void {
  if (altEHotkeyDisposer || !hostCtx || smartOverlayModeActive) return
  altEHotkeyDisposer = hostCtx.get('osBridge')?.registerHotkey('Alt+E', () => {
    broadcastToggleEditMode()
  }) ?? null
}

const smartOverlayCoordinator = new SmartOverlayModeCoordinator({
  getSmartOverlayConfig: () => smartOverlayConfig,
  getRestoredShellConfig: async () => {
    const merged = await hostCtx?.get('configPatch')?.getMerged()
    return {
      taskbarMode: merged?.taskbarMode ?? taskbarMode,
      trayBackend: merged?.trayBackend ?? trayBackendMode,
      osdTakeover: Boolean(merged?.osdTakeover ?? osdTakeoverEnabled),
    }
  },
  setSmartOverlayModeFlag: (active) => {
    smartOverlayModeActive = active
  },
  closeTransientSurfaces: () => {
    overlayFocusController.clearReturnTarget()
    chatToggleController.clearReturnTarget()
    overlayDockManager.setPluginsPopoverOpen(false)
    closeTrayPopup()
    if (explorerWindow && !explorerWindow.isDestroyed()) {
      closeExplorerDeck({ immediate: true, restoreFocus: false })
    }
    if (activeOverlayView) {
      toggleOverlayView(null, undefined, { restoreFocus: false })
    }
    hostCtx?.get('switcher')?.cancel({ restoreFocus: false })
    hostCtx?.get('edgeDock')?.collapseAllUnpinned({ immediate: true })
  },
  stopShellPollingAndDestroyTopbars: () => {
    topbarFullscreenController.stop()
    externalEdgeDrawerController.stop()
    if (topbarSyncTimer) {
      clearTimeout(topbarSyncTimer)
      topbarSyncTimer = null
    }
    if (notificationEdgeDockPrewarmTimer) {
      clearTimeout(notificationEdgeDockPrewarmTimer)
      notificationEdgeDockPrewarmTimer = null
    }
    const osb = hostCtx?.get('osBridge')
    osb?.unregisterAllTopAppBars()
    for (const bundle of shellBundles.values()) {
      bundle.topbarSuppressedByFullscreen = false
      if (bundle.enforceTopbarTimer) {
        clearTimeout(bundle.enforceTopbarTimer)
        bundle.enforceTopbarTimer = null
      }
      if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed()) {
        bundle.topbarWindow.destroy()
      }
      bundle.topbarWindow = null
    }
  },
  restoreTaskbarAndDisableProxyOsd: () => {
    const osb = hostCtx?.get('osBridge')
    osb?.restoreTaskbarOnExit()
    shellTaskbarTakeoverApplied = false
    osb?.setTrayBackend('uia-legacy')
    osb?.setOsdTakeoverEnabled(false)
  },
  disableOsdTakeoverOnly: () => {
    hostCtx?.get('osBridge')?.setOsdTakeoverEnabled(false)
  },
  unregisterAllAppBars: () => {
    hostCtx?.get('osBridge')?.unregisterAllTopAppBars()
  },
  applyOverlayTaskbarAndAppBar: async () => {
    const osb = hostCtx?.get('osBridge')
    osb?.setOsdTakeoverEnabled(false)
    osb?.setTrayBackend(trayBackendMode)
    if (!isSmokeTest && !panicActive) {
      await applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false })
      syncSmartOverlayBottomAppBars()
      overlayDockManager.setConfig(smartOverlayConfig)
      overlayDrawerController.reconcileDisplay()
      void hostCtx?.get('widgetWindows')?.reconcileDisplays()
    }
  },
  detachAllDesktopTier2Views: () => hostCtx?.get('sandboxHost')?.detachAllDesktopTier2Views() ?? 0,
  destroyDesktopWindows: () => {
    const osb = hostCtx?.get('osBridge')
    for (const bundle of shellBundles.values()) {
      if (bundle.pinDesktopTimer) {
        clearTimeout(bundle.pinDesktopTimer)
        bundle.pinDesktopTimer = null
      }
      if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
        osb?.detachFromDesktop(bundle.desktopWindow)
        bundle.desktopWindow.destroy()
      }
      bundle.desktopWindow = null
      destroyAgentHomeWindow(bundle)
    }
  },
  setEdgeDockSuppressIdlePeek: (suppress) => {
    hostCtx?.get('edgeDock')?.setSuppressIdlePeek?.(suppress)
  },
  reconcileEdgeDock: () => {
    hostCtx?.get('edgeDock')?.reconcile()
  },
  activateDrawer: (cfg) => {
    overlayDrawerController.activate({ config: cfg, initialPhase: 'retracted' })
  },
  deactivateDrawer: () => {
    overlayDrawerController.deactivate()
    for (const bundle of shellBundles.values()) {
      if (bundle.agentHomeWindow) destroyAgentHomeWindow(bundle)
    }
  },
  activateDock: (cfg) => {
    overlayDockManager.activate(cfg, dockActivityTracker.getActiveDisplayId() ?? getPrimaryDisplayId())
    syncOverlayDockCounts()
    scheduleOverlayDockWindowsBroadcast()
  },
  deactivateDock: () => {
    if (overlayDockWindowsTimer) {
      clearTimeout(overlayDockWindowsTimer)
      overlayDockWindowsTimer = null
    }
    overlayDockWindowOrder = []
    overlayDockLastActiveHwnd = null
    overlayDockManager.deactivate()
  },
  suspendDockForPanic: () => {
    overlayDockManager.suspendForPanic()
  },
  activateWidgetWindows: (cfg) => {
    void hostCtx?.get('widgetWindows')?.activate(cfg)
  },
  deactivateWidgetWindows: () => {
    hostCtx?.get('widgetWindows')?.deactivate()
  },
  suspendWidgetWindowsForPanic: () => {
    hostCtx?.get('widgetWindows')?.suspendForPanic()
  },
  applyHookProfile: (profile) => {
    hostCtx?.get('osBridge')?.setHookProfile({
      ...profile,
      winEEnabled: isShellPluginEnabled('plugin-file-explorer'),
    })
  },
  ensureRegularDesktopAndTopbar: () => {
    for (const display of displayRegistry.list()) {
      if (!isDisplayManaged(display, monitorsConfig)) continue
      const existing = shellBundles.get(display.id)
      if (!existing) {
        createShellForDisplay(display)
      } else {
        updateShellForDisplay(existing, display, hostCtx?.get('osBridge'))
      }
    }
  },
  restoreNormalShell: async (restored) => {
    taskbarMode = restored.taskbarMode
    trayBackendMode = restored.trayBackend
    osdTakeoverEnabled = restored.osdTakeover
    const osb = hostCtx?.get('osBridge')
    osb?.setTrayBackend(trayBackendMode)
    osb?.setOsdTakeoverEnabled(osdTakeoverEnabled)
    if (!isSmokeTest && !panicActive) {
      await applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false })
      for (const bundle of shellBundles.values()) {
        if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed()) {
          syncTopbarAppBar(bundle, false)
        }
      }
      topbarFullscreenController.sync()
      topbarFullscreenController.syncPoll()
      externalEdgeDrawerController.sync()
      externalEdgeDrawerController.syncPoll()
    }
  },
  restoreNormalHooksAndHotkeys: async () => {
    const merged = await hostCtx?.get('configPatch')?.getMerged()
    const wm = hostCtx?.get('wm')
    const hasDeck = wm ? hasAnyDeckDisplay() : false
    const mode = wm?.getMode()
    hostCtx?.get('osBridge')?.setHookProfile({
      altTabEnabled: Boolean((merged?.altTabTakeover ?? altTabTakeoverEnabled) && hostCtx?.get('switcher')),
      winDEnabled: Boolean(merged?.winDTakeover ?? winDTakeover),
      winTapEnabled: true,
      startMenuTakeover: true,
      tilingWinEnabled: mode === 'tiling',
      winArrowEnabled: mode === 'tiling' || mode === 'agent-deck',
      winArrowHorizontalOnly: false,
      winEEnabled: hasDeck && isShellPluginEnabled('plugin-file-explorer'),
      winSEnabled: true,
      winWEnabled: hasDeck,
      winQEnabled: true,
    })
    wm?.syncTilingHotkeys()
    wm?.startFocusBorderWatch()
  },
  unregisterNonWindowsEditHotkeys: unregisterAltEHotkey,
  registerNonWindowsEditHotkeys: registerAltEHotkey,
  refreshTrayMenu,
  broadcastModeChanged: () => {
    const wmMode = hostCtx?.get('wm')?.getMode() ?? (smartOverlayModeActive ? 'smart-overlay' : 'agent-deck')
    hostCtx?.get('gateway')?.broadcast('shell:set-layout-mode', wmMode)
    hostCtx?.get('gateway')?.broadcast('os:displays-changed', {
      displays: displayRegistry.list(),
      reason: 'layout-mode-changed',
      topbarModes: buildTopbarModesMap(),
    })
  },
})

const chatToggleController = new ChatToggleController({
  getSnapshot: () => {
    const primaryId = getPrimaryDisplayId()
    const wm = hostCtx?.get('wm')
    const osb = hostCtx?.get('osBridge')
    const primaryDeckState = wm?.getDeckState(primaryId)
    const primaryDeckActive = Boolean(primaryDeckState?.active)
    const overlayDisplayId = activeOverlayDisplayId ?? primaryId
    const overlayBundle = shellBundles.get(overlayDisplayId)
    const overlayWin = overlayBundle?.overlayWindow
    const isAgentOverlayOpen = Boolean(
      activeOverlayView === 'agent' &&
        overlayWin &&
        !overlayWin.isDestroyed() &&
        overlayBundle?.overlayInteractive &&
        overlayWin.isVisible()
    )
    const otherOverlayView =
      activeOverlayView && activeOverlayView !== 'agent' ? activeOverlayView : null
    const focusedShellWin = BrowserWindow.getFocusedWindow()
    const isAgentSettingsFocused = Boolean(
      agentSettingsWindow && !agentSettingsWindow.isDestroyed() && focusedShellWin === agentSettingsWindow
    )
    let focusedDesktopDisplayId: string | null = null
    if (focusedShellWin && !focusedShellWin.isDestroyed()) {
      for (const bundle of shellBundles.values()) {
        if (bundle.desktopWindow === focusedShellWin) {
          focusedDesktopDisplayId = bundle.displayId
          break
        }
      }
    }
    let focusedExternalWindow: {
      hwnd: string
      displayId?: string
      deckPhase?: 'deck' | 'expanded'
    } | null = null
    const fg = osb?.getFocusedWindowFrame()
    if (fg?.hwnd) {
      let deckPhase: 'deck' | 'expanded' | undefined
      if (fg.displayId && wm) {
        const ds = wm.getDeckState(fg.displayId)
        if (
          ds?.active &&
          (ds.phase === 'deck' || ds.phase === 'expanded') &&
          ds.pages.some((p) => p.hwnd === fg.hwnd)
        ) {
          deckPhase = ds.phase
        }
      }
      focusedExternalWindow = {
        hwnd: fg.hwnd,
        ...(fg.displayId ? { displayId: fg.displayId } : {}),
        ...(deckPhase ? { deckPhase } : {}),
      }
    }
    const drawerActive = overlayDrawerController.isActive()
    const drawerState = drawerActive ? overlayDrawerController.getState() : null
    const drawerDisplayId = drawerState?.displayId ?? primaryId
    return {
      primaryDisplayId: primaryId,
      primaryDeckActive,
      primaryDeckPhase: primaryDeckActive ? (primaryDeckState?.phase ?? null) : null,
      primaryDeckActiveHwnd: primaryDeckActive ? (primaryDeckState?.activeHwnd ?? null) : null,
      smartOverlayActive: smartOverlayModeActive,
      overlayDrawerPhase: drawerState?.phase ?? null,
      isAgentHomeFocused: isAgentHomeWindowFocused(drawerDisplayId),
      isAgentOverlayOpen,
      otherOverlayView,
      isExplorerOpen: isExplorerDeckOpen(),
      explorerDisplayId,
      parkedFocus: wm?.getParkedFocusState() ?? null,
      isAgentSettingsFocused,
      focusedDesktopDisplayId,
      focusedExternalWindow,
    }
  },
  isExternalWindowAlive: (hwnd) =>
    Boolean(hostCtx?.get('osBridge')?.isExternalWindowAlive(hwnd)),
  isParkedWindowAlive: (hwnd, displayId) => {
    const wm = hostCtx?.get('wm')
    if (!wm) return false
    const onDisplay = wm.getDeckState(displayId)?.parkedWindows?.some((p) => p.hwnd === hwnd)
    if (onDisplay) return true
    return wm.getAllParkedHwnds().includes(hwnd)
  },
  isAgentSettingsAlive: () =>
    Boolean(agentSettingsWindow && !agentSettingsWindow.isDestroyed() && agentSettingsWindow.isVisible()),
  closeExplorerImmediate: () => {
    closeExplorerDeck({ immediate: true, restoreFocus: false })
  },
  collapseUnpinnedEdgeDocks: () => {
    hostCtx?.get('edgeDock')?.collapseAllUnpinned({ immediate: true })
  },
  dismissOtherOverlay: () => {
    if (activeOverlayView === 'switcher') {
      hostCtx?.get('switcher')?.cancel({ restoreFocus: false })
    } else if (activeOverlayView) {
      toggleOverlayView(null, undefined, { restoreFocus: false })
    }
  },
  blurParkedFocus: () => {
    hostCtx?.get('wm')?.deckBlurParkedFocus(false)
  },
  focusDeckHome: (primaryId) => {
    ensureAgentHomeWindow(primaryId)
    dockActivityTracker.notifyDisplayActivity(primaryId, 'shell-focus')
    hostCtx?.get('wm')?.deckFocusHome(primaryId)
  },
  openAgentOverlay: () => {
    toggleOverlayView('agent')
  },
  closeAgentOverlay: () => {
    toggleOverlayView(null, undefined, { restoreFocus: false })
  },
  openOverlayDrawer: (phase = 'home') => {
    overlayDrawerController.setPhase(phase)
  },
  retractOverlayDrawer: () => {
    overlayDrawerController.setPhase('retracted', { restoreFocus: false })
  },
  openExplorer: (displayId) => openExplorerDeck(undefined, displayId),
  focusParkedWindow: (hwnd, displayId) =>
    Boolean(hostCtx?.get('wm')?.deckFocusParkedWindow(hwnd, displayId)),
  focusAgentSettings: () => {
    if (!agentSettingsWindow || agentSettingsWindow.isDestroyed()) return false
    agentSettingsWindow.show()
    agentSettingsWindow.focus()
    if (process.platform === 'win32') {
      const osb = hostCtx?.get('osBridge')
      const hwnd = osb?.getWindowHandleString(agentSettingsWindow)
      if (hwnd) osb?.focusWindow(hwnd)
    }
    if (!agentSettingsWindow.webContents.isDestroyed()) agentSettingsWindow.webContents.focus()
    return true
  },
  focusDesktopWindow: (displayId) => {
    focusDesktopShellWindow(displayId)
  },
  focusExternalWindow: (hwnd) => Boolean(hostCtx?.get('osBridge')?.focusWindow(hwnd)),
  returnPrimaryDeckFromHome: (opts) => {
    const wm = hostCtx?.get('wm')
    if (!wm) return { returned: false, phase: 'home' }
    const res = wm.deckReturnFromHome(opts)
    return { returned: res.returned, phase: res.phase }
  },
  jumpDeckPage: (hwnd, displayId) => {
    const wm = hostCtx?.get('wm')
    if (wm) {
      wm.deckJumpToPage(hwnd, displayId)
      return true
    }
    return Boolean(hostCtx?.get('osBridge')?.focusWindow(hwnd))
  },
})

function switchToAgentChat(): void {
  if (panicActive || isSmokeTest) return
  chatToggleController.toggle()
}

function enrichDeckStateWithGeometry(state: DeckState): DeckState {
  const bundle = shellBundles.get(state.displayId)
  const waDip = getWorkAreaDip(state.displayId)
  const peekDip = getPeekRectDip(waDip, state.peekWidthDip, state.pagerSide)
  const computedOriginX = bundle?.agentHomeBoundsMode === 'peek' ? peekDip.x - waDip.x : 0
  return {
    ...state,
    workAreaDip: state.workAreaDip ?? waDip,
    windowOriginX: state.windowOriginX ?? computedOriginX,
  }
}

function syncAgentHomeForDeckState(
  deckState: DeckState,
  opts?: { skipFocusHome?: boolean }
): void {
  if (smartOverlayModeActive) return
  const bundle = shellBundles.get(deckState.displayId)
  if (!bundle) return
  syncDesktopActivationPolicy(bundle, deckState)
  if (deckState.displayId !== getPrimaryDisplayId() || deckState.hasHome === false) {
    if (bundle.agentHomeWindow) destroyAgentHomeWindow(bundle)
    return
  }
  if (isSmokeTest || isLivenessTest || panicActive) {
    if (bundle.agentHomeWindow && !bundle.agentHomeWindow.isDestroyed()) {
      bundle.agentHomeWindow.hide()
    }
    return
  }
  if (!deckState.active) {
    chatToggleController.clearReturnTarget()
    destroyAgentHomeWindow(bundle)
    return
  }

  if (deckState.phase !== 'home') {
    chatToggleController.clearReturnTarget()
  }

  const win = ensureAgentHomeWindow(deckState.displayId)
  if (!win || win.isDestroyed()) return
  const waDip = getWorkAreaDip(deckState.displayId)
  const peekDip = getPeekRectDip(waDip, deckState.peekWidthDip, deckState.pagerSide)
  bundle.agentHomeWaDip = waDip
  deckState.workAreaDip = waDip

  if (deckState.phase === 'home' || deckState.phase === 'router-viewer') {
    if (bundle.agentHomeSlideTimer) {
      clearTimeout(bundle.agentHomeSlideTimer)
      bundle.agentHomeSlideTimer = null
    }
    bundle.pendingSlideDeckState = null
    deckState.windowOriginX = 0
    const wasFullAndVisible = bundle.agentHomeBoundsMode === 'full' && win.isVisible()
    const curBounds = win.getBounds()
    if (
      curBounds.x !== waDip.x ||
      curBounds.y !== waDip.y ||
      curBounds.width !== waDip.w ||
      curBounds.height !== waDip.h
    ) {
      win.setBounds({ x: waDip.x, y: waDip.y, width: waDip.w, height: waDip.h })
    }
    bundle.agentHomeBoundsMode = 'full'
    // 仅在真正切入 home / router-viewer 阶段（或窗口尚未显示）且文件浏览器未打开时抬升并聚焦，
    // 防止后台窗口关闭/配置同步等被动 relayout 压住 Win+E 文件牌堆或外部浮动窗口。
    if (!wasFullAndVisible && !isExplorerDeckOpen()) {
      const osb = hostCtx?.get('osBridge')
      if (opts?.skipFocusHome) {
        win.showInactive()
        win.moveTop()
        osb?.raiseWindowNonTopmost(win)
      } else {
        win.show()
        win.moveTop()
        osb?.raiseWindowNonTopmost(win)
        win.focus()
        if (process.platform === 'win32' && osb) {
          const hwnd = osb.getWindowHandleString(win)
          if (hwnd) osb.focusWindow(hwnd)
        }
        if (!win.webContents.isDestroyed()) win.webContents.focus()
      }
    } else if (!win.isVisible()) {
      win.showInactive()
    }
    return
  }

  if (deckState.phase === 'expanded') {
    if (bundle.agentHomeSlideTimer) {
      clearTimeout(bundle.agentHomeSlideTimer)
      bundle.agentHomeSlideTimer = null
    }
    bundle.pendingSlideDeckState = null
    deckState.windowOriginX = 0
    bundle.agentHomeBoundsMode = 'hidden'
    win.hide()
    return
  }

  // phase === 'deck' | 'desktop'
  // 若 210ms 抽屉收起动画仍在进行中（用户连按 Win+→ 连续翻页），仅刷新最新目标页而不提前硬切 48px 窗口。
  if (bundle.agentHomeSlideTimer && bundle.agentHomeBoundsMode === 'full') {
    bundle.pendingSlideDeckState = { ...deckState }
    deckState.windowOriginX = 0
    deckState.animating = true
    return
  }

  if (deckState.animating && bundle.agentHomeBoundsMode === 'full') {
    deckState.windowOriginX = 0
    bundle.pendingSlideDeckState = { ...deckState }
    win.setBounds({ x: waDip.x, y: waDip.y, width: waDip.w, height: waDip.h })
    win.showInactive()
    bundle.agentHomeSlideTimer = setTimeout(() => {
      bundle.agentHomeSlideTimer = null
      const latest = bundle.pendingSlideDeckState ?? deckState
      bundle.pendingSlideDeckState = null
      if (win.isDestroyed() || panicActive || bundle.agentHomeWindow !== win) return
      const curWa = getWorkAreaDip(latest.displayId)
      const curPeek = getPeekRectDip(curWa, latest.peekWidthDip, latest.pagerSide)
      win.setBounds({ x: curPeek.x, y: curPeek.y, width: curPeek.w, height: curPeek.h })
      bundle.agentHomeBoundsMode = 'peek'
      sendToWindow(win, 'wm:deck-state', {
        ...latest,
        animating: false,
        workAreaDip: curWa,
        windowOriginX: curPeek.x - curWa.x,
      })
      if (
        latest.phase !== 'desktop' &&
        latest.activeHwnd &&
        !isExplorerDeckOpen() &&
        !hostCtx?.get('wm')?.getParkedFocusState()
      ) {
        hostCtx?.get('osBridge')?.focusWindow(latest.activeHwnd)
      }
    }, 210)
    return
  }

  deckState.windowOriginX = peekDip.x - waDip.x
  const wasPeekAndVisible = bundle.agentHomeBoundsMode === 'peek' && win.isVisible()
  const curBounds = win.getBounds()
  if (
    curBounds.x !== peekDip.x ||
    curBounds.y !== peekDip.y ||
    curBounds.width !== peekDip.w ||
    curBounds.height !== peekDip.h
  ) {
    win.setBounds({ x: peekDip.x, y: peekDip.y, width: peekDip.w, height: peekDip.h })
  }
  bundle.agentHomeBoundsMode = 'peek'
  if (!wasPeekAndVisible) {
    win.showInactive()
  }
}

function hasAnyDeckDisplay(): boolean {
  const wm = hostCtx?.get('wm')
  if (!wm) return false
  return wm.getMode() === 'agent-deck' || wm.getAllDeckStates().some((ds) => ds.active)
}

function isExplorerDeckOpen(): boolean {
  return Boolean(explorerWindow && !explorerWindow.isDestroyed() && !explorerClosing)
}

function consumeExplorerPendingPath(): string | null {
  const pending = pendingExplorerOpenPath
  pendingExplorerOpenPath = null
  return pending
}

function syncExplorerWindowBounds(): void {
  if (!explorerWindow || explorerWindow.isDestroyed() || !explorerDisplayId) return
  const waDip = getWorkAreaDip(explorerDisplayId)
  explorerWindow.setBounds({ x: waDip.x, y: waDip.y, width: waDip.w, height: waDip.h })
}

function captureFocusBeforeExplorer():
  | { kind: 'agent-home'; displayId: string }
  | { kind: 'external'; hwnd: string }
  | { kind: 'desktop'; displayId: string }
  | null {
  const focusedWin = BrowserWindow.getFocusedWindow()
  if (focusedWin && !focusedWin.isDestroyed()) {
    for (const bundle of shellBundles.values()) {
      if (bundle.agentHomeWindow === focusedWin) {
        return { kind: 'agent-home', displayId: bundle.displayId }
      }
      if (bundle.desktopWindow === focusedWin) {
        return { kind: 'desktop', displayId: bundle.displayId }
      }
    }
  }
  const fgHwnd = hostCtx?.get('osBridge')?.getFocusedWindowFrame()?.hwnd
  if (fgHwnd) {
    return { kind: 'external', hwnd: fgHwnd }
  }
  const primaryBundle = getPrimaryBundle()
  if (
    primaryBundle?.agentHomeWindow &&
    !primaryBundle.agentHomeWindow.isDestroyed() &&
    primaryBundle.agentHomeBoundsMode === 'full'
  ) {
    return { kind: 'agent-home', displayId: primaryBundle.displayId }
  }
  return null
}

function restoreFocusAfterExplorer(): void {
  const prev = prevFocusBeforeExplorer
  prevFocusBeforeExplorer = null
  if (!prev || panicActive) return
  if (prev.kind === 'agent-home') {
    focusAgentHome(prev.displayId)
  } else if (prev.kind === 'external') {
    hostCtx?.get('osBridge')?.focusWindow(prev.hwnd)
  } else if (prev.kind === 'desktop') {
    const win = shellBundles.get(prev.displayId)?.desktopWindow
    if (win && !win.isDestroyed()) {
      win.show()
      win.focus()
    }
  }
}

function clearExplorerReadyHandshake(): void {
  if (explorerReadyTimer) {
    clearTimeout(explorerReadyTimer)
    explorerReadyTimer = null
  }
  revealPendingExplorerWindow = null
}

function notifyExplorerReady(): boolean {
  if (!explorerWindow || explorerWindow.isDestroyed() || explorerClosing || panicActive) {
    return false
  }
  if (revealPendingExplorerWindow) {
    revealPendingExplorerWindow()
    return true
  }
  return explorerWindow.isVisible()
}

function destroyExplorerWindowNow(): void {
  clearExplorerReadyHandshake()
  if (explorerCloseTimer) {
    clearTimeout(explorerCloseTimer)
    explorerCloseTimer = null
  }
  explorerClosing = false
  pendingExplorerOpenPath = null
  const win = explorerWindow
  explorerWindow = null
  explorerDisplayId = null
  if (win && !win.isDestroyed()) {
    win.destroy()
  }
}

function revealAndFocusExplorerWindow(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  win.show()
  win.focus()
  if (process.platform === 'win32') {
    const osb = hostCtx?.get('osBridge')
    if (osb) {
      osb.raiseWindowNonTopmost(win)
      const hwnd = osb.getWindowHandleString(win)
      if (hwnd) osb.focusWindow(hwnd)
    }
  }
  if (!win.webContents.isDestroyed()) win.webContents.focus()
}

function openExplorerDeck(targetPath?: string, displayId?: string): boolean {
  if (panicActive || isSmokeTest || !isShellPluginEnabled('plugin-file-explorer')) return false
  if (!smartOverlayModeActive && hostCtx?.get('wm') && !hasAnyDeckDisplay()) {
    return false
  }
  if (activeOverlayView) toggleOverlayView(null, undefined, { restoreFocus: false })
  overlayFocusController.clearReturnTarget()
  chatToggleController.clearReturnTarget()

  // 若旧窗口尚在 170ms 退出动画中，直接销毁重建，防止复用 exiting=true 的透明窗。
  if (explorerClosing) {
    destroyExplorerWindowNow()
  } else if (explorerCloseTimer) {
    clearTimeout(explorerCloseTimer)
    explorerCloseTimer = null
  }

  const targetId =
    displayId && shellBundles.has(displayId) ? displayId : resolveActiveOverlayDisplayId()
  dockActivityTracker.notifyDisplayActivity(targetId, 'explorer-operation')
  const waDip = getWorkAreaDip(targetId)

  if (explorerWindow && !explorerWindow.isDestroyed()) {
    explorerDisplayId = targetId
    explorerWindow.setBounds({ x: waDip.x, y: waDip.y, width: waDip.w, height: waDip.h })
    if (targetPath) {
      sendToWindow(explorerWindow, 'explorer:open-path', { path: targetPath })
    }
    revealAndFocusExplorerWindow(explorerWindow)
    hostCtx?.get('gateway')?.broadcast('explorer:visibility-changed', {
      open: true,
      displayId: targetId,
    })
    return true
  }

  prevFocusBeforeExplorer = captureFocusBeforeExplorer()
  pendingExplorerOpenPath = targetPath ?? null
  explorerDisplayId = targetId

  const win = new BrowserWindow({
    x: waDip.x,
    y: waDip.y,
    width: waDip.w,
    height: waDip.h,
    frame: false,
    thickFrame: false,
    roundedCorners: false,
    transparent: true,
    backgroundColor: '#00000000',
    alwaysOnTop: false,
    autoHideMenuBar: true,
    skipTaskbar: true,
    resizable: false,
    movable: false,
    focusable: true,
    show: false,
    hasShadow: false,
    title: getHostTranslator().t('window.fileExplorer'),
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  hostCtx?.get('osBridge')?.disableDwmTransitions(win)
  explorerWindow = win

  win.on('closed', () => {
    if (explorerWindow === win) {
      clearExplorerReadyHandshake()
      if (explorerCloseTimer) {
        clearTimeout(explorerCloseTimer)
        explorerCloseTimer = null
      }
      explorerWindow = null
      explorerDisplayId = null
      explorerClosing = false
      pendingExplorerOpenPath = null
      hostCtx?.get('gateway')?.broadcast('explorer:visibility-changed', {
        open: false,
        displayId: null,
      })
    }
  })

  clearExplorerReadyHandshake()
  let electronReady = false
  let rendererReady = false
  let revealed = false
  const tryReveal = (force = false) => {
    if (revealed || win.isDestroyed() || explorerWindow !== win || explorerClosing || panicActive) {
      return
    }
    if (!force && (!electronReady || !rendererReady)) return
    revealed = true
    clearExplorerReadyHandshake()
    revealAndFocusExplorerWindow(win)
    topbarFullscreenController.sync()
  }
  revealPendingExplorerWindow = () => {
    rendererReady = true
    tryReveal(false)
  }
  win.once('ready-to-show', () => {
    electronReady = true
    tryReveal(false)
  })
  explorerReadyTimer = setTimeout(() => {
    tryReveal(true)
  }, 420)

  loadWindowUrl(win, 'explorer', { displayId: targetId })
  hostCtx?.get('gateway')?.broadcast('explorer:visibility-changed', {
    open: true,
    displayId: targetId,
  })
  return true
}

function closeExplorerDeck(opts?: { immediate?: boolean; restoreFocus?: boolean }): void {
  if (!explorerWindow || explorerWindow.isDestroyed()) {
    destroyExplorerWindowNow()
    prevFocusBeforeExplorer = null
    topbarFullscreenController.sync()
    return
  }
  const shouldRestore = opts?.restoreFocus !== false
  if (opts?.immediate || !explorerWindow.isVisible()) {
    const wasVisible = explorerWindow.isVisible()
    destroyExplorerWindowNow()
    hostCtx?.get('gateway')?.broadcast('explorer:visibility-changed', {
      open: false,
      displayId: null,
    })
    if (shouldRestore && wasVisible) restoreFocusAfterExplorer()
    else prevFocusBeforeExplorer = null
    topbarFullscreenController.sync()
    return
  }
  if (explorerClosing) return
  clearExplorerReadyHandshake()
  explorerClosing = true
  lastOutsideDismissAt = Date.now()
  hostCtx?.get('gateway')?.broadcast('explorer:visibility-changed', {
    open: false,
    displayId: null,
  })
  sendToWindow(explorerWindow, 'explorer:closing', {})
  if (shouldRestore) restoreFocusAfterExplorer()
  else prevFocusBeforeExplorer = null
  explorerCloseTimer = setTimeout(() => {
    destroyExplorerWindowNow()
    topbarFullscreenController.sync()
  }, 170)
}

function toggleExplorerDeck(displayId?: string): boolean {
  if (isExplorerDeckOpen()) {
    closeExplorerDeck({ restoreFocus: true })
    return false
  }
  const opened = openExplorerDeck(undefined, displayId)
  topbarFullscreenController.sync()
  return opened
}

function resolveDisplayIdForBrowserWindow(
  win: BrowserWindow | null | undefined
): string | null {
  if (!win || win.isDestroyed()) return null
  if (explorerWindow === win) {
    return explorerDisplayId ?? getPrimaryDisplayId()
  }
  const widgetDisplayId = hostCtx?.get('widgetWindows')?.getDisplayIdForWindow(win)
  if (widgetDisplayId) return widgetDisplayId
  for (const bundle of shellBundles.values()) {
    if (
      bundle.desktopWindow === win ||
      bundle.topbarWindow === win ||
      bundle.overlayWindow === win ||
      bundle.agentHomeWindow === win
    ) {
      return bundle.displayId
    }
  }
  try {
    return String(screen.getDisplayMatching(win.getBounds()).id)
  } catch {
    return null
  }
}

function resolveShellDisplayIdByHwnd(hwnd: string): string | null {
  const osb = hostCtx?.get('osBridge')
  if (!osb || !hwnd) return null
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    if (osb.getWindowHandleString(win) === hwnd) {
      return resolveDisplayIdForBrowserWindow(win)
    }
  }
  return null
}

function resolveDisplayIdForHwnd(
  hwnd: string,
  options?: { requireForeground?: boolean }
): string | null {
  const osb = hostCtx?.get('osBridge')
  if (!hwnd) return null
  if (options?.requireForeground) {
    const fgHwnd = osb?.getForegroundHwnd() ?? null
    if (fgHwnd && fgHwnd !== hwnd) return null
  }
  return (
    resolveShellDisplayIdByHwnd(hwnd) ??
    osb?.getWindowDisplayIdByHwnd(hwnd, options) ??
    null
  )
}

function getFocusedShellDisplayId(): string | null {
  return resolveDisplayIdForBrowserWindow(BrowserWindow.getFocusedWindow())
}

function resolveActiveOverlayDisplayId(
  target: ActiveOverlayTarget = monitorsConfig.activeOverlayTarget
): string {
  let candidate: string | null = null
  if (target === 'primary') {
    candidate = getPrimaryDisplayId()
  } else if (target === 'focused-window') {
    const osb = hostCtx?.get('osBridge')
    candidate =
      getFocusedShellDisplayId() ??
      osb?.getFocusedWindowDisplayId() ??
      osb?.getFocusedWindowFrame()?.displayId ??
      null
    if (!candidate) {
      try {
        candidate = String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id)
      } catch {
        candidate = null
      }
    }
  } else {
    try {
      candidate = String(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id)
    } catch {
      candidate = null
    }
  }
  const display = candidate ? displayRegistry.getById(candidate) : null
  if (display && isDisplayManaged(display, monitorsConfig) && shellBundles.has(display.id)) {
    return display.id
  }
  const primary = displayRegistry.getPrimary()
  if (primary && isDisplayManaged(primary, monitorsConfig) && shellBundles.has(primary.id)) {
    return primary.id
  }
  for (const d of displayRegistry.list()) {
    if (isDisplayManaged(d, monitorsConfig) && shellBundles.has(d.id)) return d.id
  }
  return primary?.id ?? getPrimaryDisplayId()
}

function toggleOverlayView(
  view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null,
  targetOrContext?: string | OverlayViewContext,
  opts?: { focus?: boolean; restoreFocus?: boolean }
): void {
  if (panicActive) return
  if (view === null) {
    const prevView = activeOverlayView
    const prevDisplayId = activeOverlayDisplayId
    if (prevView !== null) lastOutsideDismissAt = Date.now()
    if (prevView === 'agent') {
      chatToggleController.clearReturnTarget()
    }
    const primaryId = getPrimaryDisplayId()
    const keepPromptOverlay =
      shouldKeepOverlayInteractiveOnViewClose({
        smartOverlayModeActive,
        overlayPromptActive,
        displayId: prevDisplayId,
        primaryDisplayId: primaryId,
      }) ||
      (!prevDisplayId && smartOverlayModeActive && overlayPromptActive)
    const shouldRestoreFocus =
      prevView !== null && !isSmokeTest && !keepPromptOverlay && opts?.restoreFocus !== false
    activeOverlayView = null
    activeOverlayContext = null
    if (prevDisplayId) {
      if (keepPromptOverlay) {
        resetOverlayWindowBounds(prevDisplayId)
        setOverlayInteractive(prevDisplayId, true, true)
      } else {
        const prevBundle = shellBundles.get(prevDisplayId)
        setOverlayInteractive(prevDisplayId, false, true, { skipBlur: shouldRestoreFocus })
        if (prevBundle) syncPassiveOverlayVisibility(prevBundle)
      }
    } else {
      for (const bundle of shellBundles.values()) {
        if (
          shouldKeepOverlayInteractiveOnViewClose({
            smartOverlayModeActive,
            overlayPromptActive,
            displayId: bundle.displayId,
            primaryDisplayId: primaryId,
          })
        ) {
          resetOverlayWindowBounds(bundle.displayId)
          setOverlayInteractive(bundle.displayId, true, true)
          continue
        }
        if (bundle.overlayInteractive) {
          setOverlayInteractive(bundle.displayId, false, true, { skipBlur: shouldRestoreFocus })
        }
        syncPassiveOverlayVisibility(bundle)
      }
    }
    activeOverlayDisplayId = null
    if (!keepPromptOverlay) {
      const restoreRes = overlayFocusController.restoreOnClose({
        restoreFocus: shouldRestoreFocus,
        displayId: prevDisplayId ?? undefined,
      })
      if (shouldRestoreFocus && !restoreRes.restored) {
        if (prevDisplayId) {
          const win = shellBundles.get(prevDisplayId)?.overlayWindow
          if (win && !win.isDestroyed() && win.isFocused()) {
            win.blur()
          }
        } else {
          for (const bundle of shellBundles.values()) {
            const win = bundle.overlayWindow
            if (win && !win.isDestroyed() && win.isFocused()) {
              win.blur()
            }
          }
        }
      }
    }
    hostCtx?.get('edgeDock')?.resyncClickCatcher()
    overlayDockManager.resyncClickCatcher()
    hostCtx?.get('wm')?.scheduleFocusBorderSettle(50)
    hostCtx?.get('gateway')?.broadcast('overlay:view', {
      view: null,
      context: null,
      displayId: prevDisplayId ?? undefined,
    })
    return
  }
  if (!isOverlayViewAllowed(view)) return
  overlayDockManager.setPluginsPopoverOpen(false)
  const targetId = resolveActiveOverlayDisplayId()
  if (view === 'agent') {
    const normalizedCtx = asAgentOverlayContext(normalizeOverlayContext(targetOrContext))
    if (normalizedCtx?.initialTab === 'settings') {
      openAgentSettingsWindow({ tab: normalizedCtx.initialSettingsTab })
      return
    }
  }
  if (view === 'agent' && !isSmokeTest) {
    if (smartOverlayModeActive) {
      if (activeOverlayView) toggleOverlayView(null, undefined, { restoreFocus: false })
      const normalizedCtx = asAgentOverlayContext(normalizeOverlayContext(targetOrContext))
      if (!normalizedCtx) {
        switchToAgentChat()
      } else {
        overlayDrawerController.setPhase('home', { context: normalizedCtx })
      }
      return
    }
    if (explorerWindow && !explorerWindow.isDestroyed()) {
      closeExplorerDeck({ immediate: true, restoreFocus: false })
    }
    const primaryId = getPrimaryDisplayId()
    const primaryDeckActive = Boolean(hostCtx?.get('wm')?.getDeckState(primaryId)?.active)
    const targetDeckActive = Boolean(hostCtx?.get('wm')?.getDeckState(targetId)?.active)
    // 当活跃屏处于 agent-deck（或目标即为主屏）且主屏常驻主页已启用时，复用常驻 agentHomeWindow；
    // 若用户正在处于平铺/自由模式的副屏上按 Alt+A，则尊重 activeOverlayTarget 在该副屏弹出轻量对话浮层。
    if (primaryDeckActive && (targetId === primaryId || targetDeckActive)) {
      if (activeOverlayView) toggleOverlayView(null, undefined, { restoreFocus: false })
      const normalizedCtx = asAgentOverlayContext(normalizeOverlayContext(targetOrContext))
      const bundle = shellBundles.get(primaryId)
      if (bundle) {
        const win = ensureAgentHomeWindow(primaryId)
        hostCtx?.get('wm')?.deckFocusHome(primaryId)
        if (normalizedCtx) {
          if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
            sendToWindow(win, 'agent-home:context', { displayId: primaryId, context: normalizedCtx })
          } else {
            bundle.pendingAgentHomeContext = normalizedCtx
          }
        }
      }
      return
    }
  }
  const prevView = activeOverlayView
  const wasOverlayOpen = prevView !== null
  const shouldFocus = opts?.focus ?? true
  overlayFocusController.onOverlayOpening({
    wasOverlayOpen,
    shouldFocus,
    targetDisplayId: targetId,
  })
  hostCtx?.get('edgeDock')?.collapseAllUnpinned({ immediate: true })
  dockActivityTracker.notifyDisplayActivity(targetId, 'overlay-operation')
  if (activeOverlayDisplayId && activeOverlayDisplayId !== targetId) {
    const prevBundle = shellBundles.get(activeOverlayDisplayId)
    if (prevBundle) {
      setOverlayInteractive(activeOverlayDisplayId, false, true, { skipBlur: true })
      clearBundleOverlayHideTimer(prevBundle)
      prevBundle.overlayWindow?.hide()
      resetOverlayWindowBounds(activeOverlayDisplayId)
    }
  }
  if (view === 'agent' && chatToggleController.getReturnTarget() === null) {
    chatToggleController.captureOverlayReturnTarget()
  } else if (view !== 'agent') {
    chatToggleController.clearReturnTarget()
  }
  activeOverlayView = view
  activeOverlayDisplayId = targetId
  activeOverlayContext = normalizeOverlayContext(targetOrContext)
  if (prevView === 'switcher' && view !== 'switcher') {
    hostCtx?.get('switcher')?.cancel({ restoreFocus: false })
  }
  const bundle = shellBundles.get(targetId)
  if (!bundle) return
  bundle.passiveOverlayVisible = false
  ensureOverlayWindow(targetId)
  // 上一个视图可能让窗口保持在收缩后的面板尺寸：每个视图均从全屏显示器尺寸启动；
  // 渲染进程会在面板布局完成后再次收缩窗口。
  resetOverlayWindowBounds(targetId)
  hostCtx?.get('wm')?.clearFocusBorderOverlay()
  setOverlayInteractive(targetId, true, shouldFocus)
  hostCtx?.get('gateway')?.broadcast('overlay:view', {
    view,
    context: activeOverlayContext,
    targetPluginId: getOverlayTargetPluginId(activeOverlayContext),
    displayId: targetId,
  })
}

/** 用户点击外部时会自动关闭的面板视图。 */
const OUTSIDE_CLICK_CLOSABLE_VIEWS = new Set(['launcher', 'agent', 'health'])

/**
 * 浮层窗口已收缩至面板大小，因此面板外的点击不会到达渲染进程。
 * 原生鼠标钩子（由 `armOverlayClickCatcher` 启用）负责上报此类点击。
 */
function handleOverlayOutsideClick(): void {
  if (nativeDialogOpenCount > 0) return
  if (!activeOverlayView) {
    if (overlayDockManager.handleOutsideClick()) {
      lastOutsideDismissAt = Date.now()
      return
    }
    if (hostCtx?.get('edgeDock')?.handleOutsideClick()) {
      lastOutsideDismissAt = Date.now()
    }
    return
  }
  const bundle = shellBundles.get(activeOverlayDisplayId ?? '')
  if (!bundle?.overlayInteractive) return
  if (activeOverlayView === 'switcher') {
    lastOutsideDismissAt = Date.now()
    hostCtx?.get('switcher')?.cancel({ restoreFocus: false })
    return
  }
  if (!OUTSIDE_CLICK_CLOSABLE_VIEWS.has(activeOverlayView)) return
  lastOutsideDismissAt = Date.now()
  toggleOverlayView(null, undefined, { restoreFocus: false })
}

function createShellBundleRecord(display: DisplayMetrics): DisplayShellBundle {
  const topbarMode = smartOverlayModeActive
    ? 'none'
    : resolveDisplayTopbarMode(display, monitorsConfig)
  const bundle: DisplayShellBundle = {
    displayId: display.id,
    displayKey: display.displayKey,
    topbarMode,
    desktopWindow: null,
    topbarWindow: null,
    overlayWindow: null,
    agentHomeWindow: null,
    agentHomeBoundsMode: 'hidden',
    agentHomeSlideTimer: null,
    pendingSlideDeckState: null,
    agentHomeWaDip: null,
    pendingAgentHomeContext: null,
    overlayInteractive: false,
    passiveOverlayVisible: false,
    currentSnapActive: false,
    currentFocusBorderActive: false,
    overlayHideTimer: null,
    pinDesktopTimer: null,
    enforceTopbarTimer: null,
    topbarSuppressedByFullscreen: false,
    desktopCanvasInteractive: false,
    desktopNoActivate: false,
  }
  shellBundles.set(display.id, bundle)
  return bundle
}

function createShellForDisplay(display: DisplayMetrics): DisplayShellBundle {
  if (smartOverlayModeActive) {
    const bundle = createShellBundleRecord(display)
    displayShellSnapshots.set(display.id, {
      boundsDip: cloneRect(display.boundsDip),
      boundsPx: cloneRect(display.boundsPx),
      scaleFactor: display.scaleFactor,
      topbarMode: 'none',
      statusbarEnabled: false,
    })
    return bundle
  }
  const statusbarEnabled = isShellPluginEnabled('plugin-statusbar')
  const topbarMode = resolveDisplayTopbarMode(display, monitorsConfig)
  const bundle = createShellBundleRecord(display)
  bundle.desktopWindow = createDesktopWindow(display, bundle)
  if (statusbarEnabled && topbarMode !== 'none') {
    bundle.topbarWindow = createTopbarWindow(display, topbarMode, bundle)
  }
  applyDesktopLayerForBundle(bundle, display)
  if (bundle.topbarWindow) syncTopbarAppBar(bundle, false)
  displayShellSnapshots.set(display.id, {
    boundsDip: cloneRect(display.boundsDip),
    boundsPx: cloneRect(display.boundsPx),
    scaleFactor: display.scaleFactor,
    topbarMode,
    statusbarEnabled,
  })
  return bundle
}

function updateShellForDisplay(
  bundle: DisplayShellBundle,
  display: DisplayMetrics,
  osb?: OSBridgeService
): boolean {
  const old = displayShellSnapshots.get(bundle.displayId)
  const statusbarEnabled = isShellPluginEnabled('plugin-statusbar')
  const desiredTopbarMode = resolveDisplayTopbarMode(display, monitorsConfig)
  const geometryChanged =
    !old ||
    !rectsEqual(old.boundsDip, display.boundsDip) ||
    !rectsEqual(old.boundsPx, display.boundsPx) ||
    old.scaleFactor !== display.scaleFactor
  const topbarChanged =
    !old || old.topbarMode !== desiredTopbarMode || old.statusbarEnabled !== statusbarEnabled
  bundle.displayKey = display.displayKey
  bundle.topbarMode = desiredTopbarMode

  if (smartOverlayModeActive) {
    if (geometryChanged && bundle.overlayWindow && !bundle.overlayWindow.isDestroyed()) {
      setWindowBoundsDipSafe(bundle.overlayWindow, display.boundsDip)
    }
    displayShellSnapshots.set(display.id, {
      boundsDip: cloneRect(display.boundsDip),
      boundsPx: cloneRect(display.boundsPx),
      scaleFactor: display.scaleFactor,
      topbarMode: 'none',
      statusbarEnabled: false,
    })
    return geometryChanged
  }

  if (geometryChanged || !bundle.desktopWindow || bundle.desktopWindow.isDestroyed()) {
    if (!bundle.desktopWindow || bundle.desktopWindow.isDestroyed()) {
      bundle.desktopWindow = createDesktopWindow(display, bundle)
    } else {
      setWindowBoundsDipSafe(bundle.desktopWindow, display.boundsDip)
    }
    applyDesktopLayerForBundle(bundle, display)
    if (bundle.overlayWindow && !bundle.overlayWindow.isDestroyed()) {
      setWindowBoundsDipSafe(bundle.overlayWindow, display.boundsDip)
    }
  }

  const wantTopbar = statusbarEnabled && desiredTopbarMode !== 'none'
  if (!wantTopbar) {
    bundle.topbarSuppressedByFullscreen = false
    osb?.unregisterTopAppBar(display.id)
    if (bundle.topbarWindow) {
      const win = bundle.topbarWindow
      bundle.topbarWindow = null
      if (bundle.enforceTopbarTimer) {
        clearTimeout(bundle.enforceTopbarTimer)
        bundle.enforceTopbarTimer = null
      }
      if (!win.isDestroyed()) win.destroy()
    }
  } else if (!bundle.topbarWindow || bundle.topbarWindow.isDestroyed()) {
    bundle.topbarWindow = createTopbarWindow(display, desiredTopbarMode, bundle)
    syncTopbarAppBar(bundle, false)
  } else if (geometryChanged || topbarChanged) {
    setWindowBoundsDipSafe(bundle.topbarWindow, {
      x: display.boundsDip.x,
      y: display.boundsDip.y,
      w: display.boundsDip.w,
      h: TOPBAR_HEIGHT,
    })
    syncTopbarAppBar(bundle, false)
    if (!panicActive && !isSmokeTest) scheduleEnforceTopbar(bundle, 80)
  }

  displayShellSnapshots.set(bundle.displayId, {
    boundsDip: cloneRect(display.boundsDip),
    boundsPx: cloneRect(display.boundsPx),
    scaleFactor: display.scaleFactor,
    topbarMode: desiredTopbarMode,
    statusbarEnabled,
  })

  if (topbarChanged && wantTopbar) {
    hostCtx?.get('gateway')?.broadcast('os:displays-changed', {
      displays: displayRegistry.list(),
      reason: 'topbar-mode-changed',
      topbarModes: buildTopbarModesMap(),
    })
  }
  if ((geometryChanged || topbarChanged) && explorerDisplayId === bundle.displayId) {
    syncExplorerWindowBounds()
  }
  return geometryChanged || topbarChanged
}

async function reconcileDisplays(reason: string): Promise<void> {
  const seq = ++displayReconcileSeq
  if (sessionLockedOrSuspended) {
    pendingDisplayReconcileReason = reason
    return
  }
  const osb = hostCtx?.get('osBridge')
  const prevDisplays = displayRegistry.list()
  if (osb) {
    await osb.refreshNativeMirror(800)
    if (seq !== displayReconcileSeq || panicActive || sessionLockedOrSuspended) return
  }
  const displays = syncDisplayRegistry(osb)
  const topologyChanged = !displaysTopologyEqual(prevDisplays, displays)
  const forceFullReconcile =
    reason === 'unlock-screen' ||
    reason === 'resume' ||
    reason === 'display-added' ||
    reason === 'display-removed' ||
    reason === 'monitors-config' ||
    reason === 'statusbar-plugin-toggle' ||
    reason === 'win32-monitors-changed'
  if (osb && (topologyChanged || forceFullReconcile)) {
    await osb.refreshNativeMirror(800)
    if (seq !== displayReconcileSeq || panicActive || sessionLockedOrSuspended) return
  }
  const managed = displays.filter((d) => isDisplayManaged(d, monitorsConfig))
  const managedIds = new Set(managed.map((d) => d.id))
  let shellMutated = false

  for (const [displayId, bundle] of [...shellBundles]) {
    if (managedIds.has(displayId)) continue
    shellMutated = true
    osb?.unregisterTopAppBar(displayId)
    clearBundleTimers(bundle)
    // 在销毁 desktopWindow 之前先分离 Tier 2 视图，使渲染进程 / worker
    // 得以存活并无缝重新挂载到另一台显示器。
    hostCtx?.get('sandboxHost')?.detachTier2ViewsForDisplay(displayId)
    if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
      osb?.detachFromDesktop(bundle.desktopWindow)
      bundle.desktopWindow.destroy()
    }
    if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed()) {
      bundle.topbarWindow.destroy()
    }
    if (bundle.overlayWindow && !bundle.overlayWindow.isDestroyed()) {
      bundle.overlayWindow.destroy()
    }
    destroyAgentHomeWindow(bundle)
    shellBundles.delete(displayId)
    displayShellSnapshots.delete(displayId)
    hostCtx?.get('wm')?.handleDisplayRemoved(displayId)
    if (activeOverlayDisplayId === displayId) {
      activeOverlayDisplayId = null
      if (activeOverlayView) toggleOverlayView(null, undefined, { restoreFocus: false })
    }
    if (explorerDisplayId === displayId) {
      destroyExplorerWindowNow()
      hostCtx?.get('gateway')?.broadcast('explorer:visibility-changed', {
        open: false,
        displayId: null,
      })
    }
  }

  for (const display of managed) {
    const existing = shellBundles.get(display.id)
    if (!existing) {
      shellMutated = true
      createShellForDisplay(display)
    } else if (updateShellForDisplay(existing, display, osb)) {
      shellMutated = true
    }
  }

  const primaryId = getPrimaryDisplayId()
  const keepHomeDisplayId = smartOverlayModeActive
    ? overlayDrawerController.getState().displayId
    : primaryId
  for (const [displayId, bundle] of shellBundles) {
    if (displayId !== keepHomeDisplayId && bundle.agentHomeWindow) {
      destroyAgentHomeWindow(bundle)
    }
  }

  if (!topologyChanged && !shellMutated && !forceFullReconcile) {
    return
  }

  hostCtx?.get('gateway')?.broadcast('os:displays-changed', {
    displays: displayRegistry.list(),
    reason,
    topbarModes: buildTopbarModesMap(),
  })
  if (smartOverlayModeActive) {
    syncSmartOverlayBottomAppBars()
    hostCtx?.get('edgeDock')?.reconcile()
    overlayDrawerController.reconcileDisplay()
    overlayDockManager.setActiveDisplay(dockActivityTracker.getActiveDisplayId() ?? getPrimaryDisplayId())
    overlayDockManager.syncFullscreenSuppression()
    overlayDockManager.syncMaximizedSuppression()
    void hostCtx?.get('widgetWindows')?.reconcileDisplays()
    dockActivityTracker.reconcileDisplays()
    return
  }
  hostCtx?.get('edgeDock')?.reconcile()
  parkedWindowManager.repositionAll()
  dockActivityTracker.reconcileDisplays()
  topbarFullscreenController.syncPoll()
  topbarFullscreenController.sync()
  externalEdgeDrawerController.syncPoll()
  externalEdgeDrawerController.sync()
  if (!panicActive && !isSmokeTest && taskbarMode === 'immersive' && shellTaskbarTakeoverApplied) {
    osb?.rehideTaskbarsIfImmersive()
  }
  if (!panicActive) {
    hostCtx?.get('wm')?.relayout(reason)
  }
}

function scheduleDisplayReconcile(reason: string, delayMs = 150): void {
  if (sessionLockedOrSuspended) {
    pendingDisplayReconcileReason = reason
    return
  }
  if (displayReconcileTimer) clearTimeout(displayReconcileTimer)
  displayReconcileTimer = setTimeout(() => {
    displayReconcileTimer = null
    void reconcileDisplays(reason)
  }, delayMs)
}

function initializeDisplayShells(): void {
  const osb = hostCtx?.get('osBridge')
  const displays = syncDisplayRegistry(osb)
  for (const display of displays) {
    if (!isDisplayManaged(display, monitorsConfig)) continue
    if (!shellBundles.has(display.id)) {
      createShellForDisplay(display)
    }
  }
  const primary = displayRegistry.getPrimary()
  if (primary && shellBundles.has(primary.id)) {
    ensureOverlayWindow(primary.id)
  }
  if (!smartOverlayModeActive) {
    hostCtx?.get('edgeDock')?.reconcile()
  }
  if (!isSmokeTest && !isLivenessTest) {
    dockActivityTracker.start()
  }
}

function getHostSystemLocale(): string {
  try {
    const preferred = app.getPreferredSystemLanguages?.()
    if (Array.isArray(preferred) && preferred[0]?.trim()) return preferred[0].trim()
  } catch {
    // ignore
  }
  try {
    const loc = app.getLocale?.()
    if (typeof loc === 'string' && loc.trim()) return loc.trim()
  } catch {
    // ignore
  }
  return detectRuntimeSystemLocale()
}

function getEffectiveLocale(): SupportedLocale {
  return resolveEffectiveLocale(currentAppearance.locale, getHostSystemLocale())
}

function getHostTranslator(): Translator {
  return createTranslator(getEffectiveLocale())
}

function syncLocalizedWindowTitles(): void {
  const tr = getHostTranslator()
  tray?.setToolTip(tr.t('tray.tooltip'))
  if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) {
    agentSettingsWindow.setTitle(tr.t('window.agentSettings'))
  }
  if (explorerWindow && !explorerWindow.isDestroyed()) {
    explorerWindow.setTitle(tr.t('window.fileExplorer'))
  }
  if (recoveryWindow && !recoveryWindow.isDestroyed()) {
    recoveryWindow.setTitle(tr.t('window.recovery'))
  }
}

function buildAppearanceState(): AppearanceState {
  const systemDark = Boolean(nativeTheme.shouldUseDarkColors)
  const effectiveTheme: 'light' | 'dark' =
    currentAppearance.themeMode === 'system'
      ? systemDark
        ? 'dark'
        : 'light'
      : currentAppearance.themeMode
  const systemLocale = getHostSystemLocale()
  const effectiveLocale = resolveEffectiveLocale(currentAppearance.locale, systemLocale)
  return {
    ...currentAppearance,
    systemDark,
    effectiveTheme,
    systemLocale,
    effectiveLocale,
  }
}

async function applyAppearanceTheme(
  nextAppearance: AppearanceConfig,
  opts?: { persistScene?: boolean; broadcastTheme?: boolean }
): Promise<void> {
  const systemDark = Boolean(nativeTheme.shouldUseDarkColors)
  const targetPreset = resolveThemePresetForMode(
    nextAppearance.themeMode,
    systemDark,
    currentTheme.presetId
  )
  const presetChanged = targetPreset !== currentTheme.presetId
  currentTheme = { ...THEME_PRESETS[targetPreset] }

  if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) {
    agentSettingsWindow.setBackgroundColor(themeWindowBackgroundColor(currentTheme))
  }
  hostCtx?.get('widgetWindows')?.applyTheme()

  if (opts?.persistScene && presetChanged) {
    const cfg = hostCtx?.get('configPatch')
    if (cfg) {
      const scene = await cfg.loadScene().catch(() => null)
      if (scene) {
        await cfg.saveScene({ ...scene, theme: currentTheme }).catch(() => undefined)
      }
    }
  }

  if (opts?.broadcastTheme) {
    hostCtx?.emit('theme:changed', currentTheme)
    hostCtx?.get('sandboxHost')?.broadcastThemeToTier2(currentTheme)
    hostCtx?.get('gateway')?.broadcast('theme:changed', currentTheme)
  }
}

function getOwnTrayIconDataUrl(): string | undefined {
  if (cachedOwnTrayIconDataUrl !== undefined) return cachedOwnTrayIconDataUrl
  try {
    if (fs.existsSync(trayIconPath)) {
      const buf = fs.readFileSync(trayIconPath)
      if (buf.length > 0) {
        cachedOwnTrayIconDataUrl = `data:image/png;base64,${buf.toString('base64')}`
        return cachedOwnTrayIconDataUrl
      }
    }
  } catch {
    // 忽略读取托盘图标失败
  }
  return undefined
}

function ensureTrayPopupWindow(): BrowserWindow | null {
  if (isSmokeTest || isLivenessTest || panicActive) return null
  if (trayPopupWindow && !trayPopupWindow.isDestroyed()) return trayPopupWindow
  const win = new BrowserWindow({
    width: 560,
    height: 54,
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
    title: 'superagent TrayPopup',
    webPreferences: {
      preload: shellPreloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  win.setMenu(null)
  win.setMenuBarVisibility(false)
  win.setAlwaysOnTop(true, 'pop-up-menu')
  attachExternalLinkHandlers(win)
  win.on('blur', () => {
    if (trayPopupOpen && Date.now() - trayPopupOpenedAt > 150) {
      closeTrayPopup()
    }
  })
  win.webContents.on('before-input-event', (_event, input) => {
    if (
      input.type === 'keyDown' &&
      input.key === 'Escape' &&
      !input.control &&
      !input.alt &&
      !input.meta
    ) {
      closeTrayPopup()
    }
  })
  win.webContents.on('did-finish-load', () => {
    if (trayPopupWindow === win && !win.isDestroyed()) {
      sendToWindow(win, 'tray-popup:state', {
        open: trayPopupOpen,
        items: trayPopupLastItems,
      })
    }
  })
  win.on('closed', () => {
    if (trayPopupWindow === win) {
      trayPopupWindow = null
      trayPopupOpen = false
      overlayDockManager.syncTransientPause()
    }
  })
  trayPopupWindow = win
  loadWindowUrl(win, 'tray-popup')
  return win
}

function closeTrayPopup(): void {
  if (!trayPopupOpen && (!trayPopupWindow || trayPopupWindow.isDestroyed() || !trayPopupWindow.isVisible())) {
    return
  }
  trayPopupOpen = false
  trayPopupHiddenAt = Date.now()
  overlayDockManager.syncTransientPause()
  const win = trayPopupWindow
  if (win && !win.isDestroyed()) {
    if (win.isFocused()) win.blur()
    win.hide()
    sendToWindow(win, 'tray-popup:state', {
      open: false,
      items: trayPopupLastItems,
    })
  }
}

function destroyTrayPopupWindow(): void {
  trayPopupOpen = false
  overlayDockManager.syncTransientPause()
  const win = trayPopupWindow
  trayPopupWindow = null
  if (win && !win.isDestroyed()) {
    win.destroy()
  }
}

async function toggleTrayPopup(opts?: {
  anchor?: 'dock' | 'corner'
  openOnly?: boolean
}): Promise<{ ok: boolean; open: boolean }> {
  if (panicActive || isSmokeTest || isLivenessTest) {
    return { ok: false, open: false }
  }
  if (trayPopupOpen) {
    if (opts?.openOnly) {
      return { ok: true, open: true }
    }
    closeTrayPopup()
    return { ok: true, open: false }
  }
  if (!opts?.openOnly && Date.now() - trayPopupHiddenAt < 280) {
    return { ok: true, open: false }
  }

  const osb = hostCtx?.get('osBridge')
  let items = trayPopupLastItems
  if (osb) {
    const res = await osb.listSystemTrayItems({
      ownTrayIconDataUrl: getOwnTrayIconDataUrl(),
    })
    if (res.ok) {
      items = res.items
      trayPopupLastItems = items
    }
  }
  if (panicActive) return { ok: false, open: false }

  const win = ensureTrayPopupWindow()
  if (!win || win.isDestroyed()) return { ok: false, open: false }

  const pt = screen.getCursorScreenPoint()
  const targetDisplay = screen.getDisplayNearestPoint(pt) ?? screen.getPrimaryDisplay()
  const b = targetDisplay.bounds
  const wa = targetDisplay.workArea
  const { w, h } = computeTrayPopupDimensions(items, b.width)
  let x = b.x + b.width - w - 6
  let y = b.y + b.height - h - 6
  if ((opts?.anchor ?? 'dock') === 'dock') {
    x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, Math.round(pt.x - w / 2)))
    y = Math.max(
      wa.y + 8,
      Math.min(b.y + b.height - h - 8, Math.min(b.y + b.height - h - 68, Math.round(pt.y - h - 14)))
    )
  }

  win.setBounds({ x, y, width: w, height: h })
  win.setAlwaysOnTop(true, 'pop-up-menu')
  trayPopupOpen = true
  trayPopupOpenedAt = Date.now()
  overlayDockManager.syncTransientPause()
  sendToWindow(win, 'tray-popup:state', { open: true, items })
  win.show()
  win.focus()
  if (!win.webContents.isDestroyed()) {
    win.webContents.focus()
  }
  const phys = osb?.getPhysicalWindowRect(win)
  if (phys) osb?.reportTrayItemRects([], phys)
  return { ok: true, open: true }
}

function destroyAgentSettingsWindow(): void {
  const win = agentSettingsWindow
  agentSettingsWindow = null
  pendingAgentSettingsTab = null
  if (win && !win.isDestroyed()) {
    win.destroy()
  }
}

/** 记忆上次关闭时设置窗口的位置 / 尺寸（仅本次运行内有效）。 */
let lastAgentSettingsBounds: { x: number; y: number; width: number; height: number } | null = null

const AGENT_SETTINGS_MIN_WIDTH = 680
const AGENT_SETTINGS_MIN_HEIGHT = 480

/** 记忆的位置必须满足最小尺寸，且仍有足够面积落在某个显示器工作区内（显示器可能已拔掉）。 */
function isAgentSettingsBoundsUsable(b: {
  x: number
  y: number
  width: number
  height: number
}): boolean {
  if (b.width < AGENT_SETTINGS_MIN_WIDTH || b.height < AGENT_SETTINGS_MIN_HEIGHT) return false
  try {
    const wa = screen.getDisplayMatching(b).workArea
    const overlapW = Math.min(b.x + b.width, wa.x + wa.width) - Math.max(b.x, wa.x)
    const overlapH = Math.min(b.y + b.height, wa.y + wa.height) - Math.max(b.y, wa.y)
    return overlapW >= 240 && overlapH >= 160
  } catch {
    return false
  }
}

function openAgentSettingsWindow(opts?: { tab?: AgentSettingsTab }): void {
  if (panicActive || isSmokeTest || isLivenessTest) return
  overlayFocusController.clearReturnTarget()
  if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) {
    if (agentSettingsWindow.isMinimized()) agentSettingsWindow.restore()
    hostCtx?.get('osBridge')?.raiseWindowNonTopmost(agentSettingsWindow)
    agentSettingsWindow.show()
    agentSettingsWindow.focus()
    if (!agentSettingsWindow.webContents.isDestroyed()) {
      agentSettingsWindow.webContents.focus()
    }
    if (opts?.tab) {
      sendToWindow(agentSettingsWindow, 'agent-settings:select-tab', { tab: opts.tab })
    }
    return
  }

  const targetId = resolveActiveOverlayDisplayId()
  const wa = getWorkAreaDip(targetId)
  const defaultWidth = Math.min(980, Math.max(740, wa.w - 80))
  const defaultHeight = Math.min(720, Math.max(540, wa.h - 80))
  const remembered = lastAgentSettingsBounds
  const bounds =
    remembered && isAgentSettingsBoundsUsable(remembered)
      ? remembered
      : {
          x: Math.round(wa.x + (wa.w - defaultWidth) / 2),
          y: Math.round(wa.y + (wa.h - defaultHeight) / 2),
          width: defaultWidth,
          height: defaultHeight,
        }

  pendingAgentSettingsTab = opts?.tab ?? null
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    minWidth: AGENT_SETTINGS_MIN_WIDTH,
    minHeight: AGENT_SETTINGS_MIN_HEIGHT,
    frame: false,
    transparent: false,
    resizable: true,
    movable: true,
    minimizable: true,
    maximizable: true,
    skipTaskbar: false,
    alwaysOnTop: false,
    show: false,
    title: getHostTranslator().t('window.agentSettings'),
    icon: appIconPath,
    backgroundColor: themeWindowBackgroundColor(currentTheme),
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
  attachTextContextMenu(win)
  attachExternalLinkHandlers(win)
  agentSettingsWindow = win

  let shown = false
  const showOnce = () => {
    if (shown || win.isDestroyed() || agentSettingsWindow !== win || panicActive) return
    shown = true
    win.show()
    win.focus()
    if (!win.webContents.isDestroyed()) win.webContents.focus()
  }
  const fallbackTimer = setTimeout(showOnce, 450)
  win.once('ready-to-show', () => {
    clearTimeout(fallbackTimer)
    showOnce()
  })
  win.webContents.on('did-finish-load', () => {
    if (pendingAgentSettingsTab && agentSettingsWindow === win && !win.isDestroyed()) {
      const tab = pendingAgentSettingsTab
      pendingAgentSettingsTab = null
      sendToWindow(win, 'agent-settings:select-tab', { tab })
    }
  })
  win.on('close', () => {
    if (win.isDestroyed()) return
    try {
      // 最大化时 getNormalBounds 返回还原后的尺寸，避免下次直接以最大化尺寸打开
      lastAgentSettingsBounds = win.getNormalBounds()
    } catch {
      // 忽略销毁过程中的竞态
    }
  })
  win.on('closed', () => {
    clearTimeout(fallbackTimer)
    if (agentSettingsWindow === win) {
      agentSettingsWindow = null
      pendingAgentSettingsTab = null
    }
  })

  loadWindowUrl(win, 'agent-settings', opts?.tab ? { tab: opts.tab } : undefined)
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
    title: getHostTranslator().t('window.recovery'),
    icon: appIconPath,
    backgroundColor: themeWindowBackgroundColor(currentTheme),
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
  const timeoutMs = reason === 'initial boot' ? 12000 : 3000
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
 * 直接在 bootstrap 中（Cordis 插件树之外）注册的硬件级紧急逃生舱。
 * 按下 Ctrl+Alt+Shift+Esc 会立即冻结沙箱、解除桌面钩子并恢复原生桌面。
 */
function activatePanicHatch(): void {
  panicActive = true
  console.warn('[bootstrap] PANIC HATCH activated (Ctrl+Alt+Shift+Esc)')
  try {
    overlayFocusController.clearReturnTarget()
    chatToggleController.clearReturnTarget()
    activeOverlayView = null
    activeOverlayDisplayId = null
    activeOverlayContext = null
    clearWindowGuardTimers()
    for (const bundle of shellBundles.values()) {
      bundle.currentSnapActive = false
      bundle.currentFocusBorderActive = false
      bundle.passiveOverlayVisible = false
      bundle.overlayInteractive = false
      bundle.topbarSuppressedByFullscreen = false
    }
    hostCtx?.get('wm')?.suspend()
    hostCtx?.get('switcher')?.cancel()
    hostCtx?.get('osBridge')?.setOverlayClickCatcher(null)
    void hostCtx?.get('osBridge')?.sendPanicRestore()
    void hostCtx?.get('remoteBridge')?.emergencyStop()
    void hostCtx?.get('agentRouter')?.emergencyStop()
    void hostCtx?.get('agent')?.emergencyStopAndCleanup()
    hostCtx?.get('voice')?.forceCancelAll()
    voiceEscapeShortcutRegistered = false
    const osb = hostCtx?.get('osBridge')
    osb?.unregisterAllTopAppBars()
    osb?.restoreTaskbarOnExit()
    shellTaskbarTakeoverApplied = false
    osb?.stopAltTabHook()
    hostCtx?.get('sandboxHost')?.terminateAllTier2()
    hostCtx?.get('edgeDock')?.suspendForPanic()
    smartOverlayCoordinator.handlePanicSuspend()
    dockActivityTracker.setSuspended(true)
    parkedWindowManager.suspendForPanic()
    destroyExplorerWindowNow()
    destroyAgentSettingsWindow()
    destroyTrayPopupWindow()
    for (const bundle of shellBundles.values()) {
      if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
        bundle.desktopNoActivate = false
        osb?.setWindowNoActivate(bundle.desktopWindow, false)
        osb?.detachFromDesktop(bundle.desktopWindow)
        bundle.desktopWindow.hide()
      }
      if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed()) {
        bundle.topbarWindow.hide()
      }
      if (bundle.overlayWindow && !bundle.overlayWindow.isDestroyed()) {
        clearBundleOverlayHideTimer(bundle)
        bundle.overlayWindow.setIgnoreMouseEvents(true, { forward: true })
        bundle.overlayWindow.hide()
      }
      destroyAgentHomeWindow(bundle)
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

function performFullShutdownCleanup(opts?: { skipNativeTaskbarRestore?: boolean }): void {
  if (shutdownCleaned) return
  shutdownCleaned = true
  try {
    globalShortcut.unregisterAll()
    if (watchdogTimer) {
      clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
    clearWindowGuardTimers()
    for (const bundle of shellBundles.values()) {
      bundle.currentSnapActive = false
      bundle.currentFocusBorderActive = false
      bundle.passiveOverlayVisible = false
      bundle.overlayInteractive = false
      bundle.topbarSuppressedByFullscreen = false
    }
    hostCtx?.get('wm')?.dispose()
    hostCtx?.get('switcher')?.cancel()
    void hostCtx?.get('remoteBridge')?.emergencyStop()
    void hostCtx?.get('agentRouter')?.emergencyStop()
    void hostCtx?.get('agent')?.emergencyStopAndCleanup()
    hostCtx?.get('voice')?.forceCancelAll()
    voiceEscapeShortcutRegistered = false
    const osb = hostCtx?.get('osBridge')
    if (!opts?.skipNativeTaskbarRestore) {
      osb?.unregisterAllTopAppBars()
    }
    destroyExplorerWindowNow()
    destroyAgentSettingsWindow()
    destroyTrayPopupWindow()
    for (const bundle of shellBundles.values()) {
      if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
        osb?.detachFromDesktop(bundle.desktopWindow)
      }
      destroyAgentHomeWindow(bundle)
    }
    if (!opts?.skipNativeTaskbarRestore) {
      osb?.restoreTaskbarOnExit()
      hostCtx?.get('osBridge')?.stopAltTabHook()
    }
    hostCtx?.get('notifications')?.dispose()
    hostCtx?.get('widgetWindows')?.deactivate()
    hostCtx?.get('edgeDock')?.dispose()
    overlayDockManager.dispose()
    overlayDrawerController.dispose()
    externalEdgeDrawerController.stop()
    dockActivityTracker.dispose()
    parkedWindowManager.dispose()
    hostCtx?.get('sandboxHost')?.terminateAllTier2()
  } catch (err) {
    console.error('[bootstrap] Shutdown cleanup error:', err)
  }
}

async function performFullShutdownCleanupAsync(): Promise<void> {
  const rustConnected = Boolean(sharedNativeTransport?.isConnected())
  performFullShutdownCleanup({ skipNativeTaskbarRestore: rustConnected })
  if (rustConnected && sharedNativeTransport) {
    await Promise.race([
      sharedNativeTransport.shutdown(NATIVE_SHUTDOWN_TIMEOUT_MS).catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, NATIVE_SHUTDOWN_TIMEOUT_MS)),
    ])
  }
}

function handleShowSuperagentDesktop(
  displayId?: string,
  options?: { source?: 'desktop-blank' }
) {
  if (panicActive) {
    return { active: false, minimizedCount: 0 }
  }
  if (
    options?.source === 'desktop-blank' &&
    (activeOverlayView !== null || isExplorerDeckOpen() || Date.now() - lastOutsideDismissAt < 350)
  ) {
    return { active: false, minimizedCount: 0 }
  }
  const wm = hostCtx?.get('wm')
  const osb = hostCtx?.get('osBridge')
  overlayFocusController.clearReturnTarget()
  chatToggleController.clearReturnTarget()
  wm?.deckBlurParkedFocus(false)
  hostCtx?.get('switcher')?.cancel({ restoreFocus: false })
  closeTrayPopup()
  toggleOverlayView(null, undefined, { restoreFocus: false })
  hostCtx?.get('edgeDock')?.collapseAllUnpinned({ immediate: false })
  if (explorerWindow && !explorerWindow.isDestroyed()) {
    closeExplorerDeck({ immediate: true, restoreFocus: false })
  }
  const targetDisplayId =
    displayId && shellBundles.has(displayId) ? displayId : resolveActiveOverlayDisplayId()
  dockActivityTracker.notifyDisplayActivity(targetDisplayId, 'deck-operation')
  const scope = monitorsConfig.showDesktopScope
  const managedDisplays = displayRegistry.list().filter((d) => isDisplayManaged(d, monitorsConfig))
  const allDeckStates = wm?.getAllDeckStates() ?? []
  const deckDisplayIds = allDeckStates.filter((ds) => ds.active).map((ds) => ds.displayId)
  const targetDeckActive = Boolean(wm?.getDeckState(targetDisplayId)?.active)
  const parkedHwnds = wm?.getAllParkedHwnds() ?? []
  const shouldUseDeckPart =
    scope === 'active-monitor' ? targetDeckActive : deckDisplayIds.length > 0

  if (shouldUseDeckPart && wm) {
    const deckRes = wm.deckToggleDesktop(targetDisplayId, { scope })
    if (scope === 'all') {
      const hasNonDeckDisplays = managedDisplays.some((d) => !deckDisplayIds.includes(d.id))
      if (hasNonDeckDisplays) {
        osb?.toggleShowSuperagentDesktop({
          scope,
          excludeDisplayIds: deckDisplayIds,
          excludeHwnds: parkedHwnds,
        })
      }
    }
    if (deckRes.active) {
      wm.clearFocusBorderOverlay()
      const primaryBundle = getPrimaryBundle()
      const focusBundle = shellBundles.get(targetDisplayId) ?? primaryBundle
      for (const bundle of shellBundles.values()) {
        if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
          if (bundle === focusBundle) {
            bundle.desktopWindow.show()
            bundle.desktopWindow.focus()
          } else {
            bundle.desktopWindow.showInactive()
          }
          schedulePinDesktopBottom(bundle, 30)
        }
        if (
          bundle.topbarWindow &&
          !bundle.topbarWindow.isDestroyed() &&
          !isSmokeTest &&
          !bundle.topbarSuppressedByFullscreen
        ) {
          bundle.topbarWindow.showInactive()
          scheduleEnforceTopbar(bundle, 50)
        }
      }
    }
    topbarFullscreenController.sync()
    return { active: deckRes.active, minimizedCount: 0 }
  }
  wm?.suppressEventsFor(600)
  const activeDisplayId = scope === 'active-monitor' ? targetDisplayId : undefined
  const toggleOptions =
    scope === 'active-monitor' && activeDisplayId
      ? { scope, activeDisplayId, excludeHwnds: parkedHwnds }
      : { scope, excludeHwnds: parkedHwnds }
  const state = osb?.toggleShowSuperagentDesktop(toggleOptions) ?? { active: true, minimizedCount: 0 }
  const transition = osb?.getShowDesktopTransition()
  if (state.active) {
    if (transition && transition.minimizedHwnds.length > 0) {
      wm?.beginShowDesktop(transition.minimizedHwnds, {
        scope,
        ...(scope === 'active-monitor' && activeDisplayId ? { displayId: activeDisplayId } : {}),
      })
    }
    wm?.clearFocusBorderOverlay()
    const primaryBundle = getPrimaryBundle()
    const focusBundle =
      scope === 'active-monitor' && activeDisplayId
        ? shellBundles.get(activeDisplayId) ?? primaryBundle
        : primaryBundle
    for (const bundle of shellBundles.values()) {
      if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
        if (bundle === focusBundle) {
          bundle.desktopWindow.show()
          bundle.desktopWindow.focus()
        } else {
          bundle.desktopWindow.showInactive()
        }
        schedulePinDesktopBottom(bundle, 30)
      }
      if (
        bundle.topbarWindow &&
        !bundle.topbarWindow.isDestroyed() &&
        !isSmokeTest &&
        !bundle.topbarSuppressedByFullscreen
      ) {
        bundle.topbarWindow.showInactive()
        scheduleEnforceTopbar(bundle, 50)
      }
    }
  } else {
    wm?.endShowDesktop(transition?.restoredHwnds ?? [])
    wm?.scheduleFocusBorderSettle(120)
  }
  topbarFullscreenController.sync()
  return state
}

function exitPanicMode(): void {
  panicActive = false
  if (smartOverlayModeActive) {
    hostCtx?.get('edgeDock')?.resumeFromPanic()
    dockActivityTracker.setSuspended(false)
    if (!isSmokeTest) {
      smartOverlayCoordinator.handlePanicExit()
    }
    return
  }
  const primaryBundle = getPrimaryBundle()
  for (const bundle of shellBundles.values()) {
    if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
      bundle.desktopWindow.showInactive()
      if (desktopLayerMode === 'bottom-lock') {
        pinDesktopBottom(bundle)
      }
      syncDesktopActivationPolicy(bundle)
    }
  }
  hostCtx?.get('edgeDock')?.resumeFromPanic()
  dockActivityTracker.setSuspended(false)
  const hasTopbar = Boolean(
    primaryBundle?.topbarWindow && !primaryBundle.topbarWindow.isDestroyed()
  )
  if (hasTopbar && !isSmokeTest) {
    if (isShellPluginEnabled('plugin-statusbar')) {
      for (const bundle of shellBundles.values()) {
        if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed()) {
          bundle.topbarWindow.showInactive()
        }
      }
      if (topbarSyncTimer) clearTimeout(topbarSyncTimer)
      topbarSyncTimer = setTimeout(() => {
        topbarSyncTimer = null
        if (panicActive) return
        for (const bundle of shellBundles.values()) {
          if (bundle.topbarWindow && !bundle.topbarWindow.isDestroyed()) {
            syncTopbarAppBar(bundle, true)
          }
        }
        topbarFullscreenController.sync()
        topbarFullscreenController.syncPoll()
        externalEdgeDrawerController.sync()
        externalEdgeDrawerController.syncPoll()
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
  } else if (!isSmokeTest) {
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
  const display = displayRegistry.getPrimary() ?? synthesizePrimaryDisplay()
  const rect = cloneRect(display.boundsDip)
  const status = osb
    ? osb.applyTaskbarMode(mode, rect, display.scaleFactor || 1, TOPBAR_HEIGHT)
    : {
        supported: false,
        mode,
        taskbarHidden: false,
        autoHideActive: false,
        message: 'OSBridge 未就绪',
      }
  if (osb) shellTaskbarTakeoverApplied = true
  refreshTrayMenu()
  if (smartOverlayModeActive && !isSmokeTest && !panicActive) {
    syncSmartOverlayBottomAppBars()
    overlayDockManager.setConfig(smartOverlayConfig)
    overlayDrawerController.reconcileDisplay()
    void hostCtx?.get('widgetWindows')?.reconcileDisplays()
  }
  if (opts.resyncTopbar && !isSmokeTest && !panicActive) {
    if (taskbarResyncTimer) clearTimeout(taskbarResyncTimer)
    taskbarResyncTimer = setTimeout(() => {
      taskbarResyncTimer = null
      if (panicActive || !hostCtx) return
      if (smartOverlayModeActive) {
        syncSmartOverlayBottomAppBars()
        overlayDockManager.setConfig(smartOverlayConfig)
        overlayDrawerController.reconcileDisplay()
        void hostCtx.get('widgetWindows')?.reconcileDisplays()
        return
      }
      const curOsb = hostCtx.get('osBridge')
      for (const bundle of shellBundles.values()) {
        const win = bundle.topbarWindow
        if (win && !win.isDestroyed()) {
          if (taskbarMode === 'native') {
            syncTopbarAppBar(bundle, false)
          } else if (!bundle.topbarSuppressedByFullscreen) {
            curOsb?.enforceTopAppBarBounds(win, bundle.displayId)
            hostCtx.get('edgeDock')?.raiseAboveTopbar(bundle.displayId)
          }
        }
      }
      topbarFullscreenController.sync()
      if (desktopLayerMode === 'bottom-lock') {
        pinAllDesktopsBottom()
      }
      syncExplorerWindowBounds()
      hostCtx.get('wm')?.relayout('taskbar-mode')
    }, 180)
  }
  return status
}

function broadcastToggleEditMode(displayId?: string): void {
  const targetId =
    displayId && shellBundles.has(displayId)
      ? displayId
      : resolveActiveOverlayDisplayId()
  hostCtx?.get('gateway')?.broadcast('shell:toggle-edit', { displayId: targetId })
}

function createHostDeps(): HostRuntimeDeps {
  return {
    userdataDir: resolveUserdataDir(),
    repoRoot,
    sharedRuntimeDir,
    tier2WorkerPath,
    sandboxPreloadPath,
    nativeHookPath,
    nativeCorePath,
    nativeBackendMode: sharedNativeTransport?.isConnected() ? 'rust' : 'legacy',
    ...(sharedNativeTransport ? { nativeTransport: sharedNativeTransport } : {}),
    isSmokeTest,
    isLivenessTest,
    isPanicActive: () => panicActive,
    getEffectiveLocale: () => getEffectiveLocale(),
    topbarHeight: TOPBAR_HEIGHT,
    hostVersion: DEFAULT_HOST_VERSION,
    sdkProtocolVersion: HOST_SDK_PROTOCOL_VERSION,
    getDesktopWindow: (displayId?: string) => {
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      return bundle?.desktopWindow ?? null
    },
    getTopbarWindow: (displayId?: string) => {
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      return bundle?.topbarWindow ?? null
    },
    getOverlayWindow: (displayId?: string) => {
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      return bundle?.overlayWindow ?? null
    },
    getAgentHomeWindow: (displayId?: string) => {
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      return bundle?.agentHomeWindow ?? null
    },
    getAgentHomeHwnd: (displayId?: string) => {
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      const win = bundle?.agentHomeWindow
      if (!win || win.isDestroyed()) return null
      return hostCtx?.get('osBridge')?.getWindowHandleString(win) ?? null
    },
    getWidgetWindowForPlugin: (pluginId: string, displayId?: string) =>
      hostCtx?.get('widgetWindows')?.getWindowForPlugin(pluginId, displayId) ?? null,
    getEdgeDockWindow: (pluginId: string) => hostCtx?.get('edgeDock')?.getWindow(pluginId) ?? null,
    isDisplayShellReady: () => shellBundles.size > 0,
    isTopbarVisibleOnDisplay: (displayId?: string) => {
      if (smartOverlayModeActive) return false
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      return Boolean(
        bundle && bundle.topbarMode !== 'none' && isShellPluginEnabled('plugin-statusbar')
      )
    },
    raiseOverlayAboveEdgeDock: (displayId?: string) => {
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      if (
        bundle?.overlayWindow &&
        !bundle.overlayWindow.isDestroyed() &&
        (bundle.overlayInteractive || bundle.passiveOverlayVisible)
      ) {
        hostCtx?.get('osBridge')?.raiseWindowTopmost(bundle.overlayWindow)
      }
    },
    syncAgentHomeForDeckState,
    enrichDeckState: enrichDeckStateWithGeometry,
    focusAgentHome,
    syncParkedWindowsForDisplay: (displayId, parked, focusedHwnd) => {
      parkedWindowManager.syncDisplay(displayId, parked, focusedHwnd)
    },
    focusParkedWindow: (displayId, hwnd) => {
      parkedWindowManager.focusWindow(displayId, hwnd)
    },
    getParkedPreviousFocus,
    restoreParkedPreviousFocus,
    openExplorerDeck,
    closeExplorerDeck,
    toggleExplorerDeck,
    notifyExplorerReady,
    isExplorerDeckOpen,
    isExplorerPluginEnabled: () => isShellPluginEnabled('plugin-file-explorer'),
    consumeExplorerPendingPath,
    pickDirectory: async () => {
      const drawerBundle = smartOverlayModeActive
        ? shellBundles.get(overlayDrawerController.getState().displayId)
        : undefined
      const overlayBundle =
        (activeOverlayDisplayId ? shellBundles.get(activeOverlayDisplayId) : undefined) ??
        drawerBundle ??
        getPrimaryBundle()
      const parent =
        BrowserWindow.getFocusedWindow() ??
        (activeOverlayView === 'agent' ? overlayBundle?.overlayWindow : undefined) ??
        drawerBundle?.agentHomeWindow ??
        overlayBundle?.agentHomeWindow ??
        getPrimaryBundle()?.agentHomeWindow ??
        null
      nativeDialogOpenCount += 1
      try {
        return (await hostCtx?.get('osBridge')?.pickDirectory(parent)) ?? null
      } finally {
        nativeDialogOpenCount = Math.max(0, nativeDialogOpenCount - 1)
      }
    },
    pickFiles: async (
      defaultPath?: string,
      opts?: { title?: string; filters?: Array<{ name: string; extensions: string[] }> }
    ) => {
      const drawerBundle = smartOverlayModeActive
        ? shellBundles.get(overlayDrawerController.getState().displayId)
        : undefined
      const overlayBundle =
        (activeOverlayDisplayId ? shellBundles.get(activeOverlayDisplayId) : undefined) ??
        drawerBundle ??
        getPrimaryBundle()
      const parent =
        BrowserWindow.getFocusedWindow() ??
        (activeOverlayView === 'agent' ? overlayBundle?.overlayWindow : undefined) ??
        drawerBundle?.agentHomeWindow ??
        overlayBundle?.agentHomeWindow ??
        getPrimaryBundle()?.agentHomeWindow ??
        null
      nativeDialogOpenCount += 1
      try {
        return (await hostCtx?.get('osBridge')?.pickFiles(parent, defaultPath, opts)) ?? []
      } finally {
        nativeDialogOpenCount = Math.max(0, nativeDialogOpenCount - 1)
      }
    },
    getAllWindows,
    secretCipher: {
      isAvailable: () => {
        try {
          return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
        } catch {
          return false
        }
      },
      encrypt: (plaintext: string) => safeStorage.encryptString(plaintext),
      decrypt: (ciphertext: Buffer) => safeStorage.decryptString(ciphertext),
    },
    openExternal: async (url: string) => {
      if (!/^https?:\/\//i.test(url)) return false
      await shell.openExternal(url)
      return true
    },
    registerVoiceEscapeShortcut: (onEscape: () => void) => {
      try {
        if (voiceEscapeShortcutRegistered) {
          globalShortcut.unregister('Escape')
          voiceEscapeShortcutRegistered = false
        }
        const ok = globalShortcut.register('Escape', () => {
          onEscape()
        })
        voiceEscapeShortcutRegistered = Boolean(ok)
        return Boolean(ok)
      } catch {
        voiceEscapeShortcutRegistered = false
        return false
      }
    },
    unregisterVoiceEscapeShortcut: () => {
      try {
        if (voiceEscapeShortcutRegistered) {
          globalShortcut.unregister('Escape')
        }
      } catch {
        // 忽略注销异常
      } finally {
        voiceEscapeShortcutRegistered = false
      }
    },
    canDeliverToActiveAgentComposer: () => {
      const drawerState = overlayDrawerController.getState()
      const drawerBundle = shellBundles.get(drawerState.displayId) ?? getPrimaryBundle()
      return evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView,
        smartOverlayDrawer: drawerState.active
          ? {
              active: true,
              phase: drawerState.phase,
              window: drawerBundle?.agentHomeWindow ?? null,
              boundsMode: overlayDrawerController.getBoundsMode(),
              hasPendingSlideOut: overlayDrawerController.hasPendingSlideOut(),
            }
          : null,
        bundles: Array.from(shellBundles.values(), (bundle) => ({
          agentHomeWindow: bundle.agentHomeWindow,
          overlayWindow: bundle.overlayWindow,
          agentHomeBoundsMode: bundle.agentHomeBoundsMode,
          deckPhase: hostCtx?.get('wm')?.getDeckState(bundle.displayId)?.phase ?? null,
          hasPendingSlideOut: Boolean(bundle.agentHomeSlideTimer),
        })),
      })
    },
    getOverlayDockWindow: () => (overlayDockManager.getWindow() as BrowserWindow | null),
    onBeforeLayoutModeChange: (prevMode, nextMode) =>
      smartOverlayCoordinator.onBeforeLayoutModeChange(prevMode, nextMode),
    onAfterLayoutModeChange: (prevMode, nextMode) =>
      smartOverlayCoordinator.onAfterLayoutModeChange(prevMode, nextMode),
    onModalPromptStateChanged: (active) => {
      if (!smartOverlayModeActive) {
        overlayPromptActive = false
        return
      }
      overlayPromptActive = active
      const primaryId = getPrimaryDisplayId()
      const bundle = shellBundles.get(primaryId)
      if (!bundle) return
      if (active) {
        overlayDockManager.setPluginsPopoverOpen(false)
        ensureOverlayWindow(primaryId)
        if (!activeOverlayView) {
          resetOverlayWindowBounds(primaryId)
          setOverlayInteractive(primaryId, true, true)
        }
      } else if (!activeOverlayView) {
        setOverlayInteractive(primaryId, false, true, { skipBlur: true })
        overlayDockManager.resyncClickCatcher()
        hostCtx?.get('edgeDock')?.resyncClickCatcher()
      }
    },
    toggleOverlayView,
    resizeImageForRemote: async ({ buffer, mimeType, maxEdgePx, maxBytes }) => {
      try {
        const img = nativeImage.createFromBuffer(buffer)
        if (img.isEmpty()) return null
        const size = img.getSize()
        const maxDim = Math.max(size.width, size.height)
        if (maxDim <= maxEdgePx && buffer.byteLength <= maxBytes) {
          return { buffer, mimeType, width: size.width, height: size.height }
        }
        const scale = maxDim > maxEdgePx ? maxEdgePx / maxDim : 1
        const targetW = Math.max(1, Math.round(size.width * scale))
        const targetH = Math.max(1, Math.round(size.height * scale))
        const resized = scale < 1 ? img.resize({ width: targetW, height: targetH, quality: 'good' }) : img
        const finalSize = resized.getSize()

        if (mimeType === 'image/png' || mimeType === 'image/webp') {
          const pngBuf = resized.toPNG()
          if (pngBuf.byteLength > 0 && pngBuf.byteLength <= maxBytes) {
            return {
              buffer: pngBuf,
              mimeType: 'image/png',
              width: finalSize.width,
              height: finalSize.height,
            }
          }
        }
        for (const quality of [85, 72, 58]) {
          const jpgBuf = resized.toJPEG(quality)
          if (jpgBuf.byteLength > 0 && jpgBuf.byteLength <= maxBytes) {
            return {
              buffer: jpgBuf,
              mimeType: 'image/jpeg',
              width: finalSize.width,
              height: finalSize.height,
            }
          }
        }
        return null
      } catch {
        return null
      }
    },
    clearOverlayReturnTarget: () => {
      overlayFocusController.clearReturnTarget()
    },
    openRouterViewer: (routerId?: string) => {
      if (panicActive) return false
      if (explorerWindow && !explorerWindow.isDestroyed()) {
        closeExplorerDeck({ immediate: true, restoreFocus: false })
      }
      if (activeOverlayView) toggleOverlayView(null, undefined, { restoreFocus: false })
      if (smartOverlayModeActive && !isSmokeTest) {
        overlayDrawerController.setPhase('router-viewer', {
          context: routerId ? { focusRouterId: routerId, nonce: Date.now() } : undefined,
        })
        return true
      }
      const primaryId = getPrimaryDisplayId()
      const wm = hostCtx?.get('wm')
      const primaryDeckActive = Boolean(wm?.getDeckState(primaryId)?.active)
      if (primaryDeckActive && !isSmokeTest) {
        const bundle = shellBundles.get(primaryId)
        if (bundle) {
          const win = ensureAgentHomeWindow(primaryId)
          wm?.deckReturnFromHome({
            displayId: primaryId,
            phase: 'router-viewer',
            focusActive: true,
          })
          if (routerId) {
            const ctxPayload: AgentOverlayContext = {
              focusRouterId: routerId,
              nonce: Date.now(),
            }
            if (win && !win.isDestroyed() && !win.webContents.isLoading()) {
              sendToWindow(win, 'agent-home:context', {
                displayId: primaryId,
                context: ctxPayload,
              })
            } else {
              bundle.pendingAgentHomeContext = ctxPayload
            }
          }
          return true
        }
      }
      toggleOverlayView('agent', { role: 'search', nonce: Date.now() }, { focus: true })
      return true
    },
    getActiveOverlayView: () => activeOverlayView,
    toggleEditMode: (displayId?: string) => {
      broadcastToggleEditMode(displayId)
    },
    openRecovery: (snap) => openRecoveryWindow(snap),
    getRecoverySnapshot: () => lastRecoverySnapshot,
    rebootHost,
    exitPanicMode,
    getCurrentTheme: () => currentTheme,
    getOccupiedRects: () => occupiedRects,
    getDesktopLayerMode: () => desktopLayerMode,
    getTaskbarMode: () => taskbarMode,
    getWorkAreaPx: (displayId?: string) => {
      const display = getDisplayOrFallback(displayId)
      if (smartOverlayModeActive) {
        return { ...display.workAreaPx }
      }
      const topbarMode = resolveDisplayTopbarMode(display, monitorsConfig)
      return computeDisplayWorkAreaPx(display, {
        taskbarMode,
        topbarMode,
        topbarHeightDip: TOPBAR_HEIGHT,
      })
    },
    getPrimaryDisplayMetrics: () => {
      const display = getDisplayOrFallback()
      return {
        bounds: cloneRect(display.boundsDip),
        scaleFactor: display.scaleFactor || 1,
      }
    },
    listDisplays: () => displayRegistry.list(),
    getDisplayById: (displayId: string) => displayRegistry.getById(displayId),
    getDisplayMetrics: (displayId?: string) => {
      if (displayId) {
        const display = displayRegistry.getById(displayId)
        if (!display) return null
        return { bounds: cloneRect(display.boundsDip), scaleFactor: display.scaleFactor || 1 }
      }
      const display = getDisplayOrFallback()
      return { bounds: cloneRect(display.boundsDip), scaleFactor: display.scaleFactor || 1 }
    },
    getManagedDisplays: () => displayRegistry.getManaged(monitorsConfig),
    getDesktopHwnds: () => {
      const osb = hostCtx?.get('osBridge')
      const out: string[] = []
      for (const bundle of shellBundles.values()) {
        const win = bundle.desktopWindow
        if (!win || win.isDestroyed()) continue
        const hwnd = osb?.getWindowHandleString(win)
        if (hwnd) out.push(hwnd)
      }
      return out
    },
    resolveDesktopDisplayId: (hwnd: string) => {
      if (!hwnd) return null
      const osb = hostCtx?.get('osBridge')
      if (!osb) return null
      for (const bundle of shellBundles.values()) {
        const win = bundle.desktopWindow
        if (!win || win.isDestroyed()) continue
        if (osb.getWindowHandleString(win) === hwnd) return bundle.displayId
      }
      return null
    },
    getFocusedShellDisplayId,
    getActiveDisplayId: (target?: ActiveOverlayTarget) => resolveActiveOverlayDisplayId(target),
    getMonitorsConfig: () => ({
      ...monitorsConfig,
      perMonitor: Object.fromEntries(
        Object.entries(monitorsConfig.perMonitor).map(([key, value]) => [key, { ...value }])
      ),
    }),
    getOverlayPhysicalBounds: (displayId?: string) => {
      const osb = hostCtx?.get('osBridge')
      if (!osb) {
        const display = getDisplayOrFallback(displayId)
        return { ...display.boundsPx }
      }
      return getOverlayPhysicalBounds(osb, displayId)
    },
    onSnapPreviewVisibility: (active, displayId?: string) => {
      const targetId = displayId ?? getPrimaryDisplayId()
      let bundle = shellBundles.get(targetId)
      if (!bundle && !displayId) bundle = getPrimaryBundle() ?? undefined
      if (!bundle) return
      bundle.currentSnapActive = active
      if (active) ensureOverlayWindow(bundle.displayId)
      syncPassiveOverlayVisibility(bundle)
    },
    onFocusBorderVisibility: (active, displayId?: string) => {
      const targetId = displayId ?? getPrimaryDisplayId()
      let bundle = shellBundles.get(targetId)
      if (!bundle && !displayId) bundle = getPrimaryBundle() ?? undefined
      if (!bundle) return
      bundle.currentFocusBorderActive = active
      if (active) ensureOverlayWindow(bundle.displayId)
      syncPassiveOverlayVisibility(bundle)
    },
    notifyDisplayActivity: (displayId: string, reason?: string) => {
      dockActivityTracker.notifyDisplayActivity(
        displayId,
        (reason as DockActivityReason) || 'wm-operation'
      )
    },
    pinDesktopToBottom: (displayId?: string) => {
      if (desktopLayerMode !== 'bottom-lock' || isSmokeTest) return
      const bundle = displayId ? shellBundles.get(displayId) : getPrimaryBundle()
      if (bundle) pinDesktopBottom(bundle)
    },
    refreshTrayMenu,
    toggleTrayPopup,
    closeTrayPopup,
    getOwnTrayIconDataUrl,
    popUpOwnTrayMenu: () => {
      if (!tray) return false
      tray.popUpContextMenu()
      return true
    },
    registerExplorerPreviewFile,
  }
}

async function bootHostKernel(): Promise<Context> {
  const ctx = new Context()
  const deps = createHostDeps()
  ctx.provide('hostDeps', deps)

  // 核心宿主 Cordis 服务（按依赖顺序初始化）
  const gateway = new IpcGatewayService(ctx, ipcMain)
  void gateway
  const configPatch = new ConfigPatchService(ctx)
  void configPatch
  const secretStore = new SecretStoreService(ctx)
  void secretStore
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
    dialog,
    screen,
  })
  osBridge.setAppBarNotifyHandler((code) => {
    topbarFullscreenController.handleAppBarMessage(code)
  })
  osBridge.setWin32MonitorsChangedHandler(() => {
    if (panicActive || isSmokeTest) return
    if (sessionLockedOrSuspended) {
      pendingDisplayReconcileReason = 'win32-monitors-changed'
      return
    }
    if (doesWin32MonitorsDifferFromRegistry(osBridge)) {
      scheduleDisplayReconcile('win32-monitors-changed', 200)
    }
  })
  osBridge.setReconnectedHandler(() => {
    if (panicActive || isSmokeTest || !smartOverlayModeActive) return
    void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
      syncSmartOverlayBottomAppBars()
      overlayDockManager.setConfig(smartOverlayConfig)
    })
  })
  if (sharedNativeTransport?.isConnected()) {
    await osBridge.syncNativeMirror()
  }
  void osBridge
  const inspectHost = new InspectHostService(ctx)
  void inspectHost
  const edgeDock = new EdgeDockManagerService(ctx, {
    BrowserWindow,
    screen,
    loadWindowUrl,
    shellPreloadPath,
  })
  void edgeDock
  const widgetWindows = new WidgetWindowManagerService(ctx, {
    BrowserWindow,
    loadWindowUrl,
    shellPreloadPath,
    getWindowBackgroundColor: () => themeWindowBackgroundColor(currentTheme),
    attachWindowHandlers: (win) => {
      attachTextContextMenu(win)
      attachExternalLinkHandlers(win)
    },
    onWidgetWindowsChanged: () => syncOverlayDockCounts(),
  })
  void widgetWindows
  const notifications = new NotificationCenterService(ctx)
  void notifications
  const nativeSystem = new NativeSystemServices(ctx)
  void nativeSystem

  deps.getOverlayPhysicalBounds = (displayId?: string) =>
    getOverlayPhysicalBounds(osBridge, displayId)

  const [mergedInit, patchInit, sceneInit] = await Promise.all([
    configPatch.getMerged(),
    configPatch.getPatch(),
    configPatch.loadScene(),
  ])
  currentTheme = { ...sceneInit.theme }
  currentAppearance = normalizeAppearanceConfig({
    ...mergedInit.appearance,
    ...(patchInit.appearance?.themeMode === undefined
      ? { themeMode: isDarkThemePreset(sceneInit.theme.presetId) ? 'dark' : 'light' }
      : {}),
  })
  if (currentAppearance.themeMode === 'system') {
    await applyAppearanceTheme(currentAppearance, { persistScene: true, broadcastTheme: false })
  }
  nativeTheme.themeSource = 'system'
  if (!nativeThemeListenerAttached) {
    nativeThemeListenerAttached = true
    nativeTheme.on('updated', () => {
      if (isQuitting) return
      if (currentAppearance.themeMode === 'system') {
        void applyAppearanceTheme(currentAppearance, {
          persistScene: true,
          broadcastTheme: true,
        }).catch(() => undefined)
      }
      hostCtx?.get('gateway')?.broadcast('appearance:changed', buildAppearanceState())
    })
  }
  shellPluginEnabled = {}
  for (const [id, entry] of Object.entries(mergedInit.plugins ?? {})) {
    shellPluginEnabled[id] = Boolean(entry.enabled)
  }
  monitorsConfig = normalizeMonitorsConfig(mergedInit.monitors)
  currentWindowRules = normalizeWindowRules(mergedInit.windowRules)
  ctx.on('config:patch-changed', () => {
    syncShellPluginFlags()
  })
  desktopLayerMode = mergedInit.desktopLayerMode ?? 'bottom-lock'
  taskbarMode = mergedInit.taskbarMode ?? 'immersive'
  altTabTakeoverEnabled = Boolean(mergedInit.altTabTakeover)
  winDTakeover = mergedInit.winDTakeover ?? true
  trayBackendMode = mergedInit.trayBackend ?? 'proxy'
  osdTakeoverEnabled = Boolean(mergedInit.osdTakeover)
  smartOverlayConfig = normalizeSmartOverlayConfig(mergedInit.smartOverlay, mergedInit.deck?.pagerSide)
  smartOverlayModeActive = isSmartOverlayMode(mergedInit.windowLayoutMode)
  if (smartOverlayModeActive) {
    // 热重启/冷启动确定为智能叠加模式后立即抑制空闲耳标，早于 loadDynamicPluginsFromDisk 避免短暂闪现。
    edgeDock.setSuppressIdlePeek(true)
  }
  osBridge.setFloatingProcesses(mergedInit.floatingProcesses ?? [])
  osBridge.setTrayBackend(trayBackendMode)
  if (smartOverlayModeActive) {
    osBridge.setOsdTakeoverEnabled(false)
  } else {
    osBridge.setOsdTakeoverEnabled(osdTakeoverEnabled)
  }
  syncDisplayRegistry(osBridge)

  const applyDesktopLayerMode = async (mode: DesktopLayerMode) => {
    desktopLayerMode = mode
    await configPatch.applyPatch((p) => {
      p.desktopLayerMode = mode
      return p
    })
    let status = osBridge.getDesktopAttachStatus()
    let captured = false
    const primaryBundle = getPrimaryBundle()
    for (const bundle of shellBundles.values()) {
      const win = bundle.desktopWindow
      if (!win || win.isDestroyed()) continue
      const display = getDisplayOrFallback(bundle.displayId)
      const nextStatus =
        mode === 'bottom-lock'
          ? osBridge.pinWindowToBottom(win, display.boundsDip, display.scaleFactor, display.boundsPx)
          : mode === 'workerw'
            ? osBridge.attachToDesktop(win, display.boundsPx)
            : osBridge.detachFromDesktop(win)
      if (!captured || bundle === primaryBundle) {
        status = nextStatus
        captured = true
      }
    }
    syncAllDesktopActivationPolicies()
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

  // 内核级壳层协同 RPC
  gateway.expose('shell.syncTheme', (tokens: ThemeTokens) => {
    const prevDark = isDarkThemePreset(currentTheme.presetId)
    const nextDark = isDarkThemePreset(tokens.presetId)
    currentTheme = tokens
    if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) {
      agentSettingsWindow.setBackgroundColor(themeWindowBackgroundColor(tokens))
    }
    hostCtx?.get('widgetWindows')?.applyTheme()
    ctx.emit('theme:changed', tokens)
    sandboxHost.broadcastThemeToTier2(tokens)
    gateway.broadcast('theme:changed', tokens)
    if (currentAppearance.themeMode === 'system' || nextDark !== prevDark) {
      const nextAppearance: AppearanceConfig = {
        ...currentAppearance,
        themeMode: nextDark ? 'dark' : 'light',
      }
      currentAppearance = nextAppearance
      void configPatch
        .applyPatch((p) => {
          p.appearance = nextAppearance
          return p
        })
        .catch(() => undefined)
      gateway.broadcast('appearance:changed', buildAppearanceState())
    }
    return true
  })
  gateway.expose('shell.getAppearance', () => buildAppearanceState())
  gateway.expose('shell.setAppearance', async (patch: Partial<AppearanceConfig>) => {
    const next = normalizeAppearanceConfig({
      ...currentAppearance,
      ...(patch ?? {}),
    })
    currentAppearance = next
    await configPatch.applyPatch((p) => {
      p.appearance = next
      return p
    })
    if (patch?.themeMode !== undefined) {
      await applyAppearanceTheme(next, { persistScene: true, broadcastTheme: true })
    }
    if (patch?.locale !== undefined) {
      refreshTrayMenu()
      syncLocalizedWindowTitles()
    }
    const state = buildAppearanceState()
    gateway.broadcast('appearance:changed', state)
    return state
  })
  gateway.expose('shell.openAgentSettings', (opts?: { tab?: AgentSettingsTab }) => {
    openAgentSettingsWindow(opts)
    return true
  })
  gateway.expose('shell.closeAgentSettings', () => {
    if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) {
      agentSettingsWindow.close()
    }
    return true
  })
  gateway.expose('shell.minimizeAgentSettings', () => {
    if (agentSettingsWindow && !agentSettingsWindow.isDestroyed()) {
      agentSettingsWindow.minimize()
    }
    return true
  })
  gateway.expose('shell.syncOccupiedRects', (rects: Array<{ id: string; rect: PluginRect }>) => {
    occupiedRects = Array.isArray(rects) ? rects : []
    return true
  })
  gateway.expose(
    'shell.toggleOverlay',
    (
      view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null,
      targetOrContext?: string | OverlayViewContext,
      opts?: { focus?: boolean; restoreFocus?: boolean }
    ) => {
      const wm = ctx.get('wm')
      const switcher = ctx.get('switcher')
      if (view === 'switcher') {
        if (wm?.getMode() === 'tiling' || !switcher) return false
        void switcher.openManual()
        return true
      }
      if (view === null && switcher?.getState().active) {
        switcher.cancel(
          opts?.restoreFocus !== undefined ? { restoreFocus: opts.restoreFocus } : undefined
        )
        return true
      }
      toggleOverlayView(view, targetOrContext, opts)
      return true
    }
  )
  gateway.expose('shell.toggleEditMode', (displayId?: string) => {
    broadcastToggleEditMode(displayId)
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
  gateway.expose('shell.getOverlayState', () => ({
    view: activeOverlayView,
    context: activeOverlayContext,
    targetPluginId: getOverlayTargetPluginId(activeOverlayContext),
    displayId: activeOverlayDisplayId,
  }))
  gateway.expose('shell.getExternalEdgeDrawers', (displayId?: string) =>
    externalEdgeDrawerController.getIndicators(displayId)
  )
  gateway.expose(
    'shell.toggleTrayPopup',
    (opts?: { anchor?: 'dock' | 'corner'; openOnly?: boolean }) => toggleTrayPopup(opts)
  )
  gateway.expose('shell.closeTrayPopup', () => {
    closeTrayPopup()
    return true
  })
  gateway.expose('shell.getTrayPopupState', () => ({
    open: trayPopupOpen,
    items: trayPopupLastItems,
  }))
  gateway.expose('shell.refreshTrayPopup', async () => {
    const osb = hostCtx?.get('osBridge')
    if (!osb) {
      return { ok: false, supported: process.platform === 'win32', items: trayPopupLastItems }
    }
    const res = await osb.listSystemTrayItems({
      ownTrayIconDataUrl: getOwnTrayIconDataUrl(),
    })
    if (res.ok) {
      trayPopupLastItems = res.items
      const win = trayPopupWindow
      if (trayPopupOpen && win && !win.isDestroyed()) {
        const curBounds = win.getBounds()
        const center = {
          x: Math.round(curBounds.x + curBounds.width / 2),
          y: Math.round(curBounds.y + curBounds.height),
        }
        const targetDisplay = screen.getDisplayNearestPoint(center) ?? screen.getPrimaryDisplay()
        const b = targetDisplay.bounds
        const { w, h } = computeTrayPopupDimensions(trayPopupLastItems, b.width)
        const x = Math.max(b.x + 8, Math.min(b.x + b.width - w - 8, Math.round(center.x - w / 2)))
        const y = Math.max(b.y + 8, Math.min(b.y + b.height - h - 8, curBounds.y + curBounds.height - h))
        win.setBounds({ x, y, width: w, height: h })
        sendToWindow(win, 'tray-popup:state', { open: true, items: trayPopupLastItems })
        const phys = osb.getPhysicalWindowRect(win)
        if (phys) osb.reportTrayItemRects([], phys)
      }
    }
    return res
  })
  gateway.expose(
    'shell.reportTrayPopupItemRects',
    (reports: Array<{ id: string; proxyKey?: string; rectDip: SimpleRect }>) => {
      const osb = hostCtx?.get('osBridge')
      const win = trayPopupWindow
      if (!osb || !win || win.isDestroyed() || !Array.isArray(reports)) return false
      const winPhys = osb.getPhysicalWindowRect(win)
      if (!winPhys) return false
      const d = screen.getDisplayMatching(win.getBounds()) ?? screen.getPrimaryDisplay()
      const sf = d?.scaleFactor && d.scaleFactor > 0 ? d.scaleFactor : 1
      const mapped = reports
        .filter((r) => Boolean(r?.proxyKey && r?.rectDip))
        .map((r) => ({
          id: r.id,
          proxyKey: r.proxyKey,
          rectPx: {
            x: Math.round(winPhys.x + r.rectDip.x * sf),
            y: Math.round(winPhys.y + r.rectDip.y * sf),
            w: Math.max(1, Math.round(r.rectDip.w * sf)),
            h: Math.max(1, Math.round(r.rectDip.h * sf)),
          },
        }))
      return osb.reportTrayItemRects(mapped, winPhys)
    }
  )
  gateway.expose('shell.setOverlayPanelRect', (displayId: string | undefined, rect: SimpleRect) =>
    setOverlayPanelRect(displayId, rect)
  )
  gateway.expose('shell.exitPanicMode', () => {
    exitPanicMode()
    return true
  })
  gateway.expose(
    'shell.showDesktop',
    (displayId?: string, options?: { source?: 'desktop-blank' }) =>
      handleShowSuperagentDesktop(displayId, options)
  )
  gateway.expose('shell.getActiveDockDisplay', () => dockActivityTracker.getActiveDisplayId())
  gateway.expose(
    'shell.reportDisplayActivity',
    (displayId?: string, reason?: string) => {
      if (panicActive || isSmokeTest) return dockActivityTracker.getActiveDisplayId()
      if (reason === 'cursor-move') {
        dockActivityTracker.pollCursor()
      } else if (typeof displayId === 'string' && displayId) {
        dockActivityTracker.notifyDisplayActivity(displayId, 'pointer-activity')
      }
      return dockActivityTracker.getActiveDisplayId()
    }
  )
  gateway.expose('overlayDrawer.getState', () => overlayDrawerController.getState())
  gateway.expose(
    'overlayDrawer.toggle',
    (targetPhase?: 'home' | 'router-viewer', context?: AgentOverlayContext) =>
      overlayDrawerController.toggle(targetPhase, context ? { context } : undefined)
  )
  gateway.expose(
    'overlayDrawer.setPhase',
    (
      phase: 'retracted' | 'home' | 'router-viewer',
      opts?: { context?: AgentOverlayContext; restoreFocus?: boolean; animate?: boolean; focus?: boolean }
    ) => overlayDrawerController.setPhase(phase, opts)
  )
  gateway.expose('overlayDrawer.navigate', (dir: 'l' | 'r') =>
    overlayDrawerController.navigate(dir)
  )
  gateway.expose('overlayDrawer.setHandleHovered', (hovered: boolean) => {
    overlayDrawerController.setHandleHovered(Boolean(hovered))
    return true
  })
  gateway.expose('overlayDrawer.notifyOpenPrepared', (seq: number) =>
    overlayDrawerController.notifyOpenPrepared(Number(seq))
  )
  gateway.expose('overlayDrawer.updateConfig', async (rawPartial: SmartOverlayConfigPatch) => {
    const parsed = SmartOverlayConfigPatchSchema.parse(rawPartial ?? {})
    await configPatch.applyPatch((p) => {
      const prev = (p.smartOverlay ?? {}) as Record<string, unknown>
      const next: Record<string, unknown> = { ...prev }
      for (const [k, v] of Object.entries(parsed)) {
        if (v === undefined) continue
        if (k === 'pagerSide' && v === null) {
          delete next.pagerSide
          continue
        }
        if (
          typeof v === 'object' &&
          v !== null &&
          !Array.isArray(v) &&
          typeof prev[k] === 'object' &&
          prev[k] !== null &&
          !Array.isArray(prev[k])
        ) {
          next[k] = { ...(prev[k] as Record<string, unknown>), ...(v as Record<string, unknown>) }
        } else {
          next[k] = v
        }
      }
      p.smartOverlay = next as SmartOverlayConfigPatch
      return p
    })
    const mergedAfter = await configPatch.getMerged()
    smartOverlayConfig = normalizeSmartOverlayConfig(
      mergedAfter.smartOverlay,
      mergedAfter.deck?.pagerSide
    )
    overlayDrawerController.setConfig(smartOverlayConfig)
    overlayDockManager.setConfig(smartOverlayConfig)
    void hostCtx?.get('widgetWindows')?.setConfig(smartOverlayConfig)
    return smartOverlayConfig
  })
  gateway.expose('overlayDock.getState', () => overlayDockManager.getState())
  gateway.expose('overlayDock.setPluginsPopoverOpen', (open: boolean) =>
    overlayDockManager.setPluginsPopoverOpen(Boolean(open))
  )
  gateway.expose('overlayDock.pointerEnter', () => overlayDockManager.pointerEnter())
  gateway.expose('overlayDock.pointerLeave', () => overlayDockManager.pointerLeave())
  gateway.expose('overlayDock.openEdgeDock', (pluginId: string) =>
    overlayDockManager.openEdgeDock(String(pluginId ?? ''))
  )
  gateway.expose('overlayDock.setVoiceActive', (active: boolean) =>
    overlayDockManager.setVoiceActive(Boolean(active))
  )
  gateway.expose('overlayDock.reportPanelSize', (sizeDip: { w: number; h: number }) => {
    overlayDockManager.reportPanelSize(sizeDip)
    return true
  })
  gateway.expose('overlayDock.listWindows', () => {
    const items = buildOverlayDockWindowsSnapshot()
    hydrateOverlayDockWindowIcons()
    return items
  })
  gateway.expose('overlayDock.activateWindow', (hwnd: string) => {
    const targetHwnd = String(hwnd ?? '')
    const osb = hostCtx?.get('osBridge')
    if (!targetHwnd || !osb) return false
    const list = osb.listOpenWindowsFast()
    const target = list.find((w) => w.hwnd === targetHwnd && !w.isSuperagent)
    const fgHwnd = osb.getForegroundHwnd()
    const isCurrentlyForeground = fgHwnd ? fgHwnd === targetHwnd : Boolean(target?.isForeground)
    let ok = false
    if (target?.isMinimized) {
      ok = osb.restoreWindow(targetHwnd)
      osb.focusWindow(targetHwnd)
    } else if (isCurrentlyForeground) {
      ok = osb.minimizeWindow(targetHwnd)
    } else {
      ok = osb.focusWindow(targetHwnd)
    }
    scheduleOverlayDockWindowsBroadcast()
    return ok
  })

  ctx.on('notifications:state', () => {
    if (smartOverlayModeActive) syncOverlayDockCounts()
  })
  ctx.on('sandbox:status-changed', () => {
    if (smartOverlayModeActive) syncOverlayDockCounts()
  })
  ctx.on('os:windows-changed', () => {
    if (smartOverlayModeActive) {
      overlayDockManager.syncFullscreenSuppression()
      overlayDockManager.syncMaximizedSuppression()
      scheduleOverlayDockWindowsBroadcast()
    }
  })

  gateway.expose('shell.quit', () => {
    isQuitting = true
    app.quit()
    return true
  })
  gateway.expose(
    'shell.setDesktopCanvasInteractive',
    (displayId: string | undefined, interactive: boolean) => {
      const targetId =
        displayId && shellBundles.has(displayId) ? displayId : getPrimaryDisplayId()
      const bundle = shellBundles.get(targetId)
      if (!bundle) return false
      bundle.desktopCanvasInteractive = Boolean(interactive)
      syncDesktopActivationPolicy(bundle)
      return true
    }
  )

  // 在 Cordis fiber 内注册全局快捷键，以便重启时干净注销。
  // 在启用 sa-key-hook.exe 的 Windows 上，Alt+Space 和单按 Win 由 WH_KEYBOARD_LL 拦截。
  if (
    process.platform !== 'win32' ||
    isSmokeTest ||
    (!sharedNativeTransport?.isConnected() && !fs.existsSync(nativeHookPath))
  ) {
    osBridge.registerHotkey('Alt+Space', () => {
      if (activeOverlayView === 'launcher') {
        toggleOverlayView(null)
      } else {
        toggleOverlayView('launcher')
      }
    })
  }
  if (!smartOverlayModeActive) {
    altEHotkeyDisposer = osBridge.registerHotkey('Alt+E', () => {
      broadcastToggleEditMode()
    })
  }
  osBridge.registerHotkey('Alt+A', () => {
    if (smartOverlayModeActive) {
      switchToAgentChat()
    } else {
      toggleOverlayView('agent')
    }
  })
  if (process.platform !== 'win32') {
    osBridge.registerHotkey('Super+S', () => {
      switchToAgentChat()
    })
  }

  // 挂载官方内置宿主插件（llm-router、agent、wm、switcher）
  await registerBuiltinHostPlugins(ctx)

  // 从 userdata/dynamic-plugins/ 加载持久化的动态 AI 插件
  await sandboxHost.loadDynamicPluginsFromDisk()
  if (!smartOverlayModeActive) {
    edgeDock.reconcile()
  }
  if (!isSmokeTest && !isLivenessTest && !panicActive) {
    if (notificationEdgeDockPrewarmTimer) {
      clearTimeout(notificationEdgeDockPrewarmTimer)
    }
    notificationEdgeDockPrewarmTimer = setTimeout(() => {
      notificationEdgeDockPrewarmTimer = null
      if (!isQuitting && !panicActive) {
        hostCtx?.get('edgeDock')?.prewarmSlot?.(NOTIFICATION_SLOT_ID)
      }
    }, 2500)
    notificationEdgeDockPrewarmTimer.unref?.()
  }

  // 若窗口已存在（进程内重启路径），应用配置的桌面层级模式
  const merged = await configPatch.getMerged()
  if (
    !isSmokeTest &&
    Object.values(merged.agent?.mcpServers ?? {}).some((s) => s?.enabled)
  ) {
    void ctx.get('agent')?.reloadMcpServers()
  }
  if (!smartOverlayModeActive && !isSmokeTest && !panicActive) {
    for (const bundle of shellBundles.values()) {
      const display = getDisplayOrFallback(bundle.displayId)
      const win = bundle.desktopWindow
      if (win && !win.isDestroyed()) {
        if (desktopLayerMode === 'bottom-lock') {
          osBridge.pinWindowToBottom(win, display.boundsDip, display.scaleFactor, display.boundsPx)
        } else if (desktopLayerMode === 'workerw') {
          osBridge.attachToDesktop(win, display.boundsPx)
        }
      }
      if (
        bundle.topbarWindow &&
        !bundle.topbarWindow.isDestroyed() &&
        bundle.topbarMode !== 'none' &&
        isShellPluginEnabled('plugin-statusbar')
      ) {
        osBridge.registerTopAppBar(
          bundle.topbarWindow,
          display.boundsDip,
          display.scaleFactor || 1,
          TOPBAR_HEIGHT,
          { displayId: display.id, boundsPx: display.boundsPx }
        )
        edgeDock.raiseAboveTopbar(bundle.displayId)
      }
    }
  }

  const wmSvc = ctx.get('wm')
  const switcherSvc = ctx.get('switcher')

  // 在 Windows 上启动原生 Win32 钩子辅助进程（WH_KEYBOARD_LL + SetWinEventHook）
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
        } else if (ev.type === 'win-tap') {
          if (activeOverlayView === 'launchpad') {
            toggleOverlayView(null)
          } else {
            toggleOverlayView('launchpad')
          }
        } else if (ev.type === 'start-menu-intercepted') {
          if (activeOverlayView === 'launcher' || activeOverlayView === 'launchpad') {
            toggleOverlayView(null)
          } else {
            toggleOverlayView('launchpad')
          }
        } else if (ev.type === 'win-d') {
          handleShowSuperagentDesktop()
        } else if (ev.type === 'tray-corner-hover') {
          if (!activeOverlayView) {
            void toggleTrayPopup({ anchor: 'corner', openOnly: true })
          }
        } else if (ev.type === 'win-e') {
          toggleExplorerDeck()
        } else if (ev.type === 'win-s') {
          switchToAgentChat()
        } else if (ev.type === 'win-w') {
          wm?.deckToggleParkedFocus()
        } else if (ev.type === 'win-q') {
          if (!activeOverlayView && !isExplorerDeckOpen()) {
            wm?.cycleWindowToBottom()
            wm?.refreshFocusBorder({ skipIfNoTiling: true })
            wm?.scheduleFocusBorderSettle(70)
          }
        } else if (ev.type === 'win-arrow') {
          if (smartOverlayModeActive) {
            if (ev.dir === 'l' || ev.dir === 'r') {
              overlayDrawerController.navigate(ev.dir)
            }
          } else if (isExplorerDeckOpen() && explorerWindow && !explorerWindow.isDestroyed()) {
            const action =
              ev.dir === 'l' || ev.dir === 'r'
                ? { type: 'nav', dir: ev.dir }
                : ev.dir === 'u'
                  ? { type: 'expand' }
                  : { type: 'restore' }
            sendToWindow(explorerWindow, 'explorer:deck-action', action)
          } else {
            wm?.moveFocus(ev.dir)
            wm?.refreshFocusBorder({ skipIfNoTiling: true })
            wm?.scheduleFocusBorderSettle(70)
          }
        } else if (ev.type === 'ctrl-win-arrow') {
          wm?.swapWindow(ev.dir)
          wm?.refreshFocusBorder({ skipIfNoTiling: true })
          wm?.scheduleFocusBorderSettle(70)
        } else if (ev.type === 'shift-win-arrow') {
          if (!isExplorerDeckOpen() && !activeOverlayView) {
            wm?.moveActiveWindowToDisplay(ev.dir)
            wm?.refreshFocusBorder({ skipIfNoTiling: true })
            wm?.scheduleFocusBorderSettle(70)
          }
        } else if (ev.type === 'win-n') {
          wm?.minimizeActive()
          wm?.refreshFocusBorder({ skipIfNoTiling: true })
          wm?.scheduleFocusBorderSettle(70)
        } else if (ev.type === 'win-m') {
          wm?.toggleMaximizeActive()
          wm?.refreshFocusBorder({ skipIfNoTiling: true })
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
        } else if (ev.type === 'outside-click') {
          handleOverlayOutsideClick()
        } else if (ev.type.startsWith('win-')) {
          if (ev.type === 'win-foreground') {
            const wasSuppressingBefore = Boolean(wm?.isSuppressingEvents())
            osBridge.recordWindowForeground(ev.hwnd)
            if (!wasSuppressingBefore) {
              const fgDisplayId = resolveDisplayIdForHwnd(ev.hwnd, { requireForeground: true })
              if (fgDisplayId) {
                dockActivityTracker.notifyDisplayActivity(fgDisplayId, 'window-foreground')
              }
            }
            if (smartOverlayModeActive) {
              const isShellHwnd = resolveShellDisplayIdByHwnd(ev.hwnd) !== null
              if (nativeDialogOpenCount === 0 && !overlayPromptActive) {
                overlayDrawerController.handleExternalForeground(ev.hwnd, {
                  isShellWindow: isShellHwnd,
                })
              }
              if (!isShellHwnd && nativeDialogOpenCount === 0 && !wasSuppressingBefore) {
                chatToggleController.clearReturnTarget({ source: 'external-foreground' })
                if (activeOverlayView !== null) {
                  const targetInfo = osBridge.resolveWindowRuleTarget(ev.hwnd)
                  overlayFocusController.onExternalForeground(ev.hwnd, {
                    ...(targetInfo?.rootOwnerHwnd && targetInfo.rootOwnerHwnd !== ev.hwnd
                      ? { rootOwnerHwnd: targetInfo.rootOwnerHwnd }
                      : {}),
                    ...(targetInfo?.displayId ? { displayId: targetInfo.displayId } : {}),
                  })
                }
              }
            } else {
              wm?.handleWinEvent(ev, { skipDisplayActivity: true })
              const suppressedHomeFocus = wm?.getState().lastAction === 'deck:home-focus-suppressed'
              if (
                nativeDialogOpenCount === 0 &&
                !wasSuppressingBefore &&
                !suppressedHomeFocus &&
                !wm?.isForegroundDeferring() &&
                resolveShellDisplayIdByHwnd(ev.hwnd) === null
              ) {
                chatToggleController.clearReturnTarget({ source: 'external-foreground' })
                if (activeOverlayView !== null) {
                  const targetInfo = osBridge.resolveWindowRuleTarget(ev.hwnd)
                  overlayFocusController.onExternalForeground(ev.hwnd, {
                    ...(targetInfo?.rootOwnerHwnd && targetInfo.rootOwnerHwnd !== ev.hwnd
                      ? { rootOwnerHwnd: targetInfo.rootOwnerHwnd }
                      : {}),
                    ...(targetInfo?.displayId ? { displayId: targetInfo.displayId } : {}),
                  })
                }
              }
            }
          } else {
            if (ev.type === 'win-minimize') {
              osBridge.recordWindowMinimized(ev.hwnd)
            } else if (ev.type === 'win-restore') {
              osBridge.recordWindowRestored(ev.hwnd)
            } else if (ev.type === 'win-destroy') {
              osBridge.recordWindowDestroyed(ev.hwnd)
            } else if (ev.type === 'win-drag-start') {
              wm?.setExternalDragActive(true)
              const dragDisplayId = resolveDisplayIdForHwnd(ev.hwnd)
              if (dragDisplayId) {
                dockActivityTracker.notifyDisplayActivity(dragDisplayId, 'wm-operation')
              } else {
                dockActivityTracker.pollCursor()
              }
            } else if (ev.type === 'win-drag-end') {
              wm?.setExternalDragActive(false)
              if (!dockActivityTracker.pollCursor()) {
                const dragDisplayId = resolveDisplayIdForHwnd(ev.hwnd)
                if (dragDisplayId) {
                  dockActivityTracker.notifyDisplayActivity(dragDisplayId, 'wm-operation')
                }
              }
            }
            wm?.handleWinEvent(ev)
          }
          if (ev.type !== 'win-drag-move') {
            wm?.refreshFocusBorder({ skipIfNoTiling: true })
            wm?.scheduleFocusBorderSettle(80)
          }
          if (
            ev.type === 'win-foreground' ||
            ev.type === 'win-show' ||
            ev.type === 'win-hide' ||
            ev.type === 'win-minimize' ||
            ev.type === 'win-restore' ||
            ev.type === 'win-destroy' ||
            ev.type === 'win-drag-end'
          ) {
            if (smartOverlayModeActive) {
              overlayDockManager.syncFullscreenSuppression()
              overlayDockManager.syncMaximizedSuppression()
              scheduleOverlayDockWindowsBroadcast()
            } else {
              topbarFullscreenController.sync()
              externalEdgeDrawerController.sync()
            }
            ctx.get('edgeDock')?.syncFullscreenSuppression()
          }
        }
      },
      smartOverlayModeActive
        ? {
            pauseAltTab: true,
            pauseWinD: true,
            enableTilingWin: false,
            enableWinArrow: Boolean(smartOverlayConfig.globalWinArrowPull),
            enableWinE: isShellPluginEnabled('plugin-file-explorer'),
            enableWinS: true,
            enableWinW: false,
            enableWinQ: false,
            enableWinTap: true,
            enableStartMenuTakeover: true,
            winArrowHorizontalOnly: Boolean(smartOverlayConfig.globalWinArrowPull),
          }
        : {
            pauseAltTab: !merged.altTabTakeover || !switcherSvc,
            pauseWinD: !winDTakeover,
            enableTilingWin: wmSvc?.getMode() === 'tiling',
            enableWinArrow: wmSvc?.getMode() === 'tiling' || wmSvc?.getMode() === 'agent-deck',
            enableWinE:
              hasAnyDeckDisplay() && isShellPluginEnabled('plugin-file-explorer'),
            enableWinS: true,
            enableWinW: hasAnyDeckDisplay(),
            enableWinQ: true,
            enableWinTap: true,
            enableStartMenuTakeover: true,
            winArrowHorizontalOnly: false,
          }
    )
  }

  if (!isSmokeTest && !smartOverlayModeActive) {
    wmSvc?.syncTilingHotkeys()
    wmSvc?.startFocusBorderWatch()
  }

  return ctx
}

/**
 * 进程内宿主重启：销毁整个旧的 Cordis 服务树并构建新的 Context，
 * 无需关闭 Electron 桌面窗口。
 */
async function rebootHost(): Promise<void> {
  overlayFocusController.clearReturnTarget()
  chatToggleController.clearReturnTarget()
  parkedWindowManager.suspendForPanic()
  destroyExplorerWindowNow()
  if (hostCtx) {
    const old = hostCtx
    await old.get('osBridge')?.prepareForReboot()
    hostCtx = null
    await old.fiber.dispose()
  }
  const keepRustTakeover = Boolean(sharedNativeTransport?.isConnected())
  if (!keepRustTakeover) {
    shellTaskbarTakeoverApplied = false
  }
  hostCtx = await bootHostKernel()
  hostCtx.get('gateway')?.broadcast('explorer:visibility-changed', {
    open: false,
    displayId: null,
  })
  startHeartbeatWatchdog('in-process reboot')
  if (!isSmokeTest && !panicActive) {
    if (smartOverlayModeActive) {
      smartOverlayCoordinator.handleReboot()
    } else {
      if (desktopLayerMode === 'bottom-lock') {
        pinAllDesktopsBottom()
      }
      if (taskbarResyncTimer) clearTimeout(taskbarResyncTimer)
      taskbarResyncTimer = setTimeout(() => {
        taskbarResyncTimer = null
        if (panicActive || !hostCtx) return
        for (const bundle of shellBundles.values()) {
          if (
            bundle.topbarWindow &&
            !bundle.topbarWindow.isDestroyed() &&
            bundle.topbarMode !== 'none'
          ) {
            syncTopbarAppBar(bundle, false)
          }
        }
        const mirrorMode = hostCtx.get('osBridge')?.nativeMirror.taskbarSnapshot?.mode
        if (keepRustTakeover && mirrorMode === taskbarMode) {
          const wm = hostCtx?.get('wm')
          if (!isLivenessTest && wm && wm.getMode() !== 'free') {
            wm.relayout('reboot')
          }
          return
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
  }
  hostCtx.get('gateway')?.broadcast('shell:active-dock-display', {
    displayId: dockActivityTracker.getActiveDisplayId(),
    reason: 'init',
  })
  hostCtx.get('gateway')?.broadcast('host:rebooted', { ts: Date.now() })
}

function refreshTrayMenu(): void {
  if (!tray) return
  const tr = getHostTranslator()
  const rawMode = hostCtx?.get('wm')?.getMode()
  const currentMode: import('@superagent/shared').LayoutMode =
    rawMode === 'agent-deck' ||
    rawMode === 'smart-overlay' ||
    rawMode === 'free' ||
    rawMode === 'tiling' ||
    rawMode === 'grid' ||
    rawMode === 'monocle'
      ? rawMode
      : smartOverlayModeActive
        ? 'smart-overlay'
        : 'agent-deck'
  const spec = buildSmartOverlayTrayMenuSpec({
    currentMode,
    hasAnyDeckDisplay: hasAnyDeckDisplay(),
    explorerEnabled: isShellPluginEnabled('plugin-file-explorer'),
    switcherAvailable: Boolean(hostCtx?.get('switcher')),
  })
  const modeLabelKey: Record<import('@superagent/shared').LayoutMode, Parameters<typeof tr.t>[0]> = {
    'agent-deck': 'tray.modeAgentDeck',
    'smart-overlay': 'tray.modeSmartOverlay',
    free: 'tray.modeFree',
    tiling: 'tray.modeTiling',
    grid: 'tray.modeGrid',
    monocle: 'tray.modeMonocle',
  }
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        label: tr.t('tray.exitPanic'),
        visible: spec.showExitPanic,
        click: () => exitPanicMode(),
      },
      {
        label: tr.t('tray.showDesktop'),
        visible: spec.showShowDesktop,
        click: () => {
          handleShowSuperagentDesktop()
        },
      },
      {
        label: tr.t('tray.chatDrawer'),
        visible: spec.showChatDrawer,
        click: () => {
          overlayDrawerController.toggle('home')
        },
      },
      {
        label: tr.t('tray.routerViewer'),
        visible: spec.showRouterViewer,
        click: () => {
          overlayDrawerController.toggle('router-viewer')
        },
      },
      {
        label: tr.t('tray.launcher'),
        visible: spec.showLauncher,
        click: () => toggleOverlayView('launcher'),
      },
      {
        label: tr.t('tray.launchpad'),
        visible: spec.showLaunchpad,
        click: () => toggleOverlayView('launchpad'),
      },
      {
        label: tr.t('tray.agent'),
        visible: spec.showLegacyAgentItem,
        click: () => toggleOverlayView('agent'),
      },
      {
        label: tr.t('tray.explorer'),
        visible: spec.showExplorer,
        click: () => toggleExplorerDeck(),
      },
      {
        label: tr.t('tray.agentSettings'),
        visible: spec.showAgentSettings,
        click: () => openAgentSettingsWindow(),
      },
      {
        label: tr.t('tray.editLayout'),
        visible: spec.showEditLayout,
        click: () => broadcastToggleEditMode(),
      },
      { type: 'separator' },
      {
        label: tr.t('tray.layoutMode'),
        submenu: spec.modes.map((item) => ({
          label: tr.t(modeLabelKey[item.mode]),
          type: 'radio' as const,
          checked: item.checked,
          click: () => {
            void hostCtx?.get('wm')?.setMode(item.mode)
          },
        })),
      },
      {
        label: tr.t('tray.restoreSmartFirst'),
        visible: spec.showRestoreSmartFirst,
        click: () => {
          void hostCtx?.get('wm')?.setMode('agent-deck')
        },
      },
      {
        label: tr.t('tray.taskbarMode'),
        visible: spec.showTaskbarMode,
        submenu: [
          {
            label: tr.t('tray.taskbarImmersive'),
            type: 'radio',
            checked: taskbarMode === 'immersive',
            click: () => {
              void applyShellTaskbarMode('immersive', { persist: true, resyncTopbar: true })
            },
          },
          {
            label: tr.t('tray.taskbarAutohide'),
            type: 'radio',
            checked: taskbarMode === 'autohide',
            click: () => {
              void applyShellTaskbarMode('autohide', { persist: true, resyncTopbar: true })
            },
          },
          {
            label: tr.t('tray.taskbarNative'),
            type: 'radio',
            checked: taskbarMode === 'native',
            click: () => {
              void applyShellTaskbarMode('native', { persist: true, resyncTopbar: true })
            },
          },
        ],
      },
      {
        label: tr.t('tray.switcher'),
        visible: spec.showSwitcher,
        enabled: spec.switcherEnabled,
        click: () => {
          if (hostCtx?.get('wm')?.getMode() === 'tiling') return
          void hostCtx?.get('switcher')?.openManual()
        },
      },
      {
        label: tr.t('tray.toggleAltTab'),
        visible: spec.showToggleAltTab,
        click: () => {
          const osb = hostCtx?.get('osBridge')
          if (!osb) return
          void osb.setAltTabHookEnabled(!osb.getAltTabHookStatus().enabled)
        },
      },
      {
        label: tr.t('tray.toggleWallpaperLayer'),
        visible: spec.showToggleWallpaperLayer,
        click: () => {
          const setLayerMode = hostCtx?.get('hostDeps')?.setDesktopLayerMode
          if (setLayerMode) {
            const nextMode: DesktopLayerMode =
              desktopLayerMode === 'workerw' ? 'bottom-lock' : 'workerw'
            void setLayerMode(nextMode)
            return
          }
          const osb = hostCtx?.get('osBridge')
          if (!osb) return
          const bundles = [...shellBundles.values()].filter(
            (b) => b.desktopWindow && !b.desktopWindow.isDestroyed()
          )
          if (bundles.length === 0) return
          if (osb.getDesktopAttachStatus().attached && desktopLayerMode === 'workerw') {
            for (const bundle of bundles) {
              if (bundle.desktopWindow && !bundle.desktopWindow.isDestroyed()) {
                osb.detachFromDesktop(bundle.desktopWindow)
              }
            }
          } else {
            for (const bundle of bundles) {
              if (!bundle.desktopWindow || bundle.desktopWindow.isDestroyed()) continue
              const display = getDisplayOrFallback(bundle.displayId)
              osb.attachToDesktop(bundle.desktopWindow, display.boundsPx)
            }
          }
        },
      },
      {
        label: tr.t('tray.rebootHost'),
        click: () => {
          void rebootHost()
        },
      },
      {
        label: tr.t('tray.openRecovery'),
        click: () => openRecoveryWindow(),
      },
      { type: 'separator' },
      {
        label: tr.t('tray.quit'),
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ])
  )
}

function createTray(): void {
  const icon = nativeImage.createFromPath(trayIconPath)
  if (icon.isEmpty()) {
    console.warn('[bootstrap] Tray icon unavailable, tray not created:', trayIconPath)
    return
  }
  // 托盘图标按主显示器缩放取 16/24/32px，避免高分屏上被系统拉伸后发虚
  const traySize = Math.round(16 * (screen.getPrimaryDisplay().scaleFactor || 1))
  tray = new Tray(icon.resize({ width: traySize, height: traySize }))
  tray.setToolTip(getHostTranslator().t('tray.tooltip'))
  refreshTrayMenu()
}

async function runSmokeVerification(): Promise<void> {
  const ctx = hostCtx
  if (!ctx) throw new Error('Host context not initialized')

  const checks: Record<string, boolean> = {}
  // 1) 共享运行时协议检查
  const rtRes = await ctx.protocol.resolveRequest('plugin://shared-runtime/react.js')
  checks.sharedRuntimeReact = rtRes.status === 200 && rtRes.headers['Access-Control-Allow-Origin'] === '*'

  // 2) Inspect 快照与 RPC 检查
  const snap = await ctx.gateway.invokeLocal<any>('inspect.snapshot', [])
  checks.inspectSnapshot = Array.isArray(snap.hostServices) && snap.hostServices.length >= 6

  // 3) 进程内 AI 模拟生成测试与 plugin:// 虚拟协议检查
  const tempId = `smoke.temp-${Date.now()}`
  const compiled = await ctx.jitCompiler.compilePlugin(
    tempId,
    `import React from 'react'; export default function SmokeWidget(){ return <div>OK</div>; }`
  )
  checks.jitCompiler = compiled.ok && Boolean(compiled.code?.includes('plugin://shared-runtime/react.js'))
  try {
    ctx.protocol.setVirtualAsset(tempId, 'index.html', {
      data: '<!doctype html><html><body>OK</body></html>',
      mimeType: 'text/html; charset=utf-8',
    })
    ctx.protocol.setVirtualAsset(tempId, 'bundle.js', {
      data: compiled.code ?? '',
      mimeType: 'application/javascript; charset=utf-8',
    })
    const virtHtml = await ctx.protocol.resolveRequest(`plugin://${tempId}/index.html`)
    const virtBundle = await ctx.protocol.resolveRequest(`plugin://${tempId}/bundle.js`)
    checks.virtualPluginServed = virtHtml.status === 200 && virtBundle.status === 200
  } finally {
    ctx.protocol.clearVirtualPlugin(tempId)
  }

  // 4) 最多等待 4s 以接收来自真实渲染进程的 client-kernel:healthy 心跳
  const deadline = Date.now() + 4000
  while (!heartbeatReceived && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100))
  }
  checks.rendererHeartbeat = heartbeatReceived

  // 7) 验证桌面窗口覆盖主显示器完整范围
  const primaryBundle = getPrimaryBundle()
  const primaryDesktop = primaryBundle?.desktopWindow ?? null
  const primaryTopbar = primaryBundle?.topbarWindow ?? null
  const primaryBounds = screen.getPrimaryDisplay().bounds
  const winBounds = primaryDesktop && !primaryDesktop.isDestroyed() ? primaryDesktop.getBounds() : null
  checks.desktopFullscreenBounds = Boolean(
    winBounds &&
      winBounds.x === primaryBounds.x &&
      winBounds.y === primaryBounds.y &&
      winBounds.width === primaryBounds.width &&
      winBounds.height === primaryBounds.height
  )

  // 8) 验证顶栏窗口以精确停靠高度横跨主显示器全宽
  const barBounds = primaryTopbar && !primaryTopbar.isDestroyed() ? primaryTopbar.getBounds() : null
  checks.topbarFullWidth = Boolean(
    barBounds && barBounds.width === primaryBounds.width && barBounds.height === TOPBAR_HEIGHT
  )

  // 9) 验证原生 Win32 置底锁定将桌面窗口精确对齐物理顶部 y=0
  const primaryDisplay = screen.getPrimaryDisplay()
  const sf = primaryDisplay.scaleFactor || 1
  if (primaryDesktop && !primaryDesktop.isDestroyed()) {
    ctx.osBridge.pinWindowToBottom(
      primaryDesktop,
      { x: primaryBounds.x, y: primaryBounds.y, w: primaryBounds.width, h: primaryBounds.height },
      sf
    )
    await new Promise((r) => setTimeout(r, 60))
  }
  const physRect = primaryDesktop && !primaryDesktop.isDestroyed() ? ctx.osBridge.getPhysicalWindowRect(primaryDesktop) : null
  checks.desktopPhysicalTopZero =
    process.platform !== 'win32' || Boolean(physRect && physRect.y === Math.round(primaryBounds.y * sf))

  const allOk = Object.values(checks).every(Boolean)
  console.log(
    JSON.stringify(
      {
        smoke: allOk ? 'PASSED' : 'FAILED',
        checks,
        displayBounds: primaryBounds,
        windowBounds: winBounds,
        topbarBounds: barBounds,
        desktopPhysicalRect: physRect,
      },
      null,
      2
    )
  )
  isQuitting = true
  await ctx.fiber.dispose()
  app.exit(allOk ? 0 : 1)
}

function getStartupLogPath(): string {
  return path.join(app.getPath('userData'), 'logs', 'startup.log')
}

function appendStartupLog(level: 'INFO' | 'WARN' | 'ERROR', message: string, err?: unknown): void {
  try {
    const logPath = getStartupLogPath()
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    const detail =
      err instanceof Error
        ? ` | ${err.stack ?? err.message}`
        : err !== undefined
          ? ` | ${String(err)}`
          : ''
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${message}${detail}\n`, 'utf8')
  } catch {
    // 日志落盘不得反向中断启动流程
  }
}

function reportFatalStartupError(context: string, err: unknown): void {
  const text = err instanceof Error ? err.stack ?? err.message : String(err)
  console.error(`[bootstrap] Fatal error (${context}):`, text)
  appendStartupLog('ERROR', `Fatal error (${context})`, err)
  if (!isSmokeTest && !isLivenessTest && app.isReady()) {
    try {
      dialog.showErrorBox(
        'superagent 启动失败',
        `阶段: ${context}\n\n${text.slice(0, 1200)}\n\n日志位置: ${getStartupLogPath()}`
      )
    } catch {
      // 忽略弹窗失败
    }
  }
}

process.on('uncaughtException', (err) => {
  console.error('[bootstrap] uncaughtException:', err)
  appendStartupLog('ERROR', 'uncaughtException', err)
  if (!heartbeatReceived && !isQuitting) {
    reportFatalStartupError('uncaughtException', err)
  }
})

process.on('unhandledRejection', (reason) => {
  console.error('[bootstrap] unhandledRejection:', reason)
  appendStartupLog('ERROR', 'unhandledRejection', reason)
  if (!heartbeatReceived && !isQuitting) {
    reportFatalStartupError('unhandledRejection', reason)
  }
})

const gotSingleInstanceLock = isSmokeTest || isLivenessTest ? true : app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  appendStartupLog('INFO', 'Another instance is already running; exiting')
  app.quit()
} else if (!isSmokeTest && !isLivenessTest) {
  app.on('second-instance', () => {
    if (recoveryWindow && !recoveryWindow.isDestroyed()) {
      recoveryWindow.show()
      recoveryWindow.focus()
      return
    }
    if (hostCtx) {
      if (isShellPluginEnabled('plugin-launcher')) {
        toggleOverlayView('launcher')
      } else {
        const primary = getPrimaryBundle()
        if (primary?.topbarWindow && !primary.topbarWindow.isDestroyed()) {
          primary.topbarWindow.show()
          primary.topbarWindow.focus()
        }
      }
    }
  })
}

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return
  appendStartupLog('INFO', `App ready (version=${DEFAULT_HOST_VERSION}, packaged=${app.isPackaged}, platform=${process.platform}/${process.arch})`)
  // 始终在所有其他逻辑之前且在 Cordis 之外注册紧急逃生舱热键
  globalShortcut.register('CommandOrControl+Alt+Shift+Escape', activatePanicHatch)

  ipcMain.on('cordis:heartbeat', () => {
    heartbeatReceived = true
    if (watchdogTimer) {
      clearTimeout(watchdogTimer)
      watchdogTimer = null
    }
  })

  ipcMain.handle('overlay:set-interactive', (_event, interactive: boolean) => {
    setOverlayInteractive(activeOverlayDisplayId ?? getPrimaryDisplayId(), Boolean(interactive))
  })

  protocol.handle('sa-preview', (request) =>
    explorerPreviewRegistry.handleRequest(request, (url, init) => net.fetch(url, init))
  )

  const permissionEnv = createShellPermissionEnv()
  session.defaultSession.setPermissionCheckHandler(
    (webContents, permission, requestingOrigin, details) =>
      evaluatePermissionCheck(
        {
          webContentsId: webContents && !webContents.isDestroyed() ? webContents.id : null,
          webContentsUrl: webContents && !webContents.isDestroyed() ? webContents.getURL() : undefined,
          permission,
          requestingOrigin,
          details,
        },
        permissionEnv
      )
  )
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      const mediaDetails = details as {
        isMainFrame: boolean
        requestingUrl?: string
        securityOrigin?: string
        mediaTypes?: Array<'video' | 'audio'>
      }
      callback(
        evaluatePermissionRequest(
          {
            webContentsId: webContents && !webContents.isDestroyed() ? webContents.id : null,
            webContentsUrl: webContents && !webContents.isDestroyed() ? webContents.getURL() : undefined,
            permission,
            details: mediaDetails,
          },
          permissionEnv
        )
      )
    }
  )

  if (
    process.platform === 'win32' &&
    !isSmokeTest &&
    nativeBackendMode === 'rust' &&
    fs.existsSync(nativeCorePath) &&
    !sharedNativeTransport
  ) {
    const transport = new NamedPipeTransport({
      binaryPath: nativeCorePath,
      userdataDir: resolveUserdataDir(),
      electronPid: process.pid,
      onLifecycleLog: (level, msg) => appendStartupLog(level, msg),
    })
    try {
      await transport.connect()
      sharedNativeTransport = transport
      appendStartupLog('INFO', `Rust native core connected (daemonPid=${transport.daemonPid}, hasShellLock=${transport.hasShellLock})`)
    } catch (err) {
      appendStartupLog(
        'WARN',
        `Rust native core unavailable, falling back to legacy backend: ${err instanceof Error ? err.message : String(err)}`
      )
      await transport.shutdown(300).catch(() => undefined)
      sharedNativeTransport = null
    }
  }

  // 先启动宿主 Cordis 内核，确保桌面/浮层渲染进程执行首次挂载请求前
  // `plugin://` 协议和 `cordis:rpc` 已就绪。
  hostCtx = await bootHostKernel()
  const preTakeoverAutoHide = isLivenessTest ? hostCtx.osBridge.isSystemTaskbarAutoHide() : false
  const preTakeoverWa = isLivenessTest ? hostCtx.osBridge.getSystemWorkAreaPx() : null
  initializeDisplayShells()

  screen.on('display-added', () => scheduleDisplayReconcile('display-added'))
  screen.on('display-removed', () => scheduleDisplayReconcile('display-removed'))
  screen.on('display-metrics-changed', () => scheduleDisplayReconcile('display-metrics-changed'))
  if (typeof powerMonitor?.on === 'function' && !isSmokeTest) {
    const enterSuspendedOrLocked = (isSuspend: boolean) => {
      sessionLockedOrSuspended = true
      hostCtx?.get('voice')?.forceCancelAll()
      if (displayReconcileTimer) {
        clearTimeout(displayReconcileTimer)
        displayReconcileTimer = null
      }
      if (isSuspend && sharedNativeTransport instanceof NamedPipeTransport) {
        sharedNativeTransport.setPingSuspended(true)
      }
    }
    const exitSuspendedOrLocked = (reason: 'unlock-screen' | 'resume') => {
      sessionLockedOrSuspended = false
      if (sharedNativeTransport instanceof NamedPipeTransport) {
        sharedNativeTransport.setPingSuspended(false)
        sharedNativeTransport.resetPingState()
      }
      pendingDisplayReconcileReason = null
      scheduleDisplayReconcile(reason, 450)
    }
    powerMonitor.on('lock-screen', () => enterSuspendedOrLocked(false))
    powerMonitor.on('suspend', () => enterSuspendedOrLocked(true))
    powerMonitor.on('unlock-screen', () => exitSuspendedOrLocked('unlock-screen'))
    powerMonitor.on('resume', () => exitSuspendedOrLocked('resume'))
  }
  app.on('browser-window-focus', (_event, win) => {
    if (panicActive || isSmokeTest) return
    const id = resolveDisplayIdForBrowserWindow(win)
    if (id) dockActivityTracker.notifyDisplayActivity(id, 'shell-focus')
    topbarFullscreenController.sync()
  })

  if (!isSmokeTest) {
    if (smartOverlayModeActive) {
      smartOverlayCoordinator.applyColdStart()
    } else {
      const primaryBundle = getPrimaryBundle()
      if (!primaryBundle?.topbarWindow || primaryBundle.topbarWindow.isDestroyed()) {
        void applyShellTaskbarMode(taskbarMode, { persist: false, resyncTopbar: false }).then(() => {
          const wm = hostCtx?.get('wm')
          if (!isLivenessTest && wm && wm.getMode() !== 'free') {
            wm.relayout('startup')
          }
        })
      }
    }
    createTray()
  }
  startHeartbeatWatchdog('initial boot')
  hostCtx?.get('osBridge')?.signalLauncherReady()

  if (isSmokeTest) {
    await runSmokeVerification()
  } else if (isLivenessTest) {
    setTimeout(() => {
      void (async () => {
        const osb = hostCtx?.get('osBridge')
        const primaryBundle = getPrimaryBundle()
        const desktopWin = primaryBundle?.desktopWindow ?? null
        const topbarWin = primaryBundle?.topbarWindow ?? null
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
          const dRect = desktopWin && !desktopWin.isDestroyed() ? osb?.getPhysicalWindowRect(desktopWin) : null
          const tRect = topbarWin && !topbarWin.isDestroyed() ? osb?.getPhysicalWindowRect(topbarWin) : null
          const mutationsDuringRun = osb ? osb.getActiveWindowsMutations() : null
          const immersiveVisDetail = osb ? osb.getTaskbarVisibilityDetail() : null
          const immersiveHidden = osb ? !osb.isPrimaryTaskbarVisible() : false
          const immersiveWa = osb ? osb.getSystemWorkAreaPx() : null
          const immersiveWorkAreaBottom = immersiveWa ? immersiveWa.y + immersiveWa.h : null

          await applyShellTaskbarMode('autohide', { persist: false, resyncTopbar: true })
          await new Promise((r) => setTimeout(r, 350))
          const autohideVisDetail = osb ? osb.getTaskbarVisibilityDetail() : null
          const autohideVisible = osb ? osb.isPrimaryTaskbarVisible() : false
          const autohideFlag = osb ? osb.isSystemTaskbarAutoHide() : false
          const dRectAfterAutohide =
            desktopWin && !desktopWin.isDestroyed() ? osb?.getPhysicalWindowRect(desktopWin) : null
          const tRectAfterAutohide =
            topbarWin && !topbarWin.isDestroyed() ? osb?.getPhysicalWindowRect(topbarWin) : null

          clearWindowGuardTimers()
          osb?.unregisterAllTopAppBars()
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
          const restoredVisDetail = osb ? osb.getTaskbarVisibilityDetail() : null
          const restoredVisible = osb ? osb.isPrimaryTaskbarVisible() : false
          const rustTransparentCheckOk =
            !sharedNativeTransport?.isConnected() ||
            Boolean(
              immersiveVisDetail &&
                immersiveVisDetail.alpha === 0 &&
                immersiveVisDetail.clickThrough === true &&
                immersiveVisDetail.effectivelyVisible === false &&
                restoredVisDetail &&
                restoredVisDetail.effectivelyVisible === true &&
                restoredVisDetail.clickThrough === false
            )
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
              rustTransparentCheckOk &&
              restoredAutoHideMatchesOriginal &&
              restoredWorkAreaMatchesOriginal
          )
          result = {
            liveness: ok ? 'PASSED' : 'FAILED',
            backend: sharedNativeTransport?.isConnected() ? 'rust' : 'legacy',
            desktopPhysicalRect: dRect,
            topbarPhysicalRect: tRect,
            expectedHeight,
            expectedBottom,
            mutationsDuringRun,
            immersiveVisDetail,
            immersiveHidden,
            immersiveWa,
            immersiveWorkAreaBottom,
            autohideVisDetail,
            autohideVisible,
            autohideFlag,
            dRectAfterAutohide,
            tRectAfterAutohide,
            mutationsAfterRestore,
            restoredVisDetail,
            restoredVisible,
            rustTransparentCheckOk,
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
          await performFullShutdownCleanupAsync()
          console.log(JSON.stringify(result, null, 2))
          isQuitting = true
          shutdownCompleted = true
          if (hostCtx) await hostCtx.fiber.dispose()
          app.exit(ok ? 0 : 1)
        }
      })()
    }, 2000)
  }
}).catch((err) => {
  reportFatalStartupError('app.whenReady', err)
  isQuitting = true
  app.exit(1)
})

app.on('before-quit', (event) => {
  isQuitting = true
  if (sharedNativeTransport?.isConnected() && !shutdownCompleted) {
    event.preventDefault()
    void performFullShutdownCleanupAsync().finally(() => {
      shutdownCompleted = true
      app.exit(0)
    })
    return
  }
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
