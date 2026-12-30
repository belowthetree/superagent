import type { z } from 'zod'
import type { DisplayMetrics } from './display'
import type { GridConfigSchema, SceneGraphSchema, SceneNodeSchema } from './schemas'
import {
  DEFAULT_LOCALE_MODE,
  normalizeLocaleMode,
  type LocaleMode,
  type SupportedLocale,
} from './i18n'

export type CanvasLayoutMode = 'grid' | 'free' | 'tiling' | 'monocle'

export type LayoutMode = CanvasLayoutMode | 'agent-deck'

export type ThemePresetId = 'flat-light' | 'flat-dark'

/**
 * v6 及更早场景使用的预设 id。
 * 仅用于场景迁移（逐键 diff 出用户自定义值），不再对外暴露为可选主题。
 */
export type LegacyThemePresetId = 'neumorph-light' | 'neumorph-dark' | 'glass-dark' | 'glass-light'

export type ThemeMode = 'light' | 'dark' | 'system'

export interface AppearanceConfig {
  themeMode: ThemeMode
  fontSize: number
  locale: LocaleMode
}

export interface AppearanceState extends AppearanceConfig {
  systemDark: boolean
  effectiveTheme: 'light' | 'dark'
  systemLocale: string
  effectiveLocale: SupportedLocale
}

export const APPEARANCE_FONT_SIZE_MIN = 11
export const APPEARANCE_FONT_SIZE_MAX = 18

export const DEFAULT_APPEARANCE_CONFIG: AppearanceConfig = {
  themeMode: 'light',
  fontSize: 13,
  locale: DEFAULT_LOCALE_MODE,
}

export function isDarkThemePreset(presetId: ThemePresetId): boolean {
  return presetId === 'flat-dark'
}

export function normalizeAppearanceConfig(
  raw?: Partial<AppearanceConfig> | null
): AppearanceConfig {
  const modeRaw = raw?.themeMode
  const themeMode: ThemeMode =
    modeRaw === 'light' || modeRaw === 'dark' || modeRaw === 'system'
      ? modeRaw
      : DEFAULT_APPEARANCE_CONFIG.themeMode
  const sizeRaw = raw?.fontSize
  const fontSize =
    typeof sizeRaw === 'number' && Number.isFinite(sizeRaw)
      ? Math.min(APPEARANCE_FONT_SIZE_MAX, Math.max(APPEARANCE_FONT_SIZE_MIN, Math.round(sizeRaw)))
      : DEFAULT_APPEARANCE_CONFIG.fontSize
  const locale = normalizeLocaleMode(raw?.locale)
  return { themeMode, fontSize, locale }
}

/**
 * 把「跟随系统 / 浅色 / 深色」的外观模式解析为具体预设。
 *
 * 扁平化改造后只剩两套预设，因此 `currentPreset` 不再影响结果；
 * 保留该参数以兼容既有调用方。
 */
export function resolveThemePresetForMode(
  mode: ThemeMode,
  systemPrefersDark: boolean,
  currentPreset?: ThemePresetId
): ThemePresetId {
  void currentPreset
  const wantDark = mode === 'dark' || (mode === 'system' && systemPrefersDark)
  return wantDark ? 'flat-dark' : 'flat-light'
}

export interface ThemeTokens {
  presetId: ThemePresetId
  '--desk-bg-wallpaper': string
  '--desk-bg-sunken': string
  '--desk-bg-surface': string
  '--desk-bg-surface-strong': string
  '--desk-bg-solid': string
  '--desk-bg-card-solid': string
  '--desk-bg-field-solid': string
  '--desk-bg-control': string
  '--desk-bg-raised': string
  '--desk-bg-overlay': string
  '--desk-bg-hover': string
  '--desk-bg-active': string
  '--desk-scrim': string
  '--desk-radius': string
  '--desk-radius-xs': string
  '--desk-radius-sm': string
  '--desk-radius-lg': string
  '--desk-border': string
  '--desk-border-strong': string
  '--desk-border-active': string
  '--desk-separator': string
  '--desk-text-primary': string
  '--desk-text-secondary': string
  '--desk-text-tertiary': string
  '--desk-text-disabled': string
  '--desk-text-on-accent': string
  '--desk-text-on-danger': string
  '--desk-accent': string
  '--desk-accent-soft': string
  '--desk-danger': string
  '--desk-danger-soft': string
  '--desk-warning': string
  '--desk-warning-soft': string
  '--desk-success': string
  '--desk-success-soft': string
  '--desk-info': string
  '--desk-info-soft': string
  '--desk-shadow-1': string
  '--desk-shadow-2': string
  '--desk-code-bg': string
  '--desk-font-family': string
}

/**
 * 桌面主题预设（扁平化改造后仅保留两套）。
 *
 * 设计语言：纯色不透明表面 + 1px 描边表达层级，阴影只给真正悬浮的浮层（3 档 elevation），
 * 界面 90% 无彩色，彩色仅用于语义状态（danger / warning / success / info）。
 * 强调色为石墨近黑（浅色 `#16181d` / 深色 `#eceef2`），深色下 `--desk-text-on-accent` 反转。
 */
export const THEME_PRESETS: Record<ThemePresetId, ThemeTokens> = {
  'flat-light': {
    presetId: 'flat-light',
    '--desk-bg-wallpaper': '#f6f7f9',
    '--desk-bg-sunken': '#f6f7f9',
    '--desk-bg-surface': '#ffffff',
    '--desk-bg-surface-strong': '#ffffff',
    '--desk-bg-solid': '#ffffff',
    '--desk-bg-card-solid': '#fafbfc',
    '--desk-bg-field-solid': '#f2f3f5',
    '--desk-bg-control': '#f2f3f5',
    '--desk-bg-raised': '#ffffff',
    '--desk-bg-overlay': '#ffffff',
    '--desk-bg-hover': 'rgba(15, 23, 42, 0.04)',
    '--desk-bg-active': 'rgba(15, 23, 42, 0.08)',
    '--desk-scrim': 'rgba(15, 23, 42, 0.24)',
    '--desk-radius': '10px',
    '--desk-radius-xs': '6px',
    '--desk-radius-sm': '8px',
    '--desk-radius-lg': '14px',
    '--desk-border': 'rgba(15, 23, 42, 0.08)',
    '--desk-border-strong': 'rgba(15, 23, 42, 0.16)',
    '--desk-border-active': 'rgba(22, 24, 29, 0.72)',
    '--desk-separator': 'rgba(15, 23, 42, 0.06)',
    '--desk-text-primary': '#16181d',
    '--desk-text-secondary': 'rgba(22, 24, 29, 0.62)',
    '--desk-text-tertiary': 'rgba(22, 24, 29, 0.42)',
    '--desk-text-disabled': 'rgba(22, 24, 29, 0.28)',
    '--desk-text-on-accent': '#ffffff',
    '--desk-text-on-danger': '#ffffff',
    '--desk-accent': '#16181d',
    '--desk-accent-soft': 'rgba(22, 24, 29, 0.06)',
    '--desk-danger': '#e5484d',
    '--desk-danger-soft': 'rgba(229, 72, 77, 0.10)',
    '--desk-warning': '#d97706',
    '--desk-warning-soft': 'rgba(217, 119, 6, 0.12)',
    '--desk-success': '#1f9d55',
    '--desk-success-soft': 'rgba(31, 157, 85, 0.12)',
    '--desk-info': '#2f6fed',
    '--desk-info-soft': 'rgba(47, 111, 237, 0.10)',
    '--desk-shadow-1': '0 1px 2px rgba(15, 23, 42, 0.04), 0 8px 24px rgba(15, 23, 42, 0.06)',
    '--desk-shadow-2': '0 2px 4px rgba(15, 23, 42, 0.04), 0 24px 60px rgba(15, 23, 42, 0.12)',
    '--desk-code-bg': '#f6f7f9',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
  'flat-dark': {
    presetId: 'flat-dark',
    '--desk-bg-wallpaper': '#0f1115',
    '--desk-bg-sunken': '#0f1115',
    '--desk-bg-surface': '#17191e',
    '--desk-bg-surface-strong': '#1c1f25',
    '--desk-bg-solid': '#17191e',
    '--desk-bg-card-solid': '#1c1f25',
    '--desk-bg-field-solid': '#23262d',
    '--desk-bg-control': '#23262d',
    '--desk-bg-raised': '#1c1f25',
    '--desk-bg-overlay': '#1c1f25',
    '--desk-bg-hover': 'rgba(255, 255, 255, 0.05)',
    '--desk-bg-active': 'rgba(255, 255, 255, 0.10)',
    '--desk-scrim': 'rgba(0, 0, 0, 0.5)',
    '--desk-radius': '10px',
    '--desk-radius-xs': '6px',
    '--desk-radius-sm': '8px',
    '--desk-radius-lg': '14px',
    '--desk-border': 'rgba(255, 255, 255, 0.08)',
    '--desk-border-strong': 'rgba(255, 255, 255, 0.16)',
    '--desk-border-active': 'rgba(236, 238, 242, 0.7)',
    '--desk-separator': 'rgba(255, 255, 255, 0.06)',
    '--desk-text-primary': '#eceef2',
    '--desk-text-secondary': 'rgba(236, 238, 242, 0.62)',
    '--desk-text-tertiary': 'rgba(236, 238, 242, 0.40)',
    '--desk-text-disabled': 'rgba(236, 238, 242, 0.26)',
    '--desk-text-on-accent': '#16181d',
    '--desk-text-on-danger': '#16181d',
    '--desk-accent': '#eceef2',
    '--desk-accent-soft': 'rgba(236, 238, 242, 0.08)',
    '--desk-danger': '#f2555a',
    '--desk-danger-soft': 'rgba(242, 85, 90, 0.14)',
    '--desk-warning': '#f0b429',
    '--desk-warning-soft': 'rgba(240, 180, 41, 0.14)',
    '--desk-success': '#3ecf8e',
    '--desk-success-soft': 'rgba(62, 207, 142, 0.14)',
    '--desk-info': '#5b8dff',
    '--desk-info-soft': 'rgba(91, 141, 255, 0.16)',
    '--desk-shadow-1': '0 1px 2px rgba(0, 0, 0, 0.30), 0 8px 24px rgba(0, 0, 0, 0.28)',
    '--desk-shadow-2': '0 2px 4px rgba(0, 0, 0, 0.30), 0 24px 60px rgba(0, 0, 0, 0.45)',
    '--desk-code-bg': '#15171e',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
}

type LegacyTokenMap = Record<string, string>

/**
 * 已废弃 Token 的兼容别名。
 *
 * 第三方 `.deskp` 插件可能仍在读取新拟物材质变量；扁平化后它们统一解析为扁平值或 `none`，
 * 保证旧插件不至于渲染出空白或报错。计划在下个大版本移除。
 */
export const THEME_COMPAT_ALIASES: Record<string, string> = {
  '--desk-shadow': 'var(--desk-shadow-1)',
  '--desk-shadow-lifted': 'var(--desk-shadow-2)',
  '--desk-material': 'none',
  '--desk-shadow-sm': 'none',
  '--desk-shadow-inset': 'none',
  '--desk-shadow-inset-sm': 'none',
  '--desk-surface-convex': 'initial',
  '--desk-blur': '0px',
}

/**
 * 与外观无关的静态 Token（排版 / 间距 / 动效 / 焦点环）。
 *
 * 有意不放进 `ThemeTokens`：它们描述的是节奏与尺度而非外观，切换主题时绝不应改变。
 *
 * 存在的原因：沙箱插件（Tier 1 / Tier 2 iframe）拿不到宿主的 `styles.css`，
 * 只能拿到 `protocol.ts` 注入的 `:root` 变量。若不注入这些静态 Token，
 * AI 生成的挂件一旦引用 `var(--desk-fs-*)` / `var(--desk-duration-*)` 等就会**静默失效**（不报错）。
 *
 * 取值与 `packages/client-shell/src/styles.css` 的 `:root` 保持一致，
 * 由 `tests/flat-ui-guard.test.ts` 断言防止漂移；移动端字号档位有意更大，不在此列。
 */
export const THEME_STATIC_TOKENS: Record<string, string> = {
  '--desk-font-size': '13px',
  '--desk-font-scale': '1',
  '--desk-fs-xs': 'calc(10.5px * var(--desk-font-scale, 1))',
  '--desk-fs-sm': 'calc(11.5px * var(--desk-font-scale, 1))',
  '--desk-fs-base': 'calc(12.5px * var(--desk-font-scale, 1))',
  '--desk-fs-md': 'calc(13.5px * var(--desk-font-scale, 1))',
  '--desk-fs-lg': 'calc(15px * var(--desk-font-scale, 1))',
  '--desk-fs-xl': 'calc(18px * var(--desk-font-scale, 1))',
  '--desk-fs-code': 'calc(11.5px * var(--desk-font-scale, 1))',

  '--desk-lh-tight': '1.25',
  '--desk-lh-base': '1.5',
  '--desk-lh-relaxed': '1.7',

  '--desk-fw-regular': '400',
  '--desk-fw-medium': '500',
  '--desk-fw-semibold': '600',

  '--desk-space-1': '4px',
  '--desk-space-2': '8px',
  '--desk-space-3': '12px',
  '--desk-space-4': '16px',
  '--desk-space-5': '24px',
  '--desk-space-6': '32px',

  '--desk-shadow-none': 'none',
  '--desk-focus-ring': '0 0 0 3px color-mix(in srgb, var(--desk-accent) 50%, transparent)',
  '--desk-focus-border': 'var(--desk-warning)',

  '--desk-ease-out': 'cubic-bezier(0.2, 0.9, 0.2, 1)',
  '--desk-ease-in': 'cubic-bezier(0.4, 0, 1, 1)',
  '--desk-ease-standard': 'cubic-bezier(0.2, 0, 0, 1)',
  '--desk-duration-fast': '120ms',
  '--desk-duration-base': '180ms',
  '--desk-duration-slow': '260ms',
}

/**
 * v6 及更早的四套预设，冻结为只读常量。
 * 仅供 `upgradeToFlatTheme()` 逐键 diff 使用：存储值等于这里的默认值即视为「用户未改动」，
 * 可安全替换为新预设值；否则保留用户自定义值。
 */
const LEGACY_PRESET_TOKENS: Record<LegacyThemePresetId, LegacyTokenMap> = {
  'neumorph-light': {
    presetId: 'neumorph-light',
    '--desk-bg-wallpaper': 'linear-gradient(145deg, #f1f5fa 0%, #e6ebf2 52%, #d5dde8 100%)',
    '--desk-bg-surface': '#e6ebf2',
    '--desk-bg-surface-strong': '#e8edf4',
    '--desk-bg-control': '#e6ebf2',
    '--desk-bg-hover': 'rgba(255, 255, 255, 0.36)',
    '--desk-bg-active': 'rgba(163, 177, 198, 0.24)',
    '--desk-bg-raised': '#eef2f7',
    '--desk-scrim': 'rgba(224, 231, 240, 0.56)',
    '--desk-blur': '0px',
    '--desk-radius': '22px',
    '--desk-radius-sm': '12px',
    '--desk-border': 'rgba(255, 255, 255, 0.58)',
    '--desk-border-active': 'rgba(59, 110, 245, 0.8)',
    '--desk-separator': 'rgba(163, 177, 198, 0.32)',
    '--desk-text-primary': '#242d3d',
    '--desk-text-secondary': '#66748a',
    '--desk-text-on-accent': '#ffffff',
    '--desk-accent': '#3b6ef5',
    '--desk-accent-soft': 'rgba(59, 110, 245, 0.14)',
    '--desk-danger': '#e5484d',
    '--desk-danger-soft': 'rgba(229, 72, 77, 0.12)',
    '--desk-warning': '#d97706',
    '--desk-warning-soft': 'rgba(217, 119, 6, 0.14)',
    '--desk-success': '#1f9d55',
    '--desk-success-soft': 'rgba(31, 157, 85, 0.14)',
    '--desk-shadow':
      '10px 10px 22px rgba(163, 177, 198, 0.58), -10px -10px 22px rgba(255, 255, 255, 0.88)',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
  'neumorph-dark': {
    presetId: 'neumorph-dark',
    '--desk-bg-wallpaper': 'linear-gradient(145deg, #282d38 0%, #232730 52%, #1d2129 100%)',
    '--desk-bg-surface': '#232730',
    '--desk-bg-surface-strong': '#252a34',
    '--desk-bg-control': '#232730',
    '--desk-bg-hover': 'rgba(255, 255, 255, 0.05)',
    '--desk-bg-active': 'rgba(0, 0, 0, 0.22)',
    '--desk-bg-raised': '#2a2f3a',
    '--desk-scrim': 'rgba(15, 18, 24, 0.62)',
    '--desk-blur': '0px',
    '--desk-radius': '22px',
    '--desk-radius-sm': '12px',
    '--desk-border': 'rgba(255, 255, 255, 0.06)',
    '--desk-border-active': 'rgba(91, 141, 255, 0.85)',
    '--desk-separator': 'rgba(255, 255, 255, 0.07)',
    '--desk-text-primary': '#edf1f8',
    '--desk-text-secondary': 'rgba(196, 206, 224, 0.64)',
    '--desk-text-on-accent': '#ffffff',
    '--desk-accent': '#5b8dff',
    '--desk-accent-soft': 'rgba(91, 141, 255, 0.2)',
    '--desk-danger': '#ff5c5c',
    '--desk-danger-soft': 'rgba(255, 92, 92, 0.16)',
    '--desk-warning': '#f5b841',
    '--desk-warning-soft': 'rgba(245, 184, 65, 0.16)',
    '--desk-success': '#3dd68c',
    '--desk-success-soft': 'rgba(61, 214, 140, 0.16)',
    '--desk-shadow':
      '10px 10px 24px rgba(11, 13, 18, 0.72), -9px -9px 20px rgba(52, 59, 74, 0.48)',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
  'glass-dark': {
    presetId: 'glass-dark',
    '--desk-bg-wallpaper':
      'radial-gradient(120% 90% at 12% 8%, #1b2a6b 0%, rgba(27,42,107,0) 55%), radial-gradient(100% 80% at 88% 14%, #4a2378 0%, rgba(74,35,120,0) 60%), radial-gradient(120% 100% at 50% 112%, #7a2b52 0%, rgba(122,43,82,0) 62%), #0a0e22',
    '--desk-bg-surface': '#1f2026',
    '--desk-bg-surface-strong': '#1b1c22',
    '--desk-bg-control': '#292b33',
    '--desk-bg-hover': 'rgba(255, 255, 255, 0.08)',
    '--desk-bg-active': 'rgba(255, 255, 255, 0.14)',
    '--desk-bg-raised': '#323540',
    '--desk-scrim': 'rgba(0, 0, 0, 0.42)',
    '--desk-blur': '0px',
    '--desk-radius': '12px',
    '--desk-radius-sm': '7px',
    '--desk-border': 'rgba(255, 255, 255, 0.12)',
    '--desk-border-active': 'rgba(10, 132, 255, 0.9)',
    '--desk-separator': 'rgba(255, 255, 255, 0.10)',
    '--desk-text-primary': '#f5f5f7',
    '--desk-text-secondary': 'rgba(235, 235, 245, 0.6)',
    '--desk-text-on-accent': '#ffffff',
    '--desk-accent': '#0a84ff',
    '--desk-accent-soft': 'rgba(10, 132, 255, 0.2)',
    '--desk-danger': '#ff453a',
    '--desk-danger-soft': 'rgba(255, 69, 58, 0.18)',
    '--desk-warning': '#ffd60a',
    '--desk-warning-soft': 'rgba(255, 214, 10, 0.16)',
    '--desk-success': '#30d158',
    '--desk-success-soft': 'rgba(48, 209, 88, 0.16)',
    '--desk-shadow': '0 12px 32px rgba(0, 0, 0, 0.36), 0 2px 8px rgba(0, 0, 0, 0.22)',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
  'glass-light': {
    presetId: 'glass-light',
    '--desk-bg-wallpaper':
      'radial-gradient(120% 90% at 12% 8%, #ffffff 0%, rgba(255,255,255,0) 55%), radial-gradient(100% 80% at 88% 14%, #d6d6db 0%, rgba(214,214,219,0) 60%), radial-gradient(120% 100% at 50% 112%, #c9c9ce 0%, rgba(201,201,206,0) 62%), #ececee',
    '--desk-bg-surface': '#ffffff',
    '--desk-bg-surface-strong': '#ffffff',
    '--desk-bg-control': '#f4f5f7',
    '--desk-bg-hover': 'rgba(15, 23, 42, 0.045)',
    '--desk-bg-active': 'rgba(15, 23, 42, 0.085)',
    '--desk-bg-raised': '#ffffff',
    '--desk-scrim': 'rgba(15, 23, 42, 0.16)',
    '--desk-blur': '0px',
    '--desk-radius': '12px',
    '--desk-radius-sm': '7px',
    '--desk-border': 'rgba(15, 23, 42, 0.07)',
    '--desk-border-active': 'rgba(29, 29, 31, 0.75)',
    '--desk-separator': 'rgba(15, 23, 42, 0.07)',
    '--desk-text-primary': '#1d1d1f',
    '--desk-text-secondary': 'rgba(60, 60, 67, 0.6)',
    '--desk-text-on-accent': '#ffffff',
    '--desk-accent': '#1d1d1f',
    '--desk-accent-soft': 'rgba(0, 0, 0, 0.07)',
    '--desk-danger': '#ff3b30',
    '--desk-danger-soft': 'rgba(255, 59, 48, 0.12)',
    '--desk-warning': '#ff9f0a',
    '--desk-warning-soft': 'rgba(255, 159, 10, 0.14)',
    '--desk-success': '#34c759',
    '--desk-success-soft': 'rgba(52, 199, 89, 0.14)',
    '--desk-shadow': '0 10px 30px rgba(15, 23, 42, 0.08), 0 2px 8px rgba(15, 23, 42, 0.04)',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
}

/**
 * 黑白灰改版前的 `glass-light` 原始配色（场景 v4 及更早版本）。
 * 已保存的场景会存储完整的 token 集合，仍保留这些旧值的场景不会自动切换到新配色——
 * 由 `upgradeToFlatTheme()` 逐键 diff 处理。
 */
const LEGACY_GLASS_LIGHT_TOKENS: LegacyTokenMap = {
  presetId: 'glass-light',
  '--desk-bg-wallpaper':
    'radial-gradient(120% 90% at 12% 8%, #a8ccff 0%, rgba(168,204,255,0) 55%), radial-gradient(100% 80% at 88% 14%, #dcc2ff 0%, rgba(220,194,255,0) 60%), radial-gradient(120% 100% at 50% 112%, #ffd0b5 0%, rgba(255,208,181,0) 62%), #e8edfb',
  '--desk-bg-surface': 'rgba(246, 246, 248, 0.66)',
  '--desk-bg-surface-strong': 'rgba(250, 250, 252, 0.8)',
  '--desk-bg-control': 'rgba(0, 0, 0, 0.06)',
  '--desk-bg-hover': 'rgba(0, 0, 0, 0.05)',
  '--desk-bg-active': 'rgba(0, 0, 0, 0.09)',
  '--desk-bg-raised': 'rgba(255, 255, 255, 0.95)',
  '--desk-scrim': 'rgba(0, 0, 0, 0.24)',
  '--desk-blur': '30px',
  '--desk-radius': '12px',
  '--desk-radius-sm': '7px',
  '--desk-border': 'rgba(0, 0, 0, 0.10)',
  '--desk-border-active': 'rgba(0, 122, 255, 0.85)',
  '--desk-separator': 'rgba(0, 0, 0, 0.10)',
  '--desk-text-primary': '#1d1d1f',
  '--desk-text-secondary': 'rgba(60, 60, 67, 0.6)',
  '--desk-text-on-accent': '#ffffff',
  '--desk-accent': '#007aff',
  '--desk-accent-soft': 'rgba(0, 122, 255, 0.14)',
  '--desk-danger': '#ff3b30',
  '--desk-danger-soft': 'rgba(255, 59, 48, 0.12)',
  '--desk-warning': '#ff9f0a',
  '--desk-warning-soft': 'rgba(255, 159, 10, 0.14)',
  '--desk-success': '#34c759',
  '--desk-success-soft': 'rgba(52, 199, 89, 0.14)',
  '--desk-shadow': '0 20px 50px rgba(0, 0, 0, 0.22), 0 0 0 0.5px rgba(0, 0, 0, 0.12)',
  '--desk-font-family':
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
}

export type GridConfig = z.infer<typeof GridConfigSchema>

export type SceneNode = z.infer<typeof SceneNodeSchema>

/**
 * 场景 schema 版本。
 * v2：macOS 浅色/深色重设计——替换了全部预设的 token，移除 pixel-retro / cyber-neon。
 * v3：画布小组件不再跟随窗口管理器的平铺模式。
 * v4：多显示器画布——节点支持可选的 `displayKey` 归属及热插拔兜底。
 * v5：`glass-light` 改版为极简黑白灰配色。
 * v6：新增新拟物（Neumorphism）默认主题 `neumorph-light` / `neumorph-dark` 与浮雕壁纸。
 * v7：扁平化改造——移除新拟物与毛玻璃预设，收敛为 `flat-light` / `flat-dark`，
 *     补齐语义化 Token（sunken / overlay / border-strong / text-tertiary / info / shadow-1/2 …）。
 */
export const SCENE_VERSION = 7

/** v1 存储了完整的 token 集合，因此 v1 主题无法通过当前的严格 schema 校验。 */
const THEME_MIGRATED_VERSION = 2

/** 首个将默认桌面样式升级为新拟物风格的场景版本。 */
const THEME_NEUMORPH_VERSION = 6

/** 扁平化改造后的场景版本（`SCENE_VERSION`）。 */
const THEME_FLAT_VERSION = SCENE_VERSION

/** 旧预设 id → 扁平预设 id。 */
const FLAT_PRESET_BY_ID: Record<string, ThemePresetId> = {
  'neumorph-light': 'flat-light',
  'neumorph-dark': 'flat-dark',
  'glass-light': 'flat-light',
  'glass-dark': 'flat-dark',
  'flat-light': 'flat-light',
  'flat-dark': 'flat-dark',
  'pixel-retro': 'flat-dark',
  'cyber-neon': 'flat-dark',
}

/** 已废弃、不再写入场景的 token 键。 */
const OBSOLETE_THEME_KEYS = ['--desk-blur', '--desk-shadow', '--desk-material']

function resolveFlatPresetId(value: unknown): ThemePresetId {
  if (typeof value === 'string' && value in FLAT_PRESET_BY_ID) {
    return FLAT_PRESET_BY_ID[value]
  }
  return 'flat-light'
}

/**
 * v2–v5 → v6：将旧版 `glass-light` / `glass-dark` 预设升级为对应的
 * `neumorph-light` / `neumorph-dark`，保留用户手动调整过的单个 token，
 * 并将默认 `'aurora'` 壁纸切换为 `'neumorph'` 浮雕壁纸。
 *
 * 保留为历史迁移步骤：其产物（v6）随后由 `upgradeToFlatTheme()` 接管。
 */
function upgradeToNeumorphTheme(scene: Record<string, unknown>): unknown {
  const nextScene: Record<string, unknown> = { ...scene }
  const theme = scene.theme
  if (theme && typeof theme === 'object' && !Array.isArray(theme)) {
    const stored = theme as Record<string, unknown>
    if (stored.presetId === 'glass-light' || stored.presetId === 'glass-dark') {
      const targetId: LegacyThemePresetId =
        stored.presetId === 'glass-light' ? 'neumorph-light' : 'neumorph-dark'
      const target = LEGACY_PRESET_TOKENS[targetId]
      const prevDefault = LEGACY_PRESET_TOKENS[stored.presetId]
      const next: Record<string, unknown> = { ...stored, presetId: targetId }
      for (const [key, targetVal] of Object.entries(target)) {
        if (key === 'presetId') continue
        const matchesLegacyLight = stored[key] === LEGACY_GLASS_LIGHT_TOKENS[key]
        if (stored[key] === prevDefault[key] || matchesLegacyLight) {
          next[key] = targetVal
        }
      }
      nextScene.theme = next
    }
  }

  const wp = scene.wallpaperProps
  if (!wp || typeof wp !== 'object' || Array.isArray(wp)) {
    nextScene.wallpaperProps = { style: 'neumorph', showGridLines: false, intensity: 0.7 }
  } else {
    const wpObj = wp as Record<string, unknown>
    if (wpObj.style === 'aurora' || wpObj.style === undefined) {
      nextScene.wallpaperProps = { ...wpObj, style: 'neumorph', showGridLines: false }
    }
  }

  return nextScene
}

/**
 * v6 → v7（扁平化改造）：把四套旧预设收敛为 `flat-light` / `flat-dark`。
 *
 * - 逐键 diff：存储值等于旧预设默认值（用户未改动）时替换为新预设值；
 *   用户手动调整过的 token 一律保留。
 * - 补齐新预设新增的 token 键（存储中不存在时取新预设值）。
 * - 移除已废弃的 token 键（`--desk-blur` / `--desk-shadow` / `--desk-material`）。
 * - 壁纸样式从 `neumorph` / `aurora` / `mesh` / `grid` 收敛为 `flat`。
 *
 * 该函数对已是扁平预设的场景是幂等的，因此 `migrateScene()` 每次解析都会执行它，
 * 以保证主题对象始终满足当前 schema 的全量键要求。
 */
function upgradeToFlatTheme(scene: Record<string, unknown>): unknown {
  const nextScene: Record<string, unknown> = { ...scene }
  const theme = scene.theme

  if (theme && typeof theme === 'object' && !Array.isArray(theme)) {
    const stored = theme as Record<string, unknown>
    const presetId = resolveFlatPresetId(stored.presetId)
    const target = THEME_PRESETS[presetId]
    const isLegacyPreset = typeof stored.presetId === 'string' && stored.presetId in LEGACY_PRESET_TOKENS
    const legacyDefaults = isLegacyPreset
      ? LEGACY_PRESET_TOKENS[stored.presetId as LegacyThemePresetId]
      : null

    const next: Record<string, unknown> = { ...stored, presetId }
    for (const [key, targetVal] of Object.entries(target)) {
      if (key === 'presetId') continue
      const storedVal = stored[key]
      const isLegacyDefault =
        legacyDefaults != null &&
        (storedVal === legacyDefaults[key] || storedVal === LEGACY_GLASS_LIGHT_TOKENS[key])
      if (typeof storedVal !== 'string' || isLegacyDefault) {
        next[key] = targetVal
      }
    }
    for (const key of OBSOLETE_THEME_KEYS) {
      delete next[key]
    }
    nextScene.theme = next
  }

  const wp = scene.wallpaperProps
  if (wp && typeof wp === 'object' && !Array.isArray(wp)) {
    const wpObj = wp as Record<string, unknown>
    const style = wpObj.style
    if (
      style === 'neumorph' ||
      style === 'aurora' ||
      style === 'mesh' ||
      style === 'grid' ||
      style === undefined
    ) {
      nextScene.wallpaperProps = { ...wpObj, style: 'flat', showGridLines: false }
    }
  }

  return nextScene
}

/**
 * v1 场景存储了完整的 token 集合，因此 v1 主题无法通过当前的严格 schema 校验。
 * 这里将其重写为对应的预设主题，避免整个场景回退为默认值（否则会丢失用户布局）。
 *
 * v2+ 场景保持原版本号不变：v2 → v3 迁移（恢复曾被窗口管理器平铺模式拉伸的小组件）
 * 需要插件 manifest，因此由客户端负责执行。
 */
export function migrateScene(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const scene = raw as Record<string, unknown>
  const version = typeof scene.version === 'number' ? scene.version : 1

  let next: Record<string, unknown>
  if (version >= THEME_MIGRATED_VERSION) {
    next =
      version < THEME_NEUMORPH_VERSION
        ? (upgradeToNeumorphTheme(scene) as Record<string, unknown>)
        : scene
  } else {
    const theme = scene.theme
    const presetId = resolveFlatPresetId(
      theme && typeof theme === 'object' ? (theme as Record<string, unknown>).presetId : undefined
    )
    next = { ...scene, version: THEME_MIGRATED_VERSION, theme: { ...THEME_PRESETS[presetId] } }
  }

  // 扁平化归一始终执行（幂等）：补齐新增 token、清理废弃 token，且不改动用户自定义值。
  // 之所以不按版本号跳过，是为了保证任何历史场景解析后都满足当前 schema 的全量键要求。
  return upgradeToFlatTheme(next)
}

export type SceneGraph = z.infer<typeof SceneGraphSchema>

export const DEFAULT_SCENE_GRAPH: SceneGraph = {
  version: SCENE_VERSION,
  layoutMode: 'grid',
  grid: {
    columns: 12,
    rowHeight: 64,
    gap: 14,
    topInset: 52,
    marginX: 20,
  },
  theme: THEME_PRESETS['flat-light'],
  wallpaperProps: {
    style: 'flat',
    showGridLines: false,
    intensity: 0.7,
  },
  nodes: [
    {
      id: 'node-clock-note',
      pluginId: 'builtin.clock-note',
      x: 24,
      y: 68,
      w: 360,
      h: 280,
      zIndex: 1,
      frameless: false,
      locked: false,
      visible: true,
      props: {
        format24h: true,
        showSeconds: true,
        noteTitle: '桌面速记',
        accentTint: '#38bdf8',
        fontSize: 14,
      },
    },
    {
      id: 'node-tier2-monitor',
      pluginId: 'builtin.tier2-monitor',
      x: 404,
      y: 68,
      w: 340,
      h: 250,
      zIndex: 2,
      frameless: false,
      locked: false,
      visible: true,
      props: {
        refreshMs: 1000,
        accentColor: '#a78bfa',
      },
    },
  ],
}

/**
 * 解析某个场景节点当前应当渲染在哪台显示器上。
 *
 * - 若节点的 `displayKey` 匹配当前已连接的显示器，则归属于该显示器。
 * - 否则（未设置键或原副屏已拔出），回退到主显示器（或首个可用显示器）。
 *   节点保存的 `displayKey` 绝不会被改写，因此副屏重新接入后小组件会自动回到原屏幕。
 */
export function resolveNodeEffectiveDisplay(
  node: Pick<SceneNode, 'displayKey'>,
  displays: readonly DisplayMetrics[]
): DisplayMetrics | null {
  if (node.displayKey) {
    const matched = displays.find((d) => d.displayKey === node.displayKey)
    if (matched) return matched
  }
  return displays.find((d) => d.isPrimary) ?? displays[0] ?? null
}

/**
 * 筛选在 `targetDisplay` 上生效的场景节点。
 * 未指定目标显示器或处于单屏拓扑时，返回全部节点（保持旧行为）。
 */
export function filterNodesForDisplay(
  nodes: readonly SceneNode[],
  targetDisplay: DisplayMetrics | null,
  allDisplays: readonly DisplayMetrics[]
): SceneNode[] {
  if (!targetDisplay || allDisplays.length <= 1) return [...nodes]
  return nodes.filter((n) => resolveNodeEffectiveDisplay(n, allDisplays)?.id === targetDisplay.id)
}

/**
 * 仅对归属于目标显示器的画布节点应用 `tiling` / `grid` / `free` / `monocle` 布局重算，
 * 保持其他显示器上的挂件坐标与尺寸完全不受影响。
 */
export function applyCanvasLayoutModeForDisplay(
  scene: SceneGraph,
  mode: CanvasLayoutMode,
  viewport: { w: number; h: number },
  targetDisplay: DisplayMetrics | null = null,
  allDisplays: readonly DisplayMetrics[] = []
): SceneGraph {
  const multiDisplay = Boolean(targetDisplay && allDisplays.length > 1)
  const belongs = (node: SceneNode): boolean =>
    !multiDisplay || resolveNodeEffectiveDisplay(node, allDisplays)?.id === targetDisplay!.id

  if (mode === 'tiling') {
    const tiled = computeTilingRects(
      scene.nodes.filter((n) => n.visible && belongs(n)).map((n) => n.id),
      viewport,
      scene.grid.topInset,
      scene.grid.gap,
      scene.grid.marginX
    )
    return {
      ...scene,
      layoutMode: mode,
      nodes: scene.nodes.map((n) => (tiled[n.id] ? { ...n, ...tiled[n.id] } : n)),
    }
  }
  if (mode === 'grid') {
    return {
      ...scene,
      layoutMode: mode,
      nodes: scene.nodes.map((n) =>
        belongs(n)
          ? {
              ...n,
              ...snapRectToGrid({ x: n.x, y: n.y, w: n.w, h: n.h }, scene.grid, viewport),
            }
          : n
      ),
    }
  }
  return { ...scene, layoutMode: mode }
}

/**
 * 为多屏界面格式化紧凑的显示器角标（`屏 1`、`屏 2` 等）。
 * 单屏环境或未知/缺失 id 时返回 `undefined`。
 * 排序始终将主显示器放在第一位作为 `屏 1`。
 */
export function formatDisplayBadge(
  displayId: string | undefined,
  displays: readonly DisplayMetrics[]
): string | undefined {
  if (displays.length <= 1 || !displayId) return undefined
  const ordered = [
    ...displays.filter((d) => d.isPrimary),
    ...displays.filter((d) => !d.isPrimary),
  ]
  const index = ordered.findIndex((d) => d.id === displayId)
  if (index < 0) return undefined
  return `屏 ${index + 1}`
}

export interface SimpleRect {
  x: number
  y: number
  w: number
  h: number
}

export function snapRectToGrid(
  rect: SimpleRect,
  grid: GridConfig,
  viewport: { w: number; h: number }
): SimpleRect {
  const usableW = Math.max(320, viewport.w - grid.marginX * 2)
  const colWidth = (usableW - grid.gap * (grid.columns - 1)) / grid.columns
  const stepX = colWidth + grid.gap
  const stepY = grid.rowHeight + grid.gap

  const rawCol = Math.round((rect.x - grid.marginX) / stepX)
  const col = Math.max(0, Math.min(grid.columns - 1, rawCol))

  const rawSpanW = Math.round((rect.w + grid.gap) / stepX)
  const spanW = Math.max(1, Math.min(grid.columns - col, rawSpanW))

  const rawRow = Math.round((rect.y - grid.topInset) / stepY)
  const row = Math.max(0, rawRow)

  const rawSpanH = Math.round((rect.h + grid.gap) / stepY)
  const spanH = Math.max(2, rawSpanH)

  const x = Math.round(grid.marginX + col * stepX)
  const y = Math.round(grid.topInset + row * stepY)
  const w = Math.round(spanW * colWidth + (spanW - 1) * grid.gap)
  const h = Math.round(spanH * grid.rowHeight + (spanH - 1) * grid.gap)

  return {
    x,
    y: Math.min(y, Math.max(grid.topInset, viewport.h - 100)),
    w: Math.max(160, Math.min(w, usableW)),
    h: Math.max(120, Math.min(h, Math.max(160, viewport.h - y - 16))),
  }
}

export function computeTilingRects(
  nodeIds: string[],
  viewport: { w: number; h: number },
  topInset = 52,
  gap = 14,
  marginX = 20
): Record<string, SimpleRect> {
  const result: Record<string, SimpleRect> = {}
  const count = nodeIds.length
  if (count === 0) return result

  const usableW = Math.max(320, viewport.w - marginX * 2)
  const usableH = Math.max(240, viewport.h - topInset - 20)
  const cols = count === 1 ? 1 : count <= 4 ? 2 : 3
  const rows = Math.ceil(count / cols)

  const cellW = Math.floor((usableW - gap * (cols - 1)) / cols)
  const cellH = Math.floor((usableH - gap * (rows - 1)) / rows)

  nodeIds.forEach((id, idx) => {
    const row = Math.floor(idx / cols)
    const col = idx % cols
    const isLastRow = row === rows - 1
    const itemsInRow = isLastRow ? count - row * cols : cols
    const rowCellW = isLastRow
      ? Math.floor((usableW - gap * (itemsInRow - 1)) / itemsInRow)
      : cellW

    result[id] = {
      x: marginX + col * (rowCellW + gap),
      y: topInset + row * (cellH + gap),
      w: Math.max(180, rowCellW),
      h: Math.max(140, cellH),
    }
  })

  return result
}

function rectsOverlap(a: SimpleRect, b: SimpleRect, padding = 10): boolean {
  return (
    a.x < b.x + b.w + padding &&
    a.x + a.w + padding > b.x &&
    a.y < b.y + b.h + padding &&
    a.y + a.h + padding > b.y
  )
}

export function findFreeRect(
  existingRects: SimpleRect[],
  width = 340,
  height = 260,
  viewport = { w: 1280, h: 800 },
  topInset = 68,
  gap = 16,
  marginX = 24
): SimpleRect {
  const stepX = 40
  const stepY = 40
  const maxX = Math.max(marginX, viewport.w - width - marginX)
  const maxY = Math.max(topInset, viewport.h - height - 24)

  for (let y = topInset; y <= maxY; y += stepY) {
    for (let x = marginX; x <= maxX; x += stepX) {
      const candidate: SimpleRect = { x, y, w: width, h: height }
      const overlaps = existingRects.some((r) => rectsOverlap(candidate, r, gap - 4))
      if (!overlaps) return candidate
    }
  }

  // 兜底层叠偏移
  const offset = (existingRects.length % 6) * 28
  return {
    x: Math.min(maxX, marginX + offset),
    y: Math.min(maxY, topInset + offset),
    w: width,
    h: height,
  }
}

export interface SnapZone {
  id: string
  label: string
  rect: SimpleRect
}

/**
 * 为外部窗口计算递归 BSP Master-Stack 平铺矩形。
 * 1 -> 100%；2 -> 55%/45% 分割；3 -> 左侧 55% 主窗 + 右侧上下堆叠 2 窗；
 * 4+ -> 交替进行水平/垂直均衡分割。
 */
export function computeBspTilingRects(
  ids: string[],
  area: SimpleRect,
  gap = 8
): Record<string, SimpleRect> {
  const result: Record<string, SimpleRect> = {}
  const n = ids.length
  if (n === 0) return result

  const usable: SimpleRect = {
    x: Math.round(area.x + gap),
    y: Math.round(area.y + gap),
    w: Math.max(200, Math.round(area.w - gap * 2)),
    h: Math.max(160, Math.round(area.h - gap * 2)),
  }

  function split(slice: string[], rect: SimpleRect, depth: number, isMasterSplit: boolean): void {
    if (slice.length === 1) {
      result[slice[0]] = {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        w: Math.max(160, Math.round(rect.w)),
        h: Math.max(120, Math.round(rect.h)),
      }
      return
    }
    const horizontal = depth % 2 === 0
    const splitMaster = isMasterSplit && slice.length >= 2
    const leftCount = splitMaster ? 1 : Math.floor(slice.length / 2)
    const ratio = splitMaster ? 0.55 : leftCount / slice.length

    if (horizontal) {
      const leftW = Math.floor((rect.w - gap) * ratio)
      const rightW = rect.w - gap - leftW
      split(slice.slice(0, leftCount), { x: rect.x, y: rect.y, w: leftW, h: rect.h }, depth + 1, false)
      split(slice.slice(leftCount), { x: rect.x + leftW + gap, y: rect.y, w: rightW, h: rect.h }, depth + 1, false)
    } else {
      const topH = Math.floor((rect.h - gap) * ratio)
      const botH = rect.h - gap - topH
      split(slice.slice(0, leftCount), { x: rect.x, y: rect.y, w: rect.w, h: topH }, depth + 1, false)
      split(slice.slice(leftCount), { x: rect.x, y: rect.y + topH + gap, w: rect.w, h: botH }, depth + 1, false)
    }
  }

  split(ids, usable, 0, true)
  return result
}

export function computeGridZones(
  area: SimpleRect,
  preset: '2x2' | '3x2' | 'columns-3' = '2x2',
  gap = 10
): SnapZone[] {
  const cols = preset === '2x2' ? 2 : 3
  const rows = preset === 'columns-3' ? 1 : 2
  const usableW = Math.max(320, area.w - gap * (cols + 1))
  const usableH = Math.max(240, area.h - gap * (rows + 1))
  const cellW = Math.floor(usableW / cols)
  const cellH = Math.floor(usableH / rows)

  const zones: SnapZone[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const w = c === cols - 1 ? area.w - gap * (cols + 1) - cellW * (cols - 1) : cellW
      const h = r === rows - 1 ? area.h - gap * (rows + 1) - cellH * (rows - 1) : cellH
      const rowLabel = rows === 1 ? '' : r === 0 ? '上' : '下'
      const colLabel = cols === 2 ? (c === 0 ? '左' : '右') : c === 0 ? '左' : c === 1 ? '中' : '右'
      zones.push({
        id: `${preset}-r${r}c${c}`,
        label: `${rowLabel}${colLabel}`,
        rect: {
          x: Math.round(area.x + gap + c * (cellW + gap)),
          y: Math.round(area.y + gap + r * (cellH + gap)),
          w: Math.max(180, Math.round(w)),
          h: Math.max(140, Math.round(h)),
        },
      })
    }
  }
  return zones
}

export function computeGridWindowRects(
  ids: string[],
  area: SimpleRect,
  gap = 8
): Record<string, SimpleRect> {
  const result: Record<string, SimpleRect> = {}
  const n = ids.length
  if (n === 0) return result
  const cols = n === 1 ? 1 : n <= 4 ? 2 : 3
  const rows = Math.ceil(n / cols)
  const usableW = Math.max(320, area.w - gap * (cols + 1))
  const usableH = Math.max(240, area.h - gap * (rows + 1))
  const cellH = Math.floor(usableH / rows)

  ids.forEach((id, idx) => {
    const r = Math.floor(idx / cols)
    const c = idx % cols
    const isLastRow = r === rows - 1
    const itemsInRow = isLastRow ? n - r * cols : cols
    const rowUsableW = Math.max(320, area.w - gap * (itemsInRow + 1))
    const rowCellW = Math.floor(rowUsableW / itemsInRow)
    const w = c === itemsInRow - 1 ? rowUsableW - rowCellW * (itemsInRow - 1) : rowCellW
    const h = r === rows - 1 ? usableH - cellH * (rows - 1) : cellH

    result[id] = {
      x: Math.round(area.x + gap + c * (rowCellW + gap)),
      y: Math.round(area.y + gap + r * (cellH + gap)),
      w: Math.max(160, Math.round(w)),
      h: Math.max(120, Math.round(h)),
    }
  })

  return result
}

export function computeMonocleRects(ids: string[], area: SimpleRect, gap = 6): Record<string, SimpleRect> {
  const result: Record<string, SimpleRect> = {}
  const full: SimpleRect = {
    x: Math.round(area.x + gap),
    y: Math.round(area.y + gap),
    w: Math.max(200, Math.round(area.w - gap * 2)),
    h: Math.max(160, Math.round(area.h - gap * 2)),
  }
  for (const id of ids) {
    result[id] = { ...full }
  }
  return result
}

export function findSnapZoneAtPoint(zones: SnapZone[], x: number, y: number): number {
  for (let i = 0; i < zones.length; i++) {
    const r = zones[i].rect
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      return i
    }
  }
  return -1
}
