import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Search,
  Sparkles,
  AppWindow,
  SlidersHorizontal,
  ShieldCheck,
  Terminal,
  X,
  ArrowRight,
  Monitor,
  Layers,
  Shield,
  PanelBottomClose,
  PanelBottomOpen,
} from 'lucide-react'
import type { OsAppInfo, OsWindowInfo, PluginRuntimeState, TaskbarMode, TaskbarStatus } from '@superagent/shared'

export interface LauncherPluginProps {
  apps: OsAppInfo[]
  windows: OsWindowInfo[]
  plugins: PluginRuntimeState[]
  onClose: () => void
  onLaunchApp: (target: string) => void
  onFocusWindow: (hwnd: string) => void
  onOpenAiCreator: (initialPrompt?: string) => void
  onOpenSwitcher: () => void
  onToggleAltTabHook: () => void
  onToggleEditMode: () => void
  onOpenHealth: () => void
  onAttachToggle: () => void
  onShowDesktop?: () => void
  onSetTilingMode?: () => void
  onToggleSplit?: () => void
  onToggleActiveFloating?: () => void
  taskbarStatus?: TaskbarStatus | null
  onSetTaskbarMode?: (mode: TaskbarMode) => void
}

interface LauncherItem {
  id: string
  category: string
  title: string
  subtitle: string
  icon: React.ReactNode
  run: () => void
}

export const LauncherPlugin: React.FC<LauncherPluginProps> = ({
  apps,
  windows,
  plugins,
  onClose,
  onLaunchApp,
  onFocusWindow,
  onOpenAiCreator,
  onOpenSwitcher,
  onToggleAltTabHook,
  onToggleEditMode,
  onOpenHealth,
  onAttachToggle,
  onShowDesktop,
  onSetTilingMode,
  onToggleSplit,
  onToggleActiveFloating,
  taskbarStatus,
  onSetTaskbarMode,
}) => {
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  const items = useMemo<LauncherItem[]>(() => {
    const q = query.trim().toLowerCase()
    const list: LauncherItem[] = []

    // Quick AI create shortcut when query is non-empty
    if (q) {
      list.push({
        id: 'cmd:ai-create-query',
        category: 'AI 造物',
        title: `用 AI 创建挂件：「${query.trim()}」`,
        subtitle: '自动自省活跃 API、内存 esbuild 编译并试挂载',
        icon: <Sparkles size={15} style={{ color: 'var(--desk-accent)' }} />,
        run: () => onOpenAiCreator(query.trim()),
      })
    }

    const commands: LauncherItem[] = [
      {
        id: 'cmd:edit-mode',
        category: '桌面指令',
        title: '切换自由编辑态 (Alt + E)',
        subtitle: '拖拽缩放挂件、调整 Schema 参数与主题 Token',
        icon: <SlidersHorizontal size={15} />,
        run: () => {
          onToggleEditMode()
          onClose()
        },
      },
      {
        id: 'cmd:ai-studio',
        category: '桌面指令',
        title: '打开 AI 造物与改界面工作台 (Alt + A)',
        subtitle: '自然语言生成或局部魔改插件源码',
        icon: <Sparkles size={15} />,
        run: () => onOpenAiCreator(),
      },
      {
        id: 'cmd:health',
        category: '桌面指令',
        title: '查看沙箱进程健康监控',
        subtitle: `当前已注册 ${plugins.length} 个插件`,
        icon: <ShieldCheck size={15} />,
        run: () => onOpenHealth(),
      },
      {
        id: 'cmd:window-switcher',
        category: '桌面指令',
        title: '打开窗口切换器 (Alt + Tab)',
        subtitle: '浏览并切换当前打开的所有应用窗口',
        icon: <Layers size={15} />,
        run: () => onOpenSwitcher(),
      },
      {
        id: 'cmd:toggle-alt-tab',
        category: '桌面指令',
        title: '开启 / 关闭 Alt + Tab 接管',
        subtitle: '切换使用 superagent 窗口切换器或 Windows 原生切换',
        icon: <Shield size={15} />,
        run: () => {
          onToggleAltTabHook()
          onClose()
        },
      },
      ...(onSetTilingMode
        ? [
            {
              id: 'cmd:wm-dwindle',
              category: '桌面指令',
              title: '切换为 Hyprland Dwindle 平铺模式',
              subtitle: 'Win+方向键 / Alt+HJKL 切焦点 · Ctrl+Win+方向键 / Alt+Shift+HJKL 挪动 · Win+N 最小化 · Win+M 最大化 · Alt+R 翻转分割 · Alt+± 调比例',
              icon: <Layers size={15} style={{ color: 'var(--desk-accent)' }} />,
              run: () => {
                onSetTilingMode()
                onClose()
              },
            },
          ]
        : []),
      ...(onToggleSplit
        ? [
            {
              id: 'cmd:wm-toggle-split',
              category: '桌面指令',
              title: '翻转当前平铺分割方向 (Alt + R)',
              subtitle: '在水平左右切分与垂直上下切分间切换',
              icon: <Layers size={15} />,
              run: () => {
                onToggleSplit()
                onClose()
              },
            },
          ]
        : []),
      ...(onToggleActiveFloating
        ? [
            {
              id: 'cmd:wm-toggle-floating',
              category: '桌面指令',
              title: '切换当前窗口浮动 / 平铺 (Alt + Shift + F)',
              subtitle: '将当前聚焦窗口移出或重新纳入 Dwindle 平铺树',
              icon: <AppWindow size={15} />,
              run: () => {
                onToggleActiveFloating()
                onClose()
              },
            },
          ]
        : []),
      ...(onShowDesktop
        ? [
            {
              id: 'cmd:show-desktop',
              category: '桌面指令',
              title: '回到智体桌面 / 还原窗口 (Win + D)',
              subtitle: '最小化外部窗口回到智体桌面，再次触发按原样还原',
              icon: <Monitor size={15} style={{ color: 'var(--desk-accent)' }} />,
              run: () => {
                onShowDesktop()
                onClose()
              },
            },
          ]
        : []),
      {
        id: 'cmd:attach',
        category: '桌面指令',
        title: '挂载 / 脱离系统壁纸层 (WorkerW)',
        subtitle: '在独立桌面窗与壁纸层常驻模式间切换',
        icon: <Monitor size={15} />,
        run: () => {
          onAttachToggle()
          onClose()
        },
      },
      ...(onSetTaskbarMode
        ? [
            {
              id: 'cmd:taskbar-toggle',
              category: '桌面指令',
              title: '切换底栏模式：沉浸隐藏 (方案2) / 自动隐藏 (方案1)',
              subtitle: `当前状态：${taskbarStatus?.message ?? (taskbarStatus?.mode === 'autohide' ? '自动隐藏' : taskbarStatus?.mode === 'native' ? '原生底栏' : '沉浸隐藏')}`,
              icon: <PanelBottomClose size={15} />,
              run: () => {
                onSetTaskbarMode(taskbarStatus?.mode === 'immersive' ? 'autohide' : 'immersive')
                onClose()
              },
            },
            {
              id: 'cmd:taskbar-native',
              category: '桌面指令',
              title: '恢复 Windows 原生底栏',
              subtitle: '立即显示系统底栏并还原初始自动隐藏与工作区设置',
              icon: <PanelBottomOpen size={15} />,
              run: () => {
                onSetTaskbarMode('native')
                onClose()
              },
            },
          ]
        : []),
    ]

    for (const c of commands) {
      if (!q || c.title.toLowerCase().includes(q) || c.subtitle.toLowerCase().includes(q)) {
        list.push(c)
      }
    }

    for (const w of windows) {
      if (!q || w.title.toLowerCase().includes(q)) {
        list.push({
          id: `win:${w.hwnd}`,
          category: '已打开窗口',
          title: w.title,
          subtitle: `切换至前台 (${w.bounds.w}×${w.bounds.h})`,
          icon: <AppWindow size={15} />,
          run: () => {
            onFocusWindow(w.hwnd)
            onClose()
          },
        })
      }
    }

    for (const app of apps) {
      if (!q || app.name.toLowerCase().includes(q) || app.path.toLowerCase().includes(q)) {
        list.push({
          id: app.id,
          category: app.category === 'system' ? '系统工具' : '本地应用',
          title: app.name,
          subtitle: app.path,
          icon: <Terminal size={15} />,
          run: () => {
            onLaunchApp(app.path)
            onClose()
          },
        })
      }
    }

    return list.slice(0, 30)
  }, [query, apps, windows, plugins, taskbarStatus, onClose, onLaunchApp, onFocusWindow, onOpenAiCreator, onOpenSwitcher, onToggleAltTabHook, onToggleEditMode, onOpenHealth, onAttachToggle, onShowDesktop, onSetTilingMode, onToggleSplit, onToggleActiveFloating, onSetTaskbarMode])

  useEffect(() => {
    setActiveIndex(0)
  }, [query])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      onClose()
    } else if (e.key === 'ArrowDown') {
      e.preventDefault()
      setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActiveIndex((i) => (items.length ? (i - 1 + items.length) % items.length : 0))
    } else if (e.key === 'Enter' && items[activeIndex]) {
      e.preventDefault()
      items[activeIndex].run()
    }
  }

  return (
    <div
      className="fixed inset-0 flex items-start justify-center pt-[14vh] px-4"
      style={{ background: 'rgba(2, 6, 23, 0.35)', backdropFilter: 'blur(4px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="w-full max-w-[640px] overflow-hidden flex flex-col"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          backdropFilter: 'blur(var(--desk-blur))',
          border: '1px solid var(--desk-border-active)',
          borderRadius: 'calc(var(--desk-radius) + 4px)',
          boxShadow: 'var(--desk-shadow)',
          color: 'var(--desk-text-primary)',
        }}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-3 px-4 py-3.5 border-b" style={{ borderColor: 'var(--desk-border)' }}>
          <Search size={18} style={{ color: 'var(--desk-accent)' }} />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索本地应用、已打开窗口、桌面指令，或直接输入需求让 AI 造插件..."
            className="flex-1 bg-transparent outline-none text-sm"
            style={{ color: 'var(--desk-text-primary)' }}
          />
          <button
            onClick={onClose}
            className="p-1 rounded-md opacity-65 hover:opacity-100 cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>

        <div className="max-h-[420px] overflow-y-auto py-2">
          {items.length === 0 ? (
            <div className="py-10 text-center text-xs" style={{ color: 'var(--desk-text-secondary)' }}>
              未找到匹配项
            </div>
          ) : (
            items.map((item, idx) => {
              const selected = idx === activeIndex
              return (
                <button
                  key={item.id}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={item.run}
                  className="w-full flex items-center gap-3 px-4 py-2.5 text-left transition cursor-pointer"
                  style={{
                    background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                  }}
                >
                  <div
                    className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                    style={{
                      background: 'rgba(148,163,184,0.12)',
                      border: '1px solid var(--desk-border)',
                    }}
                  >
                    {item.icon}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-sm font-medium truncate">{item.title}</div>
                    <div className="text-[11px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                      {item.subtitle}
                    </div>
                  </div>
                  <span
                    className="text-[10px] px-2 py-0.5 rounded-full shrink-0"
                    style={{ background: 'rgba(148,163,184,0.12)', color: 'var(--desk-text-secondary)' }}
                  >
                    {item.category}
                  </span>
                  {selected && <ArrowRight size={13} style={{ color: 'var(--desk-accent)' }} />}
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
