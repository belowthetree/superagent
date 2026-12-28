import React from 'react'
import fs from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ChatToggleController,
  IpcGatewayService,
  OSBridgeService,
  WindowLayoutManager,
  type ChatToggleDeps,
  type ChatToggleSnapshot,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  DEFAULT_DECK_CONFIG,
  type DeckPhase,
  type DeckState,
  type DisplayMetrics,
  type OsWindowInfo,
} from '@superagent/shared'
import { isFocusComposerShortcutEvent } from '../packages/builtin-plugins/src/plugin-agent/session-switcher'

describe('Phase 23: Ctrl+L composer focus, Win+S chat switch, and Win+W parked focus', () => {
  it('matches only Ctrl+L in isFocusComposerShortcutEvent', () => {
    expect(
      isFocusComposerShortcutEvent({
        key: 'l',
        ctrlKey: true,
        altKey: false,
        metaKey: false,
      })
    ).toBe(true)
    expect(
      isFocusComposerShortcutEvent({
        key: 'L',
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        shiftKey: false,
      })
    ).toBe(true)
    expect(
      isFocusComposerShortcutEvent({
        key: 'д',
        code: 'KeyL',
        ctrlKey: true,
        altKey: false,
        metaKey: false,
      })
    ).toBe(true)

    expect(
      isFocusComposerShortcutEvent({
        key: 'l',
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        shiftKey: true,
      })
    ).toBe(false)
    expect(
      isFocusComposerShortcutEvent({
        key: 'l',
        ctrlKey: true,
        altKey: true,
        metaKey: false,
      })
    ).toBe(false)
    expect(
      isFocusComposerShortcutEvent({
        key: 'l',
        ctrlKey: true,
        altKey: false,
        metaKey: true,
      })
    ).toBe(false)
    expect(
      isFocusComposerShortcutEvent({
        key: 'l',
        ctrlKey: false,
        altKey: false,
        metaKey: false,
      })
    ).toBe(false)
    expect(
      isFocusComposerShortcutEvent({
        key: 'l',
        ctrlKey: true,
        altKey: false,
        metaKey: false,
        isComposing: true,
      })
    ).toBe(false)
  })

  it('renders Ctrl+L shortcut hint in AgentPanel composer when unfocused', async () => {
    const agentPanelPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentPanel } = (await import(agentPanelPath)) as {
      AgentPanel: React.FC<{
        rpc: {
          invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
          on<T = unknown>(event: string, handler: (payload: T) => void): () => void
        }
        onClose: () => void
      }>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const mockRpc = {
      invoke: async <T = unknown>() => null as T,
      on: () => () => undefined,
    }

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          onClose: () => undefined,
        })
      )
    )
    expect(html).toContain('data-composer-shortcut-hint="ctrl-l"')
    expect(html).toContain('Ctrl+L')
  })

  it('shows Win+W instead of Win+S for parked windows in DeckHudOverlay', async () => {
    const hudPath = '../packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { DeckHudOverlay } = (await import(hudPath)) as {
      DeckHudOverlay: React.FC<{
        deckState: DeckState
        onFocusHome: () => void
        onNavigate: (dir: 'l' | 'r') => void
        onJumpToPage: (hwnd: string) => void
        onOpenLauncher: () => void
      }>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const deckState: DeckState = {
      displayId: 'primary',
      active: true,
      phase: 'deck',
      pagerSide: DEFAULT_DECK_CONFIG.pagerSide,
      peekWidthDip: DEFAULT_DECK_CONFIG.peekWidthDip,
      hasHome: true,
      pages: [{ hwnd: '10', title: 'Editor', processName: 'code' }],
      activeIndex: 0,
      activeHwnd: '10',
      showDeckHud: true,
      animating: false,
      parkedWindows: [
        { hwnd: '20', title: 'Notes', displayId: 'primary', parkedAt: Date.now() },
      ],
      parkedFocusHwnd: null,
    }

    const zhHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState,
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
        })
      )
    )
    expect(zhHtml).toContain('Win+W')
    expect(zhHtml).not.toContain('Win+S')
    expect(zhHtml).toContain('data-deck-hud-size="48"')
    expect(zhHtml).toContain('height:48px')
    expect(zhHtml).toContain('width:22px;height:22px')

    const smHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState: { ...deckState, deckHudSize: 34 },
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
        })
      )
    )
    expect(smHtml).toContain('data-deck-hud-size="34"')
    expect(smHtml).toContain('height:34px')

    const lgHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState: { ...deckState, deckHudSize: 64 },
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
        })
      )
    )
    expect(lgHtml).toContain('data-deck-hud-size="64"')
    expect(lgHtml).toContain('height:64px')
  })

  it('renders deck Dock size range slider (32-72px) in AgentSettingsPanel deck tab', async () => {
    const settingsPath = '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentSettingsPanel } = (await import(settingsPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: {
          invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
          on<T = unknown>(event: string, handler: (payload: T) => void): () => void
        }
        initialTab?: string
        onClose: () => void
      }>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const mockRpc = {
      invoke: async <T = unknown>() => null as T,
      on: () => () => undefined,
    }
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentSettingsPanel, {
          rpc: mockRpc,
          initialTab: 'deck',
          onClose: () => undefined,
        })
      )
    )
    expect(html).toContain('底部 Dock 大小 (48px)')
    expect(html).toContain('data-deck-hud-size-slider="true"')
    expect(html).toContain('type="range"')
    expect(html).toContain('min="32"')
    expect(html).toContain('max="72"')
    expect(html).toContain('value="48"')
  })

  it('renders minimized windows separated by a vertical divider in DeckHudOverlay', async () => {
    const hudPath = '../packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { DeckHudOverlay } = (await import(hudPath)) as {
      DeckHudOverlay: React.FC<{
        deckState: DeckState
        onFocusHome: () => void
        onNavigate: (dir: 'l' | 'r') => void
        onJumpToPage: (hwnd: string) => void
        onOpenLauncher: () => void
      }>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const baseDeckState: DeckState = {
      displayId: 'primary',
      active: true,
      phase: 'deck',
      pagerSide: DEFAULT_DECK_CONFIG.pagerSide,
      peekWidthDip: DEFAULT_DECK_CONFIG.peekWidthDip,
      hasHome: true,
      pages: [{ hwnd: '10', title: 'Editor', processName: 'code' }],
      minimizedPages: [{ hwnd: '30', title: 'Terminal', processName: 'wt' }],
      activeIndex: 0,
      activeHwnd: '10',
      showDeckHud: true,
      deckHudSize: 48,
      animating: false,
    }

    const bothHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState: baseDeckState,
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
        })
      )
    )
    const activeIdx = bothHtml.indexOf('title="Editor"')
    const sepIdx = bothHtml.indexOf('data-deck-hud-minimized-separator="true"')
    const minIdx = bothHtml.indexOf('data-deck-hud-minimized-hwnd="30"')
    expect(activeIdx).toBeGreaterThan(-1)
    expect(sepIdx).toBeGreaterThan(activeIdx)
    expect(minIdx).toBeGreaterThan(sepIdx)
    expect(bothHtml).toContain('Terminal（已最小化 · 点击恢复）')

    // 仅正常窗口：不显示竖线
    const normalOnlyHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState: { ...baseDeckState, minimizedPages: [] },
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
        })
      )
    )
    expect(normalOnlyHtml).not.toContain('data-deck-hud-minimized-separator="true"')
    expect(normalOnlyHtml).not.toContain('data-deck-hud-minimized-hwnd=')

    // 副屏无主页且仅剩最小化窗口：仍渲染 Dock 且不显示多余竖线
    const minOnlySecondaryHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState: {
            ...baseDeckState,
            displayId: 'right',
            hasHome: false,
            pages: [],
            activeHwnd: undefined,
            minimizedPages: [{ hwnd: '40', title: 'Notes', processName: 'notepad' }],
          },
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
        })
      )
    )
    expect(minOnlySecondaryHtml).toContain('data-deck-hud-minimized-hwnd="40"')
    expect(minOnlySecondaryHtml).not.toContain('data-deck-hud-minimized-separator="true"')
  })

  it('defines Win+W and Win+S handling in native key-hook.c', () => {
    const src = fs.readFileSync(
      path.resolve(process.cwd(), 'packages/host-kernel/native/key-hook.c'),
      'utf8'
    )
    for (const token of [
      'EV_WIN_W',
      'win-w',
      'winw-resume',
      'winw-pause',
      '0x57',
      'g_winWSwallowed',
      'EV_WIN_S',
      'win-s',
      '0x53',
    ]) {
      expect(src).toContain(token)
    }
  })

  it('defaults OSBridge Win+S enabled and Win+W disabled, toggling cleanly', async () => {
    const ctx = new Context()
    try {
      const deps: HostRuntimeDeps = {
        userdataDir: process.cwd(),
        repoRoot: process.cwd(),
        sharedRuntimeDir: process.cwd(),
      }
      ctx.provide('hostDeps', deps)
      new IpcGatewayService(ctx)
      const osBridge = new OSBridgeService(ctx)

      expect(osBridge.isWinSHotkeysEnabled()).toBe(true)
      expect(osBridge.isWinWHotkeysEnabled()).toBe(false)

      osBridge.setWinSHotkeysEnabled(false)
      expect(osBridge.isWinSHotkeysEnabled()).toBe(false)
      osBridge.setWinSHotkeysEnabled(true)
      expect(osBridge.isWinSHotkeysEnabled()).toBe(true)

      osBridge.setWinWHotkeysEnabled(true)
      expect(osBridge.isWinWHotkeysEnabled()).toBe(true)
      osBridge.setWinWHotkeysEnabled(false)
      expect(osBridge.isWinWHotkeysEnabled()).toBe(false)
    } finally {
      await ctx.fiber.dispose().catch(() => undefined)
    }
  })

  it('tracks lastPreHomePhase, restores phases via deckReturnFromHome, and focuses parked windows in WindowLayoutManager', () => {
    const primaryDisplay: DisplayMetrics = {
      id: 'primary',
      displayKey: 'primary',
      label: 'Primary',
      isPrimary: true,
      scaleFactor: 1,
      boundsDip: { x: 0, y: 0, w: 1280, h: 800 },
      workAreaDip: { x: 0, y: 28, w: 1280, h: 772 },
      boundsPx: { x: 0, y: 0, w: 1280, h: 800 },
      workAreaPx: { x: 0, y: 28, w: 1280, h: 772 },
    }
    const secondaryDisplay: DisplayMetrics = {
      id: 'secondary',
      displayKey: 'secondary',
      label: 'Secondary',
      isPrimary: false,
      scaleFactor: 1,
      boundsDip: { x: 1280, y: 0, w: 1280, h: 800 },
      workAreaDip: { x: 1280, y: 28, w: 1280, h: 772 },
      boundsPx: { x: 1280, y: 0, w: 1280, h: 800 },
      workAreaPx: { x: 1280, y: 28, w: 1280, h: 772 },
    }
    const windows: OsWindowInfo[] = [
      {
        hwnd: '10',
        title: 'Editor',
        processName: 'code',
        bounds: { x: 0, y: 28, w: 900, h: 700 },
        displayId: 'primary',
        isMinimized: false,
        isMaximized: false,
        isSuperagent: false,
        windowRole: 'managed',
      },
      {
        hwnd: '20',
        title: 'Browser',
        processName: 'chrome',
        bounds: { x: 100, y: 40, w: 900, h: 700 },
        displayId: 'primary',
        isMinimized: false,
        isMaximized: false,
        isSuperagent: false,
        windowRole: 'managed',
      },
      {
        hwnd: '30',
        title: 'Docs',
        processName: 'msedge',
        bounds: { x: 1300, y: 40, w: 900, h: 700 },
        displayId: 'secondary',
        isMinimized: false,
        isMaximized: false,
        isSuperagent: false,
        windowRole: 'managed',
      },
    ]

    const focusedWindows: string[] = []
    const focusedHomes: string[] = []
    const focusedParked: Array<{ displayId: string; hwnd: string }> = []

    const wm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => windows,
      listDisplays: () => [primaryDisplay, secondaryDisplay],
      getManagedDisplays: () => [primaryDisplay, secondaryDisplay],
      getWorkArea: (did) =>
        did === 'secondary' ? secondaryDisplay.workAreaPx : primaryDisplay.workAreaPx,
      applyBatch: () => ({ applied: [], failed: [] }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
      parkWindowOffscreen: () => true,
      focusWindow: (hwnd) => {
        focusedWindows.push(hwnd)
        return true
      },
      focusAgentHome: (did) => {
        focusedHomes.push(did ?? 'primary')
      },
      focusParkedWindow: (did, hwnd) => {
        focusedParked.push({ displayId: did, hwnd })
      },
    })

    wm.relayout('startup')
    expect(wm.deckReturnFromHome().returned).toBe(true) // has pages -> returns to deck
    expect(wm.getDeckState('primary').phase).toBe('deck')

    // deck -> home -> return to deck (with explicit hwnd)
    wm.deckFocusHome('primary')
    wm.deckFocusHome('primary') // refocusing already-open home must NOT clobber lastPreHomePhase
    const retDeck = wm.deckReturnFromHome({ hwnd: '20' })
    expect(retDeck.returned).toBe(true)
    expect(retDeck.phase).toBe('deck')
    expect(retDeck.state.activeHwnd).toBe('20')

    // expanded -> home -> return to expanded moves target hwnd to front
    wm.deckExpandActive('primary')
    expect(wm.getDeckState('primary').phase).toBe('expanded')
    wm.deckFocusHome('primary')
    const retExp = wm.deckReturnFromHome({ hwnd: '10' })
    expect(retExp.returned).toBe(true)
    expect(retExp.phase).toBe('expanded')
    expect(retExp.state.pages[0]?.hwnd).toBe('10')

    // router-viewer -> navigate right to home -> return to router-viewer
    wm.deckFocusHome('primary')
    wm.deckNavigate('l', 'primary')
    expect(wm.getDeckState('primary').phase).toBe('router-viewer')
    wm.deckNavigate('r', 'primary')
    expect(wm.getDeckState('primary').phase).toBe('home')
    const retViewer = wm.deckReturnFromHome()
    expect(retViewer.returned).toBe(true)
    expect(retViewer.phase).toBe('router-viewer')

    // desktop -> home -> return to desktop only on primary (secondary unaffected)
    wm.deckFocusHome('primary')
    wm.deckToggleDesktop('primary', { scope: 'active-monitor' })
    expect(wm.getDeckState('primary').phase).toBe('desktop')
    expect(wm.getDeckState('secondary').phase).toBe('deck')
    wm.deckFocusHome('primary')
    const retDesktop = wm.deckReturnFromHome()
    expect(retDesktop.returned).toBe(true)
    expect(retDesktop.phase).toBe('desktop')
    expect(wm.getDeckState('secondary').phase).toBe('deck')

    // focusActive: false updates primary phase without focusing window or starting slide timer
    wm.deckFocusHome('primary')
    focusedWindows.length = 0
    const silentRet = wm.deckReturnFromHome({ phase: 'deck', hwnd: '10', focusActive: false })
    expect(silentRet.returned).toBe(true)
    expect(silentRet.phase).toBe('deck')
    expect(silentRet.state.animating).toBeFalsy()
    expect(focusedWindows).toEqual([])

    // focusActive: false on desktop also skips animating
    wm.deckFocusHome('primary')
    const silentDesktopRet = wm.deckReturnFromHome({ phase: 'desktop', focusActive: false })
    expect(silentDesktopRet.returned).toBe(true)
    expect(silentDesktopRet.phase).toBe('desktop')
    expect(silentDesktopRet.state.animating).toBeFalsy()

    // default focusActive: true on deck animates slide-out
    wm.deckFocusHome('primary')
    const animatedDeckRet = wm.deckReturnFromHome({ phase: 'deck', hwnd: '10' })
    expect(animatedDeckRet.returned).toBe(true)
    expect(animatedDeckRet.phase).toBe('deck')
    expect(animatedDeckRet.state.animating).toBe(true)

    // getParkedFocusState & deckFocusParkedWindow
    wm.deckExpandActive('primary')
    wm.deckParkActive('primary')
    const parkedHwnd = wm.getDeckState('primary').parkedWindows?.[0]?.hwnd
    expect(parkedHwnd).toBeTruthy()
    expect(wm.getParkedFocusState()).toBeNull()
    expect(wm.deckToggleParkedFocus('primary').focused).toBe(true)
    expect(wm.getParkedFocusState()).toEqual({ displayId: 'primary', hwnd: parkedHwnd })
    wm.deckBlurParkedFocus(false)
    expect(wm.getParkedFocusState()).toBeNull()
    focusedParked.length = 0
    expect(wm.deckFocusParkedWindow(parkedHwnd!, 'primary')).toBe(true)
    expect(wm.getParkedFocusState()).toEqual({ displayId: 'primary', hwnd: parkedHwnd })
    expect(focusedParked).toEqual([{ displayId: 'primary', hwnd: parkedHwnd }])

    // empty deck with no prior phase returns { returned: false }
    const emptyWm = new WindowLayoutManager({
      initialMode: 'agent-deck',
      listWindows: () => [],
      listDisplays: () => [primaryDisplay],
      getManagedDisplays: () => [primaryDisplay],
      getWorkArea: () => primaryDisplay.workAreaPx,
      applyBatch: () => ({ applied: [], failed: [] }),
      emitState: () => undefined,
      emitSnapPreview: () => undefined,
      pinDesktopToBottom: () => undefined,
      getDesktopHwnd: () => null,
    })
    emptyWm.relayout('startup')
    expect(emptyWm.deckReturnFromHome().returned).toBe(false)
    void focusedHomes
  })

  it('toggles cleanly back to every previous surface via ChatToggleController', () => {
    const createHarness = (
      initial: Partial<ChatToggleSnapshot>,
      opts?: { now?: () => number; enterGraceMs?: number }
    ) => {
      const state: ChatToggleSnapshot = {
        primaryDisplayId: 'primary',
        primaryDeckActive: true,
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        isAgentHomeFocused: false,
        isAgentOverlayOpen: false,
        otherOverlayView: null,
        isExplorerOpen: false,
        explorerDisplayId: null,
        parkedFocus: null,
        isAgentSettingsFocused: false,
        focusedDesktopDisplayId: null,
        focusedExternalWindow: null,
        ...initial,
      }
      const calls: string[] = []
      const aliveExternal = new Set(['10', '20', '30', '99'])
      const aliveParked = new Set(['p1'])
      let settingsAlive = true
      let fallbackPhase: { returned: boolean; phase: DeckPhase } = { returned: true, phase: 'deck' }

      const deps: ChatToggleDeps = {
        getSnapshot: () => ({ ...state }),
        isExternalWindowAlive: (hwnd) => aliveExternal.has(hwnd),
        isParkedWindowAlive: (hwnd) => aliveParked.has(hwnd),
        isAgentSettingsAlive: () => settingsAlive,
        closeExplorerImmediate: () => {
          calls.push('closeExplorer')
          state.isExplorerOpen = false
        },
        collapseUnpinnedEdgeDocks: () => calls.push('collapseDocks'),
        dismissOtherOverlay: () => {
          calls.push(`dismiss:${state.otherOverlayView}`)
          state.otherOverlayView = null
        },
        blurParkedFocus: () => {
          calls.push('blurParked')
          state.parkedFocus = null
        },
        focusDeckHome: (did) => {
          calls.push(`focusHome:${did}`)
          state.primaryDeckPhase = 'home'
          state.isAgentHomeFocused = true
        },
        openAgentOverlay: () => {
          calls.push('openOverlay')
          state.isAgentOverlayOpen = true
        },
        closeAgentOverlay: () => {
          calls.push('closeOverlay')
          state.isAgentOverlayOpen = false
        },
        openExplorer: (did) => {
          calls.push(`openExplorer:${did ?? 'auto'}`)
          state.isExplorerOpen = true
          state.isAgentHomeFocused = false
          return true
        },
        focusParkedWindow: (hwnd, did) => {
          calls.push(`focusParked:${did}:${hwnd}`)
          state.parkedFocus = { displayId: did, hwnd }
          state.isAgentHomeFocused = false
          return true
        },
        focusAgentSettings: () => {
          calls.push('focusSettings')
          state.isAgentSettingsFocused = true
          state.isAgentHomeFocused = false
          return true
        },
        focusDesktopWindow: (did) => {
          calls.push(`focusDesktop:${did}`)
          state.focusedDesktopDisplayId = did
          state.isAgentHomeFocused = false
        },
        focusExternalWindow: (hwnd) => {
          calls.push(`focusExt:${hwnd}`)
          state.isAgentHomeFocused = false
          return true
        },
        returnPrimaryDeckFromHome: (opts) => {
          calls.push(
            `returnPrimary:${opts?.phase ?? 'auto'}:${opts?.hwnd ?? 'none'}:focus=${opts?.focusActive !== false}`
          )
          if (!opts?.phase && !fallbackPhase.returned) return fallbackPhase
          const nextPhase = opts?.phase ?? fallbackPhase.phase
          state.primaryDeckPhase = nextPhase
          if (opts?.focusActive !== false) {
            state.isAgentHomeFocused = false
          }
          return { returned: true, phase: nextPhase }
        },
        jumpDeckPage: (hwnd, did) => {
          calls.push(`jumpDeck:${did}:${hwnd}`)
          state.isAgentHomeFocused = false
          return true
        },
        ...(opts?.now ? { now: opts.now } : {}),
        ...(opts?.enterGraceMs !== undefined ? { enterGraceMs: opts.enterGraceMs } : {}),
      }

      const controller = new ChatToggleController(deps)
      return {
        state,
        calls,
        aliveExternal,
        aliveParked,
        setSettingsAlive: (v: boolean) => {
          settingsAlive = v
        },
        setFallbackPhase: (v: { returned: boolean; phase: DeckPhase }) => {
          fallbackPhase = v
        },
        controller,
      }
    }

    // 1. deck page <-> home
    {
      const h = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        focusedExternalWindow: { hwnd: '10', displayId: 'primary', deckPhase: 'deck' },
      })
      expect(h.controller.toggle().action).toBe('entered')
      expect(h.state.primaryDeckPhase).toBe('home')
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'deck-page' })
      expect(h.calls).toContain('returnPrimary:deck:10:focus=true')
    }

    // 2. expanded page <-> home
    {
      const h = createHarness({
        primaryDeckPhase: 'expanded',
        primaryDeckActiveHwnd: '20',
        focusedExternalWindow: { hwnd: '20', displayId: 'primary', deckPhase: 'expanded' },
      })
      h.controller.toggle()
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'deck-page' })
      expect(h.calls).toContain('returnPrimary:expanded:20:focus=true')
    }

    // 3. router-viewer <-> home
    {
      const h = createHarness({ primaryDeckPhase: 'router-viewer', primaryDeckActiveHwnd: null })
      h.controller.toggle()
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'router-viewer' })
      expect(h.calls).toContain('returnPrimary:router-viewer:none:focus=true')
    }

    // 4. desktop <-> home
    {
      const h = createHarness({ primaryDeckPhase: 'desktop', focusedDesktopDisplayId: 'primary' })
      h.controller.toggle()
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'desktop' })
      expect(h.calls).toContain('returnPrimary:desktop:none:focus=true')
      expect(h.calls).toContain('focusDesktop:primary')
    }

    // 5. explorer <-> home (restores underlying primaryDeck silently before opening explorer)
    {
      const h = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        isExplorerOpen: true,
        explorerDisplayId: 'primary',
      })
      h.controller.toggle()
      expect(h.calls).toContain('closeExplorer')
      h.calls.length = 0
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'explorer' })
      expect(h.calls).toEqual(['returnPrimary:deck:10:focus=false', 'openExplorer:primary'])

      const hExp = createHarness({
        primaryDeckPhase: 'expanded',
        primaryDeckActiveHwnd: '20',
        isExplorerOpen: true,
        explorerDisplayId: 'primary',
      })
      hExp.controller.toggle()
      hExp.calls.length = 0
      expect(hExp.controller.toggle()).toEqual({ action: 'returned', surface: 'explorer' })
      expect(hExp.calls).toEqual(['returnPrimary:expanded:20:focus=false', 'openExplorer:primary'])
    }

    // 5b. floating external window on primary & secondary deck displays (no deckPhase)
    {
      const hPrimaryFloat = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        focusedExternalWindow: { hwnd: '99', displayId: 'primary' },
      })
      hPrimaryFloat.controller.toggle()
      expect(hPrimaryFloat.controller.getReturnTarget()).toEqual({
        kind: 'window',
        hwnd: '99',
        displayId: 'primary',
        primaryDeck: { phase: 'deck', hwnd: '10' },
      })
      hPrimaryFloat.calls.length = 0
      expect(hPrimaryFloat.controller.toggle()).toEqual({ action: 'returned', surface: 'window' })
      expect(hPrimaryFloat.calls).toEqual(['returnPrimary:deck:10:focus=false', 'focusExt:99'])

      const hSecondaryFloat = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        focusedExternalWindow: { hwnd: '99', displayId: 'secondary' },
      })
      hSecondaryFloat.controller.toggle()
      hSecondaryFloat.calls.length = 0
      expect(hSecondaryFloat.controller.toggle()).toEqual({ action: 'returned', surface: 'window' })
      expect(hSecondaryFloat.calls).toEqual(['returnPrimary:deck:10:focus=false', 'focusExt:99'])
    }

    // 6. parked window <-> home (restores underlying primary deck silently)
    {
      const h = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        parkedFocus: { displayId: 'primary', hwnd: 'p1' },
      })
      h.controller.toggle()
      expect(h.calls).toContain('blurParked')
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'parked' })
      expect(h.calls).toContain('returnPrimary:deck:10:focus=false')
      expect(h.calls).toContain('focusParked:primary:p1')
    }

    // 7. multi-monitor: primary already home (unfocused) + monitor 2 focused
    {
      const h = createHarness({
        primaryDeckPhase: 'home',
        isAgentHomeFocused: false,
        focusedExternalWindow: { hwnd: '30', displayId: 'secondary', deckPhase: 'deck' },
      })
      h.controller.toggle()
      h.calls.length = 0
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'deck-page' })
      expect(h.calls).toEqual(['jumpDeck:secondary:30'])
    }

    // 8. multi-monitor: primary in deck + monitor 2 focused
    {
      const h = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        focusedExternalWindow: { hwnd: '30', displayId: 'secondary', deckPhase: 'deck' },
      })
      h.controller.toggle()
      h.calls.length = 0
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'deck-page' })
      expect(h.calls).toEqual(['returnPrimary:deck:10:focus=false', 'jumpDeck:secondary:30'])
    }

    // 9. agent settings <-> home
    {
      const h = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        isAgentSettingsFocused: true,
      })
      h.controller.toggle()
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'agent-settings' })
      expect(h.calls).toContain('returnPrimary:deck:10:focus=false')
      expect(h.calls).toContain('focusSettings')
    }

    // 10. fallback when entered home without Win+S, plus noop when nothing to return to
    {
      const h = createHarness({ primaryDeckPhase: 'home', isAgentHomeFocused: true })
      h.setFallbackPhase({ returned: true, phase: 'router-viewer' })
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'router-viewer' })

      const hNoop = createHarness({ primaryDeckPhase: 'home', isAgentHomeFocused: true })
      hNoop.setFallbackPhase({ returned: false, phase: 'home' })
      expect(hNoop.controller.toggle()).toEqual({ action: 'noop' })
    }

    // 11. clearReturnTarget invalidates stale target & honors transient external-foreground grace window
    {
      let nowMs = 1000
      const h = createHarness(
        { isExplorerOpen: true, explorerDisplayId: 'primary' },
        { now: () => nowMs, enterGraceMs: 250 }
      )
      h.controller.toggle()
      // Transient external foreground within 250ms must NOT wipe returnTarget
      nowMs = 1100
      h.controller.clearReturnTarget({ source: 'external-foreground' })
      expect(h.controller.getReturnTarget()?.kind).toBe('explorer')
      // Once >= 250ms elapsed, external foreground DOES clear returnTarget
      nowMs = 1250
      h.controller.clearReturnTarget({ source: 'external-foreground' })
      expect(h.controller.getReturnTarget()).toBeNull()
      h.setFallbackPhase({ returned: true, phase: 'deck' })
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'deck' })

      // Unconditional clear (e.g. Esc closing Agent overlay) clears immediately even at t = 10ms
      const hOverlay = createHarness(
        {
          primaryDeckActive: false,
          primaryDeckPhase: null,
          primaryDeckActiveHwnd: null,
          focusedExternalWindow: { hwnd: '99', displayId: 'primary' },
        },
        { now: () => nowMs, enterGraceMs: 250 }
      )
      nowMs = 2000
      hOverlay.controller.toggle()
      nowMs = 2010
      hOverlay.controller.clearReturnTarget()
      expect(hOverlay.controller.getReturnTarget()).toBeNull()
    }

    // 12. transient launcher overlay over deck -> returns to deck (not launcher)
    {
      const h = createHarness({
        primaryDeckPhase: 'deck',
        primaryDeckActiveHwnd: '10',
        otherOverlayView: 'launcher',
      })
      h.controller.toggle()
      expect(h.calls).toContain('dismiss:launcher')
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'deck-page' })
      expect(h.calls).toContain('returnPrimary:deck:10:focus=true')
    }

    // 13. non-deck mode: external window <-> agent overlay (including captureOverlayReturnTarget for Alt+A)
    {
      const h = createHarness({
        primaryDeckActive: false,
        primaryDeckPhase: null,
        primaryDeckActiveHwnd: null,
        focusedExternalWindow: { hwnd: '99', displayId: 'primary' },
      })
      h.controller.toggle()
      expect(h.state.isAgentOverlayOpen).toBe(true)
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'window' })
      expect(h.state.isAgentOverlayOpen).toBe(false)
      expect(h.calls).toContain('focusExt:99')

      // Alt+A opened overlay via captureOverlayReturnTarget -> Win+S closes & refocuses external window
      h.calls.length = 0
      h.controller.captureOverlayReturnTarget()
      h.state.isAgentOverlayOpen = true
      expect(h.controller.toggle()).toEqual({ action: 'returned', surface: 'window' })
      expect(h.calls).toEqual(['closeOverlay', 'focusExt:99'])
    }
  })
})
