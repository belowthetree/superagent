import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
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
  applyAgentEventToBlocks,
  buildConversationTurns,
  formatToolCallDisplay,
  stripWorkspaceCwdPrefix,
  summarizeWorkBlocks,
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
        id: 'mock-demo',
        provider: 'mock-demo',
        label: 'Mock',
        baseUrl: '',
        model: 'mock-v1',
        hasApiKey: false,
        enabled: true,
      },
    ],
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
    expect(html).toContain('const x = 1')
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
})
