import { z } from 'zod'
import type { DisplayMetrics } from './display'

export type CanvasLayoutMode = 'grid' | 'free' | 'tiling' | 'monocle'

export type LayoutMode = CanvasLayoutMode | 'agent-deck'

export type ThemePresetId = 'glass-dark' | 'glass-light'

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
 * macOS-style light / dark vibrancy themes.
 *
 * - `glass-dark`: Apple's system colors (`#0a84ff` accent, `#f5f5f7` label).
 * - `glass-light`: minimal monochrome — white / grey / near-black only, no coloured accent.
 *   Status colors (danger / warning / success) stay colored on purpose so a broken plugin or
 *   a pending approval still reads at a glance.
 *
 * Both use translucent window materials with heavy blur + saturation (see `--desk-material`
 * in the shell stylesheet).
 */
export const THEME_PRESETS: Record<ThemePresetId, ThemeTokens> = {
  'glass-dark': {
    presetId: 'glass-dark',
    '--desk-bg-wallpaper':
      'radial-gradient(120% 90% at 12% 8%, #1b2a6b 0%, rgba(27,42,107,0) 55%), radial-gradient(100% 80% at 88% 14%, #4a2378 0%, rgba(74,35,120,0) 60%), radial-gradient(120% 100% at 50% 112%, #7a2b52 0%, rgba(122,43,82,0) 62%), #0a0e22',
    '--desk-bg-surface': 'rgba(40, 40, 44, 0.62)',
    '--desk-bg-surface-strong': 'rgba(34, 34, 37, 0.78)',
    '--desk-bg-control': 'rgba(255, 255, 255, 0.10)',
    '--desk-bg-hover': 'rgba(255, 255, 255, 0.08)',
    '--desk-bg-active': 'rgba(255, 255, 255, 0.14)',
    '--desk-bg-raised': 'rgba(255, 255, 255, 0.22)',
    '--desk-scrim': 'rgba(0, 0, 0, 0.42)',
    '--desk-blur': '30px',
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
    '--desk-shadow': '0 24px 60px rgba(0, 0, 0, 0.55), 0 0 0 0.5px rgba(0, 0, 0, 0.6)',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
  'glass-light': {
    presetId: 'glass-light',
    '--desk-bg-wallpaper':
      'radial-gradient(120% 90% at 12% 8%, #ffffff 0%, rgba(255,255,255,0) 55%), radial-gradient(100% 80% at 88% 14%, #d6d6db 0%, rgba(214,214,219,0) 60%), radial-gradient(120% 100% at 50% 112%, #c9c9ce 0%, rgba(201,201,206,0) 62%), #ececee',
    '--desk-bg-surface': 'rgba(255, 255, 255, 0.72)',
    '--desk-bg-surface-strong': 'rgba(255, 255, 255, 0.86)',
    '--desk-bg-control': 'rgba(0, 0, 0, 0.05)',
    '--desk-bg-hover': 'rgba(0, 0, 0, 0.04)',
    '--desk-bg-active': 'rgba(0, 0, 0, 0.08)',
    '--desk-bg-raised': 'rgba(255, 255, 255, 0.95)',
    '--desk-scrim': 'rgba(0, 0, 0, 0.24)',
    '--desk-blur': '30px',
    '--desk-radius': '12px',
    '--desk-radius-sm': '7px',
    '--desk-border': 'rgba(0, 0, 0, 0.08)',
    '--desk-border-active': 'rgba(29, 29, 31, 0.8)',
    '--desk-separator': 'rgba(0, 0, 0, 0.08)',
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
    '--desk-shadow': '0 20px 50px rgba(0, 0, 0, 0.10), 0 0 0 0.5px rgba(0, 0, 0, 0.08)',
    '--desk-font-family':
      '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Helvetica Neue", "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
}

/**
 * `glass-light` exactly as it shipped before the monochrome restyle (scene v4 and earlier).
 * Saved scenes store the full token set, so a scene still holding these values would never
 * pick up the new palette on its own — see `restyleLightTheme`.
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
  presetId: z.enum(['glass-dark', 'glass-light']),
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
  /** Stable display fingerprint (`DisplayMetrics.displayKey`). Omitted = default primary display. */
  displayKey: z.string().min(1).optional(),
})

export type SceneNode = z.infer<typeof SceneNodeSchema>

/**
 * Scene schema version.
 * v2: macOS light/dark redesign — every preset's tokens were replaced, pixel-retro / cyber-neon removed.
 * v3: canvas widgets stopped following the window manager's tiling mode.
 * v4: multi-display canvas — optional per-node `displayKey` ownership with hot-plug fallback.
 * v5: `glass-light` restyled to a monochrome black / white / grey palette.
 */
export const SCENE_VERSION = 5

/** v1 stored the full token set, so a v1 theme fails the current strict schema. */
const THEME_MIGRATED_VERSION = 2

/** First version whose `glass-light` tokens are the monochrome palette. */
const THEME_RESTYLED_VERSION = 5

const LEGACY_PRESET_IDS: Record<string, ThemePresetId> = {
  'pixel-retro': 'glass-dark',
  'cyber-neon': 'glass-dark',
}

function resolvePresetId(value: unknown): ThemePresetId {
  if (typeof value !== 'string') return 'glass-dark'
  if (value === 'glass-dark' || value === 'glass-light') return value
  return LEGACY_PRESET_IDS[value] ?? 'glass-dark'
}

/**
 * v4 → v5: swap the pre-restyle `glass-light` tokens for the monochrome palette.
 *
 * Only tokens still holding the previous preset's value are replaced; a token the user
 * hand-tuned (accent picker, `desktop.set_theme`) is kept, so a customisation is never
 * silently overwritten. Idempotent: once a token holds the new value it no longer matches
 * the legacy one.
 */
function restyleLightTheme(scene: Record<string, unknown>): unknown {
  const theme = scene.theme
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return scene
  const stored = theme as Record<string, unknown>
  if (stored.presetId !== 'glass-light') return scene
  const next: Record<string, unknown> = { ...stored }
  for (const [key, legacyValue] of Object.entries(LEGACY_GLASS_LIGHT_TOKENS)) {
    if (stored[key] !== legacyValue) continue
    next[key] = THEME_PRESETS['glass-light'][key as keyof ThemeTokens]
  }
  return { ...scene, theme: next }
}

/**
 * v1 scenes stored the full token set, so a v1 theme fails the current strict schema.
 * Rewrite it to the preset it selected instead of letting the whole scene fall back to
 * the default (which would drop the user's layout).
 *
 * v2+ scenes keep their version: the v2 → v3 step (un-stretching widgets that the
 * window manager's tiling mode had stretched) needs plugin manifests, so the client owns it.
 */
function migrateScene(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
  const scene = raw as Record<string, unknown>
  const version = typeof scene.version === 'number' ? scene.version : 1
  if (version >= THEME_MIGRATED_VERSION) {
    return version < THEME_RESTYLED_VERSION ? restyleLightTheme(scene) : scene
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
  // A corrupt or hand-edited theme must not cost the user their layout.
  theme: ThemeTokensSchema.catch(THEME_PRESETS['glass-dark']),
  wallpaperProps: z.record(z.string(), z.unknown()).default({
    style: 'aurora',
    showGridLines: true,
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
  theme: THEME_PRESETS['glass-dark'],
  wallpaperProps: {
    style: 'aurora',
    showGridLines: true,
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
 * Resolves which display a scene node is rendered on right now.
 *
 * - A node whose `displayKey` matches a currently connected display belongs to that display.
 * - Otherwise (no key / original secondary display unplugged) it falls back to the primary
 *   display (or the first available display). The node's stored `displayKey` is NEVER rewritten,
 *   so re-plugging the secondary display automatically returns the widget to its home screen.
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
 * Filters scene nodes to the ones effective on `targetDisplay`.
 * With no target or a single-display topology every node is returned (legacy behaviour).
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
 * Formats a compact per-display badge for multi-monitor UI (`屏 1`, `屏 2`, ...).
 * Returns `undefined` on single-display setups or unknown / missing ids.
 * Ordering always places the primary display first as `屏 1`.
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

  // Fallback cascade offset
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
 * Recursive BSP Master-Stack tiling rects for external windows.
 * 1 -> 100%; 2 -> 55%/45% split; 3 -> 55% master left + 2 stacked right;
 * 4+ -> balanced alternating vertical/horizontal splits.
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
