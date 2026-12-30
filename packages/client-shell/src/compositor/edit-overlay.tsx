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
  Plus,
} from 'lucide-react'
import {
  THEME_PRESETS,
  getPermissionLabel,
  type DisplayMetrics,
  type LayoutMode,
  type PluginRuntimeState,
  type SceneGraph,
  type SceneNode,
  type ThemePresetId,
  type ThemeTokens,
  type Translator,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { motionClass, useI18n } from '@superagent/builtin-plugins/client/core'

interface EditInspectorProps {
  scene: SceneGraph
  plugins: PluginRuntimeState[]
  selectedNode: SceneNode | null
  selectedPlugin: PluginRuntimeState | null
  rpc: HostRpcService
  /** 已连接的显示器（多屏模式下仅在显示器数量 > 1 时显示“所在显示器”选择器）。 */
  displays?: DisplayMetrics[]
  /** 将选中的节点移动到稳定 displayKey 对应的显示器。 */
  onMoveNodeToDisplay?: (nodeId: string, displayKey: string) => void
  /** 播放退场动画；调用方会保持检查器渲染直至动画结束。 */
  exiting?: boolean
  onClose: () => void
  onChangeLayoutMode: (mode: string) => void
  onSetThemePreset: (presetId: ThemePresetId) => void
  onUpdateThemeToken: (key: keyof ThemeTokens, value: string) => void
  onUpdateNodeProp: (nodeId: string, key: string, value: unknown) => void
  onUpdateNode: (nodeId: string, patch: Partial<SceneNode>) => void
  onUpdateWallpaperProps: (patch: Record<string, unknown>) => void
  onMountPlugin: (plugin: PluginRuntimeState) => void
  onOpenAiModify: (pluginId: string) => void
  onRefreshPlugins: () => void
}

const PRESET_LIST: Array<{ id: ThemePresetId; zh: string; en: string }> = [
  { id: 'neumorph-light', zh: '新拟物浅', en: 'Neumorph Light' },
  { id: 'neumorph-dark', zh: '新拟物深', en: 'Neumorph Dark' },
  { id: 'glass-light', zh: '扁平浅', en: 'Flat Light' },
  { id: 'glass-dark', zh: '扁平深', en: 'Flat Dark' },
]

const DEFAULT_LAYOUT_MODES: Array<{ id: string; label: string }> = [
  { id: 'free', label: '自由窗口' },
  { id: 'tiling', label: 'Dwindle 平铺' },
  { id: 'grid', label: '网格布局' },
  { id: 'monocle', label: '单窗堆叠' },
]

function getLayoutModeLabel(mode: { id: string; label: string }, t: Translator['t']): string {
  switch (mode.id) {
    case 'free':
      return t('layout.free')
    case 'tiling':
      return t('layout.tiling')
    case 'grid':
      return t('layout.grid')
    case 'monocle':
      return t('layout.monocle')
    case 'agent-deck':
      return t('layout.agentDeck')
    default:
      return mode.label
  }
}

const LAYOUT_ICONS: Record<string, React.ComponentType<{ size?: number }>> = {
  free: Move,
  tiling: Columns2,
  grid: LayoutGrid,
  monocle: Maximize2,
}

type IconComponent = React.ComponentType<{ size?: number }>

interface SegmentItem {
  id: string
  label: string
  Icon?: IconComponent
  /** 在图标旁显示文字标签；否则该分段仅显示图标。 */
  showLabel?: boolean
}

const Segmented: React.FC<{
  items: SegmentItem[]
  value: string
  onChange: (id: string) => void
  ariaLabel: string
  /** 将轨道拉伸至全宽，并让每个分段均分宽度。 */
  fill?: boolean
}> = ({ items, value, onChange, ariaLabel, fill = false }) => (
  <div className={`desk-segmented ${fill ? 'w-full' : ''}`} role="group" aria-label={ariaLabel}>
    {items.map(({ id, label, Icon, showLabel }) => (
      <button
        key={id}
        onClick={() => onChange(id)}
        data-active={value === id}
        aria-pressed={value === id}
        aria-label={label}
        className={`desk-segmented-item desk-item ${fill ? 'flex-1' : ''}`}
        title={label}
      >
        {Icon && <Icon size={12} />}
        {showLabel && <span>{label}</span>}
      </button>
    ))}
  </div>
)

const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="flex items-center justify-between gap-3 min-h-[28px]">
    <span className="text-[12px]">{label}</span>
    {children}
  </div>
)

const optionStyle: React.CSSProperties = {
  background: 'var(--desk-bg-surface-strong)',
  color: 'var(--desk-text-primary)',
}

/** macOS 风格检查器：半透明侧栏、分段标签页与分组设置行。 */
export const EditInspector: React.FC<EditInspectorProps> = ({
  scene,
  plugins,
  selectedNode,
  selectedPlugin,
  rpc,
  displays = [],
  onMoveNodeToDisplay,
  exiting = false,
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
  const { l, t, locale } = useI18n()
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
          setLayoutModes(list.filter((item) => item.id !== 'agent-deck'))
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
      .invoke<{ sourceTsx: string } | null>('agent.getPluginSource', selectedPlugin.manifest.id)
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
        rpcMethod === 'plugin.exportDeskpV2'
          ? l('已导出预构建 .deskp v2 插件包', 'Exported prebuilt .deskp v2 package')
          : l('已导出 .deskp 插件包', 'Exported .deskp package')
      )
    } catch (e) {
      setStatusMsg(
        l('导出失败: {error}', 'Export failed: {error}', {
          error: e instanceof Error ? e.message : String(e),
        })
      )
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
        setStatusMsg(
          l('已导入并挂载 {name}', 'Imported and mounted {name}', {
            name: state.manifest.name,
          })
        )
      } catch (e) {
        setStatusMsg(
          l('导入失败: {error}', 'Import failed: {error}', {
            error: e instanceof Error ? e.message : String(e),
          })
        )
      }
    }
    input.click()
  }

  const widgetPlugins = plugins.filter((p) => p.manifest.tier === 1 || p.manifest.tier === 2)
  const schemaEntries = Object.entries(selectedPlugin?.manifest.propsSchema ?? {})
  const activeLayout = layoutModes.find((m) => m.id === scene.layoutMode)
  const activeLayoutLabel = activeLayout ? getLayoutModeLabel(activeLayout, t) : t('layout.free')
  const orderedDisplays = [
    ...displays.filter((d) => d.isPrimary),
    ...displays.filter((d) => !d.isPrimary),
  ]

  return (
    <aside
      className={`fixed top-14 right-3 bottom-3 w-[320px] flex flex-col overflow-hidden select-none desk-material-strong ${motionClass(exiting, 'panel')}`}
      style={{ zIndex: 880, pointerEvents: exiting ? 'none' : undefined }}
    >
      <div
        className="flex items-center justify-between px-4 py-3"
        style={{ borderBottom: '1px solid var(--desk-separator)' }}
      >
        <div className="min-w-0">
          <div className="desk-title truncate">{l('自由编辑检查器 (Alt + E)', 'Layout Inspector (Alt + E)')}</div>
          <div className="text-[11px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
            {selectedPlugin
              ? l('已选中：{name}', 'Selected: {name}', { name: selectedPlugin.manifest.name })
              : l('点击桌面挂件编辑参数', 'Click a desktop widget to edit')}
          </div>
        </div>
        <button
          onClick={onClose}
          className="desk-btn desk-btn-sm desk-btn-icon desk-btn-ghost desk-pressable shrink-0"
          title={l('完成编辑', 'Done')}
          aria-label={l('完成编辑', 'Done')}
        >
          <X size={14} />
        </button>
      </div>

      {/* 布局模式 */}
      <div
        className="px-4 py-2.5 flex items-center justify-between gap-2"
        style={{ borderBottom: '1px solid var(--desk-separator)' }}
      >
        <span className="text-[12px] truncate" title={activeLayoutLabel}>
          {l('挂件布局 · {mode}', 'Widget Layout · {mode}', { mode: activeLayoutLabel })}
        </span>
        <Segmented
          ariaLabel={l('挂件布局模式', 'Widget layout mode')}
          value={scene.layoutMode}
          onChange={(id) => onChangeLayoutMode(id as LayoutMode)}
          items={layoutModes.map((m) => ({
            id: m.id,
            label: getLayoutModeLabel(m, t),
            Icon: LAYOUT_ICONS[m.id] ?? LayoutGrid,
          }))}
        />
      </div>

      {/* 标签页 */}
      <div className="px-4 pt-3">
        <Segmented
          ariaLabel={l('检查器标签页', 'Inspector tabs')}
          fill
          value={tab}
          onChange={(id) => setTab(id as 'props' | 'theme' | 'info')}
          items={[
            { id: 'props', label: l('参数面板', 'Props'), Icon: Sliders, showLabel: true },
            { id: 'theme', label: l('全局换肤', 'Theme'), Icon: Palette, showLabel: true },
            { id: 'info', label: l('插件信息', 'Info'), Icon: Info, showLabel: true },
          ]}
        />
      </div>

      {/* 主体内容 */}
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
                  {l(
                    '选中桌面上的任意组件即可可视化调参。也可以将已安装插件重新添加到画布：',
                    'Select any widget on the desktop to edit its properties, or mount an installed plugin back onto the canvas:'
                  )}
                </div>
                <div className="flex flex-col gap-1.5">
                  {widgetPlugins.map((p) => {
                    const isEdgeDock = p.manifest.mountMode === 'edge-dock'
                    const disabledEdgeDock = isEdgeDock && (!p.enabled || p.status === 'disabled')
                    const mounted = scene.nodes.some((n) => n.pluginId === p.manifest.id && n.visible)
                    const buttonDisabled = disabledEdgeDock || (!isEdgeDock && mounted)
                    return (
                      <div key={p.manifest.id} className="flex items-center justify-between p-2 rounded-lg desk-card">
                        <div className="min-w-0">
                          <div className="font-medium truncate">{p.manifest.name}</div>
                          <div className="text-[10px] truncate" style={{ color: 'var(--desk-text-secondary)' }}>
                            Tier {p.manifest.tier} · {isEdgeDock ? l('顶部贴边', 'Top edge dock') : p.manifest.id}
                          </div>
                        </div>
                        <button
                          onClick={() => onMountPlugin(p)}
                          className={`desk-btn desk-btn-sm desk-pressable shrink-0 ${buttonDisabled ? 'desk-btn-ghost' : 'desk-btn-primary'}`}
                          disabled={buttonDisabled}
                        >
                          <Plus size={11} />{' '}
                          {disabledEdgeDock
                            ? t('common.disabled')
                            : isEdgeDock
                              ? l('展开', 'Open')
                              : mounted
                                ? l('已显示', 'Shown')
                                : l('挂载', 'Mount')}
                        </button>
                      </div>
                    )
                  })}
                </div>
                <button onClick={handleImportDeskp} className="desk-btn desk-pressable mt-1">
                  <Upload size={13} /> {l('导入 .deskp 插件包', 'Import .deskp package')}
                </button>
              </div>
            ) : (
              <>
                {displays.length > 1 && onMoveNodeToDisplay && (
                  <label className="flex flex-col gap-1">
                    <span className="text-[11px]">{l('所在显示器', 'Display')}</span>
                    <select
                      value={
                        selectedNode.displayKey ??
                        displays.find((d) => d.isPrimary)?.displayKey ??
                        displays[0]?.displayKey ??
                        ''
                      }
                      onChange={(e) => onMoveNodeToDisplay(selectedNode.id, e.target.value)}
                      className="desk-field"
                    >
                      {orderedDisplays.map((d, idx) => {
                        const badge = l('屏 {n}', 'Display {n}', { n: idx + 1 })
                        return (
                          <option key={d.id} value={d.displayKey} style={optionStyle}>
                            {d.isPrimary
                              ? l('{badge} (主屏)', '{badge} (Primary)', { badge })
                              : `${badge}${d.label ? ` · ${d.label}` : ''}`}
                          </option>
                        )
                      })}
                    </select>
                  </label>
                )}

                <div className="px-3 py-1.5 rounded-lg desk-card flex flex-col">
                  <Row label={l('无边框融入壁纸 (frameless)', 'Frameless (blend with wallpaper)')}>
                    <input
                      type="checkbox"
                      checked={selectedNode.frameless}
                      onChange={(e) => onUpdateNode(selectedNode.id, { frameless: e.target.checked })}
                    />
                  </Row>
                  <div className="h-px my-1" style={{ background: 'var(--desk-separator)' }} />
                  <Row label={l('锁定位置与尺寸', 'Lock position & size')}>
                    <input
                      type="checkbox"
                      checked={selectedNode.locked}
                      onChange={(e) => onUpdateNode(selectedNode.id, { locked: e.target.checked })}
                    />
                  </Row>
                </div>

                {schemaEntries.length === 0 ? (
                  <div className="text-[11px] py-4 text-center" style={{ color: 'var(--desk-text-secondary)' }}>
                    {l('该插件未声明 propsSchema 参数', 'This plugin does not declare propsSchema')}
                  </div>
                ) : (
                  schemaEntries.map(([key, field]) => {
                    const value = selectedNode.props[key] ?? field.default
                    return (
                      <label key={key} className="flex flex-col gap-1.5">
                        <div className="flex items-center justify-between text-[11px]">
                          <span>{field.label}</span>
                          {field.type === 'number' && (
                            <span className="tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                              {String(value)}
                            </span>
                          )}
                        </div>
                        {field.type === 'string' && (
                          <input
                            type="text"
                            value={String(value ?? '')}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, e.target.value)}
                            className="desk-field"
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
                            className="w-full"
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
                            className="w-full h-7 rounded cursor-pointer bg-transparent border-0"
                          />
                        )}
                        {field.type === 'select' && (
                          <select
                            value={String(value ?? '')}
                            onChange={(e) => onUpdateNodeProp(selectedNode.id, key, e.target.value)}
                            className="desk-field"
                          >
                            {(field.options ?? []).map((opt) => (
                              <option key={opt} value={opt} style={optionStyle}>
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
                  className="desk-btn desk-btn-primary desk-pressable mt-1"
                >
                  {selectedPlugin.manifest.buildMode === 'prebuilt-bundle' && !hasEditableSource
                    ? l('预构建插件无源码（不可 AI 魔改）', 'Prebuilt plugin has no editable source')
                    : l('AI 局部魔改此挂件源码', 'AI-edit this widget source')}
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
                const preset = THEME_PRESETS[p.id]
                return (
                  <button
                    key={p.id}
                    onClick={() => onSetThemePreset(p.id)}
                    className="desk-item p-2 rounded-xl text-left cursor-pointer"
                    style={{
                      border: `1.5px solid ${active ? 'var(--desk-accent)' : 'var(--desk-border)'}`,
                      background: 'var(--desk-bg-control)',
                    }}
                  >
                    {/* 预设缩略图：壁纸、窗口示意与强调色圆点。 */}
                    <div
                      className="w-full h-14 rounded-lg overflow-hidden relative"
                      style={{ background: preset['--desk-bg-wallpaper'] }}
                    >
                      <div
                        className="absolute left-2 right-2 bottom-2 h-6 rounded-[5px]"
                        style={{
                          background: preset['--desk-bg-surface-strong'],
                          boxShadow:
                            p.id === 'neumorph-light'
                              ? '4px 4px 8px rgba(163, 177, 198, 0.55), -4px -4px 8px rgba(255, 255, 255, 0.85)'
                              : p.id === 'neumorph-dark'
                                ? '4px 4px 8px rgba(11, 13, 18, 0.65), -4px -4px 8px rgba(52, 59, 74, 0.45)'
                                : `0 0 0 0.5px ${preset['--desk-border']}`,
                        }}
                      />
                      <div
                        className="absolute left-3 bottom-3.5 w-2 h-2 rounded-full"
                        style={{ background: preset['--desk-accent'] }}
                      />
                    </div>
                    <div className="flex items-center justify-between mt-1.5 px-0.5">
                      <span className="text-[12px] font-medium">{l(p.zh, p.en)}</span>
                      {active && <Check size={12} style={{ color: 'var(--desk-accent)' }} />}
                    </div>
                  </button>
                )
              })}
            </div>

            <div className="px-3 py-2 rounded-lg desk-card flex flex-col gap-2">
              <label className="flex flex-col gap-1">
                <span className="text-[11px]">{l('强调色 (--desk-accent)', 'Accent color (--desk-accent)')}</span>
                <input
                  type="color"
                  value={scene.theme['--desk-accent'].startsWith('#') ? scene.theme['--desk-accent'] : '#0a84ff'}
                  onChange={(e) => onUpdateThemeToken('--desk-accent', e.target.value)}
                  className="w-full h-7 rounded cursor-pointer bg-transparent border-0"
                />
              </label>

              <label className="flex flex-col gap-1">
                <div className="flex justify-between text-[11px]">
                  <span>{l('圆角半径 (--desk-radius)', 'Corner radius (--desk-radius)')}</span>
                  <span className="tabular-nums" style={{ color: 'var(--desk-text-secondary)' }}>
                    {scene.theme['--desk-radius']}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={28}
                  value={parseInt(scene.theme['--desk-radius'], 10) || 0}
                  onChange={(e) => onUpdateThemeToken('--desk-radius', `${e.target.value}px`)}
                />
              </label>
            </div>

            <div className="flex flex-col gap-2">
              <div className="desk-label">{l('动态壁纸', 'Dynamic Wallpaper')}</div>
              <select
                value={String(scene.wallpaperProps.style ?? 'neumorph')}
                onChange={(e) => onUpdateWallpaperProps({ style: e.target.value })}
                className="desk-field"
              >
                <option value="neumorph" style={optionStyle}>
                  {l('新拟物浮雕 (Neumorph)', 'Neumorph')}
                </option>
                <option value="aurora" style={optionStyle}>
                  {l('极光流动 (Aurora)', 'Aurora')}
                </option>
                <option value="mesh" style={optionStyle}>
                  {l('柔和渐变 (Mesh)', 'Mesh')}
                </option>
                <option value="solid" style={optionStyle}>
                  {l('纯净底色 (Solid)', 'Solid')}
                </option>
              </select>
              <div className="px-3 py-1.5 rounded-lg desk-card flex flex-col">
                <Row label={l('常显背景微网格', 'Always show subtle grid')}>
                  <input
                    type="checkbox"
                    checked={Boolean(scene.wallpaperProps.showGridLines)}
                    onChange={(e) => onUpdateWallpaperProps({ showGridLines: e.target.checked })}
                  />
                </Row>
                <div className="h-px my-1" style={{ background: 'var(--desk-separator)' }} />
                <Row label={l('极光缓慢漂移（关闭可降低 GPU 占用）', 'Slow aurora drift (disable to reduce GPU usage)')}>
                  <input
                    type="checkbox"
                    checked={scene.wallpaperProps.motion !== false}
                    onChange={(e) => onUpdateWallpaperProps({ motion: e.target.checked })}
                  />
                </Row>
              </div>
            </div>
          </div>
        )}

        {tab === 'info' && (
          <div className="flex flex-col gap-3">
            {!selectedPlugin || !selectedNode ? (
              <div className="text-[11px] text-center py-6" style={{ color: 'var(--desk-text-secondary)' }}>
                {l('请先选中一个挂件', 'Select a widget first')}
              </div>
            ) : (
              <>
                <div className="p-3 rounded-xl desk-card flex flex-col gap-1 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      <strong>ID:</strong> {selectedPlugin.manifest.id}
                    </span>
                    <span
                      className={`desk-chip shrink-0 ${selectedPlugin.manifest.buildMode === 'prebuilt-bundle' ? 'desk-chip-accent' : ''}`}
                    >
                      {selectedPlugin.manifest.buildMode === 'prebuilt-bundle'
                        ? l('预构建 Bundle', 'Prebuilt Bundle')
                        : l('源码 JIT', 'Source JIT')}
                    </span>
                  </div>
                  <div>
                    <strong>{l('版本:', 'Version:')}</strong> v{selectedPlugin.manifest.version} · Tier{' '}
                    {selectedPlugin.manifest.tier}
                  </div>
                  {selectedPlugin.manifest.engines && (
                    <div>
                      <strong>{l('兼容宿主:', 'Host:')}</strong> {selectedPlugin.manifest.engines.superagent} (SDK v
                      {selectedPlugin.manifest.engines.sdkProtocol})
                    </div>
                  )}
                  <div>
                    <strong>{l('坐标:', 'Bounds:')}</strong> x={Math.round(selectedNode.x)}, y=
                    {Math.round(selectedNode.y)}, {Math.round(selectedNode.w)}×{Math.round(selectedNode.h)}
                  </div>
                  <div>
                    <strong>{l('来源:', 'Source:')}</strong>{' '}
                    {selectedPlugin.source === 'builtin'
                      ? l('官方内置', 'Built-in')
                      : l('AI / 动态插件', 'AI / Dynamic')}
                  </div>
                </div>

                {selectedPlugin.manifest.bundledDependencies &&
                  Object.keys(selectedPlugin.manifest.bundledDependencies).length > 0 && (
                    <div>
                      <div className="desk-label mb-1.5">{l('已预打包依赖', 'Bundled Dependencies')}</div>
                      <div className="p-2 rounded-lg desk-card font-mono text-[10px] flex flex-col gap-0.5">
                        {Object.entries(selectedPlugin.manifest.bundledDependencies).map(([dep, ver]) => (
                          <div key={dep} className="flex justify-between gap-2">
                            <span className="truncate">{dep}</span>
                            <span className="shrink-0" style={{ color: 'var(--desk-text-secondary)' }}>
                              {ver}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                {selectedPlugin.manifest.requires &&
                  Object.keys(selectedPlugin.manifest.requires).length > 0 && (
                    <div>
                      <div className="desk-label mb-1.5">
                        {l('前置能力 / 插件依赖', 'Required Capabilities / Plugins')}
                      </div>
                      <div className="flex flex-wrap gap-1 font-mono text-[10px]">
                        {Object.entries(selectedPlugin.manifest.requires).map(([k, v]) => (
                          <span key={k} className="desk-chip">
                            {k} {v}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                <div>
                  <div className="desk-label mb-1.5">{l('权限声明', 'Permissions')}</div>
                  {selectedPlugin.manifest.permissions.length === 0 ? (
                    <div className="text-[11px]" style={{ color: 'var(--desk-text-secondary)' }}>
                      {l('无敏感权限需求（纯界面沙箱）', 'No sensitive permissions required (UI-only sandbox)')}
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {selectedPlugin.manifest.permissions.map((perm) => (
                        <span key={perm} className="desk-chip desk-chip-warning">
                          {getPermissionLabel(perm, locale)}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex gap-2">
                  <button onClick={handleExportDeskp} className="desk-btn desk-pressable flex-1">
                    <Download size={12} /> {l('导出 .deskp', 'Export .deskp')}
                  </button>
                  <button onClick={handleImportDeskp} className="desk-btn desk-pressable flex-1">
                    <Upload size={12} /> {l('导入 .deskp', 'Import .deskp')}
                  </button>
                </div>

                {sourcePreview && (
                  <pre className="p-2.5 rounded-lg text-[10px] font-mono overflow-auto max-h-[200px] desk-card">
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
