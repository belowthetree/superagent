import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Bell, FolderKanban, Route, Server } from 'lucide-react'
import type { TimelineSessionState } from '@superagent/remote-client'
import type { ThemeMode } from '@superagent/shared'
import { HostManager, type HostManagerSnapshot } from './lib/host-manager'
import { parseDeepLink, subscribeAppLifecycle } from './lib/native-bridge'
import { ActivityTab } from './components/ActivityTab'
import { ChatScreen } from './components/ChatScreen'
import { HostsTab } from './components/HostsTab'
import { QrScannerModal } from './components/QrScannerModal'
import { RouterDetailScreen } from './components/RouterDetailScreen'
import { RoutersTab } from './components/RoutersTab'
import { WorkspacesTab } from './components/WorkspacesTab'

type MainTab = 'workspaces' | 'routers' | 'activity' | 'hosts'

function resolveEffectiveMobileTheme(mode: ThemeMode): 'glass-light' | 'glass-dark' {
  if (mode === 'light') return 'glass-light'
  if (mode === 'dark') return 'glass-dark'
  const prefersDark =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: dark)').matches
  return prefersDark ? 'glass-dark' : 'glass-light'
}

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
  const [themeMode, setThemeMode] = useState<ThemeMode>('system')

  useEffect(() => {
    const apply = () => {
      document.documentElement.dataset.mobileTheme = resolveEffectiveMobileTheme(themeMode)
    }
    apply()
    if (themeMode !== 'system' || !window.matchMedia) return
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    mq.addEventListener('change', apply)
    return () => mq.removeEventListener('change', apply)
  }, [themeMode])

  useEffect(() => {
    const unsubSnap = manager.subscribe(setSnap)
    const unsubTl = manager.subscribeTimeline((sid, state) => {
      if (sid === activeChatSessionId) setActiveTimeline(state)
    })
    void manager.init()
    return () => {
      unsubSnap()
      unsubTl()
    }
  }, [manager, activeChatSessionId])

  useEffect(() => {
    manager.setViewingSession(activeChatSessionId)
    if (activeChatSessionId) {
      setActiveTimeline(manager.client.timeline.getSession(activeChatSessionId))
    } else {
      setActiveTimeline(null)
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

  return (
    <div className="w-full h-full flex flex-col overflow-hidden" style={{ background: 'var(--desk-bg-solid)' }}>
      {/* Full-screen ChatScreen */}
      {activeChatSessionId ? (
        <ChatScreen
          sessionId={activeChatSessionId}
          snapshot={snap.directory}
          timeline={activeTimeline}
          invoke={invoke}
          onBack={() => setActiveChatSessionId(null)}
          onSelectSession={(sid) => setActiveChatSessionId(sid)}
          onSubscribeTimeline={(sid) => manager.client.subscribeTimeline(sid)}
          onUnsubscribeTimeline={(sid) => manager.client.unsubscribeTimeline(sid)}
          onFetchOlder={async (sid, beforeMessageId) => {
            await manager.client.fetchTimeline({ sessionId: sid, beforeMessageId })
          }}
          onSendMessage={(params) => manager.client.sendMessage(params)}
          onCancelRun={(runId) => manager.client.cancelRun(runId)}
          onSendQueuedNow={(sid, runId) => manager.client.sendQueuedNow(sid, runId)}
          onEditQueuedMessage={(sid, runId) =>
            manager.client.editQueuedMessage<{ prompt?: string }>(sid, runId)
          }
          onCancelQueuedMessage={(sid, runId) => manager.client.cancelQueuedMessage(sid, runId)}
          onRefreshDirectory={() => manager.client.fetchDirectory()}
          onRefreshTimeline={(sid) => manager.client.fetchTimeline({ sessionId: sid, useCursor: false })}
          onRespondApproval={async (id, decision) => {
            await manager.client.respondApproval(id, decision)
          }}
          onRespondQuestion={async (id, response) => {
            await manager.client.respondQuestion(id, response)
          }}
          onMarkRead={async (sid) => {
            await manager.client.markSessionRead(sid)
          }}
        />
      ) : activeRouterId ? (
        <RouterDetailScreen
          routerId={activeRouterId}
          snapshot={snap.directory}
          invoke={invoke}
          onBack={() => setActiveRouterId(null)}
          onOpenSession={(sid) => setActiveChatSessionId(sid)}
          onSendToRouter={handleSendToRouter}
        />
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-hidden">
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
          <nav
            className="grid grid-cols-4 shrink-0 safe-bottom"
            style={{
              background: 'var(--desk-bg-surface)',
              borderTop: '1px solid var(--desk-separator)',
            }}
          >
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
                  className="relative flex flex-col items-center justify-center py-2 gap-0.5 text-[11px]"
                  style={{
                    color: active ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                    fontWeight: active ? 600 : 400,
                  }}
                >
                  <div className="relative">
                    <Icon size={19} />
                    {'badge' in item && item.badge > 0 && (
                      <span
                        className="absolute -top-1.5 -right-2.5 min-w-[16px] h-[16px] px-1 rounded-full text-[10px] font-bold flex items-center justify-center text-white"
                        style={{ background: 'var(--desk-danger)' }}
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
  )
}
