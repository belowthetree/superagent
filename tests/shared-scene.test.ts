import { describe, expect, it } from 'vitest'
import {
  DEFAULT_SCENE_GRAPH,
  DeskPluginManifestSchema,
  SCENE_VERSION,
  SceneGraphSchema,
  THEME_PRESETS,
  applyCanvasLayoutModeForDisplay,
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

  it('migrates v1 scenes to the flat themes without losing the layout', () => {
    const v1 = {
      version: 1,
      layoutMode: 'tiling',
      theme: { presetId: 'pixel-retro', '--desk-bg-surface': 'rgba(26, 28, 44, 0.92)' },
      nodes: [{ id: 'n1', pluginId: 'builtin.clock-note', x: 10, y: 60, w: 300, h: 200 }],
    }
    const migrated = SceneGraphSchema.safeParse(v1)
    expect(migrated.success).toBe(true)
    if (migrated.success) {
      // v1 → v2（主题重置为扁平预设）。v2 → v3 步骤依赖插件清单，位于客户端执行。
      expect(migrated.data.version).toBe(2)
      expect(migrated.data.theme).toEqual(THEME_PRESETS['flat-dark'])
      expect(migrated.data.layoutMode).toBe('tiling')
      expect(migrated.data.nodes).toHaveLength(1)
    }

    const v1Light = SceneGraphSchema.safeParse({ version: 1, theme: { presetId: 'glass-light' } })
    expect(v1Light.success && v1Light.data.theme).toEqual(THEME_PRESETS['flat-light'])

    // v2 场景保持原版本号，以便客户端对其执行自身迁移。
    const v2 = SceneGraphSchema.safeParse({
      version: 2,
      layoutMode: 'tiling',
      theme: { presetId: 'glass-light' },
    })
    expect(v2.success && v2.data.version).toBe(2)
    expect(v2.success && v2.data.layoutMode).toBe('tiling')
    expect(SCENE_VERSION).toBeGreaterThan(2)

    // 损坏的主题回退到默认扁平预设，同时保留场景的其余部分。
    const corrupt = SceneGraphSchema.safeParse({
      version: SCENE_VERSION,
      layoutMode: 'grid',
      theme: { presetId: 'nope' },
    })
    expect(corrupt.success).toBe(true)
    if (corrupt.success) {
      expect(corrupt.data.theme).toEqual(THEME_PRESETS['flat-light'])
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
    expect(SCENE_VERSION).toBe(7)

    const v3 = SceneGraphSchema.safeParse({
      version: 3,
      layoutMode: 'tiling',
      theme: THEME_PRESETS['flat-light'],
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

    // schema 会拒绝无效的空 displayKey。
    const invalid = SceneGraphSchema.safeParse({
      version: SCENE_VERSION,
      nodes: [
        { id: 'bad', pluginId: 'builtin.clock-note', x: 0, y: 0, w: 200, h: 120, displayKey: '' },
      ],
    })
    expect(invalid.success).toBe(false)
  })

  it('upgrades saved v4/v5/v6 scenes to flat presets while preserving hand-tuned tokens', () => {
    // 场景 v4 发布时的原始 glass-light 令牌（彩色壁纸、蓝色强调色）。
    const legacyLight = {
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

    const v4Untouched = SceneGraphSchema.safeParse({
      version: 4,
      theme: legacyLight,
      wallpaperProps: { style: 'aurora', showGridLines: true, intensity: 0.7 },
    })
    expect(v4Untouched.success && v4Untouched.data.theme).toEqual(THEME_PRESETS['flat-light'])
    expect(v4Untouched.success && v4Untouched.data.wallpaperProps.style).toBe('flat')
    expect(v4Untouched.success && v4Untouched.data.wallpaperProps.showGridLines).toBe(false)
    // 版本号留给客户端自身的迁移去递增并持久化。
    expect(v4Untouched.success && v4Untouched.data.version).toBe(4)

    const v5Light = SceneGraphSchema.safeParse({
      version: 5,
      theme: { presetId: 'glass-light' },
      wallpaperProps: { style: 'aurora', showGridLines: true },
    })
    expect(v5Light.success && v5Light.data.theme).toEqual(THEME_PRESETS['flat-light'])
    expect(v5Light.success && v5Light.data.wallpaperProps.style).toBe('flat')

    // 手动调整的强调色得以保留；其余仍为旧预设值的令牌会被升级为扁平样式。
    const tuned = SceneGraphSchema.safeParse({
      version: 4,
      theme: { ...legacyLight, '--desk-accent': '#ff2d55' },
    })
    expect(tuned.success && tuned.data.theme.presetId).toBe('flat-light')
    expect(tuned.success && tuned.data.theme['--desk-accent']).toBe('#ff2d55')
    expect(tuned.success && tuned.data.theme['--desk-bg-surface']).toBe(
      THEME_PRESETS['flat-light']['--desk-bg-surface']
    )

    // v5 glass-dark 自动收敛为 flat-dark。
    const dark = SceneGraphSchema.safeParse({ version: 5, theme: { presetId: 'glass-dark' } })
    expect(dark.success && dark.data.theme).toEqual(THEME_PRESETS['flat-dark'])

    // v6 中显式选择的 glass-light / glass-dark 同样收敛为对应的扁平预设。
    const v6GlassLight = SceneGraphSchema.safeParse({
      version: 6,
      theme: { presetId: 'glass-light' },
    })
    expect(v6GlassLight.success && v6GlassLight.data.theme).toEqual(THEME_PRESETS['flat-light'])
    const v6GlassDark = SceneGraphSchema.safeParse({
      version: 6,
      theme: { presetId: 'glass-dark' },
    })
    expect(v6GlassDark.success && v6GlassDark.data.theme).toEqual(THEME_PRESETS['flat-dark'])

    // v7 场景原样保留（含用户自定义 token）。
    const v7Custom = SceneGraphSchema.safeParse({
      version: 7,
      theme: { ...THEME_PRESETS['flat-light'], '--desk-accent': '#123456' },
    })
    expect(v7Custom.success && v7Custom.data.theme['--desk-accent']).toBe('#123456')
    expect(v7Custom.success && v7Custom.data.theme['--desk-bg-surface']).toBe('#ffffff')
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

    // 双屏均在线：每块屏幕仅显示各自的挂件。
    const both = [primary, secondary]
    expect(resolveNodeEffectiveDisplay(nodeOnPrimary, both)?.id).toBe('primary')
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, both)?.id).toBe('secondary')
    expect(filterNodesForDisplay(nodes, primary, both).map((n) => n.id)).toEqual(['a'])
    expect(filterNodesForDisplay(nodes, secondary, both).map((n) => n.id)).toEqual(['b'])

    // 副屏拔出：其挂件回退到主屏，displayKey 保持不变。
    const onlyPrimary = [primary]
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, onlyPrimary)?.id).toBe('primary')
    expect(filterNodesForDisplay(nodes, primary, onlyPrimary).map((n) => n.id)).toEqual(['a', 'b'])
    expect(nodeOnSecondary.displayKey).toBe(secondary.displayKey)
    // 显示器数量 <= 1 时，无论目标为何都会返回所有节点。
    expect(filterNodesForDisplay(nodes, primary, onlyPrimary).map((n) => n.id)).toEqual(['a', 'b'])

    // 重新接入：挂件自动返回副屏。
    expect(resolveNodeEffectiveDisplay(nodeOnSecondary, both)?.id).toBe('secondary')
    expect(filterNodesForDisplay(nodes, secondary, both).map((n) => n.id)).toEqual(['b'])

    // 空显示器列表 / 无目标时安全兜底。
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
    // 即使数组中副屏排在前面，主屏始终为 `屏 1`。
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

  it('isolates canvas tiling/grid layout changes to the target display without mutating other displays', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'PRIMARY-2560x1440',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 2560, h: 1440 },
      workAreaDip: { x: 0, y: 40, w: 2560, h: 1400 },
      boundsPx: { x: 0, y: 0, w: 2560, h: 1440 },
      workAreaPx: { x: 0, y: 40, w: 2560, h: 1400 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'SECONDARY-1920x1080',
      isPrimary: false,
      boundsDip: { x: 2560, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 2560, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 2560, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 2560, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const displays = [primary, secondary]

    const initialScene = {
      ...DEFAULT_SCENE_GRAPH,
      nodes: [
        {
          id: 'p-1',
          pluginId: 'builtin.clock-note',
          x: 33,
          y: 77,
          w: 310,
          h: 215,
          zIndex: 1,
          frameless: false,
          locked: false,
          visible: true,
          props: {},
        },
        {
          id: 'p-2',
          pluginId: 'builtin.tier2-monitor',
          x: 380,
          y: 95,
          w: 340,
          h: 240,
          zIndex: 2,
          frameless: false,
          locked: false,
          visible: true,
          props: {},
        },
        {
          id: 's-1',
          pluginId: 'ai.widget.sec-note',
          displayKey: secondary.displayKey,
          x: 111,
          y: 123,
          w: 295,
          h: 195,
          zIndex: 1,
          frameless: false,
          locked: false,
          visible: true,
          props: {},
        },
      ],
    }

    // 在主屏执行画布平铺：仅主屏 p-1 / p-2 重排，副屏 s-1 坐标与尺寸纹丝不动
    const tiledPrimary = applyCanvasLayoutModeForDisplay(
      initialScene,
      'tiling',
      { w: 2560, h: 1440 },
      primary,
      displays
    )
    const secAfterPrimaryTile = tiledPrimary.nodes.find((n) => n.id === 's-1')!
    expect(secAfterPrimaryTile).toEqual(initialScene.nodes[2])
    expect(tiledPrimary.nodes.find((n) => n.id === 'p-1')!.w).toBeGreaterThan(800)

    // 在副屏执行网格吸附：仅副屏 s-1 对齐网格，主屏节点保持原状
    const griddedSecondary = applyCanvasLayoutModeForDisplay(
      tiledPrimary,
      'grid',
      { w: 1920, h: 1080 },
      secondary,
      displays
    )
    expect(griddedSecondary.nodes.find((n) => n.id === 'p-1')).toEqual(
      tiledPrimary.nodes.find((n) => n.id === 'p-1')
    )
    expect(griddedSecondary.nodes.find((n) => n.id === 's-1')).not.toEqual(initialScene.nodes[2])
  })

  it('exposes only flat presets with opaque surfaces and token-based elevation', () => {
    expect(Object.keys(THEME_PRESETS)).toEqual(['flat-light', 'flat-dark'])

    // 表面必须是不透明纯色：无 rgba、无渐变。
    expect(THEME_PRESETS['flat-light']['--desk-bg-surface']).toBe('#ffffff')
    expect(THEME_PRESETS['flat-light']['--desk-bg-surface-strong']).toBe('#ffffff')
    expect(THEME_PRESETS['flat-light']['--desk-bg-wallpaper'].startsWith('#')).toBe(true)
    expect(THEME_PRESETS['flat-dark']['--desk-bg-surface'].startsWith('rgba(')).toBe(false)
    expect(THEME_PRESETS['flat-dark']['--desk-bg-surface-strong'].startsWith('rgba(')).toBe(false)

    // 3 档 elevation：浮层与模态各一档，贴面元素无阴影。
    expect(THEME_PRESETS['flat-light']['--desk-shadow-1']).toBeTruthy()
    expect(THEME_PRESETS['flat-light']['--desk-shadow-2']).toBeTruthy()
    expect(THEME_PRESETS['flat-dark']['--desk-shadow-1']).toBeTruthy()

    // 扁平预设不再携带新拟物 / 毛玻璃专用 token。
    expect('--desk-blur' in THEME_PRESETS['flat-light']).toBe(false)
    expect('--desk-shadow' in THEME_PRESETS['flat-light']).toBe(false)
    expect('--desk-material' in THEME_PRESETS['flat-dark']).toBe(false)

    // 强调色为石墨近黑，深色下反转。
    expect(THEME_PRESETS['flat-light']['--desk-accent']).toBe('#16181d')
    expect(THEME_PRESETS['flat-dark']['--desk-accent']).toBe('#eceef2')
    expect(THEME_PRESETS['flat-light']['--desk-text-on-accent']).toBe('#ffffff')
    expect(THEME_PRESETS['flat-dark']['--desk-text-on-accent']).toBe('#16181d')

    // 圆角 4 档。
    expect(THEME_PRESETS['flat-light']['--desk-radius-xs']).toBe('6px')
    expect(THEME_PRESETS['flat-light']['--desk-radius-sm']).toBe('8px')
    expect(THEME_PRESETS['flat-light']['--desk-radius']).toBe('10px')
    expect(THEME_PRESETS['flat-light']['--desk-radius-lg']).toBe('14px')
  })
})
