import type { Context } from '@deepseek-ai/cordis'
import type {
  RemoteDirectorySnapshot,
  RemoteRouterDirectoryEntry,
  RemoteSessionGroupSummary,
  RemoteSessionSummary,
} from '@superagent/remote-protocol'
import type {
  AgentSessionMeta,
  RemotePermission,
} from '@superagent/shared'
import { buildSidebarSessionItems } from '../plugin-agent/session-groups'

function mapSessionSummary(
  meta: AgentSessionMeta,
  runningSessionIds: ReadonlySet<string>,
  pendingApprovalSessionIds: ReadonlySet<string>,
  pendingQuestionSessionIds: ReadonlySet<string>
): RemoteSessionSummary {
  const status: RemoteSessionSummary['status'] =
    pendingApprovalSessionIds.has(meta.id) || pendingQuestionSessionIds.has(meta.id)
      ? 'waiting-approval'
      : runningSessionIds.has(meta.id)
        ? 'running'
        : meta.unread
          ? 'unread'
          : 'idle'

  return {
    id: meta.id,
    title: meta.title,
    runtimeId: meta.runtimeId,
    ...(meta.providerId ? { providerId: meta.providerId } : {}),
    ...(meta.modelId ? { modelId: meta.modelId } : {}),
    ...(meta.subagentName ? { subagentName: meta.subagentName } : {}),
    ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
    sessionKind: meta.sessionKind === 'router' ? 'router' : 'worker',
    ...(meta.routerId ? { routerId: meta.routerId } : {}),
    ...(meta.parentRouterId ? { parentRouterId: meta.parentRouterId } : {}),
    ...(meta.groupId ? { groupId: meta.groupId } : {}),
    ...(meta.groupTitle !== undefined ? { groupTitle: meta.groupTitle } : {}),
    ...(meta.tabOrder !== undefined ? { tabOrder: meta.tabOrder } : {}),
    ...(meta.tabLabel ? { tabLabel: meta.tabLabel } : {}),
    ...(meta.tabLabelCustom ? { tabLabelCustom: true } : {}),
    ...(meta.firstUserPrompt ? { firstUserPrompt: meta.firstUserPrompt } : {}),
    ...(meta.tabArchived ? { tabArchived: true } : {}),
    pinned: Boolean(meta.pinned),
    archived: Boolean(meta.archived),
    unread: Boolean(meta.unread),
    status,
    messageCount: meta.messageCount,
    ...(meta.openPaneCount && meta.openPaneCount > 0 ? { openPaneCount: meta.openPaneCount } : {}),
    ...(meta.lastPreview ? { lastPreview: meta.lastPreview } : {}),
    updatedAt: meta.updatedAt,
  }
}

export async function buildRemoteDirectorySnapshot(
  ctx: Context,
  perms: ReadonlySet<RemotePermission>,
  revision: number
): Promise<RemoteDirectorySnapshot> {
  const canSessions = perms.has('sessions.read')
  const canRouters = perms.has('router.read')
  const canNotifications = perms.has('notifications.read')

  const agent = ctx.agent
  const [sessions, workspaces, pendingApprovalsAll, pendingQuestionsAll] = await Promise.all([
    canSessions || canRouters ? agent.listSessions() : Promise.resolve([]),
    canSessions ? agent.listWorkspaces() : Promise.resolve([]),
    Promise.resolve(canSessions || canRouters ? agent.listPendingApprovals() : []),
    Promise.resolve(canSessions || canRouters ? agent.listPendingQuestions() : []),
  ])
  const agentStatus = agent.getStatus()
  const runningSessionIds = new Set(
    agentStatus.activeRuns
      .filter((r) => r.status === 'running')
      .map((r) => r.sessionId)
  )
  const pendingApprovalSessionIds = new Set(
    pendingApprovalsAll.map((a) => a.sessionId)
  )
  const pendingQuestionSessionIds = new Set(
    pendingQuestionsAll.map((q) => q.sessionId)
  )
  for (const r of agentStatus.activeRuns) {
    if (r.status === 'waiting-approval') {
      pendingApprovalSessionIds.add(r.sessionId)
    }
  }

  const sessionKindById = new Map<string, 'worker' | 'router'>()
  for (const s of sessions) {
    sessionKindById.set(s.id, s.sessionKind === 'router' ? 'router' : 'worker')
  }

  let sessionGroups: RemoteSessionGroupSummary[] = []
  if (canSessions) {
    const built = buildSidebarSessionItems(sessions, {
      runningSessionIds,
      pendingApprovalSessionIds,
      pendingQuestionSessionIds,
    })
    const convert = (item: (typeof built.activeItems)[number]): RemoteSessionGroupSummary => ({
      key: item.key,
      isGroup: item.isGroup,
      ...(item.groupId ? { groupId: item.groupId } : {}),
      title: item.title,
      ...(item.workspaceId ? { workspaceId: item.workspaceId } : {}),
      pinned: item.pinned,
      archived: item.archived,
      updatedAt: item.updatedAt,
      status: item.status,
      hasUnread: item.hasUnread,
      activeTabs: item.activeTabs.map((t) =>
        mapSessionSummary(
          t,
          runningSessionIds,
          pendingApprovalSessionIds,
          pendingQuestionSessionIds
        )
      ),
      archivedTabs: item.archivedTabs.map((t) =>
        mapSessionSummary(
          t,
          runningSessionIds,
          pendingApprovalSessionIds,
          pendingQuestionSessionIds
        )
      ),
    })
    sessionGroups = [
      ...built.activeItems.map(convert),
      ...built.archivedItems.map(convert),
    ]
  }

  const routers: RemoteRouterDirectoryEntry[] = []
  const routerSvc = canRouters ? ctx.get('agentRouter') : undefined
  if (canRouters && routerSvc) {
    const [overview, routerConfigs, managedWsMap] = await Promise.all([
      routerSvc.getViewerOverview(),
      routerSvc.listRouters(),
      typeof routerSvc.listManagedWorkspaceIdsByRouter === 'function'
        ? routerSvc.listManagedWorkspaceIdsByRouter(workspaces).catch(() => null)
        : Promise.resolve(null),
    ])
    const configById = new Map(routerConfigs.map((r) => [r.id, r]))
    for (const summary of overview.routers) {
      const cfg = configById.get(summary.id)
      const routerRunMetas = sessions
        .filter((s) => s.sessionKind === 'router' && s.routerId === summary.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)

      const primaryMeta =
        (cfg?.persistentSessionId
          ? routerRunMetas.find((s) => s.id === cfg.persistentSessionId)
          : undefined) ??
        routerRunMetas.find((s) => !s.archived) ??
        routerRunMetas[0] ??
        null

      const [managedWorkspaceIds, recentDispatches] = await Promise.all([
        managedWsMap && Object.prototype.hasOwnProperty.call(managedWsMap, summary.id)
          ? Promise.resolve(managedWsMap[summary.id] ?? [])
          : routerSvc
              .getViewerDetail(summary.id)
              .then((detail) => (detail ? detail.workspaces.map((w) => w.id) : []))
              .catch(() => []),
        routerSvc.listDispatches({ routerId: summary.id, limit: 20 }).catch(() => []),
      ])

      routers.push({
        summary,
        primarySession: primaryMeta
          ? mapSessionSummary(
              primaryMeta,
              runningSessionIds,
              pendingApprovalSessionIds,
              pendingQuestionSessionIds
            )
          : null,
        routerRunSessions: routerRunMetas.map((m) =>
          mapSessionSummary(
            m,
            runningSessionIds,
            pendingApprovalSessionIds,
            pendingQuestionSessionIds
          )
        ),
        managedWorkspaceIds,
        recentDispatches,
      })
    }
  }

  const allowPendingForSession = (sessionId: string): boolean => {
    const kind = sessionKindById.get(sessionId) ?? 'worker'
    return kind === 'router' ? canRouters : canSessions
  }
  const pendingApprovals = pendingApprovalsAll.filter((a) => allowPendingForSession(a.sessionId))
  const pendingQuestions = pendingQuestionsAll.filter((q) => allowPendingForSession(q.sessionId))

  const notifSvc = canNotifications ? ctx.get('notifications') : undefined
  const notifications = notifSvc
    ? typeof notifSvc.getStateForRemote === 'function'
      ? notifSvc.getStateForRemote()
      : (() => {
          const st = notifSvc.getState()
          const active = st.active.filter((n) => n.source !== 'windows')
          const history = st.history.filter((n) => n.source !== 'windows')
          return {
            ...st,
            active,
            history,
            unreadCount: active.filter((n) => !n.read && !n.ephemeral).length,
            persistentCount: active.filter((n) => n.displayMode === 'persistent').length,
          }
        })()
    : null

  return {
    revision,
    ts: Date.now(),
    workspaces,
    sessionGroups,
    routers,
    pendingApprovals,
    pendingQuestions,
    notifications,
  }
}
