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

describe('Hyprland DwindleTree BSP engine', () => {
  const WIDE: SimpleRect = { x: 0, y: 0, w: 1920, h: 1080 }

  it('supports smartGaps for single window and dynamic aspect-ratio spiral splitting', () => {
    const tree = new DwindleTree({ gapsIn: 8, gapsOut: 10, smartGaps: true, defaultSplitRatio: 0.5 })
    tree.insert('a', null, WIDE)
    // Single window fills full area with 0 gap
    expect(tree.computeRects(WIDE)['a']).toEqual(WIDE)

    // Wide 1920x1080 splits horizontally ('h')
    tree.insert('b', 'a', WIDE)
    const r2 = tree.computeRects(WIDE)
    expect(r2.a.x).toBe(10)
    expect(r2.a.y).toBe(10)
    expect(r2.b.x).toBeGreaterThan(r2.a.x + r2.a.w)
    expect(r2.a.h).toBe(r2.b.h)
    expect(r2.a.w).toBeGreaterThan(0)
    expect(r2.b.w).toBeLessThan(1000)

    // Focused leaf 'b' is ~946x1060 (taller than wide) -> splits vertically ('v') while 'a' stays identical!
    tree.insert('c', 'b', WIDE)
    const r3 = tree.computeRects(WIDE)
    expect(r3.a).toEqual(r2.a)
    expect(r3.c.y).toBeGreaterThan(r3.b.y + r3.b.h)
    expect(r3.b.w).toBe(r3.c.w)

    // Focused leaf 'c' is ~946x526 (wider than tall) -> splits horizontally ('h') while 'a' and 'b' stay identical!
    tree.insert('d', 'c', WIDE)
    const r4 = tree.computeRects(WIDE)
    expect(r4.a).toEqual(r3.a)
    expect(r4.b).toEqual(r3.b)
    expect(r4.d.x).toBeGreaterThan(r4.c.x + r4.c.w)

    // Closing 'c' promotes sibling 'd' into 'c's parent rect without touching 'a' or 'b'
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

    // Swap a <-> b in place
    expect(tree.swapInDirection('a', 'r', WIDE)).toBe('b')
    const swapped = tree.computeRects(WIDE)
    expect(swapped.b.x).toBe(10)
    expect(swapped.a.x).toBeGreaterThan(swapped.b.x)

    // Toggle split on 'c' flips its parent (a/c vertical -> horizontal)
    expect(tree.toggleSplit('c')).toBe(true)
    const flipped = tree.computeRects(WIDE)
    expect(flipped.a.y).toBe(flipped.c.y)
    expect(flipped.c.x).toBeGreaterThan(flipped.a.x)

    // Resize clamps cleanly to [0.15, 0.85]
    for (let i = 0; i < 20; i++) tree.resizeSplit('b', 0.1)
    const grown = tree.computeRects(WIDE)
    expect(grown.b.w / WIDE.w).toBeGreaterThan(0.8)
    expect(grown.b.w / WIDE.w).toBeLessThan(0.88)

    // Preselect forces next split axis regardless of aspect ratio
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

    // Simulate Alt+Tab MRU reordering listWindows() -> zero jumping!
    windows = [
      makeWin('3', 'managed', { title: 'Three', isForeground: true }),
      makeWin('2', 'managed', { title: 'Two', isForeground: false }),
      makeWin('1', 'managed', { title: 'One', isForeground: false }),
    ]
    wm.relayout('mru-shuffle')
    expect(lastRects.get('1')).toEqual(initial1)
    expect(lastRects.get('2')).toEqual(initial2)
    expect(lastRects.get('3')).toEqual(initial3)

    // Hyprland directional focus from '3' -> left goes to '1'
    expect(wm.moveFocus('l')).toBe('1')
    expect(focused).toEqual(['1'])

    // Drag '1' over '2' (no Shift) -> highlights swap zone and swaps their exact rects on drop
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

    // Maximize '1' as Hyprland-style centered floating overlay over underlying Dwindle tiles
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

    // Background relayout keeps '1' at the floating maximized rect and tiles intact underneath
    wm.relayout('bg-event')
    expect(lastRects.get('1')).toEqual(floatRect1)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)
    expect(wm.getState().maximizedHwnd).toBe('1')

    // Minimize while maximized restores '1' back to its original tile instead of minimizing
    expect(wm.minimizeActive()).toBe(true)
    expect(minimized).toEqual([])
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(wm.getState().focusedHwnd).toBe('1')
    expect(focusedCalls.at(-1)).toBe('1')
    expect(lastRects.get('1')).toEqual(slotLeft)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)

    // Maximize '1' then toggle maximize off restores exact Dwindle slots
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBe('1')
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(lastRects.get('1')).toEqual(slotLeft)
    expect(lastRects.get('2')).toEqual(slotTopRight)
    expect(lastRects.get('3')).toEqual(slotBottomRight)

    // Minimize '1' when in normal tiled state minimizes it, expands remaining tiles, and focuses neighbor '2'
    expect(wm.minimizeActive()).toBe(true)
    expect(minimized).toEqual(['1'])
    expect(focusedCalls.at(-1)).toBe('2')
    expect(wm.getState().focusedHwnd).toBe('2')
    expect(lastRects.get('2')!.w).toBeGreaterThan(slotTopRight.w)
    expect(lastRects.get('3')!.w).toBeGreaterThan(slotBottomRight.w)

    // Floating maximize on '2', then moveFocus('d') to '3' unmaximizes '2' back to its tile
    const expanded2 = { ...lastRects.get('2')! }
    const expanded3 = { ...lastRects.get('3')! }
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBe('2')
    expect(wm.moveFocus('d')).toBe('3')
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(lastRects.get('2')).toEqual(expanded2)
    expect(lastRects.get('3')).toEqual(expanded3)

    // All 4 shortcut actions are disabled outside 'tiling' mode ('free', 'grid', 'monocle')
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
      // Concurrent patches must serialize cleanly without losing either field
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

      // Fresh boot reads back both persisted settings
      const second = makeCtx()
      const merged = await second.cfg.getMerged()
      expect(merged.windowLayoutMode).toBe('tiling')
      expect(merged.taskbarMode).toBe('autohide')
      await second.ctx.fiber.dispose()

      // Fresh WindowLayoutManager booted with initialMode + startup relayout immediately tiles & tracks leaves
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

      // Enter Show Desktop and minimize all windows
      wm.beginShowDesktop(['1', '2', '3'])
      windows = windows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))

      // Wait >600ms while noisy OS events and a stray relayout fire
      vi.advanceTimersByTime(2000)
      wm.handleWinEvent({ type: 'win-minimize', hwnd: '1' })
      wm.handleWinEvent({ type: 'win-hide', hwnd: '2' })
      wm.handleWinEvent({ type: 'win-show', hwnd: '9999' })
      wm.handleWinEvent({ type: 'win-destroy', hwnd: '9999' })
      wm.relayout('win-show')
      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toEqual(['1', '2', '3'])

      // Restore with scrambled MRU order [1, 3, 2]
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

      // Fast windows 1 and 3 restore immediately while Chrome (2) stays minimized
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

      // Chrome finally finishes restoring after 750ms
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

      // Queue a relayoutTimer 50ms before Win+D hits
      wm.handleWinEvent({ type: 'win-show', hwnd: '99' })
      vi.advanceTimersByTime(50)
      windows = windows.map((w) => (w.hwnd === '2' ? { ...w, isMinimized: true } : w))
      wm.beginShowDesktop(['1', '2', '3'])
      vi.advanceTimersByTime(250)
      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toEqual(['1', '2', '3'])

      // All 3 minimized, wait >600ms, then launch brand-new window 4
      windows = windows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
      vi.advanceTimersByTime(700)
      windows = [...windows, makeWin('4', 'managed', { title: 'NewApp', isForeground: true })]
      wm.handleWinEvent({ type: 'win-show', hwnd: '4' })
      vi.advanceTimersByTime(200)
      expect(collectTreeLeaves(wm.getTreeSnapshot().root)).toContain('4')

      wm.dispose()

      // Closing a window during Show Desktop settles restore in ~80ms instead of waiting 2500ms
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

      // Seed initial MRU order: ['1', '2', '3']
      osBridge.recordWindowForeground('3')
      osBridge.recordWindowForeground('2')
      osBridge.recordWindowForeground('1')
      expect(osBridge.getMruOrder()).toEqual(['1', '2', '3'])

      // Win+D minimize
      const minState = osBridge.toggleShowSuperagentDesktop()
      expect(minState.active).toBe(true)
      expect(osBridge.getShowDesktopTransition()).toEqual({
        active: true,
        minimizedHwnds: ['1', '2', '3'],
        restoredHwnds: [],
      })

      // Out-of-order async minimize notifications must not scramble MRU
      osBridge.recordWindowMinimized('1')
      osBridge.recordWindowMinimized('3')
      osBridge.recordWindowMinimized('2')
      expect(osBridge.getMruOrder()).toEqual(['1', '2', '3'])

      // Win+D restore
      mockWindows = mockWindows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
      const resState = osBridge.toggleShowSuperagentDesktop()
      expect(resState.active).toBe(false)
      expect(osBridge.getShowDesktopTransition().restoredHwnds).toEqual(['3', '2', '1'])

      // Out-of-order async foreground notifications must not scramble MRU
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
        // Simulate OS un-minimizing the window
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

    // Simulate Win+D suspension before clicking minimized window in Dock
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
