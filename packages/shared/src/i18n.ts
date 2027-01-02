export type SupportedLocale = 'zh-CN' | 'en-US'

export type LocaleMode = 'system' | SupportedLocale

export type MessageVars = Record<string, string | number | boolean | null | undefined>

export const SUPPORTED_LOCALES: readonly SupportedLocale[] = ['zh-CN', 'en-US']

export const DEFAULT_LOCALE_MODE: LocaleMode = 'system'

export const LOCALE_DISPLAY_NAMES: Record<SupportedLocale, string> = {
  'zh-CN': '简体中文',
  'en-US': 'English',
}

export function normalizeLocaleMode(raw?: unknown): LocaleMode {
  if (typeof raw !== 'string') return DEFAULT_LOCALE_MODE
  const clean = raw.trim().toLowerCase().replace(/_/g, '-')
  if (!clean || clean === 'system' || clean === 'auto') return 'system'
  if (clean === 'zh' || clean.startsWith('zh-')) return 'zh-CN'
  if (clean === 'en' || clean.startsWith('en-')) return 'en-US'
  return DEFAULT_LOCALE_MODE
}

export function resolveSystemLocale(rawSystemLocale?: string | null): SupportedLocale {
  if (!rawSystemLocale || typeof rawSystemLocale !== 'string') return 'zh-CN'
  const clean = rawSystemLocale.trim().toLowerCase().replace(/_/g, '-')
  if (!clean) return 'zh-CN'
  if (clean === 'zh' || clean.startsWith('zh-')) return 'zh-CN'
  return 'en-US'
}

export function resolveEffectiveLocale(
  mode: LocaleMode,
  systemLocale?: string | null
): SupportedLocale {
  if (mode === 'zh-CN' || mode === 'en-US') return mode
  return resolveSystemLocale(systemLocale)
}

export function detectRuntimeSystemLocale(): string {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.trim()) {
      return navigator.language.trim()
    }
  } catch {
    // ignore
  }
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof resolved === 'string' && resolved.trim()) return resolved.trim()
  } catch {
    // ignore
  }
  return 'zh-CN'
}

export function formatMessage(template: string, vars?: MessageVars): string {
  if (!vars) return template
  return template.replace(/\{([a-zA-Z0-9_.-]+)\}/g, (match, key: string) => {
    const val = vars[key]
    if (val === undefined || val === null) return match
    return String(val)
  })
}

export const CORE_MESSAGES = {
  'zh-CN': {
    // common
    'common.confirm': '确认',
    'common.cancel': '取消',
    'common.close': '关闭',
    'common.save': '保存',
    'common.delete': '删除',
    'common.edit': '编辑',
    'common.refresh': '刷新',
    'common.retry': '重试',
    'common.loading': '加载中…',
    'common.enabled': '已启用',
    'common.disabled': '已停用',
    'common.resetDefault': '恢复默认',
    'common.copy': '复制',
    'common.copied': '已复制',
    'common.open': '打开',
    'common.search': '搜索',
    'common.back': '返回',
    'common.minimize': '最小化',

    // appearance
    'appearance.title': '外观',
    'appearance.subtitle': '调整全局主题配色、界面语言与字号，更改将即时应用并同步至所有窗口',
    'appearance.language': '界面语言',
    'appearance.languageSystem': '跟随系统',
    'appearance.languageSystemDesc': '当前检测：{locale}',
    'appearance.languageZhDesc': '使用简体中文界面',
    'appearance.languageEnDesc': 'Use English interface',
    'appearance.themeMode': '主题模式',
    'appearance.themeLight': '浅色',
    'appearance.themeDark': '深色',
    'appearance.themeSystem': '跟随系统',
    'appearance.fontSize': '字号设置',

    // layout modes
    'layout.agentDeck': '智能优先',
    'layout.smartOverlay': '智能叠加',
    'layout.free': '自由窗口',
    'layout.tiling': 'Dwindle 平铺',
    'layout.grid': '网格布局',
    'layout.monocle': '单窗堆叠',

    // taskbar modes
    'taskbar.immersive': '沉浸隐藏底栏',
    'taskbar.autohide': '底栏自动隐藏',
    'taskbar.native': '原生底栏',

    // window titles
    'window.agentSettings': '设置',
    'window.fileExplorer': '文件浏览器',
    'window.recovery': 'superagent 恢复控制台',
    'window.agentHome': '桌面智体',

    // tray
    'tray.tooltip': 'superagent 桌面壳',
    'tray.exitPanic': '显示桌面 (Exit Panic)',
    'tray.showDesktop': '回到智体桌面 (Win+D)',
    'tray.launcher': '呼出启动器搜索 (Alt+Space)',
    'tray.launchpad': '应用面板与窗口 Dock (Win)',
    'tray.agent': '桌面智体 (Alt+A)',
    'tray.chatDrawer': '聊天抽屉 (Win+S / Alt+A)',
    'tray.routerViewer': '路由查看器',
    'tray.explorer': '文件浏览器 (Win+E)',
    'tray.agentSettings': '设置 (外观 / 语言 / 提供商 / 本地智能体)',
    'tray.editLayout': '编辑桌面布局 (Alt+E)',
    'tray.layoutMode': '运行模式',
    'tray.modeAgentDeck': '智能优先模式 (agent-deck)',
    'tray.modeSmartOverlay': '智能叠加模式 (smart-overlay)',
    'tray.modeFree': '自由窗口',
    'tray.modeTiling': 'Dwindle 平铺',
    'tray.modeGrid': '网格布局',
    'tray.modeMonocle': '单窗堆叠',
    'tray.restoreSmartFirst': '恢复智能优先模式',
    'tray.taskbarMode': 'Windows 底栏模式',
    'tray.taskbarImmersive': '沉浸隐藏底栏 (方案2 · 默认)',
    'tray.taskbarAutohide': '底栏自动隐藏 (方案1)',
    'tray.taskbarNative': '恢复原生底栏',
    'tray.switcher': '窗口切换器 (Alt+Tab)',
    'tray.toggleAltTab': '切换 Alt+Tab 接管',
    'tray.toggleWallpaperLayer': '挂载/脱离系统壁纸层',
    'tray.rebootHost': '进程内热重启内核',
    'tray.openRecovery': '打开 Recovery 窗口',
    'tray.quit': '退出 superagent',
  },
  'en-US': {
    // common
    'common.confirm': 'Confirm',
    'common.cancel': 'Cancel',
    'common.close': 'Close',
    'common.save': 'Save',
    'common.delete': 'Delete',
    'common.edit': 'Edit',
    'common.refresh': 'Refresh',
    'common.retry': 'Retry',
    'common.loading': 'Loading…',
    'common.enabled': 'Enabled',
    'common.disabled': 'Disabled',
    'common.resetDefault': 'Reset Default',
    'common.copy': 'Copy',
    'common.copied': 'Copied',
    'common.open': 'Open',
    'common.search': 'Search',
    'common.back': 'Back',
    'common.minimize': 'Minimize',

    // appearance
    'appearance.title': 'Appearance',
    'appearance.subtitle': 'Customize global theme, display language, and font size. Changes apply immediately across all windows.',
    'appearance.language': 'Language',
    'appearance.languageSystem': 'Follow System',
    'appearance.languageSystemDesc': 'Detected: {locale}',
    'appearance.languageZhDesc': '使用简体中文界面',
    'appearance.languageEnDesc': 'Use English interface',
    'appearance.themeMode': 'Theme Mode',
    'appearance.themeLight': 'Light',
    'appearance.themeDark': 'Dark',
    'appearance.themeSystem': 'Follow System',
    'appearance.fontSize': 'Font Size',

    // layout modes
    'layout.agentDeck': 'Smart-First',
    'layout.smartOverlay': 'Smart Overlay',
    'layout.free': 'Free',
    'layout.tiling': 'Dwindle Tiling',
    'layout.grid': 'Grid',
    'layout.monocle': 'Monocle',

    // taskbar modes
    'taskbar.immersive': 'Immersive Hidden',
    'taskbar.autohide': 'Auto-Hide',
    'taskbar.native': 'Native Taskbar',

    // window titles
    'window.agentSettings': 'Settings',
    'window.fileExplorer': 'File Explorer',
    'window.recovery': 'superagent Recovery Console',
    'window.agentHome': 'Desktop Agent',

    // tray
    'tray.tooltip': 'superagent Desktop Shell',
    'tray.exitPanic': 'Show Desktop (Exit Panic)',
    'tray.showDesktop': 'Show Agent Desktop (Win+D)',
    'tray.launcher': 'Spotlight Search (Alt+Space)',
    'tray.launchpad': 'App Launchpad & Dock (Win)',
    'tray.agent': 'Desktop Agent (Alt+A)',
    'tray.chatDrawer': 'Chat Drawer (Win+S / Alt+A)',
    'tray.routerViewer': 'Router Viewer',
    'tray.explorer': 'File Explorer (Win+E)',
    'tray.agentSettings': 'Settings (Appearance / Language / Providers / Local Agents)',
    'tray.editLayout': 'Edit Desktop Layout (Alt+E)',
    'tray.layoutMode': 'Run Mode',
    'tray.modeAgentDeck': 'Smart-First Mode (agent-deck)',
    'tray.modeSmartOverlay': 'Smart Overlay Mode (smart-overlay)',
    'tray.modeFree': 'Free Windows',
    'tray.modeTiling': 'Dwindle Tiling',
    'tray.modeGrid': 'Grid Layout',
    'tray.modeMonocle': 'Monocle Stack',
    'tray.restoreSmartFirst': 'Restore Smart-First Mode',
    'tray.taskbarMode': 'Windows Taskbar Mode',
    'tray.taskbarImmersive': 'Immersive Hidden (Default)',
    'tray.taskbarAutohide': 'Auto-Hide Taskbar',
    'tray.taskbarNative': 'Restore Native Taskbar',
    'tray.switcher': 'Window Switcher (Alt+Tab)',
    'tray.toggleAltTab': 'Toggle Alt+Tab Takeover',
    'tray.toggleWallpaperLayer': 'Attach / Detach Wallpaper Layer',
    'tray.rebootHost': 'Hot-Reboot Kernel',
    'tray.openRecovery': 'Open Recovery Window',
    'tray.quit': 'Quit superagent',
  },
} as const

export type I18nKey = keyof (typeof CORE_MESSAGES)['zh-CN']

const customMessagesByLocale = new Map<string, Record<string, string>>()

export function registerLocaleMessages(locale: string, messages: Record<string, string>): void {
  const key = locale.trim()
  if (!key || !messages || typeof messages !== 'object') return
  const prev = customMessagesByLocale.get(key) ?? {}
  customMessagesByLocale.set(key, { ...prev, ...messages })
}

export interface Translator {
  readonly locale: SupportedLocale
  readonly isZh: boolean
  readonly isEn: boolean
  t(key: I18nKey, vars?: MessageVars): string
  l(zh: string, en: string, vars?: MessageVars): string
  formatTime(ts: number | Date, opts?: Intl.DateTimeFormatOptions): string
  formatDateTime(ts: number | Date, opts?: Intl.DateTimeFormatOptions): string
}

export function createTranslator(locale: SupportedLocale): Translator {
  const isZh = locale === 'zh-CN'
  const dict = CORE_MESSAGES[locale] ?? CORE_MESSAGES['zh-CN']
  const fallback = CORE_MESSAGES['zh-CN']

  return {
    locale,
    isZh,
    isEn: !isZh,
    t(key: I18nKey, vars?: MessageVars): string {
      const custom = customMessagesByLocale.get(locale)?.[key]
      const raw = custom ?? dict[key] ?? fallback[key] ?? key
      return formatMessage(raw, vars)
    },
    l(zh: string, en: string, vars?: MessageVars): string {
      const custom = customMessagesByLocale.get(locale)?.[zh]
      const raw = custom ?? (isZh ? zh : en)
      return formatMessage(raw, vars)
    },
    formatTime(ts: number | Date, opts?: Intl.DateTimeFormatOptions): string {
      const d = ts instanceof Date ? ts : new Date(ts)
      return d.toLocaleTimeString(locale, opts)
    },
    formatDateTime(ts: number | Date, opts?: Intl.DateTimeFormatOptions): string {
      const d = ts instanceof Date ? ts : new Date(ts)
      return d.toLocaleString(locale, opts)
    },
  }
}
