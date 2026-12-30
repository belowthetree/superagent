import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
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
import {
  AcpRuntimeAdapter,
  AgentService,
  CodexRuntimeAdapter,
  LlmRouterService,
  type AcpConnectionLike,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import type { AgentEvent } from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []
const cleanupPids: number[] = []

afterEach(async () => {
  while (cleanupPids.length > 0) {
    const pid = cleanupPids.pop()!
    try {
      process.kill(pid)
    } catch {
      // already exited
    }
  }
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createAgentEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-qrec-'))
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

function waitForEvent<T extends AgentEvent['type']>(
  ctx: Context,
  predicate: (ev: Extract<AgentEvent, { type: T }>) => boolean,
  timeoutMs = 5_000
): Promise<Extract<AgentEvent, { type: T }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Timed out waiting for agent event after ${timeoutMs}ms`))
    }, timeoutMs)
    const off = ctx.on('agent:event', (ev) => {
      if (predicate(ev as Extract<AgentEvent, { type: T }>)) {
        clearTimeout(timer)
        off()
        resolve(ev as Extract<AgentEvent, { type: T }>)
      }
    })
  })
}

function waitForRunEnd(
  ctx: Context,
  runId: string,
  timeoutMs = 5_000
): Promise<Extract<AgentEvent, { type: 'run-done' | 'run-error' | 'run-cancelled' }>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Timed out waiting for run ${runId} to end after ${timeoutMs}ms`))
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

function extractPromptText(params: unknown): string {
  const blocks = (params as { prompt?: Array<{ type?: string; text?: string }> })?.prompt ?? []
  const raw = blocks
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text!)
    .join('\n')
  return raw.replace(/<previous_session_context>[\s\S]*?<\/previous_session_context>/g, '').trim()
}

describe('Queue recovery & hung ACP run lifecycle', () => {
  it('unblocks hung ACP session/prompt on sendQueuedNow, persists partial text before next user turn, recycles connection, and drains remaining queue', async () => {
    const { ctx, agent } = await createAgentEnv()
    let connCount = 0
    const closedConns: number[] = []
    const cancelCalls: Array<{ connIdx: number; sessionId: string }> = []
    const handledPrompts: Array<{ connIdx: number; sessionId: string; text: string }> = []

    agent.setAcpCancelGraceMsForTesting(80)
    agent.setRunCancelForceSettleMsForTesting(2_000)
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers: AcpHandlers) => {
      const connIdx = ++connCount
      let sessionSeq = 0
      const conn: AcpConnectionLike = {
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'hung-acp', version: '1.0.0' },
              agentCapabilities: { sessionCapabilities: { close: {} } },
            } as T
          }
          if (method === 'session/new') {
            sessionSeq += 1
            return { sessionId: `c${connIdx}-s${sessionSeq}` } as T
          }
          if (method === 'session/prompt') {
            const sid = (params as { sessionId: string }).sessionId
            const text = extractPromptText(params)
            handledPrompts.push({ connIdx, sessionId: sid, text })
            if (text.includes('hang-first')) {
              handlers.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '部分输出-1' },
                },
              } as never)
              // Simulate ACP server that ignores session/cancel and never resolves
              return new Promise<T>(() => undefined)
            }
            handlers.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `回复:${text}` },
              },
            } as never)
            return { stopReason: 'end_turn' } as T
          }
          if (method === 'session/close') {
            return {} as T
          }
          throw new Error(`Unexpected method ${method}`)
        },
        async notify(method: string, params: unknown) {
          if (method === 'session/cancel') {
            cancelCalls.push({
              connIdx,
              sessionId: (params as { sessionId: string }).sessionId,
            })
          }
        },
        close() {
          closedConns.push(connIdx)
        },
      }
      return conn
    })

    await agent.updateConfig({
      externalRuntimes: {
        'mock-acp': {
          enabled: true,
          protocol: 'acp',
          label: 'Mock ACP',
          command: 'mock-acp',
          args: [],
        },
      },
    })

    const firstDelta = waitForEvent<'text-delta'>(
      ctx,
      (ev) => ev.type === 'text-delta' && ev.delta === '部分输出-1'
    )
    const r1 = await agent.sendMessage({ prompt: 'hang-first', runtimeId: 'mock-acp' })
    await firstDelta

    const q1 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'queued-one',
      runtimeId: 'mock-acp',
      busyPolicy: 'queue',
    })
    const q2 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'queued-two',
      runtimeId: 'mock-acp',
      busyPolicy: 'queue',
    })
    expect(q1.queued).toBe(true)
    expect(q2.queued).toBe(true)

    const r1EndPromise = waitForRunEnd(ctx, r1.runId)
    const q2EndPromise = waitForRunEnd(ctx, q2.runId)
    const q1EndPromise = waitForRunEnd(ctx, q1.runId)

    expect(await agent.sendQueuedNow(r1.sessionId, q2.runId)).toBe(true)

    const r1End = await r1EndPromise
    const q2End = await q2EndPromise
    const q1End = await q1EndPromise

    expect(r1End.type).toBe('run-cancelled')
    expect(q2End.type).toBe('run-done')
    expect(q1End.type).toBe('run-done')
    expect(cancelCalls.length).toBeGreaterThanOrEqual(1)
    expect(closedConns).toContain(1)
    expect(connCount).toBe(2)
    expect(agent.listSessionQueue(r1.sessionId)).toEqual([])

    const detail = await agent.getSession(r1.sessionId)
    const summary = detail!.messages.map((m) => `${m.role}:${m.content}`)
    expect(summary).toEqual([
      'user:hang-first',
      'assistant:部分输出-1',
      'user:queued-two',
      expect.stringContaining('assistant:回复:'),
      'user:queued-one',
      expect.stringContaining('assistant:回复:'),
    ])
  })

  it('keeps shared ACP connection alive for another active session when cancelling a hung session', async () => {
    const { ctx, agent } = await createAgentEnv()
    let connCount = 0
    let disposedCount = 0
    let releaseSessionB!: () => void
    const sessionBGate = new Promise<void>((resolve) => {
      releaseSessionB = resolve
    })
    const closedSessionIds: string[] = []

    agent.setAcpCancelGraceMsForTesting(60)
    agent.setRunCancelForceSettleMsForTesting(2_000)
    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers: AcpHandlers) => {
      connCount += 1
      let seq = 0
      return {
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'shared-acp', version: '1.0.0' },
              agentCapabilities: { sessionCapabilities: { close: {} } },
            } as T
          }
          if (method === 'session/new') {
            seq += 1
            return { sessionId: `shared-s${seq}` } as T
          }
          if (method === 'session/close') {
            closedSessionIds.push((params as { sessionId: string }).sessionId)
            return {} as T
          }
          if (method === 'session/prompt') {
            const sid = (params as { sessionId: string }).sessionId
            const text = extractPromptText(params)
            if (text.includes('hang-a')) {
              handlers.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'A-started' },
                },
              } as never)
              return new Promise<T>(() => undefined)
            }
            if (text.includes('slow-b')) {
              handlers.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'B-started' },
                },
              } as never)
              await sessionBGate
              handlers.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '-B-done' },
                },
              } as never)
              return { stopReason: 'end_turn' } as T
            }
            handlers.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'A-recovered' },
              },
            } as never)
            return { stopReason: 'end_turn' } as T
          }
          throw new Error(`Unexpected ${method}`)
        },
        async notify() {
          return undefined
        },
        close() {
          disposedCount += 1
        },
      }
    })

    await agent.updateConfig({
      externalRuntimes: {
        'shared-acp': {
          enabled: true,
          protocol: 'acp',
          label: 'Shared ACP',
          command: 'shared-acp',
          args: [],
        },
      },
    })

    const aStarted = waitForEvent<'text-delta'>(
      ctx,
      (ev) => ev.type === 'text-delta' && ev.delta === 'A-started'
    )
    const bStarted = waitForEvent<'text-delta'>(
      ctx,
      (ev) => ev.type === 'text-delta' && ev.delta === 'B-started'
    )

    const sesA = await agent.createSession({ runtimeId: 'shared-acp' })
    const sesB = await agent.createSession({ runtimeId: 'shared-acp' })

    const runA1 = await agent.sendMessage({
      sessionId: sesA.id,
      prompt: 'hang-a',
      runtimeId: 'shared-acp',
    })
    await aStarted
    const runB = await agent.sendMessage({
      sessionId: sesB.id,
      prompt: 'slow-b',
      runtimeId: 'shared-acp',
    })
    await bStarted

    const runA2 = await agent.sendMessage({
      sessionId: sesA.id,
      prompt: 'recover-a',
      runtimeId: 'shared-acp',
      busyPolicy: 'queue',
    })

    const a1End = waitForRunEnd(ctx, runA1.runId)
    const a2End = waitForRunEnd(ctx, runA2.runId)
    const bEnd = waitForRunEnd(ctx, runB.runId)

    expect(await agent.sendQueuedNow(sesA.id, runA2.runId)).toBe(true)
    expect((await a1End).type).toBe('run-cancelled')
    expect((await a2End).type).toBe('run-done')

    expect(connCount).toBe(1)
    expect(disposedCount).toBe(0)
    expect(closedSessionIds).toContain('shared-s1')

    releaseSessionB()
    expect((await bEnd).type).toBe('run-done')
  })

  it('fails hung run when ACP child exits via onExit without rejecting session/prompt and drains queued message on a new connection', async () => {
    const { ctx, agent } = await createAgentEnv()
    let connCount = 0
    let exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers: AcpHandlers) => {
      const idx = ++connCount
      return {
        onExit(listener) {
          exitListener = listener
        },
        async request<T>(method: string, params: unknown): Promise<T> {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'exit-acp', version: '1.0.0' },
              agentCapabilities: {},
            } as T
          }
          if (method === 'session/new') {
            return { sessionId: `exit-s${idx}` } as T
          }
          if (method === 'session/prompt') {
            const sid = (params as { sessionId: string }).sessionId
            const text = extractPromptText(params)
            if (idx === 1) {
              handlers.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: '崩前输出' },
                },
              } as never)
              // Never resolve or reject on exit, simulating inherited stdout pipe keeping request open
              return new Promise<T>(() => undefined)
            }
            handlers.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `重连回复:${text}` },
              },
            } as never)
            return { stopReason: 'end_turn' } as T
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

    await agent.updateConfig({
      externalRuntimes: {
        'exit-acp': {
          enabled: true,
          protocol: 'acp',
          label: 'Exit ACP',
          command: 'exit-acp',
          args: [],
        },
      },
    })

    const partial = waitForEvent<'text-delta'>(
      ctx,
      (ev) => ev.type === 'text-delta' && ev.delta === '崩前输出'
    )
    const r1 = await agent.sendMessage({ prompt: 'crash-me', runtimeId: 'exit-acp' })
    await partial
    const q1 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'after-crash',
      runtimeId: 'exit-acp',
      busyPolicy: 'queue',
    })
    expect(q1.queued).toBe(true)

    const r1EndPromise = waitForRunEnd(ctx, r1.runId)
    const q1EndPromise = waitForRunEnd(ctx, q1.runId)

    exitListener!(1, null)

    const r1End = await r1EndPromise
    const q1End = await q1EndPromise
    expect(r1End.type).toBe('run-error')
    expect(q1End.type).toBe('run-done')
    expect(connCount).toBe(2)

    const detail = await agent.getSession(r1.sessionId)
    const contents = detail!.messages.map((m) => `${m.role}:${m.content}`)
    expect(contents.some((c) => c === 'assistant:崩前输出')).toBe(true)
    expect(contents.some((c) => c.includes('assistant:重连回复:'))).toBe(true)
  })

  it('closes real spawned ACP child connection promptly on exit even when grandchild keeps stdout open', async () => {
    const script = `
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'pipe-test', version: '1.0' }, agentCapabilities: {} } }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'p-1' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'p-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before-exit' } } } }) + '\\n');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
    process.stderr.write('GRANDCHILD_PID=' + (child.pid || '') + '\\n');
    setTimeout(() => process.exit(1), 30);
  }
});
`
    const adapter = new AcpRuntimeAdapter({
      id: 'pipe-exit',
      config: {
        enabled: true,
        protocol: 'acp',
        label: 'Pipe Exit',
        command: process.execPath,
        args: ['-e', script],
      },
      exitGraceMs: 250,
    })

    const events: AgentEvent[] = []
    const ac = new AbortController()
    const started = Date.now()
    await adapter.sendTurn(
      { sessionId: 'local-pipe', runId: 'run-pipe', prompt: 'go' },
      (ev) => events.push(ev),
      ac.signal
    )
    const elapsed = Date.now() - started
    expect(elapsed).toBeLessThan(1_200)
    expect(events.some((e) => e.type === 'text-delta' && e.delta === 'before-exit')).toBe(true)
    expect(events.some((e) => e.type === 'run-error')).toBe(true)
    adapter.dispose()
  })

  it('does not strand message 2 in queue when run 1 finishes during async updateConfig', async () => {
    const { ctx, agent } = await createAgentEnv()
    let releaseRun1!: () => void
    const run1Gate = new Promise<void>((resolve) => {
      releaseRun1 = resolve
    })
    let run1Started!: () => void
    const run1StartedPromise = new Promise<void>((resolve) => {
      run1Started = resolve
    })
    const seenPrompts: string[] = []

    const adapter: AgentRuntimeAdapter = {
      id: 'race-ext',
      label: 'Race External',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        seenPrompts.push(req.prompt)
        if (req.prompt === 'first') {
          run1Started()
          await run1Gate
        }
        emit({
          type: 'text-delta',
          sessionId: req.sessionId,
          runId: req.runId,
          delta: `ok:${req.prompt}`,
          ts: Date.now(),
        })
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'race-ext',
          finalText: `ok:${req.prompt}`,
          steps: 1,
          ts: Date.now(),
        })
      },
    }
    agent.registerRuntime(adapter)

    const r1 = await agent.sendMessage({ prompt: 'first', runtimeId: 'race-ext' })
    await run1StartedPromise
    const r1Done = waitForRunEnd(ctx, r1.runId)

    let releaseUpdateConfig!: () => void
    const updateConfigGate = new Promise<void>((resolve) => {
      releaseUpdateConfig = resolve
    })
    let updateConfigEntered!: () => void
    const updateConfigEnteredPromise = new Promise<void>((resolve) => {
      updateConfigEntered = resolve
    })
    const origUpdateConfig = agent.updateConfig.bind(agent)
    const spy = vi.spyOn(agent, 'updateConfig').mockImplementationOnce(async (patch) => {
      updateConfigEntered()
      await updateConfigGate
      return origUpdateConfig(patch)
    })

    // Trigger config update in sendMessage by changing reasoningEffort
    const r2Promise = agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'second',
      runtimeId: 'race-ext',
      reasoningEffort: 'low',
      busyPolicy: 'queue',
    })
    await updateConfigEnteredPromise

    // Run 1 finishes WHILE sendMessage(2) is suspended inside updateConfig
    releaseRun1()
    expect((await r1Done).type).toBe('run-done')

    // Now let updateConfig complete — message 2 must NOT sit stranded in queue
    releaseUpdateConfig()
    const r2 = await r2Promise
    expect(r2.queued).toBeUndefined()
    expect((await waitForRunEnd(ctx, r2.runId)).type).toBe('run-done')
    expect(agent.listSessionQueue(r1.sessionId)).toEqual([])
    expect(seenPrompts).toEqual(['first', 'second'])
    spy.mockRestore()
  })

  it('serializes concurrent sendMessage calls on the same idle session', async () => {
    const { ctx, agent } = await createAgentEnv()
    const inFlight = { current: 0, max: 0 }
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const adapter: AgentRuntimeAdapter = {
      id: 'serial-ext',
      label: 'Serial External',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        inFlight.current += 1
        inFlight.max = Math.max(inFlight.max, inFlight.current)
        order.push(req.prompt)
        if (order.length === 1) {
          await firstGate
        }
        inFlight.current -= 1
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'serial-ext',
          finalText: req.prompt,
          steps: 1,
          ts: Date.now(),
        })
      },
    }
    agent.registerRuntime(adapter)

    const ses = await agent.createSession({ runtimeId: 'serial-ext' })
    const p1 = agent.sendMessage({ sessionId: ses.id, prompt: 'm1', runtimeId: 'serial-ext' })
    const p2 = agent.sendMessage({ sessionId: ses.id, prompt: 'm2', runtimeId: 'serial-ext' })
    const [r1, r2] = await Promise.all([p1, p2])

    expect([Boolean(r1.queued), Boolean(r2.queued)].sort()).toEqual([false, true])
    const e1 = waitForRunEnd(ctx, r1.runId)
    const e2 = waitForRunEnd(ctx, r2.runId)
    releaseFirst()
    expect((await e1).type).toBe('run-done')
    expect((await e2).type).toBe('run-done')
    expect(inFlight.max).toBe(1)
    expect(order.length).toBe(2)
    expect(agent.listSessionQueue(ses.id)).toEqual([])
  })

  it('continues draining remaining queued items if the head queued item fails appendMessage', async () => {
    const { ctx, agent } = await createAgentEnv()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted!: () => void
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    const executed: string[] = []

    const adapter: AgentRuntimeAdapter = {
      id: 'drain-ext',
      label: 'Drain External',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        executed.push(req.prompt)
        if (req.prompt === 'r1') {
          firstStarted()
          await firstGate
        }
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'drain-ext',
          finalText: req.prompt,
          steps: 1,
          ts: Date.now(),
        })
      },
    }
    agent.registerRuntime(adapter)

    const r1 = await agent.sendMessage({ prompt: 'r1', runtimeId: 'drain-ext' })
    await firstStartedPromise
    const q1 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'q-fail',
      runtimeId: 'drain-ext',
      busyPolicy: 'queue',
    })
    const q2 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'q-ok',
      runtimeId: 'drain-ext',
      busyPolicy: 'queue',
    })

    const origAppend = agent.sessionStore.appendMessage.bind(agent.sessionStore)
    const appendSpy = vi
      .spyOn(agent.sessionStore, 'appendMessage')
      .mockImplementation(async (sessionId, msg) => {
        if (msg.role === 'user' && msg.content === 'q-fail') {
          throw new Error('simulated disk failure')
        }
        return origAppend(sessionId, msg)
      })

    const q1End = waitForRunEnd(ctx, q1.runId)
    const q2End = waitForRunEnd(ctx, q2.runId)
    const errConsole = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    releaseFirst()

    expect((await q1End).type).toBe('run-error')
    expect((await q2End).type).toBe('run-done')
    expect(executed).toEqual(['r1', 'q-ok'])
    expect(agent.listSessionQueue(r1.sessionId)).toEqual([])
    appendSpy.mockRestore()
    errConsole.mockRestore()
  })

  it('force-settles an external adapter that ignores AbortSignal and cancel(), ignores zombie events, and drains queue', async () => {
    const { ctx, agent } = await createAgentEnv()
    agent.setRunCancelForceSettleMsForTesting(60)
    const zombieEmitRef: { fn: ((ev: AgentEvent) => void) | null } = { fn: null }
    let firstRunId = ''
    let firstSessionId = ''
    const seen: string[] = []

    const adapter: AgentRuntimeAdapter = {
      id: 'stubborn-ext',
      label: 'Stubborn External',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit) => {
        seen.push(req.prompt)
        if (req.prompt === 'hang') {
          firstRunId = req.runId
          firstSessionId = req.sessionId
          zombieEmitRef.fn = emit
          emit({
            type: 'text-delta',
            sessionId: req.sessionId,
            runId: req.runId,
            delta: 'stubborn-partial',
            ts: Date.now(),
          })
          return new Promise<void>(() => undefined)
        }
        emit({
          type: 'text-delta',
          sessionId: req.sessionId,
          runId: req.runId,
          delta: 'next-ok',
          ts: Date.now(),
        })
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'stubborn-ext',
          finalText: 'next-ok',
          steps: 1,
          ts: Date.now(),
        })
      },
      cancel: async () => {
        // intentionally does nothing
      },
    }
    agent.registerRuntime(adapter)

    const partial = waitForEvent<'text-delta'>(
      ctx,
      (ev) => ev.type === 'text-delta' && ev.delta === 'stubborn-partial'
    )
    const r1 = await agent.sendMessage({ prompt: 'hang', runtimeId: 'stubborn-ext' })
    await partial

    const q1 = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'next',
      runtimeId: 'stubborn-ext',
      busyPolicy: 'queue',
    })

    const r1End = waitForRunEnd(ctx, r1.runId)
    const q1End = waitForRunEnd(ctx, q1.runId)

    expect(await agent.sendQueuedNow(r1.sessionId, q1.runId)).toBe(true)
    expect((await r1End).type).toBe('run-cancelled')
    expect((await q1End).type).toBe('run-done')

    // Emit late zombie events from Run 1 — they must be dropped
    const lateEvents: AgentEvent[] = []
    const off = ctx.on('agent:event', (ev) => {
      if (ev.runId === firstRunId) lateEvents.push(ev)
    })
    zombieEmitRef.fn?.({
      type: 'text-delta',
      sessionId: firstSessionId,
      runId: firstRunId,
      delta: 'ZOMBIE',
      ts: Date.now(),
    })
    zombieEmitRef.fn?.({
      type: 'run-done',
      sessionId: firstSessionId,
      runId: firstRunId,
      runtimeId: 'stubborn-ext',
      finalText: 'ZOMBIE',
      steps: 1,
      ts: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 30))
    off()
    expect(lateEvents).toEqual([])
    expect(seen).toEqual(['hang', 'next'])

    const detail = await agent.getSession(r1.sessionId)
    expect(detail!.messages.map((m) => `${m.role}:${m.content}`)).toEqual([
      'user:hang',
      'assistant:stubborn-partial',
      'user:next',
      'assistant:next-ok',
    ])
  })

  it('cancels ACP permission and question bridges immediately when run aborts', async () => {
    const { ctx, agent } = await createAgentEnv()
    let permResult: string | null = null
    let questionAction: string | null = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers: AcpHandlers) => ({
      async request<T>(method: string, params: unknown): Promise<T> {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'bridge-acp', version: '1.0.0' },
            agentCapabilities: {},
          } as T
        }
        if (method === 'session/new') {
          return { sessionId: 'bridge-s1' } as T
        }
        if (method === 'session/prompt') {
          const sid = (params as { sessionId: string }).sessionId
          const pPerm = handlers.onPermissionRequest({
            sessionId: sid,
            toolCall: { toolCallId: 'tc-1', title: 'bash' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
          } as never)
          const pQ = handlers.onElicitationRequest!({
            sessionId: sid,
            mode: 'form',
            message: 'Need input',
            requestedSchema: { type: 'object', properties: {} },
          } as never)
          const [permRes, qRes] = await Promise.all([pPerm, pQ])
          permResult = (permRes.outcome as { outcome: string }).outcome
          questionAction = qRes.action
          return { stopReason: 'cancelled' } as T
        }
        throw new Error(`Unexpected ${method}`)
      },
      async notify() {
        return undefined
      },
      close() {
        return undefined
      },
    }))

    await agent.updateConfig({
      externalRuntimes: {
        'bridge-acp': {
          enabled: true,
          protocol: 'acp',
          label: 'Bridge ACP',
          command: 'bridge-acp',
          args: [],
        },
      },
    })

    const aprReq = waitForEvent<'approval-required'>(ctx, (ev) => ev.type === 'approval-required')
    const qReq = waitForEvent<'question-required'>(ctx, (ev) => ev.type === 'question-required')
    const run = await agent.sendMessage({ prompt: 'ask-both', runtimeId: 'bridge-acp' })
    await Promise.all([aprReq, qReq])

    const endPromise = waitForRunEnd(ctx, run.runId)
    expect(await agent.cancelRun(run.runId)).toBe(true)
    expect((await endPromise).type).toBe('run-cancelled')
    expect(permResult).toBe('cancelled')
    expect(questionAction).toBe('cancel')
  })

  it('emits run-start with persisted userMessage immediately on sendQueuedNow and queue auto-drain before assistant reply completes', async () => {
    const { ctx, agent } = await createAgentEnv()
    const runStartEvents: Array<Extract<AgentEvent, { type: 'run-start' }>> = []
    const off = ctx.on('agent:event', (ev) => {
      if (ev.type === 'run-start') runStartEvents.push(ev)
    })

    let releaseQ2!: () => void
    const q2Gate = new Promise<void>((resolve) => {
      releaseQ2 = resolve
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const startedMap = new Map<string, () => void>()
    const startedPromises = new Map<string, Promise<void>>()
    for (const key of ['first', 'queued-insert', 'queued-drain']) {
      let res!: () => void
      startedPromises.set(
        key,
        new Promise<void>((resolve) => {
          res = resolve
        })
      )
      startedMap.set(key, res)
    }

    const adapter: AgentRuntimeAdapter = {
      id: 'echo-ext',
      label: 'Echo External',
      kind: 'external',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async (req, emit, signal) => {
        startedMap.get(req.prompt)?.()
        if (req.prompt === 'first') {
          await Promise.race([
            firstGate,
            new Promise<void>((resolve) => {
              signal.addEventListener('abort', () => resolve(), { once: true })
            }),
          ])
          if (signal.aborted) {
            emit({
              type: 'run-cancelled',
              sessionId: req.sessionId,
              runId: req.runId,
              runtimeId: 'echo-ext',
              ts: Date.now(),
            })
            return
          }
        }
        if (req.prompt === 'queued-insert') {
          await q2Gate
        }
        emit({
          type: 'run-done',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: 'echo-ext',
          finalText: `done:${req.prompt}`,
          steps: 1,
          ts: Date.now(),
        })
      },
    }
    agent.registerRuntime(adapter)

    const r1 = await agent.sendMessage({ prompt: 'first', runtimeId: 'echo-ext' })
    await startedPromises.get('first')

    const qDrain = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'queued-drain',
      runtimeId: 'echo-ext',
      busyPolicy: 'queue',
    })
    const qInsert = await agent.sendMessage({
      sessionId: r1.sessionId,
      prompt: 'queued-insert',
      runtimeId: 'echo-ext',
      busyPolicy: 'queue',
    })

    const r1End = waitForRunEnd(ctx, r1.runId)
    const qInsertEnd = waitForRunEnd(ctx, qInsert.runId)
    const qDrainEnd = waitForRunEnd(ctx, qDrain.runId)

    expect(await agent.sendQueuedNow(r1.sessionId, qInsert.runId)).toBe(true)
    expect((await r1End).type).toBe('run-cancelled')
    await startedPromises.get('queued-insert')

    // Assert before qInsert's assistant reply finishes (q2Gate is still locked)
    const insertStartEv = runStartEvents.find((ev) => ev.runId === qInsert.runId)
    expect(insertStartEv?.userMessage).toBeDefined()
    expect(insertStartEv?.userMessage).toMatchObject({
      role: 'user',
      content: 'queued-insert',
    })
    const midDetail = await agent.getSession(r1.sessionId)
    const persistedInsertMsg = midDetail!.messages.find((m) => m.id === insertStartEv!.userMessage!.id)
    expect(persistedInsertMsg).toBeDefined()
    expect(insertStartEv!.userMessage!.createdAt).toBe(persistedInsertMsg!.createdAt)

    // Release qInsert so queued-drain auto-drains
    releaseQ2()
    expect((await qInsertEnd).type).toBe('run-done')
    await startedPromises.get('queued-drain')
    const drainStartEv = runStartEvents.find((ev) => ev.runId === qDrain.runId)
    expect(drainStartEv?.userMessage).toMatchObject({
      role: 'user',
      content: 'queued-drain',
    })

    releaseFirst()
    expect((await qDrainEnd).type).toBe('run-done')
    const finalDetail = await agent.getSession(r1.sessionId)
    const persistedDrainMsg = finalDetail!.messages.find((m) => m.id === drainStartEv!.userMessage!.id)
    expect(persistedDrainMsg).toBeDefined()
    expect(drainStartEv!.userMessage!.createdAt).toBe(persistedDrainMsg!.createdAt)
    off()
  })

  it('interrupts late Codex turn/start response after mid-flight abort and allows next turn on same thread', async () => {
    const interrupts: Array<{ threadId: string; turnId: string }> = []
    let resolveTurnStart1!: (val: unknown) => void
    const turnStart1Gate = new Promise<unknown>((resolve) => {
      resolveTurnStart1 = resolve
    })
    let turnStartEntered!: () => void
    const turnStartEnteredPromise = new Promise<void>((resolve) => {
      turnStartEntered = resolve
    })
    let turnSeq = 0

    const codex = new CodexRuntimeAdapter({
      id: 'codex-abort-race',
      config: { enabled: true, protocol: 'acp', label: 'Codex', command: 'mock-codex' },
      connectionFactory: async (_id, _cfg, handlers) => ({
        pid: 12345,
        async request<T = unknown>(method: string, params?: unknown): Promise<T> {
          if (method === 'initialize') return { userAgent: 'codex-mock' } as T
          if (method === 'model/list') return { data: [] } as T
          if (method === 'thread/start') return { thread: { id: 'thr-race-1' } } as T
          if (method === 'turn/start') {
            const idx = ++turnSeq
            if (idx === 1) {
              turnStartEntered()
              return (await turnStart1Gate) as T
            }
            queueMicrotask(() => {
              handlers.onNotification('item/agentMessage/delta', {
                threadId: 'thr-race-1',
                delta: 'second-turn-ok',
              })
              handlers.onNotification('turn/completed', {
                threadId: 'thr-race-1',
                turn: { id: 'turn-2', status: 'completed' },
              })
            })
            return { turn: { id: 'turn-2' } } as T
          }
          if (method === 'turn/interrupt') {
            interrupts.push(params as { threadId: string; turnId: string })
            return {} as T
          }
          return {} as T
        },
        notify: () => undefined,
        close: () => undefined,
      }),
    })

    try {
      const events1: AgentEvent[] = []
      const ac1 = new AbortController()
      const p1 = codex.sendTurn(
        { sessionId: 'ses-c1', runId: 'run-c1', prompt: 'turn-1' },
        (ev) => events1.push(ev),
        ac1.signal
      )
      await turnStartEnteredPromise
      ac1.abort()
      await p1

      expect(events1.filter((e) => e.type === 'run-cancelled')).toHaveLength(1)
      // Late turn/start resolves from Codex app-server after sendTurn already exited on abort
      resolveTurnStart1({ turn: { id: 'turn-1-late' } })
      await new Promise((r) => setTimeout(r, 20))
      expect(interrupts).toEqual([{ threadId: 'thr-race-1', turnId: 'turn-1-late' }])

      const events2: AgentEvent[] = []
      await codex.sendTurn(
        { sessionId: 'ses-c1', runId: 'run-c2', prompt: 'turn-2' },
        (ev) => events2.push(ev),
        new AbortController().signal
      )
      expect(events2.some((e) => e.type === 'run-done')).toBe(true)
    } finally {
      codex.dispose()
    }
  })
})
