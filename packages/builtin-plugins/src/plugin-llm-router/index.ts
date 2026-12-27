import crypto from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import {
  generateText,
  jsonSchema,
  streamText,
  tool,
  type AssistantContent,
  type JSONSchema7,
  type JSONValue,
  type LanguageModel,
  type ModelMessage,
  type ToolResultPart,
  type ToolSet,
} from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  THIRD_PARTY_PROVIDER_PRESETS,
  type LlmApiProtocol,
  type LlmChatStreamRequest,
  type LlmChatStreamResult,
  type LlmDiscoverModelsRequest,
  type LlmMessage,
  type LlmModelDescriptor,
  type LlmProviderConfig,
  type LlmStreamCallbacks,
  type LlmToolCall,
  type LlmToolDefinition,
  type LlmUsage,
  type ProviderModelOption,
  type ProviderModelsResponse,
} from '@superagent/shared'
import type { LlmServiceContract } from '@superagent/host-kernel'
import { applyDemoModification, pickDemoWidget } from './mock-templates'

export type LlmModelFactory = (
  provider: Omit<LlmProviderConfig, 'hasApiKey'>,
  modelId: string
) => LanguageModel

const VALID_AI_REASONING_EFFORTS = new Set([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
])

type AiSdkReasoningLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

function normalizeAiReasoningEffort(value?: string): AiSdkReasoningLevel | undefined {
  if (!value) return undefined
  return VALID_AI_REASONING_EFFORTS.has(value) ? (value as AiSdkReasoningLevel) : undefined
}

function resolveEnvApiKey(provider: string): string | undefined {
  if (provider === 'deepseek') return process.env.DEEPSEEK_API_KEY
  if (provider === 'openai') return process.env.OPENAI_API_KEY
  if (provider === 'anthropic') return process.env.ANTHROPIC_API_KEY
  if (provider === 'google') return process.env.GEMINI_API_KEY || process.env.GOOGLE_GENERATIVE_AI_API_KEY
  if (provider === 'moonshotai') return process.env.MOONSHOT_API_KEY
  if (provider === 'zai') return process.env.ZHIPU_API_KEY
  return undefined
}

function inferApiProtocol(raw: Omit<LlmProviderConfig, 'hasApiKey'>): LlmApiProtocol {
  if (raw.api) return raw.api
  if (raw.provider === 'anthropic') return 'anthropic-messages'
  if (raw.provider === 'google') return 'google-generative-ai'
  if (raw.provider === 'openai') return 'openai-responses'
  return 'openai-completions'
}

function resolveCatalogModels(raw: Omit<LlmProviderConfig, 'hasApiKey'>): LlmModelDescriptor[] {
  const out: LlmModelDescriptor[] = []
  const seen = new Set<string>()
  const push = (item: LlmModelDescriptor) => {
    const id = item.id.trim()
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({ id, ...(item.label ? { label: item.label } : {}) })
  }
  if (Array.isArray(raw.models) && raw.models.length > 0) {
    for (const m of raw.models) push(m)
  } else {
    const preset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === raw.provider || p.id === raw.id)
    if (preset) {
      for (const m of preset.models) push(m)
    }
  }
  if (raw.model) push({ id: raw.model, label: raw.model })
  return out
}

function dedupeModelOptions(items: ProviderModelOption[]): ProviderModelOption[] {
  const out: ProviderModelOption[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const id = item.id.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: item.label?.trim() || id })
  }
  return out
}

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'LLM request aborted')
  err.name = 'AbortError'
  return err
}

function safeParseJsonObject(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function toToolResultOutput(content: string | null): ToolResultPart['output'] {
  const raw = content ?? ''
  if (!raw) return { type: 'text', value: '' }
  try {
    const parsed = JSON.parse(raw) as JSONValue
    if (parsed !== null && typeof parsed === 'object') {
      return { type: 'json', value: parsed }
    }
  } catch {
    // 纯文本工具输出
  }
  return { type: 'text', value: raw }
}

export const VALID_LLM_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/

export interface ToolNameCodec {
  encode(hostName: string): string
  decode(wireName: string): string
}

/**
 * 将宿主工具名（如 `desktop.inspect`）规范化为 OpenAI 兼容协议要求的
 * `/^[a-zA-Z0-9_-]{1,64}$/` 线协议名称。
 */
export function toWireToolName(hostName: string): string {
  if (VALID_LLM_TOOL_NAME_RE.test(hostName)) return hostName
  let normalized = hostName
    .replace(/\./g, '__')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
  if (!normalized) normalized = 'tool'
  if (normalized.length <= 64) return normalized
  const hash = crypto.createHash('sha256').update(hostName).digest('hex').slice(0, 6)
  return `${normalized.slice(0, 57)}_${hash}`
}

function makeUniqueWireName(base: string, used: Set<string>): string {
  if (base.length <= 64 && !used.has(base)) return base
  const initial = base.length > 64 ? base.slice(0, 64) : base
  if (!used.has(initial)) return initial
  let suffixNum = 2
  while (true) {
    const suffix = `_${suffixNum}`
    const candidate = `${base.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`
    if (!used.has(candidate)) return candidate
    suffixNum += 1
  }
}

/**
 * 构建本次请求作用域内的双向无碰撞工具名编解码器：
 * - 出站时把 `defs` 和历史 `messages` 中的所有工具名映射为合法线协议名；
 * - 入站时把模型返回的线协议名还原为规范宿主工具名（未知名称原样透传以兼容直传测试）。
 */
export function createToolNameCodec(
  defs?: LlmToolDefinition[],
  messages?: LlmMessage[]
): ToolNameCodec {
  const uniqueHostNames: string[] = []
  const seen = new Set<string>()
  const collect = (name?: string) => {
    if (!name || seen.has(name)) return
    seen.add(name)
    uniqueHostNames.push(name)
  }

  if (defs) {
    for (const def of defs) collect(def.function.name)
  }
  if (messages) {
    for (const msg of messages) {
      if (msg.role === 'assistant' && msg.toolCalls) {
        for (const tc of msg.toolCalls) collect(tc.function.name)
      } else if (msg.role === 'tool' && msg.name) {
        collect(msg.name)
      }
    }
  }

  const hostToWire = new Map<string, string>()
  const wireToHost = new Map<string, string>()
  const usedWires = new Set<string>()

  // 优先让本身已合法的工具名保留原名，防止点号名称转换后抢占冲突
  const ordered = [
    ...uniqueHostNames.filter((n) => VALID_LLM_TOOL_NAME_RE.test(n)),
    ...uniqueHostNames.filter((n) => !VALID_LLM_TOOL_NAME_RE.test(n)),
  ]
  for (const hostName of ordered) {
    const base = toWireToolName(hostName)
    const wire = makeUniqueWireName(base, usedWires)
    usedWires.add(wire)
    hostToWire.set(hostName, wire)
    wireToHost.set(wire, hostName)
  }

  return {
    encode(hostName: string): string {
      const cached = hostToWire.get(hostName)
      if (cached) return cached
      const wire = makeUniqueWireName(toWireToolName(hostName), usedWires)
      usedWires.add(wire)
      hostToWire.set(hostName, wire)
      wireToHost.set(wire, hostName)
      return wire
    },
    decode(wireName: string): string {
      return wireToHost.get(wireName) ?? wireName
    },
  }
}

export function splitSystemAndModelMessages(
  messages: LlmMessage[],
  encodeToolName?: (name: string) => string
): {
  instructions?: string
  modelMessages: ModelMessage[]
} {
  const systemParts: string[] = []
  const nonSystem: LlmMessage[] = []
  for (const msg of messages) {
    if (msg.role === 'system') {
      const text = (msg.content ?? '').trim()
      if (text) systemParts.push(text)
    } else {
      nonSystem.push(msg)
    }
  }
  return {
    instructions: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    modelMessages: toAiSdkMessages(nonSystem, encodeToolName),
  }
}

/**
 * 将项目自有的 `LlmMessage[]` 转换为 AI SDK 的 `ModelMessage[]`，
 * 并将连续的 `tool` 消息合并为单个 `ToolModelMessage`。
 */
export function toAiSdkMessages(
  messages: LlmMessage[],
  encodeToolName?: (name: string) => string
): ModelMessage[] {
  const enc = encodeToolName ?? ((name: string) => name)
  const out: ModelMessage[] = []
  let pendingToolParts: ToolResultPart[] = []
  let pendingCalls = new Map<string, LlmToolCall>()
  let lastAssistantText: string | null = null

  const flushTools = () => {
    if (pendingCalls.size > 0) {
      if (pendingToolParts.length === 0 && lastAssistantText !== null) {
        out[out.length - 1] = { role: 'assistant', content: lastAssistantText }
      } else {
        for (const tc of pendingCalls.values()) {
          pendingToolParts.push({
            type: 'tool-result',
            toolCallId: tc.id,
            toolName: enc(tc.function.name),
            output: {
              type: 'json',
              value: {
                ok: false,
                missingResult: true,
                error: '工具调用结果缺失或运行已中断',
              },
            },
          })
        }
      }
      pendingCalls.clear()
      lastAssistantText = null
    }
    if (pendingToolParts.length > 0) {
      out.push({ role: 'tool', content: pendingToolParts })
      pendingToolParts = []
    }
  }

  for (const msg of messages) {
    if (msg.role === 'tool') {
      if (msg.toolCallId && pendingCalls.has(msg.toolCallId)) {
        const matched = pendingCalls.get(msg.toolCallId)!
        pendingCalls.delete(msg.toolCallId)
        pendingToolParts.push({
          type: 'tool-result',
          toolCallId: matched.id,
          toolName: enc(msg.name ?? matched.function.name),
          output: toToolResultOutput(msg.content),
        })
      }
      continue
    }

    flushTools()

    if (msg.role === 'system') {
      out.push({ role: 'system', content: msg.content ?? '' })
    } else if (msg.role === 'user') {
      out.push({ role: 'user', content: msg.content ?? '' })
    } else if (msg.role === 'assistant') {
      if (msg.toolCalls && msg.toolCalls.length > 0) {
        const parts: Exclude<AssistantContent, string> = []
        if (msg.content) {
          parts.push({ type: 'text', text: msg.content })
        }
        pendingCalls = new Map()
        for (const tc of msg.toolCalls) {
          pendingCalls.set(tc.id, tc)
          parts.push({
            type: 'tool-call',
            toolCallId: tc.id,
            toolName: enc(tc.function.name),
            input: safeParseJsonObject(tc.function.arguments),
          })
        }
        lastAssistantText = msg.content?.trim() ? msg.content : null
        out.push({ role: 'assistant', content: parts })
      } else {
        out.push({ role: 'assistant', content: msg.content ?? '' })
      }
    }
  }

  flushTools()
  return out
}

/**
 * 使用 AI SDK 的 `jsonSchema(...)` 包装原始 JSON Schema 工具定义，并刻意省略
 * `execute`，以便由 `ctx.agent` 统一负责校验、分级审批暂停与工具执行。
 */
export function toAiSdkTools(
  defs?: LlmToolDefinition[],
  encodeToolName?: (name: string) => string
): ToolSet | undefined {
  if (!defs || defs.length === 0) return undefined
  const enc = encodeToolName ?? toWireToolName
  const toolSet: ToolSet = {}
  for (const def of defs) {
    toolSet[enc(def.function.name)] = tool({
      description: def.function.description,
      inputSchema: jsonSchema(def.function.parameters as JSONSchema7),
    })
  }
  return toolSet
}

function serializeToolInput(input: unknown): string {
  if (typeof input === 'string') return input
  try {
    return JSON.stringify(input ?? {})
  } catch {
    return '{}'
  }
}

function extractPluginIdFromText(text: string): string | undefined {
  const match = text.match(/([a-z0-9][a-z0-9_-]*(?:\.[a-z0-9_-]+)+)/i)
  return match?.[1]
}

/**
 * 基于 Vercel AI SDK（`ai` + `@ai-sdk/openai-compatible`）的能力接缝 LLM 路由器（`ctx.llm`）。
 * 将第三方 SDK 类型完全封装在本服务内部，不对外泄漏。
 */
export class LlmRouterService extends Service implements LlmServiceContract {
  static readonly provide = 'llm'
  static readonly inject = ['configPatch', 'gateway']

  private readonly ownerCtx: Context
  private readonly state: {
    activeId: string
    providers: Map<string, Omit<LlmProviderConfig, 'hasApiKey'>>
    initPromise: Promise<void>
    syncSeq: number
    testModelFactory: LlmModelFactory | null
  } = {
    activeId: 'mock-demo',
    providers: new Map([
      [
        'mock-demo',
        {
          id: 'mock-demo',
          provider: 'mock-demo',
          api: 'openai-completions',
          label: '内置离线演示 AI（免 Key）',
          baseUrl: 'mock://local',
          model: 'superagent-demo-v1',
          models: [{ id: 'superagent-demo-v1', label: 'Superagent Demo v1' }],
          enabled: false,
        },
      ],
    ]),
    initPromise: Promise.resolve(),
    syncSeq: 0,
    testModelFactory: null,
  }

  constructor(ctx: Context) {
    super(ctx, 'llm')
    this.ownerCtx = ctx

    this.state.initPromise = this.syncFromConfig()
    ctx.on('config:patch-changed', () => {
      void this.syncFromConfig()
    })

    const gw = ctx.gateway
    gw.expose('llm.listProviders', () => this.listProviders())
    gw.expose('llm.getActiveProvider', () => this.getActiveProvider())
    gw.expose('llm.setActiveProvider', (id: string) => this.setActiveProvider(id))
    gw.expose('llm.upsertProvider', (cfg: Omit<LlmProviderConfig, 'hasApiKey'>) =>
      this.upsertProvider(cfg)
    )
    gw.expose('llm.deleteProvider', (id: string) => this.deleteProvider(id))
    gw.expose('llm.discoverModels', (req: LlmDiscoverModelsRequest) => this.discoverModels(req))
    gw.expose('llm.listProviderModels', (providerId: string) => this.listProviderModels(providerId))
    gw.expose(
      'llm.chat',
      (messages: LlmMessage[], options?: { temperature?: number; model?: string; providerId?: string }) =>
        this.chat(messages, options)
    )
  }

  /**
   * 可选的测试钩子，允许 Vitest 测试套件注入模拟的 AI SDK `LanguageModel`
   * （例如 `MockLanguageModelV4`），而无需建立真实网络连接。
   */
  setModelFactoryForTesting(factory: LlmModelFactory | null): void {
    this.state.testModelFactory = factory
  }

  private async syncFromConfig(): Promise<void> {
    const seq = ++this.state.syncSeq
    const merged = await this.ownerCtx.configPatch.getMerged()
    if (seq !== this.state.syncSeq) return
    this.state.providers.clear()
    for (const [id, p] of Object.entries(merged.llmProviders)) {
      if (p?.removed) continue
      this.state.providers.set(id, { ...p })
    }
    if (this.state.providers.has(merged.activeLlmProvider)) {
      this.state.activeId = merged.activeLlmProvider
    } else if (!this.state.providers.has(this.state.activeId)) {
      this.state.activeId = 'mock-demo'
    }
  }

  private maskProvider(p: Omit<LlmProviderConfig, 'hasApiKey'>): LlmProviderConfig {
    const key = p.apiKey || resolveEnvApiKey(p.provider)
    return {
      id: p.id,
      provider: p.provider,
      api: inferApiProtocol(p),
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      models: resolveCatalogModels(p),
      enabled: p.enabled !== undefined ? Boolean(p.enabled) : p.id !== 'mock-demo',
      hasApiKey: Boolean(key),
    }
  }

  private resolveModel(
    raw: Omit<LlmProviderConfig, 'hasApiKey'>,
    overrideModel?: string
  ): LanguageModel {
    const modelId = overrideModel || raw.model
    if (this.state.testModelFactory) {
      return this.state.testModelFactory(raw, modelId)
    }
    const api = inferApiProtocol(raw)
    const apiKey = raw.apiKey || resolveEnvApiKey(raw.provider)
    const baseURL = raw.baseUrl.replace(/\/+$/, '')

    if (api === 'anthropic-messages') {
      const anthropic = createAnthropic({
        baseURL,
        apiKey: apiKey || undefined,
      })
      return anthropic(modelId)
    }

    if (api === 'google-generative-ai') {
      const google = createGoogleGenerativeAI({
        baseURL,
        apiKey: apiKey || undefined,
      })
      return google(modelId)
    }

    if (api === 'openai-responses') {
      const openai = createOpenAI({
        baseURL,
        apiKey: apiKey || undefined,
      })
      return openai.responses(modelId)
    }

    const provider = createOpenAICompatible({
      name: raw.provider === 'custom' ? raw.id : raw.provider,
      baseURL,
      apiKey: apiKey || undefined,
      includeUsage: true,
    })
    return provider.chatModel(modelId)
  }

  listProviders(): LlmProviderConfig[] {
    return Array.from(this.state.providers.values()).map((p) => this.maskProvider(p))
  }

  getActiveProvider(): LlmProviderConfig {
    const p = this.state.providers.get(this.state.activeId) ?? {
      id: 'mock-demo',
      provider: 'mock-demo' as const,
      label: '内置离线演示 AI（免 Key）',
      baseUrl: 'mock://local',
      model: 'superagent-demo-v1',
    }
    return this.maskProvider(p)
  }

  async setActiveProvider(id: string): Promise<LlmProviderConfig> {
    await this.state.initPromise
    if (!this.state.providers.has(id)) {
      throw new Error(`Unknown LLM provider: ${id}`)
    }
    this.state.syncSeq += 1
    this.state.activeId = id
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.activeLlmProvider = id
      return p
    })
    this.state.syncSeq += 1
    this.state.activeId = id
    const masked = this.getActiveProvider()
    this.ownerCtx.emit('llm:provider-changed', masked)
    this.ownerCtx.gateway.broadcast('llm:provider-changed', masked)
    return masked
  }

  async upsertProvider(cfg: Omit<LlmProviderConfig, 'hasApiKey'>): Promise<LlmProviderConfig> {
    await this.state.initPromise
    this.state.syncSeq += 1
    const prev = this.state.providers.get(cfg.id)
    const next: Omit<LlmProviderConfig, 'hasApiKey'> = {
      ...cfg,
      api: inferApiProtocol(cfg),
      apiKey: cfg.apiKey !== undefined && cfg.apiKey !== '' ? cfg.apiKey : prev?.apiKey,
      models: cfg.models && cfg.models.length > 0 ? cfg.models : resolveCatalogModels(cfg),
      enabled:
        cfg.enabled !== undefined
          ? Boolean(cfg.enabled)
          : prev?.enabled ?? cfg.id !== 'mock-demo',
      removed: false,
    }
    this.state.providers.set(cfg.id, next)
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.llmProviders ??= {}
      p.llmProviders[cfg.id] = next
      return p
    })
    this.state.syncSeq += 1
    this.state.providers.set(cfg.id, next)
    const masked = this.maskProvider(next)
    if (this.state.activeId === cfg.id) {
      this.ownerCtx.emit('llm:provider-changed', masked)
      this.ownerCtx.get('gateway')?.broadcast('llm:provider-changed', masked)
    }
    return masked
  }

  async deleteProvider(id: string): Promise<boolean> {
    await this.state.initPromise
    if (id === 'mock-demo') {
      throw new Error('不能删除内置离线演示提供商 mock-demo')
    }
    const prev = this.state.providers.get(id)
    if (!prev) return false
    this.state.syncSeq += 1
    this.state.providers.delete(id)
    const wasActive = this.state.activeId === id
    if (wasActive) {
      this.state.activeId = 'mock-demo'
    }
    await this.ownerCtx.configPatch.applyPatch((p) => {
      if (p.llmProviders && id in p.llmProviders) {
        delete p.llmProviders[id]
      }
      if (wasActive) {
        p.activeLlmProvider = 'mock-demo'
      }
      return p
    })
    this.state.syncSeq += 1
    this.state.providers.delete(id)
    if (wasActive) {
      const masked = this.getActiveProvider()
      this.ownerCtx.emit('llm:provider-changed', masked)
      this.ownerCtx.get('gateway')?.broadcast('llm:provider-changed', masked)
    }
    return true
  }

  async discoverModels(req: LlmDiscoverModelsRequest): Promise<ProviderModelsResponse> {
    await this.state.initPromise
    const stored = req.providerId ? this.state.providers.get(req.providerId) : undefined
    const fallbackCatalog = stored
      ? resolveCatalogModels(stored)
      : (() => {
          const preset = THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === req.providerId)
          return preset ? preset.models : []
        })()
    const baseUrl = req.baseUrl.trim().replace(/\/+$/, '')
    if (!baseUrl || baseUrl.startsWith('mock://')) {
      return {
        models:
          fallbackCatalog.length > 0
            ? fallbackCatalog
            : [{ id: 'superagent-demo-v1', label: 'Superagent Demo v1' }],
        source: 'catalog',
      }
    }

    const apiKey =
      req.apiKey?.trim() ||
      stored?.apiKey ||
      (stored ? resolveEnvApiKey(stored.provider) : undefined) ||
      (req.providerId ? resolveEnvApiKey(req.providerId) : undefined)

    const headers: Record<string, string> = { Accept: 'application/json' }
    if (req.api === 'anthropic-messages') {
      if (apiKey) headers['x-api-key'] = apiKey
      headers['anthropic-version'] = '2023-06-01'
    } else if (req.api === 'google-generative-ai') {
      if (apiKey) headers['x-goog-api-key'] = apiKey
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const res = await fetch(`${baseUrl}/models`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })
      if (!res.ok) {
        const bodyText = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}${bodyText ? `: ${bodyText.slice(0, 120)}` : ''}`)
      }
      const json = (await res.json()) as {
        data?: Array<{ id?: string; display_name?: string; name?: string }>
        models?: Array<{ name?: string; displayName?: string }>
      }
      const discovered: ProviderModelOption[] = []
      if (req.api === 'google-generative-ai' && Array.isArray(json.models)) {
        for (const item of json.models) {
          if (!item?.name) continue
          const id = item.name.replace(/^models\//, '')
          discovered.push({ id, label: item.displayName || id })
        }
      } else if (Array.isArray(json.data)) {
        for (const item of json.data) {
          if (!item?.id) continue
          discovered.push({ id: item.id, label: item.display_name || item.name || item.id })
        }
      }
      const models = dedupeModelOptions(discovered)
      if (models.length === 0) {
        return {
          models: fallbackCatalog,
          source: 'catalog',
          error: '接口未返回可用模型列表，已回退到内置目录',
        }
      }
      return { models, source: 'endpoint' }
    } catch (err) {
      return {
        models: fallbackCatalog,
        source: 'catalog',
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async listProviderModels(providerId: string): Promise<ProviderModelsResponse> {
    await this.state.initPromise
    if (providerId === 'mock-demo') {
      return {
        models: [{ id: 'superagent-demo-v1', label: 'Superagent Demo v1' }],
        source: 'catalog',
      }
    }
    const raw = this.state.providers.get(providerId)
    if (!raw) {
      return { models: [], source: 'catalog', error: `未找到提供商: ${providerId}` }
    }
    const catalog = resolveCatalogModels(raw)
    const hasKey = Boolean(raw.apiKey || resolveEnvApiKey(raw.provider))
    const canProbeWithoutKey = raw.provider === 'ollama' || raw.baseUrl.includes('localhost') || raw.baseUrl.includes('127.0.0.1')
    if (!hasKey && !canProbeWithoutKey) {
      return { models: catalog, source: 'catalog' }
    }
    return this.discoverModels({
      api: inferApiProtocol(raw),
      baseUrl: raw.baseUrl,
      providerId: raw.id,
    })
  }

  async chat(
    messages: LlmMessage[],
    options?: { temperature?: number; model?: string; providerId?: string; signal?: AbortSignal }
  ): Promise<string> {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal)
    }
    await this.state.initPromise
    const targetId = options?.providerId || this.state.activeId
    const raw = this.state.providers.get(targetId)
    if ((!raw || raw.provider === 'mock-demo') && !this.state.testModelFactory) {
      return this.runMockDemo(messages)
    }

    const effective = raw ?? {
      id: 'mock-demo',
      provider: 'mock-demo' as const,
      api: 'openai-completions' as const,
      label: '内置离线演示 AI（免 Key）',
      baseUrl: 'mock://local',
      model: 'superagent-demo-v1',
    }
    const { instructions, modelMessages } = splitSystemAndModelMessages(messages)
    const result = await generateText({
      model: this.resolveModel(effective, options?.model),
      instructions,
      messages: modelMessages,
      temperature: options?.temperature ?? 0.3,
      abortSignal: options?.signal,
    })
    if (!result.text) {
      throw new Error('LLM returned empty content')
    }
    return result.text
  }

  async chatStream(
    req: LlmChatStreamRequest,
    callbacks: LlmStreamCallbacks,
    signal?: AbortSignal
  ): Promise<LlmChatStreamResult> {
    if (signal?.aborted) {
      throw createAbortError(signal)
    }

    await this.state.initPromise
    const targetId = req.providerId || this.state.activeId
    const raw = this.state.providers.get(targetId)
    if ((!raw || raw.provider === 'mock-demo') && !this.state.testModelFactory) {
      return this.runMockDemoStream(req, callbacks, signal)
    }

    const effective = raw ?? {
      id: 'mock-demo',
      provider: 'mock-demo' as const,
      api: 'openai-completions' as const,
      label: '内置离线演示 AI（免 Key）',
      baseUrl: 'mock://local',
      model: 'superagent-demo-v1',
    }
    const model = this.resolveModel(effective, req.model)
    const codec = createToolNameCodec(req.tools, req.messages)
    const tools = toAiSdkTools(req.tools, codec.encode)

    const { instructions, modelMessages } = splitSystemAndModelMessages(req.messages, codec.encode)
    const requestedReasoning = normalizeAiReasoningEffort(req.reasoningEffort)
    const result = streamText({
      model,
      instructions,
      messages: modelMessages,
      tools,
      temperature: req.temperature ?? 0.3,
      ...(requestedReasoning ? { reasoning: requestedReasoning } : {}),
      abortSignal: signal,
      maxRetries: req.maxRetries ?? 2,
    })

    let content = ''
    let reasoning = ''
    let finishReason: string | undefined
    let usage: LlmUsage | undefined
    const toolCalls: LlmToolCall[] = []
    const toolIndexById = new Map<string, number>()
    const partialArgsById = new Map<string, string>()

    for await (const part of result.fullStream) {
      if (signal?.aborted) {
        throw createAbortError(signal)
      }
      switch (part.type) {
        case 'text-delta': {
          content += part.text
          callbacks.onDelta?.(part.text)
          break
        }
        case 'reasoning-delta': {
          reasoning += part.text
          callbacks.onReasoningDelta?.(part.text)
          break
        }
        case 'tool-input-start': {
          const index = toolIndexById.get(part.id) ?? toolIndexById.size
          toolIndexById.set(part.id, index)
          partialArgsById.set(part.id, '')
          callbacks.onToolCallDelta?.(index, {
            id: part.id,
            type: 'function',
            function: { name: codec.decode(part.toolName), arguments: '' },
          })
          break
        }
        case 'tool-input-delta': {
          const index = toolIndexById.get(part.id) ?? toolIndexById.size
          toolIndexById.set(part.id, index)
          const nextArgs = (partialArgsById.get(part.id) ?? '') + part.delta
          partialArgsById.set(part.id, nextArgs)
          callbacks.onToolCallDelta?.(index, {
            id: part.id,
            type: 'function',
            function: { name: '', arguments: nextArgs },
          })
          break
        }
        case 'tool-call': {
          const argsStr = serializeToolInput(part.input)
          const call: LlmToolCall = {
            id: part.toolCallId,
            type: 'function',
            function: {
              name: codec.decode(part.toolName),
              arguments: argsStr,
            },
          }
          const existingIdx = toolCalls.findIndex((t) => t.id === call.id)
          const index = toolIndexById.get(call.id) ?? (existingIdx >= 0 ? existingIdx : toolIndexById.size)
          toolIndexById.set(call.id, index)
          if (existingIdx >= 0) toolCalls[existingIdx] = call
          else toolCalls.push(call)
          callbacks.onToolCallDelta?.(index, call)
          break
        }
        case 'finish': {
          finishReason = part.finishReason
          const promptTokens = part.totalUsage.inputTokens ?? 0
          const completionTokens = part.totalUsage.outputTokens ?? 0
          usage = {
            promptTokens,
            completionTokens,
            totalTokens: promptTokens + completionTokens,
          }
          callbacks.onUsage?.(usage)
          break
        }
        case 'abort': {
          throw createAbortError(signal)
        }
        case 'error': {
          if (signal?.aborted) throw createAbortError(signal)
          const err = part.error
          throw err instanceof Error ? err : new Error(String(err))
        }
        default:
          break
      }
    }

    return {
      content,
      reasoning: reasoning || undefined,
      toolCalls,
      finishReason,
      usage,
    }
  }

  private async runMockDemoStream(
    req: LlmChatStreamRequest,
    callbacks: LlmStreamCallbacks,
    signal?: AbortSignal
  ): Promise<LlmChatStreamResult> {
    const emitChunks = async (text: string): Promise<string> => {
      const chunkSize = 16
      let out = ''
      for (let i = 0; i < text.length; i += chunkSize) {
        if (signal?.aborted) throw createAbortError(signal)
        const chunk = text.slice(i, i + chunkSize)
        out += chunk
        callbacks.onDelta?.(chunk)
        await new Promise((r) => setTimeout(r, 0))
      }
      return out
    }

    const availableTools = new Set((req.tools ?? []).map((t) => t.function.name))
    const lastMsg = req.messages.at(-1)
    const lastUserPrompt =
      [...req.messages].reverse().find((m) => m.role === 'user')?.content ?? ''

    // 工具执行完成后的后续轮次
    if (lastMsg?.role === 'tool') {
      const recentToolResults: LlmMessage[] = []
      for (let i = req.messages.length - 1; i >= 0; i--) {
        if (req.messages[i].role === 'tool') recentToolResults.unshift(req.messages[i])
        else break
      }
      const summary = recentToolResults
        .map((m) => {
          const name = m.name ?? 'tool'
          const body = (m.content ?? '').slice(0, 600)
          return `- **${name}**：${body}`
        })
        .join('\n')
      const reply = `【离线演示 AI】已完成工具调用：\n${summary}\n\n如需真实多步推理，请在设置中切换 DeepSeek / OpenAI / Ollama。`
      const content = await emitChunks(reply)
      const usage: LlmUsage = {
        promptTokens: Math.ceil(lastUserPrompt.length / 2),
        completionTokens: Math.ceil(content.length / 2),
        totalTokens: Math.ceil((lastUserPrompt.length + content.length) / 2),
      }
      callbacks.onUsage?.(usage)
      return { content, toolCalls: [], finishReason: 'stop', usage }
    }

    // 已注册工具时返回确定性的工具调用
    if (availableTools.size > 0) {
      let chosen: { name: string; args: Record<string, unknown>; thought: string } | null = null
      const lower = lastUserPrompt.toLowerCase()

      if (
        availableTools.has('widget.create') &&
        (/创建|生成|新建|做个|做一个/.test(lastUserPrompt) && /挂件|插件|widget|组件/i.test(lastUserPrompt))
      ) {
        chosen = {
          name: 'widget.create',
          args: {
            prompt: lastUserPrompt,
            forceSelfHealDemo: /自愈|FORCE_SELF_HEAL_DEMO/i.test(lastUserPrompt),
          },
          thought: '检测到创建桌面挂件请求，将调用 widget.create 工具走 JIT 编译与试挂载自愈管线。',
        }
      } else if (
        availableTools.has('widget.repair') &&
        (/修复|修好|熔断|崩溃|repair/i.test(lastUserPrompt))
      ) {
        chosen = {
          name: 'widget.repair',
          args: {
            pluginId: extractPluginIdFromText(lastUserPrompt) ?? 'builtin.clock-note',
            errorMessage: lastUserPrompt,
          },
          thought: '检测到挂件修复请求，将调用 widget.repair 工具。',
        }
      } else if (
        availableTools.has('widget.modify') &&
        (/修改|魔改|改成|调整.*挂件|modify/i.test(lastUserPrompt))
      ) {
        chosen = {
          name: 'widget.modify',
          args: {
            pluginId: extractPluginIdFromText(lastUserPrompt) ?? 'builtin.clock-note',
            instruction: lastUserPrompt,
          },
          thought: '检测到挂件局部修改请求，将调用 widget.modify 工具。',
        }
      } else if (
        availableTools.has('os.list_windows') &&
        (lower.includes('窗口') || lower.includes('chrome') || lower.includes('list_windows') || lower.includes('列出'))
      ) {
        chosen = {
          name: 'os.list_windows',
          args: {},
          thought: '先调用 os.list_windows 获取当前打开的窗口列表与所在屏幕。',
        }
      }

      if (chosen) {
        if (signal?.aborted) throw createAbortError(signal)
        const effortNote =
          req.reasoningEffort && req.reasoningEffort !== 'default'
            ? `（思考强度: ${req.reasoningEffort}）`
            : ''
        const thought = req.reasoningEffort === 'none' ? undefined : `${chosen.thought}${effortNote}`
        if (thought) callbacks.onReasoningDelta?.(thought)
        const call: LlmToolCall = {
          id: `mock-tc-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          type: 'function',
          function: {
            name: chosen.name,
            arguments: JSON.stringify(chosen.args),
          },
        }
        callbacks.onToolCallDelta?.(0, call)
        return {
          content: '',
          reasoning: thought,
          toolCalls: [call],
          finishReason: 'tool-calls',
        }
      }
    }

    const fallbackReply = `【离线演示 AI 流式回复】已收到指令：${lastUserPrompt.slice(0, 120)}。你可以尝试说“列出当前窗口”或“创建一个剪贴板挂件”，也可以在 LLM 设置中切换 DeepSeek / OpenAI / Ollama 接入真实大模型。`
    const effortNote =
      req.reasoningEffort && req.reasoningEffort !== 'default'
        ? `（当前思考强度: ${req.reasoningEffort}）`
        : ''
    const fallbackReasoning =
      req.reasoningEffort === 'none'
        ? undefined
        : `当前处于免 Key 离线演示模式，正在生成流式响应。${effortNote}`
    if (fallbackReasoning) callbacks.onReasoningDelta?.(fallbackReasoning)
    const content = await emitChunks(fallbackReply)
    const usage: LlmUsage = {
      promptTokens: Math.ceil(lastUserPrompt.length / 2),
      completionTokens: Math.ceil(content.length / 2),
      totalTokens: Math.ceil((lastUserPrompt.length + content.length) / 2),
    }
    callbacks.onUsage?.(usage)
    return {
      content,
      reasoning: fallbackReasoning,
      toolCalls: [],
      finishReason: 'stop',
      usage,
    }
  }

  private runMockDemo(messages: LlmMessage[]): string {
    const joined = messages.map((m) => m.content ?? '').join('\n')
    const userPrompt = messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''

    // 检测是否为修改请求
    const modifyMatch = joined.match(
      /CURRENT_MANIFEST_JSON:\s*(\{[\s\S]*?\})\s*CURRENT_SOURCE_TSX:\s*```tsx\n([\s\S]*?)\n```/
    )
    const instructionMatch = joined.match(/USER_INSTRUCTION:\s*(.+)/)

    if (modifyMatch && instructionMatch && !joined.includes('FORCE_SELF_HEAL_DEMO')) {
      const manifest = JSON.parse(modifyMatch[1])
      const src = modifyMatch[2]
      const modified = applyDemoModification(instructionMatch[1].trim(), src, manifest)
      return JSON.stringify(modified)
    }

    // 若包含自愈重试消息，则返回修复后的正常挂件
    if (joined.includes('SELF_HEAL_ERROR:')) {
      const reqMatch = joined.match(/ORIGINAL_REQUEST:\s*(.+)/)
      const prefMatch = joined.match(/PREFERRED_ID:\s*([^\s\n]+)/)
      const widget = pickDemoWidget(reqMatch?.[1] ?? userPrompt, prefMatch?.[1])
      return JSON.stringify(widget)
    }

    // 若用户刻意开启了“测试自愈”，则在第 1 次尝试返回损坏的 TSX！
    if (joined.includes('FORCE_SELF_HEAL_DEMO')) {
      return JSON.stringify({
        manifest: pickDemoWidget('剪贴板代码收藏匣').manifest,
        sourceTsx: `import React from 'react'; export default function BrokenDemo() { return (<div>语法错误演示 // missing closing tag`,
      })
    }

    // 检查是否为常规生成提示词
    if (joined.includes('ORIGINAL_REQUEST:')) {
      const reqMatch = joined.match(/ORIGINAL_REQUEST:\s*(.+)/)
      const prefMatch = joined.match(/PREFERRED_ID:\s*([^\s\n]+)/)
      const widget = pickDemoWidget(reqMatch?.[1] ?? userPrompt, prefMatch?.[1])
      return JSON.stringify(widget)
    }

    return `【离线演示 AI 回复】已收到指令：${userPrompt.slice(0, 120)}。你可以在 LLM 设置中切换 DeepSeek / OpenAI / Ollama 接入真实大模型。`
  }
}

export * from './mock-templates'
