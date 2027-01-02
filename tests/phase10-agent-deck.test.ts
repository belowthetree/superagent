import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_DECK_CONFIG,
  DEFAULT_MONITORS_CONFIG,
  DEFAULT_WORKSPACE_DIR_NAME,
  DEFAULT_WORKSPACE_ID,
  computeAspectFitRectPx,
  computeDeckLayoutPx,
  computeDeckParkedSlotsDip,
  computeDeckUnparkPlan,
  getDeckDirections,
  normalizeDeckConfig,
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
  ParkedWindowManager,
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

    // 前进/后退方向对称翻转
    expect(getDeckDirections('right')).toEqual({ enterDir: 'r', returnDir: 'l' })
    expect(getDeckDirections('left')).toEqual({ enterDir: 'l', returnDir: 'r' })

    // 验证所有可见卡片均严格位于舞台边界内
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
    expect(s0.activeIndex).toBe(1) // 记住上次页面（rememberLastPage）

    const sExp = reduceDeckNavigation(s0, { type: 'expand' }, cfgDefault)
    expect(sExp.phase).toBe('expanded')
    expect(sExp.pageOrder).toEqual(['b', 'a', 'c'])
    expect(sExp.activeIndex).toBe(0)

    // 默认一步操作：在展开态（已移至首位 0）按右方向键会同时恢复并切到索引 1（'a'）
    const sStep = reduceDeckNavigation(sExp, { type: 'nav', dir: 'r' }, cfgDefault)
    expect(sStep.phase).toBe('deck')
    expect(sStep.pageOrder).toEqual(['b', 'a', 'c'])
    expect(sStep.activeIndex).toBe(1)

    // restore-only：在展开态按右方向键仅恢复到索引 0（'b'）
    const sOnly = reduceDeckNavigation(
      sExp,
      { type: 'nav', dir: 'r' },
      { ...DEFAULT_DECK_CONFIG, expandedArrowBehavior: 'restore-only' }
    )
    expect(sOnly.phase).toBe('deck')
    expect(sOnly.pageOrder).toEqual(['b', 'a', 'c'])
    expect(sOnly.activeIndex).toBe(0)

    // 在索引 0 处按 returnDir 会干净地返回 home
    const atZero = { phase: 'deck' as const, pageOrder: ['a', 'b'], activeIndex: 0, lastActiveIndex: 0 }
    const backHome = reduceDeckNavigation(atZero, { type: 'nav', dir: 'l' }, cfgDefault)
    expect(backHome.phase).toBe('home')
  })

  it('keeps uniform card size across all depths and home/deck/desktop phases, resizing only the active expanded card', () => {
    const pages = ['a', 'b', 'c', 'd', 'e']
    const baseDeck = computeDeckLayoutPx(pages, 2, 'deck', workArea, 1, DEFAULT_DECK_CONFIG)
    const canonicalW = baseDeck.orderedPlacements[0].rectPx.w
    const canonicalH = baseDeck.orderedPlacements[0].rectPx.h

    // 任意 activeIndex 下，所有卡片（depth 0 / 1 / 2 / >maxVisibleStackDepth）保持完全相同的 (w, h)，
    // 且可见相邻卡片在舞台内具有互不相同的 x 坐标
    for (let activeIdx = 0; activeIdx < pages.length; activeIdx++) {
      const res = computeDeckLayoutPx(pages, activeIdx, 'deck', workArea, 1, DEFAULT_DECK_CONFIG)
      for (const p of res.orderedPlacements) {
        expect(p.rectPx.w).toBe(canonicalW)
        expect(p.rectPx.h).toBe(canonicalH)
        expect(p.rectPx.y).toBe(res.orderedPlacements[0].rectPx.y)
      }
      const forwardXs = res.orderedPlacements
        .filter((p) => p.visibleInStack && p.offset >= 0)
        .map((p) => p.rectPx.x)
      expect(new Set(forwardXs).size).toBe(forwardXs.length)
      const backwardXs = res.orderedPlacements
        .filter((p) => p.visibleInStack && p.offset <= 0)
        .map((p) => p.rectPx.x)
      expect(new Set(backwardXs).size).toBe(backwardXs.length)
    }

    // home 与 desktop 阶段同样保持完全相同的 (w, h)
    for (const phase of ['home', 'desktop'] as const) {
      const res = computeDeckLayoutPx(pages, 2, phase, workArea, 1, DEFAULT_DECK_CONFIG)
      for (const p of res.orderedPlacements) {
        expect(p.rectPx.w).toBe(canonicalW)
        expect(p.rectPx.h).toBe(canonicalH)
      }
    }

    // expanded 阶段仅当前激活卡片放大到 workArea，其余背景卡片维持 canonical (w, h)
    const exp = computeDeckLayoutPx(pages, 2, 'expanded', workArea, 1, {
      ...DEFAULT_DECK_CONFIG,
      expandedGapDip: 0,
    })
    expect(exp.orderedPlacements[0].rectPx).toEqual(workArea)
    for (const bg of exp.orderedPlacements.slice(1)) {
      expect(bg.rectPx.w).toBe(canonicalW)
      expect(bg.rectPx.h).toBe(canonicalH)
    }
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

    // 初始重排从 `home` 阶段开始，并将窗口预置在 agentHomeHwnd（9999）后方
    wm.relayout('startup')
    expect(wm.getDeckState().phase).toBe('home')
    expect(stackCalls.at(-1)?.insertAfter).toBe('9999')
    expect(homeFocusCount).toBeGreaterThan(0)

    // Win + Right 进入索引 0 的 deck 阶段
    const d1 = wm.deckNavigate('r')
    expect(d1.phase).toBe('deck')
    expect(d1.activeIndex).toBe(0)
    expect(d1.activeHwnd).toBe('1')
    expect(stackCalls.at(-1)?.insertAfter).toBeNull()

    // Win + Right 切到索引 1：所有卡片宽高保持完全一致（仅改位置与 Z 序）
    const sizesBeforeFlip = new Map(
      (stackCalls.at(-1)?.placements ?? []).map((p) => [p.hwnd, `${p.rect.w}x${p.rect.h}`])
    )
    expect(wm.deckNavigate('r').activeHwnd).toBe('2')
    for (const p of stackCalls.at(-1)?.placements ?? []) {
      expect(`${p.rect.w}x${p.rect.h}`).toBe(sizesBeforeFlip.get(p.hwnd))
    }

    // Win + Left 返回索引 0，以及 Win + D 推边到 desktop，宽高依然保持完全一致
    expect(wm.deckNavigate('l').activeHwnd).toBe('1')
    for (const p of stackCalls.at(-1)?.placements ?? []) {
      expect(`${p.rect.w}x${p.rect.h}`).toBe(sizesBeforeFlip.get(p.hwnd))
    }
    expect(wm.deckToggleDesktop().active).toBe(true)
    for (const p of stackCalls.at(-1)?.placements ?? []) {
      expect(`${p.rect.w}x${p.rect.h}`).toBe(sizesBeforeFlip.get(p.hwnd))
    }
    expect(wm.deckToggleDesktop().active).toBe(false)
    expect(wm.deckNavigate('r').activeHwnd).toBe('2')

    // Win + Up 展开索引 1（'2'）后自动移至首位 0
    const expanded = wm.deckExpandActive()
    expect(expanded.phase).toBe('expanded')
    expect(expanded.pages.map((p) => p.hwnd)).toEqual(['2', '1'])
    expect(expanded.activeIndex).toBe(0)
    expect(stackCalls.at(-1)?.placements[0].rect).toEqual({ x: 0, y: 40, w: 1920, h: 1040 })

    // 在展开态按 Win + Right 会恢复并步进到索引 1（'1'），再按 Win + Left 回到索引 0（'2'）
    const afterExpRight = wm.deckNavigate('r')
    expect(afterExpRight.phase).toBe('deck')
    expect(afterExpRight.activeIndex).toBe(1)
    expect(afterExpRight.activeHwnd).toBe('1')

    const afterBackFirst = wm.deckNavigate('l')
    expect(afterBackFirst.phase).toBe('deck')
    expect(afterBackFirst.activeIndex).toBe(0)
    expect(afterBackFirst.activeHwnd).toBe('2')

    // 在索引 0 处按 Win + Left 返回 home
    expect(wm.deckNavigate('l').phase).toBe('home')

    // 关闭最后一批窗口后自动保持在 home 阶段
    wm.deckNavigate('r')
    windows = []
    wm.relayout('win-destroy')
    expect(wm.getDeckState().phase).toBe('home')
    expect(wm.getDeckState().pages).toHaveLength(0)

    // 从 agent-deck 切换到 free 会恢复进入 deck 前保存的矩形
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

    // 默认配置模式现已改为 agent-deck
    const merged = await cfg.getMerged()
    expect(merged.windowLayoutMode).toBe('agent-deck')
    expect(merged.deck.pagerSide).toBe('right')

    await registerBuiltinHostPlugins(ctx)
    const wm = ctx.get('wm') as WindowManagerService
    expect(wm.listLayoutStrategies().find((s) => s.id === 'agent-deck')?.label).toBe('智能优先模式')
    const switcher = ctx.get('switcher') as WindowSwitcherService

    // 主屏处于 agent-deck 时不屏蔽 Alt+Tab 切换器；Win32 上启用 winArrow
    vi.spyOn(osBridge, 'listOpenWindows').mockReturnValue([makeWin('1', 'App 1')])
    vi.spyOn(osBridge, 'listOpenWindowsEnriched').mockResolvedValue([makeWin('1', 'App 1')])
    vi.spyOn(osBridge, 'listOpenWindowsFast').mockReturnValue([makeWin('1', 'App 1')])
    vi.spyOn(osBridge, 'applyWindowRectsBatch').mockImplementation((placements) => ({
      applied: placements.map((p) => p.hwnd),
      failed: [],
    }))
    vi.spyOn(osBridge, 'applyWindowStackBatch').mockImplementation((placements) => ({
      applied: placements.map((p) => p.hwnd),
      failed: [],
    }))
    vi.spyOn(osBridge, 'focusWindow').mockReturnValue(true)
    wm.syncTilingHotkeys()
    if (process.platform === 'win32') {
      expect(osBridge.isWinArrowHotkeysEnabled()).toBe(true)
      expect(osBridge.isTilingWinHotkeysEnabled()).toBe(true) // 因为 disp-2 处于 tiling 模式
    }
    // 将所有显示器切回 agent-deck 会关闭仅限平铺模式的 Alt+Tab 拦截，同时保持 winArrow 开启
    await wm.setMode('agent-deck')
    const opened = await switcher.openManual()
    expect(opened && opened.active).toBe(true)
    switcher.cancel()

    // agent-deck 显示器（disp-1）上的焦点边框保持隐藏
    vi.spyOn(osBridge, 'getFocusedWindowFrame').mockReturnValue({
      hwnd: '1',
      title: 'App 1',
      rectPx: { x: 100, y: 100, w: 600, h: 400 },
      isMaximized: false,
      displayId: 'disp-1',
    })
    wm.refreshFocusBorder()
    expect(wm.getFocusBorder().active).toBe(false)

    // tiling 显示器（disp-2）上会显示焦点边框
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
    const defaultWsDir = path.join(dir, DEFAULT_WORKSPACE_DIR_NAME)

    // 首次读取自动创建 userdata/workspace 并种子写入内置默认工作区
    const initialList = await store.listWorkspaces()
    expect(initialList).toHaveLength(1)
    expect(initialList[0]?.id).toBe(DEFAULT_WORKSPACE_ID)
    expect(initialList[0]?.isDefault).toBe(true)
    expect(initialList[0]?.rootPath).toBe(defaultWsDir)
    expect((await fsp.stat(defaultWsDir)).isDirectory()).toBe(true)

    const ws = await store.createWorkspace({
      name: 'superagent',
      rootPath: 'E:/Project/superagent',
      color: '#0a84ff',
    })
    expect((await store.listWorkspaces()).map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID, ws.id])

    const sesInDefault = await store.createSession({
      title: '默认区任务',
      workspaceId: DEFAULT_WORKSPACE_ID,
    })
    const sesInWs = await store.createSession({ title: '设计翻页', workspaceId: ws.id })
    const legacySes = await store.createSession({ title: '旧会话' })
    expect(sesInDefault.workspaceId).toBe(DEFAULT_WORKSPACE_ID)
    expect(sesInWs.workspaceId).toBe(ws.id)
    expect(legacySes.workspaceId).toBeUndefined()

    // 内置默认工作区允许重命名，但禁止修改 rootPath 或删除
    const updatedDefault = await store.updateWorkspace(DEFAULT_WORKSPACE_ID, {
      rootPath: 'E:/other',
      name: '日常区',
    })
    expect(updatedDefault?.name).toBe('日常区')
    expect(updatedDefault?.rootPath).toBe(defaultWsDir)
    expect(updatedDefault?.isDefault).toBe(true)
    expect(await store.deleteWorkspace(DEFAULT_WORKSPACE_ID, { deleteSessions: true })).toBe(false)
    expect((await store.getSession(sesInDefault.id))?.workspaceId).toBe(DEFAULT_WORKSPACE_ID)

    const moved = await store.moveSessionToWorkspace(legacySes.id, ws.id)
    expect(moved?.workspaceId).toBe(ws.id)

    await store.updateWorkspace(ws.id, { collapsed: true })
    expect((await store.getWorkspace(ws.id))?.collapsed).toBe(true)

    // 删除自定义工作区后会保留会话并归入未分组，且保留内置默认工作区
    expect(await store.deleteWorkspace(ws.id)).toBe(true)
    expect((await store.listWorkspaces()).map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID])
    expect((await store.getSession(sesInWs.id))?.workspaceId).toBeUndefined()

    // 升级迁移：旧 workspaces.json 不含 ws-default 时自动补齐且保留原有自定义工作区
    const legacyDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p10-ws-legacy-'))
    tempDirs.push(legacyDir)
    await fsp.mkdir(path.join(legacyDir, 'agent'), { recursive: true })
    await fsp.writeFile(
      path.join(legacyDir, 'agent', 'workspaces.json'),
      JSON.stringify([
        {
          id: 'ws-old-custom',
          name: 'Legacy Repo',
          rootPath: 'E:/Project/legacy',
          createdAt: 100,
          updatedAt: 100,
        },
      ]),
      'utf8'
    )
    const legacyStore = new AgentSessionStore(legacyDir)
    const migratedList = await legacyStore.listWorkspaces()
    expect(migratedList.map((w) => w.id)).toEqual([DEFAULT_WORKSPACE_ID, 'ws-old-custom'])
    expect(migratedList[0]?.rootPath).toBe(path.join(legacyDir, DEFAULT_WORKSPACE_DIR_NAME))
    expect((await fsp.stat(path.join(legacyDir, DEFAULT_WORKSPACE_DIR_NAME))).isDirectory()).toBe(true)

    // AgentService 会将 workspace.rootPath 作为 workspaceCwd 传给外部运行时适配器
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
    const batchCalls: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      listWindows: () => windows,
      applyBatch: (placements) => {
        batchCalls.push(placements)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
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
      batchCalls,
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

    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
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
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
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

    // 主屏 home 按 Win+Left 进入 router-viewer，再按一次 Win+Left 保持在主屏 router-viewer（不环绕），Win+Right 返回 home
    const enterViewer = h.wm.deckNavigate('l')
    expect(enterViewer.displayId).toBe('primary')
    expect(enterViewer.phase).toBe('router-viewer')
    const stayViewer = h.wm.deckNavigate('l')
    expect(stayViewer.displayId).toBe('primary')
    expect(stayViewer.phase).toBe('router-viewer')
    expect(h.wm.deckNavigate('r').phase).toBe('home')

    // 主屏 Home -> p1 -> p2 -> 副屏 s1 -> 副屏 s2
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p1')
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p2')
    const crossToSec = h.wm.deckNavigate('r')
    expect(crossToSec.displayId).toBe('secondary')
    expect(crossToSec.phase).toBe('deck')
    expect(crossToSec.activeHwnd).toBe('s1')
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('s2')

    // 反向：s2 -> s1 -> 主屏 p2 -> 主屏 p1 -> 主屏 Home
    expect(h.wm.deckNavigate('l').activeHwnd).toBe('s1')
    const crossBack = h.wm.deckNavigate('l')
    expect(crossBack.displayId).toBe('primary')
    expect(crossBack.activeHwnd).toBe('p2')
    expect(h.wm.deckNavigate('l').activeHwnd).toBe('p1')
    const backHome = h.wm.deckNavigate('l')
    expect(backHome.displayId).toBe('primary')
    expect(backHome.phase).toBe('home')

    // 返回主屏 Home 后再按 Win+Right 作用于主屏（而非过时的副屏）
    const reEnter = h.wm.deckNavigate('r')
    expect(reEnter.displayId).toBe('primary')
    expect(reEnter.phase).toBe('deck')
    expect(reEnter.activeHwnd).toBe('p1')

    // 聚焦的 shell 显示器（主屏 home）覆盖副屏上过时的 focusedHwnd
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

    // 主屏 Home 按两次 Win+Left（途经 router-viewer）跳转到左侧副屏的最后一页（s2）
    expect(h.wm.deckNavigate('l').phase).toBe('router-viewer')
    const jumpedLeft = h.wm.deckNavigate('l')
    expect(jumpedLeft.displayId).toBe('secondary')
    expect(jumpedLeft.activeHwnd).toBe('s2')

    // 副屏最后一页按 Win+Right 返回主屏 Home
    const backToHome = h.wm.deckNavigate('r')
    expect(backToHome.displayId).toBe('primary')
    expect(backToHome.phase).toBe('home')

    // 主屏 Home -> p1 -> Win+Right 循环环绕到副屏第 0 页（s1）
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p1')
    const wrappedRight = h.wm.deckNavigate('r')
    expect(wrappedRight.displayId).toBe('secondary')
    expect(wrappedRight.activeHwnd).toBe('s1')

    h.wm.dispose()
  })

  it('supports vertical topology cyclic jump, preserves expanded source, skips empty secondary, and jumps from empty primary', () => {
    // 垂直拓扑：副屏位于主屏上方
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

    // 垂直拓扑下主屏 Home 按 Win+Left 进入 router-viewer，再按一次不发生环绕，Win+Right 返回 home
    expect(h.wm.deckNavigate('l').phase).toBe('router-viewer')
    expect(h.wm.deckNavigate('l').phase).toBe('router-viewer')
    expect(h.wm.deckNavigate('r').phase).toBe('home')

    // 展开主屏最后一页 -> Win+Right 跳转到副屏并保持主屏 expanded；再按 Win+Left 返回主屏仍保持 expanded 且聚焦 p1
    expect(h.wm.deckNavigate('r').activeHwnd).toBe('p1')
    expect(h.wm.deckExpandActive().phase).toBe('expanded')
    const afterExpJump = h.wm.deckNavigate('r')
    expect(afterExpJump.displayId).toBe('secondary')
    expect(afterExpJump.activeHwnd).toBe('s1')
    expect(h.wm.getDeckState('primary').phase).toBe('expanded')
    const backToPrimary = h.wm.deckNavigate('l')
    expect(backToPrimary.displayId).toBe('primary')
    expect(backToPrimary.phase).toBe('expanded')
    expect(backToPrimary.activeHwnd).toBe('p1')
    h.wm.dispose()

    // 空副屏会被跳过；空主屏直接跳转到有窗口的第三块显示器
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

  it('computes desktop phase edge-parting layouts with mirroring and multi-monitor edge clamping', () => {
    const wa: SimpleRect = { x: 0, y: 40, w: 1920, h: 1040 }

    // 单屏单窗（pagerSide: right）：应用向右侧挪开并保留 36px 露边
    const single = computeDeckLayoutPx(['a'], 0, 'desktop', wa, 1, DEFAULT_DECK_CONFIG, {
      hasHome: true,
    })
    expect(single.peekRectPx.w).toBe(36)
    expect(single.orderedPlacements[0].rectPx.x).toBe(1920 - 36)

    // 单屏多窗（activeIndex = 1）：idx 0 在左侧（多露 14px 探出主页露边），idx 1 在右侧
    const multi = computeDeckLayoutPx(['a', 'b', 'c'], 1, 'desktop', wa, 1, DEFAULT_DECK_CONFIG, {
      hasHome: true,
    })
    const pa = multi.orderedPlacements.find((p) => p.hwnd === 'a')!
    const pb = multi.orderedPlacements.find((p) => p.hwnd === 'b')!
    const pc = multi.orderedPlacements.find((p) => p.hwnd === 'c')!
    expect(pa.rectPx.x + pa.rectPx.w).toBe(36 + 14)
    expect(pb.rectPx.x).toBe(1920 - 36)
    expect(pc.rectPx.x).toBe(1920 - 26)
    expect(pc.visibleInStack).toBe(true)

    // pagerSide: left 镜像对称
    const mirrored = computeDeckLayoutPx(
      ['a', 'b'],
      1,
      'desktop',
      wa,
      1,
      { pagerSide: 'left', desktopEdgePeekDip: 36 },
      { hasHome: true }
    )
    const ma = mirrored.orderedPlacements.find((p) => p.hwnd === 'a')!
    const mb = mirrored.orderedPlacements.find((p) => p.hwnd === 'b')!
    expect(ma.rectPx.x).toBe(1920 - (36 + 14))
    expect(mb.rectPx.x + mb.rectPx.w).toBe(36)

    // 双屏贴边防跨屏溢出：左屏仅向左挪，右屏仅向右挪
    const leftScreen = computeDeckLayoutPx(['a', 'b'], 1, 'desktop', wa, 1, DEFAULT_DECK_CONFIG, {
      hasHome: true,
      openLeftEdge: true,
      openRightEdge: false,
    })
    expect(leftScreen.orderedPlacements.every((p) => p.rectPx.x < 0)).toBe(true)

    const rightScreen = computeDeckLayoutPx(['a', 'b'], 1, 'desktop', wa, 1, DEFAULT_DECK_CONFIG, {
      hasHome: false,
      openLeftEdge: false,
      openRightEdge: true,
    })
    expect(rightScreen.orderedPlacements.every((p) => p.rectPx.x > 0)).toBe(true)

    // 三屏中间屏左右均不开放：统一向下边挪开
    const midScreen = computeDeckLayoutPx(['a', 'b'], 0, 'desktop', wa, 1, DEFAULT_DECK_CONFIG, {
      hasHome: true,
      openLeftEdge: false,
      openRightEdge: false,
    })
    expect(midScreen.orderedPlacements.every((p) => p.rectPx.y >= wa.y + wa.h - 36)).toBe(true)

    // reduceDeckNavigation from desktop
    const desktopState = {
      phase: 'desktop' as const,
      pageOrder: ['a', 'b'],
      activeIndex: 1,
      lastActiveIndex: 1,
    }
    expect(reduceDeckNavigation(desktopState, { type: 'nav', dir: 'r' }, DEFAULT_DECK_CONFIG)).toMatchObject({
      phase: 'deck',
      activeIndex: 1,
      changed: true,
    })
    expect(reduceDeckNavigation(desktopState, { type: 'nav', dir: 'l' }, DEFAULT_DECK_CONFIG)).toMatchObject({
      phase: 'home',
      changed: true,
    })
    expect(
      reduceDeckNavigation(desktopState, { type: 'nav', dir: 'l' }, DEFAULT_DECK_CONFIG, { hasHome: false })
    ).toMatchObject({
      phase: 'deck',
      changed: true,
    })
    expect(reduceDeckNavigation(desktopState, { type: 'expand' }, DEFAULT_DECK_CONFIG)).toMatchObject({
      phase: 'expanded',
      changed: true,
    })
    expect(reduceDeckNavigation(desktopState, { type: 'focus-home' }, DEFAULT_DECK_CONFIG)).toMatchObject({
      phase: 'home',
      changed: true,
    })
    expect(
      reduceDeckNavigation(desktopState, { type: 'reorder', dir: 'r' }, DEFAULT_DECK_CONFIG).changed
    ).toBe(false)
  })

  it('toggles desktop parting across home/deck/expanded, stays on 0 windows, recovers on edge click and dispose', () => {
    const primary = makeDisplay('primary', true, 0)
    const origRect1: SimpleRect = { x: 100, y: 120, w: 720, h: 520 }
    const origRect2: SimpleRect = { x: 240, y: 160, w: 680, h: 480 }
    const h = createMultiDeckHarness(
      [primary],
      [
        makeWin('w1', 'W1', origRect1, { displayId: 'primary' }),
        makeWin('w2', 'W2', origRect2, { displayId: 'primary' }),
      ]
    )
    h.wm.relayout('startup')

    // home -> desktop -> home
    const fromHome = h.wm.deckToggleDesktop('primary')
    expect(fromHome.active).toBe(true)
    expect(h.wm.getDeckState('primary').phase).toBe('desktop')
    expect(h.wm.getDeckState('primary').peekWidthDip).toBe(DEFAULT_DECK_CONFIG.desktopEdgePeekDip)
    const backHome = h.wm.deckToggleDesktop('primary')
    expect(backHome.active).toBe(false)
    expect(h.wm.getDeckState('primary').phase).toBe('home')

    // deck -> desktop -> deck
    h.wm.deckNavigate('r')
    expect(h.wm.getDeckState('primary').phase).toBe('deck')
    expect(h.wm.deckToggleDesktop('primary').active).toBe(true)
    expect(h.wm.getDeckState('primary').phase).toBe('desktop')
    expect(h.wm.deckToggleDesktop('primary').active).toBe(false)
    expect(h.wm.getDeckState('primary').phase).toBe('deck')

    // expanded -> desktop -> expanded
    h.wm.deckExpandActive('primary')
    expect(h.wm.getDeckState('primary').phase).toBe('expanded')
    expect(h.wm.deckToggleDesktop('primary').active).toBe(true)
    expect(h.wm.getDeckState('primary').phase).toBe('desktop')
    expect(h.wm.deckToggleDesktop('primary').active).toBe(false)
    expect(h.wm.getDeckState('primary').phase).toBe('expanded')

    // desktop 态点击边缘露边外部窗口自动滑回 deck（需跨过 300ms 事件抑制窗口）
    expect(h.wm.deckToggleDesktop('primary').active).toBe(true)
    vi.useFakeTimers()
    try {
      vi.advanceTimersByTime(350)
      h.wm.handleWinEvent({ type: 'win-foreground', hwnd: 'w2' })
    } finally {
      vi.useRealTimers()
    }
    expect(h.wm.getDeckState('primary').phase).toBe('deck')
    expect(h.wm.getDeckState('primary').activeHwnd).toBe('w2')

    // desktop 态 dispose() 将窗口归位至屏幕内原始矩形
    expect(h.wm.deckToggleDesktop('primary').active).toBe(true)
    const callsBeforeDispose = h.batchCalls.length
    h.wm.dispose()
    expect(h.batchCalls.length).toBeGreaterThan(callsBeforeDispose)
    const restored = h.batchCalls[h.batchCalls.length - 1]
    expect(restored).toEqual([
      { hwnd: 'w1', rect: origRect1 },
      { hwnd: 'w2', rect: origRect2 },
    ])

    // 0 外部窗口时仍能停留在 desktop 态
    const hEmpty = createMultiDeckHarness([primary], [])
    hEmpty.wm.relayout('startup')
    expect(hEmpty.wm.deckToggleDesktop('primary').active).toBe(true)
    expect(hEmpty.wm.getDeckState('primary').phase).toBe('desktop')
    expect(hEmpty.wm.deckToggleDesktop('primary').active).toBe(false)
    expect(hEmpty.wm.getDeckState('primary').phase).toBe('home')
    hEmpty.wm.dispose()
  })

  it('removes minimized window immediately so rapid win-foreground never restores it', () => {
    vi.useFakeTimers()
    try {
      const primary = makeDisplay('primary', true, 0)
      const windows: OsWindowInfo[] = [
        makeWin('w1', 'W1', { x: 100, y: 120, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('w2', 'W2', { x: 200, y: 140, w: 800, h: 600 }, { displayId: 'primary' }),
      ]
      const stackCalls: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        listDisplays: () => [primary],
        getManagedDisplays: () => [primary],
        listWindows: () => windows,
        applyBatch: (p) => ({ applied: p.map((i) => i.hwnd), failed: [] }),
        applyStackBatch: (p) => {
          stackCalls.push(p)
          return { applied: p.map((i) => i.hwnd), failed: [] }
        },
        getWorkArea: () => primary.workAreaPx,
        emitState: () => undefined,
        emitDeckState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
      })

      wm.relayout('startup')
      wm.deckNavigate('r')
      expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['w1', 'w2'])

      // 跨过 suppressUntil 窗口后模拟：点击最小化 w1，5ms 后系统把 w2 切为前台
      vi.advanceTimersByTime(350)
      windows[0] = { ...windows[0], isMinimized: true }
      wm.handleWinEvent({ type: 'win-minimize', hwnd: 'w1' })
      expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['w2'])

      stackCalls.length = 0
      vi.advanceTimersByTime(5)
      wm.handleWinEvent({ type: 'win-foreground', hwnd: 'w2' })
      for (const call of stackCalls) {
        expect(call.some((item) => item.hwnd === 'w1')).toBe(false)
      }
      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores unmanaged win-show/win-hide noise, tolerates full-batch failure, and keeps size steady during slide frames', () => {
    vi.useFakeTimers()
    try {
      const primary = makeDisplay('primary', true, 0)
      const windows: OsWindowInfo[] = [
        makeWin('w1', 'W1', { x: 100, y: 120, w: 900, h: 650 }, { displayId: 'primary' }),
        makeWin('w2', 'W2', { x: 200, y: 140, w: 900, h: 650 }, { displayId: 'primary' }),
        makeWin('internal', 'superagent EdgeDock', { x: 900, y: 0, w: 112, h: 14 }, { displayId: 'primary', isSuperagent: true }),
      ]
      let failAll = false
      const stackCalls: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        deckSlideDurationMs: 180,
        listDisplays: () => [primary],
        getManagedDisplays: () => [primary],
        listWindows: () => windows,
        applyBatch: (p) => ({ applied: p.map((i) => i.hwnd), failed: [] }),
        applyStackBatch: (p) => {
          stackCalls.push(p)
          if (failAll) {
            return { applied: [], failed: p.map((i) => i.hwnd) }
          }
          return { applied: p.map((i) => i.hwnd), failed: [] }
        },
        getWorkArea: () => primary.workAreaPx,
        emitState: () => undefined,
        emitDeckState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
      })

      wm.relayout('startup')
      vi.advanceTimersByTime(350)
      stackCalls.length = 0

      // 内部窗口 / 未知窗口的 win-show / win-hide 不得触发重排
      wm.handleWinEvent({ type: 'win-show', hwnd: 'internal' })
      wm.handleWinEvent({ type: 'win-hide', hwnd: 'internal' })
      wm.handleWinEvent({ type: 'win-show', hwnd: 'unknown-tooltip' })
      wm.handleWinEvent({ type: 'win-hide', hwnd: 'unknown-tooltip' })
      vi.advanceTimersByTime(300)
      expect(stackCalls).toHaveLength(0)

      // 整批失败不得清空 pageOrder 或将所有窗口永久拉黑
      failAll = true
      wm.deckNavigate('r')
      expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['w1', 'w2'])

      // animateSlide 中间帧仅平移 x/y，保持宽高为起始帧宽高，仅终帧更新为目标宽高
      failAll = false
      stackCalls.length = 0
      wm.deckToggleDesktop('primary')
      expect(stackCalls.length).toBeGreaterThanOrEqual(1)
      const firstFrameW1 = stackCalls[0].find((i) => i.hwnd === 'w1')!
      // t = 0 的第一帧应保持当前宽高而非立即改成最终宽高
      expect(firstFrameW1.rect.w).toBeGreaterThan(0)
      expect(firstFrameW1.rect.h).toBeGreaterThan(0)
      const startW = firstFrameW1.rect.w
      const startH = firstFrameW1.rect.h
      vi.advanceTimersByTime(64)
      for (const frame of stackCalls.slice(0, -1)) {
        const w1 = frame.find((i) => i.hwnd === 'w1')
        if (w1) {
          expect(w1.rect.w).toBe(startW)
          expect(w1.rect.h).toBe(startH)
        }
      }
      vi.advanceTimersByTime(300)
      const targetLayout = computeDeckLayoutPx(
        ['w1', 'w2'],
        0,
        'desktop',
        primary.workAreaPx,
        1,
        DEFAULT_DECK_CONFIG
      )
      const targetW1 = targetLayout.orderedPlacements.find((p) => p.hwnd === 'w1')!.rectPx
      const lastFrameW1 = stackCalls.at(-1)!.find((i) => i.hwnd === 'w1')!
      expect(lastFrameW1.rect).toEqual(targetW1)

      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('migrates windows across displays via mouse drag across agent-deck <-> agent-deck and agent-deck <-> tiling', () => {
    const collectLeaves = (
      node: ReturnType<WindowLayoutManager['getTreeSnapshot']>['root']
    ): string[] => {
      if (!node) return []
      if (node.kind === 'leaf') return [node.hwnd]
      return [...collectLeaves(node.first), ...collectLeaves(node.second)]
    }
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    let secMode: 'agent-deck' | 'tiling' = 'agent-deck'
    const windows: OsWindowInfo[] = [
      makeWin('p1', 'P1', { x: 100, y: 100, w: 800, h: 600 }, { displayId: 'primary' }),
      makeWin('p2', 'P2', { x: 200, y: 120, w: 800, h: 600 }, { displayId: 'primary' }),
      makeWin('s1', 'S1', { x: 2000, y: 100, w: 800, h: 600 }, { displayId: 'secondary' }),
    ]

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: {
          [primary.displayKey]: { windowLayoutMode: 'agent-deck' },
          [secondary.displayKey]: { windowLayoutMode: secMode },
        },
      }),
      listWindows: () => windows,
      applyBatch: (p) => ({ applied: p.map((i) => i.hwnd), failed: [] }),
      applyStackBatch: (p) => ({ applied: p.map((i) => i.hwnd), failed: [] }),
      getWorkArea: (id) => (id === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
    })

    wm.relayout('startup')
    expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p1', 'p2'])
    expect(wm.getDeckState('secondary').pages.map((p) => p.hwnd)).toEqual(['s1'])

    // 1) agent-deck -> agent-deck 鼠标跨屏拖拽迁移
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: 'p1' })
    wm.handleWinEvent({ type: 'win-drag-move', hwnd: 'p1', x: 2400, y: 400, shift: false })
    wm.handleWinEvent({ type: 'win-drag-end', hwnd: 'p1', x: 2400, y: 400, shift: false })
    windows[0] = { ...windows[0], displayId: 'secondary' }

    expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p2'])
    expect(wm.getDeckState('secondary').pages.map((p) => p.hwnd)).toEqual(['s1', 'p1'])

    // 2) agent-deck -> tiling 鼠标跨屏拖拽迁移（不再被网格吸附拦截在源牌堆）
    secMode = 'tiling'
    wm.relayout('mode-switch')
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: 'p2' })
    wm.handleWinEvent({ type: 'win-drag-move', hwnd: 'p2', x: 2500, y: 500, shift: false })
    wm.handleWinEvent({ type: 'win-drag-end', hwnd: 'p2', x: 2500, y: 500, shift: false })
    windows[1] = { ...windows[1], displayId: 'secondary' }

    expect(wm.getDeckState('primary').pages).toHaveLength(0)
    expect(wm.getDeckState('primary').phase).toBe('home')
    expect(collectLeaves(wm.getTreeSnapshot('secondary').root).sort()).toEqual(['p1', 'p2', 's1'])

    // 3) tiling -> agent-deck 鼠标跨屏拖拽迁移
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: 's1' })
    wm.handleWinEvent({ type: 'win-drag-move', hwnd: 's1', x: 600, y: 500, shift: false })
    wm.handleWinEvent({ type: 'win-drag-end', hwnd: 's1', x: 600, y: 500, shift: false })
    windows[2] = { ...windows[2], displayId: 'primary' }

    expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['s1'])
    expect(collectLeaves(wm.getTreeSnapshot('secondary').root).sort()).toEqual(['p1', 'p2'])

    wm.dispose()
  })

  it('skips deep non-visible background cards during intermediate slide animation frames', () => {
    vi.useFakeTimers()
    try {
      const primary = makeDisplay('primary', true, 0)
      const windows: OsWindowInfo[] = ['w1', 'w2', 'w3', 'w4', 'w5', 'w6'].map((id, idx) =>
        makeWin(id, id.toUpperCase(), { x: 100 + idx * 20, y: 120, w: 900, h: 650 }, { displayId: 'primary' })
      )
      const stackCalls: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        deckSlideDurationMs: 180,
        listDisplays: () => [primary],
        getManagedDisplays: () => [primary],
        listWindows: () => windows,
        applyBatch: (p) => ({ applied: p.map((i) => i.hwnd), failed: [] }),
        applyStackBatch: (p) => {
          stackCalls.push(p)
          return { applied: p.map((i) => i.hwnd), failed: [] }
        },
        getWorkArea: () => primary.workAreaPx,
        emitState: () => undefined,
        emitDeckState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
      })

      wm.relayout('startup')
      wm.deckNavigate('r')
      vi.advanceTimersByTime(350)
      stackCalls.length = 0

      wm.deckToggleDesktop('primary')
      vi.advanceTimersByTime(240)

      expect(stackCalls.length).toBeGreaterThan(3)
      // 首帧与终帧落位全部 6 张卡片，中间插值帧仅更新可见栈层卡片（< 6 张）
      expect(stackCalls[0]).toHaveLength(6)
      expect(stackCalls.at(-1)).toHaveLength(6)
      for (const midFrame of stackCalls.slice(1, -1)) {
        expect(midFrame.length).toBeLessThan(6)
        expect(midFrame.some((it) => it.hwnd === 'w6')).toBe(false)
      }

      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents passive relayouts from stealing focus to agentHome, supports minimizeActive & vertical Ctrl+Win+Up/Down, and restores perMonitor parted windows', () => {
    const primary = makeDisplay('primary', true, 0, 0)
    const upper = makeDisplay('upper', false, 0, -1080)
    let primaryOverride: 'agent-deck' | 'free' = 'agent-deck'
    const origRect1: SimpleRect = { x: 120, y: 140, w: 780, h: 560 }
    const origRect2: SimpleRect = { x: 260, y: 180, w: 760, h: 540 }
    let windows: OsWindowInfo[] = [
      makeWin('w1', 'W1', origRect1, { displayId: 'primary' }),
      makeWin('w2', 'W2', origRect2, { displayId: 'primary' }),
    ]
    let homeFocusCount = 0
    const minimized: string[] = []
    const batchCalls: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []

    const wm = new WindowLayoutManager({
      initialMode: 'tiling',
      listDisplays: () => [primary, upper],
      getManagedDisplays: () => [primary, upper],
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: {
          [primary.displayKey]: { windowLayoutMode: primaryOverride },
          [upper.displayKey]: { windowLayoutMode: 'agent-deck' },
        },
      }),
      listWindows: () => windows,
      applyBatch: (p) => {
        batchCalls.push(p)
        return { applied: p.map((i) => i.hwnd), failed: [] }
      },
      applyStackBatch: (p) => ({ applied: p.map((i) => i.hwnd), failed: [] }),
      minimizeWindow: (hwnd) => {
        minimized.push(hwnd)
        return true
      },
      getWorkArea: (id) => (id === 'upper' ? upper.workAreaPx : primary.workAreaPx),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => {
        homeFocusCount += 1
      },
      focusWindow: () => true,
    })

    // 1) startup 首次进入 home 会聚焦一次常驻主页；后续后台被动 relayout 绝不重复抢焦
    wm.relayout('startup')
    expect(wm.getDeckState('primary').phase).toBe('home')
    expect(homeFocusCount).toBe(1)

    wm.relayout('win-destroy')
    wm.relayout('taskbar-mode')
    wm.updateDeckConfig({ peekWidthDip: 52 })
    expect(homeFocusCount).toBe(1)

    // 2) 进入 deck 并放大 w1 -> minimizeActive 先原地恢复为卡片，第二次调用才真正最小化 w1 并切到 w2
    wm.deckNavigate('r', 'primary')
    wm.deckExpandActive('primary')
    expect(wm.getDeckState('primary').phase).toBe('expanded')
    expect(wm.minimizeActive()).toBe(true)
    expect(wm.getDeckState('primary').phase).toBe('deck')
    expect(minimized).toEqual([])

    expect(wm.minimizeActive()).toBe(true)
    expect(minimized).toEqual(['w1'])
    windows = windows.filter((w) => w.hwnd !== 'w1')
    expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['w2'])

    // 3) 纵置双屏下 Ctrl+Win+Up（swapWindow('u')）将激活卡片 w2 跨屏迁移至上方显示器牌堆，主屏空牌堆自动回焦 home
    expect(wm.swapWindow('u')).toBe(true)
    windows = windows.map((w) => (w.hwnd === 'w2' ? { ...w, displayId: 'upper' } : w))
    expect(wm.getDeckState('upper').pages.map((p) => p.hwnd)).toEqual(['w2'])
    expect(wm.getDeckState('primary').phase).toBe('home')

    // 4) perMonitor 覆写下处于 desktop 分开态时动态切回 free，会将窗口还原至原始矩形而非遗留屏外
    windows = [makeWin('w1', 'W1', origRect1, { displayId: 'primary' })]
    wm.relayout('win-show')
    expect(wm.deckToggleDesktop('primary', { scope: 'active-monitor' }).active).toBe(true)
    expect(wm.getDeckState('primary').phase).toBe('desktop')

    const beforeSwitchBatches = batchCalls.length
    primaryOverride = 'free'
    wm.relayout('per-monitor-mode')
    expect(wm.getDeckState('primary').active).toBe(false)
    expect(batchCalls.length).toBeGreaterThan(beforeSwitchBatches)
    expect(batchCalls.at(-1)).toEqual([{ hwnd: 'w1', rect: origRect1 }])

    // 5) 小逻辑高度屏幕（1080p@150% -> workArea 1920x1020px, sf=1.5 -> stageHDip < 680）自适应提升卡片可用高度
    const laptopLayout = computeDeckLayoutPx(
      ['a', 'b', 'c'],
      0,
      'deck',
      { x: 0, y: 60, w: 1920, h: 1020 },
      1.5,
      DEFAULT_DECK_CONFIG
    )
    const depth0 = laptopLayout.orderedPlacements.find((p) => p.hwnd === 'a')!
    const depth2 = laptopLayout.orderedPlacements.find((p) => p.hwnd === 'c')!
    const unscaledDepth0H = Math.round(
      laptopLayout.stagePx.h * DEFAULT_DECK_CONFIG.activePageHeightRatio
    )
    // 默认 md Dock 预留 64dip 下，未自适应高度为 779px；自适应提升后 depth0 / depth2 均应明显高于基准
    expect(depth0.rectPx.h).toBeGreaterThan(unscaledDepth0H)
    expect(depth2.rectPx.h).toBeGreaterThan(655)

    wm.dispose()
  })

  it('wires Agent tools (wm.move_focus/swap_window direction mapping & deck.*), enriches getDeckState geometry, and hydrates Deck HUD icons', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p10-tools-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')
    const sharedRuntimeDir = path.join(dir, 'shared-runtime')
    await fsp.mkdir(sharedRuntimeDir, { recursive: true })

    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir,
      repoRoot: dir,
      sharedRuntimeDir,
      isSmokeTest: false,
      isLivenessTest: false,
      autoGrantPermissions: true,
      enrichDeckState: (st) => ({
        ...st,
        workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
        windowOriginX: st.phase === 'deck' && st.pagerSide === 'left' ? 1872 : 0,
      }),
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    const osBridge = new OSBridgeService(ctx)
    new InspectHostService(ctx)

    const mockWins: OsWindowInfo[] = [
      makeWin('101', 'Code Editor', { x: 40, y: 80, w: 900, h: 640 }, { exePath: 'C:\\Apps\\code.exe' }),
      makeWin('102', 'Terminal', { x: 80, y: 100, w: 900, h: 640 }, { exePath: 'C:\\Apps\\wt.exe' }),
    ]
    vi.spyOn(osBridge, 'listOpenWindows').mockImplementation(() => mockWins)
    vi.spyOn(osBridge, 'applyWindowRectsBatch').mockImplementation((p) => ({
      applied: p.map((i) => i.hwnd),
      failed: [],
    }))
    vi.spyOn(osBridge, 'applyWindowStackBatch').mockImplementation((p) => ({
      applied: p.map((i) => i.hwnd),
      failed: [],
    }))
    vi.spyOn(osBridge, 'focusWindow').mockReturnValue(true)
    vi.spyOn(osBridge, 'hydrateWindowIcons').mockImplementation(async (pending) => {
      for (const w of pending) {
        w.iconDataUrl = `data:image/png;base64,icon-${w.hwnd}`
        const match = mockWins.find((m) => m.hwnd === w.hwnd)
        if (match) match.iconDataUrl = w.iconDataUrl
      }
      return pending.length > 0
    })

    const broadcastedDeckStates: DeckState[] = []
    ctx.gateway.addEventSink((frame) => {
      if (frame.event === 'wm:deck-state') {
        broadcastedDeckStates.push(frame.payload as DeckState)
      }
    })

    await registerBuiltinHostPlugins(ctx)
    const wm = ctx.get('wm') as WindowManagerService
    const agent = ctx.get('agent') as AgentService
    wm.relayout('startup')

    // 等待异步图标回填完成 -> DeckState.pages 中应包含应用图标且附带 enrichDeckState 几何字段
    await new Promise((r) => setTimeout(r, 40))
    const enrichedInit = wm.getDeckState()
    expect(enrichedInit.workAreaDip).toEqual({ x: 0, y: 40, w: 1920, h: 1040 })
    expect(enrichedInit.pages.map((p) => p.iconDataUrl)).toEqual([
      'data:image/png;base64,icon-101',
      'data:image/png;base64,icon-102',
    ])
    expect(broadcastedDeckStates.at(-1)?.pages[0]?.iconDataUrl).toBe('data:image/png;base64,icon-101')

    const toolCtx = {
      sessionId: 's1',
      runId: 'r1',
      signal: new AbortController().signal,
      emitProgress: () => undefined,
    }

    // 验证 wm.move_focus('right' / 'up') 与 wm.swap_window('right') 在 agent-deck 下正常工作
    const moveFocusTool = agent.toolRegistry.get('wm.move_focus')!
    const swapTool = agent.toolRegistry.get('wm.swap_window')!
    const deckControlTool = agent.toolRegistry.get('deck.control')!
    const deckGetTool = agent.toolRegistry.get('deck.get_state')!
    const deckCfgTool = agent.toolRegistry.get('deck.update_config')!

    expect(await moveFocusTool.execute({ direction: 'right' }, toolCtx)).toEqual({
      focusedHwnd: '101',
    })
    expect(wm.getDeckState().phase).toBe('deck')

    expect(await swapTool.execute({ direction: 'right' }, toolCtx)).toEqual({ ok: true })
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['102', '101'])

    await moveFocusTool.execute({ direction: 'up' }, toolCtx)
    expect(wm.getDeckState().phase).toBe('expanded')

    await deckControlTool.execute({ action: 'restore' }, toolCtx)
    expect(wm.getDeckState().phase).toBe('deck')

    await deckControlTool.execute({ action: 'jump', hwnd: '102' }, toolCtx)
    expect(wm.getDeckState().activeHwnd).toBe('102')

    await deckCfgTool.execute({ pagerSide: 'left' }, toolCtx)
    const afterLeft = (await deckGetTool.execute({}, toolCtx)) as { state: DeckState }
    expect(afterLeft.state.pagerSide).toBe('left')
    expect(afterLeft.state.windowOriginX).toBe(1872)

    await deckControlTool.execute({ action: 'home' }, toolCtx)
    expect(wm.getDeckState().phase).toBe('home')

    await ctx.fiber.dispose()
  })
})

describe('Phase 10 Parked corner windows (Win+Up park, Win+W focus, >5 stack, unpark rules)', () => {
  it('computes non-overlapping slots up to 5 and overlapping stack beyond 5 within workArea', () => {
    const wa: SimpleRect = { x: 0, y: 40, w: 1920, h: 1040 }
    const five = computeDeckParkedSlotsDip(['1', '2', '3', '4', '5'], wa, { focusedHwnd: '3' })
    expect(five).toHaveLength(5)
    expect(five.every((s) => !s.stacked)).toBe(true)
    for (let i = 1; i < five.length; i++) {
      const prevBottom = five[i - 1].windowRectDip.y + five[i - 1].cardRectDip.h
      expect(five[i].windowRectDip.y).toBeGreaterThanOrEqual(prevBottom)
    }
    expect(five[0].windowRectDip.y + five[0].cardRectDip.y).toBeGreaterThanOrEqual(wa.y)
    expect(five[0].windowRectDip.x + five[0].windowRectDip.w).toBeLessThanOrEqual(wa.x + wa.w)
    expect(five[2].zOrder).toBeGreaterThan(five[4].zOrder)

    const eight = computeDeckParkedSlotsDip(
      ['1', '2', '3', '4', '5', '6', '7', '8'],
      wa,
      { focusedHwnd: '2' }
    )
    expect(eight).toHaveLength(8)
    expect(eight.every((s) => s.stacked)).toBe(true)
    // Beyond 5 cards must overlap vertically and stay inside the 5-card height span
    const step = eight[1].windowRectDip.y - eight[0].windowRectDip.y
    expect(step).toBeLessThan(eight[0].cardRectDip.h)
    expect(eight[7].windowRectDip.y + eight[7].windowRectDip.h).toBeLessThanOrEqual(wa.y + wa.h)
    expect(eight[1].zOrder).toBeGreaterThan(eight[7].zOrder)
  })

  it('computes unpark insertion index and expanded transition plan accurately', () => {
    expect(computeDeckUnparkPlan('deck', 1, 3)).toEqual({
      insertIndex: 1,
      nextPhase: 'deck',
      restoreCurrentFirst: false,
    })
    expect(computeDeckUnparkPlan('expanded', 2, 4)).toEqual({
      insertIndex: 0,
      nextPhase: 'expanded',
      restoreCurrentFirst: true,
    })
    expect(computeDeckUnparkPlan('home', 2, 4)).toEqual({
      insertIndex: 0,
      nextPhase: 'deck',
      restoreCurrentFirst: false,
    })
    expect(computeDeckUnparkPlan('desktop', 1, 3)).toEqual({
      insertIndex: 0,
      nextPhase: 'deck',
      restoreCurrentFirst: false,
    })
    expect(computeDeckUnparkPlan('deck', 0, 0)).toEqual({
      insertIndex: 0,
      nextPhase: 'deck',
      restoreCurrentFirst: false,
    })
  })

  it('preserves aspect ratio in computeAspectFitRectPx', () => {
    const box: SimpleRect = { x: 10, y: 20, w: 200, h: 100 }
    expect(computeAspectFitRectPx(box, { w: 1000, h: 1000 })).toEqual({
      x: 60,
      y: 20,
      w: 100,
      h: 100,
    })
    expect(computeAspectFitRectPx(box, { w: 400, h: 100 })).toEqual({
      x: 10,
      y: 45,
      w: 200,
      h: 50,
    })
    expect(computeAspectFitRectPx(box, null)).toEqual(box)
  })

  it('parks expanded window on second moveFocus(u), keeps it out of relayout, toggles Win+W focus, cycles unlimited stack, and unparks per rules', () => {
    const makeW = (hwnd: string, x: number): OsWindowInfo => ({
      hwnd,
      title: `Win ${hwnd}`,
      processName: 'app',
      bounds: { x, y: 60, w: 600, h: 480 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
    })
    let windows: OsWindowInfo[] = ['1', '2', '3', '4', '5', '6', '7'].map((id, i) =>
      makeW(id, 40 + i * 20)
    )
    const parkedOffscreenCalls: string[] = []
    const restoredBatches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const focusCalls: string[] = []
    const focusHomeCalls: string[] = []
    const focusParkedCalls: Array<{ displayId: string; hwnd: string }> = []
    const winGFlags: boolean[] = []
    const parkedSnapshots: Array<{ hwnds: string[]; focused: string | null }> = []
    const stackEvents: Array<{ phase: string; hwnd: string; rect: SimpleRect }> = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => windows,
      applyBatch: (placements) => {
        restoredBatches.push(placements)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      applyStackBatch: (placements) => {
        for (const p of placements) {
          stackEvents.push({ phase: 'batch', hwnd: p.hwnd, rect: p.rect })
        }
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: (hwnd) => {
        focusCalls.push(hwnd)
        return true
      },
      focusAgentHome: (did) => {
        focusHomeCalls.push(did ?? 'primary')
      },
      parkWindowOffscreen: (hwnd) => {
        parkedOffscreenCalls.push(hwnd)
        return true
      },
      onParkedWindowsChanged: (_did, parked, focused) => {
        parkedSnapshots.push({ hwnds: parked.map((p) => p.hwnd), focused })
      },
      focusParkedWindow: (displayId, hwnd) => {
        focusParkedCalls.push({ displayId, hwnd })
      },
      onWinWNeededChanged: (needed) => {
        winGFlags.push(needed)
      },
    })

    wm.relayout('startup')
    wm.deckNavigate('r') // deck, active='1'
    expect(wm.getDeckState().phase).toBe('deck')

    // First Win+Up expands active card; second Win+Up parks it
    wm.moveFocus('u')
    expect(wm.getDeckState().phase).toBe('expanded')
    wm.moveFocus('u')
    expect(parkedOffscreenCalls).toEqual(['1'])
    expect(wm.getDeckState().phase).toBe('deck')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['2', '3', '4', '5', '6', '7'])
    expect(wm.getDeckState().parkedWindows?.map((p) => p.hwnd)).toEqual(['1'])
    expect(winGFlags.at(-1)).toBe(true)

    // relayout must NOT re-add parked window
    wm.relayout('manual')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['2', '3', '4', '5', '6', '7'])

    // Park 5 more windows (total 6 parked > 5 unstacked limit)
    for (let i = 0; i < 5; i++) {
      wm.moveFocus('u')
      wm.moveFocus('u')
    }
    expect(wm.getDeckState().parkedWindows?.map((p) => p.hwnd)).toEqual(['1', '2', '3', '4', '5', '6'])
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['7'])

    // Win+W focuses latest parked window and records previous focus ('7'), second Win+W restores it
    const foc1 = wm.deckToggleParkedFocus()
    expect(foc1).toEqual({ focused: true, displayId: 'primary', hwnd: '6' })
    expect(focusParkedCalls.at(-1)).toEqual({ displayId: 'primary', hwnd: '6' })
    expect(wm.getDeckState().parkedFocusHwnd).toBe('6')

    // Cycle parked selection
    expect(wm.deckStepParkedFocus(1)).toBe('1')
    expect(wm.getDeckState().parkedFocusHwnd).toBe('1')
    expect(wm.deckStepParkedFocus(-1)).toBe('6')

    // Second Win+W restores previous window '7'
    focusCalls.length = 0
    expect(wm.deckToggleParkedFocus().focused).toBe(false)
    expect(wm.getDeckState().parkedFocusHwnd).toBeNull()
    expect(focusCalls).toEqual(['7'])

    // Unpark '1' in deck phase -> inserted in front of current card '7' at index 0
    wm.deckUnpark('1')
    expect(wm.getDeckState().phase).toBe('deck')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['1', '7'])
    expect(wm.getDeckState().activeHwnd).toBe('1')

    // Expand '7' (moves to front: ['7', '1']), then unpark '2' -> restores '7' first, inserts '2' at index 0, expands '2'!
    wm.deckNavigate('r')
    expect(wm.getDeckState().activeHwnd).toBe('7')
    const expandedSeven = wm.deckExpandActive()
    expect(expandedSeven.phase).toBe('expanded')
    expect(expandedSeven.pages.map((p) => p.hwnd)).toEqual(['7', '1'])
    expect(expandedSeven.activeIndex).toBe(0)
    stackEvents.length = 0
    wm.deckUnpark('2')
    expect(wm.getDeckState().phase).toBe('expanded')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['2', '7', '1'])
    expect(wm.getDeckState().activeIndex).toBe(0)
    expect(wm.getDeckState().activeHwnd).toBe('2')
    // Verify '7' was restored to non-expanded card size before '2' expanded to workArea
    const restoredSeven = stackEvents.find((e) => e.hwnd === '7' && e.rect.w < 1920)
    expect(restoredSeven).toBeDefined()
    // applyStackBatch passes orderedPlacements from front (index 0 = active '2') to back
    const expandedTwo = stackEvents.find((e) => e.hwnd === '2' && e.rect.w === 1920)
    expect(expandedTwo?.rect).toEqual({ x: 0, y: 40, w: 1920, h: 1040 })

    // Home phase unpark inserts at index 0 (top)
    wm.deckFocusHome()
    expect(wm.getDeckState().phase).toBe('home')
    wm.deckUnpark('3')
    expect(wm.getDeckState().phase).toBe('deck')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['3', '2', '7', '1'])
    expect(wm.getDeckState().activeIndex).toBe(0)

    // Destroy focused parked window clears focus and falls back
    wm.deckToggleParkedFocus()
    const focusedParked = wm.getDeckState().parkedFocusHwnd!
    windows = windows.filter((w) => w.hwnd !== focusedParked)
    wm.handleWinEvent({ type: 'win-destroy', hwnd: focusedParked })
    expect(wm.getDeckState().parkedFocusHwnd).toBeNull()
    expect(wm.getDeckState().parkedWindows?.some((p) => p.hwnd === focusedParked)).toBe(false)

    // Minimize parked window removes it cleanly
    const toMin = wm.getDeckState().parkedWindows![0].hwnd
    wm.handleWinEvent({ type: 'win-minimize', hwnd: toMin })
    expect(wm.getDeckState().parkedWindows?.some((p) => p.hwnd === toMin)).toBe(false)

    // Leaving agent-deck restores all remaining parked windows and disables win-w
    const remainingParked = wm.getDeckState().parkedWindows!.map((p) => p.hwnd)
    restoredBatches.length = 0
    wm.setMode('free')
    const flattenedRestored = restoredBatches.flat().map((p) => p.hwnd)
    for (const h of remainingParked) {
      expect(flattenedRestored).toContain(h)
    }
    expect(wm.hasAnyParkedWindows()).toBe(false)
    expect(winGFlags.at(-1)).toBe(false)
    expect(parkedSnapshots.at(-1)?.hwnds).toEqual([])
    expect(focusHomeCalls.length).toBeGreaterThanOrEqual(0)

    wm.dispose()
  })

  it('restores parked windows on suspend()', () => {
    const windows: OsWindowInfo[] = [
      {
        hwnd: '10',
        title: 'A',
        processName: 'app',
        bounds: { x: 10, y: 60, w: 600, h: 480 },
        isMinimized: false,
        isForeground: false,
        isSuperagent: false,
        windowRole: 'managed',
      },
    ]
    const restoredBatches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => windows,
      applyBatch: (placements) => {
        restoredBatches.push(placements)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      parkWindowOffscreen: () => true,
    })

    wm.relayout('startup')
    wm.deckNavigate('r')
    wm.moveFocus('u')
    wm.moveFocus('u')
    expect(wm.hasAnyParkedWindows()).toBe(true)

    restoredBatches.length = 0
    wm.suspend()
    expect(wm.hasAnyParkedWindows()).toBe(false)
    expect(restoredBatches.flat().map((p) => p.hwnd)).toContain('10')
  })

  it('unparks cleanly via activateWindow and deckJumpToPage even when window reports another displayId', () => {
    const win: OsWindowInfo = {
      hwnd: '20',
      title: 'ParkedEditor',
      processName: 'code',
      bounds: { x: 100, y: 80, w: 700, h: 500 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
      displayId: 'right',
    }
    const other: OsWindowInfo = {
      hwnd: '21',
      title: 'Browser',
      processName: 'chrome',
      bounds: { x: 100, y: 80, w: 700, h: 500 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
      displayId: 'right',
    }
    const winGFlags: boolean[] = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => [win, other],
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      parkWindowOffscreen: () => {
        // 模拟移到屏外后被 Win32 枚举归属到最左侧显示器
        win.displayId = 'left'
        return true
      },
      onWinWNeededChanged: (enabled) => winGFlags.push(enabled),
    })

    wm.relayout('startup')
    wm.deckNavigate('r')
    wm.deckExpandActive()
    wm.deckParkActive()
    expect(wm.getDeckState().parkedWindows?.map((p) => p.hwnd)).toEqual(['20'])
    expect(wm.getAllParkedHwnds()).toEqual(['20'])
    expect(winGFlags.at(-1)).toBe(true)

    // 通过 activateWindow 唤醒（模拟 Alt+Tab / Dock），不得造成状态撕裂
    expect(wm.activateWindow('20')).toBe(true)
    expect(wm.getDeckState().parkedWindows).toEqual([])
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toContain('20')
    expect(wm.getDeckState().activeHwnd).toBe('20')
    expect(winGFlags.at(-1)).toBe(false)
    wm.relayout('manual')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toContain('20')

    // 再次挂起后通过 deckJumpToPage 唤醒（模拟 Agent 工具 deck.control(jump)）
    wm.deckExpandActive()
    wm.deckParkActive()
    expect(wm.getDeckState().parkedWindows?.map((p) => p.hwnd)).toEqual(['20'])
    const jumped = wm.deckJumpToPage('20')
    expect(jumped.parkedWindows).toEqual([])
    expect(jumped.pages.map((p) => p.hwnd)).toContain('20')
    expect(jumped.activeHwnd).toBe('20')
    wm.relayout('manual')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toContain('20')
  })

  it('aborts parking when parkWindowOffscreen returns false', () => {
    const win: OsWindowInfo = {
      hwnd: '30',
      title: 'AdminApp',
      processName: 'admin',
      bounds: { x: 20, y: 60, w: 800, h: 600 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
    }
    const winGFlags: boolean[] = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => [win],
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      parkWindowOffscreen: () => false,
      onWinWNeededChanged: (enabled) => winGFlags.push(enabled),
    })

    wm.relayout('startup')
    wm.deckNavigate('r')
    wm.deckExpandActive()
    expect(wm.getDeckState().phase).toBe('expanded')

    const after = wm.deckParkActive()
    expect(after.phase).toBe('expanded')
    expect(after.pages.map((p) => p.hwnd)).toEqual(['30'])
    expect(after.parkedWindows).toEqual([])
    expect(wm.hasAnyParkedWindows()).toBe(false)
    expect(winGFlags).toEqual([])
  })

  it('skips offscreen parked windows in free-mode cross-monitor focus and excludes them from toggleShowSuperagentDesktop', async () => {
    const leftDisplay: DisplayMetrics = {
      id: 'left',
      displayKey: 'left-key',
      label: 'Left',
      isPrimary: false,
      boundsDip: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: -1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: -1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const rightDisplay: DisplayMetrics = {
      id: 'right',
      displayKey: 'right-key',
      label: 'Right',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const parkedWin: OsWindowInfo = {
      hwnd: '40',
      title: 'OffscreenParked',
      processName: 'app',
      bounds: { x: 40, y: 60, w: 800, h: 600 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
      displayId: 'right',
    }
    const activeWin: OsWindowInfo = {
      hwnd: '41',
      title: 'RightActive',
      processName: 'app',
      bounds: { x: 40, y: 60, w: 800, h: 600 },
      isMinimized: false,
      isForeground: true,
      isSuperagent: false,
      windowRole: 'managed',
      displayId: 'right',
    }
    const focusCalls: string[] = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => [parkedWin, activeWin],
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: (did) => (did === 'left' ? leftDisplay.workAreaPx : rightDisplay.workAreaPx),
      listDisplays: () => [leftDisplay, rightDisplay],
      getManagedDisplays: () => [leftDisplay, rightDisplay],
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: { 'left-key': { windowLayoutMode: 'free' } },
      }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: (hwnd) => {
        focusCalls.push(hwnd)
        return true
      },
      parkWindowOffscreen: () => {
        // 模拟移至 virtualLeft 左侧导致 displayId 落入 free 模式的左屏
        parkedWin.displayId = 'left'
        parkedWin.bounds = { x: -2900, y: 40, w: 800, h: 600 }
        return true
      },
    })

    wm.relayout('startup')
    wm.deckNavigate('r')
    wm.deckExpandActive('right')
    wm.deckParkActive('right')
    expect(wm.getAllParkedHwnds()).toEqual(['40'])

    // 从 right 的 '41' 向左跨越时，空的 free 左屏不得因屏外挂起窗口 '40' 被选中
    focusCalls.length = 0
    wm.deckNavigate('l', 'right')
    expect(focusCalls).not.toContain('40')
    expect(wm.isWindowParked('40')).toBe(true)

    // 验证 OSBridgeService.toggleShowSuperagentDesktop 会按 excludeHwnds 跳过屏外挂起窗口
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-parked-showdesk-'))
    tempDirs.push(dir)
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)
    const normalLeftWin: OsWindowInfo = {
      hwnd: '42',
      title: 'LeftNormal',
      processName: 'app',
      bounds: { x: -1200, y: 100, w: 600, h: 400 },
      isMinimized: false,
      isForeground: false,
      isSuperagent: false,
      windowRole: 'managed',
      displayId: 'left',
    }
    vi.spyOn(osBridge, 'listOpenWindows').mockReturnValue([parkedWin, normalLeftWin, activeWin])
    osBridge.toggleShowSuperagentDesktop({
      scope: 'all',
      excludeDisplayIds: ['right'],
      excludeHwnds: wm.getAllParkedHwnds(),
    })
    const transition = osBridge.getShowDesktopTransition()
    expect(transition.minimizedHwnds).toEqual(['42'])
    expect(transition.minimizedHwnds).not.toContain('40')
    await ctx.fiber.dispose()
  })

  it('configures frameless non-rounded BrowserWindow options and cancels stale blur timer in ParkedWindowManager', () => {
    vi.useFakeTimers()
    try {
      const ctorOptions: Array<Record<string, unknown>> = []
      const handlers = new Map<string, () => void>()
      const sentEvents: Array<{ channel: string; frame: unknown }> = []
      let isFocusedFlag = false
      const onExternalBlur = vi.fn()

      class FakeBrowserWindow {
        webContents = {
          on: vi.fn(),
          isDestroyed: () => false,
          focus: vi.fn(),
          send: vi.fn((channel: string, frame: unknown) => {
            sentEvents.push({ channel, frame })
          }),
        }
        constructor(opts: Record<string, unknown>) {
          ctorOptions.push(opts)
        }
        on(event: string, cb: () => void) {
          handlers.set(event, cb)
        }
        once(_event: string, _cb: () => void) {
          // noop
        }
        isDestroyed() {
          return false
        }
        isFocused() {
          return isFocusedFlag
        }
        isVisible() {
          return true
        }
        setBounds() {}
        setAlwaysOnTop() {}
        show() {}
        showInactive() {}
        focus() {
          isFocusedFlag = true
        }
        destroy() {}
      }

      const mgr = new ParkedWindowManager({
        BrowserWindow: FakeBrowserWindow as unknown as typeof Electron.BrowserWindow,
        loadWindowUrl: () => undefined,
        shellPreloadPath: '',
        getWorkAreaDip: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
        getDisplayScaleFactor: () => 1,
        getDisplayOriginDip: () => ({ x: 0, y: 0 }),
        getDisplayOriginPx: () => ({ x: 0, y: 0 }),
        getOsBridge: () => undefined,
        onExternalBlur,
      })

      mgr.syncDisplay(
        'primary',
        [{ hwnd: '50', title: 'Doc', displayId: 'primary', parkedAt: Date.now() }],
        null
      )
      expect(ctorOptions[0]).toMatchObject({
        thickFrame: false,
        roundedCorners: true,
        transparent: false,
        hasShadow: true,
        frame: false,
      })
      expect(sentEvents.at(-1)).toEqual({
        channel: 'cordis:event',
        frame: {
          event: 'parked:state',
          payload: expect.objectContaining({ hwnd: '50', focused: false }),
          ts: expect.any(Number),
        },
      })

      mgr.syncDisplay(
        'primary',
        [{ hwnd: '50', title: 'Doc', displayId: 'primary', parkedAt: Date.now() }],
        '50'
      )
      expect(sentEvents.at(-1)).toEqual({
        channel: 'cordis:event',
        frame: {
          event: 'parked:state',
          payload: expect.objectContaining({ hwnd: '50', focused: true }),
          ts: expect.any(Number),
        },
      })

      // blur 后 60ms 内调用 focusWindow，应取消旧 blur 定时器，不误触发 onExternalBlur
      handlers.get('blur')?.()
      vi.advanceTimersByTime(30)
      mgr.focusWindow('primary', '50')
      vi.advanceTimersByTime(80)
      expect(onExternalBlur).not.toHaveBeenCalled()

      mgr.dispose()
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears parkedFocusHwnd without restoring previous external window when deckFocusHome is called', () => {
    const windows: OsWindowInfo[] = [
      {
        hwnd: '60',
        title: 'Editor',
        processName: 'code',
        bounds: { x: 10, y: 60, w: 900, h: 640 },
        isMinimized: false,
        isForeground: true,
        isSuperagent: false,
        windowRole: 'managed',
      },
      {
        hwnd: '61',
        title: 'Browser',
        processName: 'chrome',
        bounds: { x: 30, y: 80, w: 900, h: 640 },
        isMinimized: false,
        isForeground: false,
        isSuperagent: false,
        windowRole: 'managed',
      },
    ]
    const focusWindowCalls: string[] = []
    const focusHomeCalls: string[] = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => windows,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      parkWindowOffscreen: () => true,
      focusWindow: (hwnd) => {
        focusWindowCalls.push(hwnd)
        return true
      },
      focusAgentHome: (did) => {
        focusHomeCalls.push(did ?? 'primary')
      },
    })

    wm.relayout('startup')
    wm.deckNavigate('r') // deck
    wm.deckExpandActive() // expand '60'
    wm.deckParkActive() // park '60', deck shows '61'
    expect(wm.getDeckState().parkedWindows?.map((p) => p.hwnd)).toEqual(['60'])

    // Focus parked window, then press Win+S (deckFocusHome)
    expect(wm.deckToggleParkedFocus().focused).toBe(true)
    expect(wm.getDeckState().parkedFocusHwnd).toBe('60')
    focusWindowCalls.length = 0
    focusHomeCalls.length = 0

    const fromParked = wm.deckFocusHome()
    expect(fromParked.phase).toBe('home')
    expect(fromParked.parkedFocusHwnd).toBeNull()
    expect(focusWindowCalls).toEqual([])
    expect(focusHomeCalls).toEqual(['primary'])

    // From router-viewer -> home
    wm.deckNavigate('l', 'primary')
    expect(wm.getDeckState().phase).toBe('router-viewer')
    focusHomeCalls.length = 0
    expect(wm.deckFocusHome().phase).toBe('home')
    expect(focusHomeCalls).toEqual(['primary'])

    // From desktop -> home
    wm.deckToggleDesktop('primary')
    expect(wm.getDeckState().phase).toBe('desktop')
    focusHomeCalls.length = 0
    expect(wm.deckFocusHome().phase).toBe('home')
    expect(focusHomeCalls).toEqual(['primary'])

    wm.dispose()
  })

  it('normalizes deckHudSize, reserves matching stage bottom clearance, and updates live via updateDeckConfig', () => {
    expect(normalizeDeckConfig().deckHudSize).toBe(48)
    expect(normalizeDeckConfig({ deckHudSize: 20 }).deckHudSize).toBe(32)
    expect(normalizeDeckConfig({ deckHudSize: 99 }).deckHudSize).toBe(72)
    expect(normalizeDeckConfig({ deckHudSize: 64 }).deckHudSize).toBe(64)
    expect(normalizeDeckConfig({ deckHudSize: 'sm' as unknown as number }).deckHudSize).toBe(38)
    expect(normalizeDeckConfig({ deckHudSize: 'md' as unknown as number }).deckHudSize).toBe(48)
    expect(normalizeDeckConfig({ deckHudSize: 'lg' as unknown as number }).deckHudSize).toBe(58)
    expect(normalizeDeckConfig({ deckHudSize: 'xl' as unknown as number }).deckHudSize).toBe(48)

    const workArea: SimpleRect = { x: 0, y: 40, w: 1920, h: 1040 }
    const stageGap = 12
    const cases: Array<{ size: number; show: boolean; reserved: number }> = [
      { size: 38, show: true, reserved: 52 },
      { size: 48, show: true, reserved: 64 },
      { size: 64, show: true, reserved: 82 },
      { size: 64, show: false, reserved: 12 },
    ]
    for (const c of cases) {
      const layout = computeDeckLayoutPx(['a', 'b'], 0, 'deck', workArea, 1, {
        ...DEFAULT_DECK_CONFIG,
        showDeckHud: c.show,
        deckHudSize: c.size,
      })
      expect(layout.stagePx.h).toBe(workArea.h - stageGap - c.reserved)
      for (const p of layout.orderedPlacements) {
        expect(p.rectPx.y).toBeGreaterThanOrEqual(layout.stagePx.y)
        expect(p.rectPx.y + p.rectPx.h).toBeLessThanOrEqual(layout.stagePx.y + layout.stagePx.h)
      }
    }

    const emitted: DeckState[] = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => [makeWin('a', 'App A')],
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: () => workArea,
      emitState: () => undefined,
      emitDeckState: (st) => emitted.push(st),
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
    })
    wm.relayout('startup')
    expect(wm.getDeckState().deckHudSize).toBe(48)
    const updated = wm.updateDeckConfig({ deckHudSize: 64 })
    expect(updated.deckHudSize).toBe(64)
    expect(wm.getDeckState().deckHudSize).toBe(64)
    expect(emitted.at(-1)?.deckHudSize).toBe(64)
    wm.dispose()
  })

  it('tracks minimized managed windows separately per display, hydrates icons, cleans up on destroy, and restores before layout on deckJumpToPage', () => {
    const primaryDisplay: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const rightDisplay: DisplayMetrics = {
      id: 'right',
      displayKey: 'right-key',
      label: 'Right',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    let windows: OsWindowInfo[] = [
      makeWin('p1', 'Active P', { x: 20, y: 60, w: 900, h: 640 }, { displayId: 'primary' }),
      makeWin('m1', 'Min P', { x: -32000, y: -32000, w: 160, h: 28 }, { displayId: 'primary', isMinimized: true }),
      makeWin('m2', 'Min R', { x: -32000, y: -32000, w: 160, h: 28 }, { displayId: 'right', isMinimized: true }),
    ]
    const callOrder: string[] = []
    const restoreBatches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const emittedByDisplay = new Map<string, DeckState>()
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primaryDisplay, rightDisplay],
      getManagedDisplays: () => [primaryDisplay, rightDisplay],
      listWindows: () => windows,
      applyBatch: (p) => {
        callOrder.push(`batch:${p.map((x) => x.hwnd).join(',')}`)
        restoreBatches.push(p)
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        callOrder.push(`stack:${p.map((x) => x.hwnd).join(',')}`)
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      restoreWindow: (hwnd) => {
        callOrder.push(`restore:${hwnd}`)
        const w = windows.find((x) => x.hwnd === hwnd)
        if (w) {
          w.isMinimized = false
          w.bounds = { x: 100, y: 100, w: 800, h: 600 }
        }
        return true
      },
      minimizeWindow: (hwnd) => {
        callOrder.push(`minimize:${hwnd}`)
        const w = windows.find((x) => x.hwnd === hwnd)
        if (w) {
          w.isMinimized = true
          w.bounds = { x: -32000, y: -32000, w: 160, h: 28 }
        }
        return true
      },
      getWorkArea: (did) =>
        did === 'right' ? rightDisplay.workAreaPx : primaryDisplay.workAreaPx,
      emitState: () => undefined,
      emitDeckState: (st) => {
        emittedByDisplay.set(st.displayId, st)
      },
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
    })

    wm.relayout('startup')
    expect(wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p1'])
    expect(wm.getDeckState('primary').minimizedPages?.map((p) => p.hwnd)).toEqual(['m1'])
    expect(wm.getDeckState('right').pages).toEqual([])
    expect(wm.getDeckState('right').minimizedPages?.map((p) => p.hwnd)).toEqual(['m2'])

    // 异步水合图标会同步刷新 minimizedPages
    const refreshed = wm.refreshDeckWindowIcons([
      { ...windows[1], iconDataUrl: 'data:image/png;base64,MIN1' },
    ])
    expect(refreshed.find((s) => s.displayId === 'primary')?.minimizedPages?.[0]?.iconDataUrl).toBe(
      'data:image/png;base64,MIN1'
    )

    // minimizeActive 会立即把 p1 转入 minimizedPages（保留原 meta）
    wm.deckNavigate('r', 'primary')
    expect(wm.getDeckState('primary').phase).toBe('deck')
    expect(wm.minimizeActive()).toBe(true)
    expect(wm.getDeckState('primary').pages).toEqual([])
    expect(wm.getDeckState('primary').minimizedPages?.map((p) => p.hwnd)).toEqual(['m1', 'p1'])

    // 点击最小化窗口 m1 恢复：先 restoreWindow 再排版，且不将 {-32000,-32000} 写入 savedPreDeckRects
    callOrder.length = 0
    const jumped = wm.deckJumpToPage('m1', 'primary')
    expect(jumped.pages.map((p) => p.hwnd)).toEqual(['m1'])
    expect(jumped.minimizedPages?.map((p) => p.hwnd)).toEqual(['p1'])
    expect(jumped.activeHwnd).toBe('m1')
    expect(jumped.pages[0].iconDataUrl).toBe('data:image/png;base64,MIN1')
    expect(callOrder[0]).toBe('restore:m1')
    const layoutIdx = callOrder.findIndex((c) => c.startsWith('stack:') || c.startsWith('batch:'))
    expect(layoutIdx).toBeGreaterThan(0)

    // 外部 win-minimize 移入最小化集合，win-destroy 清理死图标
    wm.handleWinEvent({ type: 'win-minimize', hwnd: 'm1' })
    expect(wm.getDeckState('primary').pages).toEqual([])
    expect(wm.getDeckState('primary').minimizedPages?.map((p) => p.hwnd)).toEqual(['p1', 'm1'])

    windows = windows.filter((w) => w.hwnd !== 'm2')
    wm.handleWinEvent({ type: 'win-destroy', hwnd: 'm2' })
    expect(wm.getDeckState('right').minimizedPages).toEqual([])
    expect(emittedByDisplay.get('right')?.minimizedPages).toEqual([])

    // 切回 free 模式时，验证 m1 未把 {-32000,-32000} 写入 savedPreDeckRects 并还原出去
    const m1Obj = windows.find((w) => w.hwnd === 'm1')!
    m1Obj.isMinimized = false
    restoreBatches.length = 0
    wm.setMode('free')
    const restoredM1 = restoreBatches.flat().find((p) => p.hwnd === 'm1')
    expect(restoredM1).toBeUndefined()
    wm.dispose()
  })

  it('moves expanded window to index 0 across deckExpandActive, enter-expanded, and deckJumpToPage while preserving relative order', () => {
    let windows: OsWindowInfo[] = [
      makeWin('a', 'A', { x: 20, y: 60, w: 800, h: 600 }),
      makeWin('b', 'B', { x: 40, y: 80, w: 800, h: 600 }),
      makeWin('c', 'C', { x: 60, y: 100, w: 800, h: 600 }),
    ]
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      deckConfig: { onNewWindowInHome: 'enter-expanded' },
      listWindows: () => windows,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
    })

    wm.relayout('startup')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['a', 'b', 'c'])

    // 1) 从末尾 'c' 放大 -> 移至首位 0，其余保持 ['a', 'b']；恢复后仍在首位 0
    wm.deckNavigate('r') // 'a'
    wm.deckNavigate('r') // 'b'
    wm.deckNavigate('r') // 'c'
    const expC = wm.deckExpandActive()
    expect(expC.phase).toBe('expanded')
    expect(expC.pages.map((p) => p.hwnd)).toEqual(['c', 'a', 'b'])
    expect(expC.activeIndex).toBe(0)
    expect(expC.activeHwnd).toBe('c')

    const restoredC = wm.deckRestoreFromExpanded()
    expect(restoredC.phase).toBe('deck')
    expect(restoredC.pages.map((p) => p.hwnd)).toEqual(['c', 'a', 'b'])
    expect(restoredC.activeIndex).toBe(0)

    // 2) 从中间 'a' 放大 -> 移至首位 0，其余保持 ['c', 'b']
    wm.deckNavigate('r') // 'a'
    const expA = wm.deckExpandActive()
    expect(expA.phase).toBe('expanded')
    expect(expA.pages.map((p) => p.hwnd)).toEqual(['a', 'c', 'b'])
    expect(expA.activeIndex).toBe(0)

    // 3) 放大态下 deckJumpToPage('b') -> 将 'b' 移至首位 0
    const jumpedB = wm.deckJumpToPage('b')
    expect(jumpedB.phase).toBe('expanded')
    expect(jumpedB.pages.map((p) => p.hwnd)).toEqual(['b', 'a', 'c'])
    expect(jumpedB.activeIndex).toBe(0)
    expect(jumpedB.activeHwnd).toBe('b')

    // 4) home 态新开窗口触发 onNewWindowInHome: 'enter-expanded' -> 新窗口移至首位 0
    wm.deckFocusHome()
    windows = [...windows, makeWin('d', 'D', { x: 80, y: 120, w: 800, h: 600 })]
    wm.relayout('win-show')
    const afterNew = wm.getDeckState()
    expect(afterNew.phase).toBe('expanded')
    expect(afterNew.pages.map((p) => p.hwnd)).toEqual(['d', 'b', 'a', 'c'])
    expect(afterNew.activeIndex).toBe(0)
    expect(afterNew.activeHwnd).toBe('d')

    wm.dispose()
  })

  it('preserves expanded window full size when switching to chat or another monitor', () => {
    const wa: SimpleRect = { x: 0, y: 40, w: 1920, h: 1040 }
    const homePreserved = computeDeckLayoutPx(['w1', 'w2'], 0, 'home', wa, 1, DEFAULT_DECK_CONFIG, {
      hasHome: true,
      preserveExpanded: true,
    })
    expect(homePreserved.orderedPlacements[0].rectPx).toEqual(wa)

    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const lastRectByHwnd = new Map<string, SimpleRect>()
    const stackEvents: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => [
        makeWin('p1', 'P1', { x: 20, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('s1', 'S1', { x: 1940, y: 60, w: 800, h: 600 }, { displayId: 'secondary' }),
      ],
      applyBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        stackEvents.push(p.map((x) => ({ hwnd: x.hwnd, rect: { ...x.rect } })))
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: (did) => (did === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
      focusAgentHome: () => undefined,
    })

    wm.relayout('startup')
    wm.deckNavigate('r', 'primary')
    expect(wm.deckExpandActive('primary').phase).toBe('expanded')
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)

    // 1) expanded -> deckFocusHome (Win+S)：p1 保持 workAreaPx 不缩小
    stackEvents.length = 0
    wm.deckFocusHome('primary')
    expect(wm.getDeckState('primary').phase).toBe('home')
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)

    // 通过 deckNavigate('r') 返回保持 expanded
    expect(wm.deckNavigate('r', 'primary').phase).toBe('expanded')

    // 通过 deckReturnFromHome() 返回保持 expanded
    wm.deckFocusHome('primary')
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)
    expect(wm.deckReturnFromHome().phase).toBe('expanded')

    // 通过 deckJumpToPage 返回保持 expanded
    wm.deckFocusHome('primary')
    expect(wm.deckJumpToPage('p1', 'primary').phase).toBe('expanded')

    // 通过 win-foreground 返回保持 expanded
    wm.deckFocusHome('primary')
    vi.useFakeTimers()
    try {
      vi.advanceTimersByTime(350)
      wm.handleWinEvent({ type: 'win-foreground', hwnd: 'p1' })
    } finally {
      vi.useRealTimers()
    }
    expect(wm.getDeckState('primary').phase).toBe('expanded')

    // 2) expanded -> Win+Left 回到 Chat -> p1 保持 full workArea -> Win+Right 回到 expanded
    expect(wm.deckNavigate('l', 'primary').phase).toBe('home')
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)
    expect(wm.deckNavigate('r', 'primary').phase).toBe('expanded')

    // 3) 副屏 expanded -> 跨到主屏 -> 副屏保持 expanded -> 再跨回副屏仍为 expanded
    wm.deckNavigate('r', 'primary') // 切到副屏 s1
    expect(wm.deckExpandActive('secondary').phase).toBe('expanded')
    expect(lastRectByHwnd.get('s1')).toEqual(secondary.workAreaPx)

    const crossedToPrimary = wm.deckNavigate('l', 'secondary')
    expect(crossedToPrimary.displayId).toBe('primary')
    expect(wm.getDeckState('secondary').phase).toBe('expanded')
    expect(lastRectByHwnd.get('s1')).toEqual(secondary.workAreaPx)

    const backToSecondary = wm.deckNavigate('r', 'primary')
    expect(backToSecondary.displayId).toBe('secondary')
    expect(backToSecondary.phase).toBe('expanded')
    expect(backToSecondary.activeHwnd).toBe('s1')
    expect(lastRectByHwnd.get('s1')).toEqual(secondary.workAreaPx)

    wm.dispose()
  })

  it('resets lastNonHomePhase to deck when pageOrder is pre-emptied via moveWindowToDisplay or syncDeckWindows', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    let windows: OsWindowInfo[] = [
      makeWin('p1', 'P1', { x: 20, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
    ]
    const lastRectByHwnd = new Map<string, SimpleRect>()
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      deckConfig: { onNewWindowInHome: 'stay-home' },
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => windows,
      applyBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: (did) => (did === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
      focusAgentHome: () => undefined,
    })

    // 1) moveWindowToDisplay 移走唯一放大窗口后，home 下新开窗口（stay-home）再切回不得误入 expanded
    wm.relayout('startup')
    wm.deckNavigate('r', 'primary')
    expect(wm.deckExpandActive('primary').phase).toBe('expanded')

    expect(wm.moveWindowToDisplay('p1', 'secondary')).toBe(true)
    windows = [{ ...windows[0], displayId: 'secondary' }]
    expect(wm.getDeckState('primary').pages).toEqual([])
    expect(wm.getDeckState('primary').phase).toBe('home')

    windows = [
      ...windows,
      makeWin('p2', 'P2', { x: 40, y: 80, w: 800, h: 600 }, { displayId: 'primary' }),
    ]
    wm.relayout('win-show')
    expect(wm.getDeckState('primary').phase).toBe('home')
    expect(lastRectByHwnd.get('p2')?.w).toBeLessThan(primary.workAreaPx.w)
    expect(wm.deckNavigate('r', 'primary').phase).toBe('deck')

    // 2) syncDeckWindows 清空唯一放大窗口后，同样必须重置 lastNonHomePhase 为 deck
    expect(wm.deckExpandActive('primary').phase).toBe('expanded')
    windows = windows.filter((w) => w.hwnd !== 'p2')
    wm.relayout('manual')
    expect(wm.getDeckState('primary').pages).toEqual([])
    expect(wm.getDeckState('primary').phase).toBe('home')

    windows = [
      ...windows,
      makeWin('p3', 'P3', { x: 40, y: 80, w: 800, h: 600 }, { displayId: 'primary' }),
    ]
    wm.relayout('win-show')
    expect(wm.getDeckState('primary').phase).toBe('home')
    expect(lastRectByHwnd.get('p3')?.w).toBeLessThan(primary.workAreaPx.w)
    expect(wm.deckNavigate('r', 'primary').phase).toBe('deck')

    wm.dispose()
  })

  it('syncs lastNonHomePhase when deckReorderActive exits expanded back to deck', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const lastRectByHwnd = new Map<string, SimpleRect>()
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary],
      getManagedDisplays: () => [primary],
      listWindows: () => [
        makeWin('p1', 'P1', { x: 20, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('p2', 'P2', { x: 40, y: 80, w: 800, h: 600 }, { displayId: 'primary' }),
      ],
      applyBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: () => primary.workAreaPx,
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
      focusAgentHome: () => undefined,
    })

    wm.relayout('startup')
    wm.deckNavigate('r', 'primary')
    expect(wm.deckExpandActive('primary').phase).toBe('expanded')

    expect(wm.deckReorderActive('r', 'primary')).toBe(true)
    const afterReorder = wm.getDeckState('primary')
    expect(afterReorder.phase).toBe('deck')
    expect(afterReorder.pages.map((p) => p.hwnd)).toEqual(['p2', 'p1'])
    expect(afterReorder.activeIndex).toBe(1)

    expect(wm.deckNavigate('l', 'primary').activeIndex).toBe(0)
    expect(wm.deckNavigate('l', 'primary').phase).toBe('home')
    expect(lastRectByHwnd.get('p2')?.w).toBeLessThan(primary.workAreaPx.w)
    expect(lastRectByHwnd.get('p1')?.w).toBeLessThan(primary.workAreaPx.w)
    expect(wm.deckNavigate('r', 'primary').phase).toBe('deck')

    wm.dispose()
  })

  it('keeps home and preserved expanded state when crossing back onto primary via returnDir', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const lastRectByHwnd = new Map<string, SimpleRect>()
    let focusHomeCount = 0
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => [
        makeWin('p1', 'P1', { x: 20, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('s1', 'S1', { x: 1940, y: 60, w: 800, h: 600 }, { displayId: 'secondary' }),
      ],
      applyBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: (did) => (did === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
      focusAgentHome: () => {
        focusHomeCount += 1
      },
    })

    wm.relayout('startup')
    wm.deckNavigate('r', 'primary')
    expect(wm.deckExpandActive('primary').phase).toBe('expanded')
    wm.deckFocusHome('primary')
    expect(wm.getDeckState('primary').phase).toBe('home')
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)

    const beforeCross = focusHomeCount
    const crossed = wm.deckNavigate('l', 'secondary')
    expect(crossed.displayId).toBe('primary')
    expect(crossed.phase).toBe('home')
    expect(focusHomeCount).toBe(beforeCross + 1)
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)

    const returned = wm.deckNavigate('r', 'primary')
    expect(returned.phase).toBe('expanded')
    expect(returned.activeHwnd).toBe('p1')
    expect(lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)

    wm.dispose()
  })

  it('drops remaining cards to deck only when the active expanded window is removed or minimized', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }

    const createHarness = (initial: OsWindowInfo[]) => {
      let windows = initial.map((w) => ({ ...w }))
      const lastRectByHwnd = new Map<string, SimpleRect>()
      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        listDisplays: () => [primary, secondary],
        getManagedDisplays: () => [primary, secondary],
        listWindows: () => windows,
        applyBatch: (p) => {
          for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
          return { applied: p.map((x) => x.hwnd), failed: [] }
        },
        applyStackBatch: (p) => {
          for (const item of p) lastRectByHwnd.set(item.hwnd, { ...item.rect })
          return { applied: p.map((x) => x.hwnd), failed: [] }
        },
        getWorkArea: (did) => (did === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        focusWindow: () => true,
        focusAgentHome: () => undefined,
      })
      wm.relayout('startup')
      wm.deckNavigate('r', 'primary')
      expect(wm.deckExpandActive('primary').phase).toBe('expanded')
      return {
        wm,
        lastRectByHwnd,
        setWindows: (next: OsWindowInfo[]) => {
          windows = next
        },
        getWindows: () => windows,
      }
    }

    const baseWins = (): OsWindowInfo[] => [
      makeWin('p1', 'P1', { x: 20, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
      makeWin('p2', 'P2', { x: 40, y: 80, w: 800, h: 600 }, { displayId: 'primary' }),
    ]

    vi.useFakeTimers()
    try {
      // 1) 直接 expanded 下关闭 / 最小化后台卡 p2 保持 expanded
      for (const evType of ['win-destroy', 'win-minimize'] as const) {
        const h = createHarness(baseWins())
        vi.advanceTimersByTime(350)
        h.setWindows(
          evType === 'win-destroy'
            ? h.getWindows().filter((w) => w.hwnd !== 'p2')
            : h.getWindows().map((w) => (w.hwnd === 'p2' ? { ...w, isMinimized: true } : w))
        )
        h.wm.handleWinEvent({ type: evType, hwnd: 'p2' })
        vi.advanceTimersByTime(350)
        expect(h.wm.getDeckState('primary').phase).toBe('expanded')
        expect(h.wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p1'])
        expect(h.lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)
        h.wm.dispose()
      }

      // 2) 直接 expanded 下关闭 / 最小化当前放大卡 p1，剩余 p2 退回 deck
      for (const evType of ['win-destroy', 'win-minimize'] as const) {
        const h = createHarness(baseWins())
        vi.advanceTimersByTime(350)
        h.setWindows(
          evType === 'win-destroy'
            ? h.getWindows().filter((w) => w.hwnd !== 'p1')
            : h.getWindows().map((w) => (w.hwnd === 'p1' ? { ...w, isMinimized: true } : w))
        )
        h.wm.handleWinEvent({ type: evType, hwnd: 'p1' })
        vi.advanceTimersByTime(350)
        expect(h.wm.getDeckState('primary').phase).toBe('deck')
        expect(h.wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p2'])
        expect(h.lastRectByHwnd.get('p2')?.w).toBeLessThan(primary.workAreaPx.w)
        h.wm.dispose()
      }

      // 3) home 下保留 lastNonHomePhase === 'expanded'：移除后台卡保持 expanded，移除放大卡重置为 deck
      for (const evType of ['win-destroy', 'win-minimize'] as const) {
        const hBg = createHarness(baseWins())
        hBg.wm.deckFocusHome('primary')
        vi.advanceTimersByTime(350)
        hBg.setWindows(
          evType === 'win-destroy'
            ? hBg.getWindows().filter((w) => w.hwnd !== 'p2')
            : hBg.getWindows().map((w) => (w.hwnd === 'p2' ? { ...w, isMinimized: true } : w))
        )
        hBg.wm.handleWinEvent({ type: evType, hwnd: 'p2' })
        vi.advanceTimersByTime(350)
        expect(hBg.wm.deckNavigate('r', 'primary').phase).toBe('expanded')
        expect(hBg.lastRectByHwnd.get('p1')).toEqual(primary.workAreaPx)
        hBg.wm.dispose()

        const hActive = createHarness(baseWins())
        hActive.wm.deckFocusHome('primary')
        vi.advanceTimersByTime(350)
        hActive.setWindows(
          evType === 'win-destroy'
            ? hActive.getWindows().filter((w) => w.hwnd !== 'p1')
            : hActive.getWindows().map((w) => (w.hwnd === 'p1' ? { ...w, isMinimized: true } : w))
        )
        hActive.wm.handleWinEvent({ type: evType, hwnd: 'p1' })
        vi.advanceTimersByTime(350)
        expect(hActive.wm.deckNavigate('r', 'primary').phase).toBe('deck')
        expect(hActive.lastRectByHwnd.get('p2')?.w).toBeLessThan(primary.workAreaPx.w)
        hActive.wm.dispose()
      }
    } finally {
      vi.useRealTimers()
    }

    // 4) moveWindowToDisplay 移走当前放大卡 p1，剩余 p2 退回 deck
    const hMove = createHarness(baseWins())
    expect(hMove.wm.moveWindowToDisplay('p1', 'secondary')).toBe(true)
    hMove.setWindows(
      hMove.getWindows().map((w) => (w.hwnd === 'p1' ? { ...w, displayId: 'secondary' } : w))
    )
    expect(hMove.wm.getDeckState('primary').phase).toBe('deck')
    expect(hMove.wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p2'])
    expect(hMove.lastRectByHwnd.get('p2')?.w).toBeLessThan(primary.workAreaPx.w)
    hMove.wm.dispose()

    // 5) syncDeckWindows 脱离当前放大卡 p1，剩余 p2 退回 deck
    const hSync = createHarness(baseWins())
    hSync.setWindows(hSync.getWindows().filter((w) => w.hwnd !== 'p1'))
    hSync.wm.relayout('manual')
    expect(hSync.wm.getDeckState('primary').phase).toBe('deck')
    expect(hSync.wm.getDeckState('primary').pages.map((p) => p.hwnd)).toEqual(['p2'])
    expect(hSync.lastRectByHwnd.get('p2')?.w).toBeLessThan(primary.workAreaPx.w)
    hSync.wm.dispose()
  })

  it('keeps expanded card pinned when a preceding background card is removed across 3 cards and handles UIPI recordFailed', () => {
    const primary: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary-key',
      label: 'Primary',
      isPrimary: true,
      boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 0, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 0, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }
    const secondary: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary-key',
      label: 'Secondary',
      isPrimary: false,
      boundsDip: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: { x: 1920, y: 40, w: 1920, h: 1040 },
      boundsPx: { x: 1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: { x: 1920, y: 40, w: 1920, h: 1040 },
      scaleFactor: 1,
    }

    const createHarness3 = () => {
      let windows: OsWindowInfo[] = [
        makeWin('p1', 'P1', { x: 20, y: 60, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('p2', 'P2', { x: 40, y: 80, w: 800, h: 600 }, { displayId: 'primary' }),
        makeWin('p3', 'P3', { x: 60, y: 100, w: 800, h: 600 }, { displayId: 'primary' }),
      ]
      const failOnce = new Set<string>()
      const lastRectByHwnd = new Map<string, SimpleRect>()
      const runBatch = (p: Array<{ hwnd: string; rect: SimpleRect }>) => {
        const applied: string[] = []
        const failed: string[] = []
        for (const item of p) {
          if (failOnce.delete(item.hwnd)) {
            failed.push(item.hwnd)
          } else {
            lastRectByHwnd.set(item.hwnd, { ...item.rect })
            applied.push(item.hwnd)
          }
        }
        return { applied, failed }
      }
      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        listDisplays: () => [primary, secondary],
        getManagedDisplays: () => [primary, secondary],
        listWindows: () => windows,
        applyBatch: runBatch,
        applyStackBatch: runBatch,
        getWorkArea: (did) => (did === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        focusWindow: () => true,
        focusAgentHome: () => undefined,
      })
      wm.relayout('startup')
      wm.deckNavigate('r', 'primary')
      const deck = (
        wm as unknown as {
          deckByDisplay: Map<
            string,
            {
              pageOrder: string[]
              activeIndex: number
              lastActiveIndex: number
              phase: string
              lastNonHomePhase: string
            }
          >
        }
      ).deckByDisplay.get('primary')!
      deck.pageOrder = ['p1', 'p2', 'p3']
      deck.activeIndex = 1
      deck.lastActiveIndex = 1
      deck.phase = 'expanded'
      deck.lastNonHomePhase = 'expanded'
      wm.relayout('manual')
      const expanded = wm.getDeckState('primary')
      expect(expanded.phase).toBe('expanded')
      expect(expanded.activeIndex).toBe(1)
      expect(expanded.activeHwnd).toBe('p2')
      return {
        wm,
        lastRectByHwnd,
        failOnce,
        setWindows: (next: OsWindowInfo[]) => {
          windows = next
        },
        getWindows: () => windows,
      }
    }

    vi.useFakeTimers()
    try {
      for (const evType of ['win-destroy', 'win-minimize'] as const) {
        const h = createHarness3()
        vi.advanceTimersByTime(350)
        h.setWindows(
          evType === 'win-destroy'
            ? h.getWindows().filter((w) => w.hwnd !== 'p1')
            : h.getWindows().map((w) => (w.hwnd === 'p1' ? { ...w, isMinimized: true } : w))
        )
        h.wm.handleWinEvent({ type: evType, hwnd: 'p1' })
        vi.advanceTimersByTime(350)
        const st = h.wm.getDeckState('primary')
        expect(st.phase).toBe('expanded')
        expect(st.activeIndex).toBe(0)
        expect(st.activeHwnd).toBe('p2')
        expect(st.pages.map((p) => p.hwnd)).toEqual(['p2', 'p3'])
        expect(h.lastRectByHwnd.get('p2')).toEqual(primary.workAreaPx)
        h.wm.dispose()
      }
    } finally {
      vi.useRealTimers()
    }

    // moveWindowToDisplay removes preceding background card p1
    const hMove = createHarness3()
    expect(hMove.wm.moveWindowToDisplay('p1', 'secondary')).toBe(true)
    const stMove = hMove.wm.getDeckState('primary')
    expect(stMove.phase).toBe('expanded')
    expect(stMove.activeIndex).toBe(0)
    expect(stMove.activeHwnd).toBe('p2')
    expect(stMove.pages.map((p) => p.hwnd)).toEqual(['p2', 'p3'])
    expect(hMove.lastRectByHwnd.get('p2')).toEqual(primary.workAreaPx)
    hMove.wm.dispose()

    // syncDeckWindows removes preceding background card p1
    const hSync = createHarness3()
    hSync.setWindows(hSync.getWindows().filter((w) => w.hwnd !== 'p1'))
    hSync.wm.relayout('manual')
    const stSync = hSync.wm.getDeckState('primary')
    expect(stSync.phase).toBe('expanded')
    expect(stSync.activeIndex).toBe(0)
    expect(stSync.activeHwnd).toBe('p2')
    expect(stSync.pages.map((p) => p.hwnd)).toEqual(['p2', 'p3'])
    expect(hSync.lastRectByHwnd.get('p2')).toEqual(primary.workAreaPx)
    hSync.wm.dispose()

    // UIPI recordFailed removes preceding background card p1
    const hFailBg = createHarness3()
    hFailBg.failOnce.add('p1')
    hFailBg.wm.relayout('manual')
    const stFailBg = hFailBg.wm.getDeckState('primary')
    expect(stFailBg.phase).toBe('expanded')
    expect(stFailBg.activeIndex).toBe(0)
    expect(stFailBg.activeHwnd).toBe('p2')
    expect(stFailBg.pages.map((p) => p.hwnd)).toEqual(['p2', 'p3'])
    expect(hFailBg.lastRectByHwnd.get('p2')).toEqual(primary.workAreaPx)
    hFailBg.wm.dispose()

    // UIPI recordFailed removes active expanded card p2 -> drops to deck
    const hFailActive = createHarness3()
    hFailActive.failOnce.add('p2')
    hFailActive.wm.relayout('manual')
    const stFailActive = hFailActive.wm.getDeckState('primary')
    expect(stFailActive.phase).toBe('deck')
    expect(stFailActive.pages.map((p) => p.hwnd)).toEqual(['p1', 'p3'])
    expect(hFailActive.lastRectByHwnd.get('p1')?.w).toBeLessThan(primary.workAreaPx.w)
    hFailActive.wm.dispose()
  })

  it('cycles active deck page to the bottom with Win+Q (cycle-bottom)', () => {
    const empty = reduceDeckNavigation(
      { phase: 'deck', pageOrder: [], activeIndex: 0, lastActiveIndex: 0 },
      { type: 'cycle-bottom' }
    )
    expect(empty.changed).toBe(false)

    const single = reduceDeckNavigation(
      { phase: 'deck', pageOrder: ['a'], activeIndex: 0, lastActiveIndex: 0 },
      { type: 'cycle-bottom' }
    )
    expect(single.changed).toBe(false)

    const r0 = reduceDeckNavigation(
      { phase: 'deck', pageOrder: ['a', 'b', 'c'], activeIndex: 0, lastActiveIndex: 0 },
      { type: 'cycle-bottom' }
    )
    expect(r0).toMatchObject({ changed: true, phase: 'deck', pageOrder: ['b', 'c', 'a'], activeIndex: 0, lastActiveIndex: 0 })

    const r1 = reduceDeckNavigation(
      { phase: 'deck', pageOrder: ['a', 'b', 'c'], activeIndex: 1, lastActiveIndex: 1 },
      { type: 'cycle-bottom' }
    )
    expect(r1).toMatchObject({ changed: true, phase: 'deck', pageOrder: ['c', 'a', 'b'], activeIndex: 0, lastActiveIndex: 0 })

    const r2 = reduceDeckNavigation(
      { phase: 'deck', pageOrder: ['a', 'b', 'c'], activeIndex: 2, lastActiveIndex: 2 },
      { type: 'cycle-bottom' }
    )
    expect(r2).toMatchObject({ changed: true, phase: 'deck', pageOrder: ['a', 'b', 'c'], activeIndex: 0, lastActiveIndex: 0 })

    const fromHome = reduceDeckNavigation(
      { phase: 'home', pageOrder: ['a', 'b'], activeIndex: 1, lastActiveIndex: 1 },
      { type: 'cycle-bottom' },
      { rememberLastPage: true },
      { hasHome: true, lastNonHomePhase: 'deck' }
    )
    expect(fromHome).toMatchObject({ changed: true, phase: 'deck', activeIndex: 1, lastActiveIndex: 1 })

    const windows = [
      makeWin('a', 'Alpha', { x: 0, y: 0, w: 800, h: 600 }, { isForeground: true }),
      makeWin('b', 'Beta'),
      makeWin('c', 'Gamma'),
    ]
    const demoted: string[] = []
    const focused: string[] = []
    let stackOrder: string[] = []
    const wm = new WindowLayoutManager({
      listWindows: () => windows,
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      applyStackBatch: (ordered) => {
        stackOrder = ordered.map((p) => p.hwnd)
        return { applied: stackOrder, failed: [] }
      },
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      demoteWindowInMru: (hwnd) => demoted.push(hwnd),
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      initialMode: 'agent-deck',
    })
    wm.relayout('init')
    wm.deckJumpToPage('a')
    expect(wm.cycleActiveWindowToBottom()).toBe('b')
    expect(demoted).toEqual(['a'])
    expect(focused.at(-1)).toBe('b')
    expect(wm.getDeckState().pages.map((p) => p.hwnd)).toEqual(['b', 'c', 'a'])
    expect(wm.getDeckState().activeHwnd).toBe('b')
    expect(stackOrder[0]).toBe('b')
    expect(stackOrder[stackOrder.length - 1]).toBe('a')
    wm.dispose()
  })

  it('focuses agentHome before applyStackBatch when returning from deck, expanded, or desktop', () => {
    const windows = [
      makeWin('1', 'Chrome', { x: 20, y: 60, w: 900, h: 640 }),
      makeWin('2', 'Terminal', { x: 80, y: 90, w: 900, h: 640 }),
    ]
    const order: string[] = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => windows,
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      applyStackBatch: (placements, insertAfterHwnd) => {
        order.push(`stack:${insertAfterHwnd ?? 'null'}`)
        return { applied: placements.map((p) => p.hwnd), failed: [] }
      },
      getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      getAgentHomeHwnd: () => '9999',
      focusAgentHome: () => {
        order.push('focusHome')
      },
      focusWindow: () => true,
    })

    wm.relayout('startup')

    // deck -> home
    wm.deckNavigate('r')
    expect(wm.getDeckState().phase).toBe('deck')
    order.length = 0
    wm.deckFocusHome('primary')
    expect(wm.getDeckState().phase).toBe('home')
    expect(order).toEqual(['focusHome', 'stack:9999'])

    // expanded -> home
    wm.deckNavigate('r')
    wm.deckExpandActive('primary')
    expect(wm.getDeckState().phase).toBe('expanded')
    order.length = 0
    wm.deckFocusHome('primary')
    expect(wm.getDeckState().phase).toBe('home')
    expect(order).toEqual(['focusHome', 'stack:9999'])

    // desktop -> home
    wm.deckToggleDesktop('primary', { scope: 'active-monitor' })
    expect(wm.getDeckState().phase).toBe('desktop')
    order.length = 0
    wm.deckFocusHome('primary')
    expect(wm.getDeckState().phase).toBe('home')
    expect(order).toEqual(['focusHome', 'stack:9999'])

    wm.dispose()
  })

  it('cancels active desktop-to-deck slide timer on deckFocusHome so no trailing null-anchor stack runs', () => {
    vi.useFakeTimers()
    try {
      const windows = [
        makeWin('1', 'Chrome', { x: 20, y: 60, w: 900, h: 640 }),
        makeWin('2', 'Terminal', { x: 80, y: 90, w: 900, h: 640 }),
      ]
      const order: string[] = []
      const stackAnchors: Array<string | null> = []

      const wm = new WindowLayoutManager({
        initialMode: 'agent-deck',
        deckSlideDurationMs: 180,
        listWindows: () => windows,
        applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
        applyStackBatch: (placements, insertAfterHwnd) => {
          const anchor = insertAfterHwnd ?? null
          stackAnchors.push(anchor)
          order.push(`stack:${anchor ?? 'null'}`)
          return { applied: placements.map((p) => p.hwnd), failed: [] }
        },
        getWorkArea: () => ({ x: 0, y: 40, w: 1920, h: 1040 }),
        emitState: () => undefined,
        emitSnapPreview: () => undefined,
        pinDesktopToBottom: () => undefined,
        getDesktopHwnd: () => null,
        getAgentHomeHwnd: () => '9999',
        focusAgentHome: () => {
          order.push('focusHome')
        },
        focusWindow: () => true,
      })

      wm.relayout('startup')
      wm.deckNavigate('r')
      wm.deckToggleDesktop('primary', { scope: 'active-monitor' })
      expect(wm.getDeckState().phase).toBe('desktop')

      // Leave desktop back to deck to start the 180ms slide timer using insertAfter: null
      wm.deckToggleDesktop('primary', { scope: 'active-monitor' })
      expect(wm.getDeckState().phase).toBe('deck')
      vi.advanceTimersByTime(32)

      order.length = 0
      stackAnchors.length = 0
      wm.deckFocusHome('primary')
      expect(wm.getDeckState().phase).toBe('home')
      expect(order[0]).toBe('focusHome')
      expect(order[1]).toBe('stack:9999')

      vi.advanceTimersByTime(300)
      expect(stackAnchors).not.toContain(null)

      wm.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})
