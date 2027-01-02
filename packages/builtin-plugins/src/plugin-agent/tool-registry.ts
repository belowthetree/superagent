import type { Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_ROUTER_TOOL_POLICY,
  THEME_PRESETS,
  classifyToolGroup,
  getDeckDirections,
  isSmartOverlayMode,
  type AgentToolGroupId,
  type AgentToolSummary,
  type AgentToolsPolicyConfig,
  type DeckConfig,
  type DeskPatchConfig,
  type HyprDirection,
  type LayoutMode,
  type LlmToolDefinition,
  type RouterToolPolicy,
  type TaskbarMode,
  type ThemePresetId,
  type ThemeTokens,
} from '@superagent/shared'
import type { AgentTool } from '@superagent/host-kernel'
import type { AgentSessionStore } from './session-store'
import type { WidgetPipelineEngine } from './widget-pipeline'
import { registerBuiltinWorkspaceTools } from './workspace-tools'

export { classifyToolGroup }

export interface ToolFilterOptions {
  callerKind?: 'worker' | 'router'
  toolPolicy?: RouterToolPolicy
  isSubrouter?: boolean
  parentToolPolicy?: RouterToolPolicy
  skillsEnabled?: boolean
  hasParentRouter?: boolean
  toolsConfig?: AgentToolsPolicyConfig
  runtimeId?: string
}

const ROUTER_IDENTITY_SCOPED_PREFIXES = ['router.subrouter.', 'router.parent.']
const ROUTER_IDENTITY_SCOPED_EXACT = new Set(['router.status.set'])
const SUBROUTER_AUTO_ALLOW_TOOLS = new Set([
  'router.parent.report',
  'router.parent.ask',
  'router.status.set',
])

export function isRouterIdentityScopedTool(name: string): boolean {
  return (
    ROUTER_IDENTITY_SCOPED_EXACT.has(name) ||
    ROUTER_IDENTITY_SCOPED_PREFIXES.some((p) => name.startsWith(p))
  )
}

export function matchToolPattern(pattern: string, toolName: string): boolean {
  if (pattern === '*') return true
  if (pattern === toolName) return true
  if (!pattern.includes('*')) return false
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  return new RegExp(`^${escaped}$`).test(toolName)
}

function matchesPolicyAllow(
  tool: Pick<AgentToolSummary, 'name' | 'source'>,
  policy: RouterToolPolicy
): boolean {
  const allowList =
    Array.isArray(policy.allow) && policy.allow.length > 0
      ? policy.allow
      : DEFAULT_ROUTER_TOOL_POLICY.allow

  if (tool.source === 'plugin' && !policy.includePluginTools) return false
  if (tool.source === 'mcp' && !policy.includeMcpTools) return false
  if (
    tool.source === 'builtin' &&
    !tool.name.startsWith('router.') &&
    !policy.includeDesktopTools
  ) {
    return false
  }

  return allowList.some((pat) => matchToolPattern(pat, tool.name))
}

export function isRouterToolSummaryAllowed(
  tool: Pick<AgentToolSummary, 'name' | 'source' | 'visibility' | 'routerScope'>,
  opts?: {
    toolPolicy?: RouterToolPolicy
    isSubrouter?: boolean
    parentToolPolicy?: RouterToolPolicy
    skillsEnabled?: boolean
    toolsConfig?: AgentToolsPolicyConfig
    runtimeId?: string
  }
): boolean {
  // ExternalMcpServer 无 routerId 上下文，屏蔽依赖当前路由身份的工具
  if (opts?.runtimeId === 'external-mcp' && isRouterIdentityScopedTool(tool.name)) {
    return false
  }

  if (opts?.toolsConfig) {
    if (opts.toolsConfig.enabled === false) return false
    if (opts.runtimeId && opts.toolsConfig.perRuntime) {
      const override = opts.toolsConfig.perRuntime[opts.runtimeId]
      if (override?.enabled === false) return false
      if (
        Array.isArray(override?.disabledTools) &&
        override.disabledTools.includes(tool.name)
      ) {
        return false
      }
    }
  }

  const visibility = tool.visibility ?? 'all'
  if (visibility === 'worker') return false

  // 层级可见性硬隔离（routerScope）
  const routerScope = tool.routerScope ?? 'all'
  if (opts?.isSubrouter) {
    if (routerScope === 'top-level-only') return false
  } else {
    if (routerScope === 'subrouter-only') return false
  }

  const policy = opts?.toolPolicy ?? DEFAULT_ROUTER_TOOL_POLICY
  const parentPolicy = opts?.isSubrouter ? opts?.parentToolPolicy : undefined
  // deny 取父子并集
  if (policy.deny && policy.deny.some((pat) => matchToolPattern(pat, tool.name))) {
    return false
  }
  if (parentPolicy?.deny && parentPolicy.deny.some((pat) => matchToolPattern(pat, tool.name))) {
    return false
  }

  if (
    (tool.name === 'router.skill.list' || tool.name === 'router.skill.read') &&
    opts?.skillsEnabled !== false
  ) {
    return true
  }

  // 子路由基础通信豁免（仅当未被父/子 deny 显式拒绝）
  if (opts?.isSubrouter && SUBROUTER_AUTO_ALLOW_TOOLS.has(tool.name)) {
    return true
  }

  if (opts?.toolsConfig) {
    const group = classifyToolGroup(tool)
    if (opts.toolsConfig.groups && opts.toolsConfig.groups[group] === false) {
      return false
    }
  }

  if (!matchesPolicyAllow(tool, policy)) return false
  if (parentPolicy && !matchesPolicyAllow(tool, parentPolicy)) return false

  return true
}

export class AgentToolRegistry {
  private readonly tools = new Map<string, AgentTool>()

  register(tool: AgentTool): () => void {
    this.tools.set(tool.name, tool)
    return () => {
      if (this.tools.get(tool.name) === tool) {
        this.tools.delete(tool.name)
      }
    }
  }

  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  unregisterByPrefix(prefix: string, source?: AgentTool['source']): number {
    let removed = 0
    for (const [name, tool] of Array.from(this.tools.entries())) {
      if (name.startsWith(prefix) && (!source || tool.source === source)) {
        this.tools.delete(name)
        removed += 1
      }
    }
    return removed
  }

  get(name: string): AgentTool | undefined {
    return this.tools.get(name)
  }

  isToolAllowed(tool: AgentTool, filter?: ToolFilterOptions): boolean {
    if (filter?.toolsConfig) {
      if (filter.toolsConfig.enabled === false) return false
      const group = classifyToolGroup(tool)
      if (filter.toolsConfig.groups && filter.toolsConfig.groups[group] === false) {
        return false
      }
      if (filter.runtimeId && filter.toolsConfig.perRuntime) {
        const override = filter.toolsConfig.perRuntime[filter.runtimeId]
        if (override?.enabled === false) return false
        if (
          Array.isArray(override?.disabledTools) &&
          override.disabledTools.includes(tool.name)
        ) {
          return false
        }
      }
    }

    if (tool.builtinRuntimeOnly && filter?.runtimeId && filter.runtimeId !== 'builtin') {
      return false
    }

    const callerKind = filter?.callerKind ?? 'worker'
    const visibility = tool.visibility ?? 'all'

    if (callerKind === 'worker') {
      if (visibility === 'router') return false
      if (tool.name === 'session.report_to_router' && !filter?.hasParentRouter) {
        return false
      }
      return true
    }

    // callerKind === 'router'
    return isRouterToolSummaryAllowed(tool, {
      toolPolicy: filter?.toolPolicy,
      isSubrouter: filter?.isSubrouter,
      parentToolPolicy: filter?.parentToolPolicy,
      skillsEnabled: filter?.skillsEnabled,
      toolsConfig: filter?.toolsConfig,
      runtimeId: filter?.runtimeId,
    })
  }

  listSummaries(): AgentToolSummary[] {
    return Array.from(this.tools.values())
      .map((t) => ({
        name: t.name,
        source: t.source,
        description: t.description,
        inputSchema: t.inputSchema,
        risk: t.risk,
        visibility: t.visibility ?? 'all',
        ...(t.routerScope ? { routerScope: t.routerScope } : {}),
        ...(t.autoApproveWhenTrusted ? { autoApproveWhenTrusted: true } : {}),
        timeoutMs: t.timeoutMs,
        pluginId: t.pluginId,
        serverId: t.serverId,
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  listAllowed(filter?: ToolFilterOptions): AgentTool[] {
    return Array.from(this.tools.values())
      .filter((t) => this.isToolAllowed(t, filter))
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  toLlmToolDefinitions(filter?: ToolFilterOptions): LlmToolDefinition[] {
    return this.listAllowed(filter).map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }))
  }
}

export function validateToolInput(
  schema: Record<string, unknown>,
  input: unknown
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: '工具参数必须为 JSON 对象' }
  }
  const obj = input as Record<string, unknown>
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
  for (const key of required) {
    if (obj[key] === undefined || obj[key] === null) {
      return { ok: false, error: `缺少必填参数: ${key}` }
    }
  }
  const props =
    schema.properties && typeof schema.properties === 'object'
      ? (schema.properties as Record<string, { type?: string; enum?: unknown[] }>)
      : {}
  for (const [key, spec] of Object.entries(props)) {
    const val = obj[key]
    if (val === undefined || val === null) continue
    if (spec.type === 'string' && typeof val !== 'string') {
      return { ok: false, error: `参数 ${key} 应为 string` }
    }
    if (spec.type === 'number' && typeof val !== 'number') {
      return { ok: false, error: `参数 ${key} 应为 number` }
    }
    if (spec.type === 'boolean' && typeof val !== 'boolean') {
      return { ok: false, error: `参数 ${key} 应为 boolean` }
    }
    if (spec.type === 'array' && !Array.isArray(val)) {
      return { ok: false, error: `参数 ${key} 应为 array` }
    }
    if (spec.type === 'object' && (typeof val !== 'object' || Array.isArray(val))) {
      return { ok: false, error: `参数 ${key} 应为 object` }
    }
    if (Array.isArray(spec.enum) && !spec.enum.includes(val)) {
      return { ok: false, error: `参数 ${key} 取值必须为 ${spec.enum.join(' / ')} 之一` }
    }
  }
  return { ok: true, value: obj }
}

/**
 * 注册覆盖全部三个风险级别（`read` / `mutate` / `dangerous`）的内置桌面智体工具。
 */
export function registerBuiltinDesktopTools(
  ctx: Context,
  registry: AgentToolRegistry,
  deps: {
    sessionStore: AgentSessionStore
    widgetPipeline: WidgetPipelineEngine
  }
): void {
  const add = <T = Record<string, unknown>>(tool: AgentTool<T, unknown>) => {
    registry.register(tool as AgentTool)
  }

  const requireOsBridge = () => {
    const osb = ctx.get('osBridge')
    if (!osb) throw new Error('osBridge 服务当前不可用')
    return osb
  }

  const requireWm = () => {
    const wm = ctx.get('wm')
    if (!wm) throw new Error('wm 窗口管理服务当前不可用')
    return wm
  }

  // ---- 只读工具（自动放行） ----

  add({
    name: 'desktop.inspect',
    source: 'builtin',
    risk: 'read',
    description: '自省桌面运行时状态：活跃服务、已安装插件、主题 Token、空闲坐标与当前 LLM 路由',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ctx.inspectHost.getSnapshot(),
  })

  add({
    name: 'os.list_windows',
    source: 'builtin',
    risk: 'read',
    description: '列出当前打开的外部应用窗口（含 hwnd、标题、坐标、进程名与所在 displayId）',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => requireOsBridge().listOpenWindows(),
  })

  add({
    name: 'os.list_displays',
    source: 'builtin',
    risk: 'read',
    description: '列出所有已连接显示器的物理/DIP 坐标、缩放比例、主屏标记与 displayKey',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ctx.hostDeps.listDisplays?.() ?? [],
  })

  add<{ query: string; limit?: number }>({
    name: 'os.search_files',
    source: 'builtin',
    risk: 'read',
    description: '按关键词搜索本地常用目录中的文件或文件夹',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '文件名关键词' },
        limit: { type: 'number', description: '最多返回条数，默认 12' },
      },
    },
    execute: async (input) => requireOsBridge().searchFiles(input.query, input.limit ?? 12),
  })

  add({
    name: 'os.scan_apps',
    source: 'builtin',
    risk: 'read',
    description: '扫描系统已安装应用列表',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => requireOsBridge().scanApplications(),
  })

  add({
    name: 'clipboard.read',
    source: 'builtin',
    risk: 'read',
    description: '读取当前系统剪贴板文本',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => ({ text: requireOsBridge().readClipboard() }),
  })

  add({
    name: 'widget.list',
    source: 'builtin',
    risk: 'read',
    description: '列出已安装的桌面挂件与插件运行时状态',
    inputSchema: { type: 'object', properties: {} },
    execute: async () =>
      ctx.sandboxHost.listPlugins().map((p) => ({
        id: p.manifest.id,
        name: p.manifest.name,
        tier: p.manifest.tier,
        status: p.status,
        enabled: p.enabled,
        buildMode: p.manifest.buildMode ?? 'source-jit',
        lastError: p.lastError,
      })),
  })

  add<{ pluginId: string }>({
    name: 'widget.get_source',
    source: 'builtin',
    risk: 'read',
    description: '读取指定挂件的 manifest 与 source.tsx 源码',
    inputSchema: {
      type: 'object',
      required: ['pluginId'],
      properties: { pluginId: { type: 'string', description: '插件 ID' } },
    },
    execute: async (input) => {
      const src = await deps.widgetPipeline.getPluginSource(input.pluginId)
      if (!src) throw new Error(`未找到插件源码: ${input.pluginId}`)
      return src
    },
  })

  add<{ query: string; limit?: number }>({
    name: 'memory.recall',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '按关键词检索用户透明长期记忆（memory.json）',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '检索关键词' },
        limit: { type: 'number', description: '最多返回条数' },
      },
    },
    execute: async (input) => deps.sessionStore.recall(input.query, input.limit ?? 6),
  })

  // ---- 变更工具（受审批策略控制） ----

  add<{ hwnd: string }>({
    name: 'os.focus_window',
    source: 'builtin',
    risk: 'mutate',
    description: '聚焦并前置指定 hwnd 的窗口',
    inputSchema: {
      type: 'object',
      required: ['hwnd'],
      properties: { hwnd: { type: 'string' } },
    },
    execute: async (input) => ({ ok: requireOsBridge().focusWindow(input.hwnd), hwnd: input.hwnd }),
  })

  add<{ target: string }>({
    name: 'os.launch_app',
    source: 'builtin',
    risk: 'mutate',
    description: '启动本地应用程序或系统 URI（如 ms-settings:）',
    inputSchema: {
      type: 'object',
      required: ['target'],
      properties: { target: { type: 'string' } },
    },
    execute: async (input) => ({ ok: await requireOsBridge().launchApp(input.target) }),
  })

  add<{ url: string }>({
    name: 'os.open_external',
    source: 'builtin',
    risk: 'mutate',
    description: '在默认浏览器中打开外部链接（http/https）',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string' } },
    },
    execute: async (input) => ({ ok: await requireOsBridge().openExternal(input.url) }),
  })

  add<{ path?: string }>({
    name: 'explorer.open',
    source: 'builtin',
    risk: 'read',
    description: '在智能优先模式下打开独立文件浏览器牌堆（可选定位到指定目录或文件）',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string' } },
    },
    execute: async (input) => {
      const explorer = ctx.get('explorer')
      if (!explorer) throw new Error('plugin-file-explorer 服务未启用')
      return { ok: explorer.open(input.path) }
    },
  })

  const SMART_OVERLAY_WM_REJECT = {
    ok: false,
    error: '当前处于智能叠加模式，不干预外部窗口排布',
  } as const

  add<{ mode: LayoutMode }>({
    name: 'wm.set_mode',
    source: 'builtin',
    risk: 'mutate',
    description:
      '切换外部窗口管理布局模式（agent-deck 智能优先模式 / smart-overlay 智能叠加模式 / free / tiling / grid / monocle）',
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: {
          type: 'string',
          enum: ['agent-deck', 'smart-overlay', 'free', 'tiling', 'grid', 'monocle'],
        },
      },
    },
    execute: async (input) => requireWm().setMode(input.mode),
  })

  const normalizeHyprDirection = (raw: string): HyprDirection => {
    const lower = String(raw ?? '').trim().toLowerCase()
    if (lower === 'left' || lower === 'l') return 'l'
    if (lower === 'right' || lower === 'r') return 'r'
    if (lower === 'up' || lower === 'u') return 'u'
    if (lower === 'down' || lower === 'd') return 'd'
    throw new Error(`Invalid direction "${raw}": expected left/right/up/down or l/r/u/d`)
  }

  add<{ direction: string }>({
    name: 'wm.move_focus',
    source: 'builtin',
    risk: 'mutate',
    description:
      '按方向切换窗口焦点或在智能优先模式下翻页/放大/还原（left / right / up / down）',
    inputSchema: {
      type: 'object',
      required: ['direction'],
      properties: {
        direction: {
          type: 'string',
          enum: ['left', 'right', 'up', 'down', 'l', 'r', 'u', 'd'],
        },
      },
    },
    execute: async (input) => {
      const wm = requireWm()
      if (isSmartOverlayMode(wm.getMode())) return SMART_OVERLAY_WM_REJECT
      return { focusedHwnd: wm.moveFocus(normalizeHyprDirection(input.direction)) }
    },
  })

  add<{ direction: string }>({
    name: 'wm.swap_window',
    source: 'builtin',
    risk: 'mutate',
    description: '按方向与相邻窗口/卡片交换顺序（到达边缘支持跨屏迁移）',
    inputSchema: {
      type: 'object',
      required: ['direction'],
      properties: {
        direction: {
          type: 'string',
          enum: ['left', 'right', 'up', 'down', 'l', 'r', 'u', 'd'],
        },
      },
    },
    execute: async (input) => {
      const wm = requireWm()
      if (isSmartOverlayMode(wm.getMode())) return SMART_OVERLAY_WM_REJECT
      return { ok: wm.swapWindow(normalizeHyprDirection(input.direction)) }
    },
  })

  add<{ displayId?: string; allDisplays?: boolean }>({
    name: 'deck.get_state',
    source: 'builtin',
    risk: 'read',
    description: '读取智能优先模式（agent-deck）当前阶段、牌堆页序、激活窗口及露边几何状态',
    inputSchema: {
      type: 'object',
      properties: {
        displayId: { type: 'string' },
        allDisplays: { type: 'boolean' },
      },
    },
    execute: async (input) => {
      const wm = requireWm()
      return {
        state: wm.getDeckState(input.displayId),
        ...(input.allDisplays ? { allStates: wm.getAllDeckStates() } : {}),
      }
    },
  })

  add<{
    action:
      | 'enter'
      | 'return'
      | 'next'
      | 'prev'
      | 'expand'
      | 'restore'
      | 'home'
      | 'desktop'
      | 'jump'
      | 'minimize'
    hwnd?: string
    displayId?: string
  }>({
    name: 'deck.control',
    source: 'builtin',
    risk: 'mutate',
    description:
      '操控智能优先模式牌堆：进入翻页区/下一页(enter|next)、上一页/回主页(return|prev)、放大(expand)、还原(restore)、回常驻主页(home)、双向分开显示桌面(desktop)、直达指定窗口页(jump，需传 hwnd)或最小化当前卡片(minimize)',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: [
            'enter',
            'return',
            'next',
            'prev',
            'expand',
            'restore',
            'home',
            'desktop',
            'jump',
            'minimize',
          ],
        },
        hwnd: { type: 'string' },
        displayId: { type: 'string' },
      },
    },
    execute: async (input) => {
      const wm = requireWm()
      if (isSmartOverlayMode(wm.getMode())) return SMART_OVERLAY_WM_REJECT
      const cur = wm.getDeckState(input.displayId)
      const { enterDir, returnDir } = getDeckDirections(cur.pagerSide)
      switch (input.action) {
        case 'enter':
        case 'next':
          return wm.deckNavigate(enterDir, input.displayId)
        case 'return':
        case 'prev':
          return wm.deckNavigate(returnDir, input.displayId)
        case 'expand':
          return wm.deckExpandActive(input.displayId)
        case 'restore':
          return wm.deckRestoreFromExpanded(input.displayId)
        case 'home':
          return wm.deckFocusHome(input.displayId)
        case 'desktop':
          return wm.deckToggleDesktop(input.displayId)
        case 'jump':
          if (!input.hwnd) throw new Error('deck.control action="jump" requires hwnd')
          return wm.deckJumpToPage(input.hwnd, input.displayId)
        case 'minimize':
          return { ok: wm.minimizeActive(), state: wm.getDeckState(input.displayId) }
        default:
          throw new Error(`Unsupported deck.control action: ${String(input.action)}`)
      }
    },
  })

  add<Partial<DeckConfig>>({
    name: 'deck.update_config',
    source: 'builtin',
    risk: 'mutate',
    description:
      '调整智能优先模式翻页配置（pagerSide、peekWidthDip、maxVisibleStackDepth、activePageWidthRatio、expandedArrowBehavior、onNewWindowInHome、rememberLastPage、showDeckHud、deckHudSize）',
    inputSchema: {
      type: 'object',
      properties: {
        pagerSide: { type: 'string', enum: ['right', 'left'] },
        peekWidthDip: { type: 'number' },
        desktopEdgePeekDip: { type: 'number' },
        maxVisibleStackDepth: { type: 'number' },
        activePageWidthRatio: { type: 'number' },
        activePageHeightRatio: { type: 'number' },
        expandedArrowBehavior: { type: 'string', enum: ['restore-and-step', 'restore-only'] },
        onNewWindowInHome: { type: 'string', enum: ['enter-deck', 'enter-expanded', 'stay-home'] },
        rememberLastPage: { type: 'boolean' },
        showDeckHud: { type: 'boolean' },
        deckHudSize: { type: 'number' },
      },
    },
    execute: async (input) => requireWm().updateDeckConfig(input),
  })

  add<{ hwnd: string; targetDisplayId: string }>({
    name: 'wm.move_to_display',
    source: 'builtin',
    risk: 'mutate',
    description: '将指定窗口迁移至目标显示器（displayId）',
    inputSchema: {
      type: 'object',
      required: ['hwnd', 'targetDisplayId'],
      properties: {
        hwnd: { type: 'string' },
        targetDisplayId: { type: 'string' },
      },
    },
    execute: async (input) => {
      const wm = requireWm()
      if (isSmartOverlayMode(wm.getMode())) return SMART_OVERLAY_WM_REJECT
      return {
        ok: wm.moveWindowToDisplay(input.hwnd, input.targetDisplayId),
        hwnd: input.hwnd,
        targetDisplayId: input.targetDisplayId,
      }
    },
  })

  add<{ hwnd: string }>({
    name: 'wm.toggle_floating',
    source: 'builtin',
    risk: 'mutate',
    description: '切换指定窗口在浮动与平铺状态之间转换',
    inputSchema: {
      type: 'object',
      required: ['hwnd'],
      properties: { hwnd: { type: 'string' } },
    },
    execute: async (input) => {
      const wm = requireWm()
      if (isSmartOverlayMode(wm.getMode())) return SMART_OVERLAY_WM_REJECT
      return wm.toggleFloating(input.hwnd)
    },
  })

  add<{ presetId?: ThemePresetId; tokens?: Partial<ThemeTokens> }>({
    name: 'desktop.set_theme',
    source: 'builtin',
    risk: 'mutate',
    description: '切换桌面主题 Preset（flat-light / flat-dark）或微调语义化主题 Token',
    inputSchema: {
      type: 'object',
      properties: {
        presetId: {
          type: 'string',
          enum: ['flat-light', 'flat-dark'],
        },
        tokens: { type: 'object' },
      },
    },
    execute: async (input) => {
      const currentScene = await ctx.configPatch.loadScene()
      const basePreset = input.presetId ? THEME_PRESETS[input.presetId] : currentScene.theme
      const nextTheme: ThemeTokens = {
        ...basePreset,
        ...(input.tokens ?? {}),
        presetId: input.presetId ?? basePreset.presetId,
      }
      await ctx.configPatch.saveScene({
        ...currentScene,
        theme: nextTheme,
      })
      ctx.emit('theme:changed', nextTheme)
      ctx.sandboxHost.broadcastThemeToTier2(nextTheme)
      ctx.gateway.broadcast('theme:changed', nextTheme)
      return { ok: true, theme: nextTheme }
    },
  })

  add<{ prompt: string; preferredId?: string; forceSelfHealDemo?: boolean }>({
    name: 'widget.create',
    source: 'builtin',
    risk: 'mutate',
    description: '通过运行时自省 -> 内存 esbuild JIT 编译 -> 1500ms 试挂载 -> 最多 3 轮自愈创建并挂载新桌面挂件',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: '挂件功能与视觉描述' },
        preferredId: { type: 'string', description: '可选的首选插件 ID' },
        forceSelfHealDemo: { type: 'boolean', description: '是否故意触发一次语法错误以演示自动自愈' },
      },
    },
    timeoutMs: 90000,
    execute: async (input, tctx) =>
      deps.widgetPipeline.generatePlugin(
        {
          prompt: input.prompt,
          preferredId: input.preferredId,
          forceSelfHealDemo: input.forceSelfHealDemo,
        },
        { signal: tctx.signal, onProgress: tctx.emitProgress }
      ),
  })

  add<{ pluginId: string; instruction: string; forceSelfHealDemo?: boolean }>({
    name: 'widget.modify',
    source: 'builtin',
    risk: 'mutate',
    description: '对现有动态挂件执行源码级局部修改（保留 pluginId 与持久化 storage），经试挂载验证后热替换',
    inputSchema: {
      type: 'object',
      required: ['pluginId', 'instruction'],
      properties: {
        pluginId: { type: 'string' },
        instruction: { type: 'string' },
        forceSelfHealDemo: { type: 'boolean' },
      },
    },
    timeoutMs: 90000,
    execute: async (input, tctx) =>
      deps.widgetPipeline.modifyPlugin(
        {
          pluginId: input.pluginId,
          instruction: input.instruction,
          forceSelfHealDemo: input.forceSelfHealDemo,
        },
        { signal: tctx.signal, onProgress: tctx.emitProgress }
      ),
  })

  add<{ pluginId: string; errorMessage: string; errorStack?: string }>({
    name: 'widget.repair',
    source: 'builtin',
    risk: 'mutate',
    description: '根据运行时报错或熔断原因自动修复挂件源码并热重载',
    inputSchema: {
      type: 'object',
      required: ['pluginId', 'errorMessage'],
      properties: {
        pluginId: { type: 'string' },
        errorMessage: { type: 'string' },
        errorStack: { type: 'string' },
      },
    },
    timeoutMs: 90000,
    execute: async (input, tctx) =>
      deps.widgetPipeline.repairPlugin(
        {
          pluginId: input.pluginId,
          errorMessage: input.errorMessage,
          errorStack: input.errorStack,
        },
        { signal: tctx.signal, onProgress: tctx.emitProgress }
      ),
  })

  add<{ pluginId: string }>({
    name: 'widget.remove',
    source: 'builtin',
    risk: 'mutate',
    description: '停用并从运行态移除挂件（不永久删除磁盘源码，可重新启用）',
    inputSchema: {
      type: 'object',
      required: ['pluginId'],
      properties: { pluginId: { type: 'string' } },
    },
    execute: async (input) => deps.widgetPipeline.removeWidget(input.pluginId),
  })

  add<{ text: string; tags?: string[] }>({
    name: 'memory.remember',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '将用户偏好或常用信息写入透明长期记忆（userdata/agent/memory.json）',
    inputSchema: {
      type: 'object',
      required: ['text'],
      properties: {
        text: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: async (input, tctx) =>
      deps.sessionStore.remember(input.text, input.tags ?? [], tctx.sessionId),
  })

  add<{ id: string }>({
    name: 'memory.forget',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '按 ID 删除一条长期记忆条目',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
    },
    execute: async (input) => ({
      ok: await deps.sessionStore.forget(input.id),
      id: input.id,
    }),
  })

  // ---- 危险工具（始终要求显式人工审批） ----

  add<{ hwnd: string }>({
    name: 'os.close_window',
    source: 'builtin',
    risk: 'dangerous',
    description: '发送 WM_CLOSE 关闭指定的外部应用窗口（可能导致未保存工作丢失）',
    inputSchema: {
      type: 'object',
      required: ['hwnd'],
      properties: { hwnd: { type: 'string' } },
    },
    execute: async (input) => ({ ok: requireOsBridge().closeWindow(input.hwnd), hwnd: input.hwnd }),
  })

  add<{ patch: Partial<DeskPatchConfig> }>({
    name: 'config.patch',
    source: 'builtin',
    risk: 'dangerous',
    description: '向 desk.patch.yml 写入增量系统配置补丁（影响窗口接管、多屏、插件启停或 Agent 策略）',
    inputSchema: {
      type: 'object',
      required: ['patch'],
      properties: { patch: { type: 'object' } },
    },
    execute: async (input) => {
      const next = await ctx.configPatch.applyPatch((cur) => ({
        ...cur,
        ...input.patch,
      }))
      return { ok: true, patch: next }
    },
  })

  add<{ mode: TaskbarMode }>({
    name: 'os.set_taskbar_mode',
    source: 'builtin',
    risk: 'dangerous',
    description: '切换 Windows 系统底栏接管模式（immersive / autohide / native）',
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: { mode: { type: 'string', enum: ['immersive', 'autohide', 'native'] } },
    },
    execute: async (input) => ctx.gateway.invokeLocal('os.setTaskbarMode', [input.mode]),
  })

  add<{ pluginId: string }>({
    name: 'plugin.destroy',
    source: 'builtin',
    risk: 'dangerous',
    description: '永久卸载并删除指定动态插件文件与数据（不可逆）',
    inputSchema: {
      type: 'object',
      required: ['pluginId'],
      properties: { pluginId: { type: 'string' } },
    },
    execute: async (input) => {
      await ctx.sandboxHost.destroyPlugin(input.pluginId)
      return { ok: true, pluginId: input.pluginId }
    },
  })

  registerBuiltinWorkspaceTools(registry)
}

/**
 * 将插件声明的 `manifest.agentTools` 以 `plugin.<pluginId>.<toolName>` 形式同步到
 * `AgentToolRegistry`，并自动移除已禁用/已销毁/已损坏的插件工具。
 */
export function syncPluginAgentTools(ctx: Context, registry: AgentToolRegistry): void {
  registry.unregisterByPrefix('plugin.', 'plugin')
  for (const plugin of ctx.sandboxHost.listPlugins()) {
    if (!plugin.enabled || plugin.status === 'circuit-broken' || plugin.status === 'error') {
      continue
    }
    const decls = plugin.manifest.agentTools ?? []
    for (const decl of decls) {
      const fullName = `plugin.${plugin.manifest.id}.${decl.name}`
      registry.register({
        name: fullName,
        source: 'plugin',
        pluginId: plugin.manifest.id,
        description: decl.description,
        inputSchema: decl.inputSchema ?? { type: 'object', properties: {} },
        risk: decl.risk ?? 'mutate',
        visibility: decl.visibility ?? 'all',
        timeoutMs: decl.timeoutMs ?? 30000,
        execute: async (input) => {
          const rpcName = `plugin.${plugin.manifest.id}.tool.${decl.name}`
          if (ctx.gateway.listMethods().includes(rpcName)) {
            return ctx.gateway.invokeLocal(rpcName, [input])
          }
          return {
            ok: false,
            error: `插件 ${plugin.manifest.id} 已声明工具 ${decl.name}，但未注册 host RPC 处理器 ${rpcName}`,
          }
        },
      })
    }
  }
}
