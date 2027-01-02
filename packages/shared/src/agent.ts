import type { z } from 'zod'
import type { AgentMessageProvenance } from './router'
import type { CreateSessionGroupInputSchema, SessionGroupAgentSpecSchema } from './schemas'

export type ToolRiskLevel = 'read' | 'mutate' | 'dangerous'

export type AgentApprovalPolicy = 'strict' | 'balanced' | 'trusted'

export type AgentApprovalDecision = 'allow-once' | 'allow-session' | 'deny'

export type AgentRunStatus =
  | 'idle'
  | 'running'
  | 'waiting-approval'
  | 'completed'
  | 'cancelled'
  | 'error'

export interface AgentMcpServerConfig {
  transport: 'stdio' | 'streamable-http'
  enabled: boolean
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  defaultRisk?: ToolRiskLevel
  toolRisks?: Record<string, ToolRiskLevel>
  timeoutMs?: number
}

export interface AgentExternalRuntimeConfig {
  enabled: boolean
  protocol?: 'acp' | 'codex-app-server' | 'bridge'
  label?: string
  endpoint?: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
}

export function isLocalAgentRuntimeConfig(
  cfg?: Pick<AgentExternalRuntimeConfig, 'protocol'> | null
): boolean {
  return cfg?.protocol === 'acp' || cfg?.protocol === 'codex-app-server'
}

export interface AcpTestResult {
  ok: boolean
  agentName?: string
  agentVersion?: string
  protocolVersion?: number
  error?: string
}

export interface ProviderModelOption {
  id: string
  label?: string
}

export interface ReasoningOptionItem {
  id: string
  label: string
  desc?: string
}

export type ProviderModeIcon =
  | 'Shield'
  | 'ShieldEllipsis'
  | 'ShieldPlus'
  | 'ShieldCheck'
  | 'ShieldAlert'
  | 'ShieldOff'

export type ProviderModeColorTier = 'safe' | 'moderate' | 'dangerous' | 'planning'

export type ProviderModePermissionTier = 'planning' | 'safe' | 'moderate' | 'dangerous'

export interface ProviderModeOption {
  id: string
  label: string
  desc?: string
  icon?: ProviderModeIcon
  colorTier?: ProviderModeColorTier
  permissionTier?: ProviderModePermissionTier
  isUnattended?: boolean
}

export type ProviderModeMetadata = Pick<
  ProviderModeOption,
  'icon' | 'colorTier' | 'permissionTier' | 'isUnattended'
>

function extractModeKey(modeId: string): string {
  const raw = modeId.trim()
  const hashIdx = raw.lastIndexOf('#')
  const short = hashIdx >= 0 ? raw.slice(hashIdx + 1) : raw
  return short
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
}

export function formatAgentModeLabel(mode: { id: string; label?: string | null }): string {
  const rawId = mode.id.trim()
  const rawLabel = typeof mode.label === 'string' ? mode.label.trim() : ''
  if (rawLabel && rawLabel !== rawId && !rawLabel.includes('_')) {
    return rawLabel
  }
  const source = rawLabel || rawId
  const hashIdx = source.lastIndexOf('#')
  const short = hashIdx >= 0 ? source.slice(hashIdx + 1) : source
  const cleaned = short
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return source
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase()
}

export function inferModeMetadata(modeId: string, runtimeHint?: string): ProviderModeMetadata {
  const key = extractModeKey(modeId)
  const hint = runtimeHint ?? ''
  const isAgy = /(^|[^a-z])(agy|antigravity)([^a-z]|$)/i.test(hint)
  const isCodex = /codex/i.test(hint)

  if (isAgy) {
    switch (key) {
      case 'default':
        return { icon: 'Shield', colorTier: 'safe', permissionTier: 'safe', isUnattended: false }
      case 'plan':
        return {
          icon: 'ShieldEllipsis',
          colorTier: 'safe',
          permissionTier: 'safe',
          isUnattended: false,
        }
      case 'accept-edits':
        return {
          icon: 'ShieldPlus',
          colorTier: 'moderate',
          permissionTier: 'moderate',
          isUnattended: false,
        }
      case 'auto':
        return {
          icon: 'ShieldAlert',
          colorTier: 'moderate',
          permissionTier: 'dangerous',
          isUnattended: false,
        }
      case 'full-access':
        return {
          icon: 'ShieldOff',
          colorTier: 'dangerous',
          permissionTier: 'dangerous',
          isUnattended: true,
        }
    }
  }

  if (isCodex) {
    switch (key) {
      case 'read-only':
        return { icon: 'Shield', colorTier: 'safe', permissionTier: 'safe', isUnattended: false }
      case 'auto':
        return {
          icon: 'Shield',
          colorTier: 'moderate',
          permissionTier: 'moderate',
          isUnattended: false,
        }
      case 'auto-review':
        return {
          icon: 'ShieldCheck',
          colorTier: 'moderate',
          permissionTier: 'moderate',
          isUnattended: false,
        }
      case 'full-access':
        return {
          icon: 'ShieldOff',
          colorTier: 'dangerous',
          permissionTier: 'dangerous',
          isUnattended: true,
        }
    }
  }

  switch (key) {
    case 'plan':
    case 'planning':
    case 'architect':
      return {
        icon: 'ShieldEllipsis',
        colorTier: 'planning',
        permissionTier: 'planning',
        isUnattended: false,
      }
    case 'read-only':
    case 'readonly':
    case 'default':
    case 'ask':
    case 'strict':
      return { icon: 'Shield', colorTier: 'safe', permissionTier: 'safe', isUnattended: false }
    case 'accept-edits':
    case 'accept-file-edits':
      return {
        icon: 'ShieldPlus',
        colorTier: 'moderate',
        permissionTier: 'moderate',
        isUnattended: false,
      }
    case 'auto-review':
    case 'auto':
    case 'smart-approve':
      return {
        icon: 'ShieldCheck',
        colorTier: 'moderate',
        permissionTier: 'moderate',
        isUnattended: false,
      }
    case 'build':
    case 'agent':
    case 'code':
    case 'edit':
    case 'balanced':
      return {
        icon: 'Shield',
        colorTier: 'moderate',
        permissionTier: 'moderate',
        isUnattended: false,
      }
    case 'full-access':
    case 'bypass-permissions':
    case 'bypass':
    case 'allow-all':
    case 'yolo':
    case 'danger-full-access':
    case 'unattended':
      return {
        icon: 'ShieldOff',
        colorTier: 'dangerous',
        permissionTier: 'dangerous',
        isUnattended: true,
      }
    default:
      return {
        icon: 'Shield',
        colorTier: 'moderate',
        permissionTier: 'moderate',
        isUnattended: false,
      }
  }
}

export function enrichProviderModeOption(
  mode: ProviderModeOption,
  runtimeHint?: string
): ProviderModeOption {
  const inferred = inferModeMetadata(mode.id, runtimeHint)
  return {
    ...mode,
    label: formatAgentModeLabel(mode),
    icon: mode.icon ?? inferred.icon,
    colorTier: mode.colorTier ?? inferred.colorTier,
    permissionTier: mode.permissionTier ?? inferred.permissionTier,
    isUnattended: mode.isUnattended ?? inferred.isUnattended,
  }
}

export function resolveNextModeId(
  modes: readonly { id: string }[],
  currentModeId: string | null | undefined
): string | null {
  if (modes.length < 2) return null
  const idx = currentModeId ? modes.findIndex((m) => m.id === currentModeId) : -1
  if (idx < 0) return modes[0].id
  return modes[(idx + 1) % modes.length].id
}

export interface ProviderReasoningSnapshot {
  options: ReasoningOptionItem[]
  current?: string
}

export interface ProviderModelsResponse {
  models: ProviderModelOption[]
  source: 'endpoint' | 'acp' | 'catalog'
  currentModel?: string
  modes?: ProviderModeOption[]
  currentMode?: string
  reasoningOptions?: ReasoningOptionItem[]
  currentReasoning?: string
  reasoningByModel?: Record<string, ProviderReasoningSnapshot>
  cached?: boolean
  updatedAt?: number
  error?: string
}

export function resolveReasoningForModel(
  discovery: ProviderModelsResponse | null | undefined,
  modelId?: string
): { options: ReasoningOptionItem[]; current?: string } {
  if (!discovery) return { options: [] }
  const cleanModel = modelId && modelId !== 'default' ? modelId.trim() : undefined
  if (
    cleanModel &&
    discovery.reasoningByModel &&
    Object.prototype.hasOwnProperty.call(discovery.reasoningByModel, cleanModel)
  ) {
    const snap = discovery.reasoningByModel[cleanModel]
    return {
      options: Array.isArray(snap?.options) ? snap.options : [],
      ...(snap?.current !== undefined ? { current: snap.current } : {}),
    }
  }
  if (
    cleanModel &&
    discovery.source !== 'acp' &&
    discovery.reasoningByModel &&
    Object.keys(discovery.reasoningByModel).length > 0
  ) {
    return { options: [] }
  }
  return {
    options: Array.isArray(discovery.reasoningOptions) ? discovery.reasoningOptions : [],
    ...(discovery.currentReasoning !== undefined ? { current: discovery.currentReasoning } : {}),
  }
}

/**
 * 将 ACP 不透明模型 ID（例如 dsh 的 `["provider","model"]` JSON 元组）格式化为可读展示文本。
 */
export function formatAcpModelDisplay(modelId: string, modelLabel?: string): string {
  const cleanLabel = modelLabel?.trim()
  if (cleanLabel && cleanLabel !== modelId) return cleanLabel
  const raw = modelId.trim()
  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed: unknown = JSON.parse(raw)
      if (
        Array.isArray(parsed) &&
        parsed.length === 2 &&
        typeof parsed[0] === 'string' &&
        typeof parsed[1] === 'string' &&
        parsed[0].trim() &&
        parsed[1].trim()
      ) {
        return `${parsed[0].trim()}/${parsed[1].trim()}`
      }
    } catch {
      // 非 JSON 元组，按原样回退
    }
  }
  return modelId
}

/**
 * 格式化下拉菜单中的模型选项文案，避免直接暴露原始 JSON 元组。
 */
export function formatModelOptionLabel(opt: ProviderModelOption): string {
  const prettyId = formatAcpModelDisplay(opt.id)
  const cleanLabel = opt.label?.trim()
  if (cleanLabel && cleanLabel !== prettyId && cleanLabel !== opt.id) {
    return `${cleanLabel} (${prettyId})`
  }
  return cleanLabel || prettyId
}

export interface AgentRoleBinding {
  providerId: string
  providerKind: 'llm' | 'acp'
  modelId: string
  /**
   * 该角色的思考强度：`REASONING_EFFORT_OPTIONS` 的 id 或由 ACP 代理报告的选项 id。
   * 未设置 / `'default'` 表示“跟随模型默认”。
   */
  reasoningEffort?: string
  /**
   * 关联的路由 Agent ID。
   * 缺省（undefined）表示在启用 AgentRouterService 时使用默认路由 `router-search-default`；
   * 设为空字符串 `''` 表示显式禁用路由（直连模型）。
   */
  routerId?: string
}

export interface SubagentProfile {
  id: string
  name: string
  /** 用途描述：供路由 Agent 依据任务场景匹配最合适的子智能体 */
  description: string
  providerKind: 'llm' | 'acp'
  providerId: string
  modelId: string
  reasoningEffort?: string
  enabled?: boolean
}

export interface AgentRolesConfig {
  searchAgent?: AgentRoleBinding
  subagents?: SubagentProfile[]
}

export const BUILTIN_ACP_AGENT_IDS = ['opencode', 'agy', 'dsh', 'codex'] as const

export const AGENT_TOOL_GROUP_IDS = [
  'desktop',
  'widgets',
  'memory',
  'orchestration',
  'plugins',
  'externalMcp',
] as const

export type AgentToolGroupId = (typeof AGENT_TOOL_GROUP_IDS)[number]

export function classifyToolGroup(tool: {
  name: string
  source: 'builtin' | 'plugin' | 'mcp'
}): AgentToolGroupId {
  if (tool.source === 'plugin') return 'plugins'
  if (tool.source === 'mcp') return 'externalMcp'
  if (tool.name.startsWith('widget.') || tool.name === 'plugin.destroy') return 'widgets'
  if (tool.name.startsWith('memory.')) return 'memory'
  if (tool.name.startsWith('router.') || tool.name === 'session.report_to_router') {
    return 'orchestration'
  }
  return 'desktop'
}

export interface AgentRuntimeToolOverride {
  enabled?: boolean
  disabledTools?: string[]
}

export interface AgentToolsPolicyConfig {
  enabled: boolean
  groups: Record<AgentToolGroupId, boolean>
  perRuntime?: Record<string, AgentRuntimeToolOverride>
}

export const DEFAULT_AGENT_TOOLS_POLICY: AgentToolsPolicyConfig = {
  enabled: true,
  groups: {
    desktop: true,
    widgets: true,
    memory: true,
    orchestration: true,
    plugins: true,
    externalMcp: true,
  },
  perRuntime: {},
}

export type ExternalMcpAccessPreset = 'read' | 'orchestrate' | 'full'

export type ExternalMcpPermission =
  | 'desktop.read'
  | 'desktop.write'
  | 'widgets.manage'
  | 'workspace.read'
  | 'workspace.write'
  | 'config.manage'

export const EXTERNAL_MCP_PRESET_PERMISSIONS: Record<
  ExternalMcpAccessPreset,
  readonly ExternalMcpPermission[]
> = {
  read: ['desktop.read', 'workspace.read'],
  orchestrate: ['desktop.read', 'desktop.write', 'workspace.read', 'workspace.write'],
  full: [
    'desktop.read',
    'desktop.write',
    'widgets.manage',
    'workspace.read',
    'workspace.write',
    'config.manage',
  ],
}

export interface ExternalMcpServerConfig {
  enabled: boolean
  host: string
  port: number
  requireAuth: boolean
  defaultPreset: ExternalMcpAccessPreset
}

export const DEFAULT_EXTERNAL_MCP_SERVER_CONFIG: ExternalMcpServerConfig = {
  enabled: false,
  host: '127.0.0.1',
  port: 19380,
  requireAuth: true,
  defaultPreset: 'read',
}

export interface ExternalMcpTokenMeta {
  id: string
  name: string
  prefix: string
  preset: ExternalMcpAccessPreset
  permissions: ExternalMcpPermission[]
  createdAt: number
  lastUsedAt?: number
}

export interface ExternalMcpServerStatus {
  enabled: boolean
  running: boolean
  host: string
  port: number
  url?: string
  requireAuth: boolean
  defaultPreset: ExternalMcpAccessPreset
  tokenCount: number
  lastError?: string
}

export interface ProviderQuotaConfig {
  dailyTokenLimit?: number
  monthlyTokenLimit?: number
}

export interface AgentUsageSnapshot {
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  totalTokens?: number
  contextUsedTokens?: number
  contextMaxTokens?: number
  costUsd?: number
  updatedAt?: number
}

export interface SessionUsageSummary {
  sessionId: string
  sessionTitle?: string
  runtimeId: string
  providerKind: 'llm' | 'acp'
  providerId: string
  providerLabel?: string
  model?: string
  turnCount: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  totalTokens: number
  contextUsedTokens?: number
  contextMaxTokens?: number
  costUsd: number
  updatedAt: number
}

export interface ProviderUsageSummary {
  providerKey: string
  providerKind: 'llm' | 'acp'
  providerId: string
  providerLabel?: string
  turnCount: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  totalTokens: number
  todayTokens: number
  monthTokens: number
  costUsd: number
  models: string[]
  quota?: ProviderQuotaConfig
  updatedAt: number
}

export interface UsageOverviewSnapshot {
  totals: {
    sessionCount: number
    turnCount: number
    inputTokens: number
    outputTokens: number
    cachedInputTokens: number
    totalTokens: number
    costUsd: number
  }
  providers: ProviderUsageSummary[]
  sessions: SessionUsageSummary[]
  updatedAt: number
}

export interface QuotaBucketItem {
  id: string
  label: string
  group?: string
  window?: string
  remainingPercent?: number
  remainingText?: string
  description?: string
  resetAt?: string
}

export interface ProviderRemainingQuota {
  providerKey: string
  providerKind: 'llm' | 'acp'
  providerId: string
  providerLabel: string
  status: 'ok' | 'error' | 'unsupported'
  planType?: string
  summary?: string
  buckets: QuotaBucketItem[]
  balances?: Array<{
    currency: string
    total: string
    granted?: string
    toppedUp?: string
  }>
  error?: string
  queriedAt: number
}

export interface RemainingQuotasSnapshot {
  items: ProviderRemainingQuota[]
  queriedAt: number | null
  cached: boolean
}

export interface GetRemainingQuotasOptions {
  refresh?: boolean
  cacheOnly?: boolean
  providerKey?: string
}

export interface QuotaResetCountdown {
  resetAtMs: number
  remainingMs: number
  expired: boolean
  durationText: string
}

/**
 * 计算额度窗口重置倒计时。非法或空时间戳返回 `null`，已过期的重置时间返回 `expired: true`。
 */
export function computeQuotaResetCountdown(
  resetAt: string | undefined,
  nowMs: number = Date.now(),
  locale: 'zh' | 'en' = 'zh'
): QuotaResetCountdown | null {
  if (!resetAt || typeof resetAt !== 'string') return null
  const resetAtMs = Date.parse(resetAt.trim())
  if (!Number.isFinite(resetAtMs)) return null
  const diffMs = resetAtMs - nowMs
  if (diffMs <= 0) {
    return {
      resetAtMs,
      remainingMs: 0,
      expired: true,
      durationText: '',
    }
  }
  const totalSec = Math.ceil(diffMs / 1000)
  const days = Math.floor(totalSec / 86_400)
  const hours = Math.floor((totalSec % 86_400) / 3_600)
  const minutes = Math.floor((totalSec % 3_600) / 60)
  const seconds = totalSec % 60

  let durationText: string
  if (locale === 'en') {
    if (days > 0) {
      durationText = `${days}d${hours > 0 ? ` ${hours}h` : ''}`
    } else if (hours > 0) {
      durationText = `${hours}h${minutes > 0 ? ` ${minutes}m` : ''}`
    } else if (minutes > 0) {
      durationText = `${minutes}m${seconds > 0 ? ` ${seconds}s` : ''}`
    } else {
      durationText = `${seconds}s`
    }
  } else {
    if (days > 0) {
      durationText = `${days}天${hours > 0 ? `${hours}小时` : ''}`
    } else if (hours > 0) {
      durationText = `${hours}小时${minutes > 0 ? `${minutes}分` : ''}`
    } else if (minutes > 0) {
      durationText = `${minutes}分${seconds > 0 ? `${seconds}秒` : ''}`
    } else {
      durationText = `${seconds}秒`
    }
  }

  return {
    resetAtMs,
    remainingMs: diffMs,
    expired: false,
    durationText,
  }
}

/**
 * 依据各额度桶的剩余重置时间选择 UI 倒计时刷新周期：
 * 1 小时内每秒刷新一次，1 小时以上每 30 秒刷新一次，无未来重置时间时返回 `null`。
 */
export function getQuotaCountdownTickMs(
  buckets: readonly Pick<QuotaBucketItem, 'resetAt'>[],
  nowMs: number = Date.now()
): number | null {
  let hasFuture = false
  for (const b of buckets) {
    if (!b?.resetAt || typeof b.resetAt !== 'string') continue
    const resetAtMs = Date.parse(b.resetAt.trim())
    if (!Number.isFinite(resetAtMs)) continue
    const remainingMs = resetAtMs - nowMs
    if (remainingMs <= 0) continue
    hasFuture = true
    if (remainingMs < 3_600_000) return 1_000
  }
  return hasFuture ? 30_000 : null
}

export interface LastComposerSelection {
  providerKind: 'llm' | 'acp'
  providerId: string
  modelId: string
  reasoningEffort?: string
  modeId?: string
  sessionId?: string
  updatedAt?: number
}

/**
 * 依据模型 ID 估算默认上下文窗口大小（Token 数），用于尚未上报窗口上限的内置 LLM 运行时。
 */
export function estimateModelContextWindow(modelId?: string): number {
  const lower = (modelId ?? '').trim().toLowerCase()
  if (!lower) return 128_000
  if (lower.includes('gemini')) return 1_000_000
  if (lower.includes('claude')) return 200_000
  if (lower.includes('gpt-5')) return 400_000
  if (
    lower.includes('deepseek') ||
    lower.includes('qwen') ||
    lower.includes('minimax') ||
    lower.includes('gpt-4o') ||
    /\bo[34]\b/.test(lower)
  ) {
    return 128_000
  }
  return 128_000
}

export interface AgentSlashCommand {
  name: string
  aliases?: string[]
  description: string
  argumentHint?: string
  source: 'client' | 'provider'
  kind?: 'command' | 'skill'
  execution?: 'immediate' | 'insert' | 'send'
}

export type AgentFileSuggestionKind = 'file' | 'directory'

export interface AgentFileSuggestionEntry {
  path: string
  kind: AgentFileSuggestionKind
}

export interface AgentFileSuggestionsRequest {
  query: string
  cwd?: string
  sessionId?: string
  limit?: number
  includeFiles?: boolean
  includeDirectories?: boolean
}

export interface AgentFileSuggestionsResponse {
  entries: AgentFileSuggestionEntry[]
  rootPath: string
  pathFormat: 'relative' | 'absolute'
  error?: string
}

export interface AgentConfig {
  defaultRuntime: string
  defaultReasoningEffort?: string
  defaultModeByRuntime?: Record<string, string>
  lastComposerSelection?: LastComposerSelection
  maxSteps: number
  approvalPolicy: AgentApprovalPolicy
  memoryEnabled: boolean
  contextBudgetChars: number
  toolOutputMaxBytes: number
  mcpServers: Record<string, AgentMcpServerConfig>
  externalRuntimes: Record<string, AgentExternalRuntimeConfig>
  agents: AgentRolesConfig
  tools: AgentToolsPolicyConfig
  externalMcpServer: ExternalMcpServerConfig
  quotas?: Record<string, ProviderQuotaConfig>
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  defaultRuntime: 'builtin',
  defaultReasoningEffort: 'default',
  defaultModeByRuntime: {},
  maxSteps: 12,
  approvalPolicy: 'balanced',
  memoryEnabled: true,
  contextBudgetChars: 48000,
  toolOutputMaxBytes: 16384,
  mcpServers: {},
  externalRuntimes: {
    opencode: {
      enabled: false,
      protocol: 'acp',
      label: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
    },
    agy: {
      enabled: false,
      protocol: 'acp',
      label: 'Antigravity (agy)',
      command: 'agy',
      args: ['acp'],
    },
    dsh: {
      enabled: false,
      protocol: 'acp',
      label: 'DeepSeek Harness (dsh)',
      command: 'dsh',
      args: ['--profile', 'acp'],
    },
    codex: {
      enabled: false,
      protocol: 'codex-app-server',
      label: 'Codex',
      command: 'codex',
      args: ['app-server'],
    },
  },
  agents: {
    searchAgent: {
      providerId: '',
      providerKind: 'llm',
      modelId: '',
    },
    subagents: [],
  },
  tools: {
    enabled: true,
    groups: {
      desktop: true,
      widgets: true,
      memory: true,
      orchestration: true,
      plugins: true,
      externalMcp: true,
    },
    perRuntime: {},
  },
  externalMcpServer: {
    enabled: false,
    host: '127.0.0.1',
    port: 19380,
    requireAuth: true,
    defaultPreset: 'read',
  },
  quotas: {},
}

export interface AgentToolSummary {
  name: string
  source: 'builtin' | 'plugin' | 'mcp'
  description: string
  inputSchema: Record<string, unknown>
  risk: ToolRiskLevel
  visibility?: 'all' | 'worker' | 'router'
  routerScope?: 'all' | 'top-level-only' | 'subrouter-only'
  autoApproveWhenTrusted?: boolean
  timeoutMs?: number
  pluginId?: string
  serverId?: string
}

export interface AgentApprovalRequest {
  approvalId: string
  sessionId: string
  runId: string
  toolCallId: string
  toolName: string
  source: 'builtin' | 'plugin' | 'mcp' | 'acp'
  risk: ToolRiskLevel
  args: unknown
  summary: string
  allowSessionOption: boolean
  createdAt: number
}

export type AgentQuestionValue = string | number | boolean | string[]

export interface AgentQuestionOption {
  value: string
  label: string
  description?: string
}

export interface AgentQuestionField {
  key: string
  /** 可选短标题（如 Codex requestUserInput 的 header，用于多提问页签标签） */
  header?: string
  label: string
  description?: string
  type: 'string' | 'number' | 'boolean' | 'select' | 'multiselect'
  required?: boolean
  defaultValue?: AgentQuestionValue
  options?: AgentQuestionOption[]
  /** 多选允许的最少选择项数 */
  minItems?: number
  /** 多选允许的最多选择项数 */
  maxItems?: number
  /** 是否在单选或多选选项末尾提供「其他」自定义输入选项 */
  allowOther?: boolean
  /** 「其他」选项展示文案（未指定时由 UI 按语言回退为「其他」/「Other」） */
  otherLabel?: string
  /** 「其他」自定义输入框占位提示 */
  otherPlaceholder?: string
  /** 当底层协议将「其他」拆分为独立属性字段时记录其 key（如 ACP `*_other` / `*_custom`） */
  otherKey?: string
  /** 当原枚举选项已包含「other/其他」并折叠进内置「其他」选项时记录其原值 */
  otherOptionValue?: string
}

export const QUESTION_OTHER_OPTION_VALUE = '__superagent_question_other__'

export function getQuestionOtherTextDraftKey(fieldKey: string): string {
  return `__superagent_question_other_text__:${fieldKey}`
}

export function buildDefaultQuestionValues(
  question: Pick<AgentQuestionRequest, 'fields'>
): Record<string, AgentQuestionValue> {
  const init: Record<string, AgentQuestionValue> = {}
  if (!Array.isArray(question?.fields)) return init
  for (const f of question.fields) {
    if (f.type === 'multiselect') {
      const optionValues = new Set((f.options ?? []).map((opt) => opt.value))
      if (Array.isArray(f.defaultValue)) {
        const cleaned = Array.from(
          new Set(
            f.defaultValue
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim())
              .filter((v) => v.length > 0)
          )
        )
        if (f.allowOther) {
          const matched: string[] = []
          let customStr = ''
          for (const v of cleaned) {
            if (optionValues.has(v)) {
              matched.push(v)
            } else if (!customStr) {
              customStr = v
            }
          }
          if (customStr.length > 0) {
            matched.push(QUESTION_OTHER_OPTION_VALUE)
            init[getQuestionOtherTextDraftKey(f.key)] = customStr
          }
          init[f.key] = matched
        } else {
          init[f.key] = cleaned
        }
      } else if (typeof f.defaultValue === 'string' && f.defaultValue.trim().length > 0) {
        const defStr = f.defaultValue.trim()
        if (f.allowOther && !optionValues.has(defStr)) {
          init[f.key] = [QUESTION_OTHER_OPTION_VALUE]
          init[getQuestionOtherTextDraftKey(f.key)] = defStr
        } else {
          init[f.key] = [defStr]
        }
      } else {
        init[f.key] = []
      }
      continue
    }
    if (f.defaultValue !== undefined) {
      if (f.type === 'select' && f.allowOther) {
        const defStr = String(f.defaultValue)
        const matchesOption = (f.options ?? []).some((opt) => opt.value === defStr)
        if (!matchesOption && defStr.length > 0) {
          init[f.key] = QUESTION_OTHER_OPTION_VALUE
          init[getQuestionOtherTextDraftKey(f.key)] = defStr
        } else {
          init[f.key] = f.defaultValue
        }
      } else {
        init[f.key] = f.defaultValue
      }
    } else if (f.type === 'boolean') {
      init[f.key] = false
    } else if (f.type === 'number') {
      init[f.key] = 0
    } else if (f.type === 'select' && f.options?.[0]) {
      init[f.key] = f.options[0].value
    } else if (f.type === 'select' && f.allowOther) {
      init[f.key] = QUESTION_OTHER_OPTION_VALUE
      init[getQuestionOtherTextDraftKey(f.key)] = ''
    } else {
      init[f.key] = ''
    }
  }
  return init
}

export function isQuestionFieldAnswered(
  field: AgentQuestionField,
  value: AgentQuestionValue | undefined,
  allValues?: Record<string, AgentQuestionValue>
): boolean {
  if (field.type === 'boolean') return typeof value === 'boolean'
  if (field.type === 'number') {
    if (typeof value === 'number') return Number.isFinite(value)
    if (typeof value === 'string') {
      const trimmed = value.trim()
      return trimmed.length > 0 && Number.isFinite(Number(trimmed))
    }
    return false
  }
  if (field.type === 'multiselect') {
    if (!Array.isArray(value)) return false
    const otherChecked = Boolean(field.allowOther && value.includes(QUESTION_OTHER_OPTION_VALUE))
    const otherText = otherChecked
      ? String(allValues?.[getQuestionOtherTextDraftKey(field.key)] ?? '').trim()
      : ''
    if (otherChecked && otherText.length === 0) return false
    const presetCount = new Set(
      value.filter(
        (v): v is string =>
          typeof v === 'string' && v.length > 0 && v !== QUESTION_OTHER_OPTION_VALUE
      )
    ).size
    const totalCount = presetCount + (otherChecked && otherText.length > 0 ? 1 : 0)
    const minRequired = typeof field.minItems === 'number' && field.minItems > 0 ? field.minItems : 1
    return totalCount >= minRequired
  }
  if (field.type === 'select') {
    if (typeof value !== 'string' || value.length === 0) return false
    if (field.allowOther && value === QUESTION_OTHER_OPTION_VALUE) {
      const rawOther = allValues?.[getQuestionOtherTextDraftKey(field.key)]
      return typeof rawOther === 'string' && rawOther.trim().length > 0
    }
    return true
  }
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * 判断点击某道题的选项后是否应自动切到下一题：
 * - 仅多题且当前不是最后一题时自动翻页；
 * - 仅单选题（select 的预设选项与 boolean 的是/否）自动翻页；
 * - 点击 select 的「其他」自定义选项（QUESTION_OTHER_OPTION_VALUE）时停留当前页等待输入；
 * - 多选（multiselect）与文本/数字输入不自动翻页。
 */
export function shouldAutoAdvanceQuestionField(
  field: Pick<AgentQuestionField, 'type'>,
  value: AgentQuestionValue,
  activeFieldIndex: number,
  totalFields: number
): boolean {
  if (totalFields <= 1 || activeFieldIndex < 0 || activeFieldIndex >= totalFields - 1) {
    return false
  }
  if (field.type === 'select') {
    return typeof value === 'string' && value !== QUESTION_OTHER_OPTION_VALUE
  }
  if (field.type === 'boolean') {
    return typeof value === 'boolean'
  }
  return false
}

export function findMissingOtherFieldIndex(
  fields: readonly AgentQuestionField[],
  values: Record<string, AgentQuestionValue>
): number {
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]
    const rawVal = values[field.key]
    const isOtherSelected =
      (field.type === 'select' && field.allowOther && rawVal === QUESTION_OTHER_OPTION_VALUE) ||
      (field.type === 'multiselect' &&
        field.allowOther &&
        Array.isArray(rawVal) &&
        rawVal.includes(QUESTION_OTHER_OPTION_VALUE))
    if (isOtherSelected) {
      const rawOther = values[getQuestionOtherTextDraftKey(field.key)]
      if (typeof rawOther !== 'string' || rawOther.trim().length === 0) {
        return i
      }
    }
  }
  return -1
}

export function findInvalidMultiselectFieldIndex(
  fields: readonly AgentQuestionField[],
  values: Record<string, AgentQuestionValue>
): number {
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i]
    if (field.type !== 'multiselect') continue
    const minRequired =
      typeof field.minItems === 'number' && field.minItems > 0
        ? field.minItems
        : field.required
          ? 1
          : 0
    if (minRequired === 0) continue
    const rawVal = values[field.key]
    const rawArr = Array.isArray(rawVal) ? rawVal : []
    const otherChecked = Boolean(field.allowOther && rawArr.includes(QUESTION_OTHER_OPTION_VALUE))
    const otherText = otherChecked
      ? String(values[getQuestionOtherTextDraftKey(field.key)] ?? '').trim()
      : ''
    const presetCount = new Set(
      rawArr.filter(
        (v): v is string =>
          typeof v === 'string' && v.length > 0 && v !== QUESTION_OTHER_OPTION_VALUE
      )
    ).size
    const totalCount = presetCount + (otherChecked && otherText.length > 0 ? 1 : 0)
    if (totalCount < minRequired) {
      return i
    }
  }
  return -1
}

export function normalizeQuestionValuesForSubmit(
  fields: readonly AgentQuestionField[],
  values: Record<string, AgentQuestionValue>
): Record<string, AgentQuestionValue> {
  const normalized: Record<string, AgentQuestionValue> = { ...values }
  for (const field of fields) {
    const otherDraftKey = getQuestionOtherTextDraftKey(field.key)
    const rawOtherText = normalized[otherDraftKey]
    delete normalized[otherDraftKey]

    if (field.type === 'multiselect') {
      const rawVal = normalized[field.key]
      const rawArr = Array.isArray(rawVal)
        ? rawVal.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : typeof rawVal === 'string' && rawVal.length > 0
          ? [rawVal]
          : []
      const hasOther = Boolean(field.allowOther && rawArr.includes(QUESTION_OTHER_OPTION_VALUE))
      const selectedPreset = Array.from(
        new Set(rawArr.filter((v) => v !== QUESTION_OTHER_OPTION_VALUE))
      )
      const customText = typeof rawOtherText === 'string' ? rawOtherText.trim() : ''

      if (field.allowOther) {
        if (field.otherKey) {
          if (hasOther && customText.length > 0) {
            normalized[field.otherKey] = customText
            if (
              field.otherOptionValue !== undefined &&
              !selectedPreset.includes(field.otherOptionValue)
            ) {
              selectedPreset.push(field.otherOptionValue)
            }
            if (selectedPreset.length > 0) {
              normalized[field.key] = selectedPreset
            } else if (field.required) {
              normalized[field.key] = []
            } else {
              delete normalized[field.key]
            }
          } else {
            delete normalized[field.otherKey]
            normalized[field.key] = selectedPreset
          }
        } else {
          normalized[field.key] =
            hasOther && customText.length > 0
              ? Array.from(new Set([...selectedPreset, customText]))
              : selectedPreset
        }
      } else {
        normalized[field.key] = selectedPreset
      }
      continue
    }

    if (field.type === 'select' && field.allowOther) {
      const selected = normalized[field.key]
      if (selected === QUESTION_OTHER_OPTION_VALUE) {
        const customText = typeof rawOtherText === 'string' ? rawOtherText.trim() : ''
        if (field.otherKey) {
          if (field.otherOptionValue !== undefined) {
            normalized[field.key] = field.otherOptionValue
          } else {
            delete normalized[field.key]
          }
          if (customText.length > 0) {
            normalized[field.otherKey] = customText
          } else {
            delete normalized[field.otherKey]
          }
        } else {
          normalized[field.key] = customText
        }
      } else if (
        field.otherKey &&
        typeof selected === 'string' &&
        selected.length > 0 &&
        selected !== field.otherOptionValue
      ) {
        delete normalized[field.otherKey]
      }
      continue
    }

    if (field.type !== 'number') continue
    const raw = normalized[field.key]
    if (typeof raw === 'number' && Number.isFinite(raw)) continue
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Number(raw.trim())
      if (Number.isFinite(parsed)) {
        normalized[field.key] = parsed
        continue
      }
    }
    normalized[field.key] = typeof field.defaultValue === 'number' ? field.defaultValue : 0
  }
  return normalized
}

export interface AgentQuestionRequest {
  questionId: string
  sessionId: string
  runId: string
  runtimeId: string
  message: string
  mode?: 'form' | 'url'
  url?: string
  fields: AgentQuestionField[]
  createdAt: number
}

export interface AgentQuestionResponse {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, AgentQuestionValue>
}

export type ToolCallKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'execute'
  | 'search'
  | 'fetch'
  | 'think'
  | 'todo'
  | 'plan'
  | 'other'

export type AgentToolDetail =
  | {
      type: 'shell'
      command: string
      cwd?: string
      output?: string | null
      exitCode?: number | null
    }
  | {
      type: 'edit'
      filePath?: string
      oldString?: string
      newString?: string
      unifiedDiff?: string
    }
  | {
      type: 'write'
      filePath?: string
      content?: string
    }
  | {
      type: 'read'
      filePath?: string
      content?: string
      offset?: number
      limit?: number
    }
  | {
      type: 'search'
      query?: string
      path?: string
      filePaths?: string[]
      content?: string
      webResults?: Array<{ title: string; url: string }>
    }
  | {
      type: 'fetch'
      url: string
      content?: string
    }
  | {
      type: 'todo'
      todos: Array<{
        content: string
        status: 'pending' | 'in_progress' | 'completed'
        activeForm?: string
      }>
    }
  | {
      type: 'plan'
      title?: string
      steps: Array<{
        title: string
        status: 'pending' | 'in_progress' | 'completed' | 'failed'
        priority?: 'low' | 'medium' | 'high'
      }>
    }

export interface AgentToolCallRecord {
  id: string
  name: string
  source: 'builtin' | 'plugin' | 'mcp' | 'acp'
  risk: ToolRiskLevel
  kind?: ToolCallKind
  title?: string
  summary?: string
  detail?: AgentToolDetail
  locations?: Array<{ path?: string }>
  args: unknown
  status: 'pending' | 'waiting-approval' | 'running' | 'ok' | 'error' | 'denied' | 'cancelled'
  result?: unknown
  error?: string
  truncated?: boolean
  durationMs?: number
  progressMessages?: string[]
  detailDeferred?: boolean
}

export interface AgentSessionViewCursor {
  updatedAt: number
  rawMessageCount: number
  lastRawMessageId: string | null
  unread: boolean
  title: string
  tabLabel?: string
  groupId?: string
  groupTitle?: string
  tabOrder?: number
  archived?: boolean
  tabArchived?: boolean
  pinned: boolean
  modeId?: string
  modelId?: string
  providerKind?: 'llm' | 'acp'
  providerId?: string
  reasoningEffort?: string
  workspaceId?: string
}

export interface AgentSessionViewOptions {
  cursor?: AgentSessionViewCursor
  /** Return at most the latest N conversation entries (turns/summaries/errors) on clean entry boundaries. */
  limitEntries?: number
  /** When restoring a previously scrolled mid-chat anchor, include entries starting slightly before this entry ID. */
  anchorEntryId?: string
}

export interface AgentSessionViewPagination {
  totalEntryCount: number
  loadedEntryCount: number
  olderEntryCount: number
  hasOlder: boolean
  oldestMessageId: string | null
}

export interface AgentSessionOlderMessagesOptions {
  beforeMessageId: string
  limitEntries?: number
}

export interface AgentSessionOlderMessagesResult {
  messages: AgentSessionMessage[]
  loadedEntryCount: number
  olderEntryCount: number
  hasOlder: boolean
  oldestMessageId: string | null
  totalEntryCount: number
}

export interface AgentSessionViewResult {
  unchanged: boolean
  cursor: AgentSessionViewCursor
  detail?: AgentSessionDetail
  pagination?: AgentSessionViewPagination
}

export interface AgentToolCallDetailPayload {
  id: string
  args: unknown
  result?: unknown
  detail?: AgentToolDetail
  error?: string
  truncated?: boolean
  progressMessages?: string[]
}

export type AgentMessageBlock =
  | { kind: 'thought'; id: string; text: string }
  | { kind: 'tool-call'; toolCall: AgentToolCallRecord }
  | { kind: 'text'; id: string; text: string }

export const MAX_ACTIVE_AGENTS_PER_SESSION = 12
export const MAX_TOTAL_AGENTS_PER_SESSION = 36

export const DEFAULT_SESSION_PLACEHOLDER_TITLES: ReadonlySet<string> = new Set([
  '',
  '新对话',
  'New Chat',
])

export function isDefaultSessionTitle(title?: string | null): boolean {
  return DEFAULT_SESSION_PLACEHOLDER_TITLES.has((title ?? '').trim())
}

export interface AgentSessionMessageSeedMeta {
  fromSessionId: string
  trustLevel?: 'trusted-user' | 'untrusted-trigger'
  syncedToExternal?: boolean
}

export const AGENT_IMAGE_ALLOWED_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

export type AgentImageMimeType = (typeof AGENT_IMAGE_ALLOWED_MIME_TYPES)[number]

export const AGENT_IMAGE_MAX_COUNT_PER_MESSAGE = 6
export const AGENT_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const AGENT_IMAGE_MAX_TOTAL_BYTES = 24 * 1024 * 1024

export interface AgentImageAttachmentInput {
  kind: 'image'
  id?: string
  name: string
  mimeType: AgentImageMimeType
  dataBase64: string
  width?: number
  height?: number
}

export type AgentAttachmentInput = AgentImageAttachmentInput

export interface AgentImageAttachment {
  id: string
  kind: 'image'
  name: string
  mimeType: AgentImageMimeType
  sizeBytes: number
  width?: number
  height?: number
  relativePath: string
}

export type AgentSessionAttachment = AgentImageAttachment

export interface AgentResolvedImageAttachment extends AgentImageAttachment {
  absolutePath: string
  dataBase64: string
}

export interface AgentImageAttachmentData {
  dataUrl: string
  mimeType: AgentImageMimeType
  sizeBytes: number
  width?: number
  height?: number
  name: string
}

export interface AgentSessionMessage {
  id: string
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  reasoning?: string
  kind?: 'message' | 'summary' | 'error'
  fallbackRuntimeId?: string
  toolCalls?: AgentToolCallRecord[]
  blocks?: AgentMessageBlock[]
  attachments?: AgentSessionAttachment[]
  toolCallId?: string
  toolName?: string
  runtimeId?: string
  model?: string
  createdAt: number
  /** 当 `kind: 'summary'` 时，表示此检查点所覆盖的 `session.messages` 结束索引（含）。 */
  summarizedThroughIndex?: number
  /** 仅初始种子检查点消息携带（kind: 'summary'），标记来源与外部运行时同步状态 */
  seedMeta?: AgentSessionMessageSeedMeta
  /** 可选消息级信任等级（用于不可信来源污点持久化与 Relay 传播） */
  trustLevel?: 'trusted-user' | 'untrusted-trigger'
  provenance?: AgentMessageProvenance
}

export function isSessionUntrustedTainted(
  messages?: readonly Pick<AgentSessionMessage, 'trustLevel' | 'provenance' | 'seedMeta'>[] | null
): boolean {
  if (!messages || messages.length === 0) return false
  return messages.some(
    (m) =>
      m.trustLevel === 'untrusted-trigger' ||
      m.provenance?.senderKind === 'trigger' ||
      m.seedMeta?.trustLevel === 'untrusted-trigger'
  )
}

export interface AgentQueuedPromptItem {
  runId: string
  sessionId: string
  runtimeId: string
  prompt: string
  attachments?: AgentSessionAttachment[]
  createdAt: number
}

export interface AgentActiveRunSnapshot {
  runId: string
  sessionId: string
  runtimeId: string
  startedAt: number
  status: AgentRunStatus
  blocks: AgentMessageBlock[]
}

export interface AgentApprovalRecord {
  approvalId: string
  toolName: string
  source: 'builtin' | 'plugin' | 'mcp' | 'acp'
  risk: ToolRiskLevel
  argsSummary: string
  decision: AgentApprovalDecision | 'cancelled'
  ts: number
}

export const DEFAULT_WORKSPACE_ID = 'ws-default'
export const DEFAULT_WORKSPACE_DIR_NAME = 'workspace'

export interface AgentWorkspace {
  id: string
  name: string
  rootPath?: string
  color?: string
  defaultRuntimeId?: string
  defaultModelId?: string
  collapsed?: boolean
  sortOrder?: number
  tags?: string[]
  description?: string
  ownerRouterId?: string
  /** 是否为宿主内置默认工作区（锚定在 userdata/workspace，不可删除） */
  isDefault?: boolean
  createdAt: number
  updatedAt: number
}

export function isDefaultWorkspace(
  ws?: Pick<AgentWorkspace, 'id' | 'isDefault'> | null
): boolean {
  return Boolean(ws && (ws.isDefault || ws.id === DEFAULT_WORKSPACE_ID))
}

export interface AgentSessionMeta {
  id: string
  title: string
  pinned: boolean
  archived?: boolean
  archivedAt?: number
  runtimeId: string
  workspaceId?: string
  unread?: boolean
  sessionKind?: 'worker' | 'router'
  routerId?: string
  parentRouterId?: string
  subagentId?: string
  subagentName?: string
  providerKind?: 'llm' | 'acp'
  providerId?: string
  modelId?: string
  reasoningEffort?: string
  modeId?: string
  /** 标记用户在路由会话内显式切换过运行目标，后续轮次/搜索入口/触发器将保留该选择，直到在设置中更新路由配置时重置 */
  routerTargetOverridden?: boolean
  tags?: string[]
  /** 多 Agent 会话组 ID（形如 `grp-...`）；尚未添加过第 2 个 Agent 的单会话可为 undefined */
  groupId?: string
  /** 会话组统一标题（侧栏与顶栏展示，同步至组内所有成员） */
  groupTitle?: string
  /** 活跃页签排序序号（0-based，连续紧缩；决定横向顺序与 Alt+1..9 映射） */
  tabOrder?: number
  /** 页签显示名（未显式设置时按 subagentName / 模型短名派生） */
  tabLabel?: string
  /** 标记页签名称是否由用户手动重命名（手动重命名优先于用户输入自动标题） */
  tabLabelCustom?: boolean
  /** 该页签内用户输入的首条消息文本（单行规范化并在超长时截断，用于 Agent 页签标题） */
  firstUserPrompt?: string
  /** 页签级归档标记（关闭单页签置为 true；与整会话 archived 严格区分） */
  tabArchived?: boolean
  /** 页签归档时间戳 */
  tabArchivedAt?: number
  /** 当前会话打开的动态分栏数量（仅存轻量计数，正文与图片独立存盘于 userdata/agent/panes/） */
  openPaneCount?: number
  createdAt: number
  updatedAt: number
  messageCount: number
  lastPreview?: string
}

/** 供前端侧栏、页签栏、Ctrl+Tab 切换器及路由工具复用的只读聚合视图 */
export interface AgentSessionGroupSummary {
  groupId: string
  title: string
  workspaceId?: string
  pinned: boolean
  archived: boolean
  archivedAt?: number
  updatedAt: number
  /** 按 tabOrder 升序排列的活跃页签 */
  activeTabs: AgentSessionMeta[]
  /** 按 tabArchivedAt 降序排列的已归档页签 */
  archivedTabs: AgentSessionMeta[]
}

export type SessionGroupErrorCode =
  | 'NOT_FOUND'
  | 'OUT_OF_SCOPE'
  | 'ROUTER_SESSION_FORBIDDEN'
  | 'LAST_ACTIVE_TAB_FORBIDDEN'
  | 'MAX_ACTIVE_TABS_REACHED'
  | 'MAX_TOTAL_TABS_REACHED'
  | 'AGENT_TAB_BUSY'
  | 'AGENT_TAB_ARCHIVED'
  | 'SELF_RELAY_FORBIDDEN'
  | 'INVALID_TAB_ORDER'
  | 'INVALID_INPUT'

export type AgentSessionsUpdatedReason =
  | 'created'
  | 'updated'
  | 'tab-added'
  | 'tab-archived'
  | 'tab-restored'
  | 'tab-reordered'
  | 'tab-replaced'
  | 'unread-changed'
  | 'group-archived'
  | 'group-deleted'

export interface AgentSessionsUpdatedEvent {
  reason: AgentSessionsUpdatedReason
  groupId?: string
  sessionId?: string
  ts: number
}

export type SessionGroupAgentSpec = z.infer<typeof SessionGroupAgentSpecSchema>

export type CreateSessionGroupInput = z.infer<typeof CreateSessionGroupInputSchema>

export interface AddAgentToSessionOptions {
  runtimeId?: string
  providerKind?: 'llm' | 'acp'
  providerId?: string
  modelId?: string
  reasoningEffort?: string
  modeId?: string
  subagentId?: string
  subagentName?: string
  parentRouterId?: string
  tabLabel?: string
  seedFromSessionId?: string
  insertAtOrder?: number
  tags?: string[]
}

export interface AddAgentToSessionResult {
  ok: boolean
  groupId?: string
  session?: AgentSessionDetail
  tabs?: AgentSessionMeta[]
  errorCode?: SessionGroupErrorCode
  error?: string
}

export interface CreateSessionGroupOptions {
  title?: string
  workspaceId?: string
  tags?: string[]
  parentRouterId?: string
  agents: Array<{
    runtimeId?: string
    providerKind?: 'llm' | 'acp'
    providerId?: string
    modelId?: string
    reasoningEffort?: string
    modeId?: string
    subagentId?: string
    subagentName?: string
    tabLabel?: string
    seedFromSessionId?: string
    parentRouterId?: string
    tags?: string[]
  }>
}

export interface CreateSessionGroupResult {
  ok: boolean
  groupId?: string
  group?: AgentSessionGroupSummary
  sessions?: AgentSessionDetail[]
  errorCode?: SessionGroupErrorCode
  error?: string
}

export interface ArchiveAgentTabResult {
  ok: boolean
  groupId?: string
  archivedSession?: AgentSessionMeta
  nextActiveSessionId?: string
  errorCode?: SessionGroupErrorCode
  error?: string
}

export interface RestoreAgentTabResult {
  ok: boolean
  groupId?: string
  session?: AgentSessionMeta
  errorCode?: SessionGroupErrorCode
  error?: string
}

export interface ReplaceAgentTabResult {
  ok: boolean
  groupId?: string
  session?: AgentSessionDetail
  archivedSession?: AgentSessionMeta
  errorCode?: SessionGroupErrorCode
  error?: string
}

export interface DeleteSessionGroupResult {
  ok: boolean
  groupId?: string
  deletedSessionIds: string[]
  errorCode?: SessionGroupErrorCode
  error?: string
}

export interface AgentTurnActionsAvailability {
  canFork: boolean
  forkCursorId?: string
  canRewind: boolean
  rewindCursorId?: string
}

export interface AgentSessionActionsState {
  sessionId: string
  runtimeId: string
  supportsFork: boolean
  supportsRewind: boolean
  turns: Record<string, AgentTurnActionsAvailability>
}

export interface ForkSessionTurnResult {
  ok: boolean
  groupId?: string
  session?: AgentSessionDetail
  tabs?: AgentSessionMeta[]
  errorCode?: SessionGroupErrorCode | 'UNSUPPORTED' | 'SESSION_UNAVAILABLE'
  error?: string
}

export interface RegenerateSessionTurnResult {
  ok: boolean
  sessionId?: string
  runId?: string
  errorCode?: SessionGroupErrorCode | 'UNSUPPORTED' | 'SESSION_UNAVAILABLE'
  error?: string
}

export interface AgentSessionMemorySnapshot {
  lines: string[]
  maxLines: number
  injectedAt: number
}

export interface AgentSessionDetail extends AgentSessionMeta {
  messages: AgentSessionMessage[]
  approvals: AgentApprovalRecord[]
  injectedMemorySnapshot?: AgentSessionMemorySnapshot
  lastDistilledMessageId?: string
  lastDistilledAt?: number
  acpSessionId?: string
  acpSessionCwd?: string
  acpSessionRuntimeId?: string
}

export const MAX_MEMORY_LINES = 20
export const MAX_MEMORY_LINE_CHARS = 180

export function normalizeMemoryLine(raw: string, maxChars = MAX_MEMORY_LINE_CHARS): string {
  const collapsed = String(raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^(?:[-*•·]\s*|\d+(?:[.)]\s+|、\s*))/, '')
    .trim()
  if (!collapsed) return ''
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars - 1)}…` : collapsed
}

export interface AgentMemoryEntry {
  id: string
  text: string
  tags: string[]
  sourceSessionId?: string
  createdAt: number
  updatedAt: number
}

export interface McpServerHealth {
  serverId: string
  transport: 'stdio' | 'streamable-http'
  enabled: boolean
  status: 'disabled' | 'connecting' | 'connected' | 'error' | 'stopped'
  toolCount: number
  latencyMs?: number
  lastError?: string
  pid?: number
  updatedAt: number
}

export interface AgentRuntimeInfo {
  id: string
  label: string
  kind: 'builtin' | 'external'
  available: boolean
  enabled: boolean
  reason?: string
}

export interface AgentStatusSummary {
  runningCount: number
  waitingApprovalCount: number
  activeRuns: Array<{
    runId: string
    sessionId: string
    runtimeId: string
    status: AgentRunStatus
    step: number
    startedAt: number
  }>
}

export type AgentSettingsTab =
  | 'appearance'
  | 'providers'
  | 'agents'
  | 'policy'
  | 'usage'
  | 'deck'
  | 'remote'
  | 'voice'

export interface LauncherOverlayContext {
  initialQuery?: string
  skipAutoListen?: boolean
  nonce?: number
}

export interface AgentOverlayContext {
  targetPluginId?: string
  action?: 'modify' | 'repair'
  errorMessage?: string
  initialPrompt?: string
  autoSend?: boolean
  initialTab?: 'chat' | 'memory' | 'settings'
  initialSettingsTab?: AgentSettingsTab
  workspaceId?: string
  focusSessionId?: string
  focusRouterId?: string
  role?: 'default' | 'search'
  /** 单调递增请求序号，确保常驻智体主页重复接收相同动作（如二次打开设置/魔改）时不被幂等去重吞没。 */
  nonce?: number
}

export type OverlayViewContext = AgentOverlayContext | LauncherOverlayContext

export type AgentEvent =
  | {
      type: 'run-start'
      sessionId: string
      runId: string
      runtimeId: string
      userMessage?: AgentSessionMessage
      ts: number
    }
  | { type: 'text-delta'; sessionId: string; runId: string; delta: string; ts: number }
  | { type: 'reasoning-delta'; sessionId: string; runId: string; delta: string; ts: number }
  | {
      type: 'tool-call'
      sessionId: string
      runId: string
      step: number
      toolCall: AgentToolCallRecord
      ts: number
    }
  | {
      type: 'approval-required'
      sessionId: string
      runId: string
      approval: AgentApprovalRequest
      ts: number
    }
  | {
      type: 'approval-resolved'
      sessionId: string
      runId: string
      approvalId: string
      decision: AgentApprovalDecision | 'cancelled'
      ts: number
    }
  | {
      type: 'tool-progress'
      sessionId: string
      runId: string
      toolCallId: string
      toolName: string
      message: string
      ts: number
    }
  | {
      type: 'tool-result'
      sessionId: string
      runId: string
      step: number
      toolCallId: string
      toolName: string
      ok: boolean
      result?: unknown
      error?: string
      detail?: AgentToolDetail
      truncated?: boolean
      durationMs: number
      ts: number
    }
  | {
      type: 'question-required'
      sessionId: string
      runId: string
      question: AgentQuestionRequest
      ts: number
    }
  | {
      type: 'question-resolved'
      sessionId: string
      runId: string
      questionId: string
      action: AgentQuestionResponse['action']
      ts: number
    }
  | {
      type: 'usage-updated'
      sessionId: string
      runId: string
      runtimeId: string
      providerId?: string
      model?: string
      usage: AgentUsageSnapshot
      ts: number
    }
  | {
      type: 'commands-updated'
      sessionId: string
      runId: string
      runtimeId: string
      commands: AgentSlashCommand[]
      ts: number
    }
  | {
      type: 'mode-updated'
      sessionId: string
      runId?: string
      runtimeId: string
      currentMode: string
      modes?: ProviderModeOption[]
      ts: number
    }
  | { type: 'step-done'; sessionId: string; runId: string; step: number; finishReason?: string; ts: number }
  | {
      type: 'run-done'
      sessionId: string
      runId: string
      runtimeId: string
      finalText: string
      steps: number
      ts: number
    }
  | {
      type: 'run-error'
      sessionId: string
      runId: string
      runtimeId: string
      error: string
      fallbackRuntimeId?: string
      ts: number
    }
  | { type: 'run-cancelled'; sessionId: string; runId: string; runtimeId: string; ts: number }

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: false })

function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).byteLength
}

function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = textEncoder.encode(text)
  if (bytes.byteLength <= maxBytes) return text
  // 若截断位置落在多字节 UTF-8 字符序列内部，则向前回退。
  let end = maxBytes
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) {
    end -= 1
  }
  return textDecoder.decode(bytes.subarray(0, end))
}

/**
 * 截断工具输出，确保单次工具响应不超过 `maxBytes` 个 UTF-8 字节（默认 16 KB），
 * 避免上下文窗口溢出。
 */
export function truncateToolOutput(
  value: unknown,
  maxBytes = 16384
): { value: unknown; truncated: boolean } {
  const limit = Math.max(256, Math.floor(maxBytes))
  if (typeof value === 'string') {
    const byteLen = utf8ByteLength(value)
    if (byteLen <= limit) return { value, truncated: false }
    const suffix = `\n...[已截断: 原文 ${byteLen} 字节，仅保留前 ${limit} 字节]`
    const bodyBudget = Math.max(0, limit - utf8ByteLength(suffix))
    return {
      value: `${sliceUtf8Bytes(value, bodyBudget)}${suffix}`,
      truncated: true,
    }
  }

  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    serialized = String(value)
  }
  if (serialized === undefined) {
    return { value: null, truncated: false }
  }
  const byteLen = utf8ByteLength(serialized)
  if (byteLen <= limit) {
    return { value, truncated: false }
  }
  const suffix = `...[已截断: 原 JSON ${byteLen} 字节，仅保留前 ${limit} 字节]`
  const bodyBudget = Math.max(0, limit - utf8ByteLength(suffix))
  return {
    value: {
      truncated: true,
      originalBytes: byteLen,
      preview: `${sliceUtf8Bytes(serialized, bodyBudget)}${suffix}`,
    },
    truncated: true,
  }
}

/**
 * 使用传入的环境变量映射替换 `${ENV_VAR}` 占位符。
 */
export function expandEnvPlaceholders(
  input: string,
  env: Record<string, string | undefined> = {}
): string {
  return input.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const val = env[name]
    return val !== undefined ? val : ''
  })
}

function normalizeForCanonicalJson(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForCanonicalJson(item, seen))
  }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  const record = value as Record<string, unknown>
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(record).sort()) {
    const v = record[key]
    if (v === undefined) continue
    sorted[key] = normalizeForCanonicalJson(v, seen)
  }
  return sorted
}

/**
 * 生成按字段名排序的确定性 JSON，用于防死循环的重复工具调用检测。
 */
export function canonicalizeToolArgs(args: unknown): string {
  try {
    return JSON.stringify(normalizeForCanonicalJson(args)) ?? 'undefined'
  } catch {
    return String(args)
  }
}
