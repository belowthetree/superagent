import { useCallback, useEffect, useState } from 'react'
import type { MergedDeskConfig } from '@superagent/shared'

export interface ShellSlotsRpcLike {
  invoke<T = unknown>(method: string, ...args: unknown[]): Promise<T>
  on(event: string, handler: () => void): () => void
}

export type ShellSlotId =
  | 'wallpaper'
  | 'statusbar'
  | 'launcher'
  | 'window-switcher'
  | 'focus-border'
  | 'snap-preview'
  | 'ai-creator'

export const SHELL_SLOT_PLUGIN_IDS: Record<ShellSlotId, string> = {
  wallpaper: 'plugin-wallpaper',
  statusbar: 'plugin-statusbar',
  launcher: 'plugin-launcher',
  'window-switcher': 'plugin-window-switcher',
  'focus-border': 'plugin-focus-border',
  'snap-preview': 'plugin-snap-preview',
  'ai-creator': 'plugin-ai-creator',
}

export interface ResolvedShellSlot {
  pluginId: string
  enabled: boolean
  config: Record<string, unknown>
}

export function resolveShellSlotState(
  merged: MergedDeskConfig | null | undefined,
  slotId: ShellSlotId
): ResolvedShellSlot {
  const pluginId = SHELL_SLOT_PLUGIN_IDS[slotId]
  const entry = merged?.plugins?.[pluginId]
  return {
    pluginId,
    enabled: entry ? entry.enabled !== false : true,
    config: entry?.config ? { ...entry.config } : {},
  }
}

export interface ShellPluginSlotsHandle {
  merged: MergedDeskConfig | null
  isEnabled(slotId: ShellSlotId): boolean
  getConfig(slotId: ShellSlotId): Record<string, unknown>
  refresh(): void
}

/**
 * Lightweight Tier 0 shell UI plugin slot registry honoring `desk.bundle.yml`
 * and `desk.patch.yml` `enabled` / `config` entries with live hot-reload.
 */
export function useShellPluginSlots(rpc: ShellSlotsRpcLike): ShellPluginSlotsHandle {
  const [merged, setMerged] = useState<MergedDeskConfig | null>(null)

  const refresh = useCallback(() => {
    void rpc
      .invoke<MergedDeskConfig>('config.getMerged')
      .then((cfg) => {
        if (cfg && typeof cfg === 'object') setMerged(cfg)
      })
      .catch(() => undefined)
  }, [rpc])

  useEffect(() => {
    refresh()
    const unsubs = [
      rpc.on('config:patch-changed', () => refresh()),
      rpc.on('host:rebooted', () => refresh()),
    ]
    return () => {
      for (const u of unsubs) u()
    }
  }, [rpc, refresh])

  const isEnabled = useCallback(
    (slotId: ShellSlotId) => resolveShellSlotState(merged, slotId).enabled,
    [merged]
  )

  const getConfig = useCallback(
    (slotId: ShellSlotId) => resolveShellSlotState(merged, slotId).config,
    [merged]
  )

  return { merged, isEnabled, getConfig, refresh }
}
