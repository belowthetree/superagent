import type { WindowRole } from './rpc-protocol'

export const VOICE_SAMPLE_RATE = 16_000
export const VOICE_CHANNELS = 1
export const VOICE_BITS_PER_SAMPLE = 16
export const VOICE_BYTES_PER_SAMPLE = 2
export const VOICE_BYTE_RATE = 32_000
export const VOICE_WAV_HEADER_BYTES = 44
export const VOICE_MIN_WAV_BYTES = 46

export const VOICE_MIN_DURATION_SECONDS = 0.1
export const VOICE_MAX_DURATION_SECONDS = 120
export const VOICE_MAX_DURATION_MIN_SECONDS = 5

export const VOICE_DEFAULT_MAX_AUDIO_BYTES = 4 * 1024 * 1024
export const VOICE_UPSTREAM_MAX_BYTES = 8 * 1024 * 1024
export const VOICE_MAX_RESPONSE_BYTES = 64 * 1024
export const VOICE_REQUEST_TIMEOUT_MS = 30_000

export const VOICE_VAD_SPEECH_RMS_MIN = 0.005
export const VOICE_VAD_SPEECH_RMS_MAX = 0.25
export const VOICE_VAD_SPEECH_RMS_DEFAULT = 0.025
export const VOICE_VAD_SILENCE_MS_MIN = 400
export const VOICE_VAD_SILENCE_MS_MAX = 5000
export const VOICE_VAD_SILENCE_MS_DEFAULT = 1400

export const VOICE_DEFAULT_PLATFORM_ORIGIN = 'https://platform.deepseek.com'
export const VOICE_DEFAULT_INFERENCE_ORIGIN = 'https://api.deepseek.com'
export const VOICE_ASR_PATH = '/v1/tools/asr'

export const VOICE_SECRET_KEY_API_KEY = 'voice.deepseek.apiKey'
export const VOICE_SECRET_KEY_ACCOUNT = 'voice.deepseek.account'
export const VOICE_SECRET_KEY_DEVICE_ID = 'voice.deepseek.deviceId'

export const DEEPSEEK_DECIMAL_RE = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i

export type VoiceAuthPreference = 'auto' | 'account' | 'api-key'
export type VoiceAuthKind = 'account' | 'api-key-voice' | 'api-key-llm' | 'api-key-env'
export type VoiceDockDeliveryMode = 'launcher-fill' | 'active-target'
export type VoiceLauncherAutoSubmit = 'none'
export type VoiceTriggerSource =
  | 'dock'
  | 'launchpad-dock'
  | 'launcher-auto'
  | 'launcher-manual'
  | 'agent-composer'

export type SpeechFailureCode =
  | 'sign-in-required'
  | 'api-key-invalid'
  | 'rate-limited'
  | 'quota-exceeded'
  | 'service-unavailable'
  | 'invalid-audio'
  | 'timeout'
  | 'service-error'
  | 'storage'

export type VoiceSessionPhase = 'idle' | 'requesting' | 'recording' | 'transcribing' | 'error'

export interface VoiceConfig {
  enabled: boolean
  authPreference: VoiceAuthPreference
  autoListenOnLauncherOpen: boolean
  dockDeliveryMode: VoiceDockDeliveryMode
  launcherAutoSubmit: VoiceLauncherAutoSubmit
  vadEnabled: boolean
  vadSpeechThresholdRms: number
  vadSilenceMs: number
  maxDurationSeconds: number
  preferredDeviceId?: string
  platformOrigin?: string
  inferenceOrigin?: string
}

export type VoiceConfigPatch = Partial<
  Omit<VoiceConfig, 'preferredDeviceId' | 'platformOrigin' | 'inferenceOrigin'>
> & {
  preferredDeviceId?: string | null
  platformOrigin?: string | null
  inferenceOrigin?: string | null
}

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  enabled: true,
  authPreference: 'auto',
  autoListenOnLauncherOpen: false,
  dockDeliveryMode: 'launcher-fill',
  launcherAutoSubmit: 'none',
  vadEnabled: true,
  vadSpeechThresholdRms: VOICE_VAD_SPEECH_RMS_DEFAULT,
  vadSilenceMs: VOICE_VAD_SILENCE_MS_DEFAULT,
  maxDurationSeconds: VOICE_MAX_DURATION_SECONDS,
}

export interface DeepSeekAccountProfileView {
  id: string | null
  name: string | null
  contact: string | null
  avatarUrl?: string | null
}

export interface DeepSeekAccountWalletView {
  currency: 'CNY' | 'USD'
  balance: string
}

export interface DeepSeekAccountAttemptView {
  id: string
  phase:
    | 'initializing'
    | 'waiting-browser'
    | 'exchanging'
    | 'committing'
    | 'succeeded'
    | 'cancelled'
    | 'expired'
    | 'failed'
  expiresAt?: number
  errorCode?: 'no-response' | 'network' | 'protocol' | 'expired' | 'storage'
}

export interface DeepSeekAccountState {
  status: 'signed-out' | 'signed-in'
  attempt: DeepSeekAccountAttemptView | null
  profile: DeepSeekAccountProfileView | null
  balances: DeepSeekAccountWalletView[]
  bonusBalances: DeepSeekAccountWalletView[]
  usageUrl: string
  topUpUrl: string
}

export interface VoiceCredentialSummary {
  hasAccountToken: boolean
  hasVoiceApiKey: boolean
  hasLlmDeepSeekKey: boolean
  hasEnvDeepSeekKey: boolean
  effectiveAuthKind: VoiceAuthKind | null
  unavailableReason: 'sign-in-required' | null
}

export interface VoiceSessionSnapshot {
  sessionId: string
  ownerWindowRole: WindowRole | string
  ownerDisplayId?: string
  source: VoiceTriggerSource
  phase: VoiceSessionPhase
  level: number
  startedAt: number
  errorCode?: SpeechFailureCode
}

export interface VoiceStateSnapshot {
  config: VoiceConfig
  credentials: VoiceCredentialSummary
  account: DeepSeekAccountState
  activeSession: VoiceSessionSnapshot | null
}

export interface VoiceBeginSessionRequest {
  source: VoiceTriggerSource
  ownerWindowRole?: WindowRole | string
  ownerDisplayId?: string
}

export interface VoiceBeginSessionResult {
  allowed: boolean
  sessionId?: string
  reason?: SpeechFailureCode | 'disabled'
  effectiveAuthKind?: VoiceAuthKind | null
  maxDurationSeconds: number
  maxAudioBytes: number
}

export interface VoiceSessionReport {
  sessionId: string
  phase: VoiceSessionPhase
  level?: number
  errorCode?: SpeechFailureCode
}

export interface VoiceTranscribeRequest {
  sessionId: string
  audioBase64: string
  language?: 'auto'
}

export type VoiceTranscribeResult =
  | {
      ok: true
      text: string
      audioSeconds: number
      inferenceSeconds: number
      authKind: VoiceAuthKind
    }
  | {
      ok: false
      code: SpeechFailureCode
      message: string
      authKind?: VoiceAuthKind
    }

export interface VoiceDeliverRequest {
  sessionId: string
  source: VoiceTriggerSource
  text: string
  target?: 'launcher' | 'launchpad' | 'agent-composer'
}

export interface VoiceDeliverResult {
  deliveredTo: 'launcher' | 'launchpad' | 'agent-composer' | 'none'
}

export interface VoiceCommandEvent {
  sessionId: string
  targetWindowRole: WindowRole | string
  action: 'stop' | 'cancel'
}

export interface VoiceTranscriptDeliveredEvent {
  sessionId: string
  target: 'launcher' | 'launchpad' | 'agent-composer'
  text: string
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_STRICT_RE = /^[A-Za-z0-9+/]*={0,2}$/

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n))
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  let out = ''
  for (let i = start; i < end; i += 1) {
    out += String.fromCharCode(bytes[i])
  }
  return out
}

function writeAscii(bytes: Uint8Array, offset: number, value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    bytes[offset + i] = value.charCodeAt(i)
  }
}

export function isSafeVoiceOrigin(value: string): boolean {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed) return false
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return false
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    return false
  }
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return true
  return false
}

export function normalizeVoiceOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || !isSafeVoiceOrigin(trimmed)) return undefined
  return new URL(trimmed).origin
}

export function normalizeVoiceConfig(raw: unknown): VoiceConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_VOICE_CONFIG }
  }
  const rec = raw as Record<string, unknown>
  const authPreference: VoiceAuthPreference =
    rec.authPreference === 'account' || rec.authPreference === 'api-key' ? rec.authPreference : 'auto'
  const dockDeliveryMode: VoiceDockDeliveryMode =
    rec.dockDeliveryMode === 'active-target' ? 'active-target' : 'launcher-fill'
  const vadSpeechThresholdRms =
    typeof rec.vadSpeechThresholdRms === 'number' && Number.isFinite(rec.vadSpeechThresholdRms)
      ? clamp(rec.vadSpeechThresholdRms, VOICE_VAD_SPEECH_RMS_MIN, VOICE_VAD_SPEECH_RMS_MAX)
      : VOICE_VAD_SPEECH_RMS_DEFAULT
  const vadSilenceMs =
    typeof rec.vadSilenceMs === 'number' && Number.isFinite(rec.vadSilenceMs)
      ? Math.round(clamp(rec.vadSilenceMs, VOICE_VAD_SILENCE_MS_MIN, VOICE_VAD_SILENCE_MS_MAX))
      : VOICE_VAD_SILENCE_MS_DEFAULT
  const maxDurationSeconds =
    typeof rec.maxDurationSeconds === 'number' && Number.isFinite(rec.maxDurationSeconds)
      ? clamp(rec.maxDurationSeconds, VOICE_MAX_DURATION_MIN_SECONDS, VOICE_MAX_DURATION_SECONDS)
      : VOICE_MAX_DURATION_SECONDS
  const preferredDeviceId =
    typeof rec.preferredDeviceId === 'string' && rec.preferredDeviceId.trim().length > 0
      ? rec.preferredDeviceId.trim()
      : undefined
  const platformOrigin = normalizeVoiceOrigin(rec.platformOrigin)
  const inferenceOrigin = normalizeVoiceOrigin(rec.inferenceOrigin)

  return {
    enabled: rec.enabled === undefined ? DEFAULT_VOICE_CONFIG.enabled : Boolean(rec.enabled),
    authPreference,
    autoListenOnLauncherOpen:
      rec.autoListenOnLauncherOpen === undefined
        ? DEFAULT_VOICE_CONFIG.autoListenOnLauncherOpen
        : Boolean(rec.autoListenOnLauncherOpen),
    dockDeliveryMode,
    launcherAutoSubmit: 'none',
    vadEnabled: rec.vadEnabled === undefined ? DEFAULT_VOICE_CONFIG.vadEnabled : Boolean(rec.vadEnabled),
    vadSpeechThresholdRms,
    vadSilenceMs,
    maxDurationSeconds,
    ...(preferredDeviceId ? { preferredDeviceId } : {}),
    ...(platformOrigin ? { platformOrigin } : {}),
    ...(inferenceOrigin ? { inferenceOrigin } : {}),
  }
}

/**
 * 浏览器与 Node 通用的纯 DataView WAV 校验函数（零 Buffer / zod 依赖）。
 * 默认 `minDurationSeconds = 0.1`（>= 3,244 B，较 dsh `46 B` 下限主动收紧防误触）；
 * 传入 `0` 可退回纯协议 `>= 46 B` 边界校验。
 */
export function validateWavePcm16(
  bytes: Uint8Array,
  maxDurationSeconds: number = VOICE_MAX_DURATION_SECONDS,
  minDurationSeconds: number = VOICE_MIN_DURATION_SECONDS
): number {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < VOICE_MIN_WAV_BYTES) {
    throw new Error('Audio must be a canonical 16 kHz mono PCM16 WAV recording')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (
    readAscii(bytes, 0, 4) !== 'RIFF' ||
    readAscii(bytes, 8, 12) !== 'WAVE' ||
    readAscii(bytes, 12, 16) !== 'fmt ' ||
    view.getUint32(16, true) !== 16 ||
    view.getUint16(20, true) !== 1 ||
    view.getUint16(22, true) !== VOICE_CHANNELS ||
    view.getUint32(24, true) !== VOICE_SAMPLE_RATE ||
    view.getUint32(28, true) !== VOICE_BYTE_RATE ||
    view.getUint16(32, true) !== VOICE_BYTES_PER_SAMPLE ||
    view.getUint16(34, true) !== VOICE_BITS_PER_SAMPLE ||
    readAscii(bytes, 36, 40) !== 'data' ||
    view.getUint32(4, true) !== bytes.byteLength - 8 ||
    view.getUint32(40, true) !== bytes.byteLength - VOICE_WAV_HEADER_BYTES ||
    (bytes.byteLength - VOICE_WAV_HEADER_BYTES) % VOICE_BYTES_PER_SAMPLE !== 0
  ) {
    throw new Error('Audio must be a canonical 16 kHz mono PCM16 WAV recording')
  }
  const seconds = (bytes.byteLength - VOICE_WAV_HEADER_BYTES) / VOICE_BYTE_RATE
  if (minDurationSeconds > 0 && seconds < minDurationSeconds) {
    throw new Error(`Audio is shorter than ${minDurationSeconds} seconds`)
  }
  if (seconds > maxDurationSeconds) {
    throw new Error(`Audio exceeds ${maxDurationSeconds} seconds`)
  }
  return seconds
}

export function encodeWavePcm16(samples: Float32Array | Int16Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(VOICE_WAV_HEADER_BYTES + samples.length * VOICE_BYTES_PER_SAMPLE)
  const view = new DataView(bytes.buffer)
  writeAscii(bytes, 0, 'RIFF')
  view.setUint32(4, bytes.byteLength - 8, true)
  writeAscii(bytes, 8, 'WAVE')
  writeAscii(bytes, 12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, VOICE_CHANNELS, true)
  view.setUint32(24, VOICE_SAMPLE_RATE, true)
  view.setUint32(28, VOICE_BYTE_RATE, true)
  view.setUint16(32, VOICE_BYTES_PER_SAMPLE, true)
  view.setUint16(34, VOICE_BITS_PER_SAMPLE, true)
  writeAscii(bytes, 36, 'data')
  view.setUint32(40, samples.length * VOICE_BYTES_PER_SAMPLE, true)
  if (samples instanceof Int16Array) {
    for (let i = 0; i < samples.length; i += 1) {
      view.setInt16(VOICE_WAV_HEADER_BYTES + i * 2, samples[i], true)
    }
  } else {
    for (let i = 0; i < samples.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, samples[i]))
      view.setInt16(
        VOICE_WAV_HEADER_BYTES + i * 2,
        Math.round(clamped * (clamped < 0 ? 32768 : 32767)),
        true
      )
    }
  }
  return bytes
}

export function isValidBase64Audio(
  encoded: string,
  maxAudioBytes: number = VOICE_DEFAULT_MAX_AUDIO_BYTES
): boolean {
  if (typeof encoded !== 'string' || encoded.length === 0) return false
  if (encoded.length % 4 !== 0) return false
  const maxEncodedLen = Math.ceil(maxAudioBytes / 3) * 4
  if (encoded.length > maxEncodedLen) return false
  if (!BASE64_STRICT_RE.test(encoded)) return false
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
  if (padding === 1) {
    const val = BASE64_CHARS.indexOf(encoded[encoded.length - 2])
    if (val < 0 || (val & 0b11) !== 0) return false
  } else if (padding === 2) {
    const val = BASE64_CHARS.indexOf(encoded[encoded.length - 3])
    if (val < 0 || (val & 0b1111) !== 0) return false
  }
  const decodedBytes = (encoded.length / 4) * 3 - padding
  return decodedBytes >= VOICE_MIN_WAV_BYTES && decodedBytes <= maxAudioBytes
}

export function createEmptyDeepSeekAccountState(
  platformOrigin: string = VOICE_DEFAULT_PLATFORM_ORIGIN
): DeepSeekAccountState {
  const origin = normalizeVoiceOrigin(platformOrigin) ?? VOICE_DEFAULT_PLATFORM_ORIGIN
  return {
    status: 'signed-out',
    attempt: null,
    profile: null,
    balances: [],
    bonusBalances: [],
    usageUrl: `${origin}/usage`,
    topUpUrl: `${origin}/top_up`,
  }
}
