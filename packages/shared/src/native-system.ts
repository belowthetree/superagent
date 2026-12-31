/**
 * Shared pure TypeScript types and defaults for Phase D lazy `winrt-system` subsystems.
 * NEVER import `zod` runtime here (re-exported by `packages/shared/src/client.ts`).
 */

export interface NativeSystemConfig {
  sysNotify: boolean
  media: boolean
  audio: boolean
  quickSettings: boolean
  clipboardHistory: boolean
}

export const DEFAULT_NATIVE_SYSTEM_CONFIG: NativeSystemConfig = {
  sysNotify: false,
  media: false,
  audio: false,
  quickSettings: false,
  clipboardHistory: false,
}

export interface WindowsToastSnapshotItem {
  toastId: string
  externalAppId: string
  appName: string
  title: string
  message: string
  launchArgs: string
  activationType: string
  hasInteractiveActions: boolean
  arrivalTimeMs: number
  expiryTimeMs?: number
  expiresOnReboot: boolean
  bootId?: number
}

export interface SysNotifyListResult {
  available: boolean
  degradedReason?: string
  items: WindowsToastSnapshotItem[]
}

export type SmtcMediaControlAction =
  | 'play'
  | 'pause'
  | 'toggle'
  | 'playPause'
  | 'next'
  | 'previous'
  | 'prev'
  | 'stop'
  | 'seek'

export interface SmtcMediaState {
  available: boolean
  hasSession: boolean
  sourceAppId?: string
  title: string
  artist: string
  album: string
  playbackStatus: string
  positionMs: number
  durationMs: number
  canPlay: boolean
  canPause: boolean
  canNext: boolean
  canPrevious: boolean
  hasCover: boolean
  coverBlobId?: string
  coverMime?: string
  coverTotalBytes?: number
  coverDataUrl?: string
}

export interface AudioDeviceInfo {
  id: string
  name: string
  isDefault: boolean
}

export interface AudioAppSessionInfo {
  sessionId: string
  pid: number
  processName: string
  displayName: string
  volume: number
  muted: boolean
  state: string
}

export interface AudioPrivacyState {
  micInUse: boolean
  micApps: string[]
  cameraInUse: boolean
  cameraApps: string[]
}

export interface CoreAudioState {
  available: boolean
  masterVolume: number
  masterMuted: boolean
  defaultDeviceId?: string
  devices: AudioDeviceInfo[]
  appSessions: AudioAppSessionInfo[]
  privacy: AudioPrivacyState
}

export interface QuickSettingsNetworkState {
  wifiAvailable: boolean
  wifiConnected: boolean
  wifiSsid?: string
  signalPercent?: number
  ethernetConnected: boolean
  vpnConnected: boolean
  vpnName?: string
  airplaneMode: boolean
  hotspotActive: boolean
}

export interface QuickSettingsBluetoothDevice {
  id: string
  name: string
  containerId?: string
  connected: boolean
  batteryPercent?: number
}

export interface QuickSettingsDisplayBrightness {
  id: string
  name: string
  isInternal: boolean
  current: number
  min: number
  max: number
}

export interface QuickSettingsPowerState {
  hasBattery: boolean
  acOnline: boolean
  batteryPercent?: number
  batterySaver: boolean
  powerMode: string
}

export interface QuickSettingsRemovableDrive {
  letter: string
  rootPath: string
  label: string
}

export interface QuickSettingsState {
  available: boolean
  network: QuickSettingsNetworkState
  bluetooth: QuickSettingsBluetoothDevice[]
  displays: QuickSettingsDisplayBrightness[]
  power: QuickSettingsPowerState
  removableDrives: QuickSettingsRemovableDrive[]
}

export interface ClipboardHistoryEntry {
  id: string
  text: string
  preview: string
  createdAtMs: number
  charCount: number
}

export interface ClipboardHistoryListResult {
  ok: boolean
  enabled: boolean
  items: ClipboardHistoryEntry[]
  error?: string
}

export interface ClipboardOcrResult {
  ok: boolean
  text: string
  error?: string
}
