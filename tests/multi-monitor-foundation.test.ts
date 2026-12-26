import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_MONITORS_CONFIG,
  buildDisplayKey,
  computeDisplayWorkAreaPx,
  findAdjacentDisplay,
  findDisplayAtPointPx,
  findDisplayForRectPx,
  isDisplayManaged,
  resolveDisplayTopbarMode,
  toWorkerWLocalRectPx,
  type DisplayMetrics,
  type MonitorsConfig,
  type SimpleRect,
} from '@superagent/shared'
import {
  ConfigPatchService,
  DisplayRegistry,
  IpcGatewayService,
  OSBridgeService,
  type ElectronDisplayInput,
  type HostRuntimeDeps,
  type Win32MonitorInfo,
} from '@superagent/host-kernel'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function display(partial: Partial<DisplayMetrics> & Pick<DisplayMetrics, 'id' | 'displayKey'>): DisplayMetrics {
  const boundsPx: SimpleRect = partial.boundsPx ?? { x: 0, y: 0, w: 1920, h: 1080 }
  return {
    id: partial.id,
    displayKey: partial.displayKey,
    label: partial.label,
    isPrimary: partial.isPrimary ?? false,
    boundsDip: partial.boundsDip ?? { x: 0, y: 0, w: 1920, h: 1080 },
    workAreaDip: partial.workAreaDip ?? { x: 0, y: 0, w: 1920, h: 1040 },
    boundsPx,
    workAreaPx: partial.workAreaPx ?? { x: boundsPx.x, y: boundsPx.y, w: boundsPx.w, h: boundsPx.h - 40 },
    scaleFactor: partial.scaleFactor ?? 1,
    deviceName: partial.deviceName,
  }
}

const mixedDisplays: DisplayMetrics[] = [
  display({
    id: 'primary',
    displayKey: 'DELL-U2723QE-3840x2160',
    isPrimary: true,
    boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
    workAreaPx: { x: 0, y: 0, w: 3840, h: 2100 },
    scaleFactor: 1.5,
  }),
  display({
    id: 'left',
    displayKey: 'DELL-U2723QE-1920x1080',
    boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
    workAreaPx: { x: -1920, y: 0, w: 1920, h: 1040 },
    scaleFactor: 1,
  }),
]

describe('DisplayRegistry.sync mixed DPI and Win32 association', () => {
  const electronDisplays: ElectronDisplayInput[] = [
    {
      id: 1,
      label: 'DELL-U2723QE',
      isPrimary: true,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      workArea: { x: 0, y: 0, width: 2560, height: 1400 },
      scaleFactor: 1.5,
    },
    {
      id: 2,
      label: 'DELL-U2723QE',
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
      workArea: { x: -1920, y: 0, width: 1920, height: 1040 },
      scaleFactor: 1,
    },
  ]

  const win32Monitors: Win32MonitorInfo[] = [
    {
      hmonitor: '100',
      deviceName: '\\\\.\\DISPLAY1',
      isPrimary: true,
      boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
      workAreaPx: { x: 0, y: 0, w: 3840, h: 2100 },
      scaleFactor: 1.5,
    },
    {
      hmonitor: '200',
      deviceName: '\\\\.\\DISPLAY2',
      isPrimary: false,
      boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: -1920, y: 0, w: 1920, h: 1040 },
      scaleFactor: 1,
    },
  ]

  it('associates Electron displays to authoritative Win32 physical rects without DIP multiplication drift', () => {
    const registry = new DisplayRegistry()
    const synced = registry.sync(electronDisplays, win32Monitors)
    expect(synced).toHaveLength(2)

    const primary = registry.getById('1')
    expect(primary).not.toBeNull()
    expect(primary!.isPrimary).toBe(true)
    expect(primary!.deviceName).toBe('\\\\.\\DISPLAY1')
    expect(primary!.boundsPx).toEqual({ x: 0, y: 0, w: 3840, h: 2160 })
    expect(primary!.workAreaPx).toEqual({ x: 0, y: 0, w: 3840, h: 2100 })
    expect(primary!.boundsDip).toEqual({ x: 0, y: 0, w: 2560, h: 1440 })
    expect(primary!.scaleFactor).toBe(1.5)

    const left = registry.getById('2')
    expect(left).not.toBeNull()
    expect(left!.isPrimary).toBe(false)
    expect(left!.deviceName).toBe('\\\\.\\DISPLAY2')
    expect(left!.boundsPx).toEqual({ x: -1920, y: 0, w: 1920, h: 1080 })
    expect(left!.workAreaPx).toEqual({ x: -1920, y: 0, w: 1920, h: 1040 })
    expect(left!.scaleFactor).toBe(1)

    // 同型号重复显示器会分配彼此不同且稳定的键。
    expect(primary!.displayKey).toBe('DELL-U2723QE-3840x2160')
    expect(left!.displayKey).toBe('DELL-U2723QE-1920x1080')
    expect(new Set(synced.map((d) => d.displayKey)).size).toBe(2)
    expect(registry.getByKey(primary!.displayKey)?.id).toBe('1')
    expect(registry.getByDeviceName('\\\\.\\DISPLAY2')?.id).toBe('2')
    expect(registry.getPrimary()?.id).toBe('1')
  })

  it('copies Win32 bounds verbatim even when Electron DIP topology would multiply differently', () => {
    const registry = new DisplayRegistry()
    const shiftedWin32: Win32MonitorInfo[] = [
      {
        hmonitor: '1',
        deviceName: '\\\\.\\DISPLAY1',
        isPrimary: true,
        boundsPx: { x: 100, y: 50, w: 3840, h: 2160 },
        workAreaPx: { x: 100, y: 50, w: 3840, h: 2100 },
        scaleFactor: 1.5,
      },
      {
        hmonitor: '2',
        deviceName: '\\\\.\\DISPLAY2',
        isPrimary: false,
        boundsPx: { x: -1820, y: 50, w: 1920, h: 1080 },
        workAreaPx: { x: -1820, y: 50, w: 1920, h: 1040 },
        scaleFactor: 1,
      },
    ]
    registry.sync(electronDisplays, shiftedWin32)
    expect(registry.getById('1')!.boundsPx).toEqual({ x: 100, y: 50, w: 3840, h: 2160 })
    expect(registry.getById('2')!.boundsPx).toEqual({ x: -1820, y: 50, w: 1920, h: 1080 })
  })

  it('falls back to bounds * scaleFactor when Win32 monitors are unavailable', () => {
    const registry = new DisplayRegistry()
    const synced = registry.sync([
      {
        id: 'only',
        label: 'Built-in',
        isPrimary: true,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
        scaleFactor: 1.5,
      },
    ])
    expect(synced).toHaveLength(1)
    expect(synced[0].boundsPx).toEqual({ x: 0, y: 0, w: 2880, h: 1620 })
    expect(synced[0].workAreaPx).toEqual({ x: 0, y: 0, w: 2880, h: 1560 })
    expect(synced[0].displayKey).toBe('Built-in-2880x1620')
  })
})

describe('buildDisplayKey', () => {
  it('sanitizes labels, falls back to deviceName, and dedupes collisions', () => {
    expect(
      buildDisplayKey({
        label: '  DELL   U2723QE  ',
        boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
        isPrimary: true,
        index: 0,
      })
    ).toBe('DELL-U2723QE-3840x2160')

    expect(
      buildDisplayKey({
        label: '   ',
        deviceName: '\\\\.\\DISPLAY1',
        boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
        isPrimary: false,
        index: 0,
      })
    ).toBe('DISPLAY1-1920x1080')

    expect(
      buildDisplayKey({
        boundsPx: { x: 0, y: 0, w: 1280, h: 720 },
        isPrimary: false,
        index: 0,
      })
    ).toBe('display-1280x720')

    const used = new Set(['SAME-1920x1080'])
    const second = buildDisplayKey(
      { label: 'SAME', boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 }, isPrimary: false, index: 1 },
      used
    )
    expect(second).toBe('SAME-1920x1080#2')
    const used2 = new Set(['SAME-1920x1080', 'SAME-1920x1080#2'])
    expect(
      buildDisplayKey(
        { label: 'SAME', boundsPx: { x: 3840, y: 0, w: 1920, h: 1080 }, isPrimary: false, index: 1 },
        used2
      )
    ).toBe('SAME-1920x1080#3')
  })
})

describe('monitor config resolution', () => {
  const primary = mixedDisplays[0]
  const left = mixedDisplays[1]

  it('resolves isDisplayManaged for all modes and perMonitor overrides', () => {
    const all: MonitorsConfig = { ...DEFAULT_MONITORS_CONFIG }
    expect(isDisplayManaged(primary, all)).toBe(true)
    expect(isDisplayManaged(left, all)).toBe(true)

    const primaryOnly: MonitorsConfig = { ...all, mode: 'primary-only' }
    expect(isDisplayManaged(primary, primaryOnly)).toBe(true)
    expect(isDisplayManaged(left, primaryOnly)).toBe(false)

    const custom: MonitorsConfig = { ...all, mode: 'custom' }
    expect(isDisplayManaged(primary, custom)).toBe(true)
    expect(isDisplayManaged(left, custom)).toBe(false)

    const withOverride: MonitorsConfig = {
      ...all,
      perMonitor: {
        [primary.displayKey]: { managed: false },
        [left.displayKey]: { managed: true },
      },
    }
    expect(isDisplayManaged(primary, withOverride)).toBe(false)
    expect(isDisplayManaged(left, withOverride)).toBe(true)
  })

  it('resolves topbar mode: primary full, secondary uses config, perMonitor override wins', () => {
    const cfg: MonitorsConfig = { ...DEFAULT_MONITORS_CONFIG, secondaryTopbar: 'minimal' }
    expect(resolveDisplayTopbarMode(primary, cfg)).toBe('full')
    expect(resolveDisplayTopbarMode(left, cfg)).toBe('minimal')
    expect(
      resolveDisplayTopbarMode(left, { ...cfg, secondaryTopbar: 'none' })
    ).toBe('none')
    expect(
      resolveDisplayTopbarMode(primary, {
        ...cfg,
        perMonitor: { [primary.displayKey]: { topbar: 'minimal' } },
      })
    ).toBe('minimal')
    expect(
      resolveDisplayTopbarMode(left, {
        ...cfg,
        perMonitor: { [left.displayKey]: { topbar: 'full' } },
      })
    ).toBe('full')
  })
})

describe('geometry helpers', () => {
  it('finds display at negative-coordinate point and falls back to nearest center outside bounds', () => {
    expect(findDisplayAtPointPx(mixedDisplays, -100, 500)?.id).toBe('left')
    expect(findDisplayAtPointPx(mixedDisplays, 1000, 500)?.id).toBe('primary')
    // 显示器间隙：当前样例是否更靠近左屏中心？改用远右/远上方坐标
    expect(findDisplayAtPointPx(mixedDisplays, 6000, 3000)?.id).toBe('primary')
    expect(findDisplayAtPointPx(mixedDisplays, -5000, 500)?.id).toBe('left')
    expect(findDisplayAtPointPx([], 0, 0)).toBeNull()
  })

  it('assigns cross-monitor rects to the display with largest intersection area', () => {
    // 主要位于左屏，略微重叠到主屏
    const leftHeavy = findDisplayForRectPx(mixedDisplays, { x: -1500, y: 100, w: 1700, h: 800 })
    expect(leftHeavy?.id).toBe('left')
    // 主要位于主屏
    const primaryHeavy = findDisplayForRectPx(mixedDisplays, { x: -200, y: 100, w: 1000, h: 800 })
    expect(primaryHeavy?.id).toBe('primary')
    // 完全无重叠 -> 按中心点最近原则兜底
    const offscreen = findDisplayForRectPx(mixedDisplays, { x: 5000, y: 5000, w: 200, h: 200 })
    expect(offscreen?.id).toBe('primary')
    expect(findDisplayForRectPx([], { x: 0, y: 0, w: 10, h: 10 })).toBeNull()
  })

  it('finds adjacent displays by direction and returns null at edges', () => {
    const displays = [
      ...mixedDisplays,
      display({
        id: 'top',
        displayKey: 'TOP-1920x1080',
        boundsPx: { x: 0, y: -1080, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: -1080, w: 1920, h: 1040 },
      }),
    ]
    expect(findAdjacentDisplay(displays, 'primary', 'l')?.id).toBe('left')
    expect(findAdjacentDisplay(displays, 'left', 'r')?.id).toBe('primary')
    expect(findAdjacentDisplay(displays, 'primary', 'u')?.id).toBe('top')
    expect(findAdjacentDisplay(displays, 'top', 'd')?.id).toBe('primary')
    expect(findAdjacentDisplay(displays, 'left', 'l')).toBeNull()
    expect(findAdjacentDisplay(displays, 'primary', 'r')).toBeNull()
    expect(findAdjacentDisplay(displays, 'primary', 'd')).toBeNull()
    expect(findAdjacentDisplay(displays, 'top', 'u')).toBeNull()
    expect(findAdjacentDisplay(displays, 'missing', 'r')).toBeNull()
  })
})

describe('work area computation and WorkerW local rect conversion', () => {
  it('applies immersive vs native and topbar scaling per display DPI', () => {
    const primary = mixedDisplays[0]
    const left = mixedDisplays[1]

    // immersive 忽略 OS workArea 底部（任务栏），扣除顶栏 40 * 1.5 = 60
    expect(
      computeDisplayWorkAreaPx(primary, { taskbarMode: 'immersive', topbarMode: 'full' })
    ).toEqual({ x: 0, y: 60, w: 3840, h: 2100 })

    // native 尊重 OS workArea（底部仍为 2100，但顶部仍需避让顶栏）
    expect(
      computeDisplayWorkAreaPx(primary, { taskbarMode: 'native', topbarMode: 'full' })
    ).toEqual({ x: 0, y: 60, w: 3840, h: 2040 })

    // 副屏 1.0 缩放下的 minimal 顶栏扣除 40px
    expect(
      computeDisplayWorkAreaPx(left, { taskbarMode: 'immersive', topbarMode: 'minimal' })
    ).toEqual({ x: -1920, y: 40, w: 1920, h: 1040 })

    // none 不扣除顶栏高度
    expect(
      computeDisplayWorkAreaPx(primary, { taskbarMode: 'immersive', topbarMode: 'none' })
    ).toEqual({ x: 0, y: 0, w: 3840, h: 2160 })

    // 副屏 native 保留 OS workArea（包含底部 40px 任务栏内边距）
    expect(
      computeDisplayWorkAreaPx(left, { taskbarMode: 'native', topbarMode: 'none' })
    ).toEqual({ x: -1920, y: 0, w: 1920, h: 1040 })

    // 自定义 topbarHeightDip 仍按该显示器自身的 scaleFactor 缩放
    expect(
      computeDisplayWorkAreaPx(primary, {
        taskbarMode: 'immersive',
        topbarMode: 'full',
        topbarHeightDip: 40,
      }).y
    ).toBe(60)
  })

  it('converts global physical rects into WorkerW-local coordinates using virtual desktop origin', () => {
    const virtualBounds: SimpleRect = { x: -1920, y: 0, w: 5760, h: 2160 }
    expect(
      toWorkerWLocalRectPx({ x: 0, y: 60, w: 3840, h: 2100 }, virtualBounds)
    ).toEqual({ x: 1920, y: 60, w: 3840, h: 2100 })
    expect(
      toWorkerWLocalRectPx({ x: -1920, y: 40, w: 1920, h: 1040 }, virtualBounds)
    ).toEqual({ x: 0, y: 40, w: 1920, h: 1040 })
    expect(
      toWorkerWLocalRectPx({ x: -100.4, y: 10.6, w: 200.5, h: 100.4 }, { x: -200, y: 0, w: 1000, h: 1000 })
    ).toEqual({ x: 100, y: 11, w: 201, h: 100 })
  })
})

describe('ConfigPatchService monitors config merge', () => {
  it('provides defaults and deep-merges bundle + patch perMonitor entries', async () => {
    const dir = await makeTempDir('sa-monitor-cfg-')
    const userdataDir = path.join(dir, 'userdata')
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const cfg = new ConfigPatchService(ctx)

    const initial = await cfg.getMerged()
    expect(initial.monitors).toEqual(DEFAULT_MONITORS_CONFIG)
    expect(initial.monitors.mode).toBe('all-managed')
    expect(initial.monitors.activeOverlayTarget).toBe('focused-window')
    expect(initial.monitors.secondaryTopbar).toBe('minimal')
    expect(initial.monitors.perMonitor).toEqual({})

    await fsp.writeFile(
      path.join(userdataDir, 'desk.bundle.yml'),
      JSON.stringify({
        version: 1,
        desktopAttach: 'manual',
        monitors: {
          mode: 'all-managed',
          secondaryTopbar: 'full',
          perMonitor: {
            'DELL-U2723QE-3840x2160': { managed: false, topbar: 'minimal' },
          },
        },
        plugins: {},
      }),
      'utf8'
    )
    await fsp.writeFile(
      path.join(userdataDir, 'desk.patch.yml'),
      JSON.stringify({
        monitors: {
          mode: 'custom',
          activeOverlayTarget: 'primary',
          perMonitor: {
            'DELL-U2723QE-3840x2160': { topbar: 'none' },
            'HDMI-TV-1920x1080': { managed: false, windowLayoutMode: 'free' },
          },
        },
        plugins: {},
      }),
      'utf8'
    )

    const merged = await cfg.getMerged()
    expect(merged.monitors.mode).toBe('custom')
    expect(merged.monitors.activeOverlayTarget).toBe('primary')
    expect(merged.monitors.showDesktopScope).toBe('all')
    expect(merged.monitors.secondaryTopbar).toBe('full')
    expect(merged.monitors.perMonitor['DELL-U2723QE-3840x2160']).toEqual({
      managed: false,
      topbar: 'none',
    })
    expect(merged.monitors.perMonitor['HDMI-TV-1920x1080']).toEqual({
      managed: false,
      windowLayoutMode: 'free',
    })

    await ctx.fiber.dispose()
  })
})

describe('OSBridgeService multi-display AppBar state', () => {
  interface AppBarCall {
    msg: number
    hwnd: bigint
    rc: { left: number; top: number; right: number; bottom: number }
    uEdge: number
  }

  function makeFakeWindow(hwnd: bigint): Electron.BrowserWindow {
    const buf = Buffer.alloc(8)
    buf.writeBigUInt64LE(hwnd, 0)
    return {
      isDestroyed: () => false,
      getNativeWindowHandle: () => buf,
    } as unknown as Electron.BrowserWindow
  }

  async function setupAppBarTest() {
    const dir = await makeTempDir('sa-multi-appbar-')
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    const appBarCalls: AppBarCall[] = []
    const setWindowPosCalls: Array<{ hwnd: bigint; x: number; y: number; w: number; h: number }> = []
    const stubWin32 = {
      appBarDataSize: 40,
      SHAppBarMessage: (msg: number, abd: { hWnd: bigint; rc: AppBarCall['rc']; uEdge: number }) => {
        appBarCalls.push({
          msg: Number(msg),
          hwnd: BigInt(abd.hWnd),
          rc: { ...abd.rc },
          uEdge: Number(abd.uEdge),
        })
        return 1n
      },
      SetWindowPos: (
        hwnd: bigint,
        _insertAfter: bigint,
        x: number,
        y: number,
        w: number,
        h: number
      ) => {
        setWindowPosCalls.push({ hwnd: BigInt(hwnd), x, y, w, h })
        return true
      },
      GetWindowRect: () => true,
    }
    const cmds: string[] = []
    ;(osBridge as unknown as { loadWin32: () => typeof stubWin32 }).loadWin32 = () => stubWin32
    ;(osBridge as unknown as { sendHookCmd: (cmd: string) => boolean }).sendHookCmd = (cmd: string) => {
      cmds.push(cmd)
      return true
    }
    return { ctx, osBridge, appBarCalls, setWindowPosCalls, cmds }
  }

  const ABM_NEW = 0x00
  const ABM_REMOVE = 0x01
  const ABM_QUERYPOS = 0x02
  const ABM_SETPOS = 0x03

  it('registers per-display AppBars with exact physical boundsPx for negative coords', async () => {
    const { ctx, osBridge, appBarCalls, cmds } = await setupAppBarTest()
    const win1 = makeFakeWindow(111n)
    const win2 = makeFakeWindow(222n)

    const res1 = osBridge.registerTopAppBar(
      win1,
      { x: 0, y: 0, w: 2560, h: 1440 },
      1.5,
      40,
      { displayId: 'display-1', boundsPx: { x: 0, y: 0, w: 3840, h: 2160 } }
    )
    const res2 = osBridge.registerTopAppBar(
      win2,
      // 故意传入错误的 DIP 边界：若按 * 1.5 计算会得到 right=960，而非精确的 0。
      { x: -1280, y: 0, w: 1920, h: 1080 },
      1.5,
      40,
      { displayId: 'display-2', boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 } }
    )
    expect(res1.ok).toBe(true)
    expect(res2.ok).toBe(true)
    expect(osBridge.getRegisteredAppBarCount()).toBe(2)
    expect(osBridge.getActiveWindowsMutations()).toEqual({
      appBarRegistered: true,
      taskbarHiddenByUs: false,
      autoHideChangedByUs: false,
    })

    expect(cmds.filter((c) => c.startsWith('appbar-track '))).toEqual([
      'appbar-track 111',
      'appbar-track 222',
    ])

    const display2Calls = appBarCalls.filter((c) => c.hwnd === 222n)
    expect(display2Calls.some((c) => c.msg === ABM_NEW)).toBe(true)
    expect(display2Calls.some((c) => c.msg === ABM_QUERYPOS)).toBe(true)
    expect(display2Calls.some((c) => c.msg === ABM_SETPOS)).toBe(true)
    for (const call of display2Calls) {
      expect(call.rc.left).toBe(-1920)
      expect(call.rc.right).toBe(0)
      expect(call.rc.top).toBe(0)
      expect(call.uEdge).toBe(1)
    }
    const display1Calls = appBarCalls.filter((c) => c.hwnd === 111n)
    expect(display1Calls.some((c) => c.msg === ABM_SETPOS && c.rc.left === 0 && c.rc.right === 3840)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('unregisters a single display AppBar without disturbing other displays', async () => {
    const { ctx, osBridge, appBarCalls, cmds } = await setupAppBarTest()
    const win1 = makeFakeWindow(111n)
    const win2 = makeFakeWindow(222n)
    osBridge.registerTopAppBar(win1, { x: 0, y: 0, w: 2560, h: 1440 }, 1.5, 40, {
      displayId: 'display-1',
      boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
    })
    osBridge.registerTopAppBar(win2, { x: -1920, y: 0, w: 1920, h: 1080 }, 1, 40, {
      displayId: 'display-2',
      boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
    })

    expect(osBridge.unregisterTopAppBar('display-2')).toBe(true)
    expect(osBridge.getRegisteredAppBarCount()).toBe(1)
    expect(osBridge.getActiveWindowsMutations().appBarRegistered).toBe(true)
    expect(cmds).toContain('appbar-untrack 222')
    expect(cmds).not.toContain('appbar-clear')
    expect(appBarCalls.some((c) => c.msg === ABM_REMOVE && c.hwnd === 222n)).toBe(true)
    expect(appBarCalls.some((c) => c.msg === ABM_REMOVE && c.hwnd === 111n)).toBe(false)

    await ctx.fiber.dispose()
  })

  it('unregisters all AppBars, sends appbar-clear, and clears mutations', async () => {
    const { ctx, osBridge, appBarCalls, cmds } = await setupAppBarTest()
    const win1 = makeFakeWindow(111n)
    const win2 = makeFakeWindow(222n)
    osBridge.registerTopAppBar(win1, { x: 0, y: 0, w: 2560, h: 1440 }, 1.5, 40, {
      displayId: 'display-1',
      boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
    })
    osBridge.registerTopAppBar(win2, { x: -1920, y: 0, w: 1920, h: 1080 }, 1, 40, {
      displayId: 'display-2',
      boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
    })

    expect(osBridge.unregisterAllTopAppBars()).toBe(true)
    expect(osBridge.getRegisteredAppBarCount()).toBe(0)
    expect(osBridge.getActiveWindowsMutations()).toEqual({
      appBarRegistered: false,
      taskbarHiddenByUs: false,
      autoHideChangedByUs: false,
    })
    expect(cmds).toContain('appbar-clear')
    expect(appBarCalls.some((c) => c.msg === ABM_REMOVE && c.hwnd === 111n)).toBe(true)
    expect(appBarCalls.some((c) => c.msg === ABM_REMOVE && c.hwnd === 222n)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('dispatches own-window SetWindowPos calls via koffi .async with SWP_ASYNCWINDOWPOS', async () => {
    const { ctx, osBridge } = await setupAppBarTest()
    const syncCalls: unknown[][] = []
    const asyncCalls: Array<{ flags: number; hwnd: bigint }> = []
    const setWindowPosStub = Object.assign(
      (...args: unknown[]) => {
        syncCalls.push(args)
        return true
      },
      {
        async: (
          hwnd: bigint,
          _insertAfter: number | bigint,
          _x: number,
          _y: number,
          _w: number,
          _h: number,
          flags: number,
          cb: () => void
        ) => {
          asyncCalls.push({ hwnd: BigInt(hwnd), flags })
          cb()
        },
      }
    )
    const stubWin32 = {
      appBarDataSize: 40,
      SHAppBarMessage: (_msg: number, abd: { rc: { left: number; top: number; right: number; bottom: number } }) => {
        abd.rc.bottom = abd.rc.top + 40
        return 1n
      },
      SetWindowPos: setWindowPosStub,
      GetWindowRect: () => false,
    }
    ;(osBridge as unknown as { loadWin32ForMutation: () => typeof stubWin32 }).loadWin32ForMutation =
      () => stubWin32

    const win = Object.assign(makeFakeWindow(777n), {
      isFullScreen: () => false,
      setFullScreen: () => undefined,
    })
    osBridge.registerTopAppBar(
      win,
      { x: 0, y: 0, w: 1920, h: 1080 },
      1,
      40,
      { displayId: 'display-1', boundsPx: { x: 0, y: 0, w: 1920, h: 1080 } }
    )
    osBridge.enforceTopAppBarBounds(win, 'display-1')
    osBridge.pinWindowToBottom(win, { x: 0, y: 0, w: 1920, h: 1080 }, 1, {
      x: 0,
      y: 0,
      w: 1920,
      h: 1080,
    })
    osBridge.raiseWindowTopmost(win, { x: 0, y: 0, w: 200, h: 40 })
    osBridge.raiseWindowNonTopmost(win, { x: 0, y: 0, w: 200, h: 40 })

    expect(syncCalls).toEqual([])
    expect(asyncCalls.length).toBe(5)
    for (const c of asyncCalls) {
      expect(c.hwnd).toBe(777n)
      expect(c.flags & 0x4000).toBe(0x4000)
    }

    await ctx.fiber.dispose()
  })
})

describe('OSBridgeService Win32 monitor probes', () => {
  it('safely lists Win32 monitors and virtual screen bounds on current platform', async () => {
    const dir = await makeTempDir('sa-monitor-os-')
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    expect(() => osBridge.listWin32Monitors()).not.toThrow()
    const monitors = osBridge.listWin32Monitors()
    expect(Array.isArray(monitors)).toBe(true)

    const virtualBounds = osBridge.getVirtualScreenBoundsPx()
    if (process.platform === 'win32') {
      expect(monitors.length).toBeGreaterThan(0)
      const primary = monitors.find((m) => m.isPrimary) ?? monitors[0]
      expect(primary.boundsPx.w).toBeGreaterThan(0)
      expect(primary.boundsPx.h).toBeGreaterThan(0)
      expect(primary.workAreaPx.w).toBeGreaterThan(0)
      expect(primary.workAreaPx.h).toBeGreaterThan(0)
      expect(primary.scaleFactor).toBeGreaterThan(0)
      expect(primary.deviceName).toMatch(/DISPLAY/i)
      expect(virtualBounds).not.toBeNull()
      expect(virtualBounds!.w).toBeGreaterThan(0)
      expect(virtualBounds!.h).toBeGreaterThan(0)
      expect(virtualBounds!.x).toBeLessThanOrEqual(primary.boundsPx.x)
      expect(virtualBounds!.y).toBeLessThanOrEqual(primary.boundsPx.y)
    }

    await ctx.fiber.dispose()
  })

  it('resolves the display of focused external windows including borderless fullscreen apps', async () => {
    const dir = await makeTempDir('sa-focused-display-')
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    osBridge.setDisplaySnapshot([
      {
        id: 'display-1',
        displayKey: 'PRIMARY-1920x1080',
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
        boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
        scaleFactor: 1,
        deviceName: '\\\\.\\DISPLAY1',
      },
      {
        id: 'display-2',
        displayKey: 'SECONDARY-1920x1080',
        isPrimary: false,
        boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
        boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
        scaleFactor: 1,
        deviceName: '\\\\.\\DISPLAY2',
      },
    ])

    let state = {
      hwnd: 42n,
      pid: process.pid + 1,
      className: 'BorderlessGame',
      title: 'Fullscreen App',
      iconic: false,
      rect: { left: 1920, top: 0, right: 3840, bottom: 1080 },
    }
    const writeUtf16 = (str: string, buf: Uint16Array) => {
      const len = Math.min(str.length, buf.length)
      for (let i = 0; i < len; i++) buf[i] = str.charCodeAt(i)
      return len
    }
    const stubWin32 = {
      GetForegroundWindow: () => state.hwnd,
      IsWindow: () => true,
      IsWindowVisible: () => true,
      IsIconic: () => state.iconic,
      GetWindowThreadProcessId: (_hwnd: bigint, pidPtr: number[]) => {
        pidPtr[0] = state.pid
        return 1
      },
      GetClassNameW: (_hwnd: bigint, buf: Uint16Array) => writeUtf16(state.className, buf),
      GetWindowTextW: (_hwnd: bigint, buf: Uint16Array) => writeUtf16(state.title, buf),
      DwmGetWindowAttributeRect: (
        _hwnd: bigint,
        _attr: number,
        out: { left: number; top: number; right: number; bottom: number }
      ) => {
        Object.assign(out, state.rect)
        return 0
      },
      GetWindowRect: (
        _hwnd: bigint,
        out: { left: number; top: number; right: number; bottom: number }
      ) => {
        Object.assign(out, state.rect)
        return true
      },
      MonitorFromWindow: () => 0n,
      MonitorFromRect: () => 0n,
    }
    ;(osBridge as unknown as { loadWin32: () => typeof stubWin32 }).loadWin32 = () => stubWin32

    // 覆盖 display-2 的无边框全屏窗口（会被 classifyWindow / getFocusedWindowFrame 跳过）
    expect(osBridge.getFocusedWindowDisplayId()).toBe('display-2')

    // display-2 上的小对话框窗口
    state = { ...state, className: '#32770', title: 'Dialog', rect: { left: 2200, top: 200, right: 2260, bottom: 240 } }
    expect(osBridge.getFocusedWindowDisplayId()).toBe('display-2')

    // 本进程 PID 返回 null（shell 窗口在 bootstrap 中通过 BrowserWindow 解析）
    state = { ...state, pid: process.pid }
    expect(osBridge.getFocusedWindowDisplayId()).toBeNull()

    // 被忽略的桌面窗口类返回 null
    state = { ...state, pid: process.pid + 1, className: 'Progman', title: 'Program Manager' }
    expect(osBridge.getFocusedWindowDisplayId()).toBeNull()

    // 已最小化窗口返回 null
    state = { ...state, className: 'BorderlessGame', title: 'Fullscreen App', iconic: true }
    expect(osBridge.getFocusedWindowDisplayId()).toBeNull()

    await ctx.fiber.dispose()
  })
})
