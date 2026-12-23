import React, { useEffect, useState } from 'react'
import { X, ShieldCheck, ZapOff, RotateCcw, Trash2, Wand2, RefreshCw } from 'lucide-react'
import type { ProcessHealthInfo } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'

interface HealthMonitorProps {
  open: boolean
  rpc: HostRpcService
  onClose: () => void
  onAiRepair: (pluginId: string, errorMessage: string) => void
}

export const HealthMonitor: React.FC<HealthMonitorProps> = ({ open, rpc, onClose, onAiRepair }) => {
  const [rows, setRows] = useState<ProcessHealthInfo[]>([])

  const refresh = () => {
    void rpc
      .invoke<ProcessHealthInfo[]>('sandbox.getHealthList')
      .then((list) => {
        if (Array.isArray(list)) setRows(list)
      })
      .catch(() => undefined)
  }

  useEffect(() => {
    if (!open) return
    refresh()
    const timer = window.setInterval(refresh, 1500)
    return () => window.clearInterval(timer)
  }, [open, rpc])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ zIndex: 1100, background: 'rgba(2,6,23,0.5)', backdropFilter: 'blur(6px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="w-full max-w-[760px] max-h-[80vh] flex flex-col overflow-hidden"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          border: '1px solid var(--desk-border-active)',
          borderRadius: 'var(--desk-radius)',
          boxShadow: 'var(--desk-shadow)',
          color: 'var(--desk-text-primary)',
        }}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b" style={{ borderColor: 'var(--desk-border)' }}>
          <div className="flex items-center gap-2">
            <ShieldCheck size={18} style={{ color: 'var(--desk-accent)' }} />
            <div>
              <div className="text-sm font-semibold">三级沙箱进程监控与熔断台</div>
              <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                实时采样 Tier 0/1/2 CPU 与内存 · 死循环心跳超时自动强杀隔离
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button onClick={refresh} className="p-1.5 rounded-lg border border-white/15 cursor-pointer" title="刷新">
              <RefreshCw size={14} />
            </button>
            <button onClick={onClose} className="p-1.5 rounded-lg opacity-70 hover:opacity-100 cursor-pointer">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2 text-xs">
          {rows.map((r) => {
            const bad = r.status === 'circuit-broken' || r.status === 'error'
            return (
              <div
                key={r.pluginId}
                className="p-3 rounded-xl border flex items-center justify-between gap-3 flex-wrap"
                style={{
                  borderColor: bad ? 'rgba(248,113,113,0.5)' : 'var(--desk-border)',
                  background: bad ? 'rgba(127,29,29,0.22)' : 'rgba(2,6,23,0.24)',
                }}
              >
                <div className="min-w-[200px] flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{r.name}</span>
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-white/10">Tier {r.tier}</span>
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded font-medium"
                      style={{
                        background: bad ? 'rgba(239,68,68,0.28)' : 'rgba(34,197,94,0.22)',
                        color: bad ? '#fecaca' : '#86efac',
                      }}
                    >
                      {r.status}
                    </span>
                  </div>
                  <div className="text-[11px] opacity-65 mt-1 font-mono">
                    {r.pluginId}
                    {r.pid ? ` · PID ${r.pid}` : ''}
                    {r.workerPid ? ` · Worker ${r.workerPid}` : ''}
                    {` · CPU ${r.cpuPercent}% · MEM ${r.memoryMB}MB`}
                  </div>
                  {r.reason && <div className="text-[11px] text-red-200 mt-1">{r.reason}</div>}
                </div>

                <div className="flex items-center gap-1.5">
                  {r.tier === 2 && r.status === 'active' && (
                    <button
                      onClick={() => void rpc.invoke('sandbox.triggerTier2HangTest', r.pluginId)}
                      className="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-200 border border-amber-400/40 cursor-pointer flex items-center gap-1"
                    >
                      <ZapOff size={12} /> 测试死循环
                    </button>
                  )}
                  {bad && (
                    <button
                      onClick={() => {
                        onClose()
                        onAiRepair(r.pluginId, r.reason || '插件熔断异常')
                      }}
                      className="px-2.5 py-1 rounded-lg bg-sky-500/20 text-sky-200 border border-sky-400/40 cursor-pointer flex items-center gap-1"
                    >
                      <Wand2 size={12} /> AI 修复
                    </button>
                  )}
                  <button
                    onClick={() => {
                      void rpc.invoke('sandbox.killPlugin', r.pluginId, '手动熔断').then(refresh)
                    }}
                    className="px-2.5 py-1 rounded-lg bg-white/10 border border-white/15 cursor-pointer"
                  >
                    强杀
                  </button>
                  <button
                    onClick={() => {
                      void rpc.invoke('sandbox.restartPlugin', r.pluginId).then(refresh)
                    }}
                    className="px-2.5 py-1 rounded-lg bg-white/10 border border-white/15 cursor-pointer flex items-center gap-1"
                  >
                    <RotateCcw size={12} /> 重启
                  </button>
                  <button
                    onClick={() => {
                      void rpc.invoke('sandbox.destroyPlugin', r.pluginId).then(refresh)
                    }}
                    className="px-2.5 py-1 rounded-lg bg-red-500/20 text-red-200 border border-red-400/35 cursor-pointer"
                    title="销毁插件"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
