import React, { useEffect, useRef, useState } from 'react'
import { BarChart3, Loader2, RefreshCw } from 'lucide-react'
import {
  computeQuotaResetCountdown,
  getQuotaCountdownTickMs,
  type ProviderRemainingQuota,
  type QuotaBucketItem,
  type SessionUsageSummary,
} from '@superagent/shared'
import { useI18n } from '../i18n'

export interface ContextWindowMeterProps {
  usage: SessionUsageSummary | null
  remainingQuota?: ProviderRemainingQuota | null
  loadingQuota?: boolean
  onRefreshQuota?: () => void
  onOpenUsageSettings?: () => void
  defaultOpen?: boolean
}

function formatTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`
  return String(Math.round(n))
}

function formatUsd(cost: number): string | null {
  if (!Number.isFinite(cost) || cost <= 0) return null
  return cost < 0.01 ? `$${cost.toFixed(4)}` : `$${cost.toFixed(2)}`
}

function formatQuotaTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    })
  } catch {
    return ''
  }
}

function formatBucketLabel(
  bucket: QuotaBucketItem,
  l: ReturnType<typeof useI18n>['l']
): string {
  if (bucket.window === '5h') return l('5 小时剩余', '5h left')
  if (bucket.window === 'weekly') return l('周剩余', 'Weekly left')
  if (bucket.window === 'monthly') return l('月剩余', 'Monthly left')
  return bucket.label
}

export const ContextWindowMeter: React.FC<ContextWindowMeterProps> = ({
  usage,
  remainingQuota,
  loadingQuota = false,
  onRefreshQuota,
  onOpenUsageSettings,
  defaultOpen = false,
}) => {
  const { l, isZh, formatDateTime } = useI18n()
  const [open, setOpen] = useState(defaultOpen)
  const [nowMs, setNowMs] = useState<number>(() => Date.now())
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    return () => document.removeEventListener('mousedown', onMouseDown)
  }, [open])

  useEffect(() => {
    if (!open || !remainingQuota?.buckets.length) return
    setNowMs(Date.now())
  }, [open, remainingQuota])

  useEffect(() => {
    if (!open || !remainingQuota?.buckets.length) return
    const tickMs = getQuotaCountdownTickMs(remainingQuota.buckets, nowMs)
    if (tickMs === null) return
    const timer = window.setTimeout(() => setNowMs(Date.now()), tickMs)
    return () => window.clearTimeout(timer)
  }, [open, remainingQuota, nowMs])

  const used = usage?.contextUsedTokens ?? 0
  const max = usage?.contextMaxTokens ?? 0
  const hasWindow = max > 0 && Number.isFinite(max)
  const pct = hasWindow ? Math.max(0, Math.min(100, (used / max) * 100)) : null
  const ringColor =
    pct === null
      ? 'var(--desk-text-secondary)'
      : pct > 90
        ? 'var(--desk-danger)'
        : pct >= 70
          ? 'var(--desk-warning)'
          : 'var(--desk-text-secondary)'

  const size = 16
  const stroke = 1.75
  const r = 6
  const circumference = 2 * Math.PI * r
  const dashOffset = pct === null ? circumference : circumference * (1 - pct / 100)
  const costText = usage ? formatUsd(usage.costUsd) : null

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={
          pct !== null
            ? l('上下文窗口已使用 {pct}%', 'Context window {pct}% used', { pct: Math.round(pct) })
            : l('上下文窗口：暂无数据', 'Context window: no data')
        }
        aria-expanded={open}
        title={
          pct !== null
            ? l('上下文 {used} / {max} ({pct}%)', 'Context {used} / {max} ({pct}%)', {
                used: formatTokenCount(used),
                max: formatTokenCount(max),
                pct: Math.round(pct),
              })
            : l('查看用量与上下文窗口', 'View usage and context window')
        }
        className="select-none h-8 px-2 rounded-full inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors hover:bg-[var(--desk-bg-hover)]"
        style={{ color: 'var(--desk-text-secondary)', fontSize: 'var(--desk-fs-md)' }}
      >
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="w-4 h-4 shrink-0"
          aria-hidden="true"
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="var(--desk-separator)"
            strokeWidth={stroke}
          />
          {pct !== null && (
            <circle
              cx={size / 2}
              cy={size / 2}
              r={r}
              fill="none"
              stroke={ringColor}
              strokeWidth={stroke}
              strokeDasharray={circumference}
              strokeDashoffset={dashOffset}
              strokeLinecap="round"
              transform={`rotate(-90 ${size / 2} ${size / 2})`}
            />
          )}
        </svg>
        {pct !== null && (
          <span className="tabular-nums font-medium" style={{ color: ringColor }}>
            {Math.round(pct)}%
          </span>
        )}
      </button>

      {open && (
        <div
          className="select-none absolute bottom-full right-0 mb-2 w-[276px] rounded-xl p-3 flex flex-col gap-2.5 desk-popover"
          style={{
            zIndex: 60,
            fontSize: 'var(--desk-fs-xs)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[12px]" style={{ color: 'var(--desk-text-primary)' }}>
              {l('上下文窗口与用量', 'Context Window & Usage')}
            </span>
            {pct !== null && (
              <span className="tabular-nums font-medium" style={{ color: ringColor }}>
                {l('已用 {pct}%', '{pct}% used', { pct: pct.toFixed(1) })}
              </span>
            )}
          </div>

          {hasWindow ? (
            <div className="flex flex-col gap-1">
              <div
                className="h-1.5 rounded-full overflow-hidden"
                style={{ background: 'var(--desk-bg-control)' }}
              >
                <div
                  className="h-full rounded-full transition-all"
                  style={{ width: `${pct ?? 0}%`, background: ringColor }}
                />
              </div>
              <div
                className="flex items-center justify-between tabular-nums"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                <span>{used.toLocaleString()} tokens</span>
                <span>{l('上限 {max}', 'Limit {max}', { max: max.toLocaleString() })}</span>
              </div>
            </div>
          ) : (
            <div style={{ color: 'var(--desk-text-secondary)' }}>
              {l('暂无上下文窗口数据', 'No context window data')}
            </div>
          )}

          {usage && (
            <div
              className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1.5 tabular-nums"
              style={{ borderTop: '1px solid var(--desk-separator)' }}
            >
              <span style={{ color: 'var(--desk-text-secondary)' }}>{l('输入 Token', 'Input tokens')}</span>
              <span className="text-right font-medium">{usage.inputTokens.toLocaleString()}</span>
              <span style={{ color: 'var(--desk-text-secondary)' }}>{l('输出 Token', 'Output tokens')}</span>
              <span className="text-right font-medium">{usage.outputTokens.toLocaleString()}</span>
              {usage.cachedInputTokens > 0 && (
                <>
                  <span style={{ color: 'var(--desk-text-secondary)' }}>{l('缓存命中', 'Cached input')}</span>
                  <span className="text-right font-medium">{usage.cachedInputTokens.toLocaleString()}</span>
                </>
              )}
              <span style={{ color: 'var(--desk-text-secondary)' }}>{l('累计轮次', 'Turns')}</span>
              <span className="text-right font-medium">{usage.turnCount}</span>
              {costText && (
                <>
                  <span style={{ color: 'var(--desk-text-secondary)' }}>{l('估算费用', 'Estimated cost')}</span>
                  <span className="text-right font-medium">{costText}</span>
                </>
              )}
            </div>
          )}

          {(remainingQuota !== undefined || onRefreshQuota) && (
            <div
              className="flex flex-col gap-1.5 pt-2"
              style={{ borderTop: '1px solid var(--desk-separator)' }}
              data-meter-quota-section="true"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="font-semibold text-[11px]" style={{ color: 'var(--desk-text-primary)' }}>
                    {l('剩余额度', 'Remaining Quota')}
                  </span>
                  {remainingQuota?.queriedAt && (
                    <span
                      className="text-[9.5px] tabular-nums truncate"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      {formatQuotaTime(remainingQuota.queriedAt)}
                    </span>
                  )}
                </div>
                {onRefreshQuota && (
                  <button
                    type="button"
                    data-meter-refresh-quota="true"
                    disabled={loadingQuota}
                    onClick={onRefreshQuota}
                    aria-label={l('刷新剩余额度', 'Refresh remaining quota')}
                    title={l('刷新剩余额度', 'Refresh remaining quota')}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md cursor-pointer transition-colors hover:bg-[var(--desk-bg-hover)] disabled:opacity-50"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {loadingQuota ? (
                      <Loader2 size={10} className="animate-spin" />
                    ) : (
                      <RefreshCw size={10} />
                    )}
                    <span className="text-[10px]">{l('刷新', 'Refresh')}</span>
                  </button>
                )}
              </div>

              {loadingQuota && !remainingQuota ? (
                <div style={{ color: 'var(--desk-text-secondary)' }}>
                  {l('正在查询额度...', 'Fetching quota...')}
                </div>
              ) : remainingQuota ? (
                remainingQuota.status === 'error' ? (
                  <div className="text-[10.5px] break-words" style={{ color: 'var(--desk-danger)' }}>
                    {remainingQuota.error || l('额度查询失败', 'Failed to query quota')}
                  </div>
                ) : remainingQuota.buckets.length > 0 ? (
                  <div className="flex flex-col gap-1.5">
                    {remainingQuota.buckets.slice(0, 4).map((b) => {
                      const pctVal = b.remainingPercent
                      const barColor =
                        pctVal === undefined
                          ? 'var(--desk-accent)'
                          : pctVal <= 15
                            ? 'var(--desk-danger)'
                            : pctVal <= 30
                              ? 'var(--desk-warning)'
                              : 'var(--desk-accent)'
                      const countdown = computeQuotaResetCountdown(
                        b.resetAt,
                        nowMs,
                        isZh ? 'zh' : 'en'
                      )
                      const exactResetTime = countdown
                        ? formatDateTime(new Date(countdown.resetAtMs), {
                            month: '2-digit',
                            day: '2-digit',
                            hour: '2-digit',
                            minute: '2-digit',
                            hour12: false,
                          })
                        : ''
                      return (
                        <div key={b.id} className="flex flex-col gap-0.5">
                          <div className="flex items-center justify-between gap-2 text-[10.5px]">
                            <span
                              className="truncate"
                              style={{ color: 'var(--desk-text-secondary)' }}
                              title={b.group ? `${b.group} · ${b.label}` : b.label}
                            >
                              {b.group ? `${b.group} · ` : ''}
                              {formatBucketLabel(b, l)}
                            </span>
                            <span
                              className="tabular-nums font-medium shrink-0"
                              style={{ color: pctVal !== undefined ? barColor : 'var(--desk-text-primary)' }}
                            >
                              {b.remainingText ?? (pctVal !== undefined ? `${pctVal}%` : '—')}
                            </span>
                          </div>
                          {pctVal !== undefined && (
                            <div
                              className="h-1 rounded-full overflow-hidden"
                              style={{ background: 'var(--desk-bg-control)' }}
                            >
                              <div
                                className="h-full rounded-full"
                                style={{
                                  width: `${Math.max(0, Math.min(100, pctVal))}%`,
                                  background: barColor,
                                }}
                              />
                            </div>
                          )}
                          {countdown && (
                            <div
                              data-quota-reset-countdown={b.id}
                              className="text-[length:var(--desk-fs-xs)] tabular-nums"
                              style={{ color: 'var(--desk-text-secondary)' }}
                              title={
                                exactResetTime
                                  ? l('重置时间：{time}', 'Resets at: {time}', {
                                      time: exactResetTime,
                                    })
                                  : undefined
                              }
                            >
                              {countdown.expired
                                ? l('已到刷新时间', 'Reset due')
                                : l('{countdown}后刷新', 'Refreshes in {countdown}', {
                                    countdown: countdown.durationText,
                                  })}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="tabular-nums font-medium">
                    {remainingQuota.summary || l('暂无可用额度明细', 'No quota details')}
                  </div>
                )
              ) : (
                <div style={{ color: 'var(--desk-text-secondary)' }}>
                  {l('点击刷新查询当前剩余额度', 'Click refresh to check remaining quota')}
                </div>
              )}
            </div>
          )}

          {onOpenUsageSettings && (
            <button
              type="button"
              onClick={() => {
                setOpen(false)
                onOpenUsageSettings()
              }}
              className="desk-btn desk-btn-sm w-full justify-center gap-1.5 mt-0.5"
            >
              <BarChart3 size={12} />
              <span>{l('查看全部使用情况', 'View All Usage')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
