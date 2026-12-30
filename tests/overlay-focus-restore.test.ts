import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  IpcGatewayService,
  OSBridgeService,
  OverlayFocusController,
  WindowSwitcherController,
  type HostRuntimeDeps,
  type OverlayFallbackContext,
  type OverlayFocusDeps,
  type OverlayFocusSnapshot,
} from '@superagent/host-kernel'
import { WindowSwitcherService } from '../packages/builtin-plugins/src/plugin-window-switcher/host'
import { WindowManagerService } from '../packages/builtin-plugins/src/plugin-window-manager/host'

function createOverlayFocusHarness(
  initial?: Partial<OverlayFocusSnapshot>,
  opts?: { now?: () => number; enterGraceMs?: number }
) {
  const state: OverlayFocusSnapshot = {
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
    primaryDeckActive: true,
    primaryDeckPhase: 'deck',
    primaryAgentHomeFull: false,
    targetDeckActive: true,
    targetDeckPhase: 'deck',
    targetDeckActiveHwnd: '10',
    isShowDesktopActive: false,
    wmFocusedHwnd: '10',
    mruExternalHwnd: '10',
    ...initial,
  }

  const calls: string[] = []
  const aliveExternal = new Set(['10', '20', '30', '99', 'popup-1', 'owner-1'])
  const aliveParked = new Set(['p1'])
  let explorerAlive = true
  let settingsAlive = true
  let edgeDockAlive = true
  let homeAlive = true
  let desktopAlive = true

  const fallbackOverrides: Partial<OverlayFallbackContext> = {}

  const deps: OverlayFocusDeps = {
    getSnapshot: (targetDisplayId) => ({
      ...state,
      ...(targetDisplayId ? { targetDisplayId } : {}),
    }),
    getFallbackContext: (displayId) => {
      const id = displayId ?? state.targetDisplayId
      const isPrimary = id === state.primaryDisplayId
      return {
        displayId: id,
        deckActive: isPrimary ? state.primaryDeckActive : state.targetDeckActive,
        deckHasHome: isPrimary && state.primaryDeckActive,
        deckPhase: isPrimary ? state.primaryDeckPhase : state.targetDeckPhase,
        deckActiveHwnd: state.targetDeckActiveHwnd,
        isShowDesktopActive: state.isShowDesktopActive,
        wmFocusedHwnd: state.wmFocusedHwnd,
        mruExternalHwnd: state.mruExternalHwnd,
        ...fallbackOverrides,
      }
    },
    isExternalWindowAlive: (hwnd) => aliveExternal.has(hwnd),
    isParkedWindowAlive: (hwnd) => aliveParked.has(hwnd),
    isAgentSettingsAlive: () => settingsAlive,
    focusExternalWindow: (hwnd) => {
      if (!aliveExternal.has(hwnd)) return false
      calls.push(`focusExternal:${hwnd}`)
      return true
    },
    focusExplorer: (displayId) => {
      if (!explorerAlive) return false
      calls.push(`focusExplorer:${displayId ?? 'auto'}`)
      return true
    },
    focusParkedWindow: (hwnd, displayId) => {
      if (!aliveParked.has(hwnd)) return false
      calls.push(`focusParked:${displayId}:${hwnd}`)
      return true
    },
    focusAgentSettings: () => {
      if (!settingsAlive) return false
      calls.push('focusSettings')
      return true
    },
    focusEdgeDock: (pluginId, focusTier2) => {
      if (!edgeDockAlive) return false
      calls.push(`focusEdgeDock:${pluginId}:tier2=${focusTier2}`)
      return true
    },
    focusAgentHome: (displayId) => {
      if (!homeAlive) return false
      calls.push(`focusHome:${displayId}`)
      return true
    },
    focusDesktopWindow: (displayId, tier2PluginId) => {
      if (!desktopAlive) return false
      calls.push(`focusDesktop:${displayId}:${tier2PluginId ?? 'shell'}`)
      return true
    },
    ...(opts?.now ? { now: opts.now } : {}),
    ...(opts?.enterGraceMs !== undefined ? { enterGraceMs: opts.enterGraceMs } : {}),
  }

  return {
    state,
    calls,
    aliveExternal,
    aliveParked,
    fallbackOverrides,
    setExplorerAlive: (v: boolean) => {
      explorerAlive = v
    },
    setSettingsAlive: (v: boolean) => {
      settingsAlive = v
    },
    setEdgeDockAlive: (v: boolean) => {
      edgeDockAlive = v
    },
    setHomeAlive: (v: boolean) => {
      homeAlive = v
    },
    setDesktopAlive: (v: boolean) => {
      desktopAlive = v
    },
    controller: new OverlayFocusController(deps),
  }
}

describe('Win-key Launchpad and overlay focus restoration', () => {
  it('restores focus to the previous external window after opening and closing Launchpad', () => {
    const h = createOverlayFocusHarness({
      focusedExternalWindow: { hwnd: '20', displayId: 'primary' },
    })

    const captured = h.controller.onOverlayOpening({
      wasOverlayOpen: false,
      shouldFocus: true,
      targetDisplayId: 'primary',
    })
    expect(captured).toEqual({
      kind: 'external',
      hwnd: '20',
      fallbackDisplayId: 'primary',
    })

    const res = h.controller.restoreOnClose({ displayId: 'primary' })
    expect(res).toEqual({ restored: true, surface: 'external' })
    expect(h.calls).toEqual(['focusExternal:20'])
    expect(h.controller.getReturnTarget()).toBeNull()
  })

  it('restores popup/dialog HWND directly and falls back to rootOwnerHwnd if popup closed', () => {
    const h1 = createOverlayFocusHarness({
      focusedExternalWindow: {
        hwnd: 'popup-1',
        rootOwnerHwnd: 'owner-1',
        displayId: 'primary',
      },
    })
    h1.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
    expect(h1.controller.restoreOnClose()).toEqual({ restored: true, surface: 'external' })
    expect(h1.calls).toEqual(['focusExternal:popup-1'])

    const h2 = createOverlayFocusHarness({
      focusedExternalWindow: {
        hwnd: 'popup-1',
        rootOwnerHwnd: 'owner-1',
        displayId: 'primary',
      },
    })
    h2.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
    h2.aliveExternal.delete('popup-1')
    expect(h2.controller.restoreOnClose()).toEqual({
      restored: true,
      surface: 'external-owner',
    })
    expect(h2.calls).toEqual(['focusExternal:owner-1'])
  })

  it('falls back to active deck card or AgentHome when the previous window was closed from Launchpad Dock', () => {
    const h = createOverlayFocusHarness({
      focusedExternalWindow: { hwnd: '20', displayId: 'primary' },
      targetDeckActiveHwnd: '10',
    })
    h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
    // User closes window '20' inside Launchpad Dock before pressing Win to dismiss
    h.aliveExternal.delete('20')
    expect(h.controller.restoreOnClose({ displayId: 'primary' })).toEqual({
      restored: true,
      surface: 'external-fallback',
    })
    expect(h.calls).toEqual(['focusExternal:10'])

    // When all deck windows are closed, falls back to AgentHome on primary deck display
    const hEmpty = createOverlayFocusHarness({
      focusedExternalWindow: { hwnd: '20', displayId: 'primary' },
      targetDeckActiveHwnd: null,
    })
    hEmpty.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
    hEmpty.aliveExternal.delete('20')
    expect(hEmpty.controller.restoreOnClose({ displayId: 'primary' })).toEqual({
      restored: true,
      surface: 'agent-home',
    })
    expect(hEmpty.calls).toEqual(['focusHome:primary'])
  })

  it('restores focus to AgentHome, FileExplorer, ParkedWindow, AgentSettings, EdgeDock, and Desktop/Tier2', () => {
    // 1. AgentHome (home chat composer or router-viewer)
    {
      const h = createOverlayFocusHarness({
        primaryDeckPhase: 'home',
        primaryAgentHomeFull: true,
        focusedAgentHomeDisplayId: 'primary',
        wmFocusedHwnd: null,
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'agent-home' })
      expect(h.calls).toEqual(['focusHome:primary'])
    }

    // 2. FileExplorer (Win+E)
    {
      const h = createOverlayFocusHarness({
        isExplorerOpen: true,
        explorerDisplayId: 'primary',
        isExplorerFocused: true,
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'explorer' })
      expect(h.calls).toEqual(['focusExplorer:primary'])
    }

    // 3. Parked window (Win+W)
    {
      const h = createOverlayFocusHarness({
        parkedFocus: { displayId: 'primary', hwnd: 'p1' },
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'parked' })
      expect(h.calls).toEqual(['focusParked:primary:p1'])
    }

    // 4. AgentSettings window
    {
      const h = createOverlayFocusHarness({
        isAgentSettingsFocused: true,
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({
        restored: true,
        surface: 'agent-settings',
      })
      expect(h.calls).toEqual(['focusSettings'])
    }

    // 5. Retained (pinned/persistent) EdgeDock with Tier 2 WebContentsView
    {
      const h = createOverlayFocusHarness({
        focusedRetainedEdgeDock: { pluginId: 'dock.notes', focusTier2: true },
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'edge-dock' })
      expect(h.calls).toEqual(['focusEdgeDock:dock.notes:tier2=true'])
    }

    // 6. Desktop in desktop phase / free mode / Tier 2 desktop widget
    {
      const h = createOverlayFocusHarness({
        primaryDeckPhase: 'desktop',
        targetDeckPhase: 'desktop',
        focusedDesktop: {
          displayId: 'primary',
          tier2PluginId: 'widget.terminal',
          deckPhase: 'desktop',
        },
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'desktop' })
      expect(h.calls).toEqual(['focusDesktop:primary:widget.terminal'])
    }

    // 7. Clicking DeckHudOverlay button inside desktopWindow during 'deck' phase restores active deck card
    {
      const h = createOverlayFocusHarness({
        focusedDesktop: {
          displayId: 'primary',
          deckPhase: 'deck',
          deckActiveHwnd: '10',
        },
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'external' })
      expect(h.calls).toEqual(['focusExternal:10'])
    }

    // 8. Topbar click (transient chrome focus) falls back to wmFocusedHwnd or AgentHome
    {
      const hExternal = createOverlayFocusHarness({
        wmFocusedHwnd: '30',
      })
      hExternal.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(hExternal.controller.restoreOnClose()).toEqual({
        restored: true,
        surface: 'external',
      })
      expect(hExternal.calls).toEqual(['focusExternal:30'])

      const hHome = createOverlayFocusHarness({
        primaryDeckPhase: 'home',
        primaryAgentHomeFull: true,
        wmFocusedHwnd: null,
      })
      hHome.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(hHome.controller.restoreOnClose()).toEqual({
        restored: true,
        surface: 'agent-home',
      })
      expect(hHome.calls).toEqual(['focusHome:primary'])
    }
  })

  it('preserves original focus target across overlay-to-overlay view switches', () => {
    const h = createOverlayFocusHarness({
      focusedExternalWindow: { hwnd: '99', displayId: 'secondary' },
    })

    // Open Launchpad via Win key
    h.controller.onOverlayOpening({
      wasOverlayOpen: false,
      shouldFocus: true,
      targetDisplayId: 'secondary',
    })
    // Now overlay window owns foreground, so focusedExternalWindow becomes null
    h.state.focusedExternalWindow = null

    // Switch directly from Launchpad -> Launcher -> Health
    h.controller.onOverlayOpening({
      wasOverlayOpen: true,
      shouldFocus: true,
      targetDisplayId: 'secondary',
    })
    h.controller.onOverlayOpening({
      wasOverlayOpen: true,
      shouldFocus: true,
      targetDisplayId: 'secondary',
    })

    expect(h.controller.restoreOnClose({ displayId: 'secondary' })).toEqual({
      restored: true,
      surface: 'external',
    })
    expect(h.calls).toEqual(['focusExternal:99'])
  })

  it('skips focus restoration when closed by explicit focus/launch actions or non-focusing Alt+Tab', () => {
    // 1. Explicit restoreFocus: false (outside-click, Dock window activation, app launch)
    {
      const h = createOverlayFocusHarness({
        focusedExternalWindow: { hwnd: '10', displayId: 'primary' },
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
      expect(h.controller.restoreOnClose({ restoreFocus: false })).toEqual({
        restored: false,
        surface: null,
      })
      expect(h.calls).toEqual([])
      expect(h.controller.getReturnTarget()).toBeNull()
    }

    // 2. Non-focusing Alt+Tab overlay (shouldFocus: false) cancelled via Esc
    {
      const h = createOverlayFocusHarness({
        focusedExternalWindow: { hwnd: '10', displayId: 'primary' },
      })
      h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: false })
      expect(h.controller.didOverlayTakeFocus()).toBe(false)
      expect(h.controller.restoreOnClose()).toEqual({
        restored: false,
        surface: null,
      })
      expect(h.calls).toEqual([])
    }
  })

  it('guards against early external-foreground race and tracks genuine cross-monitor focus switches', () => {
    let nowMs = 1000
    const h = createOverlayFocusHarness(
      {
        primaryDeckPhase: 'home',
        primaryAgentHomeFull: true,
        focusedAgentHomeDisplayId: 'primary',
        wmFocusedHwnd: null,
      },
      { now: () => nowMs, enterGraceMs: 250 }
    )

    h.controller.onOverlayOpening({ wasOverlayOpen: false, shouldFocus: true })
    // Delayed hook event within 250ms must NOT overwrite AgentHome target
    nowMs = 1120
    h.controller.onExternalForeground('10', { displayId: 'primary' })
    expect(h.controller.getReturnTarget()).toEqual({
      kind: 'agent-home',
      displayId: 'primary',
    })

    // User genuinely clicks window '30' on secondary monitor at t = 1400ms, then dismisses Launchpad
    nowMs = 1400
    h.controller.onExternalForeground('30', { displayId: 'secondary' })
    expect(h.controller.restoreOnClose()).toEqual({ restored: true, surface: 'external' })
    expect(h.calls).toEqual(['focusExternal:30'])
  })

  it('integrates cleanly with WindowSwitcherController, OSBridge RPCs, and WindowManagerService', async () => {
    // 1. WindowSwitcherController passes restoreFocus: false on confirm/select, and omits it on cancel
    const overlayEvents: Array<{
      visible: boolean
      mode?: 'alt-hold' | 'manual'
      opts?: { restoreFocus?: boolean }
    }> = []
    const focused: string[] = []
    const switcher = new WindowSwitcherController({
      listWindows: async () => [],
      listWindowsSync: () => [
        {
          hwnd: '10',
          title: 'Editor',
          bounds: { x: 0, y: 0, w: 800, h: 600 },
          isMinimized: false,
          isMaximized: false,
          isSuperagent: false,
          isForeground: true,
        },
        {
          hwnd: '20',
          title: 'Browser',
          bounds: { x: 0, y: 0, w: 800, h: 600 },
          isMinimized: false,
          isMaximized: false,
          isSuperagent: false,
          isForeground: false,
        },
      ],
      focusWindow: (hwnd) => {
        focused.push(hwnd)
        return true
      },
      closeWindow: () => true,
      setOverlayVisible: (visible, mode, opts) => {
        overlayEvents.push({ visible, mode, opts })
      },
      emitState: () => undefined,
      resetHookSession: () => undefined,
    })

    // Sticky Ctrl+Alt+Tab -> Esc cancel: restores previous focus (opts undefined -> restoreFocus defaults true)
    await switcher.openSticky(false)
    switcher.cancel()
    expect(overlayEvents).toEqual([
      { visible: true, mode: 'manual', opts: undefined },
      { visible: false, mode: undefined, opts: undefined },
    ])
    expect(focused).toEqual([])

    // Sticky Ctrl+Alt+Tab -> confirm: suppresses old focus restore so selected window wins cleanly
    overlayEvents.length = 0
    await switcher.openSticky(false)
    switcher.confirm()
    expect(overlayEvents).toEqual([
      { visible: true, mode: 'manual', opts: undefined },
      { visible: false, mode: undefined, opts: { restoreFocus: false } },
    ])
    expect(focused).toEqual(['20'])

    // 2. WindowSwitcherService ignores stale hide if overlay already switched to Launchpad,
    //    and OSBridge / WindowManager clearOverlayReturnTarget hooks fire on explicit focus/activate
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-overlay-focus-'))
    const ctx = new Context()
    try {
      let activeView: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null = null
      let clearCount = 0
      const toggleCalls: Array<{
        view: string | null
        opts?: { focus?: boolean; restoreFocus?: boolean }
      }> = []

      const deps: HostRuntimeDeps = {
        userdataDir: tmpDir,
        repoRoot: process.cwd(),
        sharedRuntimeDir: process.cwd(),
        disableWin32Mutations: true,
        getActiveOverlayView: () => activeView,
        toggleOverlayView: (view, _ctx, opts) => {
          activeView = view
          toggleCalls.push({ view, opts })
        },
        clearOverlayReturnTarget: () => {
          clearCount += 1
        },
      }
      ctx.provide('hostDeps', deps)
      const gw = new IpcGatewayService(ctx)
      new ConfigPatchService(ctx)
      const osb = new OSBridgeService(ctx)
      osb.listOpenWindowsFast = () => [
        {
          hwnd: '10',
          title: 'Editor',
          bounds: { x: 0, y: 0, w: 800, h: 600 },
          isMinimized: false,
          isMaximized: false,
          isSuperagent: false,
          windowRole: 'managed',
        },
      ]
      ctx.plugin(WindowManagerService, { initialMode: 'free' })
      ctx.plugin(WindowSwitcherService)
      await new Promise((r) => setTimeout(r, 20))

      await ctx.get('switcher')!.openManual()
      expect(activeView).toBe('switcher')

      // Simulate Win key switching overlay from 'switcher' -> 'launchpad' before switcher.cancel
      activeView = 'launchpad'
      ctx.get('switcher')!.cancel({ restoreFocus: false })
      expect(activeView).toBe('launchpad')
      expect(toggleCalls).toHaveLength(1)

      await gw.invokeLocal('os.focusWindow', ['10'])
      expect(clearCount).toBe(1)

      await gw.invokeLocal('wm.activateWindow', ['10'])
      expect(clearCount).toBe(2)
    } finally {
      await ctx.fiber.dispose().catch(() => undefined)
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
