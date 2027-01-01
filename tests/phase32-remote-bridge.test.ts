import React from 'react'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { Context } from '@deepseek-ai/cordis'
import {
  ConfigPatchService,
  EdgeDockManagerService,
  InspectHostService,
  IpcGatewayService,
  JitCompilerService,
  NotificationCenterService,
  PluginProtocolService,
  SandboxHostService,
  type HostRuntimeDeps,
  type LlmServiceContract,
} from '@superagent/host-kernel'
import {
  AgentRouterService,
  AgentService,
  EVENT_BUDGET_BYTES,
  RemoteBridgeService,
  StreamEventCoalescer,
  trimAgentEventForRemote,
  trimMessageForRemote,
  trimToolCallForRemote,
} from '@superagent/builtin-plugins/host'
import { buildQrSvgPath } from '../packages/builtin-plugins/src/plugin-remote-bridge/qr-svg'
import { dispatchRemoteRpc } from '../packages/builtin-plugins/src/plugin-remote-bridge/acl'
import * as timelineProjectorMod from '../packages/builtin-plugins/src/plugin-remote-bridge/timeline-projector'
import { buildConversationTurns } from '../packages/builtin-plugins/src/plugin-agent/conversation-model'
import { AgentSessionStore } from '../packages/builtin-plugins/src/plugin-agent/session-store'
import {
  RemoteClient,
  type WebSocketLike,
} from '@superagent/remote-client'
import type { TimelineFetchResult } from '@superagent/remote-protocol'
import {
  startNodeRelayServer,
  type NodeRelayServer,
} from '@superagent/remote-relay'
import {
  REMOTE_PERMISSION_PRESETS,
  type AgentEvent,
  type AgentSessionMessage,
  type AgentToolCallRecord,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmStreamCallbacks,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []
const activeRelays: NodeRelayServer[] = []
const activeClients: RemoteClient[] = []

function nodeWsFactory(url: string): WebSocketLike {
  const ws = new WebSocket(url)
  const adapter: WebSocketLike = {
    get readyState() {
      return ws.readyState
    },
    send(data) {
      if (typeof data === 'string') ws.send(data)
      else ws.send(data, { binary: true })
    },
    close(code, reason) {
      ws.close(code, reason)
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
  }
  ws.on('open', () => adapter.onopen?.())
  ws.on('message', (data, isBinary) => {
    adapter.onmessage?.({
      data: isBinary
        ? data instanceof Uint8Array
          ? data
          : new Uint8Array(data as ArrayBuffer)
        : data.toString('utf8'),
    })
  })
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }))
  ws.on('error', (err) => adapter.onerror?.(err))
  return adapter
}

afterEach(async () => {
  while (activeClients.length > 0) {
    activeClients.pop()!.disconnect()
  }
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (activeRelays.length > 0) {
    await activeRelays.pop()!.close().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createHostEnv() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p32-bridge-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await Promise.all([
    fsp.mkdir(userdataDir, { recursive: true }),
    fsp.mkdir(sharedRuntimeDir, { recursive: true }),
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
  new EdgeDockManagerService(ctx)
  new NotificationCenterService(ctx)

  const sendCalls: string[] = []
  const llm: LlmServiceContract = {
    chat: async () => 'ok',
    chatStream: async (req: LlmChatStreamRequest, cb: LlmStreamCallbacks): Promise<LlmChatStreamResult> => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''
      sendCalls.push(String(lastUser))
      cb.onDelta?.(`Echo: ${lastUser}`)
      return { content: `Echo: ${lastUser}`, toolCalls: [], finishReason: 'stop' }
    },
    listProviders: () => [
      {
        id: 'mock-llm',
        provider: 'custom',
        label: 'Mock LLM',
        baseUrl: 'https://mock.test/v1',
        model: 'mock-1',
        apiKey: 'SUPER_SECRET_API_KEY_MUST_NOT_LEAK',
        hasApiKey: true,
        enabled: true,
      },
    ],
    getActiveProvider: () => null,
    setActiveProvider: async (id) => ({
      id,
      provider: 'custom',
      label: id,
      baseUrl: 'https://mock.test/v1',
      model: 'mock-1',
      hasApiKey: false,
    }),
    upsertProvider: async (c) => ({ ...c, hasApiKey: false }),
    deleteProvider: async () => true,
    discoverModels: async () => ({ models: [], source: 'catalog' }),
    listProviderModels: async () => ({ models: [{ id: 'mock-1', label: 'Mock 1' }], source: 'catalog' }),
  }
  ctx.provide('llm', llm)

  const agent = new AgentService(ctx)
  const router = new AgentRouterService(ctx)
  const bridge = new RemoteBridgeService(ctx)

  return { ctx, userdataDir, agent, router, bridge, sendCalls }
}

describe('Phase 32.2 — RemoteBridgeService, ACL, Directory, Timeline & UI', () => {
  it('defaults to disabled loopback, rejects browser Origin, manages invites, and revokes devices with 4001', async () => {
    const { bridge, userdataDir } = await createHostEnv()

    const initial = await bridge.getStatus()
    expect(initial.enabled).toBe(false)
    expect(initial.listenHost).toBe('127.0.0.1')
    expect(initial.running).toBe(false)

    // Enable on ephemeral port
    const st = await bridge.updateConfig({ enabled: true, listenHost: '127.0.0.1', port: 0 })
    expect(st.running).toBe(true)
    expect(st.boundPort).toBeGreaterThan(0)

    // Untrusted browser Origin rejected with 403
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${st.boundPort}`, {
          origin: 'https://evil.example.com',
        })
        ws.once('open', () => {
          ws.close()
          resolve()
        })
        ws.once('error', reject)
      })
    ).rejects.toThrow(/403/)

    // Capacitor localhost Origin allowed
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${st.boundPort}`, {
        origin: 'https://localhost',
      })
      ws.once('open', () => {
        ws.close()
        resolve()
      })
      ws.once('error', reject)
    })

    // Max 5 active invites
    const invites = []
    for (let i = 0; i < 5; i += 1) {
      invites.push(await bridge.createPairingInvite({ preset: 'standard' }))
    }
    await expect(bridge.createPairingInvite({ preset: 'standard' })).rejects.toThrow(/5/)
    expect(bridge.cancelPairingInvite(invites[4].inviteId)).toBe(true)

    // Persistence file created on startup
    const filesBefore = await fsp.readdir(path.join(userdataDir, 'remote'))
    expect(filesBefore).toContain('host-keypair.json')

    // Pair with invite[0]
    const client = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(client)
    const profile = await client.pairFromUri(invites[0].uri, {
      deviceName: 'Pixel 9',
      platform: 'android',
    })
    expect(profile.permissions).toEqual([...REMOTE_PERMISSION_PRESETS.standard])
    expect(profile.permissions).not.toContain('desktop.control')
    const filesAfter = await fsp.readdir(path.join(userdataDir, 'remote'))
    expect(filesAfter).toContain('devices.json')

    // Reusing consumed invite must fail
    const client2 = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(client2)
    await expect(client2.pairFromUri(invites[0].uri)).rejects.toThrow(/used/i)

    // Revoking device disconnects live client with 4001 & blocks reconnect
    const states: string[] = []
    client.onStateChange((s) => states.push(s.state))
    expect(await bridge.revokeDevice(profile.deviceId)).toBe(true)
    await new Promise((r) => setTimeout(r, 80))
    expect(states).toContain('revoked')
    await expect(client.connect(profile.hostId)).rejects.toThrow(/revoked/i)
    // Local device keypair must NOT be auto-deleted on rejection
    expect(await client.storage.getDeviceKeyPair(profile.hostId)).not.toBeNull()
  })

  it('aggregates workspaces, multi-agent tabs, and router 3-category sessions; enforces ACL allow/deny and hides secrets', async () => {
    const relay = await startNodeRelayServer({ host: '127.0.0.1', port: 0 })
    activeRelays.push(relay)
    const { ctx, agent, router, bridge } = await createHostEnv()

    const ws = await agent.createWorkspace({ name: 'Alpha Workspace' })
    const grp = await agent.createSessionGroup({
      title: 'Multi Tab Group',
      workspaceId: ws.id,
      agents: [
        { runtimeId: 'builtin', tabLabel: 'Tab-A' },
        { runtimeId: 'builtin', tabLabel: 'Tab-B' },
      ],
    })
    expect(grp.ok).toBe(true)
    const tabBId = grp.sessions![1].id
    await agent.archiveAgentTab(tabBId)

    // Router sessions: primary + background triggered + archived
    const r = await router.createRouter({
      name: 'Ops Router',
      scope: { mode: 'explicit', workspaceIds: [ws.id] },
    })
    const primary = await agent.createSession({
      title: 'Ops Primary',
      sessionKind: 'router',
      routerId: r.id,
    })
    await router.updateRouter(r.id, { persistentSessionId: primary.id })
    const bgRun = await agent.createSession({
      title: 'Ops Trigger Run',
      sessionKind: 'router',
      routerId: r.id,
    })
    await agent.archiveSession(bgRun.id, true)

    // Create a notification with focus-session action
    const notifRes = ctx.notifications.notify({
      routerId: r.id,
      title: 'CI Done',
      message: 'All green',
      displayMode: 'persistent',
      actions: [{ label: 'Open Session', kind: 'focus-session', sessionId: grp.sessions![0].id }],
    })

    // Enable bridge with both direct + relay
    await bridge.updateConfig({
      enabled: true,
      listenHost: '127.0.0.1',
      port: 0,
      relay: { enabled: true, url: relay.url },
    })
    await new Promise((res) => setTimeout(res, 150))

    // Pair standard client over direct
    const stdInvite = await bridge.createPairingInvite({ preset: 'standard' })
    const stdClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(stdClient)
    await stdClient.pairFromUri(stdInvite.uri)

    // Directory snapshot aggregates all three categories
    const snap = await stdClient.fetchDirectory()
    expect(snap.workspaces.some((w) => w.id === ws.id)).toBe(true)
    const foundGrp = snap.sessionGroups.find((g) => g.groupId === grp.groupId)
    expect(foundGrp).toBeDefined()
    expect(foundGrp!.activeTabs).toHaveLength(1)
    expect(foundGrp!.archivedTabs).toHaveLength(1)

    const routerEntry = snap.routers.find((e) => e.summary.id === r.id)
    expect(routerEntry).toBeDefined()
    expect(routerEntry!.primarySession?.id).toBe(primary.id)
    expect(routerEntry!.routerRunSessions.map((s) => s.id)).toContain(bgRun.id)
    expect(routerEntry!.managedWorkspaceIds).toContain(ws.id)

    // Providers endpoint strips apiKey
    const providers = await stdClient.invoke<Array<Record<string, unknown>>>('agent.listProviders')
    expect(providers[0].apiKey).toBeUndefined()
    expect(providers[0].hasApiKey).toBe(true)

    // Notification focus-session returns clientNavigation without stealing desktop focus
    const st = ctx.notifications.getState()
    const actionId = st.active.find((n) => n.id === notifRes.notificationId)!.actions[0].id
    const navRes = await stdClient.triggerNotificationAction(notifRes.notificationId, actionId)
    expect(navRes.ok).toBe(true)
    expect(navRes.clientNavigation).toEqual({
      kind: 'focus-session',
      sessionId: grp.sessions![0].id,
    })

    // Forbidden RPC blacklist
    for (const forbidden of [
      'config.getMerged',
      'wm.setMode',
      'os.listWindows',
      'sandbox.list',
      'explorer.listDir',
      'agent.updateConfig',
      'agent.pickFiles',
      'agent.pickDirectory',
      'agent.pickImages',
      'agent.createExternalMcpToken',
      'agent.setFocusedSession',
      'remoteBridge.listDevices',
      'bus.publish',
      'nonexistent.rpc',
    ]) {
      await expect(stdClient.invoke(forbidden)).rejects.toMatchObject({ code: 'FORBIDDEN_RPC' })
    }

    // Standard preset lacks sessions.delete
    await expect(
      stdClient.invoke('agent.deleteSession', { sessionId: grp.sessions![0].id })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // Independent remoteFocusedSessions does NOT overwrite desktop focusedSessionId
    agent.setFocusedSession(grp.sessions![0].id)
    await stdClient.setRemoteFocusedSession(primary.id)
    expect(bridge.remoteFocusedSessions.size).toBe(1)
    expect(Array.from(bridge.remoteFocusedSessions.values())[0]).toBe(primary.id)
    // Desktop focus check: verify agent.setFocusedSession was NOT overwritten via remote call
    const setFocusSpy = vi.spyOn(agent, 'setFocusedSession')
    await stdClient.setRemoteFocusedSession(ws.id)
    expect(setFocusSpy).not.toHaveBeenCalled()

    // Pair readonly client & verify permission trimming
    const roInvite = await bridge.createPairingInvite({ preset: 'readonly' })
    const roClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(roClient)
    await roClient.pairFromUri(roInvite.uri)
    await expect(
      roClient.sendMessage({ sessionId: grp.sessions![0].id, prompt: 'nope' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // Trim router.read off readonly device & verify directory hides routers
    const roDevId = roClient.getStatus().hostId
      ? (await bridge.listDevices()).find((d) => d.permissions.length === 4)!.deviceId
      : ''
    await bridge.updateDevicePermissions(roDevId, ['host.read', 'sessions.read'])
    const trimmed = await roClient.fetchDirectory()
    expect(trimmed.routers).toEqual([])
    expect(trimmed.notifications).toBeNull()

    // Emergency stop immediately closes server and disconnects active clients
    await bridge.emergencyStop()
    const afterStop = await bridge.getStatus()
    expect(afterStop.running).toBe(false)
    expect(afterStop.relay.status).toBe('disabled')
  })

  it('enforces timeline budget trimming, 48ms coalescing, clientMessageId idempotency, and settings tab SSR', async () => {
    const { agent, bridge, sendCalls } = await createHostEnv()
    await bridge.updateConfig({ enabled: true, listenHost: '127.0.0.1', port: 0 })

    const s = await agent.createSession({ title: 'Timeline Test' })
    const invite = await bridge.createPairingInvite({ preset: 'standard' })
    const client = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(client)
    await client.pairFromUri(invite.uri)

    // Idempotent sendMessage with same clientMessageId
    const [r1, r2] = await Promise.all([
      client.sendMessage({ sessionId: s.id, prompt: 'hello-idem', clientMessageId: 'cid-123' }),
      client.sendMessage({ sessionId: s.id, prompt: 'hello-idem', clientMessageId: 'cid-123' }),
    ])
    expect(r1.runId).toBe(r2.runId)
    expect(r2.deduplicated).toBe(true)
    await new Promise((r) => setTimeout(r, 80))
    expect(sendCalls).toEqual(['hello-idem'])

    // Timeline fetch returns behind then current
    const first = await client.fetchTimeline({ sessionId: s.id })
    expect(first.messages!.length).toBeGreaterThan(0)
    const second = await client.invoke<TimelineFetchResult>('timeline.fetch', {
      sessionId: s.id,
      cursor: client.timeline.getCursor(s.id),
    })
    expect(second.freshness).toBe('current')

    // Payload budget trimming (toolCall <= 64 KiB, message <= 256 KiB, data URL redacted)
    const hugeTool: AgentToolCallRecord = {
      id: 'tc-1',
      name: 'shell',
      source: 'builtin',
      risk: 'mutate',
      args: { cmd: 'cat big' },
      status: 'ok',
      result: 'Z'.repeat(120 * 1024),
    }
    const trimmedTc = trimToolCallForRemote(hugeTool)
    expect(trimmedTc.truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(trimmedTc), 'utf8')).toBeLessThanOrEqual(64 * 1024)

    const hugeMsg: AgentSessionMessage = {
      id: 'm-1',
      role: 'assistant',
      content: `${'X'.repeat(400 * 1024)} data:image/png;base64,${'A'.repeat(4096)}`,
      toolCalls: [hugeTool],
      createdAt: Date.now(),
    }
    const trimmedMsg = trimMessageForRemote(hugeMsg)
    expect(Buffer.byteLength(JSON.stringify(trimmedMsg), 'utf8')).toBeLessThanOrEqual(256 * 1024)
    expect(trimmedMsg.content).toContain('[truncated')
    expect(trimmedMsg.toolCalls![0].truncated).toBe(true)

    // 48ms streaming coalescer flushes deltas BEFORE lifecycle events
    const emitted: AgentEvent[] = []
    const coalescer = new StreamEventCoalescer((ev) => emitted.push(ev), 48)
    coalescer.push({ type: 'text-delta', sessionId: 's1', runId: 'r1', delta: 'He', ts: 1 })
    coalescer.push({ type: 'text-delta', sessionId: 's1', runId: 'r1', delta: 'llo', ts: 2 })
    expect(emitted).toHaveLength(0)
    coalescer.push({ type: 'run-done', sessionId: 's1', runId: 'r1', runtimeId: 'builtin', finalText: 'Hello', steps: 1, ts: 3 })
    expect(emitted.map((e) => e.type)).toEqual(['text-delta', 'run-done'])
    if (emitted[0].type === 'text-delta') expect(emitted[0].delta).toBe('Hello')
    coalescer.dispose()

    // QR SVG helper + RemoteBridgeSettingsTab SSR smoke
    const qr = buildQrSvgPath(invite.uri)
    expect(qr.size).toBeGreaterThan(20)
    expect(qr.pathD.startsWith('M')).toBe(true)

    const tabModPath = '../packages/builtin-plugins/src/plugin-remote-bridge/RemoteBridgeSettingsTab.tsx'
    const i18nModPath = '../packages/builtin-plugins/src/i18n.tsx'
    const [{ RemoteBridgeSettingsTab }, { I18nProvider }] = (await Promise.all([
      import(/* @vite-ignore */ tabModPath),
      import(/* @vite-ignore */ i18nModPath),
    ])) as [
      { RemoteBridgeSettingsTab: React.ComponentType<{ rpc: { invoke: () => Promise<unknown>; on: () => () => void } }> },
      { I18nProvider: React.ComponentType<{ locale: 'zh-CN'; children?: React.ReactNode }> },
    ]
    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        { locale: 'zh-CN' },
        React.createElement(RemoteBridgeSettingsTab, {
          rpc: {
            invoke: async () => null,
            on: () => () => undefined,
          },
        })
      )
    )
    expect(html).toContain('移动端连接')
  })

  it('blocks suggestFiles cwd escape, enforces cross-kind ACL & online unsubscription, trims live events, supports revokeSelf, and expires unauth sockets', async () => {
    const { ctx, userdataDir, agent, router, bridge } = await createHostEnv()
    const st = await bridge.updateConfig({ enabled: true, listenHost: '127.0.0.1', port: 0 })

    // Create a workspace WITH rootPath and a session WITHOUT workspaceId
    const realWsDir = path.join(userdataDir, 'ws-real')
    await fsp.mkdir(realWsDir, { recursive: true })
    await fsp.writeFile(path.join(realWsDir, 'allowed.txt'), 'ok', 'utf8')
    const secretDir = path.join(userdataDir, 'ws-secret')
    await fsp.mkdir(secretDir, { recursive: true })
    await fsp.writeFile(path.join(secretDir, 'host-secret.txt'), 'nope', 'utf8')

    const wsReal = await agent.createWorkspace({ name: 'Real WS', rootPath: realWsDir })
    const workerBound = await agent.createSession({ title: 'Bound Worker', workspaceId: wsReal.id })
    const workerUnbound = await agent.createSession({ title: 'Unbound Worker' })

    const r = await router.createRouter({
      name: 'Sec Router',
      scope: { mode: 'explicit', workspaceIds: [wsReal.id] },
    })
    const routerSession = await agent.createSession({
      title: 'Sec Router Main',
      sessionKind: 'router',
      routerId: r.id,
    })
    await router.updateRouter(r.id, { persistentSessionId: routerSession.id })

    // P0-4: suggestFiles strips cwd & returns empty for unbound session
    const stdInv = await bridge.createPairingInvite({ preset: 'standard' })
    const stdClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(stdClient)
    const stdProfile = await stdClient.pairFromUri(stdInv.uri)

    const suggestSpy = vi.spyOn(agent, 'suggestFiles')
    const unboundRes = await stdClient.invoke<{ entries: unknown[]; truncated?: boolean }>('agent.suggestFiles', {
      sessionId: workerUnbound.id,
      cwd: secretDir,
      query: '',
    })
    expect(unboundRes.entries).toEqual([])
    expect(unboundRes.truncated).toBe(false)
    expect(suggestSpy).not.toHaveBeenCalled()

    await stdClient.invoke('agent.suggestFiles', {
      sessionId: workerBound.id,
      cwd: secretDir,
      query: '',
    })
    expect(suggestSpy).toHaveBeenCalledTimes(1)
    expect((suggestSpy.mock.calls[0][0] as { cwd?: string }).cwd).toBeUndefined()
    suggestSpy.mockRestore()

    // P1-1: createWorkspace & updateWorkspace strip ownerRouterId and rootPath
    const createdWs = await stdClient.invoke<{ id: string; rootPath?: string; ownerRouterId?: string }>(
      'agent.createWorkspace',
      { name: 'Remote WS', rootPath: secretDir, ownerRouterId: r.id }
    )
    expect(createdWs.rootPath).toBeUndefined()
    expect(createdWs.ownerRouterId).toBeUndefined()

    const updatedWs = await stdClient.invoke<{ rootPath?: string; ownerRouterId?: string }>(
      'agent.updateWorkspace',
      { id: wsReal.id, patch: { name: 'Renamed WS', rootPath: secretDir, ownerRouterId: 'evil-router' } }
    )
    expect(updatedWs.rootPath).toBe(realWsDir)
    expect(updatedWs.ownerRouterId).toBeUndefined()

    // P1-1: notifications.triggerAction rejects send-to-router without router.operate & rejects javascript: URLs
    const notifJs = ctx.notifications.notify({
      routerId: r.id,
      title: 'Action Guard',
      message: 'Check ACL',
      displayMode: 'persistent',
      actions: [
        { label: 'Run Router', kind: 'send-to-router', prompt: 'hi' },
      ],
    })
    const notifState = ctx.notifications.getState()
    const sendRouterActionId = notifState.active.find((n) => n.id === notifJs.notificationId)!.actions[0].id

    const noRouterOpInv = await bridge.createPairingInvite({
      permissions: ['host.read', 'sessions.read', 'sessions.write', 'notifications.read', 'notifications.operate'],
    })
    const noRouterOpClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(noRouterOpClient)
    await noRouterOpClient.pairFromUri(noRouterOpInv.uri)
    await expect(
      noRouterOpClient.triggerNotificationAction(notifJs.notificationId, sendRouterActionId)
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // Verify javascript: URL rejected in acl.ts handler (even if injected bypassing schema)
    const fakeNotifId = 'notif_js_test'
    const origGetState = ctx.notifications.getState.bind(ctx.notifications)
    const getStateSpy = vi.spyOn(ctx.notifications, 'getState').mockImplementation(() => {
      const base = origGetState()
      return {
        ...base,
        active: [
          ...base.active,
          {
            id: fakeNotifId,
            routerId: r.id,
            title: 'Bad URL',
            message: 'Test',
            level: 'info',
            displayMode: 'persistent',
            status: 'active',
            read: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            actions: [{ id: 'act_js', label: 'Evil', kind: 'open-url', url: 'javascript:alert(1)' }],
          },
        ],
      }
    })
    await expect(
      noRouterOpClient.triggerNotificationAction(fakeNotifId, 'act_js')
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    getStateSpy.mockRestore()

    // P1-1: router.read + router.operate ONLY device can operate router sessions, not worker sessions
    const routerOnlyInv = await bridge.createPairingInvite({
      permissions: ['router.read', 'router.operate'],
    })
    const routerOnlyClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(routerOnlyClient)
    await routerOnlyClient.pairFromUri(routerOnlyInv.uri)

    await expect(
      routerOnlyClient.sendMessage({ sessionId: workerBound.id, prompt: 'forbidden' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      routerOnlyClient.invoke('agent.renameSession', { sessionId: workerBound.id, title: 'nope' })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(
      routerOnlyClient.invoke('agent.renameSession', { sessionId: routerSession.id, title: 'Router OK' })
    ).resolves.toMatchObject({ title: 'Router OK' })
    const sentToRouter = await routerOnlyClient.sendMessage({
      sessionId: routerSession.id,
      prompt: 'ping router',
    })
    expect(sentToRouter.runId).toBeTruthy()

    // P1-1: directory.subscribe requires read permissions (host.read alone denied)
    const hostOnlyInv = await bridge.createPairingInvite({ permissions: ['host.read'] })
    const hostOnlyClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(hostOnlyClient)
    await hostOnlyClient.pairFromUri(hostOnlyInv.uri)
    await expect(hostOnlyClient.invoke('directory.subscribe')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })

    // P1-1: deleteSession on router requires BOTH sessions.delete AND router.operate
    const delOnlyInv = await bridge.createPairingInvite({ permissions: ['sessions.read', 'sessions.delete'] })
    const delOnlyClient = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(delOnlyClient)
    await delOnlyClient.pairFromUri(delOnlyInv.uri)
    await expect(
      delOnlyClient.invoke('agent.deleteSession', { sessionId: routerSession.id })
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })

    // P1-1: Online permission revocation stops live agent:event fan-out immediately
    await stdClient.subscribeTimeline(workerBound.id)
    const receivedEvents: AgentEvent[] = []
    stdClient.onAgentEvent((ev) => receivedEvents.push(ev))
    await bridge.updateDevicePermissions(stdProfile.deviceId, ['host.read'])
    ctx.gateway.broadcast('agent:event', {
      type: 'text-delta',
      sessionId: workerBound.id,
      runId: 'r_revoked',
      delta: 'MUST_NOT_ARRIVE',
      ts: Date.now(),
    })
    await new Promise((res) => setTimeout(res, 100))
    expect(receivedEvents.some((e) => e.type === 'text-delta' && e.delta === 'MUST_NOT_ARRIVE')).toBe(false)

    // P1-2: trimAgentEventForRemote caps huge events and redacts data URLs well under 2 MiB
    const hugeToolResult: AgentEvent = {
      type: 'tool-result',
      sessionId: workerBound.id,
      runId: 'r_big',
      step: 1,
      toolCallId: 'tc_big',
      toolName: 'shell',
      ok: true,
      result: `${'R'.repeat(300 * 1024)} data:image/png;base64,${'B'.repeat(4096)}`,
      detail: { type: 'shell', command: 'dump', output: 'O'.repeat(300 * 1024) },
      durationMs: 12,
      ts: Date.now(),
    }
    const trimmedResult = trimAgentEventForRemote(hugeToolResult)
    expect(Buffer.byteLength(JSON.stringify(trimmedResult), 'utf8')).toBeLessThanOrEqual(EVENT_BUDGET_BYTES)
    expect(trimmedResult.type === 'tool-result' && trimmedResult.truncated).toBe(true)
    expect(JSON.stringify(trimmedResult)).not.toContain('data:image/png;base64,')

    const hugeRunDone: AgentEvent = {
      type: 'run-done',
      sessionId: workerBound.id,
      runId: 'r_big',
      runtimeId: 'builtin',
      finalText: 'F'.repeat(512 * 1024),
      steps: 1,
      ts: Date.now(),
    }
    const trimmedDone = trimAgentEventForRemote(hugeRunDone)
    expect(Buffer.byteLength(JSON.stringify(trimmedDone), 'utf8')).toBeLessThanOrEqual(EVENT_BUDGET_BYTES)

    // P1-6: remote.revokeSelf resolves { ok: true } BEFORE closing the socket with 4001
    const revokeStates: string[] = []
    hostOnlyClient.onStateChange((s) => revokeStates.push(s.state))
    const revokeRes = await hostOnlyClient.invoke<{ ok: boolean }>('remote.revokeSelf')
    expect(revokeRes).toEqual({ ok: true })
    await new Promise((res) => setTimeout(res, 120))
    expect(revokeStates).toContain('revoked')

    // P1-6: unauthenticated connection closes with 1008 after authTimeoutMs
    bridge.authTimeoutMs = 60
    const closeCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${st.boundPort}`)
      ws.once('close', (code) => resolve(code))
      ws.once('error', reject)
    })
    expect(closeCode).toBe(1008)
  })

  it('avoids full getSession clones, preserves clean object refs in redactLargeDataUrls, and skips idle event trim / unchanged directory broadcasts', async () => {
    // 1. Copy-on-write redactLargeDataUrls
    const cleanPayload = { id: 'm1', nested: { text: 'hello world', items: [1, 2, 3] } }
    expect(timelineProjectorMod.redactLargeDataUrls(cleanPayload)).toBe(cleanPayload)
    const dirtyPayload = { id: 'm2', nested: { img: `data:image/png;base64,${'A'.repeat(2048)}` } }
    const redacted = timelineProjectorMod.redactLargeDataUrls(dirtyPayload) as typeof dirtyPayload
    expect(redacted).not.toBe(dirtyPayload)
    expect(redacted.nested.img).toContain('[data-url redacted')

    // 2. assertSessionKindPermission & TimelineProjector.fetch avoid full getSession
    const getSessionSpy = vi.fn(async () => {
      throw new Error('full getSession must not be called when fast paths exist')
    })
    const getSessionMetaSpy = vi.fn(async (id: string) => ({
      id,
      title: 'Fast',
      pinned: false,
      runtimeId: 'builtin',
      sessionKind: 'worker' as const,
      createdAt: 1,
      updatedAt: 2,
      messageCount: 1,
    }))
    const getSliceSpy = vi.fn(async (_id: string, opts?: { cursorLastMessageId?: string | null }) => {
      const meta = {
        id: 'ses-fast',
        title: 'Fast',
        pinned: false,
        runtimeId: 'builtin',
        sessionKind: 'worker' as const,
        createdAt: 1,
        updatedAt: 2,
        messageCount: 1,
      }
      if (opts?.cursorLastMessageId === 'm1') {
        return {
          sessionMeta: meta,
          messages: [],
          hasOlder: false,
          nextBeforeMessageId: null,
          latestMessageId: 'm1',
          cursorMatched: true,
        }
      }
      return {
        sessionMeta: meta,
        messages: [
          { id: 'm1', role: 'user' as const, content: 'hi', createdAt: 1 },
        ],
        hasOlder: false,
        nextBeforeMessageId: null,
        latestMessageId: 'm1',
        cursorMatched: false,
      }
    })

    const fakeCtx = {
      agent: {
        getSession: getSessionSpy,
        getSessionMeta: getSessionMetaSpy,
        getSessionTimelineSlice: getSliceSpy,
        getSessionUsage: async () => null,
        getActiveRunSnapshot: () => null,
        listSessionQueue: () => [],
        listPendingApprovals: () => [],
        listPendingQuestions: () => [],
      },
    } as unknown as Context

    const projector = new timelineProjectorMod.TimelineProjector()
    const fetched = (await dispatchRemoteRpc(
      {
        ctx: fakeCtx,
        deviceId: 'dev_fast',
        permissions: new Set(['sessions.read']),
        directoryRevision: () => 1,
        timelineProjector: projector,
        sendIdempotency: new timelineProjectorMod.IdempotencyCache(),
        subscribeDirectory: () => undefined,
        unsubscribeDirectory: () => undefined,
        subscribeTimeline: () => undefined,
        unsubscribeTimeline: () => undefined,
        setRemoteFocusedSession: () => undefined,
        revokeSelf: async () => ({ ok: true }),
        getSelfInfo: async () => null,
      },
      'timeline.fetch',
      { sessionId: 'ses-fast' }
    )) as TimelineFetchResult
    expect(fetched.freshness).toBe('behind')
    expect(fetched.messages).toHaveLength(1)
    expect(getSessionMetaSpy).toHaveBeenCalledTimes(1)
    expect(getSliceSpy).toHaveBeenCalledTimes(1)
    expect(getSessionSpy).not.toHaveBeenCalled()

    const cursorHit = await projector.fetch(fakeCtx, {
      sessionId: 'ses-fast',
      cursor: { lastMessageId: 'm1', activeRunId: null, lastEventSeq: 0 },
    })
    expect(cursorHit.freshness).toBe('current')
    expect(getSessionSpy).not.toHaveBeenCalled()

    // 3. No-subscriber agent:event skips trimAgentEventForRemote; unchanged directory skips resend
    const { ctx, bridge } = await createHostEnv()
    const st = await bridge.updateConfig({ enabled: true, listenHost: '127.0.0.1', port: 0 })
    const trimSpy = vi.spyOn(timelineProjectorMod, 'trimAgentEventForRemote')
    ctx.gateway.broadcast('agent:event', {
      type: 'tool-result',
      sessionId: 'ses-unsubscribed',
      runId: 'r_idle',
      step: 1,
      toolCallId: 'tc_idle',
      toolName: 'shell',
      ok: true,
      result: 'ignored',
      durationMs: 1,
      ts: Date.now(),
    })
    await new Promise((res) => setTimeout(res, 60))
    expect(trimSpy).not.toHaveBeenCalled()
    trimSpy.mockRestore()

    const inv = await bridge.createPairingInvite({ preset: 'standard' })
    const client = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(client)
    await client.pairFromUri(inv.uri)
    expect(st.boundPort).toBeGreaterThan(0)
    await client.subscribeDirectory()
    const deltas: number[] = []
    client.directory.subscribe((snap) => {
      if (snap) deltas.push(snap.revision)
    })
    const beforeCount = deltas.length

    // Trigger two identical directory updates
    ctx.gateway.broadcast('agent:workspaces-updated', [])
    await new Promise((res) => setTimeout(res, 450))
    const afterFirst = deltas.length
    expect(afterFirst).toBeGreaterThan(beforeCount)

    ctx.gateway.broadcast('agent:workspaces-updated', [])
    await new Promise((res) => setTimeout(res, 450))
    expect(deltas.length).toBe(afterFirst)
  })

  it('preserves final assistant text when trimming oversized ACP messages, caps timeline.fetch to 1 MiB, and filters invisible tool messages from slice limit', async () => {
    // 1. Oversized ACP message with 200 heavy tool-calls + duplicate toolCalls + final text reply
    const heavyTools: AgentToolCallRecord[] = Array.from({ length: 200 }, (_, i) => ({
      id: `tc-${i}`,
      name: 'shell',
      source: 'builtin',
      risk: 'mutate',
      args: { command: `echo step-${i} ${'a'.repeat(400)}` },
      status: 'ok',
      result: 'R'.repeat(3000),
      detail: { type: 'shell', command: `echo step-${i}`, output: 'O'.repeat(3000), exitCode: 0 },
    }))
    const acpMsg: AgentSessionMessage = {
      id: 'm-acp-huge',
      role: 'assistant',
      content: 'FINAL_REPLY_MARKER_SHOULD_SURVIVE',
      blocks: [
        ...heavyTools.map((tc) => ({ kind: 'tool-call' as const, toolCall: tc })),
        { kind: 'text', id: 'blk-final', text: 'FINAL_REPLY_MARKER_SHOULD_SURVIVE' },
      ],
      toolCalls: heavyTools,
      createdAt: 1000,
    }
    const trimmedAcp = trimMessageForRemote(acpMsg)
    expect(trimmedAcp.toolCalls).toBeUndefined()
    expect(Buffer.byteLength(JSON.stringify(trimmedAcp), 'utf8')).toBeLessThanOrEqual(
      timelineProjectorMod.MESSAGE_BUDGET_BYTES
    )
    const turns = buildConversationTurns([trimmedAcp])
    expect(turns).toHaveLength(1)
    expect(turns[0].entryKind).toBe('turn')
    if (turns[0].entryKind === 'turn') {
      expect(turns[0].finalReplyBlocks.map((b) => b.text).join('')).toContain(
        'FINAL_REPLY_MARKER_SHOULD_SURVIVE'
      )
    }

    // 2. TimelineProjector.fetch caps total slice size to TIMELINE_FETCH_BUDGET_BYTES (1 MiB)
    const twentyLargeMessages: AgentSessionMessage[] = Array.from({ length: 20 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `MSG_${i}_` + 'X'.repeat(180 * 1024),
      createdAt: 100 + i,
    }))
    const fakeCtx = {
      agent: {
        getSessionTimelineSlice: async () => ({
          sessionMeta: {
            id: 'ses-budget',
            title: 'Budget',
            pinned: false,
            runtimeId: 'builtin',
            sessionKind: 'worker' as const,
            createdAt: 1,
            updatedAt: 2,
            messageCount: 20,
          },
          messages: twentyLargeMessages,
          hasOlder: false,
          nextBeforeMessageId: null,
          latestMessageId: 'msg-19',
          cursorMatched: false,
        }),
        getSessionUsage: async () => null,
        getActiveRunSnapshot: () => null,
        listSessionQueue: () => [],
        listPendingApprovals: () => [],
        listPendingQuestions: () => [],
      },
    } as unknown as Context
    const projector = new timelineProjectorMod.TimelineProjector()
    const fetched = await projector.fetch(fakeCtx, { sessionId: 'ses-budget', limit: 20 })
    const fetchedMessages = fetched.messages ?? []
    expect(Buffer.byteLength(JSON.stringify(fetchedMessages), 'utf8')).toBeLessThanOrEqual(
      timelineProjectorMod.TIMELINE_FETCH_BUDGET_BYTES
    )
    expect(fetchedMessages.length).toBeLessThan(20)
    expect(fetchedMessages[fetchedMessages.length - 1].id).toBe('msg-19')
    expect(fetched.hasOlder).toBe(true)
    expect(fetched.nextBeforeMessageId).toBe(fetchedMessages[0].id)

    // 3. AgentSessionStore.getSessionTimelineSlice excludes invisible role:'tool' messages from limit
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p32-slice-'))
    tempDirs.push(dir)
    const store = new AgentSessionStore(dir)
    const created = await store.createSession({ title: 'Tool Heavy Slice' })
    const baseMsgs: AgentSessionMessage[] = [
      { id: 'u-1', role: 'user', content: 'start', createdAt: 1 },
      { id: 'a-1', role: 'assistant', content: 'working', createdAt: 2 },
      ...Array.from({ length: 25 }, (_, i): AgentSessionMessage => ({
        id: `t-${i}`,
        role: 'tool',
        toolCallId: `tc-${i}`,
        toolName: 'shell',
        content: `tool output ${i}`,
        createdAt: 3 + i,
      })),
    ]
    for (const msg of baseMsgs) {
      await store.appendMessage(created.id, msg)
    }

    const sliced = await store.getSessionTimelineSlice(created.id, { limit: 20 })
    expect(sliced).not.toBeNull()
    expect(sliced!.messages.map((m) => m.id)).toEqual(['u-1', 'a-1'])
    expect(sliced!.latestMessageId).toBe('t-24')
    expect(sliced!.cursorMatched).toBe(false)

    const matched = await store.getSessionTimelineSlice(created.id, {
      limit: 20,
      cursorLastMessageId: 't-24',
    })
    expect(matched?.cursorMatched).toBe(true)
    expect(matched?.messages).toEqual([])
  })
})
