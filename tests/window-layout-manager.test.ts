import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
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
    expect(two.a.w).toBeGreaterThan(two.b.w) // master split ~55%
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
      makeWin('3', 'managed'), // simulate UIPI rejection on this hwnd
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

    // Switching to tiling places only managed non-minimized windows (1,2,3)
    wm.setMode('tiling')
    expect(batches[0].map((p) => p.hwnd)).toEqual(['1', '2', '3'])

    // Next relayout permanently skips UIPI-rejected hwnd '3'
    wm.relayout('second')
    expect(batches[1].map((p) => p.hwnd)).toEqual(['1', '2'])

    // Toggle floating on hwnd '2' -> only hwnd '1' remains tiled
    wm.toggleFloating('2')
    expect(batches[2].map((p) => p.hwnd)).toEqual(['1'])

    // Clicking desktopWindow triggers pinDesktopToBottom
    wm.handleWinEvent({ type: 'win-foreground', hwnd: '999' })
    expect(pinCount).toBe(1)

    // Shift+Drag emits live snap preview and snaps on drop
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

    // All external windows minimized -> restore in reverse order
    const allMin = visible.map((w) => (w.isSuperagent ? w : { ...w, isMinimized: true }))
    const resPlan = planShowDesktopToggle(allMin, minPlan.hwnds)
    expect(resPlan.action).toBe('restore')
    expect(resPlan.hwnds).toEqual(['20', '10'])

    // Nothing minimized and nothing saved -> focus desktop only
    const emptyPlan = planShowDesktopToggle(allMin, [])
    expect(emptyPlan.action).toBe('focus-desktop')

    // If a new external window is opened while in show-desktop state -> minimize it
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
})
