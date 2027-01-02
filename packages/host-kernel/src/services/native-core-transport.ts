import crypto from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import { spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import {
  NATIVE_PIPE_PREFIX,
  NATIVE_PROTOCOL_VERSION,
  NativeFrameDecoder,
  NativeFramePriority,
  NativeFrameType,
  decodeBinaryChunkPayload,
  encodeNativeFrame,
  type DesktopAttachStatus,
  type NativeBootstrapConfig,
  type NativeCoreTransport,
  type NativeFrame,
  type NativeHelloResponse,
  type NativeRpcErrorPayload,
  type NativeTaskbarMirrorState,
  type OsWindowInfo,
  type SessionSyncSnapshot,
  type SimpleRect,
  type TaskbarVisibilityDetail,
} from '@superagent/shared'
import type { Win32MonitorInfo } from './display-registry'

export { resolveNativeBackendMode, type NativeBackendMode, type NativeCoreTransport } from '@superagent/shared'

export const NATIVE_PING_INTERVAL_MS = 2000
export const NATIVE_MAX_MISSED_PONGS = 3
export const NATIVE_FLASH_CRASH_MS = 60_000
export const NATIVE_CRASH_WINDOW_MS = 60 * 60 * 1000
export const NATIVE_MAX_CRASHES_IN_WINDOW = 3
export const NATIVE_SHUTDOWN_TIMEOUT_MS = 1500
export const NATIVE_MAX_INFLIGHT_BLOBS = 64

export class BinaryBlobCollector {
  private readonly ready = new Map<
    string,
    { meta: { reqId: number; blobId: string; totalBytes: number; mime: string }; data: Buffer; ts: number }
  >()
  private readonly waiters = new Map<
    string,
    {
      resolve: (val: { meta: { reqId: number; blobId: string; totalBytes: number; mime: string }; data: Buffer } | null) => void
      timer: NodeJS.Timeout
    }
  >()
  private readonly maxBuffered = 128

  ingest(
    meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
    data: Buffer
  ): void {
    const waiter = this.waiters.get(meta.blobId)
    if (waiter) {
      this.waiters.delete(meta.blobId)
      clearTimeout(waiter.timer)
      waiter.resolve({ meta, data })
      return
    }
    if (this.ready.size >= this.maxBuffered) {
      const oldest = this.ready.keys().next().value
      if (oldest !== undefined) this.ready.delete(oldest)
    }
    this.ready.set(meta.blobId, { meta, data, ts: Date.now() })
  }

  waitFor(
    blobId: string,
    timeoutMs = 3000
  ): Promise<{ meta: { reqId: number; blobId: string; totalBytes: number; mime: string }; data: Buffer } | null> {
    const hit = this.ready.get(blobId)
    if (hit) {
      this.ready.delete(blobId)
      return Promise.resolve({ meta: hit.meta, data: hit.data })
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(blobId)
        resolve(null)
      }, timeoutMs)
      timer.unref?.()
      this.waiters.set(blobId, { resolve, timer })
    })
  }

  clear(): void {
    this.ready.clear()
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer)
      w.resolve(null)
    }
    this.waiters.clear()
  }
}

export class NativeReadMirror {
  snapshotEpoch = 0
  hasShellTakeoverLock = false
  taskbarSnapshot: NativeTaskbarMirrorState | null = null
  taskbarVisibilityDetail: TaskbarVisibilityDetail | null = null
  windowsSnapshot: OsWindowInfo[] = []
  foregroundHwnd: string | null = null
  workAreasByMonitor = new Map<string, unknown>()
  fullscreenByDisplay = new Map<string, boolean>()
  topmostBandSnapshot: unknown[] = []
  monitors: Win32MonitorInfo[] = []
  virtualScreenBoundsPx: SimpleRect | null = null
  systemWorkAreaPx: SimpleRect | null = null
  focusedWindowFrame: {
    hwnd: string
    rectPx: SimpleRect
    isMaximized: boolean
    title: string
    displayId?: string
  } | null = null
  focusedExternalTarget: {
    hwnd: string
    rootOwnerHwnd?: string
    displayId?: string
  } | null = null
  desktopAttachStatus: DesktopAttachStatus | null = null
  trayIcons: unknown[] = []
  trayBadges: unknown[] = []
  trayProgress: unknown[] = []

  private applyExtendedFields(src: Record<string, unknown>): void {
    if (Array.isArray(src.monitors)) {
      this.monitors = src.monitors.map((m) => {
        const rec = m as Win32MonitorInfo
        return { ...rec, boundsPx: { ...rec.boundsPx }, workAreaPx: { ...rec.workAreaPx } }
      })
    }
    if ('virtualScreenBoundsPx' in src) {
      const v = src.virtualScreenBoundsPx as SimpleRect | null | undefined
      this.virtualScreenBoundsPx = v ? { ...v } : null
    }
    if ('systemWorkAreaPx' in src) {
      const w = src.systemWorkAreaPx as SimpleRect | null | undefined
      this.systemWorkAreaPx = w ? { ...w } : null
    }
    if (src.fullscreenByDisplay && typeof src.fullscreenByDisplay === 'object') {
      this.fullscreenByDisplay.clear()
      for (const [k, v] of Object.entries(src.fullscreenByDisplay as Record<string, unknown>)) {
        this.fullscreenByDisplay.set(k, Boolean(v))
      }
    }
    if ('focusedWindowFrame' in src) {
      const f = src.focusedWindowFrame as typeof this.focusedWindowFrame
      this.focusedWindowFrame = f ? { ...f, rectPx: { ...f.rectPx } } : null
    }
    if ('focusedExternalTarget' in src) {
      const t = src.focusedExternalTarget as typeof this.focusedExternalTarget
      this.focusedExternalTarget = t ? { ...t } : null
    }
    if ('desktopAttachStatus' in src && src.desktopAttachStatus && typeof src.desktopAttachStatus === 'object') {
      this.desktopAttachStatus = { ...(src.desktopAttachStatus as DesktopAttachStatus) }
    }
    if (Array.isArray(src.trayIcons)) {
      this.trayIcons = [...src.trayIcons]
    }
    if (Array.isArray(src.trayBadges)) {
      this.trayBadges = [...src.trayBadges]
    }
    if (Array.isArray(src.trayProgress)) {
      this.trayProgress = [...src.trayProgress]
    }
  }

  isDisplayCoveredByFullscreen(boundsPx: SimpleRect): boolean {
    for (const m of this.monitors) {
      if (
        Math.abs(m.boundsPx.x - boundsPx.x) <= 4 &&
        Math.abs(m.boundsPx.y - boundsPx.y) <= 4 &&
        Math.abs(m.boundsPx.w - boundsPx.w) <= 4 &&
        Math.abs(m.boundsPx.h - boundsPx.h) <= 4
      ) {
        const hit = this.fullscreenByDisplay.get(m.deviceName)
        if (hit !== undefined) return hit
      }
    }
    for (const [key, val] of this.fullscreenByDisplay.entries()) {
      if (key === `${boundsPx.x},${boundsPx.y},${boundsPx.w},${boundsPx.h}`) {
        return val
      }
    }
    return false
  }

  applySessionSync(snap: SessionSyncSnapshot): boolean {
    if (!snap || typeof snap.snapshotEpoch !== 'number') return false
    if (snap.snapshotEpoch < this.snapshotEpoch) return false
    this.snapshotEpoch = snap.snapshotEpoch
    this.hasShellTakeoverLock = Boolean(snap.hasShellTakeoverLock)
    if (snap.taskbarState) {
      this.taskbarSnapshot = snap.taskbarState
      this.taskbarVisibilityDetail = snap.taskbarState.visibility ?? null
    }
    this.windowsSnapshot = Array.isArray(snap.windowsSnapshot)
      ? (snap.windowsSnapshot as OsWindowInfo[]).map((w) => ({ ...w, bounds: { ...w.bounds } }))
      : []
    this.foregroundHwnd = snap.foregroundHwnd ?? null
    this.topmostBandSnapshot = Array.isArray(snap.topmostBandSnapshot)
      ? [...snap.topmostBandSnapshot]
      : []
    this.workAreasByMonitor.clear()
    if (Array.isArray(snap.workAreas)) {
      for (const area of snap.workAreas) {
        const rec = area as { displayId?: string } | null
        if (rec?.displayId) {
          this.workAreasByMonitor.set(rec.displayId, area)
        }
      }
    }
    this.applyExtendedFields(snap as unknown as Record<string, unknown>)
    return true
  }

  applyDelta(delta: Record<string, unknown>): boolean {
    const epoch = typeof delta.snapshotEpoch === 'number' ? delta.snapshotEpoch : null
    if (epoch !== null && epoch < this.snapshotEpoch) return false
    if (epoch !== null) this.snapshotEpoch = epoch
    if ('foregroundHwnd' in delta) {
      this.foregroundHwnd =
        typeof delta.foregroundHwnd === 'string' ? delta.foregroundHwnd : null
    }
    if (Array.isArray(delta.windowsSnapshot)) {
      this.windowsSnapshot = (delta.windowsSnapshot as OsWindowInfo[]).map((w) => ({
        ...w,
        bounds: { ...w.bounds },
      }))
    }
    if (Array.isArray(delta.topmostBandSnapshot)) {
      this.topmostBandSnapshot = [...delta.topmostBandSnapshot]
    }
    if (delta.taskbarState && typeof delta.taskbarState === 'object') {
      const tb = delta.taskbarState as NativeTaskbarMirrorState
      this.taskbarSnapshot = tb
      this.taskbarVisibilityDetail = tb.visibility ?? this.taskbarVisibilityDetail
    }
    if (delta.displayId && typeof delta.displayId === 'string' && 'fullscreen' in delta) {
      this.fullscreenByDisplay.set(delta.displayId, Boolean(delta.fullscreen))
    }
    this.applyExtendedFields(delta)
    return true
  }

  clear(): void {
    this.snapshotEpoch = 0
    this.hasShellTakeoverLock = false
    this.taskbarSnapshot = null
    this.taskbarVisibilityDetail = null
    this.windowsSnapshot = []
    this.foregroundHwnd = null
    this.workAreasByMonitor.clear()
    this.fullscreenByDisplay.clear()
    this.topmostBandSnapshot = []
    this.monitors = []
    this.virtualScreenBoundsPx = null
    this.systemWorkAreaPx = null
    this.focusedWindowFrame = null
    this.focusedExternalTarget = null
    this.desktopAttachStatus = null
    this.trayIcons = []
    this.trayBadges = []
    this.trayProgress = []
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

interface FiredEntry {
  method: string
  params: unknown
  layoutEpoch?: number
}

interface BlobAssembly {
  reqId: number
  blobId: string
  totalBytes: number
  mime: string
  chunks: Map<number, Buffer>
  receivedBytes: number
}

export interface RestartDecision {
  shouldRestart: boolean
  reason?: 'flash-crash' | 'max-crashes' | 'shutting-down'
  crashCount: number
  uptimeMs: number
}

/**
 * Single Restart Owner policy shared by NamedPipeTransport and unit tests:
 * - Crash within `< 60s` (flash crash) disables auto-restart immediately.
 * - `>= 3` crashes within 1 hour trips the circuit breaker.
 */
export class RestartCircuitBreaker {
  private crashTimestamps: number[] = []
  private broken = false
  private lastStartTs = 0

  constructor(private readonly nowFn: () => number = () => Date.now()) {}

  recordStart(): void {
    this.lastStartTs = this.nowFn()
  }

  isBroken(): boolean {
    return this.broken
  }

  recordUnexpectedExit(shuttingDown = false): RestartDecision {
    const now = this.nowFn()
    const uptimeMs = this.lastStartTs > 0 ? Math.max(0, now - this.lastStartTs) : 0
    if (shuttingDown) {
      return {
        shouldRestart: false,
        reason: 'shutting-down',
        crashCount: this.crashTimestamps.length,
        uptimeMs,
      }
    }
    this.crashTimestamps = this.crashTimestamps.filter((ts) => now - ts < NATIVE_CRASH_WINDOW_MS)
    this.crashTimestamps.push(now)
    const crashCount = this.crashTimestamps.length

    if (uptimeMs < NATIVE_FLASH_CRASH_MS) {
      this.broken = true
      return { shouldRestart: false, reason: 'flash-crash', crashCount, uptimeMs }
    }
    if (crashCount >= NATIVE_MAX_CRASHES_IN_WINDOW) {
      this.broken = true
      return { shouldRestart: false, reason: 'max-crashes', crashCount, uptimeMs }
    }
    return { shouldRestart: true, crashCount, uptimeMs }
  }
}

export function computePipeHostId(userdataDir: string): string {
  const norm = userdataDir.trim().toLowerCase().replace(/\//g, '\\')
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 12)
}

export interface NamedPipeTransportOptions {
  binaryPath: string
  userdataDir: string
  electronPid?: number
  disableShellTakeover?: boolean
  disableHooks?: boolean
  connectTimeoutMs?: number
  autoRestart?: boolean
  quietStderr?: boolean
  onLifecycleLog?: (level: 'INFO' | 'WARN' | 'ERROR', message: string) => void
  nowFn?: () => number
  onCredentialGenerated?: (creds: { pipeName: string; token: string }) => void
}

export class NamedPipeTransport implements NativeCoreTransport {
  readonly backend = 'rust-pipe' as const
  private readonly opts: NamedPipeTransportOptions
  private readonly breaker: RestartCircuitBreaker
  private readonly eventHandlers = new Set<(event: string, payload: unknown) => void>()
  private readonly blobHandlers = new Set<
    (
      meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
      data: Buffer
    ) => void
  >()
  private readonly pending = new Map<number, PendingRequest>()
  private readonly blobAssemblies = new Map<string, BlobAssembly>()
  private readonly outHigh: NativeFrame[] = []
  private readonly outNormal: NativeFrame[] = []
  private readonly outLow: NativeFrame[] = []
  private readonly fireQueue: FiredEntry[] = []
  private readonly latestFireEpoch = new Map<string, number>()

  private proc: ChildProcessByStdio<Writable, null, Readable> | null = null
  private stderrLines: string[] = []
  private stderrBuf = ''
  private socket: net.Socket | null = null
  private decoder = new NativeFrameDecoder()
  private connected = false
  private shuttingDown = false
  private restarting = false
  private flushingOut = false
  private flushingFire = false
  private nextReqId = 1
  private pingTimer: NodeJS.Timeout | null = null
  private pingSuspended = false
  private missedPongs = 0
  private connectPromise: Promise<void> | null = null

  lastCredentials: { pipeName: string; token: string } | null = null
  daemonPid: number | null = null
  hasShellLock = false

  constructor(opts: NamedPipeTransportOptions) {
    this.opts = opts
    this.breaker = new RestartCircuitBreaker(opts.nowFn)
  }

  isConnected(): boolean {
    return this.connected && Boolean(this.socket && !this.socket.destroyed)
  }

  private generateCredentials(): { pipeName: string; token: string } {
    const hostId = computePipeHostId(this.opts.userdataDir)
    const nonce = crypto.randomBytes(16).toString('hex')
    const token = crypto.randomBytes(32).toString('hex')
    const creds = {
      pipeName: `${NATIVE_PIPE_PREFIX}${hostId}-${nonce}`,
      token,
    }
    this.lastCredentials = creds
    this.opts.onCredentialGenerated?.(creds)
    return creds
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return
    if (this.connectPromise) return this.connectPromise
    this.shuttingDown = false
    this.connectPromise = this.doConnect().finally(() => {
      this.connectPromise = null
    })
    return this.connectPromise
  }

  private getStderrTail(): string {
    return this.stderrLines.length > 0 ? ` | stderr: ${this.stderrLines.slice(-8).join(' / ')}` : ''
  }

  private async abortFailedConnect(): Promise<void> {
    this.stopPingLoop()
    this.connected = false
    const sock = this.socket
    const child = this.proc
    this.socket = null
    this.proc = null
    this.blobAssemblies.clear()
    this.rejectAllPending('sa-native-core hello handshake rejected')
    if (sock && !sock.destroyed) {
      sock.destroy()
    }
    if (child && child.exitCode === null) {
      try {
        child.kill()
      } catch {
        // ignore
      }
    }
  }

  private async doConnect(): Promise<void> {
    const creds = this.generateCredentials()
    const electronPid = this.opts.electronPid ?? process.pid
    const bootstrap: NativeBootstrapConfig = {
      protocolVersion: NATIVE_PROTOCOL_VERSION,
      pipeName: creds.pipeName,
      token: creds.token,
      electronPid,
      userdataDir: this.opts.userdataDir,
      ...(this.opts.disableShellTakeover ? { disableShellTakeover: true } : {}),
      ...(this.opts.disableHooks ? { disableHooks: true } : {}),
    }

    this.breaker.recordStart()
    this.stderrLines = []
    this.stderrBuf = ''
    const child = spawn(this.opts.binaryPath, ['--serve'], {
      cwd: os.tmpdir(),
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    })
    this.proc = child
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrBuf += chunk
      let nl = this.stderrBuf.indexOf('\n')
      while (nl >= 0) {
        const line = this.stderrBuf.slice(0, nl).trim()
        this.stderrBuf = this.stderrBuf.slice(nl + 1)
        if (line) {
          this.stderrLines.push(line)
          if (this.stderrLines.length > 32) {
            this.stderrLines.shift()
          }
          if (!this.opts.quietStderr) {
            console.warn(`[sa-native-core] ${line}`)
          }
          this.opts.onLifecycleLog?.('WARN', `[sa-native-core] ${line}`)
          this.emitEvent('transport:stderr', { line })
        }
        nl = this.stderrBuf.indexOf('\n')
      }
    })
    child.stdin.write(`${JSON.stringify(bootstrap)}\n`)
    child.stdin.end()

    child.once('exit', () => {
      if (this.proc !== child) return
      this.handleUnexpectedDisconnect('daemon-exit')
    })
    child.once('error', () => {
      if (this.proc !== child) return
      this.handleUnexpectedDisconnect('daemon-spawn-error')
    })

    const deadline = Date.now() + (this.opts.connectTimeoutMs ?? 5000)
    let socket: net.Socket | null = null
    let lastErr: unknown = null
    while (Date.now() < deadline && !this.shuttingDown) {
      if (this.proc !== child) {
        throw new Error('sa-native-core exited before pipe connection completed')
      }
      try {
        socket = await new Promise<net.Socket>((resolve, reject) => {
          const s = net.connect(creds.pipeName)
          const onErr = (err: Error) => {
            s.destroy()
            reject(err)
          }
          s.once('error', onErr)
          s.once('connect', () => {
            s.removeListener('error', onErr)
            resolve(s)
          })
        })
        break
      } catch (err) {
        lastErr = err
        await new Promise((r) => setTimeout(r, 40))
      }
    }

    if (!socket) {
      try {
        child.kill()
      } catch {
        // ignore
      }
      throw new Error(
        `Failed to connect to sa-native-core pipe: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}${this.getStderrTail()}`
      )
    }

    this.socket = socket
    this.decoder = new NativeFrameDecoder()
    this.missedPongs = 0
    socket.on('data', (chunk: Buffer) => this.handleSocketData(chunk))
    socket.on('close', () => {
      if (this.socket === socket) {
        this.handleUnexpectedDisconnect('pipe-closed')
      }
    })
    socket.on('error', () => {
      // handled by close
    })

    this.connected = true
    const helloRes = await this.request<NativeHelloResponse>(
      'hello',
      {
        protocolVersion: NATIVE_PROTOCOL_VERSION,
        token: creds.token,
        pid: electronPid,
      },
      { timeoutMs: 3000, priority: 'high' }
    )
    if (!helloRes?.ok) {
      await this.abortFailedConnect()
      throw new Error(
        `${helloRes?.error || 'sa-native-core hello handshake rejected'}${this.getStderrTail()}`
      )
    }
    this.daemonPid = helloRes.daemonPid
    this.hasShellLock = Boolean(helloRes.hasShellLock)
    this.startPingLoop()
  }

  resetPingState(): void {
    this.missedPongs = 0
  }

  setPingSuspended(suspended: boolean): void {
    this.pingSuspended = Boolean(suspended)
    if (!this.pingSuspended) {
      this.missedPongs = 0
    }
  }

  private startPingLoop(): void {
    this.stopPingLoop()
    this.pingTimer = setInterval(() => {
      if (!this.isConnected() || this.pingSuspended) return
      if (this.missedPongs >= NATIVE_MAX_MISSED_PONGS) {
        this.socket?.destroy()
        return
      }
      this.missedPongs += 1
      const ts = Buffer.allocUnsafe(8)
      ts.writeBigUInt64LE(BigInt(Date.now()), 0)
      this.enqueueFrame({
        frameType: NativeFrameType.Ping,
        priority: NativeFramePriority.High,
        reqId: 0,
        payload: ts,
      })
    }, NATIVE_PING_INTERVAL_MS)
    this.pingTimer.unref?.()
  }

  private stopPingLoop(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
  }

  private enqueueFrame(frame: NativeFrame): void {
    if (frame.priority === NativeFramePriority.High) {
      this.outHigh.push(frame)
    } else if (frame.priority === NativeFramePriority.Normal) {
      this.outNormal.push(frame)
    } else {
      this.outLow.push(frame)
    }
    this.drainOutbound()
  }

  private drainOutbound(): void {
    if (this.flushingOut) return
    this.flushingOut = true
    try {
      while (this.socket && !this.socket.destroyed) {
        const next = this.outHigh.shift() ?? this.outNormal.shift() ?? this.outLow.shift()
        if (!next) break
        const bytes = encodeNativeFrame(next)
        this.socket.write(bytes)
      }
    } finally {
      this.flushingOut = false
    }
  }

  private handleSocketData(chunk: Buffer): void {
    try {
      this.decoder.push(chunk)
      let frame: NativeFrame | null
      while ((frame = this.decoder.nextFrame()) !== null) {
        this.handleFrame(frame)
      }
    } catch (err) {
      this.emitEvent('transport:error', {
        message: err instanceof Error ? err.message : String(err),
      })
      this.socket?.destroy()
    }
  }

  private handleFrame(frame: NativeFrame): void {
    if (frame.frameType === NativeFrameType.Pong) {
      this.missedPongs = 0
      return
    }
    if (frame.frameType === NativeFrameType.Ping) {
      this.enqueueFrame({
        frameType: NativeFrameType.Pong,
        priority: NativeFramePriority.High,
        reqId: 0,
        payload: frame.payload,
      })
      return
    }
    if (frame.frameType === NativeFrameType.ResOk) {
      const pending = this.pending.get(frame.reqId)
      if (!pending) return
      this.pending.delete(frame.reqId)
      clearTimeout(pending.timer)
      try {
        pending.resolve(JSON.parse(frame.payload.toString('utf8')))
      } catch (err) {
        pending.reject(err instanceof Error ? err : new Error(String(err)))
      }
      return
    }
    if (frame.frameType === NativeFrameType.ResErr) {
      const pending = this.pending.get(frame.reqId)
      if (!pending) return
      this.pending.delete(frame.reqId)
      clearTimeout(pending.timer)
      try {
        const errPayload = JSON.parse(frame.payload.toString('utf8')) as NativeRpcErrorPayload
        pending.reject(new Error(`${errPayload.code}: ${errPayload.message}`))
      } catch {
        pending.reject(new Error('sa-native-core RPC error'))
      }
      return
    }
    if (frame.frameType === NativeFrameType.Event) {
      try {
        const env = JSON.parse(frame.payload.toString('utf8')) as {
          event: string
          payload: unknown
        }
        this.emitEvent(env.event, env.payload)
      } catch {
        // ignore malformed event
      }
      return
    }
    if (frame.frameType === NativeFrameType.BinaryChunk) {
      try {
        const { meta, data } = decodeBinaryChunkPayload(frame.payload)
        let asm = this.blobAssemblies.get(meta.blobId)
        if (!asm) {
          if (this.blobAssemblies.size >= NATIVE_MAX_INFLIGHT_BLOBS) {
            const oldest = this.blobAssemblies.keys().next().value
            if (oldest !== undefined) this.blobAssemblies.delete(oldest)
          }
          asm = {
            reqId: meta.reqId,
            blobId: meta.blobId,
            totalBytes: meta.totalBytes,
            mime: meta.mime,
            chunks: new Map(),
            receivedBytes: 0,
          }
          this.blobAssemblies.set(meta.blobId, asm)
        }
        const prevChunk = asm.chunks.get(meta.seq)
        if (prevChunk) {
          asm.receivedBytes -= prevChunk.length
        }
        const copy = Buffer.from(data)
        asm.chunks.set(meta.seq, copy)
        asm.receivedBytes += copy.length
        if (meta.isFinal || (asm.totalBytes > 0 && asm.receivedBytes >= asm.totalBytes)) {
          this.blobAssemblies.delete(meta.blobId)
          const ordered = [...asm.chunks.entries()]
            .sort((a, b) => a[0] - b[0])
            .map((entry) => entry[1])
          const combined = Buffer.concat(ordered)
          for (const handler of this.blobHandlers) {
            handler(
              {
                reqId: asm.reqId,
                blobId: asm.blobId,
                totalBytes: asm.totalBytes,
                mime: asm.mime,
              },
              combined
            )
          }
        }
      } catch {
        // ignore malformed blob chunk
      }
    }
  }

  private emitEvent(event: string, payload: unknown): void {
    for (const handler of this.eventHandlers) {
      try {
        handler(event, payload)
      } catch {
        // keep dispatch loop healthy
      }
    }
  }

  private rejectAllPending(reason: string): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
      this.pending.delete(id)
    }
  }

  private handleUnexpectedDisconnect(reason: string): void {
    this.stopPingLoop()
    this.connected = false
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy()
    }
    this.socket = null
    this.proc = null
    this.blobAssemblies.clear()
    this.rejectAllPending(`sa-native-core disconnected (${reason})`)
    this.opts.onLifecycleLog?.('WARN', `Rust native core disconnected (reason=${reason})`)
    this.emitEvent('transport:disconnected', { reason })

    if (this.shuttingDown || this.restarting || this.opts.autoRestart === false) {
      return
    }
    const decision = this.breaker.recordUnexpectedExit(this.shuttingDown)
    if (!decision.shouldRestart) {
      this.opts.onLifecycleLog?.(
        'ERROR',
        `Rust native core circuit breaker tripped (reason=${decision.reason}, uptimeMs=${decision.uptimeMs}, crashCount=${decision.crashCount})`
      )
      this.emitEvent('transport:circuit-broken', decision)
      return
    }
    this.restarting = true
    void this.doConnect()
      .then(() => {
        this.restarting = false
        this.opts.onLifecycleLog?.(
          'INFO',
          `Rust native core reconnected (daemonPid=${this.daemonPid}, crashCount=${decision.crashCount})`
        )
        this.emitEvent('transport:reconnected', { crashCount: decision.crashCount })
      })
      .catch((err) => {
        this.restarting = false
        this.opts.onLifecycleLog?.(
          'ERROR',
          `Rust native core restart failed: ${err instanceof Error ? err.message : String(err)}`
        )
        this.emitEvent('transport:circuit-broken', {
          reason: 'restart-failed',
          error: err instanceof Error ? err.message : String(err),
        })
      })
  }

  request<TRes = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; priority?: 'high' | 'normal' }
  ): Promise<TRes> {
    if (!this.isConnected()) {
      return Promise.reject(new Error(`Native core transport not connected (${method})`))
    }
    const reqId = this.nextReqId++
    const timeoutMs = opts?.timeoutMs ?? 5000
    const priority =
      opts?.priority === 'high' ? NativeFramePriority.High : NativeFramePriority.Normal
    const payload = Buffer.from(
      JSON.stringify({ method, params: params ?? {} }),
      'utf8'
    )
    return new Promise<TRes>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        reject(new Error(`sa-native-core request timeout (${method}, ${timeoutMs}ms)`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(reqId, {
        resolve: (v) => resolve(v as TRes),
        reject,
        timer,
      })
      this.enqueueFrame({
        frameType: NativeFrameType.Req,
        priority,
        reqId,
        payload,
      })
    })
  }

  fire(method: string, params?: unknown, opts?: { layoutEpoch?: number }): void {
    if (opts?.layoutEpoch !== undefined) {
      const prev = this.latestFireEpoch.get(method)
      if (prev !== undefined && opts.layoutEpoch < prev) {
        return
      }
      this.latestFireEpoch.set(method, opts.layoutEpoch)
    }
    this.fireQueue.push({
      method,
      params: params ?? {},
      layoutEpoch: opts?.layoutEpoch,
    })
    if (!this.flushingFire) {
      this.flushingFire = true
      queueMicrotask(() => {
        this.flushingFire = false
        this.flushFireQueue()
      })
    }
  }

  private flushFireQueue(): void {
    const batch = this.fireQueue.splice(0)
    for (const item of batch) {
      if (item.layoutEpoch !== undefined) {
        const latest = this.latestFireEpoch.get(item.method)
        if (latest !== undefined && item.layoutEpoch < latest) {
          continue
        }
      }
      if (!this.isConnected()) continue
      const payload = Buffer.from(
        JSON.stringify({
          method: item.method,
          params: item.params,
          ...(item.layoutEpoch !== undefined ? { layoutEpoch: item.layoutEpoch } : {}),
        }),
        'utf8'
      )
      this.enqueueFrame({
        frameType: NativeFrameType.Req,
        priority: NativeFramePriority.Normal,
        reqId: 0,
        payload,
      })
    }
  }

  onEvent(handler: (event: string, payload: unknown) => void): () => void {
    this.eventHandlers.add(handler)
    return () => {
      this.eventHandlers.delete(handler)
    }
  }

  onBinaryBlob(
    handler: (
      meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
      data: Buffer
    ) => void
  ): () => void {
    this.blobHandlers.add(handler)
    return () => {
      this.blobHandlers.delete(handler)
    }
  }

  /**
   * Used during `shell.rebootHost`: drops Cordis-level event subscribers while keeping
   * `sa-native-core.exe` and its Named Pipe alive with zero flicker.
   */
  async detach(): Promise<void> {
    this.eventHandlers.clear()
    this.blobHandlers.clear()
  }

  async shutdown(timeoutMs = NATIVE_SHUTDOWN_TIMEOUT_MS): Promise<void> {
    this.shuttingDown = true
    this.stopPingLoop()
    const child = this.proc
    const sock = this.socket
    if (this.isConnected()) {
      await Promise.race([
        this.request('lifecycle.shutdown', {}, { timeoutMs, priority: 'high' }).catch(
          () => undefined
        ),
        new Promise((r) => setTimeout(r, timeoutMs)),
      ])
    }
    this.connected = false
    this.blobAssemblies.clear()
    this.rejectAllPending('sa-native-core shutdown')
    if (sock && !sock.destroyed) {
      sock.end()
      sock.destroy()
    }
    this.socket = null
    this.proc = null
    if (child && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill()
          } catch {
            // ignore
          }
          resolve()
        }, Math.min(timeoutMs, 500))
        timer.unref?.()
        child.once('exit', () => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
}

export class MockNativeTransport implements NativeCoreTransport {
  readonly backend = 'mock' as const
  private connected = false
  private readonly eventHandlers = new Set<(event: string, payload: unknown) => void>()
  private readonly blobHandlers = new Set<
    (
      meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
      data: Buffer
    ) => void
  >()
  private readonly latestFireEpoch = new Map<string, number>()

  readonly requests: Array<{ method: string; params: unknown; priority?: 'high' | 'normal' }> = []
  readonly fired: Array<{ method: string; params: unknown; layoutEpoch?: number }> = []
  detachCount = 0
  shutdownCount = 0
  mockHandler: ((method: string, params: unknown) => unknown | Promise<unknown>) | null = null

  async connect(): Promise<void> {
    this.connected = true
  }

  isConnected(): boolean {
    return this.connected
  }

  async request<TRes = unknown>(
    method: string,
    params?: unknown,
    opts?: { timeoutMs?: number; priority?: 'high' | 'normal' }
  ): Promise<TRes> {
    this.requests.push({ method, params, priority: opts?.priority })
    if (this.mockHandler) {
      return (await this.mockHandler(method, params)) as TRes
    }
    if (method === 'session.sync') {
      return {
        snapshotEpoch: 1,
        hasShellTakeoverLock: true,
        taskbarState: {
          mode: 'native',
          taskbarHidden: false,
          autoHideActive: false,
          autoHideChangedByUs: false,
          prevAutoHideState: 0,
          visibility: {
            hwndVisible: true,
            alpha: null,
            clickThrough: false,
            effectivelyVisible: true,
          },
          message: 'mock ready',
        },
        registeredAppBars: [],
        trayIcons: [],
        trayBadges: [],
        trayProgress: [],
        windowsSnapshot: [],
        foregroundHwnd: null,
        topmostBandSnapshot: [],
        workAreas: [],
        hookConfig: {
          altTabEnabled: false,
          winDEnabled: false,
          winEEnabled: false,
          winSEnabled: false,
          winWEnabled: false,
          winQEnabled: false,
          winTapEnabled: false,
          tilingWinEnabled: false,
          winArrowEnabled: false,
        },
        heldOverlayArms: null,
      } satisfies SessionSyncSnapshot as TRes
    }
    return { ok: true } as TRes
  }

  fire(method: string, params?: unknown, opts?: { layoutEpoch?: number }): void {
    if (opts?.layoutEpoch !== undefined) {
      const prev = this.latestFireEpoch.get(method)
      if (prev !== undefined && opts.layoutEpoch < prev) {
        return
      }
      this.latestFireEpoch.set(method, opts.layoutEpoch)
    }
    this.fired.push({ method, params, layoutEpoch: opts?.layoutEpoch })
  }

  onEvent(handler: (event: string, payload: unknown) => void): () => void {
    this.eventHandlers.add(handler)
    return () => {
      this.eventHandlers.delete(handler)
    }
  }

  onBinaryBlob(
    handler: (
      meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
      data: Buffer
    ) => void
  ): () => void {
    this.blobHandlers.add(handler)
    return () => {
      this.blobHandlers.delete(handler)
    }
  }

  emitMockEvent(event: string, payload: unknown): void {
    for (const h of this.eventHandlers) {
      h(event, payload)
    }
  }

  emitMockBlob(
    meta: { reqId: number; blobId: string; totalBytes: number; mime: string },
    data: Buffer
  ): void {
    for (const h of this.blobHandlers) {
      h(meta, data)
    }
  }

  async detach(): Promise<void> {
    this.detachCount += 1
    this.eventHandlers.clear()
    this.blobHandlers.clear()
  }

  async shutdown(): Promise<void> {
    this.shutdownCount += 1
    this.connected = false
    this.eventHandlers.clear()
    this.blobHandlers.clear()
  }
}

export class FallbackNativeTransport implements NativeCoreTransport {
  readonly backend = 'fallback' as const
  async connect(): Promise<void> {}
  isConnected(): boolean {
    return false
  }
  async request<TRes = unknown>(method: string): Promise<TRes> {
    throw new Error(`Fallback transport does not support native RPC: ${method}`)
  }
  fire(): void {}
  onEvent(): () => void {
    return () => {}
  }
  onBinaryBlob(): () => void {
    return () => {}
  }
  async detach(): Promise<void> {}
  async shutdown(): Promise<void> {}
}
