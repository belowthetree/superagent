import {
  normalizeTimelineSessionState,
  type RemoteClientStorage,
  type StoredHostProfile,
  type TimelineSessionState,
} from '@superagent/remote-client'
import type {
  RemoteDirectorySnapshot,
  SerializedDeviceKeyPair,
} from '@superagent/remote-protocol'
import { getNativeKeystorePlugin } from './native-bridge'

export interface KeyValueBackend {
  getItem(key: string): Promise<string | null>
  setItem(key: string, value: string): Promise<void>
  removeItem(key: string): Promise<void>
  keys(): Promise<string[]>
}

const KEY_PREFIX = 'sa_remote_key:'
const HOSTS_INDEX_KEY = 'sa_remote_hosts_v1'
const DIR_PREFIX = 'sa_remote_dir:'
const TL_PREFIX = 'sa_remote_tl:'

export class InMemoryKeyValueBackend implements KeyValueBackend {
  private readonly store = new Map<string, string>()

  async getItem(key: string): Promise<string | null> {
    return this.store.get(key) ?? null
  }
  async setItem(key: string, value: string): Promise<void> {
    this.store.set(key, value)
  }
  async removeItem(key: string): Promise<void> {
    this.store.delete(key)
  }
  async keys(): Promise<string[]> {
    return Array.from(this.store.keys())
  }
}

export function createBrowserPrefsBackend(): KeyValueBackend {
  if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) {
    return new InMemoryKeyValueBackend()
  }
  const ls = globalThis.localStorage
  return {
    async getItem(key) {
      try {
        return ls.getItem(key)
      } catch {
        return null
      }
    },
    async setItem(key, value) {
      try {
        ls.setItem(key, value)
      } catch {
        // ignore quota error on cache
      }
    },
    async removeItem(key) {
      try {
        ls.removeItem(key)
      } catch {
        // ignore
      }
    },
    async keys() {
      const out: string[] = []
      try {
        for (let i = 0; i < ls.length; i += 1) {
          const k = ls.key(i)
          if (k) out.push(k)
        }
      } catch {
        // ignore
      }
      return out
    },
  }
}

/**
 * Splits storage strictly by sensitivity:
 * - Per-host Ed25519 private keys are stored ONLY in the Keystore backend
 *   (hardware-backed Android Keystore on native; isolated in-memory vault on Web/tests —
 *   NEVER written to WebView `localStorage`).
 * - Host metadata and UI caches live in the separate preferences backend.
 */
export class KeystoreBackedRemoteStorage implements RemoteClientStorage {
  readonly keystore: KeyValueBackend
  readonly prefs: KeyValueBackend
  private readonly isHardwareKeystore: boolean

  constructor(opts?: { keystore?: KeyValueBackend; prefs?: KeyValueBackend }) {
    const nativeKs = getNativeKeystorePlugin()
    if (opts?.keystore) {
      this.keystore = opts.keystore
      this.isHardwareKeystore = true
    } else if (nativeKs) {
      this.keystore = {
        getItem: async (key) => (await nativeKs.getItem({ key })).value,
        setItem: async (key, value) => {
          await nativeKs.setItem({ key, value })
        },
        removeItem: async (key) => {
          await nativeKs.removeItem({ key })
        },
        keys: async () => (await nativeKs.keys()).keys,
      }
      this.isHardwareKeystore = true
    } else {
      // Strictly avoid localStorage for private keys even in browser preview mode.
      this.keystore = new InMemoryKeyValueBackend()
      this.isHardwareKeystore = false
    }
    this.prefs = opts?.prefs ?? createBrowserPrefsBackend()
  }

  get usingHardwareKeystore(): boolean {
    return this.isHardwareKeystore
  }

  async listHosts(): Promise<StoredHostProfile[]> {
    const raw = await this.prefs.getItem(HOSTS_INDEX_KEY)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as StoredHostProfile[]) : []
    } catch {
      return []
    }
  }

  async getHost(hostId: string): Promise<StoredHostProfile | null> {
    const all = await this.listHosts()
    return all.find((h) => h.hostId === hostId) ?? null
  }

  async saveHost(profile: StoredHostProfile): Promise<void> {
    const all = await this.listHosts()
    const next = all.filter((h) => h.hostId !== profile.hostId)
    next.push(profile)
    await this.prefs.setItem(HOSTS_INDEX_KEY, JSON.stringify(next))
  }

  async deleteHost(hostId: string): Promise<void> {
    const all = await this.listHosts()
    const next = all.filter((h) => h.hostId !== hostId)
    await this.prefs.setItem(HOSTS_INDEX_KEY, JSON.stringify(next))
    await this.prefs.removeItem(`${DIR_PREFIX}${hostId}`)
    const allKeys = await this.prefs.keys()
    const tlPrefix = `${TL_PREFIX}${hostId}:`
    for (const k of allKeys) {
      if (k.startsWith(tlPrefix)) {
        await this.prefs.removeItem(k)
      }
    }
  }

  async getDeviceKeyPair(hostId: string): Promise<SerializedDeviceKeyPair | null> {
    const raw = await this.keystore.getItem(`${KEY_PREFIX}${hostId}`)
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw) as Partial<SerializedDeviceKeyPair>
      if (typeof parsed.publicKey === 'string' && typeof parsed.secretKey === 'string') {
        return { publicKey: parsed.publicKey, secretKey: parsed.secretKey }
      }
      return null
    } catch {
      return null
    }
  }

  async saveDeviceKeyPair(hostId: string, keyPair: SerializedDeviceKeyPair): Promise<void> {
    await this.keystore.setItem(`${KEY_PREFIX}${hostId}`, JSON.stringify(keyPair))
  }

  async deleteDeviceKeyPair(hostId: string): Promise<void> {
    await this.keystore.removeItem(`${KEY_PREFIX}${hostId}`)
  }

  async getCachedDirectory(hostId: string): Promise<RemoteDirectorySnapshot | null> {
    const raw = await this.prefs.getItem(`${DIR_PREFIX}${hostId}`)
    if (!raw) return null
    try {
      return JSON.parse(raw) as RemoteDirectorySnapshot
    } catch {
      return null
    }
  }

  async saveCachedDirectory(hostId: string, snapshot: RemoteDirectorySnapshot): Promise<void> {
    await this.prefs.setItem(`${DIR_PREFIX}${hostId}`, JSON.stringify(snapshot))
  }

  async getCachedTimeline(hostId: string, sessionId: string): Promise<TimelineSessionState | null> {
    const raw = await this.prefs.getItem(`${TL_PREFIX}${hostId}:${sessionId}`)
    if (!raw) return null
    try {
      return normalizeTimelineSessionState(JSON.parse(raw), sessionId)
    } catch {
      return null
    }
  }

  async saveCachedTimeline(
    hostId: string,
    sessionId: string,
    state: TimelineSessionState
  ): Promise<void> {
    await this.prefs.setItem(`${TL_PREFIX}${hostId}:${sessionId}`, JSON.stringify(state))
  }
}
