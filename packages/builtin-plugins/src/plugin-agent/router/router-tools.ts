import type { Context } from '@deepseek-ai/cordis'
import type {
  RouterAgentConfig,
  RouterSkillDetail,
  RouterSkillMeta,
  TriggerInstanceConfig,
} from '@superagent/shared'
import type { AgentTool, AgentToolContext } from '@superagent/host-kernel'
import type { ScopeGuard } from './scope-guard'
import type { AgentCommBus } from './comm-bus'
import type { TriggerProviderRegistry } from './trigger-registry'

export interface RouterToolHostDeps {
  ctx: Context
  scopeGuard: ScopeGuard
  commBus: AgentCommBus
  triggerRegistry: TriggerProviderRegistry
  getRouter(id: string): Promise<RouterAgentConfig | null>
  listTriggers(routerId?: string): Promise<Array<TriggerInstanceConfig & { runtime?: unknown }>>
  createTrigger(
    input: Omit<TriggerInstanceConfig, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }
  ): Promise<TriggerInstanceConfig>
  updateTrigger(
    id: string,
    patch: Partial<TriggerInstanceConfig>
  ): Promise<TriggerInstanceConfig | null>
  toggleTrigger(id: string, enabled: boolean): Promise<TriggerInstanceConfig | null>
  deleteTrigger(id: string): Promise<boolean>
  probeTrigger(id: string, opts?: { dryRun?: boolean }): Promise<unknown>
  notifyUser(args: {
    routerId: string
    title: string
    message: string
    level?: 'info' | 'warning' | 'error'
    sessionId?: string
  }): void
  listSkills(
    routerId: string,
    opts?: { includeDisabled?: boolean; query?: string; tag?: string }
  ): Promise<RouterSkillMeta[]>
  readSkill(
    skillId: string,
    routerId: string
  ): Promise<{ ok: true; skill: RouterSkillDetail } | { ok: false; code: string; message: string }>
}

const COMM_LONG_TIMEOUT_MS = 300_000

export function registerRouterTools(deps: RouterToolHostDeps): () => void {
  const disposers: Array<() => void> = []

  const add = <T = Record<string, unknown>>(tool: AgentTool<T, unknown>) => {
    disposers.push(deps.ctx.agent.registerTool(tool as AgentTool))
  }

  async function requireRouter(
    toolCtx: AgentToolContext
  ): Promise<{ ok: true; router: RouterAgentConfig } | { ok: false; code: string; message: string }> {
    if (!toolCtx.routerId) {
      return { ok: false, code: 'ROUTER_CONTEXT_REQUIRED', message: '仅路由 Agent 可调用该工具' }
    }
    const router = await deps.getRouter(toolCtx.routerId)
    if (!router) {
      return { ok: false, code: 'ROUTER_NOT_FOUND', message: `未找到路由 ${toolCtx.routerId}` }
    }
    return { ok: true, router }
  }

  // ---- Workspace Tools (5) ----

  add({
    name: 'router.workspace.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出当前路由范围（scope）内的全部工作区',
    inputSchema: { type: 'object', properties: {} },
    execute: async (_input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const all = await deps.ctx.agent.listWorkspaces()
      const scoped = await deps.scopeGuard.filterWorkspacesInScope(r.router, all)
      const sessions = await deps.ctx.agent.listSessions()
      return scoped.map((ws) => ({
        ...ws,
        sessionCount: sessions.filter(
          (s) => !s.archived && s.workspaceId === ws.id && s.sessionKind !== 'router'
        ).length,
        activeCount: sessions.filter(
          (s) =>
            !s.archived &&
            s.workspaceId === ws.id &&
            s.sessionKind !== 'router' &&
            deps.ctx.agent.getSessionRunStatus(s.id).status !== 'idle'
        ).length,
      }))
    },
  })

  add<{ workspaceId: string }>({
    name: 'router.workspace.inspect',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '查看指定工作区详情、会话列表、运行态及待审批数',
    inputSchema: {
      type: 'object',
      required: ['workspaceId'],
      properties: { workspaceId: { type: 'string' } },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
      if (!wsCheck.ok) return wsCheck
      const sessions = (await deps.ctx.agent.listSessions()).filter(
        (s) => !s.archived && s.workspaceId === input.workspaceId && s.sessionKind !== 'router'
      )
      const approvals = deps.ctx.agent
        .listPendingApprovals()
        .filter((a) => sessions.some((s) => s.id === a.sessionId))
      return {
        workspace: wsCheck.value,
        sessions: sessions.map((s) => ({
          ...s,
          runStatus: deps.ctx.agent.getSessionRunStatus(s.id),
        })),
        pendingApprovalCount: approvals.length,
      }
    },
  })

  add<{
    name: string
    rootPath?: string
    color?: string
    tags?: string[]
    description?: string
    defaultRuntimeId?: string
    defaultModelId?: string
  }>({
    name: 'router.workspace.create',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '在路由允许的根目录白名单内新建工作区并标记 ownerRouterId',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string' },
        rootPath: { type: 'string' },
        color: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        description: { type: 'string' },
        defaultRuntimeId: { type: 'string' },
        defaultModelId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const pathCheck = await deps.scopeGuard.assertPathAllowedForCreate(r.router, input.rootPath)
      if (!pathCheck.ok) return pathCheck
      const ws = await deps.ctx.agent.createWorkspace({
        ...input,
        ownerRouterId: r.router.id,
      })
      return { ok: true, workspace: ws }
    },
  })

  add<{
    workspaceId: string
    name?: string
    tags?: string[]
    description?: string
    color?: string
    defaultRuntimeId?: string
    defaultModelId?: string
  }>({
    name: 'router.workspace.update',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '更新范围内工作区的名称、标签、描述或默认模型',
    inputSchema: {
      type: 'object',
      required: ['workspaceId'],
      properties: {
        workspaceId: { type: 'string' },
        name: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
        description: { type: 'string' },
        color: { type: 'string' },
        defaultRuntimeId: { type: 'string' },
        defaultModelId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
      if (!wsCheck.ok) return wsCheck
      const { workspaceId, ...patch } = input
      const updated = await deps.ctx.agent.updateWorkspace(workspaceId, patch)
      return { ok: Boolean(updated), workspace: updated }
    },
  })

  add<{ workspaceId: string; deleteSessions?: boolean }>({
    name: 'router.workspace.delete',
    source: 'builtin',
    visibility: 'router',
    risk: 'dangerous',
    description: '删除范围内工作区（危险操作，始终需要人工审批）',
    inputSchema: {
      type: 'object',
      required: ['workspaceId'],
      properties: {
        workspaceId: { type: 'string' },
        deleteSessions: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
      if (!wsCheck.ok) return wsCheck
      const ok = await deps.ctx.agent.deleteWorkspace(input.workspaceId, {
        deleteSessions: input.deleteSessions,
      })
      return { ok, workspaceId: input.workspaceId }
    },
  })

  // ---- Runtime & Subagent Discovery Tools (2) ----

  async function resolveConfiguredSubagents() {
    const [cfg, runtimes] = await Promise.all([
      deps.ctx.agent.getConfig().catch(() => null),
      deps.ctx.agent.listRuntimes().catch(() => []),
    ])
    const llmSvc = deps.ctx.get('llm')
    const llmProviders = llmSvc ? llmSvc.listProviders() : []
    const profiles = Array.isArray(cfg?.agents?.subagents) ? cfg!.agents.subagents : []
    return profiles.map((p) => {
      const isAcp = p.providerKind === 'acp'
      const runtimeId = isAcp ? p.providerId : 'builtin'
      let available = p.enabled !== false
      let unavailableReason: string | undefined
      let providerLabel = p.providerId

      if (isAcp) {
        const rt = runtimes.find((item) => item.id === p.providerId)
        if (!rt) {
          available = false
          unavailableReason = `未找到 ACP 运行时: ${p.providerId}`
        } else {
          providerLabel = rt.label
          if (!rt.enabled || !rt.available) {
            available = false
            unavailableReason = rt.reason || `ACP 运行时 ${p.providerId} 当前未启用或不可用`
          }
        }
      } else {
        const prov = llmProviders.find((item) => item.id === p.providerId)
        if (!prov) {
          available = false
          unavailableReason = `未找到模型 API 提供商: ${p.providerId}`
        } else {
          providerLabel = prov.label
          if (prov.enabled === false) {
            available = false
            unavailableReason = `模型 API 提供商 ${prov.label} 已停用`
          }
        }
      }

      if (p.enabled === false) {
        available = false
        unavailableReason = '该子智能体已在设置中停用'
      }

      return {
        id: p.id,
        name: p.name,
        description: p.description,
        providerKind: p.providerKind,
        providerId: p.providerId,
        providerLabel,
        modelId: p.modelId,
        reasoningEffort: p.reasoningEffort ?? 'default',
        runtimeId,
        enabled: p.enabled !== false,
        available,
        ...(unavailableReason ? { unavailableReason } : {}),
        capabilities: isAcp
          ? {
              desktopTools: true,
              fileRead: true,
              dirList: true,
              shellExec: true,
              codeEdit: true,
              hostMcp: true,
            }
          : {
              desktopTools: true,
              fileRead: true,
              dirList: true,
              shellExec: true,
              codeEdit: false,
              hostMcp: false,
            },
      }
    })
  }

  add({
    name: 'router.subagent.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出「设置 → 智能体 → 子智能体设置」中已配置的子智能体（含用途描述、提供商、模型、思考强度与可用性）。创建子会话前必须先查看此列表并选择 subagentId',
    inputSchema: { type: 'object', properties: {} },
    execute: async (_input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const subagents = await resolveConfiguredSubagents()
      return {
        count: subagents.length,
        enabledCount: subagents.filter((s) => s.enabled && s.available).length,
        subagents,
      }
    },
  })

  add({
    name: 'router.runtime.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出可用的智体运行时（内置桌面智体与外部 ACP 编码代理）、启停状态与能力说明（注意：路由创建子会话仅允许通过 router.session.create({ subagentId }) 从已配置子智能体中选择）',
    inputSchema: { type: 'object', properties: {} },
    execute: async (_input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const [runtimes, cfg, configuredSubagents] = await Promise.all([
        deps.ctx.agent.listRuntimes(),
        deps.ctx.agent.getConfig().catch(() => null),
        resolveConfiguredSubagents(),
      ])
      const enriched = runtimes.map((rt) => {
        const isBuiltin = rt.kind === 'builtin'
        return {
          ...rt,
          capabilities: isBuiltin
            ? {
                desktopTools: true,
                fileRead: true,
                dirList: true,
                shellExec: true,
                codeEdit: false,
                hostMcp: false,
              }
            : {
                desktopTools: true,
                fileRead: true,
                dirList: true,
                shellExec: true,
                codeEdit: true,
                hostMcp: true,
              },
          recommendedFor: isBuiltin
            ? '桌面窗口操控、插件挂件与轻量只读文件/单命令排查（受审批控制）'
            : '仓库代码阅读与修改、Git/CI 诊断、多步终端命令与工程任务',
        }
      })
      const firstCoding = enriched.find(
        (rt) => rt.kind === 'external' && rt.enabled && rt.available
      )
      return {
        defaultRuntimeId: cfg?.defaultRuntime || 'builtin',
        recommendedCodingRuntimeId: firstCoding?.id ?? 'builtin',
        note: '创建子会话必须调用 router.session.create({ subagentId })，且只能从 configuredSubagents 中选择已启用且可用的 subagentId。',
        configuredSubagents,
        runtimes: enriched,
      }
    },
  })

  // ---- Session Tools (6) ----

  add<{ workspaceId?: string; status?: 'running' | 'waiting-approval' | 'idle'; limit?: number }>({
    name: 'router.session.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出当前路由范围内的普通工作区会话（自动过滤路由自身会话）',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string' },
        status: { type: 'string', enum: ['running', 'waiting-approval', 'idle'] },
        limit: { type: 'number' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      if (input.workspaceId) {
        const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
        if (!wsCheck.ok) return wsCheck
      }
      const allWs = await deps.ctx.agent.listWorkspaces()
      const allowedWsIds = new Set(
        (await deps.scopeGuard.filterWorkspacesInScope(r.router, allWs)).map((w) => w.id)
      )
      const sessions = await deps.ctx.agent.listSessions()
      const filtered = sessions
        .filter((s) => {
          if (s.archived || s.sessionKind === 'router') return false
          if (input.workspaceId && s.workspaceId !== input.workspaceId) return false
          if (s.workspaceId) return allowedWsIds.has(s.workspaceId)
          return r.router.scope.mode === 'all' || r.router.scope.includeUngrouped === true
        })
        .map((s) => ({
          ...s,
          runStatus: deps.ctx.agent.getSessionRunStatus(s.id),
        }))
        .filter((s) => !input.status || s.runStatus.status === input.status)
      const limit = input.limit && input.limit > 0 ? Math.min(200, input.limit) : 50
      return filtered.slice(0, limit)
    },
  })

  add<{ sessionId: string; limit?: number; summaryOnly?: boolean }>({
    name: 'router.session.inspect',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '读取范围内普通会话的近期消息摘要或详情',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        limit: { type: 'number' },
        summaryOnly: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const sesCheck = await deps.scopeGuard.assertSessionInScope(r.router, input.sessionId)
      if (!sesCheck.ok) return sesCheck
      const detail = await deps.ctx.agent.getSession(input.sessionId)
      if (!detail) return { ok: false, code: 'NOT_FOUND', message: '会话不存在' }
      const limit = Math.max(1, Math.min(50, input.limit ?? 10))
      const recent = detail.messages
        .filter((m) => m.kind !== 'summary' && m.role !== 'tool')
        .slice(-limit)
        .map((m) => ({
          id: m.id,
          role: m.role,
          createdAt: m.createdAt,
          provenance: m.provenance,
          content: input.summaryOnly ? m.content.slice(0, 200) : m.content,
        }))
      return {
        meta: {
          id: detail.id,
          title: detail.title,
          workspaceId: detail.workspaceId,
          runtimeId: detail.runtimeId,
          ...(detail.subagentId ? { subagentId: detail.subagentId } : {}),
          ...(detail.subagentName ? { subagentName: detail.subagentName } : {}),
          ...(detail.providerKind ? { providerKind: detail.providerKind } : {}),
          ...(detail.providerId ? { providerId: detail.providerId } : {}),
          ...(detail.modelId ? { modelId: detail.modelId } : {}),
          ...(detail.reasoningEffort ? { reasoningEffort: detail.reasoningEffort } : {}),
          messageCount: detail.messageCount,
          runStatus: deps.ctx.agent.getSessionRunStatus(detail.id),
        },
        messages: recent,
      }
    },
  })

  add<{ subagentId: string; workspaceId?: string; title?: string; tags?: string[] }>({
    name: 'router.session.create',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description:
      '在范围内工作区新建普通工作区会话。必须传入已在「设置 → 智能体 → 子智能体设置」中配置并启用的 subagentId，不可自行指定其他运行时或模型。',
    inputSchema: {
      type: 'object',
      required: ['subagentId'],
      properties: {
        subagentId: {
          type: 'string',
          description: '子智能体 ID（来自 router.subagent.list 或 <available_subagents>）',
        },
        workspaceId: { type: 'string' },
        title: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      if (input.workspaceId) {
        const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
        if (!wsCheck.ok) return wsCheck
      } else if (r.router.scope.mode !== 'all' && !r.router.scope.includeUngrouped) {
        return {
          ok: false,
          code: 'OUT_OF_SCOPE',
          message: '当前路由无权创建未分组会话，请指定范围内 workspaceId',
        }
      }

      const subagents = await resolveConfiguredSubagents()
      const enabledSubagents = subagents.filter((s) => s.enabled)
      const availableSubagents = subagents.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        providerKind: s.providerKind,
        providerId: s.providerId,
        modelId: s.modelId,
        reasoningEffort: s.reasoningEffort,
        enabled: s.enabled,
        available: s.available,
        ...(s.unavailableReason ? { unavailableReason: s.unavailableReason } : {}),
      }))

      if (enabledSubagents.length === 0) {
        return {
          ok: false,
          code: 'NO_SUBAGENTS_CONFIGURED',
          message:
            '尚未在「设置 → 智能体 → 子智能体设置」中配置任何已启用的子智能体，无法创建子会话，请先通知用户在设置页添加。',
          availableSubagents,
        }
      }

      const requestedId = String(input.subagentId ?? '').trim()
      if (!requestedId) {
        return {
          ok: false,
          code: 'SUBAGENT_REQUIRED',
          message: '创建子会话必须指定已配置的 subagentId。',
          availableSubagents,
        }
      }

      const matched = subagents.find((s) => s.id === requestedId)
      if (!matched) {
        return {
          ok: false,
          code: 'SUBAGENT_NOT_FOUND',
          message: `未找到子智能体: ${requestedId}。仅允许从「设置 → 智能体 → 子智能体设置」中选择。`,
          availableSubagents,
        }
      }

      if (!matched.enabled) {
        return {
          ok: false,
          code: 'SUBAGENT_DISABLED',
          message: `子智能体「${matched.name}」(${matched.id}) 已停用，请改选其他已启用的子智能体或通知用户开启。`,
          availableSubagents,
        }
      }

      if (!matched.available) {
        return {
          ok: false,
          code: 'SUBAGENT_UNAVAILABLE',
          message: `子智能体「${matched.name}」(${matched.id}) 当前不可用：${matched.unavailableReason || '关联提供商或运行时不可用'}`,
          availableSubagents,
        }
      }

      const created = await deps.ctx.agent.createSession({
        title: input.title?.trim() || matched.name,
        runtimeId: matched.runtimeId,
        workspaceId: input.workspaceId,
        sessionKind: 'worker',
        parentRouterId: r.router.id,
        subagentId: matched.id,
        subagentName: matched.name,
        providerKind: matched.providerKind,
        providerId: matched.providerId,
        modelId: matched.modelId,
        ...(matched.reasoningEffort ? { reasoningEffort: matched.reasoningEffort } : {}),
        tags: input.tags,
      })
      return { ok: true, session: created }
    },
  })

  add<{
    sessionId: string
    title?: string
    pinned?: boolean
    unread?: boolean
    workspaceId?: string | null
  }>({
    name: 'router.session.update',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '重命名、置顶、标未读或跨范围内工作区移动普通会话（禁止操作路由会话）',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        title: { type: 'string' },
        pinned: { type: 'boolean' },
        unread: { type: 'boolean' },
        workspaceId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const sesCheck = await deps.scopeGuard.assertSessionInScope(r.router, input.sessionId)
      if (!sesCheck.ok) return sesCheck
      if (input.workspaceId !== undefined) {
        if (input.workspaceId) {
          const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
          if (!wsCheck.ok) return wsCheck
        } else if (r.router.scope.mode !== 'all' && !r.router.scope.includeUngrouped) {
          return {
            ok: false,
            code: 'OUT_OF_SCOPE',
            message: '当前路由无权将会话移入未分组',
          }
        }
        await deps.ctx.agent.moveSessionToWorkspace(input.sessionId, input.workspaceId || null)
      }
      if (input.title !== undefined) await deps.ctx.agent.renameSession(input.sessionId, input.title)
      if (input.pinned !== undefined) await deps.ctx.agent.pinSession(input.sessionId, input.pinned)
      if (input.unread !== undefined) {
        await deps.ctx.agent.setSessionUnread(input.sessionId, input.unread)
      }
      const latest = await deps.ctx.agent.getSession(input.sessionId)
      return { ok: Boolean(latest), session: latest }
    },
  })

  add<{ sessionId: string }>({
    name: 'router.session.cancel',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '中止指定普通会话的活跃运行',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: { sessionId: { type: 'string' } },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const sesCheck = await deps.scopeGuard.assertSessionInScope(r.router, input.sessionId)
      if (!sesCheck.ok) return sesCheck
      const st = deps.ctx.agent.getSessionRunStatus(input.sessionId)
      if (!st.activeRunId) {
        return { ok: true, cancelled: false, message: '会话当前无活跃运行' }
      }
      const ok = await deps.ctx.agent.cancelRun(st.activeRunId)
      return { ok, cancelled: ok, runId: st.activeRunId }
    },
  })

  add<{ sessionId: string }>({
    name: 'router.session.delete',
    source: 'builtin',
    visibility: 'router',
    risk: 'dangerous',
    description: '删除指定普通会话（危险操作，始终需要人工审批）',
    inputSchema: {
      type: 'object',
      required: ['sessionId'],
      properties: { sessionId: { type: 'string' } },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const sesCheck = await deps.scopeGuard.assertSessionInScope(r.router, input.sessionId)
      if (!sesCheck.ok) return sesCheck
      const ok = await deps.ctx.agent.deleteSession(input.sessionId)
      return { ok, sessionId: input.sessionId }
    },
  })

  // ---- Communication Tools (6) ----

  add<{
    sessionId: string
    prompt: string
    busyPolicy?: 'queue' | 'reject' | 'interrupt'
    onApproval?: 'return-pending' | 'wait'
    waitTimeoutMs?: number
    correlationId?: string
  }>({
    name: 'router.comm.ask',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    timeoutMs: COMM_LONG_TIMEOUT_MS,
    description: '同步派发任务给普通会话并等待结果；超时平滑降级为 running-async 不抛错，待审批按 onApproval 短路',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'prompt'],
      properties: {
        sessionId: { type: 'string' },
        prompt: { type: 'string' },
        busyPolicy: { type: 'string', enum: ['queue', 'reject', 'interrupt'] },
        onApproval: { type: 'string', enum: ['return-pending', 'wait'] },
        waitTimeoutMs: { type: 'number' },
        correlationId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.commBus.ask(r.router, toolCtx.sessionId, input, toolCtx)
    },
  })

  add<{
    sessionId: string
    prompt: string
    busyPolicy?: 'queue' | 'reject' | 'interrupt'
    deliverBackToRouter?: boolean
    correlationId?: string
  }>({
    name: 'router.comm.send',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '异步派发任务给普通会话并立即返回 dispatchId；完成后回执投递至源路由 Mailbox',
    inputSchema: {
      type: 'object',
      required: ['sessionId', 'prompt'],
      properties: {
        sessionId: { type: 'string' },
        prompt: { type: 'string' },
        busyPolicy: { type: 'string', enum: ['queue', 'reject', 'interrupt'] },
        deliverBackToRouter: { type: 'boolean' },
        correlationId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.commBus.send(r.router, toolCtx.sessionId, input, toolCtx)
    },
  })

  add<{
    sessionIds: string[]
    prompt: string
    waitMode?: 'all' | 'any' | 'none'
    concurrency?: number
    waitTimeoutMs?: number
    deliverBackToRouter?: boolean
  }>({
    name: 'router.comm.broadcast',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    timeoutMs: COMM_LONG_TIMEOUT_MS,
    description: '并发向多个普通会话广播派发任务，超时部分平滑降级为 running-async',
    inputSchema: {
      type: 'object',
      required: ['sessionIds', 'prompt'],
      properties: {
        sessionIds: { type: 'array', items: { type: 'string' } },
        prompt: { type: 'string' },
        waitMode: { type: 'string', enum: ['all', 'any', 'none'] },
        concurrency: { type: 'number' },
        waitTimeoutMs: { type: 'number' },
        deliverBackToRouter: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.commBus.broadcast(r.router, toolCtx.sessionId, input, toolCtx)
    },
  })

  add<{ dispatchIds: string[]; waitTimeoutMs?: number }>({
    name: 'router.comm.wait',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    timeoutMs: COMM_LONG_TIMEOUT_MS,
    description: '等待一个或多个异步 dispatchId 完成并收集回执',
    inputSchema: {
      type: 'object',
      required: ['dispatchIds'],
      properties: {
        dispatchIds: { type: 'array', items: { type: 'string' } },
        waitTimeoutMs: { type: 'number' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.commBus.wait(r.router, input.dispatchIds, input.waitTimeoutMs, toolCtx.signal)
    },
  })

  add<{ consume?: boolean }>({
    name: 'router.comm.read_mailbox',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '读取并默认消费当前路由收件箱中的未读消息与异步任务回执',
    inputSchema: {
      type: 'object',
      properties: {
        consume: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const messages = await deps.commBus.readMailbox(r.router, {
        routerSessionId: toolCtx.sessionId,
        consume: input.consume,
      })
      return { ok: true, count: messages.length, messages }
    },
  })

  add<{
    targetRouterId: string
    prompt: string
    waitMode?: 'sync' | 'async'
    busyPolicy?: 'queue' | 'reject'
    waitTimeoutMs?: number
    correlationId?: string
  }>({
    name: 'router.comm.delegate_router',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    timeoutMs: COMM_LONG_TIMEOUT_MS,
    description: '在 delegateToRouterIds 白名单内向另一路由委托任务（自动防环，目标满载时不阻塞互等）',
    inputSchema: {
      type: 'object',
      required: ['targetRouterId', 'prompt'],
      properties: {
        targetRouterId: { type: 'string' },
        prompt: { type: 'string' },
        waitMode: { type: 'string', enum: ['sync', 'async'] },
        busyPolicy: { type: 'string', enum: ['queue', 'reject'] },
        waitTimeoutMs: { type: 'number' },
        correlationId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.commBus.delegateRouter(r.router, toolCtx.sessionId, input, toolCtx)
    },
  })

  // ---- Trigger Self-Management Tools (7) ----

  add({
    name: 'router.trigger.list_providers',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出所有内置与已安装插件注册的触发器 Provider、事件清单与 configSchema',
    inputSchema: { type: 'object', properties: {} },
    execute: async () => deps.triggerRegistry.listSpecs(),
  })

  add({
    name: 'router.trigger.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出当前路由名下的触发器实例及实时状态',
    inputSchema: { type: 'object', properties: {} },
    execute: async (_input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.listTriggers(r.router.id)
    },
  })

  add<{
    providerType: string
    name: string
    events: string[]
    config: Record<string, unknown>
    enabled?: boolean
    workspaceId?: string
    promptTemplate?: string
    debounceMs?: number
    cooldownMs?: number
    once?: boolean
    expiresAt?: number
  }>({
    name: 'router.trigger.create',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '经 Schema 与 ScopeGuard 校验后在当前路由下创建并立即启动触发器',
    inputSchema: {
      type: 'object',
      required: ['providerType', 'name', 'events', 'config'],
      properties: {
        providerType: { type: 'string' },
        name: { type: 'string' },
        events: { type: 'array', items: { type: 'string' } },
        config: { type: 'object' },
        enabled: { type: 'boolean' },
        workspaceId: { type: 'string' },
        promptTemplate: { type: 'string' },
        debounceMs: { type: 'number' },
        cooldownMs: { type: 'number' },
        once: { type: 'boolean' },
        expiresAt: { type: 'number' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      if (input.workspaceId) {
        const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(r.router, input.workspaceId)
        if (!wsCheck.ok) return wsCheck
      }
      if (input.providerType === 'git.local') {
        if (typeof input.config.repoPath === 'string' && input.config.repoPath.trim()) {
          const repoCheck = await deps.scopeGuard.assertRepoPathInScope(
            r.router,
            input.config.repoPath
          )
          if (!repoCheck.ok) return repoCheck
        }
        if (typeof input.config.workspaceId === 'string' && input.config.workspaceId.trim()) {
          const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(
            r.router,
            input.config.workspaceId
          )
          if (!wsCheck.ok) return wsCheck
        }
      }
      try {
        const created = await deps.createTrigger({
          routerId: r.router.id,
          providerType: input.providerType,
          name: input.name,
          events: input.events,
          config: input.config,
          enabled: input.enabled ?? true,
          workspaceId: input.workspaceId,
          promptTemplate: input.promptTemplate,
          debounceMs: input.debounceMs,
          cooldownMs: input.cooldownMs,
          once: input.once,
          expiresAt: input.expiresAt,
        })
        return { ok: true, trigger: created }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  })

  add<{
    triggerId: string
    name?: string
    events?: string[]
    config?: Record<string, unknown>
    promptTemplate?: string
    debounceMs?: number
    cooldownMs?: number
  }>({
    name: 'router.trigger.update',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '更新当前路由名下指定触发器的配置、事件订阅或防抖参数',
    inputSchema: {
      type: 'object',
      required: ['triggerId'],
      properties: {
        triggerId: { type: 'string' },
        name: { type: 'string' },
        events: { type: 'array', items: { type: 'string' } },
        config: { type: 'object' },
        promptTemplate: { type: 'string' },
        debounceMs: { type: 'number' },
        cooldownMs: { type: 'number' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const owned = (await deps.listTriggers(r.router.id)).find((t) => t.id === input.triggerId)
      if (!owned) {
        return { ok: false, code: 'OUT_OF_SCOPE', message: `触发器 ${input.triggerId} 不属于当前路由` }
      }
      if (owned.providerType === 'git.local' && input.config) {
        if (typeof input.config.repoPath === 'string' && input.config.repoPath.trim()) {
          const repoCheck = await deps.scopeGuard.assertRepoPathInScope(
            r.router,
            input.config.repoPath
          )
          if (!repoCheck.ok) return repoCheck
        }
        if (typeof input.config.workspaceId === 'string' && input.config.workspaceId.trim()) {
          const wsCheck = await deps.scopeGuard.assertWorkspaceInScope(
            r.router,
            input.config.workspaceId
          )
          if (!wsCheck.ok) return wsCheck
        }
      }
      const { triggerId, ...patch } = input
      try {
        const updated = await deps.updateTrigger(triggerId, patch)
        return { ok: Boolean(updated), trigger: updated }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    },
  })

  add<{ triggerId: string; enabled: boolean }>({
    name: 'router.trigger.toggle',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '启用或暂停当前路由名下的指定触发器',
    inputSchema: {
      type: 'object',
      required: ['triggerId', 'enabled'],
      properties: {
        triggerId: { type: 'string' },
        enabled: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const owned = (await deps.listTriggers(r.router.id)).find((t) => t.id === input.triggerId)
      if (!owned) {
        return { ok: false, code: 'OUT_OF_SCOPE', message: `触发器 ${input.triggerId} 不属于当前路由` }
      }
      const updated = await deps.toggleTrigger(input.triggerId, input.enabled)
      return { ok: Boolean(updated), trigger: updated }
    },
  })

  add<{ triggerId: string }>({
    name: 'router.trigger.delete',
    source: 'builtin',
    visibility: 'router',
    risk: 'mutate',
    description: '停止并删除当前路由名下的指定触发器及其游标状态',
    inputSchema: {
      type: 'object',
      required: ['triggerId'],
      properties: { triggerId: { type: 'string' } },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const owned = (await deps.listTriggers(r.router.id)).find((t) => t.id === input.triggerId)
      if (!owned) {
        return { ok: false, code: 'OUT_OF_SCOPE', message: `触发器 ${input.triggerId} 不属于当前路由` }
      }
      const ok = await deps.deleteTrigger(input.triggerId)
      return { ok, triggerId: input.triggerId }
    },
  })

  add<{ triggerId: string; dryRun?: boolean }>({
    name: 'router.trigger.probe',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '立即探测指定触发器连通性及当前状态',
    inputSchema: {
      type: 'object',
      required: ['triggerId'],
      properties: {
        triggerId: { type: 'string' },
        dryRun: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const owned = (await deps.listTriggers(r.router.id)).find((t) => t.id === input.triggerId)
      if (!owned) {
        return { ok: false, code: 'OUT_OF_SCOPE', message: `触发器 ${input.triggerId} 不属于当前路由` }
      }
      return deps.probeTrigger(input.triggerId, { dryRun: input.dryRun })
    },
  })

  // ---- Approval & Notify Tools (2) ----

  add({
    name: 'router.approval.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出当前路由范围内阻塞中的待审批请求',
    inputSchema: { type: 'object', properties: {} },
    execute: async (_input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const all = deps.ctx.agent.listPendingApprovals()
      const scoped = []
      for (const a of all) {
        const check = await deps.scopeGuard.assertSessionInScope(r.router, a.sessionId)
        if (check.ok) scoped.push(a)
      }
      return scoped
    },
  })

  add<{ title: string; message: string; level?: 'info' | 'warning' | 'error'; sessionId?: string }>({
    name: 'router.notify.user',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '向桌面 UI 推送路由状态或汇总通知',
    inputSchema: {
      type: 'object',
      required: ['title', 'message'],
      properties: {
        title: { type: 'string' },
        message: { type: 'string' },
        level: { type: 'string', enum: ['info', 'warning', 'error'] },
        sessionId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      deps.notifyUser({
        routerId: r.router.id,
        title: input.title,
        message: input.message,
        level: input.level,
        sessionId: input.sessionId,
      })
      return { ok: true }
    },
  })

  // ---- Skill Tools (2) ----

  add<{ query?: string; tag?: string; includeDisabled?: boolean }>({
    name: 'router.skill.list',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '列出当前路由可用（或含不可用原因）的技能与工具使用指引目录',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        tag: { type: 'string' },
        includeDisabled: { type: 'boolean' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      const skills = await deps.listSkills(r.router.id, {
        includeDisabled: input.includeDisabled,
        query: input.query,
        tag: input.tag,
      })
      return { ok: true, count: skills.length, skills }
    },
  })

  add<{ skillId: string }>({
    name: 'router.skill.read',
    source: 'builtin',
    visibility: 'router',
    risk: 'read',
    description: '按 skillId（或名称）读取某项技能或工具使用指引的完整 Markdown 正文',
    inputSchema: {
      type: 'object',
      required: ['skillId'],
      properties: {
        skillId: { type: 'string' },
      },
    },
    execute: async (input, toolCtx) => {
      const r = await requireRouter(toolCtx)
      if (!r.ok) return r
      return deps.readSkill(input.skillId, r.router.id)
    },
  })

  return () => {
    for (const d of disposers) d()
  }
}
