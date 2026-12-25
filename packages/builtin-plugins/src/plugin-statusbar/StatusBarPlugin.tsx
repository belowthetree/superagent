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

const THEME_LABELS: Record<ThemePresetId, string> = {
  'neumorph-light': '新拟物浅色',
  'neumorph-dark': '新拟物深色',
  'glass-dark': '毛玻璃深色',
  'glass-light': '毛玻璃浅色',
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
  const [clock, setClock] = useState(() => new Date())

  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000)
    return () => clearInterval(t)
  }, [])

  const timeStr = clock.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const isLightTheme = themePreset === 'glass-light' || themePreset === 'neumorph-light'
  const isNeumorph = themePreset === 'neumorph-light' || themePreset === 'neumorph-dark'

  const layerLabel =
    attachStatus.mode === 'bottom-lock'
      ? '底层驻留'
      : attachStatus.attached
        ? '壁纸层'
        : '独立窗'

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
          backdropFilter: isNeumorph ? 'none' : 'var(--desk-material)',
          WebkitBackdropFilter: isNeumorph ? 'none' : 'var(--desk-material)',
          borderBottom: isNeumorph ? '1px solid var(--desk-separator)' : '1px solid var(--desk-border)',
          boxShadow: isNeumorph ? 'var(--desk-topbar-shadow)' : undefined,
          color: 'var(--desk-text-primary)',
        }}
      >
        {/* 左侧：紧凑品牌标识、显示器角标 (Win+D) 与搜索 */}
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
        backdropFilter: 'var(--desk-material)',
        WebkitBackdropFilter: 'var(--desk-material)',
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
          disabled={tilingActive}
          className="desk-menu-item desk-pressable disabled:opacity-45"
          title={
            tilingActive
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

        {showExplorerButton && onToggleExplorer && (
          <button
            onClick={onToggleExplorer}
            data-on={explorerOpen}
            className="desk-menu-item desk-pressable"
            title={
              explorerOpen
                ? '关闭独立文件浏览器牌堆 (Win + E)'
                : '打开浅暖羊皮纸文件浏览器牌堆 (Win + E)'
            }
          >
            <FolderOpen size={13} style={{ color: explorerOpen ? 'var(--desk-accent)' : undefined }} />
            <span>文件</span>
          </button>
        )}

        <button
          onClick={onToggleEditMode}
          data-on={editMode}
          className="desk-menu-item desk-pressable"
          title="进入/退出自由编辑态 (Alt + E)"
        >
          <span>{editMode ? '完成编辑' : '编辑桌面'}</span>
        </button>
      </div>

      {/* 右侧：状态项 */}
      <div className="flex items-center gap-1 text-[13px] shrink-0 whitespace-nowrap">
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
