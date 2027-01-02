import {
  createTranslator,
  evaluateSpotlightMath,
  formatDisplayBadge,
  fuzzyMatchScore,
  type DisplayMetrics,
  type LayoutMode,
  type OsAppInfo,
  type OsFileInfo,
  type OsWindowInfo,
  type PluginRuntimeState,
  type SupportedLocale,
  type TaskbarMode,
  type TaskbarStatus,
} from '@superagent/shared'

export type SpotlightIconKind =
  | 'calc'
  | 'app'
  | 'window'
  | 'file'
  | 'folder'
  | 'globe'
  | 'edit'
  | 'sparkles'
  | 'health'
  | 'layers'
  | 'shield'
  | 'monitor'
  | 'taskbar-hide'
  | 'taskbar-show'
  | 'network'
  | 'settings'
  | 'palette'
  | 'layout'

export interface SpotlightItem {
  id: string
  category: string
  title: string
  subtitle: string
  badge?: string
  isCalc?: boolean
  iconKind?: SpotlightIconKind
  iconAccent?: boolean
  iconUrl?: string
  run: () => void
}

export interface SpotlightSearchContext {
  query: string
  trimmedQuery: string
  lowerQuery: string
  apps: OsAppInfo[]
  matchedApps: OsAppInfo[]
  resolvedIcons: Record<string, string>
  windows: OsWindowInfo[]
  fileResults: OsFileInfo[]
  plugins: PluginRuntimeState[]
  layoutMode?: LayoutMode
  taskbarStatus?: TaskbarStatus | null
  displays?: DisplayMetrics[]
  actions: {
    onClose: () => void
    onLaunchApp: (target: string) => void
    onFocusWindow: (hwnd: string) => void
    onOpenPath?: (filePath: string) => void
    onOpenExternal?: (url: string) => void
    onCopyText?: (text: string) => void
    onOpenAgent: (initialPrompt?: string, autoSend?: boolean) => void
    onToggleExplorer?: () => void
    onOpenSwitcher: () => void
    onToggleAltTabHook: () => void
    onToggleEditMode: () => void
    onOpenHealth: () => void
    onAttachToggle: () => void
    onShowDesktop?: () => void
    onSetTilingMode?: () => void
    onToggleSplit?: () => void
    onToggleActiveFloating?: () => void
    onSetTaskbarMode?: (mode: TaskbarMode) => void
    onOpenRouterViewer?: () => void
    onOpenSettings?: () => void
    onToggleTheme?: () => void
    onSwitchToAgentDeck?: () => void
  }
}

export interface SpotlightSearchProvider {
  id: string
  order: number
  search(ctx: SpotlightSearchContext): SpotlightItem[]
}

export interface SpotlightChatMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface SpotlightChatProvider {
  id: string
  label?: string
  send(prompt: string, history: SpotlightChatMessage[]): Promise<string>
}

const FILE_EXT_IGNORE_DOMAIN = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'json',
  'yml',
  'yaml',
  'md',
  'txt',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'svg',
  'exe',
  'bat',
  'ps1',
  'py',
  'rs',
  'go',
  'c',
  'cpp',
  'h',
  'css',
  'html',
  'zip',
  '7z',
  'rar',
])

export function resolveDirectUrl(raw: string): string | null {
  const q = raw.trim()
  if (!q || /\s/.test(q)) return null
  if (/^https?:\/\/\S+$/i.test(q)) return q
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(q)) {
    const host = q.split('/')[0]
    const lastSeg = host.split('.').pop()?.toLowerCase() ?? ''
    if (FILE_EXT_IGNORE_DOMAIN.has(lastSeg)) return null
    return `https://${q}`
  }
  return null
}

export function rankSpotlightText(text: string, q: string): number {
  return fuzzyMatchScore(text, q)
}

export function matchSpotlightApps(apps: OsAppInfo[], trimmedQuery: string, limit = 8): OsAppInfo[] {
  const q = trimmedQuery.trim()
  if (!q) return []
  const scored: Array<{ app: OsAppInfo; score: number }> = []
  for (const app of apps) {
    const nameRank = rankSpotlightText(app.name, q)
    let score = nameRank
    if (nameRank < 0 || nameRank > 15) {
      const rawPathRank = fuzzyMatchScore(app.path, q, {
        allowTypo: false,
        strictTightness: true,
      })
      const pathRank = rawPathRank >= 0 ? rawPathRank + 15 : -1
      score =
        nameRank >= 0 && pathRank >= 0
          ? Math.min(nameRank, pathRank)
          : nameRank >= 0
            ? nameRank
            : pathRank
    }
    if (score >= 0) scored.push({ app, score })
  }
  scored.sort((a, b) => a.score - b.score || a.app.name.length - b.app.name.length)
  return scored.slice(0, limit).map((s) => s.app)
}

export function createCalculatorProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.calculator',
    order: 10,
    search(ctx) {
      const math = evaluateSpotlightMath(ctx.trimmedQuery)
      if (!math) return []
      return [
        {
          id: 'calc:result',
          category: l('计算', 'Calculator'),
          title: `= ${math.result}`,
          subtitle: l('{expr} · 按 Enter 复制结果', '{expr} · Press Enter to copy result', {
            expr: math.expression,
          }),
          isCalc: true,
          iconKind: 'calc',
          iconAccent: true,
          run: () => {
            if (ctx.actions.onCopyText) {
              ctx.actions.onCopyText(math.result)
            } else {
              const nav = (
                globalThis as {
                  navigator?: { clipboard?: { writeText?: (text: string) => Promise<void> } }
                }
              ).navigator
              void nav?.clipboard?.writeText?.(math.result).catch(() => undefined)
            }
            ctx.actions.onClose()
          },
        },
      ]
    },
  }
}

export function createAppsProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.apps',
    order: 20,
    search(ctx) {
      return ctx.matchedApps.map((app) => ({
        id: app.id,
        category: app.category === 'system' ? l('系统', 'System') : l('应用', 'App'),
        title: app.name,
        subtitle: app.path,
        iconKind: 'app' as const,
        iconUrl: app.icon || ctx.resolvedIcons[app.path],
        run: () => {
          ctx.actions.onLaunchApp(app.path)
          ctx.actions.onClose()
        },
      }))
    },
  }
}

export function createWindowsProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.windows',
    order: 30,
    search(ctx) {
      const q = ctx.trimmedQuery
      const matchedWins: Array<{ win: OsWindowInfo; score: number }> = []
      for (const w of ctx.windows) {
        const titleRank = rankSpotlightText(w.title, q)
        let score = titleRank
        if (w.processName && (titleRank < 0 || titleRank > 1)) {
          const rawProcRank = rankSpotlightText(w.processName, q)
          const procRank = rawProcRank >= 0 ? rawProcRank + 1 : -1
          score =
            titleRank >= 0 && procRank >= 0
              ? Math.min(titleRank, procRank)
              : titleRank >= 0
                ? titleRank
                : procRank
        }
        if (score >= 0) matchedWins.push({ win: w, score })
      }
      matchedWins.sort((a, b) => a.score - b.score)
      return matchedWins.slice(0, 6).map(({ win: w }) => {
        const displayBadge = formatDisplayBadge(w.displayId, ctx.displays ?? [])
        const badge = [displayBadge, w.isMinimized ? l('已最小化', 'Minimized') : undefined]
          .filter(Boolean)
          .join(' · ')
        return {
          id: `win:${w.hwnd}`,
          category: l('窗口', 'Window'),
          title: w.title,
          subtitle: `${w.processName ? `${w.processName} · ` : ''}${w.bounds.w}×${w.bounds.h}`,
          badge: badge || undefined,
          iconKind: 'window' as const,
          iconUrl: w.iconDataUrl,
          run: () => {
            ctx.actions.onFocusWindow(w.hwnd)
            ctx.actions.onClose()
          },
        }
      })
    },
  }
}

export function createFilesProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.files',
    order: 40,
    search(ctx) {
      return ctx.fileResults.slice(0, 8).map((f) => ({
        id: `file:${f.path}`,
        category: f.isDir ? l('文件夹', 'Folder') : l('文件', 'File'),
        title: f.name,
        subtitle: f.dir,
        iconKind: f.isDir ? ('folder' as const) : ('file' as const),
        run: () => {
          if (ctx.actions.onOpenPath) ctx.actions.onOpenPath(f.path)
          else ctx.actions.onLaunchApp(f.path)
          ctx.actions.onClose()
        },
      }))
    },
  }
}

export function createDirectUrlProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.direct-url',
    order: 50,
    search(ctx) {
      const directUrl = resolveDirectUrl(ctx.trimmedQuery)
      if (!directUrl || !ctx.actions.onOpenExternal) return []
      return [
        {
          id: `url:${directUrl}`,
          category: l('网页', 'URL'),
          title: l('打开网址 {url}', 'Open URL {url}', { url: directUrl }),
          subtitle: l('在默认浏览器中打开', 'Open in default browser'),
          iconKind: 'globe',
          iconAccent: true,
          run: () => {
            ctx.actions.onOpenExternal?.(directUrl)
            ctx.actions.onClose()
          },
        },
      ]
    },
  }
}

export function createCommandsProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.commands',
    order: 60,
    search(ctx) {
      const { actions, trimmedQuery: q, plugins, layoutMode, taskbarStatus } = ctx
      const commandCategory = l('指令', 'Command')
      const isSmartOverlay = layoutMode === 'smart-overlay'
      const commands: SpotlightItem[] = isSmartOverlay
        ? [
            {
              id: 'cmd:agent',
              category: commandCategory,
              title: l('打开统一桌面智体 (Alt + A / Win + S)', 'Open Desktop Agent (Alt + A / Win + S)'),
              subtitle: l(
                '滑出边缘聊天抽屉，调用工具、生成或魔改挂件',
                'Slide out the edge chat drawer to run tools and create or modify widgets'
              ),
              iconKind: 'sparkles',
              iconAccent: true,
              run: () => actions.onOpenAgent(),
            },
            ...(actions.onOpenRouterViewer
              ? [
                  {
                    id: 'cmd:router-viewer',
                    category: commandCategory,
                    title: l('打开路由 Agent 查看器', 'Open Router Agent Viewer'),
                    subtitle: l(
                      '直接滑出查看所有路由节点、进度与子会话',
                      'Slide open the router viewer for nodes, progress, and sub-sessions'
                    ),
                    iconKind: 'network' as const,
                    run: () => actions.onOpenRouterViewer?.(),
                  },
                ]
              : []),
            {
              id: 'cmd:health',
              category: commandCategory,
              title: l('查看沙箱进程健康监控', 'View Sandbox Process Health'),
              subtitle: l('当前已注册 {count} 个插件', '{count} plugins registered', {
                count: plugins.length,
              }),
              iconKind: 'health',
              run: () => actions.onOpenHealth(),
            },
            ...(actions.onToggleExplorer
              ? [
                  {
                    id: 'cmd:file-explorer',
                    category: commandCategory,
                    title: l('打开 / 关闭文件浏览器 (Win + E)', 'Toggle File Explorer (Win + E)'),
                    subtitle: l(
                      '独立文件牌堆：磁盘树 + 三栏级联预览',
                      'Standalone file deck: drive tree + Miller columns preview'
                    ),
                    iconKind: 'folder' as const,
                    iconAccent: true,
                    run: () => {
                      actions.onToggleExplorer?.()
                      actions.onClose()
                    },
                  },
                ]
              : []),
            ...(actions.onSetTaskbarMode
              ? [
                  {
                    id: 'cmd:taskbar-toggle',
                    category: commandCategory,
                    title: l(
                      '切换底栏模式：沉浸隐藏 (方案2) / 自动隐藏 (方案1)',
                      'Toggle Taskbar Mode: Immersive Hidden / Auto-Hide'
                    ),
                    subtitle: l('当前状态：{status}', 'Current status: {status}', {
                      status:
                        taskbarStatus?.message ??
                        (taskbarStatus?.mode === 'autohide'
                          ? l('自动隐藏', 'Auto-Hide')
                          : taskbarStatus?.mode === 'native'
                            ? l('原生底栏', 'Native Taskbar')
                            : l('沉浸隐藏', 'Immersive Hidden')),
                    }),
                    iconKind: 'taskbar-hide' as const,
                    run: () => {
                      actions.onSetTaskbarMode?.(taskbarStatus?.mode === 'immersive' ? 'autohide' : 'immersive')
                      actions.onClose()
                    },
                  },
                  {
                    id: 'cmd:taskbar-native',
                    category: commandCategory,
                    title: l('恢复 Windows 原生底栏', 'Restore Native Windows Taskbar'),
                    subtitle: l(
                      '立即显示系统底栏并还原初始自动隐藏与工作区设置',
                      'Show the system taskbar immediately and restore original settings'
                    ),
                    iconKind: 'taskbar-show' as const,
                    run: () => {
                      actions.onSetTaskbarMode?.('native')
                      actions.onClose()
                    },
                  },
                ]
              : []),
            ...(actions.onOpenSettings
              ? [
                  {
                    id: 'cmd:settings',
                    category: commandCategory,
                    title: l('打开智能叠加 / 智体设置', 'Open Smart Overlay / Agent Settings'),
                    subtitle: l(
                      '配置抽屉方向、悬浮 Dock、挂件小窗与模型提供商',
                      'Configure drawer side, floating dock, widget windows, and providers'
                    ),
                    iconKind: 'settings' as const,
                    run: () => actions.onOpenSettings?.(),
                  },
                ]
              : []),
            ...(actions.onToggleTheme
              ? [
                  {
                    id: 'cmd:toggle-theme',
                    category: commandCategory,
                    title: l('切换外观主题（浅色 / 深色）', 'Toggle Appearance Theme (Light / Dark)'),
                    subtitle: l(
                      '在扁平浅色与扁平深色主题间切换',
                      'Switch between flat light and flat dark themes'
                    ),
                    iconKind: 'palette' as const,
                    run: () => {
                      actions.onToggleTheme?.()
                      actions.onClose()
                    },
                  },
                ]
              : []),
            ...(actions.onSwitchToAgentDeck
              ? [
                  {
                    id: 'cmd:switch-agent-deck',
                    category: commandCategory,
                    title: l('切换回智能优先模式 (agent-deck)', 'Switch to Smart-First Mode (agent-deck)'),
                    subtitle: l(
                      '无损恢复原桌面、顶栏、任务栏与热键配置',
                      'Restore desktop, topbar, taskbar, and hotkey configuration losslessly'
                    ),
                    iconKind: 'layout' as const,
                    run: () => actions.onSwitchToAgentDeck?.(),
                  },
                ]
              : []),
          ]
        : [
            {
              id: 'cmd:edit-mode',
              category: commandCategory,
              title: l('切换自由编辑态 (Alt + E)', 'Toggle Edit Mode (Alt + E)'),
              subtitle: l(
                '拖拽缩放挂件、调整 Schema 参数与主题 Token',
                'Drag/resize widgets, tune schema params and theme tokens'
              ),
              iconKind: 'edit',
              run: () => {
                actions.onToggleEditMode()
                actions.onClose()
              },
            },
            {
              id: 'cmd:agent',
              category: commandCategory,
              title: l('打开统一桌面智体 (Alt + A)', 'Open Desktop Agent (Alt + A)'),
              subtitle: l(
                '自然语言操控桌面、调用工具、生成或魔改挂件',
                'Control desktop with natural language, run tools, and create or edit widgets'
              ),
              iconKind: 'sparkles',
              run: () => actions.onOpenAgent(),
            },
            ...(layoutMode === 'agent-deck' && actions.onToggleExplorer
              ? [
                  {
                    id: 'cmd:file-explorer',
                    category: commandCategory,
                    title: l('打开 / 关闭文件浏览器 (Win + E)', 'Toggle File Explorer (Win + E)'),
                    subtitle: l(
                      '独立文件牌堆：磁盘树 + 三栏级联预览',
                      'Standalone file deck: drive tree + Miller columns preview'
                    ),
                    iconKind: 'folder' as const,
                    iconAccent: true,
                    run: () => {
                      actions.onToggleExplorer?.()
                      actions.onClose()
                    },
                  },
                ]
              : []),
            {
              id: 'cmd:health',
              category: commandCategory,
              title: l('查看沙箱进程健康监控', 'View Sandbox Process Health'),
              subtitle: l('当前已注册 {count} 个插件', '{count} plugins registered', {
                count: plugins.length,
              }),
              iconKind: 'health',
              run: () => actions.onOpenHealth(),
            },
            ...(layoutMode !== 'tiling'
              ? [
                  {
                    id: 'cmd:window-switcher',
                    category: commandCategory,
                    title: l('打开窗口切换器 (Alt + Tab)', 'Open Window Switcher (Alt + Tab)'),
                    subtitle: l(
                      '浏览并切换当前打开的所有应用窗口',
                      'Browse and switch between all open windows'
                    ),
                    iconKind: 'layers' as const,
                    run: () => actions.onOpenSwitcher(),
                  },
                ]
              : []),
            {
              id: 'cmd:toggle-alt-tab',
              category: commandCategory,
              title: l('开启 / 关闭 Alt + Tab 接管', 'Toggle Alt + Tab Takeover'),
              subtitle: l(
                '切换使用 superagent 窗口切换器或 Windows 原生切换',
                'Switch between superagent switcher and native Windows switching'
              ),
              iconKind: 'shield',
              run: () => {
                actions.onToggleAltTabHook()
                actions.onClose()
              },
            },
            ...(layoutMode === 'tiling' && actions.onToggleSplit
              ? [
                  {
                    id: 'cmd:wm-toggle-split',
                    category: commandCategory,
                    title: l('翻转当前平铺分割方向 (Alt + R)', 'Flip Tiling Split Direction (Alt + R)'),
                    subtitle: l(
                      '在水平左右切分与垂直上下切分间切换',
                      'Toggle between horizontal and vertical split'
                    ),
                    iconKind: 'layers' as const,
                    run: () => {
                      actions.onToggleSplit?.()
                      actions.onClose()
                    },
                  },
                ]
              : []),
            ...(layoutMode === 'tiling' && actions.onToggleActiveFloating
              ? [
                  {
                    id: 'cmd:wm-toggle-floating',
                    category: commandCategory,
                    title: l(
                      '切换当前窗口浮动 / 平铺 (Alt + Shift + F)',
                      'Toggle Window Floating / Tiled (Alt + Shift + F)'
                    ),
                    subtitle: l(
                      '将当前聚焦窗口移出或重新纳入 Dwindle 平铺树',
                      'Pop focused window out of or back into the Dwindle tiling tree'
                    ),
                    iconKind: 'window' as const,
                    run: () => {
                      actions.onToggleActiveFloating?.()
                      actions.onClose()
                    },
                  },
                ]
              : []),
            ...(actions.onShowDesktop
              ? [
                  {
                    id: 'cmd:show-desktop',
                    category: commandCategory,
                    title: l(
                      '回到智体桌面 / 还原窗口 (Win + D)',
                      'Show Agent Desktop / Restore Windows (Win + D)'
                    ),
                    subtitle: l(
                      '最小化外部窗口回到智体桌面，再次触发按原样还原',
                      'Minimize external windows to show desktop; press again to restore'
                    ),
                    iconKind: 'monitor' as const,
                    iconAccent: true,
                    run: () => {
                      actions.onShowDesktop?.()
                      actions.onClose()
                    },
                  },
                ]
              : []),
            {
              id: 'cmd:attach',
              category: commandCategory,
              title: l(
                '挂载 / 脱离系统壁纸层 (WorkerW)',
                'Attach / Detach Wallpaper Layer (WorkerW)'
              ),
              subtitle: l(
                '在独立桌面窗与壁纸层常驻模式间切换',
                'Switch between standalone window and pinned wallpaper layer'
              ),
              iconKind: 'monitor',
              run: () => {
                actions.onAttachToggle()
                actions.onClose()
              },
            },
            ...(actions.onSetTaskbarMode
              ? [
                  {
                    id: 'cmd:taskbar-toggle',
                    category: commandCategory,
                    title: l(
                      '切换底栏模式：沉浸隐藏 (方案2) / 自动隐藏 (方案1)',
                      'Toggle Taskbar Mode: Immersive Hidden / Auto-Hide'
                    ),
                    subtitle: l('当前状态：{status}', 'Current status: {status}', {
                      status:
                        taskbarStatus?.message ??
                        (taskbarStatus?.mode === 'autohide'
                          ? l('自动隐藏', 'Auto-Hide')
                          : taskbarStatus?.mode === 'native'
                            ? l('原生底栏', 'Native Taskbar')
                            : l('沉浸隐藏', 'Immersive Hidden')),
                    }),
                    iconKind: 'taskbar-hide' as const,
                    run: () => {
                      actions.onSetTaskbarMode?.(taskbarStatus?.mode === 'immersive' ? 'autohide' : 'immersive')
                      actions.onClose()
                    },
                  },
                  {
                    id: 'cmd:taskbar-native',
                    category: commandCategory,
                    title: l('恢复 Windows 原生底栏', 'Restore Native Windows Taskbar'),
                    subtitle: l(
                      '立即显示系统底栏并还原初始自动隐藏与工作区设置',
                      'Show the system taskbar immediately and restore original settings'
                    ),
                    iconKind: 'taskbar-show' as const,
                    run: () => {
                      actions.onSetTaskbarMode?.('native')
                      actions.onClose()
                    },
                  },
                ]
              : []),
          ]

      const scored: Array<{ cmd: SpotlightItem; score: number; idx: number }> = []
      for (let i = 0; i < commands.length; i++) {
        const c = commands[i]
        const titleScore = fuzzyMatchScore(c.title, q)
        let score = titleScore
        if (titleScore < 0 || titleScore > 15) {
          const rawSubScore = fuzzyMatchScore(c.subtitle, q, {
            allowTypo: false,
            strictTightness: true,
          })
          const subScore = rawSubScore >= 0 ? rawSubScore + 15 : -1
          score =
            titleScore >= 0 && subScore >= 0
              ? Math.min(titleScore, subScore)
              : titleScore >= 0
                ? titleScore
                : subScore
        }
        if (score >= 0) scored.push({ cmd: c, score, idx: i })
      }
      scored.sort((a, b) => a.score - b.score || a.idx - b.idx)
      return scored.map((item) => item.cmd)
    },
  }
}

export function createWebSearchProvider(locale: SupportedLocale = 'zh-CN'): SpotlightSearchProvider {
  const { l } = createTranslator(locale)
  return {
    id: 'builtin.web-search',
    order: 100,
    search(ctx) {
      if (!ctx.actions.onOpenExternal) return []
      const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(ctx.trimmedQuery)}`
      return [
        {
          id: 'web:search',
          category: l('网页搜索', 'Web Search'),
          title: l('在浏览器中搜索「{query}」', 'Search "{query}" in browser', {
            query: ctx.trimmedQuery,
          }),
          subtitle: l('使用默认浏览器打开搜索结果', 'Open search results in default browser'),
          iconKind: 'globe',
          run: () => {
            ctx.actions.onOpenExternal?.(searchUrl)
            ctx.actions.onClose()
          },
        },
      ]
    },
  }
}

export function createDefaultSpotlightProviders(
  locale: SupportedLocale = 'zh-CN'
): SpotlightSearchProvider[] {
  return [
    createCalculatorProvider(locale),
    createAppsProvider(locale),
    createWindowsProvider(locale),
    createFilesProvider(locale),
    createDirectUrlProvider(locale),
    createCommandsProvider(locale),
    createWebSearchProvider(locale),
  ]
}

export function collectSpotlightItems(
  providers: SpotlightSearchProvider[],
  ctx: SpotlightSearchContext,
  limit = 28
): SpotlightItem[] {
  if (!ctx.trimmedQuery) return []
  const ordered = [...providers].sort((a, b) => a.order - b.order)
  const items: SpotlightItem[] = []
  for (const provider of ordered) {
    const res = provider.search(ctx)
    if (Array.isArray(res) && res.length > 0) {
      items.push(...res)
    }
    if (items.length >= limit) break
  }
  return items.slice(0, limit)
}
