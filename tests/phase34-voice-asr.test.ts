import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import http, { type IncomingHttpHeaders, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ConfigPatchService,
  IpcGatewayService,
  SecretStoreError,
  SecretStoreService,
  evaluatePermissionCheck,
  evaluatePermissionRequest,
  type HostRuntimeDeps,
  type SecretCipher,
  type ShellPermissionOriginEnv,
} from '@superagent/host-kernel'
import {
  DeepSeekAsrClient,
  SpeechTranscriptionError,
  VoiceService,
  buildMultipartWavBody,
  type VoiceAccountBridge,
} from '@superagent/builtin-plugins/host'
import {
  dispatchRemoteRpc,
  isForbiddenRemoteRpc,
  type RemoteRpcContext,
} from '../packages/builtin-plugins/src/plugin-remote-bridge/acl'
import {
  DEFAULT_VOICE_CONFIG,
  DeepSeekAuthExchangeBizDataSchema,
  DeepSeekAuthInitBizDataSchema,
  DeepSeekPlatformEnvelopeSchema,
  DeepSeekPlatformUnauthorizedSchema,
  DeepSeekUserCurrentBizDataSchema,
  DeepSeekUserSummaryBizDataSchema,
  VOICE_MAX_RESPONSE_BYTES,
  VOICE_SECRET_KEY_API_KEY,
  createEmptyDeepSeekAccountState,
  encodeWavePcm16,
  isValidBase64Audio,
  normalizeVoiceConfig,
  validateWavePcm16,
  type OverlayViewContext,
  type VoiceCommandEvent,
  type VoiceSessionReport,
  type VoiceSessionSnapshot,
  type VoiceStateSnapshot,
  type VoiceTranscriptDeliveredEvent,
  type WindowRole,
} from '@superagent/shared'

const tempDirs: string[] = []
const activeContexts: Context[] = []
const activeServers: http.Server[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose().catch(() => undefined)
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.()
      srv.close(() => resolve())
    })
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!
    await fsp.rm(d, { recursive: true, force: true }).catch(() => undefined)
  }
})

function makeCanonicalWav(sampleCount: number): Uint8Array<ArrayBuffer> {
  const samples = new Int16Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    samples[i] = (i * 37) % 30000
  }
  return encodeWavePcm16(samples)
}

function createMemoryCipher(available = true): SecretCipher {
  const key = crypto.randomBytes(32)
  return {
    isAvailable: () => available,
    encrypt: (plaintext: string) => {
      const iv = crypto.randomBytes(12)
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return Buffer.concat([iv, tag, encrypted])
    },
    decrypt: (ciphertext: Buffer) => {
      const iv = ciphertext.subarray(0, 12)
      const tag = ciphertext.subarray(12, 28)
      const data = ciphertext.subarray(28)
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
    },
  }
}

interface RecordedAsrRequest {
  method: string
  path: string
  headers: IncomingHttpHeaders
  file: Uint8Array
  filename: string | null
  fileType: string | null
}

type AsrReply = (req: RecordedAsrRequest, res: ServerResponse) => void

async function startAsrDouble(...replies: AsrReply[]): Promise<{
  origin: string
  requests: RecordedAsrRequest[]
}> {
  const requests: RecordedAsrRequest[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        const body = Buffer.concat(chunks)
        const contentType = req.headers['content-type'] ?? ''
        let file = new Uint8Array(body)
        let filename: string | null = null
        let fileType: string | null = null
        if (contentType.startsWith('multipart/form-data')) {
          const form = await new Response(body, { headers: { 'content-type': contentType } }).formData()
          const item = form.get('file')
          if (item instanceof File) {
            file = new Uint8Array(await item.arrayBuffer())
            filename = item.name
            fileType = item.type
          }
        }
        const recorded: RecordedAsrRequest = {
          method: req.method ?? '',
          path: req.url ?? '',
          headers: req.headers,
          file,
          filename,
          fileType,
        }
        requests.push(recorded)
        const reply = replies[Math.min(requests.length, replies.length) - 1]
        reply?.(recorded, res)
      })()
    })
  })
  activeServers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('ASR service double failed to bind')
  }
  return { origin: `http://127.0.0.1:${addr.port}`, requests }
}

const jsonReply = (status: number, body: unknown): AsrReply => (_req, res) => {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
}

async function createVoiceEnv(opts?: {
  secretCipher?: SecretCipher
  toggleOverlayView?: (
    view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null,
    targetOrContext?: string | OverlayViewContext
  ) => void
}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sa-p34-voice-'))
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
  const rpcHandlers = new Map<string, (...args: unknown[]) => unknown>()

  const deps: HostRuntimeDeps = {
    userdataDir,
    repoRoot: dir,
    sharedRuntimeDir,
    disableWin32Mutations: true,
    secretCipher: opts?.secretCipher ?? createMemoryCipher(true),
    toggleOverlayView: opts?.toggleOverlayView,
  }
  ctx.provide('hostDeps', deps)

  const ipcStub = {
    handle: (ch: string, handler: (...args: unknown[]) => unknown) => {
      rpcHandlers.set(ch, handler)
    },
    removeHandler: (ch: string) => {
      rpcHandlers.delete(ch)
    },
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
  const voice = new VoiceService(ctx)
  return { ctx, dir, userdataDir, gateway, configPatch, secrets, voice, broadcasted, rpcHandlers }
}

describe('Phase 34 M1 · shared/src/voice 契约与 WAV/Base64 纯逻辑', () => {
  it('validates canonical 16kHz mono PCM16 WAV with default 0.1s floor and 0 -> 46B protocol floor', () => {
    const valid = makeCanonicalWav(1600) // exactly 0.1s = 3244B
    expect(valid.byteLength).toBe(3244)
    expect(validateWavePcm16(valid)).toBeCloseTo(0.1, 6)

    const oneSample = makeCanonicalWav(1) // 46B
    expect(oneSample.byteLength).toBe(46)
    expect(() => validateWavePcm16(oneSample)).toThrow(/shorter than 0\.1/)
    expect(validateWavePcm16(oneSample, 120, 0)).toBeCloseTo(2 / 32000, 8)

    const tooShortBytes = new Uint8Array(44)
    expect(() => validateWavePcm16(tooShortBytes, 120, 0)).toThrow(/canonical 16 kHz/)

    const overLong = makeCanonicalWav(16000 * 121)
    expect(() => validateWavePcm16(overLong, 120)).toThrow(/exceeds 120/)

    // Wrong sample rate
    const badRate = makeCanonicalWav(1600)
    new DataView(badRate.buffer).setUint32(24, 44100, true)
    expect(() => validateWavePcm16(badRate)).toThrow(/canonical 16 kHz/)

    // Wrong channels
    const badChannels = makeCanonicalWav(1600)
    new DataView(badChannels.buffer).setUint16(22, 2, true)
    expect(() => validateWavePcm16(badChannels)).toThrow(/canonical 16 kHz/)

    // Wrong bit depth
    const badBits = makeCanonicalWav(1600)
    new DataView(badBits.buffer).setUint16(34, 24, true)
    expect(() => validateWavePcm16(badBits)).toThrow(/canonical 16 kHz/)

    // Header size mismatch
    const badSize = makeCanonicalWav(1600)
    new DataView(badSize.buffer).setUint32(40, 100, true)
    expect(() => validateWavePcm16(badSize)).toThrow(/canonical 16 kHz/)
  })

  it('checks canonical base64 encoding strictly including padding tail bits', () => {
    const wav = makeCanonicalWav(1600) // 3244 bytes -> len % 3 === 1 -> ends with '=='
    const b64 = Buffer.from(wav).toString('base64')
    expect(b64.endsWith('==')).toBe(true)
    expect(isValidBase64Audio(b64)).toBe(true)

    // Corrupt unused padding bits (non-canonical base64)
    const chars = b64.split('')
    const idx = chars.length - 3
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
    const origVal = alphabet.indexOf(chars[idx])
    chars[idx] = alphabet[origVal | 1]
    expect(isValidBase64Audio(chars.join(''))).toBe(false)

    // Reject whitespace, empty, wrong length, and oversized
    expect(isValidBase64Audio('')).toBe(false)
    expect(isValidBase64Audio(`${b64}\n`)).toBe(false)
    expect(isValidBase64Audio(b64, 100)).toBe(false)
  })

  it('normalizes voice config and parses DeepSeek Platform double-envelope schemas', () => {
    expect(normalizeVoiceConfig(null)).toEqual(DEFAULT_VOICE_CONFIG)
    const cfg = normalizeVoiceConfig({
      vadSpeechThresholdRms: 9,
      vadSilenceMs: 100,
      maxDurationSeconds: 999,
      platformOrigin: 'http://evil.example.com',
      inferenceOrigin: 'http://127.0.0.1:8787',
    })
    expect(cfg.vadSpeechThresholdRms).toBe(0.25)
    expect(cfg.vadSilenceMs).toBe(400)
    expect(cfg.maxDurationSeconds).toBe(120)
    expect(cfg.platformOrigin).toBeUndefined()
    expect(cfg.inferenceOrigin).toBe('http://127.0.0.1:8787')

    expect(DeepSeekPlatformUnauthorizedSchema.safeParse({ code: 40003 }).success).toBe(true)
    const envParsed = DeepSeekPlatformEnvelopeSchema.parse({
      code: 0,
      data: { biz_code: 0, biz_data: { authorize_url: 'https://platform.deepseek.com/dsh/authorize', authorize_id: 'a1', expires_in: 600 } },
    })
    expect(DeepSeekAuthInitBizDataSchema.parse(envParsed.data.biz_data).authorize_id).toBe('a1')
    expect(
      DeepSeekAuthExchangeBizDataSchema.safeParse({
        token: 'tok with spaces',
        authorized_url: 'https://platform.deepseek.com/dsh/authorized',
      }).success
    ).toBe(false)
    expect(
      DeepSeekUserCurrentBizDataSchema.parse({
        id: 'u-1',
        email: 'a@b.com',
        id_profile: { name: 'Tester', picture: null },
      }).email
    ).toBe('a@b.com')
    const summary = DeepSeekUserSummaryBizDataSchema.parse({
      normal_wallets: [{ currency: 'CNY', balance: '0E-16' }],
      bonus_wallets: [{ currency: 'USD', balance: '5.0000000000000000' }],
    })
    expect(summary.normal_wallets[0].balance).toBe('0E-16')
    expect(summary.bonus_wallets[0].balance).toBe('5.0000000000000000')
  })
})

describe('Phase 34 M1 · SecretStoreService 加密存储与 fail-closed', () => {
  it('encrypts secrets on disk without leaking plaintext and supports get/has/delete', async () => {
    const env = await createVoiceEnv()
    const secretVal = 'sk-super-secret-deepseek-key-98765'
    await env.secrets.set(VOICE_SECRET_KEY_API_KEY, secretVal)

    expect(await env.secrets.has(VOICE_SECRET_KEY_API_KEY)).toBe(true)
    expect(await env.secrets.get(VOICE_SECRET_KEY_API_KEY)).toBe(secretVal)

    const diskRaw = await fsp.readFile(env.secrets.filePath, 'utf8')
    expect(diskRaw).not.toContain(secretVal)
    expect(diskRaw).toContain('cipherBase64')

    expect(await env.secrets.delete(VOICE_SECRET_KEY_API_KEY)).toBe(true)
    expect(await env.secrets.has(VOICE_SECRET_KEY_API_KEY)).toBe(false)
    expect(await env.secrets.get(VOICE_SECRET_KEY_API_KEY)).toBeNull()
  })

  it('fails closed when OS encryption is unavailable and never writes plaintext', async () => {
    const env = await createVoiceEnv({ secretCipher: createMemoryCipher(false) })
    await expect(env.secrets.set(VOICE_SECRET_KEY_API_KEY, 'sk-never-write')).rejects.toThrow(
      SecretStoreError
    )
    expect(fs.existsSync(env.secrets.filePath)).toBe(false)
  })
})

describe('Phase 34 M1 · Electron Session 权限分流闸门', () => {
  const roleById = new Map<number, WindowRole>([
    [1, 'desktop'],
    [2, 'topbar'],
    [3, 'overlay'],
    [4, 'agent-home'],
    [5, 'agent-settings'],
    [6, 'explorer'],
    [7, 'edge-dock'],
    [8, 'parked-window'],
    [9, 'tray-popup'],
    [10, 'recovery'],
  ])
  const winEnv: ShellPermissionOriginEnv = {
    rendererHtmlPath: 'E:\\Project\\superagent\\out\\renderer\\index.html',
    platform: 'win32',
    resolveWindowRole: (id) => roleById.get(id) ?? null,
  }
  const prodLowerDriveUrl = 'file:///e:/Project/superagent/out/renderer/index.html#desktop?displayId=1'

  it('allows clipboard-sanitized-write and fullscreen for all 10 trusted shell top frames', () => {
    for (const [id, role] of roleById.entries()) {
      const url = `file:///e:/Project/superagent/out/renderer/index.html#${role}`
      expect(
        evaluatePermissionCheck(
          {
            webContentsId: id,
            webContentsUrl: url,
            permission: 'clipboard-sanitized-write',
            details: { isMainFrame: true },
          },
          winEnv
        )
      ).toBe(true)
      expect(
        evaluatePermissionRequest(
          {
            webContentsId: id,
            webContentsUrl: url,
            permission: 'fullscreen',
            details: { isMainFrame: true, requestingUrl: url },
          },
          winEnv
        )
      ).toBe(true)
    }
  })

  it('allows audio-only media on whitelisted voice roles and distinguishes mediaType vs mediaTypes', () => {
    for (const id of [1, 3, 4, 5]) {
      expect(
        evaluatePermissionCheck(
          {
            webContentsId: id,
            webContentsUrl: prodLowerDriveUrl, // fallback when details.requestingUrl is omitted
            permission: 'media',
            details: { isMainFrame: true, mediaType: 'audio' },
          },
          winEnv
        )
      ).toBe(true)
      expect(
        evaluatePermissionRequest(
          {
            webContentsId: id,
            webContentsUrl: prodLowerDriveUrl,
            permission: 'media',
            details: { isMainFrame: true, requestingUrl: prodLowerDriveUrl, mediaTypes: ['audio'] },
          },
          winEnv
        )
      ).toBe(true)
      // Reject video / unknown / mixed
      expect(
        evaluatePermissionCheck(
          {
            webContentsId: id,
            webContentsUrl: prodLowerDriveUrl,
            permission: 'media',
            details: { isMainFrame: true, mediaType: 'video' },
          },
          winEnv
        )
      ).toBe(false)
      expect(
        evaluatePermissionRequest(
          {
            webContentsId: id,
            webContentsUrl: prodLowerDriveUrl,
            permission: 'media',
            details: { isMainFrame: true, requestingUrl: prodLowerDriveUrl, mediaTypes: ['audio', 'video'] },
          },
          winEnv
        )
      ).toBe(false)
    }

    // Reject media on non-voice shell roles (topbar, tray-popup, etc.)
    for (const id of [2, 6, 7, 8, 9, 10]) {
      expect(
        evaluatePermissionRequest(
          {
            webContentsId: id,
            webContentsUrl: prodLowerDriveUrl,
            permission: 'media',
            details: { isMainFrame: true, requestingUrl: prodLowerDriveUrl, mediaTypes: ['audio'] },
          },
          winEnv
        )
      ).toBe(false)
    }
  })

  it('denies Tier 1 plugin:// iframes sharing host webContents.id, Tier 2 WebContentsViews, and dangerous permissions', () => {
    // Tier 1 iframe sharing desktop webContentsId=1
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 1,
          webContentsUrl: prodLowerDriveUrl,
          permission: 'media',
          requestingOrigin: 'plugin://builtin.clock-note',
          details: {
            isMainFrame: false,
            requestingUrl: 'plugin://builtin.clock-note/index.html',
            embeddingOrigin: 'file://',
            mediaType: 'audio',
          },
        },
        winEnv
      )
    ).toBe(false)
    expect(
      evaluatePermissionRequest(
        {
          webContentsId: 1,
          webContentsUrl: prodLowerDriveUrl,
          permission: 'clipboard-sanitized-write',
          details: {
            isMainFrame: true,
            requestingUrl: 'plugin://builtin.clock-note/index.html',
            securityOrigin: 'plugin://builtin.clock-note',
          },
        },
        winEnv
      )
    ).toBe(false)

    // Tier 2 WebContentsView (unregistered id=99)
    expect(
      evaluatePermissionRequest(
        {
          webContentsId: 99,
          webContentsUrl: 'plugin://builtin.tier2-monitor/',
          permission: 'media',
          details: { isMainFrame: true, requestingUrl: 'plugin://builtin.tier2-monitor/', mediaTypes: ['audio'] },
        },
        winEnv
      )
    ).toBe(false)

    // Dangerous permissions denied even on trusted main frame
    for (const perm of ['display-capture', 'clipboard-read', 'geolocation', 'hid', 'usb', 'serial', 'openExternal']) {
      expect(
        evaluatePermissionRequest(
          {
            webContentsId: 1,
            webContentsUrl: prodLowerDriveUrl,
            permission: perm,
            details: { isMainFrame: true, requestingUrl: prodLowerDriveUrl },
          },
          winEnv
        )
      ).toBe(false)
    }

    // Dev server origin matching
    const devEnv: ShellPermissionOriginEnv = {
      devRendererUrl: 'http://localhost:5173/',
      rendererHtmlPath: winEnv.rendererHtmlPath,
      resolveWindowRole: winEnv.resolveWindowRole,
    }
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 1,
          webContentsUrl: 'http://localhost:5173/#desktop',
          permission: 'media',
          details: { isMainFrame: true, mediaType: 'audio' },
        },
        devEnv
      )
    ).toBe(true)
    expect(
      evaluatePermissionCheck(
        {
          webContentsId: 1,
          webContentsUrl: 'http://evil.localhost:5173/#desktop',
          permission: 'media',
          details: { isMainFrame: true, mediaType: 'audio' },
        },
        devEnv
      )
    ).toBe(false)
  })
})

describe('Phase 34 M1 · RemoteBridge ACL 硬黑名单拦截 voice.*', () => {
  it('blocks all voice.* RPCs via FORBIDDEN_RPC_PREFIXES', async () => {
    const mockRc = {
      permissions: new Set(['host.read', 'sessions.read', 'sessions.write', 'desktop.control']),
    } as unknown as RemoteRpcContext
    for (const method of ['voice.getState', 'voice.setApiKey', 'voice.transcribe', 'voice.accountStartSignIn']) {
      expect(isForbiddenRemoteRpc(method)).toBe(true)
      await expect(dispatchRemoteRpc(mockRc, method, {})).rejects.toThrow(/forbidden/i)
    }
  })
})

describe('Phase 34 M1 · DeepSeekAsrClient (127.0.0.1 serviceDouble)', () => {
  it('sends canonical manual multipart body and parses 200 response with optional duration_ms', async () => {
    const wav = makeCanonicalWav(1600)
    const double = await startAsrDouble(
      jsonReply(200, { text: '你好世界', duration_ms: 1200 }),
      jsonReply(200, { text: '无时长字段' })
    )
    const client = new DeepSeekAsrClient()

    const r1 = await client.transcribe({
      audio: wav,
      authKind: 'api-key-voice',
      headers: { authorization: 'Bearer sk-test' },
      origin: double.origin,
    })
    expect(r1.text).toBe('你好世界')
    expect(r1.audioSeconds).toBeCloseTo(1.2, 4)
    expect(double.requests[0].method).toBe('POST')
    expect(double.requests[0].path).toBe('/v1/tools/asr')
    expect(double.requests[0].headers.authorization).toBe('Bearer sk-test')
    expect(double.requests[0].filename).toBe('recording.wav')
    expect(double.requests[0].fileType).toBe('audio/wav')
    expect(Buffer.from(double.requests[0].file).equals(Buffer.from(wav))).toBe(true)

    const r2 = await client.transcribe({
      audio: wav,
      authKind: 'api-key-voice',
      headers: { authorization: 'Bearer sk-test' },
      origin: double.origin,
    })
    expect(r2.text).toBe('无时长字段')
    expect(r2.audioSeconds).toBeCloseTo(0.1, 4)

    const built = buildMultipartWavBody(wav, 'fixed-b')
    expect(built.contentType).toBe('multipart/form-data; boundary=fixed-b')
  })

  it('maps HTTP error statuses, refuses redirects, enforces 64 KiB cap, and handles early TCP reset', async () => {
    const wav = makeCanonicalWav(1600)
    const client = new DeepSeekAsrClient()

    const cases: Array<[number, string]> = [
      [400, 'invalid-audio'],
      [401, 'api-key-invalid'],
      [402, 'quota-exceeded'],
      [404, 'service-unavailable'],
      [408, 'timeout'],
      [413, 'invalid-audio'],
      [429, 'rate-limited'],
      [500, 'service-error'],
      [503, 'rate-limited'],
      [504, 'timeout'],
    ]

    for (const [status, expectedCode] of cases) {
      const double = await startAsrDouble(jsonReply(status, { error: { message: `err-${status}` } }))
      await expect(
        client.transcribe({
          audio: wav,
          authKind: 'api-key-voice',
          headers: { authorization: 'Bearer sk-test' },
          origin: double.origin,
        })
      ).rejects.toMatchObject({ code: expectedCode })
    }

    // 200 invalid JSON
    const badJson = await startAsrDouble((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('not-json')
    })
    await expect(
      client.transcribe({ audio: wav, authKind: 'api-key-voice', headers: {}, origin: badJson.origin })
    ).rejects.toMatchObject({ code: 'service-error' })

    // Redirect refused (redirect: 'error')
    const redirectDouble = await startAsrDouble((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:9999/leak' }).end()
    })
    await expect(
      client.transcribe({ audio: wav, authKind: 'api-key-voice', headers: {}, origin: redirectDouble.origin })
    ).rejects.toMatchObject({ code: 'service-unavailable' })

    // > 64 KiB response rejected
    const hugeDouble = await startAsrDouble((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({ text: 'x'.repeat(VOICE_MAX_RESPONSE_BYTES + 128) })
      )
    })
    await expect(
      client.transcribe({ audio: wav, authKind: 'api-key-voice', headers: {}, origin: hugeDouble.origin })
    ).rejects.toMatchObject({ code: 'service-error' })

    // Account 401 calls onAccountRejected and reports sign-in-required
    const rejected = vi.fn()
    const unauth = await startAsrDouble(jsonReply(401, { error: { message: 'expired' } }))
    await expect(
      client.transcribe({
        audio: wav,
        authKind: 'account',
        headers: { 'x-dsh-auth-token': 'tok-expired' },
        origin: unauth.origin,
        onAccountRejected: rejected,
      })
    ).rejects.toMatchObject({ code: 'sign-in-required' })
    expect(rejected).toHaveBeenCalledTimes(1)

    // Account early TCP reset triggers transport probe -> sign-in-required
    const probe = vi.fn(async () => true)
    const dropped = await startAsrDouble((_req, res) => {
      res.socket?.destroy()
    })
    await expect(
      client.transcribe({
        audio: wav,
        authKind: 'account',
        headers: { 'x-dsh-auth-token': 'tok-dead' },
        origin: dropped.origin,
        onAccountTransportFailure: probe,
      })
    ).rejects.toMatchObject({ code: 'sign-in-required' })
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('aborts in-flight transcription cleanly via AbortSignal without unhandled rejections', async () => {
    const wav = makeCanonicalWav(1600)
    const silentDouble = await startAsrDouble(() => {
      // keep open intentionally
    })
    const client = new DeepSeekAsrClient()
    const controller = new AbortController()
    const promise = client.transcribe({
      audio: wav,
      authKind: 'api-key-voice',
      headers: { authorization: 'Bearer sk-abort' },
      origin: silentDouble.origin,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 30)
    await expect(promise).rejects.toThrow()
    expect(controller.signal.aborted).toBe(true)
  })
})

describe('Phase 34 M1 · VoiceService 凭据优先级、防跨轨扣费、抢占与热重启清理', () => {
  it('resolves credentials in auto order, reads raw llmProviders key, and never leaks secrets in state', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', 'sk-env-secret-11111')
    const env = await createVoiceEnv()
    await env.configPatch.applyPatch((p) => {
      p.activeLlmProvider = 'ds-main'
      p.llmProviders = {
        'ds-main': {
          id: 'ds-main',
          provider: 'deepseek',
          label: 'DeepSeek',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-llm-secret-22222',
          enabled: true,
        },
      }
      return p
    })

    // Env < LLM
    let state = await env.voice.getState()
    expect(state.credentials.effectiveAuthKind).toBe('api-key-llm')
    expect(JSON.stringify(state)).not.toContain('sk-env-secret-11111')
    expect(JSON.stringify(state)).not.toContain('sk-llm-secret-22222')

    // LLM < Voice dedicated API key
    state = await env.voice.setApiKey('sk-voice-secret-33333')
    expect(state.credentials.effectiveAuthKind).toBe('api-key-voice')
    expect(JSON.stringify(state)).not.toContain('sk-voice-secret-33333')

    // Voice key < Account token
    const bridge: VoiceAccountBridge = {
      getState: () => ({ ...createEmptyDeepSeekAccountState(), status: 'signed-in' }),
      hasCredential: () => true,
      resolveCredential: async () => ({
        headers: { 'x-dsh-auth-token': 'tok-account-secret-44444' },
      }),
    }
    env.voice.setAccountBridge(bridge)
    state = await env.voice.getState()
    expect(state.credentials.effectiveAuthKind).toBe('account')
    expect(JSON.stringify(state)).not.toContain('tok-account-secret-44444')

    // authPreference: 'api-key' skips account
    await env.voice.updateConfig({ authPreference: 'api-key' })
    state = await env.voice.getState()
    expect(state.credentials.effectiveAuthKind).toBe('api-key-voice')

    // authPreference: 'account' with signed-out reports sign-in-required
    env.voice.setAccountBridge(null)
    await env.voice.updateConfig({ authPreference: 'account' })
    state = await env.voice.getState()
    expect(state.credentials.effectiveAuthKind).toBeNull()
    expect(state.credentials.unavailableReason).toBe('sign-in-required')
  })

  it('never silently falls back across billing tracks on 401', async () => {
    const double = await startAsrDouble(jsonReply(401, { error: { message: 'token expired' } }))
    const env = await createVoiceEnv()
    await env.voice.updateConfig({ inferenceOrigin: double.origin })
    await env.voice.setApiKey('sk-fallback-must-not-be-used')

    let hasAcc = true
    const bridge: VoiceAccountBridge = {
      getState: () => ({
        ...createEmptyDeepSeekAccountState(),
        status: hasAcc ? 'signed-in' : 'signed-out',
      }),
      hasCredential: () => hasAcc,
      resolveCredential: async () =>
        hasAcc
          ? {
              headers: { 'x-dsh-auth-token': 'tok-bad' },
              onRejected: () => {
                hasAcc = false
              },
            }
          : null,
    }
    env.voice.setAccountBridge(bridge)

    const begin = await env.voice.beginSession({ source: 'dock' })
    expect(begin.allowed).toBe(true)
    const audioBase64 = Buffer.from(makeCanonicalWav(1600)).toString('base64')
    const res = await env.voice.transcribe({ sessionId: begin.sessionId!, audioBase64 })
    expect(res).toMatchObject({ ok: false, code: 'sign-in-required', authKind: 'account' })
    expect(double.requests).toHaveLength(1)
    expect(hasAcc).toBe(false)
  })

  it('preempts previous session, delivers launcher context with skipAutoListen, and cleans up on dispose', async () => {
    const toggleCalls: Array<{ view: string | null; ctx?: string | OverlayViewContext }> = []
    const env = await createVoiceEnv({
      toggleOverlayView: (view, ctx) => toggleCalls.push({ view, ctx }),
    })
    await env.voice.setApiKey('sk-test-key')

    const s1 = await env.voice.beginSession({ source: 'dock', ownerWindowRole: 'desktop' })
    const s2 = await env.voice.beginSession({ source: 'launcher-auto', ownerWindowRole: 'overlay' })
    expect(s1.allowed && s2.allowed).toBe(true)
    const cancelCmd = env.broadcasted.find(
      (b) =>
        b.event === 'voice:command' &&
        (b.payload as VoiceCommandEvent).sessionId === s1.sessionId &&
        (b.payload as VoiceCommandEvent).action === 'cancel'
    )
    expect(cancelCmd).toBeDefined()

    const delivery = await env.voice.deliverTranscript({
      sessionId: s2.sessionId!,
      source: 'dock',
      text: '打开终端',
    })
    expect(delivery.deliveredTo).toBe('launcher')
    expect(toggleCalls).toHaveLength(1)
    expect(toggleCalls[0].view).toBe('launcher')
    expect(toggleCalls[0].ctx).toMatchObject({
      initialQuery: '打开终端',
      skipAutoListen: true,
    })
    expect((toggleCalls[0].ctx as { nonce?: number }).nonce).toBeTypeOf('number')

    const deliveredEvt = env.broadcasted.find(
      (b) =>
        b.event === 'voice:transcript-delivered' &&
        (b.payload as VoiceTranscriptDeliveredEvent).text === '打开终端'
    )
    expect(deliveredEvt).toBeDefined()

    // Dispose simulates shell.rebootHost
    await env.ctx.fiber.dispose()
    const afterDisposeCancel = env.broadcasted.find(
      (b) =>
        b.event === 'voice:command' &&
        (b.payload as VoiceCommandEvent).sessionId === s2.sessionId &&
        (b.payload as VoiceCommandEvent).action === 'cancel'
    )
    expect(afterDisposeCancel).toBeDefined()
    // Ensure SpeechTranscriptionError class exported cleanly
    expect(new SpeechTranscriptionError('timeout', 't').code).toBe('timeout')
  })

  it('preserves non-default config across consecutive partial updateConfig calls and clears optional fields via null or empty string', async () => {
    const env = await createVoiceEnv()
    const first = await env.voice.updateConfig({
      autoListenOnLauncherOpen: true,
      vadSilenceMs: 2200,
      preferredDeviceId: 'mic-1',
      inferenceOrigin: 'http://127.0.0.1:8787',
      platformOrigin: 'https://platform.deepseek.com',
    })
    expect(first).toMatchObject({
      autoListenOnLauncherOpen: true,
      vadSilenceMs: 2200,
      preferredDeviceId: 'mic-1',
      inferenceOrigin: 'http://127.0.0.1:8787',
      platformOrigin: 'https://platform.deepseek.com',
    })

    const second = await env.voice.updateConfig({ authPreference: 'api-key' })
    expect(second).toMatchObject({
      authPreference: 'api-key',
      autoListenOnLauncherOpen: true,
      vadSilenceMs: 2200,
      preferredDeviceId: 'mic-1',
      inferenceOrigin: 'http://127.0.0.1:8787',
      platformOrigin: 'https://platform.deepseek.com',
    })

    const cleared = await env.voice.updateConfig({
      preferredDeviceId: null,
      inferenceOrigin: '',
      platformOrigin: null,
    })
    expect(cleared.preferredDeviceId).toBeUndefined()
    expect(cleared.inferenceOrigin).toBeUndefined()
    expect(cleared.platformOrigin).toBeUndefined()
    expect(cleared.autoListenOnLauncherOpen).toBe(true)
    expect(cleared.vadSilenceMs).toBe(2200)
    expect(cleared.authPreference).toBe('api-key')

    const mergedAfterClear = await env.configPatch.getMerged()
    expect(mergedAfterClear.voice?.preferredDeviceId).toBeUndefined()
    expect(mergedAfterClear.voice?.inferenceOrigin).toBeUndefined()
    expect(mergedAfterClear.voice?.platformOrigin).toBeUndefined()

    await env.voice.updateConfig({ preferredDeviceId: 'mic-2' })
    const clearedByEmpty = await env.voice.updateConfig({ preferredDeviceId: '' })
    expect(clearedByEmpty.preferredDeviceId).toBeUndefined()
  })

  it('guards transcribe against same-session reentrancy, post-await cancellation/preemption zombies, and dispose during beginSession', async () => {
    const double = await startAsrDouble((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'ok' }))
      }, 30)
    })
    const env = await createVoiceEnv()
    await env.voice.updateConfig({ inferenceOrigin: double.origin })
    await env.voice.setApiKey('sk-reentry-test')
    const audioBase64 = Buffer.from(makeCanonicalWav(1600)).toString('base64')

    // A) Concurrent double transcribe for the same sessionId hits ASR only once
    const s1 = await env.voice.beginSession({ source: 'dock' })
    expect(s1.allowed).toBe(true)
    const [rA, rB] = await Promise.all([
      env.voice.transcribe({ sessionId: s1.sessionId!, audioBase64 }),
      env.voice.transcribe({ sessionId: s1.sessionId!, audioBase64 }),
    ])
    const successes = [rA, rB].filter((r) => r.ok)
    const failures = [rA, rB].filter((r) => !r.ok)
    expect(successes).toHaveLength(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]).toMatchObject({ ok: false, code: 'service-error' })
    expect(double.requests).toHaveLength(1)

    // B) Cancel while resolveCredential is pending emits no zombie event
    let releaseCred!: () => void
    let credStarted!: () => void
    let credStartedPromise = new Promise<void>((resolve) => {
      credStarted = resolve
    })
    let mode: 'ok' | 'hang-resolve' | 'hang-reject' = 'hang-resolve'
    let hasAcc = true
    const hangBridge: VoiceAccountBridge = {
      getState: () => ({
        ...createEmptyDeepSeekAccountState(),
        status: hasAcc ? 'signed-in' : 'signed-out',
      }),
      hasCredential: () => hasAcc,
      resolveCredential: async () => {
        if (mode === 'ok') return { headers: { 'x-dsh-auth-token': 'tok-ok' } }
        credStarted()
        await new Promise<void>((resolve) => {
          releaseCred = resolve
        })
        if (mode === 'hang-reject') throw new Error('boom-after-cancel')
        return { headers: { 'x-dsh-auth-token': 'tok-late' } }
      },
    }
    env.voice.setAccountBridge(hangBridge)

    const s2 = await env.voice.beginSession({ source: 'dock' })
    expect(s2.allowed).toBe(true)
    const t2 = env.voice.transcribe({ sessionId: s2.sessionId!, audioBase64 })
    await credStartedPromise
    expect(env.voice.cancelSession(s2.sessionId!)).toBe(true)
    const markAfterCancel = env.broadcasted.length
    releaseCred()
    const res2 = await t2
    expect(res2).toMatchObject({ ok: false, code: 'service-error', message: 'Transcription cancelled' })
    expect(double.requests).toHaveLength(1)
    expect(
      env.broadcasted
        .slice(markAfterCancel)
        .filter((b) => b.event === 'voice:session-updated')
    ).toHaveLength(0)

    // C) Preempt while resolveCredential rejects later emits no zombie error event
    credStartedPromise = new Promise<void>((resolve) => {
      credStarted = resolve
    })
    mode = 'hang-reject'
    const s3 = await env.voice.beginSession({ source: 'dock' })
    expect(s3.allowed).toBe(true)
    const t3 = env.voice.transcribe({ sessionId: s3.sessionId!, audioBase64 })
    await credStartedPromise
    mode = 'ok'
    const s4 = await env.voice.beginSession({ source: 'launcher-manual' })
    expect(s4.allowed).toBe(true)
    const markAfterPreempt = env.broadcasted.length
    releaseCred()
    const res3 = await t3
    expect(res3).toMatchObject({ ok: false, code: 'service-error', message: 'Transcription cancelled' })
    expect(
      env.broadcasted
        .slice(markAfterPreempt)
        .filter(
          (b) =>
            b.event === 'voice:session-updated' &&
            (b.payload as VoiceSessionSnapshot | null)?.sessionId === s3.sessionId
        )
    ).toHaveLength(0)
    expect((await env.voice.getState()).activeSession?.sessionId).toBe(s4.sessionId)
    env.voice.cancelSession(s4.sessionId!)

    // D) Cancel while syncConfig is pending never broadcasts 'transcribing'
    const s5 = await env.voice.beginSession({ source: 'dock' })
    expect(s5.allowed).toBe(true)
    const origGetMerged = env.configPatch.getMerged.bind(env.configPatch)
    let releaseSync!: () => void
    let syncStarted!: () => void
    const syncStartedPromise = new Promise<void>((resolve) => {
      syncStarted = resolve
    })
    const syncSpy = vi.spyOn(env.configPatch, 'getMerged').mockImplementationOnce(async () => {
      syncStarted()
      await new Promise<void>((resolve) => {
        releaseSync = resolve
      })
      return origGetMerged()
    })
    const t5 = env.voice.transcribe({ sessionId: s5.sessionId!, audioBase64 })
    await syncStartedPromise
    expect(env.voice.cancelSession(s5.sessionId!)).toBe(true)
    releaseSync()
    const res5 = await t5
    syncSpy.mockRestore()
    expect(res5).toMatchObject({ ok: false, code: 'service-error', message: 'Transcription cancelled' })
    expect(
      env.broadcasted.some(
        (b) =>
          b.event === 'voice:session-updated' &&
          (b.payload as VoiceSessionSnapshot | null)?.sessionId === s5.sessionId &&
          (b.payload as VoiceSessionSnapshot | null)?.phase === 'transcribing'
      )
    ).toBe(false)

    // E) Disposing during beginSession await returns disabled without creating a session
    let releaseHasCred!: () => void
    let hasCredStarted!: () => void
    const hasCredStartedPromise = new Promise<void>((resolve) => {
      hasCredStarted = resolve
    })
    env.voice.setAccountBridge({
      getState: () => createEmptyDeepSeekAccountState(),
      hasCredential: async () => {
        hasCredStarted()
        await new Promise<void>((resolve) => {
          releaseHasCred = resolve
        })
        return true
      },
      resolveCredential: async () => null,
    })
    const pendingBegin = env.voice.beginSession({ source: 'dock' })
    await hasCredStartedPromise
    await env.ctx.fiber.dispose()
    const markAfterDispose = env.broadcasted.length
    releaseHasCred()
    const beginAfterDispose = await pendingBegin
    expect(beginAfterDispose).toMatchObject({ allowed: false, reason: 'disabled' })
    expect((env.voice as unknown as { activeSession: unknown }).activeSession).toBeNull()
    expect(
      env.broadcasted
        .slice(markAfterDispose)
        .filter((b) => b.event === 'voice:session-updated')
    ).toHaveLength(0)
  })

  it('skips llmProviders deepseek entries with non-loopback http or embedded URL credentials while allowing loopback http', async () => {
    const double = await startAsrDouble(jsonReply(200, { text: 'loopback-ok' }))
    const env = await createVoiceEnv()

    const setDeepSeekUrl = async (baseUrl: string) => {
      await env.configPatch.applyPatch((p) => {
        p.activeLlmProvider = 'ds-main'
        p.llmProviders = {
          'ds-main': {
            id: 'ds-main',
            provider: 'deepseek',
            label: 'DeepSeek',
            baseUrl,
            model: 'deepseek-chat',
            apiKey: 'sk-llm-url-check',
            enabled: true,
          },
        }
        return p
      })
    }

    await setDeepSeekUrl('http://proxy.example.com/v1')
    let state = await env.voice.getState()
    expect(state.credentials.hasLlmDeepSeekKey).toBe(false)
    expect(state.credentials.effectiveAuthKind).toBeNull()
    expect(await env.voice.beginSession({ source: 'dock' })).toMatchObject({
      allowed: false,
      reason: 'sign-in-required',
    })

    await setDeepSeekUrl('https://user:pass@api.deepseek.com/v1')
    state = await env.voice.getState()
    expect(state.credentials.hasLlmDeepSeekKey).toBe(false)
    expect(state.credentials.effectiveAuthKind).toBeNull()
    expect(await env.voice.beginSession({ source: 'dock' })).toMatchObject({
      allowed: false,
      reason: 'sign-in-required',
    })

    await setDeepSeekUrl(`${double.origin}/v1`)
    state = await env.voice.getState()
    expect(state.credentials.hasLlmDeepSeekKey).toBe(true)
    expect(state.credentials.effectiveAuthKind).toBe('api-key-llm')
    const begin = await env.voice.beginSession({ source: 'dock' })
    expect(begin.allowed).toBe(true)
    const audioBase64 = Buffer.from(makeCanonicalWav(1600)).toString('base64')
    const res = await env.voice.transcribe({ sessionId: begin.sessionId!, audioBase64 })
    expect(res).toMatchObject({ ok: true, text: 'loopback-ok', authKind: 'api-key-llm' })
    expect(double.requests).toHaveLength(1)
  })

  it('defends setApiKey and reportSessionState against malformed IPC args and blocks late recording frames during transcribing', async () => {
    let releaseAsr!: () => void
    let asrArrived!: () => void
    const asrArrivedPromise = new Promise<void>((resolve) => {
      asrArrived = resolve
    })
    const double = await startAsrDouble((_req, res) => {
      asrArrived()
      void new Promise<void>((resolve) => {
        releaseAsr = resolve
      }).then(() => {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'done' }))
      })
    })
    const env = await createVoiceEnv()
    await env.voice.updateConfig({ inferenceOrigin: double.origin })

    await expect(env.voice.setApiKey(123 as unknown as string)).rejects.toMatchObject({
      code: 'api-key-invalid',
    })
    expect(env.voice.reportSessionState(null as unknown as VoiceSessionReport)).toBe(false)

    await env.voice.setApiKey('sk-defense-test')
    const begin = await env.voice.beginSession({ source: 'dock' })
    expect(begin.allowed).toBe(true)
    const audioBase64 = Buffer.from(makeCanonicalWav(1600)).toString('base64')
    const pendingTranscribe = env.voice.transcribe({ sessionId: begin.sessionId!, audioBase64 })
    await asrArrivedPromise

    expect(
      env.voice.reportSessionState({
        sessionId: begin.sessionId!,
        phase: 'recording',
        level: 0.9,
      })
    ).toBe(false)
    expect(
      env.voice.reportSessionState({
        sessionId: begin.sessionId!,
        phase: 'requesting',
        level: 0.2,
      })
    ).toBe(false)
    expect((await env.voice.getState()).activeSession?.phase).toBe('transcribing')

    releaseAsr()
    expect(await pendingTranscribe).toMatchObject({ ok: true, text: 'done' })
  })

  it('broadcasts voice:state-changed when account early TCP reset probe confirms invalidation', async () => {
    const double = await startAsrDouble((_req, res) => {
      res.socket?.destroy()
    })
    const env = await createVoiceEnv()
    await env.voice.updateConfig({ inferenceOrigin: double.origin })

    let signedIn = true
    env.voice.setAccountBridge({
      getState: () => ({
        ...createEmptyDeepSeekAccountState(),
        status: signedIn ? 'signed-in' : 'signed-out',
      }),
      hasCredential: () => signedIn,
      resolveCredential: async () =>
        signedIn
          ? {
              headers: { 'x-dsh-auth-token': 'tok-reset' },
              onTransportFailure: async () => {
                signedIn = false
                return true
              },
            }
          : null,
    })

    const begin = await env.voice.beginSession({ source: 'dock' })
    expect(begin.allowed).toBe(true)
    const markBefore = env.broadcasted.length
    const audioBase64 = Buffer.from(makeCanonicalWav(1600)).toString('base64')
    const res = await env.voice.transcribe({ sessionId: begin.sessionId!, audioBase64 })
    expect(res).toMatchObject({ ok: false, code: 'sign-in-required', authKind: 'account' })
    expect(signedIn).toBe(false)

    const stateEvents = env.broadcasted
      .slice(markBefore)
      .filter((b) => b.event === 'voice:state-changed')
      .map((b) => b.payload as VoiceStateSnapshot)
    expect(
      stateEvents.some(
        (evt) => evt.account.status === 'signed-out' && evt.credentials.hasAccountToken === false
      )
    ).toBe(true)
  })
})
