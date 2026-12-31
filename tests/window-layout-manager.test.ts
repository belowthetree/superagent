import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DwindleTree,
  computeBspTilingRects,
  computeGridWindowRects,
  computeGridZones,
  computeMonocleRects,
  findSnapZoneAtPoint,
  type OsWindowInfo,
  type SimpleRect,
  type SnapPreviewState,
  type WindowManagerState,
} from '@superagent/shared'
import {
  ConfigPatchService,
  IpcGatewayService,
  OSBridgeService,
  WindowLayoutManager,
  planShowDesktopToggle,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'

const AREA: SimpleRect = { x: 0, y: 54, w: 1920, h: 1026 }

function rectsOverlap(a: SimpleRect, b: SimpleRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function makeWin(hwnd: string, role: 'managed' | 'floating' | 'ignored', extra?: Partial<OsWindowInfo>): OsWindowInfo {
  return {
    hwnd,
    title: `Win ${hwnd}`,
    bounds: { x: 100, y: 100, w: 800, h: 600 },
    windowRole: role,
    isMinimized: false,
    isSuperagent: false,
    ...extra,
  }
}

describe('External window layout algorithms', () => {
  it('computes non-overlapping BSP master-stack rects for 1..5 windows', () => {
    for (let count = 1; count <= 5; count++) {
      const ids = Array.from({ length: count }, (_, i) => `w${i}`)
      const rects = computeBspTilingRects(ids, AREA, 8)
      expect(Object.keys(rects)).toEqual(ids)
      for (const r of Object.values(rects)) {
        expect(r.x).toBeGreaterThanOrEqual(AREA.x)
        expect(r.y).toBeGreaterThanOrEqual(AREA.y)
        expect(r.x + r.w).toBeLessThanOrEqual(AREA.x + AREA.w)
        expect(r.y + r.h).toBeLessThanOrEqual(AREA.y + AREA.h)
      }
      for (let i = 0; i < ids.length; i++) {
        for (let j = i + 1; j < ids.length; j++) {
          expect(rectsOverlap(rects[ids[i]], rects[ids[j]])).toBe(false)
        }
      }
    }
    const two = computeBspTilingRects(['a', 'b'], AREA, 8)
    expect(two.a.w).toBeGreaterThan(two.b.w) // 主区切分比例约 55%
  })

  it('computes non-overlapping Grid rects, Monocle rects, and SnapZone hit testing', () => {
    const grid = computeGridWindowRects(['a', 'b', 'c', 'd'], AREA, 8)
    expect(rectsOverlap(grid.a, grid.b)).toBe(false)
    expect(rectsOverlap(grid.a, grid.c)).toBe(false)

    const monocle = computeMonocleRects(['a', 'b'], AREA, 6)
    expect(monocle.a).toEqual(monocle.b)

    const zones = computeGridZones(AREA, '2x2', 10)
    expect(zones).toHaveLength(4)
    expect(findSnapZoneAtPoint(zones, zones[0].rect.x + 20, zones[0].rect.y + 20)).toBe(0)
    expect(findSnapZoneAtPoint(zones, zones[3].rect.x + 20, zones[3].rect.y + 20)).toBe(3)
    expect(findSnapZoneAtPoint(zones, -50, -50)).toBe(-1)
  })
})

describe('WindowLayoutManager orchestration', () => {
  it('filters floating/ignored/minimized windows, skips UIPI failures, and handles pin + snap drag', () => {
    let windows: OsWindowInfo[] = [
      makeWin('1', 'managed'),
      makeWin('2', 'managed'),
      makeWin('3', 'managed'), // 模拟该 hwnd 触发 UIPI 拒绝
      makeWin('4', 'floating'),
      makeWin('5', 'ignored'),
      makeWin('6', 'managed', { isMinimized: true }),
    ]
    const batches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const states: WindowManagerState[] = []
    const snaps: SnapPreviewState[] = []
    let pinCount = 0

    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => {
        batches.push(placements)
        const failed = placements.filter((p) => p.hwnd === '3').map((p) => p.hwnd)
        const applied = placements.filter((p) => p.hwnd !== '3').map((p) => p.hwnd)
        return { applied, failed }
      },
      getWorkArea: () => AREA,
      emitState: (s) => states.push(s),
      emitSnapPreview: (s) => snaps.push(s),
      pinDesktopToBottom: () => {
        pinCount += 1
      },
      getDesktopHwnd: () => '999',
    })

    // 切换到 tiling 模式仅排布受管且未最小化的窗口（1、2、3）
    wm.setMode('tiling')
    expect(batches[0].map((p) => p.hwnd)).toEqual(['1', '2', '3'])

    // 下次重排会永久跳过被 UIPI 拒绝的 hwnd '3'
    wm.relayout('second')
    expect(batches[1].map((p) => p.hwnd)).toEqual(['1', '2'])

    // 将 hwnd '2' 切换为浮动 -> 仅剩 hwnd '1' 参与平铺
    wm.toggleFloating('2')
    expect(batches[2].map((p) => p.hwnd)).toEqual(['1'])

    // 点击 desktopWindow 会触发 pinDesktopToBottom
    wm.handleWinEvent({ type: 'win-foreground', hwnd: '999' })
    expect(pinCount).toBe(1)

    // Shift+拖拽会发出实时吸附预览并在松手时吸附
    wm.setMode('free')
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: '2' })
    wm.handleWinEvent({ type: 'win-drag-move', hwnd: '2', x: 100, y: 120, shift: true })
    expect(snaps.at(-1)?.active).toBe(true)
    expect(snaps.at(-1)?.hoveredIndex).toBe(0)

    const prevBatchCount = batches.length
    wm.handleWinEvent({ type: 'win-drag-end', hwnd: '2', x: 100, y: 120, shift: true })
    expect(batches.length).toBe(prevBatchCount + 1)
    expect(batches.at(-1)?.[0].hwnd).toBe('2')
    expect(snaps.at(-1)?.active).toBe(false)

    wm.dispose()
  })

  it('defaults taskbarMode to immersive, persists autohide, and queries taskbar status safely', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-taskbar-test-'))
    try {
      const ctx = new Context()
      ctx.provide('hostDeps', {
        userdataDir: dir,
        repoRoot: dir,
        sharedRuntimeDir: dir,
      } satisfies HostRuntimeDeps)
      new IpcGatewayService(ctx)
      const configPatch = new ConfigPatchService(ctx)
      const osBridge = new OSBridgeService(ctx)

      const merged = await configPatch.getMerged()
      expect(merged.taskbarMode).toBe('immersive')
      expect(merged.winDTakeover).toBe(true)

      await configPatch.applyPatch((p) => {
        p.taskbarMode = 'autohide'
        return p
      })
      const mergedAfter = await configPatch.getMerged()
      expect(mergedAfter.taskbarMode).toBe('autohide')

      const st = osBridge.getTaskbarStatus()
      expect(st.mode).toBe('native')
      expect(typeof st.supported).toBe('boolean')
      expect(typeof st.taskbarHidden).toBe('boolean')
      expect(typeof st.autoHideActive).toBe('boolean')
      expect(typeof osBridge.isPrimaryTaskbarVisible()).toBe('boolean')

      await ctx.fiber.dispose()
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('plans Win+D show-desktop toggle (minimize -> reverse restore -> focus desktop)', () => {
    const visible = [
      makeWin('10', 'managed', { isForeground: false }),
      makeWin('20', 'managed', { isForeground: true }),
      makeWin('30', 'managed', { isMinimized: true }),
      makeWin('40', 'ignored', { isSuperagent: true }),
    ]
    const minPlan = planShowDesktopToggle(visible, [])
    expect(minPlan.action).toBe('minimize')
    expect(minPlan.hwnds).toEqual(['10', '20'])
    expect(minPlan.prevForegroundHwnd).toBe('20')

    // 所有外部窗口均已最小化 -> 按逆序恢复
    const allMin = visible.map((w) => (w.isSuperagent ? w : { ...w, isMinimized: true }))
    const resPlan = planShowDesktopToggle(allMin, minPlan.hwnds)
    expect(resPlan.action).toBe('restore')
    expect(resPlan.hwnds).toEqual(['20', '10'])

    // 无最小化窗口且无已保存记录 -> 仅聚焦桌面
    const emptyPlan = planShowDesktopToggle(allMin, [])
    expect(emptyPlan.action).toBe('focus-desktop')

    // 若在显示桌面状态下打开了新的外部窗口 -> 将其最小化
    const withNew = [...allMin, makeWin('50', 'managed', { isForeground: true })]
    const nextMin = planShowDesktopToggle(withNew, minPlan.hwnds)
    expect(nextMin.action).toBe('minimize')
    expect(nextMin.hwnds).toEqual(['50'])
  })

  it('tracks active Windows mutations strictly and treats restoreTaskbarOnExit as a no-op without mutations', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-mutations-test-'))
    try {
      const ctx = new Context()
      ctx.provide('hostDeps', {
        userdataDir: dir,
        repoRoot: dir,
        sharedRuntimeDir: dir,
      } satisfies HostRuntimeDeps)
      new IpcGatewayService(ctx)
      const osBridge = new OSBridgeService(ctx)

      expect(osBridge.getActiveWindowsMutations()).toEqual({
        appBarRegistered: false,
        taskbarHiddenByUs: false,
        autoHideChangedByUs: false,
      })
      expect(osBridge.restoreTaskbarOnExit()).toBe(false)
      await ctx.fiber.dispose()
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('loads shell32 SHAppBarMessage cleanly on Windows', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-appbar-test-'))
    try {
      const ctx = new Context()
      ctx.provide('hostDeps', {
        userdataDir: dir,
        repoRoot: dir,
        sharedRuntimeDir: dir,
      } satisfies HostRuntimeDeps)
      new IpcGatewayService(ctx)
      const osBridge = new OSBridgeService(ctx)
      if (process.platform === 'win32') {
        expect(osBridge.isAppBarSupported()).toBe(true)
      }
      await ctx.fiber.dispose()
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('synchronously restores taskbar auto-hide and visibility even when native hook is ready, and cleans up journal', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-taskbar-restore-'))
    const journalPath = path.join(dir, '.taskbar-takeover.json')
    const makeStubWin32 = (initialState: number) => {
      let currentState = initialState
      const setStateCalls: number[] = []
      const showWindowCalls: Array<[bigint, number]> = []
      const eventLog: string[] = []
      const stub = {
        appBarDataSize: 48,
        FindWindowW: (cls: string) => (cls === 'Shell_TrayWnd' ? 65808n : 0n),
        FindWindowExW: () => 0n,
        CreateEventW: () => {
          eventLog.push('CreateEventW')
          return 777n
        },
        SetEvent: (h: bigint) => {
          eventLog.push(`SetEvent:${h}`)
          return true
        },
        ResetEvent: (h: bigint) => {
          eventLog.push(`ResetEvent:${h}`)
          return true
        },
        CloseHandle: (h: bigint) => {
          eventLog.push(`CloseHandle:${h}`)
          return true
        },
        SHAppBarMessage: (msg: number, data: { lParam: bigint }) => {
          if (msg === 0x04) return BigInt(currentState) // ABM_GETSTATE
          if (msg === 0x0a) {
            // ABM_SETSTATE
            currentState = Number(data.lParam)
            setStateCalls.push(currentState)
            eventLog.push(`ABM_SETSTATE:${currentState}`)
            return 1n
          }
          return 0n
        },
        ShowWindow: (hwnd: bigint, cmd: number) => {
          showWindowCalls.push([hwnd, cmd])
          eventLog.push(`ShowWindow:${cmd}`)
          return true
        },
      }
      return {
        stub,
        getState: () => currentState,
        setStateCalls,
        showWindowCalls,
        eventLog,
      }
    }

    const attachReadyHook = (osBridge: OSBridgeService) => {
      const hookWrites: string[] = []
      const state = osBridge as unknown as {
        hookState: { proc: unknown; ready: boolean }
      }
      state.hookState.proc = {
        stdin: {
          destroyed: false,
          write: (line: string) => {
            hookWrites.push(line)
            return true
          },
        },
        killed: false,
        kill: () => {},
      }
      state.hookState.ready = true
      return hookWrites
    }

    const detachHookBeforeDispose = (osBridge: OSBridgeService) => {
      const state = osBridge as unknown as {
        hookState: { proc: unknown; ready: boolean }
      }
      state.hookState.proc = null
      state.hookState.ready = false
    }

    try {
      // 1) hookReady=true 时调用 restoreTaskbarOnExit() 仍必须同步恢复 ABM_SETSTATE(0) + SW_SHOW 并删除日志
      {
        const w32 = makeStubWin32(0)
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub
        const hookWrites = attachReadyHook(osBridge)

        osBridge.applyTaskbarMode('immersive')
        expect(w32.getState()).toBe(1)
        expect(w32.eventLog).toContain('SetEvent:777')
        expect(fs.existsSync(journalPath)).toBe(true)

        w32.eventLog.length = 0
        expect(osBridge.restoreTaskbarOnExit()).toBe(true)
        expect(hookWrites.some((line) => line.startsWith('taskbar-restore'))).toBe(true)
        expect(w32.setStateCalls).toEqual([1, 0])
        expect(w32.getState()).toBe(0)
        expect(w32.showWindowCalls.some(([, cmd]) => cmd === 5)).toBe(true)
        const resetIdx = w32.eventLog.indexOf('ResetEvent:777')
        const firstShowIdx = w32.eventLog.indexOf('ShowWindow:5')
        expect(resetIdx).toBeGreaterThanOrEqual(0)
        expect(firstShowIdx).toBeGreaterThan(resetIdx)
        expect(fs.existsSync(journalPath)).toBe(false)

        detachHookBeforeDispose(osBridge)
        await ctx.fiber.dispose()
      }

      // 2) hookReady=true 时从 immersive 切回 native 也必须同步恢复 ABM_SETSTATE(0) 并删除日志
      {
        const w32 = makeStubWin32(0)
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub
        attachReadyHook(osBridge)

        osBridge.applyTaskbarMode('immersive')
        expect(w32.getState()).toBe(1)
        expect(fs.existsSync(journalPath)).toBe(true)

        w32.eventLog.length = 0
        osBridge.applyTaskbarMode('native')
        expect(w32.setStateCalls).toEqual([1, 0])
        expect(w32.getState()).toBe(0)
        expect(w32.showWindowCalls.some(([, cmd]) => cmd === 5)).toBe(true)
        expect(w32.eventLog.indexOf('ResetEvent:777')).toBeGreaterThanOrEqual(0)
        expect(w32.eventLog.indexOf('ShowWindow:5')).toBeGreaterThan(
          w32.eventLog.indexOf('ResetEvent:777')
        )
        expect(fs.existsSync(journalPath)).toBe(false)

        detachHookBeforeDispose(osBridge)
        await ctx.fiber.dispose()
      }

      // 2b) hookReady=true 时从 immersive 切到 autohide 也必须先 ResetEvent 再同步 SW_SHOW
      {
        const w32 = makeStubWin32(0)
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub
        attachReadyHook(osBridge)

        osBridge.applyTaskbarMode('immersive')
        w32.eventLog.length = 0
        osBridge.applyTaskbarMode('autohide')
        expect(w32.eventLog.indexOf('ResetEvent:777')).toBeGreaterThanOrEqual(0)
        expect(w32.eventLog.indexOf('ShowWindow:5')).toBeGreaterThan(
          w32.eventLog.indexOf('ResetEvent:777')
        )
        expect(fs.existsSync(journalPath)).toBe(true)

        detachHookBeforeDispose(osBridge)
        await ctx.fiber.dispose()
      }

      // 3) 崩溃恢复：磁盘残留 .taskbar-takeover.json（含 taskbarHiddenByUs: true）且系统当前为自动隐藏时，退出仍能恢复为 0 并 SW_SHOW
      {
        await fsp.writeFile(
          journalPath,
          JSON.stringify({
            prevAutoHideState: 0,
            autoHideChangedByUs: true,
            taskbarHiddenByUs: true,
            pid: 99999,
            ts: Date.now(),
          }),
          'utf8'
        )
        const w32 = makeStubWin32(1)
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub

        expect(osBridge.restoreTaskbarOnExit()).toBe(true)
        expect(w32.setStateCalls).toEqual([0])
        expect(w32.getState()).toBe(0)
        expect(w32.showWindowCalls.some(([, cmd]) => cmd === 5)).toBe(true)
        expect(fs.existsSync(journalPath)).toBe(false)

        await ctx.fiber.dispose()
      }

      // 4) 保留用户原有自动隐藏设置：无日志且初始 ABM_GETSTATE=1 时不写入日志也不关闭自动隐藏
      {
        const w32 = makeStubWin32(1)
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub

        osBridge.applyTaskbarMode('immersive')
        expect(osBridge.getActiveWindowsMutations().autoHideChangedByUs).toBe(false)
        expect(osBridge.getActiveWindowsMutations().taskbarHiddenByUs).toBe(true)
        expect(JSON.parse(await fsp.readFile(journalPath, 'utf8'))).toMatchObject({
          autoHideChangedByUs: false,
          taskbarHiddenByUs: true,
        })

        expect(osBridge.restoreTaskbarOnExit()).toBe(true)
        expect(w32.setStateCalls).toEqual([])
        expect(w32.getState()).toBe(1)
        expect(w32.showWindowCalls.some(([, cmd]) => cmd === 5)).toBe(true)
        expect(fs.existsSync(journalPath)).toBe(false)

        await ctx.fiber.dispose()
      }

      // 5) 幂等性：连续 immersive 与 immersive <-> autohide 切换仅下发 1 次 ABM_SETSTATE(1)，退出时精确还原 [1, 0]
      {
        const w32 = makeStubWin32(0)
        const origFindWindowExW = w32.stub.FindWindowExW
        let secCalled = false
        w32.stub.FindWindowExW = (
          parent?: bigint,
          after?: bigint,
          cls?: string
        ) => {
          if (cls === 'Shell_SecondaryTrayWnd' && !secCalled && after === 0n) {
            secCalled = true
            return 65868n
          }
          return origFindWindowExW()
        }
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub

        osBridge.applyTaskbarMode('immersive')
        osBridge.applyTaskbarMode('immersive')
        osBridge.applyTaskbarMode('autohide')
        osBridge.applyTaskbarMode('immersive')
        expect(w32.setStateCalls).toEqual([1])
        expect(osBridge.getActiveWindowsMutations().autoHideChangedByUs).toBe(true)

        // rehideTaskbarsIfImmersive 仅执行 SW_HIDE（含副屏任务栏），绝不调用 ABM_SETSTATE
        secCalled = false
        w32.showWindowCalls.length = 0
        expect(osBridge.rehideTaskbarsIfImmersive()).toBe(true)
        expect(w32.setStateCalls).toEqual([1])
        expect(w32.showWindowCalls).toEqual([
          [65808n, 0],
          [65868n, 0],
        ])

        // autohide 模式下 rehideTaskbarsIfImmersive 为 no-op
        osBridge.applyTaskbarMode('autohide')
        w32.showWindowCalls.length = 0
        expect(osBridge.rehideTaskbarsIfImmersive()).toBe(false)
        expect(w32.showWindowCalls).toEqual([])

        // native 模式下 rehideTaskbarsIfImmersive 为 no-op，退出精确还原为 [1, 0]
        osBridge.applyTaskbarMode('native')
        w32.showWindowCalls.length = 0
        expect(osBridge.rehideTaskbarsIfImmersive()).toBe(false)
        expect(w32.setStateCalls).toEqual([1, 0])
        expect(fs.existsSync(journalPath)).toBe(false)

        await ctx.fiber.dispose()
      }

      // 6) 系统实时 ABM_GETSTATE 已为 0 时，restoreTaskbarOnExit 跳过冗余 ABM_SETSTATE(0)，但仍 SW_SHOW 并清理日志
      {
        await fsp.writeFile(
          journalPath,
          JSON.stringify({
            prevAutoHideState: 0,
            autoHideChangedByUs: true,
            taskbarHiddenByUs: true,
            pid: 99999,
            ts: Date.now(),
          }),
          'utf8'
        )
        const w32 = makeStubWin32(0)
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir: dir,
          repoRoot: dir,
          sharedRuntimeDir: dir,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const osBridge = new OSBridgeService(ctx)
        ;(osBridge as unknown as { loadWin32: () => unknown }).loadWin32 = () => w32.stub

        expect(osBridge.restoreTaskbarOnExit()).toBe(true)
        expect(w32.setStateCalls).toEqual([])
        expect(w32.showWindowCalls.some(([, cmd]) => cmd === 5)).toBe(true)
        expect(fs.existsSync(journalPath)).toBe(false)

        await ctx.fiber.dispose()
      }
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Hyprland DwindleTree BSP engine', () => {
  const WIDE: SimpleRect = { x: 0, y: 0, w: 1920, h: 1080 }

  it('supports smartGaps for single window and dynamic aspect-ratio spiral splitting', () => {
    const tree = new DwindleTree({ gapsIn: 8, gapsOut: 10, smartGaps: true, defaultSplitRatio: 0.5 })
    tree.insert('a', null, WIDE)
    // 单窗口以 0 间距填满整个区域
    expect(tree.computeRects(WIDE)['a']).toEqual(WIDE)

    // 宽屏 1920x1080 水平切分（'h'）
    tree.insert('b', 'a', WIDE)
    const r2 = tree.computeRects(WIDE)
    expect(r2.a.x).toBe(10)
    expect(r2.a.y).toBe(10)
    expect(r2.b.x).toBeGreaterThan(r2.a.x + r2.a.w)
    expect(r2.a.h).toBe(r2.b.h)
    expect(r2.a.w).toBeGreaterThan(0)
    expect(r2.b.w).toBeLessThan(1000)

    // 焦点叶子 'b' 约为 946x1060（高大于宽）-> 垂直切分（'v'），且 'a' 保持不变！
    tree.insert('c', 'b', WIDE)
    const r3 = tree.computeRects(WIDE)
    expect(r3.a).toEqual(r2.a)
    expect(r3.c.y).toBeGreaterThan(r3.b.y + r3.b.h)
    expect(r3.b.w).toBe(r3.c.w)

    // 焦点叶子 'c' 约为 946x526（宽大于高）-> 水平切分（'h'），且 'a' 和 'b' 保持不变！
    tree.insert('d', 'c', WIDE)
    const r4 = tree.computeRects(WIDE)
    expect(r4.a).toEqual(r3.a)
    expect(r4.b).toEqual(r3.b)
    expect(r4.d.x).toBeGreaterThan(r4.c.x + r4.c.w)

    // 关闭 'c' 会将兄弟节点 'd' 提升到 'c' 的父矩形区域，且不影响 'a' 或 'b'
    tree.remove('c')
    const rAfterClose = tree.computeRects(WIDE)
    expect(rAfterClose.a).toEqual(r3.a)
    expect(rAfterClose.b).toEqual(r3.b)
    expect(rAfterClose.d).toEqual(r3.c)
  })

  it('supports neighbor lookup, swap, togglesplit, resize clamping, and preselect', () => {
    const tree = new DwindleTree({ gapsIn: 8, gapsOut: 10, smartGaps: true })
    tree.insert('a', null, WIDE)
    tree.insert('b', 'a', WIDE)
    tree.insert('c', 'b', WIDE)

    expect(tree.findNeighbor('a', 'r', WIDE)).toBe('b')
    expect(tree.findNeighbor('b', 'd', WIDE)).toBe('c')
    expect(tree.findNeighbor('c', 'u', WIDE)).toBe('b')
    expect(tree.findNeighbor('c', 'l', WIDE)).toBe('a')

    // 原地交换 a <-> b
    expect(tree.swapInDirection('a', 'r', WIDE)).toBe('b')
    const swapped = tree.computeRects(WIDE)
    expect(swapped.b.x).toBe(10)
    expect(swapped.a.x).toBeGreaterThan(swapped.b.x)

    // 在 'c' 上切换切分方向会翻转其父节点（a/c 由垂直变为水平）
    expect(tree.toggleSplit('c')).toBe(true)
    const flipped = tree.computeRects(WIDE)
    expect(flipped.a.y).toBe(flipped.c.y)
    expect(flipped.c.x).toBeGreaterThan(flipped.a.x)

    // 调整大小时会干净地钳制在 [0.15, 0.85] 范围内
    for (let i = 0; i < 20; i++) tree.resizeSplit('b', 0.1)
    const grown = tree.computeRects(WIDE)
    expect(grown.b.w / WIDE.w).toBeGreaterThan(0.8)
    expect(grown.b.w / WIDE.w).toBeLessThan(0.88)

    // 预选方向会无视宽高比强制指定下一次切分轴
    tree.setPreselect('v')
    tree.insert('e', 'b', WIDE)
    const afterPre = tree.computeRects(WIDE)
    expect(afterPre.e.y).toBeGreaterThan(afterPre.b.y + afterPre.b.h)
    expect(tree.getPreselect()).toBeNull()
  })

  it('keeps Dwindle tile positions stable when MRU reorders listWindows and supports drag-to-swap', () => {
    let windows: OsWindowInfo[] = [
      makeWin('1', 'managed', { title: 'One', isForeground: true }),
      makeWin('2', 'managed', { title: 'Two', isForeground: false }),
      makeWin('3', 'managed', { title: 'Three', isForeground: false }),
    ]
    const lastRects = new Map<string, SimpleRect>()
    const focused: string[] = []
    const snaps: SnapPreviewState[] = []

    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => {
        for (const p of placements) lastRects.set(p.hwnd, p.rect)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      getWorkArea: () => WIDE,
      emitState: () => undefined,
      emitSnapPreview: (s) => snaps.push(s),
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
    })

    wm.setMode('tiling')
    const initial1 = { ...lastRects.get('1')! }
    const initial2 = { ...lastRects.get('2')! }
    const initial3 = { ...lastRects.get('3')! }

    // 模拟 Alt+Tab MRU 重排 listWindows() -> 窗口零跳动！
    windows = [
      makeWin('3', 'managed', { title: 'Three', isForeground: true }),
      makeWin('2', 'managed', { title: 'Two', isForeground: false }),
      makeWin('1', 'managed', { title: 'One', isForeground: false }),
    ]
    wm.relayout('mru-shuffle')
    expect(lastRects.get('1')).toEqual(initial1)
    expect(lastRects.get('2')).toEqual(initial2)
    expect(lastRects.get('3')).toEqual(initial3)

    // Hyprland 风格方向聚焦：从 '3' 向左移动到 '1'
    expect(wm.moveFocus('l')).toBe('1')
    expect(focused).toEqual(['1'])

    // 将 '1' 拖到 '2' 上（不按 Shift）-> 高亮交换区域并在松手时精确互换矩形
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: '1' })
    wm.handleWinEvent({
      type: 'win-drag-move',
      hwnd: '1',
      x: initial2.x + 20,
      y: initial2.y + 20,
      shift: false,
    })
    expect(snaps.at(-1)?.active).toBe(true)
    expect(snaps.at(-1)?.zones.some((z) => z.id === 'swap:2')).toBe(true)

    wm.handleWinEvent({
      type: 'win-drag-end',
      hwnd: '1',
      x: initial2.x + 20,
      y: initial2.y + 20,
      shift: false,
    })
    expect(lastRects.get('1')).toEqual(initial2)
    expect(lastRects.get('2')).toEqual(initial1)
    expect(wm.getState().algorithm).toBe('dwindle')

    wm.dispose()
  })

  it('supports 4-direction moveFocus in tiling mode and disables it outside tiling mode', () => {
    const windows: OsWindowInfo[] = [
      makeWin('1', 'managed', { title: 'Left', isForeground: true }),
      makeWin('2', 'managed', { title: 'TopRight', isForeground: false }),
      makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
    ]
    const focused: string[] = []

    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      getWorkArea: () => WIDE,
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
    })

    wm.setMode('tiling')
    expect(wm.moveFocus('r')).toBe('2')
    expect(wm.moveFocus('d')).toBe('3')
    expect(wm.moveFocus('u')).toBe('2')
    expect(wm.moveFocus('l')).toBe('1')
    expect(focused).toEqual(['2', '3', '2', '1'])

    wm.setMode('free')
    expect(wm.moveFocus('r')).toBeNull()
    expect(wm.moveFocus('l')).toBeNull()
    expect(wm.moveFocus('u')).toBeNull()
    expect(wm.moveFocus('d')).toBeNull()
    expect(focused).toEqual(['2', '3', '2', '1'])

    wm.dispose()
  })

  it('supports consecutive 4-direction swapWindow keeping focusedHwnd tracked and disables outside tiling mode', () => {
    const windows: OsWindowInfo[] = [
      makeWin('1', 'managed', { title: 'Left', isForeground: true }),
      makeWin('2', 'managed', { title: 'TopRight', isForeground: false }),
      makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
    ]
    const lastRects = new Map<string, SimpleRect>()

    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => {
        for (const p of placements) lastRects.set(p.hwnd, p.rect)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: () => WIDE,
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
    })

    wm.setMode('tiling')
    const slotLeft = { ...lastRects.get('1')! }
    const slotTopRight = { ...lastRects.get('2')! }
    const slotBottomRight = { ...lastRects.get('3')! }

    expect(wm.swapWindow('r')).toBe(true)
    expect(wm.getState().focusedHwnd).toBe('1')
    expect(lastRects.get('1')).toEqual(slotTopRight)
    expect(lastRects.get('2')).toEqual(slotLeft)

    expect(wm.swapWindow('d')).toBe(true)
    expect(wm.getState().focusedHwnd).toBe('1')
    expect(lastRects.get('1')).toEqual(slotBottomRight)
    expect(lastRects.get('3')).toEqual(slotTopRight)

    expect(wm.swapWindow('u')).toBe(true)
    expect(wm.getState().focusedHwnd).toBe('1')
    expect(lastRects.get('1')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)

    expect(wm.swapWindow('l')).toBe(true)
    expect(wm.getState().focusedHwnd).toBe('1')
    expect(lastRects.get('1')).toEqual(slotLeft)
    expect(lastRects.get('2')).toEqual(slotTopRight)

    wm.setMode('free')
    expect(wm.swapWindow('r')).toBe(false)
    expect(wm.swapWindow('l')).toBe(false)
    expect(wm.swapWindow('u')).toBe(false)
    expect(wm.swapWindow('d')).toBe(false)

    wm.dispose()
  })

  it('supports tiling-exclusive minimizeActive and toggleMaximizeActive and disables all 4 actions outside tiling mode', () => {
    let windows: OsWindowInfo[] = [
      makeWin('1', 'managed', { title: 'Left', isForeground: true }),
      makeWin('2', 'managed', { title: 'TopRight', isForeground: false }),
      makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
    ]
    const lastRects = new Map<string, SimpleRect>()
    const minimized: string[] = []
    const maximizedSet = new Set<string>()
    const maximizedCalls: string[] = []
    const restoredCalls: string[] = []
    const focusedCalls: string[] = []

    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => {
        for (const p of placements) lastRects.set(p.hwnd, p.rect)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      focusWindow: (hwnd) => {
        focusedCalls.push(hwnd)
        return true
      },
      minimizeWindow: (hwnd) => {
        minimized.push(hwnd)
        windows = windows.map((w) => (w.hwnd === hwnd ? { ...w, isMinimized: true, isForeground: false } : w))
        return true
      },
      maximizeWindow: (hwnd) => {
        maximizedSet.add(hwnd)
        maximizedCalls.push(hwnd)
        return true
      },
      restoreWindow: (hwnd) => {
        maximizedSet.delete(hwnd)
        restoredCalls.push(hwnd)
        return true
      },
      isWindowMaximized: (hwnd) => maximizedSet.has(hwnd),
      getWorkArea: () => WIDE,
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
    })

    wm.setMode('tiling')
    const slotLeft = { ...lastRects.get('1')! }
    const slotTopRight = { ...lastRects.get('2')! }
    const slotBottomRight = { ...lastRects.get('3')! }

    // 将 '1' 最大化为覆盖在底层 Dwindle 平铺之上的 Hyprland 风格居中浮动层
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(maximizedCalls).toEqual([])
    expect(wm.getState().maximizedHwnd).toBe('1')
    expect(focusedCalls.at(-1)).toBe('1')
    const floatRect1 = { ...lastRects.get('1')! }
    expect(floatRect1.x).toBeGreaterThan(WIDE.x)
    expect(floatRect1.y).toBeGreaterThan(WIDE.y)
    expect(floatRect1.w).toBeGreaterThan(slotLeft.w)
    expect(floatRect1.w).toBeLessThan(WIDE.w)
    expect(floatRect1.h).toBeLessThan(WIDE.h)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)

    // 后台重排会保持 '1' 处于浮动最大化矩形，底层平铺保持完好
    wm.relayout('bg-event')
    expect(lastRects.get('1')).toEqual(floatRect1)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)
    expect(wm.getState().maximizedHwnd).toBe('1')

    // 最大化状态下最小化会将 '1' 恢复回原始平铺位，而不是最小化
    expect(wm.minimizeActive()).toBe(true)
    expect(minimized).toEqual([])
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(wm.getState().focusedHwnd).toBe('1')
    expect(focusedCalls.at(-1)).toBe('1')
    expect(lastRects.get('1')).toEqual(slotLeft)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)

    // 将 '1' 最大化后再关闭最大化会精确恢复 Dwindle 槽位
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBe('1')
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(lastRects.get('1')).toEqual(slotLeft)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)

    // 在常规平铺状态下最小化 '1' 会将其最小化、扩展其余平铺窗口并聚焦相邻窗口 '2'
    expect(wm.minimizeActive()).toBe(true)
    expect(minimized).toEqual(['1'])
    expect(focusedCalls.at(-1)).toBe('2')
    expect(wm.getState().focusedHwnd).toBe('2')
    expect(lastRects.get('2')!.w).toBeGreaterThan(slotTopRight.w)
    expect(lastRects.get('3')!.w).toBeGreaterThan(slotBottomRight.w)

    // 对 '2' 执行浮动最大化后，moveFocus('d') 切到 '3' 会取消 '2' 的最大化并恢复其平铺位
    const expanded2 = { ...lastRects.get('2')! }
    const expanded3 = { ...lastRects.get('3')! }
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBe('2')
    expect(wm.moveFocus('d')).toBe('3')
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(lastRects.get('2')).toEqual(expanded2)
    expect(lastRects.get('3')).toEqual(expanded3)

    // 这 4 个快捷键操作在 'tiling' 模式外（'free'、'grid'、'monocle'）均已禁用
    for (const nonTiling of ['free', 'grid', 'monocle'] as const) {
      wm.setMode(nonTiling)
      const prevMax = maximizedCalls.length
      const prevMin = minimized.length
      const prevFocus = focusedCalls.length
      expect(wm.moveFocus('r')).toBeNull()
      expect(wm.swapWindow('r')).toBe(false)
      expect(wm.minimizeActive()).toBe(false)
      expect(wm.toggleMaximizeActive()).toBe(false)
      expect(maximizedCalls.length).toBe(prevMax)
      expect(minimized.length).toBe(prevMin)
      expect(focusedCalls.length).toBe(prevFocus)
    }

    wm.dispose()
  })

  it('persists last selected windowLayoutMode across serialized patches and restores it on startup relayout', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-wm-persist-'))
    try {
      const userdataDir = path.join(dir, 'userdata')
      const makeCtx = () => {
        const ctx = new Context()
        ctx.provide('hostDeps', {
          userdataDir,
          repoRoot: dir,
          sharedRuntimeDir: path.join(dir, 'shared-runtime'),
          autoGrantPermissions: true,
        } satisfies HostRuntimeDeps)
        new IpcGatewayService(ctx)
        const cfg = new ConfigPatchService(ctx)
        return { ctx, cfg }
      }

      const first = makeCtx()
      // 并发 patch 必须严格串行化，不得丢失任一字段
      await Promise.all([
        first.cfg.applyPatch((p) => {
          p.windowLayoutMode = 'tiling'
          return p
        }),
        first.cfg.applyPatch((p) => {
          p.taskbarMode = 'autohide'
          return p
        }),
      ])
      await first.ctx.fiber.dispose()

      // 全新启动会读回两项持久化设置
      const second = makeCtx()
      const merged = await second.cfg.getMerged()
      expect(merged.windowLayoutMode).toBe('tiling')
      expect(merged.taskbarMode).toBe('autohide')
      await second.ctx.fiber.dispose()

      // 使用 initialMode 初始化的新 WindowLayoutManager 在启动重排时会立即平铺并跟踪叶子节点
      const windows: OsWindowInfo[] = [
        makeWin('1', 'managed', { title: 'Left', isForeground: true }),
        makeWin('2', 'managed', { title: 'Right', isForeground: false }),
      ]
      const lastRects = new Map<string, SimpleRect>()
      const focused: string[] = []
      const wm = new WindowLayoutManager({
        listWindows: () => windows,
        applyBatch: (placements) => {
          for (const p of placements) lastRects.set(p.hwnd, p.rect)
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        focusWindow: (hwnd) => {
          focused.push(hwnd)
          return true
        },
        getWorkArea: () => WIDE,
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        initialMode: merged.windowLayoutMode,
        dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
      })

      expect(wm.getMode()).toBe('tiling')
      wm.relayout('startup')
      expect(wm.getState().managedCount).toBe(2)
      expect(rectsOverlap(lastRects.get('1')!, lastRects.get('2')!)).toBe(false)
      expect(wm.moveFocus('r')).toBe('2')
      expect(focused).toEqual(['2'])

      wm.dispose()
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })
})

function collectTreeLeaves(node: ReturnType<DwindleTree['getRoot']>): string[] {
  if (!node) return []
  if (node.kind === 'leaf') return [node.hwnd]
  return [...collectTreeLeaves(node.first), ...collectTreeLeaves(node.second)]
}

describe('Win+D Show Desktop Dwindle stability regressions', () => {
  const WIDE: SimpleRect = { x: 0, y: 0, w: 1920, h: 1080 }

  it('preserves Dwindle tree across >600ms Show Desktop, stray OS events, and scrambled MRU on restore', () => {
    vi.useFakeTimers()
    try {
      let windows: OsWindowInfo[] = [
        makeWin('1', 'managed', { title: 'Left', isForeground: true }),
        makeWin('2', 'managed', { title: 'Chrome', isForeground: false }),
        makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
      ]
      const lastRects = new Map<string, SimpleRect>()

      const wm = new WindowLayoutManager({
        listWindows: () => windows,
        applyBatch: (placements) => {
          for (const p of placements) lastRects.set(p.hwnd, p.rect)
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        getWorkArea: () => WIDE,
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
      })

      wm.setMode('tiling')
      const slotLeft = { ...lastRects.get('1')! }
      const slotTopRight = { ...lastRects.get('2')! }
      const slotBottomRight = { ...lastRects.get('3')! }

      // 进入显示桌面并最小化所有窗口
      wm.beginShowDesktop(['1', '2', '3'])
      windows = windows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))

      // 等待超过 600ms，期间触发噪点 OS 事件与意外重排
      vi.advanceTimersByTime(2000)
      wm.handleWinEvent({ type: 'win-minimize', hwnd: '1' })
      wm.handleWinEvent({ type: 'win-hide', hwnd: '2' })
      wm.handleWinEvent({ type: 'win-show', hwnd: '9999' })
      wm.handleWinEvent({ type: 'win-destroy', hwnd: '9999' })
      wm.relayout('win-show')
      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toEqual(['1', '2', '3'])

      // 使用打乱的 MRU 顺序 [1, 3, 2] 恢复
      windows = [
        makeWin('1', 'managed', { title: 'Left', isForeground: true }),
        makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
        makeWin('2', 'managed', { title: 'Chrome', isForeground: false }),
      ]
      wm.endShowDesktop(['3', '2', '1'])
      vi.advanceTimersByTime(100)

      expect(lastRects.get('1')).toEqual(slotLeft)
      expect(lastRects.get('2')).toEqual(slotTopRight)
      expect(lastRects.get('3')).toEqual(slotBottomRight)

      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not prune a slow-restoring Chrome window during staggered Win+D restore', () => {
    vi.useFakeTimers()
    try {
      let windows: OsWindowInfo[] = [
        makeWin('1', 'managed', { title: 'Left', isForeground: true }),
        makeWin('2', 'managed', { title: 'Chrome', isForeground: false }),
        makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
      ]
      const lastRects = new Map<string, SimpleRect>()

      const wm = new WindowLayoutManager({
        listWindows: () => windows,
        applyBatch: (placements) => {
          for (const p of placements) lastRects.set(p.hwnd, p.rect)
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        getWorkArea: () => WIDE,
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
      })

      wm.setMode('tiling')
      const slotLeft = { ...lastRects.get('1')! }
      const slotTopRight = { ...lastRects.get('2')! }
      const slotBottomRight = { ...lastRects.get('3')! }

      wm.beginShowDesktop(['1', '2', '3'])
      windows = windows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
      wm.endShowDesktop(['3', '2', '1'])

      // 较快的窗口 1 和 3 立即恢复，而 Chrome（2）仍保持最小化
      windows = windows.map((w) => (w.hwnd === '2' ? w : { ...w, isMinimized: false }))
      vi.advanceTimersByTime(250)
      wm.handleWinEvent({ type: 'win-restore', hwnd: '1' })
      wm.handleWinEvent({ type: 'win-restore', hwnd: '3' })
      vi.advanceTimersByTime(250)
      wm.handleWinEvent({ type: 'win-show', hwnd: '8888' })
      wm.handleWinEvent({ type: 'win-hide', hwnd: '8888' })
      wm.relayout('bg-event')
      vi.advanceTimersByTime(250)

      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toEqual(['1', '2', '3'])

      // Chrome 最终在 750ms 后完成恢复
      windows = windows.map((w) => ({ ...w, isMinimized: false, isForeground: w.hwnd === '1' }))
      wm.handleWinEvent({ type: 'win-restore', hwnd: '2' })

      expect(wm.getState().lastAction).toBe('show-desktop-restore')
      expect(lastRects.get('1')).toEqual(slotLeft)
      expect(lastRects.get('2')).toEqual(slotTopRight)
      expect(lastRects.get('2')).not.toEqual(slotBottomRight)
      expect(lastRects.get('3')).toEqual(slotBottomRight)

      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels queued relayoutTimer on Show Desktop, exits on new window launch, and settles destroyed window fast', () => {
    vi.useFakeTimers()
    try {
      let windows: OsWindowInfo[] = [
        makeWin('1', 'managed', { title: 'Left', isForeground: true }),
        makeWin('2', 'managed', { title: 'Chrome', isForeground: false }),
        makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
      ]
      const lastRects = new Map<string, SimpleRect>()

      const wm = new WindowLayoutManager({
        listWindows: () => windows,
        applyBatch: (placements) => {
          for (const p of placements) lastRects.set(p.hwnd, p.rect)
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        getWorkArea: () => WIDE,
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
      })

      wm.setMode('tiling')
      vi.advanceTimersByTime(300)

      // 在触发 Win+D 前 50ms 排队一个 relayoutTimer
      wm.handleWinEvent({ type: 'win-show', hwnd: '99' })
      vi.advanceTimersByTime(50)
      windows = windows.map((w) => (w.hwnd === '2' ? { ...w, isMinimized: true } : w))
      wm.beginShowDesktop(['1', '2', '3'])
      vi.advanceTimersByTime(250)
      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toEqual(['1', '2', '3'])

      // 3 个窗口全部最小化，等待超过 600ms 后启动全新窗口 4
      windows = windows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
      vi.advanceTimersByTime(700)
      windows = [...windows, makeWin('4', 'managed', { title: 'NewApp', isForeground: true })]
      wm.handleWinEvent({ type: 'win-show', hwnd: '4' })
      vi.advanceTimersByTime(200)
      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toContain('4')

      wm.dispose()

      // 在显示桌面期间关闭窗口时，约 80ms 内即可完成恢复结算，无需等待 2500ms
      let windows2: OsWindowInfo[] = [
        makeWin('1', 'managed', { title: 'Left', isForeground: true }),
        makeWin('2', 'managed', { title: 'Chrome', isForeground: false }),
        makeWin('3', 'managed', { title: 'BottomRight', isForeground: false }),
      ]
      const rects2 = new Map<string, SimpleRect>()
      const wm2 = new WindowLayoutManager({
        listWindows: () => windows2,
        applyBatch: (placements) => {
          for (const p of placements) rects2.set(p.hwnd, p.rect)
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        getWorkArea: () => WIDE,
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
      })

      wm2.setMode('tiling')
      wm2.beginShowDesktop(['1', '2', '3'])
      windows2 = windows2.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
      wm2.handleWinEvent({ type: 'win-destroy', hwnd: '2' })
      windows2 = windows2.filter((w) => w.hwnd !== '2')
      windows2 = windows2.map((w) => ({ ...w, isMinimized: false, isForeground: w.hwnd === '1' }))

      wm2.endShowDesktop(['3', '2', '1'])
      vi.advanceTimersByTime(100)
      expect(wm2.getState().lastAction).toBe('show-desktop-restore')
      expect(wm2.getState().managedCount).toBe(2)
      expect(rectsOverlap(rects2.get('1')!, rects2.get('3')!)).toBe(false)

      wm2.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves MRU order in OSBridgeService across Win+D bulk minimize and restore churn', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-mru-guard-test-'))
    try {
      const ctx = new Context()
      ctx.provide('hostDeps', {
        userdataDir: dir,
        repoRoot: dir,
        sharedRuntimeDir: dir,
      } satisfies HostRuntimeDeps)
      new IpcGatewayService(ctx)
      const osBridge = new OSBridgeService(ctx)

      vi.spyOn(osBridge as unknown as { loadWin32: () => unknown }, 'loadWin32').mockReturnValue(null)
      let mockWindows: OsWindowInfo[] = [
        makeWin('1', 'managed', { isForeground: true }),
        makeWin('2', 'managed', { isForeground: false }),
        makeWin('3', 'managed', { isForeground: false }),
      ]
      vi.spyOn(osBridge, 'listOpenWindows').mockImplementation(() => mockWindows)

      // 初始化 MRU 顺序：['1', '2', '3']
      osBridge.recordWindowForeground('3')
      osBridge.recordWindowForeground('2')
      osBridge.recordWindowForeground('1')
      expect(osBridge.getMruOrder()).toEqual(['1', '2', '3'])

      // Win+D 最小化
      const minState = osBridge.toggleShowSuperagentDesktop()
      expect(minState.active).toBe(true)
      expect(osBridge.getShowDesktopTransition()).toEqual({
        active: true,
        minimizedHwnds: ['1', '2', '3'],
        restoredHwnds: [],
      })

      // 乱序到达的异步最小化通知不得打乱 MRU
      osBridge.recordWindowMinimized('1')
      osBridge.recordWindowMinimized('3')
      osBridge.recordWindowMinimized('2')
      expect(osBridge.getMruOrder()).toEqual(['1', '2', '3'])

      // Win+D 恢复
      mockWindows = mockWindows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
      const resState = osBridge.toggleShowSuperagentDesktop()
      expect(resState.active).toBe(false)
      expect(osBridge.getShowDesktopTransition().restoredHwnds).toEqual(['3', '2', '1'])

      // 乱序到达的异步前台切换通知不得打乱 MRU
      osBridge.recordWindowForeground('2')
      osBridge.recordWindowForeground('3')
      osBridge.recordWindowForeground('1')
      expect(osBridge.getMruOrder()).toEqual(['1', '2', '3'])

      await ctx.fiber.dispose()
    } finally {
      await fsp.rm(dir, { recursive: true, force: true })
    }
  })

  it('activateWindow restores a minimized window, clears show-desktop freeze, and joins Dwindle tiling', () => {
    let windows: OsWindowInfo[] = [
      makeWin('1', 'managed', { title: 'Editor', isForeground: true }),
      makeWin('2', 'managed', { title: 'Browser', isMinimized: true, isForeground: false }),
    ]
    const lastRects = new Map<string, SimpleRect>()
    const focused: string[] = []
    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => {
        for (const p of placements) lastRects.set(p.hwnd, p.rect)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        // 模拟 OS 取消窗口最小化
        windows = windows.map((w) => (w.hwnd === hwnd ? { ...w, isMinimized: false, isForeground: true } : { ...w, isForeground: false }))
        return true
      },
      getWorkArea: () => WIDE,
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      initialMode: 'tiling',
      dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
    })

    const collectLeaves = (node: ReturnType<typeof wm.getTreeSnapshot>['root']): string[] => {
      if (!node) return []
      if (node.kind === 'leaf') return [node.hwnd]
      return [...collectLeaves(node.first), ...collectLeaves(node.second)]
    }

    wm.relayout('initial')
    expect(collectLeaves(wm.getTreeSnapshot().root)).toEqual(['1'])

    // 在点击 Dock 中已最小化窗口前模拟 Win+D 挂起状态
    wm.beginShowDesktop(['2'])

    expect(wm.activateWindow('2', { joinTiling: true })).toBe(true)
    expect(focused).toContain('2')
    const leaves = collectLeaves(wm.getTreeSnapshot().root)
    expect(leaves).toContain('2')
    expect(leaves).toHaveLength(2)
    expect(lastRects.get('2')).toBeDefined()
    expect(lastRects.get('1')!.w).toBeLessThan(WIDE.w)

    wm.dispose()
  })
})
