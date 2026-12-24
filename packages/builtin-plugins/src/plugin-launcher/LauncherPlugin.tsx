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
  Send,
} from 'lucide-react'
import type {
  LayoutMode,
  OsAppInfo,
  OsFileInfo,
  OsWindowInfo,
  PluginRuntimeState,
  TaskbarMode,
  TaskbarStatus,
} from '@superagent/shared'
import {
  collectSpotlightItems,
  createDefaultSpotlightProviders,
  matchSpotlightApps,
  type SpotlightChatMessage,
  type SpotlightChatProvider,
  type SpotlightItem,
  type SpotlightSearchProvider,
} from './providers'

export interface LauncherPluginProps {
  apps: OsAppInfo[]
  windows: OsWindowInfo[]
  plugins: PluginRuntimeState[]
  layoutMode?: LayoutMode
  extraProviders?: SpotlightSearchProvider[]
  chatProvider?: SpotlightChatProvider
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

function renderSpotlightIcon(item: SpotlightItem): React.ReactNode {
  if (item.iconUrl) {
    return <img src={item.iconUrl} alt="" className="w-7 h-7 object-contain shrink-0" draggable={false} />
  }
  const style = item.iconAccent ? { color: 'var(--desk-accent)' } : undefined
  switch (item.iconKind) {
    case 'calc':
      return <Calculator size={16} style={style} />
    case 'app':
      return <Terminal size={15} style={style} />
    case 'window':
      return <AppWindow size={15} style={style} />
    case 'folder':
      return <Folder size={15} style={style} />
    case 'file':
      return <FileText size={15} style={style} />
    case 'globe':
      return <Globe size={15} style={style} />
    case 'edit':
      return <SlidersHorizontal size={15} style={style} />
    case 'sparkles':
      return <Sparkles size={15} style={style} />
    case 'health':
      return <ShieldCheck size={15} style={style} />
    case 'layers':
      return <Layers size={15} style={style} />
    case 'shield':
      return <Shield size={15} style={style} />
    case 'monitor':
      return <Monitor size={15} style={style} />
    case 'taskbar-hide':
      return <PanelBottomClose size={15} style={style} />
    case 'taskbar-show':
      return <PanelBottomOpen size={15} style={style} />
    default:
      return <Search size={15} style={style} />
  }
}

export const LauncherPlugin: React.FC<LauncherPluginProps> = ({
  apps,
  windows,
  plugins,
  layoutMode,
  extraProviders,
  chatProvider,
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
  const [chatInput, setChatInput] = useState('')
  const [chatMessages, setChatMessages] = useState<SpotlightChatMessage[]>([])
  const [chatBusy, setChatBusy] = useState(false)
  const [fileResults, setFileResults] = useState<OsFileInfo[]>([])
  const [resolvedIcons, setResolvedIcons] = useState<Record<string, string>>({})
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const chatInputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const fileReqIdRef = useRef(0)
  const requestedIconsRef = useRef<Set<string>>(new Set())

  const providers = useMemo(() => {
    const defaults = createDefaultSpotlightProviders()
    return extraProviders?.length ? [...defaults, ...extraProviders] : defaults
  }, [extraProviders])

  const focusInput = () => {
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  useEffect(() => {
    const applyFocus = () => {
      if (mode === 'search') {
        focusInput()
      } else if (chatProvider) {
        requestAnimationFrame(() => chatInputRef.current?.focus())
      } else {
        requestAnimationFrame(() => dialogRef.current?.focus())
      }
    }
    applyFocus()
    window.addEventListener('focus', applyFocus)
    return () => window.removeEventListener('focus', applyFocus)
  }, [mode, chatProvider])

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

  const matchedApps = useMemo<OsAppInfo[]>(
    () => matchSpotlightApps(apps, trimmedQuery, 8),
    [trimmedQuery, apps]
  )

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

  const items = useMemo<SpotlightItem[]>(
    () =>
      collectSpotlightItems(providers, {
        query,
        trimmedQuery,
        lowerQuery: trimmedQuery.toLowerCase(),
        apps,
        matchedApps,
        resolvedIcons,
        windows,
        fileResults,
        plugins,
        layoutMode,
        taskbarStatus,
        actions: {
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
        },
      }),
    [
      providers,
      query,
      trimmedQuery,
      apps,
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
    ]
  )

  useEffect(() => {
    setActiveIndex(0)
  }, [trimmedQuery])

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  const sendChatMessage = async (text: string) => {
    const clean = text.trim()
    if (!clean || !chatProvider || chatBusy) return
    const nextHistory: SpotlightChatMessage[] = [...chatMessages, { role: 'user', content: clean }]
    setChatMessages(nextHistory)
    setChatInput('')
    setChatBusy(true)
    try {
      const reply = await chatProvider.send(clean, nextHistory)
      setChatMessages((prev) => [...prev, { role: 'assistant', content: reply }])
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        { role: 'assistant', content: `对话请求失败：${err instanceof Error ? err.message : String(err)}` },
      ])
    } finally {
      setChatBusy(false)
    }
  }

  const enterAgentChat = () => {
    const prompt = trimmedQuery
    setChatPrompt(prompt)
    setMode('chat')
    onAgentChat?.(prompt)
    if (chatProvider && prompt) {
      void sendChatMessage(prompt)
    }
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
        ref={dialogRef}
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
                <span className="text-sm font-medium">
                  {chatProvider?.label ? `与智体对话 · ${chatProvider.label}` : '与智体对话'}
                </span>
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
            {chatProvider ? (
              <div className="flex flex-col max-h-[420px]">
                <div className="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-2.5 min-h-[180px]">
                  {chatMessages.length === 0 ? (
                    <div className="text-xs text-center py-8" style={{ color: 'var(--desk-text-secondary)' }}>
                      输入问题开始与智体对话
                    </div>
                  ) : (
                    chatMessages.map((msg, i) => (
                      <div
                        key={i}
                        className={`max-w-[85%] px-3 py-2 rounded-xl text-xs whitespace-pre-wrap break-words ${
                          msg.role === 'user' ? 'self-end' : 'self-start'
                        }`}
                        style={{
                          background: msg.role === 'user' ? 'var(--desk-accent-soft)' : 'rgba(148,163,184,0.12)',
                          border: `1px solid ${msg.role === 'user' ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
                        }}
                      >
                        {msg.content}
                      </div>
                    ))
                  )}
                  {chatBusy && (
                    <div className="self-start text-[11px] px-2 opacity-70">思考中...</div>
                  )}
                </div>
                <div
                  className="flex items-center gap-2 px-4 py-2.5 border-t"
                  style={{ borderColor: 'var(--desk-border)' }}
                >
                  <input
                    ref={chatInputRef}
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        void sendChatMessage(chatInput)
                      }
                    }}
                    placeholder="继续追问..."
                    className="flex-1 bg-transparent outline-none text-sm"
                  />
                  <button
                    onClick={() => void sendChatMessage(chatInput)}
                    disabled={chatBusy || !chatInput.trim()}
                    className="p-1.5 rounded-lg cursor-pointer disabled:opacity-40"
                    style={{ background: 'var(--desk-accent)', color: '#08101e' }}
                    title="发送"
                  >
                    <Send size={13} />
                  </button>
                </div>
              </div>
            ) : (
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
            )}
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
                    const hasImageIcon = Boolean(item.iconUrl)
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
                            hasImageIcon
                              ? undefined
                              : {
                                  background: item.isCalc ? 'var(--desk-accent-soft)' : 'rgba(148,163,184,0.12)',
                                  border: `1px solid ${item.isCalc ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
                                }
                          }
                        >
                          {renderSpotlightIcon(item)}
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
