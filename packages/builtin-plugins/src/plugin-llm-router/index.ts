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
  type UserContent,
} from 'ai'
import { createOpenAI } from '@ai-sdk/openai'
import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  REASONING_EFFORT_OPTIONS,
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
  type ProviderReasoningSnapshot,
  type ProviderRemainingQuota,
  type ReasoningOptionItem,
} from '@superagent/shared'
import type { LlmServiceContract } from '@superagent/host-kernel'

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
  const preset =
    raw.provider !== 'custom'
      ? THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === raw.provider || p.id === raw.id)
      : undefined
  const presetModelById = new Map(
    (preset?.models ?? []).map((m) => [m.id.trim(), m])
  )
  const out: LlmModelDescriptor[] = []
  const seen = new Set<string>()
  const push = (item: LlmModelDescriptor) => {
    const id = item.id.trim()
    if (!id || seen.has(id)) return
    seen.add(id)
    const presetMatch = presetModelById.get(id)
    const effectiveReasoning =
      item.reasoningOptions && item.reasoningOptions.length > 0
        ? item.reasoningOptions
        : presetMatch?.reasoningOptions
    const effectiveDefaultReasoning =
      item.defaultReasoning !== undefined
        ? item.defaultReasoning
        : presetMatch?.defaultReasoning
    out.push({
      id,
      ...(item.label ? { label: item.label } : {}),
      ...(effectiveReasoning && effectiveReasoning.length > 0
        ? { reasoningOptions: effectiveReasoning.map((r) => ({ ...r })) }
        : {}),
      ...(effectiveDefaultReasoning !== undefined
        ? { defaultReasoning: effectiveDefaultReasoning }
        : {}),
    })
  }
  if (Array.isArray(raw.models) && raw.models.length > 0) {
    for (const m of raw.models) push(m)
  } else if (preset) {
    for (const m of preset.models) push(m)
  }
  if (raw.model) push({ id: raw.model, label: raw.model })
  return out
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function parseReasoningEffortArray(raw: unknown): ReasoningOptionItem[] {
  if (!Array.isArray(raw) || raw.length === 0) return []
  const out: ReasoningOptionItem[] = []
  const seen = new Set<string>()
  for (const el of raw) {
    if (typeof el === 'string') {
      const id = el.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push({ id, label: id })
      continue
    }
    const obj = asRecord(el)
    if (!obj) continue
    const id =
      nonEmptyString(obj.reasoningEffort) ??
      nonEmptyString(obj.reasoning_effort) ??
      nonEmptyString(obj.id) ??
      nonEmptyString(obj.value) ??
      nonEmptyString(obj.level)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const label = nonEmptyString(obj.label) ?? nonEmptyString(obj.name) ?? id
    const desc = nonEmptyString(obj.desc) ?? nonEmptyString(obj.description)
    out.push({
      id,
      label,
      ...(desc ? { desc } : {}),
    })
  }
  return out
}

function extractModelReasoningSnapshot(item: Record<string, unknown>): ProviderReasoningSnapshot {
  const capabilities = asRecord(item.capabilities)
  const reasoningObj = asRecord(item.reasoning)
  const thinkingObj = asRecord(item.thinking)
  const capReasoning = asRecord(capabilities?.reasoning)
  const capThinking = asRecord(capabilities?.thinking)

  const current =
    nonEmptyString(item.default_reasoning_effort) ??
    nonEmptyString(item.defaultReasoningEffort) ??
    nonEmptyString(item.default_thinking_level) ??
    nonEmptyString(item.defaultThinkingLevel) ??
    nonEmptyString(reasoningObj?.default) ??
    nonEmptyString(thinkingObj?.default) ??
    nonEmptyString(capReasoning?.default) ??
    nonEmptyString(capThinking?.default)

  const candidateArrays: unknown[] = [
    item.supported_reasoning_efforts,
    item.supportedReasoningEfforts,
    item.reasoning_efforts,
    item.reasoningEfforts,
    item.reasoning_effort_options,
    item.reasoningEffortOptions,
    item.reasoning_options,
    item.reasoningOptions,
    item.thinking_levels,
    item.thinkingLevels,
    capabilities?.reasoning_efforts,
    capabilities?.reasoningEfforts,
    capabilities?.thinking_levels,
    capabilities?.thinkingLevels,
    capReasoning?.efforts,
    capReasoning?.levels,
    capReasoning?.options,
    capThinking?.efforts,
    capThinking?.levels,
    capThinking?.options,
    reasoningObj?.efforts,
    reasoningObj?.levels,
    reasoningObj?.options,
    thinkingObj?.efforts,
    thinkingObj?.levels,
    thinkingObj?.options,
  ]

  for (const candidate of candidateArrays) {
    const parsed = parseReasoningEffortArray(candidate)
    if (parsed.length > 0) {
      return {
        options: parsed,
        ...(current !== undefined ? { current } : {}),
      }
    }
  }

  const supportedParams = Array.isArray(item.supported_parameters)
    ? item.supported_parameters
    : []
  const hasSupportedReasoningParam = supportedParams.some(
    (p) => p === 'reasoning' || p === 'reasoning_effort' || p === 'thinking'
  )

  const supportsReasoning =
    item.thinking === true ||
    item.reasoning === true ||
    item.supports_reasoning === true ||
    item.supportsReasoning === true ||
    capabilities?.thinking === true ||
    capThinking?.supported === true ||
    capabilities?.reasoning === true ||
    capReasoning?.supported === true ||
    reasoningObj?.supported === true ||
    thinkingObj?.supported === true ||
    hasSupportedReasoningParam

  if (supportsReasoning) {
    return {
      options: REASONING_EFFORT_OPTIONS.map((o) => ({ ...o })),
      ...(current !== undefined ? { current } : {}),
    }
  }

  return { options: [] }
}

function buildCatalogReasoningByModel(
  catalog: LlmModelDescriptor[]
): Record<string, ProviderReasoningSnapshot> {
  const out: Record<string, ProviderReasoningSnapshot> = {}
  for (const m of catalog) {
    const id = m.id.trim()
    if (!id) continue
    const options =
      m.reasoningOptions && m.reasoningOptions.length > 0
        ? m.reasoningOptions.map((r) => ({ ...r }))
        : []
    out[id] = {
      options,
      ...(m.defaultReasoning !== undefined ? { current: m.defaultReasoning } : {}),
    }
  }
  return out
}

function buildCatalogReasoningResponse(
  catalog: LlmModelDescriptor[],
  defaultModelId?: string
): Pick<ProviderModelsResponse, 'reasoningByModel' | 'reasoningOptions' | 'currentReasoning'> {
  const reasoningByModel = buildCatalogReasoningByModel(catalog)
  const cleanDefault = defaultModelId?.trim()
  const defaultSnap = cleanDefault ? reasoningByModel[cleanDefault] : undefined
  return {
    ...(Object.keys(reasoningByModel).length > 0 ? { reasoningByModel } : {}),
    ...(defaultSnap && defaultSnap.options.length > 0
      ? {
          reasoningOptions: defaultSnap.options.map((r) => ({ ...r })),
          ...(defaultSnap.current !== undefined ? { currentReasoning: defaultSnap.current } : {}),
        }
      : {}),
  }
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
      if (msg.images && msg.images.length > 0) {
        const parts: Exclude<UserContent, string> = [
          {
            type: 'text',
            text: msg.content && msg.content.trim().length > 0 ? msg.content : '请查看附带的图片。',
          },
          ...msg.images.map((img) => ({
            type: 'file' as const,
            data: img.dataBase64,
            mediaType: img.mimeType,
            ...(img.name ? { filename: img.name } : {}),
          })),
        ]
        out.push({ role: 'user', content: parts })
      } else {
        out.push({ role: 'user', content: msg.content ?? '' })
      }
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
    activeId: '',
    providers: new Map(),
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
      if (!p || p.removed || id === 'mock-demo' || (p as { provider?: string }).provider === 'mock-demo') {
        continue
      }
      this.state.providers.set(id, { ...p })
    }
    if (merged.activeLlmProvider && this.state.providers.has(merged.activeLlmProvider)) {
      this.state.activeId = merged.activeLlmProvider
    } else if (!this.state.activeId || !this.state.providers.has(this.state.activeId)) {
      const firstEnabled = Array.from(this.state.providers.values()).find((p) => p.enabled !== false)
      this.state.activeId = firstEnabled?.id ?? ''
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
      enabled: p.enabled !== undefined ? Boolean(p.enabled) : true,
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

  getActiveProvider(): LlmProviderConfig | null {
    const p = this.state.activeId ? this.state.providers.get(this.state.activeId) : undefined
    return p ? this.maskProvider(p) : null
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
    const masked = this.getActiveProvider()!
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
      enabled: cfg.enabled !== undefined ? Boolean(cfg.enabled) : prev?.enabled ?? true,
      removed: false,
    }
    const shouldAutoActivate = !this.state.activeId || !this.state.providers.has(this.state.activeId)
    this.state.providers.set(cfg.id, next)
    if (shouldAutoActivate) {
      this.state.activeId = cfg.id
    }
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.llmProviders ??= {}
      p.llmProviders[cfg.id] = next
      if (shouldAutoActivate) {
        p.activeLlmProvider = cfg.id
      }
      return p
    })
    this.state.syncSeq += 1
    this.state.providers.set(cfg.id, next)
    if (shouldAutoActivate) {
      this.state.activeId = cfg.id
    }
    const masked = this.maskProvider(next)
    if (this.state.activeId === cfg.id || shouldAutoActivate) {
      this.ownerCtx.emit('llm:provider-changed', masked)
      this.ownerCtx.get('gateway')?.broadcast('llm:provider-changed', masked)
    }
    return masked
  }

  async deleteProvider(id: string): Promise<boolean> {
    await this.state.initPromise
    const prev = this.state.providers.get(id)
    if (!prev) return false
    this.state.syncSeq += 1
    this.state.providers.delete(id)
    const wasActive = this.state.activeId === id
    let nextActiveId = this.state.activeId
    if (wasActive) {
      const remaining = Array.from(this.state.providers.values())
      const nextProv = remaining.find((p) => p.enabled !== false) ?? remaining[0]
      nextActiveId = nextProv?.id ?? ''
      this.state.activeId = nextActiveId
    }
    await this.ownerCtx.configPatch.applyPatch((p) => {
      if (p.llmProviders && id in p.llmProviders) {
        delete p.llmProviders[id]
      }
      if (wasActive) {
        p.activeLlmProvider = nextActiveId || undefined
      }
      return p
    })
    this.state.syncSeq += 1
    this.state.providers.delete(id)
    if (wasActive) {
      this.state.activeId = nextActiveId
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
    const catalogReasoning = buildCatalogReasoningResponse(fallbackCatalog, stored?.model)
    const baseUrl = req.baseUrl.trim().replace(/\/+$/, '')
    if (!baseUrl) {
      return {
        models: fallbackCatalog,
        source: 'catalog',
        ...catalogReasoning,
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
        data?: Array<Record<string, unknown>>
        models?: Array<Record<string, unknown>>
      }
      const catalogById = new Map(fallbackCatalog.map((m) => [m.id.trim(), m]))
      const presetForStored =
        stored && stored.provider !== 'custom'
          ? THIRD_PARTY_PROVIDER_PRESETS.find((p) => p.id === stored.provider)
          : undefined
      if (presetForStored) {
        for (const pm of presetForStored.models) {
          const pmId = pm.id.trim()
          if (!pmId || !pm.reasoningOptions?.length) continue
          const existing = catalogById.get(pmId)
          if (!existing) {
            catalogById.set(pmId, {
              ...pm,
              reasoningOptions: pm.reasoningOptions.map((r) => ({ ...r })),
            })
          } else if (!existing.reasoningOptions?.length) {
            catalogById.set(pmId, {
              ...existing,
              reasoningOptions: pm.reasoningOptions.map((r) => ({ ...r })),
              ...(existing.defaultReasoning === undefined && pm.defaultReasoning !== undefined
                ? { defaultReasoning: pm.defaultReasoning }
                : {}),
            })
          }
        }
      }
      const discovered: ProviderModelOption[] = []
      const reasoningByModel: Record<string, ProviderReasoningSnapshot> = {}
      const recordModelReasoning = (id: string, rawItem: Record<string, unknown>) => {
        const snap = extractModelReasoningSnapshot(rawItem)
        if (snap.options.length > 0) {
          reasoningByModel[id] = snap
          return
        }
        const catalogItem = catalogById.get(id)
        if (catalogItem?.reasoningOptions && catalogItem.reasoningOptions.length > 0) {
          reasoningByModel[id] = {
            options: catalogItem.reasoningOptions.map((r) => ({ ...r })),
            ...(catalogItem.defaultReasoning !== undefined
              ? { current: catalogItem.defaultReasoning }
              : {}),
          }
          return
        }
        reasoningByModel[id] = { options: [] }
      }
      if (req.api === 'google-generative-ai' && Array.isArray(json.models)) {
        for (const item of json.models) {
          const name = nonEmptyString(item?.name)
          if (!name) continue
          const id = name.replace(/^models\//, '')
          discovered.push({ id, label: nonEmptyString(item.displayName) || id })
          recordModelReasoning(id, item)
        }
      } else if (Array.isArray(json.data)) {
        for (const item of json.data) {
          const id = nonEmptyString(item?.id)
          if (!id) continue
          discovered.push({
            id,
            label: nonEmptyString(item.display_name) || nonEmptyString(item.name) || id,
          })
          recordModelReasoning(id, item)
        }
      }
      const models = dedupeModelOptions(discovered)
      if (models.length === 0) {
        return {
          models: fallbackCatalog,
          source: 'catalog',
          ...catalogReasoning,
          error: '接口未返回可用模型列表，已回退到内置目录',
        }
      }
      const defaultSnap = stored?.model ? reasoningByModel[stored.model] : undefined
      return {
        models,
        source: 'endpoint',
        reasoningByModel,
        ...(defaultSnap && defaultSnap.options.length > 0
          ? {
              reasoningOptions: defaultSnap.options.map((r) => ({ ...r })),
              ...(defaultSnap.current !== undefined
                ? { currentReasoning: defaultSnap.current }
                : {}),
            }
          : {}),
      }
    } catch (err) {
      return {
        models: fallbackCatalog,
        source: 'catalog',
        ...catalogReasoning,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async listProviderModels(providerId: string): Promise<ProviderModelsResponse> {
    await this.state.initPromise
    const raw = this.state.providers.get(providerId)
    if (!raw) {
      return { models: [], source: 'catalog', error: `未找到提供商: ${providerId}` }
    }
    const catalog = resolveCatalogModels(raw)
    const hasKey = Boolean(raw.apiKey || resolveEnvApiKey(raw.provider))
    const canProbeWithoutKey = raw.provider === 'ollama' || raw.baseUrl.includes('localhost') || raw.baseUrl.includes('127.0.0.1')
    if (!hasKey && !canProbeWithoutKey) {
      return {
        models: catalog,
        source: 'catalog',
        ...buildCatalogReasoningResponse(catalog, raw.model),
      }
    }
    return this.discoverModels({
      api: inferApiProtocol(raw),
      baseUrl: raw.baseUrl,
      providerId: raw.id,
    })
  }

  async queryProviderQuota(providerId: string): Promise<ProviderRemainingQuota | null> {
    await this.state.initPromise
    const raw = this.state.providers.get(providerId)
    if (!raw || raw.enabled === false) return null
    const apiKey = raw.apiKey || resolveEnvApiKey(raw.provider)
    const baseUrl = raw.baseUrl.trim().replace(/\/+$/, '')
    const isDeepSeek = raw.provider === 'deepseek' || /api\.deepseek\.com/i.test(baseUrl)
    const isMoonshot = raw.provider === 'moonshotai' || /api\.moonshot\.(cn|ai)/i.test(baseUrl)
    const isOpenRouter = /openrouter\.ai/i.test(baseUrl)
    if (!isDeepSeek && !isMoonshot && !isOpenRouter) return null
    if (!apiKey) return null

    const meta = {
      providerKey: `llm:${raw.id}`,
      providerKind: 'llm' as const,
      providerId: raw.id,
      providerLabel: raw.label || raw.id,
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10_000)
    try {
      const headers = { Authorization: `Bearer ${apiKey}` }
      if (isDeepSeek) {
        const root = baseUrl.replace(/\/v1$/i, '')
        const res = await fetch(`${root}/user/balance`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        })
        if (!res.ok) {
          const text = await res.text().catch(() => '')
          throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`)
        }
        const json = (await res.json()) as {
          balance_infos?: Array<{
            currency?: string
            total_balance?: string | number
            granted_balance?: string | number
            topped_up_balance?: string | number
          }>
        }
        const infos = Array.isArray(json.balance_infos) ? json.balance_infos : []
        const balances = infos
          .filter((info) => info && info.total_balance !== undefined)
          .map((info) => ({
            currency: String(info.currency || 'CNY'),
            total: String(info.total_balance),
            ...(info.granted_balance !== undefined ? { granted: String(info.granted_balance) } : {}),
            ...(info.topped_up_balance !== undefined ? { toppedUp: String(info.topped_up_balance) } : {}),
          }))
        const buckets = balances.map((b, idx) => ({
          id: `balance-${b.currency}-${idx}`,
          label: `${b.currency} 余额`,
          remainingText: `${b.total} ${b.currency}`,
        }))
        const summary = balances.map((b) => `${b.total} ${b.currency}`).join(' · ')
        return {
          ...meta,
          status: 'ok',
          ...(summary ? { summary } : {}),
          buckets,
          balances,
          queriedAt: Date.now(),
        }
      }

      if (isMoonshot) {
        const root = /\/v1$/i.test(baseUrl) ? baseUrl : `${baseUrl}/v1`
        const res = await fetch(`${root}/users/me/balance`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        })
        if (!res.ok) {
          const text = await res.text().catch(() => '')
          throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`)
        }
        const json = (await res.json()) as {
          data?: {
            available_balance?: number | string
            voucher_balance?: number | string
            cash_balance?: number | string
          }
        }
        const d = json.data ?? {}
        const total = d.available_balance !== undefined ? String(d.available_balance) : '0'
        const granted = d.voucher_balance !== undefined ? String(d.voucher_balance) : undefined
        const toppedUp = d.cash_balance !== undefined ? String(d.cash_balance) : undefined
        const balances = [
          {
            currency: 'CNY',
            total,
            ...(granted !== undefined ? { granted } : {}),
            ...(toppedUp !== undefined ? { toppedUp } : {}),
          },
        ]
        return {
          ...meta,
          status: 'ok',
          summary: `${total} CNY`,
          buckets: [
            {
              id: 'moonshot-balance',
              label: '可用余额',
              remainingText: `${total} CNY`,
            },
          ],
          balances,
          queriedAt: Date.now(),
        }
      }

      // OpenRouter
      const res = await fetch('https://openrouter.ai/api/v1/credits', {
        method: 'GET',
        headers,
        signal: controller.signal,
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        throw new Error(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`)
      }
      const json = (await res.json()) as {
        data?: { total_credits?: number; total_usage?: number }
      }
      const totalCredits =
        typeof json.data?.total_credits === 'number' && Number.isFinite(json.data.total_credits)
          ? json.data.total_credits
          : 0
      const totalUsage =
        typeof json.data?.total_usage === 'number' && Number.isFinite(json.data.total_usage)
          ? json.data.total_usage
          : 0
      const remaining = Math.max(0, totalCredits - totalUsage)
      const remainingPercent =
        totalCredits > 0 ? Math.round((remaining / totalCredits) * 1000) / 10 : undefined
      const remStr = `$${remaining.toFixed(2)}`
      return {
        ...meta,
        status: 'ok',
        summary: remStr,
        buckets: [
          {
            id: 'openrouter-credits',
            label: 'Credits Remaining',
            ...(remainingPercent !== undefined ? { remainingPercent } : {}),
            remainingText: `${remStr} / $${totalCredits.toFixed(2)}`,
          },
        ],
        balances: [{ currency: 'USD', total: remaining.toFixed(2) }],
        queriedAt: Date.now(),
      }
    } catch (err) {
      return {
        ...meta,
        status: 'error',
        buckets: [],
        error: err instanceof Error ? err.message : String(err),
        queriedAt: Date.now(),
      }
    } finally {
      clearTimeout(timer)
    }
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
    const raw = targetId ? this.state.providers.get(targetId) : undefined
    if (!raw && !this.state.testModelFactory) {
      throw new Error('尚未配置可用的模型提供商，请先在「设置 → 模型提供商」中添加并开启提供商或本地智能体')
    }

    const effective: Omit<LlmProviderConfig, 'hasApiKey'> = raw ?? {
      id: targetId || 'test',
      provider: 'custom',
      api: 'openai-completions',
      label: 'Test',
      baseUrl: 'https://test.local/v1',
      model: options?.model || 'test-model',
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
    const raw = targetId ? this.state.providers.get(targetId) : undefined
    if (!raw && !this.state.testModelFactory) {
      throw new Error('尚未配置可用的模型提供商，请先在「设置 → 模型提供商」中添加并开启提供商或本地智能体')
    }

    const effective: Omit<LlmProviderConfig, 'hasApiKey'> = raw ?? {
      id: targetId || 'test',
      provider: 'custom',
      api: 'openai-completions',
      label: 'Test',
      baseUrl: 'https://test.local/v1',
      model: req.model || 'test-model',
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
}
