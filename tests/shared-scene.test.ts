import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCENE_GRAPH,
  DeskPluginManifestSchema,
  SceneGraphSchema,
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
