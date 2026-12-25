import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_SCENE_GRAPH,
  SCENE_VERSION,
  THEME_PRESETS,
  computeTilingRects,
  extractDefaultProps,
  findFreeRect,
  snapRectToGrid,
  type CanvasLayoutMode,
  type DeskPluginManifest,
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

const THEME_ORDER: ThemePresetId[] = ['glass-dark', 'glass-light']

/**
 * v2 → v3: until v2 the canvas followed the window manager's mode, so a `tiling` scene was
 * always produced by that coupling — widgets stretched to the whole desktop. Give every
 * visible widget back its manifest `defaultRect` and drop back to free layout.
 * Needs plugin manifests, which is why this step lives here and not in the schema.
 */
function migrateCanvasScene(scene: SceneGraph, plugins: PluginRuntimeState[]): SceneGraph {
  if (scene.version >= SCENE_VERSION) return scene
  // Only v2 → v3 scenes were coupled to the window manager's tiling mode. A v3+ scene
  // already has its own canvas layout mode and must never have `tiling` reset.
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
  options?: { isPrimaryDesktop?: boolean }
) {
  const isPrimaryDesktop = options?.isPrimaryDesktop ?? true
  const isPrimaryDesktopRef = useRef(isPrimaryDesktop)
  isPrimaryDesktopRef.current = isPrimaryDesktop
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
        // Remember the locally submitted payload so the host's `scene:updated` echo can be
        // recognized and skipped without triggering a render/save ping-pong.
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
        // Keep the ref in sync inside the updater so unmount cleanups fired during the
        // same commit observe the new scene (e.g. a node removed from the canvas).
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
        const scene = migrateCanvasScene(loadedScene, Array.isArray(loadedPlugins) ? loadedPlugins : [])
        sceneRef.current = scene
        setScene(scene)
        if (scene !== loadedScene) scheduleSave(scene)
        applyThemeToDocument(scene.theme, { animate: false })
        void rpc.invoke('shell.syncTheme', scene.theme).catch(() => undefined)
        void rpc
          .invoke(
            'shell.syncOccupiedRects',
            scene.nodes.map((n) => ({ id: n.id, rect: { x: n.x, y: n.y, w: n.w, h: n.h } }))
          )
          .catch(() => undefined)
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
        mutateScene((prev) => ({
          ...prev,
          nodes: prev.nodes.filter((n) => n.pluginId !== pluginId),
        }))
        setSelectedNodeId((cur) => {
          const match = sceneRef.current.nodes.find((n) => n.id === cur)
          return match?.pluginId === pluginId ? null : cur
        })
      }),
      rpc.on('shell:toggle-edit', () => {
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
          // Multiple desktopWindows receive this broadcast; only the primary desktop may
          // append the node so a new AI widget is not duplicated per screen.
          if (!isPrimaryDesktopRef.current) return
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
        const maxZ = prev.nodes.reduce((m, n) => Math.max(m, n.zIndex), 0)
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
      mutateScene((prev) => ({
        ...prev,
        nodes: prev.nodes.map((n) =>
          n.id === nodeId ? { ...n, props: { ...n.props, [key]: value } } : n
        ),
      }))
      const node = sceneRef.current.nodes.find((n) => n.id === nodeId)
      if (node) {
        void rpc
          .invoke('sandbox.tier2.pushProps', node.pluginId, { ...node.props, [key]: value })
          .catch(() => undefined)
      }
    },
    [mutateScene, rpc]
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
      mutateScene((prev) => {
        const existing = prev.nodes.find((n) => n.pluginId === manifest.id)
        if (existing) {
          return {
            ...prev,
            nodes: prev.nodes.map((n) => (n.id === existing.id ? { ...n, visible: true } : n)),
          }
        }
        const free = findFreeRect(
          prev.nodes.map((n) => ({ x: n.x, y: n.y, w: n.w, h: n.h })),
          manifest.defaultRect.w,
          manifest.defaultRect.h,
          { w: window.innerWidth, h: window.innerHeight }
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
        const viewport = { w: window.innerWidth, h: window.innerHeight }
        if (mode === 'tiling') {
          const tiled = computeTilingRects(
            prev.nodes.filter((n) => n.visible).map((n) => n.id),
            viewport,
            prev.grid.topInset,
            prev.grid.gap,
            prev.grid.marginX
          )
          return {
            ...prev,
            layoutMode: mode,
            nodes: prev.nodes.map((n) => (tiled[n.id] ? { ...n, ...tiled[n.id] } : n)),
          }
        }
        if (mode === 'grid') {
          return {
            ...prev,
            layoutMode: mode,
            nodes: prev.nodes.map((n) => ({
              ...n,
              ...snapRectToGrid({ x: n.x, y: n.y, w: n.w, h: n.h }, prev.grid, viewport),
            })),
          }
        }
        return { ...prev, layoutMode: mode }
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
      // Preset switches cross-fade; single-token tweaks (sliders) apply instantly.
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
