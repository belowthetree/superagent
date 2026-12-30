import { defaultWebSocketFactory, type WebSocketFactory } from '@superagent/remote-client'

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

function parseIpv4(host: string): [number, number, number, number] | null {
  const m = IPV4_RE.exec(host)
  if (!m) return null
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
  return octets as [number, number, number, number]
}

/**
 * Checks whether a hostname/IP is permitted to use cleartext `ws://` transport
 * (application payload is STILL unconditionally protected by Noise NK E2EE).
 *
 * Allowed ranges:
 * - RFC1918 private LAN: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
 * - Tailscale CGNAT: 100.64.0.0/10
 * - Loopback / emulator host alias: localhost, 127.0.0.1, ::1, 10.0.2.2
 * - Local DNS suffixes: *.local, *.lan, *.home.arpa, *.ts.net
 */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const raw = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!raw) return false
  if (raw === 'localhost' || raw === '::1') return true
  if (
    raw.endsWith('.local') ||
    raw.endsWith('.lan') ||
    raw.endsWith('.home.arpa') ||
    raw.endsWith('.ts.net')
  ) {
    return true
  }
  const oct = parseIpv4(raw)
  if (!oct) return false
  const [a, b] = oct
  if (a === 127) return true
  if (a === 10) return true // covers 10.0.0.0/8 and emulator alias 10.0.2.2
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true // Tailscale CGNAT 100.64.0.0/10
  return false
}

export function isAllowedRelayWsUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  return parsed.protocol === 'wss:'
}

export function isAllowedRemoteWsUrl(rawUrl: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol === 'wss:') return true
  if (parsed.protocol === 'ws:') {
    // Reject cleartext relay URLs regardless of host (e.g. role=client&routeId=rt-...).
    if (
      parsed.searchParams.get('role') === 'client' &&
      Boolean(parsed.searchParams.get('routeId'))
    ) {
      return false
    }
    return isPrivateOrLocalHost(parsed.hostname)
  }
  return false
}

export function validateRemoteHostEndpoints(input: {
  direct: readonly string[]
  relay?: string
}): { ok: true } | { ok: false; error: string } {
  for (const url of input.direct) {
    if (!isAllowedRemoteWsUrl(url)) {
      return {
        ok: false,
        error: `已拒绝不安全的直连地址 (${url})：公网直连必须使用 wss://，仅局域网/Tailscale/本机允许 ws://`,
      }
    }
  }
  if (input.relay && !isAllowedRelayWsUrl(input.relay)) {
    return {
      ok: false,
      error: `已拒绝不安全的中继地址 (${input.relay})：全部中继 URL 必须使用 wss://`,
    }
  }
  return { ok: true }
}

export function isSafeExternalHttpUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function createPolicyCheckedWsFactory(
  baseFactory: WebSocketFactory = defaultWebSocketFactory
): WebSocketFactory {
  return (url: string) => {
    if (!isAllowedRemoteWsUrl(url)) {
      throw new Error(
        `已拒绝不安全的明文连接 (${url})：公网直连与中继地址必须使用 wss://`
      )
    }
    return baseFactory(url)
  }
}
