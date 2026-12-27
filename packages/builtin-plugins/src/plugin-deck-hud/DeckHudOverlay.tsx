import React from 'react'
import { Bot, ChevronLeft, ChevronRight, Layers, Search } from 'lucide-react'
import { getDeckDirections, type DeckState } from '@superagent/shared'
import { useI18n } from '../i18n'

export interface DeckHudOverlayProps {
  deckState: DeckState
  onFocusHome: () => void
  onNavigate: (dir: 'l' | 'r') => void
  onJumpToPage: (hwnd: string) => void
  onOpenLauncher: () => void
  onToggleParkedFocus?: () => void
}

/**
 * 渲染在 DesktopApp 未被遮挡舞台底部的交互式 Deck 底栏 HUD
 * （处于 `deck` 阶段时，`showDeckHud` 会在 `stagePx` 底部预留 44px）。
 */
export const DeckHudOverlay: React.FC<DeckHudOverlayProps> = ({
  deckState,
  onFocusHome,
  onNavigate,
  onJumpToPage,
  onOpenLauncher,
  onToggleParkedFocus,
}) => {
  const { l } = useI18n()
  const { enterDir, returnDir } = getDeckDirections(deckState.pagerSide)
  const isRight = deckState.pagerSide === 'right'
  const peekOffset = deckState.hasHome ? deckState.peekWidthDip : 0
  const enterLabel = enterDir === 'r' ? 'Win+→' : 'Win+←'
  const returnLabel = returnDir === 'l' ? 'Win+←' : 'Win+→'

  if (!deckState.active || deckState.phase !== 'deck') return null
  if (!deckState.hasHome && deckState.pages.length === 0) return null

  const offsetStyle: React.CSSProperties = isRight
    ? { left: `${peekOffset}px`, right: 0 }
    : { left: 0, right: `${peekOffset}px` }

  return (
    <>
      {deckState.pages.length === 0 && (
        <div
          className="fixed top-10 bottom-12 flex items-center justify-center pointer-events-none"
          style={{ ...offsetStyle, zIndex: 25 }}
        >
          <div
            className="desk-material-strong pointer-events-auto px-6 py-5 rounded-2xl flex flex-col items-center gap-3 text-center max-w-[380px]"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div
              className="w-10 h-10 rounded-xl flex items-center justify-center"
              style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
            >
              <Layers size={18} />
            </div>
            <div>
              <div className="text-[13.5px] font-semibold">{l('翻页工作区为空', 'Deck workspace is empty')}</div>
              <div className="text-[11.5px] mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
                {l(
                  '按 Alt+Space 启动应用，打开的窗口会自动排成堆叠卡片',
                  'Press Alt+Space to launch an app; opened windows stack into cards automatically'
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button onClick={onOpenLauncher} className="desk-btn desk-btn-sm desk-btn-primary desk-pressable">
                <Search size={12} /> {l('启动应用', 'Launch App')}
              </button>
              <button onClick={onFocusHome} className="desk-btn desk-btn-sm desk-pressable">
                <Bot size={12} /> {l('返回智体 ({key})', 'Back to Agent ({key})', { key: returnLabel })}
              </button>
            </div>
          </div>
        </div>
      )}

      {deckState.showDeckHud && (
        <div
          className="fixed bottom-1.5 h-9 flex items-center justify-center pointer-events-none"
          style={{ ...offsetStyle, zIndex: 40 }}
        >
          <div
            className="desk-material-strong pointer-events-auto h-8 px-2 rounded-full flex items-center gap-1.5 max-w-[92%] overflow-hidden text-[11.5px]"
            onMouseDown={(e) => e.preventDefault()}
          >
            {deckState.hasHome && (
              <>
                <button
                  onClick={onFocusHome}
                  className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill h-6 px-2 text-[11px] shrink-0"
                  title={l('返回常驻智体主页 ({key})', 'Return to Agent Home ({key})', { key: returnLabel })}
                >
                  <Bot size={12} style={{ color: 'var(--desk-accent)' }} />
                  <span>{l('主页', 'Home')}</span>
                </button>

                <span className="w-px h-3.5 shrink-0" style={{ background: 'var(--desk-separator)' }} />
              </>
            )}

            <button
              onClick={() => onNavigate('l')}
              className="w-6 h-6 rounded-full flex items-center justify-center hover:opacity-100 opacity-75 cursor-pointer shrink-0"
              title={l('向左翻页 (Win+←)', 'Previous page (Win+←)')}
              aria-label={l('向左翻页', 'Previous page')}
            >
              <ChevronLeft size={13} />
            </button>

            <div className="flex items-center gap-1 min-w-0 overflow-x-auto">
              {deckState.pages.map((page, idx) => {
                const isActive = idx === deckState.activeIndex
                const shortTitle =
                  page.title.length > 14
                    ? `${page.title.slice(0, 13)}…`
                    : page.title || page.processName || l('页 {index}', 'Page {index}', { index: idx + 1 })
                const monogram = (page.processName || page.title || `${idx + 1}`)
                  .trim()
                  .slice(0, 1)
                  .toUpperCase()
                return (
                  <button
                    key={page.hwnd}
                    type="button"
                    onClick={() => onJumpToPage(page.hwnd)}
                    className="h-6 px-2 rounded-full flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
                    style={{
                      background: isActive ? 'var(--desk-accent)' : 'transparent',
                      color: isActive ? 'var(--desk-text-on-accent)' : 'var(--desk-text-secondary)',
                    }}
                    title={page.title}
                  >
                    {page.iconDataUrl ? (
                      <img src={page.iconDataUrl} alt="" className="w-3.5 h-3.5 rounded-[3px] shrink-0" />
                    ) : (
                      <span
                        className="w-3.5 h-3.5 rounded-[4px] flex items-center justify-center text-[9px] font-semibold shrink-0"
                        style={{
                          background: isActive
                            ? 'rgba(255, 255, 255, 0.22)'
                            : 'var(--desk-bg-control)',
                          color: isActive
                            ? 'var(--desk-text-on-accent)'
                            : 'var(--desk-text-primary)',
                        }}
                      >
                        {monogram}
                      </span>
                    )}
                    {isActive && <span className="font-medium text-[11px]">{shortTitle}</span>}
                  </button>
                )
              })}
            </div>

            <button
              onClick={() => onNavigate('r')}
              className="w-6 h-6 rounded-full flex items-center justify-center hover:opacity-100 opacity-75 cursor-pointer shrink-0"
              title={l('向右翻页 (Win+→)', 'Next page (Win+→)')}
              aria-label={l('向右翻页', 'Next page')}
            >
              <ChevronRight size={13} />
            </button>

            {deckState.pages.length > 0 && (
              <span
                className="text-[10.5px] tabular-nums px-1 shrink-0"
                style={{ color: 'var(--desk-text-secondary)' }}
              >
                {deckState.activeIndex + 1}/{deckState.pages.length}
              </span>
            )}

            {(deckState.parkedWindows?.length ?? 0) > 0 && (
              <>
                <span className="w-px h-3.5 shrink-0" style={{ background: 'var(--desk-separator)' }} />
                <button
                  type="button"
                  onClick={onToggleParkedFocus}
                  className="h-6 px-2 rounded-full flex items-center gap-1 text-[10.5px] font-medium shrink-0 cursor-pointer"
                  style={{
                    background: deckState.parkedFocusHwnd
                      ? 'rgba(96, 165, 250, 0.24)'
                      : 'var(--desk-bg-control)',
                    color: deckState.parkedFocusHwnd ? '#1d4ed8' : 'var(--desk-text-secondary)',
                    border: deckState.parkedFocusHwnd
                      ? '1px solid #60a5fa'
                      : '1px solid var(--desk-border)',
                  }}
                  title={l('聚焦右上角挂起窗口 (Win+S)', 'Focus top-right parked window (Win+S)')}
                >
                  <span>{l('挂起 {count}', 'Parked {count}', { count: deckState.parkedWindows!.length })}</span>
                  <span className="opacity-75">Win+S</span>
                </button>
              </>
            )}

            <span className="hidden md:inline text-[10px] px-1 shrink-0" style={{ color: 'var(--desk-text-secondary)' }}>
              {l('{key} 翻页 · Win+↑ 放大/挂起', '{key} Page · Win+↑ Expand/Park', { key: enterLabel })}
            </span>
          </div>
        </div>
      )}
    </>
  )
}
