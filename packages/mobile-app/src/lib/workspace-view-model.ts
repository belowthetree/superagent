import type {
  RemoteDirectorySnapshot,
  RemoteSessionGroupSummary,
  RemoteSessionSummary,
} from '@superagent/remote-protocol'
import { resolveSessionTabTitle } from '@superagent/agent-core/session-groups'
import type { AgentWorkspace, RemotePermission } from '@superagent/shared'

export type WorkspacesViewMode = 'workspace' | 'status' | 'time'

export interface WorkspaceSectionModel {
  workspace: AgentWorkspace
  pathTail: string
  groups: RemoteSessionGroupSummary[]
  runningCount: number
  waitingApprovalCount: number
}

export interface StatusSectionModel {
  status: 'waiting-approval' | 'running' | 'unread' | 'idle'
  labelZh: string
  labelEn: string
  groups: RemoteSessionGroupSummary[]
}

export interface WorkspacesViewModel {
  pinned: RemoteSessionGroupSummary[]
  workspaceSections: WorkspaceSectionModel[]
  ungrouped: RemoteSessionGroupSummary[]
  archived: RemoteSessionGroupSummary[]
  statusSections: StatusSectionModel[]
  timeSorted: RemoteSessionGroupSummary[]
  totalActiveCount: number
}

export function canDeleteSessions(permissions: readonly RemotePermission[]): boolean {
  return permissions.includes('sessions.delete')
}

export function getWorkspacePathTail(rootPath?: string): string {
  if (!rootPath) return ''
  const parts = rootPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : rootPath
}

export function formatTabShortLabel(tab: RemoteSessionSummary): string {
  return resolveSessionTabTitle({
    tabLabel: tab.tabLabel,
    tabLabelCustom: tab.tabLabelCustom,
    firstUserPrompt: tab.firstUserPrompt,
    title: tab.title,
    groupId: tab.groupId,
    subagentName: tab.subagentName,
    modelId: tab.modelId,
    runtimeId: tab.runtimeId,
  })
}

function matchesSearch(
  group: RemoteSessionGroupSummary,
  queryLower: string,
  workspaceNameById: ReadonlyMap<string, string>
): boolean {
  if (!queryLower) return true
  if (group.title.toLowerCase().includes(queryLower)) return true
  const wsName = group.workspaceId ? workspaceNameById.get(group.workspaceId) : undefined
  if (wsName && wsName.toLowerCase().includes(queryLower)) return true
  for (const tab of [...group.activeTabs, ...group.archivedTabs]) {
    if (tab.title.toLowerCase().includes(queryLower)) return true
    if ((tab.tabLabel ?? '').toLowerCase().includes(queryLower)) return true
    if ((tab.firstUserPrompt ?? '').toLowerCase().includes(queryLower)) return true
    if (formatTabShortLabel(tab).toLowerCase().includes(queryLower)) return true
    if (tab.lastPreview && tab.lastPreview.toLowerCase().includes(queryLower)) return true
  }
  return false
}

export function buildWorkspacesViewModel(
  snapshot: RemoteDirectorySnapshot | null,
  searchQuery: string
): WorkspacesViewModel {
  if (!snapshot) {
    return {
      pinned: [],
      workspaceSections: [],
      ungrouped: [],
      archived: [],
      statusSections: [],
      timeSorted: [],
      totalActiveCount: 0,
    }
  }

  const queryLower = searchQuery.trim().toLowerCase()
  const workspaceNameById = new Map(snapshot.workspaces.map((w) => [w.id, w.name]))
  const matched = snapshot.sessionGroups.filter((g) =>
    matchesSearch(g, queryLower, workspaceNameById)
  )

  const activeGroups = matched.filter((g) => !g.archived)
  const archived = matched
    .filter((g) => g.archived)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const pinned = activeGroups
    .filter((g) => g.pinned)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const nonPinned = activeGroups.filter((g) => !g.pinned)
  const sortedWorkspaces = snapshot.workspaces
    .slice()
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.createdAt - b.createdAt)

  const knownWsIds = new Set(sortedWorkspaces.map((w) => w.id))
  const workspaceSections: WorkspaceSectionModel[] = sortedWorkspaces
    .map((workspace) => {
      const groups = nonPinned
        .filter((g) => g.workspaceId === workspace.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const runningCount = groups.filter((g) => g.status === 'running').length
      const waitingApprovalCount = groups.filter((g) => g.status === 'waiting-approval').length
      return {
        workspace,
        pathTail: getWorkspacePathTail(workspace.rootPath),
        groups,
        runningCount,
        waitingApprovalCount,
      }
    })
    .filter((sec) => {
      if (!queryLower) return true
      return sec.groups.length > 0 || sec.workspace.name.toLowerCase().includes(queryLower)
    })

  const ungrouped = nonPinned
    .filter((g) => !g.workspaceId || !knownWsIds.has(g.workspaceId))
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const statusOrder: Array<{
    status: StatusSectionModel['status']
    labelZh: string
    labelEn: string
  }> = [
    { status: 'waiting-approval', labelZh: '待审批', labelEn: 'Waiting Approval' },
    { status: 'running', labelZh: '运行中', labelEn: 'Running' },
    { status: 'unread', labelZh: '未读', labelEn: 'Unread' },
    { status: 'idle', labelZh: '空闲', labelEn: 'Idle' },
  ]
  const statusSections: StatusSectionModel[] = statusOrder
    .map((spec) => ({
      ...spec,
      groups: activeGroups
        .filter((g) => g.status === spec.status)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    }))
    .filter((s) => s.groups.length > 0)

  const timeSorted = activeGroups.slice().sort((a, b) => b.updatedAt - a.updatedAt)

  return {
    pinned,
    workspaceSections,
    ungrouped,
    archived,
    statusSections,
    timeSorted,
    totalActiveCount: activeGroups.length,
  }
}

export function formatRelativeTimestamp(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}d`
  const d = new Date(ts)
  return `${d.getMonth() + 1}/${d.getDate()}`
}
