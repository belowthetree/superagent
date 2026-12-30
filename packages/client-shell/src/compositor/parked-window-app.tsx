import React, { useEffect, useRef, useState } from 'react'
import { CornerDownLeft } from 'lucide-react'
import {
  DECK_PARKED_HEADER_H_DIP,
  DECK_PARKED_OUTER_PAD_DIP,
  DECK_PARKED_PREVIEW_INSET_DIP,
  resolveShellChromeTheme,
  type AppearanceState,
  type DeckParkedWindowInfo,
  type DeckState,
  type ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import { applyAppearanceToDocument, applyThemeToDocument } from './theme-engine'

interface ParkedPreviewState {
  displayId: string
  hwnd: string
  meta: DeckParkedWindowInfo
  index: number
  total: number
  stacked: boolean
  focused: boolean
  hasLiveThumbnail: boolean
}

function parseHashParams(): { displayId?: string; hwnd?: string } {
  const hash = window.location.hash || ''
  const qIdx = hash.indexOf('?')
  if (qIdx < 0) return {}
  const sp = new URLSearchParams(hash.slice(qIdx + 1))
  const displayId = sp.get('displayId') || undefined
  const hwnd = sp.get('hwnd') || undefined
  return { displayId, hwnd }
}

const FOCUSED_RING_SHADOW = 'inset 0 0 0 1px rgba(96, 165, 250, 0.45)'
const UNFOCUSED_CARD_SHADOW = 'none'

export const ParkedWindowApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const { l } = useI18n()
  const params = useRef(parseHashParams()).current
  const [state, setState] = useState<ParkedPreviewState | null>(null)

  useEffect(() => {
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => s?.theme && applyThemeToDocument(resolveShellChromeTheme(s.theme), { animate: false }))
      .catch(() => undefined)

    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then((st) => st && applyAppearanceToDocument(st, { scaleRootRem: false }))
      .catch(() => undefined)

    if (params.hwnd) {
      void rpc
        .invoke<DeckState>('wm.getDeckState', params.displayId)
        .then((ds) => {
          if (!ds?.parkedWindows) return
          const idx = ds.parkedWindows.findIndex((p) => p.hwnd === params.hwnd)
          if (idx < 0) return
          const meta = ds.parkedWindows[idx]
          setState((prev) =>
            prev ?? {
              displayId: ds.displayId,
              hwnd: meta.hwnd,
              meta,
              index: idx,
              total: ds.parkedWindows!.length,
              stacked: ds.parkedWindows!.length > 5,
              focused: ds.parkedFocusHwnd === meta.hwnd,
              hasLiveThumbnail: false,
            }
          )
        })
        .catch(() => undefined)
    }

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => applyThemeToDocument(resolveShellChromeTheme(t))),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) applyAppearanceToDocument(st, { scaleRootRem: false })
      }),
      rpc.on<ParkedPreviewState>('parked:state', (next) => {
        if (!next) return
        if (params.hwnd && next.hwnd !== params.hwnd) return
        setState(next)
      }),
      rpc.on<DeckState>('wm:deck-state', (ds) => {
        if (!ds?.parkedWindows || !params.hwnd) return
        if (params.displayId && ds.displayId && ds.displayId !== params.displayId) return
        const idx = ds.parkedWindows.findIndex((p) => p.hwnd === params.hwnd)
        if (idx < 0) return
        const meta = ds.parkedWindows[idx]
        setState((prev) => ({
          displayId: ds.displayId,
          hwnd: meta.hwnd,
          meta,
          index: idx,
          total: ds.parkedWindows!.length,
          stacked: ds.parkedWindows!.length > 5,
          focused: ds.parkedFocusHwnd === meta.hwnd,
          hasLiveThumbnail: prev?.hasLiveThumbnail ?? false,
        }))
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, params.displayId, params.hwnd])

  useEffect(() => {
    const hwnd = state?.hwnd ?? params.hwnd
    const displayId = state?.displayId ?? params.displayId
    if (!hwnd) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault()
        void rpc.invoke('wm.deckUnpark', hwnd, displayId)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        void rpc.invoke('wm.deckBlurParkedFocus', true)
        return
      }
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowRight' ||
        (e.key === 'Tab' && !e.shiftKey)
      ) {
        e.preventDefault()
        void rpc.invoke('wm.deckStepParkedFocus', 1, displayId)
        return
      }
      if (
        e.key === 'ArrowUp' ||
        e.key === 'ArrowLeft' ||
        (e.key === 'Tab' && e.shiftKey)
      ) {
        e.preventDefault()
        void rpc.invoke('wm.deckStepParkedFocus', -1, displayId)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [rpc, state?.hwnd, state?.displayId, params.hwnd, params.displayId])

  const meta = state?.meta
  const focused = Boolean(state?.focused)
  const hasLiveThumbnail = Boolean(state?.hasLiveThumbnail)
  const title = meta?.title || meta?.processName || l('已挂起窗口', 'Parked Window')
  const monogram = (meta?.processName || title).trim().slice(0, 1).toUpperCase() || 'W'
  const targetHwnd = state?.hwnd ?? params.hwnd
  const targetDisplayId = state?.displayId ?? params.displayId

  const handleUnpark = () => {
    if (!targetHwnd) return
    void rpc.invoke('wm.deckUnpark', targetHwnd, targetDisplayId)
  }

  return (
    <div
      className="fixed inset-0 select-none overflow-hidden"
      style={{
        padding: `${DECK_PARKED_OUTER_PAD_DIP}px`,
        background: 'var(--desk-bg-surface-strong, #ffffff)',
      }}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={handleUnpark}
        title={l('{title} · 点击或按 Enter 插回堆叠卡片', '{title} · Click or press Enter to restore', { title })}
        className="w-full h-full flex flex-col overflow-hidden rounded-[8px] cursor-pointer outline-none"
        style={{
          background: 'var(--desk-bg-surface-strong, #ffffff)',
          border: focused
            ? '3px solid #60a5fa'
            : '1px solid var(--desk-border, rgba(15, 23, 42, 0.12))',
          boxShadow: focused ? FOCUSED_RING_SHADOW : UNFOCUSED_CARD_SHADOW,
        }}
      >
        <div
          className="flex items-center gap-1.5 px-2.5 shrink-0"
          style={{
            height: `${DECK_PARKED_HEADER_H_DIP}px`,
            borderBottom: '1px solid var(--desk-border, rgba(15, 23, 42, 0.08))',
            background: focused
              ? 'rgba(96, 165, 250, 0.18)'
              : 'var(--desk-bg-surface-strong, #ffffff)',
          }}
        >
          {meta?.iconDataUrl ? (
            <img src={meta.iconDataUrl} alt="" className="w-3.5 h-3.5 rounded-[3px] shrink-0" draggable={false} />
          ) : (
            <span
              className="w-3.5 h-3.5 rounded-[4px] flex items-center justify-center text-[9px] font-semibold shrink-0"
              style={{
                background: focused ? 'rgba(96, 165, 250, 0.24)' : 'var(--desk-bg-control, #f1f5f9)',
                color: focused ? 'var(--desk-accent, #2563eb)' : 'var(--desk-text-primary, #0f172a)',
              }}
            >
              {monogram}
            </span>
          )}
          <span
            className="flex-1 min-w-0 truncate text-[11px] font-medium"
            style={{ color: 'var(--desk-text-primary, #0f172a)' }}
          >
            {title}
          </span>
          {state && state.total > 1 && (
            <span
              className="text-[10px] tabular-nums px-1.5 py-0.5 rounded-full shrink-0"
              style={{
                background: focused ? 'rgba(96, 165, 250, 0.22)' : 'var(--desk-bg-control, #f1f5f9)',
                color: focused ? 'var(--desk-accent, #2563eb)' : 'var(--desk-text-secondary, #64748b)',
              }}
            >
              {state.index + 1}/{state.total}
            </span>
          )}
          {focused ? (
            <span
              className="flex items-center gap-0.5 text-[10px] font-medium shrink-0"
              style={{ color: 'var(--desk-accent, #2563eb)' }}
            >
              <CornerDownLeft size={10} />
              {l('插回', 'Restore')}
            </span>
          ) : (
            <CornerDownLeft
              size={11}
              className="shrink-0 opacity-50"
              style={{ color: 'var(--desk-text-secondary, #64748b)' }}
            />
          )}
        </div>

        <div
          className="flex-1 min-h-0 flex items-center justify-center overflow-hidden"
          style={{
            padding: `${DECK_PARKED_PREVIEW_INSET_DIP}px`,
            background: 'var(--desk-bg-control, #f8fafc)',
          }}
        >
          {!hasLiveThumbnail && (
            <div className="flex flex-col items-center gap-1.5 px-3 text-center">
              {meta?.iconDataUrl ? (
                <img src={meta.iconDataUrl} alt="" className="w-8 h-8 object-contain" draggable={false} />
              ) : (
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center text-[13px] font-semibold"
                  style={{
                    background: 'var(--desk-bg-surface, #e2e8f0)',
                    color: 'var(--desk-text-primary, #0f172a)',
                  }}
                >
                  {monogram}
                </div>
              )}
              <div
                className="text-[11px] font-medium max-w-full truncate"
                style={{ color: 'var(--desk-text-primary, #0f172a)' }}
              >
                {title}
              </div>
              <div
                className="text-[9.5px]"
                style={{ color: 'var(--desk-text-secondary, #64748b)' }}
              >
                {l('点击或 Enter 插回', 'Click or Enter to restore')}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
