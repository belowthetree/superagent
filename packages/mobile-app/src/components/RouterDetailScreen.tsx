import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ChevronRight,
  FolderOpen,
  GitBranch,
  Loader2,
  MessageSquare,
  RefreshCw,
  Send,
  Webhook,
  Zap,
} from 'lucide-react'
import type { RemoteDirectorySnapshot } from '@superagent/remote-protocol'
import type {
  RouterViewerDetail,
  TriggerDetailBlock,
  TriggerProgressItem,
} from '@superagent/shared'
import {
  buildFailureAnalysisPrompt,
  buildRouterSessionsViewModel,
  findRouterEntry,
  partitionProgressItems,
} from '../lib/router-view-model'
import { formatRelativeTimestamp } from '../lib/workspace-view-model'

type DetailTab = 'sessions' | 'progress' | 'hooks' | 'triggers'

export interface RouterDetailScreenProps {
  routerId: string
  snapshot: RemoteDirectorySnapshot | null
  invoke: <T = unknown>(method: string, params?: unknown) => Promise<T>
  onBack: () => void
  onSelectRouter?: (routerId: string) => void
  onRefreshDirectory?: () => Promise<unknown> | void
  onOpenSession: (sessionId: string) => void
  onSendToRouter: (routerId: string, prompt: string) => Promise<void>
}

export const RouterDetailScreen: React.FC<RouterDetailScreenProps> = ({
  routerId,
  snapshot,
  invoke,
  onBack,
  onSelectRouter,
  onRefreshDirectory,
  onOpenSession,
  onSendToRouter,
}) => {
  const [tab, setTab] = useState<DetailTab>('sessions')
  const [detail, setDetail] = useState<RouterViewerDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restoreMsg, setRestoreMsg] = useState<string | null>(null)
  const [lazyDetails, setLazyDetails] = useState<Record<string, TriggerDetailBlock[]>>({})
  const [loadingItemId, setLoadingItemId] = useState<string | null>(null)
  const [probeMsg, setProbeMsg] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)

  const entry = useMemo(() => findRouterEntry(snapshot, routerId), [snapshot, routerId])
  const isArchived = Boolean(entry?.summary.archived ?? detail?.router.archived)
  const parentId =
    entry?.summary.parentRouterId ??
    detail?.parentRouter?.id ??
    detail?.router.parentRouterId
  const parentName =
    detail?.parentRouter?.name ??
    entry?.summary.parentRouterName ??
    (parentId ? findRouterEntry(snapshot, parentId)?.summary.name : undefined) ??
    parentId
  const statusBrief = detail?.router.statusBrief ?? entry?.summary.statusBrief
  const sessionsVm = useMemo(
    () => (entry && snapshot ? buildRouterSessionsViewModel(entry, snapshot.workspaces) : null),
    [entry, snapshot]
  )

  const refreshDetail = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await invoke<RouterViewerDetail | null>('router.getViewerDetail', { routerId })
      setDetail(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [invoke, routerId])

  const handleRestoreSubrouter = async () => {
    if (restoring) return
    setRestoring(true)
    setRestoreMsg(null)
    setError(null)
    try {
      const res = await invoke<{
        ok: boolean
        errorCode?: string
        error?: string
      }>('router.restoreSubrouter', { routerId, clampToParent: true })
      if (!res?.ok) {
        if (res?.errorCode === 'SCOPE_REQUIRES_EXPLICIT_OVERRIDE') {
          setError('父路由作用域已收紧，请在桌面端「设置 → 智能体」调整子路由作用域后恢复')
        } else {
          setError(res?.error || '恢复子路由失败')
        }
        return
      }
      setRestoreMsg('已恢复该子路由')
      await Promise.all([
        refreshDetail(),
        Promise.resolve(onRefreshDirectory?.()).catch(() => undefined),
      ])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setRestoring(false)
    }
  }

  useEffect(() => {
    void refreshDetail()
    void invoke('router.setViewerActive', { active: true, routerId }).catch(() => undefined)
    return () => {
      void invoke('router.setViewerActive', { active: false, routerId }).catch(() => undefined)
    }
  }, [invoke, routerId, refreshDetail])

  const loadLazyItem = async (triggerId: string, item: TriggerProgressItem) => {
    const key = `${triggerId}:${item.id}`
    if (lazyDetails[key]) return
    setLoadingItemId(key)
    try {
      const blocks = await invoke<TriggerDetailBlock[] | null>('router.fetchTriggerItemDetail', {
        triggerId,
        itemId: item.id,
      })
      if (blocks) {
        setLazyDetails((prev) => ({ ...prev, [key]: blocks }))
      }
    } finally {
      setLoadingItemId(null)
    }
  }

  const renderBlocks = (blocks: readonly TriggerDetailBlock[]) => (
    <div className="flex flex-col gap-1.5 mt-2">
      {blocks.map((block, idx) => {
        if (block.type === 'kv') {
          return (
            <div key={idx} className="m-card p-2 text-[length:var(--desk-fs-xs)] font-mono">
              {block.title && <div className="font-semibold mb-1">{block.title}</div>}
              {block.rows.map((r, ri) => (
                <div key={ri} className="flex justify-between gap-2">
                  <span style={{ color: 'var(--desk-text-secondary)' }}>{r.label}</span>
                  <span className="truncate">{r.value}</span>
                </div>
              ))}
            </div>
          )
        }
        if (block.type === 'steps') {
          return (
            <div key={idx} className="m-card p-2 text-[length:var(--desk-fs-xs)] flex flex-col gap-1">
              {block.title && <div className="font-semibold">{block.title}</div>}
              {block.steps.map((st) => (
                <div key={st.id} className="flex items-center justify-between gap-2">
                  <span className="truncate">{st.label}</span>
                  <span className={`m-chip ${st.status === 'failed' ? 'm-chip-danger' : st.status === 'success' ? 'm-chip-success' : ''}`}>
                    {st.status}
                  </span>
                </div>
              ))}
            </div>
          )
        }
        if (block.type === 'log-tail') {
          return (
            <pre key={idx} className="m-card p-2 text-[length:var(--desk-fs-xs)] font-mono m-0 overflow-x-auto max-h-[160px]">
              {block.lines.join('\n')}
            </pre>
          )
        }
        if (block.type === 'markdown') {
          return (
            <div key={idx} className="m-card p-2 text-[length:var(--desk-fs-xs)]">
              {block.content}
            </div>
          )
        }
        return null
      })}
    </div>
  )

  return (
    <div className="flex flex-col flex-1 min-h-0 h-full overflow-hidden" style={{ background: 'var(--desk-bg-solid)' }}>
      {/* Top header */}
      <div
        className="safe-top safe-x pb-2.5 flex items-center gap-2 shrink-0"
        style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}
      >
        <button
          type="button"
          onClick={onBack}
          className="m-icon-btn -ml-1.5"
          style={{ color: 'var(--desk-text-primary)' }}
          aria-label="返回"
        >
          <ArrowLeft size={20} />
        </button>
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="font-semibold text-[length:var(--desk-fs-lg)] truncate">
              {entry?.summary.name ?? detail?.router.name ?? routerId}
            </div>
            {isArchived && <span className="m-chip m-chip-warning shrink-0">已归档</span>}
          </div>
          <div className="flex items-center gap-1 text-[length:var(--desk-fs-xs)] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
            {parentId && (
              <>
                <button
                  type="button"
                  onClick={() => onSelectRouter?.(parentId)}
                  className="underline shrink-0"
                >
                  {parentName}
                </button>
                <span>›</span>
              </>
            )}
            <span className="truncate">
              作用域：{entry?.summary.scopeMode ?? detail?.router.scope.mode ?? '—'}
            </span>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void refreshDetail()}
          className="m-btn p-1.5"
          aria-label="刷新"
        >
          <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {/* 4 segmented tabs */}
      <div className="safe-x py-2 shrink-0" style={{ background: 'var(--desk-bg-surface)', borderBottom: '1px solid var(--desk-separator)' }}>
        <div className="m-segmented grid-cols-4">
          {([
            { id: 'sessions', label: '会话', icon: MessageSquare },
            { id: 'progress', label: '进度', icon: Activity },
            { id: 'hooks', label: '钩子', icon: Webhook },
            { id: 'triggers', label: '触发器', icon: Zap },
          ] as const).map((it) => {
            const Icon = it.icon
            const active = tab === it.id
            return (
              <button
                key={it.id}
                type="button"
                data-active={active}
                onClick={() => setTab(it.id)}
                className="m-segmented-item"
              >
                <Icon size={12} />
                <span>{it.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain safe-x pt-3 safe-bottom">
        <div className="flex flex-col gap-3 pb-2">
        {error && (
          <div className="m-card p-2.5 text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-danger)', borderColor: 'var(--desk-danger)' }}>
            {error}
          </div>
        )}
        {restoreMsg && (
          <div className="m-card p-2.5 text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-success)' }}>
            {restoreMsg}
          </div>
        )}
        {isArchived && (
          <div className="m-card p-3 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Archive size={15} className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }} />
              <span className="text-[length:var(--desk-fs-sm)] truncate">
                该子路由已归档（只读查看）
              </span>
            </div>
            <button
              type="button"
              disabled={restoring}
              onClick={() => void handleRestoreSubrouter()}
              className="m-btn m-btn-primary text-[length:var(--desk-fs-xs)] py-1.5 px-2.5 shrink-0"
            >
              <ArchiveRestore size={12} />
              <span>{restoring ? '恢复中…' : '恢复子路由'}</span>
            </button>
          </div>
        )}
        {statusBrief?.text && (
          <div
            className="m-card px-3 py-2 text-[length:var(--desk-fs-sm)]"
            style={{ color: 'var(--desk-text-secondary)' }}
          >
            {statusBrief.text}
          </div>
        )}

        {/* Segment 1: 3-category Sessions */}
        {tab === 'sessions' && sessionsVm && (
          <>
            <div className="m-card p-3 flex flex-col gap-2">
              <div className="text-[length:var(--desk-fs-xs)] font-semibold" style={{ color: 'var(--desk-text-secondary)' }}>
                ① 主路由会话
              </div>
              {sessionsVm.primarySession ? (
                <button
                  type="button"
                  onClick={() => onOpenSession(sessionsVm.primarySession!.id)}
                  className="flex items-center justify-between gap-2 text-left rounded-xl p-2.5"
                  style={{ background: 'var(--desk-accent-soft)' }}
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-[length:var(--desk-fs-base)] truncate">
                      {sessionsVm.primarySession.title}
                    </div>
                    {sessionsVm.primarySession.lastPreview && (
                      <div className="text-[length:var(--desk-fs-xs)] truncate mt-0.5" style={{ color: 'var(--desk-text-secondary)' }}>
                        {sessionsVm.primarySession.lastPreview}
                      </div>
                    )}
                  </div>
                  <ChevronRight size={16} />
                </button>
              ) : (
                <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                  尚未初始化主路由会话
                </div>
              )}
            </div>

            <div className="m-card p-3 flex flex-col gap-2">
              <div className="text-[length:var(--desk-fs-xs)] font-semibold" style={{ color: 'var(--desk-text-secondary)' }}>
                ② 后台触发与历史路由会话 ({sessionsVm.backgroundActiveSessions.length + sessionsVm.backgroundArchivedSessions.length})
              </div>
              {sessionsVm.backgroundActiveSessions.map((s) => (
                <div key={s.id} className="flex items-center gap-2 py-1.5" style={{ borderBottom: '1px solid var(--desk-separator)' }}>
                  <button
                    type="button"
                    onClick={() => onOpenSession(s.id)}
                    className="flex-1 min-w-0 text-left"
                  >
                    <div className="text-[length:var(--desk-fs-base)] font-medium truncate">{s.title}</div>
                    <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {formatRelativeTimestamp(s.updatedAt)} · {s.messageCount} 条消息
                    </div>
                  </button>
                  {!isArchived && (
                    <button
                      type="button"
                      className="m-btn p-1.5"
                      aria-label="归档"
                      onClick={() => void invoke('router.archiveSession', { sessionId: s.id, archived: true }).then(() => refreshDetail())}
                    >
                      <Archive size={13} />
                    </button>
                  )}
                </div>
              ))}
              {sessionsVm.backgroundArchivedSessions.map((s) => (
                <div key={s.id} className="flex items-center gap-2 py-1.5" style={{ borderBottom: '1px solid var(--desk-separator)', color: 'var(--desk-text-secondary)' }}>
                  <button
                    type="button"
                    onClick={() => onOpenSession(s.id)}
                    className="flex-1 min-w-0 text-left"
                  >
                    <div className="text-[length:var(--desk-fs-base)] truncate">{s.title}（已归档）</div>
                    <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {formatRelativeTimestamp(s.updatedAt)}
                    </div>
                  </button>
                  {!isArchived && (
                    <button
                      type="button"
                      className="m-btn p-1.5"
                      aria-label="恢复"
                      onClick={() => void invoke('router.restoreSession', { sessionId: s.id }).then(() => refreshDetail())}
                    >
                      <ArchiveRestore size={13} />
                    </button>
                  )}
                </div>
              ))}
              {sessionsVm.backgroundActiveSessions.length === 0 &&
                sessionsVm.backgroundArchivedSessions.length === 0 && (
                  <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                    暂无后台触发会话
                  </div>
                )}
            </div>

            <div className="m-card p-3 flex flex-col gap-2">
              <div className="text-[length:var(--desk-fs-xs)] font-semibold" style={{ color: 'var(--desk-text-secondary)' }}>
                ③ 受管工作区与近期派发链
              </div>
              <div className="flex flex-wrap gap-1.5">
                {sessionsVm.managedWorkspaces.map((w) => (
                  <span key={w.id} className="m-chip">
                    <FolderOpen size={11} />
                    {w.name}
                  </span>
                ))}
                {sessionsVm.managedWorkspaces.length === 0 && (
                  <span className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                    无受管工作区
                  </span>
                )}
              </div>
              {sessionsVm.recentDispatches.map((d) => (
                <button
                  key={d.dispatchId}
                  type="button"
                  onClick={() => d.targetKind === 'session' && onOpenSession(d.targetId)}
                  className="m-card p-2 flex items-center gap-2 text-left"
                >
                  <Send size={12} className="shrink-0" style={{ color: 'var(--desk-accent)' }} />
                  <div className="flex-1 min-w-0">
                    <div className="text-[length:var(--desk-fs-sm)] truncate">{d.prompt}</div>
                    <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {d.targetKind} · {d.status} · {formatRelativeTimestamp(d.updatedAt)}
                    </div>
                  </div>
                  <ChevronRight size={14} />
                </button>
              ))}
            </div>
          </>
        )}

        {/* Segment 2: Progress (git.local / github.repo + lazy Jobs/Steps) */}
        {tab === 'progress' && (
          <>
            {(detail?.triggers ?? []).map((trg) => {
              const snap = trg.snapshot
              const { activeItems, finishedItems } = partitionProgressItems(snap)
              const renderItem = (item: TriggerProgressItem) => {
                const key = `${trg.config.id}:${item.id}`
                const loaded = lazyDetails[key]
                return (
                  <div
                    key={item.id}
                    className="m-card p-2.5 flex flex-col gap-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[length:var(--desk-fs-sm)] font-medium truncate">{item.title}</span>
                      <span
                        className={`m-chip shrink-0 ${
                          item.status === 'failed'
                            ? 'm-chip-danger'
                            : item.status === 'success'
                              ? 'm-chip-success'
                              : item.status === 'running'
                                ? 'm-chip-running'
                                : ''
                        }`}
                      >
                        {item.status}
                      </span>
                    </div>
                    {item.subtitle && (
                      <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                        {item.subtitle}
                      </div>
                    )}
                    {item.metrics && item.metrics.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {item.metrics.map((m, mi) => (
                          <span key={mi} className="m-chip font-mono text-[length:var(--desk-fs-xs)]">
                            {m.label}: {m.value}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className="flex items-center gap-2 flex-wrap">
                      {item.hasLazyDetail && (
                        <button
                          type="button"
                          onClick={() => void loadLazyItem(trg.config.id, item)}
                          className="m-btn text-[length:var(--desk-fs-xs)] py-1 px-2"
                        >
                          {loadingItemId === key && <Loader2 size={11} className="animate-spin" />}
                          {loaded ? '已加载详情' : '查看 Jobs / Steps'}
                        </button>
                      )}
                      {!isArchived && item.status === 'failed' && (
                        <button
                          type="button"
                          className="m-btn m-btn-danger text-[length:var(--desk-fs-xs)] py-1 px-2"
                          onClick={() =>
                            void onSendToRouter(
                              routerId,
                              buildFailureAnalysisPrompt(trg.config.name, item)
                            )
                          }
                        >
                          让路由分析失败原因
                        </button>
                      )}
                    </div>
                    {item.detailBlocks && renderBlocks(item.detailBlocks)}
                    {loaded && renderBlocks(loaded)}
                  </div>
                )
              }

              return (
                <div key={trg.config.id} className="m-card p-3 flex flex-col gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <GitBranch size={14} style={{ color: 'var(--desk-accent)' }} />
                      <span className="font-semibold text-[length:var(--desk-fs-base)] truncate">{trg.config.name}</span>
                      <span className="m-chip text-[length:var(--desk-fs-xs)]">{trg.config.providerType}</span>
                    </div>
                    {!isArchived && (
                      <button
                        type="button"
                        className="m-btn p-1.5"
                        onClick={() =>
                          void invoke('router.refreshTriggerProgress', { triggerId: trg.config.id }).then(() =>
                            refreshDetail()
                          )
                        }
                      >
                        <RefreshCw size={12} />
                      </button>
                    )}
                  </div>
                  {snap?.headline && (
                    <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {snap.headline}
                    </div>
                  )}
                  {snap?.badges && snap.badges.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {snap.badges.map((b, bi) => (
                        <span key={bi} className="m-chip font-mono text-[length:var(--desk-fs-xs)]">
                          {b.label}: {b.value}
                        </span>
                      ))}
                    </div>
                  )}
                  {activeItems.map(renderItem)}
                  {finishedItems.map(renderItem)}
                  {activeItems.length === 0 && finishedItems.length === 0 && (
                    <div className="text-[length:var(--desk-fs-sm)]" style={{ color: 'var(--desk-text-secondary)' }}>
                      暂无进度条目
                    </div>
                  )}
                </div>
              )
            })}
            {(detail?.triggers ?? []).length === 0 && (
              <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
                该路由暂无配置触发器
              </div>
            )}
          </>
        )}

        {/* Segment 3: Hooks */}
        {tab === 'hooks' && (
          <div className="flex flex-col gap-2">
            {(detail?.hooks ?? []).map((hook) => (
              <div key={hook.id} className="m-card p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-[length:var(--desk-fs-base)] truncate">{hook.label}</div>
                    <div className="text-[length:var(--desk-fs-xs)] font-mono" style={{ color: 'var(--desk-text-secondary)' }}>
                      {hook.point}
                    </div>
                  </div>
                  {hook.configurable && (
                    <input
                      type="checkbox"
                      disabled={isArchived}
                      checked={hook.enabled}
                      onChange={() =>
                        void invoke('router.setHookEnabled', {
                          hookId: hook.id,
                          enabled: !hook.enabled,
                        }).then(() => refreshDetail())
                      }
                    />
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5 text-[length:var(--desk-fs-xs)] font-mono">
                  <span className="m-chip">命中 {hook.hitCount}</span>
                  <span className="m-chip">丢弃 {hook.dropCount}</span>
                  <span className="m-chip m-chip-warning">拦截 {hook.blockCount}</span>
                  <span className="m-chip m-chip-danger">报错 {hook.errorCount}</span>
                </div>
              </div>
            ))}
            {(detail?.hooks ?? []).length === 0 && (
              <div className="m-card p-6 text-center text-[length:var(--desk-fs-base)]" style={{ color: 'var(--desk-text-secondary)' }}>
                暂无注册钩子
              </div>
            )}
          </div>
        )}

        {/* Segment 4: Triggers */}
        {tab === 'triggers' && (
          <div className="flex flex-col gap-2">
            {(detail?.triggers ?? []).map((trg) => (
              <div key={trg.config.id} className="m-card p-3 flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold text-[length:var(--desk-fs-base)] truncate">{trg.config.name}</div>
                    <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {trg.providerLabel} · 命中 {trg.runtime.hitCount} 次
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={isArchived}
                    checked={trg.config.enabled}
                    onChange={() =>
                      void invoke('router.toggleTrigger', {
                        id: trg.config.id,
                        enabled: !trg.config.enabled,
                      }).then(() => refreshDetail())
                    }
                  />
                </div>
                <div className="flex items-center gap-2">
                  <span
                    className={`m-chip ${
                      trg.runtime.status === 'active'
                        ? 'm-chip-success'
                        : trg.runtime.status === 'error'
                          ? 'm-chip-danger'
                          : ''
                    }`}
                  >
                    {trg.runtime.status}
                  </span>
                  {!isArchived && (
                    <button
                      type="button"
                      className="m-btn text-[length:var(--desk-fs-xs)] py-1 px-2"
                      onClick={() =>
                        void invoke<{ ok: boolean; summary?: string; error?: string }>('router.probeTrigger', {
                          id: trg.config.id,
                        }).then((res) => {
                          setProbeMsg((prev) => ({
                            ...prev,
                            [trg.config.id]: res.ok ? `探测正常：${res.summary ?? 'OK'}` : `失败：${res.error ?? 'Error'}`,
                          }))
                        })
                      }
                    >
                      手动 Probe
                    </button>
                  )}
                </div>
                {probeMsg[trg.config.id] && (
                  <div className="text-[length:var(--desk-fs-xs)]" style={{ color: 'var(--desk-text-secondary)' }}>
                    {probeMsg[trg.config.id]}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        </div>
      </div>
    </div>
  )
}
