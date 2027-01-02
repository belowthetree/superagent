/**
 * Shared Node/Main-only binary framing protocol and transport contracts for `sa-native-core.exe`.
 * NEVER import or re-export this module from `packages/shared/src/client.ts`.
 */

export const NATIVE_PROTOCOL_VERSION = 1
export const NATIVE_PIPE_PREFIX = '\\\\.\\pipe\\superagent-native-'
export const NATIVE_FRAME_HEADER_BYTES = 10
export const NATIVE_MAX_CONTROL_PAYLOAD_BYTES = 1024 * 1024 // 1 MiB
export const NATIVE_MAX_ERR_PAYLOAD_BYTES = 64 * 1024 // 64 KiB
export const NATIVE_MAX_BINARY_CHUNK_BYTES = 64 * 1024 // 64 KiB raw bytes
export const NATIVE_MAX_BINARY_CHUNK_META_BYTES = 1024
export const NATIVE_MAX_BINARY_CHUNK_PAYLOAD_BYTES =
  4 + NATIVE_MAX_BINARY_CHUNK_META_BYTES + NATIVE_MAX_BINARY_CHUNK_BYTES
export const NATIVE_PING_PONG_PAYLOAD_BYTES = 8

export const NativeFrameType = {
  Req: 1,
  ResOk: 2,
  ResErr: 3,
  Event: 4,
  BinaryChunk: 5,
  Ping: 6,
  Pong: 7,
} as const
export type NativeFrameType = (typeof NativeFrameType)[keyof typeof NativeFrameType]

export const NativeFramePriority = {
  High: 0,
  Normal: 1,
  Low: 2,
} as const
export type NativeFramePriority = (typeof NativeFramePriority)[keyof typeof NativeFramePriority]

export type NativeBackendMode = 'rust' | 'legacy'

export function resolveNativeBackendMode(
  env: Record<string, string | undefined> = process.env
): NativeBackendMode {
  const raw = env.SUPERAGENT_NATIVE_BACKEND?.trim().toLowerCase()
  if (raw === 'legacy' || raw === 'fallback') return 'legacy'
  return 'rust'
}

export interface NativeFrame {
  frameType: NativeFrameType
  priority: NativeFramePriority
  reqId: number
  payload: Buffer
}

export interface NativeBinaryChunkMeta {
  reqId: number
  blobId: string
  seq: number
  isFinal: boolean
  totalBytes: number
  mime: string
}

export interface NativeRpcErrorPayload {
  code: string
  message: string
  retryable: boolean
}

export interface NativeBootstrapConfig {
  protocolVersion: number
  pipeName: string
  token: string
  electronPid: number
  userdataDir: string
  disableShellTakeover?: boolean
  disableHooks?: boolean
}

export interface NativeHelloResponse {
  ok: boolean
  daemonPid: number
  protocolVersion: number
  hasShellLock: boolean
  error?: string
}

export interface NativeHookConfig {
  altTabEnabled: boolean
  winDEnabled: boolean
  winEEnabled: boolean
  winSEnabled: boolean
  winWEnabled: boolean
  winQEnabled?: boolean
  winTapEnabled: boolean
  tilingWinEnabled: boolean
  winArrowEnabled: boolean
  startMenuTakeover?: boolean
  winArrowHorizontalOnly?: boolean
}

export interface TaskbarVisibilityDetail {
  hwndVisible: boolean
  alpha: number | null
  clickThrough: boolean
  effectivelyVisible: boolean
}

export function computeTaskbarEffectivelyVisible(
  hwndVisible: boolean,
  alpha: number | null,
  clickThrough: boolean
): boolean {
  const transparentPassthrough = alpha === 0 && clickThrough
  return hwndVisible && !transparentPassthrough
}

export interface NativeTaskbarMirrorState {
  mode: 'native' | 'autohide' | 'immersive'
  taskbarHidden: boolean
  autoHideActive: boolean
  autoHideChangedByUs: boolean
  prevAutoHideState: number
  visibility: TaskbarVisibilityDetail
  message: string
}

export interface NativeRectPx {
  left: number
  top: number
  right: number
  bottom: number
}

export interface NativeAppBarMirrorEntry {
  displayId: string
  rectPx: NativeRectPx
  managedHwnd: string
  externalHwnd?: string | null
}

export interface SessionSyncSnapshot {
  snapshotEpoch: number
  hasShellTakeoverLock: boolean
  taskbarState: NativeTaskbarMirrorState
  registeredAppBars: NativeAppBarMirrorEntry[]
  trayIcons: unknown[]
  trayBadges: unknown[]
  trayProgress: unknown[]
  windowsSnapshot: unknown[]
  foregroundHwnd: string | null
  topmostBandSnapshot: unknown[]
  workAreas: unknown[]
  hookConfig: NativeHookConfig
  heldOverlayArms: unknown | null
  monitors?: unknown[]
  virtualScreenBoundsPx?: { x: number; y: number; w: number; h: number } | null
  systemWorkAreaPx?: { x: number; y: number; w: number; h: number } | null
  fullscreenByDisplay?: Record<string, boolean>
  focusedWindowFrame?: unknown | null
  focusedExternalTarget?: unknown | null
  desktopAttachStatus?: unknown | null
}

export interface NativeCoreTransport {
  readonly backend: 'rust-pipe' | 'mock' | 'fallback'
  connect(): Promise<void>
  request<TRes = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; priority?: 'high' | 'normal' }
  ): Promise<TRes>
  fire(method: string, params?: unknown, opts?: { layoutEpoch?: number }): void
  onEvent(handler: (event: string, payload: unknown) => void): () => void
  onBinaryBlob(
    handler: (
      meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
      data: Buffer
    ) => void
  ): () => void
  isConnected(): boolean
  detach(): Promise<void>
  shutdown(timeoutMs?: number): Promise<void>
}

export function maxPayloadForFrameType(frameType: NativeFrameType): number {
  switch (frameType) {
    case NativeFrameType.Req:
    case NativeFrameType.ResOk:
    case NativeFrameType.Event:
      return NATIVE_MAX_CONTROL_PAYLOAD_BYTES
    case NativeFrameType.ResErr:
      return NATIVE_MAX_ERR_PAYLOAD_BYTES
    case NativeFrameType.BinaryChunk:
      return NATIVE_MAX_BINARY_CHUNK_PAYLOAD_BYTES
    case NativeFrameType.Ping:
    case NativeFrameType.Pong:
      return NATIVE_PING_PONG_PAYLOAD_BYTES
    default:
      throw new Error(`Invalid native frame type: ${String(frameType)}`)
  }
}

export function encodeNativeFrame(frame: NativeFrame): Buffer {
  const limit = maxPayloadForFrameType(frame.frameType)
  if (frame.payload.length > limit) {
    throw new Error(
      `Native frame payload too large (type=${frame.frameType}, len=${frame.payload.length}, limit=${limit})`
    )
  }
  if (
    (frame.frameType === NativeFrameType.Ping || frame.frameType === NativeFrameType.Pong) &&
    frame.payload.length !== NATIVE_PING_PONG_PAYLOAD_BYTES
  ) {
    throw new Error(`Invalid ping/pong payload length: ${frame.payload.length}`)
  }
  const out = Buffer.allocUnsafe(NATIVE_FRAME_HEADER_BYTES + frame.payload.length)
  out.writeUInt32LE(frame.payload.length, 0)
  out.writeUInt8(frame.frameType, 4)
  out.writeUInt8(frame.priority, 5)
  out.writeUInt32LE(frame.reqId >>> 0, 6)
  frame.payload.copy(out, NATIVE_FRAME_HEADER_BYTES)
  return out
}

export function encodeBinaryChunkPayload(meta: NativeBinaryChunkMeta, data: Buffer): Buffer {
  if (data.length > NATIVE_MAX_BINARY_CHUNK_BYTES) {
    throw new Error(`Binary chunk exceeds ${NATIVE_MAX_BINARY_CHUNK_BYTES} bytes`)
  }
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8')
  if (metaBuf.length > NATIVE_MAX_BINARY_CHUNK_META_BYTES) {
    throw new Error(`Binary chunk metadata exceeds ${NATIVE_MAX_BINARY_CHUNK_META_BYTES} bytes`)
  }
  const out = Buffer.allocUnsafe(4 + metaBuf.length + data.length)
  out.writeUInt32LE(metaBuf.length, 0)
  metaBuf.copy(out, 4)
  data.copy(out, 4 + metaBuf.length)
  return out
}

export function decodeBinaryChunkPayload(payload: Buffer): {
  meta: NativeBinaryChunkMeta
  data: Buffer
} {
  if (payload.length < 4) {
    throw new Error('Truncated binary chunk payload')
  }
  const metaLen = payload.readUInt32LE(0)
  if (metaLen > NATIVE_MAX_BINARY_CHUNK_META_BYTES || 4 + metaLen > payload.length) {
    throw new Error('Invalid binary chunk metadata length')
  }
  const meta = JSON.parse(payload.subarray(4, 4 + metaLen).toString('utf8')) as NativeBinaryChunkMeta
  const data = payload.subarray(4 + metaLen)
  if (data.length > NATIVE_MAX_BINARY_CHUNK_BYTES) {
    throw new Error(`Binary chunk exceeds ${NATIVE_MAX_BINARY_CHUNK_BYTES} bytes`)
  }
  return { meta, data }
}

export class NativeFrameDecoder {
  private buf: Buffer = Buffer.alloc(0)

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.buf = this.buf.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buf, chunk])
  }

  get bufferedLength(): number {
    return this.buf.length
  }

  nextFrame(): NativeFrame | null {
    if (this.buf.length < NATIVE_FRAME_HEADER_BYTES) return null
    const payloadLen = this.buf.readUInt32LE(0)
    const rawType = this.buf.readUInt8(4)
    const rawPriority = this.buf.readUInt8(5)
    const reqId = this.buf.readUInt32LE(6)

    if (rawType < 1 || rawType > 7) {
      this.buf = Buffer.alloc(0)
      throw new Error(`Invalid native frame type: ${rawType}`)
    }
    if (rawPriority > 2) {
      this.buf = Buffer.alloc(0)
      throw new Error(`Invalid native frame priority: ${rawPriority}`)
    }
    const frameType = rawType as NativeFrameType
    const priority = rawPriority as NativeFramePriority
    const limit = maxPayloadForFrameType(frameType)
    if (payloadLen > limit) {
      this.buf = Buffer.alloc(0)
      throw new Error(
        `Native frame payload too large (type=${frameType}, len=${payloadLen}, limit=${limit})`
      )
    }
    if (
      (frameType === NativeFrameType.Ping || frameType === NativeFrameType.Pong) &&
      payloadLen !== NATIVE_PING_PONG_PAYLOAD_BYTES
    ) {
      this.buf = Buffer.alloc(0)
      throw new Error(`Invalid ping/pong payload length: ${payloadLen}`)
    }

    const total = NATIVE_FRAME_HEADER_BYTES + payloadLen
    if (this.buf.length < total) return null
    const payload = Buffer.from(this.buf.subarray(NATIVE_FRAME_HEADER_BYTES, total))
    this.buf = this.buf.length === total ? Buffer.alloc(0) : Buffer.from(this.buf.subarray(total))
    return { frameType, priority, reqId, payload }
  }
}
