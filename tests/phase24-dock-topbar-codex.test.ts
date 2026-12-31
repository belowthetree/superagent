import React from 'react'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  MockNativeTransport,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  clampWindowPosLParamToBottom,
  findDesktopFloorHwnd,
  isHwndAtSafeDesktopBottom,
  loadInprocShim,
  resolveSafeDesktopBottomInsertAfter,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  GWL_EXSTYLE,
  GW_HWNDNEXT,
  GW_HWNDPREV,
  HWND_BOTTOM,
  HWND_TOP,
  IGNORED_WINDOW_CLASSES,
  SWP_ASYNCWINDOWPOS,
  SWP_NOACTIVATE,
  SWP_NOMOVE,
  SWP_NOSIZE,
  SWP_NOZORDER,
  WM_WINDOWPOSCHANGING,
  WS_EX_NOACTIVATE,
  WS_EX_TOPMOST,
} from '../packages/host-kernel/src/services/win32-constants'
import {
  AgentService,
  LlmRouterService,
  type CodexConnectionHandlers,
  type CodexConnectionLike,
} from '@superagent/builtin-plugins/host'
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_DECK_CONFIG,
  type AgentEvent,
  type DeckState,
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

async function createHostEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p24-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
    listDisplays: () => [],
  }
  ctx.provide('hostDeps', deps)
  new IpcGatewayService(ctx)
  const configPatch = new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)
  const llm = new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  return { dir, userdataDir, ctx, configPatch, llm, agent }
}

function waitForRunEnd(ctx: Context, runId: string, timeoutMs = 8000): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Timed out waiting for run ${runId}`))
    }, timeoutMs)
    const off = ctx.on('agent:event', (ev) => {
      if (ev.runId !== runId) return
      events.push(ev)
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        clearTimeout(timer)
        off()
        resolve(events)
      }
    })
  })
}

describe('Phase 24: Topbar cleanup, Dock pinned buttons, Codex runtime & mock-demo removal', () => {
  it('removes Windows, Agent, Agent Settings, and Files buttons from StatusBarPlugin (full & minimal)', async () => {
    const statusModPath = '../packages/builtin-plugins/src/plugin-statusbar/StatusBarPlugin.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { StatusBarPlugin } = (await import(statusModPath)) as {
      StatusBarPlugin: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const baseProps = {
      editMode: false,
      tilingActive: false,
      showExplorerButton: true,
      explorerOpen: false,
      themePreset: 'flat-light',
      attachStatus: { supported: true, attached: true, mode: 'bottom-lock', message: 'ok' },
      activeLlm: null,
      agentStatus: { runningCount: 1, waitingApprovalCount: 2, activeRuns: [] },
      brokenCount: 0,
      pluginCount: 3,
      onOpenLauncher: () => undefined,
      onToggleEditMode: () => undefined,
      onCycleTheme: () => undefined,
      onToggleAttachDesktop: () => undefined,
      onOpenHealth: () => undefined,
      onRebootHost: () => undefined,
    }

    const fullHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(StatusBarPlugin, { ...baseProps, variant: 'full' })
      )
    )
    expect(fullHtml).toContain('搜索')
    expect(fullHtml).toContain('编辑桌面')
    expect(fullHtml).not.toContain('窗口切换器')
    expect(fullHtml).not.toContain('>窗口<')
    expect(fullHtml).not.toContain('>智体<')
    expect(fullHtml).not.toContain('智体设置')
    expect(fullHtml).not.toContain('>文件<')

    const minHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(StatusBarPlugin, { ...baseProps, variant: 'minimal' })
      )
    )
    expect(minHtml).toContain('搜索')
    expect(minHtml).not.toContain('>智体<')
  })

  it('places Settings and Files buttons at the far left of DeckHudOverlay separated by a vertical divider', async () => {
    const hudPath = '../packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { DeckHudOverlay } = (await import(hudPath)) as {
      DeckHudOverlay: React.FC<{
        deckState: DeckState
        onFocusHome: () => void
        onNavigate: (dir: 'l' | 'r') => void
        onJumpToPage: (hwnd: string) => void
        onOpenLauncher: () => void
        onOpenSettings?: () => void
        onToggleExplorer?: () => void
        showExplorerButton?: boolean
        explorerOpen?: boolean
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
      deckHudSize: 48,
    }

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(DeckHudOverlay, {
          deckState,
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
          onOpenSettings: () => undefined,
          onToggleExplorer: () => undefined,
          showExplorerButton: true,
          explorerOpen: false,
        })
      )
    )
    const settingsIdx = html.indexOf('data-deck-hud-pinned="settings"')
    const filesIdx = html.indexOf('data-deck-hud-pinned="files"')
    const sepIdx = html.indexOf('data-deck-hud-pinned-separator="true"')
    const homeIdx = html.indexOf('>主页<')
    const pageIdx = html.indexOf('title="Editor"')
    expect(settingsIdx).toBeGreaterThan(-1)
    expect(filesIdx).toBeGreaterThan(settingsIdx)
    expect(sepIdx).toBeGreaterThan(filesIdx)
    expect(homeIdx).toBeGreaterThan(sepIdx)
    expect(pageIdx).toBeGreaterThan(homeIdx)
    expect(html).toContain('>设置<')
    expect(html).toContain('>文件<')
    // 图标颜色已 token 化：设置 / 文件使用次级文字色，主页使用强调色（不再有硬编码 hex）。
    expect(html.slice(settingsIdx, filesIdx)).toContain('color:var(--desk-text-secondary)')
    expect(html.slice(filesIdx, sepIdx)).toContain('color:var(--desk-text-secondary)')
    expect(html.slice(sepIdx, homeIdx)).toContain('color:var(--desk-accent)')
    expect(html).not.toContain('#7c6ef6')
    expect(html).not.toContain('#0ea5e9')
    expect(html).not.toContain('#10b981')
  })

  it('strips legacy mock-demo from configPatch, auto-activates first added provider, and falls back to null on delete', async () => {
    const { configPatch, llm } = await createHostEnv()
    await configPatch.applyPatch((p) => {
      p.activeLlmProvider = 'mock-demo'
      p.llmProviders = {
        'mock-demo': {
          id: 'mock-demo',
          provider: 'mock-demo' as unknown as 'custom',
          label: '内置离线演示 AI（免 Key）',
          baseUrl: 'mock://local',
          model: 'superagent-demo-v1',
          enabled: true,
        },
      }
      p.agent = {
        ...p.agent,
        agents: {
          ...(p.agent?.agents ?? {}),
          searchAgent: {
            providerKind: 'llm',
            providerId: 'mock-demo',
            modelId: 'superagent-demo-v1',
          },
        },
      }
      return p
    })

    const merged = await configPatch.getMerged()
    expect(merged.llmProviders['mock-demo']).toBeUndefined()
    expect(merged.activeLlmProvider).toBe('')
    expect(merged.agent.agents.searchAgent?.providerId).toBe('')

    expect(llm.listProviders()).toEqual([])
    expect(llm.getActiveProvider()).toBeNull()

    const added = await llm.upsertProvider({
      id: 'openai-main',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test',
    })
    expect(added.id).toBe('openai-main')
    expect(llm.getActiveProvider()?.id).toBe('openai-main')

    await llm.deleteProvider('openai-main')
    expect(llm.getActiveProvider()).toBeNull()
  })

  it('renders built-in Codex runtime and omits mock-demo in AgentSettingsPanel providers tab', async () => {
    const settingsPath = '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentSettingsPanel } = (await import(settingsPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: {
          invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
          on<T = unknown>(event: string, handler: (payload: T) => void): () => void
        }
        initialTab?: string
        initialAgentConfig?: typeof DEFAULT_AGENT_CONFIG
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
          initialTab: 'providers',
          initialAgentConfig: DEFAULT_AGENT_CONFIG,
          onClose: () => undefined,
        })
      )
    )
    expect(html).toContain('Codex')
    expect(html).toContain('Codex 本地智能体')
    expect(html).toContain('codex app-server')
    expect(html).not.toContain('内置离线演示')
    expect(html).not.toContain('mock-demo')
  })

  it('supports Codex app-server testConnection, paginated model/list, streaming turn, MCP injection, approval bridge, and cancel', async () => {
    const { ctx, agent } = await createHostEnv()
    const requests: Array<{ method: string; params: unknown }> = []
    const notified: string[] = []
    let capturedHandlers: CodexConnectionHandlers | null = null
    const closeSpy = vi.fn()

    agent.setCodexConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      capturedHandlers = handlers
      const conn: CodexConnectionLike = {
        pid: 4321,
        request: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
          requests.push({ method, params })
          if (method === 'initialize') {
            return { userAgent: 'codex-cli 0.147.0' } as T
          }
          if (method === 'model/list') {
            const p = (params ?? {}) as { cursor?: string }
            if (!p.cursor) {
              return {
                data: [
                  {
                    id: 'gpt-5-codex',
                    displayName: 'GPT-5 Codex',
                    isDefault: true,
                    defaultReasoningEffort: 'medium',
                    supportedReasoningEfforts: [
                      { reasoningEffort: 'low' },
                      { reasoningEffort: 'medium' },
                      { reasoningEffort: 'high' },
                    ],
                  },
                ],
                nextCursor: 'page-2',
              } as T
            }
            return {
              data: [
                {
                  id: 'gpt-5-mini',
                  displayName: 'GPT-5 Mini',
                  defaultReasoningEffort: 'low',
                  supportedReasoningEfforts: [{ reasoningEffort: 'low' }],
                },
              ],
            } as T
          }
          if (method === 'thread/start') {
            return { thread: { id: 'thr-1' } } as T
          }
          if (method === 'turn/start') {
            queueMicrotask(() => {
              void (async () => {
                handlers.onNotification('item/reasoning/summaryTextDelta', {
                  threadId: 'thr-1',
                  delta: 'thinking...',
                })
                handlers.onNotification('item/started', {
                  threadId: 'thr-1',
                  item: { id: 'cmd-1', type: 'commandExecution', command: 'echo hi' },
                })
                const approval = await handlers.onRequest(
                  'item/commandExecution/requestApproval',
                  {
                    threadId: 'thr-1',
                    turnId: 'turn-1',
                    itemId: 'cmd-1',
                    command: 'echo hi',
                  },
                  99
                )
                expect(approval).toEqual({ decision: 'acceptForSession' })
                handlers.onNotification('item/completed', {
                  threadId: 'thr-1',
                  item: {
                    id: 'cmd-1',
                    type: 'commandExecution',
                    command: 'echo hi',
                    aggregatedOutput: 'hi\n',
                    status: 'completed',
                  },
                })
                handlers.onNotification('item/agentMessage/delta', {
                  threadId: 'thr-1',
                  delta: 'Done from Codex',
                })
                handlers.onNotification('thread/tokenUsage/updated', {
                  threadId: 'thr-1',
                  tokenUsage: {
                    last: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
                    modelContextWindow: 200000,
                  },
                })
                handlers.onNotification('turn/completed', {
                  threadId: 'thr-1',
                  turn: { id: 'turn-1', status: 'completed' },
                })
              })()
            })
            return { turn: { id: 'turn-1' } } as T
          }
          if (method === 'turn/interrupt') {
            return {} as T
          }
          return {} as T
        },
        notify: (method) => {
          notified.push(method)
        },
        close: closeSpy,
      }
      return conn
    })

    await agent.updateConfig({
      externalRuntimes: {
        ...DEFAULT_AGENT_CONFIG.externalRuntimes,
        codex: {
          ...DEFAULT_AGENT_CONFIG.externalRuntimes.codex,
          enabled: true,
        },
      },
    })

    const testRes = await agent.testAcpRuntime('codex')
    expect(testRes).toEqual({ ok: true, agentName: 'codex-cli 0.147.0' })
    expect(closeSpy).toHaveBeenCalled()

    const models = await agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5-codex' })
    expect(models.models.map((m) => m.id)).toEqual(['gpt-5-codex', 'gpt-5-mini'])
    expect(models.reasoningOptions?.map((o) => o.id)).toEqual(['low', 'medium', 'high'])
    expect(models.currentModel).toBe('gpt-5-codex')

    const miniModels = await agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5-mini' })
    expect(miniModels.reasoningOptions?.map((o) => o.id)).toEqual(['low'])

    const approvalSeen = new Promise<void>((resolve) => {
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'approval-required') {
          off()
          agent.respondApproval(ev.approval.approvalId, 'allow-session')
          resolve()
        }
      })
    })

    const sent = await agent.sendMessage({
      runtimeId: 'codex',
      model: 'gpt-5-codex',
      reasoningEffort: 'high',
      prompt: 'say hi',
    })
    const eventsPromise = waitForRunEnd(ctx, sent.runId)
    await approvalSeen
    const events = await eventsPromise

    expect(notified).toContain('initialized')
    const threadStartReq = requests.find((r) => r.method === 'thread/start')
    expect(threadStartReq?.params).toMatchObject({ model: 'gpt-5-codex' })
    const startCfg = (threadStartReq?.params as { config?: Record<string, unknown> })?.config
    expect(startCfg && Object.keys(startCfg).some((k) => k.startsWith('mcp_servers.'))).toBe(true)

    const turnStartReq = requests.find((r) => r.method === 'turn/start')
    expect(turnStartReq?.params).toMatchObject({
      threadId: 'thr-1',
      model: 'gpt-5-codex',
      effort: 'high',
    })
    expect(events.some((e) => e.type === 'reasoning-delta' && e.delta === 'thinking...')).toBe(true)
    expect(events.some((e) => e.type === 'text-delta' && e.delta === 'Done from Codex')).toBe(true)
    expect(events.some((e) => e.type === 'tool-call' && e.toolCall.name === 'shell')).toBe(true)
    expect(events.some((e) => e.type === 'tool-result' && e.ok === true)).toBe(true)
    const usageEv = events.find((e) => e.type === 'usage-updated')
    expect(usageEv?.type === 'usage-updated' ? usageEv.usage.totalTokens : undefined).toBe(20)
    expect(events.some((e) => e.type === 'run-done')).toBe(true)
    expect(capturedHandlers).not.toBeNull()
  })

  it('renders hidden-tray expand button at far right of DeckHudOverlay, ignores Win11 overflow classes, and dispatches tray-overflow-toggle', async () => {
    const hudPath = '../packages/builtin-plugins/src/plugin-deck-hud/DeckHudOverlay.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { DeckHudOverlay } = (await import(hudPath)) as {
      DeckHudOverlay: React.FC<{
        deckState: DeckState
        onFocusHome: () => void
        onNavigate: (dir: 'l' | 'r') => void
        onJumpToPage: (hwnd: string) => void
        onOpenLauncher: () => void
        onToggleTrayOverflow?: () => void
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
      deckHudSize: 48,
    }

    // 1) zh-CN: separator + button appear after page button & shortcut hint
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
          onToggleTrayOverflow: () => undefined,
        })
      )
    )
    const pageIdx = zhHtml.indexOf('title="Editor"')
    const hintIdx = zhHtml.indexOf('翻页 · Win+↑ 放大/挂起')
    const traySepIdx = zhHtml.indexOf('data-deck-hud-tray-separator="true"')
    const trayBtnIdx = zhHtml.indexOf('data-deck-hud-tray-overflow="true"')
    expect(traySepIdx).toBeGreaterThan(pageIdx)
    expect(traySepIdx).toBeGreaterThan(hintIdx)
    expect(trayBtnIdx).toBeGreaterThan(traySepIdx)
    expect(zhHtml).toContain('title="显示系统托盘图标（或移至屏幕右下角唤出）"')
    expect(zhHtml).toContain('aria-label="显示系统托盘图标（或移至屏幕右下角唤出）"')

    // 2) en-US localized labels
    const enHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'en-US' },
        React.createElement(DeckHudOverlay, {
          deckState,
          onFocusHome: () => undefined,
          onNavigate: () => undefined,
          onJumpToPage: () => undefined,
          onOpenLauncher: () => undefined,
          onToggleTrayOverflow: () => undefined,
        })
      )
    )
    expect(enHtml).toContain('title="Show system tray icons (or hover bottom-right corner)"')
    expect(enHtml).toContain('aria-label="Show system tray icons (or hover bottom-right corner)"')

    // 3) Omitted when callback not provided
    const omittedHtml = renderToStaticMarkup(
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
    expect(omittedHtml).not.toContain('data-deck-hud-tray-separator="true"')
    expect(omittedHtml).not.toContain('data-deck-hud-tray-overflow="true"')

    // 4) Overflow window classes excluded from window management
    expect(IGNORED_WINDOW_CLASSES.has('TopLevelWindowForOverflowXamlIsland')).toBe(true)
    expect(IGNORED_WINDOW_CLASSES.has('NotifyIconOverflowWindow')).toBe(true)
    expect(IGNORED_WINDOW_CLASSES.has('XamlExplorerHostIslandWindow')).toBe(true)

    // 5) OSBridgeService.toggleTrayOverflow() dispatches hook.toggleTrayOverflow via NativeCoreTransport
    const dirTray = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-tray-ov-'))
    tempDirs.push(dirTray)
    const trayTransport = new MockNativeTransport()
    await trayTransport.connect()
    const trayCtx = new Context()
    trayCtx.provide('hostDeps', {
      userdataDir: path.join(dirTray, 'userdata'),
      repoRoot: dirTray,
      sharedRuntimeDir: path.join(dirTray, 'shared-runtime'),
      nativeTransport: trayTransport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(trayCtx)
    const trayBridge = new OSBridgeService(trayCtx)
    const res = trayBridge.toggleTrayOverflow()
    expect(res).toEqual({ ok: true, supported: true, via: 'native-hook' })
    expect(trayTransport.fired.some((f) => f.method === 'hook.toggleTrayOverflow')).toBe(true)
    await trayCtx.fiber.dispose()
  })

  it('clamps WM_WINDOWPOSCHANGING lParam via sa-inproc-shim.node and routes setWindowNoActivate through MockNativeTransport', async () => {
    expect(WM_WINDOWPOSCHANGING).toBe(0x0046)

    // 1) Real sa-inproc-shim.node clampWindowPosToBottom on synthetic WINDOWPOS buffer (fallbackOnly=true -> zero host mutation)
    const shim = process.platform === 'win32' ? loadInprocShim(path.resolve(__dirname, '..')) : null
    if (shim) {
      const wpBuf = Buffer.alloc(40, 0)
      const hwndInsertAfterOff = 8
      const flagsOff = 32
      wpBuf.writeBigUInt64LE(0x1234n, 0)
      wpBuf.writeBigInt64LE(BigInt(HWND_TOP), hwndInsertAfterOff)
      wpBuf.writeInt32LE(10, 16)
      wpBuf.writeInt32LE(20, 20)
      wpBuf.writeInt32LE(1920, 24)
      wpBuf.writeInt32LE(1080, 28)
      wpBuf.writeUInt32LE(0x0010, flagsOff)

      const lParam = Buffer.alloc(8)
      lParam.writeBigUInt64LE(shim.getBufferAddress(wpBuf), 0)
      const own = Buffer.alloc(0)

      expect(shim.clampWindowPosToBottom(lParam, false, 0n, own, true)).toBe(true)
      expect(wpBuf.readBigInt64LE(hwndInsertAfterOff)).toBe(BigInt(HWND_BOTTOM))
      expect(wpBuf.readInt32LE(16)).toBe(10)
      expect(wpBuf.readInt32LE(20)).toBe(20)
      expect(wpBuf.readInt32LE(24)).toBe(1920)
      expect(wpBuf.readInt32LE(28)).toBe(1080)
      expect(wpBuf.readUInt32LE(flagsOff)).toBe(0x0010)
      expect(shim.clampWindowPosToBottom(lParam, false, 0n, own, true)).toBe(false)

      wpBuf.writeBigInt64LE(BigInt(HWND_TOP), hwndInsertAfterOff)
      wpBuf.writeUInt32LE(SWP_NOZORDER | 0x0010, flagsOff)
      expect(shim.clampWindowPosToBottom(lParam, false, 0n, own, true)).toBe(false)
      expect(wpBuf.readBigInt64LE(hwndInsertAfterOff)).toBe(BigInt(HWND_TOP))

      expect(shim.clampWindowPosToBottom(Buffer.alloc(8, 0), false, 0n, own, true)).toBe(false)

      wpBuf.writeBigInt64LE(BigInt(HWND_TOP), hwndInsertAfterOff)
      wpBuf.writeUInt32LE(0x0000, flagsOff)
      expect(shim.clampWindowPosToBottom(lParam, true, 0n, own, true)).toBe(true)
      expect(wpBuf.readBigInt64LE(hwndInsertAfterOff)).toBe(BigInt(HWND_BOTTOM))
      expect(wpBuf.readUInt32LE(flagsOff)).toBe(SWP_NOACTIVATE)

      wpBuf.writeBigInt64LE(BigInt(HWND_TOP), hwndInsertAfterOff)
      wpBuf.writeUInt32LE(SWP_NOZORDER, flagsOff)
      expect(shim.clampWindowPosToBottom(lParam, true, 0n, own, true)).toBe(true)
      expect(wpBuf.readBigInt64LE(hwndInsertAfterOff)).toBe(BigInt(HWND_TOP))
      expect(wpBuf.readUInt32LE(flagsOff)).toBe(SWP_NOZORDER | SWP_NOACTIVATE)

      wpBuf.writeBigInt64LE(BigInt(HWND_BOTTOM), hwndInsertAfterOff)
      wpBuf.writeUInt32LE(SWP_NOACTIVATE, flagsOff)
      expect(shim.clampWindowPosToBottom(lParam, true, 0n, own, true)).toBe(false)
    }

    // 2) Pure JS clamp helper contract
    const mem = new Map<string, bigint | number>()
    const fakeW32 = {
      koffi: {
        decode: (_addr: bigint, off: number, type: string) => mem.get(`${off}:${type}`) ?? 0,
        encode: (_addr: bigint, off: number, type: string, val: number | bigint) => {
          mem.set(`${off}:${type}`, val)
        },
      },
      windowPosInsertAfterOffset: 8,
      windowPosFlagsOffset: 32,
    }
    const lParam = Buffer.alloc(8)
    lParam.writeBigUInt64LE(0x2000n, 0)
    mem.set('8:intptr_t', BigInt(HWND_TOP))
    mem.set('32:uint32', 0x0010)
    expect(clampWindowPosLParamToBottom(lParam, fakeW32)).toBe(true)
    expect(mem.get('8:intptr_t')).toBe(HWND_BOTTOM)
    expect(clampWindowPosLParamToBottom(lParam, fakeW32)).toBe(false)

    // 3) OSBridgeService.setWindowNoActivate routes through NativeCoreTransport
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-noact-'))
    tempDirs.push(dir)
    const transport = new MockNativeTransport()
    await transport.connect()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      nativeTransport: transport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)
    const hwndBuf = Buffer.alloc(8)
    hwndBuf.writeBigUInt64LE(0x5555n, 0)
    const fakeWin = {
      isDestroyed: () => false,
      getNativeWindowHandle: () => hwndBuf,
    } as unknown as Electron.BrowserWindow
    expect(osBridge.setWindowNoActivate(fakeWin, true)).toBe(true)
    expect(osBridge.setWindowNoActivate(fakeWin, false)).toBe(true)
    const fired = transport.fired.filter((f) => f.method === 'wm.setNoActivate')
    expect(fired.map((f) => f.params)).toEqual([
      { hwnd: String(0x5555n), noActivate: true },
      { hwnd: String(0x5555n), noActivate: false },
    ])
    void WS_EX_NOACTIVATE
    await ctx.fiber.dispose()
  })

  it('dispatches applyWindowStackBatch via ordered FIFO NativeCoreTransport with layoutEpoch', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-stack-'))
    tempDirs.push(dir)
    const transport = new MockNativeTransport()
    await transport.connect()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      nativeTransport: transport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    const placements = [
      { hwnd: '101', rect: { x: 100, y: 40, w: 800, h: 600 } },
      { hwnd: '102', rect: { x: 156, y: 40, w: 800, h: 600 } },
    ]
    const res = osBridge.applyWindowStackBatch(placements, '999')
    expect(res).toEqual({ applied: ['101', '102'], failed: [] })
    const fired = transport.fired.filter((f) => f.method === 'wm.applyStackBatch')
    expect(fired).toHaveLength(1)
    expect(fired[0].layoutEpoch).toBeGreaterThan(0)
    expect(fired[0].params).toEqual({ placements, insertAfterHwnd: '999' })
    void SWP_ASYNCWINDOWPOS
    await ctx.fiber.dispose()
  })

  it('routes taskbar mode transitions and exit restore through NativeCoreTransport', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-taskbar-route-'))
    tempDirs.push(dir)
    const transport = new MockNativeTransport()
    await transport.connect()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      nativeTransport: transport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)

    osBridge.applyTaskbarMode('immersive')
    osBridge.applyTaskbarMode('autohide')
    osBridge.applyTaskbarMode('native')
    expect(osBridge.restoreTaskbarOnExit()).toBe(true)

    const modeFires = transport.fired
      .filter((f) => f.method === 'taskbar.applyMode')
      .map((f) => (f.params as { mode: string }).mode)
    expect(modeFires).toEqual(['immersive', 'autohide', 'native'])
    expect(transport.fired.some((f) => f.method === 'taskbar.restore')).toBe(true)
    await ctx.fiber.dispose()
  })

  it('keeps desktopWindow strictly above WorkerW/Progman instead of sinking behind native desktop via HWND_BOTTOM', async () => {
    interface StubWinNode {
      hwnd: bigint
      cls: string
      visible: boolean
      iconic?: boolean
      topmost?: boolean
      hasDefView?: boolean
      rect?: { left: number; top: number; right: number; bottom: number }
    }

    const buildChainW32 = (orderTopToBottom: StubWinNode[]) => {
      const byHwnd = new Map<bigint, StubWinNode>()
      const idxByHwnd = new Map<bigint, number>()
      orderTopToBottom.forEach((n, i) => {
        byHwnd.set(n.hwnd, n)
        idxByHwnd.set(n.hwnd, i)
      })
      const writeClass = (cls: string, buf: Uint16Array, maxLen: number) => {
        const sliced = cls.slice(0, Math.max(0, maxLen - 1))
        for (let i = 0; i < sliced.length; i++) buf[i] = sliced.charCodeAt(i)
        return sliced.length
      }
      return {
        FindWindowW: (cls: string | null) =>
          cls === 'Progman'
            ? (orderTopToBottom.find((n) => n.cls === 'Progman')?.hwnd ?? 0n)
            : 0n,
        FindWindowExW: (parent: number | bigint, _after: number | bigint, cls: string | null) =>
          cls === 'SHELLDLL_DefView' && byHwnd.get(BigInt(parent))?.hasDefView ? 9999n : 0n,
        GetWindow: (hwnd: number | bigint, cmd: number) => {
          const i = idxByHwnd.get(BigInt(hwnd))
          if (i === undefined) return 0n
          if (cmd === GW_HWNDNEXT) return orderTopToBottom[i + 1]?.hwnd ?? 0n
          if (cmd === GW_HWNDPREV) return orderTopToBottom[i - 1]?.hwnd ?? 0n
          return 0n
        },
        GetClassNameW: (hwnd: number | bigint, buf: Uint16Array, maxLen: number) => {
          const n = byHwnd.get(BigInt(hwnd))
          return n ? writeClass(n.cls, buf, maxLen) : 0
        },
        IsWindow: (hwnd: number | bigint) => byHwnd.has(BigInt(hwnd)),
        IsWindowVisible: (hwnd: number | bigint) => Boolean(byHwnd.get(BigInt(hwnd))?.visible),
        IsIconic: (hwnd: number | bigint) => Boolean(byHwnd.get(BigInt(hwnd))?.iconic),
        GetWindowLongPtrW: (hwnd: number | bigint, idx: number) =>
          idx === GWL_EXSTYLE && byHwnd.get(BigInt(hwnd))?.topmost ? BigInt(WS_EX_TOPMOST) : 0n,
        GetWindowRect: (
          hwnd: number | bigint,
          out: { left: number; top: number; right: number; bottom: number }
        ) => {
          const r = byHwnd.get(BigInt(hwnd))?.rect
          if (!r) return false
          out.left = r.left
          out.top = r.top
          out.right = r.right
          out.bottom = r.bottom
          return true
        },
      }
    }

    const w32Split = buildChainW32([
      { hwnd: 10n, cls: 'Chrome_WidgetWin_1', visible: true, topmost: true },
      { hwnd: 20n, cls: 'CabinetWClass', visible: true },
      { hwnd: 30n, cls: 'Chrome_WidgetWin_1', visible: true },
      { hwnd: 40n, cls: 'Chrome_WidgetWin_1', visible: true },
      { hwnd: 41n, cls: 'MSCTFIME UI', visible: false },
      { hwnd: 50n, cls: 'Chrome_WidgetWin_1', visible: true },
      { hwnd: 60n, cls: 'WorkerW', visible: true, hasDefView: true },
      { hwnd: 70n, cls: 'WorkerW', visible: true },
      { hwnd: 80n, cls: 'Progman', visible: true },
    ])
    const ownDesktops = new Set<bigint>([40n, 50n])
    expect(findDesktopFloorHwnd(w32Split, 50n, ownDesktops)).toBe(60n)
    expect(isHwndAtSafeDesktopBottom(w32Split, 50n, 60n, ownDesktops)).toBe(true)
    expect(isHwndAtSafeDesktopBottom(w32Split, 40n, 60n, ownDesktops)).toBe(true)
    expect(isHwndAtSafeDesktopBottom(w32Split, 20n, 60n, ownDesktops)).toBe(false)

    const w32Progman = buildChainW32([
      { hwnd: 20n, cls: 'CabinetWClass', visible: true },
      { hwnd: 50n, cls: 'Chrome_WidgetWin_1', visible: true },
      { hwnd: 80n, cls: 'Progman', visible: true, hasDefView: true },
    ])
    expect(findDesktopFloorHwnd(w32Progman, 50n, new Set([50n]))).toBe(80n)
    expect(isHwndAtSafeDesktopBottom(w32Progman, 50n, 80n, new Set([50n]))).toBe(true)

    const w32Empty = buildChainW32([{ hwnd: 50n, cls: 'Chrome_WidgetWin_1', visible: true }])
    expect(findDesktopFloorHwnd(w32Empty, 50n)).toBe(0n)
    expect(resolveSafeDesktopBottomInsertAfter(w32Empty, 50n, 0n)).toBe(BigInt(HWND_BOTTOM))

    const mem = new Map<string, bigint | number>()
    const makeFakeKoffiW32 = (chainW32: ReturnType<typeof buildChainW32>) => ({
      ...chainW32,
      koffi: {
        decode: (_addr: bigint, off: number, type: string) => mem.get(`${off}:${type}`) ?? 0,
        encode: (_addr: bigint, off: number, type: string, val: number | bigint) => {
          mem.set(`${off}:${type}`, val)
        },
      },
      windowPosHwndOffset: 0,
      windowPosInsertAfterOffset: 8,
      windowPosFlagsOffset: 32,
    })
    const lParam = Buffer.alloc(8)
    lParam.writeBigUInt64LE(0x3000n, 0)

    mem.set('0:uintptr_t', 50n)
    mem.set('8:intptr_t', BigInt(HWND_TOP))
    mem.set('32:uint32', 0)
    expect(
      clampWindowPosLParamToBottom(lParam, makeFakeKoffiW32(w32Split), {
        preventActivate: true,
        ownDesktopHwnds: ownDesktops,
      })
    ).toBe(true)
    expect(mem.get('8:intptr_t')).toBe(BigInt(HWND_TOP))
    expect(mem.get('32:uint32')).toBe(SWP_NOZORDER | SWP_NOACTIVATE)

    const w32Slipped = buildChainW32([
      { hwnd: 10n, cls: 'Chrome_WidgetWin_1', visible: true, topmost: true },
      { hwnd: 20n, cls: 'CabinetWClass', visible: true },
      { hwnd: 30n, cls: 'Chrome_WidgetWin_1', visible: true },
      { hwnd: 60n, cls: 'WorkerW', visible: true, hasDefView: true },
      { hwnd: 70n, cls: 'WorkerW', visible: true },
      { hwnd: 80n, cls: 'Progman', visible: true },
      { hwnd: 50n, cls: 'Chrome_WidgetWin_1', visible: true },
    ])
    expect(isHwndAtSafeDesktopBottom(w32Slipped, 50n, 60n)).toBe(false)
    mem.set('0:uintptr_t', 50n)
    mem.set('8:intptr_t', BigInt(HWND_TOP))
    mem.set('32:uint32', 0)
    expect(
      clampWindowPosLParamToBottom(lParam, makeFakeKoffiW32(w32Slipped), {
        preventActivate: true,
      })
    ).toBe(true)
    expect(mem.get('8:intptr_t')).toBe(30n)
    expect(mem.get('8:intptr_t')).not.toBe(BigInt(HWND_BOTTOM))
    expect(mem.get('32:uint32')).toBe(SWP_NOACTIVATE)

    // pinWindowToBottom routes through NativeCoreTransport
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-pin-'))
    tempDirs.push(dir)
    const transport = new MockNativeTransport()
    await transport.connect()
    const ctx = new Context()
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      nativeTransport: transport,
    } satisfies HostRuntimeDeps)
    new IpcGatewayService(ctx)
    const osBridge = new OSBridgeService(ctx)
    const hwndBuf = Buffer.alloc(8)
    hwndBuf.writeBigUInt64LE(50n, 0)
    const fakeDesktopWin = {
      isDestroyed: () => false,
      isFullScreen: () => false,
      setFullScreen: () => undefined,
      getNativeWindowHandle: () => hwndBuf,
    } as unknown as Electron.BrowserWindow
    osBridge.pinWindowToBottom(fakeDesktopWin, { x: 0, y: 0, w: 1920, h: 1080 }, 1, { x: 0, y: 0, w: 1920, h: 1080 })
    const pinFires = transport.fired.filter((f) => f.method === 'wm.pinToBottom')
    expect(pinFires).toHaveLength(1)
    expect(pinFires[0].params).toEqual({ hwnd: '50', boundsPx: { x: 0, y: 0, w: 1920, h: 1080 } })
    void SWP_NOMOVE
    void SWP_NOSIZE
    await ctx.fiber.dispose()
  })
})
