import React, { useEffect, useRef } from 'react'
import { Loader2, MessageSquare, Route } from 'lucide-react'
import type { AgentSessionMeta, AgentWorkspace, RouterAgentConfig } from '@superagent/shared'
import { useI18n } from '../i18n'

export interface SessionSwitcherModalProps {
  sessions: AgentSessionMeta[]
  selectedIndex: number
  activeSessionId: string | null
  workspacesById: ReadonlyMap<string, AgentWorkspace>
  runningSessionIds: ReadonlySet<string>
  pendingApprovalSessionIds: ReadonlySet<string>
  pendingQuestionSessionIds?: ReadonlySet<string>
  groupTabCountBySessionId?: ReadonlyMap<string, number>
  routersById?: ReadonlyMap<string, Pick<RouterAgentConfig, 'id' | 'name' | 'parentRouterId' | 'archived'>>
  onHover: (index: number) => void
  onSelect: (sessionId: string) => void
  onCancel: () => void
}

function formatRelativeAge(ts: number, justNowLabel: string): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return justNowLabel
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h`
  return `${Math.floor(diffHr / 24)}d`
}

export const SessionSwitcherModal: React.FC<SessionSwitcherModalProps> = ({
  sessions,
  selectedIndex,
  activeSessionId,
  workspacesById,
  runningSessionIds,
  pendingApprovalSessionIds,
  pendingQuestionSessionIds,
  groupTabCountBySessionId,
  routersById,
  onHover,
  onSelect,
  onCancel,
}) => {
  const { l } = useI18n()
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  useEffect(() => {
    const sel = sessions[selectedIndex]
    if (!sel) return
    itemRefs.current.get(sel.id)?.scrollIntoView?.({ block: 'nearest' })
  }, [selectedIndex, sessions])

  const handlePointerMove = (idx: number, e: React.MouseEvent) => {
    const prev = lastPointerRef.current
    if (!prev) {
      lastPointerRef.current = { x: e.clientX, y: e.clientY }
      return
    }
    if (Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 4) return
    lastPointerRef.current = { x: e.clientX, y: e.clientY }
    onHover(idx)
  }

  return (
    <div
      className="absolute inset-0 flex items-center justify-center p-5 select-none desk-scrim"
      style={{
        zIndex: 80,
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={l('切换会话', 'Switch Session')}
        data-session-switcher="open"
        className="w-full max-w-[520px] max-h-[min(70vh,480px)] rounded-2xl flex flex-col overflow-hidden desk-modal"
      >
        <div
          className="px-4 py-2.5 flex items-center justify-between gap-2 shrink-0"
          style={{ borderBottom: '1px solid var(--desk-separator)' }}
        >
          <div className="flex items-center gap-2 min-w-0">
            <MessageSquare size={15} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
            <span className="font-semibold truncate" style={{ fontSize: 'var(--desk-fs-md)' }}>
              {l('切换会话', 'Switch Session')}
            </span>
            <span className="desk-chip tabular-nums shrink-0">
              {l('{count} 个最近对话', '{count} recent', { count: sessions.length })}
            </span>
          </div>
          <span
            className="shrink-0"
            style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
          >
            {l('按最近对话排序', 'Sorted by most recent')}
          </span>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-1">
          {sessions.map((ses, idx) => {
            const isSelected = idx === selectedIndex
            const isActive = ses.id === activeSessionId
            const hasPendingApproval = pendingApprovalSessionIds.has(ses.id)
            const hasPendingQuestion = Boolean(pendingQuestionSessionIds?.has(ses.id))
            const isWaiting = hasPendingApproval || hasPendingQuestion
            const waitingKind: 'both' | 'question' | 'approval' =
              hasPendingApproval && hasPendingQuestion
                ? 'both'
                : hasPendingQuestion
                  ? 'question'
                  : 'approval'
            const waitingTitle =
              waitingKind === 'both'
                ? l('待审批 / 待回答', 'Awaiting approval / answer')
                : waitingKind === 'question'
                  ? l('待回答', 'Awaiting answer')
                  : l('待审批', 'Awaiting approval')
            const isRunning = runningSessionIds.has(ses.id)
            const isRouter = ses.sessionKind === 'router'
            const routerMeta = isRouter && ses.routerId ? routersById?.get(ses.routerId) : undefined
            const parentRouterName =
              routerMeta?.parentRouterId
                ? (routersById?.get(routerMeta.parentRouterId)?.name ?? routerMeta.parentRouterId)
                : null
            const ws = ses.workspaceId ? workspacesById.get(ses.workspaceId) : undefined

            return (
              <button
                key={ses.id}
                type="button"
                ref={(el) => {
                  if (el) itemRefs.current.set(ses.id, el)
                  else itemRefs.current.delete(ses.id)
                }}
                data-session-id={ses.id}
                data-selected={isSelected ? 'true' : 'false'}
                onMouseMove={(e) => handlePointerMove(idx, e)}
                onClick={() => onSelect(ses.id)}
                className="w-full text-left rounded-xl px-3 py-2 flex items-start gap-2.5 cursor-pointer transition-colors"
                style={{
                  background: isSelected ? 'var(--desk-accent-soft)' : 'transparent',
                  border: `1px solid ${isSelected ? 'var(--desk-accent)' : 'transparent'}`,
                }}
              >
                <div className="relative w-5 h-5 flex items-center justify-center shrink-0 mt-0.5">
                  {isWaiting ? (
                    <span
                      data-waiting-dot={waitingKind}
                      className="w-2.5 h-2.5 rounded-full"
                      style={{ background: 'var(--desk-warning)' }}
                      title={waitingTitle}
                    />
                  ) : isRunning ? (
                    <Loader2 size={14} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
                  ) : isRouter ? (
                    <Route size={14} style={{ color: 'var(--desk-accent)' }} />
                  ) : (
                    <MessageSquare
                      size={14}
                      style={{ color: isSelected ? 'var(--desk-accent)' : 'var(--desk-text-secondary)' }}
                    />
                  )}
                  {ses.unread && !isWaiting && !isRunning && (
                    <span
                      data-unread-dot="true"
                      className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full"
                      style={{ background: 'var(--desk-success)' }}
                      title={l('输出已完成（未读）', 'Output finished (unread)')}
                    />
                  )}
                </div>

                <div className="min-w-0 flex-1 flex flex-col gap-0.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="font-medium truncate"
                      style={{ fontSize: 'var(--desk-fs-sm)', color: 'var(--desk-text-primary)' }}
                    >
                      {ses.groupTitle || ses.title || l('新对话', 'New Chat')}
                    </span>
                    {(() => {
                      const tabCnt = groupTabCountBySessionId?.get(ses.id) ?? 1
                      return tabCnt > 1 ? (
                        <span className="desk-chip tabular-nums shrink-0" title={l('{count} 个 Agent 页签', '{count} Agent tabs', { count: tabCnt })}>
                          {tabCnt}
                        </span>
                      ) : null
                    })()}
                    {isActive && (
                      <span className="desk-chip desk-chip-accent shrink-0">{l('当前', 'Active')}</span>
                    )}
                    {isRouter &&
                      (parentRouterName ? (
                        <span className="desk-chip shrink-0">
                          {l('子路由 · {parent}', 'Subrouter · {parent}', {
                            parent: parentRouterName,
                          })}
                        </span>
                      ) : (
                        <span className="desk-chip shrink-0">{l('路由', 'Router')}</span>
                      ))}
                    {isRouter && routerMeta?.archived && (
                      <span className="desk-chip desk-chip-warning shrink-0">
                        {l('已归档', 'Archived')}
                      </span>
                    )}
                    {ws && (
                      <span className="desk-chip shrink-0 inline-flex items-center gap-1">
                        <span
                          className="w-1.5 h-1.5 rounded-full shrink-0"
                          style={{ background: ws.color || 'var(--desk-accent)' }}
                        />
                        <span className="max-w-[90px] truncate">{ws.name}</span>
                      </span>
                    )}
                    {ses.runtimeId && ses.runtimeId !== 'builtin' && (
                      <span className="desk-chip shrink-0">{ses.runtimeId}</span>
                    )}
                  </div>
                  {ses.lastPreview && (
                    <div
                      className="truncate"
                      style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                    >
                      {ses.lastPreview}
                    </div>
                  )}
                </div>

                <span
                  className="tabular-nums shrink-0 mt-0.5"
                  style={{ fontSize: 'var(--desk-fs-xs)', color: 'var(--desk-text-secondary)' }}
                >
                  {formatRelativeAge(ses.updatedAt, l('刚刚', 'just now'))}
                </span>
              </button>
            )
          })}
        </div>

        <div
          className="px-4 py-2 shrink-0 truncate"
          style={{
            borderTop: '1px solid var(--desk-separator)',
            fontSize: 'var(--desk-fs-xs)',
            color: 'var(--desk-text-secondary)',
          }}
        >
          {l(
            'Ctrl+Tab 下一个 · Ctrl+Shift+Tab 上一个 · 松开 Ctrl / Enter 切换 · Esc 取消',
            'Ctrl+Tab Next · Ctrl+Shift+Tab Prev · Release Ctrl / Enter Switch · Esc Cancel'
          )}
        </div>
      </div>
    </div>
  )
}
