import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { AltTabHookStatus, DesktopAttachStatus, OsAppInfo, OsWindowInfo } from '@superagent/shared'
import type { SwitcherNavDir } from './window-switcher'
import '../types'

interface ElectronOsDeps {
  globalShortcut?: Electron.GlobalShortcut
  clipboard?: Electron.Clipboard
  shell?: Electron.Shell
  app?: Electron.App
}

export type AltTabHookEvent =
  | { type: 'ready' }
  | { type: 'alt-tab'; shift: boolean }
  | { type: 'alt-release' }
  | { type: 'cancel' }
  | { type: 'nav'; dir: SwitcherNavDir }
  | { type: 'error'; message: string }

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
  IsWindowVisible: any
  IsIconic: any
  GetWindowTextW: any
  GetWindowRect: any
  GetWindowLongPtrW: any
  GetWindow: any
  GetForegroundWindow: any
  GetWindowThreadProcessId: any
  AttachThreadInput: any
  BringWindowToTop: any
  SetForegroundWindow: any
  ShowWindow: any
  GetCurrentThreadId: any
  OpenProcess: any
  CloseHandle: any
  QueryFullProcessImageNameW: any
  DwmGetWindowAttribute: any
}

const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010
const HWND_BOTTOM = 1
const SMTO_NORMAL = 0x0000
const SW_RESTORE = 9
const WM_CLOSE = 0x0010
const GWL_EXSTYLE = -20
const WS_EX_TOOLWINDOW = 0x00000080
const WS_EX_APPWINDOW = 0x00040000
const GW_OWNER = 4
const DWMWA_CLOAKED = 14
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000

const IGNORED_WINDOW_TITLES = new Set([
  'Program Manager',
  'Default IME',
  'MSCTFIME UI',
  'Windows Input Experience',
  'Microsoft Text Input Application',
  'superagent Overlay',
  'superagent Recovery',
])

export class OSBridgeService extends Service {
  static readonly provide = 'osBridge'
  static readonly inject = ['gateway', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly electronDeps: ElectronOsDeps
  private readonly win32State: { attempted: boolean; bindings: Win32Bindings | null; error?: string } = {
    attempted: false,
    bindings: null,
  }
  private readonly attachState: { status: DesktopAttachStatus; originalParent: bigint | null } = {
    status: {
      supported: process.platform === 'win32' || process.platform === 'darwin',
      attached: false,
      mode: 'detached',
      message: '未挂载至系统壁纸层（独立窗口模式）',
    },
    originalParent: null,
  }
  private readonly clipboardState: { timer: NodeJS.Timeout | null; lastText: string } = {
    timer: null,
    lastText: '',
  }
  private readonly appCache: { ts: number; apps: OsAppInfo[] } = { ts: 0, apps: [] }
  private readonly iconCache = new Map<string, string | null>()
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
      this.stopAltTabHook()
    }, 'os-bridge:cleanup')
  }

  private loadWin32(): Win32Bindings | null {
    if (process.platform !== 'win32') return null
    if (this.win32State.attempted) return this.win32State.bindings
    this.win32State.attempted = true
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const koffi = require('koffi')
      const user32 = koffi.load('user32.dll')
      const kernel32 = koffi.load('kernel32.dll')
      let dwmapi: any = null
      try {
        dwmapi = koffi.load('dwmapi.dll')
      } catch {
        dwmapi = null
      }
      const RECT = koffi.struct('SA_RECT', {
        left: 'int32',
        top: 'int32',
        right: 'int32',
        bottom: 'int32',
      })
      const EnumWindowsProto = koffi.proto('bool __stdcall EnumWindowsProc(uintptr_t hwnd, intptr_t lParam)')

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
        IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(uintptr_t hWnd)'),
        IsIconic: user32.func('bool __stdcall IsIconic(uintptr_t hWnd)'),
        GetWindowTextW: user32.func('int __stdcall GetWindowTextW(uintptr_t hWnd, uint16* lpString, int nMaxCount)'),
        GetWindowRect: user32.func('bool __stdcall GetWindowRect(uintptr_t hWnd, _Out_ SA_RECT* lpRect)'),
        GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)'),
        GetWindow: user32.func('uintptr_t __stdcall GetWindow(uintptr_t hWnd, uint32 uCmd)'),
        GetForegroundWindow: user32.func('uintptr_t __stdcall GetForegroundWindow()'),
        GetWindowThreadProcessId: user32.func(
          'uint32 __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32* lpdwProcessId)'
        ),
        AttachThreadInput: user32.func('bool __stdcall AttachThreadInput(uint32 idAttach, uint32 idAttachTo, bool fAttach)'),
        BringWindowToTop: user32.func('bool __stdcall BringWindowToTop(uintptr_t hWnd)'),
        SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(uintptr_t hWnd)'),
        ShowWindow: user32.func('bool __stdcall ShowWindow(uintptr_t hWnd, int nCmdShow)'),
        GetCurrentThreadId: kernel32.func('uint32 __stdcall GetCurrentThreadId()'),
        OpenProcess: kernel32.func('uintptr_t __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'),
        CloseHandle: kernel32.func('bool __stdcall CloseHandle(uintptr_t hObject)'),
        QueryFullProcessImageNameW: kernel32.func(
          'bool __stdcall QueryFullProcessImageNameW(uintptr_t hProcess, uint32 dwFlags, uint16* lpExeName, _Inout_ uint32* lpdwSize)'
        ),
        DwmGetWindowAttribute: dwmapi
          ? dwmapi.func('int32 __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, _Out_ uint32* pvAttribute, uint32 cbAttribute)')
          : null,
      }
      void RECT
      this.win32State.bindings = bindings
      return bindings
    } catch (err) {
      this.win32State.error = err instanceof Error ? err.message : String(err)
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
    gw.expose('os.launchApp', (target: string) => this.launchApp(target))
    gw.expose('os.openExternal', (url: string) => this.openExternal(url))
    gw.expose('os.listWindows', () => this.listOpenWindows())
    gw.expose('os.listWindowsEnriched', () => this.listOpenWindowsEnriched())
    gw.expose('os.focusWindow', (hwnd: string) => this.focusWindow(hwnd))
    gw.expose('os.closeWindow', (hwnd: string) => this.closeWindow(hwnd))
    gw.expose('os.moveWindow', (hwnd: string, rect: { x: number; y: number; w: number; h: number }) =>
      this.moveWindow(hwnd, rect)
    )
    gw.expose('os.getAltTabHookStatus', () => this.getAltTabHookStatus())
    gw.expose('os.setAltTabHookEnabled', (enabled: boolean) => this.setAltTabHookEnabled(Boolean(enabled)))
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
        // ignore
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
          // ignore clipboard lock contention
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

  attachToDesktop(win: Electron.BrowserWindow): DesktopAttachStatus {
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
        message: `koffi Win32 桥不可用 (${this.win32State.error ?? 'unsupported'})，保持独立窗口模式`,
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

    // Trigger WorkerW separation
    const outPtr = [0n]
    w32.SendMessageTimeoutW(progman, 0x052c, 0x0000000d, 1, SMTO_NORMAL, 1000, outPtr)

    let workerW = 0n
    let mode: DesktopAttachStatus['mode'] = 'workerw-sibling'

    // Classic Win10 / Win11 23H2 sibling WorkerW behind SHELLDLL_DefView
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

    // Win11 24H2 fallback: WorkerW may be a direct child of Progman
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
    const b = win.getBounds()
    const myHwnd = this.readHwnd(win)
    this.attachState.originalParent = BigInt(w32.SetParent(myHwnd, workerW))
    w32.SetWindowPos(myHwnd, HWND_BOTTOM, 0, 0, b.width, b.height, SWP_NOACTIVATE)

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
      this.attachState.status = {
        supported: true,
        attached: false,
        mode: 'detached',
        message: '已脱离 macOS 桌面级模式',
      }
      return this.getDesktopAttachStatus()
    }

    const w32 = this.loadWin32()
    if (w32 && this.attachState.status.attached) {
      try {
        const myHwnd = this.readHwnd(win)
        w32.SetParent(myHwnd, 0n)
      } catch {
        // ignore
      }
    }
    if (process.env.SUPERAGENT_SMOKE_TEST !== '1' && !win.isDestroyed()) {
      win.setFullScreen(true)
    }
    this.attachState.status = {
      supported: Boolean(w32),
      attached: false,
      mode: 'detached',
      message: '已脱离系统壁纸层，恢复独立窗口模式',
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
          // ignore
        }
      }
    }
  }

  listOpenWindows(): OsWindowInfo[] {
    const w32 = this.loadWin32()
    if (!w32) return []
    const windows: OsWindowInfo[] = []
    const titleBuf = new Uint16Array(256)
    const pidPtr = [0]
    const cloakedPtr = [0]

    let fgHwnd = 0n
    try {
      fgHwnd = BigInt(w32.GetForegroundWindow())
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

        // Canonical Alt+Tab style filtering
        const exStyle = BigInt(w32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
        const isAppWindow = (exStyle & BigInt(WS_EX_APPWINDOW)) !== 0n
        const isToolWindow = (exStyle & BigInt(WS_EX_TOOLWINDOW)) !== 0n
        if (isToolWindow && !isAppWindow) return true

        const owner = BigInt(w32.GetWindow(hwnd, GW_OWNER))
        if (owner !== 0n && !isAppWindow) return true

        // Skip DWM-cloaked background UWP / virtual desktop windows
        if (w32.DwmGetWindowAttribute) {
          cloakedPtr[0] = 0
          const hr = w32.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, cloakedPtr, 4)
          if (hr === 0 && cloakedPtr[0] !== 0) return true
        }

        const isMinimized = Boolean(w32.IsIconic(hwnd))
        const rect = { left: 0, top: 0, right: 0, bottom: 0 }
        w32.GetWindowRect(hwnd, rect)
        const w = Math.max(0, rect.right - rect.left)
        const h = Math.max(0, rect.bottom - rect.top)
        // Keep minimized windows (their Win32 rect is offscreen -32000), only skip tiny non-minimized ghosts
        if (!isMinimized && (w < 80 || h < 60)) return true

        pidPtr[0] = 0
        w32.GetWindowThreadProcessId(hwnd, pidPtr)
        const pid = pidPtr[0] || undefined
        const exePath = pid ? this.getProcessExePath(w32, pid) : undefined
        const processName = exePath ? path.basename(exePath, path.extname(exePath)) : undefined

        windows.push({
          hwnd: hwnd.toString(),
          title,
          bounds: { x: rect.left, y: rect.top, w, h },
          pid,
          processName,
          exePath,
          isMinimized,
          isForeground: fgHwnd !== 0n && hwnd === fgHwnd,
          isSuperagent: pid === process.pid || title === 'superagent Desktop',
        })
      } catch {
        // ignore individual window probe errors
      }
      return windows.length < 48
    }, w32.koffi.pointer(w32.EnumWindowsProto))

    try {
      w32.EnumWindows(cb, 0)
    } finally {
      w32.koffi.unregister(cb)
    }
    return windows
  }

  async listOpenWindowsEnriched(): Promise<OsWindowInfo[]> {
    const wins = this.listOpenWindows()
    const electronApp = this.electronDeps.app
    if (!electronApp?.getFileIcon) return wins

    await Promise.all(
      wins.map(async (win) => {
        if (!win.exePath) return
        if (this.iconCache.has(win.exePath)) {
          win.iconDataUrl = this.iconCache.get(win.exePath) ?? undefined
          return
        }
        try {
          const img = await electronApp.getFileIcon(win.exePath, { size: 'normal' })
          const url = img.isEmpty() ? null : img.toDataURL()
          this.iconCache.set(win.exePath, url)
          win.iconDataUrl = url ?? undefined
        } catch {
          this.iconCache.set(win.exePath, null)
        }
      })
    )
    return wins
  }

  focusWindow(hwndStr: string): boolean {
    const w32 = this.loadWin32()
    if (!w32) return false
    try {
      const hwnd = BigInt(hwndStr)
      if (w32.IsIconic(hwnd)) {
        w32.ShowWindow(hwnd, SW_RESTORE)
      }
      const curTid = Number(w32.GetCurrentThreadId())
      const fgHwnd = BigInt(w32.GetForegroundWindow())
      const pidPtr = [0]
      const fgTid = fgHwnd ? Number(w32.GetWindowThreadProcessId(fgHwnd, pidPtr)) : 0
      const attached = fgTid !== 0 && fgTid !== curTid ? Boolean(w32.AttachThreadInput(curTid, fgTid, true)) : false
      try {
        w32.BringWindowToTop(hwnd)
        const ok = Boolean(w32.SetForegroundWindow(hwnd))
        return ok
      } finally {
        if (attached) {
          try {
            w32.AttachThreadInput(curTid, fgTid, false)
          } catch {
            // ignore
          }
        }
      }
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

  // ---- Alt+Tab Low-Level Hook Helper Process ----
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

  private sendHookCmd(cmd: 'pause' | 'resume' | 'reset' | 'quit'): boolean {
    const proc = this.hookState.proc
    if (!proc || !proc.stdin || proc.stdin.destroyed) return false
    try {
      proc.stdin.write(`${cmd}\n`)
      return true
    } catch {
      return false
    }
  }

  startAltTabHook(binaryPath: string, onEvent: (ev: AltTabHookEvent) => void): AltTabHookStatus {
    this.hookState.binaryPath = binaryPath
    this.hookState.onEvent = onEvent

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
      this.hookState.enabled = true
      this.sendHookCmd('resume')
      this.hookState.message = '已接管 Alt+Tab 窗口切换'
      this.broadcastAltTabStatus()
      return this.getAltTabHookStatus()
    }

    try {
      const child = spawn(binaryPath, [String(process.pid)], {
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      })
      this.hookState.proc = child
      this.hookState.enabled = true
      this.hookState.ready = false
      this.hookState.stdoutBuf = ''
      this.hookState.message = '正在启动 Alt+Tab 钩子进程...'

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
                this.broadcastAltTabStatus()
              } else if (ev.type === 'error') {
                this.hookState.message = `钩子错误: ${ev.message}`
                this.broadcastAltTabStatus()
              }
              this.hookState.onEvent?.(ev)
            } catch {
              // ignore malformed line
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
        // ignore
      }
      try {
        if (!proc.killed) proc.kill()
      } catch {
        // ignore
      }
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
    this.appCache.ts = Date.now()
    this.appCache.apps = apps.slice(0, 300)
    return this.appCache.apps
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
}
