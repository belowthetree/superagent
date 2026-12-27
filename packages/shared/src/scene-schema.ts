import { z } from 'zod'
import type { DisplayMetrics } from './display'
import {
  DEFAULT_LOCALE_MODE,
  normalizeLocaleMode,
  type LocaleMode,
  type SupportedLocale,
} from './i18n'

export type CanvasLayoutMode = 'grid' | 'free' | 'tiling' | 'monocle'

export type LayoutMode = CanvasLayoutMode | 'agent-deck'

export type ThemePresetId = 'neumorph-light' | 'neumorph-dark' | 'glass-dark' | 'glass-light'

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
  return presetId === 'neumorph-dark' || presetId === 'glass-dark'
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

export function resolveThemePresetForMode(
  mode: ThemeMode,
  systemPrefersDark: boolean,
  currentPreset?: ThemePresetId
): ThemePresetId {
  const wantDark = mode === 'dark' || (mode === 'system' && systemPrefersDark)
  if (currentPreset === 'glass-light' || currentPreset === 'glass-dark') {
    return wantDark ? 'glass-dark' : 'glass-light'
  }
  return wantDark ? 'neumorph-dark' : 'neumorph-light'
}

export interface ThemeTokens {
  presetId: ThemePresetId
  '--desk-bg-wallpaper': string
  '--desk-bg-surface': string
  '--desk-bg-surface-strong': string
  '--desk-bg-control': string
  '--desk-bg-hover': string
  '--desk-bg-active': string
  '--desk-bg-raised': string
  '--desk-scrim': string
  '--desk-blur': string
  '--desk-radius': string
  '--desk-radius-sm': string
  '--desk-border': string
  '--desk-border-active': string
  '--desk-separator': string
  '--desk-text-primary': string
  '--desk-text-secondary': string
  '--desk-text-on-accent': string
  '--desk-accent': string
  '--desk-accent-soft': string
  '--desk-danger': string
  '--desk-danger-soft': string
  '--desk-warning': string
  '--desk-warning-soft': string
  '--desk-success': string
  '--desk-success-soft': string
  '--desk-shadow': string
  '--desk-font-family': string
}

/**
 * 桌面主题预设：
 *
 * - `neumorph-light` / `neumorph-dark`（默认新拟物风格）：同色哑光陶瓷/石墨表面 + 双光源内外凹立体投影（仅用于桌面表面与桌面挂件）。
 * - `glass-dark`：扁平纯色深色表面 + 柔和阴影（保留 presetId 兼容已有场景）。
 * - `glass-light`：扁平纯白极简风格——不透明 `#ffffff` 表面 + 极细描边 + 柔和阴影（保留 presetId 兼容已有场景）。
 *   状态色（danger / warning / success）刻意保留彩色，确保插件异常或待审批状态仍能一眼识别。
 */
export const THEME_PRESETS: Record<ThemePresetId, ThemeTokens> = {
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
 * 轻拟物（Neumorphism）仅用于桌面表面与桌面挂件；
 * 顶栏、浮层、下拉抽屉、智体主页等非桌面壳层 UI 统一回退到对应的扁平纯色主题（`glass-light` / `glass-dark`），
 * 若用户本身已处于扁平主题则原样保留（支持用户微调的自定义 Token）。
 */
export function resolveShellChromeTheme(tokens: ThemeTokens): ThemeTokens {
  if (tokens.presetId === 'neumorph-light') return THEME_PRESETS['glass-light']
  if (tokens.presetId === 'neumorph-dark') return THEME_PRESETS['glass-dark']
  return tokens
}

/**
 * 黑白灰改版前的 `glass-light` 原始配色（场景 v4 及更早版本）。
 * 已保存的场景会存储完整的 token 集合，仍保留这些旧值的场景不会自动切换到新配色——见 `restyleLightTheme`。
 */
const LEGACY_GLASS_LIGHT_TOKENS: ThemeTokens = {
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

export const ThemeTokensSchema = z.object({
  presetId: z.enum(['neumorph-light', 'neumorph-dark', 'glass-dark', 'glass-light']),
  '--desk-bg-wallpaper': z.string(),
  '--desk-bg-surface': z.string(),
  '--desk-bg-surface-strong': z.string(),
  '--desk-bg-control': z.string(),
  '--desk-bg-hover': z.string(),
  '--desk-bg-active': z.string(),
  '--desk-bg-raised': z.string(),
  '--desk-scrim': z.string(),
  '--desk-blur': z.string(),
  '--desk-radius': z.string(),
  '--desk-radius-sm': z.string(),
  '--desk-border': z.string(),
  '--desk-border-active': z.string(),
  '--desk-separator': z.string(),
  '--desk-text-primary': z.string(),
  '--desk-text-secondary': z.string(),
  '--desk-text-on-accent': z.string(),
  '--desk-accent': z.string(),
  '--desk-accent-soft': z.string(),
  '--desk-danger': z.string(),
  '--desk-danger-soft': z.string(),
  '--desk-warning': z.string(),
  '--desk-warning-soft': z.string(),
  '--desk-success': z.string(),
  '--desk-success-soft': z.string(),
  '--desk-shadow': z.string(),
  '--desk-font-family': z.string(),
})

export const GridConfigSchema = z.object({
  columns: z.union([z.literal(12), z.literal(24)]).default(12),
  rowHeight: z.number().positive().default(64),
  gap: z.number().nonnegative().default(14),
  topInset: z.number().nonnegative().default(52),
  marginX: z.number().nonnegative().default(20),
})

export type GridConfig = z.infer<typeof GridConfigSchema>

export const SceneNodeSchema = z.object({
  id: z.string().min(1),
  pluginId: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
  zIndex: z.number().int().default(1),
  frameless: z.boolean().default(false),
  locked: z.boolean().default(false),
  visible: z.boolean().default(true),
  props: z.record(z.string(), z.unknown()).default({}),
  /** 稳定的显示器指纹（`DisplayMetrics.displayKey`）。省略时表示默认主显示器。 */
  displayKey: z.string().min(1).optional(),
})

export type SceneNode = z.infer<typeof SceneNodeSchema>

/**
 * 场景 schema 版本。
 * v2：macOS 浅色/深色重设计——替换了全部预设的 token，移除 pixel-retro / cyber-neon。
 * v3：画布小组件不再跟随窗口管理器的平铺模式。
 * v4：多显示器画布——节点支持可选的 `displayKey` 归属及热插拔兜底。
 * v5：`glass-light` 改版为极简黑白灰配色。
 * v6：新增新拟物（Neumorphism）默认主题 `neumorph-light` / `neumorph-dark` 与浮雕壁纸。
 */
export const SCENE_VERSION = 6

/** v1 存储了完整的 token 集合，因此 v1 主题无法通过当前的严格 schema 校验。 */
const THEME_MIGRATED_VERSION = 2

/** 首个将默认桌面样式升级为新拟物风格的场景版本。 */
const THEME_NEUMORPH_VERSION = 6

const LEGACY_PRESET_IDS: Record<string, ThemePresetId> = {
  'pixel-retro': 'glass-dark',
  'cyber-neon': 'glass-dark',
}

function resolvePresetId(value: unknown): ThemePresetId {
  if (typeof value !== 'string') return 'neumorph-light'
  if (
    value === 'neumorph-light' ||
    value === 'neumorph-dark' ||
    value === 'glass-dark' ||
    value === 'glass-light'
  ) {
    return value
  }
  return LEGACY_PRESET_IDS[value] ?? 'neumorph-light'
}

/**
 * v2–v5 → v6：将旧版 `glass-light` / `glass-dark` 预设升级为对应的
 * `neumorph-light` / `neumorph-dark`，保留用户手动调整过的单个 token，
 * 并将默认 `'aurora'` 壁纸切换为 `'neumorph'` 浮雕壁纸。
 */
function upgradeToNeumorphTheme(scene: Record<string, unknown>): unknown {
  let nextScene: Record<string, unknown> = { ...scene }
  const theme = scene.theme
  if (theme && typeof theme === 'object' && !Array.isArray(theme)) {
    const stored = theme as Record<string, unknown>
    if (stored.presetId === 'glass-light') {
      const target = THEME_PRESETS['neumorph-light']
      const prevDefault = THEME_PRESETS['glass-light']
      const next: Record<string, unknown> = { ...stored, presetId: 'neumorph-light' }
      for (const [key, targetVal] of Object.entries(target)) {
        if (key === 'presetId') continue
        const k = key as keyof ThemeTokens
        if (stored[key] === prevDefault[k] || stored[key] === LEGACY_GLASS_LIGHT_TOKENS[k]) {
          next[key] = targetVal
        }
      }
      nextScene.theme = next
    } else if (stored.presetId === 'glass-dark') {
      const target = THEME_PRESETS['neumorph-dark']
      const prevDefault = THEME_PRESETS['glass-dark']
      const next: Record<string, unknown> = { ...stored, presetId: 'neumorph-dark' }
      for (const [key, targetVal] of Object.entries(target)) {
        if (key === 'presetId') continue
        const k = key as keyof ThemeTokens
        if (stored[key] === prevDefault[k]) {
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
 * v1 场景存储了完整的 token 集合，因此 v1 主题无法通过当前的严格 schema 校验。
 * 这里将其重写为对应的预设主题，避免整个场景回退为默认值（否则会丢失用户布局）。
 *
 * v2+ 场景保持原版本号不变：v2 → v3 迁移（恢复曾被窗口管理器平铺模式拉伸的小组件）
 * 需要插件 manifest，因此由客户端负责执行。
 */
function migrateScene(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const scene = raw as Record<string, unknown>
  const version = typeof scene.version === 'number' ? scene.version : 1
  if (version >= THEME_MIGRATED_VERSION) {
    return version < THEME_NEUMORPH_VERSION ? upgradeToNeumorphTheme(scene) : scene
  }
  const theme = scene.theme
  const presetId = resolvePresetId(
    theme && typeof theme === 'object' ? (theme as Record<string, unknown>).presetId : undefined
  )
  return { ...scene, version: THEME_MIGRATED_VERSION, theme: { ...THEME_PRESETS[presetId] } }
}

const SceneGraphShape = z.object({
  version: z.number().int().default(SCENE_VERSION),
  layoutMode: z.enum(['grid', 'free', 'tiling', 'monocle']).default('grid'),
  grid: GridConfigSchema.default({ columns: 12, rowHeight: 64, gap: 14, topInset: 52, marginX: 20 }),
  // 主题配置损坏或被手动改坏时，不应导致用户布局丢失。
  theme: ThemeTokensSchema.catch(THEME_PRESETS['neumorph-light']),
  wallpaperProps: z.record(z.string(), z.unknown()).default({
    style: 'neumorph',
    showGridLines: false,
    intensity: 0.7,
  }),
  nodes: z.array(SceneNodeSchema).default([]),
})

export const SceneGraphSchema = z.unknown().transform(migrateScene).pipe(SceneGraphShape)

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
  theme: THEME_PRESETS['neumorph-light'],
  wallpaperProps: {
    style: 'neumorph',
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
