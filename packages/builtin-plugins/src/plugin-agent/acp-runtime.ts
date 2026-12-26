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
  type ToolCallKind,
  type ToolRiskLevel,
} from '@superagent/shared'
import type {
  AcpHttpMcpServerDeclaration,
  AgentRuntimeAdapter,
} from '@superagent/host-kernel'
import { HOST_MCP_SERVER_NAME } from './loopback-mcp'
import { deriveToolCallMeta } from './conversation-model'

interface AcpToolSnapshot {
  toolCallId: string
  name: string
  title?: string
  kind?: string | null
  locations?: Array<{ path?: string }> | null
  rawInput?: unknown
  rawOutput?: unknown
  content?: unknown
  startedAt: number
}

function riskFromToolKind(kind: ToolCallKind): ToolRiskLevel {
  if (kind === 'read' || kind === 'search' || kind === 'fetch' || kind === 'think') {
    return 'read'
  }
  if (kind === 'delete') return 'dangerous'
  return 'mutate'
}

function isEmptyRecord(val: unknown): boolean {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    Object.keys(val as Record<string, unknown>).length === 0
  )
}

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

  // 防止未处理的流错误导致主进程崩溃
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
        // 忽略关闭时的竞态错误
      }
      if (!proc.killed) {
        try {
          proc.kill()
        } catch {
          // 忽略进程已退出的情况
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
 * 基于官方 `@agentclientprotocol/sdk`（`ClientApp` + `ndJsonStream`）构建的
 * ACP（Agent Client Protocol）运行时适配器。
 * 将外部编程智能体（如 OpenCode、Claude Code ACP、自定义 stdio ACP 智能体）
 * 直接桥接到 `ctx.agent` 的流式事件日志与内联权限审批卡片中。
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
  private readonly toolSnapshots = new Map<string, AcpToolSnapshot>() // `${acpSessionId}:${toolCallId}` -> snapshot
  private conn: AcpConnectionLike | null = null
  private initInfo: InitializeResponse | null = null
  private connectPromise: Promise<AcpConnectionLike> | null = null
  private cachedModels: ProviderModelOption[] | null = null
  private cachedModelConfigId = 'model'
  private cachedReasoningOptions: ReasoningOptionItem[] | null = null
  private cachedReasoningConfigId = 'reasoning_effort'
  private cachedCurrentReasoning: string | undefined = undefined
  /** 缓存的思考等级列表所属的模型（undefined 表示智能体的默认模型）。 */
  private cachedAppliedModelId: string | undefined = undefined
  /** 智能体是否上报过 `configOptions`（若无则模型列表不随 modelId 切换，可直接复用缓存）。 */
  private supportsConfigOptions = false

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
   * 缓存智能体上报的 `configOptions` 列表中的模型与思考等级信息。
   * `appliedModel` 为该列表所适用的模型（undefined 表示智能体默认模型）。
   * 接受 `session/new` 响应、`session/set_config_option` 响应或 `config_option_update` 通知。
   */
  private rememberConfigOptions(resp: unknown, appliedModel: string | undefined): ExtractedAcpConfig {
    const extracted = extractAcpConfigOptions(resp)
    if (extracted.models.length > 0) {
      this.cachedModels = extracted.models
      this.cachedModelConfigId = extracted.modelConfigId
    }
    const rec = resp as { configOptions?: unknown } | null
    if (rec && Array.isArray(rec.configOptions)) {
      this.supportsConfigOptions = true
      // 缺少思考等级选项表示当前模型不支持思考等级：丢弃过期缓存。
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
    // 智能体随时可能替换整个选项列表（例如切换模型后），
    // 包括没有活跃运行任务时。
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
        const snapKey = `${notification.sessionId}:${update.toolCallId}`
        const prev = this.toolSnapshots.get(snapKey)
        const nextRawInput =
          update.rawInput !== undefined && !(isEmptyRecord(update.rawInput) && prev?.rawInput !== undefined && !isEmptyRecord(prev.rawInput))
            ? update.rawInput
            : prev?.rawInput
        const snapshot: AcpToolSnapshot = {
          toolCallId: update.toolCallId,
          name: update.name || prev?.name || update.title || 'acp.tool',
          title: update.title || prev?.title,
          kind: update.kind ?? prev?.kind ?? null,
          locations:
            Array.isArray(update.locations) && update.locations.length > 0
              ? update.locations
              : (prev?.locations ?? null),
          rawInput: nextRawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev?.rawOutput,
          content: update.content !== undefined ? update.content : prev?.content,
          startedAt: prev?.startedAt ?? ts,
        }
        this.toolSnapshots.set(snapKey, snapshot)
        const meta = deriveToolCallMeta(snapshot.name, snapshot.rawInput, {
          acpKind: snapshot.kind,
          title: snapshot.title,
          locations: snapshot.locations,
        })
        const tc: AgentToolCallRecord = {
          id: snapshot.toolCallId,
          name: snapshot.name,
          source: 'acp',
          risk: riskFromToolKind(meta.kind),
          kind: meta.kind,
          ...(snapshot.title ? { title: snapshot.title } : {}),
          ...(meta.summary ? { summary: meta.summary } : {}),
          args: snapshot.rawInput ?? (snapshot.title ? { title: snapshot.title } : {}),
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
        const snapKey = `${notification.sessionId}:${update.toolCallId}`
        const prev = this.toolSnapshots.get(snapKey)
        const nextRawInput =
          update.rawInput !== undefined && !(isEmptyRecord(update.rawInput) && prev?.rawInput !== undefined && !isEmptyRecord(prev.rawInput))
            ? update.rawInput
            : prev?.rawInput
        const hasMetaUpdate = Boolean(
          update.name ||
            update.title ||
            update.kind ||
            (Array.isArray(update.locations) && update.locations.length > 0) ||
            (update.rawInput !== undefined && !isEmptyRecord(update.rawInput))
        )
        const snapshot: AcpToolSnapshot = {
          toolCallId: update.toolCallId,
          name: update.name || prev?.name || update.title || 'acp.tool',
          title: update.title || prev?.title,
          kind: update.kind ?? prev?.kind ?? null,
          locations:
            Array.isArray(update.locations) && update.locations.length > 0
              ? update.locations
              : (prev?.locations ?? null),
          rawInput: nextRawInput,
          rawOutput: update.rawOutput !== undefined ? update.rawOutput : prev?.rawOutput,
          content: update.content !== undefined ? update.content : prev?.content,
          startedAt: prev?.startedAt ?? ts,
        }
        this.toolSnapshots.set(snapKey, snapshot)

        const meta = deriveToolCallMeta(snapshot.name, snapshot.rawInput, {
          acpKind: snapshot.kind,
          title: snapshot.title,
          locations: snapshot.locations,
        })
        if (hasMetaUpdate) {
          active.emit({
            type: 'tool-call',
            sessionId: active.localSessionId,
            runId: active.runId,
            step: 1,
            toolCall: {
              id: snapshot.toolCallId,
              name: snapshot.name,
              source: 'acp',
              risk: riskFromToolKind(meta.kind),
              kind: meta.kind,
              ...(snapshot.title ? { title: snapshot.title } : {}),
              ...(meta.summary ? { summary: meta.summary } : {}),
              args: snapshot.rawInput ?? (snapshot.title ? { title: snapshot.title } : {}),
              status: 'running',
            },
            ts,
          })
        }

        const status = update.status
        const updateSummary = summarizeToolContent(update.content)
        const fullSummary = summarizeToolContent(snapshot.content)
        if (status === 'completed' || status === 'failed') {
          const durationMs = Math.max(0, ts - snapshot.startedAt)
          this.toolSnapshots.delete(snapKey)
          active.emit({
            type: 'tool-result',
            sessionId: active.localSessionId,
            runId: active.runId,
            step: 1,
            toolCallId: update.toolCallId,
            toolName: snapshot.name,
            ok: status === 'completed',
            result: status === 'completed' ? (snapshot.rawOutput ?? (fullSummary || undefined)) : undefined,
            error: status === 'failed' ? (fullSummary || 'ACP 工具执行失败') : undefined,
            durationMs,
            ts,
          })
        } else if (updateSummary) {
          active.emit({
            type: 'tool-progress',
            sessionId: active.localSessionId,
            runId: active.runId,
            toolCallId: update.toolCallId,
            toolName: snapshot.name,
            message: updateSummary,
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
   * 列出智能体支持的模型以及当前会话模型的思考等级。
   * 指定 `modelId` 时返回该模型上报的列表：由于智能体按会话通告思考等级，
   * 因此会先将该模型应用到一个临时探测会话上。
   */
  async listModels(opts?: { refresh?: boolean; modelId?: string }): Promise<ProviderModelsResponse> {
    const wantedModel = opts?.modelId && opts.modelId !== 'default' ? opts.modelId : undefined
    const cacheValid =
      !opts?.refresh &&
      this.cachedModels !== null &&
      this.cachedModels.length > 0 &&
      // 不关心具体模型，或智能体不上报按模型变化的 configOptions 时直接命中缓存。
      (opts?.modelId === undefined ||
        !this.supportsConfigOptions ||
        wantedModel === this.cachedAppliedModelId)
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
        // 即使智能体仅返回旧版 models.availableModels 或 set_config_option 返回空，也记录已探测的模型避免重复拉起进程
        this.cachedAppliedModelId = wantedModel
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

  private supportsHttpMcp(): boolean {
    const caps = this.initInfo?.agentCapabilities as
      | {
          mcpCapabilities?: { http?: boolean }
          mcp_capabilities?: { http?: boolean }
        }
      | undefined
    const mcpCaps = caps?.mcpCapabilities ?? caps?.mcp_capabilities
    if (!mcpCaps) return true
    return mcpCaps.http !== false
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
      mcpServers?: AcpHttpMcpServerDeclaration[]
      systemPrompt?: string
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
    let isNewSession = false
    let attachedHostMcp = false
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
        isNewSession = true
        const cwd = req.workspaceCwd?.trim()
          ? expandEnvPlaceholders(req.workspaceCwd.trim(), process.env)
          : this.config.cwd
            ? expandEnvPlaceholders(this.config.cwd, process.env)
            : process.cwd()
        const effectiveMcpServers =
          this.supportsHttpMcp() && req.mcpServers?.length ? req.mcpServers : []
        let created: NewSessionResponse
        try {
          created = await conn.request<NewSessionResponse>('session/new', {
            cwd,
            mcpServers: effectiveMcpServers,
          })
          attachedHostMcp = effectiveMcpServers.some((s) => s.name === HOST_MCP_SERVER_NAME)
        } catch (err) {
          if (effectiveMcpServers.length === 0 || signal.aborted || this.conn !== conn) {
            throw err
          }
          created = await conn.request<NewSessionResponse>('session/new', {
            cwd,
            mcpServers: [],
          })
          attachedHostMcp = false
        }
        acpSessionId = created.sessionId
        this.sessionMap.set(req.sessionId, acpSessionId)
        this.rememberConfigOptions(created, undefined)
      }

      // 这两次调用都会返回会话的完整选项列表，这也是智能体上报当前生效模型
      // 思考等级的唯一来源。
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

      const trimmedSystemPrompt = req.systemPrompt?.trim()
      const effectivePrompt =
        isNewSession && trimmedSystemPrompt
          ? `<host_instructions>\n${trimmedSystemPrompt}${
              attachedHostMcp
                ? `\n\n[MCP 工具名映射] 宿主已通过 ${HOST_MCP_SERVER_NAME} MCP 服务注入允许的宿主工具。因工具名限制，宿主工具名中的 "." 已映射为 "__"（例如 router.workspace.list -> router__workspace__list、router.comm.ask -> router__comm__ask、router.trigger.create -> router__trigger__create、desktop.inspect -> desktop__inspect）。`
                : ''
            }\n</host_instructions>\n\n${req.prompt}`
          : req.prompt

      const res = await conn.request<PromptResponse>('session/prompt', {
        sessionId: acpSessionId,
        prompt: [{ type: 'text', text: effectivePrompt }],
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
      // 重置失效连接，以便下次尝试时干净地重连。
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
      if (acpSessionId) {
        this.activeRunByAcpSession.delete(acpSessionId)
        const prefix = `${acpSessionId}:`
        for (const key of Array.from(this.toolSnapshots.keys())) {
          if (key.startsWith(prefix)) this.toolSnapshots.delete(key)
        }
      }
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
    this.toolSnapshots.clear()
    conn?.close()
  }
}
