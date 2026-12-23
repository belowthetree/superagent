import { z } from 'zod'

export type LayoutMode = 'grid' | 'free' | 'tiling'

export type ThemePresetId = 'glass-dark' | 'glass-light' | 'pixel-retro' | 'cyber-neon'

export interface ThemeTokens {
  presetId: ThemePresetId
  '--desk-bg-wallpaper': string
  '--desk-bg-surface': string
  '--desk-bg-surface-strong': string
  '--desk-blur': string
  '--desk-radius': string
  '--desk-border': string
  '--desk-border-active': string
  '--desk-text-primary': string
  '--desk-text-secondary': string
  '--desk-accent': string
  '--desk-accent-soft': string
  '--desk-shadow': string
  '--desk-font-family': string
}

export const THEME_PRESETS: Record<ThemePresetId, ThemeTokens> = {
  'glass-dark': {
    presetId: 'glass-dark',
    '--desk-bg-wallpaper': 'radial-gradient(circle at 20% 20%, #1d2d50 0%, #0b1120 45%, #060913 100%)',
    '--desk-bg-surface': 'rgba(15, 23, 42, 0.58)',
    '--desk-bg-surface-strong': 'rgba(15, 23, 42, 0.84)',
    '--desk-blur': '18px',
    '--desk-radius': '16px',
    '--desk-border': 'rgba(148, 163, 184, 0.2)',
    '--desk-border-active': 'rgba(56, 189, 248, 0.72)',
    '--desk-text-primary': '#f1f5f9',
    '--desk-text-secondary': '#94a3b8',
    '--desk-accent': '#38bdf8',
    '--desk-accent-soft': 'rgba(56, 189, 248, 0.16)',
    '--desk-shadow': '0 16px 40px rgba(2, 6, 23, 0.45)',
    '--desk-font-family': '"Segoe UI", "Inter", system-ui, sans-serif',
  },
  'glass-light': {
    presetId: 'glass-light',
    '--desk-bg-wallpaper': 'linear-gradient(135deg, #e0f2fe 0%, #eef2ff 50%, #fce7f3 100%)',
    '--desk-bg-surface': 'rgba(255, 255, 255, 0.68)',
    '--desk-bg-surface-strong': 'rgba(255, 255, 255, 0.9)',
    '--desk-blur': '20px',
    '--desk-radius': '18px',
    '--desk-border': 'rgba(15, 23, 42, 0.12)',
    '--desk-border-active': 'rgba(37, 99, 235, 0.65)',
    '--desk-text-primary': '#0f172a',
    '--desk-text-secondary': '#475569',
    '--desk-accent': '#2563eb',
    '--desk-accent-soft': 'rgba(37, 99, 235, 0.12)',
    '--desk-shadow': '0 12px 32px rgba(15, 23, 42, 0.12)',
    '--desk-font-family': '"Segoe UI", "Inter", system-ui, sans-serif',
  },
  'pixel-retro': {
    presetId: 'pixel-retro',
    '--desk-bg-wallpaper': 'repeating-linear-gradient(0deg, #1a1c2c 0px, #1a1c2c 4px, #151724 4px, #151724 8px)',
    '--desk-bg-surface': 'rgba(26, 28, 44, 0.92)',
    '--desk-bg-surface-strong': '#29366f',
    '--desk-blur': '0px',
    '--desk-radius': '2px',
    '--desk-border': 'rgba(244, 244, 244, 0.72)',
    '--desk-border-active': '#ffcd75',
    '--desk-text-primary': '#f4f4f4',
    '--desk-text-secondary': '#94b0c2',
    '--desk-accent': '#38b764',
    '--desk-accent-soft': 'rgba(56, 183, 100, 0.22)',
    '--desk-shadow': '4px 4px 0px #0d0e17',
    '--desk-font-family': '"Cascadia Mono", "Consolas", "Courier New", monospace',
  },
  'cyber-neon': {
    presetId: 'cyber-neon',
    '--desk-bg-wallpaper': 'radial-gradient(circle at 80% 15%, #3b0764 0%, #09051a 52%, #030712 100%)',
    '--desk-bg-surface': 'rgba(13, 10, 32, 0.72)',
    '--desk-bg-surface-strong': 'rgba(24, 15, 56, 0.9)',
    '--desk-blur': '14px',
    '--desk-radius': '10px',
    '--desk-border': 'rgba(232, 121, 249, 0.35)',
    '--desk-border-active': '#22d3ee',
    '--desk-text-primary': '#fdf4ff',
    '--desk-text-secondary': '#c084fc',
    '--desk-accent': '#e879f9',
    '--desk-accent-soft': 'rgba(232, 121, 249, 0.18)',
    '--desk-shadow': '0 0 28px rgba(232, 121, 249, 0.22)',
    '--desk-font-family': '"Segoe UI", "Orbitron", system-ui, sans-serif',
  },
}

export const ThemeTokensSchema = z.object({
  presetId: z.enum(['glass-dark', 'glass-light', 'pixel-retro', 'cyber-neon']),
  '--desk-bg-wallpaper': z.string(),
  '--desk-bg-surface': z.string(),
  '--desk-bg-surface-strong': z.string(),
  '--desk-blur': z.string(),
  '--desk-radius': z.string(),
  '--desk-border': z.string(),
  '--desk-border-active': z.string(),
  '--desk-text-primary': z.string(),
  '--desk-text-secondary': z.string(),
  '--desk-accent': z.string(),
  '--desk-accent-soft': z.string(),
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
})

export type SceneNode = z.infer<typeof SceneNodeSchema>

export const SceneGraphSchema = z.object({
  version: z.number().int().default(1),
  layoutMode: z.enum(['grid', 'free', 'tiling']).default('grid'),
  grid: GridConfigSchema.default({ columns: 12, rowHeight: 64, gap: 14, topInset: 52, marginX: 20 }),
  theme: ThemeTokensSchema.default(THEME_PRESETS['glass-dark']),
  wallpaperProps: z.record(z.string(), z.unknown()).default({
    style: 'aurora',
    showGridLines: true,
    intensity: 0.7,
  }),
  nodes: z.array(SceneNodeSchema).default([]),
})

export type SceneGraph = z.infer<typeof SceneGraphSchema>

export const DEFAULT_SCENE_GRAPH: SceneGraph = {
  version: 1,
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
