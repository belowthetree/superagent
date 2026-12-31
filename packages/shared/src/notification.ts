import type { z } from 'zod'
import type { RouterTrustLevel } from './router'
import type {
  NotificationActionInputSchema,
  NotificationActionKindSchema,
  NotificationActionSchema,
  NotificationDisplayModeSchema,
  NotificationLevelSchema,
  NotificationStatusSchema,
  RouterNotifyDismissInputSchema,
  RouterNotifyListInputSchema,
  RouterNotifyUserInputSchema,
} from './schemas'

export const NOTIFICATION_SLOT_ID = 'builtin.router-notifications'
export const AGENT_SESSION_NOTIFICATION_ROUTER_ID = 'builtin:agent-session'
export const AGENT_SESSION_NOTIFICATION_DURATION_MS = 5000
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

export type NotificationLevel = z.infer<typeof NotificationLevelSchema>
export type NotificationDisplayMode = z.infer<typeof NotificationDisplayModeSchema>
export type NotificationStatus = z.infer<typeof NotificationStatusSchema>
export type NotificationSource = 'router' | 'windows'
export type NotificationActionKind = z.infer<typeof NotificationActionKindSchema>
export type NotificationActionInput = z.infer<typeof NotificationActionInputSchema>
export type NotificationAction = z.infer<typeof NotificationActionSchema>
export type RouterNotifyUserInput = z.infer<typeof RouterNotifyUserInputSchema>
export type RouterNotifyListInput = z.infer<typeof RouterNotifyListInputSchema>
export type RouterNotifyDismissInput = z.infer<typeof RouterNotifyDismissInputSchema>

export interface DesktopNotification {
  id: string
  routerId: string
  routerName?: string
  dedupeKey?: string
  source?: NotificationSource
  externalAppId?: string
  windowsToastId?: string
  windowsArrivalTimeMs?: number
  windowsLaunchArgs?: string
  title: string
  message: string
  level: NotificationLevel
  displayMode: NotificationDisplayMode
  status: NotificationStatus
  ephemeral?: boolean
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
  ephemeral?: boolean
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
