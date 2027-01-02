import type { HyprDirection } from './dwindle-tree'
import type { PerMonitorLayoutMode, SimpleRect } from './scene-schema'
import type { TaskbarMode } from './rpc-protocol'

export type MonitorMode = 'all-managed' | 'primary-only' | 'custom'
export type ActiveOverlayTarget = 'cursor' | 'focused-window' | 'primary'
export type ShowDesktopScope = 'all' | 'active-monitor'
export type SecondaryTopbarMode = 'full' | 'minimal' | 'none'

export interface DisplayMetrics {
  id: string
  displayKey: string
  label?: string
  isPrimary: boolean
  boundsDip: SimpleRect
  workAreaDip: SimpleRect
  boundsPx: SimpleRect
  workAreaPx: SimpleRect
  scaleFactor: number
  deviceName?: string
}

export interface PerMonitorConfig {
  managed?: boolean
  topbar?: SecondaryTopbarMode
  windowLayoutMode?: PerMonitorLayoutMode
}

export interface MonitorsConfig {
  mode: MonitorMode
  activeOverlayTarget: ActiveOverlayTarget
  showDesktopScope: ShowDesktopScope
  secondaryTopbar: SecondaryTopbarMode
  perMonitor: Record<string, PerMonitorConfig>
}

export const DEFAULT_MONITORS_CONFIG: MonitorsConfig = {
  mode: 'all-managed',
  activeOverlayTarget: 'focused-window',
  showDesktopScope: 'all',
  secondaryTopbar: 'minimal',
  perMonitor: {},
}

function sanitizeKeyPart(raw: string | undefined): string {
  if (!raw) return ''
  return raw
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 64)
}

export interface BuildDisplayKeyInput {
  label?: string
  deviceName?: string
  boundsPx: SimpleRect
  isPrimary: boolean
  index: number
}

/**
 * 生成稳定且可读的显示器指纹：
 * `<cleaned label|deviceName|display>-<w>x<h>`，仅当基础键与已使用键冲突时
 * （例如两台完全相同的显示器）才追加 `#n`。
 */
export function buildDisplayKey(input: BuildDisplayKeyInput, usedKeys?: ReadonlySet<string>): string {
  const labelPart = sanitizeKeyPart(input.label)
  const devicePart = sanitizeKeyPart(input.deviceName)
  const name = labelPart || devicePart || 'display'
  const w = Math.round(input.boundsPx.w)
  const h = Math.round(input.boundsPx.h)
  const base = `${name}-${w}x${h}`
  if (!usedKeys || !usedKeys.has(base)) return base
  let suffix = Math.max(1, Math.floor(input.index) + 1)
  let candidate = `${base}#${suffix}`
  while (usedKeys.has(candidate)) {
    suffix += 1
    candidate = `${base}#${suffix}`
  }
  return candidate
}

export function isDisplayManaged(
  display: Pick<DisplayMetrics, 'displayKey' | 'isPrimary'>,
  cfg: MonitorsConfig
): boolean {
  const override = cfg.perMonitor[display.displayKey]?.managed
  if (typeof override === 'boolean') return override
  if (cfg.mode === 'all-managed') return true
  if (cfg.mode === 'primary-only') return display.isPrimary
  return display.isPrimary
}

export function resolveDisplayTopbarMode(
  display: Pick<DisplayMetrics, 'displayKey' | 'isPrimary'>,
  cfg: MonitorsConfig
): SecondaryTopbarMode {
  const override = cfg.perMonitor[display.displayKey]?.topbar
  if (override) return override
  if (display.isPrimary) return 'full'
  return cfg.secondaryTopbar
}

export function findDisplayAtPointPx(
  displays: readonly DisplayMetrics[],
  xPx: number,
  yPx: number
): DisplayMetrics | null {
  if (displays.length === 0) return null
  for (const display of displays) {
    const b = display.boundsPx
    if (xPx >= b.x && xPx < b.x + b.w && yPx >= b.y && yPx < b.y + b.h) {
      return display
    }
  }
  let nearest: DisplayMetrics | null = null
  let nearestDist = Number.POSITIVE_INFINITY
  for (const display of displays) {
    const b = display.boundsPx
    const cx = b.x + b.w / 2
    const cy = b.y + b.h / 2
    const dx = xPx - cx
    const dy = yPx - cy
    const dist = dx * dx + dy * dy
    if (dist < nearestDist) {
      nearestDist = dist
      nearest = display
    }
  }
  return nearest
}

export function findDisplayForRectPx(
  displays: readonly DisplayMetrics[],
  rectPx: SimpleRect
): DisplayMetrics | null {
  if (displays.length === 0) return null
  let best: DisplayMetrics | null = null
  let bestArea = 0
  for (const display of displays) {
    const b = display.boundsPx
    const left = Math.max(b.x, rectPx.x)
    const top = Math.max(b.y, rectPx.y)
    const right = Math.min(b.x + b.w, rectPx.x + rectPx.w)
    const bottom = Math.min(b.y + b.h, rectPx.y + rectPx.h)
    const iw = Math.max(0, right - left)
    const ih = Math.max(0, bottom - top)
    const area = iw * ih
    if (area > bestArea) {
      bestArea = area
      best = display
    }
  }
  if (best) return best
  return findDisplayAtPointPx(displays, rectPx.x + rectPx.w / 2, rectPx.y + rectPx.h / 2)
}

export function findAdjacentDisplay(
  displays: readonly DisplayMetrics[],
  fromId: string,
  dir: HyprDirection
): DisplayMetrics | null {
  const srcDisplay = displays.find((d) => d.id === fromId)
  if (!srcDisplay) return null
  const src = srcDisplay.boundsPx
  const srcCx = src.x + src.w / 2
  const srcCy = src.y + src.h / 2

  let best: DisplayMetrics | null = null
  let bestHasOverlap = false
  let bestPrimary = Number.POSITIVE_INFINITY
  let bestSecondary = Number.POSITIVE_INFINITY

  for (const candDisplay of displays) {
    if (candDisplay.id === fromId) continue
    const cand = candDisplay.boundsPx
    const candCx = cand.x + cand.w / 2
    const candCy = cand.y + cand.h / 2

    let primaryGap = -1
    let overlap = 0
    let secondary = 0

    if (dir === 'r') {
      if (cand.x < src.x + src.w - 2) continue
      primaryGap = Math.max(0, cand.x - (src.x + src.w))
      overlap = Math.max(0, Math.min(src.y + src.h, cand.y + cand.h) - Math.max(src.y, cand.y))
      secondary = Math.abs(candCy - srcCy)
    } else if (dir === 'l') {
      if (cand.x + cand.w > src.x + 2) continue
      primaryGap = Math.max(0, src.x - (cand.x + cand.w))
      overlap = Math.max(0, Math.min(src.y + src.h, cand.y + cand.h) - Math.max(src.y, cand.y))
      secondary = Math.abs(candCy - srcCy)
    } else if (dir === 'd') {
      if (cand.y < src.y + src.h - 2) continue
      primaryGap = Math.max(0, cand.y - (src.y + src.h))
      overlap = Math.max(0, Math.min(src.x + src.w, cand.x + cand.w) - Math.max(src.x, cand.x))
      secondary = Math.abs(candCx - srcCx)
    } else {
      if (cand.y + cand.h > src.y + 2) continue
      primaryGap = Math.max(0, src.y - (cand.y + cand.h))
      overlap = Math.max(0, Math.min(src.x + src.w, cand.x + cand.w) - Math.max(src.x, cand.x))
      secondary = Math.abs(candCx - srcCx)
    }

    const hasOverlap = overlap > 0
    const better =
      best === null ||
      (hasOverlap && !bestHasOverlap) ||
      (hasOverlap === bestHasOverlap &&
        (primaryGap < bestPrimary - 2 ||
          (Math.abs(primaryGap - bestPrimary) <= 2 && secondary < bestSecondary)))

    if (better) {
      best = candDisplay
      bestHasOverlap = hasOverlap
      bestPrimary = primaryGap
      bestSecondary = secondary
    }
  }

  return best
}

export function computeDisplayWorkAreaPx(
  display: DisplayMetrics,
  options: { taskbarMode: TaskbarMode; topbarMode: SecondaryTopbarMode; topbarHeightDip?: number }
): SimpleRect {
  const b = display.boundsPx
  const wa = display.workAreaPx
  const sf = display.scaleFactor > 0 && Number.isFinite(display.scaleFactor) ? display.scaleFactor : 1
  const topbarPx =
    options.topbarMode === 'none' ? 0 : Math.round((options.topbarHeightDip ?? 40) * sf)

  const top = Math.max(wa.y, b.y + topbarPx)
  const bottom = options.taskbarMode === 'immersive' ? b.y + b.h : wa.y + wa.h
  const left = options.taskbarMode === 'immersive' ? b.x : wa.x
  const right = options.taskbarMode === 'immersive' ? b.x + b.w : wa.x + wa.w

  return {
    x: Math.round(left),
    y: Math.round(top),
    w: Math.max(320, Math.round(right - left)),
    h: Math.max(240, Math.round(bottom - top)),
  }
}

export function dipToPhysicalPoint(
  displays: readonly DisplayMetrics[],
  dipX: number,
  dipY: number
): { x: number; y: number } {
  const safeX = Number.isFinite(dipX) ? dipX : 0
  const safeY = Number.isFinite(dipY) ? dipY : 0
  if (displays.length === 0) {
    return { x: Math.round(safeX), y: Math.round(safeY) }
  }

  let matched: DisplayMetrics | null = null
  for (const d of displays) {
    const b = d.boundsDip
    if (safeX >= b.x && safeX < b.x + b.w && safeY >= b.y && safeY < b.y + b.h) {
      matched = d
      break
    }
  }

  if (!matched) {
    let bestDist = Number.POSITIVE_INFINITY
    for (const d of displays) {
      const b = d.boundsDip
      const clampedX = Math.max(b.x, Math.min(safeX, b.x + b.w))
      const clampedY = Math.max(b.y, Math.min(safeY, b.y + b.h))
      const dx = safeX - clampedX
      const dy = safeY - clampedY
      const dist = dx * dx + dy * dy
      if (dist < bestDist) {
        bestDist = dist
        matched = d
      }
    }
  }

  const target = matched ?? displays[0]
  const sf = target.scaleFactor > 0 && Number.isFinite(target.scaleFactor) ? target.scaleFactor : 1
  return {
    x: Math.round(target.boundsPx.x + (safeX - target.boundsDip.x) * sf),
    y: Math.round(target.boundsPx.y + (safeY - target.boundsDip.y) * sf),
  }
}

export function toWorkerWLocalRectPx(rectPx: SimpleRect, virtualBoundsPx: SimpleRect): SimpleRect {
  return {
    x: Math.round(rectPx.x - virtualBoundsPx.x),
    y: Math.round(rectPx.y - virtualBoundsPx.y),
    w: Math.round(rectPx.w),
    h: Math.round(rectPx.h),
  }
}
