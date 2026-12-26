import { z } from 'zod'

export const DEFAULT_SEARCH_ROUTER_ID = 'router-search-default'

export type RouterTrustLevel = 'trusted-user' | 'untrusted-trigger'

export type RouterWorkspaceScopeMode =
  | 'all'
  | 'explicit'
  | 'tags'
  | 'path-glob'
  | 'owned'

export type RouterSessionStrategy = 'persistent' | 'per-trigger' | 'per-correlation'

export type RouterQueuePolicy = 'queue' | 'drop' | 'coalesce'

export type RouterHookPoint =
  | 'router:before-trigger'
  | 'router:before-route'
  | 'router:before-dispatch'
  | 'router:after-dispatch'
  | 'router:after-run'
  | 'router:on-error'

export interface RouterWorkspaceScope {
  mode: RouterWorkspaceScopeMode
  workspaceIds?: string[]
  tags?: string[]
  tagMatch?: 'any' | 'all'
  pathPatterns?: string[]
  includeUngrouped?: boolean
  allowCreateWorkspace?: boolean
  allowedRootPaths?: string[]
  delegateToRouterIds?: string[]
}

export interface RouterRuntimeConfig {
  runtimeId: string
  providerKind?: 'llm' | 'acp'
  providerId?: string
  modelId?: string
  reasoningEffort?: string
}

export interface RouterToolPolicy {
  /**
   * 最小权限白名单，缺省为 ['router.*']（严禁空值等同放行全部工具）。
   */
  allow: string[]
  deny?: string[]
  includeDesktopTools?: boolean
  includePluginTools?: boolean
  includeMcpTools?: boolean
}

export const DEFAULT_ROUTER_TOOL_POLICY: RouterToolPolicy = {
  allow: ['router.*'],
  includeDesktopTools: false,
  includePluginTools: false,
  includeMcpTools: false,
}

export interface RouterLimits {
  maxStepsPerRun: number
  maxConcurrentRuns: number
  /** 仅作用于新外部 TriggerEvent；已完成的子会话 Mailbox 回执永不 drop */
  queuePolicy: RouterQueuePolicy
  maxDelegationDepth: number
  maxTriggersPerMinute: number
}

export const DEFAULT_ROUTER_LIMITS: RouterLimits = {
  maxStepsPerRun: 12,
  maxConcurrentRuns: 1,
  queuePolicy: 'queue',
  maxDelegationDepth: 3,
  maxTriggersPerMinute: 30,
}

export interface RouterAgentConfig {
  id: string
  name: string
  description?: string
  enabled: boolean
  priority: number
  runtime: RouterRuntimeConfig
  systemPrompt: string
  sessionStrategy: RouterSessionStrategy
  persistentSessionId?: string
  scope: RouterWorkspaceScope
  toolPolicy: RouterToolPolicy
  approvalPolicy?: 'strict' | 'balanced' | 'trusted'
  limits: RouterLimits
  createdAt: number
  updatedAt: number
}

export interface AgentMessageProvenance {
  senderKind: 'user' | 'router' | 'trigger' | 'plugin'
  senderId: string
  senderLabel?: string
  correlationId?: string
  traceId?: string
}

export type AgentCommStatus =
  | 'queued'
  | 'running'
  | 'waiting-approval'
  | 'completed'
  | 'error'
  | 'cancelled'
  | 'interrupted'
  | 'timeout'

export interface AgentCommEnvelope {
  dispatchId: string
  correlationId: string
  traceId: string
  depth: number
  visitedRouterIds: string[]
  trustLevel: RouterTrustLevel
  fromRouterId: string
  fromRouterSessionId: string
  targetKind: 'session' | 'router'
  targetId: string
  workspaceId?: string
  mode: 'sync-ask' | 'async-send' | 'broadcast' | 'delegate'
  prompt: string
  busyPolicy: 'queue' | 'reject' | 'interrupt'
  onApproval: 'return-pending' | 'wait'
  deliverBackToRouter: boolean
  status: AgentCommStatus
  resultText?: string
  error?: string
  pendingApprovalId?: string
  createdAt: number
  updatedAt: number
}

export interface RouterMailboxMessage {
  id: string
  routerId: string
  routerSessionId?: string
  fromKind: 'worker' | 'router' | 'system'
  fromId: string
  dispatchId?: string
  correlationId?: string
  traceId?: string
  trustLevel: RouterTrustLevel
  summary: string
  content: string
  status?: AgentCommStatus
  read: boolean
  createdAt: number
}

export interface TriggerEvent {
  eventId: string
  triggerId: string
  providerType: string
  eventName: string
  source: 'builtin' | 'plugin'
  pluginId?: string
  trustLevel: RouterTrustLevel
  ts: number
  workspaceId?: string
  routerId?: string
  dedupeKey: string
  traceId: string
  depth: number
  visitedRouterIds?: string[]
  summary: string
  payload: Record<string, unknown>
}

export interface TriggerProviderEventSpec {
  name: string
  label: string
  description?: string
}

export interface TriggerProviderSpec {
  type: string
  source: 'builtin' | 'plugin'
  pluginId?: string
  label: string
  description: string
  trustLevel: RouterTrustLevel
  events: TriggerProviderEventSpec[]
  configSchema: Record<string, unknown>
  payloadSchema?: Record<string, unknown>
}

export interface TriggerInstanceConfig {
  id: string
  routerId: string
  providerType: string
  name: string
  enabled: boolean
  events: string[]
  config: Record<string, unknown>
  workspaceId?: string
  promptTemplate?: string
  debounceMs?: number
  cooldownMs?: number
  once?: boolean
  expiresAt?: number
  createdAt: number
  updatedAt: number
}

export interface TriggerInstanceStatus {
  id: string
  routerId: string
  providerType: string
  status: 'active' | 'paused' | 'error' | 'stopped'
  hitCount: number
  lastTriggeredAt?: number
  lastError?: string
  lastProbedAt?: number
}

export interface TriggerProbeResult {
  ok: boolean
  summary: string
  details?: unknown
  error?: string
}

export interface RouterStatusSummary {
  routerCount: number
  enabledRouterCount: number
  triggerCount: number
  activeTriggerCount: number
  errorTriggerCount: number
  activeRunCount: number
  queuedEventCount: number
  unreadMailboxCount: number
  routers: Array<{
    id: string
    name: string
    enabled: boolean
    activeRuns: number
    queuedCount: number
    unreadMailboxCount: number
  }>
  triggers: TriggerInstanceStatus[]
}

export type RouterEvent =
  | { type: 'trigger-received'; event: TriggerEvent; ts: number }
  | { type: 'trigger-dropped'; triggerId: string; reason: string; eventId?: string; ts: number }
  | { type: 'trigger-error'; triggerId: string; error: string; ts: number }
  | { type: 'router-run-started'; routerId: string; sessionId: string; runId: string; trustLevel: RouterTrustLevel; ts: number }
  | { type: 'router-run-finished'; routerId: string; sessionId: string; runId: string; status: 'completed' | 'error' | 'cancelled'; ts: number }
  | { type: 'dispatch-updated'; envelope: AgentCommEnvelope; ts: number }
  | { type: 'user-notify'; routerId: string; title: string; message: string; level?: 'info' | 'warning' | 'error'; sessionId?: string; ts: number }

export interface SandboxTriggerCommand {
  reqId: string
  triggerId: string
  providerType: string
  action: 'start' | 'stop' | 'probe'
  config?: Record<string, unknown>
  events?: string[]
}

export interface SandboxTriggerCommandResult {
  ok: boolean
  summary?: string
  details?: unknown
  error?: string
}

export interface SandboxEmitTriggerInput {
  triggerId?: string
  providerType: string
  eventName: string
  summary: string
  payload?: Record<string, unknown>
  dedupeKey?: string
  workspaceId?: string
  routerId?: string
}

// ---- Authoritative Zod schemas for built-in triggers and router configs ----

export const GitLocalTriggerConfigSchema = z
  .object({
    workspaceId: z.string().trim().min(1).optional(),
    repoPath: z.string().trim().min(1).optional(),
    pollIntervalMs: z.number().int().min(3000).max(3_600_000).default(15_000),
    watchGitDir: z.boolean().default(true),
    branches: z.array(z.string().trim().min(1)).optional(),
  })
  .refine((v) => Boolean(v.workspaceId?.trim() || v.repoPath?.trim()), {
    message: 'workspaceId 与 repoPath 至少填一项',
  })

export type GitLocalTriggerConfig = z.infer<typeof GitLocalTriggerConfigSchema>

export const GithubRepoTriggerConfigSchema = z.object({
  owner: z.string().trim().min(1, 'owner 不能为空'),
  repo: z.string().trim().min(1, 'repo 不能为空'),
  authMode: z.enum(['gh-cli', 'token-env', 'anonymous']).default('gh-cli'),
  tokenEnvVar: z.string().trim().min(1).default('GITHUB_TOKEN'),
  pollIntervalMs: z.number().int().min(15_000).max(3_600_000).default(60_000),
  branches: z.array(z.string().trim().min(1)).optional(),
  labels: z.array(z.string().trim().min(1)).optional(),
  ignoreBots: z.boolean().default(true),
  apiBaseUrl: z.string().trim().url().optional(),
})

export type GithubRepoTriggerConfig = z.infer<typeof GithubRepoTriggerConfigSchema>

export const RouterWorkspaceScopeSchema = z.object({
  mode: z.enum(['all', 'explicit', 'tags', 'path-glob', 'owned']).default('all'),
  workspaceIds: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  tagMatch: z.enum(['any', 'all']).optional(),
  pathPatterns: z.array(z.string()).optional(),
  includeUngrouped: z.boolean().optional(),
  allowCreateWorkspace: z.boolean().optional(),
  allowedRootPaths: z.array(z.string()).optional(),
  delegateToRouterIds: z.array(z.string()).optional(),
})

export const RouterToolPolicySchema = z.object({
  allow: z.array(z.string()).default(['router.*']),
  deny: z.array(z.string()).optional(),
  includeDesktopTools: z.boolean().optional(),
  includePluginTools: z.boolean().optional(),
  includeMcpTools: z.boolean().optional(),
})

export const RouterLimitsSchema = z.object({
  maxStepsPerRun: z.number().int().min(1).max(64).default(12),
  maxConcurrentRuns: z.number().int().min(1).max(16).default(1),
  queuePolicy: z.enum(['queue', 'drop', 'coalesce']).default('queue'),
  maxDelegationDepth: z.number().int().min(1).max(10).default(3),
  maxTriggersPerMinute: z.number().int().min(1).max(600).default(30),
})

export const RouterRuntimeConfigSchema = z.object({
  runtimeId: z.string().trim().min(1).default('builtin'),
  providerKind: z.enum(['llm', 'acp']).optional(),
  providerId: z.string().trim().min(1).optional(),
  modelId: z.string().trim().min(1).optional(),
  reasoningEffort: z.string().trim().min(1).optional(),
})

export const RouterAgentConfigInputSchema = z.object({
  id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/).optional(),
  name: z.string().trim().min(1, '路由名称不能为空').max(80),
  description: z.string().max(400).optional(),
  enabled: z.boolean().default(true),
  priority: z.number().int().default(50),
  runtime: RouterRuntimeConfigSchema.default({ runtimeId: 'builtin' }),
  systemPrompt: z.string().max(16_000).default(''),
  sessionStrategy: z.enum(['persistent', 'per-trigger', 'per-correlation']).default('persistent'),
  persistentSessionId: z.string().optional(),
  scope: RouterWorkspaceScopeSchema.default({ mode: 'explicit' }),
  toolPolicy: RouterToolPolicySchema.default({
    allow: ['router.*'],
    includeDesktopTools: false,
    includePluginTools: false,
    includeMcpTools: false,
  }),
  approvalPolicy: z.enum(['strict', 'balanced', 'trusted']).optional(),
  limits: RouterLimitsSchema.default({
    maxStepsPerRun: 12,
    maxConcurrentRuns: 1,
    queuePolicy: 'queue',
    maxDelegationDepth: 3,
    maxTriggersPerMinute: 30,
  }),
})

export const TriggerInstanceConfigInputSchema = z.object({
  id: z.string().trim().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/).optional(),
  routerId: z.string().trim().min(1, 'routerId 不能为空'),
  providerType: z.string().trim().min(1, 'providerType 不能为空'),
  name: z.string().trim().min(1, '触发器名称不能为空').max(100),
  enabled: z.boolean().default(true),
  events: z.array(z.string().trim().min(1)).min(1, '至少订阅一个事件'),
  config: z.record(z.string(), z.unknown()).default({}),
  workspaceId: z.string().trim().min(1).optional(),
  promptTemplate: z.string().max(8000).optional(),
  debounceMs: z.number().int().min(0).max(300_000).optional(),
  cooldownMs: z.number().int().min(0).max(86_400_000).optional(),
  once: z.boolean().optional(),
  expiresAt: z.number().int().positive().optional(),
})

export function validateWithSchema<T>(
  schema: z.ZodType<T>,
  input: unknown
): { ok: true; data: T } | { ok: false; error: string } {
  const res = schema.safeParse(input)
  if (res.success) return { ok: true, data: res.data }
  const first = res.error.issues[0]
  const pathPrefix = first?.path?.length ? `${first.path.join('.')}: ` : ''
  return { ok: false, error: `${pathPrefix}${first?.message ?? '参数校验失败'}` }
}

/**
 * 简单通配符匹配（支持 `*` 与 `?`，其余正则元字符均按字面量转义，整串匹配）。
 */
export function matchSimpleGlob(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(value)
}

/**
 * 分支过滤 helper：未配置 `patterns` 或无分支名时放行；否则支持精确名与 `*` / `?` 通配（如 `release/*`）。
 */
export function matchesAnyBranch(branch: string | undefined, patterns?: string[]): boolean {
  if (!patterns || patterns.length === 0 || !branch) return true
  return patterns.some((p) => {
    const clean = p.trim()
    return clean.length > 0 && matchSimpleGlob(clean, branch)
  })
}
