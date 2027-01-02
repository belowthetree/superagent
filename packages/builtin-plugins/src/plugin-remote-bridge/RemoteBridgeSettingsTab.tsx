import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  Globe,
  Loader2,
  QrCode,
  RefreshCw,
  RotateCcw,
  Shield,
  Smartphone,
  Trash2,
  Wifi,
  X,
} from 'lucide-react'
import {
  DEFAULT_REMOTE_BRIDGE_CONFIG,
  REMOTE_PERMISSIONS,
  REMOTE_PERMISSION_PRESETS,
  type RemoteBridgeConfig,
  type RemoteBridgeStatus,
  type RemoteConnectionChannelKind,
  type RemoteDeviceSummary,
  type RemoteEndpointKind,
  type RemotePairingInviteSummary,
  type RemotePermission,
  type RemotePermissionPreset,
} from '@superagent/shared'
import { useI18n } from '../i18n'
import type { AgentPanelRpcLike } from '../plugin-agent/AgentPanel'
import {
  ConfirmDialog,
  SettingsNoticeBar,
  handleRadioGroupKeyDown,
  toErrorText,
  useConfirmDialog,
  useSettingsNotice,
  type SettingsNotice,
  type SettingsNoticeController,
} from '../settings-ui'
import { buildQrSvgPath } from './qr-svg'

export interface RemoteBridgeSettingsTabProps {
  rpc: AgentPanelRpcLike
}

const EDITABLE_PERMISSIONS: readonly RemotePermission[] = REMOTE_PERMISSIONS.filter(
  (p) => p !== 'desktop.control'
)

/** 只记 inviteId，绝不把配对 URI / 令牌写进 localStorage。 */
const LAST_INVITE_ID_STORAGE_KEY = 'sa.remote.lastInviteId'

type TranslateL = ReturnType<typeof useI18n>['l']

/** 就近提示条：把 `useSettingsNotice` 的稳定回调打包成稳定引用，避免 useCallback/effect 抖动。 */
type NoticeSink = Pick<
  SettingsNoticeController,
  'showSuccess' | 'showError' | 'showWarning' | 'showInfo' | 'clear'
>

function useNoticeSink(): { notice: SettingsNotice | null; sink: NoticeSink } {
  const { notice, showSuccess, showError, showWarning, showInfo, clear } = useSettingsNotice()
  const sink = useMemo<NoticeSink>(
    () => ({ showSuccess, showError, showWarning, showInfo, clear }),
    [showSuccess, showError, showWarning, showInfo, clear]
  )
  return { notice, sink }
}

interface SectionLoadErrors {
  config: string | null
  status: string | null
  devices: string | null
}

const NO_LOAD_ERRORS: SectionLoadErrors = { config: null, status: null, devices: null }

/** SSR 安全：只在 effect / 事件回调里调用。 */
function readRememberedInviteId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(LAST_INVITE_ID_STORAGE_KEY)
    return raw && raw.trim() ? raw.trim() : null
  } catch {
    return null
  }
}

function rememberInviteId(inviteId: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(LAST_INVITE_ID_STORAGE_KEY, inviteId)
  } catch {
    // 存储不可用时忽略：只影响「切回页签时作废旧邀请」这一层兜底
  }
}

function forgetInviteId(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(LAST_INVITE_ID_STORAGE_KEY)
  } catch {
    // 同上
  }
}

function formatRelativeTime(ts: number | undefined, now: number, l: TranslateL): string {
  if (!ts) return l('从未', 'Never')
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return l('刚刚', 'Just now')
  if (diffSec < 3600) {
    return l('{min} 分钟前', '{min}m ago', { min: Math.floor(diffSec / 60) })
  }
  if (diffSec < 86400) {
    return l('{hours} 小时前', '{hours}h ago', { hours: Math.floor(diffSec / 3600) })
  }
  return new Date(ts).toLocaleDateString()
}

function formatCountdown(expiresAt: number, now: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function formatChannelBadge(ch: RemoteConnectionChannelKind, l: TranslateL): string {
  switch (ch) {
    case 'tailscale':
      return 'Tailscale'
    case 'lan':
      return l('LAN 直连', 'LAN')
    case 'proxy':
      return l('反代直连', 'Proxy')
    case 'loopback':
      return l('本机', 'Loopback')
    case 'relay':
      return l('中继 E2EE', 'Relay E2EE')
  }
}

function formatEndpointKind(kind: RemoteEndpointKind, l: TranslateL): string {
  switch (kind) {
    case 'tailscale':
      return 'Tailscale'
    case 'lan':
      return 'LAN'
    case 'proxy':
      return l('反代', 'Proxy')
    case 'loopback':
      return l('本机', 'Loopback')
  }
}

/** 端口本地校验：只接受 1–65535 的十进制整数，非法输入不静默改写。 */
function parsePortInput(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d{1,5}$/.test(trimmed)) return null
  const value = Number(trimmed)
  if (!Number.isInteger(value) || value < 1 || value > 65535) return null
  return value
}

function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]'
}

function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

function formatInviteTtl(ttlSec: number, l: TranslateL): string {
  const sec = Number.isFinite(ttlSec) && ttlSec > 0 ? Math.floor(ttlSec) : 0
  if (sec >= 60 && sec % 60 === 0) return l('{min} 分钟', '{min} min', { min: sec / 60 })
  return l('{sec} 秒', '{sec} s', { sec })
}

function formatClock(ts: number, locale: string): string {
  try {
    return new Date(ts).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

export const RemoteBridgeSettingsTab: React.FC<RemoteBridgeSettingsTabProps> = ({ rpc }) => {
  const { l, locale } = useI18n()

  const [config, setConfig] = useState<RemoteBridgeConfig>(DEFAULT_REMOTE_BRIDGE_CONFIG)
  const [status, setStatus] = useState<RemoteBridgeStatus | null>(null)
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [lastRefreshedAt, setLastRefreshedAt] = useState<number | null>(null)
  const [loadErrors, setLoadErrors] = useState<SectionLoadErrors>(NO_LOAD_ERRORS)
  const [savingCount, setSavingCount] = useState(0)
  const [proxyUrlsText, setProxyUrlsText] = useState('')
  const [portText, setPortText] = useState(String(DEFAULT_REMOTE_BRIDGE_CONFIG.port))
  const [showJoinToken, setShowJoinToken] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Pairing invite state
  const [preset, setPreset] = useState<RemotePermissionPreset>('standard')
  const [invite, setInvite] = useState<RemotePairingInviteSummary | null>(null)
  const [rememberedInviteId, setRememberedInviteId] = useState<string | null>(null)
  const [creatingInvite, setCreatingInvite] = useState(false)
  const [nowTs, setNowTs] = useState(() => Date.now())
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null)
  const [deviceBusy, setDeviceBusy] = useState<Record<string, boolean>>({})
  const [deviceErrors, setDeviceErrors] = useState<Record<string, string>>({})

  const pageNotice = useNoticeSink()
  const connNotice = useNoticeSink()
  const relayNotice = useNoticeSink()
  const pairNotice = useNoticeSink()
  const deviceNotice = useNoticeSink()
  const { dialogProps: confirmDialogProps, requestConfirm } = useConfirmDialog()

  const mountedRef = useRef(true)
  const refreshSeqRef = useRef(0)
  const copyTimerRef = useRef<number | null>(null)
  const devicesRef = useRef<RemoteDeviceSummary[]>(devices)
  const inviteRef = useRef<RemotePairingInviteSummary | null>(invite)
  const deviceBusyRef = useRef<Record<string, boolean>>({})
  /** 同步的保存计数：输入框在保存期间被禁用，禁用本身可能再触发一次 blur，需要挡住重入。 */
  const savingRef = useRef(0)
  const knownDeviceIdsRef = useRef<Set<string> | null>(null)
  const savedRef = useRef<{ listenHost: string; port: number }>({
    listenHost: DEFAULT_REMOTE_BRIDGE_CONFIG.listenHost,
    port: DEFAULT_REMOTE_BRIDGE_CONFIG.port,
  })

  useEffect(() => {
    devicesRef.current = devices
  }, [devices])

  useEffect(() => {
    inviteRef.current = invite
  }, [invite])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    setRememberedInviteId(readRememberedInviteId())
  }, [])

  const applyConfig = useCallback((next: RemoteBridgeConfig) => {
    setConfig(next)
    setProxyUrlsText((next.advertisedDirectUrls ?? []).join('\n'))
    setPortText(String(next.port))
    savedRef.current = { listenHost: next.listenHost, port: next.port }
  }, [])

  const setDeviceBusyFlag = useCallback((deviceId: string, busy: boolean) => {
    deviceBusyRef.current = { ...deviceBusyRef.current, [deviceId]: busy }
    setDeviceBusy((prev) => ({ ...prev, [deviceId]: busy }))
  }, [])

  const setDeviceErrorText = useCallback((deviceId: string, text: string | null) => {
    setDeviceErrors((prev) => {
      const next = { ...prev }
      if (text === null) delete next[deviceId]
      else next[deviceId] = text
      return next
    })
  }, [])

  /**
   * 应用设备列表；若活跃邀请期间出现新设备，说明邀请已被手机端消费，
   * 本地标记为已使用并清掉记住的 inviteId（避免继续展示可用的二维码 / 链接）。
   */
  const applyDevices = useCallback(
    (list: RemoteDeviceSummary[]) => {
      devicesRef.current = list
      setDevices(list)
      const known = knownDeviceIdsRef.current
      if (known === null) {
        knownDeviceIdsRef.current = new Set(list.map((d) => d.deviceId))
        return
      }
      let hasNewDevice = false
      for (const d of list) {
        if (!known.has(d.deviceId)) {
          known.add(d.deviceId)
          hasNewDevice = true
        }
      }
      if (!hasNewDevice) return
      const current = inviteRef.current
      if (!current || current.used || current.expiresAt <= Date.now()) return
      const consumed: RemotePairingInviteSummary = { ...current, used: true }
      inviteRef.current = consumed
      setInvite(consumed)
      setRememberedInviteId(null)
      forgetInviteId()
      pairNotice.sink.showSuccess(
        l('检测到新设备已配对，当前配对邀请已失效。', 'A new device paired; the current invite is now used.')
      )
    },
    [pairNotice.sink, l]
  )

  const refreshAll = useCallback(async () => {
    const seq = refreshSeqRef.current + 1
    refreshSeqRef.current = seq
    setRefreshing(true)
    const [cfgRes, statusRes, devicesRes] = await Promise.allSettled([
      rpc.invoke<RemoteBridgeConfig>('remoteBridge.getConfig'),
      rpc.invoke<RemoteBridgeStatus>('remoteBridge.getStatus'),
      rpc.invoke<RemoteDeviceSummary[]>('remoteBridge.listDevices'),
    ])
    // 慢响应不覆盖新数据；组件卸载后不再 setState
    if (!mountedRef.current || seq !== refreshSeqRef.current) return

    const nextErrors: SectionLoadErrors = { config: null, status: null, devices: null }
    const failedSections: string[] = []

    if (cfgRes.status === 'fulfilled' && cfgRes.value) {
      applyConfig(cfgRes.value)
    } else {
      nextErrors.config =
        cfgRes.status === 'rejected' ? toErrorText(cfgRes.reason) : l('宿主未返回配置', 'Host returned no config')
      failedSections.push(l('配置', 'config'))
    }

    if (statusRes.status === 'fulfilled' && statusRes.value) {
      setStatus(statusRes.value)
    } else {
      nextErrors.status =
        statusRes.status === 'rejected'
          ? toErrorText(statusRes.reason)
          : l('宿主未返回状态', 'Host returned no status')
      failedSections.push(l('状态', 'status'))
    }

    if (devicesRes.status === 'fulfilled' && Array.isArray(devicesRes.value)) {
      applyDevices(devicesRes.value)
    } else {
      nextErrors.devices =
        devicesRes.status === 'rejected'
          ? toErrorText(devicesRes.reason)
          : l('宿主未返回设备列表', 'Host returned no device list')
      failedSections.push(l('设备列表', 'device list'))
    }

    setLoadErrors(nextErrors)
    if (failedSections.length > 0) {
      const firstError = nextErrors.config ?? nextErrors.status ?? nextErrors.devices ?? ''
      pageNotice.sink.showError(
        l('加载失败（{items}）：{msg}', 'Failed to load ({items}): {msg}', {
          items: failedSections.join(l('、', ', ')),
          msg: firstError,
        })
      )
    } else {
      pageNotice.sink.clear()
    }
    setLastRefreshedAt(Date.now())
    setRefreshing(false)
    setLoading(false)
  }, [rpc, applyConfig, applyDevices, pageNotice.sink, l])

  useEffect(() => {
    void refreshAll()
    const unsubs = [
      rpc.on<RemoteBridgeStatus>('remoteBridge:status', (st) => {
        if (st && mountedRef.current) setStatus(st)
      }),
      rpc.on<RemoteDeviceSummary[]>('remoteBridge:devices-updated', (list) => {
        if (!mountedRef.current || !Array.isArray(list)) return
        applyDevices(list)
        setNowTs(Date.now())
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshAll, applyDevices])

  // 邀请倒计时：1s ticker
  useEffect(() => {
    if (typeof window === 'undefined') return
    if (!invite || invite.used || invite.expiresAt <= Date.now()) return
    const timer = window.setInterval(() => {
      setNowTs(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [invite])

  // 「最近活跃」相对时间：低频 ticker，避免冻结
  useEffect(() => {
    if (typeof window === 'undefined') return
    const timer = window.setInterval(() => {
      setNowTs(Date.now())
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [])

  const patchConfig = useCallback(
    async (patch: Partial<RemoteBridgeConfig>, notice: NoticeSink, successText?: string) => {
      savingRef.current += 1
      setSavingCount((c) => c + 1)
      notice.clear()
      try {
        const nextStatus = await rpc.invoke<RemoteBridgeStatus>('remoteBridge.updateConfig', patch)
        const nextCfg = await rpc.invoke<RemoteBridgeConfig>('remoteBridge.getConfig')
        if (!mountedRef.current) return
        if (nextCfg) applyConfig(nextCfg)
        if (nextStatus) setStatus(nextStatus)
        if (successText) notice.showSuccess(successText)
      } catch (err) {
        if (mountedRef.current) {
          notice.showError(
            l('操作失败：{msg}', 'Operation failed: {msg}', { msg: toErrorText(err) })
          )
        }
      } finally {
        savingRef.current = Math.max(0, savingRef.current - 1)
        if (mountedRef.current) setSavingCount((c) => Math.max(0, c - 1))
      }
    },
    [rpc, applyConfig, l]
  )

  const copyText = useCallback(
    async (text: string, key: string, notice: NoticeSink) => {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        notice.showError(
          l('当前环境不支持剪贴板，请手动复制。', 'Clipboard is unavailable; please copy manually.')
        )
        return
      }
      try {
        await navigator.clipboard.writeText(text)
        if (!mountedRef.current) return
        setCopiedKey(key)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          if (!mountedRef.current) return
          setCopiedKey((prev) => (prev === key ? null : prev))
        }, 1500)
        notice.clear()
      } catch (err) {
        if (mountedRef.current) {
          notice.showError(l('复制失败：{msg}', 'Copy failed: {msg}', { msg: toErrorText(err) }))
        }
      }
    },
    [l]
  )

  const handleCreateInvite = useCallback(async () => {
    if (creatingInvite) return
    setCreatingInvite(true)
    pairNotice.sink.clear()
    try {
      // 宿主限制「最多 5 个有效配对邀请」：新建前先作废本地已知的旧邀请，避免死局。
      const staleIds: string[] = []
      const current = inviteRef.current
      if (current && !current.used && current.expiresAt > Date.now()) staleIds.push(current.inviteId)
      if (rememberedInviteId && rememberedInviteId !== current?.inviteId) {
        staleIds.push(rememberedInviteId)
      }
      for (const staleId of staleIds) {
        try {
          await rpc.invoke('remoteBridge.cancelPairingInvite', staleId)
        } catch {
          // 已过期 / 已使用 / 已清理：静默忽略
        }
      }
      if (!mountedRef.current) return
      const created = await rpc.invoke<RemotePairingInviteSummary>('remoteBridge.createPairingInvite', {
        preset,
        ttlSec: config.defaultInviteTtlSec,
      })
      if (!mountedRef.current) return
      if (!created || typeof created.inviteId !== 'string') {
        pairNotice.sink.showError(
          l('操作失败：宿主未返回配对邀请', 'Operation failed: host returned no pairing invite')
        )
        return
      }
      inviteRef.current = created
      setInvite(created)
      setRememberedInviteId(created.inviteId)
      rememberInviteId(created.inviteId)
      setNowTs(Date.now())
      if (staleIds.length > 0) {
        pairNotice.sink.showInfo(
          l('已作废 {count} 张旧邀请并生成新二维码。', 'Voided {count} old invite(s) and generated a new QR code.', {
            count: staleIds.length,
          })
        )
      } else {
        pairNotice.sink.showSuccess(l('配对二维码已生成。', 'Pairing QR code generated.'))
      }
    } catch (err) {
      if (mountedRef.current) {
        pairNotice.sink.showError(
          l('操作失败：{msg}', 'Operation failed: {msg}', { msg: toErrorText(err) })
        )
      }
    } finally {
      if (mountedRef.current) setCreatingInvite(false)
    }
  }, [rpc, preset, config.defaultInviteTtlSec, rememberedInviteId, creatingInvite, pairNotice.sink, l])

  const handleCancelInvite = useCallback(async () => {
    const current = inviteRef.current
    if (!current) return
    pairNotice.sink.clear()
    try {
      await rpc.invoke('remoteBridge.cancelPairingInvite', current.inviteId)
      if (!mountedRef.current) return
      inviteRef.current = null
      setInvite(null)
      setRememberedInviteId(null)
      forgetInviteId()
      pairNotice.sink.showSuccess(l('配对邀请已取消。', 'Pairing invite cancelled.'))
    } catch (err) {
      if (mountedRef.current) {
        pairNotice.sink.showError(
          l('操作失败：{msg}', 'Operation failed: {msg}', { msg: toErrorText(err) })
        )
      }
    }
  }, [rpc, pairNotice.sink, l])

  const handleRotateRoute = useCallback(() => {
    requestConfirm({
      title: l('轮换中继路由密钥？', 'Rotate relay route key?'),
      description: l(
        '轮换后旧路由 ID 立即失效，已配对设备需要重新建立中继连接；当前配对邀请里携带的中继信息会作废。',
        'The old route ID stops working immediately and paired devices must re-establish relay connections. Relay info inside the current pairing invite becomes void.'
      ),
      confirmLabel: l('轮换密钥', 'Rotate Key'),
      danger: true,
      onConfirm: async () => {
        relayNotice.sink.clear()
        savingRef.current += 1
        setSavingCount((c) => c + 1)
        try {
          const st = await rpc.invoke<RemoteBridgeStatus>('remoteBridge.rotateRelayRoute')
          if (!mountedRef.current) return
          if (st) setStatus(st)
          const current = inviteRef.current
          if (current) {
            try {
              await rpc.invoke('remoteBridge.cancelPairingInvite', current.inviteId)
            } catch {
              // 已过期 / 已使用：静默忽略
            }
            if (!mountedRef.current) return
            inviteRef.current = null
            setInvite(null)
          }
          setRememberedInviteId(null)
          forgetInviteId()
          relayNotice.sink.showWarning(
            l('路由密钥已轮换，当前配对邀请已作废。', 'Route key rotated; the current pairing invite is void.')
          )
        } catch (err) {
          if (mountedRef.current) {
            relayNotice.sink.showError(
              l('操作失败：{msg}', 'Operation failed: {msg}', { msg: toErrorText(err) })
            )
          }
        } finally {
          savingRef.current = Math.max(0, savingRef.current - 1)
          if (mountedRef.current) setSavingCount((c) => Math.max(0, c - 1))
        }
      },
    })
  }, [rpc, requestConfirm, relayNotice.sink, l])

  const handleToggleDevicePermission = useCallback(
    async (deviceId: string, perm: RemotePermission) => {
      if (deviceBusyRef.current[deviceId]) return
      const current = devicesRef.current.find((d) => d.deviceId === deviceId)
      if (!current) return
      const prevPermissions = current.permissions
      const nextPermissions = prevPermissions.includes(perm)
        ? prevPermissions.filter((p) => p !== perm)
        : [...prevPermissions, perm]

      setDeviceBusyFlag(deviceId, true)
      setDeviceErrorText(deviceId, null)
      deviceNotice.sink.clear()

      const applyLocal = (permissions: RemotePermission[]) => {
        const next = devicesRef.current.map((d) =>
          d.deviceId === deviceId ? { ...d, permissions } : d
        )
        devicesRef.current = next
        setDevices(next)
      }
      applyLocal(nextPermissions)

      try {
        const updated = await rpc.invoke<RemoteDeviceSummary | null>(
          'remoteBridge.updateDevicePermissions',
          deviceId,
          nextPermissions
        )
        if (!mountedRef.current) return
        if (updated === null) {
          applyLocal(prevPermissions)
          setDeviceErrorText(
            deviceId,
            l('保存失败：设备不存在或已被移除。', 'Save failed: device not found.')
          )
          return
        }
        if (updated && Array.isArray(updated.permissions)) applyLocal(updated.permissions)
        deviceNotice.sink.showSuccess(l('设备权限已更新。', 'Device permissions updated.'))
      } catch (err) {
        if (!mountedRef.current) return
        applyLocal(prevPermissions)
        setDeviceErrorText(
          deviceId,
          l('操作失败：{msg}', 'Operation failed: {msg}', { msg: toErrorText(err) })
        )
      } finally {
        if (mountedRef.current) setDeviceBusyFlag(deviceId, false)
      }
    },
    [rpc, setDeviceBusyFlag, setDeviceErrorText, deviceNotice.sink, l]
  )

  const handleRevokeDevice = useCallback(
    (device: RemoteDeviceSummary) => {
      requestConfirm({
        title: l('吊销设备「{name}」？', 'Revoke device "{name}"?', { name: device.name }),
        description: l(
          '吊销后该设备会立即被踢下线（4001）且无法再次连接，必须重新扫码配对。此操作不可撤销。',
          'The device is disconnected immediately (4001) and cannot reconnect; you must pair again. This cannot be undone.'
        ),
        confirmLabel: l('吊销设备', 'Revoke Device'),
        danger: true,
        onConfirm: async () => {
          const deviceId = device.deviceId
          setDeviceBusyFlag(deviceId, true)
          setDeviceErrorText(deviceId, null)
          deviceNotice.sink.clear()
          try {
            const ok = await rpc.invoke<boolean>('remoteBridge.revokeDevice', deviceId)
            if (!mountedRef.current) return
            if (ok === false) {
              setDeviceErrorText(
                deviceId,
                l('吊销失败：设备不存在或已被移除。', 'Revoke failed: device not found.')
              )
              return
            }
            setEditingDeviceId((prev) => (prev === deviceId ? null : prev))
            deviceNotice.sink.showSuccess(
              l('已吊销「{name}」。', 'Revoked "{name}".', { name: device.name })
            )
          } catch (err) {
            if (mountedRef.current) {
              setDeviceErrorText(
                deviceId,
                l('操作失败：{msg}', 'Operation failed: {msg}', { msg: toErrorText(err) })
              )
            }
          } finally {
            if (mountedRef.current) setDeviceBusyFlag(deviceId, false)
          }
        },
      })
    },
    [rpc, requestConfirm, setDeviceBusyFlag, setDeviceErrorText, deviceNotice.sink, l]
  )

  const handleToggleEnabled = useCallback(() => {
    if (!config.enabled) {
      void patchConfig(
        { enabled: true },
        connNotice.sink,
        l('移动端远程连接已开启。', 'Mobile remote enabled.')
      )
      return
    }
    requestConfirm({
      title: l('关闭移动端远程连接？', 'Turn off mobile remote?'),
      description: l(
        '关闭后会立即停止监听并断开所有已连接的手机端，重新开启前无法接入。',
        'The listener stops immediately and all connected phones are disconnected. No client can connect until you turn it back on.'
      ),
      confirmLabel: l('关闭连接', 'Turn Off'),
      danger: true,
      onConfirm: async () => {
        await patchConfig(
          { enabled: false },
          connNotice.sink,
          l('移动端远程连接已关闭。', 'Mobile remote disabled.')
        )
      },
    })
  }, [config.enabled, patchConfig, requestConfirm, connNotice.sink, l])

  const handleToggleLanDirect = useCallback(
    (checked: boolean) => {
      void patchConfig(
        { allowLanDirect: checked, listenHost: checked ? '0.0.0.0' : '127.0.0.1' },
        connNotice.sink,
        checked
          ? l('已允许局域网直连并监听 0.0.0.0。', 'LAN direct enabled; listening on 0.0.0.0.')
          : l('已关闭局域网直连并回到 127.0.0.1。', 'LAN direct disabled; back to 127.0.0.1.')
      )
    },
    [patchConfig, connNotice.sink, l]
  )

  const commitListenHost = useCallback(() => {
    if (savingRef.current > 0) return
    const nextHost = config.listenHost.trim()
    if (!nextHost || /\s/.test(nextHost)) return
    const patch: Partial<RemoteBridgeConfig> = { listenHost: nextHost }
    let note: string | null = null
    if (isWildcardHost(nextHost) && !config.allowLanDirect) {
      patch.allowLanDirect = true
      note = l('监听地址已更新为 {host}，并同步开启「允许局域网直连」。', 'Listen host updated to {host}; "Allow LAN direct" synced on.', {
        host: nextHost,
      })
    } else if (isLoopbackHost(nextHost) && config.allowLanDirect) {
      patch.allowLanDirect = false
      note = l('监听地址已更新为 {host}，并同步关闭「允许局域网直连」。', 'Listen host updated to {host}; "Allow LAN direct" synced off.', {
        host: nextHost,
      })
    }
    if (nextHost === savedRef.current.listenHost && patch.allowLanDirect === undefined) return
    void patchConfig(
      patch,
      connNotice.sink,
      note ?? l('监听地址已更新为 {host}。', 'Listen host updated to {host}.', { host: nextHost })
    )
  }, [config.listenHost, config.allowLanDirect, patchConfig, connNotice.sink, l])

  const commitPort = useCallback(() => {
    if (savingRef.current > 0) return
    const parsed = parsePortInput(portText)
    if (parsed === null) return
    if (parsed === savedRef.current.port) return
    void patchConfig(
      { port: parsed },
      connNotice.sink,
      l('监听端口已更新为 {port}。', 'Listen port updated to {port}.', { port: parsed })
    )
  }, [portText, patchConfig, connNotice.sink, l])

  const commitProxyUrls = useCallback(() => {
    if (savingRef.current > 0) return
    const urls = proxyUrlsText
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
    if (urls.join('\n') === (config.advertisedDirectUrls ?? []).join('\n')) return
    void patchConfig(
      { advertisedDirectUrls: urls },
      connNotice.sink,
      l('反代地址已保存。', 'Reverse proxy URLs saved.')
    )
  }, [proxyUrlsText, config.advertisedDirectUrls, patchConfig, connNotice.sink, l])

  const commitRelay = useCallback(() => {
    if (savingRef.current > 0) return
    void patchConfig(
      { relay: { ...config.relay } },
      relayNotice.sink,
      l('中继配置已保存。', 'Relay settings saved.')
    )
  }, [config.relay, patchConfig, relayNotice.sink, l])

  // 只在邀请变化时算一次二维码；渲染失败时邀请块仍要保留（URI + 复制 + 取消）。
  const qrSvg = useMemo(() => {
    if (!invite) return null
    try {
      return buildQrSvgPath(invite.uri)
    } catch {
      return null
    }
  }, [invite])

  const presetMeta = useMemo(
    () => [
      {
        id: 'standard' as RemotePermissionPreset,
        label: l('标准控制（推荐）', 'Standard Control (Recommended)'),
        desc: l('会话、路由、通知读写与操作，不含物理删除与桌面控制', 'Read/operate sessions, routers, and notifications; excludes delete and desktop control'),
      },
      {
        id: 'full-sessions' as RemotePermissionPreset,
        label: l('完整会话管理', 'Full Session Management'),
        desc: l('在标准控制基础上增加删除会话/工作区权限', 'Adds physical delete permission for sessions and workspaces'),
      },
      {
        id: 'readonly' as RemotePermissionPreset,
        label: l('只读观察者', 'Read-only Observer'),
        desc: l('仅查看工作区、会话、路由进度与通知，不可发送或操作', 'View-only access to sessions, routers, and notifications'),
      },
    ],
    [l]
  )

  const saving = savingCount > 0
  const inviteActive = Boolean(invite && !invite.used && invite.expiresAt > nowTs)
  const willVoidOldInvite =
    inviteActive || (rememberedInviteId !== null && rememberedInviteId !== invite?.inviteId)
  const listenHostError = useMemo(() => {
    const host = config.listenHost.trim()
    if (!host) return l('监听地址不能为空。', 'Listen host cannot be empty.')
    if (/\s/.test(host)) return l('监听地址不能包含空格。', 'Listen host cannot contain spaces.')
    return null
  }, [config.listenHost, l])
  const portError = useMemo(() => {
    if (parsePortInput(portText) === null) {
      return l('端口需为 1–65535 的整数。', 'Port must be an integer between 1 and 65535.')
    }
    return null
  }, [portText, l])
  const lanFlagMismatch = isWildcardHost(config.listenHost.trim()) && !config.allowLanDirect
  const relayStatus = status?.relay.status ?? 'disabled'
  const relayStatusLabel =
    relayStatus === 'connected'
      ? l('已上线', 'Connected')
      : relayStatus === 'connecting'
        ? l('连接中', 'Connecting')
        : relayStatus === 'error'
          ? l('异常', 'Error')
          : relayStatus === 'disconnected'
            ? l('未连接', 'Disconnected')
            : l('已关闭', 'Disabled')

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-[12px]" style={{ color: 'var(--desk-text-secondary)' }}>
        <Loader2 size={14} className="animate-spin" />
        <span>{l('正在加载移动端连接设置…', 'Loading mobile remote settings…')}</span>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4 max-w-[700px]">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-semibold" style={{ fontSize: 'var(--desk-fs-lg)' }}>
            {l('移动端连接', 'Mobile Remote')}
          </div>
          <div className="mt-0.5" style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-secondary)' }}>
            {l(
              '通过直连（Tailscale / LAN / 反代）或零知识中继安全接入 Android APK，全通道强制 Noise NK 端到端加密。',
              'Securely connect Android APK clients via direct (Tailscale / LAN / Proxy) or zero-knowledge relay with mandatory Noise NK E2EE.'
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {lastRefreshedAt !== null && (
            <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('上次更新 {time}', 'Updated {time}', { time: formatClock(lastRefreshedAt, locale) })}
            </span>
          )}
          <button
            type="button"
            onClick={() => void refreshAll()}
            disabled={refreshing}
            className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
            aria-label={l('刷新状态', 'Refresh status')}
            title={l('刷新状态', 'Refresh status')}
          >
            <RefreshCw size={13} className={refreshing ? 'animate-spin' : undefined} />
            <span>{refreshing ? l('刷新中…', 'Refreshing…') : l('刷新', 'Refresh')}</span>
          </button>
        </div>
      </div>

      <SettingsNoticeBar
        className="sticky top-0 z-10"
        notice={pageNotice.notice}
        onDismiss={pageNotice.sink.clear}
      />

      {/* 卡片 1：连接与监听 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <SettingsNoticeBar notice={connNotice.notice} onDismiss={connNotice.sink.clear} />

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Wifi size={15} style={{ color: 'var(--desk-accent)' }} />
            <span className="font-semibold text-[13px]">{l('连接与监听', 'Connection & Listener')}</span>
            <span
              className={`desk-chip ${
                status?.running
                  ? 'desk-chip-success'
                  : status?.lastError
                    ? 'desk-chip-danger'
                    : ''
              }`}
            >
              {status?.running
                ? l('运行中', 'Running')
                : status?.lastError
                  ? l('异常', 'Error')
                  : l('已关闭', 'Stopped')}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.enabled}
            data-on={config.enabled}
            disabled={saving}
            aria-label={l('启用移动端远程连接', 'Enable mobile remote bridge')}
            className="desk-switch"
            onClick={handleToggleEnabled}
          />
        </div>

        {loadErrors.config && (
          <div role="alert" className="text-[11px]" style={{ color: 'var(--desk-danger)' }}>
            {l('配置加载失败：{msg}', 'Failed to load config: {msg}', { msg: loadErrors.config })}
          </div>
        )}
        {loadErrors.status && (
          <div role="alert" className="text-[11px]" style={{ color: 'var(--desk-danger)' }}>
            {l('状态加载失败：{msg}', 'Failed to load status: {msg}', { msg: loadErrors.status })}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2.5 text-[11.5px]">
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--desk-text-secondary)' }}>{l('监听地址', 'Listen Host')}</span>
            <input
              type="text"
              value={config.listenHost}
              disabled={saving}
              aria-invalid={listenHostError !== null}
              aria-describedby={listenHostError ? 'remote-bridge-listen-host-error' : undefined}
              onChange={(e) => setConfig((prev) => ({ ...prev, listenHost: e.target.value }))}
              onBlur={commitListenHost}
              className="desk-field h-8 text-[11.5px] font-mono"
              style={listenHostError ? { borderColor: 'var(--desk-danger)' } : undefined}
            />
            {listenHostError && (
              <span
                id="remote-bridge-listen-host-error"
                className="text-[10.5px]"
                style={{ color: 'var(--desk-danger)' }}
              >
                {listenHostError}
              </span>
            )}
          </label>
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--desk-text-secondary)' }}>{l('监听端口', 'Port')}</span>
            <input
              type="text"
              inputMode="numeric"
              value={portText}
              disabled={saving}
              aria-invalid={portError !== null}
              aria-describedby={portError ? 'remote-bridge-port-error' : undefined}
              onChange={(e) => setPortText(e.target.value)}
              onBlur={commitPort}
              className="desk-field h-8 text-[11.5px] font-mono"
              style={portError ? { borderColor: 'var(--desk-danger)' } : undefined}
            />
            {portError && (
              <span
                id="remote-bridge-port-error"
                className="text-[10.5px]"
                style={{ color: 'var(--desk-danger)' }}
              >
                {portError}
              </span>
            )}
          </label>
        </div>

        <label className="flex items-center gap-2 text-[11.5px] cursor-pointer">
          <input
            type="checkbox"
            checked={config.allowLanDirect}
            disabled={saving}
            onChange={(e) => handleToggleLanDirect(e.target.checked)}
          />
          <span>
            {l(
              '允许局域网 / Tailscale 直连（开启后监听 0.0.0.0）',
              'Allow LAN / Tailscale direct connections (binds 0.0.0.0 when on)'
            )}
          </span>
        </label>

        {lanFlagMismatch && (
          <div className="text-[11px]" style={{ color: 'var(--desk-warning)' }}>
            {l(
              '当前监听全网卡但「允许局域网直连」已关闭，局域网端点不会被广播。',
              'Listening on all interfaces while "Allow LAN direct" is off; LAN endpoints will not be advertised.'
            )}
          </div>
        )}

        {status && status.directEndpoints.length > 0 && (
          <div className="flex flex-col gap-1.5">
            <div className="text-[11px] font-medium" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('自动发现直连端点（Tailscale 优先）', 'Discovered direct endpoints (Tailscale first)')}
            </div>
            <div className="flex flex-col gap-1">
              {status.directEndpoints.map((ep) => (
                <div
                  key={ep.url}
                  className="rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 font-mono text-[11px]"
                  style={{
                    background: 'var(--desk-bg-surface)',
                    border:
                      ep.kind === 'tailscale'
                        ? '1px solid var(--desk-accent)'
                        : '1px solid var(--desk-separator)',
                  }}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className={`desk-chip shrink-0 ${
                        ep.kind === 'tailscale' ? 'desk-chip-accent' : ''
                      }`}
                    >
                      {formatEndpointKind(ep.kind, l)}
                    </span>
                    <span className="truncate">{ep.url}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(ep.url, `ep-${ep.url}`, connNotice.sink)}
                    className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                    aria-label={l('复制端点地址', 'Copy endpoint URL')}
                    title={l('复制端点地址', 'Copy endpoint URL')}
                  >
                    {copiedKey === `ep-${ep.url}` ? <Check size={11} /> : <Copy size={11} />}
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <label className="flex flex-col gap-1 text-[11.5px]">
          <span style={{ color: 'var(--desk-text-secondary)' }}>
            {l('自定义反代 wss:// 地址（每行一个，可选）', 'Custom reverse proxy wss:// URLs (one per line, optional)')}
          </span>
          <textarea
            rows={2}
            value={proxyUrlsText}
            disabled={saving}
            onChange={(e) => setProxyUrlsText(e.target.value)}
            onBlur={commitProxyUrls}
            placeholder="wss://pc.example.com/remote"
            className="desk-field text-[11px] font-mono resize-none"
          />
        </label>
      </div>

      {/* 卡片 2：零知识中继 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <SettingsNoticeBar notice={relayNotice.notice} onDismiss={relayNotice.sink.clear} />

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Globe size={15} style={{ color: 'var(--desk-accent)' }} />
            <span className="font-semibold text-[13px]">{l('零知识中继', 'Zero-Knowledge Relay')}</span>
            <span
              className={`desk-chip ${
                relayStatus === 'connected'
                  ? 'desk-chip-success'
                  : relayStatus === 'error'
                    ? 'desk-chip-danger'
                    : relayStatus === 'connecting'
                      ? 'desk-chip-warning'
                      : ''
              }`}
            >
              {relayStatusLabel}
            </span>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={config.relay.enabled}
            data-on={config.relay.enabled}
            disabled={saving}
            aria-label={l('启用零知识中继', 'Enable zero-knowledge relay')}
            className="desk-switch"
            onClick={() =>
              void patchConfig(
                { relay: { ...config.relay, enabled: !config.relay.enabled } },
                relayNotice.sink,
                config.relay.enabled
                  ? l('零知识中继已关闭。', 'Zero-knowledge relay disabled.')
                  : l('零知识中继已开启。', 'Zero-knowledge relay enabled.')
              )
            }
          />
        </div>

        <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
          {l(
            '中继服务器仅转发 Noise NK 密文并校验自证 rt-<52> 路由签名，无法解密会话内容。',
            'Relay forwards opaque Noise NK ciphertext and verifies self-proving rt-<52> preimage proofs.'
          )}
        </div>

        <div className="grid grid-cols-1 gap-2.5 text-[11.5px]">
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--desk-text-secondary)' }}>
              {l('中继地址（wss://.../ws）', 'Relay URL (wss://.../ws)')}
            </span>
            <input
              type="text"
              value={config.relay.url ?? ''}
              disabled={saving}
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  relay: { ...prev.relay, url: e.target.value },
                }))
              }
              onBlur={commitRelay}
              placeholder="wss://relay.example.com/ws"
              className="desk-field h-8 text-[11.5px] font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--desk-text-secondary)' }}>
              {l('私有中继 Join Token（可选，对应 X-Relay-Join-Token）', 'Private Relay Join Token (optional)')}
            </span>
            <div className="flex items-center gap-1.5">
              <input
                type={showJoinToken ? 'text' : 'password'}
                value={config.relay.joinToken ?? ''}
                disabled={saving}
                onChange={(e) =>
                  setConfig((prev) => ({
                    ...prev,
                    relay: { ...prev.relay, joinToken: e.target.value },
                  }))
                }
                onBlur={commitRelay}
                placeholder={l('留空则不发送 Join Token', 'Leave blank if relay is public')}
                className="desk-field h-8 text-[11.5px] font-mono flex-1"
              />
              <button
                type="button"
                onClick={() => setShowJoinToken((v) => !v)}
                className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost"
                aria-pressed={showJoinToken}
                aria-label={showJoinToken ? l('隐藏令牌', 'Hide token') : l('显示令牌', 'Show token')}
                title={showJoinToken ? l('隐藏令牌', 'Hide token') : l('显示令牌', 'Show token')}
              >
                {showJoinToken ? <EyeOff size={13} /> : <Eye size={13} />}
              </button>
            </div>
          </label>
        </div>

        <div
          className="rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 text-[11px]"
          style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
        >
          <div className="min-w-0">
            <div style={{ color: 'var(--desk-text-secondary)' }}>{l('当前派生路由 ID', 'Derived Route ID')}</div>
            <div className="font-mono truncate">
              {status?.relay.routeId ?? l('尚未生成（启用中继时自动创建）', 'Not generated yet')}
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={handleRotateRoute}
            className="desk-btn desk-btn-sm shrink-0"
          >
            <RotateCcw size={11} />
            <span>{l('轮换路由密钥', 'Rotate Route')}</span>
          </button>
        </div>

        {status?.relay.lastError && (
          <div role="alert" className="text-[11px]" style={{ color: 'var(--desk-danger)' }}>
            {l('中继异常：{msg}', 'Relay error: {msg}', { msg: status.relay.lastError })}
          </div>
        )}
      </div>

      {/* 卡片 3：扫码配对 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <SettingsNoticeBar notice={pairNotice.notice} onDismiss={pairNotice.sink.clear} />

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <QrCode size={15} style={{ color: 'var(--desk-accent)' }} />
            <span className="font-semibold text-[13px]">{l('扫码配对', 'QR Pairing')}</span>
          </div>
          <span className="desk-chip">
            <Shield size={11} className="mr-1" />
            {l('desktop.control 已关闭', 'desktop.control disabled')}
          </span>
        </div>

        <div
          role="radiogroup"
          aria-label={l('配对权限预设', 'Pairing permission preset')}
          className="flex flex-col gap-1.5"
        >
          {presetMeta.map((item) => {
            const active = preset === item.id
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={active}
                tabIndex={active ? 0 : -1}
                onClick={() => setPreset(item.id)}
                onKeyDown={handleRadioGroupKeyDown}
                className="rounded-lg px-3 py-2 flex items-start gap-2 cursor-pointer text-left"
                style={{
                  background: active ? 'var(--desk-accent-soft)' : 'var(--desk-bg-surface)',
                  border: active ? '1px solid var(--desk-accent)' : '1px solid var(--desk-separator)',
                }}
              >
                <span
                  aria-hidden="true"
                  className="mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full flex items-center justify-center"
                  style={{
                    border: active
                      ? '1px solid var(--desk-accent)'
                      : '1px solid var(--desk-border-strong)',
                  }}
                >
                  {active && (
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: 'var(--desk-accent)' }}
                    />
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="font-medium text-[12px]">{item.label}</div>
                  <div className="text-[10.5px]" style={{ color: 'var(--desk-text-secondary)' }}>
                    {item.desc}
                  </div>
                  <div className="flex flex-wrap gap-1 mt-1">
                    {REMOTE_PERMISSION_PRESETS[item.id].map((perm) => (
                      <span key={perm} className="desk-chip font-mono text-[10px]">
                        {perm}
                      </span>
                    ))}
                  </div>
                </div>
              </button>
            )
          })}
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={!config.enabled || creatingInvite}
            onClick={() => void handleCreateInvite()}
            className="desk-btn desk-btn-sm desk-btn-primary"
          >
            {creatingInvite ? <Loader2 size={12} className="animate-spin" /> : <QrCode size={12} />}
            <span>
              {willVoidOldInvite
                ? l('重新生成（作废旧邀请）', 'Regenerate (voids old invite)')
                : l('生成配对二维码（{ttl}）', 'Generate Pairing QR ({ttl})', {
                    ttl: formatInviteTtl(config.defaultInviteTtlSec, l),
                  })}
            </span>
          </button>
          {!config.enabled && (
            <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('请先开启上方移动端远程连接总开关', 'Enable Mobile Remote above first')}
            </span>
          )}
        </div>

        {invite && inviteActive && (
          <div
            className="rounded-xl p-3 flex flex-col sm:flex-row gap-3 items-center"
            style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
          >
            {qrSvg ? (
              <div
                className="p-2 rounded-[var(--desk-radius-sm)] shrink-0"
                style={{ background: 'var(--desk-bg-surface)' }}
              >
                <svg
                  width={148}
                  height={148}
                  viewBox={`0 0 ${qrSvg.size} ${qrSvg.size}`}
                  role="img"
                  aria-label={l('移动端配对二维码', 'Mobile pairing QR code')}
                  shapeRendering="crispEdges"
                >
                  <rect width={qrSvg.size} height={qrSvg.size} fill="var(--desk-bg-surface)" />
                  <path d={qrSvg.pathD} fill="var(--desk-text-primary)" />
                </svg>
              </div>
            ) : (
              <div
                role="alert"
                className="rounded-lg px-2.5 py-2 text-[11px] shrink-0"
                style={{
                  background: 'var(--desk-warning-soft)',
                  color: 'var(--desk-warning)',
                  border: '1px solid var(--desk-warning)',
                }}
              >
                {l('二维码渲染失败，请复制链接。', 'QR code failed to render; please copy the link.')}
              </div>
            )}
            <div className="min-w-0 flex-1 flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[12px]">
                  {l('使用 Android 客户端扫码或粘贴链接配对', 'Scan with Android app or paste pairing URI')}
                </span>
                <span className="desk-chip desk-chip-warning font-mono">
                  {formatCountdown(invite.expiresAt, nowTs)}
                </span>
              </div>
              <div
                className="rounded-md px-2 py-1.5 font-mono text-[10px] break-all"
                style={{ background: 'var(--desk-bg-control)' }}
              >
                {invite.uri}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyText(invite.uri, 'invite-uri', pairNotice.sink)}
                  className="desk-btn desk-btn-sm"
                >
                  {copiedKey === 'invite-uri' ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copiedKey === 'invite-uri' ? l('已复制', 'Copied') : l('复制链接', 'Copy Link')}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleCancelInvite()}
                  className="desk-btn desk-btn-sm desk-btn-ghost"
                >
                  <X size={11} />
                  <span>{l('取消邀请', 'Cancel')}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {invite && !inviteActive && (
          <div
            className="rounded-xl px-3 py-2 flex items-center justify-between gap-2"
            style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span className={`desk-chip shrink-0 ${invite.used ? 'desk-chip-success' : ''}`}>
                {invite.used ? l('已配对', 'Paired') : l('已过期', 'Expired')}
              </span>
              <span className="text-[11.5px] min-w-0" style={{ color: 'var(--desk-text-secondary)' }}>
                {invite.used
                  ? l('该邀请已被手机端消费，无法再次使用。', 'This invite was consumed by a device and cannot be reused.')
                  : l('该邀请已过期，请重新生成。', 'This invite expired; generate a new one.')}
              </span>
            </div>
            <button
              type="button"
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
              aria-label={l('关闭邀请提示', 'Dismiss invite notice')}
              title={l('关闭邀请提示', 'Dismiss invite notice')}
              onClick={() => {
                inviteRef.current = null
                setInvite(null)
              }}
            >
              <X size={11} />
            </button>
          </div>
        )}
      </div>

      {/* 卡片 4：已配对设备 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <SettingsNoticeBar notice={deviceNotice.notice} onDismiss={deviceNotice.sink.clear} />

        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Smartphone size={15} style={{ color: 'var(--desk-accent)' }} />
            <span className="font-semibold text-[13px]">{l('已配对设备', 'Paired Devices')}</span>
            <span className="desk-chip">{devices.filter((d) => !d.revokedAt).length}</span>
          </div>
        </div>

        {loadErrors.devices ? (
          <div
            role="alert"
            className="flex items-center justify-between gap-2 text-[11.5px] py-2"
            style={{ color: 'var(--desk-danger)' }}
          >
            <span className="min-w-0 break-words">
              {l('设备列表加载失败：{msg}', 'Failed to load devices: {msg}', { msg: loadErrors.devices })}
            </span>
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void refreshAll()}
              className="desk-btn desk-btn-sm shrink-0"
            >
              {l('重试', 'Retry')}
            </button>
          </div>
        ) : devices.length === 0 ? (
          <div className="text-[11.5px] py-2" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('暂无已配对移动设备。', 'No mobile devices paired yet.')}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {devices.map((dev) => {
              const isRevoked = Boolean(dev.revokedAt)
              const isEditing = editingDeviceId === dev.deviceId
              const isBusy = Boolean(deviceBusy[dev.deviceId])
              const rowError = deviceErrors[dev.deviceId]
              return (
                <div
                  key={dev.deviceId}
                  className="rounded-lg p-3 flex flex-col gap-2"
                  style={{
                    background: 'var(--desk-bg-surface)',
                    border: '1px solid var(--desk-separator)',
                    opacity: isRevoked ? 0.65 : 1,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-[12.5px] truncate">{dev.name}</span>
                        <span className="desk-chip text-[10px]">{dev.platform}</span>
                        {isRevoked ? (
                          <span className="desk-chip desk-chip-danger text-[10px]">
                            {l('已吊销', 'Revoked')}
                          </span>
                        ) : dev.online ? (
                          <span className="desk-chip desk-chip-success text-[10px]">
                            {l('在线', 'Online')}
                          </span>
                        ) : (
                          <span className="desk-chip text-[10px]">{l('离线', 'Offline')}</span>
                        )}
                        {dev.activeChannels.map((ch) => (
                          <span key={ch} className="desk-chip desk-chip-accent text-[10px]">
                            {formatChannelBadge(ch, l)}
                          </span>
                        ))}
                      </div>
                      <div
                        className="text-[10.5px] mt-0.5 font-mono"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {dev.publicKeyFingerprint} · {l('最近活跃', 'Last seen')}:{' '}
                        {formatRelativeTime(dev.lastSeenAt, nowTs, l)}
                      </div>
                    </div>
                    {!isRevoked && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() =>
                            setEditingDeviceId(isEditing ? null : dev.deviceId)
                          }
                          className="desk-btn desk-btn-sm desk-btn-ghost"
                        >
                          {isEditing ? l('完成', 'Done') : l('权限', 'Permissions')}
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleRevokeDevice(dev)}
                          className="desk-btn desk-btn-sm"
                          style={{ color: 'var(--desk-danger)' }}
                          title={l('吊销并立即踢下线（4001）', 'Revoke and disconnect (4001)')}
                        >
                          <Trash2 size={11} />
                          <span>{l('吊销', 'Revoke')}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {rowError && (
                    <SettingsNoticeBar
                      notice={{ kind: 'error', text: rowError }}
                      onDismiss={() => setDeviceErrorText(dev.deviceId, null)}
                    />
                  )}

                  {isEditing && !isRevoked && (
                    <div
                      className="pt-2 grid grid-cols-2 sm:grid-cols-3 gap-1.5"
                      style={{ borderTop: '1px solid var(--desk-separator)' }}
                    >
                      {EDITABLE_PERMISSIONS.map((perm) => (
                        <label
                          key={perm}
                          className="flex items-center gap-1.5 text-[11px] font-mono cursor-pointer"
                        >
                          <input
                            type="checkbox"
                            checked={dev.permissions.includes(perm)}
                            disabled={isBusy}
                            onChange={() => void handleToggleDevicePermission(dev.deviceId, perm)}
                          />
                          <span>{perm}</span>
                        </label>
                      ))}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <ConfirmDialog {...confirmDialogProps} />
    </div>
  )
}
