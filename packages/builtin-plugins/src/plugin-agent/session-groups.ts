import {
  formatAcpModelDisplay,
  isDefaultSessionTitle,
  type AgentSessionMeta,
} from '@superagent/shared'

export type SidebarAggregatedStatus = 'waiting-approval' | 'running' | 'unread' | 'idle'

export interface SidebarSessionItem {
  /** 组 ID（若为多 Agent 会话组）或单会话 ID */
  key: string
  /** 是否为多 Agent 会话组（含曾挂载过页签的 grp-... 组） */
  isGroup: boolean
  groupId?: string
  title: string
  workspaceId?: string
  pinned: boolean
  archived: boolean
  archivedAt?: number
  updatedAt: number
  createdAt: number
  /** 用于列表展示与默认打开的代表会话（非路由组下优先首个活跃页签） */
  representative: AgentSessionMeta
  /** 全部活跃页签（按 tabOrder 升序） */
  activeTabs: AgentSessionMeta[]
  /** 全部已归档页签（按 tabArchivedAt 降序） */
  archivedTabs: AgentSessionMeta[]
  activeTabCount: number
  archivedTabCount: number
  status: SidebarAggregatedStatus
  hasUnread: boolean
  hasPendingApproval: boolean
  hasPendingQuestion: boolean
}

export interface GroupTabsResult {
  groupId?: string
  activeTabs: AgentSessionMeta[]
  archivedTabs: AgentSessionMeta[]
}

export interface AltDigitKeyEventLike {
  key: string
  code?: string
  altKey: boolean
  ctrlKey: boolean
  metaKey: boolean
  shiftKey?: boolean
  isComposing?: boolean
  repeat?: boolean
}

export function deriveDefaultTabLabel(
  meta: Pick<AgentSessionMeta, 'tabLabel' | 'subagentName' | 'modelId' | 'runtimeId'>
): string {
  const explicit = meta.tabLabel?.trim()
  if (explicit) return explicit
  const sub = meta.subagentName?.trim()
  if (sub) return sub
  if (meta.modelId && meta.modelId !== 'default') {
    const formatted = formatAcpModelDisplay(meta.modelId)
    const slashIdx = formatted.lastIndexOf('/')
    const short = slashIdx >= 0 ? formatted.slice(slashIdx + 1) : formatted
    if (short.trim()) return short.trim().slice(0, 32)
  }
  const rt = meta.runtimeId?.trim()
  if (rt && rt !== 'builtin') return rt.slice(0, 32)
  return 'Agent'
}

export function resolveSessionTabTitle(
  meta: Pick<
    AgentSessionMeta,
    | 'tabLabel'
    | 'tabLabelCustom'
    | 'firstUserPrompt'
    | 'title'
    | 'groupId'
    | 'subagentName'
    | 'modelId'
    | 'runtimeId'
  >
): string {
  if (meta.tabLabelCustom && meta.tabLabel?.trim()) {
    return meta.tabLabel.trim()
  }
  const promptTitle = meta.firstUserPrompt?.trim()
  if (promptTitle) return promptTitle
  if (!meta.groupId && meta.title?.trim() && !isDefaultSessionTitle(meta.title)) {
    return meta.title.trim()
  }
  return deriveDefaultTabLabel(meta)
}

function compareActiveTabs(a: AgentSessionMeta, b: AgentSessionMeta): number {
  const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
  const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
  if (ao !== bo) return ao - bo
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
  return a.id.localeCompare(b.id)
}

function compareArchivedTabs(a: AgentSessionMeta, b: AgentSessionMeta): number {
  return (b.tabArchivedAt ?? b.updatedAt) - (a.tabArchivedAt ?? a.updatedAt)
}

export function getGroupTabs(
  sessions: readonly AgentSessionMeta[],
  targetSessionOrGroupId: string | null | undefined,
  fallbackSession?: AgentSessionMeta | null
): GroupTabsResult {
  if (!targetSessionOrGroupId && !fallbackSession) {
    return { activeTabs: [], archivedTabs: [] }
  }
  const target = targetSessionOrGroupId ?? fallbackSession!.id
  const byGroup = sessions.filter((s) => s.groupId === target)
  let members: AgentSessionMeta[]
  let groupId: string | undefined
  if (byGroup.length > 0) {
    members = byGroup
    groupId = target
  } else {
    const single =
      sessions.find((s) => s.id === target) ??
      (fallbackSession && fallbackSession.id === target ? fallbackSession : undefined)
    if (!single) {
      return { activeTabs: [], archivedTabs: [] }
    }
    if (single.groupId) {
      groupId = single.groupId
      const siblings = sessions.filter((s) => s.groupId === single.groupId)
      members = siblings.length > 0 ? siblings : [single]
      if (!members.some((m) => m.id === single.id)) members = [...members, single]
    } else {
      members = [single]
    }
  }
  if (fallbackSession) {
    members = members.map((m) => {
      if (m.id !== fallbackSession.id) return m
      const nextFirstPrompt = m.firstUserPrompt ?? fallbackSession.firstUserPrompt
      const nextCustom = m.tabLabelCustom ?? fallbackSession.tabLabelCustom
      if (nextFirstPrompt === m.firstUserPrompt && nextCustom === m.tabLabelCustom) return m
      return {
        ...m,
        ...(nextFirstPrompt ? { firstUserPrompt: nextFirstPrompt } : {}),
        ...(nextCustom ? { tabLabelCustom: nextCustom } : {}),
      }
    })
  }
  return {
    groupId,
    activeTabs: members.filter((m) => !m.tabArchived).sort(compareActiveTabs),
    archivedTabs: members.filter((m) => Boolean(m.tabArchived)).sort(compareArchivedTabs),
  }
}

export function aggregateTabStatus(
  tabs: readonly AgentSessionMeta[],
  opts?: {
    runningSessionIds?: ReadonlySet<string>
    pendingApprovalSessionIds?: ReadonlySet<string>
    pendingQuestionSessionIds?: ReadonlySet<string>
  }
): {
  status: SidebarAggregatedStatus
  hasUnread: boolean
  hasPendingApproval: boolean
  hasPendingQuestion: boolean
} {
  const running = opts?.runningSessionIds
  const approvals = opts?.pendingApprovalSessionIds
  const questions = opts?.pendingQuestionSessionIds
  const hasPendingApproval = Boolean(approvals && tabs.some((t) => approvals.has(t.id)))
  const hasPendingQuestion = Boolean(questions && tabs.some((t) => questions.has(t.id)))
  const hasUnread = tabs.some((t) => Boolean(t.unread))
  if (hasPendingApproval || hasPendingQuestion) {
    return {
      status: 'waiting-approval',
      hasUnread,
      hasPendingApproval,
      hasPendingQuestion,
    }
  }
  if (running && tabs.some((t) => running.has(t.id))) {
    return {
      status: 'running',
      hasUnread,
      hasPendingApproval: false,
      hasPendingQuestion: false,
    }
  }
  if (hasUnread) {
    return {
      status: 'unread',
      hasUnread: true,
      hasPendingApproval: false,
      hasPendingQuestion: false,
    }
  }
  return {
    status: 'idle',
    hasUnread: false,
    hasPendingApproval: false,
    hasPendingQuestion: false,
  }
}

/**
 * 将普通会话按 `groupId` 聚合为侧栏条目：
 * - 非整组归档下的 `tabArchived` 成员绝不出现在侧栏主列表或「已归档会话」区；
 * - 整组归档（`archived: true`）折叠为 1 条已归档条目；
 * - 聚合状态优先级：`waiting-approval(含待审批/待回答) > running > unread > idle`。
 */
export function buildSidebarSessionItems(
  sessions: readonly AgentSessionMeta[],
  opts?: {
    runningSessionIds?: ReadonlySet<string>
    pendingApprovalSessionIds?: ReadonlySet<string>
    pendingQuestionSessionIds?: ReadonlySet<string>
  }
): { activeItems: SidebarSessionItem[]; archivedItems: SidebarSessionItem[] } {
  const workerSessions = sessions.filter((s) => s.sessionKind !== 'router')
  const grouped = new Map<string, AgentSessionMeta[]>()
  for (const s of workerSessions) {
    const key = s.groupId ?? s.id
    let list = grouped.get(key)
    if (!list) {
      list = []
      grouped.set(key, list)
    }
    list.push(s)
  }

  const activeItems: SidebarSessionItem[] = []
  const archivedItems: SidebarSessionItem[] = []

  for (const [key, members] of grouped.entries()) {
    const isGroup = members.some((m) => Boolean(m.groupId))
    const groupId = members.find((m) => m.groupId)?.groupId
    const activeTabs = members.filter((m) => !m.tabArchived).sort(compareActiveTabs)
    const archivedTabs = members.filter((m) => Boolean(m.tabArchived)).sort(compareArchivedTabs)
    const allArchived = members.every((m) => Boolean(m.archived))
    const representative = activeTabs[0] ?? archivedTabs[0] ?? members[0]
    if (!representative) continue

    const updatedAt = Math.max(...members.map((m) => m.updatedAt))
    const createdAt = Math.min(...members.map((m) => m.createdAt))
    const archivedAtValues = members
      .map((m) => m.archivedAt)
      .filter((v): v is number => typeof v === 'number')
    const { status, hasUnread, hasPendingApproval, hasPendingQuestion } =
      aggregateTabStatus(activeTabs, opts)

    const item: SidebarSessionItem = {
      key,
      isGroup,
      ...(groupId ? { groupId } : {}),
      title: representative.groupTitle ?? representative.title,
      ...(representative.workspaceId ? { workspaceId: representative.workspaceId } : {}),
      pinned: members.some((m) => m.pinned),
      archived: allArchived,
      ...(allArchived && archivedAtValues.length > 0
        ? { archivedAt: Math.max(...archivedAtValues) }
        : {}),
      updatedAt,
      createdAt,
      representative,
      activeTabs,
      archivedTabs,
      activeTabCount: activeTabs.length,
      archivedTabCount: archivedTabs.length,
      status,
      hasUnread,
      hasPendingApproval,
      hasPendingQuestion,
    }

    if (allArchived) {
      archivedItems.push(item)
    } else if (activeTabs.length > 0) {
      // 只有包含至少 1 个活跃页签的未归档组才会进入主列表；页签级归档不会混入已归档会话区
      activeItems.push(item)
    }
  }

  activeItems.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  archivedItems.sort((a, b) => (b.archivedAt ?? b.updatedAt) - (a.archivedAt ?? a.updatedAt))

  return { activeItems, archivedItems }
}

/**
 * 侧栏点击多 Agent 会话组时的目标页签优先级：
 * 1) 组内首个处于 `waiting-approval` 的活跃页签（按 tabOrder）
 * 2) `activeTabByGroup` 记忆的上次活跃页签（仍未归档）
 * 3) 组内首个活跃页签 `activeTabs[0]`
 */
export function resolveSidebarGroupTargetSessionId(
  item: Pick<SidebarSessionItem, 'groupId' | 'representative' | 'activeTabs'>,
  opts?: {
    pendingApprovalSessionIds?: ReadonlySet<string>
    pendingQuestionSessionIds?: ReadonlySet<string>
    activeTabByGroup?: ReadonlyMap<string, string>
  }
): string {
  if (item.activeTabs.length === 0) return item.representative.id
  if (opts?.pendingApprovalSessionIds || opts?.pendingQuestionSessionIds) {
    const waitingTab = item.activeTabs.find(
      (t) =>
        Boolean(opts.pendingApprovalSessionIds?.has(t.id)) ||
        Boolean(opts.pendingQuestionSessionIds?.has(t.id))
    )
    if (waitingTab) return waitingTab.id
  }
  if (item.groupId && opts?.activeTabByGroup) {
    const remembered = opts.activeTabByGroup.get(item.groupId)
    if (remembered && item.activeTabs.some((t) => t.id === remembered)) {
      return remembered
    }
  }
  return item.activeTabs[0].id
}

function parseAltDigit(e: AltDigitKeyEventLike): number | null {
  if (e.isComposing || e.repeat) return null
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return null
  if (e.code) {
    const m = /^(?:Digit|Numpad)([1-9])$/.exec(e.code)
    if (m) return Number(m[1])
  }
  if (/^[1-9]$/.test(e.key)) {
    return Number(e.key)
  }
  return null
}

/**
 * 解析 `Alt + 1..9` 目标索引（`Alt+1..8` 直达第 1..8 个，`Alt+9` 在 `<=9` 时第 9、`>9` 时末项）。
 */
export function resolveAltDigitTabIndex(
  e: AltDigitKeyEventLike,
  activeTabCount: number
): number | null {
  const digit = parseAltDigit(e)
  if (digit === null || activeTabCount <= 0) return null
  if (digit <= 8) {
    const idx = digit - 1
    return idx < activeTabCount ? idx : null
  }
  if (activeTabCount <= 9) {
    return activeTabCount >= 9 ? 8 : null
  }
  return activeTabCount - 1
}

export function resolveAltDigitTabSwitch(
  e: AltDigitKeyEventLike,
  activeTabs: readonly Pick<AgentSessionMeta, 'id'>[],
  activeSessionId: string | null
): string | null {
  const idx = resolveAltDigitTabIndex(e, activeTabs.length)
  if (idx === null) return null
  const target = activeTabs[idx]
  if (!target || target.id === activeSessionId) return null
  return target.id
}

export function resolveNextTabAfterArchive(
  activeTabs: readonly Pick<AgentSessionMeta, 'id'>[],
  archivedSessionId: string
): string | null {
  const idx = activeTabs.findIndex((t) => t.id === archivedSessionId)
  if (idx < 0) return activeTabs[0]?.id ?? null
  return activeTabs[idx + 1]?.id ?? activeTabs[idx - 1]?.id ?? null
}

/**
 * @deprecated 普通会话 `/new` 与 `/clear` 已统一走 `agent.replaceAgentTab` 原地归档重开。
 * 判定普通会话执行 `/new` 时是否允许自动归档原会话：
 * 仅当原会话为未归档普通会话、且所属组仅有 <= 1 个活跃页签并且组内无运行/待审批/待回答任务时返回 true。
 */
export function shouldAutoArchivePrevOnSlashNew(params: {
  prevSession: AgentSessionMeta | null
  createdSessionId: string
  sessions: readonly AgentSessionMeta[]
  runningSessionIds: ReadonlySet<string>
  pendingApprovalSessionIds: ReadonlySet<string>
  pendingQuestionSessionIds?: ReadonlySet<string>
}): boolean {
  const {
    prevSession,
    createdSessionId,
    sessions,
    runningSessionIds,
    pendingApprovalSessionIds,
    pendingQuestionSessionIds,
  } = params
  if (!prevSession) return false
  if (prevSession.archived || prevSession.sessionKind === 'router') return false
  if (prevSession.id === createdSessionId) return false
  const prevGroupTabs = getGroupTabs(
    sessions,
    prevSession.groupId ?? prevSession.id,
    prevSession
  )
  if (prevGroupTabs.activeTabs.length > 1) return false
  const hasBusy = prevGroupTabs.activeTabs.some(
    (t) =>
      runningSessionIds.has(t.id) ||
      pendingApprovalSessionIds.has(t.id) ||
      Boolean(pendingQuestionSessionIds?.has(t.id))
  )
  return !hasBusy
}
