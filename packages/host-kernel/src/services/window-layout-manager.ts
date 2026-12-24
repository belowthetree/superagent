import {
  DwindleTree,
  computeGridWindowRects,
  computeGridZones,
  computeMonocleRects,
  findAdjacentDisplay,
  findDisplayAtPointPx,
  findSnapZoneAtPoint,
  isDisplayManaged,
  type DisplayMetrics,
  type DwindleConfig,
  type DwindleSnapshot,
  type HyprDirection,
  type LayoutMode,
  type MonitorsConfig,
  type OsWindowInfo,
  type ShowDesktopScope,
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
  getWorkArea: (displayId?: string) => SimpleRect
  emitState: (state: WindowManagerState) => void
  emitSnapPreview: (preview: SnapPreviewState) => void
  pinDesktopToBottom: (displayId?: string) => void
  getDesktopHwnd: () => string | null
  focusWindow?: (hwnd: string) => boolean
  minimizeWindow?: (hwnd: string) => boolean
  maximizeWindow?: (hwnd: string) => boolean
  restoreWindow?: (hwnd: string) => boolean
  isWindowMaximized?: (hwnd: string) => boolean
  dwindleConfig?: Partial<DwindleConfig>
  initialMode?: LayoutMode
  getDesktopHwnds?: () => string[]
  listDisplays?: () => DisplayMetrics[]
  getManagedDisplays?: () => DisplayMetrics[]
  getMonitorsConfig?: () => MonitorsConfig
}

/**
 * Event-driven external window layout manager powered by a persistent Hyprland Dwindle BSP tree.
 * - Maintains an independent DwindleTree per managed display while degrading to a single
 *   `'primary'` display when no display topology is provided.
 * - Unrelated branches stay completely stable when windows open, close, or change focus (decoupled from MRU order).
 * - Supports directional focus/swap across displays, togglesplit, ratio resize, preselect, smart gaps, and drag-to-swap.
 */
export class WindowLayoutManager {
  private readonly deps: WindowLayoutManagerDeps
  private readonly strategies = new Map<string, LayoutStrategy>()
  private mode: LayoutMode | string
  private dwindleConfig: Partial<DwindleConfig>
  private readonly trees = new Map<string, DwindleTree>()
  private readonly maximizedByDisplay = new Map<string, string | null>()
  private readonly lastFocusedByDisplay = new Map<string, string | null>()
  private readonly managedCountByDisplay = new Map<string, number>()
  private readonly floatingOverrides = new Set<string>()
  private readonly uipiRejected = new Set<string>()
  private readonly dragTitles = new Map<string, string>()
  private focusedHwnd: string | null = null
  private managedCount = 0
  private lastAction = ''
  private suppressUntil = 0
  private relayoutTimer: NodeJS.Timeout | null = null
  private showDesktopSuspended = false
  /** `null` freezes all displays; otherwise freezes only the specified display (active-monitor scope). */
  private showDesktopDisplayId: string | null = null
  private showDesktopMinimizedHwnds = new Set<string>()
  private showDesktopStartedAt = 0
  private pendingRestoreHwnds = new Set<string>()
  private restoreStartedAt = 0
  private restoreDeadline = 0
  private restoreSettleTimer: NodeJS.Timeout | null = null
  private dockRestoreTimer: NodeJS.Timeout | null = null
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
    this.dwindleConfig = { ...(deps.dwindleConfig ?? {}) }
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

  private hasDisplayTopology(): boolean {
    if (!this.deps.listDisplays && !this.deps.getManagedDisplays) return false
    const all = this.deps.listDisplays?.()
    if (all && all.length > 0) return true
    const managed = this.deps.getManagedDisplays?.()
    if (managed && managed.length > 0) return true
    return false
  }

  private getAllDisplays(): DisplayMetrics[] {
    if (this.deps.listDisplays) return this.deps.listDisplays()
    return this.deps.getManagedDisplays?.() ?? []
  }

  private getManagedDisplaysSafe(): DisplayMetrics[] {
    if (this.deps.getManagedDisplays) return this.deps.getManagedDisplays()
    const all = this.deps.listDisplays?.()
    if (!all) return []
    const cfg = this.deps.getMonitorsConfig?.()
    return cfg ? all.filter((d) => isDisplayManaged(d, cfg)) : all
  }

  private getDisplayById(displayId: string): DisplayMetrics | undefined {
    const all = this.getAllDisplays()
    const found = all.find((d) => d.id === displayId)
    if (found) return found
    return this.getManagedDisplaysSafe().find((d) => d.id === displayId)
  }

  getManagedDisplayIds(): string[] {
    if (!this.hasDisplayTopology()) return ['primary']
    return this.getManagedDisplaysSafe().map((d) => d.id)
  }

  getPrimaryDisplayId(): string {
    if (!this.hasDisplayTopology()) return 'primary'
    const managed = this.getManagedDisplaysSafe()
    const all = this.getAllDisplays()
    const primary = managed.find((d) => d.isPrimary) ?? all.find((d) => d.isPrimary)
    if (primary) return primary.id
    return managed[0]?.id ?? all[0]?.id ?? 'primary'
  }

  getOrCreateTree(displayId: string): DwindleTree {
    let tree = this.trees.get(displayId)
    if (!tree) {
      tree = new DwindleTree(this.dwindleConfig)
      this.trees.set(displayId, tree)
    }
    return tree
  }

  findDisplayForHwnd(hwnd: string): string | null {
    for (const [displayId, tree] of this.trees) {
      if (tree.has(hwnd)) return displayId
    }
    return null
  }

  getEffectiveMode(displayId: string): LayoutMode | string {
    const display = this.getDisplayById(displayId)
    if (display) {
      const override = this.deps.getMonitorsConfig?.()?.perMonitor?.[display.displayKey]?.windowLayoutMode
      if (override) return override
    }
    return this.mode
  }

  private hasActiveLayout(): boolean {
    if (!this.hasDisplayTopology()) return this.mode !== 'free'
    const ids = this.getManagedDisplayIds()
    if (ids.length === 0) return this.mode !== 'free'
    return ids.some((id) => this.getEffectiveMode(id) !== 'free')
  }

  private recomputeManagedCount(): void {
    let total = 0
    for (const [displayId, count] of this.managedCountByDisplay) {
      if (this.getEffectiveMode(displayId) !== 'free') total += count
    }
    for (const [displayId, tree] of this.trees) {
      if (!this.managedCountByDisplay.has(displayId) && this.getEffectiveMode(displayId) !== 'free') {
        total += tree.size()
      }
    }
    this.managedCount = total
  }

  private clearMaximizedForHwnd(hwnd: string): void {
    for (const [displayId, maximized] of this.maximizedByDisplay) {
      if (maximized === hwnd) {
        this.maximizedByDisplay.set(displayId, null)
      }
    }
  }

  private resolveEventDisplayId(hwnd: string): string {
    const inTree = this.findDisplayForHwnd(hwnd)
    if (inTree) return inTree
    if (this.hasDisplayTopology()) {
      const win = this.deps.listWindows().find((w) => w.hwnd === hwnd)
      if (win?.displayId) return win.displayId
    }
    return this.getPrimaryDisplayId()
  }

  private isDisplayShowDesktopFrozen(displayId: string): boolean {
    if (!this.showDesktopSuspended) return false
    return this.showDesktopDisplayId === null || this.showDesktopDisplayId === displayId
  }

  private getVisibleManagedForShowDesktop(): OsWindowInfo[] {
    return this.deps.listWindows().filter((w) => {
      if (
        w.windowRole !== 'managed' ||
        w.isMinimized ||
        w.isSuperagent ||
        this.floatingOverrides.has(w.hwnd) ||
        this.uipiRejected.has(w.hwnd)
      ) {
        return false
      }
      if (this.showDesktopDisplayId) {
        const did = w.displayId ?? this.findDisplayForHwnd(w.hwnd) ?? this.getPrimaryDisplayId()
        if (did !== this.showDesktopDisplayId) return false
      }
      return true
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

  private clearRelayoutTimer(): void {
    if (this.relayoutTimer) {
      clearTimeout(this.relayoutTimer)
      this.relayoutTimer = null
    }
  }

  private clearRestoreSettleTimer(): void {
    if (this.restoreSettleTimer) {
      clearTimeout(this.restoreSettleTimer)
      this.restoreSettleTimer = null
    }
  }

  private clearShowDesktopSuspension(): void {
    this.showDesktopSuspended = false
    this.showDesktopDisplayId = null
    this.showDesktopMinimizedHwnds.clear()
    this.showDesktopStartedAt = 0
  }

  private resetShowDesktopState(): void {
    this.clearShowDesktopSuspension()
    this.pendingRestoreHwnds.clear()
    this.restoreStartedAt = 0
    this.restoreDeadline = 0
    this.clearRestoreSettleTimer()
  }

  private isStillMinimizingForShowDesktop(managed: OsWindowInfo[]): boolean {
    if (!this.showDesktopSuspended) return false
    if (managed.length === 0) return true
    if (Date.now() - this.showDesktopStartedAt < 2000) {
      return managed.every((w) => this.showDesktopMinimizedHwnds.has(w.hwnd))
    }
    return false
  }

  private scheduleRestoreSettleCheck(delayMs: number): void {
    this.clearRestoreSettleTimer()
    this.restoreSettleTimer = setTimeout(() => {
      this.restoreSettleTimer = null
      this.checkPendingRestores('show-desktop-restore')
    }, delayMs)
  }

  private checkPendingRestores(reason: string): void {
    if (this.pendingRestoreHwnds.size === 0) return
    if (!this.hasActiveLayout()) {
      this.pendingRestoreHwnds.clear()
      this.restoreStartedAt = 0
      this.restoreDeadline = 0
      this.clearRestoreSettleTimer()
      return
    }
    const all = this.deps.listWindows()
    const byHwnd = new Map<string, OsWindowInfo>()
    for (const w of all) {
      byHwnd.set(w.hwnd, w)
    }
    for (const h of Array.from(this.pendingRestoreHwnds)) {
      const win = byHwnd.get(h)
      if (!win || !win.isMinimized) {
        this.pendingRestoreHwnds.delete(h)
      }
    }
    if (this.pendingRestoreHwnds.size === 0 || Date.now() >= this.restoreDeadline) {
      const timedOut = this.pendingRestoreHwnds.size > 0
      this.pendingRestoreHwnds.clear()
      this.restoreStartedAt = 0
      this.restoreDeadline = 0
      this.clearRestoreSettleTimer()
      this.relayout(timedOut ? `${reason}-timeout` : reason)
      return
    }
    this.scheduleRestoreSettleCheck(80)
  }

  dispose(): void {
    this.clearRelayoutTimer()
    if (this.dockRestoreTimer) {
      clearTimeout(this.dockRestoreTimer)
      this.dockRestoreTimer = null
    }
    this.resetShowDesktopState()
  }

  suppressEventsFor(ms: number): void {
    this.suppressUntil = Math.max(this.suppressUntil, Date.now() + ms)
    this.clearRelayoutTimer()
  }

  private resolveFocusedDisplayId(): string | null {
    if (this.focusedHwnd) {
      const d = this.findDisplayForHwnd(this.focusedHwnd)
      if (d) return d
    }
    const fg = this.deps
      .listWindows()
      .find((w) => w.isForeground && !w.isSuperagent && w.windowRole === 'managed')
    if (fg) return fg.displayId ?? this.findDisplayForHwnd(fg.hwnd) ?? null
    return null
  }

  beginShowDesktop(
    minimizedHwnds: readonly string[] = [],
    options?: { scope?: ShowDesktopScope; displayId?: string }
  ): void {
    this.clearRelayoutTimer()
    this.clearRestoreSettleTimer()
    this.pendingRestoreHwnds.clear()
    this.restoreStartedAt = 0
    this.restoreDeadline = 0
    const scope: ShowDesktopScope = options?.scope ?? 'all'
    const freezeDisplayId =
      scope === 'active-monitor'
        ? (options?.displayId ?? this.resolveFocusedDisplayId() ?? this.getPrimaryDisplayId())
        : null
    if (minimizedHwnds.length > 0) {
      if (this.showDesktopSuspended) {
        for (const h of minimizedHwnds) {
          this.showDesktopMinimizedHwnds.add(h)
        }
      } else {
        this.showDesktopSuspended = true
        this.showDesktopMinimizedHwnds = new Set(minimizedHwnds)
      }
      this.showDesktopDisplayId = freezeDisplayId
      this.showDesktopStartedAt = Date.now()
    }
    this.suppressEventsFor(600)
  }

  endShowDesktop(restoredHwnds: readonly string[] = []): void {
    this.clearRelayoutTimer()
    this.clearRestoreSettleTimer()
    this.clearShowDesktopSuspension()

    const toAwait = new Set<string>()
    for (const h of restoredHwnds) {
      if (this.floatingOverrides.has(h) || this.uipiRejected.has(h)) continue
      const displayId = this.resolveEventDisplayId(h)
      const mode = this.getEffectiveMode(displayId)
      const tree = this.trees.get(displayId)
      if (mode !== 'tiling' || tree?.has(h) || (tree?.size() ?? 0) === 0) {
        toAwait.add(h)
      }
    }

    if (this.hasActiveLayout() && toAwait.size > 0) {
      this.pendingRestoreHwnds = toAwait
      const now = Date.now()
      this.restoreStartedAt = now
      this.restoreDeadline = now + 2500
      this.suppressEventsFor(250)
      this.scheduleRestoreSettleCheck(80)
    } else {
      this.pendingRestoreHwnds.clear()
      this.restoreStartedAt = 0
      this.restoreDeadline = 0
      this.suppressEventsFor(600)
    }
  }

  getMode(): LayoutMode | string {
    return this.mode
  }

  isFloatingOverride(hwnd: string): boolean {
    return this.floatingOverrides.has(hwnd)
  }

  getTreeSnapshot(displayId?: string): DwindleSnapshot {
    const id = displayId ?? this.getPrimaryDisplayId()
    return this.getOrCreateTree(id).toSnapshot()
  }

  getState(): WindowManagerState {
    const focusedDisplayId = this.focusedHwnd ? this.findDisplayForHwnd(this.focusedHwnd) : null
    const stateDisplayId = focusedDisplayId ?? this.getPrimaryDisplayId()
    const stateTree = this.getOrCreateTree(stateDisplayId)
    const cfg = stateTree.getConfig()
    let maximizedHwnd: string | null = null
    if (focusedDisplayId) {
      maximizedHwnd = this.maximizedByDisplay.get(focusedDisplayId) ?? null
    }
    if (!maximizedHwnd) {
      for (const value of this.maximizedByDisplay.values()) {
        if (value) {
          maximizedHwnd = value
          break
        }
      }
    }
    return {
      mode: this.mode as LayoutMode,
      enabled: this.mode !== 'free',
      managedCount: this.managedCount,
      floatingHwnds: Array.from(this.floatingOverrides),
      lastAction: this.lastAction || undefined,
      algorithm: this.mode === 'tiling' ? 'dwindle' : this.mode,
      focusedHwnd: this.focusedHwnd ?? undefined,
      maximizedHwnd: maximizedHwnd ?? undefined,
      preselectAxis: stateTree.getPreselect(),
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
    this.clearRelayoutTimer()
    this.resetShowDesktopState()
    const nextMode = this.hasStrategy(mode) ? mode : 'free'
    this.mode = nextMode
    this.maximizedByDisplay.clear()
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
      const displayId = this.findDisplayForHwnd(hwnd)
      if (displayId) {
        this.trees.get(displayId)?.remove(hwnd)
      }
      this.clearMaximizedForHwnd(hwnd)
      this.lastAction = `float:${hwnd}`
    }
    if (this.hasActiveLayout()) {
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

  private getOrderedTreeDisplayIds(): string[] {
    const primary = this.getPrimaryDisplayId()
    const ids: string[] = []
    if (this.trees.has(primary)) ids.push(primary)
    for (const id of this.trees.keys()) {
      if (id !== primary) ids.push(id)
    }
    return ids
  }

  private resolveActiveHwnd(requireInTree = true): string | null {
    if (this.focusedHwnd && (!requireInTree || this.findDisplayForHwnd(this.focusedHwnd) !== null)) {
      return this.focusedHwnd
    }
    const all = this.deps.listWindows()
    const fg = all.find((w) => w.isForeground && !w.isSuperagent && w.windowRole === 'managed')
    if (fg && (!requireInTree || this.findDisplayForHwnd(fg.hwnd) !== null)) {
      this.focusedHwnd = fg.hwnd
      const d = this.findDisplayForHwnd(fg.hwnd)
      if (d) this.lastFocusedByDisplay.set(d, fg.hwnd)
      return fg.hwnd
    }
    if (requireInTree) {
      for (const id of this.getOrderedTreeDisplayIds()) {
        const order = this.trees.get(id)?.getLeafOrder() ?? []
        if (order.length > 0) return order[0]
      }
      return null
    }
    if (fg?.hwnd) return fg.hwnd
    for (const id of this.getOrderedTreeDisplayIds()) {
      const order = this.trees.get(id)?.getLeafOrder() ?? []
      if (order.length > 0) return order[0]
    }
    return null
  }

  private computeFloatingMaximizeRect(area: SimpleRect, displayId?: string): SimpleRect {
    const cfg = this.getOrCreateTree(displayId ?? this.getPrimaryDisplayId()).getConfig()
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

  private applyDwindleTree(
    reason: string,
    displayId: string,
    skipHwnds?: ReadonlySet<string>,
    emit = true
  ): WindowManagerState {
    const area = this.deps.getWorkArea(displayId)
    const tree = this.getOrCreateTree(displayId)
    const leafOrder = tree.getLeafOrder()
    this.lastAction = reason
    if (leafOrder.length === 0) {
      this.maximizedByDisplay.set(displayId, null)
      this.managedCountByDisplay.set(displayId, 0)
      this.recomputeManagedCount()
      if (emit) this.deps.emitState(this.getState())
      return this.getState()
    }
    let maximized = this.maximizedByDisplay.get(displayId) ?? null
    if (maximized && !tree.has(maximized)) {
      maximized = null
      this.maximizedByDisplay.set(displayId, null)
    }
    const rectMap = tree.computeRects(area)
    const floatRect = maximized ? this.computeFloatingMaximizeRect(area, displayId) : null
    const placements = leafOrder
      .filter((id) => !skipHwnds?.has(id))
      .map((id) => ({
        hwnd: id,
        rect: id === maximized && floatRect ? floatRect : rectMap[id],
      }))
      .filter((p): p is { hwnd: string; rect: SimpleRect } => Boolean(p.rect))

    if (placements.length > 0) {
      this.suppressUntil = Date.now() + 250
      const result = this.deps.applyBatch(placements)
      for (const badHwnd of result.failed) {
        this.uipiRejected.add(badHwnd)
        tree.remove(badHwnd)
        if (maximized === badHwnd) {
          maximized = null
          this.maximizedByDisplay.set(displayId, null)
        }
      }
    }
    this.managedCountByDisplay.set(displayId, tree.size())
    this.recomputeManagedCount()
    if (emit) this.deps.emitState(this.getState())
    return this.getState()
  }

  private pickEntryLeaf(displayId: string, dir: HyprDirection, srcRect?: SimpleRect): string | null {
    const tree = this.trees.get(displayId)
    if (!tree) return null
    const leaves = tree.getLeafOrder()
    if (leaves.length === 0) return null
    const rects = tree.computeRects(this.deps.getWorkArea(displayId))
    const srcCx = srcRect ? srcRect.x + srcRect.w / 2 : null
    const srcCy = srcRect ? srcRect.y + srcRect.h / 2 : null
    let best: string | null = null
    let bestPrimary = Number.POSITIVE_INFINITY
    let bestSecondary = Number.POSITIVE_INFINITY
    for (const hwnd of leaves) {
      const r = rects[hwnd]
      if (!r) continue
      let primary: number
      let secondary: number
      if (dir === 'r') {
        primary = r.x
        secondary = srcCy !== null ? Math.abs(r.y + r.h / 2 - srcCy) : 0
      } else if (dir === 'l') {
        primary = -(r.x + r.w)
        secondary = srcCy !== null ? Math.abs(r.y + r.h / 2 - srcCy) : 0
      } else if (dir === 'd') {
        primary = r.y
        secondary = srcCx !== null ? Math.abs(r.x + r.w / 2 - srcCx) : 0
      } else {
        primary = -(r.y + r.h)
        secondary = srcCx !== null ? Math.abs(r.x + r.w / 2 - srcCx) : 0
      }
      if (
        best === null ||
        primary < bestPrimary - 1 ||
        (Math.abs(primary - bestPrimary) <= 1 && secondary < bestSecondary)
      ) {
        best = hwnd
        bestPrimary = primary
        bestSecondary = secondary
      }
    }
    if (best) return best
    const last = this.lastFocusedByDisplay.get(displayId)
    if (last && leaves.includes(last)) return last
    return leaves[0]
  }

  moveFocus(dir: HyprDirection): string | null {
    const active = this.resolveActiveHwnd(true)
    if (!active) return null
    const activeDisplayId = this.findDisplayForHwnd(active) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(activeDisplayId) !== 'tiling') return null
    const srcTree = this.getOrCreateTree(activeDisplayId)
    const srcArea = this.deps.getWorkArea(activeDisplayId)
    let neighbor = srcTree.findNeighbor(active, dir, srcArea)
    let neighborDisplayId = activeDisplayId
    if (!neighbor) {
      const managed = this.getManagedDisplaysSafe()
      if (managed.length > 1) {
        const adj = findAdjacentDisplay(managed, activeDisplayId, dir)
        if (adj && this.getEffectiveMode(adj.id) === 'tiling') {
          const adjTree = this.trees.get(adj.id)
          if (adjTree && adjTree.size() > 0) {
            const srcRect = srcTree.computeRects(srcArea)[active]
            const picked = this.pickEntryLeaf(adj.id, dir, srcRect)
            if (picked) {
              neighbor = picked
              neighborDisplayId = adj.id
            }
          }
        }
      }
    }
    if (!neighbor) return null

    const srcMax = this.maximizedByDisplay.get(activeDisplayId)
    if (srcMax && srcMax !== neighbor) {
      this.maximizedByDisplay.set(activeDisplayId, null)
      this.applyDwindleTree('focus-unmaximize', activeDisplayId, undefined, false)
    }
    if (neighborDisplayId !== activeDisplayId) {
      const dstMax = this.maximizedByDisplay.get(neighborDisplayId)
      if (dstMax && dstMax !== neighbor) {
        this.maximizedByDisplay.set(neighborDisplayId, null)
        this.applyDwindleTree('focus-unmaximize', neighborDisplayId, undefined, false)
      }
    }
    this.focusedHwnd = neighbor
    this.lastFocusedByDisplay.set(neighborDisplayId, neighbor)
    if (neighborDisplayId !== activeDisplayId) {
      this.lastFocusedByDisplay.set(activeDisplayId, active)
    }
    this.lastAction = `focus:${dir}`
    this.deps.focusWindow?.(neighbor)
    this.deps.emitState(this.getState())
    return neighbor
  }

  swapWindow(dir: HyprDirection): boolean {
    const active = this.resolveActiveHwnd(true)
    if (!active) return false
    const srcDisplayId = this.findDisplayForHwnd(active) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(srcDisplayId) !== 'tiling') return false
    const srcTree = this.getOrCreateTree(srcDisplayId)
    const swapped = srcTree.swapInDirection(active, dir, this.deps.getWorkArea(srcDisplayId))
    if (swapped) {
      if (this.maximizedByDisplay.get(srcDisplayId)) {
        this.maximizedByDisplay.set(srcDisplayId, null)
      }
      this.focusedHwnd = active
      this.lastFocusedByDisplay.set(srcDisplayId, active)
      this.applyDwindleTree(`swap:${dir}`, srcDisplayId)
      return true
    }
    if (this.hasDisplayTopology()) {
      const tilingDisplays = this.getManagedDisplaysSafe().filter(
        (d) => this.getEffectiveMode(d.id) === 'tiling'
      )
      if (tilingDisplays.length > 1) {
        const adj = findAdjacentDisplay(tilingDisplays, srcDisplayId, dir)
        if (adj) return this.moveWindowToDisplay(active, adj.id)
      }
    }
    return false
  }

  moveWindowToDisplay(hwnd: string, targetDisplayId: string): boolean {
    if (!hwnd || !targetDisplayId) return false
    const srcDisplayId = this.findDisplayForHwnd(hwnd)
    if (!srcDisplayId || srcDisplayId === targetDisplayId) return false
    if (this.hasDisplayTopology() && !this.getManagedDisplayIds().includes(targetDisplayId)) {
      return false
    }
    const srcTree = this.trees.get(srcDisplayId)
    if (!srcTree || !srcTree.has(hwnd)) return false
    const targetTree = this.getOrCreateTree(targetDisplayId)
    if (targetTree.has(hwnd)) return false
    const targetArea = this.deps.getWorkArea(targetDisplayId)
    const lastTarget = this.lastFocusedByDisplay.get(targetDisplayId)
    const targetFocus = lastTarget && targetTree.has(lastTarget) ? lastTarget : null
    if (!targetTree.insert(hwnd, targetFocus, targetArea)) return false
    if (!srcTree.remove(hwnd)) {
      targetTree.remove(hwnd)
      return false
    }
    if (this.maximizedByDisplay.get(srcDisplayId) === hwnd) {
      this.maximizedByDisplay.set(srcDisplayId, null)
    }
    const srcLast = this.lastFocusedByDisplay.get(srcDisplayId)
    if (srcLast === hwnd) {
      this.lastFocusedByDisplay.set(srcDisplayId, srcTree.getLeafOrder()[0] ?? null)
    }
    this.focusedHwnd = hwnd
    this.lastFocusedByDisplay.set(targetDisplayId, hwnd)
    const reason = `move-display:${targetDisplayId}`
    this.applyDwindleTree(reason, srcDisplayId, undefined, false)
    this.applyDwindleTree(reason, targetDisplayId)
    if (this.needsCrossDpiCompensation(srcDisplayId, targetDisplayId)) {
      const rect = this.computeRenderedRectForHwnd(hwnd, targetDisplayId)
      if (rect) {
        this.suppressUntil = Date.now() + 250
        const res = this.deps.applyBatch([{ hwnd, rect }])
        for (const bad of res.failed) {
          this.uipiRejected.add(bad)
        }
      }
    }
    this.focusedHwnd = hwnd
    this.deps.focusWindow?.(hwnd)
    return true
  }

  private needsCrossDpiCompensation(fromDisplayId: string, toDisplayId: string): boolean {
    const from = this.getDisplayById(fromDisplayId)
    const to = this.getDisplayById(toDisplayId)
    if (!from || !to) return false
    const fromSf = from.scaleFactor > 0 && Number.isFinite(from.scaleFactor) ? from.scaleFactor : 1
    const toSf = to.scaleFactor > 0 && Number.isFinite(to.scaleFactor) ? to.scaleFactor : 1
    return Math.abs(fromSf - toSf) > 1e-3
  }

  private computeRenderedRectForHwnd(hwnd: string, displayId: string): SimpleRect | null {
    const tree = this.trees.get(displayId)
    if (!tree || !tree.has(hwnd)) return null
    const area = this.deps.getWorkArea(displayId)
    if (this.maximizedByDisplay.get(displayId) === hwnd) {
      return this.computeFloatingMaximizeRect(area, displayId)
    }
    const rectMap = tree.computeRects(area)
    return rectMap[hwnd] ?? null
  }

  toggleSplit(hwnd?: string): boolean {
    const target = hwnd ?? this.resolveActiveHwnd(true)
    if (!target) return false
    const displayId = this.findDisplayForHwnd(target) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(displayId) !== 'tiling') return false
    const tree = this.getOrCreateTree(displayId)
    if (!tree.toggleSplit(target)) return false
    if (this.maximizedByDisplay.get(displayId)) {
      this.maximizedByDisplay.set(displayId, null)
    }
    this.applyDwindleTree(`togglesplit:${target}`, displayId)
    return true
  }

  resizeActive(delta: number, hwnd?: string): boolean {
    const target = hwnd ?? this.resolveActiveHwnd(true)
    if (!target) return false
    const displayId = this.findDisplayForHwnd(target) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(displayId) !== 'tiling') return false
    const tree = this.getOrCreateTree(displayId)
    if (!tree.resizeSplit(target, delta)) return false
    if (this.maximizedByDisplay.get(displayId)) {
      this.maximizedByDisplay.set(displayId, null)
    }
    this.applyDwindleTree(`resize:${delta >= 0 ? '+' : ''}${delta.toFixed(2)}`, displayId)
    return true
  }

  minimizeActive(): boolean {
    const active = this.resolveActiveHwnd(true)
    if (!active) return false
    const displayId = this.findDisplayForHwnd(active) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(displayId) !== 'tiling') return false
    const tree = this.getOrCreateTree(displayId)
    const area = this.deps.getWorkArea(displayId)
    const nativelyMaximized = Boolean(this.deps.isWindowMaximized?.(active))
    if (this.maximizedByDisplay.get(displayId) === active || nativelyMaximized) {
      if (nativelyMaximized) {
        this.deps.restoreWindow?.(active)
      }
      this.maximizedByDisplay.set(displayId, null)
      this.focusedHwnd = active
      this.lastFocusedByDisplay.set(displayId, active)
      this.applyDwindleTree('unmaximize-from-minimize', displayId)
      this.deps.focusWindow?.(active)
      return true
    }
    const nextFocus =
      tree.findNeighbor(active, 'r', area) ??
      tree.findNeighbor(active, 'l', area) ??
      tree.findNeighbor(active, 'd', area) ??
      tree.findNeighbor(active, 'u', area) ??
      tree.getLeafOrder().find((id) => id !== active) ??
      null
    tree.remove(active)
    this.deps.minimizeWindow?.(active)
    this.focusedHwnd = nextFocus
    this.lastFocusedByDisplay.set(displayId, nextFocus)
    this.applyDwindleTree('minimize', displayId)
    if (nextFocus) {
      this.deps.focusWindow?.(nextFocus)
    }
    return true
  }

  toggleMaximizeActive(): boolean {
    const active = this.resolveActiveHwnd(true)
    if (!active) return false
    const displayId = this.findDisplayForHwnd(active) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(displayId) !== 'tiling') return false
    if (this.maximizedByDisplay.get(displayId) === active) {
      this.maximizedByDisplay.set(displayId, null)
      this.focusedHwnd = active
      this.lastFocusedByDisplay.set(displayId, active)
      this.applyDwindleTree('unmaximize', displayId)
      this.deps.focusWindow?.(active)
      return true
    }
    this.maximizedByDisplay.set(displayId, active)
    this.focusedHwnd = active
    this.lastFocusedByDisplay.set(displayId, active)
    this.applyDwindleTree('maximize', displayId)
    this.deps.focusWindow?.(active)
    return true
  }

  /**
   * Focuses a window from the Launchpad Dock (or any caller).
   * If the window was minimized, restores it and (in tiling mode) immediately inserts it
   * back into the display's Dwindle tree with a settle relayout pass.
   */
  activateWindow(
    hwnd: string,
    opts?: { joinTiling?: boolean; targetDisplayId?: string }
  ): boolean {
    const win = this.deps.listWindows().find((w) => w.hwnd === hwnd)
    const wasMinimized = Boolean(win?.isMinimized)
    const displayId =
      win?.displayId ??
      this.findDisplayForHwnd(hwnd) ??
      opts?.targetDisplayId ??
      this.getPrimaryDisplayId()

    if (this.showDesktopSuspended) {
      this.clearShowDesktopSuspension()
    }

    const prevFocused = this.lastFocusedByDisplay.get(displayId) ?? this.focusedHwnd
    this.focusedHwnd = hwnd
    this.lastFocusedByDisplay.set(displayId, hwnd)
    this.deps.focusWindow?.(hwnd)

    const effectiveMode = this.getEffectiveMode(displayId)
    if (wasMinimized && opts?.joinTiling !== false && win?.windowRole !== 'ignored') {
      this.clearMaximizedForHwnd(hwnd)
      if (effectiveMode === 'tiling' && !this.floatingOverrides.has(hwnd)) {
        const tree = this.getOrCreateTree(displayId)
        if (!tree.has(hwnd)) {
          const anchor = prevFocused && prevFocused !== hwnd && tree.has(prevFocused) ? prevFocused : null
          tree.insert(hwnd, anchor, this.deps.getWorkArea(displayId))
        }
        this.lastAction = 'dock-restore'
        this.relayout('dock-restore')
        if (this.dockRestoreTimer) clearTimeout(this.dockRestoreTimer)
        this.dockRestoreTimer = setTimeout(() => {
          this.dockRestoreTimer = null
          if (this.getEffectiveMode(displayId) !== 'tiling') return
          this.relayout('dock-restore-settle')
          this.deps.focusWindow?.(hwnd)
        }, 140)
        return true
      }
    }

    this.lastAction = 'activate'
    if (effectiveMode === 'tiling') {
      this.deps.emitState(this.getState())
    }
    return true
  }

  preselectSplit(axis: SplitAxis | null): WindowManagerState {
    const displayId =
      (this.focusedHwnd ? this.findDisplayForHwnd(this.focusedHwnd) : null) ?? this.getPrimaryDisplayId()
    this.getOrCreateTree(displayId).setPreselect(axis)
    this.lastAction = `preselect:${axis ?? 'auto'}`
    this.deps.emitState(this.getState())
    return this.getState()
  }

  updateDwindleConfig(partial: Partial<DwindleConfig>): WindowManagerState {
    this.dwindleConfig = { ...this.dwindleConfig, ...partial }
    for (const tree of this.trees.values()) {
      tree.updateConfig(partial)
    }
    this.lastAction = 'dwindle:config'
    const anyTiling = this.hasDisplayTopology()
      ? this.getManagedDisplayIds().some((id) => this.getEffectiveMode(id) === 'tiling')
      : this.mode === 'tiling'
    if (anyTiling) {
      return this.relayout('dwindle:config')
    }
    this.deps.emitState(this.getState())
    return this.getState()
  }

  relayout(reason = 'manual'): WindowManagerState {
    const topology = this.hasDisplayTopology()
    if (!topology && this.mode === 'free') {
      this.managedCount = 0
      this.managedCountByDisplay.clear()
      this.lastAction = reason
      this.deps.emitState(this.getState())
      return this.getState()
    }

    const managedDisplayIds = this.getManagedDisplayIds()
    const managedIdSet = new Set(managedDisplayIds)
    const primaryId = this.getPrimaryDisplayId()
    const all = this.deps.listWindows()
    const candidates = all.filter(
      (w) =>
        w.windowRole === 'managed' &&
        !w.isMinimized &&
        !w.isSuperagent &&
        !this.floatingOverrides.has(w.hwnd) &&
        !this.uipiRejected.has(w.hwnd)
    )
    const grouped = new Map<string, OsWindowInfo[]>()
    for (const id of managedDisplayIds) grouped.set(id, [])
    for (const w of candidates) {
      const displayId = topology ? (w.displayId ?? primaryId) : primaryId
      if (topology && !managedIdSet.has(displayId)) continue
      let list = grouped.get(displayId)
      if (!list) {
        list = []
        grouped.set(displayId, list)
      }
      list.push(w)
    }

    const explicit =
      reason === 'manual' ||
      reason.startsWith('mode-change:') ||
      reason === 'exit-panic' ||
      reason === 'reboot'
    if (this.showDesktopSuspended && explicit) {
      this.clearShowDesktopSuspension()
    }

    const skippedDisplays = new Set<string>()
    if (this.showDesktopSuspended) {
      if (this.showDesktopDisplayId === null) {
        const allManagedForSuspend = managedDisplayIds.flatMap((id) => grouped.get(id) ?? [])
        if (this.isStillMinimizingForShowDesktop(allManagedForSuspend)) {
          this.lastAction = reason
          this.deps.emitState(this.getState())
          return this.getState()
        }
        this.clearShowDesktopSuspension()
      } else {
        const target = this.showDesktopDisplayId
        const targetManaged = grouped.get(target) ?? []
        if (this.isStillMinimizingForShowDesktop(targetManaged)) {
          skippedDisplays.add(target)
        } else {
          this.clearShowDesktopSuspension()
        }
      }
    }

    const activeDisplayIds = managedDisplayIds.filter((id) => !skippedDisplays.has(id))
    if (managedDisplayIds.length > 0 && activeDisplayIds.length === 0) {
      this.lastAction = reason
      this.deps.emitState(this.getState())
      return this.getState()
    }

    const stillRestoring = new Set<string>()
    if (this.pendingRestoreHwnds.size > 0 && Date.now() < this.restoreDeadline) {
      for (const w of all) {
        if (w.isMinimized && this.pendingRestoreHwnds.has(w.hwnd)) {
          const disp = this.findDisplayForHwnd(w.hwnd)
          if (disp && !skippedDisplays.has(disp) && this.trees.get(disp)?.has(w.hwnd)) {
            stillRestoring.add(w.hwnd)
          }
        }
      }
    }

    const managedSet = new Set<string>()
    const activeCandidates: OsWindowInfo[] = []
    for (const id of activeDisplayIds) {
      for (const w of grouped.get(id) ?? []) {
        managedSet.add(w.hwnd)
        activeCandidates.push(w)
      }
    }
    const fgManaged = activeCandidates.find((w) => w.isForeground)
    if (fgManaged) {
      this.focusedHwnd = fgManaged.hwnd
      const d =
        this.findDisplayForHwnd(fgManaged.hwnd) ??
        (topology ? (fgManaged.displayId ?? primaryId) : primaryId)
      if (d) this.lastFocusedByDisplay.set(d, fgManaged.hwnd)
    } else if (
      this.focusedHwnd &&
      !managedSet.has(this.focusedHwnd) &&
      !stillRestoring.has(this.focusedHwnd)
    ) {
      const fdisp = this.findDisplayForHwnd(this.focusedHwnd)
      if (!fdisp || !skippedDisplays.has(fdisp)) {
        this.focusedHwnd = null
      }
    }

    const focusedDisplayForSync = this.focusedHwnd
      ? this.findDisplayForHwnd(this.focusedHwnd)
      : null

    for (const displayId of activeDisplayIds) {
      const mode = this.getEffectiveMode(displayId)
      if (mode === 'free') {
        this.managedCountByDisplay.delete(displayId)
        continue
      }
      const displayManaged = grouped.get(displayId) ?? []
      const tree = this.getOrCreateTree(displayId)
      const area = this.deps.getWorkArea(displayId)
      if (mode === 'tiling') {
        const displayStillRestoring = new Set<string>()
        for (const h of stillRestoring) {
          if (this.findDisplayForHwnd(h) === displayId) displayStillRestoring.add(h)
        }
        const displayFocus =
          focusedDisplayForSync === displayId
            ? this.focusedHwnd
            : (this.lastFocusedByDisplay.get(displayId) ?? null)
        tree.syncWindows(
          [...displayManaged.map((w) => w.hwnd), ...Array.from(displayStillRestoring)],
          displayFocus,
          area
        )
        this.applyDwindleTree(
          reason,
          displayId,
          displayStillRestoring.size > 0 ? displayStillRestoring : undefined,
          false
        )
        continue
      }

      const ids = displayManaged.map((w) => w.hwnd)
      this.managedCountByDisplay.set(displayId, ids.length)
      if (ids.length === 0) continue
      const cfg = tree.getConfig()
      const strategy = this.strategies.get(mode)
      const rectMap = strategy
        ? strategy.computeRects(ids, area, { gapsIn: cfg.gapsIn, gapsOut: cfg.gapsOut })
        : computeMonocleRects(ids, area, cfg.gapsIn)
      const placements = ids
        .filter((id) => Boolean(rectMap[id]))
        .map((id) => ({ hwnd: id, rect: rectMap[id] }))
      this.suppressUntil = Date.now() + 250
      const result = this.deps.applyBatch(placements)
      for (const badHwnd of result.failed) {
        this.uipiRejected.add(badHwnd)
      }
    }

    this.recomputeManagedCount()
    this.lastAction = reason
    this.deps.emitState(this.getState())
    return this.getState()
  }

  private scheduleRelayout(reason: string): void {
    if (!this.hasActiveLayout()) return
    if (this.pendingRestoreHwnds.size > 0 && Date.now() < this.restoreDeadline) return
    if (Date.now() < this.suppressUntil) return
    this.clearRelayoutTimer()
    this.relayoutTimer = setTimeout(() => {
      this.relayoutTimer = null
      this.relayout(reason)
    }, 180)
  }

  private clearSnapPreview(): void {
    if (!this.snapState.active) return
    const prevDisplayId = this.snapState.displayId
    this.snapState = {
      active: false,
      zones: [],
      hoveredIndex: -1,
      ...(prevDisplayId ? { displayId: prevDisplayId } : {}),
    }
    this.deps.emitSnapPreview(this.getSnapPreview())
  }

  handleWinEvent(ev: AltTabHookEvent): void {
    if (ev.type === 'win-foreground') {
      const desktopHwnd = this.deps.getDesktopHwnd()
      const desktopHwnds = this.deps.getDesktopHwnds?.() ?? []
      let isDesktop = Boolean(desktopHwnd && ev.hwnd === desktopHwnd)
      let desktopDisplayId: string | undefined
      if (!isDesktop && desktopHwnds.includes(ev.hwnd)) {
        isDesktop = true
        const idx = desktopHwnds.indexOf(ev.hwnd)
        const managedIds = this.getManagedDisplayIds()
        if (idx >= 0 && managedIds.length === desktopHwnds.length) {
          desktopDisplayId = managedIds[idx]
        }
      }
      if (isDesktop) {
        this.deps.pinDesktopToBottom(desktopDisplayId)
        return
      }
      // Track focused leaf without relayouting — zero MRU window jumping!
      const displayId = this.findDisplayForHwnd(ev.hwnd)
      if (displayId) {
        this.focusedHwnd = ev.hwnd
        this.lastFocusedByDisplay.set(displayId, ev.hwnd)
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
      const eventDisplayId = this.resolveEventDisplayId(ev.hwnd)
      const eventMode = this.getEffectiveMode(eventDisplayId)
      const eventFrozen = this.isDisplayShowDesktopFrozen(eventDisplayId)

      if (ev.type === 'win-destroy') {
        this.floatingOverrides.delete(ev.hwnd)
        this.uipiRejected.delete(ev.hwnd)
        this.showDesktopMinimizedHwnds.delete(ev.hwnd)
        const wasPendingRestore = this.pendingRestoreHwnds.delete(ev.hwnd)
        const ownerDisplayId = this.findDisplayForHwnd(ev.hwnd)
        const removedFromTree = ownerDisplayId
          ? (this.trees.get(ownerDisplayId)?.remove(ev.hwnd) ?? false)
          : false
        if (this.focusedHwnd === ev.hwnd) {
          this.focusedHwnd = null
        }
        this.clearMaximizedForHwnd(ev.hwnd)
        if (ownerDisplayId && this.lastFocusedByDisplay.get(ownerDisplayId) === ev.hwnd) {
          this.lastFocusedByDisplay.set(
            ownerDisplayId,
            this.trees.get(ownerDisplayId)?.getLeafOrder()[0] ?? null
          )
        }
        if (eventFrozen) {
          return
        }
        if (wasPendingRestore) {
          if (this.pendingRestoreHwnds.size === 0) {
            this.restoreStartedAt = 0
            this.restoreDeadline = 0
            this.clearRestoreSettleTimer()
            this.relayout('show-desktop-restore')
          } else {
            this.checkPendingRestores('show-desktop-restore')
          }
          return
        }
        if (eventMode === 'tiling' && !removedFromTree) {
          return
        }
        this.scheduleRelayout(ev.type)
        return
      }

      if (this.showDesktopSuspended && eventFrozen) {
        if (ev.type === 'win-minimize' || ev.type === 'win-hide') {
          return
        }
        if (ev.type === 'win-restore') {
          if (Date.now() < this.suppressUntil) return
          const hasVisibleManaged = this.getVisibleManagedForShowDesktop().length > 0
          if (this.showDesktopMinimizedHwnds.has(ev.hwnd) || hasVisibleManaged) {
            this.clearShowDesktopSuspension()
            this.scheduleRelayout('win-restore')
          }
          return
        }
        if (ev.type === 'win-show') {
          if (Date.now() < this.suppressUntil) return
          const managed = this.getVisibleManagedForShowDesktop()
          if (!this.isStillMinimizingForShowDesktop(managed)) {
            this.clearShowDesktopSuspension()
            this.scheduleRelayout('win-show')
          }
          return
        }
      }

      if (this.pendingRestoreHwnds.size > 0) {
        if (ev.type === 'win-restore' && this.pendingRestoreHwnds.has(ev.hwnd)) {
          if (Date.now() - this.restoreStartedAt >= 80) {
            this.checkPendingRestores('show-desktop-restore')
          } else if (!this.restoreSettleTimer) {
            this.scheduleRestoreSettleCheck(80)
          }
          return
        }
        if (Date.now() < this.restoreDeadline) {
          return
        }
      }

      if (ev.type === 'win-minimize') {
        this.clearMaximizedForHwnd(ev.hwnd)
        if (eventMode === 'tiling' && !this.findDisplayForHwnd(ev.hwnd)) {
          return
        }
      } else if (ev.type === 'win-hide') {
        if (eventMode === 'tiling' && !this.findDisplayForHwnd(ev.hwnd)) {
          return
        }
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
      const allDisplays = this.getAllDisplays()
      const topology = this.hasDisplayTopology()
      let targetDisplayId: string
      if (allDisplays.length > 0) {
        targetDisplayId =
          findDisplayAtPointPx(allDisplays, ev.x, ev.y)?.id ?? this.getPrimaryDisplayId()
      } else {
        targetDisplayId = this.getPrimaryDisplayId()
      }
      const managedIds = this.getManagedDisplayIds()
      if (topology && !managedIds.includes(targetDisplayId)) {
        this.clearSnapPreview()
        return
      }
      const area = this.deps.getWorkArea(targetDisplayId)
      const sourceDisplayId =
        this.findDisplayForHwnd(ev.hwnd) ?? this.resolveEventDisplayId(ev.hwnd)
      const sourceTree = this.trees.get(sourceDisplayId)
      const sourceMode = this.getEffectiveMode(sourceDisplayId)
      const targetMode = this.getEffectiveMode(targetDisplayId)
      const draggedInSourceTree = Boolean(sourceTree?.has(ev.hwnd))
      const tiledDrag = sourceMode === 'tiling' && !ev.shift && draggedInSourceTree

      if (tiledDrag) {
        const zones: SnapZone[] = []
        if (targetDisplayId === sourceDisplayId) {
          const rects = sourceTree!.computeRects(area)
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
        } else {
          const targetTree = this.getOrCreateTree(targetDisplayId)
          const targetLeaves = targetTree.getLeafOrder()
          if (targetLeaves.length === 0) {
            zones.push({
              id: `move-display:${targetDisplayId}`,
              label: '移动到该屏幕',
              rect: area,
            })
          } else {
            const rects = targetTree.computeRects(area)
            for (const [otherHwnd, rect] of Object.entries(rects)) {
              const title = this.dragTitles.get(otherHwnd) ?? otherHwnd
              const shortTitle = title.length > 16 ? `${title.slice(0, 15)}…` : title
              zones.push({
                id: `swap:${otherHwnd}`,
                label: `交换: ${shortTitle}`,
                rect,
              })
            }
          }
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
          displayId: targetDisplayId,
        }
        this.deps.emitSnapPreview(this.getSnapPreview())
        return
      }

      const shouldShowZones =
        ev.shift || targetMode === 'grid' || targetMode === 'tiling'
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
        displayId: targetDisplayId,
      }
      this.deps.emitSnapPreview(this.getSnapPreview())
      return
    }

    if (ev.type === 'win-drag-end') {
      const targetHwnd = this.dragHwnd ?? ev.hwnd
      const wasActive = this.snapState.active
      const hovered = this.snapState.hoveredIndex
      const chosenZone = hovered >= 0 ? this.snapState.zones[hovered] : undefined
      const snapDisplayId = this.snapState.displayId
      this.dragHwnd = null
      this.dragTitle = undefined
      this.dragTitles.clear()
      this.clearSnapPreview()

      this.clearMaximizedForHwnd(targetHwnd)
      if (ev.hwnd !== targetHwnd) this.clearMaximizedForHwnd(ev.hwnd)

      const srcDisplayId = targetHwnd
        ? this.resolveEventDisplayId(targetHwnd)
        : this.getPrimaryDisplayId()
      const srcTree = this.trees.get(srcDisplayId)

      if (wasActive && chosenZone && targetHwnd && !this.uipiRejected.has(targetHwnd)) {
        if (chosenZone.id.startsWith('swap:')) {
          const otherHwnd = chosenZone.id.slice(5)
          const dstDisplayId = snapDisplayId ?? srcDisplayId
          if (dstDisplayId !== srcDisplayId) {
            const dstTree = this.trees.get(dstDisplayId)
            if (srcTree && dstTree && srcTree.has(targetHwnd) && dstTree.has(otherHwnd)) {
              const okSrc = srcTree.replaceLeaf(targetHwnd, otherHwnd)
              const okDst = dstTree.replaceLeaf(otherHwnd, targetHwnd)
              if (okSrc && okDst) {
                if (this.focusedHwnd === targetHwnd) {
                  this.lastFocusedByDisplay.set(dstDisplayId, targetHwnd)
                } else if (this.focusedHwnd === otherHwnd) {
                  this.lastFocusedByDisplay.set(srcDisplayId, otherHwnd)
                }
                this.applyDwindleTree('swap-drag', srcDisplayId, undefined, false)
                this.applyDwindleTree('swap-drag', dstDisplayId)
                if (this.needsCrossDpiCompensation(srcDisplayId, dstDisplayId)) {
                  const targetRect = this.computeRenderedRectForHwnd(targetHwnd, dstDisplayId)
                  const otherRect = this.computeRenderedRectForHwnd(otherHwnd, srcDisplayId)
                  const placements: Array<{ hwnd: string; rect: SimpleRect }> = []
                  if (targetRect) placements.push({ hwnd: targetHwnd, rect: targetRect })
                  if (otherRect) placements.push({ hwnd: otherHwnd, rect: otherRect })
                  if (placements.length > 0) {
                    this.suppressUntil = Date.now() + 250
                    const res = this.deps.applyBatch(placements)
                    for (const bad of res.failed) {
                      this.uipiRejected.add(bad)
                    }
                  }
                }
                return
              }
            }
          } else if (srcTree && srcTree.swapLeaves(targetHwnd, otherHwnd)) {
            this.applyDwindleTree('swap-drag', srcDisplayId)
            return
          }
        } else if (chosenZone.id.startsWith('move-display:')) {
          const dstId = chosenZone.id.slice('move-display:'.length)
          if (this.moveWindowToDisplay(targetHwnd, dstId)) return
        } else {
          this.suppressUntil = Date.now() + 250
          const res = this.deps.applyBatch([{ hwnd: targetHwnd, rect: chosenZone.rect }])
          for (const bad of res.failed) {
            this.uipiRejected.add(bad)
          }
          this.lastAction = `snap:${chosenZone.id}`
          this.deps.emitState(this.getState())
          return
        }
      }

      if (targetHwnd) {
        const allDisplays = this.getAllDisplays()
        if (allDisplays.length > 0) {
          const dropDisplayId = findDisplayAtPointPx(allDisplays, ev.x, ev.y)?.id ?? null
          const managedIds = this.getManagedDisplayIds()
          if (
            dropDisplayId &&
            dropDisplayId !== srcDisplayId &&
            (!this.hasDisplayTopology() || managedIds.includes(dropDisplayId)) &&
            this.getEffectiveMode(dropDisplayId) === 'tiling'
          ) {
            if (srcTree?.has(targetHwnd) && this.moveWindowToDisplay(targetHwnd, dropDisplayId)) {
              return
            }
          }
        }
      }

      // Dropping a tiled window without a swap/snap target cleanly re-snaps it back to its tile
      if (
        targetHwnd &&
        srcTree &&
        this.getEffectiveMode(srcDisplayId) === 'tiling' &&
        srcTree.has(targetHwnd)
      ) {
        this.applyDwindleTree('drag-restore', srcDisplayId)
      }
    }
  }

  handleDisplayRemoved(removedDisplayId: string): void {
    const tree = this.trees.get(removedDisplayId)
    if (tree && this.focusedHwnd && tree.has(this.focusedHwnd)) {
      this.focusedHwnd = null
    }
    this.trees.delete(removedDisplayId)
    this.maximizedByDisplay.delete(removedDisplayId)
    this.lastFocusedByDisplay.delete(removedDisplayId)
    this.managedCountByDisplay.delete(removedDisplayId)
    if (this.showDesktopDisplayId === removedDisplayId) {
      this.showDesktopDisplayId = null
    }
    this.recomputeManagedCount()
  }
}
