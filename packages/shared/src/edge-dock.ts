import type { z } from 'zod'
import type { SimpleRect } from './scene-schema'
import type { DockEdgeSchema, EdgeDockConfigSchema } from './schemas'

export const EDGE_DOCK_DEFAULT_WIDTH = 400
export const EDGE_DOCK_DEFAULT_HEIGHT = 280
export const EDGE_DOCK_DEFAULT_PEEK_WIDTH = 112
export const EDGE_DOCK_DEFAULT_PEEK_HEIGHT = 10
export const EDGE_DOCK_PEEK_SHADOW_PAD = 4
export const EDGE_DOCK_SLOT_GAP = 8
export const EDGE_DOCK_MIN_PEEK_WIDTH = 56
export const EDGE_DOCK_EXPANDED_MARGIN_X = 24
export const EDGE_DOCK_EXPANDED_MARGIN_BOTTOM = 28
export const EDGE_DOCK_DEFAULT_HOVER_DELAY_MS = 110
export const EDGE_DOCK_DEFAULT_HIDE_DELAY_MS = 280
export const EDGE_DOCK_CLOSE_ANIM_MS = 190

export type DockEdge = z.infer<typeof DockEdgeSchema>

export type EdgeDockConfig = z.infer<typeof EdgeDockConfigSchema>

export interface NormalizedEdgeDockConfig {
  edge: DockEdge
  width: number
  height: number
  peekWidth: number
  peekHeight: number
  peekLabel: string
  accentColor?: string
  order: number
  hoverDelayMs: number
  hideDelayMs: number
  pinnable: boolean
}

export type EdgeDockPhase = 'peek' | 'open' | 'pinned' | 'closing'
export type EdgeDockSlotKind = 'plugin' | 'builtin-notifications'
export type EdgeDockIdleVisibility = 'peek' | 'hidden'
export type EdgeDockPresentMode = 'hover' | 'transient' | 'persistent'

export type ExternalEdgeDrawerEdge = 'top' | 'left' | 'right'
export type ExternalEdgeDrawerState = 'retracted' | 'expanded'

export interface HorizontalSpanDip {
  /** Display-local horizontal offset from displayBoundsDip.x (DIP). */
  x: number
  w: number
}

export interface ExternalEdgeDrawerIndicator {
  hwnd: string
  displayId: string
  title: string
  processName?: string
  edge: ExternalEdgeDrawerEdge
  state: ExternalEdgeDrawerState
  spanDip: HorizontalSpanDip
}

export interface EdgeDockBadge {
  count: number
  level: 'info' | 'success' | 'warning' | 'error'
  text?: string
}

export interface EdgeDockSlotLayout {
  pluginId: string
  displayId: string
  peekWindowRectDip: SimpleRect
  expandedWindowRectDip: SimpleRect
  expandedPanelRectDip: SimpleRect
  panelOffsetX: number
  panelWidth: number
  panelHeight: number
  peekOffsetX: number
  peekWidth: number
  peekHeight: number
}

export interface EdgeDockPluginState {
  pluginId: string
  displayId: string
  slotKind: EdgeDockSlotKind
  idleVisibility: EdgeDockIdleVisibility
  presentMode: EdgeDockPresentMode
  badge?: EdgeDockBadge
  phase: EdgeDockPhase
  pinned: boolean
  autoHidePaused: boolean
  inputFocused: boolean
  suppressedByFullscreen: boolean
  config: NormalizedEdgeDockConfig
  layout: EdgeDockSlotLayout
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

export function normalizeEdgeDockConfig(manifest: {
  name: string
  defaultRect?: { w?: number; h?: number }
  edgeDock?: EdgeDockConfig
}): NormalizedEdgeDockConfig {
  const d = manifest.edgeDock
  const rawW = d?.width ?? manifest.defaultRect?.w ?? EDGE_DOCK_DEFAULT_WIDTH
  const rawH = d?.height ?? manifest.defaultRect?.h ?? EDGE_DOCK_DEFAULT_HEIGHT
  const rawPeekW = d?.peekWidth ?? EDGE_DOCK_DEFAULT_PEEK_WIDTH
  const rawPeekH = d?.peekHeight ?? EDGE_DOCK_DEFAULT_PEEK_HEIGHT
  const rawLabel = (d?.peekLabel ?? manifest.name ?? '').trim().slice(0, 32)
  return {
    edge: d?.edge ?? 'top',
    width: clamp(Math.round(rawW), 220, 1200),
    height: clamp(Math.round(rawH), 140, 800),
    peekWidth: clamp(Math.round(rawPeekW), EDGE_DOCK_MIN_PEEK_WIDTH, 260),
    peekHeight: clamp(Math.round(rawPeekH), 6, 24),
    peekLabel: rawLabel || '抽屉',
    accentColor: d?.accentColor,
    order: typeof d?.order === 'number' && Number.isFinite(d.order) ? d.order : 0,
    hoverDelayMs: clamp(Math.round(d?.hoverDelayMs ?? EDGE_DOCK_DEFAULT_HOVER_DELAY_MS), 0, 2000),
    hideDelayMs: clamp(Math.round(d?.hideDelayMs ?? EDGE_DOCK_DEFAULT_HIDE_DELAY_MS), 0, 5000),
    pinnable: d?.pinnable !== false,
  }
}

export function computeTopEdgeDockLayout(
  displayBoundsDip: SimpleRect,
  items: Array<{
    pluginId: string
    displayId: string
    config: NormalizedEdgeDockConfig
  }>,
  opts?: { hasTopbar?: boolean; externalOccupiedSpans?: ReadonlyArray<HorizontalSpanDip> }
): EdgeDockSlotLayout[] {
  if (items.length === 0) return []

  const sorted = [...items].sort((a, b) => {
    if (a.config.order !== b.config.order) return a.config.order - b.config.order
    return a.pluginId.localeCompare(b.pluginId)
  })

  const hasTopbar = opts?.hasTopbar !== false
  const centerBandWidth = hasTopbar
    ? Math.max(
        180,
        displayBoundsDip.w -
          (displayBoundsDip.w >= 1120 ? 780 : Math.round(displayBoundsDip.w * 0.56))
      )
    : Math.max(180, displayBoundsDip.w - 48)

  const gapTotal = EDGE_DOCK_SLOT_GAP * Math.max(0, sorted.length - 1)
  const rawPeekSum = sorted.reduce((sum, item) => sum + item.config.peekWidth, 0)
  const availForEars = Math.max(0, centerBandWidth - gapTotal)

  let slotPeekWidths: number[]
  if (rawPeekSum + gapTotal <= centerBandWidth || rawPeekSum <= 0) {
    slotPeekWidths = sorted.map((item) => item.config.peekWidth)
  } else {
    const scale = availForEars / rawPeekSum
    slotPeekWidths = sorted.map((item) =>
      Math.max(EDGE_DOCK_MIN_PEEK_WIDTH, Math.floor(item.config.peekWidth * scale))
    )
  }

  const actualTotal =
    slotPeekWidths.reduce((sum, w) => sum + w, 0) + gapTotal
  const centeredX = Math.round(displayBoundsDip.x + (displayBoundsDip.w - actualTotal) / 2)
  let cursorX = centeredX

  const validSpans = (opts?.externalOccupiedSpans ?? []).filter(
    (s) => Number.isFinite(s.x) && Number.isFinite(s.w) && s.w > 0
  )
  if (validSpans.length > 0) {
    const displayLeft = displayBoundsDip.x
    const displayRight = displayBoundsDip.x + displayBoundsDip.w
    const bandLeft = displayLeft + Math.round((displayBoundsDip.w - centerBandWidth) / 2)
    const bandRight = bandLeft + centerBandWidth

    const blocked = validSpans
      .map((s) => ({
        start: Math.max(displayLeft, displayLeft + s.x - EDGE_DOCK_SLOT_GAP),
        end: Math.min(displayRight, displayLeft + s.x + s.w + EDGE_DOCK_SLOT_GAP),
      }))
      .filter((b) => b.end > b.start)
      .sort((a, b) => a.start - b.start)

    const merged: Array<{ start: number; end: number }> = []
    for (const seg of blocked) {
      const last = merged[merged.length - 1]
      if (last && seg.start <= last.end) {
        last.end = Math.max(last.end, seg.end)
      } else {
        merged.push({ ...seg })
      }
    }

    const overlapsCentered = merged.some(
      (b) => centeredX < b.end && centeredX + actualTotal > b.start
    )
    if (overlapsCentered) {
      const freeSegments: Array<{ start: number; end: number }> = []
      let freeStart = bandLeft
      for (const b of merged) {
        if (b.end <= freeStart) continue
        if (b.start >= bandRight) break
        if (b.start > freeStart) {
          freeSegments.push({ start: freeStart, end: Math.min(bandRight, b.start) })
        }
        freeStart = Math.max(freeStart, b.end)
      }
      if (freeStart < bandRight) {
        freeSegments.push({ start: freeStart, end: bandRight })
      }

      let bestCand: number | null = null
      let bestDist = Infinity
      for (const seg of freeSegments) {
        if (seg.end - seg.start < actualTotal) continue
        const cand = clamp(centeredX, seg.start, seg.end - actualTotal)
        const dist = Math.abs(cand - centeredX)
        if (dist < bestDist) {
          bestDist = dist
          bestCand = cand
        }
      }
      if (bestCand !== null) {
        cursorX = Math.round(bestCand)
      }
    }
  }

  return sorted.map((item, idx) => {
    const slotPeekW = slotPeekWidths[idx]
    const slotX = cursorX
    cursorX += slotPeekW + EDGE_DOCK_SLOT_GAP

    const peekWindowRectDip: SimpleRect = {
      x: slotX,
      y: displayBoundsDip.y,
      w: slotPeekW,
      h: item.config.peekHeight + EDGE_DOCK_PEEK_SHADOW_PAD,
    }

    const panelW = Math.min(item.config.width, Math.max(220, displayBoundsDip.w - 16))
    const panelH = Math.min(item.config.height, Math.max(72, displayBoundsDip.h - 24))
    const earCenterX = slotX + slotPeekW / 2
    const panelX = clamp(
      Math.round(earCenterX - panelW / 2),
      displayBoundsDip.x + 8,
      displayBoundsDip.x + displayBoundsDip.w - panelW - 8
    )

    const expandedPanelRectDip: SimpleRect = {
      x: panelX,
      y: displayBoundsDip.y,
      w: panelW,
      h: panelH,
    }

    const winLeft = Math.max(
      displayBoundsDip.x,
      Math.min(slotX, panelX - EDGE_DOCK_EXPANDED_MARGIN_X)
    )
    const winRight = Math.min(
      displayBoundsDip.x + displayBoundsDip.w,
      Math.max(slotX + slotPeekW, panelX + panelW + EDGE_DOCK_EXPANDED_MARGIN_X)
    )
    const winBottom = Math.min(
      displayBoundsDip.y + displayBoundsDip.h,
      displayBoundsDip.y + panelH + EDGE_DOCK_EXPANDED_MARGIN_BOTTOM
    )

    const expandedWindowRectDip: SimpleRect = {
      x: winLeft,
      y: displayBoundsDip.y,
      w: winRight - winLeft,
      h: winBottom - displayBoundsDip.y,
    }

    return {
      pluginId: item.pluginId,
      displayId: item.displayId,
      peekWindowRectDip,
      expandedWindowRectDip,
      expandedPanelRectDip,
      panelOffsetX: panelX - winLeft,
      panelWidth: panelW,
      panelHeight: panelH,
      peekOffsetX: slotX - winLeft,
      peekWidth: slotPeekW,
      peekHeight: item.config.peekHeight,
    }
  })
}

export function isPointInRect(
  pt: { x: number; y: number },
  rect: SimpleRect,
  pad = 0
): boolean {
  return (
    pt.x >= rect.x - pad &&
    pt.x <= rect.x + rect.w + pad &&
    pt.y >= rect.y - pad &&
    pt.y <= rect.y + rect.h + pad
  )
}
