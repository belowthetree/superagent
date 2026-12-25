import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { registerBuiltinHostPlugins } from '@superagent/builtin-plugins/host'
import {
  collectSpotlightItems,
  createDefaultSpotlightProviders,
  matchSpotlightApps,
  type SpotlightSearchProvider,
} from '../packages/builtin-plugins/src/plugin-launcher/providers'
import { resolveShellSlotState } from '../packages/client-shell/src/compositor/shell-slots'
import type { MergedDeskConfig, OsWindowInfo } from '@superagent/shared'

const tempDirs: string[] = []

async function createHostCtx(opts?: { disableSwitcher?: boolean; disableWm?: boolean }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p6-test-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    isSmokeTest: true,
    autoGrantPermissions: true,
    getWorkAreaPx: () => ({ x: 0, y: 40, w: 1200, h: 800 }),
  }
  ctx.provide('hostDeps', deps)
  const gateway = new IpcGatewayService(ctx)
  const configPatch = new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  const osBridge = new OSBridgeService(ctx)
  new InspectHostService(ctx)

  if (opts?.disableSwitcher) {
    await configPatch.setPluginEnabled('plugin-window-switcher', false)
  }
  if (opts?.disableWm) {
    await configPatch.setPluginEnabled('plugin-window-manager', false)
  }

  await registerBuiltinHostPlugins(ctx)
  return { ctx, gateway, configPatch, osBridge }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 6: builtin module pluginization, shell slots & Spotlight providers', () => {
  it('mounts ctx.wm and ctx.switcher via registerBuiltinHostPlugins, supports custom layout strategy, blocks Alt+Tab in tiling, and cleans up RPCs on dispose', async () => {
    const { ctx, gateway, osBridge } = await createHostCtx()

    const wm = ctx.get('wm')
    const switcher = ctx.get('switcher')
    expect(wm).toBeDefined()
    expect(switcher).toBeDefined()
    expect(gateway.hasMethod('wm.setMode')).toBe(true)
    expect(gateway.hasMethod('wm.listStrategies')).toBe(true)
    expect(gateway.hasMethod('switcher.open')).toBe(true)

    // Mock 3 managed windows
    const mockWins: OsWindowInfo[] = [
      { hwnd: '0x1', title: 'Editor', bounds: { x: 0, y: 40, w: 500, h: 400 }, windowRole: 'managed', isForeground: true },
      { hwnd: '0x2', title: 'Terminal', bounds: { x: 500, y: 40, w: 500, h: 400 }, windowRole: 'managed' },
      { hwnd: '0x3', title: 'Browser', bounds: { x: 0, y: 440, w: 500, h: 360 }, windowRole: 'managed' },
    ]
    const appliedBatches: Array<Array<{ hwnd: string; rect: { x: number; y: number; w: number; h: number } }>> = []
    vi.spyOn(osBridge, 'listOpenWindows').mockReturnValue(mockWins)
    vi.spyOn(osBridge, 'listOpenWindowsFast').mockReturnValue(mockWins)
    vi.spyOn(osBridge, 'listOpenWindowsEnriched').mockResolvedValue(mockWins)
    vi.spyOn(osBridge, 'applyWindowRectsBatch').mockImplementation((placements) => {
      appliedBatches.push(placements)
      return { applied: placements.map((p) => p.hwnd), failed: [] }
    })

    // Register a custom master-stack layout strategy
    wm!.registerLayoutStrategy({
      id: 'master-stack',
      label: '主从分栏',
      computeRects(ids, area) {
        const out: Record<string, { x: number; y: number; w: number; h: number }> = {}
        if (ids.length === 0) return out
        const masterW = Math.round(area.w * 0.6)
        out[ids[0]] = { x: area.x, y: area.y, w: masterW, h: area.h }
        const stack = ids.slice(1)
        const rowH = Math.round(area.h / Math.max(1, stack.length))
        stack.forEach((id, idx) => {
          out[id] = { x: area.x + masterW, y: area.y + idx * rowH, w: area.w - masterW, h: rowH }
        })
        return out
      },
    })

    const strategies = await gateway.invokeLocal<Array<{ id: string; label: string }>>('wm.listStrategies', [])
    expect(strategies.some((s) => s.id === 'master-stack')).toBe(true)

    await wm!.setMode('master-stack')
    expect(wm!.getState().algorithm).toBe('master-stack')
    const lastBatch = appliedBatches[appliedBatches.length - 1]
    expect(lastBatch).toEqual([
      { hwnd: '0x1', rect: { x: 0, y: 40, w: 720, h: 800 } },
      { hwnd: '0x2', rect: { x: 720, y: 40, w: 480, h: 400 } },
      { hwnd: '0x3', rect: { x: 720, y: 440, w: 480, h: 400 } },
    ])

    // Tiling mode blocks switcher.openManual and switcher.onAltTab
    await wm!.setMode('tiling')
    expect(await switcher!.openManual()).toBe(false)
    expect(await switcher!.onAltTab(false)).toBe(false)

    // Free mode allows switcher again
    await wm!.setMode('free')
    const opened = await switcher!.openManual()
    expect(opened && opened.active).toBe(true)
    switcher!.cancel()

    // Fiber dispose unregisters all wm.* and switcher.* RPCs
    await ctx.fiber.dispose()
    expect(gateway.hasMethod('wm.setMode')).toBe(false)
    expect(gateway.hasMethod('switcher.open')).toBe(false)
  })

  it('respects desk.patch.yml enabled=false for plugin-window-switcher on boot', async () => {
    const { ctx, gateway } = await createHostCtx({ disableSwitcher: true })
    expect(ctx.get('wm')).toBeDefined()
    expect(ctx.get('switcher')).toBeUndefined()
    expect(gateway.hasMethod('switcher.open')).toBe(false)
    await ctx.fiber.dispose()
  })

  it('resolves Tier 0 shell slot enabled & config overrides and defaults to enabled', () => {
    expect(resolveShellSlotState(null, 'wallpaper')).toEqual({
      pluginId: 'plugin-wallpaper',
      enabled: true,
      config: {},
    })

    const merged = {
      plugins: {
        'plugin-wallpaper': { enabled: true, config: { style: 'mesh', intensity: 0.4 } },
        'plugin-focus-border': { enabled: false },
      },
    } as unknown as MergedDeskConfig

    expect(resolveShellSlotState(merged, 'wallpaper')).toEqual({
      pluginId: 'plugin-wallpaper',
      enabled: true,
      config: { style: 'mesh', intensity: 0.4 },
    })
    expect(resolveShellSlotState(merged, 'focus-border').enabled).toBe(false)
    expect(resolveShellSlotState(merged, 'launcher').enabled).toBe(true)
  })

  it('composes built-in Spotlight providers with custom third-party SearchProvider ordered by priority', () => {
    const customProvider: SpotlightSearchProvider = {
      id: 'ext.translator',
      order: 15,
      search(ctx) {
        if (!ctx.trimmedQuery.startsWith('tr ')) return []
        return [
          {
            id: 'tr:result',
            category: '翻译',
            title: `翻译：${ctx.trimmedQuery.slice(3)}`,
            subtitle: '第三方搜索提供方',
            iconKind: 'globe',
            run: () => undefined,
          },
        ]
      },
    }

    const apps = [
      { id: 'app:notepad', name: 'Notepad', path: 'notepad.exe', category: 'system' as const },
    ]
    const matchedApps = matchSpotlightApps(apps, 'tr 6*7')
    const providers = [...createDefaultSpotlightProviders(), customProvider]
    const items = collectSpotlightItems(providers, {
      query: 'tr 6*7',
      trimmedQuery: 'tr 6*7',
      lowerQuery: 'tr 6*7',
      apps,
      matchedApps,
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      layoutMode: 'tiling',
      actions: {
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenExternal: () => undefined,
        onOpenAgent: () => undefined,
        onOpenSwitcher: () => undefined,
        onToggleAltTabHook: () => undefined,
        onToggleEditMode: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
      },
    })

    // Custom provider (order 15) appears before apps (20) & web search (100)
    expect(items[0].id).toBe('tr:result')
    expect(items.some((i) => i.id === 'web:search')).toBe(true)

    // Built-in calculator still works cleanly and tiling mode omits window switcher command
    const calcItems = collectSpotlightItems(providers, {
      query: '6 * 7',
      trimmedQuery: '6 * 7',
      lowerQuery: '6 * 7',
      apps,
      matchedApps: [],
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      layoutMode: 'tiling',
      actions: {
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenAgent: () => undefined,
        onOpenSwitcher: () => undefined,
        onToggleAltTabHook: () => undefined,
        onToggleEditMode: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
      },
    })
    expect(calcItems[0].id).toBe('calc:result')
    expect(calcItems[0].title).toBe('= 42')
    expect(calcItems.some((i) => i.id === 'cmd:window-switcher')).toBe(false)

    // Unified agent command replaces legacy AI studio command
    const cmdItems = collectSpotlightItems(providers, {
      query: '智体',
      trimmedQuery: '智体',
      lowerQuery: '智体',
      apps,
      matchedApps: [],
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      layoutMode: 'free',
      actions: {
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenExternal: () => undefined,
        onOpenAgent: () => undefined,
        onOpenSwitcher: () => undefined,
        onToggleAltTabHook: () => undefined,
        onToggleEditMode: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
      },
    })
    expect(cmdItems.some((i) => i.id === 'cmd:agent')).toBe(true)
    expect(cmdItems.some((i) => i.id === 'cmd:ai-studio')).toBe(false)
  })

  it('allows wm.suspend() to resume focus-border watching and config hot-reload, while wm.dispose() stops permanently', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p6-suspend-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir,
      isSmokeTest: false,
      isLivenessTest: false,
      autoGrantPermissions: true,
      getWorkAreaPx: () => ({ x: 0, y: 40, w: 1200, h: 800 }),
      getPrimaryDisplayMetrics: () => ({ bounds: { x: 0, y: 0, w: 1280, h: 800 }, scaleFactor: 1 }),
      getOverlayPhysicalBounds: () => ({ x: 0, y: 0, w: 1280, h: 800 }),
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    const configPatch = new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    const osBridge = new OSBridgeService(ctx)
    new InspectHostService(ctx)
    await registerBuiltinHostPlugins(ctx)

    const wm = ctx.get('wm')!
    await wm.setMode('tiling')
    const focusSpy = vi.spyOn(osBridge, 'getFocusedWindowFrame').mockReturnValue({
      hwnd: '0xabc',
      title: 'Test Window',
      rectPx: { x: 100, y: 100, w: 500, h: 400 },
      isMaximized: false,
    })

    // Non-tiling modes suppress the focus border completely.
    for (const nonTiling of ['free', 'grid', 'monocle', 'agent-deck'] as const) {
      await wm.setMode(nonTiling)
      wm.refreshFocusBorder()
      expect(wm.getFocusBorder().active).toBe(false)
    }

    await wm.setMode('tiling')

    // Suspend simulates Panic Hatch: clears state without permanently disposing
    wm.suspend()
    expect(wm.getFocusBorder().active).toBe(false)

    // Resume after exiting panic mode
    wm.startFocusBorderWatch()
    wm.refreshFocusBorder()
    if (process.platform === 'win32') {
      expect(focusSpy).toHaveBeenCalled()
      expect(wm.getFocusBorder().active).toBe(true)
    }

    // Config hot-reload still works after suspend() + resume
    await configPatch.setPluginEnabled('plugin-focus-border', false)
    await new Promise((r) => setTimeout(r, 30))
    expect(wm.getFocusBorder().active).toBe(false)

    await configPatch.setPluginEnabled('plugin-focus-border', true)
    await new Promise((r) => setTimeout(r, 30))
    if (process.platform === 'win32') {
      expect(wm.getFocusBorder().active).toBe(true)
    }

    // Permanent dispose stops refreshFocusBorder completely
    focusSpy.mockClear()
    wm.dispose()
    wm.refreshFocusBorder()
    expect(focusSpy).not.toHaveBeenCalled()
    expect(wm.getFocusBorder().active).toBe(false)

    await ctx.fiber.dispose()
  })

  it('skips the focus border for a maximized window', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p6-maximized-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir,
      isSmokeTest: false,
      isLivenessTest: false,
      autoGrantPermissions: true,
      getWorkAreaPx: () => ({ x: 0, y: 40, w: 1200, h: 800 }),
      getPrimaryDisplayMetrics: () => ({ bounds: { x: 0, y: 0, w: 1280, h: 800 }, scaleFactor: 1 }),
      getOverlayPhysicalBounds: () => ({ x: 0, y: 0, w: 1280, h: 800 }),
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    const osBridge = new OSBridgeService(ctx)
    new InspectHostService(ctx)
    await registerBuiltinHostPlugins(ctx)

    const wm = ctx.get('wm')!
    const focusSpy = vi.spyOn(osBridge, 'getFocusedWindowFrame').mockReturnValue({
      hwnd: '0xdef',
      title: 'Maximized Window',
      rectPx: { x: 0, y: 0, w: 1280, h: 800 },
      isMaximized: true,
    })

    wm.refreshFocusBorder()
    if (process.platform === 'win32') {
      expect(focusSpy).toHaveBeenCalled()
    }
    // A full-screen transparent overlay over a maximized window would only cost it its
    // hardware video overlay, and the ring would sit on the screen edges anyway.
    expect(wm.getFocusBorder().active).toBe(false)

    await ctx.fiber.dispose()
  })
})
