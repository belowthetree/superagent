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
import { motionClass } from '../motion'

export interface AiCreatorPanelProps {
  mode: 'create' | 'modify'
  initialPrompt?: string
  targetPlugin?: PluginRuntimeState | null
  /** Play the exit animation; the owner keeps rendering the panel until it is over. */
  exiting?: boolean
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

const TABS: Array<{ id: StudioTab; label: string; Icon: React.ComponentType<{ size?: number }> }> = [
  { id: 'studio', label: '造物生成', Icon: Sparkles },
  { id: 'llm', label: 'LLM 接缝', Icon: Cpu },
  { id: 'inspect', label: '自省快照', Icon: ScanSearch },
]

export const AiCreatorPanel: React.FC<AiCreatorPanelProps> = ({
  mode,
  initialPrompt = '',
  targetPlugin,
  exiting = false,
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
      className={`fixed inset-0 flex items-center justify-center p-4 desk-scrim ${motionClass(exiting, 'fade')}`}
      style={{ pointerEvents: exiting ? 'none' : undefined }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className={`w-full max-w-[740px] max-h-[84vh] flex flex-col overflow-hidden desk-material-strong ${motionClass(exiting, 'pop')}`}
      >
        {/* Toolbar */}
        <div
          className="flex items-center justify-between px-4 py-3"
          style={{ borderBottom: '1px solid var(--desk-separator)' }}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            {mode === 'modify' ? (
              <Wand2 size={18} style={{ color: 'var(--desk-accent)' }} />
            ) : (
              <Sparkles size={18} style={{ color: 'var(--desk-accent)' }} />
            )}
            <div className="min-w-0">
              <div className="desk-title truncate">
                {mode === 'modify'
                  ? `AI 局部魔改界面 · ${targetPlugin?.manifest.name ?? ''}`
                  : 'AI 造物台 · 一句话实时编译热挂载'}
              </div>
              <div className="text-[11px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                内置 esbuild 内存转译 · 1500ms 沙箱试挂载观察窗 · 最多 3 轮自愈修复
              </div>
            </div>
          </div>
          <button
            onClick={onClose}
            className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable shrink-0"
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-4 pt-3">
          <div className="desk-segmented w-full" role="tablist" aria-label="造物台标签页">
            {TABS.map(({ id, label, Icon }) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
                data-active={tab === id}
                className="desk-segmented-item desk-item flex-1"
              >
                <Icon size={12} />
                <span>{id === 'studio' && mode === 'modify' ? '源码魔改' : label}</span>
              </button>
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-4">
          {tab === 'studio' && (
            <>
              <div className="flex flex-wrap gap-1.5">
                {(mode === 'modify' ? AI_MODIFY_PRESETS : AI_CREATE_PRESETS).map((p) => (
                  <button
                    key={p.label}
                    onClick={() => setPrompt('prompt' in p ? p.prompt : p.instruction)}
                    className="desk-btn desk-btn-sm desk-btn-pill desk-pressable"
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
                className="desk-field resize-none leading-relaxed"
              />

              <div className="flex items-center justify-between gap-3 flex-wrap">
                <label
                  className="flex items-center gap-2 text-xs cursor-pointer"
                  style={{ color: 'var(--desk-text-secondary)' }}
                >
                  <input
                    type="checkbox"
                    checked={forceSelfHeal}
                    onChange={(e) => setForceSelfHeal(e.target.checked)}
                  />
                  <ShieldAlert size={13} style={{ color: 'var(--desk-warning)' }} />
                  <span>首轮故意注入语法错误（演示自动自愈循环）</span>
                </label>

                <button
                  onClick={handleSubmit}
                  disabled={isRunning || !prompt.trim()}
                  className="desk-btn desk-btn-primary desk-pressable"
                >
                  {isRunning ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  {isRunning ? '正在编译与试挂载...' : mode === 'modify' ? '生成并原地热替换' : '编译并挂载到桌面'}
                </button>
              </div>

              {/* Pipeline timeline */}
              {events.length > 0 && (
                <div className="rounded-xl p-3 flex flex-col gap-2 text-xs desk-card">
                  <div className="desk-label">编译与自愈流水线</div>
                  {events.map((ev, idx) => (
                    <div key={`${ev.jobId}-${idx}`} className="flex items-start gap-2">
                      {ev.stage === 'done' ? (
                        <CheckCircle2 size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--desk-success)' }} />
                      ) : ev.stage === 'failed' || ev.stage === 'healing' ? (
                        <AlertTriangle size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--desk-warning)' }} />
                      ) : (
                        <Loader2 size={14} className="shrink-0 mt-0.5 animate-spin" style={{ color: 'var(--desk-text-secondary)' }} />
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="desk-chip font-mono uppercase">{ev.stage}</span>
                          <span>{ev.message}</span>
                        </div>
                        {ev.error && (
                          <pre
                            className="text-[10px] mt-1 p-1.5 rounded overflow-x-auto whitespace-pre-wrap"
                            style={{
                              background: 'var(--desk-danger-soft)',
                              color: 'var(--desk-danger)',
                            }}
                          >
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
                  className="rounded-xl p-3 text-xs flex items-center justify-between gap-3"
                  style={{
                    background: 'var(--desk-success-soft)',
                    border: '1px solid color-mix(in srgb, var(--desk-success) 45%, transparent)',
                  }}
                >
                  <span>
                    已完成挂载：<strong>{lastResult.manifest?.name}</strong>
                    {lastResult.compileMs !== undefined ? ` · 编译 ${lastResult.compileMs}ms` : ''}
                    {lastResult.healed ? ` · 经 ${lastResult.attempts} 轮自愈` : ''}
                  </span>
                  <button onClick={onClose} className="desk-btn desk-btn-sm desk-pressable shrink-0">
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
                      className="desk-item p-3 rounded-xl text-left cursor-pointer"
                      style={{
                        background: selected ? 'var(--desk-accent-soft)' : 'var(--desk-bg-control)',
                        border: `1.5px solid ${selected ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      }}
                    >
                      <div className="font-semibold flex items-center justify-between">
                        <span>{p.label}</span>
                        {selected && <span className="desk-chip desk-chip-accent">当前启用</span>}
                      </div>
                      <div className="text-[11px] mt-1 truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                        {p.model} · {p.hasApiKey || p.provider === 'mock-demo' || p.provider === 'ollama' ? '就绪' : '待填 Key'}
                      </div>
                    </button>
                  )
                })}
              </div>

              {activeProv && activeProv.provider !== 'mock-demo' && (
                <div className="p-4 rounded-xl flex flex-col gap-3 desk-card">
                  <div className="font-semibold">配置 {activeProv.label}（写入 desk.patch.yml）</div>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>Base URL</span>
                    <input
                      value={editBaseUrl}
                      onChange={(e) => setEditBaseUrl(e.target.value)}
                      className="desk-field"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>Model</span>
                    <input
                      value={editModel}
                      onChange={(e) => setEditModel(e.target.value)}
                      className="desk-field"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span style={{ color: 'var(--desk-text-secondary)' }}>API Key（留空保留现有或读取环境变量）</span>
                    <input
                      type="password"
                      value={editApiKey}
                      onChange={(e) => setEditApiKey(e.target.value)}
                      className="desk-field"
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
                    className="desk-btn desk-btn-primary desk-pressable self-end"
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
                <div className="py-6 text-center" style={{ color: 'var(--desk-text-secondary)' }}>
                  正在拉取自省快照...
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div className="p-2.5 rounded-lg desk-card">
                      <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        活跃 Cordis 服务
                      </div>
                      <div className="text-lg font-bold tabular-nums">{inspectSnapshot.hostServices.length}</div>
                    </div>
                    <div className="p-2.5 rounded-lg desk-card">
                      <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        已暴露 RPC 接口
                      </div>
                      <div className="text-lg font-bold tabular-nums">{inspectSnapshot.rpcMethods.length}</div>
                    </div>
                    <div className="p-2.5 rounded-lg desk-card">
                      <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        事件总线 Topic
                      </div>
                      <div className="text-lg font-bold tabular-nums">{inspectSnapshot.busTopics.length}</div>
                    </div>
                    <div className="p-2.5 rounded-lg desk-card">
                      <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
                        推荐空闲坐标
                      </div>
                      <div className="text-[11px] font-mono mt-1">
                        {inspectSnapshot.suggestedFreeRect.x},{inspectSnapshot.suggestedFreeRect.y}
                      </div>
                    </div>
                  </div>
                  <pre className="p-3 rounded-xl text-[11px] font-mono overflow-x-auto max-h-[280px] desk-card">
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
