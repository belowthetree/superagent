import React, { useEffect, useRef } from 'react'
import type { FocusBorderState } from '@superagent/shared'

/** 橙色焦点环：2px 实线外加 5px 光晕。 */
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
          left: 0,
          top: 0,
          width,
          height,
          transform: `translate3d(${left}px, ${top}px, 0)`,
          willChange: shouldTransition ? 'transform' : undefined,
          boxSizing: 'border-box',
          borderRadius: state.isMaximized ? 0 : 10,
          // 焦点环不在顶栏处裁剪，而是绘制在顶栏上方，
          // 确保紧贴顶栏下方的窗口依然能显示完整的边框。
          boxShadow: FOCUS_RING_SHADOW,
          // 位置改用合成器属性 transform: translate3d 过渡，避免全屏透明置顶层逐帧触发 Layout + Paint。
          transition: shouldTransition
            ? 'transform 90ms var(--desk-ease-out), width 90ms var(--desk-ease-out), height 90ms var(--desk-ease-out)'
            : 'none',
        }}
      />
    </div>
  )
}
