import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_ROUTER_LIMITS,
  DEFAULT_ROUTER_TOOL_POLICY,
  DEFAULT_SEARCH_ROUTER_ID,
  RouterAgentConfigInputSchema,
  TriggerInstanceConfigInputSchema,
  validateWithSchema,
  type AgentCommEnvelope,
  type AgentEvent,
  type AgentMessageProvenance,
  type RouterAgentConfig,
  type RouterEvent,
  type RouterStatusSummary,
  type RouterTrustLevel,
  type SandboxEmitTriggerInput,
  type TriggerEvent,
  type TriggerInstanceConfig,
  type TriggerInstanceStatus,
  type TriggerProbeResult,
  type TriggerProviderSpec,
} from '@superagent/shared'
import type {
  AgentRouterServiceContract,
  AgentSendMessageRequest,
  AgentSendMessageResult,
  RouterHostHook,
  TriggerProviderRuntime,
} from '@superagent/host-kernel'
import { RouterStore } from './store'
import { ScopeGuard } from './scope-guard'
import { RouterHookEngine } from './hook-engine'
import { AgentCommBus } from './comm-bus'
import { TriggerProviderRegistry } from './trigger-registry'
import { registerRouterTools } from './router-tools'
import { createGitLocalTriggerProvider, type GitCommandRunner } from './triggers/git-local'
import {
  createGithubRepoTriggerProvider,
  type GithubFetchFn,
  type GithubTokenProvider,
} from './triggers/github-repo'

export interface AgentRouterServiceOptions {
  gitRunner?: GitCommandRunner
  githubFetchFn?: GithubFetchFn
  githubTokenProvider?: GithubTokenProvider
}

interface QueuedTriggerTurn {
  routerId: string
  prompt: string
  provenance: AgentMessageProvenance
  trustLevel: RouterTrustLevel
  traceId: string
  correlationId?: string
  depth: number
  visitedRouterIds: string[]
  sessionId?: string
  preferredStrategy?: 'persistent' | 'per-trigger' | 'per-correlation'
  dispatchId?: string
  event?: TriggerEvent
  trigger?: TriggerInstanceConfig
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 7)}`
}

export class AgentRouterService extends Service implements AgentRouterServiceContract {
  static readonly provide = 'agentRouter'
  static readonly inject = ['agent', 'configPatch', 'gateway', 'sandboxHost', 'hostDeps']

  readonly store: RouterStore
  readonly scopeGuard: ScopeGuard
  readonly hookEngine: RouterHookEngine
  readonly commBus: AgentCommBus
  readonly triggerRegistry: TriggerProviderRegistry

  private readonly ownerCtx: Context
  private readonly triggerStatuses = new Map<string, TriggerInstanceStatus>()
  private readonly activeRunMeta = new Map<
    string,
    { routerId: string; sessionId: string; trustLevel: RouterTrustLevel; event?: TriggerEvent; trigger?: TriggerInstanceConfig }
  >()
  private readonly activeRunsByRouter = new Map<string, Set<string>>()
  private readonly externalTriggerQueues = new Map<string, QueuedTriggerTurn[]>()
  private readonly pendingMailboxWakeups = new Map<string, Set<string | undefined>>()
  private readonly correlationSessionMap = new Map<string, string>()
  private readonly readyPromise: Promise<void>
  private disposed = false
  private unregisterTools: (() => void) | null = null

  constructor(ctx: Context, opts: AgentRouterServiceOptions = {}) {
    super(ctx, 'agentRouter')
    this.ownerCtx = ctx
    this.store = new RouterStore(ctx.hostDeps.userdataDir)
    this.scopeGuard = new ScopeGuard({
      getWorkspace: async (id) => {
        const list = await ctx.agent.listWorkspaces()
        return list.find((w) => w.id === id) ?? null
      },
      listWorkspaces: () => ctx.agent.listWorkspaces(),
      getSession: async (id) => {
        const list = await ctx.agent.listSessions()
        return list.find((s) => s.id === id) ?? null
      },
    })
    this.hookEngine = new RouterHookEngine()
    this.triggerRegistry = new TriggerProviderRegistry()

    this.triggerRegistry.register(
      createGitLocalTriggerProvider({
        runner: opts.gitRunner,
        resolveWorkspacePath: async (wsId) => {
          const ws = (await ctx.agent.listWorkspaces()).find((w) => w.id === wsId)
          return ws?.rootPath
        },
      })
    )
    this.triggerRegistry.register(
      createGithubRepoTriggerProvider({
        fetchFn: opts.githubFetchFn,
        tokenProvider: opts.githubTokenProvider,
      })
    )

    this.commBus = new AgentCommBus({
      ctx,
      store: this.store,
      scopeGuard: this.scopeGuard,
      hookEngine: this.hookEngine,
      getRouter: (id) => this.store.getRouter(id),
      getActiveRouterRunCount: (routerId) => this.activeRunsByRouter.get(routerId)?.size ?? 0,
      scheduleMailboxWakeup: (routerId, preferredSessionId) => {
        this.scheduleMailboxWakeup(routerId, preferredSessionId)
      },
      dispatchToTargetRouter: async (args) => {
        const turn: QueuedTriggerTurn = {
          routerId: args.targetRouter.id,
          prompt: args.prompt,
          provenance: {
            senderKind: 'router',
            senderId: args.fromRouter.id,
            senderLabel: args.fromRouter.name,
            correlationId: args.correlationId,
            traceId: args.traceId,
          },
          trustLevel: args.trustLevel,
          traceId: args.traceId,
          correlationId: args.correlationId,
          depth: args.depth,
          visitedRouterIds: args.visitedRouterIds,
          dispatchId: args.dispatchId,
        }
        const activeCount = this.activeRunsByRouter.get(args.targetRouter.id)?.size ?? 0
        if (activeCount >= Math.max(1, args.targetRouter.limits.maxConcurrentRuns)) {
          const session = await this.resolveRouterSession(args.targetRouter, {
            correlationId: args.correlationId,
          })
          turn.sessionId = session.id
          this.enqueueExternalTurn(args.targetRouter.id, turn, 'queue')
          return { sessionId: session.id, queued: true }
        }
        const started = await this.executeRouterTurn(args.targetRouter, turn)
        return { sessionId: started.sessionId, runId: started.runId }
      },
      onDispatchUpdated: (envelope) => {
        this.emitRouterEvent({ type: 'dispatch-updated', envelope, ts: Date.now() })
      },
    })

    this.unregisterTools = registerRouterTools({
      ctx,
      scopeGuard: this.scopeGuard,
      commBus: this.commBus,
      triggerRegistry: this.triggerRegistry,
      getRouter: (id) => this.store.getRouter(id),
      listTriggers: (routerId) => this.listTriggers(routerId),
      createTrigger: (input) => this.createTrigger(input),
      updateTrigger: (id, patch) => this.updateTrigger(id, patch),
      toggleTrigger: (id, enabled) => this.toggleTrigger(id, enabled),
      deleteTrigger: (id) => this.deleteTrigger(id),
      probeTrigger: (id, probeOpts) => this.probeTrigger(id, probeOpts),
      notifyUser: (args) => {
        this.emitRouterEvent({
          type: 'user-notify',
          routerId: args.routerId,
          title: args.title,
          message: args.message,
          level: args.level,
          sessionId: args.sessionId,
          ts: Date.now(),
        })
      },
    })

    this.registerRpcs()

    ctx.on('agent:event', (ev) => {
      void this.handleAgentEvent(ev)
    })
    ctx.on('sandbox:status-changed', () => {
      if (!this.disposed) {
        void this.syncPluginProvidersAndInstances()
      }
    })
    ctx.on('agent:emergency-stop', () => {
      void this.emergencyStop()
    })

    this.readyPromise = this.bootstrapAsync()

    ctx.effect(
      () => () => {
        this.disposed = true
        this.unregisterTools?.()
        this.unregisterTools = null
        this.commBus.dispose()
        void this.emergencyStop()
      },
      'agent-router:cleanup'
    )
  }

  private async bootstrapAsync(): Promise<void> {
    await this.store.init()
    this.triggerRegistry.syncPluginProviders(this.ownerCtx)
    const triggers = await this.store.listTriggers()
    for (const trg of triggers) {
      this.ensureTriggerStatus(trg)
      if (trg.enabled) {
        const router = await this.store.getRouter(trg.routerId)
        if (router?.enabled) {
          void this.startTriggerInstance(trg).catch(() => undefined)
        }
      }
    }
    this.broadcastUpdated()
  }

  private ensureTriggerStatus(trg: TriggerInstanceConfig): TriggerInstanceStatus {
    let st = this.triggerStatuses.get(trg.id)
    if (!st) {
      st = {
        id: trg.id,
        routerId: trg.routerId,
        providerType: trg.providerType,
        status: trg.enabled ? 'stopped' : 'paused',
        hitCount: 0,
      }
      this.triggerStatuses.set(trg.id, st)
    } else {
      st.routerId = trg.routerId
      st.providerType = trg.providerType
    }
    return st
  }

  private registerRpcs(): void {
    const gw = this.ownerCtx.gateway
    gw.expose('router.list', () => this.listRouters())
    gw.expose('router.get', (id: string) => this.getRouter(id))
    gw.expose('router.create', (input: Partial<RouterAgentConfig> & { name: string }) =>
      this.createRouter(input)
    )
    gw.expose('router.update', (id: string, patch: Partial<RouterAgentConfig>) =>
      this.updateRouter(id, patch)
    )
    gw.expose('router.delete', (id: string) => this.deleteRouter(id))
    gw.expose('router.listTriggerProviders', () => this.listTriggerProviders())
    gw.expose('router.listTriggers', (routerId?: string) => this.listTriggers(routerId))
    gw.expose(
      'router.createTrigger',
      (input: Omit<TriggerInstanceConfig, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }) =>
        this.createTrigger(input)
    )
    gw.expose('router.updateTrigger', (id: string, patch: Partial<TriggerInstanceConfig>) =>
      this.updateTrigger(id, patch)
    )
    gw.expose('router.toggleTrigger', (id: string, enabled: boolean) =>
      this.toggleTrigger(id, enabled)
    )
    gw.expose('router.deleteTrigger', (id: string) => this.deleteTrigger(id))
    gw.expose('router.probeTrigger', (id: string, opts?: { dryRun?: boolean }) =>
      this.probeTrigger(id, opts)
    )
    gw.expose('router.listDispatches', (opts?: { routerId?: string; limit?: number }) =>
      this.listDispatches(opts)
    )
    gw.expose('router.getStatus', () => this.getStatus())
  }

  private emitRouterEvent(ev: RouterEvent): void {
    if (this.disposed) return
    this.ownerCtx.emit('router:event', ev)
    this.ownerCtx.get('gateway')?.broadcast('router:event', ev)
  }

  private broadcastUpdated(): void {
    if (this.disposed) return
    this.ownerCtx.emit('router:updated')
    this.ownerCtx.get('gateway')?.broadcast('router:updated', {})
    void this.getStatus().then((st) => {
      if (this.disposed) return
      this.ownerCtx.emit('router:status', st)
      this.ownerCtx.get('gateway')?.broadcast('router:status', st)
    })
  }

  private async syncPluginProvidersAndInstances(): Promise<void> {
    await this.readyPromise
    const { removedProviders } = this.triggerRegistry.syncPluginProviders(this.ownerCtx)
    if (removedProviders.length > 0) {
      const removedMap = new Map(removedProviders.map((r) => [r.providerType, r.runtime]))
      const triggers = await this.store.listTriggers()
      for (const trg of triggers) {
        const runtime = removedMap.get(trg.providerType)
        if (runtime) {
          await this.stopTriggerInstance(trg.id, '插件已禁用或熔断', runtime)
        }
      }
    }
    this.broadcastUpdated()
  }

  // ---- Router CRUD ----

  async listRouters(): Promise<RouterAgentConfig[]> {
    await this.readyPromise
    return this.store.listRouters()
  }

  async getRouter(id: string): Promise<RouterAgentConfig | null> {
    await this.readyPromise
    return this.store.getRouter(id)
  }

  async createRouter(
    input: Partial<RouterAgentConfig> & { name: string }
  ): Promise<RouterAgentConfig> {
    await this.readyPromise
    const check = validateWithSchema(RouterAgentConfigInputSchema, input)
    if (!check.ok) throw new Error(check.error)
    const created = await this.store.createRouter({
      ...check.data,
      scope: check.data.scope,
      toolPolicy: check.data.toolPolicy,
      limits: check.data.limits,
    })
    this.broadcastUpdated()
    return created
  }

  async updateRouter(
    id: string,
    patch: Partial<RouterAgentConfig>
  ): Promise<RouterAgentConfig | null> {
    await this.readyPromise
    const updated = await this.store.updateRouter(id, patch)
    if (!updated) return null
    const triggers = await this.store.listTriggers(id)
    if (!updated.enabled) {
      for (const t of triggers) {
        await this.stopTriggerInstance(t.id)
      }
    } else {
      for (const t of triggers) {
        if (t.enabled && this.triggerStatuses.get(t.id)?.status !== 'active') {
          void this.startTriggerInstance(t).catch(() => undefined)
        }
      }
    }
    this.broadcastUpdated()
    return updated
  }

  async deleteRouter(id: string): Promise<boolean> {
    await this.readyPromise
    const triggers = await this.store.listTriggers(id)
    for (const t of triggers) {
      await this.stopTriggerInstance(t.id)
      await this.store.deleteTrigger(t.id)
      this.triggerStatuses.delete(t.id)
    }
    const ok = await this.store.deleteRouter(id)
    if (ok) this.broadcastUpdated()
    return ok
  }

  // ---- Trigger Provider & Instance Management ----

  registerHook(hook: RouterHostHook): () => void {
    return this.hookEngine.registerHook(hook)
  }

  registerTriggerProvider(runtime: TriggerProviderRuntime): () => void {
    const dispose = this.triggerRegistry.register(runtime)
    this.broadcastUpdated()
    return () => {
      dispose()
      this.broadcastUpdated()
    }
  }

  listTriggerProviders(): TriggerProviderSpec[] {
    return this.triggerRegistry.listSpecs()
  }

  async listTriggers(
    routerId?: string
  ): Promise<Array<TriggerInstanceConfig & { runtime?: TriggerInstanceStatus }>> {
    await this.readyPromise
    const list = await this.store.listTriggers(routerId)
    return list.map((t) => ({
      ...t,
      runtime: this.triggerStatuses.get(t.id)
        ? { ...this.triggerStatuses.get(t.id)! }
        : this.ensureTriggerStatus(t),
    }))
  }

  async listTriggersForPlugin(pluginId: string): Promise<TriggerInstanceConfig[]> {
    await this.readyPromise
    const prefix = `plugin.${pluginId}.`
    const all = await this.store.listTriggers()
    return all.filter((t) => t.providerType.startsWith(prefix))
  }

  private validateTriggerConfig(
    providerType: string,
    rawConfig: Record<string, unknown>
  ): Record<string, unknown> {
    const provider = this.triggerRegistry.get(providerType)
    if (!provider) {
      throw new Error(`未找到触发器 Provider: ${providerType}`)
    }
    if (provider.validateConfig) {
      const check = provider.validateConfig(rawConfig)
      if (!check.ok) throw new Error(check.error)
      return check.data
    }
    return rawConfig
  }

  async createTrigger(
    input: Omit<TriggerInstanceConfig, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<TriggerInstanceConfig> {
    await this.readyPromise
    const check = validateWithSchema(TriggerInstanceConfigInputSchema, input)
    if (!check.ok) throw new Error(check.error)
    const router = await this.store.getRouter(check.data.routerId)
    if (!router) throw new Error(`未找到目标路由: ${check.data.routerId}`)
    const validatedConfig = this.validateTriggerConfig(check.data.providerType, check.data.config)

    const created = await this.store.createTrigger({
      ...check.data,
      config: validatedConfig,
    })
    this.ensureTriggerStatus(created)
    if (created.enabled && router.enabled) {
      await this.startTriggerInstance(created)
    }
    this.broadcastUpdated()
    return created
  }

  async updateTrigger(
    id: string,
    patch: Partial<TriggerInstanceConfig>
  ): Promise<TriggerInstanceConfig | null> {
    await this.readyPromise
    const cur = await this.store.getTrigger(id)
    if (!cur) return null
    const nextProviderType = patch.providerType ?? cur.providerType
    const nextConfig =
      patch.config !== undefined
        ? this.validateTriggerConfig(nextProviderType, patch.config)
        : cur.config
    const updated = await this.store.updateTrigger(id, {
      ...patch,
      providerType: nextProviderType,
      config: nextConfig,
    })
    if (!updated) return null
    await this.stopTriggerInstance(id)
    const router = await this.store.getRouter(updated.routerId)
    if (updated.enabled && router?.enabled) {
      await this.startTriggerInstance(updated)
    }
    this.broadcastUpdated()
    return updated
  }

  async toggleTrigger(id: string, enabled: boolean): Promise<TriggerInstanceConfig | null> {
    await this.readyPromise
    const updated = await this.store.updateTrigger(id, { enabled })
    if (!updated) return null
    if (!enabled) {
      await this.stopTriggerInstance(id)
      const st = this.ensureTriggerStatus(updated)
      st.status = 'paused'
    } else {
      const router = await this.store.getRouter(updated.routerId)
      if (router?.enabled) {
        await this.startTriggerInstance(updated)
      }
    }
    this.broadcastUpdated()
    return updated
  }

  async deleteTrigger(id: string): Promise<boolean> {
    await this.readyPromise
    await this.stopTriggerInstance(id)
    const ok = await this.store.deleteTrigger(id)
    this.triggerStatuses.delete(id)
    if (ok) this.broadcastUpdated()
    return ok
  }

  async probeTrigger(
    id: string,
    _opts?: { dryRun?: boolean }
  ): Promise<TriggerProbeResult> {
    await this.readyPromise
    const trg = await this.store.getTrigger(id)
    if (!trg) return { ok: false, summary: `未找到触发器 ${id}`, error: 'NOT_FOUND' }
    const provider = this.triggerRegistry.get(trg.providerType)
    if (!provider) {
      return {
        ok: false,
        summary: `未找到 Provider ${trg.providerType}`,
        error: 'PROVIDER_NOT_FOUND',
      }
    }
    const st = this.ensureTriggerStatus(trg)
    const res = provider.probe
      ? await provider.probe(trg)
      : { ok: true, summary: `Provider ${trg.providerType} 已注册（未实现自定义 probe）` }
    st.lastProbedAt = Date.now()
    if (!res.ok) st.lastError = res.error ?? res.summary
    this.broadcastUpdated()
    return res
  }

  private async startTriggerInstance(trg: TriggerInstanceConfig): Promise<void> {
    const provider = this.triggerRegistry.get(trg.providerType)
    const st = this.ensureTriggerStatus(trg)
    if (!provider) {
      st.status = 'error'
      st.lastError = `未找到 Provider: ${trg.providerType}`
      return
    }
    try {
      await provider.startInstance(
        trg,
        async (partial) => {
          const fullEvent: TriggerEvent = {
            eventId: partial.eventId ?? makeId('evt'),
            triggerId: trg.id,
            providerType: trg.providerType,
            eventName: partial.eventName,
            source: provider.spec.source,
            pluginId: provider.spec.pluginId,
            trustLevel:
              provider.spec.source === 'plugin' || provider.spec.trustLevel === 'untrusted-trigger'
                ? 'untrusted-trigger'
                : (partial.trustLevel ?? provider.spec.trustLevel),
            ts: partial.ts ?? Date.now(),
            workspaceId: partial.workspaceId ?? trg.workspaceId,
            routerId: partial.routerId ?? trg.routerId,
            dedupeKey: partial.dedupeKey,
            traceId: partial.traceId ?? makeId('trc'),
            depth: partial.depth ?? 0,
            visitedRouterIds: partial.visitedRouterIds ?? [],
            summary: partial.summary,
            payload: partial.payload ?? {},
          }
          return this.ingestTriggerEvent(fullEvent, trg)
        },
        {
          getState: () => this.store.getTriggerState(trg.id),
          setState: (next) => this.store.setTriggerState(trg.id, next),
          resolveWorkspacePath: async (wsId) => {
            const ws = (await this.ownerCtx.agent.listWorkspaces()).find((w) => w.id === wsId)
            return ws?.rootPath
          },
          reportError: (err) => {
            st.status = 'error'
            st.lastError = err
            this.emitRouterEvent({ type: 'trigger-error', triggerId: trg.id, error: err, ts: Date.now() })
            this.broadcastUpdated()
          },
        }
      )
      st.status = 'active'
      st.lastError = undefined
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      st.status = 'error'
      st.lastError = msg
      this.emitRouterEvent({ type: 'trigger-error', triggerId: trg.id, error: msg, ts: Date.now() })
    }
  }

  private async stopTriggerInstance(
    triggerId: string,
    reason?: string,
    fallbackProvider?: TriggerProviderRuntime
  ): Promise<void> {
    const trg = await this.store.getTrigger(triggerId)
    const st = this.triggerStatuses.get(triggerId)
    if (trg) {
      const provider = this.triggerRegistry.get(trg.providerType) ?? fallbackProvider
      if (provider) {
        await provider.stopInstance(triggerId).catch(() => undefined)
      }
    }
    if (st) {
      st.status = trg?.enabled ? 'stopped' : 'paused'
      if (reason) st.lastError = reason
    }
  }

  private async ingestTriggerEvent(
    event: TriggerEvent,
    trigger: TriggerInstanceConfig
  ): Promise<{ ok: boolean; eventId: string; dropped?: boolean; reason?: string }> {
    const st = this.ensureTriggerStatus(trigger)
    st.hitCount += 1
    st.lastTriggeredAt = Date.now()
    this.emitRouterEvent({ type: 'trigger-received', event, ts: Date.now() })

    return this.hookEngine.processTriggerEvent(event, trigger, {
      scopeGuard: this.scopeGuard,
      getRouter: (id) => this.store.getRouter(id),
      getTrigger: (id) => this.store.getTrigger(id),
      disableOnceTrigger: async (id) => {
        await this.toggleTrigger(id, false)
      },
      dispatchToRouter: async ({ router, trigger: trg, event: ev, prompt }) => {
        const turn: QueuedTriggerTurn = {
          routerId: router.id,
          prompt,
          provenance: {
            senderKind: 'trigger',
            senderId: trg.id,
            senderLabel: trg.name,
            traceId: ev.traceId,
          },
          trustLevel: ev.trustLevel,
          traceId: ev.traceId,
          depth: ev.depth,
          visitedRouterIds: [...(ev.visitedRouterIds ?? []), router.id],
          event: ev,
          trigger: trg,
        }
        const activeCount = this.activeRunsByRouter.get(router.id)?.size ?? 0
        if (activeCount >= Math.max(1, router.limits.maxConcurrentRuns)) {
          this.enqueueExternalTurn(router.id, turn, router.limits.queuePolicy)
          this.broadcastUpdated()
          return
        }
        await this.executeRouterTurn(router, turn)
      },
      onDropped: (triggerId, reason, eventId) => {
        this.emitRouterEvent({ type: 'trigger-dropped', triggerId, reason, eventId, ts: Date.now() })
      },
      onError: (triggerId, error) => {
        st.status = 'error'
        st.lastError = error
        this.emitRouterEvent({ type: 'trigger-error', triggerId, error, ts: Date.now() })
      },
    })
  }

  async ingestPluginTriggerEvent(
    pluginId: string,
    payload: SandboxEmitTriggerInput
  ): Promise<{ ok: boolean; eventId?: string; dropped?: boolean; error?: string }> {
    await this.readyPromise
    const allTriggers = await this.store.listTriggers()
    const target = payload.triggerId
      ? allTriggers.find((t) => t.id === payload.triggerId && t.providerType === payload.providerType)
      : allTriggers.find((t) => t.enabled && t.providerType === payload.providerType)

    if (!target || !target.enabled) {
      return { ok: true, dropped: true, error: `无已启用的触发器订阅 ${payload.providerType}` }
    }
    const event: TriggerEvent = {
      eventId: makeId('evt'),
      triggerId: target.id,
      providerType: payload.providerType,
      eventName: payload.eventName,
      source: 'plugin',
      pluginId,
      // P1-1：第三方沙箱插件固定不可信
      trustLevel: 'untrusted-trigger',
      ts: Date.now(),
      workspaceId: payload.workspaceId ?? target.workspaceId,
      routerId: payload.routerId ?? target.routerId,
      dedupeKey:
        payload.dedupeKey ??
        `${payload.providerType}:${target.id}:${payload.eventName}:${Date.now()}`,
      traceId: makeId('trc'),
      depth: 0,
      visitedRouterIds: [],
      summary: payload.summary,
      payload: payload.payload ?? {},
    }
    const res = await this.ingestTriggerEvent(event, target)
    return {
      ok: res.ok,
      eventId: res.eventId,
      dropped: res.dropped,
      error: res.reason,
    }
  }

  // ---- Dispatch & Mailbox Execution ----

  private enqueueExternalTurn(
    routerId: string,
    turn: QueuedTriggerTurn,
    policy: 'queue' | 'drop' | 'coalesce'
  ): void {
    // 仅作用于外部新 TriggerEvent；Mailbox 回执走 pendingMailboxWakeups 绝不 drop
    if (policy === 'drop') {
      this.emitRouterEvent({
        type: 'trigger-dropped',
        triggerId: turn.trigger?.id ?? 'external',
        reason: 'queue-policy-drop',
        eventId: turn.event?.eventId,
        ts: Date.now(),
      })
      return
    }
    let q = this.externalTriggerQueues.get(routerId)
    if (!q) {
      q = []
      this.externalTriggerQueues.set(routerId, q)
    }
    if (policy === 'coalesce' && q.length > 0) {
      const last = q[q.length - 1]
      last.prompt = `${last.prompt}\n\n---\n${turn.prompt}`
      last.trustLevel =
        last.trustLevel === 'untrusted-trigger' || turn.trustLevel === 'untrusted-trigger'
          ? 'untrusted-trigger'
          : 'trusted-user'
      return
    }
    q.push(turn)
  }

  private scheduleMailboxWakeup(routerId: string, preferredSessionId?: string): void {
    // P1-4：使用 Set 队列保留所有待唤醒的会话，避免多会话并发回执互相覆盖
    let sessions = this.pendingMailboxWakeups.get(routerId)
    if (!sessions) {
      sessions = new Set()
      this.pendingMailboxWakeups.set(routerId, sessions)
    }
    sessions.add(preferredSessionId)
    void this.drainRouterQueue(routerId)
  }

  private async drainRouterQueue(routerId: string): Promise<void> {
    if (this.disposed) return
    const router = await this.store.getRouter(routerId)
    if (!router || !router.enabled) return
    const activeCount = this.activeRunsByRouter.get(routerId)?.size ?? 0
    if (activeCount >= Math.max(1, router.limits.maxConcurrentRuns)) return

    // P1-3 / P1-4：按会话顺序批处理消费未读 Mailbox 回执（永不 drop，直至全部排空）
    const pendingSessions = this.pendingMailboxWakeups.get(routerId)
    while (pendingSessions && pendingSessions.size > 0) {
      const nextSessionKey = pendingSessions.values().next().value as string | undefined
      pendingSessions.delete(nextSessionKey)
      if (pendingSessions.size === 0) {
        this.pendingMailboxWakeups.delete(routerId)
      }
      const unread = await this.commBus.readMailbox(router, {
        routerSessionId: nextSessionKey,
        consume: true,
      })
      if (this.disposed || !this.ownerCtx.get('agent')) return
      if (unread.length > 0) {
        const hasUntrusted = unread.some((m) => m.trustLevel === 'untrusted-trigger')
        const lines = unread.map(
          (m, idx) =>
            `${idx + 1}. [${m.fromKind}:${m.fromId}] ${m.summary}\n${m.content}`
        )
        const prompt = `收到 ${unread.length} 条子会话/委托回执（Mailbox）：\n\n${lines.join('\n\n')}\n\n请基于以上结果向用户或后续步骤汇总处理。`
        await this.executeRouterTurn(router, {
          routerId: router.id,
          prompt,
          sessionId: nextSessionKey,
          provenance: {
            senderKind: 'router',
            senderId: 'mailbox',
            senderLabel: '异步回执',
            traceId: unread[0].traceId,
          },
          trustLevel: hasUntrusted ? 'untrusted-trigger' : 'trusted-user',
          traceId: unread[0].traceId ?? makeId('trc'),
          correlationId: unread[0].correlationId,
          depth: 1,
          visitedRouterIds: [router.id],
        })
        return
      }
      if (!this.pendingMailboxWakeups.has(routerId)) break
    }

    if (this.disposed || !this.ownerCtx.get('agent')) return
    const q = this.externalTriggerQueues.get(routerId)
    if (q && q.length > 0) {
      const next = q.shift()!
      if (q.length === 0) this.externalTriggerQueues.delete(routerId)
      await this.executeRouterTurn(router, next)
    }
  }

  private async resolveRouterSession(
    router: RouterAgentConfig,
    opts?: { preferredSessionId?: string; correlationId?: string; title?: string }
  ) {
    if (opts?.preferredSessionId) {
      const existing = await this.ownerCtx.agent.getSession(opts.preferredSessionId)
      if (existing && existing.sessionKind === 'router' && existing.routerId === router.id) {
        return existing
      }
    }
    if (router.sessionStrategy === 'persistent') {
      if (router.persistentSessionId) {
        const existing = await this.ownerCtx.agent.getSession(router.persistentSessionId)
        if (existing) return existing
      }
      const created = await this.ownerCtx.agent.createSession({
        title: router.name,
        runtimeId: router.runtime.runtimeId || 'builtin',
        sessionKind: 'router',
        routerId: router.id,
      })
      await this.store.updateRouter(router.id, { persistentSessionId: created.id })
      return created
    }
    if (router.sessionStrategy === 'per-correlation' && opts?.correlationId) {
      const key = `${router.id}:${opts.correlationId}`
      const existingId = this.correlationSessionMap.get(key)
      if (existingId) {
        const existing = await this.ownerCtx.agent.getSession(existingId)
        if (existing) return existing
      }
      const created = await this.ownerCtx.agent.createSession({
        title: opts.title || `${router.name} · ${opts.correlationId.slice(-6)}`,
        runtimeId: router.runtime.runtimeId || 'builtin',
        sessionKind: 'router',
        routerId: router.id,
      })
      this.correlationSessionMap.set(key, created.id)
      return created
    }
    return this.ownerCtx.agent.createSession({
      title: opts?.title || `${router.name} · 触发`,
      runtimeId: router.runtime.runtimeId || 'builtin',
      sessionKind: 'router',
      routerId: router.id,
    })
  }

  private async resolveRouterExecutionTarget(
    router: RouterAgentConfig,
    isSearchEntry: boolean,
    req?: AgentSendMessageRequest
  ): Promise<{ runtimeId: string; providerId?: string; model?: string; reasoningEffort?: string }> {
    const normalizeEffort = (v?: string) => (v && v !== 'default' ? v : undefined)

    // 1) 路由显式绑定 ACP 运行时
    if (
      router.runtime.providerKind === 'acp' ||
      (router.runtime.runtimeId && router.runtime.runtimeId !== 'builtin')
    ) {
      return {
        runtimeId: router.runtime.providerId || router.runtime.runtimeId,
        model: router.runtime.modelId || undefined,
        reasoningEffort:
          normalizeEffort(router.runtime.reasoningEffort) ??
          normalizeEffort(req?.reasoningEffort),
      }
    }

    // 2) 路由显式绑定 LLM API 提供商
    if (router.runtime.providerId) {
      return {
        runtimeId: 'builtin',
        providerId: router.runtime.providerId,
        model: router.runtime.modelId || undefined,
        reasoningEffort:
          normalizeEffort(router.runtime.reasoningEffort) ??
          normalizeEffort(req?.reasoningEffort),
      }
    }

    // 3) 继承模式：搜索入口/默认搜索路由优先继承 searchAgent（支持 LLM 与已启用的 ACP）
    if (isSearchEntry || router.id === DEFAULT_SEARCH_ROUTER_ID) {
      const cfg = await this.ownerCtx.agent.getConfig()
      const binding = cfg.agents?.searchAgent
      if (binding?.providerId) {
        const bindingEffort =
          normalizeEffort(binding.reasoningEffort) ?? normalizeEffort(req?.reasoningEffort)
        if (binding.providerKind === 'llm') {
          return {
            runtimeId: 'builtin',
            providerId: binding.providerId,
            model: binding.modelId || undefined,
            reasoningEffort: bindingEffort,
          }
        }
        if (
          binding.providerKind === 'acp' &&
          cfg.externalRuntimes?.[binding.providerId]?.enabled
        ) {
          return {
            runtimeId: binding.providerId,
            model: binding.modelId || undefined,
            reasoningEffort: bindingEffort,
          }
        }
      }
    }

    // 4) 兜底：优先选择非 mock-demo 且已启用的全局活跃/可用 LLM 提供商
    const llm = this.ownerCtx.get('llm')
    if (llm) {
      const active = llm.getActiveProvider()
      if (active && active.id !== 'mock-demo' && active.enabled !== false) {
        return {
          runtimeId: 'builtin',
          providerId: active.id,
          model: req?.model || active.model || undefined,
          reasoningEffort: normalizeEffort(req?.reasoningEffort),
        }
      }
      const firstEnabled = llm
        .listProviders()
        .find((p) => p.id !== 'mock-demo' && p.enabled !== false)
      if (firstEnabled) {
        return {
          runtimeId: 'builtin',
          providerId: firstEnabled.id,
          model: req?.model || firstEnabled.model || undefined,
          reasoningEffort: normalizeEffort(req?.reasoningEffort),
        }
      }
    }

    return {
      runtimeId: 'builtin',
      providerId: req?.providerId || undefined,
      model: req?.model || undefined,
      reasoningEffort: normalizeEffort(req?.reasoningEffort),
    }
  }

  private async executeRouterTurn(
    router: RouterAgentConfig,
    turn: QueuedTriggerTurn,
    rawReq?: AgentSendMessageRequest,
    isSearchEntry = false
  ): Promise<AgentSendMessageResult> {
    const session = await this.resolveRouterSession(router, {
      preferredSessionId: turn.sessionId,
      correlationId: turn.correlationId,
      title: turn.trigger ? `${router.name} · ${turn.trigger.name}` : undefined,
    })
    const target = await this.resolveRouterExecutionTarget(router, isSearchEntry, rawReq)
    const toolPolicy =
      router.toolPolicy?.allow?.length > 0 ? router.toolPolicy : DEFAULT_ROUTER_TOOL_POLICY

    // P0-1：预生成 runId 并在调用 sendMessage 前注册 activeRunMeta / activeRunsByRouter / dispatch 映射
    const preRunId = makeId('run')
    const meta = {
      routerId: router.id,
      sessionId: session.id,
      trustLevel: turn.trustLevel,
      event: turn.event,
      trigger: turn.trigger,
    }
    this.activeRunMeta.set(preRunId, meta)
    let routerRunSet = this.activeRunsByRouter.get(router.id)
    if (!routerRunSet) {
      routerRunSet = new Set()
      this.activeRunsByRouter.set(router.id, routerRunSet)
    }
    routerRunSet.add(preRunId)
    if (turn.dispatchId) {
      this.commBus.trackRouterDispatchRun(turn.dispatchId, preRunId)
    }

    let sendRes: AgentSendMessageResult
    try {
      sendRes = await this.ownerCtx.agent.sendMessage({
        runId: preRunId,
        sessionId: session.id,
        prompt: turn.prompt,
        runtimeId: target.runtimeId,
        providerId: target.providerId,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
        activeDisplayId: rawReq?.activeDisplayId,
        attachments: rawReq?.attachments,
        provenance: turn.provenance,
        trustLevel: turn.trustLevel,
        traceId: turn.traceId,
        correlationId: turn.correlationId,
        depth: turn.depth,
        visitedRouterIds: turn.visitedRouterIds,
        internalRouterRun: {
          routerId: router.id,
          systemPrompt: router.systemPrompt,
          toolPolicy,
          maxSteps: Math.max(1, router.limits?.maxStepsPerRun ?? DEFAULT_ROUTER_LIMITS.maxStepsPerRun),
          approvalPolicy: router.approvalPolicy,
          trustLevel: turn.trustLevel,
          traceId: turn.traceId,
          correlationId: turn.correlationId,
          depth: turn.depth,
          visitedRouterIds: turn.visitedRouterIds,
        },
      })
    } catch (err) {
      this.activeRunMeta.delete(preRunId)
      routerRunSet.delete(preRunId)
      if (routerRunSet.size === 0) this.activeRunsByRouter.delete(router.id)
      throw err
    }

    const actualRunId = sendRes.runId || preRunId
    if (actualRunId !== preRunId) {
      this.activeRunMeta.delete(preRunId)
      routerRunSet.delete(preRunId)
      this.activeRunMeta.set(actualRunId, { ...meta, sessionId: sendRes.sessionId })
      routerRunSet.add(actualRunId)
      if (turn.dispatchId) {
        this.commBus.trackRouterDispatchRun(turn.dispatchId, actualRunId)
      }
    }

    this.emitRouterEvent({
      type: 'router-run-started',
      routerId: router.id,
      sessionId: sendRes.sessionId,
      runId: actualRunId,
      trustLevel: turn.trustLevel,
      ts: Date.now(),
    })
    this.broadcastUpdated()
    return sendRes
  }

  private async handleAgentEvent(ev: AgentEvent): Promise<void> {
    if (ev.type !== 'run-done' && ev.type !== 'run-error' && ev.type !== 'run-cancelled') {
      return
    }
    const meta = this.activeRunMeta.get(ev.runId)
    if (!meta) return
    this.activeRunMeta.delete(ev.runId)
    const set = this.activeRunsByRouter.get(meta.routerId)
    if (set) {
      set.delete(ev.runId)
      if (set.size === 0) this.activeRunsByRouter.delete(meta.routerId)
    }

    const router = await this.store.getRouter(meta.routerId)
    const status =
      ev.type === 'run-done' ? 'completed' : ev.type === 'run-error' ? 'error' : 'cancelled'
    this.emitRouterEvent({
      type: 'router-run-finished',
      routerId: meta.routerId,
      sessionId: meta.sessionId,
      runId: ev.runId,
      status,
      ts: Date.now(),
    })

    if (ev.type === 'run-done') {
      await this.hookEngine.runHooks('router:after-run', {
        router: router ?? undefined,
        event: meta.event,
        trigger: meta.trigger,
        resultText: ev.finalText,
      })
    } else if (ev.type === 'run-error') {
      await this.hookEngine.runHooks('router:on-error', {
        router: router ?? undefined,
        event: meta.event,
        trigger: meta.trigger,
        error: ev.error,
      })
    }

    this.broadcastUpdated()
    void this.drainRouterQueue(meta.routerId)
  }

  // ---- Search Entry & Session Continuity (P0-1) ----

  async dispatchFromSearch(
    routerId: string,
    req: AgentSendMessageRequest
  ): Promise<AgentSendMessageResult> {
    await this.readyPromise
    const router = await this.store.getRouter(routerId)
    if (!router || !router.enabled) {
      throw new Error(`搜索路由 ${routerId} 不存在或未启用`)
    }
    return this.executeRouterTurn(
      router,
      {
        routerId: router.id,
        prompt: req.prompt,
        provenance: req.provenance ?? {
          senderKind: 'user',
          senderId: 'spotlight-search',
          senderLabel: 'Spotlight 搜索',
        },
        trustLevel: 'trusted-user',
        traceId: req.traceId ?? makeId('trc'),
        correlationId: req.correlationId,
        depth: 0,
        visitedRouterIds: [router.id],
      },
      req,
      true
    )
  }

  async dispatchToRouterSession(
    routerId: string,
    sessionId: string,
    req: AgentSendMessageRequest
  ): Promise<AgentSendMessageResult> {
    await this.readyPromise
    const router = await this.store.getRouter(routerId)
    if (!router || !router.enabled) {
      throw new Error(`路由 Agent ${routerId} 不存在或未启用`)
    }
    return this.executeRouterTurn(
      router,
      {
        routerId: router.id,
        sessionId,
        prompt: req.prompt,
        provenance: req.provenance ?? {
          senderKind: 'user',
          senderId: 'user',
        },
        trustLevel: 'trusted-user',
        traceId: req.traceId ?? makeId('trc'),
        correlationId: req.correlationId,
        depth: 0,
        visitedRouterIds: [router.id],
      },
      req,
      router.id === DEFAULT_SEARCH_ROUTER_ID
    )
  }

  reportFromWorker(input: {
    sessionId: string
    routerId?: string
    correlationId?: string
    traceId?: string
    trustLevel?: RouterTrustLevel
    summary: string
    content: string
    urgent?: boolean
  }) {
    return this.commBus.reportFromWorker(input)
  }

  listDispatches(opts?: { routerId?: string; limit?: number }): Promise<AgentCommEnvelope[]> {
    return this.store.listDispatches(opts)
  }

  async getStatus(): Promise<RouterStatusSummary> {
    await this.readyPromise
    const routers = await this.store.listRouters()
    const triggers = await this.store.listTriggers()
    let activeRunCount = 0
    let queuedEventCount = 0
    const routerRows = []
    for (const r of routers) {
      const ar = this.activeRunsByRouter.get(r.id)?.size ?? 0
      const qc = this.externalTriggerQueues.get(r.id)?.length ?? 0
      const mb = await this.store.countUnreadMailbox(r.id)
      activeRunCount += ar
      queuedEventCount += qc
      routerRows.push({
        id: r.id,
        name: r.name,
        enabled: r.enabled,
        activeRuns: ar,
        queuedCount: qc,
        unreadMailboxCount: mb,
      })
    }
    const triggerStatuses = triggers.map((t) => ({ ...this.ensureTriggerStatus(t) }))
    return {
      routerCount: routers.length,
      enabledRouterCount: routers.filter((r) => r.enabled).length,
      triggerCount: triggers.length,
      activeTriggerCount: triggerStatuses.filter((t) => t.status === 'active').length,
      errorTriggerCount: triggerStatuses.filter((t) => t.status === 'error').length,
      activeRunCount,
      queuedEventCount,
      unreadMailboxCount: await this.store.countUnreadMailbox(),
      routers: routerRows,
      triggers: triggerStatuses,
    }
  }

  // ---- Panic Hatch / Shutdown Emergency Stop (P1-5) ----

  async emergencyStop(): Promise<void> {
    this.hookEngine.clearTimers()
    this.externalTriggerQueues.clear()
    this.pendingMailboxWakeups.clear()

    const triggers = await this.store.listTriggers().catch(() => [])
    await Promise.allSettled(triggers.map((t) => this.stopTriggerInstance(t.id)))

    const activeRunIds = Array.from(this.activeRunMeta.keys())
    const agentSvc = this.ownerCtx.get('agent')
    if (agentSvc) {
      await Promise.allSettled(
        activeRunIds.map((runId) => agentSvc.cancelRun(runId).catch(() => undefined))
      )
    }
    this.activeRunMeta.clear()
    this.activeRunsByRouter.clear()
  }
}
