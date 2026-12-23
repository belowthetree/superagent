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
  ArrowLeft,
  Monitor,
  Layers,
  Shield,
  PanelBottomClose,
  PanelBottomOpen,
  Calculator,
  FileText,
  Folder,
  Globe,
  MessageSquare,
} from 'lucide-react'
import {
  evaluateSpotlightMath,
  type LayoutMode,
  type OsAppInfo,
  type OsFileInfo,
  type OsWindowInfo,
  type PluginRuntimeState,
  type TaskbarMode,
  type TaskbarStatus,
} from '@superagent/shared'

export interface LauncherPluginProps {
  apps: OsAppInfo[]
  windows: OsWindowInfo[]
  plugins: PluginRuntimeState[]
  layoutMode?: LayoutMode
  onClose: () => void
  onLaunchApp: (target: string) => void
  onFocusWindow: (hwnd: string) => void
  onSearchFiles?: (query: string) => Promise<OsFileInfo[]>
  onOpenPath?: (filePath: string) => void
  onOpenExternal?: (url: string) => void
  onCopyText?: (text: string) => void
  onResolveAppIcons?: (targets: string[]) => Promise<Record<string, string>>
  onAgentChat?: (prompt: string) => void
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
  badge?: string
  isCalc?: boolean
  hasImageIcon?: boolean
  icon: React.ReactNode
  run: () => void
}

const FILE_EXT_IGNORE_DOMAIN = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'yml',
  'yaml',
  'md',
  'txt',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'exe',
  'bat',
  'ps1',
  'py',
  'rs',
  'go',
  'c',
  'cpp',
  'h',
  'css',
  'html',
  'zip',
  '7z',
  'rar',
])

function resolveDirectUrl(raw: string): string | null {
  const q = raw.trim()
  if (!q || /\s/.test(q)) return null
  if (/^https?:\/\/\S+$/i.test(q)) return q
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(q)) {
    const host = q.split('/')[0]
    const lastSeg = host.split('.').pop()?.toLowerCase() ?? ''
    if (FILE_EXT_IGNORE_DOMAIN.has(lastSeg)) return null
    return `https://${q}`
  }
  return null
}

function rankText(text: string, q: string): number {
  const lower = text.toLowerCase()
  if (lower === q) return 0
  if (lower.startsWith(q)) return 1
  if (lower.includes(q)) return 2
  return -1
}

export const LauncherPlugin: React.FC<LauncherPluginProps> = ({
  apps,
  windows,
  plugins,
  layoutMode,
  onClose,
  onLaunchApp,
  onFocusWindow,
  onSearchFiles,
  onOpenPath,
  onOpenExternal,
  onCopyText,
  onResolveAppIcons,
  onAgentChat,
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
  const [mode, setMode] = useState<'search' | 'chat'>('search')
  const [chatPrompt, setChatPrompt] = useState('')
  const [fileResults, setFileResults] = useState<OsFileInfo[]>([])
  const [resolvedIcons, setResolvedIcons] = useState<Record<string, string>>({})
  const inputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const fileReqIdRef = useRef(0)
  const requestedIconsRef = useRef<Set<string>>(new Set())

  const focusInput = () => {
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  useEffect(() => {
    focusInput()
    const onWinFocus = () => {
      if (mode === 'search') focusInput()
    }
    window.addEventListener('focus', onWinFocus)
    return () => window.removeEventListener('focus', onWinFocus)
  }, [mode])

  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed || !onSearchFiles) {
      fileReqIdRef.current++
      setFileResults([])
      return
    }
    const reqId = ++fileReqIdRef.current
    const timer = window.setTimeout(() => {
      void onSearchFiles(trimmed)
        .then((res) => {
          if (fileReqIdRef.current === reqId) {
            setFileResults(Array.isArray(res) ? res : [])
          }
        })
        .catch(() => {
          if (fileReqIdRef.current === reqId) setFileResults([])
        })
    }, 120)
    return () => window.clearTimeout(timer)
  }, [query, onSearchFiles])

  const trimmedQuery = query.trim()

  const matchedApps = useMemo<OsAppInfo[]>(() => {
    const q = trimmedQuery.toLowerCase()
    if (!q) return []
    const scored: Array<{ app: OsAppInfo; score: number }> = []
    for (const app of apps) {
      const nameRank = rankText(app.name, q)
      const pathRank = app.path.toLowerCase().includes(q) ? 3 : -1
      const score = nameRank >= 0 ? nameRank : pathRank
      if (score >= 0) scored.push({ app, score })
    }
    scored.sort((a, b) => a.score - b.score || a.app.name.length - b.app.name.length)
    return scored.slice(0, 8).map((s) => s.app)
  }, [trimmedQuery, apps])

  useEffect(() => {
    if (!onResolveAppIcons || matchedApps.length === 0) return
    const missing: string[] = []
    for (const app of matchedApps) {
      if (app.icon || resolvedIcons[app.path] || requestedIconsRef.current.has(app.path)) continue
      requestedIconsRef.current.add(app.path)
      missing.push(app.path)
    }
    if (missing.length === 0) return
    let cancelled = false
    void onResolveAppIcons(missing)
      .then((map) => {
        if (cancelled || !map || Object.keys(map).length === 0) return
        setResolvedIcons((prev) => ({ ...prev, ...map }))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [matchedApps, onResolveAppIcons, resolvedIcons])

  const items = useMemo<LauncherItem[]>(() => {
    const q = trimmedQuery.toLowerCase()
    if (!q) return []

    const list: LauncherItem[] = []

    // 1. Instant Calculator
    const math = evaluateSpotlightMath(trimmedQuery)
    if (math) {
      list.push({
        id: 'calc:result',
        category: '计算',
        title: `= ${math.result}`,
        subtitle: `${math.expression} · 按 Enter 复制结果`,
        isCalc: true,
        icon: <Calculator size={16} style={{ color: 'var(--desk-accent)' }} />,
        run: () => {
          if (onCopyText) {
            onCopyText(math.result)
          } else {
            void navigator.clipboard?.writeText(math.result).catch(() => undefined)
          }
          onClose()
        },
      })
    }

    // 2. Local Applications & System Tools (prefix ranked first)
    for (const app of matchedApps) {
      const iconUrl = app.icon || resolvedIcons[app.path]
      list.push({
        id: app.id,
        category: app.category === 'system' ? '系统' : '应用',
        title: app.name,
        subtitle: app.path,
        hasImageIcon: Boolean(iconUrl),
        icon: iconUrl ? (
          <img src={iconUrl} alt="" className="w-7 h-7 object-contain shrink-0" draggable={false} />
        ) : (
          <Terminal size={15} />
        ),
        run: () => {
          onLaunchApp(app.path)
          onClose()
        },
      })
    }

    // 3. Open & Minimized Windows
    const matchedWins: Array<{ win: OsWindowInfo; score: number }> = []
    for (const w of windows) {
      const titleRank = rankText(w.title, q)
      const procRank = w.processName ? rankText(w.processName, q) : -1
      const score = titleRank >= 0 ? titleRank : procRank >= 0 ? procRank + 1 : -1
      if (score >= 0) matchedWins.push({ win: w, score })
    }
    matchedWins.sort((a, b) => a.score - b.score)
    for (const { win: w } of matchedWins.slice(0, 6)) {
      list.push({
        id: `win:${w.hwnd}`,
        category: '窗口',
        title: w.title,
        subtitle: `${w.processName ? `${w.processName} · ` : ''}${w.bounds.w}×${w.bounds.h}`,
        badge: w.isMinimized ? '已最小化' : undefined,
        hasImageIcon: Boolean(w.iconDataUrl),
        icon: w.iconDataUrl ? (
          <img src={w.iconDataUrl} alt="" className="w-7 h-7 object-contain shrink-0" draggable={false} />
        ) : (
          <AppWindow size={15} />
        ),
        run: () => {
          onFocusWindow(w.hwnd)
          onClose()
        },
      })
    }

    // 4. Local Files & Folders
    for (const f of fileResults.slice(0, 8)) {
      list.push({
        id: `file:${f.path}`,
        category: f.isDir ? '文件夹' : '文件',
        title: f.name,
        subtitle: f.dir,
        icon: f.isDir ? <Folder size={15} /> : <FileText size={15} />,
        run: () => {
          if (onOpenPath) onOpenPath(f.path)
          else onLaunchApp(f.path)
          onClose()
        },
      })
    }

    // 5. Direct URL / Domain
    const directUrl = resolveDirectUrl(trimmedQuery)
    if (directUrl && onOpenExternal) {
      list.push({
        id: `url:${directUrl}`,
        category: '网页',
        title: `打开网址 ${directUrl}`,
        subtitle: '在默认浏览器中打开',
        icon: <Globe size={15} style={{ color: 'var(--desk-accent)' }} />,
        run: () => {
          onOpenExternal(directUrl)
          onClose()
        },
      })
    }

    // 6. Desktop Quick Commands (omit window switcher in tiling mode)
    const commands: LauncherItem[] = [
      {
        id: 'cmd:edit-mode',
        category: '指令',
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
        category: '指令',
        title: '打开 AI 造物与改界面工作台 (Alt + A)',
        subtitle: '自然语言生成或局部魔改插件源码',
        icon: <Sparkles size={15} />,
        run: () => onOpenAiCreator(),
      },
      {
        id: 'cmd:health',
        category: '指令',
        title: '查看沙箱进程健康监控',
        subtitle: `当前已注册 ${plugins.length} 个插件`,
        icon: <ShieldCheck size={15} />,
        run: () => onOpenHealth(),
      },
      ...(layoutMode !== 'tiling'
        ? [
            {
              id: 'cmd:window-switcher',
              category: '指令',
              title: '打开窗口切换器 (Alt + Tab)',
              subtitle: '浏览并切换当前打开的所有应用窗口',
              icon: <Layers size={15} />,
              run: () => onOpenSwitcher(),
            },
          ]
        : []),
      {
        id: 'cmd:toggle-alt-tab',
        category: '指令',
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
              category: '指令',
              title: '切换为 Hyprland Dwindle 平铺模式',
              subtitle: 'Win+方向键 / Alt+HJKL 切焦点 · Ctrl+Win+方向键 / Alt+Shift+HJKL 挪动 · Win+N 最小化/还原 · Win+M 浮窗最大化 · Alt+R 翻转分割 · Alt+± 调比例',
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
              category: '指令',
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
              category: '指令',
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
              category: '指令',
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
        category: '指令',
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
              category: '指令',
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
              category: '指令',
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
      if (c.title.toLowerCase().includes(q) || c.subtitle.toLowerCase().includes(q)) {
        list.push(c)
      }
    }

    // 7. Web Search Fallback
    if (onOpenExternal) {
      const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(trimmedQuery)}`
      list.push({
        id: 'web:search',
        category: '网页搜索',
        title: `在浏览器中搜索「${trimmedQuery}」`,
        subtitle: '使用默认浏览器打开搜索结果',
        icon: <Globe size={15} />,
        run: () => {
          onOpenExternal(searchUrl)
          onClose()
        },
      })
    }

    return list.slice(0, 28)
  }, [
    trimmedQuery,
    matchedApps,
    resolvedIcons,
    windows,
    fileResults,
    plugins,
    layoutMode,
    taskbarStatus,
    onClose,
    onLaunchApp,
    onFocusWindow,
    onOpenPath,
    onOpenExternal,
    onCopyText,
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
    onSetTaskbarMode,
  ])

  useEffect(() => {
    setActiveIndex(0)
  }, [trimmedQuery])

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const enterAgentChat = () => {
    const prompt = trimmedQuery
    setChatPrompt(prompt)
    setMode('chat')
    onAgentChat?.(prompt)
  }

  const returnToSearch = () => {
    setMode('search')
    focusInput()
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      if (mode === 'chat') {
        returnToSearch()
      } else {
        onClose()
      }
      return
    }
    if (mode === 'search' && e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      enterAgentChat()
      return
    }
    if (mode !== 'search') return
    if (e.key === 'ArrowDown') {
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
      className="fixed inset-0 flex items-start justify-center pt-[22vh] px-4"
      style={{ background: 'transparent' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="w-full max-w-[680px] overflow-hidden flex flex-col rounded-2xl"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          backdropFilter: 'blur(28px) saturate(160%)',
          WebkitBackdropFilter: 'blur(28px) saturate(160%)',
          border: '1px solid var(--desk-border-active)',
          boxShadow: '0 28px 72px rgba(0, 0, 0, 0.52), 0 0 0 1px rgba(255, 255, 255, 0.08)',
          color: 'var(--desk-text-primary)',
        }}
        onKeyDown={handleKeyDown}
        tabIndex={-1}
      >
        {mode === 'chat' ? (
          <>
            <div
              className="flex items-center justify-between gap-3 px-4 py-3.5 border-b"
              style={{ borderColor: 'var(--desk-border)' }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <MessageSquare size={18} style={{ color: 'var(--desk-accent)' }} />
                <span className="text-sm font-medium">与智体对话</span>
              </div>
              <button
                onClick={returnToSearch}
                className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] opacity-80 hover:opacity-100 cursor-pointer"
                style={{
                  background: 'rgba(148, 163, 184, 0.12)',
                  border: '1px solid var(--desk-border)',
                }}
              >
                <ArrowLeft size={12} />
                <span>返回搜索 (Esc)</span>
              </button>
            </div>
            <div className="px-6 py-10 flex flex-col items-center justify-center gap-3 text-center">
              {chatPrompt && (
                <div
                  className="max-w-full px-3.5 py-2 rounded-xl text-xs break-words"
                  style={{
                    background: 'var(--desk-accent-soft)',
                    border: '1px solid var(--desk-border-active)',
                    color: 'var(--desk-text-primary)',
                  }}
                >
                  {chatPrompt}
                </div>
              )}
              <div className="text-xs" style={{ color: 'var(--desk-text-secondary)' }}>
                智体对话功能暂未接入（预留入口）
              </div>
            </div>
          </>
        ) : (
          <>
            <div
              className="flex items-center gap-3 px-5 py-3.5"
              style={{
                borderBottom: trimmedQuery ? '1px solid var(--desk-border)' : 'none',
              }}
            >
              <Search size={21} style={{ color: 'var(--desk-accent)' }} className="shrink-0" />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索应用、窗口、文件、计算或指令..."
                className="flex-1 bg-transparent outline-none text-[17px]"
                style={{ color: 'var(--desk-text-primary)' }}
              />
              <button
                onClick={enterAgentChat}
                className="flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] whitespace-nowrap shrink-0 cursor-pointer hover:brightness-110 transition"
                style={{
                  background: 'var(--desk-accent-soft)',
                  border: '1px solid var(--desk-border-active)',
                  color: 'var(--desk-accent)',
                }}
                title="与智体对话 (Ctrl + Enter)"
              >
                <MessageSquare size={11} />
                <span>Ctrl+↵ 对话</span>
              </button>
              <button
                onClick={onClose}
                className="p-1 rounded-md opacity-60 hover:opacity-100 cursor-pointer shrink-0"
                title="关闭 (Esc)"
              >
                <X size={16} />
              </button>
            </div>

            {trimmedQuery && (
              <div className="max-h-[420px] overflow-y-auto py-1.5">
                {items.length === 0 ? (
                  <div className="py-8 text-center text-xs" style={{ color: 'var(--desk-text-secondary)' }}>
                    未找到匹配项
                  </div>
                ) : (
                  items.map((item, idx) => {
                    const selected = idx === activeIndex
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          itemRefs.current[idx] = el
                        }}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={item.run}
                        className="w-full flex items-center gap-3 px-4 py-2 text-left transition cursor-pointer"
                        style={{
                          background: selected ? 'var(--desk-accent-soft)' : 'transparent',
                        }}
                      >
                        <div
                          className="w-8 h-8 rounded-lg flex items-center justify-center shrink-0"
                          style={
                            item.hasImageIcon
                              ? undefined
                              : {
                                  background: item.isCalc ? 'var(--desk-accent-soft)' : 'rgba(148,163,184,0.12)',
                                  border: `1px solid ${item.isCalc ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
                                }
                          }
                        >
                          {item.icon}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`${item.isCalc ? 'text-base font-semibold tabular-nums' : 'text-sm font-medium'} truncate`}>
                              {item.title}
                            </span>
                            {item.badge && (
                              <span
                                className="text-[10px] px-1.5 py-0.5 rounded shrink-0"
                                style={{ background: 'rgba(148,163,184,0.18)', color: 'var(--desk-text-secondary)' }}
                              >
                                {item.badge}
                              </span>
                            )}
                          </div>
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
            )}

            <div
              className="flex items-center justify-between px-4 py-1.5 text-[10px] border-t"
              style={{ borderColor: 'var(--desk-border)', color: 'var(--desk-text-secondary)' }}
            >
              <span>↵ 打开 · ↑↓ 选择 · Ctrl+↵ 与智体对话 · Esc 关闭</span>
              {layoutMode === 'tiling' && <span>平铺模式</span>}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
