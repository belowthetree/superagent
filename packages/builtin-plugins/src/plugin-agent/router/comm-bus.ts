import type { Context } from '@deepseek-ai/cordis'
import {
  isRouterEffectivelyEnabled,
  type AgentCommEnvelope,
  type AgentCommStatus,
  type AgentEvent,
  type RouterAgentConfig,
  type RouterLimits,
  type RouterMailboxMessage,
  type RouterOperationalErrorCode,
  type RouterTrustLevel,
} from '@superagent/shared'
import type { AgentToolContext } from '@superagent/host-kernel'
import { RouterStore, isTerminalDispatchStatus } from './store'
import type { ScopeGuard } from './scope-guard'
import { renderUntrustedDelegationPrompt, type RouterHookEngine } from './hook-engine'

export interface CommBusDeps {
  ctx: Context
  store: RouterStore
  scopeGuard: ScopeGuard
  hookEngine: RouterHookEngine
  getRouter(id: string): Promise<RouterAgentConfig | null>
  assertRouterOperational?(
    routerId: string
  ): Promise<
    | { ok: true; router: RouterAgentConfig; parent?: RouterAgentConfig }
    | { ok: false; code: RouterOperationalErrorCode; message: string }
  >
  getActiveRouterRunCount(routerId: string): number
  getEffectiveLimits?(router: RouterAgentConfig): RouterLimits
  scheduleMailboxWakeup(routerId: string, preferredSessionId?: string): void
  dispatchToTargetRouter(args: {
    targetRouter: RouterAgentConfig
    fromRouter: RouterAgentConfig
    fromRouterSessionId: string
    prompt: string
    correlationId: string
    traceId: string
    depth: number
    visitedRouterIds: string[]
    trustLevel: RouterTrustLevel
    dispatchId: string
    deliverBackToRouter: boolean
    mode?: 'delegate' | 'ask-parent'
  }): Promise<{ sessionId: string; runId?: string; queued?: boolean }>
  onDispatchUpdated(env: AgentCommEnvelope): void
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 7)}`
}

const DEFAULT_WAIT_TIMEOUT_MS = 240_000
export const MAX_COMM_WAIT_TIMEOUT_MS = 295_000

function clampWaitMs(ms?: number): number {
  if (ms !== undefined && Number.isFinite(ms) && ms > 0) {
    return Math.min(MAX_COMM_WAIT_TIMEOUT_MS, Math.floor(ms))
  }
  return DEFAULT_WAIT_TIMEOUT_MS
}

function isToolTimeoutAbort(signal?: AbortSignal): boolean {
  if (!signal?.aborted) return false
  const reason = signal.reason as { code?: string; isToolTimeout?: boolean } | undefined
  return reason?.code === 'TOOL_TIMEOUT' || reason?.isToolTimeout === true
}

export class AgentCommBus {
  private readonly deps: CommBusDeps
  private readonly runIdToDispatchId = new Map<string, string>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private readonly unsubAgentEvent: () => void

  constructor(deps: CommBusDeps) {
    this.deps = deps
    this.unsubAgentEvent = deps.ctx.on('agent:event', (ev) => {
      void this.handleAgentEvent(ev)
    })
  }

  dispose(): void {
    this.unsubAgentEvent()
    for (const set of this.waiters.values()) {
      for (const wake of set) wake()
    }
    this.waiters.clear()
    this.runIdToDispatchId.clear()
  }

  private resolveEffectiveLimits(router: RouterAgentConfig): RouterLimits {
    return this.deps.getEffectiveLimits ? this.deps.getEffectiveLimits(router) : router.limits
  }

  private wakeWaiters(dispatchId: string): void {
    const set = this.waiters.get(dispatchId)
    if (!set) return
    for (const wake of Array.from(set)) wake()
  }

  private async handleAgentEvent(ev: AgentEvent): Promise<void> {
    if (!ev.runId) return
    const dispatchId = this.runIdToDispatchId.get(ev.runId)
    if (!dispatchId) return
    const env = await this.deps.store.getDispatch(dispatchId)
    if (!env) return

    if (ev.type === 'run-start') {
      if (env.status === 'queued') {
        env.status = 'running'
        env.updatedAt = Date.now()
        await this.deps.store.upsertDispatch(env)
        this.deps.onDispatchUpdated(env)
      }
      return
    }

    if (ev.type === 'approval-required') {
      env.status = 'waiting-approval'
      env.pendingApprovalId = ev.approval.approvalId
      env.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(env)
      this.deps.onDispatchUpdated(env)
      if (env.onApproval === 'return-pending') {
        this.wakeWaiters(dispatchId)
      }
      return
    }

    if (ev.type === 'approval-resolved') {
      if (env.status === 'waiting-approval') {
        env.status = 'running'
        env.pendingApprovalId = undefined
        env.updatedAt = Date.now()
        await this.deps.store.upsertDispatch(env)
        this.deps.onDispatchUpdated(env)
      }
      return
    }

    if (ev.type === 'run-done' || ev.type === 'run-error' || ev.type === 'run-cancelled') {
      this.runIdToDispatchId.delete(ev.runId)
      if (ev.type === 'run-done') {
        env.status = 'completed'
        env.resultText = ev.finalText
      } else if (ev.type === 'run-error') {
        env.status = 'error'
        env.error = ev.error
      } else {
        env.status = 'cancelled'
      }
      env.pendingApprovalId = undefined
      env.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(env)
      this.deps.onDispatchUpdated(env)

      const fromRouter = await this.deps.getRouter(env.fromRouterId)
      if (ev.type === 'run-error') {
        await this.deps.hookEngine.runHooks('router:on-error', {
          router: fromRouter ?? undefined,
          envelope: env,
          error: env.error,
        })
      } else {
        await this.deps.hookEngine.runHooks('router:after-dispatch', {
          router: fromRouter ?? undefined,
          envelope: env,
          resultText: env.resultText,
        })
      }

      if (env.deliverBackToRouter && fromRouter && !fromRouter.archived) {
        const preview =
          env.status === 'completed'
            ? (env.resultText ?? '').slice(0, 1500)
            : env.error || env.status
        const targetRouter =
          env.targetKind === 'router' ? await this.deps.getRouter(env.targetId) : null
        await this.deps.store.pushMailbox({
          routerId: env.fromRouterId,
          routerSessionId: env.fromRouterSessionId || undefined,
          fromKind: env.targetKind === 'router' ? 'router' : 'worker',
          fromId: env.targetId,
          ...(targetRouter ? { fromRouterName: targetRouter.name } : {}),
          dispatchId: env.dispatchId,
          correlationId: env.correlationId,
          traceId: env.traceId,
          trustLevel: env.trustLevel,
          summary: `${env.targetKind}:${env.targetId} 任务${env.status === 'completed' ? '已完成' : `状态: ${env.status}`}`,
          content: preview,
          status: env.status,
        })
        // P1-3：Mailbox 回执永不 drop，由 service 在路由空闲时合并批处理唤醒
        this.deps.scheduleMailboxWakeup(env.fromRouterId, env.fromRouterSessionId || undefined)
      }

      this.wakeWaiters(dispatchId)
    }
  }

  trackRouterDispatchRun(dispatchId: string, runId: string): void {
    this.runIdToDispatchId.set(runId, dispatchId)
  }

  private async checkOperational(
    routerId: string
  ): Promise<
    | { ok: true; router: RouterAgentConfig; parent?: RouterAgentConfig }
    | { ok: false; code: RouterOperationalErrorCode; message: string }
  > {
    if (this.deps.assertRouterOperational) {
      return this.deps.assertRouterOperational(routerId)
    }
    const router = await this.deps.getRouter(routerId)
    if (!router) {
      return { ok: false, code: 'NOT_FOUND', message: `未找到路由: ${routerId}` }
    }
    const parent = router.parentRouterId
      ? await this.deps.getRouter(router.parentRouterId)
      : undefined
    if (!isRouterEffectivelyEnabled(router, parent)) {
      if (router.archived) {
        return {
          ok: false,
          code: 'SUBROUTER_ARCHIVED',
          message: `子路由「${router.name}」已归档`,
        }
      }
      if (parent?.archived) {
        return {
          ok: false,
          code: 'PARENT_ROUTER_ARCHIVED',
          message: `父路由「${parent.name}」已归档`,
        }
      }
      if (router.parentRouterId && (!parent || !parent.enabled)) {
        return {
          ok: false,
          code: 'PARENT_ROUTER_DISABLED',
          message: `父路由未启用，子路由「${router.name}」当前不可用`,
        }
      }
      return {
        ok: false,
        code: 'ROUTER_DISABLED',
        message: `路由「${router.name}」当前未启用`,
      }
    }
    return { ok: true, router, parent: parent ?? undefined }
  }

  async cancelInFlightDispatchesToRouter(routerId: string, reason: string): Promise<number> {
    const dispatches = await this.deps.store.listDispatches({ routerId, limit: 500 })
    const targets = dispatches.filter(
      (d) =>
        d.targetKind === 'router' &&
        d.targetId === routerId &&
        !isTerminalDispatchStatus(d.status)
    )
    if (targets.length === 0) return 0
    const targetIds = new Set(targets.map((t) => t.dispatchId))
    for (const [runId, dspId] of Array.from(this.runIdToDispatchId.entries())) {
      if (targetIds.has(dspId)) {
        this.runIdToDispatchId.delete(runId)
      }
    }
    for (const env of targets) {
      await this.finalizeDispatchWithoutRun(env.dispatchId, 'cancelled', { error: reason })
    }
    return targets.length
  }

  async finalizeDispatchWithoutRun(
    dispatchId: string,
    status: AgentCommStatus,
    info?: { resultText?: string; error?: string }
  ): Promise<void> {
    const env = await this.deps.store.getDispatch(dispatchId)
    if (!env) return
    env.status = status
    if (info?.resultText !== undefined) env.resultText = info.resultText
    if (info?.error !== undefined) env.error = info.error
    env.updatedAt = Date.now()
    await this.deps.store.upsertDispatch(env)
    this.deps.onDispatchUpdated(env)
    this.wakeWaiters(dispatchId)
  }

  private waitForDispatch(
    dispatchId: string,
    timeoutMs: number,
    onApproval: 'return-pending' | 'wait',
    signal?: AbortSignal,
    onAbort?: () => void
  ): Promise<{ env: AgentCommEnvelope | null; timedOut: boolean; aborted: boolean }> {
    return new Promise((resolve) => {
      let settled = false
      let timer: NodeJS.Timeout | undefined

      const finish = (timedOut: boolean, aborted: boolean) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (signal) signal.removeEventListener('abort', handleAbort)
        const set = this.waiters.get(dispatchId)
        if (set) {
          set.delete(check)
          if (set.size === 0) this.waiters.delete(dispatchId)
        }
        void this.deps.store.getDispatch(dispatchId).then((env) => {
          resolve({ env, timedOut, aborted })
        })
      }

      const check = () => {
        void this.deps.store.getDispatch(dispatchId).then((env) => {
          if (settled) return
          if (!env) {
            finish(false, false)
            return
          }
          if (
            isTerminalDispatchStatus(env.status) ||
            (onApproval === 'return-pending' && env.status === 'waiting-approval')
          ) {
            finish(false, false)
          }
        })
      }

      const handleAbort = () => {
        onAbort?.()
        finish(false, true)
      }

      if (signal?.aborted) {
        handleAbort()
        return
      }

      let set = this.waiters.get(dispatchId)
      if (!set) {
        set = new Set()
        this.waiters.set(dispatchId, set)
      }
      set.add(check)
      if (signal) signal.addEventListener('abort', handleAbort, { once: true })
      if (timeoutMs > 0) {
        timer = setTimeout(() => finish(true, false), timeoutMs)
        timer.unref?.()
      }
      // 立即检查一次，防止竞态遗漏
      check()
    })
  }

  private async resolveTargetSessionId(
    router: RouterAgentConfig,
    input: { sessionId?: string; groupId?: string; tabIndex?: number }
  ): Promise<{ ok: true; sessionId: string } | { ok: false; code: string; message: string }> {
    const direct = input.sessionId?.trim()
    if (direct) return { ok: true, sessionId: direct }
    const gid = input.groupId?.trim()
    if (!gid) {
      return { ok: false, code: 'INVALID_INPUT', message: '必须提供 sessionId 或 groupId' }
    }
    const grpCheck = await this.deps.scopeGuard.assertGroupInScope(router, gid)
    if (!grpCheck.ok) return { ok: false, code: grpCheck.code, message: grpCheck.message }
    const active = grpCheck.value
      .filter((s) => !s.archived && !s.tabArchived)
      .sort((a, b) => {
        const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
        const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
        if (ao !== bo) return ao - bo
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
        return a.id.localeCompare(b.id)
      })
    const idx1 = input.tabIndex !== undefined ? Math.floor(input.tabIndex) : 1
    if (!Number.isFinite(idx1) || idx1 < 1 || idx1 > active.length) {
      return {
        ok: false,
        code: 'NOT_FOUND',
        message: `会话组 ${gid} 中不存在第 ${idx1} 个活跃页签（当前活跃数: ${active.length}）`,
      }
    }
    return { ok: true, sessionId: active[idx1 - 1].id }
  }

  private async dispatchToSession(
    router: RouterAgentConfig,
    routerSessionId: string,
    mode: 'sync-ask' | 'async-send' | 'broadcast',
    input: {
      sessionId: string
      prompt: string
      busyPolicy?: 'queue' | 'reject' | 'interrupt'
      onApproval?: 'return-pending' | 'wait'
      deliverBackToRouter?: boolean
      correlationId?: string
    },
    toolCtx: AgentToolContext
  ): Promise<
    | { ok: false; code: string; message: string; activeRunId?: string }
    | {
        ok: true
        dispatchId: string
        sessionId: string
        runId: string
        queued?: boolean
        waitingApproval?: boolean
        pendingApprovalId?: string
        pendingApprovalSummary?: string
        env: AgentCommEnvelope
      }
  > {
    const scopeCheck = await this.deps.scopeGuard.assertSessionInScope(router, input.sessionId)
    if (!scopeCheck.ok) {
      return { ok: false, code: scopeCheck.code, message: scopeCheck.message }
    }
    if (scopeCheck.value.archived) {
      return {
        ok: false,
        code: 'SESSION_ARCHIVED',
        message: '目标会话已归档，请先恢复后再派发',
      }
    }
    if (scopeCheck.value.tabArchived) {
      return {
        ok: false,
        code: 'AGENT_TAB_ARCHIVED',
        message: '目标 Agent 页签已归档，请先调用 router.session.restore_agent 恢复',
      }
    }

    // 持久化子会话与父路由的关联，确保后续 ACP 工具刷新与无 correlationId 回报均可定位
    await this.deps.ctx.agent
      .setSessionParentRouter(input.sessionId, router.id)
      .catch(() => false)

    const before = await this.deps.hookEngine.runHooks('router:before-dispatch', {
      router,
      targetSessionId: input.sessionId,
      prompt: input.prompt,
    })
    if (before.blocked) {
      return {
        ok: false,
        code: 'DISPATCH_BLOCKED',
        message: '派发被 router:before-dispatch Hook 拦截',
      }
    }
    const finalPrompt = before.prompt ?? input.prompt
    const dispatchId = makeId('dsp')
    const correlationId = input.correlationId ?? toolCtx.correlationId ?? makeId('cor')
    const traceId = toolCtx.traceId ?? makeId('trc')
    const trustLevel: RouterTrustLevel = toolCtx.trustLevel ?? 'trusted-user'
    const depth = (toolCtx.depth ?? 0) + 1
    const visitedRouterIds = Array.from(
      new Set([...(toolCtx.visitedRouterIds ?? []), router.id])
    )
    const busyPolicy = input.busyPolicy ?? 'queue'
    const onApproval = input.onApproval ?? 'return-pending'
    const deliverBackToRouter = input.deliverBackToRouter ?? mode === 'async-send'

    const env: AgentCommEnvelope = {
      dispatchId,
      correlationId,
      traceId,
      depth,
      visitedRouterIds,
      trustLevel,
      fromRouterId: router.id,
      fromRouterSessionId: routerSessionId,
      targetKind: 'session',
      targetId: input.sessionId,
      workspaceId: scopeCheck.value.workspaceId,
      mode,
      prompt: finalPrompt,
      busyPolicy,
      onApproval,
      deliverBackToRouter,
      status: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    await this.deps.store.upsertDispatch(env)
    this.deps.onDispatchUpdated(env)

    // P0-1：预生成 runId 并在调用 sendMessage 前注册映射，避免快速终态丢失
    const preRunId = makeId('run')
    this.runIdToDispatchId.set(preRunId, dispatchId)

    let sendRes: Awaited<ReturnType<typeof this.deps.ctx.agent.sendMessage>>
    try {
      sendRes = await this.deps.ctx.agent.sendMessage({
        runId: preRunId,
        sessionId: input.sessionId,
        prompt: finalPrompt,
        busyPolicy,
        onApproval,
        trustLevel,
        traceId,
        correlationId,
        depth,
        visitedRouterIds,
        callerRouterId: router.id,
        parentRouterSessionId: routerSessionId,
        provenance: {
          senderKind: 'router',
          senderId: router.id,
          senderLabel: router.name,
          correlationId,
          traceId,
        },
      })
    } catch (err) {
      this.runIdToDispatchId.delete(preRunId)
      await this.finalizeDispatchWithoutRun(dispatchId, 'error', {
        error: err instanceof Error ? err.message : String(err),
      })
      throw err
    }

    if (sendRes.rejectedBusy) {
      this.runIdToDispatchId.delete(preRunId)
      await this.finalizeDispatchWithoutRun(dispatchId, 'cancelled', { error: 'SESSION_BUSY' })
      return {
        ok: false,
        code: 'SESSION_BUSY',
        message: `会话 ${input.sessionId} 正忙`,
        activeRunId: sendRes.activeRunId,
      }
    }

    if (sendRes.status === 'waiting-approval') {
      this.runIdToDispatchId.delete(preRunId)
      env.status = 'waiting-approval'
      env.pendingApprovalId = sendRes.pendingApprovalId
      env.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(env)
      this.deps.onDispatchUpdated(env)
      return {
        ok: true,
        dispatchId,
        sessionId: sendRes.sessionId,
        runId: sendRes.runId,
        waitingApproval: true,
        pendingApprovalId: sendRes.pendingApprovalId,
        pendingApprovalSummary: sendRes.pendingApprovalSummary,
        env,
      }
    }

    if (sendRes.runId !== preRunId) {
      this.runIdToDispatchId.delete(preRunId)
      this.runIdToDispatchId.set(sendRes.runId, dispatchId)
    }

    // P0-1：重读最新记录，若已推进到 waiting-approval 或终态则严禁覆盖回 running
    const latest = await this.deps.store.getDispatch(dispatchId)
    let effectiveEnv = latest ?? env
    if (latest && latest.status === 'queued') {
      latest.status = sendRes.queued ? 'queued' : 'running'
      latest.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(latest)
      this.deps.onDispatchUpdated(latest)
      effectiveEnv = latest
    }

    return {
      ok: true,
      dispatchId,
      sessionId: sendRes.sessionId,
      runId: sendRes.runId,
      queued: sendRes.queued,
      env: effectiveEnv,
    }
  }

  async ask(
    router: RouterAgentConfig,
    routerSessionId: string,
    input: {
      sessionId?: string
      groupId?: string
      tabIndex?: number
      prompt: string
      busyPolicy?: 'queue' | 'reject' | 'interrupt'
      onApproval?: 'return-pending' | 'wait'
      waitTimeoutMs?: number
      correlationId?: string
    },
    toolCtx: AgentToolContext
  ): Promise<Record<string, unknown>> {
    const resolved = await this.resolveTargetSessionId(router, input)
    if (!resolved.ok) return resolved
    const res = await this.dispatchToSession(
      router,
      routerSessionId,
      'sync-ask',
      { ...input, sessionId: resolved.sessionId },
      toolCtx
    )
    if (!res.ok) return res
    if (res.waitingApproval) {
      return {
        ok: true,
        status: 'waiting-approval',
        dispatchId: res.dispatchId,
        sessionId: res.sessionId,
        runId: res.runId,
        pendingApprovalId: res.pendingApprovalId,
        summary: res.pendingApprovalSummary,
      }
    }

    const waitMs = clampWaitMs(input.waitTimeoutMs)
    const onApproval = input.onApproval ?? 'return-pending'
    const outcome = await this.waitForDispatch(
      res.dispatchId,
      waitMs,
      onApproval,
      toolCtx.signal,
      () => {
        // P1-3：单次工具超时绝不中止后台子会话，仅父路由真正取消时级联取消
        if (isToolTimeoutAbort(toolCtx.signal)) return
        void this.deps.ctx.agent.cancelRun(res.runId).catch(() => undefined)
        void this.finalizeDispatchWithoutRun(res.dispatchId, 'cancelled', {
          error: '父路由运行已取消',
        })
      }
    )

    const downgradedByTimeout =
      outcome.timedOut || (outcome.aborted && isToolTimeoutAbort(toolCtx.signal))
    if (outcome.aborted && !downgradedByTimeout) {
      return {
        ok: false,
        status: 'cancelled',
        dispatchId: res.dispatchId,
        sessionId: res.sessionId,
        runId: res.runId,
      }
    }

    // P0-3 / P1-3：等待超时绝不抛错，平滑降级为 running-async 并自动开启回执投递
    if (downgradedByTimeout && outcome.env && !isTerminalDispatchStatus(outcome.env.status)) {
      outcome.env.deliverBackToRouter = true
      outcome.env.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(outcome.env)
      return {
        ok: true,
        status: 'running-async',
        dispatchId: res.dispatchId,
        sessionId: res.sessionId,
        runId: res.runId,
        message: '子会话仍在后台执行，已平滑切换为异步追踪。请勿重复派发，稍后可用 router.comm.wait 或等待 Mailbox 回执。',
      }
    }

    const env = outcome.env
    if (!env) {
      return { ok: false, status: 'error', dispatchId: res.dispatchId, error: '未找到派发记录' }
    }
    if (env.status === 'waiting-approval') {
      return {
        ok: true,
        status: 'waiting-approval',
        dispatchId: env.dispatchId,
        sessionId: res.sessionId,
        runId: res.runId,
        pendingApprovalId: env.pendingApprovalId,
      }
    }
    return {
      ok: env.status === 'completed',
      status: env.status,
      dispatchId: env.dispatchId,
      sessionId: res.sessionId,
      runId: res.runId,
      resultText: env.resultText,
      error: env.error,
    }
  }

  async send(
    router: RouterAgentConfig,
    routerSessionId: string,
    input: {
      sessionId?: string
      groupId?: string
      tabIndex?: number
      prompt: string
      busyPolicy?: 'queue' | 'reject' | 'interrupt'
      deliverBackToRouter?: boolean
      correlationId?: string
    },
    toolCtx: AgentToolContext
  ): Promise<Record<string, unknown>> {
    const resolved = await this.resolveTargetSessionId(router, input)
    if (!resolved.ok) return resolved
    const res = await this.dispatchToSession(
      router,
      routerSessionId,
      'async-send',
      {
        ...input,
        sessionId: resolved.sessionId,
        deliverBackToRouter: input.deliverBackToRouter ?? true,
      },
      toolCtx
    )
    if (!res.ok) return res
    if (res.waitingApproval) {
      return {
        ok: true,
        status: 'waiting-approval',
        dispatchId: res.dispatchId,
        sessionId: res.sessionId,
        runId: res.runId,
        pendingApprovalId: res.pendingApprovalId,
        summary: res.pendingApprovalSummary,
      }
    }
    return {
      ok: true,
      status: res.queued ? 'queued' : 'running-async',
      dispatchId: res.dispatchId,
      sessionId: res.sessionId,
      runId: res.runId,
    }
  }

  async broadcast(
    router: RouterAgentConfig,
    routerSessionId: string,
    input: {
      sessionIds?: string[]
      groupId?: string
      excludeSessionIds?: string[]
      prompt: string
      waitMode?: 'all' | 'any' | 'none'
      concurrency?: number
      waitTimeoutMs?: number
      deliverBackToRouter?: boolean
    },
    toolCtx: AgentToolContext
  ): Promise<Record<string, unknown>> {
    if (
      !input.groupId?.trim() &&
      (!Array.isArray(input.sessionIds) || input.sessionIds.filter(Boolean).length === 0)
    ) {
      return {
        ok: false,
        code: 'INVALID_INPUT',
        message: '必须提供 sessionIds 或 groupId',
      }
    }
    const collected: string[] = [...(input.sessionIds ?? [])]
    if (input.groupId?.trim()) {
      const grpCheck = await this.deps.scopeGuard.assertGroupInScope(router, input.groupId.trim())
      if (!grpCheck.ok) return grpCheck
      const activeIds = grpCheck.value
        .filter((s) => !s.archived && !s.tabArchived)
        .sort((a, b) => {
          const ao = a.tabOrder ?? Number.MAX_SAFE_INTEGER
          const bo = b.tabOrder ?? Number.MAX_SAFE_INTEGER
          if (ao !== bo) return ao - bo
          return a.createdAt - b.createdAt
        })
        .map((s) => s.id)
      collected.push(...activeIds)
    }
    const excluded = new Set((input.excludeSessionIds ?? []).filter(Boolean))
    const uniqueIds = Array.from(new Set(collected.filter(Boolean))).filter(
      (id) => !excluded.has(id)
    )
    const limit = Math.max(1, Math.min(8, input.concurrency ?? 3))
    const dispatched: Array<{ sessionId: string; dispatchId?: string; runId?: string; status: string; error?: string }> = []
    let cursor = 0

    const workers = Array.from({ length: Math.min(limit, uniqueIds.length) }, async () => {
      while (cursor < uniqueIds.length) {
        const sid = uniqueIds[cursor++]
        const res = await this.dispatchToSession(
          router,
          routerSessionId,
          'broadcast',
          {
            sessionId: sid,
            prompt: input.prompt,
            deliverBackToRouter: input.deliverBackToRouter ?? true,
          },
          toolCtx
        )
        if (!res.ok) {
          dispatched.push({ sessionId: sid, status: res.code, error: res.message })
        } else if (res.waitingApproval) {
          dispatched.push({
            sessionId: sid,
            dispatchId: res.dispatchId,
            runId: res.runId,
            status: 'waiting-approval',
          })
        } else {
          dispatched.push({
            sessionId: sid,
            dispatchId: res.dispatchId,
            runId: res.runId,
            status: res.queued ? 'queued' : 'running-async',
          })
        }
      }
    })
    await Promise.all(workers)

    const waitMode = input.waitMode ?? 'all'
    const idsToWait = dispatched.map((d) => d.dispatchId).filter((v): v is string => Boolean(v))
    if (waitMode === 'none' || idsToWait.length === 0) {
      return { ok: true, mode: waitMode, results: dispatched }
    }

    const waitMs = clampWaitMs(input.waitTimeoutMs)
    if (waitMode === 'any') {
      // P2-1：使用局部 AbortController 在首个胜出后立即释放其余 waiter 定时器与监听（不取消后台任务）
      const raceCtrl = new AbortController()
      const onParentAbort = () => raceCtrl.abort(toolCtx.signal.reason)
      if (toolCtx.signal.aborted) {
        raceCtrl.abort(toolCtx.signal.reason)
      } else {
        toolCtx.signal.addEventListener('abort', onParentAbort, { once: true })
      }
      try {
        const winner = await Promise.race(
          idsToWait.map((id) => this.waitForDispatch(id, waitMs, 'return-pending', raceCtrl.signal))
        )
        return {
          ok: true,
          mode: 'any',
          first: winner.env,
          timedOut: winner.timedOut,
          dispatched,
        }
      } finally {
        toolCtx.signal.removeEventListener('abort', onParentAbort)
        raceCtrl.abort()
      }
    }

    const waitRes = await this.wait(router, idsToWait, waitMs, toolCtx.signal)
    return {
      ok: true,
      mode: 'all',
      ...waitRes,
    }
  }

  async wait(
    router: RouterAgentConfig,
    dispatchIds: string[],
    waitTimeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
    signal?: AbortSignal
  ): Promise<{
    completed: AgentCommEnvelope[]
    pendingDispatchIds: string[]
    waitingApproval: AgentCommEnvelope[]
    forbiddenDispatchIds: string[]
  }> {
    const unique = Array.from(new Set(dispatchIds.filter(Boolean)))
    const ownedIds: string[] = []
    const forbiddenDispatchIds: string[] = []
    // P1-2.1：严格校验 dispatchId 归属，禁止跨路由越权读取信封
    for (const id of unique) {
      const existing = await this.deps.store.getDispatch(id)
      if (!existing) continue
      if (existing.fromRouterId !== router.id) {
        forbiddenDispatchIds.push(id)
        continue
      }
      ownedIds.push(id)
    }

    const waitMs = clampWaitMs(waitTimeoutMs)
    const outcomes = await Promise.all(
      ownedIds.map((id) => this.waitForDispatch(id, waitMs, 'return-pending', signal))
    )
    const completed: AgentCommEnvelope[] = []
    const pendingDispatchIds: string[] = []
    const waitingApproval: AgentCommEnvelope[] = []
    for (let i = 0; i < ownedIds.length; i++) {
      const o = outcomes[i]
      if (!o.env) continue
      if (isTerminalDispatchStatus(o.env.status)) {
        completed.push(o.env)
      } else if (o.env.status === 'waiting-approval') {
        waitingApproval.push(o.env)
      } else {
        pendingDispatchIds.push(ownedIds[i])
      }
    }
    return { completed, pendingDispatchIds, waitingApproval, forbiddenDispatchIds }
  }

  async readMailbox(
    router: RouterAgentConfig,
    opts?: { routerSessionId?: string; consume?: boolean }
  ): Promise<RouterMailboxMessage[]> {
    const items = await this.deps.store.listUnreadMailbox(router.id, opts?.routerSessionId)
    if (opts?.consume !== false && items.length > 0) {
      await this.deps.store.markMailboxRead(items.map((m) => m.id))
    }
    return items
  }

  async delegateRouter(
    fromRouter: RouterAgentConfig,
    fromRouterSessionId: string,
    input: {
      targetRouterId: string
      prompt: string
      waitMode?: 'sync' | 'async'
      busyPolicy?: 'queue' | 'reject'
      waitTimeoutMs?: number
      correlationId?: string
    },
    toolCtx: AgentToolContext
  ): Promise<Record<string, unknown>> {
    const maybeTarget = await this.deps.getRouter(input.targetRouterId)
    const fromParent = fromRouter.parentRouterId
      ? await this.deps.getRouter(fromRouter.parentRouterId)
      : undefined
    const scopeCheck = this.deps.scopeGuard.assertDelegateAllowed(
      fromRouter,
      input.targetRouterId,
      {
        targetRouter: maybeTarget,
        parentRouter: fromParent ?? undefined,
      }
    )
    if (!scopeCheck.ok) return scopeCheck

    const op = await this.checkOperational(input.targetRouterId)
    if (!op.ok) {
      const code =
        op.code === 'SUBROUTER_ARCHIVED' ||
        op.code === 'PARENT_ROUTER_DISABLED' ||
        op.code === 'PARENT_ROUTER_ARCHIVED' ||
        op.code === 'ROUTER_ARCHIVING'
          ? op.code
          : 'ROUTER_UNAVAILABLE'
      return {
        ok: false,
        code,
        message: op.message,
      }
    }
    const targetRouter = op.router

    // P0-4：独立维护 visitedRouterIds 防环集合（不依赖 triggerId）
    const visited = Array.from(new Set([...(toolCtx.visitedRouterIds ?? []), fromRouter.id]))
    const nextDepth = (toolCtx.depth ?? 0) + 1
    const fromLimits = this.resolveEffectiveLimits(fromRouter)
    const targetLimits = this.resolveEffectiveLimits(targetRouter)
    const maxDepth = Math.min(fromLimits.maxDelegationDepth, targetLimits.maxDelegationDepth)
    if (visited.includes(targetRouter.id) || nextDepth >= maxDepth) {
      return {
        ok: false,
        code: 'CYCLE_DETECTED',
        message: `检测到路由委托环路或超过最大委托深度 (${maxDepth})`,
        visitedRouterIds: visited,
      }
    }

    const dispatchId = makeId('dsp')
    const correlationId = input.correlationId ?? toolCtx.correlationId ?? makeId('cor')
    const traceId = toolCtx.traceId ?? makeId('trc')
    const trustLevel: RouterTrustLevel = toolCtx.trustLevel ?? 'trusted-user'
    const nextVisited = [...visited, targetRouter.id]
    const outboundPrompt =
      trustLevel === 'untrusted-trigger'
        ? renderUntrustedDelegationPrompt(
            {
              fromRouterId: fromRouter.id,
              fromRouterName: fromRouter.name,
              kind: 'delegate',
              traceId,
              correlationId,
            },
            input.prompt
          )
        : input.prompt
    const targetBusy =
      this.deps.getActiveRouterRunCount(targetRouter.id) >=
      Math.max(1, targetLimits.maxConcurrentRuns)

    // P0-4：目标路由满载时严禁同步阻塞互等（防止双 Trace A↔B 交叉死锁）
    if (targetBusy && input.busyPolicy === 'reject') {
      return {
        ok: false,
        code: 'ROUTER_BUSY',
        message: `目标路由「${targetRouter.name}」当前已达并发上限`,
      }
    }

    const asyncOnly = targetBusy || input.waitMode === 'async'
    const env: AgentCommEnvelope = {
      dispatchId,
      correlationId,
      traceId,
      depth: nextDepth,
      visitedRouterIds: nextVisited,
      trustLevel,
      fromRouterId: fromRouter.id,
      fromRouterSessionId,
      targetKind: 'router',
      targetId: targetRouter.id,
      mode: 'delegate',
      prompt: outboundPrompt,
      busyPolicy: input.busyPolicy ?? 'queue',
      onApproval: 'return-pending',
      deliverBackToRouter: asyncOnly,
      status: targetBusy ? 'queued' : 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    await this.deps.store.upsertDispatch(env)
    this.deps.onDispatchUpdated(env)

    const dispatched = await this.deps.dispatchToTargetRouter({
      targetRouter,
      fromRouter,
      fromRouterSessionId,
      prompt: outboundPrompt,
      correlationId,
      traceId,
      depth: nextDepth,
      visitedRouterIds: nextVisited,
      trustLevel,
      dispatchId,
      deliverBackToRouter: asyncOnly,
      mode: 'delegate',
    })

    if (dispatched.runId) {
      this.runIdToDispatchId.set(dispatched.runId, dispatchId)
    }

    if (asyncOnly) {
      return {
        ok: true,
        status: targetBusy ? 'queued-async' : 'running-async',
        dispatchId,
        targetRouterId: targetRouter.id,
        targetSessionId: dispatched.sessionId,
      }
    }

    const waitMs = clampWaitMs(input.waitTimeoutMs)
    const outcome = await this.waitForDispatch(
      dispatchId,
      waitMs,
      'return-pending',
      toolCtx.signal,
      () => {
        if (isToolTimeoutAbort(toolCtx.signal)) return
        if (dispatched.runId) {
          void this.deps.ctx.agent.cancelRun(dispatched.runId).catch(() => undefined)
        }
        void this.finalizeDispatchWithoutRun(dispatchId, 'cancelled', { error: '上级路由已取消' })
      }
    )

    const downgradedByTimeout =
      outcome.timedOut || (outcome.aborted && isToolTimeoutAbort(toolCtx.signal))
    if (downgradedByTimeout && outcome.env && !isTerminalDispatchStatus(outcome.env.status)) {
      outcome.env.deliverBackToRouter = true
      outcome.env.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(outcome.env)
      return {
        ok: true,
        status: 'running-async',
        dispatchId,
        targetRouterId: targetRouter.id,
        targetSessionId: dispatched.sessionId,
      }
    }

    const finalEnv = outcome.env
    return {
      ok: finalEnv?.status === 'completed',
      status: finalEnv?.status ?? 'error',
      dispatchId,
      targetRouterId: targetRouter.id,
      targetSessionId: dispatched.sessionId,
      resultText: finalEnv?.resultText,
      error: finalEnv?.error,
    }
  }

  async reportToParent(
    subRouter: RouterAgentConfig,
    _subRouterSessionId: string,
    input: {
      kind?: 'progress' | 'blocker' | 'question' | 'result'
      summary: string
      content: string
      urgent?: boolean
    },
    toolCtx: AgentToolContext
  ): Promise<Record<string, unknown>> {
    if (!subRouter.parentRouterId) {
      return {
        ok: false,
        code: 'NOT_A_SUBROUTER',
        message: '仅受控子路由可调用 router.parent.report',
      }
    }
    const parentId = subRouter.parentRouterId
    const parentCfg = await this.deps.getRouter(parentId)
    const kindPrefixMap: Record<NonNullable<typeof input.kind>, string> = {
      progress: '[进度]',
      blocker: '[阻塞]',
      question: '[请示]',
      result: '[结果]',
    }
    const rawSummary = input.summary.trim()
    const prefix = input.kind ? kindPrefixMap[input.kind] : ''
    const hasExistingTag = /^\s*\[(?:进度|阻塞|请示|结果|progress|blocker|question|result)\]/i.test(
      rawSummary
    )
    const formattedSummary = prefix && !hasExistingTag ? `${prefix} ${rawSummary}` : rawSummary
    const trustLevel: RouterTrustLevel = toolCtx.trustLevel ?? 'trusted-user'

    const msg = await this.deps.store.pushMailbox({
      routerId: parentId,
      routerSessionId: parentCfg?.persistentSessionId || undefined,
      fromKind: 'router',
      fromId: subRouter.id,
      fromRouterName: subRouter.name,
      ...(input.kind ? { reportKind: input.kind } : {}),
      correlationId: toolCtx.correlationId,
      traceId: toolCtx.traceId,
      trustLevel,
      summary: formattedSummary,
      content: input.content,
    })

    const parentOp = await this.checkOperational(parentId)
    if (!parentOp.ok) {
      return {
        ok: true,
        messageId: msg.id,
        parentInactive: true,
        woken: false,
        parentStatusCode: parentOp.code,
      }
    }

    const shouldWake =
      input.urgent === true || input.kind === 'blocker' || input.kind === 'question'
    if (shouldWake) {
      this.deps.scheduleMailboxWakeup(parentId, parentOp.router.persistentSessionId || undefined)
    }
    return {
      ok: true,
      messageId: msg.id,
      woken: shouldWake,
    }
  }

  async askParent(
    subRouter: RouterAgentConfig,
    subRouterSessionId: string,
    input: {
      prompt: string
      waitMode?: 'sync' | 'async'
      waitTimeoutMs?: number
      correlationId?: string
    },
    toolCtx: AgentToolContext
  ): Promise<Record<string, unknown>> {
    if (!subRouter.parentRouterId) {
      return {
        ok: false,
        code: 'NOT_A_SUBROUTER',
        message: '仅受控子路由可调用 router.parent.ask',
      }
    }
    const parentId = subRouter.parentRouterId
    // 守卫 ①：先检父路由可用性，停用/归档立即快失败并映射为 PARENT_ROUTER_* 错误码
    const parentOp = await this.checkOperational(parentId)
    if (!parentOp.ok) {
      const code =
        parentOp.code === 'ROUTER_DISABLED' || parentOp.code === 'NOT_FOUND'
          ? 'PARENT_ROUTER_DISABLED'
          : parentOp.code === 'SUBROUTER_ARCHIVED'
            ? 'PARENT_ROUTER_ARCHIVED'
            : parentOp.code
      return {
        ok: false,
        code,
        message: `${parentOp.message}；如需留痕请改用 router.parent.report`,
      }
    }
    const parentRouter = parentOp.router
    const trustLevel: RouterTrustLevel = toolCtx.trustLevel ?? 'trusted-user'
    const correlationId = input.correlationId ?? toolCtx.correlationId ?? makeId('cor')
    const traceId = toolCtx.traceId ?? makeId('trc')
    const visited = Array.from(new Set(toolCtx.visitedRouterIds ?? []))

    // 守卫 ②：命中 visitedRouterIds（含异步委托链）降级 Mailbox 并必调 scheduleMailboxWakeup
    if (visited.includes(parentRouter.id)) {
      const msg = await this.deps.store.pushMailbox({
        routerId: parentRouter.id,
        routerSessionId: parentRouter.persistentSessionId || undefined,
        fromKind: 'router',
        fromId: subRouter.id,
        fromRouterName: subRouter.name,
        reportKind: 'question',
        correlationId,
        traceId,
        trustLevel,
        summary: `[请示] 来自子路由「${subRouter.name}」的协同请示`,
        content: input.prompt,
      })
      this.deps.scheduleMailboxWakeup(
        parentRouter.id,
        parentRouter.persistentSessionId || undefined
      )
      return {
        ok: true,
        status: 'delivered-to-parent-mailbox',
        messageId: msg.id,
        note: '已投递至父路由收件箱，请勿同回合重试',
      }
    }

    const outboundPrompt =
      trustLevel === 'untrusted-trigger'
        ? renderUntrustedDelegationPrompt(
            {
              fromRouterId: subRouter.id,
              fromRouterName: subRouter.name,
              kind: 'ask-parent',
              traceId,
              correlationId,
            },
            input.prompt
          )
        : input.prompt

    const nextDepth = (toolCtx.depth ?? 0) + 1
    const subLimits = this.resolveEffectiveLimits(subRouter)
    const parentLimits = this.resolveEffectiveLimits(parentRouter)
    const maxDepth = Math.min(subLimits.maxDelegationDepth, parentLimits.maxDelegationDepth)
    if (nextDepth >= maxDepth) {
      return {
        ok: false,
        code: 'CYCLE_DETECTED',
        message: `超过最大委托深度 (${maxDepth})`,
        depth: nextDepth,
        maxDelegationDepth: maxDepth,
      }
    }
    // 转发时必带双 ID，防止父路由在该回合内反向 delegate_router 回子路由造成死锁
    const nextVisited = Array.from(new Set([...visited, subRouter.id, parentRouter.id]))
    const parentBusy =
      this.deps.getActiveRouterRunCount(parentRouter.id) >=
      Math.max(1, parentLimits.maxConcurrentRuns)
    // 守卫 ③：父满载或显式异步时降级异步排队
    const asyncOnly = parentBusy || input.waitMode === 'async'
    const dispatchId = makeId('dsp')
    const env: AgentCommEnvelope = {
      dispatchId,
      correlationId,
      traceId,
      depth: nextDepth,
      visitedRouterIds: nextVisited,
      trustLevel,
      fromRouterId: subRouter.id,
      fromRouterSessionId: subRouterSessionId,
      targetKind: 'router',
      targetId: parentRouter.id,
      mode: 'ask-parent',
      prompt: outboundPrompt,
      busyPolicy: 'queue',
      onApproval: 'return-pending',
      deliverBackToRouter: asyncOnly,
      status: parentBusy ? 'queued' : 'running',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    await this.deps.store.upsertDispatch(env)
    this.deps.onDispatchUpdated(env)

    const dispatched = await this.deps.dispatchToTargetRouter({
      targetRouter: parentRouter,
      fromRouter: subRouter,
      fromRouterSessionId: subRouterSessionId,
      prompt: outboundPrompt,
      correlationId,
      traceId,
      depth: nextDepth,
      visitedRouterIds: nextVisited,
      trustLevel,
      dispatchId,
      deliverBackToRouter: asyncOnly,
      mode: 'ask-parent',
    })

    if (dispatched.runId) {
      this.runIdToDispatchId.set(dispatched.runId, dispatchId)
    }

    if (asyncOnly) {
      return {
        ok: true,
        status: parentBusy ? 'queued-async' : 'running-async',
        dispatchId,
        targetRouterId: parentRouter.id,
        targetSessionId: dispatched.sessionId,
      }
    }

    // 守卫 ④：独立入口且父空闲，同步等待；超时平滑降级 running-async 并置 deliverBackToRouter = true
    const waitMs = clampWaitMs(input.waitTimeoutMs)
    const outcome = await this.waitForDispatch(
      dispatchId,
      waitMs,
      'return-pending',
      toolCtx.signal,
      () => {
        if (isToolTimeoutAbort(toolCtx.signal)) return
        if (dispatched.runId) {
          void this.deps.ctx.agent.cancelRun(dispatched.runId).catch(() => undefined)
        }
        void this.finalizeDispatchWithoutRun(dispatchId, 'cancelled', { error: '子路由已取消请示' })
      }
    )

    const downgradedByTimeout =
      outcome.timedOut || (outcome.aborted && isToolTimeoutAbort(toolCtx.signal))
    if (downgradedByTimeout && outcome.env && !isTerminalDispatchStatus(outcome.env.status)) {
      outcome.env.deliverBackToRouter = true
      outcome.env.updatedAt = Date.now()
      await this.deps.store.upsertDispatch(outcome.env)
      return {
        ok: true,
        status: 'running-async',
        dispatchId,
        targetRouterId: parentRouter.id,
        targetSessionId: dispatched.sessionId,
      }
    }

    const finalEnv = outcome.env
    return {
      ok: finalEnv?.status === 'completed',
      status: finalEnv?.status ?? 'error',
      dispatchId,
      targetRouterId: parentRouter.id,
      targetSessionId: dispatched.sessionId,
      resultText: finalEnv?.resultText,
      error: finalEnv?.error,
    }
  }

  async reportFromWorker(input: {
    sessionId: string
    routerId?: string
    correlationId?: string
    traceId?: string
    trustLevel?: RouterTrustLevel
    kind?: 'progress' | 'blocker' | 'question' | 'result'
    summary: string
    content: string
    urgent?: boolean
  }): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    let targetRouterId = input.routerId
    let targetRouterSessionId: string | undefined
    const dispatches = await this.deps.store.listDispatches({ limit: 200 })
    if (input.correlationId) {
      const matched = dispatches.find(
        (d) =>
          d.correlationId === input.correlationId &&
          d.targetKind === 'session' &&
          d.targetId === input.sessionId
      )
      if (matched) {
        targetRouterId ??= matched.fromRouterId
        targetRouterSessionId = matched.fromRouterSessionId || undefined
      }
    }
    if (targetRouterId && !targetRouterSessionId) {
      const fallbackDispatch = dispatches.find(
        (d) =>
          d.fromRouterId === targetRouterId &&
          d.targetKind === 'session' &&
          d.targetId === input.sessionId &&
          Boolean(d.fromRouterSessionId)
      )
      if (fallbackDispatch) {
        targetRouterSessionId = fallbackDispatch.fromRouterSessionId || undefined
      } else {
        const routerCfg = await this.deps.getRouter(targetRouterId)
        targetRouterSessionId = routerCfg?.persistentSessionId || undefined
      }
    }
    if (!targetRouterId) {
      return { ok: false, error: '当前会话未关联任何父路由 Agent' }
    }

    const kindPrefixMap: Record<NonNullable<typeof input.kind>, string> = {
      progress: '[进度]',
      blocker: '[阻塞]',
      question: '[请示]',
      result: '[结果]',
    }
    const rawSummary = input.summary.trim()
    const prefix = input.kind ? kindPrefixMap[input.kind] : ''
    const hasExistingTag = /^\s*\[(?:进度|阻塞|请示|结果|progress|blocker|question|result)\]/i.test(
      rawSummary
    )
    const formattedSummary = prefix && !hasExistingTag ? `${prefix} ${rawSummary}` : rawSummary
    const shouldWake =
      input.urgent ?? (input.kind === 'blocker' || input.kind === 'question')
    const sessionMeta = await this.deps.ctx.agent
      .listSessions()
      .then((list) => list.find((s) => s.id === input.sessionId) ?? null)
      .catch(() => null)

    const msg = await this.deps.store.pushMailbox({
      routerId: targetRouterId,
      routerSessionId: targetRouterSessionId,
      fromKind: 'worker',
      fromId: input.sessionId,
      correlationId: input.correlationId,
      traceId: input.traceId,
      trustLevel: input.trustLevel ?? 'trusted-user',
      summary: formattedSummary,
      content: input.content,
      ...(sessionMeta?.groupId ? { groupId: sessionMeta.groupId } : {}),
      ...(sessionMeta?.tabOrder !== undefined ? { tabOrder: sessionMeta.tabOrder } : {}),
      ...(sessionMeta?.tabLabel ? { tabLabel: sessionMeta.tabLabel } : {}),
    })
    if (shouldWake) {
      this.deps.scheduleMailboxWakeup(targetRouterId, targetRouterSessionId)
    }
    return { ok: true, messageId: msg.id }
  }
}
