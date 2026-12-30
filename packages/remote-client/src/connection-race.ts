import {
  AuthEnvelopeSchema,
  bytesToBase64Url,
  bytesToHex,
  decodeStrictBase64Url,
  openInitiatorSecureChannel,
  randomBytes,
  signAuthChallenge,
  type AuthEnvelope,
  type DeviceKeyPair,
  type SecureChannel,
} from '@superagent/remote-protocol'
import type { RemoteConnectionChannelKind, RemotePermission } from '@superagent/shared'
import {
  classifyEndpointUrl,
  wrapWebSocketAsRawTransport,
  type WebSocketFactory,
} from './transport'

export const DEFAULT_DIRECT_TIMEOUT_MS = 2500
export const DEFAULT_RELAY_STAGGER_MS = 400
export const DEFAULT_RELAY_TIMEOUT_MS = 8000

const TERMINAL_AUTH_CODES = new Set([
  'DEVICE_REVOKED',
  'DEVICE_NOT_FOUND',
  'INVALID_INVITE',
  'INVITE_EXPIRED',
  'INVITE_USED',
  'INVALID_SIGNATURE',
])

export class RemoteAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly terminal: boolean = TERMINAL_AUTH_CODES.has(code)
  ) {
    super(message)
    this.name = 'RemoteAuthError'
  }
}

export interface EstablishedRemoteConnection {
  channel: SecureChannel
  channelKind: RemoteConnectionChannelKind
  endpointUrl: string
  deviceId: string
  permissions: RemotePermission[]
  hostInfo: { hostId: string; name: string; version: string }
  setMessageHandler(handler: (text: string) => void): void
  setCloseHandler(handler: (code: number, reason: string) => void): void
}

export interface ConnectionAuthSpec {
  hostId: string
  hostPublicKeyB64Url: string
  deviceKeyPair: DeviceKeyPair
  mode: 'pair' | 'device'
  invite?: string
  deviceName?: string
  platform?: string
  deviceId?: string
}

export interface ConnectionCandidate {
  url: string
  channelKind: RemoteConnectionChannelKind
  timeoutMs: number
}

export function buildRelayClientUrl(
  relayUrl: string,
  routeId: string,
  connectionId?: string
): string {
  const url = new URL(relayUrl)
  url.searchParams.set('v', '2')
  url.searchParams.set('role', 'client')
  url.searchParams.set('routeId', routeId)
  url.searchParams.set('connectionId', connectionId ?? `conn_${bytesToHex(randomBytes(8))}`)
  return url.toString()
}

export function openAuthenticatedConnection(
  candidate: ConnectionCandidate,
  auth: ConnectionAuthSpec,
  wsFactory: WebSocketFactory,
  signal?: AbortSignal
): Promise<EstablishedRemoteConnection> {
  const remoteStaticPublicKey = decodeStrictBase64Url(auth.hostPublicKeyB64Url, 32)
  if (!remoteStaticPublicKey) {
    return Promise.reject(new Error('Invalid host X25519 public key'))
  }

  return new Promise<EstablishedRemoteConnection>((resolve, reject) => {
    let settled = false
    let channel: SecureChannel | null = null
    let userMsgHandler: ((text: string) => void) | null = null
    let userCloseHandler: ((code: number, reason: string) => void) | null = null
    let authenticated = false

    const ws = wsFactory(candidate.url)
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }

    const fail = (err: Error, closeCode = 1000) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupAbort()
      try {
        if (channel) channel.close(closeCode, err.message.slice(0, 120))
        else ws.close(closeCode, err.message.slice(0, 120))
      } catch {
        // ignore
      }
      reject(err)
    }

    const onAbort = () => {
      fail(new Error('Connection attempt aborted'), 1000)
    }

    if (signal?.aborted) {
      fail(new Error('Connection attempt aborted'), 1000)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      fail(new Error(`Connection timeout (${candidate.timeoutMs}ms): ${candidate.url}`), 1000)
    }, candidate.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    ws.onerror = () => {
      if (!settled) fail(new Error(`WebSocket error: ${candidate.url}`), 1006)
    }
    ws.onclose = (ev) => {
      if (!settled) {
        const code = typeof ev?.code === 'number' ? ev.code : 1006
        if (code === 4001) {
          fail(new RemoteAuthError('DEVICE_REVOKED', ev?.reason || 'Device revoked', true), 4001)
        } else {
          fail(new Error(`WebSocket closed before auth (${code}): ${ev?.reason ?? ''}`), code)
        }
      }
    }

    ws.onopen = () => {
      if (settled) {
        try {
          ws.close(1000)
        } catch {
          // ignore
        }
        return
      }

      const rawTransport = wrapWebSocketAsRawTransport(ws)
      channel = openInitiatorSecureChannel(rawTransport, {
        remoteStaticPublicKey,
        events: {
          onmessage: (msg) => {
            if (typeof msg !== 'string') return
            if (authenticated) {
              userMsgHandler?.(msg)
              return
            }
            let json: unknown
            try {
              json = JSON.parse(msg)
            } catch {
              fail(new Error('Invalid auth JSON from host'), 1008)
              return
            }
            const parsed = AuthEnvelopeSchema.safeParse(json)
            if (!parsed.success) {
              fail(new Error('Invalid auth envelope from host'), 1008)
              return
            }
            const env = parsed.data
            if (env.type === 'auth_challenge') {
              const effectiveHostId = env.hostInfo.hostId
              if (auth.hostId && effectiveHostId !== auth.hostId) {
                fail(new Error('Host ID mismatch during auth challenge'), 1008)
                return
              }
              const signature = signAuthChallenge(
                auth.deviceKeyPair.secretKey,
                effectiveHostId,
                env.nonce
              )
              const reply: AuthEnvelope =
                auth.mode === 'pair'
                  ? {
                      type: 'auth_pair',
                      invite: auth.invite ?? '',
                      deviceEd25519Pub: bytesToBase64Url(auth.deviceKeyPair.publicKey),
                      deviceName: auth.deviceName ?? 'Mobile Device',
                      platform: auth.platform ?? 'android',
                      signature,
                    }
                  : {
                      type: 'auth_device',
                      deviceId: auth.deviceId ?? '',
                      signature,
                    }
              void channel?.send(JSON.stringify(reply)).catch((err) => {
                fail(err instanceof Error ? err : new Error(String(err)))
              })
              return
            }
            if (env.type === 'auth_ok') {
              authenticated = true
              settled = true
              clearTimeout(timer)
              cleanupAbort()
              resolve({
                channel: channel!,
                channelKind: candidate.channelKind,
                endpointUrl: candidate.url,
                deviceId: env.deviceId,
                permissions: env.permissions,
                hostInfo: env.hostInfo,
                setMessageHandler(handler) {
                  userMsgHandler = handler
                },
                setCloseHandler(handler) {
                  userCloseHandler = handler
                },
              })
              return
            }
            if (env.type === 'auth_error') {
              fail(new RemoteAuthError(env.code, env.message), env.code === 'DEVICE_REVOKED' ? 4001 : 1008)
            }
          },
          onclose: (code, reason) => {
            if (!settled) {
              if (code === 4001) {
                fail(new RemoteAuthError('DEVICE_REVOKED', reason || 'Device revoked', true), 4001)
              } else {
                fail(new Error(`Secure channel closed (${code}): ${reason}`), code)
              }
              return
            }
            userCloseHandler?.(code, reason)
          },
          onerror: (err) => {
            if (!settled) fail(err)
          },
        },
      })
    }
  })
}

export interface RaceConnectionsOptions {
  directEndpoints: readonly string[]
  relayUrl?: string
  routeId?: string
  directOnly?: boolean
  directTimeoutMs?: number
  relayTimeoutMs?: number
  relayStaggerMs?: number
  auth: ConnectionAuthSpec
  wsFactory: WebSocketFactory
}

/**
 * Parallel connection race:
 * - Launches ALL direct endpoints immediately (default timeout 2500ms).
 * - Launches relay connection staggered by 400ms (or immediately if no direct endpoints / all direct failed).
 * - Winner aborts and closes all losers immediately.
 */
export async function raceConnections(
  opts: RaceConnectionsOptions
): Promise<EstablishedRemoteConnection> {
  const directTimeoutMs = opts.directTimeoutMs ?? DEFAULT_DIRECT_TIMEOUT_MS
  const relayTimeoutMs = opts.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS
  const relayStaggerMs = opts.relayStaggerMs ?? DEFAULT_RELAY_STAGGER_MS

  const directCandidates: ConnectionCandidate[] = opts.directEndpoints
    .map((u) => u.trim())
    .filter(Boolean)
    .map((url) => ({
      url,
      channelKind: classifyEndpointUrl(url),
      timeoutMs: directTimeoutMs,
    }))

  const hasRelay = !opts.directOnly && Boolean(opts.relayUrl && opts.routeId)
  const totalCandidates = directCandidates.length + (hasRelay ? 1 : 0)
  if (totalCandidates === 0) {
    throw new Error('No direct endpoints or relay route available')
  }

  return new Promise<EstablishedRemoteConnection>((resolve, reject) => {
    const controllers: AbortController[] = []
    let won = false
    let failedCount = 0
    let relayStarted = false
    let relayTimer: ReturnType<typeof setTimeout> | null = null
    let lastError: Error | null = null

    const abortAll = () => {
      if (relayTimer) {
        clearTimeout(relayTimer)
        relayTimer = null
      }
      for (const c of controllers) {
        c.abort()
      }
    }

    const handleFailure = (err: Error) => {
      if (won) return
      lastError = err
      failedCount += 1

      if (err instanceof RemoteAuthError && err.terminal) {
        won = true
        abortAll()
        reject(err)
        return
      }

      // If all direct candidates failed before stagger elapsed, launch relay immediately.
      if (hasRelay && !relayStarted && failedCount >= directCandidates.length) {
        startRelay()
        return
      }

      if (failedCount >= totalCandidates) {
        won = true
        abortAll()
        reject(lastError ?? new Error('All connection attempts failed'))
      }
    }

    const launch = (candidate: ConnectionCandidate) => {
      const controller = new AbortController()
      controllers.push(controller)
      openAuthenticatedConnection(candidate, opts.auth, opts.wsFactory, controller.signal)
        .then((conn) => {
          if (won) {
            conn.channel.close(1000, 'Race lost')
            return
          }
          won = true
          abortAll()
          resolve(conn)
        })
        .catch((err) => {
          handleFailure(err instanceof Error ? err : new Error(String(err)))
        })
    }

    const startRelay = () => {
      if (won || relayStarted || !hasRelay || !opts.relayUrl || !opts.routeId) return
      relayStarted = true
      if (relayTimer) {
        clearTimeout(relayTimer)
        relayTimer = null
      }
      launch({
        url: buildRelayClientUrl(opts.relayUrl, opts.routeId),
        channelKind: 'relay',
        timeoutMs: relayTimeoutMs,
      })
    }

    for (const candidate of directCandidates) {
      launch(candidate)
    }

    if (hasRelay) {
      if (directCandidates.length === 0 || relayStaggerMs <= 0) {
        startRelay()
      } else {
        relayTimer = setTimeout(startRelay, relayStaggerMs)
        if (typeof relayTimer.unref === 'function') relayTimer.unref()
      }
    }
  })
}
