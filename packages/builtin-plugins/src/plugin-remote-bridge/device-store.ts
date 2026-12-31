import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { writeAtomic } from '@superagent/host-kernel'
import {
  REMOTE_PERMISSION_PRESETS,
  bytesToBase64Url,
  computePublicKeyFingerprint,
  decodeStrictBase64Url,
  deriveRelayRouteId,
  generateNoiseKeyPair,
  generateRelayRouteSecret,
  isPreimageRouteId,
  randomBytes,
  type NoiseKeyPair,
} from '@superagent/remote-protocol'
import {
  REMOTE_PERMISSIONS,
  type RemoteDeviceSummary,
  type RemotePermission,
  type RemotePermissionPreset,
} from '@superagent/shared'

export const MAX_ACTIVE_PAIRING_INVITES = 5
export const DEFAULT_INVITE_TTL_SEC = 300

const ALLOWED_PERMISSION_SET = new Set<RemotePermission>(REMOTE_PERMISSIONS)

export interface StoredHostKeyPair {
  hostId: string
  hostName: string
  publicKey: string
  secretKey: string
  createdAt: number
}

export interface StoredRelayRoute {
  routeSecret: string
  routeId: string
  createdAt: number
}

export interface StoredRemoteDevice {
  deviceId: string
  name: string
  platform: string
  publicKey: string
  publicKeyFingerprint: string
  permissions: RemotePermission[]
  createdAt: number
  lastSeenAt?: number
  revokedAt?: number
}

export interface PairingInviteRecord {
  inviteId: string
  token: string
  preset: RemotePermissionPreset
  permissions: RemotePermission[]
  uri: string
  createdAt: number
  expiresAt: number
  used: boolean
}

export function sanitizeRemotePermissions(
  raw: readonly string[] | undefined,
  fallbackPreset: RemotePermissionPreset = 'standard'
): RemotePermission[] {
  const source = Array.isArray(raw) && raw.length > 0
    ? raw
    : REMOTE_PERMISSION_PRESETS[fallbackPreset]
  const seen = new Set<RemotePermission>()
  const out: RemotePermission[] = []
  for (const item of source) {
    const perm = item as RemotePermission
    // desktop.control is strictly disabled in Phase 32 and never granted.
    if (perm === 'desktop.control') continue
    if (ALLOWED_PERMISSION_SET.has(perm) && !seen.has(perm)) {
      seen.add(perm)
      out.push(perm)
    }
  }
  return out
}

export class RemoteDeviceStore {
  readonly remoteDir: string
  readonly hostKeypairPath: string
  readonly relayRoutePath: string
  readonly devicesPath: string

  private hostRecord: StoredHostKeyPair | null = null
  private relayRoute: StoredRelayRoute | null = null
  private devices: StoredRemoteDevice[] | null = null
  private readonly lastPersistedSeenAt = new Map<string, number>()
  private readonly invites = new Map<string, PairingInviteRecord>()
  private readonly invitesByToken = new Map<string, PairingInviteRecord>()
  private writeTail: Promise<unknown> = Promise.resolve()

  constructor(userdataDir: string, private readonly now: () => number = Date.now) {
    this.remoteDir = path.join(userdataDir, 'remote')
    this.hostKeypairPath = path.join(this.remoteDir, 'host-keypair.json')
    this.relayRoutePath = path.join(this.remoteDir, 'relay-route.json')
    this.devicesPath = path.join(this.remoteDir, 'devices.json')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeTail.then(fn, fn)
    this.writeTail = task.then(
      () => undefined,
      () => undefined
    )
    return task
  }

  async ensureHostIdentity(): Promise<{
    hostId: string
    hostName: string
    publicKeyB64Url: string
    keyPair: NoiseKeyPair
  }> {
    return this.enqueue(async () => {
      if (!this.hostRecord) {
        try {
          const raw = await fsp.readFile(this.hostKeypairPath, 'utf8')
          const parsed = JSON.parse(raw) as Partial<StoredHostKeyPair>
          if (
            typeof parsed.hostId === 'string' &&
            parsed.hostId.length > 0 &&
            typeof parsed.publicKey === 'string' &&
            typeof parsed.secretKey === 'string' &&
            decodeStrictBase64Url(parsed.publicKey, 32) &&
            decodeStrictBase64Url(parsed.secretKey, 32)
          ) {
            this.hostRecord = {
              hostId: parsed.hostId,
              hostName:
                typeof parsed.hostName === 'string' && parsed.hostName.trim()
                  ? parsed.hostName.trim()
                  : os.hostname() || 'superagent-pc',
              publicKey: parsed.publicKey,
              secretKey: parsed.secretKey,
              createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : this.now(),
            }
          }
        } catch {
          // generate fresh host identity
        }
      }

      if (!this.hostRecord) {
        const kp = generateNoiseKeyPair()
        const hostId = `host_${crypto.randomBytes(8).toString('hex')}`
        this.hostRecord = {
          hostId,
          hostName: os.hostname() || 'superagent-pc',
          publicKey: bytesToBase64Url(kp.publicKey),
          secretKey: bytesToBase64Url(kp.secretKey),
          createdAt: this.now(),
        }
        await writeAtomic(this.hostKeypairPath, JSON.stringify(this.hostRecord, null, 2))
      }

      const publicKey = decodeStrictBase64Url(this.hostRecord.publicKey, 32)!
      const secretKey = decodeStrictBase64Url(this.hostRecord.secretKey, 32)!
      return {
        hostId: this.hostRecord.hostId,
        hostName: this.hostRecord.hostName,
        publicKeyB64Url: this.hostRecord.publicKey,
        keyPair: { publicKey, secretKey },
      }
    })
  }

  getCachedHostInfo(): { hostId: string; hostName: string; publicKey: string } {
    return {
      hostId: this.hostRecord?.hostId ?? '',
      hostName: this.hostRecord?.hostName ?? (os.hostname() || 'superagent-pc'),
      publicKey: this.hostRecord?.publicKey ?? '',
    }
  }

  async ensureRelayRoute(): Promise<StoredRelayRoute> {
    return this.enqueue(async () => {
      if (!this.relayRoute) {
        try {
          const raw = await fsp.readFile(this.relayRoutePath, 'utf8')
          const parsed = JSON.parse(raw) as Partial<StoredRelayRoute>
          if (
            typeof parsed.routeSecret === 'string' &&
            typeof parsed.routeId === 'string' &&
            isPreimageRouteId(parsed.routeId)
          ) {
            const derived = deriveRelayRouteId(parsed.routeSecret)
            if (derived === parsed.routeId) {
              this.relayRoute = {
                routeSecret: parsed.routeSecret,
                routeId: parsed.routeId,
                createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : this.now(),
              }
            }
          }
        } catch {
          // generate fresh relay route
        }
      }
      if (!this.relayRoute) {
        const routeSecret = generateRelayRouteSecret()
        const routeId = deriveRelayRouteId(routeSecret)
        this.relayRoute = {
          routeSecret,
          routeId,
          createdAt: this.now(),
        }
        await writeAtomic(this.relayRoutePath, JSON.stringify(this.relayRoute, null, 2))
      }
      return { ...this.relayRoute }
    })
  }

  async rotateRelayRoute(): Promise<StoredRelayRoute> {
    return this.enqueue(async () => {
      const routeSecret = generateRelayRouteSecret()
      const routeId = deriveRelayRouteId(routeSecret)
      this.relayRoute = {
        routeSecret,
        routeId,
        createdAt: this.now(),
      }
      await writeAtomic(this.relayRoutePath, JSON.stringify(this.relayRoute, null, 2))
      return { ...this.relayRoute }
    })
  }

  getCachedRelayRouteId(): string | undefined {
    return this.relayRoute?.routeId
  }

  private async loadDevicesLocked(): Promise<StoredRemoteDevice[]> {
    if (this.devices) return this.devices
    try {
      const raw = await fsp.readFile(this.devicesPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        this.devices = parsed.filter(
          (item): item is StoredRemoteDevice =>
            item &&
            typeof item === 'object' &&
            typeof item.deviceId === 'string' &&
            typeof item.publicKey === 'string' &&
            Array.isArray(item.permissions)
        )
        return this.devices
      }
    } catch {
      // missing or corrupted -> start empty
    }
    this.devices = []
    return this.devices
  }

  private async saveDevicesLocked(list: StoredRemoteDevice[]): Promise<void> {
    this.devices = list
    await writeAtomic(this.devicesPath, JSON.stringify(list, null, 2))
  }

  async listDevices(): Promise<StoredRemoteDevice[]> {
    return this.enqueue(async () => {
      const list = await this.loadDevicesLocked()
      return list.map((d) => ({ ...d, permissions: [...d.permissions] }))
    })
  }

  async getDevice(deviceId: string): Promise<StoredRemoteDevice | null> {
    const list = await this.listDevices()
    return list.find((d) => d.deviceId === deviceId) ?? null
  }

  async registerDevice(input: {
    name: string
    platform: string
    publicKey: string
    permissions: RemotePermission[]
  }): Promise<StoredRemoteDevice> {
    return this.enqueue(async () => {
      const list = await this.loadDevicesLocked()
      const now = this.now()
      const record: StoredRemoteDevice = {
        deviceId: `dev_${crypto.randomBytes(8).toString('hex')}`,
        name: input.name.trim().slice(0, 120) || 'Mobile Device',
        platform: input.platform.trim().slice(0, 64) || 'android',
        publicKey: input.publicKey,
        publicKeyFingerprint: computePublicKeyFingerprint(input.publicKey),
        permissions: sanitizeRemotePermissions(input.permissions),
        createdAt: now,
        lastSeenAt: now,
      }
      await this.saveDevicesLocked([...list, record])
      return { ...record, permissions: [...record.permissions] }
    })
  }

  async touchDeviceLastSeen(deviceId: string): Promise<void> {
    const list = this.devices
    if (!list) return
    const target = list.find((d) => d.deviceId === deviceId)
    if (!target) return
    const now = this.now()
    target.lastSeenAt = now
    const lastPersisted = this.lastPersistedSeenAt.get(deviceId) ?? 0
    if (lastPersisted > 0 && now - lastPersisted < 300_000) return
    this.lastPersistedSeenAt.set(deviceId, now)
    await this.enqueue(async () => {
      const loaded = await this.loadDevicesLocked()
      const item = loaded.find((d) => d.deviceId === deviceId)
      if (!item) return
      item.lastSeenAt = now
      await this.saveDevicesLocked(loaded)
    })
  }

  async updateDevicePermissions(
    deviceId: string,
    permissions: RemotePermission[]
  ): Promise<StoredRemoteDevice | null> {
    return this.enqueue(async () => {
      const list = await this.loadDevicesLocked()
      const target = list.find((d) => d.deviceId === deviceId)
      if (!target) return null
      target.permissions = sanitizeRemotePermissions(permissions)
      await this.saveDevicesLocked(list)
      return { ...target, permissions: [...target.permissions] }
    })
  }

  async revokeDevice(deviceId: string): Promise<boolean> {
    return this.enqueue(async () => {
      const list = await this.loadDevicesLocked()
      const target = list.find((d) => d.deviceId === deviceId)
      if (!target) return false
      if (!target.revokedAt) {
        target.revokedAt = this.now()
        await this.saveDevicesLocked(list)
      }
      return true
    })
  }

  toDeviceSummary(
    device: StoredRemoteDevice,
    activeChannels: RemoteDeviceSummary['activeChannels']
  ): RemoteDeviceSummary {
    return {
      deviceId: device.deviceId,
      name: device.name,
      platform: device.platform,
      publicKeyFingerprint: device.publicKeyFingerprint,
      permissions: [...device.permissions],
      createdAt: device.createdAt,
      ...(device.lastSeenAt !== undefined ? { lastSeenAt: device.lastSeenAt } : {}),
      ...(device.revokedAt !== undefined ? { revokedAt: device.revokedAt } : {}),
      online: !device.revokedAt && activeChannels.length > 0,
      activeChannels: device.revokedAt ? [] : [...activeChannels],
    }
  }

  // ---- Memory-only single-use pairing invites ----

  pruneExpiredInvites(): void {
    const now = this.now()
    for (const [id, inv] of this.invites.entries()) {
      if (inv.expiresAt <= now - 60_000) {
        // Keep recently used/expired briefly? Delete after 60s grace so replay tests see invite_used/expired.
        this.invites.delete(id)
        this.invitesByToken.delete(inv.token)
      }
    }
  }

  countActiveInvites(): number {
    const now = this.now()
    let count = 0
    for (const inv of this.invites.values()) {
      if (!inv.used && inv.expiresAt > now) count += 1
    }
    return count
  }

  createInvite(params: {
    preset: RemotePermissionPreset
    permissions?: RemotePermission[]
    ttlSec: number
    buildUri: (token: string) => string
  }): PairingInviteRecord {
    this.pruneExpiredInvites()
    if (this.countActiveInvites() >= MAX_ACTIVE_PAIRING_INVITES) {
      throw new Error(`最多同时存在 ${MAX_ACTIVE_PAIRING_INVITES} 个有效配对邀请，请先取消旧邀请`)
    }
    const now = this.now()
    const clampedTtl = Math.max(30, Math.min(3600, Math.floor(params.ttlSec || DEFAULT_INVITE_TTL_SEC)))
    const token = bytesToBase64Url(randomBytes(32))
    const inviteId = `inv_${crypto.randomBytes(6).toString('hex')}`
    const permissions = sanitizeRemotePermissions(params.permissions, params.preset)
    const record: PairingInviteRecord = {
      inviteId,
      token,
      preset: params.preset,
      permissions,
      uri: params.buildUri(token),
      createdAt: now,
      expiresAt: now + clampedTtl * 1000,
      used: false,
    }
    this.invites.set(inviteId, record)
    this.invitesByToken.set(token, record)
    return { ...record, permissions: [...record.permissions] }
  }

  consumeInvite(
    token: string
  ):
    | { ok: true; invite: PairingInviteRecord }
    | { ok: false; code: 'INVALID_INVITE' | 'INVITE_USED' | 'INVITE_EXPIRED'; message: string } {
    const clean = typeof token === 'string' ? token.trim() : ''
    if (!clean) {
      return { ok: false, code: 'INVALID_INVITE', message: 'Missing invite token' }
    }
    const record = this.invitesByToken.get(clean)
    if (!record) {
      return { ok: false, code: 'INVALID_INVITE', message: 'Invite token not found' }
    }
    if (record.used) {
      return { ok: false, code: 'INVITE_USED', message: 'Invite token has already been used or cancelled' }
    }
    if (record.expiresAt <= this.now()) {
      record.used = true
      return { ok: false, code: 'INVITE_EXPIRED', message: 'Invite token has expired' }
    }
    record.used = true
    return { ok: true, invite: { ...record, permissions: [...record.permissions] } }
  }

  cancelInvite(inviteId: string): boolean {
    const record = this.invites.get(inviteId)
    if (!record) return false
    record.used = true
    return true
  }

  clearInvites(): void {
    for (const inv of this.invites.values()) {
      inv.used = true
    }
    this.invites.clear()
    this.invitesByToken.clear()
  }
}
