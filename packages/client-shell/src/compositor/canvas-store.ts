import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_SCENE_GRAPH,
  SCENE_VERSION,
  THEME_PRESETS,
  applyCanvasLayoutModeForDisplay,
  extractDefaultProps,
  findFreeRect,
  resolveNodeEffectiveDisplay,
  snapRectToGrid,
  type CanvasLayoutMode,
  type DeskPluginManifest,
  type DisplayMetrics,
  type PluginRect,
  type PluginRuntimeState,
  type SceneGraph,
  type SceneNode,
  type SimpleRect,
  type ThemePresetId,
  type ThemeTokens,
} from '@superagent/shared'
import type { HostRpcService } from '../client-kernel'
import { applyThemeToDocument, type ApplyThemeOptions } from './theme-engine'

const THEME_ORDER: ThemePresetId[] = ['flat-light', 'flat-dark']
const RETIRED_BUILTIN_DEMO_PLUGIN_IDS = new Set(['builtin.clock-note', 'builtin.tier2-monitor'])

/**
 * v2 → v3：在 v2 之前画布一直跟随窗口管理器的模式，因此 `tiling` 场景总是由该耦合
 * 产生的——挂件被拉伸到占满整个桌面。这里将每个可见挂件恢复为其 manifest 的
 * `defaultRect`，并回退到自由布局。
 * 由于需要读取插件 manifest，此迁移步骤放在这里而非 schema 中。
 */
function migrateCanvasScene(scene: SceneGraph, plugins: PluginRuntimeState[]): SceneGraph {
  if (scene.version >= SCENE_VERSION) return scene
  // 只有 v2 → v3 的场景耦合了窗口管理器的平铺模式。v3+ 场景
  // 已经拥有独立的画布布局模式，绝不能重置其 `tiling` 设置。
  if (scene.version < 3 && scene.layoutMode === 'tiling') {
    const viewport = { w: window.innerWidth, h: window.innerHeight }
    const placed: SimpleRect[] = []
    const nodes = scene.nodes.map((node) => {
      if (!node.visible) return node
      const manifest = plugins.find((p) => p.manifest.id === node.pluginId)?.manifest
      if (!manifest) return node
      const { w, h } = manifest.defaultRect
      const free = findFreeRect(placed, w, h, viewport)
      placed.push({ x: free.x, y: free.y, w, h })
      return { ...node, x: free.x, y: free.y, w, h }
    })
    return { ...scene, version: SCENE_VERSION, layoutMode: 'free', nodes }
  }
  return { ...scene, version: SCENE_VERSION }
}

export function useCompositorStore(
  rpc: HostRpcService,
  options?: {
    isPrimaryDesktop?: boolean
    currentDisplay?: DisplayMetrics | null
    displays?: readonly DisplayMetrics[]
    displayIdHint?: string
  }
) {
  const isPrimaryDesktop = options?.isPrimaryDesktop ?? true
  const isPrimaryDesktopRef = useRef(isPrimaryDesktop)
  isPrimaryDesktopRef.current = isPrimaryDesktop
  const currentDisplayRef = useRef<DisplayMetrics | null>(options?.currentDisplay ?? null)
  currentDisplayRef.current = options?.currentDisplay ?? null
  const displaysRef = useRef<readonly DisplayMetrics[]>(options?.displays ?? [])
  displaysRef.current = options?.displays ?? []
  const displayIdHintRef = useRef<string | undefined>(options?.displayIdHint)
  displayIdHintRef.current = options?.displayIdHint
  const [scene, setScene] = useState<SceneGraph>(DEFAULT_SCENE_GRAPH)
  const [plugins, setPlugins] = useState<PluginRuntimeState[]>([])
  const [editMode, setEditMode] = useState(false)
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const saveTimerRef = useRef<number | null>(null)
  const lastLocalSaveJsonRef = useRef<string | null>(null)
  const sceneRef = useRef(scene)
  sceneRef.current = scene

  const scheduleSave = useCallback(
    (next: SceneGraph) => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = window.setTimeout(() => {
        // 记录本地提交的载荷，以便识别并跳过宿主回显的 `scene:updated`，
        // 避免触发渲染/保存的往返死循环。
        lastLocalSaveJsonRef.current = JSON.stringify(next)
        void rpc
          .invoke<SceneGraph>('scene.save', next)
          .then((saved) => {
            if (saved) lastLocalSaveJsonRef.current = JSON.stringify(saved)
          })
          .catch(() => undefined)
        void rpc
          .invoke(
            'shell.syncOccupiedRects',
            next.nodes.map((n) => ({ id: n.id, rect: { x: n.x, y: n.y, w: n.w, h: n.h } }))
          )
          .catch(() => undefined)
      }, 320)
    },
    [rpc]
  )

  const mutateScene = useCallback(
    (updater: (prev: SceneGraph) => SceneGraph) => {
      setScene((prev) => {
        const next = updater(prev)
        if (next === prev) return prev
        // 在 updater 内同步更新 ref，使同一提交周期触发的卸载清理逻辑
        // 能够看到新场景（例如从画布移除了某个节点）。
        sceneRef.current = next
        scheduleSave(next)
        return next
      })
    },
    [scheduleSave]
  )

  const hasVisibleNode = useCallback((nodeId: string): boolean => {
    return sceneRef.current.nodes.some((n) => n.id === nodeId && n.visible)
  }, [])

  const loadInitial = useCallback(async () => {
    try {
      const [loadedScene, loadedPlugins] = await Promise.all([
        rpc.invoke<SceneGraph>('scene.load'),
        rpc.invoke<PluginRuntimeState[]>('sandbox.listPlugins'),
      ])
      if (loadedScene) {
        const pluginList = Array.isArray(loadedPlugins) ? loadedPlugins : []
        const activePluginIds = new Set(pluginList.map((p) => p.manifest.id))
        const filteredNodes = loadedScene.nodes.filter(
          (n) => !(RETIRED_BUILTIN_DEMO_PLUGIN_IDS.has(n.pluginId) && !activePluginIds.has(n.pluginId))
        )
        const cleanedScene =
          filteredNodes.length === loadedScene.nodes.length
            ? loadedScene
            : { ...loadedScene, nodes: filteredNodes }
        const scene = migrateCanvasScene(cleanedScene, pluginList)
        sceneRef.current = scene
        setScene(scene)
        applyThemeToDocument(scene.theme, { animate: false })
        if (isPrimaryDesktopRef.current) {
          if (scene !== loadedScene) scheduleSave(scene)
          void rpc.invoke('shell.syncTheme', scene.theme).catch(() => undefined)
          void rpc
            .invoke(
              'shell.syncOccupiedRects',
              scene.nodes.map((n) => ({ id: n.id, rect: { x: n.x, y: n.y, w: n.w, h: n.h } }))
            )
            .catch(() => undefined)
        }
      }
      if (Array.isArray(loadedPlugins)) {
        setPlugins(loadedPlugins)
      }
    } finally {
      setReady(true)
    }
  }, [rpc, scheduleSave])

  useEffect(() => {
    void loadInitial()

    const unsubs = [
      rpc.on<PluginRuntimeState[]>('sandbox:plugins-updated', (next) => {
        if (Array.isArray(next)) setPlugins(next)
      }),
      rpc.on<{ pluginId: string }>('sandbox:plugin-destroyed', ({ pluginId }) => {
        setSelectedNodeId((cur) => {
          const match = sceneRef.current.nodes.find((n) => n.id === cur)
          return match?.pluginId === pluginId ? null : cur
        })
        if (!isPrimaryDesktopRef.current) return
        mutateScene((prev) => ({
          ...prev,
          nodes: prev.nodes.filter((n) => n.pluginId !== pluginId),
        }))
      }),
      rpc.on<{ displayId?: string } | undefined>('shell:toggle-edit', (ev) => {
        const targetId = ev?.displayId
        const myId = currentDisplayRef.current?.id ?? displayIdHintRef.current
        if (targetId && myId && displaysRef.current.length > 1 && targetId !== myId) {
          setEditMode(false)
          return
        }
        setEditMode((v) => !v)
      }),
      rpc.on<SceneGraph>('scene:updated', (updated) => {
        if (!updated || typeof updated !== 'object') return
        const incomingJson = JSON.stringify(updated)
        if (incomingJson === lastLocalSaveJsonRef.current) {
          lastLocalSaveJsonRef.current = null
          return
        }
        if (incomingJson === JSON.stringify(sceneRef.current)) return
        lastLocalSaveJsonRef.current = null
        sceneRef.current = updated
        setScene(updated)
        if (updated.theme) applyThemeToDocument(updated.theme, { animate: false })
      }),
      rpc.on<{ pluginId: string; manifest: DeskPluginManifest; rect: PluginRect }>(
        'ai:plugin-committed',
        ({ manifest, rect }) => {
          // 多个 desktopWindow 都会收到该广播；仅由主屏桌面追加节点，
          // 避免新的 AI 挂件在每块屏幕上重复创建一份。
          // edge-dock 插件由 EdgeDockManager 独立托管，不加入桌面画布。
          if (!isPrimaryDesktopRef.current || manifest.mountMode === 'edge-dock') return
          mutateScene((prev) => {
            const exists = prev.nodes.find((n) => n.pluginId === manifest.id)
            if (exists) {
              return {
                ...prev,
                nodes: prev.nodes.map((n) =>
                  n.pluginId === manifest.id ? { ...n, visible: true } : n
                ),
              }
            }
            const free = findFreeRect(
              prev.nodes.map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })),
              rect.w,
              rect.h,
              { w: window.innerWidth, h: window.innerHeight }
            )
            const maxZ = prev.nodes.reduce((m, n) => Math.max(m, n.zIndex), 0)
            const newNode: SceneNode = {
              id: `node-${manifest.id}-${Date.now().toString(36).slice(-4)}`,
              pluginId: manifest.id,
              x: free.x,
              y: free.y,
              w: rect.w,
              h: rect.h,
              zIndex: maxZ + 1,
              frameless: Boolean(rect.frameless),
              locked: false,
              visible: true,
              props: extractDefaultProps(manifest.propsSchema),
            }
            return { ...prev, nodes: [...prev.nodes, newNode] }
          })
        }
      ),
      rpc.on('host:rebooted', () => {
        void loadInitial()
      }),
    ]

    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current)
      for (const u of unsubs) u()
    }
  }, [rpc, loadInitial, mutateScene])

  const updateNode = useCallback(
    (nodeId: string, patch: Partial<SceneNode>) => {
      mutateScene((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, ...patch } : n)),
      }))
    },
    [mutateScene]
  )

  const commitNodeRect = useCallback(
    (nodeId: string, rect: { x: number; y: number; w: number; h: number }) => {
      mutateScene((prev) => {
        const viewport = { w: window.innerWidth, h: window.innerHeight }
        const finalRect =
          prev.layoutMode === 'grid' ? snapRectToGrid(rect, prev.grid, viewport) : rect
        return {
          ...prev,
          nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, ...finalRect } : n)),
        }
      })
    },
    [mutateScene]
  )

  const bringToFront = useCallback(
    (nodeId: string) => {
      mutateScene((prev) => {
        const target = prev.nodes.find((n) => n.id === nodeId)
        if (!target) return prev
        let maxZ = 0
        let maxCount = 0
        for (const n of prev.nodes) {
          if (n.zIndex > maxZ) {
            maxZ = n.zIndex
            maxCount = 1
          } else if (n.zIndex === maxZ) {
            maxCount += 1
          }
        }
        // 已是唯一最高层级时短路返回，避免普通点击重绘所有挂件并触发落盘
        if (target.zIndex === maxZ && maxCount === 1) {
          return prev
        }
        return {
          ...prev,
          nodes: prev.nodes.map((n) => (n.id === nodeId ? { ...n, zIndex: maxZ + 1 } : n)),
        }
      })
    },
    [mutateScene]
  )

  const updateNodeProp = useCallback(
    (nodeId: string, key: string, value: unknown) => {
      mutateScene((prev) => {
        const target = prev.nodes.find((n) => n.id === nodeId)
        if (!target || Object.is(target.props[key], value)) return prev
        return {
          ...prev,
          nodes: prev.nodes.map((n) =>
            n.id === nodeId ? { ...n, props: { ...n.props, [key]: value } } : n
          ),
        }
      })
    },
    [mutateScene]
  )

  const removeNode = useCallback(
    (nodeId: string) => {
      mutateScene((prev) => ({
        ...prev,
        nodes: prev.nodes.filter((n) => n.id !== nodeId),
      }))
      setSelectedNodeId((cur) => (cur === nodeId ? null : cur))
    },
    [mutateScene]
  )

  const mountPluginOnCanvas = useCallback(
    (manifest: DeskPluginManifest) => {
      if (manifest.mountMode === 'edge-dock') return
      mutateScene((prev) => {
        const targetDisplay = currentDisplayRef.current
        const allDisplays = displaysRef.current
        const multiDisplay = Boolean(targetDisplay && allDisplays.length > 1)
        const targetDisplayKey =
          targetDisplay && !targetDisplay.isPrimary ? targetDisplay.displayKey : undefined
        const existing = prev.nodes.find((n) => n.pluginId === manifest.id)
        if (existing) {
          return {
            ...prev,
            nodes: prev.nodes.map((n) =>
              n.id === existing.id
                ? {
                    ...n,
                    visible: true,
                    ...(targetDisplayKey ? { displayKey: targetDisplayKey } : {}),
                  }
                : n
            ),
          }
        }
        const sameDisplayRects = prev.nodes
          .filter(
            (n) =>
              n.visible &&
              (!multiDisplay || resolveNodeEffectiveDisplay(n, allDisplays)?.id === targetDisplay!.id)
          )
          .map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h }))
        const viewport = targetDisplay
          ? { w: targetDisplay.boundsDip.w, h: targetDisplay.boundsDip.h }
          : { w: window.innerWidth, h: window.innerHeight }
        const free = findFreeRect(
          sameDisplayRects,
          manifest.defaultRect.w,
          manifest.defaultRect.h,
          viewport
        )
        const maxZ = prev.nodes.reduce((m, n) => Math.max(m, n.zIndex), 0)
        return {
          ...prev,
          nodes: [
            ...prev.nodes,
            {
              id: `node-${manifest.id}-${Date.now().toString(36).slice(-4)}`,
              pluginId: manifest.id,
              x: free.x,
              y: free.y,
              w: manifest.defaultRect.w,
              h: manifest.defaultRect.h,
              zIndex: maxZ + 1,
              frameless: Boolean(manifest.defaultRect.frameless),
              locked: false,
              visible: true,
              props: extractDefaultProps(manifest.propsSchema),
              ...(targetDisplayKey ? { displayKey: targetDisplayKey } : {}),
            },
          ],
        }
      })
    },
    [mutateScene]
  )

  const setLayoutMode = useCallback(
    (mode: CanvasLayoutMode) => {
      mutateScene((prev) => {
        const targetDisplay = currentDisplayRef.current
        const viewport = targetDisplay
          ? { w: targetDisplay.boundsDip.w, h: targetDisplay.boundsDip.h }
          : { w: window.innerWidth, h: window.innerHeight }
        return applyCanvasLayoutModeForDisplay(
          prev,
          mode,
          viewport,
          targetDisplay,
          displaysRef.current
        )
      })
    },
    [mutateScene]
  )

  const setTheme = useCallback(
    (tokens: ThemeTokens, opts?: ApplyThemeOptions) => {
      applyThemeToDocument(tokens, opts)
      void rpc.invoke('shell.syncTheme', tokens).catch(() => undefined)
      mutateScene((prev) => ({ ...prev, theme: tokens }))
    },
    [mutateScene, rpc]
  )

  const setThemePreset = useCallback(
    (presetId: ThemePresetId) => {
      // 预设切换使用交叉淡入淡出；单项 Token 微调（滑块）立即生效。
      setTheme({ ...THEME_PRESETS[presetId] })
    },
    [setTheme]
  )

  const cycleTheme = useCallback(() => {
    const idx = THEME_ORDER.indexOf(sceneRef.current.theme.presetId)
    const next = THEME_ORDER[(idx + 1) % THEME_ORDER.length]
    setThemePreset(next)
  }, [setThemePreset])

  const updateThemeToken = useCallback(
    (key: keyof ThemeTokens, value: string) => {
      const next = { ...sceneRef.current.theme, [key]: value } as ThemeTokens
      setTheme(next, { animate: false })
    },
    [setTheme]
  )

  const updateWallpaperProps = useCallback(
    (patch: Record<string, unknown>) => {
      mutateScene((prev) => ({
        ...prev,
        wallpaperProps: { ...prev.wallpaperProps, ...patch },
      }))
    },
    [mutateScene]
  )

  return {
    scene,
    plugins,
    ready,
    editMode,
    setEditMode,
    selectedNodeId,
    setSelectedNodeId,
    updateNode,
    commitNodeRect,
    bringToFront,
    updateNodeProp,
    removeNode,
    mountPluginOnCanvas,
    setLayoutMode,
    setThemePreset,
    cycleTheme,
    updateThemeToken,
    updateWallpaperProps,
    hasVisibleNode,
    reload: loadInitial,
  }
}
