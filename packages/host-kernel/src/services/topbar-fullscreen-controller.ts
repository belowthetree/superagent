import type { SecondaryTopbarMode, SimpleRect } from '@superagent/shared'
import { ABN_FULLSCREENAPP } from './win32-constants'

export const TOPBAR_FULLSCREEN_POLL_INTERVAL_MS = 400
export const TOPBAR_FULLSCREEN_SETTLE_DELAY_MS = 80

export function parseAppBarNotificationCode(
  wParam: Buffer | number | bigint | null | undefined
): number {
  if (wParam === null || wParam === undefined) return 0
  if (Buffer.isBuffer(wParam)) {
    return wParam.length >= 4 ? wParam.readUInt32LE(0) : 0
  }
  if (typeof wParam === 'bigint') {
    return Number(wParam & 0xffffffffn)
  }
  if (typeof wParam === 'number' && Number.isFinite(wParam)) {
    return wParam >>> 0
  }
  return 0
}

export interface TopbarFullscreenWindowLike {
  isDestroyed(): boolean
  isVisible(): boolean
  hide(): void
  showInactive(): void
  setAlwaysOnTop(flag: boolean, level?: string): void
}

export interface TopbarFullscreenBundleLike {
  readonly displayId: string
  readonly topbarMode: SecondaryTopbarMode
  readonly topbarWindow: TopbarFullscreenWindowLike | null
  topbarSuppressedByFullscreen: boolean
  clearEnforceTimer(): void
}

export interface TopbarFullscreenControllerDeps {
  isEnabled(): boolean
  isStatusbarEnabled(): boolean
  listBundles(): Iterable<TopbarFullscreenBundleLike>
  isShellWorkAreaActiveOnDisplay(displayId: string): boolean
  getDisplayBoundsPx(displayId: string): SimpleRect | null
  isDisplayCoveredByFullscreenWindow(boundsPx: SimpleRect): boolean
  onRestoreTopbar(bundle: TopbarFullscreenBundleLike): void
  onFullscreenSignal?: () => void
  pollIntervalMs?: number
  settleDelayMs?: number
}

export class TopbarFullscreenController {
  private pollTimer: NodeJS.Timeout | null = null
  private settleTimer: NodeJS.Timeout | null = null
  private readonly pollIntervalMs: number
  private readonly settleDelayMs: number

  constructor(private readonly deps: TopbarFullscreenControllerDeps) {
    this.pollIntervalMs = deps.pollIntervalMs ?? TOPBAR_FULLSCREEN_POLL_INTERVAL_MS
    this.settleDelayMs = deps.settleDelayMs ?? TOPBAR_FULLSCREEN_SETTLE_DELAY_MS
  }

  sync(): boolean {
    const enabled = this.deps.isEnabled() && this.deps.isStatusbarEnabled()
    let changed = false
    for (const bundle of this.deps.listBundles()) {
      const win = bundle.topbarWindow
      if (!win || win.isDestroyed()) {
        bundle.topbarSuppressedByFullscreen = false
        continue
      }
      if (!enabled || bundle.topbarMode === 'none') {
        bundle.topbarSuppressedByFullscreen = false
        continue
      }
      const boundsPx = this.deps.getDisplayBoundsPx(bundle.displayId)
      const suppressed = Boolean(
        boundsPx &&
          !this.deps.isShellWorkAreaActiveOnDisplay(bundle.displayId) &&
          this.deps.isDisplayCoveredByFullscreenWindow(boundsPx)
      )
      if (suppressed) {
        if (!bundle.topbarSuppressedByFullscreen) {
          bundle.topbarSuppressedByFullscreen = true
          bundle.clearEnforceTimer()
          win.hide()
          changed = true
        } else if (win.isVisible()) {
          bundle.clearEnforceTimer()
          win.hide()
        }
      } else if (bundle.topbarSuppressedByFullscreen) {
        bundle.topbarSuppressedByFullscreen = false
        this.deps.onRestoreTopbar(bundle)
        changed = true
      }
    }
    return changed
  }

  handleAppBarMessage(wParam: Buffer | number | bigint | null | undefined): boolean {
    if (parseAppBarNotificationCode(wParam) !== ABN_FULLSCREENAPP) {
      return false
    }
    this.sync()
    this.deps.onFullscreenSignal?.()
    if (this.settleTimer) {
      clearTimeout(this.settleTimer)
    }
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      this.sync()
      this.deps.onFullscreenSignal?.()
    }, this.settleDelayMs)
    this.settleTimer.unref?.()
    return true
  }

  syncPoll(): void {
    let hasLiveTopbar = false
    if (this.deps.isEnabled() && this.deps.isStatusbarEnabled()) {
      for (const bundle of this.deps.listBundles()) {
        if (
          bundle.topbarMode !== 'none' &&
          bundle.topbarWindow &&
          !bundle.topbarWindow.isDestroyed()
        ) {
          hasLiveTopbar = true
          break
        }
      }
    }
    if (!hasLiveTopbar) {
      if (this.pollTimer) {
        clearInterval(this.pollTimer)
        this.pollTimer = null
      }
      return
    }
    if (this.pollTimer) return
    this.pollTimer = setInterval(() => {
      if (!this.deps.isEnabled()) {
        this.syncPoll()
        return
      }
      this.sync()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    if (this.settleTimer) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
  }
}
