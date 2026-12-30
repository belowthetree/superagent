import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import os from 'node:os'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { RawTransport, RawTransportMessage } from '@superagent/remote-protocol'
import type {
  RemoteAdvertisedEndpoint,
  RemoteConnectionChannelKind,
} from '@superagent/shared'

export const BACKPRESSURE_HIGH_WATER_BYTES = 8 * 1024 * 1024 // 8 MiB
export const DIRECT_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024 // 16 MiB

const ALLOWED_DIRECT_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
])

export function isAllowedDirectOrigin(origin: string | undefined): boolean {
  if (!origin || origin.trim().length === 0) return true
  return ALLOWED_DIRECT_ORIGINS.has(origin.trim().toLowerCase())
}

function isTailscaleIpv4(address: string, interfaceName: string): boolean {
  if (/tailscale/i.test(interfaceName)) return true
  const parts = address.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false
  }
  // CGNAT 100.64.0.0/10 used by Tailscale
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

function isPrivateLanIpv4(address: string): boolean {
  const parts = address.split('.').map((p) => Number(p))
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false
  }
  if (parts[0] === 10) return true
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true
  if (parts[0] === 192 && parts[1] === 168) return true
  return false
}

export function classifyRemoteAddress(
  address: string | undefined,
  urlHost?: string
): RemoteConnectionChannelKind {
  if (!address) return 'lan'
  const clean = address.replace(/^::ffff:/, '')
  if (clean === '127.0.0.1' || clean === '::1') {
    if (urlHost && !/^(127\.0\.0\.1|localhost|\[?::1\]?)$/i.test(urlHost)) {
      return 'proxy'
    }
    return 'loopback'
  }
  if (isTailscaleIpv4(clean, '')) return 'tailscale'
  if (isPrivateLanIpv4(clean)) return 'lan'
  return 'proxy'
}

export function discoverAdvertisedEndpoints(params: {
  listenHost: string
  port: number
  allowLanDirect: boolean
  advertisedDirectUrls?: readonly string[]
}): RemoteAdvertisedEndpoint[] {
  const port = params.port
  const listenHost = (params.listenHost || '127.0.0.1').trim()
  const isWildcard = listenHost === '0.0.0.0' || listenHost === '::'
  const tailscale: RemoteAdvertisedEndpoint[] = []
  const lan: RemoteAdvertisedEndpoint[] = []
  const proxy: RemoteAdvertisedEndpoint[] = []
  const seenUrls = new Set<string>()

  const pushUnique = (target: RemoteAdvertisedEndpoint[], item: RemoteAdvertisedEndpoint) => {
    if (seenUrls.has(item.url)) return
    seenUrls.add(item.url)
    target.push(item)
  }

  if (isWildcard && params.allowLanDirect) {
    const interfaces = os.networkInterfaces()
    for (const [ifaceName, entries] of Object.entries(interfaces)) {
      if (!entries) continue
      for (const entry of entries) {
        if (entry.family !== 'IPv4' || entry.internal) continue
        const addr = entry.address
        const url = `ws://${addr}:${port}`
        if (isTailscaleIpv4(addr, ifaceName)) {
          pushUnique(tailscale, { url, kind: 'tailscale', interfaceName: ifaceName, address: addr })
        } else if (isPrivateLanIpv4(addr)) {
          pushUnique(lan, { url, kind: 'lan', interfaceName: ifaceName, address: addr })
        }
      }
    }
  } else if (!isWildcard) {
    const kind: RemoteAdvertisedEndpoint['kind'] =
      listenHost === '127.0.0.1' || listenHost === 'localhost'
        ? 'loopback'
        : isTailscaleIpv4(listenHost, '')
          ? 'tailscale'
          : isPrivateLanIpv4(listenHost)
            ? 'lan'
            : 'proxy'
    pushUnique(kind === 'tailscale' ? tailscale : lan, {
      url: `ws://${listenHost}:${port}`,
      kind,
      address: listenHost,
    })
  }

  for (const raw of params.advertisedDirectUrls ?? []) {
    const cleaned = raw.trim()
    if (!cleaned) continue
    try {
      const parsed = new URL(cleaned)
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') continue
      pushUnique(proxy, { url: cleaned, kind: 'proxy' })
    } catch {
      // ignore invalid user URL
    }
  }

  const ordered = [...tailscale, ...lan, ...proxy]
  if (ordered.length === 0) {
    ordered.push({
      url: `ws://127.0.0.1:${port}`,
      kind: 'loopback',
      address: '127.0.0.1',
    })
  }
  return ordered
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) {
    let total = 0
    for (const part of data) total += part.byteLength
    const out = new Uint8Array(total)
    let offset = 0
    for (const part of data) {
      out.set(part, offset)
      offset += part.byteLength
    }
    return out
  }
  return new Uint8Array(0)
}

export function wrapNodeWebSocketAsRawTransport(ws: WebSocket): RawTransport {
  const transport: RawTransport = {
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string | Uint8Array): void {
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error('WebSocket is not open')
      }
      if (ws.bufferedAmount > BACKPRESSURE_HIGH_WATER_BYTES) {
        try {
          ws.close(1011, 'Backpressure limit exceeded')
        } catch {
          // ignore
        }
        throw new Error('Backpressure limit exceeded')
      }
      if (typeof data === 'string') {
        ws.send(data)
      } else {
        ws.send(data, { binary: true })
      }
      if (ws.bufferedAmount > BACKPRESSURE_HIGH_WATER_BYTES) {
        try {
          ws.close(1011, 'Backpressure limit exceeded')
        } catch {
          // ignore
        }
      }
    },
    close(code = 1000, reason = ''): void {
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code, reason.slice(0, 120))
        }
      } catch {
        // ignore
      }
    },
  }

  ws.on('message', (data, isBinary) => {
    if (!transport.onmessage) return
    const msg: RawTransportMessage = isBinary
      ? rawDataToUint8Array(data)
      : typeof data === 'string'
        ? data
        : Buffer.from(rawDataToUint8Array(data)).toString('utf8')
    transport.onmessage(msg)
  })
  ws.on('close', (code, reasonBuf) => {
    transport.onclose?.(code, reasonBuf.toString('utf8'))
  })
  ws.on('error', (err) => {
    transport.onerror?.(err instanceof Error ? err : new Error(String(err)))
  })

  return transport
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const statusText = status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Bad Request'
  const body = JSON.stringify({ error: message })
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(body)}\r\n` +
      'Connection: close\r\n\r\n' +
      body
  )
  socket.destroy()
}

export interface DirectWsConnectionContext {
  transport: RawTransport
  channelKind: RemoteConnectionChannelKind
  remoteAddress?: string
}

export class DirectWsServer {
  private server: http.Server | null = null
  private wss: WebSocketServer | null = null
  private boundPort: number | null = null
  private activeHost: string | null = null

  constructor(private readonly onConnection: (conn: DirectWsConnectionContext) => void) {}

  get port(): number | null {
    return this.boundPort
  }

  get host(): string | null {
    return this.activeHost
  }

  get running(): boolean {
    return Boolean(this.server && this.boundPort !== null)
  }

  async start(host: string, port: number): Promise<number> {
    await this.stop()

    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: DIRECT_MAX_PAYLOAD_BYTES,
    })

    const server = http.createServer((_req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(426, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'WebSocket Upgrade Required' }))
    })

    server.on('upgrade', (req, socket, head) => {
      const originHeader =
        typeof req.headers.origin === 'string' ? req.headers.origin : undefined
      if (!isAllowedDirectOrigin(originHeader)) {
        rejectUpgrade(socket, 403, 'Origin rejected')
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const transport = wrapNodeWebSocketAsRawTransport(ws)
        const remoteAddress = req.socket.remoteAddress
        const hostHeader = typeof req.headers.host === 'string' ? req.headers.host.split(':')[0] : undefined
        this.onConnection({
          transport,
          channelKind: classifyRemoteAddress(remoteAddress, hostHeader),
          remoteAddress,
        })
      })
    })

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        server.off('error', onError)
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

    const addr = server.address()
    this.server = server
    this.wss = wss
    this.activeHost = host
    this.boundPort = addr && typeof addr === 'object' ? addr.port : port
    return this.boundPort
  }

  async stop(): Promise<void> {
    const wss = this.wss
    const server = this.server
    this.wss = null
    this.server = null
    this.boundPort = null
    this.activeHost = null

    if (wss) {
      for (const client of wss.clients) {
        try {
          client.close(1001, 'Server stopping')
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
      })
    }
  }
}
