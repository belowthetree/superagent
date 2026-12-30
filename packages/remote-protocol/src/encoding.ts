const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE32_LOWER_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
const STRICT_BASE64URL_RE = /^[A-Za-z0-9_-]*$/

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

const BASE64_LOOKUP = new Int16Array(128).fill(-1)
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_LOOKUP[BASE64_ALPHABET.charCodeAt(i)] = i
}

export function utf8Encode(text: string): Uint8Array {
  return textEncoder.encode(text)
}

export function utf8Decode(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.byteLength
  }
  return out
}

export function randomBytes(length: number): Uint8Array {
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint8Array) => Uint8Array } }).crypto
  if (!cryptoObj?.getRandomValues) {
    throw new Error('No secure PRNG available (missing crypto.getRandomValues)')
  }
  const out = new Uint8Array(length)
  cryptoObj.getRandomValues(out)
  return out
}

export function constantTimeEqualBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  let diff = 0
  for (let i = 0; i < left.byteLength; i += 1) {
    diff |= left[i] ^ right[i]
  }
  return diff === 0
}

export function constantTimeEqualAscii(left: string, right: string): boolean {
  if (left.length !== right.length) return false
  let diff = 0
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i)
  }
  return diff === 0
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  const len = bytes.byteLength
  let i = 0
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out +=
      BASE64_ALPHABET[(n >>> 18) & 0x3f] +
      BASE64_ALPHABET[(n >>> 12) & 0x3f] +
      BASE64_ALPHABET[(n >>> 6) & 0x3f] +
      BASE64_ALPHABET[n & 0x3f]
  }
  if (i < len) {
    const b0 = bytes[i]
    const b1 = i + 1 < len ? bytes[i + 1] : 0
    const n = (b0 << 16) | (b1 << 8)
    out += BASE64_ALPHABET[(n >>> 18) & 0x3f]
    out += BASE64_ALPHABET[(n >>> 12) & 0x3f]
    out += i + 1 < len ? BASE64_ALPHABET[(n >>> 6) & 0x3f] : '='
    out += '='
  }
  return out
}

export function base64ToBytes(input: string): Uint8Array {
  if (typeof input !== 'string') {
    throw new Error('Invalid base64 input')
  }
  const clean = input.trim()
  if (clean.length === 0) return new Uint8Array(0)
  if (clean.length % 4 !== 0) {
    throw new Error('Invalid base64 length')
  }
  let padding = 0
  if (clean.endsWith('==')) padding = 2
  else if (clean.endsWith('=')) padding = 1

  const outLen = (clean.length / 4) * 3 - padding
  const out = new Uint8Array(outLen)
  let outIdx = 0

  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i)
    const c1 = clean.charCodeAt(i + 1)
    const c2 = clean.charCodeAt(i + 2)
    const c3 = clean.charCodeAt(i + 3)
    const isLast = i + 4 === clean.length

    const v0 = c0 < 128 ? BASE64_LOOKUP[c0] : -1
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1] : -1
    if (v0 < 0 || v1 < 0) throw new Error('Invalid base64 character')

    if (isLast && padding === 2) {
      if (c2 !== 61 || c3 !== 61) throw new Error('Invalid base64 padding')
      out[outIdx++] = (v0 << 2) | (v1 >>> 4)
    } else if (isLast && padding === 1) {
      const v2 = c2 < 128 ? BASE64_LOOKUP[c2] : -1
      if (v2 < 0 || c3 !== 61) throw new Error('Invalid base64 padding')
      out[outIdx++] = (v0 << 2) | (v1 >>> 4)
      out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
    } else {
      const v2 = c2 < 128 ? BASE64_LOOKUP[c2] : -1
      const v3 = c3 < 128 ? BASE64_LOOKUP[c3] : -1
      if (v2 < 0 || v3 < 0) throw new Error('Invalid base64 character')
      out[outIdx++] = (v0 << 2) | (v1 >>> 4)
      out[outIdx++] = ((v1 & 0x0f) << 4) | (v2 >>> 2)
      out[outIdx++] = ((v2 & 0x03) << 6) | v3
    }
  }
  return out
}

export function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

export function base64UrlToBytes(input: string): Uint8Array {
  if (typeof input !== 'string' || !STRICT_BASE64URL_RE.test(input)) {
    throw new Error('Invalid base64url input')
  }
  if (input.length === 0) return new Uint8Array(0)
  const mod = input.length % 4
  if (mod === 1) throw new Error('Invalid base64url length')
  const padLen = mod === 0 ? 0 : 4 - mod
  const padded = `${input.replace(/-/g, '+').replace(/_/g, '/')}${'='.repeat(padLen)}`
  return base64ToBytes(padded)
}

export function decodeStrictBase64Url(input: string, expectedBytes: number): Uint8Array | null {
  if (typeof input !== 'string' || !STRICT_BASE64URL_RE.test(input)) return null
  const expectedChars = Math.ceil((expectedBytes * 4) / 3)
  if (input.length !== expectedChars) return null
  try {
    const bytes = base64UrlToBytes(input)
    if (bytes.byteLength !== expectedBytes) return null
    if (bytesToBase64Url(bytes) !== input) return null
    return bytes
  } catch {
    return null
  }
}

export function encodeBase32LowerNoPad(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (let i = 0; i < bytes.byteLength; i += 1) {
    buffer = (buffer << 8) | bytes[i]
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += BASE32_LOWER_ALPHABET[(buffer >>> bits) & 0x1f]
    }
  }
  if (bits > 0) {
    out += BASE32_LOWER_ALPHABET[(buffer << (5 - bits)) & 0x1f]
  }
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

export function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}
