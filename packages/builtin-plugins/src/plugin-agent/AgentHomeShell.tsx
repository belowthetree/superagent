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
 * Persistent full-workarea Agent home window shell (`#agent-home`).
 * Keeps the full-width chat & workspace sidebar mounted without losing drafts or
 * streaming output; when `phase === 'deck'`, slides off-edge leaving a frosted peek strip.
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

  const isPeek = deckState.phase === 'deck'
  const isRight = deckState.pagerSide === 'right'
  const { returnDir } = getDeckDirections(deckState.pagerSide)
  const peekW = deckState.peekWidthDip || 48
  const fullW = deckState.workAreaDip?.w ?? (typeof window !== 'undefined' ? window.innerWidth : 1280)
  const fullH = deckState.workAreaDip?.h ?? (typeof window !== 'undefined' ? window.innerHeight : 760)
  const winOriginX = deckState.windowOriginX ?? 0

  // Shift content cleanly so the exposed peek edge always faces the page stage.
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
          left: -winOriginX,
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

        {/* Frosted interactive peek strip rendered on the stage-facing edge while collapsed */}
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
                className="w-8 h-8 rounded-xl flex items-center justify-center"
                style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
              >
                {agentStatus.runningCount > 0 ? (
                  <Loader2 size={15} className="animate-spin" />
                ) : (
                  <Bot size={15} />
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
              {deckState.pages.length > 0
                ? `${deckState.activeIndex + 1}/${deckState.pages.length}`
                : '主页'}
            </div>
          </button>
        )}
      </div>
    </div>
  )
}
