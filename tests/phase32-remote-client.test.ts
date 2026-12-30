import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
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
import { AgentService, RemoteBridgeService } from '@superagent/builtin-plugins/host'
import {
  DirectoryStore,
  HeartbeatMonitor,
  RemoteClient,
  TimelineStore,
  raceConnections,
  type WebSocketLike,
} from '@superagent/remote-client'
import {
  buildPairingUri,
  generateDeviceKeyPair,
  type RemoteDirectorySnapshot,
} from '@superagent/remote-protocol'
import { startNodeRelayServer, type NodeRelayServer } from '@superagent/remote-relay'
import type { LlmChatStreamResult } from '@superagent/shared'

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
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (activeRelays.length > 0) {
    await activeRelays.pop()!.close().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createBridgeWithRelay() {
  const relay = await startNodeRelayServer({ host: '127.0.0.1', port: 0 })
  activeRelays.push(relay)

  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p32-client-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  await fsp.mkdir(userdataDir, { recursive: true })

  const ctx = new Context()
  activeContexts.push(ctx)
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir: path.join(dir, 'sr'),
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
  const llm: LlmServiceContract = {
    chat: async () => 'ok',
    chatStream: async (): Promise<LlmChatStreamResult> => ({ content: 'ok', toolCalls: [] }),
    listProviders: () => [],
    getActiveProvider: () => null,
    setActiveProvider: async (id) => ({ id, provider: 'custom', label: id, baseUrl: 'https://x', model: 'm' }),
    upsertProvider: async (c) => c,
    deleteProvider: async () => true,
    discoverModels: async () => ({ models: [], source: 'catalog' }),
    listProviderModels: async () => ({ models: [], source: 'catalog' }),
  }
  ctx.provide('llm', llm)
  const agent = new AgentService(ctx)
  const bridge = new RemoteBridgeService(ctx)

  const st = await bridge.updateConfig({
    enabled: true,
    listenHost: '127.0.0.1',
    port: 0,
    relay: { enabled: true, url: relay.url },
  })
  await new Promise((r) => setTimeout(r, 150))
  return { ctx, agent, bridge, relay, status: st }
}

describe('Phase 32.3 — RemoteClient race, hot-switch, 2×5s probe & stores', () => {
  it('prefers direct over staggered relay, falls back to relay when direct fails, and respects make-before-break Wi-Fi hot-switch + 30s cooldown', async () => {
    const { ctx, agent, bridge, relay, status } = await createBridgeWithRelay()
    const directUrl = `ws://127.0.0.1:${status.boundPort}`
    const routeId = (await bridge.getStatus()).relay.routeId!

    // 1. Direct wins race before staggered relay finishes
    const fastInv = await bridge.createPairingInvite({ preset: 'standard' })
    const fastUri = buildPairingUri({
      hostId: status.hostId,
      name: status.hostName,
      pk: status.hostPublicKey,
      invite: new URLSearchParams(fastInv.uri.split('#')[1]).get('invite')!,
      direct: [directUrl],
      relay: relay.url,
      routeId,
    })
    const fastClient = new RemoteClient({
      wsFactory: nodeWsFactory,
      relayStaggerMs: 400,
    })
    activeClients.push(fastClient)
    await fastClient.pairFromUri(fastUri)
    expect(fastClient.getStatus().channelKind).toBe('loopback')

    // 2. Make-before-break Wi-Fi hot-switch from relay to direct
    let fakeNow = 1_000_000
    let blockDirect = true
    const wrappingFactory = (url: string): WebSocketLike => {
      if (blockDirect && url === directUrl) {
        // Simulate unreachable LAN endpoint
        const fake: WebSocketLike = {
          readyState: 3,
          send: () => undefined,
          close: () => undefined,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        }
        setTimeout(() => fake.onerror?.(new Error('network unreachable')), 15)
        setTimeout(() => fake.onclose?.({ code: 1006, reason: 'unreachable' }), 20)
        return fake
      }
      return nodeWsFactory(url)
    }

    const inv2 = await bridge.createPairingInvite({ preset: 'standard' })
    const uri2 = buildPairingUri({
      hostId: status.hostId,
      name: status.hostName,
      pk: status.hostPublicKey,
      invite: new URLSearchParams(inv2.uri.split('#')[1]).get('invite')!,
      direct: [directUrl],
      relay: relay.url,
      routeId,
    })

    const roaming = new RemoteClient({
      wsFactory: wrappingFactory,
      directTimeoutMs: 400,
      relayStaggerMs: 100,
      hotSwitchCooldownMs: 30_000,
      now: () => fakeNow,
    })
    activeClients.push(roaming)
    const switches: Array<{ next: string; prev: string | null }> = []
    roaming.onChannelSwitched((next, prev) => switches.push({ next, prev }))

    await roaming.pairFromUri(uri2)
    expect(roaming.getStatus().channelKind).toBe('relay')

    const s = await agent.createSession({ title: 'Roaming Session' })
    await roaming.subscribeDirectory()
    await roaming.subscribeTimeline(s.id)

    // Direct is now reachable, but within 30s cooldown -> does NOT probe yet
    blockDirect = false
    fakeNow += 10_000
    expect(await roaming.notifyNetworkChange('wifi')).toBe(false)
    expect(roaming.getStatus().channelKind).toBe('relay')

    // After 30s cooldown -> make-before-break switches to direct without losing subscriptions
    fakeNow += 25_000
    expect(await roaming.notifyNetworkChange('wifi')).toBe(true)
    expect(roaming.getStatus().channelKind).toBe('loopback')
    expect(switches.some((sw) => sw.prev === 'relay' && sw.next === 'loopback')).toBe(true)

    // Subscriptions remained active on the new direct channel
    const events: string[] = []
    roaming.onAgentEvent((ev) => events.push(ev.type))
    ctx.gateway.broadcast('agent:event', {
      type: 'run-start',
      sessionId: s.id,
      runId: 'r_after_switch',
      runtimeId: 'builtin',
      ts: Date.now(),
    })
    await new Promise((r) => setTimeout(r, 80))
    expect(events).toContain('run-start')

    // Verify raceConnections rejects immediately on missing endpoints
    await expect(
      raceConnections({
        directEndpoints: [],
        wsFactory: nodeWsFactory,
        auth: {
          hostId: status.hostId,
          hostPublicKeyB64Url: status.hostPublicKey,
          deviceKeyPair: generateDeviceKeyPair(),
          mode: 'device',
          deviceId: 'none',
        },
      })
    ).rejects.toThrow(/No direct endpoints/)
  })

  it('triggers immediate dead callback when foreground 2×5s probe times out', async () => {
    let pingsSent = 0
    let deadReason: string | null = null
    const hb = new HeartbeatMonitor({
      intervalMs: 0,
      foregroundWindowMs: 40,
      foregroundAttempts: 2,
      sendPing: async (ts) => {
        pingsSent += 1
        // Answer probe #1, drop probe #2
        if (pingsSent === 1) {
          setTimeout(() => hb.handlePong(ts), 5)
        }
      },
      onDead: (reason) => {
        deadReason = reason
      },
    })
    hb.start()
    const alive = await hb.runForegroundProbe()
    expect(alive).toBe(false)
    expect(pingsSent).toBe(2)
    expect(deadReason).toContain('2/2')

    // Both answered -> alive
    const hb2 = new HeartbeatMonitor({
      intervalMs: 0,
      foregroundWindowMs: 50,
      foregroundAttempts: 2,
      sendPing: async (ts) => {
        setTimeout(() => hb2.handlePong(ts), 5)
      },
      onDead: () => {
        throw new Error('should not die')
      },
    })
    hb2.start()
    expect(await hb2.runForegroundProbe()).toBe(true)
    hb2.stop()
  })

  it('merges directory revision gaps and timeline current/behind/pagination/deltas cleanly', () => {
    const dirStore = new DirectoryStore()
    const baseSnap: RemoteDirectorySnapshot = {
      revision: 1,
      ts: 10,
      workspaces: [],
      sessionGroups: [],
      routers: [],
      pendingApprovals: [],
      pendingQuestions: [],
      notifications: null,
    }
    dirStore.applySnapshot(baseSnap)
    expect(
      dirStore.applyDelta({
        baseRevision: 1,
        revision: 2,
        ts: 20,
        snapshot: { ...baseSnap, revision: 2, ts: 20 },
      })
    ).toEqual({ applied: true, needsResync: false })
    expect(dirStore.getRevision()).toBe(2)

    // Gap (baseRevision=4 != 2) triggers resync
    expect(
      dirStore.applyDelta({
        baseRevision: 4,
        revision: 5,
        ts: 50,
        snapshot: { ...baseSnap, revision: 5, ts: 50 },
      })
    ).toEqual({ applied: false, needsResync: true })

    // TimelineStore
    const tl = new TimelineStore()
    tl.applyFetchResult({
      freshness: 'behind',
      sessionId: 's1',
      sessionMeta: null,
      messages: [
        { id: 'm2', role: 'user', content: 'hi', createdAt: 2 },
        { id: 'm3', role: 'assistant', content: 'hello', createdAt: 3 },
      ],
      hasOlder: true,
      nextBeforeMessageId: 'm2',
      latestMessageId: 'm3',
      lastEventSeq: 1,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
    })

    // Freshness current preserves existing messages
    tl.applyFetchResult({
      freshness: 'current',
      sessionId: 's1',
      sessionMeta: null,
      latestMessageId: 'm3',
      lastEventSeq: 2,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
    })
    expect(tl.getSession('s1')!.messages.map((m) => m.id)).toEqual(['m2', 'm3'])

    // Prepend older page
    tl.applyFetchResult(
      {
        freshness: 'behind',
        sessionId: 's1',
        sessionMeta: null,
        messages: [
          { id: 'm1', role: 'user', content: 'first', createdAt: 1 },
          { id: 'm2', role: 'user', content: 'hi', createdAt: 2 },
        ],
        hasOlder: false,
        nextBeforeMessageId: null,
        latestMessageId: 'm3',
        lastEventSeq: 2,
        activeRun: null,
        queue: [],
        pendingApprovals: [],
        pendingQuestions: [],
        usage: null,
      },
      { isOlderPage: true }
    )
    expect(tl.getSession('s1')!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3'])

    // Streaming delta merge -> run-done keeps activeRun.finishing=true until fetchTimeline clears it
    tl.applyAgentEvent({ type: 'run-start', sessionId: 's1', runId: 'r1', runtimeId: 'builtin', ts: 10 }, 3)
    tl.applyAgentEvent({ type: 'text-delta', sessionId: 's1', runId: 'r1', delta: 'A', ts: 11 }, 4)
    tl.applyAgentEvent({ type: 'text-delta', sessionId: 's1', runId: 'r1', delta: 'B', ts: 12 }, 5)
    const active = tl.getSession('s1')!.activeRun!
    expect(active.blocks).toHaveLength(1)
    expect(active.blocks[0]).toMatchObject({ kind: 'text', text: 'AB' })
    tl.applyAgentEvent({ type: 'run-done', sessionId: 's1', runId: 'r1', runtimeId: 'builtin', finalText: 'AB', steps: 1, ts: 13 }, 6)
    expect(tl.getSession('s1')!.activeRun?.finishing).toBe(true)
    expect(tl.getSession('s1')!.activeRun?.status).toBe('completed')

    // Authoritative fetchTimeline atomically clears finishing activeRun & replaces with persisted message
    tl.applyFetchResult({
      freshness: 'behind',
      sessionId: 's1',
      sessionMeta: null,
      messages: [
        { id: 'm1', role: 'user', content: 'first', createdAt: 1 },
        { id: 'm2', role: 'user', content: 'hi', createdAt: 2 },
        { id: 'm3', role: 'assistant', content: 'hello', createdAt: 3 },
        { id: 'm4', role: 'assistant', content: 'AB', createdAt: 13 },
      ],
      hasOlder: false,
      nextBeforeMessageId: null,
      latestMessageId: 'm4',
      lastEventSeq: 6,
      activeRun: null,
      queue: [],
      pendingApprovals: [],
      pendingQuestions: [],
      usage: null,
    })
    expect(tl.getSession('s1')!.activeRun).toBeNull()
    expect(tl.getSession('s1')!.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
  })

  it('closes full send -> stream -> run-done -> persisted timeline loop and guards concurrent connect races', async () => {
    const { ctx, agent, bridge, status } = await createBridgeWithRelay()
    const s = await agent.createSession({ title: 'Loop Session' })
    const invite = await bridge.createPairingInvite({ preset: 'standard' })
    const client = new RemoteClient({ wsFactory: nodeWsFactory })
    activeClients.push(client)
    const profile = await client.pairFromUri(invite.uri)

    await client.subscribeTimeline(s.id)
    await client.sendMessage({ sessionId: s.id, prompt: 'Roundtrip ping' })

    // User message + final assistant reply must be fetched automatically without manual reload
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      const st = client.timeline.getSession(s.id)
      if (
        st &&
        st.activeRun === null &&
        st.messages.some((m) => m.role === 'user' && m.content.includes('Roundtrip ping')) &&
        st.messages.some((m) => m.role === 'assistant')
      ) {
        break
      }
      await new Promise((r) => setTimeout(r, 30))
    }
    const finalTl = client.timeline.getSession(s.id)!
    expect(finalTl.activeRun).toBeNull()
    expect(finalTl.messages.some((m) => m.role === 'user' && m.content.includes('Roundtrip ping'))).toBe(true)
    expect(finalTl.messages.some((m) => m.role === 'assistant')).toBe(true)

    // Verify queue RPC auto-refreshes timeline
    const fetchSpy = { count: 0 }
    const origFetch = client.fetchTimeline.bind(client)
    client.fetchTimeline = async (params) => {
      fetchSpy.count += 1
      return origFetch(params)
    }
    await client.cancelQueuedMessage(s.id, 'nonexistent-run').catch(() => false)
    expect(fetchSpy.count).toBeGreaterThanOrEqual(1)
    client.fetchTimeline = origFetch

    // Verify connectGeneration prevents stale concurrent connect() from clobbering newer session
    const slowerUrl = `ws://127.0.0.1:${status.boundPort}`
    let callCount = 0
    const racingClient = new RemoteClient({
      storage: client.storage,
      wsFactory: (url) => {
        callCount += 1
        if (callCount === 1 && url === slowerUrl) {
          let rs = 0
          const fake: WebSocketLike = {
            get readyState() {
              return rs
            },
            send: () => undefined,
            close: () => {
              rs = 3
            },
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
          }
          setTimeout(() => fake.onerror?.(new Error('slow failed')), 80)
          return fake
        }
        return nodeWsFactory(url)
      },
    })
    activeClients.push(racingClient)
    const p1 = racingClient.connect(profile.hostId)
    const p2 = racingClient.connect(profile.hostId)
    await expect(p1).rejects.toThrow()
    await expect(p2).resolves.toMatchObject({ state: 'connected' })
    expect(racingClient.getStatus().state).toBe('connected')

    // Keep linter happy about ctx reference
    expect(ctx).toBeDefined()
  })
})
