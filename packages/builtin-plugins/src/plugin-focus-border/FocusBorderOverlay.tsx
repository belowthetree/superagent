import React, { useEffect, useRef } from 'react'
import type { FocusBorderState } from '@superagent/shared'

/** Orange focus ring: a solid 2px line plus a 5px halo. */
const FOCUS_RING_SHADOW =
  '0 0 0 2px var(--desk-focus-border), 0 0 0 7px color-mix(in srgb, var(--desk-focus-border) 45%, transparent)'

export const FocusBorderOverlay: React.FC<{ state: FocusBorderState }> = ({ state }) => {
  const wasActiveRef = useRef(false)
  const shouldTransition = wasActiveRef.current && state.active && !state.dragging

  useEffect(() => {
    wasActiveRef.current = Boolean(state.active && state.rect)
  }, [state.active, state.rect])

  if (!state.active || !state.rect) return null

  const left = state.rect.x
  const top = state.rect.y
  const width = Math.max(40, state.rect.w)
  const height = Math.max(30, state.rect.h)

  return (
    <div className="fixed inset-0 pointer-events-none select-none overflow-hidden">
      <div
        style={{
          position: 'fixed',
          left,
          top,
          width,
          height,
          boxSizing: 'border-box',
          borderRadius: state.isMaximized ? 0 : 10,
          // The ring is not clipped at the top bar: it is drawn on top of it, so that a
          // window sitting right below the bar still shows a complete ring.
          boxShadow: FOCUS_RING_SHADOW,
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
