import { z } from 'zod'
import { SafeHttpUrlSchema, type RouterTrustLevel } from './router'

export const NOTIFICATION_SLOT_ID = 'builtin.router-notifications'
export const NOTIFICATION_DEFAULT_DURATION_MS = 6000
export const NOTIFICATION_MIN_DURATION_MS = 1500
export const NOTIFICATION_MAX_DURATION_MS = 30_000
export const NOTIFICATION_HOVER_GRACE_MS = 1200
export const NOTIFICATION_HISTORY_LIMIT = 50
export const NOTIFICATION_PERSISTENT_LIMIT = 10
export const NOTIFICATION_RATE_LIMIT_PER_MIN = 12
export const NOTIFICATION_DEDUPE_UPDATE_LIMIT_PER_MIN = 30
export const NOTIFICATION_DRAWER_WIDTH_DIP = 420
export const NOTIFICATION_DRAWER_MIN_HEIGHT_DIP = 72
export const NOTIFICATION_DRAWER_MAX_HEIGHT_DIP = 440
export const NOTIFICATION_PEEK_WIDTH_DIP = 148
export const NOTIFICATION_PEEK_HEIGHT_DIP = 22

export const NotificationLevelSchema = z.enum(['info', 'success', 'warning', 'error'])
export type NotificationLevel = z.infer<typeof NotificationLevelSchema>

export const NotificationDisplayModeSchema = z.enum(['transient', 'persistent'])
export type NotificationDisplayMode = z.infer<typeof NotificationDisplayModeSchema>

export const NotificationStatusSchema = z.enum(['active', 'dismissed', 'expired'])
export type NotificationStatus = z.infer<typeof NotificationStatusSchema>

export const NotificationActionKindSchema = z.enum([
  'focus-session',
  'open-router-viewer',
  'open-url',
  'copy',
  'send-to-router',
])
export type NotificationActionKind = z.infer<typeof NotificationActionKindSchema>

function refineNotificationAction(
  val: {
    kind: NotificationActionKind
    sessionId?: string
    url?: string
    copyText?: string
    prompt?: string
  },
  ctx: z.RefinementCtx
): void {
  if (val.kind === 'open-url' && !val.url) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['url'],
      message: 'open-url 动作必须提供合法的 http/https url',
    })
  }
  if (val.kind === 'focus-session' && !val.sessionId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['sessionId'],
      message: 'focus-session 动作必须提供 sessionId',
    })
  }
  if (val.kind === 'copy' && (!val.copyText || val.copyText.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['copyText'],
      message: 'copy 动作必须提供非空 copyText',
    })
  }
  if (val.kind === 'send-to-router' && !val.prompt) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['prompt'],
      message: 'send-to-router 动作必须提供 prompt',
    })
  }
}

const NotificationActionBaseFields = {
  label: z.string().trim().min(1).max(24),
  kind: NotificationActionKindSchema,
  sessionId: z.string().trim().min(1).max(120).optional(),
  url: SafeHttpUrlSchema.optional(),
  copyText: z.string().max(4000).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
}

export const NotificationActionInputSchema = z
  .object({
    id: z.string().trim().min(1).max(64).optional(),
    ...NotificationActionBaseFields,
  })
  .superRefine(refineNotificationAction)

export type NotificationActionInput = z.infer<typeof NotificationActionInputSchema>

export const NotificationActionSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    ...NotificationActionBaseFields,
  })
  .superRefine(refineNotificationAction)

export type NotificationAction = z.infer<typeof NotificationActionSchema>

export const RouterNotifyUserInputSchema = z.object({
  title: z.string().trim().min(1).max(80),
  message: z.string().trim().min(1).max(1000),
  level: NotificationLevelSchema.default('info'),
  displayMode: NotificationDisplayModeSchema.default('transient'),
  durationMs: z
    .number()
    .int()
    .min(NOTIFICATION_MIN_DURATION_MS)
    .max(NOTIFICATION_MAX_DURATION_MS)
    .default(NOTIFICATION_DEFAULT_DURATION_MS),
  expiresAt: z.number().int().positive().optional(),
  dedupeKey: z.string().trim().min(1).max(120).optional(),
  sessionId: z.string().trim().min(1).max(120).optional(),
  workspaceId: z.string().trim().min(1).max(120).optional(),
  actions: z.array(NotificationActionInputSchema).max(2).optional(),
})

export type RouterNotifyUserInput = z.infer<typeof RouterNotifyUserInputSchema>

export const RouterNotifyListInputSchema = z.object({
  status: z.enum(['active', 'all']).default('active'),
  displayMode: NotificationDisplayModeSchema.optional(),
  limit: z.number().int().min(1).max(NOTIFICATION_HISTORY_LIMIT).default(20),
})

export type RouterNotifyListInput = z.infer<typeof RouterNotifyListInputSchema>

export const RouterNotifyDismissInputSchema = z
  .object({
    notificationId: z.string().trim().min(1).optional(),
    dedupeKey: z.string().trim().min(1).optional(),
    all: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.notificationId || v.dedupeKey || v.all), {
    message: 'notificationId、dedupeKey、all 至少指定一项',
  })

export type RouterNotifyDismissInput = z.infer<typeof RouterNotifyDismissInputSchema>

export const DesktopNotificationSchema = z.object({
  id: z.string().trim().min(1).max(120),
  routerId: z.string().trim().min(1).max(120),
  routerName: z.string().max(120).optional(),
  dedupeKey: z.string().min(1).max(120).optional(),
  title: z.string().min(1).max(80),
  message: z.string().min(1).max(1000),
  level: NotificationLevelSchema,
  displayMode: NotificationDisplayModeSchema,
  status: NotificationStatusSchema,
  trustLevel: z.enum(['trusted-user', 'untrusted-trigger']).optional(),
  durationMs: z.number().int().positive().optional(),
  remainingMs: z.number().finite().min(0).optional(),
  expiresAt: z.number().int().positive().optional(),
  sessionId: z.string().min(1).max(120).optional(),
  workspaceId: z.string().min(1).max(120).optional(),
  workspaceName: z.string().max(120).optional(),
  actions: z.array(NotificationActionSchema).max(2).default([]),
  read: z.boolean(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  closedAt: z.number().finite().optional(),
})

export interface DesktopNotification {
  id: string
  routerId: string
  routerName?: string
  dedupeKey?: string
  title: string
  message: string
  level: NotificationLevel
  displayMode: NotificationDisplayMode
  status: NotificationStatus
  trustLevel?: RouterTrustLevel
  durationMs?: number
  remainingMs?: number
  expiresAt?: number
  sessionId?: string
  workspaceId?: string
  workspaceName?: string
  actions: NotificationAction[]
  read: boolean
  createdAt: number
  updatedAt: number
  closedAt?: number
}

export interface NotificationCenterState {
  active: DesktopNotification[]
  history: DesktopNotification[]
  folded: boolean
  historyOpen: boolean
  hoverPaused: boolean
  unreadCount: number
  persistentCount: number
  ts: number
}

export interface NotificationNotifyInput {
  routerId: string
  routerName?: string
  dedupeKey?: string
  title: string
  message: string
  level?: NotificationLevel
  displayMode?: NotificationDisplayMode
  durationMs?: number
  expiresAt?: number
  sessionId?: string
  workspaceId?: string
  workspaceName?: string
  trustLevel?: RouterTrustLevel
  actions?: NotificationActionInput[]
}

export interface NotificationNotifyResult {
  ok: boolean
  notificationId: string
  updated: boolean
  displayMode: NotificationDisplayMode
  expiresAt?: number
  suppressedReason?: 'rate-limited' | 'expired'
  evictedPersistentCount?: number
}

export interface NotificationActionResult {
  ok: boolean
  message?: string
  sessionId?: string
  runId?: string
}

const NOTIFICATION_LEVEL_PRIORITY: Record<NotificationLevel, number> = {
  info: 0,
  success: 1,
  warning: 2,
  error: 3,
}

export function getHighestNotificationLevel(
  items: readonly Pick<DesktopNotification, 'level'>[]
): NotificationLevel {
  let highest: NotificationLevel = 'info'
  for (const item of items) {
    if (NOTIFICATION_LEVEL_PRIORITY[item.level] > NOTIFICATION_LEVEL_PRIORITY[highest]) {
      highest = item.level
    }
  }
  return highest
}
