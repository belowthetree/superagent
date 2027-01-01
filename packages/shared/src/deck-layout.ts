import type { SimpleRect } from './scene-schema'

export type DeckPagerSide = 'right' | 'left'

export type DeckPhase = 'home' | 'router-viewer' | 'deck' | 'expanded' | 'desktop'

export function isHomeContainerPhase(phase: DeckPhase): boolean {
  return phase === 'home' || phase === 'router-viewer'
}

export type DeckExpandedArrowBehavior = 'restore-and-step' | 'restore-only'

export type DeckNewWindowBehavior = 'enter-deck' | 'enter-expanded' | 'stay-home'

export const DECK_HUD_SIZE_MIN_DIP = 32
export const DECK_HUD_SIZE_MAX_DIP = 72
export const DECK_HUD_SIZE_DEFAULT_DIP = 48

export type DeckHudSize = number

export interface DeckHudMetrics {
  size: number
  barHeightDip: number
  bottomOffsetDip: number
  reservedBottomDip: number
  itemHeightDip: number
  iconSizeDip: number
  iconRadiusDip: number
  navIconSize: number
  homeIconSize: number
  fontSizePx: number
  metaFontSizePx: number
  monogramFontSizePx: number
  barPaddingXDip: number
  itemPaddingXDip: number
  gapDip: number
  separatorHeightDip: number
  maxTitleChars: number
}

export function normalizeDeckHudSize(
  value: unknown,
  fallback: number = DECK_HUD_SIZE_DEFAULT_DIP
): number {
  const safeFallback = Math.round(
    clamp(finiteOr(fallback, DECK_HUD_SIZE_DEFAULT_DIP), DECK_HUD_SIZE_MIN_DIP, DECK_HUD_SIZE_MAX_DIP)
  )
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(clamp(value, DECK_HUD_SIZE_MIN_DIP, DECK_HUD_SIZE_MAX_DIP))
  }
  if (value === 'sm') return 38
  if (value === 'md') return 48
  if (value === 'lg') return 58
  return safeFallback
}

export function getDeckHudMetrics(size?: DeckHudSize | string): DeckHudMetrics {
  const barHeightDip = normalizeDeckHudSize(size)
  const bottomOffsetDip = Math.round(clamp(barHeightDip * 0.16, 6, 12))
  const reservedBottomDip = barHeightDip + bottomOffsetDip + 8
  const itemHeightDip = Math.max(24, barHeightDip - Math.round(clamp(barHeightDip * 0.25, 8, 16)))
  const iconSizeDip = Math.max(14, Math.round(itemHeightDip * 0.62))
  const iconRadiusDip = Math.round(clamp(iconSizeDip * 0.24, 3, 8))
  const navIconSize = Math.round(clamp(itemHeightDip * 0.44, 13, 22))
  const homeIconSize = Math.round(clamp(itemHeightDip * 0.44, 13, 22))
  const fontSizePx = Number(clamp(11 + (barHeightDip - 32) * 0.095, 11, 15).toFixed(1))
  const metaFontSizePx = Number(Math.max(10, fontSizePx - 1).toFixed(1))
  const monogramFontSizePx = Number(clamp(iconSizeDip * 0.5, 9.5, 16).toFixed(1))
  const barPaddingXDip = Math.round(clamp(barHeightDip * 0.21, 7, 15))
  const itemPaddingXDip = Math.round(clamp(barHeightDip * 0.21, 7, 15))
  const gapDip = Math.round(clamp(barHeightDip * 0.16, 5, 12))
  const separatorHeightDip = Math.round(clamp(barHeightDip * 0.42, 14, 30))
  const maxTitleChars = Math.round(clamp(13 + (barHeightDip - 32) * 0.18, 13, 20))
  return {
    size: barHeightDip,
    barHeightDip,
    bottomOffsetDip,
    reservedBottomDip,
    itemHeightDip,
    iconSizeDip,
    iconRadiusDip,
    navIconSize,
    homeIconSize,
    fontSizePx,
    metaFontSizePx,
    monogramFontSizePx,
    barPaddingXDip,
    itemPaddingXDip,
    gapDip,
    separatorHeightDip,
    maxTitleChars,
  }
}

export interface DeckConfig {
  pagerSide: DeckPagerSide
  peekWidthDip: number
  desktopEdgePeekDip: number
  maxVisibleStackDepth: number
  stackOffsetXDip: number
  stackInsetYDip: number
  activePageWidthRatio: number
  activePageHeightRatio: number
  expandedGapDip: number
  expandedArrowBehavior: DeckExpandedArrowBehavior
  rememberLastPage: boolean
  onNewWindowInHome: DeckNewWindowBehavior
  showDeckHud: boolean
  deckHudSize: DeckHudSize
}

export const DEFAULT_DECK_CONFIG: DeckConfig = {
  pagerSide: 'right',
  peekWidthDip: 48,
  desktopEdgePeekDip: 36,
  maxVisibleStackDepth: 2,
  stackOffsetXDip: 56,
  stackInsetYDip: 0,
  activePageWidthRatio: 0.76,
  activePageHeightRatio: 0.86,
  expandedGapDip: 0,
  expandedArrowBehavior: 'restore-and-step',
  rememberLastPage: true,
  onNewWindowInHome: 'enter-deck',
  showDeckHud: true,
  deckHudSize: DECK_HUD_SIZE_DEFAULT_DIP,
}

export interface DeckPageInfo {
  hwnd: string
  title: string
  processName?: string
  iconDataUrl?: string
}

export const DECK_PARKED_MAX_UNSTACKED = 5
export const DECK_PARKED_OUTER_PAD_DIP = 0
export const DECK_PARKED_HEADER_H_DIP = 28
export const DECK_PARKED_PREVIEW_INSET_DIP = 5

export interface DeckParkedWindowInfo {
  hwnd: string
  title: string
  processName?: string
  iconDataUrl?: string
  displayId: string
  parkedAt: number
}

export interface DeckParkedSlotLayout {
  hwnd: string
  index: number
  windowRectDip: SimpleRect
  cardRectDip: SimpleRect
  previewRectDip: SimpleRect
  stacked: boolean
  zOrder: number
}

export interface DeckUnparkPlan {
  insertIndex: number
  nextPhase: 'deck' | 'expanded'
  restoreCurrentFirst: boolean
}

export interface DeckState {
  displayId: string
  active: boolean
  hasHome: boolean
  phase: DeckPhase
  pagerSide: DeckPagerSide
  peekWidthDip: number
  pages: DeckPageInfo[]
  minimizedPages?: DeckPageInfo[]
  activeIndex: number
  activeHwnd?: string
  parkedWindows?: DeckParkedWindowInfo[]
  parkedFocusHwnd?: string | null
  showDeckHud: boolean
  deckHudSize?: DeckHudSize
  animating?: boolean
  workAreaDip?: SimpleRect
  windowOriginX?: number
}

export interface DeckPagePlacement {
  hwnd: string
  depth: number
  offset: number
  rectPx: SimpleRect
  visibleInStack: boolean
}

export interface DeckLayoutResult {
  peekRectPx: SimpleRect
  stagePx: SimpleRect
  /** 严格按从最前（索引 0 = 当前激活页）到最后的顺序排列。 */
  orderedPlacements: DeckPagePlacement[]
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

function finiteOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

export function normalizeDeckConfig(partial?: Partial<DeckConfig>): DeckConfig {
  const src = partial ?? {}
  const pagerSide: DeckPagerSide = src.pagerSide === 'left' ? 'left' : 'right'
  const expandedArrowBehavior: DeckExpandedArrowBehavior =
    src.expandedArrowBehavior === 'restore-only' ? 'restore-only' : 'restore-and-step'
  const onNewWindowInHome: DeckNewWindowBehavior =
    src.onNewWindowInHome === 'enter-expanded' || src.onNewWindowInHome === 'stay-home'
      ? src.onNewWindowInHome
      : 'enter-deck'

  return {
    pagerSide,
    peekWidthDip: Math.round(clamp(finiteOr(src.peekWidthDip, DEFAULT_DECK_CONFIG.peekWidthDip), 24, 96)),
    desktopEdgePeekDip: Math.round(
      clamp(finiteOr(src.desktopEdgePeekDip, DEFAULT_DECK_CONFIG.desktopEdgePeekDip), 16, 96)
    ),
    maxVisibleStackDepth: Math.round(
      clamp(finiteOr(src.maxVisibleStackDepth, DEFAULT_DECK_CONFIG.maxVisibleStackDepth), 1, 4)
    ),
    stackOffsetXDip: Math.round(
      clamp(finiteOr(src.stackOffsetXDip, DEFAULT_DECK_CONFIG.stackOffsetXDip), 20, 120)
    ),
    stackInsetYDip: Math.round(
      clamp(finiteOr(src.stackInsetYDip, DEFAULT_DECK_CONFIG.stackInsetYDip), 0, 64)
    ),
    activePageWidthRatio: clamp(
      finiteOr(src.activePageWidthRatio, DEFAULT_DECK_CONFIG.activePageWidthRatio),
      0.55,
      0.92
    ),
    activePageHeightRatio: clamp(
      finiteOr(src.activePageHeightRatio, DEFAULT_DECK_CONFIG.activePageHeightRatio),
      0.65,
      0.95
    ),
    expandedGapDip: Math.round(
      clamp(finiteOr(src.expandedGapDip, DEFAULT_DECK_CONFIG.expandedGapDip), 0, 48)
    ),
    expandedArrowBehavior,
    rememberLastPage:
      typeof src.rememberLastPage === 'boolean'
        ? src.rememberLastPage
        : DEFAULT_DECK_CONFIG.rememberLastPage,
    onNewWindowInHome,
    showDeckHud:
      typeof src.showDeckHud === 'boolean' ? src.showDeckHud : DEFAULT_DECK_CONFIG.showDeckHud,
    deckHudSize: normalizeDeckHudSize(src.deckHudSize, DEFAULT_DECK_CONFIG.deckHudSize),
  }
}

export function getDeckDirections(pagerSide: DeckPagerSide): {
  enterDir: 'l' | 'r'
  returnDir: 'l' | 'r'
} {
  return pagerSide === 'left'
    ? { enterDir: 'l', returnDir: 'r' }
    : { enterDir: 'r', returnDir: 'l' }
}

/**
 * 计算 agent-deck 侧边露边条、舞台区域以及所有受管页面的物理像素矩形，
 * 严格按从前（索引 0）到后的顺序排列。
 */
export function computeDeckLayoutPx(
  pageHwnds: readonly string[],
  activeIndex: number,
  phase: DeckPhase,
  workAreaPx: SimpleRect,
  scaleFactor: number,
  rawConfig?: Partial<DeckConfig>,
  options?: {
    hasHome?: boolean
    openLeftEdge?: boolean
    openRightEdge?: boolean
    preserveExpanded?: boolean
  }
): DeckLayoutResult {
  const cfg = normalizeDeckConfig(rawConfig)
  const hasHome = options?.hasHome !== false
  const openLeftEdge = options?.openLeftEdge !== false
  const openRightEdge = options?.openRightEdge !== false
  const sf = scaleFactor > 0 && Number.isFinite(scaleFactor) ? scaleFactor : 1
  const peekPx = hasHome
    ? Math.round((phase === 'desktop' ? cfg.desktopEdgePeekDip : cfg.peekWidthDip) * sf)
    : 0
  const stageGapPx = Math.round(12 * sf)
  const hudBottomPx = cfg.showDeckHud
    ? Math.round(getDeckHudMetrics(cfg.deckHudSize).reservedBottomDip * sf)
    : Math.round(12 * sf)

  const waX = Math.round(workAreaPx.x)
  const waY = Math.round(workAreaPx.y)
  const waW = Math.max(320, Math.round(workAreaPx.w))
  const waH = Math.max(240, Math.round(workAreaPx.h))

  const peekRectPx: SimpleRect = hasHome
    ? cfg.pagerSide === 'right'
      ? { x: waX, y: waY, w: Math.min(peekPx, waW), h: waH }
      : { x: waX + waW - Math.min(peekPx, waW), y: waY, w: Math.min(peekPx, waW), h: waH }
    : { x: waX, y: waY, w: 0, h: waH }

  const stageX = hasHome
    ? cfg.pagerSide === 'right'
      ? waX + peekRectPx.w + stageGapPx
      : waX + stageGapPx
    : waX + stageGapPx
  const stageW = hasHome
    ? Math.max(200, waW - peekRectPx.w - stageGapPx * 2)
    : Math.max(200, waW - stageGapPx * 2)
  const stageY = waY + stageGapPx
  const stageH = Math.max(160, waH - stageGapPx - hudBottomPx)
  const stagePx: SimpleRect = { x: stageX, y: stageY, w: stageW, h: stageH }

  const count = pageHwnds.length
  if (count === 0) {
    return { peekRectPx, stagePx, orderedPlacements: [] }
  }

  const safeActive = clamp(Math.floor(activeIndex), 0, count - 1)

  // 统一基于 deck 阶段舞台尺寸计算单张卡片宽高，确保 home / deck / desktop / expanded 背景卡片
  // 以及所有层叠深度的窗口尺寸严格一致，切换卡片时仅改位置与 Z 序（SWP_NOSIZE，零重排）。
  const deckPeekPx = hasHome ? Math.min(Math.round(cfg.peekWidthDip * sf), waW) : 0
  const deckStageW = hasHome
    ? Math.max(200, waW - deckPeekPx - stageGapPx * 2)
    : Math.max(200, waW - stageGapPx * 2)
  const stageHDip = stageH / sf
  const effectiveHeightRatio =
    stageHDip < 680 && cfg.activePageHeightRatio <= DEFAULT_DECK_CONFIG.activePageHeightRatio
      ? clamp(
          cfg.activePageHeightRatio + ((680 - stageHDip) / 680) * 0.12,
          cfg.activePageHeightRatio,
          0.93
        )
      : cfg.activePageHeightRatio
  const minCardW = Math.min(deckStageW, Math.round(480 * sf))
  const minCardH = Math.min(stageH, Math.round(360 * sf))
  const cardW = Math.round(clamp(Math.round(deckStageW * cfg.activePageWidthRatio), minCardW, deckStageW))
  const cardH = Math.round(clamp(Math.round(stageH * effectiveHeightRatio), minCardH, stageH))
  const centerX = stageX + Math.round((stageW - cardW) / 2)
  const centerY = stageY + Math.round((stageH - cardH) / 2)

  if (phase === 'expanded' || (isHomeContainerPhase(phase) && options?.preserveExpanded)) {
    const gapPx = Math.round(cfg.expandedGapDip * sf)
    const expW = Math.max(240, waW - gapPx * 2)
    const expH = Math.max(180, waH - gapPx * 2)
    const expandedRect: SimpleRect = {
      x: waX + gapPx,
      y: waY + gapPx,
      w: expW,
      h: expH,
    }
    const bgW = Math.min(cardW, expW)
    const bgH = Math.min(cardH, expH)
    const hiddenRect: SimpleRect = {
      x: expandedRect.x + Math.round((expW - bgW) / 2),
      y: expandedRect.y + Math.round((expH - bgH) / 2),
      w: bgW,
      h: bgH,
    }

    const orderedPlacements: DeckPagePlacement[] = pageHwnds.map((hwnd, idx) => {
      const offset = idx - safeActive
      const depth = Math.abs(offset)
      return {
        hwnd,
        depth,
        offset,
        rectPx: depth === 0 ? { ...expandedRect } : { ...hiddenRect },
        visibleInStack: depth === 0,
      }
    })
    orderedPlacements.sort((a, b) => a.depth - b.depth || b.offset - a.offset)
    return { peekRectPx, stagePx, orderedPlacements }
  }

  const sideMargin = Math.max(0, Math.floor((stageW - cardW) / 2))
  const effectiveStepX = Math.min(
    Math.round(cfg.stackOffsetXDip * sf),
    Math.floor(sideMargin / Math.max(1, cfg.maxVisibleStackDepth))
  )
  const visualSign = cfg.pagerSide === 'right' ? 1 : -1

  if (phase === 'desktop') {
    const edgePeekPx = Math.round(cfg.desktopEdgePeekDip * sf)
    const homeExtraPeekPx = Math.round(14 * sf)
    const homeSide: 'left' | 'right' = cfg.pagerSide === 'right' ? 'left' : 'right'
    const pagerSideEdge: 'left' | 'right' = cfg.pagerSide === 'right' ? 'right' : 'left'
    const splitIdx =
      !hasHome && count >= 2 ? (safeActive > 0 ? safeActive : Math.floor(count / 2)) : safeActive

    type DockSide = 'left' | 'right' | 'bottom'
    const sideByIdx: DockSide[] = pageHwnds.map((_, idx) => {
      if (openLeftEdge && openRightEdge) {
        if (hasHome) {
          return idx < safeActive ? homeSide : pagerSideEdge
        }
        if (count === 1) return pagerSideEdge
        return idx < splitIdx ? homeSide : pagerSideEdge
      }
      if (openLeftEdge && !openRightEdge) return 'left'
      if (!openLeftEdge && openRightEdge) return 'right'
      return 'bottom'
    })

    const sideItems: Record<DockSide, Array<{ hwnd: string; idx: number; dist: number }>> = {
      left: [],
      right: [],
      bottom: [],
    }
    pageHwnds.forEach((hwnd, idx) => {
      sideItems[sideByIdx[idx]].push({ hwnd, idx, dist: Math.abs(idx - safeActive) })
    })

    const orderedPlacements: DeckPagePlacement[] = []
    for (const side of ['left', 'right', 'bottom'] as const) {
      const items = sideItems[side]
      items.sort((a, b) => a.dist - b.dist || a.idx - b.idx)
      const baseFrontPeek =
        hasHome && side === homeSide ? edgePeekPx + homeExtraPeekPx : edgePeekPx
      items.forEach((item, sideDepth) => {
        const offset = item.idx - safeActive
        if (sideDepth === 0) {
          let x = centerX
          let y = centerY
          if (side === 'left') x = waX - cardW + baseFrontPeek
          else if (side === 'right') x = waX + waW - baseFrontPeek
          else y = waY + waH - baseFrontPeek
          orderedPlacements.push({
            hwnd: item.hwnd,
            depth: sideDepth,
            offset,
            rectPx: { x, y, w: cardW, h: cardH },
            visibleInStack: true,
          })
          return
        }
        const peekForDepth = Math.max(
          Math.round(8 * sf),
          baseFrontPeek - Math.min(sideDepth, 2) * Math.round(10 * sf)
        )
        let x = centerX
        let y = centerY
        if (side === 'left') x = waX - cardW + peekForDepth
        else if (side === 'right') x = waX + waW - peekForDepth
        else y = waY + waH - peekForDepth
        orderedPlacements.push({
          hwnd: item.hwnd,
          depth: sideDepth,
          offset,
          rectPx: { x, y, w: cardW, h: cardH },
          visibleInStack: sideDepth <= 1,
        })
      })
    }

    orderedPlacements.sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth
      return b.offset * visualSign - a.offset * visualSign
    })

    return { peekRectPx, stagePx, orderedPlacements }
  }

  const orderedPlacements: DeckPagePlacement[] = pageHwnds.map((hwnd, idx) => {
    const offset = idx - safeActive
    const depth = Math.abs(offset)
    if (depth === 0) {
      return {
        hwnd,
        depth: 0,
        offset: 0,
        rectPx: { x: centerX, y: centerY, w: cardW, h: cardH },
        visibleInStack: true,
      }
    }
    if (depth <= cfg.maxVisibleStackDepth) {
      const visualOffset = offset * visualSign
      const rawX =
        visualOffset > 0
          ? centerX + depth * effectiveStepX
          : centerX - depth * effectiveStepX
      const x = Math.round(clamp(rawX, stageX, stageX + stageW - cardW))
      return {
        hwnd,
        depth,
        offset,
        rectPx: { x, y: centerY, w: cardW, h: cardH },
        visibleInStack: true,
      }
    }
    return {
      hwnd,
      depth,
      offset,
      rectPx: { x: centerX, y: centerY, w: cardW, h: cardH },
      visibleInStack: false,
    }
  })

  orderedPlacements.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth
    // 深度相同时，正偏移（前进/进入方向一侧）排在负偏移之前
    return b.offset * visualSign - a.offset * visualSign
  })

  return { peekRectPx, stagePx, orderedPlacements }
}

export interface DeckNavState {
  phase: DeckPhase
  pageOrder: string[]
  activeIndex: number
  lastActiveIndex: number
}

export type DeckNavAction =
  | { type: 'nav'; dir: 'l' | 'r' }
  | { type: 'expand' }
  | { type: 'restore-expanded' }
  | { type: 'focus-home' }
  | { type: 'reorder'; dir: 'l' | 'r' }
  | { type: 'cycle-bottom' }

export interface DeckNavResult extends DeckNavState {
  changed: boolean
  movedOutEdge?: 'l' | 'r'
  hitEdge?: 'l' | 'r'
}

export function reduceDeckNavigation(
  input: DeckNavState,
  action: DeckNavAction,
  rawConfig?: Partial<DeckConfig>,
  options?: { hasHome?: boolean; lastNonHomePhase?: 'deck' | 'expanded' }
): DeckNavResult {
  const cfg = normalizeDeckConfig(rawConfig)
  const hasHome = options?.hasHome !== false
  const phase: DeckPhase = !hasHome && isHomeContainerPhase(input.phase) ? 'deck' : input.phase
  const { enterDir, returnDir } = getDeckDirections(cfg.pagerSide)
  const count = input.pageOrder.length
  const safeActive = count > 0 ? clamp(input.activeIndex, 0, count - 1) : 0
  const safeLast = count > 0 ? clamp(input.lastActiveIndex, 0, count - 1) : 0

  if (action.type === 'focus-home') {
    if (!hasHome) {
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeLast,
        changed: false,
      }
    }
    if (phase === 'home') {
      return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
    }
    return {
      phase: 'home',
      pageOrder: [...input.pageOrder],
      activeIndex: safeActive,
      lastActiveIndex: safeActive,
      changed: true,
    }
  }

  if (action.type === 'expand') {
    if (phase === 'deck' || phase === 'desktop') {
      if (count === 0) {
        return { ...input, phase, activeIndex: 0, lastActiveIndex: 0, changed: false }
      }
      const nextOrder = [...input.pageOrder]
      if (safeActive > 0) {
        const [activeHwnd] = nextOrder.splice(safeActive, 1)
        nextOrder.unshift(activeHwnd)
      }
      return {
        phase: 'expanded',
        pageOrder: nextOrder,
        activeIndex: 0,
        lastActiveIndex: 0,
        changed: true,
      }
    }
    if (phase === 'expanded') {
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeActive,
        changed: true,
      }
    }
    return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
  }

  if (action.type === 'restore-expanded') {
    if (phase !== 'expanded') {
      return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
    }
    return {
      phase: 'deck',
      pageOrder: [...input.pageOrder],
      activeIndex: safeActive,
      lastActiveIndex: safeActive,
      changed: true,
    }
  }

  if (action.type === 'reorder') {
    if (isHomeContainerPhase(phase) || phase === 'desktop' || count === 0) {
      return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
    }
    const delta = action.dir === enterDir ? 1 : -1
    const targetIdx = safeActive + delta
    if (targetIdx < 0 || targetIdx >= count) {
      return {
        phase: phase === 'expanded' ? 'deck' : phase,
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeActive,
        changed: phase === 'expanded',
        movedOutEdge: action.dir,
      }
    }
    const nextOrder = [...input.pageOrder]
    const tmp = nextOrder[safeActive]
    nextOrder[safeActive] = nextOrder[targetIdx]
    nextOrder[targetIdx] = tmp
    return {
      phase: 'deck',
      pageOrder: nextOrder,
      activeIndex: targetIdx,
      lastActiveIndex: targetIdx,
      changed: true,
    }
  }

  if (action.type === 'cycle-bottom') {
    if (count === 0) {
      return { ...input, phase, activeIndex: 0, lastActiveIndex: 0, changed: false }
    }
    if (isHomeContainerPhase(phase) || phase === 'desktop') {
      const nextPhase: 'deck' | 'expanded' =
        options?.lastNonHomePhase === 'expanded' ? 'expanded' : 'deck'
      const targetIdx = nextPhase === 'expanded' ? 0 : cfg.rememberLastPage ? safeLast : 0
      return {
        phase: nextPhase,
        pageOrder: [...input.pageOrder],
        activeIndex: targetIdx,
        lastActiveIndex: targetIdx,
        changed: true,
      }
    }
    if (count < 2) {
      return {
        ...input,
        phase,
        activeIndex: safeActive,
        lastActiveIndex: safeLast,
        changed: false,
      }
    }
    const nextOrder = [
      ...input.pageOrder.slice(safeActive + 1),
      ...input.pageOrder.slice(0, safeActive),
      input.pageOrder[safeActive],
    ]
    return {
      phase,
      pageOrder: nextOrder,
      activeIndex: 0,
      lastActiveIndex: 0,
      changed: true,
    }
  }

  // action.type === 'nav'
  const stepForward = action.dir === enterDir
  const stepBackward = action.dir === returnDir

  if (phase === 'home') {
    if (stepForward) {
      if (count === 0) {
        return {
          phase: 'deck',
          pageOrder: [],
          activeIndex: 0,
          lastActiveIndex: 0,
          changed: true,
          hitEdge: action.dir,
        }
      }
      const nextPhase: 'deck' | 'expanded' =
        options?.lastNonHomePhase === 'expanded' ? 'expanded' : 'deck'
      const targetIdx = nextPhase === 'expanded' ? 0 : cfg.rememberLastPage ? safeLast : 0
      return {
        phase: nextPhase,
        pageOrder: [...input.pageOrder],
        activeIndex: targetIdx,
        lastActiveIndex: targetIdx,
        changed: true,
      }
    }
    if (stepBackward) {
      if (hasHome) {
        return {
          phase: 'router-viewer',
          pageOrder: [...input.pageOrder],
          activeIndex: safeActive,
          lastActiveIndex: safeLast,
          changed: true,
        }
      }
      return {
        ...input,
        phase,
        activeIndex: safeActive,
        lastActiveIndex: safeLast,
        changed: false,
        hitEdge: action.dir,
      }
    }
    return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
  }

  if (phase === 'router-viewer') {
    if (stepForward) {
      return {
        phase: 'home',
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeLast,
        changed: true,
      }
    }
    if (stepBackward) {
      return {
        ...input,
        phase,
        activeIndex: safeActive,
        lastActiveIndex: safeLast,
        changed: false,
        hitEdge: action.dir,
      }
    }
    return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
  }

  if (phase === 'expanded') {
    if (cfg.expandedArrowBehavior === 'restore-only') {
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeActive,
        changed: true,
      }
    }
    // 默认 `restore-and-step`：先收起回 deck，并立即切换一页。
    if (stepForward) {
      if (count === 0 || safeActive >= count - 1) {
        const clamped = count > 0 ? count - 1 : 0
        return {
          phase: 'deck',
          pageOrder: [...input.pageOrder],
          activeIndex: clamped,
          lastActiveIndex: clamped,
          changed: true,
          hitEdge: action.dir,
        }
      }
      const nextIdx = safeActive + 1
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: nextIdx,
        lastActiveIndex: nextIdx,
        changed: true,
      }
    }
    if (stepBackward) {
      if (safeActive > 0) {
        const nextIdx = safeActive - 1
        return {
          phase: 'deck',
          pageOrder: [...input.pageOrder],
          activeIndex: nextIdx,
          lastActiveIndex: nextIdx,
          changed: true,
        }
      }
      if (hasHome) {
        return {
          phase: 'home',
          pageOrder: [...input.pageOrder],
          activeIndex: 0,
          lastActiveIndex: 0,
          changed: true,
        }
      }
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: 0,
        lastActiveIndex: 0,
        changed: true,
        hitEdge: action.dir,
      }
    }
  }

  if (phase === 'desktop') {
    if (stepForward) {
      const targetIdx = count === 0 ? 0 : cfg.rememberLastPage ? safeLast : 0
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: targetIdx,
        lastActiveIndex: targetIdx,
        changed: true,
      }
    }
    if (stepBackward) {
      return {
        phase: hasHome ? 'home' : 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeLast,
        changed: true,
      }
    }
    return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
  }

  // phase === 'deck'
  if (stepForward) {
    if (count === 0 || safeActive >= count - 1) {
      const clamped = count > 0 ? count - 1 : 0
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: clamped,
        lastActiveIndex: clamped,
        changed: false,
        hitEdge: action.dir,
      }
    }
    const nextIdx = safeActive + 1
    return {
      phase: 'deck',
      pageOrder: [...input.pageOrder],
      activeIndex: nextIdx,
      lastActiveIndex: nextIdx,
      changed: true,
    }
  }

  if (stepBackward) {
    if (safeActive > 0) {
      const nextIdx = safeActive - 1
      return {
        phase: 'deck',
        pageOrder: [...input.pageOrder],
        activeIndex: nextIdx,
        lastActiveIndex: nextIdx,
        changed: true,
      }
    }
    if (hasHome) {
      return {
        phase: 'home',
        pageOrder: [...input.pageOrder],
        activeIndex: 0,
        lastActiveIndex: 0,
        changed: true,
      }
    }
    return {
      phase: 'deck',
      pageOrder: [...input.pageOrder],
      activeIndex: 0,
      lastActiveIndex: 0,
      changed: false,
      hitEdge: action.dir,
    }
  }

  return { ...input, phase, activeIndex: safeActive, lastActiveIndex: safeLast, changed: false }
}

/**
 * 计算右上角（顶栏下方 workAreaDip 内）挂起窗口的布局矩形。
 * 1..5 个无重叠竖向排列；超过 5 个时在 5 张卡片高度范围内均匀重合堆叠，
 * 且被聚焦的卡片始终获得最高 zOrder 浮在最前。
 */
export function computeDeckParkedSlotsDip(
  parkedHwnds: readonly string[],
  workAreaDip: SimpleRect,
  options?: {
    focusedHwnd?: string | null
    marginRightDip?: number
    marginTopDip?: number
    marginBottomDip?: number
  }
): DeckParkedSlotLayout[] {
  const count = parkedHwnds.length
  if (count === 0) return []

  const pad = DECK_PARKED_OUTER_PAD_DIP
  const headerH = DECK_PARKED_HEADER_H_DIP
  const inset = DECK_PARKED_PREVIEW_INSET_DIP
  const gap = 10
  const marginRight = Math.max(0, Math.round(options?.marginRightDip ?? 12))
  const marginTop = Math.max(0, Math.round(options?.marginTopDip ?? 12))
  const marginBottom = Math.max(0, Math.round(options?.marginBottomDip ?? 12))

  const availH = Math.max(120, Math.round(workAreaDip.h) - marginTop - marginBottom)
  const cardH = Math.round(
    clamp(
      Math.min(148, Math.floor((availH - (DECK_PARKED_MAX_UNSTACKED - 1) * gap) / DECK_PARKED_MAX_UNSTACKED)),
      96,
      148
    )
  )
  const cardW = Math.round(clamp(cardH * (248 / 148), 196, 248))
  const cardX = Math.round(workAreaDip.x + workAreaDip.w - marginRight - cardW)
  const topStart = Math.round(workAreaDip.y + marginTop)
  const stacked = count > DECK_PARKED_MAX_UNSTACKED
  const maxSpanH = Math.min(
    availH,
    DECK_PARKED_MAX_UNSTACKED * cardH + (DECK_PARKED_MAX_UNSTACKED - 1) * gap
  )
  const focusedHwnd = options?.focusedHwnd ?? null

  return parkedHwnds.map((hwnd, index) => {
    const cardY = stacked
      ? topStart + Math.round((index / Math.max(1, count - 1)) * Math.max(0, maxSpanH - cardH))
      : topStart + index * (cardH + gap)
    return {
      hwnd,
      index,
      windowRectDip: {
        x: cardX - pad,
        y: cardY - pad,
        w: cardW + pad * 2,
        h: cardH + pad * 2,
      },
      cardRectDip: {
        x: pad,
        y: pad,
        w: cardW,
        h: cardH,
      },
      previewRectDip: {
        x: pad + inset,
        y: pad + headerH + inset,
        w: Math.max(32, cardW - inset * 2),
        h: Math.max(24, cardH - headerH - inset * 2),
      },
      stacked,
      zOrder: hwnd === focusedHwnd ? count + 10 : index,
    }
  })
}

/**
 * 计算挂起窗口插回堆叠卡片时的插入位置和目标阶段：
 * - expanded：先将当前放大卡片切回 deck，再插入到最前方（索引 0）并放大插回的卡片
 * - deck：插入到当前卡片前面，保持 deck 阶段
 * - home / desktop / 空牌堆：插入到最上方（索引 0），进入 deck 阶段
 */
export function computeDeckUnparkPlan(
  phase: DeckPhase,
  activeIndex: number,
  pageCount: number
): DeckUnparkPlan {
  if (phase === 'expanded' && pageCount > 0) {
    return {
      insertIndex: 0,
      nextPhase: 'expanded',
      restoreCurrentFirst: true,
    }
  }
  if (phase === 'deck' && pageCount > 0) {
    return {
      insertIndex: clamp(Math.floor(activeIndex), 0, pageCount - 1),
      nextPhase: 'deck',
      restoreCurrentFirst: false,
    }
  }
  return {
    insertIndex: 0,
    nextPhase: 'deck',
    restoreCurrentFirst: false,
  }
}

/**
 * 将源窗口尺寸等比缩放并居中嵌入到目标物理像素矩形中。
 */
export function computeAspectFitRectPx(
  containerPx: SimpleRect,
  sourceSize: { w: number; h: number } | null
): SimpleRect {
  const cw = Math.max(1, Math.round(containerPx.w))
  const ch = Math.max(1, Math.round(containerPx.h))
  const cx = Math.round(containerPx.x)
  const cy = Math.round(containerPx.y)
  if (
    !sourceSize ||
    !Number.isFinite(sourceSize.w) ||
    !Number.isFinite(sourceSize.h) ||
    sourceSize.w <= 0 ||
    sourceSize.h <= 0
  ) {
    return { x: cx, y: cy, w: cw, h: ch }
  }
  const scale = Math.min(cw / sourceSize.w, ch / sourceSize.h)
  const w = Math.max(1, Math.min(cw, Math.round(sourceSize.w * scale)))
  const h = Math.max(1, Math.min(ch, Math.round(sourceSize.h * scale)))
  return {
    x: cx + Math.round((cw - w) / 2),
    y: cy + Math.round((ch - h) / 2),
    w,
    h,
  }
}
