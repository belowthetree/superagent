import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {
  AltTabHookStatus,
  DesktopAttachStatus,
  DisplayMetrics,
  ExplorerDriveInfo,
  ExplorerDriveType,
  HyprDirection,
  OsAppInfo,
  OsFileInfo,
  OsWindowInfo,
  ShowDesktopScope,
  ShowDesktopState,
  SimpleRect,
  SystemTrayActionRequest,
  SystemTrayListResult,
  TaskbarMode,
  TaskbarStatus,
} from '@superagent/shared'
import { resolveUnpackedPath } from './asar-path'
import {
  matchAndNormalizeTrayItems,
  type RawTrayBridgePayload,
} from './system-tray-matcher'
import type { SwitcherNavDir } from './window-switcher'
import type { Win32MonitorInfo } from './display-registry'
import type { WindowRuleTargetInfo } from './window-layout-manager'
import {
  computeAspectFitRectPx,
  findDisplayForRectPx,
  fuzzyMatchScore,
  toWorkerWLocalRectPx,
} from '@superagent/shared'
import {
  ABE_TOP,
  ABM_GETSTATE,
  ABM_NEW,
  ABM_QUERYPOS,
  ABM_REMOVE,
  ABM_SETPOS,
  ABM_SETSTATE,
  ABS_AUTOHIDE,
  DWM_TNP_OPACITY,
  DWM_TNP_RECTDESTINATION,
  DWM_TNP_SOURCECLIENTAREAONLY,
  DWM_TNP_VISIBLE,
  ASFW_ANY,
  DEFAULT_FLOATING_PROCESSES,
  DWMWA_CLOAKED,
  DWMWA_BORDER_COLOR,
  DWMWA_COLOR_DEFAULT,
  DWMWA_EXTENDED_FRAME_BOUNDS,
  DWMWA_TRANSITIONS_FORCEDISABLED,
  DWMWA_WINDOW_CORNER_PREFERENCE,
  DWMWCP_ROUND,
  GA_ROOTOWNER,
  GWL_EXSTYLE,
  GWL_STYLE,
  GW_HWNDNEXT,
  GW_HWNDPREV,
  GW_OWNER,
  HWND_BOTTOM,
  HWND_TOP,
  HWND_TOPMOST,
  ICON_CACHE_MAX,
  IGNORED_WINDOW_CLASSES,
  IGNORED_WINDOW_TITLES,
  MDT_EFFECTIVE_DPI,
  MONITORINFOF_PRIMARY,
  MONITOR_DEFAULTTONEAREST,
  PER_FILE_ICON_EXTS,
  PROCESS_QUERY_LIMITED_INFORMATION,
  SEM_FAILCRITICALERRORS,
  SMTO_NORMAL,
  SM_CXVIRTUALSCREEN,
  SM_CYVIRTUALSCREEN,
  SM_XVIRTUALSCREEN,
  SM_YVIRTUALSCREEN,
  SPI_GETWORKAREA,
  SWP_ASYNCWINDOWPOS,
  SWP_FRAMECHANGED,
  SWP_NOACTIVATE,
  SWP_NOMOVE,
  SWP_NOOWNERZORDER,
  SWP_NOSIZE,
  SWP_NOZORDER,
  SW_HIDE,
  SW_MAXIMIZE,
  SW_MINIMIZE,
  SW_RESTORE,
  SW_SHOW,
  SW_SHOWMINNOACTIVE,
  SW_SHOWNOACTIVATE,
  WM_CLOSE,
  WM_USER_APPBAR,
  WS_CAPTION,
  WS_EX_APPWINDOW,
  WS_EX_LAYERED,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TOPMOST,
  WS_EX_TRANSPARENT,
  WS_MAXIMIZEBOX,
  WS_THICKFRAME,
  cachedWin32State,
  convertHiconToPngDataUrl,
  decodeUtf16Array,
  loadCachedWin32Bindings,
  statfsWithTimeout,
  type Win32Bindings,
} from './os-win32-ffi'
import '../types'

interface ElectronOsDeps {
  globalShortcut?: Electron.GlobalShortcut
  clipboard?: Electron.Clipboard
  shell?: Electron.Shell
  app?: Electron.App
  dialog?: Electron.Dialog
}

export type AltTabHookEvent =
  | { type: 'ready' }
  | { type: 'alt-tab'; shift: boolean }
  | { type: 'ctrl-alt-tab'; shift: boolean }
  | { type: 'win-d' }
  | { type: 'win-e' }
  | { type: 'win-s' }
  | { type: 'win-w' }
  | { type: 'win-arrow'; dir: HyprDirection }
  | { type: 'ctrl-win-arrow'; dir: HyprDirection }
  | { type: 'shift-win-arrow'; dir: 'l' | 'r' }
  | { type: 'win-n' }
  | { type: 'win-m' }
  | { type: 'alt-space' }
  | { type: 'win-tap' }
  | { type: 'outside-click' }
  | { type: 'alt-release' }
  | { type: 'confirm' }
  | { type: 'close-selected' }
  | { type: 'cancel' }
  | { type: 'nav'; dir: SwitcherNavDir }
  | { type: 'win-foreground'; hwnd: string }
  | { type: 'win-show'; hwnd: string }
  | { type: 'win-hide'; hwnd: string }
  | { type: 'win-destroy'; hwnd: string }
  | { type: 'win-minimize'; hwnd: string }
  | { type: 'win-restore'; hwnd: string }
  | { type: 'win-drag-start'; hwnd: string }
  | { type: 'win-drag-move'; hwnd: string; x: number; y: number; shift: boolean }
  | { type: 'win-drag-end'; hwnd: string; x: number; y: number; shift: boolean }
  | { type: 'tray-corner-hover' }
  | { type: 'error'; message: string }

export function planShowDesktopToggle(
  openWindows: OsWindowInfo[],
  savedHwnds: readonly string[]
): { action: 'minimize' | 'restore' | 'focus-desktop'; hwnds: string[]; prevForegroundHwnd?: string } {
  const toMinimize = openWindows.filter((w) => !w.isMinimized && !w.isSuperagent)
  if (toMinimize.length > 0) {
    return {
      action: 'minimize',
      hwnds: toMinimize.map((w) => w.hwnd),
      prevForegroundHwnd: toMinimize.find((w) => w.isForeground)?.hwnd ?? toMinimize[0].hwnd,
    }
  }
  if (savedHwnds.length > 0) {
    return {
      action: 'restore',
      hwnds: [...savedHwnds].reverse(),
    }
  }
  return { action: 'focus-desktop', hwnds: [] }
}

const ICON_RESOURCE_EXTS = new Set(['.exe', '.dll', '.ico', '.icl', '.cpl', '.scr', '.ocx', '.mun'])
const APP_ICON_BATCH_MAX = 32
const APP_ICON_CONCURRENCY = 4
const ICON_ACCESS_TIMEOUT_MS = 250
const ELECTRON_ICON_TIMEOUT_MS = 1500

function isUncOrNetworkPath(p: string): boolean {
  return /^(\\\\|\/\/)/.test(p)
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function fileExistsAsync(filePath: string, timeoutMs = ICON_ACCESS_TIMEOUT_MS): Promise<boolean> {
  if (!filePath || isUncOrNetworkPath(filePath)) return false
  return withTimeout(
    fsp
      .access(filePath)
      .then(() => true)
      .catch(() => false),
    timeoutMs,
    false
  )
}

function callKoffiAsync<T>(fn: any, ...args: unknown[]): Promise<T> {
  if (typeof fn?.async === 'function') {
    return new Promise<T>((resolve, reject) => {
      try {
        fn.async(...args, (err: unknown, res: T) => {
          if (err) reject(err)
          else resolve(res)
        })
      } catch (err) {
        reject(err)
      }
    })
  }
  try {
    return Promise.resolve(fn(...args) as T)
  } catch (err) {
    return Promise.reject(err)
  }
}

/**
 * 纯函数式的 Windows/macOS 风格 MRU 窗口排序器：
 * 1) 前台窗口始终排在首位（索引 0）
 * 2) 非最小化窗口排在最小化窗口之前
 * 3) 已记录的 MRU 索引升序排列（最近聚焦的在前）
 * 4) 未记录的窗口：非置顶窗口排在未聚焦的 WS_EX_TOPMOST 之前，其次按 EnumWindows Z 序排列
 */
export function sortWindowsByMru(
  windows: OsWindowInfo[],
  mruOrder: readonly string[],
  topmostHwnds?: ReadonlySet<string>
): OsWindowInfo[] {
  const mruMap = new Map<string, number>()
  for (let i = 0; i < mruOrder.length; i++) {
    mruMap.set(mruOrder[i], i)
  }
  const origIdx = new Map<string, number>()
  for (let i = 0; i < windows.length; i++) {
    origIdx.set(windows[i].hwnd, i)
  }

  return [...windows].sort((a, b) => {
    const af = a.isForeground ? 0 : 1
    const bf = b.isForeground ? 0 : 1
    if (af !== bf) return af - bf

    const amin = a.isMinimized ? 1 : 0
    const bmin = b.isMinimized ? 1 : 0
    if (amin !== bmin) return amin - bmin

    const am = mruMap.get(a.hwnd) ?? Number.POSITIVE_INFINITY
    const bm = mruMap.get(b.hwnd) ?? Number.POSITIVE_INFINITY
    if (am !== bm) return am - bm

    if (topmostHwnds) {
      const at = topmostHwnds.has(a.hwnd) ? 1 : 0
      const bt = topmostHwnds.has(b.hwnd) ? 1 : 0
      if (at !== bt) return at - bt
    }

    return (origIdx.get(a.hwnd) ?? 0) - (origIdx.get(b.hwnd) ?? 0)
  })
}

interface AppBarEntry {
  registeredHwnd: bigint
  heightDip: number
  rectPx: SimpleRect
  inEnforce: boolean
}

type DesktopFloorWin32 = {
  FindWindowW?: (cls: string | null, title: string | null) => number | bigint
  FindWindowExW?: (
    parent: number | bigint,
    after: number | bigint,
    cls: string | null,
    title: string | null
  ) => number | bigint
  GetWindow?: (hwnd: number | bigint, cmd: number) => number | bigint
  GetClassNameW?: (hwnd: number | bigint, buf: Uint16Array, maxCount: number) => number
  IsWindowVisible?: (hwnd: number | bigint) => boolean
  IsIconic?: (hwnd: number | bigint) => boolean
  GetWindowLongPtrW?: (hwnd: number | bigint, idx: number) => number | bigint
}

const SKIP_DESKTOP_ANCHOR_CLASSES = new Set([
  'WorkerW',
  'Progman',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'IME',
  'MSCTFIME UI',
  'tooltips_class32',
])

function readWin32ClassName(w32: DesktopFloorWin32, hwnd: bigint): string {
  if (!w32.GetClassNameW || hwnd === 0n) return ''
  try {
    const buf = new Uint16Array(128)
    const len = w32.GetClassNameW(hwnd, buf, buf.length)
    if (len <= 0) return ''
    return Buffer.from(buf.buffer, 0, len * 2).toString('utf16le')
  } catch {
    return ''
  }
}

function windowHasShellDefView(w32: DesktopFloorWin32, hwnd: bigint): boolean {
  if (!w32.FindWindowExW || hwnd === 0n) return false
  try {
    return BigInt(w32.FindWindowExW(hwnd, 0n, 'SHELLDLL_DefView', null)) !== 0n
  } catch {
    return false
  }
}

export function findDesktopFloorHwnd(
  w32: DesktopFloorWin32 | null | undefined,
  selfHwnd?: bigint,
  ownDesktopHwnds?: ReadonlySet<bigint>
): bigint {
  if (!w32?.FindWindowW || !w32?.GetWindow) return 0n
  try {
    const progman = BigInt(w32.FindWindowW('Progman', null))
    if (progman === 0n) return 0n
    let floor = progman
    let foundDefView = windowHasShellDefView(w32, progman)
    const visited = new Set<bigint>([progman])
    let cur = BigInt(w32.GetWindow(progman, GW_HWNDPREV))
    for (let i = 0; i < 32 && cur !== 0n && !visited.has(cur); i++) {
      visited.add(cur)
      const isOwn = (selfHwnd !== undefined && cur === selfHwnd) || Boolean(ownDesktopHwnds?.has(cur))
      if (!isOwn) {
        const cls = readWin32ClassName(w32, cur)
        if (cls === 'WorkerW' || cls === 'Progman') {
          const dv = windowHasShellDefView(w32, cur)
          const vis = Boolean(w32.IsWindowVisible?.(cur))
          if (dv || vis) {
            floor = cur
            if (dv) {
              foundDefView = true
              break
            }
          }
          cur = BigInt(w32.GetWindow(cur, GW_HWNDPREV))
          continue
        }
        if (foundDefView) break
        if (w32.IsWindowVisible?.(cur)) break
      }
      cur = BigInt(w32.GetWindow(cur, GW_HWNDPREV))
    }
    return floor
  } catch {
    return 0n
  }
}

export function isHwndAtSafeDesktopBottom(
  w32: DesktopFloorWin32 | null | undefined,
  myHwnd: bigint,
  floorHwnd: bigint,
  ownDesktopHwnds?: ReadonlySet<bigint>
): boolean {
  if (myHwnd === 0n || floorHwnd === 0n || !w32?.GetWindow) return false
  try {
    const visited = new Set<bigint>([myHwnd])
    let cur = BigInt(w32.GetWindow(myHwnd, GW_HWNDNEXT))
    for (let i = 0; i < 64 && cur !== 0n && !visited.has(cur); i++) {
      visited.add(cur)
      if (cur === floorHwnd) return true
      if (!ownDesktopHwnds?.has(cur)) {
        const vis = Boolean(w32.IsWindowVisible?.(cur))
        const min = Boolean(w32.IsIconic?.(cur))
        if (vis && !min) return false
      }
      cur = BigInt(w32.GetWindow(cur, GW_HWNDNEXT))
    }
    return false
  } catch {
    return false
  }
}

export function resolveSafeDesktopBottomInsertAfter(
  w32: DesktopFloorWin32 | null | undefined,
  myHwnd: bigint,
  floorHwnd: bigint
): bigint {
  if (floorHwnd === 0n || !w32?.GetWindow) return BigInt(HWND_BOTTOM)
  try {
    const visited = new Set<bigint>([floorHwnd])
    let cur = BigInt(w32.GetWindow(floorHwnd, GW_HWNDPREV))
    for (let i = 0; i < 128 && cur !== 0n && !visited.has(cur); i++) {
      visited.add(cur)
      if (cur !== myHwnd) {
        if (w32.GetWindowLongPtrW) {
          const ex = BigInt(w32.GetWindowLongPtrW(cur, GWL_EXSTYLE))
          if ((ex & BigInt(WS_EX_TOPMOST)) !== 0n) {
            return BigInt(HWND_TOP)
          }
        }
        const cls = readWin32ClassName(w32, cur)
        if (!SKIP_DESKTOP_ANCHOR_CLASSES.has(cls)) {
          return cur
        }
      }
      cur = BigInt(w32.GetWindow(cur, GW_HWNDPREV))
    }
    return BigInt(HWND_TOP)
  } catch {
    return BigInt(HWND_TOP)
  }
}

export function clampWindowPosLParamToBottom(
  lParam: Buffer | null | undefined,
  w32:
    | (Pick<Win32Bindings, 'koffi' | 'windowPosInsertAfterOffset' | 'windowPosFlagsOffset'> &
        Partial<Pick<Win32Bindings, 'windowPosHwndOffset'>> &
        DesktopFloorWin32)
    | null
    | undefined,
  options?: { preventActivate?: boolean; hwnd?: bigint; ownDesktopHwnds?: ReadonlySet<bigint> }
): boolean {
  if (!w32?.koffi || !Buffer.isBuffer(lParam) || lParam.length < 4) return false
  const insertAfterOffset = w32.windowPosInsertAfterOffset
  const flagsOffset = w32.windowPosFlagsOffset
  if (typeof insertAfterOffset !== 'number' || typeof flagsOffset !== 'number') return false
  try {
    const addr =
      lParam.length >= 8 ? lParam.readBigUInt64LE(0) : BigInt(lParam.readUInt32LE(0))
    if (addr === 0n) return false
    const flags = Number(w32.koffi.decode(addr, flagsOffset, 'uint32')) >>> 0
    const targetHwnd =
      options?.hwnd ??
      (typeof w32.windowPosHwndOffset === 'number'
        ? BigInt(w32.koffi.decode(addr, w32.windowPosHwndOffset, 'uintptr_t'))
        : 0n)
    let nextFlags = flags
    let mutated = false
    if ((flags & SWP_NOZORDER) === 0) {
      const floorHwnd = findDesktopFloorHwnd(w32, targetHwnd, options?.ownDesktopHwnds)
      if (
        floorHwnd !== 0n &&
        targetHwnd !== 0n &&
        isHwndAtSafeDesktopBottom(w32, targetHwnd, floorHwnd, options?.ownDesktopHwnds)
      ) {
        nextFlags = (nextFlags | SWP_NOZORDER) >>> 0
        mutated = true
      } else {
        const targetAfter =
          floorHwnd !== 0n
            ? resolveSafeDesktopBottomInsertAfter(w32, targetHwnd, floorHwnd)
            : BigInt(HWND_BOTTOM)
        const curInsertAfter = BigInt(w32.koffi.decode(addr, insertAfterOffset, 'intptr_t'))
        if (curInsertAfter !== targetAfter) {
          const encodedAfter =
            targetAfter === BigInt(HWND_BOTTOM)
              ? HWND_BOTTOM
              : targetAfter === BigInt(HWND_TOP)
                ? HWND_TOP
                : BigInt.asIntN(64, targetAfter)
          w32.koffi.encode(addr, insertAfterOffset, 'intptr_t', encodedAfter)
          mutated = true
        }
      }
    }
    if (options?.preventActivate && (nextFlags & SWP_NOACTIVATE) === 0) {
      nextFlags = (nextFlags | SWP_NOACTIVATE) >>> 0
      mutated = true
    }
    if (nextFlags !== flags) {
      w32.koffi.encode(addr, flagsOffset, 'uint32', nextFlags)
    }
    return mutated
  } catch {
    return false
  }
}

const IGNORED_TOPMOST_DRAWER_CLASSES = new Set([
  ...IGNORED_WINDOW_CLASSES,
  'TaskListThumbnailWnd',
  'tooltips_class32',
  'SysShadow',
  'IME',
  'MSCTFIME UI',
  'CEF-OSC-WIDGET',
])

export interface TopmostExternalWindowInfo {
  hwnd: string
  pid: number
  processName?: string
  windowClass: string
  title: string
  boundsPx: SimpleRect
  zIndex: number
  isToolWindow: boolean
  isAppWindow: boolean
  isLayered: boolean
  isNoActivate: boolean
  ownerHwnd: string
}

export interface TopmostBandScanResult {
  externalWindows: TopmostExternalWindowInfo[]
  shellZByHwnd: Map<string, number>
}

export class OSBridgeService extends Service {
  static readonly provide = 'osBridge'
  static readonly inject = ['gateway', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly electronDeps: ElectronOsDeps
  private readonly attachState: {
    status: DesktopAttachStatus
    originalParent: bigint | null
    originalParents: Map<bigint, bigint>
  } = {
    status: {
      supported: process.platform === 'win32' || process.platform === 'darwin',
      attached: false,
      mode: 'detached',
      message: '未挂载至系统壁纸层（独立窗口模式）',
    },
    originalParent: null,
    originalParents: new Map<bigint, bigint>(),
  }
  private readonly clipboardState: {
    timer: NodeJS.Timeout | null
    lastText: string
    lastSeq: number | null
  } = {
    timer: null,
    lastText: '',
    lastSeq: null,
  }
  private readonly appCache: { ts: number; apps: OsAppInfo[] } = { ts: 0, apps: [] }
  private readonly fileCache: { ts: number; files: OsFileInfo[] } = { ts: 0, files: [] }
  private readonly iconCache = new Map<string, string | null>()
  private readonly inFlightIcons = new Map<string, Promise<string | null>>()
  private readonly floatingProcesses = new Set<string>(DEFAULT_FLOATING_PROCESSES)
  private readonly showDesktopState: {
    active: boolean
    scope: ShowDesktopScope
    displayId: string | null
    minimizedHwnds: string[]
    prevForegroundHwnd: string | null
    savedMruOrder: string[] | null
    mruGuardUntil: number
    lastRestoredHwnds: string[]
  } = {
    active: false,
    scope: 'all',
    displayId: null,
    minimizedHwnds: [],
    prevForegroundHwnd: null,
    savedMruOrder: null,
    mruGuardUntil: 0,
    lastRestoredHwnds: [],
  }
  private readonly displaySnapshotState: { displays: DisplayMetrics[] } = { displays: [] }
  private readonly winDState: { enabled: boolean } = { enabled: true }
  private readonly winEState: { enabled: boolean } = { enabled: false }
  private readonly winSState: { enabled: boolean } = { enabled: true }
  private readonly winWState: { enabled: boolean } = { enabled: false }
  private readonly tilingWinState: { enabled: boolean } = { enabled: false }
  private readonly winArrowState: { enabled: boolean } = { enabled: false }
  private readonly mruState: { order: string[]; minimized: Set<string> } = {
    order: [],
    minimized: new Set(),
  }
  private readonly appBarState: { entries: Map<string, AppBarEntry> } = {
    entries: new Map<string, AppBarEntry>(),
  }
  private readonly taskbarState: {
    mode: TaskbarMode
    flagsRead: boolean
    prevAutoHideState: number
    autoHideChangedByUs: boolean
    taskbarHiddenByUs: boolean
    guardEvent: bigint
    lastDisplayBoundsPx: { left: number; top: number; right: number; bottom: number } | null
    lastTopReservedPx: number
    message: string
  } = {
    mode: 'native',
    flagsRead: false,
    prevAutoHideState: 0,
    autoHideChangedByUs: false,
    taskbarHiddenByUs: false,
    guardEvent: 0n,
    lastDisplayBoundsPx: null,
    lastTopReservedPx: 0,
    message: process.platform === 'win32' ? '使用 Windows 原生底栏' : '当前平台不支持 Windows 任务栏接管',
  }
  private readonly hookState: {
    proc: ChildProcessByStdio<Writable, Readable, null> | null
    binaryPath: string
    enabled: boolean
    ready: boolean
    stdoutBuf: string
    message: string
    onEvent: ((ev: AltTabHookEvent) => void) | null
  } = {
    proc: null,
    binaryPath: '',
    enabled: false,
    ready: false,
    stdoutBuf: '',
    message: process.platform === 'win32' ? 'Alt+Tab 接管未启动' : '当前平台暂不支持 Win32 WH_KEYBOARD_LL',
    onEvent: null,
  }
  private readonly externalEdgeDrawerHwnds = new Set<string>()
  private readonly managedDesktopHwnds = new Set<bigint>()
  private overlayClickCatcher: { overlayHwnd: string; keepHwnds: string[] } | null = null
  private trayOverflowFallbackRunning = false

  private setOwnWindowPos(
    w32: Win32Bindings,
    hwnd: bigint,
    insertAfter: number | bigint,
    x: number,
    y: number,
    w: number,
    h: number,
    flags: number
  ): boolean {
    if (typeof w32.SetWindowPos?.async === 'function') {
      w32.SetWindowPos.async(
        hwnd,
        insertAfter,
        x,
        y,
        w,
        h,
        flags | SWP_ASYNCWINDOWPOS,
        () => {
          // 跨线程异步提交至主线程消息队列，避免在 koffi 单栈上同步重入 Chromium WndProc / uxtheme.dll
        }
      )
      return true
    }
    return Boolean(w32.SetWindowPos(hwnd, insertAfter, x, y, w, h, flags))
  }
  private readonly windowSettleTimers = new Map<string, NodeJS.Timeout>()
  private readonly dwmFramePadCache = new Map<
    string,
    { ts: number; left: number; top: number; right: number; bottom: number }
  >()
  private readonly minSizeClampCache = new Map<
    string,
    { reqW: number; reqH: number; actualW: number; actualH: number }
  >()
  private readonly lastRequestedSizes = new Map<string, { reqW: number; reqH: number }>()
  private readonly pidExeCache = new Map<
    number,
    { ts: number; exePath: string | undefined; processName: string | undefined }
  >()
  private readonly monitorInfoCache = new Map<
    bigint,
    { ts: number; boundsPx: SimpleRect; deviceName: string }
  >()
  private fastWindowsCache: { ts: number; wins: OsWindowInfo[] } | null = null
  private readonly enumWindowsState: {
    cb: any
    w32: Win32Bindings | null
    activeFn: ((hwndRaw: number | bigint) => boolean) | null
  } = {
    cb: null,
    w32: null,
    activeFn: null,
  }

  constructor(ctx: Context, electronDeps: ElectronOsDeps = {}) {
    super(ctx, 'osBridge')
    this.ownerCtx = ctx
    this.electronDeps = electronDeps

    this.registerRpcs()
    this.startClipboardWatcher()

    ctx.effect(() => () => {
      if (this.clipboardState.timer) {
        clearInterval(this.clipboardState.timer)
        this.clipboardState.timer = null
      }
      this.clearWindowSettleTimer()
      this.dwmFramePadCache.clear()
      this.minSizeClampCache.clear()
      this.lastRequestedSizes.clear()
      this.pidExeCache.clear()
      this.monitorInfoCache.clear()
      this.fastWindowsCache = null
      if (this.enumWindowsState.cb && this.enumWindowsState.w32) {
        try {
          this.enumWindowsState.w32.koffi.unregister(this.enumWindowsState.cb)
        } catch {
          // 忽略注销失败
        }
        this.enumWindowsState.cb = null
        this.enumWindowsState.w32 = null
        this.enumWindowsState.activeFn = null
      }
      this.unregisterTopAppBar()
      this.restoreTaskbarOnExit()
      this.stopAltTabHook()
      this.closeTaskbarGuardEvent()
    }, 'os-bridge:cleanup')
  }

  private invalidateFastWindowsCache(): void {
    this.fastWindowsCache = null
  }

  private rememberIconCache(key: string, value: string | null): void {
    if (this.iconCache.has(key)) {
      this.iconCache.delete(key)
    } else if (this.iconCache.size >= ICON_CACHE_MAX) {
      const oldest = this.iconCache.keys().next().value
      if (oldest !== undefined) {
        this.iconCache.delete(oldest)
      }
    }
    this.iconCache.set(key, value)
  }

  private runEnumWindows(w32: Win32Bindings, fn: (hwndRaw: number | bigint) => boolean): void {
    if (!this.enumWindowsState.cb || this.enumWindowsState.w32 !== w32) {
      if (this.enumWindowsState.cb && this.enumWindowsState.w32) {
        try {
          this.enumWindowsState.w32.koffi.unregister(this.enumWindowsState.cb)
        } catch {
          // 忽略
        }
      }
      this.enumWindowsState.w32 = w32
      this.enumWindowsState.cb = w32.koffi.register(
        (hwndRaw: number | bigint) => {
          const active = this.enumWindowsState.activeFn
          return active ? active(hwndRaw) : false
        },
        w32.koffi.pointer(w32.EnumWindowsProto)
      )
    }

    if (this.enumWindowsState.activeFn !== null) {
      // 防御极罕见的重入调用
      const tempCb = w32.koffi.register(fn, w32.koffi.pointer(w32.EnumWindowsProto))
      try {
        w32.EnumWindows(tempCb, 0)
      } finally {
        w32.koffi.unregister(tempCb)
      }
      return
    }

    this.enumWindowsState.activeFn = fn
    try {
      w32.EnumWindows(this.enumWindowsState.cb, 0)
    } finally {
      this.enumWindowsState.activeFn = null
    }
  }

  signalLauncherReady(): boolean {
    const evName = process.env.SUPERAGENT_LAUNCHER_READY_EVENT
    if (!evName) return false
    delete process.env.SUPERAGENT_LAUNCHER_READY_EVENT
    const w32 = this.loadWin32()
    if (!w32?.CreateEventW || !w32.SetEvent || !w32.CloseHandle) return false
    let handle = 0n
    try {
      handle = BigInt(w32.CreateEventW(0n, true, false, evName))
      if (handle === 0n) return false
      return Boolean(w32.SetEvent(handle))
    } catch {
      return false
    } finally {
      if (handle !== 0n) {
        try {
          w32.CloseHandle(handle)
        } catch {
          // 忽略
        }
      }
    }
  }

  private clearWindowSettleTimer(hwndStr?: string): void {
    if (hwndStr !== undefined) {
      const timer = this.windowSettleTimers.get(hwndStr)
      if (timer) {
        clearTimeout(timer)
        this.windowSettleTimers.delete(hwndStr)
      }
      return
    }
    for (const timer of this.windowSettleTimers.values()) {
      clearTimeout(timer)
    }
    this.windowSettleTimers.clear()
  }

  private isTopmostWindow(w32: Win32Bindings, hwnd: bigint): boolean {
    try {
      const ex = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
      return (ex & BigInt(WS_EX_TOPMOST)) !== 0n
    } catch {
      return false
    }
  }

  private scheduleWindowSettle(hwndStr: string, targetRect: SimpleRect): void {
    this.clearWindowSettleTimer(hwndStr)
    const timer = setTimeout(() => {
      this.windowSettleTimers.delete(hwndStr)
      this.dwmFramePadCache.delete(hwndStr)
      const w32 = this.loadWin32ForMutation()
      if (!w32) return
      try {
        const hwnd = BigInt(hwndStr)
        if (
          !w32.IsWindow(hwnd) ||
          !w32.IsWindowVisible(hwnd) ||
          w32.IsIconic(hwnd) ||
          w32.IsZoomed(hwnd)
        ) {
          return
        }
        const rect = this.computeCompensatedRect(w32, hwnd, targetRect)
        w32.SetWindowPos(
          hwnd,
          0n,
          rect.x,
          rect.y,
          rect.w,
          rect.h,
          SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_FRAMECHANGED
        )
      } catch {
        // 忽略窗口已关闭或权限变更
      }
    }, 60)
    timer.unref?.()
    this.windowSettleTimers.set(hwndStr, timer)
  }

  private isRealWin32MutationBlocked(): boolean {
    if (this.ownerCtx.hostDeps.disableWin32Mutations) return true
    if (this.ownerCtx.hostDeps.allowWin32Mutations) return false
    return Boolean(process.env.VITEST || process.env.VITEST_WORKER_ID)
  }

  /**
   * 仅用于会修改宿主机真实窗口位置/状态、任务栏或 AppBar 的 Win32 写操作：
   * - 生产/开发 Electron 运行时正常返回真实 koffi Win32 绑定；
   * - 单测若替换 `loadWin32` 注入了内存 stub（`w32 !== cachedWin32State.bindings`），正常放行以便验证调用序列；
   * - Vitest 单测环境下默认硬拦截真实 `cachedWin32State.bindings` 写操作，杜绝跑测试时挪动开发者真实桌面窗口。
   */
  private loadWin32ForMutation(): Win32Bindings | null {
    if (
      this.isRealWin32MutationBlocked() &&
      this.loadWin32 === OSBridgeService.prototype.loadWin32
    ) {
      return null
    }
    const w32 = this.loadWin32()
    if (!w32) return null
    if (w32 === cachedWin32State.bindings && this.isRealWin32MutationBlocked()) {
      return null
    }
    return w32
  }

  private loadWin32(): Win32Bindings | null {
    return loadCachedWin32Bindings()
  }

  private readHwnd(win: Electron.BrowserWindow): bigint {
    const buf = win.getNativeWindowHandle()
    if (buf.length >= 8) return buf.readBigUInt64LE(0)
    return BigInt(buf.readUInt32LE(0))
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('os.scanApps', () => this.scanApplications())
    gw.expose('os.getAppIcons', (targets: string[]) => this.getAppIcons(targets))
    gw.expose('os.launchApp', (target: string) => {
      this.ownerCtx.hostDeps.clearOverlayReturnTarget?.()
      return this.launchApp(target)
    })
    gw.expose('os.openExternal', (url: string) => {
      this.ownerCtx.hostDeps.clearOverlayReturnTarget?.()
      return this.openExternal(url)
    })
    gw.expose('os.searchFiles', (query: string, limit?: number) => this.searchFiles(query, limit))
    gw.expose('os.openPath', (targetPath: string) => {
      this.ownerCtx.hostDeps.clearOverlayReturnTarget?.()
      return this.openPath(targetPath)
    })
    gw.expose('os.writeClipboard', (text: string) => this.writeClipboard(text))
    gw.expose('os.listWindows', () => this.listOpenWindows())
    gw.expose('os.listWindowsEnriched', () => this.listOpenWindowsEnriched())
    gw.expose(
      'os.listDisplays',
      () => this.ownerCtx.hostDeps.listDisplays?.() ?? [...this.displaySnapshotState.displays]
    )
    gw.expose('os.focusWindow', (hwnd: string) => {
      this.ownerCtx.hostDeps.clearOverlayReturnTarget?.()
      return this.focusWindow(hwnd)
    })
    gw.expose('os.closeWindow', (hwnd: string) => this.closeWindow(hwnd))
    gw.expose('os.moveWindow', (hwnd: string, rect: { x: number; y: number; w: number; h: number }) =>
      this.moveWindow(hwnd, rect)
    )
    gw.expose('os.getAltTabHookStatus', () => this.getAltTabHookStatus())
    gw.expose('os.setAltTabHookEnabled', (enabled: boolean) => this.setAltTabHookEnabled(Boolean(enabled)))
    gw.expose('os.getTaskbarStatus', () => this.getTaskbarStatus())
    gw.expose('os.listTrayItems', () =>
      this.listSystemTrayItems({
        ownTrayIconDataUrl: this.ownerCtx.hostDeps.getOwnTrayIconDataUrl?.(),
      })
    )
    gw.expose('os.invokeTrayItem', async (req: SystemTrayActionRequest) => {
      this.ownerCtx.hostDeps.closeTrayPopup?.()
      return this.invokeSystemTrayItem(req)
    })
    gw.expose('os.openTrayItemContextMenu', async (req: SystemTrayActionRequest) => {
      this.ownerCtx.hostDeps.closeTrayPopup?.()
      return this.openSystemTrayContextMenu(req)
    })
    gw.expose('os.toggleTrayOverflow', () => {
      if (this.ownerCtx.hostDeps.toggleTrayPopup) {
        return this.ownerCtx.hostDeps.toggleTrayPopup({ anchor: 'dock' })
      }
      return this.toggleTrayOverflow()
    })
    gw.expose('os.getShowDesktopState', () => this.getShowDesktopState())
    gw.expose('os.setWinDTakeoverEnabled', (enabled: boolean) => this.setWinDTakeoverEnabled(Boolean(enabled)))
    gw.expose('os.attachDesktop', () => {
      if (this.ownerCtx.hostDeps.setDesktopLayerMode) {
        return this.ownerCtx.hostDeps.setDesktopLayerMode('workerw')
      }
      const win = this.ownerCtx.hostDeps.getDesktopWindow?.()
      if (!win) return this.attachState.status
      const displays =
        this.ownerCtx.hostDeps.listDisplays?.() ?? this.displaySnapshotState.displays
      const primary = displays.find((d) => d.isPrimary) ?? displays[0]
      return this.attachToDesktop(win, primary?.boundsPx)
    })
    gw.expose('os.detachDesktop', () => {
      if (this.ownerCtx.hostDeps.setDesktopLayerMode) {
        return this.ownerCtx.hostDeps.setDesktopLayerMode('bottom-lock')
      }
      const win = this.ownerCtx.hostDeps.getDesktopWindow?.()
      if (!win) return this.attachState.status
      return this.detachFromDesktop(win)
    })
    gw.expose('os.getDesktopAttachStatus', () => this.getDesktopAttachStatus())
    gw.expose('clipboard.readText', () => this.readClipboard())
    gw.expose('clipboard.writeText', (text: string) => this.writeClipboard(text))
  }

  async pickDirectory(parentWindow?: Electron.BrowserWindow | null): Promise<string | null> {
    const dlg = this.electronDeps.dialog
    if (!dlg) return null
    try {
      const options: Electron.OpenDialogOptions = {
        title: '选择工作区目录',
        properties: ['openDirectory', 'createDirectory'],
      }
      const validParent =
        parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible()
          ? parentWindow
          : null
      const res = validParent
        ? await dlg.showOpenDialog(validParent, options)
        : await dlg.showOpenDialog(options)
      if (res.canceled || res.filePaths.length === 0) return null
      return res.filePaths[0] ?? null
    } catch {
      return null
    }
  }

  async pickFiles(
    parentWindow?: Electron.BrowserWindow | null,
    defaultPath?: string,
    opts?: {
      title?: string
      filters?: Array<{ name: string; extensions: string[] }>
    }
  ): Promise<string[]> {
    const dlg = this.electronDeps.dialog
    if (!dlg) return []
    try {
      const options: Electron.OpenDialogOptions = {
        title: opts?.title ?? '选择要引用的文件',
        ...(defaultPath ? { defaultPath } : {}),
        ...(opts?.filters && opts.filters.length > 0 ? { filters: opts.filters } : {}),
        properties: ['openFile', 'multiSelections'],
      }
      const validParent =
        parentWindow && !parentWindow.isDestroyed() && parentWindow.isVisible()
          ? parentWindow
          : null
      const res = validParent
        ? await dlg.showOpenDialog(validParent, options)
        : await dlg.showOpenDialog(options)
      if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
        return []
      }
      return res.filePaths
    } catch {
      return []
    }
  }

  registerHotkey(accelerator: string, handler: () => void): () => void {
    const gs = this.electronDeps.globalShortcut
    if (!gs) return () => undefined
    try {
      gs.register(accelerator, handler)
    } catch {
      return () => undefined
    }
    const disposer = this.ctx.effect(() => () => {
      try {
        gs.unregister(accelerator)
      } catch {
        // 忽略
      }
    }, `os-bridge.hotkey(${accelerator})`)
    return () => {
      void disposer()
    }
  }

  private readClipboardSequenceNumber(): number | null {
    const w32 = this.loadWin32()
    if (!w32?.GetClipboardSequenceNumber) return null
    try {
      return Number(w32.GetClipboardSequenceNumber())
    } catch {
      return null
    }
  }

  private startClipboardWatcher(): void {
    const cb = this.electronDeps.clipboard
    if (!cb) return
    this.clipboardState.lastSeq = this.readClipboardSequenceNumber()
    void Promise.resolve(cb.readText())
      .then((t) => {
        this.clipboardState.lastText = typeof t === 'string' ? t : ''
      })
      .catch(() => {
        this.clipboardState.lastText = ''
      })
    this.clipboardState.timer = setInterval(() => {
      const seq = this.readClipboardSequenceNumber()
      if (seq !== null && this.clipboardState.lastSeq !== null && seq === this.clipboardState.lastSeq) {
        return
      }
      this.clipboardState.lastSeq = seq
      void Promise.resolve(cb.readText())
        .then((text) => {
          if (typeof text === 'string' && text && text !== this.clipboardState.lastText) {
            this.clipboardState.lastText = text
            this.ownerCtx.gateway.publishBus('clipboard:changed', {
              text,
              length: text.length,
              ts: Date.now(),
            }, 'os-bridge')
          }
        })
        .catch(() => {
          // 忽略剪贴板锁竞争
        })
    }, 800)
    this.clipboardState.timer.unref?.()
  }

  async readClipboard(): Promise<string> {
    if (!this.electronDeps.clipboard) return this.clipboardState.lastText
    const text = await Promise.resolve(this.electronDeps.clipboard.readText())
    return typeof text === 'string' ? text : ''
  }

  writeClipboard(text: string): boolean {
    if (this.electronDeps.clipboard) {
      this.electronDeps.clipboard.writeText(text)
    }
    this.clipboardState.lastText = text
    this.clipboardState.lastSeq = this.readClipboardSequenceNumber()
    return true
  }

  getDesktopAttachStatus(): DesktopAttachStatus {
    return { ...this.attachState.status }
  }

  isWin32Loaded(): boolean {
    return Boolean(this.loadWin32())
  }

  setDisplaySnapshot(displays: readonly DisplayMetrics[]): void {
    this.monitorInfoCache.clear()
    this.invalidateFastWindowsCache()
    this.displaySnapshotState.displays = displays.map((d) => ({
      ...d,
      boundsDip: { ...d.boundsDip },
      workAreaDip: { ...d.workAreaDip },
      boundsPx: { ...d.boundsPx },
      workAreaPx: { ...d.workAreaPx },
    }))
  }

  listWin32Monitors(): Win32MonitorInfo[] {
    const w32 = this.loadWin32()
    if (!w32 || !w32.EnumDisplayMonitors || !w32.GetMonitorInfoW) return []
    const monitors: Win32MonitorInfo[] = []
    let cb: any = null
    try {
      cb = w32.koffi.register((hMonitorRaw: number | bigint) => {
        try {
          const hMonitor = BigInt(hMonitorRaw)
          const info = {
            cbSize: w32.monitorInfoExSize,
            rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 },
            rcWork: { left: 0, top: 0, right: 0, bottom: 0 },
            dwFlags: 0,
            szDevice: new Uint16Array(32),
          }
          if (!w32.GetMonitorInfoW(hMonitor, info)) return true
          const rc = info.rcMonitor
          const boundsPx: SimpleRect = {
            x: Number(rc.left),
            y: Number(rc.top),
            w: Math.max(0, Number(rc.right) - Number(rc.left)),
            h: Math.max(0, Number(rc.bottom) - Number(rc.top)),
          }
          if (boundsPx.w <= 0 || boundsPx.h <= 0) return true
          const wk = info.rcWork
          const workAreaPx: SimpleRect = {
            x: Number(wk.left),
            y: Number(wk.top),
            w: Math.max(0, Number(wk.right) - Number(wk.left)),
            h: Math.max(0, Number(wk.bottom) - Number(wk.top)),
          }
          let scaleFactor = 1
          if (w32.GetDpiForMonitor) {
            try {
              const dx = [0]
              const dy = [0]
              const hr = Number(w32.GetDpiForMonitor(hMonitor, MDT_EFFECTIVE_DPI, dx, dy))
              if (hr === 0 && dx[0] > 0) scaleFactor = dx[0] / 96
            } catch {
              // 保持 1.0 兜底值
            }
          }
          monitors.push({
            hmonitor: hMonitor.toString(),
            deviceName: decodeUtf16Array(info.szDevice),
            isPrimary: (Number(info.dwFlags) & MONITORINFOF_PRIMARY) !== 0,
            boundsPx,
            workAreaPx,
            scaleFactor,
          })
        } catch {
          // 忽略单个显示器探测错误
        }
        return true
      }, w32.koffi.pointer(w32.MonitorEnumProc))
      w32.EnumDisplayMonitors(0n, null, cb, 0n)
    } catch {
      // 平台/运行时限制应安全降级为空列表
    } finally {
      if (cb) {
        try {
          w32.koffi.unregister(cb)
        } catch {
          // 忽略注销失败
        }
      }
    }
    return monitors
  }

  getVirtualScreenBoundsPx(): SimpleRect | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const x = Number(w32.GetSystemMetrics(SM_XVIRTUALSCREEN))
      const y = Number(w32.GetSystemMetrics(SM_YVIRTUALSCREEN))
      const w = Number(w32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
      const h = Number(w32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
      if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null
      return {
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        w,
        h,
      }
    } catch {
      return null
    }
  }

  private readMonitorInfo(
    w32: Win32Bindings,
    hMonitor: bigint
  ): { boundsPx: SimpleRect; deviceName: string } | null {
    if (hMonitor === 0n || !w32.GetMonitorInfoW) return null
    const now = Date.now()
    const cached = this.monitorInfoCache.get(hMonitor)
    if (cached && now - cached.ts < 5000) {
      return { boundsPx: cached.boundsPx, deviceName: cached.deviceName }
    }
    try {
      const info = {
        cbSize: w32.monitorInfoExSize,
        rcMonitor: { left: 0, top: 0, right: 0, bottom: 0 },
        rcWork: { left: 0, top: 0, right: 0, bottom: 0 },
        dwFlags: 0,
        szDevice: new Uint16Array(32),
      }
      if (!w32.GetMonitorInfoW(hMonitor, info)) return null
      const rc = info.rcMonitor
      const boundsPx: SimpleRect = {
        x: Number(rc.left),
        y: Number(rc.top),
        w: Math.max(0, Number(rc.right) - Number(rc.left)),
        h: Math.max(0, Number(rc.bottom) - Number(rc.top)),
      }
      if (boundsPx.w <= 0 || boundsPx.h <= 0) return null
      const deviceName = decodeUtf16Array(info.szDevice)
      this.monitorInfoCache.set(hMonitor, { ts: now, boundsPx, deviceName })
      return { boundsPx, deviceName }
    } catch {
      return null
    }
  }

  private probeWindowMonitor(
    w32: Win32Bindings,
    hwnd: bigint,
    isMinimized: boolean,
    rect: SimpleRect
  ): {
    targetRect: SimpleRect
    monitorBoundsPx: SimpleRect | null
    deviceName: string
  } {
    let targetRect = rect
    let normalRect: SimpleRect | null = null
    if (isMinimized && w32.GetWindowPlacement) {
      try {
        const wp = {
          length: w32.windowPlacementSize,
          flags: 0,
          showCmd: 0,
          ptMinPosition: { x: 0, y: 0 },
          ptMaxPosition: { x: 0, y: 0 },
          rcNormalPosition: { left: 0, top: 0, right: 0, bottom: 0 },
        }
        if (w32.GetWindowPlacement(hwnd, wp)) {
          const rc = wp.rcNormalPosition
          const w = Number(rc.right) - Number(rc.left)
          const h = Number(rc.bottom) - Number(rc.top)
          if (w > 0 && h > 0) {
            normalRect = { x: Number(rc.left), y: Number(rc.top), w, h }
            targetRect = normalRect
          }
        }
      } catch {
        normalRect = null
      }
    }

    let hMonitor = 0n
    try {
      if (normalRect && w32.MonitorFromRect) {
        const rc = {
          left: normalRect.x,
          top: normalRect.y,
          right: normalRect.x + normalRect.w,
          bottom: normalRect.y + normalRect.h,
        }
        hMonitor = BigInt(w32.MonitorFromRect(rc, MONITOR_DEFAULTTONEAREST))
      }
    } catch {
      hMonitor = 0n
    }
    if (hMonitor === 0n && w32.MonitorFromWindow) {
      try {
        hMonitor = BigInt(w32.MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST))
      } catch {
        hMonitor = 0n
      }
    }
    if (hMonitor === 0n && normalRect && w32.MonitorFromRect) {
      try {
        const rc = {
          left: normalRect.x,
          top: normalRect.y,
          right: normalRect.x + normalRect.w,
          bottom: normalRect.y + normalRect.h,
        }
        hMonitor = BigInt(w32.MonitorFromRect(rc, MONITOR_DEFAULTTONEAREST))
      } catch {
        hMonitor = 0n
      }
    }

    const info = this.readMonitorInfo(w32, hMonitor)
    return {
      targetRect,
      monitorBoundsPx: info?.boundsPx ?? null,
      deviceName: info?.deviceName ?? '',
    }
  }

  private resolveWindowDisplayInfo(
    w32: Win32Bindings,
    hwnd: bigint,
    isMinimized: boolean,
    rect: SimpleRect
  ): { displayId?: string; monitorBoundsPx?: SimpleRect } {
    const probe = this.probeWindowMonitor(w32, hwnd, isMinimized, rect)
    const displays = this.displaySnapshotState.displays
    let matchedDisplay: DisplayMetrics | undefined
    if (displays.length > 0) {
      if (probe.deviceName) {
        const needle = probe.deviceName.toLowerCase()
        matchedDisplay = displays.find((d) => (d.deviceName ?? '').toLowerCase() === needle)
      }
      if (!matchedDisplay && probe.monitorBoundsPx) {
        const b = probe.monitorBoundsPx
        matchedDisplay = displays.find(
          (d) =>
            Math.abs(d.boundsPx.x - b.x) <= 2 &&
            Math.abs(d.boundsPx.y - b.y) <= 2 &&
            Math.abs(d.boundsPx.w - b.w) <= 2 &&
            Math.abs(d.boundsPx.h - b.h) <= 2
        )
      }
      if (!matchedDisplay) {
        matchedDisplay = findDisplayForRectPx(displays, probe.targetRect) ?? undefined
      }
    }
    return {
      displayId: matchedDisplay?.id,
      monitorBoundsPx: probe.monitorBoundsPx ?? matchedDisplay?.boundsPx,
    }
  }

  resolveWindowDisplayId(
    w32: Win32Bindings,
    hwnd: bigint,
    isMinimized: boolean,
    rect: SimpleRect
  ): string | undefined {
    return this.resolveWindowDisplayInfo(w32, hwnd, isMinimized, rect).displayId
  }

  attachToDesktop(win: Electron.BrowserWindow, boundsPx?: SimpleRect): DesktopAttachStatus {
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      win.setAlwaysOnTop(false)
      this.attachState.status = {
        supported: true,
        attached: true,
        mode: 'macos-desktop-level',
        message: '已切换至 macOS 跨空间桌面级窗口模式',
      }
      return this.getDesktopAttachStatus()
    }

    const w32 = this.loadWin32ForMutation()
    if (!w32) {
      this.attachState.status = {
        supported: false,
        attached: false,
        mode: 'fallback',
        message: `koffi Win32 桥不可用 (${cachedWin32State.error ?? 'unsupported'})，保持独立窗口模式`,
      }
      return this.getDesktopAttachStatus()
    }

    const progman = Number(w32.FindWindowW('Progman', null))
    if (!progman) {
      this.attachState.status = {
        supported: true,
        attached: false,
        mode: 'fallback',
        message: '未找到 Progman 桌面句柄，保持独立窗口模式',
      }
      return this.getDesktopAttachStatus()
    }

    // 触发 WorkerW 分离
    const outPtr = [0n]
    w32.SendMessageTimeoutW(progman, 0x052c, 0x0000000d, 1, SMTO_NORMAL, 1000, outPtr)

    let workerW = 0n
    let mode: DesktopAttachStatus['mode'] = 'workerw-sibling'

    // 经典 Win10 / Win11 23H2 模式：位于 SHELLDLL_DefView 后方的同级 WorkerW
    this.runEnumWindows(w32, (hwndRaw: number | bigint) => {
      const hwnd = Number(hwndRaw)
      const shellView = w32.FindWindowExW(hwnd, 0, 'SHELLDLL_DefView', null)
      if (shellView) {
        const nextWorker = w32.FindWindowExW(0, hwnd, 'WorkerW', null)
        if (nextWorker) {
          workerW = BigInt(nextWorker)
          return false
        }
      }
      return true
    })

    // Win11 24H2 兜底：WorkerW 可能是 Progman 的直接子窗口
    if (!workerW) {
      const childWorker = w32.FindWindowExW(progman, 0, 'WorkerW', null)
      if (childWorker) {
        workerW = BigInt(childWorker)
        mode = 'workerw-child'
      }
    }

    if (!workerW) {
      this.attachState.status = {
        supported: true,
        attached: false,
        mode: 'fallback',
        message: '未检测到可挂载的 WorkerW 层，保持独立置底窗口模式',
      }
      return this.getDesktopAttachStatus()
    }

    if (win.isFullScreen()) {
      win.setFullScreen(false)
    }
    const myHwnd = this.readHwnd(win)
    const prevParent = BigInt(w32.SetParent(myHwnd, workerW))
    this.attachState.originalParents.set(myHwnd, prevParent)
    this.attachState.originalParent = prevParent
    const resolvedBoundsPx =
      boundsPx ??
      (() => {
        const displays =
          this.ownerCtx.hostDeps.listDisplays?.() ?? this.displaySnapshotState.displays
        const primary = displays.find((d) => d.isPrimary) ?? displays[0]
        if (primary?.boundsPx) return primary.boundsPx
        const metrics = this.ownerCtx.hostDeps.getPrimaryDisplayMetrics?.()
        const sf = metrics?.scaleFactor && metrics.scaleFactor > 0 ? metrics.scaleFactor : 1
        const b = win.getBounds()
        return {
          x: Math.round(b.x * sf),
          y: Math.round(b.y * sf),
          w: Math.round(b.width * sf),
          h: Math.round(b.height * sf),
        }
      })()
    const virtualBounds = this.getVirtualScreenBoundsPx() ?? resolvedBoundsPx
    const localRect = toWorkerWLocalRectPx(resolvedBoundsPx, virtualBounds)
    this.setOwnWindowPos(
      w32,
      myHwnd,
      HWND_BOTTOM,
      localRect.x,
      localRect.y,
      localRect.w,
      localRect.h,
      SWP_NOACTIVATE
    )

    this.attachState.status = {
      supported: true,
      attached: true,
      mode,
      message: `已挂载至 Windows 桌面层 (${mode}, HWND=${workerW.toString(16)})`,
    }
    return this.getDesktopAttachStatus()
  }

  detachFromDesktop(win: Electron.BrowserWindow): DesktopAttachStatus {
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(false)
      let hwnd = 0n
      try {
        hwnd = this.readHwnd(win)
      } catch {
        hwnd = 0n
      }
      if (hwnd !== 0n) this.attachState.originalParents.delete(hwnd)
      if (this.attachState.originalParents.size === 0) {
        this.attachState.originalParent = null
        this.attachState.status = {
          supported: true,
          attached: false,
          mode: 'detached',
          message: '已脱离 macOS 桌面级模式',
        }
      }
      return this.getDesktopAttachStatus()
    }

    const w32 = this.loadWin32ForMutation()
    let hwnd = 0n
    try {
      hwnd = this.readHwnd(win)
    } catch {
      hwnd = 0n
    }
    if (hwnd !== 0n) {
      const hadParent = this.attachState.originalParents.has(hwnd)
      const original = this.attachState.originalParents.get(hwnd)
      if (w32 && (hadParent || this.attachState.status.attached)) {
        try {
          w32.SetParent(hwnd, hadParent ? (original ?? 0n) : 0n)
        } catch {
          // 忽略
        }
      }
      this.attachState.originalParents.delete(hwnd)
      this.managedDesktopHwnds.delete(hwnd)
    }
    if (this.attachState.originalParents.size === 0) {
      this.attachState.originalParent = null
      this.attachState.status = {
        supported: Boolean(w32),
        attached: false,
        mode: 'detached',
        message: '已脱离系统壁纸层，恢复独立窗口模式',
      }
    }
    return this.getDesktopAttachStatus()
  }

  private getProcessExeInfo(
    w32: Win32Bindings,
    pid: number
  ): { exePath: string | undefined; processName: string | undefined } {
    if (!pid) return { exePath: undefined, processName: undefined }
    const now = Date.now()
    const cached = this.pidExeCache.get(pid)
    if (cached && now - cached.ts < 60_000) {
      return { exePath: cached.exePath, processName: cached.processName }
    }
    let hProc = 0n
    let exePath: string | undefined
    try {
      hProc = BigInt(w32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
      if (hProc) {
        const pathBuf = new Uint16Array(512)
        const lenPtr = [pathBuf.length]
        if (w32.QueryFullProcessImageNameW(hProc, 0, pathBuf, lenPtr)) {
          const len = lenPtr[0]
          if (len > 0) {
            exePath = Buffer.from(pathBuf.buffer, 0, len * 2).toString('utf16le')
          }
        }
      }
    } catch {
      exePath = undefined
    } finally {
      if (hProc) {
        try {
          w32.CloseHandle(hProc)
        } catch {
          // 忽略
        }
      }
    }
    const processName = exePath ? path.basename(exePath, path.extname(exePath)) : undefined
    if (this.pidExeCache.size >= 512) {
      const oldest = this.pidExeCache.keys().next().value
      if (oldest !== undefined) this.pidExeCache.delete(oldest)
    }
    this.pidExeCache.set(pid, { ts: now, exePath, processName })
    return { exePath, processName }
  }

  private getProcessExePath(w32: Win32Bindings, pid: number): string | undefined {
    return this.getProcessExeInfo(w32, pid).exePath
  }

  isAppBarSupported(): boolean {
    const w32 = this.loadWin32()
    return Boolean(w32?.SHAppBarMessage && w32.appBarDataSize > 0)
  }

  /**
   * 将顶栏注册为 Windows Shell AppBar（`SHAppBarMessage`），从顶部收缩操作系统 workArea，
   * 使最大化和普通窗口位于顶栏下方，避免标题栏与按钮被遮挡。支持每个显示器一个 AppBar。
   */
  registerTopAppBar(
    win: Electron.BrowserWindow,
    displayBounds: SimpleRect,
    scaleFactor: number,
    heightDip: number,
    options?: { displayId?: string; boundsPx?: SimpleRect }
  ): { ok: boolean; dipBounds: SimpleRect } {
    const displayId = options?.displayId ?? 'primary'
    const fallbackDip: SimpleRect = {
      x: displayBounds.x,
      y: displayBounds.y,
      w: displayBounds.w,
      h: heightDip,
    }
    const w32 = this.loadWin32ForMutation()
    if (!w32?.SHAppBarMessage || win.isDestroyed()) {
      return { ok: false, dipBounds: fallbackDip }
    }

    const sf = scaleFactor > 0 ? scaleFactor : 1
    let leftPx: number
    let topPx: number
    let rightPx: number
    let bottomPx: number
    if (options?.boundsPx) {
      leftPx = options.boundsPx.x
      topPx = options.boundsPx.y
      rightPx = options.boundsPx.x + options.boundsPx.w
      bottomPx = options.boundsPx.y + options.boundsPx.h
    } else {
      leftPx = Math.round(displayBounds.x * sf)
      topPx = Math.round(displayBounds.y * sf)
      rightPx = Math.round((displayBounds.x + displayBounds.w) * sf)
      bottomPx = Math.round((displayBounds.y + displayBounds.h) * sf)
    }
    const heightPx = Math.round(heightDip * sf)
    const hwnd = this.readHwnd(win)

    this.taskbarState.lastDisplayBoundsPx = { left: leftPx, top: topPx, right: rightPx, bottom: bottomPx }
    this.taskbarState.lastTopReservedPx = heightPx

    const existingForDisplay = this.appBarState.entries.get(displayId)
    if (existingForDisplay && existingForDisplay.registeredHwnd !== hwnd) {
      this.unregisterTopAppBar(displayId)
    }
    const current = this.appBarState.entries.get(displayId)
    if (current?.inEnforce) {
      return { ok: false, dipBounds: fallbackDip }
    }

    const alreadyRegistered = current?.registeredHwnd === hwnd
    const entry: AppBarEntry = current ?? {
      registeredHwnd: hwnd,
      heightDip,
      rectPx: {
        x: leftPx,
        y: topPx,
        w: Math.max(320, rightPx - leftPx),
        h: Math.max(16, heightPx),
      },
      inEnforce: false,
    }
    entry.registeredHwnd = hwnd
    entry.heightDip = heightDip
    entry.inEnforce = true
    this.appBarState.entries.set(displayId, entry)

    const abd = {
      cbSize: w32.appBarDataSize,
      hWnd: hwnd,
      uCallbackMessage: WM_USER_APPBAR,
      uEdge: ABE_TOP,
      rc: {
        left: leftPx,
        top: topPx,
        right: rightPx,
        bottom: topPx + heightPx,
      },
      lParam: 0n,
    }

    try {
      if (!alreadyRegistered) {
        w32.SHAppBarMessage(ABM_NEW, abd)
      }
      this.sendHookCmd(`appbar-track ${hwnd.toString()}`)
      w32.SHAppBarMessage(ABM_QUERYPOS, abd)
      abd.rc.left = leftPx
      abd.rc.right = rightPx
      abd.rc.bottom = abd.rc.top + heightPx
      w32.SHAppBarMessage(ABM_SETPOS, abd)

      const barW = Math.max(320, abd.rc.right - abd.rc.left)
      const barH = Math.max(16, abd.rc.bottom - abd.rc.top)
      entry.rectPx = { x: abd.rc.left, y: abd.rc.top, w: barW, h: barH }

      // 通过原始 Win32 SetWindowPos 定位，绕过 Electron/Chromium setBounds 的 workArea 裁剪限制
      this.setOwnWindowPos(
        w32,
        hwnd,
        HWND_TOPMOST,
        abd.rc.left,
        abd.rc.top,
        barW,
        barH,
        SWP_NOACTIVATE
      )

      const dipBounds: SimpleRect = {
        x: Math.round(abd.rc.left / sf),
        y: Math.round(abd.rc.top / sf),
        w: Math.max(320, Math.round(barW / sf)),
        h: heightDip,
      }
      return { ok: true, dipBounds }
    } catch {
      return { ok: false, dipBounds: fallbackDip }
    } finally {
      entry.inEnforce = false
    }
  }

  /**
   * 每当 Chromium 试图将 AppBar 裁剪到预留 workArea 内边距下方时，
   * 重新强制设置其精确的物理屏幕矩形。
   */
  enforceTopAppBarBounds(
    win: Electron.BrowserWindow,
    displayId?: string,
    options?: { forceTopmost?: boolean }
  ): boolean {
    let entry: AppBarEntry | undefined
    if (displayId !== undefined) {
      entry = this.appBarState.entries.get(displayId)
    } else {
      let hwnd = 0n
      try {
        hwnd = this.readHwnd(win)
      } catch {
        hwnd = 0n
      }
      for (const candidate of this.appBarState.entries.values()) {
        if (candidate.registeredHwnd === hwnd) {
          entry = candidate
          break
        }
      }
      if (!entry) entry = this.appBarState.entries.get('primary')
    }
    if (!entry || entry.registeredHwnd === 0n || entry.inEnforce || win.isDestroyed()) {
      return false
    }
    const rect = entry.rectPx
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    entry.inEnforce = true
    try {
      const hwnd = this.readHwnd(win)
      if (!options?.forceTopmost) {
        const cur = { left: 0, top: 0, right: 0, bottom: 0 }
        if (w32.GetWindowRect(hwnd, cur)) {
          const curW = cur.right - cur.left
          const curH = cur.bottom - cur.top
          if (cur.left === rect.x && cur.top === rect.y && curW === rect.w && curH === rect.h) {
            return true
          }
        }
      }
      this.setOwnWindowPos(w32, hwnd, HWND_TOPMOST, rect.x, rect.y, rect.w, rect.h, SWP_NOACTIVATE)
      return true
    } catch {
      return false
    } finally {
      entry.inEnforce = false
    }
  }

  getPhysicalWindowRect(win: Electron.BrowserWindow): SimpleRect | null {
    if (win.isDestroyed()) return null
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const hwnd = this.readHwnd(win)
      const cur = { left: 0, top: 0, right: 0, bottom: 0 }
      if (!w32.GetWindowRect(hwnd, cur)) return null
      return {
        x: cur.left,
        y: cur.top,
        w: cur.right - cur.left,
        h: cur.bottom - cur.top,
      }
    } catch {
      return null
    }
  }

  unregisterTopAppBar(displayId?: string): boolean {
    if (displayId === undefined) return this.unregisterAllTopAppBars()
    const entry = this.appBarState.entries.get(displayId)
    if (!entry) return false
    const hwnd = entry.registeredHwnd
    this.appBarState.entries.delete(displayId)
    if (hwnd !== 0n) {
      this.sendHookCmd(`appbar-untrack ${hwnd.toString()}`)
    }
    if (this.appBarState.entries.size === 0) {
      this.sendHookCmd('appbar-clear')
    }
    if (hwnd === 0n) return false
    const w32 = this.loadWin32ForMutation()
    if (!w32?.SHAppBarMessage) return false
    try {
      w32.SHAppBarMessage(ABM_REMOVE, {
        cbSize: w32.appBarDataSize,
        hWnd: hwnd,
        uCallbackMessage: 0,
        uEdge: ABE_TOP,
        rc: { left: 0, top: 0, right: 0, bottom: 0 },
        lParam: 0n,
      })
      return true
    } catch {
      return false
    }
  }

  unregisterAllTopAppBars(): boolean {
    if (this.appBarState.entries.size === 0) return false
    const w32 = this.loadWin32ForMutation()
    const hwnds = [...this.appBarState.entries.values()]
      .map((e) => e.registeredHwnd)
      .filter((h) => h !== 0n)
    this.appBarState.entries.clear()
    this.sendHookCmd('appbar-clear')
    if (!w32?.SHAppBarMessage) return false
    try {
      for (const hwnd of hwnds) {
        w32.SHAppBarMessage(ABM_REMOVE, {
          cbSize: w32.appBarDataSize,
          hWnd: hwnd,
          uCallbackMessage: 0,
          uEdge: ABE_TOP,
          rc: { left: 0, top: 0, right: 0, bottom: 0 },
          lParam: 0n,
        })
      }
      return true
    } catch {
      return false
    }
  }

  getRegisteredAppBarCount(): number {
    return this.appBarState.entries.size
  }

  private getPrimaryTaskbarHwnd(w32: Win32Bindings): bigint {
    try {
      return BigInt(w32.FindWindowW('Shell_TrayWnd', null))
    } catch {
      return 0n
    }
  }

  private getTaskbarHwnds(w32: Win32Bindings): bigint[] {
    const out: bigint[] = []
    const seen = new Set<bigint>()
    const primary = this.getPrimaryTaskbarHwnd(w32)
    if (primary !== 0n) {
      seen.add(primary)
      out.push(primary)
    }
    try {
      let prev = 0n
      for (let i = 0; i < 16; i++) {
        const next = BigInt(w32.FindWindowExW(0n, prev, 'Shell_SecondaryTrayWnd', null))
        if (next === 0n || seen.has(next)) break
        seen.add(next)
        out.push(next)
        prev = next
      }
    } catch {
      // 忽略副屏任务栏探测错误
    }
    return out
  }

  private setTaskbarGuardEvent(w32: Win32Bindings | null, armed: boolean): void {
    if (!w32?.CreateEventW || !w32.SetEvent || !w32.ResetEvent) return
    if (this.taskbarState.guardEvent === 0n) {
      if (!armed) return
      try {
        const name = `Local\\SuperagentTaskbarGuard_${process.pid}`
        const handle = BigInt(w32.CreateEventW(0n, true, true, name))
        if (handle === 0n) return
        this.taskbarState.guardEvent = handle
      } catch {
        return
      }
    }
    try {
      if (armed) {
        w32.SetEvent(this.taskbarState.guardEvent)
      } else {
        w32.ResetEvent(this.taskbarState.guardEvent)
      }
    } catch {
      // 忽略事件对象状态更新错误
    }
  }

  private closeTaskbarGuardEvent(): void {
    if (this.taskbarState.guardEvent === 0n) return
    const handle = this.taskbarState.guardEvent
    this.taskbarState.guardEvent = 0n
    const w32 = this.loadWin32ForMutation()
    if (!w32) return
    try {
      w32.ResetEvent?.(handle)
    } catch {
      // 忽略
    }
    try {
      w32.CloseHandle?.(handle)
    } catch {
      // 忽略
    }
  }

  private getTaskbarJournalPath(): string | null {
    const dir = this.ownerCtx.hostDeps.userdataDir
    return dir ? path.join(dir, '.taskbar-takeover.json') : null
  }

  private readPersistedTaskbarTakeover(): {
    prevAutoHideState: number
    autoHideChangedByUs: boolean
    taskbarHiddenByUs: boolean
  } | null {
    const filePath = this.getTaskbarJournalPath()
    if (!filePath || !fs.existsSync(filePath)) return null
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>
      const autoHideChangedByUs = parsed.autoHideChangedByUs === true
      const taskbarHiddenByUs = parsed.taskbarHiddenByUs === true
      if (
        typeof parsed.prevAutoHideState === 'number' &&
        Number.isFinite(parsed.prevAutoHideState) &&
        (autoHideChangedByUs || taskbarHiddenByUs)
      ) {
        return {
          prevAutoHideState: parsed.prevAutoHideState,
          autoHideChangedByUs,
          taskbarHiddenByUs,
        }
      }
    } catch {
      // 忽略损坏的接管日志
    }
    return null
  }

  private persistTaskbarTakeover(
    prevAutoHideState: number,
    autoHideChangedByUs: boolean,
    taskbarHiddenByUs: boolean
  ): void {
    const filePath = this.getTaskbarJournalPath()
    if (!filePath) return
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          prevAutoHideState,
          autoHideChangedByUs,
          taskbarHiddenByUs,
          pid: process.pid,
          ts: Date.now(),
        }),
        'utf8'
      )
    } catch {
      // 忽略日志写入错误
    }
  }

  private clearPersistedTaskbarTakeover(): void {
    const filePath = this.getTaskbarJournalPath()
    if (!filePath) return
    try {
      fs.rmSync(filePath, { force: true })
    } catch {
      // 忽略日志清理错误
    }
  }

  private adoptPersistedTaskbarTakeover(): boolean {
    const saved = this.readPersistedTaskbarTakeover()
    if (!saved) return false
    this.taskbarState.prevAutoHideState = saved.prevAutoHideState
    if (saved.autoHideChangedByUs) {
      this.taskbarState.autoHideChangedByUs = true
    }
    if (saved.taskbarHiddenByUs) {
      this.taskbarState.taskbarHiddenByUs = true
    }
    this.taskbarState.flagsRead = true
    return true
  }

  private getSystemTaskbarAutoHideState(w32: Win32Bindings): number | null {
    if (!w32.SHAppBarMessage) return null
    const primaryTray = this.getPrimaryTaskbarHwnd(w32)
    if (primaryTray === 0n) return null
    try {
      const state = Number(
        w32.SHAppBarMessage(ABM_GETSTATE, {
          cbSize: w32.appBarDataSize,
          hWnd: primaryTray,
          uCallbackMessage: 0,
          uEdge: 0,
          rc: { left: 0, top: 0, right: 0, bottom: 0 },
          lParam: 0n,
        })
      )
      return Number.isFinite(state) && state >= 0 ? state : null
    } catch {
      return null
    }
  }

  private ensurePreTakeoverAutoHideRead(): void {
    if (this.taskbarState.flagsRead) return
    if (this.adoptPersistedTaskbarTakeover()) return
    const w32 = this.loadWin32()
    if (!w32) return
    const state = this.getSystemTaskbarAutoHideState(w32)
    if (state !== null) {
      this.taskbarState.prevAutoHideState = state
    }
    this.taskbarState.flagsRead = true
  }

  getActiveWindowsMutations(): {
    appBarRegistered: boolean
    taskbarHiddenByUs: boolean
    autoHideChangedByUs: boolean
  } {
    return {
      appBarRegistered: this.appBarState.entries.size > 0,
      taskbarHiddenByUs: this.taskbarState.taskbarHiddenByUs,
      autoHideChangedByUs: this.taskbarState.autoHideChangedByUs,
    }
  }

  private setSystemTaskbarAutoHideState(w32: Win32Bindings, stateFlags: number): boolean {
    if (!w32.SHAppBarMessage) return false
    const primaryTray = this.getPrimaryTaskbarHwnd(w32)
    if (primaryTray === 0n) return false
    const currentState = this.getSystemTaskbarAutoHideState(w32)
    if (currentState !== null && (currentState & ABS_AUTOHIDE) === (stateFlags & ABS_AUTOHIDE)) {
      return true
    }
    try {
      w32.SHAppBarMessage(ABM_SETSTATE, {
        cbSize: w32.appBarDataSize,
        hWnd: primaryTray,
        uCallbackMessage: 0,
        uEdge: 0,
        rc: { left: 0, top: 0, right: 0, bottom: 0 },
        lParam: BigInt(stateFlags),
      })
      return true
    } catch {
      return false
    }
  }

  /**
   * 沉浸模式下仅执行 `SW_HIDE` 重藏主/副屏任务栏（绝不下发 `ABM_SETSTATE`），
   * 供息屏唤醒、DisplayPort 重连或副屏任务栏重建时使用。
   */
  rehideTaskbarsIfImmersive(): boolean {
    if (this.taskbarState.mode !== 'immersive' || !this.taskbarState.taskbarHiddenByUs) {
      return false
    }
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    this.setTaskbarGuardEvent(w32, true)
    const trays = this.getTaskbarHwnds(w32)
    for (const hwnd of trays) {
      try {
        w32.ShowWindow(hwnd, SW_HIDE)
      } catch {
        // 忽略
      }
    }
    return true
  }

  private syncTaskbarHookTracking(): void {
    const proc = this.hookState.proc
    if (!proc || !proc.stdin || proc.stdin.destroyed) return
    const prevState = this.taskbarState.prevAutoHideState >>> 0
    const changedFlag = this.taskbarState.autoHideChangedByUs ? 1 : 0
    if (this.taskbarState.mode === 'immersive' && this.taskbarState.taskbarHiddenByUs) {
      this.sendHookCmd(`taskbar-hide ${prevState} ${changedFlag}`)
    } else if (this.taskbarState.mode === 'autohide') {
      this.sendHookCmd(`taskbar-autohide ${prevState} ${changedFlag}`)
    } else {
      this.sendHookCmd('taskbar-restore')
    }
  }

  getOriginalTaskbarAutoHide(): boolean {
    return (this.taskbarState.prevAutoHideState & ABS_AUTOHIDE) !== 0
  }

  isPrimaryTaskbarVisible(): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    const primaryTray = this.getPrimaryTaskbarHwnd(w32)
    if (primaryTray === 0n) return false
    try {
      return Boolean(w32.IsWindowVisible(primaryTray))
    } catch {
      return false
    }
  }

  isSystemTaskbarAutoHide(): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    const state = this.getSystemTaskbarAutoHideState(w32)
    return state !== null && (state & ABS_AUTOHIDE) !== 0
  }

  getSystemWorkAreaPx(): SimpleRect | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const wa = { left: 0, top: 0, right: 0, bottom: 0 }
      if (!w32.SystemParametersInfoWGetRect(SPI_GETWORKAREA, 0, wa, 0)) return null
      return { x: wa.left, y: wa.top, w: wa.right - wa.left, h: wa.bottom - wa.top }
    } catch {
      return null
    }
  }

  getTaskbarStatus(): TaskbarStatus {
    return {
      supported: process.platform === 'win32' && Boolean(this.loadWin32()),
      mode: this.taskbarState.mode,
      taskbarHidden: this.taskbarState.taskbarHiddenByUs,
      autoHideActive:
        this.taskbarState.mode === 'autohide' ||
        (process.platform === 'win32' && this.isSystemTaskbarAutoHide()),
      message: this.taskbarState.message,
    }
  }

  private broadcastTaskbarStatus(): void {
    this.ownerCtx.gateway.broadcast('os:taskbar-status', this.getTaskbarStatus())
  }

  applyTaskbarMode(
    mode: TaskbarMode,
    displayBounds?: SimpleRect,
    scaleFactor?: number,
    topReservedDip = 40
  ): TaskbarStatus {
    const w32 = this.loadWin32ForMutation()
    if (!w32) {
      this.taskbarState.mode = mode
      this.taskbarState.taskbarHiddenByUs = false
      this.taskbarState.message = '当前平台不支持 Windows 任务栏接管'
      this.broadcastTaskbarStatus()
      return this.getTaskbarStatus()
    }

    if (displayBounds) {
      const sf = scaleFactor && scaleFactor > 0 ? scaleFactor : 1
      this.taskbarState.lastDisplayBoundsPx = {
        left: Math.round(displayBounds.x * sf),
        top: Math.round(displayBounds.y * sf),
        right: Math.round((displayBounds.x + displayBounds.w) * sf),
        bottom: Math.round((displayBounds.y + displayBounds.h) * sf),
      }
      this.taskbarState.lastTopReservedPx = Math.round(topReservedDip * sf)
    }

    const trays = this.getTaskbarHwnds(w32)
    const hookReady = Boolean(this.hookState.proc && this.hookState.ready)

    if (mode === 'immersive') {
      this.ensurePreTakeoverAutoHideRead()
      // 仅在 superagent 修改前 ABS_AUTOHIDE 为关闭状态时才改动它
      if ((this.taskbarState.prevAutoHideState & ABS_AUTOHIDE) === 0) {
        const ok = this.setSystemTaskbarAutoHideState(
          w32,
          this.taskbarState.prevAutoHideState | ABS_AUTOHIDE
        )
        if (ok || this.taskbarState.autoHideChangedByUs) {
          this.taskbarState.autoHideChangedByUs = true
        }
      }
      this.setTaskbarGuardEvent(w32, true)
      for (const hwnd of trays) {
        try {
          w32.ShowWindow(hwnd, SW_HIDE)
        } catch {
          // 忽略
        }
      }
      this.taskbarState.mode = 'immersive'
      this.taskbarState.taskbarHiddenByUs = true
      this.persistTaskbarTakeover(
        this.taskbarState.prevAutoHideState,
        this.taskbarState.autoHideChangedByUs,
        true
      )
      this.syncTaskbarHookTracking()
      this.taskbarState.message = '方案2 · 已沉浸隐藏 Windows 底栏（退出或崩溃时自动撤销改动）'
    } else if (mode === 'autohide') {
      this.ensurePreTakeoverAutoHideRead()
      // 先同步拉低命名事件守卫，彻底阻止 sa-key-hook.exe 在 SW_SHOW 期间异步重藏任务栏
      this.setTaskbarGuardEvent(w32, false)
      let ok = true
      if ((this.taskbarState.prevAutoHideState & ABS_AUTOHIDE) === 0) {
        ok = this.setSystemTaskbarAutoHideState(w32, this.taskbarState.prevAutoHideState | ABS_AUTOHIDE)
        if (ok || this.taskbarState.autoHideChangedByUs) {
          this.taskbarState.autoHideChangedByUs = true
        }
      }
      const wasHiddenByUs = this.taskbarState.taskbarHiddenByUs
      this.taskbarState.mode = 'autohide'
      this.taskbarState.taskbarHiddenByUs = false
      if (hookReady) {
        this.syncTaskbarHookTracking()
      }
      if (wasHiddenByUs) {
        for (const hwnd of trays) {
          try {
            w32.SetWindowRgn?.(hwnd, 0n, true)
          } catch {
            // 忽略
          }
          try {
            w32.ShowWindow(hwnd, SW_SHOW)
          } catch {
            // 忽略
          }
        }
      }
      if (this.taskbarState.autoHideChangedByUs) {
        this.persistTaskbarTakeover(this.taskbarState.prevAutoHideState, true, false)
      } else {
        this.clearPersistedTaskbarTakeover()
      }
      this.taskbarState.message = ok
        ? '方案1 · Windows 底栏已设为自动隐藏（鼠标移到底部可唤出）'
        : '方案1 · 已显示 Windows 底栏，但设置自动隐藏失败'
    } else {
      if (!this.taskbarState.flagsRead) {
        this.adoptPersistedTaskbarTakeover()
      }
      const wasHiddenByUs = this.taskbarState.taskbarHiddenByUs
      const didChangeAutoHide = this.taskbarState.autoHideChangedByUs
      const prevAutoHideState = this.taskbarState.prevAutoHideState
      this.taskbarState.mode = 'native'
      this.taskbarState.taskbarHiddenByUs = false
      // 先同步拉低命名事件守卫，确保后续任何 ShowWindow(SW_SHOW) 都不会被钩子进程异步隐藏
      this.setTaskbarGuardEvent(w32, false)
      if (hookReady) {
        this.syncTaskbarHookTracking()
      }
      if (wasHiddenByUs) {
        for (const hwnd of trays) {
          try {
            w32.SetWindowRgn?.(hwnd, 0n, true)
          } catch {
            // 忽略
          }
          try {
            w32.ShowWindow(hwnd, SW_SHOW)
          } catch {
            // 忽略
          }
        }
      }
      let autoHideRestored = !didChangeAutoHide
      if (didChangeAutoHide) {
        autoHideRestored = this.setSystemTaskbarAutoHideState(w32, prevAutoHideState)
      }
      if (wasHiddenByUs && hookReady) {
        for (const hwnd of trays) {
          try {
            w32.SetWindowRgn?.(hwnd, 0n, true)
          } catch {
            // 忽略
          }
          try {
            w32.ShowWindow(hwnd, SW_SHOW)
          } catch {
            // 忽略
          }
        }
      }
      if (!didChangeAutoHide || autoHideRestored) {
        this.clearPersistedTaskbarTakeover()
      }
      this.taskbarState.autoHideChangedByUs = false
      this.taskbarState.flagsRead = false
      this.taskbarState.message = '已恢复 Windows 原生底栏'
    }

    this.broadcastTaskbarStatus()
    return this.getTaskbarStatus()
  }

  restoreTaskbarOnExit(): boolean {
    if (!this.taskbarState.flagsRead) {
      this.adoptPersistedTaskbarTakeover()
    }
    const w32 = this.loadWin32ForMutation()
    // 无论当前是否有待恢复状态，先同步拉低命名事件守卫，防止钩子进程在退出瞬间异步隐藏任务栏
    this.setTaskbarGuardEvent(w32, false)
    const hookReady = Boolean(this.hookState.proc && this.hookState.ready)
    const wasHidden = this.taskbarState.taskbarHiddenByUs
    const didChangeAutoHide = this.taskbarState.autoHideChangedByUs
    const prevAutoHideState = this.taskbarState.prevAutoHideState
    const hasMutation = wasHidden || didChangeAutoHide
    if (!hasMutation) {
      if (hookReady) {
        this.sendHookCmd('taskbar-restore')
      }
      return false
    }

    if (hookReady) {
      // 管道通知 sa-key-hook.exe 清理内部状态；真正零竞态守卫已由上方 ResetEvent 同步完成
      this.sendHookCmd('taskbar-restore')
    }
    let autoHideRestored = !didChangeAutoHide
    if (w32) {
      const trays = wasHidden ? this.getTaskbarHwnds(w32) : []
      if (wasHidden) {
        for (const hwnd of trays) {
          try {
            w32.SetWindowRgn?.(hwnd, 0n, true)
          } catch {
            // 忽略
          }
          try {
            w32.ShowWindow(hwnd, SW_SHOW)
          } catch {
            // 忽略
          }
        }
      }
      if (didChangeAutoHide) {
        autoHideRestored = this.setSystemTaskbarAutoHideState(w32, prevAutoHideState)
      }
      if (wasHidden && hookReady) {
        for (const hwnd of trays) {
          try {
            w32.SetWindowRgn?.(hwnd, 0n, true)
          } catch {
            // 忽略
          }
          try {
            w32.ShowWindow(hwnd, SW_SHOW)
          } catch {
            // 忽略
          }
        }
      }
    }

    if ((!didChangeAutoHide || autoHideRestored) && (!wasHidden || w32 !== null)) {
      this.clearPersistedTaskbarTakeover()
    }
    this.taskbarState.autoHideChangedByUs = false
    this.taskbarState.taskbarHiddenByUs = false
    this.taskbarState.flagsRead = false
    this.taskbarState.mode = 'native'
    this.taskbarState.message = '已恢复 Windows 原生底栏'
    this.broadcastTaskbarStatus()
    return true
  }

  toggleTrayOverflow(): {
    ok: boolean
    supported: boolean
    via?: 'native-hook' | 'win32-classic' | 'powershell-uia'
    message?: string
  } {
    if (process.platform !== 'win32') {
      return {
        ok: false,
        supported: false,
        message: '仅 Windows 支持隐藏托盘展开',
      }
    }
    if (this.hookState.proc && this.hookState.ready) {
      try {
        if (this.ownerCtx) {
          this.loadWin32ForMutation()?.AllowSetForegroundWindow?.(ASFW_ANY)
        }
      } catch {
        // 忽略前台许可传递失败
      }
      this.sendHookCmd('tray-overflow-toggle')
      return { ok: true, supported: true, via: 'native-hook' }
    }
    const w32 = this.loadWin32ForMutation()
    if (w32) {
      try {
        const tray = BigInt(w32.FindWindowW('Shell_TrayWnd', null))
        if (tray !== 0n) {
          const bridge = BigInt(
            w32.FindWindowExW(
              tray,
              0n,
              'Windows.UI.Composition.DesktopWindowContentBridge',
              null
            )
          )
          if (bridge === 0n) {
            const trayNotify = BigInt(w32.FindWindowExW(tray, 0n, 'TrayNotifyWnd', null))
            if (trayNotify !== 0n) {
              const btn = BigInt(w32.FindWindowExW(trayNotify, 0n, 'Button', null))
              if (btn !== 0n) {
                w32.PostMessageW(btn, 0x00f5, 0n, 0n)
                return { ok: true, supported: true, via: 'win32-classic' }
              }
            }
          }
        }
      } catch {
        // 回退至 PowerShell UIA
      }
    }
    if (this.trayOverflowFallbackRunning) {
      return { ok: true, supported: true, via: 'powershell-uia' }
    }
    this.trayOverflowFallbackRunning = true
    const psScript = [
      'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes',
      [
        "Add-Type -TypeDefinition @'",
        'using System;',
        'using System.Runtime.InteropServices;',
        'public class _SaTray {',
        '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);',
        '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowEx(IntPtr p, IntPtr a, string c, string t);',
        '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);',
        '  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);',
        '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
        '  [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int p);',
        '}',
        "'@",
      ].join('\n'),
      '$tray=[_SaTray]::FindWindow("Shell_TrayWnd",[NullString]::Value)',
      '$bridge=if($tray -ne [IntPtr]::Zero){[_SaTray]::FindWindowEx($tray,[IntPtr]::Zero,"Windows.UI.Composition.DesktopWindowContentBridge",[NullString]::Value)}else{[IntPtr]::Zero}',
      '$ov=[_SaTray]::FindWindow("TopLevelWindowForOverflowXamlIsland",[NullString]::Value)',
      'if($bridge -eq [IntPtr]::Zero){exit 0}',
      '$root=[System.Windows.Automation.AutomationElement]::FromHandle($bridge)',
      '$w=[System.Windows.Automation.TreeWalker]::RawViewWalker',
      '$s=New-Object System.Collections.Stack;$s.Push($root);$n=0;$hit=$null',
      'while($s.Count -gt 0 -and $n -lt 512){$e=$s.Pop();$n++;if($e.Current.AutomationId -eq "SystemTrayIcon"){$m=$false;if($e.Current.ClassName -eq "SystemTray.NormalButton"){$c=$w.GetFirstChild($e);while($null -ne $c){$cn=$c.Current.Name;if($cn -and $cn.Length -le 4){foreach($ch in $cn.ToCharArray()){$u=[int]$ch;if($u -in 0xE971,0xE972,0xE70E,0xE70D){$m=$true;break}}};if($m){break};$c=$w.GetNextSibling($c)}};if(-not $m -and ($e.Current.Name -match "显示隐藏的图标|Show hidden icons|Notification Chevron")){$m=$true};if($m){$hit=$e;break}};$c=$w.GetFirstChild($e);while($null -ne $c){$s.Push($c);$c=$w.GetNextSibling($c)}}',
      'if($null -ne $hit){$p=$null;if($hit.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern,[ref]$p)){$p.Invoke()};if(-not ($ov -ne [IntPtr]::Zero -and [_SaTray]::IsWindowVisible($ov))){for($i=0;$i -lt 5;$i++){Start-Sleep -Milliseconds 50;$ov2=[_SaTray]::FindWindow("TopLevelWindowForOverflowXamlIsland",[NullString]::Value);if($ov2 -ne [IntPtr]::Zero -and [_SaTray]::IsWindowVisible($ov2)){[_SaTray]::AllowSetForegroundWindow(-1)|Out-Null;[_SaTray]::SetForegroundWindow($ov2)|Out-Null;break}}}}elseif($ov -ne [IntPtr]::Zero -and [_SaTray]::IsWindowVisible($ov)){[_SaTray]::ShowWindowAsync($ov,0)|Out-Null}',
    ].join('; ')
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
        { stdio: 'ignore', detached: true, windowsHide: true }
      )
      const clearFlag = () => {
        this.trayOverflowFallbackRunning = false
      }
      child.once('exit', clearFlag)
      child.once('error', clearFlag)
      child.unref?.()
    } catch {
      this.trayOverflowFallbackRunning = false
      return {
        ok: false,
        supported: true,
        via: 'powershell-uia',
        message: '无法启动 PowerShell 回退脚本',
      }
    }
    return { ok: true, supported: true, via: 'powershell-uia' }
  }

  private resolveTrayBridgePath(): string | null {
    const repoRoot = this.ownerCtx?.hostDeps?.repoRoot
    if (!repoRoot) return null
    const candidate = resolveUnpackedPath(path.join(repoRoot, 'out', 'native', 'sa-tray-bridge.exe'))
    return fs.existsSync(candidate) ? candidate : null
  }

  private runTrayBridgeJson<T extends { ok: boolean; error?: string }>(
    args: string[],
    timeoutMs = 4000
  ): Promise<T> {
    if (process.platform !== 'win32') {
      return Promise.resolve({ ok: false, error: 'unsupported_platform' } as T)
    }
    const exePath = this.resolveTrayBridgePath()
    if (!exePath) {
      return Promise.resolve({ ok: false, error: 'tray_bridge_missing' } as T)
    }
    return new Promise<T>((resolve) => {
      execFile(
        exePath,
        args,
        {
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          encoding: 'utf8',
        },
        (err, stdout) => {
          const text = String(stdout ?? '').trim()
          if (text) {
            try {
              resolve(JSON.parse(text) as T)
              return
            } catch {
              // 解析失败则回退错误对象
            }
          }
          resolve({
            ok: false,
            error: err ? err.message : 'tray_bridge_empty_output',
          } as T)
        }
      )
    })
  }

  async listSystemTrayItems(opts?: {
    ownTrayIconDataUrl?: string
  }): Promise<SystemTrayListResult> {
    if (process.platform !== 'win32') {
      return { ok: false, supported: false, items: [], error: 'unsupported_platform' }
    }
    const payload = await this.runTrayBridgeJson<RawTrayBridgePayload>(['list'], 5000)
    if (!payload.ok) {
      return {
        ok: false,
        supported: payload.error !== 'tray_bridge_missing',
        items: [],
        error: payload.error ?? 'list_failed',
      }
    }
    return {
      ok: true,
      supported: true,
      items: matchAndNormalizeTrayItems(payload, opts),
    }
  }

  async invokeSystemTrayItem(
    req: SystemTrayActionRequest
  ): Promise<{ ok: boolean; error?: string }> {
    if (req.isSelf) {
      const ok = Boolean(this.ownerCtx?.hostDeps?.popUpOwnTrayMenu?.())
      return ok ? { ok: true } : { ok: false, error: 'self_tray_unavailable' }
    }
    try {
      if (this.ownerCtx) {
        this.loadWin32ForMutation()?.AllowSetForegroundWindow?.(ASFW_ANY)
      }
    } catch {
      // 忽略前台许可传递失败
    }
    const res = await this.runTrayBridgeJson<{ ok: boolean; error?: string }>(
      ['invoke', req.source, String(req.index), req.name ?? ''],
      4000
    )
    return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'invoke_failed' }
  }

  async openSystemTrayContextMenu(
    req: SystemTrayActionRequest
  ): Promise<{ ok: boolean; error?: string }> {
    if (req.isSelf) {
      const ok = Boolean(this.ownerCtx?.hostDeps?.popUpOwnTrayMenu?.())
      return ok ? { ok: true } : { ok: false, error: 'self_tray_unavailable' }
    }
    try {
      if (this.ownerCtx) {
        this.loadWin32ForMutation()?.AllowSetForegroundWindow?.(ASFW_ANY)
      }
    } catch {
      // 忽略前台许可传递失败
    }
    const res = await this.runTrayBridgeJson<{ ok: boolean; error?: string }>(
      ['context-menu', req.source, String(req.index), req.name ?? ''],
      4000
    )
    return res.ok ? { ok: true } : { ok: false, error: res.error ?? 'context_menu_failed' }
  }

  getShowDesktopState(): ShowDesktopState {
    return {
      active: this.showDesktopState.active,
      minimizedCount: this.showDesktopState.minimizedHwnds.length,
    }
  }

  getShowDesktopTransition(): {
    active: boolean
    minimizedHwnds: string[]
    restoredHwnds: string[]
    scope: ShowDesktopScope
    displayId?: string
  } {
    const scope = this.showDesktopState.scope
    const displayId = this.showDesktopState.displayId ?? undefined
    const base: {
      active: boolean
      minimizedHwnds: string[]
      restoredHwnds: string[]
      scope: ShowDesktopScope
      displayId?: string
    } = {
      active: this.showDesktopState.active,
      minimizedHwnds: [...this.showDesktopState.minimizedHwnds],
      restoredHwnds: [...this.showDesktopState.lastRestoredHwnds],
      scope,
    }
    if (scope !== 'active-monitor') {
      Object.defineProperty(base, 'scope', {
        value: scope,
        enumerable: false,
        configurable: true,
        writable: true,
      })
      if (displayId === undefined) {
        delete (base as { displayId?: string }).displayId
      } else {
        Object.defineProperty(base, 'displayId', {
          value: displayId,
          enumerable: false,
          configurable: true,
          writable: true,
        })
      }
    } else if (displayId !== undefined) {
      base.displayId = displayId
    } else {
      delete (base as { displayId?: string }).displayId
    }
    return base
  }

  getMruOrder(): string[] {
    return [...this.mruState.order]
  }

  private isWindowAlive(w32: Win32Bindings, hwndStr: string): boolean {
    try {
      return Boolean(w32.IsWindow(BigInt(hwndStr)))
    } catch {
      return false
    }
  }

  toggleShowSuperagentDesktop(options?: {
    scope?: ShowDesktopScope
    activeDisplayId?: string
    excludeDisplayIds?: readonly string[]
    excludeHwnds?: readonly string[]
  }): ShowDesktopState {
    const w32 = this.loadWin32ForMutation()
    const scope: ShowDesktopScope = options?.scope ?? 'all'
    const activeDisplayId =
      scope === 'active-monitor' ? (options?.activeDisplayId ?? null) : null
    const excluded =
      options?.excludeDisplayIds && options.excludeDisplayIds.length > 0
        ? new Set(options.excludeDisplayIds)
        : null
    const excludedHwnds =
      options?.excludeHwnds && options.excludeHwnds.length > 0
        ? new Set(options.excludeHwnds)
        : null
    this.showDesktopState.scope = scope
    this.showDesktopState.displayId = activeDisplayId
    const openWindows = this.listOpenWindows()
    const scopedWindows = openWindows.filter((w) => {
      if (excludedHwnds && excludedHwnds.has(w.hwnd)) return false
      if (excluded && w.displayId && excluded.has(w.displayId)) return false
      if (scope === 'active-monitor' && activeDisplayId) {
        return w.displayId === activeDisplayId
      }
      return true
    })
    const plan = planShowDesktopToggle(scopedWindows, this.showDesktopState.minimizedHwnds)
    if (plan.action === 'minimize') {
      const visibleSet = new Set(plan.hwnds)
      this.showDesktopState.savedMruOrder = [
        ...plan.hwnds,
        ...this.mruState.order.filter((h) => !visibleSet.has(h)),
      ].slice(0, 64)
      this.showDesktopState.mruGuardUntil = Date.now() + 1500
      this.showDesktopState.minimizedHwnds = plan.hwnds
      this.showDesktopState.prevForegroundHwnd = plan.prevForegroundHwnd ?? null
      this.showDesktopState.lastRestoredHwnds = []
      this.showDesktopState.active = true
      if (w32) {
        for (const hwndStr of plan.hwnds) {
          try {
            w32.ShowWindowAsync(BigInt(hwndStr), SW_SHOWMINNOACTIVE)
          } catch {
            // 忽略受 UIPI 保护的窗口
          }
        }
      }
    } else if (plan.action === 'restore') {
      const prevFg = this.showDesktopState.prevForegroundHwnd
      const restoredHwnds = [...plan.hwnds]
      const savedMru = this.showDesktopState.savedMruOrder
      if (savedMru) {
        const alive = savedMru.filter((h) => !w32 || this.isWindowAlive(w32, h))
        const seen = new Set(alive)
        const extras = this.mruState.order.filter((h) => !seen.has(h))
        this.mruState.order = [...alive, ...extras].slice(0, 64)
      }
      for (const h of restoredHwnds) {
        this.mruState.minimized.delete(h)
      }
      this.showDesktopState.lastRestoredHwnds = restoredHwnds
      this.showDesktopState.mruGuardUntil = Date.now() + 800
      this.showDesktopState.minimizedHwnds = []
      this.showDesktopState.prevForegroundHwnd = null
      this.showDesktopState.savedMruOrder = null
      this.showDesktopState.active = false
      if (w32) {
        for (const hwndStr of restoredHwnds) {
          try {
            const hwnd = BigInt(hwndStr)
            if (w32.IsWindow(hwnd) && w32.IsIconic(hwnd)) {
              w32.ShowWindowAsync(hwnd, SW_RESTORE)
            }
          } catch {
            // 忽略
          }
        }
      }
      if (prevFg && w32) {
        try {
          if (w32.IsWindow(BigInt(prevFg))) {
            this.focusWindow(prevFg)
          }
        } catch {
          // 忽略
        }
      }
    } else {
      this.showDesktopState.lastRestoredHwnds = []
      this.showDesktopState.active = true
    }
    const next = this.getShowDesktopState()
    this.ownerCtx.gateway.broadcast('os:show-desktop-changed', next)
    return next
  }

  async setWinDTakeoverEnabled(enabled: boolean): Promise<boolean> {
    this.winDState.enabled = enabled
    this.sendHookCmd(enabled ? 'wind-resume' : 'wind-pause')
    const cfg = this.ownerCtx.get('configPatch')
    if (cfg) {
      await cfg.applyPatch((p) => {
        p.winDTakeover = enabled
        return p
      }).catch(() => undefined)
    }
    return enabled
  }

  /**
   * 将所有可视上边缘位于顶部 AppBar 后方的非最小化、非最大化受管窗口平滑下移至 `topPx`（物理像素）以下。
   * 最大化窗口会由 Windows Shell 在 `ABM_SETPOS` 时自动调整位置。
   */
  nudgeOverlappingWindowsBelow(topPx: number, displayId?: string): number {
    const w32 = this.loadWin32ForMutation()
    if (!w32) return 0
    const wins = this.listOpenWindows()
    let moved = 0
    for (const win of wins) {
      if (win.windowRole !== 'managed' || win.isMinimized || win.isMaximized || win.isSuperagent) continue
      if (displayId && win.displayId !== displayId) continue
      const hwnd = BigInt(win.hwnd)
      try {
        const winRect = { left: 0, top: 0, right: 0, bottom: 0 }
        if (!w32.GetWindowRect(hwnd, winRect)) continue
        let visualTop = winRect.top
        let topPad = 0
        if (w32.DwmGetWindowAttributeRect) {
          const frameRect = { left: 0, top: 0, right: 0, bottom: 0 }
          if (w32.DwmGetWindowAttributeRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, frameRect, 16) === 0) {
            visualTop = frameRect.top
            topPad = Math.max(0, Math.min(24, frameRect.top - winRect.top))
          }
        }
        if (visualTop < topPx) {
          w32.SetWindowPos(hwnd, 0n, winRect.left, Math.round(topPx - topPad), 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE)
          moved += 1
        }
      } catch {
        // 忽略受 UIPI 保护的窗口
      }
    }
    return moved
  }

  getWindowHandleString(win: Electron.BrowserWindow | null): string | null {
    if (!win || win.isDestroyed()) return null
    try {
      return this.readHwnd(win).toString()
    } catch {
      return null
    }
  }

  setFloatingProcesses(names: string[]): void {
    this.floatingProcesses.clear()
    for (const d of DEFAULT_FLOATING_PROCESSES) this.floatingProcesses.add(d)
    for (const n of names) {
      if (n && n.trim()) this.floatingProcesses.add(n.trim().toLowerCase())
    }
  }

  /**
   * 将 superagent 桌面画布固定在所有原生应用窗口之下，但严格高于系统桌面底层
   * （`WorkerW`/`SHELLDLL_DefView` 或 `Progman`），避免 `HWND_BOTTOM` 把画布压到原生桌面后方引发闪烁。
   */
  pinWindowToBottom(
    win: Electron.BrowserWindow,
    displayBounds?: SimpleRect,
    scaleFactor?: number,
    boundsPx?: SimpleRect
  ): DesktopAttachStatus {
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
      win.setAlwaysOnTop(false)
      this.attachState.status = {
        supported: true,
        attached: true,
        mode: 'bottom-lock',
        message: '已锁定至 macOS 底层桌面模式',
      }
      return this.getDesktopAttachStatus()
    }

    const w32 = this.loadWin32ForMutation()
    if (!w32) {
      this.attachState.status = {
        supported: false,
        attached: false,
        mode: 'fallback',
        message: `koffi Win32 桥不可用 (${cachedWin32State.error ?? 'unsupported'})`,
      }
      return this.getDesktopAttachStatus()
    }

    const myHwnd = this.readHwnd(win)
    if (myHwnd !== 0n) {
      this.managedDesktopHwnds.add(myHwnd)
      for (const h of [...this.managedDesktopHwnds]) {
        if (h !== myHwnd && w32.IsWindow && !w32.IsWindow(h)) {
          this.managedDesktopHwnds.delete(h)
        }
      }
    }
    if (this.attachState.status.mode === 'workerw-sibling' || this.attachState.status.mode === 'workerw-child') {
      try {
        w32.SetParent(myHwnd, 0n)
        this.attachState.originalParents.delete(myHwnd)
      } catch {
        // 忽略
      }
    }
    if (win.isFullScreen()) {
      win.setFullScreen(false)
    }

    const floorHwnd = findDesktopFloorHwnd(w32, myHwnd, this.managedDesktopHwnds)
    const alreadySafe =
      floorHwnd !== 0n &&
      isHwndAtSafeDesktopBottom(w32, myHwnd, floorHwnd, this.managedDesktopHwnds)
    const rawInsertAfter = alreadySafe
      ? 0n
      : resolveSafeDesktopBottomInsertAfter(w32, myHwnd, floorHwnd)
    const insertAfter =
      rawInsertAfter === BigInt(HWND_BOTTOM)
        ? BigInt(HWND_BOTTOM)
        : rawInsertAfter === BigInt(HWND_TOP)
          ? BigInt(HWND_TOP)
          : BigInt.asIntN(64, rawInsertAfter)

    if (boundsPx) {
      const leftPx = boundsPx.x
      const topPx = boundsPx.y
      const widthPx = boundsPx.w
      const heightPx = boundsPx.h
      const cur = { left: 0, top: 0, right: 0, bottom: 0 }
      const matches =
        w32.GetWindowRect(myHwnd, cur) &&
        cur.left === leftPx &&
        cur.top === topPx &&
        cur.right - cur.left === widthPx &&
        cur.bottom - cur.top === heightPx
      if (matches) {
        if (!alreadySafe) {
          this.setOwnWindowPos(w32, myHwnd, insertAfter, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
        }
      } else if (alreadySafe) {
        this.setOwnWindowPos(w32, myHwnd, 0n, leftPx, topPx, widthPx, heightPx, SWP_NOZORDER | SWP_NOACTIVATE)
      } else {
        this.setOwnWindowPos(w32, myHwnd, insertAfter, leftPx, topPx, widthPx, heightPx, SWP_NOACTIVATE)
      }
    } else if (displayBounds) {
      const sf = scaleFactor && scaleFactor > 0 ? scaleFactor : 1
      const leftPx = Math.round(displayBounds.x * sf)
      const topPx = Math.round(displayBounds.y * sf)
      const widthPx = Math.round(displayBounds.w * sf)
      const heightPx = Math.round(displayBounds.h * sf)
      const cur = { left: 0, top: 0, right: 0, bottom: 0 }
      const matches =
        w32.GetWindowRect(myHwnd, cur) &&
        cur.left === leftPx &&
        cur.top === topPx &&
        cur.right - cur.left === widthPx &&
        cur.bottom - cur.top === heightPx
      if (matches) {
        // 矩形已匹配且已在安全底层时跳过 SetWindowPos，避免多余的 WM_MOVE/WM_SIZE 或闪烁
        if (!alreadySafe) {
          this.setOwnWindowPos(w32, myHwnd, insertAfter, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
        }
      } else if (alreadySafe) {
        this.setOwnWindowPos(w32, myHwnd, 0n, leftPx, topPx, widthPx, heightPx, SWP_NOZORDER | SWP_NOACTIVATE)
      } else {
        // 原始 Win32 SetWindowPos 绕过 Chromium workArea 裁剪限制，使桌面画布保持紧贴 y=0
        this.setOwnWindowPos(w32, myHwnd, insertAfter, leftPx, topPx, widthPx, heightPx, SWP_NOACTIVATE)
      }
    } else if (!alreadySafe) {
      this.setOwnWindowPos(w32, myHwnd, insertAfter, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
    }
    this.attachState.status = {
      supported: true,
      attached: true,
      mode: 'bottom-lock',
      message: '已锁定至桌面底层 (高于 WorkerW/Progman)，所有应用浮于其上',
    }
    return this.getDesktopAttachStatus()
  }

  clampWindowPosToBottom(
    lParam: Buffer | null | undefined,
    options?: { preventActivate?: boolean; hwnd?: bigint }
  ): boolean {
    if (process.platform !== 'win32') return false
    const w32 = this.loadWin32ForMutation()
    return clampWindowPosLParamToBottom(lParam, w32, {
      preventActivate: options?.preventActivate,
      hwnd: options?.hwnd,
      ownDesktopHwnds: this.managedDesktopHwnds,
    })
  }

  setWindowNoActivate(win: Electron.BrowserWindow, noActivate: boolean): boolean {
    if (process.platform !== 'win32') return false
    const w32 = this.loadWin32ForMutation()
    if (!w32?.GetWindowLongPtrW || !w32?.SetWindowLongPtrW) return false
    try {
      const hwnd = this.readHwnd(win)
      if (hwnd === 0n) return false
      const curEx = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
      const flag = BigInt(WS_EX_NOACTIVATE)
      const hasFlag = (curEx & flag) !== 0n
      if (hasFlag === noActivate) return true
      const rawNext = noActivate ? curEx | flag : curEx & ~flag
      const signedNext = BigInt.asIntN(64, rawNext)
      w32.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, signedNext)
      return true
    } catch {
      return false
    }
  }

  setExternalEdgeDrawerHwnds(hwnds: ReadonlySet<string>): void {
    let changed = hwnds.size !== this.externalEdgeDrawerHwnds.size
    if (!changed) {
      for (const h of hwnds) {
        if (!this.externalEdgeDrawerHwnds.has(h)) {
          changed = true
          break
        }
      }
    }
    if (!changed) return
    this.externalEdgeDrawerHwnds.clear()
    for (const h of hwnds) {
      if (h && h !== '0') this.externalEdgeDrawerHwnds.add(h)
    }
    this.invalidateFastWindowsCache()
  }

  isExternalEdgeDrawerHwnd(hwnd: string): boolean {
    return this.externalEdgeDrawerHwnds.has(hwnd)
  }

  private classifyWindow(
    w32: Win32Bindings,
    pid: number | undefined,
    processName: string | undefined,
    windowClass: string,
    style: bigint,
    exStyle: bigint,
    owner: bigint,
    isMinimized: boolean,
    rect: SimpleRect,
    monitorBoundsPx?: SimpleRect,
    hwndStr?: string
  ): 'managed' | 'floating' | 'ignored' {
    if (pid === process.pid) return 'ignored'
    if (IGNORED_WINDOW_CLASSES.has(windowClass)) return 'ignored'

    const hasCaption = (style & BigInt(WS_CAPTION)) === BigInt(WS_CAPTION)
    const hasThickFrame = (style & BigInt(WS_THICKFRAME)) !== 0n
    const hasMaxBox = (style & BigInt(WS_MAXIMIZEBOX)) !== 0n
    const isAppWindow = (exStyle & BigInt(WS_EX_APPWINDOW)) !== 0n
    const isTopmost = (exStyle & BigInt(WS_EX_TOPMOST)) !== 0n

    if (hwndStr && this.externalEdgeDrawerHwnds.has(hwndStr)) return 'floating'

    if (!isMinimized && isTopmost && monitorBoundsPx) {
      const topRetracted =
        rect.y < monitorBoundsPx.y - 32 &&
        rect.y + rect.h > monitorBoundsPx.y &&
        rect.y + rect.h <= monitorBoundsPx.y + Math.round(monitorBoundsPx.h * 0.25)
      const leftRetracted =
        rect.x < monitorBoundsPx.x - 32 &&
        rect.x + rect.w > monitorBoundsPx.x &&
        rect.x + rect.w <= monitorBoundsPx.x + Math.round(monitorBoundsPx.w * 0.25)
      const rightRetracted =
        rect.x + rect.w > monitorBoundsPx.x + monitorBoundsPx.w + 32 &&
        rect.x < monitorBoundsPx.x + monitorBoundsPx.w &&
        rect.x >= monitorBoundsPx.x + monitorBoundsPx.w - Math.round(monitorBoundsPx.w * 0.25)
      if (topRetracted || leftRetracted || rightRetracted) return 'floating'
    }

    if (!isMinimized) {
      const screenW = monitorBoundsPx?.w || Number(w32.GetSystemMetrics(0)) || 1920
      const screenH = monitorBoundsPx?.h || Number(w32.GetSystemMetrics(1)) || 1080
      if (rect.w >= screenW && rect.h >= screenH && !hasCaption && !hasThickFrame) {
        return 'ignored' // 独占/无边框全屏游戏或演示窗口
      }
    }

    if (windowClass === '#32770') return 'floating' // Win32 对话框
    if (owner !== 0n && !isAppWindow) return 'floating'
    if (!hasThickFrame || !hasMaxBox) return 'floating'
    if (processName && this.floatingProcesses.has(processName.toLowerCase())) return 'floating'

    return 'managed'
  }

  private computeCompensatedRect(w32: Win32Bindings, hwnd: bigint, target: SimpleRect): SimpleRect {
    if (!w32.DwmGetWindowAttributeRect) return target
    const hwndKey = hwnd.toString()
    const now = Date.now()
    const cached = this.dwmFramePadCache.get(hwndKey)
    if (cached && now - cached.ts <= 300) {
      return {
        x: Math.round(target.x - cached.left),
        y: Math.round(target.y - cached.top),
        w: Math.round(target.w + cached.left + cached.right),
        h: Math.round(target.h + cached.top + cached.bottom),
      }
    }
    try {
      const winRect = { left: 0, top: 0, right: 0, bottom: 0 }
      const frameRect = { left: 0, top: 0, right: 0, bottom: 0 }
      if (!w32.GetWindowRect(hwnd, winRect)) return target
      if (
        winRect.right <= winRect.left ||
        winRect.bottom <= winRect.top ||
        winRect.left <= -16000 ||
        winRect.top <= -16000
      ) {
        return target
      }
      const hr = w32.DwmGetWindowAttributeRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, frameRect, 16)
      if (hr !== 0) return target
      if (
        frameRect.right <= frameRect.left ||
        frameRect.bottom <= frameRect.top ||
        frameRect.left <= -16000 ||
        frameRect.top <= -16000
      ) {
        return target
      }
      const rawLeft = frameRect.left - winRect.left
      const rawTop = frameRect.top - winRect.top
      const rawRight = winRect.right - frameRect.right
      const rawBottom = winRect.bottom - frameRect.bottom
      if (
        Math.abs(rawLeft) > 32 ||
        Math.abs(rawTop) > 32 ||
        Math.abs(rawRight) > 32 ||
        Math.abs(rawBottom) > 32
      ) {
        return target
      }
      const clamp = (v: number) => Math.max(0, Math.min(24, v))
      const leftPad = clamp(rawLeft)
      const topPad = clamp(rawTop)
      const rightPad = clamp(rawRight)
      const bottomPad = clamp(rawBottom)
      this.dwmFramePadCache.set(hwndKey, {
        ts: now,
        left: leftPad,
        top: topPad,
        right: rightPad,
        bottom: bottomPad,
      })
      return {
        x: Math.round(target.x - leftPad),
        y: Math.round(target.y - topPad),
        w: Math.round(target.w + leftPad + rightPad),
        h: Math.round(target.h + topPad + bottomPad),
      }
    } catch {
      return target
    }
  }

  applyWindowRectsBatch(
    placements: Array<{ hwnd: string; rect: SimpleRect }>
  ): { applied: string[]; failed: string[] } {
    this.invalidateFastWindowsCache()
    const applied: string[] = []
    const failed: string[] = []
    const w32 = this.loadWin32ForMutation()
    if (!w32 || placements.length === 0) return { applied, failed }

    for (const p of placements) {
      let hwnd = 0n
      try {
        hwnd = BigInt(p.hwnd)
        if (!w32.IsWindow(hwnd) || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
          continue
        }
        this.clearWindowSettleTimer(p.hwnd)
        let wasZoomed = false
        try {
          if (w32.IsZoomed(hwnd)) {
            if (w32.ShowWindowAsync) {
              w32.ShowWindowAsync(hwnd, SW_RESTORE)
            } else {
              w32.ShowWindow(hwnd, SW_RESTORE)
            }
            this.dwmFramePadCache.delete(p.hwnd)
            wasZoomed = true
          }
        } catch {
          // 忽略恢复状态探测错误
        }
        const rect = this.computeCompensatedRect(w32, hwnd, p.rect)
        const cur = { left: 0, top: 0, right: 0, bottom: 0 }
        const hasCur = Boolean(w32.GetWindowRect(hwnd, cur))
        const curW = cur.right - cur.left
        const curH = cur.bottom - cur.top
        const prevReq = this.lastRequestedSizes.get(p.hwnd)
        if (!wasZoomed && hasCur && prevReq) {
          if (curW !== prevReq.reqW || curH !== prevReq.reqH) {
            this.minSizeClampCache.set(p.hwnd, {
              reqW: prevReq.reqW,
              reqH: prevReq.reqH,
              actualW: curW,
              actualH: curH,
            })
          } else {
            this.minSizeClampCache.delete(p.hwnd)
          }
        }
        const prevClamp = this.minSizeClampCache.get(p.hwnd)
        const clampedUnchanged =
          !wasZoomed &&
          hasCur &&
          prevClamp !== undefined &&
          prevClamp.reqW === rect.w &&
          prevClamp.reqH === rect.h &&
          prevClamp.actualW === curW &&
          prevClamp.actualH === curH
        const sizeChanged =
          !clampedUnchanged && (wasZoomed || !hasCur || curW !== rect.w || curH !== rect.h)
        const posChanged = wasZoomed || !hasCur || cur.left !== rect.x || cur.top !== rect.y
        const flags =
          SWP_NOZORDER |
          SWP_NOACTIVATE |
          SWP_NOOWNERZORDER |
          SWP_ASYNCWINDOWPOS |
          (!sizeChanged ? SWP_NOSIZE : SWP_FRAMECHANGED) |
          (!posChanged ? SWP_NOMOVE : 0)
        const ok = Boolean(w32.SetWindowPos(hwnd, 0n, rect.x, rect.y, rect.w, rect.h, flags))
        if (ok) {
          applied.push(p.hwnd)
          if (sizeChanged && !wasZoomed) {
            this.lastRequestedSizes.set(p.hwnd, { reqW: rect.w, reqH: rect.h })
          }
          if (wasZoomed) {
            this.minSizeClampCache.delete(p.hwnd)
            this.lastRequestedSizes.delete(p.hwnd)
            this.scheduleWindowSettle(p.hwnd, p.rect)
          }
        } else {
          failed.push(p.hwnd)
        }
      } catch {
        failed.push(p.hwnd)
      }
    }
    return { applied, failed }
  }

  private isImmediatelyAfterVisibleWindow(
    w32: Win32Bindings,
    prevAfter: bigint,
    targetHwnd: bigint
  ): boolean {
    if (!w32.GetWindow || prevAfter === 0n) return false
    try {
      let cur = BigInt(w32.GetWindow(prevAfter, GW_HWNDNEXT))
      for (let i = 0; i < 32; i++) {
        if (cur === 0n) return false
        if (cur === targetHwnd) return true
        if (w32.IsWindowVisible(cur) && !w32.IsIconic(cur)) return false
        cur = BigInt(w32.GetWindow(cur, GW_HWNDNEXT))
      }
      return false
    } catch {
      return false
    }
  }

  /**
   * 按从前（索引 0）到后的顺序逐个定位并排列一组窗口的 Z 序。
   * 跳过最小化/不可见窗口且绝不强制反最小化；避免跨进程 DeferWindowPos 破坏
   * Chromium/VS Code 的 DirectComposition 与非客户区布局。
   * 传入 `insertAfterHwnd` 可将整组窗口置于有效的非 Topmost 窗口后方
   * （例如 home-to-deck 预置阶段置于 `agentHomeWindow` 之后）。
   */
  applyWindowStackBatch(
    orderedPlacements: Array<{ hwnd: string; rect: SimpleRect }>,
    insertAfterHwnd?: string | null
  ): { applied: string[]; failed: string[] } {
    this.invalidateFastWindowsCache()
    const applied: string[] = []
    const failed: string[] = []
    const w32 = this.loadWin32ForMutation()
    if (!w32 || orderedPlacements.length === 0) return { applied, failed }

    let prevAfter = BigInt(HWND_TOP)
    if (insertAfterHwnd && insertAfterHwnd !== '0') {
      try {
        const cand = BigInt(insertAfterHwnd)
        if (
          cand !== 0n &&
          w32.IsWindow(cand) &&
          w32.IsWindowVisible(cand) &&
          !this.isTopmostWindow(w32, cand)
        ) {
          prevAfter = cand
        }
      } catch {
        prevAfter = BigInt(HWND_TOP)
      }
    }

    for (const p of orderedPlacements) {
      let hwnd = 0n
      try {
        hwnd = BigInt(p.hwnd)
        if (!w32.IsWindow(hwnd) || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
          continue
        }
        this.clearWindowSettleTimer(p.hwnd)
        const isHung = Boolean(w32.IsHungAppWindow?.(hwnd))
        let wasZoomed = false
        try {
          if (w32.IsZoomed(hwnd)) {
            if (w32.ShowWindowAsync) {
              w32.ShowWindowAsync(hwnd, SW_RESTORE)
            } else {
              w32.ShowWindow(hwnd, SW_RESTORE)
            }
            this.dwmFramePadCache.delete(p.hwnd)
            wasZoomed = true
          }
        } catch {
          // 忽略恢复状态探测错误
        }
        const rect = this.computeCompensatedRect(w32, hwnd, p.rect)
        const cur = { left: 0, top: 0, right: 0, bottom: 0 }
        const hasCur = Boolean(w32.GetWindowRect(hwnd, cur))
        const curW = cur.right - cur.left
        const curH = cur.bottom - cur.top
        const prevReq = this.lastRequestedSizes.get(p.hwnd)
        if (!wasZoomed && hasCur && prevReq) {
          if (curW !== prevReq.reqW || curH !== prevReq.reqH) {
            this.minSizeClampCache.set(p.hwnd, {
              reqW: prevReq.reqW,
              reqH: prevReq.reqH,
              actualW: curW,
              actualH: curH,
            })
          } else {
            this.minSizeClampCache.delete(p.hwnd)
          }
        }
        const prevClamp = this.minSizeClampCache.get(p.hwnd)
        const clampedUnchanged =
          !wasZoomed &&
          hasCur &&
          prevClamp !== undefined &&
          prevClamp.reqW === rect.w &&
          prevClamp.reqH === rect.h &&
          prevClamp.actualW === curW &&
          prevClamp.actualH === curH
        const sizeChanged =
          !clampedUnchanged && (wasZoomed || !hasCur || curW !== rect.w || curH !== rect.h)
        const posChanged = wasZoomed || !hasCur || cur.left !== rect.x || cur.top !== rect.y
        if (
          !wasZoomed &&
          !sizeChanged &&
          !posChanged &&
          !isHung &&
          prevAfter !== BigInt(HWND_TOP) &&
          this.isImmediatelyAfterVisibleWindow(w32, prevAfter, hwnd)
        ) {
          applied.push(p.hwnd)
          if (!this.isTopmostWindow(w32, hwnd)) {
            prevAfter = hwnd
          }
          continue
        }
        const baseFlags =
          SWP_NOACTIVATE |
          SWP_NOOWNERZORDER |
          (isHung ? SWP_ASYNCWINDOWPOS : 0) |
          (!sizeChanged ? SWP_NOSIZE : SWP_FRAMECHANGED) |
          (!posChanged ? SWP_NOMOVE : 0)

        let usedZOrder = true
        let ok = Boolean(w32.SetWindowPos(hwnd, prevAfter, rect.x, rect.y, rect.w, rect.h, baseFlags))
        if (!ok && prevAfter !== BigInt(HWND_TOP)) {
          ok = Boolean(
            w32.SetWindowPos(hwnd, BigInt(HWND_TOP), rect.x, rect.y, rect.w, rect.h, baseFlags)
          )
        }
        if (!ok) {
          ok = Boolean(
            w32.SetWindowPos(hwnd, 0n, rect.x, rect.y, rect.w, rect.h, baseFlags | SWP_NOZORDER)
          )
          if (ok) usedZOrder = false
        }

        if (ok) {
          applied.push(p.hwnd)
          if (usedZOrder && !isHung && !this.isTopmostWindow(w32, hwnd)) {
            prevAfter = hwnd
          }
          if (sizeChanged && !wasZoomed) {
            this.lastRequestedSizes.set(p.hwnd, { reqW: rect.w, reqH: rect.h })
          }
          if (wasZoomed) {
            this.minSizeClampCache.delete(p.hwnd)
            this.lastRequestedSizes.delete(p.hwnd)
            this.scheduleWindowSettle(p.hwnd, p.rect)
          }
        } else {
          failed.push(p.hwnd)
        }
      } catch {
        failed.push(p.hwnd)
      }
    }
    return { applied, failed }
  }

  raiseWindowNonTopmost(win: Electron.BrowserWindow, rectPx?: SimpleRect): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32 || win.isDestroyed()) return false
    try {
      const hwnd = this.readHwnd(win)
      if (rectPx) {
        return this.setOwnWindowPos(
          w32,
          hwnd,
          HWND_TOP,
          rectPx.x,
          rectPx.y,
          rectPx.w,
          rectPx.h,
          SWP_NOACTIVATE
        )
      }
      return this.setOwnWindowPos(
        w32,
        hwnd,
        HWND_TOP,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
      )
    } catch {
      return false
    }
  }

  raiseWindowTopmost(win: Electron.BrowserWindow, rectPx?: SimpleRect): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32 || win.isDestroyed()) return false
    try {
      const hwnd = this.readHwnd(win)
      if (rectPx) {
        return this.setOwnWindowPos(
          w32,
          hwnd,
          HWND_TOPMOST,
          Math.round(rectPx.x),
          Math.round(rectPx.y),
          Math.max(1, Math.round(rectPx.w)),
          Math.max(1, Math.round(rectPx.h)),
          SWP_NOACTIVATE
        )
      }
      return this.setOwnWindowPos(
        w32,
        hwnd,
        HWND_TOPMOST,
        0,
        0,
        0,
        0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE
      )
    } catch {
      return false
    }
  }

  disableDwmTransitions(win: Electron.BrowserWindow): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32?.DwmSetWindowAttribute || win.isDestroyed()) return false
    try {
      const hwnd = this.readHwnd(win)
      return w32.DwmSetWindowAttribute(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED, [1], 4) === 0
    } catch {
      return false
    }
  }

  applyWin11RoundedCardChrome(win: Electron.BrowserWindow, focused: boolean): void {
    const w32 = this.loadWin32ForMutation()
    if (!w32?.DwmSetWindowAttribute || win.isDestroyed()) return
    try {
      const hwnd = this.readHwnd(win)
      w32.DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, [DWMWCP_ROUND], 4)
      // COLORREF 为 0x00BBGGRR；#60a5fa -> 0x00faa560
      const borderColor = focused ? 0x00faa560 : DWMWA_COLOR_DEFAULT
      w32.DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, [borderColor], 4)
    } catch {
      // 忽略不支持 DWM 圆角/边框色的旧版系统
    }
  }

  registerDwmThumbnail(dest: Electron.BrowserWindow | string, sourceHwndStr: string): string | null {
    const w32 = this.loadWin32ForMutation()
    if (!w32?.DwmRegisterThumbnail) return null
    try {
      const destHwnd =
        typeof dest === 'string'
          ? BigInt(dest)
          : dest.isDestroyed()
            ? 0n
            : this.readHwnd(dest)
      const srcHwnd = BigInt(sourceHwndStr)
      if (destHwnd === 0n || srcHwnd === 0n || !w32.IsWindow(destHwnd) || !w32.IsWindow(srcHwnd)) {
        return null
      }
      const out = [0n]
      const hr = Number(w32.DwmRegisterThumbnail(destHwnd, srcHwnd, out))
      if (hr !== 0 || !out[0]) return null
      return BigInt(out[0]).toString()
    } catch {
      return null
    }
  }

  updateDwmThumbnail(
    thumbnailIdStr: string,
    destRectPx: SimpleRect,
    options?: {
      opacity?: number
      visible?: boolean
      sourceClientAreaOnly?: boolean
      fitAspect?: boolean
    }
  ): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32?.DwmUpdateThumbnailProperties || !thumbnailIdStr) return false
    try {
      const thumbId = BigInt(thumbnailIdStr)
      if (thumbId === 0n) return false
      let targetRect: SimpleRect = {
        x: Math.round(destRectPx.x),
        y: Math.round(destRectPx.y),
        w: Math.max(1, Math.round(destRectPx.w)),
        h: Math.max(1, Math.round(destRectPx.h)),
      }
      if (options?.fitAspect !== false && w32.DwmQueryThumbnailSourceSize) {
        const size = { cx: 0, cy: 0 }
        const hrSize = Number(w32.DwmQueryThumbnailSourceSize(thumbId, size))
        if (hrSize === 0 && size.cx > 0 && size.cy > 0) {
          targetRect = computeAspectFitRectPx(targetRect, { w: size.cx, h: size.cy })
        }
      }
      const dwFlags =
        DWM_TNP_RECTDESTINATION |
        DWM_TNP_OPACITY |
        DWM_TNP_VISIBLE |
        DWM_TNP_SOURCECLIENTAREAONLY
      const props = {
        dwFlags,
        rcDestination: {
          left: targetRect.x,
          top: targetRect.y,
          right: targetRect.x + targetRect.w,
          bottom: targetRect.y + targetRect.h,
        },
        rcSource: { left: 0, top: 0, right: 0, bottom: 0 },
        opacity: Math.max(0, Math.min(255, Math.round(options?.opacity ?? 255))),
        fVisible: options?.visible === false ? 0 : 1,
        fSourceClientAreaOnly: options?.sourceClientAreaOnly ? 1 : 0,
      }
      return Number(w32.DwmUpdateThumbnailProperties(thumbId, props)) === 0
    } catch {
      return false
    }
  }

  unregisterDwmThumbnail(thumbnailIdStr: string): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32?.DwmUnregisterThumbnail || !thumbnailIdStr) return false
    try {
      const thumbId = BigInt(thumbnailIdStr)
      if (thumbId === 0n) return false
      return Number(w32.DwmUnregisterThumbnail(thumbId)) === 0
    } catch {
      return false
    }
  }

  parkWindowOffscreen(hwndStr: string, sizePx: { w: number; h: number }): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32 || !hwndStr) return false
    try {
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      if (w32.IsZoomed(hwnd)) {
        w32.ShowWindow(hwnd, SW_SHOWNOACTIVATE)
      }
      const w = Math.max(200, Math.round(sizePx.w))
      const h = Math.max(150, Math.round(sizePx.h))
      const virtualLeft = Number(w32.GetSystemMetrics(SM_XVIRTUALSCREEN)) || 0
      const virtualTop = Number(w32.GetSystemMetrics(SM_YVIRTUALSCREEN)) || 0
      const offX = virtualLeft - Math.max(w, 800) - 180
      const offY = virtualTop + 40
      this.dwmFramePadCache.delete(hwndStr)
      return Boolean(
        w32.SetWindowPos(
          hwnd,
          BigInt(HWND_BOTTOM),
          offX,
          offY,
          w,
          h,
          SWP_NOACTIVATE | SWP_NOOWNERZORDER
        )
      )
    } catch {
      return false
    }
  }

  private rectCoversDisplay(
    rc: { left: number; top: number; right: number; bottom: number },
    displayBoundsPx: SimpleRect,
    tolerancePx = 4
  ): boolean {
    return (
      rc.left <= displayBoundsPx.x + tolerancePx &&
      rc.top <= displayBoundsPx.y + tolerancePx &&
      rc.right >= displayBoundsPx.x + displayBoundsPx.w - tolerancePx &&
      rc.bottom >= displayBoundsPx.y + displayBoundsPx.h - tolerancePx
    )
  }

  private rectIntersectsDisplay(
    rc: { left: number; top: number; right: number; bottom: number },
    displayBoundsPx: SimpleRect
  ): boolean {
    const overlapW = Math.min(rc.right, displayBoundsPx.x + displayBoundsPx.w) - Math.max(rc.left, displayBoundsPx.x)
    const overlapH = Math.min(rc.bottom, displayBoundsPx.y + displayBoundsPx.h) - Math.max(rc.top, displayBoundsPx.y)
    return overlapW > 40 && overlapH > 40
  }

  private isWindowCloaked(w32: Win32Bindings, hwnd: bigint, cloakedPtr: number[]): boolean {
    if (!w32.DwmGetWindowAttribute) return false
    cloakedPtr[0] = 0
    const hr = w32.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakedPtr, 4)
    return hr === 0 && cloakedPtr[0] !== 0
  }

  private evaluateFullscreenWindow(
    w32: Win32Bindings,
    hwnd: bigint,
    displayBoundsPx: SimpleRect,
    bufs: {
      pidPtr: number[]
      cloakedPtr: number[]
      classBuf: Uint16Array
      titleBuf: Uint16Array
    }
  ): 'skip' | 'fullscreen' | 'occluding' {
    if (hwnd === 0n || !w32.IsWindow(hwnd) || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
      return 'skip'
    }
    bufs.pidPtr[0] = 0
    w32.GetWindowThreadProcessId(hwnd, bufs.pidPtr)
    if (bufs.pidPtr[0] === process.pid) return 'skip'
    if (this.isWindowCloaked(w32, hwnd, bufs.cloakedPtr)) return 'skip'

    const classLen = w32.GetClassNameW(hwnd, bufs.classBuf, bufs.classBuf.length)
    const windowClass =
      classLen > 0 ? Buffer.from(bufs.classBuf.buffer, 0, classLen * 2).toString('utf16le') : ''
    if (IGNORED_WINDOW_CLASSES.has(windowClass)) return 'skip'

    const titleLen = w32.GetWindowTextW(hwnd, bufs.titleBuf, bufs.titleBuf.length)
    const title =
      titleLen > 0
        ? Buffer.from(bufs.titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim()
        : ''
    if (title && IGNORED_WINDOW_TITLES.has(title)) return 'skip'

    const rc = { left: 0, top: 0, right: 0, bottom: 0 }
    if (!w32.GetWindowRect(hwnd, rc)) return 'skip'
    const width = rc.right - rc.left
    const height = rc.bottom - rc.top
    if (width < 80 || height < 60 || !this.rectIntersectsDisplay(rc, displayBoundsPx)) {
      return 'skip'
    }

    const style = Number(BigInt(w32.GetWindowLongPtrW(hwnd, GWL_STYLE)) & 0xffffffffn)
    const exStyle = Number(BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE)) & 0xffffffffn)
    // 跳过鼠标穿透覆盖层（如屏幕调光、护眼滤镜等）
    if ((exStyle & WS_EX_LAYERED) !== 0 && (exStyle & WS_EX_TRANSPARENT) !== 0) {
      return 'skip'
    }

    const isAppWindow = (exStyle & WS_EX_APPWINDOW) !== 0
    const isToolOrNoActivate =
      ((exStyle & WS_EX_TOOLWINDOW) !== 0 || (exStyle & WS_EX_NOACTIVATE) !== 0) && !isAppWindow
    if (isToolOrNoActivate) return 'skip'

    const isMaximizedWithCaption =
      Boolean(w32.IsZoomed?.(hwnd)) && (style & WS_CAPTION) === WS_CAPTION
    const coversDisplay = this.rectCoversDisplay(rc, displayBoundsPx, 4)
    if (!isMaximizedWithCaption && coversDisplay) {
      return 'fullscreen'
    }

    // 置顶小窗/画中画与 Chrome“按 Esc 退出全屏”等有主气泡不得遮蔽其下方真正的全屏窗口
    const isTopmost = (exStyle & WS_EX_TOPMOST) !== 0
    const owner = w32.GetWindow ? BigInt(w32.GetWindow(hwnd, GW_OWNER)) : 0n
    const isOwnedPopup = owner !== 0n && !isAppWindow
    if (isTopmost || isOwnedPopup) return 'skip'

    return 'occluding'
  }

  isDisplayCoveredByFullscreenWindow(displayBoundsPx: SimpleRect): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    const bufs = {
      pidPtr: [0],
      cloakedPtr: [0],
      classBuf: new Uint16Array(128),
      titleBuf: new Uint16Array(256),
    }
    try {
      if (w32.EnumWindows && w32.koffi && w32.EnumWindowsProto) {
        let covered = false
        this.runEnumWindows(w32, (hwndRaw: number | bigint) => {
          try {
            const verdict = this.evaluateFullscreenWindow(
              w32,
              BigInt(hwndRaw),
              displayBoundsPx,
              bufs
            )
            if (verdict === 'fullscreen') {
              covered = true
              return false
            }
            if (verdict === 'occluding') {
              covered = false
              return false
            }
          } catch {
            // 忽略单个窗口探测异常，继续沿 Z 序检查
          }
          return true
        })
        return covered
      }

      const rawFg = BigInt(w32.GetForegroundWindow())
      if (rawFg === 0n) return false
      const fg = this.resolveRootOwnerHwnd(rawFg)
      return this.evaluateFullscreenWindow(w32, fg, displayBoundsPx, bufs) === 'fullscreen'
    } catch {
      return false
    }
  }

  resolveRootOwnerHwnd(hwnd: bigint): bigint {
    const w32 = this.loadWin32()
    if (!w32?.GetAncestor || hwnd === 0n) return hwnd
    try {
      const root = BigInt(w32.GetAncestor(hwnd, GA_ROOTOWNER))
      return root !== 0n ? root : hwnd
    } catch {
      return hwnd
    }
  }

  recordWindowForeground(hwndStr: string): void {
    const w32 = this.loadWin32()
    if (!hwndStr || hwndStr === '0') return
    let key = hwndStr
    if (w32) {
      try {
        const hwnd = BigInt(hwndStr)
        const root = this.resolveRootOwnerHwnd(hwnd)
        const pidPtr = [0]
        w32.GetWindowThreadProcessId(root, pidPtr)
        if (pidPtr[0] === process.pid) return
        key = root.toString()
      } catch {
        return
      }
    }
    this.mruState.minimized.delete(key)
    if (
      Date.now() < this.showDesktopState.mruGuardUntil &&
      (this.showDesktopState.lastRestoredHwnds.includes(key) ||
        this.showDesktopState.minimizedHwnds.includes(key))
    ) {
      return
    }
    const idx = this.mruState.order.indexOf(key)
    if (idx === 0) return
    if (idx > 0) this.mruState.order.splice(idx, 1)
    this.mruState.order.unshift(key)
    if (this.mruState.order.length > 64) {
      this.mruState.order.length = 64
    }
  }

  recordWindowMinimized(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.mruState.minimized.add(hwndStr)
    if (
      Date.now() < this.showDesktopState.mruGuardUntil &&
      this.showDesktopState.minimizedHwnds.includes(hwndStr)
    ) {
      return
    }
    const idx = this.mruState.order.indexOf(hwndStr)
    if (idx >= 0) {
      this.mruState.order.splice(idx, 1)
      this.mruState.order.push(hwndStr)
    }
  }

  recordWindowRestored(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.invalidateFastWindowsCache()
    this.mruState.minimized.delete(hwndStr)
  }

  scanTopmostBand(trackedShellHwnds?: ReadonlySet<string>): TopmostBandScanResult {
    const externalWindows: TopmostExternalWindowInfo[] = []
    const shellZByHwnd = new Map<string, number>()
    const w32 = this.loadWin32()
    if (!w32 || !w32.EnumWindows || !w32.koffi || !w32.EnumWindowsProto) {
      return { externalWindows, shellZByHwnd }
    }

    const pidPtr = [0]
    const cloakedPtr = [0]
    const classBuf = new Uint16Array(128)
    const titleBuf = new Uint16Array(256)
    let zIndex = -1

    try {
      this.runEnumWindows(w32, (hwndRaw: number | bigint) => {
        try {
          const hwnd = BigInt(hwndRaw)
          if (hwnd === 0n || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
            return true
          }
          const exStyle = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
          const isTopmost = (exStyle & BigInt(WS_EX_TOPMOST)) !== 0n
          if (!isTopmost) {
            if (!this.isWindowCloaked(w32, hwnd, cloakedPtr)) {
              return false
            }
            return true
          }

          zIndex += 1
          const hwndStr = hwnd.toString()
          pidPtr[0] = 0
          w32.GetWindowThreadProcessId(hwnd, pidPtr)
          const pid = pidPtr[0] || 0
          if (pid === process.pid) {
            if (!trackedShellHwnds || trackedShellHwnds.has(hwndStr)) {
              shellZByHwnd.set(hwndStr, zIndex)
            }
            return true
          }

          if (this.isWindowCloaked(w32, hwnd, cloakedPtr)) return true

          const isLayered = (exStyle & BigInt(WS_EX_LAYERED)) !== 0n
          const isTransparent = (exStyle & BigInt(WS_EX_TRANSPARENT)) !== 0n
          if (isLayered && isTransparent) return true

          const classLen = w32.GetClassNameW(hwnd, classBuf, classBuf.length)
          const windowClass =
            classLen > 0
              ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le')
              : ''
          if (IGNORED_WINDOW_CLASSES.has(windowClass) || IGNORED_TOPMOST_DRAWER_CLASSES.has(windowClass)) {
            return true
          }

          const titleLen = w32.GetWindowTextW(hwnd, titleBuf, titleBuf.length)
          const title =
            titleLen > 0
              ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim()
              : ''
          if (title && IGNORED_WINDOW_TITLES.has(title)) return true

          const rc = { left: 0, top: 0, right: 0, bottom: 0 }
          let gotRect = false
          if (w32.DwmGetWindowAttributeRect) {
            const hr = w32.DwmGetWindowAttributeRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rc, 16)
            if (hr === 0 && rc.right > rc.left && rc.bottom > rc.top) {
              gotRect = true
            }
          }
          if (!gotRect && !w32.GetWindowRect(hwnd, rc)) return true
          const w = Math.max(0, rc.right - rc.left)
          const h = Math.max(0, rc.bottom - rc.top)
          if (w < 48 || h < 24) return true

          const procInfo = pid
            ? this.getProcessExeInfo(w32, pid)
            : { exePath: undefined, processName: undefined }
          const owner = w32.GetWindow ? BigInt(w32.GetWindow(hwnd, GW_OWNER)) : 0n

          externalWindows.push({
            hwnd: hwndStr,
            pid,
            ...(procInfo.processName ? { processName: procInfo.processName } : {}),
            windowClass,
            title,
            boundsPx: { x: rc.left, y: rc.top, w, h },
            zIndex,
            isToolWindow: (exStyle & BigInt(WS_EX_TOOLWINDOW)) !== 0n,
            isAppWindow: (exStyle & BigInt(WS_EX_APPWINDOW)) !== 0n,
            isLayered,
            isNoActivate: (exStyle & BigInt(WS_EX_NOACTIVATE)) !== 0n,
            ownerHwnd: owner.toString(),
          })
        } catch {
          // 忽略单个窗口探测异常，继续沿 Z 序扫描
        }
        return true
      })
    } catch {
      // 忽略 EnumWindows 异常
    }

    return { externalWindows, shellZByHwnd }
  }

  placeExternalWindowAfter(hwndStr: string, insertAfterHwndStr: string): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32 || !hwndStr || !insertAfterHwndStr) return false
    try {
      const hwnd = BigInt(hwndStr)
      const insertAfter = BigInt(insertAfterHwndStr)
      if (hwnd === 0n || insertAfter === 0n || hwnd === insertAfter) return false
      if (!w32.IsWindow(hwnd) || !w32.IsWindow(insertAfter)) return false
      return Boolean(
        w32.SetWindowPos(
          hwnd,
          insertAfter,
          0,
          0,
          0,
          0,
          SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS
        )
      )
    } catch {
      return false
    }
  }

  recordWindowDestroyed(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.invalidateFastWindowsCache()
    this.clearWindowSettleTimer(hwndStr)
    this.dwmFramePadCache.delete(hwndStr)
    this.minSizeClampCache.delete(hwndStr)
    this.lastRequestedSizes.delete(hwndStr)
    this.externalEdgeDrawerHwnds.delete(hwndStr)
    this.mruState.minimized.delete(hwndStr)
    const idx = this.mruState.order.indexOf(hwndStr)
    if (idx >= 0) this.mruState.order.splice(idx, 1)
  }

  isExternalWindowAlive(hwndStr: string): boolean {
    if (!hwndStr || hwndStr === '0') return false
    const w32 = this.loadWin32()
    if (!w32) {
      return this.listOpenWindowsFast().some(
        (w) => w.hwnd === hwndStr && !w.isMinimized && !w.isSuperagent
      )
    }
    try {
      const hwnd = BigInt(hwndStr)
      if (hwnd === 0n || !w32.IsWindow(hwnd) || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
        return false
      }
      const pidPtr = [0]
      w32.GetWindowThreadProcessId(hwnd, pidPtr)
      if (pidPtr[0] === process.pid) return false
      if (w32.DwmGetWindowAttribute) {
        const cloakedPtr = [0]
        const hr = w32.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakedPtr, 4)
        if (hr === 0 && cloakedPtr[0] !== 0) return false
      }
      return true
    } catch {
      return false
    }
  }

  listOpenWindows(options?: { includeSuperagent?: boolean }): OsWindowInfo[] {
    const w32 = this.loadWin32()
    if (!w32) return []
    const windows: OsWindowInfo[] = []
    const topmostHwnds = new Set<string>()
    const includeSuperagent = Boolean(options?.includeSuperagent)
    const titleBuf = new Uint16Array(256)
    const classBuf = new Uint16Array(128)
    const pidPtr = [0]
    const cloakedPtr = [0]

    let fgHwnd = 0n
    try {
      const rawFg = BigInt(w32.GetForegroundWindow())
      fgHwnd = rawFg !== 0n ? this.resolveRootOwnerHwnd(rawFg) : 0n
    } catch {
      fgHwnd = 0n
    }

    this.runEnumWindows(w32, (hwndRaw: number | bigint) => {
      try {
        const hwnd = BigInt(hwndRaw)
        if (!w32.IsWindowVisible(hwnd)) return true
        const len = w32.GetWindowTextW(hwnd, titleBuf, titleBuf.length)
        if (len <= 0) return true
        const title = Buffer.from(titleBuf.buffer, 0, len * 2).toString('utf16le').trim()
        if (!title || IGNORED_WINDOW_TITLES.has(title)) return true

        const classLen = w32.GetClassNameW(hwnd, classBuf, classBuf.length)
        const windowClass =
          classLen > 0 ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le') : ''
        if (IGNORED_WINDOW_CLASSES.has(windowClass)) return true

        // 标准的 Alt+Tab 样式过滤
        const style = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_STYLE))
        const exStyle = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
        const isAppWindow = (exStyle & BigInt(WS_EX_APPWINDOW)) !== 0n
        const isToolWindow = (exStyle & BigInt(WS_EX_TOOLWINDOW)) !== 0n
        const isNoActivate = (exStyle & BigInt(WS_EX_NOACTIVATE)) !== 0n
        if ((isToolWindow || isNoActivate) && !isAppWindow) return true

        const owner = BigInt(w32.GetWindow(hwnd, GW_OWNER))
        if (owner !== 0n && !isAppWindow) return true

        // 跳过被 DWM 隐藏的后台 UWP 或虚拟桌面窗口
        if (w32.DwmGetWindowAttribute) {
          cloakedPtr[0] = 0
          const hr = w32.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakedPtr, 4)
          if (hr === 0 && cloakedPtr[0] !== 0) return true
        }

        pidPtr[0] = 0
        w32.GetWindowThreadProcessId(hwnd, pidPtr)
        const pid = pidPtr[0] || undefined
        if (!includeSuperagent && pid === process.pid) return true

        const isMinimized = Boolean(w32.IsIconic(hwnd))
        const isMaximized = Boolean(w32.IsZoomed(hwnd))
        const rect = { left: 0, top: 0, right: 0, bottom: 0 }
        w32.GetWindowRect(hwnd, rect)
        const w = Math.max(0, rect.right - rect.left)
        const h = Math.max(0, rect.bottom - rect.top)
        if (!isMinimized && (w < 80 || h < 60)) return true

        const procInfo = pid ? this.getProcessExeInfo(w32, pid) : { exePath: undefined, processName: undefined }
        const exePath = procInfo.exePath
        const processName = procInfo.processName
        const bounds = { x: rect.left, y: rect.top, w, h }
        const displayInfo = this.resolveWindowDisplayInfo(w32, hwnd, isMinimized, bounds)
        const hwndStr = hwnd.toString()
        const windowRole = this.classifyWindow(
          w32,
          pid,
          processName,
          windowClass,
          style,
          exStyle,
          owner,
          isMinimized,
          bounds,
          displayInfo.monitorBoundsPx,
          hwndStr
        )
        if ((exStyle & BigInt(WS_EX_TOPMOST)) !== 0n) {
          topmostHwnds.add(hwndStr)
        }

        windows.push({
          hwnd: hwndStr,
          title,
          bounds,
          pid,
          processName,
          exePath,
          windowClass,
          windowRole,
          isMinimized,
          isMaximized,
          isForeground: fgHwnd !== 0n && hwnd === fgHwnd,
          isSuperagent: pid === process.pid || title === 'superagent Desktop',
          ...(displayInfo.displayId ? { displayId: displayInfo.displayId } : {}),
        })
      } catch {
        // 忽略单个窗口探测错误
      }
      return windows.length < 48
    })

    return sortWindowsByMru(windows, this.mruState.order, topmostHwnds)
  }

  listOpenWindowsFast(): OsWindowInfo[] {
    const now = Date.now()
    let baseWins: OsWindowInfo[]
    if (this.fastWindowsCache && now - this.fastWindowsCache.ts < 25) {
      baseWins = this.fastWindowsCache.wins
    } else {
      baseWins = this.listOpenWindows()
      this.fastWindowsCache = { ts: now, wins: baseWins }
    }
    return baseWins.map((win) => {
      const cachedIcon =
        win.exePath && this.iconCache.has(win.exePath)
          ? (this.iconCache.get(win.exePath) ?? undefined)
          : win.iconDataUrl
      return {
        ...win,
        bounds: { ...win.bounds },
        ...(cachedIcon ? { iconDataUrl: cachedIcon } : {}),
      }
    })
  }

  async hydrateWindowIcons(wins: OsWindowInfo[]): Promise<boolean> {
    const byExe = new Map<string, OsWindowInfo[]>()
    for (const w of wins) {
      if (!w.exePath || this.iconCache.has(w.exePath)) continue
      let list = byExe.get(w.exePath)
      if (!list) {
        list = []
        byExe.set(w.exePath, list)
      }
      list.push(w)
    }
    if (byExe.size === 0) return false
    let updated = false
    await Promise.all(
      Array.from(byExe.entries()).map(async ([exePath, group]) => {
        const url = await this.tryExtractFileIcon(exePath, 0)
        this.rememberIconCache(exePath, url)
        if (url) {
          for (const win of group) {
            win.iconDataUrl = url
          }
          updated = true
        }
      })
    )
    return updated
  }

  async listOpenWindowsEnriched(): Promise<OsWindowInfo[]> {
    const wins = this.listOpenWindowsFast()
    await this.hydrateWindowIcons(wins)
    return wins
  }

  /**
   * 通过 DWMWA_EXTENDED_FRAME_BOUNDS 读取当前聚焦外部窗口的可见屏幕边界（物理像素），
   * 避免计入 Windows 11 约 7px 的不可见阴影边框。
   */
  getFocusedWindowFrame(): {
    hwnd: string
    rectPx: SimpleRect
    isMaximized: boolean
    title: string
    displayId?: string
  } | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const rawFg = BigInt(w32.GetForegroundWindow())
      if (rawFg === 0n) return null
      const hwnd = this.resolveRootOwnerHwnd(rawFg)
      if (hwnd === 0n || !w32.IsWindow(hwnd) || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
        return null
      }

      const pidPtr = [0]
      w32.GetWindowThreadProcessId(hwnd, pidPtr)
      const pid = pidPtr[0] || undefined
      if (pid === process.pid) return null

      const classBuf = new Uint16Array(128)
      const classLen = w32.GetClassNameW(hwnd, classBuf, classBuf.length)
      const windowClass =
        classLen > 0 ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le') : ''
      if (IGNORED_WINDOW_CLASSES.has(windowClass)) return null

      const titleBuf = new Uint16Array(256)
      const titleLen = w32.GetWindowTextW(hwnd, titleBuf, titleBuf.length)
      const title = titleLen > 0 ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim() : ''
      if (title && IGNORED_WINDOW_TITLES.has(title)) return null

      const style = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_STYLE))
      const exStyle = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
      const owner = BigInt(w32.GetWindow(hwnd, GW_OWNER))

      const rawRect = { left: 0, top: 0, right: 0, bottom: 0 }
      let gotRect = false
      if (w32.DwmGetWindowAttributeRect) {
        const hr = w32.DwmGetWindowAttributeRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rawRect, 16)
        if (hr === 0 && rawRect.right > rawRect.left && rawRect.bottom > rawRect.top) {
          gotRect = true
        }
      }
      if (!gotRect && !w32.GetWindowRect(hwnd, rawRect)) return null

      const rectPx: SimpleRect = {
        x: rawRect.left,
        y: rawRect.top,
        w: Math.max(0, rawRect.right - rawRect.left),
        h: Math.max(0, rawRect.bottom - rawRect.top),
      }
      if (rectPx.w < 80 || rectPx.h < 60) return null

      const displayInfo = this.resolveWindowDisplayInfo(w32, hwnd, false, rectPx)
      const role = this.classifyWindow(
        w32,
        pid,
        undefined,
        windowClass,
        style,
        exStyle,
        owner,
        false,
        rectPx,
        displayInfo.monitorBoundsPx,
        hwnd.toString()
      )
      if (role === 'ignored') return null

      return {
        hwnd: hwnd.toString(),
        rectPx,
        isMaximized: Boolean(w32.IsZoomed(hwnd)),
        title,
        ...(displayInfo.displayId ? { displayId: displayInfo.displayId } : {}),
      }
    } catch {
      return null
    }
  }

  private resolveExternalHwndDisplayId(w32: Win32Bindings, hwnd: bigint): string | null {
    try {
      if (hwnd === 0n || !w32.IsWindow(hwnd) || !w32.IsWindowVisible(hwnd) || w32.IsIconic(hwnd)) {
        return null
      }

      const pidPtr = [0]
      w32.GetWindowThreadProcessId(hwnd, pidPtr)
      if (pidPtr[0] === process.pid) return null

      const classBuf = new Uint16Array(128)
      const classLen = w32.GetClassNameW(hwnd, classBuf, classBuf.length)
      const windowClass =
        classLen > 0 ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le') : ''
      if (IGNORED_WINDOW_CLASSES.has(windowClass)) return null

      const titleBuf = new Uint16Array(256)
      const titleLen = w32.GetWindowTextW(hwnd, titleBuf, titleBuf.length)
      const title =
        titleLen > 0 ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim() : ''
      if (title && IGNORED_WINDOW_TITLES.has(title)) return null

      const rawRect = { left: 0, top: 0, right: 0, bottom: 0 }
      let gotRect = false
      if (w32.DwmGetWindowAttributeRect) {
        const hr = w32.DwmGetWindowAttributeRect(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, rawRect, 16)
        if (hr === 0 && rawRect.right > rawRect.left && rawRect.bottom > rawRect.top) {
          gotRect = true
        }
      }
      if (
        !gotRect &&
        w32.GetWindowRect(hwnd, rawRect) &&
        rawRect.right > rawRect.left &&
        rawRect.bottom > rawRect.top
      ) {
        gotRect = true
      }

      const rectPx: SimpleRect = gotRect
        ? {
            x: rawRect.left,
            y: rawRect.top,
            w: Math.max(0, rawRect.right - rawRect.left),
            h: Math.max(0, rawRect.bottom - rawRect.top),
          }
        : { x: 0, y: 0, w: 0, h: 0 }

      return this.resolveWindowDisplayInfo(w32, hwnd, false, rectPx).displayId ?? null
    } catch {
      return null
    }
  }

  getForegroundHwnd(): string | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const fg = BigInt(w32.GetForegroundWindow())
      return fg !== 0n ? fg.toString() : null
    } catch {
      return null
    }
  }

  /**
   * 为窗口规则与主从进程组解析任意前台窗口（含未进入 listOpenWindows 的 GW_OWNER 模态/工具子窗）
   * 的进程信息、窗口类名及根宿主 HWND。
   */
  resolveWindowRuleTarget(hwndStr: string): WindowRuleTargetInfo | null {
    if (!hwndStr || hwndStr === '0') return null
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const hwnd = BigInt(hwndStr)
      if (hwnd === 0n || !w32.IsWindow(hwnd)) return null
      const pidPtr = [0]
      w32.GetWindowThreadProcessId(hwnd, pidPtr)
      const pid = pidPtr[0] || undefined
      if (pid === process.pid) return null
      const root = this.resolveRootOwnerHwnd(hwnd)
      const classBuf = new Uint16Array(128)
      const classLen = w32.GetClassNameW(hwnd, classBuf, classBuf.length)
      const windowClass =
        classLen > 0 ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le') : undefined
      const titleBuf = new Uint16Array(256)
      const titleLen = w32.GetWindowTextW(hwnd, titleBuf, titleBuf.length)
      const title =
        titleLen > 0
          ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim()
          : undefined
      const procInfo = pid
        ? this.getProcessExeInfo(w32, pid)
        : { exePath: undefined, processName: undefined }
      const displayId =
        this.resolveExternalHwndDisplayId(w32, hwnd) ??
        (root !== hwnd ? this.resolveExternalHwndDisplayId(w32, root) : null) ??
        undefined
      return {
        hwnd: hwndStr,
        ...(root !== 0n ? { rootOwnerHwnd: root.toString() } : {}),
        ...(pid ? { pid } : {}),
        ...(procInfo.processName ? { processName: procInfo.processName } : {}),
        ...(windowClass ? { windowClass } : {}),
        ...(title ? { title } : {}),
        ...(displayId ? { displayId } : {}),
      }
    } catch {
      return null
    }
  }

  getWindowDisplayIdByHwnd(
    hwndStr: string,
    options?: { requireForeground?: boolean }
  ): string | null {
    if (!hwndStr) return null
    const w32 = this.loadWin32()
    if (!w32) return null
    let hwnd: bigint
    try {
      hwnd = BigInt(hwndStr)
    } catch {
      return null
    }
    if (hwnd === 0n) return null
    if (options?.requireForeground) {
      try {
        if (BigInt(w32.GetForegroundWindow()) !== hwnd) return null
      } catch {
        return null
      }
    }
    return this.resolveExternalHwndDisplayId(w32, hwnd)
  }

  /**
   * 解析当前聚焦外部前台窗口所在的显示器，
   * 包括 `getFocusedWindowFrame()` 会跳过的无边框全屏应用和模态对话框。
   */
  getFocusedWindowDisplayId(): string | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const hwnd = BigInt(w32.GetForegroundWindow())
      return this.resolveExternalHwndDisplayId(w32, hwnd)
    } catch {
      return null
    }
  }

  /**
   * 获取当前前台外部窗口（包括模态对话框、弹出子窗、浮动工具窗与无边框全屏应用）的焦点恢复目标，
   * 排除本进程壳层窗口以及桌面/任务栏/输入法等系统瞬态表面。
   */
  getFocusedExternalWindowTarget(): {
    hwnd: string
    rootOwnerHwnd?: string
    displayId?: string
  } | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const rawFg = BigInt(w32.GetForegroundWindow())
      if (
        rawFg === 0n ||
        !w32.IsWindow(rawFg) ||
        !w32.IsWindowVisible(rawFg) ||
        w32.IsIconic(rawFg)
      ) {
        return null
      }

      const pidPtr = [0]
      w32.GetWindowThreadProcessId(rawFg, pidPtr)
      if (pidPtr[0] === process.pid) return null

      if (w32.DwmGetWindowAttribute) {
        const cloakedPtr = [0]
        const hr = w32.DwmGetWindowAttribute(rawFg, DWMWA_CLOAKED, cloakedPtr, 4)
        if (hr === 0 && cloakedPtr[0] !== 0) return null
      }

      const classBuf = new Uint16Array(128)
      const classLen = w32.GetClassNameW(rawFg, classBuf, classBuf.length)
      const windowClass =
        classLen > 0 ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le') : ''
      if (
        IGNORED_WINDOW_CLASSES.has(windowClass) ||
        windowClass === 'IME' ||
        windowClass === 'MSCTFIME UI' ||
        windowClass === '#32768'
      ) {
        return null
      }

      const titleBuf = new Uint16Array(256)
      const titleLen = w32.GetWindowTextW(rawFg, titleBuf, titleBuf.length)
      const title =
        titleLen > 0 ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim() : ''
      if (title && IGNORED_WINDOW_TITLES.has(title)) return null

      const root = this.resolveRootOwnerHwnd(rawFg)
      const rootOwnerHwnd = root !== 0n && root !== rawFg ? root.toString() : undefined
      const displayId =
        this.resolveExternalHwndDisplayId(w32, rawFg) ??
        (root !== 0n && root !== rawFg ? this.resolveExternalHwndDisplayId(w32, root) : null) ??
        undefined

      return {
        hwnd: rawFg.toString(),
        ...(rootOwnerHwnd ? { rootOwnerHwnd } : {}),
        ...(displayId ? { displayId } : {}),
      }
    } catch {
      return null
    }
  }

  getMostRecentAliveExternalHwnd(): string | null {
    for (const hwnd of this.mruState.order) {
      if (!this.mruState.minimized.has(hwnd) && this.isExternalWindowAlive(hwnd)) {
        return hwnd
      }
    }
    const candidate = this.listOpenWindowsFast().find(
      (w) => !w.isMinimized && !w.isSuperagent && this.isExternalWindowAlive(w.hwnd)
    )
    return candidate?.hwnd ?? null
  }

  focusWindow(hwndStr: string): boolean {
    this.invalidateFastWindowsCache()
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      const targetHung = Boolean(w32.IsHungAppWindow?.(hwnd))
      if (w32.IsIconic(hwnd)) {
        if (targetHung && w32.ShowWindowAsync) {
          w32.ShowWindowAsync(hwnd, SW_RESTORE)
        } else {
          w32.ShowWindow(hwnd, SW_RESTORE)
        }
      }
      let target = hwnd
      if (!targetHung && w32.GetLastActivePopup) {
        try {
          const popup = BigInt(w32.GetLastActivePopup(hwnd))
          if (popup !== 0n && w32.IsWindowVisible(popup)) {
            target = popup
          }
        } catch {
          target = hwnd
        }
      }
      const curTid = Number(w32.GetCurrentThreadId())
      const fgHwnd = BigInt(w32.GetForegroundWindow())
      const fgHung = fgHwnd !== 0n && Boolean(w32.IsHungAppWindow?.(fgHwnd))
      const pidPtr = [0]
      const fgTid =
        !targetHung && !fgHung && fgHwnd
          ? Number(w32.GetWindowThreadProcessId(fgHwnd, pidPtr))
          : 0
      const attached =
        fgTid !== 0 && fgTid !== curTid
          ? Boolean(w32.AttachThreadInput(curTid, fgTid, true))
          : false
      let ok = false
      try {
        try {
          w32.AllowSetForegroundWindow(ASFW_ANY)
        } catch {
          // 忽略
        }
        w32.BringWindowToTop(target)
        ok = Boolean(w32.SetForegroundWindow(target))
        if (!targetHung && BigInt(w32.GetForegroundWindow()) !== target) {
          w32.SwitchToThisWindow(target, true)
          const nowFg = BigInt(w32.GetForegroundWindow())
          ok = ok || nowFg === target || nowFg === hwnd
        }
      } finally {
        if (attached) {
          try {
            w32.AttachThreadInput(curTid, fgTid, false)
          } catch {
            // 忽略
          }
        }
      }
      if (ok) {
        this.recordWindowForeground(hwndStr)
      }
      return ok
    } catch {
      return false
    }
  }

  closeWindow(hwndStr: string): boolean {
    this.invalidateFastWindowsCache()
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      return Boolean(w32.PostMessageW(hwnd, WM_CLOSE, 0n, 0n))
    } catch {
      return false
    }
  }

  minimizeWindow(hwndStr: string): boolean {
    this.invalidateFastWindowsCache()
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    try {
      this.clearWindowSettleTimer(hwndStr)
      this.dwmFramePadCache.delete(hwndStr)
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      const ok = Boolean(
        w32.IsHungAppWindow?.(hwnd) && w32.ShowWindowAsync
          ? w32.ShowWindowAsync(hwnd, SW_MINIMIZE)
          : w32.ShowWindow(hwnd, SW_MINIMIZE)
      )
      this.recordWindowMinimized(hwndStr)
      return ok || Boolean(w32.IsIconic(hwnd))
    } catch {
      return false
    }
  }

  maximizeWindow(hwndStr: string): boolean {
    this.invalidateFastWindowsCache()
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    try {
      this.clearWindowSettleTimer(hwndStr)
      this.dwmFramePadCache.delete(hwndStr)
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      if (w32.IsHungAppWindow?.(hwnd) && w32.ShowWindowAsync) {
        w32.ShowWindowAsync(hwnd, SW_MAXIMIZE)
      } else {
        w32.ShowWindow(hwnd, SW_MAXIMIZE)
      }
      this.focusWindow(hwndStr)
      return Boolean(w32.IsZoomed(hwnd))
    } catch {
      return false
    }
  }

  restoreWindow(hwndStr: string): boolean {
    this.invalidateFastWindowsCache()
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    try {
      this.clearWindowSettleTimer(hwndStr)
      this.dwmFramePadCache.delete(hwndStr)
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      const ok = Boolean(
        w32.IsHungAppWindow?.(hwnd) && w32.ShowWindowAsync
          ? w32.ShowWindowAsync(hwnd, SW_RESTORE)
          : w32.ShowWindow(hwnd, SW_RESTORE)
      )
      this.recordWindowRestored(hwndStr)
      return ok
    } catch {
      return false
    }
  }

  isWindowMaximized(hwndStr: string): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      return Boolean(w32.IsWindow(hwnd) && w32.IsZoomed(hwnd))
    } catch {
      return false
    }
  }

  // ---- Alt+Tab 低级钩子辅助进程 ----
  getAltTabHookStatus(): AltTabHookStatus {
    return {
      supported: process.platform === 'win32',
      running: Boolean(this.hookState.proc && this.hookState.ready),
      enabled: this.hookState.enabled,
      binaryPath: this.hookState.binaryPath || undefined,
      message: this.hookState.message,
    }
  }

  private broadcastAltTabStatus(): void {
    this.ownerCtx.gateway.broadcast('os:alt-tab-status', this.getAltTabHookStatus())
  }

  private sendHookCmd(cmd: string): boolean {
    const proc = this.hookState.proc
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false
    try {
      proc.stdin.write(`${cmd}\n`)
      return true
    } catch {
      return false
    }
  }

  private syncHookAuxiliaryState(): void {
    this.sendHookCmd(this.winDState.enabled ? 'wind-resume' : 'wind-pause')
    this.sendHookCmd(this.winEState.enabled ? 'wine-resume' : 'wine-pause')
    this.sendHookCmd(this.winSState.enabled ? 'wins-resume' : 'wins-pause')
    this.sendHookCmd(this.winWState.enabled ? 'winw-resume' : 'winw-pause')
    this.sendHookCmd(this.tilingWinState.enabled ? 'tiling-resume' : 'tiling-pause')
    this.sendHookCmd(this.winArrowState.enabled ? 'winarrow-resume' : 'winarrow-pause')
    this.sendHookCmd('appbar-clear')
    for (const entry of this.appBarState.entries.values()) {
      if (entry.registeredHwnd !== 0n) {
        this.sendHookCmd(`appbar-track ${entry.registeredHwnd.toString()}`)
      }
    }
    this.sendOverlayClickCatcher()
    this.syncTaskbarHookTracking()
  }

  /**
   * 启用原生鼠标钩子的外部点击检测器：在 `overlayHwnd` 及 `keepHwnds` 中所有窗口之外
   * 按下鼠标键时会报告 `outside-click`。传入 `null` 可停用。
   */
  setOverlayClickCatcher(overlayHwnd: string | null, keepHwnds: string[] = []): void {
    this.overlayClickCatcher = overlayHwnd ? { overlayHwnd, keepHwnds: [...keepHwnds] } : null
    this.sendOverlayClickCatcher()
  }

  private sendOverlayClickCatcher(): void {
    const catcher = this.overlayClickCatcher
    if (!catcher) {
      this.sendHookCmd('overlay-disarm')
      return
    }
    this.sendHookCmd(['overlay-arm', catcher.overlayHwnd, ...catcher.keepHwnds].join(' '))
  }

  isWinEHotkeysEnabled(): boolean {
    return this.winEState.enabled
  }

  setWinEHotkeysEnabled(enabled: boolean): void {
    this.winEState.enabled = enabled
    this.sendHookCmd(enabled ? 'wine-resume' : 'wine-pause')
  }

  isWinSHotkeysEnabled(): boolean {
    return this.winSState.enabled
  }

  setWinSHotkeysEnabled(enabled: boolean): void {
    this.winSState.enabled = enabled
    this.sendHookCmd(enabled ? 'wins-resume' : 'wins-pause')
  }

  isWinWHotkeysEnabled(): boolean {
    return this.winWState.enabled
  }

  setWinWHotkeysEnabled(enabled: boolean): void {
    this.winWState.enabled = enabled
    this.sendHookCmd(enabled ? 'winw-resume' : 'winw-pause')
  }

  isTilingWinHotkeysEnabled(): boolean {
    return this.tilingWinState.enabled
  }

  setTilingWinHotkeysEnabled(enabled: boolean): void {
    this.tilingWinState.enabled = enabled
    this.sendHookCmd(enabled ? 'tiling-resume' : 'tiling-pause')
  }

  isWinArrowHotkeysEnabled(): boolean {
    return this.winArrowState.enabled
  }

  setWinArrowHotkeysEnabled(enabled: boolean): void {
    this.winArrowState.enabled = enabled
    this.sendHookCmd(enabled ? 'winarrow-resume' : 'winarrow-pause')
  }

  startAltTabHook(
    binaryPath: string,
    onEvent: (ev: AltTabHookEvent) => void,
    options?: {
      pauseAltTab?: boolean
      pauseWinD?: boolean
      enableTilingWin?: boolean
      enableWinArrow?: boolean
      enableWinE?: boolean
      enableWinS?: boolean
      enableWinW?: boolean
    }
  ): AltTabHookStatus {
    this.hookState.binaryPath = binaryPath
    this.hookState.onEvent = onEvent
    const initialEnabled = !options?.pauseAltTab
    this.winDState.enabled = !options?.pauseWinD
    if (options?.enableWinE !== undefined) {
      this.winEState.enabled = Boolean(options.enableWinE)
    }
    if (options?.enableWinS !== undefined) {
      this.winSState.enabled = Boolean(options.enableWinS)
    }
    if (options?.enableWinW !== undefined) {
      this.winWState.enabled = Boolean(options.enableWinW)
    }
    if (options?.enableTilingWin !== undefined) {
      this.tilingWinState.enabled = Boolean(options.enableTilingWin)
    }
    if (options?.enableWinArrow !== undefined) {
      this.winArrowState.enabled = Boolean(options.enableWinArrow)
    }

    if (process.platform !== 'win32') {
      this.hookState.message = '当前平台不支持 Win32 WH_KEYBOARD_LL'
      return this.getAltTabHookStatus()
    }
    if (!fs.existsSync(binaryPath)) {
      this.hookState.enabled = false
      this.hookState.message = `未找到原生钩子程序: ${binaryPath}（请运行 pnpm build:native-hook）`
      this.broadcastAltTabStatus()
      return this.getAltTabHookStatus()
    }
    if (this.isRealWin32MutationBlocked()) {
      this.hookState.enabled = false
      this.hookState.message = '测试环境已隔离全局 Win32 键盘钩子进程'
      this.broadcastAltTabStatus()
      return this.getAltTabHookStatus()
    }
    if (this.hookState.proc) {
      this.hookState.enabled = initialEnabled
      this.sendHookCmd(initialEnabled ? 'resume' : 'pause')
      this.syncHookAuxiliaryState()
      this.hookState.message = initialEnabled
        ? '已接管 Alt+Tab 窗口切换'
        : 'Alt+Tab 钩子已暂停（WinEvent 布局监听运行中）'
      this.broadcastAltTabStatus()
      return this.getAltTabHookStatus()
    }

    try {
      // detached: true 使 sa-key-hook.exe 处于独立进程组，防止开发控制台的 Ctrl+C
      // 在看门狗恢复 Windows 任务栏/AppBar 状态之前将其终止
      const child = spawn(binaryPath, [String(process.pid)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
        detached: true,
      })
      child.unref()
      this.hookState.proc = child
      this.hookState.enabled = initialEnabled
      this.hookState.ready = false
      this.hookState.stdoutBuf = ''
      this.hookState.message = '正在启动 Win32 钩子进程...'

      if (!initialEnabled) {
        this.sendHookCmd('pause')
      }
      this.syncHookAuxiliaryState()

      child.stdout.on('data', (chunk: Buffer) => {
        this.hookState.stdoutBuf += chunk.toString('utf8')
        let nlIdx = this.hookState.stdoutBuf.indexOf('\n')
        while (nlIdx >= 0) {
          const line = this.hookState.stdoutBuf.slice(0, nlIdx).trim()
          this.hookState.stdoutBuf = this.hookState.stdoutBuf.slice(nlIdx + 1)
          if (line) {
            try {
              const ev = JSON.parse(line) as AltTabHookEvent
              if (ev.type === 'ready') {
                this.hookState.ready = true
                this.hookState.message = this.hookState.enabled
                  ? '已接管 Alt+Tab 窗口切换'
                  : 'Alt+Tab 钩子已暂停（使用系统原生切换）'
                this.syncHookAuxiliaryState()
                this.broadcastAltTabStatus()
              } else if (ev.type === 'error') {
                this.hookState.message = `钩子错误: ${ev.message}`
                this.broadcastAltTabStatus()
              }
              this.hookState.onEvent?.(ev)
            } catch {
              // 忽略格式错误的行
            }
          }
          nlIdx = this.hookState.stdoutBuf.indexOf('\n')
        }
      })

      child.on('exit', () => {
        if (this.hookState.proc === child) {
          this.hookState.proc = null
          this.hookState.ready = false
          this.hookState.message = 'Alt+Tab 钩子进程已退出（恢复系统原生切换）'
          this.broadcastAltTabStatus()
        }
      })

      child.on('error', (err) => {
        if (this.hookState.proc === child) {
          this.hookState.proc = null
          this.hookState.ready = false
          this.hookState.message = `钩子启动失败: ${err.message}`
          this.broadcastAltTabStatus()
        }
      })

      this.broadcastAltTabStatus()
    } catch (err) {
      this.hookState.message = `钩子启动异常: ${err instanceof Error ? err.message : String(err)}`
      this.broadcastAltTabStatus()
    }
    return this.getAltTabHookStatus()
  }

  stopAltTabHook(): void {
    this.setTaskbarGuardEvent(this.loadWin32ForMutation(), false)
    const proc = this.hookState.proc
    this.hookState.proc = null
    this.hookState.ready = false
    this.hookState.enabled = false
    if (proc) {
      try {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write('quit\n')
          proc.stdin.end()
        }
      } catch {
        // 忽略
      }
      const killTimer = setTimeout(() => {
        try {
          if (!proc.killed) proc.kill()
        } catch {
          // 忽略
        }
      }, 1500)
      killTimer.unref?.()
    }
    this.hookState.message = 'Alt+Tab 接管已停止（使用系统原生切换）'
    this.broadcastAltTabStatus()
  }

  resetAltTabHookSession(): void {
    this.sendHookCmd('reset')
  }

  async setAltTabHookEnabled(enabled: boolean): Promise<AltTabHookStatus> {
    this.hookState.enabled = enabled
    if (enabled) {
      if (!this.hookState.proc && this.hookState.binaryPath && this.hookState.onEvent) {
        this.startAltTabHook(this.hookState.binaryPath, this.hookState.onEvent)
      } else {
        this.sendHookCmd('resume')
        this.hookState.message = this.hookState.ready
          ? '已接管 Alt+Tab 窗口切换'
          : 'Alt+Tab 接管已开启（待钩子就绪）'
      }
    } else {
      this.sendHookCmd('pause')
      this.hookState.message = 'Alt+Tab 接管已暂停（使用系统原生切换）'
    }

    const cfg = this.ownerCtx.get('configPatch')
    if (cfg) {
      await cfg.applyPatch((p) => {
        p.altTabTakeover = enabled
        return p
      }).catch(() => undefined)
    }

    this.broadcastAltTabStatus()
    return this.getAltTabHookStatus()
  }

  moveWindow(hwndStr: string, rect: { x: number; y: number; w: number; h: number }): boolean {
    const w32 = this.loadWin32ForMutation()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      return Boolean(
        w32.SetWindowPos(
          hwnd,
          0n,
          Math.round(rect.x),
          Math.round(rect.y),
          Math.round(rect.w),
          Math.round(rect.h),
          SWP_NOACTIVATE
        )
      )
    } catch {
      return false
    }
  }

  async scanApplications(): Promise<OsAppInfo[]> {
    if (Date.now() - this.appCache.ts < 60_000 && this.appCache.apps.length > 0) {
      for (const app of this.appCache.apps) {
        if (!app.icon && this.iconCache.has(app.path)) {
          app.icon = this.iconCache.get(app.path) ?? undefined
        }
      }
      return this.appCache.apps
    }
    const apps: OsAppInfo[] = []

    if (process.platform === 'win32') {
      const builtins: Array<[string, string]> = [
        ['记事本 (Notepad)', 'notepad.exe'],
        ['计算器 (Calculator)', 'calc.exe'],
        ['终端 (Windows Terminal)', 'wt.exe'],
        ['PowerShell', 'powershell.exe'],
        ['文件资源管理器', 'explorer.exe'],
        ['画图 (Paint)', 'mspaint.exe'],
        ['任务管理器', 'taskmgr.exe'],
        ['控制面板', 'control.exe'],
        ['系统设置', 'ms-settings:'],
      ]
      for (const [name, target] of builtins) {
        apps.push({ id: `sys:${target}`, name, path: target, category: 'system' })
      }

      const startDirs = [
        path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        path.join(os.homedir(), 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
      ]
      const seen = new Set<string>()
      for (const dir of startDirs) {
        await this.collectShortcuts(dir, apps, seen, 0)
      }
    } else if (process.platform === 'darwin') {
      for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
        if (!fs.existsSync(dir)) continue
        const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
        for (const item of items) {
          if (item.name.endsWith('.app')) {
            apps.push({
              id: `mac:${item.name}`,
              name: item.name.replace(/\.app$/, ''),
              path: path.join(dir, item.name),
              category: 'app',
            })
          }
        }
      }
    }

    apps.sort((a, b) => a.name.localeCompare(b.name))
    const finalApps = apps.slice(0, 300)
    for (const app of finalApps) {
      if (this.iconCache.has(app.path)) {
        app.icon = this.iconCache.get(app.path) ?? undefined
      }
    }
    this.appCache.ts = Date.now()
    this.appCache.apps = finalApps
    return this.appCache.apps
  }

  private resolveSystemAppIconTarget(target: string): string | null {
    if (process.platform !== 'win32') return null
    const sysRoot = process.env.SystemRoot || 'C:\\Windows'
    const sys32 = path.join(sysRoot, 'System32')
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    const lower = target.toLowerCase()
    const candidates: string[] = []

    if (lower === 'notepad.exe' || lower === 'calc.exe' || lower === 'mspaint.exe' || lower === 'control.exe') {
      candidates.push(path.join(sys32, lower))
    } else if (lower === 'taskmgr.exe') {
      candidates.push(path.join(sys32, 'Taskmgr.exe'))
    } else if (lower === 'explorer.exe') {
      candidates.push(path.join(sysRoot, 'explorer.exe'))
    } else if (lower === 'powershell.exe') {
      candidates.push(path.join(sys32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
    } else if (lower === 'wt.exe') {
      candidates.push(
        path.join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe'),
        path.join(sys32, 'cmd.exe')
      )
    } else if (lower === 'ms-settings:') {
      candidates.push(path.join(sysRoot, 'ImmersiveControlPanel', 'SystemSettings.exe'))
    }

    for (const c of candidates) {
      if (fs.existsSync(c)) return c
    }
    return null
  }

  private hiconToPngDataUrl(w32: Win32Bindings, hIcon: bigint): string | null {
    return convertHiconToPngDataUrl(w32, hIcon)
  }

  private async extractWin32IconDataUrl(
    filePath: string,
    iconIndex = 0,
    allowShellFallback = true
  ): Promise<string | null> {
    const w32 = this.loadWin32()
    if (!w32 || !filePath || isUncOrNetworkPath(filePath)) return null
    const ext = path.extname(filePath).toLowerCase()
    const isIconResource = ICON_RESOURCE_EXTS.has(ext)
    let hIcon = 0n
    try {
      if (isIconResource) {
        const ph = [0n]
        const pid = [0]
        const n = Number(
          await callKoffiAsync<number>(w32.PrivateExtractIconsW, filePath, iconIndex, 64, 64, ph, pid, 1, 0)
        )
        if (n > 0 && n !== 0xffffffff && ph[0] !== 0n) {
          hIcon = BigInt(ph[0])
        }
        if (hIcon === 0n && w32.ExtractIconExW) {
          const large = [0n]
          const small = [0n]
          await callKoffiAsync<number>(w32.ExtractIconExW, filePath, iconIndex, large, small, 1)
          const lH = BigInt(large[0] || 0n)
          const sH = BigInt(small[0] || 0n)
          if (lH !== 0n) {
            hIcon = lH
            if (sH !== 0n) w32.DestroyIcon(sH)
          } else if (sH !== 0n) {
            hIcon = sH
          }
        }
      }
      if (allowShellFallback && hIcon === 0n && w32.SHGetFileInfoW && !isIconResource) {
        const shfi = {
          hIcon: 0n,
          iIcon: 0,
          dwAttributes: 0,
          szDisplayName: new Uint16Array(260),
          szTypeName: new Uint16Array(80),
        }
        w32.SHGetFileInfoW(filePath, 0, shfi, w32.shfiSize, 0x100 /* SHGFI_ICON */)
        if (shfi.hIcon) {
          hIcon = BigInt(shfi.hIcon)
        }
      }
      if (hIcon === 0n) return null
      return this.hiconToPngDataUrl(w32, hIcon)
    } catch {
      return null
    } finally {
      if (hIcon !== 0n) {
        try {
          w32.DestroyIcon(hIcon)
        } catch {
          // 忽略
        }
      }
    }
  }

  private async tryExtractFileIcon(filePath: string, iconIndex = 0): Promise<string | null> {
    if (!filePath || isUncOrNetworkPath(filePath)) return null
    const electronApp = this.electronDeps.app
    const hasElectronFallback = typeof electronApp?.getFileIcon === 'function'
    if (process.platform === 'win32') {
      const nativeUrl = await this.extractWin32IconDataUrl(filePath, iconIndex, !hasElectronFallback)
      if (nativeUrl) return nativeUrl
    }
    if (!hasElectronFallback || !electronApp?.getFileIcon) return null
    try {
      const iconPromise = Promise.resolve(electronApp.getFileIcon(filePath, { size: 'normal' }))
        .then((img) => (img.isEmpty() ? null : img.toDataURL()))
        .catch(() => null)
      return await withTimeout(iconPromise, ELECTRON_ICON_TIMEOUT_MS, null)
    } catch {
      return null
    }
  }

  private putIconCache(key: string, value: string | null): void {
    if (this.iconCache.has(key)) {
      this.iconCache.delete(key)
    } else if (this.iconCache.size >= ICON_CACHE_MAX) {
      const oldest = this.iconCache.keys().next().value
      if (oldest !== undefined) this.iconCache.delete(oldest)
    }
    this.iconCache.set(key, value)
  }

  private async resolveSingleAppIcon(target: string): Promise<string | null> {
    if (this.iconCache.has(target)) {
      const cached = this.iconCache.get(target) ?? null
      this.putIconCache(target, cached)
      return cached
    }
    const existing = this.inFlightIcons.get(target)
    if (existing) return existing

    const task = (async (): Promise<string | null> => {
      if (isUncOrNetworkPath(target)) {
        this.putIconCache(target, null)
        return null
      }

      let url: string | null = null
      const lower = target.toLowerCase()

      if (process.platform === 'win32' && lower.endsWith('.lnk')) {
        try {
          await yieldToEventLoop()
          const link = this.electronDeps.shell?.readShortcutLink?.(target)
          if (link) {
            if (link.icon && (await fileExistsAsync(link.icon))) {
              url = await this.tryExtractFileIcon(link.icon, link.iconIndex ?? 0)
            }
            if (!url && link.target && (await fileExistsAsync(link.target))) {
              url = await this.tryExtractFileIcon(link.target, 0)
            }
          }
        } catch {
          // 回退为直接从 .lnk 快捷方式读取图标
        }
        if (!url) {
          url = await this.tryExtractFileIcon(target, 0)
        }
      } else if (lower.endsWith(':') || (!path.isAbsolute(target) && process.platform === 'win32')) {
        const resolved = this.resolveSystemAppIconTarget(target)
        if (resolved) {
          url = await this.tryExtractFileIcon(resolved, 0)
        }
      } else {
        url = await this.tryExtractFileIcon(target, 0)
      }

      this.putIconCache(target, url)
      return url
    })().finally(() => {
      this.inFlightIcons.delete(target)
    })

    this.inFlightIcons.set(target, task)
    return task
  }

  async getAppIcons(targets: string[]): Promise<Record<string, string>> {
    const result: Record<string, string> = {}
    if (!Array.isArray(targets) || targets.length === 0) return result
    const unique = Array.from(
      new Set(targets.filter((t): t is string => typeof t === 'string' && t.length > 0))
    ).slice(0, APP_ICON_BATCH_MAX)
    if (unique.length === 0) return result

    let nextIndex = 0
    const workerCount = Math.min(APP_ICON_CONCURRENCY, unique.length)
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextIndex < unique.length) {
          const target = unique[nextIndex++]
          await yieldToEventLoop()
          const url = await this.resolveSingleAppIcon(target)
          if (url) {
            result[target] = url
          }
        }
      })
    )

    if (this.appCache.apps.length > 0 && Object.keys(result).length > 0) {
      for (const app of this.appCache.apps) {
        const icon = result[app.path]
        if (icon) app.icon = icon
      }
    }
    return result
  }

  private async collectShortcuts(
    dir: string,
    out: OsAppInfo[],
    seen: Set<string>,
    depth: number
  ): Promise<void> {
    if (depth > 3 || out.length > 260 || !fs.existsSync(dir)) return
    const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const item of items) {
      if (out.length > 260) return
      const full = path.join(dir, item.name)
      if (item.isDirectory()) {
        await this.collectShortcuts(full, out, seen, depth + 1)
      } else if (item.name.toLowerCase().endsWith('.lnk')) {
        const name = item.name.slice(0, -4)
        const key = name.toLowerCase()
        if (seen.has(key) || /uninstall|卸载|readme|help/i.test(name)) continue
        seen.add(key)
        out.push({ id: `lnk:${key}`, name, path: full, category: 'shortcut' })
      }
    }
  }

  async launchApp(target: string): Promise<boolean> {
    if (!target) return false
    try {
      if (target.startsWith('ms-settings:') || target.endsWith('.lnk')) {
        if (this.electronDeps.shell) {
          await this.electronDeps.shell.openPath(target)
          return true
        }
      }
      if (/^https?:\/\//i.test(target)) {
        return this.openExternal(target)
      }
      if (process.platform === 'darwin' && target.endsWith('.app')) {
        spawn('open', [target], { detached: true, stdio: 'ignore' }).unref()
        return true
      }
      const child = spawn(target, [], { detached: true, stdio: 'ignore', shell: target.includes(' ') })
      child.unref()
      return true
    } catch {
      if (this.electronDeps.shell) {
        const res = await this.electronDeps.shell.openPath(target)
        return res === ''
      }
      return false
    }
  }

  async openExternal(url: string): Promise<boolean> {
    if (!/^https?:\/\//i.test(url) && !/^mailto:/i.test(url) && !/^ms-settings:/i.test(url)) {
      throw new Error(`Unsupported external URL scheme: ${url}`)
    }
    if (this.electronDeps.shell) {
      await this.electronDeps.shell.openExternal(url)
      return true
    }
    return false
  }

  async openPath(targetPath: string): Promise<boolean> {
    if (!targetPath) return false
    if (this.electronDeps.shell) {
      const err = await this.electronDeps.shell.openPath(targetPath)
      if (err === '') return true
    }
    return this.launchApp(targetPath)
  }

  showItemInFolder(targetPath: string): boolean {
    if (!targetPath || !this.electronDeps.shell?.showItemInFolder) return false
    try {
      this.electronDeps.shell.showItemInFolder(targetPath)
      return true
    } catch {
      return false
    }
  }

  async trashItem(targetPath: string): Promise<boolean> {
    if (!targetPath || !this.electronDeps.shell?.trashItem) return false
    try {
      await this.electronDeps.shell.trashItem(targetPath)
      return true
    } catch {
      return false
    }
  }

  async getFileIconDataUrl(targetPath: string): Promise<string | null> {
    if (!targetPath) return null
    const ext = path.extname(targetPath).toLowerCase()
    const cacheKey =
      !ext || PER_FILE_ICON_EXTS.has(ext)
        ? `file:${targetPath.toLowerCase()}`
        : `file-ext:${ext}`
    if (this.iconCache.has(cacheKey)) {
      const cached = this.iconCache.get(cacheKey) ?? null
      this.putIconCache(cacheKey, cached)
      return cached
    }
    const url = await this.tryExtractFileIcon(targetPath, 0)
    this.putIconCache(cacheKey, url)
    return url
  }

  async listLogicalDrives(): Promise<ExplorerDriveInfo[]> {
    const driveTypeMap: Record<number, ExplorerDriveType> = {
      2: 'removable',
      3: 'fixed',
      4: 'network',
      5: 'cdrom',
      6: 'ram',
    }

    if (process.platform === 'win32') {
      const w32 = this.loadWin32()
      const letters: string[] = []
      if (w32?.GetLogicalDrives) {
        try {
          const mask = Number(w32.GetLogicalDrives()) >>> 0
          for (let i = 0; i < 26; i++) {
            if ((mask & (1 << i)) !== 0) {
              letters.push(String.fromCharCode(65 + i))
            }
          }
        } catch {
          // 回退到盘符探测
        }
      }
      if (letters.length === 0) {
        const candidates = Array.from({ length: 26 }, (_, i) => String.fromCharCode(65 + i))
        const probes = await Promise.all(
          candidates.map((letter) =>
            fsp
              .access(`${letter}:\\`)
              .then(() => letter)
              .catch(() => null)
          )
        )
        for (const letter of probes) {
          if (letter) letters.push(letter)
        }
      }

      const oldMode = [0]
      let changedErrorMode = false
      if (w32?.SetThreadErrorMode) {
        try {
          changedErrorMode = Boolean(w32.SetThreadErrorMode(SEM_FAILCRITICALERRORS, oldMode))
        } catch {
          changedErrorMode = false
        }
      }

      const metaList: Array<{
        letter: string
        rootPath: string
        driveType: ExplorerDriveType
        label: string
        fileSystem?: string
      }> = []
      try {
        for (const letter of letters) {
          const rootPath = `${letter}:\\`
          let driveType: ExplorerDriveType = 'fixed'
          let label = ''
          let fileSystem: string | undefined
          if (w32?.GetDriveTypeW) {
            try {
              driveType = driveTypeMap[Number(w32.GetDriveTypeW(rootPath))] ?? 'unknown'
            } catch {
              driveType = 'unknown'
            }
          }
          // 跳过网络映射盘的同步 GetVolumeInformationW，避免断连 SMB 卷阻塞主进程数十秒
          if (w32?.GetVolumeInformationW && driveType !== 'network') {
            try {
              const volBuf = new Uint16Array(261)
              const fsBuf = new Uint16Array(65)
              const ok = Boolean(
                w32.GetVolumeInformationW(
                  rootPath,
                  volBuf,
                  volBuf.length,
                  null,
                  null,
                  null,
                  fsBuf,
                  fsBuf.length
                )
              )
              if (ok) {
                label = decodeUtf16Array(volBuf).trim()
                const fsName = decodeUtf16Array(fsBuf).trim()
                if (fsName) fileSystem = fsName
              }
            } catch {
              // 忽略光驱空盘或受限卷
            }
          }
          metaList.push({ letter, rootPath, driveType, label, fileSystem })
        }
      } finally {
        if (changedErrorMode && w32?.SetThreadErrorMode) {
          try {
            const ignored = [0]
            w32.SetThreadErrorMode(oldMode[0] >>> 0, ignored)
          } catch {
            // 忽略错误模式恢复异常
          }
        }
      }

      const spaceResults = await Promise.all(
        metaList.map((m) =>
          statfsWithTimeout(m.rootPath, m.driveType === 'network' ? 1200 : 3000)
        )
      )

      return metaList.map((m, idx) => {
        const defaultLabel =
          m.driveType === 'removable'
            ? '可移动磁盘'
            : m.driveType === 'network'
              ? '网络驱动器'
              : m.driveType === 'cdrom'
                ? '光驱'
                : '本地磁盘'
        const displayName = m.label ? `${m.label} (${m.letter}:)` : `${defaultLabel} (${m.letter}:)`
        return {
          id: m.rootPath,
          rootPath: m.rootPath,
          label: m.label || defaultLabel,
          displayName,
          fileSystem: m.fileSystem,
          driveType: m.driveType,
          totalBytes: spaceResults[idx]?.totalBytes,
          freeBytes: spaceResults[idx]?.freeBytes,
        }
      })
    }

    // 非 Windows 平台降级为根目录
    const { totalBytes, freeBytes } = await statfsWithTimeout('/', 3000)
    return [
      {
        id: '/',
        rootPath: '/',
        label: '根目录',
        displayName: '根目录 (/)',
        driveType: 'fixed',
        totalBytes,
        freeBytes,
      },
    ]
  }

  async searchFiles(query: string, limit = 10): Promise<OsFileInfo[]> {
    const q = query.trim()
    if (!q) return []

    const maxItems = Math.max(1, Math.min(30, limit))
    const TTL_MS = 60_000
    const MAX_INDEX = 2500

    if (Date.now() - this.fileCache.ts >= TTL_MS || this.fileCache.files.length === 0) {
      const skipDirs = new Set([
        'node_modules',
        '.git',
        '.trajectories',
        'out',
        'dist',
        '.vite',
        '__pycache__',
        '$recycle.bin',
      ])
      const roots = Array.from(
        new Set(
          [
            this.ownerCtx.hostDeps.repoRoot,
            path.join(os.homedir(), 'Desktop'),
            path.join(os.homedir(), 'Documents'),
            path.join(os.homedir(), 'Downloads'),
          ].filter(Boolean)
        )
      )
      const indexed: OsFileInfo[] = []
      const seenPaths = new Set<string>()
      const perRootCap = Math.max(400, Math.ceil(MAX_INDEX / Math.max(1, roots.length)))
      for (const root of roots) {
        const rootLimit = Math.min(MAX_INDEX, indexed.length + perRootCap)
        await this.collectFiles(root, indexed, seenPaths, skipDirs, 0, 3, rootLimit)
        if (indexed.length >= MAX_INDEX) break
      }
      this.fileCache.ts = Date.now()
      this.fileCache.files = indexed
    }

    const scored: Array<{ file: OsFileInfo; score: number }> = []
    for (const file of this.fileCache.files) {
      const nameScore = fuzzyMatchScore(file.name, q)
      let score = nameScore
      if (nameScore < 0 || nameScore > 15) {
        const rawPathScore = fuzzyMatchScore(file.path, q, {
          allowTypo: false,
          strictTightness: true,
        })
        const pathScore = rawPathScore >= 0 ? rawPathScore + 15 : -1
        score =
          nameScore >= 0 && pathScore >= 0
            ? Math.min(nameScore, pathScore)
            : nameScore >= 0
              ? nameScore
              : pathScore
      }
      if (score >= 0) scored.push({ file, score })
    }

    scored.sort((a, b) => a.score - b.score || a.file.name.length - b.file.name.length || a.file.name.localeCompare(b.file.name))
    return scored.slice(0, maxItems).map((s) => s.file)
  }

  private async collectFiles(
    dir: string,
    out: OsFileInfo[],
    seenPaths: Set<string>,
    skipDirs: ReadonlySet<string>,
    depth: number,
    maxDepth: number,
    maxIndex: number
  ): Promise<void> {
    if (depth > maxDepth || out.length >= maxIndex || !fs.existsSync(dir)) return
    const items = await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const item of items) {
      if (out.length >= maxIndex) return
      const name = item.name
      if (!name || name.startsWith('.')) continue
      const lower = name.toLowerCase()
      if (item.isDirectory() && skipDirs.has(lower)) continue
      const full = path.join(dir, name)
      const norm = path.normalize(full)
      if (seenPaths.has(norm)) continue
      seenPaths.add(norm)
      const isDir = item.isDirectory()
      const ext = !isDir ? path.extname(name).toLowerCase() || undefined : undefined
      out.push({ path: full, name, dir, isDir, ext })
      if (isDir && depth < maxDepth) {
        await this.collectFiles(full, out, seenPaths, skipDirs, depth + 1, maxDepth, maxIndex)
      }
    }
  }
}
