import {
  VOICE_MAX_DURATION_SECONDS,
  VOICE_SAMPLE_RATE,
  encodeWavePcm16,
  validateWavePcm16,
} from '@superagent/shared'
import workletUrl from './pcm-capture.worklet?worker&url'

export const VOICE_WORKLET_PROCESSOR_NAME = 'superagent-pcm-capture'
export const VOICE_DEFAULT_MIN_SPEECH_ONSET_MS = 180
export const VOICE_DEFAULT_NO_SPEECH_TIMEOUT_MS = 10_000

export type VadDecision = 'continue' | 'stop-silence' | 'cancel-no-speech' | 'stop-max-duration'

export interface VadOptions {
  enabled: boolean
  speechThresholdRms: number
  silenceMs: number
  minSpeechOnsetMs?: number
  noSpeechTimeoutMs?: number
  maxDurationMs?: number
}

/**
 * 纯逻辑语音活动检测状态机（带起音保护，零 DOM 依赖便于单测）。
 * - 连续语音 `< minSpeechOnsetMs`（默认 180ms）不进入已开口态，防止键盘/短噪声误切停录；
 * - 未开口前连续 `noSpeechTimeoutMs`（默认 10s）无声返回 `'cancel-no-speech'`；
 * - 开口后持续静音达 `silenceMs` 返回 `'stop-silence'`；
 * - 达 `maxDurationMs` 硬截断返回 `'stop-max-duration'`。
 */
export class VoiceActivityDetector {
  private readonly enabled: boolean
  private readonly speechThresholdRms: number
  private readonly silenceMs: number
  private readonly minSpeechOnsetMs: number
  private readonly noSpeechTimeoutMs: number
  private readonly maxDurationMs: number

  private startedAtMs: number | null = null
  private speechStartMs: number | null = null
  private lastSpeechMs: number | null = null
  private hasSpoken = false

  constructor(options: VadOptions) {
    this.enabled = options.enabled
    this.speechThresholdRms = options.speechThresholdRms
    this.silenceMs = options.silenceMs
    this.minSpeechOnsetMs = options.minSpeechOnsetMs ?? VOICE_DEFAULT_MIN_SPEECH_ONSET_MS
    this.noSpeechTimeoutMs = options.noSpeechTimeoutMs ?? VOICE_DEFAULT_NO_SPEECH_TIMEOUT_MS
    this.maxDurationMs = options.maxDurationMs ?? VOICE_MAX_DURATION_SECONDS * 1000
  }

  get spoken(): boolean {
    return this.hasSpoken
  }

  pushFrame(rms: number, nowMs: number): VadDecision {
    if (this.startedAtMs === null) {
      this.startedAtMs = nowMs
    }
    if (nowMs - this.startedAtMs >= this.maxDurationMs) {
      return 'stop-max-duration'
    }
    if (!this.enabled) {
      return 'continue'
    }

    const level = Number.isFinite(rms) ? Math.max(0, rms) : 0
    if (level >= this.speechThresholdRms) {
      if (this.speechStartMs === null) {
        this.speechStartMs = nowMs
      }
      this.lastSpeechMs = nowMs
      if (!this.hasSpoken && nowMs - this.speechStartMs >= this.minSpeechOnsetMs) {
        this.hasSpoken = true
      }
      return 'continue'
    }

    if (!this.hasSpoken) {
      this.speechStartMs = null
      if (nowMs - this.startedAtMs >= this.noSpeechTimeoutMs) {
        return 'cancel-no-speech'
      }
      return 'continue'
    }

    if (this.lastSpeechMs !== null && nowMs - this.lastSpeechMs >= this.silenceMs) {
      return 'stop-silence'
    }
    return 'continue'
  }
}

export function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined' && typeof Buffer.from === 'function') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

export function concatInt16Chunks(chunks: readonly Int16Array[], maxSamples?: number): Int16Array {
  let total = 0
  for (const c of chunks) total += c.length
  const capped = maxSamples !== undefined ? Math.min(total, maxSamples) : total
  const out = new Int16Array(capped)
  let offset = 0
  for (const c of chunks) {
    if (offset >= capped) break
    const take = Math.min(c.length, capped - offset)
    out.set(c.subarray(0, take), offset)
    offset += take
  }
  return out
}

export interface AudioCaptureStopResult {
  audioBase64: string
  durationSeconds: number
  byteLength: number
  pipeline: 'worklet' | 'mediarecorder'
}

export interface AudioCaptureSession {
  readonly pipeline: 'worklet' | 'mediarecorder'
  stop(): Promise<AudioCaptureStopResult>
  dispose(): Promise<void>
}

export interface AudioCaptureOptions {
  preferredDeviceId?: string
  maxDurationSeconds: number
  vad: VadOptions
  signal?: AbortSignal
  preferWorklet?: boolean
  onLevel?: (rms: number) => void
  onAutoAction?: (reason: Exclude<VadDecision, 'continue'>) => void
  onDeviceFallback?: () => void
  onDeviceLost?: () => void
}

function isDeviceConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const name = (err as { name?: unknown }).name
  return name === 'OverconstrainedError' || name === 'NotFoundError'
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return
  for (const track of stream.getTracks()) {
    try {
      track.stop()
    } catch {
      // 忽略已停止轨道异常
    }
  }
}

async function resampleBlobToPcm16(blob: Blob, maxSamples: number): Promise<Int16Array> {
  const arrayBuffer = await blob.arrayBuffer()
  const decodeCtx = new AudioContext()
  let decoded: AudioBuffer
  try {
    decoded = await decodeCtx.decodeAudioData(arrayBuffer.slice(0))
  } finally {
    await decodeCtx.close().catch(() => undefined)
  }

  const targetLength = Math.max(1, Math.min(maxSamples, Math.ceil(decoded.duration * VOICE_SAMPLE_RATE)))
  const offline = new OfflineAudioContext(1, targetLength, VOICE_SAMPLE_RATE)
  const src = offline.createBufferSource()
  src.buffer = decoded
  src.connect(offline.destination)
  src.start(0)
  const rendered = await offline.startRendering()
  const ch = rendered.getChannelData(0)
  const pcm = new Int16Array(ch.length)
  for (let i = 0; i < ch.length; i += 1) {
    const s = Math.max(-1, Math.min(1, ch[i]))
    pcm[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff)
  }
  return pcm
}

export async function createAudioCaptureSession(
  options: AudioCaptureOptions
): Promise<AudioCaptureSession> {
  if (!navigator?.mediaDevices?.getUserMedia) {
    throw new Error('Microphone API is unavailable in this environment')
  }

  const acquireStream = async (deviceId?: string): Promise<MediaStream> =>
    navigator.mediaDevices.getUserMedia({
      audio: deviceId
        ? {
            deviceId: { exact: deviceId },
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          }
        : {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
    })

  let stream: MediaStream
  try {
    stream = await acquireStream(options.preferredDeviceId)
  } catch (err) {
    if (options.preferredDeviceId && isDeviceConstraintError(err)) {
      options.onDeviceFallback?.()
      stream = await acquireStream(undefined)
    } else {
      throw err
    }
  }

  if (options.signal?.aborted) {
    stopMediaStream(stream)
    const abortErr = new Error('Capture aborted before audio context start')
    abortErr.name = 'AbortError'
    throw abortErr
  }

  const maxDurationMs = Math.max(1_000, options.maxDurationSeconds * 1000)
  const maxSamples = Math.ceil(options.maxDurationSeconds * VOICE_SAMPLE_RATE)
  const vad = new VoiceActivityDetector({
    ...options.vad,
    maxDurationMs,
  })

  let audioCtx: AudioContext | null = null
  let sourceNode: MediaStreamAudioSourceNode | null = null
  let workletNode: AudioWorkletNode | null = null
  let silentGain: GainNode | null = null
  let analyser: AnalyserNode | null = null
  let mediaRecorder: MediaRecorder | null = null
  let levelTimer: number | null = null
  let maxTimer: number | null = null
  let autoTriggered = false
  let stopped = false
  let disposalPromise: Promise<void> | null = null
  let pipeline: 'worklet' | 'mediarecorder' = 'worklet'

  const pcmChunks: Int16Array[] = []
  const recorderChunks: Blob[] = []
  let collectedSamples = 0

  const handleAuto = (reason: Exclude<VadDecision, 'continue'>): void => {
    if (autoTriggered || stopped) return
    autoTriggered = true
    options.onAutoAction?.(reason)
  }

  const handleTrackEnded = (): void => {
    if (stopped) return
    void dispose()
    options.onDeviceLost?.()
  }

  const activeTracks = stream.getAudioTracks()
  const activeTrackIds = new Set(activeTracks.map((t) => t.id))
  for (const track of activeTracks) {
    track.addEventListener('ended', handleTrackEnded)
  }

  const handleDeviceChange = (): void => {
    if (stopped || !navigator.mediaDevices.enumerateDevices) return
    void navigator.mediaDevices
      .enumerateDevices()
      .then((devices) => {
        if (stopped) return
        const currentTracks = stream.getAudioTracks()
        const stillLive = currentTracks.some((t) => t.readyState === 'live')
        if (!stillLive) {
          handleTrackEnded()
          return
        }
        const activeDeviceId = currentTracks[0]?.getSettings?.().deviceId
        if (
          activeDeviceId &&
          activeDeviceId !== 'default' &&
          !devices.some((d) => d.kind === 'audioinput' && d.deviceId === activeDeviceId)
        ) {
          handleTrackEnded()
        }
      })
      .catch(() => undefined)
  }
  navigator.mediaDevices.addEventListener?.('devicechange', handleDeviceChange)

  const handleAbortSignal = (): void => {
    void dispose()
  }
  options.signal?.addEventListener('abort', handleAbortSignal, { once: true })

  const cleanupSync = (): void => {
    if (levelTimer !== null) {
      window.clearInterval(levelTimer)
      levelTimer = null
    }
    if (maxTimer !== null) {
      window.clearTimeout(maxTimer)
      maxTimer = null
    }
    options.signal?.removeEventListener('abort', handleAbortSignal)
    navigator.mediaDevices.removeEventListener?.('devicechange', handleDeviceChange)
    for (const track of stream.getTracks()) {
      track.removeEventListener('ended', handleTrackEnded)
    }
    stopMediaStream(stream)
    try {
      sourceNode?.disconnect()
      workletNode?.disconnect()
      silentGain?.disconnect()
      analyser?.disconnect()
    } catch {
      // 忽略断开异常
    }
    sourceNode = null
    workletNode = null
    silentGain = null
    analyser = null
    activeTrackIds.clear()
  }

  const dispose = (): Promise<void> => {
    if (disposalPromise) return disposalPromise
    stopped = true
    disposalPromise = (async () => {
      try {
        workletNode?.port.postMessage({ type: 'stop' })
      } catch {
        // 忽略 port 关闭异常
      }
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        try {
          mediaRecorder.stop()
        } catch {
          // 忽略 stop 异常
        }
      }
      const ctxToClose = audioCtx
      audioCtx = null
      cleanupSync()
      if (ctxToClose && ctxToClose.state !== 'closed') {
        await ctxToClose.close().catch(() => undefined)
      }
    })()
    return disposalPromise
  }

  const emitLevel = (rms: number): void => {
    if (stopped) return
    options.onLevel?.(Math.min(1, Math.max(0, rms)))
  }

  const pushRms = (rms: number, emit = true): void => {
    if (stopped) return
    const normalized = Math.min(1, Math.max(0, rms))
    if (emit) emitLevel(normalized)
    const decision = vad.pushFrame(normalized, Date.now())
    if (decision !== 'continue') {
      handleAuto(decision)
    }
  }

  try {
    audioCtx = new AudioContext()
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume().catch(() => undefined)
    }
    sourceNode = audioCtx.createMediaStreamSource(stream)

    const canTryWorklet =
      options.preferWorklet !== false &&
      Boolean(audioCtx.audioWorklet) &&
      typeof AudioWorkletNode !== 'undefined'

    let workletReady = false
    if (canTryWorklet) {
      try {
        await audioCtx.audioWorklet.addModule(workletUrl)
        if (stopped || options.signal?.aborted) {
          await dispose()
          const abortErr = new Error('Capture aborted during worklet init')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        workletNode = new AudioWorkletNode(audioCtx, VOICE_WORKLET_PROCESSOR_NAME, {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        })
        workletNode.port.onmessage = (event: MessageEvent<{ type?: string; pcm16?: Int16Array; rms?: number }>) => {
          // 细粒度电平帧（20ms）：只驱动波形动效
          if (event.data?.type === 'level') {
            emitLevel(event.data.rms ?? 0)
            return
          }
          if (event.data?.type !== 'chunk' || !event.data.pcm16) return
          const chunk = event.data.pcm16
          if (collectedSamples < maxSamples) {
            const remaining = maxSamples - collectedSamples
            const sliced = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            pcmChunks.push(sliced)
            collectedSamples += sliced.length
          }
          // chunk RMS 是 100ms 均值：只喂 VAD，避免把细粒度电平冲成台阶
          pushRms(event.data.rms ?? 0, false)
        }
        silentGain = audioCtx.createGain()
        silentGain.gain.value = 0
        sourceNode.connect(workletNode)
        workletNode.connect(silentGain)
        silentGain.connect(audioCtx.destination)
        workletReady = true
        pipeline = 'worklet'
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') {
          throw err
        }
        workletNode = null
        silentGain = null
        workletReady = false
      }
    }

    if (!workletReady) {
      if (typeof MediaRecorder === 'undefined') {
        throw new Error('Neither AudioWorklet nor MediaRecorder is available')
      }
      pipeline = 'mediarecorder'
      analyser = audioCtx.createAnalyser()
      analyser.fftSize = 1024
      sourceNode.connect(analyser)
      const timeDomain = new Float32Array(analyser.fftSize)
      levelTimer = window.setInterval(() => {
        if (!analyser || stopped) return
        analyser.getFloatTimeDomainData(timeDomain)
        let sumSq = 0
        for (let i = 0; i < timeDomain.length; i += 1) {
          sumSq += timeDomain[i] * timeDomain[i]
        }
        pushRms(Math.sqrt(sumSq / timeDomain.length))
      }, 40)

      mediaRecorder = new MediaRecorder(stream)
      mediaRecorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) recorderChunks.push(ev.data)
      }
      mediaRecorder.start(200)
    }

    maxTimer = window.setTimeout(() => {
      handleAuto('stop-max-duration')
    }, maxDurationMs)
  } catch (err) {
    await dispose()
    throw err
  }

  return {
    get pipeline() {
      return pipeline
    },
    stop: async (): Promise<AudioCaptureStopResult> => {
      if (stopped) {
        throw new Error('Capture session already stopped')
      }
      stopped = true
      if (pipeline === 'worklet') {
        if (workletNode) {
          await new Promise<void>((resolve) => {
            const doneTimer = window.setTimeout(resolve, 150)
            const prevHandler = workletNode!.port.onmessage
            workletNode!.port.onmessage = (ev: MessageEvent<{ type?: string; pcm16?: Int16Array; rms?: number }>) => {
              if (ev.data?.type === 'chunk' && ev.data.pcm16 && collectedSamples < maxSamples) {
                const remaining = maxSamples - collectedSamples
                const chunk = ev.data.pcm16
                const sliced = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
                pcmChunks.push(sliced)
                collectedSamples += sliced.length
              } else if (ev.data?.type === 'stopped') {
                window.clearTimeout(doneTimer)
                resolve()
              } else if (typeof prevHandler === 'function') {
                prevHandler.call(workletNode!.port, ev)
              }
            }
            try {
              workletNode!.port.postMessage({ type: 'stop' })
            } catch {
              window.clearTimeout(doneTimer)
              resolve()
            }
          })
        }
        await dispose()
        const pcm = concatInt16Chunks(pcmChunks, maxSamples)
        const wav = encodeWavePcm16(pcm)
        const durationSeconds = validateWavePcm16(wav, options.maxDurationSeconds)
        return {
          audioBase64: uint8ToBase64(wav),
          durationSeconds,
          byteLength: wav.byteLength,
          pipeline: 'worklet',
        }
      }

      const recorder = mediaRecorder
      if (recorder && recorder.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          recorder.addEventListener('stop', () => resolve(), { once: true })
          try {
            recorder.stop()
          } catch {
            resolve()
          }
        })
      }
      const mimeType = recorder?.mimeType || 'audio/webm'
      const blob = new Blob(recorderChunks, { type: mimeType })
      await dispose()
      const pcm = await resampleBlobToPcm16(blob, maxSamples)
      const wav = encodeWavePcm16(pcm)
      const durationSeconds = validateWavePcm16(wav, options.maxDurationSeconds)
      return {
        audioBase64: uint8ToBase64(wav),
        durationSeconds,
        byteLength: wav.byteLength,
        pipeline: 'mediarecorder',
      }
    },
    dispose,
  }
}
