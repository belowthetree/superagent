import type { ThemeTokens } from '@superagent/shared'

type ThemeListener = (tokens: ThemeTokens) => void

const listeners = new Set<ThemeListener>()

export function applyThemeToDocument(tokens: ThemeTokens): void {
  const root = document.documentElement
  if (!root) return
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

export function subscribeThemeBroadcast(fn: ThemeListener): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
