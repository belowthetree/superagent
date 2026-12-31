import {
  ICON_COLOR_CSS,
  THEME_COMPAT_ALIASES,
  THEME_PRESETS,
  isDarkThemePreset,
  resolveThemePresetForMode,
  type ThemeMode,
  type ThemePresetId,
} from '@superagent/shared'
import { syncNativeSystemBars } from './lib/native-bridge'

const ICON_COLOR_STYLE_ID = 'desk-icon-colors'

/** 注入图标语义配色（单一真源是 shared 的 `ICON_COLOR_CSS`），幂等。 */
function ensureIconColorStyle(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(ICON_COLOR_STYLE_ID)) return
  const style = document.createElement('style')
  style.id = ICON_COLOR_STYLE_ID
  style.textContent = ICON_COLOR_CSS
  document.head.appendChild(style)
}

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

  ensureIconColorStyle()

  root.dataset.deskTheme = presetId
  const entries = { ...THEME_PRESETS[presetId], ...THEME_COMPAT_ALIASES }
  for (const [key, value] of Object.entries(entries)) {
    if (key.startsWith('--desk-') && typeof value === 'string') {
      root.style.setProperty(key, value)
    }
  }
  void syncNativeSystemBars(
    isDarkThemePreset(presetId),
    THEME_PRESETS[presetId]['--desk-bg-surface']
  )
  return presetId
}
