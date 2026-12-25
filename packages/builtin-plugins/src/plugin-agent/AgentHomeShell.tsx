import React, { useEffect, useState } from 'react'
import { Bot, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import {
  getDeckDirections,
  type AgentOverlayContext,
  type AgentStatusSummary,
  type DeckState,
} from '@superagent/shared'
import { AgentPanel, type AgentPanelRpcLike } from './AgentPanel'

export interface AgentHomeShellProps {
  rpc: AgentPanelRpcLike
  displayId?: string
  deckState: DeckState
  initialContext?: AgentOverlayContext | null
  onSwitchToDeck: () => void
  onFocusHome: () => void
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
  onSwitchToDeck,
  onFocusHome,
}) => {
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary>({
    runningCount: 0,
    waitingApprovalCount: 0,
    activeRuns: [],
  })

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
  const isDesktop = deckState.phase === 'desktop'
  const isRight = deckState.pagerSide === 'right'
  const { returnDir } = getDeckDirections(deckState.pagerSide)
  const peekW = deckState.peekWidthDip || 48
  const isCompactPeek = peekW <= 40
  const fullW = deckState.workAreaDip?.w ?? (typeof window !== 'undefined' ? window.innerWidth : 1280)
  const fullH = deckState.workAreaDip?.h ?? (typeof window !== 'undefined' ? window.innerHeight : 760)

  // 平稳偏移内容，使露出的边缘条始终朝向翻页舞台。
  // 当 pagerSide === 'left'（露边位于屏幕右缘）时，原生窗口无论在全宽还是收缩态其右边界均钉死在屏幕右缘，
  // 直接以 `right: 0` 锚定全宽容器即可在原生 setBounds 的同一渲染帧内保持坐标恒定，彻底消除跨进程 IPC 延迟带来的 1~2 帧闪屏。
  const slideOffsetX = isPeek ? (isRight ? -(fullW - peekW) : fullW - peekW) : 0
  const returnLabel = returnDir === 'l' ? 'Win+←' : 'Win+→'

  return (
    <div
      className="fixed inset-0 overflow-hidden bg-transparent"
      style={{
        width: '100vw',
        height: '100vh',
      }}
    >
      <div
        className="relative flex flex-col overflow-hidden"
        style={{
          position: 'fixed',
          ...(isRight ? { left: 0 } : { right: 0 }),
          top: 0,
          width: fullW,
          height: fullH,
          transform: `translate3d(${slideOffsetX}px, 0, 0)`,
          transition: 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)',
          background: 'var(--desk-bg-solid)',
          borderRight: isRight ? '1px solid var(--desk-border)' : undefined,
          borderLeft: !isRight ? '1px solid var(--desk-border)' : undefined,
          boxShadow: isPeek
            ? isRight
              ? '10px 0 32px rgba(0, 0, 0, 0.38)'
              : '-10px 0 32px rgba(0, 0, 0, 0.38)'
            : undefined,
        }}
      >
        <div
          className="w-full h-full"
          style={{
            pointerEvents: isPeek ? 'none' : 'auto',
            opacity: isPeek ? 0.35 : 1,
            transition: 'opacity 180ms ease',
          }}
        >
          <AgentPanel
            rpc={rpc}
            activeDisplayId={displayId}
            initialContext={initialContext}
            variant="home"
            deckState={deckState}
            onSwitchToDeck={onSwitchToDeck}
            onClose={onSwitchToDeck}
          />
        </div>

        {/* 折叠时在朝向舞台的边缘渲染的磨砂可交互露边条 */}
        {isPeek && (
          <button
            type="button"
            onClick={onFocusHome}
            title={`展开智体主页 (${returnLabel} / 点击)`}
            aria-label="展开智体主页"
            className="absolute top-0 bottom-0 flex flex-col items-center justify-between py-4 cursor-pointer select-none transition-colors hover:opacity-100"
            style={{
              width: `${peekW}px`,
              ...(isRight ? { right: 0 } : { left: 0 }),
              background: 'var(--desk-bg-surface-strong)',
              backdropFilter: 'var(--desk-material)',
              WebkitBackdropFilter: 'var(--desk-material)',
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
                ? '桌面'
                : deckState.pages.length > 0
                  ? `${deckState.activeIndex + 1}/${deckState.pages.length}`
                  : '主页'}
            </div>
          </button>
        )}
      </div>
    </div>
  )
}
