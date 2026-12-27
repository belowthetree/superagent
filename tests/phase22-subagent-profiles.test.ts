import React from 'react'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type AgentToolContext,
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import { AgentRouterService, AgentService } from '@superagent/builtin-plugins/host'
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_SEARCH_ROUTER_ID,
  type AgentEvent,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmProviderConfig,
  type LlmStreamCallbacks,
  type SubagentProfile,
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

async function createEnv(opts?: {
  llmHandler?: (
    req: LlmChatStreamRequest,
    callbacks: LlmStreamCallbacks,
    signal?: AbortSignal
  ) => Promise<LlmChatStreamResult>
}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p22-sub-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  const wsDir = path.join(dir, 'workspace')
  await Promise.all([
    fsp.mkdir(sharedRuntimeDir, { recursive: true }),
    fsp.mkdir(wsDir, { recursive: true }),
  ])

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
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)

  const llmCalls: LlmChatStreamRequest[] = []
  const providers: LlmProviderConfig[] = [
    {
      id: 'mock-test',
      provider: 'custom',
      label: 'Mock',
      baseUrl: '',
      model: 'mock-v1',
      hasApiKey: false,
      enabled: true,
    },
    {
      id: 'fast-llm',
      provider: 'openai',
      label: 'Fast LLM',
      baseUrl: 'https://example.com/v1',
      model: 'fast-m1',
      hasApiKey: true,
      enabled: true,
    },
  ]
  const mockLlm: LlmServiceContract = {
    chat: async () => 'mock-reply',
    chatStream: async (req, callbacks, signal) => {
      llmCalls.push(req)
      if (opts?.llmHandler) return opts.llmHandler(req, callbacks, signal)
      const text = 'done'
      callbacks.onDelta?.(text)
      return { content: text, toolCalls: [], finishReason: 'stop' }
    },
    listProviders: () => providers,
    getActiveProvider: () => providers[0],
    setActiveProvider: async () => providers[0],
    upsertProvider: async (cfg) => ({ ...cfg, hasApiKey: false }),
    deleteProvider: async () => true,
    discoverModels: async () => ({ models: [], source: 'catalog' }),
    listProviderModels: async () => ({ models: [], source: 'catalog' }),
  }
  ctx.provide('llm', mockLlm)
  const agent = new AgentService(ctx)
  const agentRouter = new AgentRouterService(ctx)
  await agentRouter.listRouters()
  return { dir, wsDir, ctx, agent, agentRouter, llmCalls }
}

function makeToolCtx(overrides?: Partial<AgentToolContext>): AgentToolContext {
  return {
    sessionId: 'ses-router-test',
    runId: 'run-router-test',
    signal: new AbortController().signal,
    emitProgress: () => undefined,
    callerKind: 'router',
    routerId: DEFAULT_SEARCH_ROUTER_ID,
    trustLevel: 'trusted-user',
    ...overrides,
  }
}

function waitForRunTerminal(ctx: Context, runId: string, timeoutMs = 8000): Promise<AgentEvent> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Timed out waiting for run ${runId}`))
    }, timeoutMs)
    const off = ctx.on('agent:event', (ev) => {
      if (
        ev.runId === runId &&
        (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled')
      ) {
        clearTimeout(timer)
        off()
        resolve(ev)
      }
    })
  })
}

describe('Phase 22: Subagent Profiles & strict router selection', () => {
  it('merges agents.subagents independently of searchAgent, deduplicates IDs, and replaces arrays cleanly', async () => {
    const { agent } = await createEnv()
    await agent.updateConfig({
      agents: {
        searchAgent: {
          providerKind: 'llm',
          providerId: 'fast-llm',
          modelId: 'fast-m1',
          reasoningEffort: 'low',
        },
      },
    })
    const updated = await agent.updateConfig({
      agents: {
        subagents: [
          {
            id: '  sub-1  ',
            name: '  Writer  ',
            description: '  Draft summaries  ',
            providerKind: 'llm',
            providerId: 'fast-llm',
            modelId: 'fast-m2',
            reasoningEffort: 'high',
          },
          {
            id: 'sub-1',
            name: 'Duplicate',
            description: 'Should be ignored',
            providerKind: 'llm',
            providerId: 'mock-demo',
            modelId: 'mock-v1',
          },
          {
            id: 'sub-2',
            name: 'Coder',
            description: 'Code edits',
            providerKind: 'acp',
            providerId: 'opencode',
            modelId: 'default',
            enabled: false,
          },
        ],
      },
    })
    expect(updated.agents.searchAgent?.providerId).toBe('fast-llm')
    expect(updated.agents.searchAgent?.reasoningEffort).toBe('low')
    expect(updated.agents.subagents).toHaveLength(2)
    expect(updated.agents.subagents?.[0]).toEqual({
      id: 'sub-1',
      name: 'Writer',
      description: 'Draft summaries',
      providerKind: 'llm',
      providerId: 'fast-llm',
      modelId: 'fast-m2',
      reasoningEffort: 'high',
      enabled: true,
    })
    expect(updated.agents.subagents?.[1]?.enabled).toBe(false)

    // Deleting via array replacement does not leave stale entries
    const shrunk = await agent.updateConfig({
      agents: {
        subagents: [updated.agents.subagents![0]],
      },
    })
    expect(shrunk.agents.subagents).toHaveLength(1)
    expect(shrunk.agents.searchAgent?.modelId).toBe('fast-m1')
  })

  it('enforces all router.session.create subagent guards and persists subagent metadata', async () => {
    const { agent, wsDir } = await createEnv()
    const ws = await agent.createWorkspace({ name: 'demo', rootPath: wsDir })
    const createTool = agent.toolRegistry.get('router.session.create')!
    const listTool = agent.toolRegistry.get('router.subagent.list')!

    // 1) No subagents configured -> NO_SUBAGENTS_CONFIGURED
    const emptyRes = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'any' },
      makeToolCtx()
    )) as { ok: boolean; code: string }
    expect(emptyRes.ok).toBe(false)
    expect(emptyRes.code).toBe('NO_SUBAGENTS_CONFIGURED')

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true, command: 'opencode' },
        dsh: { ...cfg.externalRuntimes.dsh, enabled: false, command: 'dsh' },
      },
      agents: {
        subagents: [
          {
            id: 'sub-llm',
            name: 'Docs Analyst',
            description: 'Analyze specs and write clear Chinese summaries',
            providerKind: 'llm',
            providerId: 'fast-llm',
            modelId: 'fast-m2',
            reasoningEffort: 'high',
            enabled: true,
          },
          {
            id: 'sub-disabled',
            name: 'Disabled Bot',
            description: 'Not active',
            providerKind: 'llm',
            providerId: 'mock-demo',
            modelId: 'mock-v1',
            enabled: false,
          },
          {
            id: 'sub-acp-off',
            name: 'Offline ACP',
            description: 'Uses disabled dsh runtime',
            providerKind: 'acp',
            providerId: 'dsh',
            modelId: 'default',
            enabled: true,
          },
        ],
      },
    })

    const listed = (await listTool.execute({}, makeToolCtx())) as {
      count: number
      enabledCount: number
      subagents: Array<{ id: string; available: boolean; unavailableReason?: string }>
    }
    expect(listed.count).toBe(3)
    expect(listed.enabledCount).toBe(1)
    expect(listed.subagents.find((s) => s.id === 'sub-llm')?.available).toBe(true)
    expect(listed.subagents.find((s) => s.id === 'sub-acp-off')?.available).toBe(false)

    // 2) Missing subagentId
    const reqRes = (await createTool.execute(
      { workspaceId: ws.id, subagentId: '   ' },
      makeToolCtx()
    )) as { ok: boolean; code: string }
    expect(reqRes.ok).toBe(false)
    expect(reqRes.code).toBe('SUBAGENT_REQUIRED')

    // 3) Unknown subagentId
    const notFound = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-unknown' },
      makeToolCtx()
    )) as { ok: boolean; code: string }
    expect(notFound.ok).toBe(false)
    expect(notFound.code).toBe('SUBAGENT_NOT_FOUND')

    // 4) Disabled subagent
    const disabled = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-disabled' },
      makeToolCtx()
    )) as { ok: boolean; code: string }
    expect(disabled.ok).toBe(false)
    expect(disabled.code).toBe('SUBAGENT_DISABLED')

    // 5) Unavailable ACP runtime
    const unavailable = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-acp-off' },
      makeToolCtx()
    )) as { ok: boolean; code: string }
    expect(unavailable.ok).toBe(false)
    expect(unavailable.code).toBe('SUBAGENT_UNAVAILABLE')

    // 6) Valid subagent -> persists full profile metadata into index & detail
    const okRes = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-llm' },
      makeToolCtx()
    )) as { ok: boolean; session: { id: string; title: string } }
    expect(okRes.ok).toBe(true)
    expect(okRes.session.title).toBe('Docs Analyst')

    const metas = await agent.listSessions()
    const meta = metas.find((m) => m.id === okRes.session.id)
    expect(meta?.subagentId).toBe('sub-llm')
    expect(meta?.subagentName).toBe('Docs Analyst')
    expect(meta?.providerKind).toBe('llm')
    expect(meta?.providerId).toBe('fast-llm')
    expect(meta?.modelId).toBe('fast-m2')
    expect(meta?.reasoningEffort).toBe('high')
    expect(meta?.parentRouterId).toBe(DEFAULT_SEARCH_ROUTER_ID)
  })

  it('applies bound LLM and ACP subagent settings when dispatching and injects <available_subagents> into router system prompt', async () => {
    const { ctx, wsDir, agent, agentRouter, llmCalls } = await createEnv()
    const acpPrompts: Array<{ model?: string; reasoning?: string }> = []
    let lastModelSet: string | undefined
    let lastReasoningSet: string | undefined

    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 9200,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'MockSubAcp', version: '1.0' },
            agentCapabilities: { mcpCapabilities: { http: true } },
          } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'acp-sub-1',
            configOptions: [
              { id: 'model', type: 'select', currentValue: 'default', options: [{ value: 'coder-pro', name: 'Coder Pro' }] },
              { id: 'reasoning_effort', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
            ],
          } as never
        }
        if (method === 'session/set_config_option') {
          const p = params as { configId: string; value: string }
          if (p.configId === 'model') lastModelSet = p.value
          if (p.configId === 'reasoning_effort') lastReasoningSet = p.value
          return {
            configOptions: [
              { id: 'model', type: 'select', currentValue: lastModelSet ?? 'default', options: [{ value: 'coder-pro', name: 'Coder Pro' }] },
              { id: 'reasoning_effort', type: 'select', currentValue: lastReasoningSet ?? 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
            ],
          } as never
        }
        if (method === 'session/prompt') {
          acpPrompts.push({ model: lastModelSet, reasoning: lastReasoningSet })
          return { stopReason: 'end_turn' } as never
        }
        throw new Error(`Unexpected ${method}`)
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true, command: 'opencode' },
      },
      agents: {
        subagents: [
          {
            id: 'sub-summary',
            name: 'Summary LLM',
            description: 'Fast document summarization',
            providerKind: 'llm',
            providerId: 'fast-llm',
            modelId: 'fast-m2',
            reasoningEffort: 'high',
            enabled: true,
          },
          {
            id: 'sub-acp-coder',
            name: 'ACP Coder',
            description: 'Deep repo coding and debugging',
            providerKind: 'acp',
            providerId: 'opencode',
            modelId: 'coder-pro',
            reasoningEffort: 'high',
            enabled: true,
          },
        ],
      },
    })

    // Router turn receives <available_subagents>
    const routerRun = await agentRouter.dispatchFromSearch(DEFAULT_SEARCH_ROUTER_ID, {
      prompt: 'hi router',
    })
    await waitForRunTerminal(ctx, routerRun.runId)
    const routerSys = llmCalls[0]?.messages[0]?.content ?? ''
    expect(routerSys).toContain('<available_subagents>')
    expect(routerSys).toContain('sub-summary')
    expect(routerSys).toContain('Fast document summarization')
    expect(routerSys).toContain('sub-acp-coder')
    expect(routerSys).toContain('Deep repo coding and debugging')

    const ws = await agent.createWorkspace({ name: 'ws', rootPath: wsDir })
    const createTool = agent.toolRegistry.get('router.session.create')!
    const askTool = agent.toolRegistry.get('router.comm.ask')!

    // Dispatch to LLM subagent -> uses bound providerId, model, reasoningEffort
    const llmSes = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-summary' },
      makeToolCtx()
    )) as { ok: boolean; session: { id: string } }
    expect(llmSes.ok).toBe(true)
    const llmCountBefore = llmCalls.length
    await askTool.execute(
      { sessionId: llmSes.session.id, prompt: 'summarize this' },
      makeToolCtx()
    )
    const workerLlmCall = llmCalls[llmCountBefore]!
    expect(workerLlmCall.providerId).toBe('fast-llm')
    expect(workerLlmCall.model).toBe('fast-m2')
    expect(workerLlmCall.reasoningEffort).toBe('high')

    // Dispatch to ACP subagent -> uses bound ACP runtime, model, reasoningEffort
    const acpSes = (await createTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-acp-coder' },
      makeToolCtx()
    )) as { ok: boolean; session: { id: string } }
    expect(acpSes.ok).toBe(true)
    await askTool.execute(
      { sessionId: acpSes.session.id, prompt: 'fix tests' },
      makeToolCtx()
    )
    expect(acpPrompts).toHaveLength(1)
    expect(acpPrompts[0]).toEqual({ model: 'coder-pro', reasoning: 'high' })
  })

  it('renders Subagent Profiles section in AgentSettingsPanel agents tab (zh-CN and en-US)', async () => {
    const settingsModPath: string =
      '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel'
    const i18nModPath: string = '../packages/builtin-plugins/src/i18n'
    const { AgentSettingsPanel } = (await import(settingsModPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: {
          invoke: <T = unknown>(method: string, ...args: unknown[]) => Promise<T>
          on: <T = unknown>(event: string, handler: (payload: T) => void) => () => void
        }
        initialTab?: string
        initialAgentConfig?: typeof DEFAULT_AGENT_CONFIG
        onClose: () => void
      }>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const subagents: SubagentProfile[] = [
      {
        id: 'sub-demo',
        name: 'CI 诊断专家',
        description: '分析 GitHub Actions 日志与修复建议',
        providerKind: 'acp',
        providerId: 'opencode',
        modelId: 'default',
        reasoningEffort: 'high',
        enabled: true,
      },
    ]
    const routerConfig = {
      ...DEFAULT_AGENT_CONFIG,
      agents: { ...DEFAULT_AGENT_CONFIG.agents, subagents },
    }
    const directConfig = {
      ...DEFAULT_AGENT_CONFIG,
      agents: {
        ...DEFAULT_AGENT_CONFIG.agents,
        searchAgent: {
          providerKind: 'llm' as const,
          providerId: 'mock-test',
          modelId: 'mock-v1',
          routerId: '',
        },
        subagents,
      },
    }
    const mockRpc = {
      invoke: async <T = unknown>(method: string): Promise<T> => {
        if (method === 'agent.getConfig') return routerConfig as T
        return null as T
      },
      on: () => () => undefined,
    }

    const zhHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentSettingsPanel, {
          rpc: mockRpc,
          initialTab: 'agents',
          initialAgentConfig: routerConfig,
          onClose: () => undefined,
        })
      )
    )
    expect(zhHtml).toContain('Spotlight 搜索入口')
    expect(zhHtml).not.toContain('配置路由供应商')
    expect(zhHtml).not.toContain('aria-label="搜索智能体提供商"')
    expect(zhHtml).toContain('可在下方「路由 Agent 管理」中直接编辑该路由配置')
    expect(zhHtml).toContain('子智能体设置')
    expect(zhHtml).toContain('新建子智能体')
    expect(zhHtml).toContain('CI 诊断专家')
    expect(zhHtml).toContain('分析 GitHub Actions 日志与修复建议')
    expect(zhHtml).toContain('路由创建的子智能体只能从这里选择')

    const enHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'en-US' },
        React.createElement(AgentSettingsPanel, {
          rpc: mockRpc,
          initialTab: 'agents',
          initialAgentConfig: routerConfig,
          onClose: () => undefined,
        })
      )
    )
    expect(enHtml).toContain('Spotlight Search Entry')
    expect(enHtml).not.toContain('Configure Router Provider')
    expect(enHtml).not.toContain('aria-label="Search agent provider"')
    expect(enHtml).toContain('Subagent Profiles')
    expect(enHtml).toContain('New Subagent')
    expect(enHtml).toContain('routers can only pick from this list')

    // Direct mode (routerId === '') expands direct provider selector without router button
    const directRpc = {
      invoke: async <T = unknown>(method: string): Promise<T> => {
        if (method === 'agent.getConfig') return directConfig as T
        return null as T
      },
      on: () => () => undefined,
    }
    const directZhHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentSettingsPanel, {
          rpc: directRpc,
          initialTab: 'agents',
          initialAgentConfig: directConfig,
          onClose: () => undefined,
        })
      )
    )
    expect(directZhHtml).toContain('Spotlight 搜索入口')
    expect(directZhHtml).toContain('aria-label="搜索智能体提供商"')
    expect(directZhHtml).not.toContain('配置路由供应商')
  })
})
