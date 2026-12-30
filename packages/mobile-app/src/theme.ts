import {
  THEME_COMPAT_ALIASES,
  THEME_PRESETS,
  resolveThemePresetForMode,
  type ThemeMode,
  type ThemePresetId,
} from '@superagent/shared'

/**
 * 把 `@superagent/shared` 的主题预设写入文档根节点。
 *
 * 移动端不再在 `styles.css` 里维护第二份 Token 副本——预设是唯一真源，
 * 桌面端与移动端因此共享同一套表面 / 描边 / 圆角 / 阴影 / 语义色。
 */
export function applyMobileTheme(mode: ThemeMode): ThemePresetId {
  const prefersDark =
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches)
  const presetId = resolveThemePresetForMode(mode, prefersDark)

  if (typeof document === 'undefined') return presetId
  const root = document.documentElement
  if (!root) return presetId

  root.dataset.deskTheme = presetId
  const entries = { ...THEME_PRESETS[presetId], ...THEME_COMPAT_ALIASES }
  for (const [key, value] of Object.entries(entries)) {
    if (key.startsWith('--desk-') && typeof value === 'string') {
      root.style.setProperty(key, value)
    }
  }
  return presetId
}
