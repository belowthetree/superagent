import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import {
  DEFAULT_MAX_FRAME_BYTES,
  RelayRouterCore,
  type RelayMessageData,
  type RelayRouterCoreOptions,
  type RelaySocketLike,
} from './core'

export interface NodeRelayServerOptions extends RelayRouterCoreOptions {
  host?: string
  port?: number
  pingIntervalMs?: number
  trustProxy?: boolean
}

export interface NodeRelayServer {
  readonly core: RelayRouterCore
  readonly host: string
  readonly port: number
  readonly url: string
  close(): Promise<void>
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

function wrapWsSocket(ws: WebSocket): RelaySocketLike {
  return {
    send(data: RelayMessageData): void {
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error('WebSocket is not open')
      }
      if (typeof data === 'string') {
        ws.send(data)
      } else {
        ws.send(data, { binary: true })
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
    getBufferedAmount(): number {
      return ws.bufferedAmount
    },
    isOpen(): boolean {
      return ws.readyState === WebSocket.OPEN
    },
  }
}

function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff.trim().length > 0) {
      return xff.split(',')[0].trim()
    }
  }
  return req.socket.remoteAddress || 'unknown'
}

function writeHttpRejection(socket: Duplex, status: number, message: string): void {
  const statusText =
    status === 400
      ? 'Bad Request'
      : status === 403
        ? 'Forbidden'
        : status === 404
          ? 'Not Found'
          : status === 426
            ? 'Upgrade Required'
            : status === 429
              ? 'Too Many Requests'
              : 'Internal Server Error'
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

export async function startNodeRelayServer(
  options: NodeRelayServerOptions = {}
): Promise<NodeRelayServer> {
  const host = options.host ?? '0.0.0.0'
  const requestedPort = options.port ?? 8787
  const startedAt = Date.now()
  const trustProxy = Boolean(options.trustProxy)
  const core = new RelayRouterCore(options)
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: core.options.maxFrameBytes || DEFAULT_MAX_FRAME_BYTES,
  })
  const controlSockets = new Set<WebSocket>()

  const handleHttp = (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    if (url.pathname === '/healthz' && (req.method || 'GET').toUpperCase() === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(
        JSON.stringify({
          status: 'ok',
          uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
        })
      )
      return
    }
    if (url.pathname === '/ws') {
      res.writeHead(426, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ error: 'Upgrade Required' }))
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'Not Found' }))
  }

  const server = http.createServer(handleHttp)

  server.on('upgrade', (req, socket, head) => {
    let url: URL
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`)
    } catch {
      writeHttpRejection(socket, 400, 'Invalid request URL')
      return
    }
    if (url.pathname !== '/ws') {
      writeHttpRejection(socket, 404, 'Not Found')
      return
    }
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined
    const joinTokenHeader =
      typeof req.headers['x-relay-join-token'] === 'string'
        ? req.headers['x-relay-join-token']
        : undefined
    const check = core.validateUpgrade({
      url,
      authHeader,
      joinTokenHeader,
      clientIp: extractClientIp(req, trustProxy),
    })
    if (!check.ok) {
      writeHttpRejection(socket, check.status, check.message)
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const wrapped = wrapWsSocket(ws)
      const attached = core.attach(check.value, wrapped)
      if ('rejected' in attached) {
        wrapped.close(attached.code, attached.reason)
        return
      }
      if (attached.isServerControl) {
        controlSockets.add(ws)
      }
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          attached.onMessage(rawDataToUint8Array(data))
        } else {
          const text = typeof data === 'string' ? data : Buffer.from(rawDataToUint8Array(data)).toString('utf8')
          attached.onMessage(text)
        }
      })
      ws.on('close', () => {
        controlSockets.delete(ws)
        attached.onClose()
      })
      ws.on('error', () => {
        controlSockets.delete(ws)
        attached.onClose()
      })
    })
  })

  const pingIntervalMs = options.pingIntervalMs ?? 30_000
  let pingTimer: ReturnType<typeof setInterval> | null = null
  if (pingIntervalMs > 0) {
    pingTimer = setInterval(() => {
      for (const ws of controlSockets) {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.ping()
          } catch {
            controlSockets.delete(ws)
          }
        } else {
          controlSockets.delete(ws)
        }
      }
    }, pingIntervalMs)
    if (typeof pingTimer.unref === 'function') pingTimer.unref()
  }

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
    server.listen(requestedPort, host)
  })

  const addr = server.address()
  const boundPort = addr && typeof addr === 'object' ? addr.port : requestedPort
  const displayHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host

  return {
    core,
    host,
    port: boundPort,
    url: `ws://${displayHost}:${boundPort}/ws`,
    async close(): Promise<void> {
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      controlSockets.clear()
      core.dispose()
      await new Promise<void>((resolve) => wss.close(() => resolve()))
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections()
        }
      })
    },
  }
}
