export interface WindowRuleMatch {
  /** 进程名匹配（不区分大小写，自动剥离 .exe 后缀，支持首尾 * 通配符，如 "unrealeditor*"） */
  process?: string | string[]
  /** Win32 窗口类名匹配（不区分大小写，支持首尾 * 通配符，如 "UnrealWindow"） */
  windowClass?: string | string[]
  /** 窗口标题包含子串（不区分大小写，任一命中即匹配） */
  titleIncludes?: string | string[]
}

export type WindowRuleEdgeDrawer = boolean | 'auto' | 'top' | 'side'
export type WindowRuleEdgeDrawerMode = 'below-topbar' | 'pass-through'

export interface WindowRule {
  id: string
  enabled?: boolean
  /** 匹配条件；按 id 增量覆写或禁用已有规则时可省略 */
  match?: WindowRuleMatch
  /**
   * 同进程（PID）主从窗口组：
   * 仅选举 1 个主锚点窗口（Leader）参与牌堆卡片或平铺树布局，
   * 同进程其余从窗口（Follower）永远不参与卡片与平铺相关逻辑，保持 Windows 默认窗口行为。
   */
  groupByProcess?: boolean
  /** 处于 agent-deck 的 home / router-viewer 对话态时，抑制该应用后台自发切焦点抢走屏幕 */
  suppressHomeFocusSteal?: boolean
  /** 被动跨窗口 win-foreground 稳态去抖毫秒数（合并瞬态弹窗/PIE 连续切焦点抖动，0 表示同步处理） */
  foregroundSettleMs?: number
  /** 辅助主窗口选举的标题特征子串（不区分大小写，如 "- Unreal Editor"） */
  leaderTitleHint?: string | string[]
  /** 辅助附属子窗/预览窗判定的标题特征子串（不区分大小写，如 "Preview [NetMode:"、"Standalone Game"） */
  followerTitleHint?: string | string[]
  /** 外部贴边自动隐藏抽屉识别策略：false 禁用、'auto' 顶边+侧边、'top' 仅顶边、'side' 仅侧边 */
  edgeDrawer?: WindowRuleEdgeDrawer
  /** 外部顶边抽屉与 TopBar 的叠放策略：'below-topbar' 收起态压至顶栏后方、'pass-through' 仅追踪不改 Z 序 */
  edgeDrawerMode?: WindowRuleEdgeDrawerMode
}

const UNREAL_LEADER_HINTS = ['- Unreal Editor', 'Unreal Editor']
const UNREAL_FOLLOWER_HINTS = [
  'Preview [NetMode:',
  'Standalone Game',
  'Play in ',
  'Output Log',
  'Message Log',
  'Content Browser',
  'Color Picker',
  'Session Frontend',
  'Widget Reflector',
]

export const DEFAULT_WINDOW_RULES: readonly WindowRule[] = [
  {
    id: 'builtin.unreal-slate',
    enabled: true,
    match: { windowClass: ['UnrealWindow'] },
    groupByProcess: true,
    suppressHomeFocusSteal: true,
    foregroundSettleMs: 50,
    leaderTitleHint: UNREAL_LEADER_HINTS,
    followerTitleHint: UNREAL_FOLLOWER_HINTS,
  },
  {
    id: 'builtin.unreal-process',
    enabled: true,
    match: { process: ['unrealeditor*', 'ue4editor*'] },
    groupByProcess: true,
    suppressHomeFocusSteal: true,
    foregroundSettleMs: 50,
    leaderTitleHint: UNREAL_LEADER_HINTS,
    followerTitleHint: UNREAL_FOLLOWER_HINTS,
  },
  {
    id: 'builtin.unity-editor',
    enabled: true,
    match: { process: ['unity'] },
    groupByProcess: true,
    suppressHomeFocusSteal: true,
    foregroundSettleMs: 50,
    leaderTitleHint: ['- Unity '],
    followerTitleHint: [
      'Color',
      'Gradient',
      'ObjectSelector',
      'Package Manager',
      'Profiler',
      'Build Settings',
    ],
  },
  {
    id: 'builtin.blender',
    enabled: true,
    match: { process: ['blender'] },
    groupByProcess: true,
    suppressHomeFocusSteal: true,
    foregroundSettleMs: 50,
    leaderTitleHint: ['Blender'],
    followerTitleHint: ['Blender Render', 'Blender Preferences', 'Preferences', 'File View'],
  },
  {
    id: 'builtin.davinci-resolve',
    enabled: true,
    match: { process: ['resolve'] },
    groupByProcess: true,
    suppressHomeFocusSteal: true,
    foregroundSettleMs: 50,
    leaderTitleHint: ['DaVinci Resolve'],
  },
  {
    id: 'builtin.qq-drawer',
    enabled: true,
    match: { process: ['qq', 'tim'], windowClass: ['TXGuiFoundation'] },
    edgeDrawer: 'auto',
    edgeDrawerMode: 'below-topbar',
  },
  {
    id: 'builtin.dingtalk-drawer',
    enabled: true,
    match: { process: ['dingtalk'] },
    edgeDrawer: 'auto',
    edgeDrawerMode: 'below-topbar',
  },
]

function toStringList(input: unknown, trimValues = true): string[] {
  if (typeof input === 'string') {
    if (!input.trim()) return []
    return [trimValues ? input.trim() : input]
  }
  if (Array.isArray(input)) {
    const out: string[] = []
    for (const item of input) {
      if (typeof item === 'string' && item.trim()) {
        out.push(trimValues ? item.trim() : item)
      }
    }
    return out
  }
  return []
}

export function stripExeExtension(name: string): string {
  const trimmed = name.trim()
  return trimmed.toLowerCase().endsWith('.exe') ? trimmed.slice(0, -4) : trimmed
}

function matchWildcardToken(valueLower: string, rawPattern: string): boolean {
  const pat = rawPattern.trim().toLowerCase()
  if (!pat) return false
  if (pat === '*') return true
  const startsStar = pat.startsWith('*')
  const endsStar = pat.endsWith('*')
  const core = pat.slice(startsStar ? 1 : 0, endsStar ? pat.length - 1 : pat.length)
  if (!core) return true
  if (startsStar && endsStar) return valueLower.includes(core)
  if (startsStar) return valueLower.endsWith(core)
  if (endsStar) return valueLower.startsWith(core)
  return valueLower === core
}

function hasNonEmptyMatch(match?: WindowRuleMatch): boolean {
  if (!match) return false
  return (
    toStringList(match.process).length > 0 ||
    toStringList(match.windowClass).length > 0 ||
    toStringList(match.titleIncludes).length > 0
  )
}

function sanitizeSingleRule(raw: unknown): WindowRule | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.trim()) return null
  const m =
    r.match && typeof r.match === 'object' && !Array.isArray(r.match)
      ? (r.match as Record<string, unknown>)
      : null
  const procList = m ? toStringList(m.process, true) : []
  const classList = m ? toStringList(m.windowClass, true) : []
  const titleList = m ? toStringList(m.titleIncludes, false) : []
  const settleRaw = r.foregroundSettleMs
  const foregroundSettleMs =
    typeof settleRaw === 'number' && Number.isFinite(settleRaw)
      ? Math.max(0, Math.min(500, Math.round(settleRaw)))
      : undefined
  const leaderHints = toStringList(r.leaderTitleHint, false)
  const followerHints = toStringList(r.followerTitleHint, false)
  const edgeDrawer: WindowRuleEdgeDrawer | undefined =
    typeof r.edgeDrawer === 'boolean' ||
    r.edgeDrawer === 'auto' ||
    r.edgeDrawer === 'top' ||
    r.edgeDrawer === 'side'
      ? r.edgeDrawer
      : undefined
  const edgeDrawerMode: WindowRuleEdgeDrawerMode | undefined =
    r.edgeDrawerMode === 'below-topbar' || r.edgeDrawerMode === 'pass-through'
      ? r.edgeDrawerMode
      : undefined
  const hasMatch = procList.length > 0 || classList.length > 0 || titleList.length > 0
  const hasAnyOverrideField =
    typeof r.enabled === 'boolean' ||
    typeof r.groupByProcess === 'boolean' ||
    typeof r.suppressHomeFocusSteal === 'boolean' ||
    foregroundSettleMs !== undefined ||
    leaderHints.length > 0 ||
    followerHints.length > 0 ||
    edgeDrawer !== undefined ||
    edgeDrawerMode !== undefined
  if (!hasMatch && !hasAnyOverrideField) {
    return null
  }
  return {
    id: r.id.trim(),
    ...(typeof r.enabled === 'boolean' ? { enabled: r.enabled } : {}),
    match: {
      ...(procList.length > 0 ? { process: procList } : {}),
      ...(classList.length > 0 ? { windowClass: classList } : {}),
      ...(titleList.length > 0 ? { titleIncludes: titleList } : {}),
    },
    ...(typeof r.groupByProcess === 'boolean' ? { groupByProcess: r.groupByProcess } : {}),
    ...(typeof r.suppressHomeFocusSteal === 'boolean'
      ? { suppressHomeFocusSteal: r.suppressHomeFocusSteal }
      : {}),
    ...(foregroundSettleMs !== undefined ? { foregroundSettleMs } : {}),
    ...(leaderHints.length > 0 ? { leaderTitleHint: leaderHints } : {}),
    ...(followerHints.length > 0 ? { followerTitleHint: followerHints } : {}),
    ...(edgeDrawer !== undefined ? { edgeDrawer } : {}),
    ...(edgeDrawerMode !== undefined ? { edgeDrawerMode } : {}),
  }
}

function mergeRuleOverride(base: WindowRule, override: WindowRule): WindowRule {
  const hasMatchOverride = hasNonEmptyMatch(override.match)
  return {
    ...base,
    ...override,
    enabled: override.enabled !== undefined ? override.enabled : base.enabled !== false,
    match: hasMatchOverride ? override.match : (base.match ?? {}),
  }
}

/**
 * 合并默认内置规则、`desk.bundle.yml` 与 `desk.patch.yml` 中的 `windowRules`：
 * - 同 `id` 规则按 `DEFAULT -> bundle -> patch` 逐层覆盖（可通过 `{ id: 'builtin.unreal-slate', enabled: false }` 关闭内置规则，或仅覆写单个属性而不重复填写 `match`）；
 * - 用户新增的不同 `id` 规则排在内置规则之前优先匹配。
 */
export function normalizeWindowRules(
  bundleRules?: readonly unknown[],
  patchRules?: readonly unknown[]
): WindowRule[] {
  const builtins = new Map<string, WindowRule>()
  for (const r of DEFAULT_WINDOW_RULES) {
    builtins.set(r.id, structuredClone(r))
  }
  const customMap = new Map<string, WindowRule>()
  const customOrder: string[] = []

  const applyLayer = (layer?: readonly unknown[]) => {
    if (!Array.isArray(layer)) return
    for (const raw of layer) {
      const parsed = sanitizeSingleRule(raw)
      if (!parsed) continue
      if (builtins.has(parsed.id)) {
        builtins.set(parsed.id, mergeRuleOverride(builtins.get(parsed.id)!, parsed))
      } else if (customMap.has(parsed.id)) {
        customMap.set(parsed.id, mergeRuleOverride(customMap.get(parsed.id)!, parsed))
      } else if (hasNonEmptyMatch(parsed.match)) {
        customMap.set(parsed.id, {
          ...parsed,
          enabled: parsed.enabled !== false,
        })
        customOrder.push(parsed.id)
      }
    }
  }

  applyLayer(bundleRules)
  applyLayer(patchRules)

  const result: WindowRule[] = []
  for (const id of customOrder) {
    const rule = customMap.get(id)
    if (rule) {
      result.push({
        ...rule,
        enabled: rule.enabled !== false,
        match: rule.match ?? {},
      })
    }
  }
  for (const rule of builtins.values()) {
    result.push({
      ...rule,
      enabled: rule.enabled !== false,
      match: rule.match ?? {},
    })
  }
  return result
}

export function matchWindowRule(
  win: { processName?: string; windowClass?: string; title?: string },
  rules: readonly WindowRule[] = DEFAULT_WINDOW_RULES
): WindowRule | null {
  const procLower = win.processName ? stripExeExtension(win.processName).toLowerCase() : ''
  const classLower = win.windowClass ? win.windowClass.trim().toLowerCase() : ''
  const titleLower = win.title ? win.title.toLowerCase() : ''

  for (const rule of rules) {
    if (rule.enabled === false || !rule.match) continue
    const procs = toStringList(rule.match.process)
    const classes = toStringList(rule.match.windowClass)
    const titles = toStringList(rule.match.titleIncludes, false)
    if (procs.length === 0 && classes.length === 0 && titles.length === 0) continue

    if (procs.length > 0) {
      if (!procLower) continue
      if (!procs.some((p) => matchWildcardToken(procLower, stripExeExtension(p)))) continue
    }
    if (classes.length > 0) {
      if (!classLower) continue
      if (!classes.some((c) => matchWildcardToken(classLower, c))) continue
    }
    if (titles.length > 0) {
      if (!titleLower) continue
      if (!titles.some((t) => titleLower.includes(t.toLowerCase()))) continue
    }
    return rule
  }
  return null
}

export function resolveProcessGroupKey(
  win: { pid?: number; processName?: string },
  rule: WindowRule | null | undefined
): string | null {
  if (!rule?.groupByProcess) return null
  if (typeof win.pid === 'number' && Number.isFinite(win.pid) && win.pid > 0) {
    return `pid:${Math.trunc(win.pid)}`
  }
  if (win.processName && win.processName.trim()) {
    const clean = stripExeExtension(win.processName).toLowerCase()
    if (clean) return `proc:${clean}`
  }
  return null
}

export function scoreProcessGroupLeader(
  win: { hwnd: string; title?: string; bounds: { w: number; h: number } },
  rule: WindowRule,
  opts?: { isExistingLeader?: boolean; isAlreadyInLayout?: boolean }
): number {
  const titleLower = (win.title ?? '').toLowerCase()
  const leaderHints = toStringList(rule.leaderTitleHint, false)
  const followerHints = toStringList(rule.followerTitleHint, false)
  const matchesFollower =
    followerHints.length > 0 && followerHints.some((h) => titleLower.includes(h.toLowerCase()))
  const matchesLeader =
    !matchesFollower &&
    leaderHints.length > 0 &&
    leaderHints.some((h) => titleLower.includes(h.toLowerCase()))

  let score = 0
  if (matchesFollower) score -= 10_000
  else if (matchesLeader) score += 10_000

  if (opts?.isExistingLeader) score += 5_000
  if (opts?.isAlreadyInLayout) score += 1_000

  const area = Math.max(0, win.bounds.w) * Math.max(0, win.bounds.h)
  score += Math.min(999, Math.floor(area / 10_000))
  return score
}
