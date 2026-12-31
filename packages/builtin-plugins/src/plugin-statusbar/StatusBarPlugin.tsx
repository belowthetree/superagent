import React, { useEffect, useState } from 'react'
import {
  Bell,
  Search,
  ShieldCheck,
  Monitor,
  MonitorOff,
  Cpu,
  RotateCcw,
  Settings,
  Power,
  Sun,
  Moon,
} from 'lucide-react'
import type {
  AgentStatusSummary,
  DesktopAttachStatus,
  ExternalEdgeDrawerIndicator,
  LlmProviderConfig,
  NotificationLevel,
  ThemePresetId,
} from '@superagent/shared'
import { isDarkThemePreset } from '@superagent/shared'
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
  onOpenSwitcher?: () => void
  onOpenAgent?: () => void
  onOpenAgentSettings?: () => void
  onToggleExplorer?: () => void
  onToggleEditMode: () => void
  onCycleTheme: () => void
  onToggleAttachDesktop: () => void
  onOpenSystemSettings?: () => void
  onShowDesktop?: () => void
  onOpenHealth: () => void
  onRebootHost: () => void
  onQuit?: () => void
  /** 仅主屏完整顶栏使用：通知中心未读计数、常驻提醒计数、最高级别与切换回调。 */
  notificationUnreadCount?: number
  notificationPersistentCount?: number
  notificationHighestLevel?: NotificationLevel
  onToggleNotifications?: () => void
  /** 停靠在当前显示器顶边的外部自动隐藏抽屉指示条数据（如 QQ/TIM/钉钉）。 */
  externalDrawers?: ExternalEdgeDrawerIndicator[]
}

/**
 * macOS 风格菜单栏：半透明材质、加粗应用名、左侧纯文本菜单、右侧无边框状态项。
 */
export const StatusBarPlugin: React.FC<StatusBarPluginProps> = ({
  editMode,
  themePreset,
  attachStatus,
  activeLlm,
  brokenCount,
  pluginCount,
  variant = 'full',
  displayBadge,
  onOpenLauncher,
  onToggleEditMode,
  onCycleTheme,
  onToggleAttachDesktop,
  onOpenSystemSettings,
  onShowDesktop,
  onOpenHealth,
  onRebootHost,
  onQuit,
  notificationUnreadCount = 0,
  notificationPersistentCount = 0,
  notificationHighestLevel = 'info',
  onToggleNotifications,
  externalDrawers,
}) => {
  const { l, locale } = useI18n()
  const [clock, setClock] = useState(() => new Date())

  useEffect(() => {
    let timerId: ReturnType<typeof setTimeout> | null = null
    const scheduleNextMinute = () => {
      const now = Date.now()
      const delayMs = 60_000 - (now % 60_000) + 50
      timerId = setTimeout(() => {
        setClock(new Date())
        scheduleNextMinute()
      }, delayMs)
    }
    scheduleNextMinute()
    return () => {
      if (timerId !== null) clearTimeout(timerId)
    }
  }, [])

  const timeStr = clock.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hour12: false })

  const themeLabels: Record<ThemePresetId, string> = {
    'flat-light': l('扁平浅色', 'Flat Light'),
    'flat-dark': l('扁平深色', 'Flat Dark'),
  }

  const layerLabel =
    attachStatus.mode === 'bottom-lock'
      ? l('底层驻留', 'Bottom-Lock')
      : attachStatus.attached
        ? l('壁纸层', 'Wallpaper')
        : l('独立窗', 'Standalone')

/**
 * 应用图标图案：甲骨文「川」字，路径与 `assets/chuan-oracle.svg` / `.ico` 完全一致。
 *
 * 底色与字形色走主题 token：浅色主题下即「石墨底 + 反白字」，与应用图标观感一致；
 * 深色主题下自动反转为「浅底 + 深字」，不写死任何色值。
 */
const APP_GLYPH_PATH =
  'M451.08 817.9C466.93 757.84 477.9 690.98 482.18 632.77C488.54 546.32 479.72 471.37 472.67 387.39C467.28 323.14 483.18 295.72 518.16 215.64C529.17 190.42 538.01 181.02 546.94 184.88C559.78 190.44 559.39 209.06 553.53 224C523.13 301.39 509.98 324.15 514.47 386.17C520.36 467.58 528.69 548.77 522.79 629.82C517.99 695.59 507.79 751.87 487.43 824.48C480.07 850.71 457.7 904.48 445.54 900.95C431.97 897.01 445.92 837.43 451.08 817.9ZM323.45 803.9C351.36 682 299.81 562.62 296.66 453.01C295.71 408.3 296.37 367.25 309.19 319.46C317.65 287.92 339.94 265.82 354.23 273.96C365.51 280.4 361.29 308.74 355.27 330.23C343.99 370.43 339.01 415.12 339.84 451.67C342.32 560.16 394.83 685.4 365.35 812.67C360.22 834.82 346.08 897.56 323.98 891.44C306.74 886.66 318.62 825 323.45 803.9ZM651.83 868.04C636.72 863.11 648.24 799.82 654.6 775.01C684.5 658.35 687.31 563.26 658.26 459.81C631.52 364.57 656.3 279.48 679.78 186.16C686.43 159.72 696.94 117.22 712.4 123.49C727.42 129.59 732.18 166.78 722.92 205.32C702.01 292.36 678.1 363.05 705.59 463.31C732.58 561.72 729.02 659.84 698.28 789.52C691.26 819.11 671.26 874.37 651.83 868.04ZM560.82 670.2C562.8 645.85 570.41 580.53 590.3 581.23C610.03 581.93 612.88 645.59 609.97 671.17C605.47 710.62 594.08 776.09 578.53 775.3C552.14 773.95 559.23 689.87 560.82 670.2ZM380.43 495.2C380.49 469.4 387.68 439.78 408.89 439.82C432.97 439.86 437.88 474.32 437.85 493.3C437.82 516.83 429.89 551.42 407.6 551.19C391.57 551.02 380.38 512.58 380.43 495.2ZM577.13 341.28C576.63 315.86 582.09 272.94 592.04 272.7C608.27 272.32 616.52 313.84 618.74 337.37C621.44 366.06 620.05 423.66 608.91 423.87C590.36 424.22 577.65 367.04 577.13 341.28Z'

const brand = (
  <>
    <span
      aria-hidden="true"
      className="w-4 h-4 rounded-[var(--desk-radius-xs)] shrink-0 inline-flex items-center justify-center overflow-hidden"
      style={{ background: 'var(--desk-accent)' }}
    >
      <svg viewBox="0 0 1024 1024" className="w-full h-full" focusable="false">
        <path fill="var(--desk-text-on-accent)" d={APP_GLYPH_PATH} />
      </svg>
    </span>
    <span className="font-bold tracking-tight">superagent</span>
  </>
)

  const drawerIndicators =
    externalDrawers && externalDrawers.length > 0
      ? externalDrawers
          .filter((d) => d.edge === 'top' && d.spanDip.w > 0)
          .map((d) => {
            const drawerName = d.title || d.processName || l('外部抽屉', 'External Drawer')
            return (
              <span
                key={d.hwnd}
                data-external-drawer-hwnd={d.hwnd}
                data-external-drawer-state={d.state}
                className="absolute bottom-0 rounded-full"
                style={{
                  left: `${d.spanDip.x}px`,
                  width: `${Math.max(24, d.spanDip.w)}px`,
                  height: '2px',
                  background: 'var(--desk-accent)',
                  opacity: d.state === 'retracted' ? 0.65 : 0.35,
                  pointerEvents: 'none',
                  transition:
                    'left var(--desk-duration-fast) var(--desk-ease-out), width var(--desk-duration-fast) var(--desk-ease-out), opacity var(--desk-duration-fast) var(--desk-ease-out)',
                }}
                title={l(
                  '已停靠顶边抽屉：{name}（悬停顶栏下沿展开）',
                  'Docked top-edge drawer: {name} (hover below top bar to expand)',
                  { name: drawerName }
                )}
                aria-label={l('已停靠顶边抽屉：{name}', 'Docked top-edge drawer: {name}', {
                  name: drawerName,
                })}
              />
            )
          })
      : null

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
            <Search size={13} />
            <span>{l('搜索', 'Search')}</span>
          </button>
        </div>

        {/* 右侧：时钟 */}
        <div className="flex items-center gap-1 text-[13px] shrink-0 whitespace-nowrap">
          <span className="pl-1.5 ml-0.5 font-medium tabular-nums">{timeStr}</span>
        </div>
        {drawerIndicators}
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
          <Search size={13} />
          <span>{l('搜索', 'Search')}</span>
          <kbd className="desk-kbd hidden lg:inline">Alt+Space</kbd>
        </button>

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
          {isDarkThemePreset(themePreset) ? <Sun size={13} /> : <Moon size={13} />}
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
            <Settings size={13} style={{ color: 'var(--desk-text-secondary)' }} />
          </button>
        )}

        <button
          onClick={onOpenHealth}
          className="desk-menu-item desk-pressable"
          style={{ color: brokenCount > 0 ? 'var(--desk-danger)' : undefined }}
          title={l('查看沙箱进程监控与插件健康度', 'View sandbox process monitor and plugin health')}
        >
          {/* 熔断时图标与文案一起转 danger，覆盖 shared 的默认 success 配色。 */}
          <ShieldCheck size={13} style={brokenCount > 0 ? { color: 'var(--desk-danger)' } : undefined} />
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

        {onToggleNotifications && (() => {
          const hasAlert = notificationUnreadCount > 0 || notificationPersistentCount > 0
          const isUrgent =
            notificationHighestLevel === 'error' || notificationHighestLevel === 'warning'
          const tooltip = hasAlert
            ? l(
                '通知中心（未读 {unread}，常驻 {pinned}）',
                'Notifications ({unread} unread, {pinned} pinned)',
                { unread: notificationUnreadCount, pinned: notificationPersistentCount }
              )
            : l('通知中心（点击查看历史通知）', 'Notifications (click to view history)')
          return (
            <button
              type="button"
              onClick={onToggleNotifications}
              className="desk-menu-item desk-menu-icon desk-pressable relative"
              style={{
                color: hasAlert ? 'var(--desk-text-primary)' : 'var(--desk-text-secondary)',
                opacity: hasAlert ? 1 : 0.6,
              }}
              title={tooltip}
              aria-label={tooltip}
            >
              <Bell size={13} />
              {hasAlert && (
                <span
                  aria-hidden="true"
                  className="absolute top-[5px] right-[5px] w-[6px] h-[6px] rounded-full"
                  style={{
                    background: isUrgent ? 'var(--desk-danger)' : 'var(--desk-accent)',
                  }}
                />
              )}
            </button>
          )
        })()}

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
      {drawerIndicators}
    </header>
  )
}
