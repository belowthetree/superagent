import React, { useEffect, useRef } from 'react'
import type { DeckPagerSide } from '@superagent/shared'

export type ConnectorTone = 'idle' | 'active' | 'pulsing' | 'error'

export interface RouterConnectorItem {
  id: 'hook' | 'working' | 'progress'
  tone: ConnectorTone
}

export interface RouterConnectorsProps {
  containerRef: React.RefObject<HTMLElement | null>
  lanesScrollRef: React.RefObject<HTMLElement | null>
  routersScrollRef: React.RefObject<HTMLElement | null>
  laneRefs: React.MutableRefObject<Partial<Record<'hook' | 'working' | 'progress', HTMLElement | null>>>
  selectedRouterElRef: React.MutableRefObject<HTMLElement | null>
  pagerSide: DeckPagerSide
  selectedRouterId: string | null
  items: RouterConnectorItem[]
  layoutVersion?: string
  reducedMotion?: boolean
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v))
}

function getToneStroke(tone: ConnectorTone): { color: string; width: number; dash?: string } {
  if (tone === 'error') return { color: 'var(--desk-danger)', width: 2 }
  if (tone === 'pulsing') return { color: 'var(--desk-accent)', width: 2, dash: '6 4' }
  if (tone === 'active') return { color: 'var(--desk-accent)', width: 2 }
  return { color: 'var(--desk-border)', width: 1.5 }
}

/**
 * 动态 SVG 贝塞尔连线层：
 * - 通过 `ResizeObserver` + 双容器 `scroll` 监听 + `requestAnimationFrame` 合帧直接写入 SVG `<path d>`；
 * - 锚点 Y 坐标钳制在滚动容器可视范围内，滚出视口时平滑收束于边缘并淡化至 opacity=0.35。
 */
export const RouterConnectors: React.FC<RouterConnectorsProps> = ({
  containerRef,
  lanesScrollRef,
  routersScrollRef,
  laneRefs,
  selectedRouterElRef,
  pagerSide,
  selectedRouterId,
  items,
  layoutVersion,
  reducedMotion = false,
}) => {
  const pathRefs = useRef<Partial<Record<'hook' | 'working' | 'progress', SVGPathElement | null>>>({})
  const svgRef = useRef<SVGSVGElement | null>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const scheduleRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    let rafId = 0

    const updatePaths = () => {
      rafId = 0
      const container = containerRef.current
      const svg = svgRef.current
      const routerEl = selectedRouterElRef.current
      if (!container || !svg) return

      // 先统一读取所有几何矩形，再统一写入 SVG DOM，消除读-写-读交替强制同步布局
      const cRect = container.getBoundingClientRect()
      const viewBoxStr = `0 0 ${Math.max(1, Math.round(cRect.width))} ${Math.max(1, Math.round(cRect.height))}`

      if (!routerEl) {
        svg.setAttribute('viewBox', viewBoxStr)
        for (const item of itemsRef.current) {
          pathRefs.current[item.id]?.setAttribute('d', '')
        }
        return
      }

      const lanesRect = lanesScrollRef.current?.getBoundingClientRect() ?? cRect
      const routersRect = routersScrollRef.current?.getBoundingClientRect() ?? cRect
      const rRect = routerEl.getBoundingClientRect()
      const laneMeasurements = itemsRef.current.map((item) => ({
        id: item.id,
        pathEl: pathRefs.current[item.id] ?? null,
        lRect: laneRefs.current[item.id]?.getBoundingClientRect() ?? null,
      }))

      svg.setAttribute('viewBox', viewBoxStr)

      const rRawY = rRect.top + rRect.height / 2
      const rClampedY = clamp(rRawY, routersRect.top + 8, routersRect.bottom - 8)
      const rOutOfView = rRawY < routersRect.top || rRawY > routersRect.bottom
      const rAnchorX =
        pagerSide === 'left'
          ? rRect.right - cRect.left
          : rRect.left - cRect.left
      const rAnchorY = rClampedY - cRect.top

      for (const m of laneMeasurements) {
        if (!m.pathEl || !m.lRect) {
          m.pathEl?.setAttribute('d', '')
          continue
        }
        const lRawY = m.lRect.top + m.lRect.height / 2
        const lClampedY = clamp(lRawY, lanesRect.top + 8, lanesRect.bottom - 8)
        const lOutOfView = lRawY < lanesRect.top || lRawY > lanesRect.bottom
        const lAnchorX =
          pagerSide === 'left'
            ? m.lRect.left - cRect.left
            : m.lRect.right - cRect.left
        const lAnchorY = lClampedY - cRect.top

        const dx = Math.abs(rAnchorX - lAnchorX)
        const cpOffset = Math.max(36, dx * 0.5)
        const cp1x = pagerSide === 'left' ? lAnchorX - cpOffset : lAnchorX + cpOffset
        const cp2x = pagerSide === 'left' ? rAnchorX + cpOffset : rAnchorX - cpOffset
        const d = `M ${lAnchorX.toFixed(1)} ${lAnchorY.toFixed(1)} C ${cp1x.toFixed(1)} ${lAnchorY.toFixed(1)}, ${cp2x.toFixed(1)} ${rAnchorY.toFixed(1)}, ${rAnchorX.toFixed(1)} ${rAnchorY.toFixed(1)}`
        m.pathEl.setAttribute('d', d)
        m.pathEl.style.opacity = lOutOfView || rOutOfView ? '0.35' : '1'
      }
    }

    const schedule = () => {
      if (rafId) return
      rafId = requestAnimationFrame(updatePaths)
    }
    scheduleRef.current = schedule

    schedule()
    const lanesScroll = lanesScrollRef.current
    const routersScroll = routersScrollRef.current
    lanesScroll?.addEventListener('scroll', schedule, { passive: true })
    routersScroll?.addEventListener('scroll', schedule, { passive: true })

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(schedule)
      if (containerRef.current) ro.observe(containerRef.current)
      if (lanesScroll) ro.observe(lanesScroll)
      if (routersScroll) ro.observe(routersScroll)
      if (selectedRouterElRef.current) ro.observe(selectedRouterElRef.current)
      for (const el of Object.values(laneRefs.current)) {
        if (el) ro.observe(el)
      }
    }

    return () => {
      scheduleRef.current = null
      if (rafId) cancelAnimationFrame(rafId)
      lanesScroll?.removeEventListener('scroll', schedule)
      routersScroll?.removeEventListener('scroll', schedule)
      ro?.disconnect()
    }
  }, [containerRef, lanesScrollRef, routersScrollRef, laneRefs, selectedRouterElRef, pagerSide, selectedRouterId])

  useEffect(() => {
    scheduleRef.current?.()
  }, [items, layoutVersion])

  return (
    <svg
      ref={svgRef}
      className="absolute inset-0 w-full h-full pointer-events-none"
      style={{ zIndex: 1 }}
      aria-hidden="true"
    >
      {!reducedMotion && (
        <style>{`@keyframes sa-router-dash { to { stroke-dashoffset: -20; } }`}</style>
      )}
      {items.map((item) => {
        const stroke = getToneStroke(item.tone)
        return (
          <path
            key={item.id}
            ref={(el) => {
              pathRefs.current[item.id] = el
            }}
            fill="none"
            stroke={stroke.color}
            strokeWidth={stroke.width}
            strokeDasharray={stroke.dash}
            strokeLinecap="round"
            style={
              item.tone === 'pulsing' && !reducedMotion
                ? { animation: 'sa-router-dash 0.9s linear infinite' }
                : undefined
            }
          />
        )
      })}
    </svg>
  )
}
