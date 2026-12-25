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
          left,
          top,
          width,
          height,
          boxSizing: 'border-box',
          borderRadius: state.isMaximized ? 0 : 10,
          // 焦点环不在顶栏处裁剪，而是绘制在顶栏上方，
          // 确保紧贴顶栏下方的窗口依然能显示完整的边框。
          boxShadow: FOCUS_RING_SHADOW,
          // 刻意设为 90ms：焦点框需要紧跟所追踪的窗口移动，
          // 因此比 --desk-duration-fast 更快，同时复用外壳的缓动曲线。
          transition: shouldTransition
            ? 'left 90ms var(--desk-ease-out), top 90ms var(--desk-ease-out), width 90ms var(--desk-ease-out), height 90ms var(--desk-ease-out)'
            : 'none',
        }}
      />
    </div>
  )
}
