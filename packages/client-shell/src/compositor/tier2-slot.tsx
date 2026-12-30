import React, { useCallback, useEffect, useImperativeHandle, useRef } from 'react'
import { ShieldAlert, ShieldCheck, RotateCcw, Trash2, Wand2 } from 'lucide-react'
import type { PluginRuntimeState } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useI18n } from '@superagent/builtin-plugins/client/core'

export interface Tier2SlotHandle {
  /**
   * 重新读取容器矩形（或直接使用传入的计算矩形跳过强制同步布局）并同步给原生视图。
   * ResizeObserver 不会响应仅由 transform 引起的位移，因此合成器在拖拽
   * Tier 2 节点时会主动调用该方法。
   */
  syncBounds: (overrideBounds?: { x: number; y: number; width: number; height: number }) => void
}

interface Tier2SlotProps {
  plugin: PluginRuntimeState
  props: Record<string, unknown>
  rpc: HostRpcService
  /** 当编辑模式 / 弹窗 / 浮层打开时隐藏原生 WebContentsView，避免遮挡 DOM。 */
  occluded: boolean
  rect: { x: number; y: number; w: number; h: number }
  headerHeight: number
  /** 直接指定相对宿主窗口的最终几何矩形，用于绕过外层 transform 动画期间的测量偏差。 */
  explicitBounds?: { x: number; y: number; width: number; height: number }
  /** 负责承载该原生 WebContentsView 的目标显示器 desktopWindow。 */
  displayId?: string
  /**
   * 在卸载时查询：若节点仍存在于场景中（例如被移到另一块显示器），
   * 旧显示器上的插槽不得卸载或销毁共享的 Tier 2 视图。
   */
  shouldPreserveOnUnmount?: () => boolean
  onAiRepair: (pluginId: string, errorMessage: string) => void
  onRestart: (pluginId: string) => void
  onDestroy: (pluginId: string) => void
}

export const Tier2Slot = React.forwardRef<Tier2SlotHandle, Tier2SlotProps>(
  (
    {
      plugin,
      props,
      rpc,
      occluded,
      rect,
      headerHeight,
      explicitBounds,
      displayId,
      shouldPreserveOnUnmount,
      onAiRepair,
      onRestart,
      onDestroy,
    },
    ref
  ) => {
    const { l } = useI18n()
    const containerRef = useRef<HTMLDivElement>(null)
    const mountedRef = useRef(false)
    const mountedDisplayIdRef = useRef<string | undefined>(undefined)
    const lastSentRef = useRef<{
      displayId?: string
      x: number
      y: number
      width: number
      height: number
      visible: boolean
    } | null>(null)
    const shouldPreserveOnUnmountRef = useRef(shouldPreserveOnUnmount)
    shouldPreserveOnUnmountRef.current = shouldPreserveOnUnmount
    const isBroken = plugin.status === 'circuit-broken' || plugin.status === 'error'

    const syncBounds = useCallback(
      (overrideBounds?: { x: number; y: number; width: number; height: number }) => {
        let bounds: { x: number; y: number; width: number; height: number }
        if (
          overrideBounds &&
          typeof overrideBounds.x === 'number' &&
          typeof overrideBounds.width === 'number'
        ) {
          bounds = {
            x: Math.round(overrideBounds.x),
            y: Math.round(overrideBounds.y),
            width: Math.max(0, Math.round(overrideBounds.width)),
            height: Math.max(0, Math.round(overrideBounds.height)),
          }
        } else if (explicitBounds) {
          bounds = {
            x: Math.round(explicitBounds.x),
            y: Math.round(explicitBounds.y),
            width: Math.max(0, Math.round(explicitBounds.width)),
            height: Math.max(0, Math.round(explicitBounds.height)),
          }
        } else {
          const el = containerRef.current
          if (!el) return
          const b = el.getBoundingClientRect()
          bounds = {
            x: Math.round(b.left),
            y: Math.round(b.top),
            width: Math.max(0, Math.round(b.width)),
            height: Math.max(0, Math.round(b.height)),
          }
        }
        const visible = !occluded
        if (!mountedRef.current || mountedDisplayIdRef.current !== displayId) {
          mountedRef.current = true
          mountedDisplayIdRef.current = displayId
          const mountedSnap = {
            displayId,
            x: bounds.x,
            y: bounds.y,
            width: bounds.width,
            height: bounds.height,
            visible,
          }
          lastSentRef.current = mountedSnap
          void rpc
            .invoke('sandbox.tier2.mount', plugin.manifest.id, bounds, displayId, visible)
            .then(() => {
              const latest = lastSentRef.current
              if (
                latest &&
                (latest.x !== mountedSnap.x ||
                  latest.y !== mountedSnap.y ||
                  latest.width !== mountedSnap.width ||
                  latest.height !== mountedSnap.height ||
                  latest.visible !== mountedSnap.visible)
              ) {
                return rpc
                  .invoke(
                    'sandbox.tier2.setBounds',
                    plugin.manifest.id,
                    { x: latest.x, y: latest.y, width: latest.width, height: latest.height },
                    latest.visible
                  )
                  .catch(() => undefined)
              }
              return undefined
            })
            .catch(() => undefined)
          return
        }

        const prev = lastSentRef.current
        if (
          prev &&
          prev.displayId === displayId &&
          prev.x === bounds.x &&
          prev.y === bounds.y &&
          prev.width === bounds.width &&
          prev.height === bounds.height &&
          prev.visible === visible
        ) {
          return
        }
        lastSentRef.current = {
          displayId,
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          visible,
        }
        void rpc
          .invoke('sandbox.tier2.setBounds', plugin.manifest.id, bounds, visible)
          .catch(() => undefined)
      },
      [
        plugin.manifest.id,
        occluded,
        rpc,
        displayId,
        explicitBounds?.x,
        explicitBounds?.y,
        explicitBounds?.width,
        explicitBounds?.height,
      ]
    )

    const syncBoundsRef = useRef(syncBounds)
    syncBoundsRef.current = syncBounds

    useImperativeHandle(ref, () => ({ syncBounds }), [syncBounds])

    // ResizeObserver 与窗口 resize 生命周期同几何变化解耦，避免每次拖拽/遮挡都销毁重建观察器
    useEffect(() => {
      if (isBroken) return
      const handleResize = () => syncBoundsRef.current()
      const ro = new ResizeObserver(handleResize)
      if (containerRef.current) ro.observe(containerRef.current)
      window.addEventListener('resize', handleResize)
      return () => {
        ro.disconnect()
        window.removeEventListener('resize', handleResize)
      }
    }, [plugin.manifest.id, isBroken])

    useEffect(() => {
      if (isBroken) {
        if (mountedRef.current) {
          mountedRef.current = false
          mountedDisplayIdRef.current = undefined
          lastSentRef.current = null
          void rpc.invoke('sandbox.tier2.unmount', plugin.manifest.id).catch(() => undefined)
        }
        return
      }
      syncBounds()
    }, [
      plugin.manifest.id,
      isBroken,
      occluded,
      rect.x,
      rect.y,
      rect.w,
      rect.h,
      headerHeight,
      explicitBounds?.x,
      explicitBounds?.y,
      explicitBounds?.width,
      explicitBounds?.height,
      displayId,
      rpc,
      syncBounds,
    ])

    useEffect(() => {
      return () => {
        if (mountedRef.current) {
          const mountedDisplayId = mountedDisplayIdRef.current
          mountedRef.current = false
          mountedDisplayIdRef.current = undefined
          lastSentRef.current = null
          const preserve = shouldPreserveOnUnmountRef.current?.() ?? false
          if (!preserve) {
            void rpc
              .invoke('sandbox.tier2.unmount', plugin.manifest.id, mountedDisplayId)
              .catch(() => undefined)
          }
        }
      }
    }, [plugin.manifest.id, rpc])

    useEffect(() => {
      if (!isBroken && mountedRef.current) {
        void rpc.invoke('sandbox.tier2.pushProps', plugin.manifest.id, props).catch(() => undefined)
      }
    }, [props, plugin.manifest.id, isBroken, rpc])

    if (isBroken) {
      return (
        <div
          className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 text-center text-xs"
          style={{ background: 'var(--desk-danger-soft)' }}
        >
          <ShieldAlert size={28} style={{ color: 'var(--desk-danger)' }} />
          <div className="font-semibold text-sm" style={{ color: 'var(--desk-danger)' }}>
            {l('插件已熔断 — 独立进程已隔离', 'Plugin circuit-broken — isolated process stopped')}
          </div>
          <div className="text-[11px] max-w-[90%] break-words" style={{ color: 'var(--desk-text-secondary)' }}>
            {plugin.circuitBrokenReason ||
              plugin.lastError ||
              l('子进程无响应或异常崩溃，主画布未受影响。', 'Worker stopped responding or crashed; main canvas is unaffected.')}
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-center mt-1">
            <button
              onClick={() =>
                onAiRepair(
                  plugin.manifest.id,
                  plugin.circuitBrokenReason || plugin.lastError || l('进程熔断', 'Process circuit-broken')
                )
              }
              className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
            >
              <Wand2 size={12} /> {l('由 AI 修复', 'AI Repair')}
            </button>
            <button
              onClick={() => onRestart(plugin.manifest.id)}
              className="desk-btn desk-btn-sm desk-pressable"
            >
              <RotateCcw size={12} /> {l('重启进程', 'Restart')}
            </button>
            <button
              onClick={() => onDestroy(plugin.manifest.id)}
              className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
            >
              <Trash2 size={12} /> {l('销毁插件', 'Destroy')}
            </button>
          </div>
        </div>
      )
    }

    return (
      <div ref={containerRef} className="w-full h-full relative flex items-center justify-center">
        {occluded && (
          <div
            className="w-full h-full flex flex-col items-center justify-center gap-2 text-xs p-4 text-center"
            style={{ color: 'var(--desk-text-secondary)', background: 'var(--desk-bg-control)' }}
          >
            <ShieldCheck size={22} style={{ color: 'var(--desk-accent)' }} />
            <div className="font-medium" style={{ color: 'var(--desk-text-primary)' }}>
              {plugin.manifest.name}
            </div>
            <div className="text-[11px] opacity-75">
              {l(
                '编辑/弹窗态已自动隐退原生 Tier 2 视图避免遮挡',
                'Native Tier 2 view temporarily hidden while editing or viewing overlays'
              )}
            </div>
          </div>
        )}
      </div>
    )
  }
)

Tier2Slot.displayName = 'Tier2Slot'
