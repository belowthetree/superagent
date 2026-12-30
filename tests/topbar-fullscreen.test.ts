import path from 'node:path'
import os from 'node:os'
import fsp from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  IpcGatewayService,
  OSBridgeService,
  TopbarFullscreenController,
  parseAppBarNotificationCode,
  type HostRuntimeDeps,
  type TopbarFullscreenBundleLike,
} from '@superagent/host-kernel'
import type { SimpleRect } from '@superagent/shared'
import {
  ABN_FULLSCREENAPP,
  DWMWA_CLOAKED,
  GWL_EXSTYLE,
  GWL_STYLE,
  GW_OWNER,
  HWND_TOPMOST,
  WS_CAPTION,
  WS_EX_APPWINDOW,
  WS_EX_LAYERED,
  WS_EX_NOACTIVATE,
  WS_EX_TOOLWINDOW,
  WS_EX_TOPMOST,
  WS_EX_TRANSPARENT,
} from '../packages/host-kernel/src/services/os-win32-ffi'

const tempDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

interface FakeWinEntry {
  hwnd: bigint
  pid?: number
  visible?: boolean
  minimized?: boolean
  maximized?: boolean
  cloaked?: number
  windowClass?: string
  title?: string
  style?: number
  exStyle?: number
  owner?: bigint
  rect: { left: number; top: number; right: number; bottom: number }
}

function writeUtf16(buf: Uint16Array, text: string): number {
  const bytes = Buffer.from(text, 'utf16le')
  const count = Math.min(buf.length, Math.floor(bytes.length / 2))
  const view = new Uint16Array(bytes.buffer, bytes.byteOffset, count)
  buf.set(view)
  return count
}

function makeFakeElectronWindow(hwnd: bigint): Electron.BrowserWindow {
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64LE(hwnd)
  return {
    isDestroyed: () => false,
    getNativeWindowHandle: () => buf,
  } as unknown as Electron.BrowserWindow
}

async function createOsBridge() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-topbar-fs-'))
  tempDirs.push(dir)
  const ctx = new Context()
  ctx.provide('hostDeps', {
    userdataDir: path.join(dir, 'userdata'),
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'shared-runtime'),
  } satisfies HostRuntimeDeps)
  new IpcGatewayService(ctx)
  const osBridge = new OSBridgeService(ctx)
  return { ctx, osBridge }
}

function buildEnumMockWin32(windowsInZOrder: FakeWinEntry[], foregroundHwnd = 0n) {
  const byHwnd = new Map<bigint, FakeWinEntry>(windowsInZOrder.map((w) => [w.hwnd, w]))
  return {
    koffi: {
      pointer: (p: unknown) => p,
      register: (fn: unknown) => fn,
      unregister: () => undefined,
    },
    EnumWindowsProto: 'EnumWindowsProto',
    EnumWindows: (cb: (hwnd: bigint, lParam: number) => boolean) => {
      for (const w of windowsInZOrder) {
        if (cb(w.hwnd, 0) === false) break
      }
      return true
    },
    GetForegroundWindow: () => foregroundHwnd,
    GetAncestor: (hwnd: bigint) => hwnd,
    IsWindow: (hwnd: bigint) => byHwnd.has(hwnd),
    IsWindowVisible: (hwnd: bigint) => byHwnd.get(hwnd)?.visible !== false,
    IsIconic: (hwnd: bigint) => Boolean(byHwnd.get(hwnd)?.minimized),
    IsZoomed: (hwnd: bigint) => Boolean(byHwnd.get(hwnd)?.maximized),
    GetWindowThreadProcessId: (hwnd: bigint, pidPtr: number[]) => {
      pidPtr[0] = byHwnd.get(hwnd)?.pid ?? 99999
      return 1
    },
    DwmGetWindowAttribute: (hwnd: bigint, attr: number, outPtr: number[]) => {
      if (attr === DWMWA_CLOAKED) {
        outPtr[0] = byHwnd.get(hwnd)?.cloaked ?? 0
        return 0
      }
      return -1
    },
    GetClassNameW: (hwnd: bigint, buf: Uint16Array) =>
      writeUtf16(buf, byHwnd.get(hwnd)?.windowClass ?? 'Chrome_WidgetWin_1'),
    GetWindowTextW: (hwnd: bigint, buf: Uint16Array) =>
      writeUtf16(buf, byHwnd.get(hwnd)?.title ?? ''),
    GetWindowRect: (
      hwnd: bigint,
      rc: { left: number; top: number; right: number; bottom: number }
    ) => {
      const w = byHwnd.get(hwnd)
      if (!w) return false
      rc.left = w.rect.left
      rc.top = w.rect.top
      rc.right = w.rect.right
      rc.bottom = w.rect.bottom
      return true
    },
    GetWindowLongPtrW: (hwnd: bigint, index: number) => {
      const w = byHwnd.get(hwnd)
      if (!w) return 0n
      if (index === GWL_STYLE) return BigInt(w.style ?? 0)
      if (index === GWL_EXSTYLE) return BigInt(w.exStyle ?? 0)
      return 0n
    },
    GetWindow: (hwnd: bigint, cmd: number) =>
      cmd === GW_OWNER ? (byHwnd.get(hwnd)?.owner ?? 0n) : 0n,
  }
}

const MON1: SimpleRect = { x: 0, y: 0, w: 1920, h: 1080 }
const MON2: SimpleRect = { x: 1920, y: 0, w: 2560, h: 1440 }

describe('OSBridgeService fullscreen detection & AppBar forceTopmost', () => {
  it('detects borderless fullscreen video across common Z-order edge cases', async () => {
    const { ctx, osBridge } = await createOsBridge()
    const inject = (mock: Record<string, unknown>) => {
      ;(osBridge as unknown as { loadWin32: () => Record<string, unknown> }).loadWin32 = () => mock
    }

    const chromeFs: FakeWinEntry = {
      hwnd: 100n,
      title: 'Bilibili - Google Chrome',
      style: 0,
      exStyle: WS_EX_APPWINDOW,
      maximized: false,
      rect: { left: 0, top: 0, right: 1920, bottom: 1080 },
    }

    // 1. 普通无边框 HTML5 视频全屏
    inject(buildEnumMockWin32([chromeFs]))
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)

    // 2. Chrome 全屏上方带有有主“按 Esc 退出全屏”气泡
    inject(
      buildEnumMockWin32([
        {
          hwnd: 101n,
          owner: 100n,
          title: 'Press Esc to exit full screen',
          exStyle: WS_EX_TOPMOST,
          rect: { left: 760, top: 40, right: 1160, bottom: 120 },
        },
        chromeFs,
      ])
    )
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)

    // 3. 上方有置顶小窗 / 画中画
    inject(
      buildEnumMockWin32([
        {
          hwnd: 102n,
          title: 'Picture in picture',
          exStyle: WS_EX_TOPMOST | WS_EX_APPWINDOW,
          rect: { left: 1400, top: 700, right: 1880, bottom: 1000 },
        },
        chromeFs,
      ])
    )
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)

    // 4. 鼠标穿透全屏覆盖层：单独时为 false，压在真实全屏视频上方时仍返回 true
    const clickThroughOverlay: FakeWinEntry = {
      hwnd: 103n,
      title: 'Dimmer',
      exStyle: WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST,
      rect: { left: 0, top: 0, right: 1920, bottom: 1080 },
    }
    inject(buildEnumMockWin32([clickThroughOverlay]))
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)
    inject(buildEnumMockWin32([clickThroughOverlay, chromeFs]))
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)

    // 5. 普通最大化窗口（IsZoomed + WS_CAPTION）不是全屏
    inject(
      buildEnumMockWin32([
        {
          hwnd: 104n,
          title: 'Edge',
          style: WS_CAPTION,
          maximized: true,
          rect: { left: 0, top: 0, right: 1920, bottom: 1080 },
        },
      ])
    )
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)

    // 6. 普通窗口 Alt-Tab 到全屏视频上方后视为被遮挡，返回 false
    inject(
      buildEnumMockWin32([
        {
          hwnd: 105n,
          title: 'VS Code',
          style: WS_CAPTION,
          exStyle: WS_EX_APPWINDOW,
          rect: { left: 100, top: 100, right: 1300, bottom: 900 },
        },
        chromeFs,
      ])
    )
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)

    // 7. 空标题全屏播放器仍被识别
    inject(
      buildEnumMockWin32([
        {
          hwnd: 106n,
          title: '',
          style: 0,
          exStyle: 0,
          rect: { left: 0, top: 0, right: 1920, bottom: 1080 },
        },
      ])
    )
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)

    // 8. DWM cloaked 与最小化的全屏窗口返回 false
    inject(buildEnumMockWin32([{ ...chromeFs, cloaked: 1 }]))
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)
    inject(buildEnumMockWin32([{ ...chromeFs, minimized: true }]))
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)

    // 9. superagent 自身进程窗口被忽略
    inject(buildEnumMockWin32([{ ...chromeFs, pid: process.pid }]))
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)

    // 10. 工具窗 / 无激活提示窗被跳过，不会遮蔽下方全屏视频
    inject(
      buildEnumMockWin32([
        {
          hwnd: 107n,
          title: 'Tooltip',
          exStyle: WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
          rect: { left: 400, top: 20, right: 800, bottom: 100 },
        },
        chromeFs,
      ])
    )
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('evaluates dual monitors independently even when foreground is on the other display', async () => {
    const { ctx, osBridge } = await createOsBridge()
    const vsCodeOnMon1: FakeWinEntry = {
      hwnd: 200n,
      title: 'VS Code',
      style: WS_CAPTION,
      exStyle: WS_EX_APPWINDOW,
      rect: { left: 100, top: 60, right: 1600, bottom: 1000 },
    }
    const videoFsOnMon2: FakeWinEntry = {
      hwnd: 201n,
      title: 'YouTube - Edge',
      style: 0,
      exStyle: WS_EX_APPWINDOW,
      rect: { left: 1920, top: 0, right: 4480, bottom: 1440 },
    }
    ;(osBridge as unknown as { loadWin32: () => Record<string, unknown> }).loadWin32 = () =>
      buildEnumMockWin32([vsCodeOnMon1, videoFsOnMon2], vsCodeOnMon1.hwnd)

    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON2)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('falls back to foreground window check when EnumWindows is absent', async () => {
    const { ctx, osBridge } = await createOsBridge()
    const chromeFs: FakeWinEntry = {
      hwnd: 300n,
      title: 'Fullscreen',
      style: 0,
      exStyle: WS_EX_APPWINDOW,
      rect: { left: 0, top: 0, right: 1920, bottom: 1080 },
    }
    const mock = buildEnumMockWin32([chromeFs], chromeFs.hwnd) as Record<string, unknown>
    delete mock.EnumWindows
    ;(osBridge as unknown as { loadWin32: () => Record<string, unknown> }).loadWin32 = () => mock

    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(true)
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON2)).toBe(false)

    await ctx.fiber.dispose()
  })

  it('re-applies HWND_TOPMOST in enforceTopAppBarBounds when forceTopmost is true', async () => {
    const { ctx, osBridge } = await createOsBridge()
    const setPosCalls: Array<{ insertAfter: bigint; flags: number }> = []
    const stubWin32 = {
      appBarDataSize: 40,
      SHAppBarMessage: (
        _msg: number,
        abd: { rc: { left: number; top: number; right: number; bottom: number } }
      ) => {
        abd.rc.bottom = abd.rc.top + 40
        return 1n
      },
      SetWindowPos: (
        _hwnd: bigint,
        insertAfter: bigint | number,
        _x: number,
        _y: number,
        _w: number,
        _h: number,
        flags: number
      ) => {
        setPosCalls.push({ insertAfter: BigInt(insertAfter), flags })
        return true
      },
      GetWindowRect: (
        _hwnd: bigint,
        rc: { left: number; top: number; right: number; bottom: number }
      ) => {
        rc.left = 0
        rc.top = 0
        rc.right = 1920
        rc.bottom = 40
        return true
      },
    }
    ;(osBridge as unknown as { loadWin32: () => typeof stubWin32 }).loadWin32 = () => stubWin32
    ;(osBridge as unknown as { loadWin32ForMutation: () => typeof stubWin32 }).loadWin32ForMutation =
      () => stubWin32
    ;(osBridge as unknown as { sendHookCmd: () => boolean }).sendHookCmd = () => true

    const win = makeFakeElectronWindow(555n)
    osBridge.registerTopAppBar(win, MON1, 1, 40, { displayId: 'display-1', boundsPx: MON1 })
    const afterRegister = setPosCalls.length
    expect(afterRegister).toBe(1)

    // 默认路径下矩形未变则直接提前返回
    expect(osBridge.enforceTopAppBarBounds(win, 'display-1')).toBe(true)
    expect(setPosCalls.length).toBe(afterRegister)

    // forceTopmost 路径下即使矩形匹配也重新执行 SetWindowPos(HWND_TOPMOST)
    expect(osBridge.enforceTopAppBarBounds(win, 'display-1', { forceTopmost: true })).toBe(true)
    expect(setPosCalls.length).toBe(afterRegister + 1)
    expect(setPosCalls[setPosCalls.length - 1].insertAfter).toBe(BigInt(HWND_TOPMOST))

    await ctx.fiber.dispose()
  })
})

describe('TopbarFullscreenController & parseAppBarNotificationCode', () => {
  it('parses ABN_FULLSCREENAPP notification codes from Buffer, number, and bigint', () => {
    const buf4 = Buffer.alloc(4)
    buf4.writeUInt32LE(ABN_FULLSCREENAPP, 0)
    expect(parseAppBarNotificationCode(buf4)).toBe(ABN_FULLSCREENAPP)

    const buf8 = Buffer.alloc(8)
    buf8.writeBigUInt64LE(BigInt(ABN_FULLSCREENAPP), 0)
    expect(parseAppBarNotificationCode(buf8)).toBe(ABN_FULLSCREENAPP)

    expect(parseAppBarNotificationCode(ABN_FULLSCREENAPP)).toBe(ABN_FULLSCREENAPP)
    expect(parseAppBarNotificationCode(BigInt(ABN_FULLSCREENAPP))).toBe(ABN_FULLSCREENAPP)
    expect(parseAppBarNotificationCode(Buffer.alloc(2))).toBe(0)
    expect(parseAppBarNotificationCode(null)).toBe(0)
    expect(parseAppBarNotificationCode(undefined)).toBe(0)
    expect(parseAppBarNotificationCode(Number.NaN)).toBe(0)
  })

  it('hides and restores per-display topbars, respects shell work-area, and defensively re-hides', () => {
    const makeBundle = (displayId: string) => {
      let visible = true
      const win = {
        isDestroyed: () => false,
        isVisible: () => visible,
        hide: vi.fn(() => {
          visible = false
        }),
        showInactive: vi.fn(() => {
          visible = true
        }),
        setAlwaysOnTop: vi.fn(),
        forceVisibleForTest: () => {
          visible = true
        },
      }
      const bundle: TopbarFullscreenBundleLike & {
        clearEnforceTimer: ReturnType<typeof vi.fn<() => void>>
        win: typeof win
      } = {
        displayId,
        topbarMode: 'full',
        topbarWindow: win,
        win,
        topbarSuppressedByFullscreen: false,
        clearEnforceTimer: vi.fn<() => void>(),
      }
      return bundle
    }

    const b1 = makeBundle('d1')
    const b2 = makeBundle('d2')
    const covered = new Set<string>()
    const shellActive = new Set<string>()
    const restored: string[] = []

    const ctrl = new TopbarFullscreenController({
      isEnabled: () => true,
      isStatusbarEnabled: () => true,
      listBundles: () => [b1, b2],
      isShellWorkAreaActiveOnDisplay: (id) => shellActive.has(id),
      getDisplayBoundsPx: (id) => (id === 'd1' ? MON1 : MON2),
      isDisplayCoveredByFullscreenWindow: (bounds) =>
        covered.has(bounds === MON1 ? 'd1' : 'd2'),
      onRestoreTopbar: (b) => {
        restored.push(b.displayId)
        b.topbarWindow?.showInactive()
      },
    })

    // 仅副屏进入全屏：主屏不受影响
    covered.add('d2')
    expect(ctrl.sync()).toBe(true)
    expect(b1.topbarSuppressedByFullscreen).toBe(false)
    expect(b1.win.hide).not.toHaveBeenCalled()
    expect(b2.topbarSuppressedByFullscreen).toBe(true)
    expect(b2.clearEnforceTimer).toHaveBeenCalledTimes(1)
    expect(b2.win.hide).toHaveBeenCalledTimes(1)

    // 稳态重复调用为 no-op
    expect(ctrl.sync()).toBe(false)
    expect(b2.win.hide).toHaveBeenCalledTimes(1)

    // 防御性重隐：外部意外让已抑制顶栏重新可见时再次隐藏
    b2.win.forceVisibleForTest()
    expect(ctrl.sync()).toBe(false)
    expect(b2.win.hide).toHaveBeenCalledTimes(2)

    // 壳层工作区激活（如打开 ExplorerDeck 或聚焦 AgentHome）时保留顶栏
    shellActive.add('d2')
    expect(ctrl.sync()).toBe(true)
    expect(b2.topbarSuppressedByFullscreen).toBe(false)
    expect(restored).toEqual(['d2'])

    // 关闭壳层工作区后副屏仍处于全屏 -> 再次隐藏
    shellActive.delete('d2')
    expect(ctrl.sync()).toBe(true)
    expect(b2.topbarSuppressedByFullscreen).toBe(true)

    // 退出全屏 -> 恢复副屏顶栏
    covered.delete('d2')
    expect(ctrl.sync()).toBe(true)
    expect(b2.topbarSuppressedByFullscreen).toBe(false)
    expect(restored).toEqual(['d2', 'd2'])
  })

  it('handles ABN_FULLSCREENAPP with immediate + debounced settle sync and manages polling', () => {
    vi.useFakeTimers()
    let statusbarEnabled = true
    let isCovered = false
    const onFullscreenSignal = vi.fn()
    const win = {
      isDestroyed: () => false,
      isVisible: () => true,
      hide: vi.fn(),
      showInactive: vi.fn(),
      setAlwaysOnTop: vi.fn(),
    }
    const bundle: TopbarFullscreenBundleLike = {
      displayId: 'd1',
      topbarMode: 'full',
      topbarWindow: win,
      topbarSuppressedByFullscreen: false,
      clearEnforceTimer: vi.fn(),
    }
    const probe = vi.fn(() => isCovered)

    const ctrl = new TopbarFullscreenController({
      isEnabled: () => true,
      isStatusbarEnabled: () => statusbarEnabled,
      listBundles: () => [bundle],
      isShellWorkAreaActiveOnDisplay: () => false,
      getDisplayBoundsPx: () => MON1,
      isDisplayCoveredByFullscreenWindow: probe,
      onRestoreTopbar: vi.fn(),
      onFullscreenSignal,
      pollIntervalMs: 400,
      settleDelayMs: 80,
    })

    // 非 ABN_FULLSCREENAPP 消息直接忽略
    expect(ctrl.handleAppBarMessage(1)).toBe(false)
    expect(onFullscreenSignal).not.toHaveBeenCalled()

    // ABN_FULLSCREENAPP 立即 sync + 通知，80ms 后 settle 再执行一次
    const buf = Buffer.alloc(4)
    buf.writeUInt32LE(ABN_FULLSCREENAPP, 0)
    expect(ctrl.handleAppBarMessage(buf)).toBe(true)
    expect(probe).toHaveBeenCalledTimes(1)
    expect(onFullscreenSignal).toHaveBeenCalledTimes(1)

    isCovered = true
    vi.advanceTimersByTime(80)
    expect(probe).toHaveBeenCalledTimes(2)
    expect(onFullscreenSignal).toHaveBeenCalledTimes(2)
    expect(bundle.topbarSuppressedByFullscreen).toBe(true)
    expect(win.hide).toHaveBeenCalledTimes(1)

    // 轮询启动与停止
    ctrl.syncPoll()
    vi.advanceTimersByTime(800)
    expect(probe).toHaveBeenCalledTimes(4)

    statusbarEnabled = false
    ctrl.syncPoll()
    vi.advanceTimersByTime(800)
    expect(probe).toHaveBeenCalledTimes(4)

    statusbarEnabled = true
    ctrl.syncPoll()
    ctrl.stop()
    vi.advanceTimersByTime(800)
    expect(probe).toHaveBeenCalledTimes(4)
  })
})
