import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCENE_GRAPH,
  DeskPluginManifestSchema,
  SCENE_VERSION,
  SceneGraphSchema,
  THEME_PRESETS,
  computeTilingRects,
  extractDefaultProps,
  findFreeRect,
  isValidPluginId,
  snapRectToGrid,
} from '@superagent/shared'

describe('shared contracts & scene layout algorithms', () => {
  it('validates DeskPluginManifest and rejects traversal plugin IDs', () => {
    const valid = DeskPluginManifestSchema.safeParse({
      id: 'ai.widget.clip-vault',
      name: 'Clip Vault',
      version: '1.0.0',
      tier: 1,
      mountMode: 'canvas-widget',
      defaultRect: { x: 20, y: 60, w: 320, h: 240 },
      permissions: ['clipboard.read'],
      propsSchema: {
        maxItems: { type: 'number', default: 15, label: 'Max' },
        title: { type: 'string', default: 'Clips', label: 'Title' },
      },
    })
    expect(valid.success).toBe(true)
    if (valid.success) {
      expect(extractDefaultProps(valid.data.propsSchema)).toEqual({ maxItems: 15, title: 'Clips' })
    }

    expect(isValidPluginId('../evil')).toBe(false)
    expect(isValidPluginId('a/b')).toBe(false)
    expect(isValidPluginId('ai.widget.clip-vault')).toBe(true)
  })

  it('validates DEFAULT_SCENE_GRAPH schema', () => {
    const parsed = SceneGraphSchema.safeParse(DEFAULT_SCENE_GRAPH)
    expect(parsed.success).toBe(true)
  })

  it('migrates v1 scenes to the macOS light/dark themes without losing the layout', () => {
    const v1 = {
      version: 1,
      layoutMode: 'tiling',
      theme: { presetId: 'pixel-retro', '--desk-bg-surface': 'rgba(26, 28, 44, 0.92)' },
      nodes: [{ id: 'n1', pluginId: 'builtin.clock-note', x: 10, y: 60, w: 300, h: 200 }],
    }
    const migrated = SceneGraphSchema.safeParse(v1)
    expect(migrated.success).toBe(true)
    if (migrated.success) {
      // v1 → v2 (theme). The v2 → v3 step needs plugin manifests and lives in the client.
      expect(migrated.data.version).toBe(2)
      expect(migrated.data.theme).toEqual(THEME_PRESETS['glass-dark'])
      expect(migrated.data.layoutMode).toBe('tiling')
      expect(migrated.data.nodes).toHaveLength(1)
    }

    const v1Light = SceneGraphSchema.safeParse({ version: 1, theme: { presetId: 'glass-light' } })
    expect(v1Light.success && v1Light.data.theme).toEqual(THEME_PRESETS['glass-light'])

    // v2 scenes pass through untouched so the client can run its own migration on them.
    const v2 = SceneGraphSchema.safeParse({
      version: 2,
      layoutMode: 'tiling',
      theme: THEME_PRESETS['glass-light'],
    })
    expect(v2.success && v2.data.version).toBe(2)
    expect(v2.success && v2.data.layoutMode).toBe('tiling')
    expect(SCENE_VERSION).toBeGreaterThan(2)

    // A corrupt theme falls back to the default preset but keeps the rest of the scene.
    const corrupt = SceneGraphSchema.safeParse({
      version: SCENE_VERSION,
      layoutMode: 'grid',
      theme: { presetId: 'nope' },
    })
    expect(corrupt.success).toBe(true)
    if (corrupt.success) {
      expect(corrupt.data.theme).toEqual(THEME_PRESETS['glass-dark'])
      expect(corrupt.data.layoutMode).toBe('grid')
    }
  })

  it('snaps coordinates cleanly to 12-column grid', () => {
    const snapped = snapRectToGrid(
      { x: 35, y: 74, w: 300, h: 190 },
      DEFAULT_SCENE_GRAPH.grid,
      { w: 1280, h: 800 }
    )
    expect(snapped.x).toBeGreaterThanOrEqual(20)
    expect(snapped.y).toBeGreaterThanOrEqual(52)
    expect(snapped.w).toBeGreaterThanOrEqual(160)
    expect(snapped.h).toBeGreaterThanOrEqual(120)
  })

  it('computes non-overlapping tiling rects', () => {
    const rects = computeTilingRects(['a', 'b', 'c', 'd'], { w: 1280, h: 720 }, 52, 14, 20)
    expect(Object.keys(rects)).toEqual(['a', 'b', 'c', 'd'])
    expect(rects.a.x + rects.a.w).toBeLessThanOrEqual(rects.b.x)
    expect(rects.a.y + rects.a.h).toBeLessThanOrEqual(rects.c.y)
  })

  it('finds free unoccupied rectangle avoiding existing widgets', () => {
    const occupied = [
      { x: 24, y: 68, w: 360, h: 280 },
      { x: 404, y: 68, w: 340, h: 250 },
    ]
    const free = findFreeRect(occupied, 320, 240, { w: 1280, h: 800 }, 68, 16, 24)
    const overlaps = occupied.some(
      (r) => free.x < r.x + r.w && free.x + free.w > r.x && free.y < r.y + r.h && free.y + free.h > r.y
    )
    expect(overlaps).toBe(false)
  })
})
