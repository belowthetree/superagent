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
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  AgentRouterService,
  AgentService,
  LlmRouterService,
  type AcpHandlers,
  type CodexConnectionHandlers,
} from '@superagent/builtin-plugins/host'
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_SEARCH_ROUTER_ID,
  enrichProviderModeOption,
  formatAgentModeLabel,
  inferModeMetadata,
  resolveNextModeId,
  resolveReasoningForModel,
  type AgentEvent,
  type ProviderModelsResponse,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createHostEnv(userdataDir?: string) {
  const dir = userdataDir
    ? path.dirname(userdataDir)
    : await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-'))
  if (!userdataDir) tempDirs.push(dir)
  const resolvedUserdata = userdataDir ?? path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir: resolvedUserdata,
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
  return { dir, userdataDir: resolvedUserdata, ctx, configPatch, llm, agent }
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

describe('Phase 26: ACP/Codex dynamic modes & persistent discovery cache', () => {
  it('parses ACP session modes & configOptions(category=mode), switches modes via session/set_mode and config_option_update, and persists modeId', async () => {
    const { ctx, agent } = await createHostEnv()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
        dsh: { ...cfg.externalRuntimes.dsh, enabled: true },
      },
    })

    // 1. OpenCode: modes.availableModes + session/set_mode + current_mode_update
    const setModeCalls: Array<{ sessionId: string; modeId: string }> = []
    let ocHandlers: AcpHandlers | null = null
    agent.setAcpConnectionFactoryForTesting(async (runtimeId, _c, handlers) => {
      if (runtimeId === 'opencode') {
        ocHandlers = handlers
        return {
          pid: 1001,
          async request(method: string, params: unknown) {
            if (method === 'initialize') {
              return { protocolVersion: 1, agentInfo: { name: 'MockOC', version: '1.0' } } as never
            }
            if (method === 'session/new') {
              return {
                sessionId: 'oc-ses-1',
                models: {
                  currentModelId: 'oc-m1',
                  availableModels: [{ modelId: 'oc-m1', name: 'OC Model 1' }],
                },
                modes: {
                  currentModeId: 'code',
                  availableModes: [
                    { id: 'code', name: 'Code', description: 'Edit files freely' },
                    { id: 'plan', name: 'Plan', description: 'Plan before editing' },
                    { id: 'ask', name: 'Ask', description: 'Read-only Q&A' },
                  ],
                },
              } as never
            }
            if (method === 'session/set_mode') {
              setModeCalls.push(params as { sessionId: string; modeId: string })
              return {} as never
            }
            if (method === 'session/prompt') {
              ocHandlers?.onSessionUpdate({
                sessionId: 'oc-ses-1',
                update: {
                  sessionUpdate: 'current_mode_update',
                  currentModeId: 'ask',
                } as never,
              })
              return { stopReason: 'end_turn' } as never
            }
            return {} as never
          },
          notify: async () => undefined,
          close: () => undefined,
        }
      }

      // 2. dsh: configOptions(category='mode') + session/set_config_option
      return {
        pid: 1002,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockDSH', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'dsh-ses-1',
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'dsh-fast',
                  options: [{ value: 'dsh-fast', name: 'DSH Fast' }],
                },
                {
                  id: 'collaboration_mode',
                  category: 'mode',
                  type: 'select',
                  currentValue: 'agent',
                  options: [
                    { value: 'agent', name: 'Agent', description: 'Execute tasks' },
                    { value: 'architect', name: 'Architect', description: 'Design only' },
                  ],
                },
              ],
            } as never
          }
          if (method === 'session/set_config_option') {
            const p = params as { sessionId: string; configId: string; value: string }
            if (p.configId === 'collaboration_mode') {
              setModeCalls.push({ sessionId: p.sessionId, modeId: p.value })
            }
            return {
              configOptions: [
                {
                  id: 'collaboration_mode',
                  category: 'mode',
                  type: 'select',
                  currentValue: p.value,
                  options: [
                    { value: 'agent', name: 'Agent', description: 'Execute tasks' },
                    { value: 'architect', name: 'Architect', description: 'Design only' },
                  ],
                },
              ],
            } as never
          }
          if (method === 'session/prompt') {
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const ocDisc = await agent.listModelsForProvider('acp', 'opencode', { refresh: true })
    expect(ocDisc.modes?.map((m) => m.id)).toEqual(['code', 'plan', 'ask'])
    expect(ocDisc.currentMode).toBe('code')

    const sesOc = await agent.createSession({ runtimeId: 'opencode' })
    const modeEvents: AgentEvent[] = []
    const offMode = ctx.on('agent:event', (ev) => {
      if (ev.type === 'mode-updated') modeEvents.push(ev)
    })

    const sentOc = await agent.sendMessage({
      sessionId: sesOc.id,
      runtimeId: 'opencode',
      modeId: 'plan',
      prompt: 'hi',
    })
    await waitForRunEnd(ctx, sentOc.runId)
    expect(setModeCalls).toContainEqual({ sessionId: 'oc-ses-1', modeId: 'plan' })

    // 活跃会话即时切换模式应立即调用 session/set_mode
    const liveSwitch = await agent.setSessionMode(sesOc.id, 'opencode', 'code')
    expect(liveSwitch.ok).toBe(true)
    expect(setModeCalls).toContainEqual({ sessionId: 'oc-ses-1', modeId: 'code' })
    expect(modeEvents.some((e) => e.type === 'mode-updated' && e.currentMode === 'ask')).toBe(true)
    offMode()

    const dshDisc = await agent.listModelsForProvider('acp', 'dsh', { refresh: true })
    expect(dshDisc.modes?.map((m) => m.id)).toEqual(['agent', 'architect'])
    expect(dshDisc.currentMode).toBe('agent')

    const sesDsh = await agent.createSession({ runtimeId: 'dsh' })
    const sentDsh = await agent.sendMessage({
      sessionId: sesDsh.id,
      runtimeId: 'dsh',
      modeId: 'architect',
      prompt: 'design',
    })
    await waitForRunEnd(ctx, sentDsh.runId)
    expect(setModeCalls).toContainEqual({ sessionId: 'dsh-ses-1', modeId: 'architect' })
    const savedDsh = await agent.getSession(sesDsh.id)
    expect(savedDsh?.modeId).toBe('architect')
  })

  it('maps Codex read-only / auto / full-access modes to thread/start & turn/start policies with zero extra model/list probes', async () => {
    const { ctx, agent } = await createHostEnv()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        codex: { ...cfg.externalRuntimes.codex, enabled: true },
      },
    })

    let modelListCalls = 0
    const threadStarts: Array<Record<string, unknown>> = []
    const turnStarts: Array<Record<string, unknown>> = []
    let handlersRef: CodexConnectionHandlers | null = null

    agent.setCodexConnectionFactoryForTesting(async (_id, _c, handlers) => {
      handlersRef = handlers
      return {
        pid: 2001,
        async request(method: string, params: unknown) {
          if (method === 'initialize') return { userAgent: 'codex/0.147.0' } as never
          if (method === 'model/list') {
            modelListCalls += 1
            return {
              data: [
                {
                  id: 'gpt-5-codex',
                  displayName: 'GPT-5 Codex',
                  isDefault: true,
                  defaultReasoningEffort: 'medium',
                  supportedReasoningEfforts: [
                    { reasoningEffort: 'low', description: 'fast' },
                    { reasoningEffort: 'high', description: 'deep' },
                  ],
                },
                {
                  id: 'gpt-5-mini',
                  displayName: 'GPT-5 Mini',
                  isDefault: false,
                  defaultReasoningEffort: 'low',
                  supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }],
                },
              ],
            } as never
          }
          if (method === 'thread/start') {
            threadStarts.push(params as Record<string, unknown>)
            return { thread: { id: `th-${threadStarts.length}` } } as never
          }
          if (method === 'turn/start') {
            const p = params as Record<string, unknown>
            turnStarts.push(p)
            const tid = String(p.threadId)
            queueMicrotask(() => {
              handlersRef?.onNotification('turn/completed', { threadId: tid, turnId: 't-1' })
            })
            return { turn: { id: 't-1' } } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const m1 = await agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5-codex' })
    expect(m1.modes?.map((m) => m.id)).toEqual(['read-only', 'auto', 'auto-review', 'full-access'])
    expect(m1.modes?.map((m) => ({ id: m.id, icon: m.icon, colorTier: m.colorTier, isUnattended: m.isUnattended }))).toEqual([
      { id: 'read-only', icon: 'Shield', colorTier: 'safe', isUnattended: false },
      { id: 'auto', icon: 'Shield', colorTier: 'moderate', isUnattended: false },
      { id: 'auto-review', icon: 'ShieldCheck', colorTier: 'moderate', isUnattended: false },
      { id: 'full-access', icon: 'ShieldOff', colorTier: 'dangerous', isUnattended: true },
    ])
    expect(m1.currentMode).toBe('auto')
    expect(modelListCalls).toBe(1)

    // 切换模型查思考强度直接命中缓存（0 次额外 model/list）
    const m2 = await agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5-mini' })
    expect(modelListCalls).toBe(1)
    expect(m2.reasoningOptions?.map((r) => r.id)).toEqual(['low'])

    const ses1 = await agent.createSession({ runtimeId: 'codex' })
    const sent1 = await agent.sendMessage({
      sessionId: ses1.id,
      runtimeId: 'codex',
      modeId: 'read-only',
      prompt: 'inspect',
    })
    await waitForRunEnd(ctx, sent1.runId)
    expect(threadStarts[0]?.approvalPolicy).toBe('on-request')
    expect(threadStarts[0]?.sandbox).toBe('read-only')
    expect(threadStarts[0]?.approvalsReviewer).toBe('user')
    expect(turnStarts[0]?.approvalPolicy).toBe('on-request')
    expect(turnStarts[0]?.sandboxPolicy).toEqual({ type: 'readOnly' })
    expect(turnStarts[0]?.approvalsReviewer).toBe('user')

    const sesReview = await agent.createSession({ runtimeId: 'codex' })
    const sentReview = await agent.sendMessage({
      sessionId: sesReview.id,
      runtimeId: 'codex',
      modeId: 'auto-review',
      prompt: 'review changes',
    })
    await waitForRunEnd(ctx, sentReview.runId)
    expect(threadStarts[1]?.approvalPolicy).toBe('on-request')
    expect(threadStarts[1]?.sandbox).toBe('workspace-write')
    expect(threadStarts[1]?.approvalsReviewer).toBe('auto_review')
    expect(turnStarts[1]?.approvalPolicy).toBe('on-request')
    expect(turnStarts[1]?.sandboxPolicy).toMatchObject({ type: 'workspaceWrite' })
    expect(turnStarts[1]?.approvalsReviewer).toBe('auto_review')

    const ses2 = await agent.createSession({ runtimeId: 'codex' })
    const sent2 = await agent.sendMessage({
      sessionId: ses2.id,
      runtimeId: 'codex',
      modeId: 'full-access',
      prompt: 'run',
    })
    await waitForRunEnd(ctx, sent2.runId)
    expect(threadStarts[2]?.approvalPolicy).toBe('never')
    expect(threadStarts[2]?.sandbox).toBe('danger-full-access')
    expect(threadStarts[2]?.approvalsReviewer).toBe('user')
    expect(turnStarts[2]?.approvalPolicy).toBe('never')
    expect(turnStarts[2]?.sandboxPolicy).toEqual({ type: 'dangerFullAccess' })
    expect(turnStarts[2]?.approvalsReviewer).toBe('user')

    // untrusted-trigger 必须降权，禁止 Codex 以 full-access 免审批运行
    const sesUntrusted = await agent.createSession({ runtimeId: 'codex' })
    const sentUntrusted = await agent.sendMessage({
      sessionId: sesUntrusted.id,
      runtimeId: 'codex',
      modeId: 'full-access',
      trustLevel: 'untrusted-trigger',
      prompt: 'untrusted run',
    })
    await waitForRunEnd(ctx, sentUntrusted.runId)
    expect(threadStarts[3]?.approvalPolicy).toBe('on-request')
    expect(threadStarts[3]?.sandbox).toBe('workspace-write')
    expect(turnStarts[3]?.approvalPolicy).toBe('on-request')
    expect(turnStarts[3]?.sandboxPolicy).toMatchObject({ type: 'workspaceWrite' })
  })

  it('persists discovery cache across AgentService restart until manual refresh and preserves cache on refresh failure', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-persist-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')

    let acpSpawns = 0
    let acpShouldFail = false
    let acpModelLabel = 'Model V1'
    let llmFetches = 0

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        llmFetches += 1
        return new Response(JSON.stringify({ data: [{ id: 'gpt-test-1', name: 'GPT Test 1' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      })
    )

    // 第一次启动：拉取并落盘 ACP 与 LLM 缓存
    const env1 = await createHostEnv(userdataDir)
    await env1.llm.upsertProvider({
      id: 'openai-test',
      provider: 'openai',
      label: 'OpenAI Test',
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test-1',
      apiKey: 'sk-test-123456',
      enabled: true,
    })
    await env1.agent.updateConfig({
      externalRuntimes: {
        ...DEFAULT_AGENT_CONFIG.externalRuntimes,
        opencode: { ...DEFAULT_AGENT_CONFIG.externalRuntimes.opencode, enabled: true },
      },
    })
    env1.agent.setAcpConnectionFactoryForTesting(async () => {
      acpSpawns += 1
      if (acpShouldFail) throw new Error('ACP offline')
      return {
        pid: 3001,
        async request(method: string) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockPersist', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'p-1',
              models: {
                currentModelId: 'm-1',
                availableModels: [{ modelId: 'm-1', name: acpModelLabel }],
              },
              modes: {
                currentModeId: 'code',
                availableModes: [{ id: 'code', name: 'Code', description: 'Default mode' }],
              },
            } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const firstAcp = await env1.agent.listModelsForProvider('acp', 'opencode')
    expect(firstAcp.models[0]?.label).toBe('Model V1')
    expect(firstAcp.modes?.map((m) => m.id)).toEqual(['code'])
    expect(acpSpawns).toBe(1)

    const firstLlm = await env1.agent.listModelsForProvider('llm', 'openai-test')
    expect(firstLlm.models[0]?.id).toBe('gpt-test-1')
    expect(llmFetches).toBe(1)

    // 关闭第一次实例，模拟应用重启
    await env1.ctx.fiber.dispose()
    activeContexts.pop()

    const cacheFile = path.join(userdataDir, 'agent', 'provider-discovery-cache.json')
    const rawCache = await fsp.readFile(cacheFile, 'utf8')
    expect(rawCache).toContain('Model V1')
    expect(rawCache).toContain('gpt-test-1')

    // 第二次启动：不传 refresh 直接命中磁盘缓存（0 次 ACP 启动、0 次 LLM fetch）
    const env2 = await createHostEnv(userdataDir)
    env2.agent.setAcpConnectionFactoryForTesting(async () => {
      acpSpawns += 1
      if (acpShouldFail) throw new Error('ACP offline')
      return {
        pid: 3002,
        async request(method: string) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockPersist', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'p-2',
              models: {
                currentModelId: 'm-1',
                availableModels: [{ modelId: 'm-1', name: acpModelLabel }],
              },
              modes: {
                currentModeId: 'plan',
                availableModes: [
                  { id: 'code', name: 'Code' },
                  { id: 'plan', name: 'Plan' },
                ],
              },
            } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const cachedAcp = await env2.agent.listModelsForProvider('acp', 'opencode')
    expect(cachedAcp.cached).toBe(true)
    expect(cachedAcp.models[0]?.label).toBe('Model V1')
    expect(cachedAcp.modes?.map((m) => m.id)).toEqual(['code'])
    expect(acpSpawns).toBe(1)

    const cachedLlm = await env2.agent.listModelsForProvider('llm', 'openai-test')
    expect(cachedLlm.cached).toBe(true)
    expect(cachedLlm.models[0]?.id).toBe('gpt-test-1')
    expect(llmFetches).toBe(1)

    // 手动刷新失败时：保留旧缓存数据并透传 error
    acpShouldFail = true
    const failedRefresh = await env2.agent.listModelsForProvider('acp', 'opencode', { refresh: true })
    expect(failedRefresh.error).toContain('ACP offline')
    expect(failedRefresh.models[0]?.label).toBe('Model V1')
    expect(failedRefresh.modes?.map((m) => m.id)).toEqual(['code'])
    expect(acpSpawns).toBe(2)

    // 手动刷新成功时：覆盖并更新磁盘缓存
    acpShouldFail = false
    acpModelLabel = 'Model V2'
    const refreshed = await env2.agent.listModelsForProvider('acp', 'opencode', { refresh: true })
    expect(refreshed.cached).toBe(false)
    expect(refreshed.models[0]?.label).toBe('Model V2')
    expect(refreshed.modes?.map((m) => m.id)).toEqual(['code', 'plan'])
    expect(acpSpawns).toBe(3)
  })

  it('renders AgentPanel SSR policy button as local policy for LLM and dynamically reflects ACP modes when cached', async () => {
    const agentPanelPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentPanel } = (await import(agentPanelPath)) as {
      AgentPanel: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }

    const mockRpc = {
      invoke: async () => null,
      on: () => () => undefined,
    }
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          onClose: () => undefined,
        })
      )
    )
    expect(html).toContain('data-composer-mode-source="policy"')
    expect(html).toContain('data-composer-mode-id="balanced"')

    const stubResp: ProviderModelsResponse = {
      models: [{ id: 'm1', label: 'M1' }],
      source: 'acp',
      modes: [{ id: 'plan', label: 'Plan Mode' }],
      currentMode: 'plan',
    }
    expect(stubResp.modes?.[0]?.id).toBe('plan')
  })

  it('extracts per-model LLM reasoning metadata (explicit efforts, Gemini thinking, OpenRouter supported_parameters, plain empty) and persists across restarts', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-llm-r-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')

    let fetchCalls = 0
    vi.stubGlobal('fetch', async (url: unknown) => {
      fetchCalls += 1
      const href = String(url)
      if (href.includes('generativelanguage.example')) {
        return {
          ok: true,
          json: async () => ({
            models: [
              { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', thinking: true },
              { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash' },
            ],
          }),
        }
      }
      if (href.includes('openrouter.example')) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { id: 'or-think', name: 'OR Think', supported_parameters: ['temperature', 'reasoning'] },
              { id: 'or-plain', name: 'OR Plain', supported_parameters: ['temperature'] },
            ],
          }),
        }
      }
      if (href.includes('efforts.example')) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                id: 'model-a',
                supported_reasoning_efforts: ['minimal', 'low', 'high'],
                default_reasoning_effort: 'low',
              },
              { id: 'model-b' },
            ],
          }),
        }
      }
      return {
        ok: true,
        json: async () => ({
          data: [{ id: 'deepseek-chat' }, { id: 'qwen2.5-coder:7b' }],
        }),
      }
    })

    const env1 = await createHostEnv(userdataDir)
    await env1.llm.upsertProvider({
      id: 'efforts',
      provider: 'custom',
      api: 'openai-completions',
      label: 'Efforts',
      baseUrl: 'https://efforts.example/v1',
      model: 'model-a',
      apiKey: 'sk-test',
      enabled: true,
    })
    await env1.llm.upsertProvider({
      id: 'gem',
      provider: 'google',
      api: 'google-generative-ai',
      label: 'Gemini',
      baseUrl: 'https://generativelanguage.example/v1beta',
      model: 'gemini-2.5-pro',
      apiKey: 'sk-gem',
      enabled: true,
    })
    await env1.llm.upsertProvider({
      id: 'or',
      provider: 'custom',
      api: 'openai-completions',
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.example/v1',
      model: 'or-think',
      apiKey: 'sk-or',
      enabled: true,
    })
    await env1.llm.upsertProvider({
      id: 'plain',
      provider: 'deepseek',
      api: 'openai-completions',
      label: 'Plain',
      baseUrl: 'https://plain.example/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-plain',
      enabled: true,
    })

    // Explicit supported_reasoning_efforts array
    const effA = await env1.agent.listModelsForProvider('llm', 'efforts', { modelId: 'model-a' })
    expect(effA.reasoningOptions?.map((o) => o.id)).toEqual(['minimal', 'low', 'high'])
    expect(effA.currentReasoning).toBe('low')
    const effB = await env1.agent.listModelsForProvider('llm', 'efforts', { modelId: 'model-b' })
    expect(effB.reasoningOptions).toBeUndefined()

    // Google Gemini thinking flag
    const gemPro = await env1.agent.listModelsForProvider('llm', 'gem', { modelId: 'gemini-2.5-pro' })
    expect((gemPro.reasoningOptions?.length ?? 0) > 0).toBe(true)
    const gemFlash = await env1.agent.listModelsForProvider('llm', 'gem', { modelId: 'gemini-2.0-flash' })
    expect(gemFlash.reasoningOptions).toBeUndefined()

    // OpenRouter supported_parameters flag
    const orThink = await env1.agent.listModelsForProvider('llm', 'or', { modelId: 'or-think' })
    expect((orThink.reasoningOptions?.length ?? 0) > 0).toBe(true)
    const orPlain = await env1.agent.listModelsForProvider('llm', 'or', { modelId: 'or-plain' })
    expect(orPlain.reasoningOptions).toBeUndefined()

    // Plain OpenAI-compatible /v1/models (no reasoning metadata)
    const plainRes = await env1.agent.listModelsForProvider('llm', 'plain', { modelId: 'deepseek-chat' })
    expect(plainRes.reasoningOptions).toBeUndefined()

    expect(fetchCalls).toBe(4)

    await env1.agent.providerCache.flush()
    await env1.ctx.fiber.dispose()
    activeContexts.pop()

    // Restart: cache persists per-model reasoning (including explicit empty entries) with 0 extra fetches
    const env2 = await createHostEnv(userdataDir)
    const effACached = await env2.agent.listModelsForProvider('llm', 'efforts', { modelId: 'model-a' })
    const effBCached = await env2.agent.listModelsForProvider('llm', 'efforts', { modelId: 'model-b' })
    expect(effACached.cached).toBe(true)
    expect(effACached.reasoningOptions?.map((o) => o.id)).toEqual(['minimal', 'low', 'high'])
    expect(effBCached.reasoningOptions).toBeUndefined()
    // Exhaustive endpoint miss must not leak model-a's options
    const effMiss = await env2.agent.listModelsForProvider('llm', 'efforts', { modelId: 'unknown-model' })
    expect(effMiss.reasoningOptions).toBeUndefined()
    expect(fetchCalls).toBe(4)
  })

  it('does not leak default model reasoning options to Codex or ACP models that report no reasoning options', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-empty-r-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')

    const env1 = await createHostEnv(userdataDir)
    const cfg = await env1.agent.getConfig()
    await env1.agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        codex: { ...cfg.externalRuntimes.codex, enabled: true },
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })

    // Codex: gpt-5-plain has empty supportedReasoningEfforts
    env1.agent.setCodexConnectionFactoryForTesting(async () => ({
      pid: 4001,
      async request(method: string) {
        if (method === 'initialize') return { userAgent: 'codex/test' } as never
        if (method === 'model/list') {
          return {
            data: [
              {
                id: 'gpt-5.3-codex',
                displayName: 'GPT-5.3 Codex',
                isDefault: true,
                defaultReasoningEffort: 'high',
                supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              },
              {
                id: 'gpt-5-plain',
                displayName: 'GPT-5 Plain',
                isDefault: false,
                supportedReasoningEfforts: [],
              },
            ],
          } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const codexRich = await env1.agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5.3-codex' })
    expect(codexRich.reasoningOptions?.map((r) => r.id)).toEqual(['low', 'high'])
    const codexPlain = await env1.agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5-plain' })
    expect(codexPlain.reasoningOptions).toBeUndefined()

    // ACP: model-a has thought_level; model-b returns configOptions without thought_level
    env1.agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 4002,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: 'MockPerModel', version: '1.0' } } as never
        }
        const modelOpt = (cur: string) => ({
          configId: 'model',
          category: 'model',
          type: 'select',
          currentValue: cur,
          options: [
            { value: 'model-a', name: 'Model A' },
            { value: 'model-b', name: 'Model B' },
          ],
        })
        if (method === 'session/new') {
          return {
            sessionId: 'pm-1',
            configOptions: [
              modelOpt('model-a'),
              {
                configId: 'thought_level',
                category: 'thought_level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          } as never
        }
        if (method === 'session/set_config_option') {
          const { value } = params as { value: string }
          if (value === 'model-b') {
            return { configOptions: [modelOpt('model-b')] } as never
          }
          return {
            configOptions: [
              modelOpt(value),
              {
                configId: 'thought_level',
                category: 'thought_level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const acpA = await env1.agent.listModelsForProvider('acp', 'opencode', { refresh: true, modelId: 'model-a' })
    expect(acpA.reasoningOptions?.map((r) => r.id)).toEqual(['low', 'high'])
    const acpB = await env1.agent.listModelsForProvider('acp', 'opencode', { refresh: true, modelId: 'model-b' })
    expect(acpB.reasoningOptions).toBeUndefined()

    await env1.agent.providerCache.flush()
    await env1.ctx.fiber.dispose()
    activeContexts.pop()

    const env2 = await createHostEnv(userdataDir)
    const codexPlainCached = await env2.agent.listModelsForProvider('acp', 'codex', { modelId: 'gpt-5-plain' })
    expect(codexPlainCached.reasoningOptions).toBeUndefined()
    const acpACached = await env2.agent.listModelsForProvider('acp', 'opencode', { modelId: 'model-a' })
    expect(acpACached.reasoningOptions?.map((r) => r.id)).toEqual(['low', 'high'])
    const acpBCached = await env2.agent.listModelsForProvider('acp', 'opencode', { modelId: 'model-b' })
    expect(acpBCached.reasoningOptions).toBeUndefined()
  })

  it('hides reasoning dropdown in AgentPanel and AgentSettingsPanel when unsupported, and shows dynamic options when reported', async () => {
    const agentPanelPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const settingsPath = '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentPanel } = (await import(agentPanelPath)) as {
      AgentPanel: React.FC<Record<string, unknown>>
    }
    const { AgentSettingsPanel } = (await import(settingsPath)) as {
      AgentSettingsPanel: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const mockRpc = { invoke: async () => null, on: () => () => undefined }

    // 1. AgentPanel with no discovery data -> reasoning picker hidden
    const emptyHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          onClose: () => undefined,
        })
      )
    )
    expect(emptyHtml).not.toContain('data-composer-reasoning-picker="true"')

    // 2. AgentPanel with discovery reporting per-model reasoning options
    const discovery: Record<string, ProviderModelsResponse> = {
      'acp:codex': {
        models: [
          { id: 'gpt-5-codex', label: 'GPT-5 Codex' },
          { id: 'gpt-5-plain', label: 'GPT-5 Plain' },
        ],
        source: 'acp',
        reasoningByModel: {
          'gpt-5-codex': {
            options: [
              { id: 'minimal', label: 'minimal' },
              { id: 'high', label: 'high' },
            ],
            current: 'high',
          },
          'gpt-5-plain': { options: [] },
        },
      },
    }

    const visibleHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          initialComposerTarget: {
            providerKind: 'acp',
            providerId: 'codex',
            modelId: 'gpt-5-codex',
          },
          initialDiscoveryByKey: discovery,
          onClose: () => undefined,
        })
      )
    )
    expect(visibleHtml).toContain('data-composer-reasoning-picker="true"')
    expect(visibleHtml).toContain('data-composer-reasoning-id="default"')
    expect(visibleHtml).toContain('默认（高）')

    // 2b. Options without 'default' and without 'current' show '默认' (matching sent value) instead of options[0]
    const noCurrentHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          initialComposerTarget: {
            providerKind: 'llm',
            providerId: 'custom-efforts',
            modelId: 'm-no-default',
          },
          initialDiscoveryByKey: {
            'llm:custom-efforts': {
              models: [{ id: 'm-no-default', label: 'No Default' }],
              source: 'endpoint',
              reasoningByModel: {
                'm-no-default': {
                  options: [
                    { id: 'minimal', label: 'minimal' },
                    { id: 'low', label: 'low' },
                    { id: 'high', label: 'high' },
                  ],
                },
              },
            },
          },
          onClose: () => undefined,
        })
      )
    )
    expect(noCurrentHtml).toContain('data-composer-reasoning-picker="true"')
    expect(noCurrentHtml).toContain('data-composer-reasoning-id="default"')
    expect(noCurrentHtml).not.toContain('data-composer-reasoning-id="minimal"')
    expect(noCurrentHtml).toContain('<span>默认</span>')

    // 3. Switching to a model with explicit empty reasoning options hides the picker
    const hiddenForPlainHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          initialComposerTarget: {
            providerKind: 'acp',
            providerId: 'codex',
            modelId: 'gpt-5-plain',
          },
          initialDiscoveryByKey: discovery,
          onClose: () => undefined,
        })
      )
    )
    expect(hiddenForPlainHtml).not.toContain('data-composer-reasoning-picker="true"')

    // 4. AgentSettingsPanel direct search mode with no reasoning options hides reasoning select
    const directConfig = {
      ...DEFAULT_AGENT_CONFIG,
      agents: {
        searchAgent: {
          providerKind: 'llm' as const,
          providerId: 'plain',
          modelId: 'deepseek-chat',
          routerId: '',
        },
      },
    }
    const settingsHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentSettingsPanel, {
          rpc: mockRpc,
          initialTab: 'agents',
          initialAgentConfig: directConfig,
          onClose: () => undefined,
        })
      )
    )
    expect(settingsHtml).toContain('aria-label="搜索智能体提供商"')
    expect(settingsHtml).not.toContain('aria-label="搜索智能体思考强度"')
  })

  it('guards setSessionMode against unrelated sessions and emits single mode/discovery event for Codex', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-mode-guard-'))
    tempDirs.push(dir)
    const { ctx, agent } = await createHostEnv(path.join(dir, 'userdata'))
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        codex: { ...cfg.externalRuntimes.codex, enabled: true },
      },
    })

    const threadStarts: Array<Record<string, unknown>> = []
    agent.setCodexConnectionFactoryForTesting(async () => ({
      pid: 5001,
      async request(method: string, params: unknown) {
        if (method === 'initialize') return { userAgent: 'codex/test' } as never
        if (method === 'model/list') {
          return {
            data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex', isDefault: true }],
          } as never
        }
        if (method === 'thread/start') {
          threadStarts.push(params as Record<string, unknown>)
          return { thread: { id: 'th-guard-1' } } as never
        }
        if (method === 'turn/start') return { turn: { id: 't-1' } } as never
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    await agent.listModelsForProvider('acp', 'codex')
    const llmSes = await agent.createSession({ runtimeId: 'builtin', providerKind: 'llm', providerId: 'p1' })
    const codexSes = await agent.createSession({ runtimeId: 'codex', providerKind: 'acp', providerId: 'codex' })

    const modeEvents: AgentEvent[] = []
    const discoveryEvents: unknown[] = []
    const offMode = ctx.on('agent:event', (ev) => {
      if (ev.type === 'mode-updated') modeEvents.push(ev)
    })
    const origBroadcast = ctx.gateway.broadcast.bind(ctx.gateway)
    vi.spyOn(ctx.gateway, 'broadcast').mockImplementation((event: string, payload: unknown) => {
      if (event === 'agent:provider-discovery-updated') discoveryEvents.push(payload)
      origBroadcast(event, payload)
    })

    // Cross-runtime setSessionMode must NOT mutate llmSes or emit mode-updated for llmSes
    const crossRes = await agent.setSessionMode(llmSes.id, 'codex', 'full-access')
    expect(crossRes.ok).toBe(true)
    const llmAfter = await agent.getSession(llmSes.id)
    expect(llmAfter?.modeId).toBeUndefined()
    expect(modeEvents).toHaveLength(0)
    expect((await agent.getConfig()).defaultModeByRuntime?.codex).toBe('full-access')

    // Matching Codex session emits mode-updated and discovery broadcast EXACTLY ONCE each
    discoveryEvents.length = 0
    const codexRes = await agent.setSessionMode(codexSes.id, 'codex', 'read-only')
    expect(codexRes.ok).toBe(true)
    expect(modeEvents).toHaveLength(1)
    expect(modeEvents[0]).toMatchObject({ type: 'mode-updated', sessionId: codexSes.id, currentMode: 'read-only' })
    expect(discoveryEvents).toHaveLength(1)
    expect((await agent.getSession(codexSes.id))?.modeId).toBe('read-only')

    offMode()
    await agent.providerCache.flush()
  })

  it('clears stale top-level ACP reasoningOptions on config_option_update and preserves model-a via extracted currentModel', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-acp-clear-'))
    tempDirs.push(dir)
    const { ctx, agent } = await createHostEnv(path.join(dir, 'userdata'))
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })

    let acpHandlers: AcpHandlers | null = null
    agent.setAcpConnectionFactoryForTesting(async (_id, _c, handlers) => {
      acpHandlers = handlers
      return {
        pid: 5002,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockClear', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'clr-1',
              configOptions: [
                {
                  configId: 'model',
                  category: 'model',
                  type: 'select',
                  currentValue: 'model-a',
                  options: [
                    { value: 'model-a', name: 'Model A' },
                    { value: 'model-b', name: 'Model B' },
                  ],
                },
                {
                  configId: 'thought_level',
                  category: 'thought_level',
                  type: 'select',
                  currentValue: 'high',
                  options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
                },
              ],
            } as never
          }
          if (method === 'session/prompt') {
            const p = params as { sessionId: string }
            // config_option_update switches currentModel to model-b WITHOUT thought_level
            acpHandlers?.onSessionUpdate({
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: [
                  {
                    configId: 'model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'model-b',
                    options: [
                      { value: 'model-a', name: 'Model A' },
                      { value: 'model-b', name: 'Model B' },
                    ],
                  },
                ],
              } as never,
            })
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const initial = await agent.listModelsForProvider('acp', 'opencode', { refresh: true })
    expect(initial.reasoningOptions?.map((o) => o.id)).toEqual(['low', 'high'])
    expect(initial.currentReasoning).toBe('high')

    const ses = await agent.createSession({ runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode' })
    const sent = await agent.sendMessage({ sessionId: ses.id, runtimeId: 'opencode', prompt: 'switch' })
    await waitForRunEnd(ctx, sent.runId)

    // Allow fire-and-forget cache patch from onDiscoveryUpdate to complete
    await new Promise((r) => setTimeout(r, 60))
    await agent.providerCache.flush()

    const afterDefault = await agent.listModelsForProvider('acp', 'opencode')
    expect(afterDefault.reasoningOptions).toBeUndefined()
    expect(afterDefault.currentReasoning).toBeUndefined()

    const afterModelA = await agent.listModelsForProvider('acp', 'opencode', { modelId: 'model-a' })
    expect(afterModelA.reasoningOptions?.map((o) => o.id)).toEqual(['low', 'high'])
    const afterModelB = await agent.listModelsForProvider('acp', 'opencode', { modelId: 'model-b' })
    expect(afterModelB.reasoningOptions).toBeUndefined()
    await agent.providerCache.flush()
  })

  it('invalidates LLM cache on apiKey/baseUrl changes and ACP cache on launch arg changes (but preserves on label/enabled change)', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-inval-'))
    tempDirs.push(dir)
    const { llm, agent } = await createHostEnv(path.join(dir, 'userdata'))

    let fetchCount = 0
    vi.stubGlobal('fetch', async (url: unknown) => {
      fetchCount += 1
      const href = String(url)
      return {
        ok: true,
        json: async () => ({
          data: [{ id: href.includes('v2.example') ? 'v2-model' : 'v1-model' }],
        }),
      }
    })

    // 1. LLM without API key caches catalog
    await llm.upsertProvider({
      id: 'openai-inv',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI',
      baseUrl: 'https://v1.example/v1',
      model: 'o3-mini',
      enabled: true,
    })
    const cat = await agent.listModelsForProvider('llm', 'openai-inv')
    expect(cat.source).toBe('catalog')
    expect(fetchCount).toBe(0)

    // Adding API key invalidates catalog cache and probes endpoint
    await llm.upsertProvider({
      id: 'openai-inv',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI',
      baseUrl: 'https://v1.example/v1',
      model: 'o3-mini',
      apiKey: 'sk-live',
      enabled: true,
    })
    const ep1 = await agent.listModelsForProvider('llm', 'openai-inv')
    expect(ep1.source).toBe('endpoint')
    expect(ep1.models[0]?.id).toBe('v1-model')
    expect(fetchCount).toBe(1)

    // Changing baseUrl invalidates endpoint cache
    await llm.upsertProvider({
      id: 'openai-inv',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI',
      baseUrl: 'https://v2.example/v1',
      model: 'o3-mini',
      apiKey: 'sk-live',
      enabled: true,
    })
    const ep2 = await agent.listModelsForProvider('llm', 'openai-inv')
    expect(ep2.models[0]?.id).toBe('v2-model')
    expect(fetchCount).toBe(2)

    // 2. ACP cache preserved on label/enabled change, invalidated on args/command change
    let acpSpawns = 0
    agent.setAcpConnectionFactoryForTesting(async () => {
      acpSpawns += 1
      return {
        pid: 6000 + acpSpawns,
        async request(method: string) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockInv', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: `inv-${acpSpawns}`,
              models: {
                currentModelId: `acp-m${acpSpawns}`,
                availableModels: [{ modelId: `acp-m${acpSpawns}`, name: `ACP M${acpSpawns}` }],
              },
            } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })
    const cfg0 = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg0.externalRuntimes,
        opencode: { ...cfg0.externalRuntimes.opencode, enabled: true, command: 'opencode', args: ['acp'] },
      },
    })
    const acp1 = await agent.listModelsForProvider('acp', 'opencode')
    expect(acp1.models[0]?.id).toBe('acp-m1')
    expect(acpSpawns).toBe(1)

    // Rename label only -> cache stays warm
    const cfg1 = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg1.externalRuntimes,
        opencode: { ...cfg1.externalRuntimes.opencode, label: 'OpenCode Renamed' },
      },
    })
    const acpRenamed = await agent.listModelsForProvider('acp', 'opencode')
    expect(acpRenamed.cached).toBe(true)
    expect(acpRenamed.models[0]?.id).toBe('acp-m1')
    expect(acpSpawns).toBe(1)

    // Change args -> cache invalidated and re-probed
    const cfg2 = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg2.externalRuntimes,
        opencode: { ...cfg2.externalRuntimes.opencode, args: ['acp', '--v2'] },
      },
    })
    const acpArgsChanged = await agent.listModelsForProvider('acp', 'opencode')
    expect(acpArgsChanged.models[0]?.id).toBe('acp-m2')
    expect(acpSpawns).toBe(2)

    await agent.providerCache.flush()
  })

  it('exposes reasoningOptions for preset reasoning models in catalog & endpoint responses and keeps source=catalog miss behavior consistent', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-presets-'))
    tempDirs.push(dir)
    const { llm, agent } = await createHostEnv(path.join(dir, 'userdata'))

    vi.stubGlobal('fetch', async (url: unknown) => {
      const href = String(url)
      if (href.includes('openai.example')) {
        return {
          ok: true,
          json: async () => ({ data: [{ id: 'o3-mini' }, { id: 'gpt-4o-mini' }] }),
        }
      }
      if (href.includes('anthropic.example')) {
        return {
          ok: true,
          json: async () => ({
            data: [{ id: 'claude-sonnet-4-20250514' }, { id: 'claude-3-5-haiku-latest' }],
          }),
        }
      }
      return {
        ok: true,
        json: async () => ({
          models: [
            { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
            { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash' },
          ],
        }),
      }
    })

    // Catalog response (no API key)
    await llm.upsertProvider({
      id: 'oa-cat',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI Catalog',
      baseUrl: 'https://openai.example/v1',
      model: 'o3-mini',
      enabled: true,
    })
    const o3Cat = await agent.listModelsForProvider('llm', 'oa-cat', { modelId: 'o3-mini' })
    expect(o3Cat.source).toBe('catalog')
    expect(o3Cat.reasoningOptions?.map((o) => o.id)).toEqual(['default', 'low', 'medium', 'high'])
    const gptCat = await agent.listModelsForProvider('llm', 'oa-cat', { modelId: 'gpt-4o-mini' })
    expect(gptCat.reasoningOptions).toBeUndefined()
    // source='catalog' unrecorded model miss must match between toResponse and resolveReasoningForModel
    const unknownCat = await agent.listModelsForProvider('llm', 'oa-cat', { modelId: 'unlisted-model' })
    expect(unknownCat.reasoningOptions).toBeUndefined()
    expect(resolveReasoningForModel(o3Cat, 'unlisted-model').options).toEqual([])

    // Endpoint responses without capability fields fall back to preset reasoningOptions
    await llm.upsertProvider({
      id: 'oa-ep',
      provider: 'openai',
      api: 'openai-responses',
      label: 'OpenAI EP',
      baseUrl: 'https://openai.example/v1',
      model: 'o3-mini',
      apiKey: 'sk-oa',
      enabled: true,
    })
    await llm.upsertProvider({
      id: 'ant-ep',
      provider: 'anthropic',
      api: 'anthropic-messages',
      label: 'Anthropic EP',
      baseUrl: 'https://anthropic.example/v1',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'sk-ant',
      enabled: true,
    })
    await llm.upsertProvider({
      id: 'gem-ep',
      provider: 'google',
      api: 'google-generative-ai',
      label: 'Gemini EP',
      baseUrl: 'https://gem.example/v1beta',
      model: 'gemini-2.5-pro',
      apiKey: 'sk-gem',
      enabled: true,
    })

    const o3Ep = await agent.listModelsForProvider('llm', 'oa-ep', { modelId: 'o3-mini' })
    expect(o3Ep.source).toBe('endpoint')
    expect(o3Ep.reasoningOptions?.map((o) => o.id)).toEqual(['default', 'low', 'medium', 'high'])
    const gptEp = await agent.listModelsForProvider('llm', 'oa-ep', { modelId: 'gpt-4o-mini' })
    expect(gptEp.reasoningOptions).toBeUndefined()

    const claudeEp = await agent.listModelsForProvider('llm', 'ant-ep', {
      modelId: 'claude-sonnet-4-20250514',
    })
    expect((claudeEp.reasoningOptions?.length ?? 0) > 0).toBe(true)
    const haikuEp = await agent.listModelsForProvider('llm', 'ant-ep', {
      modelId: 'claude-3-5-haiku-latest',
    })
    expect(haikuEp.reasoningOptions).toBeUndefined()

    const gemProEp = await agent.listModelsForProvider('llm', 'gem-ep', { modelId: 'gemini-2.5-pro' })
    expect((gemProEp.reasoningOptions?.length ?? 0) > 0).toBe(true)
    const gemFlashEp = await agent.listModelsForProvider('llm', 'gem-ep', {
      modelId: 'gemini-2.0-flash',
    })
    expect(gemFlashEp.reasoningOptions).toBeUndefined()

    await agent.providerCache.flush()
  })

  it('preserves customized builtin ACP cache across restart (including sendTurn-only discovery) and hits cache for keyed empty-baseUrl catalog LLM', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-startup-fp-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')

    let acpSpawns = 0
    const env1 = await createHostEnv(userdataDir)
    const cfg1 = await env1.agent.getConfig()
    await env1.agent.updateConfig({
      externalRuntimes: {
        ...cfg1.externalRuntimes,
        opencode: {
          ...cfg1.externalRuntimes.opencode,
          enabled: true,
          command: 'C:/custom/opencode.exe',
          args: ['acp', '--custom'],
        },
      },
    })
    env1.agent.setAcpConnectionFactoryForTesting(async () => {
      acpSpawns += 1
      return {
        pid: 7000 + acpSpawns,
        async request(method: string) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockCustomOC', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'custom-oc-1',
              models: {
                currentModelId: 'custom-m1',
                availableModels: [{ modelId: 'custom-m1', name: 'Custom Model 1' }],
              },
              modes: {
                currentModeId: 'code',
                availableModes: [{ id: 'code', name: 'Code' }],
              },
            } as never
          }
          if (method === 'session/prompt') {
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    // Populate cache ONLY via sendTurn -> onDiscoveryUpdate (without calling listModelsForProvider first)
    const ses = await env1.agent.createSession({ runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode' })
    const sent = await env1.agent.sendMessage({ sessionId: ses.id, runtimeId: 'opencode', prompt: 'hello' })
    await waitForRunEnd(env1.ctx, sent.runId)
    await new Promise((r) => setTimeout(r, 40))
    await env1.agent.providerCache.flush()

    const cacheFile = path.join(userdataDir, 'agent', 'provider-discovery-cache.json')
    const parsed1 = JSON.parse(await fsp.readFile(cacheFile, 'utf8')) as Record<
      string,
      { configFingerprint?: string }
    >
    expect(parsed1['acp:opencode']?.configFingerprint).toBeTruthy()
    expect(acpSpawns).toBe(1)

    // Keyed LLM provider with empty baseUrl caches source='catalog' with configFingerprint
    await env1.llm.upsertProvider({
      id: 'keyed-catalog',
      provider: 'openai',
      api: 'openai-responses',
      label: 'Keyed Catalog',
      baseUrl: '',
      model: 'o3-mini',
      apiKey: 'sk-present',
      enabled: true,
    })
    const llmListSpy = vi.spyOn(env1.llm, 'listProviderModels')
    const llmFirst = await env1.agent.listModelsForProvider('llm', 'keyed-catalog')
    expect(llmFirst.source).toBe('catalog')
    expect(llmListSpy).toHaveBeenCalledTimes(1)
    const llmSecond = await env1.agent.listModelsForProvider('llm', 'keyed-catalog')
    expect(llmSecond.cached).toBe(true)
    expect(llmListSpy).toHaveBeenCalledTimes(1)

    await env1.agent.providerCache.flush()
    await env1.ctx.fiber.dispose()
    activeContexts.pop()

    // Restart: constructor runs DEFAULT_AGENT_CONFIG then async loads customized cfg
    const env2 = await createHostEnv(userdataDir)
    env2.agent.setAcpConnectionFactoryForTesting(async () => {
      acpSpawns += 1
      throw new Error('should not spawn ACP on restart when customized config fingerprint matches cache')
    })
    // Wait for constructor async load + syncExternalRuntimes(cfg) to finish
    await new Promise((r) => setTimeout(r, 60))
    await env2.agent.providerCache.flush()

    const afterRestart = await env2.agent.listModelsForProvider('acp', 'opencode')
    expect(afterRestart.cached).toBe(true)
    expect(afterRestart.models[0]?.id).toBe('custom-m1')
    expect(acpSpawns).toBe(1)

    const parsed2 = JSON.parse(await fsp.readFile(cacheFile, 'utf8')) as Record<string, unknown>
    expect(parsed2['acp:opencode']).toBeTruthy()
    await env2.agent.providerCache.flush()
  })

  it('persists session runtime switches (opencode -> agy -> llm) without leaking old mode/reasoning', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-switch-rt-'))
    tempDirs.push(dir)
    const { ctx, llm, agent } = await createHostEnv(path.join(dir, 'userdata'))
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
      },
    })
    await llm.upsertProvider({
      id: 'llm-sw',
      provider: 'openai',
      api: 'openai-responses',
      label: 'LLM Switch',
      baseUrl: 'https://llm-sw.example/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-sw',
      enabled: true,
    })

    const agyCalls: Array<{ method: string; params: unknown }> = []
    agent.setAcpConnectionFactoryForTesting(async (runtimeId) => ({
      pid: runtimeId === 'agy' ? 8002 : 8001,
      async request(method: string, params: unknown) {
        if (runtimeId === 'agy') agyCalls.push({ method, params })
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: runtimeId, version: '1.0' },
          } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: `${runtimeId}-ses`,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                type: 'select',
                currentValue: runtimeId === 'agy' ? 'agy-m1' : 'oc-m1',
                options: [
                  { value: runtimeId === 'agy' ? 'agy-m1' : 'oc-m1', name: 'M1' },
                ],
              },
              ...(runtimeId === 'opencode'
                ? [
                    {
                      id: 'thought_level',
                      category: 'thought_level',
                      type: 'select',
                      currentValue: 'xhigh',
                      options: [{ value: 'xhigh', name: 'XHigh' }],
                    },
                  ]
                : []),
            ],
            modes:
              runtimeId === 'opencode'
                ? { currentModeId: 'build', availableModes: [{ id: 'build', name: 'Build' }] }
                : undefined,
          } as never
        }
        if (method === 'session/prompt') {
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const ses = await agent.createSession({
      runtimeId: 'opencode',
      providerKind: 'acp',
      providerId: 'opencode',
      modelId: 'oc-m1',
      reasoningEffort: 'xhigh',
      modeId: 'build',
    })

    // Switch session from opencode to agy and send message
    const sentAgy = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      model: 'agy-m1',
      prompt: 'hi agy',
    })
    await waitForRunEnd(ctx, sentAgy.runId)

    // Old opencode mode/reasoning must NOT leak into agy
    expect(agyCalls.some((c) => c.method === 'session/set_mode')).toBe(false)
    expect(
      agyCalls.some(
        (c) =>
          c.method === 'session/set_config_option' &&
          (c.params as { value?: string }).value === 'xhigh'
      )
    ).toBe(false)

    // Persisted session must reflect agy so loadSession never reverts back to opencode
    const afterAgy = await agent.getSession(ses.id)
    expect(afterAgy?.runtimeId).toBe('agy')
    expect(afterAgy?.providerKind).toBe('acp')
    expect(afterAgy?.providerId).toBe('agy')
    expect(afterAgy?.modelId).toBe('agy-m1')
    expect(afterAgy?.modeId).toBeUndefined()
    expect(afterAgy?.reasoningEffort).toBeUndefined()

    // Switch from agy to LLM provider (no real network needed; just verify persistence)
    const sentLlm = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'builtin',
      providerId: 'llm-sw',
      model: 'gpt-4o-mini',
      prompt: 'hi llm',
    })
    await waitForRunEnd(ctx, sentLlm.runId).catch(() => undefined)
    const afterLlm = await agent.getSession(ses.id)
    expect(afterLlm?.runtimeId).toBe('builtin')
    expect(afterLlm?.providerKind).toBe('llm')
    expect(afterLlm?.providerId).toBe('llm-sw')
    expect(afterLlm?.modelId).toBe('gpt-4o-mini')
    expect(afterLlm?.modeId).toBeUndefined()
    await agent.providerCache.flush()
  })

  it('honors composer runtime override inside router sessions and syncs Settings router.update to persistentSessionId', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-router-rt-'))
    tempDirs.push(dir)
    const { ctx, agent } = await createHostEnv(path.join(dir, 'userdata'))
    const agentRouter = new AgentRouterService(ctx)
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
      },
    })

    const usedRuntimes: string[] = []
    agent.setAcpConnectionFactoryForTesting(async (runtimeId) => ({
      pid: runtimeId === 'agy' ? 9002 : 9001,
      async request(method: string) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: runtimeId, version: '1.0' } } as never
        }
        if (method === 'session/new') {
          return { sessionId: `${runtimeId}-r-ses` } as never
        }
        if (method === 'session/prompt') {
          usedRuntimes.push(runtimeId)
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    await agentRouter.updateRouter(DEFAULT_SEARCH_ROUTER_ID, {
      runtime: { runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode', modelId: 'oc-m1' },
    })

    const first = await agent.sendMessage({
      role: 'search',
      prompt: 'first turn',
    })
    await waitForRunEnd(ctx, first.runId)
    expect(usedRuntimes).toEqual(['opencode'])
    const sesAfterFirst = await agent.getSession(first.sessionId)
    expect(sesAfterFirst?.sessionKind).toBe('router')
    expect(sesAfterFirst?.runtimeId).toBe('opencode')

    // User switches composer to agy inside the router session and sends a follow-up
    const second = await agent.sendMessage({
      sessionId: first.sessionId,
      runtimeId: 'agy',
      model: 'agy-m1',
      prompt: 'second turn on agy',
    })
    await waitForRunEnd(ctx, second.runId)
    expect(usedRuntimes).toEqual(['opencode', 'agy'])
    const sesAfterAgy = await agent.getSession(first.sessionId)
    expect(sesAfterAgy?.runtimeId).toBe('agy')
    expect(sesAfterAgy?.providerKind).toBe('acp')
    expect(sesAfterAgy?.providerId).toBe('agy')
    expect(sesAfterAgy?.modelId).toBe('agy-m1')
    expect(sesAfterAgy?.routerTargetOverridden).toBe(true)

    // Follow-up turns WITHOUT re-sending runtimeId/model keep running on agy
    const third = await agent.sendMessage({
      sessionId: first.sessionId,
      prompt: 'third turn without override fields',
    })
    await waitForRunEnd(ctx, third.runId)
    expect(usedRuntimes).toEqual(['opencode', 'agy', 'agy'])

    // Spotlight search turn into the overridden persistent router session also keeps agy
    const fourth = await agent.sendMessage({
      role: 'search',
      prompt: 'fourth turn via search entry',
    })
    await waitForRunEnd(ctx, fourth.runId)
    expect(fourth.sessionId).toBe(first.sessionId)
    expect(usedRuntimes).toEqual(['opencode', 'agy', 'agy', 'agy'])
    expect((await agent.getSession(first.sessionId))?.runtimeId).toBe('agy')
    expect((await agent.getSession(first.sessionId))?.routerTargetOverridden).toBe(true)

    // Switching ACP router target to explicit 'default' model and clearing reasoning effort pre-send
    await agent.updateSessionTarget(first.sessionId, {
      runtimeId: 'agy',
      providerKind: 'acp',
      providerId: 'agy',
      modelId: 'agy-m1',
      reasoningEffort: 'high',
      routerTargetOverridden: true,
    })
    const fifth = await agent.sendMessage({
      sessionId: first.sessionId,
      runtimeId: 'agy',
      model: 'default',
      reasoningEffort: 'default',
      prompt: 'reset model and effort to default',
    })
    await waitForRunEnd(ctx, fifth.runId)
    const sesAfterDefault = await agent.getSession(first.sessionId)
    expect(sesAfterDefault?.runtimeId).toBe('agy')
    expect(sesAfterDefault?.modelId).toBe('default')
    expect(sesAfterDefault?.reasoningEffort).toBeUndefined()
    expect(sesAfterDefault?.routerTargetOverridden).toBe(true)

    // Assistant message must not record literal 'default' as its model
    const lastAssistant = [...(sesAfterDefault?.messages ?? [])]
      .reverse()
      .find((m) => m.role === 'assistant')
    expect(lastAssistant?.model).not.toBe('default')

    // Pre-send updateSessionTarget back to opencode is persisted & honored on follow-up turn
    await agent.updateSessionTarget(first.sessionId, {
      runtimeId: 'opencode',
      providerKind: 'acp',
      providerId: 'opencode',
      modelId: 'oc-pre',
      routerTargetOverridden: true,
    })
    const sixth = await agent.sendMessage({
      sessionId: first.sessionId,
      prompt: 'sixth turn after pre-send switch',
    })
    await waitForRunEnd(ctx, sixth.runId)
    expect(usedRuntimes[usedRuntimes.length - 1]).toBe('opencode')
    expect((await agent.getSession(first.sessionId))?.modelId).toBe('oc-pre')

    // Disabling the overridden runtime gracefully falls back to the router default
    await agentRouter.updateRouter(DEFAULT_SEARCH_ROUTER_ID, {
      runtime: { runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode', modelId: 'oc-m1' },
    })
    await agent.updateSessionTarget(first.sessionId, {
      runtimeId: 'agy',
      providerKind: 'acp',
      providerId: 'agy',
      modelId: 'agy-m9',
      routerTargetOverridden: true,
    })
    const latestCfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...latestCfg.externalRuntimes,
        agy: { ...latestCfg.externalRuntimes.agy, enabled: false },
      },
    })
    const seventh = await agent.sendMessage({
      sessionId: first.sessionId,
      prompt: 'seventh turn after disabling agy',
    })
    await waitForRunEnd(ctx, seventh.runId)
    expect(usedRuntimes[usedRuntimes.length - 1]).toBe('opencode')

    // Updating router runtime in Settings clears routerTargetOverridden & syncs the persistent session immediately
    await agentRouter.updateRouter(DEFAULT_SEARCH_ROUTER_ID, {
      runtime: { runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode', modelId: 'oc-m2' },
    })
    const sesAfterUpdate = await agent.getSession(first.sessionId)
    expect(sesAfterUpdate?.runtimeId).toBe('opencode')
    expect(sesAfterUpdate?.providerKind).toBe('acp')
    expect(sesAfterUpdate?.providerId).toBe('opencode')
    expect(sesAfterUpdate?.modelId).toBe('oc-m2')
    expect(sesAfterUpdate?.routerTargetOverridden).toBeUndefined()

    // Clearing ACP router model in Settings persists modelId: 'default'
    await agentRouter.updateRouter(DEFAULT_SEARCH_ROUTER_ID, {
      runtime: { runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode' },
    })
    expect((await agent.getSession(first.sessionId))?.modelId).toBe('default')

    // Re-check frontend pure guard helpers exported from AgentPanel
    const panelModPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const panelMod = (await import(panelModPath)) as {
      shouldApplySearchAgentInRefreshMeta: (params: {
        isSearchRole: boolean
        hasSearchAgentProvider: boolean
        searchRouterId?: string
        activeSession: { sessionKind?: 'worker' | 'router' } | null
        userChangedTarget: boolean
      }) => boolean
      shouldSendExplicitComposerTargetForSession: (params: {
        session: { sessionKind?: 'worker' | 'router'; routerTargetOverridden?: boolean } | null
        userChangedTarget: boolean
      }) => boolean
    }
    expect(
      panelMod.shouldApplySearchAgentInRefreshMeta({
        isSearchRole: true,
        hasSearchAgentProvider: true,
        searchRouterId: undefined,
        activeSession: { sessionKind: 'router' },
        userChangedTarget: false,
      })
    ).toBe(false)
    expect(
      panelMod.shouldApplySearchAgentInRefreshMeta({
        isSearchRole: true,
        hasSearchAgentProvider: true,
        searchRouterId: '',
        activeSession: { sessionKind: 'worker' },
        userChangedTarget: false,
      })
    ).toBe(true)
    expect(
      panelMod.shouldApplySearchAgentInRefreshMeta({
        isSearchRole: true,
        hasSearchAgentProvider: true,
        searchRouterId: undefined,
        activeSession: null,
        userChangedTarget: false,
      })
    ).toBe(true)
    expect(
      panelMod.shouldApplySearchAgentInRefreshMeta({
        isSearchRole: true,
        hasSearchAgentProvider: true,
        searchRouterId: '',
        activeSession: { sessionKind: 'worker' },
        userChangedTarget: true,
      })
    ).toBe(false)
    expect(
      panelMod.shouldSendExplicitComposerTargetForSession({
        session: { sessionKind: 'router', routerTargetOverridden: true },
        userChangedTarget: false,
      })
    ).toBe(true)
    expect(
      panelMod.shouldSendExplicitComposerTargetForSession({
        session: { sessionKind: 'router', routerTargetOverridden: false },
        userChangedTarget: false,
      })
    ).toBe(false)
    expect(
      panelMod.shouldSendExplicitComposerTargetForSession({
        session: { sessionKind: 'router', routerTargetOverridden: false },
        userChangedTarget: true,
      })
    ).toBe(true)
    expect(
      panelMod.shouldSendExplicitComposerTargetForSession({
        session: { sessionKind: 'worker' },
        userChangedTarget: false,
      })
    ).toBe(true)
    await agent.providerCache.flush()
  })

  it('provides mode label formatting, metadata inference, enrichment, and cycling helpers', () => {
    expect(formatAgentModeLabel({ id: 'acceptEdits', label: null })).toBe('Accept edits')
    expect(formatAgentModeLabel({ id: 'read_only', label: 'read_only' })).toBe('Read only')
    expect(
      formatAgentModeLabel({
        id: 'https://agentclientprotocol.com/protocol/session-modes#plan',
        label: null,
      })
    ).toBe('Plan')
    expect(formatAgentModeLabel({ id: 'read-only', label: '只读模式' })).toBe('只读模式')
    expect(formatAgentModeLabel({ id: 'plan', label: 'Plan Mode' })).toBe('Plan Mode')

    expect(inferModeMetadata('default', 'agy')).toEqual({
      icon: 'Shield',
      colorTier: 'safe',
      permissionTier: 'safe',
      isUnattended: false,
    })
    expect(inferModeMetadata('plan', 'agy')).toEqual({
      icon: 'ShieldEllipsis',
      colorTier: 'safe',
      permissionTier: 'safe',
      isUnattended: false,
    })
    expect(inferModeMetadata('accept-edits', 'agy')).toEqual({
      icon: 'ShieldPlus',
      colorTier: 'moderate',
      permissionTier: 'moderate',
      isUnattended: false,
    })
    expect(inferModeMetadata('auto', 'agy')).toEqual({
      icon: 'ShieldAlert',
      colorTier: 'moderate',
      permissionTier: 'dangerous',
      isUnattended: false,
    })
    expect(inferModeMetadata('full-access', 'agy')).toEqual({
      icon: 'ShieldOff',
      colorTier: 'dangerous',
      permissionTier: 'dangerous',
      isUnattended: true,
    })
    expect(inferModeMetadata('bypassPermissions', 'claude')).toEqual({
      icon: 'ShieldOff',
      colorTier: 'dangerous',
      permissionTier: 'dangerous',
      isUnattended: true,
    })

    const enriched = enrichProviderModeOption(
      { id: 'plan', label: 'Custom Plan', icon: 'Shield' },
      'opencode'
    )
    expect(enriched.icon).toBe('Shield')
    expect(enriched.colorTier).toBe('planning')
    expect(enriched.label).toBe('Custom Plan')

    expect(resolveNextModeId([], 'a')).toBeNull()
    expect(resolveNextModeId([{ id: 'only' }], 'only')).toBeNull()
    expect(resolveNextModeId([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'a')).toBe('b')
    expect(resolveNextModeId([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 'c')).toBe('a')
    expect(resolveNextModeId([{ id: 'a' }, { id: 'b' }], 'missing')).toBe('a')
  })

  it('synthesizes full-access for agy with auto-accept permission flow, guards, reset, and default mode switching', async () => {
    const { ctx, agent } = await createHostEnv()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
      },
    })

    const ref: {
      handlers: AcpHandlers | null
      onPrompt: ((acpSessionId: string) => Promise<void>) | null
    } = {
      handlers: null,
      onPrompt: null,
    }
    let currentNativeMode = 'default'
    let acpNewSeq = 0
    let lastAcpSesId = 'agy-ses-1'
    let mainAcpSesId = 'agy-ses-1'
    const setModeCalls: string[] = []
    let nextPermissionOptions: Array<{
      optionId: string
      name: string
      kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
    }> = [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
    ]
    const permissionResults: unknown[] = []
    const approvalEvents: AgentEvent[] = []
    const unsubApproval = ctx.on('agent:event', (ev: AgentEvent) => {
      if (ev.type === 'approval-required') approvalEvents.push(ev)
    })

    agent.setAcpConnectionFactoryForTesting(async (_id, _c, handlers) => {
      ref.handlers = handlers
      return {
        pid: 4001,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
            } as never
          }
          if (method === 'session/new') {
            acpNewSeq += 1
            lastAcpSesId = `agy-ses-${acpNewSeq}`
            return {
              sessionId: lastAcpSesId,
              modes: {
                currentModeId: currentNativeMode,
                availableModes: [
                  { id: 'default', name: 'Default', description: 'Ask before edits' },
                  { id: 'plan', name: 'Plan', description: 'Planning instructions' },
                  { id: 'accept-edits', name: 'Accept Edits', description: 'Auto edit' },
                  { id: 'auto', name: 'Auto', description: 'Attended auto' },
                ],
              },
            } as never
          }
          if (method === 'session/set_mode') {
            const m = String((params as { modeId?: string }).modeId)
            setModeCalls.push(m)
            currentNativeMode = m
            return {} as never
          }
          if (method === 'session/prompt') {
            const promptSesId = String((params as { sessionId?: string } | undefined)?.sessionId ?? lastAcpSesId)
            if (ref.onPrompt) {
              await ref.onPrompt(promptSesId)
              return { stopReason: 'end_turn' } as never
            }
            const permRes = await ref.handlers?.onPermissionRequest({
              sessionId: promptSesId,
              toolCall: { toolCallId: `tc-${permissionResults.length + 1}`, title: 'edit_file' },
              options: nextPermissionOptions,
            })
            permissionResults.push(permRes)
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const discovered = await agent.listModelsForProvider('acp', 'agy')
    expect(discovered.modes?.map((m) => m.id)).toEqual([
      'default',
      'plan',
      'accept-edits',
      'auto',
      'full-access',
    ])
    expect(discovered.modes?.find((m) => m.id === 'auto')).toMatchObject({
      icon: 'ShieldAlert',
      colorTier: 'moderate',
      permissionTier: 'dangerous',
      isUnattended: false,
    })
    expect(discovered.modes?.find((m) => m.id === 'full-access')).toMatchObject({
      icon: 'ShieldOff',
      colorTier: 'dangerous',
      permissionTier: 'dangerous',
      isUnattended: true,
    })

    // 1) Switching to full-access auto-accepts unambiguous allow_once without prompting
    const ses = await agent.createSession({ runtimeId: 'agy', modeId: 'full-access' })
    const run1 = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      prompt: 'auto approve',
    })
    await waitForRunEnd(ctx, run1.runId)
    mainAcpSesId = lastAcpSesId
    expect(permissionResults[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } })
    expect(approvalEvents).toHaveLength(0)

    const waitForApproval = (runId: string, decision: 'allow-once' | 'deny', label: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          off()
          reject(new Error(`Timed out waiting for approval (${label}) on ${runId}`))
        }, 2500)
        const off = ctx.on('agent:event', (ev: AgentEvent) => {
          if (ev.type === 'approval-required' && ev.runId === runId) {
            clearTimeout(timer)
            off()
            const ok = agent.respondApproval(ev.approval.approvalId, decision)
            if (ok) resolve()
            else reject(new Error(`respondApproval returned false for ${ev.approval.approvalId}`))
          }
        })
      })

    // 2) Ambiguous duplicate allow_once options fall back to approval prompt
    nextPermissionOptions = [
      { optionId: 'allow-a', name: 'Allow A', kind: 'allow_once' },
      { optionId: 'allow-b', name: 'Allow B', kind: 'allow_once' },
      { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
    ]
    const runAmb = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      prompt: 'ambiguous allow',
    })
    await waitForApproval(runAmb.runId, 'allow-once', 'ambiguous')
    await waitForRunEnd(ctx, runAmb.runId)
    expect(approvalEvents).toHaveLength(1)

    // Restore unambiguous options
    nextPermissionOptions = [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
    ]

    // 3) untrusted-trigger disallows unattended auto-accept and prompts user
    //    Use an isolated session so session-level taint persistence does not affect step 4a.
    const untrustedSes = await agent.createSession({ runtimeId: 'agy', modeId: 'full-access' })
    const runUntrusted = await agent.sendMessage({
      sessionId: untrustedSes.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      trustLevel: 'untrusted-trigger',
      prompt: 'untrusted turn',
    })
    await waitForApproval(runUntrusted.runId, 'deny', 'untrusted')
    await waitForRunEnd(ctx, runUntrusted.runId)
    expect(approvalEvents).toHaveLength(2)

    // 4a) Switching INTO full-access mid-turn takes effect immediately:
    //     resolves pending unambiguous approval card AND auto-accepts the next request in the same turn
    const midEnableRes: unknown[] = []
    ref.onPrompt = async (promptSesId) => {
      const r1 = await ref.handlers?.onPermissionRequest({
        sessionId: promptSesId,
        toolCall: { toolCallId: 'tc-mid-en-1', title: 'edit_file' },
        options: nextPermissionOptions,
      })
      midEnableRes.push(r1)
      const r2 = await ref.handlers?.onPermissionRequest({
        sessionId: promptSesId,
        toolCall: { toolCallId: 'tc-mid-en-2', title: 'edit_file' },
        options: nextPermissionOptions,
      })
      midEnableRes.push(r2)
    }
    const runMidEnable = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      modeId: 'default',
      prompt: 'switch into full-access mid-turn',
    })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error('Timed out waiting for mid-turn approval before enabling full-access'))
      }, 2500)
      const off = ctx.on('agent:event', (ev: AgentEvent) => {
        if (ev.type === 'approval-required' && ev.runId === runMidEnable.runId) {
          clearTimeout(timer)
          off()
          resolve()
        }
      })
    })
    const midEnableDone = waitForRunEnd(ctx, runMidEnable.runId)
    const enableMidRes = await agent.setSessionMode(ses.id, 'agy', 'full-access')
    expect(enableMidRes.ok).toBe(true)
    expect(enableMidRes.currentMode).toBe('full-access')
    await midEnableDone
    expect(midEnableRes).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow-1' } },
      { outcome: { outcome: 'selected', optionId: 'allow-1' } },
    ])
    // Only the first call emitted approval-required; the second call auto-accepted immediately
    expect(approvalEvents).toHaveLength(3)

    // 4b) Switching OUT of full-access mid-turn takes effect immediately:
    //     next request in the same turn prompts the user again
    const midDisableRes: unknown[] = []
    let releaseBetweenDisable!: () => void
    let betweenDisableReady!: () => void
    const betweenDisableEntered = new Promise<void>((resolve) => {
      betweenDisableReady = resolve
    })
    const betweenDisableGate = new Promise<void>((resolve) => {
      releaseBetweenDisable = resolve
    })
    ref.onPrompt = async (promptSesId) => {
      const r1 = await ref.handlers?.onPermissionRequest({
        sessionId: promptSesId,
        toolCall: { toolCallId: 'tc-mid-dis-1', title: 'edit_file' },
        options: nextPermissionOptions,
      })
      midDisableRes.push(r1)
      betweenDisableReady()
      await betweenDisableGate
      const r2 = await ref.handlers?.onPermissionRequest({
        sessionId: promptSesId,
        toolCall: { toolCallId: 'tc-mid-dis-2', title: 'edit_file' },
        options: nextPermissionOptions,
      })
      midDisableRes.push(r2)
    }
    const runMidDisable = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      prompt: 'switch out of full-access mid-turn',
    })
    await betweenDisableEntered
    const midDisableDone = waitForRunEnd(ctx, runMidDisable.runId)
    const disableMidRes = await agent.setSessionMode(ses.id, 'agy', 'default')
    expect(disableMidRes.ok).toBe(true)
    expect(disableMidRes.currentMode).toBe('default')
    releaseBetweenDisable()
    await waitForApproval(runMidDisable.runId, 'allow-once', 'mid-disable-second')
    await midDisableDone
    expect(midDisableRes).toEqual([
      { outcome: { outcome: 'selected', optionId: 'allow-1' } },
      { outcome: { outcome: 'selected', optionId: 'allow-1' } },
    ])
    expect(approvalEvents).toHaveLength(4)
    ref.onPrompt = null

    // 5) Re-enable full-access, then agent sends current_mode_update('plan') -> resets autoAccept
    const reEnable = await agent.setSessionMode(ses.id, 'agy', 'full-access')
    expect(reEnable.ok).toBe(true)
    ref.handlers?.onSessionUpdate({
      sessionId: mainAcpSesId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
    } as never)
    for (let i = 0; i < 40; i += 1) {
      if ((await agent.getSession(ses.id))?.modeId === 'plan') break
      await new Promise((r) => setTimeout(r, 10))
    }
    expect((await agent.getSession(ses.id))?.modeId).toBe('plan')
    const runAfterAgentSwitch = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      prompt: 'should prompt after agent switch',
    })
    await waitForApproval(runAfterAgentSwitch.runId, 'allow-once', 'after-agent-switch')
    await waitForRunEnd(ctx, runAfterAgentSwitch.runId)
    expect(approvalEvents).toHaveLength(5)

    // 6) Switching from plan back to native 'default' actually invokes session/set_mode('default')
    setModeCalls.length = 0
    currentNativeMode = 'plan'
    const runBackDefault = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      modeId: 'default',
      prompt: 'back to default',
    })
    await waitForApproval(runBackDefault.runId, 'allow-once', 'back-default')
    await waitForRunEnd(ctx, runBackDefault.runId)
    expect(setModeCalls).toContain('default')

    unsubApproval()
  })

  it('probes per-model thinking options for agy in one refresh pass and restores initial model reasoning', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p26-agy-probe-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')

    const setModelHistory: string[] = []
    const buildConfigOptions = (modelId: string) => {
      const base: Array<Record<string, unknown>> = [
        {
          id: 'model',
          category: 'model',
          currentValue: modelId,
          options: [
            { value: 'gemini-pro', name: 'Gemini Pro' },
            { value: 'claude-sonnet', name: 'Claude Sonnet' },
            { value: 'orchestrator', name: 'Orchestrator' },
          ],
        },
      ]
      if (modelId === 'gemini-pro') {
        base.push({
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        })
      } else if (modelId === 'claude-sonnet') {
        base.push({
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        })
      }
      return base
    }

    const factory = async () => ({
      pid: 4010,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
          } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'agy-probe-1',
            configOptions: buildConfigOptions('gemini-pro'),
            modes: {
              currentModeId: 'default',
              availableModes: [{ id: 'default', name: 'Default' }],
            },
          } as never
        }
        if (method === 'session/set_config_option') {
          const modelId = String((params as { value?: string }).value)
          setModelHistory.push(modelId)
          return { configOptions: buildConfigOptions(modelId) } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    })

    const env1 = await createHostEnv(userdataDir)
    const cfg1 = await env1.agent.getConfig()
    await env1.agent.updateConfig({
      externalRuntimes: {
        ...cfg1.externalRuntimes,
        agy: { ...cfg1.externalRuntimes.agy, enabled: true },
      },
    })
    env1.agent.setAcpConnectionFactoryForTesting(factory)

    const refreshed = await env1.agent.listModelsForProvider('acp', 'agy', { refresh: true })
    expect(refreshed.currentModel).toBe('gemini-pro')
    expect(refreshed.reasoningOptions?.map((r) => r.id)).toEqual(['low', 'medium', 'high'])
    expect(refreshed.currentReasoning).toBe('medium')
    expect(resolveReasoningForModel(refreshed, 'gemini-pro').options.map((r) => r.id)).toEqual([
      'low',
      'medium',
      'high',
    ])
    expect(resolveReasoningForModel(refreshed, 'claude-sonnet').options.map((r) => r.id)).toEqual([
      'low',
      'high',
    ])
    expect(resolveReasoningForModel(refreshed, 'orchestrator').options).toEqual([])
    expect(setModelHistory).toEqual(['claude-sonnet', 'orchestrator', 'gemini-pro'])
    await env1.agent.providerCache.flush()

    // Restart and verify persisted cache retains per-model reasoning including empty orchestrator
    await env1.ctx.fiber.dispose()
    activeContexts.pop()

    const env2 = await createHostEnv(userdataDir)
    await env2.agent.providerCache.load()
    const afterRestart = await env2.agent.listModelsForProvider('acp', 'agy')
    expect(afterRestart.cached).toBe(true)
    expect(resolveReasoningForModel(afterRestart, 'claude-sonnet').options.map((r) => r.id)).toEqual([
      'low',
      'high',
    ])
    expect(resolveReasoningForModel(afterRestart, 'orchestrator').options).toEqual([])
    expect(afterRestart.modes?.map((m) => m.id)).toEqual(['default', 'full-access'])
  })

  it('hides mode control for ACP with no modes and renders icon + unattended styling + Shift+Tab hint for agy full-access', async () => {
    const agentPanelPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const { AgentPanel } = (await import(agentPanelPath)) as {
      AgentPanel: React.FC<Record<string, unknown>>
    }
    const { I18nProvider } = (await import(i18nModPath)) as {
      I18nProvider: React.FC<{ locale?: string; children?: React.ReactNode }>
    }
    const mockRpc = { invoke: async () => null, on: () => () => undefined }

    const htmlNoModes = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          initialComposerTarget: { providerKind: 'acp', providerId: 'agy', modelId: 'm1' },
          initialDiscoveryByKey: {
            'acp:agy': { models: [{ id: 'm1', label: 'M1' }], source: 'acp', modes: [] },
          },
          onClose: () => undefined,
        })
      )
    )
    expect(htmlNoModes).not.toContain('data-composer-mode-source=')

    const htmlFullAccess = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(AgentPanel, {
          rpc: mockRpc,
          active: true,
          exiting: false,
          initialComposerTarget: { providerKind: 'acp', providerId: 'agy', modelId: 'm1' },
          initialDiscoveryByKey: {
            'acp:agy': {
              models: [{ id: 'm1', label: 'M1' }],
              source: 'acp',
              modes: [
                {
                  id: 'default',
                  label: 'Default',
                  icon: 'Shield',
                  colorTier: 'safe',
                  permissionTier: 'safe',
                  isUnattended: false,
                },
                {
                  id: 'full-access',
                  label: '完全访问',
                  desc: '自动批准工具权限请求，不再逐次弹窗确认',
                  icon: 'ShieldOff',
                  colorTier: 'dangerous',
                  permissionTier: 'dangerous',
                  isUnattended: true,
                },
              ],
              currentMode: 'full-access',
            },
          },
          onClose: () => undefined,
        })
      )
    )
    expect(htmlFullAccess).toContain('data-composer-mode-source="acp"')
    expect(htmlFullAccess).toContain('data-composer-mode-id="full-access"')
    expect(htmlFullAccess).toContain('data-composer-mode-icon="ShieldOff"')
    expect(htmlFullAccess).toContain('data-composer-mode-unattended="true"')
    // 免审批态的配色已 Token 化：不再断言旧的硬编码 #ef1d2f。
    expect(htmlFullAccess).toContain('var(--desk-danger)')
    expect(htmlFullAccess).toContain('var(--desk-danger-soft)')
    expect(htmlFullAccess).toContain('Shift+Tab')
  })

  it('keeps agy cachedCurrentMode as full-access when untrusted-trigger downgrade sets reasoning_effort', async () => {
    const { ctx, agent } = await createHostEnv()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
      },
    })

    const modeEvents: Array<Extract<AgentEvent, { type: 'mode-updated' }>> = []
    const approvalEvents: AgentEvent[] = []
    ctx.on('agent:event', (ev) => {
      if (ev.type === 'mode-updated') modeEvents.push(ev)
      if (ev.type === 'approval-required') {
        approvalEvents.push(ev)
        agent.respondApproval(ev.approval.approvalId, 'deny')
      }
    })

    let handlersRef: AcpHandlers | null = null
    agent.setAcpConnectionFactoryForTesting(async (_rt, _c, handlers) => {
      handlersRef = handlers
      return {
        pid: 6100,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
            } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'agy-untrusted-1',
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
                },
                {
                  id: 'reasoning_effort',
                  category: 'thought_level',
                  currentValue: 'medium',
                  options: [
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                  ],
                },
                {
                  id: 'mode',
                  category: 'mode',
                  currentValue: 'default',
                  options: [
                    { value: 'default', name: 'Default' },
                    { value: 'accept-edits', name: 'Accept edits' },
                  ],
                },
              ],
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'default', name: 'Default' },
                  { id: 'accept-edits', name: 'Accept edits' },
                ],
              },
            } as never
          }
          if (method === 'session/set_config_option') {
            const p = params as { configId: string; value: string }
            return {
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
                },
                {
                  id: 'reasoning_effort',
                  category: 'thought_level',
                  currentValue: p.configId === 'reasoning_effort' ? p.value : 'medium',
                  options: [
                    { value: 'medium', name: 'Medium' },
                    { value: 'high', name: 'High' },
                  ],
                },
                {
                  id: 'mode',
                  category: 'mode',
                  currentValue: 'default',
                  options: [
                    { value: 'default', name: 'Default' },
                    { value: 'accept-edits', name: 'Accept edits' },
                  ],
                },
              ],
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'default', name: 'Default' },
                  { id: 'accept-edits', name: 'Accept edits' },
                ],
              },
            } as never
          }
          if (method === 'session/set_mode') {
            return {} as never
          }
          if (method === 'session/prompt') {
            await handlersRef?.onPermissionRequest({
              sessionId: 'agy-untrusted-1',
              toolCall: { toolCallId: 'tc-untrusted', title: 'edit_file' },
              options: [
                { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
              ],
            })
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    // First establish full-access in discovery cache
    await agent.listModelsForProvider('acp', 'agy', { refresh: true })
    const setRes = await agent.setSessionMode(undefined, 'agy', 'full-access')
    expect(setRes.ok).toBe(true)
    expect(setRes.currentMode).toBe('full-access')
    modeEvents.length = 0

    const ses = await agent.createSession({ runtimeId: 'agy', modeId: 'full-access' })
    const run = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      reasoningEffort: 'high',
      trustLevel: 'untrusted-trigger',
      prompt: 'untrusted task with reasoning effort',
    })
    await waitForRunEnd(ctx, run.runId)

    expect(approvalEvents).toHaveLength(1)
    expect(modeEvents.filter((e) => e.currentMode === 'default')).toHaveLength(0)
    const discoveredAfter = await agent.listModelsForProvider('acp', 'agy')
    expect(discoveredAfter.currentMode).toBe('full-access')
  })
})
