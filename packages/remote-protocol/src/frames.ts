import type {
  AgentActiveRunSnapshot,
  AgentApprovalRequest,
  AgentCommEnvelope,
  AgentQuestionRequest,
  AgentQueuedPromptItem,
  AgentSessionMessage,
  AgentSessionMeta,
  AgentWorkspace,
  NotificationCenterState,
  RemotePermission,
  RouterViewerRouterSummary,
  SessionPaneClosedSummary,
  SessionPaneSummary,
  SessionUsageSummary,
} from '@superagent/shared'

export type AuthEnvelope =
  | {
      type: 'auth_challenge'
      nonce: string
      serverTime: number
      hostInfo: {
        hostId: string
        name: string
        version: string
      }
    }
  | {
      type: 'auth_pair'
      invite: string
      deviceEd25519Pub: string
      deviceName: string
      platform: string
      signature: string
    }
  | {
      type: 'auth_device'
      deviceId: string
      signature: string
    }
  | {
      type: 'auth_ok'
      deviceId: string
      permissions: RemotePermission[]
      hostInfo: {
        hostId: string
        name: string
        version: string
      }
    }
  | {
      type: 'auth_error'
      code:
        | 'INVALID_INVITE'
        | 'INVITE_EXPIRED'
        | 'INVITE_USED'
        | 'DEVICE_NOT_FOUND'
        | 'DEVICE_REVOKED'
        | 'INVALID_SIGNATURE'
        | 'INVALID_AUTH_MESSAGE'
      message: string
    }

export type RemoteFrame =
  | { type: 'req'; id: string; method: string; params?: unknown }
  | { type: 'res'; id: string; ok: true; data: unknown }
  | { type: 'res'; id: string; ok: false; error: { code: string; message: string } }
  | { type: 'event'; topic: string; seq: number; data: unknown; ts: number }
  | { type: 'ping'; ts: number }
  | { type: 'pong'; ts: number }

export interface RemoteSessionSummary {
  id: string
  title: string
  runtimeId: string
  providerId?: string
  modelId?: string
  subagentName?: string
  workspaceId?: string
  sessionKind: 'worker' | 'router'
  routerId?: string
  parentRouterId?: string
  groupId?: string
  groupTitle?: string
  tabOrder?: number
  tabLabel?: string
  tabLabelCustom?: boolean
  firstUserPrompt?: string
  tabArchived?: boolean
  pinned: boolean
  archived: boolean
  unread: boolean
  status: 'waiting-approval' | 'running' | 'unread' | 'idle'
  messageCount: number
  openPaneCount?: number
  lastPreview?: string
  updatedAt: number
}

export interface RemoteSessionGroupSummary {
  key: string
  isGroup: boolean
  groupId?: string
  title: string
  workspaceId?: string
  pinned: boolean
  archived: boolean
  updatedAt: number
  status: 'waiting-approval' | 'running' | 'unread' | 'idle'
  hasUnread: boolean
  activeTabs: RemoteSessionSummary[]
  archivedTabs: RemoteSessionSummary[]
}

export interface RemoteRouterDirectoryEntry {
  summary: RouterViewerRouterSummary
  primarySession: RemoteSessionSummary | null
  routerRunSessions: RemoteSessionSummary[]
  managedWorkspaceIds: string[]
  recentDispatches: AgentCommEnvelope[]
}

export interface RemoteDirectorySnapshot {
  revision: number
  ts: number
  workspaces: AgentWorkspace[]
  sessionGroups: RemoteSessionGroupSummary[]
  routers: RemoteRouterDirectoryEntry[]
  pendingApprovals: AgentApprovalRequest[]
  pendingQuestions: AgentQuestionRequest[]
  notifications: NotificationCenterState | null
}

export interface RemoteDirectoryDelta {
  baseRevision: number
  revision: number
  ts: number
  snapshot: RemoteDirectorySnapshot
}

export interface TimelineCursor {
  lastMessageId?: string | null
  activeRunId?: string | null
  lastEventSeq?: number
}

export interface TimelineFetchParams {
  sessionId: string
  cursor?: TimelineCursor
  beforeMessageId?: string
  limit?: number
}

export interface TimelineFetchResult {
  freshness: 'current' | 'behind'
  sessionId: string
  sessionMeta: AgentSessionMeta | null
  messages?: AgentSessionMessage[]
  hasOlder?: boolean
  nextBeforeMessageId?: string | null
  latestMessageId: string | null
  lastEventSeq: number
  activeRun: AgentActiveRunSnapshot | null
  queue: AgentQueuedPromptItem[]
  pendingApprovals: AgentApprovalRequest[]
  pendingQuestions: AgentQuestionRequest[]
  usage: SessionUsageSummary | null
  panes?: SessionPaneSummary[]
  recentlyClosedPanes?: SessionPaneClosedSummary[]
}

export interface TimelineSubscribeParams {
  sessionId: string
}

export interface TimelineUnsubscribeParams {
  sessionId: string
}

export interface RemoteSendMessageParams {
  sessionId?: string
  prompt: string
  clientMessageId: string
  runtimeId?: string
  providerId?: string
  model?: string
  reasoningEffort?: string
  modeId?: string
  workspaceId?: string
  attachments?: unknown[]
  busyPolicy?: 'queue' | 'reject' | 'interrupt'
  onApproval?: 'return-pending' | 'wait'
}

export interface RemoteSendMessageResult {
  sessionId: string
  runId: string
  runtimeId: string
  queued?: boolean
  rejectedBusy?: boolean
  activeRunId?: string
  status?: 'waiting-approval'
  pendingApprovalId?: string
  pendingApprovalSummary?: string
  deduplicated?: boolean
}

export interface RemoteNotificationActionResult {
  ok: boolean
  message?: string
  sessionId?: string
  runId?: string
  clientNavigation?:
    | { kind: 'focus-session'; sessionId: string }
    | { kind: 'open-router-viewer'; routerId: string }
    | { kind: 'open-url'; url: string }
    | { kind: 'copy'; copyText: string }
}
