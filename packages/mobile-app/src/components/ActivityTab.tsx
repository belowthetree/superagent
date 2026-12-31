import React from 'react'
import { AlertTriangle, Bell, CheckCheck, Loader2, Pin, Trash2, X } from 'lucide-react'
import type {
  RemoteDirectorySnapshot,
  RemoteNotificationActionResult,
} from '@superagent/remote-protocol'
import type {
  AgentApprovalDecision,
  AgentQuestionResponse,
  DesktopNotification,
} from '@superagent/shared'
import { ApprovalCard, QuestionTabsGroup } from './ApprovalQuestionCards'
import { isSafeExternalHttpUrl } from '../lib/network-policy'
import { formatRelativeTimestamp } from '../lib/workspace-view-model'

export interface ActivityTabProps {
  snapshot: RemoteDirectorySnapshot | null
  onRespondApproval: (approvalId: string, decision: AgentApprovalDecision) => Promise<void>
  onRespondQuestion: (questionId: string, response: AgentQuestionResponse) => Promise<void>
  onDismissNotification: (id: string) => Promise<void>
  onDismissAllNotifications: () => Promise<void>
  onClearHistory: () => Promise<void>
  onTriggerNotificationAction: (
    notificationId: string,
    actionId: string
  ) => Promise<RemoteNotificationActionResult>
  onOpenSession: (sessionId: string) => void
  onOpenRouter: (routerId: string) => void
}

export const ActivityTab: React.FC<ActivityTabProps> = ({
  snapshot,
  onRespondApproval,
  onRespondQuestion,
  onDismissNotification,
  onDismissAllNotifications,
  onClearHistory,
  onTriggerNotificationAction,
  onOpenSession,
  onOpenRouter,
}) => {
  const approvals = snapshot?.pendingApprovals ?? []
  const questions = snapshot?.pendingQuestions ?? []
  const notifState = snapshot?.notifications
  const activeNotifs = notifState?.active ?? []
  const persistentNotifs = activeNotifs.filter((n) => n.displayMode === 'persistent')
  const transientNotifs = activeNotifs.filter((n) => n.displayMode !== 'persistent')
  const historyNotifs = (notifState?.history ?? []).slice(0, 50)

  const runningSessions = React.useMemo(() => {
    if (!snapshot) return []
    const out: Array<{ id: string; title: string; isRouter: boolean }> = []
    for (const grp of snapshot.sessionGroups) {
      for (const tab of grp.activeTabs) {
        if (tab.status === 'running') {
          out.push({ id: tab.id, title: tab.title, isRouter: false })
        }
      }
    }
    for (const r of snapshot.routers) {
      for (const s of r.routerRunSessions) {
        if (s.status === 'running') {
          out.push({ id: s.id, title: `[路由] ${s.title}`, isRouter: true })
        }
      }
    }
    return out
  }, [snapshot])

  const handleAction = async (notif: DesktopNotification, actionId: string) => {
    const res = await onTriggerNotificationAction(notif.id, actionId)
    if (res.clientNavigation) {
      const nav = res.clientNavigation
      if (nav.kind === 'focus-session') onOpenSession(nav.sessionId)
      else if (nav.kind === 'open-router-viewer') onOpenRouter(nav.routerId)
      else if (nav.kind === 'open-url') {
        if (isSafeExternalHttpUrl(nav.url)) {
          window.open(nav.url, '_blank', 'noopener,noreferrer')
        }
      }
      else if (nav.kind === 'copy') void navigator.clipboard?.writeText(nav.copyText).catch(() => undefined)
    } else if (res.sessionId) {
      onOpenSession(res.sessionId)
    }
  }

  const renderNotifCard = (n: DesktopNotification, isHistory = false) => (
    <div
      key={n.id}
      className="m-card p-3 flex flex-col gap-1.5"
      style={isHistory ? { color: 'var(--desk-text-secondary)' } : undefined}
    >
      <div className="flex items-start gap-2">
        {n.displayMode === 'persistent' && (
          <Pin size={12} className="mt-1 shrink-0" style={{ color: 'var(--desk-warning)' }} />
        )}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-semibold text-[length:var(--desk-fs-base)] truncate">{n.title}</span>
            {n.trustLevel === 'untrusted-trigger' && (
              <span className="m-chip m-chip-warning text-[length:var(--desk-fs-xs)]">
                <AlertTriangle size={10} />
                untrusted-trigger
              </span>
            )}
          </div>
          <div className="text-[length:var(--desk-fs-sm)] mt-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
            {n.message}
          </div>
        </div>
        {!isHistory && (
          <button
            type="button"
            onClick={() => void onDismissNotification(n.id)}
            className="p-1 rounded-md shrink-0"
            aria-label="关闭通知"
          >
            <X size={14} />
          </button>
        )}
      </div>

      {n.actions.length > 0 && (
        <div className="flex flex-col gap-1.5 pt-1">
          {n.actions.map((act) => (
            <div key={act.id} className="flex flex-col gap-1">
              {act.kind === 'send-to-router' && act.prompt && (
                <div className="m-code px-2 py-1 text-[length:var(--desk-fs-xs)] font-mono break-words">
                  Prompt 预览：{act.prompt}
                </div>
              )}
              <button
                type="button"
                onClick={() => void handleAction(n, act.id)}
                className="m-btn text-[length:var(--desk-fs-sm)] py-1.5 self-start"
              >
                {act.label}
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
        {n.routerName ?? n.routerId} · {formatRelativeTimestamp(n.updatedAt)}
      </div>
    </div>
  )

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full overflow-hidden">
      <div
        className="safe-top safe-x pb-2.5 flex items-center justify-between shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div>
          <div className="font-semibold text-[length:var(--desk-fs-lg)]">动态收件箱</div>
          <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
            审批、提问、路由通知与运行总览
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          {activeNotifs.length > 0 && (
            <button type="button" onClick={() => void onDismissAllNotifications()} className="m-btn p-1.5" aria-label="全部已读">
              <CheckCheck size={15} />
            </button>
          )}
          {historyNotifs.length > 0 && (
            <button type="button" onClick={() => void onClearHistory()} className="m-btn p-1.5" aria-label="清空历史">
              <Trash2 size={15} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x py-3">
        <div className="flex flex-col gap-3 pb-2">
        {approvals.map((a) => (
          <ApprovalCard key={a.approvalId} approval={a} onRespond={onRespondApproval} />
        ))}
        <QuestionTabsGroup questions={questions} onRespond={onRespondQuestion} />

        {runningSessions.length > 0 && (
          <div className="m-card p-3 flex flex-col gap-2">
            <div className="text-[length:var(--desk-fs-xs)] font-semibold flex items-center gap-1.5" style={{ color: 'var(--desk-text-secondary)' }}>
              <Loader2 size={12} className="animate-spin" style={{ color: 'var(--desk-info)' }} />
              运行中 ({runningSessions.length})
            </div>
            {runningSessions.map((rs) => (
              <button
                key={rs.id}
                type="button"
                onClick={() => onOpenSession(rs.id)}
                className="rounded-lg px-2.5 py-2 text-left text-[length:var(--desk-fs-sm)] font-medium truncate"
                style={{ background: 'var(--desk-bg-control)' }}
              >
                {rs.title}
              </button>
            ))}
          </div>
        )}

        {persistentNotifs.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-[length:var(--desk-fs-xs)] font-semibold px-1" style={{ color: 'var(--desk-warning)' }}>
              常驻告警 ({persistentNotifs.length})
            </div>
            {persistentNotifs.map((n) => renderNotifCard(n))}
          </div>
        )}

        {transientNotifs.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-[length:var(--desk-fs-xs)] font-semibold px-1" style={{ color: 'var(--desk-text-secondary)' }}>
              最新通知 ({transientNotifs.length})
            </div>
            {transientNotifs.map((n) => renderNotifCard(n))}
          </div>
        )}

        {historyNotifs.length > 0 && (
          <div className="flex flex-col gap-2">
            <div className="text-[length:var(--desk-fs-xs)] font-semibold px-1" style={{ color: 'var(--desk-text-secondary)' }}>
              历史记录 ({historyNotifs.length})
            </div>
            {historyNotifs.map((n) => renderNotifCard(n, true))}
          </div>
        )}

        {approvals.length === 0 &&
          questions.length === 0 &&
          activeNotifs.length === 0 &&
          historyNotifs.length === 0 &&
          runningSessions.length === 0 && (
            <div className="m-card p-8 flex flex-col items-center gap-2 text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
              <Bell size={22} className="opacity-40" />
              <span>一切安静，暂无待处理动态。</span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
