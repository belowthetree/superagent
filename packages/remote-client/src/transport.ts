import type { RawTransport, RawTransportMessage } from '@superagent/remote-protocol'
import type { RemoteConnectionChannelKind } from '@superagent/shared'

export interface WebSocketCloseEventLike {
  code?: number
  reason?: string
}

export interface WebSocketMessageEventLike {
  data: unknown
}

export interface WebSocketLike {
  readonly readyState: number
  binaryType?: string
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
  onopen: ((ev?: unknown) => void) | null
  onmessage: ((ev: WebSocketMessageEventLike) => void) | null
  onclose: ((ev: WebSocketCloseEventLike) => void) | null
  onerror: ((ev?: unknown) => void) | null
}

export type WebSocketFactory = (url: string) => WebSocketLike

export function defaultWebSocketFactory(url: string): WebSocketLike {
  const WsCtor = globalThis.WebSocket as unknown as new (url: string) => WebSocketLike
  if (typeof WsCtor !== 'function') {
    throw new Error('Global WebSocket is not available; provide a custom wsFactory')
  }
  const ws = new WsCtor(url)
  try {
    ws.binaryType = 'arraybuffer'
  } catch {
    // ignore if readonly
  }
  return ws
}

export function classifyEndpointUrl(rawUrl: string): RemoteConnectionChannelKind {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.toLowerCase()
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return 'loopback'
    }
    const parts = host.split('.').map((p) => Number(p))
    if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        return 'tailscale'
      }
      if (
        parts[0] === 10 ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
        (parts[0] === 192 && parts[1] === 168)
      ) {
        return 'lan'
      }
    }
    return 'proxy'
  } catch {
    return 'proxy'
  }
}

export async function normalizeWsMessageData(data: unknown): Promise<RawTransportMessage | null> {
  if (typeof data === 'string') return data
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  if (typeof Blob !== 'undefined' && data instanceof Blob) {
    const ab = await data.arrayBuffer()
    return new Uint8Array(ab)
  }
  return null
}

export function wrapWebSocketAsRawTransport(ws: WebSocketLike): RawTransport {
  let msgChain: Promise<void> = Promise.resolve()
  const transport: RawTransport = {
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data: string | Uint8Array): void {
      ws.send(data)
    },
    close(code = 1000, reason = ''): void {
      try {
        ws.close(code, reason.slice(0, 120))
      } catch {
        // ignore close race
      }
    },
  }

  ws.onmessage = (ev) => {
    const raw = ev?.data
    if (typeof raw === 'string' || raw instanceof Uint8Array || raw instanceof ArrayBuffer) {
      const normalized: RawTransportMessage =
        typeof raw === 'string'
          ? raw
          : raw instanceof Uint8Array
            ? raw
            : new Uint8Array(raw)
      transport.onmessage?.(normalized)
      return
    }
    msgChain = msgChain.then(async () => {
      const normalized = await normalizeWsMessageData(raw)
      if (normalized !== null) {
        transport.onmessage?.(normalized)
      }
    })
  }

  ws.onclose = (ev) => {
    transport.onclose?.(typeof ev?.code === 'number' ? ev.code : 1006, ev?.reason ?? '')
  }

  ws.onerror = () => {
    transport.onerror?.(new Error('WebSocket error'))
  }

  return transport
}
