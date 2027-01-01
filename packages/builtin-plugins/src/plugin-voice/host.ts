import crypto from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_VOICE_CONFIG,
  VOICE_DEFAULT_INFERENCE_ORIGIN,
  VOICE_DEFAULT_MAX_AUDIO_BYTES,
  VOICE_DEFAULT_PLATFORM_ORIGIN,
  VOICE_SECRET_KEY_API_KEY,
  VoiceBeginSessionRequestSchema,
  VoiceConfigPatchSchema,
  VoiceDeliverRequestSchema,
  VoiceTranscribeRequestSchema,
  createEmptyDeepSeekAccountState,
  isSafeVoiceOrigin,
  isValidBase64Audio,
  normalizeVoiceConfig,
  type DeepSeekAccountState,
  type LlmProviderConfig,
  type SpeechFailureCode,
  type VoiceAuthKind,
  type VoiceBeginSessionRequest,
  type VoiceBeginSessionResult,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceCredentialSummary,
  type VoiceDeliverRequest,
  type VoiceDeliverResult,
  type VoiceSessionReport,
  type VoiceSessionSnapshot,
  type VoiceStateSnapshot,
  type VoiceTranscribeRequest,
  type VoiceTranscribeResult,
} from '@superagent/shared'
import type { VoiceServiceContract } from '@superagent/host-kernel'
import { DeepSeekAsrClient, SpeechTranscriptionError } from './asr-deepseek'
import { DeepSeekAccountClient } from './deepseek-account'

const HEADER_VALUE_SAFE_RE = /^[\x21-\x7e]+$/

export interface VoiceAccountCredentialResolution {
  headers: Readonly<Record<string, string>>
  origin?: string
  revoked?: AbortSignal
  onRejected?: () => Promise<void> | void
  onTransportFailure?: () => Promise<boolean> | boolean
}

/**
 * 为 M2 `deepseek-account.ts` 预留的账号认证桥接接口。
 * M1 默认挂载空桥（signed-out），不发起任何外网登录请求。
 */
export interface VoiceAccountBridge {
  getState(): Promise<DeepSeekAccountState> | DeepSeekAccountState
  hasCredential(): Promise<boolean> | boolean
  resolveCredential(): Promise<VoiceAccountCredentialResolution | null>
  startSignIn?(): Promise<DeepSeekAccountState>
  cancelSignIn?(attemptId: string): Promise<DeepSeekAccountState>
  signOut?(): Promise<DeepSeekAccountState>
  refreshProfile?(): Promise<DeepSeekAccountState>
  onPlatformOriginChanged?(nextOrigin: string): Promise<void> | void
  dispose?(): void
}

interface ResolvedVoiceCredential {
  authKind: VoiceAuthKind
  origin: string
  headers: Readonly<Record<string, string>>
  revoked?: AbortSignal
  onRejected?: () => Promise<void> | void
  onTransportFailure?: () => Promise<boolean> | boolean
}

interface ActiveVoiceSessionRuntime {
  snapshot: VoiceSessionSnapshot
  abort: AbortController
  transcribing: boolean
  watchdogTimer?: ReturnType<typeof setTimeout>
}

function normalizeHttpHeaderSecret(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new SpeechTranscriptionError('api-key-invalid', 'API key must be a string')
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new SpeechTranscriptionError('api-key-invalid', 'API key must not be empty')
  }
  if (!HEADER_VALUE_SAFE_RE.test(trimmed)) {
    throw new SpeechTranscriptionError(
      'api-key-invalid',
      'API key contains characters invalid for an HTTP Authorization header'
    )
  }
  return trimmed
}

function extractSafeProviderOrigin(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.username || url.password) return null
  if (!isSafeVoiceOrigin(url.origin)) return null
  return url.origin
}

function isOfficialDeepSeekProviderEntry(entry: Omit<LlmProviderConfig, 'hasApiKey'>): boolean {
  if (!entry || entry.removed || entry.enabled === false) return false
  if (typeof entry.baseUrl === 'string' && entry.baseUrl.trim()) {
    const safeOrigin = extractSafeProviderOrigin(entry.baseUrl)
    if (!safeOrigin) return false
    return (
      entry.provider === 'deepseek' ||
      new URL(safeOrigin).hostname.toLowerCase() === 'api.deepseek.com'
    )
  }
  return entry.provider === 'deepseek'
}

function resolveInferenceOrigin(rawUrl: string | undefined, fallback: string): string {
  return extractSafeProviderOrigin(rawUrl) ?? fallback
}

function createSignedOutBridge(getPlatformOrigin: () => string): VoiceAccountBridge {
  return {
    getState: () => createEmptyDeepSeekAccountState(getPlatformOrigin()),
    hasCredential: () => false,
    resolveCredential: async () => null,
  }
}

function clampLevel(level: unknown): number {
  if (typeof level !== 'number' || !Number.isFinite(level)) return 0
  return Math.min(1, Math.max(0, level))
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

export class VoiceService extends Service implements VoiceServiceContract {
  static readonly provide = 'voice'
  static readonly inject = ['configPatch', 'gateway', 'secrets', 'hostDeps']

  private readonly ownerCtx: Context
  private readonly gatewayRef: Context['gateway']
  private readonly asrClient = new DeepSeekAsrClient()
  private accountBridge: VoiceAccountBridge
  private config: VoiceConfig = { ...DEFAULT_VOICE_CONFIG }
  private activeSession: ActiveVoiceSessionRuntime | null = null
  private escapeShortcutBoundSessionId: string | null = null
  private lastLevelBroadcastAt = 0
  private deliveryNonce = 0
  private stateEmitSeq = 0
  private disposed = false

  constructor(ctx: Context) {
    super(ctx, 'voice')
    this.ownerCtx = ctx
    this.gatewayRef = ctx.gateway
    this.accountBridge = new DeepSeekAccountClient({
      secrets: ctx.secrets,
      getPlatformOrigin: () => this.config.platformOrigin ?? VOICE_DEFAULT_PLATFORM_ORIGIN,
      getInferenceOrigin: () => this.config.inferenceOrigin ?? VOICE_DEFAULT_INFERENCE_ORIGIN,
      getLocale: () => this.ownerCtx.hostDeps.getEffectiveLocale?.() ?? 'zh-CN',
      openExternal: async (url: string) => {
        if (this.ownerCtx.hostDeps.openExternal) {
          return this.ownerCtx.hostDeps.openExternal(url)
        }
        const osb = this.ownerCtx.get('osBridge')
        if (osb) {
          return osb.openExternal(url)
        }
        return false
      },
      onStateChanged: (accountState) => {
        this.emitEvent('voice:account-updated', accountState)
        void this.emitStateChanged()
      },
    })

    void this.syncConfig()
    ctx.on('config:patch-changed', () => {
      void this.syncConfig().then(() => this.emitStateChanged())
    })

    this.registerRpcs()

    ctx.effect(
      () => () => {
        this.dispose()
      },
      'voice:lifecycle'
    )
  }

  setAsrFetchForTesting(fetchImpl: typeof fetch | null): void {
    this.asrClient.setFetchForTesting(fetchImpl)
  }

  setAccountBridge(bridge: VoiceAccountBridge | null): void {
    this.accountBridge.dispose?.()
    this.accountBridge =
      bridge ??
      createSignedOutBridge(() => this.config.platformOrigin ?? VOICE_DEFAULT_PLATFORM_ORIGIN)
    void this.emitStateChanged()
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('voice.getState', () => this.getState())
    gw.expose('voice.getConfig', () => this.getConfig())
    gw.expose('voice.updateConfig', (patch: VoiceConfigPatch) => this.updateConfig(patch))
    gw.expose('voice.setApiKey', (apiKey: string) => this.setApiKey(apiKey))
    gw.expose('voice.clearApiKey', () => this.clearApiKey())
    gw.expose('voice.beginSession', (req: VoiceBeginSessionRequest) => this.beginSession(req))
    gw.expose('voice.reportSessionState', (report: VoiceSessionReport) =>
      this.reportSessionState(report)
    )
    gw.expose('voice.transcribe', (req: VoiceTranscribeRequest) => this.transcribe(req))
    gw.expose('voice.cancelSession', (sessionId: string) => this.cancelSession(sessionId))
    gw.expose('voice.deliverTranscript', (req: VoiceDeliverRequest) => this.deliverTranscript(req))
    gw.expose('voice.accountStartSignIn', () => this.accountStartSignIn())
    gw.expose('voice.accountCancelSignIn', (attemptId: string) =>
      this.accountCancelSignIn(attemptId)
    )
    gw.expose('voice.accountSignOut', () => this.accountSignOut())
    gw.expose('voice.accountRefreshProfile', () => this.accountRefreshProfile())
  }

  private async syncConfig(): Promise<VoiceConfig> {
    const prevPlatformOrigin = this.config.platformOrigin ?? VOICE_DEFAULT_PLATFORM_ORIGIN
    const merged = await this.ownerCtx.configPatch.getMerged()
    const nextConfig = normalizeVoiceConfig(merged.voice)
    this.config = nextConfig
    const nextPlatformOrigin = nextConfig.platformOrigin ?? VOICE_DEFAULT_PLATFORM_ORIGIN
    if (prevPlatformOrigin !== nextPlatformOrigin) {
      await this.accountBridge.onPlatformOriginChanged?.(nextPlatformOrigin)
    }
    return { ...this.config }
  }

  /**
   * 仅从 `configPatch.getMerged().llmProviders` 读取原始 DeepSeek API Key，
   * 绝不调用已通过 `maskProvider()` 脱敏的 `ctx.llm.listProviders()` / `getActiveProvider()`。
   */
  private async readRawLlmDeepSeekProvider(): Promise<{ apiKey: string; origin: string } | null> {
    const merged = await this.ownerCtx.configPatch.getMerged()
    const providers = merged.llmProviders ?? {}
    const activeId = merged.activeLlmProvider
    if (activeId && providers[activeId]) {
      const activeEntry = providers[activeId]
      if (isOfficialDeepSeekProviderEntry(activeEntry) && activeEntry.apiKey?.trim()) {
        return {
          apiKey: activeEntry.apiKey.trim(),
          origin: resolveInferenceOrigin(activeEntry.baseUrl, VOICE_DEFAULT_INFERENCE_ORIGIN),
        }
      }
    }
    for (const entry of Object.values(providers)) {
      if (isOfficialDeepSeekProviderEntry(entry) && entry.apiKey?.trim()) {
        return {
          apiKey: entry.apiKey.trim(),
          origin: resolveInferenceOrigin(entry.baseUrl, VOICE_DEFAULT_INFERENCE_ORIGIN),
        }
      }
    }
    return null
  }

  private readEnvDeepSeekApiKey(): string | null {
    const raw = process.env.DEEPSEEK_API_KEY
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }

  private async inspectCredentials(cfg: VoiceConfig): Promise<VoiceCredentialSummary> {
    const [hasAccountToken, hasVoiceApiKey, llmDeepSeek] = await Promise.all([
      Promise.resolve(this.accountBridge.hasCredential()).catch(() => false),
      this.ownerCtx.secrets.has(VOICE_SECRET_KEY_API_KEY).catch(() => false),
      this.readRawLlmDeepSeekProvider().catch(() => null),
    ])
    const hasLlmDeepSeekKey = Boolean(llmDeepSeek)
    const hasEnvDeepSeekKey = Boolean(this.readEnvDeepSeekApiKey())

    let effectiveAuthKind: VoiceAuthKind | null = null
    if (cfg.authPreference === 'account') {
      effectiveAuthKind = hasAccountToken ? 'account' : null
    } else if (cfg.authPreference === 'api-key') {
      effectiveAuthKind = hasVoiceApiKey
        ? 'api-key-voice'
        : hasLlmDeepSeekKey
          ? 'api-key-llm'
          : hasEnvDeepSeekKey
            ? 'api-key-env'
            : null
    } else {
      effectiveAuthKind = hasAccountToken
        ? 'account'
        : hasVoiceApiKey
          ? 'api-key-voice'
          : hasLlmDeepSeekKey
            ? 'api-key-llm'
            : hasEnvDeepSeekKey
              ? 'api-key-env'
              : null
    }

    return {
      hasAccountToken,
      hasVoiceApiKey,
      hasLlmDeepSeekKey,
      hasEnvDeepSeekKey,
      effectiveAuthKind,
      unavailableReason: effectiveAuthKind === null ? 'sign-in-required' : null,
    }
  }

  private async resolveCredentialForRequest(
    cfg: VoiceConfig
  ): Promise<ResolvedVoiceCredential | null> {
    const fallbackOrigin = cfg.inferenceOrigin ?? VOICE_DEFAULT_INFERENCE_ORIGIN

    const tryAccount = async (): Promise<ResolvedVoiceCredential | null> => {
      const cred = await this.accountBridge.resolveCredential()
      if (!cred) return null
      return {
        authKind: 'account',
        origin: cfg.inferenceOrigin ?? cred.origin ?? VOICE_DEFAULT_INFERENCE_ORIGIN,
        headers: cred.headers,
        revoked: cred.revoked,
        onRejected: cred.onRejected,
        onTransportFailure: cred.onTransportFailure,
      }
    }

    const tryVoiceApiKey = async (): Promise<ResolvedVoiceCredential | null> => {
      const stored = await this.ownerCtx.secrets.get(VOICE_SECRET_KEY_API_KEY)
      if (!stored) return null
      const key = normalizeHttpHeaderSecret(stored)
      return {
        authKind: 'api-key-voice',
        origin: fallbackOrigin,
        headers: { authorization: `Bearer ${key}` },
      }
    }

    const tryLlmApiKey = async (): Promise<ResolvedVoiceCredential | null> => {
      const found = await this.readRawLlmDeepSeekProvider()
      if (!found) return null
      const key = normalizeHttpHeaderSecret(found.apiKey)
      return {
        authKind: 'api-key-llm',
        origin: cfg.inferenceOrigin ?? found.origin,
        headers: { authorization: `Bearer ${key}` },
      }
    }

    const tryEnvApiKey = async (): Promise<ResolvedVoiceCredential | null> => {
      const raw = this.readEnvDeepSeekApiKey()
      if (!raw) return null
      const key = normalizeHttpHeaderSecret(raw)
      return {
        authKind: 'api-key-env',
        origin: fallbackOrigin,
        headers: { authorization: `Bearer ${key}` },
      }
    }

    const order =
      cfg.authPreference === 'account'
        ? [tryAccount]
        : cfg.authPreference === 'api-key'
          ? [tryVoiceApiKey, tryLlmApiKey, tryEnvApiKey]
          : [tryAccount, tryVoiceApiKey, tryLlmApiKey, tryEnvApiKey]

    for (const resolver of order) {
      const resolved = await resolver()
      if (resolved) return resolved
    }
    return null
  }

  private clearSessionWatchdog(runtime: ActiveVoiceSessionRuntime | null | undefined): void {
    if (!runtime?.watchdogTimer) return
    clearTimeout(runtime.watchdogTimer)
    runtime.watchdogTimer = undefined
  }

  private bindDockEscapeShortcut(sessionId: string): void {
    this.unbindDockEscapeShortcut()
    const register = this.ownerCtx.hostDeps.registerVoiceEscapeShortcut
    if (!register) return
    try {
      const ok = register(() => {
        this.cancelSession(sessionId)
      })
      if (ok) {
        this.escapeShortcutBoundSessionId = sessionId
      }
    } catch {
      this.escapeShortcutBoundSessionId = null
    }
  }

  private unbindDockEscapeShortcut(sessionId?: string): void {
    if (sessionId !== undefined && this.escapeShortcutBoundSessionId !== sessionId) return
    if (this.escapeShortcutBoundSessionId === null) return
    this.escapeShortcutBoundSessionId = null
    try {
      this.ownerCtx.hostDeps.unregisterVoiceEscapeShortcut?.()
    } catch {
      // 注销失败静默忽略，避免影响主流程
    }
  }

  private emitEvent<K extends 'voice:state-changed' | 'voice:account-updated' | 'voice:session-updated' | 'voice:command' | 'voice:transcript-delivered'>(
    event: K,
    payload: unknown
  ): void {
    if (this.disposed) return
    ;(this.ownerCtx.emit as (name: string, data: unknown) => void)(event, payload)
    this.gatewayRef.broadcast(event, payload)
  }

  private async emitStateChanged(): Promise<void> {
    if (this.disposed) return
    const seq = ++this.stateEmitSeq
    try {
      const snapshot = await this.getState()
      if (this.disposed || seq !== this.stateEmitSeq) return
      this.emitEvent('voice:state-changed', snapshot)
    } catch {
      // 销毁或重启期间忽略状态推送竞态
    }
  }

  async getConfig(): Promise<VoiceConfig> {
    return this.syncConfig()
  }

  async updateConfig(patch: VoiceConfigPatch): Promise<VoiceConfig> {
    const parsed = VoiceConfigPatchSchema.safeParse(patch)
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid voice configuration patch')
    }
    await this.ownerCtx.configPatch.applyPatch((current) => {
      const nextRaw: Record<string, unknown> = {
        ...normalizeVoiceConfig(current.voice ?? this.config),
      }
      for (const [key, value] of Object.entries(parsed.data)) {
        if (value === undefined) continue
        if (
          (key === 'preferredDeviceId' || key === 'platformOrigin' || key === 'inferenceOrigin') &&
          (value === null || value === '')
        ) {
          delete nextRaw[key]
        } else {
          nextRaw[key] = value
        }
      }
      current.voice = normalizeVoiceConfig(nextRaw)
      return current
    })
    const next = await this.syncConfig()
    await this.emitStateChanged()
    return next
  }

  async getState(): Promise<VoiceStateSnapshot> {
    const cfg = await this.syncConfig()
    const [credentials, account] = await Promise.all([
      this.inspectCredentials(cfg),
      Promise.resolve(this.accountBridge.getState()).catch(() =>
        createEmptyDeepSeekAccountState(cfg.platformOrigin ?? VOICE_DEFAULT_PLATFORM_ORIGIN)
      ),
    ])
    return {
      config: cfg,
      credentials,
      account,
      activeSession: this.activeSession ? { ...this.activeSession.snapshot } : null,
    }
  }

  async setApiKey(apiKey: string): Promise<VoiceStateSnapshot> {
    const normalized = normalizeHttpHeaderSecret(apiKey)
    await this.ownerCtx.secrets.set(VOICE_SECRET_KEY_API_KEY, normalized)
    const seq = ++this.stateEmitSeq
    const snapshot = await this.getState()
    if (!this.disposed && seq === this.stateEmitSeq) {
      this.emitEvent('voice:state-changed', snapshot)
    }
    return snapshot
  }

  async clearApiKey(): Promise<VoiceStateSnapshot> {
    await this.ownerCtx.secrets.delete(VOICE_SECRET_KEY_API_KEY)
    const seq = ++this.stateEmitSeq
    const snapshot = await this.getState()
    if (!this.disposed && seq === this.stateEmitSeq) {
      this.emitEvent('voice:state-changed', snapshot)
    }
    return snapshot
  }

  async beginSession(req: VoiceBeginSessionRequest): Promise<VoiceBeginSessionResult> {
    const parsed = VoiceBeginSessionRequestSchema.safeParse(req)
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid voice session request')
    }
    const cfg = await this.syncConfig()
    if (this.disposed || !cfg.enabled) {
      return {
        allowed: false,
        reason: 'disabled',
        maxDurationSeconds: cfg.maxDurationSeconds,
        maxAudioBytes: VOICE_DEFAULT_MAX_AUDIO_BYTES,
      }
    }
    const creds = await this.inspectCredentials(cfg)
    if (this.disposed) {
      return {
        allowed: false,
        reason: 'disabled',
        maxDurationSeconds: cfg.maxDurationSeconds,
        maxAudioBytes: VOICE_DEFAULT_MAX_AUDIO_BYTES,
      }
    }
    if (!creds.effectiveAuthKind) {
      return {
        allowed: false,
        reason: 'sign-in-required',
        effectiveAuthKind: null,
        maxDurationSeconds: cfg.maxDurationSeconds,
        maxAudioBytes: VOICE_DEFAULT_MAX_AUDIO_BYTES,
      }
    }

    if (this.activeSession) {
      const previous = this.activeSession
      this.activeSession = null
      this.clearSessionWatchdog(previous)
      this.unbindDockEscapeShortcut(previous.snapshot.sessionId)
      previous.abort.abort(new Error('Preempted by a new voice session'))
      this.emitEvent('voice:command', {
        sessionId: previous.snapshot.sessionId,
        targetWindowRole: previous.snapshot.ownerWindowRole,
        action: 'cancel',
      })
    }

    const sessionId = `voice-${crypto.randomUUID()}`
    const ownerWindowRole =
      parsed.data.ownerWindowRole ??
      (parsed.data.source === 'dock'
        ? 'desktop'
        : parsed.data.source === 'agent-composer'
          ? 'agent-home'
          : 'overlay')

    const runtime: ActiveVoiceSessionRuntime = {
      snapshot: {
        sessionId,
        ownerWindowRole,
        ...(parsed.data.ownerDisplayId ? { ownerDisplayId: parsed.data.ownerDisplayId } : {}),
        source: parsed.data.source,
        phase: 'requesting',
        level: 0,
        startedAt: Date.now(),
      },
      abort: new AbortController(),
      transcribing: false,
    }
    this.activeSession = runtime
    const watchdogMs = (cfg.maxDurationSeconds + 30) * 1000
    const watchdog = setTimeout(() => {
      if (this.activeSession === runtime) {
        this.cancelSession(sessionId)
      }
    }, watchdogMs)
    watchdog.unref?.()
    runtime.watchdogTimer = watchdog
    this.lastLevelBroadcastAt = 0
    if (parsed.data.source === 'dock') {
      this.bindDockEscapeShortcut(sessionId)
    }
    this.emitEvent('voice:session-updated', { ...runtime.snapshot })

    return {
      allowed: true,
      sessionId,
      effectiveAuthKind: creds.effectiveAuthKind,
      maxDurationSeconds: cfg.maxDurationSeconds,
      maxAudioBytes: VOICE_DEFAULT_MAX_AUDIO_BYTES,
    }
  }

  reportSessionState(report: VoiceSessionReport): boolean {
    if (!report || typeof report !== 'object') return false
    const active = this.activeSession
    if (!active || active.snapshot.sessionId !== report.sessionId) return false
    if (
      (active.transcribing || active.snapshot.phase === 'transcribing') &&
      (report.phase === 'requesting' || report.phase === 'recording')
    ) {
      return false
    }
    if (report.phase === 'transcribing' || report.phase === 'error' || report.phase === 'idle') {
      this.unbindDockEscapeShortcut(report.sessionId)
    }
    const phaseChanged = active.snapshot.phase !== report.phase
    active.snapshot = {
      ...active.snapshot,
      phase: report.phase,
      level: report.level !== undefined ? clampLevel(report.level) : active.snapshot.level,
      ...(report.errorCode !== undefined ? { errorCode: report.errorCode } : {}),
    }
    const now = Date.now()
    if (phaseChanged || now - this.lastLevelBroadcastAt >= 66) {
      this.lastLevelBroadcastAt = now
      this.emitEvent('voice:session-updated', { ...active.snapshot })
    }
    return true
  }

  async transcribe(req: VoiceTranscribeRequest): Promise<VoiceTranscribeResult> {
    const parsed = VoiceTranscribeRequestSchema.safeParse(req)
    if (!parsed.success) {
      return {
        ok: false,
        code: 'invalid-audio',
        message: parsed.error.issues[0]?.message ?? 'Invalid transcription payload',
      }
    }

    const active = this.activeSession
    if (!active || active.snapshot.sessionId !== parsed.data.sessionId) {
      return {
        ok: false,
        code: 'service-error',
        message: 'Voice session is no longer active',
      }
    }
    if (active.transcribing) {
      return {
        ok: false,
        code: 'service-error',
        message: 'Transcription already in progress for this session',
      }
    }

    const encoded = parsed.data.audioBase64
    if (!isValidBase64Audio(encoded, VOICE_DEFAULT_MAX_AUDIO_BYTES)) {
      return {
        ok: false,
        code: 'invalid-audio',
        message: 'Audio must be canonical base64 PCM16 WAV within size limit',
      }
    }
    const audioBuf = Buffer.from(encoded, 'base64')
    if (audioBuf.toString('base64') !== encoded || audioBuf.byteLength > VOICE_DEFAULT_MAX_AUDIO_BYTES) {
      return {
        ok: false,
        code: 'invalid-audio',
        message: 'Audio must use canonical base64 encoding within size limit',
      }
    }

    active.transcribing = true
    this.unbindDockEscapeShortcut(parsed.data.sessionId)
    const cfg = await this.syncConfig()
    if (this.disposed || this.activeSession !== active || active.abort.signal.aborted) {
      return {
        ok: false,
        code: 'service-error',
        message: 'Transcription cancelled',
      }
    }
    active.snapshot = { ...active.snapshot, phase: 'transcribing', level: 0 }
    this.emitEvent('voice:session-updated', { ...active.snapshot })

    let resolved: ResolvedVoiceCredential | null
    try {
      resolved = await this.resolveCredentialForRequest(cfg)
    } catch (err) {
      if (this.disposed || this.activeSession !== active || active.abort.signal.aborted) {
        return {
          ok: false,
          code: 'service-error',
          message: 'Transcription cancelled',
        }
      }
      const code: SpeechFailureCode =
        err instanceof SpeechTranscriptionError
          ? err.code
          : (err as { code?: unknown } | null)?.code === 'storage'
            ? 'storage'
            : 'service-error'
      this.finishSession(parsed.data.sessionId, 'error', code)
      return {
        ok: false,
        code,
        message: err instanceof Error ? err.message : String(err),
      }
    }

    if (this.disposed || this.activeSession !== active || active.abort.signal.aborted) {
      return {
        ok: false,
        code: 'service-error',
        message: 'Transcription cancelled',
      }
    }

    if (!resolved) {
      this.finishSession(parsed.data.sessionId, 'error', 'sign-in-required')
      return {
        ok: false,
        code: 'sign-in-required',
        message: 'No DeepSeek credential is configured for speech recognition',
      }
    }

    try {
      const result = await this.asrClient.transcribe({
        audio: new Uint8Array(audioBuf.buffer, audioBuf.byteOffset, audioBuf.byteLength),
        authKind: resolved.authKind,
        headers: resolved.headers,
        origin: resolved.origin,
        maxDurationSeconds: cfg.maxDurationSeconds,
        signal: active.abort.signal,
        revoked: resolved.revoked,
        onAccountRejected: async () => {
          await resolved?.onRejected?.()
          await this.emitStateChanged()
        },
        onAccountTransportFailure: resolved.onTransportFailure
          ? async () => {
              const invalid = Boolean(await resolved.onTransportFailure?.())
              if (invalid) await this.emitStateChanged()
              return invalid
            }
          : undefined,
      })
      if (this.activeSession?.snapshot.sessionId === parsed.data.sessionId) {
        this.clearSessionWatchdog(this.activeSession)
        this.activeSession = null
        this.emitEvent('voice:session-updated', null)
      }
      return {
        ok: true,
        text: result.text,
        audioSeconds: result.audioSeconds,
        inferenceSeconds: result.inferenceSeconds,
        authKind: resolved.authKind,
      }
    } catch (err) {
      if (isAbortError(err) || active.abort.signal.aborted) {
        if (this.activeSession?.snapshot.sessionId === parsed.data.sessionId) {
          this.clearSessionWatchdog(this.activeSession)
          this.activeSession = null
          this.emitEvent('voice:session-updated', null)
        }
        return {
          ok: false,
          code: 'service-error',
          message: 'Transcription cancelled',
          authKind: resolved.authKind,
        }
      }
      const code: SpeechFailureCode =
        err instanceof SpeechTranscriptionError ? err.code : 'service-error'
      this.finishSession(parsed.data.sessionId, 'error', code)
      // 严格禁止在失败（包括 401）时静默切换至另一凭据轨道重发扣费
      return {
        ok: false,
        code,
        message: err instanceof Error ? err.message : String(err),
        authKind: resolved.authKind,
      }
    }
  }

  private finishSession(sessionId: string, phase: 'error', errorCode: SpeechFailureCode): void {
    if (this.activeSession?.snapshot.sessionId !== sessionId) return
    this.clearSessionWatchdog(this.activeSession)
    this.unbindDockEscapeShortcut(sessionId)
    this.activeSession.snapshot = {
      ...this.activeSession.snapshot,
      phase,
      level: 0,
      errorCode,
    }
    this.emitEvent('voice:session-updated', { ...this.activeSession.snapshot })
    this.activeSession = null
  }

  cancelSession(sessionId: string): boolean {
    const active = this.activeSession
    if (!active || active.snapshot.sessionId !== sessionId) return false
    this.activeSession = null
    this.clearSessionWatchdog(active)
    this.unbindDockEscapeShortcut(sessionId)
    active.abort.abort(new Error('Voice session cancelled'))
    this.emitEvent('voice:command', {
      sessionId,
      targetWindowRole: active.snapshot.ownerWindowRole,
      action: 'cancel',
    })
    this.emitEvent('voice:session-updated', null)
    return true
  }

  async deliverTranscript(req: VoiceDeliverRequest): Promise<VoiceDeliverResult> {
    const parsed = VoiceDeliverRequestSchema.safeParse(req)
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0]?.message ?? 'Invalid transcript delivery request')
    }
    const text = parsed.data.text
    if (!text) return { deliveredTo: 'none' }
    const cfg = await this.syncConfig()

    const canUseActiveAgentComposer = Boolean(
      this.ownerCtx.hostDeps.canDeliverToActiveAgentComposer?.()
    )
    const preferredTarget =
      parsed.data.target ??
      (parsed.data.source === 'agent-composer'
        ? 'agent-composer'
        : parsed.data.source === 'launchpad-dock'
          ? 'launchpad'
          : parsed.data.source === 'dock'
            ? cfg.dockDeliveryMode === 'active-target' && canUseActiveAgentComposer
              ? 'agent-composer'
              : 'launcher'
            : 'launcher')

    if (preferredTarget === 'launcher') {
      const nonce = ++this.deliveryNonce + Date.now()
      this.ownerCtx.hostDeps.toggleOverlayView?.('launcher', {
        initialQuery: text,
        skipAutoListen: true,
        nonce,
      })
      this.emitEvent('voice:transcript-delivered', {
        sessionId: parsed.data.sessionId,
        target: 'launcher',
        text,
      })
      return { deliveredTo: 'launcher' }
    }

    this.emitEvent('voice:transcript-delivered', {
      sessionId: parsed.data.sessionId,
      target: preferredTarget,
      text,
    })
    return { deliveredTo: preferredTarget }
  }

  async accountStartSignIn(): Promise<DeepSeekAccountState> {
    await this.syncConfig()
    if (!this.accountBridge.startSignIn) {
      throw new Error('DeepSeek account sign-in is not available in this bridge')
    }
    const state = await this.accountBridge.startSignIn()
    this.emitEvent('voice:account-updated', state)
    await this.emitStateChanged()
    return state
  }

  async accountCancelSignIn(attemptId: string): Promise<DeepSeekAccountState> {
    await this.syncConfig()
    if (!this.accountBridge.cancelSignIn) {
      return this.accountBridge.getState()
    }
    const state = await this.accountBridge.cancelSignIn(attemptId)
    this.emitEvent('voice:account-updated', state)
    await this.emitStateChanged()
    return state
  }

  async accountSignOut(): Promise<DeepSeekAccountState> {
    await this.syncConfig()
    if (!this.accountBridge.signOut) {
      return this.accountBridge.getState()
    }
    const state = await this.accountBridge.signOut()
    this.emitEvent('voice:account-updated', state)
    await this.emitStateChanged()
    return state
  }

  async accountRefreshProfile(): Promise<DeepSeekAccountState> {
    await this.syncConfig()
    if (!this.accountBridge.refreshProfile) {
      return this.accountBridge.getState()
    }
    const state = await this.accountBridge.refreshProfile()
    this.emitEvent('voice:account-updated', state)
    await this.emitStateChanged()
    return state
  }

  forceCancelAll(): void {
    const active = this.activeSession
    this.activeSession = null
    this.clearSessionWatchdog(active)
    this.unbindDockEscapeShortcut()
    if (active) {
      active.abort.abort(new Error('Voice service force-cancelled'))
      this.emitEvent('voice:command', {
        sessionId: active.snapshot.sessionId,
        targetWindowRole: active.snapshot.ownerWindowRole,
        action: 'cancel',
      })
      this.emitEvent('voice:session-updated', null)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.forceCancelAll()
    this.disposed = true
    this.accountBridge.dispose?.()
  }
}
