import { z } from 'zod'
import type { AgentSessionDetail } from './agent'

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
  | 'router:before-command'
  | 'router:after-command'

export type RouterCommandSource = 'slash-command' | 'sidebar-button' | 'rpc'

export interface RouterCommandInvocation {
  command: string
  rawCommand?: string
  arg?: string
  source: RouterCommandSource
  routerId: string
  previousSessionId?: string
  nextSessionId?: string
  ts: number
}

export interface RouterExecuteCommandRequest {
  routerId: string
  command: string
  arg?: string
  source?: RouterCommandSource
  previousSessionId?: string
}

export interface RouterExecuteCommandResult {
  ok: boolean
  command: string
  arg?: string
  blocked?: boolean
  dropped?: boolean
  message?: string
  session?: AgentSessionDetail
  archivedSessionIds?: string[]
  summarizedCount?: number
}

export type RouterSkillSource = 'builtin' | 'user'

export type RouterSkillDisabledReason =
  | 'policy-disabled'
  | 'denied'
  | 'not-allowed'
  | 'router-mismatch'
  | 'tools-unavailable'

export interface RouterSkillPolicy {
  enabled: boolean
  allow?: string[]
  deny?: string[]
  maxIndexItems?: number
}

export const DEFAULT_ROUTER_SKILL_POLICY: RouterSkillPolicy = {
  enabled: true,
  maxIndexItems: 24,
}

export interface RouterSkillMeta {
  id: string
  name: string
  description: string
  source: RouterSkillSource
  tags: string[]
  requiredTools?: string[]
  requiredSources?: Array<'mcp' | 'plugin'>
  routerIds?: string[]
  alwaysOn?: boolean
  priority?: number
  filePath?: string
  enabled?: boolean
  disabledReason?: RouterSkillDisabledReason
}

export interface RouterSkillDetail extends RouterSkillMeta {
  content: string
}

export interface RouterSkillListOptions {
  includeDisabled?: boolean
  query?: string
  tag?: string
  draftOverride?: {
    toolPolicy?: RouterToolPolicy
    skillPolicy?: RouterSkillPolicy
    runtimeId?: string
  }
}

export interface RouterMemoryPolicy {
  enabled: boolean
  injectOnNewSession: boolean
  distillOnReset: boolean
  maxLines: number
  minMessagesToDistill?: number
}

export const DEFAULT_SEARCH_ROUTER_MEMORY_POLICY: RouterMemoryPolicy = {
  enabled: true,
  injectOnNewSession: true,
  distillOnReset: true,
  maxLines: 20,
  minMessagesToDistill: 2,
}

export const DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY: RouterMemoryPolicy = {
  enabled: false,
  injectOnNewSession: false,
  distillOnReset: false,
  maxLines: 20,
  minMessagesToDistill: 2,
}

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
  memoryPolicy?: RouterMemoryPolicy
  skillPolicy?: RouterSkillPolicy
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
  groupId?: string
  tabOrder?: number
  tabLabel?: string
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
  | {
      type: 'user-notify'
      routerId: string
      title: string
      message: string
      level?: 'info' | 'success' | 'warning' | 'error'
      displayMode?: 'transient' | 'persistent'
      notificationId?: string
      sessionId?: string
      handledByNotificationCenter?: boolean
      ts: number
    }

export type ProgressStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'success'
  | 'warning'
  | 'failed'
  | 'cancelled'

export type ProgressTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'

export interface TriggerProgressMetric {
  label: string
  value: string
  tone?: ProgressTone
}

export interface TriggerProgressStep {
  id: string
  label: string
  status: ProgressStatus
  durationMs?: number
  detail?: string
}

export interface TriggerProgressAction {
  id: string
  label: string
  kind: 'open-url' | 'trigger-command' | 'copy' | 'dispatch-router'
  /** 仅允许 http:// 或 https:// */
  url?: string
  /** copy 模式复制文本 */
  copyText?: string
  /** 回传给触发器 Provider runProgressAction 的载荷 */
  actionPayload?: Record<string, unknown>
  /** dispatch-router 模式一键让所属路由 Agent 介入分析（固定标记 untrusted-trigger） */
  prompt?: string
}

export type TriggerDetailBlock =
  | {
      type: 'kv'
      title?: string
      rows: Array<{ label: string; value: string; mono?: boolean; url?: string }>
    }
  | { type: 'steps'; title?: string; steps: TriggerProgressStep[] }
  | { type: 'log-tail'; title?: string; lines: string[]; truncated?: boolean }
  | { type: 'markdown'; title?: string; content: string }
  | {
      type: 'timeline'
      title?: string
      events: Array<{ ts: number; label: string; status?: ProgressStatus; detail?: string }>
    }

export interface TriggerProgressItem {
  id: string
  title: string
  subtitle?: string
  status: ProgressStatus
  /** 可选分组标记：缺省视为直接展示；'finished' 在查看器中默认折叠 */
  group?: 'active' | 'finished'
  /** 0~100；缺省且 status === 'running' 时展示不定长流动进度条 */
  percent?: number
  steps?: TriggerProgressStep[]
  metrics?: TriggerProgressMetric[]
  url?: string
  actions?: TriggerProgressAction[]
  detailBlocks?: TriggerDetailBlock[]
  /** 标记支持按 Enter 展开时通过 fetchItemDetail 懒加载深度详情（如 GitHub Run Jobs） */
  hasLazyDetail?: boolean
  updatedAt: number
}

export interface TriggerCustomViewRef {
  pluginId: string
  viewId: string
  heightDip?: number
  props?: Record<string, unknown>
}

export interface TriggerProgressSnapshot {
  triggerId: string
  providerType: string
  overallStatus: ProgressStatus
  headline: string
  percent?: number
  badges?: TriggerProgressMetric[]
  items: TriggerProgressItem[]
  customView?: TriggerCustomViewRef
  updatedAt: number
  nextPollAt?: number
}

export interface RouterHookRuntimeRecord {
  id: string
  point: RouterHookPoint
  priority: number
  timeoutMs: number
  label: string
  description?: string
  pluginId?: string
  routerIds?: string[]
  commandNames?: string[]
  configurable: boolean
  enabled: boolean
  hitCount: number
  dropCount: number
  blockCount: number
  errorCount: number
  lastTriggeredAt?: number
  lastDurationMs?: number
  lastError?: string
}

export interface RouterBuiltinPipelineSummary {
  maxTriggersPerMinute: number
  maxConcurrentRuns: number
  queuePolicy: RouterQueuePolicy
  maxDelegationDepth: number
  approvalPolicy: 'strict' | 'balanced' | 'trusted'
  untrustedTaintClamped: boolean
  scopeMode: RouterWorkspaceScopeMode
  enabledSkillCount?: number
}

export interface RouterViewerRouterSummary {
  id: string
  name: string
  description?: string
  enabled: boolean
  runtimeId: string
  providerKind?: 'llm' | 'acp'
  providerId?: string
  modelId?: string
  scopeMode: RouterWorkspaceScopeMode
  persistentSessionId?: string
  workspaceCount: number
  activeSessionCount: number
  waitingApprovalCount: number
  activeTriggerCount: number
  errorTriggerCount: number
  runningProgressCount: number
  unreadMailboxCount: number
  hasError: boolean
}

export interface RouterViewerOverview {
  routers: RouterViewerRouterSummary[]
  ts: number
}

export interface RouterViewerWorkspaceSummary {
  id: string
  name: string
  rootPath?: string
  tags: string[]
  activeSessionCount: number
  sessionCount: number
  updatedAt: number
}

export interface RouterViewerSessionSummary {
  id: string
  title: string
  workspaceId?: string
  sessionKind: 'worker' | 'router'
  status: 'idle' | 'running' | 'waiting-approval' | 'queued' | 'error'
  activeRunId?: string
  runtimeId?: string
  model?: string
  currentStepSummary?: string
  startedAt?: number
  updatedAt: number
  unreadCount?: number
  groupId?: string
  groupTitle?: string
  tabOrder?: number
  tabLabel?: string
  tabArchived?: boolean
}

export interface RouterViewerPluginDetailViewMatch {
  pluginId: string
  pluginName: string
  viewId: string
  title: string
  target: 'trigger' | 'hook' | 'workspace' | 'router'
  providerTypes?: string[]
  defaultHeightDip?: number
  bundleNonce?: number
}

export interface RouterViewerTriggerEntry {
  config: TriggerInstanceConfig
  runtime: TriggerInstanceStatus
  providerLabel: string
  providerSource: 'builtin' | 'plugin'
  snapshot?: TriggerProgressSnapshot | null
  pluginDetailViews: RouterViewerPluginDetailViewMatch[]
}

export interface RouterViewerDetail {
  router: RouterAgentConfig
  routerSession?: RouterViewerSessionSummary | null
  builtinPipeline: RouterBuiltinPipelineSummary
  hooks: RouterHookRuntimeRecord[]
  workspaces: RouterViewerWorkspaceSummary[]
  sessions: RouterViewerSessionSummary[]
  dispatches: AgentCommEnvelope[]
  unreadMailboxCount: number
  triggers: RouterViewerTriggerEntry[]
  ts: number
}

export interface RouterProgressUpdatedEvent {
  triggerId: string
  routerId: string
  snapshot: TriggerProgressSnapshot
  ts: number
}

export interface RouterHooksUpdatedEvent {
  routerId?: string
  ts: number
}

export interface SandboxTriggerCommand {
  reqId: string
  triggerId: string
  providerType: string
  action: 'start' | 'stop' | 'probe' | 'snapshot' | 'detail' | 'action'
  config?: Record<string, unknown>
  events?: string[]
  itemId?: string
  actionId?: string
  actionPayload?: Record<string, unknown>
}

export interface SandboxTriggerCommandResult {
  ok: boolean
  summary?: string
  details?: unknown
  error?: string
  snapshot?: TriggerProgressSnapshot
  detailBlocks?: TriggerDetailBlock[]
  message?: string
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
  reasoningEffort: z.string().trim().optional(),
})

export const RouterMemoryPolicySchema = z.object({
  enabled: z.boolean().default(false),
  injectOnNewSession: z.boolean().default(false),
  distillOnReset: z.boolean().default(false),
  maxLines: z.number().int().min(1).max(20).default(20),
  minMessagesToDistill: z.number().int().min(1).max(20).optional(),
})

export const RouterSkillPolicySchema = z.object({
  enabled: z.boolean().default(true),
  allow: z.array(z.string().trim().min(1)).optional(),
  deny: z.array(z.string().trim().min(1)).optional(),
  maxIndexItems: z.number().int().min(1).max(64).default(24),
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
  memoryPolicy: RouterMemoryPolicySchema.optional(),
  skillPolicy: RouterSkillPolicySchema.optional(),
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

export const ProgressStatusSchema = z.enum([
  'idle',
  'queued',
  'running',
  'success',
  'warning',
  'failed',
  'cancelled',
])

export const ProgressToneSchema = z.enum(['neutral', 'accent', 'success', 'warning', 'danger'])

export const SafeHttpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((v) => /^https?:\/\//i.test(v), {
    message: '仅允许 http:// 或 https:// 链接',
  })

export const TriggerProgressMetricSchema = z.object({
  label: z.string().max(40),
  value: z.string().max(80),
  tone: ProgressToneSchema.optional(),
})

export const TriggerProgressStepSchema = z.object({
  id: z.string().min(1).max(100),
  label: z.string().max(160),
  status: ProgressStatusSchema,
  durationMs: z.number().finite().min(0).optional(),
  detail: z.string().max(500).optional(),
})

export const TriggerProgressActionSchema = z.object({
  id: z.string().min(1).max(80),
  label: z.string().min(1).max(60),
  kind: z.enum(['open-url', 'trigger-command', 'copy', 'dispatch-router']),
  url: SafeHttpUrlSchema.optional(),
  copyText: z.string().max(2000).optional(),
  actionPayload: z.record(z.string(), z.unknown()).optional(),
  prompt: z.string().max(4000).optional(),
})

export const TriggerDetailBlockSchema: z.ZodType<TriggerDetailBlock> = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('kv'),
    title: z.string().max(80).optional(),
    rows: z
      .array(
        z.object({
          label: z.string().max(60),
          value: z.string().max(500),
          mono: z.boolean().optional(),
          url: SafeHttpUrlSchema.optional(),
        })
      )
      .max(40),
  }),
  z.object({
    type: z.literal('steps'),
    title: z.string().max(80).optional(),
    steps: z.array(TriggerProgressStepSchema).max(40),
  }),
  z.object({
    type: z.literal('log-tail'),
    title: z.string().max(80).optional(),
    lines: z.array(z.string().max(500)).max(120),
    truncated: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('markdown'),
    title: z.string().max(80).optional(),
    content: z.string().max(8000),
  }),
  z.object({
    type: z.literal('timeline'),
    title: z.string().max(80).optional(),
    events: z
      .array(
        z.object({
          ts: z.number().finite(),
          label: z.string().max(160),
          status: ProgressStatusSchema.optional(),
          detail: z.string().max(400).optional(),
        })
      )
      .max(40),
  }),
])

export const TriggerProgressItemSchema = z.object({
  id: z.string().min(1).max(120),
  title: z.string().min(1).max(200),
  subtitle: z.string().max(300).optional(),
  status: ProgressStatusSchema,
  group: z.enum(['active', 'finished']).optional(),
  percent: z.number().finite().min(0).max(100).optional(),
  steps: z.array(TriggerProgressStepSchema).max(40).optional(),
  metrics: z.array(TriggerProgressMetricSchema).max(8).optional(),
  url: SafeHttpUrlSchema.optional(),
  actions: z.array(TriggerProgressActionSchema).max(6).optional(),
  detailBlocks: z.array(TriggerDetailBlockSchema).max(8).optional(),
  hasLazyDetail: z.boolean().optional(),
  updatedAt: z.number().finite(),
})

export const TriggerCustomViewRefSchema = z.object({
  pluginId: z.string().min(1).max(64),
  viewId: z.string().min(1).max(64),
  heightDip: z.number().int().min(120).max(720).optional(),
  props: z.record(z.string(), z.unknown()).optional(),
})

export const TriggerProgressSnapshotSchema = z.object({
  triggerId: z.string().min(1).max(100),
  providerType: z.string().min(1).max(120),
  overallStatus: ProgressStatusSchema,
  headline: z.string().max(240),
  percent: z.number().finite().min(0).max(100).optional(),
  badges: z.array(TriggerProgressMetricSchema).max(10).optional(),
  items: z.array(TriggerProgressItemSchema).max(30),
  customView: TriggerCustomViewRefSchema.optional(),
  updatedAt: z.number().finite(),
  nextPollAt: z.number().finite().optional(),
})

function isSafeHttpUrl(raw: unknown): raw is string {
  return typeof raw === 'string' && /^https?:\/\//i.test(raw.trim())
}

function clampStr(raw: unknown, max: number): string {
  const s = typeof raw === 'string' ? raw : String(raw ?? '')
  return s.length > max ? s.slice(0, max) : s
}

export function sanitizeTriggerDetailBlocks(
  rawBlocks: unknown
): { ok: true; data: TriggerDetailBlock[] } | { ok: false; error: string } {
  if (!Array.isArray(rawBlocks)) {
    return { ok: false, error: 'detailBlocks 必须为数组' }
  }
  const normalized: unknown[] = rawBlocks.slice(0, 8).map((b) => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return b
    const rec = b as Record<string, unknown>
    if (rec.type === 'log-tail' && Array.isArray(rec.lines)) {
      const lines = rec.lines.slice(-120).map((l) => clampStr(l, 500))
      return {
        ...rec,
        lines,
        truncated: Boolean(rec.truncated || rec.lines.length > 120),
      }
    }
    if (rec.type === 'markdown') {
      return { ...rec, content: clampStr(rec.content, 8000) }
    }
    if (rec.type === 'steps' && Array.isArray(rec.steps)) {
      return {
        ...rec,
        steps: rec.steps.slice(0, 40).map((s) =>
          s && typeof s === 'object'
            ? {
                ...(s as Record<string, unknown>),
                label: clampStr((s as Record<string, unknown>).label, 160),
                detail:
                  (s as Record<string, unknown>).detail !== undefined
                    ? clampStr((s as Record<string, unknown>).detail, 500)
                    : undefined,
              }
            : s
        ),
      }
    }
    if (rec.type === 'kv' && Array.isArray(rec.rows)) {
      return {
        ...rec,
        rows: rec.rows.slice(0, 40).map((r) => {
          if (!r || typeof r !== 'object') return r
          const row = r as Record<string, unknown>
          return {
            label: clampStr(row.label, 60),
            value: clampStr(row.value, 500),
            mono: typeof row.mono === 'boolean' ? row.mono : undefined,
            url: isSafeHttpUrl(row.url) ? row.url.trim() : undefined,
          }
        }),
      }
    }
    if (rec.type === 'timeline' && Array.isArray(rec.events)) {
      return {
        ...rec,
        events: rec.events.slice(0, 40).map((e) =>
          e && typeof e === 'object'
            ? {
                ...(e as Record<string, unknown>),
                label: clampStr((e as Record<string, unknown>).label, 160),
                detail:
                  (e as Record<string, unknown>).detail !== undefined
                    ? clampStr((e as Record<string, unknown>).detail, 400)
                    : undefined,
              }
            : e
        ),
      }
    }
    return b
  })
  return validateWithSchema(z.array(TriggerDetailBlockSchema).max(8), normalized)
}

export function sanitizeTriggerProgressSnapshot(
  raw: unknown,
  overrides?: { triggerId?: string; providerType?: string }
): { ok: true; data: TriggerProgressSnapshot } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '进度快照必须为对象' }
  }
  const src = raw as Record<string, unknown>
  const itemsRaw = Array.isArray(src.items) ? src.items.slice(0, 30) : []
  const items = itemsRaw.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const it = item as Record<string, unknown>
    const blocksCheck = Array.isArray(it.detailBlocks)
      ? sanitizeTriggerDetailBlocks(it.detailBlocks)
      : null
    const actionsRaw = Array.isArray(it.actions) ? it.actions.slice(0, 6) : undefined
    const actions = actionsRaw
      ?.map((a) => {
        if (!a || typeof a !== 'object' || Array.isArray(a)) return null
        const ar = a as Record<string, unknown>
        if (ar.kind === 'open-url' && !isSafeHttpUrl(ar.url)) return null
        return {
          ...ar,
          label: clampStr(ar.label, 60),
          url: isSafeHttpUrl(ar.url) ? ar.url.trim() : undefined,
          copyText: ar.copyText !== undefined ? clampStr(ar.copyText, 2000) : undefined,
          prompt: ar.prompt !== undefined ? clampStr(ar.prompt, 4000) : undefined,
        }
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
    return {
      ...it,
      title: clampStr(it.title, 200),
      subtitle: it.subtitle !== undefined ? clampStr(it.subtitle, 300) : undefined,
      group: it.group === 'active' || it.group === 'finished' ? it.group : undefined,
      percent:
        typeof it.percent === 'number' && Number.isFinite(it.percent)
          ? Math.max(0, Math.min(100, it.percent))
          : undefined,
      steps: Array.isArray(it.steps) ? it.steps.slice(0, 40) : undefined,
      metrics: Array.isArray(it.metrics) ? it.metrics.slice(0, 8) : undefined,
      url: isSafeHttpUrl(it.url) ? it.url.trim() : undefined,
      actions,
      detailBlocks: blocksCheck?.ok ? blocksCheck.data : undefined,
      updatedAt:
        typeof it.updatedAt === 'number' && Number.isFinite(it.updatedAt)
          ? it.updatedAt
          : Date.now(),
    }
  })

  const candidate = {
    ...src,
    triggerId: overrides?.triggerId ?? src.triggerId,
    providerType: overrides?.providerType ?? src.providerType,
    headline: clampStr(src.headline ?? '', 240),
    percent:
      typeof src.percent === 'number' && Number.isFinite(src.percent)
        ? Math.max(0, Math.min(100, src.percent))
        : undefined,
    badges: Array.isArray(src.badges) ? src.badges.slice(0, 10) : undefined,
    items,
    updatedAt:
      typeof src.updatedAt === 'number' && Number.isFinite(src.updatedAt)
        ? src.updatedAt
        : Date.now(),
  }
  return validateWithSchema(TriggerProgressSnapshotSchema, candidate)
}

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
