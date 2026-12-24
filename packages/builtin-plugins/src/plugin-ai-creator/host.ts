import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DeskPluginManifestSchema,
  findFreeRect,
  type AiGenerateRequest,
  type AiModifyRequest,
  type AiPipelineEvent,
  type AiPipelineResult,
  type AiRepairRequest,
  type DeskPluginManifest,
  type LlmMessage,
  type TrialMountPayload,
  type TrialMountResult,
} from '@superagent/shared'
import type { AiCreatorServiceContract } from '@superagent/host-kernel'

const MAX_HEAL_ATTEMPTS = 3
const TRIAL_TIMEOUT_MS = 1500

export type TrialRunnerFn = (payload: TrialMountPayload) => Promise<TrialMountResult>

function parseAiPluginPayload(raw: string): { manifest: DeskPluginManifest; sourceTsx: string; hostJs?: string } {
  const trimmed = raw.trim()

  // 1) Try direct JSON
  const tryJson = (text: string) => {
    const parsed = JSON.parse(text)
    if (parsed && parsed.manifest && typeof parsed.sourceTsx === 'string') {
      const manifest = DeskPluginManifestSchema.parse(parsed.manifest) as DeskPluginManifest
      return { manifest, sourceTsx: parsed.sourceTsx, hostJs: typeof parsed.hostJs === 'string' ? parsed.hostJs : undefined }
    }
    return null
  }

  try {
    const direct = tryJson(trimmed)
    if (direct) return direct
  } catch {
    // continue
  }

  // 2) Try JSON code fence
  const jsonFence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (jsonFence) {
    try {
      const fromFence = tryJson(jsonFence[1].trim())
      if (fromFence) return fromFence
    } catch {
      // continue
    }
  }

  // 3) Try extracting first {...} object
  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const extracted = tryJson(trimmed.slice(firstBrace, lastBrace + 1))
      if (extracted) return extracted
    } catch {
      // continue
    }
  }

  throw new Error('AI 输出无法解析为合法的 { manifest, sourceTsx } JSON 载荷')
}

/**
 * AI App-to-Plugin Pipeline with Runtime Introspection, in-memory esbuild JIT,
 * 1500ms Trial Mount Observation Window, and automatic 3-attempt Self-Healing Loop.
 */
export class AiCreatorService extends Service implements AiCreatorServiceContract {
  static readonly provide = 'aiCreator'
  static readonly inject = ['llm', 'jitCompiler', 'protocol', 'inspectHost', 'sandboxHost', 'configPatch', 'gateway']

  private readonly ownerCtx: Context
  private readonly pendingTrials = new Map<
    string,
    { resolve: (res: TrialMountResult) => void; timer: NodeJS.Timeout }
  >()
  private readonly customTrialHolder: { fn: TrialRunnerFn | null } = { fn: null }

  constructor(ctx: Context) {
    super(ctx, 'aiCreator')
    this.ownerCtx = ctx

    const gw = ctx.gateway
    gw.expose('ai.generatePlugin', (req: AiGenerateRequest) => this.generatePlugin(req))
    gw.expose('ai.modifyPlugin', (req: AiModifyRequest) => this.modifyPlugin(req))
    gw.expose('ai.repairPlugin', (req: AiRepairRequest) => this.repairPlugin(req))
    gw.expose('ai.getPluginSource', (pluginId: string) => this.getPluginSource(pluginId))
    gw.expose('ai.reportTrialResult', (trialId: string, result: TrialMountResult) =>
      this.reportTrialResult(trialId, result)
    )

    ctx.effect(() => () => {
      for (const [, p] of this.pendingTrials) {
        clearTimeout(p.timer)
        p.resolve({ ok: false, message: 'Host disposed' })
      }
      this.pendingTrials.clear()
    }, 'ai-creator:cleanup')
  }

  /**
   * Optional test hook allowing headless unit tests to simulate trial iframe mount/error.
   */
  setTrialRunner(fn: TrialRunnerFn | null): void {
    this.customTrialHolder.fn = fn
  }

  reportTrialResult(trialId: string, result: TrialMountResult): boolean {
    const pending = this.pendingTrials.get(trialId)
    if (!pending) return false
    clearTimeout(pending.timer)
    this.pendingTrials.delete(trialId)
    pending.resolve(result)
    return true
  }

  private async runTrialMount(payload: TrialMountPayload): Promise<TrialMountResult> {
    if (this.customTrialHolder.fn) {
      return this.customTrialHolder.fn(payload)
    }

    // Broadcast to renderer trial sandbox runner
    this.ownerCtx.gateway.broadcast('ai:trial-mount', payload)
    return new Promise<TrialMountResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingTrials.delete(payload.trialId)
        resolve({
          ok: false,
          message: `试挂载观察窗超时 (${payload.timeoutMs}ms 未收到 plugin:mounted 信号)`,
          phase: 'timeout',
        })
      }, payload.timeoutMs)
      this.pendingTrials.set(payload.trialId, { resolve, timer })
    })
  }

  private emitEvent(history: AiPipelineEvent[], ev: AiPipelineEvent): void {
    history.push(ev)
    this.ownerCtx.gateway.broadcast('ai:pipeline-event', ev)
  }

  async getPluginSource(
    pluginId: string
  ): Promise<{ manifest: DeskPluginManifest; sourceTsx: string; hostJs?: string } | null> {
    const entry = this.ownerCtx.sandboxHost.getPluginEntry(pluginId)
    if (entry) {
      return {
        manifest: entry.manifest,
        sourceTsx: entry.sourceTsx,
        hostJs: entry.hostJs,
      }
    }
    const disk = await this.ownerCtx.protocol.loadDiskPlugin(pluginId)
    if (!disk) return null
    return {
      manifest: disk.manifest,
      sourceTsx: disk.sourceTsx,
      hostJs: disk.hostJs,
    }
  }

  async generatePlugin(req: AiGenerateRequest): Promise<AiPipelineResult> {
    const jobId = `gen-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    const history: AiPipelineEvent[] = []

    this.emitEvent(history, {
      jobId,
      stage: 'inspecting',
      attempt: 0,
      maxAttempts: MAX_HEAL_ATTEMPTS,
      message: '正在自省活跃 Cordis 服务、主题 CSS 变量与桌面空闲坐标...',
    })

    const snapshot = this.ownerCtx.inspectHost.getSnapshot({
      viewport: req.viewport,
      occupiedRects: req.occupiedRects,
    })

    const systemPrompt = [
      '你是 superagent 桌面微内核插件生成引擎。',
      '请仅输出严格合法的 JSON 对象，结构为: {"manifest": DeskPluginManifest, "sourceTsx": string}。',
      '不要包含多余解释文字。',
      '约束:',
      '1. manifest.tier 设为 1, manifest.mountMode 设为 "canvas-widget"。',
      '2. sourceTsx 使用 React 19 + TypeScript，默认导出组件 function Widget({ props, sdk, theme })。',
      '3. 仅允许导入 "react" 和 "lucide-react"，禁止 node:*、electron 与相对导入。',
      '4. 颜色、边框、字体必须优先使用 CSS 变量 var(--desk-*)。',
      'SDK 契约:',
      snapshot.sdkDts,
    ].join('\n')

    const baseUserLines = [
      `ORIGINAL_REQUEST: ${req.prompt}`,
      req.preferredId ? `PREFERRED_ID: ${req.preferredId}` : '',
      `SUGGESTED_RECT: ${JSON.stringify(snapshot.suggestedFreeRect)}`,
      `ACTIVE_BUS_TOPICS: ${JSON.stringify(snapshot.busTopics)}`,
      req.forceSelfHealDemo ? 'FORCE_SELF_HEAL_DEMO: true' : '',
    ].filter(Boolean)

    return this.executeHealingLoop({
      jobId,
      mode: 'create',
      history,
      systemPrompt,
      baseUserPrompt: baseUserLines.join('\n'),
      themeTokens: snapshot.themeTokens,
      viewport: req.viewport ?? { w: 1280, h: 800 },
      occupiedRects: req.occupiedRects ?? snapshot.occupiedRects,
    })
  }

  async modifyPlugin(req: AiModifyRequest): Promise<AiPipelineResult> {
    const jobId = `mod-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    const history: AiPipelineEvent[] = []

    this.emitEvent(history, {
      jobId,
      stage: 'inspecting',
      attempt: 0,
      maxAttempts: MAX_HEAL_ATTEMPTS,
      pluginId: req.pluginId,
      message: `正在读取插件 ${req.pluginId} 当前源码与契约...`,
    })

    const existing = await this.getPluginSource(req.pluginId)
    if (!existing || !existing.sourceTsx.trim()) {
      const errMsg = !existing
        ? `Plugin source not found: ${req.pluginId}`
        : `预构建插件 ${req.pluginId} 未附带 sourceTsx 源码，不支持 AI 源码级修改`
      this.emitEvent(history, {
        jobId,
        stage: 'failed',
        attempt: 0,
        maxAttempts: MAX_HEAL_ATTEMPTS,
        pluginId: req.pluginId,
        message: !existing ? `未找到插件源码: ${req.pluginId}` : errMsg,
        error: errMsg,
      })
      return {
        ok: false,
        jobId,
        pluginId: req.pluginId,
        attempts: 0,
        healed: false,
        history,
        error: errMsg,
      }
    }

    const snapshot = this.ownerCtx.inspectHost.getSnapshot()
    const systemPrompt = [
      '你是 superagent 界面局部魔改引擎。',
      '请基于提供的现有插件源码和用户修改指令，保留原有的 pluginId 与 storage key，输出严格合法 JSON: {"manifest": DeskPluginManifest, "sourceTsx": string}。',
      snapshot.sdkDts,
    ].join('\n')

    const baseUserPrompt = [
      `USER_INSTRUCTION: ${req.instruction}`,
      `CURRENT_MANIFEST_JSON: ${JSON.stringify(existing.manifest)}`,
      `CURRENT_SOURCE_TSX:\n\`\`\`tsx\n${existing.sourceTsx}\n\`\`\``,
      req.forceSelfHealDemo ? 'FORCE_SELF_HEAL_DEMO: true' : '',
    ]
      .filter(Boolean)
      .join('\n')

    return this.executeHealingLoop({
      jobId,
      mode: 'modify',
      fixedPluginId: req.pluginId,
      history,
      systemPrompt,
      baseUserPrompt,
      themeTokens: snapshot.themeTokens,
      viewport: { w: 1280, h: 800 },
      occupiedRects: snapshot.occupiedRects,
    })
  }

  async repairPlugin(req: AiRepairRequest): Promise<AiPipelineResult> {
    return this.modifyPlugin({
      pluginId: req.pluginId,
      instruction: `请修复以下运行时报错并保持原有功能与存储结构不变: ${req.errorMessage}\n${req.errorStack ?? ''}`,
    })
  }

  private async executeHealingLoop(opts: {
    jobId: string
    mode: 'create' | 'modify'
    fixedPluginId?: string
    history: AiPipelineEvent[]
    systemPrompt: string
    baseUserPrompt: string
    themeTokens: TrialMountPayload['themeTokens']
    viewport: { w: number; h: number }
    occupiedRects: Array<{ id: string; rect: { x: number; y: number; w: number; h: number } }>
  }): Promise<AiPipelineResult> {
    let lastError = ''
    let healed = false
    let latestCompileMs = 0

    for (let attempt = 1; attempt <= MAX_HEAL_ATTEMPTS; attempt++) {
      this.emitEvent(opts.history, {
        jobId: opts.jobId,
        stage: attempt === 1 ? 'generating' : 'healing',
        attempt,
        maxAttempts: MAX_HEAL_ATTEMPTS,
        pluginId: opts.fixedPluginId,
        message:
          attempt === 1
            ? '正在调用大模型生成插件代码...'
            : `第 ${attempt}/${MAX_HEAL_ATTEMPTS} 次自动自愈修复中（上一轮错误：${lastError.slice(0, 80)}）...`,
        error: attempt > 1 ? lastError : undefined,
      })

      const messages: LlmMessage[] = [
        { role: 'system', content: opts.systemPrompt },
        {
          role: 'user',
          content:
            attempt === 1
              ? opts.baseUserPrompt
              : `${opts.baseUserPrompt.replace('FORCE_SELF_HEAL_DEMO: true', '')}\nSELF_HEAL_ERROR: ${lastError}\n请直接输出修复后的合法 JSON。`,
        },
      ]

      let payload: { manifest: DeskPluginManifest; sourceTsx: string; hostJs?: string }
      try {
        const raw = await this.ownerCtx.llm.chat(messages)
        payload = parseAiPluginPayload(raw)
        if (opts.fixedPluginId) {
          payload.manifest.id = opts.fixedPluginId
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        healed = true
        continue
      }

      const pluginId = payload.manifest.id

      // Step 2: In-memory esbuild JIT compile
      this.emitEvent(opts.history, {
        jobId: opts.jobId,
        stage: 'compiling',
        attempt,
        maxAttempts: MAX_HEAL_ATTEMPTS,
        pluginId,
        message: `正在使用内置 esbuild 内存编译 ${pluginId}...`,
      })

      const compiled = await this.ownerCtx.jitCompiler.compilePlugin(pluginId, payload.sourceTsx)
      latestCompileMs = compiled.durationMs
      if (!compiled.ok || !compiled.code) {
        lastError = compiled.errors
          .map((e) => (e.line ? `[L${e.line}:${e.column ?? 0}] ${e.message}` : e.message))
          .join('\n')
        healed = true
        continue
      }

      // Step 3: Put candidate bundle in virtual memory map & run 1500ms Trial Mount observation window
      const trialPluginId = opts.mode === 'modify' ? `${pluginId}` : pluginId
      this.ownerCtx.protocol.setVirtualPlugin(trialPluginId, {
        manifest: payload.manifest,
        bundleJs: compiled.code,
        sourceTsx: payload.sourceTsx,
      })

      this.emitEvent(opts.history, {
        jobId: opts.jobId,
        stage: 'trial-mounting',
        attempt,
        maxAttempts: MAX_HEAL_ATTEMPTS,
        pluginId,
        compileMs: compiled.durationMs,
        message: `编译完成 (${compiled.durationMs}ms)，进入 ${TRIAL_TIMEOUT_MS}ms 沙箱试挂载观察窗...`,
      })

      const trialId = `${opts.jobId}-t${attempt}`
      const trialResult = await this.runTrialMount({
        trialId,
        pluginId: trialPluginId,
        manifest: payload.manifest,
        bundleNonce: Date.now(),
        timeoutMs: TRIAL_TIMEOUT_MS,
        themeTokens: opts.themeTokens,
      })

      if (!trialResult.ok) {
        lastError = `[${trialResult.phase ?? 'runtime'}] ${trialResult.message ?? '试挂载失败'}\n${trialResult.stack ?? ''}`.trim()
        healed = true
        continue
      }

      // Step 4: Trial passed! Commit atomically to disk & desk.patch.yml
      this.emitEvent(opts.history, {
        jobId: opts.jobId,
        stage: 'committing',
        attempt,
        maxAttempts: MAX_HEAL_ATTEMPTS,
        pluginId,
        compileMs: compiled.durationMs,
        message: '试挂载健康通过，正在落盘至 userdata/dynamic-plugins/ 并热更新桌面...',
      })

      await this.ownerCtx.protocol.commitPluginToDisk(pluginId, {
        manifest: payload.manifest,
        sourceTsx: payload.sourceTsx,
        bundleJs: compiled.code,
        hostJs: payload.hostJs,
      })
      await this.ownerCtx.configPatch.setPluginEnabled(pluginId, true, true)

      await this.ownerCtx.sandboxHost.registerPlugin({
        manifest: payload.manifest,
        sourceTsx: payload.sourceTsx,
        hostJs: payload.hostJs,
        bundleJs: compiled.code,
        source: 'dynamic',
        enabled: true,
      })

      const freeRect = findFreeRect(
        opts.occupiedRects.map((o) => o.rect),
        payload.manifest.defaultRect.w,
        payload.manifest.defaultRect.h,
        opts.viewport,
        68,
        16,
        24
      )

      const committedRect = {
        ...payload.manifest.defaultRect,
        x: freeRect.x,
        y: freeRect.y,
      }

      if (opts.mode === 'create') {
        this.ownerCtx.gateway.broadcast('ai:plugin-committed', {
          pluginId,
          manifest: payload.manifest,
          rect: committedRect,
          healed,
          attempts: attempt,
        })
      } else {
        this.ownerCtx.gateway.broadcast('ai:plugin-updated', {
          pluginId,
          manifest: payload.manifest,
          healed,
          attempts: attempt,
        })
      }

      this.emitEvent(opts.history, {
        jobId: opts.jobId,
        stage: 'done',
        attempt,
        maxAttempts: MAX_HEAL_ATTEMPTS,
        pluginId,
        compileMs: compiled.durationMs,
        message: healed
          ? `✅ 自愈成功！经 ${attempt} 轮修复后已热挂载 ${payload.manifest.name}`
          : `✅ 编译 (${compiled.durationMs}ms) 并挂载 ${payload.manifest.name}`,
      })

      return {
        ok: true,
        jobId: opts.jobId,
        pluginId,
        manifest: payload.manifest,
        rect: committedRect,
        attempts: attempt,
        compileMs: compiled.durationMs,
        healed,
        history: opts.history,
        sourceTsx: payload.sourceTsx,
      }
    }

    this.emitEvent(opts.history, {
      jobId: opts.jobId,
      stage: 'failed',
      attempt: MAX_HEAL_ATTEMPTS,
      maxAttempts: MAX_HEAL_ATTEMPTS,
      pluginId: opts.fixedPluginId,
      compileMs: latestCompileMs,
      message: `自愈已达上限 (${MAX_HEAL_ATTEMPTS} 次)，未能通过验证`,
      error: lastError,
    })

    return {
      ok: false,
      jobId: opts.jobId,
      pluginId: opts.fixedPluginId,
      attempts: MAX_HEAL_ATTEMPTS,
      compileMs: latestCompileMs,
      healed,
      history: opts.history,
      error: lastError,
    }
  }
}
