import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it } from 'vitest'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  OSBridgeService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  AgentRouterService,
  AgentService,
  AgentToolRegistry,
  AgentUsageStore,
  ExternalMcpServer,
  LlmRouterService,
  VALID_LLM_TOOL_NAME_RE,
  buildConversationTurns,
  buildLineDiff,
  buildToolCallDetail,
  classifyToolGroup,
  createToolNameCodec,
  parseUnifiedDiff,
  stripShellWrapperPrefix,
  toLlmMessages,
  toWireToolName,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_AGENT_TOOLS_POLICY,
  DEFAULT_SEARCH_ROUTER_ID,
  DEFAULT_WORKSPACE_ID,
  type AgentSessionDetail,
  type AgentSessionMessage,
  type AgentSessionMeta,
  type AgentSlashCommand,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []
const activeServers: ExternalMcpServer[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close().catch(() => undefined)
  }
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createAgentEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p18-'))
  tempDirs.push(dir)
  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir: path.join(dir, 'userdata'),
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'shared-runtime'),
    autoGrantPermissions: true,
    disableWin32Mutations: true,
    listDisplays: () => [],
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
  return { dir, ctx, llm, agent }
}

function createMockRpc() {
  return {
    invoke: async <T = unknown>() => undefined as T,
    on: () => () => undefined,
  }
}

describe('Phase 18: Paseo-inspired tool usage, MCP server, usage monitor, slash commands & composer height', () => {
  it('computes line/word diffs, unified diffs, shell prefix stripping, and structured tool details', () => {
    expect(stripShellWrapperPrefix('/bin/bash -lc "cd /tmp/app && git status"')).toBe('git status')
    expect(stripShellWrapperPrefix('powershell -NoProfile -Command "Get-ChildItem"')).toBe(
      'Get-ChildItem'
    )

    const diff = buildLineDiff('const a = 1\nconst b = 2\n', 'const a = 1\nconst b = 3\n')
    const rem = diff.find((l) => l.type === 'remove')
    const add = diff.find((l) => l.type === 'add')
    expect(rem?.content).toBe('-const b = 2')
    expect(add?.content).toBe('+const b = 3')
    expect(rem?.segments?.some((s) => s.changed && s.text === '2')).toBe(true)
    expect(add?.segments?.some((s) => s.changed && s.text === '3')).toBe(true)

    const unified = parseUnifiedDiff(
      ['diff --git a/a.ts b/a.ts', '@@ -1,2 +1,2 @@', ' line1', '-oldVal', '+newVal'].join('\n')
    )
    expect(unified.map((l) => l.type)).toEqual(['header', 'context', 'remove', 'add'])

    const editDetail = buildToolCallDetail({
      name: 'edit_file',
      kind: 'edit',
      args: {},
      content: [{ type: 'diff', path: 'src/a.ts', oldText: 'foo', newText: 'bar' }],
    })
    expect(editDetail).toEqual({
      type: 'edit',
      filePath: 'src/a.ts',
      oldString: 'foo',
      newString: 'bar',
      unifiedDiff: undefined,
    })

    const writeDetail = buildToolCallDetail({
      name: 'write_file',
      args: { filePath: 'src/new.ts', content: 'export const x = 1' },
    })
    expect(writeDetail).toEqual({
      type: 'write',
      filePath: 'src/new.ts',
      content: 'export const x = 1',
    })

    const readDetail = buildToolCallDetail({
      name: 'read_file',
      kind: 'read',
      args: { filePath: 'src/a.ts', offset: 10 },
      result: 'line10\nline11',
    })
    expect(readDetail).toEqual({
      type: 'read',
      filePath: 'src/a.ts',
      content: 'line10\nline11',
      offset: 10,
      limit: undefined,
    })

    const shellDetail = buildToolCallDetail({
      name: 'shell',
      kind: 'execute',
      args: { command: '/bin/sh -c "ls -la"' },
      result: { stdout: 'file.ts', exitCode: 0 },
    })
    expect(shellDetail).toMatchObject({
      type: 'shell',
      command: 'ls -la',
      output: 'file.ts',
      exitCode: 0,
    })

    const searchDetail = buildToolCallDetail({
      name: 'os.search_files',
      kind: 'search',
      args: { query: 'router' },
      result: ['src/router.ts', 'src/index.ts'],
    })
    expect(searchDetail).toMatchObject({
      type: 'search',
      query: 'router',
      filePaths: ['src/router.ts', 'src/index.ts'],
    })

    const todoDetail = buildToolCallDetail({
      name: 'todo_write',
      args: {
        todos: [
          { content: '实现 Diff', status: 'completed' },
          { content: '验证测试', status: 'in_progress' },
        ],
      },
    })
    expect(todoDetail).toMatchObject({
      type: 'todo',
      todos: [
        { content: '实现 Diff', status: 'completed' },
        { content: '验证测试', status: 'in_progress' },
      ],
    })
  })

  it('enforces tool group switches and per-runtime overrides in AgentToolRegistry', () => {
    const reg = new AgentToolRegistry()
    const makeTool = (name: string, source: 'builtin' | 'plugin' | 'mcp' = 'builtin') => ({
      name,
      source,
      description: name,
      inputSchema: { type: 'object', properties: {} },
      risk: 'read' as const,
      execute: async () => ({ ok: true }),
    })

    const tDesk = makeTool('desktop.inspect')
    const tWidget = makeTool('widget.list')
    const tMem = makeTool('memory.recall')
    const tOrch = makeTool('router.workspace.list')
    const tPlugin = makeTool('plugin.demo.ping', 'plugin')
    const tMcp = makeTool('mcp.ext.echo', 'mcp')

    for (const t of [tDesk, tWidget, tMem, tOrch, tPlugin, tMcp]) reg.register(t)

    expect(classifyToolGroup(tDesk)).toBe('desktop')
    expect(classifyToolGroup(tWidget)).toBe('widgets')
    expect(classifyToolGroup(tMem)).toBe('memory')
    expect(classifyToolGroup(tOrch)).toBe('orchestration')
    expect(classifyToolGroup(tPlugin)).toBe('plugins')
    expect(classifyToolGroup(tMcp)).toBe('externalMcp')

    // Master switch off
    expect(
      reg.listAllowed({
        toolsConfig: { ...DEFAULT_AGENT_TOOLS_POLICY, enabled: false },
      })
    ).toEqual([])

    // Group switch off
    expect(
      reg
        .listAllowed({
          toolsConfig: {
            ...DEFAULT_AGENT_TOOLS_POLICY,
            groups: { ...DEFAULT_AGENT_TOOLS_POLICY.groups, widgets: false, externalMcp: false },
          },
        })
        .map((t) => t.name)
    ).toEqual(['desktop.inspect', 'memory.recall', 'router.workspace.list', 'plugin.demo.ping'].sort())

    // Per-runtime disabledTools
    expect(
      reg
        .listAllowed({
          runtimeId: 'opencode',
          toolsConfig: {
            ...DEFAULT_AGENT_TOOLS_POLICY,
            perRuntime: { opencode: { enabled: true, disabledTools: ['desktop.inspect'] } },
          },
        })
        .some((t) => t.name === 'desktop.inspect')
    ).toBe(false)

    // Per-runtime disabled entirely
    expect(
      reg.listAllowed({
        runtimeId: 'agy',
        toolsConfig: {
          ...DEFAULT_AGENT_TOOLS_POLICY,
          perRuntime: { agy: { enabled: false } },
        },
      })
    ).toEqual([])
  })

  it('serves permission-filtered external HTTP MCP with origin guard, 405, Bearer SHA-256 hash tokens & revocation', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p18-mcp-'))
    tempDirs.push(dir)
    const server = new ExternalMcpServer({
      agentDir: dir,
      listTools: () => [
        {
          name: 'desktop.inspect',
          source: 'builtin',
          description: 'inspect desktop',
          inputSchema: { type: 'object', properties: {} },
          risk: 'read',
          execute: async () => ({ theme: 'light' }),
        },
        {
          name: 'os.close_window',
          source: 'builtin',
          description: 'close window',
          inputSchema: { type: 'object', properties: { hwnd: { type: 'string' } } },
          risk: 'dangerous',
          execute: async () => ({ closed: true }),
        },
        {
          name: 'session.report_to_router',
          source: 'builtin',
          visibility: 'worker',
          description: 'internal',
          inputSchema: { type: 'object', properties: {} },
          risk: 'read',
          execute: async () => ({ ok: true }),
        },
      ],
      executeTool: async (tool, args) => tool.execute(args, {} as never),
    })
    activeServers.push(server)

    const status = await server.applyConfig({
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      requireAuth: true,
      defaultPreset: 'read',
    })
    expect(status.running).toBe(true)
    expect(status.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
    const url = status.url!

    // Origin header rejected with 403
    const originRes = await fetch(url, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    expect(originRes.status).toBe(403)

    // GET rejected with 405
    const getRes = await fetch(url, { method: 'GET' })
    expect(getRes.status).toBe(405)

    // Missing token rejected with 401
    const unauthRes = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(unauthRes.status).toBe(401)

    // Create read token & verify only hash persisted
    const { token, record } = await server.createToken({ name: 'test-reader', preset: 'read' })
    expect(token.startsWith('smcp_')).toBe(true)
    const diskContent = await fsp.readFile(server.tokensPath, 'utf8')
    expect(diskContent).not.toContain(token)
    expect(diskContent).toContain('tokenHash')

    // tools/list returns only read-only top-level tools
    const listRes = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> }
    }
    expect(listJson.result.tools.map((t) => t.name)).toEqual(['desktop__inspect'])

    // tools/call works for permitted tool
    const callRes = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'desktop__inspect', arguments: {} },
      }),
    })
    const callJson = (await callRes.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> }
    }
    expect(callJson.result.isError).toBe(false)
    expect(callJson.result.content[0].text).toContain('"theme": "light"')

    // Revoke immediately blocks token
    expect(await server.revokeToken(record.id)).toBe(true)
    const afterRevoke = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }),
    })
    expect(afterRevoke.status).toBe(401)
  })

  it('tracks builtin & ACP usage without double-counting incremental updates and supports reset', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p18-usage-'))
    tempDirs.push(dir)
    const store = new AgentUsageStore(dir, true)

    await store.recordTurnUsage({
      sessionId: 's1',
      sessionTitle: '调试路由',
      runtimeId: 'builtin',
      providerKind: 'llm',
      providerId: 'openai',
      model: 'gpt-4o',
      inputTokens: 1000,
      outputTokens: 500,
      contextUsedTokens: 1000,
      contextMaxTokens: 128000,
    })

    // Incremental ACP context update should NOT increment turnCount or totalTokens
    await store.recordTurnUsage({
      sessionId: 's2',
      sessionTitle: 'ACP 会话',
      runtimeId: 'opencode',
      providerKind: 'acp',
      providerId: 'opencode',
      contextUsedTokens: 4000,
      contextMaxTokens: 200000,
      isIncrementalUpdate: true,
    })
    await store.recordTurnUsage({
      sessionId: 's2',
      runtimeId: 'opencode',
      providerKind: 'acp',
      providerId: 'opencode',
      inputTokens: 3000,
      outputTokens: 800,
      costUsd: 0.05,
    })

    const overview = await store.getOverview({
      quotas: { 'llm:openai': { dailyTokenLimit: 10000 } },
    })
    expect(overview.totals.turnCount).toBe(2)
    expect(overview.totals.totalTokens).toBe(5300)
    const openai = overview.providers.find((p) => p.providerKey === 'llm:openai')
    expect(openai?.todayTokens).toBe(1500)
    expect(openai?.quota?.dailyTokenLimit).toBe(10000)

    const s2 = await store.getSessionUsage('s2')
    expect(s2?.contextUsedTokens).toBe(4000)
    expect(s2?.contextMaxTokens).toBe(200000)
    expect(s2?.turnCount).toBe(1)

    const cleared = await store.reset('all')
    expect(cleared.totals.totalTokens).toBe(0)
    expect(cleared.sessions).toHaveLength(0)
  })

  it('exposes ACP terminal/elicitation capabilities and bridges plan, usage, slash commands & elicitation', async () => {
    const { agent, ctx, llm } = await createAgentEnv()
    await agent.updateConfig({
      externalRuntimes: {
        ...DEFAULT_AGENT_CONFIG.externalRuntimes,
        opencode: {
          enabled: true,
          protocol: 'acp',
          label: 'OpenCode',
          command: 'opencode',
          args: ['acp'],
        },
      },
    })

    let initCaps: unknown = null
    let handlersRef: AcpHandlers | null = null
    let elicitationAnswer: unknown = null
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 4242,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            initCaps = (params as { clientCapabilities?: unknown }).clientCapabilities
            return { protocolVersion: 1 } as never
          }
          if (method === 'session/new') {
            return { sessionId: 'acp-p18-1' } as never
          }
          if (method === 'session/prompt') {
            handlersRef?.onSessionUpdate({
              sessionId: 'acp-p18-1',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'review', description: '代码审查' }],
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'acp-p18-1',
              update: {
                sessionUpdate: 'plan',
                entries: [{ content: '检查构建', priority: 'high', status: 'in_progress' }],
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'acp-p18-1',
              update: {
                sessionUpdate: 'usage_update',
                used: 12000,
                size: 100000,
              },
            } as never)
            const qPromise = handlersRef?.onElicitationRequest?.({
              sessionId: 'acp-p18-1',
              mode: 'form',
              message: '请选择目标环境',
              requestedSchema: {
                type: 'object',
                required: ['env'],
                properties: {
                  env: { type: 'string', enum: ['dev', 'prod'] },
                },
              },
            } as never)
            await new Promise((r) => setTimeout(r, 20))
            const pending = agent.listPendingQuestions()
            expect(pending).toHaveLength(1)
            expect(pending[0].fields[0].options?.map((o) => o.value)).toEqual(['dev', 'prod'])
            agent.respondQuestion(pending[0].questionId, {
              action: 'accept',
              content: { env: 'dev' },
            })
            elicitationAnswer = await qPromise
            return {
              stopReason: 'end_turn',
              usage: { inputTokens: 1200, outputTokens: 300 },
            } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    const donePromise = new Promise<void>((resolve) => {
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'run-done' || ev.type === 'run-error') {
          off()
          resolve()
        }
      })
    })
    const res = await agent.sendMessage({
      prompt: '执行计划',
      runtimeId: 'opencode',
    })
    await donePromise

    expect(initCaps).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: true,
      elicitation: { form: {} },
      session: { cursors: {}, rewind: {} },
      _meta: { 'opencode/child-session-updates': true },
    })
    expect(elicitationAnswer).toEqual({ action: 'accept', content: { env: 'dev' } })
    expect(agent.listSlashCommands('opencode')).toEqual([
      expect.objectContaining({ name: 'review', description: '代码审查', source: 'provider' }),
    ])
    const usage = await agent.getSessionUsage(res.sessionId)
    expect(usage?.contextUsedTokens).toBe(12000)
    expect(usage?.contextMaxTokens).toBe(100000)
    expect(usage?.inputTokens).toBe(1200)
    expect(usage?.outputTokens).toBe(300)

    // Verify compactSession works for long sessions
    for (let i = 0; i < 8; i += 1) {
      await agent.sessionStore.appendMessage(res.sessionId, {
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `消息 ${i}`,
      })
    }
    const compacted = await agent.compactSession(res.sessionId)
    expect(compacted.ok).toBe(true)
    expect(compacted.summarizedCount).toBeGreaterThan(0)

    // Builtin usage smoke check with MockLanguageModelV4
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: '完成' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: undefined },
                  usage: {
                    inputTokens: { total: 42, noCache: 42, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 10, text: 10, reasoning: 0 },
                  },
                },
              ],
            }),
          }),
        })
    )
    const bDone = new Promise<string>((resolve) => {
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'run-done' && ev.runtimeId === 'builtin') {
          off()
          resolve(ev.sessionId)
        }
      })
    })
    await llm.upsertProvider({
      id: 'openai-test',
      provider: 'openai',
      api: 'openai-completions',
      label: 'OpenAI Test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test',
    })
    await agent.sendMessage({
      prompt: 'hi',
      runtimeId: 'builtin',
      providerId: 'openai-test',
    })
    const bSessionId = await bDone
    const bUsage = await agent.getSessionUsage(bSessionId)
    expect(bUsage?.contextMaxTokens).toBe(128000)
  })

  it('parses/filters slash commands and renders rich tool details, initial 64px composer, usage tab & tool controls', async () => {
    const cmdModPath: string = '../packages/builtin-plugins/src/plugin-agent/composer-commands'
    const {
      mergeAvailableSlashCommands,
      detectSlashCommandQuery,
      filterSlashCommands,
      applySlashCommandSelection,
      resolveDirectClientSlashCommand,
    } = (await import(cmdModPath)) as {
      mergeAvailableSlashCommands: (p: AgentSlashCommand[]) => AgentSlashCommand[]
      detectSlashCommandQuery: (t: string, c?: number) => { query: string; start: number; end: number } | null
      filterSlashCommands: (cmds: AgentSlashCommand[], q: string) => AgentSlashCommand[]
      applySlashCommandSelection: (t: string, q: { query: string; start: number; end: number }, cmd: AgentSlashCommand) => string
      resolveDirectClientSlashCommand: (t: string) => { command: AgentSlashCommand; arg: string } | null
    }

    const merged = mergeAvailableSlashCommands([
      { name: 'review', description: '审查代码', source: 'provider', kind: 'command' },
      { name: 'new', description: '冲突忽略', source: 'provider', kind: 'command' },
    ])
    expect(merged.filter((c) => c.name === 'new')).toHaveLength(1)
    const q = detectSlashCommandQuery('/re', 3)
    expect(q).toEqual({ query: 're', start: 0, end: 3 })
    expect(detectSlashCommandQuery('hello /re', 9)).toBeNull()
    const filtered = filterSlashCommands(merged, 're')
    expect(filtered[0].name).toBe('review')
    expect(applySlashCommandSelection('/re', q!, filtered[0])).toBe('/review ')
    expect(resolveDirectClientSlashCommand('/policy strict')).toMatchObject({
      command: { name: 'policy' },
      arg: 'strict',
    })

    // SSR: ToolCallDetailsView renders diff, read gutter, shell exit badge, todo & plan
    const detailModPath: string = '../packages/builtin-plugins/src/plugin-agent/ToolCallDetailsView'
    const { ToolCallDetailsView } = (await import(detailModPath)) as {
      ToolCallDetailsView: React.FC<{ call: unknown }>
    }

    const editHtml = renderToStaticMarkup(
      React.createElement(ToolCallDetailsView, {
        call: {
          id: 'e1',
          name: 'edit_file',
          source: 'acp',
          risk: 'mutate',
          kind: 'edit',
          args: {},
          status: 'ok',
          detail: { type: 'edit', filePath: 'src/app.ts', oldString: 'oldLine', newString: 'newLine' },
        },
      })
    )
    expect(editHtml).toContain('src/app.ts')
    expect(editHtml).toContain('<span>-</span>')
    expect(editHtml).toContain('<span>+</span>')
    expect(editHtml).toContain('oldLine')
    expect(editHtml).toContain('newLine')

    const readHtml = renderToStaticMarkup(
      React.createElement(ToolCallDetailsView, {
        call: {
          id: 'r1',
          name: 'read_file',
          source: 'acp',
          risk: 'read',
          kind: 'read',
          args: {},
          status: 'ok',
          detail: { type: 'read', filePath: 'src/a.ts', content: 'alpha\nbeta', offset: 10 },
        },
      })
    )
    expect(readHtml).toContain('>10<')
    expect(readHtml).toContain('>11<')

    const shellHtml = renderToStaticMarkup(
      React.createElement(ToolCallDetailsView, {
        call: {
          id: 's1',
          name: 'shell',
          source: 'acp',
          risk: 'mutate',
          kind: 'execute',
          args: {},
          status: 'ok',
          detail: { type: 'shell', command: 'echo ok', output: 'ok', exitCode: 0 },
        },
      })
    )
    expect(shellHtml).toContain('exit 0')

    const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const { ConversationStream } = (await import(streamModPath)) as {
      ConversationStream: React.FC<{
        messages: readonly AgentSessionMessage[]
        draft: null
        starterPrompts: readonly string[]
        onSelectStarterPrompt: () => void
        errorBanner: null
        onFallbackToBuiltin: () => void
        scrollEndRef: React.RefObject<HTMLDivElement | null>
        initialExpandedIds?: readonly string[]
      }>
    }
    const msgs: AgentSessionMessage[] = [
      {
        id: 'a-todo',
        role: 'assistant',
        content: '',
        blocks: [
          {
            kind: 'tool-call',
            toolCall: {
              id: 't-todo',
              name: 'todo_write',
              source: 'acp',
              risk: 'read',
              kind: 'todo',
              args: {},
              status: 'running',
              detail: { type: 'todo', todos: [{ content: '完成计划', status: 'in_progress' }] },
            },
          },
          {
            kind: 'tool-call',
            toolCall: {
              id: 't-plan',
              name: 'plan',
              source: 'acp',
              risk: 'read',
              kind: 'plan',
              args: {},
              status: 'running',
              detail: {
                type: 'plan',
                steps: [{ title: '步骤A', status: 'pending', priority: 'high' }],
              },
            },
          },
        ],
        createdAt: 1000,
      },
    ]
    const streamHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: msgs,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        scrollEndRef: { current: null },
      })
    )
    expect(streamHtml).toContain('任务清单')
    expect(streamHtml).toContain('执行计划')
    expect(streamHtml).toContain('0/1')
    expect(streamHtml).not.toContain('完成计划')
    expect(streamHtml).not.toContain('步骤A')
    expect(streamHtml).not.toContain('data-tool-call-details="true"')
    expect(streamHtml).not.toContain('aria-expanded="true"')

    const expandedStreamHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        messages: msgs,
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
        scrollEndRef: { current: null },
        initialExpandedIds: ['t-todo', 't-plan'],
      })
    )
    expect(expandedStreamHtml).toContain('完成计划')
    expect(expandedStreamHtml).toContain('步骤A')

    // SSR: AgentPanel composer starts at exact 64px height with larger font, overflow-y:hidden & meter button
    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { AgentPanel } = (await import(panelModPath)) as {
      AgentPanel: React.FC<{ rpc: ReturnType<typeof createMockRpc>; onClose: () => void }>
    }
    const panelHtml = renderToStaticMarkup(
      React.createElement(AgentPanel, { rpc: createMockRpc(), onClose: () => undefined })
    )
    expect(panelHtml).toContain('height:64px')
    expect(panelHtml).toContain('font-size:var(--desk-fs-lg)')
    expect(panelHtml).toContain('overflow-y:hidden')
    expect(panelHtml).toContain('上下文窗口：暂无数据')

    // SSR: AgentSettingsPanel renders policy tool controls, external MCP server & usage tab
    const settingsModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel'
    const { AgentSettingsPanel } = (await import(settingsModPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: ReturnType<typeof createMockRpc>
        initialTab?: string
        onClose: () => void
      }>
    }
    const policyHtml = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, {
        rpc: createMockRpc(),
        initialTab: 'policy',
        onClose: () => undefined,
      })
    )
    expect(policyHtml).toContain('智能体工具')
    expect(policyHtml).toContain('启用工具')
    expect(policyHtml).toContain('外部 HTTP MCP 服务器')
    expect(policyHtml).toContain('使用情况')

    const usageHtml = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, {
        rpc: createMockRpc(),
        initialTab: 'usage',
        onClose: () => undefined,
      })
    )
    expect(usageHtml).toContain('使用情况与配额')
    expect(usageHtml).toContain('提供商用量与配额')
  })

  it('encodes dotted, overlong, and colliding tool names safely across LlmRouterService.chatStream', async () => {
    const { agent, llm } = await createAgentEnv()
    const builtinDefs = agent.toolRegistry.toLlmToolDefinitions()
    const codecAll = createToolNameCodec(builtinDefs)
    const seenWires = new Set<string>()
    for (const def of builtinDefs) {
      const wire = codecAll.encode(def.function.name)
      expect(VALID_LLM_TOOL_NAME_RE.test(wire)).toBe(true)
      expect(seenWires.has(wire)).toBe(false)
      seenWires.add(wire)
      expect(codecAll.decode(wire)).toBe(def.function.name)
    }

    const longA = `plugin.very_long_namespace.${'segment_'.repeat(10)}alpha`
    const longB = `plugin.very_long_namespace.${'segment_'.repeat(10)}beta`
    const collisionCodec = createToolNameCodec([
      {
        type: 'function',
        function: { name: 'desktop.inspect', description: 'dotted', parameters: { type: 'object' } },
      },
      {
        type: 'function',
        function: { name: 'desktop__inspect', description: 'literal', parameters: { type: 'object' } },
      },
      {
        type: 'function',
        function: { name: longA, description: 'long A', parameters: { type: 'object' } },
      },
      {
        type: 'function',
        function: { name: longB, description: 'long B', parameters: { type: 'object' } },
      },
    ])
    const wires = ['desktop.inspect', 'desktop__inspect', longA, longB].map((n) =>
      collisionCodec.encode(n)
    )
    expect(new Set(wires).size).toBe(4)
    expect(wires[1]).toBe('desktop__inspect')
    expect(wires[0]).not.toBe('desktop__inspect')
    for (const w of wires) expect(VALID_LLM_TOOL_NAME_RE.test(w)).toBe(true)
    expect(toWireToolName(longA).length).toBeLessThanOrEqual(64)
    expect(collisionCodec.decode(wires[0])).toBe('desktop.inspect')
    expect(collisionCodec.decode(wires[2])).toBe(longA)
    expect(collisionCodec.decode(wires[3])).toBe(longB)
    // Unknown names pass through untouched for backwards compatibility
    expect(collisionCodec.decode('desktop.direct')).toBe('desktop.direct')

    const captured: {
      options: {
        tools?: Array<{ name: string }>
        prompt?: Array<{ role: string; content: unknown }>
      } | null
    } = { options: null }
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async (options) => {
            captured.options = options as {
              tools?: Array<{ name: string }>
              prompt?: Array<{ role: string; content: unknown }>
            }
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'tool-input-start', id: 'call-1', toolName: 'desktop__inspect' },
                  { type: 'tool-input-delta', id: 'call-1', delta: '{}' },
                  { type: 'tool-input-end', id: 'call-1' },
                  {
                    type: 'tool-call',
                    toolCallId: 'call-1',
                    toolName: 'desktop__inspect',
                    input: '{}',
                  },
                  {
                    type: 'finish',
                    finishReason: { unified: 'tool-calls', raw: undefined },
                    usage: {
                      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  },
                ],
              }),
            }
          },
        })
    )
    await llm.upsertProvider({
      id: 'wire-test',
      provider: 'openai',
      api: 'openai-completions',
      label: 'Wire Test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test',
    })

    const deltas: string[] = []
    const res = await llm.chatStream(
      {
        providerId: 'wire-test',
        tools: [
          {
            type: 'function',
            function: { name: 'desktop.inspect', description: 'inspect', parameters: { type: 'object' } },
          },
        ],
        messages: [
          { role: 'user', content: '检查桌面' },
          {
            role: 'assistant',
            content: null,
            toolCalls: [
              {
                id: 'prev-1',
                type: 'function',
                function: { name: 'desktop.inspect', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', toolCallId: 'prev-1', name: 'desktop.inspect', content: '{"ok":true}' },
          { role: 'user', content: '再查一次' },
        ],
      },
      {
        onToolCallDelta: (_idx, partial) => {
          if (partial.function?.name) deltas.push(partial.function.name)
        },
      }
    )

    expect(captured.options?.tools?.map((t) => t.name)).toEqual(['desktop__inspect'])
    const promptJson = JSON.stringify(captured.options?.prompt ?? [])
    expect(promptJson).toContain('"toolName":"desktop__inspect"')
    expect(promptJson).not.toContain('"toolName":"desktop.inspect"')
    expect(deltas.every((n) => n === 'desktop.inspect')).toBe(true)
    expect(res.toolCalls[0]?.function.name).toBe('desktop.inspect')
  })

  it('persists builtin run errors excluded from LLM history and supports queue controls & live run snapshots', async () => {
    const { agent, ctx, llm } = await createAgentEnv()
    await llm.upsertProvider({
      id: 'err-test',
      provider: 'openai',
      api: 'openai-completions',
      label: 'Err Test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test',
    })

    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async () => {
            throw new Error('Upstream API boom: invalid tools[0].name pattern')
          },
        })
    )

    const errDone = new Promise<string>((resolve) => {
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'run-error') {
          off()
          resolve(ev.sessionId)
        }
      })
    })
    await agent.sendMessage({
      prompt: '你有哪些工具',
      runtimeId: 'builtin',
      providerId: 'err-test',
    })
    const errSessionId = await errDone
    const errDetail = await agent.getSession(errSessionId)
    expect(errDetail?.messages.some((m) => m.kind === 'error')).toBe(true)

    // Excluded from LLM context history
    const llmMsgs = toLlmMessages(errDetail!.messages)
    expect(llmMsgs.some((m) => m.content?.includes('Upstream API boom'))).toBe(false)

    // Mapped to conversation error entry with retryPrompt
    const entries = buildConversationTurns(errDetail!.messages)
    const errEntry = entries.find((e) => e.entryKind === 'error')
    expect(errEntry).toMatchObject({
      entryKind: 'error',
      retryPrompt: '你有哪些工具',
      message: { content: 'Upstream API boom: invalid tools[0].name pattern' },
    })

    // Queue lifecycle & getActiveRunSnapshot with live blocks
    let releaseFirstRun!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstRun = resolve
    })
    let callCount = 0
    const receivedPrompts: string[] = []
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async () => {
            callCount += 1
            const idx = callCount
            if (idx === 1) {
              return {
                stream: new ReadableStream({
                  async start(controller) {
                    controller.enqueue({ type: 'text-start', id: 't1' })
                    controller.enqueue({ type: 'text-delta', id: 't1', delta: '流式片段' })
                    await firstGate
                    controller.enqueue({ type: 'text-end', id: 't1' })
                    controller.enqueue({
                      type: 'finish',
                      finishReason: { unified: 'stop', raw: undefined },
                      usage: {
                        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                        outputTokens: { total: 5, text: 5, reasoning: 0 },
                      },
                    })
                    controller.close()
                  },
                }),
              }
            }
            return {
              stream: simulateReadableStream({
                chunks: [
                  { type: 'text-start', id: 't2' },
                  { type: 'text-delta', id: 't2', delta: `回复${idx}` },
                  { type: 'text-end', id: 't2' },
                  {
                    type: 'finish',
                    finishReason: { unified: 'stop', raw: undefined },
                    usage: {
                      inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                      outputTokens: { total: 5, text: 5, reasoning: 0 },
                    },
                  },
                ],
              }),
            }
          },
        })
    )

    const queueEvents: Array<{ sessionId: string; count: number }> = []
    ctx.on('agent:event', (ev) => {
      if (ev.type === 'run-start') receivedPrompts.push(ev.runId)
    })
    const origBroadcast = ctx.gateway.broadcast.bind(ctx.gateway)
    ctx.gateway.broadcast = ((channel: string, payload: unknown) => {
      if (channel === 'agent:queue-updated') {
        const p = payload as { sessionId: string; items: unknown[] }
        queueEvents.push({ sessionId: p.sessionId, count: p.items.length })
      }
      return origBroadcast(channel, payload)
    }) as typeof ctx.gateway.broadcast

    const firstDelta = new Promise<void>((resolve) => {
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'text-delta' && ev.delta === '流式片段') {
          off()
          resolve()
        }
      })
    })
    const r1 = await agent.sendMessage({
      prompt: '第一条消息',
      runtimeId: 'builtin',
      providerId: 'err-test',
    })
    await firstDelta

    const snap = agent.getActiveRunSnapshot(r1.sessionId)
    expect(snap).not.toBeNull()
    expect(snap?.runId).toBe(r1.runId)
    expect(snap?.blocks.some((b) => b.kind === 'text' && b.text === '流式片段')).toBe(true)

    const q1 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: '队列A',
      busyPolicy: 'queue',
      runtimeId: 'builtin',
      providerId: 'err-test',
    })
    const q2 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: '队列B',
      busyPolicy: 'queue',
      runtimeId: 'builtin',
      providerId: 'err-test',
    })
    const q3 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: '队列C',
      busyPolicy: 'queue',
      runtimeId: 'builtin',
      providerId: 'err-test',
    })
    expect(agent.listSessionQueue(r1.sessionId).map((x) => x.prompt)).toEqual([
      '队列A',
      '队列B',
      '队列C',
    ])

    const edited = await agent.editQueuedMessage(r1.sessionId, q1.runId)
    expect(edited?.prompt).toBe('队列A')
    expect(await agent.cancelQueuedMessage(r1.sessionId, q2.runId)).toBe(true)
    expect(agent.listSessionQueue(r1.sessionId).map((x) => x.prompt)).toEqual(['队列C'])

    const q3Done = new Promise<void>((resolve) => {
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'run-done' && ev.runId === q3.runId) {
          off()
          resolve()
        }
      })
    })
    expect(await agent.sendQueuedNow(r1.sessionId, q3.runId)).toBe(true)
    releaseFirstRun()
    await q3Done
    expect(agent.listSessionQueue(r1.sessionId)).toEqual([])
    expect(queueEvents.length).toBeGreaterThanOrEqual(4)
    expect(receivedPrompts).toContain(q3.runId)
  })

  it('renders persisted error rows with retry/copy and deduplicates optimistic pending user bubbles', async () => {
    const streamModPath: string = '../packages/builtin-plugins/src/plugin-agent/ConversationStream'
    const { ConversationStream } = (await import(streamModPath)) as {
      ConversationStream: React.FC<{
        activeSessionId?: string | null
        messages: readonly AgentSessionMessage[]
        draft: null
        pendingUserMessage?: { id: string; content: string; createdAt: number } | null
        starterPrompts: readonly string[]
        onSelectStarterPrompt: () => void
        onRetryPrompt?: (prompt: string) => void
        errorBanner: null
        onFallbackToBuiltin: () => void
      }>
    }

    const longErr = 'Invalid tools[0].name pattern: ' + 'x'.repeat(180)
    const errHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        activeSessionId: 'ses-err',
        messages: [
          { id: 'u1', role: 'user', content: '你有哪些工具', createdAt: 1000 },
          {
            id: 'e1',
            role: 'system',
            kind: 'error',
            content: longErr,
            runtimeId: 'builtin',
            createdAt: 1100,
          },
        ],
        draft: null,
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        onRetryPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(errHtml).toContain(longErr)
    expect(errHtml).toContain('重试')
    expect(errHtml).toContain('复制错误')
    expect(errHtml).toContain('whitespace-pre-wrap')

    // Visible optimistic bubble when not yet persisted
    const optHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        activeSessionId: 'ses-opt',
        messages: [{ id: 'u-old', role: 'user', content: '你有哪些工具', createdAt: 1000 }],
        draft: null,
        pendingUserMessage: { id: 'p-1', content: '你有哪些工具', createdAt: 10000 },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(optHtml.match(/你有哪些工具/g)?.length).toBe(2)

    // Deduplicated once matching recent persisted user message arrives
    const dedupHtml = renderToStaticMarkup(
      React.createElement(ConversationStream, {
        activeSessionId: 'ses-opt',
        messages: [{ id: 'u-new', role: 'user', content: '你有哪些工具', createdAt: 10050 }],
        draft: null,
        pendingUserMessage: { id: 'p-1', content: '你有哪些工具', createdAt: 10000 },
        starterPrompts: [],
        onSelectStarterPrompt: () => undefined,
        errorBanner: null,
        onFallbackToBuiltin: () => undefined,
      })
    )
    expect(dedupHtml.match(/你有哪些工具/g)?.length).toBe(1)
  })

  it('resolves /new target cleanly and resets persistent router session without creating ungrouped worker session', async () => {
    const cmdModPath: string = '../packages/builtin-plugins/src/plugin-agent/composer-commands'
    const { resolveSlashNewTarget } = (await import(cmdModPath)) as {
      resolveSlashNewTarget: (input: {
        activeSession?: {
          sessionKind?: 'worker' | 'router'
          routerId?: string
          workspaceId?: string
        } | null
        isSearchRole: boolean
        configuredSearchRouterId?: string
        defaultSearchRouterId: string
      }) => { kind: 'router'; routerId: string } | { kind: 'worker'; workspaceId?: string }
    }

    // 1) In a router session -> reset that router
    expect(
      resolveSlashNewTarget({
        activeSession: { sessionKind: 'router', routerId: 'router-custom' },
        isSearchRole: false,
        defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
      })
    ).toEqual({ kind: 'router', routerId: 'router-custom' })

    // 2) Search role with default/configured router -> reset search router
    expect(
      resolveSlashNewTarget({
        activeSession: null,
        isSearchRole: true,
        configuredSearchRouterId: undefined,
        defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
      })
    ).toEqual({ kind: 'router', routerId: DEFAULT_SEARCH_ROUTER_ID })

    // 3) Search role explicitly disabling router -> worker session
    expect(
      resolveSlashNewTarget({
        activeSession: { sessionKind: 'worker' },
        isSearchRole: true,
        configuredSearchRouterId: '',
        defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
      })
    ).toEqual({ kind: 'worker' })

    // 4) Ordinary workspace session & ungrouped worker session
    expect(
      resolveSlashNewTarget({
        activeSession: { sessionKind: 'worker', workspaceId: 'ws-1' },
        isSearchRole: false,
        defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
      })
    ).toEqual({ kind: 'worker', workspaceId: 'ws-1' })
    expect(
      resolveSlashNewTarget({
        activeSession: { sessionKind: 'worker' },
        isSearchRole: false,
        defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
      })
    ).toEqual({ kind: 'worker' })

    // End-to-end AgentRouterService.resetRouterSession & gateway RPC router.resetSession
    const { ctx, agent, llm } = await createAgentEnv()
    await llm.upsertProvider({
      id: 'router-reset-test',
      provider: 'openai',
      api: 'openai-completions',
      label: 'Router Reset Test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test',
    })
    llm.setModelFactoryForTesting(
      () =>
        new MockLanguageModelV4({
          doStream: async () => ({
            stream: simulateReadableStream({
              chunks: [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: '收到' },
                { type: 'text-end', id: 't1' },
                {
                  type: 'finish',
                  finishReason: { unified: 'stop', raw: undefined },
                  usage: {
                    inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 2, text: 2, reasoning: 0 },
                  },
                },
              ],
            }),
          }),
        })
    )
    const routerSvc = new AgentRouterService(ctx)
    const waitRunDone = (runId: string) =>
      new Promise<void>((resolve) => {
        const off = ctx.on('agent:event', (ev) => {
          if (ev.runId === runId && (ev.type === 'run-done' || ev.type === 'run-error')) {
            off()
            resolve()
          }
        })
      })

    const first = await routerSvc.dispatchFromSearch(DEFAULT_SEARCH_ROUTER_ID, {
      prompt: '第一次搜索',
    })
    await waitRunDone(first.runId)

    const s2 = await ctx.gateway.invokeLocal<AgentSessionDetail>('router.resetSession', [
      DEFAULT_SEARCH_ROUTER_ID,
    ])
    expect(s2.id).not.toBe(first.sessionId)
    expect(s2.sessionKind).toBe('router')
    expect(s2.routerId).toBe(DEFAULT_SEARCH_ROUTER_ID)
    expect(s2.messages).toEqual([])
    const updatedRouter = await routerSvc.getRouter(DEFAULT_SEARCH_ROUTER_ID)
    expect(updatedRouter?.persistentSessionId).toBe(s2.id)

    // Old router session s1 is automatically archived
    const archivedS1 = await agent.getSession(first.sessionId)
    expect(archivedS1?.archived).toBe(true)
    expect(typeof archivedS1?.archivedAt).toBe('number')

    // Viewer detail points to active s2, not archived s1
    const viewerAfterReset = await routerSvc.getViewerDetail(DEFAULT_SEARCH_ROUTER_ID)
    expect(viewerAfterReset?.routerSession?.id).toBe(s2.id)

    const startedOnRouter: string[] = []
    ctx.on('router:event', (ev) => {
      if (ev.type === 'router-run-started') {
        startedOnRouter.push(ev.sessionId)
      }
    })

    // Sending directly to s2 continues routing via dispatchToRouterSession
    const followUp = await agent.sendMessage({
      sessionId: s2.id,
      prompt: '继续问',
    })
    await waitRunDone(followUp.runId)
    expect(followUp.sessionId).toBe(s2.id)
    expect(startedOnRouter).toContain(s2.id)

    // Subsequent search dispatch lands on s2, not s1
    const secondSearch = await routerSvc.dispatchFromSearch(DEFAULT_SEARCH_ROUTER_ID, {
      prompt: '第二次搜索',
    })
    await waitRunDone(secondSearch.runId)
    expect(secondSearch.sessionId).toBe(s2.id)

    // Restore s1: s2 has messages so s2 gets archived and s1 becomes persistentSessionId
    const restoredS1 = await ctx.gateway.invokeLocal<AgentSessionDetail | null>(
      'router.restoreSession',
      [first.sessionId]
    )
    expect(restoredS1?.id).toBe(first.sessionId)
    expect(restoredS1?.archived).toBeUndefined()
    expect((await routerSvc.getRouter(DEFAULT_SEARCH_ROUTER_ID))?.persistentSessionId).toBe(
      first.sessionId
    )
    expect((await agent.getSession(s2.id))?.archived).toBe(true)

    // Reset to empty placeholder s3, then restore s2: empty s3 is deleted instead of archived
    const s3 = await ctx.gateway.invokeLocal<AgentSessionDetail>('router.resetSession', [
      DEFAULT_SEARCH_ROUTER_ID,
    ])
    expect(s3.messages).toEqual([])
    expect((await agent.getSession(first.sessionId))?.archived).toBe(true)
    const restoredS2 = await ctx.gateway.invokeLocal<AgentSessionDetail | null>(
      'router.restoreSession',
      [s2.id]
    )
    expect(restoredS2?.id).toBe(s2.id)
    expect(restoredS2?.archived).toBeUndefined()
    expect(await agent.getSession(s3.id)).toBeNull()

    // Ordinary worker session manual archive/restore + workspace count filtering
    const ws = await agent.createWorkspace({ name: '归档测试工作区' })
    const worker = await agent.createSession({ title: '普通会话', workspaceId: ws.id })
    await agent.pinSession(worker.id, true)
    const archivedWorker = await ctx.gateway.invokeLocal<AgentSessionMeta | null>(
      'agent.archiveSession',
      [worker.id, true]
    )
    expect(archivedWorker?.archived).toBe(true)
    expect(archivedWorker?.pinned).toBe(false)
    expect(typeof archivedWorker?.archivedAt).toBe('number')

    const viewerWithArchivedWorker = await routerSvc.getViewerDetail(DEFAULT_SEARCH_ROUTER_ID)
    expect(viewerWithArchivedWorker?.sessions.some((s) => s.id === worker.id)).toBe(false)
    expect(
      viewerWithArchivedWorker?.workspaces.find((w) => w.id === ws.id)?.sessionCount
    ).toBe(0)

    const wsListTool = agent.toolRegistry.get('router.workspace.list')
    const wsListRes = (await wsListTool?.execute(
      {},
      {
        sessionId: s2.id,
        runId: 'run-ws-check',
        signal: new AbortController().signal,
        emitProgress: () => undefined,
        callerKind: 'router',
        routerId: DEFAULT_SEARCH_ROUTER_ID,
      }
    )) as Array<{ id: string; sessionCount: number }>
    expect(wsListRes.find((w) => w.id === ws.id)?.sessionCount).toBe(0)

    const restoredWorker = await ctx.gateway.invokeLocal<AgentSessionMeta | null>(
      'agent.archiveSession',
      [worker.id, false]
    )
    expect(restoredWorker?.archived).toBeUndefined()
    expect(restoredWorker?.archivedAt).toBeUndefined()

    // SSR: WorkspaceSidebar renders archived section with router & worker items and restore buttons
    const sidebarModPath: string = '../packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar'
    const { WorkspaceSidebar } = (await import(sidebarModPath)) as {
      WorkspaceSidebar: React.FC<{
        workspaces: Array<{ id: string; name: string; createdAt: number; updatedAt: number }>
        sessions: AgentSessionMeta[]
        activeSessionId: string | null
        primarySearchRouterSessionId?: string
        agentStatus: { runningCount: number; waitingApprovalCount: number; activeRuns: [] }
        pendingApprovalSessionIds: ReadonlySet<string>
        width: number
        onResizeWidth: () => void
        onSelectSession: () => void
        onCreateSession: () => void
        onPinSession: () => void
        onRenameSession: () => void
        onMoveSession: () => void
        onArchiveSession?: () => void
        onRestoreSession?: () => void
        onResetRouterSession?: () => void
        onDeleteSession: () => void
        onCreateWorkspace: () => Promise<void>
        onUpdateWorkspace: () => void
        onDeleteWorkspace: () => void
        onPickDirectory: () => Promise<null>
      }>
    }
    const sidebarHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSidebar, {
        workspaces: [{ id: ws.id, name: ws.name, createdAt: 1, updatedAt: 1 }],
        sessions: [
          {
            id: 'r-active',
            title: '搜索总控路由',
            pinned: false,
            runtimeId: 'builtin',
            sessionKind: 'router',
            routerId: DEFAULT_SEARCH_ROUTER_ID,
            createdAt: 1,
            updatedAt: 100,
            messageCount: 1,
          },
          {
            id: 'w-active',
            title: '活跃普通对话',
            pinned: false,
            runtimeId: 'builtin',
            createdAt: 1,
            updatedAt: 90,
            messageCount: 2,
          },
          {
            id: 'r-arch',
            title: '旧搜索路由记录',
            pinned: false,
            archived: true,
            archivedAt: 80,
            runtimeId: 'builtin',
            sessionKind: 'router',
            routerId: DEFAULT_SEARCH_ROUTER_ID,
            createdAt: 1,
            updatedAt: 80,
            messageCount: 4,
          },
          {
            id: 'w-arch',
            title: '旧普通对话记录',
            pinned: false,
            archived: true,
            archivedAt: 70,
            runtimeId: 'builtin',
            workspaceId: ws.id,
            createdAt: 1,
            updatedAt: 70,
            messageCount: 3,
          },
        ],
        activeSessionId: 'r-arch',
        primarySearchRouterSessionId: 'r-active',
        agentStatus: { runningCount: 0, waitingApprovalCount: 0, activeRuns: [] },
        pendingApprovalSessionIds: new Set<string>(),
        width: 260,
        onResizeWidth: () => undefined,
        onSelectSession: () => undefined,
        onCreateSession: () => undefined,
        onPinSession: () => undefined,
        onRenameSession: () => undefined,
        onMoveSession: () => undefined,
        onArchiveSession: () => undefined,
        onRestoreSession: () => undefined,
        onResetRouterSession: () => undefined,
        onDeleteSession: () => undefined,
        onCreateWorkspace: async () => undefined,
        onUpdateWorkspace: () => undefined,
        onDeleteWorkspace: () => undefined,
        onPickDirectory: async () => null,
      })
    )
    expect(sidebarHtml).toContain('aria-label="新建路由会话"')
    expect(sidebarHtml).toContain('已归档')
    expect(sidebarHtml).toContain('(2)')
    expect(sidebarHtml).toContain('旧搜索路由记录')
    expect(sidebarHtml).toContain('旧普通对话记录')
    expect(sidebarHtml).toContain('aria-label="恢复会话"')
    expect(sidebarHtml).toContain('路由')
    expect(sidebarHtml).toContain('aria-label="归档会话"')
    // Archived worker session is excluded from the workspace's active count (0)
    expect(sidebarHtml).toContain('暂无会话')
    // Quick create workspace from directory buttons
    expect(sidebarHtml).toContain('aria-label="选择目录新建工作区"')
    expect(sidebarHtml).toContain('选择目录新建工作区')
    expect(sidebarHtml).toContain('aria-label="手动添加工作区"')

    const {
      deriveWorkspaceNameFromPath,
      normalizeWorkspaceDir,
      resolveDefaultNewSessionWorkspaceId,
    } = (await import(sidebarModPath)) as {
      deriveWorkspaceNameFromPath: (p: string) => string
      normalizeWorkspaceDir: (p: string) => string
      resolveDefaultNewSessionWorkspaceId: (
        sessions: ReadonlyArray<{ id: string; workspaceId?: string }>,
        workspaces: ReadonlyArray<{ id: string; isDefault?: boolean }>,
        activeSessionId: string | null,
        preferredWorkspaceId?: string | null
      ) => string | undefined
    }
    expect(deriveWorkspaceNameFromPath('E:\\Project\\superagent')).toBe('superagent')
    expect(deriveWorkspaceNameFromPath('E:\\Project\\superagent\\')).toBe('superagent')
    expect(deriveWorkspaceNameFromPath('/home/user/demo/')).toBe('demo')
    expect(deriveWorkspaceNameFromPath('E:\\')).toBe('E:\\')
    expect(normalizeWorkspaceDir('E:\\Project\\Demo\\')).toBe(
      normalizeWorkspaceDir('e:/project/demo')
    )
    expect(normalizeWorkspaceDir('/home/user/Demo/')).toBe('/home/user/Demo')
    expect(normalizeWorkspaceDir('e:/')).toBe('e:/')

    // resolveDefaultNewSessionWorkspaceId covers all 5 cases + preferredWorkspaceId override/fallback
    const testWs = [{ id: 'ws-1' }, { id: 'ws-2' }]
    const testSessions = [
      { id: 's-ws', workspaceId: 'ws-1' },
      { id: 's-deleted-ws', workspaceId: 'ws-gone' },
      { id: 's-ungrouped' },
      { id: 's-router' },
    ]
    expect(resolveDefaultNewSessionWorkspaceId(testSessions, testWs, 's-ws')).toBe('ws-1')
    expect(
      resolveDefaultNewSessionWorkspaceId(testSessions, testWs, 's-ws', 'ws-2')
    ).toBe('ws-2')
    expect(
      resolveDefaultNewSessionWorkspaceId(testSessions, testWs, 's-ws', 'ws-deleted')
    ).toBe('ws-1')
    expect(
      resolveDefaultNewSessionWorkspaceId(testSessions, testWs, 's-deleted-ws')
    ).toBeUndefined()
    expect(
      resolveDefaultNewSessionWorkspaceId(testSessions, testWs, 's-ungrouped')
    ).toBeUndefined()
    expect(resolveDefaultNewSessionWorkspaceId(testSessions, testWs, 's-router')).toBeUndefined()
    expect(resolveDefaultNewSessionWorkspaceId(testSessions, testWs, null)).toBeUndefined()

    // When default workspace exists, null/router/ungrouped fall back to it while s-ws stays in ws-1
    const testWsWithDefault = [
      { id: DEFAULT_WORKSPACE_ID, isDefault: true },
      ...testWs,
    ]
    expect(resolveDefaultNewSessionWorkspaceId(testSessions, testWsWithDefault, 's-ws')).toBe(
      'ws-1'
    )
    expect(
      resolveDefaultNewSessionWorkspaceId(testSessions, testWsWithDefault, 's-ungrouped')
    ).toBe(DEFAULT_WORKSPACE_ID)
    expect(resolveDefaultNewSessionWorkspaceId(testSessions, testWsWithDefault, 's-router')).toBe(
      DEFAULT_WORKSPACE_ID
    )
    expect(resolveDefaultNewSessionWorkspaceId(testSessions, testWsWithDefault, null)).toBe(
      DEFAULT_WORKSPACE_ID
    )

    // OSBridgeService.pickDirectory(parentWindow) passes valid visible parent and falls back otherwise
    const dialogCalls: Array<{ arity: number; parent?: unknown; options?: unknown }> = []
    let nextDialogResult: { canceled: boolean; filePaths: string[] } = {
      canceled: false,
      filePaths: ['E:\\Project\\picked'],
    }
    const osBridge = new OSBridgeService(ctx, {
      dialog: {
        showOpenDialog: async (...args: unknown[]) => {
          if (args.length === 2) {
            dialogCalls.push({ arity: 2, parent: args[0], options: args[1] })
          } else {
            dialogCalls.push({ arity: 1, options: args[0] })
          }
          return nextDialogResult
        },
      } as unknown as Electron.Dialog,
    })
    const visibleParent = {
      isDestroyed: () => false,
      isVisible: () => true,
    } as unknown as Electron.BrowserWindow
    const destroyedParent = {
      isDestroyed: () => true,
      isVisible: () => true,
    } as unknown as Electron.BrowserWindow
    const hiddenParent = {
      isDestroyed: () => false,
      isVisible: () => false,
    } as unknown as Electron.BrowserWindow

    expect(await osBridge.pickDirectory(visibleParent)).toBe('E:\\Project\\picked')
    expect(dialogCalls[0]?.arity).toBe(2)
    expect(dialogCalls[0]?.parent).toBe(visibleParent)

    expect(await osBridge.pickDirectory(destroyedParent)).toBe('E:\\Project\\picked')
    expect(dialogCalls[1]?.arity).toBe(1)

    expect(await osBridge.pickDirectory(hiddenParent)).toBe('E:\\Project\\picked')
    expect(dialogCalls[2]?.arity).toBe(1)

    nextDialogResult = { canceled: true, filePaths: [] }
    expect(await osBridge.pickDirectory(visibleParent)).toBeNull()

    const wsSelectedSidebarHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSidebar, {
        workspaces: [{ id: ws.id, name: ws.name, createdAt: 1, updatedAt: 1 }],
        sessions: [
          {
            id: 'w-in-ws',
            title: '工作区对话',
            pinned: false,
            runtimeId: 'builtin',
            workspaceId: ws.id,
            createdAt: 1,
            updatedAt: 90,
            messageCount: 1,
          },
        ],
        activeSessionId: 'w-in-ws',
        agentStatus: { runningCount: 0, waitingApprovalCount: 0, activeRuns: [] },
        pendingApprovalSessionIds: new Set<string>(),
        width: 260,
        onResizeWidth: () => undefined,
        onSelectSession: () => undefined,
        onCreateSession: () => undefined,
        onPinSession: () => undefined,
        onRenameSession: () => undefined,
        onMoveSession: () => undefined,
        onDeleteSession: () => undefined,
        onCreateWorkspace: async () => undefined,
        onUpdateWorkspace: () => undefined,
        onDeleteWorkspace: () => undefined,
        onPickDirectory: async () => null,
      })
    )
    expect(wsSelectedSidebarHtml).toContain(`title="在工作区「${ws.name}」新建会话"`)
  })
})
