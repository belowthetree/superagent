import type { AgentMessageProvenance } from './router'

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
  protocol?: 'acp' | 'bridge'
  label?: string
  endpoint?: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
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

export interface ProviderModelsResponse {
  models: ProviderModelOption[]
  source: 'endpoint' | 'acp' | 'catalog'
  reasoningOptions?: ReasoningOptionItem[]
  currentReasoning?: string
  error?: string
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

export interface AgentRolesConfig {
  searchAgent?: AgentRoleBinding
}

export const BUILTIN_ACP_AGENT_IDS = ['opencode', 'agy', 'dsh'] as const

export interface AgentConfig {
  defaultRuntime: string
  defaultReasoningEffort?: string
  maxSteps: number
  approvalPolicy: AgentApprovalPolicy
  memoryEnabled: boolean
  contextBudgetChars: number
  toolOutputMaxBytes: number
  mcpServers: Record<string, AgentMcpServerConfig>
  externalRuntimes: Record<string, AgentExternalRuntimeConfig>
  agents: AgentRolesConfig
}

export const DEFAULT_AGENT_CONFIG: AgentConfig = {
  defaultRuntime: 'builtin',
  defaultReasoningEffort: 'default',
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
  },
  agents: {
    searchAgent: {
      providerId: 'mock-demo',
      providerKind: 'llm',
      modelId: 'superagent-demo-v1',
    },
  },
}

export interface AgentToolSummary {
  name: string
  source: 'builtin' | 'plugin' | 'mcp'
  description: string
  inputSchema: Record<string, unknown>
  risk: ToolRiskLevel
  visibility?: 'all' | 'worker' | 'router'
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

export type ToolCallKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'execute'
  | 'search'
  | 'fetch'
  | 'think'
  | 'other'

export interface AgentToolCallRecord {
  id: string
  name: string
  source: 'builtin' | 'plugin' | 'mcp' | 'acp'
  risk: ToolRiskLevel
  kind?: ToolCallKind
  title?: string
  summary?: string
  args: unknown
  status: 'pending' | 'waiting-approval' | 'running' | 'ok' | 'error' | 'denied' | 'cancelled'
  result?: unknown
  error?: string
  truncated?: boolean
  durationMs?: number
  progressMessages?: string[]
}

export type AgentMessageBlock =
  | { kind: 'thought'; id: string; text: string }
  | { kind: 'tool-call'; toolCall: AgentToolCallRecord }
  | { kind: 'text'; id: string; text: string }

export interface AgentSessionMessage {
  id: string
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  reasoning?: string
  kind?: 'message' | 'summary'
  toolCalls?: AgentToolCallRecord[]
  blocks?: AgentMessageBlock[]
  toolCallId?: string
  toolName?: string
  runtimeId?: string
  model?: string
  createdAt: number
  /** 当 `kind: 'summary'` 时，表示此检查点所覆盖的 `session.messages` 结束索引（含）。 */
  summarizedThroughIndex?: number
  provenance?: AgentMessageProvenance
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
  createdAt: number
  updatedAt: number
}

export interface AgentSessionMeta {
  id: string
  title: string
  pinned: boolean
  runtimeId: string
  workspaceId?: string
  unread?: boolean
  sessionKind?: 'worker' | 'router'
  routerId?: string
  parentRouterId?: string
  tags?: string[]
  createdAt: number
  updatedAt: number
  messageCount: number
  lastPreview?: string
}

export interface AgentSessionDetail extends AgentSessionMeta {
  messages: AgentSessionMessage[]
  approvals: AgentApprovalRecord[]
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

export type AgentSettingsTab = 'appearance' | 'providers' | 'agents' | 'policy' | 'deck'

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
  role?: 'default' | 'search'
  /** 单调递增请求序号，确保常驻智体主页重复接收相同动作（如二次打开设置/魔改）时不被幂等去重吞没。 */
  nonce?: number
}

export type AgentEvent =
  | { type: 'run-start'; sessionId: string; runId: string; runtimeId: string; ts: number }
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
      truncated?: boolean
      durationMs: number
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
