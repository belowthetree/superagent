import fsp from 'node:fs/promises'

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
export const LWA_ALPHA = 0x00000002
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
export const ICON_CACHE_MAX = 512
export const SEM_FAILCRITICALERRORS = 0x0001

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
  'superagent OverlayDock',
  'superagent Widget',
  'superagent Recovery',
])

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
