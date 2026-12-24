import {
  DwindleTree,
  computeGridWindowRects,
  computeGridZones,
  computeMonocleRects,
  findSnapZoneAtPoint,
  type DwindleConfig,
  type DwindleSnapshot,
  type HyprDirection,
  type LayoutMode,
  type OsWindowInfo,
  type SimpleRect,
  type SnapPreviewState,
  type SnapZone,
  type SplitAxis,
  type WindowManagerState,
} from '@superagent/shared'
import type { AltTabHookEvent } from './os-bridge'

export interface LayoutStrategy {
  id: string
  label: string
  computeRects(
    windowIds: string[],
    area: SimpleRect,
    options?: { gapsIn?: number; gapsOut?: number }
  ): Record<string, SimpleRect>
}

export interface WindowLayoutManagerDeps {
  listWindows: () => OsWindowInfo[]
  applyBatch: (placements: Array<{ hwnd: string; rect: SimpleRect }>) => { applied: string[]; failed: string[] }
  getWorkArea: () => SimpleRect
  emitState: (state: WindowManagerState) => void
  emitSnapPreview: (preview: SnapPreviewState) => void
  pinDesktopToBottom: () => void
  getDesktopHwnd: () => string | null
  focusWindow?: (hwnd: string) => boolean
  minimizeWindow?: (hwnd: string) => boolean
  maximizeWindow?: (hwnd: string) => boolean
  restoreWindow?: (hwnd: string) => boolean
  isWindowMaximized?: (hwnd: string) => boolean
  dwindleConfig?: Partial<DwindleConfig>
  initialMode?: LayoutMode
}

/**
 * Event-driven external window layout manager powered by a persistent Hyprland Dwindle BSP tree.
 * - Unrelated branches stay completely stable when windows open, close, or change focus (decoupled from MRU order).
 * - Supports directional focus/swap (l/r/u/d), togglesplit, ratio resize, preselect, smart gaps, and drag-to-swap.
 */
export class WindowLayoutManager {
  private readonly deps: WindowLayoutManagerDeps
  private readonly tree: DwindleTree
  private readonly strategies = new Map<string, LayoutStrategy>()
  private mode: LayoutMode | string
  private readonly floatingOverrides = new Set<string>()
  private readonly uipiRejected = new Set<string>()
  private readonly dragTitles = new Map<string, string>()
  private focusedHwnd: string | null = null
  private maximizedHwnd: string | null = null
  private managedCount = 0
  private lastAction = ''
  private suppressUntil = 0
  private relayoutTimer: NodeJS.Timeout | null = null
  private dragHwnd: string | null = null
  private dragTitle: string | undefined
  private snapState: SnapPreviewState = {
    active: false,
    zones: [],
    hoveredIndex: -1,
  }

  constructor(deps: WindowLayoutManagerDeps) {
    this.deps = deps
    this.mode = deps.initialMode ?? 'free'
    this.tree = new DwindleTree(deps.dwindleConfig)
    this.strategies.set('grid', {
      id: 'grid',
      label: '网格布局',
      computeRects: (ids, area, options) => computeGridWindowRects(ids, area, options?.gapsIn ?? 8),
    })
    this.strategies.set('monocle', {
      id: 'monocle',
      label: '单窗堆叠',
      computeRects: (ids, area, options) => computeMonocleRects(ids, area, options?.gapsIn ?? 6),
    })
  }

  registerStrategy(strategy: LayoutStrategy): void {
    if (!strategy.id || strategy.id === 'free' || strategy.id === 'tiling') {
      throw new Error(`Reserved layout strategy id: ${strategy.id}`)
    }
    this.strategies.set(strategy.id, strategy)
  }

  unregisterStrategy(id: string): boolean {
    if (id === 'free' || id === 'tiling') return false
    const removed = this.strategies.delete(id)
    if (removed && this.mode === id) {
      this.mode = 'free'
      this.deps.emitState(this.getState())
    }
    return removed
  }

  listStrategies(): Array<{ id: string; label: string }> {
    return [
      { id: 'free', label: '自由窗口' },
      { id: 'tiling', label: 'Dwindle 平铺' },
      ...Array.from(this.strategies.values()).map((s) => ({ id: s.id, label: s.label })),
    ]
  }

  hasStrategy(id: string): boolean {
    return id === 'free' || id === 'tiling' || this.strategies.has(id)
  }

  dispose(): void {
    if (this.relayoutTimer) {
      clearTimeout(this.relayoutTimer)
      this.relayoutTimer = null
    }
  }

  suppressEventsFor(ms: number): void {
    this.suppressUntil = Math.max(this.suppressUntil, Date.now() + ms)
  }

  getMode(): LayoutMode | string {
    return this.mode
  }

  isFloatingOverride(hwnd: string): boolean {
    return this.floatingOverrides.has(hwnd)
  }

  getTreeSnapshot(): DwindleSnapshot {
    return this.tree.toSnapshot()
  }

  getState(): WindowManagerState {
    const cfg = this.tree.getConfig()
    return {
      mode: this.mode as LayoutMode,
      enabled: this.mode !== 'free',
      managedCount: this.managedCount,
      floatingHwnds: Array.from(this.floatingOverrides),
      lastAction: this.lastAction || undefined,
      algorithm: this.mode === 'tiling' ? 'dwindle' : this.mode,
      focusedHwnd: this.focusedHwnd ?? undefined,
      maximizedHwnd: this.maximizedHwnd ?? undefined,
      preselectAxis: this.tree.getPreselect(),
      gapsIn: cfg.gapsIn,
      gapsOut: cfg.gapsOut,
      smartGaps: cfg.smartGaps,
    }
  }

  getSnapPreview(): SnapPreviewState {
    return {
      ...this.snapState,
      zones: [...this.snapState.zones],
    }
  }

  setMode(mode: LayoutMode | string): WindowManagerState {
    const nextMode = this.hasStrategy(mode) ? mode : 'free'
    this.mode = nextMode
    this.maximizedHwnd = null
    this.lastAction = `layout:${nextMode}`
    if (nextMode !== 'free') {
      return this.relayout(`mode-change:${nextMode}`)
    }
    this.clearSnapPreview()
    this.deps.emitState(this.getState())
    return this.getState()
  }

  toggleFloating(hwnd: string): WindowManagerState {
    if (this.floatingOverrides.has(hwnd)) {
      this.floatingOverrides.delete(hwnd)
      this.lastAction = `tile:${hwnd}`
    } else {
      this.floatingOverrides.add(hwnd)
      this.tree.remove(hwnd)
      if (this.maximizedHwnd === hwnd) {
        this.maximizedHwnd = null
      }
      this.lastAction = `float:${hwnd}`
    }
    if (this.mode !== 'free') {
      return this.relayout('toggle-floating')
    }
    this.deps.emitState(this.getState())
    return this.getState()
  }

  toggleActiveFloating(): WindowManagerState {
    const active = this.resolveActiveHwnd(false)
    if (!active) {
      this.deps.emitState(this.getState())
      return this.getState()
    }
    return this.toggleFloating(active)
  }

  private resolveActiveHwnd(requireInTree = true): string | null {
    if (this.focusedHwnd && (!requireInTree || this.tree.has(this.focusedHwnd))) {
      return this.focusedHwnd
    }
    const all = this.deps.listWindows()
    const fg = all.find((w) => w.isForeground && !w.isSuperagent && w.windowRole === 'managed')
    if (fg && (!requireInTree || this.tree.has(fg.hwnd))) {
      this.focusedHwnd = fg.hwnd
      return fg.hwnd
    }
    if (requireInTree) {
      const order = this.tree.getLeafOrder()
      return order[0] ?? null
    }
    return fg?.hwnd ?? this.tree.getLeafOrder()[0] ?? null
  }

  private computeFloatingMaximizeRect(area: SimpleRect): SimpleRect {
    const cfg = this.tree.getConfig()
    const pad = Math.max(cfg.gapsOut + 12, Math.round(Math.min(area.w, area.h) * 0.035))
    const maxPadX = Math.max(0, Math.floor((area.w - 320) / 2))
    const maxPadY = Math.max(0, Math.floor((area.h - 240) / 2))
    const px = Math.min(pad, maxPadX)
    const py = Math.min(pad, maxPadY)
    return {
      x: Math.round(area.x + px),
      y: Math.round(area.y + py),
      w: Math.max(320, Math.round(area.w - px * 2)),
      h: Math.max(240, Math.round(area.h - py * 2)),
    }
  }

  private applyDwindleTree(reason: string): WindowManagerState {
    const area = this.deps.getWorkArea()
    const leafOrder = this.tree.getLeafOrder()
    this.managedCount = leafOrder.length
    this.lastAction = reason
    if (leafOrder.length === 0) {
      this.maximizedHwnd = null
      this.deps.emitState(this.getState())
      return this.getState()
    }
    if (this.maximizedHwnd && !this.tree.has(this.maximizedHwnd)) {
      this.maximizedHwnd = null
    }
    const rectMap = this.tree.computeRects(area)
    const floatRect = this.maximizedHwnd ? this.computeFloatingMaximizeRect(area) : null
    const placements = leafOrder
      .map((id) => ({
        hwnd: id,
        rect: id === this.maximizedHwnd && floatRect ? floatRect : rectMap[id],
      }))
      .filter((p): p is { hwnd: string; rect: SimpleRect } => Boolean(p.rect))

    this.suppressUntil = Date.now() + 250
    const result = this.deps.applyBatch(placements)
    for (const badHwnd of result.failed) {
      this.uipiRejected.add(badHwnd)
      this.tree.remove(badHwnd)
      if (this.maximizedHwnd === badHwnd) {
        this.maximizedHwnd = null
      }
    }
    this.managedCount = this.tree.size()
    this.deps.emitState(this.getState())
    return this.getState()
  }

  moveFocus(dir: HyprDirection): string | null {
    if (this.mode !== 'tiling') return null
    const active = this.resolveActiveHwnd(true)
    if (!active) return null
    const neighbor = this.tree.findNeighbor(active, dir, this.deps.getWorkArea())
    if (!neighbor) return null
    if (this.maximizedHwnd && this.maximizedHwnd !== neighbor) {
      this.maximizedHwnd = null
      this.applyDwindleTree('focus-unmaximize')
    }
    this.focusedHwnd = neighbor
    this.lastAction = `focus:${dir}`
    this.deps.focusWindow?.(neighbor)
    this.deps.emitState(this.getState())
    return neighbor
  }

  swapWindow(dir: HyprDirection): boolean {
    if (this.mode !== 'tiling') return false
    const active = this.resolveActiveHwnd(true)
    if (!active) return false
    const swapped = this.tree.swapInDirection(active, dir, this.deps.getWorkArea())
    if (!swapped) return false
    if (this.maximizedHwnd) {
      this.maximizedHwnd = null
    }
    this.focusedHwnd = active
    this.applyDwindleTree(`swap:${dir}`)
    return true
  }

  toggleSplit(hwnd?: string): boolean {
    if (this.mode !== 'tiling') return false
    const target = hwnd ?? this.resolveActiveHwnd(true)
    if (!target) return false
    if (!this.tree.toggleSplit(target)) return false
    if (this.maximizedHwnd) {
      this.maximizedHwnd = null
    }
    this.applyDwindleTree(`togglesplit:${target}`)
    return true
  }

  resizeActive(delta: number, hwnd?: string): boolean {
    if (this.mode !== 'tiling') return false
    const target = hwnd ?? this.resolveActiveHwnd(true)
    if (!target) return false
    if (!this.tree.resizeSplit(target, delta)) return false
    if (this.maximizedHwnd) {
      this.maximizedHwnd = null
    }
    this.applyDwindleTree(`resize:${delta >= 0 ? '+' : ''}${delta.toFixed(2)}`)
    return true
  }

  minimizeActive(): boolean {
    if (this.mode !== 'tiling') return false
    const active = this.resolveActiveHwnd(true)
    if (!active) return false
    const nativelyMaximized = Boolean(this.deps.isWindowMaximized?.(active))
    if (this.maximizedHwnd === active || nativelyMaximized) {
      if (nativelyMaximized) {
        this.deps.restoreWindow?.(active)
      }
      this.maximizedHwnd = null
      this.focusedHwnd = active
      this.applyDwindleTree('unmaximize-from-minimize')
      this.deps.focusWindow?.(active)
      return true
    }
    const area = this.deps.getWorkArea()
    const nextFocus =
      this.tree.findNeighbor(active, 'r', area) ??
      this.tree.findNeighbor(active, 'l', area) ??
      this.tree.findNeighbor(active, 'd', area) ??
      this.tree.findNeighbor(active, 'u', area) ??
      this.tree.getLeafOrder().find((id) => id !== active) ??
      null
    this.tree.remove(active)
    this.deps.minimizeWindow?.(active)
    this.focusedHwnd = nextFocus
    this.applyDwindleTree('minimize')
    if (nextFocus) {
      this.deps.focusWindow?.(nextFocus)
    }
    return true
  }

  toggleMaximizeActive(): boolean {
    if (this.mode !== 'tiling') return false
    const active = this.resolveActiveHwnd(true)
    if (!active) return false
    if (this.maximizedHwnd === active) {
      this.maximizedHwnd = null
      this.focusedHwnd = active
      this.applyDwindleTree('unmaximize')
      this.deps.focusWindow?.(active)
      return true
    }
    this.maximizedHwnd = active
    this.focusedHwnd = active
    this.applyDwindleTree('maximize')
    this.deps.focusWindow?.(active)
    return true
  }

  preselectSplit(axis: SplitAxis | null): WindowManagerState {
    this.tree.setPreselect(axis)
    this.lastAction = `preselect:${axis ?? 'auto'}`
    this.deps.emitState(this.getState())
    return this.getState()
  }

  updateDwindleConfig(partial: Partial<DwindleConfig>): WindowManagerState {
    this.tree.updateConfig(partial)
    this.lastAction = 'dwindle:config'
    if (this.mode === 'tiling') {
      return this.relayout('dwindle:config')
    }
    this.deps.emitState(this.getState())
    return this.getState()
  }

  relayout(reason = 'manual'): WindowManagerState {
    if (this.mode === 'free') {
      this.managedCount = 0
      this.lastAction = reason
      this.deps.emitState(this.getState())
      return this.getState()
    }

    const area = this.deps.getWorkArea()
    const all = this.deps.listWindows()
    const managed = all.filter(
      (w) =>
        w.windowRole === 'managed' &&
        !w.isMinimized &&
        !w.isSuperagent &&
        !this.floatingOverrides.has(w.hwnd) &&
        !this.uipiRejected.has(w.hwnd)
    )

    const managedSet = new Set(managed.map((w) => w.hwnd))
    const fgManaged = managed.find((w) => w.isForeground)
    if (fgManaged) {
      this.focusedHwnd = fgManaged.hwnd
    } else if (this.focusedHwnd && !managedSet.has(this.focusedHwnd)) {
      this.focusedHwnd = null
    }

    if (this.mode === 'tiling') {
      this.tree.syncWindows(
        managed.map((w) => w.hwnd),
        this.focusedHwnd,
        area
      )
      return this.applyDwindleTree(reason)
    }

    this.managedCount = managed.length
    this.lastAction = reason

    if (managed.length === 0) {
      this.deps.emitState(this.getState())
      return this.getState()
    }

    const ids = managed.map((w) => w.hwnd)
    const cfg = this.tree.getConfig()
    const strategy = this.strategies.get(this.mode)
    const rectMap = strategy
      ? strategy.computeRects(ids, area, { gapsIn: cfg.gapsIn, gapsOut: cfg.gapsOut })
      : computeMonocleRects(ids, area, cfg.gapsIn)

    const placements = ids
      .filter((id) => Boolean(rectMap[id]))
      .map((id) => ({ hwnd: id, rect: rectMap[id] }))

    // Suppress self-triggered WinEvents emitted while we move windows atomically
    this.suppressUntil = Date.now() + 250
    const result = this.deps.applyBatch(placements)
    for (const badHwnd of result.failed) {
      this.uipiRejected.add(badHwnd)
    }

    this.deps.emitState(this.getState())
    return this.getState()
  }

  private scheduleRelayout(reason: string): void {
    if (this.mode === 'free') return
    if (Date.now() < this.suppressUntil) return
    if (this.relayoutTimer) clearTimeout(this.relayoutTimer)
    this.relayoutTimer = setTimeout(() => {
      this.relayoutTimer = null
      this.relayout(reason)
    }, 180)
  }

  private clearSnapPreview(): void {
    if (!this.snapState.active) return
    this.snapState = { active: false, zones: [], hoveredIndex: -1 }
    this.deps.emitSnapPreview(this.getSnapPreview())
  }

  handleWinEvent(ev: AltTabHookEvent): void {
    if (ev.type === 'win-foreground') {
      const desktopHwnd = this.deps.getDesktopHwnd()
      if (desktopHwnd && ev.hwnd === desktopHwnd) {
        this.deps.pinDesktopToBottom()
        return
      }
      // Track focused leaf without relayouting — zero MRU window jumping!
      if (this.tree.has(ev.hwnd)) {
        this.focusedHwnd = ev.hwnd
      }
      return
    }

    if (
      ev.type === 'win-show' ||
      ev.type === 'win-hide' ||
      ev.type === 'win-destroy' ||
      ev.type === 'win-minimize' ||
      ev.type === 'win-restore'
    ) {
      if (ev.type === 'win-destroy') {
        this.floatingOverrides.delete(ev.hwnd)
        this.uipiRejected.delete(ev.hwnd)
        this.tree.remove(ev.hwnd)
        if (this.focusedHwnd === ev.hwnd) {
          this.focusedHwnd = null
        }
        if (this.maximizedHwnd === ev.hwnd) {
          this.maximizedHwnd = null
        }
      } else if (ev.type === 'win-minimize' && this.maximizedHwnd === ev.hwnd) {
        this.maximizedHwnd = null
      }
      this.scheduleRelayout(ev.type)
      return
    }

    if (ev.type === 'win-drag-start') {
      this.dragHwnd = ev.hwnd
      this.dragTitles.clear()
      for (const w of this.deps.listWindows()) {
        this.dragTitles.set(w.hwnd, w.title)
      }
      this.dragTitle = this.dragTitles.get(ev.hwnd)
      return
    }

    if (ev.type === 'win-drag-move') {
      const area = this.deps.getWorkArea()
      if (this.mode === 'tiling' && !ev.shift && this.tree.has(ev.hwnd)) {
        // Hyprland drag-to-swap: highlight sibling tiles as swap drop zones
        const rects = this.tree.computeRects(area)
        const zones: SnapZone[] = []
        for (const [otherHwnd, rect] of Object.entries(rects)) {
          if (otherHwnd === ev.hwnd) continue
          const title = this.dragTitles.get(otherHwnd) ?? otherHwnd
          const shortTitle = title.length > 16 ? `${title.slice(0, 15)}…` : title
          zones.push({
            id: `swap:${otherHwnd}`,
            label: `交换: ${shortTitle}`,
            rect,
          })
        }
        if (zones.length === 0) {
          this.clearSnapPreview()
          return
        }
        const hoveredIndex = findSnapZoneAtPoint(zones, ev.x, ev.y)
        this.snapState = {
          active: true,
          zones,
          hoveredIndex,
          draggedHwnd: ev.hwnd,
          draggedTitle: this.dragTitle,
        }
        this.deps.emitSnapPreview(this.getSnapPreview())
        return
      }

      const shouldShowZones = ev.shift || this.mode === 'grid' || this.mode === 'tiling'
      if (!shouldShowZones) {
        this.clearSnapPreview()
        return
      }
      const preset = area.w >= 2000 ? '3x2' : '2x2'
      const zones = computeGridZones(area, preset, 10)
      const hoveredIndex = findSnapZoneAtPoint(zones, ev.x, ev.y)
      this.snapState = {
        active: true,
        zones,
        hoveredIndex,
        draggedHwnd: ev.hwnd,
        draggedTitle: this.dragTitle,
      }
      this.deps.emitSnapPreview(this.getSnapPreview())
      return
    }

    if (ev.type === 'win-drag-end') {
      const targetHwnd = this.dragHwnd ?? ev.hwnd
      const wasActive = this.snapState.active
      const hovered = this.snapState.hoveredIndex
      const chosenZone = hovered >= 0 ? this.snapState.zones[hovered] : undefined
      this.dragHwnd = null
      this.dragTitle = undefined
      this.dragTitles.clear()
      this.clearSnapPreview()

      if (this.maximizedHwnd === targetHwnd || this.maximizedHwnd === ev.hwnd) {
        this.maximizedHwnd = null
      }

      if (wasActive && chosenZone && targetHwnd && !this.uipiRejected.has(targetHwnd)) {
        if (chosenZone.id.startsWith('swap:')) {
          const otherHwnd = chosenZone.id.slice(5)
          if (this.tree.swapLeaves(targetHwnd, otherHwnd)) {
            this.applyDwindleTree('swap-drag')
            return
          }
        }
        this.suppressUntil = Date.now() + 250
        const res = this.deps.applyBatch([{ hwnd: targetHwnd, rect: chosenZone.rect }])
        for (const bad of res.failed) {
          this.uipiRejected.add(bad)
        }
        this.lastAction = `snap:${chosenZone.id}`
        this.deps.emitState(this.getState())
        return
      }

      // Dropping a tiled window without a swap/snap target cleanly re-snaps it back to its tile
      if (this.mode === 'tiling' && targetHwnd && this.tree.has(targetHwnd)) {
        this.applyDwindleTree('drag-restore')
      }
    }
  }
}
