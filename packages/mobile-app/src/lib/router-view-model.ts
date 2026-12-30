import type {
  RemoteDirectorySnapshot,
  RemoteRouterDirectoryEntry,
  RemoteSessionSummary,
} from '@superagent/remote-protocol'
import type {
  AgentCommEnvelope,
  AgentWorkspace,
  TriggerProgressItem,
  TriggerProgressSnapshot,
} from '@superagent/shared'

export interface RouterSessionsViewModel {
  primarySession: RemoteSessionSummary | null
  backgroundActiveSessions: RemoteSessionSummary[]
  backgroundArchivedSessions: RemoteSessionSummary[]
  managedWorkspaces: AgentWorkspace[]
  recentDispatches: AgentCommEnvelope[]
}

/**
 * Splits a router's directory entry into the 3 explicit mobile session categories:
 * 1) Primary persistent router session
 * 2) Background triggered & historical router sessions (active vs archived)
 * 3) Managed workspaces in ScopeGuard + recent dispatch chain
 */
export function buildRouterSessionsViewModel(
  entry: RemoteRouterDirectoryEntry,
  allWorkspaces: readonly AgentWorkspace[]
): RouterSessionsViewModel {
  const primaryId = entry.primarySession?.id ?? null
  const background = entry.routerRunSessions
    .filter((s) => s.id !== primaryId)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const wsById = new Map(allWorkspaces.map((w) => [w.id, w]))
  const managedWorkspaces = entry.managedWorkspaceIds
    .map((id) => wsById.get(id))
    .filter((w): w is AgentWorkspace => Boolean(w))

  return {
    primarySession: entry.primarySession,
    backgroundActiveSessions: background.filter((s) => !s.archived),
    backgroundArchivedSessions: background.filter((s) => s.archived),
    managedWorkspaces,
    recentDispatches: entry.recentDispatches
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt),
  }
}

export function findRouterEntry(
  snapshot: RemoteDirectorySnapshot | null,
  routerId: string
): RemoteRouterDirectoryEntry | null {
  if (!snapshot) return null
  return snapshot.routers.find((r) => r.summary.id === routerId) ?? null
}

export function partitionProgressItems(snapshot?: TriggerProgressSnapshot | null): {
  activeItems: TriggerProgressItem[]
  finishedItems: TriggerProgressItem[]
} {
  if (!snapshot || !Array.isArray(snapshot.items)) {
    return { activeItems: [], finishedItems: [] }
  }
  const activeItems = snapshot.items.filter(
    (it) => it.group === 'active' || (it.group !== 'finished' && (it.status === 'running' || it.status === 'queued' || it.status === 'failed' || it.status === 'warning'))
  )
  const activeIds = new Set(activeItems.map((it) => it.id))
  const finishedItems = snapshot.items.filter((it) => !activeIds.has(it.id))
  return { activeItems, finishedItems }
}

export function buildFailureAnalysisPrompt(
  triggerName: string,
  item: Pick<TriggerProgressItem, 'title' | 'subtitle' | 'url'>
): string {
  const details = [
    item.subtitle ? `摘要：${item.subtitle}` : '',
    item.url ? `链接：${item.url}` : '',
  ]
    .filter(Boolean)
    .join('\n')
  return `请分析触发器「${triggerName}」中失败项「${item.title}」的失败原因，并给出定位与修复建议。${details ? `\n${details}` : ''}`
}
