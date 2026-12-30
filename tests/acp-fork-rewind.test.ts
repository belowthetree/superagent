import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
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
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import {
  AcpRuntimeAdapter,
  AgentService,
  computeSessionActionsState,
  type AcpHandlers,
  type AcpSessionCursorRecord,
} from '@superagent/builtin-plugins/host'
import type {
  AgentSessionMessage,
  AgentTurnActionsAvailability,
} from '@superagent/shared'

const PNG_1X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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

async function createAgentEnv(existingDir?: string) {
  const dir = existingDir ?? (await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-acp-fork-rewind-')))
  if (!existingDir) tempDirs.push(dir)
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
    chatStream: async () => ({ content: 'ok', toolCalls: [] }),
    listProviders: () => [],
    getActiveProvider: () => null,
    setActiveProvider: async () => {
      throw new Error('not implemented')
    },
    upsertProvider: async () => {
      throw new Error('not implemented')
    },
    deleteProvider: async () => false,
    discoverModels: async () => ({ models: [], source: 'catalog' }),
    listProviderModels: async () => ({ models: [], source: 'catalog' }),
  }
  ctx.provide('llm', mockLlm)

  const agent = new AgentService(ctx)
  return { ctx, agent, dir }
}

function waitForRunTerminal(ctx: Context, targetRunId?: string): Promise<string> {
  return new Promise((resolve) => {
    const off = ctx.on('agent:event', (ev) => {
      if (targetRunId && ev.runId !== targetRunId) return
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        off()
        resolve(ev.type)
      }
    })
  })
}

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (v: T) => boolean, timeoutMs = 1500): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let last = await fn()
  while (!predicate(last) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15))
    last = await fn()
  }
  return last
}

describe('computeSessionActionsState', () => {
  const baseSession = {
    id: 'ses-1',
    runtimeId: 'acp-test',
    sessionKind: 'worker' as const,
    messages: [
      { id: 'u1', role: 'user' as const, content: 'first', createdAt: 1 },
      { id: 'a1', role: 'assistant' as const, content: 'reply 1', createdAt: 2 },
      { id: 'u2', role: 'user' as const, content: 'second', createdAt: 3 },
      { id: 'a2', role: 'assistant' as const, content: 'reply 2', createdAt: 4 },
    ] satisfies AgentSessionMessage[],
  }

  it('returns disabled empty state for unsupported agents and router/archived/detached sessions', () => {
    expect(
      computeSessionActionsState({
        session: baseSession,
        activeAcpSessionId: 'acp-1',
        supportsFork: false,
        supportsRewind: false,
        cursors: [],
      })
    ).toEqual({
      sessionId: 'ses-1',
      runtimeId: 'acp-test',
      supportsFork: false,
      supportsRewind: false,
      turns: {},
    })

    expect(
      computeSessionActionsState({
        session: { ...baseSession, sessionKind: 'router' },
        activeAcpSessionId: 'acp-1',
        supportsFork: true,
        supportsRewind: true,
        cursors: [],
      }).turns
    ).toEqual({})

    expect(
      computeSessionActionsState({
        session: { ...baseSession, tabArchived: true },
        activeAcpSessionId: 'acp-1',
        supportsFork: true,
        supportsRewind: true,
        cursors: [],
      }).turns
    ).toEqual({})

    expect(
      computeSessionActionsState({
        session: baseSession,
        activeAcpSessionId: undefined,
        supportsFork: true,
        supportsRewind: true,
        cursors: [],
      }).turns
    ).toEqual({})
  })

  it('enables cursorless fork only on the last turn when supportsFork is true', () => {
    const state = computeSessionActionsState({
      session: baseSession,
      activeAcpSessionId: 'acp-1',
      supportsFork: true,
      supportsRewind: false,
      cursors: [],
    })
    expect(state.supportsFork).toBe(true)
    expect(state.supportsRewind).toBe(false)
    expect(state.turns.u1).toBeUndefined()
    expect(state.turns.u2).toEqual({ canFork: true, canRewind: false })
  })

  it('respects cursor anchor priorities for fork and rewind', () => {
    const cursors: AcpSessionCursorRecord[] = [
      // Turn 1: all three fork candidates -> should pick after agent_message (seq 3)
      {
        cursorId: 'c-u1-after',
        seq: 1,
        anchor: { type: 'user_message', messageId: 'm-u1', position: 'after' },
        canFork: true,
        canRewind: false,
        localUserMessageId: 'u1',
      },
      {
        cursorId: 'c-u2-before',
        seq: 2,
        anchor: { type: 'user_message', messageId: 'm-u2', position: 'before' },
        canFork: true,
        canRewind: true,
        localUserMessageId: 'u2',
      },
      {
        cursorId: 'c-a1-after',
        seq: 3,
        anchor: { type: 'agent_message', messageId: 'm-a1', position: 'after' },
        canFork: true,
        canRewind: true,
        localUserMessageId: 'u1',
      },
      // Turn 1 rewind: before u1
      {
        cursorId: 'c-u1-before',
        seq: 0,
        anchor: { type: 'user_message', messageId: 'm-u1', position: 'before' },
        canFork: false,
        canRewind: true,
        localUserMessageId: 'u1',
      },
    ]

    const state = computeSessionActionsState({
      session: baseSession,
      activeAcpSessionId: 'acp-1',
      supportsFork: true,
      supportsRewind: false,
      cursors,
    })

    // effectiveSupportsRewind becomes true when any cursor advertises rewind
    expect(state.supportsRewind).toBe(true)
    expect(state.turns.u1).toEqual({
      canFork: true,
      forkCursorId: 'c-a1-after',
      canRewind: true,
      rewindCursorId: 'c-u1-before',
    })
    // Turn 2 picks before u2 over after prev agent_message for rewind; cursorless fork on last turn
    expect(state.turns.u2).toEqual({
      canFork: true,
      canRewind: true,
      rewindCursorId: 'c-u2-before',
    })

    // Without after agent_message on u1, fork falls back to before next user_message (u2),
    // and without before u2, rewind falls back to after prev agent_message (u1).
    const fallbackState = computeSessionActionsState({
      session: baseSession,
      activeAcpSessionId: 'acp-1',
      supportsFork: false,
      supportsRewind: false,
      cursors: [
        {
          cursorId: 'c-u1-after',
          seq: 1,
          anchor: { type: 'user_message', messageId: 'm-u1', position: 'after' },
          canFork: true,
          canRewind: false,
          localUserMessageId: 'u1',
        },
        {
          cursorId: 'c-u2-before-fork-only',
          seq: 2,
          anchor: { type: 'user_message', messageId: 'm-u2', position: 'before' },
          canFork: true,
          canRewind: false,
          localUserMessageId: 'u2',
        },
        {
          cursorId: 'c-a1-after-rw',
          seq: 3,
          anchor: { type: 'agent_message', messageId: 'm-a1', position: 'after' },
          canFork: false,
          canRewind: true,
          localUserMessageId: 'u1',
        },
      ],
    })
    expect(fallbackState.turns.u1).toEqual({
      canFork: true,
      forkCursorId: 'c-u2-before-fork-only',
      canRewind: false,
    })
    expect(fallbackState.turns.u2).toEqual({
      canFork: false,
      canRewind: true,
      rewindCursorId: 'c-a1-after-rw',
    })

    // Only after user_message on u1 -> picks it
    const userAfterOnly = computeSessionActionsState({
      session: baseSession,
      activeAcpSessionId: 'acp-1',
      supportsFork: false,
      supportsRewind: false,
      cursors: [
        {
          cursorId: 'c-u1-after',
          seq: 1,
          anchor: { type: 'user_message', messageId: 'm-u1', position: 'after' },
          canFork: true,
          canRewind: false,
          localUserMessageId: 'u1',
        },
      ],
    })
    expect(userAfterOnly.turns.u1).toEqual({
      canFork: true,
      forkCursorId: 'c-u1-after',
      canRewind: false,
    })
  })
})

describe('AcpRuntimeAdapter cursor_update & session_rewound semantics', () => {
  it('preserves capabilities when omitted, replaces on object, clears on null, and prunes >= before / > after', async () => {
    let handlersRef: AcpHandlers | null = null
    const rewoundEvents: Array<{ cursorId: string; anchorPosition?: string }> = []
    const adapter = new AcpRuntimeAdapter({
      id: 'acp-cur',
      config: { enabled: true, protocol: 'acp', label: 'ACP Cur', command: 'mock', args: [] },
      onAgentInitiatedRewind: (info) => {
        rewoundEvents.push({ cursorId: info.cursorId, anchorPosition: info.anchorPosition })
      },
      connectionFactory: async (_id, _cfg, handlers) => {
        handlersRef = handlers
        return {
          pid: 1001,
          async request(method: string) {
            if (method === 'initialize') {
              return {
                protocolVersion: 1,
                agentCapabilities: { sessionCapabilities: { fork: {}, rewind: {} } },
              } as never
            }
            if (method === 'session/new') {
              return { sessionId: 'acp-s1' } as never
            }
            if (method === 'session/prompt') {
              handlersRef?.onSessionUpdate({
                sessionId: 'acp-s1',
                update: { sessionUpdate: 'user_message_chunk', messageId: 'mu1', content: { type: 'text', text: 'hi' } },
              } as never)
              // First announcement (no capabilities -> false/false)
              handlersRef?.onSessionUpdate({
                sessionId: 'acp-s1',
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: 'c1',
                  anchor: { type: 'user_message', messageId: 'mu1', position: 'before' },
                },
              } as never)
              // Set capabilities: fork + rewind
              handlersRef?.onSessionUpdate({
                sessionId: 'acp-s1',
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: 'c1',
                  capabilities: { fork: {}, rewind: {} },
                },
              } as never)
              // Omitted capabilities leaves previous intact
              handlersRef?.onSessionUpdate({
                sessionId: 'acp-s1',
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: 'c1',
                },
              } as never)
              // Second cursor after agent_message
              handlersRef?.onSessionUpdate({
                sessionId: 'acp-s1',
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: 'c2',
                  anchor: { type: 'agent_message', messageId: 'ma1', position: 'after' },
                  capabilities: { fork: {}, rewind: {} },
                },
              } as never)
              // Third cursor after c2
              handlersRef?.onSessionUpdate({
                sessionId: 'acp-s1',
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: 'c3',
                  anchor: { type: 'user_message', messageId: 'mu2', position: 'before' },
                  capabilities: { fork: {} },
                },
              } as never)
              return { stopReason: 'end_turn', messageId: 'mu1' } as never
            }
            return {} as never
          },
          async notify() {},
          close() {},
        }
      },
    })

    await adapter.sendTurn(
      { sessionId: 'local-1', runId: 'run-1', userMessageId: 'u1', prompt: 'hi' },
      () => undefined,
      new AbortController().signal
    )

    let snap = adapter.getSessionActionsCapabilitySnapshot('local-1')
    expect(snap.cursors.find((c) => c.cursorId === 'c1')).toMatchObject({
      canFork: true,
      canRewind: true,
      localUserMessageId: 'u1',
    })

    // Replace object without rewind -> canRewind becomes false
    handlersRef!.onSessionUpdate({
      sessionId: 'acp-s1',
      update: {
        sessionUpdate: 'cursor_update',
        cursorId: 'c1',
        capabilities: { fork: {} },
      },
    } as never)
    snap = adapter.getSessionActionsCapabilitySnapshot('local-1')
    expect(snap.cursors.find((c) => c.cursorId === 'c1')).toMatchObject({
      canFork: true,
      canRewind: false,
    })

    // Null clears all capabilities
    handlersRef!.onSessionUpdate({
      sessionId: 'acp-s1',
      update: { sessionUpdate: 'cursor_update', cursorId: 'c1', capabilities: null },
    } as never)
    snap = adapter.getSessionActionsCapabilitySnapshot('local-1')
    expect(snap.cursors.find((c) => c.cursorId === 'c1')).toMatchObject({
      canFork: false,
      canRewind: false,
    })

    // Rewind to 'after' cursor c2 keeps c1 and c2, prunes c3 (> seq)
    handlersRef!.onSessionUpdate({
      sessionId: 'acp-s1',
      update: { sessionUpdate: 'session_rewound', cursorId: 'c2' },
    } as never)
    snap = adapter.getSessionActionsCapabilitySnapshot('local-1')
    expect(snap.cursors.map((c) => c.cursorId)).toEqual(['c1', 'c2'])
    expect(rewoundEvents[0]).toEqual({ cursorId: 'c2', anchorPosition: 'after' })

    // Rewind to 'before' cursor c1 prunes c1 and c2 (>= seq)
    handlersRef!.onSessionUpdate({
      sessionId: 'acp-s1',
      update: { sessionUpdate: 'session_rewound', cursorId: 'c1' },
    } as never)
    snap = adapter.getSessionActionsCapabilitySnapshot('local-1')
    expect(snap.cursors).toEqual([])
    expect(rewoundEvents[1]).toEqual({ cursorId: 'c1', anchorPosition: 'before' })
    adapter.dispose()
  })
})

describe('AgentService forkSessionTurn & regenerateSessionTurn E2E', () => {
  it('forks turn into a new tab with cloned messages, copied image attachment, and continues on forked acpSessionId', async () => {
    const { ctx, agent } = await createAgentEnv()
    await agent.updateConfig({
      externalRuntimes: {
        forky: { enabled: true, protocol: 'acp', label: 'Forky', command: 'forky', args: ['acp'] },
      },
    })

    let handlersRef: AcpHandlers | null = null
    let newSessionCount = 0
    const forkCalls: Array<Record<string, unknown>> = []
    const promptCalls: Array<{ sessionId: string; prompt: unknown }> = []
    let turnNum = 0

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 2001,
        async request(method: string, params: unknown) {
          const p = (params ?? {}) as Record<string, unknown>
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: {
                promptCapabilities: { image: true },
                sessionCapabilities: { fork: {}, rewind: {} },
              },
            } as never
          }
          if (method === 'session/new') {
            newSessionCount += 1
            return { sessionId: `acp-orig-${newSessionCount}` } as never
          }
          if (method === 'session/fork') {
            forkCalls.push(p)
            return { sessionId: 'acp-fork-1' } as never
          }
          if (method === 'session/prompt') {
            turnNum += 1
            const sid = String(p.sessionId)
            promptCalls.push({ sessionId: sid, prompt: p.prompt })
            const msgId = `m-u-${turnNum}`
            const aMsgId = `m-a-${turnNum}`
            handlersRef?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                messageId: msgId,
                content: { type: 'text', text: `turn ${turnNum}` },
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: aMsgId,
                content: { type: 'text', text: `answer ${turnNum}` },
              },
            } as never)
            if (sid === 'acp-orig-1') {
              handlersRef?.onSessionUpdate({
                sessionId: sid,
                update: {
                  sessionUpdate: 'cursor_update',
                  cursorId: `cur-a-${turnNum}`,
                  anchor: { type: 'agent_message', messageId: aMsgId, position: 'after' },
                  capabilities: { fork: {}, rewind: {} },
                },
              } as never)
            }
            return { stopReason: 'end_turn', messageId: msgId } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    // Turn 1 with image attachment
    const done1 = waitForRunTerminal(ctx)
    const sent1 = await agent.sendMessage({
      prompt: 'Look at image',
      runtimeId: 'forky',
      attachments: [
        {
          kind: 'image',
          id: 'img-src-1',
          name: 'pixel.png',
          mimeType: 'image/png',
          dataBase64: PNG_1X1_BASE64,
        },
      ],
    })
    expect(await done1).toBe('run-done')

    // Turn 2 on same session
    const done2 = waitForRunTerminal(ctx)
    await agent.sendMessage({
      sessionId: sent1.sessionId,
      prompt: 'Follow up',
      runtimeId: 'forky',
    })
    expect(await done2).toBe('run-done')

    const sourceBefore = await agent.getSession(sent1.sessionId)
    expect(sourceBefore).not.toBeNull()
    const u1 = sourceBefore!.messages.find((m) => m.role === 'user' && m.content === 'Look at image')!
    const actions = await agent.getSessionActionsState(sent1.sessionId)
    expect(actions.supportsFork).toBe(true)
    expect(actions.turns[u1.id]?.canFork).toBe(true)
    expect(actions.turns[u1.id]?.forkCursorId).toBe('cur-a-1')

    // Fork at turn 1
    const forkRes = await agent.forkSessionTurn(sent1.sessionId, u1.id)
    expect(forkRes.ok).toBe(true)
    expect(forkRes.session).toBeDefined()
    const forkedSession = forkRes.session!

    // Verifies session/fork request shape
    expect(forkCalls).toHaveLength(1)
    expect(forkCalls[0]).toMatchObject({
      sessionId: 'acp-orig-1',
      mcpServers: [],
      cursorId: 'cur-a-1',
    })
    expect(typeof forkCalls[0].cwd).toBe('string')

    // Lazy group upgrade & tab order right after source & custom label
    const sourceAfter = await agent.getSession(sent1.sessionId)
    expect(sourceAfter?.groupId).toBe(forkRes.groupId)
    expect(sourceAfter?.tabOrder).toBe(0)
    expect(forkedSession.groupId).toBe(forkRes.groupId)
    expect(forkedSession.tabOrder).toBe(1)
    expect(forkedSession.tabLabelCustom).toBe(true)

    // Source messages untouched; forked messages cloned with fresh IDs up to turn 1 only
    expect(sourceAfter!.messages).toHaveLength(sourceBefore!.messages.length)
    expect(forkedSession.messages.filter((m) => m.role === 'user')).toHaveLength(1)
    expect(forkedSession.messages[0].id).not.toBe(u1.id)
    expect(forkedSession.messages[0].attachments?.[0].relativePath).toContain(
      `attachments/${forkedSession.id}/`
    )

    // Copied image attachment is readable from the new session
    const forkedAttId = forkedSession.messages[0].attachments![0].id
    const copiedImg = await agent.readImageAttachment(forkedSession.id, forkedAttId)
    expect(copiedImg?.dataUrl).toContain(`data:image/png;base64,${PNG_1X1_BASE64}`)

    // Source image attachment still readable
    const srcAttId = u1.attachments![0].id
    const srcImg = await agent.readImageAttachment(sent1.sessionId, srcAttId)
    expect(srcImg?.dataUrl).toContain(`data:image/png;base64,${PNG_1X1_BASE64}`)

    // Next sendMessage on forked tab goes directly to acp-fork-1 without calling session/new
    const doneForkPrompt = waitForRunTerminal(ctx)
    await agent.sendMessage({
      sessionId: forkedSession.id,
      prompt: 'Branch continuation',
      runtimeId: 'forky',
    })
    expect(await doneForkPrompt).toBe('run-done')
    expect(newSessionCount).toBe(1)
    expect(promptCalls[promptCalls.length - 1].sessionId).toBe('acp-fork-1')

    // Rejects router session and unsupported runtime
    const routerSess = await agent.createSession({ sessionKind: 'router', runtimeId: 'forky' })
    expect((await agent.forkSessionTurn(routerSess.id, 'missing')).errorCode).toBe(
      'ROUTER_SESSION_FORBIDDEN'
    )
    const builtinSess = await agent.createSession({ runtimeId: 'builtin' })
    const bUser = await agent.sessionStore.appendMessage(builtinSess.id, {
      role: 'user',
      content: 'hi builtin',
    })
    expect((await agent.forkSessionTurn(builtinSess.id, bUser.id)).errorCode).toBe('UNSUPPORTED')
  })

  it('rejects forkSessionTurn when session is busy', async () => {
    const { ctx, agent } = await createAgentEnv()
    await agent.updateConfig({
      externalRuntimes: {
        slow: { enabled: true, protocol: 'acp', label: 'Slow', command: 'slow', args: ['acp'] },
      },
    })
    let releasePrompt!: () => void
    const promptHold = new Promise<void>((r) => {
      releasePrompt = r
    })
    agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 2002,
      async request(method: string) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { fork: {} } },
          } as never
        }
        if (method === 'session/new') return { sessionId: 'acp-slow-1' } as never
        if (method === 'session/prompt') {
          await promptHold
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      async notify() {},
      close() {},
    }))

    const done = waitForRunTerminal(ctx)
    const sent = await agent.sendMessage({ prompt: 'Hold please', runtimeId: 'slow' })
    const busyRes = await agent.forkSessionTurn(sent.sessionId, 'any-msg')
    expect(busyRes.ok).toBe(false)
    expect(busyRes.errorCode).toBe('AGENT_TAB_BUSY')

    releasePrompt()
    await done
  })

  it('rewinds without double truncation, re-sends prompt & images on same acpSessionId, handles -32602 and agent-initiated rewind', async () => {
    const { ctx, agent } = await createAgentEnv()
    await agent.updateConfig({
      externalRuntimes: {
        rewinder: {
          enabled: true,
          protocol: 'acp',
          label: 'Rewinder',
          command: 'rewinder',
          args: ['acp'],
        },
      },
    })

    let handlersRef: AcpHandlers | null = null
    let newSessionCount = 0
    let promptCount = 0
    let rejectNextRewindInvalid = false
    const rewindCalls: Array<Record<string, unknown>> = []
    const promptCalls: Array<{ sessionId: string; blocks: Array<Record<string, unknown>> }> = []

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 3001,
        async request(method: string, params: unknown) {
          const p = (params ?? {}) as Record<string, unknown>
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: {
                promptCapabilities: { image: true },
                sessionCapabilities: { fork: {}, rewind: {} },
              },
            } as never
          }
          if (method === 'session/new') {
            newSessionCount += 1
            return { sessionId: `acp-rw-${newSessionCount}` } as never
          }
          if (method === 'session/rewind') {
            rewindCalls.push(p)
            if (rejectNextRewindInvalid) {
              const err = Object.assign(new Error('Invalid params'), { code: -32602 })
              throw err
            }
            // Emit session_rewound BEFORE returning response to test client suppression
            handlersRef?.onSessionUpdate({
              sessionId: String(p.sessionId),
              update: {
                sessionUpdate: 'session_rewound',
                cursorId: String(p.cursorId),
              },
            } as never)
            return {} as never
          }
          if (method === 'session/prompt') {
            promptCount += 1
            const sid = String(p.sessionId)
            promptCalls.push({
              sessionId: sid,
              blocks: (p.prompt ?? []) as Array<Record<string, unknown>>,
            })
            const uMsgId = `rw-u-${promptCount}`
            const aMsgId = `rw-a-${promptCount}`
            handlersRef?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'cursor_update',
                cursorId: `cur-before-${promptCount}`,
                anchor: { type: 'user_message', messageId: uMsgId, position: 'before' },
                capabilities: { rewind: {} },
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'user_message_chunk',
                messageId: uMsgId,
                content: { type: 'text', text: 'p' },
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: aMsgId,
                content: { type: 'text', text: `gen-${promptCount}` },
              },
            } as never)
            return { stopReason: 'end_turn', messageId: uMsgId } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    // Turn 1
    const done1 = waitForRunTerminal(ctx)
    const sent1 = await agent.sendMessage({ prompt: 'Turn 1', runtimeId: 'rewinder' })
    expect(await done1).toBe('run-done')

    // Turn 2 (with image)
    const done2 = waitForRunTerminal(ctx)
    await agent.sendMessage({
      sessionId: sent1.sessionId,
      prompt: 'Turn 2 with img',
      runtimeId: 'rewinder',
      attachments: [
        {
          kind: 'image',
          id: 'img-rw-1',
          name: 'shot.png',
          mimeType: 'image/png',
          dataBase64: PNG_1X1_BASE64,
        },
      ],
    })
    expect(await done2).toBe('run-done')

    const beforeRegen = await agent.getSession(sent1.sessionId)
    const userMsgs = beforeRegen!.messages.filter((m) => m.role === 'user')
    expect(userMsgs).toHaveLength(2)
    const u1 = userMsgs[0]
    const u2 = userMsgs[1]

    // Regenerate turn 2: session_rewound fires before session/rewind resolves; turn 1 preserved, turn 2 re-sent with image
    const regenDone = waitForRunTerminal(ctx)
    const regenRes = await agent.regenerateSessionTurn(sent1.sessionId, u2.id)
    expect(regenRes.ok).toBe(true)
    expect(await regenDone).toBe('run-done')

    expect(newSessionCount).toBe(1)
    expect(rewindCalls).toEqual([{ sessionId: 'acp-rw-1', cursorId: 'cur-before-2' }])
    expect(promptCalls[2].sessionId).toBe('acp-rw-1')
    expect(promptCalls[2].blocks.some((b) => b.type === 'text' && String(b.text).includes('Turn 2 with img'))).toBe(true)
    expect(promptCalls[2].blocks.some((b) => b.type === 'image' && b.data === PNG_1X1_BASE64)).toBe(true)

    const afterRegen = await agent.getSession(sent1.sessionId)
    expect(afterRegen!.messages.filter((m) => m.role === 'user').map((m) => m.content)).toEqual([
      'Turn 1',
      'Turn 2 with img',
    ])
    expect(afterRegen!.messages.filter((m) => m.role === 'assistant').map((m) => m.content)).toEqual([
      'gen-1',
      'gen-3',
    ])

    // -32602 failure leaves local messages untouched and removes invalid cursor
    rejectNextRewindInvalid = true
    const countBeforeFail = afterRegen!.messages.length
    const failRes = await agent.regenerateSessionTurn(sent1.sessionId, u1.id)
    expect(failRes.ok).toBe(false)
    expect(failRes.errorCode).toBe('SESSION_UNAVAILABLE')
    const afterFail = await agent.getSession(sent1.sessionId)
    expect(afterFail!.messages).toHaveLength(countBeforeFail)
    const actionsAfterFail = await agent.getSessionActionsState(sent1.sessionId)
    expect(actionsAfterFail.turns[u1.id]?.canRewind ?? false).toBe(false)

    // Agent-initiated session_rewound (unsolicited) truncates local session messages
    handlersRef!.onSessionUpdate({
      sessionId: 'acp-rw-1',
      update: { sessionUpdate: 'session_rewound', cursorId: 'cur-before-3' },
    } as never)
    const afterAgentRewind = await waitFor(
      () => agent.getSession(sent1.sessionId),
      (s) => (s?.messages.length ?? 99) === 2
    )
    expect(afterAgentRewind?.messages.map((m) => m.content)).toEqual(['Turn 1', 'gen-1'])
  })

  it('persists ACP session binding & fork capability across app restarts, lazily connects on fork, clears binding on runtime switch and stale -32602', async () => {
    const first = await createAgentEnv()
    await first.agent.updateConfig({
      externalRuntimes: {
        opencode2: {
          enabled: true,
          protocol: 'acp',
          label: 'OpenCode',
          command: 'opencode',
          args: ['acp'],
        },
      },
    })

    let firstHandlers: AcpHandlers | null = null
    first.agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      firstHandlers = handlers
      return {
        pid: 4001,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } },
            } as never
          }
          if (method === 'session/new') {
            return { sessionId: 'ses-persist-1' } as never
          }
          if (method === 'session/prompt') {
            firstHandlers?.onSessionUpdate({
              sessionId: 'ses-persist-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Persisted reply' },
              },
            } as never)
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    const done1 = waitForRunTerminal(first.ctx)
    const sent1 = await first.agent.sendMessage({
      prompt: 'Before restart',
      runtimeId: 'opencode2',
    })
    expect(await done1).toBe('run-done')

    // Wait for async persistence callbacks (onSessionBound + providerCache patch)
    const persistedBefore = await waitFor(
      () => first.agent.getSession(sent1.sessionId),
      (s) => Boolean(s?.acpSessionId)
    )
    expect(persistedBefore?.acpSessionId).toBe('ses-persist-1')
    expect(persistedBefore?.acpSessionRuntimeId).toBe('opencode2')
    expect(typeof persistedBefore?.acpSessionCwd).toBe('string')
    await waitFor(
      () => first.agent.providerCache.get('acp', 'opencode2'),
      (c) => c?.supportsFork === true
    )
    const cachedEntry = await first.agent.providerCache.get('acp', 'opencode2')
    expect(cachedEntry?.supportsFork).toBe(true)
    expect(cachedEntry?.supportsRewind).toBe(false)

    // Dispose first context (simulating full app restart)
    await first.ctx.fiber.dispose()

    // Spin up fresh context/AgentService on the same userdataDir
    const second = await createAgentEnv(first.dir)
    let connectCount = 0
    let rejectForkStale = false
    const secondForkCalls: Array<Record<string, unknown>> = []
    second.agent.setAcpConnectionFactoryForTesting(async () => {
      connectCount += 1
      return {
        pid: 4002,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { fork: {}, resume: {} } },
            } as never
          }
          if (method === 'session/fork') {
            if (rejectForkStale) {
              throw Object.assign(new Error('Invalid params: unknown session'), { code: -32602 })
            }
            secondForkCalls.push((params ?? {}) as Record<string, unknown>)
            return { sessionId: 'ses-persist-fork-1' } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })
    await second.agent.providerCache.load()
    await second.agent.updateConfig({
      externalRuntimes: {
        opencode2: {
          enabled: true,
          protocol: 'acp',
          label: 'OpenCode',
          command: 'opencode',
          args: ['acp'],
        },
      },
    })

    const detailAfterRestart = await second.agent.getSession(sent1.sessionId)
    const u1 = detailAfterRestart!.messages.find((m) => m.role === 'user')!
    // BEFORE any connection is opened, getSessionActionsState immediately exposes canFork on last turn
    const actionsAfterRestart = await second.agent.getSessionActionsState(sent1.sessionId)
    expect(connectCount).toBe(0)
    expect(actionsAfterRestart.supportsFork).toBe(true)
    expect(actionsAfterRestart.supportsRewind).toBe(false)
    expect(actionsAfterRestart.turns[u1.id]?.canFork).toBe(true)

    // Fork lazily connects (initialize) and calls session/fork with persisted acpSessionId
    const forkRes = await second.agent.forkSessionTurn(sent1.sessionId, u1.id)
    expect(forkRes.ok).toBe(true)
    expect(connectCount).toBe(1)
    expect(secondForkCalls).toHaveLength(1)
    expect(secondForkCalls[0]).toMatchObject({
      sessionId: 'ses-persist-1',
      mcpServers: [],
    })
    const forkedPersisted = await second.agent.getSession(forkRes.session!.id)
    expect(forkedPersisted?.acpSessionId).toBe('ses-persist-fork-1')
    expect(forkedPersisted?.acpSessionRuntimeId).toBe('opencode2')

    // Verify stale persisted acpSessionId returning -32602 clears binding and returns SESSION_UNAVAILABLE
    const staleSession = await second.agent.createSession({ runtimeId: 'opencode2' })
    const staleUser = await second.agent.sessionStore.appendMessage(staleSession.id, {
      role: 'user',
      content: 'stale prompt',
    })
    await second.agent.sessionStore.setSessionAcpBinding(staleSession.id, {
      acpSessionId: 'ses-gone',
      cwd: first.dir,
      runtimeId: 'opencode2',
    })
    rejectForkStale = true
    const staleForkRes = await second.agent.forkSessionTurn(staleSession.id, staleUser.id)
    expect(staleForkRes.ok).toBe(false)
    expect(staleForkRes.errorCode).toBe('SESSION_UNAVAILABLE')
    const staleAfter = await second.agent.getSession(staleSession.id)
    expect(staleAfter?.acpSessionId).toBeUndefined()
    expect(staleAfter?.acpSessionRuntimeId).toBeUndefined()

    // Verify updateSessionTarget switching to 'builtin' clears persisted ACP binding
    await second.agent.updateSessionTarget(forkRes.session!.id, {
      runtimeId: 'builtin',
      providerKind: 'llm',
    })
    const switched = await second.agent.getSession(forkRes.session!.id)
    expect(switched?.acpSessionId).toBeUndefined()
    expect(switched?.acpSessionCwd).toBeUndefined()
    expect(switched?.acpSessionRuntimeId).toBeUndefined()
  })
})

describe('ConversationStream fork/regenerate buttons SSR', () => {
  it('renders neither, fork-only, rewind-only, and both (including fallback footer)', async () => {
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
        turnActionsByUserMessageId?: Readonly<Record<string, AgentTurnActionsAvailability>>
        onForkTurn?: (userMessageId: string) => void
        onRegenerateTurn?: (userMessageId: string) => void
      }>
    }

    const withFinal: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: 'Hello', createdAt: 1000 },
      { id: 'a1', role: 'assistant', content: 'World', runtimeId: 'acp', createdAt: 2000 },
    ]
    const withoutFinal: AgentSessionMessage[] = [
      { id: 'u1', role: 'user', content: 'Incomplete turn', createdAt: 1000 },
    ]

    const render = (
      messages: AgentSessionMessage[],
      turnActionsByUserMessageId?: Record<string, AgentTurnActionsAvailability>
    ) =>
      renderToStaticMarkup(
        React.createElement(ConversationStream, {
          messages,
          draft: null,
          starterPrompts: [],
          onSelectStarterPrompt: () => undefined,
          errorBanner: null,
          onFallbackToBuiltin: () => undefined,
          scrollEndRef: { current: null },
          turnActionsByUserMessageId,
          onForkTurn: () => undefined,
          onRegenerateTurn: () => undefined,
        })
      )

    const noneHtml = render(withFinal, undefined)
    expect(noneHtml).not.toContain('data-turn-fork-btn')
    expect(noneHtml).not.toContain('data-turn-regenerate-btn')

    const forkOnlyHtml = render(withFinal, { u1: { canFork: true, canRewind: false } })
    expect(forkOnlyHtml).toContain('data-turn-fork-btn="true"')
    expect(forkOnlyHtml).not.toContain('data-turn-regenerate-btn')

    const rewindOnlyHtml = render(withFinal, { u1: { canFork: false, canRewind: true } })
    expect(rewindOnlyHtml).not.toContain('data-turn-fork-btn')
    expect(rewindOnlyHtml).toContain('data-turn-regenerate-btn="true"')

    const bothFinalHtml = render(withFinal, { u1: { canFork: true, canRewind: true } })
    expect(bothFinalHtml).toContain('data-turn-fork-btn="true"')
    expect(bothFinalHtml).toContain('data-turn-regenerate-btn="true"')

    const bothFallbackHtml = render(withoutFinal, { u1: { canFork: true, canRewind: true } })
    expect(bothFallbackHtml).toContain('data-turn-fork-btn="true"')
    expect(bothFallbackHtml).toContain('data-turn-regenerate-btn="true"')
  })
})
