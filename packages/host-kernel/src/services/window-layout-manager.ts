import {
  DwindleTree,
  computeDeckLayoutPx,
  computeDeckUnparkPlan,
  computeGridWindowRects,
  computeGridZones,
  computeMonocleRects,
  findAdjacentDisplay,
  findDisplayAtPointPx,
  findSnapZoneAtPoint,
  getDeckDirections,
  isDisplayManaged,
  isHomeContainerPhase,
  matchWindowRule,
  normalizeDeckConfig,
  normalizeWindowRules,
  reduceDeckNavigation,
  resolveProcessGroupKey,
  scoreProcessGroupLeader,
  type DeckConfig,
  type DeckPageInfo,
  type DeckParkedWindowInfo,
  type DeckPhase,
  type DeckState,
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
  type WindowRule,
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

export type ParkedPreviousFocus =
  | { kind: 'window'; hwnd: string; displayId: string }
  | { kind: 'agent-home'; displayId: string }
  | { kind: 'desktop'; displayId: string }
  | { kind: 'explorer'; displayId?: string }
  | { kind: 'none' }

export interface WindowRuleTargetInfo {
  hwnd: string
  rootOwnerHwnd?: string
  pid?: number
  processName?: string
  windowClass?: string
  title?: string
  displayId?: string
}

export interface WindowLayoutManagerDeps {
  listWindows: () => OsWindowInfo[]
  applyBatch: (placements: Array<{ hwnd: string; rect: SimpleRect }>) => { applied: string[]; failed: string[] }
  applyStackBatch?: (
    orderedPlacements: Array<{ hwnd: string; rect: SimpleRect }>,
    insertAfterHwnd?: string | null
  ) => { applied: string[]; failed: string[] }
  getWorkArea: (displayId?: string) => SimpleRect
  emitState: (state: WindowManagerState) => void
  emitDeckState?: (state: DeckState, opts?: { skipFocusHome?: boolean }) => void
  emitSnapPreview: (preview: SnapPreviewState) => void
  pinDesktopToBottom: (displayId?: string) => void
  getDesktopHwnd: () => string | null
  getAgentHomeHwnd?: (displayId?: string) => string | null
  focusAgentHome?: (displayId?: string) => void
  focusWindow?: (hwnd: string) => boolean
  minimizeWindow?: (hwnd: string) => boolean
  maximizeWindow?: (hwnd: string) => boolean
  restoreWindow?: (hwnd: string) => boolean
  placeWindowAfter?: (hwnd: string, insertAfterHwnd: string) => boolean
  demoteWindowInMru?: (hwnd: string) => void
  isWindowMaximized?: (hwnd: string) => boolean
  parkWindowOffscreen?: (hwnd: string, sizePx: { w: number; h: number }) => boolean
  onParkedWindowsChanged?: (
    displayId: string,
    parked: DeckParkedWindowInfo[],
    focusedHwnd: string | null
  ) => void
  focusParkedWindow?: (displayId: string, hwnd: string) => void
  getParkedPreviousFocus?: () => ParkedPreviousFocus | null
  restoreParkedPreviousFocus?: (prev: ParkedPreviousFocus) => void
  onWinWNeededChanged?: (enabled: boolean) => void
  dwindleConfig?: Partial<DwindleConfig>
  deckConfig?: Partial<DeckConfig>
  windowRules?: readonly WindowRule[]
  foregroundSettleMs?: number
  getForegroundHwnd?: () => string | null
  resolveWindowRuleTarget?: (hwnd: string) => WindowRuleTargetInfo | null
  deckSlideDurationMs?: number
  initialMode?: LayoutMode
  getDesktopHwnds?: () => string[]
  resolveDesktopDisplayId?: (hwnd: string) => string | null
  getFocusedShellDisplayId?: () => string | null
  onDisplayActivity?: (displayId: string, reason: string) => void
  listDisplays?: () => DisplayMetrics[]
  getManagedDisplays?: () => DisplayMetrics[]
  getMonitorsConfig?: () => MonitorsConfig
}

interface ParkedWindowRuntime {
  hwnd: string
  displayId: string
  meta: DeckPageInfo
  parkedAt: number
  restoreRectPx: SimpleRect
  parkedSizePx: { w: number; h: number }
}

interface DisplayDeckRuntime {
  phase: DeckPhase
  pageOrder: string[]
  activeIndex: number
  lastActiveIndex: number
  lastNonHomePhase: 'deck' | 'expanded'
  lastPreDesktopPhase: 'home' | 'router-viewer' | 'deck' | 'expanded'
  lastPreHomePhase: 'router-viewer' | 'deck' | 'expanded' | 'desktop' | null
  savedPreDeckRects: Map<string, SimpleRect>
  lastAppliedRects: Map<string, SimpleRect>
  metaByHwnd: Map<string, DeckPageInfo>
  minimizedOrder: string[]
  minimizedByHwnd: Map<string, DeckPageInfo>
  parkedOrder: string[]
  parkedByHwnd: Map<string, ParkedWindowRuntime>
  lastFocusedParkedHwnd: string | null
}

/**
 * 由持久化 Hyprland Dwindle BSP 树驱动的事件驱动外部窗口布局管理器。
 * - 为每个受管显示器维护独立的 DwindleTree；未提供显示器拓扑时退化为单个 `'primary'` 显示器。
 * - 窗口打开、关闭或切换焦点时，无关分支保持完全稳定（与 MRU 顺序解耦）。
 * - 支持跨显示器方向聚焦/交换、togglesplit、比例缩放、预选方向（preselect）、smart gaps 及拖拽交换。
 */
export class WindowLayoutManager {
  private readonly deps: WindowLayoutManagerDeps
  private readonly strategies = new Map<string, LayoutStrategy>()
  private mode: LayoutMode | string
  private dwindleConfig: Partial<DwindleConfig>
  private deckConfig: DeckConfig
  private windowRules: WindowRule[]
  private readonly trees = new Map<string, DwindleTree>()
  private readonly deckByDisplay = new Map<string, DisplayDeckRuntime>()
  private readonly deckSlideTimers = new Map<string, NodeJS.Timeout>()
  private readonly maximizedByDisplay = new Map<string, string | null>()
  private readonly lastFocusedByDisplay = new Map<string, string | null>()
  private readonly managedCountByDisplay = new Map<string, number>()
  private readonly floatingOverrides = new Set<string>()
  private readonly uipiRejected = new Set<string>()
  private readonly dragTitles = new Map<string, string>()
  private readonly groupLeaderByKey = new Map<string, string>()
  private readonly followerToLeader = new Map<string, string>()
  private readonly followersByLeader = new Map<string, string[]>()
  private readonly savedPreTilingRects = new Map<string, SimpleRect>()
  private readonly homeSuppressedHwnds = new Set<string>()
  private lastForegroundFollowerHwnd: string | null = null
  private foregroundSettleTimer: NodeJS.Timeout | null = null
  private pendingForegroundEvent: {
    ev: Extract<AltTabHookEvent, { type: 'win-foreground' }>
    options?: { skipDisplayActivity?: boolean }
  } | null = null
  private focusedHwnd: string | null = null
  private activeDeckDisplayId: string | null = null
  private parkedFocusState: {
    displayId: string
    hwnd: string
    prevFocus: ParkedPreviousFocus
  } | null = null
  private lastWinWNeeded = false
  private managedCount = 0
  private lastAction = ''
  private suppressUntil = 0
  private relayoutTimer: NodeJS.Timeout | null = null
  private showDesktopSuspended = false
  /** `null` 表示冻结所有显示器；否则仅冻结指定显示器（当前活跃显示器范围）。 */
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
    this.deckConfig = normalizeDeckConfig(deps.deckConfig)
    this.windowRules = normalizeWindowRules(deps.windowRules)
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

  private isPrimaryDeckDisplay(displayId: string): boolean {
    return displayId === this.getPrimaryDisplayId()
  }

  private getOrCreateDeck(displayId: string): DisplayDeckRuntime {
    let deck = this.deckByDisplay.get(displayId)
    if (!deck) {
      const hasHome = this.isPrimaryDeckDisplay(displayId)
      deck = {
        phase: hasHome ? 'home' : 'deck',
        pageOrder: [],
        activeIndex: 0,
        lastActiveIndex: 0,
        lastNonHomePhase: 'deck',
        lastPreDesktopPhase: hasHome ? 'home' : 'deck',
        lastPreHomePhase: null,
        savedPreDeckRects: new Map(),
        lastAppliedRects: new Map(),
        metaByHwnd: new Map(),
        minimizedOrder: [],
        minimizedByHwnd: new Map(),
        parkedOrder: [],
        parkedByHwnd: new Map(),
        lastFocusedParkedHwnd: null,
      }
      this.deckByDisplay.set(displayId, deck)
    }
    return deck
  }

  private isExpandedActiveIndex(deck: DisplayDeckRuntime, idx: number): boolean {
    if (idx < 0 || deck.pageOrder.length === 0) return false
    const hasExpanded =
      deck.phase === 'expanded' ||
      (isHomeContainerPhase(deck.phase) && deck.lastNonHomePhase === 'expanded')
    if (!hasExpanded) return false
    const activeIdx = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
    return idx === activeIdx
  }

  private captureDeckSelectionSnapshot(deck: DisplayDeckRuntime): {
    prevActiveHwnd: string | undefined
    prevLastActiveHwnd: string | undefined
    prevActiveIdx: number
    prevWasExpanded: boolean
  } {
    const prevActiveIdx =
      deck.pageOrder.length > 0
        ? Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
        : -1
    const prevLastActiveIdx =
      deck.pageOrder.length > 0
        ? Math.max(0, Math.min(deck.lastActiveIndex, deck.pageOrder.length - 1))
        : -1
    return {
      prevActiveHwnd: prevActiveIdx >= 0 ? deck.pageOrder[prevActiveIdx] : undefined,
      prevLastActiveHwnd: prevLastActiveIdx >= 0 ? deck.pageOrder[prevLastActiveIdx] : undefined,
      prevActiveIdx,
      prevWasExpanded: prevActiveIdx >= 0 && this.isExpandedActiveIndex(deck, prevActiveIdx),
    }
  }

  private reconcileDeckAfterPageOrderMutation(
    deck: DisplayDeckRuntime,
    displayId: string,
    snap: {
      prevActiveHwnd: string | undefined
      prevLastActiveHwnd: string | undefined
      prevActiveIdx: number
      prevWasExpanded: boolean
    },
    opts?: { preserveDesktopPhase?: boolean; syncLastActiveToActive?: boolean }
  ): void {
    if (deck.pageOrder.length === 0) {
      deck.activeIndex = 0
      deck.lastActiveIndex = 0
      deck.lastNonHomePhase = 'deck'
      const preserveDesktop = opts?.preserveDesktopPhase !== false
      if (deck.phase !== 'router-viewer' && (!preserveDesktop || deck.phase !== 'desktop')) {
        deck.phase = this.isPrimaryDeckDisplay(displayId) ? 'home' : 'deck'
      }
      return
    }
    const nextActiveIdx = snap.prevActiveHwnd ? deck.pageOrder.indexOf(snap.prevActiveHwnd) : -1
    if (nextActiveIdx >= 0) {
      deck.activeIndex = nextActiveIdx
    } else {
      deck.activeIndex = Math.max(0, Math.min(snap.prevActiveIdx, deck.pageOrder.length - 1))
      this.resetExpandedIfActiveRemoved(deck, snap.prevWasExpanded)
    }
    if (opts?.syncLastActiveToActive) {
      deck.lastActiveIndex = deck.activeIndex
    } else {
      const nextLastActiveIdx = snap.prevLastActiveHwnd
        ? deck.pageOrder.indexOf(snap.prevLastActiveHwnd)
        : -1
      deck.lastActiveIndex =
        nextLastActiveIdx >= 0
          ? nextLastActiveIdx
          : Math.max(0, Math.min(deck.lastActiveIndex, deck.pageOrder.length - 1))
    }
  }

  private resetExpandedIfActiveRemoved(
    deck: DisplayDeckRuntime,
    removedWasActiveExpanded: boolean
  ): void {
    if (!removedWasActiveExpanded) return
    deck.lastNonHomePhase = 'deck'
    if (deck.phase === 'expanded') {
      deck.phase = 'deck'
    }
  }

  private getDisplayScaleFactor(displayId: string): number {
    const d = this.getDisplayById(displayId)
    return d?.scaleFactor && d.scaleFactor > 0 && Number.isFinite(d.scaleFactor) ? d.scaleFactor : 1
  }

  private findDeckDisplayForHwnd(hwnd: string): string | null {
    for (const [displayId, deck] of this.deckByDisplay) {
      if (deck.pageOrder.includes(hwnd)) return displayId
    }
    return null
  }

  private findMinimizedDeckDisplayForHwnd(hwnd: string): string | null {
    for (const [displayId, deck] of this.deckByDisplay) {
      if (deck.minimizedByHwnd.has(hwnd)) return displayId
    }
    return null
  }

  private cancelDeckSlide(displayId?: string): void {
    if (displayId) {
      const timer = this.deckSlideTimers.get(displayId)
      if (timer) {
        clearTimeout(timer)
        this.deckSlideTimers.delete(displayId)
      }
      return
    }
    for (const timer of this.deckSlideTimers.values()) {
      clearTimeout(timer)
    }
    this.deckSlideTimers.clear()
  }

  private getDeckOpenEdges(displayId: string): { openLeftEdge: boolean; openRightEdge: boolean } {
    const current = this.getDisplayById(displayId)
    if (!current) return { openLeftEdge: true, openRightEdge: true }
    const all = this.getAllDisplays()
    if (all.length <= 1) return { openLeftEdge: true, openRightEdge: true }
    const curB = current.boundsPx
    let openLeftEdge = true
    let openRightEdge = true
    const tol = 8
    for (const other of all) {
      if (other.id === current.id) continue
      const ob = other.boundsPx
      const overlapY = Math.min(curB.y + curB.h, ob.y + ob.h) - Math.max(curB.y, ob.y)
      if (overlapY <= 0) continue
      if (ob.x + ob.w <= curB.x + tol && ob.x + ob.w >= curB.x - tol) {
        openLeftEdge = false
      }
      if (ob.x >= curB.x + curB.w - tol && ob.x <= curB.x + curB.w + tol) {
        openRightEdge = false
      }
    }
    return { openLeftEdge, openRightEdge }
  }

  private restoreDesktopPartedWindows(): void {
    this.cancelDeckSlide()
    for (const [id, deck] of this.deckByDisplay) {
      if (deck.phase !== 'desktop') continue
      if (deck.savedPreDeckRects.size > 0) {
        this.restorePreDeckRects(id)
        deck.phase = this.isPrimaryDeckDisplay(id) ? 'home' : 'deck'
      } else {
        deck.phase = 'deck'
        this.applyDeckLayout(id, 'deck:desktop-cleanup', {
          animateSlide: false,
          emit: false,
          focusActive: false,
          skipFocusHome: true,
        })
      }
    }
  }

  private buildDeckState(displayId: string, animating = false): DeckState {
    const deck = this.getOrCreateDeck(displayId)
    const hasHome = this.isPrimaryDeckDisplay(displayId)
    const count = deck.pageOrder.length
    const safeActive = count > 0 ? Math.max(0, Math.min(deck.activeIndex, count - 1)) : 0
    const pages: DeckPageInfo[] = deck.pageOrder.map(
      (h) => deck.metaByHwnd.get(h) ?? { hwnd: h, title: h }
    )
    const minimizedPages: DeckPageInfo[] = deck.minimizedOrder.map(
      (h) => deck.minimizedByHwnd.get(h) ?? { hwnd: h, title: h }
    )
    const peekWidthDip = hasHome
      ? deck.phase === 'desktop'
        ? this.deckConfig.desktopEdgePeekDip
        : this.deckConfig.peekWidthDip
      : 0
    return {
      displayId,
      active: this.getEffectiveMode(displayId) === 'agent-deck',
      hasHome,
      phase: !hasHome && deck.phase === 'home' ? 'deck' : deck.phase,
      pagerSide: this.deckConfig.pagerSide,
      peekWidthDip,
      pages,
      minimizedPages,
      activeIndex: safeActive,
      activeHwnd: count > 0 ? deck.pageOrder[safeActive] : undefined,
      parkedWindows: this.getParkedWindows(displayId),
      parkedFocusHwnd:
        this.parkedFocusState?.displayId === displayId ? this.parkedFocusState.hwnd : null,
      showDeckHud: this.deckConfig.showDeckHud,
      deckHudSize: this.deckConfig.deckHudSize,
      animating: animating || undefined,
    }
  }

  isWindowParked(hwnd: string): boolean {
    return this.findParkedDisplayForHwnd(hwnd) !== null
  }

  private findParkedDisplayForHwnd(hwnd: string): string | null {
    for (const [displayId, deck] of this.deckByDisplay) {
      if (deck.parkedByHwnd.has(hwnd)) return displayId
    }
    return null
  }

  hasAnyParkedWindows(): boolean {
    for (const deck of this.deckByDisplay.values()) {
      if (deck.parkedOrder.length > 0) return true
    }
    return false
  }

  getAllParkedHwnds(): string[] {
    const out: string[] = []
    for (const deck of this.deckByDisplay.values()) {
      for (const h of deck.parkedOrder) out.push(h)
    }
    return out
  }

  getParkedWindows(displayId?: string): DeckParkedWindowInfo[] {
    const id = displayId ?? this.getPrimaryDisplayId()
    const deck = this.deckByDisplay.get(id)
    if (!deck || deck.parkedOrder.length === 0) return []
    const out: DeckParkedWindowInfo[] = []
    for (const h of deck.parkedOrder) {
      const entry = deck.parkedByHwnd.get(h)
      if (!entry) continue
      out.push({
        hwnd: entry.hwnd,
        title: entry.meta.title,
        processName: entry.meta.processName,
        iconDataUrl: entry.meta.iconDataUrl,
        displayId: entry.displayId,
        parkedAt: entry.parkedAt,
      })
    }
    return out
  }

  private syncWinWNeeded(): void {
    const needed = this.hasAnyParkedWindows()
    if (needed === this.lastWinWNeeded) return
    this.lastWinWNeeded = needed
    this.deps.onWinWNeededChanged?.(needed)
  }

  private emitParkedChanged(displayId: string): void {
    const focusedHwnd =
      this.parkedFocusState?.displayId === displayId ? this.parkedFocusState.hwnd : null
    this.deps.onParkedWindowsChanged?.(displayId, this.getParkedWindows(displayId), focusedHwnd)
  }

  private restoreParkedWindowsForDisplay(displayId: string): void {
    const deck = this.deckByDisplay.get(displayId)
    if (!deck || deck.parkedOrder.length === 0) {
      if (this.parkedFocusState?.displayId === displayId) {
        this.parkedFocusState = null
      }
      this.emitParkedChanged(displayId)
      this.syncWinWNeeded()
      return
    }
    const alive = new Set(
      this.deps
        .listWindows()
        .filter((w) => !w.isMinimized && !w.isSuperagent && !this.uipiRejected.has(w.hwnd))
        .map((w) => w.hwnd)
    )
    const placements: Array<{ hwnd: string; rect: SimpleRect }> = []
    for (const h of deck.parkedOrder) {
      const entry = deck.parkedByHwnd.get(h)
      if (entry && alive.has(h)) {
        placements.push({ hwnd: h, rect: entry.restoreRectPx })
      }
    }
    deck.parkedOrder = []
    deck.parkedByHwnd.clear()
    deck.lastFocusedParkedHwnd = null
    if (this.parkedFocusState?.displayId === displayId) {
      this.parkedFocusState = null
    }
    if (placements.length > 0) {
      this.suppressUntil = Date.now() + 250
      this.deps.applyBatch(placements)
    }
    this.emitParkedChanged(displayId)
    this.syncWinWNeeded()
  }

  private syncDeckWindows(
    displayId: string,
    candidates: OsWindowInfo[]
  ): { added: string[]; removed: string[] } {
    const deck = this.getOrCreateDeck(displayId)
    const byHwnd = new Map<string, OsWindowInfo>()
    for (const w of candidates) {
      byHwnd.set(w.hwnd, w)
    }

    const removed: string[] = []
    const kept: string[] = []
    for (const h of deck.pageOrder) {
      if (byHwnd.has(h)) kept.push(h)
      else removed.push(h)
    }

    const keptSet = new Set(kept)
    const added: string[] = []
    for (const w of candidates) {
      const prevMinMeta = deck.minimizedByHwnd.get(w.hwnd)
      if (!keptSet.has(w.hwnd)) {
        added.push(w.hwnd)
        if (!deck.savedPreDeckRects.has(w.hwnd)) {
          deck.savedPreDeckRects.set(w.hwnd, { ...w.bounds })
        }
      }
      deck.metaByHwnd.set(w.hwnd, {
        hwnd: w.hwnd,
        title: w.title,
        processName: w.processName,
        iconDataUrl: w.iconDataUrl ?? prevMinMeta?.iconDataUrl,
      })
      if (prevMinMeta) {
        deck.minimizedByHwnd.delete(w.hwnd)
        deck.minimizedOrder = deck.minimizedOrder.filter((h) => h !== w.hwnd)
      }
    }

    for (const h of removed) {
      deck.metaByHwnd.delete(h)
      deck.lastAppliedRects.delete(h)
    }

    const snap = this.captureDeckSelectionSnapshot(deck)

    if (added.length > 0) {
      const anchorIdx = snap.prevActiveHwnd ? kept.indexOf(snap.prevActiveHwnd) : -1
      const baseIdx = anchorIdx >= 0 ? anchorIdx : deck.activeIndex
      const insertAt = kept.length > 0 ? Math.min(kept.length, Math.max(0, baseIdx + 1)) : 0
      kept.splice(insertAt, 0, ...added)
    }

    deck.pageOrder = kept
    this.reconcileDeckAfterPageOrderMutation(deck, displayId, snap)

    return { added, removed }
  }

  private syncDeckMinimizedWindows(
    displayId: string,
    minimizedCandidates: OsWindowInfo[]
  ): void {
    const deck = this.getOrCreateDeck(displayId)
    const activeSet = new Set(deck.pageOrder)
    const byHwnd = new Map<string, OsWindowInfo>()
    for (const w of minimizedCandidates) {
      if (activeSet.has(w.hwnd) || deck.parkedByHwnd.has(w.hwnd)) continue
      byHwnd.set(w.hwnd, w)
    }

    const nextOrder: string[] = []
    for (const h of deck.minimizedOrder) {
      if (byHwnd.has(h)) nextOrder.push(h)
      else deck.minimizedByHwnd.delete(h)
    }
    const existingSet = new Set(nextOrder)
    for (const w of byHwnd.values()) {
      if (!existingSet.has(w.hwnd)) {
        nextOrder.push(w.hwnd)
        existingSet.add(w.hwnd)
      }
      const prev = deck.minimizedByHwnd.get(w.hwnd)
      deck.minimizedByHwnd.set(w.hwnd, {
        hwnd: w.hwnd,
        title: w.title || prev?.title || w.hwnd,
        processName: w.processName ?? prev?.processName,
        iconDataUrl: w.iconDataUrl ?? prev?.iconDataUrl,
      })
    }
    deck.minimizedOrder = nextOrder
  }

  private applyDeckLayout(
    displayId: string,
    reason: string,
    options?: {
      animating?: boolean
      animateSlide?: boolean
      focusActive?: boolean
      skipFocusHome?: boolean
      emit?: boolean
    }
  ): DeckState {
    const deck = this.getOrCreateDeck(displayId)
    const hasHome = this.isPrimaryDeckDisplay(displayId)
    if (!hasHome && isHomeContainerPhase(deck.phase)) {
      deck.phase = 'deck'
    }
    const area = this.deps.getWorkArea(displayId)
    const sf = this.getDisplayScaleFactor(displayId)
    const openEdges = this.getDeckOpenEdges(displayId)
    const layout = computeDeckLayoutPx(
      deck.pageOrder,
      deck.activeIndex,
      deck.phase,
      area,
      sf,
      this.deckConfig,
      {
        hasHome,
        ...openEdges,
        preserveExpanded: isHomeContainerPhase(deck.phase) && deck.lastNonHomePhase === 'expanded',
      }
    )
    this.lastAction = reason
    this.cancelDeckSlide(displayId)

    let focusedHomeBeforeStack = false
    if (hasHome && isHomeContainerPhase(deck.phase) && !options?.skipFocusHome) {
      this.focusedHwnd = null
      this.lastForegroundFollowerHwnd = null
      this.activeDeckDisplayId = displayId
      this.deps.focusAgentHome?.(displayId)
      focusedHomeBeforeStack = true
    }

    if (layout.orderedPlacements.length > 0) {
      const batch = layout.orderedPlacements.map((p) => ({
        hwnd: p.hwnd,
        rect: p.rectPx,
        visibleInStack: p.visibleInStack,
      }))
      const insertAfter =
        hasHome && (isHomeContainerPhase(deck.phase) || deck.phase === 'desktop')
          ? (this.deps.getAgentHomeHwnd?.(displayId) ?? null)
          : null
      const durationMs = this.deps.deckSlideDurationMs ?? 0

      const runBatch = (items: Array<{ hwnd: string; rect: SimpleRect }>) =>
        this.deps.applyStackBatch
          ? this.deps.applyStackBatch(items, insertAfter)
          : this.deps.applyBatch(items)

      const recordFailed = (failed: string[], appliedCount: number, totalCount: number) => {
        if (appliedCount === 0 && failed.length === totalCount && totalCount > 1) {
          return
        }
        const snap = this.captureDeckSelectionSnapshot(deck)
        let removedAnyFailed = false
        for (const badHwnd of failed) {
          this.uipiRejected.add(badHwnd)
          const prevLen = deck.pageOrder.length
          deck.pageOrder = deck.pageOrder.filter((h) => h !== badHwnd)
          if (deck.pageOrder.length !== prevLen) {
            removedAnyFailed = true
          }
          deck.metaByHwnd.delete(badHwnd)
          deck.lastAppliedRects.delete(badHwnd)
        }
        if (removedAnyFailed) {
          this.reconcileDeckAfterPageOrderMutation(deck, displayId, snap)
        }
      }

      if (options?.animateSlide && durationMs > 0) {
        const winBounds = new Map<string, SimpleRect>()
        if (batch.some((item) => !deck.lastAppliedRects.has(item.hwnd))) {
          for (const w of this.deps.listWindows()) {
            winBounds.set(w.hwnd, w.bounds)
          }
        }
        const startItems = batch.map((item) => ({
          hwnd: item.hwnd,
          from: deck.lastAppliedRects.get(item.hwnd) ?? winBounds.get(item.hwnd) ?? item.rect,
          to: item.rect,
          visibleInStack: item.visibleInStack,
        }))
        const needsMove = startItems.some(
          (it) =>
            it.from.x !== it.to.x ||
            it.from.y !== it.to.y ||
            it.from.w !== it.to.w ||
            it.from.h !== it.to.h
        )
        if (needsMove) {
          this.suppressUntil = Date.now() + durationMs + 300
          const startAt = Date.now()
          let isFirstFrame = true
          const stepFrame = () => {
            const firstTick = isFirstFrame
            isFirstFrame = false
            const elapsed = Date.now() - startAt
            const t = Math.min(1, elapsed / durationMs)
            const eased = 1 - Math.pow(1 - t, 3)
            const activeItems = startItems.filter((it) => !this.uipiRejected.has(it.hwnd))
            if (activeItems.length === 0) {
              this.deckSlideTimers.delete(displayId)
              return
            }
            // 首帧与终帧应用完整栈以锁定深层背景卡片位置与 Z 序；中间插值帧仅移动可视栈层卡片。
            const itemsForTick =
              firstTick || t >= 1
                ? activeItems
                : activeItems.filter((it) => it.visibleInStack)
            const frameBatch = itemsForTick.map((it) => ({
              hwnd: it.hwnd,
              rect:
                t >= 1 || !it.visibleInStack
                  ? { ...it.to }
                  : {
                      x: Math.round(it.from.x + (it.to.x - it.from.x) * eased),
                      y: Math.round(it.from.y + (it.to.y - it.from.y) * eased),
                      w: it.from.w,
                      h: it.from.h,
                    },
            }))
            if (frameBatch.length > 0) {
              const res = runBatch(frameBatch)
              if (res.failed.length > 0) {
                recordFailed(res.failed, res.applied.length, frameBatch.length)
              }
            }
            if (t >= 1) {
              this.deckSlideTimers.delete(displayId)
              for (const it of activeItems) {
                if (!this.uipiRejected.has(it.hwnd)) {
                  deck.lastAppliedRects.set(it.hwnd, { ...it.to })
                }
              }
              return
            }
            const timer = setTimeout(stepFrame, 16)
            timer.unref?.()
            this.deckSlideTimers.set(displayId, timer)
          }
          stepFrame()
        } else {
          const plainBatch = batch.map(({ hwnd, rect }) => ({ hwnd, rect }))
          this.suppressUntil = Date.now() + 300
          const res = runBatch(plainBatch)
          recordFailed(res.failed, res.applied.length, plainBatch.length)
          for (const item of plainBatch) {
            if (!this.uipiRejected.has(item.hwnd)) {
              deck.lastAppliedRects.set(item.hwnd, { ...item.rect })
            }
          }
        }
      } else {
        const plainBatch = batch.map(({ hwnd, rect }) => ({ hwnd, rect }))
        this.suppressUntil = Date.now() + 300
        const res = runBatch(plainBatch)
        recordFailed(res.failed, res.applied.length, plainBatch.length)
        for (const item of plainBatch) {
          if (!this.uipiRejected.has(item.hwnd)) {
            deck.lastAppliedRects.set(item.hwnd, { ...item.rect })
          }
        }
      }
    }

    if (deck.pageOrder.length === 0) {
      deck.activeIndex = 0
      deck.lastActiveIndex = 0
      deck.lastNonHomePhase = 'deck'
      if (deck.phase !== 'desktop' && deck.phase !== 'router-viewer') {
        deck.phase = hasHome ? 'home' : 'deck'
      }
    } else {
      deck.activeIndex = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
      deck.lastActiveIndex = Math.max(0, Math.min(deck.lastActiveIndex, deck.pageOrder.length - 1))
    }

    this.managedCountByDisplay.set(displayId, deck.pageOrder.length)
    this.recomputeManagedCount()

    const state = this.buildDeckState(displayId, Boolean(options?.animating))
    if (!isHomeContainerPhase(deck.phase) && deck.phase !== 'desktop' && state.activeHwnd) {
      this.homeSuppressedHwnds.delete(state.activeHwnd)
    }
    if (
      options?.focusActive &&
      !isHomeContainerPhase(deck.phase) &&
      deck.phase !== 'desktop' &&
      state.activeHwnd
    ) {
      this.focusedHwnd = state.activeHwnd
      this.lastForegroundFollowerHwnd = null
      this.lastFocusedByDisplay.set(displayId, state.activeHwnd)
      this.activeDeckDisplayId = displayId
      if (!options?.animating) {
        this.deps.focusWindow?.(state.activeHwnd)
      }
    } else if (hasHome && isHomeContainerPhase(deck.phase) && !options?.skipFocusHome) {
      this.focusedHwnd = null
      this.lastForegroundFollowerHwnd = null
      this.activeDeckDisplayId = displayId
      if (!focusedHomeBeforeStack) {
        this.deps.focusAgentHome?.(displayId)
      }
    }

    if (options?.emit !== false) {
      this.deps.emitDeckState?.(state, options?.skipFocusHome ? { skipFocusHome: true } : undefined)
      this.deps.emitState(this.getState())
    }
    return state
  }

  private restorePreDeckRects(displayId: string): void {
    const deck = this.deckByDisplay.get(displayId)
    if (!deck || deck.savedPreDeckRects.size === 0) {
      return
    }
    const alive = new Set(
      this.deps
        .listWindows()
        .filter((w) => !w.isMinimized && !w.isSuperagent && !this.uipiRejected.has(w.hwnd))
        .map((w) => w.hwnd)
    )
    const placements: Array<{ hwnd: string; rect: SimpleRect }> = []
    for (const [hwnd, rect] of deck.savedPreDeckRects) {
      if (alive.has(hwnd)) placements.push({ hwnd, rect })
    }
    deck.savedPreDeckRects.clear()
    deck.lastAppliedRects.clear()
    if (placements.length > 0) {
      this.suppressUntil = Date.now() + 250
      this.deps.applyBatch(placements)
    }
  }

  getDeckState(displayId?: string): DeckState {
    const id = displayId ?? this.getPrimaryDisplayId()
    return this.buildDeckState(id, false)
  }

  getAllDeckStates(): DeckState[] {
    return this.getManagedDisplayIds().map((id) => this.buildDeckState(id, false))
  }

  refreshDeckWindowIcons(windows: readonly OsWindowInfo[]): DeckState[] {
    const iconByHwnd = new Map<string, string>()
    for (const w of windows) {
      if (w.iconDataUrl) iconByHwnd.set(w.hwnd, w.iconDataUrl)
    }
    if (iconByHwnd.size === 0) return []
    const updatedStates: DeckState[] = []
    for (const [displayId, deck] of this.deckByDisplay) {
      if (this.getEffectiveMode(displayId) !== 'agent-deck') continue
      let changed = false
      for (const hwnd of deck.pageOrder) {
        const icon = iconByHwnd.get(hwnd)
        const prev = deck.metaByHwnd.get(hwnd)
        if (icon && prev && prev.iconDataUrl !== icon) {
          deck.metaByHwnd.set(hwnd, { ...prev, iconDataUrl: icon })
          changed = true
        }
      }
      for (const hwnd of deck.minimizedOrder) {
        const icon = iconByHwnd.get(hwnd)
        const prev = deck.minimizedByHwnd.get(hwnd)
        if (icon && prev && prev.iconDataUrl !== icon) {
          deck.minimizedByHwnd.set(hwnd, { ...prev, iconDataUrl: icon })
          changed = true
        }
      }
      let parkedChanged = false
      for (const hwnd of deck.parkedOrder) {
        const icon = iconByHwnd.get(hwnd)
        const entry = deck.parkedByHwnd.get(hwnd)
        if (icon && entry && entry.meta.iconDataUrl !== icon) {
          entry.meta = { ...entry.meta, iconDataUrl: icon }
          parkedChanged = true
        }
      }
      if (parkedChanged) {
        this.emitParkedChanged(displayId)
      }
      if (changed || parkedChanged) {
        updatedStates.push(this.buildDeckState(displayId, false))
      }
    }
    return updatedStates
  }

  private deactivateDeckDisplay(displayId: string, nextMode: LayoutMode | string): void {
    this.cancelDeckSlide(displayId)
    this.restoreParkedWindowsForDisplay(displayId)
    const deck = this.deckByDisplay.get(displayId)
    if (!deck) {
      this.deps.emitDeckState?.(this.buildDeckState(displayId, false))
      return
    }
    const wasDesktopParted = deck.phase === 'desktop'
    const resetPhase: DeckPhase = this.isPrimaryDeckDisplay(displayId) ? 'home' : 'deck'
    if (nextMode === 'free' || nextMode === 'smart-overlay') {
      if (deck.savedPreDeckRects.size > 0) {
        this.restorePreDeckRects(displayId)
      } else if (wasDesktopParted) {
        deck.phase = 'deck'
        this.applyDeckLayout(displayId, 'deck:desktop-cleanup', {
          animateSlide: false,
          emit: false,
          focusActive: false,
          skipFocusHome: true,
        })
      }
    } else {
      deck.savedPreDeckRects.clear()
      deck.lastAppliedRects.clear()
    }
    deck.minimizedOrder = []
    deck.minimizedByHwnd.clear()
    deck.phase = resetPhase
    this.deps.emitDeckState?.(this.buildDeckState(displayId, false))
  }

  updateDeckConfig(partial: Partial<DeckConfig>): DeckState {
    this.deckConfig = normalizeDeckConfig({ ...this.deckConfig, ...partial })
    this.lastAction = 'deck:config'
    let primaryState: DeckState | null = null
    const primaryId = this.getPrimaryDisplayId()
    for (const id of this.getManagedDisplayIds()) {
      if (this.getEffectiveMode(id) === 'agent-deck') {
        const st = this.applyDeckLayout(id, 'deck:config', {
          focusActive: false,
          skipFocusHome: true,
        })
        if (id === primaryId || !primaryState) primaryState = st
      }
    }
    if (primaryState) return primaryState
    const fallback = this.buildDeckState(primaryId, false)
    this.deps.emitDeckState?.(fallback)
    this.deps.emitState(this.getState())
    return fallback
  }

  private resolveNavDisplayId(displayId?: string): string {
    if (displayId) return displayId
    const managedIds = this.getManagedDisplayIds()
    const isManaged = (id: string | null | undefined): id is string =>
      Boolean(id && (!this.hasDisplayTopology() || managedIds.includes(id)))

    const shellDisplayId = this.deps.getFocusedShellDisplayId?.()
    if (isManaged(shellDisplayId)) return shellDisplayId

    if (isManaged(this.activeDeckDisplayId)) return this.activeDeckDisplayId

    if (this.focusedHwnd) {
      const fromTree = this.findDisplayForHwnd(this.focusedHwnd)
      if (isManaged(fromTree)) return fromTree
      const focusedWin = this.deps.listWindows().find((w) => w.hwnd === this.focusedHwnd)
      if (isManaged(focusedWin?.displayId)) return focusedWin!.displayId!
    }

    const fg = this.deps
      .listWindows()
      .find(
        (w) =>
          w.isForeground &&
          !w.isSuperagent &&
          w.windowRole === 'managed' &&
          !this.isProcessGroupFollower(w.hwnd) &&
          !this.isWindowParked(w.hwnd)
      )
    const fgDisplay = fg ? (fg.displayId ?? this.findDisplayForHwnd(fg.hwnd)) : null
    if (isManaged(fgDisplay)) return fgDisplay

    return this.getPrimaryDisplayId()
  }

  private resolveDeckDisplayId(displayId?: string): string {
    return this.resolveNavDisplayId(displayId)
  }

  private canReceiveCrossDisplayFocus(displayId: string): boolean {
    const mode = this.getEffectiveMode(displayId)
    if (mode === 'agent-deck') {
      if (this.isPrimaryDeckDisplay(displayId)) return true
      return this.getOrCreateDeck(displayId).pageOrder.length > 0
    }
    if (mode === 'tiling') {
      return (this.trees.get(displayId)?.size() ?? 0) > 0
    }
    const primaryId = this.getPrimaryDisplayId()
    return this.deps.listWindows().some(
      (w) =>
        w.windowRole === 'managed' &&
        !w.isMinimized &&
        !w.isSuperagent &&
        !this.uipiRejected.has(w.hwnd) &&
        !this.isWindowParked(w.hwnd) &&
        (w.displayId ?? primaryId) === displayId
    )
  }

  private findCrossMonitorTarget(
    fromId: string,
    dir: 'l' | 'r',
    allowCyclicFallback: boolean
  ): DisplayMetrics | null {
    const managed = this.getManagedDisplaysSafe()
    if (managed.length <= 1) return null

    const visited = new Set<string>([fromId])
    let curId = fromId
    while (true) {
      const adj = findAdjacentDisplay(managed, curId, dir)
      if (!adj || visited.has(adj.id)) break
      visited.add(adj.id)
      if (this.canReceiveCrossDisplayFocus(adj.id)) return adj
      curId = adj.id
    }

    if (!allowCyclicFallback) return null
    const sorted = [...managed].sort((a, b) => {
      if (a.boundsPx.x !== b.boundsPx.x) return a.boundsPx.x - b.boundsPx.x
      if (a.boundsPx.y !== b.boundsPx.y) return a.boundsPx.y - b.boundsPx.y
      return Number(!a.isPrimary) - Number(!b.isPrimary)
    })
    const startIdx = sorted.findIndex((d) => d.id === fromId)
    if (startIdx < 0) return null
    const step = dir === 'r' ? 1 : -1
    for (let i = 1; i < sorted.length; i++) {
      const cand = sorted[(startIdx + i * step + sorted.length) % sorted.length]
      if (cand.id !== fromId && this.canReceiveCrossDisplayFocus(cand.id)) {
        return cand
      }
    }
    return null
  }

  private findDisplayForWindowMove(fromId: string, dir: 'l' | 'r'): DisplayMetrics | null {
    const managed = this.getManagedDisplaysSafe()
    if (managed.length <= 1) return null
    const adj = findAdjacentDisplay(managed, fromId, dir)
    if (adj && adj.id !== fromId) return adj
    const sorted = [...managed].sort((a, b) => {
      if (a.boundsPx.x !== b.boundsPx.x) return a.boundsPx.x - b.boundsPx.x
      if (a.boundsPx.y !== b.boundsPx.y) return a.boundsPx.y - b.boundsPx.y
      return Number(!a.isPrimary) - Number(!b.isPrimary)
    })
    const startIdx = sorted.findIndex((d) => d.id === fromId)
    if (startIdx < 0) return null
    const step = dir === 'r' ? 1 : -1
    const next = sorted[(startIdx + step + sorted.length) % sorted.length]
    return next && next.id !== fromId ? next : null
  }

  private computeMovedFreeRect(
    bounds: SimpleRect | undefined,
    srcArea: SimpleRect,
    targetArea: SimpleRect
  ): SimpleRect {
    const minW = Math.min(320, targetArea.w)
    const minH = Math.min(240, targetArea.h)
    const rawW = bounds ? bounds.w : Math.round(targetArea.w * 0.75)
    const rawH = bounds ? bounds.h : Math.round(targetArea.h * 0.8)
    const w = Math.round(Math.max(minW, Math.min(rawW, targetArea.w)))
    const h = Math.round(Math.max(minH, Math.min(rawH, targetArea.h)))
    const relX = bounds ? bounds.x - srcArea.x : Math.round((targetArea.w - w) / 2)
    const relY = bounds ? bounds.y - srcArea.y : Math.round((targetArea.h - h) / 2)
    const clampedX = Math.round(Math.max(0, Math.min(relX, Math.max(0, targetArea.w - w))))
    const clampedY = Math.round(Math.max(0, Math.min(relY, Math.max(0, targetArea.h - h))))
    return {
      x: Math.round(targetArea.x + clampedX),
      y: Math.round(targetArea.y + clampedY),
      w,
      h,
    }
  }

  private focusDisplayFromDirection(targetId: string, dir: 'l' | 'r'): void {
    const targetMode = this.getEffectiveMode(targetId)
    if (targetMode === 'agent-deck') {
      const hasHome = this.isPrimaryDeckDisplay(targetId)
      const { enterDir } = getDeckDirections(this.deckConfig.pagerSide)
      const deck = this.getOrCreateDeck(targetId)
      this.activeDeckDisplayId = targetId
      if (deck.phase === 'expanded' && deck.pageOrder.length > 0) {
        deck.activeIndex = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
        deck.lastActiveIndex = deck.activeIndex
        this.deps.onDisplayActivity?.(targetId, 'deck-operation')
        this.applyDeckLayout(targetId, `deck:cross:${dir}`, { focusActive: true })
        return
      }
      if (dir === enterDir) {
        if (hasHome) {
          this.deckFocusHome(targetId)
          return
        }
        deck.phase = 'deck'
        deck.lastNonHomePhase = 'deck'
        deck.activeIndex = 0
        deck.lastActiveIndex = 0
        this.deps.onDisplayActivity?.(targetId, 'deck-operation')
        this.applyDeckLayout(targetId, `deck:cross:${dir}`, { focusActive: true })
        return
      }
      if (hasHome && isHomeContainerPhase(deck.phase)) {
        this.deps.onDisplayActivity?.(targetId, 'deck-operation')
        this.applyDeckLayout(targetId, `deck:cross:${dir}`, { focusActive: false })
        return
      }
      if (deck.pageOrder.length > 0) {
        deck.phase = 'deck'
        deck.lastNonHomePhase = 'deck'
        deck.activeIndex = deck.pageOrder.length - 1
        deck.lastActiveIndex = deck.activeIndex
        this.deps.onDisplayActivity?.(targetId, 'deck-operation')
        this.applyDeckLayout(targetId, `deck:cross:${dir}`, { focusActive: true })
        return
      }
      if (hasHome) {
        this.deckFocusHome(targetId)
      }
      return
    }

    if (targetMode === 'tiling') {
      const dstMax = this.maximizedByDisplay.get(targetId)
      const tree = this.trees.get(targetId)
      const picked =
        dstMax && tree?.has(dstMax) ? dstMax : this.pickEntryLeaf(targetId, dir)
      if (!picked) return
      if (dstMax && dstMax !== picked) {
        this.maximizedByDisplay.set(targetId, null)
        this.applyDwindleTree('focus-unmaximize', targetId, undefined, false)
      }
      this.focusedHwnd = picked
      this.lastFocusedByDisplay.set(targetId, picked)
      this.activeDeckDisplayId = null
      this.lastAction = `focus:${dir}`
      this.deps.onDisplayActivity?.(targetId, 'wm-operation')
      this.deps.focusWindow?.(picked)
      this.deps.emitState(this.getState())
      return
    }

    const primaryId = this.getPrimaryDisplayId()
    const visible = this.deps.listWindows().filter(
      (w) =>
        w.windowRole === 'managed' &&
        !w.isMinimized &&
        !w.isSuperagent &&
        !this.uipiRejected.has(w.hwnd) &&
        !this.isWindowParked(w.hwnd) &&
        (w.displayId ?? primaryId) === targetId
    )
    if (visible.length === 0) return
    visible.sort((a, b) =>
      dir === 'r'
        ? a.bounds.x - b.bounds.x
        : (b.bounds.x + b.bounds.w) - (a.bounds.x + a.bounds.w)
    )
    const targetWin = visible[0]
    this.focusedHwnd = targetWin.hwnd
    this.lastFocusedByDisplay.set(targetId, targetWin.hwnd)
    this.activeDeckDisplayId = null
    this.lastAction = `focus:${dir}`
    this.deps.onDisplayActivity?.(targetId, 'wm-operation')
    this.deps.focusWindow?.(targetWin.hwnd)
    this.deps.emitState(this.getState())
  }

  deckNavigate(dir: 'l' | 'r', displayId?: string): DeckState {
    this.clearForegroundSettleTimer()
    const id = this.resolveNavDisplayId(displayId)
    if (this.getEffectiveMode(id) !== 'agent-deck') return this.buildDeckState(id, false)
    const deck = this.getOrCreateDeck(id)
    const hasHome = this.isPrimaryDeckDisplay(id)
    const prevPhase = !hasHome && isHomeContainerPhase(deck.phase) ? 'deck' : deck.phase
    const { returnDir } = getDeckDirections(this.deckConfig.pagerSide)
    const res = reduceDeckNavigation(
      {
        phase: prevPhase,
        pageOrder: deck.pageOrder,
        activeIndex: deck.activeIndex,
        lastActiveIndex: deck.lastActiveIndex,
      },
      { type: 'nav', dir },
      this.deckConfig,
      { hasHome, lastNonHomePhase: deck.lastNonHomePhase }
    )
    if (res.hitEdge) {
      const allowCyclicFallback = !(isHomeContainerPhase(prevPhase) && dir === returnDir)
      const target = this.findCrossMonitorTarget(id, dir, allowCyclicFallback)
      if (target) {
        this.focusDisplayFromDirection(target.id, dir)
        return this.buildDeckState(target.id, false)
      }
    }
    if (!res.changed) return this.buildDeckState(id, false)
    if (prevPhase !== 'home' && res.phase === 'home') {
      deck.lastPreHomePhase = prevPhase
      if (prevPhase === 'deck' || prevPhase === 'expanded') {
        deck.lastNonHomePhase = prevPhase
      }
    }
    deck.phase = res.phase
    deck.pageOrder = res.pageOrder
    deck.activeIndex = res.activeIndex
    deck.lastActiveIndex = res.lastActiveIndex
    if (res.phase === 'deck' || res.phase === 'expanded') deck.lastNonHomePhase = res.phase
    this.activeDeckDisplayId = id
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    const animating = prevPhase === 'home' && res.phase === 'deck'
    return this.applyDeckLayout(id, `deck:nav:${dir}`, {
      animating,
      animateSlide: prevPhase === 'desktop',
      focusActive: !isHomeContainerPhase(res.phase) && res.phase !== 'desktop',
    })
  }

  deckExpandActive(displayId?: string): DeckState {
    const id = this.resolveNavDisplayId(displayId)
    if (this.getEffectiveMode(id) !== 'agent-deck') return this.buildDeckState(id, false)
    const deck = this.getOrCreateDeck(id)
    const prevPhase = deck.phase
    const hasHome = this.isPrimaryDeckDisplay(id)
    const res = reduceDeckNavigation(
      {
        phase: deck.phase,
        pageOrder: deck.pageOrder,
        activeIndex: deck.activeIndex,
        lastActiveIndex: deck.lastActiveIndex,
      },
      { type: 'expand' },
      this.deckConfig,
      { hasHome }
    )
    if (!res.changed) return this.buildDeckState(id, false)
    deck.phase = res.phase
    deck.pageOrder = res.pageOrder
    deck.activeIndex = res.activeIndex
    deck.lastActiveIndex = res.lastActiveIndex
    if (res.phase === 'deck' || res.phase === 'expanded') deck.lastNonHomePhase = res.phase
    this.activeDeckDisplayId = id
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    return this.applyDeckLayout(id, res.phase === 'expanded' ? 'deck:expand' : 'deck:restore', {
      animateSlide: prevPhase === 'desktop',
      focusActive: !isHomeContainerPhase(res.phase) && res.phase !== 'desktop',
    })
  }

  deckRestoreFromExpanded(displayId?: string): DeckState {
    const id = this.resolveNavDisplayId(displayId)
    if (this.getEffectiveMode(id) !== 'agent-deck') return this.buildDeckState(id, false)
    const deck = this.getOrCreateDeck(id)
    const hasHome = this.isPrimaryDeckDisplay(id)
    const res = reduceDeckNavigation(
      {
        phase: deck.phase,
        pageOrder: deck.pageOrder,
        activeIndex: deck.activeIndex,
        lastActiveIndex: deck.lastActiveIndex,
      },
      { type: 'restore-expanded' },
      this.deckConfig,
      { hasHome }
    )
    if (!res.changed) return this.buildDeckState(id, false)
    deck.phase = res.phase
    deck.lastNonHomePhase = 'deck'
    this.activeDeckDisplayId = id
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    return this.applyDeckLayout(id, 'deck:restore', { focusActive: true })
  }

  deckParkActive(displayId?: string): DeckState {
    const id = this.resolveNavDisplayId(displayId)
    if (this.getEffectiveMode(id) !== 'agent-deck') return this.buildDeckState(id, false)
    const deck = this.getOrCreateDeck(id)
    if (deck.phase !== 'expanded' || deck.pageOrder.length === 0) {
      return this.buildDeckState(id, false)
    }
    const safeIdx = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
    const targetHwnd = deck.pageOrder[safeIdx]
    if (!targetHwnd) return this.buildDeckState(id, false)

    const hasHome = this.isPrimaryDeckDisplay(id)
    const area = this.deps.getWorkArea(id)
    const sf = this.getDisplayScaleFactor(id)
    const openEdges = this.getDeckOpenEdges(id)
    const cardLayout = computeDeckLayoutPx(
      [targetHwnd],
      0,
      'deck',
      area,
      sf,
      this.deckConfig,
      { hasHome, ...openEdges }
    )
    const canonicalCardRect = cardLayout.orderedPlacements[0]?.rectPx ?? {
      x: Math.round(area.x + 48),
      y: Math.round(area.y + 48),
      w: Math.max(480, Math.round(area.w * 0.7)),
      h: Math.max(360, Math.round(area.h * 0.8)),
    }
    const allWinsForPark = this.deps.listWindows()
    const winInfo = allWinsForPark.find((w) => w.hwnd === targetHwnd)
    const meta: DeckPageInfo = deck.metaByHwnd.get(targetHwnd) ?? {
      hwnd: targetHwnd,
      title: winInfo?.title ?? targetHwnd,
      processName: winInfo?.processName,
      iconDataUrl: winInfo?.iconDataUrl,
    }
    const restoreRectPx: SimpleRect = {
      ...(deck.savedPreDeckRects.get(targetHwnd) ?? winInfo?.bounds ?? canonicalCardRect),
    }
    const parkedSizePx = {
      w: Math.max(200, Math.round(canonicalCardRect.w)),
      h: Math.max(150, Math.round(canonicalCardRect.h)),
    }

    if (this.deps.parkWindowOffscreen) {
      this.suppressUntil = Date.now() + 300
      const parkedOk = this.deps.parkWindowOffscreen(targetHwnd, parkedSizePx)
      if (!parkedOk) {
        return this.buildDeckState(id, false)
      }
    }

    deck.pageOrder.splice(safeIdx, 1)
    deck.metaByHwnd.delete(targetHwnd)
    deck.lastAppliedRects.delete(targetHwnd)
    deck.parkedOrder.push(targetHwnd)
    deck.parkedByHwnd.set(targetHwnd, {
      hwnd: targetHwnd,
      displayId: id,
      meta,
      parkedAt: Date.now(),
      restoreRectPx,
      parkedSizePx,
    })
    deck.lastFocusedParkedHwnd = targetHwnd

    if (deck.pageOrder.length === 0) {
      deck.activeIndex = 0
      deck.lastActiveIndex = 0
      deck.phase = hasHome ? 'home' : 'deck'
      deck.lastNonHomePhase = 'deck'
      this.focusedHwnd = null
    } else {
      deck.activeIndex = Math.max(0, Math.min(safeIdx, deck.pageOrder.length - 1))
      deck.lastActiveIndex = deck.activeIndex
      deck.phase = 'deck'
      deck.lastNonHomePhase = 'deck'
    }
    this.activeDeckDisplayId = id
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    const state = this.applyDeckLayout(id, 'deck:park', {
      focusActive: deck.phase === 'deck' && deck.pageOrder.length > 0,
      skipFocusHome: deck.phase !== 'home',
      emit: false,
    })
    this.emitParkedChanged(id)
    this.syncWinWNeeded()
    this.deps.emitDeckState?.(this.buildDeckState(id, false))
    this.deps.emitState(this.getState())
    return state
  }

  private resolveParkedDisplayForFocus(displayId?: string): string | null {
    if (displayId) {
      const d = this.deckByDisplay.get(displayId)
      if (d && d.parkedOrder.length > 0) return displayId
    }
    const navId = this.resolveNavDisplayId(displayId)
    const navDeck = this.deckByDisplay.get(navId)
    if (navDeck && navDeck.parkedOrder.length > 0) return navId
    for (const [id, d] of this.deckByDisplay) {
      if (d.parkedOrder.length > 0) return id
    }
    return null
  }

  private captureParkedPreviousFocus(targetDisplayId: string): ParkedPreviousFocus {
    const provided = this.deps.getParkedPreviousFocus?.()
    if (provided) return provided
    const deck = this.getOrCreateDeck(targetDisplayId)
    if (deck.phase === 'desktop') return { kind: 'desktop', displayId: targetDisplayId }
    if (isHomeContainerPhase(deck.phase) && this.isPrimaryDeckDisplay(targetDisplayId)) {
      return { kind: 'agent-home', displayId: targetDisplayId }
    }
    if (this.focusedHwnd && !this.isWindowParked(this.focusedHwnd)) {
      return {
        kind: 'window',
        hwnd: this.focusedHwnd,
        displayId: this.findDisplayForHwnd(this.focusedHwnd) ?? targetDisplayId,
      }
    }
    const activeHwnd = deck.pageOrder[deck.activeIndex]
    if (activeHwnd && !this.isWindowParked(activeHwnd)) {
      return { kind: 'window', hwnd: activeHwnd, displayId: targetDisplayId }
    }
    if (this.isPrimaryDeckDisplay(targetDisplayId)) {
      return { kind: 'agent-home', displayId: targetDisplayId }
    }
    return { kind: 'none' }
  }

  private restoreParkedFocusFallback(prev: ParkedPreviousFocus): void {
    if (this.deps.restoreParkedPreviousFocus) {
      this.deps.restoreParkedPreviousFocus(prev)
      return
    }
    if (prev.kind === 'agent-home') {
      this.focusedHwnd = null
      this.deps.focusAgentHome?.(prev.displayId)
      return
    }
    if (prev.kind === 'window') {
      const alive = this.deps
        .listWindows()
        .some((w) => w.hwnd === prev.hwnd && !w.isMinimized && !w.isSuperagent)
      if (alive) {
        this.focusedHwnd = prev.hwnd
        this.deps.focusWindow?.(prev.hwnd)
        return
      }
      const fallbackDeck = this.deckByDisplay.get(prev.displayId)
      const fallbackHwnd = fallbackDeck?.pageOrder[fallbackDeck.activeIndex]
      if (fallbackHwnd) {
        this.focusedHwnd = fallbackHwnd
        this.deps.focusWindow?.(fallbackHwnd)
      } else if (this.isPrimaryDeckDisplay(prev.displayId)) {
        this.focusedHwnd = null
        this.deps.focusAgentHome?.(prev.displayId)
      }
      return
    }
    if (prev.kind === 'desktop' && this.isPrimaryDeckDisplay(prev.displayId)) {
      this.focusedHwnd = null
    }
  }

  getParkedFocusState(): { displayId: string; hwnd: string } | null {
    return this.parkedFocusState
      ? { displayId: this.parkedFocusState.displayId, hwnd: this.parkedFocusState.hwnd }
      : null
  }

  deckFocusParkedWindow(hwnd: string, displayId?: string): boolean {
    let targetId = this.findParkedDisplayForHwnd(hwnd)
    let selectedHwnd: string | null = targetId ? hwnd : null
    if (!targetId && displayId) {
      const candidateDeck = this.deckByDisplay.get(displayId)
      if (candidateDeck && candidateDeck.parkedOrder.length > 0) {
        targetId = displayId
        selectedHwnd =
          candidateDeck.lastFocusedParkedHwnd &&
          candidateDeck.parkedByHwnd.has(candidateDeck.lastFocusedParkedHwnd)
            ? candidateDeck.lastFocusedParkedHwnd
            : candidateDeck.parkedOrder[candidateDeck.parkedOrder.length - 1]
      }
    }
    if (!targetId || !selectedHwnd) return false
    const deck = this.deckByDisplay.get(targetId)
    if (!deck || !deck.parkedByHwnd.has(selectedHwnd)) return false
    const prevFocus =
      this.parkedFocusState?.prevFocus ?? this.captureParkedPreviousFocus(targetId)
    this.parkedFocusState = { displayId: targetId, hwnd: selectedHwnd, prevFocus }
    deck.lastFocusedParkedHwnd = selectedHwnd
    this.deps.onDisplayActivity?.(targetId, 'deck-operation')
    this.emitParkedChanged(targetId)
    this.deps.emitDeckState?.(this.buildDeckState(targetId, false))
    this.deps.focusParkedWindow?.(targetId, selectedHwnd)
    return true
  }

  deckToggleParkedFocus(displayId?: string): {
    focused: boolean
    displayId: string | null
    hwnd: string | null
  } {
    if (this.parkedFocusState) {
      this.deckBlurParkedFocus(true)
      return { focused: false, displayId: null, hwnd: null }
    }
    const targetId = this.resolveParkedDisplayForFocus(displayId)
    if (!targetId) {
      return { focused: false, displayId: null, hwnd: null }
    }
    const deck = this.deckByDisplay.get(targetId)
    if (!deck || deck.parkedOrder.length === 0) {
      return { focused: false, displayId: null, hwnd: null }
    }
    const prevFocus = this.captureParkedPreviousFocus(targetId)
    const selectedHwnd =
      deck.lastFocusedParkedHwnd && deck.parkedByHwnd.has(deck.lastFocusedParkedHwnd)
        ? deck.lastFocusedParkedHwnd
        : deck.parkedOrder[deck.parkedOrder.length - 1]
    this.parkedFocusState = { displayId: targetId, hwnd: selectedHwnd, prevFocus }
    deck.lastFocusedParkedHwnd = selectedHwnd
    this.deps.onDisplayActivity?.(targetId, 'deck-operation')
    this.emitParkedChanged(targetId)
    this.deps.emitDeckState?.(this.buildDeckState(targetId, false))
    this.deps.focusParkedWindow?.(targetId, selectedHwnd)
    return { focused: true, displayId: targetId, hwnd: selectedHwnd }
  }

  deckStepParkedFocus(delta: number, displayId?: string): string | null {
    const targetId =
      this.parkedFocusState?.displayId ?? this.resolveParkedDisplayForFocus(displayId)
    if (!targetId) return null
    const deck = this.deckByDisplay.get(targetId)
    if (!deck || deck.parkedOrder.length === 0) return null
    const step = delta >= 0 ? 1 : -1
    const curHwnd = this.parkedFocusState?.hwnd ?? deck.lastFocusedParkedHwnd
    const curIdx = curHwnd ? deck.parkedOrder.indexOf(curHwnd) : -1
    const nextIdx =
      curIdx >= 0
        ? (curIdx + step + deck.parkedOrder.length) % deck.parkedOrder.length
        : deck.parkedOrder.length - 1
    const nextHwnd = deck.parkedOrder[nextIdx]
    const prevFocus =
      this.parkedFocusState?.prevFocus ?? this.captureParkedPreviousFocus(targetId)
    this.parkedFocusState = { displayId: targetId, hwnd: nextHwnd, prevFocus }
    deck.lastFocusedParkedHwnd = nextHwnd
    this.deps.onDisplayActivity?.(targetId, 'deck-operation')
    this.emitParkedChanged(targetId)
    this.deps.emitDeckState?.(this.buildDeckState(targetId, false))
    this.deps.focusParkedWindow?.(targetId, nextHwnd)
    return nextHwnd
  }

  deckBlurParkedFocus(restorePrev = false): void {
    const prev = this.parkedFocusState
    if (!prev) return
    this.parkedFocusState = null
    this.emitParkedChanged(prev.displayId)
    this.deps.emitDeckState?.(this.buildDeckState(prev.displayId, false))
    if (restorePrev) {
      if (prev.prevFocus.kind !== 'none' && prev.prevFocus.displayId) {
        this.deps.onDisplayActivity?.(prev.prevFocus.displayId, 'deck-operation')
      }
      this.restoreParkedFocusFallback(prev.prevFocus)
    }
  }

  deckUnpark(hwnd?: string, displayId?: string): DeckState {
    let targetDisplayId: string | null = null
    let targetHwnd: string | null = hwnd ?? null
    if (targetHwnd) {
      targetDisplayId = this.findParkedDisplayForHwnd(targetHwnd)
    } else if (this.parkedFocusState) {
      targetDisplayId = this.parkedFocusState.displayId
      targetHwnd = this.parkedFocusState.hwnd
    } else {
      const candidateId = this.resolveParkedDisplayForFocus(displayId)
      if (candidateId) {
        const d = this.deckByDisplay.get(candidateId)
        if (d && d.parkedOrder.length > 0) {
          targetDisplayId = candidateId
          targetHwnd =
            d.lastFocusedParkedHwnd && d.parkedByHwnd.has(d.lastFocusedParkedHwnd)
              ? d.lastFocusedParkedHwnd
              : d.parkedOrder[d.parkedOrder.length - 1]
        }
      }
    }
    if (!targetDisplayId || !targetHwnd) {
      return this.buildDeckState(displayId ?? this.getPrimaryDisplayId(), false)
    }
    const deck = this.deckByDisplay.get(targetDisplayId)
    const entry = deck?.parkedByHwnd.get(targetHwnd)
    if (!deck || !entry) {
      return this.buildDeckState(targetDisplayId, false)
    }

    if (this.parkedFocusState?.hwnd === targetHwnd) {
      this.parkedFocusState = null
    }
    deck.parkedOrder = deck.parkedOrder.filter((h) => h !== targetHwnd)
    deck.parkedByHwnd.delete(targetHwnd)
    if (deck.lastFocusedParkedHwnd === targetHwnd) {
      deck.lastFocusedParkedHwnd = deck.parkedOrder[deck.parkedOrder.length - 1] ?? null
    }

    const hasHome = this.isPrimaryDeckDisplay(targetDisplayId)
    const prevPhase = !hasHome && isHomeContainerPhase(deck.phase) ? 'deck' : deck.phase
    const plan = computeDeckUnparkPlan(prevPhase, deck.activeIndex, deck.pageOrder.length)

    if (plan.restoreCurrentFirst) {
      // 先将当前放大的卡片切回 deck 尺寸，再插入到其前面并放大插回的卡片
      deck.phase = 'deck'
      deck.lastNonHomePhase = 'deck'
      this.applyDeckLayout(targetDisplayId, 'deck:unpark-restore-current', {
        focusActive: false,
        skipFocusHome: true,
        emit: false,
      })
    }

    deck.pageOrder.splice(plan.insertIndex, 0, targetHwnd)
    deck.metaByHwnd.set(targetHwnd, entry.meta)
    deck.savedPreDeckRects.set(targetHwnd, { ...entry.restoreRectPx })
    deck.activeIndex = plan.insertIndex
    deck.lastActiveIndex = plan.insertIndex
    deck.phase = plan.nextPhase
    deck.lastNonHomePhase = plan.nextPhase
    this.activeDeckDisplayId = targetDisplayId
    this.deps.onDisplayActivity?.(targetDisplayId, 'deck-operation')

    const state = this.applyDeckLayout(
      targetDisplayId,
      plan.nextPhase === 'expanded' ? 'deck:unpark-expand' : 'deck:unpark',
      {
        animating: !plan.restoreCurrentFirst && hasHome && isHomeContainerPhase(prevPhase),
        animateSlide: !plan.restoreCurrentFirst && prevPhase === 'desktop',
        focusActive: true,
        emit: false,
      }
    )
    this.emitParkedChanged(targetDisplayId)
    this.syncWinWNeeded()
    this.deps.emitDeckState?.(this.buildDeckState(targetDisplayId, state.animating))
    this.deps.emitState(this.getState())
    return this.buildDeckState(targetDisplayId, state.animating)
  }

  deckFocusHome(_displayId?: string): DeckState {
    this.clearForegroundSettleTimer()
    if (this.parkedFocusState) {
      this.deckBlurParkedFocus(false)
    }
    const primaryId = this.getPrimaryDisplayId()
    if (this.getEffectiveMode(primaryId) !== 'agent-deck') {
      return this.buildDeckState(primaryId, false)
    }
    const deck = this.getOrCreateDeck(primaryId)
    const prevPhase = deck.phase
    const res = reduceDeckNavigation(
      {
        phase: deck.phase,
        pageOrder: deck.pageOrder,
        activeIndex: deck.activeIndex,
        lastActiveIndex: deck.lastActiveIndex,
      },
      { type: 'focus-home' },
      this.deckConfig,
      { hasHome: true }
    )
    if (prevPhase !== 'home') {
      deck.lastPreHomePhase = prevPhase
      if (prevPhase === 'deck' || prevPhase === 'expanded') {
        deck.lastNonHomePhase = prevPhase
      }
    }
    deck.phase = 'home'
    deck.activeIndex = res.activeIndex
    deck.lastActiveIndex = res.lastActiveIndex
    this.focusedHwnd = null
    this.activeDeckDisplayId = primaryId
    this.deps.onDisplayActivity?.(primaryId, 'deck-operation')
    return this.applyDeckLayout(primaryId, 'deck:home', {
      animateSlide: prevPhase === 'desktop',
      focusActive: false,
    })
  }

  deckReturnFromHome(options?: {
    displayId?: string
    phase?: 'router-viewer' | 'deck' | 'expanded' | 'desktop'
    hwnd?: string
    focusActive?: boolean
  }): { returned: boolean; phase: DeckPhase; state: DeckState } {
    this.clearForegroundSettleTimer()
    const primaryId = this.getPrimaryDisplayId()
    if (this.getEffectiveMode(primaryId) !== 'agent-deck') {
      return { returned: false, phase: 'home', state: this.buildDeckState(primaryId, false) }
    }
    const deck = this.getOrCreateDeck(primaryId)
    const focusActive = options?.focusActive !== false
    const requestedPhase = options?.phase ?? deck.lastPreHomePhase

    if (requestedPhase === 'router-viewer') {
      deck.phase = 'router-viewer'
      this.focusedHwnd = null
      this.activeDeckDisplayId = primaryId
      this.deps.onDisplayActivity?.(primaryId, 'deck-operation')
      const state = this.applyDeckLayout(primaryId, 'deck:return-router-viewer', {
        focusActive: false,
        skipFocusHome: !focusActive,
      })
      return { returned: true, phase: 'router-viewer', state }
    }

    if (requestedPhase === 'desktop') {
      deck.lastPreDesktopPhase = 'home'
      deck.phase = 'desktop'
      this.focusedHwnd = null
      if (focusActive) {
        this.activeDeckDisplayId = primaryId
        this.deps.onDisplayActivity?.(primaryId, 'deck-operation')
      }
      const state = this.applyDeckLayout(primaryId, 'deck:return-desktop', {
        animating: focusActive,
        animateSlide: focusActive,
        focusActive: false,
        skipFocusHome: true,
      })
      return { returned: true, phase: 'desktop', state }
    }

    const desiredDeckPhase: 'deck' | 'expanded' =
      requestedPhase === 'expanded'
        ? 'expanded'
        : requestedPhase === 'deck'
          ? 'deck'
          : deck.lastNonHomePhase

    if (options?.hwnd) {
      let idx = deck.pageOrder.indexOf(options.hwnd)
      if (idx >= 0) {
        if (desiredDeckPhase === 'expanded' && idx > 0) {
          const [targetHwnd] = deck.pageOrder.splice(idx, 1)
          deck.pageOrder.unshift(targetHwnd)
          idx = 0
        }
        deck.activeIndex = idx
        deck.lastActiveIndex = idx
      } else if (deck.pageOrder.length === 0) {
        return { returned: false, phase: deck.phase, state: this.buildDeckState(primaryId, false) }
      } else {
        deck.activeIndex = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
        deck.lastActiveIndex = Math.max(0, Math.min(deck.lastActiveIndex, deck.pageOrder.length - 1))
      }
    } else {
      if (deck.pageOrder.length === 0) {
        return { returned: false, phase: deck.phase, state: this.buildDeckState(primaryId, false) }
      }
      if (this.deckConfig.rememberLastPage) {
        deck.activeIndex = Math.max(0, Math.min(deck.lastActiveIndex, deck.pageOrder.length - 1))
      } else {
        deck.activeIndex = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
      }
    }

    deck.phase = desiredDeckPhase
    deck.lastNonHomePhase = desiredDeckPhase
    if (focusActive) {
      this.activeDeckDisplayId = primaryId
      this.deps.onDisplayActivity?.(primaryId, 'deck-operation')
    }
    const state = this.applyDeckLayout(primaryId, 'deck:return', {
      animating: desiredDeckPhase === 'deck' && focusActive,
      focusActive,
      skipFocusHome: true,
    })
    return { returned: true, phase: desiredDeckPhase, state }
  }

  deckToggleDesktop(
    displayId?: string,
    options?: { scope?: ShowDesktopScope }
  ): { active: boolean; states: DeckState[] } {
    this.clearForegroundSettleTimer()
    const scope = options?.scope ?? 'all'
    const targetIds =
      scope === 'active-monitor'
        ? [this.resolveNavDisplayId(displayId)].filter(
            (id) => this.getEffectiveMode(id) === 'agent-deck'
          )
        : this.getManagedDisplayIds().filter(
            (id) => this.getEffectiveMode(id) === 'agent-deck'
          )

    if (targetIds.length === 0) {
      return { active: false, states: [] }
    }

    const activeTarget = displayId && targetIds.includes(displayId)
      ? displayId
      : (() => {
          const navId = this.resolveNavDisplayId(displayId)
          return targetIds.includes(navId) ? navId : targetIds[0]
        })()
    this.deps.onDisplayActivity?.(activeTarget, 'deck-operation')

    const anyInDesktop = targetIds.some((id) => this.getOrCreateDeck(id).phase === 'desktop')
    const states: DeckState[] = []

    if (anyInDesktop) {
      for (const id of targetIds) {
        const deck = this.getOrCreateDeck(id)
        if (deck.phase !== 'desktop') {
          states.push(this.buildDeckState(id, false))
          continue
        }
        const hasHome = this.isPrimaryDeckDisplay(id)
        let targetPhase: DeckPhase = hasHome ? deck.lastPreDesktopPhase : 'deck'
        if (hasHome && !isHomeContainerPhase(targetPhase) && deck.pageOrder.length === 0) {
          targetPhase = 'home'
        }
        deck.phase = targetPhase
        if (targetPhase === 'home') {
          deck.lastPreHomePhase = 'desktop'
        } else if (targetPhase === 'deck' || targetPhase === 'expanded') {
          deck.lastNonHomePhase = targetPhase
        }
        const st = this.applyDeckLayout(id, 'deck:desktop-restore', {
          animateSlide: true,
          focusActive: id === activeTarget && !isHomeContainerPhase(targetPhase),
          skipFocusHome: id !== activeTarget || !isHomeContainerPhase(targetPhase),
        })
        states.push(st)
      }
      return { active: false, states }
    }

    for (const id of targetIds) {
      const deck = this.getOrCreateDeck(id)
      const prevPhase = deck.phase
      deck.lastPreDesktopPhase = prevPhase === 'desktop' ? 'home' : prevPhase
      deck.phase = 'desktop'
      const st = this.applyDeckLayout(id, 'deck:desktop-show', {
        animating: this.isPrimaryDeckDisplay(id) && isHomeContainerPhase(prevPhase),
        animateSlide: true,
        focusActive: false,
        skipFocusHome: true,
      })
      states.push(st)
    }
    this.focusedHwnd = null
    return { active: true, states }
  }

  deckToggleHome(displayId?: string): DeckState {
    const id = this.resolveNavDisplayId(displayId)
    if (!this.isPrimaryDeckDisplay(id)) {
      return this.deckFocusHome(this.getPrimaryDisplayId())
    }
    if (this.getEffectiveMode(id) !== 'agent-deck') return this.buildDeckState(id, false)
    const deck = this.getOrCreateDeck(id)
    if (deck.phase !== 'home') {
      return this.deckFocusHome(id)
    }
    if (deck.pageOrder.length === 0) {
      return this.deckFocusHome(id)
    }
    deck.phase = deck.lastNonHomePhase
    if (this.deckConfig.rememberLastPage) {
      deck.activeIndex = Math.max(0, Math.min(deck.lastActiveIndex, deck.pageOrder.length - 1))
    }
    this.activeDeckDisplayId = id
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    return this.applyDeckLayout(id, 'deck:resume', {
      animating: deck.phase === 'deck',
      focusActive: true,
    })
  }

  deckJumpToPage(hwnd: string, displayId?: string): DeckState {
    this.clearForegroundSettleTimer()
    if (this.isWindowParked(hwnd)) {
      return this.deckUnpark(hwnd, displayId)
    }
    const allWindows = this.deps.listWindows()
    const followerStatus = this.resolveDynamicFollowerStatus(hwnd, allWindows)
    if (followerStatus.isFollower) {
      for (const d of this.deckByDisplay.values()) {
        d.minimizedByHwnd.delete(hwnd)
        d.minimizedOrder = d.minimizedOrder.filter((h) => h !== hwnd)
      }
      const rawWin = allWindows.find((w) => w.hwnd === hwnd)
      this.suppressUntil = Date.now() + 250
      if (rawWin?.isMinimized) {
        this.deps.restoreWindow?.(hwnd)
      }
      this.lastForegroundFollowerHwnd = hwnd
      this.deps.focusWindow?.(hwnd)
      const fallbackId = this.resolveNavDisplayId(displayId)
      return this.buildDeckState(fallbackId, false)
    }
    const id =
      this.findDeckDisplayForHwnd(hwnd) ??
      this.findMinimizedDeckDisplayForHwnd(hwnd) ??
      this.resolveNavDisplayId(displayId)
    if (this.getEffectiveMode(id) !== 'agent-deck') return this.buildDeckState(id, false)
    const deck = this.getOrCreateDeck(id)
    const hasHome = this.isPrimaryDeckDisplay(id)
    const prevPhase = !hasHome && isHomeContainerPhase(deck.phase) ? 'deck' : deck.phase
    let idx = deck.pageOrder.indexOf(hwnd)
    if (idx < 0) {
      const win = allWindows.find((w) => w.hwnd === hwnd)
      const cachedMinMeta = deck.minimizedByHwnd.get(hwnd)
      const isMinimizedTarget = Boolean(win?.isMinimized || cachedMinMeta)
      if (!win || win.windowRole !== 'managed' || win.isSuperagent || this.uipiRejected.has(hwnd)) {
        deck.minimizedByHwnd.delete(hwnd)
        deck.minimizedOrder = deck.minimizedOrder.filter((h) => h !== hwnd)
        this.deps.focusWindow?.(hwnd)
        return this.buildDeckState(id, false)
      }
      if (isMinimizedTarget) {
        deck.minimizedByHwnd.delete(hwnd)
        deck.minimizedOrder = deck.minimizedOrder.filter((h) => h !== hwnd)
        if (this.deps.restoreWindow) {
          this.deps.restoreWindow(hwnd)
        } else {
          this.deps.focusWindow?.(hwnd)
        }
      }
      if (!isMinimizedTarget && !deck.savedPreDeckRects.has(hwnd)) {
        deck.savedPreDeckRects.set(hwnd, { ...win.bounds })
      }
      deck.metaByHwnd.set(hwnd, {
        hwnd: win.hwnd,
        title: win.title,
        processName: win.processName,
        iconDataUrl: win.iconDataUrl ?? cachedMinMeta?.iconDataUrl,
      })
      deck.pageOrder.push(hwnd)
      idx = deck.pageOrder.length - 1
    }
    if (isHomeContainerPhase(deck.phase)) {
      deck.phase = deck.lastNonHomePhase
    } else if (deck.phase === 'desktop') {
      deck.phase = 'deck'
      deck.lastNonHomePhase = 'deck'
    }
    if (deck.phase === 'expanded' && idx > 0) {
      const [targetHwnd] = deck.pageOrder.splice(idx, 1)
      deck.pageOrder.unshift(targetHwnd)
      idx = 0
    }
    deck.activeIndex = idx
    deck.lastActiveIndex = idx
    this.activeDeckDisplayId = id
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    const animating = hasHome && isHomeContainerPhase(prevPhase) && deck.phase === 'deck'
    return this.applyDeckLayout(id, 'deck:jump', {
      animating,
      animateSlide: prevPhase === 'desktop',
      focusActive: true,
    })
  }

  deckReorderActive(dir: 'l' | 'r', displayId?: string): boolean {
    const id = this.resolveDeckDisplayId(displayId)
    if (this.getEffectiveMode(id) !== 'agent-deck') return false
    const deck = this.getOrCreateDeck(id)
    const res = reduceDeckNavigation(
      {
        phase: deck.phase,
        pageOrder: deck.pageOrder,
        activeIndex: deck.activeIndex,
        lastActiveIndex: deck.lastActiveIndex,
      },
      { type: 'reorder', dir },
      this.deckConfig
    )
    if (res.movedOutEdge && this.hasDisplayTopology()) {
      const managed = this.getManagedDisplaysSafe()
      if (managed.length > 1) {
        const adj = findAdjacentDisplay(managed, id, res.movedOutEdge)
        const activeHwnd = deck.pageOrder[deck.activeIndex]
        if (adj && activeHwnd) {
          return this.moveWindowToDisplay(activeHwnd, adj.id)
        }
      }
    }
    if (!res.changed) return false
    deck.phase = res.phase
    deck.pageOrder = res.pageOrder
    deck.activeIndex = res.activeIndex
    deck.lastActiveIndex = res.lastActiveIndex
    if (res.phase === 'deck' || res.phase === 'expanded') {
      deck.lastNonHomePhase = res.phase
    }
    this.deps.onDisplayActivity?.(id, 'deck-operation')
    this.applyDeckLayout(id, `deck:reorder:${dir}`, { focusActive: true })
    return true
  }

  private findDisplayForHwnd(hwnd: string): string | null {
    for (const [displayId, tree] of this.trees) {
      if (tree.has(hwnd)) return displayId
    }
    return this.findDeckDisplayForHwnd(hwnd)
  }

  getEffectiveMode(displayId: string): LayoutMode | string {
    if (this.mode === 'smart-overlay') return 'smart-overlay'
    const display = this.getDisplayById(displayId)
    if (display) {
      const override = this.deps.getMonitorsConfig?.()?.perMonitor?.[display.displayKey]?.windowLayoutMode
      if (override) return override
    }
    return this.mode
  }

  private hasActiveLayout(): boolean {
    if (this.mode === 'smart-overlay') return false
    if (!this.hasDisplayTopology()) return this.mode !== 'free'
    const ids = this.getManagedDisplayIds()
    if (ids.length === 0) return this.mode !== 'free'
    return ids.some((id) => {
      const m = this.getEffectiveMode(id)
      return m !== 'free' && m !== 'smart-overlay'
    })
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
        this.isProcessGroupFollower(w.hwnd) ||
        this.floatingOverrides.has(w.hwnd) ||
        this.uipiRejected.has(w.hwnd) ||
        this.isWindowParked(w.hwnd)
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
      { id: 'agent-deck', label: '智能优先模式' },
      { id: 'smart-overlay', label: '智能叠加模式' },
      ...Array.from(this.strategies.values()).map((s) => ({ id: s.id, label: s.label })),
    ]
  }

  hasStrategy(id: string): boolean {
    return (
      id === 'free' ||
      id === 'tiling' ||
      id === 'agent-deck' ||
      id === 'smart-overlay' ||
      this.strategies.has(id)
    )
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

  suspend(): void {
    for (const displayId of Array.from(this.deckByDisplay.keys())) {
      this.restoreParkedWindowsForDisplay(displayId)
    }
    this.clearRelayoutTimer()
    this.clearRestoreSettleTimer()
  }

  private clearForegroundSettleTimer(): void {
    if (this.foregroundSettleTimer) {
      clearTimeout(this.foregroundSettleTimer)
      this.foregroundSettleTimer = null
    }
    this.pendingForegroundEvent = null
  }

  isForegroundDeferring(): boolean {
    return this.foregroundSettleTimer !== null
  }

  setWindowRules(rules: readonly WindowRule[]): WindowManagerState {
    const nextRules = normalizeWindowRules(rules)
    if (JSON.stringify(nextRules) === JSON.stringify(this.windowRules)) {
      return this.getState()
    }
    this.windowRules = nextRules
    if (this.hasActiveLayout()) {
      return this.relayout('window-rules')
    }
    return this.getState()
  }

  getWindowRules(): WindowRule[] {
    return structuredClone(this.windowRules)
  }

  getProcessGroupLeader(hwnd: string): string {
    const status = this.resolveDynamicFollowerStatus(hwnd)
    return status.isFollower ? status.leaderHwnd : hwnd
  }

  getProcessGroupFollowers(leaderHwnd: string): string[] {
    return [...(this.followersByLeader.get(leaderHwnd) ?? [])]
  }

  isProcessGroupFollower(hwnd: string): boolean {
    return this.resolveDynamicFollowerStatus(hwnd).isFollower
  }

  getHomeSuppressedHwnds(): string[] {
    return Array.from(this.homeSuppressedHwnds)
  }

  private isHwndInAnyManagedLayout(hwnd: string): boolean {
    for (const deck of this.deckByDisplay.values()) {
      if (
        deck.pageOrder.includes(hwnd) ||
        deck.minimizedByHwnd.has(hwnd) ||
        deck.parkedByHwnd.has(hwnd)
      ) {
        return true
      }
    }
    for (const tree of this.trees.values()) {
      if (tree.has(hwnd)) return true
    }
    return false
  }

  private registerFollower(followerHwnd: string, leaderHwnd: string): void {
    if (!followerHwnd || !leaderHwnd || followerHwnd === leaderHwnd) return
    const prevLeader = this.followerToLeader.get(followerHwnd)
    if (prevLeader && prevLeader !== leaderHwnd) {
      const prevList = this.followersByLeader.get(prevLeader)
      if (prevList) {
        const filtered = prevList.filter((h) => h !== followerHwnd)
        if (filtered.length > 0) this.followersByLeader.set(prevLeader, filtered)
        else this.followersByLeader.delete(prevLeader)
      }
    }
    this.followerToLeader.set(followerHwnd, leaderHwnd)
    const list = this.followersByLeader.get(leaderHwnd) ?? []
    if (!list.includes(followerHwnd)) {
      list.push(followerHwnd)
      this.followersByLeader.set(leaderHwnd, list)
    }
  }

  /**
   * 判定窗口是否为同进程组中的从窗口（Follower）：
   * - 同一进程（全局跨显示器，含最小化与离屏停靠状态）仅选举 1 个粘性主窗口（Leader）；
   * - 所有其余同进程从窗口永远不参与卡片与平铺相关逻辑，完全保持 Windows 默认窗口行为。
   */
  private resolveDynamicFollowerStatus(
    hwnd: string,
    allWindows?: readonly OsWindowInfo[]
  ): {
    isFollower: boolean
    leaderHwnd: string
    promotesToLeader: boolean
    rule: WindowRule | null
  } {
    const all = allWindows ?? this.deps.listWindows()
    const directWin = all.find((w) => w.hwnd === hwnd)
    if (!directWin) {
      const tracked = this.followerToLeader.get(hwnd)
      if (tracked && tracked !== hwnd) {
        const leaderWin = all.find((w) => w.hwnd === tracked)
        return {
          isFollower: true,
          leaderHwnd: tracked,
          promotesToLeader: false,
          rule: leaderWin ? matchWindowRule(leaderWin, this.windowRules) : null,
        }
      }
      const fallback = this.deps.resolveWindowRuleTarget?.(hwnd) ?? null
      if (fallback) {
        const rule = matchWindowRule(fallback, this.windowRules)
        const groupKey = resolveProcessGroupKey(fallback, rule)
        const leader =
          (groupKey ? this.groupLeaderByKey.get(groupKey) : undefined) ??
          fallback.rootOwnerHwnd ??
          hwnd
        if (rule?.groupByProcess || (fallback.rootOwnerHwnd && fallback.rootOwnerHwnd !== hwnd)) {
          return {
            isFollower: true,
            leaderHwnd: leader,
            promotesToLeader: false,
            rule,
          }
        }
      }
      return { isFollower: false, leaderHwnd: hwnd, promotesToLeader: false, rule: null }
    }

    if (directWin.isSuperagent || this.uipiRejected.has(hwnd)) {
      return { isFollower: false, leaderHwnd: hwnd, promotesToLeader: false, rule: null }
    }

    const rule = matchWindowRule(directWin, this.windowRules)
    const groupKey = resolveProcessGroupKey(directWin, rule)
    if (!rule || !groupKey) {
      return { isFollower: false, leaderHwnd: hwnd, promotesToLeader: false, rule }
    }

    const managedMembers = all.filter((w) => {
      if (w.windowRole !== 'managed' || w.isSuperagent || this.uipiRejected.has(w.hwnd)) {
        return false
      }
      const mRule = matchWindowRule(w, this.windowRules)
      return resolveProcessGroupKey(w, mRule) === groupKey
    })

    if (managedMembers.length === 0) {
      return {
        isFollower: directWin.windowRole !== 'managed',
        leaderHwnd: hwnd,
        promotesToLeader: false,
        rule,
      }
    }

    const prevLeader = this.groupLeaderByKey.get(groupKey)
    let bestMember = managedMembers[0]
    let bestScore = Number.NEGATIVE_INFINITY
    for (const m of managedMembers) {
      const s = scoreProcessGroupLeader(m, rule, {
        isExistingLeader: m.hwnd === prevLeader,
        isAlreadyInLayout: this.isHwndInAnyManagedLayout(m.hwnd),
      })
      if (s > bestScore) {
        bestScore = s
        bestMember = m
      }
    }

    const electedLeader = bestMember.hwnd
    if (directWin.windowRole !== 'managed' || electedLeader !== hwnd) {
      this.groupLeaderByKey.set(groupKey, electedLeader)
      this.registerFollower(hwnd, electedLeader)
      return {
        isFollower: true,
        leaderHwnd: electedLeader,
        promotesToLeader: false,
        rule,
      }
    }

    return {
      isFollower: false,
      leaderHwnd: hwnd,
      promotesToLeader: prevLeader !== undefined && prevLeader !== hwnd,
      rule,
    }
  }

  private partitionProcessGroups(
    all: readonly OsWindowInfo[]
  ): Array<{ hwnd: string; rect: SimpleRect }> {
    this.followerToLeader.clear()
    this.followersByLeader.clear()
    const liveGroupKeys = new Set<string>()
    const liveHwnds = new Set<string>()
    const managedBuckets = new Map<string, { rule: WindowRule; members: OsWindowInfo[] }>()
    const floatingBuckets = new Map<string, OsWindowInfo[]>()

    for (const w of all) {
      if (w.isSuperagent || this.uipiRejected.has(w.hwnd)) continue
      liveHwnds.add(w.hwnd)
      const rule = matchWindowRule(w, this.windowRules)
      const groupKey = resolveProcessGroupKey(w, rule)
      if (!rule || !groupKey) continue
      if (w.windowRole === 'managed') {
        let bucket = managedBuckets.get(groupKey)
        if (!bucket) {
          bucket = { rule, members: [] }
          managedBuckets.set(groupKey, bucket)
        }
        bucket.members.push(w)
      } else if (w.windowRole === 'floating') {
        let list = floatingBuckets.get(groupKey)
        if (!list) {
          list = []
          floatingBuckets.set(groupKey, list)
        }
        list.push(w)
      }
    }

    for (const [groupKey, { rule, members }] of managedBuckets) {
      liveGroupKeys.add(groupKey)
      const prevLeader = this.groupLeaderByKey.get(groupKey)
      let bestMember = members[0]
      let bestScore = Number.NEGATIVE_INFINITY
      for (const m of members) {
        const s = scoreProcessGroupLeader(m, rule, {
          isExistingLeader: m.hwnd === prevLeader,
          isAlreadyInLayout: this.isHwndInAnyManagedLayout(m.hwnd),
        })
        if (s > bestScore) {
          bestScore = s
          bestMember = m
        }
      }
      const leaderHwnd = bestMember.hwnd
      this.groupLeaderByKey.set(groupKey, leaderHwnd)
      for (const m of members) {
        if (m.hwnd === leaderHwnd) continue
        this.registerFollower(m.hwnd, leaderHwnd)
      }
    }

    for (const [groupKey, fList] of floatingBuckets) {
      const leaderHwnd = this.groupLeaderByKey.get(groupKey)
      if (!leaderHwnd || !liveGroupKeys.has(groupKey)) continue
      for (const fw of fList) {
        if (fw.hwnd !== leaderHwnd) {
          this.registerFollower(fw.hwnd, leaderHwnd)
        }
      }
    }

    for (const key of Array.from(this.groupLeaderByKey.keys())) {
      if (!liveGroupKeys.has(key)) this.groupLeaderByKey.delete(key)
    }

    // 若启动期曾临时占位为主窗的窗口（如 Project Browser）在真正主编辑器打开后降级为从窗口，
    // 将其一次性移出牌堆/停靠/最小化/平铺记录并还原初始矩形，此后永远不再参与卡片与平铺逻辑。
    const demotedRestorePlacements: Array<{ hwnd: string; rect: SimpleRect }> = []
    for (const fHwnd of this.followerToLeader.keys()) {
      this.homeSuppressedHwnds.delete(fHwnd)
      for (const [dId, deck] of this.deckByDisplay) {
        if (deck.minimizedByHwnd.has(fHwnd)) {
          deck.minimizedByHwnd.delete(fHwnd)
          deck.minimizedOrder = deck.minimizedOrder.filter((h) => h !== fHwnd)
        }
        const parkedEntry = deck.parkedByHwnd.get(fHwnd)
        if (parkedEntry) {
          deck.parkedOrder = deck.parkedOrder.filter((h) => h !== fHwnd)
          deck.parkedByHwnd.delete(fHwnd)
          deck.savedPreDeckRects.delete(fHwnd)
          if (deck.lastFocusedParkedHwnd === fHwnd) {
            deck.lastFocusedParkedHwnd = deck.parkedOrder[deck.parkedOrder.length - 1] ?? null
          }
          if (this.parkedFocusState?.hwnd === fHwnd) {
            this.parkedFocusState = null
          }
          demotedRestorePlacements.push({ hwnd: fHwnd, rect: { ...parkedEntry.restoreRectPx } })
          this.emitParkedChanged(dId)
          this.syncWinWNeeded()
        }
        const savedDeckRect = deck.savedPreDeckRects.get(fHwnd)
        if (savedDeckRect) {
          deck.savedPreDeckRects.delete(fHwnd)
          deck.lastAppliedRects.delete(fHwnd)
          demotedRestorePlacements.push({ hwnd: fHwnd, rect: { ...savedDeckRect } })
        }
      }
      const savedTilingRect = this.savedPreTilingRects.get(fHwnd)
      if (savedTilingRect) {
        this.savedPreTilingRects.delete(fHwnd)
        demotedRestorePlacements.push({ hwnd: fHwnd, rect: { ...savedTilingRect } })
      }
    }

    for (const h of Array.from(this.savedPreTilingRects.keys())) {
      if (!liveHwnds.has(h)) this.savedPreTilingRects.delete(h)
    }
    for (const h of Array.from(this.homeSuppressedHwnds)) {
      if (!liveHwnds.has(h)) this.homeSuppressedHwnds.delete(h)
    }
    if (this.lastForegroundFollowerHwnd && !liveHwnds.has(this.lastForegroundFollowerHwnd)) {
      this.lastForegroundFollowerHwnd = null
    }
    return demotedRestorePlacements
  }

  dispose(): void {
    this.clearForegroundSettleTimer()
    for (const displayId of Array.from(this.deckByDisplay.keys())) {
      this.restoreParkedWindowsForDisplay(displayId)
    }
    this.restoreDesktopPartedWindows()
    this.clearRelayoutTimer()
    if (this.dockRestoreTimer) {
      clearTimeout(this.dockRestoreTimer)
      this.dockRestoreTimer = null
    }
    this.resetShowDesktopState()
  }

  suppressEventsFor(ms: number): void {
    this.clearForegroundSettleTimer()
    this.suppressUntil = Math.max(this.suppressUntil, Date.now() + ms)
    this.clearRelayoutTimer()
  }

  isSuppressingEvents(): boolean {
    return Date.now() < this.suppressUntil
  }

  private resolveFocusedDisplayId(): string | null {
    if (this.focusedHwnd) {
      const d = this.findDisplayForHwnd(this.focusedHwnd)
      if (d) return d
    }
    const fg = this.deps
      .listWindows()
      .find(
        (w) =>
          w.isForeground &&
          !w.isSuperagent &&
          w.windowRole === 'managed' &&
          !this.isProcessGroupFollower(w.hwnd) &&
          !this.isWindowParked(w.hwnd)
      )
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
    this.cancelDeckSlide()
    this.resetShowDesktopState()
    const managedIds = this.getManagedDisplayIds()
    const prevEffectiveByDisplay = new Map<string, LayoutMode | string>()
    for (const id of managedIds) {
      prevEffectiveByDisplay.set(id, this.getEffectiveMode(id))
    }
    const nextMode = this.hasStrategy(mode) ? mode : 'free'
    this.mode = nextMode
    this.maximizedByDisplay.clear()
    this.lastAction = `layout:${nextMode}`

    for (const id of managedIds) {
      const wasDeck = prevEffectiveByDisplay.get(id) === 'agent-deck'
      const nowMode = this.getEffectiveMode(id)
      if (wasDeck && nowMode !== 'agent-deck') {
        this.deactivateDeckDisplay(id, nowMode)
      }
    }

    const anyDeck = managedIds.some((id) => this.getEffectiveMode(id) === 'agent-deck')
    if (anyDeck) {
      for (const id of managedIds) {
        if (this.getEffectiveMode(id) === 'agent-deck' && prevEffectiveByDisplay.get(id) !== 'agent-deck') {
          const deck = this.getOrCreateDeck(id)
          deck.phase = this.isPrimaryDeckDisplay(id) ? 'home' : 'deck'
        }
      }
    }

    const anyActive =
      nextMode !== 'smart-overlay' &&
      managedIds.some((id) => {
        const m = this.getEffectiveMode(id)
        return m !== 'free' && m !== 'smart-overlay'
      })
    if (anyActive) {
      return this.relayout(`mode-change:${nextMode}`)
    }
    if (nextMode === 'smart-overlay') {
      this.trees.clear()
      this.maximizedByDisplay.clear()
    }
    this.managedCount = 0
    this.managedCountByDisplay.clear()
    this.clearSnapPreview()
    this.deps.emitState(this.getState())
    return this.getState()
  }

  toggleFloating(hwnd: string): WindowManagerState {
    const activityDisplayId =
      this.findDisplayForHwnd(hwnd) ??
      this.deps.listWindows().find((w) => w.hwnd === hwnd)?.displayId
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
    if (activityDisplayId) {
      this.deps.onDisplayActivity?.(activityDisplayId, 'wm-operation')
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
    if (this.focusedHwnd) {
      if (!requireInTree || this.findDisplayForHwnd(this.focusedHwnd) !== null) {
        return this.focusedHwnd
      }
    }
    const all = this.deps.listWindows()
    const fg = all.find(
      (w) =>
        w.isForeground &&
        !w.isSuperagent &&
        w.windowRole === 'managed' &&
        !this.resolveDynamicFollowerStatus(w.hwnd, all).isFollower
    )
    if (fg) {
      if (!requireInTree || this.findDisplayForHwnd(fg.hwnd) !== null) {
        this.focusedHwnd = fg.hwnd
        const d = this.findDisplayForHwnd(fg.hwnd)
        if (d) this.lastFocusedByDisplay.set(d, fg.hwnd)
        return fg.hwnd
      }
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
      if (
        !(
          result.applied.length === 0 &&
          result.failed.length === placements.length &&
          placements.length > 1
        )
      ) {
        for (const badHwnd of result.failed) {
          this.uipiRejected.add(badHwnd)
          tree.remove(badHwnd)
          if (maximized === badHwnd) {
            maximized = null
            this.maximizedByDisplay.set(displayId, null)
          }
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

  cycleActiveWindowToBottom(displayId?: string): string | null {
    this.clearForegroundSettleTimer()
    const activeDisplayId = this.resolveNavDisplayId(displayId)
    const activeMode = this.getEffectiveMode(activeDisplayId)
    if (activeMode === 'agent-deck') {
      const deck = this.getOrCreateDeck(activeDisplayId)
      const hasHome = this.isPrimaryDeckDisplay(activeDisplayId)
      const prevPhase = !hasHome && isHomeContainerPhase(deck.phase) ? 'deck' : deck.phase
      const prevActiveHwnd = deck.pageOrder[deck.activeIndex] ?? null
      const res = reduceDeckNavigation(
        {
          phase: prevPhase,
          pageOrder: deck.pageOrder,
          activeIndex: deck.activeIndex,
          lastActiveIndex: deck.lastActiveIndex,
        },
        { type: 'cycle-bottom' },
        this.deckConfig,
        { hasHome, lastNonHomePhase: deck.lastNonHomePhase }
      )
      if (!res.changed) return deck.pageOrder[deck.activeIndex] ?? null
      deck.phase = res.phase
      deck.pageOrder = res.pageOrder
      deck.activeIndex = res.activeIndex
      deck.lastActiveIndex = res.lastActiveIndex
      if (res.phase === 'deck' || res.phase === 'expanded') deck.lastNonHomePhase = res.phase
      this.activeDeckDisplayId = activeDisplayId
      this.deps.onDisplayActivity?.(activeDisplayId, 'deck-operation')
      const nextActiveHwnd = deck.pageOrder[deck.activeIndex] ?? null
      if (
        prevActiveHwnd &&
        nextActiveHwnd &&
        prevActiveHwnd !== nextActiveHwnd &&
        !isHomeContainerPhase(prevPhase) &&
        prevPhase !== 'desktop'
      ) {
        this.deps.demoteWindowInMru?.(prevActiveHwnd)
      }
      const state = this.applyDeckLayout(activeDisplayId, 'deck:cycle-bottom', {
        animateSlide: false,
        focusActive: true,
      })
      return state.activeHwnd ?? nextActiveHwnd
    }

    const all = this.deps.listWindows()
    const eligible = all.filter(
      (w) =>
        !w.isMinimized &&
        !w.isSuperagent &&
        w.windowRole === 'managed' &&
        !this.uipiRejected.has(w.hwnd) &&
        !this.resolveDynamicFollowerStatus(w.hwnd, all).isFollower
    )
    if (eligible.length < 2) return null

    const onDisplay = activeDisplayId
      ? eligible.filter((w) => w.displayId === activeDisplayId)
      : eligible
    const candidates = onDisplay.length >= 2 ? onDisplay : eligible

    const liveFg = this.deps.getForegroundHwnd?.() ?? null
    const curHwnd =
      (liveFg && candidates.some((w) => w.hwnd === liveFg) ? liveFg : null) ??
      candidates.find((w) => w.isForeground)?.hwnd ??
      (this.focusedHwnd && candidates.some((w) => w.hwnd === this.focusedHwnd)
        ? this.focusedHwnd
        : null) ??
      candidates[0].hwnd
    const curIdx = Math.max(0, candidates.findIndex((w) => w.hwnd === curHwnd))
    const nextHwnd = candidates[(curIdx + 1) % candidates.length].hwnd
    const others = candidates.filter((w) => w.hwnd !== curHwnd)
    const anchorHwnd = others[others.length - 1]?.hwnd
    if (!anchorHwnd || nextHwnd === curHwnd) return null

    const curDisplayId =
      candidates.find((w) => w.hwnd === curHwnd)?.displayId ?? activeDisplayId
    const nextDisplayId =
      candidates.find((w) => w.hwnd === nextHwnd)?.displayId ?? activeDisplayId
    if (activeMode === 'tiling' || this.getEffectiveMode(curDisplayId) === 'tiling') {
      const curMax = this.maximizedByDisplay.get(curDisplayId)
      if (curMax === curHwnd) {
        this.maximizedByDisplay.set(curDisplayId, null)
        this.applyDwindleTree('focus-unmaximize', curDisplayId, undefined, false)
      }
      if (nextDisplayId !== curDisplayId) {
        const nextMax = this.maximizedByDisplay.get(nextDisplayId)
        if (nextMax && nextMax !== nextHwnd) {
          this.maximizedByDisplay.set(nextDisplayId, null)
          this.applyDwindleTree('focus-unmaximize', nextDisplayId, undefined, false)
        }
      }
    }

    this.deps.placeWindowAfter?.(curHwnd, anchorHwnd)
    this.deps.demoteWindowInMru?.(curHwnd)
    this.deps.focusWindow?.(nextHwnd)
    this.focusedHwnd = nextHwnd
    this.lastFocusedByDisplay.set(nextDisplayId, nextHwnd)
    this.lastAction = 'cycle-bottom'
    this.deps.onDisplayActivity?.(nextDisplayId, 'wm-operation')
    this.deps.emitState(this.getState())
    return nextHwnd
  }

  moveFocus(dir: HyprDirection): string | null {
    const activeDisplayId = this.resolveNavDisplayId()
    const activeMode = this.getEffectiveMode(activeDisplayId)
    if (activeMode === 'agent-deck') {
      if (dir === 'l' || dir === 'r') {
        const st = this.deckNavigate(dir, activeDisplayId)
        return st.activeHwnd ?? this.focusedHwnd ?? null
      }
      if (dir === 'u') {
        const deck = this.getOrCreateDeck(activeDisplayId)
        if (deck.phase === 'expanded' && deck.pageOrder.length > 0) {
          const st = this.deckParkActive(activeDisplayId)
          return st.activeHwnd ?? null
        }
        const st = this.deckExpandActive(activeDisplayId)
        return st.activeHwnd ?? null
      }
      const st = this.deckRestoreFromExpanded(activeDisplayId)
      return st.activeHwnd ?? null
    }
    if (activeMode !== 'tiling') {
      if ((dir === 'l' || dir === 'r') && this.hasDisplayTopology()) {
        const target = this.findCrossMonitorTarget(activeDisplayId, dir, false)
        if (target) {
          this.focusDisplayFromDirection(target.id, dir)
          return this.focusedHwnd ?? null
        }
      }
      return null
    }
    const tilingActive = this.resolveActiveHwnd(true)
    if (!tilingActive) return null
    const tilingDisplayId = this.findDisplayForHwnd(tilingActive) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(tilingDisplayId) !== 'tiling') return null
    const srcTree = this.getOrCreateTree(tilingDisplayId)
    const srcArea = this.deps.getWorkArea(tilingDisplayId)
    let neighbor = srcTree.findNeighbor(tilingActive, dir, srcArea)
    let neighborDisplayId = tilingDisplayId
    if (!neighbor) {
      const managed = this.getManagedDisplaysSafe()
      if (managed.length > 1) {
        const adj = findAdjacentDisplay(managed, tilingDisplayId, dir)
        if (adj && this.getEffectiveMode(adj.id) === 'tiling') {
          const adjTree = this.trees.get(adj.id)
          if (adjTree && adjTree.size() > 0) {
            const dstMax = this.maximizedByDisplay.get(adj.id)
            const srcRect = srcTree.computeRects(srcArea)[tilingActive]
            const picked =
              dstMax && adjTree.has(dstMax) ? dstMax : this.pickEntryLeaf(adj.id, dir, srcRect)
            if (picked) {
              neighbor = picked
              neighborDisplayId = adj.id
            }
          }
        } else if (dir === 'l' || dir === 'r') {
          const target = this.findCrossMonitorTarget(tilingDisplayId, dir, false)
          if (target) {
            this.lastFocusedByDisplay.set(tilingDisplayId, tilingActive)
            this.focusDisplayFromDirection(target.id, dir)
            return this.focusedHwnd ?? null
          }
        }
      }
    }
    if (!neighbor) return null

    const srcMax = this.maximizedByDisplay.get(tilingDisplayId)
    if (neighborDisplayId === tilingDisplayId && srcMax && srcMax !== neighbor) {
      this.maximizedByDisplay.set(tilingDisplayId, null)
      this.applyDwindleTree('focus-unmaximize', tilingDisplayId, undefined, false)
    }
    if (neighborDisplayId !== tilingDisplayId) {
      const dstMax = this.maximizedByDisplay.get(neighborDisplayId)
      if (dstMax && dstMax !== neighbor) {
        this.maximizedByDisplay.set(neighborDisplayId, null)
        this.applyDwindleTree('focus-unmaximize', neighborDisplayId, undefined, false)
      }
    }
    this.focusedHwnd = neighbor
    this.lastFocusedByDisplay.set(neighborDisplayId, neighbor)
    if (neighborDisplayId !== tilingDisplayId) {
      this.lastFocusedByDisplay.set(tilingDisplayId, tilingActive)
    }
    this.lastAction = `focus:${dir}`
    this.deps.onDisplayActivity?.(neighborDisplayId, 'wm-operation')
    this.deps.focusWindow?.(neighbor)
    this.deps.emitState(this.getState())
    return neighbor
  }

  swapWindow(dir: HyprDirection): boolean {
    const active = this.resolveActiveHwnd(false)
    const srcDisplayId =
      (active ? this.findDisplayForHwnd(active) : null) ??
      this.resolveNavDisplayId()
    if (this.getEffectiveMode(srcDisplayId) === 'agent-deck') {
      if (dir === 'l' || dir === 'r') {
        return this.deckReorderActive(dir, srcDisplayId)
      }
      if ((dir === 'u' || dir === 'd') && this.hasDisplayTopology()) {
        const deck = this.getOrCreateDeck(srcDisplayId)
        const activeHwnd =
          !isHomeContainerPhase(deck.phase) && deck.phase !== 'desktop'
            ? deck.pageOrder[deck.activeIndex]
            : undefined
        if (activeHwnd) {
          const adj = findAdjacentDisplay(this.getManagedDisplaysSafe(), srcDisplayId, dir)
          if (adj) return this.moveWindowToDisplay(activeHwnd, adj.id)
        }
      }
      return false
    }
    const tilingActive = this.resolveActiveHwnd(true)
    if (!tilingActive) return false
    const tilingDisplayId = this.findDisplayForHwnd(tilingActive) ?? this.getPrimaryDisplayId()
    if (this.getEffectiveMode(tilingDisplayId) !== 'tiling') return false
    const srcTree = this.getOrCreateTree(tilingDisplayId)
    const swapped = srcTree.swapInDirection(tilingActive, dir, this.deps.getWorkArea(tilingDisplayId))
    if (swapped) {
      if (this.maximizedByDisplay.get(tilingDisplayId)) {
        this.maximizedByDisplay.set(tilingDisplayId, null)
      }
      this.focusedHwnd = tilingActive
      this.lastFocusedByDisplay.set(tilingDisplayId, tilingActive)
      this.deps.onDisplayActivity?.(tilingDisplayId, 'wm-operation')
      this.applyDwindleTree(`swap:${dir}`, tilingDisplayId)
      return true
    }
    if (this.hasDisplayTopology()) {
      const tilingDisplays = this.getManagedDisplaysSafe().filter(
        (d) => this.getEffectiveMode(d.id) === 'tiling'
      )
      if (tilingDisplays.length > 1) {
        const adj = findAdjacentDisplay(tilingDisplays, tilingDisplayId, dir)
        if (adj) return this.moveWindowToDisplay(tilingActive, adj.id)
      }
    }
    return false
  }

  moveActiveWindowToDisplay(dir: 'l' | 'r'): boolean {
    if (!this.hasDisplayTopology() || this.parkedFocusState) return false
    const managed = this.getManagedDisplaysSafe()
    if (managed.length <= 1) return false
    const managedIds = new Set(managed.map((d) => d.id))
    const allWindows = this.deps.listWindows()
    const primaryId = this.getPrimaryDisplayId()
    const anyLiveForeground = allWindows.some((w) => w.isForeground)
    const fgAnyExternal = allWindows.find(
      (w) =>
        w.isForeground &&
        !w.isSuperagent &&
        (w.windowRole === 'managed' || w.windowRole === 'floating') &&
        !w.isMinimized &&
        !this.uipiRejected.has(w.hwnd) &&
        !this.isWindowParked(w.hwnd)
    )
    if (fgAnyExternal?.displayId && !managedIds.has(fgAnyExternal.displayId)) return false

    // 若当前前台是从窗口（与默认 Windows 浮窗一致），仅按自由窗口将其平移至目标显示器，不加入任何牌堆或平铺树
    const focusedFollowerCandidate =
      fgAnyExternal && this.resolveDynamicFollowerStatus(fgAnyExternal.hwnd, allWindows).isFollower
        ? fgAnyExternal
        : !anyLiveForeground && this.lastForegroundFollowerHwnd
          ? allWindows.find(
              (w) =>
                w.hwnd === this.lastForegroundFollowerHwnd &&
                !w.isSuperagent &&
                !w.isMinimized &&
                !this.uipiRejected.has(w.hwnd) &&
                !this.isWindowParked(w.hwnd) &&
                this.resolveDynamicFollowerStatus(w.hwnd, allWindows).isFollower
            )
          : undefined
    if (focusedFollowerCandidate) {
      const followerSrcId = focusedFollowerCandidate.displayId ?? primaryId
      if (!managedIds.has(followerSrcId)) return false
      const followerTarget = this.findDisplayForWindowMove(followerSrcId, dir)
      if (!followerTarget || followerTarget.id === followerSrcId) return false
      return this.moveWindowToDisplay(focusedFollowerCandidate.hwnd, followerTarget.id)
    }

    const fgExternal =
      fgAnyExternal && fgAnyExternal.windowRole === 'managed' ? fgAnyExternal : undefined
    const srcDisplayId = this.resolveNavDisplayId()
    if (!managedIds.has(srcDisplayId)) return false
    const target = this.findDisplayForWindowMove(srcDisplayId, dir)
    if (!target || target.id === srcDisplayId) return false
    const srcMode = this.getEffectiveMode(srcDisplayId)
    const isFloatingOnSrc = (candidateHwnd: string | null | undefined): candidateHwnd is string => {
      if (!candidateHwnd || !this.floatingOverrides.has(candidateHwnd)) return false
      const candidate = allWindows.find((w) => w.hwnd === candidateHwnd)
      return Boolean(
        candidate &&
          !candidate.isSuperagent &&
          candidate.windowRole === 'managed' &&
          !candidate.isMinimized &&
          !this.uipiRejected.has(candidate.hwnd) &&
          !this.isWindowParked(candidate.hwnd) &&
          (candidate.displayId ?? primaryId) === srcDisplayId
      )
    }
    let activeHwnd: string | null = null
    if (srcMode === 'agent-deck') {
      if (fgExternal && isFloatingOnSrc(fgExternal.hwnd)) {
        activeHwnd = fgExternal.hwnd
      } else {
        const deck = this.getOrCreateDeck(srcDisplayId)
        if (
          isHomeContainerPhase(deck.phase) ||
          deck.phase === 'desktop' ||
          deck.pageOrder.length === 0
        ) {
          return false
        }
        const idx = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
        activeHwnd = deck.pageOrder[idx] ?? null
      }
    } else if (srcMode === 'tiling') {
      const tree = this.trees.get(srcDisplayId)
      const lastFocused = this.lastFocusedByDisplay.get(srcDisplayId)
      if (
        this.focusedHwnd &&
        ((tree?.has(this.focusedHwnd) ?? false) || isFloatingOnSrc(this.focusedHwnd))
      ) {
        activeHwnd = this.focusedHwnd
      } else if (
        fgExternal &&
        ((tree?.has(fgExternal.hwnd) ?? false) || isFloatingOnSrc(fgExternal.hwnd))
      ) {
        activeHwnd = fgExternal.hwnd
      } else if (
        lastFocused &&
        ((tree?.has(lastFocused) ?? false) || isFloatingOnSrc(lastFocused))
      ) {
        activeHwnd = lastFocused
      } else if (tree && tree.size() > 0) {
        activeHwnd = tree.getLeafOrder()[0] ?? null
      }
    } else {
      if (fgExternal && (fgExternal.displayId ?? primaryId) === srcDisplayId) {
        activeHwnd = fgExternal.hwnd
      } else if (this.focusedHwnd) {
        const focusedWin = allWindows.find(
          (w) =>
            w.hwnd === this.focusedHwnd &&
            !w.isSuperagent &&
            w.windowRole === 'managed' &&
            !w.isMinimized &&
            !this.uipiRejected.has(w.hwnd) &&
            !this.isWindowParked(w.hwnd) &&
            (w.displayId ?? primaryId) === srcDisplayId
        )
        activeHwnd = focusedWin?.hwnd ?? null
      }
    }
    if (!activeHwnd) return false
    return this.moveWindowToDisplay(activeHwnd, target.id)
  }

  moveWindowToDisplay(hwnd: string, targetDisplayId: string): boolean {
    this.clearForegroundSettleTimer()
    if (!hwnd || !targetDisplayId) return false
    const allWindows = this.deps.listWindows()
    const win = allWindows.find((w) => w.hwnd === hwnd)
    const isProcessFollower =
      win != null && this.resolveDynamicFollowerStatus(hwnd, allWindows).isFollower
    let srcDisplayId = this.findDisplayForHwnd(hwnd)
    if (!srcDisplayId) {
      if (
        win &&
        (win.windowRole === 'managed' || isProcessFollower) &&
        !win.isSuperagent &&
        !win.isMinimized &&
        !this.uipiRejected.has(hwnd) &&
        !this.isWindowParked(hwnd)
      ) {
        srcDisplayId = win.displayId ?? this.getPrimaryDisplayId()
      }
    }
    if (!srcDisplayId || srcDisplayId === targetDisplayId) return false
    if (this.hasDisplayTopology() && !this.getManagedDisplayIds().includes(targetDisplayId)) {
      return false
    }
    const srcMode = this.getEffectiveMode(srcDisplayId)
    const targetMode = this.getEffectiveMode(targetDisplayId)
    const isFloating = this.floatingOverrides.has(hwnd)
    const reason = `move-display:${targetDisplayId}`
    if (isProcessFollower) {
      if (!win) return false
      const rect = this.computeMovedFreeRect(
        win.bounds,
        this.deps.getWorkArea(srcDisplayId),
        this.deps.getWorkArea(targetDisplayId)
      )
      this.suppressUntil = Date.now() + 250
      const res = this.deps.applyBatch([{ hwnd, rect }])
      for (const bad of res.failed) this.uipiRejected.add(bad)
      if (this.needsCrossDpiCompensation(srcDisplayId, targetDisplayId)) {
        this.suppressUntil = Date.now() + 250
        const comp = this.deps.applyBatch([{ hwnd, rect }])
        for (const bad of comp.failed) this.uipiRejected.add(bad)
      }
      this.lastForegroundFollowerHwnd = hwnd
      this.lastAction = reason
      this.deps.emitState(this.getState())
      this.deps.onDisplayActivity?.(targetDisplayId, 'wm-operation')
      this.deps.focusWindow?.(hwnd)
      return true
    }
    if (isFloating) {
      if (!win) return false
      const srcTree = this.trees.get(srcDisplayId)
      if (srcTree?.has(hwnd)) {
        srcTree.remove(hwnd)
        if (this.maximizedByDisplay.get(srcDisplayId) === hwnd) {
          this.maximizedByDisplay.set(srcDisplayId, null)
        }
        this.applyDwindleTree(reason, srcDisplayId, undefined, false)
      }
      if (this.lastFocusedByDisplay.get(srcDisplayId) === hwnd) {
        this.lastFocusedByDisplay.set(srcDisplayId, srcTree?.getLeafOrder()[0] ?? null)
      }
      const rect = this.computeMovedFreeRect(
        win.bounds,
        this.deps.getWorkArea(srcDisplayId),
        this.deps.getWorkArea(targetDisplayId)
      )
      this.suppressUntil = Date.now() + 250
      const res = this.deps.applyBatch([{ hwnd, rect }])
      for (const bad of res.failed) this.uipiRejected.add(bad)
      if (this.needsCrossDpiCompensation(srcDisplayId, targetDisplayId)) {
        this.suppressUntil = Date.now() + 250
        const comp = this.deps.applyBatch([{ hwnd, rect }])
        for (const bad of comp.failed) this.uipiRejected.add(bad)
      }
      if (targetMode !== 'agent-deck') {
        this.activeDeckDisplayId = null
      }
      this.focusedHwnd = hwnd
      this.lastFocusedByDisplay.set(targetDisplayId, hwnd)
      this.lastAction = reason
      this.deps.emitState(this.getState())
      this.deps.onDisplayActivity?.(targetDisplayId, 'wm-operation')
      this.deps.focusWindow?.(hwnd)
      return true
    }
    if (srcMode !== 'tiling' || targetMode !== 'tiling') {
      if (srcMode === 'tiling' && !this.trees.get(srcDisplayId)?.has(hwnd)) {
        return false
      }
      let prevMeta: DeckPageInfo | undefined
      let prevSavedRect: SimpleRect | undefined
      const primaryId = this.getPrimaryDisplayId()
      if (srcMode === 'agent-deck') {
        const srcDeck = this.getOrCreateDeck(srcDisplayId)
        prevMeta = srcDeck.metaByHwnd.get(hwnd)
        prevSavedRect = srcDeck.savedPreDeckRects.get(hwnd)
        const snap = this.captureDeckSelectionSnapshot(srcDeck)
        srcDeck.pageOrder = srcDeck.pageOrder.filter((h) => h !== hwnd)
        srcDeck.metaByHwnd.delete(hwnd)
        srcDeck.lastAppliedRects.delete(hwnd)
        srcDeck.savedPreDeckRects.delete(hwnd)
        this.reconcileDeckAfterPageOrderMutation(srcDeck, srcDisplayId, snap, {
          preserveDesktopPhase: false,
          syncLastActiveToActive: true,
        })
        if (this.lastFocusedByDisplay.get(srcDisplayId) === hwnd) {
          this.lastFocusedByDisplay.set(
            srcDisplayId,
            srcDeck.pageOrder[srcDeck.activeIndex] ?? null
          )
        }
        this.applyDeckLayout(srcDisplayId, reason, {
          focusActive: false,
          skipFocusHome: true,
        })
      } else if (srcMode === 'tiling') {
        const srcTree = this.trees.get(srcDisplayId)
        srcTree?.remove(hwnd)
        if (this.maximizedByDisplay.get(srcDisplayId) === hwnd) {
          this.maximizedByDisplay.set(srcDisplayId, null)
        }
        if (this.lastFocusedByDisplay.get(srcDisplayId) === hwnd) {
          this.lastFocusedByDisplay.set(srcDisplayId, srcTree?.getLeafOrder()[0] ?? null)
        }
        this.applyDwindleTree(reason, srcDisplayId, undefined, false)
      } else if (srcMode !== 'free') {
        const srcRemaining = allWindows
          .filter(
            (w) =>
              w.hwnd !== hwnd &&
              w.windowRole === 'managed' &&
              !w.isMinimized &&
              !w.isSuperagent &&
              !this.isProcessGroupFollower(w.hwnd) &&
              !this.floatingOverrides.has(w.hwnd) &&
              !this.uipiRejected.has(w.hwnd) &&
              !this.isWindowParked(w.hwnd) &&
              (this.hasDisplayTopology() ? (w.displayId ?? primaryId) : primaryId) === srcDisplayId
          )
          .map((w) => w.hwnd)
        if (this.lastFocusedByDisplay.get(srcDisplayId) === hwnd) {
          this.lastFocusedByDisplay.set(srcDisplayId, srcRemaining[0] ?? null)
        }
        const srcCfg = this.getOrCreateTree(srcDisplayId).getConfig()
        const srcArea = this.deps.getWorkArea(srcDisplayId)
        const srcStrategy = this.strategies.get(srcMode)
        const srcRectMap = srcStrategy
          ? srcStrategy.computeRects(srcRemaining, srcArea, {
              gapsIn: srcCfg.gapsIn,
              gapsOut: srcCfg.gapsOut,
            })
          : computeMonocleRects(srcRemaining, srcArea, srcCfg.gapsIn)
        const srcPlacements = srcRemaining
          .filter((id) => Boolean(srcRectMap[id]))
          .map((id) => ({ hwnd: id, rect: srcRectMap[id] }))
        if (srcPlacements.length > 0) {
          this.suppressUntil = Date.now() + 250
          const res = this.deps.applyBatch(srcPlacements)
          for (const bad of res.failed) this.uipiRejected.add(bad)
        }
        this.managedCountByDisplay.set(srcDisplayId, srcRemaining.length)
        this.recomputeManagedCount()
      } else if (this.lastFocusedByDisplay.get(srcDisplayId) === hwnd) {
        this.lastFocusedByDisplay.set(srcDisplayId, null)
      }

      let compensatedRect: SimpleRect | null = null
      const srcAreaForMove = this.deps.getWorkArea(srcDisplayId)
      const dstAreaForMove = this.deps.getWorkArea(targetDisplayId)
      const prevTilingRectOnSrc = this.savedPreTilingRects.get(hwnd)
      this.savedPreTilingRects.delete(hwnd)
      if (targetMode === 'agent-deck') {
        const dstDeck = this.getOrCreateDeck(targetDisplayId)
        if (!dstDeck.pageOrder.includes(hwnd)) dstDeck.pageOrder.push(hwnd)
        if (win) {
          dstDeck.metaByHwnd.set(hwnd, {
            hwnd: win.hwnd,
            title: win.title,
            processName: win.processName,
            iconDataUrl: win.iconDataUrl ?? prevMeta?.iconDataUrl,
          })
          if (!dstDeck.savedPreDeckRects.has(hwnd)) {
            dstDeck.savedPreDeckRects.set(
              hwnd,
              prevSavedRect ? { ...prevSavedRect } : { ...win.bounds }
            )
          }
        } else if (prevMeta) {
          dstDeck.metaByHwnd.set(hwnd, { ...prevMeta })
          if (!dstDeck.savedPreDeckRects.has(hwnd) && prevSavedRect) {
            dstDeck.savedPreDeckRects.set(hwnd, { ...prevSavedRect })
          }
        }
        dstDeck.activeIndex = dstDeck.pageOrder.indexOf(hwnd)
        dstDeck.lastActiveIndex = dstDeck.activeIndex
        dstDeck.phase = 'deck'
        dstDeck.lastNonHomePhase = 'deck'
        this.activeDeckDisplayId = targetDisplayId
        this.applyDeckLayout(targetDisplayId, reason, { focusActive: true })
        compensatedRect = dstDeck.lastAppliedRects.get(hwnd) ?? null
      } else if (targetMode === 'tiling') {
        const tilingRestoreCandidate =
          prevSavedRect || prevTilingRectOnSrc || win?.bounds
            ? this.computeMovedFreeRect(
                prevSavedRect ?? prevTilingRectOnSrc ?? win?.bounds,
                srcAreaForMove,
                dstAreaForMove
              )
            : undefined
        if (tilingRestoreCandidate) {
          this.savedPreTilingRects.set(hwnd, { ...tilingRestoreCandidate })
        }
        const dstTree = this.getOrCreateTree(targetDisplayId)
        const targetArea = this.deps.getWorkArea(targetDisplayId)
        const lastTarget = this.lastFocusedByDisplay.get(targetDisplayId)
        const targetFocus = lastTarget && dstTree.has(lastTarget) ? lastTarget : null
        dstTree.insert(hwnd, targetFocus, targetArea)
        const dstMax = this.maximizedByDisplay.get(targetDisplayId)
        if (dstMax && dstMax !== hwnd) {
          this.maximizedByDisplay.set(targetDisplayId, null)
        }
        this.activeDeckDisplayId = null
        this.applyDwindleTree(reason, targetDisplayId)
        compensatedRect = this.computeRenderedRectForHwnd(hwnd, targetDisplayId)
      } else if (targetMode !== 'free') {
        const dstIds = allWindows
          .filter(
            (w) =>
              w.hwnd !== hwnd &&
              w.windowRole === 'managed' &&
              !w.isMinimized &&
              !w.isSuperagent &&
              !this.isProcessGroupFollower(w.hwnd) &&
              !this.floatingOverrides.has(w.hwnd) &&
              !this.uipiRejected.has(w.hwnd) &&
              !this.isWindowParked(w.hwnd) &&
              (this.hasDisplayTopology() ? (w.displayId ?? primaryId) : primaryId) === targetDisplayId
          )
          .map((w) => w.hwnd)
        dstIds.push(hwnd)
        const dstCfg = this.getOrCreateTree(targetDisplayId).getConfig()
        const dstArea = this.deps.getWorkArea(targetDisplayId)
        const dstStrategy = this.strategies.get(targetMode)
        const dstRectMap = dstStrategy
          ? dstStrategy.computeRects(dstIds, dstArea, {
              gapsIn: dstCfg.gapsIn,
              gapsOut: dstCfg.gapsOut,
            })
          : computeMonocleRects(dstIds, dstArea, dstCfg.gapsIn)
        const dstPlacements = dstIds
          .filter((id) => Boolean(dstRectMap[id]))
          .map((id) => ({ hwnd: id, rect: dstRectMap[id] }))
        if (dstPlacements.length > 0) {
          this.suppressUntil = Date.now() + 250
          const res = this.deps.applyBatch(dstPlacements)
          for (const bad of res.failed) this.uipiRejected.add(bad)
        }
        this.activeDeckDisplayId = null
        this.managedCountByDisplay.set(targetDisplayId, dstIds.length)
        this.recomputeManagedCount()
        this.lastAction = reason
        this.deps.emitState(this.getState())
        compensatedRect = dstRectMap[hwnd] ?? null
      } else {
        const rect = this.computeMovedFreeRect(
          win?.bounds,
          this.deps.getWorkArea(srcDisplayId),
          this.deps.getWorkArea(targetDisplayId)
        )
        this.suppressUntil = Date.now() + 250
        const res = this.deps.applyBatch([{ hwnd, rect }])
        for (const bad of res.failed) this.uipiRejected.add(bad)
        this.activeDeckDisplayId = null
        this.lastAction = reason
        this.deps.emitState(this.getState())
        compensatedRect = rect
      }
      if (this.needsCrossDpiCompensation(srcDisplayId, targetDisplayId) && compensatedRect) {
        this.suppressUntil = Date.now() + 250
        const res = this.deps.applyBatch([{ hwnd, rect: compensatedRect }])
        for (const bad of res.failed) {
          this.uipiRejected.add(bad)
        }
      }
      this.focusedHwnd = hwnd
      this.lastFocusedByDisplay.set(targetDisplayId, hwnd)
      this.deps.onDisplayActivity?.(targetDisplayId, 'wm-operation')
      this.deps.focusWindow?.(hwnd)
      return true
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
    const dstMax = this.maximizedByDisplay.get(targetDisplayId)
    if (dstMax && dstMax !== hwnd) {
      this.maximizedByDisplay.set(targetDisplayId, null)
    }
    const srcLast = this.lastFocusedByDisplay.get(srcDisplayId)
    if (srcLast === hwnd) {
      this.lastFocusedByDisplay.set(srcDisplayId, srcTree.getLeafOrder()[0] ?? null)
    }
    this.activeDeckDisplayId = null
    this.focusedHwnd = hwnd
    this.lastFocusedByDisplay.set(targetDisplayId, hwnd)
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
    this.deps.onDisplayActivity?.(targetDisplayId, 'wm-operation')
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
    this.deps.onDisplayActivity?.(displayId, 'wm-operation')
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
    this.deps.onDisplayActivity?.(displayId, 'wm-operation')
    this.applyDwindleTree(`resize:${delta >= 0 ? '+' : ''}${delta.toFixed(2)}`, displayId)
    return true
  }

  minimizeActive(): boolean {
    const navDisplayId = this.resolveNavDisplayId()
    if (this.getEffectiveMode(navDisplayId) === 'agent-deck') {
      const deck = this.getOrCreateDeck(navDisplayId)
      if (
        (deck.phase !== 'deck' && deck.phase !== 'expanded') ||
        deck.pageOrder.length === 0
      ) {
        return false
      }
      const targetHwnd = deck.pageOrder[deck.activeIndex]
      if (!targetHwnd) return false
      if (deck.phase === 'expanded') {
        deck.phase = 'deck'
        deck.lastNonHomePhase = 'deck'
        this.deps.onDisplayActivity?.(navDisplayId, 'deck-operation')
        this.applyDeckLayout(navDisplayId, 'deck:restore-before-minimize', {
          focusActive: true,
        })
        return true
      }
      const prevMeta: DeckPageInfo = deck.metaByHwnd.get(targetHwnd) ?? {
        hwnd: targetHwnd,
        title: targetHwnd,
      }
      deck.pageOrder.splice(deck.activeIndex, 1)
      deck.metaByHwnd.delete(targetHwnd)
      deck.lastAppliedRects.delete(targetHwnd)
      deck.minimizedByHwnd.set(targetHwnd, prevMeta)
      if (!deck.minimizedOrder.includes(targetHwnd)) {
        deck.minimizedOrder.push(targetHwnd)
      }
      this.deps.minimizeWindow?.(targetHwnd)
      if (deck.pageOrder.length === 0) {
        deck.activeIndex = 0
        deck.lastActiveIndex = 0
        deck.lastNonHomePhase = 'deck'
        deck.phase = this.isPrimaryDeckDisplay(navDisplayId) ? 'home' : 'deck'
        this.focusedHwnd = null
        this.deps.onDisplayActivity?.(navDisplayId, 'deck-operation')
        this.applyDeckLayout(navDisplayId, 'deck:minimize', { focusActive: false })
      } else {
        deck.activeIndex = Math.max(0, Math.min(deck.activeIndex, deck.pageOrder.length - 1))
        deck.lastActiveIndex = deck.activeIndex
        this.deps.onDisplayActivity?.(navDisplayId, 'deck-operation')
        this.applyDeckLayout(navDisplayId, 'deck:minimize', { focusActive: true })
      }
      return true
    }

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
      this.deps.onDisplayActivity?.(displayId, 'wm-operation')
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
    this.deps.onDisplayActivity?.(displayId, 'wm-operation')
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
      this.deps.onDisplayActivity?.(displayId, 'wm-operation')
      this.applyDwindleTree('unmaximize', displayId)
      this.deps.focusWindow?.(active)
      return true
    }
    this.maximizedByDisplay.set(displayId, active)
    this.focusedHwnd = active
    this.lastFocusedByDisplay.set(displayId, active)
    this.deps.onDisplayActivity?.(displayId, 'wm-operation')
    this.applyDwindleTree('maximize', displayId)
    this.deps.focusWindow?.(active)
    return true
  }

  /**
   * 从启动台 Dock（或任意调用方）聚焦窗口。
   * 若窗口处于最小化状态，则将其恢复，并在平铺模式下立即重新插入该显示器的 Dwindle 树，
   * 随后执行一次稳定重排。
   */
  activateWindow(
    hwnd: string,
    opts?: { joinTiling?: boolean; targetDisplayId?: string }
  ): boolean {
    this.clearForegroundSettleTimer()
    if (this.isWindowParked(hwnd)) {
      if (this.showDesktopSuspended) {
        this.clearShowDesktopSuspension()
      }
      this.deckUnpark(hwnd, opts?.targetDisplayId)
      return true
    }
    const allWindows = this.deps.listWindows()
    const win = allWindows.find((w) => w.hwnd === hwnd)
    if (this.resolveDynamicFollowerStatus(hwnd, allWindows).isFollower) {
      if (this.showDesktopSuspended) {
        this.clearShowDesktopSuspension()
      }
      this.suppressUntil = Date.now() + 250
      if (win?.isMinimized) {
        this.deps.restoreWindow?.(hwnd)
      }
      this.lastForegroundFollowerHwnd = hwnd
      this.deps.focusWindow?.(hwnd)
      return true
    }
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
    this.lastForegroundFollowerHwnd = null
    this.lastFocusedByDisplay.set(displayId, hwnd)
    this.deps.focusWindow?.(hwnd)

    const effectiveMode = this.getEffectiveMode(displayId)
    if (effectiveMode === 'agent-deck') {
      this.deckJumpToPage(hwnd, displayId)
      return true
    }
    this.deps.onDisplayActivity?.(displayId, 'wm-operation')
    const curMaxOnDisplay = this.maximizedByDisplay.get(displayId)
    if (wasMinimized && opts?.joinTiling !== false && win?.windowRole !== 'ignored') {
      this.clearMaximizedForHwnd(hwnd)
      if (curMaxOnDisplay && curMaxOnDisplay !== hwnd) {
        this.maximizedByDisplay.set(displayId, null)
      }
      if (effectiveMode === 'tiling' && !this.floatingOverrides.has(hwnd)) {
        const tree = this.getOrCreateTree(displayId)
        if (!tree.has(hwnd)) {
          const anchor =
            prevFocused && prevFocused !== hwnd && tree.has(prevFocused)
              ? prevFocused
              : null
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

    if (effectiveMode === 'tiling' && curMaxOnDisplay && curMaxOnDisplay !== hwnd) {
      this.maximizedByDisplay.set(displayId, null)
      this.lastAction = 'focus-unmaximize'
      this.applyDwindleTree('focus-unmaximize', displayId)
      this.deps.focusWindow?.(hwnd)
      return true
    }

    this.lastAction = 'activate'
    if (effectiveMode === 'tiling') {
      this.deps.emitState(this.getState())
    }
    return true
  }

  preselectSplit(axis: SplitAxis | null): WindowManagerState {
    const displayId =
      (this.focusedHwnd ? this.findDisplayForHwnd(this.focusedHwnd) : null) ??
      this.getPrimaryDisplayId()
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
    if (this.mode === 'smart-overlay') {
      this.managedCount = 0
      this.managedCountByDisplay.clear()
      this.lastAction = reason
      this.deps.emitState(this.getState())
      return this.getState()
    }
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
    const demotedRestorePlacements = this.partitionProcessGroups(all)
    if (demotedRestorePlacements.length > 0) {
      const aliveNonMin = new Set(
        all
          .filter((w) => !w.isMinimized && !w.isSuperagent && !this.uipiRejected.has(w.hwnd))
          .map((w) => w.hwnd)
      )
      const toRestore = demotedRestorePlacements.filter((p) => aliveNonMin.has(p.hwnd))
      if (toRestore.length > 0) {
        this.suppressUntil = Date.now() + 250
        const res = this.deps.applyBatch(toRestore)
        for (const bad of res.failed) this.uipiRejected.add(bad)
      }
    }
    const candidates = all.filter(
      (w) =>
        w.windowRole === 'managed' &&
        !w.isMinimized &&
        !w.isSuperagent &&
        !this.followerToLeader.has(w.hwnd) &&
        !this.floatingOverrides.has(w.hwnd) &&
        !this.uipiRejected.has(w.hwnd) &&
        !this.isWindowParked(w.hwnd)
    )
    const minimizedCandidates = all.filter(
      (w) =>
        w.windowRole === 'managed' &&
        w.isMinimized &&
        !w.isSuperagent &&
        !this.followerToLeader.has(w.hwnd) &&
        !this.floatingOverrides.has(w.hwnd) &&
        !this.uipiRejected.has(w.hwnd) &&
        !this.isWindowParked(w.hwnd)
    )
    const grouped = new Map<string, OsWindowInfo[]>()
    const minimizedGrouped = new Map<string, OsWindowInfo[]>()
    for (const id of managedDisplayIds) {
      grouped.set(id, [])
      minimizedGrouped.set(id, [])
    }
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
    for (const w of minimizedCandidates) {
      const displayId = topology ? (w.displayId ?? primaryId) : primaryId
      if (topology && !managedIdSet.has(displayId)) continue
      let list = minimizedGrouped.get(displayId)
      if (!list) {
        list = []
        minimizedGrouped.set(displayId, list)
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
      this.lastForegroundFollowerHwnd = null
      const d =
        this.findDisplayForHwnd(fgManaged.hwnd) ??
        (topology ? (fgManaged.displayId ?? primaryId) : primaryId)
      if (d) this.lastFocusedByDisplay.set(d, fgManaged.hwnd)
    } else if (
      this.focusedHwnd &&
      !managedSet.has(this.focusedHwnd) &&
      !this.floatingOverrides.has(this.focusedHwnd) &&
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
      if (mode !== 'agent-deck') {
        const prevDeck = this.deckByDisplay.get(displayId)
        if (prevDeck && (prevDeck.savedPreDeckRects.size > 0 || prevDeck.phase === 'desktop')) {
          this.deactivateDeckDisplay(displayId, mode)
        }
      }
      if (mode === 'free') {
        this.managedCountByDisplay.delete(displayId)
        continue
      }
      const displayManaged = grouped.get(displayId) ?? []
      if (mode === 'agent-deck') {
        const deck = this.getOrCreateDeck(displayId)
        const prevPhase = deck.phase
        const { added } = this.syncDeckWindows(displayId, displayManaged)
        this.syncDeckMinimizedWindows(displayId, minimizedGrouped.get(displayId) ?? [])
        if (reason === 'win-show' && added.length > 0 && prevPhase === 'desktop') {
          deck.phase = 'deck'
          deck.lastNonHomePhase = 'deck'
          deck.activeIndex = Math.max(0, deck.pageOrder.indexOf(added[0]))
          deck.lastActiveIndex = deck.activeIndex
        } else if (reason === 'win-show' && added.length > 0 && prevPhase === 'home') {
          const allAddedSuppressHome = added.every((h) => {
            const w = displayManaged.find((item) => item.hwnd === h)
            return Boolean(w && matchWindowRule(w, this.windowRules)?.suppressHomeFocusSteal)
          })
          if (allAddedSuppressHome) {
            for (const h of added) this.homeSuppressedHwnds.add(h)
            deck.activeIndex = Math.max(0, deck.pageOrder.indexOf(added[0]))
            deck.lastActiveIndex = deck.activeIndex
          } else if (this.deckConfig.onNewWindowInHome === 'enter-deck') {
            deck.phase = 'deck'
            deck.lastNonHomePhase = 'deck'
            deck.activeIndex = Math.max(0, deck.pageOrder.indexOf(added[0]))
            deck.lastActiveIndex = deck.activeIndex
          } else if (this.deckConfig.onNewWindowInHome === 'enter-expanded') {
            deck.phase = 'expanded'
            deck.lastNonHomePhase = 'expanded'
            const newIdx = deck.pageOrder.indexOf(added[0])
            if (newIdx > 0) {
              const [newHwnd] = deck.pageOrder.splice(newIdx, 1)
              deck.pageOrder.unshift(newHwnd)
            }
            deck.activeIndex = 0
            deck.lastActiveIndex = 0
          }
        }
        const hasHome = this.isPrimaryDeckDisplay(displayId)
        const animating = hasHome && isHomeContainerPhase(prevPhase) && deck.phase === 'deck'
        const shouldFocusActive = hasHome
          ? !isHomeContainerPhase(deck.phase) && deck.phase !== 'desktop' && added.length > 0
          : reason === 'win-show' && deck.phase !== 'desktop' && added.length > 0
        const explicitHomeFocus =
          reason === 'startup' ||
          reason.startsWith('mode-change:') ||
          reason === 'reboot' ||
          reason === 'exit-panic' ||
          (!isHomeContainerPhase(prevPhase) && isHomeContainerPhase(deck.phase))
        this.applyDeckLayout(displayId, reason, {
          animating,
          animateSlide: prevPhase === 'desktop' && deck.phase !== 'desktop',
          focusActive: shouldFocusActive,
          skipFocusHome: !isHomeContainerPhase(deck.phase) || !explicitHomeFocus,
          emit: false,
        })
        this.deps.emitDeckState?.(this.buildDeckState(displayId, animating))
        continue
      }
      const tree = this.getOrCreateTree(displayId)
      const area = this.deps.getWorkArea(displayId)
      if (mode === 'tiling') {
        for (const w of displayManaged) {
          if (!tree.has(w.hwnd) && !this.savedPreTilingRects.has(w.hwnd)) {
            this.savedPreTilingRects.set(w.hwnd, { ...w.bounds })
          }
        }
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

  private shouldDeferPassiveForeground(
    ev: Extract<AltTabHookEvent, { type: 'win-foreground' }>,
    options?: { skipDisplayActivity?: boolean }
  ): boolean {
    if (Date.now() < this.suppressUntil || this.isWindowParked(ev.hwnd)) {
      return false
    }
    const desktopHwnd = this.deps.getDesktopHwnd()
    if (
      (desktopHwnd && ev.hwnd === desktopHwnd) ||
      this.deps.resolveDesktopDisplayId?.(ev.hwnd) != null ||
      (this.deps.getDesktopHwnds?.() ?? []).includes(ev.hwnd)
    ) {
      return false
    }
    const status = this.resolveDynamicFollowerStatus(ev.hwnd)
    if (status.isFollower) {
      return false
    }
    const rule = status.rule
    const settleMs = Math.max(0, rule?.foregroundSettleMs ?? this.deps.foregroundSettleMs ?? 0)
    if (settleMs <= 0) {
      return false
    }

    const deckDisplayId = this.findDeckDisplayForHwnd(ev.hwnd)
    if (deckDisplayId && this.getEffectiveMode(deckDisplayId) === 'agent-deck') {
      const deck = this.getOrCreateDeck(deckDisplayId)
      if (isHomeContainerPhase(deck.phase) && rule?.suppressHomeFocusSteal) {
        return false
      }
      const idx = deck.pageOrder.indexOf(ev.hwnd)
      if (
        idx >= 0 &&
        idx === deck.activeIndex &&
        !isHomeContainerPhase(deck.phase) &&
        deck.phase !== 'desktop'
      ) {
        return false
      }
    } else {
      const tilingDisplayId = this.findDisplayForHwnd(ev.hwnd)
      if (tilingDisplayId && this.getEffectiveMode(tilingDisplayId) === 'tiling') {
        const curMax = this.maximizedByDisplay.get(tilingDisplayId)
        if (!curMax || curMax === ev.hwnd) {
          return false
        }
      }
    }

    if (this.foregroundSettleTimer) {
      clearTimeout(this.foregroundSettleTimer)
      this.foregroundSettleTimer = null
    }
    this.pendingForegroundEvent = { ev, options }
    const timer = setTimeout(() => {
      this.foregroundSettleTimer = null
      const pending = this.pendingForegroundEvent
      this.pendingForegroundEvent = null
      if (!pending) return
      let settledHwnd = pending.ev.hwnd
      if (this.deps.getForegroundHwnd) {
        const liveFg = this.deps.getForegroundHwnd()
        if (!liveFg) return
        settledHwnd = liveFg
      }
      this.processWinForegroundImmediate(
        { type: 'win-foreground', hwnd: settledHwnd },
        pending.options
      )
    }, settleMs)
    timer.unref?.()
    this.foregroundSettleTimer = timer
    return true
  }

  private processWinForegroundImmediate(
    ev: Extract<AltTabHookEvent, { type: 'win-foreground' }>,
    options?: { skipDisplayActivity?: boolean }
  ): void {
    const canReportActivity =
      !options?.skipDisplayActivity && Date.now() >= this.suppressUntil
    const desktopHwnd = this.deps.getDesktopHwnd()
    const resolvedDesktopDisplayId = this.deps.resolveDesktopDisplayId?.(ev.hwnd) ?? null
    const desktopHwnds = this.deps.getDesktopHwnds?.() ?? []
    let isDesktop =
      resolvedDesktopDisplayId !== null || Boolean(desktopHwnd && ev.hwnd === desktopHwnd)
    let desktopDisplayId: string | undefined = resolvedDesktopDisplayId ?? undefined
    if (!isDesktop && desktopHwnds.includes(ev.hwnd)) {
      isDesktop = true
      const idx = desktopHwnds.indexOf(ev.hwnd)
      const managedIds = this.getManagedDisplayIds()
      if (idx >= 0 && managedIds.length === desktopHwnds.length) {
        desktopDisplayId = managedIds[idx]
      }
    }
    if (isDesktop) {
      this.lastForegroundFollowerHwnd = null
      if (canReportActivity && desktopDisplayId) {
        this.deps.onDisplayActivity?.(desktopDisplayId, 'window-foreground')
      }
      this.deps.pinDesktopToBottom(desktopDisplayId)
      return
    }
    if (Date.now() >= this.suppressUntil && this.isWindowParked(ev.hwnd)) {
      this.lastForegroundFollowerHwnd = null
      this.deckUnpark(ev.hwnd)
      return
    }
    // 从窗口永远不参与卡片与平铺焦点切换，行为与 Windows 默认浮动窗口一致
    const allWins = this.deps.listWindows()
    const status = this.resolveDynamicFollowerStatus(ev.hwnd, allWins)
    if (status.isFollower) {
      this.lastForegroundFollowerHwnd = ev.hwnd
      return
    }
    this.lastForegroundFollowerHwnd = null
    const rule = status.rule
    const deckDisplayId = this.findDeckDisplayForHwnd(ev.hwnd)
    if (deckDisplayId && this.getEffectiveMode(deckDisplayId) === 'agent-deck') {
      const deck = this.getOrCreateDeck(deckDisplayId)
      let idx = deck.pageOrder.indexOf(ev.hwnd)
      if (idx >= 0) {
        this.focusedHwnd = ev.hwnd
        this.lastFocusedByDisplay.set(deckDisplayId, ev.hwnd)
        this.activeDeckDisplayId = deckDisplayId
        if (isHomeContainerPhase(deck.phase)) {
          if (rule?.suppressHomeFocusSteal) {
            // 处于对话主页时，抑制主窗口卡片后台自发切焦点抢走屏幕，仅静默对齐待恢复卡片索引
            this.homeSuppressedHwnds.add(ev.hwnd)
            deck.activeIndex = idx
            deck.lastActiveIndex = idx
            this.applyDeckLayout(deckDisplayId, 'deck:home-focus-suppressed', {
              focusActive: false,
              skipFocusHome: false,
            })
            return
          }
        }
        if (Date.now() < this.suppressUntil) return
        if (canReportActivity) {
          this.deps.onDisplayActivity?.(deckDisplayId, 'window-foreground')
        }
        if (isHomeContainerPhase(deck.phase) || deck.phase === 'desktop') {
          const fromDesktop = deck.phase === 'desktop'
          const targetPhase: 'deck' | 'expanded' =
            !fromDesktop && deck.lastNonHomePhase === 'expanded' ? 'expanded' : 'deck'
          if (targetPhase === 'expanded' && idx > 0) {
            const [targetHwnd] = deck.pageOrder.splice(idx, 1)
            deck.pageOrder.unshift(targetHwnd)
            idx = 0
          }
          deck.phase = targetPhase
          deck.lastNonHomePhase = targetPhase
          deck.activeIndex = idx
          deck.lastActiveIndex = idx
          this.applyDeckLayout(deckDisplayId, 'deck:foreground', {
            animating: !fromDesktop && targetPhase === 'deck',
            animateSlide: fromDesktop,
            focusActive: false,
          })
          return
        }
        if (deck.activeIndex !== idx) {
          deck.activeIndex = idx
          deck.lastActiveIndex = idx
          this.applyDeckLayout(deckDisplayId, 'deck:foreground', { focusActive: false })
        }
      }
      return
    }
    const displayId = this.findDisplayForHwnd(ev.hwnd)
    if (displayId) {
      this.focusedHwnd = ev.hwnd
      this.lastFocusedByDisplay.set(displayId, ev.hwnd)
      this.activeDeckDisplayId = null
      if (canReportActivity) {
        this.deps.onDisplayActivity?.(displayId, 'window-foreground')
      }
      if (
        Date.now() >= this.suppressUntil &&
        this.getEffectiveMode(displayId) === 'tiling'
      ) {
        const curMax = this.maximizedByDisplay.get(displayId)
        if (curMax && curMax !== ev.hwnd) {
          this.maximizedByDisplay.set(displayId, null)
          this.applyDwindleTree('focus-unmaximize', displayId)
        }
      }
    } else {
      const win = allWins.find((w) => w.hwnd === ev.hwnd)
      if (win && win.windowRole === 'managed' && !win.isSuperagent) {
        this.focusedHwnd = ev.hwnd
        if (win.displayId) {
          this.lastFocusedByDisplay.set(win.displayId, ev.hwnd)
          if (canReportActivity) {
            this.deps.onDisplayActivity?.(win.displayId, 'window-foreground')
          }
          if (
            Date.now() >= this.suppressUntil &&
            this.getEffectiveMode(win.displayId) === 'tiling'
          ) {
            const curMax = this.maximizedByDisplay.get(win.displayId)
            if (curMax && curMax !== ev.hwnd) {
              this.maximizedByDisplay.set(win.displayId, null)
              this.applyDwindleTree('focus-unmaximize', win.displayId)
            }
          }
        }
        this.activeDeckDisplayId = null
      }
    }
  }

  handleWinEvent(ev: AltTabHookEvent, options?: { skipDisplayActivity?: boolean }): void {
    if (this.mode === 'smart-overlay') return
    if (ev.type === 'win-foreground') {
      if (this.shouldDeferPassiveForeground(ev, options)) {
        return
      }
      this.clearForegroundSettleTimer()
      this.processWinForegroundImmediate(ev, options)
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
        if (this.lastForegroundFollowerHwnd === ev.hwnd) {
          this.lastForegroundFollowerHwnd = null
        }
        const destroyedParentLeader = this.followerToLeader.get(ev.hwnd)
        if (destroyedParentLeader) {
          this.followerToLeader.delete(ev.hwnd)
          const list = this.followersByLeader.get(destroyedParentLeader)
          if (list) {
            const next = list.filter((h) => h !== ev.hwnd)
            if (next.length > 0) this.followersByLeader.set(destroyedParentLeader, next)
            else this.followersByLeader.delete(destroyedParentLeader)
          }
        }
        const children = this.followersByLeader.get(ev.hwnd)
        if (children) {
          this.followersByLeader.delete(ev.hwnd)
          for (const h of children) this.followerToLeader.delete(h)
        }
        for (const [gKey, lHwnd] of Array.from(this.groupLeaderByKey.entries())) {
          if (lHwnd === ev.hwnd) this.groupLeaderByKey.delete(gKey)
        }
        this.savedPreTilingRects.delete(ev.hwnd)
        this.homeSuppressedHwnds.delete(ev.hwnd)
        this.floatingOverrides.delete(ev.hwnd)
        this.uipiRejected.delete(ev.hwnd)
        this.showDesktopMinimizedHwnds.delete(ev.hwnd)
        const wasPendingRestore = this.pendingRestoreHwnds.delete(ev.hwnd)
        const ownerDisplayId = this.findDisplayForHwnd(ev.hwnd)
        const removedFromTree = ownerDisplayId
          ? (this.trees.get(ownerDisplayId)?.remove(ev.hwnd) ?? false)
          : false
        let removedFromDeck = false
        for (const [dId, deck] of this.deckByDisplay) {
          if (deck.parkedByHwnd.has(ev.hwnd)) {
            deck.parkedOrder = deck.parkedOrder.filter((h) => h !== ev.hwnd)
            deck.parkedByHwnd.delete(ev.hwnd)
            deck.savedPreDeckRects.delete(ev.hwnd)
            if (deck.lastFocusedParkedHwnd === ev.hwnd) {
              deck.lastFocusedParkedHwnd = deck.parkedOrder[deck.parkedOrder.length - 1] ?? null
            }
            const wasFocusedParked = this.parkedFocusState?.hwnd === ev.hwnd
            if (wasFocusedParked) {
              const prev = this.parkedFocusState!.prevFocus
              this.parkedFocusState = null
              this.restoreParkedFocusFallback(prev)
            }
            this.emitParkedChanged(dId)
            this.syncWinWNeeded()
            this.deps.emitDeckState?.(this.buildDeckState(dId, false))
          }
          if (deck.minimizedByHwnd.has(ev.hwnd)) {
            deck.minimizedByHwnd.delete(ev.hwnd)
            deck.minimizedOrder = deck.minimizedOrder.filter((h) => h !== ev.hwnd)
            deck.savedPreDeckRects.delete(ev.hwnd)
            removedFromDeck = true
            this.deps.emitDeckState?.(this.buildDeckState(dId, false))
          }
          const idx = deck.pageOrder.indexOf(ev.hwnd)
          if (idx >= 0) {
            const snap = this.captureDeckSelectionSnapshot(deck)
            deck.pageOrder.splice(idx, 1)
            deck.metaByHwnd.delete(ev.hwnd)
            deck.savedPreDeckRects.delete(ev.hwnd)
            deck.lastAppliedRects.delete(ev.hwnd)
            removedFromDeck = true
            this.reconcileDeckAfterPageOrderMutation(deck, dId, snap)
          }
        }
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
        if (eventMode === 'agent-deck' && !removedFromDeck) {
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
        if (this.lastForegroundFollowerHwnd === ev.hwnd) {
          this.lastForegroundFollowerHwnd = null
        }
        this.clearMaximizedForHwnd(ev.hwnd)
        let removedFromDeck = false
        for (const [dId, deck] of this.deckByDisplay) {
          if (deck.parkedByHwnd.has(ev.hwnd)) {
            deck.parkedOrder = deck.parkedOrder.filter((h) => h !== ev.hwnd)
            deck.parkedByHwnd.delete(ev.hwnd)
            if (deck.lastFocusedParkedHwnd === ev.hwnd) {
              deck.lastFocusedParkedHwnd = deck.parkedOrder[deck.parkedOrder.length - 1] ?? null
            }
            const wasFocusedParked = this.parkedFocusState?.hwnd === ev.hwnd
            if (wasFocusedParked) {
              const prev = this.parkedFocusState!.prevFocus
              this.parkedFocusState = null
              this.restoreParkedFocusFallback(prev)
            }
            this.emitParkedChanged(dId)
            this.syncWinWNeeded()
            this.deps.emitDeckState?.(this.buildDeckState(dId, false))
            removedFromDeck = true
          }
          const idx = deck.pageOrder.indexOf(ev.hwnd)
          if (idx >= 0) {
            const snap = this.captureDeckSelectionSnapshot(deck)
            const prevMeta: DeckPageInfo = deck.metaByHwnd.get(ev.hwnd) ?? {
              hwnd: ev.hwnd,
              title: ev.hwnd,
            }
            deck.pageOrder.splice(idx, 1)
            deck.metaByHwnd.delete(ev.hwnd)
            deck.lastAppliedRects.delete(ev.hwnd)
            deck.minimizedByHwnd.set(ev.hwnd, prevMeta)
            if (!deck.minimizedOrder.includes(ev.hwnd)) {
              deck.minimizedOrder.push(ev.hwnd)
            }
            removedFromDeck = true
            this.reconcileDeckAfterPageOrderMutation(deck, dId, snap)
          }
        }
        if (removedFromDeck && this.focusedHwnd === ev.hwnd) {
          this.focusedHwnd = null
        }
        if (eventMode === 'tiling' && !this.findDisplayForHwnd(ev.hwnd)) {
          return
        }
        if (eventMode === 'agent-deck' && !removedFromDeck) {
          const allWins = this.deps.listWindows()
          const cand = allWins.find(
            (w) =>
              w.hwnd === ev.hwnd &&
              w.windowRole === 'managed' &&
              !w.isSuperagent &&
              !this.resolveDynamicFollowerStatus(w.hwnd, allWins).isFollower &&
              !this.floatingOverrides.has(w.hwnd) &&
              !this.uipiRejected.has(w.hwnd) &&
              !this.isWindowParked(w.hwnd)
          )
          if (!cand) {
            return
          }
        }
      } else if (ev.type === 'win-hide') {
        if (eventMode === 'tiling' && !this.findDisplayForHwnd(ev.hwnd)) {
          return
        }
        if (eventMode === 'agent-deck' && !this.findDeckDisplayForHwnd(ev.hwnd)) {
          return
        }
      } else if (ev.type === 'win-show' || ev.type === 'win-restore') {
        if (eventMode === 'agent-deck' && !this.findDeckDisplayForHwnd(ev.hwnd)) {
          const allWins = this.deps.listWindows()
          const cand = allWins.find(
            (w) =>
              w.hwnd === ev.hwnd &&
              w.windowRole === 'managed' &&
              !w.isMinimized &&
              !w.isSuperagent &&
              !this.resolveDynamicFollowerStatus(w.hwnd, allWins).isFollower &&
              !this.floatingOverrides.has(w.hwnd) &&
              !this.uipiRejected.has(w.hwnd) &&
              !this.isWindowParked(w.hwnd)
          )
          if (!cand) {
            return
          }
        } else if (eventMode === 'tiling' && !this.findDisplayForHwnd(ev.hwnd)) {
          const allWins = this.deps.listWindows()
          if (this.resolveDynamicFollowerStatus(ev.hwnd, allWins).isFollower) {
            return
          }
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
      const draggedInSourceDeck = Boolean(
        this.deckByDisplay.get(sourceDisplayId)?.pageOrder.includes(ev.hwnd)
      )
      const tiledDrag = sourceMode === 'tiling' && !ev.shift && draggedInSourceTree
      const crossDisplayManagedDrag =
        !ev.shift &&
        targetDisplayId !== sourceDisplayId &&
        (targetMode === 'tiling' || targetMode === 'agent-deck') &&
        ((sourceMode === 'tiling' && draggedInSourceTree) ||
          (sourceMode === 'agent-deck' && draggedInSourceDeck))

      if (tiledDrag && (targetDisplayId === sourceDisplayId || targetMode === 'tiling')) {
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

      if (crossDisplayManagedDrag) {
        const zones: SnapZone[] = [
          {
            id: `move-display:${targetDisplayId}`,
            label: targetMode === 'agent-deck' ? '移入智能优先屏幕' : '移入平铺屏幕',
            rect: area,
          },
        ]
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

      const isProcessFollower = this.isProcessGroupFollower(ev.hwnd)
      const shouldShowZones =
        ev.shift || (!isProcessFollower && (targetMode === 'grid' || targetMode === 'tiling'))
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

      if (targetHwnd && !ev.shift) {
        const allDisplays = this.getAllDisplays()
        if (allDisplays.length > 0) {
          const dropDisplayId = findDisplayAtPointPx(allDisplays, ev.x, ev.y)?.id ?? null
          const managedIds = this.getManagedDisplayIds()
          const dropMode = dropDisplayId ? this.getEffectiveMode(dropDisplayId) : 'free'
          const isManagedInSource = Boolean(
            srcTree?.has(targetHwnd) ||
              this.deckByDisplay.get(srcDisplayId)?.pageOrder.includes(targetHwnd)
          )
          if (
            dropDisplayId &&
            dropDisplayId !== srcDisplayId &&
            (!this.hasDisplayTopology() || managedIds.includes(dropDisplayId)) &&
            (dropMode === 'tiling' || dropMode === 'agent-deck') &&
            isManagedInSource
          ) {
            if (this.moveWindowToDisplay(targetHwnd, dropDisplayId)) {
              return
            }
          }
        }
      }

      // 在 agent-deck 模式下拖拽卡片：越过卡片中点则交换顺序，否则回弹复位。
      if (
        targetHwnd &&
        this.getEffectiveMode(srcDisplayId) === 'agent-deck' &&
        this.deckByDisplay.get(srcDisplayId)?.pageOrder.includes(targetHwnd)
      ) {
        const deck = this.deckByDisplay.get(srcDisplayId)!
        const dragIdx = deck.pageOrder.indexOf(targetHwnd)
        if (dragIdx >= 0 && dragIdx !== deck.activeIndex) {
          deck.activeIndex = dragIdx
          deck.lastActiveIndex = dragIdx
        }
        if (deck.phase === 'deck') {
          const area = this.deps.getWorkArea(srcDisplayId)
          const sf = this.getDisplayScaleFactor(srcDisplayId)
          const layout = computeDeckLayoutPx(
            deck.pageOrder,
            deck.activeIndex,
            deck.phase,
            area,
            sf,
            this.deckConfig,
            {
              hasHome: this.isPrimaryDeckDisplay(srcDisplayId),
              ...this.getDeckOpenEdges(srcDisplayId),
            }
          )
          const activeRect = layout.orderedPlacements[0]?.rectPx
          if (activeRect && ev.x < activeRect.x) {
            this.deckReorderActive('l', srcDisplayId)
            return
          }
          if (activeRect && ev.x > activeRect.x + activeRect.w) {
            this.deckReorderActive('r', srcDisplayId)
            return
          }
          this.applyDeckLayout(srcDisplayId, 'deck:drag-restore', { focusActive: true })
          return
        }
      }

      // 释放平铺窗口时若无交换/吸附目标，则平滑复位回其原有平铺槽位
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
    this.cancelDeckSlide(removedDisplayId)
    this.restoreParkedWindowsForDisplay(removedDisplayId)
    this.deckByDisplay.delete(removedDisplayId)
    if (this.activeDeckDisplayId === removedDisplayId) {
      this.activeDeckDisplayId = null
    }
    this.maximizedByDisplay.delete(removedDisplayId)
    this.lastFocusedByDisplay.delete(removedDisplayId)
    this.managedCountByDisplay.delete(removedDisplayId)
    if (this.showDesktopDisplayId === removedDisplayId) {
      this.showDesktopDisplayId = null
    }
    this.recomputeManagedCount()
  }
}
