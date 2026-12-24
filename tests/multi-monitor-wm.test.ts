import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_MONITORS_CONFIG,
  DwindleTree,
  computeFocusBorderOverlayLayout,
  isDisplayManaged,
  type DisplayMetrics,
  type LayoutMode,
  type MonitorsConfig,
  type OsWindowInfo,
  type SimpleRect,
  type SnapPreviewState,
  type WindowManagerState,
} from '@superagent/shared'
import {
  IpcGatewayService,
  OSBridgeService,
  WindowLayoutManager,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'

const PRIMARY_ID = 'd-primary'
const LEFT_ID = 'd-left'
const GAME_ID = 'd-game'

const PRIMARY_KEY = 'DELL-U2723QE-3840x2160'
const LEFT_KEY = 'DELL-U2723QE-1920x1080'
const GAME_KEY = 'HDMI-TV-1920x1080'

const PRIMARY_AREA: SimpleRect = { x: 0, y: 60, w: 3840, h: 2100 }
const LEFT_AREA: SimpleRect = { x: -1920, y: 40, w: 1920, h: 1040 }

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeDisplays(): DisplayMetrics[] {
  return [
    {
      id: PRIMARY_ID,
      displayKey: PRIMARY_KEY,
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 2560, h: 1440 },
      workAreaDip: { x: 0, y: 40, w: 2560, h: 1400 },
      boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
      workAreaPx: { x: 0, y: 60, w: 3840, h: 2100 },
      scaleFactor: 1.5,
    },
    {
      id: LEFT_ID,
      displayKey: LEFT_KEY,
      isPrimary: false,
      boundsDip: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: -1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: -1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    },
  ]
}

function makeGameDisplay(): DisplayMetrics {
  return {
    id: GAME_ID,
    displayKey: GAME_KEY,
    isPrimary: false,
    boundsDip: { x: 3840, y: 0, w: 1920, h: 1080 },
    workAreaDip: { x: 3840, y: 0, w: 1920, h: 1080 },
    boundsPx: { x: 3840, y: 0, w: 1920, h: 1080 },
    workAreaPx: { x: 3840, y: 0, w: 1920, h: 1080 },
    scaleFactor: 1,
  }
}

function makeWin(
  hwnd: string,
  displayId: string,
  extra?: Partial<OsWindowInfo>
): OsWindowInfo {
  return {
    hwnd,
    title: `Win ${hwnd}`,
    bounds: { x: 0, y: 0, w: 800, h: 600 },
    windowRole: 'managed',
    isMinimized: false,
    isSuperagent: false,
    displayId,
    ...extra,
  }
}

function leaves(root: ReturnType<DwindleTree['getRoot']>): string[] {
  if (!root) return []
  if (root.kind === 'leaf') return [root.hwnd]
  return [...leaves(root.first), ...leaves(root.second)]
}

function rectsOverlap(a: SimpleRect, b: SimpleRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
}

function createHarness(opts?: {
  windows?: OsWindowInfo[]
  displays?: DisplayMetrics[]
  config?: MonitorsConfig
  initialMode?: LayoutMode
}) {
  let windows = opts?.windows ?? []
  let displays = opts?.displays ?? makeDisplays()
  let config = opts?.config ?? { ...DEFAULT_MONITORS_CONFIG, perMonitor: {} }
  const batches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
  const rects = new Map<string, SimpleRect>()
  const focusedCalls: string[] = []
  const snaps: SnapPreviewState[] = []
  const states: WindowManagerState[] = []

  const wm = new WindowLayoutManager({
    listWindows: () => windows,
    applyBatch: (placements) => {
      const copy = placements.map((p) => ({ hwnd: p.hwnd, rect: { ...p.rect } }))
      batches.push(copy)
      for (const p of copy) rects.set(p.hwnd, { ...p.rect })
      return { applied: copy.map((p) => p.hwnd), failed: [] }
    },
    getWorkArea: (displayId?: string) => {
      if (displayId === LEFT_ID) return { ...LEFT_AREA }
      if (displayId === PRIMARY_ID || displayId === undefined) return { ...PRIMARY_AREA }
      return { ...PRIMARY_AREA }
    },
    emitState: (state) => states.push(state),
    emitSnapPreview: (snap) => {
      snaps.push({
        ...snap,
        zones: snap.zones.map((z) => ({ ...z, rect: { ...z.rect } })),
      })
    },
    pinDesktopToBottom: () => undefined,
    getDesktopHwnd: () => null,
    getDesktopHwnds: () => [],
    focusWindow: (hwnd) => {
      focusedCalls.push(hwnd)
      return true
    },
    listDisplays: () => displays,
    getManagedDisplays: () => displays.filter((d) => isDisplayManaged(d, config)),
    getMonitorsConfig: () => config,
    dwindleConfig: { gapsIn: 8, gapsOut: 10, smartGaps: true },
    initialMode: opts?.initialMode ?? 'tiling',
  })

  return {
    wm,
    batches,
    rects,
    focusedCalls,
    snaps,
    states,
    get windows() {
      return windows
    },
    set windows(v: OsWindowInfo[]) {
      windows = v
    },
    get displays() {
      return displays
    },
    set displays(v: DisplayMetrics[]) {
      displays = v
    },
    get config() {
      return config
    },
    set config(v: MonitorsConfig) {
      config = v
    },
  }
}

describe('Phase 8.3 DwindleTree.replaceLeaf', () => {
  it('replaces a leaf in place preserving split structure and ratios', () => {
    const area: SimpleRect = { x: 0, y: 0, w: 1920, h: 1080 }
    const tree = new DwindleTree({ gapsIn: 8, gapsOut: 10, smartGaps: true })
    tree.insert('a', null, area)
    tree.insert('b', 'a', area)
    tree.insert('c', 'b', area)
    const beforeRoot = tree.getRoot()
    const beforeRects = tree.computeRects(area)
    expect(tree.replaceLeaf('a', 'z')).toBe(true)
    expect(tree.getLeafOrder()).toEqual(['z', 'b', 'c'])
    expect(tree.has('a')).toBe(false)
    expect(tree.has('z')).toBe(true)
    expect(tree.replaceLeaf('b', 'z')).toBe(false) // newHwnd already exists
    expect(tree.replaceLeaf('missing', 'q')).toBe(false)
    const afterRoot = tree.getRoot()
    expect(afterRoot?.kind).toBe('split')
    const expected = JSON.parse(JSON.stringify(beforeRoot), (key, value) =>
      key === 'hwnd' && value === 'a' ? 'z' : value
    )
    expect(afterRoot).toEqual(expected) // structure and ratios unchanged among others
    const afterRects = tree.computeRects(area)
    expect(afterRects.z).toEqual(beforeRects.a)
    expect(afterRects.b).toEqual(beforeRects.b)
    expect(afterRects.c).toEqual(beforeRects.c)
  })
})

describe('Phase 8.3 per-display DwindleTree and cross-display operations', () => {
  it('keeps independent per-display trees and skips unmanaged displays entirely', () => {
    const displays = [...makeDisplays(), makeGameDisplay()]
    const config: MonitorsConfig = {
      ...DEFAULT_MONITORS_CONFIG,
      perMonitor: { [GAME_KEY]: { managed: false } },
    }
    const h = createHarness({
      displays,
      config,
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
        makeWin('g1', GAME_ID),
      ],
      initialMode: 'tiling',
    })

    h.wm.relayout('startup')
    expect(h.wm.getManagedDisplayIds()).toEqual([PRIMARY_ID, LEFT_ID])
    expect(h.wm.getPrimaryDisplayId()).toBe(PRIMARY_ID)

    const p1 = h.rects.get('p1')!
    const p2 = h.rects.get('p2')!
    const l1 = h.rects.get('l1')!
    expect(rectsOverlap(p1, p2)).toBe(false)
    for (const r of [p1, p2]) {
      expect(r.x).toBeGreaterThanOrEqual(PRIMARY_AREA.x)
      expect(r.y).toBeGreaterThanOrEqual(PRIMARY_AREA.y)
      expect(r.x + r.w).toBeLessThanOrEqual(PRIMARY_AREA.x + PRIMARY_AREA.w)
      expect(r.y + r.h).toBeLessThanOrEqual(PRIMARY_AREA.y + PRIMARY_AREA.h)
    }
    expect(l1).toEqual(LEFT_AREA)
    expect(h.batches.flat().map((p) => p.hwnd)).not.toContain('g1')
    expect(new Set(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(new Set(['p1', 'p2']))
    expect(leaves(h.wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['l1'])
    expect(leaves(h.wm.getTreeSnapshot(GAME_ID).root)).toEqual([])
    expect(h.wm.getState().managedCount).toBe(3)

    // Changes on the primary display never disturb the left display's tiling.
    const l1Before = { ...l1 }
    const batchCountBefore = h.batches.length
    h.windows = [...h.windows, makeWin('p3', PRIMARY_ID)]
    h.wm.relayout('add-primary-window')
    expect(h.rects.get('l1')).toEqual(l1Before)
    expect(new Set(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['p1', 'p2', 'p3'])
    )
    const newBatchHwnds = h.batches
      .slice(batchCountBefore)
      .flat()
      .map((p) => p.hwnd)
    expect(newBatchHwnds).not.toContain('g1')
    for (const placement of h.batches.slice(batchCountBefore).flat()) {
      if (placement.hwnd === 'l1') {
        expect(placement.rect).toEqual(l1Before)
      }
    }
  })

  it('honors perMonitor.windowLayoutMode overrides (primary tiling, secondary free)', () => {
    const config: MonitorsConfig = {
      ...DEFAULT_MONITORS_CONFIG,
      perMonitor: {
        [PRIMARY_KEY]: { windowLayoutMode: 'tiling' },
        [LEFT_KEY]: { windowLayoutMode: 'free' },
      },
    }
    const h = createHarness({
      config,
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
      ],
      initialMode: 'free',
    })

    h.wm.relayout('per-monitor-mode')
    expect(h.wm.getEffectiveMode(PRIMARY_ID)).toBe('tiling')
    expect(h.wm.getEffectiveMode(LEFT_ID)).toBe('free')
    expect(new Set(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(new Set(['p1', 'p2']))
    expect(leaves(h.wm.getTreeSnapshot(LEFT_ID).root)).toEqual([])
    expect(h.rects.has('p1')).toBe(true)
    expect(h.rects.has('p2')).toBe(true)
    expect(h.rects.has('l1')).toBe(false)
    expect(h.batches.flat().map((p) => p.hwnd)).toEqual(['p1', 'p2'])
    expect(h.wm.getState().managedCount).toBe(2)
  })

  it('moves focus across adjacent displays from the edge and enters on the matching side', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    expect(h.rects.get('p1')!.x).toBeLessThan(h.rects.get('p2')!.x)
    expect(h.rects.get('l1')!.x).toBeLessThan(h.rects.get('l2')!.x)

    // Within-screen neighbor first: p1 is leftmost primary leaf -> crosses to left screen's
    // rightmost leaf (l2) because entry is from the right edge of the left display.
    expect(h.wm.moveFocus('r')).toBe('p2')
    expect(h.wm.moveFocus('l')).toBe('p1')
    expect(h.wm.moveFocus('l')).toBe('l2')
    expect(h.focusedCalls.at(-1)).toBe('l2')
    expect(h.wm.getState().focusedHwnd).toBe('l2')

    // From left screen's rightmost leaf, moving right crosses back to primary's leftmost leaf.
    expect(h.wm.moveFocus('r')).toBe('p1')
    expect(h.focusedCalls.at(-1)).toBe('p1')
    expect(h.wm.getState().focusedHwnd).toBe('p1')
  })

  it('swaps across display edges and keeps focus/compensation semantics', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    const batchStart = h.batches.length

    // p1 is leftmost on the primary display -> Ctrl+Win+Left migrates it into the left screen.
    expect(h.wm.swapWindow('l')).toBe(true)
    expect(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['p2'])
    expect(new Set(leaves(h.wm.getTreeSnapshot(LEFT_ID).root))).toEqual(
      new Set(['p1', 'l1', 'l2'])
    )
    expect(h.wm.getState().focusedHwnd).toBe('p1')
    expect(h.focusedCalls.at(-1)).toBe('p1')
    expect(h.rects.get('p1')!.x).toBeLessThan(0)
    // Source relayout + target relayout + cross-DPI compensation batch
    expect(h.batches.length - batchStart).toBeGreaterThanOrEqual(3)
    const lastCompensation = h.batches.at(-1)!
    expect(lastCompensation).toHaveLength(1)
    expect(lastCompensation[0].hwnd).toBe('p1')
    expect(lastCompensation[0].rect).toEqual(h.rects.get('p1'))

    // Reverse direction: l2 is rightmost on the left display -> Ctrl+Win+Right moves it to primary.
    const h2 = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID),
        makeWin('p2', PRIMARY_ID, { isForeground: true }),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h2.wm.relayout('startup')
    const p1Before = { ...h2.rects.get('p1')! }
    expect(h2.rects.get('p1')!.x).toBeLessThan(h2.rects.get('p2')!.x)
    expect(h2.wm.moveFocus('l')).toBe('p1')
    expect(h2.wm.moveFocus('l')).toBe('l2')
    expect(h2.rects.get('l2')!.x).toBeGreaterThan(h2.rects.get('l1')!.x)
    expect(h2.wm.swapWindow('r')).toBe(true)
    expect(new Set(leaves(h2.wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['p1', 'p2', 'l2'])
    )
    expect(leaves(h2.wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['l1'])
    expect(h2.wm.getState().focusedHwnd).toBe('l2')
    expect(h2.focusedCalls.at(-1)).toBe('l2')
    const comp = h2.batches.at(-1)!
    expect(comp).toHaveLength(1)
    expect(comp[0].hwnd).toBe('l2')
    expect(comp[0].rect).toEqual(h2.rects.get('l2'))
    expect(p1Before.x).toBeGreaterThanOrEqual(0)
  })

  it('moves a window directly between displays with cross-DPI shadow compensation', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    expect(h.wm.moveWindowToDisplay('p1', LEFT_ID)).toBe(true)
    expect(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['p2'])
    expect(new Set(leaves(h.wm.getTreeSnapshot(LEFT_ID).root))).toEqual(new Set(['p1', 'l1']))
    expect(h.wm.getState().focusedHwnd).toBe('p1')
    expect(h.focusedCalls.at(-1)).toBe('p1')
    expect(h.rects.get('p1')!.x).toBeLessThan(0)
    const comp = h.batches.at(-1)!
    expect(comp).toHaveLength(1)
    expect(comp[0].hwnd).toBe('p1')
    expect(comp[0].rect).toEqual(h.rects.get('p1'))

    // Invalid/same-display moves are rejected.
    expect(h.wm.moveWindowToDisplay('p1', LEFT_ID)).toBe(false)
    expect(h.wm.moveWindowToDisplay('missing', PRIMARY_ID)).toBe(false)
  })

  it('supports cross-display drag swap, empty-display drop targeting, and displayId tracking', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    const p1Before = { ...h.rects.get('p1')! }
    const l1Before = { ...h.rects.get('l1')! }
    const l1CenterX = l1Before.x + l1Before.w / 2
    const l1CenterY = l1Before.y + l1Before.h / 2

    h.wm.handleWinEvent({ type: 'win-drag-start', hwnd: 'p1' })
    h.wm.handleWinEvent({
      type: 'win-drag-move',
      hwnd: 'p1',
      x: l1CenterX,
      y: l1CenterY,
      shift: false,
    })
    const swapSnap = h.snaps.at(-1)!
    expect(swapSnap.active).toBe(true)
    expect(swapSnap.displayId).toBe(LEFT_ID)
    expect(swapSnap.zones.some((z) => z.id === 'swap:l1')).toBe(true)
    expect(swapSnap.zones[swapSnap.hoveredIndex]?.id).toBe('swap:l1')

    h.wm.handleWinEvent({
      type: 'win-drag-end',
      hwnd: 'p1',
      x: l1CenterX,
      y: l1CenterY,
      shift: false,
    })
    expect(new Set(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['l1', 'p2'])
    )
    expect(new Set(leaves(h.wm.getTreeSnapshot(LEFT_ID).root))).toEqual(
      new Set(['p1', 'l2'])
    )
    expect(h.rects.get('l1')).toEqual(p1Before)
    expect(h.rects.get('p1')).toEqual(l1Before)
    const crossComp = h.batches.at(-1)!
    expect(crossComp.map((p) => p.hwnd).sort()).toEqual(['l1', 'p1'])
    expect(crossComp.find((p) => p.hwnd === 'p1')!.rect).toEqual(h.rects.get('p1'))
    expect(crossComp.find((p) => p.hwnd === 'l1')!.rect).toEqual(h.rects.get('l1'))

    // Dragging into an empty display switches SnapPreviewState.displayId and posts a whole-screen drop zone.
    const h2 = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
      ],
      initialMode: 'tiling',
    })
    h2.wm.relayout('startup')
    const p2Before = { ...h2.rects.get('p2')! }
    h2.wm.handleWinEvent({ type: 'win-drag-start', hwnd: 'p1' })
    h2.wm.handleWinEvent({
      type: 'win-drag-move',
      hwnd: 'p1',
      x: p2Before.x + p2Before.w / 2,
      y: p2Before.y + p2Before.h / 2,
      shift: false,
    })
    const primarySnap = h2.snaps.at(-1)!
    expect(primarySnap.active).toBe(true)
    expect(primarySnap.displayId).toBe(PRIMARY_ID)
    expect(primarySnap.zones.some((z) => z.id === 'swap:p2')).toBe(true)

    h2.wm.handleWinEvent({
      type: 'win-drag-move',
      hwnd: 'p1',
      x: -960,
      y: 500,
      shift: false,
    })
    const emptySnap = h2.snaps.at(-1)!
    expect(emptySnap.active).toBe(true)
    expect(emptySnap.displayId).toBe(LEFT_ID)
    expect(emptySnap.zones).toHaveLength(1)
    expect(emptySnap.zones[0].id).toBe(`move-display:${LEFT_ID}`)
    expect(emptySnap.hoveredIndex).toBe(0)

    h2.wm.handleWinEvent({
      type: 'win-drag-end',
      hwnd: 'p1',
      x: -960,
      y: 500,
      shift: false,
    })
    expect(leaves(h2.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['p2'])
    expect(leaves(h2.wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['p1'])
    expect(h2.rects.get('p1')!.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(h2.rects.get('p1')!.x + h2.rects.get('p1')!.w).toBeLessThanOrEqual(
      LEFT_AREA.x + LEFT_AREA.w
    )
  })

  it('cleans removed display state and merges surviving windows into the primary display on relayout', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    expect(leaves(h.wm.getTreeSnapshot(LEFT_ID).root)).toHaveLength(2)

    h.wm.handleDisplayRemoved(LEFT_ID)
    expect(leaves(h.wm.getTreeSnapshot(LEFT_ID).root)).toEqual([])

    // OS reassigns orphaned windows to the remaining primary display after unplug.
    h.displays = h.displays.filter((d) => d.id !== LEFT_ID)
    h.windows = h.windows.map((w) =>
      w.displayId === LEFT_ID ? { ...w, displayId: PRIMARY_ID } : w
    )
    h.wm.relayout('display-removed')
    expect(new Set(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['p1', 'l1', 'l2'])
    )
    expect(h.wm.getState().managedCount).toBe(3)
    const merged = ['p1', 'l1', 'l2'].map((id) => h.rects.get(id)!)
    for (const r of merged) {
      expect(r.x).toBeGreaterThanOrEqual(PRIMARY_AREA.x)
      expect(r.y).toBeGreaterThanOrEqual(PRIMARY_AREA.y)
      expect(r.x + r.w).toBeLessThanOrEqual(PRIMARY_AREA.x + PRIMARY_AREA.w)
      expect(r.y + r.h).toBeLessThanOrEqual(PRIMARY_AREA.y + PRIMARY_AREA.h)
    }
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        expect(rectsOverlap(merged[i], merged[j])).toBe(false)
      }
    }
  })
})

describe('Phase 8.3 multi-monitor Win+D show desktop scope', () => {
  it('freezes and minimizes only the active display while other displays keep tiling', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    const primaryTreeBefore = h.wm.getTreeSnapshot(PRIMARY_ID).root
    const leftTreeBefore = h.wm.getTreeSnapshot(LEFT_ID).root

    h.wm.beginShowDesktop(['p1', 'p2'], {
      scope: 'active-monitor',
      displayId: PRIMARY_ID,
    })
    h.windows = h.windows.map((w) =>
      w.displayId === PRIMARY_ID ? { ...w, isMinimized: true, isForeground: false } : w
    )
    const batchStart = h.batches.length
    h.wm.relayout('win-hide')
    expect(h.wm.getTreeSnapshot(PRIMARY_ID).root).toEqual(primaryTreeBefore)
    expect(h.wm.getTreeSnapshot(LEFT_ID).root).toEqual(leftTreeBefore)

    // The non-frozen left display continues normal tiling when a new window appears.
    h.windows = [...h.windows, makeWin('l3', LEFT_ID)]
    h.wm.relayout('left-window-added')
    expect(new Set(leaves(h.wm.getTreeSnapshot(LEFT_ID).root))).toEqual(
      new Set(['l1', 'l2', 'l3'])
    )
    expect(h.wm.getTreeSnapshot(PRIMARY_ID).root).toEqual(primaryTreeBefore)
    const addedBatches = h.batches
      .slice(batchStart)
      .flat()
      .map((p) => p.hwnd)
    expect(addedBatches).toContain('l3')
    expect(addedBatches).not.toContain('p1')
    expect(addedBatches).not.toContain('p2')
  })

  it('freezes both displays for scope=all and preserves exact tree topology', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    const primaryTreeBefore = h.wm.getTreeSnapshot(PRIMARY_ID).root
    const leftTreeBefore = h.wm.getTreeSnapshot(LEFT_ID).root

    h.wm.beginShowDesktop(['p1', 'p2', 'l1', 'l2'], { scope: 'all' })
    h.windows = h.windows.map((w) => ({ ...w, isMinimized: true, isForeground: false }))
    h.wm.relayout('win-hide')
    h.wm.handleWinEvent({ type: 'win-hide', hwnd: 'p1' })
    h.wm.relayout('win-show-noise')

    expect(h.wm.getTreeSnapshot(PRIMARY_ID).root).toEqual(primaryTreeBefore)
    expect(h.wm.getTreeSnapshot(LEFT_ID).root).toEqual(leftTreeBefore)
    expect(h.wm.getState().managedCount).toBe(4)
  })

  it('filters OSBridge show-desktop around active display and reports transition scope', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-multi-wm-showdesktop-'))
    tempDirs.push(dir)
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)
    vi.spyOn(osBridge as unknown as { loadWin32: () => unknown }, 'loadWin32').mockReturnValue(null)
    const windows: OsWindowInfo[] = [
      makeWin('p1', PRIMARY_ID, { isForeground: true }),
      makeWin('p2', PRIMARY_ID),
      makeWin('l1', LEFT_ID),
    ]
    vi.spyOn(osBridge, 'listOpenWindows').mockImplementation(() => windows)

    const state = osBridge.toggleShowSuperagentDesktop({
      scope: 'active-monitor',
      activeDisplayId: PRIMARY_ID,
    })
    expect(state.active).toBe(true)
    expect(state.minimizedCount).toBe(2)
    const transition = osBridge.getShowDesktopTransition()
    expect(transition.minimizedHwnds).toEqual(['p1', 'p2'])
    expect(transition.scope).toBe('active-monitor')
    expect(transition.displayId).toBe(PRIMARY_ID)

    await ctx.fiber.dispose()
  })
})

describe('Phase 8.3 mixed-DPI per-display FocusBorderOverlay math', () => {
  it('converts and clips negative left-display and scaled primary-display frames exactly', () => {
    // Left display: x=-1920, scale=1, topbar none -> topbarHeightDip=0
    const leftLayout = computeFocusBorderOverlayLayout(
      { x: -1800, y: 100, w: 800, h: 600 },
      { x: -1920, y: 0, w: 1920, h: 1080 },
      { x: -1920, y: 0, w: 1920, h: 1080 },
      1,
      0
    )
    expect(leftLayout).toEqual({
      rect: { x: 120, y: 100, w: 800, h: 600 },
      topClipDip: 0,
    })

    // Left display clipping across its top-left boundary must stay pixel exact.
    const clippedLeft = computeFocusBorderOverlayLayout(
      { x: -2000, y: -50, w: 600, h: 500 },
      { x: -1920, y: 0, w: 1920, h: 1080 },
      { x: -1920, y: 0, w: 1920, h: 1080 },
      1,
      0
    )
    expect(clippedLeft).toEqual({
      rect: { x: 0, y: 0, w: 520, h: 450 },
      topClipDip: 0,
    })

    // Primary display: 3840x2160 @ 1.5x, boundsDip=2560x1440, topbar=40dip.
    const primaryLayout = computeFocusBorderOverlayLayout(
      { x: 150, y: 150, w: 1800, h: 1200 },
      { x: 0, y: 0, w: 2560, h: 1440 },
      { x: 0, y: 0, w: 3840, h: 2160 },
      1.5,
      40
    )
    expect(primaryLayout).toEqual({
      rect: { x: 100, y: 100, w: 1200, h: 800 },
      topClipDip: 40,
    })

    // Chromium/AppBar clamps overlay origin to y=60px (=40dip at 1.5x): frame is relative to it.
    const appBarClampedLayout = computeFocusBorderOverlayLayout(
      { x: 150, y: 150, w: 1800, h: 1200 },
      { x: 0, y: 0, w: 2560, h: 1440 },
      { x: 0, y: 60, w: 3840, h: 2100 },
      1.5,
      40
    )
    expect(appBarClampedLayout).toEqual({
      rect: { x: 100, y: 60, w: 1200, h: 800 },
      topClipDip: 0,
    })
  })
})
