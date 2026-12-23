import React, { useEffect, useRef } from 'react'
import type { FocusBorderState } from '@superagent/shared'

export const FocusBorderOverlay: React.FC<{ state: FocusBorderState }> = ({ state }) => {
  const wasActiveRef = useRef(false)
  const shouldTransition = wasActiveRef.current && state.active && !state.dragging

  useEffect(() => {
    wasActiveRef.current = Boolean(state.active && state.rect)
  }, [state.active, state.rect])

  if (!state.active || !state.rect) return null

  const topClip = Math.max(0, state.topClipDip ?? 0)
  const left = state.rect.x
  const top = state.rect.y
  const width = Math.max(40, state.rect.w)
  const height = Math.max(30, state.rect.h)

  return (
    <div
      className="fixed inset-0 pointer-events-none select-none overflow-hidden"
      style={topClip > 0 ? { clipPath: `inset(${topClip}px 0 0 0)` } : undefined}
    >
      <div
        style={{
          position: 'fixed',
          left,
          top,
          width,
          height,
          boxSizing: 'border-box',
          borderRadius: state.isMaximized ? 0 : 8,
          border: '2px solid var(--desk-accent)',
          boxShadow:
            '0 0 0 1px rgba(255,255,255,0.14) inset, 0 0 14px var(--desk-accent-soft), 0 0 4px var(--desk-accent)',
          transition: shouldTransition
            ? 'left 90ms cubic-bezier(0.2, 0.9, 0.2, 1), top 90ms cubic-bezier(0.2, 0.9, 0.2, 1), width 90ms cubic-bezier(0.2, 0.9, 0.2, 1), height 90ms cubic-bezier(0.2, 0.9, 0.2, 1)'
            : 'none',
        }}
      />
    </div>
  )
}
