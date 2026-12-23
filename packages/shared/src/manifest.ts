import { z } from 'zod'

export type PluginTier = 0 | 1 | 2

export type MountMode = 'canvas-widget' | 'floating-window' | 'overlay' | 'headless'

export const PLUGIN_PERMISSIONS = [
  'fs.scoped',
  'clipboard.read',
  'clipboard.write',
  'shell.open',
  'os.window',
  'llm.chat',
  'bus.pub',
  'bus.sub',
] as const

export type PluginPermission = (typeof PLUGIN_PERMISSIONS)[number]

export const SENSITIVE_PERMISSIONS: ReadonlySet<PluginPermission> = new Set<PluginPermission>([
  'fs.scoped',
  'clipboard.read',
  'clipboard.write',
  'shell.open',
  'os.window',
  'llm.chat',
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

export const DeskPluginManifestSchema = z.object({
  id: z.string().regex(PLUGIN_ID_REGEX, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{1,63}$/'),
  name: z.string().min(1).max(80),
  version: z.string().min(1).max(32),
  description: z.string().max(400).optional(),
  author: z.string().max(80).optional(),
  tier: z.union([z.literal(0), z.literal(1), z.literal(2)]),
  mountMode: z.enum(['canvas-widget', 'floating-window', 'overlay', 'headless']),
  defaultRect: PluginRectSchema,
  permissions: z.array(z.enum(PLUGIN_PERMISSIONS)).default([]),
  propsSchema: PropsSchema.optional(),
  hasHostScript: z.boolean().optional(),
  builtin: z.boolean().optional(),
})

export interface DeskPluginManifest {
  id: string
  name: string
  version: string
  description?: string
  author?: string
  tier: PluginTier
  mountMode: MountMode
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
