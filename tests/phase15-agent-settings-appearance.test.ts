import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  IpcGatewayService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  APPEARANCE_FONT_SIZE_MAX,
  APPEARANCE_FONT_SIZE_MIN,
  DEFAULT_APPEARANCE_CONFIG,
  normalizeAppearanceConfig,
  resolveThemePresetForMode,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

function createMockRpc() {
  return {
    invoke: async <T = unknown>() => undefined as T,
    on: () => () => undefined,
  }
}

describe('Phase 15: Standalone Agent Settings Window & Appearance Settings', () => {
  it('normalizes appearance config edge cases safely', () => {
    expect(normalizeAppearanceConfig()).toEqual(DEFAULT_APPEARANCE_CONFIG)
    expect(normalizeAppearanceConfig(null)).toEqual({
      themeMode: 'light',
      fontSize: 13,
      locale: 'system',
    })
    expect(
      normalizeAppearanceConfig({
        themeMode: 'invalid' as never,
        fontSize: Number.NaN,
        locale: 'fr-FR' as never,
      })
    ).toEqual(DEFAULT_APPEARANCE_CONFIG)
    expect(normalizeAppearanceConfig({ themeMode: 'dark', fontSize: 6, locale: 'zh-Hans-CN' as never })).toEqual({
      themeMode: 'dark',
      fontSize: APPEARANCE_FONT_SIZE_MIN,
      locale: 'zh-CN',
    })
    expect(normalizeAppearanceConfig({ themeMode: 'system', fontSize: 99, locale: 'en_GB' as never })).toEqual({
      themeMode: 'system',
      fontSize: APPEARANCE_FONT_SIZE_MAX,
      locale: 'en-US',
    })
    expect(normalizeAppearanceConfig({ themeMode: 'system', fontSize: 14.6, locale: 'en-US' })).toEqual({
      themeMode: 'system',
      fontSize: 15,
      locale: 'en-US',
    })
  })

  it('resolves theme presets for light, dark, and system modes while preserving material family', () => {
    // neumorph family (default / unset)
    expect(resolveThemePresetForMode('light', true)).toBe('neumorph-light')
    expect(resolveThemePresetForMode('dark', false)).toBe('neumorph-dark')
    expect(resolveThemePresetForMode('system', true, 'neumorph-light')).toBe('neumorph-dark')
    expect(resolveThemePresetForMode('system', false, 'neumorph-dark')).toBe('neumorph-light')

    // glass family preserved
    expect(resolveThemePresetForMode('light', true, 'glass-dark')).toBe('glass-light')
    expect(resolveThemePresetForMode('dark', false, 'glass-light')).toBe('glass-dark')
    expect(resolveThemePresetForMode('system', true, 'glass-light')).toBe('glass-dark')
    expect(resolveThemePresetForMode('system', false, 'glass-dark')).toBe('glass-light')
  })

  it('merges and persists appearance config through ConfigPatchService', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p15-cfg-'))
    tempDirs.push(dir)
    const ctx = new Context()
    activeContexts.push(ctx)
    const deps: HostRuntimeDeps = {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
      listDisplays: () => [],
    }
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    const configPatch = new ConfigPatchService(ctx)

    const initial = await configPatch.getMerged()
    expect(initial.appearance).toEqual({ themeMode: 'light', fontSize: 13, locale: 'system' })

    await configPatch.applyPatch((p) => {
      p.appearance = { themeMode: 'system', fontSize: 16, locale: 'en-US' }
      return p
    })

    const updated = await configPatch.getMerged()
    expect(updated.appearance).toEqual({ themeMode: 'system', fontSize: 16, locale: 'en-US' })

    // Partial patch keeps normalization safe
    await configPatch.applyPatch((p) => {
      p.appearance = { ...(p.appearance ?? {}), fontSize: 25 }
      return p
    })
    const clamped = await configPatch.getMerged()
    expect(clamped.appearance).toEqual({
      themeMode: 'system',
      fontSize: APPEARANCE_FONT_SIZE_MAX,
      locale: 'en-US',
    })
  })

  it('parses agent-settings tab query parameter from window hash', async () => {
    const hashModPath: string = '../packages/client-shell/src/window-hash'
    const { parseWindowHashParams } = (await import(hashModPath)) as {
      parseWindowHashParams: (hash?: string) => { tab?: string; displayId?: string }
    }

    expect(parseWindowHashParams('#agent-settings?tab=appearance')).toEqual({
      tab: 'appearance',
    })
    expect(parseWindowHashParams('#agent-settings?tab=providers')).toEqual({
      tab: 'providers',
    })
    expect(parseWindowHashParams('#agent-settings?tab=unknown')).toEqual({
      tab: undefined,
    })
    expect(parseWindowHashParams('#desktop?displayId=disp-1')).toEqual({
      displayId: 'disp-1',
    })
  })

  it('renders standalone AgentSettingsPanel with all 5 tabs and appearance controls', async () => {
    const settingsModPath: string =
      '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel'
    const { AgentSettingsPanel } = (await import(settingsModPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: ReturnType<typeof createMockRpc>
        initialTab?: string
        onClose: () => void
      }>
    }

    const html = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, {
        rpc: createMockRpc(),
        initialTab: 'appearance',
        onClose: () => undefined,
      })
    )

    expect(html).toContain('外观')
    expect(html).toContain('模型提供商')
    expect(html).toContain('智能体')
    expect(html).toContain('审批与 MCP')
    expect(html).toContain('窗口与翻页')
    expect(html).toContain('浅色')
    expect(html).toContain('深色')
    expect(html).toContain('跟随系统')
    expect(html).toContain('字号快捷档位')
    expect(html).toContain('字号大小滑块')
    expect(html).toContain('实时效果预览')
  })

  it('keeps AgentPanel free of inline settings tabs and exposes standalone settings button', async () => {
    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { AgentPanel } = (await import(panelModPath)) as {
      AgentPanel: React.FC<{
        rpc: ReturnType<typeof createMockRpc>
        onClose: () => void
      }>
    }

    const html = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc: createMockRpc(),
        onClose: () => undefined,
      })
    )

    expect(html).toContain('aria-label="智体设置"')
    expect(html).not.toContain('窗口与翻页')
    expect(html).not.toContain('审批与 MCP')
    expect(html).not.toContain('实时效果预览')
    expect(html).not.toContain('字号大小滑块')
  })

  it('hides non-agent-deck external window modes in AgentSettingsPanel deck tab', async () => {
    const settingsModPath: string =
      '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel'
    const { AgentSettingsPanel } = (await import(settingsModPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: ReturnType<typeof createMockRpc>
        initialTab?: string
        onClose: () => void
      }>
    }

    const html = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, {
        rpc: createMockRpc(),
        initialTab: 'deck',
        onClose: () => undefined,
      })
    )

    expect(html).toContain('智能优先模式（agent-deck）设置')
    expect(html).not.toContain('Dwindle 平铺')
    expect(html).not.toContain('自由窗口')
    expect(html).not.toContain('网格布局')
    expect(html).not.toContain('单窗堆叠')
    expect(html).not.toContain('外部窗口模式')
  })

  it('hides Dwindle tiling commands from Spotlight launcher under agent-deck mode', async () => {
    const providersModPath: string =
      '../packages/builtin-plugins/src/plugin-launcher/providers'
    const { createCommandsProvider } = (await import(providersModPath)) as {
      createCommandsProvider: () => {
        search: (ctx: Record<string, unknown>) => Array<{ id: string }>
      }
    }

    const provider = createCommandsProvider()
    const items = provider.search({
      query: '',
      trimmedQuery: '',
      lowerQuery: '',
      apps: [],
      matchedApps: [],
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      layoutMode: 'agent-deck',
      actions: {
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenAgent: () => undefined,
        onOpenSwitcher: () => undefined,
        onToggleAltTabHook: () => undefined,
        onToggleEditMode: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
        onSetTilingMode: () => undefined,
        onToggleSplit: () => undefined,
        onToggleActiveFloating: () => undefined,
      },
    })

    const ids = items.map((item) => item.id)
    expect(ids).not.toContain('cmd:wm-dwindle')
    expect(ids).not.toContain('cmd:wm-toggle-split')
    expect(ids).not.toContain('cmd:wm-toggle-floating')
  })
})

describe('Blank desktop click to show/restore desktop', () => {
  it('triggers show-desktop on blank click outside desktop phase even if a stale widget was selected', async () => {
    const modPath: string = '../packages/client-shell/src/desktop-blank-click'
    const { evaluateBlankDesktopPress, shouldCommitBlankDesktopClick } = (await import(modPath)) as {
      evaluateBlankDesktopPress: (input: Record<string, unknown>) => {
        trackPress: boolean
        suppressShowDesktop: boolean
        shouldClearSelection: boolean
        shouldBlurIframe: boolean
      }
      shouldCommitBlankDesktopClick: (
        press: { x: number; y: number; suppressShowDesktop: boolean } | null,
        release: { x: number; y: number; isBlankTarget: boolean; isDragging: boolean },
        now: number,
        lastTriggerAt: number
      ) => boolean
    }

    const decision = evaluateBlankDesktopPress({
      button: 0,
      isBlankTarget: true,
      isDragging: false,
      editMode: false,
      hasModalOrOverlay: false,
      now: 1000,
      lastOverlayClosedAt: 0,
      inDesktopPhase: false,
      hadWidgetSelection: true,
      hadIframeFocus: false,
    })
    expect(decision).toEqual({
      trackPress: true,
      suppressShowDesktop: false,
      shouldClearSelection: true,
      shouldBlurIframe: false,
    })

    const press = { x: 100, y: 200, suppressShowDesktop: decision.suppressShowDesktop }
    expect(
      shouldCommitBlankDesktopClick(
        press,
        { x: 102, y: 203, isBlankTarget: true, isDragging: false },
        1050,
        0
      )
    ).toBe(true)
  })

  it('toggles back from desktop phase when no widget is selected or focused, and consumes first click to deselect/blur otherwise', async () => {
    const modPath: string = '../packages/client-shell/src/desktop-blank-click'
    const { evaluateBlankDesktopPress, shouldCommitBlankDesktopClick } = (await import(modPath)) as {
      evaluateBlankDesktopPress: (input: Record<string, unknown>) => {
        trackPress: boolean
        suppressShowDesktop: boolean
        shouldClearSelection: boolean
        shouldBlurIframe: boolean
      }
      shouldCommitBlankDesktopClick: (
        press: { x: number; y: number; suppressShowDesktop: boolean } | null,
        release: { x: number; y: number; isBlankTarget: boolean; isDragging: boolean },
        now: number,
        lastTriggerAt: number
      ) => boolean
    }

    // Selected widget in desktop phase: deselect first, do not toggle desktop
    const deselectFirst = evaluateBlankDesktopPress({
      button: 0,
      isBlankTarget: true,
      isDragging: false,
      editMode: false,
      hasModalOrOverlay: false,
      now: 2000,
      lastOverlayClosedAt: 0,
      inDesktopPhase: true,
      hadWidgetSelection: true,
      hadIframeFocus: false,
    })
    expect(deselectFirst.shouldClearSelection).toBe(true)
    expect(deselectFirst.suppressShowDesktop).toBe(true)

    // Focused iframe in desktop phase: blur first, do not toggle desktop
    const blurFirst = evaluateBlankDesktopPress({
      button: 0,
      isBlankTarget: true,
      isDragging: false,
      editMode: false,
      hasModalOrOverlay: false,
      now: 2000,
      lastOverlayClosedAt: 0,
      inDesktopPhase: true,
      hadWidgetSelection: false,
      hadIframeFocus: true,
    })
    expect(blurFirst.shouldBlurIframe).toBe(true)
    expect(blurFirst.suppressShowDesktop).toBe(true)

    // Clean click on empty desktop in desktop phase: toggle back
    const cleanToggle = evaluateBlankDesktopPress({
      button: 0,
      isBlankTarget: true,
      isDragging: false,
      editMode: false,
      hasModalOrOverlay: false,
      now: 2000,
      lastOverlayClosedAt: 0,
      inDesktopPhase: true,
      hadWidgetSelection: false,
      hadIframeFocus: false,
    })
    expect(cleanToggle.suppressShowDesktop).toBe(false)
    expect(
      shouldCommitBlankDesktopClick(
        { x: 50, y: 50, suppressShowDesktop: false },
        { x: 50, y: 50, isBlankTarget: true, isDragging: false },
        2050,
        0
      )
    ).toBe(true)
  })

  it('suppresses blank click in edit mode, overlays, dismiss grace period, right-click, widget target, drag, and rapid double-click', async () => {
    const modPath: string = '../packages/client-shell/src/desktop-blank-click'
    const { evaluateBlankDesktopPress, shouldCommitBlankDesktopClick } = (await import(modPath)) as {
      evaluateBlankDesktopPress: (input: Record<string, unknown>) => {
        trackPress: boolean
        suppressShowDesktop: boolean
        shouldClearSelection: boolean
        shouldBlurIframe: boolean
      }
      shouldCommitBlankDesktopClick: (
        press: { x: number; y: number; suppressShowDesktop: boolean } | null,
        release: { x: number; y: number; isBlankTarget: boolean; isDragging: boolean },
        now: number,
        lastTriggerAt: number
      ) => boolean
    }

    const base = {
      button: 0,
      isBlankTarget: true,
      isDragging: false,
      editMode: false,
      hasModalOrOverlay: false,
      now: 5000,
      lastOverlayClosedAt: 0,
      inDesktopPhase: false,
      hadWidgetSelection: false,
      hadIframeFocus: false,
    }

    expect(evaluateBlankDesktopPress({ ...base, editMode: true }).suppressShowDesktop).toBe(true)
    expect(
      evaluateBlankDesktopPress({ ...base, hasModalOrOverlay: true }).suppressShowDesktop
    ).toBe(true)
    expect(
      evaluateBlankDesktopPress({ ...base, lastOverlayClosedAt: 4800 }).suppressShowDesktop
    ).toBe(true)
    expect(evaluateBlankDesktopPress({ ...base, button: 2 }).suppressShowDesktop).toBe(true)
    expect(evaluateBlankDesktopPress({ ...base, isBlankTarget: false })).toEqual({
      trackPress: false,
      suppressShowDesktop: true,
      shouldClearSelection: false,
      shouldBlurIframe: false,
    })

    // Dragged > 6px
    expect(
      shouldCommitBlankDesktopClick(
        { x: 100, y: 100, suppressShowDesktop: false },
        { x: 108, y: 100, isBlankTarget: true, isDragging: false },
        5050,
        0
      )
    ).toBe(false)

    // Rapid double-click within 300ms cooldown
    expect(
      shouldCommitBlankDesktopClick(
        { x: 100, y: 100, suppressShowDesktop: false },
        { x: 100, y: 100, isBlankTarget: true, isDragging: false },
        5200,
        5000
      )
    ).toBe(false)
  })
})
