import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCENE_GRAPH,
  DeskPluginManifestSchema,
  SCENE_VERSION,
  SceneGraphSchema,
  THEME_PRESETS,
  computeTilingRects,
  extractDefaultProps,
  filterNodesForDisplay,
  findFreeRect,
  formatDisplayBadge,
  isValidPluginId,
  resolveNodeEffectiveDisplay,
  snapRectToGrid,
  type DisplayMetrics,
  type SceneNode,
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

  it('parses v3 -> v4 scenes preserving optional displayKey and keeping v1/v2 migrations intact', () => {
    expect(SCENE_VERSION).toBe(4)

    const v3 = SceneGraphSchema.safeParse({
      version: 3,
      layoutMode: 'tiling',
      theme: THEME_PRESETS['glass-light'],
      nodes: [
        { id: 'n-primary', pluginId: 'builtin.clock-note', x: 10, y: 60, w: 300, h: 200 },
        {
          id: 'n-secondary',
          pluginId: 'builtin.tier2-monitor',
          x: 20,
          y: 70,
          w: 320,
          h: 220,
          displayKey: 'DELL-U2723QE-1920x1080',
        },
      ],
    })
    expect(v3.success).toBe(true)
    if (v3.success) {
      expect(v3.data.layoutMode).toBe('tiling')
      expect(v3.data.nodes).toHaveLength(2)
      expect(v3.data.nodes[0].displayKey).toBeUndefined()
      expect(v3.data.nodes[1].displayKey).toBe('DELL-U2723QE-1920x1080')
    }

    // Invalid empty displayKey is rejected by the schema.
    const invalid = SceneGraphSchema.safeParse({
      version: SCENE_VERSION,
      nodes: [
        { id: 'bad', pluginId: 'builtin.clock-note', x: 0, y: 0, w: 200, h: 120, displayKey: '' },
      ],
    })
    expect(invalid.success).toBe(false)
  })

  it('resolves display ownership with hot-unplug fallback and re-plug restoration', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'PRIMARY-2560x1440',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 2560, h: 1440 },
      workAreaDip: { x: 0, y: 0, w: 2560, h: 1400 },
      boundsPx: { x: 0, y: 0, w: 2560, h: 1440 },
      workAreaPx: { x: 0, y: 0, w: 2560, h: 1400 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'SECONDARY-1920x1080',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 2560, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 2560, y: 0, w: 1920, h: 1040 },
      boundsPx: { x: 2560, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 2560, y: 0, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const nodeOnPrimary: SceneNode = {
      id: 'a',
      pluginId: 'builtin.clock-note',
      x: 0,
      y: 0,
      w: 200,
      h: 120,
      zIndex: 1,
      frameless: false,
      locked: false,
      visible: true,
      props: {},
    }
    const nodeOnSecondary: SceneNode = {
      ...nodeOnPrimary,
      id: 'b',
      pluginId: 'builtin.tier2-monitor',
      displayKey: secondary.displayKey,
    }
    const nodes = [nodeOnPrimary, nodeOnSecondary]

    // Both displays online: each screen only sees its own widgets.
    const both = [primary, secondary]
    expect(resolveNodeEffectiveDisplay(nodeOnPrimary, both)?.id).toBe('primary')
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, both)?.id).toBe('secondary')
    expect(filterNodesForDisplay(nodes, primary, both).map((n) => n.id)).toEqual(['a'])
    expect(filterNodesForDisplay(nodes, secondary, both).map((n) => n.id)).toEqual(['b'])

    // Secondary unplugged: its widget falls back to primary, displayKey untouched.
    const onlyPrimary = [primary]
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, onlyPrimary)?.id).toBe('primary')
    expect(filterNodesForDisplay(nodes, primary, onlyPrimary).map((n) => n.id)).toEqual(['a', 'b'])
    expect(nodeOnSecondary.displayKey).toBe(secondary.displayKey)
    // With <= 1 displays all nodes are returned regardless of target.
    expect(filterNodesForDisplay(nodes, primary, onlyPrimary).map((n) => n.id)).toEqual(['a', 'b'])

    // Re-plugged: the widget automatically returns to the secondary display.
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, both)?.id).toBe('secondary')
    expect(filterNodesForDisplay(nodes, secondary, both).map((n) => n.id)).toEqual(['b'])

    // Empty displays / no target fallback safely.
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, [])).toBeNull()
    expect(filterNodesForDisplay(nodes, null, both)).toHaveLength(2)
  })

  it('formats display badges only on multi-monitor setups with primary first', () => {
    const primary: DisplayMetrics = {
      id: 'p',
      displayKey: 'P',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1000, h: 800 },
      workAreaDip: { x: 0, y: 0, w: 1000, h: 760 },
      boundsPx: { x: 0, y: 0, w: 1000, h: 800 },
      workAreaPx: { x: 0, y: 0, w: 1000, h: 760 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      ...primary,
      id: 's',
      displayKey: 'S',
      isPrimary: false,
    }
    const tertiary: DisplayMetrics = {
      ...primary,
      id: 't',
      displayKey: 'T',
      isPrimary: false,
    }

    expect(formatDisplayBadge('p', [primary])).toBeUndefined()
    expect(formatDisplayBadge(undefined, [primary, secondary])).toBeUndefined()
    // Even if the array lists a secondary first, primary is always `屏 1`.
    expect(formatDisplayBadge('p', [secondary, primary, tertiary])).toBe('屏 1')
    expect(formatDisplayBadge('s', [secondary, primary, tertiary])).toBe('屏 2')
    expect(formatDisplayBadge('t', [secondary, primary, tertiary])).toBe('屏 3')
    expect(formatDisplayBadge('missing', [primary, secondary])).toBeUndefined()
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
