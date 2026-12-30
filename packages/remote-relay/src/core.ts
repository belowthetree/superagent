import {
  bytesToHex,
  isPreimageRouteId,
  randomBytes,
  utf8Encode,
  verifyRelayJoinToken,
  verifyRelayPreimageAuth,
} from '@superagent/remote-protocol'

export type RelayRole = 'server' | 'client'
export type RelayMessageData = string | Uint8Array

export const RELAY_PROTOCOL_VERSION = '2'
export const DEFAULT_MAX_CLIENTS_PER_ROUTE = 16
export const DEFAULT_MAX_FRAME_BYTES = 2 * 1024 * 1024 // 2 MiB
export const DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES = 8 * 1024 * 1024 // 8 MiB
export const DEFAULT_EARLY_BUFFER_MAX_FRAMES = 200
export const DEFAULT_EARLY_BUFFER_MAX_BYTES = 4 * 1024 * 1024 // 4 MiB
export const DEFAULT_CONTROL_SYNC_DELAY_MS = 10_000
export const DEFAULT_CONTROL_KILL_DELAY_MS = 5_000
export const DEFAULT_RATE_LIMIT_MAX_CONNECTIONS = 60
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000

const CONNECTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

export interface RelaySocketLike {
  send(data: RelayMessageData): void
  close(code?: number, reason?: string): void
  getBufferedAmount(): number
  isOpen(): boolean
}

export interface RelayRouterCoreOptions {
  joinToken?: string
  maxClientsPerRoute?: number
  maxFrameBytes?: number
  backpressureHighWaterBytes?: number
  earlyBufferMaxFrames?: number
  earlyBufferMaxBytes?: number
  controlSyncDelayMs?: number
  controlKillDelayMs?: number
  rateLimitMaxConnections?: number
  rateLimitWindowMs?: number
  now?: () => number
}

export interface ValidatedRelayUpgrade {
  role: RelayRole
  routeId: string
  connectionId: string
  isServerControl: boolean
  isServerData: boolean
}

export type RelayUpgradeValidationResult =
  | { ok: true; value: ValidatedRelayUpgrade }
  | { ok: false; status: number; message: string }

export interface RelayControlMessage {
  type: 'sync' | 'client_connected' | 'client_disconnected'
  connectionIds?: string[]
  connectionId?: string
}

export function generateConnectionId(): string {
  return `conn_${bytesToHex(randomBytes(8))}`
}

export function messageByteLength(data: RelayMessageData): number {
  if (typeof data === 'string') {
    return utf8Encode(data).byteLength
  }
  return data.byteLength
}

export function validateRelayUpgrade(params: {
  url: URL
  authHeader?: string | null
  joinTokenHeader?: string | null
  expectedJoinToken?: string | null
  assignClientConnectionId?: boolean
}): RelayUpgradeValidationResult {
  const version = (params.url.searchParams.get('v') ?? '').trim()
  if (version !== RELAY_PROTOCOL_VERSION) {
    return { ok: false, status: 400, message: 'Invalid or missing v parameter (expected v=2)' }
  }

  const roleRaw = (params.url.searchParams.get('role') ?? '').trim()
  if (roleRaw !== 'server' && roleRaw !== 'client') {
    return { ok: false, status: 400, message: 'Invalid or missing role parameter' }
  }
  const role: RelayRole = roleRaw

  const routeId = (params.url.searchParams.get('routeId') ?? '').trim()
  if (!isPreimageRouteId(routeId)) {
    return { ok: false, status: 403, message: 'Invalid self-proving routeId' }
  }

  const rawConnId = (params.url.searchParams.get('connectionId') ?? '').trim()
  if (rawConnId.length > 0 && !CONNECTION_ID_RE.test(rawConnId)) {
    return { ok: false, status: 400, message: 'Invalid connectionId format' }
  }

  if (role === 'server') {
    if (!verifyRelayJoinToken(params.expectedJoinToken, params.joinTokenHeader)) {
      return { ok: false, status: 403, message: 'Invalid relay join token' }
    }
    const auth = verifyRelayPreimageAuth(routeId, params.authHeader)
    if (!auth.ok) {
      return { ok: false, status: 403, message: `Route authentication failed: ${auth.reason}` }
    }
  }

  const connectionId =
    role === 'client' && rawConnId.length === 0 && params.assignClientConnectionId !== false
      ? generateConnectionId()
      : rawConnId

  return {
    ok: true,
    value: {
      role,
      routeId,
      connectionId,
      isServerControl: role === 'server' && connectionId.length === 0,
      isServerData: role === 'server' && connectionId.length > 0,
    },
  }
}

export class SlidingWindowRateLimiter {
  private static readonly PRUNE_EVERY_CALLS = 256
  private static readonly PRUNE_MAX_KEYS = 2048

  private readonly hits = new Map<string, number[]>()
  private callsSincePrune = 0
  private lastPruneAt = 0

  constructor(
    private readonly maxConnections: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {}

  get size(): number {
    return this.hits.size
  }

  allow(key: string): boolean {
    if (this.maxConnections <= 0 || this.windowMs <= 0) return true
    const current = this.now()
    this.callsSincePrune += 1
    if (
      this.hits.size >= SlidingWindowRateLimiter.PRUNE_MAX_KEYS ||
      this.callsSincePrune >= SlidingWindowRateLimiter.PRUNE_EVERY_CALLS ||
      (this.lastPruneAt > 0 && current - this.lastPruneAt >= this.windowMs)
    ) {
      this.prune()
      this.callsSincePrune = 0
      this.lastPruneAt = current
    } else if (this.lastPruneAt === 0) {
      this.lastPruneAt = current
    }
    const cutoff = current - this.windowMs
    const bucket = this.hits.get(key)
    if (!bucket) {
      this.hits.set(key, [current])
      return true
    }
    let firstValid = 0
    while (firstValid < bucket.length && bucket[firstValid] <= cutoff) {
      firstValid += 1
    }
    if (firstValid > 0) {
      bucket.splice(0, firstValid)
    }
    if (bucket.length >= this.maxConnections) {
      return false
    }
    bucket.push(current)
    return true
  }

  prune(): void {
    const cutoff = this.now() - this.windowMs
    for (const [key, bucket] of this.hits.entries()) {
      let firstValid = 0
      while (firstValid < bucket.length && bucket[firstValid] <= cutoff) {
        firstValid += 1
      }
      if (firstValid >= bucket.length) {
        this.hits.delete(key)
      } else if (firstValid > 0) {
        bucket.splice(0, firstValid)
      }
    }
  }

  clear(): void {
    this.hits.clear()
    this.callsSincePrune = 0
    this.lastPruneAt = 0
  }
}

interface EarlyFrameBuffer {
  frames: RelayMessageData[]
  totalBytes: number
}

interface HealTimers {
  syncTimer: ReturnType<typeof setTimeout> | null
  killTimer: ReturnType<typeof setTimeout> | null
}

interface RouteState {
  control: RelaySocketLike | null
  clients: Map<string, RelaySocketLike>
  serverData: Map<string, RelaySocketLike>
  earlyBuffers: Map<string, EarlyFrameBuffer>
  healTimers: Map<string, HealTimers>
}

export interface RelayConnectionHandle {
  role: RelayRole
  routeId: string
  connectionId: string
  isServerControl: boolean
  isServerData: boolean
  onMessage(data: RelayMessageData): void
  onClose(): void
}

function unrefTimeout(handle: ReturnType<typeof setTimeout>): void {
  if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref()
  }
}

export class RelayRouterCore {
  readonly options: Required<Omit<RelayRouterCoreOptions, 'joinToken' | 'now'>> & {
    joinToken?: string
    now: () => number
  }
  private readonly routes = new Map<string, RouteState>()
  private readonly rateLimiter: SlidingWindowRateLimiter
  private disposed = false

  constructor(options: RelayRouterCoreOptions = {}) {
    this.options = {
      joinToken: options.joinToken,
      maxClientsPerRoute: options.maxClientsPerRoute ?? DEFAULT_MAX_CLIENTS_PER_ROUTE,
      maxFrameBytes: options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES,
      backpressureHighWaterBytes:
        options.backpressureHighWaterBytes ?? DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES,
      earlyBufferMaxFrames: options.earlyBufferMaxFrames ?? DEFAULT_EARLY_BUFFER_MAX_FRAMES,
      earlyBufferMaxBytes: options.earlyBufferMaxBytes ?? DEFAULT_EARLY_BUFFER_MAX_BYTES,
      controlSyncDelayMs: options.controlSyncDelayMs ?? DEFAULT_CONTROL_SYNC_DELAY_MS,
      controlKillDelayMs: options.controlKillDelayMs ?? DEFAULT_CONTROL_KILL_DELAY_MS,
      rateLimitMaxConnections:
        options.rateLimitMaxConnections ?? DEFAULT_RATE_LIMIT_MAX_CONNECTIONS,
      rateLimitWindowMs: options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS,
      now: options.now ?? Date.now,
    }
    this.rateLimiter = new SlidingWindowRateLimiter(
      this.options.rateLimitMaxConnections,
      this.options.rateLimitWindowMs,
      this.options.now
    )
  }

  checkRateLimit(clientIp: string): boolean {
    return this.rateLimiter.allow(clientIp || 'unknown')
  }

  validateUpgrade(params: {
    url: URL
    authHeader?: string | null
    joinTokenHeader?: string | null
    clientIp?: string
  }): RelayUpgradeValidationResult {
    if (params.clientIp !== undefined && !this.checkRateLimit(params.clientIp)) {
      return { ok: false, status: 429, message: 'Too many connection attempts' }
    }
    return validateRelayUpgrade({
      url: params.url,
      authHeader: params.authHeader,
      joinTokenHeader: params.joinTokenHeader,
      expectedJoinToken: this.options.joinToken,
      assignClientConnectionId: true,
    })
  }

  attach(
    upgrade: ValidatedRelayUpgrade,
    socket: RelaySocketLike
  ): RelayConnectionHandle | { rejected: true; code: number; reason: string } {
    if (this.disposed) {
      return { rejected: true, code: 1001, reason: 'Relay shutting down' }
    }

    const route = this.getOrCreateRoute(upgrade.routeId)

    if (upgrade.isServerControl) {
      const prev = route.control
      route.control = socket
      if (prev && prev !== socket) {
        this.safeClose(prev, 1008, 'Replaced by new control connection')
      }
      this.sendControl(route, {
        type: 'sync',
        connectionIds: Array.from(route.clients.keys()),
      })
      return {
        ...upgrade,
        onMessage: () => {
          // Protocol-level ping/pong only; application JSON on control channel is ignored.
        },
        onClose: () => {
          if (route.control === socket) {
            route.control = null
          }
          this.cleanupRouteIfEmpty(upgrade.routeId)
        },
      }
    }

    if (upgrade.isServerData) {
      const cid = upgrade.connectionId
      const prev = route.serverData.get(cid)
      route.serverData.set(cid, socket)
      this.clearHealTimers(route, cid)
      if (prev && prev !== socket) {
        this.safeClose(prev, 1008, 'Replaced by new data connection')
      }
      this.flushEarlyBuffer(route, cid, socket)
      return {
        ...upgrade,
        onMessage: (data) => {
          if (this.disposed || route.serverData.get(cid) !== socket) return
          const size = messageByteLength(data)
          if (size > this.options.maxFrameBytes) {
            this.safeClose(socket, 1009, 'Frame exceeds 2 MiB limit')
            return
          }
          const client = route.clients.get(cid)
          if (!client || !client.isOpen()) return
          this.forwardOrDisconnect(client, data, () => {
            if (route.clients.get(cid) === client) {
              this.disconnectClient(route, cid, 1011, 'Client backpressure limit exceeded')
            }
          })
        },
        onClose: () => {
          if (route.serverData.get(cid) !== socket) {
            // Replaced by a newer server data socket; do not cascade-close the mobile client.
            return
          }
          route.serverData.delete(cid)
          const client = route.clients.get(cid)
          if (client) {
            route.clients.delete(cid)
            this.clearHealTimers(route, cid)
            route.earlyBuffers.delete(cid)
            this.safeClose(client, 1012, 'Server disconnected')
          }
          this.cleanupRouteIfEmpty(upgrade.routeId)
        },
      }
    }

    // role === 'client'
    const cid = upgrade.connectionId
    const replacing = route.clients.has(cid)
    if (!replacing && route.clients.size >= this.options.maxClientsPerRoute) {
      return {
        rejected: true,
        code: 1013,
        reason: `Route client limit (${this.options.maxClientsPerRoute}) exceeded`,
      }
    }

    const prevClient = route.clients.get(cid)
    route.clients.set(cid, socket)
    if (prevClient && prevClient !== socket) {
      this.safeClose(prevClient, 1008, 'Replaced by new client connection')
    }

    if (!route.serverData.has(cid)) {
      this.sendControl(route, { type: 'client_connected', connectionId: cid })
      this.scheduleControlHeal(upgrade.routeId, route, cid)
    }

    return {
      ...upgrade,
      onMessage: (data) => {
        if (this.disposed || route.clients.get(cid) !== socket) return
        const size = messageByteLength(data)
        if (size > this.options.maxFrameBytes) {
          this.safeClose(socket, 1009, 'Frame exceeds 2 MiB limit')
          return
        }
        const serverData = route.serverData.get(cid)
        if (serverData && serverData.isOpen()) {
          this.forwardOrDisconnect(serverData, data, () => {
            if (route.serverData.get(cid) === serverData) {
              this.safeClose(serverData, 1011, 'Server backpressure limit exceeded')
            }
          })
          return
        }
        const ok = this.bufferEarlyFrame(route, cid, data, size)
        if (!ok) {
          this.safeClose(socket, 1009, 'Early frame buffer exceeded')
        }
      },
      onClose: () => {
        if (route.clients.get(cid) !== socket) {
          return
        }
        route.clients.delete(cid)
        this.clearHealTimers(route, cid)
        route.earlyBuffers.delete(cid)
        const serverData = route.serverData.get(cid)
        if (serverData) {
          route.serverData.delete(cid)
          this.safeClose(serverData, 1000, 'Client disconnected')
        }
        this.sendControl(route, { type: 'client_disconnected', connectionId: cid })
        this.cleanupRouteIfEmpty(upgrade.routeId)
      },
    }
  }

  getRouteSnapshot(routeId: string): {
    hasControl: boolean
    clientIds: string[]
    serverDataIds: string[]
    bufferedCounts: Record<string, number>
  } {
    const route = this.routes.get(routeId)
    if (!route) {
      return { hasControl: false, clientIds: [], serverDataIds: [], bufferedCounts: {} }
    }
    const bufferedCounts: Record<string, number> = {}
    for (const [cid, buf] of route.earlyBuffers.entries()) {
      bufferedCounts[cid] = buf.frames.length
    }
    return {
      hasControl: Boolean(route.control && route.control.isOpen()),
      clientIds: Array.from(route.clients.keys()),
      serverDataIds: Array.from(route.serverData.keys()),
      bufferedCounts,
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const route of this.routes.values()) {
      for (const cid of Array.from(route.healTimers.keys())) {
        this.clearHealTimers(route, cid)
      }
      route.earlyBuffers.clear()
      if (route.control) {
        const ctrl = route.control
        route.control = null
        this.safeClose(ctrl, 1001, 'Relay shutting down')
      }
      for (const sock of Array.from(route.serverData.values())) {
        this.safeClose(sock, 1001, 'Relay shutting down')
      }
      route.serverData.clear()
      for (const sock of Array.from(route.clients.values())) {
        this.safeClose(sock, 1001, 'Relay shutting down')
      }
      route.clients.clear()
    }
    this.routes.clear()
    this.rateLimiter.clear()
  }

  private getOrCreateRoute(routeId: string): RouteState {
    let route = this.routes.get(routeId)
    if (!route) {
      route = {
        control: null,
        clients: new Map(),
        serverData: new Map(),
        earlyBuffers: new Map(),
        healTimers: new Map(),
      }
      this.routes.set(routeId, route)
    }
    return route
  }

  private cleanupRouteIfEmpty(routeId: string): void {
    const route = this.routes.get(routeId)
    if (!route) return
    if (
      !route.control &&
      route.clients.size === 0 &&
      route.serverData.size === 0 &&
      route.earlyBuffers.size === 0 &&
      route.healTimers.size === 0
    ) {
      this.routes.delete(routeId)
    }
  }

  private disconnectClient(
    route: RouteState,
    cid: string,
    code: number,
    reason: string
  ): void {
    const client = route.clients.get(cid)
    if (!client) return
    route.clients.delete(cid)
    this.clearHealTimers(route, cid)
    route.earlyBuffers.delete(cid)
    this.safeClose(client, code, reason)
    const serverData = route.serverData.get(cid)
    if (serverData) {
      route.serverData.delete(cid)
      this.safeClose(serverData, 1000, 'Client disconnected')
    }
    this.sendControl(route, { type: 'client_disconnected', connectionId: cid })
  }

  private sendControl(route: RouteState, payload: RelayControlMessage): void {
    const ctrl = route.control
    if (!ctrl || !ctrl.isOpen()) return
    try {
      ctrl.send(JSON.stringify(payload))
    } catch {
      this.safeClose(ctrl, 1011, 'Control send failed')
    }
  }

  private scheduleControlHeal(routeId: string, route: RouteState, cid: string): void {
    this.clearHealTimers(route, cid)
    const timers: HealTimers = { syncTimer: null, killTimer: null }
    route.healTimers.set(cid, timers)

    timers.syncTimer = setTimeout(() => {
      timers.syncTimer = null
      if (this.disposed || this.routes.get(routeId) !== route) return
      if (!route.clients.has(cid) || route.serverData.has(cid)) {
        this.clearHealTimers(route, cid)
        return
      }
      this.sendControl(route, {
        type: 'sync',
        connectionIds: Array.from(route.clients.keys()),
      })
      timers.killTimer = setTimeout(() => {
        timers.killTimer = null
        if (this.disposed || this.routes.get(routeId) !== route) return
        if (!route.clients.has(cid) || route.serverData.has(cid)) {
          this.clearHealTimers(route, cid)
          return
        }
        const ctrl = route.control
        if (ctrl) {
          route.control = null
          this.safeClose(ctrl, 1011, 'Control unresponsive')
        }
        this.clearHealTimers(route, cid)
      }, this.options.controlKillDelayMs)
      unrefTimeout(timers.killTimer)
    }, this.options.controlSyncDelayMs)
    unrefTimeout(timers.syncTimer)
  }

  private clearHealTimers(route: RouteState, cid: string): void {
    const timers = route.healTimers.get(cid)
    if (!timers) return
    if (timers.syncTimer) clearTimeout(timers.syncTimer)
    if (timers.killTimer) clearTimeout(timers.killTimer)
    route.healTimers.delete(cid)
  }

  private bufferEarlyFrame(
    route: RouteState,
    cid: string,
    data: RelayMessageData,
    size: number
  ): boolean {
    let buf = route.earlyBuffers.get(cid)
    if (!buf) {
      buf = { frames: [], totalBytes: 0 }
      route.earlyBuffers.set(cid, buf)
    }
    if (
      buf.frames.length + 1 > this.options.earlyBufferMaxFrames ||
      buf.totalBytes + size > this.options.earlyBufferMaxBytes
    ) {
      return false
    }
    const stored = typeof data === 'string' ? data : data.slice()
    buf.frames.push(stored)
    buf.totalBytes += size
    return true
  }

  private flushEarlyBuffer(route: RouteState, cid: string, serverData: RelaySocketLike): void {
    const buf = route.earlyBuffers.get(cid)
    if (!buf || buf.frames.length === 0) return
    route.earlyBuffers.delete(cid)
    for (let i = 0; i < buf.frames.length; i += 1) {
      const frame = buf.frames[i]
      if (!serverData.isOpen() || serverData.getBufferedAmount() > this.options.backpressureHighWaterBytes) {
        const remaining = buf.frames.slice(i)
        const remainingBytes = remaining.reduce((sum, f) => sum + messageByteLength(f), 0)
        route.earlyBuffers.set(cid, { frames: remaining, totalBytes: remainingBytes })
        this.safeClose(serverData, 1011, 'Server flush backpressure')
        return
      }
      try {
        serverData.send(frame)
      } catch {
        const remaining = buf.frames.slice(i)
        const remainingBytes = remaining.reduce((sum, f) => sum + messageByteLength(f), 0)
        route.earlyBuffers.set(cid, { frames: remaining, totalBytes: remainingBytes })
        this.safeClose(serverData, 1011, 'Server flush failed')
        return
      }
    }
  }

  private forwardOrDisconnect(
    target: RelaySocketLike,
    data: RelayMessageData,
    onBackpressure: () => void
  ): void {
    if (target.getBufferedAmount() > this.options.backpressureHighWaterBytes) {
      onBackpressure()
      return
    }
    try {
      target.send(data)
    } catch {
      onBackpressure()
      return
    }
    if (target.getBufferedAmount() > this.options.backpressureHighWaterBytes) {
      onBackpressure()
    }
  }

  private safeClose(socket: RelaySocketLike, code: number, reason: string): void {
    try {
      if (socket.isOpen()) {
        socket.close(code, reason)
      }
    } catch {
      // ignore close race
    }
  }
}
