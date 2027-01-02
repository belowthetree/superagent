import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Bot, ChevronLeft, ChevronRight, Loader2 } from 'lucide-react'
import {
  OVERLAY_THIN_HANDLE_HEIGHT_DIP,
  OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP,
  OVERLAY_THIN_HANDLE_WIDTH_DIP,
  getDeckDirections,
  type AgentOverlayContext,
  type AgentStatusSummary,
  type DeckState,
  type OverlayDrawerState,
} from '@superagent/shared'
import { AgentPanel, type AgentPanelRpcLike } from './AgentPanel'
import { RouterViewerPanel } from './router-viewer/RouterViewerPanel'
import type { PluginDetailSlotRequest } from './router-viewer/detail-renderer-registry'
import { useI18n } from '../i18n'

export interface AgentHomeShellProps {
  rpc: AgentPanelRpcLike
  displayId?: string
  deckState: DeckState
  overlayDrawerState?: OverlayDrawerState | null
  initialContext?: AgentOverlayContext | null
  reducedMotion?: boolean
  onSwitchToDeck: () => void
  onFocusHome: () => void
  onOverlayDrawerRetract?: () => void
  onOverlayDrawerOpen?: (phase: 'home' | 'router-viewer') => void
  onOverlayHandleHover?: (hovered: boolean) => void
  onOverlayOpenPrepared?: (seq: number) => void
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
  overlayDrawerState,
  initialContext,
  reducedMotion = false,
  onSwitchToDeck,
  onFocusHome,
  onOverlayDrawerRetract,
  onOverlayDrawerOpen,
  onOverlayHandleHover,
  onOverlayOpenPrepared,
  renderPluginDetailSlot,
}) => {
  const { l } = useI18n()
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary>({
    runningCount: 0,
    waitingApprovalCount: 0,
    activeRuns: [],
  })
  const [localSessionContext, setLocalSessionContext] = useState<AgentOverlayContext | null>(null)
  const [handleHovered, setHandleHovered] = useState(false)
  const [localHidingHandle, setLocalHidingHandle] = useState(false)
  const [enteringFromRetracted, setEnteringFromRetracted] = useState(false)
  const prevOverlayPhaseRef = useRef<OverlayDrawerState['phase'] | undefined>(
    overlayDrawerState?.phase
  )
  const localHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect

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

  const overlayMode = Boolean(overlayDrawerState?.active)
  const overlayPhase = overlayDrawerState?.phase
  const preparingOpenSeq = overlayMode ? overlayDrawerState?.preparingOpenSeq : undefined
  const isPreparingOverlayOpen = Boolean(preparingOpenSeq)
  const isJustOpeningFromRetracted =
    overlayMode &&
    !reducedMotion &&
    prevOverlayPhaseRef.current === 'retracted' &&
    (overlayPhase === 'home' || overlayPhase === 'router-viewer')

  useIsomorphicLayoutEffect(() => {
    const prevPhase = prevOverlayPhaseRef.current
    prevOverlayPhaseRef.current = overlayPhase
    if (
      !overlayMode ||
      reducedMotion ||
      prevPhase !== 'retracted' ||
      (overlayPhase !== 'home' && overlayPhase !== 'router-viewer')
    ) {
      setEnteringFromRetracted(false)
      return
    }
    setEnteringFromRetracted(true)
    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        setEnteringFromRetracted(false)
      })
    })
    return () => {
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
    }
  }, [overlayMode, overlayPhase, reducedMotion])

  useEffect(() => {
    if (
      !overlayMode ||
      overlayPhase !== 'retracted' ||
      isPreparingOverlayOpen ||
      overlayDrawerState?.retractedEdgeMode !== 'thin-handle'
    ) {
      setHandleHovered(false)
    }
  }, [overlayMode, overlayPhase, isPreparingOverlayOpen, overlayDrawerState?.retractedEdgeMode])

  useEffect(() => {
    if (!overlayMode || overlayPhase !== 'retracted') {
      if (localHideTimerRef.current) {
        clearTimeout(localHideTimerRef.current)
        localHideTimerRef.current = null
      }
      setLocalHidingHandle(false)
    }
  }, [overlayMode, overlayPhase])

  useEffect(() => {
    return () => {
      if (localHideTimerRef.current) {
        clearTimeout(localHideTimerRef.current)
        localHideTimerRef.current = null
      }
    }
  }, [])

  useIsomorphicLayoutEffect(() => {
    if (!preparingOpenSeq || !onOverlayOpenPrepared) return
    let raf1 = 0
    let raf2 = 0
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        onOverlayOpenPrepared(preparingOpenSeq)
      })
    })
    return () => {
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
    }
  }, [preparingOpenSeq, onOverlayOpenPrepared])

  const effectivePagerSide = overlayMode ? overlayDrawerState!.pagerSide : deckState.pagerSide
  const isPeek = overlayMode
    ? overlayDrawerState!.phase === 'retracted' && !overlayDrawerState!.animating
    : deckState.phase === 'deck' || deckState.phase === 'desktop'
  const isRetractingOverlay =
    overlayMode && overlayDrawerState!.phase === 'retracted' && overlayDrawerState!.animating
  const isOverlayHiddenBody =
    overlayMode &&
    ((isPeek && overlayDrawerState!.retractedEdgeMode !== 'peek') || isPreparingOverlayOpen)
  const showOverlayThinHandle =
    overlayMode &&
    isPeek &&
    overlayDrawerState!.retractedEdgeMode === 'thin-handle' &&
    !isPreparingOverlayOpen &&
    !localHidingHandle
  const startOffscreen = enteringFromRetracted || isJustOpeningFromRetracted
  const slideTransition = overlayMode
    ? 'transform var(--desk-duration-base) var(--desk-ease-out)'
    : 'transform var(--desk-duration-slow) var(--desk-ease-out)'
  const isRouterViewer = overlayMode
    ? overlayDrawerState!.phase === 'router-viewer'
    : deckState.phase === 'router-viewer'
  const isDesktop = !overlayMode && deckState.phase === 'desktop'
  const isRight = effectivePagerSide === 'right'
  const { returnDir, enterDir } = getDeckDirections(effectivePagerSide)
  const peekW = overlayMode
    ? overlayDrawerState!.retractedEdgeMode === 'thin-handle'
      ? handleHovered
        ? 28
        : 6
      : overlayDrawerState!.peekWidthDip || 48
    : deckState.peekWidthDip || 48
  const isCompactPeek = peekW <= 40
  const fullW = overlayMode
    ? Math.max(
        320,
        Math.round(
          (overlayDrawerState!.workAreaDip?.w ??
            (typeof window !== 'undefined' ? window.innerWidth : 1280)) *
            overlayDrawerState!.drawerWidthRatio
        )
      )
    : (deckState.workAreaDip?.w ?? (typeof window !== 'undefined' ? window.innerWidth : 1280))
  const fullH = overlayMode
    ? (overlayDrawerState!.workAreaDip?.h ??
      (typeof window !== 'undefined' ? window.innerHeight : 760))
    : (deckState.workAreaDip?.h ?? (typeof window !== 'undefined' ? window.innerHeight : 760))

  // 严格区分两类露边：
  // - deck/desktop/retracted: 原生 agentHomeWindow 物理收缩到露边/拉手条
  // - router-viewer: 原生 agentHomeWindow 保持 fullW 全宽；Viewer 占 fullW - viewerPeekW，enterDir 边缘渲染返回对话 DOM 条
  const viewerPeekW = overlayMode ? 48 : peekW
  const slideOffsetX =
    isRetractingOverlay || isOverlayHiddenBody || startOffscreen
      ? isRight
        ? -fullW
        : fullW
      : isPeek
        ? isRight
          ? -(fullW - peekW)
          : fullW - peekW
        : 0
  const returnLabel = returnDir === 'l' ? 'Win+←' : 'Win+→'
  const backToChatLabel = enterDir === 'r' ? 'Win+→' : 'Win+←'
  const viewerW = Math.max(320, fullW - viewerPeekW)
  const effectiveContext = localSessionContext ?? initialContext

  const handleOpenSessionFromViewer = (sessionId: string) => {
    setLocalSessionContext({ focusSessionId: sessionId, nonce: Date.now() })
    if (overlayMode && onOverlayDrawerOpen) onOverlayDrawerOpen('home')
    else onFocusHome()
  }

  const handleExpandFromHandle = () => {
    if (overlayMode && overlayPhase === 'retracted') {
      setHandleHovered(false)
      setLocalHidingHandle(true)
      if (localHideTimerRef.current) clearTimeout(localHideTimerRef.current)
      localHideTimerRef.current = setTimeout(() => {
        localHideTimerRef.current = null
        setLocalHidingHandle(false)
      }, 300)
    }
    if (overlayMode && onOverlayDrawerOpen) onOverlayDrawerOpen('home')
    else onFocusHome()
  }

  const handleRetractOrSwitch = () => {
    if (overlayMode && onOverlayDrawerRetract) onOverlayDrawerRetract()
    else onSwitchToDeck()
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
      {(overlayMode || !isPeek) && (
        <div
          className="fixed top-0 bottom-0 overflow-hidden"
          style={{
            ...(isRight ? { left: 0 } : { right: 0 }),
            width: viewerW,
            height: fullH,
            transform:
              isRouterViewer && !startOffscreen
                ? 'translate3d(0, 0, 0)'
                : isRight
                  ? `translate3d(-${viewerW}px, 0, 0)`
                  : `translate3d(${viewerW}px, 0, 0)`,
            transition: reducedMotion || startOffscreen ? 'none' : slideTransition,
            pointerEvents: isRouterViewer ? 'auto' : 'none',
            visibility: isPeek || isPreparingOverlayOpen ? 'hidden' : undefined,
            zIndex: isRouterViewer ? 2 : 0,
          }}
          aria-hidden={!isRouterViewer}
        >
          <RouterViewerPanel
            rpc={rpc}
            pagerSide={effectivePagerSide}
            active={isRouterViewer}
            reducedMotion={reducedMotion}
            preferredRouterId={effectiveContext?.focusRouterId}
            onReturnToChat={handleExpandFromHandle}
            onOpenSession={handleOpenSessionFromViewer}
            renderPluginDetailSlot={renderPluginDetailSlot}
          />
        </div>
      )}

      {/* 对话主页视图（smart-overlay 收起态持续挂载以保留草稿、滚动位置与流式输出） */}
      <div
        className="relative flex flex-col overflow-hidden"
        style={{
          position: 'fixed',
          ...(isRight ? { left: 0 } : { right: 0 }),
          top: 0,
          width: fullW,
          height: fullH,
          transform: isRouterViewer
            ? startOffscreen
              ? isRight
                ? `translate3d(${fullW}px, 0, 0)`
                : `translate3d(-${fullW}px, 0, 0)`
              : isRight
                ? `translate3d(${viewerW}px, 0, 0)`
                : `translate3d(-${viewerW}px, 0, 0)`
            : `translate3d(${slideOffsetX}px, 0, 0)`,
          transition:
            reducedMotion || startOffscreen || isPreparingOverlayOpen ? 'none' : slideTransition,
          background: 'var(--desk-bg-solid)',
          borderRight: isRight ? '1px solid var(--desk-border)' : undefined,
          borderLeft: !isRight ? '1px solid var(--desk-border)' : undefined,
          pointerEvents: isOverlayHiddenBody ? 'none' : undefined,
          visibility: isOverlayHiddenBody ? 'hidden' : undefined,
          zIndex: isRouterViewer ? 3 : 1,
        }}
        aria-hidden={isOverlayHiddenBody || undefined}
      >
        <div
          className="w-full h-full"
          style={{
            pointerEvents: isPeek || isRouterViewer ? 'none' : 'auto',
            opacity: isPeek || isRouterViewer ? 0.35 : 1,
            transition: reducedMotion
              ? 'none'
              : 'opacity var(--desk-duration-base) var(--desk-ease-out)',
          }}
        >
          <AgentPanel
            rpc={rpc}
            activeDisplayId={displayId}
            initialContext={effectiveContext}
            active={!isPeek && !isRetractingOverlay && !isRouterViewer}
            variant="home"
            deckState={deckState}
            overlayMode={overlayMode}
            overlayPagerSide={effectivePagerSide}
            onOpenRouterViewer={
              overlayMode && onOverlayDrawerOpen
                ? () => onOverlayDrawerOpen('router-viewer')
                : undefined
            }
            onSwitchToDeck={handleRetractOrSwitch}
            onClose={handleRetractOrSwitch}
          />
        </div>

        {/* router-viewer 态下的 48px 内部 DOM 返回对话露边条（贴 enterDir 缘） */}
        {isRouterViewer && (
          <button
            type="button"
            onClick={handleExpandFromHandle}
            title={l('返回对话 ({key} / Win+S / 点击)', 'Back to Chat ({key} / Win+S / click)', { key: backToChatLabel })}
            aria-label={l('返回对话', 'Back to Chat')}
            className="absolute top-0 bottom-0 flex flex-col items-center justify-between py-4 cursor-pointer select-none transition-colors hover:opacity-100"
            style={{
              width: `${viewerPeekW}px`,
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
              style={{ background: 'var(--desk-success-soft)', color: 'var(--desk-success)' }}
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
        {isPeek && !isOverlayHiddenBody && (
          <button
            type="button"
            onClick={handleExpandFromHandle}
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
                style={{ background: 'var(--desk-success-soft)', color: 'var(--desk-success)' }}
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
              {overlayMode
                ? l('抽屉', 'Drawer')
                : isDesktop
                  ? l('桌面', 'Desktop')
                  : deckState.pages.length > 0
                    ? `${deckState.activeIndex + 1}/${deckState.pages.length}`
                    : l('主页', 'Home')}
            </div>
          </button>
        )}
      </div>

      {/* smart-overlay thin-handle 收起态：同层叠放极细拉手按钮，不卸载下方抽屉组件树 */}
      {showOverlayThinHandle && (
        <button
          type="button"
          data-overlay-drawer-handle="true"
          onPointerEnter={() => {
            setHandleHovered(true)
            onOverlayHandleHover?.(true)
          }}
          onPointerLeave={() => {
            setHandleHovered(false)
            onOverlayHandleHover?.(false)
          }}
          onClick={handleExpandFromHandle}
          title={l('展开聊天抽屉 (Win+S / Alt+A / 点击)', 'Expand Chat Drawer (Win+S / Alt+A / click)')}
          aria-label={l('展开聊天抽屉', 'Expand Chat Drawer')}
          className="fixed flex flex-col items-center justify-center gap-1.5 rounded-full cursor-pointer select-none transition-opacity"
          style={{
            ...(isRight ? { left: 0 } : { right: 0 }),
            top: '50%',
            transform: 'translateY(-50%)',
            width: handleHovered
              ? OVERLAY_THIN_HANDLE_HOVER_WIDTH_DIP
              : OVERLAY_THIN_HANDLE_WIDTH_DIP,
            height: OVERLAY_THIN_HANDLE_HEIGHT_DIP,
            maxWidth: '100%',
            maxHeight: '100%',
            background: 'var(--desk-bg-surface-strong)',
            border: '1px solid var(--desk-border-strong)',
            color: 'var(--desk-text-primary)',
            opacity: handleHovered ? 1 : 0.72,
            zIndex: 10,
          }}
        >
          {handleHovered ? (
            <>
              {agentStatus.runningCount > 0 ? (
                <Loader2 size={13} className="animate-spin" style={{ color: 'var(--desk-info)' }} />
              ) : (
                <Bot size={13} />
              )}
              {agentStatus.waitingApprovalCount > 0 && (
                <span
                  className="desk-chip tabular-nums px-1 text-[length:var(--desk-fs-xs)]"
                  style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
                >
                  {agentStatus.waitingApprovalCount}
                </span>
              )}
              {isRight ? <ChevronRight size={12} /> : <ChevronLeft size={12} />}
            </>
          ) : (
            <div className="w-0.5 h-10 rounded-full" style={{ background: 'var(--desk-text-secondary)' }} />
          )}
        </button>
      )}
    </div>
  )
}
