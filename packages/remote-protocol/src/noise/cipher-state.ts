import { chacha20poly1305 } from '@noble/ciphers/chacha.js'

/** Noise spec §5.1 CipherState for ChaChaPoly. Nonce is 4 zero bytes + 64-bit LE n. */

export const NOISE_TAG_BYTES = 16
export const NOISE_MAX_MESSAGE_BYTES = 65535
const MAX_NONCE = (1n << 64n) - 1n

interface NodeCipher {
  setAAD(buffer: Uint8Array, options?: { plaintextLength?: number }): void
  update(data: Uint8Array): Uint8Array
  final(): Uint8Array
  getAuthTag(): Uint8Array
}

interface NodeDecipher {
  setAuthTag(tag: Uint8Array): void
  setAAD(buffer: Uint8Array, options?: { plaintextLength?: number }): void
  update(data: Uint8Array): Uint8Array
  final(): Uint8Array
}

interface NodeCryptoLike {
  createCipheriv(
    algorithm: 'chacha20-poly1305',
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: number }
  ): NodeCipher
  createDecipheriv(
    algorithm: 'chacha20-poly1305',
    key: Uint8Array,
    iv: Uint8Array,
    options: { authTagLength: number }
  ): NodeDecipher
}

let nodeCryptoResolved = false
let cachedNodeCrypto: NodeCryptoLike | null = null

/**
 * Verifies the runtime's `node:crypto` actually supports `chacha20-poly1305`.
 * Electron links BoringSSL whose `node:crypto` throws `ERR_CRYPTO_UNKNOWN_CIPHER`
 * even though `node:crypto` itself is present.
 */
function supportsNativeChaCha20Poly1305(mod: NodeCryptoLike): boolean {
  try {
    const key = new Uint8Array(32).fill(1)
    const iv = new Uint8Array(12).fill(2)
    const ad = new Uint8Array([3])
    const pt = new Uint8Array([4])

    const cipher = mod.createCipheriv('chacha20-poly1305', key, iv, {
      authTagLength: NOISE_TAG_BYTES,
    })
    cipher.setAAD(ad, { plaintextLength: pt.byteLength })
    const p1 = cipher.update(pt)
    const p2 = cipher.final()
    const tag = cipher.getAuthTag()
    if (tag.byteLength !== NOISE_TAG_BYTES) return false

    const ct = new Uint8Array(p1.byteLength + p2.byteLength)
    ct.set(p1, 0)
    ct.set(p2, p1.byteLength)

    const decipher = mod.createDecipheriv('chacha20-poly1305', key, iv, {
      authTagLength: NOISE_TAG_BYTES,
    })
    decipher.setAAD(ad, { plaintextLength: ct.byteLength })
    decipher.setAuthTag(tag)
    const d1 = decipher.update(ct)
    const d2 = decipher.final()
    if (d1.byteLength + d2.byteLength !== pt.byteLength) return false
    return (d1.byteLength > 0 ? d1[0] : d2[0]) === pt[0]
  } catch {
    return false
  }
}

/**
 * Dynamically probes `node:crypto` without static `node:` imports so browser / Vite /
 * Cloudflare Worker bundles stay clean while Node hosts get native OpenSSL ChaCha20-Poly1305.
 * Falls back to `@noble/ciphers` when `chacha20-poly1305` is unavailable (e.g. Electron BoringSSL).
 */
function getNodeCrypto(): NodeCryptoLike | null {
  if (nodeCryptoResolved) return cachedNodeCrypto
  nodeCryptoResolved = true
  try {
    const proc = (globalThis as {
      process?: { getBuiltinModule?: (id: string) => unknown }
    }).process
    const mod = proc?.getBuiltinModule?.('node:crypto') as Partial<NodeCryptoLike> | undefined
    if (
      mod &&
      typeof mod.createCipheriv === 'function' &&
      typeof mod.createDecipheriv === 'function' &&
      supportsNativeChaCha20Poly1305(mod as NodeCryptoLike)
    ) {
      cachedNodeCrypto = mod as NodeCryptoLike
    }
  } catch {
    cachedNodeCrypto = null
  }
  return cachedNodeCrypto
}

export class NoiseProtocolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoiseProtocolError'
  }
}

export class CipherState {
  private k: Uint8Array | null = null
  private n = 0n

  initializeKey(key: Uint8Array | null, nonce = 0n): void {
    if (this.k) this.k.fill(0)
    this.k = key ? key.slice() : null
    this.n = nonce
  }

  hasKey(): boolean {
    return this.k !== null
  }

  nonce(): bigint {
    return this.n
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (this.k === null) return plaintext.slice()
    const nonce = this.takeNonce()
    const nc = getNodeCrypto()
    if (nc) {
      const cipher = nc.createCipheriv('chacha20-poly1305', this.k, nonce, {
        authTagLength: NOISE_TAG_BYTES,
      })
      if (ad.byteLength > 0) {
        cipher.setAAD(ad, { plaintextLength: plaintext.byteLength })
      }
      const part1 = cipher.update(plaintext)
      const part2 = cipher.final()
      const tag = cipher.getAuthTag()
      const out = new Uint8Array(part1.byteLength + part2.byteLength + tag.byteLength)
      out.set(part1, 0)
      out.set(part2, part1.byteLength)
      out.set(tag, part1.byteLength + part2.byteLength)
      return out
    }
    return chacha20poly1305(this.k, nonce, ad).encrypt(plaintext)
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (this.k === null) return ciphertext.slice()
    if (this.n === MAX_NONCE) throw new NoiseProtocolError('nonce exhausted')
    const nonce = encodeNonce(this.n)
    let plaintext: Uint8Array
    try {
      const nc = getNodeCrypto()
      if (nc) {
        if (ciphertext.byteLength < NOISE_TAG_BYTES) {
          throw new NoiseProtocolError('authentication failed')
        }
        const bodyLen = ciphertext.byteLength - NOISE_TAG_BYTES
        const body = ciphertext.subarray(0, bodyLen)
        const tag = ciphertext.subarray(bodyLen)
        const decipher = nc.createDecipheriv('chacha20-poly1305', this.k, nonce, {
          authTagLength: NOISE_TAG_BYTES,
        })
        if (ad.byteLength > 0) {
          decipher.setAAD(ad, { plaintextLength: bodyLen })
        }
        decipher.setAuthTag(tag)
        const part1 = decipher.update(body)
        const part2 = decipher.final()
        const out = new Uint8Array(part1.byteLength + part2.byteLength)
        out.set(part1, 0)
        out.set(part2, part1.byteLength)
        plaintext = out
      } else {
        plaintext = chacha20poly1305(this.k, nonce, ad).decrypt(ciphertext)
      }
    } catch {
      throw new NoiseProtocolError('authentication failed')
    }
    // Advance receive counter ONLY after AEAD tag verification succeeds.
    this.n += 1n
    return plaintext
  }

  /** Synchronously reserves the next nonce so concurrent senders never collide. */
  private takeNonce(): Uint8Array {
    if (this.n === MAX_NONCE) throw new NoiseProtocolError('nonce exhausted')
    const nonce = encodeNonce(this.n)
    this.n += 1n
    return nonce
  }

  clear(): void {
    this.k?.fill(0)
    this.k = null
    this.n = MAX_NONCE
  }
}

function encodeNonce(n: bigint): Uint8Array {
  const nonce = new Uint8Array(12)
  let value = n
  for (let i = 4; i < 12; i += 1) {
    nonce[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return nonce
}
