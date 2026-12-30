import React, { useEffect, useState } from 'react'
import { AlertTriangle, RotateCcw, Undo2, Play, Trash2, Power } from 'lucide-react'
import type { PluginRuntimeState, RecoverySnapshot, ThemeTokens } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import { applyThemeToDocument } from '../compositor/theme-engine'

export const RecoveryApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const { l } = useI18n()
  const [snapshot, setSnapshot] = useState<RecoverySnapshot | null>(null)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
  const [msg, setMsg] = useState('')

  const load = async () => {
    const [snap, list] = await Promise.all([
      rpc.invoke<RecoverySnapshot | null>('shell.getRecoverySnapshot').catch(() => null),
      rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins').catch(() => []),
    ])
    setSnapshot(snap)
    if (Array.isArray(list)) setPlugins(list)
  }

  useEffect(() => {
    // 逃生舱界面同样跟随当前主题，避免与主桌面出现两套配色。
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => s?.theme && applyThemeToDocument(s.theme, { animate: false }))
      .catch(() => undefined)
    const unsubTheme = rpc.on<ThemeTokens>('theme:changed', (t) => {
      if (t) applyThemeToDocument(t, { animate: false })
    })

    void load()
    const unsub = rpc.on<RecoverySnapshot>('recovery:snapshot', (s) => {
      setSnapshot(s)
      void load()
    })
    rpc.sendHeartbeat()
    return () => {
      unsubTheme()
      unsub()
    }
  }, [rpc])

  return (
    <div
      className="w-full h-full flex flex-col p-6 gap-4 overflow-y-auto"
      style={{ background: 'var(--desk-bg-sunken)', color: 'var(--desk-text-primary)' }}
    >
      <div className="flex items-start gap-3">
        <div
          className="w-11 h-11 rounded-[var(--desk-radius)] flex items-center justify-center shrink-0"
          style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
        >
          <AlertTriangle size={24} />
        </div>
        <div className="flex-1">
          <h1 className="text-lg font-bold">
            {l('superagent 紧急恢复中心 (Recovery Mode)', 'superagent Recovery Mode')}
          </h1>
          <p className="text-xs mt-1" style={{ color: 'var(--desk-text-secondary)' }}>
            {snapshot?.reason ||
              l(
                '可用于回滚 desk.patch.yml、排查异常插件或重启微内核。',
                'Roll back desk.patch.yml, inspect plugins, or reboot the kernel.'
              )}
          </p>
          {snapshot?.rolledBack && (
            <div
              className="mt-2 inline-block px-2.5 py-1 rounded-[var(--desk-radius-xs)] text-xs"
              style={{ background: 'var(--desk-success-soft)', color: 'var(--desk-success)' }}
            >
              {l(
                '看门狗已自动回滚最近一次 desk.patch.yml 变更',
                'Watchdog automatically rolled back the latest desk.patch.yml change'
              )}
            </div>
          )}
        </div>
      </div>

      {msg && (
        <div
          className="px-3 py-2 rounded-[var(--desk-radius-sm)] text-xs"
          style={{
            background: 'var(--desk-info-soft)',
            border: '1px solid var(--desk-border)',
            color: 'var(--desk-info)',
          }}
        >
          {msg}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button
          onClick={async () => {
            const ok = await rpc.invoke<boolean>('config.rollbackPatch')
            setMsg(
              ok
                ? l('已回滚至上一版 desk.patch.yml.bak', 'Rolled back to previous desk.patch.yml.bak')
                : l('暂无可回滚的备份文件', 'No backup file available to roll back')
            )
            await load()
          }}
          className="desk-btn desk-pressable"
        >
          <Undo2 size={14} /> {l('回滚 desk.patch.yml', 'Rollback desk.patch.yml')}
        </button>
        <button
          onClick={async () => {
            await rpc.invoke('shell.rebootHost')
            setMsg(l('已完成进程内 Cordis 微内核热重启', 'In-process Cordis kernel rebooted'))
            await load()
          }}
          className="desk-btn desk-pressable"
        >
          <RotateCcw size={14} /> {l('热重启微内核', 'Reboot Kernel')}
        </button>
        <button
          onClick={() => void rpc.invoke('shell.exitPanicMode')}
          className="desk-btn desk-btn-primary desk-pressable"
        >
          <Play size={14} /> {l('恢复并显示桌面', 'Resume Desktop')}
        </button>
        <button
          onClick={() => void rpc.invoke('shell.quit')}
          className="desk-btn desk-btn-danger desk-pressable ml-auto"
        >
          <Power size={14} /> {l('完全退出', 'Quit')}
        </button>
      </div>

      <div className="desk-card p-4 flex flex-col gap-2">
        <div className="desk-label">{l('已注册插件排查', 'Registered Plugins')}</div>
        {plugins.map((p) => (
          <div
            key={p.manifest.id}
            className="flex items-center justify-between gap-2 p-2.5 rounded-[var(--desk-radius-sm)] text-xs"
            style={{
              background: 'var(--desk-bg-control)',
              border: '1px solid var(--desk-border)',
            }}
          >
            <div>
              <div className="font-medium">
                {p.manifest.name}{' '}
                <span className="desk-chip">
                  Tier {p.manifest.tier} · {p.status}
                </span>
              </div>
              <div
                className="text-[11px] font-mono"
                style={{ color: 'var(--desk-text-tertiary)' }}
              >
                {p.manifest.id}
              </div>
              {p.lastError && (
                <div className="text-[11px] mt-0.5" style={{ color: 'var(--desk-danger)' }}>
                  {p.lastError}
                </div>
              )}
            </div>
            <div className="flex gap-1.5">
              <button
                onClick={async () => {
                  await rpc.invoke('config.setPluginEnabled', p.manifest.id, !p.enabled)
                  setMsg(
                    p.enabled
                      ? l('已禁用 {name}', 'Disabled {name}', { name: p.manifest.name })
                      : l('已启用 {name}', 'Enabled {name}', { name: p.manifest.name })
                  )
                  await load()
                }}
                className="desk-btn desk-btn-sm desk-pressable"
              >
                {p.enabled ? l('禁用', 'Disable') : l('启用', 'Enable')}
              </button>
              <button
                onClick={async () => {
                  await rpc.invoke('sandbox.destroyPlugin', p.manifest.id)
                  setMsg(l('已删除 {name}', 'Destroyed {name}', { name: p.manifest.name }))
                  await load()
                }}
                className="desk-btn desk-btn-sm desk-btn-danger desk-btn-icon desk-pressable"
                title={l('删除插件', 'Destroy plugin')}
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
