import type { AppearanceConfig, ThemeTokens } from '@superagent/shared'
import {
  APPEARANCE_FONT_SIZE_MAX,
  APPEARANCE_FONT_SIZE_MIN,
  ICON_COLOR_CSS,
} from '@superagent/shared'

type ThemeListener = (tokens: ThemeTokens) => void

interface ViewTransitionLike {
  finished: Promise<void>
  ready: Promise<void>
  updateCallbackDone: Promise<void>
}

type StartViewTransition = (callback: () => void) => ViewTransitionLike

export interface ApplyThemeOptions {
  /**
   * 使用 View Transitions API 对整个文档进行交叉淡入淡出。
   * 仅在切换预设时开启；首次加载与实时拖动 Token 滑块时请关闭。
   */
  animate?: boolean
}

const listeners = new Set<ThemeListener>()
let lastKey: string | null = null

const ICON_COLOR_STYLE_ID = 'desk-icon-colors'

/**
 * 注入图标语义配色（单一真源是 shared 的 `ICON_COLOR_CSS`）。
 *
 * 幂等：所有壳层窗口共用同一份规则，重复调用不会重复插入；
 * 规则只依赖主题 token，因此切换主题时无需重新注入。
 */
export function ensureIconColorStyle(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(ICON_COLOR_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = ICON_COLOR_STYLE_ID
  style.textContent = ICON_COLOR_CSS
  document.head.appendChild(style)
}

function getStartViewTransition(): StartViewTransition | null {
  const doc = document as Document & { startViewTransition?: StartViewTransition }
  return typeof doc.startViewTransition === 'function' ? doc.startViewTransition.bind(doc) : null
}

function prefersReducedMotion(): boolean {
  return (
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function applyTokens(tokens: ThemeTokens): void {
  const root = document.documentElement
  if (!root) return
  root.dataset.deskTheme = tokens.presetId
  for (const [key, value] of Object.entries(tokens)) {
    if (key.startsWith('--desk-') && typeof value === 'string') {
      root.style.setProperty(key, value)
    }
  }
  for (const fn of listeners) {
    try {
      fn(tokens)
    } catch {
      // 忽略
    }
  }
}

export function applyThemeToDocument(tokens: ThemeTokens, opts: ApplyThemeOptions = {}): void {
  // 图标配色与主题无关，只需保证首帧前注入一次。
  ensureIconColorStyle()

  // 宿主会将每次主题变更回显给发送方；跳过重复值，确保预设切换只播放一次动画。
  const key = JSON.stringify(tokens)
  if (key === lastKey) return
  lastKey = key

  const canAnimate =
    opts.animate !== false &&
    document.visibilityState === 'visible' &&
    !prefersReducedMotion()
  const start = canAnimate ? getStartViewTransition() : null

  if (start) {
    try {
      const transition = start(() => applyTokens(tokens))
      // 被跳过或中断的过渡会 reject；此处不算错误。
      transition.finished.catch(() => undefined)
      transition.ready.catch(() => undefined)
      transition.updateCallbackDone.catch(() => undefined)
      return
    } catch {
      // 降级为立即切换。
    }
  }

  applyTokens(tokens)
}

export function themeTokensToCssVars(tokens: ThemeTokens): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const [key, value] of Object.entries(tokens)) {
    if (key.startsWith('--desk-') && typeof value === 'string') {
      vars[key] = value
    }
  }
  return vars
}

export function subscribeThemeBroadcast(fn: ThemeListener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export function applyAppearanceToDocument(
  appearance: Pick<AppearanceConfig, 'fontSize'>,
  opts?: { scaleRootRem?: boolean }
): void {
  const root = document.documentElement
  if (!root) return
  const raw = typeof appearance?.fontSize === 'number' && Number.isFinite(appearance.fontSize)
    ? appearance.fontSize
    : 13
  const size = Math.min(APPEARANCE_FONT_SIZE_MAX, Math.max(APPEARANCE_FONT_SIZE_MIN, Math.round(raw)))
  root.style.setProperty('--desk-font-size', `${size}px`)
  root.style.setProperty('--desk-font-scale', (size / 13).toFixed(4))
  if (opts?.scaleRootRem !== false) {
    root.style.fontSize = `${Math.round(((16 * size) / 13) * 100) / 100}px`
  }
}
