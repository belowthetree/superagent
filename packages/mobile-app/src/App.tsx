import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Bell, FolderKanban, Route, Server } from 'lucide-react'
import {
  normalizeTimelineSessionState,
  type TimelineSessionState,
} from '@superagent/remote-client'
import type { ThemeMode } from '@superagent/shared'
import { HostManager, type HostManagerSnapshot } from './lib/host-manager'
import {
  minimizeApp,
  parseDeepLink,
  resolveMobileBackAction,
  subscribeAppLifecycle,
  syncNativeWindowInsets,
} from './lib/native-bridge'
import { applyMobileTheme } from './theme'
import { ActivityTab } from './components/ActivityTab'
import { ChatScreen } from './components/ChatScreen'
import { MobileErrorBoundary } from './components/ErrorBoundary'
import { HostsTab } from './components/HostsTab'
import { QrScannerModal } from './components/QrScannerModal'
import { RouterDetailScreen } from './components/RouterDetailScreen'
import { RoutersTab } from './components/RoutersTab'
import { WorkspacesTab } from './components/WorkspacesTab'

type MainTab = 'workspaces' | 'routers' | 'activity' | 'hosts'

export const App: React.FC = () => {
  const managerRef = useRef<HostManager | null>(null)
  if (!managerRef.current) {
    managerRef.current = new HostManager()
  }
  const manager = managerRef.current

  const [snap, setSnap] = useState<HostManagerSnapshot>(() => manager.getSnapshot())
  const [tab, setTab] = useState<MainTab>('workspaces')
  const [activeChatSessionId, setActiveChatSessionId] = useState<string | null>(null)
  const [activeRouterId, setActiveRouterId] = useState<string | null>(null)
  const [activeTimeline, setActiveTimeline] = useState<TimelineSessionState | null>(null)
  const [pairModalOpen, setPairModalOpen] = useState(false)
  const [pairInitialUri, setPairInitialUri] = useState('')
  const [paneDrawerOpen, setPaneDrawerOpen] = useState(false)
  const [paneImagePreviewOpen, setPaneImagePreviewOpen] = useState(false)
  const [themeMode, setThemeMode] = useState<ThemeMode>('system')
  const backStateRef = useRef({
    pairModalOpen,
    paneImagePreviewOpen,
    paneDrawerOpen,
    activeChatSessionId,
    activeRouterId,
  })
  backStateRef.current = {
    pairModalOpen,
    paneImagePreviewOpen,
    paneDrawerOpen,
    activeChatSessionId,
    activeRouterId,
  }

  useEffect(() => {
    const apply = () => {
      applyMobileTheme(themeMode)
    }
    apply()
    if (themeMode !== 'system' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [themeMode])

  useEffect(() => {
    const unsubSnap = manager.subscribe(setSnap)
    void manager.init()
    void syncNativeWindowInsets()
    return () => {
      unsubSnap()
    }
  }, [manager])

  useEffect(() => {
    return manager.subscribeTimeline((sid, state) => {
      if (sid === activeChatSessionId) setActiveTimeline(state)
    })
  }, [manager, activeChatSessionId])

  useEffect(() => {
    manager.setViewingSession(activeChatSessionId)
    setPaneDrawerOpen(false)
    setPaneImagePreviewOpen(false)
    if (!activeChatSessionId) {
      setActiveTimeline(null)
      return
    }
    const existing = manager.client.timeline.getSession(activeChatSessionId)
    if (existing) {
      setActiveTimeline(existing)
      return
    }
    setActiveTimeline(null)
    const hostId = manager.getSnapshot().activeHostId
    if (!hostId) return
    let cancelled = false
    const targetSessionId = activeChatSessionId
    void manager.storage
      .getCachedTimeline(hostId, targetSessionId)
      .then((cached) => {
        if (cancelled || !cached) return
        if (manager.client.timeline.getSession(targetSessionId)) return
        const normalized = normalizeTimelineSessionState(cached, targetSessionId)
        if (!normalized) return
        manager.client.timeline.hydrate(targetSessionId, normalized)
        setActiveTimeline(normalized)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [manager, activeChatSessionId])

  useEffect(() => {
    return subscribeAppLifecycle({
      onForeground: () => {
        void manager.notifyForeground()
      },
      onBackground: () => {
        manager.setAppBackground(true)
      },
      onNetworkChange: (type) => {
        void manager.notifyNetworkChange(type)
      },
      onDeepLink: (rawUrl) => {
        const parsed = parseDeepLink(rawUrl)
        if (!parsed) return
        if (parsed.kind === 'pair') {
          setPairInitialUri(parsed.uri)
          setPairModalOpen(true)
        } else if (parsed.kind === 'session') {
          if (parsed.hostId && parsed.hostId !== manager.getSnapshot().activeHostId) {
            void manager.connectHost(parsed.hostId).then(() => {
              setActiveChatSessionId(parsed.sessionId)
            }).catch(() => undefined)
          } else {
            setActiveChatSessionId(parsed.sessionId)
          }
        }
      },
      onBackButton: () => {
        const action = resolveMobileBackAction(backStateRef.current)
        if (action === 'close-pair-modal') setPairModalOpen(false)
        else if (action === 'close-pane-image-preview') setPaneImagePreviewOpen(false)
        else if (action === 'close-pane-drawer') setPaneDrawerOpen(false)
        else if (action === 'exit-chat') setActiveChatSessionId(null)
        else if (action === 'exit-router') setActiveRouterId(null)
        else void minimizeApp()
      },
    })
  }, [manager])

  const connected = snap.status.state === 'connected'
  const badgeCount = useMemo(() => {
    const d = snap.directory
    if (!d) return 0
    return (
      d.pendingApprovals.length +
      d.pendingQuestions.length +
      (d.notifications?.unreadCount ?? 0)
    )
  }, [snap.directory])

  const invoke = useCallback(
    <T = unknown>(method: string, params?: unknown) => manager.client.invoke<T>(method, params),
    [manager]
  )

  const handleCreateSession = useCallback(
    async (workspaceId?: string) => {
      const created = await manager.client.invoke<{ id: string }>('agent.createSession', {
        ...(workspaceId ? { workspaceId } : {}),
      })
      if (created?.id) {
        await manager.client.fetchDirectory().catch(() => undefined)
        setActiveChatSessionId(created.id)
      }
    },
    [manager]
  )

  const handleSendToRouter = useCallback(
    async (routerId: string, prompt: string) => {
      const entry = snap.directory?.routers.find((r) => r.summary.id === routerId)
      const targetSession = entry?.primarySession?.id
      if (targetSession) {
        await manager.client.sendMessage({ sessionId: targetSession, prompt })
        setActiveRouterId(null)
        setActiveChatSessionId(targetSession)
      }
    },
    [manager, snap.directory]
  )

  const handleBackFromChat = useCallback(() => setActiveChatSessionId(null), [])
  const handleSelectSession = useCallback((sid: string) => setActiveChatSessionId(sid), [])
  const handleSubscribeTimeline = useCallback(
    (sid: string) => manager.client.subscribeTimeline(sid, { limit: 20 }),
    [manager]
  )
  const handleUnsubscribeTimeline = useCallback(
    (sid: string) => manager.client.unsubscribeTimeline(sid),
    [manager]
  )
  const handleFetchOlder = useCallback(async (sid: string, beforeMessageId: string) => {
    await manager.client.fetchTimeline({ sessionId: sid, beforeMessageId })
  }, [manager])
  const handleSendMessage = useCallback(
    (params: Parameters<typeof manager.client.sendMessage>[0]) => manager.client.sendMessage(params),
    [manager]
  )
  const handleCancelRun = useCallback((runId: string) => manager.client.cancelRun(runId), [manager])
  const handleSendQueuedNow = useCallback(
    (sid: string, runId: string) => manager.client.sendQueuedNow(sid, runId),
    [manager]
  )
  const handleEditQueuedMessage = useCallback(
    (sid: string, runId: string) =>
      manager.client.editQueuedMessage<{ prompt?: string }>(sid, runId),
    [manager]
  )
  const handleCancelQueuedMessage = useCallback(
    (sid: string, runId: string) => manager.client.cancelQueuedMessage(sid, runId),
    [manager]
  )
  const handleRefreshDirectory = useCallback(() => manager.client.fetchDirectory(), [manager])
  const handleRefreshTimeline = useCallback(
    (sid: string) => manager.client.fetchTimeline({ sessionId: sid, useCursor: false }),
    [manager]
  )
  const handleRespondApproval = useCallback(
    async (
      id: string,
      decision: Parameters<typeof manager.client.respondApproval>[1]
    ) => {
      await manager.client.respondApproval(id, decision)
    },
    [manager]
  )
  const handleRespondQuestion = useCallback(
    async (
      id: string,
      response: Parameters<typeof manager.client.respondQuestion>[1]
    ) => {
      await manager.client.respondQuestion(id, response)
    },
    [manager]
  )
  const handleMarkRead = useCallback(async (sid: string) => {
    await manager.client.markSessionRead(sid)
  }, [manager])
  const handleSubscribePaneEvent = useCallback(
    (listener: Parameters<typeof manager.client.onPaneEvent>[0]) =>
      manager.client.onPaneEvent(listener),
    [manager]
  )

  return (
    <MobileErrorBoundary variant="screen" title="界面发生异常">
    <div className="w-full h-full flex flex-col overflow-hidden" style={{ background: 'var(--desk-bg-solid)' }}>
      {/* Full-screen ChatScreen */}
      {activeChatSessionId ? (
        <MobileErrorBoundary
          variant="screen"
          resetKey={activeChatSessionId}
          title="会话页面渲染异常"
          onBack={handleBackFromChat}
        >
        <ChatScreen
          sessionId={activeChatSessionId}
          snapshot={snap.directory}
          timeline={activeTimeline?.sessionId === activeChatSessionId ? activeTimeline : null}
          invoke={invoke}
          onBack={handleBackFromChat}
          onSelectSession={handleSelectSession}
          onSubscribeTimeline={handleSubscribeTimeline}
          onUnsubscribeTimeline={handleUnsubscribeTimeline}
          onFetchOlder={handleFetchOlder}
          onSendMessage={handleSendMessage}
          onCancelRun={handleCancelRun}
          onSendQueuedNow={handleSendQueuedNow}
          onEditQueuedMessage={handleEditQueuedMessage}
          onCancelQueuedMessage={handleCancelQueuedMessage}
          onRefreshDirectory={handleRefreshDirectory}
          onRefreshTimeline={handleRefreshTimeline}
          onRespondApproval={handleRespondApproval}
          onRespondQuestion={handleRespondQuestion}
          onMarkRead={handleMarkRead}
          paneDrawerOpen={paneDrawerOpen}
          onPaneDrawerOpenChange={setPaneDrawerOpen}
          paneImagePreviewOpen={paneImagePreviewOpen}
          onPaneImagePreviewOpenChange={setPaneImagePreviewOpen}
          onSubscribePaneEvent={handleSubscribePaneEvent}
        />
        </MobileErrorBoundary>
      ) : activeRouterId ? (
        <MobileErrorBoundary
          variant="screen"
          resetKey={activeRouterId}
          title="路由页面渲染异常"
          onBack={() => setActiveRouterId(null)}
        >
        <RouterDetailScreen
          routerId={activeRouterId}
          snapshot={snap.directory}
          invoke={invoke}
          onBack={() => setActiveRouterId(null)}
          onSelectRouter={(rid) => setActiveRouterId(rid)}
          onRefreshDirectory={handleRefreshDirectory}
          onOpenSession={(sid) => setActiveChatSessionId(sid)}
          onSendToRouter={handleSendToRouter}
        />
        </MobileErrorBoundary>
      ) : (
        <>
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {tab === 'workspaces' && (
              <WorkspacesTab
                snapshot={snap.directory}
                permissions={snap.status.permissions}
                connected={connected}
                onOpenSession={(sid) => setActiveChatSessionId(sid)}
                onCreateSession={handleCreateSession}
                onPinGroup={async (targetId, pinned) => {
                  await invoke('agent.pinSessionGroup', { targetId, pinned })
                }}
                onRenameGroup={async (targetId, title) => {
                  await invoke('agent.renameSessionGroup', { targetId, title })
                }}
                onMoveGroup={async (targetId, workspaceId) => {
                  await invoke('agent.moveSessionGroupToWorkspace', { targetId, workspaceId })
                }}
                onArchiveGroup={async (targetId, archived) => {
                  await invoke('agent.archiveSessionGroup', { targetId, archived })
                }}
                onDeleteGroup={async (targetId) => {
                  await invoke('agent.deleteSessionGroup', { targetId })
                }}
              />
            )}
            {tab === 'routers' && (
              <RoutersTab
                snapshot={snap.directory}
                connected={connected}
                onSelectRouter={(rid) => setActiveRouterId(rid)}
              />
            )}
            {tab === 'activity' && (
              <ActivityTab
                snapshot={snap.directory}
                onRespondApproval={async (id, decision) => {
                  await manager.client.respondApproval(id, decision)
                }}
                onRespondQuestion={async (id, response) => {
                  await manager.client.respondQuestion(id, response)
                }}
                onDismissNotification={async (id) => {
                  await invoke('notifications.dismiss', { id })
                }}
                onDismissAllNotifications={async () => {
                  await invoke('notifications.dismissAll', {})
                }}
                onClearHistory={async () => {
                  await invoke('notifications.clearHistory', {})
                }}
                onTriggerNotificationAction={(nid, aid) =>
                  manager.client.triggerNotificationAction(nid, aid)
                }
                onOpenSession={(sid) => setActiveChatSessionId(sid)}
                onOpenRouter={(rid) => setActiveRouterId(rid)}
              />
            )}
            {tab === 'hosts' && (
              <HostsTab
                hosts={snap.hosts}
                activeHostId={snap.activeHostId}
                status={snap.status}
                themeMode={themeMode}
                keepAliveEnabled={snap.keepAliveEnabled}
                notificationsEnabled={snap.notificationsEnabled}
                hardwareKeystore={manager.storage.usingHardwareKeystore}
                onOpenPairModal={() => {
                  setPairInitialUri('')
                  setPairModalOpen(true)
                }}
                onSelectHost={(hid) => manager.connectHost(hid)}
                onRemoveHost={(hid) => manager.removeHost(hid)}
                onChangeTheme={setThemeMode}
                onToggleKeepAlive={(en) => manager.setKeepAliveEnabled(en)}
                onToggleNotifications={(en) => manager.setNotificationsEnabled(en)}
                invoke={invoke}
                exportDiagnostics={() => manager.exportSanitizedDiagnostics()}
              />
            )}
          </div>

          {/* 4-tab bottom navigation bar */}
          <nav className="m-tabbar grid grid-cols-4 shrink-0 safe-x safe-bottom pt-1.5">
            {([
              { id: 'workspaces', label: '工作区', icon: FolderKanban },
              { id: 'routers', label: '路由', icon: Route },
              { id: 'activity', label: '动态', icon: Bell, badge: badgeCount },
              { id: 'hosts', label: '主机', icon: Server },
            ] as const).map((item) => {
              const Icon = item.icon
              const active = tab === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  data-active={active}
                  className="m-tabbar-item relative flex flex-col items-center justify-center gap-0.5 py-2 text-[length:var(--desk-fs-xs)] active:bg-[var(--desk-bg-active)]!"
                >
                  <div className="relative">
                    <Icon size={19} />
                    {'badge' in item && item.badge > 0 && (
                      <span
                        className="absolute -top-1.5 -right-2.5 min-w-[16px] h-[16px] px-1 rounded-full text-[length:var(--desk-fs-xs)] font-bold flex items-center justify-center"
                        style={{ background: 'var(--desk-danger)', color: 'var(--desk-text-on-accent)' }}
                      >
                        {item.badge > 99 ? '99+' : item.badge}
                      </span>
                    )}
                  </div>
                  <span>{item.label}</span>
                </button>
              )
            })}
          </nav>
        </>
      )}

      <QrScannerModal
        open={pairModalOpen}
        initialUri={pairInitialUri}
        onClose={() => setPairModalOpen(false)}
        onPair={async (uri, deviceName) => {
          await manager.pairFromUri(uri, deviceName)
          setTab('workspaces')
        }}
      />
    </div>
    </MobileErrorBoundary>
  )
}
