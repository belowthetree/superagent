import { Service, type Context } from '@deepseek-ai/cordis'
import type { LlmMessage, LlmProviderConfig } from '@superagent/shared'
import type { LlmServiceContract } from '@superagent/host-kernel'
import { applyDemoModification, pickDemoWidget } from './mock-templates'

function resolveEnvApiKey(provider: string): string | undefined {
  if (provider === 'deepseek') return process.env.DEEPSEEK_API_KEY
  if (provider === 'openai') return process.env.OPENAI_API_KEY
  return undefined
}

/**
 * Capability-seam LLM router (`ctx.llm`).
 * Supports hot-swapping between offline demo mode, DeepSeek, OpenAI, Ollama, and custom OpenAI-compatible endpoints.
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
  } = {
    activeId: 'mock-demo',
    providers: new Map([
      ['mock-demo', { id: 'mock-demo', provider: 'mock-demo', label: '内置离线演示 AI（免 Key）', baseUrl: 'mock://local', model: 'superagent-demo-v1' }],
      ['deepseek', { id: 'deepseek', provider: 'deepseek', label: 'DeepSeek Chat', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' }],
      ['openai', { id: 'openai', provider: 'openai', label: 'OpenAI GPT', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' }],
      ['ollama', { id: 'ollama', provider: 'ollama', label: 'Ollama 本地模型', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5-coder:7b' }],
    ]),
    initPromise: Promise.resolve(),
    syncSeq: 0,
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
    gw.expose('llm.upsertProvider', (cfg: Omit<LlmProviderConfig, 'hasApiKey'>) => this.upsertProvider(cfg))
    gw.expose('llm.chat', (messages: LlmMessage[], options?: { temperature?: number }) =>
      this.chat(messages, options)
    )
  }

  private async syncFromConfig(): Promise<void> {
    const seq = ++this.state.syncSeq
    const merged = await this.ownerCtx.configPatch.getMerged()
    if (seq !== this.state.syncSeq) return
    this.state.providers.clear()
    for (const [id, p] of Object.entries(merged.llmProviders)) {
      this.state.providers.set(id, { ...p })
    }
    if (this.state.providers.has(merged.activeLlmProvider)) {
      this.state.activeId = merged.activeLlmProvider
    }
  }

  private maskProvider(p: Omit<LlmProviderConfig, 'hasApiKey'>): LlmProviderConfig {
    const key = p.apiKey || resolveEnvApiKey(p.provider)
    return {
      id: p.id,
      provider: p.provider,
      label: p.label,
      baseUrl: p.baseUrl,
      model: p.model,
      hasApiKey: Boolean(key),
    }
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
    const prev = this.state.providers.get(cfg.id)
    const next = {
      ...cfg,
      apiKey: cfg.apiKey !== undefined && cfg.apiKey !== '' ? cfg.apiKey : prev?.apiKey,
    }
    this.state.providers.set(cfg.id, next)
    await this.ownerCtx.configPatch.applyPatch((p) => {
      p.llmProviders ??= {}
      p.llmProviders[cfg.id] = next
      return p
    })
    return this.maskProvider(next)
  }

  async chat(messages: LlmMessage[], options?: { temperature?: number }): Promise<string> {
    const raw = this.state.providers.get(this.state.activeId)
    if (!raw || raw.provider === 'mock-demo') {
      return this.runMockDemo(messages)
    }

    const apiKey = raw.apiKey || resolveEnvApiKey(raw.provider)
    const url = `${raw.baseUrl.replace(/\/+$/, '')}/chat/completions`
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: raw.model,
        messages,
        temperature: options?.temperature ?? 0.3,
      }),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 300)}`)
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const content = json.choices?.[0]?.message?.content
    if (!content) {
      throw new Error('LLM returned empty content')
    }
    return content
  }

  private runMockDemo(messages: LlmMessage[]): string {
    const joined = messages.map((m) => m.content).join('\n')
    const userPrompt = messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''

    // Detect if this is a modification request
    const modifyMatch = joined.match(/CURRENT_MANIFEST_JSON:\s*(\{[\s\S]*?\})\s*CURRENT_SOURCE_TSX:\s*```tsx\n([\s\S]*?)\n```/)
    const instructionMatch = joined.match(/USER_INSTRUCTION:\s*(.+)/)

    if (modifyMatch && instructionMatch && !joined.includes('FORCE_SELF_HEAL_DEMO')) {
      const manifest = JSON.parse(modifyMatch[1])
      const src = modifyMatch[2]
      const modified = applyDemoModification(instructionMatch[1].trim(), src, manifest)
      return JSON.stringify(modified)
    }

    // If self-healing retry message is present, return clean fixed widget
    if (joined.includes('SELF_HEAL_ERROR:')) {
      const reqMatch = joined.match(/ORIGINAL_REQUEST:\s*(.+)/)
      const prefMatch = joined.match(/PREFERRED_ID:\s*([^\s\n]+)/)
      const widget = pickDemoWidget(reqMatch?.[1] ?? userPrompt, prefMatch?.[1])
      return JSON.stringify(widget)
    }

    // If user intentionally enabled "Test Self-Healing", emit broken TSX on attempt 1!
    if (joined.includes('FORCE_SELF_HEAL_DEMO')) {
      return JSON.stringify({
        manifest: pickDemoWidget('剪贴板代码收藏匣').manifest,
        sourceTsx: `import React from 'react'; export default function BrokenDemo() { return (<div>语法错误演示 // missing closing tag`,
      })
    }

    // Check if normal generation prompt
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
