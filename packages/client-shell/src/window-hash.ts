import type { SecondaryTopbarMode } from '@superagent/shared'

export interface WindowHashParams {
  displayId?: string
  topbarMode?: SecondaryTopbarMode
  pluginId?: string
}

/**
 * 宿主所发单窗口 hash 查询参数的轻量解析器，例如：
 * `#desktop?displayId=123`、`#topbar?displayId=123&topbarMode=minimal`、
 * `#overlay?displayId=123`、`#edge-dock?pluginId=foo&displayId=123`。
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
  const mode = params.get('topbarMode')
  const topbarMode: SecondaryTopbarMode | undefined =
    mode === 'full' || mode === 'minimal' || mode === 'none' ? mode : undefined
  return { displayId, topbarMode, pluginId }
}
