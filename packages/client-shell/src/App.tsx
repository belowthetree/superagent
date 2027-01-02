import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import React from 'react'
import { Wand2, Frame, ArrowUpToLine, RotateCcw } from 'lucide-react'
import {
  I18nProvider,
  MOTION_EXIT_MS,
  useI18n,
  usePrefersReducedMotion,
  usePresence,
} from '@superagent/builtin-plugins/client/core'
import type { PluginDetailSlotRequest } from '@superagent/builtin-plugins/client/agent-home'
import {
  resolveVoiceButtonClickAction,
  useVoiceCapture,
} from '@superagent/builtin-plugins/client/voice'
import {
  detectRuntimeSystemLocale,
  filterNodesForDisplay,
  formatDisplayBadge,
  getHighestNotificationLevel,
  isSmartOverlayMode,
  resolveDisplayTopbarMode,
  resolveSystemLocale,
} from '@superagent/shared'
import type {
  AgentOverlayContext,
  AltTabHookStatus,
  AppearanceState,
  BundleImportDecision,
  BundleImportPromptRequest,
  DeckState,
  DesktopAttachStatus,
  DisplayMetrics,
  ExplorerVisibilityEvent,
  ExternalEdgeDrawerIndicator,
  FocusBorderState,
  LauncherOverlayContext,
  LlmProviderConfig,
  NotificationCenterState,
  OsAppInfo,
  OsFileInfo,
  OsWindowInfo,
  OverlayDrawerState,
  OverlayViewContext,
  PermissionDecision,
  PermissionPromptRequest,
  PluginRuntimeState,
  SceneNode,
  SecondaryTopbarMode,
  SnapPreviewState,
  SupportedLocale,
  TaskbarStatus,
  ThemePresetId,
  ThemeTokens,
  WindowManagerState,
  WindowSwitcherState,
} from '@superagent/shared'
import type { HostRpcService } from './client-kernel'
import {
  evaluateBlankDesktopPress,
  shouldCommitBlankDesktopClick,
  type BlankDesktopPressState,
} from './desktop-blank-click'
import { useCompositorStore } from './compositor/canvas-store'
import { useShellPluginSlots } from './compositor/shell-slots'
import { IframeSlot } from './compositor/iframe-slot'
import { Tier2Slot, type Tier2SlotHandle } from './compositor/tier2-slot'
import { BundleImportModal, PermissionModal } from './compositor/permission-modal'
import {
  applyAppearanceToDocument,
  applyThemeToDocument,
} from './compositor/theme-engine'
import { parseWindowHashParams } from './window-hash'

const LazyWallpaperPlugin = React.lazy(() => import('@superagent/builtin-plugins/client/wallpaper'))
const LazyStatusBarPlugin = React.lazy(() => import('@superagent/builtin-plugins/client/statusbar'))
const LazyDeckHudOverlay = React.lazy(() => import('@superagent/builtin-plugins/client/deck-hud'))
const LazyLauncherPlugin = React.lazy(() => import('@superagent/builtin-plugins/client/launcher'))
const LazyLaunchpadPanel = React.lazy(() => import('@superagent/builtin-plugins/client/launchpad'))
const LazyWindowSwitcherPlugin = React.lazy(
  () => import('@superagent/builtin-plugins/client/window-switcher')
)
const LazySnapPreviewOverlay = React.lazy(
  () => import('@superagent/builtin-plugins/client/snap-preview')
)
const LazyFocusBorderOverlay = React.lazy(
  () => import('@superagent/builtin-plugins/client/focus-border')
)
const loadFileExplorerWindowModule = () =>
  import('@superagent/builtin-plugins/client/file-explorer')
const LazyFileExplorerWindow = React.lazy(loadFileExplorerWindowModule)
const LazyAgentPanel = React.lazy(() => import('@superagent/builtin-plugins/client/agent-panel'))
const LazyAgentHomeShell = React.lazy(() => import('@superagent/builtin-plugins/client/agent-home'))
const LazyAgentSettingsPanel = React.lazy(
  () => import('@superagent/builtin-plugins/client/agent-settings')
)
const LazyEdgeDockApp = React.lazy(() =>
  import('./compositor/edge-dock-app').then((m) => ({ default: m.EdgeDockApp }))
)
const LazyParkedWindowApp = React.lazy(() =>
  import('./compositor/parked-window-app').then((m) => ({ default: m.ParkedWindowApp }))
)
const LazyTrayPopupApp = React.lazy(() =>
  import('./compositor/tray-popup-app').then((m) => ({ default: m.TrayPopupApp }))
)
const LazyOverlayDockApp = React.lazy(() =>
  import('./compositor/overlay-dock-app').then((m) => ({ default: m.OverlayDockApp }))
)
const LazyWidgetWindowApp = React.lazy(() =>
  import('./compositor/widget-window-app').then((m) => ({ default: m.WidgetWindowApp }))
)
const LazyRecoveryApp = React.lazy(() =>
  import('./recovery/RecoveryApp').then((m) => ({ default: m.RecoveryApp }))
)
const LazyEditInspector = React.lazy(() =>
  import('./compositor/edit-overlay').then((m) => ({ default: m.EditInspector }))
)
const LazyHealthMonitor = React.lazy(() =>
  import('./compositor/health-monitor').then((m) => ({ default: m.HealthMonitor }))
)
const LazyTrialSandboxRunner = React.lazy(() =>
  import('./compositor/trial-sandbox-runner').then((m) => ({ default: m.TrialSandboxRunner }))
)

const SuspenseMountProbe: React.FC<{ onMounted: () => void }> = ({ onMounted }) => {
  useLayoutEffect(() => {
    onMounted()
  }, [onMounted])
  return null
}

export interface LazyChunkErrorBoundaryProps {
  resetKey?: string
  silent?: boolean
  children: React.ReactNode
}

interface LazyChunkErrorBoundaryState {
  hasError: boolean
  message: string
}

export class LazyChunkErrorBoundary extends React.Component<
  LazyChunkErrorBoundaryProps,
  LazyChunkErrorBoundaryState
> {
  state: LazyChunkErrorBoundaryState = { hasError: false, message: '' }

  static getDerivedStateFromError(error: unknown): LazyChunkErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    }
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    console.error('[client-shell] Lazy chunk render failed:', error, info)
  }

  componentDidUpdate(prevProps: LazyChunkErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false, message: '' })
    }
  }

  private handleRetry = (): void => {
    this.setState({ hasError: false, message: '' })
  }

  render(): React.ReactNode {
    if (this.state.hasError) {
      if (this.props.silent) {
        return null
      }
      return (
        <div
          role="alert"
          className="fixed inset-0 flex items-center justify-center p-4"
          style={{ pointerEvents: 'auto' }}
        >
          <div
            className="max-w-sm rounded-[var(--desk-radius-lg)] px-4 py-3 text-xs flex flex-col gap-2 desk-modal"
          >
            <div className="font-semibold">组件加载异常 / Module failed to load</div>
            {this.state.message && (
              <div style={{ color: 'var(--desk-text-secondary)' }} className="break-words">
                {this.state.message}
              </div>
            )}
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={this.handleRetry}
                className="desk-btn desk-btn-sm desk-pressable"
              >
                重试 / Retry
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="desk-btn desk-btn-sm desk-btn-ghost desk-pressable"
              >
                刷新 / Reload
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

interface DragState {
  nodeId: string
  mode: 'move' | 'resize'
}

/**
 * 单次拖拽的可变运行时状态。不放入 React state，以免指针移动时重绘整个场景：
 * 节点通过内联 `transform` 移动，仅在释放时提交最终几何信息。
 */
interface DragRuntime {
  nodeId: string
  mode: 'move' | 'resize'
  startX: number
  startY: number
  origin: { x: number; y: number; w: number; h: number }
  headerHeight: number
  borderPx: number
  el: HTMLDivElement | null
  frame: number
  dx: number
  dy: number
}

const DRAG_MIN = { x: 8, y: 50, w: 200, h: 150 }

function useAppearanceSync(rpc: HostRpcService, opts?: { scaleRootRem?: boolean }): void {
  const scaleRootRem = opts?.scaleRootRem
  useEffect(() => {
    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then((st) => st && applyAppearanceToDocument(st, { scaleRootRem }))
      .catch(() => undefined)
    return rpc.on<AppearanceState>('appearance:changed', (st) => {
      if (st) applyAppearanceToDocument(st, { scaleRootRem })
    })
  }, [rpc, scaleRootRem])
}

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
  // 原生 Tier 2 视图不会响应 CSS transform；直接传入计算几何跳过 getBoundingClientRect() 强制同步重排。
  const slot = tier2.get(d.nodeId)
  if (slot) {
    const b = d.borderPx
    const hh = d.headerHeight
    slot.syncBounds({
      x: next.x + b,
      y: next.y + b + hh,
      width: Math.max(0, next.w - b * 2),
      height: Math.max(0, next.h - b * 2 - hh),
    })
  }
}

/**
 * 拖拽结束时将节点样式交还给 React。
 * `transform` / `will-change` 不属于 React 的 style prop，直接清空是安全的。
 * 而 `width` / `height` 属于 style prop：React 仅在值变化时才会写入属性，因此若提交时
 * 尺寸未变（移动时始终如此，点击缩放手柄时亦然），直接清空会导致节点失去尺寸。
 * 这里恢复 React 上次写入的值（即拖拽起点），再由提交更新覆盖。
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
  const { l } = useI18n()
  useAppearanceSync(rpc)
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
  const isPrimaryDesktopRef = useRef(isPrimaryDesktop)
  isPrimaryDesktopRef.current = isPrimaryDesktop
  const store = useCompositorStore(rpc, {
    isPrimaryDesktop,
    currentDisplay,
    displays,
    displayIdHint: hashParams.displayId,
  })
  const slots = useShellPluginSlots(rpc)
  const wallpaperCfg = slots.getConfig('wallpaper')
  const [attachStatus, setAttachStatus] = useState<DesktopAttachStatus>({
    supported: true,
    attached: false,
    mode: 'detached',
    message: l('未挂载至系统壁纸层', 'Not attached to system wallpaper layer'),
  })
  const [activeLlm, setActiveLlm] = useState<LlmProviderConfig | null>(null)
  const [permissionQueue, setPermissionQueue] = useState<PermissionPromptRequest[]>([])
  const [bundleImportQueue, setBundleImportQueue] = useState<BundleImportPromptRequest[]>([])
  const permissionPrompt = permissionQueue[0] ?? null
  const bundleImportPrompt = bundleImportQueue[0] ?? null
  const [healthOpen, setHealthOpen] = useState(false)
  const [overlayOpen, setOverlayOpen] = useState(false)
  const [explorerOpen, setExplorerOpen] = useState(false)
  const [deckState, setDeckState] = useState<DeckState | null>(null)
  const [activeDockDisplayId, setActiveDockDisplayId] = useState<string | null | undefined>(
    undefined
  )
  const dockVoiceEnabled = slots.isEnabled('voice')
  const dockVoice = useVoiceCapture({
    rpc: dockVoiceEnabled ? rpc : undefined,
    source: 'dock',
    ownerWindowRole: 'desktop',
    ownerDisplayId: currentDisplay?.id ?? hashParams.displayId,
    autoDeliver: true,
  })
  const [drag, setDrag] = useState<DragState | null>(null)
  const dragRef = useRef<DragRuntime | null>(null)
  const blankPressRef = useRef<BlankDesktopPressState | null>(null)
  const lastOverlayClosedAtRef = useRef<number>(0)
  const lastBlankShowDesktopAtRef = useRef<number>(0)
  const lastPointerMoveReportAtRef = useRef<number>(0)
  const nodeElsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const tier2Refs = useRef<Map<string, Tier2SlotHandle>>(new Map())

  const refreshHostMeta = useCallback(() => {
    void rpc
      .invoke<DesktopAttachStatus>('os.getDesktopAttachStatus')
      .then((s) => s && setAttachStatus(s))
      .catch(() => undefined)
    void rpc
      .invoke<LlmProviderConfig | null>('llm.getActiveProvider')
      .then((p) => setActiveLlm(p ?? null))
      .catch(() => undefined)
    void rpc
      .invoke<{ open: boolean }>('explorer.getState')
      .then((st) => st && setExplorerOpen(Boolean(st.open)))
      .catch(() => undefined)
    void rpc
      .invoke<string | null>('shell.getActiveDockDisplay')
      .then((id) => setActiveDockDisplayId(id ?? null))
      .catch(() => setActiveDockDisplayId(null))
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

  const currentDisplayId = currentDisplay?.id
  const currentDisplayIdRef = useRef<string | undefined>(currentDisplayId)
  currentDisplayIdRef.current = currentDisplayId

  useEffect(() => {
    // 通知宿主看门狗 client-shell 内核运行正常！
    rpc.sendHeartbeat()
    refreshHostMeta()

    const unsubs = [
      rpc.on<PermissionPromptRequest>('permission:prompt', (req) => {
        setPermissionQueue((prev) =>
          prev.some((item) => item.requestId === req.requestId) ? prev : [...prev, req]
        )
      }),
      rpc.on<{ requestId: string }>('permission:settled', (ev) => {
        if (!ev?.requestId) return
        setPermissionQueue((prev) => prev.filter((item) => item.requestId !== ev.requestId))
      }),
      rpc.on<BundleImportPromptRequest>('bundle-import:prompt', (req) => {
        setBundleImportQueue((prev) =>
          prev.some((item) => item.requestId === req.requestId) ? prev : [...prev, req]
        )
      }),
      rpc.on<{ requestId: string }>('bundle-import:settled', (ev) => {
        if (!ev?.requestId) return
        setBundleImportQueue((prev) => prev.filter((item) => item.requestId !== ev.requestId))
      }),
      rpc.on<LlmProviderConfig | null>('llm:provider-changed', (p) => setActiveLlm(p ?? null)),
      rpc.on<ExplorerVisibilityEvent>('explorer:visibility-changed', (ev) => {
        if (ev) setExplorerOpen(Boolean(ev.open))
      }),
      rpc.on<{ view: string | null }>('overlay:view', (ev) => {
        const open = Boolean(ev.view)
        if (!open) lastOverlayClosedAtRef.current = Date.now()
        setOverlayOpen(open)
      }),
      rpc.on<DeckState>('wm:deck-state', (ds) => {
        if (!ds) return
        const targetId = currentDisplayIdRef.current ?? hashParams.displayId
        if (targetId && ds.displayId && ds.displayId !== targetId) return
        setDeckState(ds)
      }),
      rpc.on<{ displayId: string | null }>('shell:active-dock-display', (ev) => {
        if (ev && 'displayId' in ev) setActiveDockDisplayId(ev.displayId ?? null)
      }),
      rpc.on('shell:open-health', () => {
        setHealthOpen(true)
      }),
      rpc.on('shell:cycle-theme', () => {
        if (!isPrimaryDesktopRef.current) return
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
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refreshHostMeta, hashParams.displayId, store.cycleTheme])

  useEffect(() => {
    void rpc
      .invoke<DeckState>('wm.getDeckState', currentDisplayId ?? hashParams.displayId)
      .then((ds) => ds && setDeckState(ds))
      .catch(() => undefined)
  }, [rpc, currentDisplayId, hashParams.displayId])

  // 窗口聚焦时的全局键盘兜底快捷键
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

  // 指针拖拽 / 缩放循环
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
      // 在提交前释放命令式样式：React 会在绘制前刷新该离散事件，
      // 从而让节点直接落到最终 left/top，避免闪烁。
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
    // 拖拽途中若有第二个指针按下，不能让第一个节点的内联样式变成孤立残留。
    if (dragRef.current) return
    e.stopPropagation()
    store.setSelectedNodeId(node.id)
    store.bringToFront(node.id)
    const el = nodeElsRef.current.get(node.id) ?? null
    if (el) el.style.willChange = mode === 'move' ? 'transform' : 'width, height'
    const showHeader = store.editMode || !node.frameless
    const headerHeight = showHeader ? 28 : 0
    const borderPx = store.editMode ? 2 : 1
    dragRef.current = {
      nodeId: node.id,
      mode,
      startX: e.clientX,
      startY: e.clientY,
      origin: { x: node.x, y: node.y, w: node.w, h: node.h },
      headerHeight,
      borderPx,
      el,
      frame: 0,
      dx: 0,
      dy: 0,
    }
    setDrag({ nodeId: node.id, mode })
  }

  const handleToggleAttach = async () => {
    const targetMode = attachStatus.mode === 'workerw-sibling' || attachStatus.mode === 'workerw-child' || attachStatus.mode === 'macos-desktop-level'
      ? 'bottom-lock'
      : 'workerw'
    const next = await rpc.invoke<DesktopAttachStatus>('wm.setDesktopLayerMode', targetMode)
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
    ...wallpaperCfg,
    ...store.scene.wallpaperProps,
  }
  // 浮层在退出动画期间仍会保持挂载；原生 Tier 2 视图必须等到动画结束后再恢复显示，
  // 因此遮挡状态依据 `mounted` 而非开关布尔值。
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
  const myDisplayId = currentDisplay?.id ?? hashParams.displayId ?? null
  const desktopCanvasInteractive =
    store.editMode ||
    healthPresence.mounted ||
    permissionPresence.mounted ||
    bundleImportPresence.mounted

  useEffect(() => {
    void rpc
      .invoke('shell.setDesktopCanvasInteractive', myDisplayId ?? undefined, desktopCanvasInteractive)
      .catch(() => undefined)
  }, [rpc, myDisplayId, desktopCanvasInteractive])

  const primaryDisplayId = displays.find((d) => d.isPrimary)?.id ?? displays[0]?.id ?? null
  const resolvedActiveDockDisplayId =
    activeDockDisplayId === undefined ? primaryDisplayId : activeDockDisplayId
  const dockVisible =
    displays.length <= 1 ||
    !myDisplayId ||
    !resolvedActiveDockDisplayId ||
    resolvedActiveDockDisplayId === myDisplayId

  return (
    <div
      className="relative w-full h-full overflow-hidden"
      onPointerDownCapture={() => {
        if (displays.length > 1 && myDisplayId && !dockVisible) {
          void rpc
            .invoke('shell.reportDisplayActivity', myDisplayId, 'pointer-activity')
            .catch(() => undefined)
        }
      }}
      onWheelCapture={() => {
        if (displays.length > 1 && myDisplayId && !dockVisible) {
          void rpc
            .invoke('shell.reportDisplayActivity', myDisplayId, 'pointer-activity')
            .catch(() => undefined)
        }
      }}
      onPointerMoveCapture={() => {
        if (displays.length > 1 && myDisplayId && !dockVisible) {
          const now = Date.now()
          if (now - lastPointerMoveReportAtRef.current >= 40) {
            lastPointerMoveReportAtRef.current = now
            void rpc
              .invoke('shell.reportDisplayActivity', myDisplayId, 'cursor-move')
              .catch(() => undefined)
          }
        }
      }}
      onMouseDown={(e) => {
        const activeTag = document.activeElement?.tagName
        const decision = evaluateBlankDesktopPress({
          button: e.button,
          isBlankTarget: e.target === e.currentTarget,
          isDragging: Boolean(dragRef.current),
          editMode: store.editMode,
          hasModalOrOverlay: tier2Occluded,
          now: Date.now(),
          lastOverlayClosedAt: lastOverlayClosedAtRef.current,
          inDesktopPhase: Boolean(deckState?.active && deckState.phase === 'desktop'),
          hadWidgetSelection: Boolean(store.selectedNodeId),
          hadIframeFocus: activeTag === 'IFRAME',
        })
        if (decision.shouldClearSelection) {
          store.setSelectedNodeId(null)
        }
        if (decision.shouldBlurIframe) {
          ;(document.activeElement as HTMLElement | null)?.blur?.()
        }
        blankPressRef.current = decision.trackPress
          ? {
              x: e.clientX,
              y: e.clientY,
              suppressShowDesktop: decision.suppressShowDesktop,
            }
          : null
      }}
      onClick={(e) => {
        const press = blankPressRef.current
        blankPressRef.current = null
        const now = Date.now()
        if (
          shouldCommitBlankDesktopClick(
            press,
            {
              x: e.clientX,
              y: e.clientY,
              isBlankTarget: e.target === e.currentTarget,
              isDragging: Boolean(dragRef.current),
            },
            now,
            lastBlankShowDesktopAtRef.current
          )
        ) {
          lastBlankShowDesktopAtRef.current = now
          void rpc
            .invoke('shell.showDesktop', currentDisplay?.id ?? hashParams.displayId, {
              source: 'desktop-blank',
            })
            .catch(() => undefined)
        }
      }}
    >
      {slots.isEnabled('wallpaper') && (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyWallpaperPlugin
              theme={store.scene.theme}
              editMode={store.editMode}
              style={(effectiveWallpaperProps.style as 'flat' | 'solid') ?? 'flat'}
              showGridLines={Boolean(effectiveWallpaperProps.showGridLines)}
              intensity={Number(effectiveWallpaperProps.intensity ?? 0.7)}
              motion={effectiveWallpaperProps.motion !== false}
              paused={Boolean(deckState?.active && deckState.phase !== 'desktop')}
            />
          </Suspense>
        </LazyChunkErrorBoundary>
      )}

      {/* 场景图画布挂件（TopBar 运行在独立常驻置顶的 topbarWindow 中） */}
      <main
        className="desk-desktop-canvas fixed inset-0"
        style={{ zIndex: 10, pointerEvents: 'none' }}
      >
        {visibleNodes
          .filter((n) => n.visible)
          .map((node) => {
            const plugin = store.plugins.find((p) => p.manifest.id === node.pluginId)
            if (!plugin || !plugin.enabled || plugin.manifest.mountMode === 'edge-dock') return null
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
                  // React 仅在值变化时才会写入 style 属性，因此 DOM 尺寸可能与场景数据漂移
                  // （例如命令式缩放最终停在原尺寸，或旧版本留下的脏节点）。非拖拽态下重新对齐。
                  if (dragRef.current?.nodeId !== node.id) {
                    if (el.style.width !== `${node.w}px`) el.style.width = `${node.w}px`
                    if (el.style.height !== `${node.h}px`) el.style.height = `${node.h}px`
                  }
                }}
                // 原生 Tier 2 视图无法跟随 CSS 入场动画，因此跳过该类名。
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
                  borderRadius: isFrameless ? 0 : 'var(--desk-radius-lg)',
                  background: isFrameless ? 'transparent' : 'var(--desk-bg-surface)',
                  border:
                    store.editMode && isSelected
                      ? '2px solid var(--desk-border-active)'
                      : isFrameless
                        ? '1px solid transparent'
                        : '1px solid var(--desk-border)',
                  // 画布挂件为 elevation 0（靠描边与底色差）；仅拖拽中抬起为浮层。
                  boxShadow: isFrameless || !isDragging ? 'none' : 'var(--desk-shadow-1)',
                  // 选中高亮环绘制在 border box 之外，这样粗细变化不会导致挂件重排。
                  outline: isSelected ? `${store.editMode ? 3 : 2}px solid var(--desk-accent)` : 'none',
                  outlineOffset: 1,
                  transition: isDragging
                    ? 'none'
                    : 'border-color var(--desk-duration-fast) var(--desk-ease-out), outline-color var(--desk-duration-fast) var(--desk-ease-out), box-shadow var(--desk-duration-base) var(--desk-ease-out)',
                }}
              >
                {showHeader && (
                  <div
                    onPointerDown={(e) => startDrag(node, 'move', e)}
                    className={`h-7 shrink-0 flex items-center justify-between px-3 gap-2 select-none`}
                    style={{
                      cursor: node.locked ? 'default' : isDragging ? 'grabbing' : 'grab',
                      borderBottom: '1px solid var(--desk-separator)',
                    }}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {/*
                        红黄绿控制点：始终可点击——关闭 / 锁定 / 无边框。
                      */}
                      <span
                        className="desk-lights shrink-0"
                        data-active={store.editMode || isSelected}
                        onPointerDown={(e) => e.stopPropagation()}
                        onMouseDown={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="desk-light desk-light-close"
                          title={l('从桌面移除', 'Remove from desktop')}
                          aria-label={l('从桌面移除', 'Remove from desktop')}
                          onClick={() => store.removeNode(node.id)}
                        />
                        <button
                          type="button"
                          className="desk-light desk-light-min"
                          data-on={node.locked || undefined}
                          title={node.locked ? l('解锁位置与尺寸', 'Unlock position & size') : l('锁定位置与尺寸', 'Lock position & size')}
                          aria-label={node.locked ? l('解锁', 'Unlock') : l('锁定', 'Lock')}
                          onClick={() => store.updateNode(node.id, { locked: !node.locked })}
                        />
                        <button
                          type="button"
                          className="desk-light desk-light-zoom"
                          title={node.frameless ? l('恢复窗口边框', 'Restore window border') : l('切换无边框', 'Toggle frameless')}
                          aria-label={node.frameless ? l('恢复窗口边框', 'Restore window border') : l('切换无边框', 'Toggle frameless')}
                          onClick={() => store.updateNode(node.id, { frameless: !node.frameless })}
                        />
                      </span>
                      <span className="desk-title truncate">{plugin.manifest.name}</span>
                      <span className="desk-chip shrink-0">T{plugin.manifest.tier}</span>
                    </div>

                    <div
                      className="flex items-center gap-0.5 shrink-0"
                      style={{ cursor: 'default' }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                    >
                      <button
                        title={l('AI 局部魔改界面', 'Modify widget with AI')}
                        onClick={() => openAgentModify(plugin.manifest.id)}
                        className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                        style={{ color: 'var(--desk-accent)' }}
                      >
                        <Wand2 size={12} />
                      </button>
                      {!store.editMode && (
                        <button
                          title={l('切换无边框', 'Toggle frameless')}
                          onClick={() => store.updateNode(node.id, { frameless: !node.frameless })}
                          className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                        >
                          <Frame size={12} />
                        </button>
                      )}
                      {store.editMode && (
                        <>
                          <button
                            title={l('置顶', 'Bring to front')}
                            onClick={() => store.bringToFront(node.id)}
                            className="desk-icon-btn desk-icon-btn-sm desk-pressable"
                          >
                            <ArrowUpToLine size={12} />
                          </button>
                          <button
                            title={l('重启插件', 'Restart plugin')}
                            onClick={() => void rpc.invoke('sandbox.restartPlugin', plugin.manifest.id)}
                            className="desk-icon-btn desk-icon-btn-sm desk-pressable"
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
                      onAiRepair={(id) => openAgentRepair(id, plugin.lastError || l('插件异常或熔断', 'Plugin error or circuit-broken'))}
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
                      onAiRepair={(id) => openAgentRepair(id, plugin.lastError || l('插件异常或熔断', 'Plugin error or circuit-broken'))}
                      onRestart={(id) => void rpc.invoke('sandbox.restartPlugin', id)}
                      onDestroy={(id) => void rpc.invoke('sandbox.destroyPlugin', id)}
                    />
                  )}
                </div>
              </div>
            )
          })}

        {/*
          缩放手柄有意放在节点容器外部：Tier 2 挂件的原生 WebContentsView 会叠加在
          节点内部的 DOM 之上，因此放在右下角的手柄虽然看得见，但永远收不到指针事件。
          拖拽期间隐藏手柄，因为它跟随的是已提交的矩形而非实时拖拽位置。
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
                title={l('拖拽缩放', 'Drag to resize')}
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
                  boxShadow: '0 0 0 2px var(--desk-bg-surface-strong)',
                }}
              />
            )
          })}
      </main>

      <div>
        {inspectorPresence.mounted && (
          <LazyChunkErrorBoundary silent>
            <Suspense fallback={null}>
              <LazyEditInspector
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
                // 画布挂件拥有独立的布局模式；窗口管理器（顶栏）的模式不再驱动它们。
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
              onMountPlugin={(p) => {
                if (p.manifest.mountMode === 'edge-dock') {
                  void rpc.invoke('edgeDock.open', p.manifest.id, { focus: true })
                  return
                }
                store.mountPluginOnCanvas(p.manifest)
              }}
              onOpenAiModify={openAgentModify}
              onRefreshPlugins={() => void store.reload()}
            />
            </Suspense>
          </LazyChunkErrorBoundary>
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
        {healthPresence.mounted && (
          <LazyChunkErrorBoundary silent>
            <Suspense fallback={null}>
              <LazyHealthMonitor
                open={healthPresence.mounted}
                exiting={healthPresence.exiting}
                rpc={rpc}
                onClose={() => setHealthOpen(false)}
                onAiRepair={(id, err) => openAgentRepair(id, err)}
              />
            </Suspense>
          </LazyChunkErrorBoundary>
        )}
        {deckState && deckState.active && deckState.phase === 'deck' && (
          <LazyChunkErrorBoundary silent>
            <Suspense fallback={null}>
              <LazyDeckHudOverlay
                deckState={deckState}
                dockVisible={dockVisible}
                onFocusHome={() => void rpc.invoke('wm.deckFocusHome', currentDisplay?.id ?? hashParams.displayId)}
                onNavigate={(dir) => void rpc.invoke('wm.deckNavigate', dir, currentDisplay?.id ?? hashParams.displayId)}
                onJumpToPage={(hwnd) =>
                  void rpc.invoke('wm.deckJumpToPage', hwnd, currentDisplay?.id ?? hashParams.displayId)
                }
                onOpenLauncher={() => void rpc.invoke('shell.toggleOverlay', 'launcher')}
                onToggleParkedFocus={() =>
                  void rpc.invoke('wm.deckToggleParkedFocus', currentDisplay?.id ?? hashParams.displayId)
                }
                onOpenSettings={() => void rpc.invoke('shell.openAgentSettings')}
                onToggleExplorer={() => void rpc.invoke('explorer.toggle')}
                showExplorerButton={slots.isEnabled('file-explorer')}
                explorerOpen={explorerOpen}
                onToggleTrayOverflow={() =>
                  void rpc.invoke('shell.toggleTrayPopup', { anchor: 'dock' })
                }
                voice={
                  dockVoiceEnabled && dockVoice.enabled
                    ? {
                        enabled: dockVoice.enabled,
                        phase: dockVoice.visualPhase,
                        levelRef: dockVoice.levelRef,
                        elapsedSeconds: dockVoice.elapsedSeconds,
                        errorMessage: dockVoice.errorMessage,
                        isActive: dockVoice.isActive,
                        onClick: () => {
                          const action = resolveVoiceButtonClickAction(
                            dockVoice.visualPhase,
                            dockVoice.errorCode
                          )
                          if (action === 'voice-settings') {
                            void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
                            return
                          }
                          if (action === 'mic-privacy') {
                            void rpc
                              .invoke('os.openExternal', 'ms-settings:privacy-microphone')
                              .catch(() => rpc.invoke('shell.openAgentSettings', { tab: 'voice' }))
                            return
                          }
                          dockVoice.toggle('dock')
                        },
                        onCancel: () => dockVoice.cancel({ silent: true }),
                        onContextMenu: (e) => {
                          e.preventDefault()
                          if (dockVoice.isActive) {
                            dockVoice.cancel({ silent: true })
                          } else {
                            void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
                          }
                        },
                      }
                    : undefined
                }
              />
            </Suspense>
          </LazyChunkErrorBoundary>
        )}
      </div>
      {isPrimaryDesktop && (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyTrialSandboxRunner rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )}
    </div>
  )
}

const TopBarApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const slots = useShellPluginSlots(rpc)
  const hashParams = useRef(parseWindowHashParams()).current
  const { l } = useI18n()
  const [displays, setDisplays] = useState<DisplayMetrics[]>([])
  const [topbarModes, setTopbarModes] = useState<Record<string, SecondaryTopbarMode>>({})
  const [editMode, setEditMode] = useState(false)
  const [themePreset, setThemePreset] = useState<ThemePresetId>('flat-light')
  useAppearanceSync(rpc, { scaleRootRem: false })
  const [attachStatus, setAttachStatus] = useState<DesktopAttachStatus>({
    supported: true,
    attached: true,
    mode: 'bottom-lock',
    message: l('已锁定至桌面底层', 'Locked to desktop bottom layer'),
  })
  const [activeLlm, setActiveLlm] = useState<LlmProviderConfig | null>(null)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
  const [notifState, setNotifState] = useState<NotificationCenterState | null>(null)
  const [externalDrawers, setExternalDrawers] = useState<ExternalEdgeDrawerIndicator[]>([])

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
      void rpc.invoke<DesktopAttachStatus>('os.getDesktopAttachStatus').then((s) => s && setAttachStatus(s)).catch(() => undefined)
      void rpc.invoke<LlmProviderConfig | null>('llm.getActiveProvider').then((p) => setActiveLlm(p ?? null)).catch(() => undefined)
      void rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').then((list) => Array.isArray(list) && setPlugins(list)).catch(() => undefined)
    }
    refreshTopBarMeta()

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        applyThemeToDocument(t)
        setThemePreset(t.presetId)
      }),
      rpc.on<DesktopAttachStatus>('os:desktop-layer-changed', (s) => s && setAttachStatus(s)),
      rpc.on<LlmProviderConfig | null>('llm:provider-changed', (p) => setActiveLlm(p ?? null)),
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (list) => Array.isArray(list) && setPlugins(list)),
      rpc.on<{ displayId?: string } | undefined>('shell:toggle-edit', (ev) => {
        if (ev?.displayId && hashParams.displayId && ev.displayId !== hashParams.displayId) {
          setEditMode(false)
          return
        }
        setEditMode((v) => !v)
      }),
      rpc.on('host:rebooted', refreshTopBarMeta),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, hashParams.displayId])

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
  const isPrimaryTopbar = variant === 'full' && (!currentDisplay || currentDisplay.isPrimary)
  const displayBadge = formatDisplayBadge(
    currentDisplay?.id ?? hashParams.displayId,
    displays
  )
  const currentDisplayId = currentDisplay?.id ?? hashParams.displayId

  useEffect(() => {
    let alive = true
    const load = () => {
      void rpc
        .invoke<ExternalEdgeDrawerIndicator[]>('shell.getExternalEdgeDrawers', currentDisplayId)
        .then((list) => {
          if (alive && Array.isArray(list)) setExternalDrawers(list)
        })
        .catch(() => undefined)
    }
    load()
    const unsubs = [
      rpc.on<{ byDisplay?: Record<string, ExternalEdgeDrawerIndicator[]> }>(
        'shell:external-edge-drawers',
        (ev) => {
          if (!alive) return
          const next = currentDisplayId
            ? (ev?.byDisplay?.[currentDisplayId] ?? [])
            : Object.values(ev?.byDisplay ?? {}).flat()
          setExternalDrawers(next)
        }
      ),
      rpc.on('host:rebooted', load),
    ]
    return () => {
      alive = false
      for (const u of unsubs) u()
    }
  }, [rpc, currentDisplayId])

  useEffect(() => {
    if (!isPrimaryTopbar) {
      setNotifState(null)
      return
    }
    let alive = true
    const load = () => {
      void rpc
        .invoke<NotificationCenterState>('notifications.getState')
        .then((st) => {
          if (alive && st) setNotifState(st)
        })
        .catch(() => undefined)
    }
    load()
    const unsubs = [
      rpc.on<NotificationCenterState>('notifications:state', (st) => {
        if (alive && st) setNotifState(st)
      }),
      rpc.on('host:rebooted', load),
    ]
    return () => {
      alive = false
      for (const u of unsubs) u()
    }
  }, [rpc, isPrimaryTopbar])

  const notificationHighestLevel = useMemo(
    () => (notifState ? getHighestNotificationLevel(notifState.active) : 'info'),
    [notifState]
  )

  if (!slots.isEnabled('statusbar')) return null

  return (
    <div className="w-full h-full bg-transparent">
      <LazyChunkErrorBoundary silent>
        <Suspense fallback={null}>
          <LazyStatusBarPlugin
          editMode={editMode}
          themePreset={themePreset}
          attachStatus={attachStatus}
          activeLlm={activeLlm}
          brokenCount={brokenCount}
          pluginCount={plugins.length}
          variant={variant}
          displayBadge={displayBadge}
          externalDrawers={externalDrawers}
          notificationUnreadCount={isPrimaryTopbar ? (notifState?.unreadCount ?? 0) : 0}
          notificationPersistentCount={isPrimaryTopbar ? (notifState?.persistentCount ?? 0) : 0}
          notificationHighestLevel={notificationHighestLevel}
          onToggleNotifications={
            isPrimaryTopbar ? () => void rpc.invoke('notifications.toggleDrawer') : undefined
          }
          onOpenLauncher={() => void rpc.invoke('shell.toggleOverlay', 'launcher')}
          onToggleEditMode={() =>
            void rpc.invoke('shell.toggleEditMode', currentDisplay?.id ?? hashParams.displayId)
          }
          onCycleTheme={() => void rpc.invoke('shell.cycleTheme')}
          onToggleAttachDesktop={() => {
            void rpc.invoke<DesktopAttachStatus>('wm.cycleDesktopLayer').then((s) => s && setAttachStatus(s))
          }}
          onOpenSystemSettings={() => void rpc.invoke('os.launchApp', 'ms-settings:')}
          onShowDesktop={() =>
            void rpc.invoke('shell.showDesktop', currentDisplay?.id ?? hashParams.displayId)
          }
          onOpenHealth={() => void rpc.invoke('shell.openHealth')}
          onRebootHost={() => void rpc.invoke('shell.rebootHost')}
          onQuit={() => void rpc.invoke('shell.quit')}
        />
        </Suspense>
      </LazyChunkErrorBoundary>
    </div>
  )
}

export function shouldOverlayHostSystemModals(
  mode?: string | null,
  isPrimaryDisplay = true
): boolean {
  return isPrimaryDisplay && isSmartOverlayMode(mode)
}

const OverlayApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  useAppearanceSync(rpc)
  const slots = useShellPluginSlots(rpc)
  const hashParams = useRef(parseWindowHashParams()).current
  const myDisplayId = hashParams.displayId
  const [displays, setDisplays] = useState<DisplayMetrics[]>([])
  const [view, setView] = useState<'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null>(null)
  const [agentContext, setAgentContext] = useState<AgentOverlayContext | null>(null)
  const [launcherContext, setLauncherContext] = useState<LauncherOverlayContext | null>(null)
  const [launchpadVoiceQuery, setLaunchpadVoiceQuery] = useState<{ text: string; nonce: number } | null>(null)
  const launchpadVoiceNonceRef = useRef(0)
  const launchpadVoiceEnabled = view === 'launchpad' && slots.isEnabled('voice')
  const launchpadVoice = useVoiceCapture({
    rpc: launchpadVoiceEnabled ? rpc : undefined,
    source: 'launchpad-dock',
    ownerWindowRole: 'overlay',
    ownerDisplayId: myDisplayId,
    autoDeliver: false,
    onTranscript: (text) => {
      setLaunchpadVoiceQuery({ text, nonce: ++launchpadVoiceNonceRef.current })
    },
  })
  const launchpadVoiceRef = useRef(launchpadVoice)
  launchpadVoiceRef.current = launchpadVoice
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
  const [overlayModeActive, setOverlayModeActive] = useState(false)
  const [permissionQueue, setPermissionQueue] = useState<PermissionPromptRequest[]>([])
  const [bundleImportQueue, setBundleImportQueue] = useState<BundleImportPromptRequest[]>([])
  const permissionPrompt = permissionQueue[0] ?? null
  const bundleImportPrompt = bundleImportQueue[0] ?? null
  const [deckState, setDeckState] = useState<DeckState | null>(null)
  const [explorerOpen, setExplorerOpen] = useState(false)
  const [snapPreview, setSnapPreview] = useState<SnapPreviewState>({
    active: false,
    zones: [],
    hoveredIndex: -1,
  })
  const [focusBorder, setFocusBorder] = useState<FocusBorderState>({ active: false })
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const closeTimerRef = useRef<number | null>(null)
  const suppressFocusRestoreOnCloseRef = useRef(false)
  const reducedMotion = usePrefersReducedMotion()
  const [overlayOrigin, setOverlayOrigin] = useState({ x: 0, y: 0 })
  const [panelReady, setPanelReady] = useState(true)
  const [panelMountTick, setPanelMountTick] = useState(0)
  const overlayRootRef = useRef<HTMLDivElement>(null)
  const handleSuspenseMounted = useCallback(() => {
    setPanelMountTick((n) => n + 1)
  }, [])

  const cancelPendingClose = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    suppressFocusRestoreOnCloseRef.current = false
    closingRef.current = false
    setClosing(false)
  }, [])

  // 让视图在退出动画期间保持挂载。宿主会按相同的时长延迟隐藏 overlay 窗口
  // （见 bootstrap.ts），因此动画不会被截断。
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
        setLauncherContext(null)
        // 视图销毁后，宿主会将窗口恢复至全屏显示。
        setOverlayOrigin({ x: 0, y: 0 })
      },
      reducedMotion ? 0 : MOTION_EXIT_MS
    )
  }, [reducedMotion])

  useEffect(() => {
    if ((closing || view !== 'launchpad') && launchpadVoiceRef.current.isActive) {
      launchpadVoiceRef.current.cancel({ silent: true })
    }
  }, [closing, view])

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    }
  }, [])

  const closeOverlay = useCallback(() => {
    const restoreFocus = !suppressFocusRestoreOnCloseRef.current
    suppressFocusRestoreOnCloseRef.current = false
    beginClose()
    void rpc
      .invoke(
        'shell.toggleOverlay',
        null,
        undefined,
        restoreFocus ? undefined : { restoreFocus: false }
      )
      .catch(() => undefined)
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
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => {
      if (s) {
        setWmState(s)
        setOverlayModeActive(isSmartOverlayMode(s.mode))
      }
    }).catch(() => undefined)
    void rpc.invoke<OverlayDrawerState>('overlayDrawer.getState').then((st) => {
      if (st?.active) setOverlayModeActive(true)
    }).catch(() => undefined)
    void rpc.invoke<DeckState>('wm.getDeckState', myDisplayId).then((ds) => ds && setDeckState(ds)).catch(() => undefined)
    void rpc.invoke<{ open: boolean }>('explorer.getState').then((st) => st && setExplorerOpen(Boolean(st.open))).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then(applyFocusBorder).catch(() => undefined)
  }, [rpc, applyFocusBorder, myDisplayId])

  const handleResolveAppIcons = useCallback(
    (targets: string[]) =>
      rpc.invoke<Record<string, string>>('os.getAppIcons', targets).catch(() => ({})),
    [rpc]
  )

  const loadSwitcherData = useCallback(() => {
    void rpc.invoke<WindowSwitcherState>('switcher.getState').then((s) => s && setSwitcherState(s)).catch(() => undefined)
    void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((s) => s && setHookStatus(s)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => {
      if (s) {
        setWmState(s)
        setOverlayModeActive(isSmartOverlayMode(s.mode))
      }
    }).catch(() => undefined)
    void rpc.invoke<OverlayDrawerState>('overlayDrawer.getState').then((st) => {
      if (st?.active) setOverlayModeActive(true)
    }).catch(() => undefined)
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
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => s?.theme && applyThemeToDocument(s.theme, { animate: false }))
      .catch(() => undefined)
    void rpc.invoke<AltTabHookStatus>('os.getAltTabHookStatus').then((s) => s && setHookStatus(s)).catch(() => undefined)
    void rpc.invoke<TaskbarStatus>('os.getTaskbarStatus').then((s) => s && setTaskbarStatus(s)).catch(() => undefined)
    void rpc.invoke<WindowManagerState>('wm.getState').then((s) => {
      if (s) {
        setWmState(s)
        setOverlayModeActive(isSmartOverlayMode(s.mode))
      }
    }).catch(() => undefined)
    void rpc.invoke<OverlayDrawerState>('overlayDrawer.getState').then((st) => {
      if (st?.active) setOverlayModeActive(true)
    }).catch(() => undefined)
    void rpc.invoke<DeckState>('wm.getDeckState', myDisplayId).then((ds) => ds && setDeckState(ds)).catch(() => undefined)
    void rpc.invoke<{ open: boolean }>('explorer.getState').then((st) => st && setExplorerOpen(Boolean(st.open))).catch(() => undefined)
    void rpc.invoke<FocusBorderState>('wm.getFocusBorder').then(applyFocusBorder).catch(() => undefined)

    // 在延迟挂载（例如按需创建的副屏 overlay 窗口）后恢复当前激活的浮层视图：
    // 宿主发出的初始 overlay:view 广播可能早于本渲染进程的 IPC 订阅到达。
    void rpc
      .invoke<{
        view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null
        context?: OverlayViewContext | null
        targetPluginId?: string
        displayId?: string | null
      }>('shell.getOverlayState')
      .then((res) => {
        if (!res || res.view === null) return
        if (res.displayId && myDisplayId && res.displayId !== myDisplayId) return
        cancelPendingClose()
        // 宿主驱动打开：宿主刚刚将窗口恢复至全屏尺寸。
        setOverlayOrigin({ x: 0, y: 0 })
        setView(res.view)
        if (res.view === 'launcher') {
          setLauncherContext((res.context as LauncherOverlayContext | null) ?? null)
          setAgentContext(null)
        } else if (res.view === 'agent') {
          setAgentContext(
            (res.context as AgentOverlayContext | null) ??
              (res.targetPluginId ? { targetPluginId: res.targetPluginId, action: 'modify' } : null)
          )
          setLauncherContext(null)
        } else {
          setLauncherContext(null)
          setAgentContext(null)
        }
        if (res.view === 'launcher' || res.view === 'launchpad') loadLauncherData()
        if (res.view === 'switcher') loadSwitcherData()
      })
      .catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => applyThemeToDocument(t)),
      rpc.on<{
        view: 'launcher' | 'launchpad' | 'agent' | 'switcher' | 'health' | null
        context?: OverlayViewContext | null
        targetPluginId?: string
        displayId?: string
      }>('overlay:view', (ev) => {
        if (ev.view !== null && ev.displayId && myDisplayId && ev.displayId !== myDisplayId) {
          // 该 overlay 窗口属于另一块显示器：不要打开，并关闭残留视图。
          beginClose()
          return
        }
        if (ev.view === null) {
          beginClose()
          return
        }
        cancelPendingClose()
        // 宿主驱动打开：宿主刚刚将窗口恢复至全屏尺寸。
        setOverlayOrigin({ x: 0, y: 0 })
        setView(ev.view)
        if (ev.view === 'launcher') {
          setLauncherContext((ev.context as LauncherOverlayContext | null) ?? null)
          setAgentContext(null)
        } else if (ev.view === 'agent') {
          setAgentContext(
            (ev.context as AgentOverlayContext | null) ??
              (ev.targetPluginId ? { targetPluginId: ev.targetPluginId, action: 'modify' } : null)
          )
          setLauncherContext(null)
        } else {
          setLauncherContext(null)
          setAgentContext(null)
        }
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
        if (s) {
          setWmState(s)
          setOverlayModeActive(isSmartOverlayMode(s.mode))
        }
      }),
      rpc.on<string>('shell:set-layout-mode', (mode) => {
        if (typeof mode === 'string') {
          setOverlayModeActive(isSmartOverlayMode(mode))
        }
      }),
      rpc.on<OverlayDrawerState>('overlayDrawer:state', (st) => {
        if (st) setOverlayModeActive(Boolean(st.active))
      }),
      rpc.on<DeckState>('wm:deck-state', (ds) => {
        if (!ds) return
        if (myDisplayId && ds.displayId && ds.displayId !== myDisplayId) return
        setDeckState(ds)
      }),
      rpc.on<ExplorerVisibilityEvent>('explorer:visibility-changed', (ev) => {
        if (ev) setExplorerOpen(Boolean(ev.open))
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

  // overlay 窗口透明且始终置顶：当它覆盖整个显示器时，下方内容都要为此付出性能代价
  // （例如视频会丢失硬件叠加层）。因此宿主会把窗口收缩到面板矩形范围。本根节点仍保持
  // 全屏尺寸布局盒并按窗口原点偏移，从而确保面板在屏幕上的位置不动。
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

  const mineDisplay = displays.find((d) => d.id === myDisplayId)
  const isPrimaryDisplay = mineDisplay
    ? mineDisplay.isPrimary
    : !myDisplayId || myDisplayId === 'primary'
  const hostsSystemModals = shouldOverlayHostSystemModals(
    overlayModeActive ? 'smart-overlay' : wmState?.mode,
    isPrimaryDisplay
  )
  const permissionPresence = usePresence(hostsSystemModals && Boolean(permissionPrompt))
  const bundleImportPresence = usePresence(hostsSystemModals && Boolean(bundleImportPrompt))
  const hasSystemModal =
    hostsSystemModals && (permissionPresence.mounted || bundleImportPresence.mounted)

  useEffect(() => {
    if (!hostsSystemModals) {
      setPermissionQueue([])
      setBundleImportQueue([])
      return
    }
    const hydratePending = () => {
      void rpc
        .invoke<{
          permissions: PermissionPromptRequest[]
          bundleImports: BundleImportPromptRequest[]
        }>('sandbox.getPendingModalPrompts')
        .then((res) => {
          if (!res) return
          if (Array.isArray(res.permissions)) {
            setPermissionQueue((prev) => {
              const seen = new Set(prev.map((item) => item.requestId))
              const merged = [...prev]
              for (const req of res.permissions) {
                if (!seen.has(req.requestId)) {
                  seen.add(req.requestId)
                  merged.push(req)
                }
              }
              return merged
            })
          }
          if (Array.isArray(res.bundleImports)) {
            setBundleImportQueue((prev) => {
              const seen = new Set(prev.map((item) => item.requestId))
              const merged = [...prev]
              for (const req of res.bundleImports) {
                if (!seen.has(req.requestId)) {
                  seen.add(req.requestId)
                  merged.push(req)
                }
              }
              return merged
            })
          }
        })
        .catch(() => undefined)
    }
    hydratePending()
    const unsubs = [
      rpc.on<PermissionPromptRequest>('permission:prompt', (req) => {
        setPermissionQueue((prev) =>
          prev.some((item) => item.requestId === req.requestId) ? prev : [...prev, req]
        )
      }),
      rpc.on<{ requestId: string }>('permission:settled', (ev) => {
        if (!ev?.requestId) return
        setPermissionQueue((prev) => prev.filter((item) => item.requestId !== ev.requestId))
      }),
      rpc.on<BundleImportPromptRequest>('bundle-import:prompt', (req) => {
        setBundleImportQueue((prev) =>
          prev.some((item) => item.requestId === req.requestId) ? prev : [...prev, req]
        )
      }),
      rpc.on<{ requestId: string }>('bundle-import:settled', (ev) => {
        if (!ev?.requestId) return
        setBundleImportQueue((prev) => prev.filter((item) => item.requestId !== ev.requestId))
      }),
      rpc.on('host:rebooted', hydratePending),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, hostsSystemModals])

  const handlePermissionDecision = useCallback(
    async (requestId: string, decision: PermissionDecision) => {
      setPermissionQueue((prev) => prev.filter((item) => item.requestId !== requestId))
      await rpc.invoke('permission.respond', requestId, decision).catch(() => undefined)
    },
    [rpc]
  )

  const handleBundleImportDecision = useCallback(
    async (requestId: string, decision: BundleImportDecision) => {
      setBundleImportQueue((prev) => prev.filter((item) => item.requestId !== requestId))
      await rpc.invoke('bundleImport.respond', requestId, decision).catch(() => undefined)
    },
    [rpc]
  )

  useLayoutEffect(() => {
    const needsPanelShrink =
      hasSystemModal || Boolean(view && view !== 'launchpad' && isPanelViewEnabled)
    const panel = needsPanelShrink
      ? overlayRootRef.current?.querySelector<HTMLElement>('[data-desk-panel]')
      : null
    // 当前视图不需要收缩窗口；确保上一视图尚未完成的汇报不会把根节点一直隐藏。
    if (!panel) {
      if (!needsPanelShrink) {
        setPanelReady(true)
      }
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
      // offsetLeft / offsetTop 相对于填充整个显示器尺寸盒子的视图根节点，
      // 且忽略入场 transform：结果为显示器相对 DIP 坐标。
      const rect = { x: panel.offsetLeft, y: panel.offsetTop, w: panel.offsetWidth, h: panel.offsetHeight }
      if (rect.w <= 0 || rect.h <= 0) return
      // 首次汇报会把窗口移动到面板下方，因此先隐藏一两帧避免跳动。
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
  }, [view, hasSystemModal, isPanelViewEnabled, panelMountTick, rpc, myDisplayId, overlaySize.w, overlaySize.h])

  let content: React.ReactNode = null

  if (!view) {
    if (snapPreview.active && slots.isEnabled('snap-preview')) {
      content = <LazySnapPreviewOverlay state={snapPreview} />
    } else if (focusBorder.active && slots.isEnabled('focus-border')) {
      content = <LazyFocusBorderOverlay state={focusBorder} />
    }
  } else if (view === 'health') {
    content = (
      <LazyHealthMonitor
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
        <LazyWindowSwitcherPlugin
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
      <LazyLaunchpadPanel
        apps={apps}
        windows={windows}
        displays={displays}
        layoutMode={wmState?.mode}
        exiting={closing}
        deckState={deckState}
        onClose={closeOverlay}
        onLaunchApp={(target) => {
          suppressFocusRestoreOnCloseRef.current = true
          void rpc.invoke('os.launchApp', target)
        }}
        onActivateWindow={(hwnd, wasMinimized) => {
          suppressFocusRestoreOnCloseRef.current = true
          if (wmState?.mode === 'smart-overlay') {
            if (wasMinimized) {
              void rpc.invoke('os.restoreWindow', hwnd).catch(() => undefined)
            }
            void rpc.invoke('os.focusWindow', hwnd).catch(() => undefined)
            return
          }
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
        onResolveAppIcons={handleResolveAppIcons}
        onFocusHome={() => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          if (wmState?.mode === 'smart-overlay') {
            void rpc.invoke('overlayDrawer.setPhase', 'home', { focus: true })
            return
          }
          void rpc.invoke('wm.deckFocusHome', myDisplayId)
        }}
        onNavigate={(dir) => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          void rpc.invoke('wm.deckNavigate', dir, myDisplayId)
        }}
        onJumpToPage={(hwnd) => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          void rpc.invoke('wm.deckJumpToPage', hwnd, myDisplayId)
        }}
        onToggleParkedFocus={() => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          void rpc.invoke('wm.deckToggleParkedFocus', myDisplayId)
        }}
        onOpenSettings={() => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          void rpc.invoke('shell.openAgentSettings')
        }}
        onToggleExplorer={() => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          void rpc.invoke('explorer.toggle')
        }}
        showExplorerButton={slots.isEnabled('file-explorer')}
        explorerOpen={explorerOpen}
        onToggleTrayOverflow={() => {
          suppressFocusRestoreOnCloseRef.current = true
          closeOverlay()
          void rpc.invoke('shell.toggleTrayPopup', { anchor: 'dock' })
        }}
        voiceQuery={launchpadVoiceQuery}
        voice={
          slots.isEnabled('voice') && launchpadVoice.enabled
            ? {
                enabled: launchpadVoice.enabled,
                phase: launchpadVoice.visualPhase,
                levelRef: launchpadVoice.levelRef,
                elapsedSeconds: launchpadVoice.elapsedSeconds,
                errorMessage: launchpadVoice.errorMessage,
                isActive: launchpadVoice.isActive,
                onClick: () => {
                  const action = resolveVoiceButtonClickAction(
                    launchpadVoice.visualPhase,
                    launchpadVoice.errorCode
                  )
                  if (action === 'voice-settings') {
                    suppressFocusRestoreOnCloseRef.current = true
                    closeOverlay()
                    void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
                    return
                  }
                  if (action === 'mic-privacy') {
                    suppressFocusRestoreOnCloseRef.current = true
                    closeOverlay()
                    void rpc
                      .invoke('os.openExternal', 'ms-settings:privacy-microphone')
                      .catch(() => rpc.invoke('shell.openAgentSettings', { tab: 'voice' }))
                    return
                  }
                  launchpadVoice.toggle('launchpad-dock')
                },
                onCancel: () => launchpadVoice.cancel({ silent: true }),
                onContextMenu: (e) => {
                  e.preventDefault()
                  if (launchpadVoice.isActive) {
                    launchpadVoice.cancel({ silent: true })
                  } else {
                    suppressFocusRestoreOnCloseRef.current = true
                    closeOverlay()
                    void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
                  }
                },
              }
            : undefined
        }
      />
    )
  } else if (view === 'launcher') {
    if (slots.isEnabled('launcher')) {
      content = (
        <LazyLauncherPlugin
          apps={apps}
          windows={windows}
          plugins={plugins}
          exiting={closing}
          layoutMode={wmState?.mode}
          displays={displays}
          initialContext={launcherContext}
          voiceRpc={slots.isEnabled('voice') ? rpc : undefined}
          displayId={myDisplayId}
          onOpenVoiceSettings={() => {
            suppressFocusRestoreOnCloseRef.current = true
            closeOverlay()
            void rpc.invoke('shell.openAgentSettings', { tab: 'voice' })
          }}
          onOpenMicPrivacy={() => {
            suppressFocusRestoreOnCloseRef.current = true
            closeOverlay()
            void rpc
              .invoke('os.openExternal', 'ms-settings:privacy-microphone')
              .catch(() => rpc.invoke('shell.openAgentSettings', { tab: 'voice' }))
          }}
          onClose={closeOverlay}
          onLaunchApp={(target) => {
            suppressFocusRestoreOnCloseRef.current = true
            void rpc.invoke('os.launchApp', target)
          }}
          onFocusWindow={(hwnd) => {
            suppressFocusRestoreOnCloseRef.current = true
            void rpc.invoke('os.focusWindow', hwnd)
          }}
          onSearchFiles={(q) => rpc.invoke<OsFileInfo[]>('os.searchFiles', q).catch(() => [])}
          onOpenPath={(p) => {
            suppressFocusRestoreOnCloseRef.current = true
            void rpc.invoke('os.openPath', p)
          }}
          onOpenExternal={(u) => {
            suppressFocusRestoreOnCloseRef.current = true
            void rpc.invoke('os.openExternal', u)
          }}
          onCopyText={(t) => void rpc.invoke('os.writeClipboard', t)}
          onResolveAppIcons={handleResolveAppIcons}
          onOpenAgent={(promptText, autoSend) => {
            const ctx: AgentOverlayContext = promptText
              ? { initialPrompt: promptText, autoSend: Boolean(autoSend), role: 'search' }
              : { role: 'search' }
            if (wmState?.mode === 'agent-deck' || wmState?.mode === 'smart-overlay') {
              void rpc.invoke('shell.toggleOverlay', 'agent', ctx)
              return
            }
            setAgentContext(ctx)
            setView('agent')
          }}
          onToggleExplorer={
            slots.isEnabled('file-explorer')
              ? () => {
                  suppressFocusRestoreOnCloseRef.current = true
                  void rpc.invoke('explorer.toggle')
                }
              : undefined
          }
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
            void rpc.invoke('shell.openHealth')
          }}
          onAttachToggle={() => {
            void rpc.invoke<DesktopAttachStatus>('wm.cycleDesktopLayer')
          }}
          onShowDesktop={() => {
            suppressFocusRestoreOnCloseRef.current = true
            void rpc.invoke('shell.showDesktop')
          }}
          onToggleSplit={
            wmState?.mode === 'tiling' ? () => void rpc.invoke('wm.toggleSplit') : undefined
          }
          onToggleActiveFloating={
            wmState?.mode === 'tiling'
              ? () => void rpc.invoke('wm.toggleActiveFloating')
              : undefined
          }
          taskbarStatus={taskbarStatus}
          onSetTaskbarMode={(mode) => {
            void rpc.invoke<TaskbarStatus>('os.setTaskbarMode', mode).then((s) => s && setTaskbarStatus(s))
          }}
          onOpenRouterViewer={() => {
            suppressFocusRestoreOnCloseRef.current = true
            closeOverlay()
            void rpc.invoke('overlayDrawer.toggle', 'router-viewer')
          }}
          onOpenSettings={() => {
            suppressFocusRestoreOnCloseRef.current = true
            closeOverlay()
            void rpc.invoke('shell.openAgentSettings', { tab: 'deck' })
          }}
          onToggleTheme={() => {
            void rpc
              .invoke<AppearanceState>('shell.getAppearance')
              .then((st) =>
                rpc.invoke('shell.setAppearance', {
                  themeMode: st?.effectiveTheme === 'dark' ? 'light' : 'dark',
                })
              )
              .catch(() => undefined)
          }}
          onSwitchToAgentDeck={() => {
            suppressFocusRestoreOnCloseRef.current = true
            closeOverlay()
            void rpc.invoke('wm.setMode', 'agent-deck')
          }}
        />
      )
    }
  } else if (slots.isEnabled('agent')) {
    content = (
      <LazyAgentPanel
        rpc={rpc}
        activeDisplayId={myDisplayId}
        initialContext={agentContext}
        exiting={closing}
        onClose={closeOverlay}
      />
    )
  }

  if (!content && !hasSystemModal) return null

  const suspenseProbeKey = `${view ?? 'passive'}:${hasSystemModal}:${snapPreview.active}:${focusBorder.active}`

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
          // 使本容器成为各视图 `fixed inset-0` 根节点的包含块，
          // 这样当窗口收缩贴合面板时，视图内部布局不会发生变化。
          transform: 'translateZ(0)',
          opacity: panelReady ? 1 : 0,
          pointerEvents: panelReady ? undefined : 'none',
          '--desk-overlay-vh': `${overlaySize.h}px`,
        } as React.CSSProperties
      }
    >
      <LazyChunkErrorBoundary resetKey={suspenseProbeKey} silent={!view}>
        <Suspense fallback={null}>
          {content}
          {hostsSystemModals && (
            <>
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
            </>
          )}
          <SuspenseMountProbe key={suspenseProbeKey} onMounted={handleSuspenseMounted} />
        </Suspense>
      </LazyChunkErrorBoundary>
    </div>
  )
}

const AgentHomeApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const { l } = useI18n()
  const hashParams = useRef(parseWindowHashParams()).current
  const myDisplayId = hashParams.displayId
  const reducedMotion = usePrefersReducedMotion()
  useAppearanceSync(rpc)
  const [context, setContext] = useState<AgentOverlayContext | null>(null)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
  const [pluginsLoaded, setPluginsLoaded] = useState(false)
  const [themeTokens, setThemeTokens] = useState<ThemeTokens | null>(null)
  const [overlayDrawerState, setOverlayDrawerState] = useState<OverlayDrawerState | null>(null)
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
    deckHudSize: 48,
  })

  useEffect(() => {
    // §6.2 无 #desktop 时由 AgentHomeApp 协同上报心跳，防止看门狗误回滚。
    rpc.sendHeartbeat()
    void rpc
      .invoke<OverlayDrawerState>('overlayDrawer.getState')
      .then((st) => st && setOverlayDrawerState(st))
      .catch(() => undefined)
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => {
        if (!s?.theme) return
        const resolved = s.theme
        setThemeTokens(resolved)
        applyThemeToDocument(resolved, { animate: false })
      })
      .catch(() => undefined)
    void rpc
      .invoke<PluginRuntimeState[]>('sandbox.listPlugins')
      .then((list) => {
        if (Array.isArray(list)) setPlugins(list)
      })
      .catch(() => undefined)
      .finally(() => setPluginsLoaded(true))
    void rpc
      .invoke<DeckState>('wm.getDeckState', myDisplayId)
      .then((ds) => {
        if (!ds) return
        setDeckState((prev) => ({
          ...ds,
          workAreaDip: ds.workAreaDip ?? prev.workAreaDip,
          windowOriginX: ds.windowOriginX ?? prev.windowOriginX,
        }))
      })
      .catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        const resolved = t
        setThemeTokens(resolved)
        applyThemeToDocument(resolved)
      }),
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (list) => {
        if (Array.isArray(list)) setPlugins(list)
        setPluginsLoaded(true)
      }),
      rpc.on<DeckState>('wm:deck-state', (ds) => {
        if (!ds) return
        if (myDisplayId && ds.displayId && ds.displayId !== myDisplayId) return
        setDeckState((prev) => ({
          ...ds,
          workAreaDip: ds.workAreaDip ?? prev.workAreaDip,
          windowOriginX: ds.windowOriginX ?? prev.windowOriginX,
        }))
      }),
      rpc.on<OverlayDrawerState>('overlayDrawer:state', (st) => {
        if (st) setOverlayDrawerState(st)
      }),
      rpc.on('host:rebooted', () => {
        rpc.sendHeartbeat()
        void rpc
          .invoke<OverlayDrawerState>('overlayDrawer.getState')
          .then((st) => st && setOverlayDrawerState(st))
          .catch(() => undefined)
      }),
      rpc.on<{ displayId?: string; context?: AgentOverlayContext | null }>(
        'agent-home:context',
        (ev) => {
          if (!ev?.context) return
          if (myDisplayId && ev.displayId && ev.displayId !== myDisplayId) return
          setContext({
            ...ev.context,
            nonce: ev.context.nonce ?? Date.now(),
          })
        }
      ),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, myDisplayId])

  const renderPluginDetailSlot = useCallback(
    (req: PluginDetailSlotRequest) => {
      if (!pluginsLoaded || !themeTokens) return null
      const plugin = plugins.find((p) => p.manifest.id === req.pluginId)
      if (!plugin || !plugin.enabled || plugin.status === 'error' || plugin.status === 'circuit-broken') {
        return (
          <div className="text-[11px] pt-1.5" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('插件详情视图已降级：插件未启用或不可用', 'Plugin detail view degraded: plugin disabled or unavailable')}
          </div>
        )
      }
      const declaredView = plugin.manifest.routerDetailViews?.find((v) => v.id === req.viewId)
      if (!declaredView) {
        return (
          <div className="text-[11px] pt-1.5" style={{ color: 'var(--desk-text-secondary)' }}>
            {l('插件详情视图已降级：插件未声明视图 {viewId}', 'Plugin detail view degraded: view {viewId} not declared', { viewId: req.viewId })}
          </div>
        )
      }
      return (
        <IframeSlot
          key={`${plugin.manifest.id}:${plugin.bundleNonce}:${req.viewId}:${req.triggerId}:${req.itemId ?? ''}`}
          plugin={plugin}
          mode="router-detail"
          queryParams={{ routerDetailView: req.viewId }}
          props={{
            ...(req.customProps ?? {}),
            routerId: req.routerId,
            triggerId: req.triggerId,
            itemId: req.itemId,
            snapshot: req.snapshot,
          }}
          theme={themeTokens}
          rpc={rpc}
          onDetailError={(msg) => req.onError?.(msg)}
          onAiRepair={() => undefined}
          onRestart={() => undefined}
          onDestroy={() => undefined}
        />
      )
    },
    [plugins, pluginsLoaded, themeTokens, rpc, l]
  )

  const enterDir = deckState.pagerSide === 'left' ? 'l' : 'r'
  const handleSwitchToDeck = useCallback(
    () => void rpc.invoke('wm.deckNavigate', enterDir, myDisplayId),
    [rpc, enterDir, myDisplayId]
  )
  const handleFocusHome = useCallback(
    () => void rpc.invoke('wm.deckFocusHome', myDisplayId),
    [rpc, myDisplayId]
  )

  const handleOverlayDrawerRetract = useCallback(
    () => void rpc.invoke('overlayDrawer.setPhase', 'retracted').catch(() => undefined),
    [rpc]
  )
  const handleOverlayDrawerOpen = useCallback(
    (phase: 'home' | 'router-viewer') =>
      void rpc.invoke('overlayDrawer.setPhase', phase).catch(() => undefined),
    [rpc]
  )
  const handleOverlayHandleHover = useCallback(
    (hovered: boolean) =>
      void rpc.invoke('overlayDrawer.setHandleHovered', hovered).catch(() => undefined),
    [rpc]
  )
  const handleOverlayOpenPrepared = useCallback(
    (seq: number) =>
      void rpc.invoke('overlayDrawer.notifyOpenPrepared', seq).catch(() => undefined),
    [rpc]
  )

  return (
    <LazyChunkErrorBoundary>
      <Suspense fallback={null}>
        <LazyAgentHomeShell
          rpc={rpc}
          displayId={myDisplayId}
          deckState={deckState}
          overlayDrawerState={overlayDrawerState}
          initialContext={context}
          reducedMotion={reducedMotion}
          onSwitchToDeck={handleSwitchToDeck}
          onFocusHome={handleFocusHome}
          onOverlayDrawerRetract={handleOverlayDrawerRetract}
          onOverlayDrawerOpen={handleOverlayDrawerOpen}
          onOverlayHandleHover={handleOverlayHandleHover}
          onOverlayOpenPrepared={handleOverlayOpenPrepared}
          renderPluginDetailSlot={renderPluginDetailSlot}
        />
      </Suspense>
    </LazyChunkErrorBoundary>
  )
}

/**
 * 独立文件牌堆窗口：与顶栏 / 浮层 / 智体主页一致消费场景主题，
 * 因此文件浏览器的极简扁平外观会随主题（浅色 / 深色）自动切换。
 */
const ExplorerApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      setReady(true)
    }
    // 兜底：主题/外观读取或 chunk 预热异常、超时也照常渲染，避免文件牌堆永久空白。
    const timer = window.setTimeout(settle, 400)
    void Promise.all([
      loadFileExplorerWindowModule().catch(() => undefined),
      rpc
        .invoke<{ theme?: ThemeTokens }>('scene.load')
        .then((s) => {
          if (s?.theme) applyThemeToDocument(s.theme, { animate: false })
        })
        .catch(() => undefined),
      rpc
        .invoke<AppearanceState>('shell.getAppearance')
        .then((st) => {
          if (st) applyAppearanceToDocument(st)
        })
        .catch(() => undefined),
    ]).finally(settle)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        if (t) applyThemeToDocument(t)
      }),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) applyAppearanceToDocument(st)
      }),
    ]
    return () => {
      window.clearTimeout(timer)
      for (const u of unsubs) u()
    }
  }, [rpc])

  const handleReady = useCallback(() => {
    void rpc.invoke('explorer.notifyReady').catch(() => undefined)
  }, [rpc])

  // 主题、外观与懒加载分包就绪前不渲染，避免深色主题下首帧闪白或序列化等待。
  return ready ? (
    <LazyChunkErrorBoundary>
      <Suspense fallback={null}>
        <LazyFileExplorerWindow rpc={rpc} deferUntilInitialized onReady={handleReady} />
      </Suspense>
    </LazyChunkErrorBoundary>
  ) : null
}

const AgentSettingsApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const hashParams = useRef(parseWindowHashParams()).current
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let settled = false
    const settle = () => {
      if (settled) return
      settled = true
      setReady(true)
    }
    const timer = window.setTimeout(settle, 400)
    void Promise.all([
      rpc
        .invoke<{ theme?: ThemeTokens }>('scene.load')
        .then((s) => {
          if (s?.theme) applyThemeToDocument(s.theme, { animate: false })
        })
        .catch(() => undefined),
      rpc
        .invoke<AppearanceState>('shell.getAppearance')
        .then((st) => {
          if (st) applyAppearanceToDocument(st)
        })
        .catch(() => undefined),
    ]).finally(settle)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        if (t) applyThemeToDocument(t)
      }),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) applyAppearanceToDocument(st)
      }),
    ]
    return () => {
      window.clearTimeout(timer)
      for (const u of unsubs) u()
    }
  }, [rpc])

  if (!ready) return null
  return (
    <LazyChunkErrorBoundary>
      <Suspense fallback={null}>
        <LazyAgentSettingsPanel
          rpc={rpc}
          initialTab={hashParams.tab}
          onClose={() => void rpc.invoke('shell.closeAgentSettings')}
          onMinimize={() => void rpc.invoke('shell.minimizeAgentSettings')}
        />
      </Suspense>
    </LazyChunkErrorBoundary>
  )
}

export const App: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const [locale, setLocale] = useState<SupportedLocale>(() =>
    resolveSystemLocale(detectRuntimeSystemLocale())
  )

  useEffect(() => {
    document.documentElement.lang = locale
  }, [locale])

  useEffect(() => {
    let alive = true
    const apply = (st?: AppearanceState | null) => {
      if (!alive || !st?.effectiveLocale) return
      setLocale(st.effectiveLocale)
    }
    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then(apply)
      .catch(() => undefined)
    const unsub = rpc.on<AppearanceState>('appearance:changed', apply)
    return () => {
      alive = false
      unsub()
    }
  }, [rpc])

  const content = (() => {
    if (rpc.role === 'topbar') return <TopBarApp rpc={rpc} />
    if (rpc.role === 'overlay') return <OverlayApp rpc={rpc} />
    if (rpc.role === 'agent-home') return <AgentHomeApp rpc={rpc} />
    if (rpc.role === 'agent-settings') return <AgentSettingsApp rpc={rpc} />
    if (rpc.role === 'explorer') return <ExplorerApp rpc={rpc} />
    if (rpc.role === 'edge-dock') {
      return (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyEdgeDockApp rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )
    }
    if (rpc.role === 'parked-window') {
      return (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyParkedWindowApp rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )
    }
    if (rpc.role === 'tray-popup') {
      return (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyTrayPopupApp rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )
    }
    if (rpc.role === 'overlay-dock') {
      return (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyOverlayDockApp rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )
    }
    if (rpc.role === 'widget-window') {
      return (
        <LazyChunkErrorBoundary silent>
          <Suspense fallback={null}>
            <LazyWidgetWindowApp rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )
    }
    if (rpc.role === 'recovery') {
      return (
        <LazyChunkErrorBoundary>
          <Suspense fallback={null}>
            <LazyRecoveryApp rpc={rpc} />
          </Suspense>
        </LazyChunkErrorBoundary>
      )
    }
    return <DesktopApp rpc={rpc} />
  })()

  return <I18nProvider locale={locale}>{content}</I18nProvider>
}
