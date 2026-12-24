import React, { useCallback, useEffect, useRef, useState } from 'react'
import { GripHorizontal, Lock, Unlock, Wand2, Trash2, Frame, ArrowUpToLine, RotateCcw } from 'lucide-react'
import {
  AiCreatorPanel,
  FocusBorderOverlay,
  LauncherPlugin,
  SnapPreviewOverlay,
  StatusBarPlugin,
  WallpaperPlugin,
  WindowSwitcherPlugin,
} from '@superagent/builtin-plugins/client'
import type {
  AiPipelineEvent,
  AiPipelineResult,
  AltTabHookStatus,
  BundleImportDecision,
  BundleImportPromptRequest,
  DesktopAttachStatus,
  DesktopInspectSnapshot,
  FocusBorderState,
  LayoutMode,
  LlmProviderConfig,
  OsAppInfo,
  OsFileInfo,
  OsWindowInfo,
  PermissionDecision,
  PermissionPromptRequest,
  PluginRuntimeState,
  SceneNode,
  SnapPreviewState,
  TaskbarStatus,
  ThemePresetId,
  ThemeTokens,
  WindowManagerState,
  WindowSwitcherState,
} from '@superagent/shared'
import type { HostRpcService } from './client-kernel'
import { useCompositorStore } from './compositor/canvas-store'
import { useShellPluginSlots } from './compositor/shell-slots'
import { IframeSlot } from './compositor/iframe-slot'
import { Tier2Slot } from './compositor/tier2-slot'
import { EditInspector } from './compositor/edit-overlay'
import { BundleImportModal, PermissionModal } from './compositor/permission-modal'
import { HealthMonitor } from './compositor/health-monitor'
import { TrialSandboxRunner } from './compositor/trial-sandbox-runner'
import { RecoveryApp } from './recovery/RecoveryApp'
import { applyThemeToDocument } from './compositor/theme-engine'

interface DragState {
  nodeId: string
  mode: 'move' | 'resize'
  startX: number
  startY: number
  origin: { x: number; y: number; w: number; h: number }
}

const DesktopApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const store = useCompositorStore(rpc)
  const slots = useShellPluginSlots(rpc)
  const wallpaperCfg = slots.getConfig('wallpaper')
  const [attachStatus, setAttachStatus] = useState<DesktopAttachStatus>({
    supported: true,
    attached: false,
    mode: 'detached',
    message: '未挂载至系统壁纸层',
  })
  const [activeLlm, setActiveLlm] = useState<LlmProviderConfig | null>(null)
  const [permissionQueue, setPermissionQueue] = useState<PermissionPromptRequest[]>([])
  const [bundleImportQueue, setBundleImportQueue] = useState<BundleImportPromptRequest[]>([])
  const permissionPrompt = permissionQueue[0] ?? null
  const bundleImportPrompt = bundleImportQueue[0] ?? null
  const [healthOpen, setHealthOpen] = useState(false)
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [drag, setDrag] = useState<DragState | null>(null)
  const dragRef = useRef<DragState | null>(null)
  dragRef.current = drag

  const refreshHostMeta = useCallback(() => {
    void rpc
      .invoke<DesktopAttachStatus>('os.getDesktopAttachStatus')
      .then((s) => s && setAttachStatus(s))
      .catch(() => undefined)
    void rpc
      .invoke<LlmProviderConfig>('llm.getActiveProvider')
      .then((p) => p && setActiveLlm(p))
      .catch(() => undefined)
  }, [rpc])

  useEffect(() => {
    // Notify host watchdog that client-shell kernel is healthy!
    rpc.sendHeartbeat()
    refreshHostMeta()

    const unsubs = [
      rpc.on<PermissionPromptRequest>('permission:prompt', (req) => {
        setPermissionQueue((prev) => [...prev, req])
      }),
      rpc.on<BundleImportPromptRequest>('bundle-import:prompt', (req) => {
        setBundleImportQueue((prev) => [...prev, req])
      }),
      rpc.on<LlmProviderConfig>('llm:provider-changed', (p) => setActiveLlm(p)),
      rpc.on<{ view: string | null }>('overlay:view', (ev) => {
        setOverlayOpen(Boolean(ev.view))
      }),
      rpc.on('shell:open-health', () => {
        setHealthOpen(true)
      }),
      rpc.on('shell:cycle-theme', () => {
        store.cycleTheme()
      }),
      rpc.on<LayoutMode>('shell:set-layout-mode', (mode) => {
        if (mode === 'grid' || mode === 'free' || mode === 'tiling' || mode === 'monocle') {
          store.setLayoutMode(mode)
        }
      }),
      rpc.on<DesktopAttachStatus>('os:desktop-layer-changed', (st) => {
        if (st) setAttachStatus(st)
      }),
      rpc.on('host:rebooted', () => {
        rpc.sendHeartbeat()
        refreshHostMeta()
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshHostMeta])

  // Global keyboard fallback when window is focused
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.key.toLowerCase() === 'e') {
        e.preventDefault()
        store.setEditMode((v) => !v)
      } else if (e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        void rpc.invoke('shell.toggleOverlay', 'ai-creator')
      } else if (e.altKey && e.code === 'Space') {
        e.preventDefault()
        void rpc.invoke('shell.toggleOverlay', 'launcher')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [rpc, store.setEditMode])

  // Pointer drag / resize loop
  useEffect(() => {
    if (!drag) return
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      const dx = e.clientX - d.startX
      const dy = e.clientY - d.startY
      if (d.mode === 'move') {
        store.updateNode(d.nodeId, {
          x: Math.max(8, d.origin.x + dx),
          y: Math.max(50, d.origin.y + dy),
        })
      } else {
        store.updateNode(d.nodeId, {
          w: Math.max(200, d.origin.w + dx),
          h: Math.max(150, d.origin.h + dy),
        })
      }
    }
    const onUp = (e: PointerEvent) => {
      const d = dragRef.current
      if (d) {
        const dx = e.clientX - d.startX
        const dy = e.clientY - d.startY
        const nextRect =
          d.mode === 'move'
            ? { ...d.origin, x: Math.max(8, d.origin.x + dx), y: Math.max(50, d.origin.y + dy) }
            : { ...d.origin, w: Math.max(200, d.origin.w + dx), h: Math.max(150, d.origin.h + dy) }
        store.commitNodeRect(d.nodeId, nextRect)
      }
      setDrag(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [drag, store.updateNode, store.commitNodeRect])

  const startDrag = (node: SceneNode, mode: 'move' | 'resize', e: React.PointerEvent) => {
    if (node.locked) return
    e.stopPropagation()
    store.setSelectedNodeId(node.id)
    store.bringToFront(node.id)
    setDrag({
      nodeId: node.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: { x: node.x, y: node.y, w: node.w, h: node.h },
    })
  }

  const handleToggleAttach = async () => {
    const next = attachStatus.attached
      ? await rpc.invoke<DesktopAttachStatus>('os.detachDesktop')
      : await rpc.invoke<DesktopAttachStatus>('os.attachDesktop')
    if (next) setAttachStatus(next)
  }

  const handlePermissionDecision = async (requestId: string, decision: PermissionDecision) => {
    setPermissionQueue((prev) => prev.filter((item) => item.requestId !== requestId))
    await rpc.invoke('permission.respond', requestId, decision).catch(() => undefined)
  }

  const handleBundleImportDecision = async (requestId: string, decision: BundleImportDecision) => {
    setBundleImportQueue((prev) => prev.filter((item) => item.requestId !== requestId))
    await rpc.invoke('bundleImport.respond', requestId, decision).catch(() => undefined)
  }

  const openAiModify = (pluginId: string) => {
    void rpc.invoke('shell.toggleOverlay', 'ai-creator', pluginId)
  }

  const brokenCount = store.plugins.filter((p) => p.status === 'circuit-broken' || p.status === 'error').length
  const selectedNode = store.scene.nodes.find((n) => n.id === store.selectedNodeId) ?? null
  const selectedPlugin = selectedNode
    ? store.plugins.find((p) => p.manifest.id === selectedNode.pluginId) ?? null
    : null
  const effectiveWallpaperProps = {
    ...store.scene.wallpaperProps,
    ...wallpaperCfg,
  }
  const tier2Occluded =
    store.editMode || healthOpen || Boolean(permissionPrompt) || Boolean(bundleImportPrompt) || overlayOpen

  return (
    <div
      className="relative w-full h-full overflow-hidden"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) store.setSelectedNodeId(null)
      }}
    >
      {slots.isEnabled('wallpaper') && (
        <WallpaperPlugin
          theme={store.scene.theme}
          editMode={store.editMode}
          style={(effectiveWallpaperProps.style as 'aurora' | 'mesh' | 'grid' | 'solid') ?? 'aurora'}
          showGridLines={Boolean(effectiveWallpaperProps.showGridLines)}
          intensity={Number(effectiveWallpaperProps.intensity ?? 0.7)}
        />
      )}

      {/* Scene Graph Canvas Widgets (TopBar runs in its own persistent always-on-top topbarWindow) */}
      <main
        className="fixed inset-0"
        style={{ zIndex: 10, pointerEvents: 'none' }}
      >
        {store.scene.nodes
          .filter((n) => n.visible)
          .map((node) => {
            const plugin = store.plugins.find((p) => p.manifest.id === node.pluginId)
            if (!plugin || !plugin.enabled) return null
            const isSelected = store.selectedNodeId === node.id
            const showHeader = store.editMode || !node.frameless

            return (
              <div
                key={node.id}
                onMouseDown={() => {
                  store.setSelectedNodeId(node.id)
                  store.bringToFront(node.id)
                }}
                style={{
                  position: 'fixed',
                  left: node.x,
                  top: node.y,
                  width: node.w,
                  height: node.h,
                  zIndex: node.zIndex,
                  pointerEvents: 'auto',
                  display: 'flex',
                  flexDirection: 'column',
                  overflow: 'hidden',
                  borderRadius: node.frameless && !store.editMode ? 0 : 'var(--desk-radius)',
                  background: node.frameless && !store.editMode ? 'transparent' : 'var(--desk-bg-surface)',
                  backdropFilter: node.frameless && !store.editMode ? 'none' : 'blur(var(--desk-blur))',
                  WebkitBackdropFilter: node.frameless && !store.editMode ? 'none' : 'blur(var(--desk-blur))',
                  border:
                    store.editMode && isSelected
                      ? '2px solid var(--desk-border-active)'
                      : node.frameless && !store.editMode
                        ? '1px solid transparent'
                        : '1px solid var(--desk-border)',
                  boxShadow: node.frameless && !store.editMode ? 'none' : 'var(--desk-shadow)',
                  transition: drag?.nodeId === node.id ? 'none' : 'border-color 0.15s, box-shadow 0.15s',
                }}
              >
                {showHeader && (
                  <div
                    onPointerDown={(e) => startDrag(node, 'move', e)}
                    className="h-7 shrink-0 flex items-center justify-between px-2.5 gap-2 select-none"
                    style={{
                      cursor: node.locked ? 'default' : 'grab',
                      borderBottom: '1px solid var(--desk-border)',
                      background: 'rgba(2, 6, 23, 0.22)',
                      fontSize: 11,
                      color: 'var(--desk-text-secondary)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <GripHorizontal size={12} className="opacity-60 shrink-0" />
                      <span className="truncate font-medium" style={{ color: 'var(--desk-text-primary)' }}>
                        {plugin.manifest.name}
                      </span>
                      <span className="text-[9px] px-1 rounded bg-white/10 shrink-0">T{plugin.manifest.tier}</span>
                    </div>

                    <div
                      className="flex items-center gap-1 shrink-0"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <button
                        title="AI 局部魔改界面"
                        onClick={() => openAiModify(plugin.manifest.id)}
                        className="p-0.5 rounded hover:bg-white/15 cursor-pointer"
                        style={{ color: 'var(--desk-accent)' }}
                      >
                        <Wand2 size={11} />
                      </button>
                      <button
                        title="切换无边框"
                        onClick={() => store.updateNode(node.id, { frameless: !node.frameless })}
                        className="p-0.5 rounded hover:bg-white/15 cursor-pointer"
                      >
                        <Frame size={11} />
                      </button>
                      {store.editMode && (
                        <>
                          <button
                            title="置顶"
                            onClick={() => store.bringToFront(node.id)}
                            className="p-0.5 rounded hover:bg-white/15 cursor-pointer"
                          >
                            <ArrowUpToLine size={11} />
                          </button>
                          <button
                            title={node.locked ? '解锁' : '锁定'}
                            onClick={() => store.updateNode(node.id, { locked: !node.locked })}
                            className="p-0.5 rounded hover:bg-white/15 cursor-pointer"
                          >
                            {node.locked ? <Lock size={11} /> : <Unlock size={11} />}
                          </button>
                          <button
                            title="重启插件"
                            onClick={() => void rpc.invoke('sandbox.restartPlugin', plugin.manifest.id)}
                            className="p-0.5 rounded hover:bg-white/15 cursor-pointer"
                          >
                            <RotateCcw size={11} />
                          </button>
                          <button
                            title="从桌面移除"
                            onClick={() => store.removeNode(node.id)}
                            className="p-0.5 rounded hover:bg-red-500/30 text-red-300 cursor-pointer"
                          >
                            <Trash2 size={11} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                <div className="flex-1 min-h-0 relative">
                  {plugin.manifest.tier === 2 ? (
                    <Tier2Slot
                      plugin={plugin}
                      props={node.props}
                      rpc={rpc}
                      occluded={tier2Occluded}
                      rect={{ x: node.x, y: node.y, w: node.w, h: node.h }}
                      headerHeight={showHeader ? 28 : 0}
                      onAiRepair={(id) => openAiModify(id)}
                      onRestart={(id) => void rpc.invoke('sandbox.restartPlugin', id)}
                      onDestroy={(id) => void rpc.invoke('sandbox.destroyPlugin', id)}
                    />
                  ) : (
                    <IframeSlot
                      plugin={plugin}
                      props={node.props}
                      theme={store.scene.theme}
                      rpc={rpc}
                      pointerEventsBlocked={Boolean(drag) || store.editMode}
                      onAiRepair={(id) => openAiModify(id)}
                      onRestart={(id) => void rpc.invoke('sandbox.restartPlugin', id)}
                      onDestroy={(id) => void rpc.invoke('sandbox.destroyPlugin', id)}
                    />
                  )}
                </div>

                {/* Resize handle (visible on edit mode or hover corner) */}
                {!node.locked && (store.editMode || isSelected) && (
                  <div
                    onPointerDown={(e) => startDrag(node, 'resize', e)}
                    title="拖拽缩放"
                    style={{
                      position: 'absolute',
                      right: 0,
                      bottom: 0,
                      width: 16,
                      height: 16,
                      cursor: 'nwse-resize',
                      background: 'linear-gradient(135deg, transparent 50%, var(--desk-accent) 50%)',
                      opacity: 0.75,
                    }}
                  />
                )}
              </div>
            )
          })}
      </main>

      {store.editMode && (
        <EditInspector
          scene={{ ...store.scene, wallpaperProps: effectiveWallpaperProps }}
          plugins={store.plugins}
          selectedNode={selectedNode}
          selectedPlugin={selectedPlugin}
          rpc={rpc}
          onClose={() => store.setEditMode(false)}
          onChangeLayoutMode={(mode) => {
            if (mode === 'free' || mode === 'tiling' || mode === 'grid' || mode === 'monocle') {
              store.setLayoutMode(mode)
            }
            void rpc.invoke('wm.setMode', mode)
          }}
          onSetThemePreset={store.setThemePreset}
          onUpdateThemeToken={store.updateThemeToken}
          onUpdateNodeProp={store.updateNodeProp}
          onUpdateNode={store.updateNode}
          onUpdateWallpaperProps={(patch) => {
            store.updateWallpaperProps(patch)
            void rpc.invoke('config.updatePluginConfig', 'plugin-wallpaper', patch).catch(() => undefined)
          }}
          onMountPlugin={(p) => store.mountPluginOnCanvas(p.manifest)}
          onOpenAiModify={openAiModify}
          onRefreshPlugins={() => void store.reload()}
        />
      )}

      <PermissionModal request={permissionPrompt} onDecision={(id, d) => void handlePermissionDecision(id, d)} />
      <BundleImportModal request={bundleImportPrompt} onDecision={(id, d) => void handleBundleImportDecision(id, d)} />
      <HealthMonitor
        open={healthOpen}
        rpc={rpc}
        onClose={() => setHealthOpen(false)}
        onAiRepair={(id) => openAiModify(id)}
      />
      <TrialSandboxRunner rpc={rpc} />
    </div>
  )
}

const TopBarApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const slots = useShellPluginSlots(rpc)
  const [editMode, setEditMode] = useState(false)
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('free')
  const [wmState, setWmState] = useState<WindowManagerState | null>(null)
  const [themePreset, setThemePreset] = useState<ThemePresetId>('glass-dark')
  const [attachStatus, setAttachStatus] = useState<DesktopAttachStatus>({
    supported: true,
    attached: true,
    mode: 'bottom-lock',
    message: '已锁定至桌面底层',
  })
  const [taskbarStatus, setTaskbarStatus] = useState<TaskbarStatus | null>(null)
  const [activeLlm, setActiveLlm] = useState<LlmProviderConfig | null>(null)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])

  useEffect(() => {
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => {
        if (s?.theme) {
          applyThemeToDocument(s.theme)
          setThemePreset(s.theme.presetId)
        }
      })
      .catch(() => undefined)
    const refreshTopBarMeta = () => {
      void rpc.invoke<WindowManagerState>('wm.getState').then((w) => {
        if (w) {
          setWmState(w)
          setLayoutMode(w.mode)
        }
      }).catch(() => undefined)
      void rpc.invoke<DesktopAttachStatus>('os.getDesktopAttachStatus').then((s) => s && setAttachStatus(s)).catch(() => undefined)
      void rpc.invoke<TaskbarStatus>('os.getTaskbarStatus').then((s) => s && setTaskbarStatus(s)).catch(() => undefined)
      void rpc.invoke<LlmProviderConfig>('llm.getActiveProvider').then((p) => p && setActiveLlm(p)).catch(() => undefined)
      void rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').then((list) => Array.isArray(list) && setPlugins(list)).catch(() => undefined)
    }
    refreshTopBarMeta()

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        applyThemeToDocument(t)
        setThemePreset(t.presetId)
      }),
      rpc.on<WindowManagerState>('wm:state', (w) => {
        if (w) {
          setWmState(w)
          setLayoutMode(w.mode)
        }
      }),
      rpc.on<DesktopAttachStatus>('os:desktop-layer-changed', (s) => s && setAttachStatus(s)),
      rpc.on<TaskbarStatus>('os:taskbar-status', (s) => s && setTaskbarStatus(s)),
      rpc.on<LlmProviderConfig>('llm:provider-changed', (p) => p && setActiveLlm(p)),
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (list) => Array.isArray(list) && setPlugins(list)),
      rpc.on('shell:toggle-edit', () => setEditMode((v) => !v)),
      rpc.on('host:rebooted', refreshTopBarMeta),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc])

  const brokenCount = plugins.filter((p) => p.status === 'circuit-broken' || p.status === 'error').length

  if (!slots.isEnabled('statusbar')) return null

  return (
    <div className="w-full h-full bg-transparent">
      <StatusBarPlugin
        editMode={editMode}
        layoutMode={layoutMode}
        wmState={wmState}
        themePreset={themePreset}
        attachStatus={attachStatus}
        taskbarStatus={taskbarStatus}
        activeLlm={activeLlm}
        brokenCount={brokenCount}
        pluginCount={plugins.length}
        onOpenLauncher={() => void rpc.invoke('shell.toggleOverlay', 'launcher')}
        onOpenSwitcher={() => void rpc.invoke('switcher.open')}
        onOpenAiCreator={() => void rpc.invoke('shell.toggleOverlay', 'ai-creator')}
        onToggleEditMode={() => void rpc.invoke('shell.toggleEditMode')}
        onChangeLayoutMode={(mode) => {
          setLayoutMode(mode)
          void rpc.invoke('wm.setMode', mode)
        }}
        onRelayoutWindows={() => void rpc.invoke('wm.relayout')}
        onToggleSplit={() => void rpc.invoke('wm.toggleSplit')}
        onCycleTheme={() => void rpc.invoke('shell.cycleTheme')}
        onToggleAttachDesktop={() => {
          void rpc.invoke<DesktopAttachStatus>('wm.cycleDesktopLayer').then((s) => s && setAttachStatus(s))
        }}
        onToggleTaskbarMode={() => {
          void rpc.invoke<TaskbarStatus>('os.toggleTaskbarMode').then((s) => s && setTaskbarStatus(s))
        }}
        onOpenSystemSettings={() => void rpc.invoke('os.launchApp', 'ms-settings:')}
        onShowDesktop={() => void rpc.invoke('shell.showDesktop')}
        onOpenHealth={() => void rpc.invoke('shell.openHealth')}
        onRebootHost={() => void rpc.invoke('shell.rebootHost')}
        onQuit={() => void rpc.invoke('shell.quit')}
      />
    </div>
  )
}

const OverlayApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const slots = useShellPluginSlots(rpc)
  const [view, setView] = useState<'launcher' | 'ai-creator' | 'switcher' | 'health' | null>(null)
  const [targetPluginId, setTargetPluginId] = useState<string | undefined>(undefined)
  const [initialPrompt, setInitialPrompt] = useState<string>('')
  const [apps, setApps] = useState<OsAppInfo[]>([])
  const [windows, setWindows] = useState<OsWindowInfo[]>([])
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
  const [events, setEvents] = useState<AiPipelineEvent[]>([])
  const [lastResult, setLastResult] = useState<AiPipelineResult | null>(null)
  const [isRunning, setIsRunning] = useState(false)
  const [providers, setProviders] = useState<LlmProviderConfig[]>([])
  const [activeProviderId, setActiveProviderId] = useState('mock-demo')
  const [inspectSnapshot, setInspectSnapshot] = useState<DesktopInspectSnapshot | null>(null)
  const [switcherState, setSwitcherState] = useState<WindowSwitcherState>({
    active: false,
    interactiveMode: 'alt-hold',
    windows: [],
    selectedIndex: 0,
  })
  const [hookStatus, setHookStatus] = useState<AltTabHookStatus | null>(null)
  const [taskbarStatus, setTaskbarStatus] = useState<TaskbarStatus | null>(null)
  const [wmState, setWmState] = useState<WindowManagerState | null>(null)
  const [snapPreview, setSnapPreview] = useState<SnapPreviewState>({
    active: false,
    zones: [],
    hoveredIndex: -1,
  })
  const [focusBorder, setFocusBorder] = useState<FocusBorderState>({ active: false })

  const closeOverlay = useCallback(() => {
    setView(null)
    setTargetPluginId(undefined)
    setInitialPrompt('')
    void rpc.invoke('shell.toggleOverlay', null).catch(() => undefined)
  }, [rpc])

  const loadLauncherData = useCallback(() => {
    void rpc.invoke<OsAppInfo[]>('os.scanApps').then((a) => Array.isArray(a) && setApps(a)).catch(() => undefined)
    void rpc.invoke<OsWindowInfo[]>('os.listWindowsEnriched').then((w) => Array.isArray(w) && setWindows(w)).catch(() => undefined)
    void rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').then((p) => Array.isArray(p) && setPlugins(p)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => s && setWmState(s)).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then((s) => s && setFocusBorder(s)).catch(() => undefined)
  }, [rpc])

  const loadAiData = useCallback(() => {
    void rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').then((p) => Array.isArray(p) && setPlugins(p)).catch(() => undefined)
    void rpc.invoke<LlmProviderConfig[]>('llm.listProviders').then((list) => Array.isArray(list) && setProviders(list)).catch(() => undefined)
    void rpc.invoke<LlmProviderConfig>('llm.getActiveProvider').then((p) => p && setActiveProviderId(p.id)).catch(() => undefined)
    void rpc.invoke<DesktopInspectSnapshot>('inspect.snapshot').then((s) => s && setInspectSnapshot(s)).catch(() => undefined)
  }, [rpc])

  useEffect(() => {
    void rpc.invoke<{ theme?: ThemeTokens }>('scene.load').then((s) => s?.theme && applyThemeToDocument(s.theme)).catch(() => undefined)
    void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((s) => s && setHookStatus(s)).catch(() => undefined)
    void rpc.invoke<TaskbarStatus>('os.getTaskbarStatus').then((s) => s && setTaskbarStatus(s)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => s && setWmState(s)).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then((s) => s && setFocusBorder(s)).catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => applyThemeToDocument(t)),
      rpc.on<{ view: 'launcher' | 'ai-creator' | 'switcher' | 'health' | null; targetPluginId?: string }>('overlay:view', (ev) => {
        setView(ev.view)
        setTargetPluginId(ev.targetPluginId)
        setEvents([])
        setLastResult(null)
        if (ev.view === 'launcher') loadLauncherData()
        if (ev.view === 'ai-creator') loadAiData()
        if (ev.view === 'switcher') {
          void rpc.invoke<WindowSwitcherState>('switcher.getState').then((s) => s && setSwitcherState(s)).catch(() => undefined)
          void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((s) => s && setHookStatus(s)).catch(() => undefined)
          void rpc.invoke<WindowManagerState>('wm.getState').then((s) => s && setWmState(s)).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then((s) => s && setFocusBorder(s)).catch(() => undefined)
        }
      }),
      rpc.on<WindowSwitcherState>('switcher:state', (s) => {
        if (s) setSwitcherState(s)
      }),
      rpc.on<AltTabHookStatus>('os:alt-tab-status', (s) => {
        if (s) setHookStatus(s)
      }),
      rpc.on<TaskbarStatus>('os:taskbar-status', (s) => {
        if (s) setTaskbarStatus(s)
      }),
      rpc.on<WindowManagerState>('wm:state', (s) => {
        if (s) setWmState(s)
      }),
      rpc.on<SnapPreviewState>('snap:preview', (s) => {
        if (s) setSnapPreview(s)
      }),
      rpc.on<FocusBorderState>('focus:border', (s) => {
        if (s) setFocusBorder(s)
      }),
      rpc.on<AiPipelineEvent>('ai:pipeline-event', (ev) => {
        setEvents((prev) => [...prev, ev])
      }),
      rpc.on<LlmProviderConfig>('llm:provider-changed', (p) => {
        setActiveProviderId(p.id)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, loadLauncherData, loadAiData])

  useEffect(() => {
    if (!view) return
    if (
      (view === 'launcher' && !slots.isEnabled('launcher')) ||
      (view === 'ai-creator' && !slots.isEnabled('ai-creator')) ||
      (view === 'switcher' && !slots.isEnabled('window-switcher'))
    ) {
      closeOverlay()
    }
  }, [view, slots, closeOverlay])

  if (!view) {
    if (snapPreview.active && slots.isEnabled('snap-preview')) return <SnapPreviewOverlay state={snapPreview} />
    if (focusBorder.active && slots.isEnabled('focus-border')) return <FocusBorderOverlay state={focusBorder} />
    return null
  }

  if (view === 'health') {
    return (
      <HealthMonitor
        open={true}
        rpc={rpc}
        onClose={closeOverlay}
        onAiRepair={(id) => {
          setTargetPluginId(id)
          setView('ai-creator')
          loadAiData()
        }}
      />
    )
  }

  if (view === 'switcher') {
    if (!slots.isEnabled('window-switcher')) return null
    return (
      <WindowSwitcherPlugin
        state={switcherState}
        hookStatus={hookStatus}
        floatingHwnds={wmState?.floatingHwnds ?? []}
        onSelect={(hwnd) => void rpc.invoke('switcher.select', hwnd)}
        onHover={(index) => void rpc.invoke('switcher.hover', index)}
        onCloseWindow={(hwnd) => void rpc.invoke('switcher.closeWindow', hwnd)}
        onToggleFloating={(hwnd) => void rpc.invoke('wm.toggleFloating', hwnd)}
        onCancel={() => void rpc.invoke('switcher.cancel')}
        onToggleHook={(enabled) => {
          void rpc.invoke<AltTabHookStatus>('os.setAltTabHookEnabled', enabled).then((s) => s && setHookStatus(s))
        }}
        onManualNav={(dir) => void rpc.invoke('switcher.nav', dir)}
      />
    )
  }

  const targetPlugin = targetPluginId
    ? plugins.find((p) => p.manifest.id === targetPluginId) ?? null
    : null

  if (view === 'launcher') {
    if (!slots.isEnabled('launcher')) return null
    return (
      <LauncherPlugin
        apps={apps}
        windows={windows}
        plugins={plugins}
        layoutMode={wmState?.mode}
        onClose={closeOverlay}
        onLaunchApp={(target) => void rpc.invoke('os.launchApp', target)}
        onFocusWindow={(hwnd) => void rpc.invoke('os.focusWindow', hwnd)}
        onSearchFiles={(q) => rpc.invoke<OsFileInfo[]>('os.searchFiles', q).catch(() => [])}
        onOpenPath={(p) => void rpc.invoke('os.openPath', p)}
        onOpenExternal={(u) => void rpc.invoke('os.openExternal', u)}
        onCopyText={(t) => void rpc.invoke('os.writeClipboard', t)}
        onResolveAppIcons={(targets) =>
          rpc.invoke<Record<string, string>>('os.getAppIcons', targets).catch(() => ({}))
        }
        onOpenAiCreator={(promptText) => {
          setInitialPrompt(promptText || '')
          setTargetPluginId(undefined)
          setView('ai-creator')
          loadAiData()
        }}
        onOpenSwitcher={() => {
          void rpc.invoke('switcher.open')
        }}
        onToggleAltTabHook={() => {
          void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((st) => {
            void rpc.invoke('os.setAltTabHookEnabled', !st.enabled)
          })
        }}
        onToggleEditMode={() => {
          void rpc.invoke('shell.toggleOverlay', null)
          void rpc.invoke('shell.toggleEditMode')
        }}
        onOpenHealth={() => {
          void rpc.invoke('shell.toggleOverlay', null)
          void rpc.invoke('shell.openHealth')
        }}
        onAttachToggle={() => {
          void rpc.invoke<DesktopAttachStatus>('os.getDesktopAttachStatus').then((st) => {
            void rpc.invoke(st.attached ? 'os.detachDesktop' : 'os.attachDesktop')
          })
        }}
        onShowDesktop={() => void rpc.invoke('shell.showDesktop')}
        onSetTilingMode={() => void rpc.invoke('wm.setMode', 'tiling')}
        onToggleSplit={() => void rpc.invoke('wm.toggleSplit')}
        onToggleActiveFloating={() => void rpc.invoke('wm.toggleActiveFloating')}
        taskbarStatus={taskbarStatus}
        onSetTaskbarMode={(mode) => {
          void rpc.invoke<TaskbarStatus>('os.setTaskbarMode', mode).then((s) => s && setTaskbarStatus(s))
        }}
      />
    )
  }

  if (!slots.isEnabled('ai-creator')) return null

  return (
    <AiCreatorPanel
      mode={targetPlugin ? 'modify' : 'create'}
      initialPrompt={initialPrompt}
      targetPlugin={targetPlugin}
      events={events}
      lastResult={lastResult}
      isRunning={isRunning}
      providers={providers}
      activeProviderId={activeProviderId}
      inspectSnapshot={inspectSnapshot}
      onClose={closeOverlay}
      onGenerate={async (prompt, forceSelfHealDemo) => {
        setIsRunning(true)
        setEvents([])
        setLastResult(null)
        try {
          const res = await rpc.invoke<AiPipelineResult>('ai.generatePlugin', {
            prompt,
            forceSelfHealDemo,
            viewport: { w: window.screen.availWidth || 1280, h: window.screen.availHeight || 800 },
          })
          setLastResult(res)
        } finally {
          setIsRunning(false)
        }
      }}
      onModify={async (pluginId, instruction, forceSelfHealDemo) => {
        setIsRunning(true)
        setEvents([])
        setLastResult(null)
        try {
          const res = await rpc.invoke<AiPipelineResult>('ai.modifyPlugin', {
            pluginId,
            instruction,
            forceSelfHealDemo,
          })
          setLastResult(res)
        } finally {
          setIsRunning(false)
        }
      }}
      onSelectProvider={(id) => {
        void rpc.invoke('llm.setActiveProvider', id).then(() => loadAiData())
      }}
      onSaveProvider={(cfg) => {
        void rpc.invoke('llm.upsertProvider', cfg).then(() => loadAiData())
      }}
      onRefreshInspect={() => {
        void rpc.invoke<DesktopInspectSnapshot>('inspect.snapshot').then((s) => s && setInspectSnapshot(s))
      }}
    />
  )
}

export const App: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  if (rpc.role === 'topbar') return <TopBarApp rpc={rpc} />
  if (rpc.role === 'overlay') return <OverlayApp rpc={rpc} />
  if (rpc.role === 'recovery') return <RecoveryApp rpc={rpc} />
  return <DesktopApp rpc={rpc} />
}
