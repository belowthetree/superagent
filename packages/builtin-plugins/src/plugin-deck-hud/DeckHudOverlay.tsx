import React from 'react'
import { Bot, ChevronLeft, ChevronRight, ChevronUp, FolderOpen, Layers, Search, Settings } from 'lucide-react'
import { getDeckDirections, getDeckHudMetrics, type DeckState } from '@superagent/shared'
import { useI18n } from '../i18n'
import { VoiceWaveButton } from '../plugin-voice/VoiceWaveButton'
import type { VoiceButtonVisualPhase } from '../plugin-voice/useVoiceCapture'

export interface VoiceDockControlProps {
  enabled?: boolean
  phase: VoiceButtonVisualPhase
  levelRef?: React.MutableRefObject<number>
  elapsedSeconds?: number
  errorMessage?: string | null
  title?: string
  isActive?: boolean
  onClick: () => void
  onCancel?: () => void
  onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void
}

const ICON_COLOR_SETTINGS = 'var(--desk-text-secondary)'
const ICON_COLOR_FILES = 'var(--desk-text-secondary)'
const ICON_COLOR_HOME = 'var(--desk-accent)'

export interface DeckDockBarProps {
  deckState: DeckState
  onFocusHome: () => void
  onNavigate: (dir: 'l' | 'r') => void
  onJumpToPage: (hwnd: string) => void
  onToggleParkedFocus?: () => void
  onOpenSettings?: () => void
  onToggleExplorer?: () => void
  showExplorerButton?: boolean
  explorerOpen?: boolean
  onToggleTrayOverflow?: () => void
  voice?: VoiceDockControlProps
  className?: string
  style?: React.CSSProperties
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>
}

export const DeckDockBar: React.FC<DeckDockBarProps> = ({
  deckState,
  onFocusHome,
  onNavigate,
  onJumpToPage,
  onToggleParkedFocus,
  onOpenSettings,
  onToggleExplorer,
  showExplorerButton = false,
  explorerOpen = false,
  onToggleTrayOverflow,
  voice,
  className = '',
  style,
  onMouseDown,
}) => {
  const { l } = useI18n()
  const { enterDir, returnDir } = getDeckDirections(deckState.pagerSide)
  const hud = getDeckHudMetrics(deckState.deckHudSize)
  const enterLabel = enterDir === 'r' ? 'Win+→' : 'Win+←'
  const returnLabel = returnDir === 'l' ? 'Win+←' : 'Win+→'
  const minimizedPages = deckState.minimizedPages ?? []
  const hasVoiceButton = Boolean(voice && voice.enabled !== false)
  const hasPinnedButtons = Boolean(onOpenSettings || (showExplorerButton && onToggleExplorer))

  return (
    <div
      data-deck-hud-pill="true"
      className={`desk-popover rounded-full flex items-center max-w-[94%] overflow-hidden ${className}`.trim()}
      style={{
        height: `${hud.barHeightDip}px`,
        paddingLeft: `${hud.barPaddingXDip}px`,
        paddingRight: `${hud.barPaddingXDip}px`,
        gap: `${hud.gapDip}px`,
        fontSize: `${hud.fontSizePx}px`,
        ...style,
      }}
      onMouseDown={(e) => {
        e.preventDefault()
        onMouseDown?.(e)
      }}
    >
      {hasVoiceButton && voice && (
        <>
          <VoiceWaveButton
            variant="dock"
            phase={voice.phase}
            sizeDip={hud.itemHeightDip}
            levelRef={voice.levelRef}
            elapsedSeconds={voice.elapsedSeconds}
            errorMessage={voice.errorMessage}
            title={voice.title}
            onClick={voice.onClick}
            onContextMenu={(e) => {
              if (voice.onContextMenu) {
                voice.onContextMenu(e)
              } else if (voice.onCancel) {
                e.preventDefault()
                voice.onCancel()
              }
            }}
          />
          <span
            data-deck-hud-voice-separator="true"
            className="w-px shrink-0"
            style={{
              height: `${hud.separatorHeightDip}px`,
              background: 'var(--desk-separator)',
            }}
          />
        </>
      )}

      {hasPinnedButtons && (
        <>
          {onOpenSettings && (
            <button
              type="button"
              data-deck-hud-pinned="settings"
              onClick={onOpenSettings}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 flex items-center gap-1.5 cursor-pointer"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: `${hud.itemPaddingXDip}px`,
                paddingRight: `${hud.itemPaddingXDip}px`,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('设置（外观 / 语言 / 提供商 / 本地智能体）', 'Settings (Appearance / Language / Providers / Local Agents)')}
            >
              <Settings size={hud.homeIconSize} style={{ color: ICON_COLOR_SETTINGS }} />
              <span>{l('设置', 'Settings')}</span>
            </button>
          )}

          {showExplorerButton && onToggleExplorer && (
            <button
              type="button"
              data-deck-hud-pinned="files"
              data-on={explorerOpen}
              onClick={onToggleExplorer}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 flex items-center gap-1.5 cursor-pointer"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: `${hud.itemPaddingXDip}px`,
                paddingRight: `${hud.itemPaddingXDip}px`,
                fontSize: `${hud.fontSizePx}px`,
                background: explorerOpen ? 'var(--desk-bg-active)' : undefined,
              }}
              title={
                explorerOpen
                  ? l('关闭独立文件浏览器牌堆 (Esc / Win + E)', 'Close File Explorer deck (Esc / Win + E)')
                  : l('打开独立文件浏览器牌堆 (Win + E)', 'Open File Explorer deck (Win + E)')
              }
            >
              <FolderOpen
                size={hud.homeIconSize}
                style={{ color: ICON_COLOR_FILES }}
              />
              <span>{l('文件', 'Files')}</span>
            </button>
          )}

          <span
            data-deck-hud-pinned-separator="true"
            className="w-px shrink-0"
            style={{
              height: `${hud.separatorHeightDip}px`,
              background: 'var(--desk-separator)',
            }}
          />
        </>
      )}

      {deckState.hasHome && (
        <>
          <button
            type="button"
            onClick={onFocusHome}
            className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 flex items-center gap-1.5 cursor-pointer"
            style={{
              height: `${hud.itemHeightDip}px`,
              paddingLeft: `${hud.itemPaddingXDip}px`,
              paddingRight: `${hud.itemPaddingXDip}px`,
              fontSize: `${hud.fontSizePx}px`,
            }}
            title={l('返回常驻智体主页 ({key})', 'Return to Agent Home ({key})', { key: returnLabel })}
          >
            <Bot size={hud.homeIconSize} style={{ color: ICON_COLOR_HOME }} />
            <span>{l('主页', 'Home')}</span>
          </button>

          <span
            className="w-px shrink-0"
            style={{
              height: `${hud.separatorHeightDip}px`,
              background: 'var(--desk-separator)',
            }}
          />
        </>
      )}

      <button
        type="button"
        onClick={() => onNavigate('l')}
        className="rounded-full flex items-center justify-center hover:opacity-100 opacity-75 cursor-pointer shrink-0 transition-colors"
        style={{ width: `${hud.itemHeightDip}px`, height: `${hud.itemHeightDip}px` }}
        title={l('向左翻页 (Win+←)', 'Previous page (Win+←)')}
        aria-label={l('向左翻页', 'Previous page')}
      >
        <ChevronLeft size={hud.navIconSize} />
      </button>

      <div
        className="flex items-center min-w-0 overflow-x-auto"
        style={{ gap: `${Math.max(4, Math.round(hud.gapDip * 0.75))}px` }}
      >
        {deckState.pages.map((page, idx) => {
          const isActive = idx === deckState.activeIndex
          const shortTitle =
            page.title.length > hud.maxTitleChars
              ? `${page.title.slice(0, hud.maxTitleChars - 1)}…`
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
              className={`rounded-full flex items-center justify-center gap-1.5 shrink-0 cursor-pointer transition-colors ${
                isActive ? '' : 'hover:bg-[var(--desk-bg-hover)]'
              }`}
              style={{
                height: `${hud.itemHeightDip}px`,
                ...(isActive
                  ? {
                      paddingLeft: `${hud.itemPaddingXDip}px`,
                      paddingRight: `${hud.itemPaddingXDip}px`,
                      background: 'var(--desk-accent)',
                      color: 'var(--desk-text-on-accent)',
                    }
                  : {
                      width: `${hud.itemHeightDip}px`,
                      color: 'var(--desk-text-secondary)',
                    }),
              }}
              title={page.title}
            >
              {page.iconDataUrl ? (
                <img
                  src={page.iconDataUrl}
                  alt=""
                  className="shrink-0 object-contain"
                  style={{
                    width: `${hud.iconSizeDip}px`,
                    height: `${hud.iconSizeDip}px`,
                    borderRadius: `${hud.iconRadiusDip}px`,
                  }}
                />
              ) : (
                <span
                  className="flex items-center justify-center font-semibold shrink-0"
                  style={{
                    width: `${hud.iconSizeDip}px`,
                    height: `${hud.iconSizeDip}px`,
                    borderRadius: `${hud.iconRadiusDip}px`,
                    fontSize: `${hud.monogramFontSizePx}px`,
                    background: isActive
                      ? 'color-mix(in srgb, var(--desk-text-on-accent) 22%, transparent)'
                      : 'var(--desk-bg-control)',
                    color: isActive
                      ? 'var(--desk-text-on-accent)'
                      : 'var(--desk-text-primary)',
                  }}
                >
                  {monogram}
                </span>
              )}
              {isActive && (
                <span className="font-medium whitespace-nowrap" style={{ fontSize: `${hud.fontSizePx}px` }}>
                  {shortTitle}
                </span>
              )}
            </button>
          )
        })}

        {deckState.pages.length > 0 && minimizedPages.length > 0 && (
          <span
            data-deck-hud-minimized-separator="true"
            className="w-px shrink-0 mx-0.5"
            style={{
              height: `${hud.separatorHeightDip}px`,
              background: 'var(--desk-separator)',
            }}
          />
        )}

        {minimizedPages.map((page, idx) => {
          const title =
            page.title || page.processName || l('页 {index}', 'Page {index}', { index: idx + 1 })
          const monogram = (page.processName || page.title || `${idx + 1}`)
            .trim()
            .slice(0, 1)
            .toUpperCase()
          const label = l('{title}（已最小化 · 点击恢复）', '{title} (Minimized · click to restore)', {
            title,
          })
          return (
            <button
              key={`min-${page.hwnd}`}
              type="button"
              data-deck-hud-minimized-hwnd={page.hwnd}
              onClick={() => onJumpToPage(page.hwnd)}
              className="relative rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-all opacity-60 hover:opacity-100 hover:bg-[var(--desk-bg-hover)]"
              style={{
                width: `${hud.itemHeightDip}px`,
                height: `${hud.itemHeightDip}px`,
                color: 'var(--desk-text-secondary)',
              }}
              title={label}
              aria-label={label}
            >
              {page.iconDataUrl ? (
                <img
                  src={page.iconDataUrl}
                  alt=""
                  className="shrink-0 object-contain"
                  style={{
                    width: `${hud.iconSizeDip}px`,
                    height: `${hud.iconSizeDip}px`,
                    borderRadius: `${hud.iconRadiusDip}px`,
                  }}
                />
              ) : (
                <span
                  className="flex items-center justify-center font-semibold shrink-0"
                  style={{
                    width: `${hud.iconSizeDip}px`,
                    height: `${hud.iconSizeDip}px`,
                    borderRadius: `${hud.iconRadiusDip}px`,
                    fontSize: `${hud.monogramFontSizePx}px`,
                    background: 'var(--desk-bg-control)',
                    color: 'var(--desk-text-primary)',
                  }}
                >
                  {monogram}
                </span>
              )}
              <span
                className="absolute bottom-[3px] left-1/2 -translate-x-1/2 h-[2px] rounded-full"
                style={{
                  width: `${Math.max(8, Math.round(hud.iconSizeDip * 0.45))}px`,
                  background: 'var(--desk-text-secondary)',
                }}
              />
            </button>
          )
        })}
      </div>

      <button
        type="button"
        onClick={() => onNavigate('r')}
        className="rounded-full flex items-center justify-center hover:opacity-100 opacity-75 cursor-pointer shrink-0 transition-colors"
        style={{ width: `${hud.itemHeightDip}px`, height: `${hud.itemHeightDip}px` }}
        title={l('向右翻页 (Win+→)', 'Next page (Win+→)')}
        aria-label={l('向右翻页', 'Next page')}
      >
        <ChevronRight size={hud.navIconSize} />
      </button>

      {deckState.pages.length > 0 && (
        <span
          className="tabular-nums px-1 shrink-0"
          style={{ fontSize: `${hud.metaFontSizePx}px`, color: 'var(--desk-text-secondary)' }}
        >
          {deckState.activeIndex + 1}/{deckState.pages.length}
        </span>
      )}

      {(deckState.parkedWindows?.length ?? 0) > 0 && (
        <>
          <span
            className="w-px shrink-0"
            style={{
              height: `${hud.separatorHeightDip}px`,
              background: 'var(--desk-separator)',
            }}
          />
          <button
            type="button"
            onClick={onToggleParkedFocus}
            className="rounded-full flex items-center gap-1.5 font-medium shrink-0 cursor-pointer"
            style={{
              height: `${hud.itemHeightDip}px`,
              paddingLeft: `${hud.itemPaddingXDip}px`,
              paddingRight: `${hud.itemPaddingXDip}px`,
              fontSize: `${hud.metaFontSizePx}px`,
              background: deckState.parkedFocusHwnd
                ? 'var(--desk-info-soft)'
                : 'var(--desk-bg-control)',
              color: deckState.parkedFocusHwnd ? 'var(--desk-info)' : 'var(--desk-text-secondary)',
              border: deckState.parkedFocusHwnd
                ? '1px solid var(--desk-info)'
                : '1px solid var(--desk-border)',
            }}
            title={l('聚焦右上角挂起窗口 (Win+W)', 'Focus top-right parked window (Win+W)')}
          >
            <span>{l('挂起 {count}', 'Parked {count}', { count: deckState.parkedWindows!.length })}</span>
            <span className="opacity-75">Win+W</span>
          </button>
        </>
      )}

      <span
        className="hidden md:inline px-1 shrink-0 whitespace-nowrap"
        style={{
          fontSize: `${Math.max(10, hud.metaFontSizePx - 0.5)}px`,
          color: 'var(--desk-text-secondary)',
        }}
      >
        {l('{key} 翻页 · Win+↑ 放大/挂起', '{key} Page · Win+↑ Expand/Park', { key: enterLabel })}
      </span>

      {onToggleTrayOverflow && (
        <>
          <span
            data-deck-hud-tray-separator="true"
            className="w-px shrink-0"
            style={{
              height: `${hud.separatorHeightDip}px`,
              background: 'var(--desk-separator)',
            }}
          />
          <button
            type="button"
            data-deck-hud-tray-overflow="true"
            onClick={onToggleTrayOverflow}
            className="rounded-full flex items-center justify-center hover:opacity-100 opacity-80 hover:bg-[var(--desk-bg-hover)] cursor-pointer shrink-0 transition-colors"
            style={{
              width: `${hud.itemHeightDip}px`,
              height: `${hud.itemHeightDip}px`,
              color: 'var(--desk-text-secondary)',
            }}
            title={l('显示系统托盘图标（或移至屏幕右下角唤出）', 'Show system tray icons (or hover bottom-right corner)')}
            aria-label={l('显示系统托盘图标（或移至屏幕右下角唤出）', 'Show system tray icons (or hover bottom-right corner)')}
          >
            <ChevronUp size={hud.navIconSize} />
          </button>
        </>
      )}
    </div>
  )
}

export interface DeckHudOverlayProps {
  deckState: DeckState
  dockVisible?: boolean
  onFocusHome: () => void
  onNavigate: (dir: 'l' | 'r') => void
  onJumpToPage: (hwnd: string) => void
  onOpenLauncher: () => void
  onToggleParkedFocus?: () => void
  onOpenSettings?: () => void
  onToggleExplorer?: () => void
  showExplorerButton?: boolean
  explorerOpen?: boolean
  onToggleTrayOverflow?: () => void
  voice?: VoiceDockControlProps
}

/**
 * 渲染在 DesktopApp 未被遮挡舞台底部的交互式 Deck 底栏 HUD
 * （处于 `deck` 阶段时，`showDeckHud` 会在 `stagePx` 底部按 `deckHudSize` 预留空间，默认 `48px` 栏高预留 `64px`）。
 */
export const DeckHudOverlay: React.FC<DeckHudOverlayProps> = ({
  deckState,
  dockVisible = true,
  onFocusHome,
  onNavigate,
  onJumpToPage,
  onOpenLauncher,
  onToggleParkedFocus,
  onOpenSettings,
  onToggleExplorer,
  showExplorerButton = false,
  explorerOpen = false,
  onToggleTrayOverflow,
  voice,
}) => {
  const { l } = useI18n()
  const { returnDir } = getDeckDirections(deckState.pagerSide)
  const hud = getDeckHudMetrics(deckState.deckHudSize)
  const isRight = deckState.pagerSide === 'right'
  const peekOffset = deckState.hasHome ? deckState.peekWidthDip : 0
  const returnLabel = returnDir === 'l' ? 'Win+←' : 'Win+→'
  const minimizedPages = deckState.minimizedPages ?? []
  const hasVoiceButton = Boolean(voice && voice.enabled !== false)
  const hasPinnedButtons = Boolean(onOpenSettings || (showExplorerButton && onToggleExplorer))

  if (!deckState.active || deckState.phase !== 'deck') return null
  if (
    !deckState.hasHome &&
    deckState.pages.length === 0 &&
    minimizedPages.length === 0 &&
    !hasPinnedButtons &&
    !hasVoiceButton &&
    !onToggleTrayOverflow
  ) {
    return null
  }

  const offsetStyle: React.CSSProperties = isRight
    ? { left: `${peekOffset}px`, right: 0 }
    : { left: 0, right: `${peekOffset}px` }

  return (
    <>
      {deckState.pages.length === 0 && (
        <div
          className="fixed top-10 flex items-center justify-center pointer-events-none"
          style={{ ...offsetStyle, bottom: `${hud.reservedBottomDip + 8}px`, zIndex: 25 }}
        >
          <div
            className="desk-popover pointer-events-auto px-6 py-5 flex flex-col items-center gap-3 text-center max-w-[380px]"
            onMouseDown={(e) => e.preventDefault()}
          >
            <div
              className="w-10 h-10 rounded-[var(--desk-radius)] flex items-center justify-center"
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
                <Bot size={12} style={{ color: ICON_COLOR_HOME }} /> {l('返回智体 ({key})', 'Back to Agent ({key})', { key: returnLabel })}
              </button>
            </div>
          </div>
        </div>
      )}

      {deckState.showDeckHud && (
        <div
          data-deck-hud-size={hud.size}
          data-deck-hud-visible={dockVisible ? 'true' : 'false'}
          aria-hidden={!dockVisible}
          inert={!dockVisible}
          className="fixed flex items-center justify-center pointer-events-none"
          style={{
            ...offsetStyle,
            bottom: `${hud.bottomOffsetDip}px`,
            height: `${hud.barHeightDip + 4}px`,
            zIndex: 40,
          }}
        >
          <DeckDockBar
            deckState={deckState}
            onFocusHome={onFocusHome}
            onNavigate={onNavigate}
            onJumpToPage={onJumpToPage}
            onToggleParkedFocus={onToggleParkedFocus}
            onOpenSettings={onOpenSettings}
            onToggleExplorer={onToggleExplorer}
            showExplorerButton={showExplorerButton}
            explorerOpen={explorerOpen}
            onToggleTrayOverflow={onToggleTrayOverflow}
            voice={voice}
            style={{
              transform: dockVisible
                ? 'translate3d(0, 0, 0)'
                : `translate3d(0, ${hud.barHeightDip + hud.bottomOffsetDip + 16}px, 0)`,
              opacity: dockVisible ? 1 : 0,
              pointerEvents: dockVisible ? 'auto' : 'none',
              visibility: dockVisible ? 'visible' : 'hidden',
              transition: dockVisible
                ? 'transform var(--desk-duration-base) var(--desk-ease-out), opacity var(--desk-duration-fast) var(--desk-ease-out), visibility 0ms linear 0ms'
                : 'transform var(--desk-duration-base) var(--desk-ease-in), opacity var(--desk-duration-fast) var(--desk-ease-in), visibility 0ms linear var(--desk-duration-base)',
              willChange: 'transform, opacity',
            }}
          />
        </div>
      )}
    </>
  )
}
