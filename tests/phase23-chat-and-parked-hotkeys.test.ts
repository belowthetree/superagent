import React from 'react'
import fs from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  IpcGatewayService,
  OSBridgeService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { DEFAULT_DECK_CONFIG, type DeckState } from '@superagent/shared'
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
})
