import { sha256 } from '@noble/hashes/sha2.js'
import {
  bytesToBase64Url,
  concatBytes,
  constantTimeEqualAscii,
  constantTimeEqualBytes,
  decodeStrictBase64Url,
  encodeBase32LowerNoPad,
  randomBytes,
  utf8Encode,
} from './encoding'

const ROUTE_DOMAIN_PREFIX = utf8Encode('superagent-relay-route/1')
const PREIMAGE_ROUTE_ID_RE = /^rt-[a-z2-7]{52}$/
const ROUTE_SECRET_BYTES = 32

export type RelayRouteAuthErrorReason =
  | 'invalid_route_id'
  | 'missing_auth'
  | 'invalid_auth'
  | 'route_denied'

export type RelayRouteAuthResult =
  | { ok: true }
  | { ok: false; reason: RelayRouteAuthErrorReason }

export function isPreimageRouteId(routeId: string): boolean {
  return typeof routeId === 'string' && PREIMAGE_ROUTE_ID_RE.test(routeId)
}

function deriveRouteIdFromBytes(secretBytes: Uint8Array): string {
  const digest = sha256(concatBytes(ROUTE_DOMAIN_PREFIX, secretBytes))
  return `rt-${encodeBase32LowerNoPad(digest)}`
}

/** Generates a 32-byte CSPRNG route secret encoded as 43-char unpadded base64url. */
export function generateRelayRouteSecret(): string {
  return bytesToBase64Url(randomBytes(ROUTE_SECRET_BYTES))
}

/** Derives the self-proving `rt-<52>` route ID from a 32-byte unpadded base64url secret. */
export function deriveRelayRouteId(secretB64Url: string): string {
  const secretBytes = decodeStrictBase64Url(secretB64Url, ROUTE_SECRET_BYTES)
  if (!secretBytes) {
    throw new Error('Invalid relay route secret (expected 32-byte unpadded base64url)')
  }
  return deriveRouteIdFromBytes(secretBytes)
}

/** Formats the RFC 6750 Bearer authorization header carrying the route preimage secret. */
export function formatRelayPreimageAuthHeader(secretB64Url: string): string {
  const secretBytes = decodeStrictBase64Url(secretB64Url, ROUTE_SECRET_BYTES)
  if (!secretBytes) {
    throw new Error('Invalid relay route secret (expected 32-byte unpadded base64url)')
  }
  return `Bearer preimage.v1.${secretB64Url}`
}

/**
 * Strictly verifies a `role=server` preimage proof against a self-proving `rt-<52>` route ID.
 * No legacy or unauthenticated route IDs are accepted.
 */
export function verifyRelayPreimageAuth(
  routeId: string,
  authHeader: string | null | undefined
): RelayRouteAuthResult {
  if (!isPreimageRouteId(routeId)) {
    return { ok: false, reason: 'invalid_route_id' }
  }
  if (typeof authHeader !== 'string' || authHeader.trim().length === 0) {
    return { ok: false, reason: 'missing_auth' }
  }
  if (authHeader.length < 7 || authHeader.slice(0, 7).toLowerCase() !== 'bearer ') {
    return { ok: false, reason: 'invalid_auth' }
  }
  const token = authHeader.slice(7)
  if (token.length === 0 || /[\s,]/.test(token)) {
    return { ok: false, reason: 'invalid_auth' }
  }
  const segments = token.split('.')
  if (segments.length !== 3 || segments[0] !== 'preimage' || segments[1] !== 'v1') {
    return { ok: false, reason: 'invalid_auth' }
  }
  const secretBytes = decodeStrictBase64Url(segments[2], ROUTE_SECRET_BYTES)
  if (!secretBytes) {
    return { ok: false, reason: 'invalid_auth' }
  }
  const derivedRouteId = deriveRouteIdFromBytes(secretBytes)
  if (!constantTimeEqualAscii(derivedRouteId, routeId)) {
    return { ok: false, reason: 'route_denied' }
  }
  return { ok: true }
}

/** Constant-time verification of optional `X-Relay-Join-Token` without length timing leaks. */
export function verifyRelayJoinToken(
  expectedToken: string | undefined | null,
  providedToken: string | undefined | null
): boolean {
  const expected = typeof expectedToken === 'string' ? expectedToken.trim() : ''
  if (!expected) return true
  const provided = typeof providedToken === 'string' ? providedToken.trim() : ''
  if (!provided) return false
  return constantTimeEqualBytes(sha256(utf8Encode(expected)), sha256(utf8Encode(provided)))
}
