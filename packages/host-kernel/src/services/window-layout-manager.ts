import {
  computeBspTilingRects,
  computeGridWindowRects,
  computeGridZones,
  computeMonocleRects,
  findSnapZoneAtPoint,
  type LayoutMode,
  type OsWindowInfo,
  type SimpleRect,
  type SnapPreviewState,
  type WindowManagerState,
} from '@superagent/shared'
import type { AltTabHookEvent } from './os-bridge'

export interface WindowLayoutManagerDeps {
  listWindows: () => OsWindowInfo[]
  applyBatch: (placements: Array<{ hwnd: string; rect: SimpleRect }>) => { applied: string[]; failed: string[] }
  getWorkArea: () => SimpleRect
  emitState: (state: WindowManagerState) => void
  emitSnapPreview: (preview: SnapPreviewState) => void
  pinDesktopToBottom: () => void
  getDesktopHwnd: () => string | null
  initialMode?: LayoutMode
}

/**
 * Pure, event-driven external window layout manager.
 * Coordinates BSP Tiling / Grid / Monocle / Free modes across native OS windows
 * with UIPI skip tracking, self-relayout loop suppression, and Shift+Drag live snap zones.
 */
export class WindowLayoutManager {
  private readonly deps: WindowLayoutManagerDeps
  private mode: LayoutMode
  private readonly floatingOverrides = new Set<string>()
  private readonly uipiRejected = new Set<string>()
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

  getMode(): LayoutMode {
    return this.mode
  }

  isFloatingOverride(hwnd: string): boolean {
    return this.floatingOverrides.has(hwnd)
  }

  getState(): WindowManagerState {
    return {
      mode: this.mode,
      enabled: this.mode !== 'free',
      managedCount: this.managedCount,
      floatingHwnds: Array.from(this.floatingOverrides),
      lastAction: this.lastAction || undefined,
    }
  }

  getSnapPreview(): SnapPreviewState {
    return {
      ...this.snapState,
      zones: [...this.snapState.zones],
    }
  }

  setMode(mode: LayoutMode): WindowManagerState {
    this.mode = mode
    this.lastAction = `layout:${mode}`
    if (mode !== 'free') {
      return this.relayout(`mode-change:${mode}`)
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
      this.lastAction = `float:${hwnd}`
    }
    if (this.mode !== 'free') {
      return this.relayout('toggle-floating')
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

    this.managedCount = managed.length
    this.lastAction = reason

    if (managed.length === 0) {
      this.deps.emitState(this.getState())
      return this.getState()
    }

    const ids = managed.map((w) => w.hwnd)
    const rectMap =
      this.mode === 'tiling'
        ? computeBspTilingRects(ids, area, 8)
        : this.mode === 'grid'
          ? computeGridWindowRects(ids, area, 8)
          : computeMonocleRects(ids, area, 6)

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
      }
      this.scheduleRelayout(ev.type)
      return
    }

    if (ev.type === 'win-drag-start') {
      this.dragHwnd = ev.hwnd
      const hit = this.deps.listWindows().find((w) => w.hwnd === ev.hwnd)
      this.dragTitle = hit?.title
      return
    }

    if (ev.type === 'win-drag-move') {
      const shouldShowZones = ev.shift || this.mode === 'grid' || this.mode === 'tiling'
      if (!shouldShowZones) {
        this.clearSnapPreview()
        return
      }
      const area = this.deps.getWorkArea()
      const preset = area.w >= 2000 ? '3x2' : '2x2'
      const zones = computeGridZones(area, preset, 10)
      const hoveredIndex = findSnapZoneAtPoint(zones, ev.x, ev.y)
      const next: SnapPreviewState = {
        active: true,
        zones,
        hoveredIndex,
        draggedHwnd: ev.hwnd,
        draggedTitle: this.dragTitle,
      }
      this.snapState = next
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
      this.clearSnapPreview()

      if (wasActive && chosenZone && targetHwnd && !this.uipiRejected.has(targetHwnd)) {
        this.suppressUntil = Date.now() + 250
        const res = this.deps.applyBatch([{ hwnd: targetHwnd, rect: chosenZone.rect }])
        for (const bad of res.failed) {
          this.uipiRejected.add(bad)
        }
        this.lastAction = `snap:${chosenZone.id}`
        this.deps.emitState(this.getState())
      }
    }
  }
}
