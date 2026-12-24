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
          borderRadius: state.isMaximized ? 0 : 10,
          // macOS focus ring, sized to stay readable over busy window content: a solid
          // 2px accent ring plus a soft halo, no hard border.
          boxShadow:
            '0 0 0 2px var(--desk-accent), 0 0 0 6px color-mix(in srgb, var(--desk-accent) 36%, transparent)',
          // 90ms on purpose: the border must keep up with the window it tracks, so it stays
          // faster than --desk-duration-fast while sharing the shell easing curve.
          transition: shouldTransition
            ? 'left 90ms var(--desk-ease-out), top 90ms var(--desk-ease-out), width 90ms var(--desk-ease-out), height 90ms var(--desk-ease-out)'
            : 'none',
        }}
      />
    </div>
  )
}
