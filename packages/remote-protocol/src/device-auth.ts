import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  bytesToBase64Url,
  bytesToHex,
  decodeStrictBase64Url,
  utf8Encode,
} from './encoding'

export const DEVICE_AUTH_DOMAIN = 'superagent-remote-auth/1'
export const ED25519_PUBLIC_KEY_BYTES = 32
export const ED25519_SECRET_KEY_BYTES = 32
export const ED25519_SIGNATURE_BYTES = 64

export interface DeviceKeyPair {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export interface SerializedDeviceKeyPair {
  publicKey: string
  secretKey: string
}

export function generateDeviceKeyPair(): DeviceKeyPair {
  const secretKey = ed25519.utils.randomSecretKey()
  const publicKey = ed25519.getPublicKey(secretKey)
  return { publicKey, secretKey }
}

export function serializeDeviceKeyPair(kp: DeviceKeyPair): SerializedDeviceKeyPair {
  return {
    publicKey: bytesToBase64Url(kp.publicKey),
    secretKey: bytesToBase64Url(kp.secretKey),
  }
}

export function deserializeDeviceKeyPair(raw: SerializedDeviceKeyPair): DeviceKeyPair {
  const publicKey = decodeStrictBase64Url(raw.publicKey, ED25519_PUBLIC_KEY_BYTES)
  const secretKey = decodeStrictBase64Url(raw.secretKey, ED25519_SECRET_KEY_BYTES)
  if (!publicKey || !secretKey) {
    throw new Error('Invalid serialized Ed25519 device keypair')
  }
  return { publicKey, secretKey }
}

const INVALID_AUTH_PART_RE = /[\s\r\n]/

function assertValidChallengePart(value: string, fieldName: string): void {
  if (typeof value !== 'string' || !value || INVALID_AUTH_PART_RE.test(value)) {
    throw new Error(`Invalid auth challenge ${fieldName}: must be non-empty without whitespace or newlines`)
  }
}

export function buildAuthChallengeMessage(hostId: string, nonce: string): Uint8Array {
  assertValidChallengePart(hostId, 'hostId')
  assertValidChallengePart(nonce, 'nonce')
  return utf8Encode(`${DEVICE_AUTH_DOMAIN}\n${hostId}\n${nonce}`)
}

export function signAuthChallenge(
  secretKey: Uint8Array,
  hostId: string,
  nonce: string
): string {
  if (secretKey.byteLength !== ED25519_SECRET_KEY_BYTES) {
    throw new Error('Invalid Ed25519 secret key length')
  }
  const message = buildAuthChallengeMessage(hostId, nonce)
  const signature = ed25519.sign(message, secretKey)
  return bytesToBase64Url(signature)
}

export function verifyAuthChallenge(
  publicKeyB64Url: string,
  hostId: string,
  nonce: string,
  signatureB64Url: string
): boolean {
  const publicKey = decodeStrictBase64Url(publicKeyB64Url, ED25519_PUBLIC_KEY_BYTES)
  const signature = decodeStrictBase64Url(signatureB64Url, ED25519_SIGNATURE_BYTES)
  if (
    !publicKey ||
    !signature ||
    !hostId ||
    !nonce ||
    INVALID_AUTH_PART_RE.test(hostId) ||
    INVALID_AUTH_PART_RE.test(nonce)
  ) {
    return false
  }
  try {
    const message = buildAuthChallengeMessage(hostId, nonce)
    return ed25519.verify(signature, message, publicKey)
  } catch {
    return false
  }
}

export function computePublicKeyFingerprint(publicKeyB64Url: string): string {
  const bytes = decodeStrictBase64Url(publicKeyB64Url, ED25519_PUBLIC_KEY_BYTES)
  const digest = sha256(bytes ?? utf8Encode(publicKeyB64Url))
  return bytesToHex(digest.subarray(0, 8))
}
