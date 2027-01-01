import { z } from 'zod'
import { REMOTE_PERMISSIONS } from '@superagent/shared'

export const RemotePermissionSchema = z.enum(REMOTE_PERMISSIONS)

export const RemotePermissionPresetSchema = z.enum([
  'standard',
  'full-sessions',
  'readonly',
])

export const RemoteFrameSchema = z.union([
  z.object({
    type: z.literal('req'),
    id: z.string().min(1).max(128),
    method: z.string().min(1).max(128),
    params: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('res'),
    id: z.string().min(1).max(128),
    ok: z.literal(true),
    data: z.unknown(),
  }),
  z.object({
    type: z.literal('res'),
    id: z.string().min(1).max(128),
    ok: z.literal(false),
    error: z.object({
      code: z.string().min(1).max(64),
      message: z.string().max(4000),
    }),
  }),
  z.object({
    type: z.literal('event'),
    topic: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
    data: z.unknown(),
    ts: z.number().finite(),
  }),
  z.object({
    type: z.literal('ping'),
    ts: z.number().finite(),
  }),
  z.object({
    type: z.literal('pong'),
    ts: z.number().finite(),
  }),
])

export const AuthEnvelopeSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('auth_challenge'),
    nonce: z.string().min(1).max(128),
    serverTime: z.number().finite(),
    hostInfo: z.object({
      hostId: z.string().min(1).max(128),
      name: z.string().min(1).max(160),
      version: z.string().min(1).max(64),
    }),
  }),
  z.object({
    type: z.literal('auth_pair'),
    invite: z.string().min(1).max(256),
    deviceEd25519Pub: z.string().min(1).max(128),
    deviceName: z.string().trim().min(1).max(120),
    platform: z.string().trim().min(1).max(64),
    signature: z.string().min(1).max(256),
  }),
  z.object({
    type: z.literal('auth_device'),
    deviceId: z.string().min(1).max(128),
    signature: z.string().min(1).max(256),
  }),
  z.object({
    type: z.literal('auth_ok'),
    deviceId: z.string().min(1).max(128),
    permissions: z.array(RemotePermissionSchema),
    hostInfo: z.object({
      hostId: z.string().min(1).max(128),
      name: z.string().min(1).max(160),
      version: z.string().min(1).max(64),
    }),
  }),
  z.object({
    type: z.literal('auth_error'),
    code: z.enum([
      'INVALID_INVITE',
      'INVITE_EXPIRED',
      'INVITE_USED',
      'DEVICE_NOT_FOUND',
      'DEVICE_REVOKED',
      'INVALID_SIGNATURE',
      'INVALID_AUTH_MESSAGE',
    ]),
    message: z.string().max(500),
  }),
])

export const RemoteSessionStatusSchema = z.enum([
  'waiting-approval',
  'running',
  'unread',
  'idle',
])

export const RemoteSessionSummarySchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  runtimeId: z.string(),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  subagentName: z.string().optional(),
  workspaceId: z.string().optional(),
  sessionKind: z.enum(['worker', 'router']),
  routerId: z.string().optional(),
  parentRouterId: z.string().optional(),
  groupId: z.string().optional(),
  groupTitle: z.string().optional(),
  tabOrder: z.number().int().nonnegative().optional(),
  tabLabel: z.string().optional(),
  tabLabelCustom: z.boolean().optional(),
  firstUserPrompt: z.string().optional(),
  tabArchived: z.boolean().optional(),
  pinned: z.boolean(),
  archived: z.boolean(),
  unread: z.boolean(),
  status: RemoteSessionStatusSchema,
  messageCount: z.number().int().nonnegative(),
  openPaneCount: z.number().int().nonnegative().optional(),
  lastPreview: z.string().optional(),
  updatedAt: z.number().finite(),
})

export const RemoteSessionGroupSummarySchema = z.object({
  key: z.string().min(1),
  isGroup: z.boolean(),
  groupId: z.string().optional(),
  title: z.string(),
  workspaceId: z.string().optional(),
  pinned: z.boolean(),
  archived: z.boolean(),
  updatedAt: z.number().finite(),
  status: RemoteSessionStatusSchema,
  hasUnread: z.boolean(),
  activeTabs: z.array(RemoteSessionSummarySchema),
  archivedTabs: z.array(RemoteSessionSummarySchema),
})

export const TimelineCursorSchema = z.object({
  lastMessageId: z.string().nullable().optional(),
  activeRunId: z.string().nullable().optional(),
  lastEventSeq: z.number().int().nonnegative().optional(),
})

export const TimelineFetchParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
  cursor: TimelineCursorSchema.optional(),
  beforeMessageId: z.string().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(100).default(40),
})

export const TimelineSubscribeParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
})

export const TimelineUnsubscribeParamsSchema = z.object({
  sessionId: z.string().min(1).max(200),
})

export const RemoteDirectorySnapshotSchema = z.object({
  revision: z.number().int().nonnegative(),
  ts: z.number().finite(),
  workspaces: z.array(z.record(z.string(), z.unknown())),
  sessionGroups: z.array(RemoteSessionGroupSummarySchema),
  routers: z.array(z.record(z.string(), z.unknown())),
  pendingApprovals: z.array(z.record(z.string(), z.unknown())),
  pendingQuestions: z.array(z.record(z.string(), z.unknown())),
  notifications: z.record(z.string(), z.unknown()).nullable(),
})

export const RemoteRouterDirectoryEntrySchema = z.object({
  summary: z.record(z.string(), z.unknown()),
  primarySession: RemoteSessionSummarySchema.nullable(),
  routerRunSessions: z.array(RemoteSessionSummarySchema),
  managedWorkspaceIds: z.array(z.string()),
  recentDispatches: z.array(z.record(z.string(), z.unknown())),
})

export const SessionPaneSummaryRemoteSchema = z.object({
  id: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(128),
  title: z.string().max(128),
  kind: z.enum(['markdown', 'image', 'diff', 'code', 'structured']),
  status: z.enum(['ready', 'streaming', 'error']),
  revision: z.number().int().nonnegative(),
  order: z.number().int().nonnegative(),
  pinned: z.boolean().optional(),
  unread: z.boolean().optional(),
  trustLevel: z.enum(['trusted-user', 'untrusted-trigger']).optional(),
  sourceHint: z.string().max(256).optional(),
  approxBytes: z.number().int().nonnegative(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
})

export const AgentPaneEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('pane-opened'),
    sessionId: z.string().min(1).max(128),
    paneRevision: z.number().int().nonnegative(),
    pane: SessionPaneSummaryRemoteSchema,
    focus: z.boolean(),
    placement: z.enum(['auto', 'tab', 'split-right', 'maximize']).optional(),
    ts: z.number().finite(),
  }),
  z.object({
    type: z.literal('pane-updated'),
    sessionId: z.string().min(1).max(128),
    paneRevision: z.number().int().nonnegative(),
    pane: SessionPaneSummaryRemoteSchema,
    focus: z.boolean().optional(),
    appendDelta: z
      .object({
        expectedBaseRevision: z.number().int().nonnegative(),
        text: z.string(),
        separator: z.string().optional(),
      })
      .optional(),
    payloadDeferred: z.boolean().optional(),
    ts: z.number().finite(),
  }),
  z.object({
    type: z.literal('pane-closed'),
    sessionId: z.string().min(1).max(128),
    paneRevision: z.number().int().nonnegative(),
    paneIds: z.array(z.string().min(1).max(64)),
    ts: z.number().finite(),
  }),
  z.object({
    type: z.literal('pane-reordered'),
    sessionId: z.string().min(1).max(128),
    paneRevision: z.number().int().nonnegative(),
    orderedPaneIds: z.array(z.string().min(1).max(64)),
    ts: z.number().finite(),
  }),
])
