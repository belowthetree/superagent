import React, { useEffect, useState } from 'react'
import {
  Sparkles,
  Search,
  SlidersHorizontal,
  Palette,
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
  ChevronDown,
} from 'lucide-react'
import type {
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
  brokenCount: number
  pluginCount: number
  onOpenLauncher: () => void
  onOpenSwitcher: () => void
  onOpenAiCreator: () => void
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
  'glass-dark': '深色毛玻璃',
  'glass-light': '浅色毛玻璃',
  'pixel-retro': '像素复古',
  'cyber-neon': '赛博霓虹',
}

const LAYOUT_MODES: Array<{ id: LayoutMode; shortLabel: string; label: string }> = [
  { id: 'free', shortLabel: '自由', label: '自由窗口' },
  { id: 'tiling', shortLabel: 'Dwindle', label: 'Dwindle 平铺' },
  { id: 'grid', shortLabel: '网格', label: '网格布局' },
  { id: 'monocle', shortLabel: '堆叠', label: '单窗堆叠' },
]

export const StatusBarPlugin: React.FC<StatusBarPluginProps> = ({
  editMode,
  layoutMode,
  wmState,
  themePreset,
  attachStatus,
  taskbarStatus,
  activeLlm,
  brokenCount,
  pluginCount,
  onOpenLauncher,
  onOpenSwitcher,
  onOpenAiCreator,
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

  const layoutLabel = LAYOUT_MODES.find((m) => m.id === layoutMode)?.shortLabel ?? '自由'
  const isLightTheme = themePreset === 'glass-light'
  const selectBg = isLightTheme ? '#f8fafc' : '#0f172a'
  const selectColor = isLightTheme ? '#0f172a' : '#f1f5f9'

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

  return (
    <header
      className="fixed inset-0 h-10 flex items-center justify-between px-3 gap-2 select-none overflow-hidden"
      style={{
        zIndex: 900,
        background: 'var(--desk-bg-surface-strong)',
        backdropFilter: 'blur(var(--desk-blur))',
        WebkitBackdropFilter: 'blur(var(--desk-blur))',
        borderBottom: '1px solid var(--desk-border)',
        color: 'var(--desk-text-primary)',
      }}
    >
      {/* Left: Brand & Quick Launchers */}
      <div className="flex items-center gap-2 min-w-0 shrink-0">
        {onShowDesktop ? (
          <button
            onClick={onShowDesktop}
            className="flex items-center gap-1.5 pr-2 border-r whitespace-nowrap shrink-0 cursor-pointer hover:opacity-85 transition"
            style={{ borderColor: 'var(--desk-border)' }}
            title="回到智体桌面 / 还原窗口 (Win + D)"
          >
            <div
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{ background: 'var(--desk-accent)', boxShadow: '0 0 10px var(--desk-accent)' }}
            />
            <span className="text-xs font-bold tracking-wide whitespace-nowrap">superagent</span>
          </button>
        ) : (
          <div className="flex items-center gap-1.5 pr-2 border-r whitespace-nowrap shrink-0" style={{ borderColor: 'var(--desk-border)' }}>
            <div
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{ background: 'var(--desk-accent)', boxShadow: '0 0 10px var(--desk-accent)' }}
            />
            <span className="text-xs font-bold tracking-wide whitespace-nowrap">superagent</span>
          </div>
        )}

        <button
          onClick={onOpenLauncher}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition hover:brightness-110 cursor-pointer whitespace-nowrap shrink-0"
          style={{
            background: 'rgba(148, 163, 184, 0.12)',
            border: '1px solid var(--desk-border)',
            color: 'var(--desk-text-primary)',
          }}
          title="Spotlight 搜索 (Alt + Space) · Ctrl+Enter 与智体对话"
        >
          <Search size={12} style={{ color: 'var(--desk-accent)' }} />
          <span>搜索</span>
          <kbd className="text-[10px] opacity-60 hidden lg:inline">Alt+Space</kbd>
        </button>

        <button
          onClick={onOpenSwitcher}
          disabled={layoutMode === 'tiling'}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition whitespace-nowrap shrink-0"
          style={{
            background: 'rgba(148, 163, 184, 0.12)',
            border: '1px solid var(--desk-border)',
            color: 'var(--desk-text-primary)',
            opacity: layoutMode === 'tiling' ? 0.45 : 1,
            cursor: layoutMode === 'tiling' ? 'not-allowed' : 'pointer',
          }}
          title={
            layoutMode === 'tiling'
              ? '平铺模式下已禁用 Alt+Tab 窗口切换（请使用 Win+方向键 或 Alt+Space 搜索）'
              : '窗口切换器 (Alt + Tab)'
          }
        >
          <Layers size={12} style={{ color: 'var(--desk-accent)' }} />
          <span>窗口切换</span>
        </button>

        <button
          onClick={onOpenAiCreator}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition hover:brightness-110 cursor-pointer whitespace-nowrap shrink-0"
          style={{
            background: 'var(--desk-accent-soft)',
            border: '1px solid var(--desk-border-active)',
            color: 'var(--desk-accent)',
          }}
          title="AI 造物台 (Alt + A)"
        >
          <Sparkles size={12} />
          <span>AI 造插件</span>
        </button>

        <button
          onClick={onToggleEditMode}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs transition cursor-pointer whitespace-nowrap shrink-0"
          style={{
            background: editMode ? 'var(--desk-accent)' : 'rgba(148, 163, 184, 0.12)',
            color: editMode ? '#08101e' : 'var(--desk-text-primary)',
            border: `1px solid ${editMode ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
            fontWeight: editMode ? 600 : 400,
          }}
          title="进入/退出自由编辑态 (Alt + E)"
        >
          <SlidersHorizontal size={12} />
          <span>{editMode ? '完成编辑' : '编辑桌面'}</span>
        </button>
      </div>

      {/* Right: Layout / Theme / OS Layer / Health / Clock */}
      <div className="flex items-center gap-1.5 text-xs shrink-0 whitespace-nowrap">
        <div
          className="relative flex items-center gap-1 px-2 py-1 rounded-md hover:brightness-110 whitespace-nowrap shrink-0 focus-within:ring-1 focus-within:ring-[var(--desk-accent)]"
          style={{
            border: `1px solid ${layoutMode !== 'free' ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
            background: layoutMode !== 'free' ? 'var(--desk-accent-soft)' : 'rgba(148, 163, 184, 0.08)',
          }}
          title="选择外部窗口与桌面布局模式 · Dwindle 专属快捷键: Win+方向键 / Alt+HJKL 切焦点 · Ctrl+Win+方向键 / Alt+Shift+HJKL 挪动窗口 · Win+N 最小化/还原 · Win+M 浮窗最大化 · Alt+R 翻转分割 · Alt+± 调比例 · Alt+Shift+F 浮动"
        >
          <span className="pointer-events-none flex items-center gap-1">
            {layoutMode === 'grid' && <LayoutGrid size={12} />}
            {layoutMode === 'free' && <Move size={12} />}
            {layoutMode === 'tiling' && <Columns2 size={12} />}
            {layoutMode === 'monocle' && <Maximize2 size={12} />}
            <span>{layoutLabel}</span>
            {wmState && wmState.enabled && wmState.managedCount > 0 && (
              <span className="text-[10px] opacity-75 tabular-nums">({wmState.managedCount})</span>
            )}
            <ChevronDown size={11} className="opacity-70 shrink-0" />
          </span>
          <select
            aria-label="窗口布局模式"
            value={layoutMode}
            onChange={(e) => onChangeLayoutMode(e.target.value as LayoutMode)}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            style={{
              colorScheme: isLightTheme ? 'light' : 'dark',
              backgroundColor: selectBg,
              color: selectColor,
            }}
          >
            {LAYOUT_MODES.map((m) => (
              <option
                key={m.id}
                value={m.id}
                style={{ backgroundColor: selectBg, color: selectColor }}
              >
                {m.label}
              </option>
            ))}
          </select>
        </div>

        {onToggleSplit && layoutMode === 'tiling' && (
          <button
            onClick={onToggleSplit}
            className="p-1.5 rounded-md cursor-pointer hover:brightness-125 shrink-0"
            style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
            title="翻转当前平铺分割方向 (Alt + R)"
          >
            <SplitSquareHorizontal size={11} />
          </button>
        )}

        {onRelayoutWindows && layoutMode !== 'free' && (
          <button
            onClick={onRelayoutWindows}
            className="p-1.5 rounded-md cursor-pointer hover:brightness-125 shrink-0"
            style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
            title="立即重排所有纳管窗口"
          >
            <RefreshCw size={11} />
          </button>
        )}

        <button
          onClick={onCycleTheme}
          className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer hover:brightness-110 whitespace-nowrap shrink-0"
          style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
          title="一键切换全局主题 Token"
        >
          <Palette size={12} style={{ color: 'var(--desk-accent)' }} />
          <span className="hidden lg:inline">{THEME_LABELS[themePreset]}</span>
        </button>

        <button
          onClick={onToggleAttachDesktop}
          className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer hover:brightness-110 whitespace-nowrap shrink-0"
          style={{
            border: `1px solid ${attachStatus.attached ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
            background: attachStatus.attached ? 'var(--desk-accent-soft)' : 'rgba(148, 163, 184, 0.08)',
          }}
          title={attachStatus.message}
        >
          {attachStatus.attached ? <Monitor size={12} /> : <MonitorOff size={12} />}
          <span className="hidden xl:inline">{layerLabel}</span>
        </button>

        {onToggleTaskbarMode && (
          <button
            onClick={onToggleTaskbarMode}
            className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer hover:brightness-110 whitespace-nowrap shrink-0"
            style={{
              border: `1px solid ${tbMode === 'immersive' ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
              background: tbMode === 'immersive' ? 'var(--desk-accent-soft)' : 'rgba(148, 163, 184, 0.08)',
            }}
            title={taskbarTitle}
          >
            {tbMode === 'immersive' && <PanelBottomClose size={12} />}
            {tbMode === 'autohide' && <PanelBottom size={12} />}
            {tbMode === 'native' && <PanelBottomOpen size={12} />}
            <span>{taskbarLabel}</span>
          </button>
        )}

        {onOpenSystemSettings && (
          <button
            onClick={onOpenSystemSettings}
            className="p-1.5 rounded-md cursor-pointer hover:brightness-125 shrink-0"
            style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
            title="打开 Windows 系统设置"
          >
            <Settings size={12} />
          </button>
        )}

        <button
          onClick={onOpenHealth}
          className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer hover:brightness-110 whitespace-nowrap shrink-0"
          style={{
            border: `1px solid ${brokenCount > 0 ? 'rgba(248,113,113,0.65)' : 'var(--desk-border)'}`,
            background: brokenCount > 0 ? 'rgba(127,29,29,0.4)' : 'rgba(148, 163, 184, 0.08)',
            color: brokenCount > 0 ? '#fecaca' : 'var(--desk-text-primary)',
          }}
          title="查看沙箱进程监控与插件健康度"
        >
          <ShieldCheck size={12} />
          <span>{brokenCount > 0 ? `${brokenCount} 熔断` : `${pluginCount} 插件`}</span>
        </button>

        {activeLlm && (
          <div
            className="hidden lg:flex items-center gap-1 px-2 py-1 rounded-lg opacity-80"
            style={{ border: '1px solid var(--desk-border)' }}
            title={`当前 LLM 接缝: ${activeLlm.label} (${activeLlm.model})`}
          >
            <Cpu size={11} style={{ color: 'var(--desk-accent)' }} />
            <span className="text-[11px]">{activeLlm.provider}</span>
          </div>
        )}

        <button
          onClick={onRebootHost}
          className="p-1.5 rounded-lg cursor-pointer hover:brightness-125"
          style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
          title="进程内热重启 Cordis 微内核"
        >
          <RotateCcw size={12} />
        </button>

        <span
          className="pl-2 border-l text-xs font-semibold tabular-nums"
          style={{ borderColor: 'var(--desk-border)' }}
        >
          {timeStr}
        </span>

        {onQuit && (
          <button
            onClick={onQuit}
            className="flex items-center gap-1 px-2 py-1 rounded-md cursor-pointer hover:brightness-125 whitespace-nowrap shrink-0"
            style={{
              border: '1px solid rgba(248, 113, 113, 0.4)',
              background: 'rgba(127, 29, 29, 0.28)',
              color: '#fecaca',
            }}
            title="退出 superagent 并恢复系统设置"
          >
            <Power size={12} />
            <span>退出</span>
          </button>
        )}
      </div>
    </header>
  )
}
