import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MONITORS_CONFIG,
  DEFAULT_WINDOW_RULES,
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

describe('Multi-window creative apps (Unreal Engine / Unity / Blender): process groups & focus guards', () => {
  it('matches builtin UE/Unity/Blender/Resolve rules (including custom C++ Slate targets) and supports patch overrides', () => {
    // Custom C++ game editor target with Slate UnrealWindow class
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

    // Standard process-name fallback even with mock window class
    const procUe = matchWindowRule({
      processName: 'UnrealEditor-Win64-Development',
      windowClass: 'MockClass',
    })
    expect(procUe?.id).toBe('builtin.unreal-process')

    expect(matchWindowRule({ processName: 'Unity.exe' })?.id).toBe('builtin.unity-editor')
    expect(matchWindowRule({ processName: 'blender.exe' })?.id).toBe('builtin.blender')
    expect(matchWindowRule({ processName: 'Resolve.exe' })?.id).toBe('builtin.davinci-resolve')
    expect(matchWindowRule({ processName: 'chrome.exe', windowClass: 'Chrome_WidgetWin_1' })).toBeNull()

    // Patch layer can disable or partially override a builtin rule without repeating `match`, and prepend a custom rule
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

  it('groups same-PID UE windows into 1 deck card, preserves Blueprint/PIE bounds, absorbs intra-group focus switches without relayout, and handles Alt+Tab / Win+D', () => {
    const bpBounds: SimpleRect = { x: 260, y: 140, w: 1100, h: 740 }
    const pieBounds: SimpleRect = { x: 420, y: 180, w: 1280, h: 720 }
    let windows: OsWindowInfo[] = [
      // Project Browser starts first, then Main Editor promotes, plus Blueprint + PIE + separate UE2 PID + Chrome
      makeWin('ue-main', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'MyActionRPG - Unreal Editor',
        bounds: { x: 0, y: 40, w: 2200, h: 1300 },
      }),
      makeWin('ue-bp', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_PlayerCharacter',
        bounds: bpBounds,
      }),
      makeWin('ue-pie', {
        pid: 5001,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Preview [NetMode: Standalone 0] (64-bit/PC D3D SM6)',
        bounds: pieBounds,
      }),
      makeWin('ue-second-project', {
        pid: 6002,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'OtherProject - Unreal Editor',
      }),
      makeWin('chrome-1', {
        pid: 9000,
        processName: 'chrome',
        windowClass: 'Chrome_WidgetWin_1',
        title: 'Documentation - Chrome',
      }),
    ]

    const stackBatches: Array<{
      items: Array<{ hwnd: string; rect: SimpleRect }>
      insertAfter?: string | null
    }> = []
    const focusedCalls: string[] = []
    const rects = new Map<string, SimpleRect>()

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => makeDisplays(false),
      getManagedDisplays: () => makeDisplays(false),
      listWindows: () => windows,
      applyBatch: (p) => {
        for (const it of p) rects.set(it.hwnd, { ...it.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p, insertAfter) => {
        stackBatches.push({ items: p.map((x) => ({ hwnd: x.hwnd, rect: { ...x.rect } })), insertAfter })
        for (const it of p) rects.set(it.hwnd, { ...it.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: () => PRIMARY_AREA,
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

    // PID 5001 的 3 个窗口合并为单张卡片 ue-main；PID 6002 的另一个 UE 实例独立成卡
    const deck0 = wm.getDeckState(PRIMARY_ID)
    expect(deck0.pages.map((p) => p.hwnd)).toEqual(['ue-main', 'ue-second-project', 'chrome-1'])
    expect(wm.getProcessGroupLeader('ue-bp')).toBe('ue-main')
    expect(wm.getProcessGroupLeader('ue-pie')).toBe('ue-main')
    expect(new Set(wm.getProcessGroupFollowers('ue-main'))).toEqual(new Set(['ue-bp', 'ue-pie']))

    // 进入 deck 激活 ue-main：附属窗 ue-bp / ue-pie 排在 ue-main 之前（浮于上方）且严格保留各自原始尺寸
    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    const activeStack = stackBatches.at(-1)!.items
    const mainIdx = activeStack.findIndex((x) => x.hwnd === 'ue-main')
    const bpIdx = activeStack.findIndex((x) => x.hwnd === 'ue-bp')
    const pieIdx = activeStack.findIndex((x) => x.hwnd === 'ue-pie')
    const chromeIdx = activeStack.findIndex((x) => x.hwnd === 'chrome-1')
    expect(bpIdx).toBeGreaterThanOrEqual(0)
    expect(pieIdx).toBeGreaterThanOrEqual(0)
    expect(bpIdx).toBeLessThan(mainIdx)
    expect(pieIdx).toBeLessThan(mainIdx)
    expect(mainIdx).toBeLessThan(chromeIdx)
    expect(rects.get('ue-bp')).toEqual(bpBounds)
    expect(rects.get('ue-pie')).toEqual(pieBounds)

    // UE 内部在主窗、PIE、蓝图间自动频繁切换焦点：0 次重排调用（零闪烁、零 Swapchain Resize）
    const beforeIntraCount = stackBatches.length
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-pie' })
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-pie' })
    expect(stackBatches.length).toBe(beforeIntraCount)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')

    // 翻页到其他卡片（ue-second-project）：PID 5001 的附属浮窗全部退至牌堆后方，不遮挡当前卡片
    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-second-project')
    const awayStack = stackBatches.at(-1)!.items
    const otherUeIdx = awayStack.findIndex((x) => x.hwnd === 'ue-second-project')
    expect(awayStack.findIndex((x) => x.hwnd === 'ue-bp')).toBeGreaterThan(otherUeIdx)
    expect(awayStack.findIndex((x) => x.hwnd === 'ue-pie')).toBeGreaterThan(otherUeIdx)

    // 翻回 ue-main：恢复聚焦上次在组内活跃的 ue-pie！
    wm.deckNavigate('l', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    expect(focusedCalls.at(-1)).toBe('ue-pie')

    // 通过 Alt+Tab / Spotlight 直接激活附属窗口 ue-bp：不产生重复牌堆卡，且聚焦到 ue-bp
    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.activateWindow('ue-bp')).toBe(true)
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual([
      'ue-main',
      'ue-second-project',
      'chrome-1',
    ])
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    expect(focusedCalls.at(-1)).toBe('ue-bp')

    // Win+D 显示桌面：附属窗仅水平移出边缘，宽高严格保持不变（触发 SWP_NOSIZE），再次 Win+D 精确复位
    wm.deckToggleDesktop(PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('desktop')
    expect(rects.get('ue-bp')?.w).toBe(bpBounds.w)
    expect(rects.get('ue-bp')?.h).toBe(bpBounds.h)
    expect(rects.get('ue-pie')?.w).toBe(pieBounds.w)
    expect(rects.get('ue-pie')?.h).toBe(pieBounds.h)

    wm.deckToggleDesktop(PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('deck')
    expect(rects.get('ue-bp')).toEqual(bpBounds)
    expect(rects.get('ue-pie')).toEqual(pieBounds)

    // 启动期主窗晋升：即使先打开无提示小窗口，随后打开 "- Unreal Editor" 主窗也会晋升为 Leader，且后续再开大蓝图窗不抢 Leader
    windows = [
      makeWin('ue-splash-browser', {
        pid: 7777,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Unreal Project Browser',
        bounds: { x: 200, y: 150, w: 1000, h: 700 },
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

    windows.push(
      makeWin('ue-huge-bp', {
        pid: 7777,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_HugeGraph - Unreal Editor',
        bounds: { x: 0, y: 40, w: 2560, h: 1400 },
      })
    )
    wm.relayout('bp-opened')
    // Sticky leader 保持 ue-editor-root 不跳变
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['ue-editor-root'])
    expect(wm.getProcessGroupLeader('ue-huge-bp')).toBe('ue-editor-root')
    wm.dispose()
  })

  it('suppresses background focus stealing while user is in Agent home view and coalesces 50ms passive foreground bursts', () => {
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
    const focusedCalls: string[] = []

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
      focusWindow: (hwnd) => {
        focusedCalls.push(hwnd)
        return true
      },
    })

    wm.relayout('startup')
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    const prevHomeFocus = homeFocusCount

    // 1) 在 home 对话页时，UE 后台编译完成自发切换焦点至 ue-bp：不跳出 home，静默对齐待恢复卡片并重聚焦 home
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    vi.advanceTimersByTime(100)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    expect(wm.getHomeSuppressedHwnds()).toContain('ue-main')
    expect(homeFocusCount).toBeGreaterThan(prevHomeFocus)

    // 用户聊完主动按 Win+Right 进入牌堆 -> 直接落到刚才请求焦点的 UE 卡片并将目标焦点锁定在 ue-bp
    wm.deckNavigate('r', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('deck')
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    expect(wm.getState().focusedHwnd).toBe('ue-bp')
    expect(wm.getHomeSuppressedHwnds()).not.toContain('ue-main')

    // 2) 切换到 Chrome 卡片后，等待翻页落位抑制期结束，UE 弹窗关闭在 30ms 内连续抛出多次焦点抖动：50ms 去抖合并为单次布局切换
    wm.deckJumpToPage('chrome-1', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    vi.advanceTimersByTime(350)

    // 2a) 若瞬态弹窗闪现 20ms 后焦点又落回 chrome-1，则完全不切走 Chrome
    const beforeTransientApplies = stackApplyCount
    liveForeground = 'chrome-1'
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    vi.advanceTimersByTime(20)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    vi.advanceTimersByTime(40)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('chrome-1')
    expect(stackApplyCount).toBe(beforeTransientApplies)

    // 2b) 若连续抛出 ue-bp -> ue-main 并最终稳定在 ue-main，50ms 后仅执行 1 次牌堆切换
    const beforeBurstApplies = stackApplyCount
    liveForeground = 'ue-main'
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    vi.advanceTimersByTime(15)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(stackApplyCount).toBe(beforeBurstApplies)
    vi.advanceTimersByTime(55)
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')
    expect(stackApplyCount).toBe(beforeBurstApplies + 1)
    wm.dispose()
  })

  it('keeps tiling DwindleTree & maximize stable on UE follower events, and supports detaching follower or moving whole UE group across monitors', () => {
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
    // DwindleTree 仅含 ue-main 与 code-1 两个平铺叶子，不被 ue-bp / ue-pie 拆成四宫格
    expect(new Set(leaves(wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['ue-main', 'code-1'])
    )

    // 最大化 ue-main 后，UE 自动切焦点到 ue-pie 不触发 focus-unmaximize
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(wm.toggleMaximizeActive()).toBe(true)
    const maxMainW = rects.get('ue-main')!.w
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-pie' })
    expect(rects.get('ue-main')!.w).toBe(maxMainW)

    // 在平铺模式下不按 Shift 拖动附属窗 ue-bp，不会弹出网格吸附预览干扰摆位
    wm.handleWinEvent({ type: 'win-drag-start', hwnd: 'ue-bp' })
    wm.handleWinEvent({ type: 'win-drag-move', hwnd: 'ue-bp', x: 500, y: 400, shift: false })
    expect(lastSnap.active).toBe(false)
    wm.handleWinEvent({ type: 'win-drag-end', hwnd: 'ue-bp', x: 500, y: 400, shift: false })

    // 1) 聚焦附属窗 ue-bp 按 Shift+Win+Left：仅将 ue-bp 独立拆分到左屏平铺，主屏保留 ue-main + ue-pie
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    windows = windows.map((w) => (w.hwnd === 'ue-bp' ? { ...w, displayId: LEFT_ID } : w))
    expect(leaves(wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['ue-bp'])
    expect(new Set(leaves(wm.getTreeSnapshot(PRIMARY_ID).root))).toEqual(
      new Set(['ue-main', 'code-1'])
    )
    expect(wm.getProcessGroupFollowers('ue-main')).toEqual(['ue-pie'])

    // 2) 聚焦主窗 ue-main 按 Shift+Win+Left：将 ue-main 及其同屏附属浮窗 ue-pie 一起迁往左屏，并合并左屏已有的 ue-bp 为同进程组（同时恢复 ue-bp 的原始浮动尺寸）
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    const movedPieRect = rects.get('ue-pie')!
    expect(movedPieRect.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(movedPieRect.x + movedPieRect.w).toBeLessThanOrEqual(LEFT_AREA.x + LEFT_AREA.w)
    const restoredBpRect = rects.get('ue-bp')!
    expect(restoredBpRect.w).toBe(960)
    expect(restoredBpRect.h).toBe(680)
    expect(restoredBpRect.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(restoredBpRect.x + restoredBpRect.w).toBeLessThanOrEqual(LEFT_AREA.x + LEFT_AREA.w)
    expect(leaves(wm.getTreeSnapshot(LEFT_ID).root)).toEqual(['ue-main'])
    expect(new Set(wm.getProcessGroupFollowers('ue-main'))).toEqual(new Set(['ue-bp', 'ue-pie']))
    expect(leaves(wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['code-1'])
    wm.dispose()
  })

  it('resolves tiling shortcuts (maximize / focus nav) to the group leader when a follower is focused', () => {
    const windows: OsWindowInfo[] = [
      // code-1 排在树的第一片叶子，ue-main 在右侧第二片叶子
      makeWin('code-1', {
        pid: 9200,
        processName: 'Code',
        title: 'VS Code',
      }),
      makeWin('ue-main', {
        pid: 5300,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'ShooterGame - Unreal Editor',
      }),
      makeWin('ue-bp', {
        pid: 5300,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_Character',
        bounds: { x: 1400, y: 120, w: 920, h: 660 },
      }),
    ]
    const rects = new Map<string, SimpleRect>()
    const focusedCalls: string[] = []

    const wm = new WindowLayoutManager({
      initialMode: 'tiling',
      listDisplays: () => makeDisplays(false),
      getManagedDisplays: () => makeDisplays(false),
      listWindows: () => windows,
      applyBatch: (p) => {
        for (const it of p) rects.set(it.hwnd, { ...it.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      getWorkArea: () => PRIMARY_AREA,
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusWindow: (hwnd) => {
        focusedCalls.push(hwnd)
        return true
      },
    })

    wm.relayout('startup')
    expect(leaves(wm.getTreeSnapshot(PRIMARY_ID).root)).toEqual(['code-1', 'ue-main'])
    const initialCodeW = rects.get('code-1')!.w
    const initialUeW = rects.get('ue-main')!.w

    // 焦点位于附属子窗 ue-bp 时按 Win+M：应最大化 ue-main 而非首片叶子 code-1
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBe('ue-main')
    expect(rects.get('ue-main')!.w).toBeGreaterThan(initialUeW)
    expect(rects.get('code-1')!.w).toBe(initialCodeW)

    // 焦点仍在附属子窗 ue-bp 时再按 Win+M：应还原 ue-main
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    expect(wm.toggleMaximizeActive()).toBe(true)
    expect(wm.getState().maximizedHwnd).toBeUndefined()
    expect(rects.get('ue-main')!.w).toBe(initialUeW)

    // 焦点在右侧 ue-bp 时按 Win+Left（moveFocus('l')）：应切焦到左侧邻居 code-1
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    expect(wm.moveFocus('l')).toBe('code-1')
    expect(focusedCalls.at(-1)).toBe('code-1')
    wm.dispose()
  })

  it('handles floating-role subwindows & owned modal dialogs, avoids spurious relayouts on unchanged setWindowRules, and supports deckReturnFromHome with follower hwnd', () => {
    let windows: OsWindowInfo[] = [
      // 启动期仅出现 floating Splash 时绝不被拉成牌堆卡片
      makeWin('ue-splash', {
        pid: 6400,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Unreal Engine',
        windowRole: 'floating',
        bounds: { x: 680, y: 420, w: 720, h: 420 },
      }),
      makeWin('chrome-1', {
        pid: 8400,
        processName: 'chrome',
        title: 'Docs - Chrome',
      }),
    ]

    let stackApplyCount = 0
    let homeFocusCount = 0
    const rects = new Map<string, SimpleRect>()
    const focusedCalls: string[] = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => makeDisplays(false),
      getManagedDisplays: () => makeDisplays(false),
      listWindows: () => windows,
      resolveWindowRuleTarget: (hwnd) => {
        if (hwnd === 'ue-owned-modal') {
          return {
            hwnd: 'ue-owned-modal',
            rootOwnerHwnd: 'ue-main',
            pid: 6400,
            processName: 'UnrealEditor',
            windowClass: 'UnrealWindow',
            title: 'Compiling Shaders',
            displayId: PRIMARY_ID,
          }
        }
        return null
      },
      applyBatch: (p) => {
        for (const it of p) rects.set(it.hwnd, { ...it.rect })
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        stackApplyCount += 1
        for (const it of p) rects.set(it.hwnd, { ...it.rect })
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
      focusWindow: (hwnd) => {
        focusedCalls.push(hwnd)
        return true
      },
    })

    wm.relayout('startup')
    // Splash（windowRole: 'floating'）单独存在时不进入牌堆卡片
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['chrome-1'])

    // 主编辑器与无最大化框固定尺寸 PIE 窗（windowRole: 'floating'）打开后，PIE 自动挂载为 Follower
    const pieRect: SimpleRect = { x: 400, y: 200, w: 1280, h: 720 }
    windows = [
      makeWin('ue-main', {
        pid: 6400,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'ActionGame - Unreal Editor',
      }),
      makeWin('ue-fixed-pie', {
        pid: 6400,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'Preview [NetMode: Standalone 0]',
        windowRole: 'floating',
        bounds: pieRect,
      }),
      makeWin('chrome-1', {
        pid: 8400,
        processName: 'chrome',
        title: 'Docs - Chrome',
      }),
    ]
    wm.relayout('ue-opened')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['chrome-1', 'ue-main'])
    expect(wm.getProcessGroupFollowers('ue-main')).toEqual(['ue-fixed-pie'])
    expect(rects.get('ue-fixed-pie')).toEqual(pieRect)

    // 配置未变化时重复调用 setWindowRules：0 次重排调用
    const beforeNoopRules = stackApplyCount
    wm.setWindowRules(wm.getWindowRules())
    expect(stackApplyCount).toBe(beforeNoopRules)

    // 在 home 对话页时，未进入 listWindows 的 GW_OWNER 模态子窗（ue-owned-modal）抢焦点同样被抑制
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    const beforeModalHomeFocus = homeFocusCount
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-owned-modal' })
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('home')
    expect(wm.getState().lastAction).toBe('deck:home-focus-suppressed')
    expect(homeFocusCount).toBeGreaterThan(beforeModalHomeFocus)

    // ChatToggleController 从 Follower 返回：即使 activeIndex 当前指向 chrome-1，传入 follower hwnd 也能精准回到 ue-main 并聚焦 ue-fixed-pie
    wm.deckJumpToPage('chrome-1', PRIMARY_ID)
    wm.deckFocusHome(PRIMARY_ID)
    const ret = wm.deckReturnFromHome({
      displayId: PRIMARY_ID,
      phase: 'deck',
      hwnd: 'ue-fixed-pie',
      focusActive: true,
    })
    expect(ret.returned).toBe(true)
    expect(ret.state.activeHwnd).toBe('ue-main')
    expect(wm.getState().focusedHwnd).toBe('ue-fixed-pie')
    wm.dispose()
  })

  it('keeps followers cohesive across deck park/unpark, minimize/restore, cross-display deck merge, and Win+D mode exits', () => {
    const displays = makeDisplays(true)
    const bpBounds: SimpleRect = { x: 240, y: 150, w: 980, h: 680 }
    let windows: OsWindowInfo[] = [
      makeWin('ue-main', {
        pid: 7500,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'RPG - Unreal Editor',
        displayId: PRIMARY_ID,
      }),
      makeWin('ue-bp', {
        pid: 7500,
        processName: 'UnrealEditor',
        windowClass: 'UnrealWindow',
        title: 'BP_Quest',
        bounds: { ...bpBounds },
        displayId: PRIMARY_ID,
      }),
      makeWin('chrome-1', {
        pid: 9500,
        processName: 'chrome',
        title: 'Docs - Chrome',
        displayId: PRIMARY_ID,
      }),
    ]
    const rects = new Map<string, SimpleRect>()
    const parkedCalls: string[] = []
    const minimizedCalls: string[] = []
    const restoredCalls: string[] = []

    const syncWinBounds = (items: Array<{ hwnd: string; rect: SimpleRect }>) => {
      for (const it of items) {
        rects.set(it.hwnd, { ...it.rect })
        windows = windows.map((w) => (w.hwnd === it.hwnd ? { ...w, bounds: { ...it.rect } } : w))
      }
    }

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
        syncWinBounds(p)
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      applyStackBatch: (p) => {
        syncWinBounds(p)
        return { applied: p.map((x) => x.hwnd), failed: [] }
      },
      parkWindowOffscreen: (hwnd, size) => {
        parkedCalls.push(hwnd)
        const offRect = { x: -32000, y: 40, w: size.w, h: size.h }
        rects.set(hwnd, offRect)
        windows = windows.map((w) => (w.hwnd === hwnd ? { ...w, bounds: offRect } : w))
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
      focusWindow: () => true,
    })

    wm.relayout('startup')
    wm.deckJumpToPage('ue-main', PRIMARY_ID)
    wm.deckExpandActive(PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).phase).toBe('expanded')

    // 1) Park 主窗 ue-main：附属窗 ue-bp 一并离屏停靠，且后续 relayout 不会将 ue-bp 篡位拉成新卡片
    wm.deckParkActive(PRIMARY_ID)
    expect(parkedCalls).toContain('ue-main')
    expect(parkedCalls).toContain('ue-bp')
    expect(wm.getDeckState(PRIMARY_ID).parkedWindows?.map((p) => p.hwnd)).toEqual(['ue-main'])
    wm.relayout('while-parked')
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['chrome-1'])

    // Unpark（即使传入附属窗 ue-bp）：恢复整组卡片并将 ue-bp 精确还原至原浮动矩形
    wm.deckUnpark('ue-bp', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toContain('ue-main')
    expect(rects.get('ue-bp')).toEqual(bpBounds)

    // 2) Minimize 主窗 ue-main：附属窗 ue-bp 一并最小化，HUD 仅显示 1 项最小化页，点击恢复整组
    if (wm.getDeckState(PRIMARY_ID).phase === 'expanded') {
      wm.deckRestoreFromExpanded(PRIMARY_ID)
    }
    expect(wm.minimizeActive()).toBe(true)
    expect(minimizedCalls).toContain('ue-main')
    expect(minimizedCalls).toContain('ue-bp')
    wm.relayout('while-minimized')
    expect(wm.getDeckState(PRIMARY_ID).minimizedPages?.map((p) => p.hwnd)).toEqual(['ue-main'])
    expect(wm.getDeckState(PRIMARY_ID).pages.map((p) => p.hwnd)).toEqual(['chrome-1'])

    wm.deckJumpToPage('ue-main', PRIMARY_ID)
    expect(restoredCalls).toContain('ue-main')
    expect(restoredCalls).toContain('ue-bp')
    wm.relayout('after-restore')
    expect(wm.getProcessGroupFollowers('ue-main')).toEqual(['ue-bp'])

    // 单独最小化附属子窗 ue-bp 时，不污染 minimizedPages，再次激活 ue-bp 时不产生重复卡片
    windows = windows.map((w) => (w.hwnd === 'ue-bp' ? { ...w, isMinimized: true } : w))
    wm.relayout('bp-minimized-only')
    expect(wm.getDeckState(PRIMARY_ID).minimizedPages).toEqual([])
    wm.deckJumpToPage('ue-bp', PRIMARY_ID)
    expect(wm.getDeckState(PRIMARY_ID).pages.filter((p) => p.hwnd === 'ue-bp')).toEqual([])
    expect(wm.getDeckState(PRIMARY_ID).activeHwnd).toBe('ue-main')

    // 3) 跨屏 agent-deck 合并：先将 ue-bp 移到左屏独立成卡，再将 ue-main 移到左屏吸收 ue-bp，ue-bp 必须留在左屏且还原浮动宽高（绝不瞬移回主屏）
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-bp' })
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    windows = windows.map((w) => (w.hwnd === 'ue-bp' ? { ...w, displayId: LEFT_ID } : w))
    expect(wm.getDeckState(LEFT_ID).pages.map((p) => p.hwnd)).toEqual(['ue-bp'])

    wm.deckJumpToPage('ue-main', PRIMARY_ID)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'ue-main' })
    expect(wm.moveActiveWindowToDisplay('l')).toBe(true)
    windows = windows.map((w) => (w.hwnd === 'ue-main' ? { ...w, displayId: LEFT_ID } : w))
    const mergedBpOnLeft = rects.get('ue-bp')!
    expect(mergedBpOnLeft.w).toBe(bpBounds.w)
    expect(mergedBpOnLeft.h).toBe(bpBounds.h)
    expect(mergedBpOnLeft.x).toBeGreaterThanOrEqual(LEFT_AREA.x)
    expect(mergedBpOnLeft.x + mergedBpOnLeft.w).toBeLessThanOrEqual(LEFT_AREA.x + LEFT_AREA.w)

    // 4) 在 Win+D（desktop 阶段）直接切出至 free 模式：推到屏幕边缘的 Follower 必须还原回屏内位置
    wm.deckToggleDesktop(LEFT_ID)
    expect(wm.getDeckState(LEFT_ID).phase).toBe('desktop')
    expect(rects.get('ue-bp')!.x).not.toBe(mergedBpOnLeft.x)
    wm.setMode('free')
    // 清除 perMonitor 覆写后验证 deactivateDeckDisplay / dispose 对边缘 Follower 的复位
    wm.dispose()
    expect(rects.get('ue-bp')).toEqual(mergedBpOnLeft)
  })
})
