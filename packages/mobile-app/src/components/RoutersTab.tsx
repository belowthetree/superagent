import React from 'react'
import { AlertTriangle, ChevronRight, Mail, Play, Route } from 'lucide-react'
import type { RemoteDirectorySnapshot } from '@superagent/remote-protocol'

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
  const routers = snapshot?.routers ?? []

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <div
        className="safe-top safe-x pb-2.5 shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div className="font-semibold text-[length:var(--desk-fs-lg)]">路由 Agent</div>
        <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
          管理主路由会话、后台触发会话、进度与钩子
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-3">
        <div className="flex flex-col gap-2.5 pb-2">
        {!connected && routers.length === 0 && (
          <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
            尚未连接电脑主机。
          </div>
        )}

        {connected && routers.length === 0 && (
          <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
            暂无路由或当前设备无 router.read 权限。
          </div>
        )}

        {routers.map((entry) => {
          const s = entry.summary
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => onSelectRouter(s.id)}
              className="m-card p-3 flex flex-col gap-2 text-left active:bg-[var(--desk-bg-active)]!"
            >
              <div className="flex items-center gap-2">
                <Route size={15} style={{ color: 'var(--desk-accent)' }} />
                <span className="font-semibold text-[length:var(--desk-fs-md)] flex-1 truncate">{s.name}</span>
                <span className={`m-chip ${s.enabled ? 'm-chip-success' : ''}`}>
                  {s.enabled ? '启用' : '停用'}
                </span>
                <span className="m-chip">{s.scopeMode}</span>
                <ChevronRight size={15} style={{ color: 'var(--desk-text-secondary)' }} />
              </div>

              {s.description && (
                <div className="text-[length:var(--desk-fs-sm)] line-clamp-2" style={{ color: 'var(--desk-text-secondary)' }}>
                  {s.description}
                </div>
              )}

              <div className="flex items-center gap-1.5 flex-wrap">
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
                <span className="m-chip">
                  {entry.routerRunSessions.length} 路由会话
                </span>
                <span className="m-chip">
                  {entry.managedWorkspaceIds.length} 工作区
                </span>
              </div>
            </button>
          )
        })}
        </div>
      </div>
    </div>
  )
}
