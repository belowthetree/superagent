import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Columns2,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
} from 'lucide-react'
import type {
  SessionPaneAssetResult,
  SessionPaneDetail,
  SessionPaneImageItem,
  SessionPaneImageMode,
} from '@superagent/shared'
import { useI18n } from '../../i18n'
import type { AgentPanelRpcLike } from '../AgentPanel'

type ImageSurfaceId = 'sunken' | 'surface' | 'neutral' | 'inverse'

const SURFACE_OPTIONS: Array<{ id: ImageSurfaceId; token: string; labelZh: string; labelEn: string }> = [
  { id: 'sunken', token: 'var(--desk-bg-sunken)', labelZh: '暗凹底', labelEn: 'Sunken' },
  { id: 'surface', token: 'var(--desk-bg-surface)', labelZh: '浅底', labelEn: 'Light' },
  { id: 'neutral', token: 'var(--desk-bg-field-solid)', labelZh: '中性底', labelEn: 'Neutral' },
  { id: 'inverse', token: 'var(--desk-text-primary)', labelZh: '反差底', labelEn: 'Inverse' },
]

function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function dataUrlToBlobUrl(dataUrl: string): { url: string; revoke: boolean } {
  if (
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function' ||
    typeof atob !== 'function' ||
    typeof Blob === 'undefined'
  ) {
    return { url: dataUrl, revoke: false }
  }
  const match = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(dataUrl)
  if (!match) return { url: dataUrl, revoke: false }
  try {
    const mime = match[1] || 'application/octet-stream'
    const clean = match[2].replace(/\s+/g, '')
    const binary = atob(clean)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    const blob = new Blob([bytes], { type: mime })
    return { url: URL.createObjectURL(blob), revoke: true }
  } catch {
    return { url: dataUrl, revoke: false }
  }
}

export interface ImagePaneViewProps {
  pane: SessionPaneDetail
  rpc: AgentPanelRpcLike
  onRefreshPane?: () => void
  refreshing?: boolean
  onPreviewImage?: (img: { url: string; name: string; width?: number; height?: number }) => void
}

interface LoadedAssetEntry {
  url: string
  dataUrl?: string
  revoke: boolean
  width?: number
  height?: number
  error?: string
}

const MAX_DESKTOP_IMAGE_CONCURRENCY = 3

const ImagePaneViewInner: React.FC<ImagePaneViewProps> = ({
  pane,
  rpc,
  onRefreshPane,
  refreshing = false,
  onPreviewImage,
}) => {
  const { l } = useI18n()
  const lRef = useRef(l)
  lRef.current = l
  const items: SessionPaneImageItem[] =
    pane.payload.kind === 'image' ? pane.payload.items : []
  const initialMode: SessionPaneImageMode =
    pane.payload.kind === 'image' ? pane.payload.mode : 'single'

  const [mode, setMode] = useState<SessionPaneImageMode>(initialMode)
  const [compareStyle, setCompareStyle] = useState<'side-by-side' | 'curtain'>('side-by-side')
  const [activeIndex, setActiveIndex] = useState(0)
  const [surface, setSurface] = useState<ImageSurfaceId>('sunken')
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [curtainPct, setCurtainPct] = useState(50)
  const [assets, setAssets] = useState<Record<string, LoadedAssetEntry>>({})

  const dragRef = useRef<{ startX: number; startY: number; originX: number; originY: number } | null>(null)
  const panRafRef = useRef<number | null>(null)
  const pendingPanRef = useRef<{ x: number; y: number } | null>(null)
  const curtainRafRef = useRef<number | null>(null)
  const pendingCurtainRef = useRef<number | null>(null)
  const curtainCleanupRef = useRef<(() => void) | null>(null)
  const curtainRef = useRef<HTMLDivElement>(null)
  const activeIndexRef = useRef(activeIndex)
  activeIndexRef.current = activeIndex
  const modeRef = useRef(mode)
  modeRef.current = mode

  useEffect(() => {
    return () => {
      if (panRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(panRafRef.current)
      }
      if (curtainRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(curtainRafRef.current)
      }
      curtainCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    setMode(initialMode)
  }, [pane.id, initialMode])

  useEffect(() => {
    setActiveIndex((idx) => (items.length === 0 ? 0 : Math.min(idx, items.length - 1)))
  }, [items.length])

  const loadAsset = useCallback(
    async (
      item: SessionPaneImageItem,
      cancelledRef: { current: boolean },
      createdUrls: Set<string>
    ) => {
      const cacheKey = `${pane.id}:${pane.revision}:${item.assetId}`
      try {
        const res = await rpc.invoke<SessionPaneAssetResult>(
          'agent.readPaneAsset',
          pane.sessionId,
          pane.id,
          item.assetId
        )
        if (cancelledRef.current) return
        if (!res) {
          setAssets((prev) => ({
            ...prev,
            [cacheKey]: { url: '', revoke: false, error: lRef.current('图片不存在或已失效', 'Image unavailable') },
          }))
          return
        }
        if ('errorCode' in res) {
          setAssets((prev) => ({
            ...prev,
            [cacheKey]: { url: '', revoke: false, error: res.error },
          }))
          return
        }
        const converted = dataUrlToBlobUrl(res.dataUrl)
        if (cancelledRef.current) {
          if (
            converted.revoke &&
            typeof URL !== 'undefined' &&
            typeof URL.revokeObjectURL === 'function'
          ) {
            URL.revokeObjectURL(converted.url)
          }
          return
        }
        if (converted.revoke) {
          createdUrls.add(converted.url)
        }
        setAssets((prev) => {
          const old = prev[cacheKey]
          if (
            old &&
            old.revoke &&
            old.url !== converted.url &&
            typeof URL !== 'undefined' &&
            typeof URL.revokeObjectURL === 'function'
          ) {
            URL.revokeObjectURL(old.url)
            createdUrls.delete(old.url)
          }
          return {
            ...prev,
            [cacheKey]: {
              url: converted.url,
              dataUrl: res.dataUrl,
              revoke: converted.revoke,
              width: res.width ?? item.width,
              height: res.height ?? item.height,
            },
          }
        })
      } catch (err) {
        if (cancelledRef.current) return
        setAssets((prev) => ({
          ...prev,
          [cacheKey]: {
            url: '',
            revoke: false,
            error: err instanceof Error ? err.message : String(err),
          },
        }))
      }
    },
    [rpc, pane.sessionId, pane.id, pane.revision]
  )

  useEffect(() => {
    const cancelledRef = { current: false }
    const createdUrls = new Set<string>()
    setAssets({})
    // 优先加载当前可见槽位图片，并以有界并发（<= 3）加载其余画廊缩略图
    const priorityIndices =
      modeRef.current === 'compare'
        ? [0, 1]
        : [Math.min(activeIndexRef.current, Math.max(0, items.length - 1))]
    const seen = new Set<number>()
    const ordered: SessionPaneImageItem[] = []
    for (const pi of priorityIndices) {
      if (pi >= 0 && pi < items.length && !seen.has(pi)) {
        seen.add(pi)
        ordered.push(items[pi])
      }
    }
    for (let i = 0; i < items.length; i += 1) {
      if (!seen.has(i)) ordered.push(items[i])
    }
    let nextIdx = 0
    const workerCount = Math.min(MAX_DESKTOP_IMAGE_CONCURRENCY, ordered.length)
    const runWorker = async () => {
      while (!cancelledRef.current && nextIdx < ordered.length) {
        const item = ordered[nextIdx]
        nextIdx += 1
        await loadAsset(item, cancelledRef, createdUrls)
      }
    }
    for (let w = 0; w < workerCount; w += 1) {
      void runWorker()
    }
    return () => {
      cancelledRef.current = true
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const u of createdUrls) {
          URL.revokeObjectURL(u)
        }
      }
      createdUrls.clear()
    }
  }, [pane.id, pane.revision, items, loadAsset])

  const getEntry = (item?: SessionPaneImageItem): LoadedAssetEntry | undefined => {
    if (!item) return undefined
    return assets[`${pane.id}:${pane.revision}:${item.assetId}`]
  }

  const activeItem = items[activeIndex]
  const activeEntry = getEntry(activeItem)
  const compareLeft = items[0]
  const compareRight = items[1]
  const leftEntry = getEntry(compareLeft)
  const rightEntry = getEntry(compareRight)
  const isUntrusted = pane.trustLevel === 'untrusted-trigger'
  const canRefresh =
    !isUntrusted &&
    Boolean(onRefreshPane) &&
    items.some((it) => it.source === 'workspace-file')

  const surfaceBg = useMemo(
    () => SURFACE_OPTIONS.find((s) => s.id === surface)?.token ?? 'var(--desk-bg-sunken)',
    [surface]
  )

  const resetView = () => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }

  const clampZoom = (next: number) => Math.max(0.25, Math.min(4, Number(next.toFixed(2))))

  const onViewportWheel = (e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey || mode === 'single' || mode === 'compare') {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.15 : 0.87
      setZoom((z) => clampZoom(z * factor))
    }
  }

  const onViewportPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || zoom <= 1) return
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { startX: e.clientX, startY: e.clientY, originX: pan.x, originY: pan.y }
  }

  const onViewportPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const r = dragRef.current
    if (!r) return
    pendingPanRef.current = { x: r.originX + (e.clientX - r.startX), y: r.originY + (e.clientY - r.startY) }
    if (typeof requestAnimationFrame !== 'function') {
      setPan(pendingPanRef.current)
      pendingPanRef.current = null
      return
    }
    if (panRafRef.current !== null) return
    panRafRef.current = requestAnimationFrame(() => {
      panRafRef.current = null
      if (pendingPanRef.current) {
        setPan(pendingPanRef.current)
        pendingPanRef.current = null
      }
    })
  }

  const onViewportPointerUp = () => {
    dragRef.current = null
    if (panRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(panRafRef.current)
      panRafRef.current = null
    }
    if (pendingPanRef.current) {
      setPan(pendingPanRef.current)
      pendingPanRef.current = null
    }
  }

  const onCurtainPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    curtainCleanupRef.current?.()
    const updateFromClientX = (clientX: number, immediate = false) => {
      const box = curtainRef.current?.getBoundingClientRect()
      if (!box || box.width <= 0) return
      const pct = Math.max(0, Math.min(100, ((clientX - box.left) / box.width) * 100))
      if (immediate || typeof requestAnimationFrame !== 'function') {
        setCurtainPct(pct)
        return
      }
      pendingCurtainRef.current = pct
      if (curtainRafRef.current !== null) return
      curtainRafRef.current = requestAnimationFrame(() => {
        curtainRafRef.current = null
        if (pendingCurtainRef.current !== null) {
          setCurtainPct(pendingCurtainRef.current)
          pendingCurtainRef.current = null
        }
      })
    }
    updateFromClientX(e.clientX, true)
    const onMove = (ev: PointerEvent) => updateFromClientX(ev.clientX)
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', cleanup)
      window.removeEventListener('pointercancel', cleanup)
      if (curtainRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(curtainRafRef.current)
        curtainRafRef.current = null
      }
      if (pendingCurtainRef.current !== null) {
        setCurtainPct(pendingCurtainRef.current)
        pendingCurtainRef.current = null
      }
      if (curtainCleanupRef.current === cleanup) curtainCleanupRef.current = null
    }
    curtainCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (items.length <= 1) return
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setActiveIndex((idx) => (idx - 1 + items.length) % items.length)
      resetView()
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      setActiveIndex((idx) => (idx + 1) % items.length)
      resetView()
    }
  }

  return (
    <div
      tabIndex={0}
      onKeyDown={onKeyDown}
      className="flex flex-col flex-1 min-h-0 min-w-0 outline-none"
    >
      {/* 工具栏 */}
      <div
        className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 flex-wrap"
        style={{
          background: 'var(--desk-bg-sunken)',
          borderBottom: '1px solid var(--desk-separator)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <div className="desk-segmented h-7">
            <button
              type="button"
              data-active={mode === 'single' ? 'true' : 'false'}
              onClick={() => setMode('single')}
              className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
            >
              {l('单图', 'Single')}
            </button>
            {items.length > 1 && (
              <button
                type="button"
                data-active={mode === 'gallery' ? 'true' : 'false'}
                onClick={() => setMode('gallery')}
                className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
              >
                {l('画廊', 'Gallery')}
              </button>
            )}
            {items.length >= 2 && (
              <button
                type="button"
                data-active={mode === 'compare' ? 'true' : 'false'}
                onClick={() => setMode('compare')}
                className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
              >
                {l('对比', 'Compare')}
              </button>
            )}
          </div>

          {mode === 'compare' && items.length >= 2 && (
            <div className="desk-segmented h-7">
              <button
                type="button"
                data-active={compareStyle === 'side-by-side' ? 'true' : 'false'}
                onClick={() => setCompareStyle('side-by-side')}
                className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
                title={l('并排对比', 'Side by side')}
              >
                <Columns2 size={12} />
              </button>
              <button
                type="button"
                data-active={compareStyle === 'curtain' ? 'true' : 'false'}
                onClick={() => setCompareStyle('curtain')}
                className="desk-segmented-item h-5 text-[length:var(--desk-fs-xs)]"
                title={l('卷帘对比', 'Curtain slider')}
              >
                <SlidersHorizontal size={12} />
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* 纯色背景切换（禁用棋盘格渐变） */}
          <div
            className="inline-flex items-center gap-1 px-1 py-0.5 rounded-sm"
            style={{ border: '1px solid var(--desk-border)', background: 'var(--desk-bg-control)' }}
            title={l('切换纯色背景底', 'Switch solid backdrop')}
          >
            {SURFACE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSurface(opt.id)}
                aria-label={l(opt.labelZh, opt.labelEn)}
                title={l(opt.labelZh, opt.labelEn)}
                className="w-4 h-4 rounded-xs cursor-pointer"
                style={{
                  background: opt.token,
                  border:
                    surface === opt.id
                      ? '2px solid var(--desk-accent)'
                      : '1px solid var(--desk-border-strong)',
                }}
              />
            ))}
          </div>

          {mode !== 'gallery' && (
            <div className="inline-flex items-center gap-0.5">
              <button
                type="button"
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                onClick={() => setZoom((z) => clampZoom(z - 0.25))}
                aria-label={l('缩小', 'Zoom out')}
              >
                <Minus size={12} />
              </button>
              <button
                type="button"
                onClick={resetView}
                className="px-1.5 py-0.5 rounded-xs cursor-pointer tabular-nums text-[length:var(--desk-fs-xs)] hover:opacity-80"
                style={{ color: 'var(--desk-text-secondary)' }}
                title={l('重置为适应窗口', 'Reset zoom')}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                onClick={() => setZoom((z) => clampZoom(z + 0.25))}
                aria-label={l('放大', 'Zoom in')}
              >
                <Plus size={12} />
              </button>
              <button
                type="button"
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                onClick={resetView}
                aria-label={l('适应窗口', 'Fit view')}
              >
                <RotateCcw size={12} />
              </button>
            </div>
          )}

          {mode === 'single' && activeEntry?.url && activeItem && onPreviewImage && (
            <button
              type="button"
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              onClick={() =>
                onPreviewImage({
                  url: activeEntry.dataUrl || activeEntry.url,
                  name: activeItem.name,
                  width: activeEntry.width,
                  height: activeEntry.height,
                })
              }
              title={l('全屏灯箱', 'Fullscreen preview')}
              aria-label={l('全屏灯箱', 'Fullscreen preview')}
            >
              <Maximize2 size={12} />
            </button>
          )}

          {canRefresh && (
            <button
              type="button"
              disabled={refreshing}
              onClick={onRefreshPane}
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              title={l('刷新工作区图片', 'Refresh workspace images')}
              aria-label={l('刷新', 'Refresh')}
            >
              <RefreshCw size={12} className={refreshing ? 'animate-spin' : ''} />
            </button>
          )}
        </div>
      </div>

      {/* 主视图 */}
      <div
        className="flex-1 min-h-0 min-w-0 overflow-hidden relative flex flex-col"
        style={{ background: surfaceBg }}
      >
        {mode === 'single' && (
          <div
            className="flex-1 min-h-0 flex items-center justify-center overflow-hidden relative p-3"
            onWheel={onViewportWheel}
            onPointerDown={onViewportPointerDown}
            onPointerMove={onViewportPointerMove}
            onPointerUp={onViewportPointerUp}
            style={{ cursor: zoom > 1 ? 'grab' : 'default' }}
          >
            {activeEntry?.error ? (
              <div
                className="desk-chip desk-chip-danger text-[length:var(--desk-fs-sm)]"
              >
                {activeEntry.error}
              </div>
            ) : activeEntry?.url && activeItem ? (
              <img
                src={activeEntry.url}
                alt={activeItem.name}
                draggable={false}
                className="max-w-full max-h-full object-contain select-none"
                style={{
                  transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  transformOrigin: 'center center',
                }}
              />
            ) : (
              <div
                className="text-[length:var(--desk-fs-sm)]"
                style={{ color: 'var(--desk-text-tertiary)' }}
              >
                {l('正在加载图片…', 'Loading image…')}
              </div>
            )}

            {items.length > 1 && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setActiveIndex((idx) => (idx - 1 + items.length) % items.length)
                    resetView()
                  }}
                  className="absolute left-2 top-1/2 -translate-y-1/2 desk-icon-btn desk-popover"
                  aria-label={l('上一张', 'Previous image')}
                >
                  <ChevronLeft size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveIndex((idx) => (idx + 1) % items.length)
                    resetView()
                  }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 desk-icon-btn desk-popover"
                  aria-label={l('下一张', 'Next image')}
                >
                  <ChevronRight size={14} />
                </button>
              </>
            )}
          </div>
        )}

        {mode === 'gallery' && (
          <div className="flex-1 min-h-0 overflow-y-auto desk-reply-scroll p-3">
            <div className="grid grid-cols-2 gap-2.5">
              {items.map((item, idx) => {
                const entry = getEntry(item)
                const selected = idx === activeIndex
                return (
                  <button
                    key={item.assetId}
                    type="button"
                    onClick={() => {
                      setActiveIndex(idx)
                      setMode('single')
                      resetView()
                    }}
                    className="rounded-lg overflow-hidden text-left cursor-pointer flex flex-col"
                    style={{
                      background: 'var(--desk-bg-surface)',
                      border: selected
                        ? '1px solid var(--desk-accent)'
                        : '1px solid var(--desk-border)',
                    }}
                  >
                    <div
                      className="h-32 flex items-center justify-center overflow-hidden p-1.5"
                      style={{ background: surfaceBg }}
                    >
                      {entry?.url ? (
                        <img
                          src={entry.url}
                          alt={item.name}
                          className="max-w-full max-h-full object-contain"
                        />
                      ) : (
                        <span
                          className="text-[length:var(--desk-fs-xs)]"
                          style={{ color: 'var(--desk-text-tertiary)' }}
                        >
                          {entry?.error || l('加载中…', 'Loading…')}
                        </span>
                      )}
                    </div>
                    <div
                      className="px-2 py-1.5 flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]"
                      style={{ borderTop: '1px solid var(--desk-separator)' }}
                    >
                      <span className="truncate font-medium">{item.name}</span>
                      <span
                        className="shrink-0 tabular-nums"
                        style={{ color: 'var(--desk-text-tertiary)' }}
                      >
                        {formatBytesCompact(item.sizeBytes)}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {mode === 'compare' && items.length >= 2 && (
          compareStyle === 'side-by-side' ? (
            <div
              className="flex-1 min-h-0 grid grid-cols-2 gap-px overflow-hidden"
              style={{ background: 'var(--desk-separator)' }}
              onWheel={onViewportWheel}
              onPointerDown={onViewportPointerDown}
              onPointerMove={onViewportPointerMove}
              onPointerUp={onViewportPointerUp}
            >
              {[
                { item: compareLeft, entry: leftEntry, label: compareLeft?.caption || compareLeft?.name || 'Before' },
                { item: compareRight, entry: rightEntry, label: compareRight?.caption || compareRight?.name || 'After' },
              ].map((slot, idx) => (
                <div
                  key={idx}
                  className="relative flex items-center justify-center overflow-hidden p-2"
                  style={{ background: surfaceBg }}
                >
                  <span
                    className="absolute top-2 left-2 z-10 desk-chip text-[length:var(--desk-fs-xs)] truncate max-w-[85%]"
                    style={{ background: 'var(--desk-bg-overlay)' }}
                  >
                    {slot.label}
                  </span>
                  {slot.entry?.url && slot.item ? (
                    <img
                      src={slot.entry.url}
                      alt={slot.item.name}
                      draggable={false}
                      className="max-w-full max-h-full object-contain select-none"
                      style={{
                        transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                      }}
                    />
                  ) : (
                    <span
                      className="text-[length:var(--desk-fs-xs)]"
                      style={{ color: 'var(--desk-text-tertiary)' }}
                    >
                      {slot.entry?.error || l('加载中…', 'Loading…')}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div
              ref={curtainRef}
              className="flex-1 min-h-0 relative overflow-hidden flex items-center justify-center select-none"
              onWheel={onViewportWheel}
            >
              {leftEntry?.url && compareLeft && (
                <img
                  src={leftEntry.url}
                  alt={compareLeft.name}
                  draggable={false}
                  className="absolute inset-0 w-full h-full object-contain p-3 pointer-events-none"
                  style={{
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  }}
                />
              )}
              {rightEntry?.url && compareRight && (
                <img
                  src={rightEntry.url}
                  alt={compareRight.name}
                  draggable={false}
                  className="absolute inset-0 w-full h-full object-contain p-3 pointer-events-none"
                  style={{
                    clipPath: `inset(0 ${100 - curtainPct}% 0 0)`,
                    transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
                  }}
                />
              )}
              <div
                onPointerDown={onCurtainPointerDown}
                role="slider"
                aria-label={l('卷帘对比滑块', 'Curtain comparison slider')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(curtainPct)}
                className="absolute top-0 bottom-0 w-4 -ml-2 flex items-center justify-center cursor-ew-resize z-20"
                style={{ left: `${curtainPct}%` }}
              >
                <div
                  className="w-0.5 h-full"
                  style={{ background: 'var(--desk-accent)' }}
                />
                <div
                  className="absolute w-5 h-5 rounded-full flex items-center justify-center"
                  style={{
                    background: 'var(--desk-bg-overlay)',
                    border: '1px solid var(--desk-border-strong)',
                  }}
                >
                  <SlidersHorizontal size={10} />
                </div>
              </div>
              <span
                className="absolute bottom-2 left-2 desk-chip text-[length:var(--desk-fs-xs)] tabular-nums"
                style={{ background: 'var(--desk-bg-overlay)' }}
              >
                {compareRight?.caption || compareRight?.name} · {Math.round(curtainPct)}%
              </span>
              <span
                className="absolute bottom-2 right-2 desk-chip text-[length:var(--desk-fs-xs)]"
                style={{ background: 'var(--desk-bg-overlay)' }}
              >
                {compareLeft?.caption || compareLeft?.name}
              </span>
            </div>
          )
        )}
      </div>

      {/* 底部元信息 / 缩略图条 */}
      {activeItem && mode === 'single' && (
        <div
          className="shrink-0 flex flex-col gap-1.5 px-3 py-2"
          style={{
            background: 'var(--desk-bg-sunken)',
            borderTop: '1px solid var(--desk-separator)',
          }}
        >
          {items.length > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
              {items.map((item, idx) => {
                const entry = getEntry(item)
                return (
                  <button
                    key={item.assetId}
                    type="button"
                    onClick={() => {
                      setActiveIndex(idx)
                      resetView()
                    }}
                    className="w-11 h-9 rounded-sm overflow-hidden shrink-0 cursor-pointer flex items-center justify-center"
                    style={{
                      background: 'var(--desk-bg-control)',
                      border:
                        idx === activeIndex
                          ? '2px solid var(--desk-accent)'
                          : '1px solid var(--desk-border)',
                    }}
                    title={item.name}
                  >
                    {entry?.url ? (
                      <img src={entry.url} alt={item.name} className="w-full h-full object-cover" />
                    ) : (
                      <span className="text-[length:var(--desk-fs-xs)] tabular-nums">{idx + 1}</span>
                    )}
                  </button>
                )
              })}
            </div>
          )}

          <div
            className="flex items-center justify-between gap-2 text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            <span className="truncate font-medium" style={{ color: 'var(--desk-text-primary)' }}>
              {activeItem.caption || activeItem.name}
            </span>
            <div className="flex items-center gap-2 shrink-0 tabular-nums">
              {(activeEntry?.width || activeItem.width) && (activeEntry?.height || activeItem.height) && (
                <span>
                  {activeEntry?.width ?? activeItem.width}×{activeEntry?.height ?? activeItem.height}
                </span>
              )}
              <span>{formatBytesCompact(activeItem.sizeBytes)}</span>
              <span>{activeItem.source}</span>
              {items.length > 1 && (
                <span>
                  {activeIndex + 1}/{items.length}
                </span>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export const ImagePaneView = React.memo(ImagePaneViewInner)
export default ImagePaneView
