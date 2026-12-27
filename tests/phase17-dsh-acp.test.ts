import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import {
  AcpRuntimeAdapter,
  AgentService,
  type AcpConnectionLike,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import {
  DEFAULT_AGENT_CONFIG,
  RouterRuntimeConfigSchema,
  formatAcpModelDisplay,
  formatModelOptionLabel,
  type AgentEvent,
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

function buildDshConfigOptions(currentModel = '["deepseek-official","deepseek-v4-flash"]', currentReasoning = '') {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        {
          group: 'deepseek-official',
          name: 'DeepSeek API',
          options: [
            { value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' },
          ],
        },
        {
          group: 'deepseek-account',
          name: 'DeepSeek Account',
          options: [
            { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
            { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro' },
          ],
        },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: currentReasoning,
      options: [
        { value: '', name: 'Provider default' },
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
  ]
}

describe('Phase 17: DeepSeek Harness (dsh) ACP protocol adaptation', () => {
  it('uses standard dsh --profile acp command and formats opaque JSON tuple model IDs cleanly', () => {
    expect(DEFAULT_AGENT_CONFIG.externalRuntimes.dsh).toEqual({
      enabled: false,
      protocol: 'acp',
      label: 'DeepSeek Harness (dsh)',
      command: 'dsh',
      args: ['--profile', 'acp'],
    })

    expect(formatAcpModelDisplay('["deepseek-account","deepseek-flash"]')).toBe(
      'deepseek-account/deepseek-flash'
    )
    expect(
      formatAcpModelDisplay('["deepseek-account","deepseek-flash"]', 'DeepSeek Account · DeepSeek-V4.1-Flash')
    ).toBe('DeepSeek Account · DeepSeek-V4.1-Flash')
    expect(formatAcpModelDisplay('gpt-5')).toBe('gpt-5')
    expect(
      formatModelOptionLabel({
        id: '["deepseek-account","deepseek-flash"]',
        label: 'DeepSeek Account · DeepSeek-V4.1-Flash',
      })
    ).toBe('DeepSeek Account · DeepSeek-V4.1-Flash (deepseek-account/deepseek-flash)')
    expect(
      formatModelOptionLabel({
        id: 'gpt-5',
        label: 'gpt-5',
      })
    ).toBe('gpt-5')

    // RouterRuntimeConfigSchema accepts empty string '' reasoningEffort (dsh Provider default)
    const parsed = RouterRuntimeConfigSchema.safeParse({
      runtimeId: 'dsh',
      providerKind: 'acp',
      providerId: 'dsh',
      modelId: '["deepseek-account","deepseek-flash"]',
      reasoningEffort: '',
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.reasoningEffort).toBe('')
    }
  })

  it('lists grouped dsh models with currentModel, keeps empty reasoning option, and closes probe session', async () => {
    const requests: Array<{ method: string; params: unknown }> = []
    let probeClosed = false

    const adapter = new AcpRuntimeAdapter({
      id: 'dsh',
      config: { enabled: true, protocol: 'acp', label: 'dsh', command: 'dsh', args: ['--profile', 'acp'] },
      connectionFactory: async () => ({
        async request<T>(method: string, params: unknown): Promise<T> {
          requests.push({ method, params })
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' },
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {}, list: {}, resume: {} },
              },
            } as T
          }
          if (method === 'session/new') {
            return {
              sessionId: 'probe-dsh-1',
              configOptions: buildDshConfigOptions(),
            } as T
          }
          if (method === 'session/close') {
            return {} as T
          }
          throw new Error(`Unexpected ${method}`)
        },
        async notify() {
          return undefined
        },
        close() {
          probeClosed = true
        },
      }),
    })

    const res = await adapter.listModels({ refresh: true })
    expect(res.source).toBe('acp')
    expect(res.currentModel).toBe('["deepseek-official","deepseek-v4-flash"]')
    expect(res.models.map((m) => m.label)).toEqual([
      'DeepSeek API · deepseek-v4-flash',
      'DeepSeek Account · DeepSeek-V4.1-Flash',
      'DeepSeek Account · DeepSeek-V4-Pro',
    ])
    expect(res.reasoningOptions?.some((o) => o.id === '' && o.label === 'Provider default')).toBe(true)
    expect(res.currentReasoning).toBe('')
    expect(requests.some((r) => r.method === 'session/close' && (r.params as { sessionId: string }).sessionId === 'probe-dsh-1')).toBe(true)
    expect(probeClosed).toBe(true)
  })

  it('recovers tool name/args from snapshot on dsh minimal permission request and handles cwd/reasoning/stderr/reconnect', async () => {
    const capturedPermissions: Array<{ toolName: string; args: unknown; summary: string }> = []
    const sentConfigs: Array<{ configId: string; value: unknown }> = []
    const seenCwds: string[] = []
    const closedSessions: string[] = []
    let handlersRef: AcpHandlers | null = null
    const exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = []
    let connCount = 0
    let permissionMode: 'allow' | 'deny' = 'allow'

    const adapter = new AcpRuntimeAdapter({
      id: 'dsh',
      config: {
        enabled: true,
        protocol: 'acp',
        label: 'dsh',
        command: 'dsh',
        args: ['--profile', 'acp'],
        cwd: './relative-ws',
      },
      permissionBridge: async (req) => {
        capturedPermissions.push({
          toolName: req.toolName,
          args: req.args,
          summary: req.summary,
        })
        return permissionMode === 'allow' ? 'allow-once' : 'deny'
      },
      connectionFactory: async (_id, _cfg, handlers) => {
        connCount += 1
        handlersRef = handlers
        const localConnIdx = connCount
        const conn: AcpConnectionLike = {
          getStderrTail: () => 'dsh diagnostic stderr detail',
          onExit(listener) {
            exitListeners.push(listener)
          },
          async request<T>(method: string, params: unknown): Promise<T> {
            if (method === 'initialize') {
              return {
                protocolVersion: 1,
                agentInfo: { name: 'deepseek-harness-acp', version: '0.0.1' },
                agentCapabilities: {
                  mcpCapabilities: { http: true },
                  sessionCapabilities: { close: {}, list: {}, resume: {} },
                },
              } as T
            }
            if (method === 'session/new') {
              const p = params as { cwd: string }
              seenCwds.push(p.cwd)
              return {
                sessionId: `dsh-ses-${localConnIdx}`,
                configOptions: buildDshConfigOptions(),
              } as T
            }
            if (method === 'session/set_config_option') {
              const p = params as { configId: string; value: string }
              sentConfigs.push({ configId: p.configId, value: p.value })
              return {
                configOptions: buildDshConfigOptions(undefined, p.value),
              } as T
            }
            if (method === 'session/prompt') {
              const sid = (params as { sessionId: string }).sessionId
              handlersRef?.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'Inspecting files.' },
                },
              } as never)
              handlersRef?.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'call-bash-1',
                  title: 'bash',
                  kind: 'other',
                  status: 'in_progress',
                  rawInput: { command: 'echo hello' },
                },
              } as never)
              // dsh-acp sends only { toolCall: { toolCallId } } in session/request_permission
              const permRes = await handlersRef!.onPermissionRequest({
                sessionId: sid,
                toolCall: { toolCallId: 'call-bash-1' },
                options: [
                  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
                  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
                ],
              } as never)
              expect(permRes.outcome).toEqual({
                outcome: 'selected',
                optionId: permissionMode === 'allow' ? 'allow-once' : 'reject-once',
              })
              handlersRef?.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'tool_call_update',
                  toolCallId: 'call-bash-1',
                  status: 'completed',
                  content: [{ type: 'content', content: { type: 'text', text: 'hello' } }],
                },
              } as never)
              handlersRef?.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Done!' },
                },
              } as never)
              return { stopReason: 'end_turn' } as T
            }
            if (method === 'session/close') {
              closedSessions.push((params as { sessionId: string }).sessionId)
              return {} as T
            }
            throw new Error(`Unexpected ${method}`)
          },
          async notify() {
            return undefined
          },
          close() {
            return undefined
          },
        }
        return conn
      },
    })

    const events: AgentEvent[] = []
    const ac1 = new AbortController()
    await adapter.sendTurn(
      { sessionId: 'local-1', runId: 'run-1', prompt: 'run cmd', reasoningEffort: 'high' },
      (ev) => events.push(ev),
      ac1.signal
    )

    expect(path.isAbsolute(seenCwds[0])).toBe(true)
    expect(capturedPermissions[0]).toEqual({
      toolName: 'bash',
      args: { command: 'echo hello' },
      summary: 'bash: echo hello',
    })
    expect(sentConfigs).toEqual([{ configId: 'reasoning_effort', value: 'high' }])
    expect(events.some((e) => e.type === 'reasoning-delta' && e.delta === 'Inspecting files.')).toBe(true)
    expect(events.some((e) => e.type === 'text-delta' && e.delta === 'Done!')).toBe(true)

    // Switching back to 'default' sends empty string '' to restore dsh Provider default
    permissionMode = 'deny'
    await adapter.sendTurn(
      { sessionId: 'local-1', runId: 'run-2', prompt: 'reset effort', reasoningEffort: 'default' },
      (ev) => events.push(ev),
      ac1.signal
    )
    expect(sentConfigs).toEqual([
      { configId: 'reasoning_effort', value: 'high' },
      { configId: 'reasoning_effort', value: '' },
    ])

    // Explicit closeSession invokes session/close
    await adapter.closeSession('local-1')
    expect(closedSessions).toEqual(['dsh-ses-1'])

    // Unexpected child exit resets cached connection and reconnects cleanly
    exitListeners.at(-1)?.(1, null)
    await adapter.sendTurn(
      { sessionId: 'local-1', runId: 'run-3', prompt: 'after restart', reasoningEffort: '' },
      (ev) => events.push(ev),
      ac1.signal
    )
    expect(connCount).toBe(2)
    expect(sentConfigs.at(-1)).toEqual({ configId: 'reasoning_effort', value: '' })

    // Verify stderr detail attached on connection test failure
    const failingAdapter = new AcpRuntimeAdapter({
      id: 'dsh-fail',
      config: { enabled: true, protocol: 'acp', label: 'dsh', command: 'dsh', args: ['--profile', 'acp'] },
      connectionFactory: async () => ({
        getStderrTail: () => 'missing DEEPSEEK_API_KEY',
        async request() {
          throw new Error('ACP init failed')
        },
        async notify() {
          return undefined
        },
        close() {
          return undefined
        },
      }),
    })
    const testRes = await failingAdapter.testConnection()
    expect(testRes.ok).toBe(false)
    expect(testRes.error).toContain('missing DEEPSEEK_API_KEY')
  })

  it('deduplicates dsh mcp__superagent-host__* echoed tool calls and closes ACP session on deleteSession', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p17-dsh-'))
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
    await fsp.mkdir(deps.sharedRuntimeDir, { recursive: true })
    ctx.provide('hostDeps', deps)
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    new InspectHostService(ctx)
    const mockLlm: LlmServiceContract = {
      chat: async () => 'ok',
      chatStream: async () => ({ content: 'ok', toolCalls: [], finishReason: 'stop' }),
      listProviders: () => [],
      getActiveProvider: () => ({
        id: 'mock-demo',
        provider: 'mock-demo',
        label: 'Mock',
        baseUrl: '',
        model: 'mock-v1',
        hasApiKey: false,
        enabled: true,
      }),
      setActiveProvider: async () => mockLlm.getActiveProvider(),
      upsertProvider: async (cfg) => ({ ...cfg, hasApiKey: false }),
      deleteProvider: async () => true,
      discoverModels: async () => ({ models: [], source: 'catalog' }),
      listProviderModels: async () => ({ models: [], source: 'catalog' }),
    }
    ctx.provide('llm', mockLlm)
    const agent = new AgentService(ctx)
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        dsh: { ...cfg.externalRuntimes.dsh, enabled: true },
      },
    })

    const closedIds: string[] = []
    let handlersRef: AcpHandlers | null = null
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {} },
              },
            } as T
          }
          if (method === 'session/new') {
            return { sessionId: 'dsh-host-ses-1' } as T
          }
          if (method === 'session/prompt') {
            handlersRef?.onSessionUpdate({
              sessionId: 'dsh-host-ses-1',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'echo-mcp-1',
                title: 'mcp__superagent-host__router__workspace__list',
                kind: 'other',
                status: 'in_progress',
                rawInput: {},
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'dsh-host-ses-1',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'echo-mcp-1',
                status: 'completed',
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'dsh-host-ses-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'OK' },
              },
            } as never)
            return { stopReason: 'end_turn' } as T
          }
          if (method === 'session/close') {
            closedIds.push((params as { sessionId: string }).sessionId)
            return {} as T
          }
          throw new Error(`Unexpected ${method}`)
        },
        async notify() {
          return undefined
        },
        close() {
          return undefined
        },
      }
    })

    const ses = await agent.createSession({ runtimeId: 'dsh', title: 'DSH Session' })
    const events: AgentEvent[] = []
    const terminal = new Promise<void>((resolve) => {
      const dispose = ctx.on('agent:event', (ev) => {
        if (ev.sessionId !== ses.id) return
        events.push(ev)
        if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
          dispose()
          resolve()
        }
      })
    })
    await agent.sendMessage({ sessionId: ses.id, prompt: 'test dsh', runtimeId: 'dsh' })
    await terminal

    expect(
      events.some(
        (e) =>
          e.type === 'tool-call' &&
          e.toolCall.name.includes('mcp__superagent-host__')
      )
    ).toBe(false)

    await agent.deleteSession(ses.id)
    expect(closedIds).toEqual(['dsh-host-ses-1'])
  })
})
