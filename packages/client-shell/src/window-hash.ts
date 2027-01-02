import type { AgentSettingsTab, SecondaryTopbarMode } from '@superagent/shared'

export interface WindowHashParams {
  displayId?: string
  topbarMode?: SecondaryTopbarMode
  pluginId?: string
  nodeId?: string
  tab?: AgentSettingsTab
}

/**
 * 宿主所发单窗口 hash 查询参数的轻量解析器，例如：
 * `#desktop?displayId=123`、`#topbar?displayId=123&topbarMode=minimal`、
 * `#overlay?displayId=123`、`#edge-dock?pluginId=foo&displayId=123`、
 * `#agent-settings?tab=appearance`。
 */
export function parseWindowHashParams(
  hash: string = typeof window !== 'undefined' ? window.location.hash : ''
): WindowHashParams {
  const raw = hash.replace(/^#\/?/, '')
  const queryIndex = raw.indexOf('?')
  if (queryIndex < 0) return {}
  const params = new URLSearchParams(raw.slice(queryIndex + 1))
  const displayId = params.get('displayId') || undefined
  const pluginId = params.get('pluginId') || undefined
  const nodeId = params.get('nodeId') || undefined
  const mode = params.get('topbarMode')
  const topbarMode: SecondaryTopbarMode | undefined =
    mode === 'full' || mode === 'minimal' || mode === 'none' ? mode : undefined
  const rawTab = params.get('tab')
  const tab: AgentSettingsTab | undefined =
    rawTab === 'appearance' ||
    rawTab === 'providers' ||
    rawTab === 'agents' ||
    rawTab === 'policy' ||
    rawTab === 'usage' ||
    rawTab === 'deck' ||
    rawTab === 'voice' ||
    rawTab === 'remote'
      ? rawTab
      : undefined
  return { displayId, topbarMode, pluginId, nodeId, tab }
}
