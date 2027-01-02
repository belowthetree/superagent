import type { Context } from '@deepseek-ai/cordis'
import type { AgentSendMessageRequest } from '@superagent/host-kernel'
import {
  TimelineFetchParamsSchema,
  TimelineSubscribeParamsSchema,
  TimelineUnsubscribeParamsSchema,
  type RemoteNotificationActionResult,
  type RemoteSendMessageParams,
  type RemoteSendMessageResult,
} from '@superagent/remote-protocol'
import {
  PANE_REMOTE_BUDGET_BYTES,
  RestoreSubrouterInputSchema,
  SafeHttpUrlSchema,
  SessionPaneOpenFileInputSchema,
  SessionPaneOpenInputSchema,
  getDeckDirections,
  isSmartOverlayMode,
  type AgentApprovalDecision,
  type AgentQuestionResponse,
  type GetRemainingQuotasOptions,
  type LlmProviderConfig,
  type RemotePermission,
  type RestoreSubrouterOptions,
  type RouterExecuteCommandRequest,
  type RouterSkillListOptions,
  type RouterStatusBriefTone,
  type SessionPaneOpenFileInput,
  type SessionPaneOpenInput,
} from '@superagent/shared'
import { buildRemoteDirectorySnapshot } from './directory-aggregator'
import {
  trimPaneDetailForRemote,
  type IdempotencyCache,
  type TimelineProjector,
} from './timeline-projector'

export class RemoteRpcError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'RemoteRpcError'
  }
}

export const FORBIDDEN_RPC_PREFIXES = [
  'config.',
  'wm.',
  'os.',
  'sysNotify.',
  'media.',
  'audio.',
  'quickSettings.',
  'clipboardHistory.',
  'nativeSystem.',
  'sandbox.',
  'explorer.',
  'remoteBridge.',
  'shell.',
  'scene.',
  'storage.',
  'fs.',
  'gateway.',
  'bus.',
  'desktop.',
  'voice.',
] as const

export const FORBIDDEN_RPC_EXACT: ReadonlySet<string> = new Set([
  'agent.pickDirectory',
  'agent.pickFiles',
  'agent.pickImages',
  'agent.updateConfig',
  'agent.createExternalMcpToken',
  'agent.revokeExternalMcpToken',
  'agent.getPluginSource',
  'agent.reportTrialResult',
  'agent.replaceMemories',
  'agent.setFocusedSession',
])

export interface RemoteRpcContext {
  ctx: Context
  deviceId: string
  permissions: ReadonlySet<RemotePermission>
  directoryRevision: () => number
  timelineProjector: TimelineProjector
  sendIdempotency: IdempotencyCache<RemoteSendMessageResult>
  subscribeDirectory: () => void
  unsubscribeDirectory: () => void
  subscribeTimeline: (sessionId: string, kind: 'worker' | 'router') => void
  unsubscribeTimeline: (sessionId: string) => void
  setRemoteFocusedSession: (sessionId: string | null) => void
  revokeSelf: () => Promise<{ ok: boolean }>
  getSelfInfo: () => Promise<unknown>
}

interface RpcRule {
  permission: RemotePermission | null
  handler: (rc: RemoteRpcContext, params: unknown) => Promise<unknown> | unknown
}

function asObj(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new RemoteRpcError('INVALID_PARAMS', 'Params must be an object')
  }
  return params as Record<string, unknown>
}

function asStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key]
  if (typeof val !== 'string' || !val.trim()) {
    throw new RemoteRpcError('INVALID_PARAMS', `Missing or invalid string parameter: ${key}`)
  }
  return val.trim()
}

function optStr(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

function clampRemoteMaxEdgePx(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 1600
  return Math.max(64, Math.min(1600, Math.round(raw)))
}

function assertNoRemoteHostPathParams(obj: Record<string, unknown>): void {
  for (const key of ['path', 'filePath', 'cwd', 'workspacePath', 'rootPath']) {
    if (obj[key] !== undefined) {
      throw new RemoteRpcError('INVALID_PARAMS', `Remote clients may not supply host path field: ${key}`)
    }
  }
}

export const REMOTE_SESSION_PANE_READ_METHODS = [
  'agent.listSessionPanes',
  'agent.getSessionPane',
  'agent.readPaneAsset',
] as const

export const REMOTE_SESSION_PANE_WRITE_METHODS = [
  'agent.openSessionPane',
  'agent.openSessionFilePane',
  'agent.closeSessionPane',
  'agent.closeAllSessionPanes',
  'agent.reorderSessionPanes',
  'agent.refreshSessionPane',
  'agent.setSessionPanePinned',
  'agent.restoreSessionPane',
] as const

function sanitizeProviderForRemote(p: LlmProviderConfig): Omit<LlmProviderConfig, 'apiKey'> {
  const { apiKey: _stripped, ...rest } = p
  return rest
}

export function hasDirectoryReadPermission(perms: ReadonlySet<RemotePermission>): boolean {
  return (
    perms.has('sessions.read') ||
    perms.has('router.read') ||
    perms.has('notifications.read')
  )
}

function assertAnyWritePermission(rc: RemoteRpcContext): void {
  if (!rc.permissions.has('sessions.write') && !rc.permissions.has('router.operate')) {
    throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.write or router.operate')
  }
}

async function resolveSessionIdForRun(ctx: Context, runId: string): Promise<string | null> {
  const status = ctx.agent.getStatus()
  const activeMatch = status.activeRuns.find((r) => r.runId === runId)
  if (activeMatch) return activeMatch.sessionId
  const sessions = await ctx.agent.listSessions()
  for (const s of sessions) {
    const queue = ctx.agent.listSessionQueue(s.id)
    if (queue.some((q) => q.runId === runId)) return s.id
  }
  return null
}

async function assertSessionKindPermission(
  rc: RemoteRpcContext,
  sessionId: string,
  mode: 'read' | 'write'
): Promise<'worker' | 'router'> {
  let sessionKind: 'worker' | 'router' | undefined
  let routerId: string | undefined
  if (typeof rc.ctx.agent.getSessionMeta === 'function') {
    const meta = await rc.ctx.agent.getSessionMeta(sessionId)
    sessionKind = meta?.sessionKind
    routerId = meta?.routerId
  } else {
    const listed = await rc.ctx.agent.listSessions().catch(() => [])
    const hit = listed.find((s) => s.id === sessionId)
    if (hit) {
      sessionKind = hit.sessionKind
      routerId = hit.routerId
    } else {
      const detail = await rc.ctx.agent.getSession(sessionId)
      sessionKind = detail?.sessionKind
      routerId = detail?.routerId
    }
  }
  const kind: 'worker' | 'router' = sessionKind === 'router' ? 'router' : 'worker'
  if (kind === 'router') {
    const required: RemotePermission = mode === 'read' ? 'router.read' : 'router.operate'
    if (!rc.permissions.has(required)) {
      throw new RemoteRpcError('PERMISSION_DENIED', `Permission required: ${required}`)
    }
    if (mode === 'write' && routerId) {
      const owner = await rc.ctx.get('agentRouter')?.getRouter(routerId)
      if (owner?.archived) {
        throw new RemoteRpcError(
          'SUBROUTER_ARCHIVED',
          '归档子路由的历史会话为只读，禁止修改'
        )
      }
    }
  } else {
    const required: RemotePermission = mode === 'read' ? 'sessions.read' : 'sessions.write'
    if (!rc.permissions.has(required)) {
      throw new RemoteRpcError('PERMISSION_DENIED', `Permission required: ${required}`)
    }
  }
  return kind
}

function requireRouterService(ctx: Context) {
  const svc = ctx.get('agentRouter')
  if (!svc) {
    throw new RemoteRpcError('SERVICE_UNAVAILABLE', 'AgentRouterService is not available')
  }
  return svc
}

function requireNotificationService(ctx: Context) {
  const svc = ctx.get('notifications')
  if (!svc) {
    throw new RemoteRpcError('SERVICE_UNAVAILABLE', 'NotificationCenterService is not available')
  }
  return svc
}

const REMOTE_RPC_ALLOWLIST: Record<string, RpcRule> = {
  // ---- Self / focus ----
  'remote.getSelf': {
    permission: 'host.read',
    handler: (rc) => rc.getSelfInfo(),
  },
  'remote.revokeSelf': {
    permission: null,
    handler: (rc) => rc.revokeSelf(),
  },
  'remote.setFocusedSession': {
    permission: null,
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      const sid = typeof obj.sessionId === 'string' && obj.sessionId.trim() ? obj.sessionId.trim() : null
      rc.setRemoteFocusedSession(sid)
      return { ok: true, sessionId: sid }
    },
  },

  // ---- Directory & timeline aggregation ----
  'directory.snapshot': {
    permission: null,
    handler: (rc) => {
      if (!hasDirectoryReadPermission(rc.permissions)) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'No read permission granted')
      }
      return buildRemoteDirectorySnapshot(rc.ctx, rc.permissions, rc.directoryRevision())
    },
  },
  'directory.subscribe': {
    permission: null,
    handler: (rc) => {
      if (!hasDirectoryReadPermission(rc.permissions)) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'No read permission granted')
      }
      rc.subscribeDirectory()
      return { ok: true, revision: rc.directoryRevision() }
    },
  },
  'directory.unsubscribe': {
    permission: null,
    handler: (rc) => {
      rc.unsubscribeDirectory()
      return { ok: true }
    },
  },
  'timeline.fetch': {
    permission: null,
    handler: async (rc, params) => {
      const parsed = TimelineFetchParamsSchema.safeParse(params)
      if (!parsed.success) {
        throw new RemoteRpcError('INVALID_PARAMS', parsed.error.issues[0]?.message ?? 'Invalid timeline.fetch params')
      }
      await assertSessionKindPermission(rc, parsed.data.sessionId, 'read')
      return rc.timelineProjector.fetch(rc.ctx, parsed.data)
    },
  },
  'timeline.subscribe': {
    permission: null,
    handler: async (rc, params) => {
      const parsed = TimelineSubscribeParamsSchema.safeParse(params)
      if (!parsed.success) {
        throw new RemoteRpcError('INVALID_PARAMS', parsed.error.issues[0]?.message ?? 'Invalid timeline.subscribe params')
      }
      const kind = await assertSessionKindPermission(rc, parsed.data.sessionId, 'read')
      rc.subscribeTimeline(parsed.data.sessionId, kind)
      return { ok: true, sessionId: parsed.data.sessionId }
    },
  },
  'timeline.unsubscribe': {
    permission: null,
    handler: (rc, params) => {
      const parsed = TimelineUnsubscribeParamsSchema.safeParse(params)
      if (!parsed.success) {
        throw new RemoteRpcError('INVALID_PARAMS', parsed.error.issues[0]?.message ?? 'Invalid timeline.unsubscribe params')
      }
      rc.unsubscribeTimeline(parsed.data.sessionId)
      return { ok: true, sessionId: parsed.data.sessionId }
    },
  },

  // ---- host.read ----
  'agent.getStatus': {
    permission: 'host.read',
    handler: (rc) => rc.ctx.agent.getStatus(),
  },
  'agent.listRuntimes': {
    permission: 'host.read',
    handler: (rc) => rc.ctx.agent.listRuntimes(),
  },
  'agent.listProviders': {
    permission: 'host.read',
    handler: (rc) => rc.ctx.llm.listProviders().map(sanitizeProviderForRemote),
  },
  'agent.listModelsForProvider': {
    permission: 'host.read',
    handler: (rc, params) => {
      const obj = asObj(params)
      const providerKind = obj.providerKind === 'acp' ? 'acp' : 'llm'
      const providerId = asStr(obj, 'providerId')
      const opts = obj.opts && typeof obj.opts === 'object' ? (obj.opts as { refresh?: boolean; modelId?: string }) : undefined
      return rc.ctx.agent.listModelsForProvider(providerKind, providerId, opts)
    },
  },
  'agent.getRemainingQuotas': {
    permission: 'host.read',
    handler: (rc, params) => {
      const fn = rc.ctx.agent.getRemainingQuotas?.bind(rc.ctx.agent)
      if (!fn) return { items: [], queriedAt: null, cached: false }
      return fn(params as GetRemainingQuotasOptions | undefined)
    },
  },
  'agent.getUsageOverview': {
    permission: 'host.read',
    handler: (rc) => rc.ctx.agent.getUsageOverview(),
  },
  'agent.listSlashCommands': {
    permission: 'host.read',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      return rc.ctx.agent.listSlashCommands(optStr(obj, 'runtimeId'), optStr(obj, 'sessionId'))
    },
  },

  // ---- sessions.read ----
  'agent.listWorkspaces': {
    permission: 'sessions.read',
    handler: (rc) => rc.ctx.agent.listWorkspaces(),
  },
  'agent.listSessions': {
    permission: null,
    handler: async (rc) => {
      const canWorker = rc.permissions.has('sessions.read')
      const canRouter = rc.permissions.has('router.read')
      if (!canWorker && !canRouter) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.read or router.read')
      }
      const all = await rc.ctx.agent.listSessions()
      return all.filter((s) => (s.sessionKind === 'router' ? canRouter : canWorker))
    },
  },
  'agent.getSession': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.getSession(sessionId)
    },
  },
  'agent.getSessionGroupSummary': {
    permission: 'sessions.read',
    handler: (rc, params) => rc.ctx.agent.getSessionGroupSummary(asStr(asObj(params), 'targetId')),
  },
  'agent.getActiveRunSnapshot': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.getActiveRunSnapshot(sessionId)
    },
  },
  'agent.listSessionQueue': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.listSessionQueue(sessionId)
    },
  },
  'agent.listPendingApprovals': {
    permission: null,
    handler: async (rc) => {
      const canWorker = rc.permissions.has('sessions.read')
      const canRouter = rc.permissions.has('router.read')
      if (!canWorker && !canRouter) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.read or router.read')
      }
      const all = rc.ctx.agent.listPendingApprovals()
      if (canWorker && canRouter) return all
      const sessions = await rc.ctx.agent.listSessions()
      const routerSessionIds = new Set(sessions.filter((s) => s.sessionKind === 'router').map((s) => s.id))
      return all.filter((a) => (routerSessionIds.has(a.sessionId) ? canRouter : canWorker))
    },
  },
  'agent.listPendingQuestions': {
    permission: null,
    handler: async (rc) => {
      const canWorker = rc.permissions.has('sessions.read')
      const canRouter = rc.permissions.has('router.read')
      if (!canWorker && !canRouter) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.read or router.read')
      }
      const all = rc.ctx.agent.listPendingQuestions()
      if (canWorker && canRouter) return all
      const sessions = await rc.ctx.agent.listSessions()
      const routerSessionIds = new Set(sessions.filter((s) => s.sessionKind === 'router').map((s) => s.id))
      return all.filter((q) => (routerSessionIds.has(q.sessionId) ? canRouter : canWorker))
    },
  },
  'agent.getSessionUsage': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.getSessionUsage(sessionId)
    },
  },
  'agent.readImageAttachment': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const attachmentId = asStr(obj, 'attachmentId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.readImageAttachment(sessionId, attachmentId)
    },
  },
  // ---- Session dynamic panes (11 RPCs: 3 read / 8 write, zero desktop.control) ----
  'agent.openSessionPane': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const inputRaw = obj.input && typeof obj.input === 'object' ? obj.input : obj
      const parsed = SessionPaneOpenInputSchema.safeParse(inputRaw)
      if (!parsed.success) {
        throw new RemoteRpcError(
          'INVALID_PARAMS',
          parsed.error.issues[0]?.message ?? 'Invalid openSessionPane params'
        )
      }
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.openSessionPane(sessionId, parsed.data as SessionPaneOpenInput)
    },
  },
  'agent.openSessionFilePane': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const inputRaw = obj.input && typeof obj.input === 'object' ? obj.input : obj
      const parsed = SessionPaneOpenFileInputSchema.safeParse(inputRaw)
      if (!parsed.success) {
        throw new RemoteRpcError(
          'INVALID_PARAMS',
          parsed.error.issues[0]?.message ?? 'Invalid openSessionFilePane params'
        )
      }
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.openSessionFilePane(sessionId, parsed.data as SessionPaneOpenFileInput)
    },
  },
  'agent.listSessionPanes': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.listSessionPanes(sessionId)
    },
  },
  'agent.getSessionPane': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      assertNoRemoteHostPathParams(obj)
      const sessionId = asStr(obj, 'sessionId')
      const paneId = asStr(obj, 'paneId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      const fileIndex =
        typeof obj.fileIndex === 'number' && Number.isInteger(obj.fileIndex) && obj.fileIndex >= 0
          ? obj.fileIndex
          : undefined
      const maxBytes =
        typeof obj.maxBytes === 'number' && Number.isFinite(obj.maxBytes) && obj.maxBytes > 0
          ? Math.min(PANE_REMOTE_BUDGET_BYTES, Math.floor(obj.maxBytes))
          : PANE_REMOTE_BUDGET_BYTES
      const detail = await rc.ctx.agent.getSessionPane(sessionId, paneId, {
        ...(fileIndex !== undefined ? { fileIndex } : {}),
        maxBytes,
      })
      return detail ? trimPaneDetailForRemote(detail, maxBytes) : null
    },
  },
  'agent.readPaneAsset': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      assertNoRemoteHostPathParams(obj)
      const sessionId = asStr(obj, 'sessionId')
      const paneId = asStr(obj, 'paneId')
      const assetId = asStr(obj, 'assetId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      const maxEdgePx = clampRemoteMaxEdgePx(obj.maxEdgePx)
      return rc.ctx.agent.readPaneAsset(sessionId, paneId, assetId, { maxEdgePx })
    },
  },
  'agent.closeSessionPane': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const paneId = asStr(obj, 'paneId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.closeSessionPane(sessionId, paneId)
    },
  },
  'agent.closeAllSessionPanes': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.closeAllSessionPanes(sessionId)
    },
  },
  'agent.reorderSessionPanes': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      if (!Array.isArray(obj.orderedPaneIds) || obj.orderedPaneIds.some((id) => typeof id !== 'string' || !id.trim())) {
        throw new RemoteRpcError('INVALID_PARAMS', 'orderedPaneIds must be an array of non-empty strings')
      }
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.reorderSessionPanes(
        sessionId,
        obj.orderedPaneIds.map((id) => id.trim())
      )
    },
  },
  'agent.refreshSessionPane': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      assertNoRemoteHostPathParams(obj)
      const sessionId = asStr(obj, 'sessionId')
      const paneId = asStr(obj, 'paneId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      try {
        const detail = await rc.ctx.agent.refreshSessionPane(sessionId, paneId)
        return detail ? trimPaneDetailForRemote(detail, PANE_REMOTE_BUDGET_BYTES) : null
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'INTERNAL_ERROR'
        throw new RemoteRpcError(code, err instanceof Error ? err.message : String(err))
      }
    },
  },
  'agent.setSessionPanePinned': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const paneId = asStr(obj, 'paneId')
      if (typeof obj.pinned !== 'boolean') {
        throw new RemoteRpcError('INVALID_PARAMS', 'pinned must be a boolean')
      }
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.setSessionPanePinned(sessionId, paneId, obj.pinned)
    },
  },
  'agent.restoreSessionPane': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const paneId = optStr(obj, 'paneId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.restoreSessionPane(sessionId, paneId)
    },
  },
  'agent.suggestFiles': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      // Explicitly ignore client-supplied `cwd` so remote devices cannot enumerate arbitrary host paths.
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      const detail = await rc.ctx.agent.getSession(sessionId)
      if (!detail || !detail.workspaceId) {
        return { entries: [], rootPath: '', pathFormat: 'relative' as const, truncated: false }
      }
      const workspaces = await rc.ctx.agent.listWorkspaces()
      const ws = workspaces.find((w) => w.id === detail.workspaceId)
      if (!ws || !ws.rootPath || !ws.rootPath.trim()) {
        return { entries: [], rootPath: '', pathFormat: 'relative' as const, truncated: false }
      }
      return rc.ctx.agent.suggestFiles({
        sessionId,
        query: typeof obj.query === 'string' ? obj.query : '',
        ...(typeof obj.limit === 'number' && Number.isFinite(obj.limit) ? { limit: obj.limit } : {}),
        ...(obj.includeFiles !== undefined ? { includeFiles: Boolean(obj.includeFiles) } : {}),
        ...(obj.includeDirectories !== undefined
          ? { includeDirectories: Boolean(obj.includeDirectories) }
          : {}),
      })
    },
  },

  // ---- sessions.write / router.operate (routed by sessionKind) ----
  'agent.sendMessage': {
    permission: null,
    handler: async (rc, params) => {
      const raw = asObj(params) as unknown as RemoteSendMessageParams & Record<string, unknown>
      const prompt = typeof raw.prompt === 'string' ? raw.prompt : ''
      const clientMessageId =
        typeof raw.clientMessageId === 'string' ? raw.clientMessageId.trim() : ''
      if (!prompt.trim() && (!Array.isArray(raw.attachments) || raw.attachments.length === 0)) {
        throw new RemoteRpcError('INVALID_PARAMS', 'prompt or attachments required')
      }
      const targetSessionId = typeof raw.sessionId === 'string' && raw.sessionId.trim() ? raw.sessionId.trim() : undefined
      if (targetSessionId) {
        await assertSessionKindPermission(rc, targetSessionId, 'write')
      } else if (!rc.permissions.has('sessions.write')) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.write')
      }
      // Strip internal privileged fields to prevent privilege escalation from remote clients.
      const sanitized: AgentSendMessageRequest = {
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        prompt,
        ...(typeof raw.runtimeId === 'string' ? { runtimeId: raw.runtimeId } : {}),
        ...(typeof raw.providerId === 'string' ? { providerId: raw.providerId } : {}),
        ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
        ...(typeof raw.reasoningEffort === 'string' ? { reasoningEffort: raw.reasoningEffort } : {}),
        ...(typeof raw.modeId === 'string' ? { modeId: raw.modeId } : {}),
        ...(typeof raw.workspaceId === 'string' ? { workspaceId: raw.workspaceId } : {}),
        ...(Array.isArray(raw.attachments) ? { attachments: raw.attachments as AgentSendMessageRequest['attachments'] } : {}),
        ...(raw.busyPolicy === 'queue' || raw.busyPolicy === 'reject' || raw.busyPolicy === 'interrupt'
          ? { busyPolicy: raw.busyPolicy }
          : {}),
        ...(raw.onApproval === 'return-pending' || raw.onApproval === 'wait'
          ? { onApproval: raw.onApproval }
          : {}),
      }
      if (!clientMessageId) {
        const res = await rc.ctx.agent.sendMessage(sanitized)
        return { ...res, deduplicated: false } satisfies RemoteSendMessageResult
      }
      const key = `${targetSessionId ?? '__new__'}\0${clientMessageId}`
      const { deduplicated, promise } = rc.sendIdempotency.run(key, async () => {
        const res = await rc.ctx.agent.sendMessage(sanitized)
        return { ...res, deduplicated: false }
      })
      const result = await promise
      return deduplicated ? { ...result, deduplicated: true } : result
    },
  },
  'agent.cancelRun': {
    permission: null,
    handler: async (rc, params) => {
      const runId = asStr(asObj(params), 'runId')
      const sessionId = await resolveSessionIdForRun(rc.ctx, runId)
      if (sessionId) {
        await assertSessionKindPermission(rc, sessionId, 'write')
      } else {
        assertAnyWritePermission(rc)
      }
      return rc.ctx.agent.cancelRun(runId)
    },
  },
  'agent.cancelQueuedMessage': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.cancelQueuedMessage(sessionId, asStr(obj, 'runId'))
    },
  },
  'agent.editQueuedMessage': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.editQueuedMessage(sessionId, asStr(obj, 'runId'))
    },
  },
  'agent.sendQueuedNow': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.sendQueuedNow(sessionId, asStr(obj, 'runId'))
    },
  },
  'agent.respondApproval': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const approvalId = asStr(obj, 'approvalId')
      const decision = obj.decision
      if (decision !== 'allow-once' && decision !== 'allow-session' && decision !== 'deny') {
        throw new RemoteRpcError('INVALID_PARAMS', 'Invalid approval decision')
      }
      const approval = rc.ctx.agent.listPendingApprovals().find((a) => a.approvalId === approvalId)
      if (approval) {
        await assertSessionKindPermission(rc, approval.sessionId, 'write')
      } else {
        assertAnyWritePermission(rc)
      }
      return rc.ctx.agent.respondApproval(approvalId, decision as AgentApprovalDecision)
    },
  },
  'agent.respondQuestion': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const questionId = asStr(obj, 'questionId')
      const response = asObj(obj.response) as unknown as AgentQuestionResponse
      const question = rc.ctx.agent.listPendingQuestions().find((q) => q.questionId === questionId)
      if (question) {
        await assertSessionKindPermission(rc, question.sessionId, 'write')
      } else {
        assertAnyWritePermission(rc)
      }
      return rc.ctx.agent.respondQuestion(questionId, response)
    },
  },
  'agent.compactSession': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.compactSession(sessionId)
    },
  },
  'agent.createSession': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      // Prevent creating router sessions without router.operate.
      if (obj.sessionKind === 'router' && !rc.permissions.has('router.operate')) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: router.operate')
      }
      return rc.ctx.agent.createSession(obj as Parameters<typeof rc.ctx.agent.createSession>[0])
    },
  },
  'agent.createSessionGroup': {
    permission: 'sessions.write',
    handler: (rc, params) =>
      rc.ctx.agent.createSessionGroup(asObj(params) as unknown as Parameters<typeof rc.ctx.agent.createSessionGroup>[0]),
  },
  'agent.addAgentToSession': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.addAgentToSession(
        asStr(obj, 'targetId'),
        asObj(obj.opts) as unknown as Parameters<typeof rc.ctx.agent.addAgentToSession>[1]
      )
    },
  },
  'agent.updateSessionTarget': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.updateSessionTarget(
        sessionId,
        asObj(obj.patch) as unknown as Parameters<typeof rc.ctx.agent.updateSessionTarget>[1]
      )
    },
  },
  'agent.setSessionMode': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = optStr(obj, 'sessionId')
      if (sessionId) {
        await assertSessionKindPermission(rc, sessionId, 'write')
      } else if (!rc.permissions.has('sessions.write')) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.write')
      }
      return rc.ctx.agent.setSessionMode(sessionId, asStr(obj, 'runtimeId'), asStr(obj, 'modeId'))
    },
  },
  'agent.updateSessionTab': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.updateSessionTab(asStr(obj, 'sessionId'), { tabLabel: asStr(obj, 'tabLabel') })
    },
  },
  'agent.reorderSessionTabs': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      if (!Array.isArray(obj.orderedSessionIds)) {
        throw new RemoteRpcError('INVALID_PARAMS', 'orderedSessionIds must be an array')
      }
      return rc.ctx.agent.reorderSessionTabs(
        asStr(obj, 'groupId'),
        obj.orderedSessionIds.filter((s): s is string => typeof s === 'string')
      )
    },
  },
  'agent.replaceAgentTab': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.replaceAgentTab(
        asStr(obj, 'sessionId'),
        obj.forceCancel !== undefined ? { forceCancel: Boolean(obj.forceCancel) } : undefined
      )
    },
  },
  'agent.archiveAgentTab': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.archiveAgentTab(
        asStr(obj, 'sessionId'),
        obj.forceCancel !== undefined ? { forceCancel: Boolean(obj.forceCancel) } : undefined
      )
    },
  },
  'agent.restoreAgentTab': {
    permission: 'sessions.write',
    handler: (rc, params) => rc.ctx.agent.restoreAgentTab(asStr(asObj(params), 'sessionId')),
  },
  'agent.renameSession': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.renameSession(sessionId, asStr(obj, 'title'))
    },
  },
  'agent.pinSession': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.pinSession(sessionId, Boolean(obj.pinned))
    },
  },
  'agent.archiveSession': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      return rc.ctx.agent.archiveSession(sessionId, Boolean(obj.archived))
    },
  },
  'agent.moveSessionToWorkspace': {
    permission: null,
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'write')
      const workspaceId =
        obj.workspaceId === null
          ? null
          : typeof obj.workspaceId === 'string' && obj.workspaceId.trim()
            ? obj.workspaceId.trim()
            : null
      return rc.ctx.agent.moveSessionToWorkspace(sessionId, workspaceId)
    },
  },
  'agent.renameSessionGroup': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.renameSessionGroup(asStr(obj, 'targetId'), asStr(obj, 'title'))
    },
  },
  'agent.pinSessionGroup': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.pinSessionGroup(asStr(obj, 'targetId'), Boolean(obj.pinned))
    },
  },
  'agent.moveSessionGroupToWorkspace': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      const workspaceId =
        obj.workspaceId === null
          ? null
          : typeof obj.workspaceId === 'string' && obj.workspaceId.trim()
            ? obj.workspaceId.trim()
            : null
      return rc.ctx.agent.moveSessionGroupToWorkspace(asStr(obj, 'targetId'), workspaceId)
    },
  },
  'agent.archiveSessionGroup': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.archiveSessionGroup(asStr(obj, 'targetId'), Boolean(obj.archived))
    },
  },
  'agent.markSessionRead': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      await assertSessionKindPermission(rc, sessionId, 'read')
      return rc.ctx.agent.markSessionRead(sessionId)
    },
  },
  'agent.createWorkspace': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      // Explicitly forbid remote creation with arbitrary host rootPath or ownerRouterId binding.
      return rc.ctx.agent.createWorkspace({
        name: asStr(obj, 'name'),
        ...(optStr(obj, 'color') ? { color: optStr(obj, 'color') } : {}),
        ...(optStr(obj, 'defaultRuntimeId') ? { defaultRuntimeId: optStr(obj, 'defaultRuntimeId') } : {}),
        ...(optStr(obj, 'defaultModelId') ? { defaultModelId: optStr(obj, 'defaultModelId') } : {}),
        ...(Array.isArray(obj.tags) ? { tags: obj.tags.filter((t): t is string => typeof t === 'string') } : {}),
        ...(optStr(obj, 'description') ? { description: optStr(obj, 'description') } : {}),
      })
    },
  },
  'agent.updateWorkspace': {
    permission: 'sessions.write',
    handler: (rc, params) => {
      const obj = asObj(params)
      const patch = asObj(obj.patch)
      // Whitelist safe metadata fields only; forbid ownerRouterId and arbitrary host rootPath mutations.
      const sanitized: Record<string, unknown> = {}
      if (typeof patch.name === 'string' && patch.name.trim()) sanitized.name = patch.name.trim()
      if (typeof patch.color === 'string') sanitized.color = patch.color
      if (Array.isArray(patch.tags)) {
        sanitized.tags = patch.tags.filter((t): t is string => typeof t === 'string')
      }
      if (typeof patch.collapsed === 'boolean') sanitized.collapsed = patch.collapsed
      if (typeof patch.sortOrder === 'number' && Number.isFinite(patch.sortOrder)) {
        sanitized.sortOrder = patch.sortOrder
      }
      if (typeof patch.description === 'string') sanitized.description = patch.description
      if (typeof patch.defaultRuntimeId === 'string') {
        sanitized.defaultRuntimeId = patch.defaultRuntimeId
      }
      if (typeof patch.defaultModelId === 'string') sanitized.defaultModelId = patch.defaultModelId
      return rc.ctx.agent.updateWorkspace(asStr(obj, 'id'), sanitized)
    },
  },

  // ---- sessions.delete ----
  'agent.deleteSessionGroup': {
    permission: 'sessions.delete',
    handler: (rc, params) => rc.ctx.agent.deleteSessionGroup(asStr(asObj(params), 'targetId')),
  },
  'agent.deleteSession': {
    permission: null,
    handler: async (rc, params) => {
      const sessionId = asStr(asObj(params), 'sessionId')
      if (!rc.permissions.has('sessions.delete')) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: sessions.delete')
      }
      const detail = await rc.ctx.agent.getSession(sessionId)
      if (detail?.sessionKind === 'router') {
        if (!rc.permissions.has('router.operate')) {
          throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: router.operate')
        }
        if (detail.routerId) {
          const owner = await rc.ctx.get('agentRouter')?.getRouter(detail.routerId)
          if (owner?.archived) {
            throw new RemoteRpcError(
              'SUBROUTER_ARCHIVED',
              '归档子路由的历史会话为只读，无法删除'
            )
          }
        }
      }
      return rc.ctx.agent.deleteSession(sessionId)
    },
  },
  'agent.deleteWorkspace': {
    permission: 'sessions.delete',
    handler: (rc, params) => {
      const obj = asObj(params)
      return rc.ctx.agent.deleteWorkspace(
        asStr(obj, 'id'),
        obj.deleteSessions !== undefined ? { deleteSessions: Boolean(obj.deleteSessions) } : undefined
      )
    },
  },

  // ---- router.read ----
  'router.list': {
    permission: 'router.read',
    handler: (rc) => requireRouterService(rc.ctx).listRouters(),
  },
  'router.get': {
    permission: 'router.read',
    handler: (rc, params) => requireRouterService(rc.ctx).getRouter(asStr(asObj(params), 'id')),
  },
  'router.getStatus': {
    permission: 'router.read',
    handler: (rc) => requireRouterService(rc.ctx).getStatus(),
  },
  'router.getViewerOverview': {
    permission: 'router.read',
    handler: (rc) => requireRouterService(rc.ctx).getViewerOverview(),
  },
  'router.getViewerDetail': {
    permission: 'router.read',
    handler: (rc, params) => requireRouterService(rc.ctx).getViewerDetail(asStr(asObj(params), 'routerId')),
  },
  'router.listTriggerProviders': {
    permission: 'router.read',
    handler: (rc) => requireRouterService(rc.ctx).listTriggerProviders(),
  },
  'router.listTriggers': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      return requireRouterService(rc.ctx).listTriggers(optStr(obj, 'routerId'))
    },
  },
  'router.listDispatches': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      return requireRouterService(rc.ctx).listDispatches({
        ...(optStr(obj, 'routerId') ? { routerId: optStr(obj, 'routerId') } : {}),
        ...(typeof obj.limit === 'number' && Number.isFinite(obj.limit) ? { limit: obj.limit } : {}),
      })
    },
  },
  'router.listHooks': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      return requireRouterService(rc.ctx).listHooks(optStr(obj, 'routerId'))
    },
  },
  'router.fetchTriggerItemDetail': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).fetchTriggerItemDetail(asStr(obj, 'triggerId'), asStr(obj, 'itemId'))
    },
  },
  'router.listSkills': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      return requireRouterService(rc.ctx).listSkills(
        optStr(obj, 'routerId'),
        obj.opts as RouterSkillListOptions | undefined
      )
    },
  },
  'router.readSkill': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).readSkill(asStr(obj, 'skillId'), optStr(obj, 'routerId'))
    },
  },
  'router.listRouterSessions': {
    permission: 'router.read',
    handler: (rc, params) => {
      const obj = asObj(params)
      const routerId = asStr(obj, 'routerId')
      const rawLimit = obj.limit
      const limit =
        typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.max(1, Math.min(200, Math.round(rawLimit)))
          : undefined
      return requireRouterService(rc.ctx).listRouterSessions(
        routerId,
        limit !== undefined ? { limit } : undefined
      )
    },
  },

  // ---- router.operate ----
  'router.executeCommand': {
    permission: 'router.operate',
    handler: (rc, params) =>
      requireRouterService(rc.ctx).executeCommand(asObj(params) as unknown as RouterExecuteCommandRequest),
  },
  'router.resetSession': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).resetRouterSession(asStr(obj, 'routerId'), {
        previousSessionId: optStr(obj, 'previousSessionId'),
        command: obj.command === 'clear' ? 'clear' : 'new',
        source: 'rpc',
      })
    },
  },
  'router.archiveSession': {
    permission: 'router.operate',
    handler: async (rc, params) => {
      const obj = asObj(params)
      const sessionId = asStr(obj, 'sessionId')
      const detail = await rc.ctx.agent.getSession(sessionId)
      if (!detail || detail.sessionKind !== 'router') {
        throw new RemoteRpcError('NOT_FOUND', 'Target router session not found')
      }
      if (detail.routerId) {
        const ownerRouter = await rc.ctx.get('agentRouter')?.getRouter(detail.routerId)
        if (ownerRouter?.archived) {
          throw new RemoteRpcError(
            'SUBROUTER_ARCHIVED',
            '归档子路由的历史会话为只读，无法归档或恢复'
          )
        }
      }
      const archived = obj.archived === undefined ? true : Boolean(obj.archived)
      return rc.ctx.agent.archiveSession(sessionId, archived)
    },
  },
  'router.ensureSession': {
    permission: 'router.operate',
    handler: (rc, params) =>
      requireRouterService(rc.ctx).ensureSession(asStr(asObj(params), 'routerId')),
  },
  'router.archiveSubrouter': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).archiveSubrouter(
        asStr(obj, 'routerId'),
        obj.forceCancel !== undefined ? { forceCancel: Boolean(obj.forceCancel) } : undefined
      )
    },
  },
  'router.restoreSubrouter': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const parsed = RestoreSubrouterInputSchema.safeParse(asObj(params))
      if (!parsed.success) {
        throw new RemoteRpcError(
          'INVALID_PARAMS',
          parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid restoreSubrouter params'
        )
      }
      const { routerId, clampToParent, scope, toolPolicy, approvalPolicy, limits } = parsed.data
      const opts: RestoreSubrouterOptions = {
        ...(clampToParent !== undefined ? { clampToParent } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(toolPolicy !== undefined ? { toolPolicy } : {}),
        ...(approvalPolicy !== undefined ? { approvalPolicy } : {}),
        ...(limits !== undefined ? { limits } : {}),
      }
      return requireRouterService(rc.ctx).restoreSubrouter(routerId, opts)
    },
  },
  'router.setStatusBrief': {
    permission: 'router.operate',
    handler: async (rc, params) => {
      const obj = asObj(params)
      const routerId = asStr(obj, 'routerId')
      const allowedTones = new Set<RouterStatusBriefTone>([
        'neutral',
        'info',
        'success',
        'warning',
        'danger',
      ])
      if (obj.tone !== undefined && (typeof obj.tone !== 'string' || !allowedTones.has(obj.tone as RouterStatusBriefTone))) {
        throw new RemoteRpcError('INVALID_PARAMS', 'Invalid status brief tone')
      }
      try {
        return await requireRouterService(rc.ctx).setStatusBrief(routerId, {
          ...(typeof obj.text === 'string' ? { text: obj.text } : {}),
          ...(typeof obj.tone === 'string' ? { tone: obj.tone as RouterStatusBriefTone } : {}),
          ...(obj.clear !== undefined ? { clear: Boolean(obj.clear) } : {}),
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('SUBROUTER_ARCHIVED')) {
          throw new RemoteRpcError('SUBROUTER_ARCHIVED', msg)
        }
        throw err
      }
    },
  },
  'router.restoreSession': {
    permission: 'router.operate',
    handler: (rc, params) => requireRouterService(rc.ctx).restoreRouterSession(asStr(asObj(params), 'sessionId')),
  },
  'router.toggleTrigger': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).toggleTrigger(asStr(obj, 'id'), Boolean(obj.enabled))
    },
  },
  'router.probeTrigger': {
    permission: 'router.operate',
    handler: async (rc, params) => {
      const obj = asObj(params)
      const res = await requireRouterService(rc.ctx).probeTrigger(
        asStr(obj, 'id'),
        obj.dryRun !== undefined ? { dryRun: Boolean(obj.dryRun) } : undefined
      )
      if (!res.ok && res.error === 'SUBROUTER_ARCHIVED') {
        throw new RemoteRpcError('SUBROUTER_ARCHIVED', res.summary)
      }
      return res
    },
  },
  'router.refreshTriggerProgress': {
    permission: 'router.operate',
    handler: async (rc, params) => {
      try {
        return await requireRouterService(rc.ctx).refreshTriggerProgress(asStr(asObj(params), 'triggerId'))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('SUBROUTER_ARCHIVED')) {
          throw new RemoteRpcError('SUBROUTER_ARCHIVED', msg)
        }
        throw err
      }
    },
  },
  'router.runTriggerProgressAction': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).runTriggerProgressAction(
        asStr(obj, 'triggerId'),
        asStr(obj, 'itemId'),
        asStr(obj, 'actionId'),
        obj.payload && typeof obj.payload === 'object' ? (obj.payload as Record<string, unknown>) : undefined
      )
    },
  },
  'router.setHookEnabled': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).setHookEnabled(asStr(obj, 'hookId'), Boolean(obj.enabled))
    },
  },
  'router.setViewerActive': {
    permission: 'router.operate',
    handler: (rc, params) => {
      const obj = asObj(params)
      return requireRouterService(rc.ctx).setViewerActive(Boolean(obj.active), optStr(obj, 'routerId'))
    },
  },

  // ---- notifications.read ----
  'notifications.getState': {
    permission: 'notifications.read',
    handler: (rc) => {
      const notifSvc = requireNotificationService(rc.ctx)
      if (typeof notifSvc.getStateForRemote === 'function') {
        return notifSvc.getStateForRemote()
      }
      const st = notifSvc.getState()
      const active = st.active.filter((n) => n.source !== 'windows')
      const history = st.history.filter((n) => n.source !== 'windows')
      return {
        ...st,
        active,
        history,
        unreadCount: active.filter((n) => !n.read && !n.ephemeral).length,
        persistentCount: active.filter((n) => n.displayMode === 'persistent').length,
      }
    },
  },

  // ---- notifications.operate ----
  'notifications.dismiss': {
    permission: 'notifications.operate',
    handler: (rc, params) => {
      const id = asStr(asObj(params), 'id')
      const notifSvc = requireNotificationService(rc.ctx)
      const hit = notifSvc.getState().active.find((n) => n.id === id)
      if (hit?.source === 'windows') return false
      return notifSvc.dismiss(id)
    },
  },
  'notifications.dismissAll': {
    permission: 'notifications.operate',
    handler: (rc, params) => {
      const obj = params && typeof params === 'object' ? (params as Record<string, unknown>) : {}
      return requireNotificationService(rc.ctx).dismissAll({
        ...(obj.includePersistent !== undefined ? { includePersistent: Boolean(obj.includePersistent) } : {}),
        excludeWindows: true,
      })
    },
  },
  'notifications.clearHistory': {
    permission: 'notifications.operate',
    handler: (rc) => requireNotificationService(rc.ctx).clearHistory(),
  },
  'notifications.triggerAction': {
    permission: 'notifications.operate',
    handler: async (rc, params): Promise<RemoteNotificationActionResult> => {
      const obj = asObj(params)
      const notificationId = asStr(obj, 'notificationId')
      const actionId = asStr(obj, 'actionId')
      const notifSvc = requireNotificationService(rc.ctx)
      const st = notifSvc.getState()
      const notif =
        st.active.find((n) => n.id === notificationId) ??
        st.history.find((n) => n.id === notificationId)
      if (!notif || notif.source === 'windows') {
        return { ok: false, message: '未找到指定通知' }
      }
      const action = notif.actions.find((a) => a.id === actionId)
      if (!action) {
        return { ok: false, message: '动作未在服务端通知记录中登记' }
      }
      // Return client-only navigation instructions instead of stealing PC desktop focus or calling desktop shell.
      if (action.kind === 'focus-session' && action.sessionId) {
        return {
          ok: true,
          sessionId: action.sessionId,
          clientNavigation: { kind: 'focus-session', sessionId: action.sessionId },
        }
      }
      if (action.kind === 'open-router-viewer') {
        return {
          ok: true,
          clientNavigation: { kind: 'open-router-viewer', routerId: notif.routerId },
        }
      }
      if (action.kind === 'open-url' && action.url) {
        const safeUrl = SafeHttpUrlSchema.safeParse(action.url)
        if (!safeUrl.success) {
          throw new RemoteRpcError('INVALID_PARAMS', '仅允许 http:// 或 https:// 链接')
        }
        return {
          ok: true,
          clientNavigation: { kind: 'open-url', url: safeUrl.data },
        }
      }
      if (action.kind === 'copy') {
        return {
          ok: true,
          message: action.copyText ?? '',
          clientNavigation: { kind: 'copy', copyText: action.copyText ?? '' },
        }
      }
      if (action.kind === 'send-to-router' && !rc.permissions.has('router.operate')) {
        throw new RemoteRpcError('PERMISSION_DENIED', 'Permission required: router.operate')
      }
      return notifSvc.triggerAction(notificationId, actionId)
    },
  },
  // ---- desktop.control (disabled by default in device-store; rejects window layout mutation in smart-overlay) ----
  'deck.control': {
    permission: 'desktop.control',
    handler: (rc, params) => {
      const wm = rc.ctx.get('wm')
      if (!wm) {
        throw new RemoteRpcError('SERVICE_UNAVAILABLE', 'WindowManagerService is not available')
      }
      if (isSmartOverlayMode(wm.getMode())) {
        return { ok: false, error: '当前处于智能叠加模式，不干预外部窗口排布' }
      }
      const obj = asObj(params)
      const action = asStr(obj, 'action')
      const displayId = optStr(obj, 'displayId')
      const hwnd = optStr(obj, 'hwnd')
      const cur = wm.getDeckState(displayId)
      const { enterDir, returnDir } = getDeckDirections(cur.pagerSide)
      switch (action) {
        case 'enter':
        case 'next':
          return wm.deckNavigate(enterDir, displayId)
        case 'return':
        case 'prev':
          return wm.deckNavigate(returnDir, displayId)
        case 'expand':
          return wm.deckExpandActive(displayId)
        case 'restore':
          return wm.deckRestoreFromExpanded(displayId)
        case 'home':
          return wm.deckFocusHome(displayId)
        case 'desktop':
          return wm.deckToggleDesktop(displayId)
        case 'jump':
          if (!hwnd) {
            throw new RemoteRpcError('INVALID_PARAMS', 'deck.control action="jump" requires hwnd')
          }
          return wm.deckJumpToPage(hwnd, displayId)
        case 'minimize':
          return { ok: wm.minimizeActive(), state: wm.getDeckState(displayId) }
        default:
          throw new RemoteRpcError('INVALID_PARAMS', `Unsupported deck.control action: ${action}`)
      }
    },
  },
}

export function isForbiddenRemoteRpc(method: string): boolean {
  if (!method || typeof method !== 'string') return true
  if (FORBIDDEN_RPC_EXACT.has(method)) return true
  if (FORBIDDEN_RPC_PREFIXES.some((prefix) => method.startsWith(prefix))) return true
  return !Object.prototype.hasOwnProperty.call(REMOTE_RPC_ALLOWLIST, method)
}

export async function dispatchRemoteRpc(
  rc: RemoteRpcContext,
  method: string,
  params: unknown
): Promise<unknown> {
  if (isForbiddenRemoteRpc(method)) {
    throw new RemoteRpcError('FORBIDDEN_RPC', `RPC method is forbidden over remote bridge: ${method}`)
  }
  const rule = REMOTE_RPC_ALLOWLIST[method]
  if (rule.permission !== null && !rc.permissions.has(rule.permission)) {
    throw new RemoteRpcError('PERMISSION_DENIED', `Permission required: ${rule.permission}`)
  }
  return rule.handler(rc, params)
}
