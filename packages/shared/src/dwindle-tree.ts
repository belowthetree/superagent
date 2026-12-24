import type { SimpleRect } from './scene-schema'

export type SplitAxis = 'h' | 'v'
export type HyprDirection = 'l' | 'r' | 'u' | 'd'

export interface DwindleLeaf {
  kind: 'leaf'
  hwnd: string
}

export interface DwindleSplit {
  kind: 'split'
  axis: SplitAxis
  ratio: number
  first: DwindleNode
  second: DwindleNode
}

export type DwindleNode = DwindleLeaf | DwindleSplit

export interface DwindleConfig {
  gapsIn: number
  gapsOut: number
  defaultSplitRatio: number
  splitWidthMultiplier: number
  smartGaps: boolean
  preserveSplit: boolean
  /** 0 = follow aspect ratio/default, 1 = new window first (left/top), 2 = new window second (right/bottom) */
  forceSplit: 0 | 1 | 2
}

export const DEFAULT_DWINDLE_CONFIG: DwindleConfig = {
  gapsIn: 8,
  gapsOut: 10,
  defaultSplitRatio: 0.5,
  splitWidthMultiplier: 1.0,
  smartGaps: true,
  preserveSplit: true,
  forceSplit: 2,
}

export interface DwindleSnapshot {
  root: DwindleNode | null
  config: DwindleConfig
  preselect: SplitAxis | null
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

function cloneNode(node: DwindleNode | null): DwindleNode | null {
  if (!node) return null
  if (node.kind === 'leaf') return { kind: 'leaf', hwnd: node.hwnd }
  return {
    kind: 'split',
    axis: node.axis,
    ratio: node.ratio,
    first: cloneNode(node.first)!,
    second: cloneNode(node.second)!,
  }
}

/**
 * Persistent Hyprland-style Dwindle BSP tree.
 * - Splits the currently focused leaf based on its actual aspect ratio (w * splitWidthMultiplier >= h -> 'h' else 'v').
 * - Stores per-node `axis` and `ratio` so unrelated branches stay rock-steady when windows open/close/focus changes.
 * - Supports directional neighbor lookup, in-place swap, togglesplit, ratio resize, preselect, and smart gaps.
 */
export class DwindleTree {
  private root: DwindleNode | null = null
  private config: DwindleConfig
  private preselect: SplitAxis | null = null

  constructor(config?: Partial<DwindleConfig>) {
    this.config = { ...DEFAULT_DWINDLE_CONFIG, ...(config ?? {}) }
  }

  getConfig(): DwindleConfig {
    return { ...this.config }
  }

  updateConfig(partial: Partial<DwindleConfig>): void {
    this.config = { ...this.config, ...partial }
    if (this.config.defaultSplitRatio !== undefined) {
      this.config.defaultSplitRatio = clamp(this.config.defaultSplitRatio, 0.15, 0.85)
    }
    this.config.gapsIn = Math.max(0, this.config.gapsIn)
    this.config.gapsOut = Math.max(0, this.config.gapsOut)
  }

  getRoot(): DwindleNode | null {
    return cloneNode(this.root)
  }

  getPreselect(): SplitAxis | null {
    return this.preselect
  }

  setPreselect(axis: SplitAxis | null): void {
    this.preselect = axis
  }

  clear(): void {
    this.root = null
    this.preselect = null
  }

  getLeafOrder(): string[] {
    const out: string[] = []
    const walk = (node: DwindleNode | null): void => {
      if (!node) return
      if (node.kind === 'leaf') {
        out.push(node.hwnd)
        return
      }
      walk(node.first)
      walk(node.second)
    }
    walk(this.root)
    return out
  }

  has(hwnd: string): boolean {
    const find = (node: DwindleNode | null): boolean => {
      if (!node) return false
      if (node.kind === 'leaf') return node.hwnd === hwnd
      return find(node.first) || find(node.second)
    }
    return find(this.root)
  }

  size(): number {
    return this.getLeafOrder().length
  }

  insert(hwnd: string, focusHwnd: string | null, area: SimpleRect): boolean {
    if (!hwnd || this.has(hwnd)) return false
    if (!this.root) {
      this.root = { kind: 'leaf', hwnd }
      return true
    }

    const leaves = this.getLeafOrder()
    const targetHwnd = focusHwnd && leaves.includes(focusHwnd) ? focusHwnd : leaves[leaves.length - 1]
    const rects = this.computeRects(area)
    const targetRect = rects[targetHwnd] ?? area
    const axis: SplitAxis =
      this.preselect ?? (targetRect.w * this.config.splitWidthMultiplier >= targetRect.h ? 'h' : 'v')
    this.preselect = null

    const ratio = clamp(this.config.defaultSplitRatio, 0.15, 0.85)
    const newLeaf: DwindleLeaf = { kind: 'leaf', hwnd }

    const replace = (node: DwindleNode): DwindleNode => {
      if (node.kind === 'leaf') {
        if (node.hwnd !== targetHwnd) return node
        return this.config.forceSplit === 1
          ? { kind: 'split', axis, ratio, first: newLeaf, second: node }
          : { kind: 'split', axis, ratio, first: node, second: newLeaf }
      }
      return {
        ...node,
        first: replace(node.first),
        second: replace(node.second),
      }
    }

    this.root = replace(this.root)
    return true
  }

  remove(hwnd: string): boolean {
    if (!this.root || !this.has(hwnd)) return false
    if (this.root.kind === 'leaf') {
      if (this.root.hwnd === hwnd) {
        this.root = null
        return true
      }
      return false
    }

    let removed = false
    const prune = (node: DwindleNode): DwindleNode | null => {
      if (node.kind === 'leaf') {
        if (node.hwnd === hwnd) {
          removed = true
          return null
        }
        return node
      }
      const nextFirst = prune(node.first)
      if (!nextFirst) return node.second
      const nextSecond = prune(node.second)
      if (!nextSecond) return nextFirst
      return { ...node, first: nextFirst, second: nextSecond }
    }

    this.root = prune(this.root)
    return removed
  }

  syncWindows(activeHwnds: string[], focusHwnd: string | null, area: SimpleRect): void {
    const activeSet = new Set(activeHwnds)
    for (const existing of this.getLeafOrder()) {
      if (!activeSet.has(existing)) {
        this.remove(existing)
      }
    }

    const hadExistingFocus = Boolean(focusHwnd && this.has(focusHwnd))
    let curFocus = hadExistingFocus ? focusHwnd : null
    for (const hwnd of activeHwnds) {
      if (!this.has(hwnd)) {
        this.insert(hwnd, curFocus, area)
        // Advance spiral focus when building a fresh batch without an existing focused leaf
        if (!hadExistingFocus) {
          curFocus = hwnd
        }
      }
    }
  }

  computeRects(area: SimpleRect): Record<string, SimpleRect> {
    const out: Record<string, SimpleRect> = {}
    if (!this.root) return out

    if (this.root.kind === 'leaf' && this.config.smartGaps) {
      out[this.root.hwnd] = {
        x: Math.round(area.x),
        y: Math.round(area.y),
        w: Math.max(160, Math.round(area.w)),
        h: Math.max(120, Math.round(area.h)),
      }
      return out
    }

    const gOut = this.config.gapsOut
    const gIn = this.config.gapsIn
    const inner: SimpleRect = {
      x: Math.round(area.x + gOut),
      y: Math.round(area.y + gOut),
      w: Math.max(200, Math.round(area.w - gOut * 2)),
      h: Math.max(160, Math.round(area.h - gOut * 2)),
    }

    const assign = (node: DwindleNode, rect: SimpleRect): void => {
      if (node.kind === 'leaf') {
        out[node.hwnd] = {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.max(120, Math.round(rect.w)),
          h: Math.max(90, Math.round(rect.h)),
        }
        return
      }
      const r = clamp(node.ratio, 0.15, 0.85)
      if (node.axis === 'h') {
        const firstW = Math.floor((rect.w - gIn) * r)
        const secondW = rect.w - gIn - firstW
        assign(node.first, { x: rect.x, y: rect.y, w: firstW, h: rect.h })
        assign(node.second, { x: rect.x + firstW + gIn, y: rect.y, w: secondW, h: rect.h })
      } else {
        const firstH = Math.floor((rect.h - gIn) * r)
        const secondH = rect.h - gIn - firstH
        assign(node.first, { x: rect.x, y: rect.y, w: rect.w, h: firstH })
        assign(node.second, { x: rect.x, y: rect.y + firstH + gIn, w: rect.w, h: secondH })
      }
    }

    assign(this.root, inner)
    return out
  }

  findNeighbor(hwnd: string, dir: HyprDirection, area: SimpleRect): string | null {
    const rects = this.computeRects(area)
    const src = rects[hwnd]
    if (!src) return null
    const srcCx = src.x + src.w / 2
    const srcCy = src.y + src.h / 2

    let bestHwnd: string | null = null
    let bestHasOverlap = false
    let bestPrimary = Number.POSITIVE_INFINITY
    let bestSecondary = Number.POSITIVE_INFINITY

    for (const [candHwnd, cand] of Object.entries(rects)) {
      if (candHwnd === hwnd) continue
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
        bestHwnd === null ||
        (hasOverlap && !bestHasOverlap) ||
        (hasOverlap === bestHasOverlap &&
          (primaryGap < bestPrimary - 2 ||
            (Math.abs(primaryGap - bestPrimary) <= 2 && secondary < bestSecondary)))

      if (better) {
        bestHwnd = candHwnd
        bestHasOverlap = hasOverlap
        bestPrimary = primaryGap
        bestSecondary = secondary
      }
    }

    return bestHwnd
  }

  replaceLeaf(oldHwnd: string, newHwnd: string): boolean {
    if (!this.root || !oldHwnd || !newHwnd || oldHwnd === newHwnd) return false
    if (this.has(newHwnd) || !this.has(oldHwnd)) return false
    const replace = (node: DwindleNode): boolean => {
      if (node.kind === 'leaf') {
        if (node.hwnd !== oldHwnd) return false
        node.hwnd = newHwnd
        return true
      }
      return replace(node.first) || replace(node.second)
    }
    return replace(this.root)
  }

  swapLeaves(hwndA: string, hwndB: string): boolean {
    if (hwndA === hwndB || !this.root) return false
    const findLeaf = (node: DwindleNode | null, target: string): DwindleLeaf | null => {
      if (!node) return null
      if (node.kind === 'leaf') return node.hwnd === target ? node : null
      return findLeaf(node.first, target) ?? findLeaf(node.second, target)
    }
    const leafA = findLeaf(this.root, hwndA)
    const leafB = findLeaf(this.root, hwndB)
    if (!leafA || !leafB) return false
    leafA.hwnd = hwndB
    leafB.hwnd = hwndA
    return true
  }

  swapInDirection(hwnd: string, dir: HyprDirection, area: SimpleRect): string | null {
    const neighbor = this.findNeighbor(hwnd, dir, area)
    if (!neighbor) return null
    return this.swapLeaves(hwnd, neighbor) ? neighbor : null
  }

  toggleSplit(hwnd: string): boolean {
    if (!this.root || this.root.kind === 'leaf') return false
    const findParent = (node: DwindleSplit): DwindleSplit | null => {
      if (
        (node.first.kind === 'leaf' && node.first.hwnd === hwnd) ||
        (node.second.kind === 'leaf' && node.second.hwnd === hwnd)
      ) {
        return node
      }
      if (node.first.kind === 'split') {
        const hit = findParent(node.first)
        if (hit) return hit
      }
      if (node.second.kind === 'split') {
        const hit = findParent(node.second)
        if (hit) return hit
      }
      return null
    }
    const parent = findParent(this.root)
    if (!parent) return false
    parent.axis = parent.axis === 'h' ? 'v' : 'h'
    return true
  }

  resizeSplit(hwnd: string, delta: number, preferredAxis?: SplitAxis): boolean {
    if (!this.root || this.root.kind === 'leaf') return false
    const path: Array<{ split: DwindleSplit; branch: 'first' | 'second' }> = []

    const findPath = (node: DwindleNode): boolean => {
      if (node.kind === 'leaf') return node.hwnd === hwnd
      path.push({ split: node, branch: 'first' })
      if (findPath(node.first)) return true
      path.pop()
      path.push({ split: node, branch: 'second' })
      if (findPath(node.second)) return true
      path.pop()
      return false
    }

    if (!findPath(this.root) || path.length === 0) return false
    let target = path[path.length - 1]
    if (preferredAxis) {
      for (let i = path.length - 1; i >= 0; i--) {
        if (path[i].split.axis === preferredAxis) {
          target = path[i]
          break
        }
      }
    }
    const signed = target.branch === 'first' ? delta : -delta
    target.split.ratio = clamp(target.split.ratio + signed, 0.15, 0.85)
    return true
  }

  toSnapshot(): DwindleSnapshot {
    return {
      root: cloneNode(this.root),
      config: { ...this.config },
      preselect: this.preselect,
    }
  }
}
