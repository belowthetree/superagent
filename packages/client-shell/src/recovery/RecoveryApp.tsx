import React, { useEffect, useState } from 'react'
import { AlertTriangle, RotateCcw, Undo2, Play, Trash2, Power } from 'lucide-react'
import type { PluginRuntimeState, RecoverySnapshot } from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useI18n } from '@superagent/builtin-plugins/client/core'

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
    void load()
    const unsub = rpc.on<RecoverySnapshot>('recovery:snapshot', (s) => {
      setSnapshot(s)
      void load()
    })
    rpc.sendHeartbeat()
    return unsub
  }, [rpc])

  return (
    <div className="w-full h-full bg-slate-950 text-slate-100 flex flex-col p-6 gap-4 overflow-y-auto">
      <div className="flex items-start gap-3">
        <div className="w-11 h-11 rounded-xl bg-amber-500/20 text-amber-300 flex items-center justify-center shrink-0">
          <AlertTriangle size={24} />
        </div>
        <div className="flex-1">
          <h1 className="text-lg font-bold">
            {l('superagent 紧急恢复中心 (Recovery Mode)', 'superagent Recovery Mode')}
          </h1>
          <p className="text-xs text-slate-400 mt-1">
            {snapshot?.reason ||
              l(
                '可用于回滚 desk.patch.yml、排查异常插件或重启微内核。',
                'Roll back desk.patch.yml, inspect plugins, or reboot the kernel.'
              )}
          </p>
          {snapshot?.rolledBack && (
            <div className="mt-2 inline-block px-2.5 py-1 rounded bg-emerald-500/20 text-emerald-300 text-xs">
              {l(
                '看门狗已自动回滚最近一次 desk.patch.yml 变更',
                'Watchdog automatically rolled back the latest desk.patch.yml change'
              )}
            </div>
          )}
        </div>
      </div>

      {msg && (
        <div className="px-3 py-2 rounded-lg bg-sky-500/20 border border-sky-400/35 text-xs text-sky-200">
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
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-xs cursor-pointer"
        >
          <Undo2 size={14} /> {l('回滚 desk.patch.yml', 'Rollback desk.patch.yml')}
        </button>
        <button
          onClick={async () => {
            await rpc.invoke('shell.rebootHost')
            setMsg(l('已完成进程内 Cordis 微内核热重启', 'In-process Cordis kernel rebooted'))
            await load()
          }}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-800 border border-slate-700 text-xs cursor-pointer"
        >
          <RotateCcw size={14} /> {l('热重启微内核', 'Reboot Kernel')}
        </button>
        <button
          onClick={() => void rpc.invoke('shell.exitPanicMode')}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sky-500 text-slate-950 font-semibold text-xs cursor-pointer"
        >
          <Play size={14} /> {l('恢复并显示桌面', 'Resume Desktop')}
        </button>
        <button
          onClick={() => void rpc.invoke('shell.quit')}
          className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-red-600/25 border border-red-500/40 text-red-200 text-xs cursor-pointer ml-auto"
        >
          <Power size={14} /> {l('完全退出', 'Quit')}
        </button>
      </div>

      <div className="border border-slate-800 rounded-xl p-4 flex flex-col gap-2">
        <div className="text-xs font-semibold text-slate-300">{l('已注册插件排查', 'Registered Plugins')}</div>
        {plugins.map((p) => (
          <div
            key={p.manifest.id}
            className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-900 border border-slate-800 text-xs"
          >
            <div>
              <div className="font-medium">
                {p.manifest.name}{' '}
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-400">
                  Tier {p.manifest.tier} · {p.status}
                </span>
              </div>
              <div className="text-[11px] text-slate-500 font-mono">{p.manifest.id}</div>
              {p.lastError && <div className="text-[11px] text-red-300 mt-0.5">{p.lastError}</div>}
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
                className="px-2.5 py-1 rounded bg-slate-800 border border-slate-700 cursor-pointer"
              >
                {p.enabled ? l('禁用', 'Disable') : l('启用', 'Enable')}
              </button>
              <button
                onClick={async () => {
                  await rpc.invoke('sandbox.destroyPlugin', p.manifest.id)
                  setMsg(l('已删除 {name}', 'Destroyed {name}', { name: p.manifest.name }))
                  await load()
                }}
                className="px-2 py-1 rounded bg-red-500/20 border border-red-400/35 text-red-200 cursor-pointer"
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
