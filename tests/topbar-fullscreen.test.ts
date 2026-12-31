import path from 'node:path'
import os from 'node:os'
import fsp from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  IpcGatewayService,
  MockNativeTransport,
  OSBridgeService,
  TopbarFullscreenController,
  parseAppBarNotificationCode,
  type HostRuntimeDeps,
  type TopbarFullscreenBundleLike,
} from '@superagent/host-kernel'
import type { SimpleRect } from '@superagent/shared'
import { ABN_FULLSCREENAPP } from '../packages/host-kernel/src/services/win32-constants'

const tempDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeFakeElectronWindow(hwnd: bigint): Electron.BrowserWindow {
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64LE(hwnd)
  return {
    isDestroyed: () => false,
    getNativeWindowHandle: () => buf,
  } as unknown as Electron.BrowserWindow
}

const MON1: SimpleRect = { x: 0, y: 0, w: 1920, h: 1080 }
const MON2: SimpleRect = { x: 1920, y: 0, w: 2560, h: 1440 }

describe('OSBridgeService fullscreen detection & AppBar forceTopmost', () => {
  it('reads per-monitor fullscreen coverage from NativeReadMirror (Z-order edge cases covered by Rust sa-core tests)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-topbar-fs-'))
    tempDirs.push(dir)
    const transport = new MockNativeTransport()
    await transport.connect()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      nativeTransport: transport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    transport.emitMockEvent('mirror.delta', {
      snapshotEpoch: 5,
      monitors: [
        { hmonitor: '1', deviceName: '\\\\.\\DISPLAY1', isPrimary: true, boundsPx: MON1, workAreaPx: MON1, scaleFactor: 1 },
        { hmonitor: '2', deviceName: '\\\\.\\DISPLAY2', isPrimary: false, boundsPx: MON2, workAreaPx: MON2, scaleFactor: 1 },
      ],
      fullscreenByDisplay: {
        '\\\\.\\DISPLAY1': false,
        '\\\\.\\DISPLAY2': true,
      },
    })
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON1)).toBe(false)
    expect(osBridge.isDisplayCoveredByFullscreenWindow(MON2)).toBe(true)

    // forceTopmost forwarded cleanly through wm.enforceBoundsTopmost
    const win = makeFakeElectronWindow(555n)
    osBridge.registerTopAppBar(win, MON1, 1, 40, { displayId: 'display-1', boundsPx: MON1 })
    expect(osBridge.enforceTopAppBarBounds(win, 'display-1', { forceTopmost: true })).toBe(true)
    const enforceCalls = transport.fired.filter((f) => f.method === 'wm.enforceBoundsTopmost')
    expect(enforceCalls).toHaveLength(1)
    expect((enforceCalls[0].params as { forceTopmost: boolean }).forceTopmost).toBe(true)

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
