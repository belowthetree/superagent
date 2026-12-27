import { z } from 'zod'
import type { SupportedLocale } from './i18n'
import type { ToolRiskLevel } from './agent'
import { EdgeDockConfigSchema, type EdgeDockConfig } from './edge-dock'

export type PluginTier = 0 | 1 | 2

export type PluginBuildMode = 'source-jit' | 'prebuilt-bundle'

export type MountMode = 'canvas-widget' | 'edge-dock' | 'floating-window' | 'overlay' | 'headless'

export const HOST_SDK_PROTOCOL_VERSION = 1
export const DEFAULT_HOST_VERSION = '0.7.0'

export const SHARED_RUNTIME_EXTERNALS: Record<string, string> = {
  react: 'plugin://shared-runtime/react.js',
  'react/jsx-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react/jsx-dev-runtime': 'plugin://shared-runtime/react-jsx-runtime.js',
  'react-dom/client': 'plugin://shared-runtime/react-dom-client.js',
  'lucide-react': 'plugin://shared-runtime/lucide-react.js',
}

export const PluginEnginesSchema = z.object({
  superagent: z.string().min(1).max(64),
  sdkProtocol: z.number().int().positive(),
})

export type PluginEngines = z.infer<typeof PluginEnginesSchema>

export const NativeAddonDeclarationSchema = z.object({
  kind: z.enum(['sidecar', 'node-addon']),
  name: z.string().min(1).max(120),
  platform: z.array(z.enum(['win32', 'darwin', 'linux'])).min(1),
  arch: z.array(z.enum(['x64', 'arm64'])).min(1),
  sha256: z.string().regex(/^[a-fA-F0-9]{64}$/, 'nativeAddon sha256 must be 64 hex chars'),
})

export type NativeAddonDeclaration = z.infer<typeof NativeAddonDeclarationSchema>

export const PLUGIN_PERMISSIONS = [
  'fs.scoped',
  'clipboard.read',
  'clipboard.write',
  'shell.open',
  'os.window',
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
  'shell.open',
  'os.window',
  'llm.chat',
  'router.trigger.emit',
  'router.read',
  'router.manage',
])

export const PERMISSION_LABELS: Record<PluginPermission, string> = {
  'fs.scoped': '沙箱文件读写（隔离目录）',
  'clipboard.read': '读取系统剪贴板',
  'clipboard.write': '写入系统剪贴板',
  'shell.open': '启动外部应用或链接',
  'os.window': '查询或控制外部窗口',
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
  'shell.open': 'Open external apps or URLs',
  'os.window': 'Inspect or control external windows',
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

export const PropSchemaFieldSchema = z.object({
  type: z.enum(['string', 'number', 'boolean', 'color', 'select']),
  default: z.unknown(),
  label: z.string().min(1),
  options: z.array(z.string()).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  description: z.string().optional(),
})

export type PropSchemaField = z.infer<typeof PropSchemaFieldSchema>

export const PropsSchema = z.record(z.string(), PropSchemaFieldSchema)
export type PropsSchemaType = z.infer<typeof PropsSchema>

export const PluginRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().positive(),
  h: z.number().positive(),
  minW: z.number().positive().optional(),
  minH: z.number().positive().optional(),
  frameless: z.boolean().optional(),
})

export type PluginRect = z.infer<typeof PluginRectSchema>

export const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9._-]{1,63}$/

export const PluginAgentToolDeclarationSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Tool name must be alphanumeric with ._-'),
  description: z.string().min(1).max(400),
  inputSchema: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }),
  risk: z.enum(['read', 'mutate', 'dangerous']).default('mutate'),
  visibility: z.enum(['all', 'worker', 'router']).optional(),
  timeoutMs: z.number().int().positive().max(300000).optional(),
})

export interface PluginAgentToolDeclaration {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  risk: ToolRiskLevel
  visibility?: 'all' | 'worker' | 'router'
  timeoutMs?: number
}

export const PluginRouterTriggerEventSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Trigger event name must be alphanumeric with ._-'),
  label: z.string().min(1).max(80),
  description: z.string().max(300).optional(),
})

export const PluginRouterTriggerDeclarationSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Trigger name must be alphanumeric with ._-'),
  label: z.string().min(1).max(80),
  description: z.string().min(1).max(400),
  events: z.array(PluginRouterTriggerEventSchema).min(1),
  configSchema: z.record(z.string(), z.unknown()).default({ type: 'object', properties: {} }),
  payloadSchema: z.record(z.string(), z.unknown()).optional(),
})

export interface PluginRouterTriggerDeclaration {
  name: string
  label: string
  description: string
  events: Array<{ name: string; label: string; description?: string }>
  configSchema: Record<string, unknown>
  payloadSchema?: Record<string, unknown>
}

export const PluginRouterDetailViewDeclarationSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, 'Detail view id must be alphanumeric with ._-'),
  target: z.enum(['trigger', 'hook', 'workspace', 'router']),
  providerTypes: z.array(z.string().min(1)).optional(),
  title: z.string().min(1).max(80),
  defaultHeightDip: z.number().int().min(120).max(720).optional(),
})

export interface PluginRouterDetailViewDeclaration {
  id: string
  target: 'trigger' | 'hook' | 'workspace' | 'router'
  providerTypes?: string[]
  title: string
  defaultHeightDip?: number
}

export const DeskPluginManifestSchema = z.object({
  id: z.string().regex(PLUGIN_ID_REGEX, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{1,63}$/'),
  name: z.string().min(1).max(80),
  version: z.string().min(1).max(32),
  description: z.string().max(400).optional(),
  author: z.string().max(80).optional(),
  tier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  mountMode: z.enum(['canvas-widget', 'edge-dock', 'floating-window', 'overlay', 'headless']),
  edgeDock: EdgeDockConfigSchema.optional(),
  defaultRect: PluginRectSchema,
  permissions: z.array(z.enum(PLUGIN_PERMISSIONS)).default([]),
  propsSchema: PropsSchema.optional(),
  hasHostScript: z.boolean().optional(),
  builtin: z.boolean().optional(),
  buildMode: z.enum(['source-jit', 'prebuilt-bundle']).optional(),
  engines: PluginEnginesSchema.optional(),
  externals: z.array(z.string().min(1)).optional(),
  bundledDependencies: z.record(z.string(), z.string()).optional(),
  requires: z.record(z.string(), z.string()).optional(),
  nativeAddons: z.array(NativeAddonDeclarationSchema).optional(),
  agentTools: z.array(PluginAgentToolDeclarationSchema).optional(),
  routerTriggers: z.array(PluginRouterTriggerDeclarationSchema).optional(),
  routerDetailViews: z.array(PluginRouterDetailViewDeclarationSchema).optional(),
})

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
