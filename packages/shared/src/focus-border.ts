import type { SimpleRect } from './scene-schema'

export interface FocusBorderOverlayLayout {
  rect: SimpleRect
  topClipDip: number
}

/**
 * 将物理像素的 Win32 可见窗口框架矩形转换为相对于 `overlayWindow` 实际物理原点的坐标
 * （处理 Windows AppBar 区域限制下 Chromium 可能将 `overlayWindow` 置于 y = topBarHeightDip 而非 y = 0 的情况）。
 * 对于屏幕外或过小的窗口返回 null。
 */
export function computeFocusBorderOverlayLayout(
  rectPx: SimpleRect,
  displayBoundsDip: SimpleRect,
  overlayBoundsPx: SimpleRect,
  scaleFactor: number,
  topBarHeightDip = 40
): FocusBorderOverlayLayout | null {
  const sf = scaleFactor > 0 && Number.isFinite(scaleFactor) ? scaleFactor : 1
  const xDip = rectPx.x / sf
  const yDip = rectPx.y / sf
  const wDip = rectPx.w / sf
  const hDip = rectPx.h / sf

  if (wDip < 80 || hDip < 60) return null

  const dispLeft = displayBoundsDip.x
  const dispTop = displayBoundsDip.y
  const dispRight = displayBoundsDip.x + displayBoundsDip.w
  const dispBottom = displayBoundsDip.y + displayBoundsDip.h

  const interLeft = Math.max(dispLeft, xDip)
  const interTop = Math.max(dispTop, yDip)
  const interRight = Math.min(dispRight, xDip + wDip)
  const interBottom = Math.min(dispBottom, yDip + hDip)

  const interW = interRight - interLeft
  const interH = interBottom - interTop
  if (interW < 80 || interH < 60) return null

  const overlayOriginXDip = overlayBoundsPx.x / sf
  const overlayOriginYDip = overlayBoundsPx.y / sf
  const topClipDip = Math.max(0, Math.round(dispTop + topBarHeightDip - overlayOriginYDip))

  return {
    rect: {
      x: Math.round(interLeft - overlayOriginXDip),
      y: Math.round(interTop - overlayOriginYDip),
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
