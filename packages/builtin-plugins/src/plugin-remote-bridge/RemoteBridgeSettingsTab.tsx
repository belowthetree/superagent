import React, { useCallback, useEffect, useMemo, useState } from 'react'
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
import { buildQrSvgPath } from './qr-svg'

export interface RemoteBridgeSettingsTabProps {
  rpc: AgentPanelRpcLike
}

const EDITABLE_PERMISSIONS: readonly RemotePermission[] = REMOTE_PERMISSIONS.filter(
  (p) => p !== 'desktop.control'
)

function formatRelativeTime(ts: number | undefined, isZh: boolean): string {
  if (!ts) return isZh ? '从未' : 'Never'
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return isZh ? '刚刚' : 'Just now'
  if (diffSec < 3600) return isZh ? `${Math.floor(diffSec / 60)} 分钟前` : `${Math.floor(diffSec / 60)}m ago`
  if (diffSec < 86400) return isZh ? `${Math.floor(diffSec / 3600)} 小时前` : `${Math.floor(diffSec / 3600)}h ago`
  return new Date(ts).toLocaleDateString()
}

function formatCountdown(expiresAt: number, now: number): string {
  const sec = Math.max(0, Math.ceil((expiresAt - now) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function formatChannelBadge(ch: RemoteConnectionChannelKind, isZh: boolean): string {
  switch (ch) {
    case 'tailscale':
      return 'Tailscale'
    case 'lan':
      return isZh ? 'LAN 直连' : 'LAN'
    case 'proxy':
      return isZh ? '反代直连' : 'Proxy'
    case 'loopback':
      return isZh ? '本机' : 'Loopback'
    case 'relay':
      return isZh ? '中继 E2EE' : 'Relay E2EE'
  }
}

function formatEndpointKind(kind: RemoteEndpointKind, isZh: boolean): string {
  switch (kind) {
    case 'tailscale':
      return 'Tailscale'
    case 'lan':
      return 'LAN'
    case 'proxy':
      return isZh ? '反代' : 'Proxy'
    case 'loopback':
      return isZh ? '本机' : 'Loopback'
  }
}

export const RemoteBridgeSettingsTab: React.FC<RemoteBridgeSettingsTabProps> = ({ rpc }) => {
  const { l, locale } = useI18n()
  const isZh = locale === 'zh-CN'

  const [config, setConfig] = useState<RemoteBridgeConfig>(DEFAULT_REMOTE_BRIDGE_CONFIG)
  const [status, setStatus] = useState<RemoteBridgeStatus | null>(null)
  const [devices, setDevices] = useState<RemoteDeviceSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [proxyUrlsText, setProxyUrlsText] = useState('')
  const [showJoinToken, setShowJoinToken] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  // Pairing invite state
  const [preset, setPreset] = useState<RemotePermissionPreset>('standard')
  const [invite, setInvite] = useState<RemotePairingInviteSummary | null>(null)
  const [creatingInvite, setCreatingInvite] = useState(false)
  const [nowTs, setNowTs] = useState(() => Date.now())
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const refreshAll = useCallback(async () => {
    try {
      const [cfg, st, list] = await Promise.all([
        rpc.invoke<RemoteBridgeConfig>('remoteBridge.getConfig'),
        rpc.invoke<RemoteBridgeStatus>('remoteBridge.getStatus'),
        rpc.invoke<RemoteDeviceSummary[]>('remoteBridge.listDevices'),
      ])
      if (cfg) {
        setConfig(cfg)
        setProxyUrlsText((cfg.advertisedDirectUrls ?? []).join('\n'))
      }
      if (st) setStatus(st)
      if (Array.isArray(list)) setDevices(list)
      setErrorMsg(null)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [rpc])

  useEffect(() => {
    void refreshAll()
    const unsubs = [
      rpc.on<RemoteBridgeStatus>('remoteBridge:status', (st) => {
        if (st) setStatus(st)
      }),
      rpc.on<RemoteDeviceSummary[]>('remoteBridge:devices-updated', (list) => {
        if (Array.isArray(list)) setDevices(list)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshAll])

  useEffect(() => {
    if (!invite || invite.used || invite.expiresAt <= Date.now()) return
    const timer = window.setInterval(() => {
      setNowTs(Date.now())
    }, 1000)
    return () => window.clearInterval(timer)
  }, [invite])

  const patchConfig = useCallback(
    async (patch: Partial<RemoteBridgeConfig>) => {
      setSaving(true)
      setErrorMsg(null)
      try {
        const nextStatus = await rpc.invoke<RemoteBridgeStatus>('remoteBridge.updateConfig', patch)
        const nextCfg = await rpc.invoke<RemoteBridgeConfig>('remoteBridge.getConfig')
        if (nextCfg) {
          setConfig(nextCfg)
          setProxyUrlsText((nextCfg.advertisedDirectUrls ?? []).join('\n'))
        }
        if (nextStatus) setStatus(nextStatus)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        setSaving(false)
      }
    },
    [rpc]
  )

  const copyText = useCallback(async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev))
      }, 1500)
    } catch {
      // ignore clipboard errors
    }
  }, [])

  const handleCreateInvite = useCallback(async () => {
    setCreatingInvite(true)
    setErrorMsg(null)
    try {
      const created = await rpc.invoke<RemotePairingInviteSummary>('remoteBridge.createPairingInvite', {
        preset,
        ttlSec: config.defaultInviteTtlSec,
      })
      setInvite(created)
      setNowTs(Date.now())
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setCreatingInvite(false)
    }
  }, [rpc, preset, config.defaultInviteTtlSec])

  const handleCancelInvite = useCallback(async () => {
    if (!invite) return
    try {
      await rpc.invoke('remoteBridge.cancelPairingInvite', invite.inviteId)
      setInvite(null)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    }
  }, [rpc, invite])

  const handleRotateRoute = useCallback(async () => {
    setSaving(true)
    setErrorMsg(null)
    try {
      const st = await rpc.invoke<RemoteBridgeStatus>('remoteBridge.rotateRelayRoute')
      if (st) setStatus(st)
      setInvite(null)
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }, [rpc])

  const handleToggleDevicePermission = useCallback(
    async (device: RemoteDeviceSummary, perm: RemotePermission) => {
      const has = device.permissions.includes(perm)
      const next = has
        ? device.permissions.filter((p) => p !== perm)
        : [...device.permissions, perm]
      try {
        await rpc.invoke('remoteBridge.updateDevicePermissions', device.deviceId, next)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc]
  )

  const handleRevokeDevice = useCallback(
    async (deviceId: string) => {
      try {
        await rpc.invoke('remoteBridge.revokeDevice', deviceId)
        if (editingDeviceId === deviceId) setEditingDeviceId(null)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, editingDeviceId]
  )

  const qrSvg = useMemo(() => {
    if (!invite || invite.used || invite.expiresAt <= nowTs) return null
    try {
      return buildQrSvgPath(invite.uri)
    } catch {
      return null
    }
  }, [invite, nowTs])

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

  const isLanEnabled = config.listenHost === '0.0.0.0' || config.listenHost === '::'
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
        <button
          type="button"
          onClick={() => void refreshAll()}
          className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
          title={l('刷新状态', 'Refresh status')}
        >
          <RefreshCw size={13} />
          <span>{l('刷新', 'Refresh')}</span>
        </button>
      </div>

      {errorMsg && (
        <div
          className="rounded-lg px-3 py-2 text-[11.5px]"
          style={{
            background: 'var(--desk-danger-soft)',
            color: 'var(--desk-danger)',
            border: '1px solid var(--desk-danger)',
          }}
        >
          {errorMsg}
        </div>
      )}

      {/* 卡片 1：连接与监听 */}
      <div className="desk-card p-4 flex flex-col gap-3">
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
            onClick={() => void patchConfig({ enabled: !config.enabled })}
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5 text-[11.5px]">
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--desk-text-secondary)' }}>{l('监听地址', 'Listen Host')}</span>
            <input
              type="text"
              value={config.listenHost}
              onChange={(e) => setConfig((prev) => ({ ...prev, listenHost: e.target.value }))}
              onBlur={() => void patchConfig({ listenHost: config.listenHost })}
              className="desk-field h-8 text-[11.5px] font-mono"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span style={{ color: 'var(--desk-text-secondary)' }}>{l('监听端口', 'Port')}</span>
            <input
              type="number"
              min={1}
              max={65535}
              value={config.port}
              onChange={(e) =>
                setConfig((prev) => ({ ...prev, port: Number(e.target.value) || 19390 }))
              }
              onBlur={() => void patchConfig({ port: config.port })}
              className="desk-field h-8 text-[11.5px] font-mono"
            />
          </label>
        </div>

        <label className="flex items-center gap-2 text-[11.5px] cursor-pointer">
          <input
            type="checkbox"
            checked={isLanEnabled}
            onChange={(e) =>
              void patchConfig({
                listenHost: e.target.checked ? '0.0.0.0' : '127.0.0.1',
                allowLanDirect: e.target.checked,
              })
            }
          />
          <span>
            {l(
              '允许局域网 / Tailscale 直连（切换至 0.0.0.0）',
              'Allow LAN / Tailscale direct connections (bind 0.0.0.0)'
            )}
          </span>
        </label>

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
                      {formatEndpointKind(ep.kind, isZh)}
                    </span>
                    <span className="truncate">{ep.url}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void copyText(ep.url, `ep-${ep.url}`)}
                    className="desk-btn desk-btn-sm desk-btn-ghost shrink-0"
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
            onChange={(e) => setProxyUrlsText(e.target.value)}
            onBlur={() => {
              const urls = proxyUrlsText
                .split('\n')
                .map((s) => s.trim())
                .filter(Boolean)
              void patchConfig({ advertisedDirectUrls: urls })
            }}
            placeholder="wss://pc.example.com/remote"
            className="desk-field text-[11px] font-mono resize-none"
          />
        </label>
      </div>

      {/* 卡片 2：零知识中继 */}
      <div className="desk-card p-4 flex flex-col gap-3">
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
              void patchConfig({
                relay: { ...config.relay, enabled: !config.relay.enabled },
              })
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
              onChange={(e) =>
                setConfig((prev) => ({
                  ...prev,
                  relay: { ...prev.relay, url: e.target.value },
                }))
              }
              onBlur={() => void patchConfig({ relay: { ...config.relay } })}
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
                onChange={(e) =>
                  setConfig((prev) => ({
                    ...prev,
                    relay: { ...prev.relay, joinToken: e.target.value },
                  }))
                }
                onBlur={() => void patchConfig({ relay: { ...config.relay } })}
                placeholder={l('留空则不发送 Join Token', 'Leave blank if relay is public')}
                className="desk-field h-8 text-[11.5px] font-mono flex-1"
              />
              <button
                type="button"
                onClick={() => setShowJoinToken((v) => !v)}
                className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost"
                aria-label={showJoinToken ? l('隐藏令牌', 'Hide token') : l('显示令牌', 'Show token')}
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
            onClick={() => void handleRotateRoute()}
            className="desk-btn desk-btn-sm shrink-0"
          >
            <RotateCcw size={11} />
            <span>{l('轮换路由密钥', 'Rotate Route')}</span>
          </button>
        </div>

        {status?.relay.lastError && (
          <div className="text-[11px]" style={{ color: 'var(--desk-danger)' }}>
            {status.relay.lastError}
          </div>
        )}
      </div>

      {/* 卡片 3：扫码配对 */}
      <div className="desk-card p-4 flex flex-col gap-3">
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

        <div className="flex flex-col gap-1.5">
          {presetMeta.map((item) => {
            const active = preset === item.id
            return (
              <label
                key={item.id}
                className="rounded-lg px-3 py-2 flex items-start gap-2 cursor-pointer"
                style={{
                  background: active ? 'var(--desk-accent-soft)' : 'var(--desk-bg-surface)',
                  border: active ? '1px solid var(--desk-accent)' : '1px solid var(--desk-separator)',
                }}
              >
                <input
                  type="radio"
                  name="remote-pairing-preset"
                  checked={active}
                  onChange={() => setPreset(item.id)}
                  className="mt-0.5"
                />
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
              </label>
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
            <span>{l('生成配对二维码（5 分钟）', 'Generate Pairing QR (5 min)')}</span>
          </button>
          {!config.enabled && (
            <span className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('请先开启上方移动端远程连接总开关', 'Enable Mobile Remote above first')}
            </span>
          )}
        </div>

        {invite && !invite.used && invite.expiresAt > nowTs && qrSvg && (
          <div
            className="rounded-xl p-3 flex flex-col sm:flex-row gap-3 items-center"
            style={{ background: 'var(--desk-bg-surface)', border: '1px solid var(--desk-separator)' }}
          >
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
                className="rounded-md px-2 py-1.5 font-mono text-[10px] break-all max-h-[64px] overflow-y-auto"
                style={{ background: 'var(--desk-bg-control)' }}
              >
                {invite.uri}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyText(invite.uri, 'invite-uri')}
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
      </div>

      {/* 卡片 4：已配对设备 */}
      <div className="desk-card p-4 flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Smartphone size={15} style={{ color: 'var(--desk-accent)' }} />
            <span className="font-semibold text-[13px]">{l('已配对设备', 'Paired Devices')}</span>
            <span className="desk-chip">{devices.filter((d) => !d.revokedAt).length}</span>
          </div>
        </div>

        {devices.length === 0 ? (
          <div className="text-[11.5px] py-2" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('暂无已配对移动设备。', 'No mobile devices paired yet.')}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {devices.map((dev) => {
              const isRevoked = Boolean(dev.revokedAt)
              const isEditing = editingDeviceId === dev.deviceId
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
                            {formatChannelBadge(ch, isZh)}
                          </span>
                        ))}
                      </div>
                      <div
                        className="text-[10.5px] mt-0.5 font-mono"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        {dev.publicKeyFingerprint} · {l('最近活跃', 'Last seen')}:{' '}
                        {formatRelativeTime(dev.lastSeenAt, isZh)}
                      </div>
                    </div>
                    {!isRevoked && (
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setEditingDeviceId(isEditing ? null : dev.deviceId)
                          }
                          className="desk-btn desk-btn-sm desk-btn-ghost"
                        >
                          {isEditing ? l('完成', 'Done') : l('权限', 'Permissions')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRevokeDevice(dev.deviceId)}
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
                            onChange={() => void handleToggleDevicePermission(dev, perm)}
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
    </div>
  )
}
