import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { EyeOff, GripHorizontal, Pin, PinOff } from 'lucide-react'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import {
  OVERLAY_WIDGET_MIN_HEIGHT_DIP,
  OVERLAY_WIDGET_MIN_WIDTH_DIP,
  THEME_PRESETS,
  extractDefaultProps,
  type AppearanceState,
  type PluginRuntimeState,
  type SceneGraph,
  type SceneNode,
  type SimpleRect,
  type ThemeTokens,
  type WidgetWindowRuntimeInfo,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { parseWindowHashParams } from '../window-hash'
import { IframeSlot } from './iframe-slot'
import { Tier2Slot } from './tier2-slot'
import { applyAppearanceToDocument, applyThemeToDocument } from './theme-engine'

export const WIDGET_WINDOW_HEADER_HEIGHT_DIP = 28
export const WIDGET_WINDOW_TIER2_BOTTOM_INSET_DIP = 10

export function computeTier2WidgetBoundsDip(rect: { w: number; h: number }): {
  x: number
  y: number
  width: number
  height: number
} {
  return {
    x: 1,
    y: WIDGET_WINDOW_HEADER_HEIGHT_DIP,
    width: Math.max(0, Math.round(rect.w) - 2),
    height: Math.max(0, Math.round(rect.h) - WIDGET_WINDOW_HEADER_HEIGHT_DIP - WIDGET_WINDOW_TIER2_BOTTOM_INSET_DIP),
  }
}

export interface WidgetWindowViewProps {
  nodeId: string
  pluginName: string
  tier: 0 | 1 | 2
  pinned: boolean
  headerVisible: boolean
  onPointerEnter?: () => void
  onPointerLeave?: () => void
  onHeaderPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void
  onResizePointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void
  onTogglePinned: () => void
  onHide: () => void
  children: React.ReactNode
}

export const WidgetWindowView: React.FC<WidgetWindowViewProps> = ({
  nodeId,
  pluginName,
  tier,
  pinned,
  headerVisible,
  onPointerEnter,
  onPointerLeave,
  onHeaderPointerDown,
  onResizePointerDown,
  onTogglePinned,
  onHide,
  children,
}) => {
  const { l } = useI18n()
  const isTier2 = tier === 2
  const headerBar = (
    <div
      data-widget-window-header="true"
      data-widget-window-header-mode={isTier2 ? 'fixed' : 'hover'}
      onPointerDown={onHeaderPointerDown}
      className={
        isTier2
          ? 'relative shrink-0 h-7 px-2 flex items-center justify-between gap-2 cursor-move'
          : 'absolute top-0 left-0 right-0 h-7 px-2 flex items-center justify-between gap-2 cursor-move'
      }
      style={{
        zIndex: 20,
        background: 'var(--desk-bg-surface-strong)',
        borderBottom: '1px solid var(--desk-separator)',
        opacity: isTier2 || headerVisible ? 1 : 0,
        pointerEvents: isTier2 || headerVisible ? 'auto' : 'none',
        transform: isTier2 || headerVisible ? 'translate3d(0, 0, 0)' : 'translate3d(0, -4px, 0)',
        transition:
          'opacity var(--desk-duration-fast) var(--desk-ease-out), transform var(--desk-duration-fast) var(--desk-ease-out)',
      }}
    >
      <div className="flex items-center gap-1.5 min-w-0">
        <GripHorizontal size={12} style={{ color: 'var(--desk-text-secondary)' }} className="shrink-0" />
        <span className="truncate text-[length:var(--desk-fs-xs)] font-medium">{pluginName}</span>
        <span className="desk-chip shrink-0 tabular-nums">T{tier}</span>
      </div>
      <div className="flex items-center gap-0.5 shrink-0" onPointerDown={(e) => e.stopPropagation()}>
        <button
          type="button"
          data-widget-window-pin-btn="true"
          onClick={onTogglePinned}
          aria-pressed={pinned}
          className={`desk-icon-btn-xs desk-pressable ${pinned ? 'desk-btn-primary' : 'desk-btn-ghost'}`}
          title={
            pinned
              ? l('取消置顶（恢复桌面置底）', 'Unpin (return to desktop bottom)')
              : l('置顶固定小窗', 'Pin widget window on top')
          }
          aria-label={l(pinned ? '取消置顶' : '置顶', pinned ? 'Unpin' : 'Pin')}
        >
          {pinned ? <PinOff size={12} /> : <Pin size={12} />}
        </button>
        <button
          type="button"
          data-widget-window-hide-btn="true"
          onClick={onHide}
          className="desk-icon-btn-xs desk-btn-ghost desk-pressable"
          title={l('隐藏小窗', 'Hide widget window')}
          aria-label={l('隐藏小窗', 'Hide widget window')}
        >
          <EyeOff size={12} />
        </button>
      </div>
    </div>
  )

  return (
    <div
      data-widget-window-root={nodeId}
      data-widget-window-pinned={pinned ? 'true' : 'false'}
      className={`relative w-screen h-screen overflow-hidden flex flex-col select-none rounded-[var(--desk-radius)] ${
        pinned ? 'desk-popover' : ''
      }`}
      style={{
        background: 'var(--desk-bg-surface)',
        border: '1px solid var(--desk-border)',
        color: 'var(--desk-text-primary)',
      }}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      {/* Tier 2 使用非重叠固定顶栏 + 底部 10px 缩放安全边，避免原生 WebContentsView 盖死标题条与手柄 */}
      {headerBar}

      <div
        className="w-full flex-1 overflow-hidden"
        style={isTier2 ? { paddingBottom: `${WIDGET_WINDOW_TIER2_BOTTOM_INSET_DIP}px` } : undefined}
      >
        {children}
      </div>

      {/* 右下角扁平缩放手柄 */}
      <div
        data-widget-window-resize-handle="true"
        onPointerDown={onResizePointerDown}
        aria-label={l('调整小窗大小', 'Resize widget window')}
        className="absolute right-0 bottom-0 w-3.5 h-3.5 cursor-nwse-resize"
        style={{
          zIndex: 25,
          opacity: isTier2 ? (headerVisible ? 0.9 : 0.45) : headerVisible ? 0.8 : 0.25,
          transition: 'opacity var(--desk-duration-fast) var(--desk-ease-out)',
        }}
      >
        <div
          className="absolute right-1 bottom-1 w-2 h-2"
          style={{
            borderRight: '2px solid var(--desk-text-secondary)',
            borderBottom: '2px solid var(--desk-text-secondary)',
          }}
        />
      </div>
    </div>
  )
}

export const WidgetWindowApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const { l } = useI18n()
  const hashParams = useRef(parseWindowHashParams()).current
  const nodeId = hashParams.nodeId ?? ''
  const pluginId = hashParams.pluginId ?? ''
  const displayId = hashParams.displayId

  const [theme, setTheme] = useState<ThemeTokens>(THEME_PRESETS['flat-light'])
  const [plugin, setPlugin] = useState<PluginRuntimeState | null>(null)
  const [sceneNode, setSceneNode] = useState<SceneNode | null>(null)
  const [runtimeInfo, setRuntimeInfo] = useState<WidgetWindowRuntimeInfo | null>(null)
  const [hovered, setHovered] = useState(false)
  const [gestureActive, setGestureActive] = useState(false)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    applyThemeToDocument(THEME_PRESETS['flat-light'], { animate: false })
    void rpc
      .invoke<SceneGraph>('scene.load')
      .then((scene) => {
        if (!scene) return
        if (scene.theme) {
          setTheme(scene.theme)
          applyThemeToDocument(scene.theme, { animate: false })
        }
        const hit = scene.nodes.find((n) => n.id === nodeId) ?? null
        setSceneNode(hit)
      })
      .catch(() => undefined)

    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then((st) => st && applyAppearanceToDocument(st, { scaleRootRem: false }))
      .catch(() => undefined)

    void rpc
      .invoke<PluginRuntimeState[]>('sandbox.listPlugins')
      .then((list) => {
        if (!Array.isArray(list)) return
        setPlugin(list.find((p) => p.manifest.id === pluginId) ?? null)
      })
      .catch(() => undefined)

    void rpc
      .invoke<WidgetWindowRuntimeInfo[]>('widgetWindow.list')
      .then((list) => {
        if (!Array.isArray(list)) return
        setRuntimeInfo(list.find((item) => item.nodeId === nodeId) ?? null)
      })
      .catch(() => undefined)

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        if (!t) return
        setTheme(t)
        applyThemeToDocument(t)
      }),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) applyAppearanceToDocument(st, { scaleRootRem: false })
      }),
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (list) => {
        if (!Array.isArray(list)) return
        setPlugin(list.find((p) => p.manifest.id === pluginId) ?? null)
      }),
      rpc.on<SceneGraph>('scene:updated', (scene) => {
        if (!scene) return
        const hit = scene.nodes.find((n) => n.id === nodeId) ?? null
        setSceneNode(hit)
      }),
      rpc.on<WidgetWindowRuntimeInfo[]>('widgetWindow:updated', (list) => {
        if (!Array.isArray(list)) return
        setRuntimeInfo(list.find((item) => item.nodeId === nodeId) ?? null)
      }),
    ]
    return () => {
      dragCleanupRef.current?.()
      for (const u of unsubs) u()
    }
  }, [rpc, nodeId, pluginId])

  const effectiveRect = useMemo<SimpleRect>(() => {
    if (runtimeInfo?.rectDip) return runtimeInfo.rectDip
    if (sceneNode) return { x: sceneNode.x, y: sceneNode.y, w: sceneNode.w, h: sceneNode.h }
    return {
      x: typeof window !== 'undefined' ? window.screenX : 0,
      y: typeof window !== 'undefined' ? window.screenY : 0,
      w: typeof window !== 'undefined' ? window.innerWidth : 320,
      h: typeof window !== 'undefined' ? window.innerHeight : 220,
    }
  }, [runtimeInfo, sceneNode])

  const pinned = runtimeInfo?.pinned ?? Boolean(sceneNode?.overlayPinned)

  const effectiveProps = useMemo<Record<string, unknown>>(() => {
    if (!plugin) return sceneNode?.props ?? {}
    return {
      ...extractDefaultProps(plugin.manifest.propsSchema),
      ...(sceneNode?.props ?? {}),
    }
  }, [plugin, sceneNode?.props])

  const previewBounds = useCallback(
    (rect: SimpleRect) => {
      if (!nodeId) return
      void rpc.invoke('widgetWindow.previewBounds', nodeId, rect).catch(() => undefined)
    },
    [rpc, nodeId]
  )

  const commitBounds = useCallback(
    (rect: SimpleRect) => {
      if (!nodeId) return
      void rpc.invoke('widgetWindow.updateBounds', nodeId, rect).catch(() => undefined)
    },
    [rpc, nodeId]
  )

  const startGesture = useCallback(
    (mode: 'move' | 'resize', e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || !nodeId) return
      e.preventDefault()
      dragCleanupRef.current?.()
      const captureEl = e.currentTarget
      const pointerId = e.pointerId
      try {
        captureEl.setPointerCapture?.(pointerId)
      } catch {
        // 忽略不支持 pointer capture 的环境
      }
      const startScreenX = e.screenX
      const startScreenY = e.screenY
      const startRect = { ...effectiveRect }
      let lastRect = { ...startRect }
      let raf = 0
      setGestureActive(true)

      const releaseCapture = () => {
        try {
          if (captureEl.hasPointerCapture?.(pointerId)) {
            captureEl.releasePointerCapture?.(pointerId)
          }
        } catch {
          // 忽略释放失败
        }
      }

      const computeNext = (ev: PointerEvent): SimpleRect => {
        const dx = Math.round(ev.screenX - startScreenX)
        const dy = Math.round(ev.screenY - startScreenY)
        if (mode === 'move') {
          return { x: startRect.x + dx, y: startRect.y + dy, w: startRect.w, h: startRect.h }
        }
        return {
          x: startRect.x,
          y: startRect.y,
          w: Math.max(OVERLAY_WIDGET_MIN_WIDTH_DIP, startRect.w + dx),
          h: Math.max(OVERLAY_WIDGET_MIN_HEIGHT_DIP, startRect.h + dy),
        }
      }

      const onMove = (ev: PointerEvent) => {
        lastRect = computeNext(ev)
        if (raf) return
        raf = requestAnimationFrame(() => {
          raf = 0
          previewBounds(lastRect)
        })
      }

      const finish = (ev?: PointerEvent) => {
        if (raf) {
          cancelAnimationFrame(raf)
          raf = 0
        }
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        releaseCapture()
        dragCleanupRef.current = null
        setGestureActive(false)
        const finalRect = ev ? computeNext(ev) : lastRect
        commitBounds(finalRect)
      }

      const onUp = (ev: PointerEvent) => finish(ev)
      const onCancel = () => finish()

      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onCancel)
      dragCleanupRef.current = () => {
        if (raf) cancelAnimationFrame(raf)
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onCancel)
        releaseCapture()
        setGestureActive(false)
      }
    },
    [nodeId, effectiveRect, previewBounds, commitBounds]
  )

  const handleAiRepair = useCallback(
    (targetPluginId: string, errorMessage: string) => {
      void rpc
        .invoke('overlayDrawer.setPhase', 'home', {
          context: { targetPluginId, action: 'repair', errorMessage },
        })
        .catch(() => undefined)
    },
    [rpc]
  )

  const handleRestart = useCallback(
    (targetPluginId: string) => {
      void rpc.invoke('sandbox.restartPlugin', targetPluginId).catch(() => undefined)
    },
    [rpc]
  )

  const handleDestroy = useCallback(
    (targetPluginId: string) => {
      void rpc.invoke('sandbox.destroyPlugin', targetPluginId).catch(() => undefined)
    },
    [rpc]
  )

  return (
    <WidgetWindowView
      nodeId={nodeId}
      pluginName={plugin?.manifest.name ?? pluginId}
      tier={plugin?.manifest.tier ?? runtimeInfo?.tier ?? 1}
      pinned={pinned}
      headerVisible={hovered || gestureActive}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onHeaderPointerDown={(e) => startGesture('move', e)}
      onResizePointerDown={(e) => startGesture('resize', e)}
      onTogglePinned={() => {
        if (!nodeId) return
        void rpc.invoke('widgetWindow.setPinned', nodeId, !pinned).catch(() => undefined)
      }}
      onHide={() => {
        if (!nodeId) return
        void rpc.invoke('widgetWindow.setVisible', nodeId, false).catch(() => undefined)
      }}
    >
      {!plugin ? (
        <div
          className="w-full h-full flex items-center justify-center text-[length:var(--desk-fs-xs)]"
          style={{ color: 'var(--desk-text-secondary)' }}
        >
          {l('正在加载挂件…', 'Loading widget…')}
        </div>
      ) : plugin.manifest.tier === 2 ? (
        <Tier2Slot
          plugin={plugin}
          props={effectiveProps}
          rpc={rpc}
          occluded={gestureActive}
          rect={{ x: 0, y: 0, w: effectiveRect.w, h: effectiveRect.h }}
          headerHeight={WIDGET_WINDOW_HEADER_HEIGHT_DIP}
          explicitBounds={computeTier2WidgetBoundsDip(effectiveRect)}
          displayId={runtimeInfo?.displayId ?? displayId}
          shouldPreserveOnUnmount={() => true}
          onAiRepair={handleAiRepair}
          onRestart={handleRestart}
          onDestroy={handleDestroy}
        />
      ) : (
        <IframeSlot
          plugin={plugin}
          props={effectiveProps}
          theme={theme}
          rpc={rpc}
          pointerEventsBlocked={gestureActive}
          onAiRepair={handleAiRepair}
          onRestart={handleRestart}
          onDestroy={handleDestroy}
        />
      )}
    </WidgetWindowView>
  )
}
