import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import {
  ClientApp,
  PROTOCOL_VERSION,
  ndJsonStream,
  type InitializeResponse,
  type NewSessionResponse,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from '@agentclientprotocol/sdk'
import {
  expandEnvPlaceholders,
  type AcpTestResult,
  type AgentApprovalDecision,
  type AgentEvent,
  type AgentExternalRuntimeConfig,
  type AgentToolCallRecord,
  type ProviderModelOption,
  type ProviderModelsResponse,
  type ReasoningOptionItem,
} from '@superagent/shared'
import type { AgentRuntimeAdapter } from '@superagent/host-kernel'

export interface AcpConnectionLike {
  readonly pid?: number
  request<T = unknown>(method: string, params: unknown): Promise<T>
  notify(method: string, params: unknown): Promise<void>
  close(): void
}

export interface AcpHandlers {
  onSessionUpdate: (notification: SessionNotification) => void
  onPermissionRequest: (req: RequestPermissionRequest) => Promise<RequestPermissionResponse>
}

export type AcpConnectionFactory = (
  runtimeId: string,
  config: AgentExternalRuntimeConfig,
  handlers: AcpHandlers
) => Promise<AcpConnectionLike>

export type AcpPermissionBridge = (params: {
  runtimeId: string
  sessionId: string
  runId: string
  toolCallId: string
  toolName: string
  args: unknown
  summary: string
}) => Promise<AgentApprovalDecision | 'cancelled'>

function extractChunkText(content: unknown): string {
  if (!content || typeof content !== 'object') return ''
  const block = content as { type?: string; text?: string }
  return block.type === 'text' && typeof block.text === 'string' ? block.text : ''
}

function summarizeToolContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const lines: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as { type?: string; content?: { type?: string; text?: string }; path?: string }
    if (rec.type === 'content' && rec.content?.type === 'text' && rec.content.text) {
      lines.push(rec.content.text)
    } else if (rec.type === 'diff' && rec.path) {
      lines.push(`diff: ${rec.path}`)
    }
  }
  return lines.join('\n')
}

async function defaultAcpConnectionFactory(
  _runtimeId: string,
  config: AgentExternalRuntimeConfig,
  handlers: AcpHandlers
): Promise<AcpConnectionLike> {
  if (!config.command?.trim()) {
    throw new Error('ACP 智能体缺少 command 启动命令配置')
  }
  const expandedArgs = (config.args ?? []).map((a) => expandEnvPlaceholders(a, process.env))
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  for (const [k, v] of Object.entries(config.env ?? {})) {
    env[k] = expandEnvPlaceholders(v, process.env)
  }
  const cwd = config.cwd ? expandEnvPlaceholders(config.cwd, process.env) : process.cwd()

  const proc: ChildProcessWithoutNullStreams = spawn(config.command.trim(), expandedArgs, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
    windowsHide: true,
  })

  // Prevent unhandled stream errors from crashing main process
  proc.stdin.on('error', () => undefined)
  proc.stdout.on('error', () => undefined)
  proc.stderr.on('data', () => undefined)

  const stream = ndJsonStream(
    Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>
  )

  const app = new ClientApp()
    .onNotification('session/update', (ctx) => {
      handlers.onSessionUpdate(ctx.params)
    })
    .onRequest('session/request_permission', async (ctx) => {
      return handlers.onPermissionRequest(ctx.params)
    })

  const conn = app.connect(stream)

  return {
    pid: proc.pid,
    request<T = unknown>(method: string, params: unknown): Promise<T> {
      return conn.agent.request(method as never, params as never) as Promise<T>
    },
    notify(method: string, params: unknown): Promise<void> {
      return conn.agent.notify(method as never, params as never)
    },
    close() {
      try {
        conn.close()
      } catch {
        // ignore close race
      }
      if (!proc.killed) {
        try {
          proc.kill()
        } catch {
          // ignore already exited
        }
      }
    },
  }
}

const FALLBACK_ACP_MODELS: ProviderModelOption[] = [
  { id: 'default', label: '默认模型（跟随智能体）' },
]

function extractAcpConfigOptions(resp: unknown): {
  models: ProviderModelOption[]
  modelConfigId: string
  reasoningOptions: ReasoningOptionItem[]
  reasoningConfigId: string
  currentReasoning?: string
} {
  const models: ProviderModelOption[] = []
  const seenModels = new Set<string>()
  let modelConfigId = 'model'

  const reasoningOptions: ReasoningOptionItem[] = []
  const seenReasoning = new Set<string>()
  let reasoningConfigId = 'reasoning_effort'
  let currentReasoning: string | undefined

  const pushModel = (id: unknown, label?: unknown) => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (!trimmed || seenModels.has(trimmed)) return
    seenModels.add(trimmed)
    models.push({
      id: trimmed,
      label: typeof label === 'string' && label.trim() ? label.trim() : trimmed,
    })
  }

  const pushReasoning = (id: unknown, label?: unknown, desc?: unknown) => {
    if (typeof id !== 'string') return
    const trimmed = id.trim()
    if (seenReasoning.has(trimmed)) return
    seenReasoning.add(trimmed)
    reasoningOptions.push({
      id: trimmed,
      label: typeof label === 'string' && label.trim() ? label.trim() : trimmed || '默认',
      ...(typeof desc === 'string' && desc.trim() ? { desc: desc.trim() } : {}),
    })
  }

  if (resp && typeof resp === 'object') {
    const rec = resp as {
      configOptions?: Array<{
        id?: string
        configId?: string
        category?: string
        currentValue?: unknown
        options?: Array<Record<string, unknown>>
      }>
      models?: {
        availableModels?: Array<{ modelId?: string; id?: string; name?: string }>
      }
    }

    if (Array.isArray(rec.configOptions)) {
      for (const opt of rec.configOptions) {
        const key = opt?.category || opt?.id || opt?.configId
        const isModelOpt = key === 'model' || opt?.id === 'model' || opt?.configId === 'model'
        const isReasoningOpt =
          opt?.category === 'thought_level' ||
          opt?.id === 'reasoning_effort' ||
          opt?.id === 'thought_level' ||
          opt?.configId === 'reasoning_effort' ||
          opt?.configId === 'thought_level'

        if (isModelOpt) {
          modelConfigId = opt.id || opt.configId || 'model'
          if (Array.isArray(opt.options)) {
            for (const entry of opt.options) {
              if (!entry || typeof entry !== 'object') continue
              if (Array.isArray(entry.options)) {
                for (const sub of entry.options as Array<{ value?: string; name?: string }>) {
                  pushModel(sub?.value, sub?.name)
                }
              } else {
                pushModel(entry.value, entry.name)
              }
            }
          }
        } else if (isReasoningOpt) {
          reasoningConfigId = opt.id || opt.configId || 'reasoning_effort'
          if (typeof opt.currentValue === 'string') {
            currentReasoning = opt.currentValue
          }
          if (Array.isArray(opt.options)) {
            for (const entry of opt.options) {
              if (!entry || typeof entry !== 'object') continue
              if (Array.isArray(entry.options)) {
                for (const sub of entry.options as Array<{
                  value?: string
                  name?: string
                  description?: string
                }>) {
                  pushReasoning(sub?.value, sub?.name, sub?.description)
                }
              } else {
                pushReasoning(entry.value, entry.name, entry.description)
              }
            }
          }
        }
      }
    }

    if (Array.isArray(rec.models?.availableModels)) {
      for (const item of rec.models.availableModels) {
        pushModel(item?.modelId ?? item?.id, item?.name)
      }
    }
  }

  return {
    models,
    modelConfigId,
    reasoningOptions,
    reasoningConfigId,
    currentReasoning,
  }
}

type ExtractedAcpConfig = ReturnType<typeof extractAcpConfigOptions>

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} 超时 (${timeoutMs}ms)`)), timeoutMs)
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
 * ACP (Agent Client Protocol) runtime adapter built on the official
 * `@agentclientprotocol/sdk` (`ClientApp` + `ndJsonStream`).
 * Bridges external coding agents (e.g. OpenCode, Claude Code ACP, custom stdio ACP agents)
 * directly into `ctx.agent`'s streaming event log and inline permission approval cards.
 */
export class AcpRuntimeAdapter implements AgentRuntimeAdapter {
  readonly id: string
  readonly label: string
  readonly kind = 'external' as const

  private readonly config: AgentExternalRuntimeConfig
  private readonly permissionBridge?: AcpPermissionBridge
  private readonly connectionFactory: AcpConnectionFactory
  private readonly sessionMap = new Map<string, string>() // localSessionId -> acpSessionId
  private readonly activeRunByAcpSession = new Map<
    string,
    { localSessionId: string; runId: string; emit: (ev: AgentEvent) => void }
  >()
  private readonly activeSessionByRun = new Map<string, string>() // runId -> acpSessionId
  private conn: AcpConnectionLike | null = null
  private initInfo: InitializeResponse | null = null
  private connectPromise: Promise<AcpConnectionLike> | null = null
  private cachedModels: ProviderModelOption[] | null = null
  private cachedModelConfigId = 'model'
  private cachedReasoningOptions: ReasoningOptionItem[] | null = null
  private cachedReasoningConfigId = 'reasoning_effort'
  private cachedCurrentReasoning: string | undefined = undefined
  /** Model the cached thought-level list belongs to (undefined = the agent's default model). */
  private cachedAppliedModelId: string | undefined = undefined

  constructor(opts: {
    id: string
    config: AgentExternalRuntimeConfig
    permissionBridge?: AcpPermissionBridge
    connectionFactory?: AcpConnectionFactory
  }) {
    this.id = opts.id
    this.config = opts.config
    this.label = opts.config.label?.trim() || `${opts.id} (ACP)`
    this.permissionBridge = opts.permissionBridge
    this.connectionFactory = opts.connectionFactory ?? defaultAcpConnectionFactory
  }

  getConfig(): AgentExternalRuntimeConfig {
    return this.config
  }

  async isAvailable(): Promise<{ ok: boolean; reason?: string }> {
    if (!this.config.enabled) {
      return { ok: false, reason: `${this.label} 未启用` }
    }
    if (!this.config.command?.trim()) {
      return { ok: false, reason: `${this.label} 缺少 command 启动命令` }
    }
    return { ok: true }
  }

  /**
   * Caches what an agent-reported `configOptions` list says about the session's models and
   * thought levels. `appliedModel` is the model that list is valid for (undefined = the
   * agent's default). Accepts a `session/new` response, a `session/set_config_option`
   * response or a `config_option_update` notification.
   */
  private rememberConfigOptions(resp: unknown, appliedModel: string | undefined): ExtractedAcpConfig {
    const extracted = extractAcpConfigOptions(resp)
    if (extracted.models.length > 0) {
      this.cachedModels = extracted.models
      this.cachedModelConfigId = extracted.modelConfigId
    }
    const rec = resp as { configOptions?: unknown } | null
    if (rec && Array.isArray(rec.configOptions)) {
      // An absent thought-level option means the current model has none: drop the stale list.
      const hasReasoning = extracted.reasoningOptions.length > 0
      this.cachedReasoningOptions = hasReasoning ? extracted.reasoningOptions : null
      this.cachedCurrentReasoning = hasReasoning ? extracted.currentReasoning : undefined
      if (hasReasoning) this.cachedReasoningConfigId = extracted.reasoningConfigId
      this.cachedAppliedModelId = appliedModel
    }
    return extracted
  }

  private handleSessionUpdate(notification: SessionNotification): void {
    const update = notification.update
    // The agent can replace the whole option list at any time (e.g. after a model switch),
    // including while no run is active.
    if (update?.sessionUpdate === 'config_option_update') {
      this.rememberConfigOptions(update, this.cachedAppliedModelId)
    }
    const active = this.activeRunByAcpSession.get(notification.sessionId)
    if (!active) return
    const ts = Date.now()

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = extractChunkText(update.content)
        if (text) {
          active.emit({
            type: 'text-delta',
            sessionId: active.localSessionId,
            runId: active.runId,
            delta: text,
            ts,
          })
        }
        break
      }
      case 'agent_thought_chunk': {
        const text = extractChunkText(update.content)
        if (text) {
          active.emit({
            type: 'reasoning-delta',
            sessionId: active.localSessionId,
            runId: active.runId,
            delta: text,
            ts,
          })
        }
        break
      }
      case 'tool_call': {
        const tc: AgentToolCallRecord = {
          id: update.toolCallId,
          name: update.name || update.title || 'acp.tool',
          source: 'acp',
          risk: 'mutate',
          args: update.rawInput ?? { title: update.title },
          status: 'running',
        }
        active.emit({
          type: 'tool-call',
          sessionId: active.localSessionId,
          runId: active.runId,
          step: 1,
          toolCall: tc,
          ts,
        })
        break
      }
      case 'tool_call_update': {
        const status = update.status
        const summary = summarizeToolContent(update.content)
        if (status === 'completed' || status === 'failed') {
          active.emit({
            type: 'tool-result',
            sessionId: active.localSessionId,
            runId: active.runId,
            step: 1,
            toolCallId: update.toolCallId,
            toolName: update.name || update.title || 'acp.tool',
            ok: status === 'completed',
            result: status === 'completed' ? (update.rawOutput ?? summary) : undefined,
            error: status === 'failed' ? (summary || 'ACP 工具执行失败') : undefined,
            durationMs: 0,
            ts,
          })
        } else if (summary || update.title) {
          active.emit({
            type: 'tool-progress',
            sessionId: active.localSessionId,
            runId: active.runId,
            toolCallId: update.toolCallId,
            toolName: update.name || update.title || 'acp.tool',
            message: summary || String(update.title),
            ts,
          })
        }
        break
      }
      default:
        break
    }
  }

  private async handlePermissionRequest(
    req: RequestPermissionRequest
  ): Promise<RequestPermissionResponse> {
    const active = this.activeRunByAcpSession.get(req.sessionId)
    if (!active || !this.permissionBridge) {
      return { outcome: { outcome: 'cancelled' } }
    }
    const decision = await this.permissionBridge({
      runtimeId: this.id,
      sessionId: active.localSessionId,
      runId: active.runId,
      toolCallId: req.toolCall.toolCallId,
      toolName: req.toolCall.name || req.toolCall.title || 'acp.permission',
      args: req.toolCall.rawInput ?? { title: req.toolCall.title },
      summary: req.toolCall.title || req.toolCall.name || 'ACP 工具权限请求',
    })
    if (decision === 'cancelled') {
      return { outcome: { outcome: 'cancelled' } }
    }
    if (decision === 'deny') {
      const rejectOpt =
        req.options.find((o) => o.kind === 'reject_once') ??
        req.options.find((o) => o.kind === 'reject_always')
      if (rejectOpt) {
        return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } }
      }
      return { outcome: { outcome: 'cancelled' } }
    }
    const allowOpt =
      req.options.find((o) => o.kind === 'allow_once') ??
      req.options.find((o) => o.kind === 'allow_always') ??
      req.options[0]
    if (allowOpt) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } }
    }
    return { outcome: { outcome: 'cancelled' } }
  }

  private async ensureConnection(): Promise<AcpConnectionLike> {
    if (this.conn) return this.conn
    if (this.connectPromise) return this.connectPromise

    this.connectPromise = (async () => {
      const conn = await this.connectionFactory(this.id, this.config, {
        onSessionUpdate: (n) => this.handleSessionUpdate(n),
        onPermissionRequest: (r) => this.handlePermissionRequest(r),
      })
      try {
        this.initInfo = await withTimeout(
          conn.request<InitializeResponse>('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          }),
          25000,
          `ACP initialize (${this.id})`
        )
        this.conn = conn
        return conn
      } catch (err) {
        conn.close()
        throw err
      } finally {
        this.connectPromise = null
      }
    })()

    return this.connectPromise
  }

  async testConnection(): Promise<AcpTestResult> {
    if (!this.config.command?.trim()) {
      return { ok: false, error: '请先填写启动命令 (command)' }
    }
    if (this.conn && this.initInfo) {
      return {
        ok: true,
        agentName: this.initInfo.agentInfo?.name ?? this.label,
        agentVersion: this.initInfo.agentInfo?.version,
        protocolVersion: Number(this.initInfo.protocolVersion),
      }
    }
    let probe: AcpConnectionLike | null = null
    try {
      probe = await this.connectionFactory(this.id, this.config, {
        onSessionUpdate: () => undefined,
        onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      })
      const init = await withTimeout(
        probe.request<InitializeResponse>('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        }),
        25000,
        `ACP 握手 (${this.id})`
      )
      return {
        ok: true,
        agentName: init.agentInfo?.name ?? this.label,
        agentVersion: init.agentInfo?.version,
        protocolVersion: Number(init.protocolVersion),
      }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      probe?.close()
    }
  }

  /**
   * Lists the agent's models and the thought levels of the session's current model.
   * With `modelId`, the list is the one that model reports: the agent advertises thought
   * levels per session, so the model is applied to a throwaway probe session first.
   */
  async listModels(opts?: { refresh?: boolean; modelId?: string }): Promise<ProviderModelsResponse> {
    const wantedModel = opts?.modelId && opts.modelId !== 'default' ? opts.modelId : undefined
    const cacheValid =
      !opts?.refresh &&
      this.cachedModels !== null &&
      this.cachedModels.length > 0 &&
      // Callers that do not care about a specific model keep the previous behaviour.
      (opts?.modelId === undefined || wantedModel === this.cachedAppliedModelId)
    if (cacheValid) {
      return {
        models: this.cachedModels!,
        source: 'acp',
        ...(this.cachedReasoningOptions && this.cachedReasoningOptions.length > 0
          ? {
              reasoningOptions: this.cachedReasoningOptions,
              currentReasoning: this.cachedCurrentReasoning,
            }
          : {}),
      }
    }
    if (!this.config.command?.trim()) {
      return {
        models: FALLBACK_ACP_MODELS,
        source: 'catalog',
        error: '缺少启动命令 (command)',
      }
    }

    const cwd = this.config.cwd ? expandEnvPlaceholders(this.config.cwd, process.env) : process.cwd()
    let probe: AcpConnectionLike | null = null
    try {
      const targetConn = this.conn
        ? this.conn
        : (probe = await this.connectionFactory(this.id, this.config, {
            onSessionUpdate: () => undefined,
            onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
          }))
      if (probe) {
        await withTimeout(
          probe.request<InitializeResponse>('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: {},
          }),
          25000,
          `ACP initialize (${this.id})`
        )
      }
      const created = await withTimeout(
        targetConn.request<NewSessionResponse>('session/new', {
          cwd,
          mcpServers: [],
        }),
        25000,
        `ACP session/new (${this.id})`
      )
      const initial = this.rememberConfigOptions(created, undefined)
      let models = initial.models.length > 0 ? initial.models : (this.cachedModels ?? [])
      let reasoningOptions = initial.reasoningOptions
      let currentReasoning = initial.currentReasoning
      if (wantedModel && models.length > 0) {
        const updated = await withTimeout(
          targetConn.request<unknown>('session/set_config_option', {
            sessionId: created.sessionId,
            configId: initial.modelConfigId,
            value: wantedModel,
          }),
          25000,
          `ACP session/set_config_option (${this.id})`
        ).catch(() => null)
        if (updated) {
          const after = this.rememberConfigOptions(updated, wantedModel)
          if (after.models.length > 0) models = after.models
          if (Array.isArray((updated as { configOptions?: unknown }).configOptions)) {
            reasoningOptions = after.reasoningOptions
            currentReasoning = after.currentReasoning
          }
        }
      }
      const reasoning =
        reasoningOptions.length > 0
          ? {
              reasoningOptions,
              currentReasoning,
            }
          : {}
      if (models.length > 0) {
        return { models, source: 'acp', ...reasoning }
      }
      return { models: FALLBACK_ACP_MODELS, source: 'catalog', ...reasoning }
    } catch (err) {
      return {
        models: this.cachedModels && this.cachedModels.length > 0 ? this.cachedModels : FALLBACK_ACP_MODELS,
        source: this.cachedModels && this.cachedModels.length > 0 ? 'acp' : 'catalog',
        ...(this.cachedReasoningOptions && this.cachedReasoningOptions.length > 0
          ? {
              reasoningOptions: this.cachedReasoningOptions,
              currentReasoning: this.cachedCurrentReasoning,
            }
          : {}),
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      probe?.close()
    }
  }

  async sendTurn(
    req: {
      sessionId: string
      runId: string
      prompt: string
      model?: string
      reasoningEffort?: string
      activeDisplayId?: string
      workspaceCwd?: string
      attachments?: unknown[]
    },
    emit: (ev: AgentEvent) => void,
    signal: AbortSignal
  ): Promise<void> {
    const avail = await this.isAvailable()
    if (!avail.ok) {
      emit({
        type: 'run-error',
        sessionId: req.sessionId,
        runId: req.runId,
        runtimeId: this.id,
        error: avail.reason ?? `${this.label} 不可用`,
        fallbackRuntimeId: 'builtin',
        ts: Date.now(),
      })
      return
    }

    let acpSessionId: string | undefined
    const onAbort = () => {
      if (acpSessionId && this.conn) {
        void this.conn.notify('session/cancel', { sessionId: acpSessionId }).catch(() => undefined)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      const conn = await this.ensureConnection()
      if (signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
        return
      }

      acpSessionId = this.sessionMap.get(req.sessionId)
      if (!acpSessionId) {
        const cwd = req.workspaceCwd?.trim()
          ? expandEnvPlaceholders(req.workspaceCwd.trim(), process.env)
          : this.config.cwd
            ? expandEnvPlaceholders(this.config.cwd, process.env)
            : process.cwd()
        const created = await conn.request<NewSessionResponse>('session/new', {
          cwd,
          mcpServers: [],
        })
        acpSessionId = created.sessionId
        this.sessionMap.set(req.sessionId, acpSessionId)
        this.rememberConfigOptions(created, undefined)
      }

      // Both calls answer with the session's full option list, which is the only place the
      // agent reports the thought levels of the model now in effect.
      if (req.model && req.model !== 'default') {
        const updated = await conn
          .request<unknown>('session/set_config_option', {
            sessionId: acpSessionId,
            configId: this.cachedModelConfigId,
            value: req.model,
          })
          .catch(() => null)
        if (updated) this.rememberConfigOptions(updated, req.model)
      }

      if (req.reasoningEffort && req.reasoningEffort !== 'default') {
        const updated = await conn
          .request<unknown>('session/set_config_option', {
            sessionId: acpSessionId,
            configId: this.cachedReasoningConfigId,
            value: req.reasoningEffort,
          })
          .catch(() => null)
        if (updated) this.rememberConfigOptions(updated, this.cachedAppliedModelId)
      }

      this.activeRunByAcpSession.set(acpSessionId, {
        localSessionId: req.sessionId,
        runId: req.runId,
        emit,
      })
      this.activeSessionByRun.set(req.runId, acpSessionId)

      const res = await conn.request<PromptResponse>('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: req.prompt }],
      })

      if (signal.aborted || res?.stopReason === 'cancelled') {
        emit({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
      }
    } catch (err) {
      if (signal.aborted) {
        emit({
          type: 'run-cancelled',
          sessionId: req.sessionId,
          runId: req.runId,
          runtimeId: this.id,
          ts: Date.now(),
        })
        return
      }
      // Reset dead connection so the next attempt can reconnect cleanly.
      this.dispose()
      emit({
        type: 'run-error',
        sessionId: req.sessionId,
        runId: req.runId,
        runtimeId: this.id,
        error: err instanceof Error ? err.message : String(err),
        fallbackRuntimeId: 'builtin',
        ts: Date.now(),
      })
    } finally {
      signal.removeEventListener('abort', onAbort)
      if (acpSessionId) this.activeRunByAcpSession.delete(acpSessionId)
      this.activeSessionByRun.delete(req.runId)
    }
  }

  async cancel(runId: string): Promise<void> {
    const acpSessionId = this.activeSessionByRun.get(runId)
    if (acpSessionId && this.conn) {
      await this.conn.notify('session/cancel', { sessionId: acpSessionId }).catch(() => undefined)
    }
  }

  dispose(): void {
    const conn = this.conn
    this.conn = null
    this.initInfo = null
    this.connectPromise = null
    this.sessionMap.clear()
    this.activeRunByAcpSession.clear()
    this.activeSessionByRun.clear()
    conn?.close()
  }
}
