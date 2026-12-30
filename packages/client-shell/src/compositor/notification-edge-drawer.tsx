import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Bell,
  Check,
  ChevronUp,
  Copy,
  ExternalLink,
  History,
  MessageSquare,
  Pin,
  Send,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react'
import {
  NOTIFICATION_DEFAULT_DURATION_MS,
  NOTIFICATION_DRAWER_MAX_HEIGHT_DIP,
  NOTIFICATION_DRAWER_MIN_HEIGHT_DIP,
  getHighestNotificationLevel,
  type DesktopNotification,
  type EdgeDockPluginState,
  type NotificationAction,
  type NotificationActionResult,
  type NotificationCenterState,
  type NotificationLevel,
  type ThemeTokens,
} from '@superagent/shared'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import type { HostRpcService } from '../client-kernel'

export interface NotificationEdgeDrawerProps {
  rpc: Pick<HostRpcService, 'invoke' | 'on'>
  dockState: EdgeDockPluginState
  theme: ThemeTokens
  initialState?: NotificationCenterState | null
}

function levelColor(level: NotificationLevel): string {
  if (level === 'error') return 'var(--desk-danger)'
  if (level === 'warning') return 'var(--desk-warning)'
  if (level === 'success') return 'var(--desk-success)'
  return 'var(--desk-accent)'
}

function levelSoftBg(level: NotificationLevel): string {
  if (level === 'error') return 'var(--desk-danger-soft)'
  if (level === 'warning') return 'var(--desk-warning-soft)'
  if (level === 'success') return 'var(--desk-success-soft)'
  return 'var(--desk-accent-soft)'
}

function shouldOfferExpand(message: string): boolean {
  return message.length > 140 || message.split('\n').length > 4
}

function actionIcon(kind: NotificationAction['kind']): React.ReactNode {
  if (kind === 'open-url') return <ExternalLink size={11} />
  if (kind === 'copy') return <Copy size={11} />
  if (kind === 'send-to-router') return <Send size={11} />
  if (kind === 'open-router-viewer') return <Bell size={11} />
  return <MessageSquare size={11} />
}

function computeCountdownTiming(
  item: DesktopNotification,
  hoverPaused: boolean,
  baseNowMs: number
): { fraction: number; remainingMs: number } {
  if (item.displayMode !== 'transient') return { fraction: 0, remainingMs: 0 }
  const total = Math.max(1, item.durationMs ?? NOTIFICATION_DEFAULT_DURATION_MS)
  if (hoverPaused && item.remainingMs !== undefined) {
    const rem = Math.max(0, item.remainingMs)
    return { fraction: Math.max(0, Math.min(1, rem / total)), remainingMs: rem }
  }
  if (item.expiresAt !== undefined) {
    const rem = Math.max(0, item.expiresAt - baseNowMs)
    return { fraction: Math.max(0, Math.min(1, rem / total)), remainingMs: rem }
  }
  if (item.remainingMs !== undefined) {
    const rem = Math.max(0, item.remainingMs)
    return { fraction: Math.max(0, Math.min(1, rem / total)), remainingMs: rem }
  }
  return { fraction: 1, remainingMs: total }
}

export function computeNotificationDrawerHeightDip(
  headerHeight: number,
  listInnerHeight: number
): number | null {
  if (!Number.isFinite(headerHeight) || !Number.isFinite(listInnerHeight)) return null
  const natural = Math.ceil(headerHeight + listInnerHeight)
  if (natural <= 0) return null
  return Math.max(
    NOTIFICATION_DRAWER_MIN_HEIGHT_DIP,
    Math.min(NOTIFICATION_DRAWER_MAX_HEIGHT_DIP, natural + 2)
  )
}

export function bindNotificationDrawerHeightObserver(opts: {
  headerEl: { offsetHeight: number }
  listInnerEl: { offsetHeight: number }
  lastReportedRef: { current: number }
  onHeight: (heightDip: number) => void
  ResizeObserverCtor?: typeof ResizeObserver
}): () => void {
  const reportHeight = () => {
    const clamped = computeNotificationDrawerHeightDip(
      opts.headerEl.offsetHeight,
      opts.listInnerEl.offsetHeight
    )
    if (clamped === null) return
    if (Math.abs(clamped - opts.lastReportedRef.current) < 2) return
    opts.lastReportedRef.current = clamped
    opts.onHeight(clamped)
  }

  reportHeight()
  if (!opts.ResizeObserverCtor) return () => undefined
  const observer = new opts.ResizeObserverCtor(() => reportHeight())
  observer.observe(opts.headerEl as unknown as Element)
  observer.observe(opts.listInnerEl as unknown as Element)
  return () => observer.disconnect()
}

export const NotificationEdgeDrawer: React.FC<NotificationEdgeDrawerProps> = ({
  rpc,
  dockState,
  theme,
  initialState = null,
}) => {
  const { l, formatDateTime } = useI18n()
  const [state, setState] = useState<NotificationCenterState | null>(initialState)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const headerRef = useRef<HTMLDivElement | null>(null)
  const listInnerRef = useRef<HTMLDivElement | null>(null)
  const lastReportedHeightRef = useRef<number>(0)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    let alive = true
    if (!initialState) {
      void rpc
        .invoke<NotificationCenterState>('notifications.getState')
        .then((st) => {
          if (alive && st) setState(st)
        })
        .catch(() => undefined)
    }
    const unsub = rpc.on<NotificationCenterState>('notifications:state', (st) => {
      if (alive && st) setState(st)
    })
    return () => {
      alive = false
      unsub()
    }
  }, [rpc, initialState])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
      }
    }
  }, [])

  const phase = dockState.phase
  const isDrawerVisible = phase === 'open' || phase === 'pinned'
  const wasDrawerVisibleRef = useRef(isDrawerVisible)
  const isExpandedWindow = phase !== 'peek'
  const { layout } = dockState
  const earLeft = isExpandedWindow ? layout.peekOffsetX : 0
  const isLight = theme.presetId === 'glass-light'

  const activeItems = state?.active ?? []
  const historyItems = state?.history ?? []
  const historyOpen = Boolean(state?.historyOpen)
  const hasPersistent = activeItems.some((n) => n.displayMode === 'persistent')
  const isCompactSingle = !historyOpen && activeItems.length === 1
  const badgeCount = dockState.badge?.count ?? activeItems.filter((n) => n.displayMode === 'persistent').length
  const badgeLevel: NotificationLevel =
    dockState.badge?.level ?? getHighestNotificationLevel(activeItems)

  useEffect(() => {
    if (!isDrawerVisible && (wasDrawerVisibleRef.current || state?.hoverPaused)) {
      void rpc.invoke('notifications.setHoverPaused', false).catch(() => undefined)
    }
    wasDrawerVisibleRef.current = isDrawerVisible
  }, [isDrawerVisible, state?.hoverPaused, rpc])

  // 动态内容高度上报（分别测量顶栏与未裁剪卡片包裹层，实时同步至 EdgeDockManagerService，钳制 [72, 440]）
  useLayoutEffect(() => {
    if (!isDrawerVisible) {
      lastReportedHeightRef.current = 0
      return
    }
    const headerEl = headerRef.current
    const listInnerEl = listInnerRef.current
    if (!headerEl || !listInnerEl) return

    return bindNotificationDrawerHeightObserver({
      headerEl,
      listInnerEl,
      lastReportedRef: lastReportedHeightRef,
      ResizeObserverCtor: typeof ResizeObserver !== 'undefined' ? ResizeObserver : undefined,
      onHeight: (clamped) => {
        void rpc
          .invoke<boolean>('edgeDock.updateDynamicHeight', dockState.pluginId, clamped)
          .catch(() => undefined)
      },
    })
  }, [
    isDrawerVisible,
    dockState.pluginId,
    isCompactSingle,
    activeItems.length,
    historyItems.length,
    historyOpen,
    expandedIds,
    rpc,
  ])

  const baseNowMs = state?.ts ?? Date.now()
  const formatTimeLabel = useMemo(() => {
    return (ts: number): string => {
      const diffSec = Math.max(0, Math.floor((baseNowMs - ts) / 1000))
      if (diffSec < 60) return l('刚刚', 'Just now')
      if (diffSec < 3600) return l('{m} 分钟前', '{m}m ago', { m: Math.floor(diffSec / 60) })
      return formatDateTime(ts)
    }
  }, [baseNowMs, l, formatDateTime])

  const handleAction = async (notif: DesktopNotification, action: NotificationAction) => {
    try {
      const res = await rpc.invoke<NotificationActionResult>(
        'notifications.triggerAction',
        notif.id,
        action.id
      )
      if (action.kind === 'copy' && res?.ok) {
        const key = `${notif.id}:${action.id}`
        setCopiedKey(key)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          setCopiedKey((prev) => (prev === key ? null : prev))
        }, 1500)
      }
    } catch {
      // 忽略瞬时 RPC 异常
    }
  }

  const handleMouseEnter = () => {
    void rpc.invoke('edgeDock.pointerEnter', dockState.pluginId)
    if (isDrawerVisible) {
      void rpc.invoke('notifications.setHoverPaused', true)
    }
  }

  const handleMouseLeave = () => {
    void rpc.invoke('edgeDock.pointerLeave', dockState.pluginId)
    void rpc.invoke('notifications.setHoverPaused', false)
  }

  const handleFoldOrClose = () => {
    if (hasPersistent) {
      void rpc.invoke('notifications.setFolded', true)
    } else if (historyOpen || activeItems.length === 0) {
      void rpc.invoke('notifications.toggleDrawer')
    } else {
      void rpc.invoke('notifications.dismissAll', { includePersistent: false })
    }
  }

  const renderCard = (item: DesktopNotification, isHistory: boolean) => {
    const color = levelColor(item.level)
    const isExpanded = Boolean(expandedIds[item.id])
    const canExpand = shouldOfferExpand(item.message)
    const isPersistent = item.displayMode === 'persistent' && !isHistory
    const isTransient = item.displayMode === 'transient' && !isHistory
    const timing = isTransient
      ? computeCountdownTiming(item, Boolean(state?.hoverPaused), state?.ts ?? Date.now())
      : { fraction: 0, remainingMs: 0 }

    return (
      <div
        key={item.id}
        className="relative overflow-hidden rounded-[8px]"
        style={{
          background: 'var(--desk-bg-card-solid)',
          border: '1px solid var(--desk-border)',
          opacity: isHistory ? 0.85 : 1,
        }}
      >
        <div
          className="absolute left-0 top-0 bottom-0"
          style={{ width: 3, background: color }}
        />

        <div className="pl-3 pr-2 py-2 flex flex-col gap-1">
          {/* 标题行 */}
          <div className="flex items-start justify-between gap-2 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
              {isPersistent && (
                <span
                  className="inline-flex items-center justify-center shrink-0"
                  title={l('常驻提醒', 'Pinned alert')}
                  style={{ color }}
                >
                  <Pin size={11} />
                </span>
              )}
              <span
                className="text-[12.5px] font-semibold leading-tight truncate"
                style={{ color: 'var(--desk-text-primary)' }}
              >
                {item.title}
              </span>
              {item.workspaceName && (
                <span className="desk-chip shrink-0">{item.workspaceName}</span>
              )}
              {item.trustLevel === 'untrusted-trigger' && (
                <span
                  className="inline-flex items-center gap-0.5 text-[10px] font-medium px-1.5 py-0.5 rounded-[5px] shrink-0"
                  style={{
                    background: 'var(--desk-warning-soft)',
                    color: 'var(--desk-warning)',
                  }}
                >
                  <ShieldAlert size={10} />
                  <span>{l('触发器来源', 'Untrusted trigger')}</span>
                </span>
              )}
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <span
                className="text-[10.5px] tabular-nums whitespace-nowrap"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {formatTimeLabel(isHistory ? (item.closedAt ?? item.updatedAt) : item.updatedAt)}
              </span>
              {!isHistory && (
                <button
                  type="button"
                  aria-label={l('关闭通知', 'Dismiss notification')}
                  title={l('关闭通知', 'Dismiss notification')}
                  onClick={() => void rpc.invoke('notifications.dismiss', item.id)}
                  className="desk-pressable w-[20px] h-[20px] flex items-center justify-center rounded-[5px] cursor-pointer"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          {/* 正文（默认 4 行截断，支持展开全文） */}
          <div
            className="text-[12px] leading-[1.45] whitespace-pre-wrap break-words"
            style={{
              color: 'var(--desk-text-secondary)',
              ...(!isExpanded && canExpand
                ? {
                    display: '-webkit-box',
                    WebkitLineClamp: 4,
                    WebkitBoxOrient: 'vertical' as const,
                    overflow: 'hidden',
                  }
                : {}),
            }}
          >
            {item.message}
          </div>

          {(canExpand || item.actions.length > 0 || (isHistory && item.routerName)) && (
            <div className="flex items-center justify-between gap-2 pt-0.5 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                {item.actions.map((act) => {
                  const key = `${item.id}:${act.id}`
                  const isCopied = act.kind === 'copy' && copiedKey === key
                  const localizedLabel =
                    act.id === 'open-session' && act.label === '打开会话'
                      ? l('打开会话', 'Open Session')
                      : act.label
                  const tooltip =
                    act.kind === 'send-to-router'
                      ? (act.prompt ?? localizedLabel)
                      : act.kind === 'open-url'
                        ? (act.url ?? localizedLabel)
                        : localizedLabel
                  return (
                    <button
                      key={act.id}
                      type="button"
                      title={tooltip}
                      onClick={() => void handleAction(item, act)}
                      className="desk-pressable inline-flex items-center gap-1 px-2 h-[22px] rounded-[6px] text-[11px] font-medium cursor-pointer"
                      style={{
                        background: isCopied ? 'var(--desk-success-soft)' : levelSoftBg(item.level),
                        color: isCopied ? 'var(--desk-success)' : color,
                        border: '1px solid var(--desk-border)',
                      }}
                    >
                      {isCopied ? <Check size={11} /> : actionIcon(act.kind)}
                      <span>{isCopied ? l('已复制', 'Copied') : localizedLabel}</span>
                    </button>
                  )
                })}
                {isHistory && item.routerName && (
                  <span
                    className="text-[10.5px] truncate"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {item.routerName}
                  </span>
                )}
              </div>

              {canExpand && (
                <button
                  type="button"
                  onClick={() =>
                    setExpandedIds((prev) => ({ ...prev, [item.id]: !prev[item.id] }))
                  }
                  className="desk-pressable text-[11px] font-medium cursor-pointer px-1 rounded-[4px]"
                  style={{ color: 'var(--desk-accent)' }}
                >
                  {isExpanded ? l('收起', 'Collapse') : l('展开全文', 'Show more')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* transient 底部 2px 倒计时条（纯合成器 CSS scaleX 动画，悬停暂停，零 JS 定时器重绘） */}
        {isTransient && (
          <div
            className="absolute left-0 right-0 bottom-0 h-[2px] overflow-hidden"
            style={{ background: 'var(--desk-separator)' }}
          >
            <div
              key={`${item.id}:${item.updatedAt}:${item.expiresAt ?? ''}:${Boolean(state?.hoverPaused)}`}
              className="h-full origin-left"
              style={
                state?.hoverPaused
                  ? {
                      background: color,
                      opacity: 0.55,
                      transform: `scaleX(${timing.fraction.toFixed(4)})`,
                    }
                  : ({
                      background: color,
                      opacity: 0.9,
                      '--desk-countdown-from': timing.fraction.toFixed(4),
                      animation: `desk-notif-countdown ${Math.max(1, Math.round(timing.remainingMs))}ms linear forwards`,
                    } as React.CSSProperties)
              }
            />
          </div>
        )}
      </div>
    )
  }

  const showEar = dockState.idleVisibility === 'peek' && !isDrawerVisible
  const pillText = l('{count} 条常驻提醒', '{count} pinned', { count: Math.max(1, badgeCount) })

  return (
    <div
      className="fixed inset-0 overflow-hidden select-none"
      style={{ background: 'transparent', pointerEvents: 'none' }}
    >
      {/* 顶部居中折叠胶囊耳标（仅在存在已折叠常驻通知时出现，空态完全隐形） */}
      {showEar && (
        <button
          type="button"
          aria-label={pillText}
          title={l('{text}（悬停或点击展开）', '{text} (hover or click to expand)', { text: pillText })}
          onMouseEnter={() => void rpc.invoke('edgeDock.pointerEnter', dockState.pluginId)}
          onMouseLeave={() => void rpc.invoke('edgeDock.pointerLeave', dockState.pluginId)}
          onClick={() => void rpc.invoke('notifications.setFolded', false)}
          className="fixed top-0 flex items-center justify-center gap-1.5 px-2.5 border-0 cursor-pointer outline-none"
          style={{
            left: earLeft,
            width: layout.peekWidth,
            height: layout.peekHeight,
            borderRadius: '0 0 10px 10px',
            background: 'var(--desk-bg-surface-strong)',
            borderLeft: '1px solid var(--desk-border)',
            borderRight: '1px solid var(--desk-border)',
            borderBottom: '1px solid var(--desk-border)',
            boxShadow: isLight
              ? '0 4px 12px rgba(15, 23, 42, 0.12)'
              : '0 4px 14px rgba(0, 0, 0, 0.4)',
            color: 'var(--desk-text-primary)',
            pointerEvents: 'auto',
            zIndex: 20,
          }}
        >
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ background: levelColor(badgeLevel) }}
          />
          <span className="text-[11px] font-medium truncate tabular-nums">
            {pillText}
          </span>
        </button>
      )}

      {/* 下拉通知窗主体 */}
      <div
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        className="fixed top-0 flex flex-col overflow-hidden"
        style={{
          left: layout.panelOffsetX,
          width: layout.panelWidth,
          height: layout.panelHeight,
          borderRadius: '0 0 var(--desk-radius) var(--desk-radius)',
          background: 'var(--desk-bg-surface-strong)',
          borderLeft: '1px solid var(--desk-border)',
          borderRight: '1px solid var(--desk-border)',
          borderBottom: '1px solid var(--desk-border)',
          boxShadow: isLight
            ? '0 10px 28px rgba(15, 23, 42, 0.12), 0 2px 8px rgba(15, 23, 42, 0.06)'
            : '0 14px 32px rgba(0, 0, 0, 0.45), 0 2px 8px rgba(0, 0, 0, 0.24)',
          color: 'var(--desk-text-primary)',
          transform: isDrawerVisible
            ? 'translate3d(0, 0, 0)'
            : 'translate3d(0, calc(-100% - 16px), 0)',
          opacity: isDrawerVisible ? 1 : 0,
          pointerEvents: isDrawerVisible ? 'auto' : 'none',
          visibility: phase === 'peek' ? 'hidden' : 'visible',
          transition: isDrawerVisible
            ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease'
            : 'transform 180ms cubic-bezier(0.4, 0, 1, 1), opacity 140ms ease',
          zIndex: 10,
        }}
      >
        <div className="flex flex-col flex-1 min-h-0">
          {/* 顶栏 */}
          {isCompactSingle ? (
            <div
              ref={headerRef}
              data-notif-header="compact"
              className="shrink-0 flex items-center justify-between px-2.5 gap-2"
              style={{
                height: 26,
                borderBottom: '1px solid var(--desk-separator)',
              }}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ background: levelColor(activeItems[0].level) }}
                />
                <span className="text-[11px] font-medium truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                  {activeItems[0].routerName ?? l('路由通知', 'Router notification')}
                </span>
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  title={l('查看历史通知', 'View notification history')}
                  aria-label={l('查看历史通知', 'View notification history')}
                  onClick={() => void rpc.invoke('notifications.openHistory')}
                  className="desk-pressable w-[20px] h-[20px] flex items-center justify-center rounded-[5px] cursor-pointer"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  <History size={12} />
                </button>
                <button
                  type="button"
                  title={
                    hasPersistent
                      ? l('收起到耳标', 'Fold to pill')
                      : l('收起', 'Close')
                  }
                  aria-label={
                    hasPersistent
                      ? l('收起到耳标', 'Fold to pill')
                      : l('收起', 'Close')
                  }
                  onClick={handleFoldOrClose}
                  className="desk-pressable w-[20px] h-[20px] flex items-center justify-center rounded-[5px] cursor-pointer"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  <ChevronUp size={13} />
                </button>
              </div>
            </div>
          ) : (
            <div
              ref={headerRef}
              data-notif-header="full"
              className="shrink-0 flex items-center justify-between px-2.5 gap-2"
              style={{
                height: 30,
                borderBottom: '1px solid var(--desk-separator)',
              }}
            >
              <div className="flex items-center gap-1 min-w-0">
                <button
                  type="button"
                  onClick={() => void rpc.invoke('notifications.setFolded', false)}
                  className="desk-pressable px-2 h-[22px] rounded-[5px] text-[11.5px] font-medium cursor-pointer"
                  style={{
                    background: !historyOpen ? 'var(--desk-accent-soft)' : 'transparent',
                    color: !historyOpen ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                  }}
                >
                  {l('活跃 ({count})', 'Active ({count})', { count: activeItems.length })}
                </button>
                <button
                  type="button"
                  onClick={() => void rpc.invoke('notifications.openHistory')}
                  className="desk-pressable px-2 h-[22px] rounded-[5px] text-[11.5px] font-medium cursor-pointer"
                  style={{
                    background: historyOpen ? 'var(--desk-accent-soft)' : 'transparent',
                    color: historyOpen ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                  }}
                >
                  {l('历史 ({count})', 'History ({count})', { count: historyItems.length })}
                </button>
              </div>

              <div className="flex items-center gap-1 shrink-0">
                {historyOpen ? (
                  historyItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void rpc.invoke('notifications.clearHistory')}
                      className="desk-pressable inline-flex items-center gap-1 px-1.5 h-[22px] rounded-[5px] text-[11px] cursor-pointer"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      <Trash2 size={11} />
                      <span>{l('清空历史', 'Clear history')}</span>
                    </button>
                  )
                ) : (
                  activeItems.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        void rpc.invoke('notifications.dismissAll', { includePersistent: true })
                      }
                      className="desk-pressable px-1.5 h-[22px] rounded-[5px] text-[11px] cursor-pointer"
                      style={{ color: 'var(--desk-text-secondary)' }}
                    >
                      {l('全部关闭', 'Dismiss all')}
                    </button>
                  )
                )}
                <button
                  type="button"
                  title={
                    hasPersistent
                      ? l('收起到耳标', 'Fold to pill')
                      : l('收起', 'Close')
                  }
                  aria-label={
                    hasPersistent
                      ? l('收起到耳标', 'Fold to pill')
                      : l('收起', 'Close')
                  }
                  onClick={handleFoldOrClose}
                  className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  <ChevronUp size={13} />
                </button>
              </div>
            </div>
          )}

          {/* 列表区：滚动容器内部嵌套未裁剪包裹层以准确测量自然高度 */}
          <div
            className="flex-1 min-h-0 overflow-y-auto"
            style={{
              maxHeight: isCompactSingle
                ? NOTIFICATION_DRAWER_MAX_HEIGHT_DIP - 26
                : NOTIFICATION_DRAWER_MAX_HEIGHT_DIP - 30,
            }}
          >
            <div
              ref={listInnerRef}
              data-notif-list-inner="true"
              className="p-2 flex flex-col gap-1.5"
            >
              {historyOpen ? (
                historyItems.length === 0 ? (
                  <div
                    className="py-5 text-center text-[12px]"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {l('暂无历史通知记录', 'No notification history')}
                  </div>
                ) : (
                  historyItems.map((item) => renderCard(item, true))
                )
              ) : activeItems.length === 0 ? (
                <div
                  className="py-5 text-center text-[12px]"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  {l('当前没有活跃通知', 'No active notifications')}
                </div>
              ) : (
                activeItems.map((item) => renderCard(item, false))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
