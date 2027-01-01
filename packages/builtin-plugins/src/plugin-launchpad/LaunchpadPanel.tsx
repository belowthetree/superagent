import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Search,
  Terminal,
  X,
} from 'lucide-react'
import {
  fuzzyMatchScore,
  type DeckState,
  type DisplayMetrics,
  type LayoutMode,
  type OsAppInfo,
  type OsWindowInfo,
} from '@superagent/shared'
import { motionClass } from '../motion'
import { useI18n } from '../i18n'
import { DeckDockBar, type VoiceDockControlProps } from '../plugin-deck-hud/DeckHudOverlay'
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
  deckState?: DeckState | null
  onClose: () => void
  onLaunchApp: (target: string) => void
  onActivateWindow: (hwnd: string, wasMinimized: boolean) => void
  onCloseWindow: (hwnd: string) => void
  onResolveAppIcons?: (targets: string[]) => Promise<Record<string, string>>
  onFocusHome?: () => void
  onNavigate?: (dir: 'l' | 'r') => void
  onJumpToPage?: (hwnd: string) => void
  onToggleParkedFocus?: () => void
  onOpenSettings?: () => void
  onToggleExplorer?: () => void
  showExplorerButton?: boolean
  explorerOpen?: boolean
  onToggleTrayOverflow?: () => void
  voice?: VoiceDockControlProps
  voiceQuery?: { text: string; nonce: number } | null
}

const ICON_CHUNK_SIZE = 7
const WHEEL_COOLDOWN_MS = 220

/**
 * 由轻按 Win 键触发的 macOS Launchpad 风格全屏应用网格，
 * 底部复用窗口界面的 Deck Dock 栏胶囊。
 */
export const LaunchpadPanel: React.FC<LaunchpadPanelProps> = ({
  apps,
  windows,
  exiting = false,
  deckState,
  onClose,
  onLaunchApp,
  onActivateWindow,
  onResolveAppIcons,
  onFocusHome,
  onNavigate,
  onJumpToPage,
  onToggleParkedFocus,
  onOpenSettings,
  onToggleExplorer,
  showExplorerButton = false,
  explorerOpen = false,
  onToggleTrayOverflow,
  voice,
  voiceQuery,
}) => {
  const { l, locale } = useI18n()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [resolvedIcons, setResolvedIcons] = useState<Record<string, string>>({})
  const requestedIconsRef = useRef<Set<string>>(new Set())
  const searchRef = useRef<HTMLInputElement>(null)
  const gridRef = useRef<HTMLDivElement>(null)
  const resolveIconsRef = useRef(onResolveAppIcons)
  const resolvedIconsRef = useRef(resolvedIcons)
  const exitingRef = useRef(exiting)
  const mountedRef = useRef(true)
  const lastWheelAtRef = useRef(0)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const lastVoiceNonceRef = useRef<number | null>(null)

  useEffect(() => {
    if (!voiceQuery || voiceQuery.nonce === lastVoiceNonceRef.current) return
    lastVoiceNonceRef.current = voiceQuery.nonce
    setQuery(voiceQuery.text)
    setPage(0)
    setSelectedIndex(0)
  }, [voiceQuery])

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
    return sorted
  }, [apps, collator])

  const filteredApps = useMemo(() => {
    const q = query.trim()
    if (!q) return indexedApps
    const scored: Array<{ app: OsAppInfo; score: number; idx: number }> = []
    for (let i = 0; i < indexedApps.length; i++) {
      const app = indexedApps[i]
      const nameScore = fuzzyMatchScore(app.name, q)
      let score = nameScore
      if (nameScore < 0 || nameScore > 15) {
        const rawPathScore = fuzzyMatchScore(app.path, q, {
          allowTypo: false,
          strictTightness: true,
        })
        const pathScore = rawPathScore >= 0 ? rawPathScore + 15 : -1
        score =
          nameScore >= 0 && pathScore >= 0
            ? Math.min(nameScore, pathScore)
            : nameScore >= 0
              ? nameScore
              : pathScore
      }
      if (score >= 0) scored.push({ app, score, idx: i })
    }
    scored.sort((a, b) => a.score - b.score || a.idx - b.idx)
    return scored.map((item) => item.app)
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
        if (voice?.isActive && voice.onCancel) {
          voice.onCancel()
          return
        }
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
  }, [exiting, filteredApps.length, pageApps, pageCount, safePage, safeSelectedIndex, onClose, onLaunchApp, voice])

  const handleWheel = (e: React.WheelEvent) => {
    if (pageCount <= 1) return
    if (Math.abs(e.deltaY) < 20 && Math.abs(e.deltaX) < 20) return
    const now = Date.now()
    if (now - lastWheelAtRef.current < WHEEL_COOLDOWN_MS) return
    lastWheelAtRef.current = now
    const forward = e.deltaY > 0 || e.deltaX > 0
    jumpToPage(forward ? safePage + 1 : safePage - 1, false)
  }

  const isDeckActive = Boolean(deckState?.active)
  const effectiveDeckState = useMemo<DeckState>(() => {
    if (deckState?.active) return deckState
    const pages = visibleWindows.map((win) => ({
      hwnd: win.hwnd,
      title: win.title,
      processName: win.processName,
      iconDataUrl: win.iconDataUrl,
    }))
    const minimizedPages = minimizedWindows.map((win) => ({
      hwnd: win.hwnd,
      title: win.title,
      processName: win.processName,
      iconDataUrl: win.iconDataUrl,
    }))
    const fgIdx = visibleWindows.findIndex((win) => win.isForeground)
    const activeIndex = fgIdx >= 0 ? fgIdx : 0
    return {
      displayId: deckState?.displayId ?? 'primary',
      active: true,
      hasHome: false,
      phase: 'deck',
      pagerSide: deckState?.pagerSide ?? 'right',
      peekWidthDip: 0,
      pages,
      minimizedPages,
      activeIndex,
      activeHwnd: pages[activeIndex]?.hwnd,
      showDeckHud: true,
      deckHudSize: deckState?.deckHudSize,
    }
  }, [deckState, visibleWindows, minimizedWindows])

  const handleDockFocusHome = () => {
    if (isDeckActive && onFocusHome) {
      onFocusHome()
      return
    }
    onClose()
  }

  const handleDockJumpToPage = (hwnd: string) => {
    if (isDeckActive && onJumpToPage) {
      onJumpToPage(hwnd)
      return
    }
    const target = openWindows.find((win) => win.hwnd === hwnd)
    onActivateWindow(hwnd, Boolean(target?.isMinimized))
    onClose()
  }

  const handleDockNavigate = (dir: 'l' | 'r') => {
    if (isDeckActive && onNavigate) {
      onNavigate(dir)
      return
    }
    const pages = effectiveDeckState.pages
    if (pages.length === 0) return
    const delta = dir === 'r' ? 1 : -1
    const nextIdx = (effectiveDeckState.activeIndex + delta + pages.length) % pages.length
    const target = pages[nextIdx]
    if (target) {
      onActivateWindow(target.hwnd, false)
      onClose()
    }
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
        className={`w-full max-w-[960px] flex-1 max-h-[calc(100vh-140px)] flex flex-col items-center justify-between px-6 py-5 desk-modal ${motionClass(exiting, 'pop')}`}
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
                    className="group w-[112px] flex flex-col items-center gap-2 py-2 px-1 rounded-[var(--desk-radius-lg)] cursor-pointer transition-transform duration-[var(--desk-duration-base)]"
                    style={{
                      background: selected ? 'var(--desk-bg-hover)' : 'transparent',
                      transform: selected ? 'scale(1.04)' : 'scale(1)',
                    }}
                    title={app.path}
                  >
                    <div
                      className={`w-16 h-16 rounded-[var(--desk-radius-lg)] flex items-center justify-center overflow-hidden transition-transform duration-[var(--desk-duration-base)] group-hover:scale-105 ${
                        iconUrl
                          ? 'bg-[var(--desk-bg-surface)] border border-[var(--desk-border)]'
                          : 'bg-[var(--desk-bg-control)] border border-[var(--desk-border)] group-hover:bg-[var(--desk-accent)]'
                      }`}
                    >
                      {iconUrl ? (
                        <img src={iconUrl} alt="" className="w-12 h-12 object-contain" draggable={false} />
                      ) : (
                        <Terminal
                          size={26}
                          className="text-[var(--desk-text-secondary)] group-hover:text-[var(--desk-text-on-accent)]"
                        />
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
                  className="w-2 h-2 rounded-full cursor-pointer transition-all duration-[var(--desk-duration-fast)]"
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

      {/* 底部复用窗口界面的 Deck Dock 栏胶囊 */}
      <div className="w-full flex items-center justify-center mt-3 pointer-events-none">
        <DeckDockBar
          deckState={effectiveDeckState}
          className={motionClass(exiting, 'pop')}
          style={{ pointerEvents: exiting ? 'none' : 'auto' }}
          onMouseDown={(e) => e.stopPropagation()}
          onFocusHome={handleDockFocusHome}
          onNavigate={handleDockNavigate}
          onJumpToPage={handleDockJumpToPage}
          onToggleParkedFocus={isDeckActive ? onToggleParkedFocus : undefined}
          onOpenSettings={onOpenSettings}
          onToggleExplorer={onToggleExplorer}
          showExplorerButton={showExplorerButton}
          explorerOpen={explorerOpen}
          onToggleTrayOverflow={onToggleTrayOverflow}
          voice={voice}
        />
      </div>
    </div>
  )
}
