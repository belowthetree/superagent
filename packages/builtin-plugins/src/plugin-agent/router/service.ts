import { Service, type Context } from '@deepseek-ai/cordis'
import {
  DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY,
  DEFAULT_ROUTER_LIMITS,
  DEFAULT_ROUTER_SKILL_POLICY,
  DEFAULT_ROUTER_TOOL_POLICY,
  DEFAULT_SEARCH_ROUTER_ID,
  DEFAULT_SEARCH_ROUTER_TOOL_POLICY,
  MAX_MEMORY_LINES,
  CreateSubrouterInputSchema,
  RouterAgentConfigInputSchema,
  TriggerInstanceConfigInputSchema,
  UpdateSubrouterInputSchema,
  isRouterEffectivelyEnabled,
  normalizeMemoryLine,
  sanitizeRouterBriefText,
  sanitizeTriggerDetailBlocks,
  sanitizeTriggerProgressSnapshot,
  validateWithSchema,
  type AgentCommEnvelope,
  type AgentConfig,
  type AgentEvent,
  type AgentMessageProvenance,
  type AgentSessionDetail,
  type AgentSessionMemorySnapshot,
  type AgentSessionMeta,
  type AgentToolSummary,
  type RestoreSubrouterOptions,
  type RouterAgentConfig,
  type RouterBuiltinPipelineSummary,
  type RouterCommandInvocation,
  type RouterCommandSource,
  type RouterEvent,
  type RouterExecuteCommandRequest,
  type RouterExecuteCommandResult,
  type RouterHookRuntimeRecord,
  type RouterLimits,
  type RouterOperationalErrorCode,
  type RouterRuntimeConfig,
  type RouterSkillDetail,
  type RouterSkillListOptions,
  type RouterSkillMeta,
  type RouterStatusBriefTone,
  type RouterStatusSummary,
  type RouterToolPolicy,
  type RouterTrustLevel,
  type RouterViewerDetail,
  type RouterViewerOverview,
  type RouterViewerPluginDetailViewMatch,
  type RouterViewerRouterSummary,
  type RouterViewerSessionSummary,
  type RouterViewerWorkspaceSummary,
  type RouterWorkspaceScope,
  type SandboxEmitTriggerInput,
  type TriggerDetailBlock,
  type TriggerEvent,
  type TriggerInstanceConfig,
  type TriggerInstanceStatus,
  type TriggerProbeResult,
  type TriggerProgressSnapshot,
  type TriggerProviderSpec,
} from '@superagent/shared'
import type {
  AgentRouterServiceContract,
  AgentSendMessageRequest,
  AgentSendMessageResult,
  RouterHostHook,
  TriggerProviderRuntime,
  TriggerRuntimeHelpers,
} from '@superagent/host-kernel'
import { RouterStore, RouterStoreError } from './store'
import {
  ScopeGuard,
  clampSubrouterScopeToParent,
  validateSubrouterScope,
} from './scope-guard'
import {
  RouterHookEngine,
  renderProgressActionPrompt,
  renderUntrustedMailboxPrompt,
  renderUntrustedNotificationActionPrompt,
} from './hook-engine'
import {
  DISTILL_BARRIER_TIMEOUT_MS,
  RouterMemoryDistiller,
  formatInjectedMemoryBlock,
  hasEligibleHumanMessages,
} from './memory-distiller'
import { AgentCommBus } from './comm-bus'
import { TriggerProviderRegistry } from './trigger-registry'
import { registerRouterTools } from './router-tools'
import { RouterSkillRegistry, formatInvokedSkillBlock } from './skill-registry'
import { isRouterToolSummaryAllowed, matchToolPattern } from '../tool-registry'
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
  distillBarrierTimeoutMs?: number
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

const APPROVAL_STRICTNESS: Record<'trusted' | 'balanced' | 'strict', number> = {
  trusted: 0,
  balanced: 1,
  strict: 2,
}

function stricterApprovalPolicy(
  a?: 'strict' | 'balanced' | 'trusted',
  b?: 'strict' | 'balanced' | 'trusted'
): 'strict' | 'balanced' | 'trusted' | undefined {
  if (!a) return b
  if (!b) return a
  return APPROVAL_STRICTNESS[a] >= APPROVAL_STRICTNESS[b] ? a : b
}

function isToolPatternCovered(childPat: string, parentAllow: string[]): boolean {
  if (parentAllow.includes('*')) return true
  if (parentAllow.includes(childPat)) return true
  const starIdx = childPat.indexOf('*')
  if (starIdx < 0) {
    return parentAllow.some((p) => matchToolPattern(p, childPat))
  }
  const childPrefix = childPat.slice(0, starIdx)
  const childSuffix = childPat.slice(starIdx + 1)
  return parentAllow.some((p) => {
    const pStar = p.indexOf('*')
    if (pStar < 0) return false
    const pPrefix = p.slice(0, pStar)
    const pSuffix = p.slice(pStar + 1)
    if (pSuffix && pSuffix !== childSuffix) return false
    return childPrefix.startsWith(pPrefix)
  })
}

function validateToolPolicyNonEscalation(
  parentTp: RouterToolPolicy,
  childTp: RouterToolPolicy
): { ok: true } | { ok: false; code: string; message: string } {
  if (childTp.includeDesktopTools && !parentTp.includeDesktopTools) {
    return {
      ok: false,
      code: 'TOOL_POLICY_ESCALATION_FORBIDDEN',
      message: '子路由不能开启 includeDesktopTools（父路由已关闭）',
    }
  }
  if (childTp.includePluginTools && !parentTp.includePluginTools) {
    return {
      ok: false,
      code: 'TOOL_POLICY_ESCALATION_FORBIDDEN',
      message: '子路由不能开启 includePluginTools（父路由已关闭）',
    }
  }
  if (childTp.includeMcpTools && !parentTp.includeMcpTools) {
    return {
      ok: false,
      code: 'TOOL_POLICY_ESCALATION_FORBIDDEN',
      message: '子路由不能开启 includeMcpTools（父路由已关闭）',
    }
  }
  const parentAllow =
    Array.isArray(parentTp.allow) && parentTp.allow.length > 0
      ? parentTp.allow
      : DEFAULT_ROUTER_TOOL_POLICY.allow
  for (const pat of childTp.allow ?? []) {
    if (!isToolPatternCovered(pat, parentAllow)) {
      return {
        ok: false,
        code: 'TOOL_POLICY_ESCALATION_FORBIDDEN',
        message: `子路由 toolPolicy.allow 条目超出父路由权限范围: ${pat}`,
      }
    }
  }
  return { ok: true }
}

function validateApprovalPolicyNonEscalation(
  parentPolicy: 'strict' | 'balanced' | 'trusted' | undefined,
  childPolicy: 'strict' | 'balanced' | 'trusted' | undefined
): { ok: true } | { ok: false; code: string; message: string } {
  if (parentPolicy && childPolicy && APPROVAL_STRICTNESS[childPolicy] < APPROVAL_STRICTNESS[parentPolicy]) {
    return {
      ok: false,
      code: 'APPROVAL_POLICY_ESCALATION_FORBIDDEN',
      message: `子路由 approvalPolicy (${childPolicy}) 不能宽松于父路由 (${parentPolicy})`,
    }
  }
  return { ok: true }
}

function validateLimitsNonEscalation(
  parentLimits: RouterLimits,
  childLimits: RouterLimits
): { ok: true } | { ok: false; code: string; message: string } {
  if (childLimits.maxStepsPerRun > parentLimits.maxStepsPerRun) {
    return {
      ok: false,
      code: 'LIMITS_ESCALATION_FORBIDDEN',
      message: `子路由 maxStepsPerRun (${childLimits.maxStepsPerRun}) 不能高于父路由 (${parentLimits.maxStepsPerRun})`,
    }
  }
  if (childLimits.maxConcurrentRuns > parentLimits.maxConcurrentRuns) {
    return {
      ok: false,
      code: 'LIMITS_ESCALATION_FORBIDDEN',
      message: `子路由 maxConcurrentRuns (${childLimits.maxConcurrentRuns}) 不能高于父路由 (${parentLimits.maxConcurrentRuns})`,
    }
  }
  if (childLimits.maxTriggersPerMinute > parentLimits.maxTriggersPerMinute) {
    return {
      ok: false,
      code: 'LIMITS_ESCALATION_FORBIDDEN',
      message: `子路由 maxTriggersPerMinute (${childLimits.maxTriggersPerMinute}) 不能高于父路由 (${parentLimits.maxTriggersPerMinute})`,
    }
  }
  if (childLimits.maxDelegationDepth > parentLimits.maxDelegationDepth) {
    return {
      ok: false,
      code: 'LIMITS_ESCALATION_FORBIDDEN',
      message: `子路由 maxDelegationDepth (${childLimits.maxDelegationDepth}) 不能高于父路由 (${parentLimits.maxDelegationDepth})`,
    }
  }
  return { ok: true }
}

function clampToolPolicyToParent(
  parentTp: RouterToolPolicy,
  childTp: RouterToolPolicy
): RouterToolPolicy {
  const parentAllow =
    Array.isArray(parentTp.allow) && parentTp.allow.length > 0
      ? parentTp.allow
      : DEFAULT_ROUTER_TOOL_POLICY.allow
  const filteredAllow = (childTp.allow ?? []).filter((pat) => isToolPatternCovered(pat, parentAllow))
  const deny = Array.from(new Set([...(parentTp.deny ?? []), ...(childTp.deny ?? [])]))
  return {
    allow: filteredAllow.length > 0 ? filteredAllow : [...parentAllow],
    ...(deny.length > 0 ? { deny } : {}),
    includeDesktopTools: Boolean(childTp.includeDesktopTools && parentTp.includeDesktopTools),
    includePluginTools: Boolean(childTp.includePluginTools && parentTp.includePluginTools),
    includeMcpTools: Boolean(childTp.includeMcpTools && parentTp.includeMcpTools),
  }
}

function clampLimitsToParent(parentLimits: RouterLimits, childLimits: RouterLimits): RouterLimits {
  return {
    maxStepsPerRun: Math.min(childLimits.maxStepsPerRun, parentLimits.maxStepsPerRun),
    maxConcurrentRuns: Math.min(childLimits.maxConcurrentRuns, parentLimits.maxConcurrentRuns),
    queuePolicy: childLimits.queuePolicy,
    maxDelegationDepth: Math.min(childLimits.maxDelegationDepth, parentLimits.maxDelegationDepth),
    maxTriggersPerMinute: Math.min(
      childLimits.maxTriggersPerMinute,
      parentLimits.maxTriggersPerMinute
    ),
  }
}

function normalizeScopeForPersistence(scope: RouterWorkspaceScope): RouterWorkspaceScope {
  const next = structuredClone(scope)
  for (const k of Object.keys(next) as Array<keyof typeof next>) {
    if (next[k] === undefined) delete next[k]
  }
  if (next.mode !== 'explicit') delete next.workspaceIds
  if (next.mode !== 'tags') {
    delete next.tags
    delete next.tagMatch
  }
  if (next.mode !== 'path-glob') delete next.pathPatterns
  return next
}

function mergeRouterToolPolicyForValidation(
  curTp: RouterToolPolicy,
  patchTp: Partial<RouterToolPolicy> | undefined,
  routerId: string
): RouterToolPolicy {
  if (!patchTp) return curTp
  const defaultTp =
    routerId === DEFAULT_SEARCH_ROUTER_ID
      ? DEFAULT_SEARCH_ROUTER_TOOL_POLICY
      : DEFAULT_ROUTER_TOOL_POLICY
  return {
    ...curTp,
    ...patchTp,
    allow:
      Array.isArray(patchTp.allow) && patchTp.allow.length > 0
        ? [...patchTp.allow]
        : curTp.allow.length > 0
          ? [...curTp.allow]
          : [...defaultTp.allow],
  }
}

function isInheritingRuntimeConfig(rt?: RouterRuntimeConfig): boolean {
  if (!rt) return true
  if (rt.providerKind === 'acp') return false
  if (rt.runtimeId && rt.runtimeId !== 'builtin') return false
  if (rt.providerId) return false
  return true
}

function escapePromptXmlAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function formatSessionPreview(
  ses: AgentSessionMeta | undefined,
  routerName: string
): string | undefined {
  if (!ses) return undefined
  const preview = sanitizeRouterBriefText(ses.lastPreview ?? '')
  if (preview) return preview.slice(0, 80)
  const title = ses.title?.trim()
  if (title && title !== routerName.trim()) {
    const clean = sanitizeRouterBriefText(title)
    return clean ? clean.slice(0, 80) : undefined
  }
  return undefined
}

export class AgentRouterService extends Service implements AgentRouterServiceContract {
  static readonly provide = 'agentRouter'
  static readonly inject = ['agent', 'configPatch', 'gateway', 'sandboxHost', 'hostDeps']

  readonly store: RouterStore
  readonly scopeGuard: ScopeGuard
  readonly hookEngine: RouterHookEngine
  readonly memoryDistiller: RouterMemoryDistiller
  readonly commBus: AgentCommBus
  readonly triggerRegistry: TriggerProviderRegistry
  readonly skillRegistry: RouterSkillRegistry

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
  private readonly progressSnapshots = new Map<string, TriggerProgressSnapshot>()
  private readonly pendingProgressBroadcasts = new Map<
    string,
    { triggerId: string; routerId: string; snapshot: TriggerProgressSnapshot }
  >()
  private readonly progressBroadcastTimers = new Map<string, NodeJS.Timeout>()
  private readonly activeTriggersMeta = new Map<string, TriggerInstanceConfig>()
  private readonly lastViewerActiveByTrigger = new Map<string, boolean>()
  private readonly archivingRouterIds = new Set<string>()
  private hooksBroadcastTimer: NodeJS.Timeout | null = null
  private viewerActiveLease: {
    routerId?: string
    expiresAt: number
    timer: NodeJS.Timeout | null
  } | null = null
  private readonly readyPromise: Promise<void>
  private readonly distillBarrierTimeoutMs: number
  private readonly pendingMemorySnapshots = new Map<string, Promise<AgentSessionMemorySnapshot>>()
  private disposed = false
  private unregisterTools: (() => void) | null = null

  constructor(ctx: Context, opts: AgentRouterServiceOptions = {}) {
    super(ctx, 'agentRouter')
    this.ownerCtx = ctx
    this.distillBarrierTimeoutMs = opts.distillBarrierTimeoutMs ?? DISTILL_BARRIER_TIMEOUT_MS
    this.store = new RouterStore(ctx.hostDeps.userdataDir)
    this.skillRegistry = new RouterSkillRegistry(ctx.hostDeps.userdataDir)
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
      listSessions: () => ctx.agent.listSessions(),
      getRouter: (id) => this.store.getRouterSync(id),
      listChildRouterIds: (parentId) => this.store.listChildRouterIdsSync(parentId),
    })
    this.hookEngine = new RouterHookEngine()
    this.memoryDistiller = new RouterMemoryDistiller({
      ctx,
      getRouter: (routerId) => this.store.getRouter(routerId),
      isDistillHookEnabled: () =>
        !this.hookEngine.getDisabledHookIds().includes('builtin:router-memory-distill'),
      onNotify: (routerId, title, message, routerName) => {
        const nc = ctx.get('notifications')
        const res = nc?.notify({
          routerId,
          ...(routerName ? { routerName } : {}),
          title,
          message,
          level: 'info',
          displayMode: 'transient',
          durationMs: 5000,
          trustLevel: 'trusted-user',
        })
        if (!res?.suppressedReason) {
          this.emitRouterEvent({
            type: 'user-notify',
            routerId,
            title,
            message,
            level: 'info',
            displayMode: 'transient',
            ...(res?.notificationId ? { notificationId: res.notificationId } : {}),
            handledByNotificationCenter: Boolean(nc),
            ts: Date.now(),
          })
        }
      },
    })
    this.hookEngine.registerHook({
      id: 'builtin:router-memory-distill',
      point: 'router:after-command',
      commandNames: ['new', 'clear'],
      priority: 50,
      configurable: true,
      label: '总控路由记忆蒸馏',
      description:
        '在 /new、/clear 或新建路由会话时，后台提炼上一会话长期偏好并更新 memory.json（最多 20 行）',
      handler: async (hookCtx) => {
        const router = hookCtx.router
        const policy = router?.memoryPolicy
        if (!router || !policy?.enabled || !policy.distillOnReset) return 'continue' as const
        const cfg = await ctx.agent.getConfig().catch(() => null)
        if (!cfg?.memoryEnabled) return 'continue' as const
        const previousSessionId = hookCtx.command?.previousSessionId
        if (!previousSessionId) return 'continue' as const
        const prev = await ctx.agent.getSession(previousSessionId).catch(() => null)
        if (!prev || prev.sessionKind !== 'router' || prev.routerId !== router.id) {
          return 'continue' as const
        }
        const eligibility = hasEligibleHumanMessages(prev, policy.minMessagesToDistill ?? 2)
        if (!eligibility.eligible || !eligibility.lastValidMessageId) return 'continue' as const
        if (prev.lastDistilledMessageId === eligibility.lastValidMessageId) {
          return 'continue' as const
        }
        // 同步登记后台蒸馏任务与首轮就绪屏障，毫秒级返回不阻塞 UI
        void this.memoryDistiller.scheduleDistill({
          router,
          previousSession: prev,
          maxLines: policy.maxLines ?? MAX_MEMORY_LINES,
        })
        return 'continue' as const
      },
    })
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
      assertRouterOperational: (routerId) => this.assertRouterOperational(routerId),
      getActiveRouterRunCount: (routerId) => this.activeRunsByRouter.get(routerId)?.size ?? 0,
      getEffectiveLimits: (router) => this.getEffectiveLimitsForRouter(router),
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
        const targetLimits = this.getEffectiveLimitsForRouter(args.targetRouter)
        if (activeCount >= Math.max(1, targetLimits.maxConcurrentRuns)) {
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
        const nc = ctx.get('notifications')
        const res = nc?.notify(args)
        if (!res?.suppressedReason) {
          this.emitRouterEvent({
            type: 'user-notify',
            routerId: args.routerId,
            title: args.title,
            message: args.message,
            level: args.level,
            displayMode: args.displayMode ?? 'transient',
            ...(res?.notificationId ? { notificationId: res.notificationId } : {}),
            sessionId: args.sessionId,
            handledByNotificationCenter: Boolean(nc),
            ts: Date.now(),
          })
        }
        return (
          res ?? {
            ok: true,
            notificationId: '',
            updated: false,
            displayMode: args.displayMode ?? 'transient',
          }
        )
      },
      listNotifications: (routerId, listOpts) =>
        ctx.get('notifications')?.listForRouter(routerId, listOpts) ?? [],
      dismissNotifications: (routerId, dismissOpts) =>
        ctx.get('notifications')?.dismissForRouter(routerId, dismissOpts) ?? {
          ok: true,
          dismissedCount: 0,
          dismissedIds: [],
        },
      listSkills: (routerId, skillOpts) => this.listSkills(routerId, skillOpts),
      readSkill: (skillId, routerId) => this.readSkill(skillId, routerId),
      createSubrouter: (parentRouterId, input) => this.createSubrouter(parentRouterId, input),
      listChildRouters: (parentRouterId, listOpts) =>
        this.store.listChildRouters(parentRouterId, listOpts),
      getChildRouterStats: (routerId) => this.getSubrouterQuickStats(routerId),
      updateSubrouter: (parentRouterId, input) => this.updateSubrouter(parentRouterId, input),
      toggleSubrouter: (parentRouterId, routerId, enabled) =>
        this.toggleSubrouter(parentRouterId, routerId, enabled),
      archiveSubrouter: (routerId, archiveOpts) => this.archiveSubrouter(routerId, archiveOpts),
      restoreSubrouter: (routerId, restoreOpts) => this.restoreSubrouter(routerId, restoreOpts),
      setStatusBrief: (routerId, briefInput) => this.setStatusBrief(routerId, briefInput),
      listRouterSessions: (routerId, sessOpts) => this.listRouterSessions(routerId, sessOpts),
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
        this.memoryDistiller.dispose()
        this.commBus.dispose()
        void this.emergencyStop()
      },
      'agent-router:cleanup'
    )
  }

  private async bootstrapAsync(): Promise<void> {
    await this.store.init()
    if (this.disposed) return
    await this.skillRegistry.reload()
    if (this.disposed) return
    const disabledHooks = await this.store.getDisabledHookIds()
    if (this.disposed) return
    this.hookEngine.setDisabledHookIds(disabledHooks)
    this.hookEngine.setOnChanged((structural) => this.scheduleHooksBroadcast(structural))
    this.triggerRegistry.syncPluginProviders(this.ownerCtx)
    const triggers = await this.store.listTriggers()
    if (this.disposed) return
    for (const trg of triggers) {
      this.ensureTriggerStatus(trg)
      if (trg.enabled) {
        const op = await this.assertRouterOperational(trg.routerId)
        if (op.ok) {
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
    gw.expose('router.executeCommand', (req: RouterExecuteCommandRequest) =>
      this.executeCommand(req)
    )
    gw.expose(
      'router.resetSession',
      (
        routerId: string,
        opts?: { previousSessionId?: string; command?: 'new' | 'clear'; source?: RouterCommandSource }
      ) => this.resetRouterSession(routerId, opts)
    )
    gw.expose('router.restoreSession', (sessionId: string) =>
      this.restoreRouterSession(sessionId)
    )
    gw.expose('router.ensureSession', (routerId: string) => this.ensureSession(routerId))
    gw.expose('router.archiveSubrouter', (routerId: string, opts?: { forceCancel?: boolean }) =>
      this.archiveSubrouter(routerId, opts)
    )
    gw.expose('router.restoreSubrouter', (routerId: string, opts?: RestoreSubrouterOptions) =>
      this.restoreSubrouter(routerId, opts)
    )
    gw.expose(
      'router.setStatusBrief',
      (
        routerId: string,
        input: { text?: string; tone?: RouterStatusBriefTone; clear?: boolean }
      ) => this.setStatusBrief(routerId, input)
    )
    gw.expose('router.listRouterSessions', (routerId: string, opts?: { limit?: number }) =>
      this.listRouterSessions(routerId, opts)
    )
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
    gw.expose('router.getViewerOverview', () => this.getViewerOverview())
    gw.expose('router.getViewerDetail', (routerId: string) => this.getViewerDetail(routerId))
    gw.expose('router.setViewerActive', (active: boolean, routerId?: string) =>
      this.setViewerActive(active, routerId)
    )
    gw.expose('router.refreshTriggerProgress', (triggerId: string) =>
      this.refreshTriggerProgress(triggerId)
    )
    gw.expose('router.fetchTriggerItemDetail', (triggerId: string, itemId: string) =>
      this.fetchTriggerItemDetail(triggerId, itemId)
    )
    gw.expose(
      'router.runTriggerProgressAction',
      (
        triggerId: string,
        itemId: string,
        actionId: string,
        payload?: Record<string, unknown>
      ) => this.runTriggerProgressAction(triggerId, itemId, actionId, payload)
    )
    gw.expose('router.listHooks', (routerId?: string) => this.listHooks(routerId))
    gw.expose('router.setHookEnabled', (hookId: string, enabled: boolean) =>
      this.setHookEnabled(hookId, enabled)
    )
    gw.expose('router.listSkills', (routerId?: string, opts?: RouterSkillListOptions) =>
      this.listSkills(routerId, opts)
    )
    gw.expose('router.readSkill', (skillId: string, routerId?: string) =>
      this.readSkill(skillId, routerId)
    )
    gw.expose('router.reloadSkills', () => this.reloadSkills())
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

  getRouterSync(id: string): RouterAgentConfig | null {
    return this.store.getRouterSync(id)
  }

  getParentToolPolicySync(routerId: string): RouterToolPolicy | undefined {
    return this.store.getParentToolPolicySync(routerId)
  }

  isRouterEffectivelyEnabledSync(routerId: string): boolean {
    if (this.archivingRouterIds.has(routerId)) return false
    const router = this.store.getRouterSync(routerId)
    if (!router) return false
    if (router.parentRouterId && this.archivingRouterIds.has(router.parentRouterId)) {
      return false
    }
    const parent = router.parentRouterId
      ? this.store.getRouterSync(router.parentRouterId)
      : undefined
    return isRouterEffectivelyEnabled(router, parent)
  }

  async assertRouterOperational(
    routerId: string
  ): Promise<
    | { ok: true; router: RouterAgentConfig; parent?: RouterAgentConfig }
    | { ok: false; code: RouterOperationalErrorCode; message: string }
  > {
    if (this.archivingRouterIds.has(routerId)) {
      return {
        ok: false,
        code: 'ROUTER_ARCHIVING',
        message: `路由 ${routerId} 正在归档/停止中，暂不接受新任务`,
      }
    }
    const router = await this.store.getRouter(routerId)
    if (!router) {
      return { ok: false, code: 'NOT_FOUND', message: `未找到路由: ${routerId}` }
    }
    if (router.archived) {
      return {
        ok: false,
        code: 'SUBROUTER_ARCHIVED',
        message: `子路由「${router.name}」已归档，处于只读状态`,
      }
    }
    if (router.parentRouterId) {
      if (this.archivingRouterIds.has(router.parentRouterId)) {
        return {
          ok: false,
          code: 'ROUTER_ARCHIVING',
          message: `父路由 ${router.parentRouterId} 正在停止/移除中`,
        }
      }
      const parent = await this.store.getRouter(router.parentRouterId)
      if (!parent) {
        return {
          ok: false,
          code: 'PARENT_ROUTER_DISABLED',
          message: `父路由 ${router.parentRouterId} 不存在，子路由「${router.name}」不可用`,
        }
      }
      if (parent.archived) {
        return {
          ok: false,
          code: 'PARENT_ROUTER_ARCHIVED',
          message: `父路由「${parent.name}」已归档，子路由「${router.name}」不可用`,
        }
      }
      if (!parent.enabled) {
        return {
          ok: false,
          code: 'PARENT_ROUTER_DISABLED',
          message: `父路由「${parent.name}」已停用，子路由「${router.name}」暂不可用`,
        }
      }
      if (!router.enabled) {
        return {
          ok: false,
          code: 'ROUTER_DISABLED',
          message: `子路由「${router.name}」未启用`,
        }
      }
      return { ok: true, router, parent }
    }
    if (!router.enabled) {
      return {
        ok: false,
        code: 'ROUTER_DISABLED',
        message: `路由「${router.name}」未启用`,
      }
    }
    return { ok: true, router }
  }

  private async resolveSubrouterRuntimeInput(
    subagentId?: string,
    runtime?: Partial<RouterRuntimeConfig>
  ): Promise<
    | { ok: true; runtime?: RouterRuntimeConfig; sourceSubagentId?: string }
    | { ok: false; code: string; message: string }
  > {
    if (subagentId && runtime) {
      return { ok: false, code: 'INVALID_INPUT', message: 'subagentId 与 runtime 不能同时传入' }
    }
    const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
    if (subagentId) {
      const sub = (cfg?.agents?.subagents ?? []).find((s) => s.id === subagentId.trim())
      if (!sub) {
        return { ok: false, code: 'SUBAGENT_NOT_FOUND', message: `未找到子智能体: ${subagentId}` }
      }
      if (sub.enabled === false) {
        return { ok: false, code: 'SUBAGENT_DISABLED', message: `子智能体「${sub.name}」已停用` }
      }
      if (sub.providerKind === 'acp') {
        const ext = cfg?.externalRuntimes?.[sub.providerId]
        const available = ext
          ? ext.enabled !== false
          : (await this.ownerCtx.agent.listRuntimes().catch(() => [])).some(
              (r) => r.id === sub.providerId
            )
        if (!available) {
          return {
            ok: false,
            code: 'SUBAGENT_UNAVAILABLE',
            message: `子智能体关联的 ACP 运行时 ${sub.providerId} 当前不可用`,
          }
        }
        return {
          ok: true,
          sourceSubagentId: sub.id,
          runtime: {
            runtimeId: sub.providerId,
            providerKind: 'acp',
            providerId: sub.providerId,
            ...(sub.modelId ? { modelId: sub.modelId } : {}),
            ...(sub.reasoningEffort ? { reasoningEffort: sub.reasoningEffort } : {}),
          },
        }
      }
      const llm = this.ownerCtx.get('llm')
      const matched = llm?.listProviders().find((p) => p.id === sub.providerId && p.enabled !== false)
      if (!matched) {
        return {
          ok: false,
          code: 'SUBAGENT_UNAVAILABLE',
          message: `子智能体关联的 LLM 提供商 ${sub.providerId} 不存在或未启用`,
        }
      }
      return {
        ok: true,
        sourceSubagentId: sub.id,
        runtime: {
          runtimeId: 'builtin',
          providerKind: 'llm',
          providerId: sub.providerId,
          ...(sub.modelId ? { modelId: sub.modelId } : {}),
          ...(sub.reasoningEffort ? { reasoningEffort: sub.reasoningEffort } : {}),
        },
      }
    }
    if (runtime) {
      const rtId = runtime.runtimeId?.trim() || 'builtin'
      const isAcp = runtime.providerKind === 'acp' || (rtId !== 'builtin' && runtime.providerKind !== 'llm')
      if (isAcp) {
        const targetId = runtime.providerId?.trim() || rtId
        const ext = cfg?.externalRuntimes?.[targetId]
        const available = ext
          ? ext.enabled !== false
          : (await this.ownerCtx.agent.listRuntimes().catch(() => [])).some((r) => r.id === targetId)
        if (!targetId || targetId === 'builtin' || !available) {
          return {
            ok: false,
            code: 'RUNTIME_UNAVAILABLE',
            message: `ACP 运行时 ${targetId} 不存在或未启用`,
          }
        }
        return {
          ok: true,
          runtime: {
            runtimeId: targetId,
            providerKind: 'acp',
            providerId: targetId,
            ...(runtime.modelId ? { modelId: runtime.modelId } : {}),
            ...(runtime.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
          },
        }
      }
      if (runtime.providerId) {
        const llm = this.ownerCtx.get('llm')
        const matched = llm
          ?.listProviders()
          .find((p) => p.id === runtime.providerId && p.enabled !== false)
        if (!matched) {
          return {
            ok: false,
            code: 'RUNTIME_UNAVAILABLE',
            message: `LLM 提供商 ${runtime.providerId} 不存在或未启用`,
          }
        }
      }
      return {
        ok: true,
        runtime: {
          runtimeId: 'builtin',
          ...(runtime.providerId ? { providerKind: 'llm' as const, providerId: runtime.providerId } : {}),
          ...(runtime.modelId ? { modelId: runtime.modelId } : {}),
          ...(runtime.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
        },
      }
    }
    return { ok: true }
  }

  private async getGlobalApprovalPolicy(): Promise<'strict' | 'balanced' | 'trusted'> {
    const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
    return cfg?.approvalPolicy ?? 'balanced'
  }

  getEffectiveLimits(
    router: RouterAgentConfig,
    parent?: RouterAgentConfig | null
  ): RouterLimits {
    if (!parent) return router.limits
    return clampLimitsToParent(parent.limits, router.limits)
  }

  private getEffectiveLimitsForRouter(router: RouterAgentConfig): RouterLimits {
    if (!router.parentRouterId) return router.limits
    const parent = this.store.getRouterSync(router.parentRouterId)
    return this.getEffectiveLimits(router, parent)
  }

  private async syncPersistentSessionTarget(
    r: RouterAgentConfig,
    respectOverridden = false
  ): Promise<void> {
    if (!r.persistentSessionId || !this.ownerCtx.get('agent')) return
    const target = await this.resolveRouterExecutionTarget(
      r,
      r.id === DEFAULT_SEARCH_ROUTER_ID
    ).catch(() => null)
    if (!target) return
    const existingSes = await this.ownerCtx.agent
      .getSession(r.persistentSessionId)
      .catch(() => null)
    if (!existingSes) return
    if (respectOverridden && existingSes.routerTargetOverridden) return
    const nextRuntime = target.runtimeId || 'builtin'
    const runtimeChanged = existingSes.runtimeId !== nextRuntime
    await this.ownerCtx.agent
      .updateSessionTarget(existingSes.id, {
        runtimeId: nextRuntime,
        providerKind: nextRuntime === 'builtin' ? 'llm' : 'acp',
        providerId: nextRuntime === 'builtin' ? target.providerId : nextRuntime,
        modelId: target.model ?? (nextRuntime !== 'builtin' ? 'default' : undefined),
        clearModelId: nextRuntime === 'builtin' && !target.model,
        reasoningEffort: target.reasoningEffort,
        clearReasoningEffort: !target.reasoningEffort,
        clearModeId: nextRuntime === 'builtin' || runtimeChanged,
        routerTargetOverridden: false,
      })
      .catch(() => undefined)
  }

  private async validateSubrouterConstraints(
    parent: RouterAgentConfig,
    candidate: {
      scope: RouterWorkspaceScope
      toolPolicy: RouterToolPolicy
      approvalPolicy?: 'strict' | 'balanced' | 'trusted'
      limits: RouterLimits
    }
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const scopeCheck = await validateSubrouterScope(parent, candidate.scope, {
      getWorkspace: async (id) => {
        const list = await this.ownerCtx.agent.listWorkspaces()
        return list.find((w) => w.id === id) ?? null
      },
      listChildRouterIds: (parentId) => this.store.listChildRouterIdsSync(parentId),
    })
    if (!scopeCheck.ok) return scopeCheck
    const tpCheck = validateToolPolicyNonEscalation(parent.toolPolicy, candidate.toolPolicy)
    if (!tpCheck.ok) return tpCheck
    const parentEffectivePolicy =
      parent.approvalPolicy ?? (await this.getGlobalApprovalPolicy())
    if (candidate.approvalPolicy !== undefined) {
      const apCheck = validateApprovalPolicyNonEscalation(
        parentEffectivePolicy,
        candidate.approvalPolicy
      )
      if (!apCheck.ok) return apCheck
    }
    return validateLimitsNonEscalation(parent.limits, candidate.limits)
  }

  async createSubrouter(
    parentRouterId: string,
    rawInput: Record<string, unknown>
  ): Promise<
    | { ok: true; router: RouterAgentConfig }
    | { ok: false; code: string; message: string }
  > {
    await this.readyPromise
    const parent = await this.store.getRouter(parentRouterId)
    if (!parent) {
      return { ok: false, code: 'PARENT_ROUTER_NOT_FOUND', message: `未找到父路由: ${parentRouterId}` }
    }
    if (parent.parentRouterId) {
      return {
        ok: false,
        code: 'SUBROUTER_NESTING_FORBIDDEN',
        message: '受控子路由禁止再创建下一级子路由',
      }
    }
    if (parent.archived) {
      return { ok: false, code: 'PARENT_ROUTER_ARCHIVED', message: '父路由已归档，无法创建子路由' }
    }
    const parsed = CreateSubrouterInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
          .join('; '),
      }
    }
    const input = parsed.data
    const rtRes = await this.resolveSubrouterRuntimeInput(input.subagentId, input.runtime)
    if (!rtRes.ok) return rtRes

    // 省略字段逐项默认继承父路由（严禁套用 RouterAgentConfigInputSchema 宽松默认值）
    const inheritedScope: RouterWorkspaceScope = structuredClone(parent.scope)
    inheritedScope.delegateToRouterIds = []
    const scope: RouterWorkspaceScope = input.scope
      ? {
          ...(input.scope.mode ? {} : inheritedScope),
          ...structuredClone(input.scope),
          mode: input.scope.mode ?? inheritedScope.mode,
          ...(input.scope.includeUngrouped === undefined
            ? { includeUngrouped: inheritedScope.includeUngrouped }
            : {}),
          ...(input.scope.allowCreateWorkspace === undefined
            ? { allowCreateWorkspace: inheritedScope.allowCreateWorkspace }
            : {}),
          ...(input.scope.allowedRootPaths === undefined && inheritedScope.allowedRootPaths
            ? { allowedRootPaths: [...inheritedScope.allowedRootPaths] }
            : {}),
          delegateToRouterIds: input.scope.delegateToRouterIds
            ? [...input.scope.delegateToRouterIds]
            : [],
        }
      : inheritedScope

    const parentTp = parent.toolPolicy
    const toolPolicy: RouterToolPolicy = input.toolPolicy
      ? {
          allow:
            Array.isArray(input.toolPolicy.allow) && input.toolPolicy.allow.length > 0
              ? [...input.toolPolicy.allow]
              : [...parentTp.allow],
          ...(parentTp.deny || input.toolPolicy.deny
            ? {
                deny: Array.from(
                  new Set([...(parentTp.deny ?? []), ...(input.toolPolicy.deny ?? [])])
                ),
              }
            : {}),
          includeDesktopTools:
            input.toolPolicy.includeDesktopTools ?? parentTp.includeDesktopTools,
          includePluginTools:
            input.toolPolicy.includePluginTools ?? parentTp.includePluginTools,
          includeMcpTools: input.toolPolicy.includeMcpTools ?? parentTp.includeMcpTools,
        }
      : structuredClone(parentTp)

    const approvalPolicy = input.approvalPolicy ?? parent.approvalPolicy
    const limits: RouterLimits = {
      ...parent.limits,
      ...(input.limits ?? {}),
    }

    const check = await this.validateSubrouterConstraints(parent, {
      scope,
      toolPolicy,
      approvalPolicy,
      limits,
    })
    if (!check.ok) return check

    try {
      const created = await this.store.createRouter({
        name: input.name,
        ...(input.description !== undefined ? { description: input.description } : {}),
        enabled: input.enabled ?? true,
        priority: Math.min(parent.priority, 50),
        runtime: rtRes.runtime ?? { runtimeId: 'builtin' },
        systemPrompt: input.systemPrompt,
        sessionStrategy: input.sessionStrategy ?? 'persistent',
        scope,
        toolPolicy,
        ...(approvalPolicy ? { approvalPolicy } : {}),
        // 子路由 memoryPolicy 固定默认关闭，防止并发蒸馏污染全局单一 memory.json
        memoryPolicy: { ...DEFAULT_CUSTOM_ROUTER_MEMORY_POLICY },
        ...(parent.skillPolicy ? { skillPolicy: structuredClone(parent.skillPolicy) } : {}),
        limits,
        parentRouterId: parent.id,
        ...(rtRes.sourceSubagentId ? { sourceSubagentId: rtRes.sourceSubagentId } : {}),
      })
      this.broadcastUpdated()
      return { ok: true, router: created }
    } catch (err) {
      if (err instanceof RouterStoreError) {
        return { ok: false, code: err.code, message: err.message }
      }
      return {
        ok: false,
        code: 'ERROR',
        message: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async updateSubrouter(
    parentRouterId: string,
    rawInput: Record<string, unknown>
  ): Promise<
    | { ok: true; router: RouterAgentConfig }
    | { ok: false; code: string; message: string }
  > {
    await this.readyPromise
    const parsed = UpdateSubrouterInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: parsed.error.issues
          .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
          .join('; '),
      }
    }
    const input = parsed.data
    const target = await this.store.getRouter(input.routerId)
    if (!target || target.parentRouterId !== parentRouterId) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `未找到隶属于当前路由的子路由: ${input.routerId}`,
      }
    }
    if (target.archived) {
      return {
        ok: false,
        code: 'SUBROUTER_ARCHIVED',
        message: '该子路由已归档，如需收敛并恢复请调用 router.subrouter.restore',
      }
    }
    const parent = await this.store.getRouter(parentRouterId)
    if (!parent) {
      return { ok: false, code: 'PARENT_ROUTER_NOT_FOUND', message: `未找到父路由: ${parentRouterId}` }
    }

    const rtRes =
      input.subagentId || input.runtime
        ? await this.resolveSubrouterRuntimeInput(input.subagentId, input.runtime)
        : { ok: true as const }
    if (!rtRes.ok) return rtRes

    const nextScope: RouterWorkspaceScope = input.scope
      ? normalizeScopeForPersistence({
          ...(input.scope.mode && input.scope.mode !== target.scope.mode ? {} : target.scope),
          ...input.scope,
          mode: input.scope.mode ?? target.scope.mode,
        })
      : target.scope
    const nextToolPolicy: RouterToolPolicy = mergeRouterToolPolicyForValidation(
      target.toolPolicy,
      input.toolPolicy,
      target.id
    )
    const nextApprovalPolicy = input.approvalPolicy ?? target.approvalPolicy
    const nextLimits: RouterLimits = input.limits
      ? { ...target.limits, ...input.limits }
      : target.limits

    const check = await this.validateSubrouterConstraints(parent, {
      scope: nextScope,
      toolPolicy: nextToolPolicy,
      approvalPolicy: nextApprovalPolicy,
      limits: nextLimits,
    })
    if (!check.ok) return check

    const patch: Partial<RouterAgentConfig> = {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.systemPrompt !== undefined ? { systemPrompt: input.systemPrompt } : {}),
      ...(input.scope ? { scope: nextScope } : {}),
      ...(input.toolPolicy ? { toolPolicy: nextToolPolicy } : {}),
      ...(input.approvalPolicy ? { approvalPolicy: nextApprovalPolicy } : {}),
      ...(input.limits ? { limits: nextLimits } : {}),
    }
    if (rtRes.runtime) {
      patch.runtime = rtRes.runtime
      patch.sourceSubagentId = rtRes.sourceSubagentId
    }
    if (input.statusBrief) {
      if (input.statusBrief.clear) {
        patch.statusBrief = undefined
      } else {
        const cleaned = sanitizeRouterBriefText(input.statusBrief.text ?? '')
        if (!cleaned) {
          return { ok: false, code: 'INVALID_INPUT', message: 'statusBrief.text 不能为空' }
        }
        patch.statusBrief = {
          text: cleaned,
          ...(input.statusBrief.tone ? { tone: input.statusBrief.tone } : {}),
          updatedAt: Date.now(),
        }
      }
    }

    const updated = await this.store.updateRouter(target.id, patch)
    if (!updated) {
      return { ok: false, code: 'NOT_FOUND', message: `未找到子路由: ${target.id}` }
    }
    if (patch.runtime) {
      await this.syncPersistentSessionTarget(updated, false)
    }
    this.broadcastUpdated()
    return { ok: true, router: updated }
  }

  async toggleSubrouter(
    parentRouterId: string,
    routerId: string,
    enabled: boolean
  ): Promise<
    | { ok: true; router: RouterAgentConfig }
    | { ok: false; code: string; message: string }
  > {
    await this.readyPromise
    const target = await this.store.getRouter(routerId)
    if (!target || target.parentRouterId !== parentRouterId) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `未找到隶属于当前路由的子路由: ${routerId}`,
      }
    }
    if (target.archived) {
      return {
        ok: false,
        code: 'SUBROUTER_ARCHIVED',
        message: '已归档子路由不能直接启停，请先调用 router.subrouter.restore 恢复',
      }
    }
    const updated = await this.store.updateRouter(routerId, { enabled })
    if (!updated) {
      return { ok: false, code: 'NOT_FOUND', message: `未找到子路由: ${routerId}` }
    }
    const triggers = await this.store.listTriggers(routerId)
    if (!enabled) {
      this.externalTriggerQueues.delete(routerId)
      for (const t of triggers) {
        await this.stopTriggerInstance(t.id)
      }
    } else {
      const op = await this.assertRouterOperational(routerId)
      if (op.ok) {
        for (const t of triggers) {
          if (t.enabled && this.triggerStatuses.get(t.id)?.status !== 'active') {
            void this.startTriggerInstance(t).catch(() => undefined)
          }
        }
        void this.drainRouterQueue(routerId)
      }
    }
    this.broadcastUpdated()
    return { ok: true, router: updated }
  }

  private async stopRouterRuntimeResources(routerId: string, reason: string): Promise<void> {
    this.externalTriggerQueues.delete(routerId)
    this.pendingMailboxWakeups.delete(routerId)
    const triggers = await this.store.listTriggers(routerId)
    for (const t of triggers) {
      await this.stopTriggerInstance(t.id)
    }
    const agentSvc = this.ownerCtx.get('agent')
    const clearPreReservedRuns = async () => {
      const activeSet = this.activeRunsByRouter.get(routerId)
      if (!activeSet || activeSet.size === 0) return
      const runIds = Array.from(activeSet)
      this.activeRunsByRouter.delete(routerId)
      for (const rid of runIds) {
        this.activeRunMeta.delete(rid)
      }
      if (agentSvc) {
        await Promise.allSettled(
          runIds.map((rid) => agentSvc.cancelRun(rid).catch(() => undefined))
        )
      }
    }
    // 先清理并取消全部预占 preRunId，防止在途 executeRouterTurn 继续通过 activeRunMeta 检查
    await clearPreReservedRuns()
    if (agentSvc) {
      const allSessions = await agentSvc.listSessions().catch(() => [])
      const routerSessions = allSessions.filter(
        (s) => s.sessionKind === 'router' && s.routerId === routerId && !s.archived
      )
      await Promise.allSettled(routerSessions.map((s) => agentSvc.stopSessionRuntime(s.id)))
      // 再次兜底清理等待期间可能残留的预占/活跃 runId
      await clearPreReservedRuns()
    }
    const keyPrefix = `${routerId}:`
    for (const key of Array.from(this.correlationSessionMap.keys())) {
      if (key.startsWith(keyPrefix)) {
        this.correlationSessionMap.delete(key)
      }
    }
    await this.commBus.cancelInFlightDispatchesToRouter(routerId, reason)
  }

  async archiveSubrouter(
    routerId: string,
    opts?: { forceCancel?: boolean; callerRouterId?: string }
  ): Promise<{ ok: boolean; router?: RouterAgentConfig; errorCode?: string; error?: string }> {
    await this.readyPromise
    // Step 1: 校验归属与幂等性
    if (routerId === DEFAULT_SEARCH_ROUTER_ID) {
      return {
        ok: false,
        errorCode: 'DEFAULT_ROUTER_PROTECTED',
        error: `默认搜索路由 ${DEFAULT_SEARCH_ROUTER_ID} 不允许归档`,
      }
    }
    const target = await this.store.getRouter(routerId)
    if (!target) {
      return { ok: false, errorCode: 'NOT_FOUND', error: `未找到路由: ${routerId}` }
    }
    if (!target.parentRouterId) {
      return {
        ok: false,
        errorCode: 'NOT_A_SUBROUTER',
        error: '仅受控子路由支持软归档',
      }
    }
    if (opts?.callerRouterId && target.parentRouterId !== opts.callerRouterId) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        error: `未找到隶属于当前路由的子路由: ${routerId}`,
      }
    }
    if (target.archived) {
      return { ok: true, router: target }
    }
    if (this.archivingRouterIds.has(target.id)) {
      return {
        ok: false,
        errorCode: 'ROUTER_ARCHIVING',
        error: `子路由「${target.name}」正在归档中`,
      }
    }

    // Step 2: 加排他锁；Step 3-4: 停触发器 + 全会话停机 + 在途派发收敛
    this.archivingRouterIds.add(target.id)
    try {
      await this.stopRouterRuntimeResources(target.id, '目标子路由已归档')
      // Step 5: 原子写盘软归档（保留 persistentSessionId 与全部历史会话/派发记录）
      const archived = await this.store.updateRouter(target.id, {
        archived: true,
        archivedAt: Date.now(),
        enabled: false,
      })
      return { ok: true, router: archived ?? target }
    } catch (err) {
      if (err instanceof RouterStoreError) {
        return { ok: false, errorCode: err.code, error: err.message }
      }
      return {
        ok: false,
        errorCode: 'ERROR',
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      // Step 6: 释放锁并广播
      this.archivingRouterIds.delete(target.id)
      this.broadcastUpdated()
    }
  }

  async restoreSubrouter(
    routerId: string,
    opts?: RestoreSubrouterOptions & { callerRouterId?: string }
  ): Promise<{ ok: boolean; router?: RouterAgentConfig; errorCode?: string; error?: string }> {
    await this.readyPromise
    const target = await this.store.getRouter(routerId)
    if (!target) {
      return { ok: false, errorCode: 'NOT_FOUND', error: `未找到路由: ${routerId}` }
    }
    if (!target.parentRouterId) {
      return { ok: false, errorCode: 'NOT_A_SUBROUTER', error: '仅受控子路由支持恢复' }
    }
    if (opts?.callerRouterId && target.parentRouterId !== opts.callerRouterId) {
      return {
        ok: false,
        errorCode: 'NOT_FOUND',
        error: `未找到隶属于当前路由的子路由: ${routerId}`,
      }
    }
    if (!target.archived) {
      return { ok: true, router: target }
    }
    const parent = await this.store.getRouter(target.parentRouterId)
    if (!parent) {
      return {
        ok: false,
        errorCode: 'PARENT_ROUTER_NOT_FOUND',
        error: `未找到父路由: ${target.parentRouterId}`,
      }
    }
    if (parent.archived) {
      return {
        ok: false,
        errorCode: 'PARENT_ROUTER_ARCHIVED',
        error: `父路由「${parent.name}」已归档，无法恢复子路由`,
      }
    }

    // 先合并显式覆盖字段
    let nextScope: RouterWorkspaceScope = opts?.scope
      ? normalizeScopeForPersistence({
          ...(opts.scope.mode && opts.scope.mode !== target.scope.mode ? {} : target.scope),
          ...opts.scope,
          mode: opts.scope.mode ?? target.scope.mode,
        })
      : normalizeScopeForPersistence(target.scope)
    let nextToolPolicy: RouterToolPolicy = mergeRouterToolPolicyForValidation(
      target.toolPolicy,
      opts?.toolPolicy,
      target.id
    )
    let nextApprovalPolicy = opts?.approvalPolicy ?? target.approvalPolicy
    let nextLimits: RouterLimits = opts?.limits
      ? { ...target.limits, ...opts.limits }
      : { ...target.limits }

    if (opts?.clampToParent) {
      const clampedScope = await clampSubrouterScopeToParent(parent, nextScope, {
        getWorkspace: async (id) => {
          const list = await this.ownerCtx.agent.listWorkspaces()
          return list.find((w) => w.id === id) ?? null
        },
        listChildRouterIds: (parentId) => this.store.listChildRouterIdsSync(parentId),
      })
      if (!clampedScope.ok) {
        return {
          ok: false,
          errorCode: clampedScope.code,
          error: clampedScope.message,
        }
      }
      nextScope = normalizeScopeForPersistence(clampedScope.scope)
      nextToolPolicy = clampToolPolicyToParent(parent.toolPolicy, nextToolPolicy)
      const parentEffectivePolicy =
        parent.approvalPolicy ?? (await this.getGlobalApprovalPolicy())
      nextApprovalPolicy =
        nextApprovalPolicy !== undefined
          ? stricterApprovalPolicy(parentEffectivePolicy, nextApprovalPolicy)
          : parent.approvalPolicy
      nextLimits = clampLimitsToParent(parent.limits, nextLimits)
    } else {
      const check = await this.validateSubrouterConstraints(parent, {
        scope: nextScope,
        toolPolicy: nextToolPolicy,
        approvalPolicy: nextApprovalPolicy,
        limits: nextLimits,
      })
      if (!check.ok) {
        return { ok: false, errorCode: check.code, error: check.message }
      }
    }

    try {
      const restored = await this.store.updateRouter(target.id, {
        archived: false,
        enabled: true,
        scope: nextScope,
        toolPolicy: nextToolPolicy,
        ...(nextApprovalPolicy ? { approvalPolicy: nextApprovalPolicy } : {}),
        limits: nextLimits,
      })
      if (!restored) {
        return { ok: false, errorCode: 'NOT_FOUND', error: `未找到子路由: ${target.id}` }
      }
      const op = await this.assertRouterOperational(restored.id)
      if (op.ok) {
        const triggers = await this.store.listTriggers(restored.id)
        for (const t of triggers) {
          if (t.enabled && this.triggerStatuses.get(t.id)?.status !== 'active') {
            void this.startTriggerInstance(t).catch(() => undefined)
          }
        }
        void this.drainRouterQueue(restored.id)
      }
      this.broadcastUpdated()
      return { ok: true, router: restored }
    } catch (err) {
      if (err instanceof RouterStoreError) {
        return { ok: false, errorCode: err.code, error: err.message }
      }
      return {
        ok: false,
        errorCode: 'ERROR',
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async ensureSession(routerId: string): Promise<AgentSessionDetail | null> {
    await this.readyPromise
    const router = await this.store.getRouter(routerId)
    if (!router) return null
    if (router.archived) {
      // 已归档子路由仅查找已有历史会话（优先 persistentSessionId），绝不新建空会话
      if (router.persistentSessionId) {
        const persisted = await this.ownerCtx.agent
          .getSession(router.persistentSessionId)
          .catch(() => null)
        if (persisted && persisted.sessionKind === 'router' && persisted.routerId === router.id) {
          return persisted
        }
      }
      const sessions = await this.listRouterSessions(routerId, { limit: 1 })
      if (sessions.length === 0) return null
      return this.ownerCtx.agent.getSession(sessions[0].id)
    }
    return this.resolveRouterSession(router)
  }

  async listRouterSessions(
    routerId: string,
    opts?: { limit?: number }
  ): Promise<AgentSessionMeta[]> {
    await this.readyPromise
    const agentSvc = this.ownerCtx.get('agent')
    if (!agentSvc) return []
    const all = await agentSvc.listSessions().catch(() => [])
    const limit = opts?.limit && opts.limit > 0 ? Math.min(200, Math.floor(opts.limit)) : 100
    return all
      .filter((s) => s.sessionKind === 'router' && s.routerId === routerId)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
  }

  async setStatusBrief(
    routerId: string,
    input: { text?: string; tone?: RouterStatusBriefTone; clear?: boolean }
  ): Promise<RouterAgentConfig | null> {
    await this.readyPromise
    const router = await this.store.getRouter(routerId)
    if (!router) return null
    if (router.archived) {
      throw new Error('SUBROUTER_ARCHIVED: 已归档子路由为只读，无法更新简要状态')
    }
    if (input.clear) {
      const updated = await this.store.updateRouter(routerId, { statusBrief: undefined })
      if (updated) this.broadcastUpdated()
      return updated
    }
    const text = sanitizeRouterBriefText(input.text ?? '')
    if (!text) return router
    const updated = await this.store.updateRouter(routerId, {
      statusBrief: {
        text,
        ...(input.tone ? { tone: input.tone } : {}),
        updatedAt: Date.now(),
      },
    })
    if (updated) this.broadcastUpdated()
    return updated
  }

  private async getSubrouterQuickStats(routerId: string): Promise<{
    activeRuns: number
    queuedCount: number
    triggerCount: number
    activeTriggerCount: number
    sessionCount: number
    unreadMailboxCount: number
    effectiveEnabled: boolean
  }> {
    const router = await this.store.getRouter(routerId)
    const parent = router?.parentRouterId
      ? await this.store.getRouter(router.parentRouterId)
      : undefined
    const triggers = await this.store.listTriggers(routerId)
    const sessions = await this.listRouterSessions(routerId, { limit: 200 })
    const activeTriggerCount = triggers.filter(
      (t) => this.triggerStatuses.get(t.id)?.status === 'active'
    ).length
    return {
      activeRuns: this.activeRunsByRouter.get(routerId)?.size ?? 0,
      queuedCount: this.externalTriggerQueues.get(routerId)?.length ?? 0,
      triggerCount: triggers.length,
      activeTriggerCount,
      sessionCount: sessions.length,
      unreadMailboxCount: await this.store.countUnreadMailbox(routerId),
      effectiveEnabled: router ? isRouterEffectivelyEnabled(router, parent) : false,
    }
  }

  async createRouter(
    input: Partial<RouterAgentConfig> & { name: string }
  ): Promise<RouterAgentConfig> {
    await this.readyPromise
    const check = validateWithSchema(RouterAgentConfigInputSchema, input)
    if (!check.ok) throw new Error(check.error)
    if (check.data.parentRouterId) {
      const parent = await this.store.getRouter(check.data.parentRouterId)
      if (parent && !parent.archived && !parent.parentRouterId) {
        const subCheck = await this.validateSubrouterConstraints(parent, {
          scope: check.data.scope,
          toolPolicy: check.data.toolPolicy,
          approvalPolicy: check.data.approvalPolicy,
          limits: check.data.limits,
        })
        if (!subCheck.ok) {
          throw new Error(`${subCheck.code}: ${subCheck.message}`)
        }
      }
    }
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
    const cur = await this.store.getRouter(id)
    if (!cur) return null

    const normalizedPatch: Partial<RouterAgentConfig> = { ...patch }
    if (patch.scope) {
      normalizedPatch.scope = normalizeScopeForPersistence({
        ...(patch.scope.mode && patch.scope.mode !== cur.scope.mode ? {} : cur.scope),
        ...patch.scope,
        mode: patch.scope.mode ?? cur.scope.mode,
      })
    }
    if (patch.toolPolicy) {
      normalizedPatch.toolPolicy = mergeRouterToolPolicyForValidation(
        cur.toolPolicy,
        patch.toolPolicy,
        cur.id
      )
    }

    // 设置页允许修改已归档子路由配置，但仍须校验对父路由的不越权约束
    if (cur.parentRouterId && (normalizedPatch.scope || normalizedPatch.toolPolicy || normalizedPatch.approvalPolicy || normalizedPatch.limits)) {
      const parent = await this.store.getRouter(cur.parentRouterId)
      if (parent) {
        const nextScope: RouterWorkspaceScope = normalizedPatch.scope ?? cur.scope
        const nextTp: RouterToolPolicy = normalizedPatch.toolPolicy ?? cur.toolPolicy
        const nextAp = normalizedPatch.approvalPolicy ?? cur.approvalPolicy
        const nextLimits: RouterLimits = normalizedPatch.limits
          ? { ...cur.limits, ...normalizedPatch.limits }
          : cur.limits
        const check = await this.validateSubrouterConstraints(parent, {
          scope: nextScope,
          toolPolicy: nextTp,
          approvalPolicy: nextAp,
          limits: nextLimits,
        })
        if (!check.ok) {
          throw new Error(`${check.code}: ${check.message}`)
        }
      }
    }

    const updated = await this.store.updateRouter(id, normalizedPatch)
    if (!updated) return null

    if (patch.runtime) {
      await this.syncPersistentSessionTarget(updated, false)
      // 父路由修改 runtime 时，联动更新默认继承模式的未归档子路由持久会话
      if (!updated.parentRouterId) {
        const children = await this.store.listChildRouters(updated.id, { includeArchived: false })
        for (const child of children) {
          if (isInheritingRuntimeConfig(child.runtime)) {
            await this.syncPersistentSessionTarget(child, true)
          }
        }
      }
    }

    const triggers = await this.store.listTriggers(id)
    const op = await this.assertRouterOperational(id)
    if (!op.ok) {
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

    // 级联处理顶层父路由启停（绝不改写子路由自身 enabled 字段）
    if (!updated.parentRouterId) {
      const children = await this.store.listChildRouters(updated.id, { includeArchived: false })
      for (const child of children) {
        const childTriggers = await this.store.listTriggers(child.id)
        if (!updated.enabled || updated.archived) {
          this.externalTriggerQueues.delete(child.id)
          for (const ct of childTriggers) {
            await this.stopTriggerInstance(ct.id)
          }
        } else if (child.enabled) {
          for (const ct of childTriggers) {
            if (ct.enabled && this.triggerStatuses.get(ct.id)?.status !== 'active') {
              void this.startTriggerInstance(ct).catch(() => undefined)
            }
          }
          void this.drainRouterQueue(child.id)
        }
      }
    }

    this.broadcastUpdated()
    return updated
  }

  async deleteRouter(id: string): Promise<boolean> {
    await this.readyPromise
    if (id === DEFAULT_SEARCH_ROUTER_ID) {
      throw new RouterStoreError(
        'DEFAULT_ROUTER_PROTECTED',
        `默认搜索路由 ${DEFAULT_SEARCH_ROUTER_ID} 不允许物理删除`
      )
    }
    const existing = await this.store.getRouter(id)
    if (!existing) return false

    const children = await this.store.listChildRouters(id, { includeArchived: true })
    const allIds = [...children.map((c) => c.id), id]
    for (const rid of allIds) {
      this.archivingRouterIds.add(rid)
    }
    try {
      for (const rid of allIds) {
        await this.stopRouterRuntimeResources(rid, '所属路由已删除')
        const triggers = await this.store.listTriggers(rid)
        for (const t of triggers) {
          await this.store.deleteTrigger(t.id)
          this.triggerStatuses.delete(t.id)
        }
      }
      // 归档保留相关活跃路由会话（不删历史）
      const agentSvc = this.ownerCtx.get('agent')
      if (agentSvc) {
        const allSessions = await agentSvc.listSessions().catch(() => [])
        const idSet = new Set(allIds)
        const toArchive = allSessions.filter(
          (s) => s.sessionKind === 'router' && s.routerId && idSet.has(s.routerId) && !s.archived
        )
        await Promise.allSettled(
          toArchive.map((s) => agentSvc.archiveSession(s.id, true).catch(() => undefined))
        )
      }
      for (const child of children) {
        await this.store.deleteRouter(child.id)
      }
      const ok = await this.store.deleteRouter(id)
      if (ok) this.broadcastUpdated()
      return ok
    } finally {
      for (const rid of allIds) {
        this.archivingRouterIds.delete(rid)
      }
    }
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
    if (router.archived) {
      throw new Error(`SUBROUTER_ARCHIVED: 子路由「${router.name}」已归档，禁止创建触发器`)
    }
    const validatedConfig = this.validateTriggerConfig(check.data.providerType, check.data.config)

    const created = await this.store.createTrigger({
      ...check.data,
      config: validatedConfig,
    })
    this.ensureTriggerStatus(created)
    const op = await this.assertRouterOperational(created.routerId)
    if (created.enabled && op.ok) {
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
    const targetRouterId = patch.routerId ?? cur.routerId
    const targetRouter = await this.store.getRouter(targetRouterId)
    if (targetRouter?.archived) {
      throw new Error(`SUBROUTER_ARCHIVED: 子路由「${targetRouter.name}」已归档，禁止修改触发器`)
    }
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
    const op = await this.assertRouterOperational(updated.routerId)
    if (updated.enabled && op.ok) {
      await this.startTriggerInstance(updated)
    }
    this.broadcastUpdated()
    return updated
  }

  async toggleTrigger(id: string, enabled: boolean): Promise<TriggerInstanceConfig | null> {
    await this.readyPromise
    const cur = await this.store.getTrigger(id)
    if (!cur) return null
    const targetRouter = await this.store.getRouter(cur.routerId)
    if (targetRouter?.archived) {
      throw new Error(`SUBROUTER_ARCHIVED: 子路由「${targetRouter.name}」已归档，禁止启停触发器`)
    }
    const updated = await this.store.updateTrigger(id, { enabled })
    if (!updated) return null
    if (!enabled) {
      await this.stopTriggerInstance(id)
      const st = this.ensureTriggerStatus(updated)
      st.status = 'paused'
    } else {
      const op = await this.assertRouterOperational(updated.routerId)
      if (op.ok) {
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
    const ownerRouter = await this.store.getRouter(trg.routerId)
    if (ownerRouter?.archived) {
      return {
        ok: false,
        summary: `子路由「${ownerRouter.name}」已归档，无法探测触发器`,
        error: 'SUBROUTER_ARCHIVED',
      }
    }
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

  private isViewerActiveForRouter(routerId?: string): boolean {
    if (!this.viewerActiveLease) return false
    if (Date.now() > this.viewerActiveLease.expiresAt) {
      this.clearViewerActiveLease()
      return false
    }
    if (!this.viewerActiveLease.routerId) return true
    return !routerId || this.viewerActiveLease.routerId === routerId
  }

  private clearViewerActiveLease(): void {
    const prev = this.viewerActiveLease
    if (!prev) return
    if (prev.timer) clearTimeout(prev.timer)
    this.viewerActiveLease = null
    this.notifyProvidersViewerActiveChange()
  }

  private notifyProvidersViewerActiveChange(): void {
    for (const trg of this.activeTriggersMeta.values()) {
      const nowActive = this.isViewerActiveForRouter(trg.routerId)
      const prevActive = this.lastViewerActiveByTrigger.get(trg.id) ?? false
      if (nowActive === prevActive) continue
      this.lastViewerActiveByTrigger.set(trg.id, nowActive)
      const provider = this.triggerRegistry.get(trg.providerType)
      if (!provider?.onViewerActiveChange) continue
      try {
        provider.onViewerActiveChange(trg, nowActive)
      } catch {
        // 忽略 Provider 回调异常
      }
    }
  }

  private scheduleHooksBroadcast(structural: boolean): void {
    if (this.disposed) return
    const emit = () => {
      if (this.disposed) return
      const payload = { routerId: this.viewerActiveLease?.routerId, ts: Date.now() }
      this.ownerCtx.emit('router:hooks-updated', payload)
      this.ownerCtx.get('gateway')?.broadcast('router:hooks-updated', payload)
    }
    if (structural) {
      if (this.hooksBroadcastTimer) {
        clearTimeout(this.hooksBroadcastTimer)
        this.hooksBroadcastTimer = null
      }
      emit()
      return
    }
    // 纯计数变更仅在查看器活跃租约内按 500ms 节流推送
    if (!this.isViewerActiveForRouter()) return
    if (this.hooksBroadcastTimer) return
    this.hooksBroadcastTimer = setTimeout(() => {
      this.hooksBroadcastTimer = null
      emit()
    }, 500)
    this.hooksBroadcastTimer.unref?.()
  }

  private scheduleProgressBroadcast(
    triggerId: string,
    routerId: string,
    snapshot: TriggerProgressSnapshot
  ): void {
    if (this.disposed) return
    this.pendingProgressBroadcasts.set(triggerId, { triggerId, routerId, snapshot })
    if (this.progressBroadcastTimers.has(triggerId)) return
    const timer = setTimeout(() => {
      this.progressBroadcastTimers.delete(triggerId)
      const pending = this.pendingProgressBroadcasts.get(triggerId)
      this.pendingProgressBroadcasts.delete(triggerId)
      if (!pending || this.disposed) return
      const ev = { ...pending, ts: Date.now() }
      this.ownerCtx.emit('router:progress-updated', ev)
      this.ownerCtx.get('gateway')?.broadcast('router:progress-updated', ev)
    }, 250)
    timer.unref?.()
    this.progressBroadcastTimers.set(triggerId, timer)
  }

  private clearTriggerProgressCache(triggerId: string): void {
    this.progressSnapshots.delete(triggerId)
    this.pendingProgressBroadcasts.delete(triggerId)
    this.activeTriggersMeta.delete(triggerId)
    this.lastViewerActiveByTrigger.delete(triggerId)
    const timer = this.progressBroadcastTimers.get(triggerId)
    if (timer) {
      clearTimeout(timer)
      this.progressBroadcastTimers.delete(triggerId)
    }
  }

  private createTriggerHelpers(
    trg: TriggerInstanceConfig,
    st: TriggerInstanceStatus
  ): TriggerRuntimeHelpers {
    return {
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
      reportProgress: (snapshot) => {
        const checked = sanitizeTriggerProgressSnapshot(snapshot, {
          triggerId: trg.id,
          providerType: trg.providerType,
        })
        if (!checked.ok) return
        this.progressSnapshots.set(trg.id, checked.data)
        this.scheduleProgressBroadcast(trg.id, trg.routerId, checked.data)
      },
      isViewerActive: () => this.isViewerActiveForRouter(trg.routerId),
    }
  }

  private async startTriggerInstance(trg: TriggerInstanceConfig): Promise<void> {
    const provider = this.triggerRegistry.get(trg.providerType)
    const st = this.ensureTriggerStatus(trg)
    if (!provider) {
      st.status = 'error'
      st.lastError = `未找到 Provider: ${trg.providerType}`
      return
    }
    this.activeTriggersMeta.set(trg.id, trg)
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
        this.createTriggerHelpers(trg, st)
      )
      this.lastViewerActiveByTrigger.set(trg.id, this.isViewerActiveForRouter(trg.routerId))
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
    this.clearTriggerProgressCache(triggerId)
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
      assertRouterOperational: (routerId) => this.assertRouterOperational(routerId),
      getTrigger: (id) => this.store.getTrigger(id),
      disableOnceTrigger: async (id) => {
        await this.toggleTrigger(id, false).catch(() => undefined)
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
        const routerLimits = this.getEffectiveLimitsForRouter(router)
        if (activeCount >= Math.max(1, routerLimits.maxConcurrentRuns)) {
          this.enqueueExternalTurn(router.id, turn, routerLimits.queuePolicy)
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
    const op = await this.assertRouterOperational(payload.routerId ?? target.routerId)
    if (!op.ok) {
      return { ok: true, dropped: true, error: op.message }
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
    const op = await this.assertRouterOperational(routerId)
    if (!op.ok) return
    const router = op.router
    const activeCount = this.activeRunsByRouter.get(routerId)?.size ?? 0
    const routerLimits = this.getEffectiveLimits(router, op.parent)
    if (activeCount >= Math.max(1, routerLimits.maxConcurrentRuns)) return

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
        let prompt: string
        if (hasUntrusted) {
          prompt = `收到 ${unread.length} 条包含不可信外部来源的回执/上报（Mailbox）：\n\n${renderUntrustedMailboxPrompt(unread)}\n\n请审慎基于以上客观信息向用户或后续步骤汇总处理。`
        } else {
          const lines = unread.map((m, idx) => {
            const tabTag = m.tabLabel
              ? ` (${m.tabLabel}${m.tabOrder !== undefined ? `#${m.tabOrder + 1}` : ''})`
              : ''
            const fromTag = m.fromRouterName ? `${m.fromRouterName}(${m.fromId})` : m.fromId
            return `${idx + 1}. [${m.fromKind}:${fromTag}${tabTag}] ${m.summary}\n${m.content}`
          })
          prompt = `收到 ${unread.length} 条子会话/委托回执（Mailbox）：\n\n${lines.join('\n\n')}\n\n请基于以上结果向用户或后续步骤汇总处理。`
        }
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
      if (
        existing &&
        !existing.archived &&
        existing.sessionKind === 'router' &&
        existing.routerId === router.id
      ) {
        return existing
      }
    }
    const buildRouterSessionTarget = (routerCfg: RouterAgentConfig) => {
      const rt = routerCfg.runtime.runtimeId || 'builtin'
      const isAcp = routerCfg.runtime.providerKind === 'acp' || rt !== 'builtin'
      const resolvedRt = isAcp ? (routerCfg.runtime.providerId || rt) : 'builtin'
      return {
        runtimeId: resolvedRt,
        providerKind: isAcp ? ('acp' as const) : ('llm' as const),
        ...(isAcp
          ? { providerId: resolvedRt }
          : routerCfg.runtime.providerId
            ? { providerId: routerCfg.runtime.providerId }
            : {}),
        ...(routerCfg.runtime.modelId ? { modelId: routerCfg.runtime.modelId } : {}),
        ...(routerCfg.runtime.reasoningEffort && routerCfg.runtime.reasoningEffort !== 'default'
          ? { reasoningEffort: routerCfg.runtime.reasoningEffort }
          : {}),
      }
    }
    if (router.sessionStrategy === 'persistent') {
      if (router.persistentSessionId) {
        const existing = await this.ownerCtx.agent.getSession(router.persistentSessionId)
        if (existing && !existing.archived) return existing
      }
      const created = await this.ownerCtx.agent.createSession({
        title: router.name,
        ...buildRouterSessionTarget(router),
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
        ...buildRouterSessionTarget(router),
        sessionKind: 'router',
        routerId: router.id,
      })
      this.correlationSessionMap.set(key, created.id)
      return created
    }
    return this.ownerCtx.agent.createSession({
      title: opts?.title || `${router.name} · 触发`,
      ...buildRouterSessionTarget(router),
      sessionKind: 'router',
      routerId: router.id,
    })
  }

  private async resolveRouterExecutionTarget(
    router: RouterAgentConfig,
    isSearchEntry: boolean,
    req?: AgentSendMessageRequest,
    opts?: {
      allowRequestTargetOverride?: boolean
      session?: AgentSessionDetail | null
      visitedIds?: Set<string>
    }
  ): Promise<{
    runtimeId: string
    providerId?: string
    model?: string
    reasoningEffort?: string
    modeId?: string
    routerTargetOverridden?: boolean
  }> {
    const normalizeEffort = (v?: string) => (typeof v === 'string' && v !== 'default' ? v : undefined)
    const preserveExplicitEffort = (v?: string) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
    const reqMode = req?.modeId?.trim() || undefined
    const ses = opts?.session

    // 0) 路由会话内用户显式在输入框切换了运行目标
    if (opts?.allowRequestTargetOverride && req?.runtimeId) {
      if (req.runtimeId !== 'builtin') {
        const sameAcpRuntime = Boolean(
          ses &&
            (ses.providerKind === 'acp' || (Boolean(ses.runtimeId) && ses.runtimeId !== 'builtin')) &&
            (ses.providerKind === 'acp' && ses.providerId ? ses.providerId : ses.runtimeId) === req.runtimeId
        )
        const nextEffort =
          req.reasoningEffort !== undefined
            ? preserveExplicitEffort(req.reasoningEffort)
            : sameAcpRuntime
              ? normalizeEffort(ses?.reasoningEffort)
              : undefined
        const nextMode = reqMode || (sameAcpRuntime ? ses?.modeId?.trim() || undefined : undefined)
        return {
          runtimeId: req.runtimeId,
          model: req.model?.trim() || undefined,
          reasoningEffort: nextEffort,
          ...(nextMode ? { modeId: nextMode } : {}),
          routerTargetOverridden: true,
        }
      }
      if (req.providerId) {
        const sameLlmProvider = Boolean(
          ses &&
            ses.runtimeId === 'builtin' &&
            ses.providerKind !== 'acp' &&
            ses.providerId === req.providerId
        )
        const nextEffort =
          req.reasoningEffort !== undefined
            ? preserveExplicitEffort(req.reasoningEffort)
            : sameLlmProvider
              ? normalizeEffort(ses?.reasoningEffort)
              : undefined
        return {
          runtimeId: 'builtin',
          providerId: req.providerId,
          model: req.model?.trim() || undefined,
          reasoningEffort: nextEffort,
          routerTargetOverridden: true,
        }
      }
    }

    // 0.5) 路由会话已持久化用户显式切换的运行目标（直到设置页更新路由配置时重置）
    if (ses?.routerTargetOverridden) {
      const isSesAcp =
        ses.providerKind === 'acp' || (Boolean(ses.runtimeId) && ses.runtimeId !== 'builtin')
      if (isSesAcp) {
        const rtId =
          ses.providerKind === 'acp' && ses.providerId ? ses.providerId : ses.runtimeId
        const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
        const extCfg = cfg?.externalRuntimes?.[rtId]
        const isEnabled = extCfg
          ? extCfg.enabled !== false
          : (await this.ownerCtx.agent.listRuntimes().catch(() => [])).some((r) => r.id === rtId)
        if (rtId && rtId !== 'builtin' && isEnabled) {
          const nextMode = reqMode || ses.modeId?.trim() || undefined
          return {
            runtimeId: rtId,
            model: ses.modelId?.trim() || undefined,
            reasoningEffort:
              req?.reasoningEffort !== undefined
                ? preserveExplicitEffort(req.reasoningEffort)
                : normalizeEffort(ses.reasoningEffort),
            ...(nextMode ? { modeId: nextMode } : {}),
            routerTargetOverridden: true,
          }
        }
      } else if (ses.providerId) {
        const matchedLlm = this.ownerCtx
          .get('llm')
          ?.listProviders()
          .find((p) => p.id === ses.providerId && p.enabled !== false)
        if (matchedLlm) {
          return {
            runtimeId: 'builtin',
            providerId: ses.providerId,
            model: ses.modelId?.trim() || matchedLlm.model || undefined,
            reasoningEffort:
              req?.reasoningEffort !== undefined
                ? preserveExplicitEffort(req.reasoningEffort)
                : normalizeEffort(ses.reasoningEffort),
            routerTargetOverridden: true,
          }
        }
      }
    }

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
        ...(reqMode ? { modeId: reqMode } : {}),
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

    // 3) 继承模式：子路由默认递归继承父路由运行时；搜索入口/默认搜索路由继承 searchAgent
    if (router.parentRouterId && isInheritingRuntimeConfig(router.runtime)) {
      const visited = opts?.visitedIds ?? new Set<string>()
      if (!visited.has(router.parentRouterId)) {
        visited.add(router.id)
        const parent = await this.store.getRouter(router.parentRouterId)
        if (parent) {
          return this.resolveRouterExecutionTarget(
            parent,
            parent.id === DEFAULT_SEARCH_ROUTER_ID,
            req,
            { allowRequestTargetOverride: false, session: null, visitedIds: visited }
          )
        }
      }
    }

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
            ...(reqMode ? { modeId: reqMode } : {}),
          }
        }
      }
    }

    // 4) 兜底：优先选择已启用的全局活跃/可用 LLM 提供商
    const llm = this.ownerCtx.get('llm')
    if (llm) {
      const active = llm.getActiveProvider()
      if (active && active.enabled !== false) {
        return {
          runtimeId: 'builtin',
          providerId: active.id,
          model: req?.model || active.model || undefined,
          reasoningEffort: normalizeEffort(req?.reasoningEffort),
        }
      }
      const firstEnabled = llm
        .listProviders()
        .find((p) => p.enabled !== false)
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
    isSearchEntry = false,
    allowRequestTargetOverride = false
  ): Promise<AgentSendMessageResult> {
    if (this.disposed || !this.isRouterEffectivelyEnabledSync(router.id)) {
      throw new Error('ROUTER_ARCHIVING: 路由不可用或正在归档')
    }
    const session = await this.resolveRouterSession(router, {
      preferredSessionId: turn.sessionId,
      correlationId: turn.correlationId,
      title: turn.trigger ? `${router.name} · ${turn.trigger.name}` : undefined,
    })

    // P0-1 / P1-1：先预生成 runId 并占住 activeRunsByRouter，再进入首轮蒸馏屏障与 sendMessage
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
      const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
      const policy = router.memoryPolicy
      let effectiveSystemPrompt = router.systemPrompt
      if (cfg?.memoryEnabled && policy?.enabled && policy.injectOnNewSession) {
        let snapshot = session.injectedMemorySnapshot
        if (snapshot === undefined) {
          let inFlight = this.pendingMemorySnapshots.get(session.id)
          if (!inFlight) {
            inFlight = (async () => {
              await this.memoryDistiller.waitForRouterReady(
                router.id,
                this.distillBarrierTimeoutMs
              )
              const refreshed = await this.ownerCtx.agent.getSession(session.id).catch(() => null)
              if (refreshed?.injectedMemorySnapshot !== undefined) {
                return refreshed.injectedMemorySnapshot
              }
              const maxLines = Math.min(
                MAX_MEMORY_LINES,
                Math.max(1, Math.floor(policy.maxLines ?? MAX_MEMORY_LINES))
              )
              const mems = await this.ownerCtx.agent.listMemories().catch(() => [])
              const lines = mems
                .map((m) => normalizeMemoryLine(m.text))
                .filter(Boolean)
                .slice(0, maxLines)
              const nextSnap: AgentSessionMemorySnapshot = {
                lines,
                maxLines,
                injectedAt: Date.now(),
              }
              await this.ownerCtx.agent
                .updateSessionMemoryMeta(session.id, { injectedMemorySnapshot: nextSnap })
                .catch(() => false)
              return nextSnap
            })()
            this.pendingMemorySnapshots.set(session.id, inFlight)
            void inFlight.finally(() => {
              if (this.pendingMemorySnapshots.get(session.id) === inFlight) {
                this.pendingMemorySnapshots.delete(session.id)
              }
            })
          }
          snapshot = await inFlight
        }
        const memBlock = formatInjectedMemoryBlock(snapshot.lines, snapshot.maxLines)
        if (memBlock) {
          effectiveSystemPrompt = effectiveSystemPrompt
            ? `${effectiveSystemPrompt}\n\n${memBlock}`
            : memBlock
        }
      }
      if (this.disposed || !this.activeRunMeta.has(preRunId)) {
        throw new Error('Router run aborted')
      }
      const target = await this.resolveRouterExecutionTarget(router, isSearchEntry, rawReq, {
        allowRequestTargetOverride,
        session,
      })
      const defaultTp =
        router.id === DEFAULT_SEARCH_ROUTER_ID
          ? DEFAULT_SEARCH_ROUTER_TOOL_POLICY
          : DEFAULT_ROUTER_TOOL_POLICY
      const toolPolicy =
        router.toolPolicy?.allow?.length > 0 ? router.toolPolicy : defaultTp
      const parentRouter = router.parentRouterId
        ? await this.store.getRouter(router.parentRouterId)
        : null
      const globalPolicy = cfg?.approvalPolicy ?? 'balanced'
      const effectiveApprovalPolicy = parentRouter
        ? stricterApprovalPolicy(
            parentRouter.approvalPolicy ?? globalPolicy,
            router.approvalPolicy ?? globalPolicy
          )
        : router.approvalPolicy
      const effectiveLimits = this.getEffectiveLimits(router, parentRouter)
      const allowedTools = this.getAllowedToolsForRouter(router, cfg, target.runtimeId)
      const skillsPromptBlock = this.skillRegistry.formatPromptBlock(router, allowedTools)
      if (skillsPromptBlock) {
        effectiveSystemPrompt = effectiveSystemPrompt
          ? `${effectiveSystemPrompt}\n\n${skillsPromptBlock}`
          : skillsPromptBlock
      }
      if (!router.parentRouterId) {
        const allChildren = await this.store.listChildRouters(router.id, {
          includeArchived: true,
        })
        const activeChildren = allChildren.filter((c) => !c.archived)
        const archivedCount = allChildren.length - activeChildren.length
        if (activeChildren.length > 0 || archivedCount > 0) {
          const lines = activeChildren.map((c) => {
            const brief = c.statusBrief?.text
              ? ` | 简要情况: ${escapePromptXmlAttr(c.statusBrief.text)}`
              : ''
            return `- routerId="${escapePromptXmlAttr(c.id)}" | 名称: ${escapePromptXmlAttr(c.name)} | enabled: ${c.enabled}${brief}`
          })
          const block = [
            '<managed_subrouters>',
            `当前受控子路由（活跃 ${activeChildren.length} 个，已归档 ${archivedCount} 个）：`,
            ...(lines.length > 0 ? lines : ['- （暂无活跃子路由）']),
            '提示：可调用 router.subrouter.* 管理子路由（删除请使用 router.subrouter.archive 软归档保留历史），派发任务请调用 router.comm.delegate_router。',
            '</managed_subrouters>',
          ].join('\n')
          effectiveSystemPrompt = effectiveSystemPrompt
            ? `${effectiveSystemPrompt}\n\n${block}`
            : block
        }
      } else if (parentRouter) {
        const parentBlock = [
          '<parent_router_context>',
          `你当前是受控子路由（parentRouterId="${escapePromptXmlAttr(parentRouter.id)}"，父路由名称: "${escapePromptXmlAttr(parentRouter.name)}"）。`,
          '- 禁止尝试创建下一级子路由；',
          '- 请使用 router.parent.report（非阻塞上报进度/阻塞/结果）或 router.parent.ask（向父路由请示决策）与父路由协同；',
          '- 可使用 router.status.set 更新自身简要情况行，便于用户与父路由快速了解进展。',
          '</parent_router_context>',
        ].join('\n')
        effectiveSystemPrompt = effectiveSystemPrompt
          ? `${effectiveSystemPrompt}\n\n${parentBlock}`
          : parentBlock
      }
      const enabledSubagents = (cfg?.agents?.subagents ?? []).filter((s) => s.enabled !== false)
      if (enabledSubagents.length > 0) {
        const lines = enabledSubagents.map(
          (s) =>
            `- subagentId="${s.id}" | 名称: ${s.name} | 提供商: ${s.providerKind}:${s.providerId} | 模型: ${s.modelId || 'default'} | 思考强度: ${s.reasoningEffort || 'default'} | 用途: ${s.description || '通用任务'}`
        )
        const subagentBlock = [
          '<available_subagents>',
          '创建子智能体会话（router.session.create）时，必须且只能从以下已启用的子智能体中选择并传入 subagentId：',
          ...lines,
          '</available_subagents>',
        ].join('\n')
        effectiveSystemPrompt = effectiveSystemPrompt
          ? `${effectiveSystemPrompt}\n\n${subagentBlock}`
          : subagentBlock
      }
      let turnSystemHint: string | undefined
      if (turn.trustLevel === 'trusted-user') {
        const invoked = this.skillRegistry.resolveDirectInvocation(turn.prompt, router, allowedTools)
        if (invoked) {
          turnSystemHint = formatInvokedSkillBlock(invoked.skill)
          effectiveSystemPrompt = effectiveSystemPrompt
            ? `${effectiveSystemPrompt}\n\n${turnSystemHint}`
            : turnSystemHint
        }
      }
      if (
        this.disposed ||
        !this.activeRunMeta.has(preRunId) ||
        !this.isRouterEffectivelyEnabledSync(router.id)
      ) {
        throw new Error('ROUTER_ARCHIVING: 路由已停用或正在归档，已中止启动新回合')
      }

      sendRes = await this.ownerCtx.agent.sendMessage({
        runId: preRunId,
        sessionId: session.id,
        prompt: turn.prompt,
        runtimeId: target.runtimeId,
        providerId: target.providerId,
        model: target.model,
        reasoningEffort: target.reasoningEffort,
        ...(target.modeId ? { modeId: target.modeId } : {}),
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
          isSubrouter: Boolean(router.parentRouterId),
          ...(parentRouter ? { parentRouterId: parentRouter.id, parentToolPolicy: parentRouter.toolPolicy } : {}),
          useLiveToolPolicy: true,
          systemPrompt: effectiveSystemPrompt,
          ...(turnSystemHint ? { turnSystemHint } : {}),
          toolPolicy,
          skillsEnabled: router.skillPolicy?.enabled !== false,
          maxSteps: Math.max(
            1,
            effectiveLimits?.maxStepsPerRun ?? DEFAULT_ROUTER_LIMITS.maxStepsPerRun
          ),
          approvalPolicy: effectiveApprovalPolicy,
          trustLevel: turn.trustLevel,
          traceId: turn.traceId,
          correlationId: turn.correlationId,
          depth: turn.depth,
          visitedRouterIds: turn.visitedRouterIds,
          ...(target.routerTargetOverridden ? { routerTargetOverridden: true } : {}),
        },
      })
    } catch (err) {
      this.activeRunMeta.delete(preRunId)
      routerRunSet.delete(preRunId)
      if (routerRunSet.size === 0) this.activeRunsByRouter.delete(router.id)
      if (!this.disposed) {
        void this.drainRouterQueue(router.id)
      }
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
    const op = await this.assertRouterOperational(routerId)
    if (!op.ok) {
      throw new Error(`${op.code}: ${op.message}`)
    }
    const router = op.router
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
    const op = await this.assertRouterOperational(routerId)
    if (!op.ok) {
      throw new Error(`${op.code}: ${op.message}`)
    }
    const router = op.router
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
      router.id === DEFAULT_SEARCH_ROUTER_ID,
      true
    )
  }

  async dispatchFromNotification(
    routerId: string,
    input: {
      prompt: string
      notificationId?: string
      trustLevel?: RouterTrustLevel
      title?: string
      actionLabel?: string
    }
  ): Promise<{ sessionId: string; runId?: string; queued?: boolean }> {
    await this.readyPromise
    const op = await this.assertRouterOperational(routerId)
    if (!op.ok) {
      throw new Error(`${op.code}: ${op.message}`)
    }
    const router = op.router
    const trustLevel: RouterTrustLevel = input.trustLevel ?? 'trusted-user'
    const isUntrusted = trustLevel === 'untrusted-trigger'
    const effectivePrompt = isUntrusted
      ? renderUntrustedNotificationActionPrompt({
          notificationId: input.notificationId,
          title: input.title,
          actionLabel: input.actionLabel,
          prompt: input.prompt,
        })
      : input.prompt
    const turn: QueuedTriggerTurn = {
      routerId: router.id,
      prompt: effectivePrompt,
      provenance: {
        senderKind: isUntrusted ? 'trigger' : 'user',
        senderId: input.notificationId ? `notification:${input.notificationId}` : 'notification-action',
        senderLabel: isUntrusted
          ? input.actionLabel
            ? `触发器通知动作 · ${input.actionLabel}`
            : '触发器通知动作'
          : input.actionLabel || '桌面通知快捷动作',
      },
      trustLevel,
      traceId: makeId('trc'),
      depth: 0,
      visitedRouterIds: [router.id],
    }
    const activeCount = this.activeRunsByRouter.get(router.id)?.size ?? 0
    const routerLimits = this.getEffectiveLimitsForRouter(router)
    if (activeCount >= Math.max(1, routerLimits.maxConcurrentRuns)) {
      const session = await this.resolveRouterSession(router)
      turn.sessionId = session.id
      this.enqueueExternalTurn(router.id, turn, 'queue')
      void this.drainRouterQueue(router.id)
      return { sessionId: session.id, queued: true }
    }
    const started = await this.executeRouterTurn(router, turn)
    return { sessionId: started.sessionId, runId: started.runId }
  }

  async executeCommand(req: RouterExecuteCommandRequest): Promise<RouterExecuteCommandResult> {
    await this.readyPromise
    if (!req || typeof req !== 'object') {
      return { ok: false, command: '', message: '无效的指令请求参数' }
    }
    const rawCommand = typeof req.command === 'string' ? req.command.trim() : ''
    const cmdName = rawCommand.replace(/^\/+/, '').toLowerCase()
    if (!cmdName) {
      return { ok: false, command: '', message: '指令名称不能为空' }
    }
    const op = await this.assertRouterOperational(req.routerId)
    if (!op.ok) {
      throw new Error(`${op.code}: ${op.message}`)
    }
    const router = op.router
    if (cmdName !== 'new' && cmdName !== 'clear' && cmdName !== 'compact') {
      return {
        ok: false,
        command: cmdName,
        ...(req.arg !== undefined ? { arg: req.arg } : {}),
        message: `未知路由指令: /${cmdName}`,
      }
    }

    // 服务端权威解析归属本路由且未归档的会话：优先尊重显式传入的合法活跃会话，再回退 persistentSessionId
    const toArchive = new Set<string>()
    let canonicalPreviousSessionId: string | undefined
    if (req.previousSessionId) {
      const prev = await this.ownerCtx.agent.getSession(req.previousSessionId).catch(() => null)
      if (prev && !prev.archived && prev.sessionKind === 'router' && prev.routerId === router.id) {
        toArchive.add(prev.id)
        canonicalPreviousSessionId = prev.id
      }
    }
    if (router.sessionStrategy === 'persistent' && router.persistentSessionId) {
      const pSes = await this.ownerCtx.agent.getSession(router.persistentSessionId).catch(() => null)
      if (pSes && !pSes.archived && pSes.sessionKind === 'router' && pSes.routerId === router.id) {
        toArchive.add(pSes.id)
        if (!canonicalPreviousSessionId) canonicalPreviousSessionId = pSes.id
      }
    }

    const invocation: RouterCommandInvocation = {
      command: cmdName,
      rawCommand,
      ...(req.arg !== undefined ? { arg: req.arg } : {}),
      source: req.source ?? 'rpc',
      routerId: router.id,
      ...(canonicalPreviousSessionId ? { previousSessionId: canonicalPreviousSessionId } : {}),
      ts: Date.now(),
    }

    const before = await this.hookEngine.runHooks('router:before-command', {
      router,
      command: invocation,
    })
    if (before.blocked || before.dropped) {
      return {
        ok: false,
        command: cmdName,
        arg: before.command?.arg ?? invocation.arg,
        blocked: before.blocked,
        dropped: before.dropped,
        message: '指令已被路由 Hook 拦截',
      }
    }
    const activeInvocation = before.command ?? invocation

    if (cmdName === 'new' || cmdName === 'clear') {
      for (const prevId of toArchive) {
        const runStatus = this.ownerCtx.agent.getSessionRunStatus(prevId)
        if (runStatus.activeRunId) {
          await this.ownerCtx.agent.cancelRun(runStatus.activeRunId).catch(() => undefined)
        }
        const queued = this.ownerCtx.agent.listSessionQueue(prevId)
        for (const q of queued) {
          await this.ownerCtx.agent.cancelQueuedMessage(prevId, q.runId).catch(() => undefined)
        }
      }

      const target = await this.resolveRouterExecutionTarget(
        router,
        router.id === DEFAULT_SEARCH_ROUTER_ID
      )
      const isAcpTarget = target.runtimeId !== 'builtin'
      const created = await this.ownerCtx.agent.createSession({
        title: router.name,
        runtimeId: target.runtimeId || 'builtin',
        providerKind: isAcpTarget ? 'acp' : 'llm',
        ...(isAcpTarget
          ? { providerId: target.runtimeId }
          : target.providerId
            ? { providerId: target.providerId }
            : {}),
        ...(target.model ? { modelId: target.model } : {}),
        ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
        sessionKind: 'router',
        routerId: router.id,
      })
      if (router.sessionStrategy === 'persistent') {
        await this.store.updateRouter(router.id, { persistentSessionId: created.id })
      }
      const archivedSessionIds: string[] = []
      for (const prevId of toArchive) {
        if (prevId !== created.id) {
          await this.ownerCtx.agent.archiveSession(prevId, true)
          archivedSessionIds.push(prevId)
        }
      }

      const finalInvocation: RouterCommandInvocation = {
        ...activeInvocation,
        nextSessionId: created.id,
      }
      await this.hookEngine.runHooks('router:after-command', {
        router,
        command: finalInvocation,
      })
      this.broadcastUpdated()
      return {
        ok: true,
        command: cmdName,
        arg: finalInvocation.arg,
        session: created,
        archivedSessionIds,
      }
    }

    if (cmdName === 'compact') {
      if (!canonicalPreviousSessionId) {
        return {
          ok: false,
          command: cmdName,
          arg: activeInvocation.arg,
          message: '当前路由暂无可压缩的活跃会话',
        }
      }
      const compactRes = await this.ownerCtx.agent.compactSession(canonicalPreviousSessionId)
      const finalInvocation: RouterCommandInvocation = {
        ...activeInvocation,
        nextSessionId: canonicalPreviousSessionId,
      }
      await this.hookEngine.runHooks('router:after-command', {
        router,
        command: finalInvocation,
      })
      return {
        ok: compactRes.ok,
        command: cmdName,
        arg: finalInvocation.arg,
        summarizedCount: compactRes.summarizedCount,
        message: compactRes.message,
      }
    }

    return {
      ok: false,
      command: cmdName,
      arg: activeInvocation.arg,
      message: `未知路由指令: /${cmdName}`,
    }
  }

  async resetRouterSession(
    routerId: string,
    opts?: { previousSessionId?: string; command?: 'new' | 'clear'; source?: RouterCommandSource }
  ): Promise<AgentSessionDetail> {
    const res = await this.executeCommand({
      routerId,
      command: opts?.command ?? 'new',
      source: opts?.source ?? 'rpc',
      previousSessionId: opts?.previousSessionId,
    })
    if (res.blocked || res.dropped || !res.session) {
      throw new Error(`ROUTER_COMMAND_BLOCKED: ${res.message || '指令已被路由 Hook 拦截'}`)
    }
    return res.session
  }

  async restoreRouterSession(sessionId: string): Promise<AgentSessionDetail | null> {
    await this.readyPromise
    const target = await this.ownerCtx.agent.getSession(sessionId)
    if (!target || target.sessionKind !== 'router' || !target.routerId) {
      return null
    }
    const router = await this.store.getRouter(target.routerId)
    if (!router) return null
    if (router.archived) {
      throw new Error(`SUBROUTER_ARCHIVED: 子路由「${router.name}」已归档，禁止修改会话指针`)
    }
    const displacedId =
      router.sessionStrategy === 'persistent' &&
      router.persistentSessionId &&
      router.persistentSessionId !== target.id
        ? router.persistentSessionId
        : undefined
    await this.ownerCtx.agent.archiveSession(target.id, false)
    if (router.sessionStrategy === 'persistent') {
      await this.store.updateRouter(router.id, { persistentSessionId: target.id })
      if (displacedId) {
        const displaced = await this.ownerCtx.agent.getSession(displacedId)
        if (displaced && !displaced.archived) {
          if (displaced.messages.length === 0) {
            await this.ownerCtx.agent.deleteSession(displacedId)
          } else {
            await this.ownerCtx.agent.archiveSession(displacedId, true)
          }
        }
      }
    }
    this.broadcastUpdated()
    return this.ownerCtx.agent.getSession(target.id)
  }

  reportFromWorker(input: {
    sessionId: string
    routerId?: string
    correlationId?: string
    traceId?: string
    trustLevel?: RouterTrustLevel
    kind?: 'progress' | 'blocker' | 'question' | 'result'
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
    const byId = new Map(routers.map((r) => [r.id, r]))
    const agentSvc = this.ownerCtx.get('agent')
    const agentStatus = agentSvc?.getStatus()
    const sessions = agentSvc ? await agentSvc.listSessions().catch(() => []) : []
    const activeBySession = new Map((agentStatus?.activeRuns ?? []).map((r) => [r.sessionId, r]))
    const latestSessionByRouter = new Map<string, AgentSessionMeta>()
    for (const s of sessions) {
      if (s.sessionKind !== 'router' || !s.routerId) continue
      const prev = latestSessionByRouter.get(s.routerId)
      if (!prev || s.updatedAt > prev.updatedAt) {
        latestSessionByRouter.set(s.routerId, s)
      }
    }

    let activeRunCount = 0
    let queuedEventCount = 0
    const routerRows: RouterStatusSummary['routers'] = []
    for (const r of routers) {
      const parent = r.parentRouterId ? byId.get(r.parentRouterId) : undefined
      const effectiveEnabled =
        !this.archivingRouterIds.has(r.id) &&
        !(r.parentRouterId && this.archivingRouterIds.has(r.parentRouterId)) &&
        isRouterEffectivelyEnabled(r, parent)
      const children = routers.filter((c) => c.parentRouterId === r.id)
      const activeChildren = children.filter((c) => !c.archived)
      const archivedChildren = children.filter((c) => Boolean(c.archived))
      const activeChildRouterCount = activeChildren.filter(
        (c) => (this.activeRunsByRouter.get(c.id)?.size ?? 0) > 0
      ).length

      const ar = this.activeRunsByRouter.get(r.id)?.size ?? 0
      const qc = this.externalTriggerQueues.get(r.id)?.length ?? 0
      const mb = await this.store.countUnreadMailbox(r.id)
      let waitingApprovalCount = 0
      let hasError = false
      let selfRunStatus: RouterStatusSummary['routers'][number]['selfRunStatus'] = 'idle'
      for (const s of sessions) {
        if (s.sessionKind === 'router' && s.routerId === r.id) {
          const run = activeBySession.get(s.id)
          if (run?.status === 'waiting-approval') {
            waitingApprovalCount += 1
            selfRunStatus = 'waiting-approval'
          } else if (run?.status === 'running' && selfRunStatus === 'idle') {
            selfRunStatus = 'running'
          } else if (run?.status === 'error') {
            hasError = true
            if (selfRunStatus === 'idle') selfRunStatus = 'error'
          }
        }
      }
      if (selfRunStatus === 'idle' && ar > 0) selfRunStatus = 'running'
      if (selfRunStatus === 'idle' && qc > 0) selfRunStatus = 'queued'
      for (const t of triggers) {
        if (t.routerId === r.id && this.ensureTriggerStatus(t).status === 'error') {
          hasError = true
        }
      }
      const latestSes =
        (r.persistentSessionId ? sessions.find((s) => s.id === r.persistentSessionId) : undefined) ??
        latestSessionByRouter.get(r.id)

      activeRunCount += ar
      queuedEventCount += qc
      routerRows.push({
        id: r.id,
        name: r.name,
        enabled: r.enabled,
        activeRuns: ar,
        queuedCount: qc,
        unreadMailboxCount: mb,
        ...(r.parentRouterId ? { parentRouterId: r.parentRouterId } : {}),
        ...(r.archived ? { archived: true } : {}),
        ...(r.archivedAt !== undefined ? { archivedAt: r.archivedAt } : {}),
        effectiveEnabled,
        childRouterCount: activeChildren.length,
        archivedChildRouterCount: archivedChildren.length,
        activeChildRouterCount,
        selfRunStatus,
        waitingApprovalCount,
        hasError,
        ...(r.statusBrief ? { statusBrief: r.statusBrief } : {}),
        ...(formatSessionPreview(latestSes, r.name)
          ? { lastSessionPreview: formatSessionPreview(latestSes, r.name) }
          : {}),
      })
    }
    const triggerStatuses = triggers.map((t) => ({ ...this.ensureTriggerStatus(t) }))
    return {
      routerCount: routers.length,
      enabledRouterCount: routerRows.filter((r) => r.effectiveEnabled).length,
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

  // ---- Viewer Lease, Aggregation, Progress & Hook APIs ----

  setViewerActive(active: boolean, routerId?: string): { ok: true; expiresAt?: number } {
    if (!active) {
      this.clearViewerActiveLease()
      return { ok: true }
    }
    const TTL_MS = 90_000
    const expiresAt = Date.now() + TTL_MS
    if (this.viewerActiveLease?.timer) {
      clearTimeout(this.viewerActiveLease.timer)
    }
    const timer = setTimeout(() => {
      if (this.viewerActiveLease && Date.now() >= this.viewerActiveLease.expiresAt) {
        this.clearViewerActiveLease()
      }
    }, TTL_MS)
    timer.unref?.()
    this.viewerActiveLease = { routerId, expiresAt, timer }
    this.notifyProvidersViewerActiveChange()
    return { ok: true, expiresAt }
  }

  private getAllowedToolsForRouter(
    router: RouterAgentConfig,
    cfg: AgentConfig | null,
    runtimeId?: string
  ): AgentToolSummary[] {
    const defaultTp =
      router.id === DEFAULT_SEARCH_ROUTER_ID
        ? DEFAULT_SEARCH_ROUTER_TOOL_POLICY
        : DEFAULT_ROUTER_TOOL_POLICY
    const toolPolicy =
      router.toolPolicy?.allow?.length > 0 ? router.toolPolicy : defaultTp
    const isSubrouter = Boolean(router.parentRouterId)
    const parentToolPolicy = isSubrouter
      ? this.store.getParentToolPolicySync(router.id)
      : undefined
    return this.ownerCtx.agent.listTools().filter((tool) =>
      isRouterToolSummaryAllowed(tool, {
        toolPolicy,
        isSubrouter,
        parentToolPolicy,
        skillsEnabled: router.skillPolicy?.enabled !== false,
        toolsConfig: cfg?.tools,
        runtimeId,
      })
    )
  }

  private async countEnabledSkillsForRouter(router: RouterAgentConfig): Promise<number> {
    const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
    const target = await this.resolveRouterExecutionTarget(
      router,
      router.id === DEFAULT_SEARCH_ROUTER_ID
    )
    const allowedTools = this.getAllowedToolsForRouter(router, cfg, target.runtimeId)
    return this.skillRegistry.listSkillsForRouter(router, allowedTools, {
      includeDisabled: false,
    }).length
  }

  async listSkills(
    routerId?: string,
    opts?: RouterSkillListOptions
  ): Promise<RouterSkillMeta[]> {
    await this.readyPromise
    const draftOverride = opts?.draftOverride
    if (!routerId && !draftOverride) {
      return this.skillRegistry.listAllSkills({ query: opts?.query, tag: opts?.tag })
    }
    const baseRouter = routerId ? await this.store.getRouter(routerId) : null
    if (!baseRouter && !draftOverride) return []

    const now = Date.now()
    const base: RouterAgentConfig = baseRouter ?? {
      id: routerId || '__draft__',
      name: '草稿路由',
      enabled: true,
      priority: 50,
      runtime: { runtimeId: 'builtin' },
      systemPrompt: '',
      sessionStrategy: 'persistent',
      scope: { mode: 'explicit' },
      toolPolicy: { ...DEFAULT_ROUTER_TOOL_POLICY, allow: [...DEFAULT_ROUTER_TOOL_POLICY.allow] },
      skillPolicy: { ...DEFAULT_ROUTER_SKILL_POLICY },
      limits: { ...DEFAULT_ROUTER_LIMITS },
      createdAt: now,
      updatedAt: now,
    }
    const effectiveRouter: RouterAgentConfig = draftOverride
      ? {
          ...base,
          toolPolicy: draftOverride.toolPolicy
            ? {
                ...base.toolPolicy,
                ...draftOverride.toolPolicy,
                allow:
                  Array.isArray(draftOverride.toolPolicy.allow) &&
                  draftOverride.toolPolicy.allow.length > 0
                    ? [...draftOverride.toolPolicy.allow]
                    : [...DEFAULT_ROUTER_TOOL_POLICY.allow],
              }
            : base.toolPolicy,
          skillPolicy: draftOverride.skillPolicy
            ? {
                ...DEFAULT_ROUTER_SKILL_POLICY,
                ...base.skillPolicy,
                ...draftOverride.skillPolicy,
              }
            : base.skillPolicy,
        }
      : base

    const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
    const effectiveRuntimeId = draftOverride?.runtimeId
      ? draftOverride.runtimeId
      : (await this.resolveRouterExecutionTarget(
          effectiveRouter,
          effectiveRouter.id === DEFAULT_SEARCH_ROUTER_ID
        )).runtimeId
    const allowedTools = this.getAllowedToolsForRouter(effectiveRouter, cfg, effectiveRuntimeId)
    return this.skillRegistry.listSkillsForRouter(effectiveRouter, allowedTools, {
      includeDisabled: opts?.includeDisabled,
      query: opts?.query,
      tag: opts?.tag,
    })
  }

  async readSkill(
    skillId: string,
    routerId?: string
  ): Promise<{ ok: true; skill: RouterSkillDetail } | { ok: false; code: string; message: string }> {
    await this.readyPromise
    const targetRouterId = routerId || DEFAULT_SEARCH_ROUTER_ID
    const router = await this.store.getRouter(targetRouterId)
    if (!router) {
      return { ok: false, code: 'ROUTER_NOT_FOUND', message: `未找到路由 ${targetRouterId}` }
    }
    const cfg = await this.ownerCtx.agent.getConfig().catch(() => null)
    const target = await this.resolveRouterExecutionTarget(
      router,
      router.id === DEFAULT_SEARCH_ROUTER_ID
    )
    const allowedTools = this.getAllowedToolsForRouter(router, cfg, target.runtimeId)
    return this.skillRegistry.readSkillForRouter(skillId, router, allowedTools)
  }

  async reloadSkills(): Promise<{ count: number; userCount: number }> {
    await this.readyPromise
    const res = await this.skillRegistry.reload()
    this.broadcastUpdated()
    return res
  }

  private buildBuiltinPipelineSummary(
    router: RouterAgentConfig,
    enabledSkillCount?: number
  ): RouterBuiltinPipelineSummary {
    const effectiveLimits = this.getEffectiveLimitsForRouter(router)
    return {
      maxTriggersPerMinute: effectiveLimits.maxTriggersPerMinute,
      maxConcurrentRuns: effectiveLimits.maxConcurrentRuns,
      queuePolicy: effectiveLimits.queuePolicy,
      maxDelegationDepth: effectiveLimits.maxDelegationDepth,
      approvalPolicy: router.approvalPolicy ?? 'balanced',
      untrustedTaintClamped: true,
      scopeMode: router.scope.mode,
      ...(enabledSkillCount !== undefined ? { enabledSkillCount } : {}),
    }
  }

  private collectMatchingPluginDetailViews(
    providerType: string
  ): RouterViewerPluginDetailViewMatch[] {
    const out: RouterViewerPluginDetailViewMatch[] = []
    for (const plugin of this.ownerCtx.sandboxHost.listPlugins()) {
      if (!plugin.enabled || plugin.status === 'error' || plugin.status === 'circuit-broken') {
        continue
      }
      for (const view of plugin.manifest.routerDetailViews ?? []) {
        if (view.target !== 'trigger') continue
        if (
          view.providerTypes &&
          view.providerTypes.length > 0 &&
          !view.providerTypes.includes(providerType)
        ) {
          continue
        }
        out.push({
          pluginId: plugin.manifest.id,
          pluginName: plugin.manifest.name,
          viewId: view.id,
          title: view.title,
          target: view.target,
          providerTypes: view.providerTypes ? [...view.providerTypes] : undefined,
          defaultHeightDip: view.defaultHeightDip,
          bundleNonce: plugin.bundleNonce,
        })
      }
    }
    return out
  }

  private async buildViewerRouterSummary(
    router: RouterAgentConfig,
    sharedCtx: {
      routers: RouterAgentConfig[]
      byId: Map<string, RouterAgentConfig>
      triggers: TriggerInstanceConfig[]
      workspaces: Awaited<ReturnType<Context['agent']['listWorkspaces']>>
      sessions: AgentSessionMeta[]
      activeBySession: Map<string, ReturnType<Context['agent']['getStatus']>['activeRuns'][number]>
    }
  ): Promise<RouterViewerRouterSummary> {
    const parent = router.parentRouterId ? sharedCtx.byId.get(router.parentRouterId) : undefined
    const effectiveEnabled =
      !this.archivingRouterIds.has(router.id) &&
      !(router.parentRouterId && this.archivingRouterIds.has(router.parentRouterId)) &&
      isRouterEffectivelyEnabled(router, parent)
    const children = sharedCtx.routers.filter((c) => c.parentRouterId === router.id)
    const activeChildren = children.filter((c) => !c.archived)
    const archivedChildren = children.filter((c) => Boolean(c.archived))
    const activeChildRouterCount = activeChildren.filter(
      (c) => (this.activeRunsByRouter.get(c.id)?.size ?? 0) > 0
    ).length
    const scopedWs: typeof sharedCtx.workspaces = []
    for (const ws of sharedCtx.workspaces) {
      if (await this.scopeGuard.isWorkspaceInScope(router, ws)) {
        scopedWs.push(ws)
      }
    }
    const scopedWsIds = new Set(scopedWs.map((w) => w.id))
    const allowUngrouped = await this.scopeGuard.isUngroupedAllowed(router)
    const scopedSessions = sharedCtx.sessions.filter((s) => {
      if (s.archived || s.tabArchived) return false
      if (s.sessionKind === 'router') return s.routerId === router.id
      if (s.workspaceId) return scopedWsIds.has(s.workspaceId)
      return allowUngrouped
    })
    let activeSessionCount = 0
    let waitingApprovalCount = 0
    let hasError = false
    let selfRunStatus: RouterViewerRouterSummary['selfRunStatus'] = 'idle'
    for (const s of scopedSessions) {
      const run = sharedCtx.activeBySession.get(s.id)
      if (run) {
        activeSessionCount += 1
        if (run.status === 'waiting-approval') {
          waitingApprovalCount += 1
          if (s.sessionKind === 'router') selfRunStatus = 'waiting-approval'
        } else if (
          run.status === 'running' &&
          s.sessionKind === 'router' &&
          selfRunStatus === 'idle'
        ) {
          selfRunStatus = 'running'
        } else if (run.status === 'error') {
          hasError = true
          if (s.sessionKind === 'router' && selfRunStatus === 'idle') selfRunStatus = 'error'
        }
      }
    }
    if (selfRunStatus === 'idle' && (this.activeRunsByRouter.get(router.id)?.size ?? 0) > 0) {
      selfRunStatus = 'running'
    }
    if (selfRunStatus === 'idle' && (this.externalTriggerQueues.get(router.id)?.length ?? 0) > 0) {
      selfRunStatus = 'queued'
    }
    const latestSes =
      (router.persistentSessionId
        ? sharedCtx.sessions.find((s) => s.id === router.persistentSessionId)
        : undefined) ??
      sharedCtx.sessions
        .filter((s) => s.sessionKind === 'router' && s.routerId === router.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
    const rTriggers = sharedCtx.triggers.filter((t) => t.routerId === router.id)
    let activeTriggerCount = 0
    let errorTriggerCount = 0
    let runningProgressCount = 0
    for (const t of rTriggers) {
      const st = this.ensureTriggerStatus(t)
      if (st.status === 'active') activeTriggerCount += 1
      if (st.status === 'error') {
        errorTriggerCount += 1
        hasError = true
      }
      const snap = this.progressSnapshots.get(t.id)
      if (snap) {
        if (snap.overallStatus === 'failed') hasError = true
        runningProgressCount += snap.items.filter(
          (it) => it.status === 'running' || it.status === 'queued'
        ).length
      }
    }
    const unreadMailboxCount = await this.store.countUnreadMailbox(router.id)
    const routerHooks = this.hookEngine.listHookRecords(router.id)
    if (routerHooks.some((h) => h.errorCount > 0)) hasError = true
    const preview = formatSessionPreview(latestSes, router.name)

    return {
      id: router.id,
      name: router.name,
      description: router.description,
      enabled: router.enabled,
      runtimeId: router.runtime.runtimeId,
      providerKind: router.runtime.providerKind,
      providerId: router.runtime.providerId,
      modelId: router.runtime.modelId,
      scopeMode: router.scope.mode,
      persistentSessionId: router.persistentSessionId,
      workspaceCount: scopedWs.length,
      activeSessionCount,
      waitingApprovalCount,
      activeTriggerCount,
      errorTriggerCount,
      runningProgressCount,
      unreadMailboxCount,
      hasError,
      ...(router.parentRouterId ? { parentRouterId: router.parentRouterId } : {}),
      ...(parent ? { parentRouterName: parent.name } : {}),
      ...(router.archived ? { archived: true } : {}),
      ...(router.archivedAt !== undefined ? { archivedAt: router.archivedAt } : {}),
      effectiveEnabled,
      childRouterIds: activeChildren.map((c) => c.id),
      childRouterCount: activeChildren.length,
      archivedChildRouterCount: archivedChildren.length,
      activeChildRouterCount,
      selfRunStatus,
      ...(router.statusBrief ? { statusBrief: router.statusBrief } : {}),
      ...(preview ? { lastSessionPreview: preview } : {}),
    }
  }

  async getViewerOverview(): Promise<RouterViewerOverview> {
    await this.readyPromise
    const routers = await this.store.listRouters()
    const triggers = await this.store.listTriggers()
    const workspaces = await this.ownerCtx.agent.listWorkspaces()
    const sessions = await this.ownerCtx.agent.listSessions()
    const agentStatus = await this.ownerCtx.agent.getStatus()
    const activeBySession = new Map(agentStatus.activeRuns.map((r) => [r.sessionId, r]))
    const sharedCtx = {
      routers,
      byId: new Map(routers.map((r) => [r.id, r])),
      triggers,
      workspaces,
      sessions,
      activeBySession,
    }
    const rows: RouterViewerRouterSummary[] = []
    for (const router of routers) {
      rows.push(await this.buildViewerRouterSummary(router, sharedCtx))
    }
    return { routers: rows, ts: Date.now() }
  }

  async listManagedWorkspaceIdsByRouter(
    workspacesInput?: Awaited<ReturnType<Context['agent']['listWorkspaces']>>
  ): Promise<Record<string, string[]>> {
    await this.readyPromise
    const routers = await this.store.listRouters()
    const workspaces = workspacesInput ?? (await this.ownerCtx.agent.listWorkspaces())
    const out: Record<string, string[]> = {}
    for (const router of routers) {
      const ids: string[] = []
      for (const ws of workspaces) {
        if (await this.scopeGuard.isWorkspaceInScope(router, ws)) {
          ids.push(ws.id)
        }
      }
      out[router.id] = ids
    }
    return out
  }

  async getViewerDetail(routerId: string): Promise<RouterViewerDetail | null> {
    await this.readyPromise
    const router = await this.store.getRouter(routerId)
    if (!router) return null

    const workspaces = await this.ownerCtx.agent.listWorkspaces()
    const sessions = await this.ownerCtx.agent.listSessions()
    const agentStatus = await this.ownerCtx.agent.getStatus()
    const activeBySession = new Map(agentStatus.activeRuns.map((r) => [r.sessionId, r]))

    const scopedWs: typeof workspaces = []
    for (const ws of workspaces) {
      if (await this.scopeGuard.isWorkspaceInScope(router, ws)) {
        scopedWs.push(ws)
      }
    }
    const scopedWsIds = new Set(scopedWs.map((w) => w.id))

    const mapSession = (s: (typeof sessions)[number]): RouterViewerSessionSummary => {
      const run = activeBySession.get(s.id)
      const status: RouterViewerSessionSummary['status'] =
        run?.status === 'waiting-approval'
          ? 'waiting-approval'
          : run?.status === 'running'
            ? 'running'
            : run?.status === 'error'
              ? 'error'
              : 'idle'
      return {
        id: s.id,
        title: s.title,
        workspaceId: s.workspaceId,
        sessionKind: s.sessionKind === 'router' ? 'router' : 'worker',
        status,
        activeRunId: run?.runId,
        runtimeId: run?.runtimeId ?? s.runtimeId,
        ...(s.modelId ? { model: s.modelId } : {}),
        ...(s.groupId ? { groupId: s.groupId } : {}),
        ...(s.groupTitle !== undefined ? { groupTitle: s.groupTitle } : {}),
        ...(s.tabOrder !== undefined ? { tabOrder: s.tabOrder } : {}),
        ...(s.tabLabel ? { tabLabel: s.tabLabel } : {}),
        ...(s.tabArchived ? { tabArchived: true } : {}),
        currentStepSummary: run ? `第 ${run.step} 步` : undefined,
        startedAt: run?.startedAt,
        updatedAt: s.updatedAt,
      }
    }

    const routerOwnRaw =
      (router.persistentSessionId
        ? sessions.find((s) => s.id === router.persistentSessionId && !s.archived)
        : undefined) ??
      sessions
        .filter((s) => !s.archived && s.sessionKind === 'router' && s.routerId === router.id)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]

    const allowUngrouped = await this.scopeGuard.isUngroupedAllowed(router)
    const workerSessions = sessions
      .filter((s) => {
        if (s.archived || s.tabArchived || s.sessionKind === 'router') return false
        if (s.workspaceId) return scopedWsIds.has(s.workspaceId)
        return allowUngrouped
      })
      .sort((a, b) => {
        const aActive = activeBySession.has(a.id) ? 1 : 0
        const bActive = activeBySession.has(b.id) ? 1 : 0
        if (aActive !== bActive) return bActive - aActive
        return b.updatedAt - a.updatedAt
      })
      .slice(0, 40)
      .map(mapSession)

    const wsSummaries: RouterViewerWorkspaceSummary[] = scopedWs.map((ws) => {
      const wsSessions = sessions.filter(
        (s) => !s.archived && !s.tabArchived && s.sessionKind !== 'router' && s.workspaceId === ws.id
      )
      const activeCount = wsSessions.filter((s) => activeBySession.has(s.id)).length
      return {
        id: ws.id,
        name: ws.name,
        rootPath: ws.rootPath,
        tags: ws.tags ? [...ws.tags] : [],
        activeSessionCount: activeCount,
        sessionCount: wsSessions.length,
        updatedAt: ws.updatedAt,
      }
    })

    const allRouters = await this.store.listRouters()
    const allTriggers = await this.store.listTriggers()
    const rTriggers = allTriggers.filter((t) => t.routerId === router.id)
    const triggerEntries = rTriggers.map((trg) => {
      const provider = this.triggerRegistry.get(trg.providerType)
      return {
        config: trg,
        runtime: { ...this.ensureTriggerStatus(trg) },
        providerLabel: provider?.spec.label ?? trg.providerType,
        providerSource: provider?.spec.source ?? ('builtin' as const),
        snapshot: this.progressSnapshots.get(trg.id) ?? null,
        pluginDetailViews: this.collectMatchingPluginDetailViews(trg.providerType),
      }
    })

    const sharedCtx = {
      routers: allRouters,
      byId: new Map(allRouters.map((r) => [r.id, r])),
      triggers: allTriggers,
      workspaces,
      sessions,
      activeBySession,
    }
    const parentRaw = router.parentRouterId ? sharedCtx.byId.get(router.parentRouterId) : undefined
    const parentSummary = parentRaw
      ? await this.buildViewerRouterSummary(parentRaw, sharedCtx)
      : undefined
    const childSummaries: RouterViewerRouterSummary[] = []
    const archivedChildSummaries: RouterViewerRouterSummary[] = []
    for (const candidate of allRouters) {
      if (candidate.parentRouterId !== router.id) continue
      const sum = await this.buildViewerRouterSummary(candidate, sharedCtx)
      if (candidate.archived) archivedChildSummaries.push(sum)
      else childSummaries.push(sum)
    }

    return {
      router,
      routerSession: routerOwnRaw ? mapSession(routerOwnRaw) : null,
      builtinPipeline: this.buildBuiltinPipelineSummary(
        router,
        await this.countEnabledSkillsForRouter(router)
      ),
      hooks: this.hookEngine.listHookRecords(router.id),
      workspaces: wsSummaries,
      sessions: workerSessions,
      dispatches: await this.store.listDispatches({ routerId: router.id, limit: 20 }),
      unreadMailboxCount: await this.store.countUnreadMailbox(router.id),
      triggers: triggerEntries,
      parentRouter: parentSummary
        ? {
            id: parentSummary.id,
            name: parentSummary.name,
            enabled: parentSummary.enabled,
            persistentSessionId: parentSummary.persistentSessionId,
          }
        : null,
      childRouters: childSummaries,
      archivedChildRouters: archivedChildSummaries,
      ts: Date.now(),
    }
  }

  async refreshTriggerProgress(triggerId: string): Promise<TriggerProgressSnapshot | null> {
    await this.readyPromise
    const trg = await this.store.getTrigger(triggerId)
    if (!trg) return null
    const ownerRouter = await this.store.getRouter(trg.routerId)
    if (ownerRouter?.archived) {
      throw new Error('SUBROUTER_ARCHIVED: 已归档子路由为只读，无法刷新触发器进度')
    }
    const provider = this.triggerRegistry.get(trg.providerType)
    const st = this.ensureTriggerStatus(trg)
    if (!provider?.getProgressSnapshot) {
      return this.progressSnapshots.get(triggerId) ?? null
    }
    const snap = await provider.getProgressSnapshot(trg, this.createTriggerHelpers(trg, st))
    if (!snap) return this.progressSnapshots.get(triggerId) ?? null
    const checked = sanitizeTriggerProgressSnapshot(snap, {
      triggerId: trg.id,
      providerType: trg.providerType,
    })
    if (!checked.ok) return this.progressSnapshots.get(triggerId) ?? null
    this.progressSnapshots.set(trg.id, checked.data)
    this.scheduleProgressBroadcast(trg.id, trg.routerId, checked.data)
    return checked.data
  }

  async fetchTriggerItemDetail(
    triggerId: string,
    itemId: string
  ): Promise<TriggerDetailBlock[] | null> {
    await this.readyPromise
    const trg = await this.store.getTrigger(triggerId)
    if (!trg) return null
    const ownerRouter = await this.store.getRouter(trg.routerId)
    if (ownerRouter?.archived) {
      throw new Error('SUBROUTER_ARCHIVED: 已归档子路由为只读，无法刷新触发器进度')
    }
    const provider = this.triggerRegistry.get(trg.providerType)
    const st = this.ensureTriggerStatus(trg)
    if (!provider?.fetchItemDetail) return null
    const blocks = await provider.fetchItemDetail(trg, itemId, this.createTriggerHelpers(trg, st))
    if (!blocks) return null
    const checked = sanitizeTriggerDetailBlocks(blocks)
    return checked.ok ? checked.data : null
  }

  async runTriggerProgressAction(
    triggerId: string,
    itemId: string,
    actionId: string,
    payload?: Record<string, unknown>
  ): Promise<{
    ok: boolean
    message?: string
    snapshot?: TriggerProgressSnapshot
    sessionId?: string
    runId?: string
  }> {
    await this.readyPromise
    const trg = await this.store.getTrigger(triggerId)
    if (!trg) return { ok: false, message: `未找到触发器: ${triggerId}` }
    const snapshot = this.progressSnapshots.get(triggerId)
    const item = snapshot?.items.find((it) => it.id === itemId)
    // 严格从宿主内存缓存的已校验快照反查动作定义，禁止信任渲染端任意 url / prompt
    const action = item?.actions?.find((a) => a.id === actionId)
    if (!action) {
      return { ok: false, message: '动作未在服务端进度快照中登记，已拒绝执行' }
    }

    if (action.kind === 'open-url') {
      if (!action.url || !/^https?:\/\//i.test(action.url)) {
        return { ok: false, message: '非法链接协议，仅允许 http/https' }
      }
      await this.ownerCtx.get('osBridge')?.openExternal?.(action.url)
      return { ok: true }
    }

    if (action.kind === 'copy') {
      return { ok: true, message: action.copyText ?? '' }
    }

    if (action.kind === 'dispatch-router') {
      const op = await this.assertRouterOperational(trg.routerId)
      if (!op.ok) {
        return { ok: false, message: op.message }
      }
      const router = op.router
      const fullPrompt = (
        action.prompt || `请分析触发器「${trg.name}」的进度条目：${item?.title ?? itemId}`
      ).slice(0, 4000)
      const safeLabel = action.label.replace(/[\r\n]+/g, ' ').trim().slice(0, 60)
      const fakeEvent: TriggerEvent = {
        eventId: makeId('evt'),
        triggerId: trg.id,
        providerType: trg.providerType,
        eventName: 'progress-action',
        source: trg.providerType.startsWith('plugin.') ? 'plugin' : 'builtin',
        trustLevel: 'untrusted-trigger',
        ts: Date.now(),
        workspaceId: trg.workspaceId,
        routerId: trg.routerId,
        dedupeKey: `action:${trg.id}:${itemId}:${actionId}:${Date.now()}`,
        traceId: makeId('trc'),
        depth: 0,
        visitedRouterIds: [router.id],
        summary: `查看器动作：${safeLabel}${item?.title ? `（${item.title.slice(0, 80)}）` : ''}`,
        payload: {
          triggerId: trg.id,
          itemId,
          actionId,
          actionLabel: action.label,
          actionPrompt: fullPrompt,
          itemTitle: item?.title,
          itemStatus: item?.status,
          itemUrl: item?.url,
          ...(payload !== undefined ? { extraPayload: payload } : {}),
        },
      }
      const beforeRoute = await this.hookEngine.runHooks('router:before-route', {
        event: fakeEvent,
        trigger: trg,
        router,
        candidateRouterIds: [router.id],
      })
      if (beforeRoute.dropped || beforeRoute.blocked) {
        return { ok: false, message: '派发已被 before-route Hook 拦截' }
      }
      let targetRouter: RouterAgentConfig = router
      if (beforeRoute.overrideRouterIds && beforeRoute.overrideRouterIds.length > 0) {
        let resolved: RouterAgentConfig | null = null
        for (const rid of beforeRoute.overrideRouterIds) {
          const op = await this.assertRouterOperational(rid)
          if (op.ok) {
            resolved = op.router
            break
          }
        }
        if (!resolved) {
          return { ok: false, message: 'before-route Hook 重定向的目标路由不可用' }
        }
        targetRouter = resolved
      }
      const effectiveEvent: TriggerEvent = {
        ...(beforeRoute.event ?? fakeEvent),
        routerId: targetRouter.id,
        visitedRouterIds: [targetRouter.id],
      }
      const fencedPrompt =
        beforeRoute.prompt ??
        renderProgressActionPrompt(trg, effectiveEvent, action.label, fullPrompt)
      const turn: QueuedTriggerTurn = {
        routerId: targetRouter.id,
        prompt: fencedPrompt,
        provenance: {
          senderKind: 'trigger',
          senderId: trg.id,
          senderLabel: trg.name,
          traceId: effectiveEvent.traceId,
        },
        trustLevel: 'untrusted-trigger',
        traceId: effectiveEvent.traceId,
        depth: 0,
        visitedRouterIds: [targetRouter.id],
        event: effectiveEvent,
        trigger: trg,
      }
      const activeCount = this.activeRunsByRouter.get(targetRouter.id)?.size ?? 0
      const targetLimits = this.getEffectiveLimitsForRouter(targetRouter)
      if (activeCount >= Math.max(1, targetLimits.maxConcurrentRuns)) {
        // 用户在 UI 显式点击触发：即便配置 queuePolicy === 'drop'，也按 queue 保达
        const session = await this.resolveRouterSession(targetRouter, {
          preferredSessionId: targetRouter.persistentSessionId,
        })
        turn.sessionId = session.id
        this.enqueueExternalTurn(targetRouter.id, turn, 'queue')
        return { ok: true, message: '已加入路由执行队列', sessionId: session.id }
      }
      const started = await this.executeRouterTurn(targetRouter, turn)
      return { ok: true, message: '已派发给路由 Agent', sessionId: started.sessionId, runId: started.runId }
    }

    // trigger-command
    const provider = this.triggerRegistry.get(trg.providerType)
    const st = this.ensureTriggerStatus(trg)
    if (!provider?.runProgressAction) {
      return { ok: false, message: `Provider ${trg.providerType} 未实现动作处理` }
    }
    const mergedPayload = action.actionPayload ?? payload
    const res = await provider.runProgressAction(
      trg,
      itemId,
      actionId,
      mergedPayload,
      this.createTriggerHelpers(trg, st)
    )
    if (res.snapshot) {
      const checked = sanitizeTriggerProgressSnapshot(res.snapshot, {
        triggerId: trg.id,
        providerType: trg.providerType,
      })
      if (checked.ok) {
        this.progressSnapshots.set(trg.id, checked.data)
        this.scheduleProgressBroadcast(trg.id, trg.routerId, checked.data)
        return { ok: res.ok, message: res.message, snapshot: checked.data }
      }
    }
    return { ok: res.ok, message: res.message }
  }

  async ingestPluginTriggerProgress(
    pluginId: string,
    triggerId: string,
    rawSnapshot: unknown
  ): Promise<{ ok: boolean; error?: string }> {
    await this.readyPromise
    if (!triggerId || typeof triggerId !== 'string') {
      return { ok: false, error: 'INVALID_TRIGGER_ID' }
    }
    // 服务端权威查表校验 triggerId 真实归属，防跨插件或内置 triggerId 伪造劫持
    const trg = await this.store.getTrigger(triggerId)
    if (!trg) {
      return { ok: false, error: 'TRIGGER_NOT_FOUND' }
    }
    const prefix = `plugin.${pluginId}.`
    if (!trg.providerType.startsWith(prefix)) {
      return { ok: false, error: 'TRIGGER_OWNERSHIP_DENIED' }
    }
    const plugin = this.ownerCtx.sandboxHost.getPlugin(pluginId)
    const declared = plugin?.manifest.routerTriggers ?? []
    const isDeclared = declared.some((d) => `${prefix}${d.name}` === trg.providerType)
    if (!isDeclared) {
      return { ok: false, error: 'PROVIDER_NOT_DECLARED' }
    }
    const checked = sanitizeTriggerProgressSnapshot(rawSnapshot, {
      triggerId: trg.id,
      providerType: trg.providerType,
    })
    if (!checked.ok) {
      return { ok: false, error: checked.error }
    }
    this.progressSnapshots.set(trg.id, checked.data)
    this.scheduleProgressBroadcast(trg.id, trg.routerId, checked.data)
    return { ok: true }
  }

  async listHooks(
    routerId?: string
  ): Promise<{ builtin?: RouterBuiltinPipelineSummary; hooks: RouterHookRuntimeRecord[] }> {
    await this.readyPromise
    const router = routerId ? await this.store.getRouter(routerId) : null
    return {
      builtin: router
        ? this.buildBuiltinPipelineSummary(router, await this.countEnabledSkillsForRouter(router))
        : undefined,
      hooks: this.hookEngine.listHookRecords(routerId),
    }
  }

  async setHookEnabled(
    hookId: string,
    enabled: boolean
  ): Promise<{ ok: boolean; error?: string }> {
    await this.readyPromise
    const res = this.hookEngine.setHookEnabled(hookId, enabled)
    if (!res.ok) return res
    await this.store.setDisabledHookIds(this.hookEngine.getDisabledHookIds())
    return { ok: true }
  }

  // ---- Panic Hatch / Shutdown Emergency Stop (P1-5) ----

  async emergencyStop(): Promise<void> {
    this.memoryDistiller.abortAll()
    this.hookEngine.clearTimers()
    if (this.hooksBroadcastTimer) {
      clearTimeout(this.hooksBroadcastTimer)
      this.hooksBroadcastTimer = null
    }
    this.clearViewerActiveLease()
    for (const t of this.progressBroadcastTimers.values()) clearTimeout(t)
    this.progressBroadcastTimers.clear()
    this.pendingProgressBroadcasts.clear()
    this.externalTriggerQueues.clear()
    this.pendingMailboxWakeups.clear()

    const triggers = await this.store.listTriggers().catch(() => [])
    await Promise.allSettled(triggers.map((t) => this.stopTriggerInstance(t.id)))
    this.progressSnapshots.clear()
    this.activeTriggersMeta.clear()

    const activeRunIds = Array.from(this.activeRunMeta.keys())
    const agentSvc = this.ownerCtx.get('agent')
    if (agentSvc) {
      await Promise.allSettled(
        activeRunIds.map((runId) => agentSvc.cancelRun(runId).catch(() => undefined))
      )
    }
    this.activeRunMeta.clear()
    this.activeRunsByRouter.clear()
    this.pendingMemorySnapshots.clear()
  }
}
