import fsp from 'node:fs/promises'
import zlib from 'node:zlib'

export interface Win32Bindings {
  koffi: any
  FindWindowW: any
  FindWindowExW: any
  SendMessageTimeoutW: any
  PostMessageW: any
  EnumWindows: any
  EnumWindowsProto: any
  SetParent: any
  SetWindowPos: any
  SetWindowRgn?: any
  BeginDeferWindowPos: any
  DeferWindowPos: any
  EndDeferWindowPos: any
  IsWindow: any
  IsWindowVisible: any
  IsIconic: any
  IsZoomed: any
  IsHungAppWindow?: any
  GetClipboardSequenceNumber?: any
  GetWindowTextW: any
  GetClassNameW: any
  GetWindowRect: any
  GetWindowLongPtrW: any
  SetWindowLongPtrW?: any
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
  CreateEventW?: any
  SetEvent?: any
  ResetEvent?: any
  QueryFullProcessImageNameW: any
  GetLogicalDrives: any
  GetDriveTypeW: any
  GetVolumeInformationW: any
  SetThreadErrorMode: any
  DwmGetWindowAttribute: any
  DwmGetWindowAttributeRect: any
  DwmSetWindowAttribute?: any
  DwmRegisterThumbnail?: any
  DwmUnregisterThumbnail?: any
  DwmUpdateThumbnailProperties?: any
  DwmQueryThumbnailSourceSize?: any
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
  windowPosSize?: number
  windowPosHwndOffset?: number
  windowPosInsertAfterOffset?: number
  windowPosFlagsOffset?: number
  EnumDisplayMonitors: any
  MonitorEnumProc: any
  GetMonitorInfoW: any
  MonitorFromWindow: any
  MonitorFromRect: any
  GetWindowPlacement: any
  GetDpiForMonitor: any
}

export const SWP_NOSIZE = 0x0001
export const SWP_NOMOVE = 0x0002
export const SWP_NOZORDER = 0x0004
export const SWP_NOACTIVATE = 0x0010
export const SWP_FRAMECHANGED = 0x0020
export const SWP_NOOWNERZORDER = 0x0200
export const SWP_ASYNCWINDOWPOS = 0x4000
export const HWND_TOP = 0
export const HWND_BOTTOM = 1
export const HWND_TOPMOST = -1
export const SMTO_NORMAL = 0x0000
export const SW_HIDE = 0
export const SW_MAXIMIZE = 3
export const SW_SHOWNOACTIVATE = 4
export const SW_SHOW = 5
export const SW_MINIMIZE = 6
export const SW_SHOWMINNOACTIVE = 7
export const SW_RESTORE = 9
export const WM_CLOSE = 0x0010
export const WM_WINDOWPOSCHANGING = 0x0046
export const GWL_STYLE = -16
export const GWL_EXSTYLE = -20
export const WS_THICKFRAME = 0x00040000
export const WS_MAXIMIZEBOX = 0x00010000
export const WS_CAPTION = 0x00c00000
export const WS_EX_TRANSPARENT = 0x00000020
export const WS_EX_TOPMOST = 0x00000008
export const WS_EX_TOOLWINDOW = 0x00000080
export const WS_EX_LAYERED = 0x00080000
export const WS_EX_APPWINDOW = 0x00040000
export const WS_EX_NOACTIVATE = 0x08000000
export const GW_HWNDNEXT = 2
export const GW_HWNDPREV = 3
export const GW_OWNER = 4
export const GA_ROOTOWNER = 3
export const ASFW_ANY = 0xffffffff
export const DWMWA_TRANSITIONS_FORCEDISABLED = 3
export const DWMWA_EXTENDED_FRAME_BOUNDS = 9
export const DWMWA_CLOAKED = 14
export const DWMWA_WINDOW_CORNER_PREFERENCE = 33
export const DWMWA_BORDER_COLOR = 34
export const DWMWCP_ROUND = 2
export const DWMWA_COLOR_DEFAULT = 0xffffffff
export const DWM_TNP_RECTDESTINATION = 0x00000001
export const DWM_TNP_OPACITY = 0x00000004
export const DWM_TNP_VISIBLE = 0x00000008
export const DWM_TNP_SOURCECLIENTAREAONLY = 0x00000010
export const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
export const ABM_NEW = 0x00
export const ABM_REMOVE = 0x01
export const ABM_QUERYPOS = 0x02
export const ABM_SETPOS = 0x03
export const ABM_GETSTATE = 0x04
export const ABM_SETSTATE = 0x0a
export const ABE_TOP = 1
export const ABN_FULLSCREENAPP = 2
export const ABS_AUTOHIDE = 0x01
export const SPI_GETWORKAREA = 0x0030
export const WM_USER_APPBAR = 0x0400 + 101
export const MONITOR_DEFAULTTONEAREST = 2
export const MONITORINFOF_PRIMARY = 1
export const MDT_EFFECTIVE_DPI = 0
export const SM_XVIRTUALSCREEN = 76
export const SM_YVIRTUALSCREEN = 77
export const SM_CXVIRTUALSCREEN = 78
export const SM_CYVIRTUALSCREEN = 79

export const IGNORED_WINDOW_CLASSES = new Set([
  'Progman',
  'WorkerW',
  'Shell_TrayWnd',
  'Shell_SecondaryTrayWnd',
  'NotifyIconOverflowWindow',
  'TopLevelWindowForOverflowXamlIsland',
  'XamlExplorerHostIslandWindow',
  'Windows.UI.Core.CoreWindow',
])

export const DEFAULT_FLOATING_PROCESSES = new Set([
  'screenclippinghost',
  'snippingtool',
  'taskmgr',
  'calculatorapp',
])

export const IGNORED_WINDOW_TITLES = new Set([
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
  'superagent Parked',
  'superagent TrayPopup',
  'superagent Recovery',
])

export const ICON_CACHE_MAX = 512
export const SEM_FAILCRITICALERRORS = 0x0001
export const PER_FILE_ICON_EXTS = new Set([
  '.exe',
  '.ico',
  '.lnk',
  '.msi',
  '.scr',
  '.cur',
  '.ani',
  '.dll',
])

export function decodeUtf16Array(input: unknown): string {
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
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0
  }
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

export function encodeRgbaToPng(w: number, h: number, rgba: Buffer): Buffer {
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

export function convertHiconToPngDataUrl(w32: Win32Bindings, hIcon: bigint): string | null {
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

export async function statfsWithTimeout(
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
export const cachedWin32State: {
  attempted: boolean
  bindings: Win32Bindings | null
  error?: string
} = {
  attempted: false,
  bindings: null,
}

export function loadCachedWin32Bindings(): Win32Bindings | null {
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
    const SIZE = koffi.struct('SA_SIZE', {
      cx: 'int32',
      cy: 'int32',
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
    const WINDOWPOS = koffi.struct('SA_WINDOWPOS', {
      hwnd: 'uintptr_t',
      hwndInsertAfter: 'intptr_t',
      x: 'int32',
      y: 'int32',
      cx: 'int32',
      cy: 'int32',
      flags: 'uint32',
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
    // dwmapi.h 使用 1 字节对齐（pshpack1.h），总大小为 45 字节
    const DWM_THUMBNAIL_PROPERTIES = koffi.pack('SA_DWM_THUMBNAIL_PROPERTIES', {
      dwFlags: 'uint32',
      rcDestination: 'SA_RECT',
      rcSource: 'SA_RECT',
      opacity: 'uint8',
      fVisible: 'int32',
      fSourceClientAreaOnly: 'int32',
    })
    let gdi32: any = null
    try {
      gdi32 = koffi.load('gdi32.dll')
    } catch {
      gdi32 = null
    }
    const EnumWindowsProto = koffi.proto(
      'bool __stdcall EnumWindowsProc(uintptr_t hwnd, intptr_t lParam)'
    )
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
      IsHungAppWindow: (() => {
        try {
          return user32.func('bool __stdcall IsHungAppWindow(uintptr_t hWnd)')
        } catch {
          return null
        }
      })(),
      GetClipboardSequenceNumber: (() => {
        try {
          return user32.func('uint32 __stdcall GetClipboardSequenceNumber()')
        } catch {
          return null
        }
      })(),
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(uintptr_t hWnd, uint16* lpString, int nMaxCount)'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(uintptr_t hWnd, uint16* lpClassName, int nMaxCount)'),
      GetWindowRect: user32.func('bool __stdcall GetWindowRect(uintptr_t hWnd, _Out_ SA_RECT* lpRect)'),
      GetWindowLongPtrW: user32.func('intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)'),
      SetWindowLongPtrW: (() => {
        try {
          return user32.func(
            'intptr_t __stdcall SetWindowLongPtrW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)'
          )
        } catch {
          try {
            return user32.func(
              'intptr_t __stdcall SetWindowLongW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)'
            )
          } catch {
            return null
          }
        }
      })(),
      SetWindowRgn: (() => {
        try {
          return user32.func('int __stdcall SetWindowRgn(uintptr_t hWnd, uintptr_t hRgn, bool bRedraw)')
        } catch {
          return null
        }
      })(),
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
      OpenProcess: kernel32.func(
        'uintptr_t __stdcall OpenProcess(uint32 dwDesiredAccess, bool bInheritHandle, uint32 dwProcessId)'
      ),
      CloseHandle: kernel32.func('bool __stdcall CloseHandle(uintptr_t hObject)'),
      CreateEventW: kernel32.func(
        'uintptr_t __stdcall CreateEventW(uintptr_t lpEventAttributes, bool bManualReset, bool bInitialState, str16 lpName)'
      ),
      SetEvent: kernel32.func('bool __stdcall SetEvent(uintptr_t hEvent)'),
      ResetEvent: kernel32.func('bool __stdcall ResetEvent(uintptr_t hEvent)'),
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
        ? dwmapi.func(
            'int32 __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, _Out_ uint32* pvAttribute, uint32 cbAttribute)'
          )
        : null,
      DwmGetWindowAttributeRect: dwmapi
        ? dwmapi.func(
            'int32 __stdcall DwmGetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, _Out_ SA_RECT* pvAttribute, uint32 cbAttribute)'
          )
        : null,
      DwmSetWindowAttribute: (() => {
        if (!dwmapi) return null
        try {
          return dwmapi.func(
            'int32 __stdcall DwmSetWindowAttribute(uintptr_t hwnd, uint32 dwAttribute, uint32* pvAttribute, uint32 cbAttribute)'
          )
        } catch {
          return null
        }
      })(),
      DwmRegisterThumbnail: (() => {
        if (!dwmapi) return null
        try {
          return dwmapi.func(
            'int32 __stdcall DwmRegisterThumbnail(uintptr_t hwndDestination, uintptr_t hwndSource, _Out_ uintptr_t* phThumbnailId)'
          )
        } catch {
          return null
        }
      })(),
      DwmUnregisterThumbnail: (() => {
        if (!dwmapi) return null
        try {
          return dwmapi.func('int32 __stdcall DwmUnregisterThumbnail(uintptr_t hThumbnailId)')
        } catch {
          return null
        }
      })(),
      DwmUpdateThumbnailProperties: (() => {
        if (!dwmapi) return null
        try {
          return dwmapi.func(
            'int32 __stdcall DwmUpdateThumbnailProperties(uintptr_t hThumbnailId, SA_DWM_THUMBNAIL_PROPERTIES* ptnProperties)'
          )
        } catch {
          return null
        }
      })(),
      DwmQueryThumbnailSourceSize: (() => {
        if (!dwmapi) return null
        try {
          return dwmapi.func(
            'int32 __stdcall DwmQueryThumbnailSourceSize(uintptr_t hThumbnailId, _Out_ SA_SIZE* pSize)'
          )
        } catch {
          return null
        }
      })(),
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
      GetObjectW: gdi32
        ? gdi32.func('int __stdcall GetObjectW(uintptr_t h, int c, _Out_ SA_BITMAP* pv)')
        : null,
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
      windowPosSize: koffi.sizeof(WINDOWPOS),
      windowPosHwndOffset: koffi.offsetof(WINDOWPOS, 'hwnd'),
      windowPosInsertAfterOffset: koffi.offsetof(WINDOWPOS, 'hwndInsertAfter'),
      windowPosFlagsOffset: koffi.offsetof(WINDOWPOS, 'flags'),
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
    void SIZE
    void MONITORINFOEXW
    void WINDOWPLACEMENT
    void WINDOWPOS
    void APPBARDATA
    void ICONINFO
    void BITMAP
    void BITMAPINFOHEADER
    void SHFILEINFOW
    void DWM_THUMBNAIL_PROPERTIES
    cachedWin32State.bindings = bindings
    return bindings
  } catch (err) {
    cachedWin32State.error = err instanceof Error ? err.message : String(err)
    return null
  }
}
