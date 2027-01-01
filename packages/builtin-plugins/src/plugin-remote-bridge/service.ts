import { Service, type Context } from '@deepseek-ai/cordis'
import type { RemoteBridgeServiceContract } from '@superagent/host-kernel'
import {
  AuthEnvelopeSchema,
  RemoteFrameSchema,
  buildPairingUri,
  bytesToBase64Url,
  openResponderSecureChannel,
  randomBytes,
  verifyAuthChallenge,
  type AuthEnvelope,
  type NoiseKeyPair,
  type RawTransport,
  type RemoteFrame,
  type RemoteSendMessageResult,
  type SecureChannel,
} from '@superagent/remote-protocol'
import {
  DEFAULT_HOST_VERSION,
  DEFAULT_REMOTE_BRIDGE_CONFIG,
  type AgentEvent,
  type AgentPaneEvent,
  type RemoteAdvertisedEndpoint,
  type RemoteBridgeConfig,
  type RemoteBridgeStatus,
  type RemoteConnectionChannelKind,
  type RemoteDeviceSummary,
  type RemotePairingInviteSummary,
  type RemotePermission,
  type RemotePermissionPreset,
  type RpcEventFrame,
} from '@superagent/shared'
import { RemoteRpcError, dispatchRemoteRpc, hasDirectoryReadPermission } from './acl'
import {
  DEFAULT_INVITE_TTL_SEC,
  RemoteDeviceStore,
  sanitizeRemotePermissions,
} from './device-store'
import { buildRemoteDirectorySnapshot } from './directory-aggregator'
import { RelayBridgeClient } from './relay-client'
import {
  IdempotencyCache,
  PaneEventCoalescer,
  StreamEventCoalescer,
  TimelineProjector,
  trimAgentEventForRemote,
  trimPaneEventForRemote,
} from './timeline-projector'
import { DirectWsServer, discoverAdvertisedEndpoints } from './ws-server'

export const DEVICE_REVOKED_CLOSE_CODE = 4001
export const DEFAULT_AUTH_TIMEOUT_MS = 15_000
const DIRECTORY_THROTTLE_MS = 350
const ENDPOINTS_CACHE_TTL_MS = 5_000

const DIRECTORY_TRIGGER_EVENTS = new Set([
  'agent:workspaces-updated',
  'agent:sessions-updated',
  'agent:status',
  'agent:queue-updated',
  'router:updated',
  'router:status',
  'router:hooks-updated',
  'router:progress-updated',
  'router:event',
  'notifications:state',
])

interface ActiveRemoteSession {
  id: string
  channel: SecureChannel
  channelKind: RemoteConnectionChannelKind
  authenticated: boolean
  authTimer: ReturnType<typeof setTimeout> | null
  challengeNonce: string
  deviceId: string | null
  permissions: Set<RemotePermission>
  directorySubscribed: boolean
  timelineSessions: Map<string, 'worker' | 'router'>
  eventSeq: number
  lastEmittedDirectoryRevision: number
  lastEmittedDirectoryDigest: string
}

function normalizeRemoteBridgeConfig(raw?: Partial<RemoteBridgeConfig>): RemoteBridgeConfig {
  const portRaw = raw?.port
  const port =
    typeof portRaw === 'number' && Number.isFinite(portRaw) && portRaw >= 0 && portRaw <= 65535
      ? Math.floor(portRaw)
      : DEFAULT_REMOTE_BRIDGE_CONFIG.port
  const ttlRaw = raw?.defaultInviteTtlSec
  const defaultInviteTtlSec =
    typeof ttlRaw === 'number' && Number.isFinite(ttlRaw) && ttlRaw >= 30 && ttlRaw <= 3600
      ? Math.floor(ttlRaw)
      : DEFAULT_INVITE_TTL_SEC
  return {
    enabled: Boolean(raw?.enabled),
    listenHost: (raw?.listenHost?.trim() || '127.0.0.1'),
    port,
    advertisedDirectUrls: Array.isArray(raw?.advertisedDirectUrls)
      ? raw!.advertisedDirectUrls.filter((u): u is string => typeof u === 'string' && u.trim().length > 0).map((u) => u.trim())
      : [],
    allowLanDirect: raw?.allowLanDirect !== false,
    defaultInviteTtlSec,
    relay: {
      enabled: Boolean(raw?.relay?.enabled),
      url: typeof raw?.relay?.url === 'string' ? raw.relay.url.trim() : '',
      joinToken: typeof raw?.relay?.joinToken === 'string' ? raw.relay.joinToken : '',
    },
  }
}

export class RemoteBridgeService extends Service implements RemoteBridgeServiceContract {
  static readonly provide = 'remoteBridge'
  static readonly inject = ['gateway', 'configPatch', 'hostDeps', 'agent', 'llm']

  readonly deviceStore: RemoteDeviceStore
  readonly timelineProjector = new TimelineProjector()
  readonly sendIdempotency = new IdempotencyCache<RemoteSendMessageResult>()
  /** Independent remote focus map; NEVER overwrites desktop `agent.focusedSessionId`. */
  readonly remoteFocusedSessions = new Map<string, string | null>()
  authTimeoutMs = DEFAULT_AUTH_TIMEOUT_MS

  private readonly ownerCtx: Context
  private readonly wsServer: DirectWsServer
  private readonly relayClient: RelayBridgeClient
  private readonly streamCoalescer: StreamEventCoalescer
  private readonly paneEventCoalescer: PaneEventCoalescer
  private readonly sessions = new Set<ActiveRemoteSession>()

  private config: RemoteBridgeConfig = structuredClone(DEFAULT_REMOTE_BRIDGE_CONFIG)
  private hostIdentity: {
    hostId: string
    hostName: string
    publicKeyB64Url: string
    keyPair: NoiseKeyPair
  } | null = null
  private directoryRevision = 1
  private directoryThrottleTimer: ReturnType<typeof setTimeout> | null = null
  private directoryFlushInFlight = false
  private directoryDirtyAfterFlush = false
  private lastError: string | undefined
  private sessionSeq = 0
  private disposed = false
  private eventSinkDisposer: (() => void) | null = null
  private initPromise: Promise<void>
  private configApplyTail: Promise<unknown> = Promise.resolve()
  private endpointCache: RemoteAdvertisedEndpoint[] | null = null
  private endpointCacheAt = 0

  constructor(ctx: Context) {
    super(ctx, 'remoteBridge')
    this.ownerCtx = ctx
    this.deviceStore = new RemoteDeviceStore(ctx.hostDeps.userdataDir)

    this.wsServer = new DirectWsServer((conn) => {
      this.handleIncomingTransport(conn.transport, conn.channelKind)
    })
    this.relayClient = new RelayBridgeClient({
      onDataConnection: (_connectionId, transport) => {
        this.handleIncomingTransport(transport, 'relay')
      },
      onStatusChange: () => {
        this.broadcastStatus()
      },
    })
    this.streamCoalescer = new StreamEventCoalescer((ev) => {
      this.fanOutAgentEvent(ev)
    })
    this.paneEventCoalescer = new PaneEventCoalescer((ev) => {
      this.fanOutPaneEvent(ev)
    })

    this.eventSinkDisposer = ctx.gateway.addEventSink((frame) => {
      this.handleGatewayEvent(frame)
    })
    this.registerLocalRpcs()

    this.initPromise = this.bootstrap()

    ctx.effect(
      () => () => {
        void this.disposeService()
      },
      'remote-bridge:lifecycle'
    )
  }

  private async bootstrap(): Promise<void> {
    try {
      this.hostIdentity = await this.deviceStore.ensureHostIdentity()
      await this.deviceStore.listDevices()
      const merged = await this.ownerCtx.configPatch.getMerged()
      if (this.disposed) return
      await this.applyConfigInternal(normalizeRemoteBridgeConfig(merged.remoteBridge))
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.broadcastStatus()
    }
  }

  private async ensureHostIdentity(): Promise<NonNullable<typeof this.hostIdentity>> {
    if (!this.hostIdentity) {
      this.hostIdentity = await this.deviceStore.ensureHostIdentity()
    }
    return this.hostIdentity
  }

  private registerLocalRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('remoteBridge.getStatus', () => this.getStatus())
    gw.expose('remoteBridge.getConfig', () => this.getConfig())
    gw.expose('remoteBridge.updateConfig', (patch: Partial<RemoteBridgeConfig>) =>
      this.updateConfig(patch)
    )
    gw.expose(
      'remoteBridge.createPairingInvite',
      (input?: {
        preset?: RemotePermissionPreset
        permissions?: RemotePermission[]
        ttlSec?: number
      }) => this.createPairingInvite(input)
    )
    gw.expose('remoteBridge.cancelPairingInvite', (inviteId: string) =>
      this.cancelPairingInvite(inviteId)
    )
    gw.expose('remoteBridge.listDevices', () => this.listDevices())
    gw.expose(
      'remoteBridge.updateDevicePermissions',
      (deviceId: string, permissions: RemotePermission[]) =>
        this.updateDevicePermissions(deviceId, permissions)
    )
    gw.expose('remoteBridge.revokeDevice', (deviceId: string) => this.revokeDevice(deviceId))
    gw.expose('remoteBridge.rotateRelayRoute', () => this.rotateRelayRoute())
    gw.expose('remoteBridge.listAdvertisedEndpoints', () =>
      this.listAdvertisedEndpoints({ refresh: true })
    )
  }

  async getConfig(): Promise<RemoteBridgeConfig> {
    await this.initPromise
    return structuredClone(this.config)
  }

  async getStatus(): Promise<RemoteBridgeStatus> {
    await this.initPromise
    const host = await this.ensureHostIdentity()
    const devices = await this.deviceStore.listDevices()
    const onlineIds = new Set<string>()
    for (const s of this.sessions) {
      if (s.authenticated && s.deviceId) onlineIds.add(s.deviceId)
    }
    const relayState = this.relayClient.getStatus()
    const boundPort = this.wsServer.port
    const directEndpoints = this.listAdvertisedEndpoints()
    return {
      enabled: this.config.enabled,
      running: this.wsServer.running,
      listenHost: this.config.listenHost,
      port: this.config.port,
      boundPort,
      hostId: host.hostId,
      hostName: host.hostName,
      hostPublicKey: host.publicKeyB64Url,
      directEndpoints,
      relay: {
        enabled: this.config.relay.enabled,
        ...(this.config.relay.url ? { url: this.config.relay.url } : {}),
        ...(this.deviceStore.getCachedRelayRouteId()
          ? { routeId: this.deviceStore.getCachedRelayRouteId() }
          : {}),
        status: this.config.enabled && this.config.relay.enabled ? relayState.status : 'disabled',
        ...(relayState.lastError ? { lastError: relayState.lastError } : {}),
        activeDataConnections: relayState.activeDataConnections,
      },
      activeConnections: this.sessions.size,
      pairedDeviceCount: devices.filter((d) => !d.revokedAt).length,
      onlineDeviceCount: onlineIds.size,
      activeInviteCount: this.deviceStore.countActiveInvites(),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    }
  }

  async updateConfig(patch: Partial<RemoteBridgeConfig>): Promise<RemoteBridgeStatus> {
    await this.initPromise
    const run = async () => {
      const next = normalizeRemoteBridgeConfig({
        ...this.config,
        ...patch,
        relay: {
          ...this.config.relay,
          ...(patch.relay ?? {}),
        },
      })
      await this.ownerCtx.configPatch.applyPatch((p) => {
        p.remoteBridge = structuredClone(next)
        return p
      })
      await this.applyConfigInternal(next)
      return this.getStatus()
    }
    const task = this.configApplyTail.then(run, run)
    this.configApplyTail = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  private async applyConfigInternal(next: RemoteBridgeConfig): Promise<void> {
    const prev = this.config
    this.config = next
    this.endpointCache = null
    this.endpointCacheAt = 0
    this.lastError = undefined

    if (!next.enabled) {
      this.relayClient.stop(true)
      await this.wsServer.stop()
      this.closeAllSessions(1001, 'Remote bridge disabled')
      this.broadcastStatus()
      return
    }

    const needWsRestart =
      !this.wsServer.running ||
      prev.listenHost !== next.listenHost ||
      prev.port !== next.port ||
      this.wsServer.host !== next.listenHost

    if (needWsRestart) {
      try {
        await this.wsServer.start(next.listenHost, next.port)
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
      }
    }

    if (next.relay.enabled && next.relay.url) {
      try {
        const route = await this.deviceStore.ensureRelayRoute()
        this.relayClient.start({
          url: next.relay.url,
          routeId: route.routeId,
          routeSecret: route.routeSecret,
          joinToken: next.relay.joinToken || undefined,
        })
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
        this.relayClient.stop(true)
      }
    } else {
      this.relayClient.stop(true)
    }

    this.broadcastStatus()
  }

  listAdvertisedEndpoints(opts?: { refresh?: boolean }): RemoteAdvertisedEndpoint[] {
    const now = Date.now()
    if (!opts?.refresh && this.endpointCache && now - this.endpointCacheAt < ENDPOINTS_CACHE_TTL_MS) {
      return this.endpointCache
    }
    const effectivePort = this.wsServer.port ?? this.config.port
    const discovered = discoverAdvertisedEndpoints({
      listenHost: this.config.listenHost,
      port: effectivePort,
      allowLanDirect: this.config.allowLanDirect,
      advertisedDirectUrls: this.config.advertisedDirectUrls,
    })
    this.endpointCache = discovered
    this.endpointCacheAt = now
    return discovered
  }

  async createPairingInvite(input?: {
    preset?: RemotePermissionPreset
    permissions?: RemotePermission[]
    ttlSec?: number
  }): Promise<RemotePairingInviteSummary> {
    await this.initPromise
    const host = await this.ensureHostIdentity()
    const preset: RemotePermissionPreset = input?.preset ?? 'standard'
    const ttlSec = input?.ttlSec ?? this.config.defaultInviteTtlSec
    const endpoints = this.listAdvertisedEndpoints({ refresh: true }).map((e) => e.url)
    let relayUrl: string | undefined
    let routeId: string | undefined
    if (this.config.relay.enabled && this.config.relay.url) {
      const route = await this.deviceStore.ensureRelayRoute()
      relayUrl = this.config.relay.url
      routeId = route.routeId
    }
    const record = this.deviceStore.createInvite({
      preset,
      permissions: input?.permissions,
      ttlSec,
      buildUri: (token) =>
        buildPairingUri({
          hostId: host.hostId,
          name: host.hostName,
          pk: host.publicKeyB64Url,
          invite: token,
          direct: endpoints,
          ...(relayUrl && routeId ? { relay: relayUrl, routeId } : {}),
        }),
    })
    this.broadcastStatus()
    return {
      inviteId: record.inviteId,
      preset: record.preset,
      permissions: record.permissions,
      uri: record.uri,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      used: record.used,
    }
  }

  cancelPairingInvite(inviteId: string): boolean {
    const ok = this.deviceStore.cancelInvite(inviteId)
    if (ok) this.broadcastStatus()
    return ok
  }

  async listDevices(): Promise<RemoteDeviceSummary[]> {
    await this.initPromise
    const devices = await this.deviceStore.listDevices()
    const channelsByDevice = new Map<string, Set<RemoteConnectionChannelKind>>()
    for (const s of this.sessions) {
      if (!s.authenticated || !s.deviceId) continue
      let set = channelsByDevice.get(s.deviceId)
      if (!set) {
        set = new Set()
        channelsByDevice.set(s.deviceId, set)
      }
      set.add(s.channelKind)
    }
    return devices.map((d) =>
      this.deviceStore.toDeviceSummary(d, Array.from(channelsByDevice.get(d.deviceId) ?? []))
    )
  }

  async updateDevicePermissions(
    deviceId: string,
    permissions: RemotePermission[]
  ): Promise<RemoteDeviceSummary | null> {
    await this.initPromise
    const updated = await this.deviceStore.updateDevicePermissions(
      deviceId,
      sanitizeRemotePermissions(permissions)
    )
    if (!updated) return null
    for (const s of this.sessions) {
      if (s.deviceId === deviceId) {
        s.permissions = new Set(updated.permissions)
        if (!hasDirectoryReadPermission(s.permissions)) {
          s.directorySubscribed = false
        }
        for (const [sessionId, kind] of Array.from(s.timelineSessions.entries())) {
          const allowed =
            kind === 'router' ? s.permissions.has('router.read') : s.permissions.has('sessions.read')
          if (!allowed) {
            s.timelineSessions.delete(sessionId)
          }
        }
      }
    }
    const list = await this.listDevices()
    this.broadcastDevices(list)
    return list.find((d) => d.deviceId === deviceId) ?? null
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    await this.initPromise
    const ok = await this.deviceStore.revokeDevice(deviceId)
    if (!ok) return false
    this.remoteFocusedSessions.delete(deviceId)
    for (const s of Array.from(this.sessions)) {
      if (s.deviceId === deviceId) {
        this.clearAuthTimer(s)
        this.sessions.delete(s)
        s.channel.close(DEVICE_REVOKED_CLOSE_CODE, 'Device revoked')
      }
    }
    const list = await this.listDevices()
    this.broadcastDevices(list)
    this.broadcastStatus()
    return true
  }

  private async revokeSelfDevice(
    deviceId: string,
    requester: ActiveRemoteSession
  ): Promise<{ ok: boolean }> {
    await this.initPromise
    const ok = await this.deviceStore.revokeDevice(deviceId)
    if (!ok) return { ok: false }
    this.remoteFocusedSessions.delete(deviceId)
    for (const s of Array.from(this.sessions)) {
      if (s.deviceId !== deviceId) continue
      // Immediately strip permissions & subscriptions so nothing leaks during the close grace window.
      s.permissions.clear()
      s.directorySubscribed = false
      s.timelineSessions.clear()
      if (s !== requester) {
        this.clearAuthTimer(s)
        this.sessions.delete(s)
        s.channel.close(DEVICE_REVOKED_CLOSE_CODE, 'Device revoked')
      }
    }
    // Delay closing the requesting socket so the `{ ok: true }` RPC response frame flushes first.
    const closeTimer = setTimeout(() => {
      this.clearAuthTimer(requester)
      if (this.sessions.delete(requester)) {
        try {
          requester.channel.close(DEVICE_REVOKED_CLOSE_CODE, 'Device revoked')
        } catch {
          // ignore close race
        }
      }
    }, 50)
    if (typeof closeTimer.unref === 'function') closeTimer.unref()
    const list = await this.listDevices()
    this.broadcastDevices(list)
    this.broadcastStatus()
    return { ok: true }
  }

  async rotateRelayRoute(): Promise<RemoteBridgeStatus> {
    await this.initPromise
    const route = await this.deviceStore.rotateRelayRoute()
    if (this.config.enabled && this.config.relay.enabled && this.config.relay.url) {
      this.relayClient.start({
        url: this.config.relay.url,
        routeId: route.routeId,
        routeSecret: route.routeSecret,
        joinToken: this.config.relay.joinToken || undefined,
      })
    }
    this.broadcastStatus()
    return this.getStatus()
  }

  async emergencyStop(): Promise<void> {
    if (this.directoryThrottleTimer) {
      clearTimeout(this.directoryThrottleTimer)
      this.directoryThrottleTimer = null
    }
    this.streamCoalescer.dispose()
    this.paneEventCoalescer.dispose()
    this.deviceStore.clearInvites()
    this.remoteFocusedSessions.clear()
    this.sendIdempotency.clear()
    this.closeAllSessions(1001, 'Emergency stop')
    this.relayClient.stop(true)
    await this.wsServer.stop()
    this.broadcastStatus()
  }

  private async disposeService(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    if (this.eventSinkDisposer) {
      this.eventSinkDisposer()
      this.eventSinkDisposer = null
    }
    await this.emergencyStop()
    this.timelineProjector.clear()
  }

  private clearAuthTimer(session: ActiveRemoteSession): void {
    if (session.authTimer) {
      clearTimeout(session.authTimer)
      session.authTimer = null
    }
  }

  private closeAllSessions(code: number, reason: string): void {
    for (const s of Array.from(this.sessions)) {
      this.clearAuthTimer(s)
      this.sessions.delete(s)
      try {
        s.channel.close(code, reason)
      } catch {
        // ignore
      }
    }
  }

  private handleIncomingTransport(
    transport: RawTransport,
    channelKind: RemoteConnectionChannelKind
  ): void {
    if (this.disposed || !this.hostIdentity) {
      transport.close(1001, 'Remote bridge unavailable')
      return
    }
    const host = this.hostIdentity
    const session: ActiveRemoteSession = {
      id: `rs_${++this.sessionSeq}`,
      channel: null as unknown as SecureChannel,
      channelKind,
      authenticated: false,
      authTimer: null,
      challengeNonce: bytesToBase64Url(randomBytes(32)),
      deviceId: null,
      permissions: new Set(),
      directorySubscribed: false,
      timelineSessions: new Map(),
      eventSeq: 0,
      lastEmittedDirectoryRevision: 0,
      lastEmittedDirectoryDigest: '',
    }
    this.sessions.add(session)

    session.authTimer = setTimeout(() => {
      session.authTimer = null
      if (!session.authenticated && this.sessions.has(session)) {
        try {
          session.channel.close(1008, 'Auth timeout')
        } catch {
          // ignore
        }
      }
    }, this.authTimeoutMs)
    if (typeof session.authTimer.unref === 'function') session.authTimer.unref()

    const channel = openResponderSecureChannel(transport, {
      localStaticKeyPair: host.keyPair,
      events: {
        onopen: () => {
          const challenge: AuthEnvelope = {
            type: 'auth_challenge',
            nonce: session.challengeNonce,
            serverTime: Date.now(),
            hostInfo: {
              hostId: host.hostId,
              name: host.hostName,
              version: DEFAULT_HOST_VERSION,
            },
          }
          void channel.send(JSON.stringify(challenge)).catch(() => undefined)
        },
        onmessage: (message) => {
          if (typeof message !== 'string') return
          if (!session.authenticated) {
            void this.handleAuthMessage(session, message)
          } else {
            void this.handleRemoteFrame(session, message)
          }
        },
        onclose: () => {
          this.clearAuthTimer(session)
          const wasAuth = session.authenticated
          this.sessions.delete(session)
          if (wasAuth) {
            void this.listDevices().then((list) => this.broadcastDevices(list)).catch(() => undefined)
            this.broadcastStatus()
          }
        },
      },
    })
    session.channel = channel
  }

  private async sendJson(session: ActiveRemoteSession, payload: unknown): Promise<void> {
    if (!session.channel.isOpen()) return
    try {
      await session.channel.send(JSON.stringify(payload))
    } catch {
      // ignore send race during close
    }
  }

  private async handleAuthMessage(session: ActiveRemoteSession, raw: string): Promise<void> {
    const host = this.hostIdentity
    if (!host) return

    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch {
      await this.sendJson(session, {
        type: 'auth_error',
        code: 'INVALID_AUTH_MESSAGE',
        message: 'Invalid JSON auth payload',
      } satisfies AuthEnvelope)
      session.channel.close(1008, 'Invalid auth message')
      return
    }

    const checked = AuthEnvelopeSchema.safeParse(parsedJson)
    if (!checked.success) {
      await this.sendJson(session, {
        type: 'auth_error',
        code: 'INVALID_AUTH_MESSAGE',
        message: 'Invalid auth envelope schema',
      } satisfies AuthEnvelope)
      session.channel.close(1008, 'Invalid auth message')
      return
    }

    const msg = checked.data
    if (msg.type === 'auth_pair') {
      const inviteRes = this.deviceStore.consumeInvite(msg.invite)
      if (!inviteRes.ok) {
        await this.sendJson(session, {
          type: 'auth_error',
          code: inviteRes.code,
          message: inviteRes.message,
        } satisfies AuthEnvelope)
        session.channel.close(1008, inviteRes.code)
        return
      }
      const sigOk = verifyAuthChallenge(
        msg.deviceEd25519Pub,
        host.hostId,
        session.challengeNonce,
        msg.signature
      )
      if (!sigOk) {
        await this.sendJson(session, {
          type: 'auth_error',
          code: 'INVALID_SIGNATURE',
          message: 'Invalid Ed25519 challenge signature',
        } satisfies AuthEnvelope)
        session.channel.close(1008, 'Invalid signature')
        return
      }
      const device = await this.deviceStore.registerDevice({
        name: msg.deviceName,
        platform: msg.platform,
        publicKey: msg.deviceEd25519Pub,
        permissions: inviteRes.invite.permissions,
      })
      this.clearAuthTimer(session)
      session.authenticated = true
      session.deviceId = device.deviceId
      session.permissions = new Set(device.permissions)
      await this.sendJson(session, {
        type: 'auth_ok',
        deviceId: device.deviceId,
        permissions: device.permissions,
        hostInfo: {
          hostId: host.hostId,
          name: host.hostName,
          version: DEFAULT_HOST_VERSION,
        },
      } satisfies AuthEnvelope)
      const list = await this.listDevices()
      this.broadcastDevices(list)
      this.broadcastStatus()
      return
    }

    if (msg.type === 'auth_device') {
      const device = await this.deviceStore.getDevice(msg.deviceId)
      if (!device) {
        await this.sendJson(session, {
          type: 'auth_error',
          code: 'DEVICE_NOT_FOUND',
          message: 'Unknown device ID',
        } satisfies AuthEnvelope)
        session.channel.close(1008, 'Device not found')
        return
      }
      if (device.revokedAt) {
        await this.sendJson(session, {
          type: 'auth_error',
          code: 'DEVICE_REVOKED',
          message: 'Device has been revoked',
        } satisfies AuthEnvelope)
        session.channel.close(DEVICE_REVOKED_CLOSE_CODE, 'Device revoked')
        return
      }
      const sigOk = verifyAuthChallenge(
        device.publicKey,
        host.hostId,
        session.challengeNonce,
        msg.signature
      )
      if (!sigOk) {
        await this.sendJson(session, {
          type: 'auth_error',
          code: 'INVALID_SIGNATURE',
          message: 'Invalid Ed25519 challenge signature',
        } satisfies AuthEnvelope)
        session.channel.close(1008, 'Invalid signature')
        return
      }
      await this.deviceStore.touchDeviceLastSeen(device.deviceId)
      this.clearAuthTimer(session)
      session.authenticated = true
      session.deviceId = device.deviceId
      session.permissions = new Set(device.permissions)
      await this.sendJson(session, {
        type: 'auth_ok',
        deviceId: device.deviceId,
        permissions: device.permissions,
        hostInfo: {
          hostId: host.hostId,
          name: host.hostName,
          version: DEFAULT_HOST_VERSION,
        },
      } satisfies AuthEnvelope)
      const list = await this.listDevices()
      this.broadcastDevices(list)
      this.broadcastStatus()
      return
    }

    await this.sendJson(session, {
      type: 'auth_error',
      code: 'INVALID_AUTH_MESSAGE',
      message: `Unexpected auth envelope type: ${msg.type}`,
    } satisfies AuthEnvelope)
    session.channel.close(1008, 'Unexpected auth envelope')
  }

  private async handleRemoteFrame(session: ActiveRemoteSession, raw: string): Promise<void> {
    let parsedJson: unknown
    try {
      parsedJson = JSON.parse(raw)
    } catch {
      return
    }
    if (
      parsedJson &&
      typeof parsedJson === 'object' &&
      !Array.isArray(parsedJson) &&
      (parsedJson as { type?: unknown }).type === 'ping' &&
      typeof (parsedJson as { ts?: unknown }).ts === 'number' &&
      Number.isFinite((parsedJson as { ts: number }).ts)
    ) {
      const ts = (parsedJson as { ts: number }).ts
      await this.sendJson(session, { type: 'pong', ts } satisfies RemoteFrame)
      if (session.deviceId) {
        void this.deviceStore.touchDeviceLastSeen(session.deviceId).catch(() => undefined)
      }
      return
    }
    const checked = RemoteFrameSchema.safeParse(parsedJson)
    if (!checked.success) return
    const frame = checked.data

    if (frame.type === 'ping') {
      await this.sendJson(session, { type: 'pong', ts: frame.ts } satisfies RemoteFrame)
      if (session.deviceId) {
        void this.deviceStore.touchDeviceLastSeen(session.deviceId).catch(() => undefined)
      }
      return
    }

    if (frame.type !== 'req' || !session.deviceId) return

    const deviceId = session.deviceId
    try {
      const data = await dispatchRemoteRpc(
        {
          ctx: this.ownerCtx,
          deviceId,
          permissions: session.permissions,
          directoryRevision: () => this.directoryRevision,
          timelineProjector: this.timelineProjector,
          sendIdempotency: this.sendIdempotency,
          subscribeDirectory: () => {
            session.directorySubscribed = true
            session.lastEmittedDirectoryRevision = this.directoryRevision
            session.lastEmittedDirectoryDigest = ''
          },
          unsubscribeDirectory: () => {
            session.directorySubscribed = false
            session.lastEmittedDirectoryDigest = ''
          },
          subscribeTimeline: (sessionId, kind) => {
            session.timelineSessions.set(sessionId, kind)
          },
          unsubscribeTimeline: (sessionId) => {
            session.timelineSessions.delete(sessionId)
          },
          setRemoteFocusedSession: (sessionId) => {
            this.remoteFocusedSessions.set(deviceId, sessionId)
          },
          revokeSelf: () => this.revokeSelfDevice(deviceId, session),
          getSelfInfo: async () => {
            const dev = await this.deviceStore.getDevice(deviceId)
            return dev
              ? this.deviceStore.toDeviceSummary(dev, [session.channelKind])
              : null
          },
        },
        frame.method,
        frame.params
      )
      await this.sendJson(session, {
        type: 'res',
        id: frame.id,
        ok: true,
        data,
      } satisfies RemoteFrame)
    } catch (err) {
      const code = err instanceof RemoteRpcError ? err.code : 'INTERNAL_ERROR'
      const message = err instanceof Error ? err.message : String(err)
      await this.sendJson(session, {
        type: 'res',
        id: frame.id,
        ok: false,
        error: { code, message },
      } satisfies RemoteFrame)
    }
  }

  private hasAgentEventSubscriber(sessionId: string): boolean {
    for (const s of this.sessions) {
      if (!s.authenticated || !s.channel.isOpen()) continue
      if (s.timelineSessions.has(sessionId)) return true
    }
    return false
  }

  private hasDirectorySubscriber(): boolean {
    for (const s of this.sessions) {
      if (
        s.authenticated &&
        s.directorySubscribed &&
        s.channel.isOpen() &&
        hasDirectoryReadPermission(s.permissions)
      ) {
        return true
      }
    }
    return false
  }

  private handleGatewayEvent(frame: RpcEventFrame): void {
    if (this.disposed) return
    if (frame.event === 'agent:event') {
      const ev = frame.payload as AgentEvent | undefined
      if (ev && typeof ev === 'object' && typeof ev.sessionId === 'string') {
        if (this.hasAgentEventSubscriber(ev.sessionId)) {
          this.streamCoalescer.push(ev)
        } else {
          this.timelineProjector.bumpSeq(ev.sessionId)
        }
        if (
          ev.type === 'question-required' ||
          ev.type === 'question-resolved' ||
          ev.type === 'approval-required' ||
          ev.type === 'approval-resolved'
        ) {
          this.scheduleDirectoryBroadcast()
        }
      }
      return
    }
    if (frame.event === 'agent:pane-event') {
      const ev = frame.payload as AgentPaneEvent | undefined
      if (ev && typeof ev === 'object' && typeof ev.sessionId === 'string') {
        if (this.hasAgentEventSubscriber(ev.sessionId)) {
          this.paneEventCoalescer.push(ev)
        } else {
          this.timelineProjector.bumpSeq(ev.sessionId)
        }
        if (ev.type === 'pane-opened' || ev.type === 'pane-closed') {
          this.scheduleDirectoryBroadcast()
        }
      }
      return
    }
    if (DIRECTORY_TRIGGER_EVENTS.has(frame.event)) {
      this.scheduleDirectoryBroadcast()
    }
  }

  private fanOutAgentEvent(ev: AgentEvent): void {
    const seq = this.timelineProjector.bumpSeq(ev.sessionId)
    const targets: ActiveRemoteSession[] = []
    for (const s of this.sessions) {
      if (!s.authenticated || !s.channel.isOpen()) continue
      const kind = s.timelineSessions.get(ev.sessionId)
      if (!kind) continue
      const allowed =
        kind === 'router' ? s.permissions.has('router.read') : s.permissions.has('sessions.read')
      if (!allowed) {
        s.timelineSessions.delete(ev.sessionId)
        continue
      }
      targets.push(s)
    }
    if (targets.length === 0) return

    const safeEv = trimAgentEventForRemote(ev)
    const serialized = JSON.stringify({
      type: 'event',
      topic: 'agent:event',
      seq,
      data: safeEv,
      ts: safeEv.ts || Date.now(),
    } satisfies RemoteFrame)
    for (const s of targets) {
      s.eventSeq += 1
      if (!s.channel.isOpen()) continue
      void s.channel.send(serialized).catch(() => undefined)
    }
  }

  private fanOutPaneEvent(ev: AgentPaneEvent): void {
    const seq = this.timelineProjector.bumpSeq(ev.sessionId)
    const targets: ActiveRemoteSession[] = []
    for (const s of this.sessions) {
      if (!s.authenticated || !s.channel.isOpen()) continue
      const kind = s.timelineSessions.get(ev.sessionId)
      if (!kind) continue
      const allowed =
        kind === 'router' ? s.permissions.has('router.read') : s.permissions.has('sessions.read')
      if (!allowed) {
        s.timelineSessions.delete(ev.sessionId)
        continue
      }
      targets.push(s)
    }
    if (targets.length === 0) return

    const safeEv = trimPaneEventForRemote(ev)
    const serialized = JSON.stringify({
      type: 'event',
      topic: 'agent:pane-event',
      seq,
      data: safeEv,
      ts: safeEv.ts || Date.now(),
    } satisfies RemoteFrame)
    for (const s of targets) {
      s.eventSeq += 1
      if (!s.channel.isOpen()) continue
      void s.channel.send(serialized).catch(() => undefined)
    }
  }

  private scheduleDirectoryBroadcast(): void {
    if (!this.hasDirectorySubscriber()) {
      this.directoryRevision += 1
      return
    }
    if (this.directoryFlushInFlight) {
      this.directoryDirtyAfterFlush = true
      return
    }
    if (this.directoryThrottleTimer) return
    this.directoryThrottleTimer = setTimeout(() => {
      this.directoryThrottleTimer = null
      void this.flushDirectoryBroadcast()
    }, DIRECTORY_THROTTLE_MS)
    if (typeof this.directoryThrottleTimer.unref === 'function') {
      this.directoryThrottleTimer.unref()
    }
  }

  private async flushDirectoryBroadcast(): Promise<void> {
    if (this.disposed) return
    const subscribers = Array.from(this.sessions).filter(
      (s) =>
        s.authenticated &&
        s.directorySubscribed &&
        s.channel.isOpen() &&
        hasDirectoryReadPermission(s.permissions)
    )
    if (subscribers.length === 0) {
      this.directoryRevision += 1
      return
    }

    this.directoryFlushInFlight = true
    try {
      const nextRevision = this.directoryRevision + 1
      const ts = Date.now()
      const cachedByPermKey = new Map<
        string,
        { snapshot: Awaited<ReturnType<typeof buildRemoteDirectorySnapshot>>; digest: string }
      >()
      let emittedAny = false

      for (const s of subscribers) {
        const permKey = Array.from(s.permissions).sort().join(',')
        let entry = cachedByPermKey.get(permKey)
        if (!entry) {
          const snapshot = await buildRemoteDirectorySnapshot(
            this.ownerCtx,
            s.permissions,
            nextRevision
          )
          const { revision: _rev, ts: _ts, notifications, ...rest } = snapshot
          const normalizedNotifications = notifications
            ? { ...notifications, ts: 0 }
            : null
          entry = {
            snapshot,
            digest: JSON.stringify({ ...rest, notifications: normalizedNotifications }),
          }
          cachedByPermKey.set(permKey, entry)
        }
        if (s.lastEmittedDirectoryDigest === entry.digest) continue
        const baseRevision = s.lastEmittedDirectoryRevision
        s.lastEmittedDirectoryRevision = nextRevision
        s.lastEmittedDirectoryDigest = entry.digest
        s.eventSeq += 1
        emittedAny = true
        await this.sendJson(s, {
          type: 'event',
          topic: 'directory.delta',
          seq: nextRevision,
          data: { baseRevision, revision: nextRevision, ts, snapshot: entry.snapshot },
          ts,
        } satisfies RemoteFrame)
      }
      if (emittedAny) {
        this.directoryRevision = nextRevision
      }
    } catch {
      // ignore transient aggregation error
    } finally {
      this.directoryFlushInFlight = false
      if (this.directoryDirtyAfterFlush && !this.disposed) {
        this.directoryDirtyAfterFlush = false
        this.scheduleDirectoryBroadcast()
      }
    }
  }

  private broadcastStatus(): void {
    if (this.disposed) return
    void this.getStatus()
      .then((status) => {
        if (this.disposed) return
        this.ownerCtx.emit('remoteBridge:status', status)
        this.ownerCtx.get('gateway')?.broadcast('remoteBridge:status', status)
      })
      .catch(() => undefined)
  }

  private broadcastDevices(list: RemoteDeviceSummary[]): void {
    if (this.disposed) return
    this.ownerCtx.emit('remoteBridge:devices-updated', list)
    this.ownerCtx.get('gateway')?.broadcast('remoteBridge:devices-updated', list)
  }
}
