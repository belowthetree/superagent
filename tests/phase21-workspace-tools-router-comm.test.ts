import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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
  type AgentToolContext,
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import { AgentRouterService, AgentService } from '@superagent/builtin-plugins/host'
import {
  DEFAULT_SEARCH_ROUTER_ID,
  DEFAULT_WORKSPACE_DIR_NAME,
  DEFAULT_WORKSPACE_ID,
  type AgentEvent,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmStreamCallbacks,
} from '@superagent/shared'
import { HostToolMcpBridge } from '../packages/builtin-plugins/src/plugin-agent/loopback-mcp'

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

async function createEnv(opts?: { llmHandler?: MockLlmHandler }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p21-'))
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
  const mockLlm: LlmServiceContract = {
    chat: async () => 'mock-reply',
    chatStream: async (req, callbacks, signal) => {
      llmCalls.push(req)
      if (opts?.llmHandler) return opts.llmHandler(req, callbacks, signal)
      const last = req.messages[req.messages.length - 1]?.content ?? ''
      const text = `ok:${last.slice(0, 40)}`
      callbacks.onDelta?.(text)
      return { content: text, toolCalls: [], finishReason: 'stop' }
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
  return { dir, wsDir, userdataDir, ctx, agent, agentRouter, llmCalls }
}

function makeToolCtx(overrides?: Partial<AgentToolContext>): AgentToolContext {
  return {
    sessionId: 'ses-test',
    runId: 'run-test',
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

function waitForApproval(
  ctx: Context,
  predicate: (ev: Extract<AgentEvent, { type: 'approval-required' }>) => boolean,
  timeoutMs = 5000
): Promise<Extract<AgentEvent, { type: 'approval-required' }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error('Timed out waiting for approval-required'))
    }, timeoutMs)
    const off = ctx.on('agent:event', (ev) => {
      if (ev.type === 'approval-required' && predicate(ev)) {
        clearTimeout(timer)
        off()
        resolve(ev)
      }
    })
  })
}

describe('Phase 21: Builtin workspace tools, router runtime selection & worker-router comm', () => {
  it('supports fs.list_dir (including .github, skipping node_modules recursion), fs.read_file (slices & binary guard), shell.exec (cwd, timeout, abort), and builtinRuntimeOnly scoping', async () => {
    const { wsDir, agent } = await createEnv()
    await fsp.mkdir(path.join(wsDir, '.github', 'workflows'), { recursive: true })
    await fsp.mkdir(path.join(wsDir, 'node_modules', 'pkg'), { recursive: true })
    await fsp.writeFile(
      path.join(wsDir, '.github', 'workflows', 'release.yml'),
      ['line1', 'line2', 'line3', 'line4', 'line5'].join('\n'),
      'utf8'
    )
    await fsp.writeFile(path.join(wsDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1', 'utf8')
    await fsp.writeFile(path.join(wsDir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x00, 0x4e]))

    // builtinRuntimeOnly scoping
    const builtinNames = agent.toolRegistry
      .listAllowed({ callerKind: 'worker', runtimeId: 'builtin' })
      .map((t) => t.name)
    const unspecifiedNames = agent.toolRegistry
      .listAllowed({ callerKind: 'worker' })
      .map((t) => t.name)
    const acpNames = agent.toolRegistry
      .listAllowed({ callerKind: 'worker', runtimeId: 'opencode' })
      .map((t) => t.name)
    const extMcpNames = agent.toolRegistry
      .listAllowed({
        callerKind: 'router',
        runtimeId: 'external-mcp',
        toolPolicy: { allow: ['*'], includeDesktopTools: true, includePluginTools: true, includeMcpTools: false },
      })
      .map((t) => t.name)

    for (const name of ['fs.read_file', 'fs.list_dir', 'shell.exec']) {
      expect(builtinNames).toContain(name)
      expect(unspecifiedNames).toContain(name)
      expect(acpNames).not.toContain(name)
      expect(extMcpNames).not.toContain(name)
    }

    // fs.list_dir includes .github and skips recursing inside node_modules
    const listTool = agent.toolRegistry.get('fs.list_dir')!
    const listRes = (await listTool.execute(
      { maxDepth: 3, includeHidden: true },
      makeToolCtx({ callerKind: 'worker', workspaceRootPath: wsDir })
    )) as { ok: boolean; entries: Array<{ relativePath: string }> }
    expect(listRes.ok).toBe(true)
    const relPaths = listRes.entries.map((e) => e.relativePath.replace(/\\/g, '/'))
    expect(relPaths).toContain('.github')
    expect(relPaths).toContain('.github/workflows/release.yml')
    expect(relPaths).toContain('node_modules')
    expect(relPaths.some((p) => p.startsWith('node_modules/'))).toBe(false)

    // fs.read_file line slicing (relative + absolute) and binary guard
    const readTool = agent.toolRegistry.get('fs.read_file')!
    const sliceRes = (await readTool.execute(
      { path: '.github/workflows/release.yml', startLine: 2, endLine: 4 },
      makeToolCtx({ callerKind: 'worker', workspaceRootPath: wsDir })
    )) as { ok: boolean; content: string; totalLines: number; truncated: boolean }
    expect(sliceRes.ok).toBe(true)
    expect(sliceRes.totalLines).toBe(5)
    expect(sliceRes.truncated).toBe(true)
    expect(sliceRes.content).toBe('line2\nline3\nline4')

    const absRes = (await readTool.execute(
      { path: path.join(wsDir, '.github', 'workflows', 'release.yml') },
      makeToolCtx({ callerKind: 'worker' })
    )) as { ok: boolean; content: string }
    expect(absRes.ok).toBe(true)
    expect(absRes.content).toContain('line1')

    const binRes = (await readTool.execute(
      { path: 'bin.dat' },
      makeToolCtx({ callerKind: 'worker', workspaceRootPath: wsDir })
    )) as { ok: boolean; error: string }
    expect(binRes.ok).toBe(false)
    expect(binRes.error).toContain('二进制')

    // shell.exec runs inside workspace cwd
    const shellTool = agent.toolRegistry.get('shell.exec')!
    const okCmd =
      process.platform === 'win32'
        ? 'Write-Output "HELLO_WS"; (Get-Location).Path'
        : 'echo HELLO_WS && pwd'
    const execRes = (await shellTool.execute(
      { command: okCmd },
      makeToolCtx({ callerKind: 'worker', workspaceRootPath: wsDir })
    )) as { ok: boolean; exitCode: number; stdout: string }
    expect(execRes.ok).toBe(true)
    expect(execRes.exitCode).toBe(0)
    expect(execRes.stdout).toContain('HELLO_WS')
    expect(execRes.stdout.toLowerCase()).toContain(path.basename(wsDir).toLowerCase())

    // shell.exec timeout
    const sleepCmd = process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5'
    const timeoutRes = (await shellTool.execute(
      { command: sleepCmd, timeoutMs: 1000 },
      makeToolCtx({ callerKind: 'worker', workspaceRootPath: wsDir })
    )) as { ok: boolean; timedOut: boolean }
    expect(timeoutRes.ok).toBe(false)
    expect(timeoutRes.timedOut).toBe(true)

    // shell.exec AbortSignal cancellation
    const abortCtrl = new AbortController()
    const abortPromise = shellTool.execute(
      { command: sleepCmd, timeoutMs: 10_000 },
      makeToolCtx({ callerKind: 'worker', workspaceRootPath: wsDir, signal: abortCtrl.signal })
    ) as Promise<{ ok: boolean; aborted?: boolean }>
    setTimeout(() => abortCtrl.abort(), 180)
    const abortRes = await abortPromise
    expect(abortRes.ok).toBe(false)
    expect(abortRes.aborted).toBe(true)
  })

  it('requires approval for shell.exec under untrusted-trigger even when router approvalPolicy is trusted', async () => {
    let emittedToolCall = false
    const { ctx, wsDir, agent } = await createEnv({
      llmHandler: async () => {
        if (!emittedToolCall) {
          emittedToolCall = true
          return {
            content: '',
            toolCalls: [
              {
                id: 'tc-shell-1',
                type: 'function',
                function: {
                  name: 'shell.exec',
                  arguments: JSON.stringify({
                    command: process.platform === 'win32' ? 'Write-Output OK' : 'echo OK',
                  }),
                },
              },
            ],
            finishReason: 'tool_calls',
          }
        }
        return { content: 'done', toolCalls: [], finishReason: 'stop' }
      },
    })
    const ws = await agent.createWorkspace({ name: 'demo', rootPath: wsDir })
    const ses = await agent.createSession({ workspaceId: ws.id, runtimeId: 'builtin' })

    const approvalPromise = waitForApproval(ctx, (ev) => ev.approval.toolName === 'shell.exec')
    const sent = await agent.sendMessage({
      sessionId: ses.id,
      prompt: 'run shell',
      trustLevel: 'untrusted-trigger',
      internalRouterRun: {
        routerId: DEFAULT_SEARCH_ROUTER_ID,
        systemPrompt: 'sys',
        toolPolicy: { allow: ['*'], includeDesktopTools: true, includePluginTools: false, includeMcpTools: false },
        maxSteps: 4,
        approvalPolicy: 'trusted',
        trustLevel: 'untrusted-trigger',
        traceId: 'trc-1',
        depth: 0,
        visitedRouterIds: [DEFAULT_SEARCH_ROUTER_ID],
      },
    })
    const aprEv = await approvalPromise
    expect(aprEv.approval.risk).toBe('mutate')
    expect(aprEv.approval.allowSessionOption).toBe(false)
    agent.respondApproval(aprEv.approval.approvalId, 'deny')
    const term = await waitForRunTerminal(ctx, sent.runId)
    expect(term.type).toBe('run-done')
  })

  it('exposes router.runtime.list and restricts router.session.create to configured subagent profiles', async () => {
    const { agent, wsDir } = await createEnv()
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
            id: 'sub-coder',
            name: 'Code Worker',
            description: 'Coding, Git and CI diagnostics',
            providerKind: 'acp',
            providerId: 'opencode',
            modelId: 'default',
            enabled: true,
          },
          {
            id: 'sub-disabled-acp',
            name: 'Disabled ACP Worker',
            description: 'Points to disabled ACP runtime',
            providerKind: 'acp',
            providerId: 'dsh',
            modelId: 'default',
            enabled: true,
          },
        ],
      },
    })

    const rtTool = agent.toolRegistry.get('router.runtime.list')!
    const rtRes = (await rtTool.execute({}, makeToolCtx())) as {
      defaultRuntimeId: string
      recommendedCodingRuntimeId: string
      configuredSubagents: Array<{ id: string; available: boolean }>
      runtimes: Array<{
        id: string
        enabled: boolean
        available: boolean
        capabilities: { fileRead: boolean; dirList: boolean; shellExec: boolean; codeEdit: boolean }
      }>
    }
    expect(rtRes.defaultRuntimeId).toBe('builtin')
    expect(rtRes.recommendedCodingRuntimeId).toBe('opencode')
    expect(rtRes.configuredSubagents.some((s) => s.id === 'sub-coder' && s.available)).toBe(true)
    const builtinRt = rtRes.runtimes.find((r) => r.id === 'builtin')!
    expect(builtinRt.capabilities.fileRead).toBe(true)
    expect(builtinRt.capabilities.dirList).toBe(true)
    expect(builtinRt.capabilities.shellExec).toBe(true)
    expect(builtinRt.capabilities.codeEdit).toBe(false)

    const ws = await agent.createWorkspace({
      name: 'proj',
      rootPath: wsDir,
      defaultRuntimeId: 'opencode',
    })
    const createSesTool = agent.toolRegistry.get('router.session.create')!

    const created = (await createSesTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-coder', title: 'Subagent Session' },
      makeToolCtx()
    )) as {
      ok: boolean
      session: { runtimeId: string; parentRouterId?: string; subagentId?: string }
    }
    expect(created.ok).toBe(true)
    expect(created.session.runtimeId).toBe('opencode')
    expect(created.session.subagentId).toBe('sub-coder')
    expect(created.session.parentRouterId).toBe(DEFAULT_SEARCH_ROUTER_ID)

    const unavailable = (await createSesTool.execute(
      { workspaceId: ws.id, subagentId: 'sub-disabled-acp' },
      makeToolCtx()
    )) as { ok: boolean; code: string; availableSubagents: unknown[] }
    expect(unavailable.ok).toBe(false)
    expect(unavailable.code).toBe('SUBAGENT_UNAVAILABLE')
    expect(unavailable.availableSubagents.length).toBeGreaterThan(0)

    const missing = (await createSesTool.execute(
      { workspaceId: ws.id, subagentId: 'no-such-subagent' },
      makeToolCtx()
    )) as { ok: boolean; code: string }
    expect(missing.ok).toBe(false)
    expect(missing.code).toBe('SUBAGENT_NOT_FOUND')
  })

  it('persists parentRouterId on dispatch, injects router guidance in builtin system prompt, and auto-wakes router on blocker report without correlationId', async () => {
    const { ctx, wsDir, agent, agentRouter, llmCalls } = await createEnv({
      llmHandler: async (req) => {
        const sys = req.messages[0]?.content ?? ''
        if (sys.includes('父路由协作提示')) {
          return { content: 'worker acknowledged', toolCalls: [], finishReason: 'stop' }
        }
        return { content: 'router woke up', toolCalls: [], finishReason: 'stop' }
      },
    })
    const ws = await agent.createWorkspace({ name: 'repo', rootPath: wsDir })
    const plainSes = await agent.createSession({ workspaceId: ws.id, runtimeId: 'builtin' })
    expect(plainSes.parentRouterId).toBeUndefined()

    const router = (await agentRouter.getRouter(DEFAULT_SEARCH_ROUTER_ID))!
    const askTool = agent.toolRegistry.get('router.comm.ask')!
    const askRes = (await askTool.execute(
      { sessionId: plainSes.id, prompt: 'check CI' },
      makeToolCtx({ sessionId: 'ses-router-1', routerId: router.id })
    )) as { ok: boolean; status: string }
    expect(askRes.ok).toBe(true)
    expect(askRes.status).toBe('completed')

    const updatedSes = await agent.getSession(plainSes.id)
    expect(updatedSes?.parentRouterId).toBe(router.id)

    const workerSys = llmCalls[0]?.messages[0]?.content ?? ''
    expect(workerSys).toContain('父路由协作提示')
    expect(workerSys).toContain('session.report_to_router')
    expect(workerSys).toContain('fs.read_file')

    // Report blocker without correlationId -> defaults urgent=true & resolves source router session via dispatch fallback
    const reportTool = agent.toolRegistry.get('session.report_to_router')!
    const wokePromise = new Promise<AgentEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error('Router was not woken by blocker report'))
      }, 5000)
      const off = ctx.on('agent:event', (ev) => {
        if (ev.type === 'run-done' && ev.sessionId !== plainSes.id) {
          clearTimeout(timer)
          off()
          resolve(ev)
        }
      })
    })
    const repRes = (await reportTool.execute(
      { summary: '缺少 gh 权限', content: '无法读取 Actions 日志', kind: 'blocker' },
      makeToolCtx({
        sessionId: plainSes.id,
        callerKind: 'worker',
        routerId: router.id,
        correlationId: undefined,
      })
    )) as { ok: boolean; messageId?: string }
    expect(repRes.ok).toBe(true)

    const wokeEv = await wokePromise
    expect(wokeEv.type).toBe('run-done')
    const routerCall = llmCalls.find((c) =>
      c.messages.some((m) => m.content?.includes('[阻塞] 缺少 gh 权限'))
    )
    expect(routerCall).toBeTruthy()
  })

  it('reopens an existing plain ACP session on first router dispatch to expose session__report_to_router with previous context and turn hint', async () => {
    const { ctx, wsDir, agent } = await createEnv()
    const newSessions: Array<{ sessionId: string; mcpServers: unknown[] }> = []
    const prompts: Array<{ sessionId: string; text: string }> = []
    let toolsOnLatestPrompt: string[] = []
    let seq = 0

    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 9001,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'MockAcp', version: '1.0' },
            agentCapabilities: {
              mcpCapabilities: { http: true },
              sessionCapabilities: { close: {} },
            },
          } as never
        }
        if (method === 'session/new') {
          seq += 1
          const id = `acp-ses-${seq}`
          const p = params as { mcpServers?: unknown[] }
          newSessions.push({ sessionId: id, mcpServers: p.mcpServers ?? [] })
          return { sessionId: id } as never
        }
        if (method === 'session/close') {
          return {} as never
        }
        if (method === 'session/prompt') {
          const p = params as { sessionId: string; prompt: Array<{ text: string }> }
          prompts.push({ sessionId: p.sessionId, text: p.prompt[0]?.text ?? '' })
          const decl = newSessions.find((s) => s.sessionId === p.sessionId)?.mcpServers[0] as
            | { url: string; headers: Array<{ name: string; value: string }> }
            | undefined
          if (decl) {
            const headers: Record<string, string> = {}
            for (const h of decl.headers) headers[h.name] = h.value
            const transport = new StreamableHTTPClientTransport(new URL(decl.url), {
              requestInit: { headers },
            })
            const client = new Client({ name: 'test-acp', version: '1.0.0' })
            await client.connect(transport)
            try {
              const res = await client.listTools()
              toolsOnLatestPrompt = res.tools.map((t) => t.name)
            } finally {
              await client.close().catch(() => undefined)
            }
          }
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
    })

    const ws = await agent.createWorkspace({ name: 'acp-ws', rootPath: wsDir })
    const ses = await agent.createSession({ workspaceId: ws.id, runtimeId: 'opencode' })

    // Turn 1: plain user chat -> no session__report_to_router
    const r1 = await agent.sendMessage({
      sessionId: ses.id,
      prompt: 'Earlier user note',
      runtimeId: 'opencode',
    })
    await waitForRunTerminal(ctx, r1.runId)
    expect(toolsOnLatestPrompt).not.toContain('session__report_to_router')
    expect(newSessions.length).toBe(1)

    // Turn 2: dispatched by router -> reopens ACP session to expose session__report_to_router
    const r2 = await agent.sendMessage({
      sessionId: ses.id,
      prompt: 'Investigate build failure',
      runtimeId: 'opencode',
      callerRouterId: DEFAULT_SEARCH_ROUTER_ID,
      correlationId: 'cor-acp-1',
    })
    await waitForRunTerminal(ctx, r2.runId)
    expect(newSessions.length).toBe(2)
    expect(toolsOnLatestPrompt).toContain('session__report_to_router')
    const turn2Prompt = prompts[prompts.length - 1]!.text
    expect(turn2Prompt).toContain('<previous_session_context>')
    expect(turn2Prompt).toContain('Earlier user note')
    expect(turn2Prompt).toContain('<host_turn_context>')
    expect(turn2Prompt).toContain('session__report_to_router')
  })

  it('cancels pending approval on HTTP MCP disconnect and downgrades router.comm.ask to deliverBackToRouter without killing child', async () => {
    // 1) Verify HostToolMcpBridge fires requestSignal on premature HTTP response close
    const bridge = new HostToolMcpBridge()
    let sawSignalAbort = false
    let signalReadyResolve!: () => void
    const signalReady = new Promise<void>((r) => {
      signalReadyResolve = r
    })
    try {
      const decl = await bridge.bindSession('ses-disc', {
        listTools: () => [],
        executeTool: async (_name, _args, opts) => {
          signalReadyResolve()
          await new Promise<void>((resolve) => {
            if (opts?.requestSignal?.aborted) {
              sawSignalAbort = true
              resolve()
              return
            }
            opts?.requestSignal?.addEventListener(
              'abort',
              () => {
                sawSignalAbort = true
                resolve()
              },
              { once: true }
            )
            setTimeout(resolve, 3000)
          })
          return { ok: false, serializedOutput: '{}' }
        },
      })
      const abortCtrl = new AbortController()
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }
      for (const h of decl.headers) headers[h.name] = h.value
      const reqPromise = fetch(decl.url, {
        method: 'POST',
        headers,
        signal: abortCtrl.signal,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'dummy', arguments: {} },
        }),
      }).catch(() => null)
      await signalReady
      abortCtrl.abort()
      await reqPromise
      await new Promise((r) => setTimeout(r, 80))
      expect(sawSignalAbort).toBe(true)
    } finally {
      await bridge.dispose()
    }

    // 2) Full flow: pending approval cancelled on MCP disconnect + ask downgrade preserves child run & pushes mailbox
    let releaseChild!: () => void
    const childGate = new Promise<void>((r) => {
      releaseChild = r
    })
    let childCompleted = false
    const { ctx, wsDir, userdataDir, agent, agentRouter } = await createEnv({
      llmHandler: async (req) => {
        if (req.messages[req.messages.length - 1]?.content?.includes('slow-child')) {
          await childGate
          childCompleted = true
          return { content: 'child-final-result', toolCalls: [], finishReason: 'stop' }
        }
        return { content: 'router-ok', toolCalls: [], finishReason: 'stop' }
      },
    })
    const ws = await agent.createWorkspace({ name: 'disc-ws', rootPath: wsDir })
    const childSes = await agent.createSession({ workspaceId: ws.id, runtimeId: 'builtin' })

    const router = (await agentRouter.getRouter(DEFAULT_SEARCH_ROUTER_ID))!
    const askTool = agent.toolRegistry.get('router.comm.ask')!

    // Subcase A: MCP disconnect while waiting for approval -> approval cancelled, no dispatch created
    let mcpAbort = new AbortController()
    let capturedDecl: { url: string; headers: Array<{ name: string; value: string }> } | undefined
    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 7001,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'DiscAcp', version: '1.0' },
            agentCapabilities: { mcpCapabilities: { http: true } },
          } as never
        }
        if (method === 'session/new') {
          const p = params as { mcpServers?: Array<{ url: string; headers: Array<{ name: string; value: string }> }> }
          capturedDecl = p.mcpServers?.[0]
          return { sessionId: 'disc-ses-1' } as never
        }
        if (method === 'session/prompt') {
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          }
          for (const h of capturedDecl!.headers) headers[h.name] = h.value
          const p = fetch(capturedDecl!.url, {
            method: 'POST',
            headers,
            signal: mcpAbort.signal,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'tools/call',
              params: {
                name: 'router__comm__ask',
                arguments: { sessionId: childSes.id, prompt: 'ghost-should-not-run' },
              },
            }),
          }).catch(() => null)
          const apr = await waitForApproval(ctx, (ev) => ev.approval.toolName === 'router.comm.ask')
          mcpAbort.abort()
          await p
          await new Promise((r) => setTimeout(r, 80))
          expect(agent.listPendingApprovals().some((a) => a.approvalId === apr.approval.approvalId)).toBe(false)
          return { stopReason: 'end_turn' } as never
        }
        throw new Error(`Unexpected ${method}`)
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      approvalPolicy: 'strict',
      externalRuntimes: {
        ...cfg.externalRuntimes,
        opencode: { ...cfg.externalRuntimes.opencode, enabled: true, command: 'opencode' },
      },
    })
    await agentRouter.updateRouter(router.id, {
      runtime: { runtimeId: 'opencode', providerKind: 'acp', providerId: 'opencode' },
      approvalPolicy: 'strict',
    })
    const sendGhost = await agentRouter.dispatchToRouterSession(router.id, 'ses-missing', {
      prompt: 'trigger ask',
    })
    await waitForRunTerminal(ctx, sendGhost.runId)
    expect((await agentRouter.listDispatches()).length).toBe(0)

    // Subcase B: MCP disconnect while router.comm.ask is waiting on child -> child keeps running and delivers mailbox
    const discErr = new Error('MCP客户端已断开') as Error & {
      code?: string
      isToolTimeout?: boolean
      isMcpDisconnect?: boolean
    }
    discErr.code = 'TOOL_TIMEOUT'
    discErr.isToolTimeout = true
    discErr.isMcpDisconnect = true
    const discCtrl = new AbortController()
    const askPromise = askTool.execute(
      { sessionId: childSes.id, prompt: 'slow-child', waitTimeoutMs: 60_000 },
      makeToolCtx({ sessionId: 'ses-router-b', routerId: router.id, signal: discCtrl.signal })
    ) as Promise<{ ok: boolean; status: string; dispatchId: string }>
    await new Promise((r) => setTimeout(r, 80))
    discCtrl.abort(discErr)
    const askOut = await askPromise
    expect(askOut.ok).toBe(true)
    expect(askOut.status).toBe('running-async')

    releaseChild()
    await new Promise((r) => setTimeout(r, 150))
    expect(childCompleted).toBe(true)
    const dispatches = await agentRouter.listDispatches()
    const matched = dispatches.find((d) => d.dispatchId === askOut.dispatchId)
    expect(matched?.deliverBackToRouter).toBe(true)
    expect(matched?.status).toBe('completed')
    const storeFile = JSON.parse(
      await fsp.readFile(path.join(userdataDir, 'agent', 'router-dispatches.json'), 'utf8')
    ) as { mailbox: Array<{ dispatchId?: string; routerSessionId?: string; content: string }> }
    expect(
      storeFile.mailbox.some(
        (m) =>
          m.dispatchId === askOut.dispatchId &&
          m.routerSessionId === 'ses-router-b' &&
          m.content.includes('child-final-result')
      )
    ).toBe(true)
  })

  it('keeps macOS build non-blocking in .github/workflows/release.yml', async () => {
    const yml = await fsp.readFile(
      path.resolve(process.cwd(), '.github/workflows/release.yml'),
      'utf8'
    )
    expect(yml).toContain('skip_mac:')
    expect(yml).toMatch(/build-mac:[\s\S]*continue-on-error:\s*true/)
    expect(yml).toMatch(/build-mac:[\s\S]*runs-on:\s*macos-latest/)
    const buildSection = yml.slice(yml.indexOf('  build:'), yml.indexOf('  build-mac:'))
    expect(buildSection).toContain('windows-latest')
    expect(buildSection).toContain('ubuntu-latest')
    expect(buildSection).not.toContain('macos-latest')
    const releaseSection = yml.slice(yml.indexOf('  release:'))
    expect(releaseSection).toContain('always()')
    expect(releaseSection).toContain("needs.build.result == 'success'")
    expect(releaseSection).toContain('build-mac')
  })

  it('exposes built-in default workspace in router.workspace.list, protects it from delete, and defaults router.session.create into it with userdata/workspace cwd', async () => {
    const { userdataDir, agent, agentRouter } = await createEnv()
    await agent.updateConfig({
      agents: {
        subagents: [
          {
            id: 'sub-default-ws',
            name: 'Default WS Worker',
            description: 'General task and plugin helper',
            providerKind: 'llm',
            providerId: 'mock-test',
            modelId: 'mock-v1',
            enabled: true,
          },
        ],
      },
    })
    let capturedCwd: string | undefined
    agent.registerRuntime({
      id: 'fake-ws-acp',
      label: 'Fake WS ACP',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        capturedCwd = req.workspaceCwd
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'fake-ws-acp',
          finalText: 'done',
          steps: 1,
          ts: Date.now(),
        })
      },
    })

    const expectedDefaultDir = path.join(userdataDir, DEFAULT_WORKSPACE_DIR_NAME)
    const wsListTool = agent.toolRegistry.get('router.workspace.list')!
    const wsDeleteTool = agent.toolRegistry.get('router.workspace.delete')!
    const sesCreateTool = agent.toolRegistry.get('router.session.create')!

    const listed = (await wsListTool.execute({}, makeToolCtx())) as Array<{
      id: string
      rootPath?: string
      isDefault?: boolean
    }>
    const defaultWs = listed.find((w) => w.id === DEFAULT_WORKSPACE_ID)
    expect(defaultWs).toBeDefined()
    expect(defaultWs?.isDefault).toBe(true)
    expect(defaultWs?.rootPath).toBe(expectedDefaultDir)

    // Creating a session without workspaceId binds to DEFAULT_WORKSPACE_ID under default router
    const created = (await sesCreateTool.execute(
      { subagentId: 'sub-default-ws', title: 'Daily Task' },
      makeToolCtx()
    )) as { ok: boolean; session: { id: string; workspaceId?: string } }
    expect(created.ok).toBe(true)
    expect(created.session.workspaceId).toBe(DEFAULT_WORKSPACE_ID)

    await agent.sendMessage({
      sessionId: created.session.id,
      prompt: 'write a file',
      runtimeId: 'fake-ws-acp',
    })
    await new Promise((r) => setTimeout(r, 80))
    expect(capturedCwd).toBe(expectedDefaultDir)

    // router.workspace.delete rejects deleting default workspace and keeps its session
    const delRes = (await wsDeleteTool.execute(
      { workspaceId: DEFAULT_WORKSPACE_ID, deleteSessions: true },
      makeToolCtx()
    )) as { ok: boolean; code?: string }
    expect(delRes.ok).toBe(false)
    expect(delRes.code).toBe('DEFAULT_WORKSPACE_PROTECTED')
    expect(await agent.getSession(created.session.id)).not.toBeNull()
    expect(await agentRouter.listRouters()).toBeDefined()
  })
})
