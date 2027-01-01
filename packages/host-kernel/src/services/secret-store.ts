import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import { writeAtomic } from './config-patch'
import type { SecretCipher, SecretStoreServiceContract } from '../types'
import '../types'

export const SECRETS_FILENAME = 'secrets.enc.json'
const SECRET_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/

interface StoredSecretEntry {
  cipherBase64: string
  updatedAt: number
}

interface SecretStoreFile {
  version: 1
  entries: Record<string, StoredSecretEntry>
}

export class SecretStoreError extends Error {
  readonly code = 'storage' as const

  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SecretStoreError'
  }
}

function assertValidSecretKey(key: string): void {
  if (!SECRET_KEY_RE.test(key)) {
    throw new SecretStoreError(`Invalid secret key name: ${key}`)
  }
}

function emptyStore(): SecretStoreFile {
  return { version: 1, entries: {} }
}

/**
 * 宿主加密凭据存储（`ctx.secrets`）。
 *
 * 加密实现经 `HostRuntimeDeps.secretCipher` 注入（生产态在 Electron 主进程绑定 `safeStorage`，
 * 单测注入确定性内存加密器）。若 `isAvailable()` 为 `false`，所有写入严格 fail-closed 拒绝，
 * 绝不退化为明文落盘。
 */
export class SecretStoreService extends Service implements SecretStoreServiceContract {
  static readonly provide = 'secrets'
  static readonly inject = ['hostDeps']

  readonly filePath: string
  private readonly cipher: SecretCipher | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(ctx: Context) {
    super(ctx, 'secrets')
    this.filePath = path.join(ctx.hostDeps.userdataDir, SECRETS_FILENAME)
    this.cipher = ctx.hostDeps.secretCipher
  }

  isAvailable(): boolean {
    try {
      return Boolean(this.cipher?.isAvailable())
    } catch {
      return false
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn, fn)
    this.queue = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  private async readStoreFile(): Promise<SecretStoreFile> {
    if (!fs.existsSync(this.filePath)) {
      return emptyStore()
    }
    let raw: string
    try {
      raw = await fsp.readFile(this.filePath, 'utf8')
    } catch (err) {
      throw new SecretStoreError('Failed to read secret store file', { cause: err })
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw new SecretStoreError('Secret store file is corrupted (invalid JSON)', { cause: err })
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { entries?: unknown }).entries !== 'object' ||
      (parsed as { entries?: unknown }).entries === null ||
      Array.isArray((parsed as { entries?: unknown }).entries)
    ) {
      throw new SecretStoreError('Secret store file has an invalid schema')
    }
    const entries: Record<string, StoredSecretEntry> = {}
    for (const [k, v] of Object.entries((parsed as { entries: Record<string, unknown> }).entries)) {
      if (
        v &&
        typeof v === 'object' &&
        !Array.isArray(v) &&
        typeof (v as { cipherBase64?: unknown }).cipherBase64 === 'string' &&
        typeof (v as { updatedAt?: unknown }).updatedAt === 'number'
      ) {
        entries[k] = {
          cipherBase64: (v as StoredSecretEntry).cipherBase64,
          updatedAt: (v as StoredSecretEntry).updatedAt,
        }
      }
    }
    return { version: 1, entries }
  }

  private async writeStoreFile(store: SecretStoreFile): Promise<void> {
    try {
      await writeAtomic(this.filePath, JSON.stringify(store, null, 2))
    } catch (err) {
      throw new SecretStoreError('Failed to persist secret store file', { cause: err })
    }
  }

  async has(key: string): Promise<boolean> {
    assertValidSecretKey(key)
    const store = await this.readStoreFile()
    return Object.prototype.hasOwnProperty.call(store.entries, key)
  }

  async listKeys(): Promise<string[]> {
    const store = await this.readStoreFile()
    return Object.keys(store.entries)
  }

  async get(key: string): Promise<string | null> {
    assertValidSecretKey(key)
    const store = await this.readStoreFile()
    const entry = store.entries[key]
    if (!entry) return null
    if (!this.isAvailable() || !this.cipher) {
      throw new SecretStoreError('Secure OS credential encryption is unavailable')
    }
    try {
      const cipherBuf = Buffer.from(entry.cipherBase64, 'base64')
      if (cipherBuf.byteLength === 0 || cipherBuf.toString('base64') !== entry.cipherBase64) {
        throw new Error('Corrupted ciphertext encoding')
      }
      return this.cipher.decrypt(cipherBuf)
    } catch (err) {
      throw new SecretStoreError(`Failed to decrypt secret entry "${key}"`, { cause: err })
    }
  }

  async set(key: string, plaintext: string): Promise<void> {
    assertValidSecretKey(key)
    if (typeof plaintext !== 'string' || plaintext.length === 0) {
      throw new SecretStoreError('Secret value must be a non-empty string')
    }
    if (!this.isAvailable() || !this.cipher) {
      throw new SecretStoreError('Secure OS credential encryption is unavailable; refusing plaintext storage')
    }
    let encrypted: Buffer
    try {
      encrypted = this.cipher.encrypt(plaintext)
    } catch (err) {
      throw new SecretStoreError(`Failed to encrypt secret entry "${key}"`, { cause: err })
    }
    await this.enqueue(async () => {
      const store = await this.readStoreFile()
      store.entries[key] = {
        cipherBase64: encrypted.toString('base64'),
        updatedAt: Date.now(),
      }
      await this.writeStoreFile(store)
    })
  }

  async delete(key: string): Promise<boolean> {
    assertValidSecretKey(key)
    return this.enqueue(async () => {
      if (!fs.existsSync(this.filePath)) return false
      const store = await this.readStoreFile()
      if (!Object.prototype.hasOwnProperty.call(store.entries, key)) {
        return false
      }
      delete store.entries[key]
      await this.writeStoreFile(store)
      return true
    })
  }
}
