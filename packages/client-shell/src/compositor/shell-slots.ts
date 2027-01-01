import { useCallback, useEffect, useMemo, useState } from 'react'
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
  | 'agent'
  | 'file-explorer'
  | 'voice'

export const SHELL_SLOT_PLUGIN_IDS: Record<ShellSlotId, string> = {
  wallpaper: 'plugin-wallpaper',
  statusbar: 'plugin-statusbar',
  launcher: 'plugin-launcher',
  'window-switcher': 'plugin-window-switcher',
  'focus-border': 'plugin-focus-border',
  'snap-preview': 'plugin-snap-preview',
  agent: 'plugin-agent',
  'file-explorer': 'plugin-file-explorer',
  voice: 'plugin-voice',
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
 * 轻量级 Tier 0 壳层 UI 插件插槽注册表，遵循 `desk.bundle.yml`
 * 与 `desk.patch.yml` 中的 `enabled` / `config` 配置，并支持实时热重载。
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

  return useMemo(
    () => ({ merged, isEnabled, getConfig, refresh }),
    [merged, isEnabled, getConfig, refresh]
  )
}
