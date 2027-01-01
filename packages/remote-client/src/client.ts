import {
  AgentPaneEventSchema,
  RemoteFrameSchema,
  deserializeDeviceKeyPair,
  generateDeviceKeyPair,
  parsePairingUri,
  randomBytes,
  bytesToHex,
  serializeDeviceKeyPair,
  type RemoteDirectoryDelta,
  type RemoteDirectorySnapshot,
  type RemoteFrame,
  type RemoteNotificationActionResult,
  type RemoteSendMessageParams,
  type RemoteSendMessageResult,
  type TimelineFetchParams,
  type TimelineFetchResult,
} from '@superagent/remote-protocol'
import type {
  AgentApprovalDecision,
  AgentEvent,
  AgentPaneEvent,
  AgentQuestionResponse,
  RemoteConnectionChannelKind,
  RemotePermission,
} from '@superagent/shared'
import {
  DEFAULT_DIRECT_TIMEOUT_MS,
  DEFAULT_RELAY_STAGGER_MS,
  DEFAULT_RELAY_TIMEOUT_MS,
  RemoteAuthError,
  raceConnections,
  type EstablishedRemoteConnection,
} from './connection-race'
import { DirectoryStore } from './directory-store'
import {
  DEFAULT_FOREGROUND_PROBE_ATTEMPTS,
  DEFAULT_FOREGROUND_PROBE_WINDOW_MS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  HeartbeatMonitor,
} from './heartbeat'
import {
  InMemoryRemoteStorage,
  type RemoteClientStorage,
  type StoredHostProfile,
} from './storage'
import { TimelineStore, type TimelineSessionState } from './timeline-store'
import { defaultWebSocketFactory, type WebSocketFactory } from './transport'

export type RemoteClientConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'revoked'
  | 'error'

export type NetworkType = 'wifi' | 'ethernet' | 'cellular' | 'none' | 'unknown'

export interface RemoteClientStatus {
  state: RemoteClientConnectionState
  hostId: string | null
  channelKind: RemoteConnectionChannelKind | null
  endpointUrl: string | null
  rttMs: number | null
  permissions: RemotePermission[]
  lastError: string | null
}

export interface RemoteClientOptions {
  storage?: RemoteClientStorage
  wsFactory?: WebSocketFactory
  directTimeoutMs?: number
  relayTimeoutMs?: number
  relayStaggerMs?: number
  hotSwitchCooldownMs?: number
  heartbeatIntervalMs?: number
  heartbeatTimeoutMs?: number
  foregroundProbeWindowMs?: number
  foregroundProbeAttempts?: number
  requestTimeoutMs?: number
  reconnectBaseDelayMs?: number
  reconnectMaxDelayMs?: number
  now?: () => number
}

interface PendingRpc {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface ActiveConnectionWrapper {
  conn: EstablishedRemoteConnection
  pending: Map<string, PendingRpc>
  heartbeat: HeartbeatMonitor
  closingIntentionally: boolean
}

function generateUuid(): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  const b = randomBytes(16)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const hex = bytesToHex(b)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export class RemoteClient {
  readonly storage: RemoteClientStorage
  readonly directory = new DirectoryStore()
  readonly timeline = new TimelineStore()

  private readonly wsFactory: WebSocketFactory
  private readonly directTimeoutMs: number
  private readonly relayTimeoutMs: number
  private readonly relayStaggerMs: number
  private readonly hotSwitchCooldownMs: number
  private readonly heartbeatIntervalMs: number
  private readonly heartbeatTimeoutMs: number
  private readonly foregroundProbeWindowMs: number
  private readonly foregroundProbeAttempts: number
  private readonly requestTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly now: () => number

  private activeHost: StoredHostProfile | null = null
  private active: ActiveConnectionWrapper | null = null
  private state: RemoteClientConnectionState = 'disconnected'
  private lastError: string | null = null
  private reqSeq = 0
  private directoryWanted = false
  private readonly wantedTimelines = new Set<string>()
  private readonly wantedTimelineLimits = new Map<string, number>()
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private disconnectRequested = false
  private connectGeneration = 0
  private lastDirectProbeAt = 0
  private hotSwitchInFlight: Promise<boolean> | null = null

  private readonly stateListeners = new Set<(status: RemoteClientStatus) => void>()
  private readonly agentEventListeners = new Set<(event: AgentEvent, seq: number) => void>()
  private readonly paneEventListeners = new Set<(event: AgentPaneEvent, seq: number) => void>()
  private readonly channelListeners = new Set<
    (next: RemoteConnectionChannelKind, prev: RemoteConnectionChannelKind | null) => void
  >()

  constructor(options: RemoteClientOptions = {}) {
    this.storage = options.storage ?? new InMemoryRemoteStorage()
    this.wsFactory = options.wsFactory ?? defaultWebSocketFactory
    this.directTimeoutMs = options.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS
    this.relayTimeoutMs = options.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS
    this.relayStaggerMs = options.relayStaggerMs ?? DEFAULT_RELAY_STAGGER_MS
    this.hotSwitchCooldownMs = options.hotSwitchCooldownMs ?? 30_000
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.foregroundProbeWindowMs =
      options.foregroundProbeWindowMs ?? DEFAULT_FOREGROUND_PROBE_WINDOW_MS
    this.foregroundProbeAttempts =
      options.foregroundProbeAttempts ?? DEFAULT_FOREGROUND_PROBE_ATTEMPTS
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 500
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 15_000
    this.now = options.now ?? Date.now
  }

  getStatus(): RemoteClientStatus {
    return {
      state: this.state,
      hostId: this.activeHost?.hostId ?? null,
      channelKind: this.active?.conn.channelKind ?? null,
      endpointUrl: this.active?.conn.endpointUrl ?? null,
      rttMs: this.active?.heartbeat.lastRttMs ?? null,
      permissions: this.active?.conn.permissions ?? this.activeHost?.permissions ?? [],
      lastError: this.lastError,
    }
  }

  onStateChange(listener: (status: RemoteClientStatus) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  onAgentEvent(listener: (event: AgentEvent, seq: number) => void): () => void {
    this.agentEventListeners.add(listener)
    return () => {
      this.agentEventListeners.delete(listener)
    }
  }

  onPaneEvent(listener: (event: AgentPaneEvent, seq: number) => void): () => void {
    this.paneEventListeners.add(listener)
    return () => {
      this.paneEventListeners.delete(listener)
    }
  }

  onChannelSwitched(
    listener: (next: RemoteConnectionChannelKind, prev: RemoteConnectionChannelKind | null) => void
  ): () => void {
    this.channelListeners.add(listener)
    return () => {
      this.channelListeners.delete(listener)
    }
  }

  async pairFromUri(
    uri: string,
    opts?: { deviceName?: string; platform?: string }
  ): Promise<StoredHostProfile> {
    const parsed = parsePairingUri(uri)
    if (!parsed.ok) {
      throw new Error(parsed.error)
    }
    const payload = parsed.data
    const gen = ++this.connectGeneration
    this.disconnectRequested = false
    this.teardownActiveWithoutBump()
    this.setState('connecting', null)

    // Generate a strictly unique per-host Ed25519 device keypair.
    const kp = generateDeviceKeyPair()
    let conn: EstablishedRemoteConnection
    try {
      conn = await raceConnections({
        directEndpoints: payload.direct,
        relayUrl: payload.relay,
        routeId: payload.routeId,
        directTimeoutMs: this.directTimeoutMs,
        relayTimeoutMs: this.relayTimeoutMs,
        relayStaggerMs: this.relayStaggerMs,
        wsFactory: this.wsFactory,
        auth: {
          hostId: payload.hostId,
          hostPublicKeyB64Url: payload.pk,
          deviceKeyPair: kp,
          mode: 'pair',
          invite: payload.invite,
          deviceName: opts?.deviceName ?? 'Android Device',
          platform: opts?.platform ?? 'android',
        },
      })
    } catch (err) {
      if (gen === this.connectGeneration && !this.disconnectRequested) {
        this.setState('error', err instanceof Error ? err.message : String(err))
      }
      throw err
    }

    if (gen !== this.connectGeneration || this.disconnectRequested) {
      conn.channel.close(1000, 'Pairing superseded')
      throw new Error('Pairing attempt superseded')
    }

    const now = this.now()
    const profile: StoredHostProfile = {
      hostId: conn.hostInfo.hostId,
      name: conn.hostInfo.name || payload.name,
      pk: payload.pk,
      directEndpoints: [...payload.direct],
      ...(payload.relay && payload.routeId
        ? { relay: payload.relay, routeId: payload.routeId }
        : {}),
      deviceId: conn.deviceId,
      permissions: [...conn.permissions],
      pairedAt: now,
      lastConnectedAt: now,
    }
    await this.storage.saveDeviceKeyPair(profile.hostId, serializeDeviceKeyPair(kp))
    await this.storage.saveHost(profile)

    if (gen !== this.connectGeneration || this.disconnectRequested) {
      conn.channel.close(1000, 'Pairing superseded')
      throw new Error('Pairing attempt superseded')
    }

    this.activeHost = profile
    this.lastDirectProbeAt = now
    this.activateConnection(conn)
    return profile
  }

  async connect(hostId: string): Promise<RemoteClientStatus> {
    const gen = ++this.connectGeneration
    this.disconnectRequested = false
    this.teardownActiveWithoutBump()
    this.setState('connecting', null)

    const profile = await this.storage.getHost(hostId)
    if (gen !== this.connectGeneration || this.disconnectRequested) {
      throw new Error('Connect attempt superseded')
    }
    if (!profile) {
      this.setState('error', `Unknown paired host: ${hostId}`)
      throw new Error(`Unknown paired host: ${hostId}`)
    }
    const serializedKp = await this.storage.getDeviceKeyPair(hostId)
    if (gen !== this.connectGeneration || this.disconnectRequested) {
      throw new Error('Connect attempt superseded')
    }
    if (!serializedKp) {
      this.setState('error', `Missing device keypair for host: ${hostId}`)
      throw new Error(`Missing device keypair for host: ${hostId}`)
    }
    const kp = deserializeDeviceKeyPair(serializedKp)

    this.activeHost = profile

    const cachedDir = await this.storage.getCachedDirectory(hostId)
    if (gen !== this.connectGeneration || this.disconnectRequested) {
      throw new Error('Connect attempt superseded')
    }
    if (cachedDir && !this.directory.getSnapshot()) {
      this.directory.applySnapshot(cachedDir)
    }

    try {
      const conn = await raceConnections({
        directEndpoints: profile.directEndpoints,
        relayUrl: profile.relay,
        routeId: profile.routeId,
        directTimeoutMs: this.directTimeoutMs,
        relayTimeoutMs: this.relayTimeoutMs,
        relayStaggerMs: this.relayStaggerMs,
        wsFactory: this.wsFactory,
        auth: {
          hostId: profile.hostId,
          hostPublicKeyB64Url: profile.pk,
          deviceKeyPair: kp,
          mode: 'device',
          deviceId: profile.deviceId,
        },
      })
      if (gen !== this.connectGeneration || this.disconnectRequested) {
        conn.channel.close(1000, 'Connect attempt superseded')
        throw new Error('Connect attempt superseded')
      }
      profile.lastConnectedAt = this.now()
      profile.permissions = [...conn.permissions]
      await this.storage.saveHost(profile)
      if (gen !== this.connectGeneration || this.disconnectRequested) {
        conn.channel.close(1000, 'Connect attempt superseded')
        throw new Error('Connect attempt superseded')
      }
      this.lastDirectProbeAt = this.now()
      this.activateConnection(conn)
      await this.restoreSubscriptions(this.active!)
      return this.getStatus()
    } catch (err) {
      if (gen !== this.connectGeneration || this.disconnectRequested) {
        throw err
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (err instanceof RemoteAuthError && err.code === 'DEVICE_REVOKED') {
        // NEVER automatically delete local device keys on rejection.
        this.setState('revoked', msg)
      } else {
        this.setState('error', msg)
      }
      throw err
    }
  }

  private teardownActiveWithoutBump(): void {
    this.clearReconnectTimer()
    const current = this.active
    this.active = null
    if (current) {
      this.teardownWrapper(current, 1000, 'Client disconnect')
    }
  }

  disconnect(): void {
    this.connectGeneration += 1
    this.disconnectRequested = true
    this.teardownActiveWithoutBump()
    this.setState('disconnected', null)
  }

  async removeHost(hostId: string, opts?: { skipRevoke?: boolean }): Promise<void> {
    if (this.activeHost?.hostId === hostId && this.active) {
      if (!opts?.skipRevoke) {
        try {
          await this.invoke('remote.revokeSelf')
        } catch {
          // Offline removal proceeds locally.
        }
      }
      this.disconnect()
    }
    await this.storage.deleteHost(hostId)
    await this.storage.deleteDeviceKeyPair(hostId)
    if (this.activeHost?.hostId === hostId) {
      this.activeHost = null
      this.wantedTimelines.clear()
      this.wantedTimelineLimits.clear()
      this.directory.clear()
      this.timeline.clear()
    }
  }

  async notifyNetworkChange(networkType: NetworkType): Promise<boolean> {
    if (this.disconnectRequested || !this.active || !this.activeHost) return false
    if (this.active.conn.channelKind !== 'relay') return false
    if (networkType !== 'wifi' && networkType !== 'ethernet') return false
    if (this.activeHost.directEndpoints.length === 0) return false
    return this.maybeHotSwitchToDirect()
  }

  async notifyAppForeground(): Promise<{ alive: boolean; hotSwitched: boolean }> {
    if (this.disconnectRequested || !this.activeHost) {
      return { alive: false, hotSwitched: false }
    }
    if (!this.active) {
      this.clearReconnectTimer()
      try {
        await this.connect(this.activeHost.hostId)
        return { alive: true, hotSwitched: false }
      } catch {
        return { alive: false, hotSwitched: false }
      }
    }

    const alive = await this.active.heartbeat.runForegroundProbe()
    if (!alive) {
      return { alive: false, hotSwitched: false }
    }
    let hotSwitched = false
    if (this.active?.conn.channelKind === 'relay' && this.activeHost.directEndpoints.length > 0) {
      hotSwitched = await this.maybeHotSwitchToDirect()
    }
    return { alive: true, hotSwitched }
  }

  private async maybeHotSwitchToDirect(): Promise<boolean> {
    if (!this.activeHost || !this.active) return false
    if (this.active.conn.channelKind !== 'relay') return false
    if (this.activeHost.directEndpoints.length === 0) return false

    const now = this.now()
    if (this.lastDirectProbeAt > 0 && now - this.lastDirectProbeAt < this.hotSwitchCooldownMs) {
      return false
    }
    if (this.hotSwitchInFlight) return this.hotSwitchInFlight

    this.lastDirectProbeAt = now
    const host = this.activeHost
    const gen = this.connectGeneration
    const task = (async () => {
      const serializedKp = await this.storage.getDeviceKeyPair(host.hostId)
      if (!serializedKp || gen !== this.connectGeneration || this.disconnectRequested) return false
      const kp = deserializeDeviceKeyPair(serializedKp)

      let candidate: EstablishedRemoteConnection
      try {
        candidate = await raceConnections({
          directEndpoints: host.directEndpoints,
          directOnly: true,
          directTimeoutMs: this.directTimeoutMs,
          wsFactory: this.wsFactory,
          auth: {
            hostId: host.hostId,
            hostPublicKeyB64Url: host.pk,
            deviceKeyPair: kp,
            mode: 'device',
            deviceId: host.deviceId,
          },
        })
      } catch {
        return false
      }

      if (
        gen !== this.connectGeneration ||
        this.disconnectRequested ||
        !this.active ||
        this.activeHost?.hostId !== host.hostId ||
        this.active.conn.channelKind !== 'relay'
      ) {
        candidate.channel.close(1000, 'Hot-switch cancelled')
        return false
      }

      // Make-before-break: attach handlers & migrate subscriptions onto new direct channel
      // BEFORE closing the old relay channel, then catch up timelines immediately after switch.
      const prev = this.active
      const next = this.createWrapper(candidate)
      try {
        await this.restoreSubscriptions(next, { catchUpTimelines: false })
      } catch {
        this.teardownWrapper(next, 1000, 'Hot-switch subscription restore failed')
        return false
      }

      if (
        gen !== this.connectGeneration ||
        this.active !== prev ||
        this.disconnectRequested
      ) {
        this.teardownWrapper(next, 1000, 'Hot-switch superseded')
        return false
      }

      this.active = next
      next.heartbeat.start()
      const prevKind = prev.conn.channelKind
      this.teardownWrapper(prev, 1000, 'Switched to direct')
      this.setState('connected', null)
      void this.catchUpTimelines(next)
      for (const fn of this.channelListeners) {
        try {
          fn(next.conn.channelKind, prevKind)
        } catch {
          // ignore
        }
      }
      return true
    })().finally(() => {
      if (this.hotSwitchInFlight === task) {
        this.hotSwitchInFlight = null
      }
    })

    this.hotSwitchInFlight = task
    return task
  }

  // ---- Typed RPC API ----

  async invoke<T = unknown>(method: string, params?: unknown): Promise<T> {
    const target = this.active
    if (!target) {
      throw new Error('RemoteClient is not connected')
    }
    const res = await this.invokeOn<T>(target, method, params)
    if (
      method === 'agent.sendQueuedNow' ||
      method === 'agent.editQueuedMessage' ||
      method === 'agent.cancelQueuedMessage'
    ) {
      const sid =
        params && typeof params === 'object' && typeof (params as Record<string, unknown>).sessionId === 'string'
          ? ((params as Record<string, unknown>).sessionId as string).trim()
          : ''
      if (sid && this.active === target) {
        await this.fetchTimeline({ sessionId: sid, useCursor: false }).catch(() => undefined)
      }
    }
    return res
  }

  async fetchDirectory(): Promise<RemoteDirectorySnapshot> {
    const snap = await this.invoke<RemoteDirectorySnapshot>('directory.snapshot')
    this.directory.applySnapshot(snap)
    if (this.activeHost) {
      await this.storage.saveCachedDirectory(this.activeHost.hostId, snap)
    }
    return snap
  }

  async subscribeDirectory(): Promise<RemoteDirectorySnapshot> {
    this.directoryWanted = true
    await this.invoke('directory.subscribe')
    return this.fetchDirectory()
  }

  async unsubscribeDirectory(): Promise<void> {
    this.directoryWanted = false
    if (this.active) {
      await this.invoke('directory.unsubscribe').catch(() => undefined)
    }
  }

  async fetchTimeline(
    params: Omit<TimelineFetchParams, 'cursor'> & { useCursor?: boolean; cursor?: TimelineFetchParams['cursor'] }
  ): Promise<TimelineSessionState> {
    const cursor =
      params.cursor !== undefined
        ? params.cursor
        : params.useCursor !== false && !params.beforeMessageId
          ? this.timeline.getCursor(params.sessionId)
          : undefined
    const res = await this.invoke<TimelineFetchResult>('timeline.fetch', {
      sessionId: params.sessionId,
      ...(cursor ? { cursor } : {}),
      ...(params.beforeMessageId ? { beforeMessageId: params.beforeMessageId } : {}),
      ...(params.limit !== undefined ? { limit: params.limit } : {}),
    })
    const state = this.timeline.applyFetchResult(res, {
      isOlderPage: Boolean(params.beforeMessageId),
    })
    if (this.activeHost) {
      const hostId = this.activeHost.hostId
      const sessionId = params.sessionId
      const timer = setTimeout(() => {
        void this.storage.saveCachedTimeline(hostId, sessionId, state).catch(() => undefined)
      }, 0)
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref()
      }
    }
    return state
  }

  async subscribeTimeline(
    sessionId: string,
    opts?: { limit?: number }
  ): Promise<TimelineSessionState> {
    this.wantedTimelines.add(sessionId)
    if (opts?.limit !== undefined) {
      this.wantedTimelineLimits.set(sessionId, opts.limit)
    } else {
      this.wantedTimelineLimits.delete(sessionId)
    }
    await this.invoke('timeline.subscribe', { sessionId })
    return this.fetchTimeline({
      sessionId,
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
    })
  }

  async unsubscribeTimeline(sessionId: string): Promise<void> {
    this.wantedTimelines.delete(sessionId)
    this.wantedTimelineLimits.delete(sessionId)
    if (this.active) {
      await this.invoke('timeline.unsubscribe', { sessionId }).catch(() => undefined)
    }
  }

  async sendMessage(
    params: Omit<RemoteSendMessageParams, 'clientMessageId'> & { clientMessageId?: string }
  ): Promise<RemoteSendMessageResult> {
    const payload: RemoteSendMessageParams = {
      ...params,
      clientMessageId: params.clientMessageId ?? generateUuid(),
    }
    const res = await this.invoke<RemoteSendMessageResult>('agent.sendMessage', payload)
    const targetSessionId = res?.sessionId ?? params.sessionId
    if (targetSessionId) {
      await this.fetchTimeline({ sessionId: targetSessionId, useCursor: false }).catch(() => undefined)
    }
    return res
  }

  sendQueuedNow(sessionId: string, runId: string): Promise<boolean> {
    return this.invoke<boolean>('agent.sendQueuedNow', { sessionId, runId })
  }

  editQueuedMessage<T = unknown>(sessionId: string, runId: string): Promise<T | null> {
    return this.invoke<T | null>('agent.editQueuedMessage', { sessionId, runId })
  }

  cancelQueuedMessage(sessionId: string, runId: string): Promise<boolean> {
    return this.invoke<boolean>('agent.cancelQueuedMessage', { sessionId, runId })
  }

  cancelRun(runId: string): Promise<boolean> {
    return this.invoke<boolean>('agent.cancelRun', { runId })
  }

  respondApproval(approvalId: string, decision: AgentApprovalDecision): Promise<boolean> {
    return this.invoke<boolean>('agent.respondApproval', { approvalId, decision })
  }

  respondQuestion(questionId: string, response: AgentQuestionResponse): Promise<boolean> {
    return this.invoke<boolean>('agent.respondQuestion', { questionId, response })
  }

  markSessionRead(sessionId: string): Promise<unknown> {
    return this.invoke('agent.markSessionRead', { sessionId })
  }

  setRemoteFocusedSession(sessionId: string | null): Promise<unknown> {
    return this.invoke('remote.setFocusedSession', { sessionId })
  }

  triggerNotificationAction(
    notificationId: string,
    actionId: string
  ): Promise<RemoteNotificationActionResult> {
    return this.invoke<RemoteNotificationActionResult>('notifications.triggerAction', {
      notificationId,
      actionId,
    })
  }

  // ---- Internals ----

  private activateConnection(conn: EstablishedRemoteConnection): void {
    const prev = this.active
    const prevKind = prev?.conn.channelKind ?? null
    if (prev) {
      this.teardownWrapper(prev, 1000, 'Replaced connection')
    }
    const wrapper = this.createWrapper(conn)
    this.active = wrapper
    this.reconnectAttempts = 0
    wrapper.heartbeat.start()
    this.setState('connected', null)
    if (prevKind !== conn.channelKind) {
      for (const fn of this.channelListeners) {
        try {
          fn(conn.channelKind, prevKind)
        } catch {
          // ignore
        }
      }
    }
  }

  private createWrapper(conn: EstablishedRemoteConnection): ActiveConnectionWrapper {
    const wrapper: ActiveConnectionWrapper = {
      conn,
      pending: new Map(),
      heartbeat: null as unknown as HeartbeatMonitor,
      closingIntentionally: false,
    }

    wrapper.heartbeat = new HeartbeatMonitor({
      intervalMs: this.heartbeatIntervalMs,
      timeoutMs: this.heartbeatTimeoutMs,
      foregroundWindowMs: this.foregroundProbeWindowMs,
      foregroundAttempts: this.foregroundProbeAttempts,
      sendPing: (ts) => conn.channel.send(JSON.stringify({ type: 'ping', ts } satisfies RemoteFrame)),
      onRtt: () => this.emitState(),
      onDead: (reason) => {
        if (this.active !== wrapper) return
        this.handleActiveLost(wrapper, 4000, reason, true)
      },
    })

    conn.setMessageHandler((text) => {
      this.handleFrame(wrapper, text)
    })

    conn.setCloseHandler((code, reason) => {
      if (wrapper.closingIntentionally) return
      if (this.active !== wrapper) return
      if (code === 4001) {
        this.teardownWrapper(wrapper, 4001, 'Device revoked')
        this.active = null
        this.setState('revoked', reason || 'Device revoked')
        return
      }
      this.handleActiveLost(wrapper, code, reason || `Closed (${code})`, false)
    })

    return wrapper
  }

  private teardownWrapper(wrapper: ActiveConnectionWrapper, code: number, reason: string): void {
    wrapper.closingIntentionally = true
    wrapper.heartbeat.stop()
    for (const entry of wrapper.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`Connection closed: ${reason}`))
    }
    wrapper.pending.clear()
    wrapper.conn.channel.close(code, reason)
  }

  private handleActiveLost(
    wrapper: ActiveConnectionWrapper,
    code: number,
    reason: string,
    immediate: boolean
  ): void {
    if (this.active === wrapper) {
      this.active = null
    }
    this.teardownWrapper(wrapper, code, reason)
    if (this.disconnectRequested || !this.activeHost) {
      this.setState('disconnected', null)
      return
    }
    this.setState('reconnecting', reason)
    this.scheduleReconnect(immediate ? 0 : undefined)
  }

  private scheduleReconnect(overrideDelayMs?: number): void {
    if (this.disconnectRequested || !this.activeHost) return
    this.clearReconnectTimer()
    const delay =
      overrideDelayMs !== undefined
        ? overrideDelayMs
        : Math.min(
            this.reconnectMaxDelayMs,
            this.reconnectBaseDelayMs * Math.pow(2, Math.min(this.reconnectAttempts, 5))
          )
    if (overrideDelayMs === undefined) {
      this.reconnectAttempts += 1
    }
    const host = this.activeHost
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.disconnectRequested || this.activeHost?.hostId !== host.hostId) return
      void this.reconnectOnce(host)
    }, delay)
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
  }

  private async reconnectOnce(host: StoredHostProfile): Promise<void> {
    if (this.disconnectRequested || this.active) return
    const gen = ++this.connectGeneration
    const serializedKp = await this.storage.getDeviceKeyPair(host.hostId)
    if (gen !== this.connectGeneration || this.disconnectRequested || this.active) return
    if (!serializedKp) {
      this.setState('error', 'Missing device keypair')
      return
    }
    const kp = deserializeDeviceKeyPair(serializedKp)
    try {
      const conn = await raceConnections({
        directEndpoints: host.directEndpoints,
        relayUrl: host.relay,
        routeId: host.routeId,
        directTimeoutMs: this.directTimeoutMs,
        relayTimeoutMs: this.relayTimeoutMs,
        relayStaggerMs: this.relayStaggerMs,
        wsFactory: this.wsFactory,
        auth: {
          hostId: host.hostId,
          hostPublicKeyB64Url: host.pk,
          deviceKeyPair: kp,
          mode: 'device',
          deviceId: host.deviceId,
        },
      })
      if (
        gen !== this.connectGeneration ||
        this.disconnectRequested ||
        this.activeHost?.hostId !== host.hostId
      ) {
        conn.channel.close(1000, 'Reconnect cancelled')
        return
      }
      this.lastDirectProbeAt = this.now()
      this.activateConnection(conn)
      await this.restoreSubscriptions(this.active!).catch(() => undefined)
    } catch (err) {
      if (gen !== this.connectGeneration || this.disconnectRequested) return
      if (err instanceof RemoteAuthError && err.code === 'DEVICE_REVOKED') {
        this.setState('revoked', err.message)
        return
      }
      this.setState('reconnecting', err instanceof Error ? err.message : String(err))
      this.scheduleReconnect()
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private async catchUpTimelines(target: ActiveConnectionWrapper): Promise<void> {
    const sessionIds = Array.from(this.wantedTimelines)
    if (sessionIds.length === 0) return
    await Promise.allSettled(
      sessionIds.map(async (sessionId) => {
        const cursor = this.timeline.getCursor(sessionId)
        const limit = this.wantedTimelineLimits.get(sessionId) ?? 20
        const res = await this.invokeOn<TimelineFetchResult>(target, 'timeline.fetch', {
          sessionId,
          limit,
          ...(cursor ? { cursor } : {}),
        })
        if (this.active !== target) return
        const state = this.timeline.applyFetchResult(res)
        if (this.activeHost) {
          void this.storage.saveCachedTimeline(this.activeHost.hostId, sessionId, state)
        }
      })
    )
  }

  private async restoreSubscriptions(
    target: ActiveConnectionWrapper,
    opts?: { catchUpTimelines?: boolean }
  ): Promise<void> {
    if (this.directoryWanted) {
      await this.invokeOn(target, 'directory.subscribe')
      const snap = await this.invokeOn<RemoteDirectorySnapshot>(target, 'directory.snapshot')
      if (this.active === target || this.hotSwitchInFlight) {
        this.directory.applySnapshot(snap)
        if (this.activeHost) {
          void this.storage.saveCachedDirectory(this.activeHost.hostId, snap)
        }
      }
    }
    const sessionIds = Array.from(this.wantedTimelines)
    for (const sessionId of sessionIds) {
      await this.invokeOn(target, 'timeline.subscribe', { sessionId })
    }
    if (opts?.catchUpTimelines !== false && sessionIds.length > 0 && this.active === target) {
      await this.catchUpTimelines(target)
    }
  }

  private invokeOn<T = unknown>(
    target: ActiveConnectionWrapper,
    method: string,
    params?: unknown
  ): Promise<T> {
    const id = `r_${++this.reqSeq}`
    const frame: RemoteFrame = { type: 'req', id, method, params }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (target.pending.delete(id)) {
          reject(new Error(`RPC timeout: ${method}`))
        }
      }, this.requestTimeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      target.pending.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      })
      void target.conn.channel.send(JSON.stringify(frame)).catch((err) => {
        if (target.pending.delete(id)) {
          clearTimeout(timer)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      })
    })
  }

  private handleFrame(wrapper: ActiveConnectionWrapper, raw: string): void {
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return
    }
    const parsed = RemoteFrameSchema.safeParse(json)
    if (!parsed.success) return
    const frame = parsed.data

    if (frame.type === 'pong') {
      wrapper.heartbeat.handlePong(frame.ts)
      return
    }
    if (frame.type === 'ping') {
      void wrapper.conn.channel
        .send(JSON.stringify({ type: 'pong', ts: frame.ts } satisfies RemoteFrame))
        .catch(() => undefined)
      return
    }
    if (frame.type === 'res') {
      const pending = wrapper.pending.get(frame.id)
      if (!pending) return
      wrapper.pending.delete(frame.id)
      clearTimeout(pending.timer)
      if (frame.ok) {
        pending.resolve(frame.data)
      } else {
        pending.reject(new RemoteAuthError(frame.error.code, frame.error.message, false))
      }
      return
    }
    if (frame.type === 'event') {
      // Ignore stale events from a superseded connection during make-before-break handoff.
      if (this.active !== wrapper) return
      if (frame.topic === 'directory.delta') {
        const delta = frame.data as RemoteDirectoryDelta
        const res = this.directory.applyDelta(delta)
        if (res.needsResync) {
          void this.fetchDirectory().catch(() => undefined)
        } else if (res.applied && this.activeHost) {
          void this.storage.saveCachedDirectory(this.activeHost.hostId, delta.snapshot)
        }
        return
      }
      if (frame.topic === 'agent:event') {
        const ev = frame.data as AgentEvent
        const tlState = this.timeline.applyAgentEvent(ev, frame.seq)
        if (this.activeHost) {
          void this.storage.saveCachedTimeline(this.activeHost.hostId, ev.sessionId, tlState)
        }
        if (
          ev.type === 'run-done' ||
          ev.type === 'run-error' ||
          ev.type === 'run-cancelled'
        ) {
          void this.fetchTimeline({ sessionId: ev.sessionId, useCursor: false }).catch(() => undefined)
        }
        for (const fn of this.agentEventListeners) {
          try {
            fn(ev, frame.seq)
          } catch {
            // ignore
          }
        }
        return
      }
      if (frame.topic === 'agent:pane-event') {
        const checked = AgentPaneEventSchema.safeParse(frame.data)
        if (!checked.success) return
        const ev = checked.data as AgentPaneEvent
        const tlState = this.timeline.applyPaneEvent(ev, frame.seq)
        if (this.activeHost) {
          void this.storage.saveCachedTimeline(this.activeHost.hostId, ev.sessionId, tlState)
        }
        for (const fn of this.paneEventListeners) {
          try {
            fn(ev, frame.seq)
          } catch {
            // ignore
          }
        }
      }
    }
  }

  private setState(state: RemoteClientConnectionState, error: string | null): void {
    this.state = state
    this.lastError = error
    this.emitState()
  }

  private emitState(): void {
    const status = this.getStatus()
    for (const fn of this.stateListeners) {
      try {
        fn(status)
      } catch {
        // ignore
      }
    }
  }
}
