import React, { useCallback, useEffect, useImperativeHandle, useRef } from 'react'
import { ShieldAlert, ShieldCheck, RotateCcw, Trash2, Wand2 } from 'lucide-react'
import type { PluginRuntimeState } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'

export interface Tier2SlotHandle {
  /**
   * Re-read the container rect and push it to the native view.
   * ResizeObserver does not fire for transform-only moves, so the compositor calls
   * this while dragging a Tier 2 node.
   */
  syncBounds: () => void
}

interface Tier2SlotProps {
  plugin: PluginRuntimeState
  props: Record<string, unknown>
  rpc: HostRpcService
  /** Hide native WebContentsView whenever Edit Mode / modals / overlays are open so DOM is never occluded. */
  occluded: boolean
  rect: { x: number; y: number; w: number; h: number }
  headerHeight: number
  /** Target display whose desktopWindow should host the native WebContentsView. */
  displayId?: string
  /**
   * Queried at unmount time: when the node still exists in the scene (e.g. moved to another
   * display), the old desktop's slot must not unmount/destroy the shared Tier 2 view.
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
      displayId,
      shouldPreserveOnUnmount,
      onAiRepair,
      onRestart,
      onDestroy,
    },
    ref
  ) => {
    const containerRef = useRef<HTMLDivElement>(null)
    const mountedRef = useRef(false)
    const mountedDisplayIdRef = useRef<string | undefined>(undefined)
    const shouldPreserveOnUnmountRef = useRef(shouldPreserveOnUnmount)
    shouldPreserveOnUnmountRef.current = shouldPreserveOnUnmount
    const isBroken = plugin.status === 'circuit-broken' || plugin.status === 'error'

    const syncBounds = useCallback(() => {
      const el = containerRef.current
      if (!el) return
      const b = el.getBoundingClientRect()
      const bounds = {
        x: Math.round(b.left),
        y: Math.round(b.top),
        width: Math.max(0, Math.round(b.width)),
        height: Math.max(0, Math.round(b.height)),
      }
      if (!mountedRef.current || mountedDisplayIdRef.current !== displayId) {
        mountedRef.current = true
        mountedDisplayIdRef.current = displayId
        void rpc
          .invoke('sandbox.tier2.mount', plugin.manifest.id, bounds, displayId)
          .then(() =>
            rpc
              .invoke('sandbox.tier2.setBounds', plugin.manifest.id, bounds, !occluded)
              .catch(() => undefined)
          )
          .catch(() => undefined)
      } else {
        void rpc
          .invoke('sandbox.tier2.setBounds', plugin.manifest.id, bounds, !occluded)
          .catch(() => undefined)
      }
    }, [plugin.manifest.id, occluded, rpc, displayId])

    useImperativeHandle(ref, () => ({ syncBounds }), [syncBounds])

    useEffect(() => {
      if (isBroken) {
        if (mountedRef.current) {
          mountedRef.current = false
          mountedDisplayIdRef.current = undefined
          void rpc.invoke('sandbox.tier2.unmount', plugin.manifest.id).catch(() => undefined)
        }
        return
      }

      syncBounds()
      const ro = new ResizeObserver(syncBounds)
      if (containerRef.current) ro.observe(containerRef.current)
      window.addEventListener('resize', syncBounds)

      return () => {
        ro.disconnect()
        window.removeEventListener('resize', syncBounds)
      }
      // rect.* / headerHeight / displayId are commit triggers: once React applies the new
      // layout the measured rect is authoritative, so they must re-run the measurement.
    }, [
      plugin.manifest.id,
      isBroken,
      occluded,
      rect.x,
      rect.y,
      rect.w,
      rect.h,
      headerHeight,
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
            插件已熔断 — 独立进程已隔离
          </div>
          <div className="text-[11px] max-w-[90%] break-words" style={{ color: 'var(--desk-text-secondary)' }}>
            {plugin.circuitBrokenReason || plugin.lastError || '子进程无响应或异常崩溃，主画布未受影响。'}
          </div>
          <div className="flex items-center gap-2 flex-wrap justify-center mt-1">
            <button
              onClick={() => onAiRepair(plugin.manifest.id, plugin.circuitBrokenReason || plugin.lastError || '进程熔断')}
              className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
            >
              <Wand2 size={12} /> 由 AI 修复
            </button>
            <button
              onClick={() => onRestart(plugin.manifest.id)}
              className="desk-btn desk-btn-sm desk-pressable"
            >
              <RotateCcw size={12} /> 重启进程
            </button>
            <button
              onClick={() => onDestroy(plugin.manifest.id)}
              className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
            >
              <Trash2 size={12} /> 销毁插件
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
            <div className="text-[11px] opacity-75">编辑/弹窗态已自动隐退原生 Tier 2 视图避免遮挡</div>
          </div>
        )}
      </div>
    )
  }
)

Tier2Slot.displayName = 'Tier2Slot'
