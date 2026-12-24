import React, { useEffect, useRef } from 'react'
import { AppWindow, Monitor, Minimize2, X, Layers, Shield, ShieldOff, Pin, PinOff } from 'lucide-react'
import {
  formatDisplayBadge,
  type AltTabHookStatus,
  type DisplayMetrics,
  type OsWindowInfo,
  type WindowSwitcherState,
} from '@superagent/shared'
import { motionClass } from '../motion'

export interface WindowSwitcherPluginProps {
  state: WindowSwitcherState
  hookStatus: AltTabHookStatus | null
  floatingHwnds?: string[]
  displays?: DisplayMetrics[]
  /** Play the exit animation; the owner keeps rendering the switcher until it is over. */
  exiting?: boolean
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
  displays = [],
  exiting = false,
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

  return (
    <div
      className={`fixed inset-0 flex items-center justify-center p-6 select-none ${motionClass(exiting, 'fade')}`}
      style={{ pointerEvents: exiting ? 'none' : undefined }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        data-desk-panel
        className={`w-full max-w-[920px] max-h-[calc(var(--desk-overlay-vh,100vh)_*_0.8)] flex flex-col overflow-hidden desk-material-strong ${motionClass(exiting, 'pop')}`}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-4 py-3"
          style={{ borderBottom: '1px solid var(--desk-separator)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <Layers size={16} style={{ color: 'var(--desk-accent)' }} />
            <span className="desk-title truncate">窗口切换器</span>
            <span className="desk-chip">{state.windows.length} 个窗口</span>
          </div>

          <div className="flex items-center gap-1.5">
            {hookStatus?.supported && (
              <button
                onClick={() => onToggleHook(!hookEnabled)}
                className="desk-btn desk-btn-sm desk-pressable"
                style={
                  hookEnabled
                    ? {
                        background: 'var(--desk-accent-soft)',
                        borderColor: 'transparent',
                        color: 'var(--desk-accent)',
                      }
                    : { color: 'var(--desk-text-secondary)' }
                }
                title={hookStatus.message}
              >
                {hookEnabled ? <Shield size={12} /> : <ShieldOff size={12} />}
                <span>{hookEnabled ? 'Alt+Tab 已接管' : 'Alt+Tab 未接管'}</span>
              </button>
            )}
            <button
              onClick={onCancel}
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
              title="取消 (Esc)"
              aria-label="取消"
            >
              <X size={14} />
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
                // Always 4 tracks: matches the host's `columns: 4` keyboard navigation, and
                // windows appearing / closing no longer re-flow the whole grid.
                gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
              }}
            >
              {state.windows.map((win: OsWindowInfo, idx: number) => {
                const isSelected = idx === state.selectedIndex
                const isFloating = floatingHwnds.includes(win.hwnd)
                const displayBadge = formatDisplayBadge(win.displayId, displays)
                return (
                  <div
                    key={win.hwnd}
                    ref={(el) => {
                      if (el) cardRefs.current.set(win.hwnd, el)
                      else cardRefs.current.delete(win.hwnd)
                    }}
                    onMouseMove={(e) => handleCardPointerMove(idx, e)}
                    onClick={() => onSelect(win.hwnd)}
                    className="desk-item group relative flex flex-col gap-2.5 p-3 rounded-[10px] cursor-pointer"
                    style={{
                      background: isSelected ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                      border: `1.5px solid ${isSelected ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      transform: isSelected ? 'scale(1.02)' : 'scale(1)',
                      boxShadow: isSelected
                        ? '0 0 0 3px color-mix(in srgb, var(--desk-accent) 28%, transparent)'
                        : 'none',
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
                            title={isFloating ? '重新纳入平铺/网格' : '设为浮动（不参与平铺）'}
                            aria-label={isFloating ? '重新纳入平铺/网格' : '设为浮动'}
                            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable opacity-0 group-hover:opacity-100"
                            style={{ color: 'var(--desk-accent)' }}
                          >
                            {isFloating ? <PinOff size={12} /> : <Pin size={12} />}
                          </button>
                        )}
                        <button
                          onClick={(e) => {
                            e.stopPropagation()
                            onCloseWindow(win.hwnd)
                          }}
                          title="关闭此窗口"
                          aria-label="关闭此窗口"
                          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable opacity-0 group-hover:opacity-100"
                          style={{ color: 'var(--desk-danger)' }}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    )}

                    {/* Top Icon + App Name + Badges */}
                    <div className="flex items-center gap-2.5 min-w-0 pr-12">
                      <div
                        className="w-9 h-9 rounded-[9px] flex items-center justify-center shrink-0 overflow-hidden"
                        style={{ background: 'var(--desk-bg-raised)' }}
                      >
                        {win.iconDataUrl ? (
                          <img src={win.iconDataUrl} alt="" className="w-6 h-6 object-contain" />
                        ) : win.isSuperagent ? (
                          <Monitor size={18} style={{ color: 'var(--desk-accent)' }} />
                        ) : (
                          <AppWindow size={18} style={{ color: 'var(--desk-text-secondary)' }} />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="text-[11px] font-semibold truncate">
                          {win.processName || (win.isSuperagent ? 'superagent' : '应用窗口')}
                        </div>
                        <div className="flex items-center gap-1 mt-1 flex-wrap">
                          {displayBadge && <span className="desk-chip">{displayBadge}</span>}
                          {win.isForeground && <span className="desk-chip desk-chip-accent">当前</span>}
                          {win.isMinimized && (
                            <span className="desk-chip desk-chip-warning">
                              <Minimize2 size={9} /> 最小化
                            </span>
                          )}
                          {win.isSuperagent && <span className="desk-chip">桌面</span>}
                          {!win.isSuperagent && win.windowRole === 'managed' && (
                            <span className={`desk-chip ${isFloating ? 'desk-chip-warning' : 'desk-chip-accent'}`}>
                              {isFloating ? '浮动' : '纳管'}
                            </span>
                          )}
                          {!win.isSuperagent && win.windowRole === 'floating' && (
                            <span className="desk-chip">浮动</span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Title */}
                    <div className="text-[12px] font-medium line-clamp-2 min-h-[2rem] leading-snug">
                      {win.title}
                    </div>

                    {/* Bottom meta */}
                    <div className="text-[10px] tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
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
          className="px-4 py-2.5 flex items-center justify-between gap-4 text-[11px]"
          style={{ borderTop: '1px solid var(--desk-separator)', color: 'var(--desk-text-secondary)' }}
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
          <div className="shrink-0 hidden sm:block">
            Alt+Tab / Shift+Tab · 方向键 / Home / End · Delete/W 关闭 · Ctrl+Alt+Tab 常驻 · {state.interactiveMode === 'alt-hold' ? '松开 Alt 切换' : 'Enter/Space 切换'} · Esc 取消
          </div>
        </div>
      </div>
    </div>
  )
}
