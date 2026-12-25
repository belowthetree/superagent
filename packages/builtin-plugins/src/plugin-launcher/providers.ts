import {
  evaluateSpotlightMath,
  formatDisplayBadge,
  type DisplayMetrics,
  type LayoutMode,
  type OsAppInfo,
  type OsFileInfo,
  type OsWindowInfo,
  type PluginRuntimeState,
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
  const lower = text.toLowerCase()
  if (lower === q) return 0
  if (lower.startsWith(q)) return 1
  if (lower.includes(q)) return 2
  return -1
}

export function matchSpotlightApps(apps: OsAppInfo[], trimmedQuery: string, limit = 8): OsAppInfo[] {
  const q = trimmedQuery.toLowerCase()
  if (!q) return []
  const scored: Array<{ app: OsAppInfo; score: number }> = []
  for (const app of apps) {
    const nameRank = rankSpotlightText(app.name, q)
    const pathRank = app.path.toLowerCase().includes(q) ? 3 : -1
    const score = nameRank >= 0 ? nameRank : pathRank
    if (score >= 0) scored.push({ app, score })
  }
  scored.sort((a, b) => a.score - b.score || a.app.name.length - b.app.name.length)
  return scored.slice(0, limit).map((s) => s.app)
}

export function createCalculatorProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.calculator',
    order: 10,
    search(ctx) {
      const math = evaluateSpotlightMath(ctx.trimmedQuery)
      if (!math) return []
      return [
        {
          id: 'calc:result',
          category: '计算',
          title: `= ${math.result}`,
          subtitle: `${math.expression} · 按 Enter 复制结果`,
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

export function createAppsProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.apps',
    order: 20,
    search(ctx) {
      return ctx.matchedApps.map((app) => ({
        id: app.id,
        category: app.category === 'system' ? '系统' : '应用',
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

export function createWindowsProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.windows',
    order: 30,
    search(ctx) {
      const q = ctx.lowerQuery
      const matchedWins: Array<{ win: OsWindowInfo; score: number }> = []
      for (const w of ctx.windows) {
        const titleRank = rankSpotlightText(w.title, q)
        const procRank = w.processName ? rankSpotlightText(w.processName, q) : -1
        const score = titleRank >= 0 ? titleRank : procRank >= 0 ? procRank + 1 : -1
        if (score >= 0) matchedWins.push({ win: w, score })
      }
      matchedWins.sort((a, b) => a.score - b.score)
      return matchedWins.slice(0, 6).map(({ win: w }) => {
        const displayBadge = formatDisplayBadge(w.displayId, ctx.displays ?? [])
        const badge = [displayBadge, w.isMinimized ? '已最小化' : undefined]
          .filter(Boolean)
          .join(' · ')
        return {
          id: `win:${w.hwnd}`,
          category: '窗口',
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

export function createFilesProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.files',
    order: 40,
    search(ctx) {
      return ctx.fileResults.slice(0, 8).map((f) => ({
        id: `file:${f.path}`,
        category: f.isDir ? '文件夹' : '文件',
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

export function createDirectUrlProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.direct-url',
    order: 50,
    search(ctx) {
      const directUrl = resolveDirectUrl(ctx.trimmedQuery)
      if (!directUrl || !ctx.actions.onOpenExternal) return []
      return [
        {
          id: `url:${directUrl}`,
          category: '网页',
          title: `打开网址 ${directUrl}`,
          subtitle: '在默认浏览器中打开',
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

export function createCommandsProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.commands',
    order: 60,
    search(ctx) {
      const { actions, lowerQuery: q, plugins, layoutMode, taskbarStatus } = ctx
      const commands: SpotlightItem[] = [
        {
          id: 'cmd:edit-mode',
          category: '指令',
          title: '切换自由编辑态 (Alt + E)',
          subtitle: '拖拽缩放挂件、调整 Schema 参数与主题 Token',
          iconKind: 'edit',
          run: () => {
            actions.onToggleEditMode()
            actions.onClose()
          },
        },
        {
          id: 'cmd:agent',
          category: '指令',
          title: '打开统一桌面智体 (Alt + A)',
          subtitle: '自然语言操控桌面、调用工具、生成或魔改挂件',
          iconKind: 'sparkles',
          run: () => actions.onOpenAgent(),
        },
        ...(layoutMode === 'agent-deck' && actions.onToggleExplorer
          ? [
              {
                id: 'cmd:file-explorer',
                category: '指令',
                title: '打开 / 关闭文件浏览器 (Win + E)',
                subtitle: '独立浅暖羊皮纸文件牌堆：磁盘树 + 三栏级联预览',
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
          category: '指令',
          title: '查看沙箱进程健康监控',
          subtitle: `当前已注册 ${plugins.length} 个插件`,
          iconKind: 'health',
          run: () => actions.onOpenHealth(),
        },
        ...(layoutMode !== 'tiling'
          ? [
              {
                id: 'cmd:window-switcher',
                category: '指令',
                title: '打开窗口切换器 (Alt + Tab)',
                subtitle: '浏览并切换当前打开的所有应用窗口',
                iconKind: 'layers' as const,
                run: () => actions.onOpenSwitcher(),
              },
            ]
          : []),
        {
          id: 'cmd:toggle-alt-tab',
          category: '指令',
          title: '开启 / 关闭 Alt + Tab 接管',
          subtitle: '切换使用 superagent 窗口切换器或 Windows 原生切换',
          iconKind: 'shield',
          run: () => {
            actions.onToggleAltTabHook()
            actions.onClose()
          },
        },
        ...(actions.onSetTilingMode
          ? [
              {
                id: 'cmd:wm-dwindle',
                category: '指令',
                title: '切换为 Hyprland Dwindle 平铺模式',
                subtitle: 'Win+方向键 / Alt+HJKL 切焦点 · Ctrl+Win+方向键 / Alt+Shift+HJKL 挪动 · Win+N 最小化/还原 · Win+M 浮窗最大化 · Alt+R 翻转分割 · Alt+± 调比例',
                iconKind: 'layers' as const,
                iconAccent: true,
                run: () => {
                  actions.onSetTilingMode?.()
                  actions.onClose()
                },
              },
            ]
          : []),
        ...(actions.onToggleSplit
          ? [
              {
                id: 'cmd:wm-toggle-split',
                category: '指令',
                title: '翻转当前平铺分割方向 (Alt + R)',
                subtitle: '在水平左右切分与垂直上下切分间切换',
                iconKind: 'layers' as const,
                run: () => {
                  actions.onToggleSplit?.()
                  actions.onClose()
                },
              },
            ]
          : []),
        ...(actions.onToggleActiveFloating
          ? [
              {
                id: 'cmd:wm-toggle-floating',
                category: '指令',
                title: '切换当前窗口浮动 / 平铺 (Alt + Shift + F)',
                subtitle: '将当前聚焦窗口移出或重新纳入 Dwindle 平铺树',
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
                category: '指令',
                title: '回到智体桌面 / 还原窗口 (Win + D)',
                subtitle: '最小化外部窗口回到智体桌面，再次触发按原样还原',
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
          category: '指令',
          title: '挂载 / 脱离系统壁纸层 (WorkerW)',
          subtitle: '在独立桌面窗与壁纸层常驻模式间切换',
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
                category: '指令',
                title: '切换底栏模式：沉浸隐藏 (方案2) / 自动隐藏 (方案1)',
                subtitle: `当前状态：${taskbarStatus?.message ?? (taskbarStatus?.mode === 'autohide' ? '自动隐藏' : taskbarStatus?.mode === 'native' ? '原生底栏' : '沉浸隐藏')}`,
                iconKind: 'taskbar-hide' as const,
                run: () => {
                  actions.onSetTaskbarMode?.(taskbarStatus?.mode === 'immersive' ? 'autohide' : 'immersive')
                  actions.onClose()
                },
              },
              {
                id: 'cmd:taskbar-native',
                category: '指令',
                title: '恢复 Windows 原生底栏',
                subtitle: '立即显示系统底栏并还原初始自动隐藏与工作区设置',
                iconKind: 'taskbar-show' as const,
                run: () => {
                  actions.onSetTaskbarMode?.('native')
                  actions.onClose()
                },
              },
            ]
          : []),
      ]

      return commands.filter(
        (c) => c.title.toLowerCase().includes(q) || c.subtitle.toLowerCase().includes(q)
      )
    },
  }
}

export function createWebSearchProvider(): SpotlightSearchProvider {
  return {
    id: 'builtin.web-search',
    order: 100,
    search(ctx) {
      if (!ctx.actions.onOpenExternal) return []
      const searchUrl = `https://www.bing.com/search?q=${encodeURIComponent(ctx.trimmedQuery)}`
      return [
        {
          id: 'web:search',
          category: '网页搜索',
          title: `在浏览器中搜索「${ctx.trimmedQuery}」`,
          subtitle: '使用默认浏览器打开搜索结果',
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

export function createDefaultSpotlightProviders(): SpotlightSearchProvider[] {
  return [
    createCalculatorProvider(),
    createAppsProvider(),
    createWindowsProvider(),
    createFilesProvider(),
    createDirectUrlProvider(),
    createCommandsProvider(),
    createWebSearchProvider(),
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
