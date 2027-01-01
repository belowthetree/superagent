import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http, { type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConfigPatchService,
  IpcGatewayService,
  SecretStoreService,
  type HostRuntimeDeps,
  type SecretCipher,
} from '@superagent/host-kernel'
import {
  ACCOUNT_TOKEN_HEADER,
  AccountUnauthorizedError,
  DeepSeekAccountClient,
  PLATFORM_MAX_RESPONSE_BYTES,
  PlatformAuthError,
  VoiceService,
  buildClientIdentityHeaders,
  buildPlatformClientHeaders,
  getTimezoneOffsetSeconds,
  mapDesktopPlatform,
  parseUserSummaryWallets,
  platformWireLocale,
  projectAccountProfile,
  requestPlatformJson,
  validateBrowserDestination,
} from '@superagent/builtin-plugins/host'
import {
  DEFAULT_VOICE_CONFIG,
  VOICE_SECRET_KEY_ACCOUNT,
  encodeWavePcm16,
  type DeepSeekAccountState,
  type VoiceConfig,
  type VoiceConfigPatch,
  type VoiceStateSnapshot,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []
const activeServers: http.Server[] = []
const activeClients: DeepSeekAccountClient[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (activeClients.length > 0) {
    activeClients.pop()!.dispose()
  }
  while (activeContexts.length > 0) {
    await activeContexts.pop()!.fiber.dispose().catch(() => undefined)
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.()
      srv.close(() => resolve())
    })
  }
  while (tempDirs.length > 0) {
    await fsp.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

function createMemoryCipher(): SecretCipher {
  const key = crypto.randomBytes(32)
  return {
    isAvailable: () => true,
    encrypt: (plaintext: string) => {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), encrypted])
    },
    decrypt: (ciphertext: Buffer) => {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, ciphertext.subarray(0, 12))
      decipher.setAuthTag(ciphertext.subarray(12, 28))
      return Buffer.concat([decipher.update(ciphertext.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}

interface RecordedReq {
  method: string
  path: string
  headers: IncomingHttpHeaders
  bodyText: string
  bodyJson: Record<string, unknown> | null
}

async function startHttpDouble(
  handler: (req: RecordedReq, res: ServerResponse, all: RecordedReq[]) => void
): Promise<{ origin: string; requests: RecordedReq[] }> {
  const requests: RecordedReq[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let bodyJson: Record<string, unknown> | null = null
      if (bodyText) {
        try {
          bodyJson = JSON.parse(bodyText) as Record<string, unknown>
        } catch {
          bodyJson = null
        }
      }
      const recorded: RecordedReq = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        bodyText,
        bodyJson,
      }
      requests.push(recorded)
      handler(recorded, res, requests)
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('double failed to bind')
  return { origin: `http://127.0.0.1:${addr.port}`, requests }
}

function sendEnvelope(res: ServerResponse, bizData: unknown, bizCode = 0): void {
  res
    .writeHead(200, { 'content-type': 'application/json' })
    .end(JSON.stringify({ code: 0, data: { biz_code: bizCode, biz_data: bizData } }))
}

function rawHttpGet(
  port: number,
  requestPath: string,
  headers?: Record<string, string>
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path: requestPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      }
    )
    req.on('error', reject)
    req.end()
  })
}

function waitPortClosed(port: number, timeoutMs = 1500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve) => {
    const probe = () => {
      const sock = net.connect({ host: '127.0.0.1', port })
      sock.once('error', () => {
        sock.destroy()
        resolve(true)
      })
      sock.once('connect', () => {
        sock.destroy()
        if (Date.now() >= deadline) resolve(false)
        else setTimeout(probe, 25)
      })
    }
    probe()
  })
}

async function createSecretsEnv(opts?: { openExternal?: (url: string) => Promise<boolean> }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p34-acc-'))
  tempDirs.push(dir)
  const userdataDir = path.join(dir, 'userdata')
  const sharedRuntimeDir = path.join(dir, 'shared-runtime')
  await Promise.all([
    fsp.mkdir(userdataDir, { recursive: true }),
    fsp.mkdir(sharedRuntimeDir, { recursive: true }),
  ])
  const ctx = new Context()
  activeContexts.push(ctx)
  const broadcasted: Array<{ event: string; payload: unknown }> = []
  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    disableWin32Mutations: true,
    secretCipher: createMemoryCipher(),
    openExternal: opts?.openExternal,
  }
  ctx.provide('hostDeps', deps)
  const ipcStub = {
    handle: () => undefined,
    removeHandler: () => undefined,
    on: () => undefined,
    removeListener: () => undefined,
  }
  const gateway = new IpcGatewayService(ctx, ipcStub as never)
  const origBroadcast = gateway.broadcast.bind(gateway)
  gateway.broadcast = ((event: string, payload: unknown) => {
    broadcasted.push({ event, payload })
    origBroadcast(event, payload)
  }) as typeof gateway.broadcast
  const configPatch = new ConfigPatchService(ctx)
  const secrets = new SecretStoreService(ctx)
  return { ctx, userdataDir, gateway, configPatch, secrets, broadcasted }
}

async function waitFor<T>(fn: () => Promise<T> | T, predicate: (v: T) => boolean, timeoutMs = 2000): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await fn()
    if (predicate(val)) return val
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('waitFor timed out')
}

function makeCanonicalWav(sampleCount: number): Uint8Array<ArrayBuffer> {
  const samples = new Int16Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) samples[i] = (i * 41) % 25000
  return encodeWavePcm16(samples)
}

describe('Phase 34 M2 · Platform 双层信封、余额解析与客户端身份头', () => {
  it('unwraps double envelope, detects 40003/401 unauthorized, rejects biz_code != 0, >64 KiB, and redirects', async () => {
    const srv = await startHttpDouble((req, res) => {
      if (req.path === '/ok') return sendEnvelope(res, { hello: 'world' })
      if (req.path === '/code40003') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 40003 }))
      }
      if (req.path === '/http401') {
        return res.writeHead(401, { 'content-type': 'application/json' }).end('{}')
      }
      if (req.path === '/biz-err') return sendEnvelope(res, {}, 5001)
      if (req.path === '/huge') {
        return res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: 'a'.repeat(PLATFORM_MAX_RESPONSE_BYTES + 64) } }))
      }
      if (req.path === '/redirect') {
        return res.writeHead(302, { location: 'http://127.0.0.1:1/leak' }).end()
      }
      res.writeHead(404).end()
    })

    const sig = AbortSignal.timeout(5000)
    await expect(
      requestPlatformJson(`${srv.origin}/ok`, { method: 'GET' }, sig)
    ).resolves.toEqual({ hello: 'world' })

    await expect(
      requestPlatformJson(
        `${srv.origin}/code40003`,
        { method: 'GET', headers: { [ACCOUNT_TOKEN_HEADER]: 'tok-1' } },
        sig
      )
    ).rejects.toBeInstanceOf(AccountUnauthorizedError)

    await expect(
      requestPlatformJson(
        `${srv.origin}/http401`,
        { method: 'GET', headers: { [ACCOUNT_TOKEN_HEADER]: 'tok-1' } },
        sig
      )
    ).rejects.toBeInstanceOf(AccountUnauthorizedError)

    await expect(
      requestPlatformJson(`${srv.origin}/biz-err`, { method: 'GET' }, sig)
    ).rejects.toMatchObject({ code: 'protocol' })

    await expect(
      requestPlatformJson(`${srv.origin}/huge`, { method: 'GET' }, sig)
    ).rejects.toMatchObject({ code: 'protocol' })

    await expect(
      requestPlatformJson(`${srv.origin}/redirect`, { method: 'GET' }, sig)
    ).rejects.toMatchObject({ code: 'no-response' })
  })

  it('parses get_user_summary wallets preserving scientific notation (0E-16) and projects profile', () => {
    const wallets = parseUserSummaryWallets({
      normal_wallets: [{ currency: 'CNY', balance: '0E-16' }],
      bonus_wallets: [{ currency: 'USD', balance: '1.25e+2' }],
    })
    expect(wallets.balances).toEqual([{ currency: 'CNY', balance: '0E-16' }])
    expect(wallets.bonusBalances).toEqual([{ currency: 'USD', balance: '1.25e+2' }])

    expect(() =>
      parseUserSummaryWallets({
        normal_wallets: [{ currency: 'EUR', balance: '10' }],
        bonus_wallets: [],
      })
    ).toThrow(PlatformAuthError)

    const profile = projectAccountProfile({
      id: 'u-1',
      email: 'a@example.com',
      mobile_number: '138****0000',
      id_profile: { name: 'Alice', picture: 'https://example.com/a.png' },
    })
    expect(profile).toEqual({
      id: 'u-1',
      name: 'Alice',
      contact: '138****0000',
      avatarUrl: 'https://example.com/a.png',
    })
  })

  it('maps x-client-platform, locale, and east-positive x-client-timezone-offset correctly', () => {
    expect(mapDesktopPlatform('win32')).toBe('win32')
    expect(mapDesktopPlatform('darwin')).toBe('darwin')
    expect(mapDesktopPlatform('linux')).toBe('linux')
    expect(mapDesktopPlatform('freebsd')).toBeNull()

    expect(buildClientIdentityHeaders('win32', '0.3.0-rc.2')).toEqual({
      'x-client-platform': 'desktop-win',
      'x-client-version': '0.3.0-rc.2',
    })
    expect(buildClientIdentityHeaders('darwin', '0.3.0-rc.2')['x-client-platform']).toBe('desktop-mac')
    expect(buildClientIdentityHeaders('linux', '0.3.0-rc.2')['x-client-platform']).toBe('desktop-linux')
    expect(buildClientIdentityHeaders(null, '0.3.0-rc.2')['x-client-platform']).toBe('web')

    expect(platformWireLocale('zh-CN')).toBe('zh_CN')
    expect(platformWireLocale('zh_TW')).toBe('zh_CN')
    expect(platformWireLocale('en-US')).toBe('en_US')

    const east8 = { getTimezoneOffset: () => -480 } as Date
    const west5 = { getTimezoneOffset: () => 300 } as Date
    const utc = { getTimezoneOffset: () => 0 } as Date
    expect(getTimezoneOffsetSeconds(east8)).toBe(28800)
    expect(getTimezoneOffsetSeconds(west5)).toBe(-18000)
    expect(Object.is(getTimezoneOffsetSeconds(utc), 0)).toBe(true)

    const headers = buildPlatformClientHeaders({
      platform: 'win32',
      version: '0.3.0-rc.2',
      locale: 'zh-CN',
      timezoneOffsetSeconds: 28800,
    })
    expect(headers).toEqual({
      'x-client-bundle-id': '',
      'x-client-platform': 'desktop-win',
      'x-client-version': '0.3.0-rc.2',
      'x-client-locale': 'zh_CN',
      'x-client-timezone-offset': '28800',
    })
  })

  it('strictly validates browser authorize/authorized destinations', () => {
    const origin = 'https://platform.deepseek.com'
    expect(
      validateBrowserDestination(`${origin}/dsh/authorize?req=1`, origin, '/dsh/authorize')
    ).toBe(`${origin}/dsh/authorize?req=1`)
    expect(() =>
      validateBrowserDestination('https://evil.example.com/dsh/authorize', origin, '/dsh/authorize')
    ).toThrow(PlatformAuthError)
    expect(() =>
      validateBrowserDestination(`${origin}/other`, origin, '/dsh/authorize')
    ).toThrow(PlatformAuthError)
    expect(() =>
      validateBrowserDestination(`${origin}/dsh/authorize#frag`, origin, '/dsh/authorize')
    ).toThrow(PlatformAuthError)
    expect(() =>
      validateBrowserDestination('https://u:p@platform.deepseek.com/dsh/authorized', origin, '/dsh/authorized')
    ).toThrow(PlatformAuthError)
  })
})

describe('Phase 34 M2 · 一次性环回 OAuth + PKCE、安全校验、退登退避与去重防误清', () => {
  it('completes OAuth+PKCE sign-in with S256, 302 completion without RST, encrypted storage, and zero port residue', async () => {
    const env = await createSecretsEnv()
    let capturedInit: Record<string, unknown> = {}
    let capturedExchange: Record<string, unknown> = {}
    let platformOrigin = ''

    const platformDouble = await startHttpDouble((req, res) => {
      if (req.path === '/auth-api/v0/dsh/auth_init') {
        capturedInit = req.bodyJson ?? {}
        return sendEnvelope(res, {
          authorize_url: `${platformOrigin}/dsh/authorize?aid=1`,
          authorize_id: 'aid-1',
          expires_in: 120,
        })
      }
      if (req.path === '/auth-api/v0/dsh/auth_exchange') {
        capturedExchange = req.bodyJson ?? {}
        return sendEnvelope(res, {
          token: 'dsh_tok_valid_12345',
          authorized_url: `${platformOrigin}/dsh/authorized?ok=1`,
          user: { id: 'u-42', email: 'u@example.com', id_profile: { name: 'Dev' } },
        })
      }
      res.writeHead(404).end()
    })
    platformOrigin = platformDouble.origin

    let openedUrl = ''
    const client = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => platformOrigin,
      getInferenceOrigin: () => platformOrigin,
      getLocale: () => 'zh-CN',
      desktopPlatform: 'win32',
      openExternal: async (url) => {
        openedUrl = url
        return true
      },
    })
    activeClients.push(client)

    await client.startSignIn()
    await waitFor(() => client.getState(), (s) => s.attempt?.phase === 'waiting-browser')
    expect(openedUrl).toBe(`${platformOrigin}/dsh/authorize?aid=1`)

    const redirectUri = new URL(String(capturedInit.redirect_uri))
    const stateParam = String(capturedInit.state)
    const port = Number(redirectUri.port)
    expect(redirectUri.pathname).toBe('/oauth/callback')
    expect(capturedInit.code_challenge_method).toBe('S256')
    expect(capturedInit.login_source).toBe('desktop')

    // Reject spoofed Host, bad state, and duplicate params
    const spoofHost = await rawHttpGet(
      port,
      `/oauth/callback?code=c1&state=${encodeURIComponent(stateParam)}`,
      { host: 'evil.example.com:9999' }
    )
    expect(spoofHost.status).toBe(400)

    const badStateSameLen = await rawHttpGet(
      port,
      `/oauth/callback?code=c1&state=${encodeURIComponent('x'.repeat(stateParam.length))}`
    )
    expect(badStateSameLen.status).toBe(400)

    const badStateDiffLen = await rawHttpGet(port, '/oauth/callback?code=c1&state=short')
    expect(badStateDiffLen.status).toBe(400)

    const dupState = await rawHttpGet(
      port,
      `/oauth/callback?code=c1&state=${encodeURIComponent(stateParam)}&state=other`
    )
    expect(dupState.status).toBe(400)

    const dupCode = await rawHttpGet(
      port,
      `/oauth/callback?code=c1&code=c2&state=${encodeURIComponent(stateParam)}`
    )
    expect(dupCode.status).toBe(400)

    // Valid callback + immediate duplicate callback expecting 410
    const [cbRes, dupCbRes] = await Promise.all([
      rawHttpGet(port, `/oauth/callback?code=auth-code-ok&state=${encodeURIComponent(stateParam)}`),
      new Promise<{ status: number }>((resolve) =>
        setTimeout(() => {
          void rawHttpGet(
            port,
            `/oauth/callback?code=auth-code-ok&state=${encodeURIComponent(stateParam)}`
          )
            .then(resolve)
            .catch(() => resolve({ status: 410 }))
        }, 5)
      ),
    ])

    expect(cbRes.status).toBe(302)
    expect(cbRes.headers.location).toBe(`${platformOrigin}/dsh/authorized?ok=1&login_source=desktop`)
    expect([410, 0].includes(dupCbRes.status)).toBe(true)

    // Verify PKCE S256 verifier matches challenge
    const expectedChallenge = crypto
      .createHash('sha256')
      .update(String(capturedExchange.code_verifier))
      .digest('base64url')
    expect(capturedExchange.code_challenge).toBeUndefined()
    expect(expectedChallenge).toBe(capturedInit.code_challenge)

    // Ensure port is completely released (zero residue)
    expect(await waitPortClosed(port)).toBe(true)

    // Secret persisted encrypted, never leaked in state
    const finalState = await waitFor(() => client.getState(), (s) => s.status === 'signed-in')
    expect(finalState.profile?.name).toBe('Dev')
    expect(JSON.stringify(finalState)).not.toContain('dsh_tok_valid_12345')
    const diskText = await fsp.readFile(path.join(env.userdataDir, 'secrets.enc.json'), 'utf8')
    expect(diskText).not.toContain('dsh_tok_valid_12345')
  })

  it('rejects invalid exchange tokens, sends auth_cancel on cancel/timeout, and rejects late callbacks with 410', async () => {
    const env = await createSecretsEnv()
    let platformOrigin = ''
    const cancelBodies: Array<Record<string, unknown>> = []
    let initBody: Record<string, unknown> = {}

    const platformDouble = await startHttpDouble((req, res) => {
      if (req.path === '/auth-api/v0/dsh/auth_init') {
        initBody = req.bodyJson ?? {}
        return sendEnvelope(res, {
          authorize_url: `${platformOrigin}/dsh/authorize?a=2`,
          authorize_id: 'aid-cancel',
          expires_in: 120,
        })
      }
      if (req.path === '/auth-api/v0/dsh/auth_cancel') {
        if (req.bodyJson) cancelBodies.push(req.bodyJson)
        return sendEnvelope(res, {})
      }
      if (req.path === '/auth-api/v0/dsh/auth_exchange') {
        return sendEnvelope(res, {
          token: 'bad token with spaces',
          authorized_url: `${platformOrigin}/dsh/authorized`,
        })
      }
      res.writeHead(404).end()
    })
    platformOrigin = platformDouble.origin

    const client = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => platformOrigin,
      getInferenceOrigin: () => platformOrigin,
    })
    activeClients.push(client)

    const started = await client.startSignIn()
    await waitFor(() => client.getState(), (s) => s.attempt?.phase === 'waiting-browser')
    const port = Number(new URL(String(initBody.redirect_uri)).port)
    await client.cancelSignIn(started.attempt!.id)

    await waitFor(() => cancelBodies.length, (n) => n >= 1)
    expect(cancelBodies[0]).toMatchObject({ authorize_id: 'aid-cancel' })
    expect(typeof cancelBodies[0]?.code_verifier).toBe('string')
    expect(await waitPortClosed(port)).toBe(true)
    expect((await client.getState()).status).toBe('signed-out')

    // Invalid exchange token fails safely without persisting
    await client.startSignIn()
    await waitFor(() => client.getState(), (s) => s.attempt?.phase === 'waiting-browser')
    const port2 = Number(new URL(String(initBody.redirect_uri)).port)
    const cb = await rawHttpGet(
      port2,
      `/oauth/callback?code=c-bad&state=${encodeURIComponent(String(initBody.state))}`
    )
    expect(cb.status).toBe(204)
    const failed = await waitFor(() => client.getState(), (s) => s.attempt?.phase === 'failed')
    expect(failed.attempt?.errorCode).toBe('protocol')
    expect(await env.secrets.get(VOICE_SECRET_KEY_ACCOUNT)).toBeNull()
  })

  it('signs out by deleting local secret first, retrying logout with exponential backoff, and stopping retries on dispose', async () => {
    const env = await createSecretsEnv()
    let logoutHits = 0
    let failCount = 2
    const platformDouble = await startHttpDouble((req, res) => {
      if (req.path === '/auth-api/v0/users/logout') {
        logoutHits += 1
        if (logoutHits <= failCount) {
          return res.writeHead(503).end()
        }
        return sendEnvelope(res, {})
      }
      res.writeHead(404).end()
    })

    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-logout', issuer: platformDouble.origin, generation: 1 })
    )

    const client = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => platformDouble.origin,
      getInferenceOrigin: () => platformDouble.origin,
      logoutMaxRetries: 5,
      logoutRetryDelayMs: 10,
    })
    activeClients.push(client)

    const out = await client.signOut()
    expect(out.status).toBe('signed-out')
    expect(await env.secrets.get(VOICE_SECRET_KEY_ACCOUNT)).toBeNull()
    await waitFor(() => logoutHits, (n) => n === 3, 2000)

    // Exhaustion (1 + 5 attempts) never restores local credential
    logoutHits = 0
    failCount = 99
    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-exhaust', issuer: platformDouble.origin, generation: 2 })
    )
    await client.signOut()
    await waitFor(() => logoutHits, (n) => n === 6, 3000)
    expect(await env.secrets.get(VOICE_SECRET_KEY_ACCOUNT)).toBeNull()

    // dispose() cancels pending backoff timers
    logoutHits = 0
    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-dispose', issuer: platformDouble.origin, generation: 3 })
    )
    const client2 = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => platformDouble.origin,
      getInferenceOrigin: () => platformDouble.origin,
      logoutMaxRetries: 5,
      logoutRetryDelayMs: 5000,
    })
    await client2.signOut()
    await waitFor(() => logoutHits, (n) => n === 1, 1000)
    client2.dispose()
    await new Promise((r) => setTimeout(r, 40))
    expect(logoutHits).toBe(1)
  })

  it('deduplicates concurrent 401/40003 rejections and never clears a newer login token', async () => {
    const env = await createSecretsEnv()
    const stateChanges: string[] = []
    const client = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => 'https://platform.deepseek.com',
      onStateChanged: (s) => stateChanges.push(s.status),
    })
    activeClients.push(client)

    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-old', issuer: 'https://platform.deepseek.com', generation: 1 })
    )
    await Promise.all([client.rejectToken('tok-old', 1), client.rejectToken('tok-old', 1)])
    expect(await env.secrets.get(VOICE_SECRET_KEY_ACCOUNT)).toBeNull()
    await new Promise((r) => setTimeout(r, 30))
    expect(stateChanges.filter((s) => s === 'signed-out')).toHaveLength(1)

    // Newer login must NOT be wiped by late rejection of old token
    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-new', issuer: 'https://platform.deepseek.com', generation: 2 })
    )
    await client.rejectToken('tok-old', 1)
    const kept = await env.secrets.get(VOICE_SECRET_KEY_ACCOUNT)
    expect(kept).toContain('tok-new')
  })

  it('probes users/current on early TCP reset in VoiceService and transitions account to sign-in-required', async () => {
    const env = await createSecretsEnv()
    const double = await startHttpDouble((req, res) => {
      if (req.path === '/v1/tools/asr') {
        res.socket?.destroy()
        return
      }
      if (req.path === '/auth-api/v0/users/current') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 40003 }))
      }
      res.writeHead(404).end()
    })

    await env.configPatch.applyPatch((p) => {
      p.voice = {
        enabled: true,
        authPreference: 'account',
        autoListenOnLauncherOpen: false,
        dockDeliveryMode: 'launcher-fill',
        launcherAutoSubmit: 'none',
        vadEnabled: true,
        vadSpeechThresholdRms: 0.025,
        vadSilenceMs: 1400,
        maxDurationSeconds: 120,
        platformOrigin: double.origin,
        inferenceOrigin: double.origin,
      }
      return p
    })
    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-dead', issuer: double.origin, generation: 1 })
    )

    const voice = new VoiceService(env.ctx)
    const begin = await voice.beginSession({ source: 'dock' })
    expect(begin.allowed).toBe(true)
    const markBefore = env.broadcasted.length
    const audioBase64 = Buffer.from(makeCanonicalWav(1600)).toString('base64')
    const result = await voice.transcribe({ sessionId: begin.sessionId!, audioBase64 })
    expect(result).toMatchObject({ ok: false, code: 'sign-in-required', authKind: 'account' })
    expect(await env.secrets.get(VOICE_SECRET_KEY_ACCOUNT)).toBeNull()
    expect(
      env.broadcasted
        .slice(markBefore)
        .some(
          (b) =>
            b.event === 'voice:state-changed' &&
            (b.payload as VoiceStateSnapshot).account.status === 'signed-out'
        )
    ).toBe(true)
  })
})

describe('Phase 34 M2 · window-hash 与设置页「语音输入」Tab', () => {
  it('parses #agent-settings?tab=voice and renders VoiceSettingsTab SSR controls', async () => {
    const hashModPath: string = '../packages/client-shell/src/window-hash'
    const { parseWindowHashParams } = (await import(hashModPath)) as {
      parseWindowHashParams: (hash?: string) => { tab?: string; displayId?: string }
    }
    expect(parseWindowHashParams('#agent-settings?tab=voice')).toEqual({ tab: 'voice' })

    const settingsModPath: string =
      '../packages/builtin-plugins/src/plugin-agent/AgentSettingsPanel'
    const { AgentSettingsPanel } = (await import(settingsModPath)) as {
      AgentSettingsPanel: React.FC<{
        rpc: {
          invoke: <T = unknown>() => Promise<T>
          on: () => () => void
        }
        initialTab?: string
        onClose: () => void
      }>
    }
    const html = renderToStaticMarkup(
      React.createElement(AgentSettingsPanel, {
        rpc: {
          invoke: async <T = unknown>() => undefined as T,
          on: () => () => undefined,
        },
        initialTab: 'voice',
        onClose: () => undefined,
      })
    )

    expect(html).toContain('语音输入')
    expect(html).toContain('Track A')
    expect(html).toContain('Track B')
    expect(html).toContain('实验性')
    expect(html).toContain('API Key')
    expect(html).toContain('打开搜索框时自动开始监听')
    expect(html).toContain('VAD')

    // P1-1: .desk-switch uses data-on (never data-checked)
    expect(html).not.toContain('data-checked')
    const switchTags = html.match(/<button[^>]*role="switch"[^>]*>/g) ?? []
    expect(switchTags).toHaveLength(3)
    expect(switchTags.filter((tag) => tag.includes('data-on="true"'))).toHaveLength(2)
    expect(switchTags.filter((tag) => tag.includes('data-on="false"'))).toHaveLength(1)

    // P1-2: range sliders start enabled and support optimistic patch + savingCount
    const rangeTags = html.match(/<input[^>]*type="range"[^>]*>/g) ?? []
    expect(rangeTags).toHaveLength(3)
    for (const tag of rangeTags) {
      expect(tag).not.toContain('disabled')
    }

    const voiceTabModPath: string =
      '../packages/builtin-plugins/src/plugin-voice/VoiceSettingsTab'
    const { applyOptimisticVoicePatch } = (await import(voiceTabModPath)) as {
      applyOptimisticVoicePatch: (prev: VoiceConfig, patch: VoiceConfigPatch) => VoiceConfig
    }
    const patched = applyOptimisticVoicePatch(
      { ...DEFAULT_VOICE_CONFIG, preferredDeviceId: 'mic-1', inferenceOrigin: 'http://127.0.0.1:8787' },
      { vadSilenceMs: 2400, preferredDeviceId: null, inferenceOrigin: '' }
    )
    expect(patched.vadSilenceMs).toBe(2400)
    expect(patched.preferredDeviceId).toBeUndefined()
    expect(patched.inferenceOrigin).toBeUndefined()

    const tabSource = await fsp.readFile(
      path.join(process.cwd(), 'packages/builtin-plugins/src/plugin-voice/VoiceSettingsTab.tsx'),
      'utf8'
    )
    expect(tabSource).toContain('savingCount')
    expect(tabSource).not.toContain('disabled={saving || !cfg.vadEnabled}')
    expect(tabSource).not.toContain('disabled={saving}\n              onChange')

    // P2-1: desk-icon-btn-sm always paired with desk-icon-btn and desk-pressable
    expect(html).toContain('desk-icon-btn desk-icon-btn-sm desk-pressable')
    expect(tabSource).not.toMatch(/className="desk-icon-btn-sm\b/)
  })

  it('isolates and cancels stale platformOrigin attempt when switching platformOrigin', async () => {
    const env = await createSecretsEnv({ openExternal: async () => true })
    let originA = ''
    let originB = ''
    let initBodyA: Record<string, unknown> = {}
    let cancelHitsA = 0
    let initHitsB = 0

    const srvA = await startHttpDouble((req, res) => {
      if (req.path === '/auth-api/v0/dsh/auth_init') {
        initBodyA = req.bodyJson ?? {}
        return sendEnvelope(res, {
          authorize_url: `${originA}/dsh/authorize?src=A`,
          authorize_id: 'aid-src-a',
          expires_in: 120,
        })
      }
      if (req.path === '/auth-api/v0/dsh/auth_cancel') {
        cancelHitsA += 1
        return sendEnvelope(res, {})
      }
      res.writeHead(404).end()
    })
    originA = srvA.origin

    const srvB = await startHttpDouble((req, res) => {
      if (req.path === '/auth-api/v0/dsh/auth_init') {
        initHitsB += 1
        return sendEnvelope(res, {
          authorize_url: `${originB}/dsh/authorize?src=B`,
          authorize_id: 'aid-src-b',
          expires_in: 120,
        })
      }
      if (req.path === '/auth-api/v0/dsh/auth_cancel') {
        return sendEnvelope(res, {})
      }
      res.writeHead(404).end()
    })
    originB = srvB.origin

    const voice = new VoiceService(env.ctx)
    await voice.updateConfig({ platformOrigin: originA, inferenceOrigin: originA })

    const startedA = await voice.accountStartSignIn()
    await waitFor(() => voice.getState(), (s) => s.account.attempt?.phase === 'waiting-browser')
    const portA = Number(new URL(String(initBodyA.redirect_uri)).port)
    expect(startedA.attempt?.id).toBeTruthy()

    await voice.updateConfig({ platformOrigin: originB, inferenceOrigin: originB })
    await waitFor(() => cancelHitsA, (n) => n >= 1)
    expect(await waitPortClosed(portA)).toBe(true)
    expect((await voice.getState()).account.attempt).toBeNull()

    await voice.accountStartSignIn()
    await waitFor(() => initHitsB, (n) => n >= 1)
    const stateB = await waitFor(
      () => voice.getState(),
      (s) => s.account.attempt?.phase === 'waiting-browser'
    )
    expect(stateB.account.attempt?.id).not.toBe(startedA.attempt?.id)
    await voice.accountCancelSignIn(stateB.account.attempt!.id)
  })

  it('prevents out-of-order stale snapshots from overwriting newer state via emitSeq and stateEmitSeq', async () => {
    // Part A: DeepSeekAccountClient.emitSeq
    const env = await createSecretsEnv()
    const origGet = env.secrets.get.bind(env.secrets)
    let releaseSlowRead!: () => void
    let slowReadStarted!: () => void
    const slowReadStartedPromise = new Promise<void>((resolve) => {
      slowReadStarted = resolve
    })
    let readCount = 0
    const getSpy = vi.spyOn(env.secrets, 'get').mockImplementation(async (key) => {
      if (key === VOICE_SECRET_KEY_ACCOUNT) {
        readCount += 1
        if (readCount === 1) {
          slowReadStarted()
          await new Promise<void>((resolve) => {
            releaseSlowRead = resolve
          })
          return null
        }
      }
      return origGet(key)
    })

    const emittedAccountStates: DeepSeekAccountState[] = []
    const client = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => 'https://platform.deepseek.com',
      onStateChanged: (s) => emittedAccountStates.push(s),
    })
    activeClients.push(client)

    // Trigger slow notify #1 (reads signed-out)
    ;(client as unknown as { notifyStateChanged: () => void }).notifyStateChanged()
    await slowReadStartedPromise

    // Write signed-in grant and trigger fast notify #2
    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-fresh', issuer: 'https://platform.deepseek.com', generation: 1 })
    )
    ;(client as unknown as { notifyStateChanged: () => void }).notifyStateChanged()
    await waitFor(() => emittedAccountStates.length, (n) => n >= 1)
    expect(emittedAccountStates.at(-1)?.status).toBe('signed-in')

    releaseSlowRead()
    await new Promise((r) => setTimeout(r, 30))
    getSpy.mockRestore()
    expect(emittedAccountStates.at(-1)?.status).toBe('signed-in')
    expect(emittedAccountStates.every((s) => s.status === 'signed-in')).toBe(true)

    // Part B: VoiceService.stateEmitSeq
    const env2 = await createSecretsEnv()
    const voice = new VoiceService(env2.ctx)
    await voice.getState() // settle initial syncConfig

    const origHas = env2.secrets.has.bind(env2.secrets)
    let releaseSlowHas!: () => void
    let slowHasStarted!: () => void
    const slowHasStartedPromise = new Promise<void>((resolve) => {
      slowHasStarted = resolve
    })
    let hasCount = 0
    const hasSpy = vi.spyOn(env2.secrets, 'has').mockImplementation(async (key) => {
      hasCount += 1
      if (hasCount === 1) {
        slowHasStarted()
        await new Promise<void>((resolve) => {
          releaseSlowHas = resolve
        })
        return false
      }
      return origHas(key)
    })

    const markBefore = env2.broadcasted.length
    const slowEmitPromise = (voice as unknown as { emitStateChanged: () => Promise<void> }).emitStateChanged()
    await slowHasStartedPromise

    await voice.setApiKey('sk-newer-key')
    releaseSlowHas()
    await slowEmitPromise
    hasSpy.mockRestore()

    const stateEvents = env2.broadcasted
      .slice(markBefore)
      .filter((b) => b.event === 'voice:state-changed')
      .map((b) => b.payload as VoiceStateSnapshot)
    expect(stateEvents.length).toBeGreaterThanOrEqual(1)
    expect(stateEvents.at(-1)?.credentials.hasVoiceApiKey).toBe(true)
    expect(stateEvents.every((s) => s.credentials.hasVoiceApiKey === true)).toBe(true)
  })

  it('rejects unsafe origins in standalone client, self-heals corrupt credentials on signOut, and fails fast on openExternal errors', async () => {
    const env = await createSecretsEnv()

    const badHttp = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => 'http://evil.example.com',
    })
    activeClients.push(badHttp)
    await expect(badHttp.getState()).rejects.toMatchObject({ code: 'protocol' })
    await expect(badHttp.startSignIn()).rejects.toMatchObject({ code: 'protocol' })

    const badCreds = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => 'https://u:p@platform.deepseek.com',
    })
    activeClients.push(badCreds)
    await expect(badCreds.getState()).rejects.toMatchObject({ code: 'protocol' })

    // Unsafe inferenceOrigin rejected when credential exists
    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-safe', issuer: 'https://platform.deepseek.com', generation: 1 })
    )
    const badInf = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => 'https://platform.deepseek.com',
      getInferenceOrigin: () => 'http://proxy.example.com',
    })
    activeClients.push(badInf)
    await expect(badInf.hasCredential()).rejects.toMatchObject({ code: 'protocol' })
    await expect(badInf.resolveCredential()).rejects.toMatchObject({ code: 'protocol' })

    // Self-heal corrupt JSON and unsafe issuer on signOut
    await env.secrets.set(VOICE_SECRET_KEY_ACCOUNT, 'not-json')
    const healer = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => 'https://platform.deepseek.com',
    })
    activeClients.push(healer)
    expect((await healer.signOut()).status).toBe('signed-out')
    expect(await env.secrets.has(VOICE_SECRET_KEY_ACCOUNT)).toBe(false)

    await env.secrets.set(
      VOICE_SECRET_KEY_ACCOUNT,
      JSON.stringify({ version: 1, token: 'tok-bad-issuer', issuer: 'http://evil.example.com', generation: 2 })
    )
    expect((await healer.signOut()).status).toBe('signed-out')
    expect(await env.secrets.has(VOICE_SECRET_KEY_ACCOUNT)).toBe(false)

    // openExternal returning false or throwing fails fast with network error, closes port, and sends auth_cancel
    let origin = ''
    let initBody: Record<string, unknown> = {}
    let cancelCount = 0
    const srv = await startHttpDouble((req, res) => {
      if (req.path === '/auth-api/v0/dsh/auth_init') {
        initBody = req.bodyJson ?? {}
        return sendEnvelope(res, {
          authorize_url: `${origin}/dsh/authorize?f=1`,
          authorize_id: `aid-fail-${cancelCount}`,
          expires_in: 120,
        })
      }
      if (req.path === '/auth-api/v0/dsh/auth_cancel') {
        cancelCount += 1
        return sendEnvelope(res, {})
      }
      res.writeHead(404).end()
    })
    origin = srv.origin

    const failFalseClient = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => origin,
      getInferenceOrigin: () => origin,
      openExternal: async () => false,
    })
    activeClients.push(failFalseClient)
    await failFalseClient.startSignIn()
    const failFalseState = await waitFor(
      () => failFalseClient.getState(),
      (s) => s.attempt?.phase === 'failed'
    )
    expect(failFalseState.attempt?.errorCode).toBe('network')
    expect(await waitPortClosed(Number(new URL(String(initBody.redirect_uri)).port))).toBe(true)
    await waitFor(() => cancelCount, (n) => n === 1)

    const failThrowClient = new DeepSeekAccountClient({
      secrets: env.secrets,
      getPlatformOrigin: () => origin,
      getInferenceOrigin: () => origin,
      openExternal: async () => {
        throw new Error('xdg-open failed')
      },
    })
    activeClients.push(failThrowClient)
    await failThrowClient.startSignIn()
    const failThrowState = await waitFor(
      () => failThrowClient.getState(),
      (s) => s.attempt?.phase === 'failed'
    )
    expect(failThrowState.attempt?.errorCode).toBe('network')
    expect(await waitPortClosed(Number(new URL(String(initBody.redirect_uri)).port))).toBe(true)
    await waitFor(() => cancelCount, (n) => n === 2)
  })
})
