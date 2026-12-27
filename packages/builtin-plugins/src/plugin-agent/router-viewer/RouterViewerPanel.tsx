import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertCircle,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Filter,
  FolderGit2,
  GitBranch,
  Layers,
  Loader2,
  MessageSquare,
  Play,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  Sparkles,
  Square,
  XCircle,
} from 'lucide-react'
import {
  getDeckDirections,
  type AgentStatusSummary,
  type DeckPagerSide,
  type ProgressStatus,
  type RouterEvent,
  type RouterHookPoint,
  type RouterHooksUpdatedEvent,
  type RouterProgressUpdatedEvent,
  type RouterViewerDetail,
  type RouterViewerOverview,
  type RouterViewerTriggerEntry,
  type TriggerDetailBlock,
  type TriggerProgressAction,
  type TriggerProgressItem,
  type TriggerProgressSnapshot,
} from '@superagent/shared'
import type { AgentPanelRpcLike } from '../AgentPanel'
import {
  RouterDetailRendererRegistry,
  resolveProgressCustomViewSpec,
  type PluginDetailSlotRequest,
} from './detail-renderer-registry'
import {
  MAX_VISIBLE_VIEWER_DISPATCHES,
  MAX_VISIBLE_VIEWER_SESSIONS,
  buildViewerCursorItems,
  filterViewerSessions,
  isEditableTarget,
  isWorkingViewerSession,
  reduceRouterViewerNav,
  resolveWorkingSessionFilter,
  type RouterViewerNavState,
  type WorkingSessionFilterMode,
} from './keyboard-nav'
import { ProgressDetailBlocks } from './ProgressDetailBlocks'
import { RouterConnectors, type ConnectorTone, type RouterConnectorItem } from './RouterConnectors'

export interface RouterViewerPanelProps {
  rpc: AgentPanelRpcLike
  pagerSide: DeckPagerSide
  active: boolean
  reducedMotion?: boolean
  onReturnToChat: () => void
  onOpenSession: (sessionId: string) => void
  renderPluginDetailSlot?: (req: PluginDetailSlotRequest) => React.ReactNode
  initialOverview?: RouterViewerOverview | null
  initialDetail?: RouterViewerDetail | null
}

function StatusDot({ status }: { status?: ProgressStatus | 'active' | 'paused' | 'stopped' | 'error' | 'idle' | 'waiting-approval' | 'queued' }) {
  if (status === 'running' || status === 'queued') {
    return <Loader2 size={12} className="animate-spin shrink-0" style={{ color: 'var(--desk-accent)' }} />
  }
  if (status === 'success' || status === 'active') {
    return <CheckCircle2 size={12} className="shrink-0" style={{ color: 'var(--desk-success)' }} />
  }
  if (status === 'failed' || status === 'error') {
    return <XCircle size={12} className="shrink-0" style={{ color: 'var(--desk-danger)' }} />
  }
  if (status === 'warning' || status === 'waiting-approval') {
    return <AlertCircle size={12} className="shrink-0" style={{ color: 'var(--desk-warning)' }} />
  }
  return <Clock size={12} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
}

function toneBadgeStyle(tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'): React.CSSProperties {
  if (tone === 'accent') return { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
  if (tone === 'success') return { background: 'var(--desk-success-soft)', color: 'var(--desk-success)' }
  if (tone === 'warning') return { background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }
  if (tone === 'danger') return { background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' }
  return { background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }
}

const HOOK_POINT_LABELS: Record<RouterHookPoint, string> = {
  'router:before-trigger': '触发前',
  'router:before-route': '路由前',
  'router:before-dispatch': '派发前',
  'router:after-dispatch': '派发后',
  'router:after-run': '完成后',
  'router:on-error': '异常时',
  'router:before-command': '指令前',
  'router:after-command': '指令后',
}

const SESSION_STATUS_LABELS: Record<string, string> = {
  idle: '空闲',
  running: '运行中',
  'waiting-approval': '待审批',
  queued: '排队',
  error: '异常',
}

const PROGRESS_STATUS_BAR_COLOR: Record<ProgressStatus, string> = {
  idle: 'var(--desk-border)',
  queued: 'var(--desk-warning)',
  running: 'var(--desk-accent)',
  success: 'var(--desk-success)',
  warning: 'var(--desk-warning)',
  failed: 'var(--desk-danger)',
  cancelled: 'var(--desk-text-secondary)',
}

export const RouterViewerPanel: React.FC<RouterViewerPanelProps> = ({
  rpc,
  pagerSide,
  active,
  reducedMotion = false,
  onReturnToChat,
  onOpenSession,
  renderPluginDetailSlot,
  initialOverview = null,
  initialDetail = null,
}) => {
  const isMirrored = pagerSide === 'left'
  const { enterDir } = getDeckDirections(pagerSide)
  const intoLanesLabel = isMirrored ? '→' : '←'
  const returnKeyLabel = enterDir === 'r' ? 'Win+→' : 'Win+←'

  const [overview, setOverview] = useState<RouterViewerOverview | null>(initialOverview)
  const [detail, setDetail] = useState<RouterViewerDetail | null>(initialDetail)
  const [loading, setLoading] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  const [lazyDetails, setLazyDetails] = useState<Record<string, TriggerDetailBlock[]>>({})
  const [lazyLoadingKey, setLazyLoadingKey] = useState<string | null>(null)
  const [failedPluginViews, setFailedPluginViews] = useState<Record<string, string>>({})
  const [sessionFilterOverride, setSessionFilterOverride] = useState<WorkingSessionFilterMode | null>(null)

  const [nav, setNav] = useState<RouterViewerNavState>({
    zone: 'routers',
    selectedRouterId: initialDetail?.router.id ?? initialOverview?.routers[0]?.id ?? null,
    activeItemKey: null,
    expandedKeys: [],
    drawerItem: null,
  })

  const navRef = useRef(nav)
  navRef.current = nav
  const detailRef = useRef(detail)
  detailRef.current = detail

  const rootRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const lanesScrollRef = useRef<HTMLDivElement | null>(null)
  const routersScrollRef = useRef<HTMLDivElement | null>(null)
  const laneRefs = useRef<Partial<Record<'hook' | 'working' | 'progress', HTMLElement | null>>>({})
  const selectedRouterElRef = useRef<HTMLElement | null>(null)
  const itemElsRef = useRef<Map<string, HTMLElement>>(new Map())

  const showToast = useCallback((msg: string) => {
    setToast(msg)
    window.setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev))
    }, 2600)
  }, [])

  const loadOverview = useCallback(async () => {
    try {
      const ov = await rpc.invoke<RouterViewerOverview>('router.getViewerOverview')
      if (!ov || !Array.isArray(ov.routers)) return
      setOverview(ov)
      setNav((prev) => {
        if (prev.selectedRouterId && ov.routers.some((r) => r.id === prev.selectedRouterId)) {
          return prev
        }
        return {
          ...prev,
          selectedRouterId: ov.routers[0]?.id ?? null,
        }
      })
    } catch {
      // 忽略瞬时 RPC 异常
    }
  }, [rpc])

  const loadDetail = useCallback(
    async (routerId: string) => {
      setLoading((prev) => (detailRef.current?.router.id === routerId ? prev : true))
      try {
        const res = await rpc.invoke<RouterViewerDetail | null>('router.getViewerDetail', routerId)
        if (res && navRef.current.selectedRouterId === routerId) {
          setDetail(res)
        }
      } catch {
        // 忽略
      } finally {
        setLoading(false)
      }
    },
    [rpc]
  )

  const handleRefreshAll = useCallback(async () => {
    const rid = navRef.current.selectedRouterId
    setFailedPluginViews({})
    setRefreshing(true)
    try {
      await loadOverview()
      if (rid) {
        const triggers = detailRef.current?.triggers ?? []
        await Promise.allSettled(
          triggers
            .filter((t) => t.config.enabled)
            .map((t) => rpc.invoke('router.refreshTriggerProgress', t.config.id))
        )
        await loadDetail(rid)
      }
      showToast('已刷新路由与触发器进度')
    } finally {
      setRefreshing(false)
    }
  }, [loadOverview, loadDetail, rpc, showToast])

  // 进入查看器时主动接管焦点（blur 对话框 textarea 等外部输入控件，防止方向键/Esc 被吞没）
  useEffect(() => {
    if (!active) return
    const focusViewer = () => {
      const root = rootRef.current
      if (!root) return
      const activeEl = document.activeElement as HTMLElement | null
      if (activeEl && activeEl !== root && !root.contains(activeEl)) {
        activeEl.blur?.()
      }
      root.focus({ preventScroll: true })
    }
    focusViewer()
    const raf = window.requestAnimationFrame(focusViewer)
    return () => window.cancelAnimationFrame(raf)
  }, [active])

  // 初次加载与切换选中路由
  useEffect(() => {
    if (!active) return
    void loadOverview()
  }, [active, loadOverview])

  useEffect(() => {
    if (!active || !nav.selectedRouterId) return
    void loadDetail(nav.selectedRouterId)
  }, [active, nav.selectedRouterId, loadDetail])

  useEffect(() => {
    setSessionFilterOverride(null)
  }, [nav.selectedRouterId, active])

  // 90s TTL 查看器活跃租约：每 30s 续租，失焦/隐藏/离开即刻释放
  useEffect(() => {
    if (!active) {
      void rpc.invoke('router.setViewerActive', false).catch(() => undefined)
      return
    }
    let renewTimer: number | null = null

    const syncLease = () => {
      const shouldHold =
        document.visibilityState === 'visible' &&
        (typeof document.hasFocus !== 'function' || document.hasFocus())
      if (shouldHold) {
        void rpc
          .invoke('router.setViewerActive', true, navRef.current.selectedRouterId ?? undefined)
          .catch(() => undefined)
      } else {
        void rpc.invoke('router.setViewerActive', false).catch(() => undefined)
      }
    }

    syncLease()
    renewTimer = window.setInterval(syncLease, 30_000)
    window.addEventListener('focus', syncLease)
    window.addEventListener('blur', syncLease)
    document.addEventListener('visibilitychange', syncLease)

    return () => {
      if (renewTimer) window.clearInterval(renewTimer)
      window.removeEventListener('focus', syncLease)
      window.removeEventListener('blur', syncLease)
      document.removeEventListener('visibilitychange', syncLease)
      void rpc.invoke('router.setViewerActive', false).catch(() => undefined)
    }
  }, [active, nav.selectedRouterId, rpc])

  // 增量事件订阅
  useEffect(() => {
    if (!active) return
    const unsubs = [
      rpc.on<RouterProgressUpdatedEvent>('router:progress-updated', (ev) => {
        if (!ev?.triggerId || !ev.snapshot) return
        setDetail((prev) => {
          if (!prev || prev.router.id !== ev.routerId) return prev
          const idx = prev.triggers.findIndex((t) => t.config.id === ev.triggerId)
          if (idx < 0) return prev
          const nextTriggers = [...prev.triggers]
          nextTriggers[idx] = { ...nextTriggers[idx], snapshot: ev.snapshot }
          return { ...prev, triggers: nextTriggers, ts: ev.ts }
        })
        void loadOverview()
      }),
      rpc.on<RouterHooksUpdatedEvent>('router:hooks-updated', () => {
        const rid = navRef.current.selectedRouterId
        if (rid) void loadDetail(rid)
      }),
      rpc.on<RouterEvent>('router:event', () => {
        void loadOverview()
        const rid = navRef.current.selectedRouterId
        if (rid) void loadDetail(rid)
      }),
      rpc.on('router:updated', () => {
        void loadOverview()
        const rid = navRef.current.selectedRouterId
        if (rid) void loadDetail(rid)
      }),
      rpc.on<AgentStatusSummary>('agent:status', () => {
        void loadOverview()
        const rid = navRef.current.selectedRouterId
        if (rid) void loadDetail(rid)
      }),
      rpc.on('sandbox:plugins-updated', () => {
        setFailedPluginViews({})
        const rid = navRef.current.selectedRouterId
        if (rid) void loadDetail(rid)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [active, rpc, loadOverview, loadDetail])

  const routerList = overview?.routers ?? []
  const routerIds = useMemo(() => routerList.map((r) => r.id), [routerList])
  const allSessions = useMemo(() => detail?.sessions ?? [], [detail?.sessions])
  const workingSessions = useMemo(() => allSessions.filter(isWorkingViewerSession), [allSessions])
  const effectiveSessionFilter = useMemo(
    () => resolveWorkingSessionFilter(allSessions, sessionFilterOverride),
    [allSessions, sessionFilterOverride]
  )
  const visibleSessions = useMemo(
    () => filterViewerSessions(allSessions, effectiveSessionFilter).slice(0, MAX_VISIBLE_VIEWER_SESSIONS),
    [allSessions, effectiveSessionFilter]
  )
  const cursorItems = useMemo(
    () => buildViewerCursorItems(detail, { sessionFilter: effectiveSessionFilter }),
    [detail, effectiveSessionFilter]
  )

  const handleToggleSessionFilter = useCallback(() => {
    setSessionFilterOverride((prev) => {
      const current = resolveWorkingSessionFilter(detailRef.current?.sessions ?? [], prev)
      return current === 'working' ? 'all' : 'working'
    })
  }, [])

  useEffect(() => {
    if (routerList.length === 0 || !nav.selectedRouterId) {
      selectedRouterElRef.current = null
    }
  }, [routerList.length, nav.selectedRouterId])

  const fetchItemDetail = useCallback(
    async (triggerId: string, itemId: string) => {
      const key = `${triggerId}:${itemId}`
      setLazyLoadingKey(key)
      try {
        const blocks = await rpc.invoke<TriggerDetailBlock[] | null>(
          'router.fetchTriggerItemDetail',
          triggerId,
          itemId
        )
        if (Array.isArray(blocks)) {
          setLazyDetails((prev) => ({ ...prev, [key]: blocks }))
        }
      } catch {
        // 忽略
      } finally {
        setLazyLoadingKey((prev) => (prev === key ? null : prev))
      }
    },
    [rpc]
  )

  const handleToggleHook = useCallback(
    async (hookId: string) => {
      const cur = detailRef.current?.hooks.find((h) => h.id === hookId)
      if (!cur || !cur.configurable) return
      try {
        const res = await rpc.invoke<{ ok: boolean; error?: string }>(
          'router.setHookEnabled',
          hookId,
          !cur.enabled
        )
        if (!res?.ok) {
          showToast(res?.error || '切换 Hook 失败')
          return
        }
        const rid = navRef.current.selectedRouterId
        if (rid) await loadDetail(rid)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, loadDetail, showToast]
  )

  const handleToggleTrigger = useCallback(
    async (triggerId: string, enabled: boolean) => {
      try {
        await rpc.invoke('router.toggleTrigger', triggerId, enabled)
        const rid = navRef.current.selectedRouterId
        if (rid) await loadDetail(rid)
        void loadOverview()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, loadDetail, loadOverview, showToast]
  )

  const handleRunAction = useCallback(
    async (triggerId: string, itemId: string, action: TriggerProgressAction) => {
      if (action.kind === 'copy') {
        try {
          await navigator.clipboard?.writeText(action.copyText ?? '')
          showToast('已复制到剪贴板')
        } catch {
          showToast('复制失败')
        }
        return
      }
      try {
        const res = await rpc.invoke<{
          ok: boolean
          message?: string
          snapshot?: TriggerProgressSnapshot
          sessionId?: string
        }>('router.runTriggerProgressAction', triggerId, itemId, action.id)
        if (res?.snapshot) {
          setDetail((prev) => {
            if (!prev) return prev
            const idx = prev.triggers.findIndex((t) => t.config.id === triggerId)
            if (idx < 0) return prev
            const next = [...prev.triggers]
            next[idx] = { ...next[idx], snapshot: res.snapshot }
            return { ...prev, triggers: next }
          })
        }
        if (action.kind === 'dispatch-router' && res?.sessionId) {
          showToast(res.message || '已派发给路由 Agent')
          onOpenSession(res.sessionId)
          return
        }
        if (res?.message) showToast(res.message)
        else if (!res?.ok) showToast('动作执行失败')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, onOpenSession, showToast]
  )

  const handleOpenRouterSession = useCallback(
    (routerId: string) => {
      const targetId =
        (detailRef.current?.router.id === routerId ? detailRef.current.routerSession?.id : undefined) ??
        overview?.routers.find((r) => r.id === routerId)?.persistentSessionId
      if (targetId) {
        onOpenSession(targetId)
      } else {
        showToast('该路由暂无历史调度会话')
      }
    },
    [overview, onOpenSession, showToast]
  )

  // 全局查看器键盘监听（仅 active 时激活）
  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return
      const res = reduceRouterViewerNav(
        navRef.current,
        {
          key: e.key,
          shiftKey: e.shiftKey,
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
        },
        {
          pagerSide,
          routerIds,
          items: cursorItems,
        }
      )
      if (!res.handled) return
      e.preventDefault()
      setNav(res.state)
      if (res.effect.type === 'exit-to-home') {
        onReturnToChat()
      } else if (res.effect.type === 'open-router-session') {
        handleOpenRouterSession(res.effect.routerId)
      } else if (res.effect.type === 'open-session') {
        onOpenSession(res.effect.sessionId)
      } else if (res.effect.type === 'toggle-hook') {
        void handleToggleHook(res.effect.hookId)
      } else if (res.effect.type === 'fetch-item-detail') {
        const eff = res.effect
        const trg = detailRef.current?.triggers.find((t) => t.config.id === eff.triggerId)
        const item = trg?.snapshot?.items.find((it) => it.id === eff.itemId)
        if (item?.hasLazyDetail) {
          void fetchItemDetail(eff.triggerId, eff.itemId)
        }
      } else if (res.effect.type === 'refresh') {
        void handleRefreshAll()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    active,
    pagerSide,
    routerIds,
    cursorItems,
    onReturnToChat,
    onOpenSession,
    handleOpenRouterSession,
    handleToggleHook,
    fetchItemDetail,
    handleRefreshAll,
  ])

  // 键盘游标移动时自动滚动可见
  useEffect(() => {
    if (!nav.activeItemKey || nav.zone !== 'lanes') return
    itemElsRef.current.get(nav.activeItemKey)?.scrollIntoView?.({ block: 'nearest' })
  }, [nav.activeItemKey, nav.zone])

  const connectorItems = useMemo<RouterConnectorItem[]>(() => {
    const activeLane = cursorItems.find((it) => it.key === nav.activeItemKey)?.lane
    const hookErr = Boolean(detail?.hooks.some((h) => h.errorCount > 0))
    const hookTone: ConnectorTone = hookErr
      ? 'error'
      : nav.zone === 'lanes' && activeLane === 'hook'
        ? 'active'
        : detail?.hooks.some((h) => h.lastTriggeredAt && Date.now() - h.lastTriggeredAt < 3000)
          ? 'pulsing'
          : 'idle'

    const workingRunning = Boolean(detail?.sessions.some(isWorkingViewerSession))
    const workingErr = Boolean(detail?.sessions.some((s) => s.status === 'error'))
    const workingTone: ConnectorTone = workingErr
      ? 'error'
      : workingRunning
        ? 'pulsing'
        : nav.zone === 'lanes' && activeLane === 'working'
          ? 'active'
          : 'idle'

    const progErr = Boolean(
      detail?.triggers.some((t) => t.runtime.status === 'error' || t.snapshot?.overallStatus === 'failed')
    )
    const progRunning = Boolean(
      detail?.triggers.some(
        (t) =>
          t.snapshot?.overallStatus === 'running' ||
          t.snapshot?.items.some((it) => it.status === 'running' || it.status === 'queued')
      )
    )
    const progTone: ConnectorTone = progErr
      ? 'error'
      : progRunning
        ? 'pulsing'
        : nav.zone === 'lanes' && activeLane === 'progress'
          ? 'active'
          : 'idle'

    return [
      { id: 'hook', tone: hookTone },
      { id: 'working', tone: workingTone },
      { id: 'progress', tone: progTone },
    ]
  }, [detail, nav.zone, nav.activeItemKey, cursorItems])

  const toggleExpandTrigger = (trg: RouterViewerTriggerEntry) => {
    const key = `trigger:${trg.config.id}`
    const opening = !nav.expandedKeys.includes(key)
    setNav((prev) => ({
      ...prev,
      zone: 'lanes',
      activeItemKey: key,
      expandedKeys: opening
        ? [...prev.expandedKeys, key]
        : prev.expandedKeys.filter((k) => k !== key),
      drawerItem: opening
        ? { key, kind: 'trigger', triggerId: trg.config.id }
        : prev.drawerItem?.key === key
          ? null
          : prev.drawerItem,
    }))
  }

  const toggleExpandProgressItem = (trg: RouterViewerTriggerEntry, item: TriggerProgressItem) => {
    const key = `progress:${trg.config.id}:${item.id}`
    const opening = !nav.expandedKeys.includes(key)
    setNav((prev) => ({
      ...prev,
      zone: 'lanes',
      activeItemKey: key,
      expandedKeys: opening
        ? [...prev.expandedKeys, key]
        : prev.expandedKeys.filter((k) => k !== key),
      drawerItem: opening
        ? { key, kind: 'progress-item', triggerId: trg.config.id, itemId: item.id }
        : prev.drawerItem?.key === key
          ? null
          : prev.drawerItem,
    }))
    if (opening && item.hasLazyDetail) {
      void fetchItemDetail(trg.config.id, item.id)
    }
  }

  const renderProgressCustomView = (trg: RouterViewerTriggerEntry, itemId?: string) => {
    const Tier0Renderer = RouterDetailRendererRegistry.get(trg.config.providerType)
    const item = itemId ? trg.snapshot?.items.find((it) => it.id === itemId) : undefined
    const blocks = itemId
      ? [...(item?.detailBlocks ?? []), ...(lazyDetails[`${trg.config.id}:${itemId}`] ?? [])]
      : undefined
    if (Tier0Renderer && detail) {
      return (
        <div className="pt-2">
          <Tier0Renderer
            routerId={detail.router.id}
            trigger={trg}
            snapshot={trg.snapshot ?? null}
            itemId={itemId}
            detailBlocks={blocks}
            onRefresh={() => void rpc.invoke('router.refreshTriggerProgress', trg.config.id)}
            onRunAction={(itId, actionId, payload) => {
              void rpc.invoke('router.runTriggerProgressAction', trg.config.id, itId, actionId, payload)
            }}
            onDispatchPrompt={(prompt) => {
              void rpc.invoke('shell.toggleOverlay', 'agent', { initialPrompt: prompt, role: 'search' })
            }}
          />
        </div>
      )
    }
    const spec = resolveProgressCustomViewSpec(trg)
    if (spec && renderPluginDetailSlot && detail) {
      const viewKey = `${spec.pluginId}:${spec.bundleNonce}:${spec.viewId}:${trg.config.id}:${itemId ?? ''}`
      if (!failedPluginViews[viewKey]) {
        return (
          <div
            className="pt-2 rounded-lg overflow-hidden"
            style={{ height: spec.heightDip }}
          >
            {renderPluginDetailSlot({
              pluginId: spec.pluginId,
              viewId: spec.viewId,
              title: spec.title,
              defaultHeightDip: spec.heightDip,
              routerId: detail.router.id,
              triggerId: trg.config.id,
              itemId,
              snapshot: trg.snapshot ?? null,
              customProps: spec.customProps,
              onError: (msg) => {
                setFailedPluginViews((prev) => ({ ...prev, [viewKey]: msg }))
              },
            })}
          </div>
        )
      }
      return (
        <div
          className="text-[11px] pt-1.5"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          插件详情视图已降级：{failedPluginViews[viewKey]}
        </div>
      )
    }
    return null
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className="w-full h-full flex flex-col overflow-hidden select-none"
      data-pager-side={pagerSide}
      data-mirror={isMirrored ? 'true' : 'false'}
      style={{
        outline: 'none',
        background: 'var(--desk-bg-solid)',
        color: 'var(--desk-text-primary)',
        fontSize: 'var(--desk-fs-base)',
      }}
    >
      {/* 顶部标题栏 */}
      <header
        className="h-11 px-4 flex items-center justify-between gap-3 shrink-0"
        style={{ borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <div
            className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0"
            style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
          >
            <Layers size={14} />
          </div>
          <span className="font-semibold truncate" style={{ fontSize: 'var(--desk-fs-md)' }}>
            路由 Agent 查看器
          </span>
          {detail?.router && (
            <span className="desk-chip truncate">{detail.router.name}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {toast && (
            <span
              className="px-2 py-0.5 rounded-full"
              style={{
                fontSize: 'var(--desk-fs-xs)',
                background: 'var(--desk-accent-soft)',
                color: 'var(--desk-accent)',
              }}
            >
              {toast}
            </span>
          )}
          <button
            type="button"
            onClick={() => void handleRefreshAll()}
            className="desk-btn desk-btn-sm desk-pressable"
            title="刷新路由与触发器进度 (r)"
          >
            <RefreshCw size={12} className={refreshing ? 'animate-spin' : undefined} />
            <span>刷新</span>
          </button>
          <button
            type="button"
            onClick={() =>
              void rpc.invoke('shell.openAgentSettings', { tab: 'agents' }).catch(() => undefined)
            }
            className="desk-btn desk-btn-sm desk-pressable"
            title="打开智体与路由设置"
          >
            <Settings size={12} />
            <span>设置</span>
          </button>
        </div>
      </header>

      {/* 主体：三轨联动区 + 动态 SVG 连线通道 + 右侧/左侧路由队列 */}
      <div
        ref={containerRef}
        className={`relative flex-1 min-h-0 flex ${isMirrored ? 'flex-row-reverse' : 'flex-row'} gap-12 px-5 py-4 overflow-hidden`}
      >
        <RouterConnectors
          containerRef={containerRef}
          lanesScrollRef={lanesScrollRef}
          routersScrollRef={routersScrollRef}
          laneRefs={laneRefs}
          selectedRouterElRef={selectedRouterElRef}
          pagerSide={pagerSide}
          selectedRouterId={nav.selectedRouterId}
          items={connectorItems}
          reducedMotion={reducedMotion}
        />

        {/* 三轨区（Hook / Working Agent / Progress） */}
        <div
          ref={lanesScrollRef}
          className="relative flex-1 min-w-0 overflow-y-auto flex flex-col gap-3 pr-1"
          style={{ zIndex: 2 }}
        >
          {/* 轨道 ①：Hook */}
          <section
            ref={(el) => {
              laneRefs.current.hook = el
            }}
            className="rounded-xl p-3.5 flex flex-col gap-2"
            style={{
              background: 'var(--desk-bg-card-solid)',
              border: `1px solid ${nav.zone === 'lanes' && cursorItems.find((it) => it.key === nav.activeItemKey)?.lane === 'hook' ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
              boxShadow: 'var(--desk-shadow)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                <Shield size={14} style={{ color: 'var(--desk-accent)' }} />
                <span>① Hook（管线钩子与安全策略）</span>
              </div>
              <span className="desk-chip tabular-nums">{detail?.hooks.length ?? 0} 个埋点</span>
            </div>

            {detail?.builtinPipeline && (
              <div
                className="flex flex-wrap gap-1.5"
                style={{ fontSize: 'var(--desk-fs-xs)' }}
              >
                <span className="desk-chip">限流 {detail.builtinPipeline.maxTriggersPerMinute}/分</span>
                <span className="desk-chip">并发 {detail.builtinPipeline.maxConcurrentRuns}</span>
                <span className="desk-chip">队列 {detail.builtinPipeline.queuePolicy}</span>
                <span className="desk-chip">委托 ≤{detail.builtinPipeline.maxDelegationDepth}</span>
                <span className="desk-chip">审批 {detail.builtinPipeline.approvalPolicy}</span>
                {typeof detail.builtinPipeline.enabledSkillCount === 'number' && (
                  <span className="desk-chip tabular-nums">
                    技能 {detail.builtinPipeline.enabledSkillCount}
                  </span>
                )}
                <span className="desk-chip" style={toneBadgeStyle('success')}>
                  污点降权已启用
                </span>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              {(detail?.hooks.length ?? 0) === 0 ? (
                <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                  暂无注册的动态 Hook（内置安全护栏持续生效中）
                </div>
              ) : (
                detail!.hooks.map((hook) => {
                  const key = `hook:${hook.id}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  return (
                    <div
                      key={hook.id}
                      ref={(el) => {
                        if (el) itemElsRef.current.set(key, el)
                        else itemElsRef.current.delete(key)
                      }}
                      onClick={() => {
                        setNav((prev) => ({ ...prev, zone: 'lanes', activeItemKey: key }))
                      }}
                      className="rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 cursor-pointer"
                      style={{
                        background: 'var(--desk-bg-solid)',
                        border: `1px solid ${isFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                        opacity: hook.enabled ? 1 : 0.6,
                      }}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-medium truncate" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                            {hook.label}
                          </span>
                          <span className="desk-chip">{HOOK_POINT_LABELS[hook.point] ?? hook.point}</span>
                          {hook.commandNames && hook.commandNames.length > 0 && (
                            <span className="desk-chip font-mono">
                              {hook.commandNames.map((n) => `/${n.replace(/^\/+/, '')}`).join(', ')}
                            </span>
                          )}
                          {!hook.configurable && (
                            <span className="desk-chip" style={toneBadgeStyle('warning')}>不可禁用</span>
                          )}
                        </div>
                        <div
                          className="flex items-center gap-2 mt-0.5 tabular-nums"
                          style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                        >
                          <span>命中 {hook.hitCount}</span>
                          <span>丢弃 {hook.dropCount}</span>
                          <span>拦截 {hook.blockCount}</span>
                          {hook.errorCount > 0 && (
                            <span style={{ color: 'var(--desk-danger)' }}>错误 {hook.errorCount}</span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={!hook.configurable}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleToggleHook(hook.id)
                        }}
                        className="desk-btn desk-btn-sm shrink-0 disabled:opacity-40"
                      >
                        {hook.enabled ? '停用' : '启用'}
                      </button>
                    </div>
                  )
                })
              )}
            </div>
          </section>

          {/* 轨道 ②：Working Agent */}
          <section
            ref={(el) => {
              laneRefs.current.working = el
            }}
            className="rounded-xl p-3.5 flex flex-col gap-2"
            style={{
              background: 'var(--desk-bg-card-solid)',
              border: `1px solid ${nav.zone === 'lanes' && cursorItems.find((it) => it.key === nav.activeItemKey)?.lane === 'working' ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
              boxShadow: 'var(--desk-shadow)',
            }}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <div className="flex items-center gap-2 font-semibold" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                  <Bot size={14} style={{ color: 'var(--desk-accent)' }} />
                  <span>② Working Agent（受管工作区与活跃会话）</span>
                </div>
                <button
                  type="button"
                  data-session-filter={effectiveSessionFilter}
                  aria-pressed={effectiveSessionFilter === 'working'}
                  onClick={handleToggleSessionFilter}
                  className="desk-btn desk-btn-sm desk-pressable shrink-0"
                  style={
                    effectiveSessionFilter === 'working'
                      ? {
                          background: 'var(--desk-accent-soft)',
                          color: 'var(--desk-accent)',
                          borderColor: 'color-mix(in srgb, var(--desk-accent) 35%, transparent)',
                        }
                      : undefined
                  }
                  title={
                    effectiveSessionFilter === 'working'
                      ? `当前仅显示正在工作的 Agent（${workingSessions.length}），点击切换显示全部（${allSessions.length}）`
                      : `当前显示所有 Agent（${allSessions.length}），点击切换仅显示正在工作的（${workingSessions.length}）`
                  }
                >
                  <Filter size={11} />
                  <span className="tabular-nums">
                    {effectiveSessionFilter === 'working'
                      ? `仅工作中 (${workingSessions.length})`
                      : `全部 (${allSessions.length})`}
                  </span>
                </button>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {(detail?.unreadMailboxCount ?? 0) > 0 && (
                  <span className="desk-chip" style={toneBadgeStyle('accent')}>
                    未读回执 {detail!.unreadMailboxCount}
                  </span>
                )}
                <span className="desk-chip tabular-nums">
                  {detail?.workspaces.length ?? 0} 工作区 · {detail?.sessions.length ?? 0} 会话
                </span>
              </div>
            </div>

            {detail && detail.workspaces.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {detail.workspaces.map((ws) => {
                  const key = `workspace:${ws.id}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  return (
                    <div
                      key={ws.id}
                      ref={(el) => {
                        if (el) itemElsRef.current.set(key, el)
                        else itemElsRef.current.delete(key)
                      }}
                      onClick={() => setNav((prev) => ({ ...prev, zone: 'lanes', activeItemKey: key }))}
                      className="rounded-lg px-2.5 py-1.5 flex items-center gap-1.5 cursor-pointer"
                      style={{
                        background: 'var(--desk-bg-solid)',
                        border: `1px solid ${isFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                        fontSize: 'var(--desk-fs-xs)',
                      }}
                    >
                      <FolderGit2 size={12} style={{ color: 'var(--desk-accent)' }} />
                      <span className="font-medium">{ws.name}</span>
                      <span style={{ color: 'var(--desk-text-secondary)' }}>
                        ({ws.activeSessionCount}/{ws.sessionCount})
                      </span>
                    </div>
                  )
                })}
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              {visibleSessions.length === 0 ? (
                <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                  {effectiveSessionFilter === 'working'
                    ? '当前暂无正在工作的 Agent'
                    : '作用域内暂无活跃或历史普通会话'}
                </div>
              ) : (
                visibleSessions.map((ses) => {
                  const key = `session:${ses.id}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  return (
                    <div
                      key={ses.id}
                      ref={(el) => {
                        if (el) itemElsRef.current.set(key, el)
                        else itemElsRef.current.delete(key)
                      }}
                      onClick={() => onOpenSession(ses.id)}
                      className="rounded-lg px-2.5 py-2 flex items-center justify-between gap-2 cursor-pointer"
                      style={{
                        background: 'var(--desk-bg-solid)',
                        border: `1px solid ${isFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      }}
                    >
                      <div className="flex items-center gap-2 min-w-0 flex-1">
                        <StatusDot status={ses.status} />
                        <div className="min-w-0 flex-1">
                          <div className="font-medium truncate" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                            {ses.title || ses.id}
                          </div>
                          <div
                            className="flex items-center gap-2 truncate"
                            style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                          >
                            <span>{SESSION_STATUS_LABELS[ses.status] ?? ses.status}</span>
                            {ses.runtimeId && <span>{ses.runtimeId}</span>}
                            {ses.model && <span className="truncate">{ses.model}</span>}
                            {ses.currentStepSummary && <span>{ses.currentStepSummary}</span>}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {ses.activeRunId && (ses.status === 'running' || ses.status === 'waiting-approval') && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              void rpc
                                .invoke('agent.cancelRun', ses.activeRunId)
                                .then(() => {
                                  const rid = navRef.current.selectedRouterId
                                  if (rid) void loadDetail(rid)
                                  void loadOverview()
                                })
                                .catch(() => undefined)
                            }}
                            className="desk-btn desk-btn-sm desk-btn-danger shrink-0"
                            title="取消当前运行"
                          >
                            取消
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenSession(ses.id)
                          }}
                          className="desk-btn desk-btn-sm shrink-0"
                        >
                          打开
                        </button>
                      </div>
                    </div>
                  )
                })
              )}
            </div>

            {detail && detail.dispatches.length > 0 && (
              <div className="pt-1 flex flex-col gap-1">
                <div
                  className="font-medium"
                  style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                >
                  近期派发记录
                </div>
                {detail.dispatches.slice(0, MAX_VISIBLE_VIEWER_DISPATCHES).map((disp) => {
                  const key = `dispatch:${disp.dispatchId}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  return (
                    <div
                      key={disp.dispatchId}
                      ref={(el) => {
                        if (el) itemElsRef.current.set(key, el)
                        else itemElsRef.current.delete(key)
                      }}
                      onClick={() => setNav((prev) => ({ ...prev, zone: 'lanes', activeItemKey: key }))}
                      className="rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer"
                      style={{
                        background: 'var(--desk-bg-solid)',
                        border: `1px solid ${isFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                        fontSize: 'var(--desk-fs-xs)',
                      }}
                    >
                      <span className="truncate">
                        [{disp.mode}] → {disp.targetId}
                      </span>
                      <span className="desk-chip shrink-0">{disp.status}</span>
                    </div>
                  )
                })}
              </div>
            )}
          </section>

          {/* 轨道 ③：Progress */}
          <section
            ref={(el) => {
              laneRefs.current.progress = el
            }}
            className="rounded-xl p-3.5 flex flex-col gap-2"
            style={{
              background: 'var(--desk-bg-card-solid)',
              border: `1px solid ${nav.zone === 'lanes' && cursorItems.find((it) => it.key === nav.activeItemKey)?.lane === 'progress' ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
              boxShadow: 'var(--desk-shadow)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                <Activity size={14} style={{ color: 'var(--desk-accent)' }} />
                <span>③ Progress（订阅触发器 & 外部工作进度）</span>
              </div>
              <span className="desk-chip tabular-nums">{detail?.triggers.length ?? 0} 个触发器</span>
            </div>

            {(detail?.triggers.length ?? 0) === 0 ? (
              <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                当前路由暂未订阅触发器（可在「设置 → 智能体」中添加 Git / GitHub / 插件触发器）
              </div>
            ) : (
              detail!.triggers.map((trg) => {
                const tKey = `trigger:${trg.config.id}`
                const tFocused = nav.zone === 'lanes' && nav.activeItemKey === tKey
                const triggerExpanded = nav.expandedKeys.includes(tKey)
                const snap = trg.snapshot
                const hasExpandedProgressItem = Boolean(
                  snap?.items.some((it) => nav.expandedKeys.includes(`progress:${trg.config.id}:${it.id}`))
                )
                return (
                  <div
                    key={trg.config.id}
                    ref={(el) => {
                      if (el) itemElsRef.current.set(tKey, el)
                      else itemElsRef.current.delete(tKey)
                    }}
                    className="rounded-lg p-3 flex flex-col gap-2"
                    style={{
                      background: 'var(--desk-bg-solid)',
                      border: `1px solid ${tFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                    }}
                  >
                    <div
                      className="flex items-center justify-between gap-2 cursor-pointer"
                      onClick={() => toggleExpandTrigger(trg)}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {triggerExpanded ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
                        <StatusDot status={snap?.overallStatus ?? trg.runtime.status} />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-semibold truncate" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                              {trg.config.name}
                            </span>
                            <span className="desk-chip">{trg.providerLabel}</span>
                          </div>
                          <div
                            className="truncate"
                            style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                          >
                            {snap?.headline || (trg.runtime.lastError ? `错误：${trg.runtime.lastError}` : `命中 ${trg.runtime.hitCount} 次`)}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            void rpc.invoke('router.refreshTriggerProgress', trg.config.id)
                          }}
                          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost"
                          title="立即刷新该触发器进度"
                        >
                          <RefreshCw size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleToggleTrigger(trg.config.id, !trg.config.enabled)
                          }}
                          className="desk-btn desk-btn-sm"
                          title={trg.config.enabled ? '暂停触发器' : '启用触发器'}
                        >
                          {trg.config.enabled ? <Square size={10} /> : <Play size={10} />}
                          <span>{trg.config.enabled ? '暂停' : '启用'}</span>
                        </button>
                      </div>
                    </div>

                    {triggerExpanded && (
                      <div
                        className="rounded-lg px-2.5 py-2 flex flex-col gap-1"
                        style={{
                          background: 'var(--desk-bg-card-solid)',
                          border: '1px solid var(--desk-border)',
                          fontSize: 'var(--desk-fs-xs)',
                          color: 'var(--desk-text-secondary)',
                        }}
                      >
                        <div className="flex flex-wrap gap-x-3 gap-y-0.5">
                          <span>Provider：{trg.config.providerType}</span>
                          <span>事件：{trg.config.events.join(', ')}</span>
                          <span className="tabular-nums">累计命中：{trg.runtime.hitCount}</span>
                          {trg.runtime.lastTriggeredAt && (
                            <span>
                              最近触发：{new Date(trg.runtime.lastTriggeredAt).toLocaleString()}
                            </span>
                          )}
                        </div>
                        {trg.runtime.lastError && (
                          <div style={{ color: 'var(--desk-danger)' }}>
                            最近错误：{trg.runtime.lastError}
                          </div>
                        )}
                      </div>
                    )}

                    {snap?.badges && snap.badges.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {snap.badges.map((b, bIdx) => (
                          <span
                            key={bIdx}
                            className="desk-chip inline-flex items-center gap-1"
                            style={toneBadgeStyle(b.tone)}
                          >
                            {b.label === '分支' && <GitBranch size={10} />}
                            <span>{b.label}</span>
                            <span className="font-semibold">{b.value}</span>
                          </span>
                        ))}
                      </div>
                    )}

                    {/* 触发器级别 L2 自定义详情槽位（未展开具体进度项时挂载，避免重复 iframe） */}
                    {!hasExpandedProgressItem && renderProgressCustomView(trg)}

                    {/* L1 进度条目列表 */}
                    {snap && snap.items.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        {snap.items.map((item) => {
                          const pKey = `progress:${trg.config.id}:${item.id}`
                          const pFocused = nav.zone === 'lanes' && nav.activeItemKey === pKey
                          const expanded = nav.expandedKeys.includes(pKey)
                          const lazyKey = `${trg.config.id}:${item.id}`
                          const mergedBlocks = [
                            ...(item.detailBlocks ?? []),
                            ...(lazyDetails[lazyKey] ?? []),
                          ]
                          return (
                            <div
                              key={item.id}
                              ref={(el) => {
                                if (el) itemElsRef.current.set(pKey, el)
                                else itemElsRef.current.delete(pKey)
                              }}
                              className="rounded-lg p-2.5 flex flex-col gap-1.5"
                              style={{
                                background: 'var(--desk-bg-card-solid)',
                                border: `1px solid ${pFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                              }}
                            >
                              <div
                                className="flex items-center justify-between gap-2 cursor-pointer"
                                onClick={() => toggleExpandProgressItem(trg, item)}
                              >
                                <div className="flex items-center gap-2 min-w-0 flex-1">
                                  {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                                  <StatusDot status={item.status} />
                                  <div className="min-w-0 flex-1">
                                    <div className="font-medium truncate" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                                      {item.title}
                                    </div>
                                    {item.subtitle && (
                                      <div
                                        className="truncate"
                                        style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                                      >
                                        {item.subtitle}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                <div className="flex items-center gap-1.5 shrink-0">
                                  {item.metrics?.map((m, mIdx) => (
                                    <span key={mIdx} className="desk-chip tabular-nums" style={toneBadgeStyle(m.tone)}>
                                      {m.label} {m.value}
                                    </span>
                                  ))}
                                </div>
                              </div>

                              {(typeof item.percent === 'number' || item.status === 'running') && (
                                <div
                                  className="h-1.5 rounded-full overflow-hidden"
                                  style={{ background: 'var(--desk-bg-control)' }}
                                >
                                  <div
                                    className="h-full rounded-full transition-all"
                                    style={{
                                      width: `${typeof item.percent === 'number' ? item.percent : 65}%`,
                                      background: PROGRESS_STATUS_BAR_COLOR[item.status],
                                    }}
                                  />
                                </div>
                              )}

                              {expanded && (
                                <div className="pt-1 flex flex-col gap-2">
                                  {item.actions && item.actions.length > 0 && (
                                    <div className="flex flex-wrap gap-1.5">
                                      {item.actions.map((act) => (
                                        <button
                                          key={act.id}
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation()
                                            void handleRunAction(trg.config.id, item.id, act)
                                          }}
                                          className={`desk-btn desk-btn-sm ${act.kind === 'dispatch-router' ? 'desk-btn-primary' : ''}`}
                                        >
                                          {act.kind === 'open-url' && <ExternalLink size={11} />}
                                          {act.kind === 'copy' && <Copy size={11} />}
                                          {act.kind === 'dispatch-router' && <Sparkles size={11} />}
                                          <span>{act.label}</span>
                                        </button>
                                      ))}
                                    </div>
                                  )}
                                  {lazyLoadingKey === lazyKey ? (
                                    <div
                                      className="flex items-center gap-1.5"
                                      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                                    >
                                      <Loader2 size={12} className="animate-spin" />
                                      <span>正在加载详细进度…</span>
                                    </div>
                                  ) : (
                                    <>
                                      <ProgressDetailBlocks blocks={mergedBlocks} />
                                      {renderProgressCustomView(trg, item.id)}
                                    </>
                                  )}
                                </div>
                              )}
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )
              })
            )}
          </section>

          {loading && !detail && (
            <div
              className="flex items-center gap-2 p-4 justify-center"
              style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-secondary)' }}
            >
              <Loader2 size={14} className="animate-spin" />
              <span>正在加载路由状态…</span>
            </div>
          )}
        </div>

        {/* 右侧（镜像时位于左侧）路由 Agent 队列 */}
        <aside
          className="relative w-[248px] shrink-0 flex flex-col gap-2 min-h-0"
          style={{ zIndex: 2 }}
        >
          <div
            ref={routersScrollRef}
            className="flex-1 min-h-0 overflow-y-auto flex flex-col gap-2 pr-0.5"
          >
            {routerList.map((r) => {
              const selected = r.id === nav.selectedRouterId
              return (
                <div
                  key={r.id}
                  ref={(el) => {
                    if (selected) selectedRouterElRef.current = el
                  }}
                  onClick={() => {
                    setNav((prev) => ({
                      ...prev,
                      zone: 'routers',
                      selectedRouterId: r.id,
                      activeItemKey: null,
                      drawerItem: null,
                    }))
                  }}
                  className="rounded-xl p-3 cursor-pointer flex flex-col gap-1.5 transition-shadow"
                  style={{
                    background: 'var(--desk-bg-card-solid)',
                    border: `${selected ? '2px' : '1px'} solid ${selected ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                    boxShadow: selected ? 'var(--desk-shadow-lifted, var(--desk-shadow))' : 'var(--desk-shadow)',
                    opacity: r.enabled ? 1 : 0.65,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <StatusDot
                        status={
                          r.hasError
                            ? 'error'
                            : r.waitingApprovalCount > 0
                              ? 'waiting-approval'
                              : r.activeSessionCount > 0 || r.runningProgressCount > 0
                                ? 'running'
                                : r.enabled
                                  ? 'success'
                                  : 'paused'
                        }
                      />
                      <span className="font-semibold truncate" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                        {r.name}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleOpenRouterSession(r.id)
                      }}
                      className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                      title="打开路由会话 (o)"
                      aria-label={`打开 ${r.name} 会话`}
                    >
                      <MessageSquare size={12} />
                    </button>
                  </div>
                  <div
                    className="flex flex-wrap items-center gap-1.5 tabular-nums"
                    style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                  >
                    <span>{r.workspaceCount} 工作区</span>
                    <span>·</span>
                    <span>{r.activeSessionCount} 运行</span>
                    {r.runningProgressCount > 0 && (
                      <span className="desk-chip" style={toneBadgeStyle('accent')}>
                        CI {r.runningProgressCount}
                      </span>
                    )}
                    {r.waitingApprovalCount > 0 && (
                      <span className="desk-chip" style={toneBadgeStyle('warning')}>
                        审批 {r.waitingApprovalCount}
                      </span>
                    )}
                    {r.errorTriggerCount > 0 && (
                      <span className="desk-chip" style={toneBadgeStyle('danger')}>
                        异常 {r.errorTriggerCount}
                      </span>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          <div className="flex items-center gap-1.5 shrink-0 pt-1">
            <button
              type="button"
              onClick={() =>
                void rpc.invoke('shell.openAgentSettings', { tab: 'agents' }).catch(() => undefined)
              }
              className="desk-btn desk-btn-sm desk-btn-primary flex-1 justify-center"
            >
              <Plus size={12} />
              <span>新建路由</span>
            </button>
            <button
              type="button"
              onClick={() =>
                void rpc.invoke('shell.openAgentSettings', { tab: 'agents' }).catch(() => undefined)
              }
              className="desk-btn desk-btn-sm"
            >
              <Settings size={12} />
              <span>设置</span>
            </button>
          </div>
        </aside>
      </div>

      {/* 底部常驻键盘提示栏 */}
      <footer
        className="h-8 px-4 flex items-center justify-between shrink-0 truncate"
        style={{
          borderTop: '1px solid var(--desk-separator)',
          fontSize: 'var(--desk-fs-xs)',
          color: 'var(--desk-text-secondary)',
        }}
      >
        <span className="truncate">
          ↑↓ 切换 · {intoLanesLabel} 进入详情 · 1/2/3 跳区 · Enter 展开/跳转 · o 路由会话 · r 刷新 · Esc 返回 · {returnKeyLabel} 对话
        </span>
        <span className="shrink-0">
          {nav.zone === 'routers' ? '焦点：路由队列' : '焦点：三轨详情'}
        </span>
      </footer>
    </div>
  )
}
