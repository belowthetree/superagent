import React, { useEffect, useState } from 'react'
import {
  X,
  Sliders,
  Palette,
  Info,
  Download,
  Upload,
  Check,
  Columns2,
  LayoutGrid,
  Move,
  Maximize2,
  ChevronDown,
  Plus,
} from 'lucide-react'
import {
  PERMISSION_LABELS,
  THEME_PRESETS,
  type LayoutMode,
  type PluginRuntimeState,
  type SceneGraph,
  type SceneNode,
  type ThemePresetId,
  type ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'

interface EditInspectorProps {
  scene: SceneGraph
  plugins: PluginRuntimeState[]
  selectedNode: SceneNode | null
  selectedPlugin: PluginRuntimeState | null
  rpc: HostRpcService
  onClose: () => void
  onChangeLayoutMode: (mode: string) => void
  onSetThemePreset: (preset: ThemePresetId) => void
  onUpdateThemeToken: (key: keyof ThemeTokens, value: string) => void
  onUpdateNodeProp: (nodeId: string, key: string, value: unknown) => void
  onUpdateNode: (nodeId: string, patch: Partial<SceneNode>) => void
  onUpdateWallpaperProps: (patch: Record<string, unknown>) => void
  onMountPlugin: (plugin: PluginRuntimeState) => void
  onOpenAiModify: (pluginId: string) => void
  onRefreshPlugins: () => void
}

const PRESET_LIST: Array<{ id: ThemePresetId; name: string }> = [
  { id: 'glass-dark', name: '深色毛玻璃' },
  { id: 'glass-light', name: '浅色毛玻璃' },
  { id: 'pixel-retro', name: '像素复古' },
  { id: 'cyber-neon', name: '赛博霓虹' },
]

const DEFAULT_LAYOUT_MODES: Array<{ id: string; label: string }> = [
  { id: 'free', label: '自由窗口' },
  { id: 'tiling', label: 'Dwindle 平铺' },
  { id: 'grid', label: '网格布局' },
  { id: 'monocle', label: '单窗堆叠' },
]

export const EditInspector: React.FC<EditInspectorProps> = ({
  scene,
  plugins,
  selectedNode,
  selectedPlugin,
  rpc,
  onClose,
  onChangeLayoutMode,
  onSetThemePreset,
  onUpdateThemeToken,
  onUpdateNodeProp,
  onUpdateNode,
  onUpdateWallpaperProps,
  onMountPlugin,
  onOpenAiModify,
  onRefreshPlugins,
}) => {
  const [tab, setTab] = useState<'props' | 'theme' | 'info'>('props')
  const [sourcePreview, setSourcePreview] = useState<string>('')
  const [hasEditableSource, setHasEditableSource] = useState<boolean>(true)
  const [layoutModes, setLayoutModes] = useState<Array<{ id: string; label: string }>>(DEFAULT_LAYOUT_MODES)
  const [statusMsg, setStatusMsg] = useState<string>('')

  useEffect(() => {
    let cancelled = false
    void rpc
      .invoke<Array<{ id: string; label: string }>>('wm.listStrategies')
      .then((list) => {
        if (!cancelled && Array.isArray(list) && list.length > 0) {
          setLayoutModes(list)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [rpc])

  useEffect(() => {
    setSourcePreview('')
    if (!selectedPlugin) {
      setHasEditableSource(false)
      return
    }
    let cancelled = false
    setHasEditableSource(selectedPlugin.manifest.buildMode !== 'prebuilt-bundle')
    void rpc
      .invoke<{ sourceTsx: string } | null>('ai.getPluginSource', selectedPlugin.manifest.id)
      .then((res) => {
        if (cancelled) return
        const src = res?.sourceTsx ?? ''
        setSourcePreview(src)
        setHasEditableSource(Boolean(src.trim()))
      })
      .catch(() => {
        if (!cancelled) setHasEditableSource(selectedPlugin.manifest.buildMode !== 'prebuilt-bundle')
      })
    return () => {
      cancelled = true
    }
  }, [selectedPlugin?.manifest.id, selectedPlugin?.manifest.buildMode, rpc])

  const handleExportDeskp = async () => {
    if (!selectedPlugin) return
    try {
      const rpcMethod =
        selectedPlugin.manifest.buildMode === 'prebuilt-bundle' ? 'plugin.exportDeskpV2' : 'plugin.exportDeskp'
      const pkg = await rpc.invoke<Record<string, unknown>>(rpcMethod, selectedPlugin.manifest.id)
      const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${selectedPlugin.manifest.id}.deskp`
      a.click()
      URL.revokeObjectURL(url)
      setStatusMsg(
        rpcMethod === 'plugin.exportDeskpV2' ? '已导出预构建 .deskp v2 插件包' : '已导出 .deskp 插件包'
      )
    } catch (e) {
      setStatusMsg(`导出失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const handleImportDeskp = () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.deskp,.json'
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return
      try {
        const text = await file.text()
        const state = await rpc.invoke<PluginRuntimeState>('plugin.importDeskp', text)
        onRefreshPlugins()
        onMountPlugin(state)
        setStatusMsg(`已导入并挂载 ${state.manifest.name}`)
      } catch (e) {
        setStatusMsg(`导入失败: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    input.click()
  }

  const widgetPlugins = plugins.filter((p) => p.manifest.tier === 1 || p.manifest.tier === 2)
  const schemaEntries = Object.entries(selectedPlugin?.manifest.propsSchema ?? {})
  const isLightTheme = scene.theme.presetId === 'glass-light'
  const selectBg = isLightTheme ? '#f8fafc' : '#0f172a'
  const selectColor = isLightTheme ? '#0f172a' : '#f1f5f9'
  const activeLayoutLabel = layoutModes.find((m) => m.id === scene.layoutMode)?.label ?? '自由窗口'

  return (
    <aside
      className="fixed top-14 right-3 bottom-3 w-[320px] flex flex-col overflow-hidden select-none"
      style={{
        zIndex: 880,
        background: 'var(--desk-bg-surface-strong)',
        backdropFilter: 'blur(var(--desk-blur))',
        WebkitBackdropFilter: 'blur(var(--desk-blur))',
        border: '1px solid var(--desk-border-active)',
        borderRadius: 'var(--desk-radius)',
        boxShadow: 'var(--desk-shadow)',
        color: 'var(--desk-text-primary)',
      }}
    >
      <div className="flex items-center justify-between px-4 py-3 border-b" style={{ borderColor: 'var(--desk-border)' }}>
        <div>
          <div className="text-xs font-bold">自由编辑检查器 (Alt + E)</div>
          <div className="text-[10px]" style={{ color: 'var(--desk-text-secondary)' }}>
            {selectedPlugin ? `已选中：${selectedPlugin.manifest.name}` : '点击桌面挂件编辑参数'}
          </div>
        </div>
        <button onClick={onClose} className="p-1 rounded-md opacity-70 hover:opacity-100 cursor-pointer">
          <X size={15} />
        </button>
      </div>

      {/* Layout Mode dropdown */}
      <div className="px-4 py-2.5 border-b flex items-center justify-between gap-2" style={{ borderColor: 'var(--desk-border)' }}>
        <span className="text-[11px] shrink-0" style={{ color: 'var(--desk-text-secondary)' }}>
          窗口布局模式
        </span>
        <div
          className="relative flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[11px] hover:brightness-110 focus-within:ring-1 focus-within:ring-[var(--desk-accent)]"
          style={{
            background: scene.layoutMode !== 'free' ? 'var(--desk-accent-soft)' : 'rgba(148,163,184,0.08)',
            border: `1px solid ${scene.layoutMode !== 'free' ? 'var(--desk-border-active)' : 'var(--desk-border)'}`,
            color: scene.layoutMode !== 'free' ? 'var(--desk-accent)' : 'var(--desk-text-primary)',
          }}
        >
          <span className="pointer-events-none flex items-center gap-1.5">
            {scene.layoutMode === 'grid' && <LayoutGrid size={12} />}
            {scene.layoutMode === 'free' && <Move size={12} />}
            {scene.layoutMode === 'tiling' && <Columns2 size={12} />}
            {scene.layoutMode === 'monocle' && <Maximize2 size={12} />}
            <span>{activeLayoutLabel}</span>
            <ChevronDown size={11} className="opacity-70 shrink-0" />
          </span>
          <select
            aria-label="窗口布局模式"
            value={scene.layoutMode}
            onChange={(e) => onChangeLayoutMode(e.target.value as LayoutMode)}
            className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            style={{
              colorScheme: isLightTheme ? 'light' : 'dark',
              backgroundColor: selectBg,
              color: selectColor,
            }}
          >
            {layoutModes.map((m) => (
              <option
                key={m.id}
                value={m.id}
                style={{ backgroundColor: selectBg, color: selectColor }}
              >
                {m.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex border-b px-3 pt-2 gap-1" style={{ borderColor: 'var(--desk-border)' }}>
        {([
          { id: 'props', label: '参数面板', Icon: Sliders },
          { id: 'theme', label: '全局换肤', Icon: Palette },
          { id: 'info', label: '插件信息', Icon: Info },
        ] as const).map(({ id, label, Icon }) => {
          const active = tab === id
          return (
            <button
              key={id}
              onClick={() => setTab(id)}
              className="flex-1 flex items-center justify-center gap-1 py-1.5 text-[11px] border-b-2 cursor-pointer"
              style={{
                borderColor: active ? 'var(--desk-accent)' : 'transparent',
                color: active ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
              }}
            >
              <Icon size={12} /> {label}
            </button>
          )
        })}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-4 flex flex-col gap-3 text-xs">
        {statusMsg && (
          <div
            className="p-2 rounded-lg text-[11px] flex items-center gap-1.5"
            style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
          >
            <Check size={12} /> {statusMsg}
          </div>
        )}

        {tab === 'props' && (
          <>
            {!selectedNode || !selectedPlugin ? (
              <div className="flex flex-col gap-3">
                <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                  选中桌面上的任意组件即可可视化调参。也可以将已安装插件重新添加到画布：
                </div>
                <div className="flex flex-col gap-1.5">
                  {widgetPlugins.map((p) => {
                    const mounted = scene.nodes.some((n) => n.pluginId === p.manifest.id && n.visible)
                    return (
                      <div
                        key={p.manifest.id}
                        className="flex items-center justify-between p-2 rounded-lg border"
                        style={{ borderColor: 'var(--desk-border)', background: 'rgba(2,6,23,0.2)' }}
                      >
                        <div>
                          <div className="font-medium">{p.manifest.name}</div>
                          <div className="text-[10px] opacity-60">Tier {p.manifest.tier} · {p.manifest.id}</div>
                        </div>
                        <button
                          onClick={() => onMountPlugin(p)}
                          className="flex items-center gap-1 px-2 py-1 rounded-md text-[10px] cursor-pointer"
                          style={{
                            background: mounted ? 'rgba(148,163,184,0.12)' : 'var(--desk-accent-soft)',
                            color: mounted ? 'var(--desk-text-secondary)' : 'var(--desk-accent)',
                          }}
                        >
                          <Plus size={11} /> {mounted ? '已显示' : '挂载'}
                        </button>
                      </div>
                    )
                  })}
                </div>
                <button
                  onClick={handleImportDeskp}
                  className="mt-2 flex items-center justify-center gap-1.5 py-2 rounded-lg border cursor-pointer"
                  style={{ borderColor: 'var(--desk-border)', background: 'rgba(148,163,184,0.08)' }}
                >
                  <Upload size={13} /> 导入 .deskp 插件包
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between p-2.5 rounded-lg border" style={{ borderColor: 'var(--desk-border)' }}>
                  <span className="text-[11px]">无边框融入壁纸 (frameless)</span>
                  <input
                    type="checkbox"
                    checked={selectedNode.frameless}
                    onChange={(e) => onUpdateNode(selectedNode.id, { frameless: e.target.checked })}
                  />
                </div>
                <div className="flex items-center justify-between p-2.5 rounded-lg border" style={{ borderColor: 'var(--desk-border)' }}>
                  <span className="text-[11px]">锁定位置与尺寸</span>
                  <input
                    type="checkbox"
                    checked={selectedNode.locked}
                    onChange={(e) => onUpdateNode(selectedNode.id, { locked: e.target.checked })}
                  />
                </div>

                {schemaEntries.length === 0 ? (
                  <div className="text-[11px] opacity-65 py-4 text-center">该插件未声明 propsSchema 参数</div>
                ) : (
                  schemaEntries.map(([key, field]) => {
                    const value = selectedNode.props[key] ?? field.default
                    return (
                      <label key={key} className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between text-[11px]">
                          <span>{field.label}</span>
                          {field.type === 'number' && <span className="opacity-65 tabular-nums">{String(value)}</span>}
                        </div>
                        {field.type === 'string' && (
                          <input
                            type="text"
                            value={String(value ?? '')}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, e.target.value)}
                            className="rounded-lg px-2.5 py-1.5 border outline-none bg-black/25"
                            style={{ borderColor: 'var(--desk-border)' }}
                          />
                        )}
                        {field.type === 'number' && (
                          <input
                            type="range"
                            min={field.min ?? 0}
                            max={field.max ?? 100}
                            step={field.step ?? 1}
                            value={Number(value ?? 0)}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, Number(e.target.value))}
                          />
                        )}
                        {field.type === 'boolean' && (
                          <input
                            type="checkbox"
                            checked={Boolean(value)}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, e.target.checked)}
                            className="self-start"
                          />
                        )}
                        {field.type === 'color' && (
                          <input
                            type="color"
                            value={String(value || '#38bdf8')}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, e.target.value)}
                            className="w-full h-8 rounded cursor-pointer bg-transparent border-0"
                          />
                        )}
                        {field.type === 'select' && (
                          <select
                            value={String(value ?? '')}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, e.target.value)}
                            className="rounded-lg px-2.5 py-1.5 border outline-none bg-slate-900"
                            style={{ borderColor: 'var(--desk-border)' }}
                          >
                            {(field.options ?? []).map((opt) => (
                              <option key={opt} value={opt}>
                                {opt}
                              </option>
                            ))}
                          </select>
                        )}
                      </label>
                    )
                  })
                )}

                <button
                  onClick={() => onOpenAiModify(selectedPlugin.manifest.id)}
                  disabled={selectedPlugin.manifest.buildMode === 'prebuilt-bundle' && !hasEditableSource}
                  className="mt-2 py-2 rounded-lg font-semibold cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
                  style={{ background: 'var(--desk-accent)', color: '#08101e' }}
                >
                  {selectedPlugin.manifest.buildMode === 'prebuilt-bundle' && !hasEditableSource
                    ? '预构建插件无源码（不可 AI 魔改）'
                    : 'AI 局部魔改此挂件源码'}
                </button>
              </>
            )}
          </>
        )}

        {tab === 'theme' && (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-2">
              {PRESET_LIST.map((p) => {
                const active = scene.theme.presetId === p.id
                return (
                  <button
                    key={p.id}
                    onClick={() => onSetThemePreset(p.id)}
                    className="p-2.5 rounded-xl border text-left cursor-pointer transition"
                    style={{
                      borderColor: active ? 'var(--desk-border-active)' : 'var(--desk-border)',
                      background: THEME_PRESETS[p.id]['--desk-bg-surface'],
                      color: THEME_PRESETS[p.id]['--desk-text-primary'],
                    }}
                  >
                    <div className="font-semibold text-[11px]">{p.name}</div>
                    <div
                      className="w-full h-1.5 rounded-full mt-2"
                      style={{ background: THEME_PRESETS[p.id]['--desk-accent'] }}
                    />
                  </button>
                )
              })}
            </div>

            <label className="flex flex-col gap-1">
              <div className="flex justify-between text-[11px]">
                <span>强调色 (--desk-accent)</span>
              </div>
              <input
                type="color"
                value={scene.theme['--desk-accent'].startsWith('#') ? scene.theme['--desk-accent'] : '#38bdf8'}
                onChange={(e) => onUpdateThemeToken('--desk-accent', e.target.value)}
                className="w-full h-8 rounded cursor-pointer bg-transparent"
              />
            </label>

            <label className="flex flex-col gap-1">
              <div className="flex justify-between text-[11px]">
                <span>毛玻璃模糊 (--desk-blur)</span>
                <span>{scene.theme['--desk-blur']}</span>
              </div>
              <input
                type="range"
                min={0}
                max={32}
                value={parseInt(scene.theme['--desk-blur'], 10) || 0}
                onChange={(e) => onUpdateThemeToken('--desk-blur', `${e.target.value}px`)}
              />
            </label>

            <label className="flex flex-col gap-1">
              <div className="flex justify-between text-[11px]">
                <span>圆角半径 (--desk-radius)</span>
                <span>{scene.theme['--desk-radius']}</span>
              </div>
              <input
                type="range"
                min={0}
                max={28}
                value={parseInt(scene.theme['--desk-radius'], 10) || 0}
                onChange={(e) => onUpdateThemeToken('--desk-radius', `${e.target.value}px`)}
              />
            </label>

            <div className="pt-2 border-t flex flex-col gap-2" style={{ borderColor: 'var(--desk-border)' }}>
              <div className="text-[11px] font-semibold">动态壁纸设置</div>
              <select
                value={String(scene.wallpaperProps.style ?? 'aurora')}
                onChange={(e) => onUpdateWallpaperProps({ style: e.target.value })}
                className="rounded-lg px-2.5 py-1.5 border outline-none bg-slate-900"
                style={{ borderColor: 'var(--desk-border)' }}
              >
                <option value="aurora">极光流动 (Aurora)</option>
                <option value="mesh">柔和渐变 (Mesh)</option>
                <option value="solid">纯净底色 (Solid)</option>
              </select>
              <label className="flex items-center justify-between text-[11px]">
                <span>常显背景微网格</span>
                <input
                  type="checkbox"
                  checked={Boolean(scene.wallpaperProps.showGridLines)}
                  onChange={(e) => onUpdateWallpaperProps({ showGridLines: e.target.checked })}
                />
              </label>
            </div>
          </div>
        )}

        {tab === 'info' && (
          <div className="flex flex-col gap-3">
            {!selectedPlugin || !selectedNode ? (
              <div className="text-[11px] opacity-65 text-center py-6">请先选中一个挂件</div>
            ) : (
              <>
                <div className="p-3 rounded-xl border flex flex-col gap-1 text-[11px]" style={{ borderColor: 'var(--desk-border)' }}>
                  <div className="flex items-center justify-between gap-2">
                    <span><strong>ID:</strong> {selectedPlugin.manifest.id}</span>
                    <span
                      className="text-[9px] px-1.5 py-0.5 rounded-full shrink-0"
                      style={{
                        background:
                          selectedPlugin.manifest.buildMode === 'prebuilt-bundle'
                            ? 'rgba(56,189,248,0.18)'
                            : 'rgba(148,163,184,0.15)',
                        color:
                          selectedPlugin.manifest.buildMode === 'prebuilt-bundle'
                            ? 'var(--desk-accent)'
                            : 'var(--desk-text-secondary)',
                      }}
                    >
                      {selectedPlugin.manifest.buildMode === 'prebuilt-bundle' ? '预构建 Bundle' : '源码 JIT'}
                    </span>
                  </div>
                  <div><strong>版本:</strong> v{selectedPlugin.manifest.version} · Tier {selectedPlugin.manifest.tier}</div>
                  {selectedPlugin.manifest.engines && (
                    <div>
                      <strong>兼容宿主:</strong> {selectedPlugin.manifest.engines.superagent} (SDK v{selectedPlugin.manifest.engines.sdkProtocol})
                    </div>
                  )}
                  <div><strong>坐标:</strong> x={Math.round(selectedNode.x)}, y={Math.round(selectedNode.y)}, {Math.round(selectedNode.w)}×{Math.round(selectedNode.h)}</div>
                  <div><strong>来源:</strong> {selectedPlugin.source === 'builtin' ? '官方内置' : 'AI / 动态插件'}</div>
                </div>

                {selectedPlugin.manifest.bundledDependencies &&
                  Object.keys(selectedPlugin.manifest.bundledDependencies).length > 0 && (
                    <div>
                      <div className="text-[11px] font-semibold mb-1.5">已预打包依赖</div>
                      <div className="p-2 rounded-lg border font-mono text-[10px] flex flex-col gap-0.5" style={{ borderColor: 'var(--desk-border)', background: 'rgba(2,6,23,0.25)' }}>
                        {Object.entries(selectedPlugin.manifest.bundledDependencies).map(([dep, ver]) => (
                          <div key={dep} className="flex justify-between gap-2">
                            <span className="truncate">{dep}</span>
                            <span className="opacity-65 shrink-0">{ver}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                {selectedPlugin.manifest.requires &&
                  Object.keys(selectedPlugin.manifest.requires).length > 0 && (
                    <div>
                      <div className="text-[11px] font-semibold mb-1.5">前置能力 / 插件依赖</div>
                      <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                        {Object.entries(selectedPlugin.manifest.requires).map(([dep, ver]) => (
                          <span
                            key={dep}
                            className="px-2 py-0.5 rounded-full border"
                            style={{ borderColor: 'var(--desk-border)', background: 'rgba(148,163,184,0.1)' }}
                          >
                            {dep} {ver}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                <div>
                  <div className="text-[11px] font-semibold mb-1.5">权限声明</div>
                  {selectedPlugin.manifest.permissions.length === 0 ? (
                    <div className="text-[11px] opacity-60">无敏感权限需求（纯界面沙箱）</div>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {selectedPlugin.manifest.permissions.map((perm) => (
                        <span
                          key={perm}
                          className="text-[10px] px-2 py-0.5 rounded-full border"
                          style={{ borderColor: 'var(--desk-border)', background: 'var(--desk-accent-soft)' }}
                        >
                          {PERMISSION_LABELS[perm] ?? perm}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={handleExportDeskp}
                    className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded-lg border cursor-pointer"
                    style={{ borderColor: 'var(--desk-border)', background: 'rgba(148,163,184,0.08)' }}
                  >
                    <Download size={12} /> 导出 .deskp
                  </button>
                  <button
                    onClick={handleImportDeskp}
                    className="flex-1 flex items-center justify-center gap-1 py-1.5 rounded-lg border cursor-pointer"
                    style={{ borderColor: 'var(--desk-border)', background: 'rgba(148,163,184,0.08)' }}
                  >
                    <Upload size={12} /> 导入 .deskp
                  </button>
                </div>

                {sourcePreview && (
                  <pre
                    className="p-2.5 rounded-lg text-[10px] font-mono overflow-auto max-h-[200px]"
                    style={{ background: 'rgba(2,6,23,0.45)', border: '1px solid var(--desk-border)' }}
                  >
                    {sourcePreview.slice(0, 3000)}
                  </pre>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  )
}
