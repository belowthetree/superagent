import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import YAML from 'yaml'
import {
  DEFAULT_SMART_OVERLAY_CONFIG,
  EDGE_DOCK_CLOSE_ANIM_MS,
  LayoutModeSchema,
  MonitorsConfigSchema,
  NOTIFICATION_SLOT_ID,
  OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP,
  OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP,
  OVERLAY_THIN_HANDLE_HEIGHT_DIP,
  OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP,
  OVERLAY_THIN_HANDLE_WIDTH_DIP,
  PerMonitorConfigSchema,
  SceneNodeSchema,
  SmartOverlayConfigPatchSchema,
  SmartOverlayConfigSchema,
  WindowRoleSchema,
  buildStableOverlayDockWindows,
  clampWidgetWindowRectDip,
  computeOverlayBottomAppBarHeightDip,
  computeOverlayDockBoundsDip,
  computeRetractedHandleRectDip,
  hasMaximizedWindowOnDisplay,
  isCursorInDockRevealZone,
  isPerMonitorLayoutMode,
  isSmartOverlayMode,
  mergeSmartOverlayConfigPatches,
  normalizeEdgeDockConfig,
  normalizeSmartOverlayConfig,
  reduceOverlayDrawerNavigation,
  type PerMonitorLayoutMode,
} from '@superagent/shared'
import {
  ChatToggleController,
  ConfigPatchService,
  EdgeDockManagerService,
  IpcGatewayService,
  MockNativeTransport,
  OSBridgeService,
  OverlayDockManager,
  OverlayDrawerController,
  OverlayFocusController,
  SandboxHostService,
  SmartOverlayModeCoordinator,
  VOICE_ALLOWED_WINDOW_ROLES,
  WidgetWindowManagerService,
  buildSmartOverlayHookProfile,
  buildSmartOverlayTrayMenuSpec,
  evaluateCanDeliverToActiveAgentComposer,
  evaluatePermissionCheck,
  evaluatePermissionRequest,
  shouldKeepOverlayInteractiveOnViewClose,
  type HostRuntimeDeps,
  type ShellPermissionOriginEnv,
} from '@superagent/host-kernel'
import { WindowManagerService } from '../packages/builtin-plugins/src/plugin-window-manager/host'
import { createCommandsProvider } from '../packages/builtin-plugins/src/plugin-launcher/providers'
import { registerBuiltinDesktopTools } from '../packages/builtin-plugins/src/plugin-agent/tool-registry'
import {
  dispatchRemoteRpc,
  type RemoteRpcContext,
} from '../packages/builtin-plugins/src/plugin-remote-bridge/acl'
import { OVERLAY_DOCK_HIDE_DELAY_MS, OVERLAY_DOCK_HOVER_DELAY_MS } from '@superagent/shared'

const tempDirs: string[] = []
const contexts: Context[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeFakeIpcMain() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  return {
    handle(channel: string, fn: (...args: unknown[]) => unknown) {
      handlers.set(channel, fn)
    },
    removeHandler(channel: string) {
      handlers.delete(channel)
    },
    on() {},
    removeListener() {},
  }
}

async function setupHost(opts?: { transport?: MockNativeTransport }) {
  const userdataDir = makeTempDir('sa-phase36-')
  const ctx = new Context()
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: path.resolve(__dirname, '..'),
    sharedRuntimeDir: path.join(userdataDir, 'shared-runtime'),
    tier2WorkerPath: path.join(userdataDir, 'tier2-worker.js'),
    sandboxPreloadPath: path.join(userdataDir, 'sandbox-preload.cjs'),
    nativeHookPath: path.join(userdataDir, 'sa-key-hook.exe'),
    isSmokeTest: true,
    disableWin32Mutations: true,
    topbarHeight: 40,
    hostVersion: '0.9.9',
    sdkProtocolVersion: 1,
    nativeTransport: opts?.transport,
    getDesktopWindow: () => null,
    getTopbarWindow: () => null,
    getOverlayWindow: () => null,
    getAllWindows: () => [],
    toggleOverlayView: () => {},
    openRecovery: () => {},
    getRecoverySnapshot: () => null,
    rebootHost: async () => {},
    exitPanicMode: () => {},
    getCurrentTheme: () => ({} as never),
    getOccupiedRects: () => [],
  }
  ctx.provide('hostDeps', deps)
  const gateway = new IpcGatewayService(ctx, makeFakeIpcMain() as never)
  const configPatch = new ConfigPatchService(ctx)
  const osBridge = new OSBridgeService(ctx, {})
  contexts.push(ctx)
  return { ctx, gateway, configPatch, osBridge, userdataDir }
}

afterEach(async () => {
  while (contexts.length > 0) {
    const ctx = contexts.pop()
    await ctx?.fiber.dispose()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Phase 36.1 · Shared smart-overlay contracts & pure algorithms', () => {
  it('classifies smart-overlay mode accurately and keeps client export pure', () => {
    expect(isSmartOverlayMode('smart-overlay')).toBe(true)
    for (const mode of ['free', 'tiling', 'grid', 'monocle', 'agent-deck', '', null, undefined]) {
      expect(isSmartOverlayMode(mode)).toBe(false)
    }

    for (const mode of ['free', 'tiling', 'grid', 'monocle', 'agent-deck'] as const) {
      expect(isPerMonitorLayoutMode(mode)).toBe(true)
    }
    for (const mode of ['smart-overlay', '', null, undefined]) {
      expect(isPerMonitorLayoutMode(mode)).toBe(false)
    }

    const root = path.resolve(__dirname, '..')
    const smartOverlaySrc = fs.readFileSync(
      path.join(root, 'packages/shared/src/smart-overlay.ts'),
      'utf8'
    )
    const clientSrc = fs.readFileSync(path.join(root, 'packages/shared/src/client.ts'), 'utf8')
    expect(clientSrc).toContain("export * from './smart-overlay'")
    expect(smartOverlaySrc).not.toMatch(/from\s+['"](?:zod|electron|node:[^'"]+)['"]/)
    expect(clientSrc).not.toMatch(/from\s+['"](?:zod|electron|node:[^'"]+|.*schemas)['"]/)
  })

  it('normalizes SmartOverlayConfig with deck.pagerSide inheritance and strict clamping', () => {
    const base = normalizeSmartOverlayConfig(undefined, 'left')
    expect(base.pagerSide).toBe('left')
    expect(base.retractedEdgeMode).toBe(DEFAULT_SMART_OVERLAY_CONFIG.retractedEdgeMode)
    expect(base.drawerWidthRatio).toBe(1.0)
    expect(base.autoRetractOnBlur).toBe(true)
    expect(base.globalWinArrowPull).toBe(false)
    expect(base.dock.position).toBe('bottom-center')
    expect(base.dock.autoHide).toBe('always-visible')
    expect(base.dock.size).toBe(48)
    expect(base.dock.hideOnMaximized).toBe(true)
    expect(base.widgets.enabled).toBe(true)
    expect(base.widgets.defaultPinned).toBe(false)
    expect(base.widgets.maxOpenWindows).toBe(16)

    const overridden = normalizeSmartOverlayConfig(
      {
        pagerSide: 'right',
        retractedEdgeMode: 'hidden',
        drawerWidthRatio: 0.1,
        autoRetractOnBlur: false,
        globalWinArrowPull: true,
        drawerDisplayTarget: 'active',
        dock: { position: 'bottom-center', autoHide: 'always-visible', size: 200, fullscreenAutoHide: false },
        widgets: { enabled: false, defaultPinned: true, maxOpenWindows: 99 },
      },
      'left'
    )
    expect(overridden.pagerSide).toBe('right')
    expect(overridden.retractedEdgeMode).toBe('hidden')
    expect(overridden.drawerWidthRatio).toBe(0.45)
    expect(overridden.autoRetractOnBlur).toBe(false)
    expect(overridden.globalWinArrowPull).toBe(true)
    expect(overridden.drawerDisplayTarget).toBe('active')
    expect(overridden.dock).toEqual({
      position: 'bottom-center',
      autoHide: 'always-visible',
      size: 72,
      fullscreenAutoHide: false,
      hideOnMaximized: true,
    })
    expect(overridden.widgets).toEqual({
      enabled: false,
      defaultPinned: true,
      maxOpenWindows: 32,
    })

    const noFallback = normalizeSmartOverlayConfig({
      drawerWidthRatio: Number.NaN,
      widgets: { maxOpenWindows: 0 },
    })
    expect(noFallback.pagerSide).toBeUndefined()
    expect(noFallback.drawerWidthRatio).toBe(1.0)
    expect(noFallback.widgets.maxOpenWindows).toBe(1)
  })

  it('reduces overlay drawer navigation identically for right and left mirrored pagerSide', () => {
    // pagerSide: 'right' -> returnDir='l', enterDir='r'
    expect(reduceOverlayDrawerNavigation('retracted', { type: 'nav', dir: 'r' }, 'right')).toEqual({
      phase: 'retracted',
      changed: false,
    })
    expect(reduceOverlayDrawerNavigation('retracted', { type: 'nav', dir: 'l' }, 'right')).toEqual({
      phase: 'home',
      changed: true,
    })
    expect(reduceOverlayDrawerNavigation('home', { type: 'nav', dir: 'l' }, 'right')).toEqual({
      phase: 'router-viewer',
      changed: true,
    })
    expect(reduceOverlayDrawerNavigation('home', { type: 'nav', dir: 'r' }, 'right')).toEqual({
      phase: 'retracted',
      changed: true,
    })
    expect(
      reduceOverlayDrawerNavigation('router-viewer', { type: 'nav', dir: 'r' }, 'right')
    ).toEqual({
      phase: 'home',
      changed: true,
    })
    expect(
      reduceOverlayDrawerNavigation('router-viewer', { type: 'nav', dir: 'l' }, 'right')
    ).toEqual({
      phase: 'router-viewer',
      changed: false,
    })

    // pagerSide: 'left' -> mirrored (returnDir='r', enterDir='l')
    expect(reduceOverlayDrawerNavigation('retracted', { type: 'nav', dir: 'r' }, 'left')).toEqual({
      phase: 'home',
      changed: true,
    })
    expect(reduceOverlayDrawerNavigation('home', { type: 'nav', dir: 'r' }, 'left')).toEqual({
      phase: 'router-viewer',
      changed: true,
    })
    expect(reduceOverlayDrawerNavigation('home', { type: 'nav', dir: 'l' }, 'left')).toEqual({
      phase: 'retracted',
      changed: true,
    })
    expect(
      reduceOverlayDrawerNavigation('router-viewer', { type: 'nav', dir: 'l' }, 'left')
    ).toEqual({
      phase: 'home',
      changed: true,
    })

    // open / retract / toggle actions
    expect(reduceOverlayDrawerNavigation('retracted', { type: 'open' })).toEqual({
      phase: 'home',
      changed: true,
    })
    expect(
      reduceOverlayDrawerNavigation('home', { type: 'open', phase: 'router-viewer' })
    ).toEqual({
      phase: 'router-viewer',
      changed: true,
    })
    expect(reduceOverlayDrawerNavigation('home', { type: 'toggle', target: 'home' })).toEqual({
      phase: 'retracted',
      changed: true,
    })
    expect(
      reduceOverlayDrawerNavigation('router-viewer', { type: 'toggle', target: 'home' })
    ).toEqual({
      phase: 'home',
      changed: true,
    })
    expect(
      reduceOverlayDrawerNavigation('router-viewer', { type: 'toggle', target: 'router-viewer' })
    ).toEqual({
      phase: 'retracted',
      changed: true,
    })
    expect(reduceOverlayDrawerNavigation('retracted', { type: 'retract' })).toEqual({
      phase: 'retracted',
      changed: false,
    })
  })

  it('computes overlay dock bounds for all 4 positions respecting native taskbar workArea and negative coordinates', () => {
    const wa = { x: -1920, y: 0, w: 1920, h: 1032 } // 48px native bottom taskbar
    const topIdle = computeOverlayDockBoundsDip(wa, { position: 'top-center', size: 44 }, false)
    expect(topIdle).toEqual({
      x: -1920 + (1920 - OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP) / 2,
      y: 0,
      w: OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP,
      h: OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP,
    })

    const topExpanded = computeOverlayDockBoundsDip(
      wa,
      { position: 'top-center', size: 44 },
      true,
      { w: 420, h: 44 },
      { shadowPadDip: 12, edgeOffsetDip: 8 }
    )
    expect(topExpanded).toEqual({ x: -1920 + (1920 - 444) / 2, y: 8, w: 444, h: 68 })

    const bottomExpanded = computeOverlayDockBoundsDip(
      wa,
      { position: 'bottom-center', size: 44 },
      true,
      { w: 400, h: 44 },
      { edgeOffsetDip: 8 }
    )
    expect(bottomExpanded).toEqual({ x: -1920 + (1920 - 400) / 2, y: 1032 - 44 - 8, w: 400, h: 44 })

    const leftIdle = computeOverlayDockBoundsDip(wa, { position: 'left-center', size: 44 }, false)
    expect(leftIdle).toEqual({
      x: -1920,
      y: (1032 - OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP) / 2,
      w: OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP,
      h: OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP,
    })

    const rightExpanded = computeOverlayDockBoundsDip(
      wa,
      { position: 'right-center', size: 48 },
      true,
      { w: 48, h: 300 },
      { edgeOffsetDip: 8 }
    )
    expect(rightExpanded).toEqual({ x: -48 - 8, y: (1032 - 300) / 2, w: 48, h: 300 })
  })

  it('computes retracted handle geometry for hidden, thin-handle, and peek across pager sides', () => {
    const wa = { x: 0, y: 0, w: 1920, h: 1032 }
    expect(computeRetractedHandleRectDip(wa, 'hidden', 'right')).toBeNull()

    const thinIdle = computeRetractedHandleRectDip(wa, 'thin-handle', 'right', 48, false)
    expect(thinIdle).toEqual({
      x: 0,
      y: (1032 - OVERLAY_THIN_HANDLE_HEIGHT_DIP) / 2,
      w: OVERLAY_THIN_HANDLE_WIDTH_DIP,
      h: OVERLAY_THIN_HANDLE_HEIGHT_DIP,
    })

    const thinHoverLeftMirrored = computeRetractedHandleRectDip(wa, 'thin-handle', 'left', 48, true)
    expect(thinHoverLeftMirrored).toEqual({
      x: 1920 - OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP,
      y: (1032 - OVERLAY_THIN_HANDLE_HEIGHT_DIP) / 2,
      w: OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP,
      h: OVERLAY_THIN_HANDLE_HEIGHT_DIP,
    })

    const peekRight = computeRetractedHandleRectDip(wa, 'peek', 'right', 52)
    expect(peekRight).toEqual({ x: 0, y: 0, w: 52, h: 1032 })

    const peekLeft = computeRetractedHandleRectDip(wa, 'peek', 'left', 200)
    expect(peekLeft).toEqual({ x: 1920 - 96, y: 0, w: 96, h: 1032 })
  })

  it('clamps widget window rects safely inside workArea including non-finite and narrow displays', () => {
    const wa = { x: 0, y: 0, w: 1920, h: 1032 }
    expect(clampWidgetWindowRectDip({ x: 1850, y: 990, w: 300, h: 200 }, wa)).toEqual({
      x: 1620,
      y: 832,
      w: 300,
      h: 200,
    })
    expect(clampWidgetWindowRectDip({ x: -100, y: -50, w: 40, h: 20 }, wa)).toEqual({
      x: 0,
      y: 0,
      w: 160,
      h: 100,
    })
    expect(
      clampWidgetWindowRectDip({ x: Number.NaN, y: Number.POSITIVE_INFINITY, w: Number.NaN, h: Number.NaN }, wa)
    ).toEqual({
      x: (1920 - 320) / 2,
      y: (1032 - 220) / 2,
      w: 320,
      h: 220,
    })
    // Narrow display smaller than default min size
    expect(clampWidgetWindowRectDip({ x: 10, y: 10, w: 500, h: 400 }, { x: 0, y: 0, w: 120, h: 80 })).toEqual({
      x: 0,
      y: 0,
      w: 120,
      h: 80,
    })
  })

  it('validates Zod schemas and rejects smart-overlay in perMonitor overrides', () => {
    expect(LayoutModeSchema.safeParse('smart-overlay').success).toBe(true)
    expect(WindowRoleSchema.safeParse('overlay-dock').success).toBe(true)
    expect(WindowRoleSchema.safeParse('widget-window').success).toBe(true)

    for (const allowed of ['free', 'tiling', 'grid', 'monocle', 'agent-deck'] as const) {
      expect(PerMonitorConfigSchema.safeParse({ windowLayoutMode: allowed }).success).toBe(true)
    }
    expect(PerMonitorConfigSchema.safeParse({ windowLayoutMode: 'smart-overlay' }).success).toBe(false)
    expect(
      MonitorsConfigSchema.safeParse({
        perMonitor: { 'MAIN-1920x1080': { windowLayoutMode: 'smart-overlay' } },
      }).success
    ).toBe(false)

    expect(
      SceneNodeSchema.parse({
        id: 'n1',
        pluginId: 'demo.widget',
        x: 10,
        y: 20,
        w: 300,
        h: 200,
        overlayPinned: true,
      }).overlayPinned
    ).toBe(true)
    expect(
      SceneNodeSchema.parse({
        id: 'n2',
        pluginId: 'demo.widget',
        x: 10,
        y: 20,
        w: 300,
        h: 200,
      }).overlayPinned
    ).toBeUndefined()

    expect(SmartOverlayConfigSchema.parse({}).dock.position).toBe('bottom-center')
    expect(SmartOverlayConfigSchema.parse({}).dock.autoHide).toBe('always-visible')
    expect(SmartOverlayConfigSchema.parse({}).dock.size).toBe(48)
    expect(SmartOverlayConfigPatchSchema.parse({ dock: { size: 48 } })).toEqual({
      dock: { size: 48 },
    })
    expect(SmartOverlayConfigPatchSchema.parse({ widgets: { defaultPinned: true } })).toEqual({
      widgets: { defaultPinned: true },
    })
    expect(SmartOverlayConfigPatchSchema.parse({ pagerSide: null })).toEqual({
      pagerSide: null,
    })
    expect(normalizeSmartOverlayConfig({ pagerSide: null }, 'left').pagerSide).toBe('left')
    expect(SmartOverlayConfigPatchSchema.safeParse({ drawerWidthRatio: 0.2 }).success).toBe(false)
  })
})

describe('Phase 36.2 · ConfigPatchService smartOverlay merge & global mutex', () => {
  it('merges smartOverlay defaults, inherits deck.pagerSide, and deep-merges dock/widgets', async () => {
    const { configPatch } = await setupHost()
    const initial = await configPatch.getMerged()
    expect(initial.smartOverlay.pagerSide).toBe('right')
    expect(initial.smartOverlay.retractedEdgeMode).toBe('thin-handle')
    expect(initial.smartOverlay.dock.position).toBe('bottom-center')
    expect(initial.smartOverlay.widgets.maxOpenWindows).toBe(16)

    await configPatch.applyPatch((p) => {
      p.deck = { ...(p.deck ?? {}), pagerSide: 'left' }
      p.smartOverlay = { dock: { size: 52 } }
      return p
    })
    const inherited = await configPatch.getMerged()
    expect(inherited.smartOverlay.pagerSide).toBe('left')
    expect(inherited.smartOverlay.dock.size).toBe(52)
    expect(inherited.smartOverlay.dock.position).toBe('bottom-center')
    expect(inherited.smartOverlay.widgets.maxOpenWindows).toBe(16)

    // Explicit pagerSide override can be reset back to inherit deck.pagerSide via null.
    await configPatch.applyPatch((p) => {
      p.smartOverlay = { ...(p.smartOverlay ?? {}), pagerSide: 'right' }
      return p
    })
    expect((await configPatch.getMerged()).smartOverlay.pagerSide).toBe('right')

    await configPatch.applyPatch((p) => {
      p.smartOverlay = { ...(p.smartOverlay ?? {}), pagerSide: null }
      return p
    })
    const reset = await configPatch.getMerged()
    expect(reset.smartOverlay.pagerSide).toBe('left')
    expect(reset.smartOverlay.dock.size).toBe(52)
  })

  it('rejects perMonitor smart-overlay in applyPatch without mutating patch or backup', async () => {
    const { configPatch } = await setupHost()
    await configPatch.applyPatch((p) => {
      p.windowLayoutMode = 'agent-deck'
      return p
    })
    const beforePatch = await fsp.readFile(configPatch.patchPath, 'utf8')
    const beforeBak = fs.existsSync(configPatch.patchBakPath)
      ? await fsp.readFile(configPatch.patchBakPath, 'utf8')
      : null

    await expect(
      configPatch.applyPatch((p) => {
        p.monitors = {
          ...(p.monitors ?? {}),
          perMonitor: {
            'MAIN-1920x1080': {
              windowLayoutMode: 'smart-overlay' as unknown as PerMonitorLayoutMode,
            },
          },
        }
        return p
      })
    ).rejects.toThrow(/smart-overlay/)

    expect(await fsp.readFile(configPatch.patchPath, 'utf8')).toBe(beforePatch)
    const afterBak = fs.existsSync(configPatch.patchBakPath)
      ? await fsp.readFile(configPatch.patchBakPath, 'utf8')
      : null
    expect(afterBak).toBe(beforeBak)
  })

  it('strips hand-edited perMonitor smart-overlay overrides in getMerged while keeping global mode and sibling fields', async () => {
    const { configPatch } = await setupHost()
    await fsp.writeFile(
      configPatch.patchPath,
      YAML.stringify({
        windowLayoutMode: 'smart-overlay',
        monitors: {
          perMonitor: {
            'MAIN-1920x1080': { managed: true, topbar: 'full', windowLayoutMode: 'smart-overlay' },
            'SEC-1920x1080': { windowLayoutMode: 'smart-overlay' },
            'THIRD-1920x1080': { windowLayoutMode: 'free' },
          },
        },
      }),
      'utf8'
    )
    const merged = await configPatch.getMerged()
    expect(merged.windowLayoutMode).toBe('smart-overlay')
    expect(merged.monitors.perMonitor['MAIN-1920x1080']).toEqual({ managed: true, topbar: 'full' })
    expect(merged.monitors.perMonitor['SEC-1920x1080']).toBeUndefined()
    expect(merged.monitors.perMonitor['THIRD-1920x1080']).toEqual({ windowLayoutMode: 'free' })
  })
})

describe('Phase 36.2 · OSBridgeService hook profile & reconnect compatibility', () => {
  it('preserves legacy defaults, applies atomic setHookProfile in one IPC, and replays on reconnect', async () => {
    const transport = new MockNativeTransport()
    await transport.connect()
    const { osBridge } = await setupHost({ transport })

    expect(osBridge.getHookConfig()).toEqual({
      altTabEnabled: false,
      winDEnabled: true,
      winEEnabled: false,
      winSEnabled: true,
      winWEnabled: false,
      winQEnabled: true,
      winTapEnabled: true,
      tilingWinEnabled: false,
      winArrowEnabled: false,
      startMenuTakeover: true,
      winArrowHorizontalOnly: false,
    })

    transport.fired.length = 0
    const next = osBridge.setHookProfile({
      altTabEnabled: false,
      winDEnabled: false,
      winEEnabled: false,
      winSEnabled: true,
      winWEnabled: false,
      winQEnabled: false,
      winTapEnabled: false,
      tilingWinEnabled: false,
      winArrowEnabled: false,
      startMenuTakeover: false,
      winArrowHorizontalOnly: false,
    })
    expect(transport.fired.filter((f) => f.method === 'hook.configure')).toHaveLength(1)
    expect(next).toEqual({
      altTabEnabled: false,
      winDEnabled: false,
      winEEnabled: false,
      winSEnabled: true,
      winWEnabled: false,
      winQEnabled: false,
      winTapEnabled: false,
      tilingWinEnabled: false,
      winArrowEnabled: false,
      startMenuTakeover: false,
      winArrowHorizontalOnly: false,
    })

    // Drawer focused toggle updates only horizontal win-arrow flags atomically
    transport.fired.length = 0
    const focused = osBridge.setHookProfile({
      winArrowEnabled: true,
      winArrowHorizontalOnly: true,
    })
    expect(transport.fired.filter((f) => f.method === 'hook.configure')).toHaveLength(1)
    expect(focused.winArrowEnabled).toBe(true)
    expect(focused.winArrowHorizontalOnly).toBe(true)
    expect(focused.winTapEnabled).toBe(false)
    expect(focused.startMenuTakeover).toBe(false)
    expect(focused.winSEnabled).toBe(true)

    transport.fired.length = 0
    osBridge.setHookProfile({ winArrowEnabled: false, winArrowHorizontalOnly: false })
    expect(transport.fired.filter((f) => f.method === 'hook.configure')).toHaveLength(1)

    // Reconnect replays the exact latest hook profile without reverting winTapEnabled/startMenuTakeover
    transport.fired.length = 0
    transport.emitMockEvent('transport:reconnected', {})
    await new Promise((r) => setTimeout(r, 10))
    const replayed = transport.fired.filter((f) => f.method === 'hook.configure')
    expect(replayed.length).toBeGreaterThanOrEqual(1)
    expect(replayed[replayed.length - 1].params).toEqual({
      altTabEnabled: false,
      winDEnabled: false,
      winEEnabled: false,
      winSEnabled: true,
      winWEnabled: false,
      winQEnabled: false,
      winTapEnabled: false,
      tilingWinEnabled: false,
      winArrowEnabled: false,
      startMenuTakeover: false,
      winArrowHorizontalOnly: false,
    })
  })
})

describe('Phase 36.2 · session-permissions overlay-dock voice & drawer delivery probe', () => {
  const rendererHtmlPath = 'E:\\Project\\superagent\\out\\renderer\\index.html'
  const trustedUrl = 'file:///E:/Project/superagent/out/renderer/index.html#overlay-dock?displayId=1'
  const env: ShellPermissionOriginEnv = {
    rendererHtmlPath,
    platform: 'win32',
    resolveWindowRole: (id) => {
      if (id === 10) return 'overlay-dock'
      if (id === 11) return 'widget-window'
      return null
    },
  }

  it('allows audio-only top-frame media for overlay-dock and blocks video, subframes, plugin origins, and widget-window', () => {
    expect(VOICE_ALLOWED_WINDOW_ROLES.has('overlay-dock')).toBe(true)
    expect(VOICE_ALLOWED_WINDOW_ROLES.has('widget-window')).toBe(false)

    // Allowed: trusted top-frame audio-only media
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          details: { isMainFrame: true, requestingUrl: trustedUrl, mediaType: 'audio' },
        },
        env
      )
    ).toBe(true)
    expect(
      evaluatePermissionRequest(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          details: { isMainFrame: true, requestingUrl: trustedUrl, mediaTypes: ['audio'] },
        },
        env
      )
    ).toBe(true)

    // Denied: video or audio+video
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          details: { isMainFrame: true, requestingUrl: trustedUrl, mediaType: 'video' },
        },
        env
      )
    ).toBe(false)
    expect(
      evaluatePermissionRequest(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          details: { isMainFrame: true, requestingUrl: trustedUrl, mediaTypes: ['audio', 'video'] },
        },
        env
      )
    ).toBe(false)

    // Denied: subframe / embeddingOrigin / plugin: origin / non-allowlisted permission
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          details: { isMainFrame: false, requestingUrl: trustedUrl, mediaType: 'audio' },
        },
        env
      )
    ).toBe(false)
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          details: {
            isMainFrame: true,
            requestingUrl: trustedUrl,
            embeddingOrigin: 'https://evil.example',
            mediaType: 'audio',
          },
        },
        env
      )
    ).toBe(false)
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'media',
          requestingOrigin: 'plugin://demo.widget',
          details: { isMainFrame: true, requestingUrl: trustedUrl, mediaType: 'audio' },
        },
        env
      )
    ).toBe(false)
    expect(
      evaluatePermissionRequest(
        {
          webContentsId: 10,
          webContentsUrl: trustedUrl,
          permission: 'geolocation',
          details: { isMainFrame: true, requestingUrl: trustedUrl },
        },
        env
      )
    ).toBe(false)

    // Denied: widget-window is NOT allowed microphone access
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 11,
          webContentsUrl: 'file:///E:/Project/superagent/out/renderer/index.html#widget-window',
          permission: 'media',
          details: {
            isMainFrame: true,
            requestingUrl: 'file:///E:/Project/superagent/out/renderer/index.html#widget-window',
            mediaType: 'audio',
          },
        },
        env
      )
    ).toBe(false)
  })

  it('evaluates smart-overlay drawer focus in evaluateCanDeliverToActiveAgentComposer without breaking agent-deck', () => {
    const makeWin = (opts?: { focused?: boolean; minimized?: boolean; destroyed?: boolean; visible?: boolean }) => ({
      isDestroyed: () => Boolean(opts?.destroyed),
      isMinimized: () => Boolean(opts?.minimized),
      isVisible: () => opts?.visible ?? true,
      isFocused: () => Boolean(opts?.focused),
    })

    // Top-level smartOverlayDrawer injection
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        smartOverlayDrawer: {
          active: true,
          phase: 'home',
          boundsMode: 'full',
          hasPendingSlideOut: false,
          window: makeWin({ focused: true }),
        },
        bundles: [],
      })
    ).toBe(true)

    for (const phase of ['retracted', 'router-viewer', null] as const) {
      expect(
        evaluateCanDeliverToActiveAgentComposer({
          activeOverlayView: null,
          smartOverlayDrawer: {
            active: true,
            phase,
            boundsMode: 'full',
            window: makeWin({ focused: true }),
          },
          bundles: [],
        })
      ).toBe(false)
    }

    for (const boundsMode of ['thin-handle', 'peek', 'hidden'] as const) {
      expect(
        evaluateCanDeliverToActiveAgentComposer({
          activeOverlayView: null,
          smartOverlayDrawer: {
            active: true,
            phase: 'home',
            boundsMode,
            window: makeWin({ focused: true }),
          },
          bundles: [],
        })
      ).toBe(false)
    }

    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        smartOverlayDrawer: {
          active: true,
          phase: 'home',
          boundsMode: 'full',
          hasPendingSlideOut: true,
          window: makeWin({ focused: true }),
        },
        bundles: [],
      })
    ).toBe(false)

    // Per-bundle overlayDrawerActive / overlayDrawerPhase path
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [
          {
            overlayDrawerActive: true,
            overlayDrawerPhase: 'home',
            agentHomeBoundsMode: 'full',
            agentHomeWindow: makeWin({ focused: true }),
          },
        ],
      })
    ).toBe(true)
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [
          {
            overlayDrawerActive: true,
            overlayDrawerPhase: 'retracted',
            deckPhase: 'home',
            agentHomeBoundsMode: 'full',
            agentHomeWindow: makeWin({ focused: true }),
          },
        ],
      })
    ).toBe(false)

    // Inactive smartOverlayDrawer does not block existing agent-deck path
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        smartOverlayDrawer: {
          active: false,
          phase: 'retracted',
          window: makeWin({ focused: false }),
        },
        bundles: [
          {
            agentHomeBoundsMode: 'full',
            deckPhase: 'home',
            hasPendingSlideOut: false,
            agentHomeWindow: makeWin({ focused: true }),
          },
        ],
      })
    ).toBe(true)

    // P1-1 regression: active smartOverlayDrawer in non-deliverable phase must NOT fall through
    // to a stale bundle.agentHomeWindow with deckPhase === 'home'.
    const sharedFocusedWin = makeWin({ focused: true })
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        smartOverlayDrawer: {
          active: true,
          phase: 'router-viewer',
          boundsMode: 'full',
          window: sharedFocusedWin,
        },
        bundles: [
          {
            agentHomeWindow: sharedFocusedWin,
            agentHomeBoundsMode: 'full',
            deckPhase: 'home',
          },
        ],
      })
    ).toBe(false)

    // Overlay view='agent' remains deliverable even when smartOverlayDrawer is not in 'home'.
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: 'agent',
        smartOverlayDrawer: {
          active: true,
          phase: 'router-viewer',
          boundsMode: 'full',
          window: sharedFocusedWin,
        },
        bundles: [
          {
            agentHomeWindow: sharedFocusedWin,
            agentHomeBoundsMode: 'full',
            deckPhase: 'home',
            overlayWindow: makeWin({ focused: true }),
          },
        ],
      })
    ).toBe(true)

    // P1-1 regression: explicit overlayDrawerActive: false uses deckPhase even if overlayDrawerPhase is set.
    expect(
      evaluateCanDeliverToActiveAgentComposer({
        activeOverlayView: null,
        bundles: [
          {
            overlayDrawerActive: false,
            overlayDrawerPhase: 'retracted',
            deckPhase: 'home',
            agentHomeBoundsMode: 'full',
            agentHomeWindow: makeWin({ focused: true }),
          },
        ],
      })
    ).toBe(true)
  })
})

describe('Phase 36.3 · M2 Cold start, atomic hot switch, drawer, dock, controllers & UI fill-ins', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('cold-starts smart-overlay with zero OS mutation and minimal native hook profile', async () => {
    const transport = new MockNativeTransport()
    await transport.connect()
    const { ctx, osBridge, configPatch } = await setupHost({ transport })
    await configPatch.applyPatch((p) => {
      p.windowLayoutMode = 'smart-overlay'
      return p
    })
    transport.fired.length = 0

    const calls: string[] = []
    let drawerBounds: { x: number; y: number; w: number; h: number } | null = null
    let drawerShownFocused: boolean | null = null
    const drawer = new OverlayDrawerController({
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getPreferredDisplayId: () => 'primary',
      ensureWindow: () => {
        calls.push('ensureDrawerWindow')
        return {}
      },
      applyBounds: (r) => {
        drawerBounds = r
      },
      showWindow: ({ focus }) => {
        drawerShownFocused = focus
      },
      hideWindow: () => calls.push('hideDrawer'),
      applyWinArrowHook: (enabled, horizontalOnly) => {
        osBridge.setHookProfile({ winArrowEnabled: enabled, winArrowHorizontalOnly: horizontalOnly })
      },
      emitState: () => undefined,
    })
    const dock = new OverlayDockManager({
      createWindow: () => {
        calls.push('createDockWindow')
        return {
          isDestroyed: () => false,
          setBounds: () => undefined,
          show: () => undefined,
          showInactive: () => undefined,
          hide: () => undefined,
          destroy: () => calls.push('destroyDockWindow'),
        }
      },
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getDisplayBoundsPx: () => ({ x: 0, y: 0, w: 1920, h: 1080 }),
      getPrimaryDisplayId: () => 'primary',
      isDisplayCoveredByFullscreen: () => false,
      emitState: () => undefined,
    })

    const coordinator = new SmartOverlayModeCoordinator({
      getSmartOverlayConfig: () => DEFAULT_SMART_OVERLAY_CONFIG,
      getRestoredShellConfig: async () => ({
        taskbarMode: 'immersive',
        trayBackend: 'proxy',
        osdTakeover: false,
      }),
      setSmartOverlayModeFlag: () => calls.push('flag:true'),
      closeTransientSurfaces: () => calls.push('closeTransient'),
      stopShellPollingAndDestroyTopbars: () => calls.push('stopTopbars'),
      restoreTaskbarAndDisableProxyOsd: () => calls.push('restoreTaskbar'),
      detachAllDesktopTier2Views: () => {
        calls.push('detachTier2')
        return 0
      },
      destroyDesktopWindows: () => calls.push('destroyDesktop'),
      setEdgeDockSuppressIdlePeek: (s) => calls.push(`suppressPeek:${s}`),
      reconcileEdgeDock: () => calls.push('reconcileEdgeDock'),
      activateDrawer: (cfg) => drawer.activate({ config: cfg, initialPhase: 'retracted' }),
      deactivateDrawer: () => drawer.deactivate(),
      activateDock: (cfg) => dock.activate(cfg, 'primary'),
      deactivateDock: () => dock.deactivate(),
      suspendDockForPanic: () => dock.suspendForPanic(),
      applyHookProfile: (profile) => osBridge.setHookProfile(profile),
      restoreNormalShell: () => {
        calls.push('restoreNormalShell')
      },
      restoreNormalHooksAndHotkeys: () => {
        calls.push('restoreNormalHooks')
      },
      refreshTrayMenu: () => calls.push('refreshTray'),
      broadcastModeChanged: () => calls.push('broadcastMode'),
    })

    coordinator.applyColdStart()

    expect(osBridge.getActiveWindowsMutations()).toEqual({
      appBarRegistered: false,
      taskbarHiddenByUs: false,
      autoHideChangedByUs: false,
    })
    expect(osBridge.getHookConfig()).toEqual(
      buildSmartOverlayHookProfile(DEFAULT_SMART_OVERLAY_CONFIG, false)
    )
    expect(osBridge.getHookConfig()).toMatchObject({
      startMenuTakeover: true,
      winTapEnabled: true,
      altTabEnabled: false,
      winDEnabled: false,
      winEEnabled: false,
      winWEnabled: false,
      winQEnabled: false,
      winSEnabled: true,
      tilingWinEnabled: false,
      winArrowEnabled: false,
      winArrowHorizontalOnly: false,
    })
    expect(transport.fired.some((f) => f.method === 'taskbar.applyMode')).toBe(false)
    expect(transport.fired.some((f) => f.method === 'appbar.register')).toBe(false)
    expect(transport.fired.some((f) => f.method === 'tray.setEnabled')).toBe(false)
    expect(transport.fired.some((f) => f.method === 'osd.configure')).toBe(false)
    expect(calls).toContain('suppressPeek:true')
    expect(calls).toContain('createDockWindow')
    expect(calls).not.toContain('destroyDesktop')
    expect(drawer.getState().phase).toBe('retracted')
    expect(drawerShownFocused).toBe(false)
    expect(drawerBounds).toEqual({
      x: 0,
      y: (1032 - OVERLAY_THIN_HANDLE_HEIGHT_DIP) / 2,
      w: OVERLAY_THIN_HANDLE_WIDTH_DIP,
      h: OVERLAY_THIN_HANDLE_HEIGHT_DIP,
    })

    // Reboot & panic-exit stay zero-mutation
    calls.length = 0
    transport.fired.length = 0
    coordinator.handleReboot()
    coordinator.handlePanicExit()
    expect(transport.fired.some((f) => f.method === 'taskbar.applyMode')).toBe(false)
    expect(calls).not.toContain('restoreNormalShell')

    dock.dispose()
    drawer.dispose()
    void ctx
  })

  it('performs 10-step agent-deck <-> smart-overlay hot switch without losing config and rejects perMonitor smart-overlay', async () => {
    const transport = new MockNativeTransport()
    await transport.connect()
    const { ctx, gateway, osBridge, configPatch } = await setupHost({ transport })
    await configPatch.applyPatch((p) => {
      p.windowLayoutMode = 'agent-deck'
      p.taskbarMode = 'immersive'
      p.desktopLayerMode = 'bottom-lock'
      p.altTabTakeover = true
      p.winDTakeover = true
      p.trayBackend = 'proxy'
      p.osdTakeover = true
      p.monitors = {
        perMonitor: { 'MAIN-1920x1080': { windowLayoutMode: 'tiling' } },
      }
      return p
    })

    const seq: string[] = []
    let smartModeFlag = false
    const coordinator = new SmartOverlayModeCoordinator({
      getSmartOverlayConfig: () => DEFAULT_SMART_OVERLAY_CONFIG,
      getRestoredShellConfig: async () => {
        const m = await configPatch.getMerged()
        return {
          taskbarMode: m.taskbarMode,
          trayBackend: m.trayBackend ?? 'proxy',
          osdTakeover: Boolean(m.osdTakeover),
        }
      },
      setSmartOverlayModeFlag: (active) => {
        smartModeFlag = active
        seq.push(`flag:${active}`)
      },
      closeTransientSurfaces: () => seq.push('closeTransient'),
      stopShellPollingAndDestroyTopbars: () => seq.push('stopTopbars'),
      restoreTaskbarAndDisableProxyOsd: () => seq.push('restoreTaskbarAndDisableProxy'),
      detachAllDesktopTier2Views: () => {
        seq.push('detachTier2')
        return 2
      },
      destroyDesktopWindows: () => seq.push('destroyDesktop'),
      setEdgeDockSuppressIdlePeek: (s) => seq.push(`suppressPeek:${s}`),
      reconcileEdgeDock: () => seq.push('reconcileEdgeDock'),
      activateDrawer: () => seq.push('activateDrawer'),
      deactivateDrawer: () => seq.push('deactivateDrawer'),
      activateDock: () => seq.push('activateDock'),
      deactivateDock: () => seq.push('deactivateDock'),
      suspendDockForPanic: () => seq.push('suspendDock'),
      applyHookProfile: (profile) => {
        seq.push('applyMinimalHook')
        osBridge.setHookProfile(profile)
      },
      ensureRegularDesktopAndTopbar: () => seq.push('ensureDesktopAndTopbar'),
      restoreNormalShell: (restored) => {
        seq.push(`restoreShell:${restored.taskbarMode}:${restored.trayBackend}:${restored.osdTakeover}`)
      },
      restoreNormalHooksAndHotkeys: () => {
        seq.push('restoreHooks')
        osBridge.setHookProfile({
          altTabEnabled: true,
          winDEnabled: true,
          winTapEnabled: true,
          startMenuTakeover: true,
          winArrowEnabled: true,
          winArrowHorizontalOnly: false,
        })
      },
      refreshTrayMenu: () => {
        seq.push('refreshTray')
      },
      broadcastModeChanged: () => {
        seq.push('broadcast')
      },
    })

    ctx.hostDeps.onBeforeLayoutModeChange = (prev, next) =>
      coordinator.onBeforeLayoutModeChange(prev, next)
    ctx.hostDeps.onAfterLayoutModeChange = (prev, next) =>
      coordinator.onAfterLayoutModeChange(prev, next)

    const wm = new WindowManagerService(ctx, { initialMode: 'agent-deck' })

    // Full-chain perMonitor rejection via wm.setDisplayMode RPC
    await expect(
      gateway.invokeLocal('wm.setDisplayMode', ['MAIN-1920x1080', 'smart-overlay'])
    ).rejects.toThrow(/smart-overlay/)

    // Enter smart-overlay
    await wm.setMode('smart-overlay')
    expect(smartModeFlag).toBe(true)
    expect(seq.indexOf('detachTier2')).toBeGreaterThan(-1)
    expect(seq.indexOf('detachTier2')).toBeLessThan(seq.indexOf('destroyDesktop'))
    expect(seq).toContain('suppressPeek:true')
    expect(seq).toContain('activateDrawer')
    expect(seq).toContain('activateDock')
    expect(osBridge.getHookConfig().startMenuTakeover).toBe(true)
    expect(osBridge.getHookConfig().winTapEnabled).toBe(true)
    expect(osBridge.getHookConfig().altTabEnabled).toBe(false)

    // Persisted user fields remain untouched (frozen)
    const frozenMerged = await configPatch.getMerged()
    expect(frozenMerged.windowLayoutMode).toBe('smart-overlay')
    expect(frozenMerged.taskbarMode).toBe('immersive')
    expect(frozenMerged.desktopLayerMode).toBe('bottom-lock')
    expect(frozenMerged.altTabTakeover).toBe(true)
    expect(frozenMerged.winDTakeover).toBe(true)
    expect(frozenMerged.trayBackend).toBe('proxy')
    expect(frozenMerged.osdTakeover).toBe(true)
    expect(frozenMerged.monitors.perMonitor['MAIN-1920x1080']).toEqual({ windowLayoutMode: 'tiling' })

    // Exit back to agent-deck: lossless restoration
    seq.length = 0
    await wm.setMode('agent-deck')
    expect(smartModeFlag).toBe(false)
    expect(seq).toContain('deactivateDock')
    expect(seq).toContain('deactivateDrawer')
    expect(seq).toContain('ensureDesktopAndTopbar')
    expect(seq).toContain('restoreShell:immersive:proxy:true')
    expect(seq).toContain('suppressPeek:false')
    expect(seq).toContain('reconcileEdgeDock')
    expect(osBridge.getHookConfig().startMenuTakeover).toBe(true)
    expect(osBridge.getHookConfig().altTabEnabled).toBe(true)
    expect((await configPatch.getMerged()).windowLayoutMode).toBe('agent-deck')
  })

  it('manages OverlayDrawerController bounds, thin-handle hover, blur retract, and horizontal win-arrow hook', () => {
    vi.useFakeTimers()
    let nowMs = 1000
    let lastRect: { x: number; y: number; w: number; h: number } | null = null
    let hookState = { enabled: false, horiz: false }
    let hiddenCount = 0
    let restoredFocus = 0
    const drawer = new OverlayDrawerController({
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getPreferredDisplayId: () => 'primary',
      ensureWindow: () => ({}),
      applyBounds: (r) => {
        lastRect = r
      },
      showWindow: () => undefined,
      hideWindow: () => {
        hiddenCount += 1
      },
      applyWinArrowHook: (enabled, horiz) => {
        hookState = { enabled, horiz }
      },
      emitState: () => undefined,
      onAfterRetract: ({ restoreFocus }) => {
        if (restoreFocus) restoredFocus += 1
      },
      now: () => nowMs,
      slideDurationMs: 210,
      enterGraceMs: 250,
    })

    drawer.activate({
      config: normalizeSmartOverlayConfig({ retractedEdgeMode: 'thin-handle', drawerWidthRatio: 0.5 }, 'right'),
    })
    expect(lastRect).toEqual({
      x: 0,
      y: (1032 - OVERLAY_THIN_HANDLE_HEIGHT_DIP) / 2,
      w: OVERLAY_THIN_HANDLE_WIDTH_DIP,
      h: OVERLAY_THIN_HANDLE_HEIGHT_DIP,
    })
    expect(hookState).toEqual({ enabled: false, horiz: false })

    // Hover expands thin handle 6x120 -> 28x120
    drawer.setHandleHovered(true)
    expect(lastRect).toEqual({
      x: 0,
      y: (1032 - OVERLAY_THIN_HANDLE_HEIGHT_DIP) / 2,
      w: OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP,
      h: OVERLAY_THIN_HANDLE_HEIGHT_DIP,
    })

    // Open drawer: full real workArea height (no 40px topbar deduction), horizontal win-arrow enabled
    drawer.toggle('home')
    expect(drawer.getState().phase).toBe('home')
    expect(lastRect).toEqual({ x: 0, y: 0, w: 960, h: 1032 })
    expect(hookState).toEqual({ enabled: true, horiz: true })

    // Navigate mirrored left -> router-viewer, right -> home, right -> retracted
    drawer.navigate('l')
    expect(drawer.getState().phase).toBe('router-viewer')
    drawer.navigate('r')
    expect(drawer.getState().phase).toBe('home')

    // Blur turns off horizontal win-arrow immediately
    drawer.setDrawerFocused(false)
    expect(hookState).toEqual({ enabled: false, horiz: false })
    drawer.setDrawerFocused(true)
    expect(hookState).toEqual({ enabled: true, horiz: true })

    // Shell window foreground does NOT retract; external window after grace retracts
    nowMs += 400
    expect(drawer.handleExternalForeground('dock-hwnd', { isShellWindow: true })).toBe(false)
    expect(drawer.handleExternalForeground('chrome-hwnd', { isShellWindow: false })).toBe(true)
    expect(drawer.getState().phase).toBe('retracted')
    expect(drawer.getState().animating).toBe(true)
    expect(hookState).toEqual({ enabled: false, horiz: false })

    vi.advanceTimersByTime(220)
    expect(drawer.getState().animating).toBe(false)
    expect(restoredFocus).toBe(0)

    // Hidden mode hides native window
    drawer.setConfig(normalizeSmartOverlayConfig({ retractedEdgeMode: 'hidden' }, 'right'))
    expect(hiddenCount).toBeGreaterThanOrEqual(1)
    expect(drawer.getBoundsMode()).toBe('hidden')

    // globalWinArrowPull keeps horizontal win-arrow ON even while retracted
    drawer.setConfig(normalizeSmartOverlayConfig({ globalWinArrowPull: true }, 'right'))
    expect(hookState).toEqual({ enabled: true, horiz: true })
    drawer.dispose()
  })

  it('manages OverlayDockManager hover debounce, auto-hide pause, fullscreen suppression, and popover click-catcher', () => {
    vi.useFakeTimers()
    let fullscreen = false
    let cursor = { x: 960, y: 12 }
    const noActivateCalls: boolean[] = []
    const catcherCalls: Array<string | null> = []
    let lastBounds = { x: 0, y: 0, w: 0, h: 0 }

    const dock = new OverlayDockManager({
      createWindow: (b) => {
        lastBounds = b
        return {
          isDestroyed: () => false,
          setBounds: (nb) => {
            lastBounds = { x: nb.x, y: nb.y, w: nb.width, h: nb.height }
          },
          show: () => undefined,
          showInactive: () => undefined,
          hide: () => undefined,
          destroy: () => undefined,
        }
      },
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getDisplayBoundsPx: () => ({ x: 0, y: 0, w: 1920, h: 1080 }),
      getPrimaryDisplayId: () => 'primary',
      getCursorPoint: () => cursor,
      isDisplayCoveredByFullscreen: () => fullscreen,
      setWindowNoActivate: (_win, na) => noActivateCalls.push(na),
      setOverlayClickCatcher: (hwnd) => catcherCalls.push(hwnd),
      getWindowHandleString: () => '999',
      emitState: () => undefined,
    })

    dock.activate(
      normalizeSmartOverlayConfig({ dock: { position: 'top-center', autoHide: 'hover' } }),
      'primary'
    )
    expect(dock.getState().expanded).toBe(false)
    expect(lastBounds.w).toBe(OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP)
    expect(lastBounds.h).toBe(OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP)
    expect(noActivateCalls.at(-1)).toBe(true)

    // Hover debounce (110ms)
    dock.pointerEnter()
    vi.advanceTimersByTime(OVERLAY_DOCK_HOVER_DELAY_MS - 10)
    expect(dock.getState().expanded).toBe(false)
    vi.advanceTimersByTime(20)
    expect(dock.getState().expanded).toBe(true)
    expect(lastBounds.w).toBeLessThan(1920)
    expect(lastBounds.h).toBeLessThan(1032)

    // Voice pauses auto-hide
    dock.setVoiceActive(true)
    dock.pointerLeave()
    vi.advanceTimersByTime(OVERLAY_DOCK_HIDE_DELAY_MS + 200)
    expect(dock.getState().expanded).toBe(true)
    dock.setVoiceActive(false)
    vi.advanceTimersByTime(OVERLAY_DOCK_HIDE_DELAY_MS + 20)
    expect(dock.getState().expanded).toBe(false)

    // Unread notification pauses auto-hide & expands
    dock.setCounts({ notificationUnreadCount: 2 })
    expect(dock.getState().expanded).toBe(true)
    expect(dock.getState().pinnedOpen).toBe(true)
    dock.setCounts({ notificationUnreadCount: 0 })
    vi.advanceTimersByTime(OVERLAY_DOCK_HIDE_DELAY_MS + 20)
    expect(dock.getState().expanded).toBe(false)

    // Popover switches WS_EX_NOACTIVATE off & arms click-catcher; outside-click restores
    dock.setPluginsPopoverOpen(true)
    expect(dock.getState().pluginsPopoverOpen).toBe(true)
    expect(noActivateCalls.at(-1)).toBe(false)
    expect(catcherCalls.at(-1)).toBe('999')
    expect(lastBounds.w).toBeLessThan(1920)
    expect(lastBounds.h).toBeLessThan(1032)
    expect(dock.handleOutsideClick()).toBe(true)
    expect(dock.getState().pluginsPopoverOpen).toBe(false)
    expect(noActivateCalls.at(-1)).toBe(true)
    expect(catcherCalls.at(-1)).toBeNull()

    // Fullscreen suppression hides dock and recovers when cleared
    fullscreen = true
    expect(dock.syncFullscreenSuppression()).toBe(true)
    expect(dock.getState().visible).toBe(false)
    fullscreen = false
    expect(dock.syncFullscreenSuppression()).toBe(false)
    expect(dock.getState().visible).toBe(true)

    // 120ms cursor-outside poll retracts expanded dock without pointerLeave
    cursor = { x: 960, y: 12 }
    dock.pointerEnter()
    vi.advanceTimersByTime(OVERLAY_DOCK_HOVER_DELAY_MS + 10)
    expect(dock.getState().expanded).toBe(true)
    cursor = { x: 100, y: 600 }
    vi.advanceTimersByTime(150 + OVERLAY_DOCK_HIDE_DELAY_MS + 50)
    expect(dock.getState().expanded).toBe(false)
    dock.dispose()
  })

  it('handles ChatToggleController and OverlayFocusController accurately in smart-overlay', () => {
    const events: string[] = []
    let drawerPhase: 'retracted' | 'home' | 'router-viewer' = 'retracted'
    let homeFocused = false
    let settingsFocused = false
    let externalHwnd: { hwnd: string; displayId?: string } | null = { hwnd: '42', displayId: 'primary' }

    const chat = new ChatToggleController({
      getSnapshot: () => ({
        primaryDisplayId: 'primary',
        primaryDeckActive: false,
        primaryDeckPhase: null,
        primaryDeckActiveHwnd: null,
        smartOverlayActive: true,
        overlayDrawerPhase: drawerPhase,
        isAgentHomeFocused: homeFocused,
        isAgentOverlayOpen: false,
        otherOverlayView: null,
        isExplorerOpen: false,
        explorerDisplayId: null,
        parkedFocus: null,
        isAgentSettingsFocused: settingsFocused,
        focusedDesktopDisplayId: null,
        focusedExternalWindow: externalHwnd,
      }),
      isExternalWindowAlive: () => true,
      isParkedWindowAlive: () => false,
      isAgentSettingsAlive: () => true,
      closeExplorerImmediate: () => undefined,
      collapseUnpinnedEdgeDocks: () => events.push('collapseEdgeDocks'),
      dismissOtherOverlay: () => undefined,
      blurParkedFocus: () => undefined,
      focusDeckHome: () => undefined,
      openAgentOverlay: () => undefined,
      closeAgentOverlay: () => undefined,
      openOverlayDrawer: (phase = 'home') => {
        drawerPhase = phase
        homeFocused = true
        events.push(`openDrawer:${phase}`)
      },
      retractOverlayDrawer: () => {
        drawerPhase = 'retracted'
        homeFocused = false
        events.push('retractDrawer')
      },
      openExplorer: () => false,
      focusParkedWindow: () => false,
      focusAgentSettings: () => {
        events.push('focusSettings')
        return true
      },
      focusDesktopWindow: () => events.push('focusDesktop'),
      focusExternalWindow: (h) => {
        events.push(`focusExternal:${h}`)
        return true
      },
      returnPrimaryDeckFromHome: () => ({ returned: false, phase: 'home' }),
      jumpDeckPage: () => false,
    })

    // External -> Win+S -> home -> Win+S -> external
    expect(chat.toggle().action).toBe('entered')
    expect(drawerPhase).toBe('home')
    expect(chat.toggle()).toEqual({ action: 'returned', surface: 'window' })
    expect(events).toContain('retractDrawer')
    expect(events).toContain('focusExternal:42')

    // router-viewer -> Win+S -> home -> Win+S -> router-viewer
    drawerPhase = 'router-viewer'
    homeFocused = true
    externalHwnd = null
    expect(chat.toggle().action).toBe('entered')
    expect(drawerPhase).toBe('home')
    expect(chat.toggle()).toEqual({ action: 'returned', surface: 'router-viewer' })
    expect(drawerPhase).toBe('router-viewer')

    // agent-settings -> Win+S -> home -> Win+S -> agent-settings
    drawerPhase = 'retracted'
    homeFocused = false
    settingsFocused = true
    expect(chat.toggle().action).toBe('entered')
    settingsFocused = false
    expect(chat.toggle()).toEqual({ action: 'returned', surface: 'agent-settings' })
    expect(events).toContain('focusSettings')

    // OverlayFocusController never falls back to desktop in smart-overlay
    const focusCalls: string[] = []
    const ovFocus = new OverlayFocusController({
      getSnapshot: () => ({
        primaryDisplayId: 'primary',
        targetDisplayId: 'primary',
        isExplorerOpen: false,
        explorerDisplayId: null,
        isExplorerFocused: false,
        parkedFocus: null,
        isAgentSettingsFocused: false,
        focusedRetainedEdgeDock: null,
        focusedAgentHomeDisplayId: null,
        focusedDesktop: null,
        focusedExternalWindow: null,
        primaryDeckActive: false,
        primaryDeckPhase: null,
        primaryAgentHomeFull: false,
        smartOverlayActive: true,
        overlayDrawerPhase: 'retracted',
        targetDeckActive: false,
        targetDeckPhase: null,
        targetDeckActiveHwnd: null,
        isShowDesktopActive: false,
        wmFocusedHwnd: null,
        mruExternalHwnd: null,
      }),
      getFallbackContext: () => ({
        displayId: 'primary',
        deckActive: false,
        deckHasHome: false,
        deckPhase: null,
        deckActiveHwnd: null,
        smartOverlayActive: true,
        overlayDrawerPhase: 'retracted',
        isShowDesktopActive: false,
        wmFocusedHwnd: null,
        mruExternalHwnd: null,
      }),
      isExternalWindowAlive: () => false,
      isParkedWindowAlive: () => false,
      isAgentSettingsAlive: () => false,
      focusExternalWindow: () => false,
      focusExplorer: () => false,
      focusParkedWindow: () => false,
      focusAgentSettings: () => false,
      focusEdgeDock: () => false,
      focusAgentHome: () => {
        focusCalls.push('focusHome')
        return true
      },
      focusDesktopWindow: () => {
        focusCalls.push('focusDesktop')
        return true
      },
    })
    ovFocus.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true, targetDisplayId: 'primary' })
    expect(ovFocus.restoreOnClose({ restoreFocus: true })).toEqual({ restored: false, surface: null })
    expect(focusCalls).not.toContain('focusDesktop')
  })

  it('verifies no-#desktop fill-ins, preload role precedence, and SSR rendering of OverlayDockView & AgentPanel overlay topbar', async () => {
    const root = path.resolve(__dirname, '..')
    const preloadSrc = fs.readFileSync(path.join(root, 'packages/preload/src/shell-preload.ts'), 'utf8')
    expect(preloadSrc.indexOf("startsWith('overlay-dock')")).toBeLessThan(
      preloadSrc.indexOf("startsWith('overlay')")
    )
    expect(preloadSrc).toContain("startsWith('widget-window')")

    const appSrc = fs.readFileSync(path.join(root, 'packages/client-shell/src/App.tsx'), 'utf8')
    const dockSrc = fs.readFileSync(
      path.join(root, 'packages/client-shell/src/compositor/overlay-dock-app.tsx'),
      'utf8'
    )
    expect(appSrc).toContain('shouldOverlayHostSystemModals')
    expect(appSrc).toContain('rpc.sendHeartbeat()')
    expect(dockSrc).toContain('rpc.sendHeartbeat()')
    expect(dockSrc).toContain('LazyTrialSandboxRunner')

    const appModPath = '../packages/client-shell/src/App'
    const dockModPath = '../packages/client-shell/src/compositor/overlay-dock-app'
    const i18nModPath = '../packages/builtin-plugins/src/i18n'
    const agentPanelModPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'

    const { shouldOverlayHostSystemModals } = (await import(appModPath)) as {
      shouldOverlayHostSystemModals: (mode?: string | null) => boolean
    }
    expect(shouldOverlayHostSystemModals('smart-overlay')).toBe(true)
    for (const mode of ['agent-deck', 'free', 'tiling', 'grid', 'monocle', null, undefined]) {
      expect(shouldOverlayHostSystemModals(mode)).toBe(false)
    }

    const { OverlayDockView } = (await import(dockModPath)) as {
      OverlayDockView: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const dockHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(OverlayDockView, {
          dockState: {
            visible: true,
            expanded: true,
            pinnedOpen: true,
            displayId: 'primary',
            position: 'top-center',
            autoHide: 'hover',
            size: 44,
            suppressedByFullscreen: false,
            pluginsPopoverOpen: true,
            widgetCount: 1,
            openWidgetCount: 0,
            edgeDockCount: 1,
            notificationUnreadCount: 3,
            notificationPersistentCount: 0,
          },
          agentStatus: { runningCount: 0, waitingApprovalCount: 1, activeRuns: [] },
          notificationUnreadCount: 3,
          notificationPersistentCount: 0,
          notificationHighestLevel: 'warning',
          plugins: [
            {
              manifest: {
                id: 'demo.edge',
                name: 'EdgeDemo',
                version: '1.0.0',
                tier: 1,
                mountMode: 'edge-dock',
                permissions: [],
              } as never,
              enabled: true,
              status: 'running',
              source: 'dynamic',
              bundleNonce: 1,
              restartCount: 0,
            } as never,
          ],
          voice: {
            enabled: true,
            phase: 'idle',
            onClick: () => undefined,
          },
          onToggleChat: () => undefined,
          onToggleRouterViewer: () => undefined,
          onOpenSearch: () => undefined,
          onTogglePluginsPopover: () => undefined,
          onOpenEdgeDock: () => undefined,
          onOpenHealth: () => undefined,
          onImportDeskp: () => undefined,
          onToggleNotifications: () => undefined,
          onOpenSettings: () => undefined,
        })
      )
    )
    expect(dockHtml).toContain('data-overlay-dock-capsule="true"')
    expect(dockHtml).toContain('data-overlay-dock-plugins-popover="true"')
    expect(dockHtml).toContain('EdgeDemo')
    expect(dockHtml).toContain('插件健康监控')
    expect(dockHtml).toContain('导入 .deskp')
    expect(dockHtml).toContain('tabular-nums')

    const { AgentPanel } = (await import(agentPanelModPath)) as {
      AgentPanel: React.FC<Record<string, unknown>>
    }
    const panelHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: {
            invoke: async <T = unknown>() => null as T,
            on: () => () => undefined,
          },
          variant: 'home',
          overlayMode: true,
          overlayPagerSide: 'right',
          onOpenRouterViewer: () => undefined,
          onSwitchToDeck: () => undefined,
          onClose: () => undefined,
        })
      )
    )
    expect(panelHtml).toContain('data-overlay-drawer-retract-btn="true"')
    expect(panelHtml).toContain('data-overlay-drawer-router-btn="true"')
    expect(panelHtml).toContain('收起')
    expect(panelHtml).toContain('路由查看')
    expect(panelHtml).not.toContain('>翻页<')
  })

  it('[M2 Review P0-1] enqueues modal prompts before notifying overlay state, supports snapshot hydration and settled events', async () => {
    vi.useFakeTimers()
    const events: string[] = []
    const exposed = new Map<string, (...args: unknown[]) => unknown>()
    const ctx = new Context()
    let sandboxRef: SandboxHostService | null = null

    ctx.provide('hostDeps', {
      userdataDir: makeTempDir('sa-p36-p0-'),
      repoRoot: path.resolve(__dirname, '..'),
      sharedRuntimeDir: makeTempDir('sa-p36-sr-'),
      tier2WorkerPath: '',
      sandboxPreloadPath: '',
      nativeHookPath: '',
      isSmokeTest: true,
      disableWin32Mutations: true,
      topbarHeight: 40,
      hostVersion: '0.9.9',
      sdkProtocolVersion: 1,
      autoGrantPermissions: false,
      getDesktopWindow: () => null,
      getTopbarWindow: () => null,
      getOverlayWindow: () => null,
      getAllWindows: () => [],
      toggleOverlayView: () => {},
      openRecovery: () => {},
      getRecoverySnapshot: () => null,
      rebootHost: async () => {},
      exitPanicMode: () => {},
      getCurrentTheme: () => ({} as never),
      getOccupiedRects: () => [],
      onModalPromptStateChanged: (active: boolean) => {
        const snap = sandboxRef?.getPendingModalPrompts()
        events.push(
          `notify:${active}:p=${snap?.permissions.length ?? 0}:b=${snap?.bundleImports.length ?? 0}`
        )
      },
    } as HostRuntimeDeps)
    ctx.provide('gateway', {
      expose: (name: string, fn: (...args: unknown[]) => unknown) => {
        exposed.set(name, fn)
      },
      broadcast: (event: string, payload?: unknown) => {
        events.push(`broadcast:${event}:${(payload as { requestId?: string })?.requestId ?? ''}`)
      },
    } as never)
    ctx.provide('configPatch', {
      hasPermissionGrant: async () => false,
      grantPermission: async () => undefined,
      setPluginEnabled: async () => undefined,
      getSnapshot: () => ({}),
    } as never)
    ctx.provide('protocol', {
      setVirtualPlugin: () => undefined,
      removeVirtualPlugin: () => undefined,
    } as never)
    ctx.provide('jitCompiler', {
      compilePlugin: async () => ({ ok: true, code: 'export default () => null', errors: [] }),
    } as never)

    const sandbox = new SandboxHostService(ctx)
    sandboxRef = sandbox
    contexts.push(ctx)
    expect(exposed.has('sandbox.getPendingModalPrompts')).toBe(true)

    await sandbox.registerPlugin({
      manifest: {
        id: 'third.party.perm',
        name: 'PermPlugin',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 200, h: 120 },
        permissions: ['clipboard.read'],
      },
      sourceTsx: 'export default () => null',
      source: 'dynamic',
      enabled: true,
    })

    // Permission prompt: insert MUST happen before notifyModalPromptState, followed by broadcast.
    events.length = 0
    const permPromise = sandbox.ensurePermission('third.party.perm', 'clipboard.read', 'test')
    await Promise.resolve()
    const permSnap = exposed.get('sandbox.getPendingModalPrompts')!() as {
      permissions: Array<{ requestId: string }>
      bundleImports: Array<{ requestId: string }>
    }
    expect(permSnap.permissions).toHaveLength(1)
    const permId = permSnap.permissions[0].requestId
    expect(events[0]).toBe('notify:true:p=1:b=0')
    expect(events[1]).toBe(`broadcast:permission:prompt:${permId}`)

    events.length = 0
    expect(sandbox.resolvePermissionPrompt(permId, 'allow-once')).toBe(true)
    expect(await permPromise).toBe(true)
    expect(events).toEqual([
      `broadcast:permission:settled:${permId}`,
      'notify:false:p=0:b=0',
    ])

    // Timeout emits settled and clears modal state cleanly.
    await sandbox.registerPlugin({
      manifest: {
        id: 'third.party.timeout',
        name: 'TimeoutPlugin',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 200, h: 120 },
        permissions: ['clipboard.read'],
      },
      sourceTsx: 'export default () => null',
      source: 'dynamic',
      enabled: true,
    })
    events.length = 0
    const timeoutPromise = sandbox.ensurePermission('third.party.timeout', 'clipboard.read', 't')
    await Promise.resolve()
    const timeoutId = sandbox.getPendingModalPrompts().permissions[0].requestId
    events.length = 0
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await timeoutPromise).toBe(false)
    expect(events).toEqual([
      `broadcast:permission:settled:${timeoutId}`,
      'notify:false:p=0:b=0',
    ])

    // Bundle import approval: insert before notify + settled on resolve and timeout.
    events.length = 0
    const bundleFn = (
      sandbox as unknown as {
        requestBundleImportApproval: (pkg: Record<string, unknown>) => Promise<boolean>
      }
    ).requestBundleImportApproval.bind(sandbox)
    const bundlePromise = bundleFn({
      manifest: {
        id: 'third.party.bundle',
        name: 'BundlePlugin',
        version: '1.0.0',
        tier: 2,
        buildMode: 'prebuilt-bundle',
        permissions: [],
        bundledDependencies: {},
        requires: {},
        nativeAddons: [],
      },
      bundleJs: 'console.log(1)',
      assets: {},
    })
    const bundleSnap = sandbox.getPendingModalPrompts()
    expect(bundleSnap.bundleImports).toHaveLength(1)
    const bundleId = bundleSnap.bundleImports[0].requestId
    expect(events[0]).toBe('notify:true:p=0:b=1')
    expect(events[1]).toBe(`broadcast:bundle-import:prompt:${bundleId}`)
    events.length = 0
    expect(sandbox.resolveBundleImportPrompt(bundleId, 'approve')).toBe(true)
    expect(await bundlePromise).toBe(true)
    expect(events).toEqual([
      `broadcast:bundle-import:settled:${bundleId}`,
      'notify:false:p=0:b=0',
    ])

    // Pure helpers & primary-only modal host guard
    expect(
      shouldKeepOverlayInteractiveOnViewClose({
        smartOverlayModeActive: true,
        overlayPromptActive: true,
        displayId: 'primary',
        primaryDisplayId: 'primary',
      })
    ).toBe(true)
    expect(
      shouldKeepOverlayInteractiveOnViewClose({
        smartOverlayModeActive: true,
        overlayPromptActive: true,
        displayId: 'secondary',
        primaryDisplayId: 'primary',
      })
    ).toBe(false)
    expect(
      shouldKeepOverlayInteractiveOnViewClose({
        smartOverlayModeActive: true,
        overlayPromptActive: false,
        displayId: 'primary',
        primaryDisplayId: 'primary',
      })
    ).toBe(false)

    const appModPath = '../packages/client-shell/src/App'
    const { shouldOverlayHostSystemModals } = (await import(appModPath)) as {
      shouldOverlayHostSystemModals: (mode?: string | null, isPrimary?: boolean) => boolean
    }
    expect(shouldOverlayHostSystemModals('smart-overlay', true)).toBe(true)
    expect(shouldOverlayHostSystemModals('smart-overlay', false)).toBe(false)

    const root = path.resolve(__dirname, '..')
    const appSrc = fs.readFileSync(path.join(root, 'packages/client-shell/src/App.tsx'), 'utf8')
    expect(appSrc).toContain('sandbox.getPendingModalPrompts')
    expect(appSrc).toContain("'permission:settled'")
    expect(appSrc).toContain("'bundle-import:settled'")
  })

  it('[M2 Review P1-1] captures smart-overlay return target on non-Win+S opens and routes Alt+A through switchToAgentChat', () => {
    const actions: string[] = []
    let focusedExternal = '0xEXT'
    let drawerPhase: 'retracted' | 'home' | 'router-viewer' = 'retracted'
    let homeFocused = false
    const ctrl = new ChatToggleController({
      getSnapshot: () => ({
        primaryDisplayId: 'primary',
        primaryDeckActive: false,
        primaryDeckPhase: null,
        primaryDeckActiveHwnd: null,
        smartOverlayActive: true,
        overlayDrawerPhase: drawerPhase,
        isAgentHomeFocused: homeFocused,
        isAgentOverlayOpen: false,
        otherOverlayView: null,
        isExplorerOpen: false,
        explorerDisplayId: null,
        parkedFocus: null,
        isAgentSettingsFocused: false,
        focusedDesktopDisplayId: null,
        focusedExternalWindow: focusedExternal ? { hwnd: focusedExternal } : null,
      }),
      isExternalWindowAlive: (hwnd) => hwnd === '0xEXT',
      isParkedWindowAlive: () => false,
      isAgentSettingsAlive: () => false,
      closeExplorerImmediate: () => undefined,
      collapseUnpinnedEdgeDocks: () => undefined,
      dismissOtherOverlay: () => undefined,
      blurParkedFocus: () => undefined,
      focusDeckHome: () => undefined,
      openAgentOverlay: () => undefined,
      closeAgentOverlay: () => undefined,
      openOverlayDrawer: (phase = 'home') => {
        drawerPhase = phase
        homeFocused = true
        actions.push(`open:${phase}`)
      },
      retractOverlayDrawer: () => {
        drawerPhase = 'retracted'
        homeFocused = false
        actions.push('retract')
      },
      openExplorer: () => false,
      focusParkedWindow: () => false,
      focusAgentSettings: () => false,
      focusDesktopWindow: () => undefined,
      focusExternalWindow: (hwnd) => {
        actions.push(`focus:${hwnd}`)
        return true
      },
      returnPrimaryDeckFromHome: () => ({ returned: false, phase: 'home' }),
      jumpDeckPage: () => false,
    })

    // Non-Win+S open path captures target first, then subsequent toggle returns focus.
    const captured = ctrl.captureSmartOverlayReturnTarget()
    expect(captured).toEqual({ kind: 'window', hwnd: '0xEXT' })
    drawerPhase = 'home'
    homeFocused = true
    focusedExternal = ''
    const res = ctrl.toggle()
    expect(res).toEqual({ action: 'returned', surface: 'window' })
    expect(actions).toEqual(['retract', 'focus:0xEXT'])

    const root = path.resolve(__dirname, '..')
    const bootstrapSrc = fs.readFileSync(
      path.join(root, 'packages/host-kernel/src/bootstrap.ts'),
      'utf8'
    )
    expect(bootstrapSrc).toContain('smartOverlayActive: smartOverlayModeActive')
    expect(bootstrapSrc).toContain('overlayDrawerPhase: drawerState?.phase ?? null')
    expect(bootstrapSrc).toContain("osBridge.registerHotkey('Alt+A'")
    const altAIdx = bootstrapSrc.indexOf("osBridge.registerHotkey('Alt+A'")
    expect(bootstrapSrc.slice(altAIdx, altAIdx + 200)).toContain('switchToAgentChat()')
  })

  it('[M2 Review P1-2] keeps AgentPanel mounted during thin-handle and hidden retracted smart-overlay states', async () => {
    const shellModPath = '../packages/builtin-plugins/src/plugin-agent/AgentHomeShell'
    const i18nModPath = '../packages/builtin-plugins/src/i18n'
    const { AgentHomeShell } = (await import(shellModPath)) as {
      AgentHomeShell: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const baseDeckState = {
      active: false,
      displayId: 'primary',
      phase: 'home',
      pagerSide: 'right',
      hasHome: false,
      peekWidthDip: 48,
      pages: [],
      activeIndex: -1,
      activeHwnd: null,
      parkedWindows: [],
    }
    const noopRpc = {
      invoke: async <T = unknown>() => null as T,
      on: () => () => undefined,
    }

    const thinHandleHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentHomeShell, {
          rpc: noopRpc,
          displayId: 'primary',
          deckState: baseDeckState,
          overlayDrawerState: {
            active: true,
            displayId: 'primary',
            phase: 'retracted',
            pagerSide: 'right',
            retractedEdgeMode: 'thin-handle',
            peekWidthDip: 48,
            drawerWidthRatio: 0.45,
            animating: false,
            workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
          },
          onSwitchToDeck: () => undefined,
          onFocusHome: () => undefined,
        })
      )
    )
    expect(thinHandleHtml).toContain('data-overlay-drawer-handle="true"')
    expect(thinHandleHtml).toContain('data-overlay-drawer-retract-btn="true"')
    expect(thinHandleHtml).toContain('visibility:hidden')
    expect(thinHandleHtml).toContain('pointer-events:none')

    const hiddenHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentHomeShell, {
          rpc: noopRpc,
          displayId: 'primary',
          deckState: baseDeckState,
          overlayDrawerState: {
            active: true,
            displayId: 'primary',
            phase: 'retracted',
            pagerSide: 'right',
            retractedEdgeMode: 'hidden',
            peekWidthDip: 48,
            drawerWidthRatio: 0.45,
            animating: false,
            workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
          },
          onSwitchToDeck: () => undefined,
          onFocusHome: () => undefined,
        })
      )
    )
    expect(hiddenHtml).not.toContain('data-overlay-drawer-handle="true"')
    expect(hiddenHtml).toContain('data-overlay-drawer-retract-btn="true"')
    expect(hiddenHtml).toContain('visibility:hidden')
  })

  it('[M2 Review P1-3] supports managed secondary display drawer placement, config switch, reconcile, and focus restore', () => {
    const ensured: string[] = []
    let appliedRect: { x: number; y: number; w: number; h: number } | null = null
    let preferredDisplay: 'primary' | 'secondary' = 'secondary'
    const workAreas: Record<string, { x: number; y: number; w: number; h: number }> = {
      primary: { x: 0, y: 0, w: 1920, h: 1032 },
      secondary: { x: -1920, y: 0, w: 1920, h: 1032 },
    }
    const drawer = new OverlayDrawerController({
      getWorkAreaDip: (id) => workAreas[id],
      getPreferredDisplayId: (target) => (target === 'primary' ? 'primary' : preferredDisplay),
      ensureWindow: (id) => {
        ensured.push(id)
        return {}
      },
      applyBounds: (r) => {
        appliedRect = r
      },
      showWindow: () => undefined,
      hideWindow: () => undefined,
      applyWinArrowHook: () => undefined,
      emitState: () => undefined,
    })

    const cfgSecondary = normalizeSmartOverlayConfig({ drawerDisplayTarget: 'active' }, 'right')
    const st = drawer.activate({ config: cfgSecondary, initialPhase: 'home' })
    expect(st.displayId).toBe('secondary')
    expect(ensured).toEqual(['secondary'])
    expect(appliedRect!.x).toBeLessThan(0)

    drawer.setPhase('retracted', { animate: false })
    const cfgPrimary = normalizeSmartOverlayConfig({ drawerDisplayTarget: 'primary' }, 'right')
    drawer.setConfig(cfgPrimary)
    expect(drawer.getState().displayId).toBe('primary')
    expect(ensured).toEqual(['secondary', 'primary'])

    preferredDisplay = 'secondary'
    drawer.reconcileDisplay('secondary')
    expect(drawer.getState().displayId).toBe('secondary')
    expect(ensured).toEqual(['secondary', 'primary', 'secondary'])

    const focusCalls: string[] = []
    const focusCtrl = new OverlayFocusController({
      getSnapshot: () => ({
        primaryDisplayId: 'primary',
        targetDisplayId: 'secondary',
        isExplorerOpen: false,
        explorerDisplayId: null,
        isExplorerFocused: false,
        parkedFocus: null,
        isAgentSettingsFocused: false,
        focusedRetainedEdgeDock: null,
        focusedAgentHomeDisplayId: null,
        focusedDesktop: null,
        focusedExternalWindow: null,
        primaryDeckActive: false,
        primaryDeckPhase: null,
        primaryAgentHomeFull: true,
        smartOverlayActive: true,
        overlayDrawerPhase: 'home',
        overlayDrawerDisplayId: 'secondary',
        targetDeckActive: false,
        targetDeckPhase: null,
        targetDeckActiveHwnd: null,
        isShowDesktopActive: false,
        wmFocusedHwnd: null,
        mruExternalHwnd: null,
      }),
      getFallbackContext: () => ({
        displayId: 'primary',
        deckActive: false,
        deckHasHome: false,
        deckPhase: null,
        deckActiveHwnd: null,
        smartOverlayActive: true,
        overlayDrawerPhase: 'home',
        overlayDrawerDisplayId: 'secondary',
        isShowDesktopActive: false,
        wmFocusedHwnd: null,
        mruExternalHwnd: null,
      }),
      isExternalWindowAlive: () => false,
      isParkedWindowAlive: () => false,
      isAgentSettingsAlive: () => false,
      focusExternalWindow: () => false,
      focusExplorer: () => false,
      focusParkedWindow: () => false,
      focusAgentSettings: () => false,
      focusEdgeDock: () => false,
      focusAgentHome: (id) => {
        focusCalls.push(id)
        return true
      },
      focusDesktopWindow: () => false,
    })

    const target = focusCtrl.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
    expect(target).toEqual({ kind: 'agent-home', displayId: 'secondary' })
    expect(focusCtrl.restoreOnClose()).toEqual({ restored: true, surface: 'agent-home' })
    expect(focusCalls).toEqual(['secondary'])
  })

  it('[M2 Review P2-1] preserves wide capsule width when opening PluginsPopover and resyncs click catcher safely', () => {
    const catcherCalls: Array<string | null> = []
    let modalOpen = false
    const dock = new OverlayDockManager({
      createWindow: () => ({
        isDestroyed: () => false,
        setBounds: () => undefined,
        show: () => undefined,
        showInactive: () => undefined,
        hide: () => undefined,
        destroy: () => undefined,
      }),
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getDisplayBoundsPx: () => ({ x: 0, y: 0, w: 1920, h: 1080 }),
      getPrimaryDisplayId: () => 'primary',
      isDisplayCoveredByFullscreen: () => false,
      getWindowHandleString: () => '0xDOCK',
      setOverlayClickCatcher: (hwnd) => {
        catcherCalls.push(hwnd)
      },
      hasActiveModalOverlay: () => modalOpen,
      emitState: () => undefined,
      shadowPadDip: 12,
    })

    dock.activate(DEFAULT_SMART_OVERLAY_CONFIG, 'primary')
    dock.reportPanelSize({ w: 520, h: 44 })
    dock.setPluginsPopoverOpen(true)
    // Popover width MUST stay >= last wide capsule width (520 + 2*12 = 544), not clip to 340+24.
    expect(dock.getBoundsDip().w).toBeGreaterThanOrEqual(520 + 24)
    expect(catcherCalls).toEqual(['0xDOCK'])

    // Resync re-arms when no modal overlay is active, and skips when modal overlay owns catcher.
    catcherCalls.length = 0
    dock.resyncClickCatcher()
    expect(catcherCalls).toEqual(['0xDOCK'])

    catcherCalls.length = 0
    modalOpen = true
    dock.resyncClickCatcher()
    expect(catcherCalls).toEqual([])

    const root = path.resolve(__dirname, '..')
    const dockAppSrc = fs.readFileSync(
      path.join(root, 'packages/client-shell/src/compositor/overlay-dock-app.tsx'),
      'utf8'
    )
    expect(dockAppSrc.match(/overlayDock\.setPluginsPopoverOpen', false/g)?.length ?? 0).toBeGreaterThanOrEqual(6)
  })

  it('[M2 Review P2-2] exempts autoRetractOnBlur while a native file/directory dialog is open', () => {
    let nowMs = 1_000
    let dialogOpen = true
    const drawer = new OverlayDrawerController({
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getPreferredDisplayId: () => 'primary',
      ensureWindow: () => ({}),
      applyBounds: () => undefined,
      showWindow: () => undefined,
      hideWindow: () => undefined,
      applyWinArrowHook: () => undefined,
      emitState: () => undefined,
      isNativeDialogOpen: () => dialogOpen,
      now: () => nowMs,
      slideDurationMs: 0,
    })

    drawer.activate({ config: DEFAULT_SMART_OVERLAY_CONFIG, initialPhase: 'home' })
    nowMs = 2_000
    expect(drawer.handleExternalForeground('0xDIALOG', { isShellWindow: false })).toBe(false)
    expect(drawer.getState().phase).toBe('home')

    dialogOpen = false
    expect(drawer.handleExternalForeground('0xNOTEPAD', { isShellWindow: false })).toBe(true)
    expect(drawer.getState().phase).toBe('retracted')

    const root = path.resolve(__dirname, '..')
    const bootstrapSrc = fs.readFileSync(
      path.join(root, 'packages/host-kernel/src/bootstrap.ts'),
      'utf8'
    )
    expect(bootstrapSrc).toContain('if (nativeDialogOpenCount === 0 && !overlayPromptActive)')
  })
})

describe('Phase 36.4 & 36.5 · M3 EdgeDock suppression, WidgetWindows, Tier 2 migration, Spotlight, Tray, Settings, Tools & Remote ACL', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('suppresses idle edge-dock ear-tabs in smart-overlay, opens with hasTopbar=false, hides after 190ms, and restores on exit', async () => {
    vi.useFakeTimers()
    const createdWins: Array<{
      id: string
      visible: boolean
      showInactive: ReturnType<typeof vi.fn>
      hide: ReturnType<typeof vi.fn>
      destroy: ReturnType<typeof vi.fn>
      setBounds: ReturnType<typeof vi.fn>
      isDestroyed: () => boolean
      isVisible: () => boolean
      once: (ev: string, cb: () => void) => void
      on: (ev: string, cb: () => void) => void
      setMenu: () => void
      setMenuBarVisibility: () => void
      setMinimumSize: () => void
      setAlwaysOnTop: () => void
      setIgnoreMouseEvents: () => void
      webContents: { once: () => void; on: () => void; isDestroyed: () => boolean; send: () => void }
    }> = []
    class FakeWin {
      visible = false
      destroyed = false
      showInactive = vi.fn(() => {
        this.visible = true
      })
      show = vi.fn(() => {
        this.visible = true
      })
      hide = vi.fn(() => {
        this.visible = false
      })
      focus = vi.fn()
      blur = vi.fn()
      destroy = vi.fn(() => {
        this.destroyed = true
        this.visible = false
      })
      setBounds = vi.fn()
      getBounds = () => ({ x: 0, y: 0, width: 100, height: 24 })
      isDestroyed = () => this.destroyed
      isVisible = () => this.visible
      isFocused = () => false
      once = (ev: string, cb: () => void) => {
        if (ev === 'ready-to-show') cb()
      }
      on = () => undefined
      setMenu = () => undefined
      setMenuBarVisibility = () => undefined
      setMinimumSize = () => undefined
      setAlwaysOnTop = () => undefined
      setIgnoreMouseEvents = () => undefined
      webContents = { once: () => undefined, on: () => undefined, isDestroyed: () => false, send: () => undefined }
      constructor(public opts: { title?: string }) {
        createdWins.push(this as never)
      }
    }

    let topbarVisible = true
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: makeTempDir('sa-p36-ed-'),
      repoRoot: path.resolve(__dirname, '..'),
      sharedRuntimeDir: makeTempDir('sa-p36-ed-sr-'),
      isSmokeTest: false,
      isLivenessTest: false,
      disableWin32Mutations: true,
      topbarHeight: 40,
      isDisplayShellReady: () => true,
      isTopbarVisibleOnDisplay: () => topbarVisible,
      listDisplays: () => [
        {
          id: 'primary',
          displayKey: 'primary',
          isPrimary: true,
          boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
          workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
          boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
          workAreaPx: { x: 0, y: 0, w: 1920, h: 1032 },
          scaleFactor: 1,
        },
      ],
      getDesktopWindow: () => null,
      getTopbarWindow: () => null,
      getOverlayWindow: () => null,
      getAllWindows: () => [],
      toggleOverlayView: () => undefined,
      openRecovery: () => undefined,
      getRecoverySnapshot: () => null,
      rebootHost: async () => undefined,
      exitPanicMode: () => undefined,
      getCurrentTheme: () => ({} as never),
      getOccupiedRects: () => [],
    } as HostRuntimeDeps)
    ctx.provide('gateway', {
      expose: () => undefined,
      broadcast: () => undefined,
    } as never)
    ctx.provide('sandboxHost', {
      listPlugins: () => [
        {
          manifest: {
            id: 'dock.notes',
            name: 'NotesDock',
            version: '1.0.0',
            tier: 1,
            mountMode: 'edge-dock',
            defaultRect: { x: 0, y: 0, w: 400, h: 240 },
            permissions: [],
            edgeDock: { edge: 'top', peekWidth: 112, width: 400, height: 240 },
          },
          enabled: true,
          status: 'active',
          source: 'dynamic',
          bundleNonce: 1,
          restartCount: 0,
        },
      ],
      pushDockStateToTier2: () => undefined,
    } as never)

    const edgeDock = new EdgeDockManagerService(ctx, {
      BrowserWindow: FakeWin as never,
    })
    contexts.push(ctx)
    edgeDock.registerBuiltinSlot({
      slotId: NOTIFICATION_SLOT_ID,
      slotKind: 'builtin-notifications',
      idleVisibility: 'peek',
      presentMode: 'hover',
      config: normalizeEdgeDockConfig({
        name: 'Notifications',
        edgeDock: { edge: 'top', peekWidth: 120, width: 380, height: 260 },
      }),
    })

    // Normal mode: both peek ear-tabs are visible at top edge (y=0).
    expect(edgeDock.getState('dock.notes')?.idleVisibility).toBe('peek')
    expect(edgeDock.getState('dock.notes')?.layout.peekWindowRectDip.y).toBe(0)
    expect(edgeDock.getWindow('dock.notes')?.isVisible()).toBe(true)

    // Enter smart-overlay: suppress idle peek & disable topbar offset (hasTopbar=false).
    topbarVisible = false
    edgeDock.setSuppressIdlePeek(true)
    expect(edgeDock.getState('dock.notes')?.idleVisibility).toBe('hidden')
    expect(edgeDock.getState(NOTIFICATION_SLOT_ID)?.idleVisibility).toBe('hidden')
    expect(edgeDock.getState('dock.notes')?.layout.peekWindowRectDip.y).toBe(0)
    expect(edgeDock.getWindow('dock.notes')?.isVisible()).toBe(false)
    expect(edgeDock.getWindow(NOTIFICATION_SLOT_ID)?.isVisible()).toBe(false)
    expect(edgeDock.pointerEnter('dock.notes')).toBe(false)

    // Open via floating dock / notification click still expands at y=0 (hasTopbar=false).
    expect(edgeDock.open('dock.notes', { focus: false })).toBe(true)
    expect(edgeDock.getState('dock.notes')?.phase).toBe('open')
    expect(edgeDock.getState('dock.notes')?.layout.expandedWindowRectDip.y).toBe(0)
    expect(edgeDock.getWindow('dock.notes')?.isVisible()).toBe(true)

    // Collapse waits 190ms then hides directly (zero idle ear-tab).
    expect(edgeDock.collapse('dock.notes')).toBe(true)
    expect(edgeDock.getState('dock.notes')?.phase).toBe('closing')
    await vi.advanceTimersByTimeAsync(EDGE_DOCK_CLOSE_ANIM_MS)
    expect(edgeDock.getState('dock.notes')?.phase).toBe('peek')
    expect(edgeDock.getWindow('dock.notes')?.isVisible()).toBe(false)

    // Exit smart-overlay: ear-tabs restore losslessly.
    topbarVisible = true
    edgeDock.setSuppressIdlePeek(false)
    expect(edgeDock.getState('dock.notes')?.idleVisibility).toBe('peek')
    expect(edgeDock.getState('dock.notes')?.layout.peekWindowRectDip.y).toBe(0)
    expect(edgeDock.getWindow('dock.notes')?.isVisible()).toBe(true)
  })

  it('manages WidgetWindowManagerService bottom/top layers, maxOpenWindows=16 limit, scene write-back, and multi-monitor clamp', async () => {
    const pinnedCalls: Array<{ op: 'pin' | 'unpin'; title: string }> = []
    const created: Array<{
      title: string
      alwaysOnTop: boolean
      bounds: { x: number; y: number; width: number; height: number }
      destroyed: boolean
      setAlwaysOnTop: ReturnType<typeof vi.fn>
      setBounds: ReturnType<typeof vi.fn>
      destroy: ReturnType<typeof vi.fn>
      showInactive: ReturnType<typeof vi.fn>
      isDestroyed: () => boolean
      setMenu: () => void
      setMenuBarVisibility: () => void
      setBackgroundColor: () => void
      on: () => void
      webContents: { id: number; isDestroyed: () => boolean }
    }> = []
    let nextWcId = 100
    class FakeWidgetWin {
      title: string
      alwaysOnTop: boolean
      bounds: { x: number; y: number; width: number; height: number }
      destroyed = false
      webContents = { id: nextWcId++, isDestroyed: () => this.destroyed }
      setAlwaysOnTop = vi.fn((flag: boolean) => {
        this.alwaysOnTop = flag
      })
      setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }) => {
        this.bounds = { ...b }
      })
      destroy = vi.fn(() => {
        this.destroyed = true
      })
      showInactive = vi.fn()
      isDestroyed = () => this.destroyed
      setMenu = () => undefined
      setMenuBarVisibility = () => undefined
      setBackgroundColor = () => undefined
      on = () => undefined
      constructor(opts: {
        title?: string
        alwaysOnTop?: boolean
        x?: number
        y?: number
        width?: number
        height?: number
      }) {
        this.title = opts.title ?? ''
        this.alwaysOnTop = Boolean(opts.alwaysOnTop)
        this.bounds = {
          x: opts.x ?? 0,
          y: opts.y ?? 0,
          width: opts.width ?? 320,
          height: opts.height ?? 220,
        }
        created.push(this as never)
      }
    }

    const { ctx, configPatch, osBridge } = await setupHost()
    const origAttachStatus = osBridge.getDesktopAttachStatus()
    vi.spyOn(osBridge, 'pinWidgetWindowToBottom').mockImplementation((win) => {
      pinnedCalls.push({ op: 'pin', title: (win as unknown as FakeWidgetWin).title })
      return true
    })
    vi.spyOn(osBridge, 'unpinWidgetWindowFromBottom').mockImplementation((win) => {
      pinnedCalls.push({ op: 'unpin', title: (win as unknown as FakeWidgetWin).title })
    })
    const hostDeps = ctx.get('hostDeps')!
    hostDeps.isSmokeTest = false
    hostDeps.listDisplays = () => [
      {
        id: 'primary',
        displayKey: 'primary',
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
        boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: 0, w: 1920, h: 1032 },
        scaleFactor: 1,
      },
      {
        id: 'secondary',
        displayKey: 'secondary',
        isPrimary: false,
        boundsDip: { x: -1920, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: -1920, y: 0, w: 1920, h: 1032 },
        boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: -1920, y: 0, w: 1920, h: 1032 },
        scaleFactor: 1,
      },
    ]

    const detachedTier2: string[] = []
    ctx.provide('sandboxHost', {
      listPlugins: () => [
        {
          manifest: {
            id: 'widget.clock',
            name: 'ClockWidget',
            version: '1.0.0',
            tier: 1,
            mountMode: 'canvas-widget',
            defaultRect: { x: 0, y: 0, w: 280, h: 180 },
            permissions: [],
          },
          enabled: true,
          status: 'active',
          source: 'dynamic',
          bundleNonce: 1,
          restartCount: 0,
        },
        {
          manifest: {
            id: 'widget.extra',
            name: 'ExtraWidget',
            version: '1.0.0',
            tier: 2,
            mountMode: 'canvas-widget',
            defaultRect: { x: 0, y: 0, w: 300, h: 200 },
            permissions: [],
          },
          enabled: true,
          status: 'active',
          source: 'dynamic',
          bundleNonce: 1,
          restartCount: 0,
        },
        {
          manifest: {
            id: 'dock.ignored',
            name: 'DockIgnored',
            version: '1.0.0',
            tier: 1,
            mountMode: 'edge-dock',
            defaultRect: { x: 0, y: 0, w: 320, h: 200 },
            permissions: [],
          },
          enabled: true,
          status: 'active',
          source: 'dynamic',
          bundleNonce: 1,
          restartCount: 0,
        },
      ],
      detachTier2View: (id: string) => {
        detachedTier2.push(id)
        return true
      },
    } as never)

    const baseScene = await configPatch.loadScene()
    await configPatch.saveScene({
      ...baseScene,
      nodes: [
        {
          id: 'n1',
          pluginId: 'widget.clock',
          displayKey: 'primary',
          x: 100,
          y: 100,
          w: 280,
          h: 180,
          zIndex: 1,
          visible: true,
          locked: false,
          frameless: true,
          props: {},
        },
        {
          id: 'n2',
          pluginId: 'widget.extra',
          displayKey: 'secondary',
          x: -2500,
          y: 2000,
          w: 300,
          h: 200,
          zIndex: 2,
          visible: true,
          locked: false,
          frameless: true,
          props: {},
        },
        {
          id: 'n-dock',
          pluginId: 'dock.ignored',
          displayKey: 'primary',
          x: 0,
          y: 0,
          w: 300,
          h: 200,
          zIndex: 3,
          visible: true,
          locked: false,
          frameless: true,
          props: {},
        },
      ],
    })

    const mgr = new WidgetWindowManagerService(ctx, {
      BrowserWindow: FakeWidgetWin as never,
      getWindowBackgroundColor: () => '#f5f6f8',
    })

    const cfgLimit1 = normalizeSmartOverlayConfig({ widgets: { maxOpenWindows: 1 } }, 'right')
    const items = await mgr.activate(cfgLimit1)
    // edge-dock node excluded; maxOpenWindows=1 opens only n1 while n2 stays listed as hidden
    expect(items.map((i) => ({ id: i.nodeId, visible: i.visible }))).toEqual([
      { id: 'n1', visible: true },
      { id: 'n2', visible: false },
    ])
    expect(created).toHaveLength(1)
    expect(created[0].title).toBe('superagent Widget')
    expect(pinnedCalls).toEqual([{ op: 'pin', title: 'superagent Widget' }])
    // Must NOT pollute OSBridge desktopAttachStatus
    expect(osBridge.getDesktopAttachStatus()).toEqual(origAttachStatus)

    // Exceeding maxOpenWindows is rejected cleanly
    const overRes = await mgr.setVisible('n2', true)
    expect(overRes.ok).toBe(false)
    expect(overRes.error).toBe('MAX_OPEN_WIDGET_WINDOWS')

    // Pinning toggles floating top and persists overlayPinned in SceneGraph
    const pinRes = await mgr.setPinned('n1', true)
    expect(pinRes.ok).toBe(true)
    expect(created[0].alwaysOnTop).toBe(true)
    expect(pinnedCalls.some((c) => c.op === 'unpin')).toBe(true)
    const sceneAfterPin = await configPatch.loadScene()
    expect(sceneAfterPin.nodes.find((n) => n.id === 'n1')?.overlayPinned).toBe(true)

    // Update bounds on secondary negative-coord display clamps into workAreaDip and writes back
    const cfgLimit16 = normalizeSmartOverlayConfig({}, 'right')
    await mgr.setConfig(cfgLimit16)
    await mgr.updateBounds('n2', { x: -2400, y: 1500, w: 300, h: 200 })
    const sceneAfterMove = await configPatch.loadScene()
    const n2 = sceneAfterMove.nodes.find((n) => n.id === 'n2')!
    expect(n2.x).toBeGreaterThanOrEqual(-1920)
    expect(n2.y + n2.h).toBeLessThanOrEqual(1032)

    // Reset position centers on target display workAreaDip
    await mgr.resetPosition('n1')
    const sceneAfterReset = await configPatch.loadScene()
    const n1 = sceneAfterReset.nodes.find((n) => n.id === 'n1')!
    expect(n1.x).toBe(Math.round((1920 - n1.w) / 2))
    expect(n1.y).toBe(Math.round((1032 - n1.h) / 2))

    // Deactivate detaches Tier 2 and unpins/destroys all windows
    mgr.deactivate()
    expect(detachedTier2.length).toBeGreaterThanOrEqual(1)
    expect(created.every((w) => w.destroyed)).toBe(true)
  })

  it('migrates Tier 2 WebContentsView losslessly between #desktop and #widget-window without killing renderer or worker', async () => {
    const desktopRemoved: unknown[] = []
    const widgetAdded: unknown[] = []
    const viewClosed = vi.fn()
    const workerKilled = vi.fn()
    const desktopWin = {
      isDestroyed: () => false,
      contentView: {
        addChildView: vi.fn(),
        removeChildView: vi.fn((v: unknown) => desktopRemoved.push(v)),
      },
    }
    const widgetWin = {
      isDestroyed: () => false,
      contentView: {
        addChildView: vi.fn((v: unknown) => widgetAdded.push(v)),
        removeChildView: vi.fn(),
      },
    }
    let activeWidgetWin: typeof widgetWin | null = null
    class FakeWebContentsView {
      webContents = {
        isDestroyed: () => false,
        getOSProcessId: () => 4242,
        on: () => undefined,
        loadURL: async () => undefined,
        send: () => undefined,
        close: viewClosed,
      }
      setBackgroundColor = () => undefined
      setVisible = () => undefined
      setBounds = () => undefined
    }

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: makeTempDir('sa-p36-t2-'),
      repoRoot: path.resolve(__dirname, '..'),
      sharedRuntimeDir: makeTempDir('sa-p36-t2-sr-'),
      isSmokeTest: true,
      disableWin32Mutations: true,
      topbarHeight: 40,
      getDesktopWindow: () => desktopWin as never,
      getWidgetWindowForPlugin: () => (activeWidgetWin as never) ?? null,
      getTopbarWindow: () => null,
      getOverlayWindow: () => null,
      getAllWindows: () => [],
      toggleOverlayView: () => undefined,
      openRecovery: () => undefined,
      getRecoverySnapshot: () => null,
      rebootHost: async () => undefined,
      exitPanicMode: () => undefined,
      getCurrentTheme: () => ({} as never),
      getOccupiedRects: () => [],
    } as HostRuntimeDeps)
    ctx.provide('gateway', { expose: () => undefined, broadcast: () => undefined } as never)
    ctx.provide('configPatch', {
      hasPermissionGrant: async () => true,
      grantPermission: async () => undefined,
      setPluginEnabled: async () => undefined,
      getSnapshot: () => ({}),
    } as never)
    ctx.provide('protocol', {
      setVirtualPlugin: () => undefined,
      removeVirtualPlugin: () => undefined,
    } as never)
    ctx.provide('jitCompiler', {
      compilePlugin: async () => ({ ok: true, code: 'export default () => null', errors: [] }),
    } as never)

    const sandbox = new SandboxHostService(ctx, {
      WebContentsView: FakeWebContentsView as never,
    })
    contexts.push(ctx)
    await sandbox.registerPlugin({
      manifest: {
        id: 't2.migrator',
        name: 'MigratorT2',
        version: '1.0.0',
        tier: 2,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 300, h: 200 },
        permissions: [],
      },
      sourceTsx: 'export default () => null',
      source: 'dynamic',
      enabled: true,
    })

    // Mount on #desktop first and attach fake worker to confirm survival.
    expect(sandbox.mountTier2View('t2.migrator', { x: 0, y: 0, width: 300, height: 200 }, 'primary', true)).toBe(true)
    const entry = (sandbox as unknown as { plugins: Map<string, { tier2?: { worker?: unknown; view?: unknown } }> }).plugins.get('t2.migrator')!
    const origView = entry.tier2!.view
    entry.tier2!.worker = { kill: workerKilled, postMessage: () => undefined }

    // Step 5: detach before destroying #desktop.
    expect(sandbox.detachAllDesktopTier2Views()).toBe(1)
    expect(desktopRemoved).toEqual([origView])
    expect(viewClosed).not.toHaveBeenCalled()
    expect(workerKilled).not.toHaveBeenCalled()

    // Stale unmount from dying #desktop renderer is ignored while detached.
    sandbox.unmountTier2View('t2.migrator', 'primary')
    expect(viewClosed).not.toHaveBeenCalled()
    expect(workerKilled).not.toHaveBeenCalled()

    // Step 8: re-attach same view into #widget-window without recreating renderer/worker.
    activeWidgetWin = widgetWin
    expect(sandbox.mountTier2View('t2.migrator', { x: 0, y: 0, width: 300, height: 200 }, 'primary', true)).toBe(true)
    expect(widgetAdded).toEqual([origView])
    expect(entry.tier2!.view).toBe(origView)
    expect(viewClosed).not.toHaveBeenCalled()
    expect(workerKilled).not.toHaveBeenCalled()
  })

  it('filters Spotlight commands in smart-overlay and builds tray 6-mode submenu spec accurately', () => {
    const cmdProvider = createCommandsProvider('zh-CN')
    const baseCtx = {
      query: 'a',
      trimmedQuery: '',
      lowerQuery: '',
      apps: [],
      matchedApps: [],
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      layoutMode: 'smart-overlay' as const,
      actions: {
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenAgent: () => undefined,
        onToggleExplorer: () => undefined,
        onOpenSwitcher: () => undefined,
        onToggleAltTabHook: () => undefined,
        onToggleEditMode: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
        onShowDesktop: () => undefined,
        onToggleSplit: () => undefined,
        onToggleActiveFloating: () => undefined,
        onSetTaskbarMode: () => undefined,
        onOpenRouterViewer: () => undefined,
        onOpenSettings: () => undefined,
        onToggleTheme: () => undefined,
        onSwitchToAgentDeck: () => undefined,
      },
    }
    const items = cmdProvider.search(baseCtx)
    const ids = new Set(items.map((i) => i.id))
    for (const forbidden of [
      'cmd:edit-mode',
      'cmd:window-switcher',
      'cmd:toggle-alt-tab',
      'cmd:attach',
      'cmd:show-desktop',
      'cmd:wm-toggle-split',
      'cmd:wm-toggle-floating',
    ]) {
      expect(ids.has(forbidden)).toBe(false)
    }
    for (const kept of [
      'cmd:agent',
      'cmd:router-viewer',
      'cmd:file-explorer',
      'cmd:taskbar-toggle',
      'cmd:taskbar-native',
      'cmd:health',
      'cmd:settings',
      'cmd:toggle-theme',
      'cmd:switch-agent-deck',
    ]) {
      expect(ids.has(kept)).toBe(true)
    }

    const trayOverlay = buildSmartOverlayTrayMenuSpec({
      currentMode: 'smart-overlay',
      hasAnyDeckDisplay: true,
      explorerEnabled: true,
      switcherAvailable: true,
    })
    expect(trayOverlay.modes.map((m) => m.mode)).toEqual([
      'agent-deck',
      'smart-overlay',
      'free',
      'tiling',
      'grid',
      'monocle',
    ])
    expect(trayOverlay.modes.find((m) => m.mode === 'smart-overlay')?.checked).toBe(true)
    expect(trayOverlay.showChatDrawer).toBe(true)
    expect(trayOverlay.showRouterViewer).toBe(true)
    expect(trayOverlay.showLauncher).toBe(true)
    expect(trayOverlay.showLaunchpad).toBe(true)
    expect(trayOverlay.showAgentSettings).toBe(true)
    expect(trayOverlay.showExplorer).toBe(true)
    expect(trayOverlay.showTaskbarMode).toBe(true)
    for (const hidden of [
      trayOverlay.showShowDesktop,
      trayOverlay.showEditLayout,
      trayOverlay.showSwitcher,
      trayOverlay.showToggleAltTab,
      trayOverlay.showToggleWallpaperLayer,
    ]) {
      expect(hidden).toBe(false)
    }
  })

  it('exposes smart-overlay in wm.set_mode and rejects WM mutations in both tool-registry and remote ACL', async () => {
    const tools = new Map<string, { inputSchema: { properties: { mode?: { enum?: string[] } } }; execute: (input: Record<string, unknown>) => Promise<unknown> }>()
    const ctx = new Context()
    const fakeWm = {
      getMode: () => 'smart-overlay' as const,
      setMode: vi.fn(async () => ({ mode: 'smart-overlay' })),
      moveFocus: vi.fn(() => {
        throw new Error('should not be called')
      }),
      swapWindow: vi.fn(() => {
        throw new Error('should not be called')
      }),
      toggleFloating: vi.fn(() => {
        throw new Error('should not be called')
      }),
      moveWindowToDisplay: vi.fn(() => {
        throw new Error('should not be called')
      }),
      getDeckState: vi.fn(() => ({ pagerSide: 'right' })),
      deckNavigate: vi.fn(() => {
        throw new Error('should not be called')
      }),
    }
    ctx.provide('wm', fakeWm as never)
    registerBuiltinDesktopTools(
      ctx,
      {
        register: (tool: { name: string } & Record<string, unknown>) => {
          tools.set(tool.name, tool as never)
        },
        get: (name: string) => tools.get(name) as never,
        list: () => Array.from(tools.values()) as never,
        listDefinitions: () => [],
      } as never,
      {
        sessionStore: {} as never,
        widgetPipeline: {} as never,
      }
    )

    expect(tools.get('wm.set_mode')?.inputSchema.properties.mode?.enum).toContain('smart-overlay')
    const expectedReject = {
      ok: false,
      error: '当前处于智能叠加模式，不干预外部窗口排布',
    }
    expect(await tools.get('deck.control')!.execute({ action: 'next' })).toEqual(expectedReject)
    expect(await tools.get('wm.move_focus')!.execute({ direction: 'left' })).toEqual(expectedReject)
    expect(await tools.get('wm.swap_window')!.execute({ direction: 'right' })).toEqual(expectedReject)
    expect(await tools.get('wm.toggle_floating')!.execute({ hwnd: '0x1' })).toEqual(expectedReject)
    expect(await tools.get('wm.move_to_display')!.execute({ hwnd: '0x1', targetDisplayId: '2' })).toEqual(expectedReject)

    // Remote ACL: deck.control rejects ungranted device with PERMISSION_DENIED,
    // rejects granted device in smart-overlay with structured message, and leaves agent.getStatus intact.
    ctx.provide('agent', { getStatus: () => ({ runningCount: 0, waitingApprovalCount: 0, activeRuns: [] }) } as never)
    const rcNoPerm = {
      ctx,
      permissions: new Set(['host.read']),
    } as unknown as RemoteRpcContext
    await expect(dispatchRemoteRpc(rcNoPerm, 'deck.control', { action: 'next' })).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    expect(await dispatchRemoteRpc(rcNoPerm, 'agent.getStatus', {})).toEqual({
      runningCount: 0,
      waitingApprovalCount: 0,
      activeRuns: [],
    })
    const rcWithPerm = {
      ctx,
      permissions: new Set(['host.read', 'desktop.control']),
    } as unknown as RemoteRpcContext
    expect(await dispatchRemoteRpc(rcWithPerm, 'deck.control', { action: 'next' })).toEqual(expectedReject)
  })

  it('renders WidgetWindowView, upgraded OverlayDockView widget popover, and verifies AgentSettingsPanel controls', async () => {
    const i18nModPath = '../packages/builtin-plugins/src/i18n'
    const widgetViewPath = '../packages/client-shell/src/compositor/widget-window-app'
    const dockModPath = '../packages/client-shell/src/compositor/overlay-dock-app'
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const { WidgetWindowView } = (await import(widgetViewPath)) as {
      WidgetWindowView: React.FC<Record<string, unknown>>
    }
    const { OverlayDockView } = (await import(dockModPath)) as {
      OverlayDockView: React.FC<Record<string, unknown>>
    }

    const bottomHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(
          WidgetWindowView,
          {
            nodeId: 'w1',
            pluginName: 'Clock',
            tier: 1,
            pinned: false,
            headerVisible: true,
            onTogglePinned: () => undefined,
            onHide: () => undefined,
          },
          React.createElement('div', null, 'body')
        )
      )
    )
    expect(bottomHtml).toContain('data-widget-window-pinned="false"')
    expect(bottomHtml).toContain('data-widget-window-pin-btn="true"')
    expect(bottomHtml).toContain('data-widget-window-resize-handle="true"')
    expect(bottomHtml).not.toContain('desk-popover')

    const pinnedHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(
          WidgetWindowView,
          {
            nodeId: 'w1',
            pluginName: 'Clock',
            tier: 2,
            pinned: true,
            headerVisible: true,
            onTogglePinned: () => undefined,
            onHide: () => undefined,
          },
          React.createElement('div', null, 'body')
        )
      )
    )
    expect(pinnedHtml).toContain('data-widget-window-pinned="true"')
    expect(pinnedHtml).toContain('desk-popover')

    const dockHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(OverlayDockView, {
          dockState: {
            visible: true,
            expanded: true,
            pinnedOpen: true,
            displayId: 'primary',
            position: 'top-center',
            autoHide: 'hover',
            size: 44,
            suppressedByFullscreen: false,
            pluginsPopoverOpen: true,
            widgetCount: 2,
            openWidgetCount: 1,
            edgeDockCount: 0,
            notificationUnreadCount: 0,
            notificationPersistentCount: 0,
          },
          agentStatus: { runningCount: 0, waitingApprovalCount: 0, activeRuns: [] },
          notificationUnreadCount: 0,
          notificationPersistentCount: 0,
          notificationHighestLevel: 'info',
          plugins: [
            {
              manifest: {
                id: 'w.clock',
                name: 'Clock',
                version: '1.0.0',
                tier: 1,
                mountMode: 'canvas-widget',
                defaultRect: { x: 0, y: 0, w: 280, h: 180 },
                permissions: [],
              } as never,
              enabled: true,
              status: 'active',
              source: 'dynamic',
              bundleNonce: 1,
              restartCount: 0,
            } as never,
            {
              manifest: {
                id: 'w.unmounted',
                name: 'NewNote',
                version: '1.0.0',
                tier: 2,
                mountMode: 'canvas-widget',
                defaultRect: { x: 0, y: 0, w: 280, h: 180 },
                permissions: [],
              } as never,
              enabled: true,
              status: 'active',
              source: 'dynamic',
              bundleNonce: 1,
              restartCount: 0,
            } as never,
          ],
          widgetWindows: [
            {
              nodeId: 'node-1',
              pluginId: 'w.clock',
              tier: 1,
              displayId: 'primary',
              rectDip: { x: 10, y: 10, w: 280, h: 180 },
              pinned: false,
              visible: true,
            },
          ],
          widgetsEnabled: true,
          maxOpenWindows: 1,
          onToggleChat: () => undefined,
          onToggleRouterViewer: () => undefined,
          onOpenSearch: () => undefined,
          onTogglePluginsPopover: () => undefined,
          onOpenEdgeDock: () => undefined,
          onToggleAllWidgets: () => undefined,
          onOpenHealth: () => undefined,
          onImportDeskp: () => undefined,
          onToggleNotifications: () => undefined,
          onOpenSettings: () => undefined,
        })
      )
    )
    expect(dockHtml).toContain('data-overlay-dock-widgets-toggle-all="true"')
    expect(dockHtml).toContain('data-overlay-dock-widget-row="node-1"')
    expect(dockHtml).toContain('data-overlay-dock-widget-limit-hint="true"')
    expect(dockHtml).toContain('NewNote')
    expect(dockHtml).toContain('1/1')

    const settingsSrc = fs.readFileSync(
      path.resolve(__dirname, '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx'),
      'utf8'
    )
    expect(settingsSrc).toContain('data-settings-mode-switcher="true"')
    expect(settingsSrc).toContain('data-smart-overlay-settings="true"')
    expect(settingsSrc).toContain("overlayDrawer.updateConfig")
    expect(settingsSrc).toContain("wmMode !== 'agent-deck' && wmMode !== 'smart-overlay'")
    expect(settingsSrc).toContain('模式与交互')
  })

  it('[M3 Review P1-1] uses non-overlapping fixed header and inset explicitBounds for Tier 2 WidgetWindowView', async () => {
    const i18nModPath = '../packages/builtin-plugins/src/i18n'
    const widgetViewPath = '../packages/client-shell/src/compositor/widget-window-app'
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const {
      WidgetWindowView,
      WIDGET_WINDOW_HEADER_HEIGHT_DIP,
      WIDGET_WINDOW_TIER2_BOTTOM_INSET_DIP,
      computeTier2WidgetBoundsDip,
    } = (await import(widgetViewPath)) as {
      WidgetWindowView: React.FC<Record<string, unknown>>
      WIDGET_WINDOW_HEADER_HEIGHT_DIP: number
      WIDGET_WINDOW_TIER2_BOTTOM_INSET_DIP: number
      computeTier2WidgetBoundsDip: (rect: { w: number; h: number }) => {
        x: number
        y: number
        width: number
        height: number
      }
    }

    expect(WIDGET_WINDOW_HEADER_HEIGHT_DIP).toBe(28)
    expect(WIDGET_WINDOW_TIER2_BOTTOM_INSET_DIP).toBe(10)
    expect(computeTier2WidgetBoundsDip({ w: 320, h: 220 })).toEqual({
      x: 1,
      y: 28,
      width: 318,
      height: 182,
    })
    expect(computeTier2WidgetBoundsDip({ w: 1, h: 20 })).toEqual({
      x: 1,
      y: 28,
      width: 0,
      height: 0,
    })

    const tier2Html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(
          WidgetWindowView,
          {
            nodeId: 'w2',
            pluginName: 'Tier2Widget',
            tier: 2,
            pinned: false,
            headerVisible: false,
            onTogglePinned: () => undefined,
            onHide: () => undefined,
          },
          React.createElement('div', null, 't2')
        )
      )
    )
    expect(tier2Html).toContain('data-widget-window-header-mode="fixed"')
    expect(tier2Html).toContain('padding-bottom:10px')
    expect(tier2Html).toContain('pointer-events:auto')

    const tier1Html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(
          WidgetWindowView,
          {
            nodeId: 'w1',
            pluginName: 'Tier1Widget',
            tier: 1,
            pinned: false,
            headerVisible: false,
            onTogglePinned: () => undefined,
            onHide: () => undefined,
          },
          React.createElement('div', null, 't1')
        )
      )
    )
    expect(tier1Html).toContain('data-widget-window-header-mode="hover"')
    expect(tier1Html).not.toContain('padding-bottom:10px')
  })

  it('[M3 Review P1-2] decouples in-memory previewBounds from scene persistence and uses pointer capture during drag/resize', async () => {
    const saveCalls: number[] = []
    const sceneBroadcasts: string[] = []
    const widgetBroadcasts: string[] = []
    const setBoundsCalls: Array<{ x: number; y: number; width: number; height: number }> = []
    class FakeDragWin {
      destroyed = false
      webContents = { id: 201, isDestroyed: () => this.destroyed }
      setBounds = vi.fn((b: { x: number; y: number; width: number; height: number }) => {
        setBoundsCalls.push(b)
      })
      setAlwaysOnTop = vi.fn()
      showInactive = vi.fn()
      destroy = vi.fn(() => {
        this.destroyed = true
      })
      isDestroyed = () => this.destroyed
      setMenu = () => undefined
      setMenuBarVisibility = () => undefined
      on = () => undefined
    }

    const { ctx, gateway, configPatch, osBridge } = await setupHost()
    const origSaveScene = configPatch.saveScene.bind(configPatch)
    vi.spyOn(configPatch, 'saveScene').mockImplementation(async (scene) => {
      saveCalls.push(1)
      return origSaveScene(scene)
    })
    const origBroadcast = gateway.broadcast.bind(gateway)
    vi.spyOn(gateway, 'broadcast').mockImplementation((event, payload) => {
      if (event === 'scene:updated') sceneBroadcasts.push(event)
      if (event === 'widgetWindow:updated') widgetBroadcasts.push(event)
      return origBroadcast(event, payload)
    })
    vi.spyOn(osBridge, 'pinWidgetWindowToBottom').mockReturnValue(true)
    vi.spyOn(osBridge, 'unpinWidgetWindowFromBottom').mockImplementation(() => undefined)
    ctx.get('hostDeps')!.isSmokeTest = false
    ctx.provide('sandboxHost', {
      listPlugins: () => [
        {
          manifest: {
            id: 'widget.drag',
            name: 'DragWidget',
            version: '1.0.0',
            tier: 1,
            mountMode: 'canvas-widget',
            defaultRect: { x: 0, y: 0, w: 280, h: 180 },
            permissions: [],
          },
          enabled: true,
          status: 'active',
          source: 'dynamic',
          bundleNonce: 1,
          restartCount: 0,
        },
      ],
      detachTier2View: () => true,
    } as never)

    const baseScene = await configPatch.loadScene()
    await origSaveScene({
      ...baseScene,
      nodes: [
        {
          id: 'drag-n1',
          pluginId: 'widget.drag',
          displayKey: 'primary',
          x: 50,
          y: 50,
          w: 280,
          h: 180,
          zIndex: 1,
          visible: true,
          locked: false,
          frameless: true,
          props: {},
        },
      ],
    })

    const mgr = new WidgetWindowManagerService(ctx, {
      BrowserWindow: FakeDragWin as never,
    })
    await mgr.activate(DEFAULT_SMART_OVERLAY_CONFIG)
    saveCalls.length = 0
    sceneBroadcasts.length = 0
    widgetBroadcasts.length = 0
    setBoundsCalls.length = 0

    // Preview frames MUST move window in memory with zero disk save or broadcasts.
    expect(mgr.previewBounds('drag-n1', { x: 180, y: 120, w: 280, h: 180 })).toEqual({
      x: 180,
      y: 120,
      w: 280,
      h: 180,
    })
    const nonPersistRes = await mgr.updateBounds(
      'drag-n1',
      { x: 240, y: 160, w: 300, h: 200 },
      { persist: false }
    )
    expect(nonPersistRes.ok).toBe(true)
    expect(setBoundsCalls).toHaveLength(2)
    expect(saveCalls).toHaveLength(0)
    expect(sceneBroadcasts).toHaveLength(0)
    expect(widgetBroadcasts).toHaveLength(0)

    // Final commit writes SceneGraph exactly once.
    const finalRes = await mgr.updateBounds('drag-n1', { x: 260, y: 170, w: 300, h: 200 })
    expect(finalRes.ok).toBe(true)
    expect(saveCalls).toHaveLength(1)
    expect(sceneBroadcasts).toHaveLength(1)
    expect(widgetBroadcasts).toHaveLength(1)

    const widgetAppSrc = fs.readFileSync(
      path.resolve(__dirname, '../packages/client-shell/src/compositor/widget-window-app.tsx'),
      'utf8'
    )
    expect(widgetAppSrc).toContain('setPointerCapture')
    expect(widgetAppSrc).toContain('releasePointerCapture')
    expect(widgetAppSrc).toContain("widgetWindow.previewBounds")
    mgr.dispose()
  })

  it('[M3 Review P1-3] merges rapid smart-overlay patches cleanly and deletes pagerSide override on null', () => {
    let acc = mergeSmartOverlayConfigPatches(null, { dock: { size: 52 } })
    acc = mergeSmartOverlayConfigPatches(acc, { dock: { position: 'bottom-center' } })
    acc = mergeSmartOverlayConfigPatches(acc, { widgets: { maxOpenWindows: 8 } })
    acc = mergeSmartOverlayConfigPatches(acc, { pagerSide: 'left' })
    acc = mergeSmartOverlayConfigPatches(acc, { pagerSide: null })
    expect(acc).toEqual({
      dock: { size: 52, position: 'bottom-center' },
      widgets: { maxOpenWindows: 8 },
      pagerSide: null,
    })

    const root = path.resolve(__dirname, '..')
    const bootstrapSrc = fs.readFileSync(
      path.join(root, 'packages/host-kernel/src/bootstrap.ts'),
      'utf8'
    )
    expect(bootstrapSrc).toContain("if (k === 'pagerSide' && v === null) {\n          delete next.pagerSide")

    const settingsSrc = fs.readFileSync(
      path.join(root, 'packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx'),
      'utf8'
    )
    expect(settingsSrc).toContain("rpc.invoke<DeskPatchConfig>('config.getPatch')")
    expect(settingsSrc).toContain('smartOverlayPagerSideOverride')
    expect(settingsSrc).toContain('pendingSmartOverlayPatchRef')
    expect(settingsSrc).toContain('mergeSmartOverlayConfigPatches')
  })

  it('[M3 Review P2-1] refreshes OverlayDockApp widget settings on config:patch-changed', () => {
    const dockAppSrc = fs.readFileSync(
      path.resolve(__dirname, '../packages/client-shell/src/compositor/overlay-dock-app.tsx'),
      'utf8'
    )
    expect(dockAppSrc).toContain('const refreshWidgetConfig = useCallback(')
    expect(dockAppSrc).toContain("rpc.on('config:patch-changed', () => {")
    expect(dockAppSrc).toContain('refreshWidgetConfig()')
  })

  it('[M3 Review P2-2] passes cached bigint hwnd to unpinWidgetWindowFromBottom when external close fires', async () => {
    const closedHandlers: Array<() => void> = []
    class FakeCloseWin {
      destroyed = false
      webContents = { id: 301, isDestroyed: () => this.destroyed }
      setAlwaysOnTop = vi.fn()
      showInactive = vi.fn()
      destroy = vi.fn(() => {
        this.destroyed = true
      })
      isDestroyed = () => this.destroyed
      setMenu = () => undefined
      setMenuBarVisibility = () => undefined
      on = (ev: string, cb: () => void) => {
        if (ev === 'closed') closedHandlers.push(cb)
      }
    }

    const { ctx, configPatch, osBridge } = await setupHost()
    const cachedHwnd = 987654321n
    vi.spyOn(osBridge, 'getWindowHandleString').mockImplementation((win) =>
      win && !win.isDestroyed() ? cachedHwnd.toString() : null
    )
    vi.spyOn(osBridge, 'pinWidgetWindowToBottom').mockReturnValue(true)
    const unpinSpy = vi
      .spyOn(osBridge, 'unpinWidgetWindowFromBottom')
      .mockImplementation(() => undefined)
    ctx.get('hostDeps')!.isSmokeTest = false
    ctx.provide('sandboxHost', {
      listPlugins: () => [
        {
          manifest: {
            id: 'widget.close',
            name: 'CloseWidget',
            version: '1.0.0',
            tier: 1,
            mountMode: 'canvas-widget',
            defaultRect: { x: 0, y: 0, w: 280, h: 180 },
            permissions: [],
          },
          enabled: true,
          status: 'active',
          source: 'dynamic',
          bundleNonce: 1,
          restartCount: 0,
        },
      ],
      detachTier2View: () => true,
    } as never)

    const baseScene = await configPatch.loadScene()
    await configPatch.saveScene({
      ...baseScene,
      nodes: [
        {
          id: 'close-n1',
          pluginId: 'widget.close',
          displayKey: 'primary',
          x: 40,
          y: 40,
          w: 280,
          h: 180,
          zIndex: 1,
          visible: true,
          locked: false,
          frameless: true,
          props: {},
        },
      ],
    })

    const mgr = new WidgetWindowManagerService(ctx, {
      BrowserWindow: FakeCloseWin as never,
    })
    await mgr.activate(DEFAULT_SMART_OVERLAY_CONFIG)
    expect(closedHandlers).toHaveLength(1)

    // Simulate external close where window is already destroyed before 'closed' handler runs.
    const liveWin = mgr.getWindows()[0] as unknown as FakeCloseWin
    liveWin.destroyed = true
    closedHandlers[0]()
    expect(unpinSpy).toHaveBeenCalledWith(liveWin, cachedHwnd)
    mgr.dispose()
  })

  it('[M3 Review P2-3] suppresses edge-dock idle peek in bootHostKernel before loading dynamic plugins', () => {
    const bootstrapSrc = fs.readFileSync(
      path.resolve(__dirname, '../packages/host-kernel/src/bootstrap.ts'),
      'utf8'
    )
    const suppressIdx = bootstrapSrc.indexOf(
      'if (smartOverlayModeActive) {\n    // 热重启/冷启动确定为智能叠加模式后立即抑制空闲耳标'
    )
    const loadDynIdx = bootstrapSrc.indexOf('loadDynamicPluginsFromDisk')
    expect(suppressIdx).toBeGreaterThan(-1)
    expect(loadDynIdx).toBeGreaterThan(-1)
    expect(suppressIdx).toBeLessThan(loadDynIdx)
  })

  it('performs two-phase prepare-open handshake on OverlayDrawerController to avoid stale handle jump/stretch', () => {
    vi.useFakeTimers()
    let boundsCalls: Array<{ x: number; y: number; w: number; h: number }> = []
    let showCalls: Array<{ focus: boolean }> = []
    let hookState = { enabled: false, horiz: false }
    let emittedStates: Array<{ phase: string; preparingOpenSeq?: number }> = []

    const drawer = new OverlayDrawerController({
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1032 }),
      getPreferredDisplayId: () => 'primary',
      ensureWindow: () => ({}),
      applyBounds: (r) => {
        boundsCalls.push(r)
      },
      showWindow: (opts) => {
        showCalls.push(opts)
      },
      hideWindow: () => undefined,
      applyWinArrowHook: (enabled, horiz) => {
        hookState = { enabled, horiz }
      },
      emitState: (s) => {
        emittedStates.push({
          phase: s.phase,
          ...(s.preparingOpenSeq !== undefined ? { preparingOpenSeq: s.preparingOpenSeq } : {}),
        })
      },
      canPrepareOpen: () => true,
      openPrepareTimeoutMs: 80,
      slideDurationMs: 210,
    })

    // 1. thin-handle open enters preparingOpenSeq without resizing/showing full window yet
    drawer.activate({
      config: normalizeSmartOverlayConfig(
        { retractedEdgeMode: 'thin-handle', drawerWidthRatio: 0.5 },
        'right'
      ),
    })
    boundsCalls = []
    showCalls = []
    emittedStates = []

    const prep = drawer.toggle('home')
    expect(prep.phase).toBe('retracted')
    expect(prep.preparingOpenSeq).toBe(1)
    expect(drawer.hasPendingOpen()).toBe(true)
    expect(boundsCalls).toEqual([])
    expect(showCalls).toEqual([])
    expect(hookState).toEqual({ enabled: false, horiz: false })

    // Hover changes are ignored during pendingOpen
    drawer.setHandleHovered(false)
    drawer.setHandleHovered(true)
    expect(boundsCalls).toEqual([])

    // Invalid seq is rejected
    expect(drawer.notifyOpenPrepared(999)).toBe(false)
    expect(boundsCalls).toEqual([])

    // Valid seq commits full bounds, focus, phase, hook, and clears preparingOpenSeq
    expect(drawer.notifyOpenPrepared(1)).toBe(true)
    expect(drawer.hasPendingOpen()).toBe(false)
    expect(drawer.getState().phase).toBe('home')
    expect(drawer.getState().preparingOpenSeq).toBeUndefined()
    expect(boundsCalls).toEqual([{ x: 0, y: 0, w: 960, h: 1032 }])
    expect(showCalls).toEqual([{ focus: true }])
    expect(hookState).toEqual({ enabled: true, horiz: true })

    // 2. Fallback timeout commits open even if renderer never acks
    drawer.setPhase('retracted', { animate: false })
    boundsCalls = []
    showCalls = []
    const prep2 = drawer.setPhase('home')
    expect(prep2.preparingOpenSeq).toBe(2)
    expect(boundsCalls).toEqual([])
    vi.advanceTimersByTime(80)
    expect(drawer.hasPendingOpen()).toBe(false)
    expect(drawer.getState().phase).toBe('home')
    expect(boundsCalls).toEqual([{ x: 0, y: 0, w: 960, h: 1032 }])
    expect(showCalls).toEqual([{ focus: true }])

    // 3. Toggling/retracting during pendingOpen cancels immediately without slide timer
    drawer.setPhase('retracted', { animate: false })
    boundsCalls = []
    const prep3 = drawer.toggle('home')
    expect(prep3.preparingOpenSeq).toBe(3)
    const cancelled = drawer.toggle('home')
    expect(cancelled.phase).toBe('retracted')
    expect(cancelled.preparingOpenSeq).toBeUndefined()
    expect(drawer.hasPendingOpen()).toBe(false)
    expect(drawer.hasPendingSlideOut()).toBe(false)
    vi.advanceTimersByTime(100)
    expect(drawer.getState().phase).toBe('retracted')

    // 4. Switching target phase during pendingOpen redirects commit to router-viewer
    boundsCalls = []
    const prep4 = drawer.setPhase('home')
    expect(prep4.preparingOpenSeq).toBe(4)
    const redirected = drawer.setPhase('router-viewer')
    expect(redirected.preparingOpenSeq).toBe(4)
    expect(drawer.notifyOpenPrepared(4)).toBe(true)
    expect(drawer.getState().phase).toBe('router-viewer')

    // 5. peek + pagerSide='left' also triggers handshake
    drawer.setConfig(
      normalizeSmartOverlayConfig({ retractedEdgeMode: 'peek', drawerWidthRatio: 0.5 }, 'left')
    )
    drawer.setPhase('retracted', { animate: false })
    boundsCalls = []
    const prepPeekLeft = drawer.setPhase('home')
    expect(prepPeekLeft.preparingOpenSeq).toBe(5)
    expect(boundsCalls).toEqual([])
    expect(drawer.notifyOpenPrepared(5)).toBe(true)
    expect(drawer.getState().phase).toBe('home')

    // 6. hidden mode opens immediately without prepare-open wait
    drawer.setConfig(
      normalizeSmartOverlayConfig({ retractedEdgeMode: 'hidden', drawerWidthRatio: 0.5 }, 'right')
    )
    drawer.setPhase('retracted', { animate: false })
    boundsCalls = []
    const hiddenOpen = drawer.setPhase('home')
    expect(hiddenOpen.preparingOpenSeq).toBeUndefined()
    expect(hiddenOpen.phase).toBe('home')
    expect(boundsCalls).toEqual([{ x: 0, y: 0, w: 960, h: 1032 }])

    drawer.dispose()
    vi.useRealTimers()
  })

  it('keeps AgentHomeShell thin-handle fixed-size and hides handle/panels while preparingOpenSeq is set', async () => {
    const shellModPath = '../packages/builtin-plugins/src/plugin-agent/AgentHomeShell'
    const i18nModPath = '../packages/builtin-plugins/src/i18n'
    const { AgentHomeShell } = (await import(shellModPath)) as {
      AgentHomeShell: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const baseDeckState = {
      active: false,
      displayId: 'primary',
      phase: 'home',
      pagerSide: 'right',
      hasHome: false,
      peekWidthDip: 48,
      pages: [],
      activeIndex: -1,
      activeHwnd: null,
      parkedWindows: [],
    }
    const noopRpc = {
      invoke: async <T = unknown>() => null as T,
      on: () => () => undefined,
    }

    const idleHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentHomeShell, {
          rpc: noopRpc,
          displayId: 'primary',
          deckState: baseDeckState,
          overlayDrawerState: {
            active: true,
            displayId: 'primary',
            phase: 'retracted',
            pagerSide: 'right',
            retractedEdgeMode: 'thin-handle',
            peekWidthDip: 48,
            drawerWidthRatio: 0.45,
            animating: false,
            workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
          },
          onSwitchToDeck: () => undefined,
          onFocusHome: () => undefined,
        })
      )
    )
    const handleBtnMatch = idleHtml.match(/<button[^>]*data-overlay-drawer-handle="true"[^>]*>/)
    expect(handleBtnMatch).not.toBeNull()
    const handleBtnTag = handleBtnMatch![0]
    expect(handleBtnTag).not.toContain('inset-0')
    expect(handleBtnTag).not.toContain('w-full')
    expect(handleBtnTag).not.toContain('h-full')
    expect(handleBtnTag).toContain('width:6px')
    expect(handleBtnTag).toContain('height:120px')
    expect(handleBtnTag).toContain('max-width:100%')
    expect(handleBtnTag).toContain('max-height:100%')
    expect(handleBtnTag).toContain('top:50%')

    const preparingHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentHomeShell, {
          rpc: noopRpc,
          displayId: 'primary',
          deckState: baseDeckState,
          overlayDrawerState: {
            active: true,
            displayId: 'primary',
            phase: 'retracted',
            pagerSide: 'right',
            retractedEdgeMode: 'thin-handle',
            peekWidthDip: 48,
            drawerWidthRatio: 0.45,
            animating: false,
            workAreaDip: { x: 0, y: 0, w: 1920, h: 1032 },
            preparingOpenSeq: 1,
          },
          onSwitchToDeck: () => undefined,
          onFocusHome: () => undefined,
        })
      )
    )
    expect(preparingHtml).not.toContain('data-overlay-drawer-handle="true"')
    const hiddenCount = (preparingHtml.match(/visibility:hidden/g) ?? []).length
    expect(hiddenCount).toBeGreaterThanOrEqual(2)
  })

  it('replaces bottom Windows taskbar with unified bottom Dock, Bottom AppBar, stable window list, and tray overflow', async () => {
    const { computeBottomAppBarRectPx } = await import(
      '../packages/host-kernel/src/services/os-bridge-helpers'
    )
    expect(computeOverlayBottomAppBarHeightDip(48)).toBe(60)
    expect(computeOverlayBottomAppBarHeightDip(44)).toBe(55)
    expect(
      computeBottomAppBarRectPx({ x: -1920, y: 0, w: 1920, h: 1080 }, 1.25, 60)
    ).toEqual({
      leftPx: -2400,
      topPx: 1275,
      rightPx: 0,
      bottomPx: 1350,
      heightPx: 75,
      rectPx: { x: -2400, y: 1275, w: 2400, h: 75 },
      dipBounds: { x: -1920, y: 1020, w: 1920, h: 60 },
    })

    const initialWins = buildStableOverlayDockWindows(
      [
        { hwnd: '10', title: 'Chrome', processName: 'chrome.exe', isForeground: false, isMinimized: false, isSuperagent: false },
        { hwnd: '99', title: 'SA', processName: 'superagent.exe', isForeground: true, isMinimized: false, isSuperagent: true },
        { hwnd: '20', title: 'VS Code', processName: 'Code.exe', isForeground: true, isMinimized: false, isSuperagent: false },
        { hwnd: '20', title: 'Duplicate', processName: 'Code.exe', isForeground: false, isMinimized: false, isSuperagent: false },
      ],
      []
    )
    expect(initialWins.nextOrder).toEqual(['10', '20'])

    const reordered = buildStableOverlayDockWindows(
      [
        { hwnd: '20', title: 'VS Code', processName: 'Code.exe', isForeground: false, isMinimized: true, isSuperagent: false },
        { hwnd: '30', title: 'Terminal', processName: 'wt.exe', isForeground: true, isMinimized: false, isSuperagent: false },
        { hwnd: '10', title: 'Chrome', processName: 'chrome.exe', isForeground: false, isMinimized: false, isSuperagent: false },
      ],
      initialWins.nextOrder
    )
    expect(reordered.nextOrder).toEqual(['10', '20', '30'])
    expect(reordered.items[1]?.isMinimized).toBe(true)
    expect(reordered.items[2]?.isForeground).toBe(true)

    const transport = new MockNativeTransport()
    await transport.connect()
    const { osBridge } = await setupHost({ transport })
    const reg = osBridge.registerBottomAppBar({ x: 0, y: 0, w: 1920, h: 1080 }, 1, 60, {
      displayId: 'primary',
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
    })
    expect(reg.ok).toBe(true)
    expect(reg.dipBounds).toEqual({ x: 0, y: 1020, w: 1920, h: 60 })
    expect(transport.fired).toContainEqual(
      expect.objectContaining({
        method: 'appbar.register',
        params: { displayId: 'primary', edge: 'bottom', left: 0, top: 1020, right: 1920, bottom: 1080 },
      })
    )
    expect(osBridge.getActiveWindowsMutations().appBarRegistered).toBe(true)
    expect(osBridge.unregisterAllTopAppBars()).toBe(true)
    expect(osBridge.getActiveWindowsMutations().appBarRegistered).toBe(false)

    // Dock anchors to full screen boundsDip (not workAreaDip) when replacing bottom taskbar
    let lastBounds: { x: number; y: number; w: number; h: number } | null = null
    const dock = new OverlayDockManager({
      createWindow: (b) => {
        lastBounds = b
        return {
          isDestroyed: () => false,
          setBounds: (nb) => {
            lastBounds = { x: nb.x, y: nb.y, w: nb.width, h: nb.height }
          },
          show: () => undefined,
          showInactive: () => undefined,
          hide: () => undefined,
          destroy: () => undefined,
        }
      },
      getWorkAreaDip: () => ({ x: 0, y: 0, w: 1920, h: 1020 }),
      getDisplayBoundsDip: () => ({ x: 0, y: 0, w: 1920, h: 1080 }),
      shouldAnchorToScreenBottom: () => true,
      getDisplayBoundsPx: () => ({ x: 0, y: 0, w: 1920, h: 1080 }),
      getPrimaryDisplayId: () => 'primary',
      isDisplayCoveredByFullscreen: () => false,
      emitState: () => undefined,
    })
    dock.activate(DEFAULT_SMART_OVERLAY_CONFIG, 'primary')
    expect(lastBounds).not.toBeNull()
    expect(lastBounds!.y + lastBounds!.h).toBe(1080)
    expect(lastBounds!.h).toBe(60)
    dock.dispose()

    // Coordinator keeps taskbar/TrayProxy and manages Bottom AppBar on enter/exit
    const coordCalls: string[] = []
    const coord = new SmartOverlayModeCoordinator({
      getSmartOverlayConfig: () => DEFAULT_SMART_OVERLAY_CONFIG,
      getRestoredShellConfig: async () => ({
        taskbarMode: 'immersive',
        trayBackend: 'proxy',
        osdTakeover: false,
      }),
      setSmartOverlayModeFlag: (a) => coordCalls.push(`flag:${a}`),
      closeTransientSurfaces: () => undefined,
      stopShellPollingAndDestroyTopbars: () => coordCalls.push('stopTopbars'),
      restoreTaskbarAndDisableProxyOsd: () => coordCalls.push('restoreTaskbar'),
      disableOsdTakeoverOnly: () => {
        coordCalls.push('disableOsdOnly')
      },
      applyOverlayTaskbarAndAppBar: () => {
        coordCalls.push('applyOverlayTaskbarAndAppBar')
      },
      unregisterAllAppBars: () => {
        coordCalls.push('unregisterAllAppBars')
      },
      detachAllDesktopTier2Views: () => 0,
      destroyDesktopWindows: () => undefined,
      setEdgeDockSuppressIdlePeek: () => undefined,
      reconcileEdgeDock: () => undefined,
      activateDrawer: () => undefined,
      deactivateDrawer: () => undefined,
      activateDock: () => undefined,
      deactivateDock: () => undefined,
      suspendDockForPanic: () => undefined,
      applyHookProfile: () => undefined,
      restoreNormalShell: () => undefined,
      restoreNormalHooksAndHotkeys: () => undefined,
      refreshTrayMenu: () => undefined,
      broadcastModeChanged: () => undefined,
    })
    await coord.enterSmartOverlayBeforeWm()
    await coord.enterSmartOverlayAfterWm()
    expect(coordCalls).toContain('disableOsdOnly')
    expect(coordCalls).not.toContain('restoreTaskbar')
    expect(coordCalls).toContain('applyOverlayTaskbarAndAppBar')
    coordCalls.length = 0
    await coord.exitSmartOverlayBeforeWm()
    expect(coordCalls).toContain('unregisterAllAppBars')

    // SSR check for unified bottom taskbar Dock view
    const dockModPath = '../packages/client-shell/src/compositor/overlay-dock-app'
    const i18nModPath = '../packages/builtin-plugins/src/i18n'
    const { OverlayDockView } = (await import(dockModPath)) as {
      OverlayDockView: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const dockHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(OverlayDockView, {
          dockState: {
            visible: true,
            expanded: true,
            pinnedOpen: true,
            displayId: 'primary',
            position: 'bottom-center',
            autoHide: 'always-visible',
            size: 48,
            suppressedByFullscreen: false,
            pluginsPopoverOpen: false,
            widgetCount: 0,
            openWidgetCount: 0,
            edgeDockCount: 0,
            notificationUnreadCount: 0,
            notificationPersistentCount: 0,
          },
          agentStatus: { runningCount: 0, waitingApprovalCount: 0, activeRuns: [] },
          notificationUnreadCount: 0,
          notificationPersistentCount: 0,
          notificationHighestLevel: 'info',
          plugins: [],
          windows: reordered.items,
          showExplorerButton: true,
          explorerOpen: false,
          onToggleChat: () => undefined,
          onToggleRouterViewer: () => undefined,
          onOpenSearch: () => undefined,
          onTogglePluginsPopover: () => undefined,
          onOpenEdgeDock: () => undefined,
          onOpenHealth: () => undefined,
          onImportDeskp: () => undefined,
          onToggleNotifications: () => undefined,
          onOpenSettings: () => undefined,
          onToggleExplorer: () => undefined,
          onActivateWindow: () => undefined,
          onToggleTrayOverflow: () => undefined,
          onQuit: () => undefined,
        })
      )
    )
    expect(dockHtml).toContain('data-overlay-dock-btn="files"')
    expect(dockHtml).toContain('data-overlay-dock-windows="true"')
    expect(dockHtml).toContain('data-overlay-dock-window-hwnd="10"')
    expect(dockHtml).toContain('data-overlay-dock-window-hwnd="30"')
    expect(dockHtml).toContain('data-overlay-dock-minimized-hwnd="20"')
    expect(dockHtml).toContain('Terminal')
    expect(dockHtml).toContain('data-overlay-dock-tray-overflow="true"')
    expect(dockHtml).toContain('data-overlay-dock-btn="quit"')
    expect(dockHtml).not.toContain('max-w-[94vw]')
    expect(dockHtml).not.toContain('max-w-[92vw]')
    expect(dockHtml).toContain('max-w-full')
  })

  it('prevents OverlayDock vw shrink loop via measureOverlayDockCapsuleSize, filters ignored windows, and emits os:windows-changed on mirror.delta', async () => {
    const dockModPath = '../packages/client-shell/src/compositor/overlay-dock-app'
    const { measureOverlayDockCapsuleSize } = (await import(dockModPath)) as {
      measureOverlayDockCapsuleSize: (
        cap: {
          offsetWidth: number
          offsetHeight: number
          scrollWidth: number
          scrollHeight: number
          children?: Array<{
            offsetWidth: number
            offsetHeight: number
            scrollWidth: number
            scrollHeight: number
          }>
        },
        isVertical: boolean,
        getStyle?: (el: unknown) => Record<string, string>
      ) => { w: number; h: number }
    }

    const styles = new Map<unknown, Record<string, string>>()
    const children = [
      { offsetWidth: 420, offsetHeight: 36, scrollWidth: 420, scrollHeight: 36 },
      { offsetWidth: 1, offsetHeight: 20, scrollWidth: 1, scrollHeight: 20 },
      { offsetWidth: 160, offsetHeight: 36, scrollWidth: 430, scrollHeight: 36 },
      { offsetWidth: 1, offsetHeight: 20, scrollWidth: 1, scrollHeight: 20 },
      { offsetWidth: 36, offsetHeight: 36, scrollWidth: 36, scrollHeight: 36 },
    ]
    const crampedCap = { offsetWidth: 200, offsetHeight: 48, scrollWidth: 200, scrollHeight: 48, children }
    styles.set(crampedCap, {
      columnGap: '8px',
      paddingLeft: '10px',
      paddingRight: '10px',
      borderLeftWidth: '1px',
      borderRightWidth: '1px',
    })
    const measuredCramped = measureOverlayDockCapsuleSize(crampedCap, false, (el) => styles.get(el) ?? {})
    // Sum = 22 (pad+border) + (420 + 1 + 430 + 1 + 36) + 4*8 = 942
    expect(measuredCramped.w).toBe(942)
    expect(measuredCramped.h).toBe(48)

    const expandedCap = { offsetWidth: 942, offsetHeight: 48, scrollWidth: 942, scrollHeight: 48, children }
    styles.set(expandedCap, styles.get(crampedCap)!)
    const measuredExpanded = measureOverlayDockCapsuleSize(expandedCap, false, (el) => styles.get(el) ?? {})
    expect(measuredExpanded).toEqual(measuredCramped)

    const filtered = buildStableOverlayDockWindows(
      [
        { hwnd: '1', title: 'Chrome', windowRole: 'managed', isForeground: true, isMinimized: false, isSuperagent: false },
        { hwnd: '2', title: 'Shell Helper', windowRole: 'ignored', isForeground: false, isMinimized: false, isSuperagent: false },
        { hwnd: '3', title: 'Self', windowRole: 'managed', isForeground: false, isMinimized: false, isSuperagent: true },
      ],
      []
    )
    expect(filtered.nextOrder).toEqual(['1'])

    const transport = new MockNativeTransport()
    await transport.connect()
    const { ctx } = await setupHost({ transport })
    let winChangedCount = 0
    ctx.on('os:windows-changed', () => {
      winChangedCount += 1
    })
    transport.emitMockEvent('mirror.delta', {
      snapshotEpoch: 2,
      windowsSnapshot: [
        {
          hwnd: '101',
          title: 'Notepad',
          processName: 'notepad.exe',
          bounds: { x: 0, y: 0, w: 800, h: 600 },
          isForeground: true,
          isMinimized: false,
          isMaximized: false,
          isSuperagent: false,
        },
      ],
    })
    expect(winChangedCount).toBe(1)
    transport.emitMockEvent('mirror.delta', {
      snapshotEpoch: 3,
      foregroundHwnd: '101',
    })
    expect(winChangedCount).toBe(2)
  })

  it('enables Win key Launchpad in smart-overlay and hides Dock on maximized windows with edge reveal', () => {
    vi.useFakeTimers()

    // 1. Patch schema preserves hideOnMaximized without backfilling sibling defaults
    expect(SmartOverlayConfigPatchSchema.parse({ dock: { hideOnMaximized: false } })).toEqual({
      dock: { hideOnMaximized: false },
    })

    // 2. Solo Win key / Start Menu takeover enabled for Launchpad
    expect(buildSmartOverlayHookProfile(DEFAULT_SMART_OVERLAY_CONFIG, false)).toMatchObject({
      winTapEnabled: true,
      startMenuTakeover: true,
      altTabEnabled: false,
      winDEnabled: false,
      winSEnabled: true,
    })
    expect(
      buildSmartOverlayTrayMenuSpec({
        currentMode: 'smart-overlay',
        hasAnyDeckDisplay: false,
        explorerEnabled: true,
        switcherAvailable: true,
      }).showLaunchpad
    ).toBe(true)

    // 3. hasMaximizedWindowOnDisplay matching & exclusions
    const boundsPx = { x: 0, y: 0, w: 1920, h: 1080 }
    expect(
      hasMaximizedWindowOnDisplay(
        [
          { hwnd: '1', displayId: 'primary', isMaximized: true, isMinimized: true },
          { hwnd: '2', displayId: 'primary', isMaximized: true, isSuperagent: true },
          { hwnd: '3', displayId: 'primary', isMaximized: true, windowRole: 'ignored' },
          { hwnd: '4', displayId: 'secondary', isMaximized: true },
          { hwnd: '5', displayId: 'primary', isMaximized: false },
        ],
        'primary',
        boundsPx
      )
    ).toBe(false)
    expect(
      hasMaximizedWindowOnDisplay(
        [{ hwnd: '6', bounds: { x: 0, y: 0, w: 1920, h: 1080 }, isMaximized: true }],
        'primary',
        boundsPx
      )
    ).toBe(true)
    expect(
      hasMaximizedWindowOnDisplay(
        [{ hwnd: '7', bounds: { x: 1920, y: 0, w: 1920, h: 1080 }, isMaximized: true }],
        'primary',
        boundsPx
      )
    ).toBe(false)

    // 4. isCursorInDockRevealZone covers 4 edges, corner exclusion, and extendedBottomEdgeDip
    const dispDip = { x: 0, y: 0, w: 1920, h: 1080 }
    expect(
      isCursorInDockRevealZone({ x: 960, y: 1079 }, dispDip, 'bottom-center', {
        excludeBottomRightCornerDip: 384,
      })
    ).toBe(true)
    expect(
      isCursorInDockRevealZone({ x: 1800, y: 1079 }, dispDip, 'bottom-center', {
        excludeBottomRightCornerDip: 384,
      })
    ).toBe(false)
    expect(isCursorInDockRevealZone({ x: 960, y: 1 }, dispDip, 'top-center')).toBe(true)
    expect(isCursorInDockRevealZone({ x: 1, y: 540 }, dispDip, 'left-center')).toBe(true)
    expect(isCursorInDockRevealZone({ x: 1919, y: 540 }, dispDip, 'right-center')).toBe(true)
    expect(
      isCursorInDockRevealZone({ x: 960, y: 1070 }, { x: 0, y: 0, w: 1920, h: 1032 }, 'bottom-center', {
        extendedBottomEdgeDip: 1080,
      })
    ).toBe(true)

    // 5. OverlayDockManager full maximized lifecycle
    let maximized = true
    let cursor = { x: 960, y: 500 }
    let modalOpen = false
    let policyChanges = 0
    let hiddenCalls = 0
    let showInactiveCalls = 0
    let lastBounds = { x: 0, y: 0, w: 0, h: 0 }

    const dock = new OverlayDockManager({
      createWindow: (b) => {
        lastBounds = b
        return {
          isDestroyed: () => false,
          setBounds: (nb) => {
            lastBounds = { x: nb.x, y: nb.y, w: nb.width, h: nb.height }
          },
          show: () => undefined,
          showInactive: () => {
            showInactiveCalls += 1
          },
          hide: () => {
            hiddenCalls += 1
          },
          destroy: () => undefined,
        }
      },
      getWorkAreaDip: () => dispDip,
      getDisplayBoundsDip: () => dispDip,
      shouldAnchorToScreenBottom: () => true,
      onBottomAppBarPolicyChanged: () => {
        policyChanges += 1
      },
      getDisplayBoundsPx: () => boundsPx,
      getPrimaryDisplayId: () => 'primary',
      getCursorPoint: () => cursor,
      isDisplayCoveredByFullscreen: () => false,
      isDisplayCoveredByMaximized: () => maximized,
      getExcludeBottomRightCornerDip: () => 384,
      hasActiveModalOverlay: () => modalOpen,
      emitState: () => undefined,
      cursorPollMs: 50,
    })

    dock.activate(DEFAULT_SMART_OVERLAY_CONFIG, 'primary')
    // Passive unread notifications must NOT keep Dock visible over maximized windows
    dock.setCounts({ notificationUnreadCount: 3 })
    expect(dock.getState().suppressedByMaximized).toBe(true)
    expect(dock.getState().visible).toBe(false)
    expect(hiddenCalls).toBeGreaterThan(0)

    // Bottom-right TrayPopup corner must NOT reveal Dock
    cursor = { x: 1800, y: 1079 }
    vi.advanceTimersByTime(300)
    expect(dock.getState().visible).toBe(false)

    // Active modal overlay suppresses edge reveal
    modalOpen = true
    cursor = { x: 960, y: 1079 }
    vi.advanceTimersByTime(300)
    expect(dock.getState().visible).toBe(false)
    modalOpen = false

    // Hovering bottom-center edge reveals full Dock after hover delay
    const showBefore = showInactiveCalls
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HOVER_DELAY_MS + 20)
    expect(dock.getState().visible).toBe(true)
    expect(dock.getState().expanded).toBe(true)
    expect(showInactiveCalls).toBeGreaterThan(showBefore)
    expect(lastBounds.h).toBeGreaterThan(20)

    // Voice capture pauses re-hide even after cursor leaves
    cursor = { x: 960, y: 500 }
    dock.setVoiceActive(true)
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HIDE_DELAY_MS + 100)
    expect(dock.getState().visible).toBe(true)
    dock.setVoiceActive(false)
    vi.advanceTimersByTime(OVERLAY_DOCK_HIDE_DELAY_MS + 30)
    expect(dock.getState().visible).toBe(false)

    // Reveal again, open PluginsPopover, confirm it stays visible until closed
    cursor = { x: 960, y: 1079 }
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HOVER_DELAY_MS + 20)
    expect(dock.getState().visible).toBe(true)
    cursor = { x: 960, y: 500 }
    dock.setPluginsPopoverOpen(true)
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HIDE_DELAY_MS + 100)
    expect(dock.getState().visible).toBe(true)
    dock.setPluginsPopoverOpen(false)
    expect(dock.getState().visible).toBe(false)

    // Unmaximizing restores permanently visible Dock
    maximized = false
    expect(dock.syncMaximizedSuppression()).toBe(false)
    expect(dock.getState().suppressedByMaximized).toBe(false)
    expect(dock.getState().visible).toBe(true)

    // Toggling hideOnMaximized: false keeps Dock visible even when maximized & fires Bottom AppBar policy callback
    maximized = true
    expect(dock.syncMaximizedSuppression()).toBe(true)
    expect(dock.getState().visible).toBe(false)
    const cfgDisabled = normalizeSmartOverlayConfig({ dock: { hideOnMaximized: false } })
    dock.setConfig(cfgDisabled)
    expect(policyChanges).toBe(1)
    expect(dock.getState().suppressedByMaximized).toBe(false)
    expect(dock.getState().visible).toBe(true)

    dock.dispose()
  })

  it('preserves active Dock window selection when tray popup or shell window takes focus and pauses maximized re-hide while tray popup is open', () => {
    vi.useFakeTimers()

    const baseWindows = [
      { hwnd: '1', title: 'Chrome', windowRole: 'managed', isForeground: true, isMinimized: false, isSuperagent: false },
      { hwnd: '2', title: 'VS Code', windowRole: 'managed', isForeground: false, isMinimized: false, isSuperagent: false },
      { hwnd: '3', title: 'MinApp', windowRole: 'managed', isForeground: false, isMinimized: true, isSuperagent: false },
    ]

    // 1. Explicit external foreground window becomes activeHwnd
    const r1 = buildStableOverlayDockWindows(baseWindows, [], {
      foregroundHwnd: '2',
      fallbackActiveHwnd: '1',
      preserveActiveWhenForegroundMissing: false,
    })
    expect(r1.activeHwnd).toBe('2')
    expect(r1.items.find((w) => w.hwnd === '2')?.isForeground).toBe(true)
    expect(r1.items.find((w) => w.hwnd === '1')?.isForeground).toBe(false)

    // 2. Shell/tray-popup takes focus (foreground hwnd not in external list) -> preserve fallbackActiveHwnd
    const r2 = buildStableOverlayDockWindows(baseWindows, r1.nextOrder, {
      foregroundHwnd: '99999',
      fallbackActiveHwnd: '1',
      preserveActiveWhenForegroundMissing: true,
    })
    expect(r2.activeHwnd).toBe('1')
    expect(r2.items.find((w) => w.hwnd === '1')?.isForeground).toBe(true)
    expect(r2.items.find((w) => w.hwnd === '2')?.isForeground).toBe(false)

    // 3. Minimized fallback window is NOT falsely highlighted
    const r3 = buildStableOverlayDockWindows(baseWindows, r1.nextOrder, {
      foregroundHwnd: '99999',
      fallbackActiveHwnd: '3',
      preserveActiveWhenForegroundMissing: true,
    })
    expect(r3.activeHwnd).toBeNull()
    expect(r3.items.every((w) => !w.isForeground)).toBe(true)

    // 4. Non-shell missing foreground (e.g. desktop) clears highlight
    const r4 = buildStableOverlayDockWindows(baseWindows, r1.nextOrder, {
      foregroundHwnd: '88888',
      fallbackActiveHwnd: '1',
      preserveActiveWhenForegroundMissing: false,
    })
    expect(r4.activeHwnd).toBeNull()
    expect(r4.items.every((w) => !w.isForeground)).toBe(true)

    // 5. OverlayDockManager respects isTrayPopupOpen without revealing a hidden Dock
    const dispDip = { x: 0, y: 0, w: 1920, h: 1080 }
    let cursor = { x: 960, y: 500 }
    let trayOpen = false
    const dock = new OverlayDockManager({
      createWindow: () => ({
        isDestroyed: () => false,
        setBounds: () => undefined,
        show: () => undefined,
        showInactive: () => undefined,
        hide: () => undefined,
        destroy: () => undefined,
      }),
      getWorkAreaDip: () => dispDip,
      getDisplayBoundsDip: () => dispDip,
      shouldAnchorToScreenBottom: () => true,
      getDisplayBoundsPx: () => dispDip,
      getPrimaryDisplayId: () => 'primary',
      getCursorPoint: () => cursor,
      isDisplayCoveredByFullscreen: () => false,
      isDisplayCoveredByMaximized: () => true,
      isTrayPopupOpen: () => trayOpen,
      emitState: () => undefined,
      cursorPollMs: 50,
    })

    dock.activate(DEFAULT_SMART_OVERLAY_CONFIG, 'primary')
    expect(dock.getState().visible).toBe(false)

    // Opening tray popup from corner while Dock is hidden must keep Dock hidden
    trayOpen = true
    dock.syncTransientPause()
    expect(dock.getState().visible).toBe(false)
    trayOpen = false
    dock.syncTransientPause()

    // Reveal Dock via bottom edge, then open tray popup and move cursor away -> stays revealed until closed
    cursor = { x: 960, y: 1079 }
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HOVER_DELAY_MS + 20)
    expect(dock.getState().visible).toBe(true)

    trayOpen = true
    dock.syncTransientPause()
    cursor = { x: 960, y: 500 }
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HIDE_DELAY_MS + 100)
    expect(dock.getState().visible).toBe(true)

    trayOpen = false
    dock.syncTransientPause()
    vi.advanceTimersByTime(OVERLAY_DOCK_HIDE_DELAY_MS + 30)
    expect(dock.getState().visible).toBe(false)

    dock.dispose()
  })

  it('reconciles notification builtin slot on smart-overlay cold start and self-heals presentSlot', async () => {
    const { ctx } = await setupHost()
    let shellReady = false
    ctx.hostDeps.isSmokeTest = false
    ctx.hostDeps.isDisplayShellReady = () => shellReady
    ctx.hostDeps.isTopbarVisibleOnDisplay = () => false
    if (!ctx.get('sandboxHost')) {
      ctx.provide('sandboxHost', {
        listPlugins: () => [],
        pushDockStateToTier2: () => undefined,
      } as never)
    }

    let showInactiveCalls = 0
    class FakeWin {
      readyHandlers: Array<() => void> = []
      destroyed = false
      webContents = { once: () => undefined, on: () => undefined, send: () => undefined, isDestroyed: () => false }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true }
      setMenu() {}
      setMenuBarVisibility() {}
      setMinimumSize() {}
      setAlwaysOnTop() {}
      setBounds() {}
      getBounds() { return { x: 0, y: 0, w: 360, h: 120 } }
      show() {}
      showInactive() { showInactiveCalls += 1 }
      hide() {}
      focus() {}
      blur() {}
      isFocused() { return false }
      setIgnoreMouseEvents() {}
      once(ev: string, cb: () => void) {
        if (ev === 'ready-to-show') this.readyHandlers.push(cb)
      }
      on() {}
      loadURL() {
        for (const cb of this.readyHandlers) cb()
        return Promise.resolve()
      }
    }

    const edgeDock = new EdgeDockManagerService(ctx, {
      BrowserWindow: FakeWin as unknown as typeof import('electron').BrowserWindow,
      shellPreloadPath: '/fake/preload.js',
    })

    // Simulate bootHostKernel ordering before shellBundles are created
    edgeDock.registerBuiltinSlot({
      slotId: NOTIFICATION_SLOT_ID,
      slotKind: 'builtin-notifications',
      config: {
        edge: 'top',
        width: 380,
        height: 160,
        peekWidth: 120,
        peekHeight: 28,
        peekLabel: '通知中心',
        order: -100,
        hoverDelayMs: 110,
        hideDelayMs: 280,
        pinnable: false,
      },
      idleVisibility: 'hidden',
      presentMode: 'hover',
      open: false,
    })
    edgeDock.setSuppressIdlePeek(true)
    expect(edgeDock.getState(NOTIFICATION_SLOT_ID)).toBeNull()

    // Shell becomes ready, coordinator.applyColdStart() triggers reconcileEdgeDock()
    shellReady = true
    const calls: string[] = []
    const coordinator = new SmartOverlayModeCoordinator({
      getSmartOverlayConfig: () => DEFAULT_SMART_OVERLAY_CONFIG,
      getRestoredShellConfig: async () => ({
        taskbarMode: 'immersive',
        trayBackend: 'proxy',
        osdTakeover: false,
      }),
      setSmartOverlayModeFlag: () => undefined,
      closeTransientSurfaces: () => undefined,
      stopShellPollingAndDestroyTopbars: () => undefined,
      restoreTaskbarAndDisableProxyOsd: () => undefined,
      detachAllDesktopTier2Views: () => 0,
      destroyDesktopWindows: () => undefined,
      setEdgeDockSuppressIdlePeek: (s) => {
        calls.push(`suppress:${s}`)
        edgeDock.setSuppressIdlePeek(s)
      },
      reconcileEdgeDock: () => {
        calls.push('reconcile')
        edgeDock.reconcile()
      },
      activateDrawer: () => undefined,
      deactivateDrawer: () => undefined,
      activateDock: () => undefined,
      deactivateDock: () => undefined,
      suspendDockForPanic: () => undefined,
      applyHookProfile: () => undefined,
      restoreNormalShell: () => undefined,
      restoreNormalHooksAndHotkeys: () => undefined,
      refreshTrayMenu: () => undefined,
      broadcastModeChanged: () => undefined,
    })
    coordinator.applyColdStart()
    expect(calls).toEqual(['suppress:true', 'reconcile'])
    expect(edgeDock.getState(NOTIFICATION_SLOT_ID)).toMatchObject({
      idleVisibility: 'hidden',
      phase: 'peek',
    })
    expect(
      edgeDock.presentSlot(NOTIFICATION_SLOT_ID, {
        presentMode: 'transient',
        idleVisibility: 'hidden',
        open: true,
        focus: false,
      })
    ).toBe(true)
    expect(edgeDock.getState(NOTIFICATION_SLOT_ID)?.phase).toBe('open')
    expect(showInactiveCalls).toBeGreaterThan(0)
    edgeDock.dispose()

    // Self-heal path: presentSlot reconciles automatically when builtin slot exists before entries
    const { ctx: ctx2 } = await setupHost()
    ctx2.hostDeps.isSmokeTest = false
    ctx2.hostDeps.isDisplayShellReady = () => shellReady
    ctx2.hostDeps.isTopbarVisibleOnDisplay = () => false
    if (!ctx2.get('sandboxHost')) {
      ctx2.provide('sandboxHost', {
        listPlugins: () => [],
        pushDockStateToTier2: () => undefined,
      } as never)
    }
    const edgeDock2 = new EdgeDockManagerService(ctx2, {
      BrowserWindow: FakeWin as unknown as typeof import('electron').BrowserWindow,
      shellPreloadPath: '/fake/preload.js',
    })
    shellReady = false
    edgeDock2.registerBuiltinSlot({
      slotId: NOTIFICATION_SLOT_ID,
      slotKind: 'builtin-notifications',
      config: {
        edge: 'top',
        width: 380,
        height: 160,
        peekWidth: 120,
        peekHeight: 28,
        peekLabel: '通知中心',
        order: -100,
        hoverDelayMs: 110,
        hideDelayMs: 280,
        pinnable: false,
      },
      idleVisibility: 'hidden',
      presentMode: 'hover',
      open: false,
    })
    edgeDock2.setSuppressIdlePeek(true)
    shellReady = true
    expect(edgeDock2.getState(NOTIFICATION_SLOT_ID)).toBeNull()
    expect(
      edgeDock2.presentSlot(NOTIFICATION_SLOT_ID, {
        presentMode: 'transient',
        idleVisibility: 'hidden',
        open: true,
        focus: false,
      })
    ).toBe(true)
    expect(edgeDock2.getState(NOTIFICATION_SLOT_ID)?.phase).toBe('open')
    edgeDock2.dispose()
  })

  it('hides OverlayDock when chat drawer opens, reveals on bottom edge, and dismisses reveal over maximized window', () => {
    vi.useFakeTimers()
    const dispDip = { x: 0, y: 0, w: 1920, h: 1080 }
    let cursor = { x: 960, y: 500 }
    let maximized = false
    let drawerOpen = false
    const dock = new OverlayDockManager({
      createWindow: () => ({
        isDestroyed: () => false,
        setBounds: () => undefined,
        show: () => undefined,
        showInactive: () => undefined,
        hide: () => undefined,
        destroy: () => undefined,
      }),
      getWorkAreaDip: () => dispDip,
      getDisplayBoundsDip: () => dispDip,
      shouldAnchorToScreenBottom: () => true,
      getDisplayBoundsPx: () => dispDip,
      getPrimaryDisplayId: () => 'primary',
      getCursorPoint: () => cursor,
      isDisplayCoveredByFullscreen: () => false,
      isDisplayCoveredByMaximized: () => maximized,
      isOverlayDrawerOpenOnDisplay: () => drawerOpen,
      emitState: () => undefined,
      cursorPollMs: 50,
    })

    dock.activate(DEFAULT_SMART_OVERLAY_CONFIG, 'primary')
    expect(dock.getState().visible).toBe(true)

    // Entering chat hides Dock even when no external window is maximized
    drawerOpen = true
    expect(dock.syncMaximizedSuppression()).toBe(true)
    expect(dock.getState().visible).toBe(false)
    expect(dock.getState().suppressedByMaximized).toBe(true)

    // Moving cursor to bottom edge reveals Dock
    cursor = { x: 960, y: 1079 }
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HOVER_DELAY_MS + 20)
    expect(dock.getState().visible).toBe(true)
    expect(dock.getState().expanded).toBe(true)

    // Moving cursor back into chat re-hides Dock
    cursor = { x: 960, y: 500 }
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HIDE_DELAY_MS + 30)
    expect(dock.getState().visible).toBe(false)

    // Retracting chat restores Dock
    drawerOpen = false
    expect(dock.syncMaximizedSuppression()).toBe(false)
    expect(dock.getState().visible).toBe(true)

    // Clicking chat button from a Dock revealed over an already-maximized window immediately dismisses reveal
    maximized = true
    expect(dock.syncMaximizedSuppression()).toBe(true)
    cursor = { x: 960, y: 1079 }
    vi.advanceTimersByTime(60 + OVERLAY_DOCK_HOVER_DELAY_MS + 20)
    expect(dock.getState().visible).toBe(true)

    drawerOpen = true
    dock.syncMaximizedSuppression()
    dock.dismissMaximizedReveal()
    expect(dock.getState().visible).toBe(false)

    dock.dispose()
  })
})
