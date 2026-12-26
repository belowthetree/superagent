export interface BlankDesktopPressState {
  x: number
  y: number
  suppressShowDesktop: boolean
}

export interface BlankDesktopPressInput {
  button: number
  isBlankTarget: boolean
  isDragging: boolean
  editMode: boolean
  hasModalOrOverlay: boolean
  now: number
  lastOverlayClosedAt: number
  inDesktopPhase: boolean
  hadWidgetSelection: boolean
  hadIframeFocus: boolean
}

export interface BlankDesktopPressDecision {
  trackPress: boolean
  suppressShowDesktop: boolean
  shouldClearSelection: boolean
  shouldBlurIframe: boolean
}

export const OVERLAY_DISMISS_GRACE_MS = 350
export const BLANK_CLICK_DRAG_THRESHOLD_PX = 6
export const BLANK_CLICK_COOLDOWN_MS = 300

export function evaluateBlankDesktopPress(
  input: BlankDesktopPressInput
): BlankDesktopPressDecision {
  if (!input.isBlankTarget) {
    return {
      trackPress: false,
      suppressShowDesktop: true,
      shouldClearSelection: false,
      shouldBlurIframe: false,
    }
  }

  const shouldClearSelection = true
  const shouldBlurIframe = input.hadIframeFocus
  const trackPress = input.button === 0 && !input.isDragging
  const recentlyClosedOverlay =
    input.lastOverlayClosedAt > 0 && input.now - input.lastOverlayClosedAt < OVERLAY_DISMISS_GRACE_MS

  const suppressShowDesktop =
    !trackPress ||
    input.editMode ||
    input.hasModalOrOverlay ||
    recentlyClosedOverlay ||
    (input.inDesktopPhase && (input.hadWidgetSelection || input.hadIframeFocus))

  return {
    trackPress,
    suppressShowDesktop,
    shouldClearSelection,
    shouldBlurIframe,
  }
}

export function shouldCommitBlankDesktopClick(
  press: BlankDesktopPressState | null,
  release: { x: number; y: number; isBlankTarget: boolean; isDragging: boolean },
  now: number,
  lastTriggerAt: number
): boolean {
  if (!press || press.suppressShowDesktop || !release.isBlankTarget || release.isDragging) {
    return false
  }
  if (Math.hypot(release.x - press.x, release.y - press.y) > BLANK_CLICK_DRAG_THRESHOLD_PX) {
    return false
  }
  if (lastTriggerAt > 0 && now - lastTriggerAt < BLANK_CLICK_COOLDOWN_MS) {
    return false
  }
  return true
}
