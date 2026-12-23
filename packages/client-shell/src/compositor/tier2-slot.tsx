import React, { useEffect, useRef } from 'react'
import { ShieldAlert, ShieldCheck, RotateCcw, Trash2, Wand2 } from 'lucide-react'
import type { PluginRuntimeState } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'

interface Tier2SlotProps {
  plugin: PluginRuntimeState
  props: Record<string, unknown>
  rpc: HostRpcService
  /** Hide native WebContentsView whenever Edit Mode / modals / overlays are open so DOM is never occluded. */
  occluded: boolean
  rect: { x: number; y: number; w: number; h: number }
  headerHeight: number
  onAiRepair: (pluginId: string, errorMessage: string) => void
  onRestart: (pluginId: string) => void
  onDestroy: (pluginId: string) => void
}

export const Tier2Slot: React.FC<Tier2SlotProps> = ({
  plugin,
  props,
  rpc,
  occluded,
  rect,
  headerHeight,
  onAiRepair,
  onRestart,
  onDestroy,
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(false)
  const isBroken = plugin.status === 'circuit-broken' || plugin.status === 'error'

  useEffect(() => {
    if (isBroken) {
      if (mountedRef.current) {
        mountedRef.current = false
        void rpc.invoke('sandbox.tier2.unmount', plugin.manifest.id).catch(() => undefined)
      }
      return
    }

    const syncBounds = () => {
      const el = containerRef.current
      if (!el) return
      const b = el.getBoundingClientRect()
      const bounds = {
        x: Math.round(b.left),
        y: Math.round(b.top),
        width: Math.max(0, Math.round(b.width)),
        height: Math.max(0, Math.round(b.height)),
      }
      if (!mountedRef.current) {
        mountedRef.current = true
        void rpc.invoke('sandbox.tier2.mount', plugin.manifest.id, bounds).catch(() => undefined)
      } else {
        void rpc
          .invoke('sandbox.tier2.setBounds', plugin.manifest.id, bounds, !occluded)
          .catch(() => undefined)
      }
    }

    syncBounds()
    const ro = new ResizeObserver(syncBounds)
    if (containerRef.current) ro.observe(containerRef.current)
    window.addEventListener('resize', syncBounds)

    return () => {
      ro.disconnect()
      window.removeEventListener('resize', syncBounds)
    }
  }, [plugin.manifest.id, isBroken, occluded, rect.x, rect.y, rect.w, rect.h, headerHeight, rpc])

  useEffect(() => {
    return () => {
      if (mountedRef.current) {
        mountedRef.current = false
        void rpc.invoke('sandbox.tier2.unmount', plugin.manifest.id).catch(() => undefined)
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
      <div className="w-full h-full flex flex-col items-center justify-center p-4 gap-3 text-center text-xs bg-red-950/45">
        <ShieldAlert size={28} className="text-red-400" />
        <div className="font-semibold text-red-200 text-sm">插件已熔断 — 独立进程已隔离</div>
        <div className="text-[11px] text-red-200/80 max-w-[90%] break-words">
          {plugin.circuitBrokenReason || plugin.lastError || '子进程无响应或异常崩溃，主画布未受影响。'}
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-center mt-1">
          <button
            onClick={() => onAiRepair(plugin.manifest.id, plugin.circuitBrokenReason || plugin.lastError || '进程熔断')}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-sky-500/25 text-sky-200 border border-sky-400/45 cursor-pointer"
          >
            <Wand2 size={12} /> 由 AI 修复
          </button>
          <button
            onClick={() => onRestart(plugin.manifest.id)}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-white/10 border border-white/25 cursor-pointer"
          >
            <RotateCcw size={12} /> 重启进程
          </button>
          <button
            onClick={() => onDestroy(plugin.manifest.id)}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-red-500/25 text-red-200 border border-red-400/45 cursor-pointer"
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
          style={{ color: 'var(--desk-text-secondary)', background: 'rgba(15,23,42,0.35)' }}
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
