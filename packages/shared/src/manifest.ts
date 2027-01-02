import type { z } from 'zod'
import type { SupportedLocale } from './i18n'
import type { ToolRiskLevel } from './agent'
import type { EdgeDockConfig } from './edge-dock'
import type {
  NativeAddonDeclarationSchema,
  PluginEnginesSchema,
  PluginRectSchema,
  PropSchemaFieldSchema,
  PropsSchema,
} from './schemas'

export type PluginTier = 0 | 1 | 2

export type PluginBuildMode = 'source-jit' | 'prebuilt-bundle'

export type MountMode = 'canvas-widget' | 'edge-dock' | 'floating-window' | 'overlay' | 'headless'

export const HOST_SDK_PROTOCOL_VERSION = 1
export const DEFAULT_HOST_VERSION = '0.10.0'

export const SHARED_RUNTIME_EXTERNALS: Record<string, string> = {
  react: 'plugin://shared-runtime/react.js',
  'react/jsx-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react/jsx-dev-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react-dom/client': 'plugin://shared-runtime/react-dom-client.js',
  'lucide-react': 'plugin://shared-runtime/lucide-react.js',
}

export type PluginEngines = z.infer<typeof PluginEnginesSchema>

export type NativeAddonDeclaration = z.infer<typeof NativeAddonDeclarationSchema>

export const PLUGIN_PERMISSIONS = [
  'fs.scoped',
  'clipboard.read',
  'clipboard.write',
  'clipboard.history',
  'shell.open',
  'os.window',
  'sys.notify',
  'sys.media',
  'sys.audio',
  'sys.quickSettings',
  'llm.chat',
  'bus.pub',
  'bus.sub',
  'router.trigger.emit',
  'router.read',
  'router.manage',
] as const

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number]

export const SENSITIVE_PERMISSIONS: ReadonlySet<PluginPermission> = new Set<PluginPermission>([
  'fs.scoped',
  'clipboard.read',
  'clipboard.write',
  'clipboard.history',
  'shell.open',
  'os.window',
  'sys.notify',
  'sys.media',
  'sys.audio',
  'sys.quickSettings',
  'llm.chat',
  'router.trigger.emit',
  'router.read',
  'router.manage',
])

export const PERMISSION_LABELS: Record<PluginPermission, string> = {
  'fs.scoped': '沙箱文件读写（隔离目录）',
  'clipboard.read': '读取系统剪贴板',
  'clipboard.write': '写入系统剪贴板',
  'clipboard.history': '访问加密剪贴板历史与 OCR',
  'shell.open': '启动外部应用或链接',
  'os.window': '查询或控制外部窗口',
  'sys.notify': '读取与激活 Windows 系统通知',
  'sys.media': '读取与控制全局媒体播放 (SMTC)',
  'sys.audio': '读取与调节系统音频混音',
  'sys.quickSettings': '访问与调节系统快速设置',
  'llm.chat': '调用大模型路由',
  'bus.pub': '发布跨插件事件',
  'bus.sub': '订阅跨插件事件',
  'router.trigger.emit': '向路由 Agent 发送触发事件',
  'router.read': '读取路由 Agent 与触发器状态',
  'router.manage': '管理路由 Agent 与触发器配置',
}

export const PERMISSION_LABELS_EN: Record<PluginPermission, string> = {
  'fs.scoped': 'Scoped sandbox file access',
  'clipboard.read': 'Read system clipboard',
  'clipboard.write': 'Write system clipboard',
  'clipboard.history': 'Access encrypted clipboard history & OCR',
  'shell.open': 'Open external apps or URLs',
  'os.window': 'Inspect or control external windows',
  'sys.notify': 'Read & activate Windows system notifications',
  'sys.media': 'Read & control global media playback (SMTC)',
  'sys.audio': 'Read & adjust system audio mixer',
  'sys.quickSettings': 'Access & adjust system quick settings',
  'llm.chat': 'Call LLM router',
  'bus.pub': 'Publish cross-plugin events',
  'bus.sub': 'Subscribe to cross-plugin events',
  'router.trigger.emit': 'Emit trigger events to Router Agent',
  'router.read': 'Read Router Agent & trigger status',
  'router.manage': 'Manage Router Agent & trigger config',
}

export function getPermissionLabel(perm: PluginPermission, locale: SupportedLocale = 'zh-CN'): string {
  return locale === 'en-US' ? PERMISSION_LABELS_EN[perm] ?? perm : PERMISSION_LABELS[perm] ?? perm
}

export type PropSchemaField = z.infer<typeof PropSchemaFieldSchema>
export type PropsSchemaType = z.infer<typeof PropsSchema>
export type PluginRect = z.infer<typeof PluginRectSchema>

export const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9._-]{1,63}$/

export interface PluginAgentToolDeclaration {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  risk: ToolRiskLevel
  visibility?: 'all' | 'worker' | 'router'
  timeoutMs?: number
}

export interface PluginRouterTriggerDeclaration {
  name: string
  label: string
  description: string
  events: Array<{ name: string; label: string; description?: string }>
  configSchema: Record<string, unknown>
  payloadSchema?: Record<string, unknown>
}

export interface PluginRouterDetailViewDeclaration {
  id: string
  target: 'trigger' | 'hook' | 'workspace' | 'router'
  providerTypes?: string[]
  title: string
  defaultHeightDip?: number
}

export interface DeskPluginManifest {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  tier: PluginTier
  mountMode: MountMode
  edgeDock?: EdgeDockConfig
  defaultRect: {
    x: number
    y: number
    w: number
    h: number
    minW?: number
    minH?: number
    frameless?: boolean
  }
  permissions: PluginPermission[]
  propsSchema?: Record<string, PropSchemaField>
  hasHostScript?: boolean
  builtin?: boolean
  buildMode?: PluginBuildMode
  engines?: PluginEngines
  externals?: string[]
  bundledDependencies?: Record<string, string>
  requires?: Record<string, string>
  nativeAddons?: NativeAddonDeclaration[]
  agentTools?: PluginAgentToolDeclaration[]
  routerTriggers?: PluginRouterTriggerDeclaration[]
  routerDetailViews?: PluginRouterDetailViewDeclaration[]
}

export function extractDefaultProps(schema?: Record<string, PropSchemaField>): Record<string, unknown> {
  if (!schema) return {}
  const result: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(schema)) {
    result[key] = field.default
  }
  return result
}

export function isValidPluginId(id: string): boolean {
  return PLUGIN_ID_REGEX.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\')
}
