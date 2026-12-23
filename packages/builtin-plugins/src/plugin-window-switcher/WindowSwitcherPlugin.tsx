import React, { useEffect, useRef } from 'react'
import { AppWindow, Monitor, Minimize2, X, Layers, Shield, ShieldOff, Pin, PinOff } from 'lucide-react'
import type { AltTabHookStatus, OsWindowInfo, WindowSwitcherState } from '@superagent/shared'

export interface WindowSwitcherPluginProps {
  state: WindowSwitcherState
  hookStatus: AltTabHookStatus | null
  floatingHwnds?: string[]
  onSelect: (hwnd: string) => void
  onHover: (index: number) => void
  onCloseWindow: (hwnd: string) => void
  onToggleFloating?: (hwnd: string) => void
  onCancel: () => void
  onToggleHook: (enabled: boolean) => void
  onManualNav: (dir: 'left' | 'right' | 'up' | 'down' | 'home' | 'end') => void
}

export const WindowSwitcherPlugin: React.FC<WindowSwitcherPluginProps> = ({
  state,
  hookStatus,
  floatingHwnds = [],
  onSelect,
  onHover,
  onCloseWindow,
  onToggleFloating,
  onCancel,
  onToggleHook,
  onManualNav,
}) => {
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map())

  useEffect(() => {
    if (!state.active) {
      lastPointerRef.current = null
    }
  }, [state.active])

  // Auto-scroll selected card into view on keyboard navigation
  useEffect(() => {
    const sel = state.windows[state.selectedIndex]
    if (!sel) return
    cardRefs.current.get(sel.hwnd)?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [state.selectedIndex, state.windows])

  // Only handle DOM keyboard events in manual / sticky Ctrl+Alt+Tab mode;
  // in alt-hold mode sa-key-hook.exe owns keyboard input to prevent double handling.
  useEffect(() => {
    if (state.interactiveMode !== 'manual') return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        const target = state.windows[state.selectedIndex]
        if (target) onSelect(target.hwnd)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        onManualNav('left')
      } else if (e.key === 'ArrowRight' || (e.key === 'Tab' && !e.shiftKey)) {
        e.preventDefault()
        onManualNav('right')
      } else if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault()
        onManualNav('left')
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        onManualNav('up')
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        onManualNav('down')
      } else if (e.key === 'Home') {
        e.preventDefault()
        onManualNav('home')
      } else if (e.key === 'End') {
        e.preventDefault()
        onManualNav('end')
      } else if (e.key === 'Delete' || e.key.toLowerCase() === 'w' || e.key.toLowerCase() === 'q') {
        const target = state.windows[state.selectedIndex]
        if (target && !target.isSuperagent) {
          e.preventDefault()
          onCloseWindow(target.hwnd)
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [state.interactiveMode, state.windows, state.selectedIndex, onCancel, onSelect, onCloseWindow, onManualNav])

  const handleCardPointerMove = (idx: number, e: React.MouseEvent) => {
    const prev = lastPointerRef.current
    if (!prev) {
      lastPointerRef.current = { x: e.clientX, y: e.clientY }
      return
    }
    if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 4) return
    lastPointerRef.current = { x: e.clientX, y: e.clientY }
    onHover(idx)
  }

  const selected = state.windows[state.selectedIndex]
  const hookEnabled = Boolean(hookStatus?.enabled)
  const cols = Math.min(4, Math.max(1, state.windows.length))

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-6 select-none"
      style={{ background: 'rgba(2, 6, 23, 0.42)', backdropFilter: 'blur(8px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        className="w-full max-w-[920px] max-h-[80vh] flex flex-col overflow-hidden"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          backdropFilter: 'blur(var(--desk-blur))',
          WebkitBackdropFilter: 'blur(var(--desk-blur))',
          border: '1px solid var(--desk-border-active)',
          borderRadius: 'calc(var(--desk-radius) + 6px)',
          boxShadow: 'var(--desk-shadow)',
          color: 'var(--desk-text-primary)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 py-3 border-b"
          style={{ borderColor: 'var(--desk-border)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <Layers size={16} style={{ color: 'var(--desk-accent)' }} />
            <span className="text-sm font-semibold">窗口切换器</span>
            <span
              className="text-[11px] px-2 py-0.5 rounded-full"
              style={{ background: 'rgba(148,163,184,0.14)', color: 'var(--desk-text-secondary)' }}
            >
              {state.windows.length} 个窗口
            </span>
          </div>

          <div className="flex items-center gap-2">
            {hookStatus?.supported && (
              <button
                onClick={() => onToggleHook(!hookEnabled)}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] cursor-pointer transition hover:brightness-110"
                style={{
                  background: hookEnabled ? 'var(--desk-accent-soft)' : 'rgba(148,163,184,0.12)',
                  border: `1px solid ${hookEnabled ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
                  color: hookEnabled ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                }}
                title={hookStatus.message}
              >
                {hookEnabled ? <Shield size={12} /> : <ShieldOff size={12} />}
                <span>{hookEnabled ? 'Alt+Tab 已接管' : 'Alt+Tab 未接管'}</span>
              </button>
            )}
            <button
              onClick={onCancel}
              className="p-1 rounded-md opacity-65 hover:opacity-100 cursor-pointer"
              title="取消 (Esc)"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Window Grid */}
        <div className="flex-1 overflow-y-auto p-4">
          {state.windows.length === 0 ? (
            <div className="py-12 text-center text-xs" style={{ color: 'var(--desk-text-secondary)' }}>
              当前没有可切换的外部窗口
            </div>
          ) : (
            <div
              className="grid gap-3"
              style={{
                gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
              }}
            >
              {state.windows.map((win: OsWindowInfo, idx: number) => {
                const isSelected = idx === state.selectedIndex
                return (
                  <div
                    key={win.hwnd}
                    ref={(el) => {
                      if (el) cardRefs.current.set(win.hwnd, el)
                      else cardRefs.current.delete(win.hwnd)
                    }}
                    onMouseMove={(e) => handleCardPointerMove(idx, e)}
                    onClick={() => onSelect(win.hwnd)}
                    className="group relative flex flex-col gap-2.5 p-3.5 rounded-xl cursor-pointer transition-all duration-100"
                    style={{
                      background: isSelected ? 'var(--desk-accent-soft)' : 'rgba(2, 6, 23, 0.28)',
                      border: `1.5px solid ${isSelected ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      transform: isSelected ? 'scale(1.02)' : 'scale(1)',
                      boxShadow: isSelected ? '0 0 0 2px rgba(56,189,248,0.22)' : 'none',
                    }}
                  >
                    {/* Pin / Close actions */}
                    {!win.isSuperagent && (
                      <div className="absolute top-2 right-2 flex items-center gap-0.5">
                        {onToggleFloating && win.windowRole === 'managed' && (
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              onToggleFloating(win.hwnd)
                            }}
                            title={floatingHwnds.includes(win.hwnd) ? '重新纳入平铺/网格' : '设为浮动（不参与平铺）'}
                            className="p-1 rounded-md opacity-0 group-hover:opacity-80 hover:!opacity-100 hover:bg-sky-500/25 text-sky-200 transition cursor-pointer"
                          >
                            {floatingHwnds.includes(win.hwnd) ? <PinOff size={12} /> : <Pin size={12} />}
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            onCloseWindow(win.hwnd)
                          }}
                          title="关闭此窗口"
                          className="p-1 rounded-md opacity-0 group-hover:opacity-80 hover:!opacity-100 hover:bg-red-500/30 text-red-200 transition cursor-pointer"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    )}

                    {/* Top Icon + App Name + Badges */}
                    <div className="flex items-center gap-2.5 min-w-0 pr-5">
                      <div
                        className="w-10 h-10 rounded-xl flex items-center justify-center shrink-0 overflow-hidden"
                        style={{
                          background: 'rgba(148,163,184,0.12)',
                          border: '1px solid var(--desk-border)',
                        }}
                      >
                        {win.iconDataUrl ? (
                          <img src={win.iconDataUrl} alt="" className="w-7 h-7 object-contain" />
                        ) : win.isSuperagent ? (
                          <Monitor size={20} style={{ color: 'var(--desk-accent)' }} />
                        ) : (
                          <AppWindow size={20} style={{ color: 'var(--desk-text-secondary)' }} />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[11px] font-semibold truncate opacity-85">
                          {win.processName || (win.isSuperagent ? 'superagent' : '应用窗口')}
                        </div>
                        <div className="flex items-center gap-1 mt-0.5 flex-wrap">
                          {win.isForeground && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-sky-500/25 text-sky-200">
                              当前
                            </span>
                          )}
                          {win.isMinimized && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-200 flex items-center gap-0.5">
                              <Minimize2 size={9} /> 最小化
                            </span>
                          )}
                          {win.isSuperagent && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-purple-500/25 text-purple-200">
                              桌面
                            </span>
                          )}
                          {!win.isSuperagent && win.windowRole === 'managed' && (
                            <span
                              className="text-[9px] px-1.5 py-0.5 rounded"
                              style={{
                                background: floatingHwnds.includes(win.hwnd)
                                  ? 'rgba(251,191,36,0.22)'
                                  : 'rgba(56,189,248,0.18)',
                                color: floatingHwnds.includes(win.hwnd) ? '#fde68a' : '#bae6fd',
                              }}
                            >
                              {floatingHwnds.includes(win.hwnd) ? '浮动' : '纳管'}
                            </span>
                          )}
                          {!win.isSuperagent && win.windowRole === 'floating' && (
                            <span className="text-[9px] px-1.5 py-0.5 rounded bg-slate-500/25 text-slate-300">
                              浮动
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Title */}
                    <div className="text-xs font-medium line-clamp-2 min-h-[2rem] leading-snug">
                      {win.title}
                    </div>

                    {/* Bottom meta */}
                    <div className="text-[10px] tabular-nums opacity-55">
                      {win.isMinimized ? '已最小化' : `${win.bounds.w} × ${win.bounds.h}`}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="px-5 py-2.5 border-t flex items-center justify-between gap-4 text-[11px]"
          style={{ borderColor: 'var(--desk-border)', color: 'var(--desk-text-secondary)' }}
        >
          <div className="truncate flex-1">
            {selected ? (
              <span>
                选中：<strong style={{ color: 'var(--desk-text-primary)' }}>{selected.title}</strong>
              </span>
            ) : (
              <span>使用方向键或鼠标选择目标窗口</span>
            )}
          </div>
          <div className="shrink-0 opacity-80 hidden sm:block">
            Alt+Tab / Shift+Tab · 方向键 / Home / End · Delete/W 关闭 · Ctrl+Alt+Tab 常驻 · {state.interactiveMode === 'alt-hold' ? '松开 Alt 切换' : 'Enter/Space 切换'} · Esc 取消
          </div>
        </div>
      </div>
    </div>
  )
}
