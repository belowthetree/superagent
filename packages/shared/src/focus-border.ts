import type { SimpleRect } from './scene-schema'

export interface FocusBorderOverlayLayout {
  rect: SimpleRect
  topClipDip: number
}

/**
 * 将物理像素的 Win32 可见窗口框架矩形转换为相对于 `overlayWindow` 实际物理原点的局部 DIP 坐标
 * （处理混合 DPI 多显示器下 `boundsPx.x !== boundsDip.x * scaleFactor`，以及 Windows AppBar 区域限制下
 * Chromium 可能将 `overlayWindow` 置于 y = topBarHeightDip 而非显示器物理顶边的情况）。
 * 对于屏幕外或过小的窗口返回 null。
 */
export function computeFocusBorderOverlayLayout(
  rectPx: SimpleRect,
  displayBoundsDip: SimpleRect,
  overlayBoundsPx: SimpleRect,
  scaleFactor: number,
  topBarHeightDip = 40,
  displayBoundsPx?: SimpleRect
): FocusBorderOverlayLayout | null {
  const sf = scaleFactor > 0 && Number.isFinite(scaleFactor) ? scaleFactor : 1
  if (rectPx.w / sf < 80 || rectPx.h / sf < 60) return null

  // 优先使用权威 Win32 显示器物理边界；缺省时由同屏 overlayBoundsPx 底边反推物理边界，
  // 绝不用跨屏累加的 displayBoundsDip.x/y 乘以当前屏 scaleFactor。
  const dispPxW =
    displayBoundsPx && displayBoundsPx.w > 0
      ? displayBoundsPx.w
      : Math.round(displayBoundsDip.w * sf)
  const dispPxH =
    displayBoundsPx && displayBoundsPx.h > 0
      ? displayBoundsPx.h
      : Math.round(displayBoundsDip.h * sf)
  const dispLeftPx = displayBoundsPx
    ? displayBoundsPx.x
    : overlayBoundsPx.w > 0
      ? overlayBoundsPx.x
      : Math.round(displayBoundsDip.x * sf)
  const dispTopPx = displayBoundsPx
    ? displayBoundsPx.y
    : overlayBoundsPx.h > 0
      ? overlayBoundsPx.y + overlayBoundsPx.h - dispPxH
      : Math.round(displayBoundsDip.y * sf)
  const dispRightPx = dispLeftPx + dispPxW
  const dispBottomPx = dispTopPx + dispPxH

  const interLeftPx = Math.max(dispLeftPx, rectPx.x)
  const interTopPx = Math.max(dispTopPx, rectPx.y)
  const interRightPx = Math.min(dispRightPx, rectPx.x + rectPx.w)
  const interBottomPx = Math.min(dispBottomPx, rectPx.y + rectPx.h)

  const interW = (interRightPx - interLeftPx) / sf
  const interH = (interBottomPx - interTopPx) / sf
  if (interW < 80 || interH < 60) return null

  const topClipDip = Math.max(
    0,
    Math.round((dispTopPx + topBarHeightDip * sf - overlayBoundsPx.y) / sf)
  )

  return {
    rect: {
      x: Math.round((interLeftPx - overlayBoundsPx.x) / sf),
      y: Math.round((interTopPx - overlayBoundsPx.y) / sf),
      w: Math.round(interW),
      h: Math.round(interH),
    },
    topClipDip,
  }
}

/**
 * 便捷封装，假设 overlayWindow 的原点位于 displayBoundsDip.x/y。
 */
export function computeFocusBorderDipRect(
  rectPx: SimpleRect,
  displayBoundsDip: SimpleRect,
  scaleFactor: number,
  topInsetDip = 40
): SimpleRect | null {
  const sf = scaleFactor > 0 && Number.isFinite(scaleFactor) ? scaleFactor : 1
  const layout = computeFocusBorderOverlayLayout(
    rectPx,
    displayBoundsDip,
    {
      x: Math.round(displayBoundsDip.x * sf),
      y: Math.round(displayBoundsDip.y * sf),
      w: Math.round(displayBoundsDip.w * sf),
      h: Math.round(displayBoundsDip.h * sf),
    },
    sf,
    topInsetDip
  )
  return layout?.rect ?? null
}
