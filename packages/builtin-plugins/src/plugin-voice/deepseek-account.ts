import crypto from 'node:crypto'
import http, { type ServerResponse } from 'node:http'
import os from 'node:os'
import { promises as streamPromises } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { SecretStoreServiceContract } from '@superagent/host-kernel'
import {
  DeepSeekAuthExchangeBizDataSchema,
  DeepSeekAuthInitBizDataSchema,
  DeepSeekPlatformEnvelopeSchema,
  DeepSeekPlatformUnauthorizedSchema,
  DeepSeekUserCurrentBizDataSchema,
  DeepSeekUserSummaryBizDataSchema,
  VOICE_DEFAULT_INFERENCE_ORIGIN,
  VOICE_DEFAULT_PLATFORM_ORIGIN,
  VOICE_MAX_RESPONSE_BYTES,
  VOICE_REQUEST_TIMEOUT_MS,
  VOICE_SECRET_KEY_ACCOUNT,
  VOICE_SECRET_KEY_DEVICE_ID,
  createEmptyDeepSeekAccountState,
  isSafeVoiceOrigin,
  type DeepSeekAccountAttemptView,
  type DeepSeekAccountProfileView,
  type DeepSeekAccountState,
  type DeepSeekAccountWalletView,
} from '@superagent/shared'
import type { VoiceAccountBridge, VoiceAccountCredentialResolution } from './host'

export const ACCOUNT_TOKEN_HEADER = 'x-dsh-auth-token'
export const DSH_DEFAULT_CLIENT_VERSION = '0.3.0-rc.2'
export const PLATFORM_MAX_RESPONSE_BYTES = VOICE_MAX_RESPONSE_BYTES // 65_536 B

const DEFAULT_ATTEMPT_TIMEOUT_MS = 600_000
const DEFAULT_LOGOUT_MAX_RETRIES = 5
const DEFAULT_LOGOUT_RETRY_DELAY_MS = 1_000
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const TOKEN_SAFE_RE = /^[\x21-\x7e]+$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type PlatformAuthErrorCode = 'no-response' | 'network' | 'protocol' | 'expired' | 'storage'
export type DesktopClientPlatform = 'darwin' | 'win32' | 'linux' | null

export class PlatformAuthError extends Error {
  constructor(readonly code: PlatformAuthErrorCode) {
    super(`account: ${code}`)
    this.name = 'PlatformAuthError'
  }
}

export class AccountUnauthorizedError extends PlatformAuthError {
  constructor() {
    super('expired')
    this.name = 'AccountUnauthorizedError'
  }
}

export function mapDesktopPlatform(platformValue: string = process.platform): DesktopClientPlatform {
  if (platformValue === 'darwin' || platformValue === 'win32' || platformValue === 'linux') {
    return platformValue
  }
  return null
}

export function buildClientIdentityHeaders(
  platformValue: DesktopClientPlatform,
  version: string = DSH_DEFAULT_CLIENT_VERSION
): Record<string, string> {
  const mapped =
    platformValue === 'darwin'
      ? 'desktop-mac'
      : platformValue === 'win32'
        ? 'desktop-win'
        : platformValue === 'linux'
          ? 'desktop-linux'
          : 'web'
  return {
    'x-client-platform': mapped,
    'x-client-version': version,
  }
}

export function platformWireLocale(locale: string): 'zh_CN' | 'en_US' {
  return locale.toLowerCase().split(/[-_]/)[0] === 'zh' ? 'zh_CN' : 'en_US'
}

/** 东正西负的 UTC 偏移秒数，与 dsh client-metadata 协议一致。 */
export function getTimezoneOffsetSeconds(date: Date = new Date()): number {
  const seconds = -date.getTimezoneOffset() * 60
  return seconds === 0 ? 0 : seconds
}

export function buildPlatformClientHeaders(input: {
  platform: DesktopClientPlatform
  version?: string
  locale: string
  timezoneOffsetSeconds?: number
}): Record<string, string> {
  const offset = input.timezoneOffsetSeconds ?? getTimezoneOffsetSeconds()
  return {
    'x-client-bundle-id': '',
    ...buildClientIdentityHeaders(input.platform, input.version ?? DSH_DEFAULT_CLIENT_VERSION),
    'x-client-locale': platformWireLocale(input.locale),
    'x-client-timezone-offset': String(offset === 0 ? 0 : offset),
  }
}

export function validateBrowserDestination(
  value: string,
  origin: string,
  expectedPath: '/dsh/authorize' | '/dsh/authorized',
  rewriteOrigin = false
): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new PlatformAuthError('protocol')
  }
  const allowedOrigin = url.origin === origin || (rewriteOrigin && url.protocol === 'https:')
  if (
    !allowedOrigin ||
    url.pathname !== expectedPath ||
    url.username ||
    url.password ||
    url.hash
  ) {
    throw new PlatformAuthError('protocol')
  }
  return rewriteOrigin ? `${origin}${url.pathname}${url.search}` : url.href
}

export function projectAccountProfile(raw: unknown): DeepSeekAccountProfileView {
  const parsed = DeepSeekUserCurrentBizDataSchema.safeParse(raw)
  if (!parsed.success) {
    throw new PlatformAuthError('protocol')
  }
  const { id, email, mobile, mobile_number: mobileNumber, id_profile: identity } = parsed.data
  return {
    id: id ?? null,
    name: identity?.name || null,
    contact: mobile || mobileNumber || email || null,
    avatarUrl: identity?.picture || null,
  }
}

export function parseUserSummaryWallets(raw: unknown): {
  balances: DeepSeekAccountWalletView[]
  bonusBalances: DeepSeekAccountWalletView[]
} {
  const parsed = DeepSeekUserSummaryBizDataSchema.safeParse(raw)
  if (!parsed.success) {
    throw new PlatformAuthError('protocol')
  }
  return {
    balances: parsed.data.normal_wallets.map((w) => ({
      currency: w.currency,
      balance: w.balance,
    })),
    bonusBalances: parsed.data.bonus_wallets.map((w) => ({
      currency: w.currency,
      balance: w.balance,
    })),
  }
}

function isCallerCancelled(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason
  return signal.aborted && !(reason instanceof Error && reason.name === 'TimeoutError')
}

export async function requestPlatformJson(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
  fetchImpl: typeof fetch = globalThis.fetch
): Promise<unknown> {
  const hasToken = new Headers(init.headers).has(ACCOUNT_TOKEN_HEADER)
  let response: Response
  try {
    response = await fetchImpl(url, { ...init, redirect: 'error', signal })
  } catch {
    throw new PlatformAuthError('no-response')
  }

  if (response.status === 401 && hasToken) {
    await response.body?.cancel().catch(() => undefined)
    throw new AccountUnauthorizedError()
  }

  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined)
    throw new PlatformAuthError('network')
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      totalBytes += next.value.byteLength
      if (totalBytes > PLATFORM_MAX_RESPONSE_BYTES) {
        throw new PlatformAuthError('protocol')
      }
      chunks.push(next.value)
    }
    const rawText = Buffer.concat(chunks).toString('utf8')
    let payload: unknown
    try {
      payload = JSON.parse(rawText)
    } catch {
      throw new PlatformAuthError('protocol')
    }

    if (hasToken && DeepSeekPlatformUnauthorizedSchema.safeParse(payload).success) {
      throw new AccountUnauthorizedError()
    }

    const envelope = DeepSeekPlatformEnvelopeSchema.safeParse(payload)
    if (!envelope.success) {
      throw new PlatformAuthError('protocol')
    }
    if (envelope.data.data.biz_code !== 0) {
      throw new PlatformAuthError('protocol')
    }
    return envelope.data.data.biz_data
  } catch (err) {
    if (err instanceof PlatformAuthError) throw err
    if (isCallerCancelled(signal)) throw new PlatformAuthError('no-response')
    throw new PlatformAuthError('protocol')
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

interface StoredAccountGrant {
  version: 1
  token: string
  issuer: string
  generation: number
}

interface ActiveAttemptRuntime {
  view: DeepSeekAccountAttemptView
  platformOrigin: string
  controller: AbortController
  done: Promise<void>
  locale: 'zh_CN' | 'en_US'
  clientHeaders: Record<string, string>
  callbackRes?: ServerResponse
  completionUrl?: string
  server?: http.Server
  committed: boolean
}

export interface DeepSeekAccountClientOptions {
  secrets: SecretStoreServiceContract
  getPlatformOrigin?: () => string
  getInferenceOrigin?: () => string
  getLocale?: () => string
  openExternal?: (url: string) => Promise<boolean>
  onStateChanged?: (state: DeepSeekAccountState) => void
  desktopPlatform?: DesktopClientPlatform
  clientVersion?: string
  fetchImpl?: typeof fetch
  requestTimeoutMs?: number
  attemptTimeoutMs?: number
  logoutMaxRetries?: number
  logoutRetryDelayMs?: number
  rewriteBrowserOrigin?: boolean
}

function assertSafeAccountOrigin(
  raw: string,
  errorCode: PlatformAuthErrorCode = 'protocol'
): string {
  if (!isSafeVoiceOrigin(raw)) {
    throw new PlatformAuthError(errorCode)
  }
  return new URL(raw.trim()).origin
}

function parseStoredGrant(raw: string | null): StoredAccountGrant | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed.version !== 1 ||
      typeof parsed.token !== 'string' ||
      !TOKEN_SAFE_RE.test(parsed.token) ||
      typeof parsed.issuer !== 'string' ||
      typeof parsed.generation !== 'number' ||
      !Number.isSafeInteger(parsed.generation) ||
      parsed.generation < 0
    ) {
      throw new PlatformAuthError('storage')
    }
    const issuer = assertSafeAccountOrigin(parsed.issuer, 'storage')
    return {
      version: 1,
      token: parsed.token,
      issuer,
      generation: parsed.generation,
    }
  } catch (err) {
    if (err instanceof PlatformAuthError) throw err
    throw new PlatformAuthError('storage')
  }
}

function closeHttpServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase())
}

function deviceOsVersion(): string {
  return `${os.platform()} ${os.release()}`
}

export class DeepSeekAccountClient implements VoiceAccountBridge {
  private readonly secrets: SecretStoreServiceContract
  private readonly getPlatformOriginFn: () => string
  private readonly getInferenceOriginFn: () => string
  private readonly getLocaleFn: () => string
  private readonly openExternalFn: ((url: string) => Promise<boolean>) | undefined
  private readonly onStateChangedFn: ((state: DeepSeekAccountState) => void) | undefined
  private readonly desktopPlatform: DesktopClientPlatform
  private readonly clientVersion: string
  private readonly fetchImpl: typeof fetch
  private readonly requestTimeoutMs: number
  private readonly attemptTimeoutMs: number
  private readonly logoutMaxRetries: number
  private readonly logoutRetryDelayMs: number
  private readonly rewriteBrowserOrigin: boolean

  private readonly lifetime = new AbortController()
  private readonly backgroundTasks = new Set<Promise<void>>()
  private readonly pendingExpirations = new Map<string, Promise<void>>()

  private signedOut = new AbortController()
  private detailsEpoch = 0
  private emitSeq = 0
  private nextGeneration = 1
  private attempt: ActiveAttemptRuntime | null = null
  private removing: Promise<DeepSeekAccountState> | null = null
  private disposed = false

  private cachedProfile: {
    token: string
    generation: number
    profile: DeepSeekAccountProfileView
  } | null = null
  private cachedWallets: {
    token: string
    generation: number
    balances: DeepSeekAccountWalletView[]
    bonusBalances: DeepSeekAccountWalletView[]
  } | null = null

  constructor(options: DeepSeekAccountClientOptions) {
    this.secrets = options.secrets
    this.getPlatformOriginFn = options.getPlatformOrigin ?? (() => VOICE_DEFAULT_PLATFORM_ORIGIN)
    this.getInferenceOriginFn = options.getInferenceOrigin ?? (() => VOICE_DEFAULT_INFERENCE_ORIGIN)
    this.getLocaleFn = options.getLocale ?? (() => 'zh-CN')
    this.openExternalFn = options.openExternal
    this.onStateChangedFn = options.onStateChanged
    this.desktopPlatform =
      options.desktopPlatform === undefined ? mapDesktopPlatform() : options.desktopPlatform
    this.clientVersion = options.clientVersion ?? DSH_DEFAULT_CLIENT_VERSION
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.requestTimeoutMs = options.requestTimeoutMs ?? VOICE_REQUEST_TIMEOUT_MS
    this.attemptTimeoutMs = options.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS
    this.logoutMaxRetries = Math.max(0, Math.min(5, options.logoutMaxRetries ?? DEFAULT_LOGOUT_MAX_RETRIES))
    this.logoutRetryDelayMs = Math.max(1, options.logoutRetryDelayMs ?? DEFAULT_LOGOUT_RETRY_DELAY_MS)
    this.rewriteBrowserOrigin = Boolean(options.rewriteBrowserOrigin)
  }

  private getPlatformOrigin(): string {
    return assertSafeAccountOrigin(this.getPlatformOriginFn(), 'protocol')
  }

  private getInferenceOrigin(): string {
    return assertSafeAccountOrigin(this.getInferenceOriginFn(), 'protocol')
  }

  private makeClientHeaders(locale?: string): Record<string, string> {
    return buildPlatformClientHeaders({
      platform: this.desktopPlatform,
      version: this.clientVersion,
      locale: locale ?? this.getLocaleFn(),
    })
  }

  private async readStoredGrant(): Promise<StoredAccountGrant | null> {
    const raw = await this.secrets.get(VOICE_SECRET_KEY_ACCOUNT)
    const grant = parseStoredGrant(raw)
    if (grant && grant.generation >= this.nextGeneration) {
      this.nextGeneration = grant.generation + 1
    }
    return grant
  }

  private async readCurrentMatchingGrant(): Promise<StoredAccountGrant | null> {
    if (this.disposed) return null
    let grant: StoredAccountGrant | null
    try {
      grant = await this.readStoredGrant()
    } catch {
      return null
    }
    if (!grant) return null
    if (grant.issuer !== this.getPlatformOrigin()) return null
    return grant
  }

  private clearCachedDetails(): void {
    this.cachedProfile = null
    this.cachedWallets = null
    this.detailsEpoch += 1
  }

  private notifyStateChanged(): void {
    if (this.disposed || !this.onStateChangedFn) return
    const seq = ++this.emitSeq
    void this.getState()
      .then((snapshot) => {
        if (!this.disposed && seq === this.emitSeq) {
          this.onStateChangedFn?.(snapshot)
        }
      })
      .catch(() => undefined)
  }

  async onPlatformOriginChanged(nextOrigin: string): Promise<void> {
    if (this.disposed) return
    const normalizedNext = assertSafeAccountOrigin(nextOrigin, 'protocol')
    const active = this.attempt
    if (!active || active.platformOrigin === normalizedNext) return
    if (['initializing', 'waiting-browser', 'exchanging'].includes(active.view.phase)) {
      await this.cancelSignIn(active.view.id)
    } else if (active.view.phase !== 'committing' && this.attempt === active) {
      this.attempt = null
    }
    this.notifyStateChanged()
  }

  private updateAttempt(attempt: ActiveAttemptRuntime, patch: Partial<DeepSeekAccountAttemptView>): void {
    attempt.view = { ...attempt.view, ...patch }
    this.notifyStateChanged()
  }

  private publishSignedOut(): void {
    const prev = this.signedOut
    this.signedOut = new AbortController()
    prev.abort()
  }

  async getState(): Promise<DeepSeekAccountState> {
    const origin = this.getPlatformOrigin()
    const base = createEmptyDeepSeekAccountState(origin)
    const stored = await this.readCurrentMatchingGrant()
    const attempt =
      this.attempt && this.attempt.platformOrigin === origin ? this.attempt.view : null
    if (!stored) {
      return {
        ...base,
        status: 'signed-out',
        attempt: attempt?.phase === 'succeeded' ? null : attempt,
      }
    }
    const profile =
      this.cachedProfile &&
      this.cachedProfile.token === stored.token &&
      this.cachedProfile.generation === stored.generation
        ? this.cachedProfile.profile
        : null
    const wallets =
      this.cachedWallets &&
      this.cachedWallets.token === stored.token &&
      this.cachedWallets.generation === stored.generation
        ? this.cachedWallets
        : null
    return {
      ...base,
      status: 'signed-in',
      attempt,
      profile,
      balances: wallets ? wallets.balances.map((w) => ({ ...w })) : [],
      bonusBalances: wallets ? wallets.bonusBalances.map((w) => ({ ...w })) : [],
    }
  }

  async hasCredential(): Promise<boolean> {
    if (this.disposed || this.removing !== null) return false
    const stored = await this.readCurrentMatchingGrant()
    if (!stored) return false
    const inferenceOrigin = this.getInferenceOrigin()
    if (inferenceOrigin === VOICE_DEFAULT_INFERENCE_ORIGIN) {
      if (isLoopbackHost(new URL(stored.issuer).hostname)) return false
    } else if (stored.issuer !== this.getPlatformOrigin()) {
      return false
    }
    return true
  }

  async resolveCredential(): Promise<VoiceAccountCredentialResolution | null> {
    if (this.disposed || this.removing !== null) return null
    const revoked = this.signedOut.signal
    const stored = await this.readCurrentMatchingGrant()
    if (!stored) return null
    const inferenceOrigin = this.getInferenceOrigin()
    if (inferenceOrigin === VOICE_DEFAULT_INFERENCE_ORIGIN) {
      if (isLoopbackHost(new URL(stored.issuer).hostname)) return null
    }

    const identityHeaders = buildClientIdentityHeaders(this.desktopPlatform, this.clientVersion)
    const headers: Readonly<Record<string, string>> = {
      ...identityHeaders,
      [ACCOUNT_TOKEN_HEADER]: stored.token,
    }
    const capturedToken = stored.token
    const capturedGeneration = stored.generation
    const capturedIssuer = stored.issuer

    return {
      origin: inferenceOrigin,
      headers,
      revoked,
      onRejected: async () => {
        await this.rejectToken(capturedToken, capturedGeneration)
      },
      onTransportFailure: async () => {
        if (this.disposed) return false
        try {
          const probeSignal = AbortSignal.any([
            this.lifetime.signal,
            revoked,
            AbortSignal.timeout(this.requestTimeoutMs),
          ])
          await requestPlatformJson(
            `${capturedIssuer}/auth-api/v0/users/current`,
            {
              method: 'GET',
              headers: {
                ...this.makeClientHeaders(),
                [ACCOUNT_TOKEN_HEADER]: capturedToken,
              },
            },
            probeSignal,
            this.fetchImpl
          )
          return false
        } catch (err) {
          if (err instanceof AccountUnauthorizedError) {
            await this.rejectToken(capturedToken, capturedGeneration)
            return true
          }
          return false
        }
      },
    }
  }

  async rejectToken(token: string, generation: number): Promise<void> {
    const dedupeKey = `${generation}:${token}`
    const existing = this.pendingExpirations.get(dedupeKey)
    if (existing) {
      await existing
      return
    }
    const task = (async () => {
      if (this.disposed) return
      let current: StoredAccountGrant | null
      try {
        current = await this.readStoredGrant()
      } catch {
        return
      }
      if (!current || current.token !== token || current.generation !== generation) {
        return
      }
      try {
        await this.secrets.delete(VOICE_SECRET_KEY_ACCOUNT)
      } catch {
        return
      }
      this.clearCachedDetails()
      if (this.attempt?.view.phase === 'succeeded') {
        this.attempt = null
      }
      this.publishSignedOut()
      this.notifyStateChanged()
    })().finally(() => {
      this.pendingExpirations.delete(dedupeKey)
    })
    this.pendingExpirations.set(dedupeKey, task)
    await task
  }

  async startSignIn(): Promise<DeepSeekAccountState> {
    if (this.removing !== null) {
      await this.removing
    }
    if (this.disposed) {
      throw new PlatformAuthError('protocol')
    }
    const currentOrigin = this.getPlatformOrigin()
    if (
      this.attempt &&
      ['initializing', 'waiting-browser', 'exchanging', 'committing'].includes(
        this.attempt.view.phase
      )
    ) {
      if (this.attempt.platformOrigin === currentOrigin) {
        return this.getState()
      }
      if (this.attempt.view.phase !== 'committing') {
        await this.cancelSignIn(this.attempt.view.id)
      } else {
        await this.attempt.done
      }
      if (this.disposed) throw new PlatformAuthError('protocol')
    }
    const previous = this.attempt
    if (previous) {
      await previous.done
      if (this.disposed) throw new PlatformAuthError('protocol')
      if (this.attempt && this.attempt !== previous) return this.getState()
    }

    const locale = platformWireLocale(this.getLocaleFn())
    const attempt: ActiveAttemptRuntime = {
      view: {
        id: crypto.randomUUID(),
        phase: 'initializing',
      },
      platformOrigin: currentOrigin,
      controller: new AbortController(),
      done: Promise.resolve(),
      locale,
      clientHeaders: this.makeClientHeaders(locale),
      committed: false,
    }
    this.attempt = attempt
    attempt.done = this.runAttempt(attempt).finally(() => {
      if (this.attempt === attempt && attempt.view.phase === 'cancelled') {
        // 保留终态快照供 UI 展示，下一次 startSignIn 会替换
      }
    })
    this.notifyStateChanged()
    return this.getState()
  }

  private async runAttempt(attempt: ActiveAttemptRuntime): Promise<void> {
    const platformOrigin = attempt.platformOrigin
    const verifier = crypto.randomBytes(32).toString('base64url')
    const state = crypto.randomBytes(32).toString('base64url')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    const deadline = new AbortController()
    let expiresAt = Date.now() + this.attemptTimeoutMs
    const signal = AbortSignal.any([this.lifetime.signal, attempt.controller.signal, deadline.signal])
    let timer = setTimeout(() => deadline.abort(), this.attemptTimeoutMs)
    let authorizeId: string | undefined

    let resolveCode!: (code: string) => void
    let rejectCode!: (err: unknown) => void
    const codePromise = new Promise<string>((resolve, reject) => {
      resolveCode = resolve
      rejectCode = reject
    })
    void codePromise.catch(() => undefined)

    const onAbort = (): void => {
      rejectCode(new PlatformAuthError('expired'))
    }
    signal.addEventListener('abort', onAbort, { once: true })

    let server: http.Server | undefined
    try {
      server = http.createServer((req, res) => {
        if (!callbackOrigin) {
          res.writeHead(400, { 'cache-control': 'no-store' }).end()
          return
        }
        let receivedOrigin: URL
        try {
          receivedOrigin = new URL(`http://${req.headers.host ?? ''}`)
        } catch {
          res.writeHead(400, { 'cache-control': 'no-store' }).end()
          return
        }
        if (receivedOrigin.href !== callbackOrigin.href) {
          res.writeHead(400, { 'cache-control': 'no-store' }).end()
          return
        }
        let url: URL
        try {
          url = new URL(req.url ?? '/', callbackOrigin)
        } catch {
          res.writeHead(400, { 'cache-control': 'no-store' }).end()
          return
        }
        if (url.origin !== callbackOrigin.origin || url.pathname !== '/oauth/callback') {
          res.writeHead(404, { 'cache-control': 'no-store' }).end()
          return
        }
        const receivedCode = url.searchParams.get('code')
        const receivedState = url.searchParams.get('state') ?? ''
        const stateMatches =
          Buffer.byteLength(receivedState) === Buffer.byteLength(state) &&
          crypto.timingSafeEqual(Buffer.from(receivedState), Buffer.from(state))
        if (
          req.method !== 'GET' ||
          !stateMatches ||
          !receivedCode ||
          url.searchParams.getAll('state').length !== 1 ||
          url.searchParams.getAll('code').length !== 1
        ) {
          res.writeHead(400, { 'cache-control': 'no-store' }).end()
          return
        }
        if (
          signal.aborted ||
          attempt.callbackRes !== undefined ||
          attempt.view.phase !== 'waiting-browser'
        ) {
          res.writeHead(410, { 'cache-control': 'no-store' }).end()
          return
        }
        attempt.callbackRes = res
        resolveCode(receivedCode)
      })
      attempt.server = server

      let callbackOrigin: URL | undefined
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject)
        server!.listen(0, '127.0.0.1', () => {
          server!.off('error', reject)
          resolve()
        })
      })
      const addr = server.address()
      if (!addr || typeof addr === 'string' || addr.port === 0) {
        throw new PlatformAuthError('protocol')
      }
      callbackOrigin = new URL(`http://127.0.0.1:${addr.port}`)
      const redirectUri = `${callbackOrigin.origin}/oauth/callback`

      signal.throwIfAborted()
      const initPayload = await requestPlatformJson(
        `${platformOrigin}/auth-api/v0/dsh/auth_init`,
        {
          method: 'POST',
          headers: { ...attempt.clientHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state,
            redirect_uri: redirectUri,
            locale: attempt.locale,
            login_source: 'desktop',
          }),
        },
        AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)]),
        this.fetchImpl
      )
      const initParsed = DeepSeekAuthInitBizDataSchema.safeParse(initPayload)
      if (!initParsed.success) {
        throw new PlatformAuthError('protocol')
      }
      const authorizeUrl = validateBrowserDestination(
        initParsed.data.authorize_url,
        platformOrigin,
        '/dsh/authorize',
        this.rewriteBrowserOrigin
      )
      authorizeId = initParsed.data.authorize_id
      signal.throwIfAborted()

      const now = Date.now()
      expiresAt = Math.min(expiresAt, now + initParsed.data.expires_in * 1000)
      const remainingMs = expiresAt - now
      if (remainingMs <= 0) {
        deadline.abort()
        signal.throwIfAborted()
      }
      clearTimeout(timer)
      timer = setTimeout(() => deadline.abort(), remainingMs)
      this.updateAttempt(attempt, { phase: 'waiting-browser', expiresAt })

      if (this.openExternalFn) {
        let opened = false
        try {
          opened = Boolean(await this.openExternalFn(authorizeUrl))
        } catch {
          opened = false
        }
        if (!opened) {
          if (authorizeId !== undefined && !attempt.committed && !this.disposed) {
            this.scheduleAuthCancel(platformOrigin, authorizeId, verifier, attempt.clientHeaders)
            authorizeId = undefined
          }
          throw new PlatformAuthError('network')
        }
      }

      const receivedCode = await codePromise
      signal.throwIfAborted()
      this.updateAttempt(attempt, { phase: 'exchanging' })

      const deviceId = await this.getOrCreateDeviceId()
      const exchangePayload = await requestPlatformJson(
        `${platformOrigin}/auth-api/v0/dsh/auth_exchange`,
        {
          method: 'POST',
          headers: { ...attempt.clientHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            code: receivedCode,
            code_verifier: verifier,
            redirect_uri: redirectUri,
            device_id: deviceId,
            device_model: `${os.platform()}-${os.arch()}`,
            os_version: deviceOsVersion(),
          }),
        },
        AbortSignal.any([signal, AbortSignal.timeout(this.requestTimeoutMs)]),
        this.fetchImpl
      )
      const exchangeParsed = DeepSeekAuthExchangeBizDataSchema.safeParse(exchangePayload)
      if (!exchangeParsed.success) {
        throw new PlatformAuthError('protocol')
      }
      const completionUrl = new URL(
        validateBrowserDestination(
          exchangeParsed.data.authorized_url,
          platformOrigin,
          '/dsh/authorized',
          this.rewriteBrowserOrigin
        )
      )
      completionUrl.searchParams.set('login_source', 'desktop')
      attempt.completionUrl = completionUrl.href

      if (Date.now() >= expiresAt) {
        deadline.abort()
      }
      signal.throwIfAborted()

      let initialProfile: DeepSeekAccountProfileView | null = null
      if (exchangeParsed.data.user != null) {
        try {
          initialProfile = projectAccountProfile(exchangeParsed.data.user)
        } catch {
          initialProfile = null
        }
      }

      this.updateAttempt(attempt, { phase: 'committing' })
      clearTimeout(timer)
      const generation = this.nextGeneration++
      const grantRecord: StoredAccountGrant = {
        version: 1,
        token: exchangeParsed.data.token,
        issuer: platformOrigin,
        generation,
      }
      try {
        await this.secrets.set(VOICE_SECRET_KEY_ACCOUNT, JSON.stringify(grantRecord))
      } catch {
        throw new PlatformAuthError('storage')
      }
      attempt.committed = true
      this.clearCachedDetails()
      if (initialProfile) {
        this.cachedProfile = {
          token: grantRecord.token,
          generation: grantRecord.generation,
          profile: initialProfile,
        }
      }
      this.publishSignedOut()
      this.updateAttempt(attempt, { phase: 'succeeded', errorCode: undefined })

      if (attempt.callbackRes && !attempt.callbackRes.writableEnded) {
        attempt.callbackRes
          .writeHead(302, {
            location: attempt.completionUrl,
            'cache-control': 'no-store',
          })
          .end()
      }
    } catch (err) {
      if (deadline.signal.aborted) {
        this.updateAttempt(attempt, { phase: 'expired', errorCode: 'expired' })
      } else if (attempt.controller.signal.aborted || this.lifetime.signal.aborted) {
        this.updateAttempt(attempt, { phase: 'cancelled', errorCode: undefined })
      } else {
        const code = err instanceof PlatformAuthError ? err.code : 'protocol'
        this.updateAttempt(attempt, {
          phase: code === 'expired' ? 'expired' : 'failed',
          errorCode: code,
        })
      }
      if (attempt.callbackRes && !attempt.callbackRes.writableEnded) {
        attempt.callbackRes.writeHead(204, { 'cache-control': 'no-store' }).end()
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (
        signal.aborted &&
        authorizeId !== undefined &&
        !attempt.committed &&
        !this.disposed
      ) {
        this.scheduleAuthCancel(platformOrigin, authorizeId, verifier, attempt.clientHeaders)
      }
      // 先等待响应完全刷出再关闭连接，防止提前 TCP RST 截断浏览器 302/204
      if (attempt.callbackRes) {
        await streamPromises.finished(attempt.callbackRes, { cleanup: true }).catch(() => undefined)
      }
      if (server) {
        await closeHttpServer(server)
      }
      attempt.server = undefined
    }
  }

  private async getOrCreateDeviceId(): Promise<string> {
    try {
      const existing = await this.secrets.get(VOICE_SECRET_KEY_DEVICE_ID)
      if (existing) {
        const parsed = JSON.parse(existing) as { id?: unknown }
        if (typeof parsed.id === 'string' && UUID_RE.test(parsed.id)) {
          return parsed.id
        }
      }
      const created = crypto.randomUUID()
      await this.secrets.set(VOICE_SECRET_KEY_DEVICE_ID, JSON.stringify({ id: created }))
      return created
    } catch {
      throw new PlatformAuthError('storage')
    }
  }

  private scheduleAuthCancel(
    platformOrigin: string,
    authorizeId: string,
    codeVerifier: string,
    headers: Record<string, string>
  ): void {
    const task = requestPlatformJson(
      `${platformOrigin}/auth-api/v0/dsh/auth_cancel`,
      {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ authorize_id: authorizeId, code_verifier: codeVerifier }),
      },
      AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.requestTimeoutMs)]),
      this.fetchImpl
    )
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        this.backgroundTasks.delete(task)
      })
    this.backgroundTasks.add(task)
  }

  async cancelSignIn(attemptId: string): Promise<DeepSeekAccountState> {
    const attempt = this.attempt
    if (attempt && attempt.view.id === attemptId) {
      if (attempt.view.phase !== 'committing' && attempt.view.phase !== 'succeeded') {
        attempt.controller.abort()
      }
      await attempt.done
    }
    return this.getState()
  }

  async signOut(): Promise<DeepSeekAccountState> {
    if (this.removing !== null) {
      return this.removing
    }
    this.removing = (async () => {
      if (this.disposed) {
        throw new PlatformAuthError('protocol')
      }
      if (this.attempt) {
        await this.cancelSignIn(this.attempt.view.id)
      }
      let stored: StoredAccountGrant | null = null
      let corruptStored = false
      try {
        stored = await this.readStoredGrant()
      } catch {
        stored = null
        corruptStored = true
      }
      if (stored) {
        // 先删除本地加密凭据，远端退登失败绝不恢复本地登录态
        await this.secrets.delete(VOICE_SECRET_KEY_ACCOUNT)
        const headers = this.makeClientHeaders()
        this.scheduleBackgroundLogout(stored.issuer, stored.token, headers)
      } else if (corruptStored && (await this.secrets.has(VOICE_SECRET_KEY_ACCOUNT).catch(() => false))) {
        await this.secrets.delete(VOICE_SECRET_KEY_ACCOUNT)
      }
      this.nextGeneration += 1
      this.attempt = null
      this.clearCachedDetails()
      this.publishSignedOut()
      const seq = ++this.emitSeq
      const state = await this.getState()
      if (!this.disposed && seq === this.emitSeq) {
        this.onStateChangedFn?.(state)
      }
      return state
    })().finally(() => {
      this.removing = null
    })
    return this.removing
  }

  private scheduleBackgroundLogout(
    issuer: string,
    token: string,
    headers: Record<string, string>
  ): void {
    if (this.disposed) return
    const task = (async () => {
      for (let attempt = 0; attempt <= this.logoutMaxRetries; attempt += 1) {
        if (this.lifetime.signal.aborted) return
        if (attempt > 0) {
          const waitMs = this.logoutRetryDelayMs * 2 ** (attempt - 1)
          try {
            await delay(waitMs, undefined, { signal: this.lifetime.signal, ref: false })
          } catch {
            return
          }
        }
        try {
          await requestPlatformJson(
            `${issuer}/auth-api/v0/users/logout`,
            {
              method: 'POST',
              headers: {
                ...headers,
                [ACCOUNT_TOKEN_HEADER]: token,
              },
            },
            AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(this.requestTimeoutMs)]),
            this.fetchImpl
          )
          return
        } catch {
          // 远端退登失败消耗一次退避次数，绝不恢复本地凭据
          continue
        }
      }
    })().finally(() => {
      this.backgroundTasks.delete(task)
    })
    this.backgroundTasks.add(task)
  }

  async refreshProfile(): Promise<DeepSeekAccountState> {
    if (this.disposed) return this.getState()
    const epoch = this.detailsEpoch
    const stored = await this.readCurrentMatchingGrant()
    if (!stored) return this.getState()

    const headers = {
      ...this.makeClientHeaders(),
      [ACCOUNT_TOKEN_HEADER]: stored.token,
    }
    const signal = AbortSignal.any([
      this.lifetime.signal,
      this.signedOut.signal,
      AbortSignal.timeout(this.requestTimeoutMs),
    ])

    const [profileRes, summaryRes] = await Promise.allSettled([
      requestPlatformJson(
        `${stored.issuer}/auth-api/v0/users/current`,
        { method: 'GET', headers },
        signal,
        this.fetchImpl
      ),
      requestPlatformJson(
        `${stored.issuer}/api/v0/users/get_user_summary`,
        { method: 'GET', headers },
        signal,
        this.fetchImpl
      ),
    ])

    if (this.disposed || this.detailsEpoch !== epoch) {
      return this.getState()
    }

    const unauthorized =
      (profileRes.status === 'rejected' && profileRes.reason instanceof AccountUnauthorizedError) ||
      (summaryRes.status === 'rejected' && summaryRes.reason instanceof AccountUnauthorizedError)
    if (unauthorized) {
      await this.rejectToken(stored.token, stored.generation)
      return this.getState()
    }

    if (profileRes.status === 'fulfilled') {
      try {
        this.cachedProfile = {
          token: stored.token,
          generation: stored.generation,
          profile: projectAccountProfile(profileRes.value),
        }
      } catch {
        // 忽略格式异常，保留现有同令牌缓存
      }
    }

    if (summaryRes.status === 'fulfilled') {
      try {
        const wallets = parseUserSummaryWallets(summaryRes.value)
        this.cachedWallets = {
          token: stored.token,
          generation: stored.generation,
          balances: wallets.balances,
          bonusBalances: wallets.bonusBalances,
        }
      } catch {
        // 余额失败绝不伪造零余额
      }
    }

    const seq = ++this.emitSeq
    const state = await this.getState()
    if (!this.disposed && seq === this.emitSeq) {
      this.onStateChangedFn?.(state)
    }
    return state
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifetime.abort()
    this.clearCachedDetails()
    const active = this.attempt
    if (active) {
      active.controller.abort()
      if (active.server) {
        void closeHttpServer(active.server)
      }
    }
  }
}
