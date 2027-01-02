import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  Bell,
  Bot,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Eye,
  EyeOff,
  FolderOpen,
  Loader2,
  Network,
  PanelTop,
  Pin,
  PinOff,
  Plus,
  Power,
  Puzzle,
  Search,
  Settings,
  Upload,
  Wand2,
} from 'lucide-react'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import {
  VoiceWaveButton,
  resolveVoiceButtonClickAction,
  useVoiceCapture,
} from '@superagent/builtin-plugins/client/voice'
import {
  DEFAULT_SMART_OVERLAY_CONFIG,
  OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP,
  OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP,
  OVERLAY_WIDGET_MAX_OPEN_DEFAULT,
  getDeckHudMetrics,
  getHighestNotificationLevel,
  type AgentStatusSummary,
  type AppearanceState,
  type EdgeDockPluginState,
  type MergedDeskConfig,
  type NotificationCenterState,
  type OverlayDockState,
  type OverlayDockWindowItem,
  type PluginRuntimeState,
  type ThemeTokens,
  type WidgetWindowRuntimeInfo,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useShellPluginSlots } from './shell-slots'
import { applyAppearanceToDocument, applyThemeToDocument } from './theme-engine'
import { parseWindowHashParams } from '../window-hash'

const LazyTrialSandboxRunner = React.lazy(() =>
  import('./trial-sandbox-runner').then((m) => ({ default: m.TrialSandboxRunner }))
)

export interface OverlayDockMeasureNode {
  offsetWidth?: number
  offsetHeight?: number
  scrollWidth: number
  scrollHeight: number
  children?: ArrayLike<OverlayDockMeasureNode>
}

export interface OverlayDockMeasureStyle {
  columnGap?: string
  gap?: string
  paddingLeft?: string
  paddingRight?: string
  borderLeftWidth?: string
  borderRightWidth?: string
  marginLeft?: string
  marginRight?: string
}

function parsePx(raw?: string): number {
  if (!raw) return 0
  const n = Number.parseFloat(raw)
  return Number.isFinite(n) ? n : 0
}

/**
 * 计算胶囊的真实内容所需尺寸（DIP），解耦于当前 BrowserWindow 宽度，
 * 避免 `max-w-[94vw]` + `offsetWidth` 形成收缩死循环。
 */
export function measureOverlayDockCapsuleSize(
  cap: OverlayDockMeasureNode,
  isVertical: boolean,
  getStyle?: (el: OverlayDockMeasureNode) => OverlayDockMeasureStyle
): { w: number; h: number } {
  if (isVertical) {
    return {
      w: Math.max(1, Math.ceil(Math.max(cap.offsetWidth ?? 0, cap.scrollWidth))),
      h: Math.max(1, Math.ceil(Math.max(cap.offsetHeight ?? 0, cap.scrollHeight))),
    }
  }
  const readStyle =
    getStyle ??
    ((el) =>
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? (window.getComputedStyle(el as unknown as Element) as OverlayDockMeasureStyle)
        : {})
  const capStyle = readStyle(cap)
  const children = cap.children ? Array.from(cap.children) : []
  if (children.length === 0) {
    return {
      w: Math.max(1, Math.ceil(Math.max(cap.offsetWidth ?? 0, cap.scrollWidth))),
      h: Math.max(1, Math.ceil(Math.max(cap.offsetHeight ?? 0, cap.scrollHeight))),
    }
  }
  const gap = parsePx(capStyle.columnGap) || parsePx(capStyle.gap)
  let totalW =
    parsePx(capStyle.paddingLeft) +
    parsePx(capStyle.paddingRight) +
    parsePx(capStyle.borderLeftWidth) +
    parsePx(capStyle.borderRightWidth)
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    const cs = readStyle(child)
    const childW = Math.max(child.offsetWidth ?? 0, child.scrollWidth)
    totalW += childW + parsePx(cs.marginLeft) + parsePx(cs.marginRight)
    if (i > 0) totalW += gap
  }
  return {
    w: Math.max(1, Math.ceil(totalW)),
    h: Math.max(1, Math.ceil(Math.max(cap.offsetHeight ?? 0, cap.scrollHeight))),
  }
}

export interface OverlayDockVoiceControl {
  enabled: boolean
  phase: Parameters<typeof VoiceWaveButton>[0]['phase']
  levelRef?: React.MutableRefObject<number>
  elapsedSeconds?: number
  errorMessage?: string | null
  onClick: () => void
  onCancel?: () => void
  onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void
}

export interface OverlayDockViewProps {
  dockState: OverlayDockState
  agentStatus: AgentStatusSummary
  notificationUnreadCount: number
  notificationPersistentCount: number
  notificationHighestLevel: 'info' | 'success' | 'warning' | 'error'
  plugins: PluginRuntimeState[]
  edgeDockStates?: EdgeDockPluginState[]
  widgetWindows?: WidgetWindowRuntimeInfo[]
  widgetsEnabled?: boolean
  maxOpenWindows?: number
  windows?: OverlayDockWindowItem[]
  showExplorerButton?: boolean
  explorerOpen?: boolean
  voice?: OverlayDockVoiceControl
  popoverRef?: React.RefObject<HTMLDivElement | null>
  capsuleRef?: React.RefObject<HTMLDivElement | null>
  onPointerEnter?: () => void
  onPointerLeave?: () => void
  onToggleChat: () => void
  onToggleRouterViewer: () => void
  onOpenSearch: () => void
  onTogglePluginsPopover: () => void
  onOpenEdgeDock: (pluginId: string) => void
  onToggleAllWidgets?: (visible: boolean) => void
  onSetWidgetVisible?: (nodeId: string, visible: boolean) => void
  onSetWidgetPinned?: (nodeId: string, pinned: boolean) => void
  onResetWidgetPosition?: (nodeId: string) => void
  onAiModifyWidget?: (pluginId: string) => void
  onCreateWidgetWindow?: (pluginId: string) => void
  onOpenHealth: () => void
  onImportDeskp: () => void
  onToggleNotifications: () => void
  onOpenSettings: () => void
  onToggleExplorer?: () => void
  onActivateWindow?: (hwnd: string) => void
  onToggleTrayOverflow?: () => void
  onQuit?: () => void
}

export const OverlayDockView: React.FC<OverlayDockViewProps> = ({
  dockState,
  agentStatus,
  notificationUnreadCount,
  notificationPersistentCount,
  notificationHighestLevel,
  plugins,
  edgeDockStates = [],
  widgetWindows = [],
  widgetsEnabled = true,
  maxOpenWindows = OVERLAY_WIDGET_MAX_OPEN_DEFAULT,
  windows = [],
  showExplorerButton = false,
  explorerOpen = false,
  voice,
  popoverRef,
  capsuleRef,
  onPointerEnter,
  onPointerLeave,
  onToggleChat,
  onToggleRouterViewer,
  onOpenSearch,
  onTogglePluginsPopover,
  onOpenEdgeDock,
  onToggleAllWidgets,
  onSetWidgetVisible,
  onSetWidgetPinned,
  onResetWidgetPosition,
  onAiModifyWidget,
  onCreateWidgetWindow,
  onOpenHealth,
  onImportDeskp,
  onToggleNotifications,
  onOpenSettings,
  onToggleExplorer,
  onActivateWindow,
  onToggleTrayOverflow,
  onQuit,
}) => {
  const { l } = useI18n()
  const isVertical =
    dockState.position === 'left-center' || dockState.position === 'right-center'
  const hud = getDeckHudMetrics(dockState.size)
  const openWindows = useMemo(() => windows.filter((w) => !w.isMinimized), [windows])
  const minimizedWindows = useMemo(() => windows.filter((w) => w.isMinimized), [windows])
  const showExpanded = dockState.expanded || dockState.pluginsPopoverOpen
  const hasNotifications = notificationUnreadCount > 0 || notificationPersistentCount > 0
  const notifCount = Math.max(notificationUnreadCount, notificationPersistentCount)
  const notifDotColor =
    notificationHighestLevel === 'error' || notificationHighestLevel === 'warning'
      ? 'var(--desk-danger)'
      : 'var(--desk-accent)'

  const edgeDockPlugins = useMemo(
    () => plugins.filter((p) => p.enabled && p.manifest.mountMode === 'edge-dock'),
    [plugins]
  )
  const widgetPlugins = useMemo(
    () => plugins.filter((p) => p.enabled && p.manifest.mountMode !== 'edge-dock'),
    [plugins]
  )
  const pluginById = useMemo(
    () => new Map(plugins.map((p) => [p.manifest.id, p])),
    [plugins]
  )
  const edgeDockStateById = useMemo(
    () => new Map(edgeDockStates.map((s) => [s.pluginId, s])),
    [edgeDockStates]
  )
  const mountedPluginIds = useMemo(
    () => new Set(widgetWindows.map((w) => w.pluginId)),
    [widgetWindows]
  )
  const unmountedWidgetPlugins = useMemo(
    () => widgetPlugins.filter((p) => !mountedPluginIds.has(p.manifest.id)),
    [widgetPlugins, mountedPluginIds]
  )
  const openWidgetCount = widgetWindows.filter((w) => w.visible).length
  const atWidgetLimit = openWidgetCount >= maxOpenWindows
  const canOpenMoreWidgets = widgetsEnabled && !atWidgetLimit

  const popoverAlignClass =
    dockState.position === 'bottom-center'
      ? 'flex-col-reverse items-center'
      : dockState.position === 'left-center'
        ? 'flex-row items-center'
        : dockState.position === 'right-center'
          ? 'flex-row-reverse items-center'
          : 'flex-col items-center'

  return (
    <div
      className={`w-full h-full flex justify-center bg-transparent select-none ${
        !showExpanded
          ? 'items-center'
          : dockState.position === 'bottom-center'
            ? 'items-end pb-1.5'
            : dockState.position === 'left-center'
              ? 'items-center justify-start pl-1'
              : dockState.position === 'right-center'
                ? 'items-center justify-end pr-1'
                : 'items-start pt-1'
      }`}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      {!showExpanded ? (
        <div
          data-overlay-dock-idle-bar="true"
          className="rounded-full"
          style={{
            width: isVertical
              ? `${OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP}px`
              : `${OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP}px`,
            height: isVertical
              ? `${OVERLAY_DOCK_IDLE_BAR_LENGTH_DIP}px`
              : `${OVERLAY_DOCK_IDLE_BAR_THICKNESS_DIP}px`,
            background: 'var(--desk-bg-surface-strong)',
            border: '1px solid var(--desk-border-strong)',
            opacity: 0.72,
          }}
        />
      ) : (
        <div className={`flex gap-2 max-w-full ${popoverAlignClass}`}>
          <div
            ref={capsuleRef}
            data-overlay-dock-capsule="true"
            className={`desk-popover rounded-full flex items-center max-w-full overflow-hidden ${
              isVertical ? 'flex-col py-2 px-1' : 'flex-row'
            }`}
            style={{
              background: 'var(--desk-bg-surface-strong)',
              border: '1px solid var(--desk-border)',
              color: 'var(--desk-text-primary)',
              gap: `${hud.gapDip}px`,
              fontSize: `${hud.fontSizePx}px`,
              ...(isVertical
                ? { minWidth: `${hud.barHeightDip}px` }
                : {
                    height: `${hud.barHeightDip}px`,
                    paddingLeft: `${hud.barPaddingXDip}px`,
                    paddingRight: `${hud.barPaddingXDip}px`,
                  }),
            }}
            onMouseDown={(e) => {
              e.preventDefault()
            }}
          >
            {voice?.enabled && (
              <>
                <VoiceWaveButton
                  variant="dock"
                  phase={voice.phase}
                  sizeDip={hud.itemHeightDip}
                  levelRef={voice.levelRef}
                  elapsedSeconds={voice.elapsedSeconds}
                  errorMessage={voice.errorMessage}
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
                  className={isVertical ? 'h-px w-4 shrink-0' : 'w-px shrink-0'}
                  style={{
                    background: 'var(--desk-separator)',
                    ...(isVertical ? {} : { height: `${hud.separatorHeightDip}px` }),
                  }}
                />
              </>
            )}

            <button
              type="button"
              data-overlay-dock-btn="settings"
              onClick={onOpenSettings}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1.5 cursor-pointer desk-pressable"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('设置（外观 / 语言 / 提供商 / 智能叠加）', 'Settings (Appearance / Language / Providers / Smart Overlay)')}
              aria-label={l('设置', 'Settings')}
            >
              <Settings size={hud.homeIconSize} style={{ color: 'var(--desk-text-secondary)' }} />
              {!isVertical && <span>{l('设置', 'Settings')}</span>}
            </button>

            {showExplorerButton && onToggleExplorer && (
              <button
                type="button"
                data-overlay-dock-btn="files"
                data-on={explorerOpen}
                onClick={onToggleExplorer}
                className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1.5 cursor-pointer desk-pressable"
                style={{
                  height: `${hud.itemHeightDip}px`,
                  paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                  paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                  width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                  fontSize: `${hud.fontSizePx}px`,
                  background: explorerOpen ? 'var(--desk-bg-active)' : undefined,
                }}
                title={
                  explorerOpen
                    ? l('关闭独立文件浏览器牌堆 (Esc / Win + E)', 'Close File Explorer deck (Esc / Win + E)')
                    : l('打开独立文件浏览器牌堆 (Win + E)', 'Open File Explorer deck (Win + E)')
                }
                aria-label={l('文件', 'Files')}
              >
                <FolderOpen size={hud.homeIconSize} style={{ color: 'var(--desk-text-secondary)' }} />
                {!isVertical && <span>{l('文件', 'Files')}</span>}
              </button>
            )}

            <button
              type="button"
              data-overlay-dock-btn="chat"
              onClick={onToggleChat}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1.5 cursor-pointer desk-pressable"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('聊天抽屉 (Win+S / Alt+A)', 'Chat Drawer (Win+S / Alt+A)')}
            >
              {agentStatus.runningCount > 0 ? (
                <Loader2 size={hud.homeIconSize} className="animate-spin" style={{ color: 'var(--desk-info)' }} />
              ) : (
                <Bot size={hud.homeIconSize} style={{ color: 'var(--desk-accent)' }} />
              )}
              {!isVertical && <span>{l('聊天', 'Chat')}</span>}
              {agentStatus.waitingApprovalCount > 0 && (
                <span
                  className="desk-chip tabular-nums px-1.5"
                  style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
                >
                  {agentStatus.waitingApprovalCount}
                </span>
              )}
            </button>

            <button
              type="button"
              data-overlay-dock-btn="router"
              onClick={onToggleRouterViewer}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1.5 cursor-pointer desk-pressable"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('路由查看器', 'Router Viewer')}
            >
              <Network size={hud.homeIconSize} />
              {!isVertical && <span>{l('路由', 'Routers')}</span>}
            </button>

            <button
              type="button"
              data-overlay-dock-btn="search"
              onClick={onOpenSearch}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1.5 cursor-pointer desk-pressable"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('快捷搜索 (Alt+Space)', 'Quick Search (Alt+Space)')}
            >
              <Search size={hud.homeIconSize} />
              {!isVertical && <span>{l('搜索', 'Search')}</span>}
            </button>

            <button
              type="button"
              data-overlay-dock-btn="plugins"
              onClick={onTogglePluginsPopover}
              aria-expanded={dockState.pluginsPopoverOpen}
              className={`desk-btn desk-btn-sm desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1 cursor-pointer desk-pressable ${
                dockState.pluginsPopoverOpen ? 'desk-btn-primary' : 'desk-btn-ghost'
              }`}
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('插件与小窗', 'Plugins & Widgets')}
            >
              <Puzzle size={hud.homeIconSize} />
              {!isVertical && <span>{l('插件', 'Plugins')}</span>}
              {!isVertical && <ChevronDown size={11} />}
            </button>

            <button
              type="button"
              data-overlay-dock-btn="notifications"
              onClick={onToggleNotifications}
              className="desk-btn desk-btn-sm desk-btn-ghost desk-btn-pill shrink-0 whitespace-nowrap flex items-center gap-1 relative cursor-pointer desk-pressable"
              style={{
                height: `${hud.itemHeightDip}px`,
                paddingLeft: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                paddingRight: isVertical ? undefined : `${hud.itemPaddingXDip}px`,
                width: isVertical ? `${hud.itemHeightDip}px` : undefined,
                fontSize: `${hud.fontSizePx}px`,
              }}
              title={l('通知中心', 'Notifications')}
              aria-label={l('通知中心', 'Notifications')}
            >
              <Bell size={hud.homeIconSize} />
              {hasNotifications && (
                <>
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ background: notifDotColor }}
                  />
                  <span className="tabular-nums text-[length:var(--desk-fs-xs)]">{notifCount}</span>
                </>
              )}
            </button>

            {!isVertical && windows.length > 0 && (
              <>
                <span
                  data-overlay-dock-windows-separator="true"
                  className="w-px shrink-0"
                  style={{
                    height: `${hud.separatorHeightDip}px`,
                    background: 'var(--desk-separator)',
                  }}
                />
                <div
                  data-overlay-dock-windows="true"
                  className="flex items-center min-w-0 overflow-x-auto"
                  style={{ gap: `${Math.max(4, Math.round(hud.gapDip * 0.75))}px` }}
                >
                  {openWindows.map((win, idx) => {
                    const isActive = win.isForeground
                    const shortTitle =
                      win.title.length > hud.maxTitleChars
                        ? `${win.title.slice(0, hud.maxTitleChars - 1)}…`
                        : win.title || win.processName || l('窗口 {index}', 'Window {index}', { index: idx + 1 })
                    const monogram = (win.processName || win.title || `${idx + 1}`)
                      .trim()
                      .slice(0, 1)
                      .toUpperCase()
                    return (
                      <button
                        key={win.hwnd}
                        type="button"
                        data-overlay-dock-window-hwnd={win.hwnd}
                        data-active={isActive ? 'true' : 'false'}
                        onClick={() => onActivateWindow?.(win.hwnd)}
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
                        title={win.title || win.processName}
                      >
                        {win.iconDataUrl ? (
                          <img
                            src={win.iconDataUrl}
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

                  {openWindows.length > 0 && minimizedWindows.length > 0 && (
                    <span
                      data-overlay-dock-minimized-separator="true"
                      className="w-px shrink-0 mx-0.5"
                      style={{
                        height: `${hud.separatorHeightDip}px`,
                        background: 'var(--desk-separator)',
                      }}
                    />
                  )}

                  {minimizedWindows.map((win, idx) => {
                    const title =
                      win.title || win.processName || l('窗口 {index}', 'Window {index}', { index: idx + 1 })
                    const monogram = (win.processName || win.title || `${idx + 1}`)
                      .trim()
                      .slice(0, 1)
                      .toUpperCase()
                    const label = l('{title}（已最小化 · 点击恢复）', '{title} (Minimized · click to restore)', {
                      title,
                    })
                    return (
                      <button
                        key={`min-${win.hwnd}`}
                        type="button"
                        data-overlay-dock-minimized-hwnd={win.hwnd}
                        onClick={() => onActivateWindow?.(win.hwnd)}
                        className="relative rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-opacity opacity-60 hover:opacity-100 hover:bg-[var(--desk-bg-hover)]"
                        style={{
                          width: `${hud.itemHeightDip}px`,
                          height: `${hud.itemHeightDip}px`,
                          color: 'var(--desk-text-secondary)',
                        }}
                        title={label}
                        aria-label={label}
                      >
                        {win.iconDataUrl ? (
                          <img
                            src={win.iconDataUrl}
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
                          className="absolute bottom-0.5 left-1/2 -translate-x-1/2 h-0.5 rounded-full"
                          style={{
                            width: `${Math.max(8, Math.round(hud.iconSizeDip * 0.45))}px`,
                            background: 'var(--desk-text-secondary)',
                          }}
                        />
                      </button>
                    )
                  })}
                </div>
              </>
            )}

            {(onToggleTrayOverflow || onQuit) && (
              <>
                <span
                  data-overlay-dock-tray-separator="true"
                  className={isVertical ? 'h-px w-4 shrink-0' : 'w-px shrink-0'}
                  style={{
                    background: 'var(--desk-separator)',
                    ...(isVertical ? {} : { height: `${hud.separatorHeightDip}px` }),
                  }}
                />
                {onToggleTrayOverflow && (
                  <button
                    type="button"
                    data-overlay-dock-tray-overflow="true"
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
                )}
                {onQuit && (
                  <button
                    type="button"
                    data-overlay-dock-btn="quit"
                    onClick={onQuit}
                    className="rounded-full flex items-center justify-center hover:opacity-100 opacity-80 hover:bg-[var(--desk-danger-soft)] cursor-pointer shrink-0 transition-colors desk-pressable"
                    style={{
                      width: `${hud.itemHeightDip}px`,
                      height: `${hud.itemHeightDip}px`,
                      color: 'var(--desk-danger)',
                    }}
                    title={l('退出 superagent 并恢复系统设置', 'Quit superagent and restore system settings')}
                    aria-label={l('退出 superagent', 'Quit superagent')}
                  >
                    <Power size={hud.navIconSize} />
                  </button>
                )}
              </>
            )}
          </div>

          {dockState.pluginsPopoverOpen && (
            <div
              ref={popoverRef}
              data-overlay-dock-plugins-popover="true"
              className="desk-popover rounded-[var(--desk-radius-lg)] p-2.5 flex flex-col gap-2 w-[300px] max-w-full"
              style={{
                background: 'var(--desk-bg-surface-strong)',
                border: '1px solid var(--desk-border)',
                color: 'var(--desk-text-primary)',
              }}
            >
              <div className="flex flex-col gap-1">
                <div className="desk-section-label px-1.5 flex items-center justify-between">
                  <span>{l('贴边抽屉插件', 'Edge-Dock Plugins')}</span>
                  <span className="tabular-nums">{edgeDockPlugins.length}</span>
                </div>
                {edgeDockPlugins.length === 0 ? (
                  <div
                    className="px-2 py-1.5 text-[length:var(--desk-fs-xs)]"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {l('暂无已启用的贴边抽屉插件', 'No enabled edge-dock plugins')}
                  </div>
                ) : (
                  edgeDockPlugins.map((p) => {
                    const st = edgeDockStateById.get(p.manifest.id)
                    const isOpen = st?.phase === 'open' || st?.phase === 'pinned'
                    return (
                      <button
                        key={p.manifest.id}
                        type="button"
                        onClick={() => onOpenEdgeDock(p.manifest.id)}
                        className="desk-menu-item flex items-center justify-between gap-2 text-[length:var(--desk-fs-sm)] desk-pressable"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <PanelTop size={13} className="shrink-0" />
                          <span className="truncate">{p.manifest.name}</span>
                        </span>
                        <span className="flex items-center gap-1 shrink-0">
                          {st?.pinned ? (
                            <span
                              className="desk-chip"
                              style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
                            >
                              {l('钉住', 'Pinned')}
                            </span>
                          ) : isOpen ? (
                            <span
                              className="desk-chip"
                              style={{ background: 'var(--desk-info-soft)', color: 'var(--desk-info)' }}
                            >
                              {l('已展开', 'Open')}
                            </span>
                          ) : null}
                          <span className="desk-chip tabular-nums">T{p.manifest.tier}</span>
                        </span>
                      </button>
                    )
                  })
                )}
              </div>

              <div className="desk-divider" />

              <div className="flex flex-col gap-1">
                <div className="desk-section-label px-1.5 flex items-center justify-between gap-2">
                  <span>{l('桌面挂件小窗', 'Widget Windows')}</span>
                  <div className="flex items-center gap-1.5">
                    <span className="tabular-nums">
                      {openWidgetCount}/{maxOpenWindows}
                    </span>
                    {widgetWindows.length > 0 && onToggleAllWidgets && (
                      <button
                        type="button"
                        data-overlay-dock-widgets-toggle-all="true"
                        onClick={() => onToggleAllWidgets(openWidgetCount === 0)}
                        className="desk-btn desk-btn-sm desk-btn-ghost px-1.5 py-0 h-5 text-[length:var(--desk-fs-xs)] desk-pressable"
                        disabled={openWidgetCount === 0 && !widgetsEnabled}
                      >
                        {openWidgetCount > 0 ? l('全部隐藏', 'Hide All') : l('全部显示', 'Show All')}
                      </button>
                    )}
                  </div>
                </div>
                {!widgetsEnabled && (
                  <div
                    className="px-2 py-1 text-[length:var(--desk-fs-xs)] rounded-[var(--desk-radius-sm)]"
                    style={{ background: 'var(--desk-bg-control)', color: 'var(--desk-text-secondary)' }}
                  >
                    {l('已在设置中停用独立挂件小窗', 'Standalone widget windows are disabled in Settings')}
                  </div>
                )}
                {atWidgetLimit && widgetsEnabled && (
                  <div
                    data-overlay-dock-widget-limit-hint="true"
                    className="px-2 py-1 text-[length:var(--desk-fs-xs)] rounded-[var(--desk-radius-sm)] tabular-nums"
                    style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
                  >
                    {l(
                      '已达同时打开小窗上限 ({max})',
                      'Reached max open widget windows ({max})',
                      { max: maxOpenWindows }
                    )}
                  </div>
                )}
                {widgetWindows.length === 0 && unmountedWidgetPlugins.length === 0 ? (
                  <div
                    className="px-2 py-1.5 text-[length:var(--desk-fs-xs)]"
                    style={{ color: 'var(--desk-text-secondary)' }}
                  >
                    {l('暂无已启用的挂件插件', 'No enabled widget plugins')}
                  </div>
                ) : (
                  <div className="flex flex-col gap-0.5 max-h-56 overflow-y-auto desk-scroll">
                    {widgetWindows.map((w) => {
                      const p = pluginById.get(w.pluginId)
                      const name = p?.manifest.name ?? w.pluginId
                      const showDisabled = !w.visible && !canOpenMoreWidgets
                      return (
                        <div
                          key={w.nodeId}
                          data-overlay-dock-widget-row={w.nodeId}
                          className="px-1.5 py-1 rounded-[var(--desk-radius-sm)] flex items-center justify-between gap-1.5 text-[length:var(--desk-fs-sm)]"
                          style={{ background: 'var(--desk-bg-control)' }}
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate">{name}</span>
                            <span className="desk-chip shrink-0 tabular-nums">T{w.tier}</span>
                          </span>
                          <span className="flex items-center gap-0.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => onSetWidgetVisible?.(w.nodeId, !w.visible)}
                              disabled={showDisabled}
                              className="desk-icon-btn-xs desk-btn-ghost desk-pressable"
                              title={w.visible ? l('隐藏小窗', 'Hide') : l('显示小窗', 'Show')}
                              aria-label={w.visible ? l('隐藏小窗', 'Hide') : l('显示小窗', 'Show')}
                            >
                              {w.visible ? <Eye size={12} /> : <EyeOff size={12} />}
                            </button>
                            <button
                              type="button"
                              onClick={() => onSetWidgetPinned?.(w.nodeId, !w.pinned)}
                              className={`desk-icon-btn-xs desk-pressable ${w.pinned ? 'desk-btn-primary' : 'desk-btn-ghost'}`}
                              title={w.pinned ? l('取消置顶', 'Unpin') : l('置顶小窗', 'Pin on top')}
                              aria-label={w.pinned ? l('取消置顶', 'Unpin') : l('置顶小窗', 'Pin on top')}
                            >
                              {w.pinned ? <PinOff size={12} /> : <Pin size={12} />}
                            </button>
                            <button
                              type="button"
                              onClick={() => onResetWidgetPosition?.(w.nodeId)}
                              className="desk-icon-btn-xs desk-btn-ghost desk-pressable"
                              title={l('重置到屏幕居中', 'Reset to center')}
                              aria-label={l('重置到屏幕居中', 'Reset to center')}
                            >
                              <Crosshair size={12} />
                            </button>
                            <button
                              type="button"
                              onClick={() => onAiModifyWidget?.(w.pluginId)}
                              className="desk-icon-btn-xs desk-btn-ghost desk-pressable"
                              title={l('AI 局部魔改', 'AI Modify')}
                              aria-label={l('AI 局部魔改', 'AI Modify')}
                            >
                              <Wand2 size={12} />
                            </button>
                          </span>
                        </div>
                      )
                    })}
                    {unmountedWidgetPlugins.map((p) => (
                      <div
                        key={p.manifest.id}
                        className="px-1.5 py-1 rounded-[var(--desk-radius-sm)] flex items-center justify-between gap-2 text-[length:var(--desk-fs-sm)]"
                        style={{ color: 'var(--desk-text-secondary)' }}
                      >
                        <span className="truncate">{p.manifest.name}</span>
                        <button
                          type="button"
                          onClick={() => onCreateWidgetWindow?.(p.manifest.id)}
                          disabled={!canOpenMoreWidgets}
                          className="desk-btn desk-btn-sm desk-btn-ghost h-6 px-1.5 shrink-0 flex items-center gap-1 text-[length:var(--desk-fs-xs)] desk-pressable"
                        >
                          <Plus size={11} />
                          <span>{l('弹出小窗', 'Open')}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="desk-divider" />

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={onOpenHealth}
                  className="desk-btn desk-btn-sm desk-btn-ghost flex-1 flex items-center justify-center gap-1.5 text-[length:var(--desk-fs-xs)] desk-pressable"
                >
                  <Activity size={12} />
                  <span>{l('插件健康监控', 'Health Monitor')}</span>
                </button>
                <button
                  type="button"
                  onClick={onImportDeskp}
                  className="desk-btn desk-btn-sm desk-btn-ghost flex-1 flex items-center justify-center gap-1.5 text-[length:var(--desk-fs-xs)] desk-pressable"
                >
                  <Upload size={12} />
                  <span>{l('导入 .deskp', 'Import .deskp')}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export const OverlayDockApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const slots = useShellPluginSlots(rpc)
  const hashParams = useRef(parseWindowHashParams()).current
  const fileInputRef = useRef<HTMLInputElement>(null)
  const capsuleRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const [dockState, setDockState] = useState<OverlayDockState>({
    visible: true,
    expanded: false,
    pinnedOpen: false,
    displayId: hashParams.displayId ?? 'primary',
    position: DEFAULT_SMART_OVERLAY_CONFIG.dock.position,
    autoHide: DEFAULT_SMART_OVERLAY_CONFIG.dock.autoHide,
    size: DEFAULT_SMART_OVERLAY_CONFIG.dock.size,
    suppressedByFullscreen: false,
    pluginsPopoverOpen: false,
    widgetCount: 0,
    openWidgetCount: 0,
    edgeDockCount: 0,
    notificationUnreadCount: 0,
    notificationPersistentCount: 0,
  })
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary>({
    runningCount: 0,
    waitingApprovalCount: 0,
    activeRuns: [],
  })
  const [notifState, setNotifState] = useState<NotificationCenterState | null>(null)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
  const [edgeDockStates, setEdgeDockStates] = useState<EdgeDockPluginState[]>([])
  const [widgetWindows, setWidgetWindows] = useState<WidgetWindowRuntimeInfo[]>([])
  const [widgetsEnabled, setWidgetsEnabled] = useState(true)
  const [maxOpenWindows, setMaxOpenWindows] = useState(OVERLAY_WIDGET_MAX_OPEN_DEFAULT)
  const [windows, setWindows] = useState<OverlayDockWindowItem[]>([])
  const [explorerOpen, setExplorerOpen] = useState(false)

  const dockVoiceEnabled = slots.isEnabled('voice')
  const explorerEnabled = slots.isEnabled('file-explorer')
  const dockVoice = useVoiceCapture({
    rpc: dockVoiceEnabled ? rpc : undefined,
    source: 'dock',
    ownerWindowRole: 'overlay-dock',
    ownerDisplayId: dockState.displayId ?? hashParams.displayId,
    autoDeliver: true,
  })

  useEffect(() => {
    void rpc.invoke('overlayDock.setVoiceActive', dockVoice.isActive).catch(() => undefined)
  }, [rpc, dockVoice.isActive])

  const refreshWidgetConfig = useCallback(() => {
    void rpc
      .invoke<MergedDeskConfig>('config.getMerged')
      .then((cfg) => {
        if (cfg?.smartOverlay?.widgets) {
          setWidgetsEnabled(cfg.smartOverlay.widgets.enabled)
          setMaxOpenWindows(cfg.smartOverlay.widgets.maxOpenWindows)
        }
      })
      .catch(() => undefined)
  }, [rpc])

  const loadSnapshot = useCallback(() => {
    void rpc
      .invoke<OverlayDockState>('overlayDock.getState')
      .then((s) => s && setDockState(s))
      .catch(() => undefined)
    void rpc
      .invoke<AgentStatusSummary>('agent.getStatus')
      .then((s) => s && setAgentStatus(s))
      .catch(() => undefined)
    void rpc
      .invoke<NotificationCenterState>('notifications.getState')
      .then((s) => s && setNotifState(s))
      .catch(() => undefined)
    void rpc
      .invoke<PluginRuntimeState[]>('sandbox.listPlugins')
      .then((list) => Array.isArray(list) && setPlugins(list))
      .catch(() => undefined)
    void rpc
      .invoke<EdgeDockPluginState[]>('edgeDock.list')
      .then((list) => Array.isArray(list) && setEdgeDockStates(list))
      .catch(() => undefined)
    void rpc
      .invoke<WidgetWindowRuntimeInfo[]>('widgetWindow.list')
      .then((list) => Array.isArray(list) && setWidgetWindows(list))
      .catch(() => undefined)
    void rpc
      .invoke<OverlayDockWindowItem[]>('overlayDock.listWindows')
      .then((list) => Array.isArray(list) && setWindows(list))
      .catch(() => undefined)
    void rpc
      .invoke<{ open?: boolean }>('explorer.getState')
      .then((st) => {
        if (st && typeof st.open === 'boolean') setExplorerOpen(st.open)
      })
      .catch(() => undefined)
    refreshWidgetConfig()
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => s?.theme && applyThemeToDocument(s.theme, { animate: false }))
      .catch(() => undefined)
    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then((st) => st && applyAppearanceToDocument(st, { scaleRootRem: false }))
      .catch(() => undefined)
  }, [rpc])

  useEffect(() => {
    // §6.2 无 #desktop 时由 OverlayDockApp 主动上报心跳，防止看门狗误回滚。
    rpc.sendHeartbeat()
    loadSnapshot()

    const unsubs = [
      rpc.on<OverlayDockState>('overlayDock:state', (s) => s && setDockState(s)),
      rpc.on<AgentStatusSummary>('agent:status', (s) => s && setAgentStatus(s)),
      rpc.on<NotificationCenterState>('notifications:state', (s) => s && setNotifState(s)),
      rpc.on<PluginRuntimeState[]>(
        'sandbox:plugins-updated',
        (list) => Array.isArray(list) && setPlugins(list)
      ),
      rpc.on<EdgeDockPluginState>('edgeDock:state', (st) => {
        if (!st) return
        setEdgeDockStates((prev) => {
          const idx = prev.findIndex((item) => item.pluginId === st.pluginId)
          if (idx < 0) return [...prev, st]
          const next = [...prev]
          next[idx] = st
          return next
        })
      }),
      rpc.on<WidgetWindowRuntimeInfo[]>(
        'widgetWindow:updated',
        (list) => Array.isArray(list) && setWidgetWindows(list)
      ),
      rpc.on<OverlayDockWindowItem[]>(
        'overlayDock:windows',
        (list) => Array.isArray(list) && setWindows(list)
      ),
      rpc.on<{ open?: boolean }>('explorer:visibility-changed', (ev) => {
        if (typeof ev?.open === 'boolean') setExplorerOpen(ev.open)
      }),
      rpc.on('config:patch-changed', () => {
        refreshWidgetConfig()
      }),
      rpc.on<ThemeTokens>('theme:changed', (t) => t && applyThemeToDocument(t)),
      rpc.on<AppearanceState>(
        'appearance:changed',
        (st) => st && applyAppearanceToDocument(st, { scaleRootRem: false })
      ),
      rpc.on('host:rebooted', () => {
        rpc.sendHeartbeat()
        loadSnapshot()
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, loadSnapshot, refreshWidgetConfig])

  useEffect(() => {
    if (!dockState.pluginsPopoverOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dockState.pluginsPopoverOpen, rpc])

  const windowsSig = useMemo(
    () =>
      windows
        .map((w) => `${w.hwnd}:${w.isForeground ? 1 : 0}:${w.isMinimized ? 1 : 0}:${w.title}`)
        .join('|'),
    [windows]
  )

  useLayoutEffect(() => {
    if (!dockState.expanded && !dockState.pluginsPopoverOpen) return
    let rafId = 0
    const report = () => {
      rafId = 0
      const cap = capsuleRef.current
      const pop = popoverRef.current
      if (!cap) return
      const isVertical =
        dockState.position === 'left-center' || dockState.position === 'right-center'
      const { w: capW, h: capH } = measureOverlayDockCapsuleSize(cap, isVertical)
      if (!(capW > 0 && capH > 0)) return
      let w = capW
      let h = capH
      if (pop) {
        if (isVertical) {
          w = capW + 8 + pop.offsetWidth
          h = Math.max(capH, pop.offsetHeight)
        } else {
          w = Math.max(capW, pop.offsetWidth)
          h = capH + 8 + pop.offsetHeight
        }
      }
      void rpc.invoke('overlayDock.reportPanelSize', { w, h }).catch(() => undefined)
    }
    const scheduleReport = () => {
      if (rafId) return
      rafId = requestAnimationFrame(report)
    }
    report()
    const observer = new ResizeObserver(scheduleReport)
    if (capsuleRef.current) observer.observe(capsuleRef.current)
    if (popoverRef.current) observer.observe(popoverRef.current)
    return () => {
      if (rafId) cancelAnimationFrame(rafId)
      observer.disconnect()
    }
  }, [
    rpc,
    dockState.expanded,
    dockState.pluginsPopoverOpen,
    dockState.position,
    dockState.size,
    plugins.length,
    windowsSig,
    explorerEnabled,
    dockVoiceEnabled,
    dockVoice.enabled,
    agentStatus.waitingApprovalCount,
    notifState?.unreadCount,
    notifState?.persistentCount,
  ])

  const notificationHighestLevel = useMemo(
    () => (notifState ? getHighestNotificationLevel(notifState.active) : 'info'),
    [notifState]
  )

  const handleImportFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      await rpc.invoke('plugin.importDeskp', text)
    } catch {
      // 导入失败由宿主/弹窗提示
    }
  }

  return (
    <>
      <OverlayDockView
        dockState={dockState}
        agentStatus={agentStatus}
        notificationUnreadCount={notifState?.unreadCount ?? dockState.notificationUnreadCount}
        notificationPersistentCount={
          notifState?.persistentCount ?? dockState.notificationPersistentCount
        }
        notificationHighestLevel={notificationHighestLevel}
        plugins={plugins}
        edgeDockStates={edgeDockStates}
        widgetWindows={widgetWindows}
        widgetsEnabled={widgetsEnabled}
        maxOpenWindows={maxOpenWindows}
        windows={windows}
        showExplorerButton={explorerEnabled}
        explorerOpen={explorerOpen}
        capsuleRef={capsuleRef}
        popoverRef={popoverRef}
        onPointerEnter={() => void rpc.invoke('overlayDock.pointerEnter').catch(() => undefined)}
        onPointerLeave={() => void rpc.invoke('overlayDock.pointerLeave').catch(() => undefined)}
        onToggleChat={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('overlayDrawer.toggle', 'home').catch(() => undefined)
        }}
        onToggleRouterViewer={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('overlayDrawer.toggle', 'router-viewer').catch(() => undefined)
        }}
        onOpenSearch={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('shell.toggleOverlay', 'launcher').catch(() => undefined)
        }}
        onTogglePluginsPopover={() =>
          void rpc
            .invoke('overlayDock.setPluginsPopoverOpen', !dockState.pluginsPopoverOpen)
            .catch(() => undefined)
        }
        onOpenEdgeDock={(pluginId) =>
          void rpc.invoke('overlayDock.openEdgeDock', pluginId).catch(() => undefined)
        }
        onToggleAllWidgets={(visible) =>
          void rpc.invoke('widgetWindow.setAllVisible', visible).catch(() => undefined)
        }
        onSetWidgetVisible={(nodeId, visible) =>
          void rpc.invoke('widgetWindow.setVisible', nodeId, visible).catch(() => undefined)
        }
        onSetWidgetPinned={(nodeId, pinned) =>
          void rpc.invoke('widgetWindow.setPinned', nodeId, pinned).catch(() => undefined)
        }
        onResetWidgetPosition={(nodeId) =>
          void rpc.invoke('widgetWindow.resetPosition', nodeId).catch(() => undefined)
        }
        onAiModifyWidget={(pluginId) => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc
            .invoke('overlayDrawer.setPhase', 'home', {
              context: { targetPluginId: pluginId, action: 'modify' },
            })
            .catch(() => undefined)
        }}
        onCreateWidgetWindow={(pluginId) =>
          void rpc.invoke('widgetWindow.createForPlugin', pluginId).catch(() => undefined)
        }
        onOpenHealth={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('shell.openHealth').catch(() => undefined)
        }}
        onImportDeskp={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          fileInputRef.current?.click()
        }}
        onToggleNotifications={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('notifications.toggleDrawer').catch(() => undefined)
        }}
        onOpenSettings={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('shell.openAgentSettings').catch(() => undefined)
        }}
        onToggleExplorer={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('explorer.toggle').catch(() => undefined)
        }}
        onActivateWindow={(hwnd) => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('overlayDock.activateWindow', hwnd).catch(() => undefined)
        }}
        onToggleTrayOverflow={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('shell.toggleTrayPopup', { anchor: 'dock' }).catch(() => undefined)
        }}
        onQuit={() => {
          void rpc.invoke('overlayDock.setPluginsPopoverOpen', false).catch(() => undefined)
          void rpc.invoke('shell.quit').catch(() => undefined)
        }}
        voice={
          dockVoiceEnabled && dockVoice.enabled
            ? {
                enabled: true,
                phase: dockVoice.visualPhase,
                levelRef: dockVoice.levelRef,
                elapsedSeconds: dockVoice.elapsedSeconds,
                errorMessage: dockVoice.errorMessage,
                onClick: () => {
                  const action = resolveVoiceButtonClickAction(
                    dockVoice.visualPhase,
                    dockVoice.errorCode
                  )
                  if (action === 'voice-settings') {
                    void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
                    return
                  }
                  if (action === 'mic-privacy') {
                    void rpc
                      .invoke('os.openExternal', 'ms-settings:privacy-microphone')
                      .catch(() => rpc.invoke('shell.openAgentSettings', { tab: 'voice' }))
                    return
                  }
                  dockVoice.toggle('dock')
                },
                onCancel: () => dockVoice.cancel({ silent: true }),
                onContextMenu: (e) => {
                  e.preventDefault()
                  if (dockVoice.isActive) dockVoice.cancel({ silent: true })
                  else void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
                },
              }
            : undefined
        }
      />
      <input
        ref={fileInputRef}
        type="file"
        accept=".deskp,.json"
        className="hidden"
        onChange={(e) => void handleImportFileChange(e)}
      />
      {/* §6.2 无 #desktop 时托管 TrialSandboxRunner，确保 AI 造挂件自愈闭环可用 */}
      <React.Suspense fallback={null}>
        <LazyTrialSandboxRunner rpc={rpc} />
      </React.Suspense>
    </>
  )
}
