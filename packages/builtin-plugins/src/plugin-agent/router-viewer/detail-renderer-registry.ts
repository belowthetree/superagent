import type React from 'react'
import type {
  RouterViewerTriggerEntry,
  TriggerDetailBlock,
  TriggerProgressSnapshot,
} from '@superagent/shared'

export interface RouterDetailRendererProps {
  routerId: string
  trigger: RouterViewerTriggerEntry
  snapshot: TriggerProgressSnapshot | null
  itemId?: string
  detailBlocks?: TriggerDetailBlock[]
  onRefresh: () => void
  onRunAction: (itemId: string, actionId: string, payload?: Record<string, unknown>) => void
  onDispatchPrompt: (prompt: string) => void
}

export interface PluginDetailSlotRequest {
  pluginId: string
  viewId: string
  title: string
  defaultHeightDip?: number
  routerId: string
  triggerId: string
  itemId?: string
  snapshot: TriggerProgressSnapshot | null
  customProps?: Record<string, unknown>
  onError?: (message: string) => void
}

export interface ResolvedProgressCustomViewSpec {
  pluginId: string
  viewId: string
  title: string
  heightDip: number
  bundleNonce: number
  customProps?: Record<string, unknown>
}

export function resolveProgressCustomViewSpec(
  trg: RouterViewerTriggerEntry
): ResolvedProgressCustomViewSpec | null {
  const cv = trg.snapshot?.customView
  if (cv) {
    const matched = trg.pluginDetailViews.find(
      (v) => v.pluginId === cv.pluginId && v.viewId === cv.viewId
    )
    return {
      pluginId: cv.pluginId,
      viewId: cv.viewId,
      title: matched?.title ?? cv.viewId,
      heightDip: cv.heightDip ?? matched?.defaultHeightDip ?? 220,
      bundleNonce: matched?.bundleNonce ?? 0,
      customProps: cv.props,
    }
  }
  const fallback = trg.pluginDetailViews[0]
  if (!fallback) return null
  return {
    pluginId: fallback.pluginId,
    viewId: fallback.viewId,
    title: fallback.title,
    heightDip: fallback.defaultHeightDip ?? 220,
    bundleNonce: fallback.bundleNonce ?? 0,
  }
}

type DetailRendererComponent = React.ComponentType<RouterDetailRendererProps>

const registry = new Map<string, DetailRendererComponent>()

export const RouterDetailRendererRegistry = {
  register(providerType: string, component: DetailRendererComponent): () => void {
    registry.set(providerType, component)
    return () => {
      if (registry.get(providerType) === component) {
        registry.delete(providerType)
      }
    }
  },
  get(providerType: string): DetailRendererComponent | undefined {
    return registry.get(providerType)
  },
  unregister(providerType: string): boolean {
    return registry.delete(providerType)
  },
}
