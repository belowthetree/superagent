import React, { useEffect, useState } from 'react'
import {
  Sparkles,
  Search,
  ShieldCheck,
  Monitor,
  MonitorOff,
  Cpu,
  RotateCcw,
  Layers,
  FolderOpen,
  Settings,
  Power,
  Sun,
  Moon,
  Loader2,
} from 'lucide-react'
import type {
  AgentStatusSummary,
  DesktopAttachStatus,
  LlmProviderConfig,
  ThemePresetId,
} from '@superagent/shared'
import { useI18n } from '../i18n'

export interface StatusBarPluginProps {
  editMode: boolean
  /** 平铺模式屏蔽 Alt+Tab 时禁用窗口切换器菜单项。 */
  tilingActive?: boolean
  /** 智能优先模式且文件浏览器插件启用时展示顶栏「文件」按钮。 */
  showExplorerButton?: boolean
  explorerOpen?: boolean
  themePreset: ThemePresetId
  attachStatus: DesktopAttachStatus
  activeLlm: LlmProviderConfig | null
  agentStatus?: AgentStatusSummary | null
  brokenCount: number
  pluginCount: number
  /** 'minimal' 渲染紧凑型副屏顶栏（默认 'full' 保持主屏外观不变）。 */
  variant?: 'full' | 'minimal'
  /** 多屏显示器角标，例如 `屏 1` / `屏 2`。 */
  displayBadge?: string
  onOpenLauncher: () => void
  onOpenSwitcher: () => void
  onOpenAgent: () => void
  onOpenAgentSettings: () => void
  onToggleExplorer?: () => void
  onToggleEditMode: () => void
  onCycleTheme: () => void
  onToggleAttachDesktop: () => void
  onOpenSystemSettings?: () => void
  onShowDesktop?: () => void
  onOpenHealth: () => void
  onRebootHost: () => void
  onQuit?: () => void
}

/**
 * macOS 风格菜单栏：半透明材质、加粗应用名、左侧纯文本菜单、右侧无边框状态项。
 */
export const StatusBarPlugin: React.FC<StatusBarPluginProps> = ({
  editMode,
  tilingActive = false,
  showExplorerButton = false,
  explorerOpen = false,
  themePreset,
  attachStatus,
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
  onToggleExplorer,
  onToggleEditMode,
  onCycleTheme,
  onToggleAttachDesktop,
  onOpenSystemSettings,
  onShowDesktop,
  onOpenHealth,
  onRebootHost,
  onQuit,
}) => {
  const { l, locale } = useI18n()
  const [clock, setClock] = useState(() => new Date())

  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000)
    return () => clearInterval(t)
  }, [])

  const timeStr = clock.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })
  const isLightTheme = themePreset === 'glass-light' || themePreset === 'neumorph-light'

  const themeLabels: Record<ThemePresetId, string> = {
    'neumorph-light': l('新拟物浅色', 'Neumorph Light'),
    'neumorph-dark': l('新拟物深色', 'Neumorph Dark'),
    'glass-dark': l('扁平深色', 'Flat Dark'),
    'glass-light': l('扁平浅色', 'Flat Light'),
  }

  const layerLabel =
    attachStatus.mode === 'bottom-lock'
      ? l('底层驻留', 'Bottom-Lock')
      : attachStatus.attached
        ? l('壁纸层', 'Wallpaper')
        : l('独立窗', 'Standalone')

  const brand = (
    <>
      <span
        className="w-3.5 h-3.5 rounded-[4px] shrink-0"
        style={{
          // 浅色预设为单色风格：将强调色渐变过渡到灰色而非靛蓝色。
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
          borderBottom: '1px solid var(--desk-border)',
          color: 'var(--desk-text-primary)',
        }}
      >
        {/* 左侧：紧凑品牌标识、显示器角标 (Win+D) 与搜索 */}
        <div className="flex items-center gap-0.5 min-w-0 shrink-0">
          {onShowDesktop ? (
            <button
              onClick={onShowDesktop}
              className="desk-menu-item desk-pressable"
              title={l('回到智体桌面 / 还原窗口 (Win + D)', 'Show Agent Desktop / Restore Windows (Win + D)')}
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
            title={l('Spotlight 搜索 (Alt + Space)', 'Spotlight Search (Alt + Space)')}
          >
            <Search size={13} style={{ color: 'var(--desk-accent)' }} />
            <span>{l('搜索', 'Search')}</span>
          </button>
          {agentStatus && (agentStatus.runningCount > 0 || agentStatus.waitingApprovalCount > 0) && (
            <button
              onClick={onOpenAgent}
              className="desk-menu-item desk-pressable"
              title={l('打开桌面智体 (Alt + A)', 'Open Desktop Agent (Alt + A)')}
            >
              {agentStatus.runningCount > 0 ? (
                <Loader2 size={12} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
              ) : (
                <Sparkles size={12} style={{ color: 'var(--desk-accent)' }} />
              )}
              <span>{l('智体', 'Agent')}</span>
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

        {/* 右侧：时钟 */}
        <div className="flex items-center gap-1 text-[13px] shrink-0 whitespace-nowrap">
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
        borderBottom: '1px solid var(--desk-border)',
        color: 'var(--desk-text-primary)',
      }}
    >
      {/* 左侧：品牌标识与菜单 */}
      <div className="flex items-center gap-0.5 min-w-0 shrink-0">
        {onShowDesktop ? (
          <button
            onClick={onShowDesktop}
            className="desk-menu-item desk-pressable"
            title={l('回到智体桌面 / 还原窗口 (Win + D)', 'Show Agent Desktop / Restore Windows (Win + D)')}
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
          title={l('Spotlight 搜索 (Alt + Space) · Ctrl+Enter 与智体对话', 'Spotlight Search (Alt + Space) · Ctrl+Enter to chat with Agent')}
        >
          <Search size={13} style={{ color: 'var(--desk-accent)' }} />
          <span>{l('搜索', 'Search')}</span>
          <kbd className="desk-kbd hidden lg:inline">Alt+Space</kbd>
        </button>

        <button
          onClick={onOpenSwitcher}
          disabled={tilingActive}
          className="desk-menu-item desk-pressable disabled:opacity-45"
          title={
            tilingActive
              ? l(
                  '平铺模式下已禁用 Alt+Tab 窗口切换（请使用 Win+方向键、Win 键 Dock 或 Alt+Space 搜索）',
                  'Alt+Tab switcher is disabled in tiling mode (use Win+Arrows, Win Launchpad Dock, or Alt+Space search)'
                )
              : l('窗口切换器 (Alt + Tab)', 'Window Switcher (Alt + Tab)')
          }
        >
          <Layers size={13} />
          <span>{l('窗口', 'Windows')}</span>
        </button>

        <button
          onClick={onOpenAgent}
          className="desk-menu-item desk-pressable"
          title={l('桌面智体 (Alt + A) · 关闭窗口后仍可在后台续跑', 'Desktop Agent (Alt + A) · Keeps running in background when closed')}
        >
          {agentStatus && agentStatus.runningCount > 0 ? (
            <Loader2 size={13} className="animate-spin" style={{ color: 'var(--desk-accent)' }} />
          ) : (
            <Sparkles size={13} style={{ color: 'var(--desk-accent)' }} />
          )}
          <span>{l('智体', 'Agent')}</span>
          {agentStatus && agentStatus.waitingApprovalCount > 0 && (
            <span
              className="desk-chip tabular-nums"
              style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
              title={l('{count} 个工具调用待审批', '{count} tool call(s) awaiting approval', {
                count: agentStatus.waitingApprovalCount,
              })}
            >
              {agentStatus.waitingApprovalCount}
            </span>
          )}
        </button>

        <button
          onClick={onOpenAgentSettings}
          className="desk-menu-item desk-pressable"
          title={l('智体设置（模型提供商与 ACP 智能体连接）', 'Agent Settings (Model providers & ACP agent connections)')}
        >
          <Settings size={13} />
          <span className="hidden xl:inline">{l('智体设置', 'Agent Settings')}</span>
        </button>

        {showExplorerButton && onToggleExplorer && (
          <button
            onClick={onToggleExplorer}
            data-on={explorerOpen}
            className="desk-menu-item desk-pressable"
            title={
              explorerOpen
                ? l('关闭独立文件浏览器牌堆 (Win + E)', 'Close File Explorer deck (Win + E)')
                : l('打开独立文件浏览器牌堆 (Win + E)', 'Open File Explorer deck (Win + E)')
            }
          >
            <FolderOpen size={13} style={{ color: explorerOpen ? 'var(--desk-accent)' : undefined }} />
            <span>{l('文件', 'Files')}</span>
          </button>
        )}

        <button
          onClick={onToggleEditMode}
          data-on={editMode}
          className="desk-menu-item desk-pressable"
          title={l('进入/退出自由编辑态 (Alt + E)', 'Enter / Exit Edit Mode (Alt + E)')}
        >
          <span>{editMode ? l('完成编辑', 'Done') : l('编辑桌面', 'Edit')}</span>
        </button>
      </div>

      {/* 右侧：状态项 */}
      <div className="flex items-center gap-1 text-[13px] shrink-0 whitespace-nowrap">
        <button
          onClick={onCycleTheme}
          className="desk-menu-item desk-pressable"
          title={l('当前外观：{theme}（点击切换）', 'Current theme: {theme} (click to cycle)', {
            theme: themeLabels[themePreset],
          })}
        >
          {isLightTheme ? <Moon size={13} /> : <Sun size={13} />}
          <span className="hidden lg:inline">{themeLabels[themePreset]}</span>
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

        {onOpenSystemSettings && (
          <button
            onClick={onOpenSystemSettings}
            className="desk-menu-item desk-menu-icon desk-pressable"
            title={l('打开 Windows 系统设置', 'Open Windows Settings')}
          >
            <Settings size={13} />
          </button>
        )}

        <button
          onClick={onOpenHealth}
          className="desk-menu-item desk-pressable"
          style={{ color: brokenCount > 0 ? 'var(--desk-danger)' : undefined }}
          title={l('查看沙箱进程监控与插件健康度', 'View sandbox process monitor and plugin health')}
        >
          <ShieldCheck size={13} />
          <span>
            {brokenCount > 0
              ? l('{count} 熔断', '{count} tripped', { count: brokenCount })
              : l('{count} 插件', '{count} plugins', { count: pluginCount })}
          </span>
        </button>

        {activeLlm && (
          <div
            className="hidden lg:flex items-center gap-1.5 px-2 h-7"
            style={{ color: 'var(--desk-text-secondary)' }}
            title={l('当前 LLM 接缝: {label} ({model})', 'Active LLM seam: {label} ({model})', {
              label: activeLlm.label,
              model: activeLlm.model,
            })}
          >
            <Cpu size={12} />
            <span className="text-[12px]">{activeLlm.provider}</span>
          </div>
        )}

        <button
          onClick={onRebootHost}
          className="desk-menu-item desk-menu-icon desk-pressable"
          title={l('进程内热重启 Cordis 微内核', 'Hot-reboot Cordis microkernel in-process')}
        >
          <RotateCcw size={13} />
        </button>

        <span className="pl-2 ml-0.5 font-medium tabular-nums">{timeStr}</span>

        {onQuit && (
          <button
            onClick={onQuit}
            className="desk-menu-item desk-pressable"
            style={{ color: 'var(--desk-danger)' }}
            title={l('退出 superagent 并恢复系统设置', 'Quit superagent and restore system settings')}
          >
            <Power size={13} />
            <span>{l('退出', 'Quit')}</span>
          </button>
        )}
      </div>
    </header>
  )
}
