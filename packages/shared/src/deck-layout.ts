import type { SimpleRect } from './scene-schema'

export type DeckPagerSide = 'right' | 'left'

export type DeckPhase = 'home' | 'deck' | 'expanded'

export type DeckExpandedArrowBehavior = 'restore-and-step' | 'restore-only'

export type DeckNewWindowBehavior = 'enter-deck' | 'enter-expanded' | 'stay-home'

export interface DeckConfig {
  pagerSide: DeckPagerSide
  peekWidthDip: number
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
}

export const DEFAULT_DECK_CONFIG: DeckConfig = {
  pagerSide: 'right',
  peekWidthDip: 48,
  maxVisibleStackDepth: 2,
  stackOffsetXDip: 56,
  stackInsetYDip: 28,
  activePageWidthRatio: 0.76,
  activePageHeightRatio: 0.86,
  expandedGapDip: 0,
  expandedArrowBehavior: 'restore-and-step',
  rememberLastPage: true,
  onNewWindowInHome: 'enter-deck',
  showDeckHud: true,
}

export interface DeckPageInfo {
  hwnd: string
  title: string
  processName?: string
  iconDataUrl?: string
}

export interface DeckState {
  displayId: string
  active: boolean
  hasHome: boolean
  phase: DeckPhase
  pagerSide: DeckPagerSide
  peekWidthDip: number
  pages: DeckPageInfo[]
  activeIndex: number
  activeHwnd?: string
  showDeckHud: boolean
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
  /** Ordered strictly from front-most (index 0 = active page) to back-most. */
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
 * Computes physical-pixel rects for the agent-deck peek strip, stage area, and
 * every managed page ordered strictly from front (index 0) to back.
 */
export function computeDeckLayoutPx(
  pageHwnds: readonly string[],
  activeIndex: number,
  phase: DeckPhase,
  workAreaPx: SimpleRect,
  scaleFactor: number,
  rawConfig?: Partial<DeckConfig>,
  options?: { hasHome?: boolean }
): DeckLayoutResult {
  const cfg = normalizeDeckConfig(rawConfig)
  const hasHome = options?.hasHome !== false
  const sf = scaleFactor > 0 && Number.isFinite(scaleFactor) ? scaleFactor : 1
  const peekPx = hasHome ? Math.round(cfg.peekWidthDip * sf) : 0
  const stageGapPx = Math.round(12 * sf)
  const hudBottomPx = cfg.showDeckHud ? Math.round(44 * sf) : Math.round(12 * sf)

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

  if (phase === 'expanded') {
    const gapPx = Math.round(cfg.expandedGapDip * sf)
    const expW = Math.max(240, waW - gapPx * 2)
    const expH = Math.max(180, waH - gapPx * 2)
    const expandedRect: SimpleRect = {
      x: waX + gapPx,
      y: waY + gapPx,
      w: expW,
      h: expH,
    }
    const padPx = Math.round(24 * sf)
    const hiddenW = Math.max(Math.min(expW, Math.round(320 * sf)), expW - padPx * 2)
    const hiddenH = Math.max(Math.min(expH, Math.round(240 * sf)), expH - padPx * 2)
    const hiddenRect: SimpleRect = {
      x: expandedRect.x + Math.round((expW - hiddenW) / 2),
      y: expandedRect.y + Math.round((expH - hiddenH) / 2),
      w: hiddenW,
      h: hiddenH,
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

  // `deck` and `home` (pre-staged behind agentHomeWindow) share exact stacked geometry.
  const minCardW = Math.min(stageW, Math.round(480 * sf))
  const minCardH = Math.min(stageH, Math.round(360 * sf))
  const cardW = Math.round(clamp(Math.round(stageW * cfg.activePageWidthRatio), minCardW, stageW))
  const cardH = Math.round(clamp(Math.round(stageH * cfg.activePageHeightRatio), minCardH, stageH))
  const centerX = stageX + Math.round((stageW - cardW) / 2)
  const centerY = stageY + Math.round((stageH - cardH) / 2)

  const sideMargin = Math.max(0, Math.floor((stageW - cardW) / 2))
  const effectiveStepX = Math.min(
    Math.round(cfg.stackOffsetXDip * sf),
    Math.floor(sideMargin / Math.max(1, cfg.maxVisibleStackDepth))
  )
  const insetYPx = Math.round(cfg.stackInsetYDip * sf)
  const visualSign = cfg.pagerSide === 'right' ? 1 : -1

  const minDeepW = Math.min(cardW, Math.round(420 * sf))
  const minDeepH = Math.min(cardH, Math.round(320 * sf))
  const deepPadPx = Math.round(16 * sf)
  const deepW = Math.max(minDeepW, cardW - deepPadPx * 2)
  const deepH = Math.max(minDeepH, cardH - deepPadPx * 2)
  const deepRect: SimpleRect = {
    x: centerX + Math.round((cardW - deepW) / 2),
    y: centerY + Math.round((cardH - deepH) / 2),
    w: deepW,
    h: deepH,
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
      const h = Math.max(minDeepH, cardH - depth * insetYPx * 2)
      const w = Math.max(minDeepW, cardW - depth * Math.round(12 * sf))
      const y = centerY + Math.round((cardH - h) / 2)
      const visualOffset = offset * visualSign
      const rawX =
        visualOffset > 0
          ? centerX + cardW + depth * effectiveStepX - w
          : centerX - depth * effectiveStepX
      const x = Math.round(clamp(rawX, stageX, stageX + stageW - w))
      return {
        hwnd,
        depth,
        offset,
        rectPx: { x, y, w, h },
        visibleInStack: true,
      }
    }
    return {
      hwnd,
      depth,
      offset,
      rectPx: { ...deepRect },
      visibleInStack: false,
    }
  })

  orderedPlacements.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth
    // Positive offset (forward/enter side) sits just ahead of negative offset at equal depth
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

export interface DeckNavResult extends DeckNavState {
  changed: boolean
  movedOutEdge?: 'l' | 'r'
  hitEdge?: 'l' | 'r'
}

export function reduceDeckNavigation(
  input: DeckNavState,
  action: DeckNavAction,
  rawConfig?: Partial<DeckConfig>,
  options?: { hasHome?: boolean }
): DeckNavResult {
  const cfg = normalizeDeckConfig(rawConfig)
  const hasHome = options?.hasHome !== false
  const phase: DeckPhase = !hasHome && input.phase === 'home' ? 'deck' : input.phase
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
    if (phase === 'deck') {
      if (count === 0) {
        return { ...input, phase, activeIndex: 0, lastActiveIndex: 0, changed: false }
      }
      return {
        phase: 'expanded',
        pageOrder: [...input.pageOrder],
        activeIndex: safeActive,
        lastActiveIndex: safeActive,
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
    if (phase === 'home' || count === 0) {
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
      const targetIdx = cfg.rememberLastPage ? safeLast : 0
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
    // Default `restore-and-step`: collapse back to deck AND immediately step.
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
