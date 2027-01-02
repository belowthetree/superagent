import React, { useEffect, useState } from 'react'
import {
  BatteryCharging,
  Check,
  Copy,
  Download,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sun,
  Trash2,
} from 'lucide-react'
import type { RemoteClientStatus, StoredHostProfile } from '@superagent/remote-client'
import {
  computeQuotaResetCountdown,
  getQuotaCountdownTickMs,
  type RemainingQuotasSnapshot,
  type ThemeMode,
  type UsageOverviewSnapshot,
} from '@superagent/shared'
import { formatChannelLabel } from '../lib/host-manager'
import {
  checkIgnoringBatteryOptimizations,
  requestAppNotificationPermission,
  requestBatteryOptimizationWhitelist,
} from '../lib/native-bridge'

export interface HostsTabProps {
  hosts: StoredHostProfile[]
  activeHostId: string | null
  status: RemoteClientStatus
  themeMode: ThemeMode
  keepAliveEnabled: boolean
  notificationsEnabled: boolean
  hardwareKeystore: boolean
  onOpenPairModal: () => void
  onSelectHost: (hostId: string) => Promise<void>
  onRemoveHost: (hostId: string) => Promise<{ onlineRevoked: boolean }>
  onChangeTheme: (mode: ThemeMode) => void
  onToggleKeepAlive: (enabled: boolean) => Promise<void>
  onToggleNotifications: (enabled: boolean) => void
  invoke: <T = unknown>(method: string, params?: unknown) => Promise<T>
  exportDiagnostics: () => string
}

export const HostsTab: React.FC<HostsTabProps> = ({
  hosts,
  activeHostId,
  status,
  themeMode,
  keepAliveEnabled,
  notificationsEnabled,
  hardwareKeystore,
  onOpenPairModal,
  onSelectHost,
  onRemoveHost,
  onChangeTheme,
  onToggleKeepAlive,
  onToggleNotifications,
  invoke,
  exportDiagnostics,
}) => {
  const [usage, setUsage] = useState<UsageOverviewSnapshot | null>(null)
  const [quotas, setQuotas] = useState<RemainingQuotasSnapshot | null>(null)
  const [quotaNowMs, setQuotaNowMs] = useState<number>(() => Date.now())
  const [batteryOk, setBatteryOk] = useState(false)
  const [copiedDiag, setCopiedDiag] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    void checkIgnoringBatteryOptimizations().then(setBatteryOk)
  }, [])

  const loadUsageAndQuotas = async () => {
    if (status.state !== 'connected') return
    try {
      const [u, q] = await Promise.all([
        invoke<UsageOverviewSnapshot>('agent.getUsageOverview'),
        invoke<RemainingQuotasSnapshot>('agent.getRemainingQuotas', { refresh: false }),
      ])
      setUsage(u)
      setQuotas(q)
    } catch {
      // ignore if permission denied
    }
  }

  useEffect(() => {
    if (status.state === 'connected') void loadUsageAndQuotas()
  }, [status.state])

  useEffect(() => {
    if (status.state !== 'connected' || !quotas?.items.length) return
    setQuotaNowMs(Date.now())
  }, [status.state, quotas])

  useEffect(() => {
    if (status.state !== 'connected' || !quotas?.items.length) return
    const allBuckets = quotas.items.flatMap((it) => it.buckets)
    const tickMs = getQuotaCountdownTickMs(allBuckets, quotaNowMs)
    if (tickMs === null) return
    const timer = window.setTimeout(() => setQuotaNowMs(Date.now()), tickMs)
    return () => window.clearTimeout(timer)
  }, [status.state, quotas, quotaNowMs])

  const handleExportDiagnostics = async () => {
    const text = exportDiagnostics()
    try {
      await navigator.clipboard.writeText(text)
      setCopiedDiag(true)
      setNotice('已复制脱敏诊断日志到剪贴板')
      window.setTimeout(() => setCopiedDiag(false), 1800)
    } catch {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `superagent-mobile-diagnostics-${Date.now()}.json`
      a.click()
      URL.revokeObjectURL(url)
    }
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <div
        className="safe-top safe-x pb-2.5 flex items-center justify-between shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div>
          <div className="font-semibold text-[length:var(--desk-fs-lg)]">主机与设置</div>
          <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
            多 PC 切换、E2EE 通道、保活与诊断
          </div>
        </div>
        <button type="button" onClick={onOpenPairModal} className="m-btn m-btn-primary text-[length:var(--desk-fs-sm)]">
          <Plus size={14} />
          <span>配对</span>
        </button>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-3">
        <div className="flex flex-col gap-3 pb-2">
        {notice && (
          <div className="m-card px-3 py-2 text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-success)' }}>
            {notice}
          </div>
        )}

        {/* Active connection card */}
        <div className="m-card p-3 flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[length:var(--desk-fs-base)]">当前通道状态</span>
            <span
              className={`m-chip ${
                status.state === 'connected'
                  ? 'm-chip-success'
                  : status.state === 'revoked' || status.state === 'error'
                    ? 'm-chip-danger'
                    : status.state === 'reconnecting'
                      ? 'm-chip-warning'
                      : ''
              }`}
            >
              {status.state === 'connected'
                ? `${formatChannelLabel(status.channelKind)}${status.rttMs !== null ? ` · ${status.rttMs}ms` : ''}`
                : status.state}
            </span>
          </div>
          <div className="text-[length:var(--desk-fs-xs)] flex items-center gap-1.5" style={{ color: 'var(--desk-text-secondary)' }}>
            <ShieldCheck size={13} />
            <span>
              设备私钥存储：{hardwareKeystore ? 'Android Keystore 硬件隔离' : '隔离内存态（未写入 localStorage）'}
            </span>
          </div>
          {status.lastError && (
            <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-danger)' }}>
              {status.lastError}
            </div>
          )}
        </div>

        {/* Paired hosts list */}
        <div className="m-card p-3 flex flex-col gap-2">
          <div className="font-semibold text-[length:var(--desk-fs-base)]">已配对电脑 ({hosts.length})</div>
          {hosts.length === 0 ? (
            <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
              暂无已配对主机，点击右上角「配对」扫码或粘贴链接。
            </div>
          ) : (
            hosts.map((h) => {
              const active = h.hostId === activeHostId
              return (
                <div
                  key={h.hostId}
                  className="m-card p-2.5 flex items-center gap-2"
                  style={
                    active
                      ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                      : undefined
                  }
                >
                  <button
                    type="button"
                    onClick={() => void onSelectHost(h.hostId)}
                    className="flex-1 min-w-0 text-left"
                  >
                    <div className="font-medium text-[length:var(--desk-fs-base)] truncate">{h.name}</div>
                    <div className="text-[length:var(--desk-fs-xs)] font-mono truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                      {h.deviceId} · {h.directEndpoints.length} 直连{h.relay ? ' + 中继' : ''}
                    </div>
                  </button>
                  <button
                    type="button"
                    className="m-btn p-1.5"
                    aria-label="移除主机"
                    onClick={() => {
                      void onRemoveHost(h.hostId).then((res) => {
                        setNotice(
                          res.onlineRevoked
                            ? '已向电脑端自吊销并删除本地密钥'
                            : '已离线删除本地密钥（请在电脑端确认吊销该设备）'
                        )
                      })
                    }}
                  >
                    <Trash2 size={14} style={{ color: 'var(--desk-danger)' }} />
                  </button>
                </div>
              )
            })
          )}
        </div>

        {/* Theme */}
        <div className="m-card p-3 flex flex-col gap-2">
          <div className="font-semibold text-[length:var(--desk-fs-base)]">外观主题</div>
          <div className="grid grid-cols-3 gap-1.5">
            {([
              { id: 'light', label: '浅色', icon: Sun },
              { id: 'dark', label: '深色', icon: Moon },
              { id: 'system', label: '跟随系统', icon: Monitor },
            ] as const).map((it) => {
              const Icon = it.icon
              const active = themeMode === it.id
              return (
                <button
                  key={it.id}
                  type="button"
                  onClick={() => onChangeTheme(it.id)}
                  className={`m-btn text-[length:var(--desk-fs-sm)] ${active ? 'm-btn-primary' : ''}`}
                >
                  <Icon size={13} />
                  <span>{it.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Keepalive & local notifications (no FCM) */}
        <div className="m-card p-3 flex flex-col gap-2.5">
          <div className="font-semibold text-[length:var(--desk-fs-base)]">保活与本地提醒（免 Google FCM）</div>
          <label className="flex items-center justify-between text-[length:var(--desk-fs-sm)]">
            <span>Android 14+ 前台保活服务 (dataSync)</span>
            <input
              type="checkbox"
              checked={keepAliveEnabled}
              onChange={(e) => void onToggleKeepAlive(e.target.checked)}
            />
          </label>
          <label className="flex items-center justify-between text-[length:var(--desk-fs-sm)]">
            <span>高优本地审批与常驻告警通知</span>
            <input
              type="checkbox"
              checked={notificationsEnabled}
              onChange={(e) => {
                const next = e.target.checked
                if (next) void requestAppNotificationPermission()
                onToggleNotifications(next)
              }}
            />
          </label>
          <button
            type="button"
            className="m-btn text-[length:var(--desk-fs-sm)]"
            onClick={() =>
              void requestBatteryOptimizationWhitelist().then((ok) => {
                setBatteryOk(ok)
                if (ok) setNotice('已申请电池优化白名单')
              })
            }
          >
            <BatteryCharging size={14} />
            <span>{batteryOk ? '已加入电池优化白名单' : '引导关闭电池优化'}</span>
          </button>
        </div>

        {/* Usage & remaining quotas */}
        {status.state === 'connected' && (
          <div className="m-card p-3 flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[length:var(--desk-fs-base)]">用量与剩余额度</span>
              <button type="button" onClick={() => void loadUsageAndQuotas()} className="m-btn p-1">
                <RefreshCw size={12} />
              </button>
            </div>
            {usage && (
              <div className="grid grid-cols-2 gap-2 text-[length:var(--desk-fs-xs)]">
                <div className="m-card p-2">
                  <div style={{ color: 'var(--desk-text-secondary)' }}>总 Token</div>
                  <div className="font-semibold font-mono">{usage.totals.totalTokens.toLocaleString()}</div>
                </div>
                <div className="m-card p-2">
                  <div style={{ color: 'var(--desk-text-secondary)' }}>估算费用</div>
                  <div className="font-semibold font-mono">${usage.totals.costUsd.toFixed(4)}</div>
                </div>
              </div>
            )}
            {(quotas?.items ?? []).map((q) => {
              const countdownBuckets = q.buckets.filter((b) => Boolean(b.resetAt))
              return (
                <div key={q.providerKey} className="m-card p-2 text-[length:var(--desk-fs-xs)]">
                  <div className="flex justify-between">
                    <span className="font-medium">{q.providerLabel}</span>
                    <span className="m-chip text-[length:var(--desk-fs-xs)]">{q.status}</span>
                  </div>
                  {q.summary && (
                    <div className="mt-0.5 tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                      {q.summary}
                    </div>
                  )}
                  {countdownBuckets.length > 0 && (
                    <div className="mt-1 flex flex-col gap-0.5">
                      {countdownBuckets.map((b) => {
                        const countdown = computeQuotaResetCountdown(b.resetAt, quotaNowMs, 'zh')
                        if (!countdown) return null
                        const winLabel =
                          b.window === '5h'
                            ? '5h'
                            : b.window === 'weekly'
                              ? '周'
                              : b.window === 'monthly'
                                ? '月'
                                : b.label
                        return (
                          <div
                            key={b.id}
                            data-quota-reset-countdown={b.id}
                            className="flex items-center justify-between gap-2 tabular-nums"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            <span className="truncate">
                              {b.group ? `${b.group} · ` : ''}
                              {winLabel}
                            </span>
                            <span className="shrink-0">
                              {countdown.expired
                                ? '已到刷新时间'
                                : `${countdown.durationText}后刷新`}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}

        {/* Sanitized diagnostic log export */}
        <button type="button" onClick={() => void handleExportDiagnostics()} className="m-btn">
          {copiedDiag ? <Check size={14} /> : <Download size={14} />}
          <span>{copiedDiag ? '已复制脱敏诊断日志' : '导出脱敏诊断日志'}</span>
        </button>
        </div>
      </div>
    </div>
  )
}
