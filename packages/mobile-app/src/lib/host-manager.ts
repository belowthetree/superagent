import {
  RemoteClient,
  type NetworkType,
  type RemoteClientStatus,
  type StoredHostProfile,
  type TimelineSessionState,
  type WebSocketFactory,
} from '@superagent/remote-client'
import {
  parsePairingUri,
  type RemoteDirectorySnapshot,
} from '@superagent/remote-protocol'
import type {
  AgentEvent,
  RemoteConnectionChannelKind,
} from '@superagent/shared'
import {
  createPolicyCheckedWsFactory,
  validateRemoteHostEndpoints,
} from './network-policy'
import {
  postHighPriorityNotification,
  startKeepAlive,
  stopKeepAlive,
  updateKeepAlive,
} from './native-bridge'
import { KeystoreBackedRemoteStorage } from './secure-storage'

export interface DiagnosticLogEntry {
  ts: number
  level: 'info' | 'warn' | 'error'
  tag: string
  message: string
}

const MAX_LOG_ENTRIES = 200

const SENSITIVE_PATTERNS: ReadonlyArray<RegExp> = [
  /(invite=)[^&\s"']+/gi,
  /(pk=)[^&\s"']+/gi,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /("(?:apiKey|secretKey|routeSecret|joinToken|invite|token)"\s*:\s*")[^"]*(")/gi,
  /(X-Relay-Join-Token["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
]

export function redactSensitiveText(input: string): string {
  let out = input
  for (const re of SENSITIVE_PATTERNS) {
    out = out.replace(re, (_match, prefix: string, suffix?: string) =>
      typeof suffix === 'string' && _match.includes(':')
        ? `${prefix}[REDACTED]${suffix}`
        : `${prefix}[REDACTED]`
    )
  }
  return out
}

export function formatChannelLabel(kind: RemoteConnectionChannelKind | null): string {
  switch (kind) {
    case 'tailscale':
      return 'Tailscale'
    case 'lan':
      return 'LAN 直连'
    case 'proxy':
      return '反代直连'
    case 'loopback':
      return '本机直连'
    case 'relay':
      return '中继 E2EE'
    default:
      return '未连接'
  }
}

export interface HostManagerOptions {
  storage?: KeystoreBackedRemoteStorage
  wsFactory?: WebSocketFactory
  keepAliveEnabled?: boolean
  notificationsEnabled?: boolean
}

export interface HostManagerSnapshot {
  hosts: StoredHostProfile[]
  activeHostId: string | null
  status: RemoteClientStatus
  directory: RemoteDirectorySnapshot | null
  keepAliveEnabled: boolean
  notificationsEnabled: boolean
}

type ManagerListener = (snapshot: HostManagerSnapshot) => void

export class HostManager {
  readonly storage: KeystoreBackedRemoteStorage
  readonly client: RemoteClient

  private hosts: StoredHostProfile[] = []
  private activeHostId: string | null = null
  private keepAliveEnabled: boolean
  private notificationsEnabled: boolean
  private isAppInBackground = false
  private currentViewingSessionId: string | null = null
  private readonly logs: DiagnosticLogEntry[] = []
  private readonly listeners = new Set<ManagerListener>()
  private readonly timelineListeners = new Set<(sessionId: string, state: TimelineSessionState) => void>()
  private readonly notifiedIds = new Set<string>()
  private notifSeq = 100

  constructor(options: HostManagerOptions = {}) {
    this.storage = options.storage ?? new KeystoreBackedRemoteStorage()
    this.keepAliveEnabled = options.keepAliveEnabled ?? false
    this.notificationsEnabled = options.notificationsEnabled ?? true

    this.client = new RemoteClient({
      storage: this.storage,
      wsFactory: createPolicyCheckedWsFactory(options.wsFactory),
    })

    this.client.onStateChange((st) => {
      this.log('info', 'connection', `state=${st.state} channel=${st.channelKind ?? 'none'} err=${st.lastError ?? ''}`)
      if (this.keepAliveEnabled) {
        const hostName = this.getActiveHost()?.name ?? 'PC'
        if (st.state === 'connected') {
          void startKeepAlive(hostName, formatChannelLabel(st.channelKind))
        } else if (st.state === 'disconnected' || st.state === 'revoked') {
          void stopKeepAlive()
        }
      }
      this.emit()
    })

    this.client.onChannelSwitched((next, prev) => {
      this.log('info', 'handoff', `channel switched: ${prev ?? 'none'} -> ${next}`)
      if (this.keepAliveEnabled) {
        const hostName = this.getActiveHost()?.name ?? 'PC'
        void updateKeepAlive(hostName, formatChannelLabel(next))
      }
      this.emit()
    })

    this.client.directory.subscribe((snap) => {
      if (snap && this.notificationsEnabled) {
        this.checkHighPriorityDirectoryAlerts(snap)
      }
      this.emit()
    })

    this.client.timeline.subscribe((sessionId, state) => {
      for (const fn of this.timelineListeners) fn(sessionId, state)
    })

    this.client.onAgentEvent((ev) => {
      if (this.notificationsEnabled) {
        this.checkHighPriorityAgentEvent(ev)
      }
    })
  }

  log(level: DiagnosticLogEntry['level'], tag: string, message: string): void {
    this.logs.push({
      ts: Date.now(),
      level,
      tag,
      message: redactSensitiveText(message),
    })
    if (this.logs.length > MAX_LOG_ENTRIES) {
      this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES)
    }
  }

  exportSanitizedDiagnostics(): string {
    const status = this.client.getStatus()
    const payload = {
      exportedAt: new Date().toISOString(),
      hardwareKeystore: this.storage.usingHardwareKeystore,
      connection: {
        state: status.state,
        hostId: status.hostId,
        channelKind: status.channelKind,
        rttMs: status.rttMs,
        permissions: status.permissions,
        lastError: status.lastError ? redactSensitiveText(status.lastError) : null,
      },
      hostCount: this.hosts.length,
      logs: this.logs,
    }
    return redactSensitiveText(JSON.stringify(payload, null, 2))
  }

  getSnapshot(): HostManagerSnapshot {
    return {
      hosts: this.hosts,
      activeHostId: this.activeHostId,
      status: this.client.getStatus(),
      directory: this.client.directory.getSnapshot(),
      keepAliveEnabled: this.keepAliveEnabled,
      notificationsEnabled: this.notificationsEnabled,
    }
  }

  getActiveHost(): StoredHostProfile | null {
    if (!this.activeHostId) return null
    return this.hosts.find((h) => h.hostId === this.activeHostId) ?? null
  }

  setAppBackground(inBackground: boolean): void {
    this.isAppInBackground = inBackground
  }

  setViewingSession(sessionId: string | null): void {
    this.currentViewingSessionId = sessionId
    void this.client.setRemoteFocusedSession(sessionId).catch(() => undefined)
  }

  async setKeepAliveEnabled(enabled: boolean): Promise<void> {
    this.keepAliveEnabled = enabled
    if (enabled && this.client.getStatus().state === 'connected') {
      const host = this.getActiveHost()
      await startKeepAlive(host?.name ?? 'PC', formatChannelLabel(this.client.getStatus().channelKind))
    } else {
      await stopKeepAlive()
    }
    this.emit()
  }

  setNotificationsEnabled(enabled: boolean): void {
    this.notificationsEnabled = enabled
    this.emit()
  }

  async init(): Promise<void> {
    this.hosts = await this.storage.listHosts()
    if (this.hosts.length > 0 && !this.activeHostId) {
      this.activeHostId = this.hosts[0].hostId
      const cached = await this.storage.getCachedDirectory(this.activeHostId)
      if (cached) {
        this.client.directory.applySnapshot(cached)
      }
      this.emit()
      try {
        await this.connectHost(this.activeHostId)
      } catch (err) {
        this.log('warn', 'auto-connect', err instanceof Error ? err.message : String(err))
      }
    } else {
      this.emit()
    }
  }

  async pairFromUri(uri: string, deviceName?: string): Promise<StoredHostProfile> {
    const parsed = parsePairingUri(uri)
    if (!parsed.ok) {
      throw new Error(parsed.error)
    }
    const policy = validateRemoteHostEndpoints({
      direct: parsed.data.direct,
      relay: parsed.data.relay,
    })
    if (!policy.ok) {
      this.log('warn', 'policy', policy.error)
      throw new Error(policy.error)
    }
    this.log('info', 'pair', `pairing via URI (${redactSensitiveText(uri).slice(0, 80)})`)
    const profile = await this.client.pairFromUri(uri, {
      deviceName: deviceName || 'Android Phone',
      platform: 'android',
    })
    this.hosts = await this.storage.listHosts()
    this.activeHostId = profile.hostId
    await this.client.subscribeDirectory().catch(() => undefined)
    this.emit()
    return profile
  }

  async connectHost(hostId: string): Promise<void> {
    const profile = await this.storage.getHost(hostId)
    if (profile) {
      const policy = validateRemoteHostEndpoints({
        direct: profile.directEndpoints,
        relay: profile.relay,
      })
      if (!policy.ok) {
        this.log('error', 'policy', policy.error)
        throw new Error(policy.error)
      }
    }
    this.activeHostId = hostId
    this.emit()
    try {
      await this.client.connect(hostId)
      await this.client.subscribeDirectory().catch(() => undefined)
      this.hosts = await this.storage.listHosts()
      this.emit()
    } catch (err) {
      // STRICT SECURITY RULE: Never auto-delete local device keypairs on connection/auth rejection.
      this.log('error', 'connect', err instanceof Error ? err.message : String(err))
      this.emit()
      throw err
    }
  }

  /**
   * Explicitly removes a host from the mobile device.
   * Online: attempts `remote.revokeSelf` on the PC first, then deletes local keypair.
   * Offline: deletes only local profile & keypair (PC retains entry for admin revocation).
   */
  async removeHost(hostId: string): Promise<{ onlineRevoked: boolean }> {
    const wasActive = this.activeHostId === hostId
    const isOnline = wasActive && this.client.getStatus().state === 'connected'
    let onlineRevoked = false
    if (isOnline) {
      try {
        await this.client.invoke('remote.revokeSelf')
        onlineRevoked = true
      } catch {
        onlineRevoked = false
      }
      this.client.disconnect()
    }
    await this.client.removeHost(hostId, { skipRevoke: true })
    this.hosts = await this.storage.listHosts()
    if (wasActive) {
      const nextHostId = this.hosts[0]?.hostId ?? null
      this.activeHostId = nextHostId
      await stopKeepAlive()
      if (nextHostId) {
        void this.connectHost(nextHostId).catch(() => undefined)
      }
    }
    this.log('info', 'host', `removed host=${hostId} onlineRevoked=${onlineRevoked}`)
    this.emit()
    return { onlineRevoked }
  }

  async notifyNetworkChange(type: NetworkType): Promise<boolean> {
    this.log('info', 'network', `networkChanged -> ${type}`)
    return this.client.notifyNetworkChange(type)
  }

  async notifyForeground(): Promise<{ alive: boolean; hotSwitched: boolean }> {
    this.isAppInBackground = false
    return this.client.notifyAppForeground()
  }

  subscribe(listener: ManagerListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  subscribeTimeline(listener: (sessionId: string, state: TimelineSessionState) => void): () => void {
    this.timelineListeners.add(listener)
    return () => {
      this.timelineListeners.delete(listener)
    }
  }

  private emit(): void {
    const snap = this.getSnapshot()
    for (const fn of this.listeners) {
      try {
        fn(snap)
      } catch {
        // ignore
      }
    }
  }

  private checkHighPriorityAgentEvent(ev: AgentEvent): void {
    const shouldAlert = this.isAppInBackground || this.currentViewingSessionId !== ev.sessionId
    if (!shouldAlert) return
    if (ev.type === 'approval-required') {
      const key = `approval:${ev.approval.approvalId}`
      if (this.notifiedIds.has(key)) return
      this.notifiedIds.add(key)
      void postHighPriorityNotification({
        id: ++this.notifSeq,
        title: `待审批：${ev.approval.toolName}`,
        body: ev.approval.summary,
        hostId: this.activeHostId ?? undefined,
        sessionId: ev.sessionId,
      })
    } else if (ev.type === 'question-required') {
      const key = `question:${ev.question.questionId}`
      if (this.notifiedIds.has(key)) return
      this.notifiedIds.add(key)
      void postHighPriorityNotification({
        id: ++this.notifSeq,
        title: '等待你的回答',
        body: ev.question.message,
        hostId: this.activeHostId ?? undefined,
        sessionId: ev.sessionId,
      })
    }
  }

  private checkHighPriorityDirectoryAlerts(snap: RemoteDirectorySnapshot): void {
    for (const approval of snap.pendingApprovals) {
      const key = `approval:${approval.approvalId}`
      if (this.notifiedIds.has(key)) continue
      if (this.isAppInBackground || this.currentViewingSessionId !== approval.sessionId) {
        this.notifiedIds.add(key)
        void postHighPriorityNotification({
          id: ++this.notifSeq,
          title: `待审批：${approval.toolName}`,
          body: approval.summary,
          hostId: this.activeHostId ?? undefined,
          sessionId: approval.sessionId,
        })
      }
    }
    const persistent = snap.notifications?.active.filter((n) => n.displayMode === 'persistent') ?? []
    for (const notif of persistent) {
      const key = `notif:${notif.id}`
      if (this.notifiedIds.has(key)) continue
      if (this.isAppInBackground || (notif.sessionId && this.currentViewingSessionId !== notif.sessionId)) {
        this.notifiedIds.add(key)
        void postHighPriorityNotification({
          id: ++this.notifSeq,
          title: notif.title,
          body: notif.message,
          hostId: this.activeHostId ?? undefined,
          sessionId: notif.sessionId,
        })
      }
    }
  }
}
