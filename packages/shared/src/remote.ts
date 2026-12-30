export const REMOTE_PERMISSIONS = [
  'host.read',
  'sessions.read',
  'sessions.write',
  'sessions.delete',
  'router.read',
  'router.operate',
  'notifications.read',
  'notifications.operate',
  'desktop.control',
] as const

export type RemotePermission = (typeof REMOTE_PERMISSIONS)[number]

export type RemotePermissionPreset = 'standard' | 'full-sessions' | 'readonly'

export const REMOTE_PERMISSION_PRESETS: Record<
  RemotePermissionPreset,
  readonly RemotePermission[]
> = {
  standard: [
    'host.read',
    'sessions.read',
    'sessions.write',
    'router.read',
    'router.operate',
    'notifications.read',
    'notifications.operate',
  ],
  'full-sessions': [
    'host.read',
    'sessions.read',
    'sessions.write',
    'sessions.delete',
    'router.read',
    'router.operate',
    'notifications.read',
    'notifications.operate',
  ],
  readonly: [
    'host.read',
    'sessions.read',
    'router.read',
    'notifications.read',
  ],
}

export interface RemoteBridgeRelayConfig {
  enabled: boolean
  url?: string
  joinToken?: string
}

export interface RemoteBridgeConfig {
  enabled: boolean
  listenHost: string
  port: number
  advertisedDirectUrls?: string[]
  allowLanDirect: boolean
  defaultInviteTtlSec: number
  relay: RemoteBridgeRelayConfig
}

export const DEFAULT_REMOTE_BRIDGE_CONFIG: RemoteBridgeConfig = {
  enabled: false,
  listenHost: '127.0.0.1',
  port: 19390,
  advertisedDirectUrls: [],
  allowLanDirect: true,
  defaultInviteTtlSec: 300,
  relay: {
    enabled: false,
    url: '',
    joinToken: '',
  },
}

export type RemoteEndpointKind = 'tailscale' | 'lan' | 'proxy' | 'loopback'

export interface RemoteAdvertisedEndpoint {
  url: string
  kind: RemoteEndpointKind
  interfaceName?: string
  address?: string
}

export type RemoteRelayStatusState =
  | 'disabled'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error'

export type RemoteConnectionChannelKind =
  | 'lan'
  | 'tailscale'
  | 'proxy'
  | 'loopback'
  | 'relay'

export interface RemoteDeviceSummary {
  deviceId: string
  name: string
  platform: string
  publicKeyFingerprint: string
  permissions: RemotePermission[]
  createdAt: number
  lastSeenAt?: number
  revokedAt?: number
  online: boolean
  activeChannels: RemoteConnectionChannelKind[]
}

export interface RemotePairingInviteSummary {
  inviteId: string
  preset: RemotePermissionPreset
  permissions: RemotePermission[]
  uri: string
  createdAt: number
  expiresAt: number
  used: boolean
}

export interface RemoteBridgeStatus {
  enabled: boolean
  running: boolean
  listenHost: string
  port: number
  boundPort: number | null
  hostId: string
  hostName: string
  hostPublicKey: string
  directEndpoints: RemoteAdvertisedEndpoint[]
  relay: {
    enabled: boolean
    url?: string
    routeId?: string
    status: RemoteRelayStatusState
    lastError?: string
    activeDataConnections: number
  }
  activeConnections: number
  pairedDeviceCount: number
  onlineDeviceCount: number
  activeInviteCount: number
  lastError?: string
}
