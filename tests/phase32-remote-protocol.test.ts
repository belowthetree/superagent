import { describe, expect, it, vi } from 'vitest'
import {
  CLIENT_HANDSHAKE_FAILED_CLOSE_CODE,
  CLIENT_RECORD_FAILED_CLOSE_CODE,
  CipherState,
  HANDSHAKE_REJECTED_CLOSE_CODE,
  MAX_CHUNK_DATA_BYTES,
  MAX_RECORD_FRAME_BYTES,
  NOISE_PROLOGUE,
  SERVER_RECORD_FAILED_CLOSE_CODE,
  buildAuthChallengeMessage,
  buildPairingUri,
  bytesToBase64,
  bytesToBase64Url,
  createNoiseInitiator,
  createNoiseResponder,
  decodeProtectedRecord,
  deriveRelayRouteId,
  deserializeDeviceKeyPair,
  encodeProtectedRecord,
  formatRelayPreimageAuthHeader,
  generateDeviceKeyPair,
  generateNoiseKeyPair,
  generateRelayRouteSecret,
  isPreimageRouteId,
  openInitiatorSecureChannel,
  openResponderSecureChannel,
  parsePairingUri,
  serializeDeviceKeyPair,
  signAuthChallenge,
  verifyAuthChallenge,
  verifyRelayJoinToken,
  verifyRelayPreimageAuth,
  type RawTransport,
  type RawTransportMessage,
} from '@superagent/remote-protocol'

function createTransportPair(): {
  client: RawTransport & { closedCode?: number; closedReason?: string }
  server: RawTransport & { closedCode?: number; closedReason?: string }
  interceptClientToServer?: (fn: (msg: RawTransportMessage, forward: (m: RawTransportMessage) => void) => void) => void
  sentClientToServer: RawTransportMessage[]
  sentServerToClient: RawTransportMessage[]
} {
  const sentClientToServer: RawTransportMessage[] = []
  const sentServerToClient: RawTransportMessage[] = []
  let c2sHook: ((msg: RawTransportMessage, forward: (m: RawTransportMessage) => void) => void) | null = null

  const client: RawTransport & { closedCode?: number; closedReason?: string } = {
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const copy = typeof data === 'string' ? data : data.slice()
      sentClientToServer.push(copy)
      const forward = (m: RawTransportMessage) => server.onmessage?.(m)
      if (c2sHook) c2sHook(copy, forward)
      else forward(copy)
    },
    close(code = 1000, reason = '') {
      if (client.closedCode !== undefined) return
      client.closedCode = code
      client.closedReason = reason
      client.onclose?.(code, reason)
      if (server.closedCode === undefined) {
        server.closedCode = code
        server.closedReason = reason
        server.onclose?.(code, reason)
      }
    },
  }

  const server: RawTransport & { closedCode?: number; closedReason?: string } = {
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const copy = typeof data === 'string' ? data : data.slice()
      sentServerToClient.push(copy)
      client.onmessage?.(copy)
    },
    close(code = 1000, reason = '') {
      if (server.closedCode !== undefined) return
      server.closedCode = code
      server.closedReason = reason
      server.onclose?.(code, reason)
      if (client.closedCode === undefined) {
        client.closedCode = code
        client.closedReason = reason
        client.onclose?.(code, reason)
      }
    },
  }

  return {
    client,
    server,
    sentClientToServer,
    sentServerToClient,
    interceptClientToServer(fn) {
      c2sHook = fn
    },
  }
}

describe('Phase 32.1 — remote-protocol Noise NK & framing', () => {
  it('completes Noise_NK handshake and transfers text, empty, binary, and multi-chunk records', async () => {
    const serverStatic = generateNoiseKeyPair()
    const pair = createTransportPair()

    const clientMessages: Array<string | Uint8Array> = []
    const serverMessages: Array<string | Uint8Array> = []
    let clientOpened = false
    let serverOpened = false

    const serverCh = openResponderSecureChannel(pair.server, {
      localStaticKeyPair: serverStatic,
      events: {
        onopen: () => { serverOpened = true },
        onmessage: (msg) => serverMessages.push(msg),
      },
    })
    const clientCh = openInitiatorSecureChannel(pair.client, {
      remoteStaticPublicKey: serverStatic.publicKey,
      retryIntervalMs: 0,
      events: {
        onopen: () => { clientOpened = true },
        onmessage: (msg) => clientMessages.push(msg),
      },
    })

    expect(clientOpened).toBe(true)
    expect(serverOpened).toBe(true)
    expect(clientCh.binaryCiphertext()).toBe(true)
    expect(serverCh.binaryCiphertext()).toBe(true)

    const largeText = 'A'.repeat(MAX_CHUNK_DATA_BYTES * 2 + 1234)
    const largeBinary = new Uint8Array(MAX_CHUNK_DATA_BYTES + 500)
    for (let i = 0; i < largeBinary.byteLength; i += 1) largeBinary[i] = i & 0xff

    await clientCh.send('hello')
    await clientCh.send('')
    await clientCh.send(largeText)
    await serverCh.send(largeBinary)

    expect(serverMessages).toEqual(['hello', '', largeText])
    expect(clientMessages).toHaveLength(1)
    expect(clientMessages[0]).toEqual(largeBinary)

    // Wire records must be binary (Uint8Array) when binaryCiphertext is negotiated.
    expect(pair.sentClientToServer[0]).toBeTypeOf('string') // e2ee_hello
    expect(pair.sentClientToServer[1]).toBeInstanceOf(Uint8Array) // encrypted record

    clientCh.close()
    expect(clientCh.isOpen()).toBe(false)
    expect(serverCh.isOpen()).toBe(false)
  })

  it('rejects wrong static key, legacy envelopes, and mismatched re-handshake hellos', async () => {
    // Wrong static key
    const realStatic = generateNoiseKeyPair()
    const wrongStatic = generateNoiseKeyPair()
    const p1 = createTransportPair()
    openResponderSecureChannel(p1.server, { localStaticKeyPair: realStatic })
    openInitiatorSecureChannel(p1.client, {
      remoteStaticPublicKey: wrongStatic.publicKey,
      retryIntervalMs: 0,
    })
    expect(p1.server.closedCode).toBe(HANDSHAKE_REJECTED_CLOSE_CODE)

    // Legacy hello without v:1
    const p2 = createTransportPair()
    openResponderSecureChannel(p2.server, { localStaticKeyPair: realStatic })
    p2.client.send(JSON.stringify({ type: 'e2ee_hello', key: bytesToBase64Url(realStatic.publicKey) }))
    expect(p2.server.closedCode).toBe(HANDSHAKE_REJECTED_CLOSE_CODE)

    // Legacy ready without v:1
    const p3 = createTransportPair()
    openInitiatorSecureChannel(p3.client, {
      remoteStaticPublicKey: realStatic.publicKey,
      retryIntervalMs: 0,
    })
    p3.server.send(JSON.stringify({ type: 'e2ee_ready' }))
    expect(p3.client.closedCode).toBe(CLIENT_HANDSHAKE_FAILED_CLOSE_CODE)

    // Same hello retry is idempotent and returns identical cached ready
    const p4 = createTransportPair()
    const serverMsgs: string[] = []
    const srv4 = openResponderSecureChannel(p4.server, {
      localStaticKeyPair: realStatic,
      events: { onmessage: (m) => { if (typeof m === 'string') serverMsgs.push(m) } },
    })
    const cli4 = openInitiatorSecureChannel(p4.client, {
      remoteStaticPublicKey: realStatic.publicKey,
      retryIntervalMs: 0,
    })
    const firstHello = p4.sentClientToServer[0] as string
    const firstReady = p4.sentServerToClient[0] as string
    p4.client.send(firstHello)
    expect(p4.sentServerToClient[1]).toBe(firstReady)
    await cli4.send('after-retry')
    expect(serverMsgs).toEqual(['after-retry'])

    // Different hello closes with 1008 transcript mismatch
    const otherInit = createNoiseInitiator({ remoteStatic: realStatic.publicKey, prologue: NOISE_PROLOGUE })
    const otherMsg1 = otherInit.writeMessage(new Uint8Array([0x01, 0x01]))
    p4.client.send(JSON.stringify({ type: 'e2ee_hello', v: 1, message: bytesToBase64(otherMsg1) }))
    expect(p4.server.closedCode).toBe(HANDSHAKE_REJECTED_CLOSE_CODE)
    expect(srv4.isOpen()).toBe(false)
  })

  it('rejects tampered, replayed, out-of-order, reflected, and cross-session replayed records', async () => {
    const serverStatic = generateNoiseKeyPair()
    const pair = createTransportPair()
    const received: Array<string | Uint8Array> = []
    let srvClosedCode: number | undefined
    let cliClosedCode: number | undefined

    openResponderSecureChannel(pair.server, {
      localStaticKeyPair: serverStatic,
      events: {
        onmessage: (m) => received.push(m),
        onclose: (code) => { srvClosedCode = code },
      },
    })
    const cli = openInitiatorSecureChannel(pair.client, {
      remoteStaticPublicKey: serverStatic.publicKey,
      retryIntervalMs: 0,
      events: { onclose: (code) => { cliClosedCode = code } },
    })

    // 1. Tampered ciphertext closes server with 1011
    await cli.send('valid-1')
    expect(received).toEqual(['valid-1'])
    const rec1 = pair.sentClientToServer[1] as Uint8Array
    const tampered = rec1.slice()
    tampered[tampered.byteLength - 1] ^= 0xff
    pair.server.onmessage?.(tampered)
    expect(srvClosedCode).toBe(SERVER_RECORD_FAILED_CLOSE_CODE)

    // 2. Duplicate / replayed record rejected
    const p2 = createTransportPair()
    openResponderSecureChannel(p2.server, {
      localStaticKeyPair: serverStatic,
      events: { onclose: (code) => { srvClosedCode = code } },
    })
    const cli2 = openInitiatorSecureChannel(p2.client, {
      remoteStaticPublicKey: serverStatic.publicKey,
      retryIntervalMs: 0,
    })
    await cli2.send('msg-a')
    const recordedMsgA = (p2.sentClientToServer[1] as Uint8Array).slice()
    p2.server.onmessage?.(recordedMsgA)
    expect(srvClosedCode).toBe(SERVER_RECORD_FAILED_CLOSE_CODE)

    // 3. Out-of-order / reflected record rejected on client with browser-safe 4003
    const p3 = createTransportPair()
    openResponderSecureChannel(p3.server, { localStaticKeyPair: serverStatic })
    const cli3 = openInitiatorSecureChannel(p3.client, {
      remoteStaticPublicKey: serverStatic.publicKey,
      retryIntervalMs: 0,
      events: { onclose: (code) => { cliClosedCode = code } },
    })
    await cli3.send('reflect-me')
    const clientWire = (p3.sentClientToServer[1] as Uint8Array).slice()
    p3.client.onmessage?.(clientWire)
    expect(cliClosedCode).toBe(CLIENT_RECORD_FAILED_CLOSE_CODE)

    // 4. Recorded handshake + record replay onto fresh responder fails
    const p4 = createTransportPair()
    let freshOpen = false
    let freshMsgs = 0
    openResponderSecureChannel(p4.server, {
      localStaticKeyPair: serverStatic,
      events: {
        onopen: () => { freshOpen = true },
        onmessage: () => { freshMsgs += 1 },
      },
    })
    p4.client.send(p2.sentClientToServer[0] as string) // recorded hello
    expect(freshOpen).toBe(true)
    p4.client.send(recordedMsgA) // recorded ciphertext under old ephemeral
    expect(freshMsgs).toBe(0)
    expect(p4.server.closedCode).toBe(SERVER_RECORD_FAILED_CLOSE_CODE)
  })

  it('enforces protected record bounds and zeroes cipher keys on clear', () => {
    const serverStatic = generateNoiseKeyPair()
    const init = createNoiseInitiator({ remoteStatic: serverStatic.publicKey, prologue: NOISE_PROLOGUE })
    const resp = createNoiseResponder({ localStatic: serverStatic, prologue: NOISE_PROLOGUE })
    const m1 = init.writeMessage(new Uint8Array([1, 1]))
    resp.readMessage(m1)
    const m2 = resp.writeMessage(new Uint8Array([1, 1]))
    init.readMessage(m2)
    const iKeys = init.split()
    const rKeys = resp.split()

    // Empty record
    expect(() => decodeProtectedRecord(new Uint8Array(0), rKeys.receive)).toThrow()

    // Truncated record
    const valid = encodeProtectedRecord('text', new Uint8Array([1, 2, 3]), iKeys.send)
    expect(() => decodeProtectedRecord(valid.subarray(0, valid.byteLength - 1), rKeys.receive)).toThrow()

    // Trailing garbage byte
    const withTrail = new Uint8Array(valid.byteLength + 1)
    withTrail.set(valid)
    expect(() => decodeProtectedRecord(withTrail, rKeys.receive)).toThrow()

    // Claimed length > 16 MiB rejected BEFORE allocating
    const hugeHeader = new Uint8Array(6)
    hugeHeader[0] = 0x01
    hugeHeader[1] = 0x03
    hugeHeader[2] = 0x02 // 32 MiB > 16 MiB
    const sender2 = new CipherState()
    const recv2 = new CipherState()
    const sharedKey = new Uint8Array(32).fill(7)
    sender2.initializeKey(sharedKey)
    recv2.initializeKey(sharedKey)
    const ct = sender2.encryptWithAd(new Uint8Array(0), hugeHeader)
    const rec = new Uint8Array(2 + ct.byteLength)
    rec[0] = (ct.byteLength >>> 8) & 0xff
    rec[1] = ct.byteLength & 0xff
    rec.set(ct, 2)
    expect(() => decodeProtectedRecord(rec, recv2)).toThrow(/16 MiB|mismatch/)

    // Over 16 MiB rejected on encode too
    expect(() => encodeProtectedRecord('binary', new Uint8Array(MAX_RECORD_FRAME_BYTES + 1), sender2)).toThrow()

    // Clear zeroes key state and blocks further decrypt
    expect(iKeys.send.hasKey()).toBe(true)
    iKeys.send.clear()
    expect(iKeys.send.hasKey()).toBe(false)
    rKeys.receive.clear()
    expect(rKeys.receive.hasKey()).toBe(false)
  })

  it('verifies Ed25519 challenge, rt-<52> route preimage auth, join token, and pairing URI', () => {
    // Ed25519 auth
    const kp = generateDeviceKeyPair()
    const ser = serializeDeviceKeyPair(kp)
    const restored = deserializeDeviceKeyPair(ser)
    const sig = signAuthChallenge(restored.secretKey, 'host_1', 'nonce_abc')
    expect(verifyAuthChallenge(ser.publicKey, 'host_1', 'nonce_abc', sig)).toBe(true)
    expect(verifyAuthChallenge(ser.publicKey, 'host_2', 'nonce_abc', sig)).toBe(false)
    expect(verifyAuthChallenge(ser.publicKey, 'host_1', 'nonce_xyz', sig)).toBe(false)

    // Preimage route auth
    const secret = generateRelayRouteSecret()
    const routeId = deriveRelayRouteId(secret)
    expect(isPreimageRouteId(routeId)).toBe(true)
    expect(verifyRelayPreimageAuth(routeId, formatRelayPreimageAuthHeader(secret))).toEqual({ ok: true })
    expect(verifyRelayPreimageAuth(routeId, undefined)).toEqual({ ok: false, reason: 'missing_auth' })
    const otherSecret = generateRelayRouteSecret()
    expect(verifyRelayPreimageAuth(routeId, formatRelayPreimageAuthHeader(otherSecret))).toEqual({
      ok: false,
      reason: 'route_denied',
    })
    expect(verifyRelayPreimageAuth('legacy-route', formatRelayPreimageAuthHeader(secret))).toEqual({
      ok: false,
      reason: 'invalid_route_id',
    })

    // Join token (constant-time SHA-256 comparison across equal and mismatched lengths)
    expect(verifyRelayJoinToken(undefined, undefined)).toBe(true)
    expect(verifyRelayJoinToken('sec-123', 'sec-123')).toBe(true)
    expect(verifyRelayJoinToken('sec-123', 'sec-124')).toBe(false)
    expect(verifyRelayJoinToken('sec-123', 's')).toBe(false)
    expect(verifyRelayJoinToken('sec-123', 'sec-123-extra-long')).toBe(false)
    expect(verifyRelayJoinToken('sec-123', undefined)).toBe(false)
    expect(verifyRelayJoinToken('sec-123', '   ')).toBe(false)

    // Challenge parts must reject newlines, whitespace, and empty strings
    for (const bad of ['', 'host\n1', 'host\r1', 'host 1', 'host\t1']) {
      expect(() => buildAuthChallengeMessage(bad, 'nonce_ok')).toThrow()
      expect(() => buildAuthChallengeMessage('host_ok', bad)).toThrow()
      expect(() => signAuthChallenge(restored.secretKey, bad, 'nonce_ok')).toThrow()
      expect(verifyAuthChallenge(ser.publicKey, bad, 'nonce_ok', sig)).toBe(false)
      expect(verifyAuthChallenge(ser.publicKey, 'host_ok', bad, sig)).toBe(false)
    }

    // Pairing URI
    const hostPk = bytesToBase64Url(generateNoiseKeyPair().publicKey)
    const uri = buildPairingUri({
      hostId: 'host_abc',
      name: 'My PC',
      pk: hostPk,
      invite: 'inv_secret',
      direct: ['ws://100.64.0.10:19390', 'ws://192.168.1.5:19390'],
      relay: 'wss://relay.example.com/ws',
      routeId,
    })
    expect(uri.startsWith('superagent://pair#')).toBe(true)
    const parsed = parsePairingUri(uri)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.data.direct).toEqual(['ws://100.64.0.10:19390', 'ws://192.168.1.5:19390'])
      expect(parsed.data.relay).toBe('wss://relay.example.com/ws')
      expect(parsed.data.routeId).toBe(routeId)
    }

    // Reject query-string params and invalid routeId
    expect(parsePairingUri(`superagent://pair?v=1#pk=${hostPk}`).ok).toBe(false)
    expect(parsePairingUri(`superagent://pair#v=1&hostId=h&name=n&pk=${hostPk}&invite=i&relay=wss://r.test/ws&routeId=bad`).ok).toBe(false)
  })

  it('keeps native node:crypto and @noble/ciphers CipherState interoperable and rejects tampered tags', async () => {
    const key = new Uint8Array(32).map((_, i) => (i * 7 + 3) & 0xff)
    const ad = new TextEncoder().encode('superagent-aad-check')
    const plaintext = new TextEncoder().encode('Hello Noise NK cross-backend!')

    // Default Node backend (uses process.getBuiltinModule('node:crypto'))
    const nativeEnc = new CipherState()
    nativeEnc.initializeKey(key)
    const nativeCt = nativeEnc.encryptWithAd(ad, plaintext)

    // Force @noble/ciphers fallback via isolated module reload
    const origGetBuiltin = (process as { getBuiltinModule?: typeof process.getBuiltinModule }).getBuiltinModule
    let NobleCipherState: typeof CipherState
    try {
      ;(process as { getBuiltinModule?: unknown }).getBuiltinModule = undefined
      vi.resetModules()
      const mod = await import('../packages/remote-protocol/src/noise/cipher-state')
      NobleCipherState = mod.CipherState
    } finally {
      ;(process as { getBuiltinModule?: unknown }).getBuiltinModule = origGetBuiltin
    }

    const nobleDec = new NobleCipherState()
    nobleDec.initializeKey(key)
    expect(nobleDec.decryptWithAd(ad, nativeCt)).toEqual(plaintext)

    const nobleEnc = new NobleCipherState()
    nobleEnc.initializeKey(key)
    const nobleCt = nobleEnc.encryptWithAd(ad, plaintext)
    expect(nobleCt).toEqual(nativeCt)

    const nativeDec = new CipherState()
    nativeDec.initializeKey(key)
    expect(nativeDec.decryptWithAd(ad, nobleCt)).toEqual(plaintext)

    // Tampered auth tag and mismatched AAD must fail without advancing nonce
    const badTag = nativeCt.slice()
    badTag[badTag.byteLength - 1] ^= 0x01
    const recv = new CipherState()
    recv.initializeKey(key)
    expect(() => recv.decryptWithAd(ad, badTag)).toThrow(/authentication failed/)
    expect(recv.nonce()).toBe(0n)
    expect(() => recv.decryptWithAd(new Uint8Array([1, 2, 3]), nativeCt)).toThrow(/authentication failed/)
    expect(recv.nonce()).toBe(0n)
    expect(recv.decryptWithAd(ad, nativeCt)).toEqual(plaintext)
    expect(recv.nonce()).toBe(1n)
  })

  it('falls back to @noble/ciphers when node:crypto throws ERR_CRYPTO_UNKNOWN_CIPHER (Electron BoringSSL)', async () => {
    const key = new Uint8Array(32).map((_, i) => (i * 11 + 5) & 0xff)
    const ad = new TextEncoder().encode('electron-boringssl-aad')
    const plaintext = new TextEncoder().encode('Hello Electron BoringSSL fallback!')

    const refEnc = new CipherState()
    refEnc.initializeKey(key)
    const refCt = refEnc.encryptWithAd(ad, plaintext)

    const throwUnknownCipher = () => {
      const err = new Error('Unknown cipher') as Error & { code?: string }
      err.code = 'ERR_CRYPTO_UNKNOWN_CIPHER'
      throw err
    }

    const origGetBuiltin = (process as { getBuiltinModule?: typeof process.getBuiltinModule }).getBuiltinModule
    let FallbackCipherState: typeof CipherState
    try {
      ;(process as { getBuiltinModule?: unknown }).getBuiltinModule = (id: string) => {
        if (id === 'node:crypto') {
          return {
            createCipheriv: throwUnknownCipher,
            createDecipheriv: throwUnknownCipher,
          }
        }
        return origGetBuiltin?.(id)
      }
      vi.resetModules()
      const mod = await import('../packages/remote-protocol/src/noise/cipher-state')
      FallbackCipherState = mod.CipherState
    } finally {
      ;(process as { getBuiltinModule?: unknown }).getBuiltinModule = origGetBuiltin
    }

    const fbEnc = new FallbackCipherState()
    fbEnc.initializeKey(key)
    const fbCt = fbEnc.encryptWithAd(ad, plaintext)
    expect(fbCt).toEqual(refCt)

    const fbDec = new FallbackCipherState()
    fbDec.initializeKey(key)
    expect(fbDec.decryptWithAd(ad, refCt)).toEqual(plaintext)
  })
})
