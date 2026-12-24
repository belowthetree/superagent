import {
  buildDisplayKey,
  findAdjacentDisplay,
  findDisplayAtPointPx,
  findDisplayForRectPx,
  isDisplayManaged,
  type DisplayMetrics,
  type HyprDirection,
  type MonitorsConfig,
  type SimpleRect,
} from '@superagent/shared'

export interface Win32MonitorInfo {
  hmonitor: string
  deviceName: string
  isPrimary: boolean
  boundsPx: SimpleRect
  workAreaPx: SimpleRect
  scaleFactor: number
}

export interface ElectronDisplayInput {
  id: number | string
  label?: string
  isPrimary?: boolean
  bounds: { x: number; y: number; width: number; height: number }
  workArea: { x: number; y: number; width: number; height: number }
  scaleFactor: number
}

function cloneRect(r: SimpleRect): SimpleRect {
  return { x: r.x, y: r.y, w: r.w, h: r.h }
}

function cloneDisplay(d: DisplayMetrics): DisplayMetrics {
  return {
    ...d,
    boundsDip: cloneRect(d.boundsDip),
    workAreaDip: cloneRect(d.workAreaDip),
    boundsPx: cloneRect(d.boundsPx),
    workAreaPx: cloneRect(d.workAreaPx),
  }
}

function center(r: SimpleRect): { x: number; y: number } {
  return { x: r.x + r.w / 2, y: r.y + r.h / 2 }
}

function sideSign(delta: number, tolerance: number): -1 | 0 | 1 {
  if (delta < -tolerance) return -1
  if (delta > tolerance) return 1
  return 0
}

function sizeClose(a: number, b: number): number {
  if (a <= 0 || b <= 0) return Number.POSITIVE_INFINITY
  return Math.abs(a - b) / Math.max(a, b)
}

/**
 * Host-side display topology coordinator. Pure and Electron-free so it can be
 * unit-tested with synthetic Electron/Win32 monitor snapshots.
 */
export class DisplayRegistry {
  private displays: DisplayMetrics[] = []

  /**
   * Reconciles Electron's display list with authoritative Win32 physical monitor
   * info. Never derives cross-monitor physical origins by `boundsDip.x * scaleFactor`
   * when Win32 information is available.
   */
  sync(
    electronDisplays: readonly ElectronDisplayInput[],
    win32Monitors?: readonly Win32MonitorInfo[]
  ): DisplayMetrics[] {
    const usedKeys = new Set<string>()
    const electronList = [...electronDisplays]
    const win32List = win32Monitors ? [...win32Monitors] : []

    if (win32List.length > 0) {
      const pairs = this.matchElectronToWin32(electronList, win32List)
      const win32HasPrimary = win32List.some((m) => m.isPrimary)
      const next: DisplayMetrics[] = electronList.map((e, index) => {
        const w = pairs[index]
        const boundsDip: SimpleRect = {
          x: e.bounds.x,
          y: e.bounds.y,
          w: e.bounds.width,
          h: e.bounds.height,
        }
        const workAreaDip: SimpleRect = {
          x: e.workArea.x,
          y: e.workArea.y,
          w: e.workArea.width,
          h: e.workArea.height,
        }
        if (w) {
          const boundsPx = cloneRect(w.boundsPx)
          const workAreaPx = cloneRect(w.workAreaPx)
          const isPrimary = win32HasPrimary ? Boolean(w.isPrimary) : Boolean(e.isPrimary)
          const scaleFactor =
            e.scaleFactor > 0 && Number.isFinite(e.scaleFactor)
              ? e.scaleFactor
              : w.scaleFactor > 0 && Number.isFinite(w.scaleFactor)
                ? w.scaleFactor
                : 1
          const displayKey = buildDisplayKey(
            {
              label: e.label,
              deviceName: w.deviceName,
              boundsPx,
              isPrimary,
              index,
            },
            usedKeys
          )
          usedKeys.add(displayKey)
          return {
            id: String(e.id),
            displayKey,
            label: e.label,
            isPrimary,
            boundsDip,
            workAreaDip,
            boundsPx,
            workAreaPx,
            scaleFactor,
            deviceName: w.deviceName,
          }
        }
        return this.buildFallback(e, index, usedKeys)
      })
      this.displays = next
      return this.list()
    }

    this.displays = electronList.map((e, index) => this.buildFallback(e, index, usedKeys))
    return this.list()
  }

  private buildFallback(
    e: ElectronDisplayInput,
    index: number,
    usedKeys: Set<string>
  ): DisplayMetrics {
    const sf = e.scaleFactor > 0 && Number.isFinite(e.scaleFactor) ? e.scaleFactor : 1
    const boundsPx: SimpleRect = {
      x: Math.round(e.bounds.x * sf),
      y: Math.round(e.bounds.y * sf),
      w: Math.round(e.bounds.width * sf),
      h: Math.round(e.bounds.height * sf),
    }
    const workAreaPx: SimpleRect = {
      x: Math.round(e.workArea.x * sf),
      y: Math.round(e.workArea.y * sf),
      w: Math.round(e.workArea.width * sf),
      h: Math.round(e.workArea.height * sf),
    }
    const isPrimary = Boolean(e.isPrimary)
    const displayKey = buildDisplayKey(
      {
        label: e.label,
        boundsPx,
        isPrimary,
        index,
      },
      usedKeys
    )
    usedKeys.add(displayKey)
    return {
      id: String(e.id),
      displayKey,
      label: e.label,
      isPrimary,
      boundsDip: {
        x: e.bounds.x,
        y: e.bounds.y,
        w: e.bounds.width,
        h: e.bounds.height,
      },
      workAreaDip: {
        x: e.workArea.x,
        y: e.workArea.y,
        w: e.workArea.width,
        h: e.workArea.height,
      },
      boundsPx,
      workAreaPx,
      scaleFactor: sf,
    }
  }

  private matchElectronToWin32(
    electrons: readonly ElectronDisplayInput[],
    monitors: readonly Win32MonitorInfo[]
  ): Array<Win32MonitorInfo | null> {
    const result: Array<Win32MonitorInfo | null> = new Array(electrons.length).fill(null)
    if (electrons.length === 0 || monitors.length === 0) return result

    const usedMonitors = new Set<number>()
    const usedElectrons = new Set<number>()

    // 1) Anchor primary displays together when possible.
    const electronPrimaryIdx = (() => {
      const idx = electrons.findIndex((e) => e.isPrimary === true)
      return idx >= 0 ? idx : 0
    })()
    const monitorPrimaryIdx = (() => {
      const idx = monitors.findIndex((m) => m.isPrimary)
      return idx >= 0 ? idx : 0
    })()
    result[electronPrimaryIdx] = monitors[monitorPrimaryIdx]
    usedElectrons.add(electronPrimaryIdx)
    usedMonitors.add(monitorPrimaryIdx)

    const ePrimaryRect: SimpleRect = {
      x: electrons[electronPrimaryIdx].bounds.x,
      y: electrons[electronPrimaryIdx].bounds.y,
      w: electrons[electronPrimaryIdx].bounds.width,
      h: electrons[electronPrimaryIdx].bounds.height,
    }
    const mPrimaryRect = monitors[monitorPrimaryIdx].boundsPx
    const ePrimaryCenter = center(ePrimaryRect)
    const mPrimaryCenter = center(mPrimaryRect)

    const scorePair = (ei: number, mi: number): number => {
      const e = electrons[ei]
      const m = monitors[mi]
      const eSf = e.scaleFactor > 0 && Number.isFinite(e.scaleFactor) ? e.scaleFactor : 1
      const physW = e.bounds.width * eSf
      const physH = e.bounds.height * eSf
      const dw = sizeClose(physW, m.boundsPx.w)
      const dh = sizeClose(physH, m.boundsPx.h)
      let score = 0
      if (!Number.isFinite(dw) || !Number.isFinite(dh)) return -10000
      score -= (dw + dh) * 400
      if (dw <= 0.02) score += 120
      if (dh <= 0.02) score += 120
      if ((e.isPrimary === true) === m.isPrimary) score += 60

      // Topology direction relative to the anchored primary pair.
      const eC = center({
        x: e.bounds.x,
        y: e.bounds.y,
        w: e.bounds.width,
        h: e.bounds.height,
      })
      const mC = center(m.boundsPx)
      const eDx = eC.x - ePrimaryCenter.x
      const eDy = eC.y - ePrimaryCenter.y
      const mDx = mC.x - mPrimaryCenter.x
      const mDy = mC.y - mPrimaryCenter.y
      const tolE = Math.max(1, Math.min(ePrimaryRect.w, ePrimaryRect.h) * 0.01)
      const tolM = Math.max(1, Math.min(mPrimaryRect.w, mPrimaryRect.h) * 0.01)
      const sx = sideSign(eDx, tolE)
      const smx = sideSign(mDx, tolM)
      const sy = sideSign(eDy, tolE)
      const smy = sideSign(mDy, tolM)
      if (sx === smx) score += 80
      else score -= 120
      if (sy === smy) score += 80
      else score -= 120

      // Normalized relative position similarity (scale-independent).
      const normEDx = eDx / Math.max(1, ePrimaryRect.w)
      const normEDy = eDy / Math.max(1, ePrimaryRect.h)
      const normMDx = mDx / Math.max(1, mPrimaryRect.w)
      const normMDy = mDy / Math.max(1, mPrimaryRect.h)
      const normDist = Math.abs(normEDx - normMDx) + Math.abs(normEDy - normMDy)
      score -= normDist * 20
      return score
    }

    // 2) Greedily assign remaining pairs by best score.
    const remainingPairs: Array<{ ei: number; mi: number; score: number }> = []
    for (let ei = 0; ei < electrons.length; ei++) {
      if (usedElectrons.has(ei)) continue
      for (let mi = 0; mi < monitors.length; mi++) {
        if (usedMonitors.has(mi)) continue
        remainingPairs.push({ ei, mi, score: scorePair(ei, mi) })
      }
    }
    remainingPairs.sort((a, b) => b.score - a.score || a.ei - b.ei || a.mi - b.mi)
    for (const pair of remainingPairs) {
      if (usedElectrons.has(pair.ei) || usedMonitors.has(pair.mi)) continue
      result[pair.ei] = monitors[pair.mi]
      usedElectrons.add(pair.ei)
      usedMonitors.add(pair.mi)
    }

    // 3) Fallback: any unmatched Electron display takes the next unused monitor in order.
    for (let ei = 0; ei < electrons.length; ei++) {
      if (result[ei]) continue
      for (let mi = 0; mi < monitors.length; mi++) {
        if (usedMonitors.has(mi)) continue
        result[ei] = monitors[mi]
        usedMonitors.add(mi)
        break
      }
    }
    return result
  }

  list(): DisplayMetrics[] {
    return this.displays.map(cloneDisplay)
  }

  getPrimary(): DisplayMetrics | null {
    const primary = this.displays.find((d) => d.isPrimary) ?? this.displays[0] ?? null
    return primary ? cloneDisplay(primary) : null
  }

  getById(id: string): DisplayMetrics | null {
    const found = this.displays.find((d) => d.id === id)
    return found ? cloneDisplay(found) : null
  }

  getByKey(displayKey: string): DisplayMetrics | null {
    const found = this.displays.find((d) => d.displayKey === displayKey)
    return found ? cloneDisplay(found) : null
  }

  getByDeviceName(deviceName: string): DisplayMetrics | null {
    const needle = deviceName.toLowerCase()
    const found = this.displays.find((d) => (d.deviceName ?? '').toLowerCase() === needle)
    return found ? cloneDisplay(found) : null
  }

  getManaged(cfg: MonitorsConfig): DisplayMetrics[] {
    return this.displays.filter((d) => isDisplayManaged(d, cfg)).map(cloneDisplay)
  }

  getDisplayAtPointPx(xPx: number, yPx: number): DisplayMetrics | null {
    const found = findDisplayAtPointPx(this.displays, xPx, yPx)
    return found ? cloneDisplay(found) : null
  }

  getDisplayForRectPx(rectPx: SimpleRect): DisplayMetrics | null {
    const found = findDisplayForRectPx(this.displays, rectPx)
    return found ? cloneDisplay(found) : null
  }

  getAdjacent(fromId: string, dir: HyprDirection): DisplayMetrics | null {
    const found = findAdjacentDisplay(this.displays, fromId, dir)
    return found ? cloneDisplay(found) : null
  }
}
