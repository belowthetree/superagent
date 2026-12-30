import WebSocket from 'ws'
import {
  formatRelayPreimageAuthHeader,
  type RawTransport,
} from '@superagent/remote-protocol'
import type { RemoteRelayStatusState } from '@superagent/shared'
import { wrapNodeWebSocketAsRawTransport } from './ws-server'

export interface RelayClientConfig {
  url: string
  routeId: string
  routeSecret: string
  joinToken?: string
}

export interface RelayClientCallbacks {
  onDataConnection: (connectionId: string, transport: RawTransport) => void
  onStatusChange: (status: RemoteRelayStatusState, lastError?: string) => void
}

const CONTROL_PING_INTERVAL_MS = 25_000
const INITIAL_RECONNECT_DELAY_MS = 1000
const MAX_RECONNECT_DELAY_MS = 30_000

export function buildRelaySocketUrl(
  baseUrl: string,
  routeId: string,
  connectionId?: string
): string {
  const url = new URL(baseUrl)
  url.searchParams.set('v', '2')
  url.searchParams.set('role', 'server')
  url.searchParams.set('routeId', routeId)
  if (connectionId) {
    url.searchParams.set('connectionId', connectionId)
  } else {
    url.searchParams.delete('connectionId')
  }
  return url.toString()
}

export class RelayBridgeClient {
  private config: RelayClientConfig | null = null
  private controlWs: WebSocket | null = null
  private readonly dataSockets = new Map<string, WebSocket>()
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private stopped = true
  private status: RemoteRelayStatusState = 'disabled'
  private lastError: string | undefined

  constructor(private readonly callbacks: RelayClientCallbacks) {}

  getStatus(): {
    status: RemoteRelayStatusState
    lastError?: string
    activeDataConnections: number
  } {
    return {
      status: this.status,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      activeDataConnections: this.dataSockets.size,
    }
  }

  start(config: RelayClientConfig): void {
    this.stop(true)
    this.config = { ...config }
    this.stopped = false
    this.reconnectAttempts = 0
    this.lastError = undefined
    this.connectControl()
  }

  stop(keepDisabledStatus = false): void {
    this.stopped = true
    this.config = null
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.clearPingTimer()
    this.closeControlSocket()
    for (const ws of Array.from(this.dataSockets.values())) {
      try {
        ws.close(1001, 'Bridge stopping')
      } catch {
        // ignore
      }
    }
    this.dataSockets.clear()
    this.lastError = undefined
    this.setStatus(keepDisabledStatus ? 'disabled' : 'disconnected')
  }

  private setStatus(status: RemoteRelayStatusState, error?: string): void {
    this.status = status
    this.lastError = error
    this.callbacks.onStatusChange(status, error)
  }

  private buildHeaders(cfg: RelayClientConfig): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: formatRelayPreimageAuthHeader(cfg.routeSecret),
    }
    if (cfg.joinToken && cfg.joinToken.trim()) {
      headers['X-Relay-Join-Token'] = cfg.joinToken.trim()
    }
    return headers
  }

  private connectControl(): void {
    if (this.stopped || !this.config) return
    const cfg = this.config
    this.closeControlSocket()
    this.setStatus('connecting')

    let wsUrl: string
    try {
      wsUrl = buildRelaySocketUrl(cfg.url, cfg.routeId)
    } catch (err) {
      this.setStatus('error', err instanceof Error ? err.message : String(err))
      return
    }

    const ws = new WebSocket(wsUrl, {
      headers: this.buildHeaders(cfg),
      handshakeTimeout: 10_000,
    })
    this.controlWs = ws

    ws.on('open', () => {
      if (this.stopped || this.controlWs !== ws) {
        try {
          ws.close(1000)
        } catch {
          // ignore
        }
        return
      }
      this.reconnectAttempts = 0
      this.setStatus('connected')
      this.startPingTimer(ws)
    })

    ws.on('message', (data) => {
      if (this.stopped || this.controlWs !== ws) return
      const text = typeof data === 'string' ? data : data.toString('utf8')
      this.handleControlMessage(text)
    })

    ws.on('error', (err) => {
      if (this.controlWs !== ws) return
      this.lastError = err instanceof Error ? err.message : String(err)
    })

    ws.on('close', (code, reasonBuf) => {
      if (this.controlWs !== ws) return
      this.controlWs = null
      this.clearPingTimer()
      if (this.stopped) return
      const reason = reasonBuf.toString('utf8') || `close ${code}`
      this.setStatus('error', this.lastError || reason)
      this.scheduleReconnect()
    })
  }

  private handleControlMessage(raw: string): void {
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
    const msg = parsed as { type?: unknown; connectionId?: unknown; connectionIds?: unknown }
    if (msg.type === 'client_connected' && typeof msg.connectionId === 'string') {
      this.openDataSocket(msg.connectionId)
      return
    }
    if (msg.type === 'client_disconnected' && typeof msg.connectionId === 'string') {
      this.closeDataSocket(msg.connectionId)
      return
    }
    if (msg.type === 'sync' && Array.isArray(msg.connectionIds)) {
      const wanted = new Set(
        msg.connectionIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
      )
      for (const cid of wanted) {
        if (!this.dataSockets.has(cid)) {
          this.openDataSocket(cid)
        }
      }
      for (const cid of Array.from(this.dataSockets.keys())) {
        if (!wanted.has(cid)) {
          this.closeDataSocket(cid)
        }
      }
    }
  }

  private openDataSocket(connectionId: string): void {
    if (this.stopped || !this.config) return
    if (this.dataSockets.has(connectionId)) return
    const cfg = this.config
    const wsUrl = buildRelaySocketUrl(cfg.url, cfg.routeId, connectionId)
    const ws = new WebSocket(wsUrl, {
      headers: this.buildHeaders(cfg),
      handshakeTimeout: 10_000,
    })
    this.dataSockets.set(connectionId, ws)

    ws.on('open', () => {
      if (this.stopped || this.dataSockets.get(connectionId) !== ws) {
        try {
          ws.close(1000)
        } catch {
          // ignore
        }
        return
      }
      const transport = wrapNodeWebSocketAsRawTransport(ws)
      this.callbacks.onDataConnection(connectionId, transport)
    })

    ws.on('close', () => {
      if (this.dataSockets.get(connectionId) === ws) {
        this.dataSockets.delete(connectionId)
      }
    })

    ws.on('error', () => {
      if (this.dataSockets.get(connectionId) === ws) {
        this.dataSockets.delete(connectionId)
      }
    })
  }

  private closeDataSocket(connectionId: string): void {
    const ws = this.dataSockets.get(connectionId)
    if (!ws) return
    this.dataSockets.delete(connectionId)
    try {
      ws.close(1000, 'Client disconnected')
    } catch {
      // ignore
    }
  }

  private startPingTimer(ws: WebSocket): void {
    this.clearPingTimer()
    this.pingTimer = setInterval(() => {
      if (this.controlWs === ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.ping()
        } catch {
          // ignore
        }
      } else {
        this.clearPingTimer()
      }
    }, CONTROL_PING_INTERVAL_MS)
    if (typeof this.pingTimer.unref === 'function') this.pingTimer.unref()
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private closeControlSocket(): void {
    const ws = this.controlWs
    this.controlWs = null
    if (ws) {
      try {
        ws.close(1000, 'Closing')
      } catch {
        // ignore
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    const delay = Math.min(
      MAX_RECONNECT_DELAY_MS,
      INITIAL_RECONNECT_DELAY_MS * Math.pow(2, Math.min(this.reconnectAttempts, 5))
    )
    this.reconnectAttempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connectControl()
    }, delay)
    if (typeof this.reconnectTimer.unref === 'function') this.reconnectTimer.unref()
  }
}
