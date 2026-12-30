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
} from '@superagent/host-kernel'
import {
  AgentService,
  LlmRouterService,
  buildConversationTurns,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import { DEFAULT_AGENT_CONFIG, type AgentEvent } from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createAgentEnv(opts?: { textIdleMs?: number; stepIdleMs?: number }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-oc-bg-'))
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
  new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  await agent.updateConfig({
    approvalPolicy: 'trusted',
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
  agent.setAcpBackgroundIdleMsForTesting({
    textIdleMs: opts?.textIdleMs ?? 120,
    stepIdleMs: opts?.stepIdleMs ?? 450,
  })
  return { dir, ctx, agent }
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

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('OpenCode ACP child-session isolation & background continuity', () => {
  it('isolates concurrent opencode/session/child_update streams from parent content/reasoning', async () => {
    const { ctx, agent } = await createAgentEnv()
    let handlersRef: AcpHandlers | null = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1001,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {}, resume: {} },
              },
            } as never
          }
          if (method === 'session/new') {
            return { sessionId: 'oc-root-1' } as never
          }
          if (method === 'session/prompt') {
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-root-1',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Parent thinking. ' },
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-root-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Parent intro.' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-a',
              parentSessionId: 'oc-root-1',
              depth: 1,
              title: 'Inspect desktop shell',
              type: 'status',
              status: 'created',
            })
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-b',
              parentSessionId: 'oc-root-1',
              depth: 1,
              title: 'Inspect mobile app',
              type: 'status',
              status: 'created',
            })
            // Interleaved subagent thoughts, tools, and text
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-a',
              type: 'update',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'CHILD_A_SECRET_THOUGHT' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-b',
              type: 'update',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'CHILD_B_SECRET_THOUGHT' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-a',
              type: 'update',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'c-tool-1',
                name: 'read',
                rawInput: { path: 'packages/client-shell/src/App.tsx' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-b',
              type: 'update',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'c-tool-2',
                name: 'shell',
                rawInput: { command: 'rg -n foo packages/mobile-app' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-a',
              type: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'CHILD_A_SUMMARY' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-b',
              type: 'update',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'CHILD_B_SUMMARY' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-a',
              type: 'status',
              status: 'completed',
            })
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-root-1',
              childSessionId: 'child-b',
              type: 'status',
              status: 'failed',
              error: { message: 'child-b boom' },
            })
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-root-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: ' Parent done.' },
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

    const res = await agent.sendMessage({ prompt: 'Run two subagents', runtimeId: 'opencode' })
    const end = await waitForRunEnd(ctx, res.runId)
    expect(end.type).toBe('run-done')

    const detail = await agent.getSession(res.sessionId)
    const assistant = detail!.messages.find((m) => m.role === 'assistant')!
    expect(assistant.content).toBe('Parent intro.\n\n Parent done.')
    expect(assistant.content).not.toContain('CHILD_A')
    expect(assistant.content).not.toContain('CHILD_B')
    expect(assistant.reasoning).toBe('Parent thinking. ')
    expect(assistant.reasoning).not.toContain('CHILD_A_SECRET_THOUGHT')
    expect(assistant.reasoning).not.toContain('CHILD_B_SECRET_THOUGHT')

    const childA = assistant.toolCalls?.find((t) => t.id === 'acp-subagent:child-a')
    const childB = assistant.toolCalls?.find((t) => t.id === 'acp-subagent:child-b')
    expect(childA).toMatchObject({
      name: 'subagent',
      status: 'ok',
      title: 'Inspect desktop shell',
      result: 'CHILD_A_SUMMARY',
    })
    expect(childA?.progressMessages).toContain('read: packages/client-shell/src/App.tsx')
    expect(childB).toMatchObject({
      name: 'subagent',
      status: 'error',
      title: 'Inspect mobile app',
      error: 'child-b boom',
    })
    expect(childB?.progressMessages).toContain('shell: rg -n foo packages/mobile-app')
  })

  it('isolates inline _meta[opencode/child-session] updates and closes fallback records when prompt resolves', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 5_000, stepIdleMs: 5_000 })
    let handlersRef: AcpHandlers | null = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1002,
        async request(method: string) {
          if (method === 'initialize') return { protocolVersion: 1 } as never
          if (method === 'session/new') return { sessionId: 'oc-legacy-1' } as never
          if (method === 'session/prompt') {
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-legacy-1',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'LEGACY_CHILD_THOUGHT' },
                _meta: {
                  'opencode/child-session': {
                    id: 'legacy-sub-1',
                    parentID: 'oc-legacy-1',
                    depth: 1,
                    title: 'Legacy Explorer',
                  },
                },
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-legacy-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'LEGACY_CHILD_TEXT' },
                _meta: {
                  'opencode/child-session': {
                    id: 'legacy-sub-1',
                    parentID: 'oc-legacy-1',
                    depth: 1,
                    title: 'Legacy Explorer',
                  },
                },
              },
            } as never)
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-legacy-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Parent clean reply.' },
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

    const startedAt = Date.now()
    const res = await agent.sendMessage({ prompt: 'Legacy subagent', runtimeId: 'opencode' })
    const end = await waitForRunEnd(ctx, res.runId, 2_000)
    const elapsedMs = Date.now() - startedAt
    expect(end.type).toBe('run-done')
    // Fallback inline children are untracked and must NOT hang on the 5s idle timers
    expect(elapsedMs).toBeLessThan(1_500)

    const detail = await agent.getSession(res.sessionId)
    const assistant = detail!.messages.find((m) => m.role === 'assistant')!
    expect(assistant.content).toBe('Parent clean reply.')
    expect(assistant.reasoning ?? '').toBe('')
    const child = assistant.toolCalls?.find((t) => t.id === 'acp-subagent:legacy-sub-1')
    expect(child).toMatchObject({
      name: 'subagent',
      status: 'ok',
      title: 'Legacy Explorer',
      result: 'LEGACY_CHILD_TEXT',
    })
  })

  it('keeps run alive after session/prompt resolves while subagents run and captures follow-up wakeup turns', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 120, stepIdleMs: 400 })
    let handlersRef: AcpHandlers | null = null
    let sawPrematureDone = false

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1003,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: {
                sessionCapabilities: { close: {}, resume: {} },
              },
            } as never
          }
          if (method === 'session/new') {
            return { sessionId: 'oc-bg-1' } as never
          }
          if (method === 'session/prompt') {
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-bg-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Waiting for subagents to finish.' },
              },
            } as never)
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-bg-1',
              childSessionId: 'sub-1',
              title: 'Subagent 1',
              type: 'status',
              status: 'running',
            })
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-bg-1',
              childSessionId: 'sub-2',
              title: 'Subagent 2',
              type: 'status',
              status: 'running',
            })
            // Simulate OpenCode resolving session/prompt while background fiber continues
            setTimeout(() => {
              handlersRef?.onChildSessionUpdate?.({
                rootSessionId: 'oc-bg-1',
                childSessionId: 'sub-1',
                type: 'status',
                status: 'completed',
              })
            }, 60)
            setTimeout(() => {
              handlersRef?.onChildSessionUpdate?.({
                rootSessionId: 'oc-bg-1',
                childSessionId: 'sub-2',
                type: 'status',
                status: 'completed',
              })
              handlersRef?.onSessionUpdate({
                sessionId: 'oc-bg-1',
                update: {
                  sessionUpdate: 'agent_thought_chunk',
                  content: { type: 'text', text: 'Both subagents done, verifying.' },
                },
              } as never)
              handlersRef?.onSessionUpdate({
                sessionId: 'oc-bg-1',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'parent-verify-1',
                  name: 'shell',
                  rawInput: { command: 'pnpm typecheck' },
                },
              } as never)
              setTimeout(() => {
                handlersRef?.onSessionUpdate({
                  sessionId: 'oc-bg-1',
                  update: {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: 'parent-verify-1',
                    status: 'completed',
                    rawOutput: { exitCode: 0 },
                  },
                } as never)
                handlersRef?.onSessionUpdate({
                  sessionId: 'oc-bg-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Final verified summary.' },
                  },
                } as never)
              }, 30)
            }, 140)
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    let wakeupSent = false
    const off = ctx.on('agent:event', (ev) => {
      if (ev.type === 'text-delta' && ev.delta.includes('Final verified summary.')) {
        wakeupSent = true
      }
      if (ev.type === 'run-done' && !wakeupSent) {
        sawPrematureDone = true
      }
    })

    const res = await agent.sendMessage({ prompt: 'Beautify UI', runtimeId: 'opencode' })
    const end = await waitForRunEnd(ctx, res.runId, 4_000)
    off()

    expect(sawPrematureDone).toBe(false)
    expect(end.type).toBe('run-done')

    const detail = await agent.getSession(res.sessionId)
    const assistant = detail!.messages.find((m) => m.role === 'assistant')!
    expect(assistant.content).toContain('Waiting for subagents to finish.')
    expect(assistant.content).toContain('Final verified summary.')
    expect(assistant.reasoning).toContain('Both subagents done, verifying.')
    expect(assistant.toolCalls?.some((t) => t.id === 'parent-verify-1' && t.status === 'ok')).toBe(
      true
    )

    const turns = buildConversationTurns(detail!.messages)
    expect(turns).toHaveLength(1)
    const turn = turns[0]
    expect(turn.entryKind).toBe('turn')
    if (turn.entryKind === 'turn') {
      expect(turn.finalReplyBlocks.map((b) => b.text).join('')).toBe('Final verified summary.')
      expect(turn.trailingBlocks).toHaveLength(0)
    }
  })

  it('handles permission & elicitation during background-wait and unsolicited-background without timing out', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 80, stepIdleMs: 120 })
    await agent.updateConfig({ approvalPolicy: 'strict' })
    let handlersRef: AcpHandlers | null = null
    let bgPermOutcome: unknown = null
    let bgElicitAnswer: unknown = null
    let latePermOutcome: unknown = null
    let lateElicitAnswer: unknown = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1004,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
            } as never
          }
          if (method === 'session/new') return { sessionId: 'oc-perm-1' } as never
          if (method === 'session/prompt') {
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-perm-1',
              childSessionId: 'sub-perm',
              type: 'status',
              status: 'running',
            })
            setTimeout(() => {
              void (async () => {
                handlersRef?.onChildSessionUpdate?.({
                  rootSessionId: 'oc-perm-1',
                  childSessionId: 'sub-perm',
                  type: 'status',
                  status: 'completed',
                })
                bgPermOutcome = await handlersRef!.onPermissionRequest({
                  sessionId: 'oc-perm-1',
                  toolCall: { toolCallId: 'bg-tc-1', name: 'edit', rawInput: { path: 'a.ts' } },
                  options: [
                    { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
                    { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
                  ],
                } as never)
                bgElicitAnswer = await handlersRef!.onElicitationRequest?.({
                  sessionId: 'oc-perm-1',
                  mode: 'form',
                  message: 'Choose target',
                  requestedSchema: {
                    type: 'object',
                    required: ['target'],
                    properties: { target: { type: 'string', enum: ['dev', 'prod'] } },
                  },
                } as never)
                handlersRef?.onSessionUpdate({
                  sessionId: 'oc-perm-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Background interaction finished.' },
                  },
                } as never)
              })()
            }, 30)
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    const res = await agent.sendMessage({ prompt: 'Need approval later', runtimeId: 'opencode' })

    const bgApproval = await waitForEvent<'approval-required'>(
      ctx,
      (ev) => ev.type === 'approval-required' && ev.approval.toolCallId === 'bg-tc-1'
    )
    // Wait longer than stepIdleMs while user hasn't responded — run must stay alive
    await delay(200)
    expect(agent.getSessionRunStatus(res.sessionId).status).not.toBe('idle')
    agent.respondApproval(bgApproval.approval.approvalId, 'allow-once')

    const bgQuestion = await waitForEvent<'question-required'>(
      ctx,
      (ev) => ev.type === 'question-required' && ev.question.message === 'Choose target'
    )
    await delay(200)
    expect(agent.getSessionRunStatus(res.sessionId).status).not.toBe('idle')
    agent.respondQuestion(bgQuestion.question.questionId, {
      action: 'accept',
      content: { target: 'dev' },
    })

    const end = await waitForRunEnd(ctx, res.runId, 4_000)
    expect(end.type).toBe('run-done')
    expect(bgPermOutcome).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(bgElicitAnswer).toEqual({ action: 'accept', content: { target: 'dev' } })

    // Now test unsolicited-background permission + elicitation after the run is idle
    const lateStartP = waitForEvent<'run-start'>(
      ctx,
      (ev) => ev.type === 'run-start' && ev.sessionId === res.sessionId && ev.runId !== res.runId
    )
    const lateApprovalP = waitForEvent<'approval-required'>(
      ctx,
      (ev) => ev.type === 'approval-required' && ev.approval.toolCallId === 'late-tc-1'
    )
    const latePermP = handlersRef!.onPermissionRequest({
      sessionId: 'oc-perm-1',
      toolCall: { toolCallId: 'late-tc-1', name: 'edit', rawInput: { path: 'b.ts' } },
      options: [
        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
      ],
    } as never)
    const lateStart = await lateStartP
    const lateApproval = await lateApprovalP
    await delay(200)
    expect(agent.getSessionRunStatus(res.sessionId).activeRunId).toBe(lateStart.runId)
    agent.respondApproval(lateApproval.approval.approvalId, 'allow-once')
    latePermOutcome = await latePermP

    const lateQuestionP = waitForEvent<'question-required'>(
      ctx,
      (ev) => ev.type === 'question-required' && ev.question.message === 'Late question'
    )
    const lateElicitP = handlersRef!.onElicitationRequest?.({
      sessionId: 'oc-perm-1',
      mode: 'form',
      message: 'Late question',
      requestedSchema: {
        type: 'object',
        required: ['ans'],
        properties: { ans: { type: 'string', enum: ['yes', 'no'] } },
      },
    } as never)
    const lateQuestion = await lateQuestionP
    await delay(200)
    expect(agent.getSessionRunStatus(res.sessionId).activeRunId).toBe(lateStart.runId)
    agent.respondQuestion(lateQuestion.question.questionId, {
      action: 'accept',
      content: { ans: 'yes' },
    })
    lateElicitAnswer = await lateElicitP

    const lateEnd = await waitForRunEnd(ctx, lateStart.runId, 4_000)
    expect(lateEnd.type).toBe('run-done')
    expect(latePermOutcome).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(lateElicitAnswer).toEqual({ action: 'accept', content: { ans: 'yes' } })
  })

  it('attaches unsolicited late background wakeup and executes loopback MCP tools', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 100, stepIdleMs: 300 })
    const holder: { current: AcpHandlers | null } = { current: null }
    let mcpUrl = ''
    let mcpAuth = ''
    let mcpCallResult: unknown = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      holder.current = handlers
      return {
        pid: 1005,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: {
                mcpCapabilities: { http: true },
                sessionCapabilities: { close: {}, resume: {} },
              },
            } as never
          }
          if (method === 'session/new') {
            const servers = (params as {
              mcpServers?: Array<{
                name: string
                url: string
                headers?: Array<{ name: string; value: string }>
              }>
            }).mcpServers
            const hostSrv = servers?.find((s) => s.name === 'superagent-host')
            if (hostSrv) {
              mcpUrl = hostSrv.url
              mcpAuth = hostSrv.headers?.find((h) => h.name === 'Authorization')?.value ?? ''
            }
            return { sessionId: 'oc-late-1' } as never
          }
          if (method === 'session/prompt') {
            holder.current?.onSessionUpdate({
              sessionId: 'oc-late-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Started background shell.' },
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

    const res = await agent.sendMessage({ prompt: 'Start bg shell', runtimeId: 'opencode' })
    const end1 = await waitForRunEnd(ctx, res.runId)
    expect(end1.type).toBe('run-done')
    expect(mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//)

    // Now simulate a late background shell wakeup after session/prompt already returned
    const bgStartP = waitForEvent<'run-start'>(
      ctx,
      (ev) => ev.type === 'run-start' && ev.sessionId === res.sessionId && ev.runId !== res.runId
    )
    holder.current?.onSessionUpdate({
      sessionId: 'oc-late-1',
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: 'Shell exited, checking desktop.' },
      },
    } as never)
    const bgStart = await bgStartP
    expect(bgStart.userMessage).toBeUndefined()

    // Invoke loopback MCP tool synchronously while background continuation is active
    const toolResp = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: mcpAuth,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'desktop__inspect',
          arguments: {},
        },
      }),
    })
    mcpCallResult = await toolResp.json()
    expect(toolResp.status).toBe(200)
    expect((mcpCallResult as { result?: { isError?: boolean } }).result?.isError).toBe(false)

    holder.current?.onSessionUpdate({
      sessionId: 'oc-late-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Background shell completed cleanly.' },
      },
    } as never)

    const bgEnd = await waitForRunEnd(ctx, bgStart.runId, 3_000)
    expect(bgEnd.type).toBe('run-done')

    const detail = await agent.getSession(res.sessionId)
    expect(detail!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(detail!.messages[2].content).toBe('Background shell completed cleanly.')
  })

  it('yields unsolicited background continuation cleanly before appending a new user message', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 2_000, stepIdleMs: 5_000 })
    const holder: { current: AcpHandlers | null } = { current: null }
    let closeCalls = 0
    let promptCount = 0

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      holder.current = handlers
      return {
        pid: 1006,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
            } as never
          }
          if (method === 'session/new') return { sessionId: 'oc-yield-1' } as never
          if (method === 'session/close') {
            closeCalls += 1
            return {} as never
          }
          if (method === 'session/prompt') {
            promptCount += 1
            const n = promptCount
            holder.current?.onSessionUpdate({
              sessionId: 'oc-yield-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `Reply #${n}` },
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

    const res1 = await agent.sendMessage({ prompt: 'First prompt', runtimeId: 'opencode' })
    await waitForRunEnd(ctx, res1.runId)

    const bgStartP = waitForEvent<'run-start'>(
      ctx,
      (ev) => ev.type === 'run-start' && ev.sessionId === res1.sessionId && ev.runId !== res1.runId
    )
    holder.current?.onSessionUpdate({
      sessionId: 'oc-yield-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Partial bg output.' },
      },
    } as never)
    const bgStart = await bgStartP

    // Send a new user message while unsolicited background continuation is active
    const res2 = await agent.sendMessage({
      sessionId: res1.sessionId,
      prompt: 'Second prompt',
      runtimeId: 'opencode',
    })
    expect(res2.queued).toBeUndefined()
    await waitForRunEnd(ctx, res2.runId)

    expect(closeCalls).toBe(0)
    expect(promptCount).toBe(2)

    const detail = await agent.getSession(res1.sessionId)
    expect(detail!.messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'First prompt'],
      ['assistant', 'Reply #1'],
      ['assistant', 'Partial bg output.'],
      ['user', 'Second prompt'],
      ['assistant', 'Reply #2'],
    ])
    expect(bgStart.runId).not.toBe(res2.runId)
  })

  it('cancels background-wait via session/close and resumes via session/resume with fallback to session/new', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 5_000, stepIdleMs: 5_000 })
    let handlersRef: AcpHandlers | null = null
    const closedSessionIds: string[] = []
    const resumedSessionIds: string[] = []
    let newSessionSeq = 0
    let failResume = false

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1007,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
            } as never
          }
          if (method === 'session/new') {
            newSessionSeq += 1
            return { sessionId: `oc-res-${newSessionSeq}` } as never
          }
          if (method === 'session/close') {
            closedSessionIds.push((params as { sessionId: string }).sessionId)
            return {} as never
          }
          if (method === 'session/resume') {
            const sid = (params as { sessionId: string }).sessionId
            resumedSessionIds.push(sid)
            if (failResume) throw new Error('resume rejected')
            return {} as never
          }
          if (method === 'session/prompt') {
            const sid = (params as { sessionId: string }).sessionId
            if (sid === 'oc-res-1' && closedSessionIds.length === 0) {
              handlersRef?.onChildSessionUpdate?.({
                rootSessionId: sid,
                childSessionId: 'sub-cancel-1',
                type: 'status',
                status: 'running',
              })
              return { stopReason: 'end_turn' } as never
            }
            if (sid === 'oc-res-1' && closedSessionIds.length === 1) {
              handlersRef?.onChildSessionUpdate?.({
                rootSessionId: sid,
                childSessionId: 'sub-cancel-2',
                type: 'status',
                status: 'running',
              })
              return { stopReason: 'end_turn' } as never
            }
            handlersRef?.onSessionUpdate({
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: `Fallback on ${sid}` },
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

    // 1. Enter background-wait and cancel -> should send session/close
    const res1 = await agent.sendMessage({ prompt: 'Turn 1', runtimeId: 'opencode' })
    await waitForEvent<'tool-call'>(
      ctx,
      (ev) => ev.type === 'tool-call' && ev.toolCall.id === 'acp-subagent:sub-cancel-1'
    )
    await delay(30)
    await agent.cancelRun(res1.runId)
    const end1 = await waitForRunEnd(ctx, res1.runId)
    expect(end1.type).toBe('run-cancelled')
    expect(closedSessionIds).toEqual(['oc-res-1'])

    // 2. Next turn should resume oc-res-1 via session/resume
    const res2 = await agent.sendMessage({
      sessionId: res1.sessionId,
      prompt: 'Turn 2',
      runtimeId: 'opencode',
    })
    await waitForEvent<'tool-call'>(
      ctx,
      (ev) => ev.type === 'tool-call' && ev.toolCall.id === 'acp-subagent:sub-cancel-2'
    )
    expect(resumedSessionIds).toEqual(['oc-res-1'])

    // 3. Wait for session/prompt to return into background-wait, cancel again, then force session/resume to fail -> should fall back to session/new
    await delay(30)
    failResume = true
    await agent.cancelRun(res2.runId)
    const end2 = await waitForRunEnd(ctx, res2.runId)
    expect(end2.type).toBe('run-cancelled')
    expect(closedSessionIds).toEqual(['oc-res-1', 'oc-res-1'])

    const res3 = await agent.sendMessage({
      sessionId: res1.sessionId,
      prompt: 'Turn 3',
      runtimeId: 'opencode',
    })
    const end3 = await waitForRunEnd(ctx, res3.runId)
    expect(end3.type).toBe('run-done')
    expect(resumedSessionIds).toEqual(['oc-res-1', 'oc-res-1'])
    expect(newSessionSeq).toBe(2)
    const detail = await agent.getSession(res1.sessionId)
    expect(detail!.messages[detail!.messages.length - 1].content).toBe('Fallback on oc-res-2')
  })

  it('keeps background continuation alive while opencode/retry or opencode/compaction is active', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 80, stepIdleMs: 120 })
    let handlersRef: AcpHandlers | null = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1008,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
            } as never
          }
          if (method === 'session/new') return { sessionId: 'oc-retry-1' } as never
          if (method === 'session/prompt') {
            handlersRef?.onChildSessionUpdate?.({
              rootSessionId: 'oc-retry-1',
              childSessionId: 'sub-r1',
              type: 'status',
              status: 'running',
            })
            setTimeout(() => {
              // Schedule retry right before closing the child
              handlersRef?.onSessionUpdate({
                sessionId: 'oc-retry-1',
                update: {
                  sessionUpdate: 'session_info_update',
                  _meta: { 'opencode/retry': { attempt: 1, error: '429' } },
                },
              } as never)
              handlersRef?.onChildSessionUpdate?.({
                rootSessionId: 'oc-retry-1',
                childSessionId: 'sub-r1',
                type: 'status',
                status: 'completed',
              })
            }, 30)
            setTimeout(() => {
              // Clear retry and start compaction
              handlersRef?.onSessionUpdate({
                sessionId: 'oc-retry-1',
                update: {
                  sessionUpdate: 'session_info_update',
                  _meta: { 'opencode/retry': null, 'opencode/compaction': { status: 'started' } },
                },
              } as never)
            }, 220)
            setTimeout(() => {
              handlersRef?.onSessionUpdate({
                sessionId: 'oc-retry-1',
                update: {
                  sessionUpdate: 'session_info_update',
                  _meta: { 'opencode/compaction': { status: 'completed' } },
                },
              } as never)
              handlersRef?.onSessionUpdate({
                sessionId: 'oc-retry-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Recovered after retry and compaction.' },
                },
              } as never)
            }, 420)
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        async notify() {},
        close() {},
      }
    })

    const res = await agent.sendMessage({ prompt: 'Test retry/compaction', runtimeId: 'opencode' })
    await delay(300)
    expect(agent.getSessionRunStatus(res.sessionId).status).not.toBe('idle')
    const end = await waitForRunEnd(ctx, res.runId, 3_000)
    expect(end.type).toBe('run-done')

    const detail = await agent.getSession(res.sessionId)
    expect(detail!.messages.find((m) => m.role === 'assistant')?.content).toBe(
      'Recovered after retry and compaction.'
    )
  })

  it('settles normal turns with zero open children immediately without waiting for idle timers', async () => {
    const { ctx, agent } = await createAgentEnv({ textIdleMs: 5_000, stepIdleMs: 5_000 })
    let handlersRef: AcpHandlers | null = null

    agent.setAcpConnectionFactoryForTesting(async (_id, _cfg, handlers) => {
      handlersRef = handlers
      return {
        pid: 1009,
        async request(method: string) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {}, resume: {} } },
            } as never
          }
          if (method === 'session/new') return { sessionId: 'oc-fast-1' } as never
          if (method === 'session/prompt') {
            handlersRef?.onSessionUpdate({
              sessionId: 'oc-fast-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Instant answer.' },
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

    const startedAt = Date.now()
    const res = await agent.sendMessage({ prompt: 'Quick question', runtimeId: 'opencode' })
    const end = await waitForRunEnd(ctx, res.runId, 1_500)
    expect(end.type).toBe('run-done')
    expect(Date.now() - startedAt).toBeLessThan(1_000)
  })
})
