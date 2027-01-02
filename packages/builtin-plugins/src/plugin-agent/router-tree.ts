import type { RouterStatusBrief, RouterStatusBriefTone } from '@superagent/shared'

export interface RouterTreeItemLike {
  id: string
  parentRouterId?: string
  archived?: boolean
  priority?: number
  createdAt?: number
  enabled?: boolean
  effectiveEnabled?: boolean
  selfRunStatus?: 'idle' | 'running' | 'waiting-approval' | 'queued' | 'error'
  activeRuns?: number
  activeSessionCount?: number
  waitingApprovalCount?: number
  hasError?: boolean
  errorTriggerCount?: number
  unreadMailboxCount?: number
  activeChildRouterCount?: number
  archivedChildRouterCount?: number
  childRouterCount?: number
  statusBrief?: RouterStatusBrief
}

export interface RouterTreeNode<T extends RouterTreeItemLike> {
  router: T
  activeChildren: T[]
  archivedChildren: T[]
  isOrphan: boolean
}

export interface RouterBriefSummaryLike {
  enabled: boolean
  archived?: boolean
  effectiveEnabled?: boolean
  description?: string
  statusBrief?: RouterStatusBrief
  lastSessionPreview?: string
  workspaceCount?: number
  activeRuns?: number
  activeSessionCount?: number
  waitingApprovalCount?: number
  hasError?: boolean
  errorTriggerCount?: number
  unreadMailboxCount?: number
  runningProgressCount?: number
  selfRunStatus?: 'idle' | 'running' | 'waiting-approval' | 'queued' | 'error'
  activeChildRouterCount?: number
  childRouterCount?: number
}

export interface RouterBriefChip {
  key: 'children' | 'running' | 'waiting' | 'error'
  label: string
  tone: 'neutral' | 'info' | 'warning' | 'danger'
}

export interface RouterBriefLineResult {
  text: string
  tone: RouterStatusBriefTone
  chips: RouterBriefChip[]
}

function canSortByPriorityAndCreatedAt(items: readonly RouterTreeItemLike[]): boolean {
  return (
    items.length > 1 &&
    items.every((it) => typeof it.priority === 'number' && typeof it.createdAt === 'number')
  )
}

function sortRouterItems<T extends RouterTreeItemLike>(items: T[]): T[] {
  if (!canSortByPriorityAndCreatedAt(items)) return items
  return [...items].sort((a, b) => {
    const dp = (b.priority as number) - (a.priority as number)
    if (dp !== 0) return dp
    return (a.createdAt as number) - (b.createdAt as number)
  })
}

/**
 * 构建两级路由树（零 DOM / 零 Node 依赖，供桌面端、移动端与单测共用）。
 * - 若所有节点同时带 `priority` 与 `createdAt`，按 `priority DESC, createdAt ASC` 排序；否则保持输入顺序。
 * - 将子节点拆分为 `activeChildren` 与 `archivedChildren`。
 * - 孤儿节点或深度 >= 2 的异常子节点安全兜底为顶层节点（`isOrphan: true`）。
 */
export function buildRouterTree<T extends RouterTreeItemLike>(
  routers: readonly T[]
): RouterTreeNode<T>[] {
  const topLevelRaw: T[] = []
  const topLevelIds = new Set<string>()
  for (const r of routers) {
    if (!r.parentRouterId) {
      topLevelRaw.push(r)
      topLevelIds.add(r.id)
    }
  }

  const activeByParent = new Map<string, T[]>()
  const archivedByParent = new Map<string, T[]>()
  const orphans: T[] = []

  for (const r of routers) {
    if (!r.parentRouterId) continue
    if (!topLevelIds.has(r.parentRouterId)) {
      orphans.push(r)
      continue
    }
    const targetMap = r.archived ? archivedByParent : activeByParent
    let list = targetMap.get(r.parentRouterId)
    if (!list) {
      list = []
      targetMap.set(r.parentRouterId, list)
    }
    list.push(r)
  }

  const orphanIds = new Set(orphans.map((o) => o.id))
  const orderedRoots = sortRouterItems([...topLevelRaw, ...orphans])

  return orderedRoots.map((router) => ({
    router,
    activeChildren: sortRouterItems(activeByParent.get(router.id) ?? []),
    archivedChildren: sortRouterItems(archivedByParent.get(router.id) ?? []),
    isOrphan: orphanIds.has(router.id),
  }))
}

/**
 * 计算折叠态父路由上的子路由最高优先级告警色点：`warning > danger > info | null`。
 */
export function getSubrouterAlertTone(
  children: readonly RouterTreeItemLike[]
): 'warning' | 'danger' | 'info' | null {
  let hasDanger = false
  let hasInfo = false
  for (const c of children) {
    if (c.archived) continue
    if ((c.waitingApprovalCount ?? 0) > 0 || c.selfRunStatus === 'waiting-approval') {
      return 'warning'
    }
    if (Boolean(c.hasError) || (c.errorTriggerCount ?? 0) > 0 || c.selfRunStatus === 'error') {
      hasDanger = true
    } else if (
      (c.activeRuns ?? 0) > 0 ||
      (c.activeSessionCount ?? 0) > 0 ||
      c.selfRunStatus === 'running' ||
      c.selfRunStatus === 'queued'
    ) {
      hasInfo = true
    }
  }
  if (hasDanger) return 'danger'
  if (hasInfo) return 'info'
  return null
}

/**
 * 生成路由页签/卡片下方的单行简要情况与尾部紧凑计数徽标。
 * 优先级：statusBrief.text -> waitingApproval/running -> description -> lastSessionPreview -> 兜底文案。
 */
export function formatRouterBriefLine(
  summary: RouterBriefSummaryLike,
  lang: 'zh' | 'en' = 'zh'
): RouterBriefLineResult {
  const isZh = lang === 'zh'
  const waitingCount = summary.waitingApprovalCount ?? 0
  const runningCount = Math.max(summary.activeRuns ?? 0, summary.activeSessionCount ?? 0)
  const errorTriggerCount = summary.errorTriggerCount ?? 0
  const hasError = Boolean(summary.hasError) || errorTriggerCount > 0 || summary.selfRunStatus === 'error'
  const isWaiting = waitingCount > 0 || summary.selfRunStatus === 'waiting-approval'
  const isRunning =
    runningCount > 0 || summary.selfRunStatus === 'running' || summary.selfRunStatus === 'queued'
  const childCount = summary.childRouterCount ?? summary.activeChildRouterCount ?? 0

  const chips: RouterBriefChip[] = []
  if (childCount > 0) {
    chips.push({
      key: 'children',
      label: isZh ? `${childCount} 子路由` : `${childCount} sub`,
      tone: 'neutral',
    })
  }
  if (runningCount > 0) {
    chips.push({
      key: 'running',
      label: isZh ? `${runningCount} 运行` : `${runningCount} run`,
      tone: 'info',
    })
  } else if (isRunning) {
    chips.push({
      key: 'running',
      label: isZh ? '运行中' : 'Running',
      tone: 'info',
    })
  }
  if (waitingCount > 0) {
    chips.push({
      key: 'waiting',
      label: isZh ? `${waitingCount} 待审` : `${waitingCount} wait`,
      tone: 'warning',
    })
  } else if (isWaiting) {
    chips.push({
      key: 'waiting',
      label: isZh ? '待审' : 'Wait',
      tone: 'warning',
    })
  }
  if (errorTriggerCount > 0) {
    chips.push({
      key: 'error',
      label: isZh ? `${errorTriggerCount} 异常` : `${errorTriggerCount} err`,
      tone: 'danger',
    })
  } else if (hasError) {
    chips.push({
      key: 'error',
      label: isZh ? '异常' : 'Err',
      tone: 'danger',
    })
  }

  const briefText = summary.statusBrief?.text?.trim()
  if (briefText) {
    return {
      text: briefText,
      tone: summary.statusBrief?.tone ?? 'neutral',
      chips,
    }
  }

  if (isWaiting) {
    return {
      text:
        waitingCount > 0
          ? isZh
            ? `等待审批 · ${waitingCount} 项`
            : `Awaiting approval · ${waitingCount}`
          : isZh
            ? '等待审批'
            : 'Awaiting approval',
      tone: 'warning',
      chips,
    }
  }

  if (isRunning) {
    return {
      text:
        runningCount > 0
          ? isZh
            ? `执行中 · ${runningCount} 个活跃`
            : `Running · ${runningCount} active`
          : isZh
            ? '执行中'
            : 'Running',
      tone: 'info',
      chips,
    }
  }

  const desc = summary.description?.trim()
  if (desc) {
    return { text: desc, tone: 'neutral', chips }
  }

  const preview = summary.lastSessionPreview?.trim()
  if (preview) {
    return { text: preview, tone: 'neutral', chips }
  }

  if (summary.archived) {
    return { text: isZh ? '已归档' : 'Archived', tone: 'neutral', chips }
  }
  if (summary.effectiveEnabled === false || !summary.enabled) {
    return { text: isZh ? '已停用' : 'Disabled', tone: 'neutral', chips }
  }
  if (summary.workspaceCount !== undefined) {
    return {
      text: isZh
        ? `空闲 · 管理 ${summary.workspaceCount} 个工作区`
        : `Idle · ${summary.workspaceCount} workspaces`,
      tone: 'neutral',
      chips,
    }
  }
  return { text: isZh ? '空闲' : 'Idle', tone: 'neutral', chips }
}
