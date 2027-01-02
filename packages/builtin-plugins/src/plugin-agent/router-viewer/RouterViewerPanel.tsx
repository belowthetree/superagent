import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertCircle,
  Archive,
  ArchiveRestore,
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
  type AgentSessionDetail,
  type AgentStatusSummary,
  type DeckPagerSide,
  type ProgressStatus,
  type RouterAgentConfig,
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
import { buildRouterTree, formatRouterBriefLine, getSubrouterAlertTone } from '../router-tree'
import {
  RouterDetailRendererRegistry,
  resolveProgressCustomViewSpec,
  type PluginDetailSlotRequest,
} from './detail-renderer-registry'
import {
  MAX_VISIBLE_VIEWER_DISPATCHES,
  MAX_VISIBLE_VIEWER_SESSIONS,
  buildViewerCursorItems,
  buildVisibleRouterNodes,
  collapseRouterNodeInNav,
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
import { useI18n } from '../../i18n'

export interface RouterViewerPanelProps {
  rpc: AgentPanelRpcLike
  pagerSide: DeckPagerSide
  active: boolean
  reducedMotion?: boolean
  onReturnToChat: () => void
  onOpenSession: (sessionId: string) => void
  renderPluginDetailSlot?: (req: PluginDetailSlotRequest) => React.ReactNode
  preferredRouterId?: string | null
  initialOverview?: RouterViewerOverview | null
  initialDetail?: RouterViewerDetail | null
}

function StatusDot({ status }: { status?: ProgressStatus | 'active' | 'paused' | 'stopped' | 'error' | 'idle' | 'waiting-approval' | 'queued' }) {
  if (status === 'running' || status === 'queued') {
    return <Loader2 size={12} className="animate-spin shrink-0" style={{ color: 'var(--desk-info)' }} />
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

function toneBadgeStyle(tone?: 'neutral' | 'accent' | 'info' | 'success' | 'warning' | 'danger'): React.CSSProperties {
  if (tone === 'accent') return { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
  if (tone === 'info') return { background: 'var(--desk-info-soft)', color: 'var(--desk-info)' }
  if (tone === 'success') return { background: 'var(--desk-success-soft)', color: 'var(--desk-success)' }
  if (tone === 'warning') return { background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }
  if (tone === 'danger') return { background: 'var(--desk-danger-soft)', color: 'var(--desk-danger)' }
  return { background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }
}

const HOOK_POINT_LABELS: Record<RouterHookPoint, { zh: string; en: string }> = {
  'router:before-trigger': { zh: '触发前', en: 'Before Trigger' },
  'router:before-route': { zh: '路由前', en: 'Before Route' },
  'router:before-dispatch': { zh: '派发前', en: 'Before Dispatch' },
  'router:after-dispatch': { zh: '派发后', en: 'After Dispatch' },
  'router:after-run': { zh: '完成后', en: 'After Run' },
  'router:on-error': { zh: '异常时', en: 'On Error' },
  'router:before-command': { zh: '指令前', en: 'Before Command' },
  'router:after-command': { zh: '指令后', en: 'After Command' },
}

const SESSION_STATUS_LABELS: Record<string, { zh: string; en: string }> = {
  idle: { zh: '空闲', en: 'Idle' },
  running: { zh: '运行中', en: 'Running' },
  'waiting-approval': { zh: '待审批', en: 'Awaiting Approval' },
  queued: { zh: '排队', en: 'Queued' },
  error: { zh: '异常', en: 'Error' },
}

const PROGRESS_STATUS_BAR_COLOR: Record<ProgressStatus, string> = {
  idle: 'var(--desk-border)',
  queued: 'var(--desk-warning)',
  running: 'var(--desk-info)',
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
  preferredRouterId = null,
  initialOverview = null,
  initialDetail = null,
}) => {
  const { l, t, formatDateTime } = useI18n()
  const lang: 'zh' | 'en' = l('zh', 'en') === 'en' ? 'en' : 'zh'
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
    expandedRouterIds: [],
    expandedArchivedParentIds: [],
    focusedArchivedGroupParentId: null,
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

  const overviewInFlightRef = useRef<Promise<void> | null>(null)
  const detailInFlightRef = useRef<{ routerId: string; promise: Promise<void> } | null>(null)

  const loadOverview = useCallback(async () => {
    if (overviewInFlightRef.current) return overviewInFlightRef.current
    const task = (async () => {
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
    })().finally(() => {
      if (overviewInFlightRef.current === task) {
        overviewInFlightRef.current = null
      }
    })
    overviewInFlightRef.current = task
    return task
  }, [rpc])

  const loadDetail = useCallback(
    async (routerId: string) => {
      if (detailInFlightRef.current?.routerId === routerId) {
        return detailInFlightRef.current.promise
      }
      setLoading((prev) => (detailRef.current?.router.id === routerId ? prev : true))
      const task = (async () => {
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
      })().finally(() => {
        if (detailInFlightRef.current?.promise === task) {
          detailInFlightRef.current = null
        }
      })
      detailInFlightRef.current = { routerId, promise: task }
      return task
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
        if (!detailRef.current?.router.archived) {
          const triggers = detailRef.current?.triggers ?? []
          await Promise.allSettled(
            triggers
              .filter((t) => t.config.enabled)
              .map((t) => rpc.invoke('router.refreshTriggerProgress', t.config.id))
          )
        }
        await loadDetail(rid)
      }
      showToast(l('已刷新路由与触发器进度', 'Refreshed router and trigger progress'))
    } finally {
      setRefreshing(false)
    }
  }, [loadOverview, loadDetail, rpc, showToast, l])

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

  // 增量事件订阅（120ms 尾部合并防抖，消除高频广播引发的并发 RPC 风暴）
  useEffect(() => {
    if (!active) return
    let debounceTimer: number | null = null
    let pendingOverview = false
    let pendingDetail = false

    const scheduleRefresh = (opts: { overview?: boolean; detail?: boolean }) => {
      if (opts.overview) pendingOverview = true
      if (opts.detail) pendingDetail = true
      if (debounceTimer !== null) return
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null
        const needOv = pendingOverview
        const needDet = pendingDetail
        pendingOverview = false
        pendingDetail = false
        if (needOv) void loadOverview()
        if (needDet) {
          const rid = navRef.current.selectedRouterId
          if (rid) void loadDetail(rid)
        }
      }, 120)
    }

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
        scheduleRefresh({ overview: true })
      }),
      rpc.on<RouterHooksUpdatedEvent>('router:hooks-updated', () => {
        scheduleRefresh({ detail: true })
      }),
      rpc.on<RouterEvent>('router:event', () => {
        scheduleRefresh({ overview: true, detail: true })
      }),
      rpc.on('router:updated', () => {
        scheduleRefresh({ overview: true, detail: true })
      }),
      rpc.on<AgentStatusSummary>('agent:status', () => {
        scheduleRefresh({ overview: true, detail: true })
      }),
      rpc.on('sandbox:plugins-updated', () => {
        setFailedPluginViews({})
        scheduleRefresh({ detail: true })
      }),
    ]
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      for (const u of unsubs) u()
    }
  }, [active, rpc, loadOverview, loadDetail])

  const routerList = overview?.routers ?? []
  const routerTree = useMemo(() => buildRouterTree(routerList), [routerList])
  const routerParentById = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of routerList) {
      if (r.parentRouterId) map.set(r.id, r.parentRouterId)
    }
    return map
  }, [routerList])
  const expandedRouterIds = nav.expandedRouterIds ?? []
  const expandedArchivedParentIds = nav.expandedArchivedParentIds ?? []
  const visibleRouterNodes = useMemo(
    () => buildVisibleRouterNodes(routerTree, expandedRouterIds, expandedArchivedParentIds),
    [routerTree, expandedRouterIds, expandedArchivedParentIds]
  )
  const layoutVersion = useMemo(
    () =>
      `${routerList.length}|${expandedRouterIds.join(',')}|${expandedArchivedParentIds.join(',')}|${nav.focusedArchivedGroupParentId ?? ''}`,
    [routerList.length, expandedRouterIds, expandedArchivedParentIds, nav.focusedArchivedGroupParentId]
  )
  const routerIds = useMemo(() => routerList.map((r) => r.id), [routerList])
  const routerNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const r of routerList) map.set(r.id, r.name)
    return map
  }, [routerList])

  useEffect(() => {
    if (!preferredRouterId) return
    const parentId = routerParentById.get(preferredRouterId)
    setNav((prev) => {
      const nextExp =
        parentId && !(prev.expandedRouterIds ?? []).includes(parentId)
          ? [...(prev.expandedRouterIds ?? []), parentId]
          : prev.expandedRouterIds
      const isArch = routerList.find((r) => r.id === preferredRouterId)?.archived
      const nextArch =
        parentId && isArch && !(prev.expandedArchivedParentIds ?? []).includes(parentId)
          ? [...(prev.expandedArchivedParentIds ?? []), parentId]
          : prev.expandedArchivedParentIds
      if (
        prev.selectedRouterId === preferredRouterId &&
        nextExp === prev.expandedRouterIds &&
        nextArch === prev.expandedArchivedParentIds
      ) {
        return prev
      }
      return {
        ...prev,
        selectedRouterId: preferredRouterId,
        focusedArchivedGroupParentId: null,
        activeItemKey: null,
        expandedRouterIds: nextExp,
        expandedArchivedParentIds: nextArch,
      }
    })
  }, [preferredRouterId, routerParentById, routerList])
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
    () =>
      buildViewerCursorItems(detail, {
        sessionFilter: effectiveSessionFilter,
        expandedKeys: nav.expandedKeys,
      }),
    [detail, effectiveSessionFilter, nav.expandedKeys]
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
      if (detailRef.current?.router.archived) return
      const cur = detailRef.current?.hooks.find((h) => h.id === hookId)
      if (!cur || !cur.configurable) return
      try {
        const res = await rpc.invoke<{ ok: boolean; error?: string }>(
          'router.setHookEnabled',
          hookId,
          !cur.enabled
        )
        if (!res?.ok) {
          showToast(res?.error || l('切换 Hook 失败', 'Failed to toggle hook'))
          return
        }
        const rid = navRef.current.selectedRouterId
        if (rid) await loadDetail(rid)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, loadDetail, showToast, l]
  )

  const handleToggleTrigger = useCallback(
    async (triggerId: string, enabled: boolean) => {
      if (detailRef.current?.router.archived) return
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
      if (action.kind === 'dispatch-router' && detailRef.current?.router.archived) return
      if (action.kind === 'copy') {
        try {
          await navigator.clipboard?.writeText(action.copyText ?? '')
          showToast(l('已复制到剪贴板', 'Copied to clipboard'))
        } catch {
          showToast(l('复制失败', 'Failed to copy'))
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
          showToast(res.message || l('已派发给路由 Agent', 'Dispatched to Router Agent'))
          onOpenSession(res.sessionId)
          return
        }
        if (res?.message) showToast(res.message)
        else if (!res?.ok) showToast(l('动作执行失败', 'Action failed'))
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, onOpenSession, showToast, l]
  )

  const openingRouterSessionRef = useRef(false)
  const handleOpenRouterSession = useCallback(
    async (routerId: string) => {
      if (openingRouterSessionRef.current) return
      openingRouterSessionRef.current = true
      try {
        const ses = await rpc
          .invoke<AgentSessionDetail | null>('router.ensureSession', routerId)
          .catch(() => null)
        if (ses?.id) {
          onOpenSession(ses.id)
          return
        }
        const meta = routerList.find((r) => r.id === routerId)
        if (meta?.archived) {
          showToast(l('该路由暂无历史调度会话', 'No previous router session yet'))
        } else {
          showToast(
            l('无法打开路由会话（路由可能已停用）', 'Cannot open router session (router may be disabled)')
          )
        }
      } finally {
        openingRouterSessionRef.current = false
      }
    },
    [rpc, routerList, onOpenSession, showToast, l]
  )

  const handleRestoreSubrouter = useCallback(
    async (routerId: string) => {
      try {
        const res = await rpc.invoke<{
          ok: boolean
          router?: RouterAgentConfig
          errorCode?: string
          error?: string
        }>('router.restoreSubrouter', routerId, { clampToParent: true })
        if (!res?.ok) {
          if (res?.errorCode === 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE') {
            showToast(
              l(
                '父路由作用域已收紧，请前往设置页调整子路由作用域后恢复',
                'Parent scope tightened; adjust subrouter scope in Settings to restore'
              )
            )
          } else {
            showToast(res?.error || l('恢复子路由失败', 'Failed to restore subrouter'))
          }
          return
        }
        showToast(
          l('已恢复子路由「{name}」', 'Restored subrouter "{name}"', {
            name: res.router?.name ?? routerId,
          })
        )
        await loadOverview()
        const rid = navRef.current.selectedRouterId
        if (rid) await loadDetail(rid)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err))
      }
    },
    [rpc, loadOverview, loadDetail, showToast, l]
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
          visibleRouterNodes,
          routerParentById,
        }
      )
      if (!res.handled) return
      e.preventDefault()
      setNav(res.state)
      if (res.effect.type === 'exit-to-home') {
        onReturnToChat()
      } else if (res.effect.type === 'open-router-session') {
        void handleOpenRouterSession(res.effect.routerId)
      } else if (res.effect.type === 'open-session') {
        onOpenSession(res.effect.sessionId)
      } else if (res.effect.type === 'select-router') {
        const targetId = res.effect.routerId
        const parentId = routerParentById.get(targetId)
        setNav((prev) => ({
          ...prev,
          zone: 'routers',
          selectedRouterId: targetId,
          focusedArchivedGroupParentId: null,
          activeItemKey: null,
          drawerItem: null,
          expandedRouterIds:
            parentId && !(prev.expandedRouterIds ?? []).includes(parentId)
              ? [...(prev.expandedRouterIds ?? []), parentId]
              : prev.expandedRouterIds,
        }))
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
    visibleRouterNodes,
    routerParentById,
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
          {l('插件详情视图已降级：{error}', 'Plugin detail view degraded: {error}', {
            error: failedPluginViews[viewKey],
          })}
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
            {l('路由 Agent 查看器', 'Router Agent Viewer')}
          </span>
          {detail?.router && (
            <div className="flex items-center gap-1 min-w-0">
              {detail.parentRouter && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setNav((prev) => ({
                        ...prev,
                        zone: 'routers',
                        selectedRouterId: detail.parentRouter!.id,
                        focusedArchivedGroupParentId: null,
                        activeItemKey: null,
                        drawerItem: null,
                      }))
                    }}
                    className="desk-chip cursor-pointer shrink-0 hover:opacity-80"
                    title={l('返回父路由', 'Go to parent router')}
                  >
                    {detail.parentRouter.name}
                  </button>
                  <span style={{ color: 'var(--desk-text-tertiary)' }}>›</span>
                </>
              )}
              <span className="desk-chip truncate">{detail.router.name}</span>
              {detail.router.archived && (
                <span className="desk-chip desk-chip-warning shrink-0">
                  {l('已归档', 'Archived')}
                </span>
              )}
            </div>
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
            title={l('刷新路由与触发器进度 (r)', 'Refresh router and trigger progress (r)')}
          >
            <RefreshCw size={12} className={refreshing ? 'animate-spin' : undefined} />
            <span>{t('common.refresh')}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              void rpc.invoke('shell.openAgentSettings', { tab: 'agents' }).catch(() => undefined)
            }
            className="desk-btn desk-btn-sm desk-pressable"
            title={l('打开智体与路由设置', 'Open agent and router settings')}
          >
            <Settings size={12} />
            <span>{l('设置', 'Settings')}</span>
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
          layoutVersion={layoutVersion}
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
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                <Shield size={14} style={{ color: 'var(--desk-accent)' }} />
                <span>{l('① Hook（管线钩子与安全策略）', '① Hook (Pipeline Hooks & Safety Policy)')}</span>
              </div>
              <span className="desk-chip tabular-nums">
                {l('{count} 个埋点', '{count} hooks', { count: detail?.hooks.length ?? 0 })}
              </span>
            </div>

            {detail?.builtinPipeline && (
              <div
                className="flex flex-wrap gap-1.5"
                style={{ fontSize: 'var(--desk-fs-xs)' }}
              >
                <span className="desk-chip">
                  {l('限流 {rate}/分', 'Rate {rate}/min', { rate: detail.builtinPipeline.maxTriggersPerMinute })}
                </span>
                <span className="desk-chip">
                  {l('并发 {count}', 'Concurrency {count}', { count: detail.builtinPipeline.maxConcurrentRuns })}
                </span>
                <span className="desk-chip">
                  {l('队列 {policy}', 'Queue {policy}', { policy: detail.builtinPipeline.queuePolicy })}
                </span>
                <span className="desk-chip">
                  {l('委托 ≤{depth}', 'Delegation ≤{depth}', { depth: detail.builtinPipeline.maxDelegationDepth })}
                </span>
                <span className="desk-chip">
                  {l('审批 {policy}', 'Approval {policy}', { policy: detail.builtinPipeline.approvalPolicy })}
                </span>
                {typeof detail.builtinPipeline.enabledSkillCount === 'number' && (
                  <span className="desk-chip tabular-nums">
                    {l('技能 {count}', 'Skills {count}', { count: detail.builtinPipeline.enabledSkillCount })}
                  </span>
                )}
                <span className="desk-chip" style={toneBadgeStyle('success')}>
                  {l('污点降权已启用', 'Taint Downgrade Active')}
                </span>
              </div>
            )}

            <div className="flex flex-col gap-1.5">
              {(detail?.hooks.length ?? 0) === 0 ? (
                <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                  {l(
                    '暂无注册的动态 Hook（内置安全护栏持续生效中）',
                    'No dynamic hooks registered (built-in safety guardrails remain active)'
                  )}
                </div>
              ) : (
                detail!.hooks.map((hook) => {
                  const key = `hook:${hook.id}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  const hookPointLabel = HOOK_POINT_LABELS[hook.point]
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
                          <span className="desk-chip">
                            {hookPointLabel ? l(hookPointLabel.zh, hookPointLabel.en) : hook.point}
                          </span>
                          {hook.commandNames && hook.commandNames.length > 0 && (
                            <span className="desk-chip font-mono">
                              {hook.commandNames.map((n) => `/${n.replace(/^\/+/, '')}`).join(', ')}
                            </span>
                          )}
                          {!hook.configurable && (
                            <span className="desk-chip" style={toneBadgeStyle('warning')}>
                              {l('不可禁用', 'Locked')}
                            </span>
                          )}
                        </div>
                        <div
                          className="flex items-center gap-2 mt-0.5 tabular-nums"
                          style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                        >
                          <span>{l('命中 {count}', 'Hits {count}', { count: hook.hitCount })}</span>
                          <span>{l('丢弃 {count}', 'Drops {count}', { count: hook.dropCount })}</span>
                          <span>{l('拦截 {count}', 'Blocks {count}', { count: hook.blockCount })}</span>
                          {hook.errorCount > 0 && (
                            <span style={{ color: 'var(--desk-danger)' }}>
                              {l('错误 {count}', 'Errors {count}', { count: hook.errorCount })}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={!hook.configurable || Boolean(detail?.router.archived)}
                        onClick={(e) => {
                          e.stopPropagation()
                          void handleToggleHook(hook.id)
                        }}
                        className="desk-btn desk-btn-sm shrink-0 disabled:opacity-40"
                      >
                        {hook.enabled ? l('停用', 'Disable') : l('启用', 'Enable')}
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
            }}
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 min-w-0 flex-wrap">
                <div className="flex items-center gap-2 font-semibold" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                  <Bot size={14} style={{ color: 'var(--desk-accent)' }} />
                  <span>{l('② Working Agent（受管工作区与活跃会话）', '② Working Agent (Managed Workspaces & Active Sessions)')}</span>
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
                      ? l(
                          '当前仅显示正在工作的 Agent（{working}），点击切换显示全部（{all}）',
                          'Showing working agents only ({working}). Click to show all ({all}).',
                          { working: workingSessions.length, all: allSessions.length }
                        )
                      : l(
                          '当前显示所有 Agent（{all}），点击切换仅显示正在工作的（{working}）',
                          'Showing all agents ({all}). Click to show working only ({working}).',
                          { all: allSessions.length, working: workingSessions.length }
                        )
                  }
                >
                  <Filter size={11} />
                  <span className="tabular-nums">
                    {effectiveSessionFilter === 'working'
                      ? l('仅工作中 ({count})', 'Working Only ({count})', { count: workingSessions.length })
                      : l('全部 ({count})', 'All ({count})', { count: allSessions.length })}
                  </span>
                </button>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {(detail?.unreadMailboxCount ?? 0) > 0 && (
                  <span className="desk-chip" style={toneBadgeStyle('accent')}>
                    {l('未读回执 {count}', 'Unread Receipts {count}', { count: detail!.unreadMailboxCount })}
                  </span>
                )}
                <span className="desk-chip tabular-nums">
                  {l('{workspaces} 工作区 · {sessions} 会话', '{workspaces} workspaces · {sessions} sessions', {
                    workspaces: detail?.workspaces.length ?? 0,
                    sessions: detail?.sessions.length ?? 0,
                  })}
                </span>
              </div>
            </div>

            {detail?.childRouters && detail.childRouters.length > 0 && (
              <div className="flex flex-col gap-1" data-viewer-child-routers="true">
                <div
                  className="font-medium"
                  style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                >
                  {l('受控子路由', 'Controlled Subrouters')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {detail.childRouters.map((child) => {
                    const key = `child-router:${child.id}`
                    const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                    const cBrief = formatRouterBriefLine(child, lang === 'en' ? 'en' : 'zh')
                    return (
                      <button
                        key={child.id}
                        type="button"
                        ref={(el) => {
                          if (el) itemElsRef.current.set(key, el)
                          else itemElsRef.current.delete(key)
                        }}
                        onClick={() => {
                          const pid = detail.router.id
                          setNav((prev) => ({
                            ...prev,
                            zone: 'routers',
                            selectedRouterId: child.id,
                            focusedArchivedGroupParentId: null,
                            activeItemKey: null,
                            drawerItem: null,
                            expandedRouterIds: (prev.expandedRouterIds ?? []).includes(pid)
                              ? prev.expandedRouterIds
                              : [...(prev.expandedRouterIds ?? []), pid],
                          }))
                        }}
                        className="rounded-md px-2.5 py-1.5 flex items-center gap-1.5 cursor-pointer text-left max-w-[240px]"
                        style={{
                          background: 'var(--desk-bg-solid)',
                          border: `1px solid ${isFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                          fontSize: 'var(--desk-fs-xs)',
                        }}
                        title={cBrief.text}
                      >
                        <StatusDot
                          status={
                            child.hasError
                              ? 'error'
                              : child.waitingApprovalCount > 0
                                ? 'waiting-approval'
                                : child.activeSessionCount > 0 || child.selfRunStatus === 'running'
                                  ? 'running'
                                  : child.effectiveEnabled === false || !child.enabled
                                    ? 'paused'
                                    : 'success'
                          }
                        />
                        <span className="font-medium truncate">{child.name}</span>
                        <span
                          className="truncate"
                          style={{ color: 'var(--desk-text-secondary)' }}
                        >
                          {cBrief.text}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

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
                    ? l('当前暂无正在工作的 Agent', 'No agents are currently working')
                    : l('作用域内暂无活跃或历史普通会话', 'No active or past sessions in this scope')}
                </div>
              ) : (
                visibleSessions.map((ses) => {
                  const key = `session:${ses.id}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  const statusLabel = SESSION_STATUS_LABELS[ses.status]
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
                            {ses.groupTitle && ses.tabLabel
                              ? `${ses.groupTitle} · ${ses.tabLabel}`
                              : ses.title || ses.id}
                          </div>
                          <div
                            className="flex items-center gap-2 truncate"
                            style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                          >
                            <span>{statusLabel ? l(statusLabel.zh, statusLabel.en) : ses.status}</span>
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
                            title={l('取消当前运行', 'Cancel current run')}
                          >
                            {t('common.cancel')}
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
                          {t('common.open')}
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
                  {l('近期派发记录', 'Recent Dispatches')}
                </div>
                {detail.dispatches.slice(0, MAX_VISIBLE_VIEWER_DISPATCHES).map((disp) => {
                  const key = `dispatch:${disp.dispatchId}`
                  const isFocused = nav.zone === 'lanes' && nav.activeItemKey === key
                  const targetSes =
                    disp.targetKind === 'session'
                      ? allSessions.find((s) => s.id === disp.targetId)
                      : undefined
                  const targetLabel =
                    disp.targetKind === 'router'
                      ? (routerNameById.get(disp.targetId) ?? disp.targetId)
                      : targetSes
                        ? targetSes.groupTitle && targetSes.tabLabel
                          ? `${targetSes.groupTitle} · ${targetSes.tabLabel}`
                          : targetSes.title || disp.targetId
                        : disp.targetId
                  return (
                    <div
                      key={disp.dispatchId}
                      ref={(el) => {
                        if (el) itemElsRef.current.set(key, el)
                        else itemElsRef.current.delete(key)
                      }}
                      onClick={() => {
                        setNav((prev) => ({ ...prev, zone: 'lanes', activeItemKey: key }))
                        if (disp.targetKind === 'session') {
                          onOpenSession(disp.targetId)
                        }
                      }}
                      className="rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer"
                      style={{
                        background: 'var(--desk-bg-solid)',
                        border: `1px solid ${isFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                        fontSize: 'var(--desk-fs-xs)',
                      }}
                    >
                      <span className="truncate">
                        [{disp.mode}] → {targetLabel}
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
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-semibold" style={{ fontSize: 'var(--desk-fs-sm)' }}>
                <Activity size={14} style={{ color: 'var(--desk-accent)' }} />
                <span>{l('③ Progress（订阅触发器 & 外部工作进度）', '③ Progress (Subscribed Triggers & External Work Progress)')}</span>
              </div>
              <span className="desk-chip tabular-nums">
                {l('{count} 个触发器', '{count} triggers', { count: detail?.triggers.length ?? 0 })}
              </span>
            </div>

            {(detail?.triggers.length ?? 0) === 0 ? (
              <div style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}>
                {l(
                  '当前路由暂未订阅触发器（可在「设置 → 智能体」中添加 Git / GitHub / 插件触发器）',
                  'No triggers subscribed for this router yet (add Git / GitHub / plugin triggers in Settings → Agents)'
                )}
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
                            {snap?.headline ||
                              (trg.runtime.lastError
                                ? l('错误：{error}', 'Error: {error}', { error: trg.runtime.lastError })
                                : l('命中 {count} 次', '{count} hits', { count: trg.runtime.hitCount }))}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={Boolean(detail?.router.archived)}
                          onClick={(e) => {
                            e.stopPropagation()
                            void rpc.invoke('router.refreshTriggerProgress', trg.config.id)
                          }}
                          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost disabled:opacity-40"
                          title={l('立即刷新该触发器进度', 'Refresh this trigger progress now')}
                        >
                          <RefreshCw size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(detail?.router.archived)}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleToggleTrigger(trg.config.id, !trg.config.enabled)
                          }}
                          className="desk-btn desk-btn-sm disabled:opacity-40"
                          title={trg.config.enabled ? l('暂停触发器', 'Pause trigger') : l('启用触发器', 'Enable trigger')}
                        >
                          {trg.config.enabled ? <Square size={10} /> : <Play size={10} />}
                          <span>{trg.config.enabled ? l('暂停', 'Pause') : l('启用', 'Enable')}</span>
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
                          <span>{l('Provider：{provider}', 'Provider: {provider}', { provider: trg.config.providerType })}</span>
                          <span>{l('事件：{events}', 'Events: {events}', { events: trg.config.events.join(', ') })}</span>
                          <span className="tabular-nums">
                            {l('累计命中：{count}', 'Total hits: {count}', { count: trg.runtime.hitCount })}
                          </span>
                          {trg.runtime.lastTriggeredAt && (
                            <span>
                              {l('最近触发：{time}', 'Last triggered: {time}', {
                                time: formatDateTime(trg.runtime.lastTriggeredAt),
                              })}
                            </span>
                          )}
                        </div>
                        {trg.runtime.lastError && (
                          <div style={{ color: 'var(--desk-danger)' }}>
                            {l('最近错误：{error}', 'Last error: {error}', { error: trg.runtime.lastError })}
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
                            {(b.label === '分支' || b.label === 'Branch') && <GitBranch size={10} />}
                            <span>{b.label}</span>
                            <span className="font-semibold">{b.value}</span>
                          </span>
                        ))}
                      </div>
                    )}

                    {/* 触发器级别 L2 自定义详情槽位（未展开具体进度项时挂载，避免重复 iframe） */}
                    {!hasExpandedProgressItem && renderProgressCustomView(trg)}

                    {/* L1 进度条目列表（已结束分组默认折叠，仅直接展示正在进行或未分组条目） */}
                    {snap && snap.items.length > 0 && (() => {
                      const activeItems = snap.items.filter((it) => it.group !== 'finished')
                      const finishedItems = snap.items.filter((it) => it.group === 'finished')
                      const finishedGroupKey = `progress-finished:${trg.config.id}`
                      const finishedExpanded = nav.expandedKeys.includes(finishedGroupKey)
                      const finishedGroupFocused =
                        nav.zone === 'lanes' && nav.activeItemKey === finishedGroupKey
                      const finishedFailedCount = finishedItems.filter(
                        (it) => it.status === 'failed'
                      ).length
                      const finishedSuccessCount = finishedItems.filter(
                        (it) => it.status === 'success'
                      ).length

                      const renderProgressItem = (item: TriggerProgressItem) => {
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
                                        disabled={Boolean(
                                          detail?.router.archived && act.kind === 'dispatch-router'
                                        )}
                                        onClick={(e) => {
                                          e.stopPropagation()
                                          void handleRunAction(trg.config.id, item.id, act)
                                        }}
                                        className={`desk-btn desk-btn-sm ${act.kind === 'dispatch-router' ? 'desk-btn-primary' : ''} disabled:opacity-40`}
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
                                    <span>{l('正在加载详细进度…', 'Loading detailed progress…')}</span>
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
                      }

                      return (
                        <div className="flex flex-col gap-1.5">
                          {activeItems.map(renderProgressItem)}
                          {finishedItems.length > 0 && (
                            <div className="flex flex-col gap-1.5">
                              <button
                                type="button"
                                ref={(el) => {
                                  if (el) itemElsRef.current.set(finishedGroupKey, el)
                                  else itemElsRef.current.delete(finishedGroupKey)
                                }}
                                onClick={() => {
                                  setNav((prev) => ({
                                    ...prev,
                                    zone: 'lanes',
                                    activeItemKey: finishedGroupKey,
                                    expandedKeys: prev.expandedKeys.includes(finishedGroupKey)
                                      ? prev.expandedKeys.filter((k) => k !== finishedGroupKey)
                                      : [...prev.expandedKeys, finishedGroupKey],
                                  }))
                                }}
                                className="w-full rounded-lg px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer text-left"
                                style={{
                                  background: 'var(--desk-bg-card-solid)',
                                  border: `1px solid ${finishedGroupFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                                  fontSize: 'var(--desk-fs-xs)',
                                  color: 'var(--desk-text-secondary)',
                                }}
                              >
                                <span className="flex items-center gap-1.5 min-w-0">
                                  {finishedExpanded ? (
                                    <ChevronDown size={12} className="shrink-0" />
                                  ) : (
                                    <ChevronRight size={12} className="shrink-0" />
                                  )}
                                  <span className="truncate font-medium">
                                    {trg.config.providerType === 'github.repo'
                                      ? l('已结束的 CI（{count}）', 'Finished CI ({count})', { count: finishedItems.length })
                                      : l('已结束（{count}）', 'Finished ({count})', { count: finishedItems.length })}
                                  </span>
                                </span>
                                <span className="flex items-center gap-1 shrink-0 tabular-nums">
                                  {finishedFailedCount > 0 && (
                                    <span className="desk-chip" style={toneBadgeStyle('danger')}>
                                      {l('失败 {count}', 'Failed {count}', { count: finishedFailedCount })}
                                    </span>
                                  )}
                                  {finishedSuccessCount > 0 && (
                                    <span className="desk-chip" style={toneBadgeStyle('success')}>
                                      {l('通过 {count}', 'Passed {count}', { count: finishedSuccessCount })}
                                    </span>
                                  )}
                                </span>
                              </button>
                              {finishedExpanded && (
                                <div className="flex flex-col gap-1.5 pl-3">
                                  {finishedItems.map(renderProgressItem)}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })()}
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
              <span>{l('正在加载路由状态…', 'Loading router status…')}</span>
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
            {routerTree.map((node) => {
              const r = node.router
              const selected =
                r.id === nav.selectedRouterId && !nav.focusedArchivedGroupParentId
              const hasChildren =
                node.activeChildren.length > 0 || node.archivedChildren.length > 0
              const isExpanded = expandedRouterIds.includes(r.id)
              const isArchExpanded = expandedArchivedParentIds.includes(r.id)
              const isArchGroupFocused = nav.focusedArchivedGroupParentId === r.id
              const collapsedAlert = !isExpanded
                ? getSubrouterAlertTone(node.activeChildren)
                : null
              const alertColor =
                collapsedAlert === 'warning'
                  ? 'var(--desk-warning)'
                  : collapsedAlert === 'danger'
                    ? 'var(--desk-danger)'
                    : collapsedAlert === 'info'
                      ? 'var(--desk-info)'
                      : undefined
              const brief = formatRouterBriefLine(
                {
                  ...r,
                  activeChildRouterCount: node.activeChildren.length,
                },
                lang === 'en' ? 'en' : 'zh'
              )
              const renderChildCard = (child: typeof r, archived: boolean) => {
                const cSelected =
                  child.id === nav.selectedRouterId && !nav.focusedArchivedGroupParentId
                const cBrief = formatRouterBriefLine(child, lang === 'en' ? 'en' : 'zh')
                return (
                  <div
                    key={child.id}
                    data-viewer-subrouter={child.id}
                    ref={(el) => {
                      if (cSelected) selectedRouterElRef.current = el
                    }}
                    onClick={() => {
                      setNav((prev) => ({
                        ...prev,
                        zone: 'routers',
                        selectedRouterId: child.id,
                        focusedArchivedGroupParentId: null,
                        activeItemKey: null,
                        drawerItem: null,
                      }))
                    }}
                    className={`rounded-md px-2.5 py-2 cursor-pointer flex flex-col gap-1 ${
                      archived ? 'opacity-75 hover:opacity-100' : ''
                    }`}
                    style={{
                      background: 'var(--desk-bg-card-solid)',
                      border: `${cSelected ? '2px' : '1px'} solid ${cSelected ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      opacity: archived ? undefined : child.effectiveEnabled === false ? 0.65 : 1,
                    }}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {archived ? (
                          <Archive
                            size={11}
                            className="shrink-0"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          />
                        ) : (
                          <StatusDot
                            status={
                              child.hasError
                                ? 'error'
                                : child.waitingApprovalCount > 0
                                  ? 'waiting-approval'
                                  : child.activeSessionCount > 0 || child.runningProgressCount > 0
                                    ? 'running'
                                    : child.effectiveEnabled === false || !child.enabled
                                      ? 'paused'
                                      : 'success'
                            }
                          />
                        )}
                        <span
                          className="font-medium truncate"
                          style={{ fontSize: 'var(--desk-fs-sm)' }}
                        >
                          {child.name}
                        </span>
                      </div>
                      <div className="flex items-center gap-0.5 shrink-0">
                        {archived && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              void handleRestoreSubrouter(child.id)
                            }}
                            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                            title={l('恢复子路由', 'Restore subrouter')}
                            aria-label={l('恢复 {name}', 'Restore {name}', { name: child.name })}
                          >
                            <ArchiveRestore size={11} />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleOpenRouterSession(child.id)
                          }}
                          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                          title={l('打开路由会话 (o)', 'Open router session (o)')}
                          aria-label={l('打开 {name} 会话', 'Open {name} session', {
                            name: child.name,
                          })}
                        >
                          <MessageSquare size={11} />
                        </button>
                      </div>
                    </div>
                    <div
                      className="truncate text-[length:var(--desk-fs-xs)]"
                      style={{ color: 'var(--desk-text-secondary)' }}
                      title={cBrief.text}
                    >
                      {cBrief.text}
                    </div>
                  </div>
                )
              }

              return (
                <div key={r.id} className="flex flex-col gap-1.5">
                  <div
                    data-viewer-router={r.id}
                    ref={(el) => {
                      if (r.id === nav.selectedRouterId) selectedRouterElRef.current = el
                    }}
                    onClick={() => {
                      setNav((prev) => ({
                        ...prev,
                        zone: 'routers',
                        selectedRouterId: r.id,
                        focusedArchivedGroupParentId: null,
                        activeItemKey: null,
                        drawerItem: null,
                      }))
                    }}
                    className="rounded-lg p-3 cursor-pointer flex flex-col gap-1.5"
                    style={{
                      background: 'var(--desk-bg-card-solid)',
                      border: `${selected ? '2px' : '1px'} solid ${selected ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      opacity: r.enabled ? 1 : 0.65,
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {hasChildren && (
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            aria-label={
                              isExpanded
                                ? l('收起 {name} 的子路由', 'Collapse subrouters of {name}', {
                                    name: r.name,
                                  })
                                : l('展开 {name} 的子路由', 'Expand subrouters of {name}', {
                                    name: r.name,
                                  })
                            }
                            onClick={(e) => {
                              e.stopPropagation()
                              setNav((prev) => {
                                if ((prev.expandedRouterIds ?? []).includes(r.id)) {
                                  const childIds = [
                                    ...node.activeChildren.map((c) => c.id),
                                    ...node.archivedChildren.map((c) => c.id),
                                  ]
                                  return collapseRouterNodeInNav(prev, r.id, childIds)
                                }
                                return {
                                  ...prev,
                                  expandedRouterIds: [...(prev.expandedRouterIds ?? []), r.id],
                                }
                              })
                            }}
                            className="p-0.5 rounded-xs shrink-0 cursor-pointer"
                            style={{ color: 'var(--desk-text-secondary)' }}
                          >
                            {isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                          </button>
                        )}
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
                        <span
                          className="font-semibold truncate"
                          style={{ fontSize: 'var(--desk-fs-sm)' }}
                        >
                          {r.name}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {node.activeChildren.length > 0 && (
                          <span
                            className="desk-chip tabular-nums inline-flex items-center gap-1"
                            title={l('{count} 个活跃子路由', '{count} active subrouters', {
                              count: node.activeChildren.length,
                            })}
                          >
                            {alertColor && (
                              <span
                                data-subrouter-alert={collapsedAlert}
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ background: alertColor }}
                              />
                            )}
                            <span>
                              {l('{count} 子', '{count} sub', {
                                count: node.activeChildren.length,
                              })}
                            </span>
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleOpenRouterSession(r.id)
                          }}
                          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost shrink-0"
                          title={l('打开路由会话 (o)', 'Open router session (o)')}
                          aria-label={l('打开 {name} 会话', 'Open {name} session', { name: r.name })}
                        >
                          <MessageSquare size={12} />
                        </button>
                      </div>
                    </div>
                    <div
                      className="truncate text-[length:var(--desk-fs-xs)]"
                      style={{ color: 'var(--desk-text-secondary)' }}
                      title={brief.text}
                    >
                      {brief.text}
                    </div>
                    <div
                      className="flex flex-wrap items-center gap-1.5 tabular-nums"
                      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                    >
                      <span>{l('{count} 工作区', '{count} workspaces', { count: r.workspaceCount })}</span>
                      <span>·</span>
                      <span>{l('{count} 运行', '{count} running', { count: r.activeSessionCount })}</span>
                      {r.runningProgressCount > 0 && (
                        <span className="desk-chip" style={toneBadgeStyle('info')}>
                          CI {r.runningProgressCount}
                        </span>
                      )}
                      {r.waitingApprovalCount > 0 && (
                        <span className="desk-chip" style={toneBadgeStyle('warning')}>
                          {l('审批 {count}', 'Approval {count}', { count: r.waitingApprovalCount })}
                        </span>
                      )}
                      {r.errorTriggerCount > 0 && (
                        <span className="desk-chip" style={toneBadgeStyle('danger')}>
                          {l('异常 {count}', 'Error {count}', { count: r.errorTriggerCount })}
                        </span>
                      )}
                    </div>
                  </div>

                  {isExpanded && hasChildren && (
                    <div
                      className="ml-3 pl-2 flex flex-col gap-1.5"
                      style={{ borderLeft: '1px solid var(--desk-separator)' }}
                    >
                      {node.activeChildren.map((child) => renderChildCard(child, false))}
                      {node.archivedChildren.length > 0 && (
                        <div className="flex flex-col gap-1">
                          <button
                            type="button"
                            data-viewer-archived-group={r.id}
                            aria-expanded={isArchExpanded}
                            onClick={() => {
                              setNav((prev) => {
                                const cur = prev.expandedArchivedParentIds ?? []
                                if (cur.includes(r.id)) {
                                  const childIds = node.archivedChildren.map((c) => c.id)
                                  const childSel = Boolean(
                                    prev.selectedRouterId && childIds.includes(prev.selectedRouterId)
                                  )
                                  return {
                                    ...prev,
                                    focusedArchivedGroupParentId: r.id,
                                    expandedArchivedParentIds: cur.filter((id) => id !== r.id),
                                    ...(childSel ? { selectedRouterId: r.id } : {}),
                                  }
                                }
                                return {
                                  ...prev,
                                  focusedArchivedGroupParentId: r.id,
                                  expandedArchivedParentIds: [...cur, r.id],
                                }
                              })
                            }}
                            className="rounded-md px-2 py-1 flex items-center gap-1 text-[length:var(--desk-fs-xs)] cursor-pointer text-left"
                            style={{
                              background: 'var(--desk-bg-control)',
                              border: `1px solid ${isArchGroupFocused ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                              color: 'var(--desk-text-secondary)',
                            }}
                          >
                            {isArchExpanded ? (
                              <ChevronDown size={11} className="shrink-0" />
                            ) : (
                              <ChevronRight size={11} className="shrink-0" />
                            )}
                            <Archive size={10} className="shrink-0" />
                            <span className="truncate tabular-nums">
                              {l('已归档子路由 ({count})', 'Archived subrouters ({count})', {
                                count: node.archivedChildren.length,
                              })}
                            </span>
                          </button>
                          {isArchExpanded &&
                            node.archivedChildren.map((child) => renderChildCard(child, true))}
                        </div>
                      )}
                    </div>
                  )}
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
              <span>{l('新建路由', 'New Router')}</span>
            </button>
            <button
              type="button"
              onClick={() =>
                void rpc.invoke('shell.openAgentSettings', { tab: 'agents' }).catch(() => undefined)
              }
              className="desk-btn desk-btn-sm"
            >
              <Settings size={12} />
              <span>{l('设置', 'Settings')}</span>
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
          {l(
            '↑↓ 切换 · {into} 进入详情 · 1/2/3 跳区 · Enter 展开/跳转 · o 路由会话 · r 刷新 · Esc 返回 · {ret} 对话',
            '↑↓ Navigate · {into} Lanes · 1/2/3 Jump · Enter Expand/Open · o Router Session · r Refresh · Esc Back · {ret} Chat',
            { into: intoLanesLabel, ret: returnKeyLabel }
          )}
        </span>
        <span className="shrink-0">
          {nav.zone === 'routers'
            ? l('焦点：路由队列', 'Focus: Routers')
            : l('焦点：三轨详情', 'Focus: Lanes')}
        </span>
      </footer>
    </div>
  )
}
