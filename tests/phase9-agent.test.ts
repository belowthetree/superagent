import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  PluginProtocolService,
  SandboxHostService,
  type AgentRuntimeAdapter,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import { AgentService, LlmRouterService } from '@superagent/builtin-plugins/host'
import type { AcpHandlers } from '@superagent/builtin-plugins/host'
import type {
  AgentApprovalRequest,
  AgentEvent,
  LlmChatStreamResult,
  LlmUsage,
} from '@superagent/shared'
import {
  canonicalizeToolArgs,
  expandEnvPlaceholders,
  truncateToolOutput,
} from '@superagent/shared'

const tempDirs: string[] = []

function makeUsage(input: number, output: number) {
  return {
    inputTokens: {
      total: input,
      noCache: input,
      cacheRead: 0,
      cacheWrite: 0,
    },
    outputTokens: {
      total: output,
      text: output,
      reasoning: 0,
    },
  }
}

async function createAgentEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p9-agent-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
    listDisplays: () => [
      {
        id: 'disp-1',
        displayKey: 'primary-1920x1080',
        label: 'Primary Monitor',
        deviceName: '\\\\.\\DISPLAY1',
        isPrimary: true,
        boundsDip: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaDip: { x: 0, y: 0, w: 1920, h: 1040 },
        boundsPx: { x: 0, y: 0, w: 1920, h: 1080 },
        workAreaPx: { x: 0, y: 0, w: 1920, h: 1040 },
        scaleFactor: 1,
        rotation: 0,
        internal: false,
      },
    ],
  }
  ctx.provide('hostDeps', deps)
  new IpcGatewayService(ctx)
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)
  const llm = new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  return { ctx, llm, agent, userdataDir }
}

async function sendAndWait(
  ctx: Context,
  agent: AgentService,
  req: { sessionId?: string; prompt: string; runtimeId?: string }
): Promise<{ sessionId: string; runId: string; events: AgentEvent[] }> {
  const sessionId =
    req.sessionId ?? (await agent.createSession({ title: 'test', runtimeId: req.runtimeId })).id
  const events: AgentEvent[] = []
  let resolvedRunId = ''
  const donePromise = new Promise<AgentEvent[]>((resolve, reject) => {
    const timer = setTimeout(() => {
      dispose()
      reject(new Error(`Timed out waiting for session ${sessionId} run to finish`))
    }, 10000)
    const dispose = ctx.on('agent:event', (ev) => {
      if (ev.sessionId !== sessionId) return
      events.push(ev)
      if (!resolvedRunId && ev.runId) resolvedRunId = ev.runId
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        clearTimeout(timer)
        dispose()
        resolve(events)
      }
    })
  })
  const started = await agent.sendMessage({ ...req, sessionId })
  const finalEvents = await donePromise
  return { sessionId, runId: started.runId || resolvedRunId, events: finalEvents }
}

function waitForRunEnd(
  ctx: Context,
  runId: string,
  eventsOut: AgentEvent[] = []
): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dispose()
      reject(new Error(`Timed out waiting for run ${runId} to finish`))
    }, 10000)
    const dispose = ctx.on('agent:event', (ev) => {
      if (ev.runId !== runId) return
      eventsOut.push(ev)
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        clearTimeout(timer)
        dispose()
        resolve(eventsOut)
      }
    })
  })
}

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 9.1: Vercel AI SDK LLM router adapter', () => {
  it('streams reasoning, text, jsonSchema tool-call without auto-execute, and usage via MockLanguageModelV4', async () => {
    const { ctx, llm } = await createAgentEnv()
    const observedText: string[] = []
    const observedReasoning: string[] = []
    let observedUsage: LlmUsage | undefined
    const observedAbortSignals: Array<AbortSignal | undefined> = []

    llm.setModelFactoryForTesting(() =>
      new MockLanguageModelV4({
        doStream: async (options) => {
          observedAbortSignals.push(options.abortSignal)
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'reasoning-start', id: 'r1' },
                { type: 'reasoning-delta', id: 'r1', delta: '先查询' },
                { type: 'reasoning-delta', id: 'r1', delta: '桌面状态' },
                { type: 'reasoning-end', id: 'r1' },
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: '好的，' },
                { type: 'text-delta', id: 't1', delta: '马上执行。' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'tool-call',
                  toolCallId: 'tc-1',
                  toolName: 'demo.echo',
                  input: JSON.stringify({ msg: 'hello' }),
                },
                {
                  type: 'finish',
                  finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
                  usage: makeUsage(12, 8),
                },
              ],
            }),
          }
        },
      })
    )

    const controller = new AbortController()
    const res: LlmChatStreamResult = await llm.chatStream(
      {
        messages: [{ role: 'user', content: 'test tool call' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'demo.echo',
              description: 'Echo message',
              parameters: {
                type: 'object',
                required: ['msg'],
                properties: { msg: { type: 'string' } },
              },
            },
          },
        ],
      },
      {
        onDelta: (t) => observedText.push(t),
        onReasoningDelta: (r) => observedReasoning.push(r),
        onUsage: (u) => {
          observedUsage = u
        },
      },
      controller.signal
    )

    expect(observedReasoning.join('')).toBe('先查询桌面状态')
    expect(observedText.join('')).toBe('好的，马上执行。')
    expect(res.content).toBe('好的，马上执行。')
    expect(res.reasoning).toBe('先查询桌面状态')
    expect(res.toolCalls).toEqual([
      {
        id: 'tc-1',
        type: 'function',
        function: { name: 'demo.echo', arguments: '{"msg":"hello"}' },
      },
    ])
    expect(res.finishReason).toBe('tool-calls')
    expect(observedUsage).toEqual({ promptTokens: 12, completionTokens: 8, totalTokens: 20 })
    expect(observedAbortSignals[0]).toBeDefined()

    // Already-aborted AbortSignal rejects immediately
    const aborted = new AbortController()
    aborted.abort(new Error('user stopped'))
    await expect(
      llm.chatStream({ messages: [{ role: 'user', content: 'hi' }] }, {}, aborted.signal)
    ).rejects.toThrow(/user stopped|abort/i)

    await ctx.fiber.dispose()
  })

  it('streams mock-demo text and emits deterministic tool calls without API keys', async () => {
    const { ctx, llm } = await createAgentEnv()
    const chunks: string[] = []

    const toolTurn = await llm.chatStream(
      {
        messages: [{ role: 'user', content: '帮我列出当前所有窗口' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'os.list_windows',
              description: 'list windows',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
      },
      { onDelta: (t) => chunks.push(t) }
    )
    expect(toolTurn.toolCalls.length).toBe(1)
    expect(toolTurn.toolCalls[0].function.name).toBe('os.list_windows')

    const followUp = await llm.chatStream(
      {
        messages: [
          { role: 'user', content: '帮我列出当前所有窗口' },
          { role: 'assistant', content: null, toolCalls: toolTurn.toolCalls },
          { role: 'tool', toolCallId: toolTurn.toolCalls[0].id, name: 'os.list_windows', content: '[{"title":"Chrome"}]' },
        ],
      },
      { onDelta: (t) => chunks.push(t) }
    )
    expect(chunks.join('')).toContain('os.list_windows')
    expect(followUp.content).toContain('Chrome')
    await ctx.fiber.dispose()
  })
})

describe('Phase 9.2: Agent ReAct loop, Tool Registry & tiered approvals', () => {
  it('truncates large outputs to 16 KB and triggers anti-loop hint after 2 identical failures', async () => {
    const bigText = '汉'.repeat(10000) // ~30 KB UTF-8
    const truncated = truncateToolOutput(bigText, 16384)
    expect(truncated.truncated).toBe(true)
    expect(Buffer.byteLength(String(truncated.value), 'utf8')).toBeLessThanOrEqual(16384)

    expect(canonicalizeToolArgs({ b: 2, a: 1 })).toBe(canonicalizeToolArgs({ a: 1, b: 2 }))
    expect(expandEnvPlaceholders('Bearer ${DEMO_TOKEN}', { DEMO_TOKEN: 'xyz' })).toBe('Bearer xyz')

    const { ctx, llm, agent } = await createAgentEnv()
    agent.registerTool({
      name: 'test.big',
      source: 'builtin',
      risk: 'read',
      description: 'Return big payload',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => 'x'.repeat(25000),
    })
    agent.registerTool({
      name: 'test.fail',
      source: 'builtin',
      risk: 'read',
      description: 'Always fail',
      inputSchema: { type: 'object', properties: { target: { type: 'string' } } },
      execute: async () => {
        throw new Error('boom')
      },
    })

    const receivedToolMessages: string[] = []
    let turn = 0
    llm.setModelFactoryForTesting(() =>
      new MockLanguageModelV4({
        doStream: async (options) => {
          turn += 1
          for (const msg of options.prompt) {
            if (msg.role === 'tool') {
              receivedToolMessages.push(JSON.stringify(msg.content))
            }
          }
          if (turn === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'tool-call', toolCallId: 'c1', toolName: 'test.big', input: '{}' },
                  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: makeUsage(5, 5) },
                ],
              }),
            }
          }
          if (turn === 2) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'tool-call', toolCallId: 'c2', toolName: 'test.fail', input: '{"target":"a"}' },
                  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: makeUsage(5, 5) },
                ],
              }),
            }
          }
          if (turn === 3) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'tool-call', toolCallId: 'c3', toolName: 'test.fail', input: '{"target":"a"}' },
                  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: makeUsage(5, 5) },
                ],
              }),
            }
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: '收到阻塞提示，已停止重试。' },
                { type: 'text-end', id: 't1' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage(5, 5) },
              ],
            }),
          }
        },
      })
    )

    const { runId } = await agent.sendMessage({ prompt: 'run checks' })
    const evs = await waitForRunEnd(ctx, runId)
    expect(evs.some((e) => e.type === 'tool-result' && e.toolName === 'test.big' && e.truncated)).toBe(true)
    expect(receivedToolMessages.some((m) => m.includes('防死循环提示'))).toBe(true)
    expect(evs.find((e) => e.type === 'run-done')).toBeDefined()

    await ctx.fiber.dispose()
  })

  it('enforces strict/balanced/trusted policies, never auto-approves dangerous tools, and feeds deniedByUser back', async () => {
    const { ctx, llm, agent } = await createAgentEnv()
    const execLog: string[] = []

    agent.registerTool({
      name: 'test.mutate',
      source: 'builtin',
      risk: 'mutate',
      description: 'Mutate state',
      inputSchema: { type: 'object', properties: { n: { type: 'number' } } },
      execute: async (input: unknown) => {
        execLog.push(`mutate:${JSON.stringify(input)}`)
        return { ok: true }
      },
    })
    agent.registerTool({
      name: 'test.danger',
      source: 'builtin',
      risk: 'dangerous',
      description: 'Dangerous op',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        execLog.push('danger')
        return { ok: true }
      },
    })

    // 1) Balanced policy: first mutate prompts with allowSessionOption=true, second auto-allows after allow-session
    const approvals: AgentApprovalRequest[] = []
    ctx.on('agent:event', (ev) => {
      if (ev.type === 'approval-required') {
        approvals.push(ev.approval)
        if (ev.approval.toolName === 'test.mutate') {
          agent.respondApproval(ev.approval.approvalId, 'allow-session')
        } else {
          agent.respondApproval(ev.approval.approvalId, 'deny')
        }
      }
    })

    let turn = 0
    const seenDenied: string[] = []
    llm.setModelFactoryForTesting(() =>
      new MockLanguageModelV4({
        doStream: async (options) => {
          turn += 1
          for (const msg of options.prompt) {
            if (msg.role === 'tool' && JSON.stringify(msg.content).includes('deniedByUser')) {
              seenDenied.push(JSON.stringify(msg.content))
            }
          }
          if (turn === 1) {
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'tool-call', toolCallId: 'm1', toolName: 'test.mutate', input: '{"n":1}' },
                  { type: 'tool-call', toolCallId: 'm2', toolName: 'test.mutate', input: '{"n":2}' },
                  { type: 'tool-call', toolCallId: 'd1', toolName: 'test.danger', input: '{}' },
                  { type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' }, usage: makeUsage(4, 4) },
                ],
              }),
            }
          }
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: '已完成并跳过被拒危险操作。' },
                { type: 'text-end', id: 't1' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage(4, 4) },
              ],
            }),
          }
        },
      })
    )

    await sendAndWait(ctx, agent, { prompt: 'test approvals' })

    expect(approvals.length).toBe(2) // m1 prompted; m2 allowed by session; d1 prompted
    expect(approvals[0].toolName).toBe('test.mutate')
    expect(approvals[0].allowSessionOption).toBe(true)
    expect(approvals[1].toolName).toBe('test.danger')
    expect(approvals[1].allowSessionOption).toBe(false)
    expect(execLog).toEqual(['mutate:{"n":1}', 'mutate:{"n":2}'])
    expect(seenDenied.length).toBeGreaterThan(0)

    // 2) Trusted policy STILL prompts for dangerous tools, while auto-allowing mutate
    await agent.updateConfig({ approvalPolicy: 'trusted' })
    approvals.length = 0
    turn = 0
    await sendAndWait(ctx, agent, { prompt: 'test trusted' })
    expect(approvals.length).toBe(1)
    expect(approvals[0].toolName).toBe('test.danger')
    expect(approvals[0].allowSessionOption).toBe(false)

    // 3) Strict policy always prompts for mutate with allowSessionOption=false
    await agent.updateConfig({ approvalPolicy: 'strict' })
    approvals.length = 0
    turn = 0
    await sendAndWait(ctx, agent, { prompt: 'test strict' })
    expect(approvals.some((a) => a.toolName === 'test.mutate' && a.allowSessionOption === false)).toBe(true)

    await ctx.fiber.dispose()
  })

  it('registers plugin manifest.agentTools and unregisters them when plugin is disabled', async () => {
    const { ctx, agent } = await createAgentEnv()
    await ctx.sandboxHost.registerPlugin({
      manifest: {
        id: 'ext.demo-tool',
        name: 'Demo Tool Plugin',
        version: '1.0.0',
        tier: 1,
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 200, h: 150 },
        permissions: [],
        agentTools: [
          {
            name: 'ping',
            description: 'Ping demo plugin',
            inputSchema: { type: 'object', properties: {} },
            risk: 'read',
          },
        ],
      },
      sourceTsx: 'export default () => null',
      source: 'dynamic',
      enabled: true,
    })

    expect(agent.listTools().some((t) => t.name === 'plugin.ext.demo-tool.ping')).toBe(true)

    ctx.sandboxHost.circuitBreak('ext.demo-tool', 'test disable')
    expect(agent.listTools().some((t) => t.name === 'plugin.ext.demo-tool.ping')).toBe(false)

    await ctx.fiber.dispose()
  })
})

describe('Phase 9.3: Absorbed widget.* pipeline tools', () => {
  it('runs widget.create with JIT + trial-mount + 3-attempt self-healing and refuses sourceless modify', async () => {
    const { ctx, llm, agent } = await createAgentEnv()
    await agent.updateConfig({ approvalPolicy: 'trusted' })

    let llmCalls = 0
    const origChat = llm.chat.bind(llm)
    ;(llm as any).chat = async () => {
      llmCalls += 1
      if (llmCalls === 1) {
        return JSON.stringify({
          manifest: {
            id: 'ai.widget.agent-heal',
            name: '智体自愈挂件',
            version: '1.0.0',
            tier: 1,
            mountMode: 'canvas-widget',
            defaultRect: { x: 40, y: 80, w: 300, h: 200 },
            permissions: [],
          },
          sourceTsx: 'import React from "react"; export default function Bad() { return <div>oops',
        })
      }
      return JSON.stringify({
        manifest: {
          id: 'ai.widget.agent-heal',
          name: '智体自愈挂件',
          version: '1.0.0',
          tier: 1,
          mountMode: 'canvas-widget',
          defaultRect: { x: 40, y: 80, w: 300, h: 200 },
          permissions: [],
        },
        sourceTsx: 'import React from "react"; export default function Ok() { return <div>OK</div>; }',
      })
    }

    let trialCount = 0
    agent.setTrialRunner(async () => {
      trialCount += 1
      return trialCount === 1 ? { ok: false, message: 'runtime boom', phase: 'render' } : { ok: true }
    })

    const created = await agent.widgetPipeline.generatePlugin({ prompt: '做一个智体挂件' })
    expect(created.ok).toBe(true)
    expect(created.healed).toBe(true)
    expect(created.attempts).toBe(3)

    // Modify works via pipeline tool
    ;(llm as any).chat = origChat
    agent.setTrialRunner(async () => ({ ok: true }))
    const src = await agent.widgetPipeline.getPluginSource('ai.widget.agent-heal')
    expect(src?.sourceTsx).toContain('OK')

    // Sourceless prebuilt plugin refuses modification
    await ctx.sandboxHost.registerPlugin({
      manifest: {
        id: 'community.no-src',
        name: 'No Source',
        version: '1.0.0',
        tier: 1,
        buildMode: 'prebuilt-bundle',
        mountMode: 'canvas-widget',
        defaultRect: { x: 0, y: 0, w: 200, h: 200 },
        permissions: [],
      },
      sourceTsx: '',
      bundleJs: 'export default () => null',
      source: 'dynamic',
      enabled: true,
    })
    const refused = await agent.widgetPipeline.modifyPlugin({
      pluginId: 'community.no-src',
      instruction: '改配色',
    })
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatch(/sourceTsx/)

    await ctx.fiber.dispose()
  })
})

describe('Phase 9.4: Session persistence, context compression & transparent memory', () => {
  it('persists multi-sessions, compresses old turns without losing raw history, and supports memory CRUD', async () => {
    const { ctx, agent, userdataDir } = await createAgentEnv()
    const s1 = await agent.createSession({ title: '会话一' })
    const s2 = await agent.createSession({ title: '会话二' })
    await agent.pinSession(s1.id, true)
    await agent.renameSession(s2.id, '重构规划')

    const sessions = await agent.listSessions()
    expect(sessions[0].id).toBe(s1.id)
    expect(sessions[0].pinned).toBe(true)
    expect(sessions[1].title).toBe('重构规划')

    // Append enough text to trigger summary checkpoint under a small budget
    for (let i = 0; i < 10; i++) {
      await agent.sessionStore.appendMessage(s1.id, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `第 ${i} 轮测试消息 ` + 'A'.repeat(200),
      })
    }
    const modelCtx = await agent.sessionStore.prepareModelContext(s1.id, 1000)
    expect(modelCtx[0].role).toBe('system')
    expect(modelCtx[0].content).toContain('历史对话摘要检查点')

    const persisted = await agent.getSession(s1.id)
    // All 10 original raw messages remain intact plus the appended summary checkpoint
    expect(persisted?.messages.filter((m) => m.kind !== 'summary').length).toBe(10)
    expect(persisted?.messages.some((m) => m.kind === 'summary')).toBe(true)

    // Verify files live under userdata/agent/sessions/
    const rawFile = await fsp.readFile(path.join(userdataDir, 'agent', 'sessions', `${s1.id}.json`), 'utf8')
    expect(rawFile).toContain('第 0 轮测试消息')

    // Delete session removes file & index entry
    expect(await agent.deleteSession(s2.id)).toBe(true)
    expect(await agent.getSession(s2.id)).toBeNull()

    // Memory CRUD + recall
    const mem = await agent.addMemory('偏好在副屏打开 Chrome，主屏使用 Dwindle 平铺', ['layout', 'chrome'], s1.id)
    expect(mem.sourceSessionId).toBe(s1.id)
    const recalled = await agent.sessionStore.recall('副屏 Chrome')
    expect(recalled[0]?.id).toBe(mem.id)
    await agent.updateMemory(mem.id, { text: '偏好主屏 Dwindle，副屏放浏览器与终端' })
    expect((await agent.listMemories())[0].text).toContain('终端')
    expect(await agent.deleteMemory(mem.id)).toBe(true)
    expect(await agent.listMemories()).toEqual([])

    await ctx.fiber.dispose()
  })
})

describe('Phase 9.5: MCP Client Manager & External Runtime Adapter', () => {
  it('discovers MCP tools, applies env expansion and risk overrides, calls tools, and closes transports on emergency stop', async () => {
    const { ctx, agent } = await createAgentEnv()
    process.env.TEST_MCP_KEY = 'secret-123'

    let capturedUrl = ''
    let capturedHeaders: Record<string, string> | undefined
    const closeSpy = vi.fn(async () => undefined)
    const transportCloseSpy = vi.fn(async () => undefined)
    const callToolSpy = vi.fn(async (params: { name: string; arguments?: Record<string, unknown> }) => ({
      content: [{ type: 'text', text: `called:${params.name}:${params.arguments?.q}` }],
    }))

    agent.setMcpClientFactoryForTesting((_id, cfg) => {
      capturedUrl = expandEnvPlaceholders(cfg.url ?? '', process.env)
      capturedHeaders = Object.fromEntries(
        Object.entries(cfg.headers ?? {}).map(([k, v]) => [k, expandEnvPlaceholders(v, process.env)])
      )
      return {
        client: {
          connect: async () => undefined,
          listTools: async () => ({
            tools: [
              {
                name: 'search',
                description: 'Search docs',
                inputSchema: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } },
              },
              {
                name: 'purge',
                description: 'Delete records',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          }),
          callTool: callToolSpy,
          close: closeSpy,
        },
        transport: {
          pid: 4242,
          close: transportCloseSpy,
        },
      }
    })

    await agent.updateConfig({
      mcpServers: {
        docs: {
          transport: 'streamable-http',
          enabled: true,
          url: 'https://example.com/mcp',
          headers: { Authorization: 'Bearer ${TEST_MCP_KEY}' },
          defaultRisk: 'read',
          toolRisks: { purge: 'dangerous' },
        },
      },
    })

    const health = await agent.reloadMcpServers()
    expect(capturedUrl).toBe('https://example.com/mcp')
    expect(capturedHeaders?.Authorization).toBe('Bearer secret-123')
    expect(health[0]).toMatchObject({ serverId: 'docs', status: 'connected', toolCount: 2, pid: 4242 })

    const tools = agent.listTools()
    expect(tools.find((t) => t.name === 'mcp.docs.search')?.risk).toBe('read')
    expect(tools.find((t) => t.name === 'mcp.docs.purge')?.risk).toBe('dangerous')

    const searchTool = agent.toolRegistry.get('mcp.docs.search')!
    const callRes = await searchTool.execute(
      { q: 'cordis' },
      {
        sessionId: 's',
        runId: 'r',
        signal: new AbortController().signal,
        emitProgress: () => undefined,
      }
    )
    expect(callToolSpy).toHaveBeenCalledWith({ name: 'search', arguments: { q: 'cordis' } })
    expect(JSON.stringify(callRes)).toContain('called:search:cordis')

    // Emergency stop shuts down MCP client/transport and removes mcp.* tools
    await agent.emergencyStopAndCleanup()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(transportCloseSpy).toHaveBeenCalledTimes(1)
    expect(agent.listTools().some((t) => t.name.startsWith('mcp.'))).toBe(false)

    delete process.env.TEST_MCP_KEY
    await ctx.fiber.dispose()
  })

  it('forwards external runtime events, supports cancel, and returns fallback hint when unavailable', async () => {
    const { ctx, agent } = await createAgentEnv()

    // Default disabled Paseo bridge emits run-error with fallbackRuntimeId: 'builtin'
    const fallbackSession = await agent.createSession({ title: 'paseo-test', runtimeId: 'paseo' })
    const fallbackPromise = new Promise<AgentEvent[]>((resolve, reject) => {
      const collected: AgentEvent[] = []
      const timer = setTimeout(() => {
        dispose()
        reject(new Error('Timed out waiting for paseo fallback run-error'))
      }, 10000)
      const dispose = ctx.on('agent:event', (ev) => {
        if (ev.sessionId !== fallbackSession.id) return
        collected.push(ev)
        if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
          clearTimeout(timer)
          dispose()
          resolve(collected)
        }
      })
    })
    await agent.sendMessage({ sessionId: fallbackSession.id, prompt: 'hi paseo', runtimeId: 'paseo' })
    const fallbackEvs = await fallbackPromise
    const errEv = fallbackEvs.find((e) => e.type === 'run-error')
    expect(errEv?.type === 'run-error' ? errEv.fallbackRuntimeId : undefined).toBe('builtin')

    // Custom mock external runtime streams events and honors cancel
    const cancelSpy = vi.fn(async () => undefined)
    const adapter: AgentRuntimeAdapter = {
      id: 'mock-ext',
      label: 'Mock External',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit, signal) => {
        emit({ type: 'text-delta', sessionId: req.sessionId, runId: req.runId, delta: '外部流式输出', ts: Date.now() })
        if (req.prompt === 'hang') {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          emit({ type: 'run-cancelled', sessionId: req.sessionId, runId: req.runId, runtimeId: 'mock-ext', ts: Date.now() })
          return
        }
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'mock-ext',
          finalText: '外部流式输出',
          steps: 1,
          ts: Date.now(),
        })
      },
      cancel: cancelSpy,
    }
    const unreg = agent.registerRuntime(adapter)

    const okRes = await sendAndWait(ctx, agent, { prompt: 'hello', runtimeId: 'mock-ext' })
    expect(okRes.events.some((e) => e.type === 'text-delta' && e.delta === '外部流式输出')).toBe(true)
    expect(okRes.events.some((e) => e.type === 'run-done')).toBe(true)

    const hangRun = await agent.sendMessage({ prompt: 'hang', runtimeId: 'mock-ext' })
    const cancelledPromise = waitForRunEnd(ctx, hangRun.runId)
    await agent.cancelRun(hangRun.runId)
    const cancelEvs = await cancelledPromise
    expect(cancelSpy).toHaveBeenCalledWith(hangRun.runId)
    expect(cancelEvs.some((e) => e.type === 'run-cancelled')).toBe(true)

    unreg()
    await ctx.fiber.dispose()
  })

  it('exposes agent.getPluginSource / agent.reportTrialResult RPCs and removes legacy aiCreator service & config', async () => {
    const { ctx } = await createAgentEnv()
    const methods = ctx.gateway.listMethods()
    expect(methods).toContain('agent.getPluginSource')
    expect(methods).toContain('agent.reportTrialResult')
    expect(methods).not.toContain('ai.generatePlugin')
    expect(ctx.get('aiCreator' as never)).toBeUndefined()

    const merged = await ctx.configPatch.getMerged()
    expect(merged.plugins['plugin-agent']?.enabled).toBe(true)
    expect(merged.plugins['plugin-ai-creator']).toBeUndefined()

    await ctx.fiber.dispose()
  })

  it('supports adding, activating, and deleting custom LLM providers with fallback to mock-demo', async () => {
    const { ctx, llm } = await createAgentEnv()
    const created = await llm.upsertProvider({
      id: 'my-gateway',
      provider: 'custom',
      label: '公司自建网关',
      baseUrl: 'https://llm.internal.example/v1',
      model: 'qwen-max',
      apiKey: 'sk-custom',
    })
    expect(created.id).toBe('my-gateway')
    expect(created.hasApiKey).toBe(true)
    expect(llm.listProviders().some((p) => p.id === 'my-gateway')).toBe(true)

    await llm.setActiveProvider('my-gateway')
    expect(llm.getActiveProvider().id).toBe('my-gateway')

    // Refuses deleting mock-demo
    await expect(llm.deleteProvider('mock-demo')).rejects.toThrow(/mock-demo/)

    // Deleting active custom provider falls back cleanly to mock-demo
    expect(await llm.deleteProvider('my-gateway')).toBe(true)
    expect(llm.listProviders().some((p) => p.id === 'my-gateway')).toBe(false)
    expect(llm.getActiveProvider().id).toBe('mock-demo')

    await ctx.fiber.dispose()
  })

  it('connects ACP runtime via @agentclientprotocol/sdk adapter, streams updates, bridges permissions, tests connection, and cleans up', async () => {
    const { ctx, agent } = await createAgentEnv()
    let capturedHandlers: AcpHandlers | null = null
    const closeSpy = vi.fn()
    const notifySpy = vi.fn(async () => undefined)
    let permissionOutcome: unknown = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      capturedHandlers = handlers
      return {
        pid: 8899,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'MockOpenCode', version: '1.2.3' },
            } as never
          }
          if (method === 'session/new') {
            return { sessionId: 'acp-ses-1' } as never
          }
          if (method === 'session/prompt') {
            const p = params as { sessionId: string }
            capturedHandlers?.onSessionUpdate({
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: '正在分析项目...' },
              },
            } as never)
            capturedHandlers?.onSessionUpdate({
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-acp-1',
                title: 'Read README',
                name: 'read_file',
                rawInput: { path: 'README.md' },
              },
            } as never)
            permissionOutcome = await capturedHandlers?.onPermissionRequest({
              sessionId: p.sessionId,
              toolCall: { toolCallId: 'tc-acp-1', title: 'Read README', name: 'read_file' },
              options: [
                { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'opt-deny', name: 'Reject', kind: 'reject_once' },
              ],
            } as never)
            capturedHandlers?.onSessionUpdate({
              sessionId: p.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: '已通过 ACP 读取完成。' },
              },
            } as never)
            return { stopReason: 'end_turn' } as never
          }
          throw new Error(`Unexpected ACP method: ${method}`)
        },
        notify: notifySpy,
        close: closeSpy,
      }
    })

    await agent.updateConfig({
      externalRuntimes: {
        'custom-acp': {
          enabled: true,
          protocol: 'acp',
          label: 'Mock OpenCode ACP',
          command: 'opencode',
          args: ['acp'],
        },
      },
    })

    const probe = await agent.testAcpRuntime('custom-acp')
    expect(probe).toEqual({
      ok: true,
      agentName: 'MockOpenCode',
      agentVersion: '1.2.3',
      protocolVersion: 1,
    })

    ctx.on('agent:event', (ev) => {
      if (ev.type === 'approval-required' && ev.approval.source === 'acp') {
        agent.respondApproval(ev.approval.approvalId, 'allow-once')
      }
    })

    const res = await sendAndWait(ctx, agent, {
      prompt: 'read README via ACP',
      runtimeId: 'custom-acp',
    })
    expect(res.events.some((e) => e.type === 'reasoning-delta' && e.delta.includes('分析'))).toBe(true)
    expect(res.events.some((e) => e.type === 'tool-call' && e.toolCall.source === 'acp')).toBe(true)
    expect(res.events.some((e) => e.type === 'text-delta' && e.delta.includes('ACP 读取完成'))).toBe(true)
    expect(permissionOutcome).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow' } })

    await agent.emergencyStopAndCleanup()
    expect(closeSpy).toHaveBeenCalled()

    await ctx.fiber.dispose()
  })

  it('includes opencode, agy, dsh default ACP agents, toggles enabled state, and lists/selects ACP models', async () => {
    const { ctx, agent } = await createAgentEnv()
    const cfg = await agent.getConfig()
    expect(cfg.externalRuntimes.opencode).toMatchObject({
      enabled: false,
      protocol: 'acp',
      command: 'opencode',
      args: ['acp'],
    })
    expect(cfg.externalRuntimes.agy).toMatchObject({
      enabled: false,
      protocol: 'acp',
      command: 'agy',
      args: ['acp'],
    })
    expect(cfg.externalRuntimes.dsh).toMatchObject({
      enabled: false,
      protocol: 'acp',
      command: 'dsh',
      args: ['--profile', 'acp'],
    })

    const initialRuntimes = await agent.listRuntimes()
    expect(initialRuntimes.some((r) => r.id === 'opencode' && !r.enabled)).toBe(true)
    expect(initialRuntimes.some((r) => r.id === 'agy' && !r.enabled)).toBe(true)
    expect(initialRuntimes.some((r) => r.id === 'dsh' && !r.enabled)).toBe(true)

    const setConfigCalls: unknown[] = []
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => ({
      pid: 9900,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: 'MockOpenCode', version: '2.0.0' } } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'acp-m-1',
            configOptions: [
              {
                id: 'model-select',
                category: 'model',
                type: 'select',
                options: [
                  { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
                  {
                    group: 'OpenAI',
                    options: [{ value: 'gpt-4.1', name: 'GPT-4.1' }],
                  },
                ],
              },
            ],
            models: {
              availableModels: [{ modelId: 'legacy-model', name: 'Legacy Model' }],
            },
          } as never
        }
        if (method === 'session/set_config_option') {
          setConfigCalls.push(params)
          return {} as never
        }
        if (method === 'session/prompt') {
          const p = params as { sessionId: string }
          handlers.onSessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'ACP search ok' },
            },
          } as never)
          return { stopReason: 'end_turn' } as never
        }
        throw new Error(`Unexpected method ${method}`)
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    // Toggle opencode on
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })
    const toggledRuntimes = await agent.listRuntimes()
    expect(toggledRuntimes.find((r) => r.id === 'opencode')?.enabled).toBe(true)

    const listed = await agent.listModelsForProvider('acp', 'opencode', { refresh: true })
    expect(listed.source).toBe('acp')
    expect(listed.models).toEqual([
      { id: 'claude-sonnet-4', label: 'Claude Sonnet 4' },
      { id: 'gpt-4.1', label: 'GPT-4.1' },
      { id: 'legacy-model', label: 'Legacy Model' },
    ])

    // Bind searchAgent to ACP opencode + gpt-4.1 and verify sendMessage({ role: 'search' })
    await agent.updateConfig({
      agents: {
        searchAgent: {
          providerKind: 'acp',
          providerId: 'opencode',
          modelId: 'gpt-4.1',
        },
      },
    })
    const acpSearchRes = await sendAndWait(ctx, agent, {
      prompt: '搜索 ACP 测试',
      role: 'search',
    } as never)
    expect(acpSearchRes.events.some((e) => e.type === 'text-delta' && e.delta === 'ACP search ok')).toBe(true)
    expect(setConfigCalls).toEqual([
      { sessionId: 'acp-m-1', configId: 'model-select', value: 'gpt-4.1' },
    ])

    // A thinking effort on the binding is forwarded to the ACP agent and wins over a stale
    // per-message value; `default` means "model default" and sends nothing.
    await agent.updateConfig({
      agents: {
        searchAgent: {
          providerKind: 'acp',
          providerId: 'opencode',
          modelId: 'gpt-4.1',
          reasoningEffort: 'high',
        },
      },
    })
    await sendAndWait(ctx, agent, {
      prompt: '搜索 ACP 思考强度测试',
      role: 'search',
      reasoningEffort: 'low',
    } as never)
    expect(setConfigCalls.slice(1)).toEqual([
      { sessionId: 'acp-m-1', configId: 'model-select', value: 'gpt-4.1' },
      { sessionId: 'acp-m-1', configId: 'reasoning_effort', value: 'high' },
    ])

    await agent.updateConfig({
      agents: {
        searchAgent: {
          providerKind: 'acp',
          providerId: 'opencode',
          modelId: 'gpt-4.1',
          reasoningEffort: 'default',
        },
      },
    })
    await sendAndWait(ctx, agent, {
      prompt: '搜索 ACP 默认思考强度测试',
      role: 'search',
      reasoningEffort: 'low',
    } as never)
    expect(setConfigCalls.slice(3)).toEqual([
      { sessionId: 'acp-m-1', configId: 'model-select', value: 'gpt-4.1' },
    ])

    await ctx.fiber.dispose()
  })

  it('supports multi-protocol model discovery, default provider tombstone deletion, and LLM searchAgent routing', async () => {
    const { ctx, llm, agent } = await createAgentEnv()
    const capturedCalls: Array<{ url: string; headers: Record<string, string> }> = []

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        capturedCalls.push({ url, headers })
        if (url.includes('generativelanguage.googleapis.com')) {
          return new Response(
            JSON.stringify({
              models: [
                { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
                { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes('api.anthropic.com')) {
          return new Response(
            JSON.stringify({
              data: [{ id: 'claude-sonnet-4-20250514', display_name: 'Claude Sonnet 4' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url.includes('fail.example')) {
          return new Response('unauthorized', { status: 401 })
        }
        return new Response(
          JSON.stringify({
            data: [{ id: 'custom-model-a' }, { id: 'custom-model-b', name: 'Model B' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      })
    )

    // OpenAI compatible discovery
    const oaRes = await llm.discoverModels({
      api: 'openai-completions',
      baseUrl: 'https://proxy.example/v1/',
      apiKey: 'sk-oa',
    })
    expect(oaRes).toEqual({
      source: 'endpoint',
      models: [
        { id: 'custom-model-a', label: 'custom-model-a' },
        { id: 'custom-model-b', label: 'Model B' },
      ],
    })
    expect(capturedCalls.at(-1)?.headers.Authorization).toBe('Bearer sk-oa')
    expect(capturedCalls.at(-1)?.url).toBe('https://proxy.example/v1/models')

    // Anthropic discovery headers
    const anRes = await llm.discoverModels({
      api: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKey: 'sk-ant',
    })
    expect(anRes.source).toBe('endpoint')
    expect(anRes.models[0]).toEqual({ id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' })
    expect(capturedCalls.at(-1)?.headers['x-api-key']).toBe('sk-ant')
    expect(capturedCalls.at(-1)?.headers['anthropic-version']).toBe('2023-06-01')

    // Gemini discovery strips models/ prefix
    const gmRes = await llm.discoverModels({
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'sk-gem',
    })
    expect(gmRes.source).toBe('endpoint')
    expect(gmRes.models[0]).toEqual({ id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' })
    expect(capturedCalls.at(-1)?.headers['x-goog-api-key']).toBe('sk-gem')

    // Remote provider without key returns catalog immediately without calling fetch
    await llm.upsertProvider({
      id: 'deepseek',
      provider: 'deepseek',
      api: 'openai-completions',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
    })
    const fetchCountBefore = capturedCalls.length
    const catalogRes = await llm.listProviderModels('deepseek')
    expect(catalogRes.source).toBe('catalog')
    expect(catalogRes.models.some((m) => m.id === 'deepseek-chat')).toBe(true)
    expect(capturedCalls.length).toBe(fetchCountBefore)

    // HTTP error falls back gracefully
    const failRes = await llm.discoverModels({
      api: 'openai-completions',
      baseUrl: 'https://fail.example/v1',
      apiKey: 'bad',
      providerId: 'deepseek',
    })
    expect(failRes.source).toBe('catalog')
    expect(failRes.error).toContain('401')

    // Upsert multi-protocol custom provider & route searchAgent to it
    await llm.upsertProvider({
      id: 'corp-claude',
      provider: 'anthropic',
      api: 'anthropic-messages',
      label: 'Corp Claude',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-20250514',
      models: [{ id: 'claude-sonnet-4-20250514', label: 'Claude Sonnet 4' }],
      apiKey: 'sk-corp',
    })

    const observedRoute: Array<{ providerId: string; modelId: string }> = []
    llm.setModelFactoryForTesting((provider, modelId) => {
      observedRoute.push({ providerId: provider.id, modelId })
      return new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'text-start', id: 't1' },
              { type: 'text-delta', id: 't1', delta: 'LLM search routed ok' },
              { type: 'text-end', id: 't1' },
              { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage(3, 3) },
            ],
          }),
        }),
      })
    })

    await agent.updateConfig({
      agents: {
        searchAgent: {
          providerKind: 'llm',
          providerId: 'corp-claude',
          modelId: 'claude-sonnet-4-20250514',
        },
      },
    })
    const llmSearchRes = await sendAndWait(ctx, agent, {
      prompt: '搜索 LLM 路由测试',
      role: 'search',
    } as never)
    expect(llmSearchRes.events.some((e) => e.type === 'text-delta' && e.delta === 'LLM search routed ok')).toBe(true)
    expect(observedRoute).toEqual([{ providerId: 'corp-claude', modelId: 'claude-sonnet-4-20250514' }])

    // Custom provider deletion removes entry cleanly, and re-upsert restores it
    await llm.upsertProvider({
      id: 'ollama',
      provider: 'ollama',
      api: 'openai-completions',
      label: 'Ollama 本地模型',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen2.5-coder:7b',
    })
    expect(await llm.deleteProvider('ollama')).toBe(true)
    expect(llm.listProviders().some((p) => p.id === 'ollama')).toBe(false)
    const mergedAfterDelete = await ctx.configPatch.getMerged()
    expect(mergedAfterDelete.llmProviders.ollama).toBeUndefined()
    // Emit patch change to force syncFromConfig
    ctx.emit('config:patch-changed', {})
    await new Promise((r) => setTimeout(r, 20))
    expect(llm.listProviders().some((p) => p.id === 'ollama')).toBe(false)

    await llm.upsertProvider({
      id: 'ollama',
      provider: 'ollama',
      api: 'openai-completions',
      label: 'Ollama 本地模型',
      baseUrl: 'http://localhost:11434/v1',
      model: 'qwen3:8b',
    })
    expect(llm.listProviders().some((p) => p.id === 'ollama' && p.model === 'qwen3:8b')).toBe(true)

    await ctx.fiber.dispose()
  })

  it('migrates legacy opencode-acp entry into opencode and preserves customized opencode-acp', async () => {
    const { ctx, agent } = await createAgentEnv()

    // 1) Legacy default entry persisted in desk.patch.yml without explicit opencode entry
    await ctx.configPatch.applyPatch((cur) => {
      cur.agent = {
        externalRuntimes: {
          'opencode-acp': {
            enabled: true,
            protocol: 'acp',
            label: 'OpenCode (ACP)',
            command: 'opencode',
            args: ['acp'],
          },
        },
        agents: {
          searchAgent: {
            providerKind: 'acp',
            providerId: 'opencode-acp',
            modelId: 'default',
          },
        },
      }
      return cur
    })

    const cfg = await agent.getConfig()
    expect(cfg.externalRuntimes['opencode-acp']).toBeUndefined()
    expect(cfg.externalRuntimes.opencode?.enabled).toBe(true)
    expect(cfg.agents?.searchAgent).toEqual({
      providerKind: 'acp',
      providerId: 'opencode',
      modelId: 'default',
    })

    const runtimes = await agent.listRuntimes()
    expect(runtimes.some((r) => r.id === 'opencode-acp')).toBe(false)
    expect(runtimes.some((r) => r.id === 'opencode' && r.enabled)).toBe(true)

    // Saving config cleans legacy opencode-acp out of desk.patch.yml without mutating caller patch
    await agent.updateConfig({ approvalPolicy: 'balanced' })
    const rawPatchAfterPolicy = await ctx.configPatch.getPatch()
    expect(rawPatchAfterPolicy.agent?.externalRuntimes?.['opencode-acp']).toBeUndefined()

    const callerPatch = {
      externalRuntimes: {
        ...cfg.externalRuntimes,
        'opencode-acp': {
          enabled: true,
          protocol: 'acp' as const,
          label: 'OpenCode (ACP)',
          command: 'opencode',
          args: ['acp'],
        },
      },
    }
    await agent.updateConfig(callerPatch)
    const rawPatch = await ctx.configPatch.getPatch()
    expect(rawPatch.agent?.externalRuntimes?.['opencode-acp']).toBeUndefined()
    expect(callerPatch.externalRuntimes['opencode-acp']).toBeDefined()

    // 2) Customized opencode-acp entry (custom cwd / command) must be preserved
    const customExternal = {
      ...cfg.externalRuntimes,
      'opencode-acp': {
        enabled: true,
        protocol: 'acp' as const,
        label: 'My Custom OpenCode',
        command: 'opencode',
        args: ['acp'],
        cwd: 'E:/custom/repo',
      },
    }
    await agent.updateConfig({ externalRuntimes: customExternal })
    const cfgCustom = await agent.getConfig()
    expect(cfgCustom.externalRuntimes['opencode-acp']).toMatchObject({
      label: 'My Custom OpenCode',
      cwd: 'E:/custom/repo',
    })
    expect(customExternal['opencode-acp']).toBeDefined()

    await ctx.fiber.dispose()
  })

  it('keeps only disabled mock-demo by default and forwards reasoningEffort to AI SDK and ACP', async () => {
    const { ctx, llm, agent } = await createAgentEnv()
    const defaultProviders = llm.listProviders()
    expect(defaultProviders.map((p) => p.id)).toEqual(['mock-demo'])
    expect(defaultProviders[0].enabled).toBe(false)

    // 1) AI SDK streamText receives `reasoning` only when reasoningEffort is explicit (not 'default')
    const observedReasoning: Array<unknown> = []
    llm.setModelFactoryForTesting(() =>
      new MockLanguageModelV4({
        doStream: async (options) => {
          observedReasoning.push(options.reasoning)
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'ok' },
                { type: 'text-end', id: 't1' },
                { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: makeUsage(2, 2) },
              ],
            }),
          }
        },
      })
    )
    await llm.chatStream({ messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'high' }, {})
    await llm.chatStream({ messages: [{ role: 'user', content: 'hi' }], reasoningEffort: 'default' }, {})
    expect(observedReasoning).toEqual(['high', undefined])

    // 2) ACP extracts thought_level options and forwards reasoningEffort via session/set_config_option
    const setConfigCalls: unknown[] = []
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => ({
      pid: 7777,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: 'MockDSH', version: '0.1.0' } } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'acp-r-1',
            configOptions: [
              {
                id: 'model',
                category: 'model',
                type: 'select',
                options: [{ value: 'deepseek-v4', name: 'DeepSeek V4' }],
              },
              {
                id: 'reasoning_effort',
                category: 'thought_level',
                type: 'select',
                currentValue: 'medium',
                options: [
                  { value: 'low', name: 'Low', description: 'Faster' },
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High', description: 'Deeper' },
                ],
              },
            ],
          } as never
        }
        if (method === 'session/set_config_option') {
          setConfigCalls.push(params)
          return {} as never
        }
        if (method === 'session/prompt') {
          const p = params as { sessionId: string }
          handlers.onSessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'reasoning ok' },
            },
          } as never)
          return { stopReason: 'end_turn' } as never
        }
        throw new Error(`Unexpected method ${method}`)
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        dsh: { ...cfg.externalRuntimes.dsh, enabled: true },
      },
    })
    const meta = await agent.listModelsForProvider('acp', 'dsh', { refresh: true })
    expect(meta.currentReasoning).toBe('medium')
    expect(meta.reasoningOptions).toEqual([
      { id: 'low', label: 'Low', desc: 'Faster' },
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High', desc: 'Deeper' },
    ])

    await sendAndWait(ctx, agent, {
      prompt: 'test reasoning effort',
      runtimeId: 'dsh',
      reasoningEffort: 'high',
    } as never)
    expect(setConfigCalls).toEqual([
      { sessionId: 'acp-r-1', configId: 'reasoning_effort', value: 'high' },
    ])

    await ctx.fiber.dispose()
  })

  it('reports thought levels for the selected ACP model and follows config_option_update', async () => {
    const { ctx, agent } = await createAgentEnv()
    const setConfigCalls: unknown[] = []

    const modelOption = (current: string) => ({
      configId: 'model',
      category: 'model',
      type: 'select',
      currentValue: current,
      options: [
        { value: 'fast', name: 'Fast' },
        { value: 'deep', name: 'Deep' },
      ],
    })

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => ({
      pid: 8888,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: 'MockProbe', version: '0.1.0' } } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'acp-p-1',
            configOptions: [
              modelOption('fast'),
              // No category: detection must fall back to the configId.
              {
                configId: 'thought_level',
                type: 'select',
                currentValue: 'low',
                options: [{ value: 'low', name: 'Low' }],
              },
            ],
          } as never
        }
        if (method === 'session/set_config_option') {
          setConfigCalls.push(params)
          const { value } = params as { value: string }
          return {
            configOptions: [
              modelOption(value),
              {
                configId: 'thought_level',
                type: 'select',
                currentValue: 'high',
                options: [
                  { value: 'medium', name: 'Medium' },
                  { value: 'high', name: 'High' },
                ],
              },
            ],
          } as never
        }
        if (method === 'session/prompt') {
          const p = params as { sessionId: string }
          handlers.onSessionUpdate({
            sessionId: p.sessionId,
            update: {
              sessionUpdate: 'config_option_update',
              configOptions: [
                {
                  configId: 'thought_level',
                  type: 'select',
                  currentValue: 'max',
                  options: [{ value: 'max', name: 'Max' }],
                },
              ],
            },
          } as never)
          return { stopReason: 'end_turn' } as never
        }
        throw new Error(`Unexpected method ${method}`)
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })

    // Default model: one thought level, detected through `configId` alone.
    const base = await agent.listModelsForProvider('acp', 'opencode')
    expect(base.reasoningOptions).toEqual([{ id: 'low', label: 'Low' }])
    expect(base.currentReasoning).toBe('low')

    // Selected model: applying it to the probe session returns that model's own list.
    const deep = await agent.listModelsForProvider('acp', 'opencode', { modelId: 'deep' })
    expect(setConfigCalls).toEqual([{ sessionId: 'acp-p-1', configId: 'model', value: 'deep' }])
    expect(deep.reasoningOptions).toEqual([
      { id: 'medium', label: 'Medium' },
      { id: 'high', label: 'High' },
    ])
    expect(deep.currentReasoning).toBe('high')

    // The list is cached for that model: asking again does not touch the agent.
    const cached = await agent.listModelsForProvider('acp', 'opencode', { modelId: 'deep' })
    expect(setConfigCalls).toHaveLength(1)
    expect(cached.reasoningOptions).toEqual(deep.reasoningOptions)

    // A config_option_update notification replaces the list.
    await sendAndWait(ctx, agent, { prompt: '通知更新思考强度', runtimeId: 'opencode' } as never)
    const afterUpdate = await agent.listModelsForProvider('acp', 'opencode')
    expect(afterUpdate.reasoningOptions).toEqual([{ id: 'max', label: 'Max' }])
    expect(afterUpdate.currentReasoning).toBe('max')

    await ctx.fiber.dispose()
  })

  it('preserves session/new models when session/set_config_option returns partial responses', async () => {
    const { ctx, agent } = await createAgentEnv()
    let mode: 'thought-only' | 'model-only' | 'empty' = 'thought-only'

    const modelOption = (current: string) => ({
      configId: 'model',
      category: 'model',
      type: 'select',
      currentValue: current,
      options: [
        { value: 'fast', name: 'Fast' },
        { value: 'deep', name: 'Deep' },
      ],
    })

    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 9999,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: 'MockPartial', version: '0.1.0' } } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'acp-partial-1',
            configOptions: [
              modelOption('fast'),
              {
                configId: 'thought_level',
                type: 'select',
                currentValue: 'low',
                options: [{ value: 'low', name: 'Low' }],
              },
            ],
          } as never
        }
        if (method === 'session/set_config_option') {
          const { value } = params as { value: string }
          if (mode === 'thought-only') {
            return {
              configOptions: [
                {
                  configId: 'thought_level',
                  type: 'select',
                  currentValue: 'high',
                  options: [{ value: 'high', name: 'High' }],
                },
              ],
            } as never
          }
          if (mode === 'model-only') {
            return { configOptions: [modelOption(value)] } as never
          }
          return {} as never
        }
        throw new Error(`Unexpected method ${method}`)
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })

    // 1. Response omits model option: keep session/new models, update thought levels.
    mode = 'thought-only'
    const thoughtOnly = await agent.listModelsForProvider('acp', 'opencode', {
      refresh: true,
      modelId: 'deep',
    })
    expect(thoughtOnly.source).toBe('acp')
    expect(thoughtOnly.models).toEqual([
      { id: 'fast', label: 'Fast' },
      { id: 'deep', label: 'Deep' },
    ])
    expect(thoughtOnly.reasoningOptions).toEqual([{ id: 'high', label: 'High' }])
    expect(thoughtOnly.currentReasoning).toBe('high')

    // 2. Response has configOptions array without thought_level: keep models, clear stale thought levels.
    mode = 'model-only'
    const modelOnly = await agent.listModelsForProvider('acp', 'opencode', {
      refresh: true,
      modelId: 'fast',
    })
    expect(modelOnly.source).toBe('acp')
    expect(modelOnly.models).toEqual([
      { id: 'fast', label: 'Fast' },
      { id: 'deep', label: 'Deep' },
    ])
    expect(modelOnly.reasoningOptions).toBeUndefined()

    // 3. Response has no configOptions array ({}): keep session/new models and reasoning options.
    mode = 'empty'
    const emptyResp = await agent.listModelsForProvider('acp', 'opencode', {
      refresh: true,
      modelId: 'deep',
    })
    expect(emptyResp.source).toBe('acp')
    expect(emptyResp.models).toEqual([
      { id: 'fast', label: 'Fast' },
      { id: 'deep', label: 'Deep' },
    ])
    expect(emptyResp.reasoningOptions).toEqual([{ id: 'low', label: 'Low' }])
    expect(emptyResp.currentReasoning).toBe('low')

    await ctx.fiber.dispose()
  })
})
