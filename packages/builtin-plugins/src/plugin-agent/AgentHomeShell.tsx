import React, { useEffect, useState } from 'react'
import { Bot, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import {
  getDeckDirections,
  type AgentOverlayContext,
  type AgentStatusSummary,
  type DeckState,
} from '@superagent/shared'
import { AgentPanel, type AgentPanelRpcLike } from './AgentPanel'
import { RouterViewerPanel } from './router-viewer/RouterViewerPanel'
import type { PluginDetailSlotRequest } from './router-viewer/detail-renderer-registry'
import { useI18n } from '../i18n'

export interface AgentHomeShellProps {
  rpc: AgentPanelRpcLike
  displayId?: string
  deckState: DeckState
  initialContext?: AgentOverlayContext | null
  reducedMotion?: boolean
  onSwitchToDeck: () => void
  onFocusHome: () => void
  renderPluginDetailSlot?: (req: PluginDetailSlotRequest) => React.ReactNode
}

/**
 * 持久化全工作区智体主页窗口外壳（`#agent-home`）。
 * 保持全宽对话与工作区侧栏持续挂载，避免丢失草稿或流式输出；
 * 当 `phase === 'deck'` 或 `'desktop'` 时滑出屏幕边缘，仅保留磨砂露边条。
 */
export const AgentHomeShell: React.FC<AgentHomeShellProps> = ({
  rpc,
  displayId,
  deckState,
  initialContext,
  reducedMotion = false,
  onSwitchToDeck,
  onFocusHome,
  renderPluginDetailSlot,
}) => {
  const { l } = useI18n()
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary>({
    runningCount: 0,
    waitingApprovalCount: 0,
    activeRuns: [],
  })
  const [localSessionContext, setLocalSessionContext] = useState<AgentOverlayContext | null>(null)

  useEffect(() => {
    setLocalSessionContext(null)
  }, [initialContext])

  useEffect(() => {
    void rpc
      .invoke<AgentStatusSummary>('agent.getStatus')
      .then((s) => s && setAgentStatus(s))
      .catch(() => undefined)
    return rpc.on<AgentStatusSummary>('agent:status', (s) => {
      if (s) setAgentStatus(s)
    })
  }, [rpc])

  const isPeek = deckState.phase === 'deck' || deckState.phase === 'desktop'
  const isRouterViewer = deckState.phase === 'router-viewer'
  const isDesktop = deckState.phase === 'desktop'
  const isRight = deckState.pagerSide === 'right'
  const { returnDir, enterDir } = getDeckDirections(deckState.pagerSide)
  const peekW = deckState.peekWidthDip || 48
  const isCompactPeek = peekW <= 40
  const fullW = deckState.workAreaDip?.w ?? (typeof window !== 'undefined' ? window.innerWidth : 1280)
  const fullH = deckState.workAreaDip?.h ?? (typeof window !== 'undefined' ? window.innerHeight : 760)

  // 严格区分两类 48px 露边：
  // - deck/desktop: 原生 agentHomeWindow 物理收缩到 48px 窄条
  // - router-viewer: 原生 agentHomeWindow 保持 fullW 全宽；Viewer 占 fullW - peekW，enterDir 边缘渲染 48px 返回对话 DOM 条
  const slideOffsetX = isPeek ? (isRight ? -(fullW - peekW) : fullW - peekW) : 0
  const returnLabel = returnDir === 'l' ? 'Win+←' : 'Win+→'
  const backToChatLabel = enterDir === 'r' ? 'Win+→' : 'Win+←'
  const viewerW = Math.max(320, fullW - peekW)
  const effectiveContext = localSessionContext ?? initialContext

  const handleOpenSessionFromViewer = (sessionId: string) => {
    setLocalSessionContext({ focusSessionId: sessionId, nonce: Date.now() })
    onFocusHome()
  }

  return (
    <div
      className="fixed inset-0 overflow-hidden bg-transparent"
      style={{
        width: '100vw',
        height: '100vh',
      }}
    >
      {/* 路由 Agent 查看器视图（在 home 态滑出视口，在 router-viewer 态滑入并留出 48px 内部返回条） */}
      {!isPeek && (
        <div
          className="fixed top-0 bottom-0 overflow-hidden"
          style={{
            ...(isRight ? { left: 0 } : { right: 0 }),
            width: viewerW,
            height: fullH,
            transform: isRouterViewer
              ? 'translate3d(0, 0, 0)'
              : isRight
                ? `translate3d(-${viewerW}px, 0, 0)`
                : `translate3d(${viewerW}px, 0, 0)`,
            transition: reducedMotion ? 'none' : 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
            pointerEvents: isRouterViewer ? 'auto' : 'none',
            zIndex: isRouterViewer ? 2 : 0,
          }}
          aria-hidden={!isRouterViewer}
        >
          <RouterViewerPanel
            rpc={rpc}
            pagerSide={deckState.pagerSide}
            active={isRouterViewer}
            reducedMotion={reducedMotion}
            preferredRouterId={effectiveContext?.focusRouterId}
            onReturnToChat={onFocusHome}
            onOpenSession={handleOpenSessionFromViewer}
            renderPluginDetailSlot={renderPluginDetailSlot}
          />
        </div>
      )}

      {/* 对话主页视图 */}
      <div
        className="relative flex flex-col overflow-hidden"
        style={{
          position: 'fixed',
          ...(isRight ? { left: 0 } : { right: 0 }),
          top: 0,
          width: fullW,
          height: fullH,
          transform: isRouterViewer
            ? isRight
              ? `translate3d(${viewerW}px, 0, 0)`
              : `translate3d(-${viewerW}px, 0, 0)`
            : `translate3d(${slideOffsetX}px, 0, 0)`,
          transition: reducedMotion ? 'none' : 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)',
          background: 'var(--desk-bg-solid)',
          borderRight: isRight ? '1px solid var(--desk-border)' : undefined,
          borderLeft: !isRight ? '1px solid var(--desk-border)' : undefined,
          boxShadow: isPeek || isRouterViewer
            ? isRight
              ? '10px 0 32px rgba(15, 23, 42, 0.12)'
              : '-10px 0 32px rgba(15, 23, 42, 0.12)'
            : undefined,
          zIndex: isRouterViewer ? 3 : 1,
        }}
      >
        <div
          className="w-full h-full"
          style={{
            pointerEvents: isPeek || isRouterViewer ? 'none' : 'auto',
            opacity: isPeek || isRouterViewer ? 0.35 : 1,
            transition: reducedMotion ? 'none' : 'opacity 180ms ease',
          }}
        >
          <AgentPanel
            rpc={rpc}
            activeDisplayId={displayId}
            initialContext={effectiveContext}
            active={!isPeek && !isRouterViewer}
            variant="home"
            deckState={deckState}
            onSwitchToDeck={onSwitchToDeck}
            onClose={onSwitchToDeck}
          />
        </div>

        {/* router-viewer 态下的 48px 内部 DOM 返回对话露边条（贴 enterDir 缘） */}
        {isRouterViewer && (
          <button
            type="button"
            onClick={onFocusHome}
            title={l('返回对话 ({key} / Win+S / 点击)', 'Back to Chat ({key} / Win+S / click)', { key: backToChatLabel })}
            aria-label={l('返回对话', 'Back to Chat')}
            className="absolute top-0 bottom-0 flex flex-col items-center justify-between py-4 cursor-pointer select-none transition-colors hover:opacity-100"
            style={{
              width: `${peekW}px`,
              ...(isRight ? { left: 0 } : { right: 0 }),
              background: 'var(--desk-bg-surface-strong)',
              color: 'var(--desk-text-primary)',
              borderRight: isRight ? '1px solid var(--desk-separator)' : undefined,
              borderLeft: !isRight ? '1px solid var(--desk-separator)' : undefined,
              zIndex: 5,
            }}
          >
            <div
              className={`${isCompactPeek ? 'w-7 h-7' : 'w-8 h-8'} rounded-xl flex items-center justify-center`}
              style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
            >
              <Bot size={isCompactPeek ? 13 : 15} />
            </div>
            <div className="flex flex-col items-center gap-1.5 opacity-85">
              <div className="w-1 h-12 rounded-full" style={{ background: 'var(--desk-text-secondary)' }} />
              {isRight ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
              <span className="text-[10px] font-medium" style={{ writingMode: 'vertical-rl' }}>
                {l('返回对话', 'Back to Chat')}
              </span>
            </div>
            <div className="text-[10px] font-medium tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
              {backToChatLabel}
            </div>
          </button>
        )}

        {/* deck / desktop 折叠时在朝向舞台的边缘渲染的磨砂可交互露边条 */}
        {isPeek && (
          <button
            type="button"
            onClick={onFocusHome}
            title={l('展开智体主页 ({key} / Win+S / 点击)', 'Expand Agent Home ({key} / Win+S / click)', { key: returnLabel })}
            aria-label={l('展开智体主页', 'Expand Agent Home')}
            className="absolute top-0 bottom-0 flex flex-col items-center justify-between py-4 cursor-pointer select-none transition-colors hover:opacity-100"
            style={{
              width: `${peekW}px`,
              ...(isRight ? { right: 0 } : { left: 0 }),
              background: 'var(--desk-bg-surface-strong)',
              color: 'var(--desk-text-primary)',
              borderLeft: isRight ? '1px solid var(--desk-separator)' : undefined,
              borderRight: !isRight ? '1px solid var(--desk-separator)' : undefined,
            }}
          >
            <div className="flex flex-col items-center gap-2">
              <div
                className={`${isCompactPeek ? 'w-7 h-7' : 'w-8 h-8'} rounded-xl flex items-center justify-center`}
                style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
              >
                {agentStatus.runningCount > 0 ? (
                  <Loader2 size={isCompactPeek ? 13 : 15} className="animate-spin" />
                ) : (
                  <Bot size={isCompactPeek ? 13 : 15} />
                )}
              </div>
              {agentStatus.waitingApprovalCount > 0 && (
                <span
                  className="desk-chip tabular-nums px-1.5"
                  style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
                >
                  {agentStatus.waitingApprovalCount}
                </span>
              )}
            </div>

            <div className="flex flex-col items-center gap-1.5 opacity-80">
              <div
                className="w-1 h-12 rounded-full"
                style={{ background: 'var(--desk-text-secondary)' }}
              />
              {isRight ? <ChevronRight size={14} /> : <ChevronLeft size={14} />}
            </div>

            <div className="text-[10px] font-medium tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
              {isDesktop
                ? l('桌面', 'Desktop')
                : deckState.pages.length > 0
                  ? `${deckState.activeIndex + 1}/${deckState.pages.length}`
                  : l('主页', 'Home')}
            </div>
          </button>
        )}
      </div>
    </div>
  )
}
