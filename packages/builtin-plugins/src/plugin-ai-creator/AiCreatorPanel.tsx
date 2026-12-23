import React, { useEffect, useState } from 'react'
import {
  Sparkles,
  X,
  Wand2,
  Cpu,
  ScanSearch,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  ShieldAlert,
} from 'lucide-react'
import type {
  AiPipelineEvent,
  AiPipelineResult,
  DesktopInspectSnapshot,
  LlmProviderConfig,
  PluginRuntimeState,
} from '@superagent/shared'
import { AI_CREATE_PRESETS, AI_MODIFY_PRESETS } from './presets'

export interface AiCreatorPanelProps {
  mode: 'create' | 'modify'
  initialPrompt?: string
  targetPlugin?: PluginRuntimeState | null
  events: AiPipelineEvent[]
  lastResult: AiPipelineResult | null
  isRunning: boolean
  providers: LlmProviderConfig[]
  activeProviderId: string
  inspectSnapshot: DesktopInspectSnapshot | null
  onClose: () => void
  onGenerate: (prompt: string, forceSelfHealDemo: boolean) => void
  onModify: (pluginId: string, instruction: string, forceSelfHealDemo: boolean) => void
  onSelectProvider: (id: string) => void
  onSaveProvider: (cfg: Omit<LlmProviderConfig, 'hasApiKey'>) => void
  onRefreshInspect: () => void
}

type StudioTab = 'studio' | 'llm' | 'inspect'

export const AiCreatorPanel: React.FC<AiCreatorPanelProps> = ({
  mode,
  initialPrompt = '',
  targetPlugin,
  events,
  lastResult,
  isRunning,
  providers,
  activeProviderId,
  inspectSnapshot,
  onClose,
  onGenerate,
  onModify,
  onSelectProvider,
  onSaveProvider,
  onRefreshInspect,
}) => {
  const [tab, setTab] = useState<StudioTab>('studio')
  const [prompt, setPrompt] = useState(
    initialPrompt ||
      (mode === 'modify'
        ? '将当前挂件按钮布局改为环形菜单并保留原有存储数据'
        : '做一个监控剪贴板代码块并一键格式化收藏的桌面挂件')
  )
  const [forceSelfHeal, setForceSelfHeal] = useState(false)

  // Provider edit form state
  const activeProv = providers.find((p) => p.id === activeProviderId) ?? providers[0]
  const [editBaseUrl, setEditBaseUrl] = useState(activeProv?.baseUrl ?? '')
  const [editModel, setEditModel] = useState(activeProv?.model ?? '')
  const [editApiKey, setEditApiKey] = useState('')

  useEffect(() => {
    if (activeProv) {
      setEditBaseUrl(activeProv.baseUrl)
      setEditModel(activeProv.model)
      setEditApiKey('')
    }
  }, [activeProv?.id])

  useEffect(() => {
    if (tab === 'inspect') {
      onRefreshInspect()
    }
  }, [tab, onRefreshInspect])

  const handleSubmit = () => {
    if (isRunning || !prompt.trim()) return
    if (mode === 'modify' && targetPlugin) {
      onModify(targetPlugin.manifest.id, prompt.trim(), forceSelfHeal)
    } else {
      onGenerate(prompt.trim(), forceSelfHeal)
    }
  }

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-4"
      style={{ background: 'rgba(2, 6, 23, 0.45)', backdropFilter: 'blur(6px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="w-full max-w-[740px] max-h-[84vh] flex flex-col overflow-hidden"
        style={{
          background: 'var(--desk-bg-surface-strong)',
          backdropFilter: 'blur(var(--desk-blur))',
          border: '1px solid var(--desk-border-active)',
          borderRadius: 'calc(var(--desk-radius) + 4px)',
          boxShadow: 'var(--desk-shadow)',
          color: 'var(--desk-text-primary)',
        }}
      >
        {/* Header */}
        <div
          className="flex items-center justify-between px-5 py-3.5 border-b"
          style={{ borderColor: 'var(--desk-border)' }}
        >
          <div className="flex items-center gap-2.5">
            {mode === 'modify' ? (
              <Wand2 size={18} style={{ color: 'var(--desk-accent)' }} />
            ) : (
              <Sparkles size={18} style={{ color: 'var(--desk-accent)' }} />
            )}
            <div>
              <div className="text-sm font-semibold">
                {mode === 'modify'
                  ? `AI 局部魔改界面 · ${targetPlugin?.manifest.name ?? ''}`
                  : 'AI 造物台 · 一句话实时编译热挂载'}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                内置 esbuild 内存转译 · 1500ms 沙箱试挂载观察窗 · 最多 3 轮自愈修复
              </div>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg opacity-70 hover:opacity-100 cursor-pointer">
            <X size={16} />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1 px-5 pt-3 border-b" style={{ borderColor: 'var(--desk-border)' }}>
          {[
            { id: 'studio', label: mode === 'modify' ? '源码魔改' : '造物生成', Icon: Sparkles },
            { id: 'llm', label: 'LLM 能力接缝', Icon: Cpu },
            { id: 'inspect', label: '运行时自省快照', Icon: ScanSearch },
          ].map(({ id, label, Icon }) => {
            const active = tab === id
            return (
              <button
                key={id}
                onClick={() => setTab(id as StudioTab)}
                className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition cursor-pointer"
                style={{
                  borderColor: active ? 'var(--desk-accent)' : 'transparent',
                  color: active ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                }}
              >
                <Icon size={13} />
                {label}
              </button>
            )
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 flex flex-col gap-4">
          {tab === 'studio' && (
            <>
              <div className="flex flex-wrap gap-2">
                {(mode === 'modify' ? AI_MODIFY_PRESETS : AI_CREATE_PRESETS).map((p) => (
                  <button
                    key={p.label}
                    onClick={() => setPrompt('prompt' in p ? p.prompt : p.instruction)}
                    className="px-2.5 py-1 rounded-full text-[11px] cursor-pointer transition hover:brightness-110"
                    style={{
                      background: 'rgba(148,163,184,0.12)',
                      border: '1px solid var(--desk-border)',
                      color: 'var(--desk-text-primary)',
                    }}
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                rows={4}
                placeholder={mode === 'modify' ? '描述你想如何修改当前挂件的 UI 或交互...' : '描述你想创建的桌面挂件...'}
                className="w-full rounded-xl p-3 text-sm outline-none resize-none"
                style={{
                  background: 'rgba(2,6,23,0.35)',
                  border: '1px solid var(--desk-border)',
                  color: 'var(--desk-text-primary)',
                }}
              />

              <div className="flex items-center justify-between gap-3 flex-wrap">
                <label className="flex items-center gap-2 text-xs cursor-pointer" style={{ color: 'var(--desk-text-secondary)' }}>
                  <input
                    type="checkbox"
                    checked={forceSelfHeal}
                    onChange={(e) => setForceSelfHeal(e.target.checked)}
                  />
                  <ShieldAlert size={13} style={{ color: '#fbbf24' }} />
                  <span>首轮故意注入语法错误（演示自动自愈循环）</span>
                </label>

                <button
                  onClick={handleSubmit}
                  disabled={isRunning || !prompt.trim()}
                  className="flex items-center gap-2 px-5 py-2 rounded-xl text-xs font-semibold cursor-pointer disabled:opacity-50"
                  style={{
                    background: 'var(--desk-accent)',
                    color: '#08101e',
                  }}
                >
                  {isRunning ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  {isRunning ? '正在编译与试挂载...' : mode === 'modify' ? '生成并原地热替换' : '编译并挂载到桌面'}
                </button>
              </div>

              {/* Pipeline timeline */}
              {events.length > 0 && (
                <div
                  className="rounded-xl p-3 flex flex-col gap-2 text-xs"
                  style={{ background: 'rgba(2,6,23,0.32)', border: '1px solid var(--desk-border)' }}
                >
                  <div className="text-[11px] font-semibold opacity-75">编译与自愈流水线</div>
                  {events.map((ev, idx) => (
                    <div key={`${ev.jobId}-${idx}`} className="flex items-start gap-2">
                      {ev.stage === 'done' ? (
                        <CheckCircle2 size={14} className="shrink-0 mt-0.5" style={{ color: '#4ade80' }} />
                      ) : ev.stage === 'failed' || ev.stage === 'healing' ? (
                        <AlertTriangle size={14} className="shrink-0 mt-0.5" style={{ color: '#fbbf24' }} />
                      ) : (
                        <Loader2 size={14} className="shrink-0 mt-0.5 opacity-70" />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[10px] uppercase opacity-60">[{ev.stage}]</span>
                          <span>{ev.message}</span>
                        </div>
                        {ev.error && (
                          <pre className="text-[10px] mt-1 p-1.5 rounded bg-black/30 overflow-x-auto text-amber-200 whitespace-pre-wrap">
                            {ev.error}
                          </pre>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {lastResult?.ok && (
                <div
                  className="rounded-xl p-3 text-xs flex items-center justify-between"
                  style={{
                    background: 'rgba(22,163,74,0.16)',
                    border: '1px solid rgba(74,222,128,0.45)',
                    color: '#bbf7d0',
                  }}
                >
                  <span>
                    已完成挂载：<strong>{lastResult.manifest?.name}</strong>
                    {lastResult.compileMs !== undefined ? ` · 编译 ${lastResult.compileMs}ms` : ''}
                    {lastResult.healed ? ` · 经 ${lastResult.attempts} 轮自愈` : ''}
                  </span>
                  <button
                    onClick={onClose}
                    className="px-3 py-1 rounded-lg bg-emerald-400/20 hover:bg-emerald-400/30 cursor-pointer"
                  >
                    返回桌面查看
                  </button>
                </div>
              )}
            </>
          )}

          {tab === 'llm' && (
            <div className="flex flex-col gap-3 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {providers.map((p) => {
                  const selected = p.id === activeProviderId
                  return (
                    <button
                      key={p.id}
                      onClick={() => onSelectProvider(p.id)}
                      className="p-3 rounded-xl text-left cursor-pointer transition"
                      style={{
                        background: selected ? 'var(--desk-accent-soft)' : 'rgba(2,6,23,0.28)',
                        border: `1px solid ${selected ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
                      }}
                    >
                      <div className="font-semibold flex items-center justify-between">
                        <span>{p.label}</span>
                        {selected && <span className="text-[10px]" style={{ color: 'var(--desk-accent)' }}>当前启用</span>}
                      </div>
                      <div className="text-[11px] opacity-65 mt-1 truncate">{p.model} · {p.hasApiKey || p.provider === 'mock-demo' || p.provider === 'ollama' ? '就绪' : '待填 Key'}</div>
                    </button>
                  )
                })}
              </div>

              {activeProv && activeProv.provider !== 'mock-demo' && (
                <div
                  className="p-4 rounded-xl flex flex-col gap-3"
                  style={{ background: 'rgba(2,6,23,0.3)', border: '1px solid var(--desk-border)' }}
                >
                  <div className="font-semibold">配置 {activeProv.label}（写入 desk.patch.yml）</div>
                  <label className="flex flex-col gap-1">
                    <span className="opacity-70">Base URL</span>
                    <input
                      value={editBaseUrl}
                      onChange={(e) => setEditBaseUrl(e.target.value)}
                      className="rounded-lg px-3 py-1.5 bg-black/30 border outline-none"
                      style={{ borderColor: 'var(--desk-border)' }}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="opacity-70">Model</span>
                    <input
                      value={editModel}
                      onChange={(e) => setEditModel(e.target.value)}
                      className="rounded-lg px-3 py-1.5 bg-black/30 border outline-none"
                      style={{ borderColor: 'var(--desk-border)' }}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="opacity-70">API Key（留空保留现有或读取环境变量）</span>
                    <input
                      type="password"
                      value={editApiKey}
                      onChange={(e) => setEditApiKey(e.target.value)}
                      placeholder="sk-..."
                      className="rounded-lg px-3 py-1.5 bg-black/30 border outline-none"
                      style={{ borderColor: 'var(--desk-border)' }}
                    />
                  </label>
                  <button
                    onClick={() =>
                      onSaveProvider({
                        id: activeProv.id,
                        provider: activeProv.provider,
                        label: activeProv.label,
                        baseUrl: editBaseUrl,
                        model: editModel,
                        apiKey: editApiKey || undefined,
                      })
                    }
                    className="self-end px-4 py-1.5 rounded-lg font-semibold cursor-pointer"
                    style={{ background: 'var(--desk-accent)', color: '#08101e' }}
                  >
                    保存配置
                  </button>
                </div>
              )}
            </div>
          )}

          {tab === 'inspect' && (
            <div className="flex flex-col gap-3 text-xs">
              {!inspectSnapshot ? (
                <div className="py-6 text-center opacity-70">正在拉取自省快照...</div>
              ) : (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div className="p-2.5 rounded-lg border" style={{ borderColor: 'var(--desk-border)' }}>
                      <div className="opacity-60 text-[10px]">活跃 Cordis 服务</div>
                      <div className="text-lg font-bold">{inspectSnapshot.hostServices.length}</div>
                    </div>
                    <div className="p-2.5 rounded-lg border" style={{ borderColor: 'var(--desk-border)' }}>
                      <div className="opacity-60 text-[10px]">已暴露 RPC 接口</div>
                      <div className="text-lg font-bold">{inspectSnapshot.rpcMethods.length}</div>
                    </div>
                    <div className="p-2.5 rounded-lg border" style={{ borderColor: 'var(--desk-border)' }}>
                      <div className="opacity-60 text-[10px]">事件总线 Topic</div>
                      <div className="text-lg font-bold">{inspectSnapshot.busTopics.length}</div>
                    </div>
                    <div className="p-2.5 rounded-lg border" style={{ borderColor: 'var(--desk-border)' }}>
                      <div className="opacity-60 text-[10px]">推荐空闲坐标</div>
                      <div className="text-[11px] font-mono mt-1">
                        {inspectSnapshot.suggestedFreeRect.x},{inspectSnapshot.suggestedFreeRect.y}
                      </div>
                    </div>
                  </div>
                  <pre
                    className="p-3 rounded-xl text-[11px] font-mono overflow-x-auto max-h-[280px]"
                    style={{ background: 'rgba(2,6,23,0.45)', border: '1px solid var(--desk-border)' }}
                  >
                    {JSON.stringify(
                      {
                        hostServices: inspectSnapshot.hostServices,
                        busTopics: inspectSnapshot.busTopics,
                        rpcMethods: inspectSnapshot.rpcMethods,
                        installedPlugins: inspectSnapshot.installedPlugins,
                      },
                      null,
                      2
                    )}
                  </pre>
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
