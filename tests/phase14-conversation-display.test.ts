import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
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
  AgentRouterService,
  AgentService,
  LlmRouterService,
  applyAgentEventToBlocks,
  buildConversationTurns,
  formatToolCallDisplay,
  stripWorkspaceCwdPrefix,
  summarizeWorkBlocks,
  toAiSdkMessages,
  toLlmMessages,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import {
  DEFAULT_SEARCH_ROUTER_ID,
  type AgentEvent,
  type AgentMessageBlock,
  type AgentSessionMessage,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmStreamCallbacks,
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

type MockLlmHandler = (
  req: LlmChatStreamRequest,
  callbacks: LlmStreamCallbacks,
  signal?: AbortSignal
) => Promise<LlmChatStreamResult>

async function createEnv(llmHandler?: MockLlmHandler) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p14-conv-'))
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
  new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)

  const mockLlm: LlmServiceContract = {
    chat: async () => 'ok',
    chatStream: async (req, cb, signal) => {
      if (llmHandler) return llmHandler(req, cb, signal)
      cb.onDelta?.('ok')
      return { content: 'ok', toolCalls: [], finishReason: 'stop' }
    },
    listProviders: () => [
      {
        id: 'mock-test',
        provider: 'custom',
        label: 'Mock',
        baseUrl: '',
        model: 'mock-v1',
        hasApiKey: false,
        enabled: true,
      },
    ],
    getActiveProvider: () => ({
      id: 'mock-test',
      provider: 'custom',
      label: 'Mock',
      baseUrl: '',
      model: 'mock-v1',
      hasApiKey: false,
      enabled: true,
    }),
    setActiveProvider: async () => mockLlm.getActiveProvider()!,
    upsertProvider: async (cfg) => ({ ...cfg, hasApiKey: false }),
    deleteProvider: async () => true,
    discoverModels: async () => ({ models: [], source: 'catalog' }),
    listProviderModels: async () => ({ models: [], source: 'catalog' }),
  }
  ctx.provide('llm', mockLlm)
  const agent = new AgentService(ctx)
  const agentRouter = new AgentRouterService(ctx)
  await agentRouter.listRouters()
  return { dir, ctx, agent, agentRouter }
}

function waitForRunTerminal(
  ctx: Context,
  runId: string,
  timeoutMs = 10000
): Promise<{ ev: AgentEvent; events: AgentEvent[] }> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    const timer = setTimeout(() => {
      dispose()
      reject(new Error(`Timed out waiting for run ${runId}`))
    }, timeoutMs)
    const dispose = ctx.on('agent:event', (ev) => {
      if (ev.runId !== runId) return
      events.push(ev)
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        clearTimeout(timer)
        dispose()
        resolve({ ev, events })
      }
    })
  })
}

describe('Phase 14: Conversation Timeline Model, Markdown & ACP Tool Display', () => {
  it('keeps interleaved thoughts separated, merges enhanced tool-call updates, and deduplicates progress', () => {
    let blocks: AgentMessageBlock[] = []
    const base = { sessionId: 's1', runId: 'r1' }

    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'reasoning-delta',
      delta: 'First thought.',
      ts: 1,
    })
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'tool-call',
      step: 1,
      toolCall: {
        id: 'tc-read',
        name: 'read',
        source: 'acp',
        risk: 'read',
        kind: 'read',
        args: {},
        status: 'running',
      },
      ts: 2,
    })
    // 同一工具原地补充 path/summary，不新增重复块
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'tool-call',
      step: 1,
      toolCall: {
        id: 'tc-read',
        name: 'read',
        source: 'acp',
        risk: 'read',
        kind: 'read',
        summary: 'E:/Project/superagent/README.md',
        args: { path: 'E:/Project/superagent/README.md' },
        status: 'running',
      },
      ts: 3,
    })
    // 重复进度自动去重
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'tool-progress',
      toolCallId: 'tc-read',
      toolName: 'read',
      message: 'loading...',
      ts: 4,
    })
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'tool-progress',
      toolCallId: 'tc-read',
      toolName: 'read',
      message: 'loading...',
      ts: 5,
    })
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'tool-result',
      step: 1,
      toolCallId: 'tc-read',
      toolName: 'read',
      ok: true,
      result: 'hello',
      durationMs: 42,
      ts: 6,
    })
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'reasoning-delta',
      delta: 'Second thought.',
      ts: 7,
    })
    blocks = applyAgentEventToBlocks(blocks, {
      ...base,
      type: 'text-delta',
      delta: 'Done!',
      ts: 8,
    })

    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toMatchObject({ kind: 'thought', text: 'First thought.' })
    expect(blocks[1]).toMatchObject({
      kind: 'tool-call',
      toolCall: {
        id: 'tc-read',
        summary: 'E:/Project/superagent/README.md',
        status: 'ok',
        durationMs: 42,
        progressMessages: ['loading...'],
      },
    })
    expect(blocks[2]).toMatchObject({ kind: 'thought', text: 'Second thought.' })
    expect(blocks[3]).toMatchObject({ kind: 'text', text: 'Done!' })
  })

  it('builds turns with work above final reply (including legacy messages) and formats display/summary labels', () => {
    expect(stripWorkspaceCwdPrefix('E:\\Project\\superagent\\src\\a.ts', 'e:/project/superagent')).toBe(
      'src/a.ts'
    )
    expect(stripWorkspaceCwdPrefix('/home/dev/repo/packages/a.ts', '/home/dev/repo/')).toBe(
      'packages/a.ts'
    )

    const legacyMessages: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: '查一下状态', createdAt: 100 },
      {
        id: 'a1',
        role: 'assistant',
        content: '这是最终回答',
        reasoning: '先思考一下',
        toolCalls: [
          {
            id: 't1',
            name: 'shell',
            source: 'acp',
            risk: 'mutate',
            args: { command: 'git status' },
            status: 'ok',
          },
          {
            id: 't2',
            name: 'read_file',
            source: 'acp',
            risk: 'read',
            args: { filePath: 'E:/repo/src/index.ts' },
            status: 'ok',
          },
          {
            id: 't3',
            name: 'edit_file',
            source: 'acp',
            risk: 'mutate',
            args: { filePath: 'E:/repo/src/app.ts' },
            status: 'ok',
          },
          {
            id: 't4',
            name: 'os.search_files',
            source: 'builtin',
            risk: 'read',
            args: { query: 'router' },
            status: 'ok',
          },
        ],
        createdAt: 200,
      },
    ]

    const entries = buildConversationTurns(legacyMessages)
    expect(entries).toHaveLength(1)
    const turn = entries[0]
    expect(turn.entryKind).toBe('turn')
    if (turn.entryKind === 'turn') {
      expect(turn.workBlocks.map((b) => b.kind)).toEqual([
        'thought',
        'tool-call',
        'tool-call',
        'tool-call',
        'tool-call',
      ])
      expect(turn.finalReplyBlocks).toHaveLength(1)
      expect(turn.finalReplyBlocks[0].text).toBe('这是最终回答')

      const summary = summarizeWorkBlocks(turn.workBlocks, 'E:/repo')
      expect(summary.label).toBe('编辑 1 个文件、执行 1 条命令、读取 1 个文件、搜索 1 次')

      const readDisp = formatToolCallDisplay(legacyMessages[1].toolCalls![1], 'E:/repo')
      expect(readDisp).toEqual({
        kind: 'read',
        displayName: '读取',
        summary: 'src/index.ts',
      })
      const shellDisp = formatToolCallDisplay(legacyMessages[1].toolCalls![0], 'E:/repo')
      expect(shellDisp).toEqual({
        kind: 'execute',
        displayName: 'Shell',
        summary: 'git status',
      })
    }
  })

  it('renders GFM headings, tables with alignment, blockquotes, lists, code fences, and blocks unsafe HTML/links', async () => {
    const mdModulePath: string = '../packages/builtin-plugins/src/plugin-agent/MarkdownMessage'
    const { MarkdownMessage, parseMarkdownBlocks } = (await import(mdModulePath)) as {
      MarkdownMessage: React.FC<{ content: string }>
      parseMarkdownBlocks: (markdown: string) => Array<{ type: string }>
    }

    const md = [
      '## 工作区概况',
      '',
      '| 会话 ID | 状态 | 数量 |',
      '| :--- | :---: | ---: |',
      '| `ses-1` | **空闲** | 3 |',
      '',
      '> 引用说明：详见 [文档](https://example.com) 或 [危险](javascript:alert(1))',
      '',
      '- [x] 已完成',
      '- [ ] 待办 *斜体* ~~删除~~',
      '',
      '1. 第一步',
      '2. 第二步',
      '',
      '---',
      '',
      '<script>alert(1)</script>',
      '',
      '```ts',
      'const x = 1',
    ].join('\n')

    const parsed = parseMarkdownBlocks(md)
    expect(parsed.some((b) => b.type === 'table')).toBe(true)
    expect(parsed.some((b) => b.type === 'blockquote')).toBe(true)
    expect(parsed.some((b) => b.type === 'code')).toBe(true)

    const html = renderToStaticMarkup(React.createElement(MarkdownMessage, { content: md }))
    expect(html).toContain('<h2')
    expect(html).toContain('<table')
    expect(html).toContain('<thead')
    expect(html).toContain('text-align:center')
    expect(html).toContain('text-align:right')
    expect(html).toContain('<blockquote')
    expect(html).toContain('type="checkbox"')
    expect(html).toContain('<ol')
    expect(html).toContain('<hr')
    expect(html).toContain('<strong')
    expect(html).toContain('<em')
    expect(html).toContain('<del')
    expect(html).toContain('href="https://example.com"')
    expect(html).not.toContain('href="javascript:')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html.replace(/<[^>]+>/g, '')).toContain('const x = 1')
  })

  it('merges ACP tool snapshots, deduplicates mirrored host MCP calls, persists ordered blocks, and updates builtin tool终态', async () => {
    const { ctx, agent, agentRouter } = await createEnv()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })

    // 1) ACP 快照合并 + 有序 blocks 持久化 + 宿主 MCP 镜像去重
    let capturedHandlers: AcpHandlers | null = null
    let lastMcpDecl: { url: string; headers: Array<{ name: string; value: string }> } | null = null
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      capturedHandlers = handlers
      return {
        pid: 9999,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { mcpCapabilities: { http: true } },
            } as never
          }
          if (method === 'session/new') {
            const p = params as {
              mcpServers?: Array<{ url: string; headers: Array<{ name: string; value: string }> }>
            }
            lastMcpDecl = p.mcpServers?.[0] ?? null
            return { sessionId: 'acp-snap-1' } as never
          }
          if (method === 'session/prompt') {
            const sid = 'acp-snap-1'
            // 第一段思考
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Thought 1.' },
              },
            } as never)
            // 先发空 read tool_call，再补 locations/kind/in_progress，再 completed
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-r1',
                title: 'read',
                rawInput: {},
              },
            } as never)
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-r1',
                kind: 'read',
                title: 'read',
                locations: [{ path: 'E:/repo/a.ts' }],
                status: 'in_progress',
              },
            } as never)
            await new Promise((r) => setTimeout(r, 15))
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-r1',
                status: 'completed',
                content: [{ type: 'content', content: { type: 'text', text: 'file-body' } }],
              },
            } as never)
            // 第二段思考
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Thought 2.' },
              },
            } as never)
            // ACP 发出镜像工具调用（必须被去重抑制）+ 真实调用 Loopback MCP 宿主工具
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-mirror-1',
                name: 'superagent-host_router__workspace__list',
                title: 'superagent-host_router__workspace__list',
                rawInput: {},
              },
            } as never)
            if (lastMcpDecl) {
              const hdrs: Record<string, string> = {}
              for (const h of lastMcpDecl.headers) hdrs[h.name] = h.value
              const transport = new StreamableHTTPClientTransport(new URL(lastMcpDecl.url), {
                requestInit: { headers: hdrs },
              })
              const client = new Client({ name: 'acp-mirror-test', version: '1.0.0' })
              await client.connect(transport)
              try {
                await client.callTool({ name: 'router__workspace__list', arguments: {} })
              } finally {
                await client.close().catch(() => undefined)
              }
            }
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-mirror-1',
                status: 'completed',
              },
            } as never)
            // 最终回复
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Final summary.' },
              },
            } as never)
            return { stopReason: 'end_turn' } as never
          }
          throw new Error(`Unexpected ${method}`)
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const rCfg = (await agentRouter.getRouter(DEFAULT_SEARCH_ROUTER_ID))!
    const rSes = await agent.createSession({
      sessionKind: 'router',
      routerId: rCfg.id,
      title: 'ACP Ordered Blocks',
    })
    const sendRes = await agent.sendMessage({
      sessionId: rSes.id,
      prompt: 'test ordering',
      runtimeId: 'opencode',
      internalRouterRun: {
        routerId: rCfg.id,
        systemPrompt: 'router',
        toolPolicy: rCfg.toolPolicy,
        maxSteps: 4,
        trustLevel: 'trusted-user',
        traceId: 'trace-p14',
        depth: 0,
        visitedRouterIds: [rCfg.id],
      },
    })
    const done = await waitForRunTerminal(ctx, sendRes.runId)
    expect(done.ev.type).toBe('run-done')
    // 镜像 tool-call 不得出现在事件流
    expect(
      done.events.some(
        (e) => e.type === 'tool-call' && e.toolCall.name.includes('superagent-host_')
      )
    ).toBe(false)
    // 不得把重复的裸标题 'read' 当作 tool-progress
    expect(
      done.events.some((e) => e.type === 'tool-progress' && e.message === 'read')
    ).toBe(false)

    const reloaded = await agent.getSession(rSes.id)
    const assistantMsg = reloaded?.messages.find((m) => m.role === 'assistant')
    expect(assistantMsg?.blocks).toBeDefined()
    const blocks = assistantMsg!.blocks!
    expect(blocks.map((b) => b.kind)).toEqual([
      'thought',
      'tool-call',
      'thought',
      'tool-call',
      'text',
    ])
    expect(blocks[0]).toMatchObject({ kind: 'thought', text: 'Thought 1.' })
    const readCall = (blocks[1] as Extract<AgentMessageBlock, { kind: 'tool-call' }>).toolCall
    expect(readCall.summary).toContain('a.ts')
    expect(readCall.risk).toBe('read')
    expect(readCall.durationMs).toBeGreaterThanOrEqual(0)
    expect(blocks[2]).toMatchObject({ kind: 'thought', text: 'Thought 2.' })
    const hostCall = (blocks[3] as Extract<AgentMessageBlock, { kind: 'tool-call' }>).toolCall
    expect(hostCall.name).toBe('router.workspace.list')
    expect(hostCall.status).toBe('ok')
    expect(blocks[4]).toMatchObject({ kind: 'text', text: 'Final summary.' })
  })

  it('persists final status, result, and durationMs for builtin tool calls after execution', async () => {
    let step = 0
    const { ctx, agent } = await createEnv(async (_req, cb) => {
      step += 1
      if (step === 1) {
        return {
          content: '',
          finishReason: 'tool-calls',
          toolCalls: [
            {
              id: 'builtin-tc-1',
              type: 'function',
              function: { name: 'desktop.inspect', arguments: '{}' },
            },
          ],
        }
      }
      cb.onDelta?.('inspected')
      return { content: 'inspected', finishReason: 'stop', toolCalls: [] }
    })

    const ses = await agent.createSession({ title: 'Builtin Final Status' })
    const res = await agent.sendMessage({
      sessionId: ses.id,
      prompt: 'inspect desktop',
      runtimeId: 'builtin',
    })
    const done = await waitForRunTerminal(ctx, res.runId)
    expect(done.ev.type).toBe('run-done')

    const reloaded = await agent.getSession(ses.id)
    const toolStepMsg = reloaded?.messages.find(
      (m) => m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0
    )
    expect(toolStepMsg).toBeDefined()
    expect(toolStepMsg!.toolCalls![0].status).toBe('ok')
    expect(toolStepMsg!.toolCalls![0].result).toBeDefined()
    expect(toolStepMsg!.toolCalls![0].durationMs).toBeGreaterThanOrEqual(0)
    expect(toolStepMsg!.blocks).toBeDefined()
    const tcBlock = toolStepMsg!.blocks!.find((b) => b.kind === 'tool-call') as
      | Extract<AgentMessageBlock, { kind: 'tool-call' }>
      | undefined
    expect(tcBlock?.toolCall.status).toBe('ok')
  })

  it('heals out-of-order ACP mcp-host tool messages in legacy history before calling AI SDK streamText', async () => {
    const legacyMessages: AgentSessionMessage[] = [
      { id: 'm1', role: 'user', content: '现在有哪些工作区，哪些会话', createdAt: 1 },
      {
        id: 'm2',
        role: 'tool',
        toolCallId: 'mcp-host-1',
        toolName: 'router.workspace.list',
        content: '[]',
        createdAt: 2,
      },
      {
        id: 'm3',
        role: 'tool',
        toolCallId: 'mcp-host-2',
        toolName: 'router.session.list',
        content: '[{"id":"ses-1"}]',
        createdAt: 3,
      },
      {
        id: 'm4',
        role: 'assistant',
        content: '当前共 0 个工作区、1 个会话。',
        toolCalls: [
          {
            id: 'mcp-host-1',
            name: 'router.workspace.list',
            source: 'builtin',
            risk: 'read',
            args: {},
            status: 'ok',
          },
          {
            id: 'mcp-host-2',
            name: 'router.session.list',
            source: 'builtin',
            risk: 'read',
            args: {},
            status: 'ok',
          },
        ],
        createdAt: 4,
      },
      { id: 'm5', role: 'user', content: '你能创建哪些触发器', createdAt: 5 },
    ]

    const rebuilt = toLlmMessages(legacyMessages)
    expect(rebuilt.some((m) => m.role === 'tool')).toBe(false)
    expect(rebuilt.some((m) => m.role === 'assistant' && m.toolCalls?.length)).toBe(false)
    expect(rebuilt).toEqual([
      { role: 'user', content: '现在有哪些工作区，哪些会话' },
      { role: 'assistant', content: '当前共 0 个工作区、1 个会话。' },
      { role: 'user', content: '你能创建哪些触发器' },
    ])

    // Direct toAiSdkMessages defense-in-depth on raw out-of-order LlmMessage[]
    const directAiMsgs = toAiSdkMessages([
      { role: 'user', content: 'hi' },
      { role: 'tool', toolCallId: 'mcp-host-1', name: 't1', content: '{}' },
      {
        role: 'assistant',
        content: 'done',
        toolCalls: [
          {
            id: 'mcp-host-1',
            type: 'function',
            function: { name: 't1', arguments: '{}' },
          },
        ],
      },
      { role: 'user', content: 'next' },
    ])
    expect(directAiMsgs.some((m) => m.role === 'tool')).toBe(false)
    expect(directAiMsgs[1]).toEqual({ role: 'assistant', content: 'done' })

    // Pass directly through real LlmRouterService + Vercel AI SDK streamText
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p14-heal-'))
    tempDirs.push(dir)
    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
      listDisplays: () => [],
    })
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    const llm = new LlmRouterService(ctx)
    await llm.upsertProvider({
      id: 'test-openai',
      provider: 'openai',
      api: 'openai-completions',
      label: 'Test',
      baseUrl: 'https://example.invalid/v1',
      model: 'test-model',
      apiKey: 'sk-test',
      enabled: true,
    })
    await llm.setActiveProvider('test-openai')
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: '支持 git.local 与 github.repo' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                },
              ],
            }),
          }),
        })
    )

    const streamRes = await llm.chatStream(
      {
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'tool', toolCallId: 'mcp-host-1', name: 't1', content: '{}' },
          {
            role: 'assistant',
            content: 'done',
            toolCalls: [
              { id: 'mcp-host-1', type: 'function', function: { name: 't1', arguments: '{}' } },
            ],
          },
          { role: 'user', content: '你能创建哪些触发器' },
        ],
        providerId: 'test-openai',
        model: 'test-model',
      },
      {}
    )
    expect(streamRes.content).toBe('支持 git.local 与 github.repo')
  })

  it('switches seamlessly from ACP (with Loopback MCP tool calls) to builtin LLM in the same session', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p14-switch-'))
    tempDirs.push(dir)
    await fsp.mkdir(path.join(dir, 'shared-runtime'), { recursive: true })
    const ctx = new Context()
    activeContexts.push(ctx)
    ctx.provide('hostDeps', {
      userdataDir: path.join(dir, 'userdata'),
      repoRoot: dir,
      sharedRuntimeDir: path.join(dir, 'shared-runtime'),
      autoGrantPermissions: true,
      listDisplays: () => [],
    })
    new IpcGatewayService(ctx)
    new ConfigPatchService(ctx)
    new PluginProtocolService(ctx)
    new JitCompilerService(ctx)
    new SandboxHostService(ctx)
    new InspectHostService(ctx)
    const llm = new LlmRouterService(ctx)
    await llm.upsertProvider({
      id: 'test-builtin',
      provider: 'openai',
      api: 'openai-completions',
      label: 'Test Builtin',
      baseUrl: 'https://example.invalid/v1',
      model: 'test-model',
      apiKey: 'sk-test',
      enabled: true,
    })
    await llm.setActiveProvider('test-builtin')
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'Builtin follow-up ok.' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 5, text: 5, reasoning: 0 },
                  },
                },
              ],
            }),
          }),
        })
    )
    const agent = new AgentService(ctx)
    const agentRouter = new AgentRouterService(ctx)
    await agentRouter.listRouters()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true },
      },
    })

    let capturedHandlers: AcpHandlers | null = null
    let lastMcpDecl: { url: string; headers: Array<{ name: string; value: string }> } | null = null
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      capturedHandlers = handlers
      return {
        pid: 9999,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { mcpCapabilities: { http: true } },
            } as never
          }
          if (method === 'session/new') {
            const p = params as { mcpServers?: Array<{ url: string; headers: Array<{ name: string; value: string }> }> }
            lastMcpDecl = p.mcpServers?.[0] ?? null
            return { sessionId: 'acp-switch-1' } as never
          }
          if (method === 'session/prompt') {
            const sid = 'acp-switch-1'
            if (lastMcpDecl) {
              const hdrs: Record<string, string> = {}
              for (const h of lastMcpDecl.headers) hdrs[h.name] = h.value
              const transport = new StreamableHTTPClientTransport(new URL(lastMcpDecl.url), {
                requestInit: { headers: hdrs },
              })
              const client = new Client({ name: 'acp-switch-test', version: '1.0.0' })
              await client.connect(transport)
              try {
                await client.callTool({ name: 'router__workspace__list', arguments: {} })
              } finally {
                await client.close().catch(() => undefined)
              }
            }
            capturedHandlers?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'ACP turn done.' },
              },
            } as never)
            return { stopReason: 'end_turn' } as never
          }
          throw new Error(`Unexpected ${method}`)
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    const rCfg = (await agentRouter.getRouter(DEFAULT_SEARCH_ROUTER_ID))!
    const rSes = await agent.createSession({
      sessionKind: 'router',
      routerId: rCfg.id,
      title: 'ACP to Builtin',
    })

    const turn1 = await agent.sendMessage({
      sessionId: rSes.id,
      prompt: 'list workspaces',
      runtimeId: 'opencode',
      internalRouterRun: {
        routerId: rCfg.id,
        systemPrompt: 'router',
        toolPolicy: rCfg.toolPolicy,
        maxSteps: 4,
        trustLevel: 'trusted-user',
        traceId: 'trace-switch-1',
        depth: 0,
        visitedRouterIds: [rCfg.id],
      },
    })
    const done1 = await waitForRunTerminal(ctx, turn1.runId)
    expect(done1.ev.type).toBe('run-done')

    const afterTurn1 = await agent.getSession(rSes.id)
    expect(afterTurn1?.messages.some((m) => m.role === 'tool')).toBe(false)

    // Follow-up turn using builtin LLM on the exact same session
    const turn2 = await agent.sendMessage({
      sessionId: rSes.id,
      prompt: 'follow up question',
      runtimeId: 'builtin',
      providerId: 'test-builtin',
      model: 'test-model',
    })
    const done2 = await waitForRunTerminal(ctx, turn2.runId)
    expect(done2.ev.type).toBe('run-done')
    if (done2.ev.type === 'run-done') {
      expect(done2.ev.finalText).toBe('Builtin follow-up ok.')
    }
  })

  it('synthesizes missing tool results for partial builtin ReAct history while preserving complete sequences', () => {
    const partial: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: 'run two tools', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-1', name: 't1', source: 'builtin', risk: 'read', args: {}, status: 'ok' },
          { id: 'tc-2', name: 't2', source: 'builtin', risk: 'read', args: {}, status: 'cancelled' },
        ],
        createdAt: 2,
      },
      { id: 'tr1', role: 'tool', toolCallId: 'tc-1', toolName: 't1', content: '{"ok":true}', createdAt: 3 },
      { id: 'u2', role: 'user', content: 'continue', createdAt: 4 },
    ]
    const rebuiltPartial = toLlmMessages(partial)
    expect(rebuiltPartial).toHaveLength(5)
    expect(rebuiltPartial[2]).toEqual({
      role: 'tool',
      toolCallId: 'tc-1',
      name: 't1',
      content: '{"ok":true}',
    })
    expect(rebuiltPartial[3]).toMatchObject({
      role: 'tool',
      toolCallId: 'tc-2',
      name: 't2',
    })
    expect(JSON.parse(rebuiltPartial[3].content ?? '{}')).toMatchObject({
      ok: false,
      interrupted: true,
    })

    const complete = toAiSdkMessages([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 't1', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 't2', arguments: '{}' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', name: 't1', content: '{"a":1}' },
      { role: 'tool', toolCallId: 'c2', name: 't2', content: '{"b":2}' },
    ])
    expect(complete).toHaveLength(3)
    expect(complete[2].role).toBe('tool')
    if (complete[2].role === 'tool') {
      expect(complete[2].content).toHaveLength(2)
    }

    // Direct toAiSdkMessages fills missing tc-2 when only tc-1 arrived
    const partialAi = toAiSdkMessages([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: null,
        toolCalls: [
          { id: 'c1', type: 'function', function: { name: 't1', arguments: '{}' } },
          { id: 'c2', type: 'function', function: { name: 't2', arguments: '{}' } },
        ],
      },
      { role: 'tool', toolCallId: 'c1', name: 't1', content: '{"a":1}' },
    ])
    expect(partialAi).toHaveLength(3)
    if (partialAi[2].role === 'tool') {
      expect(
        partialAi[2].content.map((p) => (p.type === 'tool-result' ? p.toolCallId : ''))
      ).toEqual(['c1', 'c2'])
    }
  })

  it('enables text selection styles and renders copy buttons for user messages and agent final replies only', async () => {
    const messages: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: '请总结当前进度', createdAt: 1000 },
      {
        id: 'a1',
        role: 'assistant',
        content: '',
        blocks: [
          { kind: 'thought', id: 'th1', text: '先思考一下步骤' },
          { kind: 'text', id: 'mid1', text: '我先查一下日志。' },
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc1',
              name: 'read_file',
              source: 'builtin',
              risk: 'read',
              args: { filePath: 'README.md' },
              result: { ok: true },
              status: 'ok',
            },
          },
          { kind: 'text', id: 'fin1', text: '第一段最终结论' },
          { kind: 'text', id: 'fin2', text: '第二段最终建议' },
        ],
        createdAt: 2000,
      },
      { id: 'u2', role: 'user', content: '只思考不回复', createdAt: 3000 },
      {
        id: 'a2',
        role: 'assistant',
        content: '',
        blocks: [
          { kind: 'thought', id: 'th2', text: '正在分析' },
          {
            kind: 'tool-call',
            toolCall: {
              id: 'tc2',
              name: 'shell',
              source: 'acp',
              risk: 'mutate',
              args: { command: 'ls' },
              status: 'ok',
            },
          },
        ],
        createdAt: 4000,
      },
    ]

    const turns = buildConversationTurns(messages)
    expect(turns).toHaveLength(2)
    expect(turns[0].entryKind).toBe('turn')
    expect(turns[1].entryKind).toBe('turn')
    if (turns[0].entryKind === 'turn') {
      expect(turns[0].workBlocks.map((b) => b.kind)).toEqual(['thought', 'text', 'tool-call'])
      expect(turns[0].finalReplyBlocks.map((b) => b.text)).toEqual(['第一段最终结论', '第二段最终建议'])
      expect(turns[0].copyText).toBe('第一段最终结论\n\n第二段最终建议')
    }
    if (turns[1].entryKind === 'turn') {
      expect(turns[1].finalReplyBlocks).toEqual([])
      expect(turns[1].copyText).toBe('')
    }

    const streamModulePath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const { ConversationStream } = (await import(streamModulePath)) as {
      ConversationStream: React.FC<{
        messages: readonly AgentSessionMessage[]
        draft: null
        starterPrompts: readonly string[]
        onSelectStarterPrompt: (prompt: string) => void
        errorBanner: null
        onFallbackToBuiltin: () => void
        scrollEndRef: React.RefObject<HTMLDivElement | null>
      }>
    }

    const html = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        scrollEndRef: { current: null },
      })
    )

    expect(html).toContain('desk-user-bubble')
    expect(html).toContain('desk-chat-selectable')
    expect(html).toContain('select-text')
    expect(html.match(/aria-label="复制用户消息"/g)).toHaveLength(2)
    expect(html.match(/aria-label="复制最终回复"/g)).toHaveLength(1)

    const cssPath = path.resolve(process.cwd(), 'packages/client-shell/src/styles.css')
    const css = await fsp.readFile(cssPath, 'utf8')
    const globalSelMatch = css.match(/::selection\s*\{[^}]*\}/)
    expect(globalSelMatch).not.toBeNull()
    // 全局选区不再硬编码蓝色：改由 `--desk-accent` 派生的低透明度叠加，
    // 因此浅色石墨强调色下选中文字依然可读。
    expect(globalSelMatch?.[0]).not.toMatch(/#[0-9a-fA-F]{3,8}/)
    expect(globalSelMatch?.[0]).toContain('color-mix')
    expect(css).toContain('.desk-user-bubble::selection')
    expect(css).toContain('.desk-chat-selectable')
    expect(css).toContain('user-select: text')
  })
})
