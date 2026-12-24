import React, { useEffect, useState } from 'react'
import {
  Sparkles,
  Search,
  LayoutGrid,
  Move,
  Columns2,
  Maximize2,
  ShieldCheck,
  Monitor,
  MonitorOff,
  Cpu,
  RotateCcw,
  Layers,
  RefreshCw,
  PanelBottomClose,
  PanelBottom,
  PanelBottomOpen,
  Settings,
  Power,
  SplitSquareHorizontal,
  Sun,
  Moon,
  Loader2,
} from 'lucide-react'
import type {
  AgentStatusSummary,
  DesktopAttachStatus,
  LayoutMode,
  LlmProviderConfig,
  TaskbarStatus,
  ThemePresetId,
  WindowManagerState,
} from '@superagent/shared'

export interface StatusBarPluginProps {
  editMode: boolean
  layoutMode: LayoutMode
  wmState?: WindowManagerState | null
  themePreset: ThemePresetId
  attachStatus: DesktopAttachStatus
  taskbarStatus?: TaskbarStatus | null
  activeLlm: LlmProviderConfig | null
  agentStatus?: AgentStatusSummary | null
  brokenCount: number
  pluginCount: number
  /** 'minimal' renders the compact secondary-display top bar (default 'full' keeps primary unchanged). */
  variant?: 'full' | 'minimal'
  /** Multi-monitor screen badge such as `屏 1` / `屏 2`. */
  displayBadge?: string
  onOpenLauncher: () => void
  onOpenSwitcher: () => void
  onOpenAgent: () => void
  onOpenAgentSettings: () => void
  onToggleEditMode: () => void
  onChangeLayoutMode: (mode: LayoutMode) => void
  onRelayoutWindows?: () => void
  onToggleSplit?: () => void
  onCycleTheme: () => void
  onToggleAttachDesktop: () => void
  onToggleTaskbarMode?: () => void
  onOpenSystemSettings?: () => void
  onShowDesktop?: () => void
  onOpenHealth: () => void
  onRebootHost: () => void
  onQuit?: () => void
}

const THEME_LABELS: Record<ThemePresetId, string> = {
  'glass-dark': '深色',
  'glass-light': '浅色',
}

const LAYOUT_MODES: Array<{ id: LayoutMode; label: string; Icon: React.ComponentType<{ size?: number }> }> = [
  { id: 'free', label: '自由窗口', Icon: Move },
  { id: 'tiling', label: 'Dwindle 平铺', Icon: Columns2 },
  { id: 'grid', label: '网格布局', Icon: LayoutGrid },
  { id: 'monocle', label: '单窗堆叠', Icon: Maximize2 },
]

/**
 * macOS-style menu bar: translucent material, bold app name, plain-text menus on the left,
 * borderless status items on the right.
 */
export const StatusBarPlugin: React.FC<StatusBarPluginProps> = ({
  editMode,
  layoutMode,
  wmState,
  themePreset,
  attachStatus,
  taskbarStatus,
  activeLlm,
  agentStatus,
  brokenCount,
  pluginCount,
  variant = 'full',
  displayBadge,
  onOpenLauncher,
  onOpenSwitcher,
  onOpenAgent,
  onOpenAgentSettings,
  onToggleEditMode,
  onChangeLayoutMode,
  onRelayoutWindows,
  onToggleSplit,
  onCycleTheme,
  onToggleAttachDesktop,
  onToggleTaskbarMode,
  onOpenSystemSettings,
  onShowDesktop,
  onOpenHealth,
  onRebootHost,
  onQuit,
}) => {
  const [clock, setClock] = useState(() => new Date())

  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000)
    return () => clearInterval(t)
  }, [])

  const timeStr = clock.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const isLightTheme = themePreset === 'glass-light'

  const layerLabel =
    attachStatus.mode === 'bottom-lock'
      ? '底层驻留'
      : attachStatus.attached
        ? '壁纸层'
        : '独立窗'

  const tbMode = taskbarStatus?.mode ?? 'immersive'
  const taskbarLabel =
    tbMode === 'immersive' ? '底栏:隐藏' : tbMode === 'autohide' ? '底栏:自动隐藏' : '底栏:原生'
  const taskbarTitle = `${taskbarStatus?.message ?? 'Windows 底栏控制'}（点击在 方案2:沉浸隐藏 与 方案1:自动隐藏 间切换）`

  const brand = (
    <>
      <span
        className="w-3.5 h-3.5 rounded-[4px] shrink-0"
        style={{
          // The light preset is monochrome: fade the accent into grey instead of indigo.
          background: isLightTheme
            ? 'linear-gradient(145deg, var(--desk-accent), color-mix(in srgb, var(--desk-accent) 55%, #8e8e93))'
            : 'linear-gradient(145deg, var(--desk-accent), color-mix(in srgb, var(--desk-accent) 55%, #5e5ce6))',
          boxShadow: 'inset 0 0 0 0.5px rgba(255, 255, 255, 0.35)',
        }}
      />
      <span className="font-bold tracking-tight">superagent</span>
    </>
  )

  if (variant === 'minimal') {
    return (
      <header
        className="fixed inset-0 h-10 flex items-center justify-between px-3 gap-3 select-none overflow-hidden"
        style={{
          zIndex: 900,
          background: 'var(--desk-bg-surface-strong)',
          backdropFilter: 'var(--desk-material)',
          WebkitBackdropFilter: 'var(--desk-material)',
          borderBottom: '1px solid var(--desk-border)',
          color: 'var(--desk-text-primary)',
        }}
      >
        {/* Left: compact brand + display badge (Win+D) and search */}
        <div className="flex items-center gap-0.5 min-w-0 shrink-0">
          {onShowDesktop ? (
            <button
              onClick={onShowDesktop}
              className="desk-menu-item desk-pressable"
              title="回到智体桌面 / 还原窗口 (Win + D)"
            >
              {brand}
              {displayBadge && <span className="desk-chip shrink-0">{displayBadge}</span>}
            </button>
          ) : (
            <div className="desk-menu-item">
              {brand}
              {displayBadge && <span className="desk-chip shrink-0">{displayBadge}</span>}
            </div>
          )}
          <button
            onClick={onOpenLauncher}
            className="desk-menu-item desk-pressable"
            title="Spotlight 搜索 (Alt + Space)"
          >
            <Search size={13} style={{ color: 'var(--desk-accent)' }} />
            <span>搜索</span>
          </button>
          {agentStatus && (agentStatus.runningCount > 0 || agentStatus.waitingApprovalCount > 0) && (
            <button
              onClick={onOpenAgent}
              className="desk-menu-item desk-pressable"
              title="打开桌面智体 (Alt + A)"
            >
              {agentStatus.runningCount > 0 ? (
                <Loader2 size={12} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
              ) : (
                <Sparkles size={12} style={{ color: 'var(--desk-accent)' }} />
              )}
              <span>智体</span>
              {agentStatus.waitingApprovalCount > 0 && (
                <span
                  className="desk-chip tabular-nums"
                  style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
                >
                  {agentStatus.waitingApprovalCount}
                </span>
              )}
            </button>
          )}
        </div>

        {/* Right: compact layout mode switcher, window count and clock */}
        <div className="flex items-center gap-1 text-[13px] shrink-0 whitespace-nowrap">
          <div className="desk-segmented" role="group" aria-label="窗口布局模式">
            {LAYOUT_MODES.map(({ id, label, Icon }) => (
              <button
                key={id}
                onClick={() => onChangeLayoutMode(id)}
                data-active={layoutMode === id}
                aria-pressed={layoutMode === id}
                aria-label={label}
                className="desk-segmented-item desk-item"
                title={label}
              >
                <Icon size={12} />
              </button>
            ))}
          </div>
          {wmState && wmState.enabled && wmState.managedCount > 0 && (
            <span className="desk-chip tabular-nums" title="当前纳管的外部窗口数">
              {wmState.managedCount}
            </span>
          )}
          <span className="pl-1.5 ml-0.5 font-medium tabular-nums">{timeStr}</span>
        </div>
      </header>
    )
  }

  return (
    <header
      className="fixed inset-0 h-10 flex items-center justify-between px-3 gap-3 select-none overflow-hidden"
      style={{
        zIndex: 900,
        background: 'var(--desk-bg-surface-strong)',
        backdropFilter: 'var(--desk-material)',
        WebkitBackdropFilter: 'var(--desk-material)',
        borderBottom: '1px solid var(--desk-border)',
        color: 'var(--desk-text-primary)',
      }}
    >
      {/* Left: Brand & menus */}
      <div className="flex items-center gap-0.5 min-w-0 shrink-0">
        {onShowDesktop ? (
          <button
            onClick={onShowDesktop}
            className="desk-menu-item desk-pressable"
            title="回到智体桌面 / 还原窗口 (Win + D)"
          >
            {brand}
          </button>
        ) : (
          <div className="desk-menu-item">{brand}</div>
        )}

        <span className="w-px h-4 mx-1.5 shrink-0" style={{ background: 'var(--desk-separator)' }} />

        <button
          onClick={onOpenLauncher}
          className="desk-menu-item desk-pressable"
          title="Spotlight 搜索 (Alt + Space) · Ctrl+Enter 与智体对话"
        >
          <Search size={13} style={{ color: 'var(--desk-accent)' }} />
          <span>搜索</span>
          <kbd className="desk-kbd hidden lg:inline">Alt+Space</kbd>
        </button>

        <button
          onClick={onOpenSwitcher}
          disabled={layoutMode === 'tiling'}
          className="desk-menu-item desk-pressable disabled:opacity-45"
          title={
            layoutMode === 'tiling'
              ? '平铺模式下已禁用 Alt+Tab 窗口切换（请使用 Win+方向键、Win 键 Dock 或 Alt+Space 搜索）'
              : '窗口切换器 (Alt + Tab)'
          }
        >
          <Layers size={13} />
          <span>窗口</span>
        </button>

        <button
          onClick={onOpenAgent}
          className="desk-menu-item desk-pressable"
          title="桌面智体 (Alt + A) · 关闭窗口后仍可在后台续跑"
        >
          {agentStatus && agentStatus.runningCount > 0 ? (
            <Loader2 size={13} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
          ) : (
            <Sparkles size={13} style={{ color: 'var(--desk-accent)' }} />
          )}
          <span>智体</span>
          {agentStatus && agentStatus.waitingApprovalCount > 0 && (
            <span
              className="desk-chip tabular-nums"
              style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
              title={`${agentStatus.waitingApprovalCount} 个工具调用待审批`}
            >
              {agentStatus.waitingApprovalCount}
            </span>
          )}
        </button>

        <button
          onClick={onOpenAgentSettings}
          className="desk-menu-item desk-pressable"
          title="智体设置（模型提供商与 ACP 智能体连接）"
        >
          <Settings size={13} />
          <span className="hidden xl:inline">智体设置</span>
        </button>

        <button
          onClick={onToggleEditMode}
          data-on={editMode}
          className="desk-menu-item desk-pressable"
          title="进入/退出自由编辑态 (Alt + E)"
        >
          <span>{editMode ? '完成编辑' : '编辑桌面'}</span>
        </button>
      </div>

      {/* Right: status items */}
      <div className="flex items-center gap-1 text-[13px] shrink-0 whitespace-nowrap">
        <div
          className="desk-segmented"
          role="group"
          aria-label="窗口布局模式"
          title="选择外部窗口的布局模式（桌面挂件有自己的布局模式，在编辑检查器里设置） · Dwindle 专属快捷键: Win+方向键 / Alt+HJKL 切焦点 · Ctrl+Win+方向键 / Alt+Shift+HJKL 挪动窗口 · Win+N 最小化/还原 · Win+M 浮窗最大化 · Alt+R 翻转分割 · Alt+± 调比例 · Alt+Shift+F 浮动"
        >
          {LAYOUT_MODES.map(({ id, label, Icon }) => (
            <button
              key={id}
              onClick={() => onChangeLayoutMode(id)}
              data-active={layoutMode === id}
              aria-pressed={layoutMode === id}
              aria-label={label}
              className="desk-segmented-item desk-item"
              title={label}
            >
              <Icon size={13} />
            </button>
          ))}
        </div>
        {wmState && wmState.enabled && wmState.managedCount > 0 && (
          <span className="desk-chip tabular-nums" title="当前纳管的外部窗口数">
            {wmState.managedCount}
          </span>
        )}

        {onToggleSplit && layoutMode === 'tiling' && (
          <button
            onClick={onToggleSplit}
            className="desk-menu-item desk-menu-icon desk-pressable"
            title="翻转当前平铺分割方向 (Alt + R)"
          >
            <SplitSquareHorizontal size={13} />
          </button>
        )}

        {onRelayoutWindows && layoutMode !== 'free' && (
          <button
            onClick={onRelayoutWindows}
            className="desk-menu-item desk-menu-icon desk-pressable"
            title="立即重排所有纳管窗口"
          >
            <RefreshCw size={13} />
          </button>
        )}

        <span className="w-px h-4 mx-1 shrink-0" style={{ background: 'var(--desk-separator)' }} />

        <button
          onClick={onCycleTheme}
          className="desk-menu-item desk-pressable"
          title={`当前外观：${THEME_LABELS[themePreset]}（点击切换）`}
        >
          {isLightTheme ? <Moon size={13} /> : <Sun size={13} />}
          <span className="hidden lg:inline">{THEME_LABELS[themePreset]}</span>
        </button>

        <button
          onClick={onToggleAttachDesktop}
          data-on={attachStatus.attached}
          className="desk-menu-item desk-pressable"
          title={attachStatus.message}
        >
          {attachStatus.attached ? <Monitor size={13} /> : <MonitorOff size={13} />}
          <span className="hidden xl:inline">{layerLabel}</span>
        </button>

        {onToggleTaskbarMode && (
          <button
            onClick={onToggleTaskbarMode}
            className="desk-menu-item desk-pressable"
            title={taskbarTitle}
          >
            {tbMode === 'immersive' && <PanelBottomClose size={13} />}
            {tbMode === 'autohide' && <PanelBottom size={13} />}
            {tbMode === 'native' && <PanelBottomOpen size={13} />}
            <span>{taskbarLabel}</span>
          </button>
        )}

        {onOpenSystemSettings && (
          <button
            onClick={onOpenSystemSettings}
            className="desk-menu-item desk-menu-icon desk-pressable"
            title="打开 Windows 系统设置"
          >
            <Settings size={13} />
          </button>
        )}

        <button
          onClick={onOpenHealth}
          className="desk-menu-item desk-pressable"
          style={{ color: brokenCount > 0 ? 'var(--desk-danger)' : undefined }}
          title="查看沙箱进程监控与插件健康度"
        >
          <ShieldCheck size={13} />
          <span>{brokenCount > 0 ? `${brokenCount} 熔断` : `${pluginCount} 插件`}</span>
        </button>

        {activeLlm && (
          <div
            className="hidden lg:flex items-center gap-1.5 px-2 h-7"
            style={{ color: 'var(--desk-text-secondary)' }}
            title={`当前 LLM 接缝: ${activeLlm.label} (${activeLlm.model})`}
          >
            <Cpu size={12} />
            <span className="text-[12px]">{activeLlm.provider}</span>
          </div>
        )}

        <button
          onClick={onRebootHost}
          className="desk-menu-item desk-menu-icon desk-pressable"
          title="进程内热重启 Cordis 微内核"
        >
          <RotateCcw size={13} />
        </button>

        <span className="pl-2 ml-0.5 font-medium tabular-nums">{timeStr}</span>

        {onQuit && (
          <button
            onClick={onQuit}
            className="desk-menu-item desk-pressable"
            style={{ color: 'var(--desk-danger)' }}
            title="退出 superagent 并恢复系统设置"
          >
            <Power size={13} />
            <span>退出</span>
          </button>
        )}
      </div>
    </header>
  )
}
