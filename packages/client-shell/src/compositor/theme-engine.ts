import type { ThemeTokens } from '@superagent/shared'

type ThemeListener = (tokens: ThemeTokens) => void

interface ViewTransitionLike {
  finished: Promise<void>
  ready: Promise<void>
  updateCallbackDone: Promise<void>
}

type StartViewTransition = (callback: () => void) => ViewTransitionLike

export interface ApplyThemeOptions {
  /**
   * Cross-fade the whole document with the View Transitions API.
   * Use for preset switches; keep it off for initial load and live token sliders.
   */
  animate?: boolean
}

const listeners = new Set<ThemeListener>()
let lastKey: string | null = null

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
      // ignore
    }
  }
}

export function applyThemeToDocument(tokens: ThemeTokens, opts: ApplyThemeOptions = {}): void {
  // The host echoes every theme change back to the sender; skip the duplicate so a
  // preset switch animates once instead of twice.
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
      // A skipped or interrupted transition rejects; that is not an error here.
      transition.finished.catch(() => undefined)
      transition.ready.catch(() => undefined)
      transition.updateCallbackDone.catch(() => undefined)
      return
    } catch {
      // Fall through to an instant swap.
    }
  }

  applyTokens(tokens)
}

export function subscribeThemeBroadcast(fn: ThemeListener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
