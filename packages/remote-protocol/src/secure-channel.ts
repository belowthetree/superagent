/**
 * Noise_NK_25519_ChaChaPoly_SHA256 endpoint-encrypted channel.
 *
 * Strictly NO legacy fallback: any malformed, missing-version, or downgraded
 * handshake envelope immediately terminates the connection.
 */
import { base64ToBytes, bytesToBase64, utf8Decode, utf8Encode } from './encoding'
import {
  CipherState,
  NoiseProtocolError,
  createNoiseInitiator,
  createNoiseResponder,
  type NoiseHandshake,
  type NoiseKeyPair,
} from './noise/index'
import {
  decodeProtectedRecord,
  encodeProtectedRecord,
  protectedRecordByteLength,
  type FrameKind,
} from './protected-records'

export type RawTransportMessage = string | Uint8Array | ArrayBuffer

export interface RawTransport {
  send(data: string | Uint8Array): void | Promise<void>
  close(code?: number, reason?: string): void
  onmessage: ((message: RawTransportMessage) => void) | null
  onclose: ((code: number, reason: string) => void) | null
  onerror: ((error: Error) => void) | null
}

export interface SecureChannelEvents {
  onopen?: () => void
  onmessage?: (message: string | Uint8Array, kind: FrameKind) => void
  onclose?: (code: number, reason: string) => void
  onerror?: (error: Error) => void
}

export interface SecureChannel {
  send(data: string | Uint8Array): Promise<void>
  close(code?: number, reason?: string): void
  isOpen(): boolean
  binaryCiphertext(): boolean
  outboundWireByteLength(data: string | Uint8Array): number
  onTransitionToOpen(cb: () => void): void
  onClose(cb: () => void): void
}

export interface InitiatorSecureChannelOptions {
  remoteStaticPublicKey: Uint8Array
  offerBinaryCiphertext?: boolean
  retryIntervalMs?: number
  ephemeral?: NoiseKeyPair
  events?: SecureChannelEvents
}

export interface ResponderSecureChannelOptions {
  localStaticKeyPair: NoiseKeyPair
  allowBinaryCiphertext?: boolean
  ephemeral?: NoiseKeyPair
  events?: SecureChannelEvents
}

export const NOISE_PROLOGUE = utf8Encode('superagent-remote-e2ee/1')
export const HANDSHAKE_ENVELOPE_VERSION = 1
export const PARAMS_VERSION = 0x01
export const PARAM_FLAG_BINARY_CIPHERTEXT = 0x01
export const PARAM_FLAGS_KNOWN = PARAM_FLAG_BINARY_CIPHERTEXT

export const HANDSHAKE_REJECTED_CLOSE_CODE = 1008
export const CLIENT_HANDSHAKE_FAILED_CLOSE_CODE = 4002
export const CLIENT_RECORD_FAILED_CLOSE_CODE = 4003
export const SERVER_RECORD_FAILED_CLOSE_CODE = 1011
export const REHANDSHAKE_MISMATCH_REASON = 'E2EE re-handshake transcript mismatch'

const DEFAULT_HANDSHAKE_RETRY_MS = 1000
const MAX_PENDING_SENDS = 64
const MAX_PENDING_BYTES = 2 * 1024 * 1024

interface HelloEnvelope {
  type: 'e2ee_hello'
  v: 1
  message: string
}

interface ReadyEnvelope {
  type: 'e2ee_ready'
  v: 1
  message: string
}

interface NegotiatedParams {
  binaryCiphertext: boolean
}

function encodeParams(params: NegotiatedParams): Uint8Array {
  const flags = params.binaryCiphertext ? PARAM_FLAG_BINARY_CIPHERTEXT : 0
  return new Uint8Array([PARAMS_VERSION, flags])
}

function decodeParams(bytes: Uint8Array): NegotiatedParams {
  if (bytes.byteLength !== 2) {
    throw new NoiseProtocolError('invalid handshake parameters length')
  }
  if (bytes[0] !== PARAMS_VERSION) {
    throw new NoiseProtocolError(`unsupported handshake params version: ${bytes[0]}`)
  }
  if ((bytes[1] & ~PARAM_FLAGS_KNOWN) !== 0) {
    throw new NoiseProtocolError('reserved handshake parameter flag set')
  }
  return {
    binaryCiphertext: (bytes[1] & PARAM_FLAG_BINARY_CIPHERTEXT) !== 0,
  }
}

function parseEnvelope(raw: unknown): HelloEnvelope | ReadyEnvelope | null {
  if (typeof raw !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const rec = parsed as Record<string, unknown>
  if (rec.v !== HANDSHAKE_ENVELOPE_VERSION) return null
  if (typeof rec.message !== 'string' || rec.message.length === 0) return null
  if (rec.type === 'e2ee_hello') {
    return { type: 'e2ee_hello', v: 1, message: rec.message }
  }
  if (rec.type === 'e2ee_ready') {
    return { type: 'e2ee_ready', v: 1, message: rec.message }
  }
  return null
}

function normalizeBinary(raw: RawTransportMessage): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw)
  return null
}

function normalizePayload(data: string | Uint8Array): { kind: FrameKind; bytes: Uint8Array } {
  if (typeof data === 'string') {
    return { kind: 'text', bytes: utf8Encode(data) }
  }
  return { kind: 'binary', bytes: data }
}

function unrefTimer(handle: ReturnType<typeof setInterval>): void {
  if (handle && typeof handle === 'object' && 'unref' in handle && typeof handle.unref === 'function') {
    handle.unref()
  }
}

class ProtectedChannelBase implements SecureChannel {
  protected state: 'handshaking' | 'open' | 'closed' = 'handshaking'
  protected sendCipher: CipherState | null = null
  protected receiveCipher: CipherState | null = null
  protected useBinaryCiphertext = true
  private closeNotified = false
  private readonly openListeners: Array<() => void> = []
  private readonly closeListeners: Array<() => void> = []
  private pendingSends: Array<string | Uint8Array> = []
  private pendingBytes = 0

  constructor(
    protected readonly transport: RawTransport,
    protected readonly events: SecureChannelEvents,
    private readonly recordFailureCloseCode: number
  ) {}

  isOpen(): boolean {
    return this.state === 'open'
  }

  binaryCiphertext(): boolean {
    return this.useBinaryCiphertext
  }

  outboundWireByteLength(data: string | Uint8Array): number {
    const { bytes } = normalizePayload(data)
    const rawWire = protectedRecordByteLength(bytes.byteLength)
    return this.useBinaryCiphertext ? rawWire : Math.ceil(rawWire / 3) * 4
  }

  onTransitionToOpen(cb: () => void): void {
    if (this.state === 'open') {
      cb()
      return
    }
    if (this.state === 'closed') return
    this.openListeners.push(cb)
  }

  onClose(cb: () => void): void {
    if (this.state === 'closed') {
      cb()
      return
    }
    this.closeListeners.push(cb)
  }

  async send(data: string | Uint8Array): Promise<void> {
    if (this.state === 'closed') {
      throw new NoiseProtocolError('secure channel is closed')
    }
    if (this.state === 'handshaking') {
      const { bytes } = normalizePayload(data)
      if (
        this.pendingSends.length >= MAX_PENDING_SENDS ||
        this.pendingBytes + bytes.byteLength > MAX_PENDING_BYTES
      ) {
        throw new NoiseProtocolError('pending send queue exceeded while handshaking')
      }
      this.pendingSends.push(data)
      this.pendingBytes += bytes.byteLength
      return
    }
    await this.transmitEncrypted(data)
  }

  close(code = 1000, reason = ''): void {
    if (this.state === 'closed') return
    this.transitionToClosed(code, reason, true)
  }

  protected transitionToOpen(
    ciphers: { send: CipherState; receive: CipherState },
    binaryCiphertext: boolean
  ): void {
    if (this.state !== 'handshaking') {
      ciphers.send.clear()
      ciphers.receive.clear()
      return
    }
    this.sendCipher = ciphers.send
    this.receiveCipher = ciphers.receive
    this.useBinaryCiphertext = binaryCiphertext
    this.state = 'open'

    for (const cb of this.openListeners.splice(0)) {
      try {
        cb()
      } catch {
        // isolate listener error
      }
    }
    try {
      this.events.onopen?.()
    } catch {
      // isolate callback error
    }

    const queued = this.pendingSends
    this.pendingSends = []
    this.pendingBytes = 0
    for (const item of queued) {
      if (this.state !== 'open') break
      void this.transmitEncrypted(item).catch((err) => {
        this.events.onerror?.(err instanceof Error ? err : new Error(String(err)))
      })
    }
  }

  protected transitionToClosed(code: number, reason: string, closeTransport: boolean): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.pendingSends = []
    this.pendingBytes = 0
    this.wipeSessionKeys()

    if (closeTransport) {
      try {
        this.transport.close(code, reason)
      } catch {
        // ignore transport close error
      }
    }
    this.notifyClosed(code, reason)
  }

  protected handleTransportRecord(message: RawTransportMessage): void {
    if (this.state !== 'open' || !this.receiveCipher) return
    let recordBytes: Uint8Array
    try {
      const bin = normalizeBinary(message)
      if (this.useBinaryCiphertext) {
        if (!bin) {
          throw new NoiseProtocolError('expected binary ciphertext record')
        }
        recordBytes = bin
      } else if (bin) {
        recordBytes = bin
      } else if (typeof message === 'string') {
        recordBytes = base64ToBytes(message)
      } else {
        throw new NoiseProtocolError('unsupported transport message type')
      }
      const decoded = decodeProtectedRecord(recordBytes, this.receiveCipher)
      if (decoded.kind === 'text') {
        this.events.onmessage?.(utf8Decode(decoded.data), 'text')
      } else {
        this.events.onmessage?.(decoded.data, 'binary')
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.events.onerror?.(error)
      this.transitionToClosed(this.recordFailureCloseCode, error.message.slice(0, 120), true)
    }
  }

  protected wipeSessionKeys(): void {
    this.sendCipher?.clear()
    this.sendCipher = null
    this.receiveCipher?.clear()
    this.receiveCipher = null
  }

  private async transmitEncrypted(data: string | Uint8Array): Promise<void> {
    if (this.state !== 'open' || !this.sendCipher) {
      throw new NoiseProtocolError('secure channel is not open')
    }
    const { kind, bytes } = normalizePayload(data)
    const record = encodeProtectedRecord(kind, bytes, this.sendCipher)
    const wire = this.useBinaryCiphertext ? record : bytesToBase64(record)
    await this.transport.send(wire)
  }

  private notifyClosed(code: number, reason: string): void {
    if (this.closeNotified) return
    this.closeNotified = true
    for (const cb of this.closeListeners.splice(0)) {
      try {
        cb()
      } catch {
        // isolate listener error
      }
    }
    try {
      this.events.onclose?.(code, reason)
    } catch {
      // isolate callback error
    }
  }
}

class InitiatorSecureChannel extends ProtectedChannelBase {
  private noise: NoiseHandshake | null
  private readonly offered: NegotiatedParams
  private retryTimer: ReturnType<typeof setInterval> | null = null

  constructor(transport: RawTransport, options: InitiatorSecureChannelOptions) {
    super(transport, options.events ?? {}, CLIENT_RECORD_FAILED_CLOSE_CODE)
    this.offered = { binaryCiphertext: options.offerBinaryCiphertext ?? true }
    this.noise = createNoiseInitiator({
      remoteStatic: options.remoteStaticPublicKey,
      prologue: NOISE_PROLOGUE,
      ephemeral: options.ephemeral,
    })

    const msg1 = this.noise.writeMessage(encodeParams(this.offered))
    const hello: HelloEnvelope = {
      type: 'e2ee_hello',
      v: HANDSHAKE_ENVELOPE_VERSION,
      message: bytesToBase64(msg1),
    }
    const helloText = JSON.stringify(hello)

    transport.onmessage = (message) => this.handleMessage(message)
    transport.onclose = (code, reason) => {
      this.clearRetry()
      this.clearHandshake()
      this.transitionToClosed(code, reason, false)
    }
    transport.onerror = (error) => this.events.onerror?.(error)

    const sendHello = () => {
      if (this.state !== 'handshaking') {
        this.clearRetry()
        return
      }
      try {
        const res = transport.send(helloText)
        if (res) {
          void res.catch((err) => {
            this.events.onerror?.(err instanceof Error ? err : new Error(String(err)))
          })
        }
      } catch (err) {
        this.events.onerror?.(err instanceof Error ? err : new Error(String(err)))
      }
    }

    sendHello()
    const retryMs = options.retryIntervalMs ?? DEFAULT_HANDSHAKE_RETRY_MS
    if (retryMs > 0) {
      this.retryTimer = setInterval(sendHello, retryMs)
      unrefTimer(this.retryTimer)
    }
  }

  protected override wipeSessionKeys(): void {
    this.clearRetry()
    this.clearHandshake()
    super.wipeSessionKeys()
  }

  private clearRetry(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer)
      this.retryTimer = null
    }
  }

  private clearHandshake(): void {
    this.noise?.clear()
    this.noise = null
  }

  private handleMessage(message: RawTransportMessage): void {
    if (this.state === 'closed') return
    if (this.state === 'open') {
      // Strictly ignore duplicate e2ee_ready frames after open (e.g. from idempotent hello retries).
      if (typeof message === 'string') {
        const maybeReady = parseEnvelope(message)
        if (maybeReady?.type === 'e2ee_ready') return
      }
      this.handleTransportRecord(message)
      return
    }

    const env = parseEnvelope(message)
    if (!env || env.type !== 'e2ee_ready' || !this.noise) {
      const err = new NoiseProtocolError('invalid or legacy e2ee_ready envelope')
      this.events.onerror?.(err)
      this.transitionToClosed(CLIENT_HANDSHAKE_FAILED_CLOSE_CODE, err.message, true)
      return
    }

    try {
      const msg2 = base64ToBytes(env.message)
      const paramsBytes = this.noise.readMessage(msg2)
      const selected = decodeParams(paramsBytes)
      if (selected.binaryCiphertext && !this.offered.binaryCiphertext) {
        throw new NoiseProtocolError('server selected unoffered flag: binaryCiphertext')
      }
      const ciphers = this.noise.split()
      this.clearHandshake()
      this.clearRetry()
      this.transitionToOpen(ciphers, selected.binaryCiphertext)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
      this.events.onerror?.(error)
      this.transitionToClosed(
        CLIENT_HANDSHAKE_FAILED_CLOSE_CODE,
        error.message.slice(0, 120),
        true
      )
    }
  }
}

class ResponderSecureChannel extends ProtectedChannelBase {
  private readonly localStaticKeyPair: NoiseKeyPair
  private readonly allowBinaryCiphertext: boolean
  private readonly ephemeral?: NoiseKeyPair
  private firstHelloText: string | null = null
  private firstReadyText: string | null = null

  constructor(transport: RawTransport, options: ResponderSecureChannelOptions) {
    super(transport, options.events ?? {}, SERVER_RECORD_FAILED_CLOSE_CODE)
    this.localStaticKeyPair = options.localStaticKeyPair
    this.allowBinaryCiphertext = options.allowBinaryCiphertext ?? true
    this.ephemeral = options.ephemeral

    transport.onmessage = (message) => this.handleMessage(message)
    transport.onclose = (code, reason) => this.transitionToClosed(code, reason, false)
    transport.onerror = (error) => this.events.onerror?.(error)
  }

  private handleMessage(message: RawTransportMessage): void {
    if (this.state === 'closed') return

    // Check for duplicate or mismatched e2ee_hello retries even while open.
    if (typeof message === 'string' && this.firstHelloText !== null) {
      if (message === this.firstHelloText && this.firstReadyText !== null) {
        // Idempotent retry: resend exact cached ready without touching transport counters.
        try {
          const res = this.transport.send(this.firstReadyText)
          if (res) void res.catch(() => undefined)
        } catch {
          // ignore
        }
        return
      }
      const maybeEnv = parseEnvelope(message)
      if (maybeEnv?.type === 'e2ee_hello') {
        const err = new NoiseProtocolError(REHANDSHAKE_MISMATCH_REASON)
        this.events.onerror?.(err)
        this.transitionToClosed(HANDSHAKE_REJECTED_CLOSE_CODE, REHANDSHAKE_MISMATCH_REASON, true)
        return
      }
      if (this.state === 'open') {
        this.handleTransportRecord(message)
        return
      }
    }

    if (this.state === 'open') {
      this.handleTransportRecord(message)
      return
    }

    // Handshaking state: strictly require e2ee_hello v:1
    if (typeof message !== 'string') {
      const err = new NoiseProtocolError('expected text e2ee_hello envelope')
      this.events.onerror?.(err)
      this.transitionToClosed(HANDSHAKE_REJECTED_CLOSE_CODE, err.message, true)
      return
    }
    const env = parseEnvelope(message)
    if (!env || env.type !== 'e2ee_hello') {
      const err = new NoiseProtocolError('invalid or legacy e2ee_hello envelope')
      this.events.onerror?.(err)
      this.transitionToClosed(HANDSHAKE_REJECTED_CLOSE_CODE, err.message, true)
      return
    }

    const noise = createNoiseResponder({
      localStatic: this.localStaticKeyPair,
      prologue: NOISE_PROLOGUE,
      ephemeral: this.ephemeral,
    })

    try {
      const msg1 = base64ToBytes(env.message)
      const paramsBytes = noise.readMessage(msg1)
      const offered = decodeParams(paramsBytes)
      const selected: NegotiatedParams = {
        binaryCiphertext: offered.binaryCiphertext && this.allowBinaryCiphertext,
      }
      const msg2 = noise.writeMessage(encodeParams(selected))
      const ready: ReadyEnvelope = {
        type: 'e2ee_ready',
        v: HANDSHAKE_ENVELOPE_VERSION,
        message: bytesToBase64(msg2),
      }
      const readyText = JSON.stringify(ready)
      const ciphers = noise.split()
      noise.clear()

      this.firstHelloText = message
      this.firstReadyText = readyText

      const sendRes = this.transport.send(readyText)
      if (sendRes) {
        void sendRes.catch((err) => {
          this.events.onerror?.(err instanceof Error ? err : new Error(String(err)))
          this.transitionToClosed(HANDSHAKE_REJECTED_CLOSE_CODE, 'failed to send e2ee_ready', true)
        })
      }
      this.transitionToOpen(ciphers, selected.binaryCiphertext)
    } catch (err) {
      noise.clear()
      const error = err instanceof Error ? err : new Error(String(err))
      this.events.onerror?.(error)
      this.transitionToClosed(
        HANDSHAKE_REJECTED_CLOSE_CODE,
        error.message.slice(0, 120),
        true
      )
    }
  }
}

export function openInitiatorSecureChannel(
  transport: RawTransport,
  options: InitiatorSecureChannelOptions
): SecureChannel {
  return new InitiatorSecureChannel(transport, options)
}

export function openResponderSecureChannel(
  transport: RawTransport,
  options: ResponderSecureChannelOptions
): SecureChannel {
  return new ResponderSecureChannel(transport, options)
}
