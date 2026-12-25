import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Wand2, Frame, ArrowUpToLine, RotateCcw } from 'lucide-react'
import {
  AgentHomeShell,
  AgentPanel,
  DeckHudOverlay,
  FocusBorderOverlay,
  LauncherPlugin,
  LaunchpadPanel,
  MOTION_EXIT_MS,
  SnapPreviewOverlay,
  StatusBarPlugin,
  WallpaperPlugin,
  WindowSwitcherPlugin,
  usePrefersReducedMotion,
  usePresence,
} from '@superagent/builtin-plugins/client'
import {
  filterNodesForDisplay,
  formatDisplayBadge,
  resolveDisplayTopbarMode,
} from '@superagent/shared'
import type {
  AgentOverlayContext,
  AgentStatusSummary,
  AltTabHookStatus,
  BundleImportDecision,
  BundleImportPromptRequest,
  DeckState,
  DesktopAttachStatus,
  DisplayMetrics,
  FocusBorderState,
  LlmProviderConfig,
  OsAppInfo,
  OsFileInfo,
  OsWindowInfo,
  PermissionDecision,
  PermissionPromptRequest,
  PluginRuntimeState,
  SceneNode,
  SecondaryTopbarMode,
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
import { Tier2Slot, type Tier2SlotHandle } from './compositor/tier2-slot'
import { EditInspector } from './compositor/edit-overlay'
import { BundleImportModal, PermissionModal } from './compositor/permission-modal'
import { HealthMonitor } from './compositor/health-monitor'
import { TrialSandboxRunner } from './compositor/trial-sandbox-runner'
import { RecoveryApp } from './recovery/RecoveryApp'
import { applyThemeToDocument } from './compositor/theme-engine'
import { parseWindowHashParams } from './window-hash'

interface DragState {
  nodeId: string
  mode: 'move' | 'resize'
}

/**
 * Mutable per-drag runtime. Kept out of React state so pointer moves never re-render the
 * scene: the node is moved through an inline transform and only committed on release.
 */
interface DragRuntime {
  nodeId: string
  mode: 'move' | 'resize'
  startX: number
  startY: number
  origin: { x: number; y: number; w: number; h: number }
  el: HTMLDivElement | null
  frame: number
  dx: number
  dy: number
}

const DRAG_MIN = { x: 8, y: 50, w: 200, h: 150 }
const SELECTION_GLOW = '0 0 0 7px color-mix(in srgb, var(--desk-accent) 26%, transparent)'

function dragRect(d: DragRuntime, dx: number, dy: number): { x: number; y: number; w: number; h: number } {
  return d.mode === 'move'
    ? {
        ...d.origin,
        x: Math.max(DRAG_MIN.x, d.origin.x + dx),
        y: Math.max(DRAG_MIN.y, d.origin.y + dy),
      }
    : {
        ...d.origin,
        w: Math.max(DRAG_MIN.w, d.origin.w + dx),
        h: Math.max(DRAG_MIN.h, d.origin.h + dy),
      }
}

function applyDragFrame(d: DragRuntime, tier2: Map<string, Tier2SlotHandle>): void {
  const el = d.el
  if (!el) return
  const next = dragRect(d, d.dx, d.dy)
  if (d.mode === 'move') {
    el.style.transform = `translate3d(${next.x - d.origin.x}px, ${next.y - d.origin.y}px, 0)`
  } else {
    el.style.width = `${next.w}px`
    el.style.height = `${next.h}px`
  }
  // Native Tier 2 views do not observe transforms; push the moved rect explicitly.
  tier2.get(d.nodeId)?.syncBounds()
}

/**
 * Hand the node back to React when a drag ends.
 * `transform` / `will-change` are not part of React's style prop, so clearing them is safe.
 * `width` / `height` are: React only writes a style property when its value changes, so
 * clearing them leaves the node unsized whenever the commit keeps the same size (always
 * the case for a move, and for a click on the resize handle). Restore what React last
 * applied (the drag origin) and let the commit overwrite it.
 */
function releaseDragStyles(d: DragRuntime): void {
  const el = d.el
  if (!el) return
  el.style.transform = ''
  el.style.willChange = ''
  if (d.mode === 'resize') {
    el.style.width = `${d.origin.w}px`
    el.style.height = `${d.origin.h}px`
  }
}

const DesktopApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const hashParams = useRef(parseWindowHashParams()).current
  const [displays, setDisplays] = useState<DisplayMetrics[]>([])
  const currentDisplay = displays.length > 0
    ? (hashParams.displayId
        ? displays.find((d) => d.id === hashParams.displayId)
        : undefined) ??
      displays.find((d) => d.isPrimary) ??
      displays[0] ??
      null
    : null
  const isPrimaryDesktop = !currentDisplay || currentDisplay.isPrimary
  const store = useCompositorStore(rpc, { isPrimaryDesktop })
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
  const [deckState, setDeckState] = useState<DeckState | null>(null)
  const [drag, setDrag] = useState<DragState | null>(null)
  const dragRef = useRef<DragRuntime | null>(null)
  const nodeElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const tier2Refs = useRef<Map<string, Tier2SlotHandle>>(new Map())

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
    const loadDisplays = () => {
      void rpc
        .invoke<DisplayMetrics[]>('os.listDisplays')
        .then((list) => {
          if (Array.isArray(list)) setDisplays(list)
        })
        .catch(() => undefined)
    }
    loadDisplays()
    const unsubs = [
      rpc.on<{ displays?: DisplayMetrics[] }>('os:displays-changed', (ev) => {
        if (ev && Array.isArray(ev.displays)) setDisplays(ev.displays)
        else loadDisplays()
      }),
      rpc.on('host:rebooted', loadDisplays),
    ]
    return () => {
      for (const u of unsubs) u()
    }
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
      rpc.on<DeckState>('wm:deck-state', (ds) => {
        if (!ds) return
        if (currentDisplay && ds.displayId && ds.displayId !== currentDisplay.id) return
        setDeckState(ds)
      }),
      rpc.on('shell:open-health', () => {
        setHealthOpen(true)
      }),
      rpc.on('shell:cycle-theme', () => {
        store.cycleTheme()
      }),
      rpc.on<DesktopAttachStatus>('os:desktop-layer-changed', (st) => {
        if (st) setAttachStatus(st)
      }),
      rpc.on('host:rebooted', () => {
        rpc.sendHeartbeat()
        refreshHostMeta()
      }),
    ]
    void rpc
      .invoke<DeckState>('wm.getDeckState', currentDisplay?.id ?? hashParams.displayId)
      .then((ds) => ds && setDeckState(ds))
      .catch(() => undefined)
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshHostMeta, currentDisplay?.id, hashParams.displayId])

  // Global keyboard fallback when window is focused
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && e.key.toLowerCase() === 'e') {
        e.preventDefault()
        store.setEditMode((v) => !v)
      } else if (e.altKey && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        void rpc.invoke('shell.toggleOverlay', 'agent')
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
      d.dx = e.clientX - d.startX
      d.dy = e.clientY - d.startY
      if (d.frame) return
      d.frame = requestAnimationFrame(() => {
        d.frame = 0
        applyDragFrame(d, tier2Refs.current)
      })
    }
    const finish = (e: PointerEvent | null) => {
      const d = dragRef.current
      dragRef.current = null
      if (!d) return
      if (d.frame) {
        cancelAnimationFrame(d.frame)
        d.frame = 0
      }
      // Release the imperative styles before committing: React flushes this discrete
      // event before paint, so the node lands on its final left/top with no flicker.
      releaseDragStyles(d)
      if (e) {
        store.commitNodeRect(d.nodeId, dragRect(d, e.clientX - d.startX, e.clientY - d.startY))
      } else {
        requestAnimationFrame(() => tier2Refs.current.get(d.nodeId)?.syncBounds())
      }
      setDrag(null)
    }
    const onUp = (e: PointerEvent) => finish(e)
    const onCancel = () => finish(null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
    }
  }, [drag, store.commitNodeRect])

  const startDrag = (node: SceneNode, mode: 'move' | 'resize', e: React.PointerEvent) => {
    if (node.locked) return
    // A second pointer going down mid-drag must not orphan the first node's inline styles.
    if (dragRef.current) return
    e.stopPropagation()
    store.setSelectedNodeId(node.id)
    store.bringToFront(node.id)
    const el = nodeElsRef.current.get(node.id) ?? null
    if (el) el.style.willChange = mode === 'move' ? 'transform' : 'width, height'
    dragRef.current = {
      nodeId: node.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: { x: node.x, y: node.y, w: node.w, h: node.h },
      el,
      frame: 0,
      dx: 0,
      dy: 0,
    }
    setDrag({ nodeId: node.id, mode })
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

  const openAgentModify = (pluginId: string) => {
    const ctx: AgentOverlayContext = { targetPluginId: pluginId, action: 'modify' }
    void rpc.invoke('shell.toggleOverlay', 'agent', ctx)
  }

  const openAgentRepair = (pluginId: string, errorMessage: string) => {
    const ctx: AgentOverlayContext = { targetPluginId: pluginId, action: 'repair', errorMessage }
    void rpc.invoke('shell.toggleOverlay', 'agent', ctx)
  }

  const moveNodeToDisplay = (nodeId: string, displayKey: string) => {
    const node = store.scene.nodes.find((n) => n.id === nodeId)
    if (!node) return
    const target = displays.find((d) => d.displayKey === displayKey)
    if (!target) {
      store.updateNode(nodeId, { displayKey })
      return
    }
    const maxX = Math.max(20, target.boundsDip.w - node.w - 20)
    const maxY = Math.max(52, target.boundsDip.h - node.h - 20)
    store.updateNode(nodeId, {
      displayKey,
      x: Math.min(Math.max(20, node.x), maxX),
      y: Math.min(Math.max(52, node.y), maxY),
    })
  }

  const brokenCount = store.plugins.filter((p) => p.status === 'circuit-broken' || p.status === 'error').length
  const visibleNodes = filterNodesForDisplay(store.scene.nodes, currentDisplay, displays)
  const selectedNode = store.scene.nodes.find((n) => n.id === store.selectedNodeId) ?? null
  const selectedPlugin = selectedNode
    ? store.plugins.find((p) => p.manifest.id === selectedNode.pluginId) ?? null
    : null
  const effectiveWallpaperProps = {
    ...store.scene.wallpaperProps,
    ...wallpaperCfg,
  }
  // Overlays stay mounted for one exit animation; native Tier 2 views must stay hidden
  // until that animation is over, so occlusion follows `mounted`, not the open flag.
  const inspectorPresence = usePresence(store.editMode)
  const healthPresence = usePresence(healthOpen)
  const permissionPresence = usePresence(Boolean(permissionPrompt))
  const bundleImportPresence = usePresence(Boolean(bundleImportPrompt))
  const tier2Occluded =
    inspectorPresence.mounted ||
    healthPresence.mounted ||
    permissionPresence.mounted ||
    bundleImportPresence.mounted ||
    overlayOpen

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
          motion={effectiveWallpaperProps.motion !== false}
        />
      )}

      {/* Scene Graph Canvas Widgets (TopBar runs in its own persistent always-on-top topbarWindow) */}
      <main
        className="fixed inset-0"
        style={{ zIndex: 10, pointerEvents: 'none' }}
      >
        {visibleNodes
          .filter((n) => n.visible)
          .map((node) => {
            const plugin = store.plugins.find((p) => p.manifest.id === node.pluginId)
            if (!plugin || !plugin.enabled) return null
            const isSelected = store.selectedNodeId === node.id
            const isDragging = drag?.nodeId === node.id
            const showHeader = store.editMode || !node.frameless
            const isFrameless = node.frameless && !store.editMode

            return (
              <div
                key={node.id}
                ref={(el) => {
                  if (!el) {
                    nodeElsRef.current.delete(node.id)
                    return
                  }
                  nodeElsRef.current.set(node.id, el)
                  // React only writes a style property when its value changes, so the DOM size
                  // can drift from the scene (e.g. an imperative resize that ended on the stored
                  // size, or a stale node left by an older build). Re-assert it outside of drags.
                  if (dragRef.current?.nodeId !== node.id) {
                    if (el.style.width !== `${node.w}px`) el.style.width = `${node.w}px`
                    if (el.style.height !== `${node.h}px`) el.style.height = `${node.h}px`
                  }
                }}
                // Native Tier 2 views cannot follow a CSS entrance animation, so they skip it.
                className={plugin.manifest.tier === 2 ? undefined : 'desk-enter-pop'}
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
                  contain: 'layout paint style',
                  borderRadius: isFrameless ? 0 : 'var(--desk-radius)',
                  background: isFrameless ? 'transparent' : 'var(--desk-bg-surface)',
                  // Dropping the blur while dragging avoids re-blurring a moving backdrop every frame.
                  backdropFilter: isFrameless || isDragging ? 'none' : 'var(--desk-material)',
                  WebkitBackdropFilter: isFrameless || isDragging ? 'none' : 'var(--desk-material)',
                  border:
                    store.editMode && isSelected
                      ? '2px solid var(--desk-border-active)'
                      : isFrameless
                        ? '1px solid transparent'
                        : '1px solid var(--desk-border)',
                  boxShadow: isFrameless
                    ? 'none'
                    : `${isDragging ? 'var(--desk-shadow-lifted)' : 'var(--desk-shadow)'}${isSelected ? `, ${SELECTION_GLOW}` : ''}`,
                  // Selection ring drawn outside the border box, so its thickness never reflows the widget.
                  outline: isSelected ? `${store.editMode ? 3 : 2}px solid var(--desk-accent)` : 'none',
                  outlineOffset: 1,
                  transition: isDragging
                    ? 'none'
                    : 'border-color var(--desk-duration-fast) var(--desk-ease-out), outline-color var(--desk-duration-fast) var(--desk-ease-out), box-shadow var(--desk-duration-base) var(--desk-ease-out), backdrop-filter var(--desk-duration-base) var(--desk-ease-out), -webkit-backdrop-filter var(--desk-duration-base) var(--desk-ease-out)',
                }}
              >
                {showHeader && (
                  <div
                    onPointerDown={(e) => startDrag(node, 'move', e)}
                    className="h-7 shrink-0 flex items-center justify-between px-3 gap-2 select-none"
                    style={{
                      cursor: node.locked ? 'default' : isDragging ? 'grabbing' : 'grab',
                      borderBottom: '1px solid var(--desk-separator)',
                    }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {/*
                        Traffic lights: grey while the window is "inactive" (normal use),
                        coloured and functional in Edit Mode — close / lock / frameless.
                      */}
                      <span
                        className="desk-lights shrink-0"
                        data-active={store.editMode}
                        onPointerDown={(e) => e.stopPropagation()}
                      >
                        {store.editMode ? (
                          <>
                            <button
                              className="desk-light desk-light-close"
                              title="从桌面移除"
                              aria-label="从桌面移除"
                              onClick={() => store.removeNode(node.id)}
                            />
                            <button
                              className="desk-light desk-light-min"
                              title={node.locked ? '解锁' : '锁定'}
                              aria-label={node.locked ? '解锁' : '锁定'}
                              onClick={() => store.updateNode(node.id, { locked: !node.locked })}
                            />
                            <button
                              className="desk-light desk-light-zoom"
                              title="切换无边框"
                              aria-label="切换无边框"
                              onClick={() => store.updateNode(node.id, { frameless: !node.frameless })}
                            />
                          </>
                        ) : (
                          <>
                            <span className="desk-light" />
                            <span className="desk-light" />
                            <span className="desk-light" />
                          </>
                        )}
                      </span>
                      <span className="desk-title truncate">{plugin.manifest.name}</span>
                      <span className="desk-chip shrink-0">T{plugin.manifest.tier}</span>
                    </div>

                    <div
                      className="flex items-center gap-0.5 shrink-0"
                      onPointerDown={(e) => e.stopPropagation()}
                    >
                      <button
                        title="AI 局部魔改界面"
                        onClick={() => openAgentModify(plugin.manifest.id)}
                        className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
                        style={{ color: 'var(--desk-accent)' }}
                      >
                        <Wand2 size={12} />
                      </button>
                      {!store.editMode && (
                        <button
                          title="切换无边框"
                          onClick={() => store.updateNode(node.id, { frameless: !node.frameless })}
                          className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
                        >
                          <Frame size={12} />
                        </button>
                      )}
                      {store.editMode && (
                        <>
                          <button
                            title="置顶"
                            onClick={() => store.bringToFront(node.id)}
                            className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
                          >
                            <ArrowUpToLine size={12} />
                          </button>
                          <button
                            title="重启插件"
                            onClick={() => void rpc.invoke('sandbox.restartPlugin', plugin.manifest.id)}
                            className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
                          >
                            <RotateCcw size={12} />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}

                <div className="flex-1 min-h-0 relative">
                  {plugin.manifest.tier === 2 ? (
                    <Tier2Slot
                      ref={(handle) => {
                        if (handle) tier2Refs.current.set(node.id, handle)
                        else tier2Refs.current.delete(node.id)
                      }}
                      plugin={plugin}
                      props={node.props}
                      rpc={rpc}
                      occluded={tier2Occluded}
                      rect={{ x: node.x, y: node.y, w: node.w, h: node.h }}
                      headerHeight={showHeader ? 28 : 0}
                      displayId={currentDisplay?.id}
                      shouldPreserveOnUnmount={() => store.hasVisibleNode(node.id)}
                      onAiRepair={(id) => openAgentRepair(id, plugin.lastError || '插件异常或熔断')}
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
                      onAiRepair={(id) => openAgentRepair(id, plugin.lastError || '插件异常或熔断')}
                      onRestart={(id) => void rpc.invoke('sandbox.restartPlugin', id)}
                      onDestroy={(id) => void rpc.invoke('sandbox.destroyPlugin', id)}
                    />
                  )}
                </div>
              </div>
            )
          })}

        {/*
          Resize knobs live outside the node box on purpose: a Tier 2 widget's native
          WebContentsView is layered on top of the DOM inside the node, so a handle placed
          in the bottom-right corner is visible through it but never receives the pointer.
          Hidden while dragging because the knob follows the committed rect, not the live one.
        */}
        {visibleNodes
          .filter((n) => n.visible)
          .map((node) => {
            const plugin = store.plugins.find((p) => p.manifest.id === node.pluginId)
            if (!plugin || !plugin.enabled || node.locked) return null
            const isSelected = store.selectedNodeId === node.id
            if (!(store.editMode || isSelected) || drag?.nodeId === node.id) return null
            return (
              <div
                key={`${node.id}-resize`}
                onPointerDown={(e) => startDrag(node, 'resize', e)}
                title="拖拽缩放"
                style={{
                  position: 'fixed',
                  left: node.x + node.w + 4,
                  top: node.y + node.h + 4,
                  width: 16,
                  height: 16,
                  zIndex: node.zIndex + 1,
                  pointerEvents: 'auto',
                  cursor: 'nwse-resize',
                  borderRadius: 999,
                  background: 'var(--desk-accent)',
                  boxShadow: '0 0 0 2px var(--desk-bg-surface-strong), 0 2px 6px rgba(0, 0, 0, 0.28)',
                }}
              />
            )
          })}
      </main>

      {inspectorPresence.mounted && (
        <EditInspector
          exiting={inspectorPresence.exiting}
          scene={{ ...store.scene, wallpaperProps: effectiveWallpaperProps }}
          plugins={store.plugins}
          selectedNode={selectedNode}
          selectedPlugin={selectedPlugin}
          rpc={rpc}
          displays={displays}
          onMoveNodeToDisplay={moveNodeToDisplay}
          onClose={() => store.setEditMode(false)}
          onChangeLayoutMode={(mode) => {
            // Canvas widgets have their own layout mode; the window manager's mode
            // (top bar) no longer drives them.
            if (mode === 'free' || mode === 'tiling' || mode === 'grid' || mode === 'monocle') {
              store.setLayoutMode(mode)
            }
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
          onOpenAiModify={openAgentModify}
          onRefreshPlugins={() => void store.reload()}
        />
      )}

      <PermissionModal
        request={permissionPrompt}
        exiting={permissionPresence.exiting}
        onDecision={(id, d) => void handlePermissionDecision(id, d)}
      />
      <BundleImportModal
        request={bundleImportPrompt}
        exiting={bundleImportPresence.exiting}
        onDecision={(id, d) => void handleBundleImportDecision(id, d)}
      />
      <HealthMonitor
        open={healthPresence.mounted}
        exiting={healthPresence.exiting}
        rpc={rpc}
        onClose={() => setHealthOpen(false)}
        onAiRepair={(id, err) => openAgentRepair(id, err)}
      />
      {deckState && deckState.active && deckState.phase === 'deck' && (
        <DeckHudOverlay
          deckState={deckState}
          onFocusHome={() => void rpc.invoke('wm.deckFocusHome', currentDisplay?.id ?? hashParams.displayId)}
          onNavigate={(dir) => void rpc.invoke('wm.deckNavigate', dir, currentDisplay?.id ?? hashParams.displayId)}
          onJumpToPage={(hwnd) =>
            void rpc.invoke('wm.deckJumpToPage', hwnd, currentDisplay?.id ?? hashParams.displayId)
          }
          onOpenLauncher={() => void rpc.invoke('shell.toggleOverlay', 'launcher')}
        />
      )}
      <TrialSandboxRunner rpc={rpc} />
    </div>
  )
}

const TopBarApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const slots = useShellPluginSlots(rpc)
  const hashParams = useRef(parseWindowHashParams()).current
  const [displays, setDisplays] = useState<DisplayMetrics[]>([])
  const [topbarModes, setTopbarModes] = useState<Record<string, SecondaryTopbarMode>>({})
  const [editMode, setEditMode] = useState(false)
  const [tilingActive, setTilingActive] = useState(false)
  const [themePreset, setThemePreset] = useState<ThemePresetId>('glass-dark')
  const [attachStatus, setAttachStatus] = useState<DesktopAttachStatus>({
    supported: true,
    attached: true,
    mode: 'bottom-lock',
    message: '已锁定至桌面底层',
  })
  const [activeLlm, setActiveLlm] = useState<LlmProviderConfig | null>(null)
  const [agentStatus, setAgentStatus] = useState<AgentStatusSummary | null>(null)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])

  useEffect(() => {
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => {
        if (s?.theme) {
          applyThemeToDocument(s.theme, { animate: false })
          setThemePreset(s.theme.presetId)
        }
      })
      .catch(() => undefined)
    const refreshTopBarMeta = () => {
      void rpc
        .invoke<WindowManagerState>('wm.getState')
        .then((w) => {
          if (w) setTilingActive(w.mode === 'tiling')
        })
        .catch(() => undefined)
      void rpc.invoke<DesktopAttachStatus>('os.getDesktopAttachStatus').then((s) => s && setAttachStatus(s)).catch(() => undefined)
      void rpc.invoke<LlmProviderConfig>('llm.getActiveProvider').then((p) => p && setActiveLlm(p)).catch(() => undefined)
      void rpc.invoke<AgentStatusSummary>('agent.getStatus').then((s) => s && setAgentStatus(s)).catch(() => undefined)
      void rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').then((list) => Array.isArray(list) && setPlugins(list)).catch(() => undefined)
    }
    refreshTopBarMeta()

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        applyThemeToDocument(t)
        setThemePreset(t.presetId)
      }),
      rpc.on<WindowManagerState>('wm:state', (w) => {
        if (w) setTilingActive(w.mode === 'tiling')
      }),
      rpc.on<DesktopAttachStatus>('os:desktop-layer-changed', (s) => s && setAttachStatus(s)),
      rpc.on<LlmProviderConfig>('llm:provider-changed', (p) => p && setActiveLlm(p)),
      rpc.on<AgentStatusSummary>('agent:status', (s) => s && setAgentStatus(s)),
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (list) => Array.isArray(list) && setPlugins(list)),
      rpc.on('shell:toggle-edit', () => setEditMode((v) => !v)),
      rpc.on('host:rebooted', refreshTopBarMeta),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc])

  useEffect(() => {
    const loadDisplays = () => {
      void rpc
        .invoke<DisplayMetrics[]>('os.listDisplays')
        .then((list) => {
          if (Array.isArray(list)) setDisplays(list)
        })
        .catch(() => undefined)
    }
    loadDisplays()
    const unsubs = [
      rpc.on<{
        displays?: DisplayMetrics[]
        topbarModes?: Record<string, SecondaryTopbarMode>
      }>('os:displays-changed', (ev) => {
        if (ev && Array.isArray(ev.displays)) setDisplays(ev.displays)
        else loadDisplays()
        if (ev?.topbarModes) setTopbarModes(ev.topbarModes)
        slots.refresh()
      }),
      rpc.on('config:patch-changed', () => slots.refresh()),
      rpc.on('host:rebooted', loadDisplays),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, slots.refresh])

  const brokenCount = plugins.filter((p) => p.status === 'circuit-broken' || p.status === 'error').length
  const currentDisplay = displays.length > 0
    ? (hashParams.displayId
        ? displays.find((d) => d.id === hashParams.displayId)
        : undefined) ??
      displays.find((d) => d.isPrimary) ??
      displays[0] ??
      null
    : null
  const resolvedTopbarMode: SecondaryTopbarMode | undefined =
    currentDisplay && slots.merged?.monitors
      ? resolveDisplayTopbarMode(currentDisplay, slots.merged.monitors)
      : currentDisplay && topbarModes[currentDisplay.id]
        ? topbarModes[currentDisplay.id]
        : hashParams.topbarMode
  const variant: 'full' | 'minimal' = resolvedTopbarMode === 'minimal' ? 'minimal' : 'full'
  const displayBadge = formatDisplayBadge(
    currentDisplay?.id ?? hashParams.displayId,
    displays
  )

  if (!slots.isEnabled('statusbar')) return null

  return (
    <div className="w-full h-full bg-transparent">
      <StatusBarPlugin
        editMode={editMode}
        tilingActive={tilingActive}
        themePreset={themePreset}
        attachStatus={attachStatus}
        activeLlm={activeLlm}
        agentStatus={agentStatus}
        brokenCount={brokenCount}
        pluginCount={plugins.length}
        variant={variant}
        displayBadge={displayBadge}
        onOpenLauncher={() => void rpc.invoke('shell.toggleOverlay', 'launcher')}
        onOpenSwitcher={() => void rpc.invoke('switcher.open')}
        onOpenAgent={() => void rpc.invoke('shell.toggleOverlay', 'agent')}
        onOpenAgentSettings={() =>
          void rpc.invoke('shell.toggleOverlay', 'agent', { initialTab: 'settings' })
        }
        onToggleEditMode={() => void rpc.invoke('shell.toggleEditMode')}
        onCycleTheme={() => void rpc.invoke('shell.cycleTheme')}
        onToggleAttachDesktop={() => {
          void rpc.invoke<DesktopAttachStatus>('wm.cycleDesktopLayer').then((s) => s && setAttachStatus(s))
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
  const hashParams = useRef(parseWindowHashParams()).current
  const myDisplayId = hashParams.displayId
  const [displays, setDisplays] = useState<DisplayMetrics[]>([])
  const [view, setView] = useState<'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null>(null)
  const [agentContext, setAgentContext] = useState<AgentOverlayContext | null>(null)
  const [apps, setApps] = useState<OsAppInfo[]>([])
  const [windows, setWindows] = useState<OsWindowInfo[]>([])
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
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
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const closeTimerRef = useRef<number | null>(null)
  const reducedMotion = usePrefersReducedMotion()
  const [overlayOrigin, setOverlayOrigin] = useState({ x: 0, y: 0 })
  const [panelReady, setPanelReady] = useState(true)
  const overlayRootRef = useRef<HTMLDivElement>(null)

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    closingRef.current = false
    setClosing(false)
  }, [])

  // Keep the view mounted for one exit animation. The host delays hiding the overlay
  // window by the same budget (see bootstrap.ts), so the animation is never cut off.
  const beginClose = useCallback(() => {
    if (closingRef.current) return
    closingRef.current = true
    setClosing(true)
    closeTimerRef.current = window.setTimeout(
      () => {
        closeTimerRef.current = null
        closingRef.current = false
        setView(null)
        setClosing(false)
        setAgentContext(null)
        // The host restores the full-display window once the view is gone.
        setOverlayOrigin({ x: 0, y: 0 })
      },
      reducedMotion ? 0 : MOTION_EXIT_MS
    )
  }, [reducedMotion])

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    }
  }, [])

  const closeOverlay = useCallback(() => {
    beginClose()
    void rpc.invoke('shell.toggleOverlay', null).catch(() => undefined)
  }, [beginClose, rpc])

  const applyFocusBorder = useCallback(
    (s: FocusBorderState | null | undefined) => {
      if (!s) return
      if (s.active && s.displayId && myDisplayId && s.displayId !== myDisplayId) {
        setFocusBorder({ active: false })
        return
      }
      setFocusBorder(s)
    },
    [myDisplayId]
  )

  const loadLauncherData = useCallback(() => {
    void rpc.invoke<OsAppInfo[]>('os.scanApps').then((a) => Array.isArray(a) && setApps(a)).catch(() => undefined)
    void rpc.invoke<OsWindowInfo[]>('os.listWindowsEnriched').then((w) => Array.isArray(w) && setWindows(w)).catch(() => undefined)
    void rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').then((p) => Array.isArray(p) && setPlugins(p)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => s && setWmState(s)).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then(applyFocusBorder).catch(() => undefined)
  }, [rpc, applyFocusBorder])

  const loadSwitcherData = useCallback(() => {
    void rpc.invoke<WindowSwitcherState>('switcher.getState').then((s) => s && setSwitcherState(s)).catch(() => undefined)
    void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((s) => s && setHookStatus(s)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => s && setWmState(s)).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then(applyFocusBorder).catch(() => undefined)
  }, [rpc, applyFocusBorder])

  useEffect(() => {
    const loadDisplays = () => {
      void rpc
        .invoke<DisplayMetrics[]>('os.listDisplays')
        .then((list) => {
          if (Array.isArray(list)) setDisplays(list)
        })
        .catch(() => undefined)
    }
    loadDisplays()
    const unsubs = [
      rpc.on<{ displays?: DisplayMetrics[] }>('os:displays-changed', (ev) => {
        if (ev && Array.isArray(ev.displays)) setDisplays(ev.displays)
        else loadDisplays()
      }),
      rpc.on('host:rebooted', loadDisplays),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc])

  useEffect(() => {
    void rpc.invoke<{ theme?: ThemeTokens }>('scene.load').then((s) => s?.theme && applyThemeToDocument(s.theme, { animate: false })).catch(() => undefined)
    void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((s) => s && setHookStatus(s)).catch(() => undefined)
    void rpc.invoke<TaskbarStatus>('os.getTaskbarStatus').then((s) => s && setTaskbarStatus(s)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => s && setWmState(s)).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then(applyFocusBorder).catch(() => undefined)

    // Hydrate the currently active overlay view after a late mount (e.g. lazily created
    // secondary overlay window): the host's initial overlay:view broadcast may have raced
    // ahead of this renderer's IPC subscription.
    void rpc
      .invoke<{
        view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null
        context?: AgentOverlayContext | null
        targetPluginId?: string
        displayId?: string | null
      }>('shell.getOverlayState')
      .then((res) => {
        if (!res || res.view === null) return
        if (res.displayId && myDisplayId && res.displayId !== myDisplayId) return
        cancelPendingClose()
        // Host-driven open: the host has just restored the full-display window.
        setOverlayOrigin({ x: 0, y: 0 })
        setView(res.view)
        setAgentContext(
          res.context ?? (res.targetPluginId ? { targetPluginId: res.targetPluginId, action: 'modify' } : null)
        )
        if (res.view === 'launcher' || res.view === 'launchpad') loadLauncherData()
        if (res.view === 'switcher') loadSwitcherData()
      })
      .catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => applyThemeToDocument(t)),
      rpc.on<{
        view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null
        context?: AgentOverlayContext | null
        targetPluginId?: string
        displayId?: string
      }>('overlay:view', (ev) => {
        if (ev.view !== null && ev.displayId && myDisplayId && ev.displayId !== myDisplayId) {
          // This overlay window belongs to another display: do not open, close any stale view.
          beginClose()
          return
        }
        if (ev.view === null) {
          beginClose()
          return
        }
        cancelPendingClose()
        // Host-driven open: the host has just restored the full-display window.
        setOverlayOrigin({ x: 0, y: 0 })
        setView(ev.view)
        setAgentContext(
          ev.context ?? (ev.targetPluginId ? { targetPluginId: ev.targetPluginId, action: 'modify' } : null)
        )
        if (ev.view === 'launcher' || ev.view === 'launchpad') loadLauncherData()
        if (ev.view === 'switcher') loadSwitcherData()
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
        if (!s) return
        if (s.active && s.displayId && myDisplayId && s.displayId !== myDisplayId) {
          setSnapPreview({ active: false, zones: [], hoveredIndex: -1 })
          return
        }
        setSnapPreview(s)
      }),
      rpc.on<FocusBorderState>('focus:border', (s) => {
        applyFocusBorder(s)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [
    rpc,
    loadLauncherData,
    loadSwitcherData,
    applyFocusBorder,
    beginClose,
    cancelPendingClose,
    myDisplayId,
  ])

  useEffect(() => {
    if (!view) return
    if (
      (view === 'launcher' && !slots.isEnabled('launcher')) ||
      (view === 'agent' && !slots.isEnabled('agent')) ||
      (view === 'switcher' && !slots.isEnabled('window-switcher'))
    ) {
      closeOverlay()
    }
  }, [view, slots, closeOverlay])

  // The overlay window is transparent and always on top: while it covers the whole display,
  // whatever is underneath pays for it (a video loses its hardware overlay plane). So the
  // host shrinks the window to the panel's rectangle. This root keeps the full-display
  // layout box and is shifted by the window origin, so the panel never moves on screen.
  const overlaySize = useMemo(() => {
    const mine = displays.find((d) => d.id === myDisplayId)
    return mine
      ? { w: mine.boundsDip.w, h: mine.boundsDip.h }
      : { w: window.innerWidth, h: window.innerHeight }
  }, [displays, myDisplayId])

  const isPanelViewEnabled =
    view === 'launcher'
      ? slots.isEnabled('launcher')
      : view === 'agent'
        ? slots.isEnabled('agent')
        : view === 'switcher'
          ? slots.isEnabled('window-switcher')
          : Boolean(view && view !== 'launchpad')

  useLayoutEffect(() => {
    const panel =
      view && view !== 'launchpad' && isPanelViewEnabled
        ? overlayRootRef.current?.querySelector<HTMLElement>('[data-desk-panel]')
        : null
    // Nothing is being shrunk for this view; make sure a pending report from the previous
    // one cannot leave the root hidden.
    if (!panel) {
      setPanelReady(true)
      return
    }
    let cancelled = false
    let frame = 0
    let first = true
    let lastW = panel.offsetWidth
    let lastH = panel.offsetHeight

    const report = () => {
      frame = 0
      if (cancelled) return
      // offsetLeft / offsetTop are relative to the view root, which fills the display-sized
      // box above, and ignore the entrance transform: display-relative DIP.
      const rect = { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight }
      if (rect.w <= 0 || rect.h <= 0) return
      // The first report moves the window under the panel, so hide it for that frame or two.
      if (first) setPanelReady(false)
      first = false
      void rpc
        .invoke<{ originX: number; originY: number } | null>('shell.setOverlayPanelRect', myDisplayId, rect)
        .then((res) => {
          if (cancelled) return
          if (res) setOverlayOrigin({ x: res.originX, y: res.originY })
          setPanelReady(true)
        })
        .catch(() => {
          if (!cancelled) setPanelReady(true)
        })
    }

    report()
    const observer = new ResizeObserver(() => {
      if (panel.offsetWidth === lastW && panel.offsetHeight === lastH) return
      lastW = panel.offsetWidth
      lastH = panel.offsetHeight
      if (!frame) frame = requestAnimationFrame(report)
    })
    observer.observe(panel)
    return () => {
      cancelled = true
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [view, isPanelViewEnabled, rpc, myDisplayId, overlaySize.w, overlaySize.h])

  let content: React.ReactNode = null

  if (!view) {
    if (snapPreview.active && slots.isEnabled('snap-preview')) {
      content = <SnapPreviewOverlay state={snapPreview} />
    } else if (focusBorder.active && slots.isEnabled('focus-border')) {
      content = <FocusBorderOverlay state={focusBorder} />
    }
  } else if (view === 'health') {
    content = (
      <HealthMonitor
        open={true}
        exiting={closing}
        rpc={rpc}
        onClose={closeOverlay}
        onAiRepair={(id, err) => {
          setAgentContext({ targetPluginId: id, action: 'repair', errorMessage: err })
          setView('agent')
        }}
      />
    )
  } else if (view === 'switcher') {
    if (slots.isEnabled('window-switcher')) {
      content = (
        <WindowSwitcherPlugin
          state={switcherState}
          exiting={closing}
          hookStatus={hookStatus}
          floatingHwnds={wmState?.floatingHwnds ?? []}
          displays={displays}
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
  } else if (view === 'launchpad') {
    content = (
      <LaunchpadPanel
        apps={apps}
        windows={windows}
        displays={displays}
        layoutMode={wmState?.mode}
        exiting={closing}
        onClose={closeOverlay}
        onLaunchApp={(target) => void rpc.invoke('os.launchApp', target)}
        onActivateWindow={(hwnd, wasMinimized) => {
          void rpc
            .invoke('wm.activateWindow', hwnd, {
              joinTiling: wasMinimized,
              targetDisplayId: myDisplayId,
            })
            .catch(() => rpc.invoke('os.focusWindow', hwnd))
        }}
        onCloseWindow={(hwnd) => {
          void rpc
            .invoke('os.closeWindow', hwnd)
            .then(() => {
              setTimeout(loadLauncherData, 150)
            })
            .catch(() => undefined)
        }}
        onResolveAppIcons={(targets) =>
          rpc.invoke<Record<string, string>>('os.getAppIcons', targets).catch(() => ({}))
        }
      />
    )
  } else if (view === 'launcher') {
    if (slots.isEnabled('launcher')) {
      content = (
        <LauncherPlugin
          apps={apps}
          windows={windows}
          plugins={plugins}
          exiting={closing}
          layoutMode={wmState?.mode}
          displays={displays}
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
          onOpenAgent={(promptText, autoSend) => {
            const ctx: AgentOverlayContext = promptText
              ? { initialPrompt: promptText, autoSend: Boolean(autoSend), role: 'search' }
              : { role: 'search' }
            if (wmState?.mode === 'agent-deck') {
              void rpc.invoke('shell.toggleOverlay', 'agent', ctx)
              return
            }
            setAgentContext(ctx)
            setView('agent')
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
  } else if (slots.isEnabled('agent')) {
    content = (
      <AgentPanel
        rpc={rpc}
        activeDisplayId={myDisplayId}
        initialContext={agentContext}
        exiting={closing}
        onClose={closeOverlay}
      />
    )
  }

  if (!content) return null

  return (
    <div
      ref={overlayRootRef}
      className="desk-overlay-root fixed"
      style={
        {
          left: -overlayOrigin.x,
          top: -overlayOrigin.y,
          width: overlaySize.w,
          height: overlaySize.h,
          // Makes this box the containing block for the views' `fixed inset-0` roots, so
          // their layout does not change when the window shrinks around the panel.
          transform: 'translateZ(0)',
          opacity: panelReady ? 1 : 0,
          pointerEvents: panelReady ? undefined : 'none',
          '--desk-overlay-vh': `${overlaySize.h}px`,
        } as React.CSSProperties
      }
    >
      {content}
    </div>
  )
}

const AgentHomeApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const hashParams = useRef(parseWindowHashParams()).current
  const myDisplayId = hashParams.displayId
  const [context, setContext] = useState<AgentOverlayContext | null>(null)
  const [deckState, setDeckState] = useState<DeckState>({
    displayId: myDisplayId ?? 'primary',
    active: true,
    hasHome: true,
    phase: 'home',
    pagerSide: 'right',
    peekWidthDip: 48,
    pages: [],
    activeIndex: 0,
    showDeckHud: true,
  })

  useEffect(() => {
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => s?.theme && applyThemeToDocument(s.theme, { animate: false }))
      .catch(() => undefined)
    void rpc
      .invoke<DeckState>('wm.getDeckState', myDisplayId)
      .then((ds) => ds && setDeckState(ds))
      .catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => applyThemeToDocument(t)),
      rpc.on<DeckState>('wm:deck-state', (ds) => {
        if (!ds) return
        if (myDisplayId && ds.displayId && ds.displayId !== myDisplayId) return
        setDeckState(ds)
      }),
      rpc.on<{ displayId?: string; context?: AgentOverlayContext | null }>(
        'agent-home:context',
        (ev) => {
          if (!ev?.context) return
          if (myDisplayId && ev.displayId && ev.displayId !== myDisplayId) return
          setContext({ ...ev.context })
        }
      ),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, myDisplayId])

  const enterDir = deckState.pagerSide === 'left' ? 'l' : 'r'

  return (
    <AgentHomeShell
      rpc={rpc}
      displayId={myDisplayId}
      deckState={deckState}
      initialContext={context}
      onSwitchToDeck={() => void rpc.invoke('wm.deckNavigate', enterDir, myDisplayId)}
      onFocusHome={() => void rpc.invoke('wm.deckFocusHome', myDisplayId)}
    />
  )
}

export const App: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  if (rpc.role === 'topbar') return <TopBarApp rpc={rpc} />
  if (rpc.role === 'overlay') return <OverlayApp rpc={rpc} />
  if (rpc.role === 'agent-home') return <AgentHomeApp rpc={rpc} />
  if (rpc.role === 'recovery') return <RecoveryApp rpc={rpc} />
  return <DesktopApp rpc={rpc} />
}
