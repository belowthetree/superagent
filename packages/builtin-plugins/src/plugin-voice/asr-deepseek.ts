import crypto from 'node:crypto'
import {
  DeepSeekAsrErrorResponseSchema,
  DeepSeekAsrResponseSchema,
  VOICE_ASR_PATH,
  VOICE_DEFAULT_INFERENCE_ORIGIN,
  VOICE_MAX_DURATION_SECONDS,
  VOICE_MAX_RESPONSE_BYTES,
  VOICE_MIN_DURATION_SECONDS,
  VOICE_REQUEST_TIMEOUT_MS,
  VOICE_UPSTREAM_MAX_BYTES,
  validateWavePcm16,
  type SpeechFailureCode,
  type VoiceAuthKind,
} from '@superagent/shared'

const STATUS_FAILURE_MAP = new Map<number, SpeechFailureCode>([
  [400, 'invalid-audio'],
  [402, 'quota-exceeded'],
  [404, 'service-unavailable'],
  [408, 'timeout'],
  [413, 'invalid-audio'],
  [429, 'rate-limited'],
  [503, 'rate-limited'],
  [504, 'timeout'],
])

const DIAGNOSTIC_MESSAGE_LIMIT = 200

export class SpeechTranscriptionError extends Error {
  readonly code: SpeechFailureCode

  constructor(code: SpeechFailureCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SpeechTranscriptionError'
    this.code = code
  }
}

export interface MultipartWavBody {
  readonly body: Uint8Array<ArrayBuffer>
  readonly contentType: string
}

/**
 * 纯字节拼接 `multipart/form-data` 请求体（字段 `file`），刻意不使用 `FormData`，
 * 规避 Node/undici 在上传被 `AbortSignal` 提前取消时产生未处理的 rejection。
 */
export function buildMultipartWavBody(
  recording: Uint8Array,
  boundary: string = `sa-speech-${crypto.randomUUID()}`
): MultipartWavBody {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    'utf8'
  )
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const combined = Buffer.concat([head, recording, tail])
  const copy = new Uint8Array(new ArrayBuffer(combined.byteLength))
  copy.set(combined)
  return {
    body: copy,
    contentType: `multipart/form-data; boundary=${boundary}`,
  }
}

export interface AsrTranscribeInput {
  audio: Uint8Array
  authKind: VoiceAuthKind
  headers: Readonly<Record<string, string>>
  origin?: string
  maxDurationSeconds?: number
  minDurationSeconds?: number
  maxRequestBytes?: number
  maxResponseBytes?: number
  timeoutMs?: number
  signal?: AbortSignal
  revoked?: AbortSignal
  onAccountRejected?: () => Promise<void> | void
  /**
   * 账号凭据在大文件上传途中被服务端提前断开 TCP 时调用；
   * 若探活 `users/current` 确认为 `401`/`40003`，返回 `true` 以转报 `sign-in-required`。
   */
  onAccountTransportFailure?: () => Promise<boolean> | boolean
}

export interface AsrTranscribeOutput {
  text: string
  audioSeconds: number
  inferenceSeconds: number
}

class ResponseTooLargeError extends Error {
  constructor(limit: number) {
    super(`ASR response exceeds ${limit} bytes`)
    this.name = 'ResponseTooLargeError'
  }
}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const causeMsg = err.cause instanceof Error ? err.cause.message : undefined
  return causeMsg ? `${err.message} (${causeMsg})` : err.message
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Transcription aborted')
  err.name = 'AbortError'
  return err
}

function combineSignals(signals: Array<AbortSignal | undefined>): AbortSignal {
  const active = signals.filter((s): s is AbortSignal => s !== undefined)
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(active)
  }
  const controller = new AbortController()
  const onAbort = (s: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(s.reason)
    }
  }
  for (const s of active) {
    if (s.aborted) {
      controller.abort(s.reason)
      break
    }
    s.addEventListener('abort', () => onAbort(s), { once: true })
  }
  return controller.signal
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body
  if (!body) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new ResponseTooLargeError(maxBytes)
      }
      chunks.push(next.value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

export class DeepSeekAsrClient {
  private fetchImpl: typeof fetch

  constructor(fetchImpl: typeof fetch = globalThis.fetch) {
    this.fetchImpl = fetchImpl
  }

  setFetchForTesting(fetchImpl: typeof fetch | null): void {
    this.fetchImpl = fetchImpl ?? globalThis.fetch
  }

  async transcribe(input: AsrTranscribeInput): Promise<AsrTranscribeOutput> {
    const started = performance.now()
    const maxDuration = input.maxDurationSeconds ?? VOICE_MAX_DURATION_SECONDS
    const minDuration = input.minDurationSeconds ?? VOICE_MIN_DURATION_SECONDS
    const maxBytes = input.maxRequestBytes ?? VOICE_UPSTREAM_MAX_BYTES
    const maxResponseBytes = input.maxResponseBytes ?? VOICE_MAX_RESPONSE_BYTES
    const timeoutMs = input.timeoutMs ?? VOICE_REQUEST_TIMEOUT_MS

    let measuredSeconds: number
    try {
      measuredSeconds = validateWavePcm16(input.audio, maxDuration, minDuration)
    } catch (err) {
      throw new SpeechTranscriptionError(
        'invalid-audio',
        err instanceof Error ? err.message : String(err),
        { cause: err }
      )
    }
    if (input.audio.byteLength > maxBytes) {
      throw new SpeechTranscriptionError(
        'invalid-audio',
        `Recording is ${input.audio.byteLength} bytes; limit is ${maxBytes}`
      )
    }

    if (input.signal?.aborted) {
      throw createAbortError(input.signal)
    }
    if (input.revoked?.aborted) {
      throw new SpeechTranscriptionError(
        'sign-in-required',
        'DeepSeek account signed out before recognition started'
      )
    }

    const origin = (input.origin ?? VOICE_DEFAULT_INFERENCE_ORIGIN).replace(/\/+$/, '')
    const endpoint = `${origin}${VOICE_ASR_PATH}`
    const { body, contentType } = buildMultipartWavBody(input.audio)

    const timeoutController = new AbortController()
    const timer = setTimeout(() => {
      const timeoutErr = new Error(`ASR request timed out after ${timeoutMs} ms`)
      timeoutErr.name = 'TimeoutError'
      timeoutController.abort(timeoutErr)
    }, timeoutMs)

    const combinedSignal = combineSignals([
      input.signal,
      timeoutController.signal,
      input.revoked,
    ])

    const handleInterrupted = async (err: unknown): Promise<never> => {
      if (input.signal?.aborted) {
        throw createAbortError(input.signal)
      }
      if (input.revoked?.aborted) {
        throw new SpeechTranscriptionError(
          'sign-in-required',
          'DeepSeek account signed out during recognition',
          { cause: err }
        )
      }
      if (timeoutController.signal.aborted) {
        throw new SpeechTranscriptionError(
          'timeout',
          `No ASR response within ${timeoutMs} ms`,
          { cause: err }
        )
      }
      if (input.authKind === 'account' && input.onAccountTransportFailure) {
        try {
          const invalidAccount = await input.onAccountTransportFailure()
          if (invalidAccount) {
            throw new SpeechTranscriptionError(
              'sign-in-required',
              'DeepSeek account credential was invalidated after connection reset',
              { cause: err }
            )
          }
        } catch (probeErr) {
          if (probeErr instanceof SpeechTranscriptionError) throw probeErr
        }
      }
      throw new SpeechTranscriptionError(
        'service-unavailable',
        `ASR request failed: ${describeError(err)}`,
        { cause: err }
      )
    }

    try {
      let response: Response
      try {
        response = await this.fetchImpl(endpoint, {
          method: 'POST',
          body,
          redirect: 'error',
          signal: combinedSignal,
          headers: {
            ...input.headers,
            'content-type': contentType,
          },
        })
      } catch (err) {
        return await handleInterrupted(err)
      }

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined)
        if (input.authKind === 'account') {
          try {
            await input.onAccountRejected?.()
          } catch {
            // 存储清理错误不应掩盖 401 鉴权失败语义
          }
          throw new SpeechTranscriptionError(
            'sign-in-required',
            'DeepSeek account credential rejected (HTTP 401)'
          )
        }
        throw new SpeechTranscriptionError(
          'api-key-invalid',
          'DeepSeek API key rejected (HTTP 401)'
        )
      }

      let rawText: string
      try {
        rawText = await readBoundedText(response, maxResponseBytes)
      } catch (err) {
        if (err instanceof ResponseTooLargeError) {
          throw new SpeechTranscriptionError('service-error', err.message, { cause: err })
        }
        return await handleInterrupted(err)
      }

      let json: unknown
      try {
        json = rawText ? JSON.parse(rawText) : undefined
      } catch {
        json = undefined
      }

      if (response.status === 200) {
        const parsed = DeepSeekAsrResponseSchema.safeParse(json)
        if (!parsed.success) {
          throw new SpeechTranscriptionError('service-error', 'ASR recognition payload is invalid')
        }
        const audioSeconds =
          parsed.data.duration_ms !== undefined ? parsed.data.duration_ms / 1000 : measuredSeconds
        return {
          text: parsed.data.text,
          audioSeconds,
          inferenceSeconds: (performance.now() - started) / 1000,
        }
      }

      const errParsed = DeepSeekAsrErrorResponseSchema.safeParse(json)
      const detail = errParsed.success
        ? `: ${errParsed.data.error.message.slice(0, DIAGNOSTIC_MESSAGE_LIMIT)}`
        : ''
      const code = STATUS_FAILURE_MAP.get(response.status) ?? 'service-error'
      throw new SpeechTranscriptionError(code, `HTTP ${response.status}${detail}`)
    } finally {
      clearTimeout(timer)
    }
  }
}
