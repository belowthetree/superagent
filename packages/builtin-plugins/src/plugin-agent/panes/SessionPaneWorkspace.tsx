import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Columns2,
  FileCode2,
  FileDiff,
  FileText,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  PanelRightClose,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Table2,
  Trash2,
  X,
} from 'lucide-react'
import {
  PANE_LAYOUT_BREAKPOINTS,
  canUseDualPaneSplit,
  clampPaneWidthPx,
  resolvePaneLayoutMode,
  type AgentFileSuggestionEntry,
  type AgentFileSuggestionsResponse,
  type AgentImageAttachmentInput,
  type AgentPaneEvent,
  type ChatFileLinkTarget,
  type SessionPaneClosedSummary,
  type SessionPaneCloseResult,
  type SessionPaneDetail,
  type SessionPaneKind,
  type SessionPaneLayoutMode,
  type SessionPaneListResult,
  type SessionPaneOpenFileInput,
  type SessionPaneOpenInput,
  type SessionPaneOpenResult,
  type SessionPaneReorderResult,
  type SessionPaneRestoreResult,
  type SessionPaneSummary,
} from '@superagent/shared'
import { useI18n } from '../../i18n'
import type { AgentPanelRpcLike } from '../AgentPanel'

export { PANE_LAYOUT_BREAKPOINTS, canUseDualPaneSplit, clampPaneWidthPx, resolvePaneLayoutMode }
export type { SessionPaneLayoutMode }

const LazyMarkdownPaneView = React.lazy(() => import('./MarkdownPaneView'))
const LazyImagePaneView = React.lazy(() => import('./ImagePaneView'))
const LazyDiffCodePaneView = React.lazy(() => import('./DiffCodePaneView'))
const LazyStructuredPaneView = React.lazy(() => import('./StructuredPaneView'))

const PANE_WIDTH_STORAGE_PREFIX = 'sa.agent.paneWidthRatio.'

function readStoredPaneWidthRatio(variant: 'home' | 'modal'): number {
  if (typeof window === 'undefined') return PANE_LAYOUT_BREAKPOINTS.defaultPaneWidthRatio
  try {
    const raw = window.localStorage.getItem(`${PANE_WIDTH_STORAGE_PREFIX}${variant}`)
    const parsed = raw ? Number(raw) : NaN
    if (Number.isFinite(parsed) && parsed >= 0.2 && parsed <= PANE_LAYOUT_BREAKPOINTS.maxPaneWidthRatio) {
      return parsed
    }
  } catch {
    // ignore storage errors
  }
  return PANE_LAYOUT_BREAKPOINTS.defaultPaneWidthRatio
}

function writeStoredPaneWidthRatio(variant: 'home' | 'modal', ratio: number): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(`${PANE_WIDTH_STORAGE_PREFIX}${variant}`, ratio.toFixed(4))
  } catch {
    // ignore storage errors
  }
}

export function shouldAutoExpandPaneOnEvent(input: {
  userCollapsed: boolean
  trustLevel?: 'trusted-user' | 'untrusted-trigger'
  focus?: boolean
  wasEmpty: boolean
}): boolean {
  if (input.trustLevel === 'untrusted-trigger') return false
  if (input.userCollapsed) return false
  return Boolean(input.wasEmpty || input.focus)
}

export function resolvePaneEscapeAction(input: {
  hasPanes: boolean
  maximized: boolean
  layoutMode: SessionPaneLayoutMode
  expanded: boolean
}): 'unmaximize' | 'close-drawer' | 'none' {
  if (!input.hasPanes) return 'none'
  if (input.maximized) return 'unmaximize'
  if (input.layoutMode === 'drawer' && input.expanded) return 'close-drawer'
  return 'none'
}

export function isTogglePaneShortcut(e: {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  return (
    (e.key === '\\' || e.code === 'Backslash') &&
    (e.ctrlKey || e.metaKey) &&
    !e.altKey &&
    !e.shiftKey
  )
}

export function isMaximizePaneShortcut(e: {
  key: string
  code?: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  shiftKey: boolean
}): boolean {
  const isM = e.key.toLowerCase() === 'm' || e.code === 'KeyM'
  return isM && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey
}

function renderKindIcon(kind: SessionPaneKind, size = 13): React.ReactNode {
  switch (kind) {
    case 'markdown':
      return <FileText size={size} className="shrink-0" />
    case 'image':
      return <ImageIcon size={size} className="shrink-0" />
    case 'diff':
      return <FileDiff size={size} className="shrink-0" />
    case 'code':
      return <FileCode2 size={size} className="shrink-0" />
    case 'structured':
      return <Table2 size={size} className="shrink-0" />
  }
}

export function makeScopedPaneKey(sessionId: string, paneId: string): string {
  return `${sessionId}\0${paneId}`
}

export function projectSessionScopedMap<T>(
  scopedMap: Readonly<Record<string, T>>,
  sessionId: string | null
): Record<string, T> {
  if (!sessionId) return {}
  const prefix = `${sessionId}\0`
  const out: Record<string, T> = {}
  for (const [k, v] of Object.entries(scopedMap)) {
    if (k.startsWith(prefix)) {
      out[k.slice(prefix.length)] = v
    }
  }
  return out
}

export function needsPaneDetailFetch(
  cached: SessionPaneDetail | undefined,
  summary: SessionPaneSummary | undefined,
  sessionId: string
): boolean {
  if (!summary) return false
  if (!cached) return true
  if (cached.sessionId !== sessionId || cached.id !== summary.id) return true
  return cached.revision < summary.revision
}

export function isPaneWorkspaceVisible(input: {
  layoutMode: SessionPaneLayoutMode
  expanded: boolean
  segmentedTab: 'chat' | 'pane'
  maximized: boolean
}): boolean {
  return (
    input.maximized ||
    (input.layoutMode === 'segmented' ? input.segmentedTab === 'pane' : input.expanded)
  )
}

export function applyAppendDeltaInPlace(
  detail: SessionPaneDetail,
  delta: { expectedBaseRevision: number; text: string; separator?: string },
  nextSummary: SessionPaneSummary
): SessionPaneDetail | null {
  if (detail.sessionId !== nextSummary.sessionId || detail.id !== nextSummary.id) return null
  if (detail.revision !== delta.expectedBaseRevision) return null
  if (detail.payload.kind === 'markdown') {
    const sep = delta.separator ?? ''
    const nextContent = detail.payload.content
      ? `${detail.payload.content}${sep}${delta.text}`
      : delta.text
    return {
      ...detail,
      ...nextSummary,
      payload: { ...detail.payload, content: nextContent },
    }
  }
  if (detail.payload.kind === 'code') {
    const sep = delta.separator ?? ''
    const nextCode = detail.payload.code ? `${detail.payload.code}${sep}${delta.text}` : delta.text
    return {
      ...detail,
      ...nextSummary,
      payload: { ...detail.payload, code: nextCode },
    }
  }
  return null
}

export interface UseSessionPanesStateOptions {
  rpc: AgentPanelRpcLike
  activeSessionId: string | null
  active: boolean
  exiting: boolean
  variant: 'home' | 'modal'
  containerWidth: number
}

export interface SessionPanesController {
  panes: SessionPaneSummary[]
  recentlyClosed: SessionPaneClosedSummary[]
  detailsById: Record<string, SessionPaneDetail>
  unreadByPaneId: Record<string, boolean>
  primaryPaneId: string | null
  secondaryPaneId: string | null
  dualSplit: boolean
  effectiveDualSplit: boolean
  expanded: boolean
  isWorkspaceVisible: boolean
  maximized: boolean
  unreadCount: number
  layoutMode: SessionPaneLayoutMode
  segmentedTab: 'chat' | 'pane'
  widthRatio: number
  refreshingPaneId: string | null
  paneNotice: string | null
  clearPaneNotice: () => void
  setSegmentedTab: (tab: 'chat' | 'pane') => void
  setWidthRatio: (ratio: number) => void
  toggleExpanded: () => void
  setExpanded: (open: boolean, markManual?: boolean) => void
  toggleMaximized: () => void
  setMaximized: (next: boolean) => void
  toggleDualSplit: () => void
  selectPane: (paneId: string, slot?: 'primary' | 'secondary') => void
  openPane: (input: SessionPaneOpenInput) => Promise<SessionPaneOpenResult>
  openFilePane: (input: SessionPaneOpenFileInput) => Promise<SessionPaneOpenResult>
  closePane: (paneId: string) => void
  closeOtherPanes: (keepPaneId: string) => void
  closeAllPanes: () => void
  restoreClosedPane: (paneId?: string) => void
  reorderPanes: (orderedPaneIds: string[]) => void
  togglePinPane: (paneId: string) => void
  refreshPane: (paneId: string) => void
  loadDiffFile: (paneId: string, fileIndex: number) => Promise<void>
}

const EMPTY_PANES: SessionPaneSummary[] = []
const EMPTY_CLOSED: SessionPaneClosedSummary[] = []

export function useSessionPanesState({
  rpc,
  activeSessionId,
  active,
  exiting,
  variant,
  containerWidth,
}: UseSessionPanesStateOptions): SessionPanesController {
  const [panesBySession, setPanesBySession] = useState<Record<string, SessionPaneSummary[]>>({})
  const [closedBySession, setClosedBySession] = useState<Record<string, SessionPaneClosedSummary[]>>({})
  const [detailsByScopedKey, setDetailsByScopedKey] = useState<Record<string, SessionPaneDetail>>({})
  const [primaryBySession, setPrimaryBySession] = useState<Record<string, string | null>>({})
  const [secondaryBySession, setSecondaryBySession] = useState<Record<string, string | null>>({})
  const [expandedBySession, setExpandedBySession] = useState<Record<string, boolean>>({})
  const [userCollapsedBySession, setUserCollapsedBySession] = useState<Record<string, boolean>>({})
  const [unreadByScopedKey, setUnreadByScopedKey] = useState<Record<string, boolean>>({})
  const [maximized, setMaximized] = useState(false)
  const [dualSplit, setDualSplit] = useState(false)
  const [segmentedTab, setSegmentedTabState] = useState<'chat' | 'pane'>('chat')
  const [widthRatio, setWidthRatioState] = useState<number>(() => readStoredPaneWidthRatio(variant))
  const [refreshingScopedKey, setRefreshingScopedKey] = useState<string | null>(null)
  const [paneNotice, setPaneNotice] = useState<string | null>(null)
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showPaneNotice = useCallback((message: string) => {
    setPaneNotice(message)
    if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null
      setPaneNotice(null)
    }, 4500)
  }, [])

  const clearPaneNotice = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current)
      noticeTimerRef.current = null
    }
    setPaneNotice(null)
  }, [])

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) clearTimeout(noticeTimerRef.current)
    }
  }, [])

  useEffect(() => {
    clearPaneNotice()
  }, [activeSessionId, clearPaneNotice])

  const layoutMode = resolvePaneLayoutMode(containerWidth)
  const activeSessionIdRef = useRef<string | null>(activeSessionId)
  activeSessionIdRef.current = activeSessionId
  const expandedRef = useRef(expandedBySession)
  expandedRef.current = expandedBySession
  const collapsedRef = useRef(userCollapsedBySession)
  collapsedRef.current = userCollapsedBySession
  const panesRef = useRef(panesBySession)
  panesRef.current = panesBySession
  const primaryRef = useRef(primaryBySession)
  primaryRef.current = primaryBySession
  const secondaryRef = useRef(secondaryBySession)
  secondaryRef.current = secondaryBySession
  const detailsRef = useRef(detailsByScopedKey)
  detailsRef.current = detailsByScopedKey
  const dualSplitRef = useRef(dualSplit)
  dualSplitRef.current = dualSplit
  const layoutModeRef = useRef<SessionPaneLayoutMode>(layoutMode)
  layoutModeRef.current = layoutMode
  const segmentedTabRef = useRef<'chat' | 'pane'>(segmentedTab)
  segmentedTabRef.current = segmentedTab
  const maximizedRef = useRef(maximized)
  maximizedRef.current = maximized

  const panes = activeSessionId ? (panesBySession[activeSessionId] ?? EMPTY_PANES) : EMPTY_PANES
  const recentlyClosed = activeSessionId ? (closedBySession[activeSessionId] ?? EMPTY_CLOSED) : EMPTY_CLOSED
  const primaryPaneId = activeSessionId
    ? (primaryBySession[activeSessionId] ?? panes[0]?.id ?? null)
    : null
  const secondaryPaneId = activeSessionId ? (secondaryBySession[activeSessionId] ?? null) : null
  const expanded = activeSessionId ? Boolean(expandedBySession[activeSessionId]) : false
  const isWorkspaceVisible = isPaneWorkspaceVisible({
    layoutMode,
    expanded,
    segmentedTab,
    maximized,
  })
  const effectiveDualSplit =
    dualSplit && canUseDualPaneSplit(containerWidth) && panes.length >= 2

  const setWidthRatio = useCallback(
    (ratio: number) => {
      const clamped = Math.max(0.2, Math.min(PANE_LAYOUT_BREAKPOINTS.maxPaneWidthRatio, ratio))
      setWidthRatioState(clamped)
      writeStoredPaneWidthRatio(variant, clamped)
    },
    [variant]
  )

  const fetchPaneDetail = useCallback(
    async (sessionId: string, paneId: string) => {
      if (!sessionId || !paneId) return
      try {
        const detail = await rpc.invoke<SessionPaneDetail | null>(
          'agent.getSessionPane',
          sessionId,
          paneId
        )
        if (!detail || detail.sessionId !== sessionId || activeSessionIdRef.current !== sessionId) return
        const key = makeScopedPaneKey(sessionId, paneId)
        setDetailsByScopedKey((prev) => ({ ...prev, [key]: detail }))
      } catch {
        // ignore transient fetch errors
      }
    },
    [rpc]
  )

  const loadSessionPaneList = useCallback(
    async (sessionId: string) => {
      if (!sessionId) return
      try {
        const res = await rpc.invoke<SessionPaneListResult>('agent.listSessionPanes', sessionId)
        if (!res || !Array.isArray(res.panes)) return
        setPanesBySession((prev) => ({ ...prev, [sessionId]: res.panes }))
        setClosedBySession((prev) => ({ ...prev, [sessionId]: res.recentlyClosed ?? [] }))
        setPrimaryBySession((prev) => {
          const cur = prev[sessionId]
          if (cur && res.panes.some((p) => p.id === cur)) return prev
          return { ...prev, [sessionId]: res.panes[0]?.id ?? null }
        })
        setSecondaryBySession((prev) => {
          const cur = prev[sessionId]
          if (cur && res.panes.some((p) => p.id === cur)) return prev
          return { ...prev, [sessionId]: null }
        })
        if (res.panes.length === 0) {
          setExpandedBySession((prev) => ({ ...prev, [sessionId]: false }))
        }
      } catch {
        // ignore when host is unavailable during reboot
      }
    },
    [rpc]
  )

  // 切签时仅拉取轻量 manifest；零重内容 IPC
  useEffect(() => {
    setMaximized(false)
    setSegmentedTabState('chat')
    if (!activeSessionId) return
    void loadSessionPaneList(activeSessionId)
  }, [activeSessionId, loadSessionPaneList])

  // 监听 host:rebooted 自动重拉轻量清单
  useEffect(() => {
    const off = rpc.on('host:rebooted', () => {
      const sid = activeSessionIdRef.current
      if (sid) void loadSessionPaneList(sid)
    })
    return () => off()
  }, [rpc, loadSessionPaneList])

  // 仅对当前展开且可见的 1~2 栏按需懒加载详情
  useEffect(() => {
    if (!activeSessionId || !active || exiting) return
    if (!isWorkspaceVisible) return
    const visibleIds = new Set<string>()
    if (primaryPaneId) visibleIds.add(primaryPaneId)
    if (effectiveDualSplit && secondaryPaneId) visibleIds.add(secondaryPaneId)

    for (const pid of visibleIds) {
      const summary = panes.find((p) => p.id === pid)
      const cached = detailsByScopedKey[makeScopedPaneKey(activeSessionId, pid)]
      if (needsPaneDetailFetch(cached, summary, activeSessionId)) {
        void fetchPaneDetail(activeSessionId, pid)
      }
    }
  }, [
    activeSessionId,
    active,
    exiting,
    isWorkspaceVisible,
    primaryPaneId,
    secondaryPaneId,
    effectiveDualSplit,
    panes,
    detailsByScopedKey,
    fetchPaneDetail,
  ])

  // 订阅实时增量事件 agent:pane-event
  useEffect(() => {
    const off = rpc.on<AgentPaneEvent>('agent:pane-event', (ev) => {
      if (!ev || !ev.sessionId) return
      const sid = ev.sessionId
      const isCurrent = sid === activeSessionIdRef.current

      if (ev.type === 'pane-opened') {
        const prevList = panesRef.current[sid] ?? []
        const wasEmpty = prevList.length === 0
        const existsIdx = prevList.findIndex((p) => p.id === ev.pane.id)
        const nextList =
          existsIdx >= 0
            ? prevList.map((p, i) => (i === existsIdx ? ev.pane : p))
            : [...prevList, ev.pane]
        setPanesBySession((prev) => ({ ...prev, [sid]: nextList }))
        setClosedBySession((prev) => ({
          ...prev,
          [sid]: (prev[sid] ?? []).filter((r) => r.id !== ev.pane.id),
        }))

        const isTainted = ev.pane.trustLevel === 'untrusted-trigger'
        const autoExpand = shouldAutoExpandPaneOnEvent({
          userCollapsed: Boolean(collapsedRef.current[sid]),
          trustLevel: ev.pane.trustLevel,
          focus: ev.focus,
          wasEmpty,
        })
        if (autoExpand) {
          setExpandedBySession((prev) => ({ ...prev, [sid]: true }))
          if (isCurrent && layoutModeRef.current === 'segmented') {
            setSegmentedTabState('pane')
          }
          if (isCurrent && ev.placement === 'maximize') setMaximized(true)
        }
        const scopedKey = makeScopedPaneKey(sid, ev.pane.id)
        if (ev.focus && !isTainted && !collapsedRef.current[sid]) {
          setPrimaryBySession((prev) => ({ ...prev, [sid]: ev.pane.id }))
          setUnreadByScopedKey((prev) => ({ ...prev, [scopedKey]: false }))
        } else if (!primaryRef.current[sid]) {
          setPrimaryBySession((prev) => ({ ...prev, [sid]: ev.pane.id }))
          setUnreadByScopedKey((prev) => ({ ...prev, [scopedKey]: true }))
        } else {
          setUnreadByScopedKey((prev) => ({ ...prev, [scopedKey]: true }))
        }
        if (isCurrent && autoExpand && !isTainted) {
          void fetchPaneDetail(sid, ev.pane.id)
        }
        return
      }

      if (ev.type === 'pane-updated') {
        setPanesBySession((prev) => {
          const list = prev[sid] ?? []
          const idx = list.findIndex((p) => p.id === ev.pane.id)
          if (idx < 0) return prev
          const next = [...list]
          next[idx] = ev.pane
          return { ...prev, [sid]: next }
        })
        const isTainted = ev.pane.trustLevel === 'untrusted-trigger'
        const isWorkspaceOpen =
          isCurrent &&
          isPaneWorkspaceVisible({
            layoutMode: layoutModeRef.current,
            expanded: Boolean(expandedRef.current[sid]),
            segmentedTab: segmentedTabRef.current,
            maximized: maximizedRef.current,
          })
        const isVisiblePane =
          isWorkspaceOpen &&
          (primaryRef.current[sid] === ev.pane.id ||
            (dualSplitRef.current && secondaryRef.current[sid] === ev.pane.id))
        const scopedKey = makeScopedPaneKey(sid, ev.pane.id)

        if (ev.focus && !isTainted && !collapsedRef.current[sid]) {
          setPrimaryBySession((prev) => ({ ...prev, [sid]: ev.pane.id }))
          setExpandedBySession((prev) => ({ ...prev, [sid]: true }))
          if (isCurrent && layoutModeRef.current === 'segmented') {
            setSegmentedTabState('pane')
          }
        }
        if (!isVisiblePane) {
          setUnreadByScopedKey((prev) => ({ ...prev, [scopedKey]: true }))
        }

        const cached = detailsRef.current[scopedKey]
        if (ev.appendDelta && cached) {
          const patched = applyAppendDeltaInPlace(cached, ev.appendDelta, ev.pane)
          if (patched) {
            setDetailsByScopedKey((prev) => ({ ...prev, [scopedKey]: patched }))
            return
          }
        }
        // payloadDeferred 或版本跳号：仅对当前可见栏按需拉取
        if (isVisiblePane) {
          void fetchPaneDetail(sid, ev.pane.id)
        }
        return
      }

      if (ev.type === 'pane-closed') {
        const closedSet = new Set(ev.paneIds)
        setPanesBySession((prev) => {
          const next = (prev[sid] ?? []).filter((p) => !closedSet.has(p.id))
          if (next.length === 0) {
            setExpandedBySession((ePrev) => ({ ...ePrev, [sid]: false }))
            if (isCurrent) setMaximized(false)
          }
          return { ...prev, [sid]: next }
        })
        setDetailsByScopedKey((prev) => {
          let changed = false
          const next = { ...prev }
          for (const pid of closedSet) {
            const key = makeScopedPaneKey(sid, pid)
            if (key in next) {
              delete next[key]
              changed = true
            }
          }
          return changed ? next : prev
        })
        setUnreadByScopedKey((prev) => {
          let changed = false
          const next = { ...prev }
          for (const pid of closedSet) {
            const key = makeScopedPaneKey(sid, pid)
            if (key in next) {
              delete next[key]
              changed = true
            }
          }
          return changed ? next : prev
        })
        setPrimaryBySession((prev) => {
          const cur = prev[sid]
          if (!cur || !closedSet.has(cur)) return prev
          const remaining = (panesRef.current[sid] ?? []).filter((p) => !closedSet.has(p.id))
          return { ...prev, [sid]: remaining[0]?.id ?? null }
        })
        setSecondaryBySession((prev) => {
          const cur = prev[sid]
          if (!cur || !closedSet.has(cur)) return prev
          return { ...prev, [sid]: null }
        })
        if (isCurrent) {
          void loadSessionPaneList(sid)
        }
        return
      }

      if (ev.type === 'pane-reordered') {
        setPanesBySession((prev) => {
          const cur = prev[sid] ?? []
          const byId = new Map(cur.map((p) => [p.id, p]))
          const next: SessionPaneSummary[] = []
          ev.orderedPaneIds.forEach((id, idx) => {
            const p = byId.get(id)
            if (p) next.push({ ...p, order: idx })
          })
          return { ...prev, [sid]: next }
        })
      }
    })
    return () => off()
  }, [rpc, fetchPaneDetail, loadSessionPaneList])

  const setExpanded = useCallback((open: boolean, markManual = true) => {
    const sid = activeSessionIdRef.current
    if (!sid) return
    setExpandedBySession((prev) => ({ ...prev, [sid]: open }))
    if (markManual) {
      setUserCollapsedBySession((prev) => ({ ...prev, [sid]: !open }))
    }
    if (!open) setMaximized(false)
    if (layoutModeRef.current === 'segmented') {
      setSegmentedTabState(open ? 'pane' : 'chat')
    }
    if (open) {
      const pid = primaryRef.current[sid] ?? panesRef.current[sid]?.[0]?.id
      const secId = dualSplitRef.current ? secondaryRef.current[sid] : null
      setUnreadByScopedKey((prev) => {
        const next = { ...prev }
        if (pid) next[makeScopedPaneKey(sid, pid)] = false
        if (secId) next[makeScopedPaneKey(sid, secId)] = false
        return next
      })
    }
  }, [])

  const setSegmentedTab = useCallback((tab: 'chat' | 'pane') => {
    setSegmentedTabState(tab)
    const sid = activeSessionIdRef.current
    if (tab === 'pane' && sid) {
      const pid = primaryRef.current[sid] ?? panesRef.current[sid]?.[0]?.id
      if (pid) {
        setUnreadByScopedKey((prev) => ({ ...prev, [makeScopedPaneKey(sid, pid)]: false }))
      }
    }
  }, [])

  const toggleExpanded = useCallback(() => {
    const sid = activeSessionIdRef.current
    if (!sid) return
    const currentlyVisible = isPaneWorkspaceVisible({
      layoutMode: layoutModeRef.current,
      expanded: Boolean(expandedRef.current[sid]),
      segmentedTab: segmentedTabRef.current,
      maximized: maximizedRef.current,
    })
    setExpanded(!currentlyVisible, true)
  }, [setExpanded])

  const toggleMaximized = useCallback(() => {
    setMaximized((prev) => !prev)
  }, [])

  const toggleDualSplit = useCallback(() => {
    const sid = activeSessionIdRef.current
    setDualSplit((prev) => {
      const next = !prev
      if (next && sid) {
        const list = panesRef.current[sid] ?? []
        const p1 = primaryRef.current[sid] ?? list[0]?.id ?? null
        const p2 = list.find((p) => p.id !== p1)?.id ?? null
        if (p2) setSecondaryBySession((sPrev) => ({ ...sPrev, [sid]: p2 }))
      }
      return next
    })
  }, [])

  // 快捷键 Ctrl+\ (中文输入法兼容) 与 Ctrl+Shift+M
  useEffect(() => {
    if (!active || exiting) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return
      const sid = activeSessionIdRef.current
      if (!sid || (panesRef.current[sid]?.length ?? 0) === 0) return
      if (isTogglePaneShortcut(e)) {
        e.preventDefault()
        toggleExpanded()
        return
      }
      if (isMaximizePaneShortcut(e)) {
        e.preventDefault()
        if (!expandedRef.current[sid]) setExpanded(true, true)
        setMaximized((v) => !v)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, exiting, toggleExpanded, setExpanded])

  const selectPane = useCallback((paneId: string, slot: 'primary' | 'secondary' = 'primary') => {
    const sid = activeSessionIdRef.current
    if (!sid) return
    if (slot === 'secondary') {
      setSecondaryBySession((prev) => ({ ...prev, [sid]: paneId }))
    } else {
      setPrimaryBySession((prev) => ({ ...prev, [sid]: paneId }))
    }
    setUnreadByScopedKey((prev) => ({ ...prev, [makeScopedPaneKey(sid, paneId)]: false }))
    void fetchPaneDetail(sid, paneId)
  }, [fetchPaneDetail])

  const finalizeOpenResult = useCallback(
    async (sid: string, res: SessionPaneOpenResult | null | undefined): Promise<SessionPaneOpenResult> => {
      if (!res) {
        const errRes: SessionPaneOpenResult = {
          ok: false,
          paneRevision: 0,
          errorCode: 'INVALID_PARAMS',
          error: '打开分栏失败，请重试',
        }
        if (activeSessionIdRef.current === sid) showPaneNotice(errRes.error)
        return errRes
      }
      if (!res.ok) {
        if (activeSessionIdRef.current === sid) {
          showPaneNotice(res.error || '无法打开该分栏')
        }
        return res
      }
      clearPaneNotice()
      if (activeSessionIdRef.current !== sid) return res
      await loadSessionPaneList(sid)
      if (activeSessionIdRef.current !== sid) return res
      setPrimaryBySession((prev) => ({ ...prev, [sid]: res.pane.id }))
      setExpandedBySession((prev) => ({ ...prev, [sid]: true }))
      setUserCollapsedBySession((prev) => ({ ...prev, [sid]: false }))
      if (layoutModeRef.current === 'segmented') {
        setSegmentedTabState('pane')
      }
      setUnreadByScopedKey((prev) => ({
        ...prev,
        [makeScopedPaneKey(sid, res.pane.id)]: false,
      }))
      await fetchPaneDetail(sid, res.pane.id)
      return res
    },
    [clearPaneNotice, showPaneNotice, loadSessionPaneList, fetchPaneDetail]
  )

  const openPane = useCallback(
    async (input: SessionPaneOpenInput): Promise<SessionPaneOpenResult> => {
      const sid = activeSessionIdRef.current
      if (!sid) {
        return {
          ok: false,
          paneRevision: 0,
          errorCode: 'INVALID_PARAMS',
          error: '当前无活跃会话',
        }
      }
      try {
        const res = await rpc.invoke<SessionPaneOpenResult>('agent.openSessionPane', sid, input)
        return await finalizeOpenResult(sid, res)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        showPaneNotice(msg)
        return { ok: false, paneRevision: 0, errorCode: 'INVALID_PARAMS', error: msg }
      }
    },
    [rpc, finalizeOpenResult, showPaneNotice]
  )

  const openFilePane = useCallback(
    async (input: SessionPaneOpenFileInput): Promise<SessionPaneOpenResult> => {
      const sid = activeSessionIdRef.current
      if (!sid) {
        return {
          ok: false,
          paneRevision: 0,
          errorCode: 'INVALID_PARAMS',
          error: '当前无活跃会话',
        }
      }
      try {
        const res = await rpc.invoke<SessionPaneOpenResult>('agent.openSessionFilePane', sid, input)
        return await finalizeOpenResult(sid, res)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        showPaneNotice(msg)
        return { ok: false, paneRevision: 0, errorCode: 'INVALID_PARAMS', error: msg }
      }
    },
    [rpc, finalizeOpenResult, showPaneNotice]
  )

  const closePane = useCallback(
    (paneId: string) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      void rpc
        .invoke<SessionPaneCloseResult>('agent.closeSessionPane', sid, paneId)
        .then(() => loadSessionPaneList(sid))
        .catch(() => undefined)
    },
    [rpc, loadSessionPaneList]
  )

  const closeOtherPanes = useCallback(
    (keepPaneId: string) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      const others = (panesRef.current[sid] ?? []).filter((p) => p.id !== keepPaneId)
      if (others.length === 0) return
      void Promise.all(
        others.map((p) => rpc.invoke<SessionPaneCloseResult>('agent.closeSessionPane', sid, p.id))
      )
        .then(() => loadSessionPaneList(sid))
        .catch(() => undefined)
    },
    [rpc, loadSessionPaneList]
  )

  const closeAllPanes = useCallback(() => {
    const sid = activeSessionIdRef.current
    if (!sid) return
    void rpc
      .invoke<SessionPaneCloseResult>('agent.closeAllSessionPanes', sid)
      .then(() => loadSessionPaneList(sid))
      .catch(() => undefined)
  }, [rpc, loadSessionPaneList])

  const restoreClosedPane = useCallback(
    (paneId?: string) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      void rpc
        .invoke<SessionPaneRestoreResult>('agent.restoreSessionPane', sid, paneId)
        .then(async (res) => {
          await loadSessionPaneList(sid)
          if (res?.ok) {
            setPrimaryBySession((prev) => ({ ...prev, [sid]: res.pane.id }))
            setExpandedBySession((prev) => ({ ...prev, [sid]: true }))
            setUserCollapsedBySession((prev) => ({ ...prev, [sid]: false }))
            if (layoutModeRef.current === 'segmented') {
              setSegmentedTabState('pane')
            }
            setUnreadByScopedKey((prev) => ({
              ...prev,
              [makeScopedPaneKey(sid, res.pane.id)]: false,
            }))
            await fetchPaneDetail(sid, res.pane.id)
          }
        })
        .catch(() => undefined)
    },
    [rpc, loadSessionPaneList, fetchPaneDetail]
  )

  const reorderPanes = useCallback(
    (orderedPaneIds: string[]) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      void rpc
        .invoke<SessionPaneReorderResult>('agent.reorderSessionPanes', sid, orderedPaneIds)
        .then((res) => {
          if (res?.ok) {
            setPanesBySession((prev) => ({ ...prev, [sid]: res.panes }))
          }
        })
        .catch(() => undefined)
    },
    [rpc]
  )

  const togglePinPane = useCallback(
    (paneId: string) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      const target = (panesRef.current[sid] ?? []).find((p) => p.id === paneId)
      if (!target) return
      void rpc
        .invoke<SessionPaneSummary | null>('agent.setSessionPanePinned', sid, paneId, !target.pinned)
        .then((updated) => {
          if (!updated) return
          setPanesBySession((prev) => ({
            ...prev,
            [sid]: (prev[sid] ?? []).map((p) => (p.id === paneId ? updated : p)),
          }))
        })
        .catch(() => undefined)
    },
    [rpc]
  )

  const refreshPane = useCallback(
    (paneId: string) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      const key = makeScopedPaneKey(sid, paneId)
      setRefreshingScopedKey(key)
      void rpc
        .invoke<SessionPaneDetail | null>('agent.refreshSessionPane', sid, paneId)
        .then((detail) => {
          if (detail && detail.sessionId === sid) {
            setDetailsByScopedKey((prev) => ({ ...prev, [key]: detail }))
          }
        })
        .catch(() => undefined)
        .finally(() => setRefreshingScopedKey((cur) => (cur === key ? null : cur)))
    },
    [rpc]
  )

  const loadDiffFile = useCallback(
    async (paneId: string, fileIndex: number) => {
      const sid = activeSessionIdRef.current
      if (!sid) return
      const key = makeScopedPaneKey(sid, paneId)
      try {
        const sliced = await rpc.invoke<SessionPaneDetail | null>(
          'agent.getSessionPane',
          sid,
          paneId,
          { fileIndex }
        )
        if (!sliced || sliced.sessionId !== sid || sliced.payload.kind !== 'diff') return
        const loadedFile = sliced.payload.files[fileIndex]
        if (!loadedFile) return
        setDetailsByScopedKey((prev) => {
          const cur = prev[key]
          if (!cur || cur.sessionId !== sid || cur.payload.kind !== 'diff') {
            return { ...prev, [key]: sliced }
          }
          const nextFiles = cur.payload.files.map((f, i) => (i === fileIndex ? loadedFile : f))
          return {
            ...prev,
            [key]: {
              ...cur,
              payload: { ...cur.payload, files: nextFiles },
            },
          }
        })
      } catch {
        // ignore
      }
    },
    [rpc]
  )

  const detailsById = useMemo(
    () => projectSessionScopedMap(detailsByScopedKey, activeSessionId),
    [detailsByScopedKey, activeSessionId]
  )
  const unreadByPaneId = useMemo(
    () => projectSessionScopedMap(unreadByScopedKey, activeSessionId),
    [unreadByScopedKey, activeSessionId]
  )
  const refreshingPaneId = useMemo(() => {
    if (!activeSessionId || !refreshingScopedKey) return null
    const prefix = `${activeSessionId}\0`
    return refreshingScopedKey.startsWith(prefix)
      ? refreshingScopedKey.slice(prefix.length)
      : null
  }, [activeSessionId, refreshingScopedKey])
  const unreadCount = useMemo(
    () => panes.reduce((n, p) => n + (unreadByPaneId[p.id] ? 1 : 0), 0),
    [panes, unreadByPaneId]
  )

  return useMemo(
    () => ({
      panes,
      recentlyClosed,
      detailsById,
      unreadByPaneId,
      primaryPaneId,
      secondaryPaneId,
      dualSplit,
      effectiveDualSplit,
      expanded,
      isWorkspaceVisible,
      maximized,
      unreadCount,
      layoutMode,
      segmentedTab,
      widthRatio,
      refreshingPaneId,
      paneNotice,
      clearPaneNotice,
      setSegmentedTab,
      setWidthRatio,
      toggleExpanded,
      setExpanded,
      toggleMaximized,
      setMaximized,
      toggleDualSplit,
      selectPane,
      openPane,
      openFilePane,
      closePane,
      closeOtherPanes,
      closeAllPanes,
      restoreClosedPane,
      reorderPanes,
      togglePinPane,
      refreshPane,
      loadDiffFile,
    }),
    [
      panes,
      recentlyClosed,
      detailsById,
      unreadByPaneId,
      primaryPaneId,
      secondaryPaneId,
      dualSplit,
      effectiveDualSplit,
      expanded,
      isWorkspaceVisible,
      maximized,
      unreadCount,
      layoutMode,
      segmentedTab,
      widthRatio,
      refreshingPaneId,
      paneNotice,
      clearPaneNotice,
      setSegmentedTab,
      setWidthRatio,
      toggleExpanded,
      setExpanded,
      toggleMaximized,
      setMaximized,
      toggleDualSplit,
      selectPane,
      openPane,
      openFilePane,
      closePane,
      closeOtherPanes,
      closeAllPanes,
      restoreClosedPane,
      reorderPanes,
      togglePinPane,
      refreshPane,
      loadDiffFile,
    ]
  )
}

export interface PaneLauncherMenuProps {
  rpc: AgentPanelRpcLike
  sessionId: string | null
  workspaceRoot?: string
  recentlyClosed: SessionPaneClosedSummary[]
  onOpenPane: (input: SessionPaneOpenInput) => Promise<SessionPaneOpenResult>
  onOpenFilePane: (input: SessionPaneOpenFileInput) => Promise<SessionPaneOpenResult>
  onRestoreClosed: (paneId?: string) => void
  onClose: () => void
}

export const PaneLauncherMenu: React.FC<PaneLauncherMenuProps> = ({
  rpc,
  sessionId,
  workspaceRoot,
  recentlyClosed,
  onOpenPane,
  onOpenFilePane,
  onRestoreClosed,
  onClose,
}) => {
  const { l } = useI18n()
  const [query, setQuery] = useState('')
  const [suggestions, setSuggestions] = useState<AgentFileSuggestionEntry[]>([])
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!sessionId) return
    let cancelled = false
    const timer = setTimeout(() => {
      setLoading(true)
      void rpc
        .invoke<AgentFileSuggestionsResponse>('agent.suggestFiles', {
          sessionId,
          query: query.trim(),
          limit: 12,
          includeFiles: true,
          includeDirectories: false,
        })
        .then((res) => {
          if (cancelled) return
          setSuggestions(Array.isArray(res?.entries) ? res.entries : [])
        })
        .catch(() => {
          if (!cancelled) setSuggestions([])
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, query.trim() ? 140 : 0)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [rpc, sessionId, query])

  const handlePickLocalFile = async () => {
    onClose()
    try {
      const picked = await rpc.invoke<string[]>('agent.pickFiles', workspaceRoot || undefined)
      const first = Array.isArray(picked) ? picked[0] : undefined
      if (first) {
        await onOpenFilePane({ filePath: first })
      }
    } catch {
      // ignore cancelled picker
    }
  }

  const handlePickImages = async () => {
    onClose()
    try {
      const picked = await rpc.invoke<AgentImageAttachmentInput[]>(
        'agent.pickImages',
        workspaceRoot || undefined
      )
      if (!Array.isArray(picked) || picked.length === 0) return
      const valid = picked.filter((it) => typeof it?.dataBase64 === 'string' && it.dataBase64.length > 0)
      if (valid.length === 0) return
      await onOpenPane({
        title: valid.length === 1 ? valid[0].name || l('图片预览', 'Image') : l('图片对比', 'Images'),
        kind: 'image',
        imageMode: valid.length > 1 ? 'gallery' : 'single',
        images: valid.slice(0, 12).map((it) => ({
          source: 'pane-asset',
          dataBase64: it.dataBase64,
          name: it.name || 'image.png',
        })),
      })
    } catch {
      // ignore cancelled picker
    }
  }

  return (
    <div
      data-pane-launcher-menu="true"
      className="w-72 p-1.5 desk-popover flex flex-col gap-1 z-40"
      style={{ background: 'var(--desk-bg-overlay)' }}
    >
      <div className="relative px-1 pt-0.5">
        <Search
          size={12}
          className="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
          style={{ color: 'var(--desk-text-tertiary)' }}
        />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={l('搜索工作区文件…', 'Search workspace files…')}
          className="w-full h-7 pl-7 pr-2 rounded-xs text-[length:var(--desk-fs-xs)] outline-none"
          style={{
            background: 'var(--desk-bg-field-solid)',
            border: '1px solid var(--desk-border)',
            color: 'var(--desk-text-primary)',
          }}
        />
      </div>

      <div className="max-h-40 overflow-y-auto desk-reply-scroll flex flex-col gap-0.5">
        {loading ? (
          <div
            className="px-2 py-1.5 text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {l('检索文件中…', 'Searching…')}
          </div>
        ) : suggestions.length === 0 ? (
          <div
            className="px-2 py-1.5 text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {l('未找到匹配文件', 'No matching files')}
          </div>
        ) : (
          suggestions.map((entry) => (
            <button
              key={entry.path}
              type="button"
              onClick={() => {
                onClose()
                void onOpenFilePane({ filePath: entry.path })
              }}
              className="desk-list-row w-full text-left px-2 py-1 rounded-xs text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
              title={entry.path}
            >
              <FileCode2 size={12} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
              <span className="truncate font-mono flex-1 min-w-0">{entry.path}</span>
            </button>
          ))
        )}
      </div>

      <div className="desk-divider my-0.5" />

      <button
        type="button"
        onClick={() => {
          onClose()
          void onOpenPane({
            paneId: 'git-working-tree',
            title: l('Git 变更', 'Git Diff'),
            kind: 'diff',
            diffSource: 'git',
            gitScope: 'working-tree',
          })
        }}
        className="desk-list-row w-full text-left px-2 py-1.5 rounded-xs text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
      >
        <FileDiff size={12} className="shrink-0" />
        <span>{l('查看 Git 变更（工作区）', 'Open Git Diff (working tree)')}</span>
      </button>

      <button
        type="button"
        onClick={() => {
          onClose()
          void onOpenPane({
            paneId: 'git-staged',
            title: l('Git 暂存', 'Git Staged'),
            kind: 'diff',
            diffSource: 'git',
            gitScope: 'staged',
          })
        }}
        className="desk-list-row w-full text-left px-2 py-1.5 rounded-xs text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
      >
        <FileDiff size={12} className="shrink-0" />
        <span>{l('查看 Git 暂存区', 'Open Git Diff (staged)')}</span>
      </button>

      <button
        type="button"
        onClick={() => void handlePickLocalFile()}
        className="desk-list-row w-full text-left px-2 py-1.5 rounded-xs text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
      >
        <FileText size={12} className="shrink-0" />
        <span>{l('选择本地文件…', 'Choose local file…')}</span>
      </button>

      <button
        type="button"
        onClick={() => void handlePickImages()}
        className="desk-list-row w-full text-left px-2 py-1.5 rounded-xs text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
      >
        <ImageIcon size={12} className="shrink-0" />
        <span>{l('打开图片…', 'Open image…')}</span>
      </button>

      {recentlyClosed.length > 0 && (
        <>
          <div className="desk-divider my-0.5" />
          <div
            className="px-2 py-0.5 text-[length:var(--desk-fs-xs)]"
            style={{ color: 'var(--desk-text-tertiary)' }}
          >
            {l('恢复最近关闭', 'Restore recently closed')}
          </div>
          {recentlyClosed.slice(0, 3).map((rec) => (
            <button
              key={rec.id}
              type="button"
              onClick={() => {
                onClose()
                onRestoreClosed(rec.id)
              }}
              className="desk-list-row w-full text-left px-2 py-1 rounded-xs text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
            >
              <RotateCcw size={11} className="shrink-0" />
              <span className="truncate flex-1">{rec.title}</span>
            </button>
          ))}
        </>
      )}
    </div>
  )
}

export interface SessionPaneWorkspaceProps {
  controller: SessionPanesController
  rpc: AgentPanelRpcLike
  sessionId?: string | null
  workspaceRoot?: string
  containerWidth: number
  onCopyText?: (text: string) => Promise<void> | void
  onPreviewImage?: (img: { url: string; name: string; width?: number; height?: number }) => void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
}

const PaneSlotView: React.FC<{
  summary: SessionPaneSummary
  detail: SessionPaneDetail | undefined
  slotRole: 'primary' | 'secondary'
  rpc: AgentPanelRpcLike
  refreshing: boolean
  onTogglePin: (paneId: string) => void
  onRefreshPane: (paneId: string) => void
  onLoadDiffFile: (paneId: string, fileIndex: number) => Promise<void>
  onCopyText?: (text: string) => Promise<void> | void
  onPreviewImage?: (img: { url: string; name: string; width?: number; height?: number }) => void
  onOpenFile?: (target: ChatFileLinkTarget) => void
  onOpenCodeInPane?: (info: { lang: string; code: string }) => void
}> = React.memo(
  ({
    summary,
    detail,
    slotRole,
    rpc,
    refreshing,
    onTogglePin,
    onRefreshPane,
    onLoadDiffFile,
    onCopyText,
    onPreviewImage,
    onOpenFile,
    onOpenCodeInPane,
  }) => {
    const { l } = useI18n()
    const isUntrusted = summary.trustLevel === 'untrusted-trigger'
    const paneId = summary.id

    const handleRefresh = useCallback(() => {
      onRefreshPane(paneId)
    }, [onRefreshPane, paneId])

    const handleLoadDiffFile = useCallback(
      (idx: number) => onLoadDiffFile(paneId, idx),
      [onLoadDiffFile, paneId]
    )

    return (
      <div
        data-pane-slot={slotRole}
        data-pane-id={summary.id}
        className="flex-1 min-w-[280px] min-h-0 flex flex-col overflow-hidden"
        style={{ background: 'var(--desk-bg-surface)' }}
      >
        <div
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5"
          style={{
            background: 'var(--desk-bg-surface)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {renderKindIcon(summary.kind, 13)}
            <span className="truncate font-medium text-[length:var(--desk-fs-sm)]" title={summary.title}>
              {summary.title}
            </span>
            {isUntrusted && (
              <span
                data-pane-untrusted-badge="true"
                className="desk-chip desk-chip-warning shrink-0 inline-flex items-center gap-1 text-[length:var(--desk-fs-xs)]"
              >
                <AlertTriangle size={10} />
                {l('外部触发源', 'External trigger')}
              </span>
            )}
            {summary.sourceHint && (
              <span
                className="truncate text-[length:var(--desk-fs-xs)] tabular-nums"
                style={{ color: 'var(--desk-text-tertiary)' }}
              >
                {summary.sourceHint}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {slotRole === 'primary' && (
              <button
                type="button"
                onClick={() => onTogglePin(paneId)}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={summary.pinned ? l('取消固定', 'Unpin') : l('固定页签', 'Pin tab')}
                aria-label={summary.pinned ? l('取消固定', 'Unpin') : l('固定页签', 'Pin tab')}
              >
                {summary.pinned ? <PinOff size={12} /> : <Pin size={12} />}
              </button>
            )}
          </div>
        </div>

        {!detail ? (
          <div className="desk-empty flex-1 text-[length:var(--desk-fs-sm)]">
            {l('正在加载分栏内容…', 'Loading pane content…')}
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="desk-empty flex-1 text-[length:var(--desk-fs-sm)]">
                {l('正在初始化视图…', 'Initializing view…')}
              </div>
            }
          >
            {detail.payload.kind === 'markdown' && (
              <LazyMarkdownPaneView
                pane={detail}
                onCopyText={onCopyText}
                onRefreshPane={handleRefresh}
                refreshing={refreshing}
                onOpenFile={onOpenFile}
                onOpenCodeInPane={onOpenCodeInPane}
              />
            )}
            {detail.payload.kind === 'image' && (
              <LazyImagePaneView
                pane={detail}
                rpc={rpc}
                onRefreshPane={handleRefresh}
                refreshing={refreshing}
                onPreviewImage={onPreviewImage}
              />
            )}
            {(detail.payload.kind === 'diff' || detail.payload.kind === 'code') && (
              <LazyDiffCodePaneView
                pane={detail}
                onCopyText={onCopyText}
                onRefreshPane={handleRefresh}
                refreshing={refreshing}
                onLoadDiffFile={handleLoadDiffFile}
              />
            )}
            {detail.payload.kind === 'structured' && (
              <LazyStructuredPaneView pane={detail} onCopyText={onCopyText} />
            )}
          </Suspense>
        )}
      </div>
    )
  }
)

const SessionPaneWorkspaceInner: React.FC<SessionPaneWorkspaceProps> = ({
  controller,
  rpc,
  sessionId = null,
  workspaceRoot,
  containerWidth,
  onCopyText,
  onPreviewImage,
  onOpenFile,
  onOpenCodeInPane,
}) => {
  const { l } = useI18n()
  const {
    panes,
    recentlyClosed,
    detailsById,
    unreadByPaneId,
    primaryPaneId,
    secondaryPaneId,
    effectiveDualSplit,
    expanded,
    maximized,
    layoutMode,
    segmentedTab,
    widthRatio,
    refreshingPaneId,
    setWidthRatio,
    toggleExpanded,
    toggleMaximized,
    toggleDualSplit,
    selectPane,
    openPane,
    openFilePane,
    closePane,
    closeOtherPanes,
    closeAllPanes,
    restoreClosedPane,
    reorderPanes,
    togglePinPane,
    refreshPane,
    loadDiffFile,
  } = controller

  const [moreOpen, setMoreOpen] = useState(false)
  const [launcherOpen, setLauncherOpen] = useState(false)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const [resizing, setResizing] = useState(false)
  const moreRef = useRef<HTMLDivElement>(null)
  const launcherRef = useRef<HTMLDivElement>(null)
  const asideRef = useRef<HTMLElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    if (!moreOpen) return
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [moreOpen])

  useEffect(() => {
    if (!launcherOpen) return
    const onDown = (e: MouseEvent) => {
      if (launcherRef.current && !launcherRef.current.contains(e.target as Node)) {
        setLauncherOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [launcherOpen])

  if (panes.length === 0) return null
  const isVisible =
    maximized || (layoutMode === 'segmented' ? segmentedTab === 'pane' : expanded)
  if (!isVisible) return null

  const primarySummary = panes.find((p) => p.id === primaryPaneId) ?? panes[0]
  const secondarySummary =
    effectiveDualSplit
      ? (panes.find((p) => p.id === secondaryPaneId && p.id !== primarySummary.id) ??
        panes.find((p) => p.id !== primarySummary.id) ??
        null)
      : null

  const panelWidthPx = clampPaneWidthPx(containerWidth, widthRatio)
  const canDual = canUseDualPaneSplit(containerWidth) && panes.length >= 2

  const handleStartResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || layoutMode !== 'split' || maximized) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragCleanupRef.current?.()
    setResizing(true)
    const startX = e.clientX
    const startW = panelWidthPx
    let latestRatio = widthRatio
    let rafId: number | null = null
    let pendingPx: number | null = null

    const flushWidthDom = () => {
      rafId = null
      if (pendingPx !== null && asideRef.current) {
        asideRef.current.style.width = `${pendingPx}px`
        pendingPx = null
      }
    }

    const onMove = (ev: PointerEvent) => {
      if (containerWidth <= 0) return
      const nextW = startW - (ev.clientX - startX)
      const nextRatio = Math.max(0.2, Math.min(PANE_LAYOUT_BREAKPOINTS.maxPaneWidthRatio, nextW / containerWidth))
      latestRatio = nextRatio
      const clampedPx = clampPaneWidthPx(containerWidth, nextRatio)
      if (typeof requestAnimationFrame !== 'function') {
        if (asideRef.current) asideRef.current.style.width = `${clampedPx}px`
        return
      }
      pendingPx = clampedPx
      if (rafId === null) {
        rafId = requestAnimationFrame(flushWidthDom)
      }
    }

    const cleanup = (commit: boolean) => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
        rafId = null
      }
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      if (dragCleanupRef.current === unmountCleanup) dragCleanupRef.current = null
      setResizing(false)
      if (commit && latestRatio !== widthRatio) {
        setWidthRatio(latestRatio)
      }
    }

    const onUp = () => cleanup(true)
    const unmountCleanup = () => cleanup(false)
    dragCleanupRef.current = unmountCleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  const handleDropTab = (targetId: string) => {
    if (!draggingId || draggingId === targetId) {
      setDraggingId(null)
      setDragOverId(null)
      return
    }
    const ids = panes.map((p) => p.id)
    const fromIdx = ids.indexOf(draggingId)
    const toIdx = ids.indexOf(targetId)
    if (fromIdx >= 0 && toIdx >= 0) {
      const next = [...ids]
      const [moved] = next.splice(fromIdx, 1)
      next.splice(toIdx, 0, moved)
      reorderPanes(next)
    }
    setDraggingId(null)
    setDragOverId(null)
  }

  const renderSlot = (summary: SessionPaneSummary, slotRole: 'primary' | 'secondary') => {
    const detail = detailsById[summary.id]
    const isUntrusted = summary.trustLevel === 'untrusted-trigger'

    return (
      <div
        key={`${slotRole}-${summary.id}`}
        data-pane-slot={slotRole}
        data-pane-id={summary.id}
        className="flex-1 min-w-[280px] min-h-0 flex flex-col overflow-hidden"
        style={{ background: 'var(--desk-bg-surface)' }}
      >
        <div
          className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5"
          style={{
            background: 'var(--desk-bg-surface)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {renderKindIcon(summary.kind, 13)}
            <span className="truncate font-medium text-[length:var(--desk-fs-sm)]" title={summary.title}>
              {summary.title}
            </span>
            {isUntrusted && (
              <span
                data-pane-untrusted-badge="true"
                className="desk-chip desk-chip-warning shrink-0 inline-flex items-center gap-1 text-[length:var(--desk-fs-xs)]"
              >
                <AlertTriangle size={10} />
                {l('外部触发源', 'External trigger')}
              </span>
            )}
            {summary.sourceHint && (
              <span
                className="truncate text-[length:var(--desk-fs-xs)] tabular-nums"
                style={{ color: 'var(--desk-text-tertiary)' }}
              >
                {summary.sourceHint}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {slotRole === 'primary' && (
              <button
                type="button"
                onClick={() => togglePinPane(summary.id)}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={summary.pinned ? l('取消固定', 'Unpin') : l('固定页签', 'Pin tab')}
                aria-label={summary.pinned ? l('取消固定', 'Unpin') : l('固定页签', 'Pin tab')}
              >
                {summary.pinned ? <PinOff size={12} /> : <Pin size={12} />}
              </button>
            )}
          </div>
        </div>

        {!detail ? (
          <div className="desk-empty flex-1 text-[length:var(--desk-fs-sm)]">
            {l('正在加载分栏内容…', 'Loading pane content…')}
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="desk-empty flex-1 text-[length:var(--desk-fs-sm)]">
                {l('正在初始化视图…', 'Initializing view…')}
              </div>
            }
          >
            {detail.payload.kind === 'markdown' && (
              <LazyMarkdownPaneView
                pane={detail}
                onCopyText={onCopyText}
                onRefreshPane={() => refreshPane(detail.id)}
                refreshing={refreshingPaneId === detail.id}
                onOpenFile={onOpenFile}
              />
            )}
            {detail.payload.kind === 'image' && (
              <LazyImagePaneView
                pane={detail}
                rpc={rpc}
                onRefreshPane={() => refreshPane(detail.id)}
                refreshing={refreshingPaneId === detail.id}
                onPreviewImage={onPreviewImage}
              />
            )}
            {(detail.payload.kind === 'diff' || detail.payload.kind === 'code') && (
              <LazyDiffCodePaneView
                pane={detail}
                onCopyText={onCopyText}
                onRefreshPane={() => refreshPane(detail.id)}
                refreshing={refreshingPaneId === detail.id}
                onLoadDiffFile={(idx) => loadDiffFile(detail.id, idx)}
              />
            )}
            {detail.payload.kind === 'structured' && (
              <LazyStructuredPaneView pane={detail} onCopyText={onCopyText} />
            )}
          </Suspense>
        )}
      </div>
    )
  }

  const isDrawer = layoutMode === 'drawer' && !maximized
  const containerClass = maximized
    ? 'absolute inset-0 z-30 flex flex-col min-h-0'
    : isDrawer
      ? 'absolute top-0 right-0 bottom-0 z-30 flex flex-col min-h-0 desk-popover rounded-none'
      : layoutMode === 'segmented'
        ? 'flex-1 min-w-0 min-h-0 flex flex-col'
        : 'shrink-0 min-h-0 flex flex-col relative'

  const containerStyle: React.CSSProperties = maximized
    ? { background: 'var(--desk-bg-surface)' }
    : isDrawer
      ? {
          width: `min(88%, ${Math.max(PANE_LAYOUT_BREAKPOINTS.minPaneWidthPx, panelWidthPx)}px)`,
          borderLeft: '1px solid var(--desk-border)',
          background: 'var(--desk-bg-surface)',
        }
      : layoutMode === 'segmented'
        ? { background: 'var(--desk-bg-surface)' }
        : {
            width: `${panelWidthPx}px`,
            borderLeft: '1px solid var(--desk-separator)',
            background: 'var(--desk-bg-surface)',
          }

  return (
    <>
      {isDrawer && (
        <div
          aria-hidden="true"
          onClick={toggleExpanded}
          className="absolute inset-0 z-20 desk-scrim"
        />
      )}

      {layoutMode === 'split' && !maximized && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={l('调整分栏宽度', 'Resize pane width')}
          onPointerDown={handleStartResize}
          className="w-1.5 -mx-0.5 shrink-0 z-10 cursor-col-resize relative flex items-center justify-center group"
        >
          <div
            className="h-full"
            style={{
              width: resizing ? '2px' : '1px',
              background: resizing ? 'var(--desk-border-active)' : 'var(--desk-separator)',
            }}
          />
        </div>
      )}

      <aside
        ref={asideRef}
        data-session-pane-workspace="true"
        data-pane-layout={maximized ? 'maximized' : layoutMode}
        className={containerClass}
        style={containerStyle}
      >
        {/* 顶部分栏页签条 */}
        <div
          className="h-10 shrink-0 flex items-center gap-1 px-2"
          style={{
            background: 'var(--desk-bg-sunken)',
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto no-scrollbar">
            {panes.map((p) => {
              const activePrimary = p.id === primarySummary.id
              const activeSecondary = Boolean(secondarySummary && p.id === secondarySummary.id)
              const isUntrusted = p.trustLevel === 'untrusted-trigger'
              return (
                <div
                  key={p.id}
                  draggable
                  onDragStart={() => setDraggingId(p.id)}
                  onDragOver={(e) => {
                    e.preventDefault()
                    if (dragOverId !== p.id) setDragOverId(p.id)
                  }}
                  onDragLeave={() => {
                    if (dragOverId === p.id) setDragOverId(null)
                  }}
                  onDrop={() => handleDropTab(p.id)}
                  onDragEnd={() => {
                    setDraggingId(null)
                    setDragOverId(null)
                  }}
                  onClick={() => selectPane(p.id, 'primary')}
                  className="group h-7 max-w-[180px] shrink-0 flex items-center gap-1.5 px-2 rounded-sm cursor-pointer text-[length:var(--desk-fs-xs)]"
                  style={{
                    background: activePrimary
                      ? 'var(--desk-bg-surface)'
                      : activeSecondary
                        ? 'var(--desk-bg-control)'
                        : 'transparent',
                    border:
                      dragOverId === p.id
                        ? '1px solid var(--desk-border-active)'
                        : activePrimary
                          ? '1px solid var(--desk-border)'
                          : '1px solid transparent',
                    color: activePrimary ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                  }}
                  title={p.title}
                >
                  {renderKindIcon(p.kind, 12)}
                  {p.pinned && <Pin size={10} className="shrink-0 opacity-70" />}
                  <span className="truncate flex-1 min-w-0">{p.title}</span>
                  {(Boolean(unreadByPaneId[p.id]) || p.status === 'streaming') && (
                    <span
                      data-pane-tab-dot="true"
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{
                        background: isUntrusted ? 'var(--desk-warning)' : 'var(--desk-info)',
                      }}
                    />
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation()
                      closePane(p.id)
                    }}
                    aria-label={l('关闭分栏', 'Close pane')}
                    className="w-4 h-4 rounded-xs flex items-center justify-center shrink-0 opacity-60 hover:opacity-100 cursor-pointer"
                  >
                    <X size={11} />
                  </button>
                </div>
              )
            })}
          </div>

          {/* 动作按钮组 */}
          <div className="flex items-center gap-0.5 shrink-0">
            <div className="relative" ref={launcherRef}>
              <button
                type="button"
                data-pane-tabbar-add="true"
                onClick={() => setLauncherOpen((v) => !v)}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={l('打开文件 / Git Diff / 图片', 'Open file / Git Diff / image')}
                aria-label={l('打开新分栏', 'Open new pane')}
              >
                <Plus size={13} />
              </button>
              {launcherOpen && (
                <div className="absolute right-0 top-full mt-1 z-40">
                  <PaneLauncherMenu
                    rpc={rpc}
                    sessionId={sessionId}
                    workspaceRoot={workspaceRoot}
                    recentlyClosed={recentlyClosed}
                    onOpenPane={openPane}
                    onOpenFilePane={openFilePane}
                    onRestoreClosed={restoreClosedPane}
                    onClose={() => setLauncherOpen(false)}
                  />
                </div>
              )}
            </div>
            {canDual && (
              <button
                type="button"
                onClick={toggleDualSplit}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={l('并排对比双分栏', 'Toggle dual split')}
                aria-label={l('并排对比双分栏', 'Toggle dual split')}
                style={
                  effectiveDualSplit
                    ? { background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }
                    : undefined
                }
              >
                <Columns2 size={13} />
              </button>
            )}

            <button
              type="button"
              onClick={toggleMaximized}
              className="desk-icon-btn desk-icon-btn-sm desk-pressable"
              title={
                maximized
                  ? l('还原 (Ctrl+Shift+M / Esc)', 'Restore (Ctrl+Shift+M / Esc)')
                  : l('最大化 (Ctrl+Shift+M)', 'Maximize (Ctrl+Shift+M)')
              }
              aria-label={maximized ? l('还原分栏', 'Restore pane') : l('最大化分栏', 'Maximize pane')}
            >
              {maximized ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>

            <div className="relative" ref={moreRef}>
              <button
                type="button"
                onClick={() => setMoreOpen((v) => !v)}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={l('更多操作', 'More actions')}
                aria-label={l('更多操作', 'More actions')}
              >
                <MoreHorizontal size={13} />
              </button>
              {moreOpen && (
                <div
                  className="absolute right-0 top-full mt-1 w-48 p-1 desk-popover flex flex-col gap-0.5 z-40"
                >
                  {panes.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false)
                        closeOtherPanes(primarySummary.id)
                      }}
                      className="desk-list-row w-full text-left px-2 py-1.5 rounded-sm text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
                    >
                      <X size={12} />
                      <span>{l('关闭其他分栏', 'Close other panes')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMoreOpen(false)
                      closeAllPanes()
                    }}
                    className="desk-list-row w-full text-left px-2 py-1.5 rounded-sm text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
                    style={{ color: 'var(--desk-danger)' }}
                  >
                    <Trash2 size={12} />
                    <span>{l('全部关闭', 'Close all panes')}</span>
                  </button>
                  {recentlyClosed.length > 0 && (
                    <>
                      <div className="desk-divider my-0.5" />
                      <div
                        className="px-2 py-1 text-[length:var(--desk-fs-xs)]"
                        style={{ color: 'var(--desk-text-tertiary)' }}
                      >
                        {l('恢复最近关闭', 'Restore recently closed')}
                      </div>
                      {recentlyClosed.map((rec) => (
                        <button
                          key={rec.id}
                          type="button"
                          onClick={() => {
                            setMoreOpen(false)
                            restoreClosedPane(rec.id)
                          }}
                          className="desk-list-row w-full text-left px-2 py-1.5 rounded-sm text-[length:var(--desk-fs-xs)] flex items-center gap-2 cursor-pointer"
                        >
                          <RotateCcw size={11} className="shrink-0" />
                          <span className="truncate flex-1">{rec.title}</span>
                        </button>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            {layoutMode !== 'segmented' && (
              <button
                type="button"
                onClick={toggleExpanded}
                className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                title={l('收起分栏 (Ctrl+\\)', 'Collapse panes (Ctrl+\\)')}
                aria-label={l('收起分栏', 'Collapse panes')}
              >
                <PanelRightClose size={13} />
              </button>
            )}
          </div>
        </div>

        {/* 内容展示槽（单槽 或 双槽并排对比） */}
        <div className="flex-1 min-h-0 min-w-0 flex overflow-hidden">
          <PaneSlotView
            key={`primary-${primarySummary.id}`}
            summary={primarySummary}
            detail={detailsById[primarySummary.id]}
            slotRole="primary"
            rpc={rpc}
            refreshing={refreshingPaneId === primarySummary.id}
            onTogglePin={togglePinPane}
            onRefreshPane={refreshPane}
            onLoadDiffFile={loadDiffFile}
            onCopyText={onCopyText}
            onPreviewImage={onPreviewImage}
            onOpenFile={onOpenFile}
            onOpenCodeInPane={onOpenCodeInPane}
          />
          {secondarySummary && (
            <>
              <div className="w-px shrink-0" style={{ background: 'var(--desk-separator)' }} />
              <PaneSlotView
                key={`secondary-${secondarySummary.id}`}
                summary={secondarySummary}
                detail={detailsById[secondarySummary.id]}
                slotRole="secondary"
                rpc={rpc}
                refreshing={refreshingPaneId === secondarySummary.id}
                onTogglePin={togglePinPane}
                onRefreshPane={refreshPane}
                onLoadDiffFile={loadDiffFile}
                onCopyText={onCopyText}
                onPreviewImage={onPreviewImage}
                onOpenFile={onOpenFile}
                onOpenCodeInPane={onOpenCodeInPane}
              />
            </>
          )}
        </div>
      </aside>
    </>
  )
}

export const SessionPaneWorkspace = React.memo(SessionPaneWorkspaceInner)
export default SessionPaneWorkspace
