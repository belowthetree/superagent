import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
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
  TaskbarMode,
  TaskbarStatus,
} from '@superagent/shared'
import type { SwitcherNavDir } from './window-switcher'
import type { Win32MonitorInfo } from './display-registry'
import { findDisplayForRectPx, toWorkerWLocalRectPx } from '@superagent/shared'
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
  | { type: 'win-arrow'; dir: HyprDirection }
  | { type: 'ctrl-win-arrow'; dir: HyprDirection }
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

interface Win32Bindings {
  koffi: any
  FindWindowW: any
  FindWindowExW: any
  SendMessageTimeoutW: any
  PostMessageW: any
  EnumWindows: any
  EnumWindowsProto: any
  SetParent: any
  SetWindowPos: any
  BeginDeferWindowPos: any
  DeferWindowPos: any
  EndDeferWindowPos: any
  IsWindow: any
  IsWindowVisible: any
  IsIconic: any
  IsZoomed: any
  GetWindowTextW: any
  GetClassNameW: any
  GetWindowRect: any
  GetWindowLongPtrW: any
  GetWindow: any
  GetAncestor: any
  GetLastActivePopup: any
  GetForegroundWindow: any
  GetWindowThreadProcessId: any
  GetSystemMetrics: any
  AttachThreadInput: any
  AllowSetForegroundWindow: any
  BringWindowToTop: any
  SetForegroundWindow: any
  SwitchToThisWindow: any
  ShowWindow: any
  ShowWindowAsync: any
  GetCurrentThreadId: any
  OpenProcess: any
  CloseHandle: any
  QueryFullProcessImageNameW: any
  GetLogicalDrives: any
  GetDriveTypeW: any
  GetVolumeInformationW: any
  SetThreadErrorMode: any
  DwmGetWindowAttribute: any
  DwmGetWindowAttributeRect: any
  SHAppBarMessage: any
  SystemParametersInfoWGetRect: any
  PrivateExtractIconsW: any
  ExtractIconExW: any
  SHGetFileInfoW: any
  DestroyIcon: any
  GetIconInfo: any
  GetDC: any
  ReleaseDC: any
  GetObjectW: any
  GetDIBits: any
  DeleteObject: any
  appBarDataSize: number
  bitmapSize: number
  bihSize: number
  shfiSize: number
  monitorInfoExSize: number
  windowPlacementSize: number
  EnumDisplayMonitors: any
  MonitorEnumProc: any
  GetMonitorInfoW: any
  MonitorFromWindow: any
  MonitorFromRect: any
  GetWindowPlacement: any
  GetDpiForMonitor: any
}

function decodeUtf16Array(input: unknown): string {
  if (!input) return ''
  if (typeof input === 'string') return input
  let view: Uint16Array | null = null
  if (input instanceof Uint16Array) {
    view = input
  } else if (ArrayBuffer.isView(input)) {
    const bytes = input as ArrayBufferView
    view = new Uint16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2))
  } else if (Array.isArray(input)) {
    view = Uint16Array.from(input as number[])
  } else if (typeof input === 'object' && 'length' in (input as ArrayLike<unknown>)) {
    view = Uint16Array.from(Array.from(input as ArrayLike<number>))
  }
  if (!view || view.length === 0) return ''
  let end = view.length
  for (let i = 0; i < view.length; i++) {
    if (view[i] === 0) {
      end = i
      break
    }
  }
  if (end <= 0) return ''
  return Buffer.from(view.buffer, view.byteOffset, end * 2).toString('utf16le')
}

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
    }
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 4, 'ascii')
  data.copy(out, 8)
  out.writeUInt32BE(pngCrc32(out.subarray(4, 8 + data.length)), 8 + data.length)
  return out
}

function encodeRgbaToPng(w: number, h: number, rgba: Buffer): Buffer {
  const stride = w * 4 + 1
  const raw = Buffer.alloc(stride * h)
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOZORDER = 0x0004
const SWP_NOACTIVATE = 0x0010
const SWP_FRAMECHANGED = 0x0020
const SWP_NOOWNERZORDER = 0x0200
const HWND_TOP = 0
const HWND_BOTTOM = 1
const HWND_TOPMOST = -1
const SMTO_NORMAL = 0x0000
const SW_HIDE = 0
const SW_MAXIMIZE = 3
const SW_SHOW = 5
const SW_MINIMIZE = 6
const SW_SHOWMINNOACTIVE = 7
const SW_RESTORE = 9
const WM_CLOSE = 0x0010
const GWL_STYLE = -16
const GWL_EXSTYLE = -20
const WS_THICKFRAME = 0x00040000
const WS_MAXIMIZEBOX = 0x00010000
const WS_CAPTION = 0x00c00000
const WS_EX_TOPMOST = 0x00000008
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_APPWINDOW = 0x00040000
const WS_EX_NOACTIVATE = 0x08000000
const GW_OWNER = 4
const GA_ROOTOWNER = 3
const ASFW_ANY = 0xffffffff
const DWMWA_EXTENDED_FRAME_BOUNDS = 9
const DWMWA_CLOAKED = 14
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const ABM_NEW = 0x00
const ABM_REMOVE = 0x01
const ABM_QUERYPOS = 0x02
const ABM_SETPOS = 0x03
const ABM_GETSTATE = 0x04
const ABM_SETSTATE = 0x0a
const ABE_TOP = 1
const ABS_AUTOHIDE = 0x01
const SPI_GETWORKAREA = 0x0030
const WM_USER_APPBAR = 0x0400 + 101
const MONITOR_DEFAULTTONEAREST = 2
const MONITORINFOF_PRIMARY = 1
const MDT_EFFECTIVE_DPI = 0
const SM_XVIRTUALSCREEN = 76
const SM_YVIRTUALSCREEN = 77
const SM_CXVIRTUALSCREEN = 78
const SM_CYVIRTUALSCREEN = 79

const IGNORED_WINDOW_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow',
  'Windows.UI.Core.CoreWindow',
])

const DEFAULT_FLOATING_PROCESSES = new Set([
  'screenclippinghost',
  'snippingtool',
  'taskmgr',
  'calculatorapp',
])

const IGNORED_WINDOW_TITLES = new Set([
  'Program Manager',
  'Default IME',
  'MSCTFIME UI',
  'Windows Input Experience',
  'Microsoft Text Input Application',
  'superagent Desktop',
  'superagent TopBar',
  'superagent Overlay',
  'superagent AgentHome',
  'superagent Explorer',
  'superagent EdgeDock',
  'superagent Recovery',
])

const ICON_CACHE_MAX = 512
const SEM_FAILCRITICALERRORS = 0x0001
const PER_FILE_ICON_EXTS = new Set([
  '.exe',
  '.ico',
  '.lnk',
  '.msi',
  '.scr',
  '.cur',
  '.ani',
  '.dll',
])

async function statfsWithTimeout(
  targetPath: string,
  timeoutMs: number
): Promise<{ totalBytes?: number; freeBytes?: number }> {
  let timer: NodeJS.Timeout | null = null
  try {
    const stats = await Promise.race([
      fsp.statfs(targetPath),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('statfs timeout')), timeoutMs)
        timer.unref?.()
      }),
    ])
    const bsize = Number(stats.bsize)
    if (bsize > 0) {
      return {
        totalBytes: Number(stats.blocks) * bsize,
        freeBytes: Number(stats.bavail) * bsize,
      }
    }
    return {}
  } catch {
    return {}
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// 模块级缓存，防止测试和进程内 Cordis rebootHost() 时出现 koffi 结构体/原型重复定义错误
const cachedWin32State: { attempted: boolean; bindings: Win32Bindings | null; error?: string } = {
  attempted: false,
  bindings: null,
}

interface AppBarEntry {
  registeredHwnd: bigint
  heightDip: number
  rectPx: SimpleRect
  inEnforce: boolean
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
  private readonly clipboardState: { timer: NodeJS.Timeout | null; lastText: string } = {
    timer: null,
    lastText: '',
  }
  private readonly appCache: { ts: number; apps: OsAppInfo[] } = { ts: 0, apps: [] }
  private readonly fileCache: { ts: number; files: OsFileInfo[] } = { ts: 0, files: [] }
  private readonly iconCache = new Map<string, string | null>()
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
    lastDisplayBoundsPx: { left: number; top: number; right: number; bottom: number } | null
    lastTopReservedPx: number
    message: string
  } = {
    mode: 'native',
    flagsRead: false,
    prevAutoHideState: 0,
    autoHideChangedByUs: false,
    taskbarHiddenByUs: false,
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
  private overlayClickCatcher: { overlayHwnd: string; keepHwnds: string[] } | null = null
  private readonly windowSettleTimers = new Map<string, NodeJS.Timeout>()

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
      this.unregisterTopAppBar()
      this.restoreTaskbarOnExit()
      this.stopAltTabHook()
    }, 'os-bridge:cleanup')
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
      const w32 = this.loadWin32()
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

  private loadWin32(): Win32Bindings | null {
    if (process.platform !== 'win32') return null
    if (cachedWin32State.attempted) return cachedWin32State.bindings
    cachedWin32State.attempted = true
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const koffi = require('koffi')
      const user32 = koffi.load('user32.dll')
      const kernel32 = koffi.load('kernel32.dll')
      let shell32: any = null
      try {
        shell32 = koffi.load('shell32.dll')
      } catch {
        shell32 = null
      }
      let dwmapi: any = null
      try {
        dwmapi = koffi.load('dwmapi.dll')
      } catch {
        dwmapi = null
      }
      let shcore: any = null
      try {
        shcore = koffi.load('shcore.dll')
      } catch {
        shcore = null
      }
      const RECT = koffi.struct('SA_RECT', {
        left: 'int32',
        top: 'int32',
        right: 'int32',
        bottom: 'int32',
      })
      const POINT = koffi.struct('SA_POINT', {
        x: 'int32',
        y: 'int32',
      })
      const MONITORINFOEXW = koffi.struct('SA_MONITORINFOEXW', {
        cbSize: 'uint32',
        rcMonitor: 'SA_RECT',
        rcWork: 'SA_RECT',
        dwFlags: 'uint32',
        szDevice: koffi.array('uint16', 32),
      })
      const WINDOWPLACEMENT = koffi.struct('SA_WINDOWPLACEMENT', {
        length: 'uint32',
        flags: 'uint32',
        showCmd: 'uint32',
        ptMinPosition: 'SA_POINT',
        ptMaxPosition: 'SA_POINT',
        rcNormalPosition: 'SA_RECT',
      })
      const APPBARDATA = koffi.struct('SA_APPBARDATA', {
        cbSize: 'uint32',
        hWnd: 'uintptr_t',
        uCallbackMessage: 'uint32',
        uEdge: 'uint32',
        rc: 'SA_RECT',
        lParam: 'intptr_t',
      })
      const ICONINFO = koffi.struct('SA_ICONINFO', {
        fIcon: 'int32',
        xHotspot: 'uint32',
        yHotspot: 'uint32',
        hbmMask: 'uintptr_t',
        hbmColor: 'uintptr_t',
      })
      const BITMAP = koffi.struct('SA_BITMAP', {
        bmType: 'int32',
        bmWidth: 'int32',
        bmHeight: 'int32',
        bmWidthBytes: 'int32',
        bmPlanes: 'uint16',
        bmBitsPixel: 'uint16',
        bmBits: 'uintptr_t',
      })
      const BITMAPINFOHEADER = koffi.struct('SA_BITMAPINFOHEADER', {
        biSize: 'uint32',
        biWidth: 'int32',
        biHeight: 'int32',
        biPlanes: 'uint16',
        biBitCount: 'uint16',
        biCompression: 'uint32',
        biSizeImage: 'uint32',
        biXPelsPerMeter: 'int32',
        biYPelsPerMeter: 'int32',
        biClrUsed: 'uint32',
        biClrImportant: 'uint32',
      })
      const SHFILEINFOW = koffi.struct('SA_SHFILEINFOW', {
        hIcon: 'uintptr_t',
        iIcon: 'int32',
        dwAttributes: 'uint32',
        szDisplayName: koffi.array('uint16', 260),
        szTypeName: koffi.array('uint16', 80),
      })
      let gdi32: any = null
      try {
        gdi32 = koffi.load('gdi32.dll')
      } catch {
        gdi32 = null
      }
      const EnumWindowsProto = koffi.proto('bool __stdcall EnumWindowsProc(uintptr_t hwnd, intptr_t lParam)')
      const MonitorEnumProc = koffi.proto(
        'bool __stdcall MonitorEnumProc(uintptr_t hMonitor, uintptr_t hdcMonitor, uintptr_t lprcMonitor, intptr_t dwData)'
      )

      const bindings: Win32Bindings = {
        koffi,
        FindWindowW: user32.func('uintptr_t __stdcall FindWindowW(str16 lpClassName, str16 lpWindowName)'),
        FindWindowExW: user32.func(
          'uintptr_t __stdcall FindWindowExW(uintptr_t hwndParent, uintptr_t hwndChildAfter, str16 lpszClass, str16 lpszWindow)'
        ),
        SendMessageTimeoutW: user32.func(
          'intptr_t __stdcall SendMessageTimeoutW(uintptr_t hWnd, uint32 Msg, uintptr_t wParam, intptr_t lParam, uint32 fuFlags, uint32 uTimeout, uintptr_t* lpdwResult)'
        ),
        PostMessageW: user32.func(
          'bool __stdcall PostMessageW(uintptr_t hWnd, uint32 Msg, uintptr_t wParam, intptr_t lParam)'
        ),
        EnumWindows: user32.func('bool __stdcall EnumWindows(EnumWindowsProc* lpEnumFunc, intptr_t lParam)'),
        EnumWindowsProto,
        SetParent: user32.func('uintptr_t __stdcall SetParent(uintptr_t hWndChild, uintptr_t hWndNewParent)'),
        SetWindowPos: user32.func(
          'bool __stdcall SetWindowPos(uintptr_t hWnd, intptr_t hWndInsertAfter, int X, int Y, int cx, int cy, uint32 uFlags)'
        ),
        BeginDeferWindowPos: user32.func('uintptr_t __stdcall BeginDeferWindowPos(int nNumWindows)'),
        DeferWindowPos: user32.func(
          'uintptr_t __stdcall DeferWindowPos(uintptr_t hWinPosInfo, uintptr_t hWnd, intptr_t hWndInsertAfter, int x, int y, int cx, int cy, uint32 uFlags)'
        ),
        EndDeferWindowPos: user32.func('bool __stdcall EndDeferWindowPos(uintptr_t hWinPosInfo)'),
        IsWindow: user32.func('bool __stdcall IsWindow(uintptr_t hWnd)'),
        IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(uintptr_t hWnd)'),
        IsIconic: user32.func('bool __stdcall IsIconic(uintptr_t hWnd)'),
        IsZoomed: user32.func('bool __stdcall IsZoomed(uintptr_t hWnd)'),
        GetWindowTextW: user32.func('int __stdcall GetWindowTextW(uintptr_t hWnd, uint16* lpString, int nMaxCount)'),
        GetClassNameW: user32.func('int __stdcall GetClassNameW(uintptr_t hWnd, uint16* lpClassName, int nMaxCount)'),
        GetWindowRect: user32.func('bool __stdcall GetWindowRect(uintptr_t hWnd, _Out_ SA_RECT* lpRect)'),
        GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)'),
        GetWindow: user32.func('uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32 uCmd)'),
        GetAncestor: user32.func('uintptr_t __stdcall GetAncestor(uintptr_t hWnd, uint32 gaFlags)'),
        GetLastActivePopup: user32.func('uintptr_t __stdcall GetLastActivePopup(uintptr_t hWnd)'),
        GetForegroundWindow: user32.func('uintptr_t __stdcall GetForegroundWindow()'),
        GetWindowThreadProcessId: user32.func(
          'uint32 __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32* lpdwProcessId)'
        ),
        GetSystemMetrics: user32.func('int __stdcall GetSystemMetrics(int nIndex)'),
        AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, bool fAttach)'),
        AllowSetForegroundWindow: user32.func('bool __stdcall AllowSetForegroundWindow(uint32 dwProcessId)'),
        BringWindowToTop: user32.func('bool __stdcall BringWindowToTop(uintptr_t hWnd)'),
        SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(uintptr_t hWnd)'),
        SwitchToThisWindow: user32.func('void __stdcall SwitchToThisWindow(uintptr_t hWnd, bool fUnknown)'),
        ShowWindow: user32.func('bool __stdcall ShowWindow(uintptr_t hWnd, int nCmdShow)'),
        ShowWindowAsync: user32.func('bool __stdcall ShowWindowAsync(uintptr_t hWnd, int nCmdShow)'),
        GetCurrentThreadId: kernel32.func('uint32 __stdcall GetCurrentThreadId()'),
        OpenProcess: kernel32.func('uintptr_t __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'),
        CloseHandle: kernel32.func('bool __stdcall CloseHandle(uintptr_t hObject)'),
        QueryFullProcessImageNameW: kernel32.func(
          'bool __stdcall QueryFullProcessImageNameW(uintptr_t hProcess, uint32 dwFlags, uint16* lpExeName, _Inout_ uint32* lpdwSize)'
        ),
        GetLogicalDrives: kernel32.func('uint32 __stdcall GetLogicalDrives()'),
        GetDriveTypeW: kernel32.func('uint32 __stdcall GetDriveTypeW(str16 lpRootPathName)'),
        GetVolumeInformationW: kernel32.func(
          'bool __stdcall GetVolumeInformationW(str16 lpRootPathName, uint16* lpVolumeNameBuffer, uint32 nVolumeNameSize, uint32* lpVolumeSerialNumber, uint32* lpMaximumComponentLength, uint32* lpFileSystemFlags, uint16* lpFileSystemNameBuffer, uint32 nFileSystemNameSize)'
        ),
        SetThreadErrorMode: (() => {
          try {
            return kernel32.func(
              'bool __stdcall SetThreadErrorMode(uint32 dwNewMode, _Out_ uint32* lpOldMode)'
            )
          } catch {
            return null
          }
        })(),
        DwmGetWindowAttribute: dwmapi
          ? dwmapi.func('int32 __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, _Out_ uint32* pvAttribute, uint32 cbAttribute)')
          : null,
        DwmGetWindowAttributeRect: dwmapi
          ? dwmapi.func('int32 __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, _Out_ SA_RECT* pvAttribute, uint32 cbAttribute)')
          : null,
        SHAppBarMessage: shell32
          ? shell32.func('uintptr_t __stdcall SHAppBarMessage(uint32 dwMessage, _Inout_ SA_APPBARDATA* pData)')
          : null,
        SystemParametersInfoWGetRect: user32.func(
          'bool __stdcall SystemParametersInfoW(uint32 uiAction, uint32 uiParam, _Out_ SA_RECT* pvParam, uint32 fWinIni)'
        ),
        PrivateExtractIconsW: user32.func(
          'uint32 __stdcall PrivateExtractIconsW(str16 szFileName, int nIconIndex, int cxIcon, int cyIcon, _Out_ uintptr_t* phicon, _Out_ uint32* piconid, uint32 nIcons, uint32 flags)'
        ),
        ExtractIconExW: shell32
          ? shell32.func(
              'uint32 __stdcall ExtractIconExW(str16 lpszFile, int nIconIndex, _Out_ uintptr_t* phiconLarge, _Out_ uintptr_t* phiconSmall, uint32 nIcons)'
            )
          : null,
        SHGetFileInfoW: shell32
          ? shell32.func(
              'uintptr_t __stdcall SHGetFileInfoW(str16 pszPath, uint32 dwFileAttributes, _Out_ SA_SHFILEINFOW* psfi, uint32 cbFileInfo, uint32 uFlags)'
            )
          : null,
        DestroyIcon: user32.func('bool __stdcall DestroyIcon(uintptr_t hIcon)'),
        GetIconInfo: user32.func('bool __stdcall GetIconInfo(uintptr_t hIcon, _Out_ SA_ICONINFO* piconinfo)'),
        GetDC: user32.func('uintptr_t __stdcall GetDC(uintptr_t hWnd)'),
        ReleaseDC: user32.func('int __stdcall ReleaseDC(uintptr_t hWnd, uintptr_t hDC)'),
        GetObjectW: gdi32 ? gdi32.func('int __stdcall GetObjectW(uintptr_t h, int c, _Out_ SA_BITMAP* pv)') : null,
        GetDIBits: gdi32
          ? gdi32.func(
              'int __stdcall GetDIBits(uintptr_t hdc, uintptr_t hbm, uint32 start, uint32 cLines, _Out_ uint8* lpvBits, _Inout_ SA_BITMAPINFOHEADER* lpbmi, uint32 usage)'
            )
          : null,
        DeleteObject: gdi32 ? gdi32.func('bool __stdcall DeleteObject(uintptr_t ho)') : null,
        appBarDataSize: koffi.sizeof(APPBARDATA),
        bitmapSize: koffi.sizeof(BITMAP),
        bihSize: koffi.sizeof(BITMAPINFOHEADER),
        shfiSize: koffi.sizeof(SHFILEINFOW),
        monitorInfoExSize: koffi.sizeof(MONITORINFOEXW),
        windowPlacementSize: koffi.sizeof(WINDOWPLACEMENT),
        EnumDisplayMonitors: user32.func(
          'bool __stdcall EnumDisplayMonitors(uintptr_t hdc, SA_RECT* lprcClip, MonitorEnumProc* lpfnEnum, intptr_t dwData)'
        ),
        MonitorEnumProc,
        GetMonitorInfoW: user32.func(
          'bool __stdcall GetMonitorInfoW(uintptr_t hMonitor, _Inout_ SA_MONITORINFOEXW* lpmi)'
        ),
        MonitorFromWindow: user32.func(
          'uintptr_t __stdcall MonitorFromWindow(uintptr_t hwnd, uint32 dwFlags)'
        ),
        MonitorFromRect: user32.func(
          'uintptr_t __stdcall MonitorFromRect(SA_RECT* lprc, uint32 dwFlags)'
        ),
        GetWindowPlacement: user32.func(
          'bool __stdcall GetWindowPlacement(uintptr_t hwnd, _Inout_ SA_WINDOWPLACEMENT* lpwndpl)'
        ),
        GetDpiForMonitor: shcore
          ? shcore.func(
              'int32 __stdcall GetDpiForMonitor(uintptr_t hmonitor, int32 dpiType, _Out_ uint32* dpiX, _Out_ uint32* dpiY)'
            )
          : null,
      }
      void RECT
      void POINT
      void MONITORINFOEXW
      void WINDOWPLACEMENT
      void APPBARDATA
      void ICONINFO
      void BITMAP
      void BITMAPINFOHEADER
      void SHFILEINFOW
      cachedWin32State.bindings = bindings
      return bindings
    } catch (err) {
      cachedWin32State.error = err instanceof Error ? err.message : String(err)
      return null
    }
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
    gw.expose('os.launchApp', (target: string) => this.launchApp(target))
    gw.expose('os.openExternal', (url: string) => this.openExternal(url))
    gw.expose('os.searchFiles', (query: string, limit?: number) => this.searchFiles(query, limit))
    gw.expose('os.openPath', (targetPath: string) => this.openPath(targetPath))
    gw.expose('os.writeClipboard', (text: string) => this.writeClipboard(text))
    gw.expose('os.listWindows', () => this.listOpenWindows())
    gw.expose('os.listWindowsEnriched', () => this.listOpenWindowsEnriched())
    gw.expose(
      'os.listDisplays',
      () => this.ownerCtx.hostDeps.listDisplays?.() ?? [...this.displaySnapshotState.displays]
    )
    gw.expose('os.focusWindow', (hwnd: string) => this.focusWindow(hwnd))
    gw.expose('os.closeWindow', (hwnd: string) => this.closeWindow(hwnd))
    gw.expose('os.moveWindow', (hwnd: string, rect: { x: number; y: number; w: number; h: number }) =>
      this.moveWindow(hwnd, rect)
    )
    gw.expose('os.getAltTabHookStatus', () => this.getAltTabHookStatus())
    gw.expose('os.setAltTabHookEnabled', (enabled: boolean) => this.setAltTabHookEnabled(Boolean(enabled)))
    gw.expose('os.getTaskbarStatus', () => this.getTaskbarStatus())
    gw.expose('os.getShowDesktopState', () => this.getShowDesktopState())
    gw.expose('os.setWinDTakeoverEnabled', (enabled: boolean) => this.setWinDTakeoverEnabled(Boolean(enabled)))
    gw.expose('os.attachDesktop', () => {
      const win = this.ownerCtx.hostDeps.getDesktopWindow?.()
      if (!win) return this.attachState.status
      return this.attachToDesktop(win)
    })
    gw.expose('os.detachDesktop', () => {
      const win = this.ownerCtx.hostDeps.getDesktopWindow?.()
      if (!win) return this.attachState.status
      return this.detachFromDesktop(win)
    })
    gw.expose('os.getDesktopAttachStatus', () => this.getDesktopAttachStatus())
    gw.expose('clipboard.readText', () => this.readClipboard())
    gw.expose('clipboard.writeText', (text: string) => this.writeClipboard(text))
  }

  async pickDirectory(): Promise<string | null> {
    const dlg = this.electronDeps.dialog
    if (!dlg) return null
    try {
      const res = await dlg.showOpenDialog({
        title: '选择工作区目录',
        properties: ['openDirectory', 'createDirectory'],
      })
      if (res.canceled || res.filePaths.length === 0) return null
      return res.filePaths[0] ?? null
    } catch {
      return null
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

  private startClipboardWatcher(): void {
    const cb = this.electronDeps.clipboard
    if (!cb) return
    void Promise.resolve(cb.readText())
      .then((t) => {
        this.clipboardState.lastText = typeof t === 'string' ? t : ''
      })
      .catch(() => {
        this.clipboardState.lastText = ''
      })
    this.clipboardState.timer = setInterval(() => {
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
    return true
  }

  getDesktopAttachStatus(): DesktopAttachStatus {
    return { ...this.attachState.status }
  }

  isWin32Loaded(): boolean {
    return Boolean(this.loadWin32())
  }

  setDisplaySnapshot(displays: readonly DisplayMetrics[]): void {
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
      return { boundsPx, deviceName: decodeUtf16Array(info.szDevice) }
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

    const w32 = this.loadWin32()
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
    const cb = w32.koffi.register((hwnd: number) => {
      const shellView = w32.FindWindowExW(hwnd, 0, 'SHELLDLL_DefView', null)
      if (shellView) {
        const nextWorker = w32.FindWindowExW(0, hwnd, 'WorkerW', null)
        if (nextWorker) {
          workerW = BigInt(nextWorker)
          return false
        }
      }
      return true
    }, w32.koffi.pointer(w32.EnumWindowsProto))

    try {
      w32.EnumWindows(cb, 0)
    } finally {
      w32.koffi.unregister(cb)
    }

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
    if (boundsPx) {
      const virtualBounds = this.getVirtualScreenBoundsPx() ?? boundsPx
      const localRect = toWorkerWLocalRectPx(boundsPx, virtualBounds)
      w32.SetWindowPos(
        myHwnd,
        HWND_BOTTOM,
        localRect.x,
        localRect.y,
        localRect.w,
        localRect.h,
        SWP_NOACTIVATE
      )
    } else {
      const b = win.getBounds()
      w32.SetWindowPos(myHwnd, HWND_BOTTOM, 0, 0, b.width, b.height, SWP_NOACTIVATE)
    }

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

    const w32 = this.loadWin32()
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

  private getProcessExePath(w32: Win32Bindings, pid: number): string | undefined {
    if (!pid) return undefined
    let hProc = 0n
    try {
      hProc = BigInt(w32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid))
      if (!hProc) return undefined
      const pathBuf = new Uint16Array(512)
      const lenPtr = [pathBuf.length]
      if (!w32.QueryFullProcessImageNameW(hProc, 0, pathBuf, lenPtr)) return undefined
      const len = lenPtr[0]
      if (len <= 0) return undefined
      return Buffer.from(pathBuf.buffer, 0, len * 2).toString('utf16le')
    } catch {
      return undefined
    } finally {
      if (hProc) {
        try {
          w32.CloseHandle(hProc)
        } catch {
          // 忽略
        }
      }
    }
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
    const w32 = this.loadWin32()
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
      w32.SetWindowPos(hwnd, HWND_TOPMOST, abd.rc.left, abd.rc.top, barW, barH, SWP_NOACTIVATE)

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
  enforceTopAppBarBounds(win: Electron.BrowserWindow, displayId?: string): boolean {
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
    const w32 = this.loadWin32()
    if (!w32) return false
    entry.inEnforce = true
    try {
      const hwnd = this.readHwnd(win)
      const cur = { left: 0, top: 0, right: 0, bottom: 0 }
      if (w32.GetWindowRect(hwnd, cur)) {
        const curW = cur.right - cur.left
        const curH = cur.bottom - cur.top
        if (cur.left === rect.x && cur.top === rect.y && curW === rect.w && curH === rect.h) {
          return true
        }
      }
      w32.SetWindowPos(hwnd, HWND_TOPMOST, rect.x, rect.y, rect.w, rect.h, SWP_NOACTIVATE)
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
    const w32 = this.loadWin32()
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
    const w32 = this.loadWin32()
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

  private ensurePreTakeoverAutoHideRead(): void {
    if (this.taskbarState.flagsRead) return
    const w32 = this.loadWin32()
    if (!w32) return
    const primaryTray = this.getPrimaryTaskbarHwnd(w32)
    if (primaryTray !== 0n && w32.SHAppBarMessage) {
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
        if (Number.isFinite(state) && state >= 0) {
          this.taskbarState.prevAutoHideState = state
        }
      } catch {
        // 忽略
      }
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
    if (!w32?.SHAppBarMessage) return false
    const primaryTray = this.getPrimaryTaskbarHwnd(w32)
    if (primaryTray === 0n) return false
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
      return (state & ABS_AUTOHIDE) !== 0
    } catch {
      return false
    }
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
    const w32 = this.loadWin32()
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
        this.setSystemTaskbarAutoHideState(w32, this.taskbarState.prevAutoHideState | ABS_AUTOHIDE)
        this.taskbarState.autoHideChangedByUs = true
      }
      for (const hwnd of trays) {
        try {
          w32.ShowWindow(hwnd, SW_HIDE)
        } catch {
          // 忽略
        }
      }
      this.taskbarState.mode = 'immersive'
      this.taskbarState.taskbarHiddenByUs = true
      this.syncTaskbarHookTracking()
      this.taskbarState.message = '方案2 · 已沉浸隐藏 Windows 底栏（退出或崩溃时自动撤销改动）'
    } else if (mode === 'autohide') {
      this.ensurePreTakeoverAutoHideRead()
      let ok = true
      if ((this.taskbarState.prevAutoHideState & ABS_AUTOHIDE) === 0) {
        ok = this.setSystemTaskbarAutoHideState(w32, this.taskbarState.prevAutoHideState | ABS_AUTOHIDE)
        if (ok) this.taskbarState.autoHideChangedByUs = true
      }
      const wasHiddenByUs = this.taskbarState.taskbarHiddenByUs
      this.taskbarState.mode = 'autohide'
      this.taskbarState.taskbarHiddenByUs = false
      if (hookReady) {
        // sa-key-hook.exe 在调用 SW_SHOW 之前原子性地清除 g_hideTaskbarGuard（零竞态）
        this.syncTaskbarHookTracking()
      } else if (wasHiddenByUs) {
        for (const hwnd of trays) {
          try {
            w32.ShowWindow(hwnd, SW_SHOW)
          } catch {
            // 忽略
          }
        }
      }
      this.taskbarState.message = ok
        ? '方案1 · Windows 底栏已设为自动隐藏（鼠标移到底部可唤出）'
        : '方案1 · 已显示 Windows 底栏，但设置自动隐藏失败'
    } else {
      const wasHiddenByUs = this.taskbarState.taskbarHiddenByUs
      const didChangeAutoHide = this.taskbarState.autoHideChangedByUs
      this.taskbarState.mode = 'native'
      this.taskbarState.taskbarHiddenByUs = false
      if (hookReady) {
        this.syncTaskbarHookTracking()
      } else {
        if (wasHiddenByUs) {
          for (const hwnd of trays) {
            try {
              w32.ShowWindow(hwnd, SW_SHOW)
            } catch {
              // 忽略
            }
          }
        }
        if (didChangeAutoHide) {
          this.setSystemTaskbarAutoHideState(w32, this.taskbarState.prevAutoHideState)
        }
      }
      this.taskbarState.autoHideChangedByUs = false
      this.taskbarState.flagsRead = false
      this.taskbarState.message = '已恢复 Windows 原生底栏'
    }

    this.broadcastTaskbarStatus()
    return this.getTaskbarStatus()
  }

  restoreTaskbarOnExit(): boolean {
    const hookReady = Boolean(this.hookState.proc && this.hookState.ready)
    const hasMutation = this.taskbarState.taskbarHiddenByUs || this.taskbarState.autoHideChangedByUs
    if (!hasMutation) {
      if (hookReady) {
        this.sendHookCmd('taskbar-restore')
      }
      return false
    }

    if (hookReady) {
      // sa-key-hook.exe 仅回滚通过 taskbar-hide / taskbar-autohide 追踪的改动
      this.sendHookCmd('taskbar-restore')
    } else {
      const w32 = this.loadWin32()
      if (w32) {
        if (this.taskbarState.taskbarHiddenByUs) {
          const trays = this.getTaskbarHwnds(w32)
          for (const hwnd of trays) {
            try {
              w32.ShowWindow(hwnd, SW_SHOW)
            } catch {
              // 忽略
            }
          }
        }
        if (this.taskbarState.autoHideChangedByUs) {
          this.setSystemTaskbarAutoHideState(w32, this.taskbarState.prevAutoHideState)
        }
      }
    }

    this.taskbarState.autoHideChangedByUs = false
    this.taskbarState.taskbarHiddenByUs = false
    this.taskbarState.flagsRead = false
    this.taskbarState.mode = 'native'
    this.taskbarState.message = '已恢复 Windows 原生底栏'
    this.broadcastTaskbarStatus()
    return true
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
  }): ShowDesktopState {
    const w32 = this.loadWin32()
    const scope: ShowDesktopScope = options?.scope ?? 'all'
    const activeDisplayId =
      scope === 'active-monitor' ? (options?.activeDisplayId ?? null) : null
    const excluded =
      options?.excludeDisplayIds && options.excludeDisplayIds.length > 0
        ? new Set(options.excludeDisplayIds)
        : null
    this.showDesktopState.scope = scope
    this.showDesktopState.displayId = activeDisplayId
    const openWindows = this.listOpenWindows()
    const scopedWindows = openWindows.filter((w) => {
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
    const w32 = this.loadWin32()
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
   * 将 superagent 桌面画布固定在所有原生应用窗口之下（`HWND_BOTTOM`），
   * 避免 Win11 24H2 下 WorkerW 父窗口耦合的异常行为。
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

    const w32 = this.loadWin32()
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
        w32.SetWindowPos(myHwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
      } else {
        w32.SetWindowPos(myHwnd, HWND_BOTTOM, leftPx, topPx, widthPx, heightPx, SWP_NOACTIVATE)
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
        // 矩形已匹配时仅调整 Z 序，避免多余的 WM_MOVE/WM_SIZE
        w32.SetWindowPos(myHwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
      } else {
        // 原始 Win32 SetWindowPos 绕过 Chromium workArea 裁剪限制，使桌面画布保持紧贴 y=0
        w32.SetWindowPos(myHwnd, HWND_BOTTOM, leftPx, topPx, widthPx, heightPx, SWP_NOACTIVATE)
      }
    } else {
      w32.SetWindowPos(myHwnd, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
    }
    this.attachState.status = {
      supported: true,
      attached: true,
      mode: 'bottom-lock',
      message: '已锁定至桌面底层 (HWND_BOTTOM)，所有应用浮于其上',
    }
    return this.getDesktopAttachStatus()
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
    monitorBoundsPx?: SimpleRect
  ): 'managed' | 'floating' | 'ignored' {
    if (pid === process.pid) return 'ignored'
    if (IGNORED_WINDOW_CLASSES.has(windowClass)) return 'ignored'

    const hasCaption = (style & BigInt(WS_CAPTION)) === BigInt(WS_CAPTION)
    const hasThickFrame = (style & BigInt(WS_THICKFRAME)) !== 0n
    const hasMaxBox = (style & BigInt(WS_MAXIMIZEBOX)) !== 0n
    const isAppWindow = (exStyle & BigInt(WS_EX_APPWINDOW)) !== 0n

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
    const applied: string[] = []
    const failed: string[] = []
    const w32 = this.loadWin32()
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
            w32.ShowWindow(hwnd, SW_RESTORE)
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
        const sizeChanged = wasZoomed || !hasCur || curW !== rect.w || curH !== rect.h
        const posChanged = wasZoomed || !hasCur || cur.left !== rect.x || cur.top !== rect.y
        const flags =
          SWP_NOZORDER |
          SWP_NOACTIVATE |
          SWP_NOOWNERZORDER |
          (!sizeChanged ? SWP_NOSIZE : SWP_FRAMECHANGED) |
          (!posChanged ? SWP_NOMOVE : 0)
        const ok = Boolean(w32.SetWindowPos(hwnd, 0n, rect.x, rect.y, rect.w, rect.h, flags))
        if (ok) {
          applied.push(p.hwnd)
          if (wasZoomed) {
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
    const applied: string[] = []
    const failed: string[] = []
    const w32 = this.loadWin32()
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
        let wasZoomed = false
        try {
          if (w32.IsZoomed(hwnd)) {
            w32.ShowWindow(hwnd, SW_RESTORE)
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
        const sizeChanged = wasZoomed || !hasCur || curW !== rect.w || curH !== rect.h
        const posChanged = wasZoomed || !hasCur || cur.left !== rect.x || cur.top !== rect.y
        const baseFlags =
          SWP_NOACTIVATE |
          SWP_NOOWNERZORDER |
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
          if (usedZOrder && !this.isTopmostWindow(w32, hwnd)) {
            prevAfter = hwnd
          }
          if (wasZoomed) {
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
    const w32 = this.loadWin32()
    if (!w32 || win.isDestroyed()) return false
    try {
      const hwnd = this.readHwnd(win)
      if (rectPx) {
        return Boolean(
          w32.SetWindowPos(hwnd, HWND_TOP, rectPx.x, rectPx.y, rectPx.w, rectPx.h, SWP_NOACTIVATE)
        )
      }
      return Boolean(w32.SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE))
    } catch {
      return false
    }
  }

  raiseWindowTopmost(win: Electron.BrowserWindow): boolean {
    const w32 = this.loadWin32()
    if (!w32 || win.isDestroyed()) return false
    try {
      const hwnd = this.readHwnd(win)
      return Boolean(
        w32.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
      )
    } catch {
      return false
    }
  }

  isDisplayCoveredByFullscreenWindow(displayBoundsPx: SimpleRect): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      const rawFg = BigInt(w32.GetForegroundWindow())
      if (rawFg === 0n) return false
      const fg = this.resolveRootOwnerHwnd(rawFg)
      if (fg === 0n || !w32.IsWindow(fg) || !w32.IsWindowVisible(fg) || w32.IsIconic(fg)) {
        return false
      }
      const pidPtr = [0]
      w32.GetWindowThreadProcessId(fg, pidPtr)
      if (pidPtr[0] === process.pid) return false

      const classBuf = new Uint16Array(128)
      const classLen = w32.GetClassNameW(fg, classBuf, classBuf.length)
      const windowClass =
        classLen > 0 ? Buffer.from(classBuf.buffer, 0, classLen * 2).toString('utf16le') : ''
      if (IGNORED_WINDOW_CLASSES.has(windowClass)) return false

      const titleBuf = new Uint16Array(256)
      const titleLen = w32.GetWindowTextW(fg, titleBuf, titleBuf.length)
      const title =
        titleLen > 0 ? Buffer.from(titleBuf.buffer, 0, titleLen * 2).toString('utf16le').trim() : ''
      if (title && IGNORED_WINDOW_TITLES.has(title)) return false

      const style = Number(BigInt(w32.GetWindowLongPtrW(fg, GWL_STYLE)) & 0xffffffffn)
      if (w32.IsZoomed(fg) && (style & WS_CAPTION) === WS_CAPTION) {
        return false
      }

      const rc = { left: 0, top: 0, right: 0, bottom: 0 }
      if (!w32.GetWindowRect(fg, rc)) return false
      return (
        rc.left <= displayBoundsPx.x + 2 &&
        rc.top <= displayBoundsPx.y + 2 &&
        rc.right >= displayBoundsPx.x + displayBoundsPx.w - 2 &&
        rc.bottom >= displayBoundsPx.y + displayBoundsPx.h - 2
      )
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
    this.mruState.minimized.delete(hwndStr)
  }

  recordWindowDestroyed(hwndStr: string): void {
    if (!hwndStr || hwndStr === '0') return
    this.clearWindowSettleTimer(hwndStr)
    this.mruState.minimized.delete(hwndStr)
    const idx = this.mruState.order.indexOf(hwndStr)
    if (idx >= 0) this.mruState.order.splice(idx, 1)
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

    const cb = w32.koffi.register((hwndRaw: number | bigint) => {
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

        const exePath = pid ? this.getProcessExePath(w32, pid) : undefined
        const processName = exePath ? path.basename(exePath, path.extname(exePath)) : undefined
        const bounds = { x: rect.left, y: rect.top, w, h }
        const displayInfo = this.resolveWindowDisplayInfo(w32, hwnd, isMinimized, bounds)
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
          displayInfo.monitorBoundsPx
        )
        const hwndStr = hwnd.toString()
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
    }, w32.koffi.pointer(w32.EnumWindowsProto))

    try {
      w32.EnumWindows(cb, 0)
    } finally {
      w32.koffi.unregister(cb)
    }
    return sortWindowsByMru(windows, this.mruState.order, topmostHwnds)
  }

  listOpenWindowsFast(): OsWindowInfo[] {
    const wins = this.listOpenWindows()
    for (const win of wins) {
      if (win.exePath && this.iconCache.has(win.exePath)) {
        win.iconDataUrl = this.iconCache.get(win.exePath) ?? undefined
      }
    }
    return wins
  }

  async hydrateWindowIcons(wins: OsWindowInfo[]): Promise<boolean> {
    const missing = wins.filter((w) => w.exePath && !this.iconCache.has(w.exePath))
    if (missing.length === 0) return false
    let updated = false
    await Promise.all(
      missing.map(async (win) => {
        if (!win.exePath) return
        const url = await this.tryExtractFileIcon(win.exePath, 0)
        this.iconCache.set(win.exePath, url)
        if (url) {
          win.iconDataUrl = url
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
        displayInfo.monitorBoundsPx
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

  /**
   * 解析当前聚焦外部前台窗口所在的显示器，
   * 包括 `getFocusedWindowFrame()` 会跳过的无边框全屏应用和模态对话框。
   */
  getFocusedWindowDisplayId(): string | null {
    const w32 = this.loadWin32()
    if (!w32) return null
    try {
      const hwnd = BigInt(w32.GetForegroundWindow())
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
      if (!gotRect && w32.GetWindowRect(hwnd, rawRect) && rawRect.right > rawRect.left && rawRect.bottom > rawRect.top) {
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

  focusWindow(hwndStr: string): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      if (w32.IsIconic(hwnd)) {
        w32.ShowWindow(hwnd, SW_RESTORE)
      }
      let target = hwnd
      if (w32.GetLastActivePopup) {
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
      const pidPtr = [0]
      const fgTid = fgHwnd ? Number(w32.GetWindowThreadProcessId(fgHwnd, pidPtr)) : 0
      const attached = fgTid !== 0 && fgTid !== curTid ? Boolean(w32.AttachThreadInput(curTid, fgTid, true)) : false
      let ok = false
      try {
        try {
          w32.AllowSetForegroundWindow(ASFW_ANY)
        } catch {
          // 忽略
        }
        w32.BringWindowToTop(target)
        ok = Boolean(w32.SetForegroundWindow(target))
        if (BigInt(w32.GetForegroundWindow()) !== target) {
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
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      return Boolean(w32.PostMessageW(hwnd, WM_CLOSE, 0n, 0n))
    } catch {
      return false
    }
  }

  minimizeWindow(hwndStr: string): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      this.clearWindowSettleTimer(hwndStr)
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      const ok = Boolean(w32.ShowWindow(hwnd, SW_MINIMIZE))
      this.recordWindowMinimized(hwndStr)
      return ok || Boolean(w32.IsIconic(hwnd))
    } catch {
      return false
    }
  }

  maximizeWindow(hwndStr: string): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      this.clearWindowSettleTimer(hwndStr)
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      w32.ShowWindow(hwnd, SW_MAXIMIZE)
      this.focusWindow(hwndStr)
      return Boolean(w32.IsZoomed(hwnd))
    } catch {
      return false
    }
  }

  restoreWindow(hwndStr: string): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      this.clearWindowSettleTimer(hwndStr)
      const hwnd = BigInt(hwndStr)
      if (!w32.IsWindow(hwnd)) return false
      const ok = Boolean(w32.ShowWindow(hwnd, SW_RESTORE))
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
    }
  ): AltTabHookStatus {
    this.hookState.binaryPath = binaryPath
    this.hookState.onEvent = onEvent
    const initialEnabled = !options?.pauseAltTab
    this.winDState.enabled = !options?.pauseWinD
    if (options?.enableWinE !== undefined) {
      this.winEState.enabled = Boolean(options.enableWinE)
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
      }, 150)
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
    const w32 = this.loadWin32()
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
    if (!w32.GetObjectW || !w32.GetDIBits || !w32.DeleteObject) return null
    const ii = { fIcon: 0, xHotspot: 0, yHotspot: 0, hbmMask: 0n, hbmColor: 0n }
    if (!w32.GetIconInfo(hIcon, ii)) return null
    try {
      const hbm = ii.hbmColor !== 0n ? ii.hbmColor : ii.hbmMask
      if (hbm === 0n) return null
      const bm = {
        bmType: 0,
        bmWidth: 0,
        bmHeight: 0,
        bmWidthBytes: 0,
        bmPlanes: 0,
        bmBitsPixel: 0,
        bmBits: 0n,
      }
      if (!w32.GetObjectW(hbm, w32.bitmapSize, bm)) return null
      const w = bm.bmWidth
      const h = ii.hbmColor !== 0n ? Math.abs(bm.bmHeight) : Math.floor(Math.abs(bm.bmHeight) / 2)
      if (w <= 0 || h <= 0 || w > 512 || h > 512) return null

      const hdc = BigInt(w32.GetDC(0n))
      if (hdc === 0n) return null
      try {
        const bgra = Buffer.alloc(w * h * 4)
        const bih = {
          biSize: w32.bihSize,
          biWidth: w,
          biHeight: -h,
          biPlanes: 1,
          biBitCount: 32,
          biCompression: 0,
          biSizeImage: 0,
          biXPelsPerMeter: 0,
          biYPelsPerMeter: 0,
          biClrUsed: 0,
          biClrImportant: 0,
        }
        const got = Number(w32.GetDIBits(hdc, hbm, 0, h, bgra, bih, 0))
        if (got <= 0) return null

        let hasAlpha = false
        for (let i = 3; i < bgra.length; i += 4) {
          if (bgra[i] !== 0) {
            hasAlpha = true
            break
          }
        }
        if (!hasAlpha && ii.hbmMask !== 0n) {
          const maskBuf = Buffer.alloc(w * h * 4)
          const mbih = { ...bih }
          if (Number(w32.GetDIBits(hdc, ii.hbmMask, 0, h, maskBuf, mbih, 0)) > 0) {
            for (let i = 0; i < w * h; i++) {
              bgra[i * 4 + 3] = maskBuf[i * 4] === 0 ? 255 : 0
            }
          }
        }

        const rgba = Buffer.alloc(w * h * 4)
        for (let i = 0; i < w * h * 4; i += 4) {
          rgba[i] = bgra[i + 2]
          rgba[i + 1] = bgra[i + 1]
          rgba[i + 2] = bgra[i]
          rgba[i + 3] = bgra[i + 3]
        }
        const png = encodeRgbaToPng(w, h, rgba)
        return `data:image/png;base64,${png.toString('base64')}`
      } finally {
        w32.ReleaseDC(0n, hdc)
      }
    } catch {
      return null
    } finally {
      if (ii.hbmColor !== 0n) w32.DeleteObject(ii.hbmColor)
      if (ii.hbmMask !== 0n) w32.DeleteObject(ii.hbmMask)
    }
  }

  private extractWin32IconDataUrl(filePath: string, iconIndex = 0): string | null {
    const w32 = this.loadWin32()
    if (!w32 || !filePath) return null
    let hIcon = 0n
    try {
      const ph = [0n]
      const pid = [0]
      const n = Number(w32.PrivateExtractIconsW(filePath, iconIndex, 64, 64, ph, pid, 1, 0))
      if (n > 0 && n !== 0xffffffff && ph[0] !== 0n) {
        hIcon = BigInt(ph[0])
      }
      if (hIcon === 0n && w32.ExtractIconExW) {
        const large = [0n]
        const small = [0n]
        w32.ExtractIconExW(filePath, iconIndex, large, small, 1)
        const lH = BigInt(large[0] || 0n)
        const sH = BigInt(small[0] || 0n)
        if (lH !== 0n) {
          hIcon = lH
          if (sH !== 0n) w32.DestroyIcon(sH)
        } else if (sH !== 0n) {
          hIcon = sH
        }
      }
      if (hIcon === 0n && w32.SHGetFileInfoW && !filePath.toLowerCase().endsWith('.exe')) {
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
    if (!filePath) return null
    if (process.platform === 'win32') {
      const nativeUrl = this.extractWin32IconDataUrl(filePath, iconIndex)
      if (nativeUrl) return nativeUrl
    }
    const electronApp = this.electronDeps.app
    if (!electronApp?.getFileIcon) return null
    try {
      const img = await electronApp.getFileIcon(filePath, { size: 'normal' })
      return img.isEmpty() ? null : img.toDataURL()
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

    let url: string | null = null
    const lower = target.toLowerCase()

    if (process.platform === 'win32' && lower.endsWith('.lnk')) {
      try {
        const link = this.electronDeps.shell?.readShortcutLink?.(target)
        if (link) {
          if (link.icon && fs.existsSync(link.icon)) {
            url = await this.tryExtractFileIcon(link.icon, link.iconIndex ?? 0)
          }
          if (!url && link.target && fs.existsSync(link.target)) {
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
  }

  async getAppIcons(targets: string[]): Promise<Record<string, string>> {
    const result: Record<string, string> = {}
    if (!Array.isArray(targets) || targets.length === 0) return result
    const unique = Array.from(new Set(targets.filter((t): t is string => typeof t === 'string' && t.length > 0))).slice(0, 20)
    await Promise.all(
      unique.map(async (target) => {
        const url = await this.resolveSingleAppIcon(target)
        if (url) {
          result[target] = url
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
        for (let i = 0; i < 26; i++) {
          const letter = String.fromCharCode(65 + i)
          if (fs.existsSync(`${letter}:\\`)) letters.push(letter)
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
          if (w32?.GetVolumeInformationW) {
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
    const q = query.trim().toLowerCase()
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
      const nameLower = file.name.toLowerCase()
      const pathLower = file.path.toLowerCase()
      let score = -1
      if (nameLower === q) score = 0
      else if (nameLower.startsWith(q)) score = 1
      else if (nameLower.includes(q)) score = 2
      else if (pathLower.includes(q)) score = 3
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
