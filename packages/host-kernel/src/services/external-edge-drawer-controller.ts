import {
  matchWindowRule,
  type ExternalEdgeDrawerEdge,
  type ExternalEdgeDrawerIndicator,
  type ExternalEdgeDrawerState,
  type HorizontalSpanDip,
  type SimpleRect,
  type WindowRule,
  type WindowRuleEdgeDrawerMode,
} from '@superagent/shared'
import type { TopmostBandScanResult, TopmostExternalWindowInfo } from './os-bridge'

export const EXTERNAL_EDGE_DRAWER_POLL_INTERVAL_MS = 400
export const EXTERNAL_DRAWER_RETRACT_OFFSCREEN_MIN_DIP = 32
export const EXTERNAL_DRAWER_TOP_PEEK_MAX_BELOW_WORKAREA_DIP = 24
export const EXTERNAL_DRAWER_SIDE_PEEK_MAX_DIP = 32
export const EXTERNAL_DRAWER_EXPANDED_ABOVE_TOLERANCE_DIP = 4
export const EXTERNAL_DRAWER_TUG_WINDOW_MS = 2000
export const EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS = 4
export const EXTERNAL_DRAWER_TUG_COOLDOWN_MS = 5000

export interface ExternalEdgeDrawerDisplayLike {
  id: string
  boundsDip: SimpleRect
  boundsPx: SimpleRect
  workAreaPx: SimpleRect
  scaleFactor: number
}

export interface ExternalEdgeDrawerTopbarLike {
  displayId: string
  hwnd: string
  visible: boolean
  suppressedByFullscreen: boolean
}

export interface ExternalEdgeDrawerControllerDeps {
  isEnabled(): boolean
  getDisplays(): ExternalEdgeDrawerDisplayLike[]
  getTopbars(): ExternalEdgeDrawerTopbarLike[]
  getWindowRules(): readonly WindowRule[]
  scanTopmostBand(trackedShellHwnds: ReadonlySet<string>): TopmostBandScanResult
  placeDrawerAfterTopbar(drawerHwnd: string, topbarHwnd: string): boolean
  onRaiseTopbarFallback?(displayId: string): void
  onTrackedHwndsChanged?(hwnds: ReadonlySet<string>): void
  onIndicatorsChanged?(byDisplay: Record<string, ExternalEdgeDrawerIndicator[]>): void
  pollIntervalMs?: number
  now?: () => number
}

interface TrackedDrawerEntry {
  hwnd: string
  displayId: string
  title: string
  processName?: string
  edge: ExternalEdgeDrawerEdge
  state: ExternalEdgeDrawerState
  mode: WindowRuleEdgeDrawerMode
  spanDip: HorizontalSpanDip
  attemptTimestamps: number[]
  cooldownUntil: number
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

function rectsOverlapSize(a: SimpleRect, b: SimpleRect): { w: number; h: number } {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return { w: Math.max(0, w), h: Math.max(0, h) }
}

function isOuterRetractedEdge(
  displays: readonly ExternalEdgeDrawerDisplayLike[],
  target: ExternalEdgeDrawerDisplayLike,
  edge: ExternalEdgeDrawerEdge,
  rectPx: SimpleRect
): boolean {
  const sf = target.scaleFactor > 0 ? target.scaleFactor : 1
  const threshold = EXTERNAL_DRAWER_RETRACT_OFFSCREEN_MIN_DIP * sf
  let offscreen: SimpleRect
  if (edge === 'top') {
    const h = target.boundsPx.y - rectPx.y
    if (h <= 0) return false
    offscreen = { x: rectPx.x, y: rectPx.y, w: rectPx.w, h }
  } else if (edge === 'left') {
    const w = target.boundsPx.x - rectPx.x
    if (w <= 0) return false
    offscreen = { x: rectPx.x, y: rectPx.y, w, h: rectPx.h }
  } else {
    const monRight = target.boundsPx.x + target.boundsPx.w
    const w = rectPx.x + rectPx.w - monRight
    if (w <= 0) return false
    offscreen = { x: monRight, y: rectPx.y, w, h: rectPx.h }
  }

  for (const other of displays) {
    if (other === target || other.id === target.id) continue
    const ov = rectsOverlapSize(offscreen, other.boundsPx)
    if (ov.w > threshold && ov.h > threshold) {
      return false
    }
  }
  return true
}

function computeTopSpanDip(display: ExternalEdgeDrawerDisplayLike, rectPx: SimpleRect): HorizontalSpanDip {
  const sf = display.scaleFactor > 0 ? display.scaleFactor : 1
  const leftDip = clamp(Math.round((rectPx.x - display.boundsPx.x) / sf), 0, display.boundsDip.w)
  const rightDip = clamp(
    Math.round((rectPx.x + rectPx.w - display.boundsPx.x) / sf),
    0,
    display.boundsDip.w
  )
  return { x: leftDip, w: Math.max(0, rightDip - leftDip) }
}

function detectRetractedDrawer(
  displays: readonly ExternalEdgeDrawerDisplayLike[],
  rectPx: SimpleRect,
  allowTop: boolean,
  allowSide: boolean
): { display: ExternalEdgeDrawerDisplayLike; edge: ExternalEdgeDrawerEdge } | null {
  for (const d of displays) {
    const sf = d.scaleFactor > 0 ? d.scaleFactor : 1
    const offscreenMin = EXTERNAL_DRAWER_RETRACT_OFFSCREEN_MIN_DIP * sf
    const minCrossOverlap = (size: number) => Math.min(size * 0.5, 48 * sf)

    if (allowTop) {
      const ovX = Math.min(rectPx.x + rectPx.w, d.boundsPx.x + d.boundsPx.w) - Math.max(rectPx.x, d.boundsPx.x)
      const workTop = Math.max(d.boundsPx.y, d.workAreaPx.y)
      if (
        ovX >= minCrossOverlap(rectPx.w) &&
        rectPx.y < d.boundsPx.y - offscreenMin &&
        rectPx.y + rectPx.h > d.boundsPx.y &&
        rectPx.y + rectPx.h <= workTop + EXTERNAL_DRAWER_TOP_PEEK_MAX_BELOW_WORKAREA_DIP * sf &&
        isOuterRetractedEdge(displays, d, 'top', rectPx)
      ) {
        return { display: d, edge: 'top' }
      }
    }

    if (allowSide) {
      const ovY = Math.min(rectPx.y + rectPx.h, d.boundsPx.y + d.boundsPx.h) - Math.max(rectPx.y, d.boundsPx.y)
      if (ovY >= minCrossOverlap(rectPx.h)) {
        const sidePeekMax = EXTERNAL_DRAWER_SIDE_PEEK_MAX_DIP * sf
        const monRight = d.boundsPx.x + d.boundsPx.w
        if (
          rectPx.x < d.boundsPx.x - offscreenMin &&
          rectPx.x + rectPx.w > d.boundsPx.x &&
          rectPx.x + rectPx.w <= d.boundsPx.x + sidePeekMax &&
          isOuterRetractedEdge(displays, d, 'left', rectPx)
        ) {
          return { display: d, edge: 'left' }
        }
        if (
          rectPx.x + rectPx.w > monRight + offscreenMin &&
          rectPx.x < monRight &&
          rectPx.x >= monRight - sidePeekMax &&
          isOuterRetractedEdge(displays, d, 'right', rectPx)
        ) {
          return { display: d, edge: 'right' }
        }
      }
    }
  }
  return null
}

function isStillAnchoredExpanded(
  display: ExternalEdgeDrawerDisplayLike,
  edge: ExternalEdgeDrawerEdge,
  rectPx: SimpleRect
): boolean {
  const sf = display.scaleFactor > 0 ? display.scaleFactor : 1
  const offscreenMin = EXTERNAL_DRAWER_RETRACT_OFFSCREEN_MIN_DIP * sf
  const peekMax = EXTERNAL_DRAWER_TOP_PEEK_MAX_BELOW_WORKAREA_DIP * sf
  const minCrossOverlap = (size: number) => Math.min(size * 0.5, 48 * sf)

  if (edge === 'top') {
    const ovX =
      Math.min(rectPx.x + rectPx.w, display.boundsPx.x + display.boundsPx.w) -
      Math.max(rectPx.x, display.boundsPx.x)
    const workTop = Math.max(display.boundsPx.y, display.workAreaPx.y)
    return (
      ovX >= minCrossOverlap(rectPx.w) &&
      rectPx.y >= display.boundsPx.y - offscreenMin &&
      rectPx.y <= workTop + peekMax
    )
  }

  const ovY =
    Math.min(rectPx.y + rectPx.h, display.boundsPx.y + display.boundsPx.h) -
    Math.max(rectPx.y, display.boundsPx.y)
  if (ovY < minCrossOverlap(rectPx.h)) return false

  if (edge === 'left') {
    return rectPx.x >= display.boundsPx.x - offscreenMin && rectPx.x <= display.boundsPx.x + peekMax
  }

  const monRight = display.boundsPx.x + display.boundsPx.w
  return rectPx.x + rectPx.w >= monRight - peekMax && rectPx.x + rectPx.w <= monRight + offscreenMin
}

function serializeIndicatorsByDisplay(
  byDisplay: Record<string, ExternalEdgeDrawerIndicator[]>
): string {
  const keys = Object.keys(byDisplay).sort()
  const ordered: Record<string, ExternalEdgeDrawerIndicator[]> = {}
  for (const key of keys) {
    ordered[key] = byDisplay[key]
  }
  return JSON.stringify(ordered)
}

function serializeHwndSet(hwnds: ReadonlySet<string>): string {
  return Array.from(hwnds).sort().join('\0')
}

export class ExternalEdgeDrawerController {
  private readonly pollIntervalMs: number
  private readonly now: () => number
  private readonly tracked = new Map<string, TrackedDrawerEntry>()
  private pollTimer: NodeJS.Timeout | null = null
  private lastTrackedKey = ''
  private lastIndicatorsKey = serializeIndicatorsByDisplay({})
  private lastIndicatorsByDisplay: Record<string, ExternalEdgeDrawerIndicator[]> = {}

  constructor(private readonly deps: ExternalEdgeDrawerControllerDeps) {
    this.pollIntervalMs = deps.pollIntervalMs ?? EXTERNAL_EDGE_DRAWER_POLL_INTERVAL_MS
    this.now = deps.now ?? (() => Date.now())
  }

  private emitIfChanged(): boolean {
    const nextHwnds = new Set(this.tracked.keys())
    const nextTrackedKey = serializeHwndSet(nextHwnds)
    let changed = false
    if (nextTrackedKey !== this.lastTrackedKey) {
      this.lastTrackedKey = nextTrackedKey
      this.deps.onTrackedHwndsChanged?.(nextHwnds)
      changed = true
    }

    const byDisplay: Record<string, ExternalEdgeDrawerIndicator[]> = {}
    for (const entry of this.tracked.values()) {
      if (entry.edge !== 'top' || entry.spanDip.w <= 0) continue
      let list = byDisplay[entry.displayId]
      if (!list) {
        list = []
        byDisplay[entry.displayId] = list
      }
      list.push({
        hwnd: entry.hwnd,
        displayId: entry.displayId,
        title: entry.title,
        ...(entry.processName ? { processName: entry.processName } : {}),
        edge: entry.edge,
        state: entry.state,
        spanDip: { x: entry.spanDip.x, w: entry.spanDip.w },
      })
    }
    for (const list of Object.values(byDisplay)) {
      list.sort((a, b) => (a.spanDip.x !== b.spanDip.x ? a.spanDip.x - b.spanDip.x : a.hwnd.localeCompare(b.hwnd)))
    }

    const nextIndicatorsKey = serializeIndicatorsByDisplay(byDisplay)
    if (nextIndicatorsKey !== this.lastIndicatorsKey) {
      this.lastIndicatorsKey = nextIndicatorsKey
      this.lastIndicatorsByDisplay = byDisplay
      this.deps.onIndicatorsChanged?.(this.cloneIndicatorsByDisplay(byDisplay))
      changed = true
    }

    return changed
  }

  private cloneIndicatorsByDisplay(
    byDisplay: Record<string, ExternalEdgeDrawerIndicator[]>
  ): Record<string, ExternalEdgeDrawerIndicator[]> {
    const out: Record<string, ExternalEdgeDrawerIndicator[]> = {}
    for (const [displayId, list] of Object.entries(byDisplay)) {
      out[displayId] = list.map((item) => ({
        ...item,
        spanDip: { ...item.spanDip },
      }))
    }
    return out
  }

  private maybePlaceBelowTopbar(
    entry: TrackedDrawerEntry,
    win: TopmostExternalWindowInfo,
    display: ExternalEdgeDrawerDisplayLike,
    topbar: ExternalEdgeDrawerTopbarLike | undefined,
    shellZByHwnd: ReadonlyMap<string, number>,
    nowTs: number,
    fallbackDisplays: Set<string>
  ): void {
    if (entry.edge !== 'top' || entry.mode !== 'below-topbar') return
    if (!topbar || !topbar.visible || topbar.suppressedByFullscreen || !topbar.hwnd) return
    const topbarZ = shellZByHwnd.get(topbar.hwnd)
    if (topbarZ === undefined || win.zIndex >= topbarZ) return

    const sf = display.scaleFactor > 0 ? display.scaleFactor : 1
    const workTop = Math.max(display.boundsPx.y, display.workAreaPx.y)
    const shouldBeBelowTopbar =
      entry.state === 'retracted' ||
      win.boundsPx.y >= workTop - EXTERNAL_DRAWER_EXPANDED_ABOVE_TOLERANCE_DIP * sf
    if (!shouldBeBelowTopbar) return

    if (nowTs < entry.cooldownUntil) return
    const cutoff = nowTs - EXTERNAL_DRAWER_TUG_WINDOW_MS
    entry.attemptTimestamps = entry.attemptTimestamps.filter((ts) => ts >= cutoff)
    if (entry.attemptTimestamps.length >= EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS) {
      entry.cooldownUntil = nowTs + EXTERNAL_DRAWER_TUG_COOLDOWN_MS
      return
    }

    entry.attemptTimestamps.push(nowTs)
    const placed = this.deps.placeDrawerAfterTopbar(win.hwnd, topbar.hwnd)
    if (!placed) {
      fallbackDisplays.add(entry.displayId)
    }
  }

  sync(): boolean {
    if (!this.deps.isEnabled()) {
      if (this.tracked.size === 0 && this.lastTrackedKey === '' && Object.keys(this.lastIndicatorsByDisplay).length === 0) {
        return false
      }
      this.tracked.clear()
      return this.emitIfChanged()
    }

    const displays = this.deps.getDisplays()
    const displayById = new Map<string, ExternalEdgeDrawerDisplayLike>()
    for (const d of displays) displayById.set(d.id, d)

    const topbars = this.deps.getTopbars()
    const topbarByDisplay = new Map<string, ExternalEdgeDrawerTopbarLike>()
    const shellHwnds = new Set<string>()
    for (const tb of topbars) {
      if (tb.hwnd) {
        topbarByDisplay.set(tb.displayId, tb)
        shellHwnds.add(tb.hwnd)
      }
    }

    const rules = this.deps.getWindowRules()
    const scan = this.deps.scanTopmostBand(shellHwnds)
    const seenHwnds = new Set<string>()
    const fallbackDisplays = new Set<string>()
    const nowTs = this.now()

    for (const win of scan.externalWindows) {
      const rule = matchWindowRule(
        { processName: win.processName, windowClass: win.windowClass, title: win.title },
        rules
      )
      if (rule?.edgeDrawer === false) {
        this.tracked.delete(win.hwnd)
        continue
      }

      const mode: WindowRuleEdgeDrawerMode = rule?.edgeDrawerMode ?? 'below-topbar'
      const allowTop = rule?.edgeDrawer !== 'side'
      const allowSide = rule?.edgeDrawer !== 'top'
      const prev = this.tracked.get(win.hwnd)

      const retracted = detectRetractedDrawer(displays, win.boundsPx, allowTop, allowSide)
      let display: ExternalEdgeDrawerDisplayLike | undefined
      let edge: ExternalEdgeDrawerEdge | undefined
      let state: ExternalEdgeDrawerState | undefined

      if (retracted) {
        display = retracted.display
        edge = retracted.edge
        state = 'retracted'
      } else if (prev) {
        const prevDisplay = displayById.get(prev.displayId)
        const edgeStillAllowed = prev.edge === 'top' ? allowTop : allowSide
        if (
          prevDisplay &&
          edgeStillAllowed &&
          isStillAnchoredExpanded(prevDisplay, prev.edge, win.boundsPx)
        ) {
          display = prevDisplay
          edge = prev.edge
          state = 'expanded'
        }
      }

      if (!display || !edge || !state) {
        if (prev) this.tracked.delete(win.hwnd)
        continue
      }

      seenHwnds.add(win.hwnd)
      const spanDip: HorizontalSpanDip =
        edge === 'top' ? computeTopSpanDip(display, win.boundsPx) : { x: 0, w: 0 }

      const entry: TrackedDrawerEntry = prev
        ? {
            ...prev,
            displayId: display.id,
            title: win.title,
            ...(win.processName ? { processName: win.processName } : {}),
            edge,
            state,
            mode,
            spanDip,
          }
        : {
            hwnd: win.hwnd,
            displayId: display.id,
            title: win.title,
            ...(win.processName ? { processName: win.processName } : {}),
            edge,
            state,
            mode,
            spanDip,
            attemptTimestamps: [],
            cooldownUntil: 0,
          }
      this.tracked.set(win.hwnd, entry)

      this.maybePlaceBelowTopbar(
        entry,
        win,
        display,
        topbarByDisplay.get(display.id),
        scan.shellZByHwnd,
        nowTs,
        fallbackDisplays
      )
    }

    for (const hwnd of [...this.tracked.keys()]) {
      if (!seenHwnds.has(hwnd)) {
        this.tracked.delete(hwnd)
      }
    }

    for (const displayId of fallbackDisplays) {
      this.deps.onRaiseTopbarFallback?.(displayId)
    }

    return this.emitIfChanged()
  }

  syncPoll(): void {
    const hasLiveTopbar =
      this.deps.isEnabled() &&
      this.deps.getTopbars().some((tb) => tb.visible && !tb.suppressedByFullscreen && Boolean(tb.hwnd))
    if (!hasLiveTopbar) {
      if (this.pollTimer) {
        clearInterval(this.pollTimer)
        this.pollTimer = null
      }
      return
    }
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      if (!this.deps.isEnabled()) {
        this.sync()
        this.syncPoll()
        return
      }
      this.sync()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }

  getIndicators(displayId?: string): ExternalEdgeDrawerIndicator[] {
    if (displayId) {
      return (this.lastIndicatorsByDisplay[displayId] ?? []).map((item) => ({
        ...item,
        spanDip: { ...item.spanDip },
      }))
    }
    const out: ExternalEdgeDrawerIndicator[] = []
    for (const list of Object.values(this.lastIndicatorsByDisplay)) {
      for (const item of list) {
        out.push({
          ...item,
          spanDip: { ...item.spanDip },
        })
      }
    }
    return out
  }

  getTrackedHwnds(): Set<string> {
    return new Set(this.tracked.keys())
  }

  getTopOccupiedSpansDip(displayId: string): HorizontalSpanDip[] {
    return (this.lastIndicatorsByDisplay[displayId] ?? []).map((item) => ({ ...item.spanDip }))
  }
}
