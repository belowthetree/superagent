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
  type HostRuntimeDeps,
} from '@superagent/host-kernel'
import {
  AgentService,
  LlmRouterService,
  type AcpHandlers,
} from '@superagent/builtin-plugins/host'
import {
  AcpRuntimeAdapter,
  parseAgyUsageQuota,
  resolveAgyQuotaInvocation,
} from '../packages/builtin-plugins/src/plugin-agent/acp-runtime'
import {
  CodexRuntimeAdapter,
  parseCodexRateLimitsQuota,
} from '../packages/builtin-plugins/src/plugin-agent/codex-runtime'
import type {
  AgentEvent,
  AgentExternalRuntimeConfig,
  AgentSessionMeta,
  LlmProviderConfig,
  RemainingQuotasSnapshot,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createHostEnv(userdataDir?: string) {
  const dir = userdataDir
    ? path.dirname(userdataDir)
    : await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p29-'))
  if (!userdataDir) tempDirs.push(dir)
  const resolvedUserdata = userdataDir ?? path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await fsp.mkdir(sharedRuntimeDir, { recursive: true })

  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir: resolvedUserdata,
    repoRoot: dir,
    sharedRuntimeDir,
    autoGrantPermissions: true,
    listDisplays: () => [],
  }
  ctx.provide('hostDeps', deps)
  new IpcGatewayService(ctx)
  const configPatch = new ConfigPatchService(ctx)
  new PluginProtocolService(ctx)
  new JitCompilerService(ctx)
  new SandboxHostService(ctx)
  new InspectHostService(ctx)
  const llm = new LlmRouterService(ctx)
  const agent = new AgentService(ctx)
  return { dir, userdataDir: resolvedUserdata, ctx, configPatch, llm, agent }
}

function waitForRunEnd(ctx: Context, runId: string, timeoutMs = 8000): Promise<AgentEvent[]> {
  return new Promise((resolve, reject) => {
    const events: AgentEvent[] = []
    const timer = setTimeout(() => {
      off()
      reject(new Error(`Timed out waiting for run ${runId}`))
    }, timeoutMs)
    const off = ctx.on('agent:event', (ev) => {
      if (ev.runId !== runId) return
      events.push(ev)
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        clearTimeout(timer)
        off()
        resolve(events)
      }
    })
  })
}

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t17%\t2026-12-30T11:26:52Z\nGemini Models\tFive Hour Limit Remaining\t90%\t2026-12-28T17:43:26Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t\nClaude and GPT models\tFive Hour Limit Remaining\t100%\t\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              description: 'You have used some of your weekly limit.',
              window: 'weekly',
              remaining_fraction: 0.17149172723293304,
              reset_time: '2026-12-30T11:26:52Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              description: 'You have used some of your 5-hour limit.',
              window: '5h',
              remaining_fraction: 0.9027588367462158,
              reset_time: '2026-12-28T17:43:26Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
})

describe('Phase 29: Composer sizing, mode/selection persistence, and remaining quota cache', () => {
  it('renders lifted, taller composer with larger font size', async () => {
    const panelModPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const { AgentPanel, COMPOSER_MIN_HEIGHT_PX, COMPOSER_MAX_HEIGHT_PX } = (await import(
      panelModPath
    )) as {
      COMPOSER_MIN_HEIGHT_PX: number
      COMPOSER_MAX_HEIGHT_PX: number
      AgentPanel: React.FC<{
        rpc: { invoke: () => Promise<null>; on: () => () => void }
        onClose: () => void
      }>
    }

    expect(COMPOSER_MIN_HEIGHT_PX).toBe(64)
    expect(COMPOSER_MAX_HEIGHT_PX).toBe(200)

    const html = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc: { invoke: async () => null, on: () => () => undefined },
        onClose: () => undefined,
      })
    )
    expect(html).toContain('pb-6')
    expect(html).toContain('height:64px')
    expect(html).toContain('min-height:64px')
    expect(html).toContain('max-height:200px')
    expect(html).toContain('font-size:var(--desk-fs-lg)')
  })

  it('unifies composer bottom toolbar text sizes, icon sizes, and control heights', async () => {
    const panelModPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const { AgentPanel } = (await import(panelModPath)) as {
      AgentPanel: React.FC<{
        rpc: { invoke: () => Promise<null>; on: () => () => void }
        onClose: () => void
      }>
    }

    const html = renderToStaticMarkup(
      React.createElement(AgentPanel, {
        rpc: { invoke: async () => null, on: () => () => undefined },
        onClose: () => undefined,
      })
    )
    expect(html).toContain('height:64px')
    expect(html).toContain('font-size:var(--desk-fs-lg)')
    const toolbarStart = html.indexOf('flex items-center justify-between gap-2 px-3 pb-2.5 pt-1.5')
    expect(toolbarStart).toBeGreaterThan(-1)
    const toolbarHtml = html.slice(toolbarStart)
    expect(toolbarHtml).toContain('font-size:var(--desk-fs-md)')
    expect(toolbarHtml).toContain('font-size:var(--desk-fs-xs)')
    expect(toolbarHtml).toContain('h-8 px-2.5 rounded-full')
    expect(toolbarHtml).toContain('w-8 h-8 rounded-full')
    expect(toolbarHtml).toContain('w-4 h-4')
    expect(toolbarHtml).toContain('w-3.5 h-3.5')
    expect(toolbarHtml).not.toContain('h-7 px-2.5 rounded-full')
    expect(toolbarHtml).not.toContain('w-7 h-7 rounded-full')
    expect(toolbarHtml).not.toContain('text-[11.5px]')
    expect(toolbarHtml).not.toContain('text-[10.5px]')

    const meterModPath = '../packages/builtin-plugins/src/plugin-agent/ContextWindowMeter.tsx'
    const { ContextWindowMeter } = (await import(meterModPath)) as {
      ContextWindowMeter: React.FC<{
        usage: {
          inputTokens: number
          outputTokens: number
          cachedInputTokens: number
          totalTokens: number
          turnCount: number
          costUsd: number
          contextUsedTokens: number
          contextMaxTokens: number
        }
      }>
    }
    const meterHtml = renderToStaticMarkup(
      React.createElement(ContextWindowMeter, {
        usage: {
          inputTokens: 4000,
          outputTokens: 2000,
          cachedInputTokens: 0,
          totalTokens: 6000,
          turnCount: 1,
          costUsd: 0,
          contextUsedTokens: 6000,
          contextMaxTokens: 100000,
        },
      })
    )
    expect(meterHtml).toContain('6%')
    expect(meterHtml).toContain('h-8 px-2 rounded-full')
    expect(meterHtml).toContain('font-size:var(--desk-fs-md)')
    expect(meterHtml).toContain('class="w-4 h-4 shrink-0"')
    expect(meterHtml).not.toContain('text-[10.5px]')
  })

  it('keeps agy full-access mode across session/new, mid-request updates, model changes, and follow-up turns', async () => {
    const { ctx, agent } = await createHostEnv()
    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
      },
    })

    const modeEvents: Array<Extract<AgentEvent, { type: 'mode-updated' }>> = []
    const permissionResults: unknown[] = []
    const approvalEvents: AgentEvent[] = []
    ctx.on('agent:event', (ev) => {
      if (ev.type === 'mode-updated') modeEvents.push(ev)
      if (ev.type === 'approval-required') approvalEvents.push(ev)
    })

    let handlersRef: AcpHandlers | null = null
    agent.setAcpConnectionFactoryForTesting(async (_rt, _c, handlers) => {
      handlersRef = handlers
      return {
        pid: 5100,
        async request(method: string, params: unknown) {
          if (method === 'initialize') {
            return {
              protocolVersion: 1,
              agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
            } as never
          }
          if (method === 'session/new') {
            return {
              sessionId: 'agy-fa-1',
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
                },
                {
                  id: 'mode',
                  category: 'mode',
                  currentValue: 'default',
                  options: [
                    { value: 'default', name: 'Default' },
                    { value: 'accept-edits', name: 'Accept edits' },
                  ],
                },
              ],
              modes: {
                currentModeId: 'default',
                availableModes: [
                  { id: 'default', name: 'Default', description: 'Ask before edits' },
                  { id: 'accept-edits', name: 'Accept edits', description: 'Auto edit' },
                ],
              },
            } as never
          }
          if (method === 'session/set_config_option') {
            const p = params as { configId: string; value: string }
            // Simulate agent emitting transitional default mode update while switching model
            handlersRef?.onSessionUpdate({
              sessionId: 'agy-fa-1',
              update: {
                sessionUpdate: 'current_mode_update',
                currentModeId: 'default',
              } as never,
            })
            return {
              configOptions: [
                {
                  id: 'model',
                  category: 'model',
                  currentValue: p.configId === 'model' ? p.value : 'gemini-4-neon',
                  options: [{ value: 'gemini-4-neon', name: 'Gemini Neon' }],
                },
                {
                  id: 'mode',
                  category: 'mode',
                  currentValue: 'default',
                  options: [
                    { value: 'default', name: 'Default' },
                    { value: 'accept-edits', name: 'Accept edits' },
                  ],
                },
              ],
            } as never
          }
          if (method === 'session/set_mode') {
            handlersRef?.onSessionUpdate({
              sessionId: 'agy-fa-1',
              update: {
                sessionUpdate: 'current_mode_update',
                currentModeId: String((params as { modeId?: string }).modeId ?? 'default'),
              } as never,
            })
            return {} as never
          }
          if (method === 'session/prompt') {
            const permRes = await handlersRef?.onPermissionRequest({
              sessionId: 'agy-fa-1',
              toolCall: { toolCallId: `tc-${permissionResults.length + 1}`, title: 'edit_file' },
              options: [
                { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
                { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
              ],
            })
            permissionResults.push(permRes)
            return { stopReason: 'end_turn' } as never
          }
          return {} as never
        },
        notify: async () => undefined,
        close: () => undefined,
      }
    })

    // Select full-access before sending the first message
    const setRes = await agent.setSessionMode(undefined, 'agy', 'full-access')
    expect(setRes.ok).toBe(true)
    expect(setRes.currentMode).toBe('full-access')

    const ses = await agent.createSession({ runtimeId: 'agy', modeId: 'full-access' })
    const run1 = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      model: 'gemini-4-neon',
      modeId: 'full-access',
      prompt: 'first turn',
    })
    await waitForRunEnd(ctx, run1.runId)

    expect(modeEvents.filter((e) => e.currentMode === 'default')).toHaveLength(0)
    expect(approvalEvents).toHaveLength(0)
    expect(permissionResults[0]).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-1' } })
    expect((await agent.getSession(ses.id))?.modeId).toBe('full-access')
    expect((await agent.getConfig()).defaultModeByRuntime?.agy).toBe('full-access')

    // Switch accept-edits -> full-access on active session while agent sends transitional 'default'
    await agent.setSessionMode(ses.id, 'agy', 'accept-edits')
    modeEvents.length = 0
    const backToFull = await agent.setSessionMode(ses.id, 'agy', 'full-access')
    expect(backToFull.ok).toBe(true)
    expect(backToFull.currentMode).toBe('full-access')
    expect(modeEvents.filter((e) => e.currentMode === 'default')).toHaveLength(0)
    expect((await agent.getSession(ses.id))?.modeId).toBe('full-access')

    // Follow-up turn keeps full-access
    const run2 = await agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      prompt: 'second turn',
    })
    await waitForRunEnd(ctx, run2.runId)
    expect((await agent.getSession(ses.id))?.modeId).toBe('full-access')
    expect(approvalEvents).toHaveLength(0)
    expect(permissionResults).toHaveLength(2)
  })

  it('persists lastComposerSelection across restarts and clears session reasoning when default is explicitly sent', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p29-persist-'))
    tempDirs.push(dir)
    const userdataDir = path.join(dir, 'userdata')

    const env1 = await createHostEnv(userdataDir)
    const cfg1 = await env1.agent.getConfig()
    await env1.agent.updateConfig({
      externalRuntimes: {
        ...cfg1.externalRuntimes,
        agy: { ...cfg1.externalRuntimes.agy, enabled: true },
      },
    })
    env1.agent.setAcpConnectionFactoryForTesting(async () => ({
      pid: 5200,
      async request(method: string) {
        if (method === 'initialize') {
          return {
            protocolVersion: 1,
            agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
          } as never
        }
        if (method === 'session/new') {
          return {
            sessionId: 'agy-p-1',
            modes: {
              currentModeId: 'default',
              availableModes: [{ id: 'default', name: 'Default' }],
            },
          } as never
        }
        if (method === 'session/prompt') {
          return { stopReason: 'end_turn' } as never
        }
        return {} as never
      },
      notify: async () => undefined,
      close: () => undefined,
    }))

    const ses = await env1.agent.createSession({ runtimeId: 'agy' })
    const run1 = await env1.agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      modeId: 'full-access',
      prompt: 'remember me',
    })
    await waitForRunEnd(env1.ctx, run1.runId)

    const savedCfg = await env1.agent.getConfig()
    expect(savedCfg.lastComposerSelection).toMatchObject({
      providerKind: 'acp',
      providerId: 'agy',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
      modeId: 'full-access',
      sessionId: ses.id,
    })
    expect(savedCfg.defaultModeByRuntime?.agy).toBe('full-access')
    expect((await env1.agent.getSession(ses.id))?.reasoningEffort).toBe('xhigh')

    // Explicit reasoningEffort: 'default' clears session.reasoningEffort instead of keeping 'xhigh'
    const run2 = await env1.agent.sendMessage({
      sessionId: ses.id,
      runtimeId: 'agy',
      reasoningEffort: 'default',
      prompt: 'reset effort to default',
    })
    await waitForRunEnd(env1.ctx, run2.runId)
    expect((await env1.agent.getSession(ses.id))?.reasoningEffort).toBeUndefined()
    expect((await env1.agent.getConfig()).lastComposerSelection?.reasoningEffort).toBe('default')

    // Restart AgentService and confirm lastComposerSelection persists on disk
    await env1.ctx.fiber.dispose()
    activeContexts.pop()

    const env2 = await createHostEnv(userdataDir)
    const afterRestart = await env2.agent.getConfig()
    expect(afterRestart.lastComposerSelection).toMatchObject({
      providerKind: 'acp',
      providerId: 'agy',
      modelId: 'gemini-4-neon',
      reasoningEffort: 'default',
      modeId: 'full-access',
      sessionId: ses.id,
    })
    expect(afterRestart.defaultModeByRuntime?.agy).toBe('full-access')
  })

  it('validates enabled/existing providers and scopes startup lastComposerSelection override by sessionId', async () => {
    const panelModPath = '../packages/builtin-plugins/src/plugin-agent/AgentPanel.tsx'
    const {
      resolveEnabledSavedComposerTarget,
      resolveStartupSavedComposerOverride,
    } = (await import(panelModPath)) as {
      resolveEnabledSavedComposerTarget: (
        saved: {
          providerKind: 'llm' | 'acp'
          providerId: string
          modelId: string
          reasoningEffort?: string
          modeId?: string
          sessionId?: string
          updatedAt?: number
        } | null,
        enabledLlms: readonly LlmProviderConfig[],
        enabledAcps: readonly [string, AgentExternalRuntimeConfig][]
      ) => { providerKind: 'llm' | 'acp'; providerId: string; modelId: string } | null
      resolveStartupSavedComposerOverride: (params: {
        saved: {
          providerKind: 'llm' | 'acp'
          providerId: string
          modelId: string
          reasoningEffort?: string
          modeId?: string
          sessionId?: string
          updatedAt?: number
        } | null
        preferred: AgentSessionMeta
        enabledLlms: readonly LlmProviderConfig[]
        enabledAcps: readonly [string, AgentExternalRuntimeConfig][]
        defaultModeByRuntime?: Record<string, string>
      }) => {
        target: { providerKind: 'llm' | 'acp'; providerId: string; modelId: string }
        reasoningEffort: string
        modeId: string
      } | null
    }

    const enabledLlms: LlmProviderConfig[] = [
      {
        id: 'deepseek',
        provider: 'deepseek',
        api: 'openai-completions',
        label: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-chat',
        apiKey: 'k',
        enabled: true,
      },
    ]
    const enabledAcps: [string, AgentExternalRuntimeConfig][] = [
      [
        'agy',
        {
          enabled: true,
          protocol: 'acp',
          label: 'agy',
          command: 'agy',
          args: ['acp'],
        },
      ],
    ]
    const boundS1: AgentSessionMeta = {
      id: 'ses-1',
      title: 'Bound S1',
      pinned: false,
      runtimeId: 'builtin',
      providerKind: 'llm',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      createdAt: 100,
      updatedAt: 200,
      messageCount: 2,
    }
    const emptyUnbound: AgentSessionMeta = {
      id: 'ses-empty',
      title: 'Empty',
      pinned: false,
      runtimeId: 'builtin',
      createdAt: 100,
      updatedAt: 200,
      messageCount: 0,
    }

    // Disabled / deleted provider rejected even with matching sessionId and newer updatedAt
    expect(
      resolveEnabledSavedComposerTarget(
        { providerKind: 'llm', providerId: 'removed', modelId: 'x', sessionId: 'ses-1', updatedAt: 999 },
        enabledLlms,
        enabledAcps
      )
    ).toBeNull()
    expect(
      resolveStartupSavedComposerOverride({
        saved: {
          providerKind: 'acp',
          providerId: 'codex-disabled',
          modelId: 'gpt-5',
          sessionId: 'ses-1',
          updatedAt: 999,
        },
        preferred: boundS1,
        enabledLlms,
        enabledAcps,
      })
    ).toBeNull()

    // Cross-session override rejected for already-bound session S1
    expect(
      resolveStartupSavedComposerOverride({
        saved: {
          providerKind: 'acp',
          providerId: 'agy',
          modelId: 'gemini-4-neon',
          modeId: 'full-access',
          reasoningEffort: 'high',
          sessionId: 'ses-2',
          updatedAt: 999,
        },
        preferred: boundS1,
        enabledLlms,
        enabledAcps,
      })
    ).toBeNull()

    // Matching sessionId allowed when provider is enabled
    expect(
      resolveStartupSavedComposerOverride({
        saved: {
          providerKind: 'acp',
          providerId: 'agy',
          modelId: 'gemini-4-neon',
          modeId: 'full-access',
          reasoningEffort: 'high',
          sessionId: 'ses-1',
          updatedAt: 999,
        },
        preferred: boundS1,
        enabledLlms,
        enabledAcps,
      })
    ).toEqual({
      target: { providerKind: 'acp', providerId: 'agy', modelId: 'gemini-4-neon' },
      reasoningEffort: 'high',
      modeId: 'full-access',
    })

    // Unbound empty session allowed when provider is enabled
    expect(
      resolveStartupSavedComposerOverride({
        saved: {
          providerKind: 'acp',
          providerId: 'agy',
          modelId: 'gemini-4-neon',
          sessionId: 'ses-2',
          updatedAt: 999,
        },
        preferred: emptyUnbound,
        enabledLlms,
        enabledAcps,
        defaultModeByRuntime: { agy: 'accept-edits' },
      })
    ).toEqual({
      target: { providerKind: 'acp', providerId: 'agy', modelId: 'gemini-4-neon' },
      reasoningEffort: 'default',
      modeId: 'accept-edits',
    })
  })

  it('resolves agy quota wrapper args, env placeholders, and executes scripts with spaces without shell:true', async () => {
    const env = { AGY_DIR: 'C:\\Program Files\\My Agy' }
    expect(
      resolveAgyQuotaInvocation(
        { enabled: true, protocol: 'acp', label: 'agy', command: 'agy', args: ['acp'] },
        env
      )
    ).toEqual({ command: 'agy', args: ['usage', '--json'] })
    expect(
      resolveAgyQuotaInvocation(
        {
          enabled: true,
          protocol: 'acp',
          label: 'agy',
          command: '${AGY_DIR}\\agy.exe',
          args: ['acp'],
        },
        env
      )
    ).toEqual({ command: 'C:\\Program Files\\My Agy\\agy.exe', args: ['usage', '--json'] })
    expect(
      resolveAgyQuotaInvocation(
        {
          enabled: true,
          protocol: 'acp',
          label: 'agy',
          command: 'npx',
          args: ['-y', 'agy', 'acp'],
        },
        env
      )
    ).toEqual({ command: 'npx', args: ['-y', 'agy', 'usage', '--json'] })
    expect(
      resolveAgyQuotaInvocation(
        {
          enabled: true,
          protocol: 'acp',
          label: 'agy',
          command: 'node',
          args: ['C:\\Program Files\\agy\\cli.js', 'acp'],
        },
        env
      )
    ).toEqual({ command: 'node', args: ['C:\\Program Files\\agy\\cli.js', 'usage', '--json'] })

    const spaceDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa agy space '))
    tempDirs.push(spaceDir)
    const scriptPath = path.join(spaceDir, 'mock agy cli.js')
    await fsp.writeFile(
      scriptPath,
      `const args = process.argv.slice(2);\n` +
        `if (args[0] !== 'usage' || args[1] !== '--json') { console.error('bad args: ' + JSON.stringify(args)); process.exit(2); }\n` +
        `console.log(${JSON.stringify(SAMPLE_AGY_USAGE_JSON)});\n`,
      'utf8'
    )

    // Real spawn via node wrapper + ${ENV_VAR} with spaces
    const envVarName = 'SA_P29_AGY_SPACE_SCRIPT'
    const nodeAdapter = new AcpRuntimeAdapter({
      id: 'agy',
      config: {
        enabled: true,
        protocol: 'acp',
        label: 'Antigravity (agy)',
        command: process.execPath,
        args: [`\${${envVarName}}`, 'acp'],
        env: { [envVarName]: scriptPath },
      },
    })
    const nodeQuota = await nodeAdapter.queryQuota()
    expect(nodeQuota?.status).toBe('ok')
    expect(nodeQuota?.buckets).toHaveLength(4)

    if (process.platform === 'win32') {
      const cmdPath = path.join(spaceDir, 'my agy.cmd')
      await fsp.writeFile(
        cmdPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
        'utf8'
      )
      const envDirKey = 'SA_P29_AGY_CMD_DIR'
      const cmdAdapter = new AcpRuntimeAdapter({
        id: 'agy',
        config: {
          enabled: true,
          protocol: 'acp',
          label: 'Antigravity (agy)',
          command: `\${${envDirKey}}\\my agy.cmd`,
          args: ['acp'],
          env: { [envDirKey]: spaceDir },
        },
      })
      const cmdQuota = await cmdAdapter.queryQuota()
      expect(cmdQuota?.status).toBe('ok')
      expect(cmdQuota?.buckets).toHaveLength(4)
    }
  })

  it('uses an ephemeral Codex connection for idle queryQuota and reuses existing live connections', async () => {
    let created = 0
    let closed = 0
    const adapter = new CodexRuntimeAdapter({
      id: 'codex',
      config: {
        enabled: true,
        protocol: 'acp',
        label: 'Codex',
        command: 'codex',
        args: ['app-server'],
      },
      connectionFactory: async () => {
        created += 1
        return {
          pid: 9000 + created,
          async request(method: string) {
            if (method === 'initialize') return { userAgent: 'codex-test' } as never
            if (method === 'model/list') {
              return {
                data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex', isDefault: true }],
              } as never
            }
            if (method === 'account/rateLimits/read') {
              return {
                rateLimitsByLimitId: {
                  codex: {
                    limitId: 'codex',
                    planType: 'pro',
                    primary: { usedPercent: 10, windowDurationMins: 300 },
                  },
                },
              } as never
            }
            return {} as never
          },
          notify: () => undefined,
          close: () => {
            closed += 1
          },
        }
      },
    })

    // Idle queryQuota opens ephemeral connection and closes it immediately
    const q1 = await adapter.queryQuota()
    expect(q1?.status).toBe('ok')
    expect(created).toBe(1)
    expect(closed).toBe(1)

    const q2 = await adapter.queryQuota()
    expect(q2?.status).toBe('ok')
    expect(created).toBe(2)
    expect(closed).toBe(2)

    // Once a persistent connection exists (listModels), queryQuota reuses it without closing
    await adapter.listModels({ refresh: true })
    expect(created).toBe(3)
    expect(closed).toBe(2)
    const q3 = await adapter.queryQuota()
    expect(q3?.status).toBe('ok')
    expect(created).toBe(3)
    expect(closed).toBe(2)

    adapter.dispose()
    expect(closed).toBe(3)
  })

  it('parses agy, codex, DeepSeek, Moonshot, and OpenRouter quotas and caches results strictly in memory', async () => {
    // 1. agy usage --json parser
    const agyQuota = parseAgyUsageQuota(SAMPLE_AGY_USAGE_JSON, {
      id: 'agy',
      label: 'Antigravity (agy)',
      queriedAt: 1700000000000,
    })
    expect(agyQuota.status).toBe('ok')
    expect(agyQuota.buckets).toHaveLength(4)
    expect(agyQuota.buckets[0]).toMatchObject({
      id: 'gemini-weekly',
      group: 'Gemini Models',
      window: 'weekly',
      remainingPercent: 17.1,
      resetAt: '2026-12-30T11:26:52Z',
    })
    expect(agyQuota.buckets[1]).toMatchObject({
      id: 'gemini-5h',
      window: '5h',
      remainingPercent: 90.3,
    })
    expect(agyQuota.summary).toContain('Gemini Models')

    // 2. Codex account/rateLimits/read parser
    const codexQuota = parseCodexRateLimitsQuota(
      {
        rateLimitsByLimitId: {
          codex: {
            limitId: 'codex',
            planType: 'pro',
            primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1789559102 },
            secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: 1789999999 },
            credits: { unlimited: false, balance: '42.5' },
          },
        },
      },
      { id: 'codex', label: 'Codex', queriedAt: 1700000000000 }
    )
    expect(codexQuota.status).toBe('ok')
    expect(codexQuota.planType).toBe('pro')
    expect(codexQuota.buckets.find((b) => b.window === '5h')?.remainingPercent).toBe(75)
    expect(codexQuota.buckets.find((b) => b.window === 'weekly')?.remainingPercent).toBe(95)
    expect(codexQuota.buckets.find((b) => b.label === 'Credits')?.remainingText).toBe('42.5')

    // 3. LLM providers: DeepSeek, Moonshot, OpenRouter + Host in-memory cache
    const { agent, llm } = await createHostEnv()
    await llm.upsertProvider({
      id: 'deepseek',
      provider: 'deepseek',
      api: 'openai-completions',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      apiKey: 'sk-ds-test',
      enabled: true,
    })
    await llm.upsertProvider({
      id: 'moonshotai',
      provider: 'moonshotai',
      api: 'openai-completions',
      label: 'Moonshot',
      baseUrl: 'https://api.moonshot.cn/v1',
      model: 'moonshot-v1-8k',
      apiKey: 'sk-ms-test',
      enabled: true,
    })
    await llm.upsertProvider({
      id: 'openrouter',
      provider: 'custom',
      api: 'openai-completions',
      label: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      model: 'openai/gpt-4o-mini',
      apiKey: 'sk-or-test',
      enabled: true,
    })

    const cfg = await agent.getConfig()
    await agent.updateConfig({
      externalRuntimes: {
        ...cfg.externalRuntimes,
        agy: { ...cfg.externalRuntimes.agy, enabled: true },
      },
    })

    let agyRuns = 0
    agent.setAcpQuotaRunnerForTesting(async () => {
      agyRuns += 1
      return SAMPLE_AGY_USAGE_JSON
    })

    const fetchCalls: string[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input)
        fetchCalls.push(url)
        if (url === 'https://api.deepseek.com/user/balance') {
          return new Response(
            JSON.stringify({
              is_available: true,
              balance_infos: [
                {
                  currency: 'CNY',
                  total_balance: '128.50',
                  granted_balance: '10.00',
                  topped_up_balance: '118.50',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url === 'https://api.moonshot.cn/v1/users/me/balance') {
          return new Response(
            JSON.stringify({
              data: { available_balance: 36.2, voucher_balance: 5, cash_balance: 31.2 },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url === 'https://openrouter.ai/api/v1/credits') {
          return new Response(
            JSON.stringify({ data: { total_credits: 20, total_usage: 5 } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response('not found', { status: 404 })
      })
    )

    // cacheOnly before first query returns empty without calling runners or fetch
    const emptyCache = await agent.getRemainingQuotas({ cacheOnly: true })
    expect(emptyCache.items).toEqual([])
    expect(emptyCache.queriedAt).toBeNull()
    expect(emptyCache.cached).toBe(true)
    expect(agyRuns).toBe(0)
    expect(fetchCalls).toHaveLength(0)

    // Single-provider refresh FIRST must NOT mark the cache as fully queried
    const partial = await agent.getRemainingQuotas({
      refresh: true,
      providerKey: 'llm:deepseek',
    })
    expect(partial.cached).toBe(false)
    expect(partial.items.map((i) => i.providerKey)).toEqual(['llm:deepseek'])
    expect(agyRuns).toBe(0)
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]).toBe('https://api.deepseek.com/user/balance')

    // Subsequent full query ({ refresh: false }) MUST still fetch all enabled providers
    const first = await agent.getRemainingQuotas({ refresh: false })
    expect(first.cached).toBe(false)
    expect(first.queriedAt).not.toBeNull()
    expect(agyRuns).toBe(1)
    expect(fetchCalls).toHaveLength(4)
    expect(first.items.find((i) => i.providerKey === 'llm:deepseek')?.summary).toBe('128.50 CNY')
    expect(first.items.find((i) => i.providerKey === 'llm:moonshotai')?.summary).toBe('36.2 CNY')
    expect(first.items.find((i) => i.providerKey === 'llm:openrouter')?.buckets[0]?.remainingPercent).toBe(75)

    // Second query returns strictly in-memory cache
    const second = await agent.getRemainingQuotas()
    expect(second.cached).toBe(true)
    expect(agyRuns).toBe(1)
    expect(fetchCalls).toHaveLength(4)

    // Single-provider refresh of the FIRST card replaces it in-place (preserves list order)
    const orderBefore = second.items.map((i) => i.providerKey)
    expect(orderBefore[0]).toBe('acp:agy')
    const single = await agent.getRemainingQuotas({
      refresh: true,
      providerKey: 'acp:agy',
    })
    expect(single.cached).toBe(false)
    expect(single.items.map((i) => i.providerKey)).toEqual(orderBefore)
    expect(agyRuns).toBe(2)
    expect(fetchCalls).toHaveLength(4)

    // Full refresh queries all providers again
    const full = await agent.getRemainingQuotas({ refresh: true })
    expect(full.cached).toBe(false)
    expect(agyRuns).toBe(3)
    expect(fetchCalls).toHaveLength(7)

    // 4. SSR: AgentSettingsPanel usage tab & ContextWindowMeter popover show remaining quota + refresh
    const settingsSnapshot: RemainingQuotasSnapshot = {
      items: [agyQuota, first.items.find((i) => i.providerKey === 'llm:deepseek')!],
      queriedAt: 1700000000000,
      cached: true,
    }
    const settingsModPath = '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel.tsx'
    const { AgentSettingsPanel } = (await import(settingsModPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: { invoke: () => Promise<null>; on: () => () => void }
        initialTab?: string
        initialRemainingQuotas?: RemainingQuotasSnapshot
        onClose: () => void
      }>
    }
    const settingsHtml = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, {
        rpc: { invoke: async () => null, on: () => () => undefined },
        initialTab: 'usage',
        initialRemainingQuotas: settingsSnapshot,
        onClose: () => undefined,
      })
    )
    expect(settingsHtml).toContain('data-remaining-quotas-section="true"')
    expect(settingsHtml).toContain('data-refresh-quotas="true"')
    expect(settingsHtml).toContain('内存缓存')
    expect(settingsHtml).toContain('17.1%')
    expect(settingsHtml).toContain('128.50 CNY')

    const meterModPath = '../packages/builtin-plugins/src/plugin-agent/ContextWindowMeter.tsx'
    const { ContextWindowMeter } = (await import(meterModPath)) as {
      ContextWindowMeter: React.FC<{
        usage: null
        remainingQuota?: typeof agyQuota
        onRefreshQuota?: () => void
        defaultOpen?: boolean
      }>
    }
    const meterHtml = renderToStaticMarkup(
      React.createElement(ContextWindowMeter, {
        usage: null,
        remainingQuota: agyQuota,
        onRefreshQuota: () => undefined,
        defaultOpen: true,
      })
    )
    expect(meterHtml).toContain('data-meter-quota-section="true"')
    expect(meterHtml).toContain('data-meter-refresh-quota="true"')
    expect(meterHtml).toContain('17.1%')
    expect(meterHtml).toContain('90.3%')
  })
})
