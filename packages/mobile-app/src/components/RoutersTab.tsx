import React, { useMemo, useState } from 'react'
import { AlertTriangle, Archive, ChevronDown, ChevronRight, Mail, Play, Route } from 'lucide-react'
import type { RemoteDirectorySnapshot, RemoteRouterDirectoryEntry } from '@superagent/remote-protocol'
import {
  buildRouterTree,
  formatRouterBriefLine,
  getSubrouterAlertTone,
} from '@superagent/agent-core/router-tree'

export interface RoutersTabProps {
  snapshot: RemoteDirectorySnapshot | null
  connected: boolean
  onSelectRouter: (routerId: string) => void
}

export const RoutersTab: React.FC<RoutersTabProps> = ({
  snapshot,
  connected,
  onSelectRouter,
}) => {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const [expandedArchivedIds, setExpandedArchivedIds] = useState<Set<string>>(() => new Set())

  const routerTree = useMemo(() => {
    const entries = snapshot?.routers ?? []
    const items = entries.map((entry) => ({
      id: entry.summary.id,
      parentRouterId: entry.summary.parentRouterId,
      archived: entry.summary.archived,
      enabled: entry.summary.enabled,
      effectiveEnabled: entry.summary.effectiveEnabled,
      activeSessionCount: entry.summary.activeSessionCount,
      waitingApprovalCount: entry.summary.waitingApprovalCount,
      hasError: entry.summary.hasError,
      errorTriggerCount: entry.summary.errorTriggerCount,
      unreadMailboxCount: entry.summary.unreadMailboxCount,
      selfRunStatus: entry.summary.selfRunStatus,
      statusBrief: entry.summary.statusBrief,
      entry,
    }))
    return buildRouterTree(items)
  }, [snapshot?.routers])

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleArchivedExpanded = (parentId: string) => {
    setExpandedArchivedIds((prev) => {
      const next = new Set(prev)
      if (next.has(parentId)) next.delete(parentId)
      else next.add(parentId)
      return next
    })
  }

  const renderRouterCard = (
    entry: RemoteRouterDirectoryEntry,
    opts: {
      isChild?: boolean
      isArchived?: boolean
      hasChildren?: boolean
      expanded?: boolean
      activeChildCount?: number
      collapsedAlert?: 'warning' | 'danger' | 'info' | null
    } = {}
  ) => {
    const s = entry.summary
    const brief = formatRouterBriefLine(
      {
        ...s,
        activeChildRouterCount: opts.activeChildCount ?? s.activeChildRouterCount,
      },
      'zh'
    )
    const alertColor =
      opts.collapsedAlert === 'warning'
        ? 'var(--desk-warning)'
        : opts.collapsedAlert === 'danger'
          ? 'var(--desk-danger)'
          : opts.collapsedAlert === 'info'
            ? 'var(--desk-info)'
            : undefined

    return (
      <div
        key={s.id}
        className={`m-card ${opts.isChild ? 'p-2.5 rounded-md' : 'p-3 rounded-lg'} flex flex-col gap-1.5 ${
          opts.isArchived ? 'opacity-75' : ''
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          {!opts.isChild && opts.hasChildren && (
            <button
              type="button"
              aria-expanded={Boolean(opts.expanded)}
              aria-label={opts.expanded ? `收起 ${s.name} 子路由` : `展开 ${s.name} 子路由`}
              onClick={() => toggleExpanded(s.id)}
              className="p-1 -ml-1 rounded-xs shrink-0"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {opts.expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            </button>
          )}
          <button
            type="button"
            onClick={() => onSelectRouter(s.id)}
            className="flex-1 min-w-0 flex flex-col gap-1.5 text-left"
          >
            <div className="flex items-center gap-1.5 min-w-0">
              {opts.isArchived ? (
                <Archive size={13} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
              ) : (
                <Route size={opts.isChild ? 13 : 15} className="shrink-0" style={{ color: 'var(--desk-accent)' }} />
              )}
              <span
                className={`font-semibold ${opts.isChild ? 'text-[length:var(--desk-fs-base)]' : 'text-[length:var(--desk-fs-md)]'} flex-1 truncate`}
              >
                {s.name}
              </span>
              {!opts.isChild && (opts.activeChildCount ?? 0) > 0 && (
                <span className="m-chip tabular-nums inline-flex items-center gap-1 shrink-0">
                  {alertColor && (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ background: alertColor }}
                    />
                  )}
                  <span>{opts.activeChildCount} 子</span>
                </span>
              )}
              {opts.isArchived ? (
                <span className="m-chip m-chip-warning shrink-0">已归档</span>
              ) : (
                <span className={`m-chip shrink-0 ${s.effectiveEnabled === false || !s.enabled ? '' : 'm-chip-success'}`}>
                  {s.effectiveEnabled === false || !s.enabled ? '停用' : '启用'}
                </span>
              )}
              <ChevronRight size={15} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
            </div>

            <div
              className="text-[length:var(--desk-fs-sm)] truncate"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              {brief.text}
            </div>

            <div className="flex items-center gap-1.5 flex-wrap tabular-nums">
              {s.activeSessionCount > 0 && (
                <span className="m-chip m-chip-running">
                  <Play size={10} />
                  {s.activeSessionCount} 运行
                </span>
              )}
              {s.waitingApprovalCount > 0 && (
                <span className="m-chip m-chip-warning">{s.waitingApprovalCount} 待审</span>
              )}
              {s.errorTriggerCount > 0 && (
                <span className="m-chip m-chip-danger">
                  <AlertTriangle size={10} />
                  {s.errorTriggerCount} 异常触发器
                </span>
              )}
              {s.unreadMailboxCount > 0 && (
                <span className="m-chip m-chip-accent">
                  <Mail size={10} />
                  {s.unreadMailboxCount} 未读回执
                </span>
              )}
              <span className="m-chip">{entry.routerRunSessions.length} 路由会话</span>
              <span className="m-chip">{entry.managedWorkspaceIds.length} 工作区</span>
            </div>
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <div
        className="safe-top safe-x pb-2.5 shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div className="font-semibold text-[length:var(--desk-fs-lg)]">路由 Agent</div>
        <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
          管理主路由会话、受控子路由、进度与钩子
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-3">
        <div className="flex flex-col gap-2.5 pb-2">
          {!connected && routerTree.length === 0 && (
            <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
              尚未连接电脑主机。
            </div>
          )}

          {connected && routerTree.length === 0 && (
            <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
              暂无路由或当前设备无 router.read 权限。
            </div>
          )}

          {routerTree.map((node) => {
            const r = node.router
            const hasChildren =
              node.activeChildren.length > 0 || node.archivedChildren.length > 0
            const expanded = expandedIds.has(r.id)
            const archExpanded = expandedArchivedIds.has(r.id)
            const collapsedAlert = !expanded ? getSubrouterAlertTone(node.activeChildren) : null
            return (
              <div key={r.id} className="flex flex-col gap-2">
                {renderRouterCard(r.entry, {
                  hasChildren,
                  expanded,
                  activeChildCount: node.activeChildren.length,
                  collapsedAlert,
                })}
                {expanded && hasChildren && (
                  <div
                    className="ml-3 pl-2.5 flex flex-col gap-2"
                    style={{ borderLeft: '1px solid var(--desk-separator)' }}
                  >
                    {node.activeChildren.map((child) =>
                      renderRouterCard(child.entry, { isChild: true })
                    )}
                    {node.archivedChildren.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        <button
                          type="button"
                          aria-expanded={archExpanded}
                          onClick={() => toggleArchivedExpanded(r.id)}
                          className="rounded-md px-2.5 py-1.5 flex items-center gap-1.5 text-[length:var(--desk-fs-xs)] text-left"
                          style={{
                            background: 'var(--desk-bg-control)',
                            border: '1px solid var(--desk-border)',
                            color: 'var(--desk-text-secondary)',
                          }}
                        >
                          {archExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          <Archive size={12} />
                          <span className="tabular-nums">
                            已归档子路由 ({node.archivedChildren.length})
                          </span>
                        </button>
                        {archExpanded &&
                          node.archivedChildren.map((child) =>
                            renderRouterCard(child.entry, { isChild: true, isArchived: true })
                          )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
