import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_AGENT_CONFIG,
  DEFAULT_SEARCH_ROUTER_ID,
  canonicalizeToolArgs,
  truncateToolOutput,
  type AcpTestResult,
  type AgentApprovalDecision,
  type AgentApprovalPolicy,
  type AgentApprovalRequest,
  type AgentConfig,
  type AgentEvent,
  type AgentMemoryEntry,
  type AgentMessageBlock,
  type AgentRunStatus,
  type AgentRuntimeInfo,
  type AgentSessionDetail,
  type AgentSessionMeta,
  type AgentStatusSummary,
  type AgentToolCallRecord,
  type AgentToolSummary,
  type AgentWorkspace,
  type LlmMessage,
  type McpServerHealth,
  type ProviderModelsResponse,
  type RouterTrustLevel,
  type TrialMountResult,
} from '@superagent/shared'
import type {
  AgentRuntimeAdapter,
  AgentSendMessageRequest,
  AgentSendMessageResult,
  AgentServiceContract,
  AgentSessionRunStatus,
  AgentTool,
  AgentToolContext,
} from '@superagent/host-kernel'
import { AgentSessionStore } from './session-store'
import {
  AgentToolRegistry,
  registerBuiltinDesktopTools,
  syncPluginAgentTools,
  validateToolInput,
  type ToolFilterOptions,
} from './tool-registry'
import { WidgetPipelineEngine, type TrialRunnerFn } from './widget-pipeline'
import { McpClientManager, type McpClientFactory } from './mcp-manager'
import { HOST_MCP_SERVER_NAME, HostToolMcpBridge, toMcpToolName } from './loopback-mcp'
import { applyAgentEventToBlocks, deriveToolCallMeta } from './conversation-model'
import { createExternalRuntimeBridge } from './external-runtimes'
import {
  AcpRuntimeAdapter,
  type AcpConnectionFactory,
  type AcpPermissionBridge,
} from './acp-runtime'

interface ActiveRunState {
  runId: string
  sessionId: string
  runtimeId: string
  status: AgentRunStatus
  step: number
  startedAt: number
  controller: AbortController
  externalAdapter?: AgentRuntimeAdapter
  callerRouterId?: string
  trustLevel: RouterTrustLevel
  approvalPolicyOverride?: AgentApprovalPolicy
  pendingApprovalId?: string
  pendingApprovalSummary?: string
}

interface QueuedRunEntry {
  runState: ActiveRunState
  effectiveReq: AgentSendMessageRequest
  cfg: AgentConfig
  adapter?: AgentRuntimeAdapter
  workspace?: AgentWorkspace | null
  sessionParentRouterId?: string
  prompt: string
}

interface PendingApprovalEntry {
  req: AgentApprovalRequest
  resolve: (decision: AgentApprovalDecision | 'cancelled') => void
}

function isLegacyOpenCodeAcpEntry(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return false
  const rec = entry as Record<string, unknown>
  if (rec.protocol !== 'acp') return false
  if (rec.command !== 'opencode') return false
  if (!Array.isArray(rec.args) || rec.args.length !== 1 || rec.args[0] !== 'acp') return false
  if (typeof rec.cwd === 'string' && rec.cwd.trim() !== '') return false
  if (rec.cwd !== undefined && typeof rec.cwd !== 'string') return false
  if (
    rec.env !== undefined &&
    (typeof rec.env !== 'object' || rec.env === null || Array.isArray(rec.env) || Object.keys(rec.env).length > 0)
  ) {
    return false
  }
  return true
}

function summarizeArgs(args: unknown): string {
  try {
    const json = JSON.stringify(args ?? {})
    return json.length > 180 ? `${json.slice(0, 180)}…` : json
  } catch {
    return String(args)
  }
}

function isMirroredHostMcpAcpTool(
  toolCall: AgentToolCallRecord,
  allowedMcpToolNames: ReadonlySet<string>
): boolean {
  if (toolCall.source !== 'acp') return false
  const prefixes = [
    `${HOST_MCP_SERVER_NAME}_`,
    `${HOST_MCP_SERVER_NAME}:`,
    `${HOST_MCP_SERVER_NAME}/`,
    `mcp__${HOST_MCP_SERVER_NAME}__`,
  ]
  const candidates = [toolCall.name, toolCall.title].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0
  )
  for (const raw of candidates) {
    const trimmed = raw.trim()
    for (const prefix of prefixes) {
      if (trimmed.startsWith(prefix)) return true
    }
    if (allowedMcpToolNames.has(trimmed)) return true
  }
  return false
}

function createTimeoutError(toolName: string, timeoutMs: number): Error {
  const err = new Error(`工具 ${toolName} 执行超时 (${timeoutMs}ms)`) as Error & {
    code?: string
    isToolTimeout?: boolean
  }
  err.code = 'TOOL_TIMEOUT'
  err.isToolTimeout = true
  return err
}

async function executeToolWithTimeout<T>(
  tool: AgentTool,
  input: unknown,
  toolCtx: AgentToolContext,
  timeoutMs: number
): Promise<T> {
  const toolController = new AbortController()
  const onParentAbort = () => {
    toolController.abort(toolCtx.signal.reason ?? new Error('Cancelled'))
  }
  if (toolCtx.signal.aborted) {
    toolController.abort(toolCtx.signal.reason ?? new Error('Cancelled'))
  } else {
    toolCtx.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  let timer: NodeJS.Timeout | undefined
  const execPromise = Promise.resolve().then(
    () => tool.execute(input, { ...toolCtx, signal: toolController.signal }) as Promise<T>
  )
  if (timeoutMs <= 0) {
    try {
      return await execPromise
    } finally {
      toolCtx.signal.removeEventListener('abort', onParentAbort)
    }
  }
  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        const err = createTimeoutError(tool.name, timeoutMs)
        toolController.abort(err)
        reject(err)
      }, timeoutMs)
      execPromise.then(resolve, reject)
    })
  } finally {
    if (timer) clearTimeout(timer)
    toolCtx.signal.removeEventListener('abort', onParentAbort)
  }
}

/**
 * 统一桌面智体服务（`ctx.agent`）。
 * 负责编排流式 ReAct / Tool-Use 循环、分级审批网关、
 * 原子化会话/记忆持久化、MCP 客户端服务、外部运行时适配器，
 * 以及收编的 JIT 挂件创建/修改/修复管线。
 */
export class AgentService extends Service implements AgentServiceContract {
  static readonly provide = 'agent'
  static readonly inject = [
    'llm',
    'configPatch',
    'gateway',
    'inspectHost',
    'sandboxHost',
    'jitCompiler',
    'protocol',
    'hostDeps',
  ]

  readonly sessionStore: AgentSessionStore
  readonly toolRegistry: AgentToolRegistry
  readonly widgetPipeline: WidgetPipelineEngine
  readonly mcpManager: McpClientManager
  readonly loopbackMcp: HostToolMcpBridge

  private readonly ownerCtx: Context
  private readonly state: {
    activeRuns: Map<string, ActiveRunState>
    activeRunBySession: Map<string, ActiveRunState>
    sessionQueues: Map<string, QueuedRunEntry[]>
    pendingApprovals: Map<string, PendingApprovalEntry>
    sessionAllowedMutateTools: Map<string, Set<string>>
    runtimes: Map<string, AgentRuntimeAdapter>
    acpAdapters: Map<string, { adapter: AcpRuntimeAdapter; configJson: string }>
    acpConnectionFactory: AcpConnectionFactory | null
    disposed: boolean
  } = {
    activeRuns: new Map(),
    activeRunBySession: new Map(),
    sessionQueues: new Map(),
    pendingApprovals: new Map(),
    sessionAllowedMutateTools: new Map(),
    runtimes: new Map(),
    acpAdapters: new Map(),
    acpConnectionFactory: null,
    disposed: false,
  }

  constructor(ctx: Context) {
    super(ctx, 'agent')
    this.ownerCtx = ctx
    this.sessionStore = new AgentSessionStore(ctx.hostDeps.userdataDir)
    this.toolRegistry = new AgentToolRegistry()
    this.widgetPipeline = new WidgetPipelineEngine(ctx)
    this.mcpManager = new McpClientManager(this.toolRegistry)
    this.loopbackMcp = new HostToolMcpBridge()

    registerBuiltinDesktopTools(ctx, this.toolRegistry, {
      sessionStore: this.sessionStore,
      widgetPipeline: this.widgetPipeline,
    })
    this.toolRegistry.register({
      name: 'session.report_to_router',
      source: 'builtin',
      visibility: 'worker',
      risk: 'read',
      description: '向发起当前任务的父路由 Agent 上报阶段进度、协作请求或阻塞说明',
      inputSchema: {
        type: 'object',
        required: ['summary', 'content'],
        properties: {
          summary: { type: 'string', description: '简短摘要' },
          content: { type: 'string', description: '详细进展或阻塞说明' },
          urgent: { type: 'boolean', description: '是否立即唤醒父路由处理' },
        },
      },
      execute: async (rawInput, toolCtx) => {
        const input = rawInput as { summary: string; content: string; urgent?: boolean }
        const router = ctx.get('agentRouter')
        if (!router) {
          return { ok: false, error: 'agentRouter 服务当前不可用' }
        }
        return router.reportFromWorker({
          sessionId: toolCtx.sessionId,
          routerId: toolCtx.routerId,
          correlationId: toolCtx.correlationId,
          traceId: toolCtx.traceId,
          trustLevel: toolCtx.trustLevel,
          summary: input.summary,
          content: input.content,
          urgent: input.urgent,
        })
      },
    })
    syncPluginAgentTools(ctx, this.toolRegistry)

    this.registerRuntime({
      id: 'builtin',
      label: 'superagent 内置智体',
      kind: 'builtin',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async () => {
        // 由 AgentService 内的 runBuiltinLoop 直接处理
      },
    })
    this.registerRuntime(
      createExternalRuntimeBridge({
        id: 'paseo',
        label: 'Paseo 外部智体',
        getConfig: () => this.getConfig(),
      })
    )
    this.syncExternalRuntimes(DEFAULT_AGENT_CONFIG)
    void this.getConfig().then((cfg) => this.syncExternalRuntimes(cfg)).catch(() => undefined)

    ctx.on('config:patch-changed', () => {
      if (!this.state.disposed) {
        void this.getConfig().then((cfg) => this.syncExternalRuntimes(cfg)).catch(() => undefined)
      }
    })
    ctx.on('sandbox:status-changed', () => {
      syncPluginAgentTools(ctx, this.toolRegistry)
    })

    this.registerRpcs()

    ctx.effect(
      () => () => {
        this.state.disposed = true
        void this.emergencyStopAndCleanup()
      },
      'agent:cleanup'
    )
  }

  setTrialRunner(fn: TrialRunnerFn | null): void {
    this.widgetPipeline.setTrialRunner(fn)
  }

  setMcpClientFactoryForTesting(factory: McpClientFactory | null): void {
    this.mcpManager.setClientFactoryForTesting(factory)
  }

  setAcpConnectionFactoryForTesting(factory: AcpConnectionFactory | null): void {
    this.state.acpConnectionFactory = factory
    // 强制重建现有的 ACP 适配器，使测试工厂立即生效。
    for (const [id, entry] of Array.from(this.state.acpAdapters.entries())) {
      entry.adapter.dispose()
      this.state.acpAdapters.delete(id)
      this.state.runtimes.delete(id)
    }
    void this.getConfig().then((cfg) => this.syncExternalRuntimes(cfg)).catch(() => undefined)
  }

  private createAcpPermissionBridge(): AcpPermissionBridge {
    return async (params) => {
      const run = this.state.activeRuns.get(params.runId)
      const approvalId = `apr-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
      const approvalReq: AgentApprovalRequest = {
        approvalId,
        sessionId: params.sessionId,
        runId: params.runId,
        toolCallId: params.toolCallId,
        toolName: params.toolName,
        source: 'acp',
        risk: 'mutate',
        args: params.args,
        summary: params.summary,
        allowSessionOption: false,
        createdAt: Date.now(),
      }
      if (run) run.status = 'waiting-approval'
      const decisionPromise = new Promise<AgentApprovalDecision | 'cancelled'>((resolve) => {
        this.state.pendingApprovals.set(approvalId, { req: approvalReq, resolve })
      })
      this.emitAgentEvent({
        type: 'approval-required',
        sessionId: params.sessionId,
        runId: params.runId,
        approval: approvalReq,
        ts: Date.now(),
      })
      this.broadcastStatus()

      const decision = await decisionPromise
      if (run) run.status = 'running'
      this.broadcastStatus()
      this.emitAgentEvent({
        type: 'approval-resolved',
        sessionId: params.sessionId,
        runId: params.runId,
        approvalId,
        decision,
        ts: Date.now(),
      })
      await this.sessionStore.recordApproval(params.sessionId, {
        approvalId,
        toolName: params.toolName,
        source: 'acp',
        risk: 'mutate',
        argsSummary: summarizeArgs(params.args),
        decision,
        ts: Date.now(),
      })
      return decision
    }
  }

  private syncExternalRuntimes(cfg: AgentConfig): void {
    const external = cfg.externalRuntimes ?? {}
    const activeAcpIds = new Set<string>()
    for (const [id, entry] of Object.entries(external)) {
      if (!entry || entry.protocol !== 'acp') continue
      activeAcpIds.add(id)
      const configJson = JSON.stringify(entry)
      const existing = this.state.acpAdapters.get(id)
      if (existing && existing.configJson === configJson) continue
      if (existing) existing.adapter.dispose()
      const adapter = new AcpRuntimeAdapter({
        id,
        config: entry,
        permissionBridge: this.createAcpPermissionBridge(),
        connectionFactory: this.state.acpConnectionFactory ?? undefined,
      })
      this.state.acpAdapters.set(id, { adapter, configJson })
      this.state.runtimes.set(id, adapter)
    }
    for (const [id, entry] of Array.from(this.state.acpAdapters.entries())) {
      if (!activeAcpIds.has(id)) {
        entry.adapter.dispose()
        this.state.acpAdapters.delete(id)
        if (this.state.runtimes.get(id) === entry.adapter) {
          this.state.runtimes.delete(id)
        }
      }
    }
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('agent.sendMessage', (req: AgentSendMessageRequest) => {
      // P1-2.3：公共 RPC 入口剥离内部特权字段，防止渲染进程伪造 internalRouterRun / trustLevel 等
      if (!req || typeof req !== 'object') {
        throw new Error('Invalid sendMessage request')
      }
      const {
        internalRouterRun: _internalRouterRun,
        trustLevel: _trustLevel,
        callerRouterId: _callerRouterId,
        parentRouterSessionId: _parentRouterSessionId,
        runId: _runId,
        ...sanitized
      } = req
      return this.sendMessage(sanitized)
    })
    gw.expose('agent.cancelRun', (runId: string) => this.cancelRun(runId))
    gw.expose('agent.respondApproval', (approvalId: string, decision: AgentApprovalDecision) =>
      this.respondApproval(approvalId, decision)
    )
    gw.expose('agent.getStatus', () => this.getStatus())
    gw.expose('agent.listPendingApprovals', () => this.listPendingApprovals())
    gw.expose('agent.listSessions', () => this.listSessions())
    gw.expose('agent.getSession', (sessionId: string) => this.getSession(sessionId))
    gw.expose(
      'agent.createSession',
      (opts?: {
        title?: string
        runtimeId?: string
        workspaceId?: string
        sessionKind?: 'worker' | 'router'
        routerId?: string
        parentRouterId?: string
        tags?: string[]
      }) => this.createSession(opts)
    )
    gw.expose('agent.renameSession', (sessionId: string, title: string) =>
      this.renameSession(sessionId, title)
    )
    gw.expose('agent.pinSession', (sessionId: string, pinned: boolean) =>
      this.pinSession(sessionId, pinned)
    )
    gw.expose('agent.setSessionUnread', (sessionId: string, unread: boolean) =>
      this.setSessionUnread(sessionId, unread)
    )
    gw.expose('agent.deleteSession', (sessionId: string) => this.deleteSession(sessionId))
    gw.expose('agent.listWorkspaces', () => this.listWorkspaces())
    gw.expose(
      'agent.createWorkspace',
      (input: {
        name: string
        rootPath?: string
        color?: string
        defaultRuntimeId?: string
        defaultModelId?: string
        tags?: string[]
        description?: string
        ownerRouterId?: string
      }) => this.createWorkspace(input)
    )
    gw.expose(
      'agent.updateWorkspace',
      (
        id: string,
        patch: Partial<
          Pick<
            AgentWorkspace,
            | 'name'
            | 'rootPath'
            | 'color'
            | 'defaultRuntimeId'
            | 'defaultModelId'
            | 'collapsed'
            | 'sortOrder'
            | 'tags'
            | 'description'
            | 'ownerRouterId'
          >
        >
      ) => this.updateWorkspace(id, patch)
    )
    gw.expose('agent.deleteWorkspace', (id: string, opts?: { deleteSessions?: boolean }) =>
      this.deleteWorkspace(id, opts)
    )
    gw.expose('agent.moveSessionToWorkspace', (sessionId: string, workspaceId: string | null) =>
      this.moveSessionToWorkspace(sessionId, workspaceId)
    )
    gw.expose('agent.pickDirectory', () => this.pickDirectory())
    gw.expose('agent.listMemories', () => this.listMemories())
    gw.expose('agent.addMemory', (text: string, tags?: string[], sourceSessionId?: string) =>
      this.addMemory(text, tags, sourceSessionId)
    )
    gw.expose('agent.updateMemory', (id: string, patch: { text?: string; tags?: string[] }) =>
      this.updateMemory(id, patch)
    )
    gw.expose('agent.deleteMemory', (id: string) => this.deleteMemory(id))
    gw.expose('agent.listTools', () => this.listTools())
    gw.expose('agent.listRuntimes', () => this.listRuntimes())
    gw.expose('agent.getMcpHealth', () => this.getMcpHealth())
    gw.expose('agent.reloadMcpServers', () => this.reloadMcpServers())
    gw.expose('agent.testAcpRuntime', (runtimeId: string) => this.testAcpRuntime(runtimeId))
    gw.expose(
      'agent.listModelsForProvider',
      (providerKind: 'llm' | 'acp', providerId: string, opts?: { refresh?: boolean; modelId?: string }) =>
        this.listModelsForProvider(providerKind, providerId, opts)
    )
    gw.expose('agent.getConfig', () => this.getConfig())
    gw.expose('agent.updateConfig', (patch: Partial<AgentConfig>) => this.updateConfig(patch))
    gw.expose('agent.getPluginSource', (pluginId: string) =>
      this.widgetPipeline.getPluginSource(pluginId)
    )
    gw.expose('agent.reportTrialResult', (trialId: string, result: TrialMountResult) =>
      this.widgetPipeline.reportTrialResult(trialId, result)
    )
  }

  private emitAgentEvent(ev: AgentEvent): void {
    if (this.state.disposed) return
    this.ownerCtx.emit('agent:event', ev)
    this.ownerCtx.get('gateway')?.broadcast('agent:event', ev)
  }

  private broadcastStatus(): void {
    if (this.state.disposed) return
    const status = this.getStatus()
    this.ownerCtx.emit('agent:status', status)
    this.ownerCtx.get('gateway')?.broadcast('agent:status', status)
  }

  async getConfig(): Promise<AgentConfig> {
    const merged = await this.ownerCtx.configPatch.getMerged()
    return merged.agent ?? structuredClone(DEFAULT_AGENT_CONFIG)
  }

  async updateConfig(patch: Partial<AgentConfig>): Promise<AgentConfig> {
    await this.ownerCtx.configPatch.applyPatch((cur) => {
      const prevAgent = cur.agent ?? {}
      const nextAgent: Partial<AgentConfig> = {
        ...prevAgent,
        ...patch,
      }
      if (patch.externalRuntimes) {
        nextAgent.externalRuntimes = { ...patch.externalRuntimes }
      } else if (prevAgent.externalRuntimes) {
        nextAgent.externalRuntimes = { ...prevAgent.externalRuntimes }
      }
      if (
        nextAgent.externalRuntimes &&
        'opencode-acp' in nextAgent.externalRuntimes &&
        isLegacyOpenCodeAcpEntry(nextAgent.externalRuntimes['opencode-acp'])
      ) {
        delete nextAgent.externalRuntimes['opencode-acp']
      }
      if (patch.agents) {
        const nextAgents = { ...(prevAgent.agents ?? {}) }
        if ('searchAgent' in patch.agents) {
          if (patch.agents.searchAgent === undefined) {
            delete nextAgents.searchAgent
          } else {
            nextAgents.searchAgent = {
              ...(prevAgent.agents?.searchAgent ?? {}),
              ...patch.agents.searchAgent,
            } as NonNullable<AgentConfig['agents']['searchAgent']>
          }
        }
        nextAgent.agents = nextAgents
      }
      cur.agent = nextAgent
      return cur
    })
    const next = await this.getConfig()
    this.syncExternalRuntimes(next)
    this.ownerCtx.get('gateway')?.broadcast('agent:config-changed', next)
    return next
  }

  async testAcpRuntime(runtimeId: string): Promise<AcpTestResult> {
    const cfg = await this.getConfig()
    this.syncExternalRuntimes(cfg)
    const entry = this.state.acpAdapters.get(runtimeId)
    if (!entry) {
      return { ok: false, error: `未找到 ACP 智能体配置: ${runtimeId}` }
    }
    return entry.adapter.testConnection()
  }

  async listModelsForProvider(
    providerKind: 'llm' | 'acp',
    providerId: string,
    opts?: { refresh?: boolean; modelId?: string }
  ): Promise<ProviderModelsResponse> {
    if (providerKind === 'llm') {
      return this.ownerCtx.llm.listProviderModels(providerId)
    }
    const cfg = await this.getConfig()
    this.syncExternalRuntimes(cfg)
    const entry = this.state.acpAdapters.get(providerId)
    if (!entry) {
      return {
        models: [{ id: 'default', label: '默认模型（跟随智能体）' }],
        source: 'catalog',
        error: `未找到 ACP 智能体配置: ${providerId}`,
      }
    }
    return entry.adapter.listModels(opts)
  }

  getStatus(): AgentStatusSummary {
    const activeRuns = Array.from(this.state.activeRuns.values()).map((r) => ({
      runId: r.runId,
      sessionId: r.sessionId,
      runtimeId: r.runtimeId,
      status: r.status,
      step: r.step,
      startedAt: r.startedAt,
    }))
    return {
      runningCount: activeRuns.length,
      waitingApprovalCount: this.state.pendingApprovals.size,
      activeRuns,
    }
  }

  listPendingApprovals(): AgentApprovalRequest[] {
    return Array.from(this.state.pendingApprovals.values()).map((p) => p.req)
  }

  listSessions(): Promise<AgentSessionMeta[]> {
    return this.sessionStore.listSessions()
  }

  getSession(sessionId: string): Promise<AgentSessionDetail | null> {
    return this.sessionStore.getSession(sessionId)
  }

  getSessionRunStatus(sessionId: string): AgentSessionRunStatus {
    const active = this.state.activeRunBySession.get(sessionId)
    const queueLength = this.state.sessionQueues.get(sessionId)?.length ?? 0
    if (!active) {
      return { status: 'idle', queueLength }
    }
    return {
      activeRunId: active.runId,
      status: active.status,
      pendingApprovalId: active.pendingApprovalId,
      pendingApprovalSummary: active.pendingApprovalSummary,
      queueLength,
    }
  }

  createSession(opts?: {
    title?: string
    runtimeId?: string
    workspaceId?: string
    sessionKind?: 'worker' | 'router'
    routerId?: string
    parentRouterId?: string
    tags?: string[]
  }): Promise<AgentSessionDetail> {
    return this.sessionStore.createSession(opts)
  }

  private async broadcastWorkspaces(): Promise<void> {
    if (this.state.disposed) return
    const list = await this.sessionStore.listWorkspaces()
    this.ownerCtx.get('gateway')?.broadcast('agent:workspaces-updated', list)
  }

  listWorkspaces(): Promise<AgentWorkspace[]> {
    return this.sessionStore.listWorkspaces()
  }

  async createWorkspace(input: {
    name: string
    rootPath?: string
    color?: string
    defaultRuntimeId?: string
    defaultModelId?: string
    tags?: string[]
    description?: string
    ownerRouterId?: string
  }): Promise<AgentWorkspace> {
    const ws = await this.sessionStore.createWorkspace(input)
    await this.broadcastWorkspaces()
    return ws
  }

  async updateWorkspace(
    id: string,
    patch: Partial<
      Pick<
        AgentWorkspace,
        | 'name'
        | 'rootPath'
        | 'color'
        | 'defaultRuntimeId'
        | 'defaultModelId'
        | 'collapsed'
        | 'sortOrder'
        | 'tags'
        | 'description'
        | 'ownerRouterId'
      >
    >
  ): Promise<AgentWorkspace | null> {
    const updated = await this.sessionStore.updateWorkspace(id, patch)
    if (updated) await this.broadcastWorkspaces()
    return updated
  }

  async deleteWorkspace(id: string, opts?: { deleteSessions?: boolean }): Promise<boolean> {
    const ok = await this.sessionStore.deleteWorkspace(id, opts)
    if (ok) await this.broadcastWorkspaces()
    return ok
  }

  moveSessionToWorkspace(
    sessionId: string,
    workspaceId: string | null
  ): Promise<AgentSessionMeta | null> {
    return this.sessionStore.moveSessionToWorkspace(sessionId, workspaceId)
  }

  async pickDirectory(): Promise<string | null> {
    if (this.ownerCtx.hostDeps.pickDirectory) {
      return this.ownerCtx.hostDeps.pickDirectory()
    }
    const osb = this.ownerCtx.get('osBridge')
    if (osb && 'pickDirectory' in osb && typeof osb.pickDirectory === 'function') {
      return osb.pickDirectory()
    }
    return null
  }

  renameSession(sessionId: string, title: string): Promise<AgentSessionMeta | null> {
    return this.sessionStore.renameSession(sessionId, title)
  }

  pinSession(sessionId: string, pinned: boolean): Promise<AgentSessionMeta | null> {
    return this.sessionStore.pinSession(sessionId, pinned)
  }

  setSessionUnread(sessionId: string, unread: boolean): Promise<AgentSessionMeta | null> {
    return this.sessionStore.markSessionUnread(sessionId, unread)
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    this.state.sessionAllowedMutateTools.delete(sessionId)
    this.loopbackMcp.unbindSession(sessionId)
    return this.sessionStore.deleteSession(sessionId)
  }

  listMemories(): Promise<AgentMemoryEntry[]> {
    return this.sessionStore.listMemories()
  }

  addMemory(text: string, tags?: string[], sourceSessionId?: string): Promise<AgentMemoryEntry> {
    return this.sessionStore.remember(text, tags, sourceSessionId)
  }

  updateMemory(
    id: string,
    patch: { text?: string; tags?: string[] }
  ): Promise<AgentMemoryEntry | null> {
    return this.sessionStore.updateMemory(id, patch)
  }

  deleteMemory(id: string): Promise<boolean> {
    return this.sessionStore.forget(id)
  }

  listTools(): AgentToolSummary[] {
    return this.toolRegistry.listSummaries()
  }

  registerTool(tool: AgentTool): () => void {
    return this.toolRegistry.register(tool)
  }

  registerRuntime(adapter: AgentRuntimeAdapter): () => void {
    this.state.runtimes.set(adapter.id, adapter)
    return () => {
      if (this.state.runtimes.get(adapter.id) === adapter) {
        this.state.runtimes.delete(adapter.id)
      }
    }
  }

  async listRuntimes(): Promise<AgentRuntimeInfo[]> {
    const cfg = await this.getConfig()
    const out: AgentRuntimeInfo[] = []
    for (const adapter of this.state.runtimes.values()) {
      const enabled =
        adapter.kind === 'builtin' ? true : Boolean(cfg.externalRuntimes?.[adapter.id]?.enabled)
      const avail = await adapter.isAvailable()
      out.push({
        id: adapter.id,
        label: adapter.label,
        kind: adapter.kind,
        enabled,
        available: avail.ok,
        reason: avail.reason,
      })
    }
    return out
  }

  getMcpHealth(): McpServerHealth[] {
    return this.mcpManager.getHealthList()
  }

  async reloadMcpServers(): Promise<McpServerHealth[]> {
    const cfg = await this.getConfig()
    return this.mcpManager.syncServers(cfg.mcpServers ?? {})
  }

  respondApproval(approvalId: string, decision: AgentApprovalDecision): boolean {
    const entry = this.state.pendingApprovals.get(approvalId)
    if (!entry) return false
    this.state.pendingApprovals.delete(approvalId)
    if (decision === 'allow-session' && entry.req.allowSessionOption) {
      let set = this.state.sessionAllowedMutateTools.get(entry.req.sessionId)
      if (!set) {
        set = new Set<string>()
        this.state.sessionAllowedMutateTools.set(entry.req.sessionId, set)
      }
      set.add(entry.req.toolName)
    }
    entry.resolve(decision)
    this.broadcastStatus()
    return true
  }

  async cancelRun(runId: string): Promise<boolean> {
    const run = this.state.activeRuns.get(runId)
    if (run) {
      run.controller.abort()
      for (const [id, pending] of Array.from(this.state.pendingApprovals.entries())) {
        if (pending.req.runId === runId) {
          this.state.pendingApprovals.delete(id)
          pending.resolve('cancelled')
        }
      }
      if (run.externalAdapter?.cancel) {
        await run.externalAdapter.cancel(runId).catch(() => undefined)
      }
      this.broadcastStatus()
      return true
    }
    for (const [sessionId, queue] of this.state.sessionQueues.entries()) {
      const idx = queue.findIndex((q) => q.runState.runId === runId)
      if (idx >= 0) {
        const [removed] = queue.splice(idx, 1)
        if (queue.length === 0) this.state.sessionQueues.delete(sessionId)
        removed.runState.controller.abort()
        this.emitAgentEvent({
          type: 'run-cancelled',
          sessionId,
          runId,
          runtimeId: removed.runState.runtimeId,
          ts: Date.now(),
        })
        this.broadcastStatus()
        return true
      }
    }
    return false
  }

  async emergencyStopAndCleanup(): Promise<void> {
    try {
      this.ownerCtx.emit('agent:emergency-stop')
    } catch {
      // 忽略监听器异常
    }
    for (const [sessionId, queue] of Array.from(this.state.sessionQueues.entries())) {
      for (const q of queue) {
        q.runState.controller.abort()
        this.emitAgentEvent({
          type: 'run-cancelled',
          sessionId,
          runId: q.runState.runId,
          runtimeId: q.runState.runtimeId,
          ts: Date.now(),
        })
      }
      this.state.sessionQueues.delete(sessionId)
    }
    const active = Array.from(this.state.activeRuns.values())
    for (const run of active) {
      run.controller.abort()
    }
    for (const [id, pending] of Array.from(this.state.pendingApprovals.entries())) {
      this.state.pendingApprovals.delete(id)
      pending.resolve('cancelled')
    }
    this.widgetPipeline.disposePendingTrials('Emergency stop / shutdown')
    const externalCancels = active
      .filter((run) => Boolean(run.externalAdapter?.cancel))
      .map((run) => run.externalAdapter!.cancel!(run.runId).catch(() => undefined))
    await Promise.allSettled([
      ...externalCancels,
      this.mcpManager.disposeAll(),
      this.loopbackMcp.dispose(),
    ])
    for (const entry of this.state.acpAdapters.values()) {
      entry.adapter.dispose()
    }
    this.broadcastStatus()
  }

  async sendMessage(req: AgentSendMessageRequest): Promise<AgentSendMessageResult> {
    const prompt = req.prompt.trim()
    if (!prompt) throw new Error('消息内容不能为空')

    const cfg = await this.getConfig()

    // P0-1：按会话身份优先路由 + 搜索入口转交（internalRouterRun 不再回弹）
    if (!req.internalRouterRun) {
      const routerSvc = this.ownerCtx.get('agentRouter')
      if (routerSvc && req.sessionId) {
        const existing = await this.sessionStore.getSession(req.sessionId)
        if (existing?.sessionKind === 'router' && existing.routerId) {
          return routerSvc.dispatchToRouterSession(existing.routerId, existing.id, req)
        }
      }
      if (routerSvc && req.role === 'search' && !req.runtimeId && !req.providerId) {
        const rawRouterId = cfg.agents?.searchAgent?.routerId
        const targetRouterId =
          rawRouterId === undefined ? DEFAULT_SEARCH_ROUTER_ID : rawRouterId.trim()
        if (targetRouterId) {
          const targetRouter = await routerSvc.getRouter(targetRouterId)
          if (targetRouter?.enabled) {
            return routerSvc.dispatchFromSearch(targetRouterId, req)
          }
        }
      }
    }

    const effectiveReq: AgentSendMessageRequest = { ...req }
    if (!req.internalRouterRun && req.role === 'search' && !req.runtimeId && !req.providerId) {
      const binding = cfg.agents?.searchAgent
      if (binding?.providerId) {
        if (binding.providerKind === 'acp') {
          effectiveReq.runtimeId = binding.providerId
          effectiveReq.model = req.model ?? (binding.modelId || undefined)
        } else {
          effectiveReq.runtimeId = 'builtin'
          effectiveReq.providerId = binding.providerId
          effectiveReq.model = req.model ?? (binding.modelId || undefined)
        }
        // 搜索智能体的思考强度归绑定配置所有，输入框药丸按钮遗留的单条消息值
        // 绝不会覆盖它。未设置 / 'default' 表示使用模型默认强度。
        effectiveReq.reasoningEffort =
          binding.reasoningEffort && binding.reasoningEffort !== 'default'
            ? binding.reasoningEffort
            : undefined
      }
    }

    let session = effectiveReq.sessionId
      ? await this.sessionStore.getSession(effectiveReq.sessionId)
      : null
    if (!session) {
      session = await this.sessionStore.createSession({
        runtimeId: effectiveReq.runtimeId || cfg.defaultRuntime || 'builtin',
        workspaceId: effectiveReq.workspaceId,
      })
    }
    const workspaceId = session.workspaceId ?? effectiveReq.workspaceId
    const workspace = workspaceId ? await this.sessionStore.getWorkspace(workspaceId) : null

    const runtimeId =
      effectiveReq.runtimeId || session.runtimeId || cfg.defaultRuntime || 'builtin'
    const adapter = this.state.runtimes.get(runtimeId)
    const runId =
      effectiveReq.runId?.trim() ||
      `run-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
    const trustLevel: RouterTrustLevel =
      effectiveReq.internalRouterRun?.trustLevel ??
      effectiveReq.trustLevel ??
      'trusted-user'

    const runState: ActiveRunState = {
      runId,
      sessionId: session.id,
      runtimeId,
      status: 'running',
      step: 0,
      startedAt: Date.now(),
      controller: new AbortController(),
      externalAdapter: adapter && adapter.kind === 'external' ? adapter : undefined,
      callerRouterId: effectiveReq.callerRouterId ?? effectiveReq.internalRouterRun?.routerId,
      trustLevel,
      approvalPolicyOverride: effectiveReq.internalRouterRun?.approvalPolicy,
    }

    // Per-Session Turn Queue & waiting-approval 短路
    const existingActive = this.state.activeRunBySession.get(session.id)
    if (existingActive) {
      if (
        existingActive.status === 'waiting-approval' &&
        effectiveReq.onApproval === 'return-pending'
      ) {
        return {
          sessionId: session.id,
          runId: existingActive.runId,
          runtimeId: existingActive.runtimeId,
          status: 'waiting-approval',
          activeRunId: existingActive.runId,
          pendingApprovalId: existingActive.pendingApprovalId,
          pendingApprovalSummary: existingActive.pendingApprovalSummary,
        }
      }
      const busyPolicy = effectiveReq.busyPolicy ?? 'queue'
      if (busyPolicy === 'reject') {
        return {
          sessionId: session.id,
          runId: existingActive.runId,
          runtimeId: existingActive.runtimeId,
          rejectedBusy: true,
          activeRunId: existingActive.runId,
        }
      }
      const queuedEntry: QueuedRunEntry = {
        runState,
        effectiveReq,
        cfg,
        adapter,
        workspace,
        sessionParentRouterId: session.parentRouterId,
        prompt,
      }
      if (busyPolicy === 'interrupt') {
        if (
          existingActive.callerRouterId &&
          effectiveReq.callerRouterId &&
          existingActive.callerRouterId !== effectiveReq.callerRouterId
        ) {
          throw new Error('INTERRUPT_FORBIDDEN: 不能中断由其他路由发起的活跃运行')
        }
        let q = this.state.sessionQueues.get(session.id)
        if (!q) {
          q = []
          this.state.sessionQueues.set(session.id, q)
        }
        q.unshift(queuedEntry)
        void this.cancelRun(existingActive.runId)
        return { sessionId: session.id, runId, runtimeId, queued: true }
      }
      let q = this.state.sessionQueues.get(session.id)
      if (!q) {
        q = []
        this.state.sessionQueues.set(session.id, q)
      }
      q.push(queuedEntry)
      return { sessionId: session.id, runId, runtimeId, queued: true }
    }

    await this.startPreparedRun({
      runState,
      effectiveReq,
      cfg,
      adapter,
      workspace,
      sessionParentRouterId: session.parentRouterId,
      prompt,
    })

    return { sessionId: session.id, runId, runtimeId }
  }

  private async startPreparedRun(entry: QueuedRunEntry): Promise<void> {
    const { runState, effectiveReq, cfg, adapter, workspace, prompt } = entry
    await this.sessionStore.appendMessage(runState.sessionId, {
      role: 'user',
      content: prompt,
      runtimeId: runState.runtimeId,
      ...(effectiveReq.provenance ? { provenance: effectiveReq.provenance } : {}),
    })

    this.state.activeRuns.set(runState.runId, runState)
    this.state.activeRunBySession.set(runState.sessionId, runState)
    this.emitAgentEvent({
      type: 'run-start',
      sessionId: runState.sessionId,
      runId: runState.runId,
      runtimeId: runState.runtimeId,
      ts: Date.now(),
    })
    this.broadcastStatus()

    // 推迟一拍微任务启动执行循环，确保调用方可在首个终态事件触发前完成 runId 映射注册。
    queueMicrotask(() => {
      void this.executeRun(
        runState,
        effectiveReq,
        cfg,
        adapter,
        workspace,
        entry.sessionParentRouterId
      ).catch((err) => {
        console.error('[agent] unexpected run failure:', err)
      })
    })
  }

  private async executeRun(
    run: ActiveRunState,
    req: AgentSendMessageRequest,
    cfg: AgentConfig,
    adapter?: AgentRuntimeAdapter,
    workspace?: AgentWorkspace | null,
    sessionParentRouterId?: string
  ): Promise<void> {
    try {
      if (adapter && adapter.kind === 'external') {
        await this.runExternalAdapter(run, req, cfg, adapter, workspace, sessionParentRouterId)
      } else {
        await this.runBuiltinLoop(run, req, cfg, workspace, sessionParentRouterId)
      }
    } catch (err) {
      if (run.controller.signal.aborted) {
        this.emitAgentEvent({
          type: 'run-cancelled',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          ts: Date.now(),
        })
      } else {
        this.emitAgentEvent({
          type: 'run-error',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          error: err instanceof Error ? err.message : String(err),
          ts: Date.now(),
        })
      }
    } finally {
      this.state.activeRuns.delete(run.runId)
      if (this.state.activeRunBySession.get(run.sessionId) === run) {
        this.state.activeRunBySession.delete(run.sessionId)
      }
      this.broadcastStatus()

      const queue = this.state.sessionQueues.get(run.sessionId)
      if (queue && queue.length > 0 && !this.state.disposed) {
        const next = queue.shift()!
        if (queue.length === 0) this.state.sessionQueues.delete(run.sessionId)
        if (!next.runState.controller.signal.aborted) {
          void this.startPreparedRun(next).catch((err) => {
            console.error('[agent] queued run start failure:', err)
          })
        }
      }
    }
  }

  private buildToolFilter(
    req: AgentSendMessageRequest,
    sessionParentRouterId?: string
  ): ToolFilterOptions {
    const routerSpec = req.internalRouterRun
    return routerSpec
      ? {
          callerKind: 'router',
          toolPolicy: routerSpec.toolPolicy,
        }
      : {
          callerKind: 'worker',
          hasParentRouter: Boolean(
            sessionParentRouterId || req.callerRouterId || req.correlationId
          ),
        }
  }

  private async executeHostToolForExternalRun(
    run: ActiveRunState,
    req: AgentSendMessageRequest,
    cfg: AgentConfig,
    toolFilter: ToolFilterOptions,
    hostToolName: string,
    rawArgs: unknown,
    sessionParentRouterId: string | undefined,
    hostToolCalls: AgentToolCallRecord[],
    emitEvent: (ev: AgentEvent) => void
  ): Promise<{ ok: boolean; serializedOutput: string }> {
    const routerSpec = req.internalRouterRun
    const toolCallId = `mcp-host-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
    const startedAt = Date.now()
    const registered = this.toolRegistry.get(hostToolName)
    const meta = deriveToolCallMeta(hostToolName, rawArgs)
    const record: AgentToolCallRecord = {
      id: toolCallId,
      name: hostToolName,
      source: registered?.source ?? 'builtin',
      risk: registered?.risk ?? 'mutate',
      kind: meta.kind,
      ...(meta.summary ? { summary: meta.summary } : {}),
      args: rawArgs,
      status: 'pending',
    }
    hostToolCalls.push(record)
    emitEvent({
      type: 'tool-call',
      sessionId: run.sessionId,
      runId: run.runId,
      step: run.step || 1,
      toolCall: record,
      ts: Date.now(),
    })

    let toolOutputPayload: unknown
    let ok = false
    let truncated = false
    let errText: string | undefined

    if (run.controller.signal.aborted) {
      record.status = 'cancelled'
      errText = '当前运行已取消'
      toolOutputPayload = { ok: false, cancelled: true, error: errText }
    } else if (!registered) {
      errText = `未找到工具: ${hostToolName}`
      toolOutputPayload = { ok: false, error: errText }
      record.status = 'error'
      record.error = errText
    } else if (!this.toolRegistry.isToolAllowed(registered, toolFilter)) {
      errText = `当前上下文无权调用工具: ${hostToolName}`
      toolOutputPayload = { ok: false, code: 'TOOL_FORBIDDEN', error: errText }
      record.status = 'error'
      record.error = errText
    } else {
      const check = validateToolInput(registered.inputSchema, rawArgs)
      if (!check.ok) {
        errText = check.error
        toolOutputPayload = { ok: false, error: errText }
        record.status = 'error'
        record.error = errText
      } else {
        const decision = await this.requestApproval(
          run,
          cfg,
          toolCallId,
          registered,
          check.value
        )
        if (decision === 'cancelled' || run.controller.signal.aborted) {
          record.status = 'cancelled'
          errText = '当前运行已取消'
          toolOutputPayload = { ok: false, cancelled: true, error: errText }
        } else if (decision === 'deny') {
          record.status = 'denied'
          errText = '用户拒绝执行此操作'
          toolOutputPayload = {
            ok: false,
            deniedByUser: true,
            toolName: hostToolName,
            message: errText,
          }
        } else {
          record.status = 'running'
          try {
            const rawResult = await executeToolWithTimeout(
              registered,
              check.value,
              {
                sessionId: run.sessionId,
                runId: run.runId,
                activeDisplayId: req.activeDisplayId,
                signal: run.controller.signal,
                callerKind: routerSpec ? 'router' : 'worker',
                routerId:
                  routerSpec?.routerId ??
                  req.callerRouterId ??
                  sessionParentRouterId,
                traceId: routerSpec?.traceId ?? req.traceId,
                correlationId: routerSpec?.correlationId ?? req.correlationId,
                depth: routerSpec?.depth ?? req.depth ?? 0,
                visitedRouterIds:
                  routerSpec?.visitedRouterIds ?? req.visitedRouterIds,
                trustLevel: run.trustLevel,
                emitProgress: (message) => {
                  emitEvent({
                    type: 'tool-progress',
                    sessionId: run.sessionId,
                    runId: run.runId,
                    toolCallId,
                    toolName: hostToolName,
                    message,
                    ts: Date.now(),
                  })
                },
              },
              registered.timeoutMs ?? 30000
            )
            const trunc = truncateToolOutput(
              rawResult,
              cfg.toolOutputMaxBytes ?? 16384
            )
            toolOutputPayload = trunc.value
            truncated = trunc.truncated
            ok = true
            record.status = 'ok'
            record.result = trunc.value
            record.truncated = truncated
          } catch (err) {
            if (run.controller.signal.aborted) {
              record.status = 'cancelled'
              errText = '当前运行已取消'
              toolOutputPayload = { ok: false, cancelled: true, error: errText }
            } else {
              errText = err instanceof Error ? err.message : String(err)
              toolOutputPayload = { ok: false, error: errText }
              record.status = 'error'
              record.error = errText
            }
          }
        }
      }
    }

    const durationMs = Date.now() - startedAt
    record.durationMs = durationMs
    const serializedOutput =
      typeof toolOutputPayload === 'string'
        ? toolOutputPayload
        : JSON.stringify(toolOutputPayload)

    await this.sessionStore
      .appendMessage(run.sessionId, {
        role: 'tool',
        toolCallId,
        toolName: hostToolName,
        content: serializedOutput,
        runtimeId: run.runtimeId,
      })
      .catch(() => undefined)

    emitEvent({
      type: 'tool-result',
      sessionId: run.sessionId,
      runId: run.runId,
      step: run.step || 1,
      toolCallId,
      toolName: hostToolName,
      ok,
      result: ok ? toolOutputPayload : undefined,
      error: errText,
      truncated,
      durationMs,
      ts: Date.now(),
    })

    return { ok, serializedOutput }
  }

  private async runExternalAdapter(
    run: ActiveRunState,
    req: AgentSendMessageRequest,
    cfg: AgentConfig,
    adapter: AgentRuntimeAdapter,
    workspace?: AgentWorkspace | null,
    sessionParentRouterId?: string
  ): Promise<void> {
    let textBuffer = ''
    let terminalEmitted = false
    let persisted = false
    let timelineBlocks: AgentMessageBlock[] = []
    const hostToolCalls: AgentToolCallRecord[] = []
    const toolFilter = this.buildToolFilter(req, sessionParentRouterId)
    const allowedMcpToolNames = new Set(
      this.toolRegistry.listAllowed(toolFilter).map((t) => toMcpToolName(t.name))
    )
    const suppressedAcpToolIds = new Set<string>()

    const emit = (ev: AgentEvent) => {
      if (ev.type === 'tool-call' && isMirroredHostMcpAcpTool(ev.toolCall, allowedMcpToolNames)) {
        suppressedAcpToolIds.add(ev.toolCall.id)
        return
      }
      if (
        (ev.type === 'tool-progress' || ev.type === 'tool-result') &&
        suppressedAcpToolIds.has(ev.toolCallId)
      ) {
        return
      }
      if (ev.type === 'text-delta') textBuffer += ev.delta
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        terminalEmitted = true
      }
      timelineBlocks = applyAgentEventToBlocks(timelineBlocks, ev)
      this.emitAgentEvent(ev)
    }

    const persistAssistantMessage = async () => {
      if (persisted) return
      const textContent =
        timelineBlocks
          .filter((b): b is Extract<AgentMessageBlock, { kind: 'text' }> => b.kind === 'text')
          .map((b) => b.text)
          .join('\n\n') || textBuffer
      const reasoningContent = timelineBlocks
        .filter((b): b is Extract<AgentMessageBlock, { kind: 'thought' }> => b.kind === 'thought')
        .map((b) => b.text)
        .join('\n\n')
      const allToolCalls = timelineBlocks
        .filter(
          (b): b is Extract<AgentMessageBlock, { kind: 'tool-call' }> => b.kind === 'tool-call'
        )
        .map((b) => b.toolCall)
      if (timelineBlocks.length === 0 && !textContent.trim()) return
      persisted = true
      await this.sessionStore.appendMessage(run.sessionId, {
        role: 'assistant',
        content: textContent,
        ...(reasoningContent ? { reasoning: reasoningContent } : {}),
        ...(allToolCalls.length > 0 ? { toolCalls: allToolCalls } : {}),
        ...(timelineBlocks.length > 0 ? { blocks: timelineBlocks } : {}),
        runtimeId: run.runtimeId,
        ...(req.model ? { model: req.model } : {}),
      })
    }

    try {
      if (run.controller.signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          ts: Date.now(),
        })
        return
      }

      const mcpDecl = await this.loopbackMcp.bindSession(run.sessionId, {
        listTools: () => this.toolRegistry.listAllowed(toolFilter),
        resolveHostToolName: (mcpName) =>
          this.toolRegistry.listSummaries().find((t) => toMcpToolName(t.name) === mcpName)?.name,
        executeTool: (hostToolName, args) =>
          this.executeHostToolForExternalRun(
            run,
            req,
            cfg,
            toolFilter,
            hostToolName,
            args,
            sessionParentRouterId,
            hostToolCalls,
            emit
          ),
      })

      if (run.controller.signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          ts: Date.now(),
        })
        return
      }

      await adapter.sendTurn(
        {
          sessionId: run.sessionId,
          runId: run.runId,
          prompt: req.prompt,
          model: req.model,
          reasoningEffort: req.reasoningEffort,
          activeDisplayId: req.activeDisplayId,
          workspaceCwd: workspace?.rootPath,
          attachments: req.attachments,
          mcpServers: [mcpDecl],
          systemPrompt: req.internalRouterRun?.systemPrompt,
        },
        emit,
        run.controller.signal
      )
      await persistAssistantMessage()
      if (!terminalEmitted) {
        emit({
          type: 'run-done',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          finalText: textBuffer,
          steps: 1,
          ts: Date.now(),
        })
      }
    } catch (err) {
      await persistAssistantMessage().catch(() => undefined)
      if (run.controller.signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          ts: Date.now(),
        })
        return
      }
      emit({
        type: 'run-error',
        sessionId: run.sessionId,
        runId: run.runId,
        runtimeId: run.runtimeId,
        error: err instanceof Error ? err.message : String(err),
        fallbackRuntimeId: 'builtin',
        ts: Date.now(),
      })
    } finally {
      this.loopbackMcp.clearActiveRun(run.sessionId)
    }
  }

  private buildSystemPrompt(
    cfg: AgentConfig,
    memories: AgentMemoryEntry[],
    activeDisplayId?: string,
    workspace?: AgentWorkspace | null
  ): string {
    const snap = this.ownerCtx.inspectHost.getSnapshot()
    const displays = this.ownerCtx.hostDeps.listDisplays?.() ?? []
    const compactPlugins = snap.installedPlugins.map((p) => ({
      id: p.id,
      name: p.name,
      tier: p.tier,
      status: p.status,
    }))
    const compactDisplays = displays.map((d) => ({
      id: d.id,
      key: d.displayKey,
      primary: d.isPrimary,
      boundsDip: d.boundsDip,
      scaleFactor: d.scaleFactor,
    }))

    const lines = [
      '你是 superagent 统一桌面智体（ctx.agent），运行于 Windows 桌面微内核宿主中。',
      '请简洁、准确地用中文协助用户操控窗口、切换主题、创建/魔改/修复桌面挂件、管理记忆或调用已连接的 MCP 工具。',
      '安全规则：',
      '- 对 mutate / dangerous 操作先说明意图；若工具返回 deniedByUser: true，不得重复强行调用，应说明替代方案或询问用户。',
      '- 连续以相同参数调用工具失败时，请更换策略或参数，不要机械重试。',
      `当前环境快照: ${JSON.stringify({
        activeDisplayId,
        displays: compactDisplays,
        themePreset: snap.themeTokens.presetId,
        llm: snap.llmProvider,
        plugins: compactPlugins,
      })}`,
    ]

    if (workspace) {
      lines.push(
        `当前会话工作区: ${JSON.stringify({
          id: workspace.id,
          name: workspace.name,
          rootPath: workspace.rootPath,
        })}`
      )
    }

    if (cfg.memoryEnabled && memories.length > 0) {
      lines.push(
        `已召回用户长期记忆:\n${memories.map((m) => `- [${m.id}] ${m.text}`).join('\n')}`
      )
    }

    return lines.join('\n')
  }

  private async requestApproval(
    run: ActiveRunState,
    cfg: AgentConfig,
    toolCallId: string,
    tool: AgentTool,
    args: unknown
  ): Promise<AgentApprovalDecision | 'cancelled'> {
    if (tool.risk === 'read') return 'allow-once'

    const isUntrusted = run.trustLevel === 'untrusted-trigger'
    let effectivePolicy: AgentApprovalPolicy = run.approvalPolicyOverride ?? cfg.approvalPolicy
    // P1-1：外部不可信触发源污点降权——最高钳制在 balanced，绝不在 trusted 下自动放行 mutate。
    if (isUntrusted && effectivePolicy === 'trusted') {
      effectivePolicy = 'balanced'
    }

    if (tool.risk === 'mutate') {
      if (effectivePolicy === 'trusted' && !isUntrusted) return 'allow-once'
      if (effectivePolicy === 'balanced' && !isUntrusted) {
        const allowed = this.state.sessionAllowedMutateTools.get(run.sessionId)
        if (allowed?.has(tool.name)) return 'allow-once'
      }
    }

    // `dangerous` 风险级别或不可信触发来源始终要求逐次确认。
    const approvalId = `apr-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
    const approvalSummary = summarizeArgs(args)
    const approvalReq: AgentApprovalRequest = {
      approvalId,
      sessionId: run.sessionId,
      runId: run.runId,
      toolCallId,
      toolName: tool.name,
      source: tool.source,
      risk: tool.risk,
      args,
      summary: approvalSummary,
      allowSessionOption:
        tool.risk === 'mutate' && effectivePolicy === 'balanced' && !isUntrusted,
      createdAt: Date.now(),
    }

    run.status = 'waiting-approval'
    run.pendingApprovalId = approvalId
    run.pendingApprovalSummary = approvalSummary
    const decisionPromise = new Promise<AgentApprovalDecision | 'cancelled'>((resolve) => {
      this.state.pendingApprovals.set(approvalId, { req: approvalReq, resolve })
    })
    this.emitAgentEvent({
      type: 'approval-required',
      sessionId: run.sessionId,
      runId: run.runId,
      approval: approvalReq,
      ts: Date.now(),
    })
    this.broadcastStatus()

    const decision = await decisionPromise

    run.status = 'running'
    run.pendingApprovalId = undefined
    run.pendingApprovalSummary = undefined
    this.broadcastStatus()
    this.emitAgentEvent({
      type: 'approval-resolved',
      sessionId: run.sessionId,
      runId: run.runId,
      approvalId,
      decision,
      ts: Date.now(),
    })
    await this.sessionStore.recordApproval(run.sessionId, {
      approvalId,
      toolName: tool.name,
      source: tool.source,
      risk: tool.risk,
      argsSummary: approvalReq.summary,
      decision,
      ts: Date.now(),
    })

    return decision
  }

  private async runBuiltinLoop(
    run: ActiveRunState,
    req: AgentSendMessageRequest,
    cfg: AgentConfig,
    workspace?: AgentWorkspace | null,
    sessionParentRouterId?: string
  ): Promise<void> {
    const routerSpec = req.internalRouterRun
    const toolFilter = this.buildToolFilter(req, sessionParentRouterId)
    const memories =
      !routerSpec && cfg.memoryEnabled
        ? await this.sessionStore.recall(req.prompt, 6)
        : []
    const systemPrompt = routerSpec
      ? routerSpec.systemPrompt
      : this.buildSystemPrompt(cfg, memories, req.activeDisplayId, workspace)
    const toolDefs = this.toolRegistry.toLlmToolDefinitions(toolFilter)
    const maxSteps = Math.max(1, routerSpec?.maxSteps ?? cfg.maxSteps ?? 12)
    const failureCounts = new Map<string, number>()

    const historyMessages = await this.sessionStore.prepareModelContext(
      run.sessionId,
      cfg.contextBudgetChars ?? 48000
    )
    const workingMessages: LlmMessage[] = [
      { role: 'system', content: systemPrompt },
      ...historyMessages,
    ]

    let finalText = ''

    for (let step = 1; step <= maxSteps; step++) {
      if (run.controller.signal.aborted) {
        throw new Error('Cancelled')
      }
      run.step = step
      this.broadcastStatus()

      const effectiveModelLabel =
        req.model ??
        (req.providerId
          ? this.ownerCtx.llm.listProviders().find((p) => p.id === req.providerId)?.model
          : undefined) ??
        this.ownerCtx.llm.getActiveProvider().model

      const llmRes = await this.ownerCtx.llm.chatStream(
        {
          messages: workingMessages,
          tools: toolDefs,
          providerId: req.providerId,
          model: req.model,
          reasoningEffort: req.reasoningEffort,
        },
        {
          onDelta: (delta) => {
            this.emitAgentEvent({
              type: 'text-delta',
              sessionId: run.sessionId,
              runId: run.runId,
              delta,
              ts: Date.now(),
            })
          },
          onReasoningDelta: (delta) => {
            this.emitAgentEvent({
              type: 'reasoning-delta',
              sessionId: run.sessionId,
              runId: run.runId,
              delta,
              ts: Date.now(),
            })
          },
        },
        run.controller.signal
      )

      if (llmRes.toolCalls.length === 0) {
        finalText = llmRes.content
        const finalBlocks: AgentMessageBlock[] = []
        if (llmRes.reasoning && llmRes.reasoning.trim()) {
          finalBlocks.push({
            kind: 'thought',
            id: `blk-${run.runId}-s${step}-th`,
            text: llmRes.reasoning,
          })
        }
        if (llmRes.content && llmRes.content.trim()) {
          finalBlocks.push({
            kind: 'text',
            id: `blk-${run.runId}-s${step}-tx`,
            text: llmRes.content,
          })
        }
        await this.sessionStore.appendMessage(run.sessionId, {
          role: 'assistant',
          content: llmRes.content,
          reasoning: llmRes.reasoning,
          ...(finalBlocks.length > 0 ? { blocks: finalBlocks } : {}),
          runtimeId: run.runtimeId,
          model: effectiveModelLabel,
        })
        this.emitAgentEvent({
          type: 'step-done',
          sessionId: run.sessionId,
          runId: run.runId,
          step,
          finishReason: llmRes.finishReason,
          ts: Date.now(),
        })
        this.emitAgentEvent({
          type: 'run-done',
          sessionId: run.sessionId,
          runId: run.runId,
          runtimeId: run.runtimeId,
          finalText,
          steps: step,
          ts: Date.now(),
        })
        return
      }

      const callRecords: AgentToolCallRecord[] = []
      const parsedCalls: Array<{
        id: string
        name: string
        rawArgs: string
        args: unknown
        tool?: AgentTool
        record: AgentToolCallRecord
      }> = []

      for (const tc of llmRes.toolCalls) {
        let parsed: unknown = {}
        try {
          parsed = tc.function.arguments ? JSON.parse(tc.function.arguments) : {}
        } catch {
          parsed = tc.function.arguments
        }
        const registered = this.toolRegistry.get(tc.function.name)
        const meta = deriveToolCallMeta(tc.function.name, parsed)
        const record: AgentToolCallRecord = {
          id: tc.id,
          name: tc.function.name,
          source: registered?.source ?? 'builtin',
          risk: registered?.risk ?? 'mutate',
          kind: meta.kind,
          ...(meta.summary ? { summary: meta.summary } : {}),
          args: parsed,
          status: 'pending',
        }
        callRecords.push(record)
        parsedCalls.push({
          id: tc.id,
          name: tc.function.name,
          rawArgs: tc.function.arguments,
          args: parsed,
          tool: registered,
          record,
        })
        this.emitAgentEvent({
          type: 'tool-call',
          sessionId: run.sessionId,
          runId: run.runId,
          step,
          toolCall: record,
          ts: Date.now(),
        })
      }

      workingMessages.push({
        role: 'assistant',
        content: llmRes.content || null,
        toolCalls: llmRes.toolCalls,
      })
      const stepBlocks: AgentMessageBlock[] = []
      if (llmRes.reasoning && llmRes.reasoning.trim()) {
        stepBlocks.push({
          kind: 'thought',
          id: `blk-${run.runId}-s${step}-th`,
          text: llmRes.reasoning,
        })
      }
      if (llmRes.content && llmRes.content.trim()) {
        stepBlocks.push({
          kind: 'text',
          id: `blk-${run.runId}-s${step}-tx`,
          text: llmRes.content,
        })
      }
      for (const rec of callRecords) {
        stepBlocks.push({ kind: 'tool-call', toolCall: rec })
      }
      const savedAssistant = await this.sessionStore.appendMessage(run.sessionId, {
        role: 'assistant',
        content: llmRes.content,
        reasoning: llmRes.reasoning,
        toolCalls: callRecords,
        blocks: stepBlocks,
        runtimeId: run.runtimeId,
        model: effectiveModelLabel,
      })

      try {
      for (const item of parsedCalls) {
        if (run.controller.signal.aborted) {
          throw new Error('Cancelled')
        }
        const startedAt = Date.now()
        let toolOutputPayload: unknown
        let ok = false
        let truncated = false
        let errText: string | undefined

        if (!item.tool) {
          errText = `未找到工具: ${item.name}`
          toolOutputPayload = { ok: false, error: errText }
          item.record.status = 'error'
          item.record.error = errText
        } else if (!this.toolRegistry.isToolAllowed(item.tool, toolFilter)) {
          errText = `当前上下文无权调用工具: ${item.name}`
          toolOutputPayload = { ok: false, code: 'TOOL_FORBIDDEN', error: errText }
          item.record.status = 'error'
          item.record.error = errText
        } else {
          const check = validateToolInput(item.tool.inputSchema, item.args)
          if (!check.ok) {
            errText = check.error
            toolOutputPayload = { ok: false, error: errText }
            item.record.status = 'error'
            item.record.error = errText
          } else {
            const decision = await this.requestApproval(
              run,
              cfg,
              item.id,
              item.tool,
              check.value
            )
            if (decision === 'cancelled' || run.controller.signal.aborted) {
              item.record.status = 'cancelled'
              throw new Error('Cancelled')
            }
            if (decision === 'deny') {
              item.record.status = 'denied'
              errText = '用户拒绝执行此操作'
              toolOutputPayload = {
                ok: false,
                deniedByUser: true,
                toolName: item.name,
                message: errText,
              }
            } else {
              item.record.status = 'running'
              try {
                const rawResult = await executeToolWithTimeout(
                  item.tool,
                  check.value,
                  {
                    sessionId: run.sessionId,
                    runId: run.runId,
                    activeDisplayId: req.activeDisplayId,
                    signal: run.controller.signal,
                    callerKind: routerSpec ? 'router' : 'worker',
                    routerId:
                      routerSpec?.routerId ??
                      req.callerRouterId ??
                      sessionParentRouterId,
                    traceId: routerSpec?.traceId ?? req.traceId,
                    correlationId: routerSpec?.correlationId ?? req.correlationId,
                    depth: routerSpec?.depth ?? req.depth ?? 0,
                    visitedRouterIds:
                      routerSpec?.visitedRouterIds ?? req.visitedRouterIds,
                    trustLevel: run.trustLevel,
                    emitProgress: (message) => {
                      this.emitAgentEvent({
                        type: 'tool-progress',
                        sessionId: run.sessionId,
                        runId: run.runId,
                        toolCallId: item.id,
                        toolName: item.name,
                        message,
                        ts: Date.now(),
                      })
                    },
                  },
                  item.tool.timeoutMs ?? 30000
                )
                const trunc = truncateToolOutput(
                  rawResult,
                  cfg.toolOutputMaxBytes ?? 16384
                )
                toolOutputPayload = trunc.value
                truncated = trunc.truncated
                ok = true
                item.record.status = 'ok'
                item.record.result = trunc.value
                item.record.truncated = truncated
              } catch (err) {
                if (run.controller.signal.aborted) throw err
                errText = err instanceof Error ? err.message : String(err)
                toolOutputPayload = { ok: false, error: errText }
                item.record.status = 'error'
                item.record.error = errText
              }
            }
          }
        }

        const durationMs = Date.now() - startedAt
        item.record.durationMs = durationMs

        // 防死循环重复失败保护（连续 2 次相同参数调用失败）
        const sigKey = `${item.name}:${canonicalizeToolArgs(item.args)}`
        let serializedOutput =
          typeof toolOutputPayload === 'string'
            ? toolOutputPayload
            : JSON.stringify(toolOutputPayload)
        if (!ok && item.record.status !== 'denied') {
          const nextCount = (failureCounts.get(sigKey) ?? 0) + 1
          failureCounts.set(sigKey, nextCount)
          if (nextCount >= 2) {
            serializedOutput = `${serializedOutput}\n[防死循环提示] 你已连续 ${nextCount} 次以相同参数调用工具 "${item.name}" 并失败。请立即更换策略、修正参数或向用户说明阻塞原因，不要继续重复同一调用。`
          }
        } else {
          failureCounts.delete(sigKey)
        }

        workingMessages.push({
          role: 'tool',
          toolCallId: item.id,
          name: item.name,
          content: serializedOutput,
        })
        await this.sessionStore.appendMessage(run.sessionId, {
          role: 'tool',
          toolCallId: item.id,
          toolName: item.name,
          content: serializedOutput,
          runtimeId: run.runtimeId,
        })
        this.emitAgentEvent({
          type: 'tool-result',
          sessionId: run.sessionId,
          runId: run.runId,
          step,
          toolCallId: item.id,
          toolName: item.name,
          ok,
          result: ok ? toolOutputPayload : undefined,
          error: errText,
          truncated,
          durationMs,
          ts: Date.now(),
        })
      }
      } finally {
        const updatedStepBlocks: AgentMessageBlock[] = stepBlocks.map((b) =>
          b.kind === 'tool-call'
            ? {
                kind: 'tool-call',
                toolCall: callRecords.find((r) => r.id === b.toolCall.id) ?? b.toolCall,
              }
            : b
        )
        await this.sessionStore
          .updateMessage(run.sessionId, savedAssistant.id, {
            toolCalls: callRecords,
            blocks: updatedStepBlocks,
          })
          .catch(() => undefined)
      }

      this.emitAgentEvent({
        type: 'step-done',
        sessionId: run.sessionId,
        runId: run.runId,
        step,
        finishReason: llmRes.finishReason,
        ts: Date.now(),
      })
    }

    const fallbackMsg = `已达到最大执行步数上限 (${maxSteps} 步)，已暂停当前任务。你可以继续补充说明让我接着处理。`
    await this.sessionStore.appendMessage(run.sessionId, {
      role: 'assistant',
      content: fallbackMsg,
      runtimeId: run.runtimeId,
    })
    this.emitAgentEvent({
      type: 'run-done',
      sessionId: run.sessionId,
      runId: run.runId,
      runtimeId: run.runtimeId,
      finalText: fallbackMsg,
      steps: maxSteps,
      ts: Date.now(),
    })
  }
}
