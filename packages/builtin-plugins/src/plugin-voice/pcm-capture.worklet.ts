declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>
  ): boolean
}
declare function registerProcessor(name: string, processorCtor: new () => AudioWorkletProcessor): void
declare const sampleRate: number

const TARGET_SAMPLE_RATE = 16_000
const CHUNK_SAMPLES = 1_600 // 100ms @ 16kHz
const LEVEL_WINDOW_SAMPLES = 320 // 20ms @ 16kHz：只用于波形动效的细粒度电平

class SuperagentPcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly ratio: number
  private readonly buffer = new Int16Array(CHUNK_SAMPLES)
  private bufferLen = 0
  private cursor = 0
  private prevSample = 0
  private hasPrev = false
  private stopped = false
  private levelSumSq = 0
  private levelCount = 0

  constructor() {
    super()
    this.ratio = Math.max(0.1, sampleRate / TARGET_SAMPLE_RATE)
    this.port.onmessage = (event: MessageEvent<{ type?: string }>) => {
      if (event.data?.type === 'stop') {
        this.stopped = true
        this.flush()
        this.port.postMessage({ type: 'stopped' })
      }
    }
  }

  private pushSample(sample: number): void {
    const clamped = Math.max(-1, Math.min(1, sample))
    this.buffer[this.bufferLen++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    // 细粒度电平：每 20ms 单独上报一次 RMS，供波形按钮实时跟随人声（不携带 PCM，开销极小）
    this.levelSumSq += clamped * clamped
    this.levelCount += 1
    if (this.levelCount >= LEVEL_WINDOW_SAMPLES) {
      this.port.postMessage({ type: 'level', rms: Math.sqrt(this.levelSumSq / this.levelCount) })
      this.levelSumSq = 0
      this.levelCount = 0
    }
    if (this.bufferLen >= CHUNK_SAMPLES) {
      this.flush()
    }
  }

  private flush(): void {
    if (this.bufferLen === 0) return
    const pcm16 = this.buffer.slice(0, this.bufferLen)
    let sumSq = 0
    for (let i = 0; i < pcm16.length; i += 1) {
      const normalized = pcm16[i] / 0x8000
      sumSq += normalized * normalized
    }
    const rms = Math.sqrt(sumSq / pcm16.length)
    this.bufferLen = 0
    this.port.postMessage({ type: 'chunk', pcm16, rms }, [pcm16.buffer])
  }

  override process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false
    const channels = inputs[0]
    if (!channels || channels.length === 0) return true
    const ch0 = channels[0]
    if (!ch0 || ch0.length === 0) return true

    const numChannels = channels.length
    const frameLen = ch0.length

    if (Math.abs(this.ratio - 1) < 1e-6) {
      for (let i = 0; i < frameLen; i += 1) {
        let sum = 0
        for (let c = 0; c < numChannels; c += 1) {
          sum += channels[c]?.[i] ?? 0
        }
        this.pushSample(sum / numChannels)
      }
      return true
    }

    const mix = (idx: number): number => {
      if (idx < 0) return this.prevSample
      let sum = 0
      for (let c = 0; c < numChannels; c += 1) {
        sum += channels[c]?.[idx] ?? 0
      }
      return sum / numChannels
    }

    let pos = this.cursor
    while (pos < frameLen) {
      const i0 = Math.floor(pos)
      const frac = pos - i0
      const s0 = i0 === 0 && pos < 1 && this.hasPrev && i0 < 0 ? this.prevSample : mix(i0)
      const i1 = i0 + 1
      const s1 = i1 < frameLen ? mix(i1) : mix(frameLen - 1)
      this.pushSample(s0 + (s1 - s0) * frac)
      pos += this.ratio
    }
    this.cursor = pos - frameLen
    this.prevSample = mix(frameLen - 1)
    this.hasPrev = true
    return true
  }
}

registerProcessor('superagent-pcm-capture', SuperagentPcmCaptureProcessor)

export {}
