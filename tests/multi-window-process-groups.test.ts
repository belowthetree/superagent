import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MONITORS_CONFIG,
  WindowRuleListSchema,
  WindowRuleSchema,
  matchWindowRule,
  normalizeWindowRules,
  resolveProcessGroupKey,
  type DisplayMetrics,
  type LayoutMode,
  type OsWindowInfo,
  type SimpleRect,
  type SnapPreviewState,
} from '@superagent/shared'
import { WindowLayoutManager } from '@superagent/host-kernel'

const PRIMARY_ID = 'd-primary'
const PRIMARY_KEY = 'PRIMARY-2560x1440'
const PRIMARY_AREA: SimpleRect = { x: 0, y: 40, w: 2560, h: 1400 }

const LEFT_ID = 'd-left'
const LEFT_KEY = 'LEFT-1920x1080'
const LEFT_AREA: SimpleRect = { x: -1920, y: 40, w: 1920, h: 1040 }

function makeDisplays(multi = false): DisplayMetrics[] {
  const primary: DisplayMetrics = {
    id: PRIMARY_ID,
    displayKey: PRIMARY_KEY,
    isPrimary: true,
    boundsDip: { x: 0, y: 0, w: 2560, h: 1440 },
    workAreaDip: PRIMARY_AREA,
    boundsPx: { x: 0, y: 0, w: 2560, h: 1440 },
    workAreaPx: PRIMARY_AREA,
    scaleFactor: 1,
  }
  if (!multi) return [primary]
  return [
    primary,
    {
      id: LEFT_ID,
      displayKey: LEFT_KEY,
      isPrimary: false,
      boundsDip: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaDip: LEFT_AREA,
      boundsPx: { x: -1920, y: 0, w: 1920, h: 1080 },
      workAreaPx: LEFT_AREA,
      scaleFactor: 1,
    },
  ]
}

function makeWin(hwnd: string, extra: Partial<OsWindowInfo> = {}): OsWindowInfo {
  return {
    hwnd,
    title: `Window ${hwnd}`,
    processName: 'app',
    windowClass: 'StandardWnd',
    bounds: { x: 100, y: 80, w: 1200, h: 800 },
    isMinimized: false,
    isForeground: false,
    isSuperagent: false,
    windowRole: 'managed',
    displayId: PRIMARY_ID,
    ...extra,
  }
}

function leaves(node: unknown): string[] {
  if (!node || typeof node !== 'object') return []
  const rec = node as { kind?: string; hwnd?: string; first?: unknown; second?: unknown }
  if (rec.kind === 'leaf' && rec.hwnd) return [rec.hwnd]
  return [...leaves(rec.first), ...leaves(rec.second)]
}

afterEach(() => {
  vi.useRealTimers()
})

describe('Multi-window creative apps (Unreal Engine / Unity / Blender): process groups & native Windows follower behavior', () => {
  it('matches builtin UE/Unity/Blender/Resolve rules (including custom C++ Slate targets) and supports patch overrides', () => {
    const customUe = matchWindowRule({
      processName: 'LyraEditor-Win64-DebugGame.exe',
      windowClass: 'UnrealWindow',
      title: 'LyraStarterGame - Unreal Editor',
    })
    expect(customUe?.id).toBe('builtin.unreal-slate')
    expect(customUe?.groupByProcess).toBe(true)
    expect(customUe?.suppressHomeFocusSteal).toBe(true)
    expect(resolveProcessGroupKey({ pid: 4100, processName: 'UnrealEditor.exe' }, customUe)).toBe(
      'pid:4100'
    )

    const procUe = matchWindowRule({
      processName: 'UnrealEditor-Win64-Development',
      windowClass: 'MockClass',
    })
    expect(procUe?.id).toBe('builtin.unreal-process')

    expect(matchWindowRule({ processName: 'Unity.exe' })?.id).toBe('builtin.unity-editor')
    expect(matchWindowRule({ processName: 'blender.exe' })?.id).toBe('builtin.blender')
    expect(matchWindowRule({ processName: 'Resolve.exe' })?.id).toBe('builtin.davinci-resolve')
    expect(matchWindowRule({ processName: 'chrome.exe', windowClass: 'Chrome_WidgetWin_1' })).toBeNull()

    const patchEntries = [
      { id: 'builtin.blender', enabled: false },
      {
        id: 'builtin.unreal-slate',
        suppressHomeFocusSteal: false,
        foregroundSettleMs: 120,
      },
      {
        id: 'user.jetbrains',
        match: { process: 'idea64*' },
        groupByProcess: true,
        suppressHomeFocusSteal: true,
      },
    ]
    expect(WindowRuleListSchema.safeParse(patchEntries).success).toBe(true)
    expect(WindowRuleSchema.safeParse({ id: 'builtin.blender', enabled: false }).success).toBe(true)

    const merged = normalizeWindowRules(
      [{ id: 'builtin.davinci-resolve', enabled: false }],
      [...patchEntries, { id: 'builtin.davinci-resolve', foregroundSettleMs: 90 }]
    )
    expect(matchWindowRule({ processName: 'blender' }, merged)).toBeNull()
    expect(matchWindowRule({ processName: 'Resolve.exe' }, merged)).toBeNull()
    expect(matchWindowRule({ processName: 'idea64.exe' }, merged)?.id).toBe('user.jetbrains')
    const overriddenUe = matchWindowRule({ windowClass: 'UnrealWindow' }, merged)
    expect(overriddenUe?.id).toBe('builtin.unreal-slate')
    expect(overriddenUe?.suppressHomeFocusSteal).toBe(false)
    expect(overriddenUe?.foregroundSettleMs).toBe(120)
  })

  it('keeps follower windows completely out of all card logic (zero SetWindowPos, zero card jump, zero Win+D/park/minimize coupling, even across monitors)', () => {
    const displays = makeDisplays(true)
    const bpBounds: SimpleRect = { x: 260, y: 140, w: 1100, h: 740 }
    const pieBounds: SimpleRect = { x: 420, y: 180, w: 1280, h: 720 }
    let windows: OsWindowInfo[] = [
      makeWin('ue-main', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'MyActionRPG - Unreal Editor',
        bounds: { x: 0, y: 40, w: 2200, h: 1300 },
        displayId: PRIMARY_ID,
      }),
      makeWin('ue-bp', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_PlayerCharacter',
        bounds: { ...bpBounds },
        displayId: PRIMARY_ID,
      }),
      makeWin('ue-pie', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Preview [NetMode: Standalone 0] (64-bit/PC D3D SM6)',
        bounds: { ...pieBounds },
        displayId: LEFT_ID, // 即使从窗口位于副屏，也绝不变成副屏卡片
      }),
      makeWin('ue-second-project', {
        pid: 6002,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'OtherProject - Unreal Editor',
        displayId: PRIMARY_ID,
      }),
      makeWin('chrome-1', {
        pid: 9000,
        processName: 'chrome',
        windowClass: 'Chrome_WidgetWin_1',
        title: 'Documentation - Chrome',
        displayId: PRIMARY_ID,
      }),
    ]

    const stackBatches: Array<Array<{ hwnd: string; rect: SimpleRect }>> = []
    const batchPlacements: Array<{ hwnd: string; rect: SimpleRect }> = []
    const parkedCalls: string[] = []
    const minimizedCalls: string[] = []
    const restoredCalls: string[] = []
    const focusedCalls: string[] = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: {
          [PRIMARY_KEY]: { windowLayoutMode: 'agent-deck' as LayoutMode },
          [LEFT_KEY]: { windowLayoutMode: 'agent-deck' as LayoutMode },
        },
      }),
      listWindows: () => windows,
      applyBatch: (p) => {
        for (const it of p) batchPlacements.push({ hwnd: it.hwnd, rect: { ...it.rect } })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        stackBatches.push(p.map((x) => ({ hwnd: x.hwnd, rect: { ...x.rect } })))
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      parkWindowOffscreen: (hwnd) => {
        parkedCalls.push(hwnd)
        return true
      },
      minimizeWindow: (hwnd) => {
        minimizedCalls.push(hwnd)
        windows = windows.map((w) => (w.hwnd === hwnd ? { ...w, isMinimized: true } : w))
        return true
      },
      restoreWindow: (hwnd) => {
        restoredCalls.push(hwnd)
        windows = windows.map((w) => (w.hwnd === hwnd ? { ...w, isMinimized: false } : w))
        return true
      },
      getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
      getAgentHomeHwnd: () => 'home-hwnd',
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: () => undefined,
      focusWindow: (hwnd) => {
        focusedCalls.push(hwnd)
        return true
      },
    })

    wm.relayout('startup')

    // 1) PID 5001 仅主窗 ue-main 进入主屏牌堆，副屏上的 ue-pie 与主屏上的 ue-bp 均不成为卡片
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual([
      'ue-main',
      'ue-second-project',
      'chrome-1',
    ])
    expect(wm.getDeckState(LEFT_ID).pages).toEqual([])
    expect(wm.getProcessGroupLeader('ue-bp')).toBe('ue-main')
    expect(wm.getProcessGroupLeader('ue-pie')).toBe('ue-main')
    expect(new Set(wm.getProcessGroupFollowers('ue-main'))).toEqual(new Set(['ue-bp', 'ue-pie']))

    // 2) 所有牌堆布局批次中永远不包含任何从窗口（零 SetWindowPos 干预）
    const assertFollowersNeverTouchedByDeck = () => {
      for (const batch of stackBatches) {
        expect(batch.some((x) => x.hwnd === 'ue-bp' || x.hwnd === 'ue-pie')).toBe(false)
      }
      expect(batchPlacements.some((x) => x.hwnd === 'ue-bp' || x.hwnd === 'ue-pie')).toBe(false)
    }

    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    assertFollowersNeverTouchedByDeck()

    // 3) 翻到 chrome-1 卡片后，点击或由 UE 自动聚焦从窗口（ue-bp / ue-pie / 新开 ue-mat）：
    //    不触发任何牌堆重排，也不把当前激活卡片切回 ue-main，与默认 Windows 窗口行为完全一致
    wm.deckJumpToPage('chrome-1', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    const beforeFollowerEventsCount = stackBatches.length

    windows.push(
      makeWin('ue-mat', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'M_MasterMaterial',
        bounds: { x: 300, y: 200, w: 960, h: 640 },
        displayId: PRIMARY_ID,
      })
    )
    wm.handleWinEvent({ type: 'win-show', hwnd: 'ue-mat' })
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-mat' })
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-pie' })
    expect(stackBatches.length).toBe(beforeFollowerEventsCount)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual([
      'ue-main',
      'ue-second-project',
      'chrome-1',
    ])

    // 4) 通过 Alt+Tab（activateWindow / deckJumpToPage）选中从窗口 ue-bp：
    //    仅像普通 Windows 窗口一样聚焦（若最小化则还原），不切卡片、不改变 phase/activeHwnd、不新增卡片
    windows = windows.map((w) => (w.hwnd === 'ue-bp' ? { ...w, isMinimized: true } : w))
    wm.handleWinEvent({ type: 'win-minimize', hwnd: 'ue-bp' })
    expect(wm.getDeckState(PRIMARY_ID).minimizedPages).toEqual([])
    expect(wm.activateWindow('ue-bp')).toBe(true)
    expect(restoredCalls).toContain('ue-bp')
    expect(focusedCalls.at(-1)).toBe('ue-bp')
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    expect(stackBatches.length).toBe(beforeFollowerEventsCount)

    // 5) Win+D 显示桌面、Park 离屏停靠、Minimize 主窗卡片：从窗口完全不跟随移动/停靠/最小化，且主窗停靠或最小化期间从窗口也绝不篡位成卡
    wm.deckToggleDesktop(PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('desktop')
    wm.deckToggleDesktop(PRIMARY_ID)
    assertFollowersNeverTouchedByDeck()

    wm.deckJumpToPage('ue-main', PRIMARY_ID)
    wm.deckExpandActive(PRIMARY_ID)
    wm.deckParkActive(PRIMARY_ID)
    expect(parkedCalls).toEqual(['ue-main'])
    wm.relayout('while-leader-parked')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual([
      'ue-second-project',
      'chrome-1',
    ])
    wm.deckUnpark('ue-main', PRIMARY_ID)

    if (wm.getDeckState(PRIMARY_ID).phase === 'expanded') {
      wm.deckRestoreFromExpanded(PRIMARY_ID)
    }
    expect(wm.minimizeActive()).toBe(true)
    expect(minimizedCalls).toEqual(['ue-main'])
    wm.relayout('while-leader-minimized')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual([
      'ue-second-project',
      'chrome-1',
    ])
    expect(wm.getDeckState(PRIMARY_ID).minimizedPages?.map((p) => p.hwnd)).toEqual(['ue-main'])
    assertFollowersNeverTouchedByDeck()

    // 6) 启动期主窗晋升：若先打开临时 Project Browser 占位成卡，随后 "- Unreal Editor" 主窗打开，
    //    主窗接替成为唯一卡片，Project Browser 一次性还原初始尺寸并退出牌堆，此后永远不再参与卡片逻辑
    const browserInitBounds: SimpleRect = { x: 240, y: 160, w: 1000, h: 700 }
    windows = [
      makeWin('ue-splash-browser', {
        pid: 7777,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Unreal Project Browser',
        bounds: { ...browserInitBounds },
      }),
    ]
    wm.relayout('project-browser')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['ue-splash-browser'])

    windows.push(
      makeWin('ue-editor-root', {
        pid: 7777,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Lyra - Unreal Editor',
        bounds: { x: 50, y: 50, w: 2000, h: 1200 },
      })
    )
    wm.relayout('editor-opened')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['ue-editor-root'])
    expect(batchPlacements.find((p) => p.hwnd === 'ue-splash-browser')?.rect).toEqual(
      browserInitBounds
    )
    wm.dispose()
  })

  it('guards Agent home against leader-card background focus steals & coalesces 50ms leader bursts, while leaving follower focus untouched like native Windows', () => {
    vi.useFakeTimers()
    let liveForeground = 'chrome-1'
    const windows: OsWindowInfo[] = [
      makeWin('chrome-1', {
        pid: 8100,
        processName: 'chrome',
        title: 'Docs - Chrome',
      }),
      makeWin('ue-main', {
        pid: 5100,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'MyGame - Unreal Editor',
      }),
      makeWin('ue-bp', {
        pid: 5100,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_Enemy',
      }),
    ]
    let homeFocusCount = 0
    let stackApplyCount = 0

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => makeDisplays(false),
      getManagedDisplays: () => makeDisplays(false),
      listWindows: () => windows,
      getForegroundHwnd: () => liveForeground,
      applyBatch: (p) => ({ applied: p.map((x) => x.hwnd), failed: [] }),
      applyStackBatch: (p) => {
        stackApplyCount += 1
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: () => PRIMARY_AREA,
      getAgentHomeHwnd: () => 'home-hwnd',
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

    wm.relayout('startup')
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')

    // 1a) 在 home 态点击或使用从窗口 ue-bp（例如放在副屏或 Alt+Tab 唤出）：完全不干涉焦点、不拉回 AgentHome、也不退出 home
    const beforeFollowerHomeFocus = homeFocusCount
    const beforeFollowerStackApplies = stackApplyCount
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    vi.advanceTimersByTime(100)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    expect(homeFocusCount).toBe(beforeFollowerHomeFocus)
    expect(stackApplyCount).toBe(beforeFollowerStackApplies)

    // 1b) 主窗口卡片 ue-main 在 home 态后台自发抢焦：不跳出 home，静默对齐待恢复卡片并重聚焦 home
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    vi.advanceTimersByTime(100)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    expect(wm.getHomeSuppressedHwnds()).toContain('ue-main')
    expect(homeFocusCount).toBeGreaterThan(beforeFollowerHomeFocus)

    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('deck')
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')

    // 2) 切换到 Chrome 卡片后，主窗口被动焦点抖动经 50ms 稳态去抖合并
    wm.deckJumpToPage('chrome-1', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    vi.advanceTimersByTime(350)

    const beforeTransientApplies = stackApplyCount
    liveForeground = 'chrome-1'
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    vi.advanceTimersByTime(60)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    expect(stackApplyCount).toBe(beforeTransientApplies)

    const beforeBurstApplies = stackApplyCount
    liveForeground = 'ue-main'
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    vi.advanceTimersByTime(15)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(stackApplyCount).toBe(beforeBurstApplies)
    vi.advanceTimersByTime(55)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    expect(stackApplyCount).toBe(beforeBurstApplies + 1)
    wm.dispose()
  })

  it('keeps tiling DwindleTree & maximize stable on UE follower events, and moves followers across monitors as plain free windows without turning them into tiles or cards', () => {
    const displays = makeDisplays(true)
    let windows: OsWindowInfo[] = [
      makeWin('ue-main', {
        pid: 5200,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'ShooterGame - Unreal Editor',
        displayId: PRIMARY_ID,
      }),
      makeWin('ue-bp', {
        pid: 5200,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_Weapon',
        bounds: { x: 200, y: 120, w: 960, h: 680 },
        displayId: PRIMARY_ID,
      }),
      makeWin('ue-pie', {
        pid: 5200,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Preview [NetMode: Standalone 0]',
        bounds: { x: 320, y: 160, w: 1280, h: 720 },
        displayId: PRIMARY_ID,
      }),
      makeWin('code-1', {
        pid: 9200,
        processName: 'Code',
        title: 'VS Code',
        displayId: PRIMARY_ID,
      }),
    ]
    const rects = new Map<string, SimpleRect>()
    let lastSnap: SnapPreviewState = { active: false, zones: [], hoveredIndex: -1 }

    const wm = new WindowLayoutManager({
      initialMode: 'tiling',
      listDisplays: () => displays,
      getManagedDisplays: () => displays,
      getMonitorsConfig: () => ({
        ...DEFAULT_MONITORS_CONFIG,
        perMonitor: {
          [PRIMARY_KEY]: { windowLayoutMode: 'tiling' as LayoutMode },
          [LEFT_KEY]: { windowLayoutMode: 'tiling' as LayoutMode },
        },
      }),
      listWindows: () => windows,
      applyBatch: (p) => {
        for (const it of p) rects.set(it.hwnd, { ...it.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: (id) => (id === LEFT_ID ? LEFT_AREA : PRIMARY_AREA),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: (s) => {
        lastSnap = s
      },
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: () => true,
    })

    wm.relayout('startup')
    expect(new Set(leaves(wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['ue-main', 'code-1'])
    )
    expect(rects.has('ue-bp')).toBe(false)
    expect(rects.has('ue-pie')).toBe(false)

    // 最大化 ue-main 后，UE 自动切焦点到 ue-pie 不触发 focus-unmaximize
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(wm.toggleMaximizeActive()).toBe(true)
    const maxMainW = rects.get('ue-main')!.w
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-pie' })
    expect(rects.get('ue-main')!.w).toBe(maxMainW)

    // 不按 Shift 拖拽从窗口 ue-bp 不弹网格吸附预览，跨屏拖放到左屏也不被吸入左屏平铺树
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: 'ue-bp' })
    wm.handleWinEvent({ type: 'win-drag-move', hwnd: 'ue-bp', x: -900, y: 400, shift: false })
    expect(lastSnap.active).toBe(false)
    wm.handleWinEvent({ type: 'win-drag-end', hwnd: 'ue-bp', x: -900, y: 400, shift: false })
    expect(leaves(wm.getTreeSnapshot(LEFT_ID).root)).toEqual([])

    // 聚焦从窗口 ue-bp 按 Shift+Win+Left：像原生 Windows 一样仅按自由窗口平移到左屏，不进入左屏平铺树
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    const movedBpRect = rects.get('ue-bp')!
    expect(movedBpRect.w).toBe(960)
    expect(movedBpRect.h).toBe(680)
    expect(movedBpRect.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(movedBpRect.x + movedBpRect.w).toBeLessThanOrEqual(LEFT_AREA.x + LEFT_AREA.w)
    expect(leaves(wm.getTreeSnapshot(LEFT_ID).root)).toEqual([])

    // 聚焦主窗口 ue-main 按 Shift+Win+Left：仅迁移主窗口 ue-main，不牵连移动主屏上的从窗口 ue-pie
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    expect(leaves(wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['ue-main'])
    expect(leaves(wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['code-1'])
    expect(rects.has('ue-pie')).toBe(false)
    wm.dispose()
  })
})
