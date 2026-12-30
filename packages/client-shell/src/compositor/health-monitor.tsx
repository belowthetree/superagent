import React, { useEffect, useState } from 'react'
import { X, ShieldCheck, ZapOff, RotateCcw, Trash2, Wand2, RefreshCw, Plug } from 'lucide-react'
import type { McpServerHealth, ProcessHealthInfo } from '@superagent/shared'
import { motionClass, useI18n } from '@superagent/builtin-plugins/client/core'
import type { HostRpcService } from '../client-kernel'

interface HealthMonitorProps {
  open: boolean
  /** 播放退场动画；调用方会保持 `open` 为 true 直至动画结束。 */
  exiting?: boolean
  rpc: HostRpcService
  onClose: () => void
  onAiRepair: (pluginId: string, errorMessage: string) => void
}

export const HealthMonitor: React.FC<HealthMonitorProps> = ({
  open,
  exiting = false,
  rpc,
  onClose,
  onAiRepair,
}) => {
  const { l, t } = useI18n()
  const [rows, setRows] = useState<ProcessHealthInfo[]>([])
  const [mcpRows, setMcpRows] = useState<McpServerHealth[]>([])

  const refresh = () => {
    void rpc
      .invoke<ProcessHealthInfo[]>('sandbox.getHealthList')
      .then((list) => {
        if (Array.isArray(list)) setRows(list)
      })
      .catch(() => undefined)
    void rpc
      .invoke<McpServerHealth[]>('agent.getMcpHealth')
      .then((list) => {
        if (Array.isArray(list)) setMcpRows(list)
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
      className={`fixed inset-0 flex items-center justify-center p-4 desk-scrim ${motionClass(exiting, 'fade')}`}
      style={{ zIndex: 1100, pointerEvents: exiting ? 'none' : undefined }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        data-desk-panel
        className={`w-full max-w-[760px] max-h-[calc(var(--desk-overlay-vh,100vh)_*_0.8)] flex flex-col overflow-hidden desk-material-strong ${motionClass(exiting, 'pop')}`}
      >
        <div
          className="flex items-center justify-between px-4 py-3"
          style={{ borderBottom: '1px solid var(--desk-separator)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldCheck size={18} style={{ color: 'var(--desk-accent)' }} />
            <div className="min-w-0">
              <div className="desk-title truncate">
                {l('三级沙箱进程监控与熔断台', 'Sandbox Process Monitor & Circuit Breaker')}
              </div>
              <div className="text-[11px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                {l(
                  '实时采样 Tier 0/1/2 CPU 与内存 · 死循环心跳超时自动强杀隔离',
                  'Live Tier 0/1/2 CPU & memory · auto-kills unresponsive loops'
                )}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={refresh}
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
              title={t('common.refresh')}
              aria-label={t('common.refresh')}
            >
              <RefreshCw size={14} />
            </button>
            <button
              onClick={onClose}
              className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable"
              title={t('common.close')}
              aria-label={t('common.close')}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-2 text-xs">
          {rows.map((r) => {
            const bad = r.status === 'circuit-broken' || r.status === 'error'
            return (
              <div
                key={r.pluginId}
                className="p-3 rounded-xl desk-card flex items-center justify-between gap-3 flex-wrap"
                style={
                  bad
                    ? { borderColor: 'var(--desk-danger)', background: 'var(--desk-danger-soft)' }
                    : undefined
                }
              >
                <div className="min-w-[200px] flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{r.name}</span>
                    <span className="desk-chip">Tier {r.tier}</span>
                    <span className={`desk-chip ${bad ? 'desk-chip-danger' : 'desk-chip-success'}`}>
                      {r.status}
                    </span>
                  </div>
                  <div className="text-[11px] mt-1 font-mono" style={{ color: 'var(--desk-text-secondary)' }}>
                    {r.pluginId}
                    {r.pid ? ` · PID ${r.pid}` : ''}
                    {r.workerPid ? ` · Worker ${r.workerPid}` : ''}
                    {` · CPU ${r.cpuPercent}% · MEM ${r.memoryMB}MB`}
                  </div>
                  {r.reason && (
                    <div className="text-[11px] mt-1" style={{ color: 'var(--desk-danger)' }}>
                      {r.reason}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  {r.tier === 2 && r.status === 'active' && (
                    <button
                      onClick={() => void rpc.invoke('sandbox.triggerTier2HangTest', r.pluginId)}
                      className="desk-btn desk-btn-sm desk-btn-danger desk-pressable"
                    >
                      <ZapOff size={12} /> {l('测试死循环', 'Test Hang')}
                    </button>
                  )}
                  {bad && (
                    <button
                      onClick={() => {
                        onClose()
                        onAiRepair(r.pluginId, r.reason || l('插件熔断异常', 'Plugin circuit-broken'))
                      }}
                      className="desk-btn desk-btn-sm desk-btn-primary desk-pressable"
                    >
                      <Wand2 size={12} /> {l('AI 修复', 'AI Repair')}
                    </button>
                  )}
                  <button
                    onClick={() => {
                      void rpc.invoke('sandbox.killPlugin', r.pluginId, l('手动熔断', 'Manual kill')).then(refresh)
                    }}
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    {l('强杀', 'Kill')}
                  </button>
                  <button
                    onClick={() => {
                      void rpc.invoke('sandbox.restartPlugin', r.pluginId).then(refresh)
                    }}
                    className="desk-btn desk-btn-sm desk-pressable"
                  >
                    <RotateCcw size={12} /> {l('重启', 'Restart')}
                  </button>
                  <button
                    onClick={() => {
                      void rpc.invoke('sandbox.destroyPlugin', r.pluginId).then(refresh)
                    }}
                    className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                    title={l('销毁插件', 'Destroy plugin')}
                    aria-label={l('销毁插件', 'Destroy plugin')}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </div>
            )
          })}

          <div
            className="mt-3 pt-3 flex flex-col gap-2"
            style={{ borderTop: '1px solid var(--desk-separator)' }}
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 font-semibold text-xs">
                <Plug size={13} style={{ color: 'var(--desk-accent)' }} />
                <span>{l('MCP 外部工具服务', 'MCP External Tool Servers')}</span>
              </div>
              <button
                onClick={() => {
                  void rpc
                    .invoke<McpServerHealth[]>('agent.reloadMcpServers')
                    .then((list) => Array.isArray(list) && setMcpRows(list))
                    .catch(() => undefined)
                }}
                className="desk-btn desk-btn-sm desk-pressable"
              >
                <RefreshCw size={11} /> {l('重连 MCP', 'Reload MCP')}
              </button>
            </div>
            {mcpRows.length === 0 ? (
              <div className="text-[11px] p-3 rounded-xl desk-card" style={{ color: 'var(--desk-text-secondary)' }}>
                {l(
                  '暂未启用 MCP 服务（可在 desk.patch.yml 的 agent.mcpServers 中配置）',
                  'No MCP servers configured (add entries under agent.mcpServers in desk.patch.yml)'
                )}
              </div>
            ) : (
              mcpRows.map((m) => {
                const bad = m.status === 'error'
                return (
                  <div
                    key={m.serverId}
                    className="p-2.5 rounded-xl desk-card flex items-center justify-between gap-2"
                    style={
                      bad
                        ? { borderColor: 'var(--desk-danger)', background: 'var(--desk-danger-soft)' }
                        : undefined
                    }
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold">{m.serverId}</span>
                        <span className="desk-chip">{m.transport}</span>
                        <span
                          className={`desk-chip ${
                            m.status === 'connected' ? 'desk-chip-success' : bad ? 'desk-chip-danger' : ''
                          }`}
                        >
                          {m.status}
                        </span>
                      </div>
                      <div className="text-[11px] mt-0.5 font-mono" style={{ color: 'var(--desk-text-secondary)' }}>
                        {l('{count} 工具', '{count} tools', { count: m.toolCount })}
                        {m.latencyMs !== undefined ? ` · ${m.latencyMs}ms` : ''}
                        {m.pid ? ` · PID ${m.pid}` : ''}
                      </div>
                      {m.lastError && (
                        <div className="text-[11px] mt-0.5" style={{ color: 'var(--desk-danger)' }}>
                          {m.lastError}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
