import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DockActivityTracker,
  IpcGatewayService,
  OSBridgeService,
  WindowLayoutManager,
  type CursorPoint,
  type DockActivityReason,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  DEFAULT_DECK_CONFIG,
  getDeckHudMetrics,
  type DeckState,
  type DisplayMetrics,
  type OsWindowInfo,
} from '@superagent/shared'

afterEach(() => {
  vi.useRealTimers()
})

function makeDisplay(id: string, x: number, isPrimary = false, w = 1920, h = 1080): DisplayMetrics {
  return {
    id,
    displayKey: `key-${id}`,
    isPrimary,
    boundsDip: { x, y: 0, w, h },
    workAreaDip: { x, y: 40, w, h: h - 40 },
    boundsPx: { x, y: 0, w, h },
    workAreaPx: { x, y: 40, w, h: h - 40 },
    scaleFactor: 1,
  }
}

function makeWindow(
  hwnd: string,
  displayId: string,
  x: number,
  overrides: Partial<OsWindowInfo> = {}
): OsWindowInfo {
  return {
    hwnd,
    title: `Win ${hwnd}`,
    processName: 'code.exe',
    bounds: { x, y: 100, w: 900, h: 600 },
    displayId,
    isMinimized: false,
    isMaximized: false,
    isForeground: false,
    isSuperagent: false,
    windowRole: 'managed',
    ...overrides,
  }
}

describe('Phase 25: Multi-monitor Dock hide/sink & raise visibility', () => {
  it('DockActivityTracker handles single-display zero-polling, init priority, jitter immunity, cumulative slow move, cross-edge 1px, pointer activity, unmanaged display, unplug, and suspend', () => {
    vi.useFakeTimers()

    let displays: string[] = ['d1']
    let cursor: CursorPoint = { x: 100, y: 100 }
    let focused: string | null = null
    const events: Array<{ displayId: string; reason: DockActivityReason }> = []

    const resolveDisplayIdForPoint = (pt: CursorPoint) => {
      if (displays.length === 1) return displays[0]
      if (pt.x < 1920) return displays.includes('d1') ? 'd1' : displays[0]
      if (pt.x < 3840) return displays.includes('d2') ? 'd2' : displays[displays.length - 1]
      return displays.includes('d3') ? 'd3' : displays[displays.length - 1]
    }

    const tracker = new DockActivityTracker({
      getCursorPoint: () => ({ ...cursor }),
      resolveDisplayIdForPoint,
      resolveFocusedDisplayId: () => focused,
      listDisplayIds: () => [...displays],
      getPrimaryDisplayId: () => displays[0] ?? 'd1',
      onActiveDisplayChanged: (displayId, reason) => {
        events.push({ displayId, reason })
      },
      moveThresholdDip: 4,
      pollIntervalMs: 60,
    })

    // 1. 单屏：不启动定时器且激活唯一屏
    tracker.start()
    expect(tracker.getActiveDisplayId()).toBe('d1')
    expect(vi.getTimerCount()).toBe(0)
    expect(events).toEqual([{ displayId: 'd1', reason: 'init' }])
    tracker.dispose()

    // 2. 多屏初始解析优先级：focused > cursor > primary
    events.length = 0
    displays = ['d1', 'd2', 'd3']
    cursor = { x: 2200, y: 300 } // d2
    focused = 'd3'
    const trackerFocused = new DockActivityTracker({
      getCursorPoint: () => ({ ...cursor }),
      resolveDisplayIdForPoint,
      resolveFocusedDisplayId: () => focused,
      listDisplayIds: () => [...displays],
      getPrimaryDisplayId: () => 'd1',
      onActiveDisplayChanged: (displayId, reason) => events.push({ displayId, reason }),
      moveThresholdDip: 4,
      pollIntervalMs: 60,
    })
    trackerFocused.start()
    expect(trackerFocused.getActiveDisplayId()).toBe('d3')
    expect(events).toEqual([{ displayId: 'd3', reason: 'init' }])
    expect(vi.getTimerCount()).toBe(1)
    trackerFocused.dispose()

    // cursor 优先于 primary（focused 为 null）
    events.length = 0
    focused = null
    cursor = { x: 2200, y: 300 } // d2
    const trackerCursor = new DockActivityTracker({
      getCursorPoint: () => ({ ...cursor }),
      resolveDisplayIdForPoint,
      resolveFocusedDisplayId: () => focused,
      listDisplayIds: () => [...displays],
      getPrimaryDisplayId: () => 'd1',
      onActiveDisplayChanged: (displayId, reason) => events.push({ displayId, reason }),
      moveThresholdDip: 4,
      pollIntervalMs: 60,
    })
    trackerCursor.start()
    expect(trackerCursor.getActiveDisplayId()).toBe('d2')
    expect(events).toEqual([{ displayId: 'd2', reason: 'init' }])
    trackerCursor.dispose()

    // 无 focused 与 cursor 时回退到 primary
    events.length = 0
    const trackerPrimary = new DockActivityTracker({
      getCursorPoint: () => null,
      resolveDisplayIdForPoint,
      resolveFocusedDisplayId: () => null,
      listDisplayIds: () => [...displays],
      getPrimaryDisplayId: () => 'd1',
      onActiveDisplayChanged: (displayId, reason) => events.push({ displayId, reason }),
      moveThresholdDip: 4,
      pollIntervalMs: 60,
    })
    trackerPrimary.start()
    expect(trackerPrimary.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([{ displayId: 'd1', reason: 'init' }])
    trackerPrimary.dispose()

    // 3. 焦点切到 d2 而鼠标静止在 d1：d1 微抖 (<4px) 不抢回，累计慢移到 >=4px 唤醒 d1
    cursor = { x: 500, y: 500 } // d1
    const trackerActive = new DockActivityTracker({
      getCursorPoint: () => ({ ...cursor }),
      resolveDisplayIdForPoint,
      resolveFocusedDisplayId: () => focused,
      listDisplayIds: () => [...displays],
      getPrimaryDisplayId: () => 'd1',
      onActiveDisplayChanged: (displayId, reason) => events.push({ displayId, reason }),
      moveThresholdDip: 4,
      pollIntervalMs: 60,
    })
    trackerActive.start()
    expect(trackerActive.notifyDisplayActivity('d2', 'window-foreground')).toBe(true)
    expect(trackerActive.getActiveDisplayId()).toBe('d2')
    events.length = 0

    // 0px 静止轮询
    vi.advanceTimersByTime(120)
    expect(trackerActive.getActiveDisplayId()).toBe('d2')
    expect(events).toEqual([])

    // 累计 3px 微抖（1px -> 2px -> 3px）
    cursor = { x: 501, y: 500 }
    vi.advanceTimersByTime(60)
    cursor = { x: 502, y: 500 }
    vi.advanceTimersByTime(60)
    cursor = { x: 503, y: 500 }
    vi.advanceTimersByTime(60)
    expect(trackerActive.getActiveDisplayId()).toBe('d2')
    expect(events).toEqual([])

    // 第 4 个 1px 移动累计到 4px，不更新锚点的设计保证立即唤醒 d1
    cursor = { x: 504, y: 500 }
    vi.advanceTimersByTime(60)
    expect(trackerActive.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([{ displayId: 'd1', reason: 'cursor-move' }])

    // 4. 跨屏边界仅移动 1px（1919 -> 1920）立即切到 d2
    events.length = 0
    cursor = { x: 1919, y: 500 }
    vi.advanceTimersByTime(60)
    expect(trackerActive.getActiveDisplayId()).toBe('d1')
    cursor = { x: 1920, y: 500 }
    vi.advanceTimersByTime(60)
    expect(trackerActive.getActiveDisplayId()).toBe('d2')
    expect(events).toEqual([{ displayId: 'd2', reason: 'cursor-move' }])

    // 5. 不移动鼠标，d1 发生点击/滚轮（pointer-activity）立即切到 d1
    events.length = 0
    expect(trackerActive.notifyDisplayActivity('d1', 'pointer-activity')).toBe(true)
    expect(trackerActive.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([{ displayId: 'd1', reason: 'pointer-activity' }])

    // 6. 切换到未受管第 3 屏 d3（使 d1/d2 两个受管屏 Dock 均隐藏）
    events.length = 0
    expect(trackerActive.notifyDisplayActivity('d3', 'window-foreground')).toBe(true)
    expect(trackerActive.getActiveDisplayId()).toBe('d3')
    expect(events).toEqual([{ displayId: 'd3', reason: 'window-foreground' }])

    // 7. 挂起时停止轮询与忽略通知，恢复时重启轮询并对齐至当前光标/焦点屏
    events.length = 0
    trackerActive.setSuspended(true)
    expect(vi.getTimerCount()).toBe(0)
    expect(trackerActive.notifyDisplayActivity('d1', 'pointer-activity')).toBe(false)
    cursor = { x: 100, y: 100 }
    expect(trackerActive.pollCursor()).toBe(false)
    expect(trackerActive.getActiveDisplayId()).toBe('d3')
    trackerActive.setSuspended(false)
    expect(vi.getTimerCount()).toBe(1)
    expect(trackerActive.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([{ displayId: 'd1', reason: 'display-reconcile' }])

    // 8. 拔掉当前活跃屏 d3，reconcileDisplays 自动回退到可用屏
    expect(trackerActive.notifyDisplayActivity('d3', 'window-foreground')).toBe(true)
    events.length = 0
    displays = ['d1', 'd2']
    cursor = { x: 2500, y: 200 } // d2
    focused = null
    trackerActive.reconcileDisplays()
    expect(trackerActive.getActiveDisplayId()).toBe('d2')
    expect(events).toEqual([{ displayId: 'd2', reason: 'display-reconcile' }])
    expect(vi.getTimerCount()).toBe(1)

    // 9. 降至单屏停止轮询并锁定唯一屏
    events.length = 0
    displays = ['d1']
    trackerActive.reconcileDisplays()
    expect(trackerActive.getActiveDisplayId()).toBe('d1')
    expect(vi.getTimerCount()).toBe(0)
    expect(events).toEqual([{ displayId: 'd1', reason: 'display-reconcile' }])

    trackerActive.dispose()
  })

  it('WindowLayoutManager reports onDisplayActivity for deck navigation, expand, jump, home, moveWindowToDisplay, and win-foreground', () => {
    vi.useFakeTimers()
    const primary = makeDisplay('primary', 0, true)
    const secondary = makeDisplay('secondary', 1920, false)
    const windows: OsWindowInfo[] = [
      makeWindow('p1', 'primary', 100),
      makeWindow('s1', 'secondary', 2020),
    ]
    const activities: Array<{ displayId: string; reason: string }> = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => windows,
      getWorkArea: (displayId) => (displayId === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      applyStackBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      onDisplayActivity: (displayId, reason) => {
        activities.push({ displayId, reason })
      },
    })

    wm.relayout('startup')
    expect(activities).toEqual([])

    // 从 primary 主页向右翻页进入 primary deck，再跨屏到 secondary
    wm.deckNavigate('r', 'primary')
    expect(activities.at(-1)).toEqual({ displayId: 'primary', reason: 'deck-operation' })

    wm.deckNavigate('r', 'primary')
    expect(activities.at(-1)).toEqual({ displayId: 'secondary', reason: 'deck-operation' })

    wm.deckExpandActive('secondary')
    expect(activities.at(-1)).toEqual({ displayId: 'secondary', reason: 'deck-operation' })

    wm.deckJumpToPage('p1', 'primary')
    expect(activities.at(-1)).toEqual({ displayId: 'primary', reason: 'deck-operation' })

    wm.deckFocusHome('primary')
    expect(activities.at(-1)).toEqual({ displayId: 'primary', reason: 'deck-operation' })

    wm.moveWindowToDisplay('p1', 'secondary')
    expect(activities.at(-1)).toEqual({ displayId: 'secondary', reason: 'wm-operation' })

    // moveWindowToDisplay 触发的布局抑制窗口期内不泄漏 win-foreground，窗口期结束后正常上报
    vi.advanceTimersByTime(300)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 's1' })
    expect(activities.at(-1)).toEqual({ displayId: 'secondary', reason: 'window-foreground' })

    wm.dispose()
  })

  it('DeckHudOverlay renders smooth sink/rise styles for default, dockVisible=true, and dockVisible=false', async () => {
    const hudModPath = '../packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { DeckHudOverlay } = (await import(hudModPath)) as {
      DeckHudOverlay: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const deckState: DeckState = {
      displayId: 'd1',
      active: true,
      hasHome: true,
      phase: 'deck',
      pagerSide: 'right',
      peekWidthDip: DEFAULT_DECK_CONFIG.peekWidthDip,
      pages: [{ hwnd: 'w1', title: 'Editor', processName: 'code.exe' }],
      minimizedPages: [],
      activeIndex: 0,
      activeHwnd: 'w1',
      showDeckHud: true,
      deckHudSize: 48,
    }
    const baseProps = {
      deckState,
      onFocusHome: () => undefined,
      onNavigate: () => undefined,
      onJumpToPage: () => undefined,
      onOpenLauncher: () => undefined,
    }

    const renderHud = (extraProps: Record<string, unknown> = {}) =>
      renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          { locale: 'zh-CN' },
          React.createElement(DeckHudOverlay, { ...baseProps, ...extraProps })
        )
      )

    const defaultHtml = renderHud()
    expect(defaultHtml).toContain('data-deck-hud-visible="true"')
    expect(defaultHtml).toContain('aria-hidden="false"')
    expect(defaultHtml).not.toContain('inert=""')
    expect(defaultHtml).toContain('translate3d(0, 0, 0)')
    expect(defaultHtml).toContain('opacity:1')
    expect(defaultHtml).toContain('pointer-events:auto')
    expect(defaultHtml).toContain('visibility:visible')

    const visibleHtml = renderHud({ dockVisible: true })
    expect(visibleHtml).toContain('data-deck-hud-visible="true"')
    expect(visibleHtml).toContain('aria-hidden="false"')
    expect(visibleHtml).not.toContain('inert=""')
    expect(visibleHtml).toContain('translate3d(0, 0, 0)')

    const hud = getDeckHudMetrics(48)
    const expectedOffset = hud.barHeightDip + hud.bottomOffsetDip + 16
    expect(expectedOffset).toBeGreaterThanOrEqual(hud.barHeightDip + hud.bottomOffsetDip)

    const hiddenHtml = renderHud({ dockVisible: false })
    expect(hiddenHtml).toContain('data-deck-hud-visible="false"')
    expect(hiddenHtml).toContain('aria-hidden="true"')
    expect(hiddenHtml).toContain('inert=""')
    expect(hiddenHtml).toContain('data-deck-hud-pill="true"')
    expect(hiddenHtml).toContain(`translate3d(0, ${expectedOffset}px, 0)`)
    expect(hiddenHtml).toContain('opacity:0')
    expect(hiddenHtml).toContain('pointer-events:none')
    expect(hiddenHtml).toContain('visibility:hidden')
  })

  it('guards win-foreground suppression/skipDisplayActivity and OSBridgeService.getWindowDisplayIdByHwnd invalid handles (P1)', async () => {
    const primary = makeDisplay('primary', 0, true)
    const secondary = makeDisplay('secondary', 1920, false)
    const windows: OsWindowInfo[] = [
      makeWindow('p1', 'primary', 100),
      makeWindow('s1', 'secondary', 2020),
    ]
    const activities: Array<{ displayId: string; reason: string }> = []
    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => windows,
      getWorkArea: (displayId) => (displayId === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      applyStackBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      onDisplayActivity: (displayId, reason) => activities.push({ displayId, reason }),
    })

    wm.relayout('startup')
    expect(wm.isSuppressingEvents()).toBe(true)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 's1' })
    expect(activities).toEqual([])

    vi.useFakeTimers()
    vi.advanceTimersByTime(1000)
    expect(wm.isSuppressingEvents()).toBe(false)

    // skipDisplayActivity=true 不应重复/反向覆盖活跃屏
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 's1' }, { skipDisplayActivity: true })
    expect(activities).toEqual([])

    // 显式 suppressEventsFor(500) 期间不泄漏 win-foreground
    wm.suppressEventsFor(500)
    expect(wm.isSuppressingEvents()).toBe(true)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'p1' })
    expect(activities).toEqual([])

    vi.advanceTimersByTime(600)
    expect(wm.isSuppressingEvents()).toBe(false)
    wm.handleWinEvent({ type: 'win-foreground', hwnd: 'p1' })
    expect(activities).toEqual([{ displayId: 'primary', reason: 'window-foreground' }])
    wm.dispose()

    const ctx = new Context()
    const deps: HostRuntimeDeps = {
      userdataDir: '',
      repoRoot: '',
      sharedRuntimeDir: '',
      disableWin32Mutations: true,
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    const osb = new OSBridgeService(ctx)
    expect(osb.getWindowDisplayIdByHwnd('')).toBeNull()
    expect(osb.getWindowDisplayIdByHwnd('not-a-number')).toBeNull()
    expect(osb.getWindowDisplayIdByHwnd('0')).toBeNull()
    expect(osb.getWindowDisplayIdByHwnd('0', { requireForeground: true })).toBeNull()
    await ctx.fiber.dispose()
  })

  it('reports activity on expanded minimize, tiling maximize-restore/split/resize/float, and avoids stealing primary focus when exiting all-scope show-desktop from secondary (P2)', () => {
    const primary = makeDisplay('primary', 0, true)
    const secondary = makeDisplay('secondary', 1920, false)
    const deckWindows: OsWindowInfo[] = [
      makeWindow('p1', 'primary', 100),
      makeWindow('s1', 'secondary', 2020),
    ]
    const deckActivities: Array<{ displayId: string; reason: string }> = []
    const focusedHomes: string[] = []
    const wmDeck = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => deckWindows,
      getWorkArea: (displayId) => (displayId === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      applyStackBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      emitState: () => undefined,
      emitDeckState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      focusAgentHome: (displayId) => {
        if (displayId) focusedHomes.push(displayId)
      },
      onDisplayActivity: (displayId, reason) => deckActivities.push({ displayId, reason }),
    })

    wmDeck.relayout('startup')
    wmDeck.deckExpandActive('secondary')
    deckActivities.length = 0
    expect(wmDeck.minimizeActive()).toBe(true)
    expect(wmDeck.getDeckState('secondary').phase).toBe('deck')
    expect(deckActivities).toEqual([{ displayId: 'secondary', reason: 'deck-operation' }])

    // 主屏处于 home 阶段，副屏处于 deck 阶段；从副屏退出 scope='all' 显示桌面时不应 focusAgentHome('primary')
    wmDeck.deckFocusHome('primary')
    expect(wmDeck.deckToggleDesktop('secondary', { scope: 'all' }).active).toBe(true)
    focusedHomes.length = 0
    deckActivities.length = 0
    expect(wmDeck.deckToggleDesktop('secondary', { scope: 'all' }).active).toBe(false)
    expect(focusedHomes).toEqual([])
    expect(deckActivities).toEqual([{ displayId: 'secondary', reason: 'deck-operation' }])
    wmDeck.dispose()

    // 平铺模式下最大化还原、toggleSplit、resizeActive、toggleActiveFloating 均上报 onDisplayActivity
    const tilingWindows: OsWindowInfo[] = [
      makeWindow('t1', 'primary', 100),
      makeWindow('t2', 'primary', 1020),
    ]
    const tilingActivities: Array<{ displayId: string; reason: string }> = []
    const wmTiling = new WindowLayoutManager({
      initialMode: 'tiling',
      listDisplays: () => [primary, secondary],
      getManagedDisplays: () => [primary, secondary],
      listWindows: () => tilingWindows,
      getWorkArea: (displayId) => (displayId === 'secondary' ? secondary.workAreaPx : primary.workAreaPx),
      applyBatch: (placements) => ({ applied: placements.map((p) => p.hwnd), failed: [] }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      onDisplayActivity: (displayId, reason) => tilingActivities.push({ displayId, reason }),
    })

    wmTiling.relayout('startup')
    expect(wmTiling.toggleMaximizeActive()).toBe(true)
    tilingActivities.length = 0
    expect(wmTiling.minimizeActive()).toBe(true)
    expect(tilingActivities).toEqual([{ displayId: 'primary', reason: 'wm-operation' }])

    tilingActivities.length = 0
    expect(wmTiling.toggleSplit('t1')).toBe(true)
    expect(tilingActivities).toEqual([{ displayId: 'primary', reason: 'wm-operation' }])

    tilingActivities.length = 0
    expect(wmTiling.resizeActive(0.05, 't1')).toBe(true)
    expect(tilingActivities).toEqual([{ displayId: 'primary', reason: 'wm-operation' }])

    tilingActivities.length = 0
    wmTiling.toggleActiveFloating()
    expect(tilingActivities).toEqual([{ displayId: 'primary', reason: 'wm-operation' }])
    wmTiling.dispose()
  })

  it('DockActivityTracker ignores first static anchor poll after null start and realigns active display on resume from suspend (P3)', () => {
    vi.useFakeTimers()

    let cursor: CursorPoint | null = null
    let focused: string | null = 'd1'
    const events: Array<{ displayId: string; reason: DockActivityReason }> = []
    const resolveDisplayIdForPoint = (pt: CursorPoint) => (pt.x < 1920 ? 'd1' : 'd2')

    const tracker = new DockActivityTracker({
      getCursorPoint: () => (cursor ? { ...cursor } : null),
      resolveDisplayIdForPoint,
      resolveFocusedDisplayId: () => focused,
      listDisplayIds: () => ['d1', 'd2'],
      getPrimaryDisplayId: () => 'd1',
      onActiveDisplayChanged: (displayId, reason) => events.push({ displayId, reason }),
      moveThresholdDip: 4,
      pollIntervalMs: 60,
    })

    // start() 时光标为 null（UAC / 锁屏），活跃屏由 focused 设为 d1
    tracker.start()
    expect(tracker.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([{ displayId: 'd1', reason: 'init' }])

    // 首次拿到静止在 d2 的坐标时，只补建锚点，不应误报 cursor-move 抢走活跃屏
    events.length = 0
    cursor = { x: 2400, y: 400 }
    expect(tracker.pollCursor()).toBe(false)
    expect(tracker.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([])

    // 光标静止或移动 <4px 仍保持 d1
    cursor = { x: 2403, y: 400 }
    expect(tracker.pollCursor()).toBe(false)
    expect(tracker.getActiveDisplayId()).toBe('d1')

    // 累计真实移动 >=4px 后切换至 d2
    cursor = { x: 2404, y: 400 }
    expect(tracker.pollCursor()).toBe(true)
    expect(tracker.getActiveDisplayId()).toBe('d2')
    expect(events).toEqual([{ displayId: 'd2', reason: 'cursor-move' }])

    // Panic 挂起期间焦点与光标切至 d1；退出挂起时立即对齐到 d1 无需再挪 4px
    events.length = 0
    tracker.setSuspended(true)
    focused = 'd1'
    cursor = { x: 300, y: 300 }
    tracker.setSuspended(false)
    expect(tracker.getActiveDisplayId()).toBe('d1')
    expect(events).toEqual([{ displayId: 'd1', reason: 'display-reconcile' }])

    tracker.dispose()
  })
})
