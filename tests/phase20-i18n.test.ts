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
  DEFAULT_APPEARANCE_CONFIG,
  DEFAULT_LOCALE_MODE,
  DEFAULT_SEARCH_ROUTER_ID,
  MAX_MEMORY_LINES,
  createTranslator,
  formatMessage,
  getPermissionLabel,
  normalizeAppearanceConfig,
  normalizeLocaleMode,
  registerLocaleMessages,
  resolveEffectiveLocale,
  resolveSystemLocale,
  type AgentSlashCommand,
  type SupportedLocale,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

function createMockRpc() {
  return {
    role: 'desktop',
    invoke: async <T = unknown>() => undefined as T,
    on: () => () => undefined,
  }
}

describe('Phase 20: Multi-language (i18n) core & system-default locale', () => {
  it('normalizes locale modes and resolves system locales accurately', () => {
    expect(DEFAULT_LOCALE_MODE).toBe('system')
    expect(DEFAULT_APPEARANCE_CONFIG.locale).toBe('system')

    expect(normalizeLocaleMode(undefined)).toBe('system')
    expect(normalizeLocaleMode('system')).toBe('system')
    expect(normalizeLocaleMode('auto')).toBe('system')
    expect(normalizeLocaleMode('zh')).toBe('zh-CN')
    expect(normalizeLocaleMode('zh-CN')).toBe('zh-CN')
    expect(normalizeLocaleMode('zh-Hans-CN')).toBe('zh-CN')
    expect(normalizeLocaleMode('zh_TW')).toBe('zh-CN')
    expect(normalizeLocaleMode('en')).toBe('en-US')
    expect(normalizeLocaleMode('en-US')).toBe('en-US')
    expect(normalizeLocaleMode('en_GB')).toBe('en-US')
    expect(normalizeLocaleMode('ja-JP')).toBe('system')

    expect(resolveSystemLocale('')).toBe('zh-CN')
    expect(resolveSystemLocale(null)).toBe('zh-CN')
    expect(resolveSystemLocale('zh-CN')).toBe('zh-CN')
    expect(resolveSystemLocale('zh-Hans-CN')).toBe('zh-CN')
    expect(resolveSystemLocale('zh-TW')).toBe('zh-CN')
    expect(resolveSystemLocale('en-US')).toBe('en-US')
    expect(resolveSystemLocale('en-GB')).toBe('en-US')
    expect(resolveSystemLocale('ja-JP')).toBe('en-US')
    expect(resolveSystemLocale('fr-FR')).toBe('en-US')

    expect(resolveEffectiveLocale('system', 'zh-Hans-CN')).toBe('zh-CN')
    expect(resolveEffectiveLocale('system', 'en-GB')).toBe('en-US')
    expect(resolveEffectiveLocale('system', 'ja-JP')).toBe('en-US')
    expect(resolveEffectiveLocale('zh-CN', 'en-US')).toBe('zh-CN')
    expect(resolveEffectiveLocale('en-US', 'zh-CN')).toBe('en-US')
  })

  it('formats placeholders, supports custom overrides, and localizes permissions & commands', async () => {
    expect(formatMessage('Hello {name}, {count}/{max} ({missing})', { name: 'SA', count: 3, max: 20 }))
      .toBe('Hello SA, 3/20 ({missing})')

    const trZh = createTranslator('zh-CN')
    const trEn = createTranslator('en-US')
    expect(trZh.t('appearance.title')).toBe('外观')
    expect(trEn.t('appearance.title')).toBe('Appearance')
    expect(trZh.l('保存', 'Save')).toBe('保存')
    expect(trEn.l('保存', 'Save')).toBe('Save')

    registerLocaleMessages('en-US', { 'appearance.title': 'Appearance (Custom)' })
    expect(createTranslator('en-US').t('appearance.title')).toBe('Appearance (Custom)')
    // Restore original value to keep test suite clean
    registerLocaleMessages('en-US', { 'appearance.title': 'Appearance' })

    expect(getPermissionLabel('fs.scoped', 'zh-CN')).toContain('沙箱')
    expect(getPermissionLabel('fs.scoped', 'en-US')).toBe('Scoped sandbox file access')
    expect(getPermissionLabel('router.manage', 'en-US')).toBe('Manage Router Agent & trigger config')

    const cmdModPath: string = '../packages/builtin-plugins/src/plugin-agent/composer-commands'
    const { CLIENT_SLASH_COMMANDS, getSlashCommandDescription } = (await import(cmdModPath)) as {
      CLIENT_SLASH_COMMANDS: AgentSlashCommand[]
      getSlashCommandDescription: (cmd: AgentSlashCommand, locale?: SupportedLocale) => string
    }
    const newCmd = CLIENT_SLASH_COMMANDS.find((c) => c.name === 'new')!
    expect(getSlashCommandDescription(newCmd, 'zh-CN')).toBe(newCmd.description)
    expect(getSlashCommandDescription(newCmd, 'en-US')).toMatch(/archive current conversation/i)

    const spotlightModPath: string = '../packages/builtin-plugins/src/plugin-launcher/providers'
    const { createDefaultSpotlightProviders } = (await import(spotlightModPath)) as {
      createDefaultSpotlightProviders: (locale?: SupportedLocale) => Array<{
        id: string
        search: (ctx: Record<string, unknown>) => Array<{ category: string; title: string; subtitle: string }>
      }>
    }
    const sampleCtx = {
      query: '1+2',
      trimmedQuery: '1+2',
      lowerQuery: '1+2',
      apps: [],
      matchedApps: [],
      resolvedIcons: {},
      windows: [],
      fileResults: [],
      plugins: [],
      actions: {
        onClose: () => undefined,
        onLaunchApp: () => undefined,
        onFocusWindow: () => undefined,
        onOpenAgent: () => undefined,
        onToggleEdit: () => undefined,
        onOpenHealth: () => undefined,
        onAttachToggle: () => undefined,
      },
    }
    const zhItems = createDefaultSpotlightProviders('zh-CN').flatMap((p) => p.search(sampleCtx))
    const enItems = createDefaultSpotlightProviders('en-US').flatMap((p) => p.search(sampleCtx))
    expect(zhItems.length).toBeGreaterThan(0)
    expect(enItems.length).toBeGreaterThan(0)
    expect(zhItems.map((i) => i.category)).not.toEqual(enItems.map((i) => i.category))
    expect(enItems.map((i) => `${i.category} ${i.subtitle}`).join(' ')).toMatch(/Calculator|Search/i)
  })

  it('persists appearance.locale through ConfigPatchService', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p20-i18n-'))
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

    expect((await configPatch.getMerged()).appearance.locale).toBe('system')
    expect(normalizeAppearanceConfig({ locale: 'en-GB' as never }).locale).toBe('en-US')

    await configPatch.applyPatch((p) => {
      p.appearance = { themeMode: 'light', fontSize: 13, locale: 'en-US' }
      return p
    })
    expect((await configPatch.getMerged()).appearance.locale).toBe('en-US')
  })

  it('switches real SSR output between zh-CN (including unwrapped default) and en-US across shell & plugin UI', async () => {
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const settingsModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel'
    const agentPanelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const viewerModPath: string = '../packages/builtin-plugins/src/plugin-agent/router-viewer/RouterViewerPanel'
    const switcherModPath: string = '../packages/builtin-plugins/src/plugin-agent/SessionSwitcherModal'
    const statusModPath: string = '../packages/builtin-plugins/src/plugin-statusbar/StatusBarPlugin'
    const launcherModPath: string = '../packages/builtin-plugins/src/plugin-launcher/LauncherPlugin'
    const launchpadModPath: string = '../packages/builtin-plugins/src/plugin-launchpad/LaunchpadPanel'
    const explorerModPath: string = '../packages/builtin-plugins/src/plugin-file-explorer/FileExplorerWindow'
    const permModPath: string = '../packages/client-shell/src/compositor/permission-modal'
    const recoveryModPath: string = '../packages/client-shell/src/recovery/RecoveryApp'

    const [
      { I18nProvider },
      { AgentSettingsPanel },
      { AgentPanel },
      { RouterViewerPanel },
      { SessionSwitcherModal },
      { StatusBarPlugin },
      { LauncherPlugin },
      { LaunchpadPanel },
      { FileExplorerWindow },
      { PermissionModal },
      { RecoveryApp },
    ] = await Promise.all([
      import(i18nModPath) as Promise<{
        I18nProvider: React.FC<{ locale: SupportedLocale; children?: React.ReactNode }>
      }>,
      import(settingsModPath) as Promise<{ AgentSettingsPanel: React.FC<Record<string, unknown>> }>,
      import(agentPanelModPath) as Promise<{ AgentPanel: React.FC<Record<string, unknown>> }>,
      import(viewerModPath) as Promise<{ RouterViewerPanel: React.FC<Record<string, unknown>> }>,
      import(switcherModPath) as Promise<{ SessionSwitcherModal: React.FC<Record<string, unknown>> }>,
      import(statusModPath) as Promise<{ StatusBarPlugin: React.FC<Record<string, unknown>> }>,
      import(launcherModPath) as Promise<{ LauncherPlugin: React.FC<Record<string, unknown>> }>,
      import(launchpadModPath) as Promise<{ LaunchpadPanel: React.FC<Record<string, unknown>> }>,
      import(explorerModPath) as Promise<{ FileExplorerWindow: React.FC<Record<string, unknown>> }>,
      import(permModPath) as Promise<{ PermissionModal: React.FC<Record<string, unknown>> }>,
      import(recoveryModPath) as Promise<{ RecoveryApp: React.FC<Record<string, unknown>> }>,
    ])

    const rpc = createMockRpc()
    const wrap = (locale: SupportedLocale, node: React.ReactElement) =>
      renderToStaticMarkup(React.createElement(I18nProvider, { locale }, node))

    // Unwrapped default remains zh-CN
    const defaultSettingsHtml = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, { rpc, initialTab: 'appearance', onClose: () => undefined })
    )
    expect(defaultSettingsHtml).toContain('外观')
    expect(defaultSettingsHtml).toContain('界面语言')
    expect(defaultSettingsHtml).toContain('跟随系统')
    expect(defaultSettingsHtml).toContain('字号设置')

    // AgentSettingsPanel zh-CN vs en-US
    const enSettingsHtml = wrap(
      'en-US',
      React.createElement(AgentSettingsPanel, { rpc, initialTab: 'appearance', onClose: () => undefined })
    )
    expect(enSettingsHtml).toContain('Appearance')
    expect(enSettingsHtml).toContain('Language')
    expect(enSettingsHtml).toContain('Follow System')
    expect(enSettingsHtml).toContain('Font Size')

    // AgentPanel unwrapped default & en-US
    const defaultPanelHtml = renderToStaticMarkup(
      React.createElement(AgentPanel, { rpc, initialContext: { initialTab: 'memory' }, onClose: () => undefined })
    )
    expect(defaultPanelHtml).toContain('桌面智体')
    expect(defaultPanelHtml).toContain('透明长期记忆')
    expect(defaultPanelHtml).toContain(`0 / ${MAX_MEMORY_LINES} 行`)

    const enPanelHtml = wrap(
      'en-US',
      React.createElement(AgentPanel, { rpc, initialContext: { initialTab: 'memory' }, onClose: () => undefined })
    )
    expect(enPanelHtml).toContain('Desktop Agent')
    expect(enPanelHtml).toContain('Memory')
    expect(enPanelHtml).toContain('Long-Term Memory')
    expect(enPanelHtml).toContain(`0 / ${MAX_MEMORY_LINES} lines`)

    // RouterViewerPanel zh-CN vs en-US (with command hooks + finished CI group)
    const viewerOverview = {
      routers: [
        {
          id: DEFAULT_SEARCH_ROUTER_ID,
          name: '搜索总控路由',
          enabled: true,
          runtimeId: 'builtin',
          scopeMode: 'all',
          workspaceCount: 0,
          activeSessionCount: 0,
          waitingApprovalCount: 0,
          activeTriggerCount: 1,
          errorTriggerCount: 0,
          runningProgressCount: 0,
          unreadMailboxCount: 0,
          hasError: false,
        },
      ],
      ts: Date.now(),
    }
    const viewerDetail = {
      router: { id: DEFAULT_SEARCH_ROUTER_ID, name: '搜索总控路由', enabled: true },
      hooks: [
        {
          id: 'h-before-cmd',
          point: 'router:before-command',
          priority: 10,
          timeoutMs: 3000,
          label: 'BeforeCmd',
          commandNames: ['new'],
          configurable: true,
          enabled: true,
          hitCount: 0,
          dropCount: 0,
          blockCount: 0,
          errorCount: 0,
        },
        {
          id: 'h-after-cmd',
          point: 'router:after-command',
          priority: 10,
          timeoutMs: 3000,
          label: 'AfterCmd',
          commandNames: ['clear'],
          configurable: true,
          enabled: true,
          hitCount: 0,
          dropCount: 0,
          blockCount: 0,
          errorCount: 0,
        },
      ],
      workspaces: [],
      sessions: [],
      dispatches: [],
      unreadMailboxCount: 0,
      triggers: [
        {
          config: {
            id: 'trg-ci',
            routerId: DEFAULT_SEARCH_ROUTER_ID,
            providerType: 'github.repo',
            name: 'CI Watcher',
            enabled: true,
            events: ['workflow-failed'],
            config: {},
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
          runtime: { id: 'trg-ci', routerId: DEFAULT_SEARCH_ROUTER_ID, providerType: 'github.repo', status: 'active', hitCount: 0 },
          providerLabel: 'GitHub',
          snapshot: {
            triggerId: 'trg-ci',
            providerType: 'github.repo',
            overallStatus: 'success',
            headline: 'ok',
            items: [
              { id: '1', title: 'Run 1', status: 'success', group: 'finished', updatedAt: Date.now() },
              { id: '2', title: 'Run 2', status: 'failed', group: 'finished', updatedAt: Date.now() - 1000 },
            ],
            updatedAt: Date.now(),
          },
          pluginDetailViews: [],
        },
      ],
      ts: Date.now(),
    }
    const zhViewerHtml = wrap(
      'zh-CN',
      React.createElement(RouterViewerPanel, {
        rpc,
        pagerSide: 'right',
        active: false,
        onReturnToChat: () => undefined,
        onOpenSession: () => undefined,
        initialOverview: viewerOverview,
        initialDetail: viewerDetail,
      })
    )
    expect(zhViewerHtml).toContain('指令前')
    expect(zhViewerHtml).toContain('指令后')
    expect(zhViewerHtml).toContain('已结束的 CI（2）')

    const enViewerHtml = wrap(
      'en-US',
      React.createElement(RouterViewerPanel, {
        rpc,
        pagerSide: 'right',
        active: false,
        onReturnToChat: () => undefined,
        onOpenSession: () => undefined,
        initialOverview: viewerOverview,
        initialDetail: viewerDetail,
      })
    )
    expect(enViewerHtml).toContain('Before Command')
    expect(enViewerHtml).toContain('After Command')
    expect(enViewerHtml).toContain('Finished CI (2)')

    // SessionSwitcherModal en-US vs zh-CN
    const switcherProps = {
      sessions: [{ id: 's1', title: 'Demo', pinned: false, runtimeId: 'builtin', createdAt: Date.now(), updatedAt: Date.now(), messageCount: 1 }],
      selectedIndex: 0,
      activeSessionId: 's1',
      workspacesById: new Map(),
      runningSessionIds: new Set<string>(),
      pendingApprovalSessionIds: new Set<string>(),
      onHover: () => undefined,
      onSelect: () => undefined,
      onCancel: () => undefined,
    }
    expect(wrap('zh-CN', React.createElement(SessionSwitcherModal, switcherProps))).not.toBe(
      wrap('en-US', React.createElement(SessionSwitcherModal, switcherProps))
    )

    // PermissionModal en-US vs zh-CN
    const permReq = {
      requestId: 'r1',
      pluginId: 'demo.plugin',
      pluginName: 'Demo Plugin',
      permission: 'fs.scoped' as const,
      reason: 'test',
    }
    expect(wrap('zh-CN', React.createElement(PermissionModal, { request: permReq, onDecision: () => undefined })))
      .toContain('沙箱文件读写')
    expect(wrap('en-US', React.createElement(PermissionModal, { request: permReq, onDecision: () => undefined })))
      .toContain('Scoped sandbox file access')

    // StatusBarPlugin, LauncherPlugin, LaunchpadPanel, FileExplorerWindow, RecoveryApp switch cleanly
    const statusProps = {
      editMode: false,
      themePreset: 'flat-light',
      attachStatus: { supported: true, attached: true, mode: 'bottom-lock', message: 'ok' },
      activeLlm: null,
      brokenCount: 0,
      pluginCount: 2,
      onOpenLauncher: () => undefined,
      onOpenSwitcher: () => undefined,
      onOpenAgent: () => undefined,
      onOpenAgentSettings: () => undefined,
      onToggleExplorer: () => undefined,
      onToggleEditMode: () => undefined,
      onToggleTheme: () => undefined,
      onOpenHealth: () => undefined,
      onToggleTaskbarMode: () => undefined,
      onToggleDesktopAttach: () => undefined,
      onReboot: () => undefined,
      onQuit: () => undefined,
    }
    expect(wrap('zh-CN', React.createElement(StatusBarPlugin, statusProps))).not.toBe(
      wrap('en-US', React.createElement(StatusBarPlugin, statusProps))
    )

    const launcherProps = {
      apps: [],
      windows: [],
      plugins: [],
      onClose: () => undefined,
      onLaunchApp: () => undefined,
      onFocusWindow: () => undefined,
    }
    expect(wrap('zh-CN', React.createElement(LauncherPlugin, launcherProps))).not.toBe(
      wrap('en-US', React.createElement(LauncherPlugin, launcherProps))
    )

    const launchpadProps = {
      apps: [],
      windows: [],
      onClose: () => undefined,
      onLaunchApp: () => undefined,
      onActivateWindow: () => undefined,
      onCloseWindow: () => undefined,
    }
    expect(wrap('zh-CN', React.createElement(LaunchpadPanel, launchpadProps))).not.toBe(
      wrap('en-US', React.createElement(LaunchpadPanel, launchpadProps))
    )

    expect(wrap('zh-CN', React.createElement(FileExplorerWindow, { rpc }))).not.toBe(
      wrap('en-US', React.createElement(FileExplorerWindow, { rpc }))
    )

    expect(wrap('zh-CN', React.createElement(RecoveryApp, { rpc }))).not.toBe(
      wrap('en-US', React.createElement(RecoveryApp, { rpc }))
    )
  })
})
