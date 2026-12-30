/**
 * Cloudflare Workers + Durable Objects adapter for @superagent/remote-relay.
 *
 * Uses WebSocket Hibernation API per `routeId` Durable Object instance.
 * Protocol-level pings are answered automatically at the edge without waking the DO.
 */
import {
  DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES,
  DEFAULT_CONTROL_KILL_DELAY_MS,
  DEFAULT_CONTROL_SYNC_DELAY_MS,
  DEFAULT_EARLY_BUFFER_MAX_BYTES,
  DEFAULT_EARLY_BUFFER_MAX_FRAMES,
  DEFAULT_MAX_CLIENTS_PER_ROUTE,
  DEFAULT_MAX_FRAME_BYTES,
  messageByteLength,
  validateRelayUpgrade,
  type RelayControlMessage,
  type RelayRole,
} from './core'

export interface CFWebSocket {
  send(data: string | ArrayBuffer | ArrayBufferView): void
  close(code?: number, reason?: string): void
  serializeAttachment(value: unknown): void
  deserializeAttachment(): unknown
  readonly readyState?: number
  readonly bufferedAmount?: number
}

export interface CFWebSocketPair {
  0: CFWebSocket
  1: CFWebSocket
}

export interface CFDurableObjectState {
  acceptWebSocket(ws: CFWebSocket, tags?: string[]): void
  getWebSockets(tag?: string): CFWebSocket[]
}

export interface CFDurableObjectStub {
  fetch(request: Request): Promise<Response>
}

export interface CFDurableObjectNamespace {
  idFromName(name: string): unknown
  get(id: unknown): CFDurableObjectStub
}

export interface RelayWorkerEnv {
  RELAY: CFDurableObjectNamespace
  RELAY_JOIN_TOKEN?: string
  RELAY_MAX_CLIENTS_PER_ROUTE?: string
}

interface CFResponseInit extends ResponseInit {
  webSocket?: CFWebSocket
}

interface RelayAttachment {
  role: RelayRole
  routeId: string
  connectionId: string
  isServerControl: boolean
  isServerData: boolean
  createdAt: number
}

interface BufferedFrameEntry {
  frames: Array<string | Uint8Array>
  totalBytes: number
}

const WORKER_START_TS = Date.now()

function readAttachment(ws: CFWebSocket): RelayAttachment | null {
  try {
    const raw = ws.deserializeAttachment()
    if (!raw || typeof raw !== 'object') return null
    const rec = raw as Record<string, unknown>
    if (
      (rec.role === 'server' || rec.role === 'client') &&
      typeof rec.routeId === 'string' &&
      typeof rec.connectionId === 'string'
    ) {
      return {
        role: rec.role,
        routeId: rec.routeId,
        connectionId: rec.connectionId,
        isServerControl: Boolean(rec.isServerControl),
        isServerData: Boolean(rec.isServerData),
        createdAt: typeof rec.createdAt === 'number' ? rec.createdAt : Date.now(),
      }
    }
  } catch {
    // ignore invalid attachment
  }
  return null
}

function getWebSocketPairCtor(): new () => CFWebSocketPair {
  const ctor = Reflect.get(globalThis, 'WebSocketPair') as unknown
  if (typeof ctor !== 'function') {
    throw new Error('WebSocketPair is not available in this runtime')
  }
  return ctor as new () => CFWebSocketPair
}

function toUint8Array(message: string | ArrayBuffer | ArrayBufferView): string | Uint8Array {
  if (typeof message === 'string') return message
  if (message instanceof Uint8Array) return message
  if (ArrayBuffer.isView(message)) {
    return new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
  }
  return new Uint8Array(message)
}

export class RelayDurableObject {
  private readonly pendingFrames = new Map<string, BufferedFrameEntry>()
  private readonly healTimers = new Map<
    string,
    {
      syncTimer: ReturnType<typeof setTimeout> | null
      killTimer: ReturnType<typeof setTimeout> | null
    }
  >()
  private readonly maxClientsPerRoute: number

  constructor(
    private readonly state: CFDurableObjectState,
    private readonly env: Partial<RelayWorkerEnv> = {}
  ) {
    const parsed = Number(env.RELAY_MAX_CLIENTS_PER_ROUTE)
    this.maxClientsPerRoute =
      Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_MAX_CLIENTS_PER_ROUTE
  }

  async fetch(request: Request): Promise<Response> {
    const upgradeHeader = request.headers.get('Upgrade')
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response(JSON.stringify({ error: 'Upgrade Required' }), {
        status: 426,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    }

    const url = new URL(request.url)
    const check = validateRelayUpgrade({
      url,
      authHeader: request.headers.get('Authorization'),
      joinTokenHeader: request.headers.get('X-Relay-Join-Token'),
      expectedJoinToken: this.env.RELAY_JOIN_TOKEN,
      assignClientConnectionId: true,
    })
    if (!check.ok) {
      return new Response(JSON.stringify({ error: check.message }), {
        status: check.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    }

    const { role, routeId, connectionId, isServerControl, isServerData } = check.value
    const existingClientSockets =
      role === 'client' ? this.state.getWebSockets('client') : []

    if (role === 'client') {
      const distinctIds = new Set<string>()
      for (const sock of existingClientSockets) {
        const att = readAttachment(sock)
        if (att?.connectionId) distinctIds.add(att.connectionId)
      }
      if (!distinctIds.has(connectionId) && distinctIds.size >= this.maxClientsPerRoute) {
        return new Response(
          JSON.stringify({ error: `Route client limit (${this.maxClientsPerRoute}) exceeded` }),
          { status: 429, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
        )
      }
      for (const prev of this.state.getWebSockets(`client:${connectionId}`)) {
        this.safeClose(prev, 1008, 'Replaced by new client connection')
      }
    } else if (isServerControl) {
      for (const prev of this.state.getWebSockets('server-control')) {
        this.safeClose(prev, 1008, 'Replaced by new control connection')
      }
    } else if (isServerData) {
      for (const prev of this.state.getWebSockets(`server:${connectionId}`)) {
        this.safeClose(prev, 1008, 'Replaced by new data connection')
      }
      this.clearHealTimers(connectionId)
    }

    const WebSocketPairCtor = getWebSocketPairCtor()
    const pair = new WebSocketPairCtor()
    const clientSide = pair[0]
    const serverSide = pair[1]

    const tags = isServerControl
      ? ['server-control']
      : isServerData
        ? ['server', `server:${connectionId}`]
        : ['client', `client:${connectionId}`]

    this.state.acceptWebSocket(serverSide, tags)
    const attachment: RelayAttachment = {
      role,
      routeId,
      connectionId,
      isServerControl,
      isServerData,
      createdAt: Date.now(),
    }
    serverSide.serializeAttachment(attachment)

    if (isServerControl) {
      this.sendControl({ type: 'sync', connectionIds: this.listClientConnectionIds() })
    } else if (role === 'client') {
      if (this.state.getWebSockets(`server:${connectionId}`).length === 0) {
        this.sendControl({ type: 'client_connected', connectionId })
        this.scheduleControlHeal(connectionId)
      }
    } else if (isServerData) {
      this.flushEarlyBuffer(connectionId, serverSide)
    }

    return new Response(null, { status: 101, webSocket: clientSide } as CFResponseInit)
  }

  webSocketMessage(ws: CFWebSocket, rawMessage: string | ArrayBuffer | ArrayBufferView): void {
    const att = readAttachment(ws)
    if (!att || att.isServerControl) return

    const message = toUint8Array(rawMessage)
    const size = messageByteLength(message)
    if (size > DEFAULT_MAX_FRAME_BYTES) {
      this.safeClose(ws, 1009, 'Frame exceeds 2 MiB limit')
      return
    }

    if (att.isServerData) {
      const targets = this.state.getWebSockets(`client:${att.connectionId}`)
      const target = targets[targets.length - 1]
      if (!target) return
      if ((target.bufferedAmount ?? 0) > DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES) {
        this.safeClose(target, 1011, 'Client backpressure limit exceeded')
        return
      }
      try {
        target.send(message)
      } catch {
        this.safeClose(target, 1011, 'Client send failed')
      }
      return
    }

    // Client message -> forward to server-data or buffer in strict FIFO order.
    const serverSockets = this.state.getWebSockets(`server:${att.connectionId}`)
    const serverData = serverSockets[serverSockets.length - 1]
    if (serverData) {
      if ((serverData.bufferedAmount ?? 0) > DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES) {
        this.safeClose(serverData, 1011, 'Server backpressure limit exceeded')
        return
      }
      try {
        serverData.send(message)
      } catch {
        this.safeClose(serverData, 1011, 'Server send failed')
      }
      return
    }

    if (!this.bufferEarlyFrame(att.connectionId, message, size)) {
      this.safeClose(ws, 1009, 'Early frame buffer exceeded')
    }
  }

  webSocketClose(ws: CFWebSocket): void {
    this.handleSocketGone(ws)
  }

  webSocketError(ws: CFWebSocket): void {
    this.handleSocketGone(ws)
  }

  private handleSocketGone(ws: CFWebSocket): void {
    const att = readAttachment(ws)
    if (!att || att.isServerControl) return

    if (att.isServerData) {
      const remaining = this.state.getWebSockets(`server:${att.connectionId}`).filter((s) => s !== ws)
      if (remaining.length > 0) return
      this.clearHealTimers(att.connectionId)
      this.pendingFrames.delete(att.connectionId)
      for (const client of this.state.getWebSockets(`client:${att.connectionId}`)) {
        this.safeClose(client, 1012, 'Server disconnected')
      }
      return
    }

    // Client socket closed.
    const remaining = this.state.getWebSockets(`client:${att.connectionId}`).filter((s) => s !== ws)
    if (remaining.length > 0) return
    this.clearHealTimers(att.connectionId)
    this.pendingFrames.delete(att.connectionId)
    for (const serverData of this.state.getWebSockets(`server:${att.connectionId}`)) {
      this.safeClose(serverData, 1000, 'Client disconnected')
    }
    this.sendControl({ type: 'client_disconnected', connectionId: att.connectionId })
  }

  private listClientConnectionIds(): string[] {
    const ids = new Set<string>()
    for (const sock of this.state.getWebSockets('client')) {
      const att = readAttachment(sock)
      if (att?.connectionId) ids.add(att.connectionId)
    }
    return Array.from(ids)
  }

  private sendControl(payload: RelayControlMessage): void {
    const text = JSON.stringify(payload)
    for (const ctrl of this.state.getWebSockets('server-control')) {
      try {
        ctrl.send(text)
      } catch {
        this.safeClose(ctrl, 1011, 'Control send failed')
      }
    }
  }

  private scheduleControlHeal(connectionId: string): void {
    this.clearHealTimers(connectionId)
    const entry: {
      syncTimer: ReturnType<typeof setTimeout> | null
      killTimer: ReturnType<typeof setTimeout> | null
    } = { syncTimer: null, killTimer: null }
    this.healTimers.set(connectionId, entry)

    entry.syncTimer = setTimeout(() => {
      entry.syncTimer = null
      if (
        this.state.getWebSockets(`client:${connectionId}`).length === 0 ||
        this.state.getWebSockets(`server:${connectionId}`).length > 0
      ) {
        this.clearHealTimers(connectionId)
        return
      }
      this.sendControl({ type: 'sync', connectionIds: this.listClientConnectionIds() })
      entry.killTimer = setTimeout(() => {
        entry.killTimer = null
        if (
          this.state.getWebSockets(`client:${connectionId}`).length === 0 ||
          this.state.getWebSockets(`server:${connectionId}`).length > 0
        ) {
          this.clearHealTimers(connectionId)
          return
        }
        for (const ctrl of this.state.getWebSockets('server-control')) {
          this.safeClose(ctrl, 1011, 'Control unresponsive')
        }
        this.clearHealTimers(connectionId)
      }, DEFAULT_CONTROL_KILL_DELAY_MS)
    }, DEFAULT_CONTROL_SYNC_DELAY_MS)
  }

  private clearHealTimers(connectionId: string): void {
    const entry = this.healTimers.get(connectionId)
    if (!entry) return
    if (entry.syncTimer) clearTimeout(entry.syncTimer)
    if (entry.killTimer) clearTimeout(entry.killTimer)
    this.healTimers.delete(connectionId)
  }

  private bufferEarlyFrame(
    connectionId: string,
    data: string | Uint8Array,
    size: number
  ): boolean {
    let entry = this.pendingFrames.get(connectionId)
    if (!entry) {
      entry = { frames: [], totalBytes: 0 }
      this.pendingFrames.set(connectionId, entry)
    }
    if (
      entry.frames.length + 1 > DEFAULT_EARLY_BUFFER_MAX_FRAMES ||
      entry.totalBytes + size > DEFAULT_EARLY_BUFFER_MAX_BYTES
    ) {
      return false
    }
    entry.frames.push(typeof data === 'string' ? data : data.slice())
    entry.totalBytes += size
    return true
  }

  private flushEarlyBuffer(connectionId: string, serverData: CFWebSocket): void {
    const entry = this.pendingFrames.get(connectionId)
    if (!entry || entry.frames.length === 0) return
    this.pendingFrames.delete(connectionId)
    for (let i = 0; i < entry.frames.length; i += 1) {
      if ((serverData.bufferedAmount ?? 0) > DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES) {
        const remaining = entry.frames.slice(i)
        const totalBytes = remaining.reduce((sum, f) => sum + messageByteLength(f), 0)
        this.pendingFrames.set(connectionId, { frames: remaining, totalBytes })
        this.safeClose(serverData, 1011, 'Server flush backpressure')
        return
      }
      try {
        serverData.send(entry.frames[i])
      } catch {
        const remaining = entry.frames.slice(i)
        const totalBytes = remaining.reduce((sum, f) => sum + messageByteLength(f), 0)
        this.pendingFrames.set(connectionId, { frames: remaining, totalBytes })
        this.safeClose(serverData, 1011, 'Server flush failed')
        return
      }
      if ((serverData.bufferedAmount ?? 0) > DEFAULT_BACKPRESSURE_HIGH_WATER_BYTES) {
        const remaining = entry.frames.slice(i + 1)
        if (remaining.length > 0) {
          const totalBytes = remaining.reduce((sum, f) => sum + messageByteLength(f), 0)
          this.pendingFrames.set(connectionId, { frames: remaining, totalBytes })
        }
        this.safeClose(serverData, 1011, 'Server flush backpressure')
        return
      }
    }
  }

  private safeClose(ws: CFWebSocket, code: number, reason: string): void {
    try {
      ws.close(code, reason.slice(0, 120))
    } catch {
      // ignore
    }
  }
}

export default {
  async fetch(request: Request, env: RelayWorkerEnv): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/healthz' && request.method.toUpperCase() === 'GET') {
      return new Response(
        JSON.stringify({
          status: 'ok',
          uptimeSec: Math.max(0, Math.floor((Date.now() - WORKER_START_TS) / 1000)),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
      )
    }
    if (url.pathname !== '/ws') {
      return new Response(JSON.stringify({ error: 'Not Found' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    }
    const upgradeHeader = request.headers.get('Upgrade')
    if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
      return new Response(JSON.stringify({ error: 'Upgrade Required' }), {
        status: 426,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    }

    const check = validateRelayUpgrade({
      url,
      authHeader: request.headers.get('Authorization'),
      joinTokenHeader: request.headers.get('X-Relay-Join-Token'),
      expectedJoinToken: env.RELAY_JOIN_TOKEN,
      assignClientConnectionId: false,
    })
    if (!check.ok) {
      return new Response(JSON.stringify({ error: check.message }), {
        status: check.status,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      })
    }

    const id = env.RELAY.idFromName(check.value.routeId)
    const stub = env.RELAY.get(id)
    return stub.fetch(request)
  },
}
