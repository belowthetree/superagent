import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  EDGE_DOCK_SLOT_GAP,
  computeTopEdgeDockLayout,
  matchWindowRule,
  normalizeEdgeDockConfig,
  normalizeWindowRules,
  type DisplayMetrics,
  type ExternalEdgeDrawerIndicator,
} from '@superagent/shared'
import {
  EXTERNAL_DRAWER_TUG_COOLDOWN_MS,
  EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS,
  EdgeDockManagerService,
  ExternalEdgeDrawerController,
  IpcGatewayService,
  MockNativeTransport,
  OSBridgeService,
  SandboxHostService,
  type ExternalEdgeDrawerDisplayLike,
  type ExternalEdgeDrawerTopbarLike,
  type HostRuntimeDeps,
  type TopmostExternalWindowInfo,
} from '@superagent/host-kernel'

const tempDirs: string[] = []

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

const PRIMARY_150: ExternalEdgeDrawerDisplayLike = {
  id: 'primary',
  boundsDip: { x: 0, y: 0, w: 2560, h: 1440 },
  boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
  workAreaPx: { x: 0, y: 60, w: 3840, h: 2100 },
  scaleFactor: 1.5,
}

const UPPER_STACKED: ExternalEdgeDrawerDisplayLike = {
  id: 'upper',
  boundsDip: { x: 0, y: -1080, w: 1707, h: 1080 },
  boundsPx: { x: 0, y: -1620, w: 2560, h: 1620 },
  workAreaPx: { x: 0, y: -1560, w: 2560, h: 1560 },
  scaleFactor: 1.5,
}

function makeTopbar(overrides: Partial<ExternalEdgeDrawerTopbarLike> = {}): ExternalEdgeDrawerTopbarLike {
  return {
    displayId: 'primary',
    hwnd: '67842',
    visible: true,
    suppressedByFullscreen: false,
    ...overrides,
  }
}

function makeQqWindow(overrides: Partial<TopmostExternalWindowInfo> = {}): TopmostExternalWindowInfo {
  return {
    hwnd: '68224',
    pid: 25484,
    processName: 'QQ.exe',
    windowClass: 'TXGuiFoundation',
    title: 'QQ',
    boundsPx: { x: 3237, y: -1782, w: 483, h: 1849 },
    zIndex: 0,
    isToolWindow: true,
    isAppWindow: false,
    isLayered: true,
    isNoActivate: false,
    ownerHwnd: '68222',
    ...overrides,
  }
}

async function createTempHostContext() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-ext-drawer-'))
  tempDirs.push(dir)
  const ctx = new Context()
  const primaryDisplay: DisplayMetrics = {
    id: 'primary',
    displayKey: 'PRIMARY',
    isPrimary: true,
    boundsDip: { x: 0, y: 0, w: 2560, h: 1440 },
    workAreaDip: { x: 0, y: 40, w: 2560, h: 1400 },
    boundsPx: { x: 0, y: 0, w: 3840, h: 2160 },
    workAreaPx: { x: 0, y: 60, w: 3840, h: 2100 },
    scaleFactor: 1.5,
  }
  ctx.provide('hostDeps', {
    userdataDir: path.join(dir, 'userdata'),
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'shared-runtime'),
    isSmokeTest: true,
    listDisplays: () => [primaryDisplay],
    isDisplayShellReady: () => true,
    isTopbarVisibleOnDisplay: () => true,
  } satisfies HostRuntimeDeps)
  const gateway = new IpcGatewayService(ctx)
  const osBridge = new OSBridgeService(ctx)
  return { ctx, gateway, osBridge, primaryDisplay }
}

describe('External edge drawer rules & window-rules overrides', () => {
  it('matches built-in QQ/TIM and DingTalk drawer rules and supports match-less overrides', () => {
    const qq = matchWindowRule({
      processName: 'QQ.exe',
      windowClass: 'TXGuiFoundation',
      title: 'QQ',
    })
    expect(qq?.id).toBe('builtin.qq-drawer')
    expect(qq?.edgeDrawer).toBe('auto')
    expect(qq?.edgeDrawerMode).toBe('below-topbar')
    expect(qq?.suppressHomeFocusSteal).toBeUndefined()

    const ding = matchWindowRule({
      processName: 'DingTalk.exe',
      windowClass: 'StandardFrame_DingTalk',
      title: '钉钉',
    })
    expect(ding?.id).toBe('builtin.dingtalk-drawer')
    expect(ding?.edgeDrawer).toBe('auto')
    expect(ding?.edgeDrawerMode).toBe('below-topbar')

    const overridden = normalizeWindowRules(undefined, [
      { id: 'builtin.qq-drawer', edgeDrawerMode: 'pass-through' },
      { id: 'builtin.dingtalk-drawer', enabled: false },
      {
        id: 'custom.top-drawer',
        match: { process: 'mybar' },
        edgeDrawer: 'top',
        edgeDrawerMode: 'below-topbar',
      },
      { id: 'custom.bad-drawer', match: { process: 'bad' }, edgeDrawer: 'bottom' },
    ])
    expect(
      matchWindowRule(
        { processName: 'QQ.exe', windowClass: 'TXGuiFoundation', title: 'QQ' },
        overridden
      )?.edgeDrawerMode
    ).toBe('pass-through')
    expect(matchWindowRule({ processName: 'DingTalk.exe' }, overridden)).toBeNull()
    expect(matchWindowRule({ processName: 'mybar.exe' }, overridden)?.edgeDrawer).toBe('top')
    expect(matchWindowRule({ processName: 'bad.exe' }, overridden)?.edgeDrawer).toBeUndefined()
  })
})

describe('ExternalEdgeDrawerController', () => {
  it('detects QQ 150% DPI retracted top drawer, places behind TopBar, and emits display-local DIP span', () => {
    let windows: TopmostExternalWindowInfo[] = [makeQqWindow()]
    const placeSpy = vi.fn(() => true)
    const fallbackSpy = vi.fn()
    const trackedSpy = vi.fn()
    const indicatorsSpy = vi.fn()
    const shellZ = new Map<string, number>([['67842', 2]])

    const controller = new ExternalEdgeDrawerController({
      isEnabled: () => true,
      getDisplays: () => [PRIMARY_150],
      getTopbars: () => [makeTopbar()],
      getWindowRules: () => normalizeWindowRules(),
      scanTopmostBand: () => ({ externalWindows: windows, shellZByHwnd: shellZ }),
      placeDrawerAfterTopbar: placeSpy,
      onRaiseTopbarFallback: fallbackSpy,
      onTrackedHwndsChanged: trackedSpy,
      onIndicatorsChanged: indicatorsSpy,
    })

    expect(controller.sync()).toBe(true)
    expect(placeSpy).toHaveBeenCalledTimes(1)
    expect(placeSpy).toHaveBeenCalledWith('68224', '67842')
    expect(fallbackSpy).not.toHaveBeenCalled()
    expect(Array.from(trackedSpy.mock.calls[0][0] as Set<string>)).toEqual(['68224'])
    expect(controller.getIndicators('primary')).toEqual([
      {
        hwnd: '68224',
        displayId: 'primary',
        title: 'QQ',
        processName: 'QQ.exe',
        edge: 'top',
        state: 'retracted',
        spanDip: { x: 2158, w: 322 },
      },
    ])

    // Expanding to workArea.y (60px) stays below TopBar
    placeSpy.mockClear()
    windows = [makeQqWindow({ boundsPx: { x: 3237, y: 60, w: 483, h: 1000 }, zIndex: 0 })]
    expect(controller.sync()).toBe(true)
    expect(placeSpy).toHaveBeenCalledWith('68224', '67842')
    expect(controller.getIndicators('primary')[0].state).toBe('expanded')

    // Expanding into TopBar area (y=0 < workArea.y - 4*1.5 = 54) is allowed above TopBar
    placeSpy.mockClear()
    windows = [makeQqWindow({ boundsPx: { x: 3237, y: 0, w: 483, h: 1000 }, zIndex: 0 })]
    controller.sync()
    expect(placeSpy).not.toHaveBeenCalled()
    expect(controller.getIndicators('primary')[0].state).toBe('expanded')

    // Dragging drawer to middle of screen untracks it and clears indicators
    windows = [makeQqWindow({ boundsPx: { x: 1600, y: 400, w: 483, h: 1000 }, zIndex: 0 })]
    expect(controller.sync()).toBe(true)
    expect(controller.getTrackedHwnds().size).toBe(0)
    expect(controller.getIndicators('primary')).toEqual([])
    expect(indicatorsSpy).toHaveBeenLastCalledWith({})
  })

  it('invokes UIPI fallback once per display when placeDrawerAfterTopbar returns false', () => {
    const placeSpy = vi.fn(() => false)
    const fallbackSpy = vi.fn()
    const controller = new ExternalEdgeDrawerController({
      isEnabled: () => true,
      getDisplays: () => [PRIMARY_150],
      getTopbars: () => [makeTopbar()],
      getWindowRules: () => normalizeWindowRules(),
      scanTopmostBand: () => ({
        externalWindows: [
          makeQqWindow({ hwnd: '1001', boundsPx: { x: 1000, y: -1000, w: 300, h: 1065 }, zIndex: 0 }),
          makeQqWindow({ hwnd: '1002', boundsPx: { x: 2000, y: -1000, w: 300, h: 1065 }, zIndex: 1 }),
        ],
        shellZByHwnd: new Map([['67842', 3]]),
      }),
      placeDrawerAfterTopbar: placeSpy,
      onRaiseTopbarFallback: fallbackSpy,
    })

    controller.sync()
    expect(placeSpy).toHaveBeenCalledTimes(2)
    expect(fallbackSpy).toHaveBeenCalledTimes(1)
    expect(fallbackSpy).toHaveBeenCalledWith('primary')
  })

  it('applies anti-tug-of-war cooldown after repeated steals and resumes after cooldown', () => {
    let nowMs = 10_000
    const placeSpy = vi.fn(() => true)
    const controller = new ExternalEdgeDrawerController({
      isEnabled: () => true,
      getDisplays: () => [PRIMARY_150],
      getTopbars: () => [makeTopbar()],
      getWindowRules: () => normalizeWindowRules(),
      scanTopmostBand: () => ({
        externalWindows: [makeQqWindow({ zIndex: 0 })],
        shellZByHwnd: new Map([['67842', 2]]),
      }),
      placeDrawerAfterTopbar: placeSpy,
      now: () => nowMs,
    })

    for (let i = 0; i < EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS; i++) {
      nowMs += 200
      controller.sync()
    }
    expect(placeSpy).toHaveBeenCalledTimes(EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS)

    // 5th attempt inside 2000ms triggers cooldown
    nowMs += 200
    controller.sync()
    expect(placeSpy).toHaveBeenCalledTimes(EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS)

    // Still inside cooldown
    nowMs += EXTERNAL_DRAWER_TUG_COOLDOWN_MS - 100
    controller.sync()
    expect(placeSpy).toHaveBeenCalledTimes(EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS)

    // After cooldown expires, placement resumes
    nowMs += 200
    controller.sync()
    expect(placeSpy).toHaveBeenCalledTimes(EXTERNAL_DRAWER_TUG_MAX_ATTEMPTS + 1)
  })

  it('respects pass-through mode, edgeDrawer: false, side drawers, stacked monitors, and disable cleanup', () => {
    const placeSpy = vi.fn(() => true)
    let enabled = true
    let rules = normalizeWindowRules(undefined, [
      { id: 'builtin.qq-drawer', edgeDrawerMode: 'pass-through' },
      { id: 'custom.disabled', match: { process: 'skipme' }, edgeDrawer: false },
    ])
    let windows: TopmostExternalWindowInfo[] = [
      // QQ in pass-through mode -> tracked with indicator, zero Z-order writes
      makeQqWindow({ hwnd: '10', zIndex: 0 }),
      // Explicitly disabled rule -> ignored (outer top edge of PRIMARY_150, outside UPPER_STACKED)
      makeQqWindow({
        hwnd: '11',
        processName: 'skipme.exe',
        windowClass: 'Other',
        boundsPx: { x: 2700, y: -1782, w: 483, h: 1849 },
        zIndex: 0,
      }),
      // Left-edge retracted drawer -> tracked, no TopBar indicator, no Z-order write
      makeQqWindow({
        hwnd: '12',
        processName: 'sideapp.exe',
        windowClass: 'SideClass',
        title: 'Side',
        boundsPx: { x: -400, y: 400, w: 420, h: 900 },
        zIndex: 0,
      }),
      // Window sitting on UPPER_STACKED peeking 10px into PRIMARY_150 -> NOT a retracted drawer!
      makeQqWindow({
        hwnd: '13',
        processName: 'upperwin.exe',
        windowClass: 'OtherTop',
        title: 'Upper',
        boundsPx: { x: 1000, y: -800, w: 600, h: 810 },
        zIndex: 0,
      }),
    ]

    const controller = new ExternalEdgeDrawerController({
      isEnabled: () => enabled,
      getDisplays: () => [PRIMARY_150, UPPER_STACKED],
      getTopbars: () => [makeTopbar()],
      getWindowRules: () => rules,
      scanTopmostBand: () => ({
        externalWindows: windows,
        shellZByHwnd: new Map([['67842', 5]]),
      }),
      placeDrawerAfterTopbar: placeSpy,
    })

    controller.sync()
    expect(placeSpy).not.toHaveBeenCalled()
    expect(controller.getTrackedHwnds()).toEqual(new Set(['10', '12']))
    expect(controller.getIndicators('primary').map((d) => d.hwnd)).toEqual(['10'])

    // Disabling controller clears all tracked HWNDs and indicators
    enabled = false
    windows = []
    rules = normalizeWindowRules()
    expect(controller.sync()).toBe(true)
    expect(controller.getTrackedHwnds().size).toBe(0)
    expect(controller.getIndicators()).toEqual([])
  })
})

describe('EdgeDock horizontal avoidance & EdgeDockManagerService.setExternalOccupiedSpans', () => {
  const displayDip = { x: 0, y: 0, w: 2560, h: 1440 }
  const items = [
    {
      pluginId: 'notif',
      displayId: 'primary',
      config: normalizeEdgeDockConfig({ name: 'Notifications', edgeDock: { edge: 'top', peekWidth: 120 } }),
    },
  ]

  it('keeps ear centered for non-overlapping far-right span and shifts cleanly when overlapped', () => {
    const base = computeTopEdgeDockLayout(displayDip, items, { hasTopbar: true })[0]
    const farRight = computeTopEdgeDockLayout(displayDip, items, {
      hasTopbar: true,
      externalOccupiedSpans: [{ x: 2158, w: 322 }],
    })[0]
    expect(farRight.peekWindowRectDip.x).toBe(base.peekWindowRectDip.x)

    const occupied = { x: 1200, w: 200 }
    const shifted = computeTopEdgeDockLayout(displayDip, items, {
      hasTopbar: true,
      externalOccupiedSpans: [occupied],
    })[0]
    const earStart = shifted.peekWindowRectDip.x
    const earEnd = earStart + shifted.peekWindowRectDip.w
    const disjointWithGap =
      earEnd <= occupied.x - EDGE_DOCK_SLOT_GAP ||
      earStart >= occupied.x + occupied.w + EDGE_DOCK_SLOT_GAP
    expect(disjointWithGap).toBe(true)
  })

  it('updates and deduplicates external occupied spans in EdgeDockManagerService', async () => {
    const { ctx } = await createTempHostContext()
    new SandboxHostService(ctx, {})
    const edgeDock = new EdgeDockManagerService(ctx)
    const broadcastSpy = vi.spyOn(ctx.gateway, 'broadcast')

    edgeDock.registerBuiltinSlot({
      slotId: 'builtin.notif',
      slotKind: 'builtin-notifications',
      idleVisibility: 'peek',
      config: normalizeEdgeDockConfig({ name: 'Notifications', edgeDock: { edge: 'top', peekWidth: 120 } }),
    })
    const initialX = edgeDock.getState('builtin.notif')!.layout.peekWindowRectDip.x

    broadcastSpy.mockClear()
    edgeDock.setExternalOccupiedSpans('primary', [{ x: 1200, w: 200 }])
    const shiftedX = edgeDock.getState('builtin.notif')!.layout.peekWindowRectDip.x
    expect(shiftedX).not.toBe(initialX)
    expect(broadcastSpy).toHaveBeenCalledTimes(1)

    // Identical spans are deduplicated without recomputing/broadcasting
    broadcastSpy.mockClear()
    edgeDock.setExternalOccupiedSpans('primary', [{ x: 1200.2, w: 199.8 }])
    expect(broadcastSpy).not.toHaveBeenCalled()

    await ctx.fiber.dispose()
  })
})

describe('OSBridgeService topmost band scanner, Z-order placement & floating classification', () => {
  it('reads topmost band snapshot from NativeReadMirror and dispatches placeExternalWindowAfter via transport', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-ext-drawer-mirror-'))
    tempDirs.push(dir)
    const transport = new MockNativeTransport()
    await transport.connect()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      nativeTransport: transport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    transport.emitMockEvent('mirror.delta', {
      snapshotEpoch: 10,
      topmostBandSnapshot: [
        {
          externalWindows: [
            {
              hwnd: '68224',
              pid: 25484,
              processName: 'QQ.exe',
              windowClass: 'TXGuiFoundation',
              title: 'QQ',
              boundsPx: { x: 3237, y: -1782, w: 483, h: 1849 },
              zIndex: 0,
              isToolWindow: true,
              isAppWindow: false,
              isLayered: true,
              isNoActivate: false,
              ownerHwnd: '68222',
            },
          ],
          shellZByHwnd: { '67842': 2 },
        },
      ],
    })

    const scan = osBridge.scanTopmostBand(new Set(['67842']))
    expect(scan.externalWindows.map((w) => w.hwnd)).toEqual(['68224'])
    expect(scan.externalWindows[0].boundsPx).toEqual({ x: 3237, y: -1782, w: 483, h: 1849 })
    expect(scan.externalWindows[0].isToolWindow).toBe(true)
    expect(scan.shellZByHwnd.get('67842')).toBe(2)

    expect(osBridge.placeExternalWindowAfter('68224', '67842')).toBe(true)
    const fired = transport.fired.filter((f) => f.method === 'wm.placeAfter')
    expect(fired.length).toBe(1)
    expect(fired[0].params).toEqual({ hwnd: '68224', insertAfterHwnd: '67842' })

    osBridge.setExternalEdgeDrawerHwnds(new Set(['90001']))
    expect(osBridge.isExternalEdgeDrawerHwnd('90001')).toBe(true)
    expect(osBridge.isExternalEdgeDrawerHwnd('90003')).toBe(false)

    await ctx.fiber.dispose()
  })
})

describe('StatusBarPlugin docked external drawer indicator SSR', () => {
  it('renders 2px indicator spans when externalDrawers is supplied and omits them when empty', async () => {
    const statusbarModPath: string =
      '../packages/builtin-plugins/src/plugin-statusbar/StatusBarPlugin'
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const [{ StatusBarPlugin }, { I18nProvider }] = await Promise.all([
      import(statusbarModPath) as Promise<{ StatusBarPlugin: React.FC<Record<string, unknown>> }>,
      import(i18nModPath) as Promise<{
        I18nProvider: React.FC<{ locale: 'zh-CN' | 'en-US'; children?: React.ReactNode }>
      }>,
    ])
    const noop = () => undefined
    const baseProps = {
      editMode: false,
      themePreset: 'flat-light',
      attachStatus: { supported: true, attached: true, mode: 'bottom-lock', message: 'ok' },
      activeLlm: null,
      brokenCount: 0,
      pluginCount: 3,
      onOpenLauncher: noop,
      onToggleEditMode: noop,
      onCycleTheme: noop,
      onToggleAttachDesktop: noop,
      onOpenHealth: noop,
      onRebootHost: noop,
    }

    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(StatusBarPlugin, { ...baseProps, externalDrawers: [] })
      )
    )
    expect(emptyHtml).not.toContain('data-external-drawer-hwnd')

    const drawers: ExternalEdgeDrawerIndicator[] = [
      {
        hwnd: '68224',
        displayId: 'primary',
        title: 'QQ',
        processName: 'QQ.exe',
        edge: 'top',
        state: 'retracted',
        spanDip: { x: 2158, w: 322 },
      },
    ]
    const withDrawerHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(StatusBarPlugin, { ...baseProps, externalDrawers: drawers })
      )
    )
    expect(withDrawerHtml).toContain('data-external-drawer-hwnd="68224"')
    expect(withDrawerHtml).toContain('data-external-drawer-state="retracted"')
    expect(withDrawerHtml).toContain('left:2158px')
    expect(withDrawerHtml).toContain('width:322px')
    expect(withDrawerHtml).toContain('var(--desk-accent)')
  })
})
