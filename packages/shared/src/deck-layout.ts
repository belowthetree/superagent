import type { SimpleRect } from './scene-schema'

export type DeckPagerSide = 'right' | 'left'

export type DeckPhase = 'home' | 'deck' | 'expanded' | 'desktop'

export type DeckExpandedArrowBehavior = 'restore-and-step' | 'restore-only'

export type DeckNewWindowBehavior = 'enter-deck' | 'enter-expanded' | 'stay-home'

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
}

export const DEFAULT_DECK_CONFIG: DeckConfig = {
  pagerSide: 'right',
  peekWidthDip: 48,
  desktopEdgePeekDip: 36,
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
  options?: { hasHome?: boolean; openLeftEdge?: boolean; openRightEdge?: boolean }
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

  // `deck` 与 `home`（预置在 agentHomeWindow 后方）共享完全一致的堆叠几何布局。
  const stageHDip = stageH / sf
  const effectiveHeightRatio =
    stageHDip < 680 && cfg.activePageHeightRatio <= DEFAULT_DECK_CONFIG.activePageHeightRatio
      ? clamp(
          cfg.activePageHeightRatio + ((680 - stageHDip) / 680) * 0.12,
          cfg.activePageHeightRatio,
          0.93
        )
      : cfg.activePageHeightRatio
  const minCardW = Math.min(stageW, Math.round(480 * sf))
  const minCardH = Math.min(stageH, Math.round(360 * sf))
  const cardW = Math.round(clamp(Math.round(stageW * cfg.activePageWidthRatio), minCardW, stageW))
  const cardH = Math.round(clamp(Math.round(stageH * effectiveHeightRatio), minCardH, stageH))
  const centerX = stageX + Math.round((stageW - cardW) / 2)
  const centerY = stageY + Math.round((stageH - cardH) / 2)

  const sideMargin = Math.max(0, Math.floor((stageW - cardW) / 2))
  const effectiveStepX = Math.min(
    Math.round(cfg.stackOffsetXDip * sf),
    Math.floor(sideMargin / Math.max(1, cfg.maxVisibleStackDepth))
  )
  const insetScale = stageHDip < 680 ? clamp(stageHDip / 680, 0.4, 1) : 1
  const insetYPx = Math.round(cfg.stackInsetYDip * insetScale * sf)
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
        const depthCap = Math.min(sideDepth, cfg.maxVisibleStackDepth)
        const h = Math.max(minDeepH, cardH - depthCap * insetYPx * 2)
        const w = Math.max(minDeepW, cardW - depthCap * Math.round(12 * sf))
        const peekForDepth = Math.max(
          Math.round(8 * sf),
          baseFrontPeek - Math.min(sideDepth, 2) * Math.round(10 * sf)
        )
        let x = centerX + Math.round((cardW - w) / 2)
        let y = centerY + Math.round((cardH - h) / 2)
        if (side === 'left') x = waX - w + peekForDepth
        else if (side === 'right') x = waX + waW - peekForDepth
        else y = waY + waH - peekForDepth
        orderedPlacements.push({
          hwnd: item.hwnd,
          depth: sideDepth,
          offset,
          rectPx: { x, y, w, h },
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
    if (phase === 'deck' || phase === 'desktop') {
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
    if (phase === 'home' || phase === 'desktop' || count === 0) {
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
