import type { z } from 'zod'
import type { GitLocalTriggerConfigSchema, GithubRepoTriggerConfigSchema } from './schemas'
import type { AgentSessionDetail } from './agent'

export const DEFAULT_SEARCH_ROUTER_ID = 'router-search-default'

export const MAX_ACTIVE_SUBROUTERS_PER_PARENT = 12
/** 含已归档子路由的单个父路由总上限，与 Phase 31 多 Agent 页签 12 / 36 口径一致 */
export const MAX_TOTAL_SUBROUTERS_PER_PARENT = 36
export const MAX_ROUTER_BRIEF_LENGTH = 160

export type RouterStatusBriefTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

export interface RouterStatusBrief {
  /** 单行纯文本状态/任务进展摘要（去除控制符与 BiDi 覆写符、折叠换行，<= 160 字） */
  text: string
  tone?: RouterStatusBriefTone
  updatedAt: number
}

export type RouterOperationalErrorCode =
  | 'NOT_FOUND'
  | 'SUBROUTER_ARCHIVED'
  | 'PARENT_ROUTER_ARCHIVED'
  | 'PARENT_ROUTER_DISABLED'
  | 'ROUTER_DISABLED'
  | 'ROUTER_ARCHIVING'

export interface RestoreSubrouterOptions {
  clampToParent?: boolean
  scope?: Partial<RouterWorkspaceScope>
  toolPolicy?: Partial<RouterToolPolicy>
  approvalPolicy?: 'strict' | 'balanced' | 'trusted'
  limits?: Partial<RouterLimits>
}

const BIDI_CONTROL_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/g

/**
 * 清洗路由简要状态文本：移除 BiDi 覆写字符、将 ASCII 控制符与换行替换为单空格、折叠空白并截断至 160 字。
 */
export function sanitizeRouterBriefText(raw: string): string {
  return String(raw ?? '')
    .replace(BIDI_CONTROL_RE, '')
    .replace(ASCII_CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ROUTER_BRIEF_LENGTH)
}

/**
 * 计算路由运行期有效启用态：子路由若缺失父路由信息则 fail-closed 视为不可用。
 */
export function isRouterEffectivelyEnabled(
  router: Pick<RouterAgentConfig, 'enabled' | 'archived' | 'parentRouterId'>,
  parent?: Pick<RouterAgentConfig, 'enabled' | 'archived'> | null
): boolean {
  if (router.archived || !router.enabled) return false
  if (router.parentRouterId) {
    if (!parent || parent.archived || !parent.enabled) return false
  }
  return true
}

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
   * 最小权限白名单，缺省为 ['router.*', 'widget.*', 'plugin.*']（严禁空值等同放行全部工具）。
   */
  allow: string[]
  deny?: string[]
  includeDesktopTools?: boolean
  includePluginTools?: boolean
  includeMcpTools?: boolean
}

export const DEFAULT_ROUTER_TOOL_POLICY: RouterToolPolicy = {
  allow: ['router.*', 'widget.*', 'plugin.*'],
  includeDesktopTools: true,
  includePluginTools: true,
  includeMcpTools: false,
}

export const DEFAULT_SEARCH_ROUTER_TOOL_POLICY: RouterToolPolicy = {
  allow: ['router.*', 'widget.*', 'plugin.*'],
  includeDesktopTools: true,
  includePluginTools: true,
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
  /** 存在即表示为受控子路由，隶属于该顶层路由 ID（创建后不可变） */
  parentRouterId?: string
  /** 仅作创建来源追溯与 UI 展示：创建/更新时已展开为 runtime 快照，后续改模板不静默改写子路由 */
  sourceSubagentId?: string
  /** 软归档标记：置 true 后停止触发器与运行，但保留配置及全部历史路由会话 */
  archived?: boolean
  /** 软归档时间戳 */
  archivedAt?: number
  /** 路由自报的简要情况（持久化，重启不丢失） */
  statusBrief?: RouterStatusBrief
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
  mode: 'sync-ask' | 'async-send' | 'broadcast' | 'delegate' | 'ask-parent'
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
  fromRouterName?: string
  reportKind?: 'progress' | 'blocker' | 'question' | 'result'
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
    parentRouterId?: string
    archived?: boolean
    archivedAt?: number
    effectiveEnabled?: boolean
    childRouterCount?: number
    archivedChildRouterCount?: number
    activeChildRouterCount?: number
    selfRunStatus?: 'idle' | 'running' | 'waiting-approval' | 'queued' | 'error'
    waitingApprovalCount?: number
    hasError?: boolean
    statusBrief?: RouterStatusBrief
    lastSessionPreview?: string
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
  parentRouterId?: string
  parentRouterName?: string
  archived?: boolean
  archivedAt?: number
  effectiveEnabled?: boolean
  childRouterIds?: string[]
  childRouterCount?: number
  archivedChildRouterCount?: number
  activeChildRouterCount?: number
  selfRunStatus?: 'idle' | 'running' | 'waiting-approval' | 'queued' | 'error'
  statusBrief?: RouterStatusBrief
  lastSessionPreview?: string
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
  parentRouter?: Pick<RouterViewerRouterSummary, 'id' | 'name' | 'enabled' | 'persistentSessionId'> | null
  childRouters?: RouterViewerRouterSummary[]
  archivedChildRouters?: RouterViewerRouterSummary[]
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

export type GitLocalTriggerConfig = z.infer<typeof GitLocalTriggerConfigSchema>
export type GithubRepoTriggerConfig = z.infer<typeof GithubRepoTriggerConfigSchema>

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
