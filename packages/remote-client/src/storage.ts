import type {
  RemoteDirectorySnapshot,
  SerializedDeviceKeyPair,
} from '@superagent/remote-protocol'
import type { RemotePermission } from '@superagent/shared'
import type { TimelineSessionState } from './timeline-store'

export interface StoredHostProfile {
  hostId: string
  name: string
  pk: string
  directEndpoints: string[]
  relay?: string
  routeId?: string
  deviceId: string
  permissions: RemotePermission[]
  pairedAt: number
  lastConnectedAt?: number
}

export interface RemoteClientStorage {
  getHost(hostId: string): Promise<StoredHostProfile | null>
  listHosts(): Promise<StoredHostProfile[]>
  saveHost(profile: StoredHostProfile): Promise<void>
  deleteHost(hostId: string): Promise<void>
  getDeviceKeyPair(hostId: string): Promise<SerializedDeviceKeyPair | null>
  saveDeviceKeyPair(hostId: string, keyPair: SerializedDeviceKeyPair): Promise<void>
  deleteDeviceKeyPair(hostId: string): Promise<void>
  getCachedDirectory(hostId: string): Promise<RemoteDirectorySnapshot | null>
  saveCachedDirectory(hostId: string, snapshot: RemoteDirectorySnapshot): Promise<void>
  getCachedTimeline(hostId: string, sessionId: string): Promise<TimelineSessionState | null>
  saveCachedTimeline(hostId: string, sessionId: string, state: TimelineSessionState): Promise<void>
}

export class InMemoryRemoteStorage implements RemoteClientStorage {
  private readonly hosts = new Map<string, StoredHostProfile>()
  private readonly keys = new Map<string, SerializedDeviceKeyPair>()
  private readonly directories = new Map<string, RemoteDirectorySnapshot>()
  private readonly timelines = new Map<string, TimelineSessionState>()

  async getHost(hostId: string): Promise<StoredHostProfile | null> {
    const found = this.hosts.get(hostId)
    return found ? structuredClone(found) : null
  }

  async listHosts(): Promise<StoredHostProfile[]> {
    return Array.from(this.hosts.values()).map((h) => structuredClone(h))
  }

  async saveHost(profile: StoredHostProfile): Promise<void> {
    this.hosts.set(profile.hostId, structuredClone(profile))
  }

  async deleteHost(hostId: string): Promise<void> {
    this.hosts.delete(hostId)
    this.directories.delete(hostId)
    const prefix = `${hostId}\0`
    for (const k of Array.from(this.timelines.keys())) {
      if (k.startsWith(prefix)) this.timelines.delete(k)
    }
  }

  async getDeviceKeyPair(hostId: string): Promise<SerializedDeviceKeyPair | null> {
    const kp = this.keys.get(hostId)
    return kp ? { ...kp } : null
  }

  async saveDeviceKeyPair(hostId: string, keyPair: SerializedDeviceKeyPair): Promise<void> {
    this.keys.set(hostId, { ...keyPair })
  }

  async deleteDeviceKeyPair(hostId: string): Promise<void> {
    this.keys.delete(hostId)
  }

  async getCachedDirectory(hostId: string): Promise<RemoteDirectorySnapshot | null> {
    const snap = this.directories.get(hostId)
    return snap ? structuredClone(snap) : null
  }

  async saveCachedDirectory(hostId: string, snapshot: RemoteDirectorySnapshot): Promise<void> {
    this.directories.set(hostId, structuredClone(snapshot))
  }

  async getCachedTimeline(hostId: string, sessionId: string): Promise<TimelineSessionState | null> {
    const tl = this.timelines.get(`${hostId}\0${sessionId}`)
    return tl ? structuredClone(tl) : null
  }

  async saveCachedTimeline(
    hostId: string,
    sessionId: string,
    state: TimelineSessionState
  ): Promise<void> {
    this.timelines.set(`${hostId}\0${sessionId}`, structuredClone(state))
  }
}
