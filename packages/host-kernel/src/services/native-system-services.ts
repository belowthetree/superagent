import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_NATIVE_SYSTEM_CONFIG,
  normalizeNativeSystemConfig,
  type ClipboardHistoryEntry,
  type ClipboardHistoryListResult,
  type ClipboardOcrResult,
  type CoreAudioState,
  type NativeCoreTransport,
  type NativeSystemConfig,
  type QuickSettingsState,
  type SmtcMediaControlAction,
  type SmtcMediaState,
  type SysNotifyListResult,
  type WindowsToastSnapshotItem,
} from '@superagent/shared'
import { BinaryBlobCollector } from './native-core-transport'
import '../types'

type SubsystemKey = keyof NativeSystemConfig

const SUBSYSTEM_KEYS: SubsystemKey[] = [
  'sysNotify',
  'media',
  'audio',
  'quickSettings',
  'clipboardHistory',
]

function disabledResult(extra: Record<string, unknown> = {}) {
  return {
    ok: false,
    enabled: false,
    error: 'subsystem_disabled',
    ...extra,
  }
}

export class NativeSystemServices extends Service {
  static readonly provide = 'nativeSystem'
  static readonly inject = ['gateway', 'configPatch', 'osBridge', 'hostDeps']

  private readonly ownerCtx: Context
  private config: NativeSystemConfig = { ...DEFAULT_NATIVE_SYSTEM_CONFIG }
  private readonly blobCollector = new BinaryBlobCollector()
  private transport: NativeCoreTransport | null = null
  private unsubEvent: (() => void) | null = null
  private unsubBlob: (() => void) | null = null
  private disposed = false

  private lastSysNotify: SysNotifyListResult = { available: false, degradedReason: 'subsystem_disabled', items: [] }
  private lastMedia: SmtcMediaState = {
    available: false,
    hasSession: false,
    title: '',
    artist: '',
    album: '',
    playbackStatus: 'stopped',
    positionMs: 0,
    durationMs: 0,
    canPlay: false,
    canPause: false,
    canNext: false,
    canPrevious: false,
    hasCover: false,
  }
  private lastAudio: CoreAudioState = {
    available: false,
    masterVolume: 0,
    masterMuted: false,
    devices: [],
    appSessions: [],
    privacy: { micInUse: false, micApps: [], cameraInUse: false, cameraApps: [] },
  }
  private lastQuickSettings: QuickSettingsState = {
    available: false,
    network: {
      wifiAvailable: false,
      wifiConnected: false,
      ethernetConnected: false,
      vpnConnected: false,
      airplaneMode: false,
      hotspotActive: false,
    },
    bluetooth: [],
    displays: [],
    power: { hasBattery: false, acOnline: false, batterySaver: false, powerMode: 'balanced' },
    removableDrives: [],
  }

  constructor(ctx: Context) {
    super(ctx, 'nativeSystem')
    this.ownerCtx = ctx

    this.attachTransport(ctx.osBridge.getNativeTransport())
    this.registerRpcs()

    ctx.on('config:patch-changed', () => {
      void this.syncFromConfig()
    })

    // Sync initial config asynchronously; all flags default to false so zero daemon traffic when unused.
    void this.syncFromConfig()

    ctx.effect(() => () => {
      this.dispose()
    }, 'native-system:cleanup')
  }

  private attachTransport(transport: NativeCoreTransport | null): void {
    this.unsubEvent?.()
    this.unsubBlob?.()
    this.unsubEvent = null
    this.unsubBlob = null
    this.transport = transport
    if (!transport) return

    this.unsubBlob = transport.onBinaryBlob((meta, data) => {
      this.blobCollector.ingest(meta, data)
    })
    this.unsubEvent = transport.onEvent((event, payload) => {
      if (this.disposed) return
      if (event === 'transport:disconnected') {
        this.blobCollector.clear()
        return
      }
      if (event === 'transport:reconnected') {
        this.repushEnabledSubsystems()
        return
      }
      if (!payload || typeof payload !== 'object') return

      if (event === 'sysNotify.snapshot' && this.config.sysNotify) {
        const snap = payload as SysNotifyListResult
        this.lastSysNotify = {
          available: Boolean(snap.available),
          ...(snap.degradedReason ? { degradedReason: snap.degradedReason } : {}),
          items: Array.isArray(snap.items) ? snap.items : [],
        }
        if (this.lastSysNotify.available) {
          this.ownerCtx.get('notifications')?.syncWindowsNotifications?.(this.lastSysNotify.items)
        }
        this.ownerCtx.gateway.broadcast('nativeSystem:sysNotify-updated', this.lastSysNotify)
      } else if (event === 'media.state' && this.config.media) {
        void this.handleMediaStatePayload(payload as SmtcMediaState)
      } else if (event === 'audio.state' && this.config.audio) {
        this.lastAudio = payload as CoreAudioState
        this.ownerCtx.gateway.broadcast('nativeSystem:audio-updated', this.lastAudio)
      } else if (event === 'quickSettings.state' && this.config.quickSettings) {
        this.lastQuickSettings = payload as QuickSettingsState
        this.ownerCtx.gateway.broadcast('nativeSystem:quickSettings-updated', this.lastQuickSettings)
      } else if (event === 'clipboard.entry' && this.config.clipboardHistory) {
        this.ownerCtx.gateway.broadcast('nativeSystem:clipboard-updated', payload as ClipboardHistoryEntry)
      }
    })
  }

  private getTransport(): NativeCoreTransport | null {
    const latest = this.ownerCtx.osBridge.getNativeTransport()
    if (latest !== this.transport) {
      this.attachTransport(latest)
    }
    return this.transport
  }

  private async handleMediaStatePayload(raw: SmtcMediaState): Promise<void> {
    let coverDataUrl = raw.coverDataUrl
    if (raw.coverBlobId) {
      const blob = await this.blobCollector.waitFor(raw.coverBlobId, 1500)
      if (blob && blob.data.length > 0) {
        const mime = blob.meta.mime || raw.coverMime || 'image/png'
        coverDataUrl = `data:${mime};base64,${blob.data.toString('base64')}`
      }
    }
    this.lastMedia = {
      ...raw,
      ...(coverDataUrl ? { coverDataUrl } : {}),
    }
    this.ownerCtx.gateway.broadcast('nativeSystem:media-updated', this.lastMedia)
  }

  private pushSubsystemToggle(key: SubsystemKey, enabled: boolean): void {
    const t = this.getTransport()
    if (!t?.isConnected()) return
    t.fire(`${key}.configure`, { enabled })
  }

  private repushEnabledSubsystems(): void {
    const t = this.getTransport()
    if (!t?.isConnected()) return
    for (const key of SUBSYSTEM_KEYS) {
      if (this.config[key]) {
        t.fire(`${key}.configure`, { enabled: true })
      }
    }
  }

  private applyConfigDiff(next: NativeSystemConfig): void {
    const prev = this.config
    this.config = { ...next }
    for (const key of SUBSYSTEM_KEYS) {
      if (prev[key] !== next[key]) {
        this.pushSubsystemToggle(key, next[key])
      }
    }
    this.ownerCtx.gateway.broadcast('nativeSystem:config-changed', this.getConfig())
  }

  async syncFromConfig(): Promise<NativeSystemConfig> {
    try {
      const merged = await this.ownerCtx.configPatch.getMerged()
      if (this.disposed) return this.getConfig()
      const next = normalizeNativeSystemConfig(merged.nativeSystem)
      this.applyConfigDiff(next)
    } catch {
      // keep current config on transient read error
    }
    return this.getConfig()
  }

  getConfig(): NativeSystemConfig {
    return { ...this.config }
  }

  async updateConfig(patch: Partial<NativeSystemConfig>): Promise<NativeSystemConfig> {
    const next = normalizeNativeSystemConfig({
      ...this.config,
      ...(patch && typeof patch === 'object' ? patch : {}),
    })
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.nativeSystem = { ...next }
      return p
    })
    if (!this.disposed) {
      this.applyConfigDiff(next)
    }
    return this.getConfig()
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('nativeSystem.getConfig', () => this.getConfig())
    gw.expose('nativeSystem.updateConfig', (patch: Partial<NativeSystemConfig>) =>
      this.updateConfig(patch)
    )

    gw.expose('sysNotify.list', () => this.listWindowsNotifications())
    gw.expose('sysNotify.activate', (externalAppId: string, launchArgs?: string) =>
      this.activateWindowsNotification(externalAppId, launchArgs)
    )
    gw.expose('sysNotify.dismiss', (toastId: string, arrivalTimeMs?: number) =>
      this.dismissWindowsNotification(toastId, arrivalTimeMs)
    )

    gw.expose('media.getState', () => this.getMediaState())
    gw.expose('media.control', (action: SmtcMediaControlAction, positionMs?: number) =>
      this.controlMedia(action, positionMs)
    )

    gw.expose('audio.getState', () => this.getAudioState())
    gw.expose('audio.setMasterVolume', (volume: number) => this.setMasterVolume(volume))
    gw.expose('audio.setMasterMute', (muted: boolean) => this.setMasterMute(muted))
    gw.expose('audio.setDefaultDevice', (deviceId: string) => this.setDefaultAudioDevice(deviceId))
    gw.expose('audio.setAppVolume', (pid: number, volume?: number, muted?: boolean) =>
      this.setAppAudioVolume(pid, volume, muted)
    )

    gw.expose('quickSettings.getState', () => this.getQuickSettingsState())
    gw.expose('quickSettings.setBrightness', (monitorId: string, level: number) =>
      this.setDisplayBrightness(monitorId, level)
    )
    gw.expose('quickSettings.setPowerMode', (mode: string) => this.setPowerMode(mode))
    gw.expose('quickSettings.setAirplaneMode', (enabled: boolean) => this.setAirplaneMode(enabled))
    gw.expose('quickSettings.ejectDrive', (driveLetter: string) => this.ejectDrive(driveLetter))

    gw.expose('clipboardHistory.list', (limit?: number) => this.listClipboardHistory(limit))
    gw.expose('clipboardHistory.delete', (id: string) => this.deleteClipboardHistory(id))
    gw.expose('clipboardHistory.clear', () => this.clearClipboardHistory())
    gw.expose('clipboardHistory.ocr', (imageBase64: string) => this.ocrClipboardImage(imageBase64))
  }

  async listWindowsNotifications(): Promise<SysNotifyListResult & { ok?: boolean; enabled?: boolean; error?: string }> {
    if (!this.config.sysNotify) {
      return { ok: false, enabled: false, error: 'subsystem_disabled', available: false, degradedReason: 'subsystem_disabled', items: [] }
    }
    const t = this.getTransport()
    if (!t?.isConnected()) {
      return { ...this.lastSysNotify, ok: false, enabled: true, error: 'transport_unavailable' }
    }
    try {
      const res = await t.request<SysNotifyListResult>('sysNotify.list', {}, { timeoutMs: 5000 })
      this.lastSysNotify = {
        available: Boolean(res?.available),
        ...(res?.degradedReason ? { degradedReason: res.degradedReason } : {}),
        items: Array.isArray(res?.items) ? (res.items as WindowsToastSnapshotItem[]) : [],
      }
      if (this.lastSysNotify.available) {
        this.ownerCtx.get('notifications')?.syncWindowsNotifications?.(this.lastSysNotify.items)
      }
      return { ok: true, enabled: true, ...this.lastSysNotify }
    } catch (err) {
      return {
        ...this.lastSysNotify,
        ok: false,
        enabled: true,
        error: err instanceof Error ? err.message : 'sys_notify_failed',
      }
    }
  }

  async activateWindowsNotification(externalAppId: string, launchArgs?: string) {
    if (!this.config.sysNotify) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('sysNotify.activate', { externalAppId, launchArgs: launchArgs ?? '' }, { timeoutMs: 3500 })
  }

  async dismissWindowsNotification(toastId: string, arrivalTimeMs?: number) {
    if (!this.config.sysNotify) return disabledResult()
    const trimmed = typeof toastId === 'string' ? toastId.trim() : ''
    if (trimmed && typeof arrivalTimeMs === 'number' && Number.isFinite(arrivalTimeMs)) {
      this.ownerCtx.get('notifications')?.markWindowsNotificationDismissed?.(trimmed, arrivalTimeMs)
    }
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('sysNotify.dismiss', { toastId: trimmed || toastId }, { timeoutMs: 2500 }).catch(() => ({ ok: false }))
  }

  async getMediaState() {
    if (!this.config.media) return disabledResult({ available: false, hasSession: false })
    const t = this.getTransport()
    if (!t?.isConnected()) return { ...this.lastMedia, ok: false, enabled: true, error: 'transport_unavailable' }
    const res = await t.request<SmtcMediaState>('media.getState', {}, { timeoutMs: 3500 })
    if (res) {
      await this.handleMediaStatePayload(res)
    }
    return { ok: true, enabled: true, ...this.lastMedia }
  }

  async controlMedia(action: SmtcMediaControlAction, positionMs?: number) {
    if (!this.config.media) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('media.control', { action, ...(positionMs !== undefined ? { positionMs } : {}) }, { timeoutMs: 3000 })
  }

  async getAudioState() {
    if (!this.config.audio) return disabledResult({ available: false })
    const t = this.getTransport()
    if (!t?.isConnected()) return { ...this.lastAudio, ok: false, enabled: true, error: 'transport_unavailable' }
    const res = await t.request<CoreAudioState>('audio.getState', {}, { timeoutMs: 3500 })
    if (res) this.lastAudio = res
    return { ok: true, enabled: true, ...this.lastAudio }
  }

  async setMasterVolume(volume: number) {
    if (!this.config.audio) return disabledResult()
    if (typeof volume !== 'number' || !Number.isFinite(volume)) {
      return { ok: false, error: 'invalid_volume' }
    }
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('audio.setMasterVolume', { volume: Math.max(0, Math.min(100, Math.round(volume))) }, { timeoutMs: 2500 })
  }

  async setMasterMute(muted: boolean) {
    if (!this.config.audio) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('audio.setMasterMute', { muted: Boolean(muted) }, { timeoutMs: 2500 })
  }

  async setDefaultAudioDevice(deviceId: string) {
    if (!this.config.audio) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('audio.setDefaultDevice', { deviceId }, { timeoutMs: 3000 })
  }

  async setAppAudioVolume(pid: number, volume?: number, muted?: boolean) {
    if (!this.config.audio) return disabledResult()
    if (typeof pid !== 'number' || !Number.isFinite(pid) || pid <= 0) {
      return { ok: false, error: 'invalid_pid' }
    }
    if (volume !== undefined && (typeof volume !== 'number' || !Number.isFinite(volume))) {
      return { ok: false, error: 'invalid_volume' }
    }
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>(
      'audio.setAppVolume',
      {
        pid: Math.round(pid),
        ...(volume !== undefined ? { volume: Math.max(0, Math.min(100, Math.round(volume))) } : {}),
        ...(muted !== undefined ? { muted: Boolean(muted) } : {}),
      },
      { timeoutMs: 2500 }
    )
  }

  async getQuickSettingsState() {
    if (!this.config.quickSettings) return disabledResult({ available: false })
    const t = this.getTransport()
    if (!t?.isConnected()) return { ...this.lastQuickSettings, ok: false, enabled: true, error: 'transport_unavailable' }
    const res = await t.request<QuickSettingsState>('quickSettings.getState', {}, { timeoutMs: 4500 })
    if (res) this.lastQuickSettings = res
    return { ok: true, enabled: true, ...this.lastQuickSettings }
  }

  async setDisplayBrightness(monitorId: string, level: number) {
    if (!this.config.quickSettings) return disabledResult()
    if (typeof level !== 'number' || !Number.isFinite(level)) {
      return { ok: false, error: 'invalid_brightness' }
    }
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>(
      'quickSettings.setBrightness',
      { monitorId, level: Math.max(0, Math.min(100, Math.round(level))) },
      { timeoutMs: 3500 }
    )
  }

  async setPowerMode(mode: string) {
    if (!this.config.quickSettings) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('quickSettings.setPowerMode', { mode }, { timeoutMs: 2500 })
  }

  async setAirplaneMode(enabled: boolean) {
    if (!this.config.quickSettings) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('quickSettings.setAirplaneMode', { enabled: Boolean(enabled) }, { timeoutMs: 4500 })
  }

  async ejectDrive(driveLetter: string) {
    if (!this.config.quickSettings) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('quickSettings.ejectDrive', { driveLetter }, { timeoutMs: 4500 })
  }

  async listClipboardHistory(limit = 50): Promise<ClipboardHistoryListResult> {
    if (!this.config.clipboardHistory) {
      return { ok: false, enabled: false, items: [], error: 'subsystem_disabled' }
    }
    const t = this.getTransport()
    if (!t?.isConnected()) {
      return { ok: false, enabled: true, items: [], error: 'transport_unavailable' }
    }
    return t.request<ClipboardHistoryListResult>('clipboardHistory.list', { limit }, { timeoutMs: 2500 })
  }

  async deleteClipboardHistory(id: string) {
    if (!this.config.clipboardHistory) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('clipboardHistory.delete', { id }, { timeoutMs: 2500 })
  }

  async clearClipboardHistory() {
    if (!this.config.clipboardHistory) return disabledResult()
    const t = this.getTransport()
    if (!t?.isConnected()) return { ok: false, error: 'transport_unavailable' }
    return t.request<{ ok: boolean }>('clipboardHistory.clear', {}, { timeoutMs: 2500 })
  }

  async ocrClipboardImage(imageBase64: string): Promise<ClipboardOcrResult> {
    if (!this.config.clipboardHistory) {
      return { ok: false, text: '', error: 'subsystem_disabled' }
    }
    const t = this.getTransport()
    if (!t?.isConnected()) {
      return { ok: false, text: '', error: 'transport_unavailable' }
    }
    return t.request<ClipboardOcrResult>('clipboardHistory.ocr', { imageBase64 }, { timeoutMs: 8500 })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const t = this.transport
    if (t?.isConnected()) {
      for (const key of SUBSYSTEM_KEYS) {
        if (this.config[key]) {
          t.fire(`${key}.configure`, { enabled: false })
        }
      }
    }
    this.blobCollector.clear()
    this.unsubEvent?.()
    this.unsubBlob?.()
    this.unsubEvent = null
    this.unsubBlob = null
  }
}
