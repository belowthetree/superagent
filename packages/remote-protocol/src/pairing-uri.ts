import { decodeStrictBase64Url } from './encoding'
import { isPreimageRouteId } from './route-auth'

export const PAIRING_URI_PREFIX = 'superagent://pair#'
export const PAIRING_URI_VERSION = 1

export interface PairingUriPayload {
  v: 1
  hostId: string
  name: string
  pk: string
  invite: string
  direct: string[]
  relay?: string
  routeId?: string
}

function isValidWsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:'
  } catch {
    return false
  }
}

export function buildPairingUri(payload: Omit<PairingUriPayload, 'v'> & { v?: 1 }): string {
  const pkBytes = decodeStrictBase64Url(payload.pk, 32)
  if (!pkBytes) {
    throw new Error('Pairing URI requires a valid 32-byte base64url X25519 public key')
  }
  const hostId = payload.hostId.trim()
  const name = payload.name.trim()
  const invite = payload.invite.trim()
  if (!hostId || !name || !invite) {
    throw new Error('Pairing URI requires non-empty hostId, name, and invite')
  }
  const direct = payload.direct
    .map((u) => u.trim())
    .filter((u) => u.length > 0)
  for (const url of direct) {
    if (!isValidWsUrl(url)) {
      throw new Error(`Invalid direct WebSocket URL in pairing URI: ${url}`)
    }
  }
  const relay = payload.relay?.trim() || undefined
  const routeId = payload.routeId?.trim() || undefined
  if (relay) {
    if (!isValidWsUrl(relay)) {
      throw new Error(`Invalid relay WebSocket URL in pairing URI: ${relay}`)
    }
    if (!routeId || !isPreimageRouteId(routeId)) {
      throw new Error('Pairing URI with relay requires a valid rt-<52> routeId')
    }
  } else if (routeId) {
    throw new Error('Pairing URI cannot specify routeId without relay URL')
  }
  if (direct.length === 0 && !relay) {
    throw new Error('Pairing URI requires at least one direct endpoint or relay configuration')
  }

  const params = new URLSearchParams()
  params.set('v', String(PAIRING_URI_VERSION))
  params.set('hostId', hostId)
  params.set('name', name)
  params.set('pk', payload.pk)
  params.set('invite', invite)
  if (direct.length > 0) {
    params.set('direct', direct.map((u) => encodeURIComponent(u)).join(','))
  }
  if (relay && routeId) {
    params.set('relay', relay)
    params.set('routeId', routeId)
  }
  return `${PAIRING_URI_PREFIX}${params.toString()}`
}

export type ParsePairingUriResult =
  | { ok: true; data: PairingUriPayload }
  | { ok: false; error: string }

export function parsePairingUri(rawUri: string): ParsePairingUriResult {
  if (typeof rawUri !== 'string') {
    return { ok: false, error: '配对链接必须为字符串' }
  }
  const trimmed = rawUri.trim()
  if (!trimmed.startsWith('superagent://pair')) {
    return { ok: false, error: '配对链接必须以 superagent://pair# 开头' }
  }
  const hashIdx = trimmed.indexOf('#')
  if (hashIdx < 0) {
    return { ok: false, error: '配对链接参数必须置于 # fragment 中' }
  }
  const beforeHash = trimmed.slice(0, hashIdx)
  if (beforeHash.includes('?')) {
    return { ok: false, error: '出于安全原因，配对链接禁止在 query string 中传递参数' }
  }
  if (beforeHash !== 'superagent://pair') {
    return { ok: false, error: '非法配对链接路径' }
  }
  const fragment = trimmed.slice(hashIdx + 1)
  if (!fragment) {
    return { ok: false, error: '配对链接 fragment 为空' }
  }
  const params = new URLSearchParams(fragment)
  const vRaw = params.get('v')
  if (vRaw !== String(PAIRING_URI_VERSION)) {
    return { ok: false, error: `不支持的配对协议版本: ${vRaw ?? '缺失'}` }
  }
  const hostId = (params.get('hostId') ?? '').trim()
  const name = (params.get('name') ?? '').trim()
  const pk = (params.get('pk') ?? '').trim()
  const invite = (params.get('invite') ?? '').trim()
  if (!hostId || !name || !pk || !invite) {
    return { ok: false, error: '配对链接缺少必要字段 (hostId / name / pk / invite)' }
  }
  if (!decodeStrictBase64Url(pk, 32)) {
    return { ok: false, error: '配对链接中的主机公钥 pk 格式非法（需 32 字节 X25519 base64url）' }
  }

  const directRaw = (params.get('direct') ?? '').trim()
  const direct: string[] = []
  if (directRaw.length > 0) {
    for (const part of directRaw.split(',')) {
      const cleaned = part.trim()
      if (!cleaned) continue
      let decoded: string
      try {
        decoded = decodeURIComponent(cleaned)
      } catch {
        return { ok: false, error: `配对链接 direct 地址编码非法: ${cleaned}` }
      }
      if (!isValidWsUrl(decoded)) {
        return { ok: false, error: `配对链接 direct 地址必须是 ws:// 或 wss://: ${decoded}` }
      }
      direct.push(decoded)
    }
  }

  const relayRaw = (params.get('relay') ?? '').trim()
  const routeIdRaw = (params.get('routeId') ?? '').trim()
  let relay: string | undefined
  let routeId: string | undefined
  if (relayRaw || routeIdRaw) {
    if (!relayRaw || !isValidWsUrl(relayRaw)) {
      return { ok: false, error: '配对链接 relay 地址必须是合法的 ws:// 或 wss://' }
    }
    if (!routeIdRaw || !isPreimageRouteId(routeIdRaw)) {
      return { ok: false, error: '配对链接 routeId 必须是合法的 rt-<52> 标识' }
    }
    relay = relayRaw
    routeId = routeIdRaw
  }

  if (direct.length === 0 && !relay) {
    return { ok: false, error: '配对链接必须至少包含一个直连地址或中继路由' }
  }

  return {
    ok: true,
    data: {
      v: 1,
      hostId,
      name,
      pk,
      invite,
      direct,
      ...(relay && routeId ? { relay, routeId } : {}),
    },
  }
}
