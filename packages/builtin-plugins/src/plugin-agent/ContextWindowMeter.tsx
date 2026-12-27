import React, { useEffect, useRef, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import type { SessionUsageSummary } from '@superagent/shared'

export interface ContextWindowMeterProps {
  usage: SessionUsageSummary | null
  onOpenUsageSettings?: () => void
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

export const ContextWindowMeter: React.FC<ContextWindowMeterProps> = ({
  usage,
  onOpenUsageSettings,
}) => {
  const [open, setOpen] = useState(false)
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
  const stroke = 2
  const r = (size - stroke) / 2
  const circumference = 2 * Math.PI * r
  const dashOffset = pct === null ? circumference : circumference * (1 - pct / 100)
  const costText = usage ? formatUsd(usage.costUsd) : null

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-label={
          pct !== null ? `上下文窗口已使用 ${Math.round(pct)}%` : '上下文窗口：暂无数据'
        }
        aria-expanded={open}
        title={
          pct !== null
            ? `上下文 ${formatTokenCount(used)} / ${formatTokenCount(max)} (${Math.round(pct)}%)`
            : '查看用量与上下文窗口'
        }
        className="select-none h-7 px-1.5 rounded-full inline-flex items-center gap-1 cursor-pointer transition-colors hover:bg-[var(--desk-bg-hover)]"
        style={{ color: 'var(--desk-text-secondary)' }}
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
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
          <span className="tabular-nums text-[10.5px] font-medium" style={{ color: ringColor }}>
            {Math.round(pct)}%
          </span>
        )}
      </button>

      {open && (
        <div
          className="select-none absolute bottom-full right-0 mb-2 w-[264px] rounded-xl p-3 flex flex-col gap-2.5 desk-surface-solid"
          style={{
            zIndex: 60,
            boxShadow: '0 16px 40px rgba(0, 0, 0, 0.34)',
            fontSize: 'var(--desk-fs-xs)',
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[12px]" style={{ color: 'var(--desk-text-primary)' }}>
              上下文窗口与用量
            </span>
            {pct !== null && (
              <span className="tabular-nums font-medium" style={{ color: ringColor }}>
                已用 {pct.toFixed(1)}%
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
                <span>上限 {max.toLocaleString()}</span>
              </div>
            </div>
          ) : (
            <div style={{ color: 'var(--desk-text-secondary)' }}>暂无上下文窗口数据</div>
          )}

          {usage && (
            <div
              className="grid grid-cols-2 gap-x-3 gap-y-1 pt-1.5 tabular-nums"
              style={{ borderTop: '1px solid var(--desk-separator)' }}
            >
              <span style={{ color: 'var(--desk-text-secondary)' }}>输入 Token</span>
              <span className="text-right font-medium">{usage.inputTokens.toLocaleString()}</span>
              <span style={{ color: 'var(--desk-text-secondary)' }}>输出 Token</span>
              <span className="text-right font-medium">{usage.outputTokens.toLocaleString()}</span>
              {usage.cachedInputTokens > 0 && (
                <>
                  <span style={{ color: 'var(--desk-text-secondary)' }}>缓存命中</span>
                  <span className="text-right font-medium">{usage.cachedInputTokens.toLocaleString()}</span>
                </>
              )}
              <span style={{ color: 'var(--desk-text-secondary)' }}>累计轮次</span>
              <span className="text-right font-medium">{usage.turnCount}</span>
              {costText && (
                <>
                  <span style={{ color: 'var(--desk-text-secondary)' }}>估算费用</span>
                  <span className="text-right font-medium">{costText}</span>
                </>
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
              <span>查看全部使用情况</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
