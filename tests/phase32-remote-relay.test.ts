import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  deriveRelayRouteId,
  formatRelayPreimageAuthHeader,
  generateRelayRouteSecret,
} from '@superagent/remote-protocol'
import {
  RelayDurableObject,
  RelayRouterCore,
  SlidingWindowRateLimiter,
  startNodeRelayServer,
  type CFWebSocket,
  type CFDurableObjectState,
  type NodeRelayServer,
  type RelaySocketLike,
} from '@superagent/remote-relay'
import relayWorker from '../packages/remote-relay/src/cloudflare-worker'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const activeServers: NodeRelayServer[] = []
const activeSockets: WebSocket[] = []

afterEach(async () => {
  while (activeSockets.length > 0) {
    const ws = activeSockets.pop()!
    try {
      ws.terminate()
    } catch {
      // ignore
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await srv.close().catch(() => undefined)
  }
})

interface QueuedWs {
  ws: WebSocket
  nextMessage(): Promise<{ text?: string; binary?: Buffer }>
  waitClose(): Promise<{ code: number; reason: string }>
}

function openWs(url: string, headers?: Record<string, string>): Promise<QueuedWs> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    activeSockets.push(ws)
    const queue: Array<{ text?: string; binary?: Buffer }> = []
    const waiters: Array<{
      resolve: (v: { text?: string; binary?: Buffer }) => void
      reject: (e: Error) => void
    }> = []
    let closeInfo: { code: number; reason: string } | null = null
    const closeWaiters: Array<(v: { code: number; reason: string }) => void> = []

    ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
      const msg = isBinary
        ? { binary: Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer) }
        : { text: data.toString() }
      const waiter = waiters.shift()
      if (waiter) waiter.resolve(msg)
      else queue.push(msg)
    })

    ws.on('close', (code, reason) => {
      closeInfo = { code, reason: reason.toString() }
      const err = new Error(`WS closed (${code}): ${closeInfo.reason}`)
      while (waiters.length > 0) waiters.shift()!.reject(err)
      while (closeWaiters.length > 0) closeWaiters.shift()!(closeInfo)
    })

    const queued: QueuedWs = {
      ws,
      nextMessage() {
        if (queue.length > 0) return Promise.resolve(queue.shift()!)
        if (closeInfo) return Promise.reject(new Error(`WS closed (${closeInfo.code}): ${closeInfo.reason}`))
        return new Promise((res, rej) => waiters.push({ resolve: res, reject: rej }))
      },
      waitClose() {
        if (closeInfo) return Promise.resolve(closeInfo)
        return new Promise((res) => closeWaiters.push(res))
      },
    }

    ws.once('open', () => resolve(queued))
    ws.once('error', (err) => reject(err))
  })
}

function createFakeSocket(): RelaySocketLike & {
  sent: Array<string | Uint8Array>
  closedCode?: number
  closedReason?: string
  bufferedAmount: number
  open: boolean
} {
  const sock = {
    sent: [] as Array<string | Uint8Array>,
    closedCode: undefined as number | undefined,
    closedReason: undefined as string | undefined,
    bufferedAmount: 0,
    open: true,
    send(data: string | Uint8Array) {
      if (!sock.open) throw new Error('closed')
      sock.sent.push(typeof data === 'string' ? data : data.slice())
    },
    close(code = 1000, reason = '') {
      sock.open = false
      sock.closedCode = code
      sock.closedReason = reason
    },
    getBufferedAmount() {
      return sock.bufferedAmount
    },
    isOpen() {
      return sock.open
    },
  }
  return sock
}

describe('Phase 32.1 — remote-relay (Node & Cloudflare DO parity)', () => {
  it('exposes sanitized /healthz, returns 404 elsewhere, enforces rt-<52> preimage and RELAY_JOIN_TOKEN', async () => {
    const relay = await startNodeRelayServer({
      host: '127.0.0.1',
      port: 0,
      joinToken: 'secret-join-token',
    })
    activeServers.push(relay)

    const httpBase = `http://127.0.0.1:${relay.port}`
    const healthRes = await fetch(`${httpBase}/healthz`)
    expect(healthRes.status).toBe(200)
    const healthJson = (await healthRes.json()) as Record<string, unknown>
    expect(Object.keys(healthJson).sort()).toEqual(['status', 'uptimeSec'])
    expect(healthJson.status).toBe('ok')

    const missRes = await fetch(`${httpBase}/metrics`)
    expect(missRes.status).toBe(404)

    const secret = generateRelayRouteSecret()
    const otherSecret = generateRelayRouteSecret()
    const routeId = deriveRelayRouteId(secret)

    // Missing auth -> rejected
    await expect(
      openWs(`${relay.url}?v=2&role=server&routeId=${routeId}`, {
        'X-Relay-Join-Token': 'secret-join-token',
      })
    ).rejects.toThrow(/403/)

    // Wrong preimage -> rejected
    await expect(
      openWs(`${relay.url}?v=2&role=server&routeId=${routeId}`, {
        Authorization: formatRelayPreimageAuthHeader(otherSecret),
        'X-Relay-Join-Token': 'secret-join-token',
      })
    ).rejects.toThrow(/403/)

    // Missing/wrong join token -> rejected
    await expect(
      openWs(`${relay.url}?v=2&role=server&routeId=${routeId}`, {
        Authorization: formatRelayPreimageAuthHeader(secret),
        'X-Relay-Join-Token': 'wrong',
      })
    ).rejects.toThrow(/403/)

    // Valid control socket connects and receives initial sync
    const ctrl = await openWs(`${relay.url}?v=2&role=server&routeId=${routeId}`, {
      Authorization: formatRelayPreimageAuthHeader(secret),
      'X-Relay-Join-Token': 'secret-join-token',
    })
    const syncMsg = JSON.parse((await ctrl.nextMessage()).text!)
    expect(syncMsg).toEqual({ type: 'sync', connectionIds: [] })
  })

  it('multiplexes control+data channels, buffers early frames in strict order, and cascades 1012 on server drop', async () => {
    const relay = await startNodeRelayServer({ host: '127.0.0.1', port: 0 })
    activeServers.push(relay)
    const secret = generateRelayRouteSecret()
    const routeId = deriveRelayRouteId(secret)
    const authHeaders = { Authorization: formatRelayPreimageAuthHeader(secret) }

    const ctrl = await openWs(`${relay.url}?v=2&role=server&routeId=${routeId}`, authHeaders)
    await ctrl.nextMessage() // initial sync

    const client = await openWs(`${relay.url}?v=2&role=client&routeId=${routeId}&connectionId=cid_1`)
    const connectedNotice = JSON.parse((await ctrl.nextMessage()).text!)
    expect(connectedNotice).toEqual({ type: 'client_connected', connectionId: 'cid_1' })

    // Send early frames BEFORE PC data channel attaches.
    client.ws.send('early-1')
    client.ws.send(Buffer.from([0x01, 0x02, 0x03]))
    client.ws.send('early-3')

    const srvData = await openWs(
      `${relay.url}?v=2&role=server&routeId=${routeId}&connectionId=cid_1`,
      authHeaders
    )
    const m1 = await srvData.nextMessage()
    const m2 = await srvData.nextMessage()
    const m3 = await srvData.nextMessage()
    expect(m1.text).toBe('early-1')
    expect(m2.binary).toEqual(Buffer.from([0x01, 0x02, 0x03]))
    expect(m3.text).toBe('early-3')

    // Server -> client forwarding
    srvData.ws.send('reply-from-pc')
    const r = await client.nextMessage()
    expect(r.text).toBe('reply-from-pc')

    // Closing server data channel sends 1012 to mobile client
    const clientClosed = client.waitClose()
    srvData.ws.close(1000, 'bye')
    const closedInfo = await clientClosed
    expect(closedInfo.code).toBe(1012)
  })

  it('enforces 16-client limit, 2 MiB frame limit, 8 MiB backpressure, early buffer cap, rate limit, and half-open control heal', async () => {
    const core = new RelayRouterCore({
      controlSyncDelayMs: 40,
      controlKillDelayMs: 40,
      rateLimitMaxConnections: 2,
      rateLimitWindowMs: 1000,
    })
    const secret = generateRelayRouteSecret()
    const routeId = deriveRelayRouteId(secret)
    const authHeader = formatRelayPreimageAuthHeader(secret)

    // Rate limit
    const baseUrl = new URL(`ws://relay.test/ws?v=2&role=client&routeId=${routeId}`)
    expect(core.validateUpgrade({ url: baseUrl, clientIp: '1.2.3.4' }).ok).toBe(true)
    expect(core.validateUpgrade({ url: baseUrl, clientIp: '1.2.3.4' }).ok).toBe(true)
    const limited = core.validateUpgrade({ url: baseUrl, clientIp: '1.2.3.4' })
    expect(limited.ok).toBe(false)
    if (!limited.ok) expect(limited.status).toBe(429)

    // Attach control socket
    const ctrlCheck = core.validateUpgrade({
      url: new URL(`ws://relay.test/ws?v=2&role=server&routeId=${routeId}`),
      authHeader,
    })
    expect(ctrlCheck.ok).toBe(true)
    const ctrlSock = createFakeSocket()
    const ctrlHandle = core.attach(ctrlCheck.ok ? ctrlCheck.value : (null as never), ctrlSock)
    expect('rejected' in ctrlHandle).toBe(false)

    // Half-open control heal: client connects without server data socket -> sync -> 1011
    const c1Sock = createFakeSocket()
    const c1Check = core.validateUpgrade({
      url: new URL(`ws://relay.test/ws?v=2&role=client&routeId=${routeId}&connectionId=c1`),
    })
    const c1Handle = core.attach(c1Check.ok ? c1Check.value : (null as never), c1Sock)
    expect('rejected' in c1Handle).toBe(false)
    await new Promise((r) => setTimeout(r, 120))
    expect(ctrlSock.sent.some((s) => typeof s === 'string' && s.includes('"sync"'))).toBe(true)
    expect(ctrlSock.closedCode).toBe(1011)

    // Max 16 concurrent clients
    for (let i = 2; i <= 16; i += 1) {
      const s = createFakeSocket()
      const chk = core.validateUpgrade({
        url: new URL(`ws://relay.test/ws?v=2&role=client&routeId=${routeId}&connectionId=c${i}`),
      })
      const h = core.attach(chk.ok ? chk.value : (null as never), s)
      expect('rejected' in h).toBe(false)
    }
    const c17Sock = createFakeSocket()
    const c17Chk = core.validateUpgrade({
      url: new URL(`ws://relay.test/ws?v=2&role=client&routeId=${routeId}&connectionId=c17`),
    })
    const c17Res = core.attach(c17Chk.ok ? c17Chk.value : (null as never), c17Sock)
    expect('rejected' in c17Res && c17Res.rejected).toBe(true)

    // Early frame buffer cap (200 frames)
    if (!('rejected' in c1Handle)) {
      for (let i = 0; i < 200; i += 1) c1Handle.onMessage('x')
      expect(c1Sock.isOpen()).toBe(true)
      c1Handle.onMessage('overflow')
      expect(c1Sock.closedCode).toBe(1009)
    }

    // 2 MiB frame limit & 8 MiB backpressure disconnect
    const c2Chk = core.validateUpgrade({
      url: new URL(`ws://relay.test/ws?v=2&role=client&routeId=${routeId}&connectionId=bigtest`),
    })
    if (c2Chk.ok) {
      // free one slot first
      if (!('rejected' in c1Handle)) c1Handle.onClose()
      const cBig = createFakeSocket()
      const cBigHandle = core.attach(c2Chk.value, cBig)
      const sdChk = core.validateUpgrade({
        url: new URL(`ws://relay.test/ws?v=2&role=server&routeId=${routeId}&connectionId=bigtest`),
        authHeader,
      })
      const sdSock = createFakeSocket()
      const sdHandle = core.attach(sdChk.ok ? sdChk.value : (null as never), sdSock)
      if (!('rejected' in cBigHandle) && !('rejected' in sdHandle)) {
        // 2 MiB + 1 rejected
        cBigHandle.onMessage(new Uint8Array(2 * 1024 * 1024 + 1))
        expect(cBig.closedCode).toBe(1009)

        // Backpressure > 8 MiB closes slow peer
        const cSlow = createFakeSocket()
        cSlow.bufferedAmount = 9 * 1024 * 1024
        const cSlowChk = core.validateUpgrade({
          url: new URL(`ws://relay.test/ws?v=2&role=client&routeId=${routeId}&connectionId=slow`),
        })
        const cSlowHandle = core.attach(cSlowChk.ok ? cSlowChk.value : (null as never), cSlow)
        const sdSlowChk = core.validateUpgrade({
          url: new URL(`ws://relay.test/ws?v=2&role=server&routeId=${routeId}&connectionId=slow`),
          authHeader,
        })
        const sdSlowSock = createFakeSocket()
        const sdSlowHandle = core.attach(sdSlowChk.ok ? sdSlowChk.value : (null as never), sdSlowSock)
        if (!('rejected' in cSlowHandle) && !('rejected' in sdSlowHandle)) {
          sdSlowHandle.onMessage('hello')
          expect(cSlow.closedCode).toBe(1011)
        }
      }
    }

    core.dispose()
  })

  it('supports Cloudflare Workers + RelayDurableObject parity', async () => {
    const socketsByTag = new Map<string, Set<CFWebSocket>>()
    const createdPairs: Array<[CFWebSocket, CFWebSocket]> = []

    const makeCfSocket = () => {
      let attachment: unknown = null
      const sent: Array<string | ArrayBuffer | ArrayBufferView> = []
      let closedCode: number | undefined
      const sock: CFWebSocket & { sent: typeof sent; closedCode?: number } = {
        sent,
        get closedCode() {
          return closedCode
        },
        send(data) {
          sent.push(data)
        },
        close(code = 1000) {
          closedCode = code
        },
        serializeAttachment(v) {
          attachment = v
        },
        deserializeAttachment() {
          return attachment
        },
      }
      return sock
    }

    const prevPair = Reflect.get(globalThis, 'WebSocketPair')
    const OriginalResponse = globalThis.Response
    Reflect.set(
      globalThis,
      'Response',
      class extends OriginalResponse {
        readonly webSocket?: CFWebSocket
        constructor(body?: ConstructorParameters<typeof Response>[0], init?: ResponseInit & { webSocket?: CFWebSocket }) {
          if (init?.status === 101) {
            super(null, { status: 200 })
            Object.defineProperty(this, 'status', { value: 101 })
            this.webSocket = init.webSocket
          } else {
            super(body, init)
          }
        }
      }
    )
    Reflect.set(
      globalThis,
      'WebSocketPair',
      class {
        0: CFWebSocket
        1: CFWebSocket
        constructor() {
          const a = makeCfSocket()
          const b = makeCfSocket()
          this[0] = a
          this[1] = b
          createdPairs.push([a, b])
        }
      }
    )

    try {
      const state: CFDurableObjectState = {
        acceptWebSocket(ws, tags = []) {
          for (const tag of tags) {
            let set = socketsByTag.get(tag)
            if (!set) {
              set = new Set()
              socketsByTag.set(tag, set)
            }
            set.add(ws)
          }
        },
        getWebSockets(tag) {
          if (!tag) {
            const all = new Set<CFWebSocket>()
            for (const set of socketsByTag.values()) for (const s of set) all.add(s)
            return Array.from(all)
          }
          return Array.from(socketsByTag.get(tag) ?? [])
        },
      }

      const durable = new RelayDurableObject(state, { RELAY_JOIN_TOKEN: 'cf-join' })
      const env = {
        RELAY_JOIN_TOKEN: 'cf-join',
        RELAY: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: (req: Request) => durable.fetch(req) }),
        },
      }

      // Healthz & 404
      const h = await relayWorker.fetch(new Request('https://relay.cf/healthz'), env)
      expect(h.status).toBe(200)
      const nf = await relayWorker.fetch(new Request('https://relay.cf/other'), env)
      expect(nf.status).toBe(404)

      const secret = generateRelayRouteSecret()
      const routeId = deriveRelayRouteId(secret)
      const auth = formatRelayPreimageAuthHeader(secret)

      // Control socket
      const ctrlRes = await relayWorker.fetch(
        new Request(`https://relay.cf/ws?v=2&role=server&routeId=${routeId}`, {
          headers: { Upgrade: 'websocket', Authorization: auth, 'X-Relay-Join-Token': 'cf-join' },
        }),
        env
      )
      expect(ctrlRes.status).toBe(101)
      const ctrlServerSock = createdPairs[0][1] as CFWebSocket & { sent: Array<string> }
      expect(JSON.parse(ctrlServerSock.sent[0])).toEqual({ type: 'sync', connectionIds: [] })

      // Client connects & sends early frame
      const cliRes = await relayWorker.fetch(
        new Request(`https://relay.cf/ws?v=2&role=client&routeId=${routeId}&connectionId=c_cf`, {
          headers: { Upgrade: 'websocket' },
        }),
        env
      )
      expect(cliRes.status).toBe(101)
      const cliServerSock = createdPairs[1][1]
      durable.webSocketMessage(cliServerSock, 'cf-early')

      // PC data socket attaches & receives flushed frame
      const dataRes = await relayWorker.fetch(
        new Request(`https://relay.cf/ws?v=2&role=server&routeId=${routeId}&connectionId=c_cf`, {
          headers: { Upgrade: 'websocket', Authorization: auth, 'X-Relay-Join-Token': 'cf-join' },
        }),
        env
      )
      expect(dataRes.status).toBe(101)
      const dataServerSock = createdPairs[2][1] as CFWebSocket & { sent: Array<unknown> }
      expect(dataServerSock.sent[0]).toBe('cf-early')

      // Server close cascades 1012 to client
      durable.webSocketClose(dataServerSock)
      expect((cliServerSock as CFWebSocket & { closedCode?: number }).closedCode).toBe(1012)

      // Backpressure guard in RelayDurableObject.flushEarlyBuffer (8 MiB)
      const cli2Res = await relayWorker.fetch(
        new Request(`https://relay.cf/ws?v=2&role=client&routeId=${routeId}&connectionId=c_bp`, {
          headers: { Upgrade: 'websocket' },
        }),
        env
      )
      expect(cli2Res.status).toBe(101)
      const cli2ServerSock = createdPairs[3][1]
      durable.webSocketMessage(cli2ServerSock, 'bp-frame-1')
      durable.webSocketMessage(cli2ServerSock, 'bp-frame-2')

      let bpClosedCode: number | undefined
      const bpSent: Array<string | ArrayBuffer | ArrayBufferView> = []
      const bpBackpressuredSock: CFWebSocket = {
        bufferedAmount: 9 * 1024 * 1024,
        send(data) {
          bpSent.push(data)
        },
        close(code = 1000) {
          bpClosedCode = code
        },
        serializeAttachment() {},
        deserializeAttachment() {
          return { role: 'server', routeId, connectionId: 'c_bp', isServerControl: false, isServerData: true, createdAt: Date.now() }
        },
      }
      ;(durable as unknown as { flushEarlyBuffer(cid: string, sock: CFWebSocket): void }).flushEarlyBuffer(
        'c_bp',
        bpBackpressuredSock
      )
      expect(bpClosedCode).toBe(1011)
      expect(bpSent).toHaveLength(0)
    } finally {
      Reflect.set(globalThis, 'Response', OriginalResponse)
      if (prevPair === undefined) Reflect.deleteProperty(globalThis, 'WebSocketPair')
      else Reflect.set(globalThis, 'WebSocketPair', prevPair)
    }
  })

  it('prunes expired SlidingWindowRateLimiter entries and aligns Dockerfile pnpm + .gitignore', () => {
    let fakeNow = 1000
    const limiter = new SlidingWindowRateLimiter(2, 500, () => fakeNow)
    expect(limiter.allow('ip-1')).toBe(true)
    expect(limiter.allow('ip-2')).toBe(true)
    expect(limiter.size).toBe(2)
    fakeNow += 600
    expect(limiter.allow('ip-3')).toBe(true)
    expect(limiter.size).toBe(1)

    const dockerfile = fs.readFileSync(path.join(repoRoot, 'packages/remote-relay/Dockerfile'), 'utf8')
    expect(dockerfile).toContain('pnpm@12.3.4')
    expect(dockerfile).toContain('ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1')
    const compose = fs.readFileSync(
      path.join(repoRoot, 'packages/remote-relay/docker-compose.yml'),
      'utf8'
    )
    expect(compose).toContain("'${RELAY_BIND_HOST:-127.0.0.1}:8787:8787'")
    expect(compose).toContain("'${RELAY_TRUST_PROXY:-true}'")
    expect(compose).toContain("'${RELAY_JOIN_TOKEN:-}'")
    const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8')
    expect(gitignore).toContain('packages/mobile-app/android/app/src/main/assets/public/')
  })
})
