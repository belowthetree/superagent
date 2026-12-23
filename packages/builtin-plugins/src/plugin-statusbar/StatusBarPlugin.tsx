import React, { useEffect, useState } from 'react'
import {
  Sparkles,
  Search,
  SlidersHorizontal,
  Palette,
  LayoutGrid,
  Move,
  Columns2,
  ShieldCheck,
  Monitor,
  MonitorOff,
  Cpu,
  RotateCcw,
  Layers,
} from 'lucide-react'
import type { DesktopAttachStatus, LayoutMode, LlmProviderConfig, ThemePresetId } from '@superagent/shared'

export interface StatusBarPluginProps {
  editMode: boolean
  layoutMode: LayoutMode
  themePreset: ThemePresetId
  attachStatus: DesktopAttachStatus
  activeLlm: LlmProviderConfig | null
  brokenCount: number
  pluginCount: number
  onOpenLauncher: () => void
  onOpenSwitcher: () => void
  onOpenAiCreator: () => void
  onToggleEditMode: () => void
  onChangeLayoutMode: (mode: LayoutMode) => void
  onCycleTheme: () => void
  onToggleAttachDesktop: () => void
  onOpenHealth: () => void
  onRebootHost: () => void
}

const THEME_LABELS: Record<ThemePresetId, string> = {
  'glass-dark': '深色毛玻璃',
  'glass-light': '浅色毛玻璃',
  'pixel-retro': '像素复古',
  'cyber-neon': '赛博霓虹',
}

export const StatusBarPlugin: React.FC<StatusBarPluginProps> = ({
  editMode,
  layoutMode,
  themePreset,
  attachStatus,
  activeLlm,
  brokenCount,
  pluginCount,
  onOpenLauncher,
  onOpenSwitcher,
  onOpenAiCreator,
  onToggleEditMode,
  onChangeLayoutMode,
  onCycleTheme,
  onToggleAttachDesktop,
  onOpenHealth,
  onRebootHost,
}) => {
  const [clock, setClock] = useState(() => new Date())

  useEffect(() => {
    const t = setInterval(() => setClock(new Date()), 1000)
    return () => clearInterval(t)
  }, [])

  const timeStr = clock.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

  const nextLayout = (): LayoutMode => {
    if (layoutMode === 'grid') return 'free'
    if (layoutMode === 'free') return 'tiling'
    return 'grid'
  }

  return (
    <header
      className="fixed top-2 left-3 right-3 h-10 flex items-center justify-between px-3 gap-2 select-none"
      style={{
        zIndex: 900,
        background: 'var(--desk-bg-surface)',
        backdropFilter: 'blur(var(--desk-blur))',
        WebkitBackdropFilter: 'blur(var(--desk-blur))',
        border: '1px solid var(--desk-border)',
        borderRadius: 'var(--desk-radius)',
        boxShadow: 'var(--desk-shadow)',
        color: 'var(--desk-text-primary)',
      }}
    >
      {/* Left: Brand & Quick Launchers */}
      <div className="flex items-center gap-2 min-w-0">
        <div className="flex items-center gap-1.5 pr-2 border-r" style={{ borderColor: 'var(--desk-border)' }}>
          <div
            className="w-2.5 h-2.5 rounded-full"
            style={{ background: 'var(--desk-accent)', boxShadow: '0 0 10px var(--desk-accent)' }}
          />
          <span className="text-xs font-bold tracking-wide">superagent</span>
        </div>

        <button
          onClick={onOpenLauncher}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs transition hover:brightness-110 cursor-pointer"
          style={{
            background: 'rgba(148, 163, 184, 0.12)',
            border: '1px solid var(--desk-border)',
            color: 'var(--desk-text-primary)',
          }}
          title="全局启动器 (Alt + Space)"
        >
          <Search size={12} style={{ color: 'var(--desk-accent)' }} />
          <span>启动器</span>
          <kbd className="text-[10px] opacity-60 hidden sm:inline">Alt+Space</kbd>
        </button>

        <button
          onClick={onOpenSwitcher}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs transition hover:brightness-110 cursor-pointer"
          style={{
            background: 'rgba(148, 163, 184, 0.12)',
            border: '1px solid var(--desk-border)',
            color: 'var(--desk-text-primary)',
          }}
          title="窗口切换器 (Alt + Tab)"
        >
          <Layers size={12} style={{ color: 'var(--desk-accent)' }} />
          <span className="hidden sm:inline">窗口切换</span>
        </button>

        <button
          onClick={onOpenAiCreator}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium transition hover:brightness-110 cursor-pointer"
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
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs transition cursor-pointer"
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
      <div className="flex items-center gap-1.5 text-xs shrink-0">
        <button
          onClick={() => onChangeLayoutMode(nextLayout())}
          className="flex items-center gap-1 px-2 py-1 rounded-lg cursor-pointer hover:brightness-110"
          style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
          title="切换画布布局模式 (grid / free / tiling)"
        >
          {layoutMode === 'grid' && <LayoutGrid size={12} />}
          {layoutMode === 'free' && <Move size={12} />}
          {layoutMode === 'tiling' && <Columns2 size={12} />}
          <span className="hidden md:inline">{layoutMode === 'grid' ? '网格' : layoutMode === 'free' ? '自由' : '平铺'}</span>
        </button>

        <button
          onClick={onCycleTheme}
          className="flex items-center gap-1 px-2 py-1 rounded-lg cursor-pointer hover:brightness-110"
          style={{ border: '1px solid var(--desk-border)', background: 'rgba(148, 163, 184, 0.08)' }}
          title="一键切换全局主题 Token"
        >
          <Palette size={12} style={{ color: 'var(--desk-accent)' }} />
          <span className="hidden lg:inline">{THEME_LABELS[themePreset]}</span>
        </button>

        <button
          onClick={onToggleAttachDesktop}
          className="flex items-center gap-1 px-2 py-1 rounded-lg cursor-pointer hover:brightness-110"
          style={{
            border: `1px solid ${attachStatus.attached ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
            background: attachStatus.attached ? 'var(--desk-accent-soft)' : 'rgba(148, 163, 184, 0.08)',
          }}
          title={attachStatus.message}
        >
          {attachStatus.attached ? <Monitor size={12} /> : <MonitorOff size={12} />}
          <span className="hidden xl:inline">{attachStatus.attached ? '已挂载壁纸层' : '挂载壁纸层'}</span>
        </button>

        <button
          onClick={onOpenHealth}
          className="flex items-center gap-1 px-2 py-1 rounded-lg cursor-pointer hover:brightness-110"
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
      </div>
    </header>
  )
}
