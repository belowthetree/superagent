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

const APPS_PER_PAGE = 28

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
 * macOS Launchpad-style fullscreen app grid triggered by tapping the Win key,
 * paired with a floating bottom Window Dock displaying all open windows (including minimized).
 * Clicking a minimized window restores it and joins Dwindle tiling in tiling mode.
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
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [resolvedIcons, setResolvedIcons] = useState<Record<string, string>>({})
  const [hoveredWinHwnd, setHoveredWinHwnd] = useState<string | null>(null)
  const requestedIconsRef = useRef<Set<string>>(new Set())
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    requestAnimationFrame(() => searchRef.current?.focus())
  }, [])

  const filteredApps = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = [...apps].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    if (!q) return base
    return base.filter(
      (a) => a.name.toLowerCase().includes(q) || a.path.toLowerCase().includes(q)
    )
  }, [apps, query])

  const pageCount = Math.max(1, Math.ceil(filteredApps.length / APPS_PER_PAGE))
  const safePage = Math.min(page, pageCount - 1)
  const pageApps = useMemo(() => {
    const start = safePage * APPS_PER_PAGE
    return filteredApps.slice(start, start + APPS_PER_PAGE)
  }, [filteredApps, safePage])

  useEffect(() => {
    setPage(0)
    setSelectedIndex(0)
  }, [query])

  // Lazily hydrate native 64x64 icons for visible page apps
  useEffect(() => {
    if (!onResolveAppIcons || pageApps.length === 0) return
    const missing: string[] = []
    for (const app of pageApps) {
      if (app.icon || resolvedIcons[app.path] || requestedIconsRef.current.has(app.path)) continue
      requestedIconsRef.current.add(app.path)
      missing.push(app.path)
    }
    if (missing.length === 0) return
    let cancelled = false
    void onResolveAppIcons(missing)
      .then((map) => {
        if (cancelled || !map || Object.keys(map).length === 0) return
        setResolvedIcons((prev) => ({ ...prev, ...map }))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [pageApps, onResolveAppIcons, resolvedIcons])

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

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
      return
    }
    if (pageApps.length === 0) return
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      setSelectedIndex((i) => (i + 1) % pageApps.length)
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      setSelectedIndex((i) => (i - 1 + pageApps.length) % pageApps.length)
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setSelectedIndex((i) => Math.min(pageApps.length - 1, i + 7))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setSelectedIndex((i) => Math.max(0, i - 7))
    } else if (e.key === 'Enter' && pageApps[selectedIndex]) {
      e.preventDefault()
      onLaunchApp(pageApps[selectedIndex].path)
      onClose()
    }
  }

  const handleWheel = (e: React.WheelEvent) => {
    if (pageCount <= 1) return
    if (Math.abs(e.deltaY) < 20 && Math.abs(e.deltaX) < 20) return
    const forward = e.deltaY > 0 || e.deltaX > 0
    setPage((p) => (forward ? Math.min(pageCount - 1, p + 1) : Math.max(0, p - 1)))
    setSelectedIndex(0)
  }

  const renderDockItem = (win: OsWindowInfo) => {
    const isHovered = hoveredWinHwnd === win.hwnd
    const displayBadge = formatDisplayBadge(win.displayId, displays)
    const hint = win.isMinimized
      ? layoutMode === 'tiling'
        ? '已最小化 · 点击还原并加入平铺'
        : '已最小化 · 点击还原'
      : win.isForeground
        ? '当前焦点窗口'
        : '点击切换焦点'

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
              <span>{win.title || win.processName || '未命名窗口'}</span>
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
          title="关闭窗口"
          aria-label={`关闭 ${win.title}`}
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
            background: win.isMinimized ? 'rgba(255,255,255,0.08)' : 'var(--desk-bg-control)',
            border: win.isForeground
              ? '1.5px solid var(--desk-accent)'
              : '1px solid var(--desk-border)',
            opacity: win.isMinimized ? 0.78 : 1,
            boxShadow: isHovered
              ? '0 10px 24px rgba(0,0,0,0.42)'
              : '0 4px 10px rgba(0,0,0,0.22)',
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
              title="已最小化"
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
                : 'rgba(255,255,255,0.48)',
          }}
        />
      </div>
    )
  }

  return (
    <div
      className={`fixed inset-0 flex flex-col items-center justify-between pt-14 pb-6 px-6 select-none ${motionClass(exiting, 'fade')}`}
      style={{
        background: 'rgba(10, 14, 28, 0.56)',
        backdropFilter: 'blur(34px) saturate(165%)',
        WebkitBackdropFilter: 'blur(34px) saturate(165%)',
        pointerEvents: exiting ? 'none' : undefined,
      }}
      onKeyDown={handleKeyDown}
      onWheel={handleWheel}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      tabIndex={-1}
    >
      {/* Top centered glass search pill */}
      <div
        className={`w-full max-w-[320px] flex items-center gap-2 px-3.5 h-9 rounded-full ${motionClass(exiting, 'pop')}`}
        style={{
          background: 'rgba(255, 255, 255, 0.14)',
          border: '1px solid rgba(255, 255, 255, 0.22)',
          boxShadow: '0 8px 24px rgba(0, 0, 0, 0.24)',
        }}
      >
        <Search size={14} style={{ color: 'rgba(255,255,255,0.72)' }} className="shrink-0" />
        <input
          ref={searchRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索已安装应用..."
          className="flex-1 bg-transparent outline-none text-[13px] placeholder:text-white/55"
          style={{ color: '#fff' }}
        />
        {query && (
          <button
            onClick={() => setQuery('')}
            className="w-4 h-4 rounded-full flex items-center justify-center opacity-75 hover:opacity-100 cursor-pointer"
            style={{ background: 'rgba(255,255,255,0.2)', color: '#fff' }}
            aria-label="清除搜索"
          >
            <X size={10} />
          </button>
        )}
      </div>

      {/* Center paginated Launchpad app grid */}
      <div
        className={`relative flex-1 w-full max-w-[1120px] flex flex-col items-center justify-center my-4 ${motionClass(exiting, 'pop')}`}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose()
        }}
      >
        {pageCount > 1 && (
          <>
            <button
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              disabled={safePage === 0}
              aria-label="上一页"
              className="absolute left-0 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center cursor-pointer disabled:opacity-25"
              style={{
                background: 'rgba(255,255,255,0.12)',
                border: '1px solid rgba(255,255,255,0.18)',
                color: '#fff',
              }}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              onClick={() => setPage((p) => Math.min(pageCount - 1, p + 1))}
              disabled={safePage >= pageCount - 1}
              aria-label="下一页"
              className="absolute right-0 top-1/2 -translate-y-1/2 w-9 h-9 rounded-full flex items-center justify-center cursor-pointer disabled:opacity-25"
              style={{
                background: 'rgba(255,255,255,0.12)',
                border: '1px solid rgba(255,255,255,0.18)',
                color: '#fff',
              }}
            >
              <ChevronRight size={18} />
            </button>
          </>
        )}

        {pageApps.length === 0 ? (
          <div className="text-sm" style={{ color: 'rgba(255,255,255,0.68)' }}>
            未找到匹配应用
          </div>
        ) : (
          <div className="w-full px-12 grid grid-cols-4 sm:grid-cols-5 md:grid-cols-7 gap-x-4 gap-y-6 justify-items-center">
            {pageApps.map((app, idx) => {
              const iconUrl = app.icon || resolvedIcons[app.path]
              const selected = idx === selectedIndex
              return (
                <button
                  key={app.id}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => {
                    onLaunchApp(app.path)
                    onClose()
                  }}
                  className="group w-[112px] flex flex-col items-center gap-2 py-2 px-1 rounded-2xl cursor-pointer transition-transform duration-150"
                  style={{
                    background: selected ? 'rgba(255,255,255,0.12)' : 'transparent',
                    transform: selected ? 'scale(1.04)' : 'scale(1)',
                  }}
                  title={app.path}
                >
                  <div
                    className="w-16 h-16 rounded-[18px] flex items-center justify-center overflow-hidden transition-transform duration-150 group-hover:scale-105"
                    style={
                      iconUrl
                        ? {
                            background: 'rgba(255,255,255,0.10)',
                            boxShadow: '0 8px 20px rgba(0,0,0,0.28)',
                          }
                        : {
                            background: pickGradient(app.name),
                            boxShadow: '0 8px 20px rgba(0,0,0,0.32)',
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
                    style={{
                      color: '#fff',
                      textShadow: '0 1px 4px rgba(0,0,0,0.65)',
                    }}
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
                onClick={() => {
                  setPage(idx)
                  setSelectedIndex(0)
                }}
                aria-label={`第 ${idx + 1} 页`}
                className="w-2 h-2 rounded-full cursor-pointer transition-all"
                style={{
                  background: idx === safePage ? '#fff' : 'rgba(255,255,255,0.35)',
                  transform: idx === safePage ? 'scale(1.25)' : 'scale(1)',
                }}
              />
            ))}
          </div>
        )}
      </div>

      {/* Bottom macOS-style floating Window Dock (all open windows including minimized) */}
      <div className="flex flex-col items-center gap-1.5 max-w-full">
        <div
          className={`flex items-end gap-2.5 px-4 pt-2.5 pb-2 rounded-[22px] max-w-[92vw] overflow-x-auto desk-material-strong ${motionClass(exiting, 'pop')}`}
          style={{
            boxShadow: '0 22px 54px rgba(0, 0, 0, 0.55), inset 0 1px 0 rgba(255, 255, 255, 0.22)',
          }}
        >
          {openWindows.length === 0 ? (
            <div className="px-4 py-2.5 text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
              当前没有打开的窗口
            </div>
          ) : (
            <>
              {visibleWindows.map(renderDockItem)}
              {visibleWindows.length > 0 && minimizedWindows.length > 0 && (
                <div
                  className="w-px h-9 self-center mx-1 shrink-0"
                  style={{ background: 'rgba(255,255,255,0.25)' }}
                  title="最小化窗口"
                />
              )}
              {minimizedWindows.map(renderDockItem)}
            </>
          )}
        </div>
        <div className="text-[10.5px]" style={{ color: 'rgba(255,255,255,0.58)' }}>
          Win 打开/收起 · Win+Space 搜索 · 点击 Dock 图标切换窗口{layoutMode === 'tiling' ? '（最小化窗口将还原并加入平铺）' : ''}
        </div>
      </div>
    </div>
  )
}
