import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_AGENT_CONFIG,
  canonicalizeToolArgs,
  truncateToolOutput,
  type AcpTestResult,
  type AgentApprovalDecision,
  type AgentApprovalRequest,
  type AgentConfig,
  type AgentEvent,
  type AgentMemoryEntry,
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
  type TrialMountResult,
} from '@superagent/shared'
import type {
  AgentRuntimeAdapter,
  AgentSendMessageRequest,
  AgentServiceContract,
  AgentTool,
} from '@superagent/host-kernel'
import { AgentSessionStore } from './session-store'
import {
  AgentToolRegistry,
  registerBuiltinDesktopTools,
  syncPluginAgentTools,
  validateToolInput,
} from './tool-registry'
import { WidgetPipelineEngine, type TrialRunnerFn } from './widget-pipeline'
import { McpClientManager, type McpClientFactory } from './mcp-manager'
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

function createTimeoutError(toolName: string, timeoutMs: number): Error {
  return new Error(`工具 ${toolName} 执行超时 (${timeoutMs}ms)`)
}

function withTimeout<T>(promise: Promise<T>, toolName: string, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(createTimeoutError(toolName, timeoutMs)), timeoutMs)
    promise.then(
      (val) => {
        clearTimeout(timer)
        resolve(val)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}

/**
 * Unified Desktop Agent service (`ctx.agent`).
 * Orchestrates the streaming ReAct / Tool-Use loop, tiered approval gateway,
 * atomic session/memory persistence, MCP Client servers, external Runtime adapters,
 * and the absorbed JIT widget creation/modification/repair pipeline.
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

  private readonly ownerCtx: Context
  private readonly state: {
    activeRuns: Map<string, ActiveRunState>
    pendingApprovals: Map<string, PendingApprovalEntry>
    sessionAllowedMutateTools: Map<string, Set<string>>
    runtimes: Map<string, AgentRuntimeAdapter>
    acpAdapters: Map<string, { adapter: AcpRuntimeAdapter; configJson: string }>
    acpConnectionFactory: AcpConnectionFactory | null
    disposed: boolean
  } = {
    activeRuns: new Map(),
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

    registerBuiltinDesktopTools(ctx, this.toolRegistry, {
      sessionStore: this.sessionStore,
      widgetPipeline: this.widgetPipeline,
    })
    syncPluginAgentTools(ctx, this.toolRegistry)

    this.registerRuntime({
      id: 'builtin',
      label: 'superagent 内置智体',
      kind: 'builtin',
      isAvailable: async () => ({ ok: true }),
      sendTurn: async () => {
        // Handled directly by runBuiltinLoop inside AgentService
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
    // Force rebuild of existing ACP adapters so the test factory takes effect immediately.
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
    gw.expose('agent.sendMessage', (req: AgentSendMessageRequest) => this.sendMessage(req))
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
      (opts?: { title?: string; runtimeId?: string; workspaceId?: string }) =>
        this.createSession(opts)
    )
    gw.expose('agent.renameSession', (sessionId: string, title: string) =>
      this.renameSession(sessionId, title)
    )
    gw.expose('agent.pinSession', (sessionId: string, pinned: boolean) =>
      this.pinSession(sessionId, pinned)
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
      }) => this.createWorkspace(input)
    )
    gw.expose(
      'agent.updateWorkspace',
      (
        id: string,
        patch: Partial<
          Pick<
            AgentWorkspace,
            'name' | 'rootPath' | 'color' | 'defaultRuntimeId' | 'defaultModelId' | 'collapsed' | 'sortOrder'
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
        nextAgent.agents = {
          ...(prevAgent.agents ?? {}),
          ...patch.agents,
        }
      }
      cur.agent = nextAgent
      return cur
    })
    const next = await this.getConfig()
    this.syncExternalRuntimes(next)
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

  createSession(opts?: {
    title?: string
    runtimeId?: string
    workspaceId?: string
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
        'name' | 'rootPath' | 'color' | 'defaultRuntimeId' | 'defaultModelId' | 'collapsed' | 'sortOrder'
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

  async deleteSession(sessionId: string): Promise<boolean> {
    this.state.sessionAllowedMutateTools.delete(sessionId)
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
    if (!run) return false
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

  async emergencyStopAndCleanup(): Promise<void> {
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
    await Promise.allSettled([...externalCancels, this.mcpManager.disposeAll()])
    for (const entry of this.state.acpAdapters.values()) {
      entry.adapter.dispose()
    }
    this.broadcastStatus()
  }

  async sendMessage(
    req: AgentSendMessageRequest
  ): Promise<{ sessionId: string; runId: string; runtimeId: string }> {
    const prompt = req.prompt.trim()
    if (!prompt) throw new Error('消息内容不能为空')

    const cfg = await this.getConfig()
    const effectiveReq: AgentSendMessageRequest = { ...req }
    if (req.role === 'search' && !req.runtimeId && !req.providerId) {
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
        // The binding owns the search agent's thinking effort, so a stale per-message value
        // from the composer pill can never override it. Unset / 'default' = model default.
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
    const runId = `run-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
    const controller = new AbortController()
    const adapter = this.state.runtimes.get(runtimeId)

    await this.sessionStore.appendMessage(session.id, {
      role: 'user',
      content: prompt,
      runtimeId,
    })

    const runState: ActiveRunState = {
      runId,
      sessionId: session.id,
      runtimeId,
      status: 'running',
      step: 0,
      startedAt: Date.now(),
      controller,
      externalAdapter: adapter && adapter.kind === 'external' ? adapter : undefined,
    }
    this.state.activeRuns.set(runId, runState)
    this.emitAgentEvent({
      type: 'run-start',
      sessionId: session.id,
      runId,
      runtimeId,
      ts: Date.now(),
    })
    this.broadcastStatus()

    // Execute in background so closing overlayWindow never aborts an active run.
    void this.executeRun(runState, effectiveReq, cfg, adapter, workspace).catch((err) => {
      console.error('[agent] unexpected run failure:', err)
    })

    return { sessionId: session.id, runId, runtimeId }
  }

  private async executeRun(
    run: ActiveRunState,
    req: AgentSendMessageRequest,
    cfg: AgentConfig,
    adapter?: AgentRuntimeAdapter,
    workspace?: AgentWorkspace | null
  ): Promise<void> {
    try {
      if (adapter && adapter.kind === 'external') {
        await this.runExternalAdapter(run, req, adapter, workspace)
      } else {
        await this.runBuiltinLoop(run, req, cfg, workspace)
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
      this.broadcastStatus()
    }
  }

  private async runExternalAdapter(
    run: ActiveRunState,
    req: AgentSendMessageRequest,
    adapter: AgentRuntimeAdapter,
    workspace?: AgentWorkspace | null
  ): Promise<void> {
    let textBuffer = ''
    let terminalEmitted = false

    const emit = (ev: AgentEvent) => {
      if (ev.type === 'text-delta') textBuffer += ev.delta
      if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
        terminalEmitted = true
      }
      this.emitAgentEvent(ev)
    }

    try {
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
        },
        emit,
        run.controller.signal
      )
      if (textBuffer.trim()) {
        await this.sessionStore.appendMessage(run.sessionId, {
          role: 'assistant',
          content: textBuffer,
          runtimeId: run.runtimeId,
        })
      }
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

    if (tool.risk === 'mutate') {
      if (cfg.approvalPolicy === 'trusted') return 'allow-once'
      if (cfg.approvalPolicy === 'balanced') {
        const allowed = this.state.sessionAllowedMutateTools.get(run.sessionId)
        if (allowed?.has(tool.name)) return 'allow-once'
      }
    }

    // `dangerous` ALWAYS requires per-call confirmation with `allowSessionOption: false`.
    const approvalId = `apr-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`
    const approvalReq: AgentApprovalRequest = {
      approvalId,
      sessionId: run.sessionId,
      runId: run.runId,
      toolCallId,
      toolName: tool.name,
      source: tool.source,
      risk: tool.risk,
      args,
      summary: summarizeArgs(args),
      allowSessionOption: tool.risk === 'mutate' && cfg.approvalPolicy === 'balanced',
      createdAt: Date.now(),
    }

    run.status = 'waiting-approval'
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
    workspace?: AgentWorkspace | null
  ): Promise<void> {
    const memories = cfg.memoryEnabled
      ? await this.sessionStore.recall(req.prompt, 6)
      : []
    const systemPrompt = this.buildSystemPrompt(cfg, memories, req.activeDisplayId, workspace)
    const toolDefs = this.toolRegistry.toLlmToolDefinitions()
    const maxSteps = Math.max(1, cfg.maxSteps ?? 12)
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
        await this.sessionStore.appendMessage(run.sessionId, {
          role: 'assistant',
          content: llmRes.content,
          reasoning: llmRes.reasoning,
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
        const record: AgentToolCallRecord = {
          id: tc.id,
          name: tc.function.name,
          source: registered?.source ?? 'builtin',
          risk: registered?.risk ?? 'mutate',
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
      await this.sessionStore.appendMessage(run.sessionId, {
        role: 'assistant',
        content: llmRes.content,
        reasoning: llmRes.reasoning,
        toolCalls: callRecords,
        runtimeId: run.runtimeId,
        model: effectiveModelLabel,
      })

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
                const rawResult = await withTimeout(
                  item.tool.execute(check.value, {
                    sessionId: run.sessionId,
                    runId: run.runId,
                    activeDisplayId: req.activeDisplayId,
                    signal: run.controller.signal,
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
                  }),
                  item.name,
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

        // Anti-loop duplicate-failure guard (2 consecutive identical failed calls)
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
