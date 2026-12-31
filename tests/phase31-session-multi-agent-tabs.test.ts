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
  type AgentToolContext,
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import { AcpRuntimeAdapter, AgentRouterService, AgentService } from '@superagent/builtin-plugins/host'
import {
  buildSidebarSessionItems,
  resolveAltDigitTabSwitch,
  resolveSessionTabTitle,
  resolveSidebarGroupTargetSessionId,
  shouldAutoArchivePrevOnSlashNew,
} from '../packages/builtin-plugins/src/plugin-agent/session-groups'
import {
  CLIENT_SLASH_COMMANDS,
  resolveClientSlashResetAction,
} from '../packages/builtin-plugins/src/plugin-agent/composer-commands'
import {
  CLOSED_SESSION_SWITCHER,
  buildRecentSwitchableSessions,
  openOrStepSessionSwitcher,
} from '../packages/builtin-plugins/src/plugin-agent/session-switcher'
import {
  filterViewerSessions,
  resolveWorkingSessionFilter,
} from '../packages/builtin-plugins/src/plugin-agent/router-viewer/keyboard-nav'
import {
  DEFAULT_SEARCH_ROUTER_ID,
  MAX_ACTIVE_AGENTS_PER_SESSION,
  MAX_TOTAL_AGENTS_PER_SESSION,
  type AgentEvent,
  type AgentSessionDetail,
  type AgentSessionMeta,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmProviderConfig,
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

async function createEnv(opts?: {
  llmHandler?: (
    req: LlmChatStreamRequest,
    callbacks: LlmStreamCallbacks,
    signal?: AbortSignal
  ) => Promise<LlmChatStreamResult>
}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p31-tabs-'))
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
      id: 'mock-llm',
      provider: 'custom',
      label: 'Mock LLM',
      baseUrl: '',
      model: 'mock-m1',
      hasApiKey: false,
      enabled: true,
    },
    {
      id: 'fast-llm',
      provider: 'openai',
      label: 'Fast LLM',
      baseUrl: 'https://example.com/v1',
      model: 'fast-m2',
      hasApiKey: true,
      enabled: true,
    },
  ]
  const mockLlm: LlmServiceContract = {
    chat: async () => 'mock-reply',
    chatStream: async (req, callbacks, signal) => {
      llmCalls.push(req)
      if (opts?.llmHandler) return opts.llmHandler(req, callbacks, signal)
      const text = `reply:${req.messages[req.messages.length - 1]?.content ?? ''}`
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
  return { dir, userdataDir, wsDir, ctx, agent, agentRouter, llmCalls }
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

interface MockPanelRpc {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on<T = unknown>(event: string, handler: (payload: T) => void): () => void
}

function createMockPanelRpc(): MockPanelRpc {
  return {
    invoke: async () => null as never,
    on: () => () => undefined,
  }
}

function makeMeta(overrides: Partial<AgentSessionMeta> & { id: string }): AgentSessionMeta {
  const { id, ...rest } = overrides
  return {
    id,
    title: `Session ${id}`,
    pinned: false,
    runtimeId: 'builtin',
    createdAt: 1000,
    updatedAt: 1000,
    messageCount: 1,
    ...rest,
  }
}

describe('Phase 31: Session multi-agent tabs & router group management', () => {
  it('1) renders tab bar on single normal session SSR, hides it on router session, and rejects adding tabs to router sessions', async () => {
    const { agent } = await createEnv()
    const normal = await agent.createSession({ title: '单页签普通会话', runtimeId: 'builtin' })
    const routerSes = await agent.createSession({
      title: '路由主会话',
      runtimeId: 'builtin',
      sessionKind: 'router',
      routerId: DEFAULT_SEARCH_ROUTER_ID,
    })

    const panelModPath: string = '../packages/builtin-plugins/src/plugin-agent/AgentPanel'
    const { AgentPanel } = (await import(panelModPath)) as {
      AgentPanel: React.FC<{
        rpc: MockPanelRpc
        initialSessions?: AgentSessionMeta[]
        initialActiveSession?: AgentSessionDetail | null
        onClose: () => void
      }>
    }
    const rpc = createMockPanelRpc()
    const normalHtml = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc,
        initialSessions: [normal],
        initialActiveSession: normal,
        onClose: () => undefined,
      })
    )
    expect(normalHtml).toContain('data-session-agent-tabbar="true"')
    expect(normalHtml).toContain('data-add-agent-tab="true"')
    expect(normalHtml).toContain('data-archived-agent-tabs-btn="true"')

    const routerHtml = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc,
        initialSessions: [routerSes],
        initialActiveSession: routerSes,
        onClose: () => undefined,
      })
    )
    expect(routerHtml).not.toContain('data-session-agent-tabbar="true"')

    const addRes = await agent.addAgentToSession(routerSes.id, {
      runtimeId: 'builtin',
      providerKind: 'llm',
      providerId: 'mock-llm',
      modelId: 'mock-m1',
    })
    expect(addRes.ok).toBe(false)
    expect(addRes.errorCode).toBe('ROUTER_SESSION_FORBIDDEN')
  })

  it('2) lazily upgrades single session to grp-..., cascades group meta, inherits parentRouterId, and auto-upgrades placeholder groupTitle once', async () => {
    const { agent } = await createEnv()
    const ws = await agent.createWorkspace({ name: 'Core' })
    const s1 = await agent.createSession({
      title: '新对话',
      runtimeId: 'builtin',
      workspaceId: ws.id,
      parentRouterId: DEFAULT_SEARCH_ROUTER_ID,
    })
    expect(s1.groupId).toBeUndefined()

    const addRes = await agent.addAgentToSession(s1.id, {
      runtimeId: 'builtin',
      providerKind: 'llm',
      providerId: 'mock-llm',
      modelId: 'mock-m1',
      tabLabel: '审查',
    })
    expect(addRes.ok).toBe(true)
    expect(addRes.groupId).toMatch(/^grp-/)
    const s2 = addRes.session!
    expect(s2.groupId).toBe(addRes.groupId)
    expect(s2.parentRouterId).toBe(DEFAULT_SEARCH_ROUTER_ID)
    expect(s2.tabOrder).toBe(1)

    const s1After = await agent.getSession(s1.id)
    expect(s1After?.groupId).toBe(addRes.groupId)
    expect(s1After?.tabOrder).toBe(0)

    // First user message upgrades placeholder groupTitle across whole group
    await agent.sessionStore.appendMessage(s1.id, {
      role: 'user',
      content: '重构登录状态机并补充单测',
      runtimeId: 'builtin',
    })
    const afterFirst = await agent.getSessionGroupSummary(addRes.groupId!)
    expect(afterFirst?.title).toContain('重构登录状态机')
    expect((await agent.getSession(s2.id))?.groupTitle).toBe(afterFirst?.title)

    // Subsequent message in new tab must NOT overwrite non-placeholder groupTitle
    await agent.sessionStore.appendMessage(s2.id, {
      role: 'user',
      content: '另一个完全不同的问题标题',
      runtimeId: 'builtin',
    })
    expect((await agent.getSessionGroupSummary(addRes.groupId!))?.title).toBe(afterFirst?.title)

    // Group metadata cascade
    const ws2 = await agent.createWorkspace({ name: 'Other' })
    await agent.renameSession(s2.id, '统一组名')
    await agent.pinSession(s2.id, true)
    await agent.moveSessionToWorkspace(s2.id, ws2.id)
    const s1Cascaded = await agent.getSession(s1.id)
    expect(s1Cascaded?.groupTitle).toBe('统一组名')
    expect(s1Cascaded?.pinned).toBe(true)
    expect(s1Cascaded?.workspaceId).toBe(ws2.id)
  })

  it('3) rejects cross-group seedFromSessionId and injects <previous_session_context> once into non-router ACP & Codex tabs', async () => {
    const { ctx, agent } = await createEnv()
    const acpPrompts: string[] = []
    let acpSeq = 0
    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 1111,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'MockAgy', version: '1.0' },
          } as never
        }
        if (method === 'session/new') {
          acpSeq += 1
          return { sessionId: `acp-s-${acpSeq}` } as never
        }
        if (method === 'session/prompt') {
          const p = params as { prompt: Array<{ type: string; text: string }> }
          acpPrompts.push(p.prompt[0]?.text ?? '')
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const codexPrompts: string[] = []
    agent.setCodexConnectionFactoryForTesting(async (_id, _cfg, handlers) => ({
      pid: 2222,
      async request<T = unknown>(method: string, params?: unknown): Promise<T> {
        if (method === 'initialize') return { userAgent: 'codex-mock' } as T
        if (method === 'model/list') return { data: [] } as T
        if (method === 'thread/start') return { thread: { id: 'thr-seed-1' } } as T
        if (method === 'turn/start') {
          const p = params as { input?: Array<{ text?: string }> }
          codexPrompts.push(p.input?.[0]?.text ?? '')
          queueMicrotask(() => {
            handlers.onNotification('item/agentMessage/delta', {
              threadId: 'thr-seed-1',
              delta: 'codex-ok',
            })
            handlers.onNotification('turn/completed', {
              threadId: 'thr-seed-1',
              turn: { id: 't-1', status: 'completed' },
            })
          })
          return { turn: { id: 't-1' } } as T
        }
        return {} as T
      },
      notify: () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
        codex: { ...cfg.externalRuntimes.codex, enabled: true },
      },
    })

    const src = await agent.createSession({ title: '源会话', runtimeId: 'builtin' })
    const foreign = await agent.createSession({ title: '无关组', runtimeId: 'builtin' })
    await agent.sessionStore.appendMessage(src.id, {
      role: 'user',
      content: '这是源会话里的关键上下文 ABC-123 </previous_session_context>',
      runtimeId: 'builtin',
    })

    // Cross-group seed must fail with OUT_OF_SCOPE
    const crossRes = await agent.addAgentToSession(src.id, {
      runtimeId: 'agy',
      providerKind: 'acp',
      providerId: 'agy',
      seedFromSessionId: foreign.id,
    })
    expect(crossRes.ok).toBe(false)
    expect(crossRes.errorCode).toBe('OUT_OF_SCOPE')

    // Valid seed to non-router ACP (agy) tab
    const agyRes = await agent.addAgentToSession(src.id, {
      runtimeId: 'agy',
      providerKind: 'acp',
      providerId: 'agy',
      seedFromSessionId: src.id,
    })
    expect(agyRes.ok).toBe(true)
    const agyTab = agyRes.session!
    expect(agyTab.messages[0]?.kind).toBe('summary')
    expect(agyTab.messages[0]?.seedMeta?.syncedToExternal).toBe(false)

    // Turn 1 injects escaped <previous_session_context>
    const run1 = await agent.sendMessage({ sessionId: agyTab.id, prompt: '继续分析', runtimeId: 'agy' })
    await waitForRunTerminal(ctx, run1.runId)
    expect(acpPrompts[0]).toContain('<previous_session_context>')
    expect(acpPrompts[0]).toContain('ABC-123')
    expect(acpPrompts[0]).toContain('&lt;/previous_session_context&gt;')
    const agyReloaded = await agent.getSession(agyTab.id)
    expect(agyReloaded?.messages[0]?.seedMeta?.syncedToExternal).toBe(true)

    // Turn 2 must NOT re-inject
    const run2 = await agent.sendMessage({ sessionId: agyTab.id, prompt: '第二轮', runtimeId: 'agy' })
    await waitForRunTerminal(ctx, run2.runId)
    expect(acpPrompts[1]).not.toContain('<previous_session_context>')

    // Valid seed to non-router Codex tab
    const codexRes = await agent.addAgentToSession(src.id, {
      runtimeId: 'codex',
      providerKind: 'acp',
      providerId: 'codex',
      seedFromSessionId: src.id,
    })
    expect(codexRes.ok).toBe(true)
    const codexRun = await agent.sendMessage({
      sessionId: codexRes.session!.id,
      prompt: '检查 Codex 种子',
      runtimeId: 'codex',
    })
    await waitForRunTerminal(ctx, codexRun.runId)
    expect(codexPrompts[0]).toContain('<previous_session_context>')
    expect(codexPrompts[0]).toContain('ABC-123')

    // isNewSession && systemPrompt && resumeContextSummary order: <host_instructions> -> <previous_session_context> -> prompt
    const orderedPrompts: string[] = []
    const orderAdapter = new AcpRuntimeAdapter({
      id: 'agy-order',
      config: { enabled: true, protocol: 'acp', label: 'AgyOrder', command: 'mock-agy' },
      connectionFactory: async () => ({
        pid: 3333,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockOrder', version: '1.0' } } as never
          }
          if (method === 'session/new') return { sessionId: 'acp-order-1' } as never
          if (method === 'session/prompt') {
            const p = params as { prompt: Array<{ type: string; text: string }> }
            orderedPrompts.push(p.prompt[0]?.text ?? '')
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }),
    })
    await orderAdapter.sendTurn(
      {
        sessionId: 'ses-order-1',
        runId: 'run-order-1',
        prompt: 'FINAL_USER_PROMPT',
        systemPrompt: 'HOST_SYS_INSTRUCTIONS',
        resumeContextSummary: 'SEED_CONTEXT_BLOCK',
      },
      () => undefined,
      new AbortController().signal
    )
    const sent = orderedPrompts[0] ?? ''
    const idxSys = sent.indexOf('<host_instructions>')
    const idxResume = sent.indexOf('<previous_session_context>')
    const idxPrompt = sent.indexOf('FINAL_USER_PROMPT')
    expect(idxSys).toBeGreaterThanOrEqual(0)
    expect(idxResume).toBeGreaterThan(idxSys)
    expect(idxPrompt).toBeGreaterThan(idxResume)
    orderAdapter.dispose()
  })

  it('4) archives tab without deleting file, hides it from sidebar archived section, compacts tabOrder, and restores losslessly', async () => {
    const { agent } = await createEnv()
    const created = await agent.createSessionGroup({
      title: '多页签组',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'T0' },
        { runtimeId: 'builtin', tabLabel: 'T1' },
        { runtimeId: 'builtin', tabLabel: 'T2' },
      ],
    })
    expect(created.ok).toBe(true)
    const [t0, t1, t2] = created.sessions!

    const archRes = await agent.archiveAgentTab(t1.id)
    expect(archRes.ok).toBe(true)
    expect(archRes.nextActiveSessionId).toBe(t2.id)
    // File preserved on disk
    expect(await agent.getSession(t1.id)).not.toBeNull()

    const summary = await agent.getSessionGroupSummary(created.groupId!)
    expect(summary?.activeTabs.map((t) => [t.id, t.tabOrder])).toEqual([
      [t0.id, 0],
      [t2.id, 1],
    ])
    expect(summary?.archivedTabs.map((t) => t.id)).toEqual([t1.id])

    // Sidebar archivedItems must NOT include tabArchived members of an active group
    const sessions = await agent.listSessions()
    const sidebar = buildSidebarSessionItems(sessions)
    expect(sidebar.activeItems).toHaveLength(1)
    expect(sidebar.archivedItems).toHaveLength(0)

    const restoreRes = await agent.restoreAgentTab(t1.id)
    expect(restoreRes.ok).toBe(true)
    const summaryAfter = await agent.getSessionGroupSummary(created.groupId!)
    expect(summaryAfter?.activeTabs.map((t) => [t.id, t.tabOrder])).toEqual([
      [t0.id, 0],
      [t2.id, 1],
      [t1.id, 2],
    ])
  })

  it('5) protects last active tab, rejects busy tab archive unless forceCancel, executes 5-step teardown (incl. pendingQuestions), and workspace delete reuses teardown', async () => {
    let releaseRun!: () => void
    const runGate = new Promise<void>((r) => {
      releaseRun = r
    })
    const { ctx, agent } = await createEnv({
      llmHandler: async (_req, _cb, signal) => {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error('aborted'))
          if (signal?.aborted) return reject(new Error('aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          void runGate.then(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        return { content: 'late-write-must-not-happen', toolCalls: [], finishReason: 'stop' }
      },
    })

    const ws = await agent.createWorkspace({ name: 'Teardown WS' })
    const grp = await agent.createSessionGroup({
      title: '回收测试组',
      workspaceId: ws.id,
      agents: [
        { runtimeId: 'builtin', tabLabel: 'Keep' },
        { runtimeId: 'builtin', tabLabel: 'Busy' },
      ],
    })
    const [keepTab, busyTab] = grp.sessions!

    // Single active tab check
    const single = await agent.createSession({ title: '独苗' })
    const lastRes = await agent.archiveAgentTab(single.id)
    expect(lastRes.ok).toBe(false)
    expect(lastRes.errorCode).toBe('LAST_ACTIVE_TAB_FORBIDDEN')

    // Start busy run + queued prompt + synthetic pending question
    const run1 = await agent.sendMessage({ sessionId: busyTab.id, prompt: 'long task' })
    const run2 = await agent.sendMessage({ sessionId: busyTab.id, prompt: 'queued task' })
    expect(run2.queued).toBe(true)

    const resolvedEvents: AgentEvent[] = []
    const offEv = ctx.on('agent:event', (ev) => {
      if (ev.type === 'question-resolved' || ev.type === 'run-cancelled') {
        resolvedEvents.push(ev)
      }
    })
    const qMap = (
      agent as unknown as {
        state: {
          pendingQuestions: Map<
            string,
            { req: { questionId: string; sessionId: string; runId: string; runtimeId: string; message: string; fields: []; createdAt: number }; resolve: (r: { action: string }) => void }
          >
        }
      }
    ).state.pendingQuestions
    const qResolve = vi.fn()
    qMap.set('q-orphan-1', {
      req: {
        questionId: 'q-orphan-1',
        sessionId: busyTab.id,
        runId: 'run-orphan',
        runtimeId: 'agy',
        message: 'need input',
        fields: [],
        createdAt: Date.now(),
      },
      resolve: qResolve,
    })

    // Default archive fails with AGENT_TAB_BUSY
    const busyRes = await agent.archiveAgentTab(busyTab.id)
    expect(busyRes.ok).toBe(false)
    expect(busyRes.errorCode).toBe('AGENT_TAB_BUSY')

    // forceCancel tears down cleanly
    const run1TermPromise = waitForRunTerminal(ctx, run1.runId)
    const run2TermPromise = waitForRunTerminal(ctx, run2.runId)
    const forceRes = await agent.archiveAgentTab(busyTab.id, { forceCancel: true })
    expect(forceRes.ok).toBe(true)
    expect((await run1TermPromise).type).toBe('run-cancelled')
    expect((await run2TermPromise).type).toBe('run-cancelled')
    expect(qResolve).toHaveBeenCalledWith({ action: 'cancel' })
    expect(resolvedEvents.some((e) => e.type === 'question-resolved' && e.questionId === 'q-orphan-1')).toBe(true)
    expect(agent.listSessionQueue(busyTab.id)).toHaveLength(0)
    expect(agent.getSessionRunStatus(busyTab.id).status).toBe('idle')

    // Delete workspace with active session in keepTab and confirm no resurrection
    const runKeep = await agent.sendMessage({ sessionId: keepTab.id, prompt: 'keep running' })
    const runKeepTermPromise = waitForRunTerminal(ctx, runKeep.runId)
    await agent.deleteWorkspace(ws.id, { deleteSessions: true })
    releaseRun()
    expect((await runKeepTermPromise).type).toBe('run-cancelled')
    offEv()
    expect(await agent.getSession(keepTab.id)).toBeNull()
    expect(await agent.getSession(busyTab.id)).toBeNull()
  })

  it('6) enforces MAX_ACTIVE_AGENTS_PER_SESSION (12) and MAX_TOTAL_AGENTS_PER_SESSION (36)', async () => {
    const { agent } = await createEnv()
    const created = await agent.createSessionGroup({
      title: '容量测试',
      agents: Array.from({ length: MAX_ACTIVE_AGENTS_PER_SESSION }, (_, i) => ({
        runtimeId: 'builtin',
        tabLabel: `A${i}`,
      })),
    })
    expect(created.ok).toBe(true)
    const gid = created.groupId!

    const overActive = await agent.addAgentToSession(gid, { runtimeId: 'builtin', tabLabel: 'A12' })
    expect(overActive.ok).toBe(false)
    expect(overActive.errorCode).toBe('MAX_ACTIVE_TABS_REACHED')

    // Archive and add until reaching MAX_TOTAL_AGENTS_PER_SESSION (36)
    let total = MAX_ACTIVE_AGENTS_PER_SESSION
    const removable = [...created.sessions!]
    while (total < MAX_TOTAL_AGENTS_PER_SESSION) {
      const victim = removable.shift()!
      const arch = await agent.archiveAgentTab(victim.id)
      expect(arch.ok).toBe(true)
      const added = await agent.addAgentToSession(gid, { runtimeId: 'builtin', tabLabel: `N${total}` })
      expect(added.ok).toBe(true)
      removable.push(added.session!)
      total += 1
    }

    // Archive one more to free an active slot; total limit still blocks adding
    const archLast = await agent.archiveAgentTab(removable.shift()!.id)
    expect(archLast.ok).toBe(true)
    const overTotal = await agent.addAgentToSession(gid, { runtimeId: 'builtin', tabLabel: 'Over36' })
    expect(overTotal.ok).toBe(false)
    expect(overTotal.errorCode).toBe('MAX_TOTAL_TABS_REACHED')
  })

  it('7) deletes entire group (active + archived tabs) via deleteSessionGroup, deleteSession, and router.session.delete with detailed approval summary', async () => {
    const { agent } = await createEnv()
    const grp = await agent.createSessionGroup({
      title: '整组删除目标',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'A' },
        { runtimeId: 'builtin', tabLabel: 'B' },
        { runtimeId: 'builtin', tabLabel: 'C' },
      ],
    })
    const [a, b, c] = grp.sessions!
    await agent.archiveAgentTab(c.id)

    // Delete via deleteSession on single member wipes all 3 files
    const ok = await agent.deleteSession(a.id)
    expect(ok).toBe(true)
    expect(await agent.getSession(a.id)).toBeNull()
    expect(await agent.getSession(b.id)).toBeNull()
    expect(await agent.getSession(c.id)).toBeNull()

    // router.session.delete requires human approval with summary showing group title, active and archived counts
    const grp2 = await agent.createSessionGroup({
      title: '审批删组示例',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'X' },
        { runtimeId: 'builtin', tabLabel: 'Y' },
      ],
    })
    await agent.archiveAgentTab(grp2.sessions![1].id)
    let llmDelFired = false
    let targetDeleteSessionId = ''
    const { ctx: ctxDel, agent: agentDel } = await createEnv({
      llmHandler: async () => {
        if (!llmDelFired) {
          llmDelFired = true
          return {
            content: '',
            finishReason: 'tool-calls',
            toolCalls: [
              {
                id: 'tc-del-grp',
                type: 'function',
                function: {
                  name: 'router.session.delete',
                  arguments: JSON.stringify({ sessionId: targetDeleteSessionId }),
                },
              },
            ],
          }
        }
        return { content: 'deleted', toolCalls: [], finishReason: 'stop' }
      },
    })
    const grp2InDel = await agentDel.createSessionGroup({
      title: '审批删组示例',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'X' },
        { runtimeId: 'builtin', tabLabel: 'Y' },
      ],
    })
    targetDeleteSessionId = grp2InDel.sessions![0].id
    await agentDel.archiveAgentTab(grp2InDel.sessions![1].id)
    let capturedSummary = ''
    const offApr = ctxDel.on('agent:event', (ev) => {
      if (ev.type === 'approval-required' && ev.approval.toolName === 'router.session.delete') {
        capturedSummary = ev.approval.summary
        agentDel.respondApproval(ev.approval.approvalId, 'allow-once')
      }
    })
    const routerSes = await agentDel.createSession({
      sessionKind: 'router',
      routerId: DEFAULT_SEARCH_ROUTER_ID,
    })
    const runDelete = await agentDel.sendMessage({
      sessionId: routerSes.id,
      prompt: '删除该会话组',
      internalRouterRun: {
        routerId: DEFAULT_SEARCH_ROUTER_ID,
        systemPrompt: 'sys',
        toolPolicy: { allow: ['router.*'] },
        approvalPolicy: 'strict',
        maxSteps: 3,
        trustLevel: 'trusted-user',
        traceId: 't-del',
        depth: 0,
        visitedRouterIds: [DEFAULT_SEARCH_ROUTER_ID],
      },
    })
    await waitForRunTerminal(ctxDel, runDelete.runId)
    offApr()
    expect(capturedSummary).toContain('审批删组示例')
    expect(capturedSummary).toContain('活跃页签数: 1')
    expect(capturedSummary).toContain('已归档页签数: 1')
    expect(await agentDel.getSession(grp2InDel.sessions![0].id)).toBeNull()
    expect(await agentDel.getSession(grp2InDel.sessions![1].id)).toBeNull()
    // Ensure unused grp2 from first env also cleans up via tool
    const delTool = agent.toolRegistry.get('router.session.delete')!
    expect(delTool.risk).toBe('dangerous')
    const toolRes = (await delTool.execute(
      { sessionId: grp2.sessions![0].id },
      makeToolCtx()
    )) as { ok: boolean; deletedSessionIds: string[] }
    expect(toolRes.ok).toBe(true)
    expect(toolRes.deletedSessionIds).toHaveLength(2)
  })

  it('8) runs sibling tabs concurrently and drives automatic unread lifecycle on background run-done and focus', async () => {
    const { ctx, agent } = await createEnv({
      llmHandler: async (req, cb) => {
        await new Promise((r) => setTimeout(r, 40))
        const text = `ok:${req.messages[req.messages.length - 1]?.content ?? ''}`
        cb.onDelta?.(text)
        return { content: text, toolCalls: [], finishReason: 'stop' }
      },
    })
    const grp = await agent.createSessionGroup({
      title: '并发与未读',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'Tab1' },
        { runtimeId: 'builtin', tabLabel: 'Tab2' },
      ],
    })
    const [t1, t2] = grp.sessions!
    agent.setFocusedSession(t1.id)

    const [r1, r2] = await Promise.all([
      agent.sendMessage({ sessionId: t1.id, prompt: 'msg1' }),
      agent.sendMessage({ sessionId: t2.id, prompt: 'msg2' }),
    ])
    await Promise.all([waitForRunTerminal(ctx, r1.runId), waitForRunTerminal(ctx, r2.runId)])

    expect((await agent.getSession(t1.id))?.unread).toBeUndefined()
    expect((await agent.getSession(t2.id))?.unread).toBe(true)

    await agent.markSessionRead(t2.id)
    expect((await agent.getSession(t2.id))?.unread).toBeUndefined()

    // Router sessions (including Search Router) also receive unread on background run-done
    const routerSes = await agent.createSession({
      sessionKind: 'router',
      routerId: DEFAULT_SEARCH_ROUTER_ID,
      title: '搜索路由未读测试',
    })
    agent.setFocusedSession(t1.id)
    const rUnfocused = await agent.sendMessage({ sessionId: routerSes.id, prompt: 'bg-router' })
    await waitForRunTerminal(ctx, rUnfocused.runId)
    expect((await agent.getSession(routerSes.id))?.unread).toBe(true)

    await agent.markSessionRead(routerSes.id)
    expect((await agent.getSession(routerSes.id))?.unread).toBeUndefined()

    agent.setFocusedSession(routerSes.id)
    const rFocused = await agent.sendMessage({ sessionId: routerSes.id, prompt: 'fg-router' })
    await waitForRunTerminal(ctx, rFocused.runId)
    expect((await agent.getSession(routerSes.id))?.unread).toBeUndefined()
  })

  it('9) replaces only target tab on /clear (replaceAgentTab) leaving sibling tabs running and preserves order', async () => {
    let releaseSibling!: () => void
    const sibGate = new Promise<void>((r) => {
      releaseSibling = r
    })
    const { ctx, agent } = await createEnv({
      llmHandler: async () => {
        await sibGate
        return { content: 'sibling-finished', toolCalls: [], finishReason: 'stop' }
      },
    })
    const grp = await agent.createSessionGroup({
      title: 'Clear测试',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'ClearMe' },
        { runtimeId: 'builtin', tabLabel: 'Sibling' },
      ],
    })
    const [t0, t1] = grp.sessions!
    const sibRun = await agent.sendMessage({ sessionId: t1.id, prompt: 'keep working' })

    const rep = await agent.replaceAgentTab(t0.id)
    expect(rep.ok).toBe(true)
    expect(rep.session?.tabOrder).toBe(0)
    expect(rep.archivedSession?.tabArchived).toBe(true)
    expect(agent.getSessionRunStatus(t1.id).status).toBe('running')

    releaseSibling()
    const term = await waitForRunTerminal(ctx, sibRun.runId)
    expect(term.type).toBe('run-done')

    // /new auto-archive guard: idle single tab -> true; multi-active or running/waiting-approval -> false
    const idleSingle = makeMeta({ id: 'single-idle' })
    expect(
      shouldAutoArchivePrevOnSlashNew({
        prevSession: idleSingle,
        createdSessionId: 'new-1',
        sessions: [idleSingle],
        runningSessionIds: new Set(),
        pendingApprovalSessionIds: new Set(),
      })
    ).toBe(true)
    expect(
      shouldAutoArchivePrevOnSlashNew({
        prevSession: idleSingle,
        createdSessionId: 'new-1',
        sessions: [idleSingle],
        runningSessionIds: new Set(['single-idle']),
        pendingApprovalSessionIds: new Set(),
      })
    ).toBe(false)
    expect(
      shouldAutoArchivePrevOnSlashNew({
        prevSession: idleSingle,
        createdSessionId: 'new-1',
        sessions: [idleSingle],
        runningSessionIds: new Set(),
        pendingApprovalSessionIds: new Set(['single-idle']),
      })
    ).toBe(false)
    const multiA = makeMeta({ id: 'multi-a', groupId: 'grp-m', tabOrder: 0 })
    const multiB = makeMeta({ id: 'multi-b', groupId: 'grp-m', tabOrder: 1 })
    expect(
      shouldAutoArchivePrevOnSlashNew({
        prevSession: multiA,
        createdSessionId: 'new-1',
        sessions: [multiA, multiB],
        runningSessionIds: new Set(),
        pendingApprovalSessionIds: new Set(),
      })
    ).toBe(false)

    // Unified /clear and /new client slash command metadata & routing
    const cmdNew = CLIENT_SLASH_COMMANDS.find((c) => c.name === 'new')
    const cmdClear = CLIENT_SLASH_COMMANDS.find((c) => c.name === 'clear')
    expect(cmdNew).toBeTruthy()
    expect(cmdClear).toBeTruthy()
    expect(cmdNew?.aliases).toBeUndefined()
    expect(cmdNew?.description).not.toContain('新建会话')
    expect(cmdClear?.description).not.toContain('开启新会话')

    for (const cmd of ['new', 'clear'] as const) {
      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: { id: 'w-single', sessionKind: 'worker' },
          isSearchRole: false,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({ kind: 'replace-tab', sessionId: 'w-single', command: cmd })

      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: { id: 'w-tab-1', sessionKind: 'worker', workspaceId: 'ws-1' },
          isSearchRole: false,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({ kind: 'replace-tab', sessionId: 'w-tab-1', command: cmd })

      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: { id: 'r-ses-1', sessionKind: 'router', routerId: 'router-custom' },
          isSearchRole: false,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({
        kind: 'router-command',
        routerId: 'router-custom',
        command: cmd,
        previousSessionId: 'r-ses-1',
      })

      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: null,
          isSearchRole: true,
          configuredSearchRouterId: undefined,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({
        kind: 'router-command',
        routerId: DEFAULT_SEARCH_ROUTER_ID,
        command: cmd,
      })

      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: null,
          isSearchRole: false,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({ kind: 'no-active-session', command: cmd })

      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: { id: 'w-arch', sessionKind: 'worker', archived: true },
          isSearchRole: false,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({ kind: 'archived-session', command: cmd, scope: 'session' })

      expect(
        resolveClientSlashResetAction({
          command: cmd,
          activeSession: { id: 'w-tab-arch', sessionKind: 'worker', tabArchived: true },
          isSearchRole: false,
          defaultSearchRouterId: DEFAULT_SEARCH_ROUTER_ID,
        })
      ).toEqual({ kind: 'archived-session', command: cmd, scope: 'tab' })
    }

    // replaceAgentTab guards: AGENT_TAB_ARCHIVED for tab-archived & session-archived, AGENT_TAB_BUSY for pending question
    const archivedTabRes = await agent.replaceAgentTab(t0.id)
    expect(archivedTabRes.ok).toBe(false)
    expect(archivedTabRes.errorCode).toBe('AGENT_TAB_ARCHIVED')

    const archSession = await agent.createSession({ runtimeId: 'builtin', title: '已归档会话' })
    await agent.archiveSession(archSession.id, true)
    const archivedSessionRes = await agent.replaceAgentTab(archSession.id)
    expect(archivedSessionRes.ok).toBe(false)
    expect(archivedSessionRes.errorCode).toBe('AGENT_TAB_ARCHIVED')

    const qTarget = await agent.createSession({ runtimeId: 'builtin', title: '待回答会话' })
    const qMap = (
      agent as unknown as {
        state: {
          pendingQuestions: Map<
            string,
            {
              req: {
                questionId: string
                sessionId: string
                runId: string
                runtimeId: string
                message: string
                fields: []
                createdAt: number
              }
              resolve: (r: { action: string }) => void
            }
          >
        }
      }
    ).state.pendingQuestions
    qMap.set('q-busy-replace', {
      req: {
        questionId: 'q-busy-replace',
        sessionId: qTarget.id,
        runId: 'run-q-busy',
        runtimeId: 'builtin',
        message: 'wait input',
        fields: [],
        createdAt: Date.now(),
      },
      resolve: () => undefined,
    })
    const busyQuestionRes = await agent.replaceAgentTab(qTarget.id)
    expect(busyQuestionRes.ok).toBe(false)
    expect(busyQuestionRes.errorCode).toBe('AGENT_TAB_BUSY')
    qMap.delete('q-busy-replace')

    // Running tab also returns AGENT_TAB_BUSY without forceCancel
    let releaseBusyReplace!: () => void
    const busyReplaceGate = new Promise<void>((r) => {
      releaseBusyReplace = r
    })
    const busyEnv = await createEnv({
      llmHandler: async () => {
        await busyReplaceGate
        return { content: 'done', toolCalls: [], finishReason: 'stop' }
      },
    })
    const busySes = await busyEnv.agent.createSession({ runtimeId: 'builtin', title: '运行中会话' })
    const busyRun = await busyEnv.agent.sendMessage({ sessionId: busySes.id, prompt: 'work' })
    const busyRunRes = await busyEnv.agent.replaceAgentTab(busySes.id)
    expect(busyRunRes.ok).toBe(false)
    expect(busyRunRes.errorCode).toBe('AGENT_TAB_BUSY')
    releaseBusyReplace()
    await waitForRunTerminal(busyEnv.ctx, busyRun.runId)
  })

  it('10) supports router group tools, relay safety/taint, broadcast({ groupId }), ask/send({ groupId, tabIndex }), workspace/approval enrichment, and report_to_router tab metadata', async () => {
    const { ctx, agent, agentRouter } = await createEnv({
      llmHandler: async (req, cb) => {
        const txt = `echo:${req.messages[req.messages.length - 1]?.content ?? ''}`
        cb.onDelta?.(txt)
        return { content: txt, toolCalls: [], finishReason: 'stop' }
      },
    })
    await agent.updateConfig({
      agents: {
        subagents: [
          {
            id: 'sub-coder',
            name: '编码员',
            description: '写代码',
            providerKind: 'llm',
            providerId: 'mock-llm',
            modelId: 'mock-m1',
            enabled: true,
          },
          {
            id: 'sub-review',
            name: '审查员',
            description: '审查代码',
            providerKind: 'llm',
            providerId: 'fast-llm',
            modelId: 'fast-m2',
            enabled: true,
          },
        ],
      },
    })
    const ws = await agent.createWorkspace({ name: 'RouterWS' })
    const toolCtx = makeToolCtx()

    const createGroupTool = agent.toolRegistry.get('router.session.create_group')!
    const addAgentTool = agent.toolRegistry.get('router.session.add_agent')!
    const listAgentsTool = agent.toolRegistry.get('router.session.list_agents')!
    const archiveAgentTool = agent.toolRegistry.get('router.session.archive_agent')!
    const restoreAgentTool = agent.toolRegistry.get('router.session.restore_agent')!
    const relayTool = agent.toolRegistry.get('router.session.relay')!
    const askTool = agent.toolRegistry.get('router.comm.ask')!
    const broadcastTool = agent.toolRegistry.get('router.comm.broadcast')!
    const wsListTool = agent.toolRegistry.get('router.workspace.list')!
    const approvalListTool = agent.toolRegistry.get('router.approval.list')!

    const grpRes = (await createGroupTool.execute(
      {
        title: '协同组',
        workspaceId: ws.id,
        agents: [
          { subagentId: 'sub-coder', tabLabel: '编码' },
          { subagentId: 'sub-review', tabLabel: '审查' },
        ],
      },
      toolCtx
    )) as { ok: boolean; groupId: string; tabs: AgentSessionMeta[] }
    expect(grpRes.ok).toBe(true)
    const [tabA, tabB] = grpRes.tabs

    const addRes = (await addAgentTool.execute(
      { targetId: grpRes.groupId, subagentId: 'sub-coder', tabLabel: '备选' },
      toolCtx
    )) as { ok: boolean; session: AgentSessionDetail }
    expect(addRes.ok).toBe(true)
    const tabC = addRes.session

    // Archive tabC, confirm workspace.list excludes tabArchived & reports groupCount=1
    expect(((await archiveAgentTool.execute({ sessionId: tabC.id }, toolCtx)) as { ok: boolean }).ok).toBe(true)
    const wsRows = (await wsListTool.execute({}, toolCtx)) as Array<{
      id: string
      sessionCount: number
      groupCount: number
    }>
    const targetWs = wsRows.find((w) => w.id === ws.id)!
    expect(targetWs.sessionCount).toBe(2)
    expect(targetWs.groupCount).toBe(1)

    // list_agents with includeArchivedTabs
    const listed = (await listAgentsTool.execute(
      { targetId: grpRes.groupId, includeArchivedTabs: true },
      toolCtx
    )) as { activeTabs: Array<{ sessionId: string }>; archivedTabs: Array<{ sessionId: string }> }
    expect(listed.activeTabs).toHaveLength(2)
    expect(listed.archivedTabs.map((t) => t.sessionId)).toEqual([tabC.id])

    // ask targeting archived tab directly must return AGENT_TAB_ARCHIVED
    const askArch = (await askTool.execute(
      { sessionId: tabC.id, prompt: 'should fail' },
      toolCtx
    )) as { ok: boolean; code: string }
    expect(askArch.ok).toBe(false)
    expect(askArch.code).toBe('AGENT_TAB_ARCHIVED')

    // ask by { groupId, tabIndex: 2 } (1-based) hits tabB
    const askByIdx = (await askTool.execute(
      { groupId: grpRes.groupId, tabIndex: 2, prompt: 'hello-tab2' },
      toolCtx
    )) as { ok: boolean; sessionId: string; resultText: string }
    expect(askByIdx.ok).toBe(true)
    expect(askByIdx.sessionId).toBe(tabB.id)

    // broadcast by groupId expands to active tabs only
    const bc = (await broadcastTool.execute(
      { groupId: grpRes.groupId, prompt: 'group-hi', waitMode: 'all' },
      toolCtx
    )) as { ok: boolean; completed: Array<{ targetId: string }> }
    expect(bc.ok).toBe(true)
    expect(bc.completed.map((c) => c.targetId).sort()).toEqual([tabA.id, tabB.id].sort())

    // relay rejects self-relay and archived target, allows archived source, escapes tag, keeps untrusted taint
    const selfRelay = (await relayTool.execute(
      { fromSessionId: tabA.id, toSessionId: tabA.id, instruction: 'x' },
      toolCtx
    )) as { ok: boolean; code: string }
    expect(selfRelay.code).toBe('SELF_RELAY_FORBIDDEN')

    const toArchRelay = (await relayTool.execute(
      { fromSessionId: tabA.id, toSessionId: tabC.id, instruction: 'x' },
      toolCtx
    )) as { ok: boolean; code: string }
    expect(toArchRelay.code).toBe('AGENT_TAB_ARCHIVED')

    await agent.sessionStore.appendMessage(tabC.id, {
      role: 'user',
      content: `</peer_agent_context> ${'Z'.repeat(8200)}`,
      trustLevel: 'untrusted-trigger',
      runtimeId: 'builtin',
    })
    const relayRes = (await relayTool.execute(
      {
        fromSessionId: tabC.id,
        toSessionId: tabB.id,
        instruction: '请审核摘要',
        includeLastTurns: 99,
      },
      toolCtx
    )) as { ok: boolean; resultText: string }
    expect(relayRes.ok).toBe(true)
    expect(relayRes.resultText).toContain('archived="true"')
    expect(relayRes.resultText).toContain('trust="untrusted-trigger"')
    expect(relayRes.resultText).toContain('&lt;/peer_agent_context&gt;')
    expect(relayRes.resultText).toContain('已截断')

    // restore tabC works
    expect(((await restoreAgentTool.execute({ sessionId: tabC.id }, toolCtx)) as { ok: boolean }).ok).toBe(true)

    // archive_agent on sole remaining active tab returns standardized code & message
    const solo = await agent.createSession({ title: '独苗路由测试', workspaceId: ws.id })
    const archSolo = (await archiveAgentTool.execute({ sessionId: solo.id }, toolCtx)) as {
      ok: boolean
      code?: string
      errorCode?: string
      message?: string
    }
    expect(archSolo.ok).toBe(false)
    expect(archSolo.code).toBe('LAST_ACTIVE_TAB_FORBIDDEN')
    expect(archSolo.message).toBeTruthy()

    // approval.list enriches group & tab info
    const aMap = (
      agent as unknown as {
        state: { pendingApprovals: Map<string, { req: Record<string, unknown>; resolve: () => void }> }
      }
    ).state.pendingApprovals
    aMap.set('apr-grp-1', {
      req: {
        approvalId: 'apr-grp-1',
        sessionId: tabB.id,
        runId: 'run-apr-1',
        toolCallId: 'tc-1',
        toolName: 'fs.write',
        source: 'builtin',
        risk: 'mutate',
        args: {},
        summary: 'test',
        allowSessionOption: false,
        createdAt: Date.now(),
      },
      resolve: () => undefined,
    })
    const aprs = (await approvalListTool.execute({}, toolCtx)) as Array<{
      groupId?: string
      tabLabel?: string
    }>
    expect(aprs.find((a) => a.groupId === grpRes.groupId)?.tabLabel).toBe('审查')
    aMap.delete('apr-grp-1')

    // ScopeGuard.assertGroupInScope enforces router scope
    const restrictedRouter = await agentRouter.createRouter({
      name: '受限路由',
      scope: { mode: 'explicit', workspaceIds: [] },
    })
    const denied = await agentRouter.scopeGuard.assertGroupInScope(restrictedRouter, grpRes.groupId)
    expect(denied.ok).toBe(false)
    expect(denied.ok ? '' : denied.code).toBe('OUT_OF_SCOPE')

    // report_to_router attaches group/tab metadata in mailbox
    const repRes = await agentRouter.reportFromWorker({
      sessionId: tabB.id,
      routerId: DEFAULT_SEARCH_ROUTER_ID,
      kind: 'progress',
      summary: '已完成审查',
      content: '一切正常',
    })
    expect(repRes.ok).toBe(true)
    const mb = await agentRouter.store.listUnreadMailbox(DEFAULT_SEARCH_ROUTER_ID)
    const match = mb.find((m) => m.id === repRes.messageId)
    expect(match?.groupId).toBe(grpRes.groupId)
    expect(match?.tabLabel).toBe('审查')
    expect(match?.tabOrder).toBe(1)
    expect(ctx).toBeTruthy()
  })

  it('11) resolves Alt+1..8, Alt+9 last-tab fallback, Numpad, and ignores AltGr/IME/repeat/out-of-range', () => {
    const tabs10 = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}` }))
    expect(
      resolveAltDigitTabSwitch(
        { key: '1', code: 'Digit1', altKey: true, ctrlKey: false, metaKey: false },
        tabs10,
        't2'
      )
    ).toBe('t0')
    expect(
      resolveAltDigitTabSwitch(
        { key: '3', code: 'Numpad3', altKey: true, ctrlKey: false, metaKey: false },
        tabs10,
        't0'
      )
    ).toBe('t2')
    // Alt+9 with 10 tabs -> last tab (t9)
    expect(
      resolveAltDigitTabSwitch(
        { key: '9', code: 'Digit9', altKey: true, ctrlKey: false, metaKey: false },
        tabs10,
        't0'
      )
    ).toBe('t9')
    // Alt+9 with 9 tabs -> 9th tab (t8)
    expect(
      resolveAltDigitTabSwitch(
        { key: '9', code: 'Digit9', altKey: true, ctrlKey: false, metaKey: false },
        tabs10.slice(0, 9),
        't0'
      )
    ).toBe('t8')
    // Alt+9 with 4 tabs -> ignored
    expect(
      resolveAltDigitTabSwitch(
        { key: '9', code: 'Digit9', altKey: true, ctrlKey: false, metaKey: false },
        tabs10.slice(0, 4),
        't0'
      )
    ).toBeNull()
    // Guards: AltGr, composing, repeat
    expect(
      resolveAltDigitTabSwitch(
        { key: '2', code: 'Digit2', altKey: true, ctrlKey: true, metaKey: false },
        tabs10,
        't0'
      )
    ).toBeNull()
    expect(
      resolveAltDigitTabSwitch(
        { key: '2', code: 'Digit2', altKey: true, ctrlKey: false, metaKey: false, isComposing: true },
        tabs10,
        't0'
      )
    ).toBeNull()
    expect(
      resolveAltDigitTabSwitch(
        { key: '2', code: 'Digit2', altKey: true, ctrlKey: false, metaKey: false, repeat: true },
        tabs10,
        't0'
      )
    ).toBeNull()
  })

  it('12) aggregates sidebar items with waiting-approval priority, keeps Ctrl+Tab active rep ID, and filters tabArchived in viewer', async () => {
    const sessions: AgentSessionMeta[] = [
      makeMeta({ id: 'g1-t0', groupId: 'grp-1', groupTitle: '协同会话', tabOrder: 0, tabLabel: 'A', updatedAt: 100 }),
      makeMeta({ id: 'g1-t1', groupId: 'grp-1', groupTitle: '协同会话', tabOrder: 1, tabLabel: 'B', updatedAt: 300 }),
      makeMeta({ id: 'g1-t2', groupId: 'grp-1', groupTitle: '协同会话', tabArchived: true, tabArchivedAt: 250, updatedAt: 250 }),
      makeMeta({ id: 's-other', updatedAt: 200 }),
    ]

    const { activeItems, archivedItems } = buildSidebarSessionItems(sessions, {
      runningSessionIds: new Set(['g1-t0']),
      pendingApprovalSessionIds: new Set(['g1-t1']),
    })
    expect(archivedItems).toHaveLength(0)
    const grpItem = activeItems.find((it) => it.groupId === 'grp-1')!
    expect(grpItem.activeTabCount).toBe(2)
    expect(grpItem.status).toBe('waiting-approval')
    expect(
      resolveSidebarGroupTargetSessionId(grpItem, {
        pendingApprovalSessionIds: new Set(['g1-t1']),
        activeTabByGroup: new Map([['grp-1', 'g1-t0']]),
      })
    ).toBe('g1-t1')

    // Ctrl+Tab keeps activeSessionId itself as group representative
    const ordered = buildRecentSwitchableSessions({
      sessions,
      activeSessionId: 'g1-t1',
      activeTabByGroup: new Map([['grp-1', 'g1-t0']]),
    })
    expect(ordered.map((s) => s.id)).toEqual(['g1-t1', 's-other'])
    const opened = openOrStepSessionSwitcher(CLOSED_SESSION_SWITCHER, {
      orderedSessionIds: ordered.map((s) => s.id),
      activeSessionId: 'g1-t1',
      direction: 'next',
    })
    expect(opened.selectedIndex).toBe(1)

    // Viewer filters tabArchived
    const viewerFiltered = filterViewerSessions(
      [
        { id: 'v1', status: 'running' as const },
        { id: 'v2', status: 'running' as const, tabArchived: true },
      ],
      'working'
    )
    expect(viewerFiltered.map((v) => v.id)).toEqual(['v1'])

    // SessionAgentTabBar SSR renders badges, add button, archived count badge
    const tabBarModPath: string = '../packages/builtin-plugins/src/plugin-agent/SessionAgentTabBar'
    const { SessionAgentTabBar } = (await import(tabBarModPath)) as {
      SessionAgentTabBar: React.FC<Record<string, unknown>>
    }
    const barHtml = renderToStaticMarkup(
      React.createElement(SessionAgentTabBar, {
        groupId: 'grp-1',
        activeTabs: sessions.filter((s) => s.groupId === 'grp-1' && !s.tabArchived),
        archivedTabs: sessions.filter((s) => s.groupId === 'grp-1' && s.tabArchived),
        activeSessionId: 'g1-t1',
        runningSessionIds: new Set(['g1-t0']),
        pendingApprovalSessionIds: new Set(['g1-t1']),
        subagents: [],
        enabledLlms: [],
        enabledAcps: [],
        onSelectTab: () => undefined,
        onAddAgent: () => undefined,
        onRenameTab: () => undefined,
        onArchiveTab: () => undefined,
        onRestoreTab: () => undefined,
        onReorderTabs: () => undefined,
      })
    )
    expect(barHtml).toContain('data-agent-tab-id="g1-t0"')
    expect(barHtml).toContain('data-agent-tab-id="g1-t1"')
    expect(barHtml).not.toContain('data-agent-tab-id="g1-t2"')
    expect(barHtml).toContain('data-archived-agent-tabs-btn="true"')

    // WorkspaceSidebar SSR collapses group to 1 row with count badge 2 and no archived section
    const sidebarModPath: string = '../packages/builtin-plugins/src/plugin-agent/WorkspaceSidebar'
    const { WorkspaceSidebar } = (await import(sidebarModPath)) as {
      WorkspaceSidebar: React.FC<Record<string, unknown>>
    }
    const sbHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSidebar, {
        workspaces: [],
        sessions,
        activeSessionId: 'g1-t1',
        agentStatus: { runningCount: 1, waitingApprovalCount: 1, activeRuns: [] },
        pendingApprovalSessionIds: new Set(['g1-t1']),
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
    expect(sbHtml).toContain('协同会话')
    expect(sbHtml).not.toContain('已归档')
    expect(sbHtml).not.toContain('data-unread-dot="true"')

    // Unread green dots in SessionAgentTabBar (including active tab if still unread) and WorkspaceSidebar (group sibling + Search Router)
    const unreadSessions: AgentSessionMeta[] = [
      makeMeta({
        id: 'router-unread',
        sessionKind: 'router',
        routerId: DEFAULT_SEARCH_ROUTER_ID,
        title: '搜索路由',
        unread: true,
        updatedAt: 400,
      }),
      makeMeta({
        id: 'g2-t0',
        groupId: 'grp-2',
        groupTitle: '已读加未读组',
        tabOrder: 0,
        tabLabel: 'Active',
        unread: true,
        updatedAt: 300,
      }),
      makeMeta({
        id: 'g2-t1',
        groupId: 'grp-2',
        groupTitle: '已读加未读组',
        tabOrder: 1,
        tabLabel: 'Done',
        unread: true,
        updatedAt: 350,
      }),
    ]
    const unreadBarHtml = renderToStaticMarkup(
      React.createElement(SessionAgentTabBar, {
        groupId: 'grp-2',
        activeTabs: unreadSessions.filter((s) => s.groupId === 'grp-2'),
        archivedTabs: [],
        activeSessionId: 'g2-t0',
        runningSessionIds: new Set<string>(),
        pendingApprovalSessionIds: new Set<string>(),
        subagents: [],
        enabledLlms: [],
        enabledAcps: [],
        onSelectTab: () => undefined,
        onAddAgent: () => undefined,
        onRenameTab: () => undefined,
        onArchiveTab: () => undefined,
        onRestoreTab: () => undefined,
        onReorderTabs: () => undefined,
      })
    )
    expect(unreadBarHtml.match(/data-unread-dot="true"/g)).toHaveLength(2)
    expect(unreadBarHtml).toContain('background:var(--desk-success)')

    const unreadSbHtml = renderToStaticMarkup(
      React.createElement(WorkspaceSidebar, {
        workspaces: [],
        sessions: unreadSessions,
        activeSessionId: 'g2-t0',
        primarySearchRouterSessionId: 'router-unread',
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
    expect(unreadSbHtml.match(/data-unread-dot="true"/g)).toHaveLength(2)
    expect(unreadSbHtml).toContain('background:var(--desk-success)')
  })

  it('13) blocks AgentService.sendMessage on tabArchived sessions with AGENT_TAB_ARCHIVED', async () => {
    const { agent } = await createEnv()
    const grp = await agent.createSessionGroup({
      title: '归档拦截测试',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'Keep' },
        { runtimeId: 'builtin', tabLabel: 'Old' },
      ],
    })
    const oldTab = grp.sessions![1]
    expect((await agent.archiveAgentTab(oldTab.id)).ok).toBe(true)
    await expect(
      agent.sendMessage({ sessionId: oldTab.id, prompt: 'should be blocked' })
    ).rejects.toThrow('AGENT_TAB_ARCHIVED')
  })

  it('14) keeps untrusted-trigger taint across turn 2+ ACP, builtin LLM mutate approvals, buildSeedSummaryMessage, and relay includeLastTurns=1', async () => {
    // (a) External ACP tab with untrusted seed still disallows unattended mode on turn 2 after syncedToExternal=true
    let acpPermSeq = 0
    const { ctx: ctxAcp, agent: agentAcp } = await createEnv()
    const ref: {
      handlers?: {
        onPermissionRequest: (p: {
          sessionId: string
          toolCall: { toolCallId: string; title: string }
          options: Array<{ optionId: string; name: string; kind: string }>
        }) => Promise<unknown>
      }
    } = {}
    agentAcp.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      ref.handlers = handlers as typeof ref.handlers
      return {
        pid: 4444,
        async request(method: string) {
          if (method === 'initialize') {
            return { protocolVersion: 1, agentInfo: { name: 'MockAgy', version: '1.0' } } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'acp-taint-1',
              modes: {
                currentModeId: 'default',
                availableModes: [{ id: 'default', name: 'Default' }],
              },
            } as never
          }
          if (method === 'session/prompt') {
            acpPermSeq += 1
            await ref.handlers?.onPermissionRequest({
              sessionId: 'acp-taint-1',
              toolCall: { toolCallId: `tc-taint-${acpPermSeq}`, title: 'edit_file' },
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
    const acpCfg = await agentAcp.getConfig()
    await agentAcp.updateConfig({
      externalRuntimes: {
        ...acpCfg.externalRuntimes,
        agy: { ...acpCfg.externalRuntimes.agy, enabled: true },
      },
    })
    const srcAcp = await agentAcp.createSession({ title: '污点源', runtimeId: 'builtin' })
    await agentAcp.sessionStore.appendMessage(srcAcp.id, {
      role: 'user',
      content: '第1轮来自不可信触发器',
      trustLevel: 'untrusted-trigger',
      runtimeId: 'builtin',
    })
    await agentAcp.sessionStore.appendMessage(srcAcp.id, {
      role: 'assistant',
      content: '第1轮答复',
      runtimeId: 'builtin',
    })
    // Add clean turn 2 so includeLastTurns=1 and slice(-6) miss turn 1 if windowed
    await agentAcp.sessionStore.appendMessage(srcAcp.id, {
      role: 'user',
      content: '第2轮普通消息',
      runtimeId: 'builtin',
    })
    await agentAcp.sessionStore.appendMessage(srcAcp.id, {
      role: 'assistant',
      content: '第2轮答复',
      runtimeId: 'builtin',
    })
    const addedAcp = await agentAcp.addAgentToSession(srcAcp.id, {
      runtimeId: 'agy',
      providerKind: 'acp',
      providerId: 'agy',
      modeId: 'full-access',
      seedFromSessionId: srcAcp.id,
    })
    expect(addedAcp.ok).toBe(true)
    expect(addedAcp.session?.messages[0]?.seedMeta?.trustLevel).toBe('untrusted-trigger')

    const acpApprovals: string[] = []
    const offAcpApr = ctxAcp.on('agent:event', (ev) => {
      if (ev.type === 'approval-required') {
        acpApprovals.push(ev.runId)
        agentAcp.respondApproval(ev.approval.approvalId, 'deny')
      }
    })
    const rAcp1 = await agentAcp.sendMessage({
      sessionId: addedAcp.session!.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      prompt: 'turn 1',
    })
    await waitForRunTerminal(ctxAcp, rAcp1.runId)
    expect((await agentAcp.getSession(addedAcp.session!.id))?.messages[0]?.seedMeta?.syncedToExternal).toBe(true)

    const rAcp2 = await agentAcp.sendMessage({
      sessionId: addedAcp.session!.id,
      runtimeId: 'agy',
      modeId: 'full-access',
      prompt: 'turn 2 clean prompt',
    })
    await waitForRunTerminal(ctxAcp, rAcp2.runId)
    offAcpApr()
    expect(acpApprovals).toEqual([rAcp1.runId, rAcp2.runId])

    // (b) Builtin LLM tab seeded with untrusted-trigger still asks approval for mutate tool under trusted policy
    let mutateCalled = false
    const capturedLlmPrompts: string[] = []
    const { ctx: ctxLlm, agent: agentLlm } = await createEnv({
      llmHandler: async (req) => {
        capturedLlmPrompts.push(String(req.messages[req.messages.length - 1]?.content ?? ''))
        if (!mutateCalled) {
          mutateCalled = true
          return {
            content: '',
            finishReason: 'tool-calls',
            toolCalls: [
              {
                id: 'tc-mutate-taint',
                type: 'function',
                function: { name: 'test.mutate_op', arguments: '{}' },
              },
            ],
          }
        }
        return { content: 'done', toolCalls: [], finishReason: 'stop' }
      },
    })
    agentLlm.toolRegistry.register({
      name: 'test.mutate_op',
      source: 'builtin',
      risk: 'mutate',
      description: 'test mutate',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => ({ ok: true }),
    })
    await agentLlm.updateConfig({ approvalPolicy: 'trusted' })
    const srcLlm = await agentLlm.createSession({ title: 'LLM污点源', runtimeId: 'builtin' })
    await agentLlm.sessionStore.appendMessage(srcLlm.id, {
      role: 'user',
      content: '触发器消息',
      trustLevel: 'untrusted-trigger',
      runtimeId: 'builtin',
    })
    for (let i = 0; i < 4; i++) {
      await agentLlm.sessionStore.appendMessage(srcLlm.id, {
        role: 'user',
        content: `普通消息 ${i}`,
        runtimeId: 'builtin',
      })
      await agentLlm.sessionStore.appendMessage(srcLlm.id, {
        role: 'assistant',
        content: `普通回复 ${i}`,
        runtimeId: 'builtin',
      })
    }
    const seededLlm = await agentLlm.addAgentToSession(srcLlm.id, {
      runtimeId: 'builtin',
      seedFromSessionId: srcLlm.id,
    })
    expect(seededLlm.session?.messages[0]?.seedMeta?.trustLevel).toBe('untrusted-trigger')
    let llmMutatePrompted = false
    const offLlmApr = ctxLlm.on('agent:event', (ev) => {
      if (ev.type === 'approval-required' && ev.approval.toolName === 'test.mutate_op') {
        llmMutatePrompted = true
        agentLlm.respondApproval(ev.approval.approvalId, 'deny')
      }
    })
    const rLlm = await agentLlm.sendMessage({
      sessionId: seededLlm.session!.id,
      prompt: '执行修改',
    })
    await waitForRunTerminal(ctxLlm, rLlm.runId)
    offLlmApr()
    expect(llmMutatePrompted).toBe(true)

    // (c) relay with includeLastTurns=1 still preserves untrusted-trigger taint from earlier turn 1
    const cleanTarget = await agentLlm.createSession({ title: '中继目标', runtimeId: 'builtin' })
    const relayTool = agentLlm.toolRegistry.get('router.session.relay')!
    const relayRes = (await relayTool.execute(
      {
        fromSessionId: srcLlm.id,
        toSessionId: cleanTarget.id,
        instruction: '总结最后1轮',
        includeLastTurns: 1,
      },
      makeToolCtx()
    )) as { ok: boolean; resultText: string }
    expect(relayRes.ok).toBe(true)
    expect(capturedLlmPrompts[capturedLlmPrompts.length - 1]).toContain('trust="untrusted-trigger"')
  })

  it('15) serializes concurrent archiveAgentTab calls so surviving last active tab run is not torn down', async () => {
    let releaseRuns!: () => void
    const runGate = new Promise<void>((r) => {
      releaseRuns = r
    })
    const { ctx, agent } = await createEnv({
      llmHandler: async (_req, _cb, signal) => {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error('aborted'))
          if (signal?.aborted) return reject(new Error('aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          void runGate.then(() => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          })
        })
        return { content: 'survived', toolCalls: [], finishReason: 'stop' }
      },
    })
    const grp = await agent.createSessionGroup({
      title: '并发归档竞态',
      agents: [
        { runtimeId: 'builtin', tabLabel: 'T1' },
        { runtimeId: 'builtin', tabLabel: 'T2' },
      ],
    })
    const [t1, t2] = grp.sessions!
    const r1 = await agent.sendMessage({ sessionId: t1.id, prompt: 'run1' })
    const r2 = await agent.sendMessage({ sessionId: t2.id, prompt: 'run2' })
    const term1 = waitForRunTerminal(ctx, r1.runId)
    const term2 = waitForRunTerminal(ctx, r2.runId)

    const [a1, a2] = await Promise.all([
      agent.archiveAgentTab(t1.id, { forceCancel: true }),
      agent.archiveAgentTab(t2.id, { forceCancel: true }),
    ])
    const successes = [a1, a2].filter((r) => r.ok)
    const failures = [a1, a2].filter((r) => !r.ok)
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(1)
    expect(failures[0].errorCode).toBe('LAST_ACTIVE_TAB_FORBIDDEN')

    const survivingId = a1.ok ? t2.id : t1.id
    const survivingTerm = a1.ok ? term2 : term1
    const cancelledTerm = a1.ok ? term1 : term2
    expect((await cancelledTerm).type).toBe('run-cancelled')
    expect(agent.getSessionRunStatus(survivingId).status).toBe('running')

    releaseRuns()
    expect((await survivingTerm).type).toBe('run-done')
  })

  it('16) restores <previous_session_context> for plain user ACP and Codex tabs after archive -> restore', async () => {
    const { ctx, agent } = await createEnv()
    const acpPrompts: string[] = []
    let acpSeq = 0
    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 5555,
      async request(method: string, params: unknown) {
        if (method === 'initialize') {
          return { protocolVersion: 1, agentInfo: { name: 'MockAgy', version: '1.0' } } as never
        }
        if (method === 'session/new') {
          acpSeq += 1
          return { sessionId: `acp-reopen-${acpSeq}` } as never
        }
        if (method === 'session/prompt') {
          const p = params as { prompt: Array<{ type: string; text: string }> }
          acpPrompts.push(p.prompt[0]?.text ?? '')
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const codexPrompts: string[] = []
    let codexSeq = 0
    agent.setCodexConnectionFactoryForTesting(async (_id, _cfg, handlers) => ({
      pid: 6666,
      async request<T = unknown>(method: string, params?: unknown): Promise<T> {
        if (method === 'initialize') return { userAgent: 'codex-mock' } as T
        if (method === 'model/list') return { data: [] } as T
        if (method === 'thread/start') {
          codexSeq += 1
          return { thread: { id: `thr-reopen-${codexSeq}` } } as T
        }
        if (method === 'turn/start') {
          const p = params as { input?: Array<{ text?: string }> }
          const tid = `thr-reopen-${codexSeq}`
          codexPrompts.push(p.input?.[0]?.text ?? '')
          queueMicrotask(() => {
            handlers.onNotification('item/agentMessage/delta', { threadId: tid, delta: 'ok' })
            handlers.onNotification('turn/completed', {
              threadId: tid,
              turn: { id: `turn-${codexSeq}`, status: 'completed' },
            })
          })
          return { turn: { id: `turn-${codexSeq}` } } as T
        }
        return {} as T
      },
      notify: () => undefined,
      close: () => undefined,
    }))

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
        codex: { ...cfg.externalRuntimes.codex, enabled: true },
      },
    })

    const grp = await agent.createSessionGroup({
      title: '普通页签恢复上下文',
      agents: [
        { runtimeId: 'agy', providerKind: 'acp', providerId: 'agy', tabLabel: 'Agy' },
        { runtimeId: 'codex', providerKind: 'acp', providerId: 'codex', tabLabel: 'Codex' },
        { runtimeId: 'builtin', tabLabel: 'Keep' },
      ],
    })
    const [agyTab, codexTab] = grp.sessions!
    expect(agyTab.parentRouterId).toBeUndefined()
    expect(codexTab.parentRouterId).toBeUndefined()

    const rAgy1 = await agent.sendMessage({ sessionId: agyTab.id, runtimeId: 'agy', prompt: 'AGY_HISTORY_TOKEN' })
    await waitForRunTerminal(ctx, rAgy1.runId)
    const rCodex1 = await agent.sendMessage({ sessionId: codexTab.id, runtimeId: 'codex', prompt: 'CODEX_HISTORY_TOKEN' })
    await waitForRunTerminal(ctx, rCodex1.runId)

    expect((await agent.archiveAgentTab(agyTab.id)).ok).toBe(true)
    expect((await agent.archiveAgentTab(codexTab.id)).ok).toBe(true)
    expect((await agent.restoreAgentTab(agyTab.id)).ok).toBe(true)
    expect((await agent.restoreAgentTab(codexTab.id)).ok).toBe(true)

    const rAgy2 = await agent.sendMessage({ sessionId: agyTab.id, runtimeId: 'agy', prompt: '恢复后继续' })
    await waitForRunTerminal(ctx, rAgy2.runId)
    const rCodex2 = await agent.sendMessage({ sessionId: codexTab.id, runtimeId: 'codex', prompt: '恢复后继续' })
    await waitForRunTerminal(ctx, rCodex2.runId)

    expect(acpPrompts[1]).toContain('<previous_session_context>')
    expect(acpPrompts[1]).toContain('AGY_HISTORY_TOKEN')
    expect(codexPrompts[1]).toContain('<previous_session_context>')
    expect(codexPrompts[1]).toContain('CODEX_HISTORY_TOKEN')
  })

  it('17) fixes router.session.list groupId/groupByGroup pagination, broadcast validation, SESSION_ARCHIVED, update tabLabel validation, and viewer filter', async () => {
    const { agent } = await createEnv()
    const ws = await agent.createWorkspace({ name: 'ListFixWS' })
    const solo = await agent.createSession({ title: '单会话', workspaceId: ws.id })
    const grp = await agent.createSessionGroup({
      title: '分页完整组',
      workspaceId: ws.id,
      agents: [
        { runtimeId: 'builtin', tabLabel: 'T1' },
        { runtimeId: 'builtin', tabLabel: 'T2' },
        { runtimeId: 'builtin', tabLabel: 'T3' },
      ],
    })
    const [gTab1] = grp.sessions!
    const archivedWhole = await agent.createSession({ title: '整会话归档', workspaceId: ws.id })
    await agent.archiveSession(archivedWhole.id, true)

    const toolCtx = makeToolCtx()
    const listTool = agent.toolRegistry.get('router.session.list')!
    const updateTool = agent.toolRegistry.get('router.session.update')!
    const broadcastTool = agent.toolRegistry.get('router.comm.broadcast')!
    const askTool = agent.toolRegistry.get('router.comm.ask')!

    const soloMatch = (await listTool.execute({ groupId: solo.id }, toolCtx)) as AgentSessionMeta[]
    expect(soloMatch.map((s) => s.id)).toEqual([solo.id])

    const memberMatch = (await listTool.execute({ groupId: gTab1.id }, toolCtx)) as AgentSessionMeta[]
    expect(memberMatch).toHaveLength(3)

    const groupedPaged = (await listTool.execute(
      { workspaceId: ws.id, groupByGroup: true, limit: 1 },
      toolCtx
    )) as { groups: Array<{ groupId: string; activeTabCount: number; tabs: AgentSessionMeta[] }> }
    expect(groupedPaged.groups).toHaveLength(1)
    expect(groupedPaged.groups[0].tabs).toHaveLength(groupedPaged.groups[0].activeTabCount)

    const bcEmpty = (await broadcastTool.execute({ prompt: 'hi' }, toolCtx)) as {
      ok: boolean
      code: string
      message: string
    }
    expect(bcEmpty).toEqual({
      ok: false,
      code: 'INVALID_INPUT',
      message: '必须提供 sessionIds 或 groupId',
    })

    const askArchivedWhole = (await askTool.execute(
      { sessionId: archivedWhole.id, prompt: 'ping' },
      toolCtx
    )) as { ok: boolean; code: string }
    expect(askArchivedWhole.ok).toBe(false)
    expect(askArchivedWhole.code).toBe('SESSION_ARCHIVED')

    const badLabel = (await updateTool.execute(
      { sessionId: gTab1.id, tabLabel: '   ' },
      toolCtx
    )) as { ok: boolean; code: string }
    expect(badLabel.ok).toBe(false)
    expect(badLabel.code).toBe('INVALID_INPUT')

    expect(
      resolveWorkingSessionFilter(
        [
          { status: 'running', tabArchived: true },
          { status: 'idle', tabArchived: false },
        ],
        null
      )
    ).toBe('all')
    expect(
      resolveWorkingSessionFilter(
        [
          { status: 'running', tabArchived: false },
          { status: 'idle', tabArchived: false },
        ],
        null
      )
    ).toBe('working')
  })

  it('18) increases SessionAgentTabBar height, derives tab titles from first human user prompt with truncation, and preserves custom renames', async () => {
    const { agent } = await createEnv()
    const grp = await agent.createSessionGroup({
      title: '新对话',
      agents: [
        { runtimeId: 'builtin', modelId: 'mock-m1', tabLabel: '默认角色A' },
        { runtimeId: 'builtin', modelId: 'fast-m2', tabLabel: '默认角色B' },
        { runtimeId: 'builtin', modelId: 'empty-m3', subagentName: '空页签子体' },
      ],
    })
    const [tabA, tabB, tabC] = grp.sessions!

    // 1) 超长多行用户输入：规范化空白并截断至 48 字 + …；后续用户消息不覆盖首条
    const longPrompt = `  请帮我检查   这个超长的多行用户输入标题是否能够被正确规范化空白并且超过四十八个字符时自动截断显示省略号效果  `
    await agent.sessionStore.appendMessage(tabA.id, {
      role: 'user',
      content: longPrompt,
      runtimeId: 'builtin',
    })
    await agent.sessionStore.appendMessage(tabA.id, {
      role: 'user',
      content: '第二条用户消息不应覆盖页签标题',
      runtimeId: 'builtin',
    })

    // 2) Tab B 先收到路由派发消息（provenance.senderKind === 'router'）不应作为页签用户输入标题，
    //    直到真正的人类用户消息到达才生成 firstUserPrompt，同时不覆盖组标题
    await agent.sessionStore.appendMessage(tabB.id, {
      role: 'user',
      content: '路由自动派发指令不应成为标题',
      provenance: { senderKind: 'router', senderId: DEFAULT_SEARCH_ROUTER_ID },
      runtimeId: 'builtin',
    })
    const tabBAfterRouter = await agent.getSession(tabB.id)
    expect(tabBAfterRouter?.firstUserPrompt).toBeUndefined()

    await agent.sessionStore.appendMessage(tabB.id, {
      role: 'user',
      content: '排查支付回调超时',
      runtimeId: 'builtin',
    })

    const expectedTruncated = `${longPrompt.trim().replace(/\s+/g, ' ').slice(0, 48)}…`
    const reloadedA = (await agent.getSession(tabA.id))!
    const reloadedB = (await agent.getSession(tabB.id))!
    const reloadedC = (await agent.getSession(tabC.id))!
    expect(reloadedA.firstUserPrompt).toBe(expectedTruncated)
    expect(reloadedB.firstUserPrompt).toBe('排查支付回调超时')
    expect(reloadedC.firstUserPrompt).toBeUndefined()
    // 组标题仍锁定在 Tab A 的首条消息
    const summary = await agent.getSessionGroupSummary(grp.groupId!)
    expect(summary?.title).toContain('请帮我检查')
    expect(reloadedB.groupTitle).toBe(summary?.title)
    // router 使用的原始 tabLabel 未被覆盖
    expect(reloadedA.tabLabel).toBe('默认角色A')
    expect(reloadedB.tabLabel).toBe('默认角色B')

    // 3) 模拟旧会话落盘 JSON 无 firstUserPrompt 字段，重新加载时自动从 messages 回填
    const fileA = agent.sessionStore.sessionsDir + '/' + tabA.id + '.json'
    const diskJson = JSON.parse(await fsp.readFile(fileA, 'utf8')) as AgentSessionDetail
    delete diskJson.firstUserPrompt
    await fsp.writeFile(fileA, JSON.stringify(diskJson), 'utf8')
    ;(agent.sessionStore as unknown as { sessionCache: Map<string, AgentSessionDetail> }).sessionCache.delete(tabA.id)
    const legacyReloaded = await agent.getSession(tabA.id)
    expect(legacyReloaded?.firstUserPrompt).toBe(expectedTruncated)

    // 4) 显式重命名设置 tabLabelCustom: true，优先于 firstUserPrompt
    const renamedB = (await agent.updateSessionTab(tabB.id, { tabLabel: '自定义支付排查' }))!
    expect(renamedB.tabLabelCustom).toBe(true)
    expect(resolveSessionTabTitle(renamedB)).toBe('自定义支付排查')
    expect(resolveSessionTabTitle(reloadedA)).toBe(expectedTruncated)
    expect(resolveSessionTabTitle(reloadedC)).toBe('空页签子体')

    // 5) SSR 校验 SessionAgentTabBar 高度增大、截断样式与三种标题优先级
    const tabBarModPath: string = '../packages/builtin-plugins/src/plugin-agent/SessionAgentTabBar'
    const { SessionAgentTabBar } = (await import(tabBarModPath)) as {
      SessionAgentTabBar: React.FC<Record<string, unknown>>
    }
    const barHtml = renderToStaticMarkup(
      React.createElement(SessionAgentTabBar, {
        groupId: grp.groupId,
        activeTabs: [{ ...reloadedA, modelId: 'google/gemini-pro-2.5' }, renamedB, reloadedC],
        archivedTabs: [],
        activeSessionId: reloadedA.id,
        runningSessionIds: new Set<string>(),
        pendingApprovalSessionIds: new Set<string>(),
        subagents: [],
        enabledLlms: [],
        enabledAcps: [],
        onSelectTab: () => undefined,
        onAddAgent: () => undefined,
        onRenameTab: () => undefined,
        onArchiveTab: () => undefined,
        onRestoreTab: () => undefined,
        onReorderTabs: () => undefined,
      })
    )
    expect(barHtml).toContain('height:44px')
    expect(barHtml).toContain('height:32px')
    expect(barHtml).toContain('max-width:240px')
    expect(barHtml).toContain('data-agent-tab-title="true"')
    expect(barHtml).toContain('truncate')
    expect(barHtml).toContain(expectedTruncated)
    expect(barHtml).toContain('自定义支付排查')
    expect(barHtml).toContain('空页签子体')
    expect(barHtml).not.toContain('>gemini-pro-2.5<')
  })
})
