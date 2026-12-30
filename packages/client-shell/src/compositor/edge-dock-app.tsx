import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronUp, Pin, PinOff, RotateCcw } from 'lucide-react'
import {
  NOTIFICATION_SLOT_ID,
  THEME_PRESETS,
  extractDefaultProps,
  resolveShellChromeTheme,
  type AppearanceState,
  type EdgeDockPluginState,
  type PluginRuntimeState,
  type ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { useI18n } from '@superagent/builtin-plugins/client/core'
import { parseWindowHashParams } from '../window-hash'
import { applyAppearanceToDocument, applyThemeToDocument } from './theme-engine'
import { IframeSlot } from './iframe-slot'
import { Tier2Slot } from './tier2-slot'
import { NotificationEdgeDrawer } from './notification-edge-drawer'

export const EdgeDockApp: React.FC<{ rpc: HostRpcService }> = ({ rpc }) => {
  const { l } = useI18n()
  const hashParams = useRef(parseWindowHashParams()).current
  const pluginId = hashParams.pluginId

  const [dockState, setDockState] = useState<EdgeDockPluginState | null>(null)
  const [plugin, setPlugin] = useState<PluginRuntimeState | null>(null)
  const [theme, setTheme] = useState<ThemeTokens>(THEME_PRESETS['glass-light'])
  const passthroughRef = useRef<boolean | null>(null)
  const passthroughSeqRef = useRef(0)

  useEffect(() => {
    applyThemeToDocument(THEME_PRESETS['glass-light'], { animate: false })
    void rpc
      .invoke<{ theme?: ThemeTokens }>('scene.load')
      .then((s) => {
        if (s?.theme) {
          const chromeTheme = resolveShellChromeTheme(s.theme)
          setTheme(chromeTheme)
          applyThemeToDocument(chromeTheme, { animate: false })
        }
      })
      .catch(() => undefined)

    void rpc
      .invoke<AppearanceState>('shell.getAppearance')
      .then((st) => st && applyAppearanceToDocument(st, { scaleRootRem: false }))
      .catch(() => undefined)

    void rpc
      .invoke<PluginRuntimeState[]>('sandbox.listPlugins')
      .then((list) => {
        if (!Array.isArray(list) || !pluginId) return
        setPlugin(list.find((p) => p.manifest.id === pluginId) ?? null)
      })
      .catch(() => undefined)

    if (pluginId) {
      void rpc
        .invoke<EdgeDockPluginState | null>('edgeDock.getState', pluginId)
        .then((st) => st && setDockState(st))
        .catch(() => undefined)
    }

    const unsubs = [
      rpc.on<ThemeTokens>('theme:changed', (t) => {
        if (!t) return
        const chromeTheme = resolveShellChromeTheme(t)
        setTheme(chromeTheme)
        applyThemeToDocument(chromeTheme)
      }),
      rpc.on<AppearanceState>('appearance:changed', (st) => {
        if (st) applyAppearanceToDocument(st, { scaleRootRem: false })
      }),
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (list) => {
        if (!Array.isArray(list) || !pluginId) return
        setPlugin(list.find((p) => p.manifest.id === pluginId) ?? null)
      }),
      rpc.on<EdgeDockPluginState>('edgeDock:state', (st) => {
        if (!st || !pluginId || st.pluginId !== pluginId) return
        setDockState(st)
      }),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, pluginId])

  const phase = dockState?.phase ?? 'peek'
  const displayId = dockState?.displayId ?? hashParams.displayId
  const isBuiltinNotifications =
    dockState?.slotKind === 'builtin-notifications' || pluginId === NOTIFICATION_SLOT_ID
  const isDrawerVisible = phase === 'open' || phase === 'pinned'
  const layoutState = dockState?.layout

  useEffect(() => {
    if (!pluginId || isBuiltinNotifications) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && (phase === 'open' || phase === 'pinned')) {
        void rpc.invoke('edgeDock.collapse', pluginId, { forceUnpin: true })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [pluginId, phase, isBuiltinNotifications, rpc])

  useEffect(() => {
    if (!pluginId || !isDrawerVisible || !layoutState) {
      passthroughRef.current = null
      return
    }
    const updatePassthrough = (ignore: boolean) => {
      if (passthroughRef.current === ignore) return
      // 发起 IPC 前同步锁定目标态与请求序号，消除高回报率鼠标跨边界时的并发重复 IPC 与乱序覆盖
      passthroughRef.current = ignore
      const seq = ++passthroughSeqRef.current
      void rpc
        .invoke<boolean>('edgeDock.setMousePassthrough', pluginId, ignore)
        .then((applied) => {
          if (!applied && seq === passthroughSeqRef.current) {
            passthroughRef.current = !ignore
          }
        })
        .catch(() => {
          if (seq === passthroughSeqRef.current) {
            passthroughRef.current = null
          }
        })
    }
    const isInPanel = (x: number, y: number) =>
      x >= layoutState.panelOffsetX &&
      x <= layoutState.panelOffsetX + layoutState.panelWidth &&
      y >= 0 &&
      y <= layoutState.panelHeight
    const onMouseMove = (e: MouseEvent) => {
      updatePassthrough(!isInPanel(e.clientX, e.clientY))
    }
    const onMouseLeave = (e: MouseEvent) => {
      if (!isInPanel(e.clientX, e.clientY)) {
        updatePassthrough(true)
      }
    }
    window.addEventListener('mousemove', onMouseMove, true)
    document.documentElement.addEventListener('mouseleave', onMouseLeave)
    return () => {
      window.removeEventListener('mousemove', onMouseMove, true)
      document.documentElement.removeEventListener('mouseleave', onMouseLeave)
      passthroughRef.current = null
    }
  }, [
    pluginId,
    isDrawerVisible,
    layoutState?.panelOffsetX,
    layoutState?.panelWidth,
    layoutState?.panelHeight,
    rpc,
  ])

  const defaultProps = useMemo(
    () => extractDefaultProps(plugin?.manifest.propsSchema),
    [plugin?.manifest.propsSchema]
  )

  if (!pluginId || !dockState) {
    return null
  }

  if (isBuiltinNotifications) {
    return <NotificationEdgeDrawer rpc={rpc} dockState={dockState} theme={theme} />
  }

  if (!plugin) {
    return null
  }

  const { layout, config } = dockState
  const isExpandedWindow = phase !== 'peek'
  const accent = config.accentColor || 'var(--desk-accent)'
  const isLight = theme.presetId === 'glass-light'
  const earLeft = isExpandedWindow ? layout.peekOffsetX : 0
  const headerHeight = 28

  const handleAiRepair = (id: string, err: string) => {
    void rpc.invoke('shell.toggleOverlay', 'agent', {
      targetPluginId: id,
      action: 'repair',
      errorMessage: err,
    })
  }
  const handleRestart = (id: string) => {
    void rpc.invoke('sandbox.restartPlugin', id)
  }
  const handleDestroy = (id: string) => {
    void rpc.invoke('sandbox.destroyPlugin', id)
  }

  return (
    <div
      className="fixed inset-0 overflow-hidden select-none"
      style={{ background: 'transparent', pointerEvents: 'none' }}
    >
      {/* 顶部贴边露边耳标：展开期间隐藏避免覆盖抽屉微顶栏，窗口缩放前后位置 0px 跳变 */}
      <button
        type="button"
        aria-label={l('展开{label}', 'Open {label}', { label: config.peekLabel })}
        title={l('{name}（悬停或点击下拉）', '{name} (hover or click to open)', { name: plugin.manifest.name })}
        onMouseEnter={() => void rpc.invoke('edgeDock.pointerEnter', pluginId)}
        onMouseLeave={() => void rpc.invoke('edgeDock.pointerLeave', pluginId)}
        onClick={() => void rpc.invoke('edgeDock.open', pluginId, { focus: true })}
        className="fixed top-0 flex items-center justify-center border-0 cursor-pointer outline-none"
        style={{
          left: earLeft,
          width: layout.peekWidth,
          height: layout.peekHeight,
          borderRadius: '0 0 8px 8px',
          background: 'var(--desk-bg-surface-strong)',
          borderLeft: '1px solid var(--desk-border)',
          borderRight: '1px solid var(--desk-border)',
          borderBottom: '1px solid var(--desk-border)',
          boxShadow: isLight ? '0 3px 10px rgba(15, 23, 42, 0.09)' : '0 3px 10px rgba(0, 0, 0, 0.34)',
          opacity: isDrawerVisible ? 0 : 1,
          pointerEvents: isDrawerVisible ? 'none' : 'auto',
          transition: 'opacity 140ms ease',
          zIndex: 20,
        }}
      >
        <span
          className="block rounded-full"
          style={{
            width: Math.min(44, Math.max(24, Math.round(layout.peekWidth * 0.36))),
            height: 3,
            background: accent,
            opacity: 0.85,
          }}
        />
      </button>

      {/* 下拉抽屉主体：固定像素尺寸保活渲染，收起仅 translate3d 上移 + visibility 隐藏 */}
      <div
        onMouseEnter={() => void rpc.invoke('edgeDock.pointerEnter', pluginId)}
        onMouseLeave={() => void rpc.invoke('edgeDock.pointerLeave', pluginId)}
        className="fixed top-0 flex flex-col overflow-hidden"
        style={{
          left: layout.panelOffsetX,
          width: layout.panelWidth,
          height: layout.panelHeight,
          borderRadius: '0 0 var(--desk-radius) var(--desk-radius)',
          background: 'var(--desk-bg-surface-strong)',
          borderLeft: '1px solid var(--desk-border)',
          borderRight: '1px solid var(--desk-border)',
          borderBottom: '1px solid var(--desk-border)',
          boxShadow: isLight
            ? '0 10px 26px rgba(15, 23, 42, 0.10), 0 2px 8px rgba(15, 23, 42, 0.05)'
            : '0 14px 30px rgba(0, 0, 0, 0.42), 0 2px 8px rgba(0, 0, 0, 0.24)',
          color: 'var(--desk-text-primary)',
          transform: isDrawerVisible
            ? 'translate3d(0, 0, 0)'
            : 'translate3d(0, calc(-100% - 16px), 0)',
          opacity: isDrawerVisible ? 1 : 0,
          pointerEvents: isDrawerVisible ? 'auto' : 'none',
          visibility: phase === 'peek' ? 'hidden' : 'visible',
          transition: isDrawerVisible
            ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1), opacity 160ms ease'
            : 'transform 180ms cubic-bezier(0.4, 0, 1, 1), opacity 140ms ease',
          zIndex: 10,
        }}
      >
        {/* 28px 极简微顶栏 */}
        <div
          className="shrink-0 flex items-center justify-between px-2.5 gap-2"
          style={{
            height: headerHeight,
            borderBottom: '1px solid var(--desk-separator)',
          }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ background: accent }}
            />
            <span className="text-[12px] font-semibold truncate">
              {plugin.manifest.name}
            </span>
            <span className="desk-chip shrink-0">T{plugin.manifest.tier}</span>
            {dockState.pinned && (
              <span
                className="desk-chip shrink-0"
                style={{ background: 'var(--desk-accent-soft)', color: 'var(--desk-accent)' }}
              >
                {l('已钉住', 'Pinned')}
              </span>
            )}
            {!dockState.pinned && (dockState.inputFocused || dockState.autoHidePaused) && (
              <span
                className="desk-chip shrink-0"
                style={{ background: 'var(--desk-warning-soft)', color: 'var(--desk-warning)' }}
              >
                {l('已锁定', 'Locked')}
              </span>
            )}
          </div>

          <div className="flex items-center gap-0.5 shrink-0">
            {config.pinnable && (
              <button
                type="button"
                title={
                  dockState.pinned
                    ? l('取消钉住（允许自动收起）', 'Unpin (allow auto-hide)')
                    : l('钉住抽屉（保持展开）', 'Pin drawer (keep open)')
                }
                aria-label={dockState.pinned ? l('取消钉住', 'Unpin') : l('钉住抽屉', 'Pin drawer')}
                onClick={() => void rpc.invoke('edgeDock.setPinned', pluginId, !dockState.pinned)}
                className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
                style={{
                  color: dockState.pinned ? 'var(--desk-accent)' : 'var(--desk-text-secondary)',
                }}
              >
                {dockState.pinned ? <PinOff size={12} /> : <Pin size={12} />}
              </button>
            )}
            <button
              type="button"
              title={l('重启插件', 'Restart plugin')}
              aria-label={l('重启插件', 'Restart plugin')}
              onClick={() => handleRestart(pluginId)}
              className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <RotateCcw size={12} />
            </button>
            <button
              type="button"
              title={l('收起抽屉 (Esc)', 'Collapse drawer (Esc)')}
              aria-label={l('收起抽屉', 'Collapse drawer')}
              onClick={() => void rpc.invoke('edgeDock.collapse', pluginId, { forceUnpin: true })}
              className="desk-pressable w-[22px] h-[22px] flex items-center justify-center rounded-[5px] cursor-pointer"
              style={{ color: 'var(--desk-text-secondary)' }}
            >
              <ChevronUp size={13} />
            </button>
          </div>
        </div>

        {/* 内容区：兼容 Tier 1 与 Tier 2 插件 */}
        <div className="flex-1 min-h-0 relative">
          {plugin.manifest.tier === 2 ? (
            <Tier2Slot
              plugin={plugin}
              props={defaultProps}
              rpc={rpc}
              occluded={!isDrawerVisible}
              rect={{
                x: layout.panelOffsetX,
                y: headerHeight,
                w: layout.panelWidth,
                h: Math.max(0, layout.panelHeight - headerHeight),
              }}
              headerHeight={headerHeight}
              explicitBounds={{
                x: layout.panelOffsetX + 1,
                y: headerHeight,
                width: Math.max(0, layout.panelWidth - 2),
                height: Math.max(0, layout.panelHeight - headerHeight - 1),
              }}
              displayId={displayId}
              onAiRepair={handleAiRepair}
              onRestart={handleRestart}
              onDestroy={handleDestroy}
            />
          ) : (
            <IframeSlot
              plugin={plugin}
              props={defaultProps}
              theme={theme}
              rpc={rpc}
              dockState={dockState}
              onAiRepair={handleAiRepair}
              onRestart={handleRestart}
              onDestroy={handleDestroy}
            />
          )}
        </div>
      </div>
    </div>
  )
}
