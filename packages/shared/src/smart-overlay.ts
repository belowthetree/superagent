import { getDeckDirections, getDeckHudMetrics, normalizeDeckHudSize, type DeckPagerSide } from './deck-layout'
import type { SimpleRect } from './scene-schema'

export type OverlayDrawerPhase = 'retracted' | 'home' | 'router-viewer'

export type OverlayRetractedEdgeMode = 'thin-handle' | 'hidden' | 'peek'

export type OverlayDockPosition =
  | 'top-center'
  | 'bottom-center'
  | 'left-center'
  | 'right-center'

export type OverlayDockAutoHideMode = 'hover' | 'always-visible'

export type OverlayDrawerDisplayTarget = 'primary' | 'active'

export type OverlayDrawerNavAction =
  | { type: 'nav'; dir: 'l' | 'r' }
  | { type: 'open'; phase?: 'home' | 'router-viewer' }
  | { type: 'retract' }
  | { type: 'toggle'; target?: 'home' | 'router-viewer' }

export interface SmartOverlayDockConfig {
  position: OverlayDockPosition
  autoHide: OverlayDockAutoHideMode
  size: number
  fullscreenAutoHide: boolean
  hideOnMaximized: boolean
}

export interface SmartOverlayWidgetsConfig {
  enabled: boolean
  defaultPinned: boolean
  maxOpenWindows: number
}

export interface SmartOverlayConfig {
  pagerSide?: DeckPagerSide
  retractedEdgeMode: OverlayRetractedEdgeMode
  drawerWidthRatio: number
  autoRetractOnBlur: boolean
  globalWinArrowPull: boolean
  drawerDisplayTarget: OverlayDrawerDisplayTarget
  dock: SmartOverlayDockConfig
  widgets: SmartOverlayWidgetsConfig
}

export interface SmartOverlayConfigPatch {
  pagerSide?: DeckPagerSide | null
  retractedEdgeMode?: OverlayRetractedEdgeMode
  drawerWidthRatio?: number
  autoRetractOnBlur?: boolean
  globalWinArrowPull?: boolean
  drawerDisplayTarget?: OverlayDrawerDisplayTarget
  dock?: Partial<SmartOverlayDockConfig>
  widgets?: Partial<SmartOverlayWidgetsConfig>
}

export interface OverlayDrawerState {
  active: boolean
  displayId: string
  phase: OverlayDrawerPhase
  pagerSide: DeckPagerSide
  retractedEdgeMode: OverlayRetractedEdgeMode
  peekWidthDip: number
  drawerWidthRatio: number
  animating: boolean
  workAreaDip?: SimpleRect
  windowOriginX?: number
  /** 两阶段展开握手序号：置位时渲染端先清空拉手为全透明帧并回传 overlayDrawer.notifyOpenPrepared，避免宿主先扩窗导致旧拉手贴图跳移或拉伸 */
  preparingOpenSeq?: number
}

export interface OverlayDockState {
  visible: boolean
  expanded: boolean
  pinnedOpen: boolean
  displayId: string
  position: OverlayDockPosition
  autoHide: OverlayDockAutoHideMode
  size: number
  suppressedByFullscreen: boolean
  pluginsPopoverOpen: boolean
  widgetCount: number
  openWidgetCount: number
  edgeDockCount: number
  notificationUnreadCount: number
  notificationPersistentCount: number
  suppressedByMaximized?: boolean
}

export interface WidgetWindowRuntimeInfo {
  nodeId: string
  pluginId: string
  tier: 0 | 1 | 2
  displayId: string
  rectDip: SimpleRect
  pinned: boolean
  visible: boolean
}

export interface OverlayDockWindowItem {
  hwnd: string
  title: string
  processName?: string
  iconDataUrl?: string
  displayId?: string
  isForeground: boolean
  isMinimized: boolean
}

export const OVERLAY_DRAWER_WIDTH_RATIO_MIN = 0.45
export const OVERLAY_DRAWER_WIDTH_RATIO_MAX = 1.0
export const OVERLAY_DRAWER_WIDTH_RATIO_DEFAULT = 1.0

export const OVERLAY_DOCK_SIZE_DEFAULT_DIP = 48
export const OVERLAY_DOCK_HOVER_DELAY_MS = 110
export const OVERLAY_DOCK_HIDE_DELAY_MS = 280
export const OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP = 72
export const OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP = 6
export const OVERLAY_DOCK_EDGE_OFFSET_DIP = 8
export const OVERLAY_DOCK_REVEAL_EDGE_DIP = 4

export const OVERLAY_THIN_HANDLE_WIDTH_DIP = 6
export const OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP = 28
export const OVERLAY_THIN_HANDLE_HEIGHT_DIP = 120

export const OVERLAY_WIDGET_MAX_OPEN_MIN = 1
export const OVERLAY_WIDGET_MAX_OPEN_MAX = 32
export const OVERLAY_WIDGET_MAX_OPEN_DEFAULT = 16
export const OVERLAY_WIDGET_MIN_WIDTH_DIP = 160
export const OVERLAY_WIDGET_MIN_HEIGHT_DIP = 100

export const DEFAULT_SMART_OVERLAY_CONFIG: SmartOverlayConfig = {
  retractedEdgeMode: 'thin-handle',
  drawerWidthRatio: OVERLAY_DRAWER_WIDTH_RATIO_DEFAULT,
  autoRetractOnBlur: true,
  globalWinArrowPull: false,
  drawerDisplayTarget: 'primary',
  dock: {
    position: 'bottom-center',
    autoHide: 'always-visible',
    size: OVERLAY_DOCK_SIZE_DEFAULT_DIP,
    fullscreenAutoHide: true,
    hideOnMaximized: true,
  },
  widgets: {
    enabled: true,
    defaultPinned: false,
    maxOpenWindows: OVERLAY_WIDGET_MAX_OPEN_DEFAULT,
  },
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.max(min, Math.min(max, value))
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function isPagerSide(value: unknown): value is DeckPagerSide {
  return value === 'left' || value === 'right'
}

export function normalizeSmartOverlayConfig(
  raw?: SmartOverlayConfigPatch | null,
  fallbackDeckPagerSide?: DeckPagerSide
): SmartOverlayConfig {
  const pagerSide = isPagerSide(raw?.pagerSide)
    ? raw.pagerSide
    : isPagerSide(fallbackDeckPagerSide)
      ? fallbackDeckPagerSide
      : undefined

  const retractedEdgeMode: OverlayRetractedEdgeMode =
    raw?.retractedEdgeMode === 'thin-handle' ||
    raw?.retractedEdgeMode === 'hidden' ||
    raw?.retractedEdgeMode === 'peek'
      ? raw.retractedEdgeMode
      : DEFAULT_SMART_OVERLAY_CONFIG.retractedEdgeMode

  const drawerWidthRatio = Number(
    clamp(
      finiteOr(raw?.drawerWidthRatio, OVERLAY_DRAWER_WIDTH_RATIO_DEFAULT),
      OVERLAY_DRAWER_WIDTH_RATIO_MIN,
      OVERLAY_DRAWER_WIDTH_RATIO_MAX
    ).toFixed(4)
  )

  const drawerDisplayTarget: OverlayDrawerDisplayTarget =
    raw?.drawerDisplayTarget === 'active' || raw?.drawerDisplayTarget === 'primary'
      ? raw.drawerDisplayTarget
      : DEFAULT_SMART_OVERLAY_CONFIG.drawerDisplayTarget

  const rawDockPos = raw?.dock?.position
  const position: OverlayDockPosition =
    rawDockPos === 'top-center' ||
    rawDockPos === 'bottom-center' ||
    rawDockPos === 'left-center' ||
    rawDockPos === 'right-center'
      ? rawDockPos
      : DEFAULT_SMART_OVERLAY_CONFIG.dock.position

  const rawAutoHide = raw?.dock?.autoHide
  const autoHide: OverlayDockAutoHideMode =
    rawAutoHide === 'hover' || rawAutoHide === 'always-visible'
      ? rawAutoHide
      : DEFAULT_SMART_OVERLAY_CONFIG.dock.autoHide

  const maxOpenWindows = Math.round(
    clamp(
      finiteOr(raw?.widgets?.maxOpenWindows, OVERLAY_WIDGET_MAX_OPEN_DEFAULT),
      OVERLAY_WIDGET_MAX_OPEN_MIN,
      OVERLAY_WIDGET_MAX_OPEN_MAX
    )
  )

  return {
    ...(pagerSide ? { pagerSide } : {}),
    retractedEdgeMode,
    drawerWidthRatio,
    autoRetractOnBlur:
      typeof raw?.autoRetractOnBlur === 'boolean'
        ? raw.autoRetractOnBlur
        : DEFAULT_SMART_OVERLAY_CONFIG.autoRetractOnBlur,
    globalWinArrowPull:
      typeof raw?.globalWinArrowPull === 'boolean'
        ? raw.globalWinArrowPull
        : DEFAULT_SMART_OVERLAY_CONFIG.globalWinArrowPull,
    drawerDisplayTarget,
    dock: {
      position,
      autoHide,
      size: normalizeDeckHudSize(raw?.dock?.size, OVERLAY_DOCK_SIZE_DEFAULT_DIP),
      fullscreenAutoHide:
        typeof raw?.dock?.fullscreenAutoHide === 'boolean'
          ? raw.dock.fullscreenAutoHide
          : DEFAULT_SMART_OVERLAY_CONFIG.dock.fullscreenAutoHide,
      hideOnMaximized:
        typeof raw?.dock?.hideOnMaximized === 'boolean'
          ? raw.dock.hideOnMaximized
          : DEFAULT_SMART_OVERLAY_CONFIG.dock.hideOnMaximized,
    },
    widgets: {
      enabled:
        typeof raw?.widgets?.enabled === 'boolean'
          ? raw.widgets.enabled
          : DEFAULT_SMART_OVERLAY_CONFIG.widgets.enabled,
      defaultPinned:
        typeof raw?.widgets?.defaultPinned === 'boolean'
          ? raw.widgets.defaultPinned
          : DEFAULT_SMART_OVERLAY_CONFIG.widgets.defaultPinned,
      maxOpenWindows,
    },
  }
}

export function reduceOverlayDrawerNavigation(
  phase: OverlayDrawerPhase,
  action: OverlayDrawerNavAction,
  pagerSide: DeckPagerSide = 'right'
): { phase: OverlayDrawerPhase; changed: boolean } {
  const { enterDir, returnDir } = getDeckDirections(pagerSide)

  if (action.type === 'retract') {
    return { phase: 'retracted', changed: phase !== 'retracted' }
  }
  if (action.type === 'open') {
    const nextPhase = action.phase ?? 'home'
    return { phase: nextPhase, changed: phase !== nextPhase }
  }
  if (action.type === 'toggle') {
    const target = action.target ?? 'home'
    const nextPhase: OverlayDrawerPhase = phase === target ? 'retracted' : target
    return { phase: nextPhase, changed: phase !== nextPhase }
  }

  const stepForward = action.dir === enterDir
  const stepBackward = action.dir === returnDir

  if (phase === 'retracted') {
    if (stepBackward) return { phase: 'home', changed: true }
    return { phase: 'retracted', changed: false }
  }
  if (phase === 'home') {
    if (stepBackward) return { phase: 'router-viewer', changed: true }
    if (stepForward) return { phase: 'retracted', changed: true }
    return { phase: 'home', changed: false }
  }
  // router-viewer
  if (stepForward) return { phase: 'home', changed: true }
  return { phase: 'router-viewer', changed: false }
}

export function computeOverlayDockBoundsDip(
  workAreaDip: SimpleRect,
  dockConfig: Pick<SmartOverlayDockConfig, 'position' | 'size'>,
  expanded: boolean,
  panelSizeDip?: { w?: number; h?: number },
  opts?: { shadowPadDip?: number; edgeOffsetDip?: number }
): SimpleRect {
  const waX = Math.round(finiteOr(workAreaDip.x, 0))
  const waY = Math.round(finiteOr(workAreaDip.y, 0))
  const waW = Math.max(1, Math.round(finiteOr(workAreaDip.w, 1280)))
  const waH = Math.max(1, Math.round(finiteOr(workAreaDip.h, 720)))

  const isHorizontal =
    dockConfig.position === 'top-center' || dockConfig.position === 'bottom-center'
  const dockSize = normalizeDeckHudSize(dockConfig.size, OVERLAY_DOCK_SIZE_DEFAULT_DIP)
  const edgeOffset = Math.max(0, Math.round(finiteOr(opts?.edgeOffsetDip, OVERLAY_DOCK_EDGE_OFFSET_DIP)))
  const shadowPad = expanded
    ? Math.max(0, Math.round(finiteOr(opts?.shadowPadDip, 0)))
    : 0

  const defaultExpandedW = isHorizontal ? Math.min(460, waW) : dockSize
  const defaultExpandedH = isHorizontal ? dockSize : Math.min(360, waH)

  const rawW = expanded
    ? finiteOr(panelSizeDip?.w, defaultExpandedW) + shadowPad * 2
    : isHorizontal
      ? OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP
      : OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP
  const rawH = expanded
    ? finiteOr(panelSizeDip?.h, defaultExpandedH) + shadowPad * 2
    : isHorizontal
      ? OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP
      : OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP

  const w = clamp(Math.round(rawW), 1, waW)
  const h = clamp(Math.round(rawH), 1, waH)

  const offset = expanded ? edgeOffset : 0
  let x: number
  let y: number

  switch (dockConfig.position) {
    case 'bottom-center':
      x = Math.round(waX + (waW - w) / 2)
      y = waY + waH - h - offset
      break
    case 'left-center':
      x = waX + offset
      y = Math.round(waY + (waH - h) / 2)
      break
    case 'right-center':
      x = waX + waW - w - offset
      y = Math.round(waY + (waH - h) / 2)
      break
    case 'top-center':
    default:
      x = Math.round(waX + (waW - w) / 2)
      y = waY + offset
      break
  }

  return {
    x: clamp(x, waX, waX + waW - w),
    y: clamp(y, waY, waY + waH - h),
    w,
    h,
  }
}

export function computeRetractedHandleRectDip(
  workAreaDip: SimpleRect,
  mode: OverlayRetractedEdgeMode,
  pagerSide: DeckPagerSide = 'right',
  peekWidthDip = 48,
  hovered = false
): SimpleRect | null {
  if (mode === 'hidden') return null

  const waX = Math.round(finiteOr(workAreaDip.x, 0))
  const waY = Math.round(finiteOr(workAreaDip.y, 0))
  const waW = Math.max(1, Math.round(finiteOr(workAreaDip.w, 1280)))
  const waH = Math.max(1, Math.round(finiteOr(workAreaDip.h, 720)))

  const w =
    mode === 'peek'
      ? Math.min(waW, Math.round(clamp(finiteOr(peekWidthDip, 48), Math.min(24, waW), 96)))
      : Math.min(waW, hovered ? OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP : OVERLAY_THIN_HANDLE_WIDTH_DIP)
  const h =
    mode === 'peek'
      ? waH
      : Math.min(OVERLAY_THIN_HANDLE_HEIGHT_DIP, Math.max(Math.min(48, waH), Math.min(waH, OVERLAY_THIN_HANDLE_HEIGHT_DIP)))

  const x = pagerSide === 'left' ? waX + waW - w : waX
  const y = mode === 'peek' ? waY : Math.round(waY + (waH - h) / 2)

  return {
    x: clamp(x, waX, waX + waW - w),
    y: clamp(y, waY, waY + waH - h),
    w,
    h,
  }
}

export function clampWidgetWindowRectDip(
  rect: SimpleRect,
  workAreaDip: SimpleRect,
  minSize?: { w?: number; h?: number }
): SimpleRect {
  const waX = Math.round(finiteOr(workAreaDip.x, 0))
  const waY = Math.round(finiteOr(workAreaDip.y, 0))
  const waW = Math.max(1, Math.round(finiteOr(workAreaDip.w, 1280)))
  const waH = Math.max(1, Math.round(finiteOr(workAreaDip.h, 720)))

  const effMinW = Math.min(waW, Math.max(1, Math.round(finiteOr(minSize?.w, OVERLAY_WIDGET_MIN_WIDTH_DIP))))
  const effMinH = Math.min(waH, Math.max(1, Math.round(finiteOr(minSize?.h, OVERLAY_WIDGET_MIN_HEIGHT_DIP))))

  const fallbackW = Math.min(waW, Math.max(effMinW, 320))
  const fallbackH = Math.min(waH, Math.max(effMinH, 220))

  const w = clamp(Math.round(finiteOr(rect.w, fallbackW)), effMinW, waW)
  const h = clamp(Math.round(finiteOr(rect.h, fallbackH)), effMinH, waH)

  const fallbackX = Math.round(waX + (waW - w) / 2)
  const fallbackY = Math.round(waY + (waH - h) / 2)

  const x = clamp(Math.round(finiteOr(rect.x, fallbackX)), waX, waX + waW - w)
  const y = clamp(Math.round(finiteOr(rect.y, fallbackY)), waY, waY + waH - h)

  return { x, y, w, h }
}

/**
 * 将多次连续的 SmartOverlayConfigPatch 原子累积合并（用于防抖窗口内的并发控件修改）。
 * - 顶层字段按最新值覆盖（显式保留 `pagerSide: null` 以表达「清除覆写、跟随默认」）；
 * - `dock` / `widgets` 子对象浅合并兄弟字段，防止丢修改。
 */
export function mergeSmartOverlayConfigPatches(
  base: SmartOverlayConfigPatch | null | undefined,
  incoming: SmartOverlayConfigPatch
): SmartOverlayConfigPatch {
  const next: SmartOverlayConfigPatch = { ...(base ?? {}) }
  if ('pagerSide' in incoming) next.pagerSide = incoming.pagerSide
  if (incoming.retractedEdgeMode !== undefined) {
    next.retractedEdgeMode = incoming.retractedEdgeMode
  }
  if (incoming.drawerWidthRatio !== undefined) {
    next.drawerWidthRatio = incoming.drawerWidthRatio
  }
  if (incoming.autoRetractOnBlur !== undefined) {
    next.autoRetractOnBlur = incoming.autoRetractOnBlur
  }
  if (incoming.globalWinArrowPull !== undefined) {
    next.globalWinArrowPull = incoming.globalWinArrowPull
  }
  if (incoming.drawerDisplayTarget !== undefined) {
    next.drawerDisplayTarget = incoming.drawerDisplayTarget
  }
  if (incoming.dock) {
    next.dock = { ...(base?.dock ?? {}), ...incoming.dock }
  }
  if (incoming.widgets) {
    next.widgets = { ...(base?.widgets ?? {}), ...incoming.widgets }
  }
  return next
}

/**
 * 计算 `smart-overlay` 底部常驻 Dock 对应的 Windows Bottom AppBar 预留高度（DIP）。
 * 例如默认 `dockSize = 48` → `48 + 8 + 4 = 60px`。
 */
export function computeOverlayBottomAppBarHeightDip(dockSizeDip?: number): number {
  const hud = getDeckHudMetrics(dockSizeDip ?? OVERLAY_DOCK_SIZE_DEFAULT_DIP)
  return Math.max(44, hud.barHeightDip + hud.bottomOffsetDip + 4)
}

/**
 * 按上一帧顺序稳定排布底部 Dock 外部应用窗口图标：
 * - 过滤 superagent 自身窗口与重复 hwnd；
 * - 保留已有窗口相对位置，新窗口追加到末尾，防止点击切换焦点时图标跳动。
 */
export interface OverlayDockWindowInput {
  hwnd: string
  title?: string
  processName?: string
  iconDataUrl?: string
  displayId?: string
  isForeground?: boolean
  isMinimized?: boolean
  isSuperagent?: boolean
  windowRole?: string
}

export interface BuildStableOverlayDockWindowsOptions {
  foregroundHwnd?: string | null
  fallbackActiveHwnd?: string | null
  preserveActiveWhenForegroundMissing?: boolean
}

export function buildStableOverlayDockWindows(
  windows: readonly OverlayDockWindowInput[],
  prevOrder: readonly string[],
  opts?: BuildStableOverlayDockWindowsOptions
): { items: OverlayDockWindowItem[]; nextOrder: string[]; activeHwnd: string | null } {
  const byHwnd = new Map<string, OverlayDockWindowItem>()
  for (const w of windows) {
    if (!w?.hwnd || w.isSuperagent || w.windowRole === 'ignored' || byHwnd.has(w.hwnd)) continue
    byHwnd.set(w.hwnd, {
      hwnd: w.hwnd,
      title: w.title ?? '',
      ...(w.processName ? { processName: w.processName } : {}),
      ...(w.iconDataUrl ? { iconDataUrl: w.iconDataUrl } : {}),
      ...(w.displayId ? { displayId: w.displayId } : {}),
      isForeground: Boolean(w.isForeground),
      isMinimized: Boolean(w.isMinimized),
    })
  }

  let activeHwnd: string | null = null
  if (opts?.foregroundHwnd) {
    const fgItem = byHwnd.get(opts.foregroundHwnd)
    if (fgItem && !fgItem.isMinimized) {
      activeHwnd = fgItem.hwnd
    }
  } else if (opts?.foregroundHwnd === undefined) {
    for (const item of byHwnd.values()) {
      if (item.isForeground && !item.isMinimized) {
        activeHwnd = item.hwnd
        break
      }
    }
  }
  if (activeHwnd === null && opts?.preserveActiveWhenForegroundMissing && opts.fallbackActiveHwnd) {
    const fallbackItem = byHwnd.get(opts.fallbackActiveHwnd)
    if (fallbackItem && !fallbackItem.isMinimized) {
      activeHwnd = fallbackItem.hwnd
    }
  }
  for (const item of byHwnd.values()) {
    item.isForeground = activeHwnd !== null && item.hwnd === activeHwnd
  }

  const items: OverlayDockWindowItem[] = []
  const seen = new Set<string>()
  for (const hwnd of prevOrder) {
    const item = byHwnd.get(hwnd)
    if (!item || seen.has(hwnd)) continue
    seen.add(hwnd)
    items.push(item)
  }
  for (const [hwnd, item] of byHwnd) {
    if (seen.has(hwnd)) continue
    seen.add(hwnd)
    items.push(item)
  }
  return {
    items,
    nextOrder: items.map((item) => item.hwnd),
    activeHwnd,
  }
}

export interface OverlayMaximizedWindowCandidate {
  hwnd?: string
  displayId?: string
  bounds?: SimpleRect
  isMaximized?: boolean
  isMinimized?: boolean
  isSuperagent?: boolean
  windowRole?: string
}

export function hasMaximizedWindowOnDisplay(
  windows: readonly OverlayMaximizedWindowCandidate[],
  displayId: string,
  displayBoundsPx?: SimpleRect | null
): boolean {
  for (const w of windows) {
    if (!w || w.isSuperagent || w.isMinimized || w.windowRole === 'ignored' || !w.isMaximized) {
      continue
    }
    if (typeof w.displayId === 'string' && w.displayId.length > 0) {
      if (w.displayId === displayId) return true
      continue
    }
    if (displayBoundsPx && w.bounds && w.bounds.w > 0 && w.bounds.h > 0) {
      const cx = w.bounds.x + w.bounds.w / 2
      const cy = w.bounds.y + w.bounds.h / 2
      if (
        cx >= displayBoundsPx.x &&
        cx < displayBoundsPx.x + displayBoundsPx.w &&
        cy >= displayBoundsPx.y &&
        cy < displayBoundsPx.y + displayBoundsPx.h
      ) {
        return true
      }
      continue
    }
    return true
  }
  return false
}

export interface DockRevealZoneOptions {
  edgeThresholdDip?: number
  excludeBottomRightCornerDip?: number
  extendedBottomEdgeDip?: number
}

export function isCursorInDockRevealZone(
  pt: { x: number; y: number },
  displayBoundsDip: SimpleRect,
  position: OverlayDockPosition,
  opts?: DockRevealZoneOptions
): boolean {
  if (displayBoundsDip.w <= 0 || displayBoundsDip.h <= 0) return false
  const edge = Math.max(1, Math.round(finiteOr(opts?.edgeThresholdDip, OVERLAY_DOCK_REVEAL_EDGE_DIP)))
  const d = displayBoundsDip

  switch (position) {
    case 'bottom-center': {
      if (pt.x < d.x || pt.x > d.x + d.w) return false
      const exclude = Math.max(0, Math.round(finiteOr(opts?.excludeBottomRightCornerDip, 0)))
      if (exclude > 0 && pt.x >= d.x + d.w - exclude) return false
      const bottomMaxY =
        opts?.extendedBottomEdgeDip !== undefined && Number.isFinite(opts.extendedBottomEdgeDip)
          ? Math.max(d.y + d.h, Math.round(opts.extendedBottomEdgeDip))
          : d.y + d.h
      return pt.y >= d.y + d.h - edge && pt.y <= bottomMaxY
    }
    case 'top-center':
      return pt.x >= d.x && pt.x <= d.x + d.w && pt.y >= d.y && pt.y <= d.y + edge
    case 'left-center':
      return pt.y >= d.y && pt.y <= d.y + d.h && pt.x >= d.x && pt.x <= d.x + edge
    case 'right-center':
      return pt.y >= d.y && pt.y <= d.y + d.h && pt.x >= d.x + d.w - edge && pt.x <= d.x + d.w
  }
}
