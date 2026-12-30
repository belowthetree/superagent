import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AppWindow,
  ChevronLeft,
  ChevronRight,
  Minimize2,
  Search,
  Terminal,
  X,
} from 'lucide-react'
import {
  formatDisplayBadge,
  type DisplayMetrics,
  type LayoutMode,
  type OsAppInfo,
  type OsWindowInfo,
} from '@superagent/shared'
import { motionClass } from '../motion'
import { useI18n } from '../i18n'
import {
  LAUNCHPAD_APPS_PER_PAGE,
  getLaunchpadPageItemCount,
  resolveLaunchpadColsFromWidth,
  stepLaunchpadGridNavigation,
  type LaunchpadNavDirection,
} from './navigation'

export * from './navigation'

export interface LaunchpadPanelProps {
  apps: OsAppInfo[]
  windows: OsWindowInfo[]
  displays?: DisplayMetrics[]
  layoutMode?: LayoutMode
  exiting?: boolean
  onClose: () => void
  onLaunchApp: (target: string) => void
  onActivateWindow: (hwnd: string, wasMinimized: boolean) => void
  onCloseWindow: (hwnd: string) => void
  onResolveAppIcons?: (targets: string[]) => Promise<Record<string, string>>
}

const ICON_CHUNK_SIZE = 7
const WHEEL_COOLDOWN_MS = 220

const SQUIRCLE_GRADIENTS = [
  'linear-gradient(145deg, #0a84ff, #5e5ce6)',
  'linear-gradient(145deg, #30d158, #00c7be)',
  'linear-gradient(145deg, #ff9f0a, #ff375f)',
  'linear-gradient(145deg, #bf5af2, #5e5ce6)',
  'linear-gradient(145deg, #64d2ff, #0a84ff)',
  'linear-gradient(145deg, #ff453a, #ff9f0a)',
]

function pickGradient(seed: string): string {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0
  }
  return SQUIRCLE_GRADIENTS[Math.abs(hash) % SQUIRCLE_GRADIENTS.length]
}

/**
 * 由轻按 Win 键触发的 macOS Launchpad 风格全屏应用网格，
 * 底部搭配悬浮窗口 Dock 栏，展示所有已打开窗口（包括已最小化的窗口）。
 * 在平铺模式下点击最小化窗口会将其还原并加入 Dwindle 平铺。
 */
export const LaunchpadPanel: React.FC<LaunchpadPanelProps> = ({
  apps,
  windows,
  displays = [],
  layoutMode,
  exiting = false,
  onClose,
  onLaunchApp,
  onActivateWindow,
  onCloseWindow,
  onResolveAppIcons,
}) => {
  const { l, locale } = useI18n()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [resolvedIcons, setResolvedIcons] = useState<Record<string, string>>({})
  const [hoveredWinHwnd, setHoveredWinHwnd] = useState<string | null>(null)
  const requestedIconsRef = useRef<Set<string>>(new Set())
  const searchRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const resolveIconsRef = useRef(onResolveAppIcons)
  const resolvedIconsRef = useRef(resolvedIcons)
  const exitingRef = useRef(exiting)
  const mountedRef = useRef(true)
  const lastWheelAtRef = useRef(0)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)

  resolveIconsRef.current = onResolveAppIcons
  resolvedIconsRef.current = resolvedIcons
  exitingRef.current = exiting

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      if (!exitingRef.current) {
        searchRef.current?.focus()
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [])

  const collator = useMemo(() => new Intl.Collator(locale), [locale])

  const indexedApps = useMemo(() => {
    const sorted = [...apps].sort((a, b) => collator.compare(a.name, b.name))
    return sorted.map((app) => ({
      app,
      lowerName: app.name.toLowerCase(),
      lowerPath: app.path.toLowerCase(),
    }))
  }, [apps, collator])

  const filteredApps = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return indexedApps.map((item) => item.app)
    const out: OsAppInfo[] = []
    for (const item of indexedApps) {
      if (item.lowerName.includes(q) || item.lowerPath.includes(q)) {
        out.push(item.app)
      }
    }
    return out
  }, [indexedApps, query])

  const pageCount = Math.max(1, Math.ceil(filteredApps.length / LAUNCHPAD_APPS_PER_PAGE))
  const safePage = Math.min(page, pageCount - 1)
  const pageApps = useMemo(() => {
    const start = safePage * LAUNCHPAD_APPS_PER_PAGE
    return filteredApps.slice(start, start + LAUNCHPAD_APPS_PER_PAGE)
  }, [filteredApps, safePage])
  const safeSelectedIndex =
    pageApps.length > 0 ? Math.min(selectedIndex, pageApps.length - 1) : 0

  useEffect(() => {
    setPage(0)
    setSelectedIndex(0)
  }, [query])

  useEffect(() => {
    if (pageApps.length > 0 && selectedIndex >= pageApps.length) {
      setSelectedIndex(pageApps.length - 1)
    }
  }, [pageApps.length, selectedIndex])

  // 分块按需加载当前页可见应用图标，切页时取消未开始的批次且避免依赖回调引用抖动
  useEffect(() => {
    const resolveFn = resolveIconsRef.current
    if (!resolveFn || pageApps.length === 0) return
    const missing: string[] = []
    for (const app of pageApps) {
      if (
        app.icon ||
        resolvedIconsRef.current[app.path] ||
        requestedIconsRef.current.has(app.path)
      ) {
        continue
      }
      missing.push(app.path)
    }
    if (missing.length === 0) return
    let cancelled = false
    void (async () => {
      for (let i = 0; i < missing.length; i += ICON_CHUNK_SIZE) {
        if (cancelled || !mountedRef.current) break
        const fn = resolveIconsRef.current
        if (!fn) break
        const chunk = missing.slice(i, i + ICON_CHUNK_SIZE).filter(
          (p) => !resolvedIconsRef.current[p] && !requestedIconsRef.current.has(p)
        )
        if (chunk.length === 0) continue
        for (const p of chunk) requestedIconsRef.current.add(p)
        try {
          const map = await fn(chunk)
          if (mountedRef.current && map && Object.keys(map).length > 0) {
            setResolvedIcons((prev) => ({ ...prev, ...map }))
          }
        } catch {
          for (const p of chunk) requestedIconsRef.current.delete(p)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [pageApps])

  const openWindows = useMemo(
    () => windows.filter((w) => !w.isSuperagent),
    [windows]
  )
  const visibleWindows = useMemo(
    () => openWindows.filter((w) => !w.isMinimized),
    [openWindows]
  )
  const minimizedWindows = useMemo(
    () => openWindows.filter((w) => Boolean(w.isMinimized)),
    [openWindows]
  )

  const getGridCols = (): number => {
    const el = gridRef.current
    if (el) {
      const cols = window
        .getComputedStyle(el)
        .gridTemplateColumns.trim()
        .split(/\s+/)
        .filter(Boolean).length
      if (cols > 0) return cols
    }
    return resolveLaunchpadColsFromWidth(window.innerWidth)
  }

  const jumpToPage = (targetPage: number, preserveSelected = true) => {
    const clampedPage = Math.max(0, Math.min(pageCount - 1, targetPage))
    const targetCount = getLaunchpadPageItemCount(
      filteredApps.length,
      clampedPage,
      LAUNCHPAD_APPS_PER_PAGE
    )
    setPage(clampedPage)
    setSelectedIndex(
      targetCount <= 0 ? 0 : preserveSelected ? Math.min(safeSelectedIndex, targetCount - 1) : 0
    )
  }

  useEffect(() => {
    if (exiting) return
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
        return
      }
      if (
        e.key === 'ArrowRight' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp'
      ) {
        if (filteredApps.length === 0) return
        e.preventDefault()
        const next = stepLaunchpadGridNavigation({
          page: safePage,
          pageCount,
          selectedIndex: safeSelectedIndex,
          totalItems: filteredApps.length,
          cols: getGridCols(),
          appsPerPage: LAUNCHPAD_APPS_PER_PAGE,
          direction: e.key as LaunchpadNavDirection,
        })
        setPage(next.page)
        setSelectedIndex(next.selectedIndex)
        return
      }
      if (e.key === 'PageDown' || e.key === 'PageUp') {
        if (pageCount <= 1) return
        e.preventDefault()
        const nextPage =
          e.key === 'PageDown'
            ? Math.min(pageCount - 1, safePage + 1)
            : Math.max(0, safePage - 1)
        const targetCount = getLaunchpadPageItemCount(
          filteredApps.length,
          nextPage,
          LAUNCHPAD_APPS_PER_PAGE
        )
        setPage(nextPage)
        setSelectedIndex(targetCount > 0 ? Math.min(safeSelectedIndex, targetCount - 1) : 0)
        return
      }
      if (e.key === 'Enter') {
        if (document.activeElement instanceof HTMLButtonElement) return
        const target = pageApps[safeSelectedIndex]
        if (!target) return
        e.preventDefault()
        onLaunchApp(target.path)
        onClose()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [exiting, filteredApps.length, pageApps, pageCount, safePage, safeSelectedIndex, onClose, onLaunchApp])

  const handleWheel = (e: React.WheelEvent) => {
    if (pageCount <= 1) return
    if (Math.abs(e.deltaY) < 20 && Math.abs(e.deltaX) < 20) return
    const now = Date.now()
    if (now - lastWheelAtRef.current < WHEEL_COOLDOWN_MS) return
    lastWheelAtRef.current = now
    const forward = e.deltaY > 0 || e.deltaX > 0
    jumpToPage(forward ? safePage + 1 : safePage - 1, false)
  }

  const renderDockItem = (win: OsWindowInfo) => {
    const isHovered = hoveredWinHwnd === win.hwnd
    const displayBadge = formatDisplayBadge(win.displayId, displays)
    const hint = win.isMinimized
      ? layoutMode === 'tiling'
        ? l('已最小化 · 点击还原并加入平铺', 'Minimized · Click to restore into tiling')
        : l('已最小化 · 点击还原', 'Minimized · Click to restore')
      : win.isForeground
        ? l('当前焦点窗口', 'Focused window')
        : l('点击切换焦点', 'Click to focus')

    return (
      <div
        key={win.hwnd}
        className="relative flex flex-col items-center group"
        onMouseEnter={() => setHoveredWinHwnd(win.hwnd)}
        onMouseLeave={() => setHoveredWinHwnd((cur) => (cur === win.hwnd ? null : cur))}
      >
        {isHovered && (
          <div
            className="absolute bottom-[calc(100%+12px)] px-2.5 py-1.5 rounded-lg text-[11px] whitespace-nowrap pointer-events-none flex flex-col items-center gap-0.5 z-20"
            style={{
              background: 'var(--desk-bg-surface-strong)',
              border: '1px solid var(--desk-border)',
              boxShadow: 'var(--desk-shadow)',
              color: 'var(--desk-text-primary)',
            }}
          >
            <div className="font-medium max-w-[240px] truncate flex items-center gap-1.5">
              <span>{win.title || win.processName || l('未命名窗口', 'Untitled window')}</span>
              {displayBadge && <span className="desk-chip">{displayBadge}</span>}
            </div>
            <div className="text-[10px]" style={{ color: win.isMinimized ? 'var(--desk-warning)' : 'var(--desk-text-secondary)' }}>
              {win.processName ? `${win.processName} · ` : ''}
              {hint}
            </div>
          </div>
        )}

        <button
          onClick={() => onCloseWindow(win.hwnd)}
          title={l('关闭窗口', 'Close window')}
          aria-label={l('关闭 {title}', 'Close {title}', { title: win.title })}
          className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full hidden group-hover:flex items-center justify-center z-10 cursor-pointer"
          style={{
            background: 'var(--desk-danger)',
            color: '#fff',
            boxShadow: '0 2px 6px rgba(0,0,0,0.35)',
          }}
        >
          <X size={10} />
        </button>

        <button
          onClick={() => {
            onActivateWindow(win.hwnd, Boolean(win.isMinimized))
            onClose()
          }}
          className="relative w-12 h-12 rounded-[14px] flex items-center justify-center cursor-pointer transition-transform duration-150"
          style={{
            transform: isHovered ? 'translateY(-8px) scale(1.16)' : 'translateY(0) scale(1)',
            background: 'var(--desk-bg-control)',
            border: win.isForeground
              ? '1.5px solid var(--desk-accent)'
              : '1px solid var(--desk-border)',
            opacity: win.isMinimized ? 0.78 : 1,
            boxShadow: isHovered
              ? '0 8px 20px rgba(15, 23, 42, 0.14)'
              : '0 2px 6px rgba(15, 23, 42, 0.06)',
          }}
        >
          {win.iconDataUrl ? (
            <img
              src={win.iconDataUrl}
              alt=""
              className="w-8 h-8 object-contain"
              style={win.isMinimized ? { filter: 'grayscale(0.3)' } : undefined}
              draggable={false}
            />
          ) : (
            <AppWindow size={22} style={{ color: 'var(--desk-text-primary)' }} />
          )}
          {win.isMinimized && (
            <span
              className="absolute -bottom-0.5 -right-0.5 w-4 h-4 rounded-full flex items-center justify-center"
              style={{
                background: 'var(--desk-warning)',
                color: '#111',
                boxShadow: '0 1px 4px rgba(0,0,0,0.4)',
              }}
              title={l('已最小化', 'Minimized')}
            >
              <Minimize2 size={9} />
            </span>
          )}
        </button>

        <span
          className="mt-1 rounded-full transition-all"
          style={{
            width: win.isForeground ? 14 : 4,
            height: 4,
            background: win.isForeground
              ? 'var(--desk-accent)'
              : win.isMinimized
                ? 'var(--desk-warning)'
                : 'var(--desk-text-secondary)',
          }}
        />
      </div>
    )
  }

  return (
    <div
      className={`fixed inset-0 flex flex-col items-center justify-between pt-14 pb-6 px-6 select-none ${motionClass(exiting, 'fade')}`}
      style={{
        background: 'var(--desk-scrim)',
        pointerEvents: exiting ? 'none' : undefined,
      }}
      onWheel={handleWheel}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      tabIndex={-1}
    >
      {/* 居中扁平白色卡片：承载搜索栏、分页应用网格与页码指示器 */}
      <div
        className={`w-full max-w-[960px] flex-1 max-h-[calc(100vh-170px)] flex flex-col items-center justify-between px-6 py-5 rounded-[20px] desk-material-strong ${motionClass(exiting, 'pop')}`}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) e.stopPropagation()
        }}
      >
        {/* 顶部居中搜索胶囊 */}
        <div
          className="w-full max-w-[320px] flex items-center gap-2 px-3.5 h-9 rounded-full shrink-0"
          style={{
            background: 'var(--desk-bg-control)',
            border: '1px solid var(--desk-border)',
          }}
        >
          <Search size={14} style={{ color: 'var(--desk-text-secondary)' }} className="shrink-0" />
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={l('搜索已安装应用...', 'Search installed apps...')}
            className="flex-1 bg-transparent outline-none text-[13px]"
            style={{ color: 'var(--desk-text-primary)' }}
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              className="w-4 h-4 rounded-full flex items-center justify-center opacity-75 hover:opacity-100 cursor-pointer"
              style={{ background: 'var(--desk-bg-active)', color: 'var(--desk-text-primary)' }}
              aria-label={l('清除搜索', 'Clear search')}
            >
              <X size={10} />
            </button>
          )}
        </div>

        {/* 中央分页 Launchpad 应用网格 */}
        <div className="relative flex-1 w-full flex flex-col items-center justify-center my-4 min-h-0">
          {pageCount > 1 && (
            <>
              <button
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => jumpToPage(safePage - 1)}
                disabled={safePage === 0}
                aria-label={l('上一页', 'Previous page')}
                className="absolute left-0 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center cursor-pointer disabled:opacity-25"
                style={{
                  background: 'var(--desk-bg-control)',
                  border: '1px solid var(--desk-border)',
                  color: 'var(--desk-text-primary)',
                }}
              >
                <ChevronLeft size={18} />
              </button>
              <button
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => jumpToPage(safePage + 1)}
                disabled={safePage >= pageCount - 1}
                aria-label={l('下一页', 'Next page')}
                className="absolute right-0 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center cursor-pointer disabled:opacity-25"
                style={{
                  background: 'var(--desk-bg-control)',
                  border: '1px solid var(--desk-border)',
                  color: 'var(--desk-text-primary)',
                }}
              >
                <ChevronRight size={18} />
              </button>
            </>
          )}

          {pageApps.length === 0 ? (
            <div className="text-sm" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('未找到匹配应用', 'No matching apps')}
            </div>
          ) : (
            <div
              ref={gridRef}
              className="w-full px-12 grid grid-cols-4 sm:grid-cols-5 md:grid-cols-7 gap-x-4 gap-y-6 justify-items-center"
            >
              {pageApps.map((app, idx) => {
                const iconUrl = app.icon || resolvedIcons[app.path]
                const selected = idx === safeSelectedIndex
                return (
                  <button
                    key={app.id}
                    onMouseMove={(e) => {
                      const prev = lastPointerRef.current
                      if (prev && prev.x === e.clientX && prev.y === e.clientY) return
                      lastPointerRef.current = { x: e.clientX, y: e.clientY }
                      setSelectedIndex(idx)
                    }}
                    onClick={() => {
                      onLaunchApp(app.path)
                      onClose()
                    }}
                    className="group w-[112px] flex flex-col items-center gap-2 py-2 px-1 rounded-2xl cursor-pointer transition-transform duration-150"
                    style={{
                      background: selected ? 'var(--desk-bg-hover)' : 'transparent',
                      transform: selected ? 'scale(1.04)' : 'scale(1)',
                    }}
                    title={app.path}
                  >
                    <div
                      className="w-16 h-16 rounded-[18px] flex items-center justify-center overflow-hidden transition-transform duration-150 group-hover:scale-105"
                      style={
                        iconUrl
                          ? {
                              background: 'var(--desk-bg-surface)',
                              border: '1px solid var(--desk-border)',
                              boxShadow: '0 4px 12px rgba(15, 23, 42, 0.08)',
                            }
                          : {
                              background: pickGradient(app.name),
                              boxShadow: '0 4px 12px rgba(15, 23, 42, 0.14)',
                            }
                      }
                    >
                      {iconUrl ? (
                        <img src={iconUrl} alt="" className="w-12 h-12 object-contain" draggable={false} />
                      ) : (
                        <Terminal size={26} color="#fff" />
                      )}
                    </div>
                    <span
                      className="text-[12px] font-medium text-center leading-tight line-clamp-2 max-w-[104px]"
                      style={{ color: 'var(--desk-text-primary)' }}
                    >
                      {app.name}
                    </span>
                  </button>
                )
              })}
            </div>
          )}

          {pageCount > 1 && (
            <div className="flex items-center gap-2 mt-6">
              {Array.from({ length: pageCount }).map((_, idx) => (
                <button
                  key={idx}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => jumpToPage(idx, false)}
                  aria-label={l('第 {page} 页', 'Page {page}', { page: idx + 1 })}
                  className="w-2 h-2 rounded-full cursor-pointer transition-all"
                  style={{
                    background: idx === safePage ? 'var(--desk-accent)' : 'var(--desk-separator)',
                    transform: idx === safePage ? 'scale(1.25)' : 'scale(1)',
                  }}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 底部扁平白色悬浮窗口 Dock（包含最小化在内的所有已打开窗口） */}
      <div className="flex flex-col items-center gap-1.5 max-w-full mt-3">
        <div
          className={`flex items-end gap-2.5 px-4 pt-2.5 pb-2 rounded-[22px] max-w-[92vw] overflow-x-auto desk-material-strong ${motionClass(exiting, 'pop')}`}
        >
          {openWindows.length === 0 ? (
            <div className="px-4 py-2.5 text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('当前没有打开的窗口', 'No open windows')}
            </div>
          ) : (
            <>
              {visibleWindows.map(renderDockItem)}
              {visibleWindows.length > 0 && minimizedWindows.length > 0 && (
                <div
                  className="w-px h-9 self-center mx-1 shrink-0"
                  style={{ background: 'var(--desk-separator)' }}
                  title={l('最小化窗口', 'Minimized windows')}
                />
              )}
              {minimizedWindows.map(renderDockItem)}
            </>
          )}
        </div>
        <div
          className="text-[10.5px] px-2.5 py-0.5 rounded-full"
          style={{
            background: 'var(--desk-bg-surface-strong)',
            color: 'var(--desk-text-secondary)',
            border: '1px solid var(--desk-border)',
            boxShadow: '0 2px 8px rgba(15, 23, 42, 0.06)',
          }}
        >
          {l(
            'Win 打开/收起 · Alt+空格 搜索 · 点击 Dock 图标切换窗口',
            'Win Toggle · Alt+Space Search · Click Dock icon to switch'
          )}
          {layoutMode === 'tiling'
            ? l('（最小化窗口将还原并加入平铺）', ' (minimized windows restore into tiling)')
            : ''}
        </div>
      </div>
    </div>
  )
}
