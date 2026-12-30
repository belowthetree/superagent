export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000
export const DEFAULT_FOREGROUND_PROBE_WINDOW_MS = 5_000
export const DEFAULT_FOREGROUND_PROBE_ATTEMPTS = 2

export interface HeartbeatMonitorOptions {
  intervalMs?: number
  timeoutMs?: number
  foregroundWindowMs?: number
  foregroundAttempts?: number
  sendPing: (ts: number) => Promise<void>
  onRtt?: (rttMs: number) => void
  onDead: (reason: string) => void
}

interface PendingPong {
  ts: number
  timer: ReturnType<typeof setTimeout>
  resolve: (rttMs: number) => void
  reject: (err: Error) => void
}

export class HeartbeatMonitor {
  private intervalTimer: ReturnType<typeof setInterval> | null = null
  private pending: PendingPong[] = []
  private stopped = true
  private probeInFlight: Promise<boolean> | null = null
  private rttMs: number | null = null

  private readonly intervalMs: number
  private readonly timeoutMs: number
  private readonly foregroundWindowMs: number
  private readonly foregroundAttempts: number

  constructor(private readonly options: HeartbeatMonitorOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS
    this.foregroundWindowMs = options.foregroundWindowMs ?? DEFAULT_FOREGROUND_PROBE_WINDOW_MS
    this.foregroundAttempts = options.foregroundAttempts ?? DEFAULT_FOREGROUND_PROBE_ATTEMPTS
  }

  get lastRttMs(): number | null {
    return this.rttMs
  }

  start(): void {
    this.stop()
    this.stopped = false
    if (this.intervalMs <= 0) return
    this.intervalTimer = setInterval(() => {
      if (this.stopped) return
      void this.probeOnce(this.timeoutMs).catch((err) => {
        if (!this.stopped) {
          this.stop()
          this.options.onDead(err instanceof Error ? err.message : 'Heartbeat timeout')
        }
      })
    }, this.intervalMs)
    if (typeof this.intervalTimer.unref === 'function') this.intervalTimer.unref()
  }

  stop(): void {
    this.stopped = true
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
    const list = this.pending.splice(0)
    for (const p of list) {
      clearTimeout(p.timer)
      p.reject(new Error('Heartbeat stopped'))
    }
  }

  handlePong(ts: number): void {
    const idx = this.pending.findIndex((p) => p.ts === ts)
    if (idx >= 0) {
      const [entry] = this.pending.splice(idx, 1)
      clearTimeout(entry.timer)
      const rtt = Math.max(0, Date.now() - entry.ts)
      this.rttMs = rtt
      this.options.onRtt?.(rtt)
      entry.resolve(rtt)
      return
    }
    // Resolve oldest pending pong if server echoed a shifted timestamp.
    if (this.pending.length > 0) {
      const entry = this.pending.shift()!
      clearTimeout(entry.timer)
      const rtt = Math.max(0, Date.now() - entry.ts)
      this.rttMs = rtt
      this.options.onRtt?.(rtt)
      entry.resolve(rtt)
    }
  }

  /**
   * Executes 2 consecutive 5s liveness probe windows when returning to foreground.
   * If EITHER probe times out, immediately triggers `onDead` for zero-backoff reconnect.
   */
  runForegroundProbe(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false)
    if (this.probeInFlight) return this.probeInFlight

    const task = (async () => {
      for (let attempt = 1; attempt <= this.foregroundAttempts; attempt += 1) {
        if (this.stopped) return false
        try {
          await this.probeOnce(this.foregroundWindowMs)
        } catch {
          if (!this.stopped) {
            this.stop()
            this.options.onDead(`Foreground probe ${attempt}/${this.foregroundAttempts} timed out`)
          }
          return false
        }
      }
      return true
    })().finally(() => {
      if (this.probeInFlight === task) {
        this.probeInFlight = null
      }
    })

    this.probeInFlight = task
    return task
  }

  private probeOnce(timeoutMs: number): Promise<number> {
    if (this.stopped) return Promise.reject(new Error('Heartbeat stopped'))
    const ts = Date.now()
    return new Promise<number>((resolve, reject) => {
      const entry: PendingPong = {
        ts,
        timer: setTimeout(() => {
          const idx = this.pending.indexOf(entry)
          if (idx >= 0) this.pending.splice(idx, 1)
          reject(new Error(`Ping timeout after ${timeoutMs}ms`))
        }, timeoutMs),
        resolve,
        reject,
      }
      if (typeof entry.timer.unref === 'function') entry.timer.unref()
      this.pending.push(entry)

      void this.options.sendPing(ts).catch((err) => {
        clearTimeout(entry.timer)
        const idx = this.pending.indexOf(entry)
        if (idx >= 0) this.pending.splice(idx, 1)
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }
}
