import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { common as lowlightCommon, createLowlight } from 'lowlight'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Columns2,
  FileCode2,
  FileDiff,
  FileText,
  Image as ImageIcon,
  Maximize2,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
  SlidersHorizontal,
  Table2,
  X,
} from 'lucide-react'
import {
  buildSplitDiffRows,
  inferCodeLanguageFromPath,
  parseMultiFileUnifiedDiff,
  type AgentPaneEvent,
  type PaneDiffLine,
  type PaneDiffSegment,
  type ParsedDiffFile,
  type SessionPaneAssetResult,
  type SessionPaneClosedSummary,
  type SessionPaneDetail,
  type SessionPaneDiffFile,
  type SessionPaneDiffViewMode,
  type SessionPaneImageItem,
  type SessionPaneImageMode,
  type SessionPaneKind,
  type SessionPaneSummary,
  type SplitDiffCell,
} from '@superagent/shared'
import { safeMarkdownUrlTransform } from '@superagent/agent-core/markdown-plugins'
import { MobileMarkdown } from './MobileMarkdown'

export const MOBILE_GALLERY_MAX_CONCURRENCY = 2
export const MOBILE_THUMBNAIL_MAX_EDGE_PX = 320
export const MOBILE_PREVIEW_MAX_EDGE_PX = 1600
const MOBILE_MAX_RENDERED_DIFF_LINES = 1500

const lowlight = createLowlight(lowlightCommon)

const MOBILE_LANG_ALIASES: Record<string, string> = {
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsonc: 'json',
  json5: 'json',
  html: 'xml',
  htm: 'xml',
  mdx: 'markdown',
  yml: 'yaml',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  py: 'python',
  rs: 'rust',
  kt: 'kotlin',
  cs: 'csharp',
}

const CONTROLLED_BITMAP_DATA_RE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i

/**
 * 不可信触发源移动端纵深防御 urlTransform：
 * `key === 'src'` 时仅放行受控位图 data:image/*;base64,...，硬拒绝一切 http(s)://、// 与 SVG。
 */
export function buildMobileUntrustedUrlTransform(): (url: string, key: string) => string {
  return (url: string, key: string): string => {
    const trimmed = url.trim()
    if (!trimmed) return ''
    if (key === 'src') {
      return CONTROLLED_BITMAP_DATA_RE.test(trimmed) ? trimmed : ''
    }
    return safeMarkdownUrlTransform(trimmed, key)
  }
}

export function applyMobileAppendDeltaInPlace(
  detail: SessionPaneDetail,
  delta: { expectedBaseRevision: number; text: string; separator?: string },
  nextSummary: SessionPaneSummary
): SessionPaneDetail | null {
  if (
    detail.sessionId !== nextSummary.sessionId ||
    detail.id !== nextSummary.id ||
    detail.revision !== delta.expectedBaseRevision
  ) {
    return null
  }
  if (detail.payload.kind === 'markdown') {
    const sep = detail.payload.content ? (delta.separator ?? '') : ''
    return {
      ...detail,
      ...nextSummary,
      payload: { ...detail.payload, content: `${detail.payload.content}${sep}${delta.text}` },
    }
  }
  if (detail.payload.kind === 'code') {
    const sep = detail.payload.code ? (delta.separator ?? '') : ''
    return {
      ...detail,
      ...nextSummary,
      payload: { ...detail.payload, code: `${detail.payload.code}${sep}${delta.text}` },
    }
  }
  return null
}

export function mergeMonotonicPaneDetail(
  prev: SessionPaneDetail | undefined,
  incoming: SessionPaneDetail
): SessionPaneDetail {
  if (
    prev &&
    prev.sessionId === incoming.sessionId &&
    prev.id === incoming.id &&
    prev.revision > incoming.revision
  ) {
    return prev
  }
  return incoming
}

export function createDedupedPaneDetailFetcher(opts: {
  fetchPane: (sessionId: string, paneId: string) => Promise<SessionPaneDetail | null>
  onDetail: (key: string, detail: SessionPaneDetail) => void
  shouldRetry: (key: string, fetchedRevision: number) => boolean
}): (sessionId: string, paneId: string) => Promise<void> {
  const inFlight = new Set<string>()
  const run = async (sessionId: string, paneId: string): Promise<void> => {
    const key = `${sessionId}\0${paneId}`
    if (inFlight.has(key)) return
    inFlight.add(key)
    let fetchedRev = -1
    try {
      const res = await opts.fetchPane(sessionId, paneId)
      if (res && res.sessionId === sessionId) {
        fetchedRev = res.revision
        opts.onDetail(key, res)
      }
    } catch {
      // ignore transient errors
    } finally {
      inFlight.delete(key)
      if (fetchedRev >= 0 && opts.shouldRetry(key, fetchedRev)) {
        void run(sessionId, paneId)
      }
    }
  }
  return run
}

/** FIFO 并发限流器，确保移动端画廊缩略图并发请求 <= 2（防帧缓冲冲顶）。 */
export function createConcurrencyLimiter(maxConcurrency: number): <T>(task: () => Promise<T>) => Promise<T> {
  const limit = Math.max(1, Math.floor(maxConcurrency))
  let active = 0
  const queue: Array<() => void> = []

  const release = () => {
    active -= 1
    const next = queue.shift()
    if (next) next()
  }

  return <T,>(task: () => Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const run = () => {
        active += 1
        Promise.resolve()
          .then(task)
          .then(
            (val) => {
              release()
              resolve(val)
            },
            (err) => {
              release()
              reject(err)
            }
          )
      }
      if (active < limit) run()
      else queue.push(run)
    })
}

function resolveLang(rawLang?: string, filePath?: string): string | null {
  const candidate = (rawLang || inferCodeLanguageFromPath(filePath) || '').toLowerCase().trim()
  if (!candidate) return null
  const normalized = MOBILE_LANG_ALIASES[candidate] ?? candidate
  return lowlight.registered(normalized) ? normalized : null
}

interface HastLike {
  type?: string
  tagName?: string
  value?: string
  properties?: { className?: string[] | string }
  children?: HastLike[]
}

function renderHast(node: HastLike, key: string): React.ReactNode {
  if (node.type === 'text') return node.value ?? ''
  if (node.type === 'element' && node.tagName === 'span') {
    const raw = node.properties?.className
    const className = Array.isArray(raw) ? raw.join(' ') : typeof raw === 'string' ? raw : undefined
    return React.createElement(
      'span',
      { key, className },
      ...(node.children ?? []).map((c, i) => renderHast(c, `${key}-${i}`))
    )
  }
  if (Array.isArray(node.children)) {
    return node.children.map((c, i) => renderHast(c, `${key}-${i}`))
  }
  return null
}

function highlightLine(text: string, lang: string | null, keyPrefix: string): React.ReactNode {
  if (!lang || !text) return text || ' '
  try {
    return renderHast(lowlight.highlight(lang, text) as HastLike, keyPrefix)
  } catch {
    return text || ' '
  }
}

function formatBytes(bytes: number): string {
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
  const m = /^data:([^;,]+)?;base64,([\s\S]+)$/i.exec(dataUrl)
  if (!m) return { url: dataUrl, revoke: false }
  try {
    const clean = m[2].replace(/\s+/g, '')
    const bin = atob(clean)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
    return { url: URL.createObjectURL(new Blob([bytes], { type: m[1] || 'image/png' })), revoke: true }
  } catch {
    return { url: dataUrl, revoke: false }
  }
}

function renderKindIcon(kind: SessionPaneKind, size = 13): React.ReactNode {
  switch (kind) {
    case 'markdown':
      return <FileText size={size} className="shrink-0" />
    case 'image':
      return <ImageIcon size={size} className="shrink-0" />
    case 'diff':
      return <FileDiff size={size} className="shrink-0" />
    case 'code':
      return <FileCode2 size={size} className="shrink-0" />
    case 'structured':
      return <Table2 size={size} className="shrink-0" />
  }
}

type SurfaceId = 'sunken' | 'surface' | 'neutral' | 'inverse'
const SOLID_SURFACES: Array<{ id: SurfaceId; token: string; label: string }> = [
  { id: 'sunken', token: 'var(--desk-bg-sunken)', label: '暗' },
  { id: 'surface', token: 'var(--desk-bg-surface)', label: '浅' },
  { id: 'neutral', token: 'var(--desk-bg-field-solid)', label: '灰' },
  { id: 'inverse', token: 'var(--desk-text-primary)', label: '反' },
]

interface LoadedMobileImage {
  url: string
  dataUrl?: string
  revoke: boolean
  width?: number
  height?: number
  error?: string
}

const MobileImagePane: React.FC<{
  pane: SessionPaneDetail
  invoke: <T = unknown>(method: string, params?: unknown) => Promise<T>
  onOpenPreview: (img: { url: string; name: string; width?: number; height?: number }) => void
}> = ({ pane, invoke, onOpenPreview }) => {
  const items: SessionPaneImageItem[] = pane.payload.kind === 'image' ? pane.payload.items : []
  const initialMode: SessionPaneImageMode = pane.payload.kind === 'image' ? pane.payload.mode : 'single'
  const [mode, setMode] = useState<SessionPaneImageMode>(initialMode)
  const [activeIdx, setActiveIdx] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [surface, setSurface] = useState<SurfaceId>('sunken')
  const [curtainPct, setCurtainPct] = useState(50)
  const [thumbs, setThumbs] = useState<Record<string, LoadedMobileImage>>({})
  const [fulls, setFulls] = useState<Record<string, LoadedMobileImage>>({})

  useEffect(() => {
    setMode(initialMode)
  }, [pane.id, initialMode])

  useEffect(() => {
    setActiveIdx((i) => (items.length === 0 ? 0 : Math.min(i, items.length - 1)))
  }, [items.length])

  // 画廊缩略图：并发 <= 2 + maxEdgePx: 320
  useEffect(() => {
    if (mode !== 'gallery' || items.length === 0) return
    let cancelled = false
    const createdUrls = new Set<string>()
    const limiter = createConcurrencyLimiter(MOBILE_GALLERY_MAX_CONCURRENCY)

    for (const item of items) {
      const key = `${pane.id}:${pane.revision}:${item.assetId}:320`
      void limiter(async () => {
        if (cancelled) return
        try {
          const res = await invoke<SessionPaneAssetResult>('agent.readPaneAsset', {
            sessionId: pane.sessionId,
            paneId: pane.id,
            assetId: item.assetId,
            maxEdgePx: MOBILE_THUMBNAIL_MAX_EDGE_PX,
          })
          if (cancelled) return
          if (!res) {
            setThumbs((prev) => ({ ...prev, [key]: { url: '', revoke: false, error: '图片已失效' } }))
            return
          }
          if ('errorCode' in res) {
            setThumbs((prev) => ({ ...prev, [key]: { url: '', revoke: false, error: res.error } }))
            return
          }
          const conv = dataUrlToBlobUrl(res.dataUrl)
          if (cancelled) {
            if (conv.revoke && typeof URL !== 'undefined') URL.revokeObjectURL(conv.url)
            return
          }
          if (conv.revoke) createdUrls.add(conv.url)
          setThumbs((prev) => ({
            ...prev,
            [key]: { url: conv.url, dataUrl: res.dataUrl, revoke: conv.revoke, width: res.width, height: res.height },
          }))
        } catch (err) {
          if (!cancelled) {
            setThumbs((prev) => ({
              ...prev,
              [key]: { url: '', revoke: false, error: err instanceof Error ? err.message : String(err) },
            }))
          }
        }
      })
    }

    return () => {
      cancelled = true
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const u of createdUrls) URL.revokeObjectURL(u)
      }
      createdUrls.clear()
      setThumbs({})
    }
  }, [mode, pane.sessionId, pane.id, pane.revision, items, invoke])

  // 单图/对比高清预览：maxEdgePx: 1600 按需加载
  useEffect(() => {
    if (mode === 'gallery' || items.length === 0) return
    const targetItems = mode === 'compare' ? items.slice(0, 2) : [items[activeIdx]].filter(Boolean)
    let cancelled = false
    const createdUrls = new Set<string>()
    const limiter = createConcurrencyLimiter(MOBILE_GALLERY_MAX_CONCURRENCY)

    for (const item of targetItems) {
      const key = `${pane.id}:${pane.revision}:${item.assetId}:1600`
      void limiter(async () => {
        if (cancelled) return
        try {
          const res = await invoke<SessionPaneAssetResult>('agent.readPaneAsset', {
            sessionId: pane.sessionId,
            paneId: pane.id,
            assetId: item.assetId,
            maxEdgePx: MOBILE_PREVIEW_MAX_EDGE_PX,
          })
          if (cancelled) return
          if (!res) {
            setFulls((prev) => ({ ...prev, [key]: { url: '', revoke: false, error: '图片已失效' } }))
            return
          }
          if ('errorCode' in res) {
            setFulls((prev) => ({ ...prev, [key]: { url: '', revoke: false, error: res.error } }))
            return
          }
          const conv = dataUrlToBlobUrl(res.dataUrl)
          if (cancelled) {
            if (conv.revoke && typeof URL !== 'undefined') URL.revokeObjectURL(conv.url)
            return
          }
          if (conv.revoke) createdUrls.add(conv.url)
          setFulls((prev) => ({
            ...prev,
            [key]: { url: conv.url, dataUrl: res.dataUrl, revoke: conv.revoke, width: res.width, height: res.height },
          }))
        } catch (err) {
          if (!cancelled) {
            setFulls((prev) => ({
              ...prev,
              [key]: { url: '', revoke: false, error: err instanceof Error ? err.message : String(err) },
            }))
          }
        }
      })
    }

    return () => {
      cancelled = true
      if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        for (const u of createdUrls) URL.revokeObjectURL(u)
      }
      createdUrls.clear()
      setFulls({})
    }
  }, [mode, activeIdx, pane.sessionId, pane.id, pane.revision, items, invoke])

  const surfaceToken = SOLID_SURFACES.find((s) => s.id === surface)?.token ?? 'var(--desk-bg-sunken)'
  const activeItem = items[activeIdx]
  const activeFull = activeItem ? fulls[`${pane.id}:${pane.revision}:${activeItem.assetId}:1600`] : undefined
  const leftFull = items[0] ? fulls[`${pane.id}:${pane.revision}:${items[0].assetId}:1600`] : undefined
  const rightFull = items[1] ? fulls[`${pane.id}:${pane.revision}:${items[1].assetId}:1600`] : undefined

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div
        className="px-3 py-2 flex items-center justify-between gap-2 shrink-0 flex-wrap"
        style={{ borderBottom: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
      >
        <div className="m-segmented inline-flex">
          <button
            type="button"
            data-active={mode === 'single' ? 'true' : 'false'}
            onClick={() => setMode('single')}
            className="m-segmented-item py-1 px-2 text-[length:var(--desk-fs-xs)]"
          >
            单图
          </button>
          {items.length > 1 && (
            <button
              type="button"
              data-active={mode === 'gallery' ? 'true' : 'false'}
              onClick={() => setMode('gallery')}
              className="m-segmented-item py-1 px-2 text-[length:var(--desk-fs-xs)]"
            >
              画廊
            </button>
          )}
          {items.length >= 2 && (
            <button
              type="button"
              data-active={mode === 'compare' ? 'true' : 'false'}
              onClick={() => setMode('compare')}
              className="m-segmented-item py-1 px-2 text-[length:var(--desk-fs-xs)]"
            >
              对比
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <div className="flex items-center gap-1">
            {SOLID_SURFACES.map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-label={`背景 ${opt.label}`}
                onClick={() => setSurface(opt.id)}
                className="w-6 h-6 rounded-xs text-[length:var(--desk-fs-xs)] cursor-pointer"
                style={{
                  background: opt.token,
                  border: surface === opt.id ? '2px solid var(--desk-accent)' : '1px solid var(--desk-border-strong)',
                  color: opt.id === 'inverse' ? 'var(--desk-bg-surface)' : 'var(--desk-text-secondary)',
                }}
              />
            ))}
          </div>
          {mode === 'single' && (
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                className="m-icon-btn w-7 h-7"
                onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.5).toFixed(2))))}
                aria-label="缩小"
              >
                <Minus size={13} />
              </button>
              <span className="text-[length:var(--desk-fs-xs)] tabular-nums min-w-[36px] text-center">
                {Math.round(zoom * 100)}%
              </span>
              <button
                type="button"
                className="m-icon-btn w-7 h-7"
                onClick={() => setZoom((z) => Math.min(3, Number((z + 0.5).toFixed(2))))}
                aria-label="放大"
              >
                <Plus size={13} />
              </button>
              {activeFull?.url && activeItem && (
                <button
                  type="button"
                  className="m-icon-btn w-7 h-7"
                  onClick={() =>
                    onOpenPreview({
                      url: activeFull.dataUrl || activeFull.url,
                      name: activeItem.name,
                      width: activeFull.width,
                      height: activeFull.height,
                    })
                  }
                  aria-label="全屏预览"
                >
                  <Maximize2 size={13} />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-auto p-3" style={{ background: surfaceToken }}>
        {mode === 'single' && (
          <div className="min-h-full flex flex-col items-center justify-center gap-2">
            {activeFull?.error ? (
              <div className="m-chip m-chip-danger">{activeFull.error}</div>
            ) : activeFull?.url && activeItem ? (
              <img
                src={activeFull.url}
                alt={activeItem.name}
                onClick={() => setZoom((z) => (z > 1 ? 1 : 2))}
                className="max-w-full max-h-[60vh] object-contain rounded-lg"
                style={{ transform: zoom === 1 ? undefined : `scale(${zoom})`, transformOrigin: 'center center' }}
              />
            ) : (
              <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-tertiary)' }}>
                加载预览中…
              </div>
            )}
            {activeItem && (
              <div className="m-chip tabular-nums">
                <span className="truncate max-w-[180px]">{activeItem.caption || activeItem.name}</span>
                <span>{formatBytes(activeItem.sizeBytes)}</span>
              </div>
            )}
          </div>
        )}

        {mode === 'gallery' && (
          <div className="grid grid-cols-2 gap-2.5">
            {items.map((item, idx) => {
              const entry = thumbs[`${pane.id}:${pane.revision}:${item.assetId}:320`]
              return (
                <button
                  key={item.assetId}
                  type="button"
                  onClick={() => {
                    setActiveIdx(idx)
                    setZoom(1)
                    setMode('single')
                  }}
                  className="m-card overflow-hidden text-left flex flex-col cursor-pointer"
                >
                  <div className="h-28 flex items-center justify-center p-1.5" style={{ background: surfaceToken }}>
                    {entry?.url ? (
                      <img src={entry.url} alt={item.name} className="max-w-full max-h-full object-contain" />
                    ) : (
                      <span className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-tertiary)' }}>
                        {entry?.error || '加载中…'}
                      </span>
                    )}
                  </div>
                  <div
                    className="px-2 py-1.5 flex items-center justify-between gap-1 text-[length:var(--desk-fs-xs)]"
                    style={{ borderTop: '1px solid var(--desk-separator)' }}
                  >
                    <span className="truncate">{item.name}</span>
                    <span className="tabular-nums shrink-0" style={{ color: 'var(--desk-text-tertiary)' }}>
                      {formatBytes(item.sizeBytes)}
                    </span>
                  </div>
                </button>
              )
            })}
          </div>
        )}

        {mode === 'compare' && items.length >= 2 && (
          <div className="flex flex-col gap-3">
            <div className="relative h-64 rounded-lg overflow-hidden" style={{ background: surfaceToken }}>
              {leftFull?.url && (
                <img src={leftFull.url} alt={items[0].name} className="absolute inset-0 w-full h-full object-contain" />
              )}
              {rightFull?.url && (
                <img
                  src={rightFull.url}
                  alt={items[1].name}
                  className="absolute inset-0 w-full h-full object-contain"
                  style={{ clipPath: `inset(0 ${100 - curtainPct}% 0 0)` }}
                />
              )}
              <div
                className="absolute top-0 bottom-0 w-0.5 pointer-events-none"
                style={{ left: `${curtainPct}%`, background: 'var(--desk-accent)' }}
              />
            </div>
            <div className="flex items-center gap-2 text-[length:var(--desk-fs-xs)]">
              <SlidersHorizontal size={13} />
              <input
                type="range"
                min={0}
                max={100}
                value={curtainPct}
                onChange={(e) => setCurtainPct(Number(e.target.value))}
                className="flex-1"
                aria-label="对比滑块"
              />
              <span className="tabular-nums">{curtainPct}%</span>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

const MobileDiffCodePane: React.FC<{
  pane: SessionPaneDetail
  onLoadDiffFile: (fileIndex: number) => Promise<void>
}> = ({ pane, onLoadDiffFile }) => {
  const codePayload = pane.payload.kind === 'code' ? pane.payload : null
  const diffPayload = pane.payload.kind === 'diff' ? pane.payload : null
  const [viewMode, setViewMode] = useState<SessionPaneDiffViewMode>(diffPayload?.viewMode ?? 'unified')
  const [fileIdx, setFileIdx] = useState(0)
  const [loadingIdx, setLoadingIdx] = useState<number | null>(null)
  const [expandedLong, setExpandedLong] = useState<Record<string, boolean>>({})

  const files: SessionPaneDiffFile[] = diffPayload?.files ?? []
  const clampedIdx = files.length === 0 ? 0 : Math.min(fileIdx, files.length - 1)
  const activeFile = files[clampedIdx]

  useEffect(() => {
    if (!diffPayload || !activeFile || activeFile.unifiedDiff || activeFile.isBinary) return
    let cancelled = false
    setLoadingIdx(clampedIdx)
    void onLoadDiffFile(clampedIdx).finally(() => {
      if (!cancelled) setLoadingIdx(null)
    })
    return () => {
      cancelled = true
    }
  }, [diffPayload, activeFile, clampedIdx, onLoadDiffFile])

  const parsedFile = useMemo<ParsedDiffFile | null>(() => {
    if (!activeFile?.unifiedDiff) return null
    return parseMultiFileUnifiedDiff(activeFile.unifiedDiff, { maxFiles: 1 }).files[0] ?? null
  }, [activeFile])

  const lineCount = useMemo(
    () => (parsedFile ? parsedFile.hunks.reduce((s, h) => s + h.lines.length + 1, 0) : 0),
    [parsedFile]
  )
  const lang = resolveLang(
    codePayload?.language ?? activeFile?.language,
    codePayload?.filePath ?? activeFile?.path
  )

  const splitRows = useMemo(
    () => (parsedFile && viewMode === 'split' ? buildSplitDiffRows(parsedFile.hunks) : []),
    [parsedFile, viewMode]
  )

  if (codePayload) {
    const lines = codePayload.code.split('\n')
    const hlStart = codePayload.highlightLines?.[0]
    const hlEnd = codePayload.highlightLines?.[1]
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div
          className="px-3 py-1.5 text-[length:var(--desk-fs-xs)] font-mono flex items-center justify-between gap-2 shrink-0"
          style={{ borderBottom: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
        >
          <span className="truncate">{codePayload.filePath || lang || 'code'}</span>
          <span className="tabular-nums shrink-0" style={{ color: 'var(--desk-text-tertiary)' }}>
            {lines.length} 行
          </span>
        </div>
        <div
          className="mobile-md flex-1 overflow-auto font-mono py-2"
          style={{ background: 'var(--desk-code-bg)', fontSize: 'var(--desk-fs-code)' }}
        >
          {lines.map((line, i) => {
            const no = i + 1
            const hi =
              typeof hlStart === 'number' &&
              typeof hlEnd === 'number' &&
              no >= Math.min(hlStart, hlEnd) &&
              no <= Math.max(hlStart, hlEnd)
            return (
              <div
                key={i}
                className="flex gap-2.5 px-2.5 min-w-max"
                style={
                  hi
                    ? { background: 'var(--desk-info-soft)', borderLeft: '2px solid var(--desk-info)' }
                    : { borderLeft: '2px solid transparent' }
                }
              >
                <span className="w-8 text-right shrink-0 tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
                  {no}
                </span>
                <span className="whitespace-pre">{lines.length <= MOBILE_MAX_RENDERED_DIFF_LINES ? highlightLine(line, lang, `mc-${i}`) : line || ' '}</span>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const renderSegments = (segs: readonly PaneDiffSegment[] | undefined, fallback: string, type: 'add' | 'remove' | 'context', k: string) => {
    if (!segs || segs.length === 0) return highlightLine(fallback, lineCount <= MOBILE_MAX_RENDERED_DIFF_LINES ? lang : null, k)
    const bg =
      type === 'add'
        ? 'color-mix(in srgb, var(--desk-success) 26%, transparent)'
        : 'color-mix(in srgb, var(--desk-danger) 26%, transparent)'
    return segs.map((s, i) =>
      s.changed ? (
        <span key={`${k}-${i}`} className="rounded-xs" style={{ background: bg }}>
          {s.text}
        </span>
      ) : (
        <React.Fragment key={`${k}-${i}`}>{s.text}</React.Fragment>
      )
    )
  }

  const renderLine = (line: PaneDiffLine, key: string) => {
    const bg =
      line.type === 'add'
        ? 'var(--desk-success-soft)'
        : line.type === 'remove'
          ? 'var(--desk-danger-soft)'
          : line.type === 'header'
            ? 'var(--desk-bg-control)'
            : undefined
    return (
      <div key={key} className="flex items-start px-2 min-w-max" style={{ background: bg }}>
        <span className="w-8 pr-1.5 text-right shrink-0 tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
          {line.oldLineNo ?? ''}
        </span>
        <span className="w-8 pr-1.5 text-right shrink-0 tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
          {line.newLineNo ?? ''}
        </span>
        <span className="w-3.5 text-center shrink-0">
          {line.type === 'add' ? '+' : line.type === 'remove' ? '-' : ' '}
        </span>
        <span className="whitespace-pre">
          {line.type === 'add' || line.type === 'remove'
            ? renderSegments(line.segments, line.content, line.type, key)
            : highlightLine(line.content, lineCount <= MOBILE_MAX_RENDERED_DIFF_LINES ? lang : null, key)}
        </span>
      </div>
    )
  }

  const renderCell = (cell: SplitDiffCell, key: string) => (
    <div
      className="flex items-start min-w-0 px-1.5 overflow-x-auto no-scrollbar"
      style={{
        background:
          cell.type === 'add'
            ? 'var(--desk-success-soft)'
            : cell.type === 'remove'
              ? 'var(--desk-danger-soft)'
              : cell.type === 'empty'
                ? 'var(--desk-bg-sunken)'
                : undefined,
      }}
    >
      <span className="w-7 pr-1 text-right shrink-0 tabular-nums" style={{ color: 'var(--desk-text-tertiary)' }}>
        {cell.lineNo ?? ''}
      </span>
      <span className="whitespace-pre">
        {cell.type === 'empty'
          ? ' '
          : cell.type === 'add' || cell.type === 'remove'
            ? renderSegments(cell.segments, cell.content, cell.type, key)
            : highlightLine(cell.content, lang, key)}
      </span>
    </div>
  )

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <div
        className="px-3 py-2 flex items-center gap-2 flex-wrap shrink-0"
        style={{ borderBottom: '1px solid var(--desk-separator)', background: 'var(--desk-bg-sunken)' }}
      >
        {files.length > 1 && (
          <select
            value={clampedIdx}
            onChange={(e) => setFileIdx(Number(e.target.value))}
            className="m-field flex-1 min-w-[140px] py-1 text-[length:var(--desk-fs-xs)] font-mono"
            aria-label="选择变更文件"
          >
            {files.map((f, i) => (
              <option key={`${f.path}-${i}`} value={i}>
                {`${f.path} (+${f.additions} -${f.deletions})`}
              </option>
            ))}
          </select>
        )}
        <div className="m-segmented inline-flex shrink-0">
          <button
            type="button"
            data-active={viewMode === 'unified' ? 'true' : 'false'}
            onClick={() => setViewMode('unified')}
            className="m-segmented-item py-1 px-2 text-[length:var(--desk-fs-xs)]"
          >
            <Rows2 size={12} />
            <span>Unified</span>
          </button>
          <button
            type="button"
            data-active={viewMode === 'split' ? 'true' : 'false'}
            onClick={() => setViewMode('split')}
            className="m-segmented-item py-1 px-2 text-[length:var(--desk-fs-xs)]"
          >
            <Columns2 size={12} />
            <span>Split</span>
          </button>
        </div>
      </div>

      <div
        className="mobile-md flex-1 overflow-auto font-mono"
        style={{ background: 'var(--desk-code-bg)', fontSize: 'var(--desk-fs-code)' }}
      >
        {!activeFile ? (
          <div className="m-empty">暂无差异内容</div>
        ) : loadingIdx === clampedIdx ? (
          <div className="m-empty">加载文件差异中…</div>
        ) : activeFile.isBinary ? (
          <div className="m-empty">二进制文件，已跳过文本差异</div>
        ) : lineCount > MOBILE_MAX_RENDERED_DIFF_LINES && !expandedLong[activeFile.path] ? (
          <div className="p-4 flex flex-col items-start gap-2">
            <span className="m-chip m-chip-warning tabular-nums">
              差异共 {lineCount} 行，默认折叠保护性能
            </span>
            <button
              type="button"
              onClick={() => setExpandedLong((prev) => ({ ...prev, [activeFile.path]: true }))}
              className="m-btn text-[length:var(--desk-fs-xs)]"
            >
              以纯文本展开
            </button>
          </div>
        ) : !parsedFile ? (
          <pre className="m-0 p-3 whitespace-pre-wrap break-words">{activeFile.unifiedDiff || '无变更行'}</pre>
        ) : viewMode === 'split' ? (
          <div className="min-w-[520px]">
            {splitRows.map((row, idx) =>
              row.kind === 'hunk-header' ? (
                <div
                  key={idx}
                  className="px-2 py-0.5 text-[length:var(--desk-fs-xs)]"
                  style={{ background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }}
                >
                  {row.header}
                </div>
              ) : (
                <div key={idx} className="grid grid-cols-2 gap-px" style={{ background: 'var(--desk-separator)' }}>
                  {renderCell(row.left, `msl-${idx}`)}
                  {renderCell(row.right, `msr-${idx}`)}
                </div>
              )
            )}
          </div>
        ) : (
          parsedFile.hunks.map((hunk, hIdx) => (
            <React.Fragment key={hIdx}>
              <div
                className="px-2 py-0.5 text-[length:var(--desk-fs-xs)]"
                style={{ background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }}
              >
                {hunk.header}
              </div>
              {hunk.lines.map((l, lIdx) => renderLine(l, `mu-${hIdx}-${lIdx}`))}
            </React.Fragment>
          ))
        )}
      </div>
    </div>
  )
}

const MobileJsonNode: React.FC<{ k: string; value: unknown; depth: number }> = ({ k, value, depth }) => {
  const isObj = value !== null && typeof value === 'object'
  const [open, setOpen] = useState(depth <= 1)
  if (!isObj) {
    return (
      <div className="font-mono py-0.5 break-all" style={{ paddingLeft: `${depth * 12}px` }}>
        <span style={{ color: 'var(--desk-text-secondary)' }}>{k}: </span>
        <span className={typeof value === 'number' ? 'tabular-nums' : ''}>
          {typeof value === 'string' ? JSON.stringify(value) : String(value)}
        </span>
      </div>
    )
  }
  const entries = Array.isArray(value)
    ? value.map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>)
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-1 py-0.5 font-mono cursor-pointer"
        style={{ paddingLeft: `${depth * 12}px` }}
      >
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        <span>{k}</span>
        <span className="tabular-nums text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-tertiary)' }}>
          {Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}
        </span>
      </button>
      {open && entries.map(([ek, ev]) => <MobileJsonNode key={ek} k={ek} value={ev} depth={depth + 1} />)}
    </div>
  )
}

const MobileStructuredPane: React.FC<{ pane: SessionPaneDetail }> = ({ pane }) => {
  const [level, setLevel] = useState<'all' | 'debug' | 'info' | 'warn' | 'error'>('all')
  const format = pane.payload.kind === 'structured' ? pane.payload.format : 'json'
  const data = pane.payload.kind === 'structured' ? pane.payload.data : null

  if (format === 'table' && data && typeof data === 'object' && !Array.isArray(data)) {
    const rec = data as { columns?: unknown[]; rows?: Array<Record<string, unknown>> }
    const cols = (Array.isArray(rec.columns) ? rec.columns : []).map((c, i) =>
      typeof c === 'string'
        ? { key: c, label: c }
        : c && typeof c === 'object' && 'key' in c
          ? { key: String((c as { key: unknown }).key), label: String((c as { label?: unknown; key: unknown }).label ?? (c as { key: unknown }).key) }
          : { key: String(i), label: String(i) }
    )
    const rows = Array.isArray(rec.rows) ? rec.rows : []
    return (
      <div className="flex-1 overflow-auto p-3">
        <div className="m-card overflow-x-auto">
          <table className="w-full border-collapse text-[length:var(--desk-fs-xs)]">
            <thead style={{ background: 'var(--desk-bg-control)' }}>
              <tr>
                {cols.map((c) => (
                  <th key={c.key} className="px-2.5 py-2 text-left whitespace-nowrap font-semibold">
                    {c.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, idx) => (
                <tr key={idx} style={{ borderTop: '1px solid var(--desk-separator)' }}>
                  {cols.map((c) => (
                    <td
                      key={c.key}
                      className={`px-2.5 py-1.5 whitespace-nowrap ${typeof r[c.key] === 'number' ? 'tabular-nums font-mono text-right' : ''}`}
                    >
                      {r[c.key] == null ? '' : typeof r[c.key] === 'object' ? JSON.stringify(r[c.key]) : String(r[c.key])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    )
  }

  if (format === 'log') {
    const list = Array.isArray(data)
      ? data
      : data && typeof data === 'object' && Array.isArray((data as { entries?: unknown[] }).entries)
        ? (data as { entries: unknown[] }).entries
        : []
    const entries = list.map((it) =>
      typeof it === 'string'
        ? { level: 'info', message: it }
        : it && typeof it === 'object'
          ? {
              ts: (it as { ts?: unknown }).ts,
              level: String((it as { level?: unknown }).level ?? 'info').toLowerCase(),
              message: String((it as { message?: unknown }).message ?? JSON.stringify(it)),
            }
          : { level: 'info', message: String(it) }
    )
    const filtered = entries.filter((e) => level === 'all' || e.level === level)
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <div className="px-3 py-2 shrink-0 flex gap-1 overflow-x-auto no-scrollbar" style={{ borderBottom: '1px solid var(--desk-separator)' }}>
          {(['all', 'debug', 'info', 'warn', 'error'] as const).map((lvl) => (
            <button
              key={lvl}
              type="button"
              onClick={() => setLevel(lvl)}
              className={`m-chip uppercase cursor-pointer ${level === lvl ? 'm-chip-accent' : ''}`}
            >
              {lvl}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-auto p-3 font-mono text-[length:var(--desk-fs-code)] flex flex-col gap-1">
          {filtered.map((e, i) => (
            <div key={i} className="flex items-start gap-2">
              <span
                className={`m-chip uppercase shrink-0 ${
                  e.level === 'error'
                    ? 'm-chip-danger'
                    : e.level === 'warn'
                      ? 'm-chip-warning'
                      : e.level === 'info'
                        ? 'm-chip-running'
                        : ''
                }`}
              >
                {e.level}
              </span>
              <span className="whitespace-pre-wrap break-words flex-1 min-w-0">{e.message}</span>
            </div>
          ))}
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 overflow-auto p-3 text-[length:var(--desk-fs-code)]">
      <MobileJsonNode k="root" value={data} depth={0} />
    </div>
  )
}

export interface MobilePaneDrawerProps {
  open: boolean
  sessionId: string
  panes: SessionPaneSummary[]
  recentlyClosed: SessionPaneClosedSummary[]
  activePaneId: string | null
  unreadByPaneId: Readonly<Record<string, boolean>>
  invoke: <T = unknown>(method: string, params?: unknown) => Promise<T>
  onSelectPane: (paneId: string) => void
  onClosePane: (paneId: string) => void
  onRestorePane: (paneId?: string) => void
  onClose: () => void
  imagePreviewOpen?: boolean
  onImagePreviewOpenChange?: (open: boolean) => void
  onSubscribePaneEvent?: (listener: (ev: AgentPaneEvent, seq: number) => void) => () => void
}

export const MobilePaneDrawer: React.FC<MobilePaneDrawerProps> = ({
  open,
  sessionId,
  panes,
  recentlyClosed,
  activePaneId,
  unreadByPaneId,
  invoke,
  onSelectPane,
  onClosePane,
  onRestorePane,
  onClose,
  imagePreviewOpen,
  onImagePreviewOpenChange,
  onSubscribePaneEvent,
}) => {
  const [detailsByScoped, setDetailsByScoped] = useState<Record<string, SessionPaneDetail>>({})
  const [refreshing, setRefreshing] = useState(false)
  const [localPreview, setLocalPreview] = useState<{ url: string; name: string; width?: number; height?: number } | null>(null)
  const activeKeyRef = useRef<string>('')
  const openRef = useRef<boolean>(open)
  openRef.current = open
  const sessionIdRef = useRef<string>(sessionId)
  sessionIdRef.current = sessionId
  const latestSummaryRevRef = useRef<Map<string, number>>(new Map())
  const invokeRef = useRef(invoke)
  invokeRef.current = invoke

  for (const p of panes) {
    const k = `${sessionId}\0${p.id}`
    const cur = latestSummaryRevRef.current.get(k) ?? -1
    if (p.revision > cur) latestSummaryRevRef.current.set(k, p.revision)
  }

  const activeSummary = panes.find((p) => p.id === activePaneId) ?? panes[0] ?? null
  const activeKey = activeSummary ? `${sessionId}\0${activeSummary.id}` : ''
  activeKeyRef.current = activeKey
  const activeDetail = activeKey ? detailsByScoped[activeKey] : undefined

  const dedupedFetcherRef = useRef<((sid: string, pid: string) => Promise<void>) | null>(null)
  if (!dedupedFetcherRef.current) {
    dedupedFetcherRef.current = createDedupedPaneDetailFetcher({
      fetchPane: (sid, pid) =>
        invokeRef.current<SessionPaneDetail | null>('agent.getSessionPane', {
          sessionId: sid,
          paneId: pid,
        }),
      onDetail: (key, res) => {
        setDetailsByScoped((prev) => {
          const next = mergeMonotonicPaneDetail(prev[key], res)
          if (next === prev[key]) return prev
          return { ...prev, [key]: next }
        })
      },
      shouldRetry: (key, fetchedRevision) => {
        if (!openRef.current || activeKeyRef.current !== key) return false
        if (!key.startsWith(`${sessionIdRef.current}\0`)) return false
        return (latestSummaryRevRef.current.get(key) ?? -1) > fetchedRevision
      },
    })
  }

  const fetchDetail = useCallback(
    (pid: string) => dedupedFetcherRef.current!(sessionId, pid),
    [sessionId]
  )

  useEffect(() => {
    if (!onSubscribePaneEvent) return
    return onSubscribePaneEvent((ev) => {
      if (!ev || ev.sessionId !== sessionId || ev.type !== 'pane-updated') return
      const key = `${ev.sessionId}\0${ev.pane.id}`
      const prevRev = latestSummaryRevRef.current.get(key) ?? -1
      if (ev.pane.revision > prevRev) latestSummaryRevRef.current.set(key, ev.pane.revision)
      if (!ev.appendDelta) return
      const delta = ev.appendDelta
      setDetailsByScoped((prev) => {
        const cur = prev[key]
        if (!cur) return prev
        const patched = applyMobileAppendDeltaInPlace(cur, delta, ev.pane)
        if (!patched) return prev
        return { ...prev, [key]: patched }
      })
    })
  }, [onSubscribePaneEvent, sessionId])

  useEffect(() => {
    if (!open || !activeSummary) return
    if (!activeDetail || activeDetail.revision < activeSummary.revision) {
      void fetchDetail(activeSummary.id)
    }
  }, [open, activeSummary, activeDetail, fetchDetail])

  // Synchronize drawer close or external system-back close of image preview
  useEffect(() => {
    if ((!open || imagePreviewOpen === false) && localPreview !== null) {
      setLocalPreview(null)
    }
  }, [open, imagePreviewOpen, localPreview])

  const openPreview = useCallback(
    (img: { url: string; name: string; width?: number; height?: number }) => {
      setLocalPreview(img)
      onImagePreviewOpenChange?.(true)
    },
    [onImagePreviewOpenChange]
  )

  const closePreview = useCallback(() => {
    setLocalPreview(null)
    onImagePreviewOpenChange?.(false)
  }, [onImagePreviewOpenChange])

  const handleLoadDiffFile = useCallback(
    async (fileIndex: number) => {
      if (!activeSummary) return
      const sliced = await invoke<SessionPaneDetail | null>('agent.getSessionPane', {
        sessionId,
        paneId: activeSummary.id,
        fileIndex,
      })
      if (!sliced || sliced.payload.kind !== 'diff') return
      const loaded = sliced.payload.files[fileIndex]
      if (!loaded) return
      const key = `${sessionId}\0${activeSummary.id}`
      setDetailsByScoped((prev) => {
        const cur = prev[key]
        if (!cur || cur.payload.kind !== 'diff') {
          const next = mergeMonotonicPaneDetail(cur, sliced)
          return next === cur ? prev : { ...prev, [key]: next }
        }
        if (cur.revision > sliced.revision) return prev
        return {
          ...prev,
          [key]: {
            ...cur,
            payload: {
              ...cur.payload,
              files: cur.payload.files.map((f, i) => (i === fileIndex ? loaded : f)),
            },
          },
        }
      })
    },
    [invoke, sessionId, activeSummary]
  )

  const handleRefresh = async () => {
    if (!activeSummary) return
    setRefreshing(true)
    try {
      const detail = await invoke<SessionPaneDetail | null>('agent.refreshSessionPane', {
        sessionId,
        paneId: activeSummary.id,
      })
      if (detail && detail.sessionId === sessionId) {
        const key = `${sessionId}\0${activeSummary.id}`
        setDetailsByScoped((prev) => {
          const next = mergeMonotonicPaneDetail(prev[key], detail)
          return next === prev[key] ? prev : { ...prev, [key]: next }
        })
      }
    } catch {
      // ignore
    } finally {
      setRefreshing(false)
    }
  }

  if (!open) return null

  const isUntrusted = activeSummary?.trustLevel === 'untrusted-trigger'
  const canRefresh =
    !isUntrusted &&
    (activeDetail?.payload.kind === 'diff' && activeDetail.payload.source === 'git' ||
      activeDetail?.payload.kind === 'code' && Boolean(activeDetail.payload.filePath) ||
      activeDetail?.payload.kind === 'image' && activeDetail.payload.items.some((i) => i.source === 'workspace-file'))

  return (
    <div
      data-mobile-pane-drawer="true"
      className="fixed inset-0 z-40 flex flex-col justify-end"
      style={{ background: 'var(--desk-scrim)' }}
      onClick={onClose}
    >
      <div
        className="m-drawer w-full h-[92dvh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 抽屉头部 */}
        <div
          className="px-3 py-2.5 flex items-center justify-between gap-2 shrink-0"
          style={{ borderBottom: '1px solid var(--desk-separator)', background: 'var(--desk-bg-surface)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-semibold text-[length:var(--desk-fs-md)]">动态分栏</span>
            <span className="m-chip tabular-nums">{panes.length}</span>
            {isUntrusted && (
              <span className="m-chip m-chip-warning inline-flex items-center gap-1">
                <AlertTriangle size={11} />
                外部触发源
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {canRefresh && (
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
                className="m-icon-btn w-8 h-8"
                aria-label="刷新分栏"
              >
                <RefreshCw size={15} className={refreshing ? 'animate-spin' : ''} />
              </button>
            )}
            {recentlyClosed.length > 0 && (
              <button
                type="button"
                onClick={() => onRestorePane(recentlyClosed[0].id)}
                className="m-btn m-btn-ghost py-1 px-2 text-[length:var(--desk-fs-xs)] h-8"
                aria-label="恢复最近关闭"
              >
                <RotateCcw size={13} />
                <span>恢复</span>
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="m-icon-btn w-8 h-8"
              aria-label="关闭抽屉"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* 横向分栏胶囊条 */}
        {panes.length > 0 && (
          <div
            className="px-3 py-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0"
            style={{ background: 'var(--desk-bg-sunken)', borderBottom: '1px solid var(--desk-separator)' }}
          >
            {panes.map((p) => {
              const active = activeSummary?.id === p.id
              const untrusted = p.trustLevel === 'untrusted-trigger'
              return (
                <div
                  key={p.id}
                  onClick={() => onSelectPane(p.id)}
                  className="h-8 max-w-[200px] shrink-0 flex items-center gap-1.5 px-2.5 rounded-full text-[length:var(--desk-fs-xs)] cursor-pointer"
                  style={{
                    background: active ? 'var(--desk-bg-surface)' : 'var(--desk-bg-control)',
                    border: active ? '1px solid var(--desk-border-strong)' : '1px solid transparent',
                    color: active ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                  }}
                >
                  {renderKindIcon(p.kind, 12)}
                  <span className="truncate">{p.title}</span>
                  {(Boolean(unreadByPaneId[p.id]) || p.status === 'streaming') && (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ background: untrusted ? 'var(--desk-warning)' : 'var(--desk-info)' }}
                    />
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      onClosePane(p.id)
                    }}
                    aria-label={`关闭 ${p.title}`}
                    className="w-4 h-4 flex items-center justify-center opacity-70"
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {/* 主内容区 */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden" style={{ background: 'var(--desk-bg-surface)' }}>
          {!activeSummary ? (
            <div className="m-empty flex-1">当前会话暂无打开的动态分栏</div>
          ) : !activeDetail ? (
            <div className="m-empty flex-1">正在加载分栏内容…</div>
          ) : activeDetail.payload.kind === 'markdown' ? (
            <div className="flex-1 min-h-0 overflow-auto p-3">
              <MobileMarkdown
                content={activeDetail.payload.content}
                urlTransform={
                  activeDetail.trustLevel === 'untrusted-trigger'
                    ? buildMobileUntrustedUrlTransform()
                    : undefined
                }
              />
            </div>
          ) : activeDetail.payload.kind === 'image' ? (
            <MobileImagePane
              key={`${activeDetail.sessionId}:${activeDetail.id}`}
              pane={activeDetail}
              invoke={invoke}
              onOpenPreview={openPreview}
            />
          ) : activeDetail.payload.kind === 'diff' || activeDetail.payload.kind === 'code' ? (
            <MobileDiffCodePane
              key={`${activeDetail.sessionId}:${activeDetail.id}`}
              pane={activeDetail}
              onLoadDiffFile={handleLoadDiffFile}
            />
          ) : (
            <MobileStructuredPane
              key={`${activeDetail.sessionId}:${activeDetail.id}`}
              pane={activeDetail}
            />
          )}
        </div>
      </div>

      {/* 全屏图片预览（接入 resolveMobileBackAction 返回栈） */}
      {localPreview && (
        <div
          data-mobile-pane-image-preview="true"
          className="fixed inset-0 z-50 flex flex-col items-center justify-center p-4"
          style={{ background: 'var(--desk-scrim)' }}
          onClick={(e) => {
            e.stopPropagation()
            closePreview()
          }}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation()
              closePreview()
            }}
            aria-label="退出全屏预览"
            className="absolute top-4 right-4 m-icon-btn w-9 h-9 rounded-full m-popover"
          >
            <X size={18} />
          </button>
          <img
            src={localPreview.url}
            alt={localPreview.name}
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[82vh] object-contain rounded-lg"
          />
          <div className="mt-2 m-chip m-popover">{localPreview.name}</div>
        </div>
      )}
    </div>
  )
}
