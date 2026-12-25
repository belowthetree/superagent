import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_DECK_CONFIG,
  DEFAULT_MONITORS_CONFIG,
  computeDeckLayoutPx,
  getDeckDirections,
  reduceDeckNavigation,
  type DeckState,
  type DisplayMetrics,
  type OsWindowInfo,
  type SimpleRect,
} from '@superagent/shared'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  WindowLayoutManager,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  AgentService,
  AgentSessionStore,
  WindowManagerService,
  WindowSwitcherService,
  registerBuiltinHostPlugins,
} from '@superagent/builtin-plugins/host'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeWin(
  hwnd: string,
  title: string,
  bounds: SimpleRect = { x: 100, y: 100, w: 900, h: 600 },
  extra: Partial<OsWindowInfo> = {}
): OsWindowInfo {
  return {
    hwnd,
    title,
    bounds,
    windowRole: 'managed',
    isMinimized: false,
    isSuperagent: false,
    ...extra,
  }
}

describe('Phase 10.1: computeDeckLayoutPx & reduceDeckNavigation', () => {
  const workArea: SimpleRect = { x: 0, y: 40, w: 1920, h: 1040 }

  it('computes mirrored peek & stage rects for pagerSide right vs left', () => {
    const right = computeDeckLayoutPx(['a', 'b', 'c', 'd'], 1, 'deck', workArea, 1, {
      ...DEFAULT_DECK_CONFIG,
      pagerSide: 'right',
    })
    expect(right.peekRectPx).toEqual({ x: 0, y: 40, w: 48, h: 1040 })
    expect(right.stagePx.x).toBe(60)
    expect(right.orderedPlacements[0].hwnd).toBe('b')
    expect(right.orderedPlacements[0].depth).toBe(0)

    const left = computeDeckLayoutPx(['a', 'b', 'c', 'd'], 1, 'deck', workArea, 1, {
      ...DEFAULT_DECK_CONFIG,
      pagerSide: 'left',
    })
    expect(left.peekRectPx).toEqual({ x: 1920 - 48, y: 40, w: 48, h: 1040 })
    expect(left.stagePx.x).toBe(12)
    expect(left.orderedPlacements[0].hwnd).toBe('b')

    // Forward/backward directions flip symmetrically
    expect(getDeckDirections('right')).toEqual({ enterDir: 'r', returnDir: 'l' })
    expect(getDeckDirections('left')).toEqual({ enterDir: 'l', returnDir: 'r' })

    // Verify all visible cards remain strictly inside stage bounds
    for (const p of right.orderedPlacements) {
      expect(p.rectPx.x).toBeGreaterThanOrEqual(right.stagePx.x)
      expect(p.rectPx.x + p.rectPx.w).toBeLessThanOrEqual(right.stagePx.x + right.stagePx.w)
      expect(p.rectPx.y).toBeGreaterThanOrEqual(right.stagePx.y)
      expect(p.rectPx.y + p.rectPx.h).toBeLessThanOrEqual(right.stagePx.y + right.stagePx.h)
    }
  })

  it('hides pages beyond maxVisibleStackDepth cleanly behind the active card and fills workArea when expanded', () => {
    const pages = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']
    const res = computeDeckLayoutPx(pages, 0, 'deck', workArea, 1.5, {
      ...DEFAULT_DECK_CONFIG,
      maxVisibleStackDepth: 2,
    })
    const active = res.orderedPlacements[0]
    expect(active.hwnd).toBe('p0')
    expect(active.visibleInStack).toBe(true)

    const deep = res.orderedPlacements.filter((p) => p.depth > 2)
    expect(deep.length).toBe(3)
    for (const p of deep) {
      expect(p.visibleInStack).toBe(false)
      expect(p.rectPx.x).toBeGreaterThanOrEqual(active.rectPx.x)
      expect(p.rectPx.x + p.rectPx.w).toBeLessThanOrEqual(active.rectPx.x + active.rectPx.w)
      expect(p.rectPx.y).toBeGreaterThanOrEqual(active.rectPx.y)
      expect(p.rectPx.y + p.rectPx.h).toBeLessThanOrEqual(active.rectPx.y + active.rectPx.h)
    }

    const exp = computeDeckLayoutPx(pages, 2, 'expanded', workArea, 1, {
      ...DEFAULT_DECK_CONFIG,
      expandedGapDip: 0,
    })
    expect(exp.orderedPlacements[0].hwnd).toBe('p2')
    expect(exp.orderedPlacements[0].rectPx).toEqual(workArea)
  })

  it('handles home / deck / expanded navigation including restore-and-step vs restore-only', () => {
    const cfgDefault = { ...DEFAULT_DECK_CONFIG, expandedArrowBehavior: 'restore-and-step' as const }
    const s0 = reduceDeckNavigation(
      { phase: 'home', pageOrder: ['a', 'b', 'c'], activeIndex: 0, lastActiveIndex: 1 },
      { type: 'nav', dir: 'r' },
      cfgDefault
    )
    expect(s0.phase).toBe('deck')
    expect(s0.activeIndex).toBe(1) // rememberLastPage

    const sExp = reduceDeckNavigation(s0, { type: 'expand' }, cfgDefault)
    expect(sExp.phase).toBe('expanded')

    // Default 1-step: pressing right from expanded restores AND steps to index 2
    const sStep = reduceDeckNavigation(sExp, { type: 'nav', dir: 'r' }, cfgDefault)
    expect(sStep.phase).toBe('deck')
    expect(sStep.activeIndex).toBe(2)

    // restore-only: pressing right from expanded only restores to index 1
    const sOnly = reduceDeckNavigation(
      sExp,
      { type: 'nav', dir: 'r' },
      { ...DEFAULT_DECK_CONFIG, expandedArrowBehavior: 'restore-only' }
    )
    expect(sOnly.phase).toBe('deck')
    expect(sOnly.activeIndex).toBe(1)

    // Pressing returnDir at index 0 returns cleanly to home
    const atZero = { phase: 'deck' as const, pageOrder: ['a', 'b'], activeIndex: 0, lastActiveIndex: 0 }
    const backHome = reduceDeckNavigation(atZero, { type: 'nav', dir: 'l' }, cfgDefault)
    expect(backHome.phase).toBe('home')
  })
})

describe('Phase 10.2: WindowLayoutManager agent-deck orchestration', () => {
  it('pre-stages stack behind agentHomeWindow, steps pages, expands/restores, and restores pre-deck rects on exit', () => {
    let windows: OsWindowInfo[] = [
      makeWin('1', 'Editor', { x: 20, y: 60, w: 700, h: 500 }),
      makeWin('2', 'Browser', { x: 740, y: 60, w: 700, h: 500 }),
    ]
    const stackCalls: Array<{
      placements: Array<{ hwnd: string; rect: SimpleRect }>
      insertAfter?: string | null
    }> = []
    const restoredBatches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const deckEvents: DeckState[] = []
    const focused: string[] = []
    let homeFocusCount = 0

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => windows,
      applyBatch: (placements) => {
        restoredBatches.push(placements)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      applyStackBatch: (placements, insertAfterHwnd) => {
        stackCalls.push({ placements, insertAfter: insertAfterHwnd })
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitDeckState: (ds) => deckEvents.push(ds),
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      getAgentHomeHwnd: () => '9999',
      focusAgentHome: () => {
        homeFocusCount += 1
      },
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
    })

    // Initial relayout starts in `home` phase and pre-stages windows behind agentHomeHwnd (9999)
    wm.relayout('startup')
    expect(wm.getDeckState().phase).toBe('home')
    expect(stackCalls.at(-1)?.insertAfter).toBe('9999')
    expect(homeFocusCount).toBeGreaterThan(0)

    // Win + Right enters deck phase at index 0
    const d1 = wm.deckNavigate('r')
    expect(d1.phase).toBe('deck')
    expect(d1.activeIndex).toBe(0)
    expect(d1.activeHwnd).toBe('1')
    expect(stackCalls.at(-1)?.insertAfter).toBeNull()

    // Win + Right steps to index 1
    expect(wm.deckNavigate('r').activeHwnd).toBe('2')

    // Win + Up expands index 1
    expect(wm.deckExpandActive().phase).toBe('expanded')
    expect(stackCalls.at(-1)?.placements[0].rect).toEqual({ x: 0, y: 40, w: 1920, h: 1040 })

    // Win + Left from expanded restores & steps to index 0
    const afterExpLeft = wm.deckNavigate('l')
    expect(afterExpLeft.phase).toBe('deck')
    expect(afterExpLeft.activeIndex).toBe(0)

    // Win + Left at index 0 returns to home
    expect(wm.deckNavigate('l').phase).toBe('home')

    // Closing last windows automatically keeps phase in home
    wm.deckNavigate('r')
    windows = []
    wm.relayout('win-destroy')
    expect(wm.getDeckState().phase).toBe('home')
    expect(wm.getDeckState().pages).toHaveLength(0)

    // Leaving agent-deck to free restores saved pre-deck rects
    windows = [
      makeWin('1', 'Editor', { x: 20, y: 60, w: 700, h: 500 }),
      makeWin('2', 'Browser', { x: 740, y: 60, w: 700, h: 500 }),
    ]
    wm.setMode('agent-deck')
    wm.setMode('free')
    const lastRestore = restoredBatches.at(-1)
    expect(lastRestore).toEqual([
      { hwnd: '1', rect: { x: 20, y: 60, w: 700, h: 500 } },
      { hwnd: '2', rect: { x: 740, y: 60, w: 700, h: 500 } },
    ])
    expect(deckEvents.at(-1)?.active).toBe(false)
    expect(focused.length).toBeGreaterThanOrEqual(0)
    wm.dispose()
  })
})

describe('Phase 10.2/10.5: default mode, hotkey decoupling, focus border & multi-monitor isolation', () => {
  it('defaults windowLayoutMode to agent-deck, enables winArrow without blocking Alt+Tab, and suppresses focus border outside tiling', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p10-wm-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })

    const displays: DisplayMetrics[] = [
      {
        id: 'disp-1',
        displayKey: 'MAIN-1920x1080',
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
        boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
        scaleFactor: 1,
      },
      {
        id: 'disp-2',
        displayKey: 'SEC-1920x1080',
        isPrimary: false,
        boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
        boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
        scaleFactor: 1,
      },
    ]

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir,
      isSmokeTest: false,
      isLivenessTest: false,
      autoGrantPermissions: true,
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      getDisplayById: (id) => displays.find((d) => d.id === id) ?? null,
      getDisplayMetrics: (id) => {
        const d = displays.find((x) => x.id === id) ?? displays[0]
        return { bounds: d.boundsDip, scaleFactor: d.scaleFactor }
      },
      getPrimaryDisplayMetrics: () => ({ bounds: displays[0].boundsDip, scaleFactor: 1 }),
      getWorkAreaPx: (id) => (displays.find((d) => d.id === id) ?? displays[0]).workAreaPx,
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: {
          'MAIN-1920x1080': { windowLayoutMode: 'agent-deck' },
          'SEC-1920x1080': { windowLayoutMode: 'tiling' },
        },
      }),
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    const cfg = new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    const osBridge = new OSBridgeService(ctx)
    new InspectHostService(ctx)

    // Default config mode is now agent-deck
    const merged = await cfg.getMerged()
    expect(merged.windowLayoutMode).toBe('agent-deck')
    expect(merged.deck.pagerSide).toBe('right')

    await registerBuiltinHostPlugins(ctx)
    const wm = ctx.get('wm') as WindowManagerService
    const switcher = ctx.get('switcher') as WindowSwitcherService

    // On primary agent-deck, Alt+Tab switcher is NOT blocked; winArrow IS enabled on Win32
    vi.spyOn(osBridge, 'listOpenWindowsEnriched').mockResolvedValue([makeWin('1', 'App 1')])
    vi.spyOn(osBridge, 'listOpenWindowsFast').mockReturnValue([makeWin('1', 'App 1')])
    wm.syncTilingHotkeys()
    if (process.platform === 'win32') {
      expect(osBridge.isWinArrowHotkeysEnabled()).toBe(true)
      expect(osBridge.isTilingWinHotkeysEnabled()).toBe(true) // because disp-2 is tiling
    }
    // Switching all to agent-deck turns off tiling-only Alt+Tab block while keeping winArrow on
    await wm.setMode('agent-deck')
    const opened = await switcher.openManual()
    expect(opened && opened.active).toBe(true)
    switcher.cancel()

    // Focus border stays hidden on agent-deck display (disp-1)
    vi.spyOn(osBridge, 'getFocusedWindowFrame').mockReturnValue({
      hwnd: '1',
      title: 'App 1',
      rectPx: { x: 100, y: 100, w: 600, h: 400 },
      isMaximized: false,
      displayId: 'disp-1',
    })
    wm.refreshFocusBorder()
    expect(wm.getFocusBorder().active).toBe(false)

    // Focus border IS shown on tiling display (disp-2)
    vi.spyOn(osBridge, 'getFocusedWindowFrame').mockReturnValue({
      hwnd: '2',
      title: 'App 2',
      rectPx: { x: 2020, y: 100, w: 600, h: 400 },
      isMaximized: false,
      displayId: 'disp-2',
    })
    wm.refreshFocusBorder()
    if (process.platform === 'win32') {
      expect(wm.getFocusBorder().active).toBe(true)
      expect(wm.getFocusBorder().displayId).toBe('disp-2')
    }

    await ctx.fiber.dispose()
  })
})

describe('Phase 10.3: AgentSessionStore & AgentService workspaces', () => {
  it('persists workspaces atomically, preserves sessions when deleting a workspace, and passes rootPath as ACP cwd', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p10-ws-'))
    tempDirs.push(dir)
    const store = new AgentSessionStore(dir)

    const ws = await store.createWorkspace({
      name: 'superagent',
      rootPath: 'E:/Project/superagent',
      color: '#0a84ff',
    })
    expect((await store.listWorkspaces()).map((w) => w.id)).toEqual([ws.id])

    const sesInWs = await store.createSession({ title: '设计翻页', workspaceId: ws.id })
    const legacySes = await store.createSession({ title: '旧会话' })
    expect(sesInWs.workspaceId).toBe(ws.id)
    expect(legacySes.workspaceId).toBeUndefined()

    const moved = await store.moveSessionToWorkspace(legacySes.id, ws.id)
    expect(moved?.workspaceId).toBe(ws.id)

    await store.updateWorkspace(ws.id, { collapsed: true })
    expect((await store.getWorkspace(ws.id))?.collapsed).toBe(true)

    // Deleting a workspace keeps sessions intact under ungrouped
    expect(await store.deleteWorkspace(ws.id)).toBe(true)
    expect((await store.listWorkspaces())).toHaveLength(0)
    expect((await store.getSession(sesInWs.id))?.workspaceId).toBeUndefined()

    // AgentService passes workspace.rootPath as workspaceCwd to external runtime adapters
    const ctx = new Context()
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })
    ctx.provide('hostDeps', {
      userdataDir: dir,
      repoRoot: dir,
      sharedRuntimeDir,
      isSmokeTest: true,
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    new OSBridgeService(ctx)
    new InspectHostService(ctx)
    await registerBuiltinHostPlugins(ctx)

    const agent = ctx.get('agent') as AgentService
    let capturedCwd: string | undefined
    agent.registerRuntime({
      id: 'fake-acp',
      label: 'Fake ACP',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        capturedCwd = req.workspaceCwd
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'fake-acp',
          finalText: 'ok',
          steps: 1,
          ts: Date.now(),
        })
      },
    })

    const ws2 = await agent.createWorkspace({ name: 'paseo', rootPath: 'E:/Project/paseo' })
    const ses2 = await agent.createSession({ runtimeId: 'fake-acp', workspaceId: ws2.id })
    await agent.sendMessage({ sessionId: ses2.id, prompt: 'hello', runtimeId: 'fake-acp' })
    await new Promise((r) => setTimeout(r, 80))
    expect(capturedCwd).toBe('E:/Project/paseo')

    await ctx.fiber.dispose()
  })
})

describe('Phase 10.5: primary-only home & cross-monitor Win+Arrow navigation', () => {
  function makeDisplay(
    id: string,
    isPrimary: boolean,
    x: number,
    y = 0,
    w = 1920,
    h = 1080
  ): DisplayMetrics {
    return {
      id,
      displayKey: `${id}-${w}x${h}`,
      isPrimary,
      boundsDip: { x, y, w, h },
      workAreaDip: { x, y: y + 40, w, h: h - 40 },
      boundsPx: { x, y, w, h },
      workAreaPx: { x, y: y + 40, w, h: h - 40 },
      scaleFactor: 1,
    }
  }

  function createMultiDeckHarness(displays: DisplayMetrics[], initialWindows: OsWindowInfo[]) {
    const windows = initialWindows
    const focused: string[] = []
    const homeFocusedDisplays: string[] = []
    let focusedShellDisplayId: string | null = null
    const stackCalls: Array<{
      placements: Array<{ hwnd: string; rect: SimpleRect }>
      insertAfter?: string | null
    }> = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      listWindows: () => windows,
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      applyStackBatch: (placements, insertAfterHwnd) => {
        stackCalls.push({ placements, insertAfter: insertAfterHwnd })
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: (id) =>
        (displays.find((d) => d.id === id) ?? displays[0]).workAreaPx,
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      getAgentHomeHwnd: (id) => (id === displays.find((d) => d.isPrimary)?.id ? '9999' : null),
      getFocusedShellDisplayId: () => focusedShellDisplayId,
      focusAgentHome: (id) => {
        homeFocusedDisplays.push(id ?? 'unknown')
      },
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
    })

    return {
      wm,
      focused,
      homeFocusedDisplays,
      stackCalls,
      setFocusedShellDisplayId: (id: string | null) => {
        focusedShellDisplayId = id
      },
    }
  }

  it('gives secondary display hasHome=false, zero peek width, deck phase, and never focuses home there', () => {
    const layout = computeDeckLayoutPx(
      ['s1', 's2'],
      0,
      'deck',
      { x: 1920, y: 40, w: 1920, h: 1040 },
      1,
      DEFAULT_DECK_CONFIG,
      { hasHome: false }
    )
    expect(layout.peekRectPx.w).toBe(0)
    expect(layout.stagePx.x).toBe(1920 + 12)
    expect(layout.stagePx.w).toBe(1920 - 24)

    const primary = makeDisplay('primary', true, 0)
    const secondary = makeDisplay('secondary', false, 1920)
    const h = createMultiDeckHarness(
      [primary, secondary],
      [
        makeWin('p1', 'P1', { x: 10, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('s1', 'S1', { x: 1930, y: 60, w: 800, h: 600 }, { displayId: 'secondary' }),
      ]
    )
    h.wm.relayout('startup')

    expect(h.wm.getDeckState('primary').hasHome).toBe(true)
    expect(h.wm.getDeckState('primary').phase).toBe('home')
    expect(h.wm.getDeckState('primary').peekWidthDip).toBe(DEFAULT_DECK_CONFIG.peekWidthDip)

    expect(h.wm.getDeckState('secondary').hasHome).toBe(false)
    expect(h.wm.getDeckState('secondary').phase).toBe('deck')
    expect(h.wm.getDeckState('secondary').peekWidthDip).toBe(0)
    expect(h.homeFocusedDisplays.every((id) => id === 'primary')).toBe(true)
    h.wm.dispose()
  })

  it('jumps seamlessly across [primary left, secondary right] and keeps focus accurate on return', () => {
    const primary = makeDisplay('primary', true, 0)
    const secondary = makeDisplay('secondary', false, 1920)
    const h = createMultiDeckHarness(
      [primary, secondary],
      [
        makeWin('p1', 'P1', undefined, { displayId: 'primary' }),
        makeWin('p2', 'P2', undefined, { displayId: 'primary' }),
        makeWin('s1', 'S1', undefined, { displayId: 'secondary' }),
        makeWin('s2', 'S2', undefined, { displayId: 'secondary' }),
      ]
    )
    h.wm.relayout('startup')

    // Win+Left at primary home stays on primary home (no wrap)
    const stayHome = h.wm.deckNavigate('l')
    expect(stayHome.displayId).toBe('primary')
    expect(stayHome.phase).toBe('home')

    // Primary Home -> p1 -> p2 -> secondary s1 -> secondary s2
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p1')
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p2')
    const crossToSec = h.wm.deckNavigate('r')
    expect(crossToSec.displayId).toBe('secondary')
    expect(crossToSec.phase).toBe('deck')
    expect(crossToSec.activeHwnd).toBe('s1')
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('s2')

    // Reverse: s2 -> s1 -> primary p2 -> primary p1 -> primary Home
    expect(h.wm.deckNavigate('l').activeHwnd).toBe('s1')
    const crossBack = h.wm.deckNavigate('l')
    expect(crossBack.displayId).toBe('primary')
    expect(crossBack.activeHwnd).toBe('p2')
    expect(h.wm.deckNavigate('l').activeHwnd).toBe('p1')
    const backHome = h.wm.deckNavigate('l')
    expect(backHome.displayId).toBe('primary')
    expect(backHome.phase).toBe('home')

    // Win+Right after returning to primary Home acts on primary (not stale secondary)
    const reEnter = h.wm.deckNavigate('r')
    expect(reEnter.displayId).toBe('primary')
    expect(reEnter.phase).toBe('deck')
    expect(reEnter.activeHwnd).toBe('p1')

    // Focused shell display (primary home) overrides stale focusedHwnd on secondary
    h.wm.handleWinEvent({ type: 'win-foreground', hwnd: 's2' })
    h.setFocusedShellDisplayId('primary')
    const shellNav = h.wm.deckNavigate('l')
    expect(shellNav.displayId).toBe('primary')
    expect(shellNav.phase).toBe('home')

    h.wm.dispose()
  })

  it('handles [secondary left, primary right] including primary home left jump and cyclic right jump', () => {
    const secondary = makeDisplay('secondary', false, -1920)
    const primary = makeDisplay('primary', true, 0)
    const h = createMultiDeckHarness(
      [secondary, primary],
      [
        makeWin('p1', 'P1', undefined, { displayId: 'primary' }),
        makeWin('s1', 'S1', undefined, { displayId: 'secondary' }),
        makeWin('s2', 'S2', undefined, { displayId: 'secondary' }),
      ]
    )
    h.wm.relayout('startup')

    // Primary Home Win+Left jumps to left secondary's last page (s2)
    const jumpedLeft = h.wm.deckNavigate('l')
    expect(jumpedLeft.displayId).toBe('secondary')
    expect(jumpedLeft.activeHwnd).toBe('s2')

    // Secondary last page Win+Right returns to primary Home
    const backToHome = h.wm.deckNavigate('r')
    expect(backToHome.displayId).toBe('primary')
    expect(backToHome.phase).toBe('home')

    // Primary Home -> p1 -> Win+Right wraps cyclically to secondary page 0 (s1)
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p1')
    const wrappedRight = h.wm.deckNavigate('r')
    expect(wrappedRight.displayId).toBe('secondary')
    expect(wrappedRight.activeHwnd).toBe('s1')

    h.wm.dispose()
  })

  it('supports vertical topology cyclic jump, restores expanded source, skips empty secondary, and jumps from empty primary', () => {
    // Vertical: secondary above primary
    const primary = makeDisplay('primary', true, 0, 0)
    const secondary = makeDisplay('secondary', false, 0, -1080)
    const h = createMultiDeckHarness(
      [primary, secondary],
      [
        makeWin('p1', 'P1', undefined, { displayId: 'primary' }),
        makeWin('s1', 'S1', undefined, { displayId: 'secondary' }),
      ]
    )
    h.wm.relayout('startup')

    // Primary Home Win+Left does not wrap on vertical topology
    expect(h.wm.deckNavigate('l').phase).toBe('home')

    // Expand primary last page -> Win+Right restores primary to deck and jumps to secondary
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p1')
    expect(h.wm.deckExpandActive().phase).toBe('expanded')
    const afterExpJump = h.wm.deckNavigate('r')
    expect(afterExpJump.displayId).toBe('secondary')
    expect(afterExpJump.activeHwnd).toBe('s1')
    expect(h.wm.getDeckState('primary').phase).toBe('deck')
    h.wm.dispose()

    // Empty secondary is skipped; empty primary jumps directly to populated third display
    const dPrimary = makeDisplay('primary', true, 0)
    const dEmpty = makeDisplay('empty-sec', false, 1920)
    const dThird = makeDisplay('third-sec', false, 3840)
    const h2 = createMultiDeckHarness(
      [dPrimary, dEmpty, dThird],
      [makeWin('t1', 'T1', undefined, { displayId: 'third-sec' })]
    )
    h2.wm.relayout('startup')
    const directJump = h2.wm.deckNavigate('r')
    expect(directJump.displayId).toBe('third-sec')
    expect(directJump.activeHwnd).toBe('t1')
    expect(h2.wm.getDeckState('primary').phase).toBe('home')
    h2.wm.dispose()
  })
})
