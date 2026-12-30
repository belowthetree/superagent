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
  type DeckState,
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
    expect(tree.replaceLeaf('b', 'z')).toBe(false) // newHwnd 已存在
    expect(tree.replaceLeaf('missing', 'q')).toBe(false)
    const afterRoot = tree.getRoot()
    expect(afterRoot?.kind).toBe('split')
    const expected = JSON.parse(JSON.stringify(beforeRoot), (key, value) =>
      key === 'hwnd' && value === 'a' ? 'z' : value
    )
    expect(afterRoot).toEqual(expected) // 其余结构与切分比例保持不变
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

    // 主屏变更绝不影响左屏的平铺状态。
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

    // 优先查找同屏相邻窗口：p1 是主屏最左侧叶子 -> 从左屏右边缘进入，因此跨屏跳到左屏
    // 最右侧叶子（l2）。
    expect(h.wm.moveFocus('r')).toBe('p2')
    expect(h.wm.moveFocus('l')).toBe('p1')
    expect(h.wm.moveFocus('l')).toBe('l2')
    expect(h.focusedCalls.at(-1)).toBe('l2')
    expect(h.wm.getState().focusedHwnd).toBe('l2')

    // 从左屏最右侧叶子向右移动，会跨屏回到主屏最左侧叶子。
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

    // p1 位于主屏最左侧 -> Ctrl+Win+Left 将其迁移至左屏。
    expect(h.wm.swapWindow('l')).toBe(true)
    expect(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['p2'])
    expect(new Set(leaves(h.wm.getTreeSnapshot(LEFT_ID).root))).toEqual(
      new Set(['p1', 'l1', 'l2'])
    )
    expect(h.wm.getState().focusedHwnd).toBe('p1')
    expect(h.focusedCalls.at(-1)).toBe('p1')
    expect(h.rects.get('p1')!.x).toBeLessThan(0)
    // 源屏重排 + 目标屏重排 + 跨 DPI 补偿批次
    expect(h.batches.length - batchStart).toBeGreaterThanOrEqual(3)
    const lastCompensation = h.batches.at(-1)!
    expect(lastCompensation).toHaveLength(1)
    expect(lastCompensation[0].hwnd).toBe('p1')
    expect(lastCompensation[0].rect).toEqual(h.rects.get('p1'))

    // 反向操作：l2 位于左屏最右侧 -> Ctrl+Win+Right 将其移至主屏。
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

    // 拒绝无效或同屏移动。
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

    // 拖入空显示器会切换 SnapPreviewState.displayId 并发布全屏投放区。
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

    // 拔出显示器后，OS 会将孤立窗口重新分配到剩余的主屏。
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

    // 当新窗口出现时，未冻结的左屏会继续正常平铺。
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
    // 左屏：x=-1920，scale=1，无顶栏 -> topbarHeightDip=0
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

    // 左屏跨左上边界裁剪必须保持像素精确。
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

    // 主屏：3840x2160 @ 1.5x，boundsDip=2560x1440，topbar=40dip。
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

    // Chromium/AppBar 将叠加层原点钳制在 y=60px（1.5x 下等于 40dip）：边框坐标相对于该原点计算。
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

  it('projects focus borders accurately on right/bottom secondary displays under heterogeneous DPI', () => {
    // 场景 A：主屏 3840x2160 @ 1.5x（DIP 宽 2560），右侧副屏 1920x1080 @ 1.0x
    // Windows 赋予右侧副屏 boundsDip.x = 2560，但物理像素 boundsPx.x = 3840（2560 * 1.0 !== 3840！）
    const right100DisplayDip: SimpleRect = { x: 2560, y: 0, w: 1920, h: 1080 }
    const right100DisplayPx: SimpleRect = { x: 3840, y: 0, w: 1920, h: 1080 }
    const right100OverlayPx: SimpleRect = { x: 3840, y: 40, w: 1920, h: 1040 }

    // 位于右屏右半侧（x=4600..5600）的窗口，旧算法因 2560+1920=4480 误判越界返回 null
    const rightHalfWin = computeFocusBorderOverlayLayout(
      { x: 4600, y: 100, w: 1000, h: 600 },
      right100DisplayDip,
      right100OverlayPx,
      1.0,
      40,
      right100DisplayPx
    )
    expect(rightHalfWin).toEqual({
      rect: { x: 760, y: 60, w: 1000, h: 600 },
      topClipDip: 0,
    })

    // 场景 B：主屏 1920x1080 @ 1.0x，右侧副屏 3840x2160 @ 1.5x
    // 右侧副屏 boundsDip.x = 1920，物理像素 boundsPx.x = 1920（旧算法 1920 * 1.5 = 2880 会误裁左半屏！）
    const right150DisplayDip: SimpleRect = { x: 1920, y: 0, w: 2560, h: 1440 }
    const right150DisplayPx: SimpleRect = { x: 1920, y: 0, w: 3840, h: 2160 }
    const right150OverlayPx: SimpleRect = { x: 1920, y: 0, w: 3840, h: 2160 }
    const leftHalfOnScaledRight = computeFocusBorderOverlayLayout(
      { x: 2070, y: 150, w: 900, h: 600 },
      right150DisplayDip,
      right150OverlayPx,
      1.5,
      40,
      right150DisplayPx
    )
    expect(leftHalfOnScaledRight).toEqual({
      rect: { x: 100, y: 100, w: 600, h: 400 },
      topClipDip: 40,
    })

    // 场景 C：主屏 1920x1080 @ 1.0x，下方副屏 3840x2160 @ 1.5x（boundsDip.y = 1080, boundsPx.y = 1080）
    const bottom150DisplayDip: SimpleRect = { x: 0, y: 1080, w: 2560, h: 1440 }
    const bottom150DisplayPx: SimpleRect = { x: 0, y: 1080, w: 3840, h: 2160 }
    const bottom150OverlayPx: SimpleRect = { x: 0, y: 1140, w: 3840, h: 2100 }
    const topHalfOnScaledBottom = computeFocusBorderOverlayLayout(
      { x: 150, y: 1200, w: 1200, h: 750 },
      bottom150DisplayDip,
      bottom150OverlayPx,
      1.5,
      40,
      bottom150DisplayPx
    )
    expect(topHalfOnScaledBottom).toEqual({
      rect: { x: 100, y: 40, w: 800, h: 500 },
      topClipDip: 0,
    })
  })

  it('auto-exits Win+M floating maximize on external foreground switch and activateWindow, and maps desktop HWNDs directly', () => {
    vi.useFakeTimers()
    try {
      const pinnedDisplays: Array<string | undefined> = []
      const rects = new Map<string, SimpleRect>()
      const windows: OsWindowInfo[] = [
        makeWin('p1', PRIMARY_ID, { isForeground: true }),
        makeWin('p2', PRIMARY_ID),
      ]
      const wm = new WindowLayoutManager({
        initialMode: 'tiling',
        listDisplays: () => makeDisplays(),
        getManagedDisplays: () => makeDisplays(),
        listWindows: () => windows,
        applyBatch: (placements) => {
          for (const p of placements) rects.set(p.hwnd, { ...p.rect })
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: (displayId) => {
          pinnedDisplays.push(displayId)
        },
        getDesktopHwnd: () => null,
        // 故意打乱 getDesktopHwnds 顺序以验证 resolveDesktopDisplayId 直接映射优先
        getDesktopHwnds: () => ['desk-left', 'desk-primary'],
        resolveDesktopDisplayId: (hwnd) =>
          hwnd === 'desk-left' ? LEFT_ID : hwnd === 'desk-primary' ? PRIMARY_ID : null,
        focusWindow: () => true,
      })

      wm.relayout('startup')
      const tiledP1 = { ...rects.get('p1')! }
      const tiledP2 = { ...rects.get('p2')! }
      expect(tiledP1.w).toBeLessThan(PRIMARY_AREA.w - 200)

      // Win+M 将 p1 放大为居中大浮窗
      wm.handleWinEvent({ type: 'win-foreground', hwnd: 'p1' })
      expect(wm.toggleMaximizeActive()).toBe(true)
      expect(rects.get('p1')!.w).toBeGreaterThan(tiledP1.w)

      // 跨过 suppressUntil 后鼠标点击另一平铺窗口 p2 -> p1 自动退出浮窗最大化回到原平铺槽位
      vi.advanceTimersByTime(300)
      wm.handleWinEvent({ type: 'win-foreground', hwnd: 'p2' })
      expect(rects.get('p1')).toEqual(tiledP1)
      expect(rects.get('p2')).toEqual(tiledP2)

      // 再次放大 p2，随后通过 Spotlight / Dock 调用 activateWindow('p1') -> p2 自动还原
      expect(wm.toggleMaximizeActive()).toBe(true)
      expect(rects.get('p2')!.w).toBeGreaterThan(tiledP2.w)
      expect(wm.activateWindow('p1')).toBe(true)
      expect(rects.get('p2')).toEqual(tiledP2)

      // 验证桌面窗口句柄直接按 resolveDesktopDisplayId 锁定目标屏到底层
      wm.handleWinEvent({ type: 'win-foreground', hwnd: 'desk-left' })
      expect(pinnedDisplays).toEqual([LEFT_ID])

      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves Win+M maximized window when moving focus to another monitor while still unmaximizing on same-display sibling switch', () => {
    const rects = new Map<string, SimpleRect>()
    const focused: string[] = []
    const windows: OsWindowInfo[] = [
      makeWin('l1', LEFT_ID, { isForeground: true }),
      makeWin('l2', LEFT_ID),
      makeWin('p1', PRIMARY_ID),
      makeWin('p2', PRIMARY_ID),
    ]

    // 1) tiling -> tiling：左屏最大化后切到主屏，左屏仍保持最大化；切回左屏聚焦最大化窗口
    const wmTiling = new WindowLayoutManager({
      initialMode: 'tiling',
      listDisplays: () => makeDisplays(),
      getManagedDisplays: () => makeDisplays(),
      listWindows: () => windows,
      applyBatch: (placements) => {
        for (const p of placements) rects.set(p.hwnd, { ...p.rect })
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
    })

    wmTiling.relayout('startup')
    const tiledL2 = { ...rects.get('l2')! }
    wmTiling.handleWinEvent({ type: 'win-foreground', hwnd: 'l2' })
    expect(wmTiling.toggleMaximizeActive()).toBe(true)
    const maxL2 = { ...rects.get('l2')! }
    expect(maxL2.w).toBeGreaterThan(tiledL2.w)

    // 切到右侧主屏 -> 左屏 l2 保持最大化
    const movedRight = wmTiling.moveFocus('r')
    expect(movedRight === 'p1' || movedRight === 'p2').toBe(true)
    expect(rects.get('l2')).toEqual(maxL2)

    // 切回左屏 -> 聚焦并保留最大化窗口 l2
    expect(wmTiling.moveFocus('l')).toBe('l2')
    expect(rects.get('l2')).toEqual(maxL2)

    // 同屏切换兄弟窗口 l1 -> 仍然自动取消最大化
    expect(wmTiling.moveFocus('l')).toBe('l1')
    expect(rects.get('l2')).toEqual(tiledL2)
    wmTiling.dispose()

    // 2) tiling -> agent-deck：左屏 tiling 最大化后跨到主屏 agent-deck，左屏保持最大化
    const mixedRects = new Map<string, SimpleRect>()
    const wmMixed = new WindowLayoutManager({
      initialMode: 'tiling',
      listDisplays: () => makeDisplays(),
      getManagedDisplays: () => makeDisplays(),
      getMonitorsConfig: () => ({
        mode: 'all-managed',
        activeOverlayTarget: 'focused-window',
        showDesktopScope: 'all',
        secondaryTopbar: 'minimal',
        perMonitor: {
          'key-primary': { windowLayoutMode: 'agent-deck' },
        },
      }),
      listWindows: () => windows,
      applyBatch: (placements) => {
        for (const p of placements) mixedRects.set(p.hwnd, { ...p.rect })
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
      focusAgentHome: () => undefined,
    })

    wmMixed.relayout('startup')
    const mixedTiledL2 = { ...mixedRects.get('l2')! }
    wmMixed.handleWinEvent({ type: 'win-foreground', hwnd: 'l2' })
    expect(wmMixed.toggleMaximizeActive()).toBe(true)
    const mixedMaxL2 = { ...mixedRects.get('l2')! }
    expect(mixedMaxL2.w).toBeGreaterThan(mixedTiledL2.w)

    // 切到主屏 agent-deck -> 左屏 l2 仍保持最大化
    wmMixed.moveFocus('r')
    expect(mixedRects.get('l2')).toEqual(mixedMaxL2)
    wmMixed.dispose()
  })
})

describe('Shift+Win+Left/Right moveActiveWindowToDisplay across displays', () => {
  const RIGHT_ID = 'd-right'
  const RIGHT_KEY = 'DELL-RIGHT-1920x1080'
  const RIGHT_AREA: SimpleRect = { x: 3840, y: 40, w: 1920, h: 1040 }

  function makeThreeDisplays(): DisplayMetrics[] {
    return [
      ...makeDisplays(),
      {
        id: RIGHT_ID,
        displayKey: RIGHT_KEY,
        isPrimary: false,
        boundsDip: { x: 2560, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 2560, y: 40, w: 1920, h: 1040 },
        boundsPx: { x: 3840, y: 0, w: 1920, h: 1080 },
        workAreaPx: RIGHT_AREA,
        scaleFactor: 1,
      },
    ]
  }

  function makeStackedDisplays(): DisplayMetrics[] {
    return [
      {
        id: PRIMARY_ID,
        displayKey: PRIMARY_KEY,
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
        boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
        scaleFactor: 1,
      },
      {
        id: 'd-top',
        displayKey: 'TOP-1920x1080',
        isPrimary: false,
        boundsDip: { x: 0, y: -1080, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: -1040, w: 1920, h: 1040 },
        boundsPx: { x: 0, y: -1080, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: -1040, w: 1920, h: 1040 },
        scaleFactor: 1,
      },
    ]
  }

  function makeDeckWin(
    hwnd: string,
    displayId: string,
    extra: Partial<OsWindowInfo> = {}
  ): OsWindowInfo {
    const area =
      displayId === LEFT_ID ? LEFT_AREA : displayId === RIGHT_ID ? RIGHT_AREA : PRIMARY_AREA
    return {
      hwnd,
      title: `Win ${hwnd}`,
      processName: 'app',
      windowClass: 'App',
      bounds: { x: area.x + 100, y: area.y + 80, w: 900, h: 650 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
      displayId,
      ...extra,
    }
  }

  it('intercepts Shift+Win+Left/Right in native key-hook.c while keeping Shift+Win+Up/Down untouched', async () => {
    const src = await fsp.readFile(
      path.resolve(process.cwd(), 'packages/host-kernel/native/key-hook.c'),
      'utf8'
    )
    expect(src).toContain('EV_SHIFT_WIN_ARROW_LEFT')
    expect(src).toContain('EV_SHIFT_WIN_ARROW_RIGHT')
    expect(src).toContain('\\"type\\":\\"shift-win-arrow\\",\\"dir\\":\\"l\\"')
    expect(src).toContain('\\"type\\":\\"shift-win-arrow\\",\\"dir\\":\\"r\\"')
    expect(src).toContain('isDown && winDown && shiftDown && !ctrlDown && !altDown && shiftMoveEv != 0')
    expect(src).not.toContain('EV_SHIFT_WIN_ARROW_UP')
    expect(src).not.toContain('EV_SHIFT_WIN_ARROW_DOWN')
  })

  it('moves middle deck card directly, wraps across 2 and 3 monitors, and supports vertically stacked displays', () => {
    let displays = makeDisplays()
    let windows = [
      makeDeckWin('p1', PRIMARY_ID, { isForeground: true }),
      makeDeckWin('p2', PRIMARY_ID),
      makeDeckWin('p3', PRIMARY_ID),
    ]
    const focusedCalls: string[] = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      listWindows: () => windows,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      applyStackBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: (id) =>
        id === LEFT_ID ? LEFT_AREA : id === RIGHT_ID ? RIGHT_AREA : PRIMARY_AREA,
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: (hwnd) => {
        focusedCalls.push(hwnd)
        return true
      },
    })

    wm.relayout('startup')
    wm.deckNavigate('r', PRIMARY_ID)
    wm.deckNavigate('r', PRIMARY_ID)
    // p2 位于牌堆正中（非边缘），Shift+Win+Left 仍直接将其移入空的左屏
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('p2')
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    windows = windows.map((w) => (w.hwnd === 'p2' ? { ...w, displayId: LEFT_ID } : w))
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['p1', 'p3'])
    expect(wm.getDeckState(LEFT_ID).pages.map((p) => p.hwnd)).toEqual(['p2'])
    expect(wm.getDeckState(LEFT_ID).activeHwnd).toBe('p2')
    expect(focusedCalls.at(-1)).toBe('p2')

    // 2 屏循环回绕：在最左侧屏幕继续向左移 -> 回绕到右侧主屏
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    windows = windows.map((w) => (w.hwnd === 'p2' ? { ...w, displayId: PRIMARY_ID } : w))
    expect(wm.getDeckState(LEFT_ID).pages).toEqual([])
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('p2')
    wm.dispose()

    // 3 屏水平步进与回绕
    displays = makeThreeDisplays()
    windows = [makeDeckWin('a', PRIMARY_ID, { isForeground: true })]
    const wm3 = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      listWindows: () => windows,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      applyStackBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: (id) =>
        id === LEFT_ID ? LEFT_AREA : id === RIGHT_ID ? RIGHT_AREA : PRIMARY_AREA,
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: () => true,
    })
    wm3.relayout('startup')
    wm3.deckNavigate('r', PRIMARY_ID)
    expect(wm3.moveActiveWindowToDisplay('r')).toBe(true)
    windows = windows.map((w) => ({ ...w, displayId: RIGHT_ID }))
    expect(wm3.getDeckState(RIGHT_ID).activeHwnd).toBe('a')
    // 最右屏继续向右回绕至最左屏
    expect(wm3.moveActiveWindowToDisplay('r')).toBe(true)
    windows = windows.map((w) => ({ ...w, displayId: LEFT_ID }))
    expect(wm3.getDeckState(LEFT_ID).activeHwnd).toBe('a')
    expect(wm3.moveActiveWindowToDisplay('r')).toBe(true)
    windows = windows.map((w) => ({ ...w, displayId: PRIMARY_ID }))
    expect(wm3.getDeckState(PRIMARY_ID).activeHwnd).toBe('a')
    wm3.dispose()

    // 纵置双屏（无左右相邻屏）仍可通过水平循环顺序迁移
    const stacked = makeStackedDisplays()
    let stackedWins = [makeDeckWin('s1', PRIMARY_ID, { isForeground: true })]
    const wmStacked = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => stacked,
      getManagedDisplays: () => stacked,
      listWindows: () => stackedWins,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      applyStackBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: (id) =>
        stacked.find((d) => d.id === id)?.workAreaPx ?? stacked[0].workAreaPx,
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: () => true,
    })
    wmStacked.relayout('startup')
    wmStacked.deckNavigate('r', PRIMARY_ID)
    expect(wmStacked.moveActiveWindowToDisplay('r')).toBe(true)
    stackedWins = stackedWins.map((w) => ({ ...w, displayId: 'd-top' }))
    expect(wmStacked.getDeckState('d-top').activeHwnd).toBe('s1')
    expect(wmStacked.getDeckState(PRIMARY_ID).phase).toBe('home')
    wmStacked.dispose()
  })

  it('returns primary to home with skipFocusHome, preserves iconDataUrl/savedPreDeckRects, and clears stale source rect', () => {
    const origRect: SimpleRect = { x: 120, y: 140, w: 960, h: 640 }
    const displays = makeDisplays()
    let windows: OsWindowInfo[] = [
      makeDeckWin('p1', PRIMARY_ID, {
        isForeground: true,
        bounds: origRect,
        iconDataUrl: 'data:image/png;base64,ICON1',
      }),
    ]
    const emitted: Array<{ state: DeckState; opts?: { skipFocusHome?: boolean } }> = []
    const batches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const plainBatches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    let primaryMode: LayoutMode = 'agent-deck'
    let leftMode: LayoutMode = 'agent-deck'
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: {
          [PRIMARY_KEY]: { windowLayoutMode: primaryMode },
          [LEFT_KEY]: { windowLayoutMode: leftMode },
        },
      }),
      listWindows: () => windows,
      applyBatch: (p) => {
        batches.push(p)
        plainBatches.push(p)
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        batches.push(p)
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
      emitState: () => undefined,
      emitDeckState: (st, opts) => {
        emitted.push({ state: st, opts })
      },
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: () => true,
    })

    wm.relayout('startup')
    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.deckExpandActive(PRIMARY_ID).phase).toBe('expanded')
    // 模拟 listWindows 中丢失图标，验证 moveWindowToDisplay 保留源 deck metaByHwnd 的图标与原始矩形
    windows = windows.map((w) => ({ ...w, iconDataUrl: undefined, bounds: PRIMARY_AREA }))
    emitted.length = 0

    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    windows = windows.map((w) => ({ ...w, displayId: LEFT_ID }))
    const srcHomeEmit = emitted.find(
      (e) => e.state.displayId === PRIMARY_ID && e.state.phase === 'home'
    )
    expect(srcHomeEmit).toBeDefined()
    expect(srcHomeEmit?.opts?.skipFocusHome).toBe(true)

    const dstState = wm.getDeckState(LEFT_ID)
    expect(dstState.phase).toBe('deck')
    expect(dstState.activeHwnd).toBe('p1')
    expect(dstState.pages[0]?.iconDataUrl).toBe('data:image/png;base64,ICON1')

    // 源屏切回 free 时不得将已迁走的 p1 拉回旧矩形（仅允许仍在 agent-deck 态的目标屏左屏自身重排 p1）
    batches.length = 0
    plainBatches.length = 0
    primaryMode = 'free'
    wm.relayout('per-monitor-mode')
    expect(plainBatches.flat().some((p) => p.hwnd === 'p1')).toBe(false)
    expect(batches.flat()).not.toContainEqual({ hwnd: 'p1', rect: origRect })
    expect(
      batches
        .flat()
        .filter((p) => p.hwnd === 'p1')
        .every((p) => p.rect.x >= LEFT_AREA.x && p.rect.x + p.rect.w <= LEFT_AREA.x + LEFT_AREA.w)
    ).toBe(true)

    // 目标屏切回 free 时恢复最初保存的 origRect
    batches.length = 0
    plainBatches.length = 0
    leftMode = 'free'
    wm.relayout('per-monitor-mode')
    expect(plainBatches.flat()).toContainEqual({ hwnd: 'p1', rect: origRect })
    wm.dispose()
  })

  it('respects no-op guards for home, router-viewer, desktop, parked focus, single monitor, and unmanaged focus', () => {
    const primaryOnly = [makeDisplays()[0]]
    const singleWm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => primaryOnly,
      getManagedDisplays: () => primaryOnly,
      listWindows: () => [makeDeckWin('p1', PRIMARY_ID, { isForeground: true })],
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      applyStackBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: () => PRIMARY_AREA,
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: () => true,
    })
    singleWm.relayout('startup')
    singleWm.deckNavigate('r', PRIMARY_ID)
    expect(singleWm.moveActiveWindowToDisplay('l')).toBe(false)
    singleWm.dispose()

    const gameDisplay: DisplayMetrics = {
      id: GAME_ID,
      displayKey: GAME_KEY,
      isPrimary: false,
      boundsDip: { x: 2560, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 2560, y: 0, w: 1920, h: 1080 },
      boundsPx: { x: 3840, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 3840, y: 0, w: 1920, h: 1080 },
      scaleFactor: 1,
    }
    const allDisplays = [...makeDisplays(), gameDisplay]
    const managedDisplays = makeDisplays()
    let windows = [
      makeDeckWin('p1', PRIMARY_ID),
      makeDeckWin('g1', GAME_ID, { isForeground: true }),
    ]
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => allDisplays,
      getManagedDisplays: () => managedDisplays,
      listWindows: () => windows,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      applyStackBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      parkWindowOffscreen: () => true,
      getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: () => true,
    })

    // home 态无操作
    wm.relayout('startup')
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    expect(wm.moveActiveWindowToDisplay('l')).toBe(false)

    // router-viewer 态无操作
    wm.deckNavigate('l', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('router-viewer')
    expect(wm.moveActiveWindowToDisplay('r')).toBe(false)

    // 回到 deck 后，前台外部窗落在未接管屏幕 -> 无操作
    wm.deckNavigate('r', PRIMARY_ID)
    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('deck')
    expect(wm.moveActiveWindowToDisplay('l')).toBe(false)

    // 移走未接管前台焦点，进入 desktop 态 -> 无操作
    windows = [makeDeckWin('p1', PRIMARY_ID, { isForeground: true })]
    wm.deckToggleDesktop(PRIMARY_ID, { scope: 'active-monitor' })
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('desktop')
    expect(wm.moveActiveWindowToDisplay('l')).toBe(false)

    // 恢复 deck 并挂起聚焦 -> 无操作
    wm.deckToggleDesktop(PRIMARY_ID, { scope: 'active-monitor' })
    wm.deckExpandActive(PRIMARY_ID)
    wm.deckParkActive(PRIMARY_ID)
    expect(wm.deckToggleParkedFocus(PRIMARY_ID).focused).toBe(true)
    expect(wm.moveActiveWindowToDisplay('l')).toBe(false)
    wm.dispose()
  })

  it('moves non-edge tiling window directly with cross-DPI compensation and clears target maximize', () => {
    const h = createHarness({
      windows: [
        makeWin('p1', PRIMARY_ID),
        makeWin('p2', PRIMARY_ID, { isForeground: true }),
        makeWin('l1', LEFT_ID),
        makeWin('l2', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    // 先在左屏最大化 l1
    h.wm.handleWinEvent({ type: 'win-foreground', hwnd: 'l1' })
    expect(h.wm.toggleMaximizeActive()).toBe(true)
    const maxL1W = h.rects.get('l1')!.w

    // 聚焦主屏右侧的 p2（并非靠近左屏的边缘窗口），直接向左移动
    h.wm.handleWinEvent({ type: 'win-foreground', hwnd: 'p2' })
    expect(h.wm.moveActiveWindowToDisplay('l')).toBe(true)
    expect(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['p1'])
    expect(new Set(leaves(h.wm.getTreeSnapshot(LEFT_ID).root))).toEqual(
      new Set(['l1', 'l2', 'p2'])
    )
    expect(h.wm.getState().focusedHwnd).toBe('p2')
    expect(h.focusedCalls.at(-1)).toBe('p2')
    // 左屏原最大化窗口 l1 应退出最大化重新参与平铺
    expect(h.rects.get('l1')!.w).toBeLessThan(maxL1W)
    // 末批为跨 DPI 单窗口补偿批次
    const comp = h.batches.at(-1)!
    expect(comp).toHaveLength(1)
    expect(comp[0].hwnd).toBe('p2')
    expect(comp[0].rect).toEqual(h.rects.get('p2'))
    h.wm.dispose()
  })

  it('round-trips cleanly in mixed agent-deck <-> tiling and agent-deck <-> free modes', () => {
    const displays = makeDisplays()
    const makeMixedHarness = (leftMode: LayoutMode) => {
      let windows = [
        makeDeckWin('p1', PRIMARY_ID, {
          isForeground: true,
          bounds: { x: 200, y: 120, w: 1200, h: 800 },
        }),
      ]
      const lastRects = new Map<string, SimpleRect>()
      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        listDisplays: () => displays,
        getManagedDisplays: () => displays,
        getMonitorsConfig: () => ({
          ...DEFAULT_MONITORS_CONFIG,
          perMonitor: {
            [LEFT_KEY]: { windowLayoutMode: leftMode },
          },
        }),
        listWindows: () => windows,
        applyBatch: (p) => {
          for (const item of p) lastRects.set(item.hwnd, { ...item.rect })
          return { applied: p.map((x) => x.hwnd), failed: [] }
        },
        applyStackBatch: (p) => {
          for (const item of p) lastRects.set(item.hwnd, { ...item.rect })
          return { applied: p.map((x) => x.hwnd), failed: [] }
        },
        getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
        emitState: () => undefined,
        emitDeckState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        focusAgentHome: () => undefined,
        focusWindow: () => true,
      })
      wm.relayout('startup')
      wm.deckNavigate('r', PRIMARY_ID)
      return {
        wm,
        lastRects,
        moveWinData: (displayId: string) => {
          const rect = lastRects.get('p1')
          windows = windows.map((w) =>
            w.hwnd === 'p1' ? { ...w, displayId, ...(rect ? { bounds: rect } : {}) } : w
          )
        },
      }
    }

    // agent-deck <-> tiling：必须清除 activeDeckDisplayId 才能连续来回移动
    const ht = makeMixedHarness('tiling')
    expect(ht.wm.moveActiveWindowToDisplay('l')).toBe(true)
    ht.moveWinData(LEFT_ID)
    expect(ht.wm.getDeckState(PRIMARY_ID).pages).toEqual([])
    expect(leaves(ht.wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['p1'])
    expect(ht.wm.moveActiveWindowToDisplay('r')).toBe(true)
    ht.moveWinData(PRIMARY_ID)
    expect(leaves(ht.wm.getTreeSnapshot(LEFT_ID).root)).toEqual([])
    expect(ht.wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['p1'])
    expect(ht.wm.getDeckState(PRIMARY_ID).phase).toBe('deck')
    ht.wm.dispose()

    // agent-deck <-> free：移入 free 屏时钳制进目标工作区，再迁回 agent-deck 成功
    const hf = makeMixedHarness('free')
    expect(hf.wm.moveActiveWindowToDisplay('l')).toBe(true)
    const freeRect = hf.lastRects.get('p1')!
    expect(freeRect.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(freeRect.y).toBeGreaterThanOrEqual(LEFT_AREA.y)
    expect(freeRect.x + freeRect.w).toBeLessThanOrEqual(LEFT_AREA.x + LEFT_AREA.w)
    expect(freeRect.y + freeRect.h).toBeLessThanOrEqual(LEFT_AREA.y + LEFT_AREA.h)
    hf.moveWinData(LEFT_ID)
    expect(hf.wm.moveActiveWindowToDisplay('r')).toBe(true)
    hf.moveWinData(PRIMARY_ID)
    expect(hf.wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['p1'])
    hf.wm.dispose()
  })

  it('moves focused floating window in tiling mode instead of hijacking unfocused background tiled windows', () => {
    const h = createHarness({
      windows: [
        makeWin('t1', PRIMARY_ID),
        makeWin('wFloat', PRIMARY_ID, { isForeground: true }),
        makeWin('l1', LEFT_ID),
      ],
      initialMode: 'tiling',
    })
    h.wm.relayout('startup')
    h.wm.handleWinEvent({ type: 'win-foreground', hwnd: 'wFloat' })
    h.wm.toggleActiveFloating()
    expect(h.wm.isFloatingOverride('wFloat')).toBe(true)
    expect(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['t1'])

    // wFloat 处于前台焦点且为浮动窗口，Shift+Win+Left 应移动 wFloat 而非后台平铺窗口 t1
    expect(h.wm.moveActiveWindowToDisplay('l')).toBe(true)
    expect(leaves(h.wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['t1'])
    expect(leaves(h.wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['l1'])
    expect(h.wm.isFloatingOverride('wFloat')).toBe(true)
    expect(h.focusedCalls.at(-1)).toBe('wFloat')
    const movedRect = h.rects.get('wFloat')!
    expect(movedRect.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(movedRect.y).toBeGreaterThanOrEqual(LEFT_AREA.y)
    expect(movedRect.x + movedRect.w).toBeLessThanOrEqual(LEFT_AREA.x + LEFT_AREA.w)
    expect(movedRect.y + movedRect.h).toBeLessThanOrEqual(LEFT_AREA.y + LEFT_AREA.h)
    h.wm.dispose()
  })
})
