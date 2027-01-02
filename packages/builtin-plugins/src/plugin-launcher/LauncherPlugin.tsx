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
  LayoutGrid,
  MessageSquare,
  Network,
  Send,
  Settings,
  SunMoon,
} from 'lucide-react'
import type {
  DisplayMetrics,
  LauncherOverlayContext,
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
import { motionClass } from '../motion'
import { useI18n } from '../i18n'
import { VoiceWaveButton } from '../plugin-voice/VoiceWaveButton'
import {
  resolveLauncherContextUpdate,
  resolveLauncherEscapeAction,
  resolveVoiceButtonClickAction,
  shouldAutoListenOnLauncherOpen,
  shouldCancelAutoListenOnKeyDown,
  useVoiceCapture,
  type VoiceRpcLike,
} from '../plugin-voice/useVoiceCapture'

export interface LauncherPluginProps {
  apps: OsAppInfo[]
  windows: OsWindowInfo[]
  plugins: PluginRuntimeState[]
  layoutMode?: LayoutMode
  displays?: DisplayMetrics[]
  extraProviders?: SpotlightSearchProvider[]
  chatProvider?: SpotlightChatProvider
  /** 播放退出动画；调用方会保持启动器渲染直至动画结束。 */
  exiting?: boolean
  initialContext?: LauncherOverlayContext | null
  voiceRpc?: VoiceRpcLike
  displayId?: string
  onOpenVoiceSettings?: () => void
  onOpenMicPrivacy?: () => void
  onClose: () => void
  onLaunchApp: (target: string) => void
  onFocusWindow: (hwnd: string) => void
  onSearchFiles?: (query: string) => Promise<OsFileInfo[]>
  onOpenPath?: (filePath: string) => void
  onOpenExternal?: (url: string) => void
  onCopyText?: (text: string) => void
  onResolveAppIcons?: (targets: string[]) => Promise<Record<string, string>>
  onAgentChat?: (prompt: string) => void
  onOpenAgent: (initialPrompt?: string, autoSend?: boolean) => void
  onToggleExplorer?: () => void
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
  onOpenRouterViewer?: () => void
  onOpenSettings?: () => void
  onToggleTheme?: () => void
  onSwitchToAgentDeck?: () => void
}

function renderSpotlightIcon(item: SpotlightItem, onAccent = false): React.ReactNode {
  if (item.iconUrl) {
    return <img src={item.iconUrl} alt="" className="w-7 h-7 object-contain shrink-0" draggable={false} />
  }
  const style = item.iconAccent
    ? { color: onAccent ? 'var(--desk-text-on-accent)' : 'var(--desk-accent)' }
    : undefined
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
    case 'network':
      return <Network size={15} style={style} />
    case 'settings':
      return <Settings size={15} style={style} />
    case 'palette':
      return <SunMoon size={15} style={style} />
    case 'layout':
      return <LayoutGrid size={15} style={style} />
    default:
      return <Search size={15} style={style} />
  }
}

export const LauncherPlugin: React.FC<LauncherPluginProps> = ({
  apps,
  windows,
  plugins,
  layoutMode,
  displays,
  extraProviders,
  chatProvider,
  exiting = false,
  initialContext,
  voiceRpc,
  displayId,
  onOpenVoiceSettings,
  onOpenMicPrivacy,
  onClose,
  onLaunchApp,
  onFocusWindow,
  onSearchFiles,
  onOpenPath,
  onOpenExternal,
  onCopyText,
  onResolveAppIcons,
  onAgentChat,
  onOpenAgent,
  onToggleExplorer,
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
  onOpenRouterViewer,
  onOpenSettings,
  onToggleTheme,
  onSwitchToAgentDeck,
}) => {
  const { l, locale } = useI18n()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [mode, setMode] = useState<'search' | 'chat'>('search')
  const [chatPrompt, setChatPrompt] = useState('')
  const [chatInput, setChatInput] = useState('')
  const [chatMessages, setChatMessages] = useState<SpotlightChatMessage[]>([])
  const [chatBusy, setChatBusy] = useState(false)
  const [fileResults, setFileResults] = useState<OsFileInfo[]>([])
  const [resolvedIcons, setResolvedIcons] = useState<Record<string, string>>({})
  // 「打开搜索框时自动开始录音」开关：乐观值 + 保存中标记（真实值以 voice.state.config 为准）
  const [autoListenDraft, setAutoListenDraft] = useState<boolean | null>(null)
  const [savingAutoListen, setSavingAutoListen] = useState(false)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const chatInputRef = useRef<HTMLInputElement>(null)
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const fileReqIdRef = useRef(0)
  const requestedIconsRef = useRef<Set<string>>(new Set())
  const lastContextNonceRef = useRef<number | null>(null)
  const prevExitingRef = useRef<boolean>(exiting)
  const skipAutoListenRef = useRef<boolean>(Boolean(initialContext?.skipAutoListen))
  const autoListenFiredRef = useRef<boolean>(Boolean(initialContext?.skipAutoListen || initialContext?.initialQuery?.trim()))

  const voice = useVoiceCapture({
    rpc: voiceRpc,
    source: 'launcher-manual',
    ownerWindowRole: 'overlay',
    ownerDisplayId: displayId,
    autoDeliver: false,
    onTranscript: (text) => {
      setMode('search')
      setQuery(text)
      focusInput()
    },
  })
  const voiceRef = useRef(voice)
  voiceRef.current = voice

  // 宿主广播的新配置到达后丢弃乐观值，避免与真实值不一致
  const persistedAutoListen = voice.state.config.autoListenOnLauncherOpen
  useEffect(() => {
    setAutoListenDraft(null)
  }, [persistedAutoListen])
  const autoListenOn = autoListenDraft ?? persistedAutoListen

  const handleToggleAutoListen = () => {
    if (!voiceRpc || savingAutoListen) return
    const next = !autoListenOn
    // 开关只对「下次打开」生效：本次已打开的搜索框不会因为打开开关而立刻开始录音
    autoListenFiredRef.current = true
    setAutoListenDraft(next)
    setSavingAutoListen(true)
    void voiceRpc
      .invoke('voice.updateConfig', { autoListenOnLauncherOpen: next })
      .catch(() => setAutoListenDraft(null))
      .finally(() => setSavingAutoListen(false))
  }

  const providers = useMemo(() => {
    const defaults = createDefaultSpotlightProviders(locale)
    return extraProviders?.length ? [...defaults, ...extraProviders] : defaults
  }, [extraProviders, locale])

  const focusInput = () => {
    inputRef.current?.focus()
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  useEffect(() => {
    const reopenedFromExiting = prevExitingRef.current && !exiting
    prevExitingRef.current = exiting
    if (exiting) return
    const res = resolveLauncherContextUpdate(lastContextNonceRef.current, initialContext, {
      reopenedFromExiting,
    })
    if (!res.handled) {
      if (initialContext?.skipAutoListen) {
        skipAutoListenRef.current = true
      }
      return
    }
    lastContextNonceRef.current = res.nextNonce
    skipAutoListenRef.current = res.skipAutoListen
    autoListenFiredRef.current = res.skipAutoListen || Boolean(res.query?.trim())
    if (res.resetModeToSearch) {
      setMode('search')
      setActiveIndex(0)
    }
    if (res.query !== undefined) {
      setQuery(res.query)
    }
    if (res.skipAutoListen || res.query?.trim()) {
      voiceRef.current.cancel({ silent: true })
    }
    focusInput()
  }, [initialContext, exiting])

  useEffect(() => {
    if (exiting) {
      voiceRef.current.cancel({ silent: true })
    }
  }, [exiting])

  useEffect(() => {
    if (!voiceRpc || autoListenFiredRef.current) return
    if (
      shouldAutoListenOnLauncherOpen({
        enabled: voice.enabled,
        autoListenOnLauncherOpen: voice.state.config.autoListenOnLauncherOpen,
        credentialsReady: voice.credentialsReady,
        mode,
        exiting,
        skipAutoListen: skipAutoListenRef.current,
        query,
      })
    ) {
      autoListenFiredRef.current = true
      void voice.start('launcher-auto')
    }
  }, [
    voiceRpc,
    voice.enabled,
    voice.state.config.autoListenOnLauncherOpen,
    voice.credentialsReady,
    mode,
    exiting,
    query,
    voice.start,
  ])

  useEffect(() => {
    if (exiting) return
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
  }, [mode, chatProvider, exiting])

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
    const candidates: string[] = []
    for (const app of matchedApps) {
      if (app.icon || resolvedIcons[app.path] || requestedIconsRef.current.has(app.path)) continue
      candidates.push(app.path)
    }
    if (candidates.length === 0) return
    let cancelled = false
    const timer = window.setTimeout(() => {
      const missing = candidates.filter((p) => !requestedIconsRef.current.has(p))
      if (missing.length === 0) return
      for (const p of missing) {
        requestedIconsRef.current.add(p)
      }
      void onResolveAppIcons(missing)
        .then((map) => {
          if (cancelled || !map || Object.keys(map).length === 0) return
          setResolvedIcons((prev) => ({ ...prev, ...map }))
        })
        .catch(() => undefined)
    }, 100)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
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
        displays,
        actions: {
          onClose,
          onLaunchApp,
          onFocusWindow,
          onOpenPath,
          onOpenExternal,
          onCopyText,
          onOpenAgent,
          onToggleExplorer,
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
          onOpenRouterViewer,
          onOpenSettings,
          onToggleTheme,
          onSwitchToAgentDeck,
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
      displays,
      onClose,
      onLaunchApp,
      onFocusWindow,
      onOpenPath,
      onOpenExternal,
      onCopyText,
      onOpenAgent,
      onToggleExplorer,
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
      onOpenRouterViewer,
      onOpenSettings,
      onToggleTheme,
      onSwitchToAgentDeck,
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
        {
          role: 'assistant',
          content: l('对话请求失败：{error}', 'Chat request failed: {error}', {
            error: err instanceof Error ? err.message : String(err),
          }),
        },
      ])
    } finally {
      setChatBusy(false)
    }
  }

  const enterAgentChat = () => {
    const prompt = trimmedQuery
    onAgentChat?.(prompt)
    if (!chatProvider) {
      onOpenAgent(prompt || undefined, Boolean(prompt))
      return
    }
    setChatPrompt(prompt)
    setMode('chat')
    if (prompt) {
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
      const action = resolveLauncherEscapeAction({
        isVoiceActive: voice.isActive,
        triggerSource: voice.triggerSource,
        mode,
      })
      if (action === 'return-to-search') {
        returnToSearch()
      } else if (action === 'cancel-only') {
        voice.cancel({ silent: true })
      } else if (action === 'cancel-and-close') {
        voice.cancel({ silent: true })
        onClose()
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

  // 语音按钮取代搜索框左侧的放大镜图标；语音不可用时回落到放大镜，避免前导空位
  const voiceButton =
    voiceRpc && voice.enabled ? (
      <VoiceWaveButton
        variant="launcher"
        phase={voice.visualPhase}
        levelRef={voice.levelRef}
        elapsedSeconds={voice.elapsedSeconds}
        errorMessage={voice.errorMessage}
        onClick={() => {
          const action = resolveVoiceButtonClickAction(voice.visualPhase, voice.errorCode)
          if (action === 'voice-settings') {
            onOpenVoiceSettings?.()
            return
          }
          if (action === 'mic-privacy') {
            if (onOpenMicPrivacy) {
              onOpenMicPrivacy()
            } else {
              onOpenVoiceSettings?.()
            }
            return
          }
          autoListenFiredRef.current = true
          voice.toggle('launcher-manual')
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          if (voice.isActive) {
            voice.cancel({ silent: true })
          } else if (onOpenVoiceSettings) {
            onOpenVoiceSettings()
          }
        }}
      />
    ) : null

  return (
    <div
      className={`fixed inset-0 flex items-start justify-center pt-[calc(var(--desk-overlay-vh,100vh)_*_0.22)] px-4 ${motionClass(exiting, 'fade')}`}
      style={{ background: 'transparent', pointerEvents: exiting ? 'none' : undefined }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        data-desk-panel
        className={`w-full max-w-[680px] overflow-hidden flex flex-col desk-material-strong ${motionClass(exiting, 'pop')}`}
        onKeyDown={handleKeyDown}
        tabIndex={-1}
      >
        {mode === 'chat' ? (
          <>
            <div
              className="flex items-center justify-between gap-3 px-4 py-3"
              style={{ borderBottom: '1px solid var(--desk-separator)' }}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <MessageSquare size={18} style={{ color: 'var(--desk-accent)' }} />
                <span className="desk-title truncate">
                  {chatProvider?.label
                    ? l('与智体对话 · {label}', 'Ask Agent · {label}', { label: chatProvider.label })
                    : l('与智体对话', 'Ask Agent')}
                </span>
              </div>
              <button onClick={returnToSearch} className="desk-btn desk-btn-sm desk-pressable shrink-0">
                <ArrowLeft size={12} />
                <span>{l('返回搜索', 'Back to Search')}</span>
                <kbd className="desk-kbd">Esc</kbd>
              </button>
            </div>
            {chatProvider ? (
              <div className="flex flex-col max-h-[420px]">
                <div className="flex-1 overflow-y-auto px-4 py-3 flex flex-col gap-2.5 min-h-[180px]">
                  {chatMessages.length === 0 ? (
                    <div className="text-xs text-center py-8" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l('输入问题开始与智体对话', 'Type a question to start chatting with the agent')}
                    </div>
                  ) : (
                    chatMessages.map((msg, i) => (
                      <div
                        key={i}
                        className={`max-w-[85%] px-3 py-2 rounded-[var(--desk-radius)] text-xs whitespace-pre-wrap break-words ${
                          msg.role === 'user' ? 'self-end' : 'self-start'
                        }`}
                        style={
                          msg.role === 'user'
                            ? { background: 'var(--desk-accent)', color: 'var(--desk-text-on-accent)' }
                            : { background: 'var(--desk-bg-control)' }
                        }
                      >
                        {msg.content}
                      </div>
                    ))
                  )}
                  {chatBusy && (
                    <div className="self-start text-[11px] px-2" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l('思考中...', 'Thinking...')}
                    </div>
                  )}
                </div>
                <div
                  className="flex items-center gap-2 px-4 py-2.5"
                  style={{ borderTop: '1px solid var(--desk-separator)' }}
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
                    placeholder={l('继续追问...', 'Ask a follow-up...')}
                    className="desk-field flex-1"
                  />
                  <button
                    onClick={() => void sendChatMessage(chatInput)}
                    disabled={chatBusy || !chatInput.trim()}
                    className="desk-btn desk-btn-primary desk-btn-icon desk-pressable shrink-0"
                    title={l('发送', 'Send')}
                    aria-label={l('发送', 'Send')}
                  >
                    <Send size={13} />
                  </button>
                </div>
              </div>
            ) : (
              <div className="px-6 py-10 flex flex-col items-center justify-center gap-3 text-center">
                {chatPrompt && (
                  <div
                    className="max-w-full px-3.5 py-2 rounded-[var(--desk-radius)] text-xs break-words"
                    style={{
                      background: 'var(--desk-accent)',
                      color: 'var(--desk-text-on-accent)',
                    }}
                  >
                    {chatPrompt}
                  </div>
                )}
                <div className="text-xs" style={{ color: 'var(--desk-text-secondary)' }}>
                  {l('智体对话功能暂未接入（预留入口）', 'Agent chat is not connected yet (reserved entry)')}
                </div>
              </div>
            )}
          </>
        ) : (
          <>
            <div
              className="flex items-center gap-3 px-4 py-3"
              style={{
                borderBottom: trimmedQuery ? '1px solid var(--desk-separator)' : 'none',
              }}
            >
              {voiceButton ?? (
                <Search size={20} style={{ color: 'var(--desk-text-secondary)' }} className="shrink-0" />
              )}
              <input
                ref={inputRef}
                autoFocus
                value={query}
                onKeyDown={(e) => {
                  if (shouldCancelAutoListenOnKeyDown(e)) {
                    autoListenFiredRef.current = true
                    if (voice.isActive) {
                      voice.cancel({ silent: true })
                    }
                  }
                }}
                onCompositionStart={() => {
                  autoListenFiredRef.current = true
                  if (voice.isActive) {
                    voice.cancel({ silent: true })
                  }
                }}
                onPaste={() => {
                  autoListenFiredRef.current = true
                  if (voice.isActive) {
                    voice.cancel({ silent: true })
                  }
                }}
                onChange={(e) => {
                  const nextVal = e.target.value
                  setQuery(nextVal)
                  if (nextVal.length > 0) {
                    autoListenFiredRef.current = true
                    if (voice.isActive) {
                      voice.cancel({ silent: true })
                    }
                  }
                }}
                placeholder={l(
                  '搜索应用、窗口、文件、计算或指令...',
                  'Search apps, windows, files, math, or commands...'
                )}
                className="flex-1 bg-transparent outline-none text-[17px] placeholder:text-[var(--desk-text-secondary)]"
                style={{ color: 'var(--desk-text-primary)' }}
              />
              <button
                onClick={enterAgentChat}
                className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable shrink-0"
                title={l('与智体对话 (Ctrl + Enter)', 'Ask Agent (Ctrl + Enter)')}
              >
                <MessageSquare size={12} />
                <kbd className="desk-kbd">Ctrl+↵</kbd>
                <span>{l('对话', 'Chat')}</span>
              </button>
              <button
                onClick={onClose}
                className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable shrink-0"
                title={l('关闭 (Esc)', 'Close (Esc)')}
                aria-label={l('关闭', 'Close')}
              >
                <X size={14} />
              </button>
            </div>

            {trimmedQuery && (
              <div className="max-h-[420px] overflow-y-auto p-1.5">
                {items.length === 0 ? (
                  <div className="py-8 text-center text-xs" style={{ color: 'var(--desk-text-secondary)' }}>
                    {l('未找到匹配项', 'No matching results')}
                  </div>
                ) : (
                  items.map((item, idx) => {
                    const selected = idx === activeIndex
                    const hasImageIcon = Boolean(item.iconUrl)
                    const onAccent = 'var(--desk-text-on-accent)'
                    const dimOnAccent = 'color-mix(in srgb, var(--desk-text-on-accent) 75%, transparent)'
                    const tintOnAccent = 'color-mix(in srgb, var(--desk-text-on-accent) 22%, transparent)'
                    return (
                      <button
                        key={item.id}
                        ref={(el) => {
                          itemRefs.current[idx] = el
                        }}
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={item.run}
                        className="desk-item w-full flex items-center gap-3 px-2.5 py-1.5 text-left cursor-pointer rounded-[var(--desk-radius-xs)]"
                        style={
                          selected
                            ? { background: 'var(--desk-accent)', color: onAccent }
                            : undefined
                        }
                      >
                        <div
                          className="w-7 h-7 rounded-[var(--desk-radius-xs)] flex items-center justify-center shrink-0"
                          style={
                            hasImageIcon
                              ? undefined
                              : {
                                  background: selected
                                    ? tintOnAccent
                                    : item.isCalc
                                      ? 'var(--desk-accent-soft)'
                                      : 'var(--desk-bg-control)',
                                }
                          }
                        >
                          {renderSpotlightIcon(item, selected)}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className={`${item.isCalc ? 'text-[15px] font-semibold tabular-nums' : 'text-[13px] font-medium'} truncate`}>
                              {item.title}
                            </span>
                            {item.badge && (
                              <span
                                className="desk-chip shrink-0"
                                style={
                                  selected
                                    ? { background: tintOnAccent, color: onAccent }
                                    : undefined
                                }
                              >
                                {item.badge}
                              </span>
                            )}
                          </div>
                          <div
                            className="text-[11px] truncate"
                            style={{ color: selected ? dimOnAccent : 'var(--desk-text-secondary)' }}
                          >
                            {item.subtitle}
                          </div>
                        </div>
                        <span
                          className="desk-chip shrink-0"
                          style={selected ? { background: tintOnAccent, color: onAccent } : undefined}
                        >
                          {item.category}
                        </span>
                        {selected && <ArrowRight size={13} style={{ color: onAccent }} className="shrink-0" />}
                      </button>
                    )
                  })
                )}
              </div>
            )}

            <div
              className="flex items-center justify-between px-4 py-1.5 text-[11px]"
              style={{ borderTop: '1px solid var(--desk-separator)', color: 'var(--desk-text-secondary)' }}
            >
              <span className="flex items-center gap-1.5">
                <kbd className="desk-kbd">↵</kbd> {l('打开', 'Open')}
                <kbd className="desk-kbd ml-1">↑↓</kbd> {l('选择', 'Select')}
                <kbd className="desk-kbd ml-1">Ctrl+↵</kbd> {l('与智体对话', 'Ask Agent')}
                <kbd className="desk-kbd ml-1">Esc</kbd> {l('关闭', 'Close')}
              </span>
              <span className="flex items-center gap-3">
                {voiceRpc && voice.enabled && (
                  <span className="flex items-center gap-1.5">
                    <span>{l('打开时自动录音', 'Auto-record on open')}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={autoListenOn}
                      aria-label={l(
                        '打开搜索框时自动开始录音',
                        'Start recording automatically when the search box opens'
                      )}
                      title={l(
                        '打开搜索框时自动开始录音（只对下次打开生效）',
                        'Start recording automatically when the search box opens (applies to the next open)'
                      )}
                      disabled={savingAutoListen}
                      data-on={autoListenOn ? 'true' : 'false'}
                      onClick={handleToggleAutoListen}
                      className="desk-switch"
                    />
                  </span>
                )}
                {layoutMode === 'tiling' && <span>{l('平铺模式', 'Tiling Mode')}</span>}
              </span>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
